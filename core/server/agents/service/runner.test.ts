import { assert, assertEquals, assertRejects } from "jsr:@std/assert";
import { APICallError } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { runTurn, makePrepareStep } from "./runner.ts";
import { loadAgent } from "../loader.ts";
import type { LoadedAgent } from "../loader.ts";
import { createStore } from "./store.ts";
import type { AgentEvent } from "./events.ts";
import type { HookCtx, ToolDef } from "../eve-shim/types.ts";
import { createSpawnCapabilities, type SpawnCapabilities } from "./spawn.ts";
import { DEFAULT_CONTEXT_CONFIG } from "./context/budget.ts";
import { assembleHistory, ensureToolResultsPresent, SYNTHETIC_RESULT_TEXT, type TurnRow } from "./context/history.ts";
import { publish } from "./stream.ts";
import { TURN_CANCEL_REASON } from "./aborts.ts";

const TOY = new URL("../testdata/toy-agent/agent", import.meta.url).pathname;

// Multi-step conversations call doStream once per step; cycle through the
// given responses (last one repeats) so a tool call is followed by a
// terminating text step instead of looping to the step cap.
//
// ai@6's LanguageModelV3.doStream is `(options) => PromiseLike<...>` (was
// sync-or-promise in v2) — the constructor's function-form doStream must
// return a Promise or the resolved package's types reject it.
// deno-lint-ignore no-explicit-any
function sequencedModel(...responses: any[][]) {
  let call = 0;
  return new MockLanguageModelV3({
    doStream: () => {
      const chunks = responses[Math.min(call++, responses.length - 1)];
      return Promise.resolve({ stream: simulateReadableStream({ chunks }) });
    },
  });
}

// Captures every doStream() call's options (notably `prompt`, which carries
// the system message as one entry and the user/history messages as the
// rest) so a test can assert on what the model actually received, not just
// what runTurn intended to send. Mirrors hooks.test.ts's capturingModel.
// deno-lint-ignore no-explicit-any
function capturingModel(...responses: any[][]) {
  return capturingModelAs({}, ...responses);
}
// capturingModel with a chosen provider/modelId, so provider-gated request
// shaping (prompt cache markers) can be asserted on the wire prompt.
// deno-lint-ignore no-explicit-any
function capturingModelAs(id: { provider?: string; modelId?: string }, ...responses: any[][]) {
  let call = 0;
  // deno-lint-ignore no-explicit-any
  const calls: any[] = [];
  const model = new MockLanguageModelV3({
    ...id,
    // deno-lint-ignore no-explicit-any
    doStream: (options: any) => {
      calls.push(options);
      const chunks = responses[Math.min(call++, responses.length - 1)];
      return Promise.resolve({ stream: simulateReadableStream({ chunks }) });
    },
  });
  return { model, calls };
}

function fakeHookCtx(overrides: Partial<HookCtx> = {}): HookCtx {
  return {
    sessionId: "s-1",
    env: () => undefined,
    sql: () => Promise.resolve({ rows: [] }),
    ...overrides,
  };
}

// ai@6 / @ai-sdk/provider@3 (LanguageModelV3) changed the raw doStream
// "finish" part's shape vs the v2 shape this brief was drafted against:
// `finishReason` is now `{unified, raw}` (was a plain string) and `usage`
// nests token counts under `inputTokens.total` / `outputTokens.total`
// (was flat `inputTokens`/`outputTokens` numbers). Verified against the
// resolved ai@^6 package via a scratch probe of `result.fullStream` — the
// SDK still normalizes these back to a flat `finishReason` string and
// `totalUsage.{inputTokens,outputTokens}` numbers at the fullStream level,
// which is what runner.ts already reads. Only these mock input chunks need
// the nested shape; runner.ts is unchanged from the brief.
const FINISH = {
  type: "finish",
  finishReason: { unified: "stop", raw: "stop" },
  usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
};
const textChunks = (text: string) => [
  { type: "text-start", id: "1" },
  { type: "text-delta", id: "1", delta: text },
  { type: "text-end", id: "1" },
  FINISH,
];
// toolCallId is a parameter so a multi-step turn can issue DISTINCT calls;
// it defaults to the single id every existing caller relied on.
const toolCallChunks = (toolName: string, input: unknown, toolCallId = "c-1") => [
  { type: "tool-call", toolCallId, toolName, input: JSON.stringify(input) },
  {
    type: "finish",
    finishReason: { unified: "tool-calls", raw: "tool-calls" },
    usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
  },
];

function memoryStoreCalls() {
  // store backed by a recording fake — we only assert persistence happened
  const calls: string[] = [];
  const fn = (sql: string) => {
    calls.push(sql.trim().split(/\s+/).slice(0, 4).join(" "));
    if (sql.includes("RETURNING id, seq")) return Promise.resolve({ rows: [{ id: "t-1", seq: 1 }] });
    if (sql.includes("RETURNING id")) return Promise.resolve({ rows: [{ id: "s-1" }] });
    if (sql.includes("RETURNING request_id")) return Promise.resolve({ rows: [{ request_id: "r-1" }] });
    return Promise.resolve({ rows: [] });
  };
  return { store: createStore(fn as never), calls };
}

Deno.test("runTurn streams text deltas and a finish event, persists steps", async () => {
  const agent = await loadAgent(TOY);
  const { store, calls } = memoryStoreCalls();
  const events: AgentEvent[] = [];
  const res = await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "hello", store, emit: (e) => events.push(e),
    model: sequencedModel(textChunks("hi there")),
  });
  assertEquals(res.text, "hi there");
  assert(events.some((e) => e.type === "message.appended"));
  // message.completed is what eve's own client reads the final reply off
  // (see events.ts) — verified missing via a live `eve eval --url` run
  // before this was added; regression-guard it here.
  const completed = events.find((e) => e.type === "message.completed");
  assert(completed, "expected a message.completed event carrying the final reply");
  assertEquals((completed as { data: { message: string; finishReason: string } }).data.message, "hi there");
  assertEquals((completed as { data: { message: string; finishReason: string } }).data.finishReason, "stop");
  // message.completed must come before turn.completed — eve's client treats
  // it as part of the same turn's epilogue, read before the boundary event.
  const completedIdx = events.indexOf(completed);
  const finishIdx = events.findIndex((e) => e.type === "turn.completed");
  assert(completedIdx >= 0 && finishIdx >= 0 && completedIdx < finishIdx);
  const finish = events.find((e) => e.type === "turn.completed");
  assert(finish && (finish as { data: { usage: { outputTokens?: number } } }).data.usage.outputTokens === 1);
  assert(calls.some((c) => c.startsWith("INSERT INTO agents.steps")));
});

Deno.test("runTurn does not emit message.completed for a clientOnly tool-call turn (no trailing text)", async () => {
  // clientOnly tools have no `execute` (toolset.ts), so the AI SDK ends the
  // turn right after the tool call with finishReason "tool-calls" and no
  // model text at all — same shape as the existing clientOnly test above.
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  const events: AgentEvent[] = [];
  await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "propose", store, emit: (e) => events.push(e),
    model: sequencedModel(toolCallChunks("propose_card", { title: "Diabetes cohort" })),
  });
  assert(!events.some((e) => e.type === "message.completed"));
});

// No-silent-turn guarantee — four branches at the "finish" case:
//   1. text present -> emit as always (covered by the first test in this file).
//   2. clientOnly call, no text -> stay silent (covered just above).
//   3. no tool calls at all, no text -> "Nothing was changed" (true: nothing ran).
//   4. tools ran, none posted, no text -> a line making NO claim about changes.
//   5. the LAST tool call posted to the channel, no text -> emit nothing (the
//      channel already heard the turn's closing act — see the "final act,
//      not sticky" tests below the postsToChannel test for why this is
//      recency-based, not "did any tool call ever post this turn").

Deno.test("runTurn delivers 'Nothing was changed' when a turn calls no tool at all and produces no text", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  const events: AgentEvent[] = [];
  const res = await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "...", store, emit: (e) => events.push(e),
    // A finish with no preceding text-delta or tool-call parts at all — the
    // model produced literally nothing.
    model: sequencedModel([FINISH]),
  });
  const completed = events.find((e) => e.type === "message.completed") as
    | { data: { message: string; finishReason: string } }
    | undefined;
  assert(completed, "expected a fallback message.completed event");
  assertEquals(
    completed!.data.message,
    'That step finished without producing a reply. Nothing was changed — say "retry" and I\'ll run it again.',
  );
  assertEquals(res.text, completed!.data.message);
  const completedIdx = events.indexOf(completed as AgentEvent);
  const finishIdx = events.findIndex((e) => e.type === "turn.completed");
  assert(completedIdx >= 0 && finishIdx >= 0 && completedIdx < finishIdx);
});

Deno.test("runTurn delivers a no-claim fallback when tools ran but none posted and no text followed", async () => {
  // The step cap cuts the loop off mid tool-call loop — the model never
  // produces closing text, and "echo" is an ordinary server tool with no
  // postsToChannel flag, so the channel never heard anything either.
  const agent = await loadAgent(TOY);
  agent.config.maxSteps = 2; // keep the tool-call loop short
  const { store } = memoryStoreCalls();
  const events: AgentEvent[] = [];
  const res = await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "echo forever", store, emit: (e) => events.push(e),
    model: sequencedModel(toolCallChunks("echo", { text: "hi" })),
  });
  const completed = events.find((e) => e.type === "message.completed") as
    | { data: { message: string; finishReason: string } }
    | undefined;
  assert(completed, "expected a fallback message.completed event");
  // Must NOT claim anything about whether work happened — echo may or may
  // not have changed anything, and this branch genuinely doesn't know.
  assertEquals(completed!.data.message, 'That step ended without a reply. Say "retry" and I\'ll run it again.');
  assert(!completed!.data.message.toLowerCase().includes("nothing was changed"));
  assertEquals(res.text, completed!.data.message);
  const completedIdx = events.indexOf(completed as AgentEvent);
  const finishIdx = events.findIndex((e) => e.type === "turn.completed");
  assert(completedIdx >= 0 && finishIdx >= 0 && completedIdx < finishIdx);
});

// The regression this exists for: a turn that calls a postsToChannel
// tool (e.g. claw's postUpdate) and then ends with no text must NOT get the
// fallback — the channel already heard from the agent, and appending
// "Nothing was changed" could be an outright false claim if a later step in
// the SAME turn (e.g. askCodeAgent, an ordinary non-posting tool) did
// something.
Deno.test("runTurn emits NO fallback when a postsToChannel tool ran and the turn produced no text", async () => {
  const agent = await loadAgent(TOY);
  agent.config.maxSteps = 2;
  agent.tools.notify = {
    description: "posts a status line to the channel (test double for postUpdate)",
    inputSchema: { type: "object", properties: {} },
    postsToChannel: true,
    execute: () => Promise.resolve({ posted: true }),
  };
  const { store } = memoryStoreCalls();
  const events: AgentEvent[] = [];
  const res = await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "notify forever", store, emit: (e) => events.push(e),
    model: sequencedModel(toolCallChunks("notify", {})),
  });
  assert(!events.some((e) => e.type === "message.completed"), "expected NO fallback — the channel already heard from the agent");
  assertEquals(res.text, "");
});

// sawChannelPost was STICKY (true forever once ANY postsToChannel tool ran
// this turn), but claw's skill
// makes postUpdate immediately before every askCodeAgent an invariant
// (facilitate-coding-task.md:125) — so claw's canonical turn is
// postUpdate("starting X") -> askCodeAgent (long) -> step cap, no closing
// text. The sticky flag suppressed the fallback for that whole shape,
// leaving "starting X" as the channel's last word. The fix tracks only the
// MOST RECENT tool call; a channel post that is NOT the turn's last act must
// no longer suppress the fallback.
Deno.test("runTurn emits the fallback when a postsToChannel tool ran but was NOT the last tool call of the turn", async () => {
  const agent = await loadAgent(TOY);
  agent.config.maxSteps = 2; // cuts the loop off after exactly 2 steps, no closing text
  agent.tools.notify = {
    description: "posts a status line to the channel (test double for postUpdate)",
    inputSchema: { type: "object", properties: {} },
    postsToChannel: true,
    execute: () => Promise.resolve({ posted: true }),
  };
  const { store } = memoryStoreCalls();
  const events: AgentEvent[] = [];
  const res = await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    // Claw's canonical shape: postUpdate first, then a long non-posting call
    // (askCodeAgent stand-in: "echo", an ordinary server tool) that ends the
    // turn with no text.
    message: "notify then echo", store, emit: (e) => events.push(e),
    model: sequencedModel(toolCallChunks("notify", {}), toolCallChunks("echo", { text: "hi" })),
  });
  const completed = events.find((e) => e.type === "message.completed") as
    | { data: { message: string; finishReason: string } }
    | undefined;
  assert(completed, "expected the fallback to fire — the channel post was not the turn's last act");
  assert(!completed!.data.message.toLowerCase().includes("nothing was changed"));
  assertEquals(res.text, completed!.data.message);
});

// The other half of the same fix: a channel post that genuinely IS the
// turn's last act still suppresses the fallback, even when an earlier,
// non-posting tool call preceded it (proves this is about recency, not mere
// presence-anywhere-in-the-turn).
Deno.test("runTurn emits NO fallback when a postsToChannel tool IS the last tool call of the turn", async () => {
  const agent = await loadAgent(TOY);
  agent.config.maxSteps = 2;
  agent.tools.notify = {
    description: "posts a status line to the channel (test double for postUpdate)",
    inputSchema: { type: "object", properties: {} },
    postsToChannel: true,
    execute: () => Promise.resolve({ posted: true }),
  };
  const { store } = memoryStoreCalls();
  const events: AgentEvent[] = [];
  const res = await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "echo then notify", store, emit: (e) => events.push(e),
    model: sequencedModel(toolCallChunks("echo", { text: "hi" }), toolCallChunks("notify", {})),
  });
  assert(!events.some((e) => e.type === "message.completed"), "expected NO fallback — the channel post was the turn's last act");
  assertEquals(res.text, "");
});

Deno.test("runTurn emits clientOnly tool call and does not execute it", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  const events: AgentEvent[] = [];
  await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "propose", store, emit: (e) => events.push(e),
    model: sequencedModel(toolCallChunks("propose_card", { title: "Diabetes cohort" })),
  });
  const ev = events.find((e) => e.type === "actions.requested") as { data: { actions: Array<{ clientOnly?: boolean; toolName: string }> } };
  assert(ev);
  const call = ev.data.actions[0];
  assertEquals(call.toolName, "propose_card");
  assertEquals(call.clientOnly, true);
  assert(!events.some((e) => e.type === "action.result")); // never executed
});

Deno.test("needsApproval tool waits for approval before executing", async () => {
  const agent = await loadAgent(TOY);
  // add a needsApproval tool in-memory
  agent.tools.guarded = {
    description: "guarded", inputSchema: { type: "object", properties: {} },
    needsApproval: true,
    execute: () => Promise.resolve({ ran: true }),
  };
  const decisions: Record<string, string | null> = { "r-1": null };
  const fn = (sql: string) => {
    if (sql.includes("INSERT INTO agents.approvals")) return Promise.resolve({ rows: [{ request_id: "r-1" }] });
    if (sql.includes("SELECT decision")) return Promise.resolve({ rows: [{ decision: decisions["r-1"] }] });
    if (sql.includes("RETURNING id, seq")) return Promise.resolve({ rows: [{ id: "t-1", seq: 1 }] });
    return Promise.resolve({ rows: [] });
  };
  const store = createStore(fn as never);
  const events: AgentEvent[] = [];
  const p = runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [], message: "go",
    store, emit: (e) => events.push(e),
    model: sequencedModel(toolCallChunks("guarded", {}), textChunks("done")),
    approvalPollMs: 10,
  });
  // approve shortly after the approval-request lands
  setTimeout(() => { decisions["r-1"] = "approve"; }, 50);
  await p;
  assert(events.some((e) => e.type === "input.requested"));
  assert(events.some((e) => e.type === "action.result"));
});

Deno.test("built-in skill tool loads skill content on demand", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  const events: AgentEvent[] = [];
  await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "how should you greet?", store, emit: (e) => events.push(e),
    model: sequencedModel(toolCallChunks("skill", { name: "greeting-style" }), textChunks("Ahoy!")),
  });
  const ev = events.find((e) => e.type === "action.result") as { data: { result: { output: unknown } } };
  assert(ev, "skill tool should have executed");
  const output = ev.data.result.output;
  assert(String(output).includes("Ahoy") || JSON.stringify(output).includes("Ahoy"));
});

Deno.test("built-in skill tool returns the directory of a SKILL.md skill", async () => {
  const agent = await loadAgent(TOY);
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/scripts`);
    await Deno.writeTextFile(`${dir}/SKILL.md`, "---\ndescription: d\n---\nRun scripts/hello by its absolute path.\n");
    agent.skills.push({ name: "with-scripts", description: "d", path: `${dir}/SKILL.md` });
    const { store } = memoryStoreCalls();
    const events: AgentEvent[] = [];
    await runTurn({
      agent, sessionId: "s-1", turnId: "t-1", history: [],
      message: "load it", store, emit: (e) => events.push(e),
      model: sequencedModel(toolCallChunks("skill", { name: "with-scripts" }), textChunks("ok")),
    });
    const ev = events.find((e) => e.type === "action.result") as { data: { result: { output: unknown } } };
    const output = ev.data.result.output as { dir?: string; content?: string };
    assertEquals(output.dir, dir);
    assert(output.content?.includes("scripts/hello"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("built-in skill tool returns available list for unknown skill", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  const events: AgentEvent[] = [];
  await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "load bogus", store, emit: (e) => events.push(e),
    model: sequencedModel(toolCallChunks("skill", { name: "bogus" }), textChunks("ok")),
  });
  const ev = events.find((e) => e.type === "action.result") as { data: { result: { output: unknown } } };
  assert(JSON.stringify(ev.data.result.output).includes("greeting-style"));
});

Deno.test("built-in skill tool: a second load in the same turn returns a short note, not the content again", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  const events: AgentEvent[] = [];
  await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "greet twice", store, emit: (e) => events.push(e),
    model: sequencedModel(
      toolCallChunks("skill", { name: "greeting-style" }, "c-1"),
      toolCallChunks("skill", { name: "greeting-style" }, "c-2"),
      textChunks("Ahoy!"),
    ),
  });
  const outputs = events.filter((e) => e.type === "action.result")
    .map((e) => (e as { data: { result: { output: unknown } } }).data.result.output as Record<string, unknown>);
  assertEquals(outputs.length, 2);
  assert(String(outputs[0].content).includes("Ahoy"), "first load carries the skill");
  assertEquals(outputs[1].alreadyLoaded, true);
  assertEquals(outputs[1].content, undefined, "second load must not resend the content");
  assert(String(outputs[1].note).includes("already loaded in this turn"));
  assert(String(outputs[1].note).includes("c-1"), "note points at the earlier call");
});

Deno.test("built-in skill tool: a later turn gets the full skill again (older outputs are truncated)", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  for (const turnId of ["t-1", "t-2"]) {
    const events: AgentEvent[] = [];
    await runTurn({
      agent, sessionId: "s-1", turnId, history: [],
      message: "how should you greet?", store, emit: (e) => events.push(e),
      model: sequencedModel(toolCallChunks("skill", { name: "greeting-style" }), textChunks("Ahoy!")),
    });
    const ev = events.find((e) => e.type === "action.result") as { data: { result: { output: { content?: string } } } };
    assert(ev.data.result.output.content?.includes("Ahoy"), `${turnId} should load the full skill`);
  }
});

// Fix round 1 (task-6-7-report.md), Finding 1: the built-in `agent` tool now
// ALWAYS routes through a real child session (ctx.spawn is required, no more
// in-process fallback) — see toolset.ts's agentTool/runAsChild. A bare
// runTurn() call (this file drives runTurn directly, not through
// handler.ts's startTurn) must wire RunTurnOpts.spawn itself, same as
// hooks.test.ts's makeChildSpawn.
interface FakeChild {
  status: "running" | "completed" | "failed";
  steps: Array<{ kind: string; name: string | null; payload: unknown }>;
}

function makeChildSpawn(agent: LoadedAgent, model: unknown): SpawnCapabilities {
  const children = new Map<string, FakeChild>();
  let n = 0;
  return createSpawnCapabilities({
    sessionId: "p-1",
    turnId: "pt-1",
    plugin: "toy-agent",
    agent: "toy",
    config: DEFAULT_CONTEXT_CONFIG,
    allowDetached: false,
    store: {
      countChildren: () => Promise.resolve({ live: 0, total: children.size }),
      listChildren: () => Promise.resolve([]),
      isUnattended: () => Promise.resolve(false),
      isChannelBound: () => Promise.resolve(false),
      createChildSession: () => {
        const id = `c-${++n}`;
        children.set(id, { status: "running", steps: [] });
        return Promise.resolve(id);
      },
      getHistory: (sessionId: string) => {
        const child = children.get(sessionId);
        return Promise.resolve(child ? [{ seq: 1, message: "", metadata: null, steps: child.steps }] : []);
      },
      getChild: (agentId: string) => {
        const child = children.get(agentId);
        return Promise.resolve(
          child
            ? { agentId, nickname: "Kid", subagent: null, status: child.status, startedAt: new Date(), detached: false }
            : null,
        );
      },
      failTurnsForSession: () => Promise.resolve(0),
      queueFollowUp: () => Promise.resolve(),
      takeFollowUps: () => Promise.resolve([]),
    },
    startChildTurn: (o) => {
      const child = children.get(o.sessionId)!;
      const target = o.subagent ? agent.subagents[o.subagent] : agent;
      const fakeStore = {
        addStep: (_turnId: string, _seq: number, kind: string, name: string | null, payload: unknown) => {
          child.steps.push({ kind, name, payload });
          return Promise.resolve();
        },
      };
      (async () => {
        try {
          await runTurn({
            agent: target, sessionId: o.sessionId, turnId: "ct-1", history: o.history ?? [],
            message: o.message, store: fakeStore as never, emit: (e) => publish(o.sessionId, e), model,
          });
          child.status = "completed";
        } catch {
          child.status = "failed";
        }
      })();
    },
  });
}

Deno.test("built-in agent tool runs a named subagent and returns its text", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  const events: AgentEvent[] = [];
  // Outer model delegates to the shouter; the SAME sequenced mock then serves
  // the nested run (call 2: subagent calls shout) and the follow-ups.
  const model = sequencedModel(
    toolCallChunks("agent", { agent: "shouter", prompt: "shout banana" }), // outer step 1
    toolCallChunks("shout", { text: "banana" }),                            // nested step 1
    textChunks("BANANA"),                                                   // nested step 2 (+ any further)
  );
  await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "delegate", store, emit: (e) => events.push(e), model,
    spawn: makeChildSpawn(agent, model),
  });
  const ev = events.find(
    (e) => e.type === "action.result" && (e as { data: { result: { toolName: string } } }).data.result.toolName === "agent",
  ) as { data: { result: { output?: { text?: string } } } };
  assert(ev, "agent tool should have executed");
  assertEquals(ev.data.result.output?.text, "BANANA");
});

// This only proves buildSdkTools' own `if (depth === 0)` gate works when
// `depth` is handed to it directly — it says nothing about where a REAL
// child turn's depth comes from. It kept passing, for the wrong reason,
// through the entire window where a real child turn (started via
// handler.ts's startChildTurn -> runTurn) always ran at depth 0 regardless
// (ctx.depth defaulted to 0 and nothing ever set it for a child), so a child
// could spawn a grandchild. See the test below for the fix (depth derived
// from store.isChildSession, not threaded) exercised through the real
// runTurn.
Deno.test("subagent runs do not get a nested agent tool (one level only)", async () => {
  const agent = await loadAgent(TOY);
  const { buildSdkTools } = await import("./toolset.ts");
  const nested = await buildSdkTools({ agent: agent.subagents.shouter, sessionId: "s-1", depth: 1 });
  assert(!("agent" in nested));
  const top = await buildSdkTools({ agent, sessionId: "s-1", depth: 0 });
  assert("agent" in top);
  assert("skill" in top);
});

// Fix round 2 (task-6-7-report.md): depth must come from durable state
// (agents.sessions.parent_session_id via store.isChildSession), not a value
// threaded down from spawn time — see handler.ts's startTurn and its own
// comment for why. This drives the REAL runTurn (not just buildSdkTools in
// isolation) with a depth value obtained from the REAL store.isChildSession,
// against a session genuinely shaped like a child (parent_session_id set),
// and inspects the actual tool schema sent to the model (via
// capturingModel) rather than reaching into buildSdkTools' return value —
// proving the tool is truly withheld from the model, not just absent from
// some intermediate object nothing downstream reads.
Deno.test("depth is derived from durable state: a child session's own turn never gets the agent tool, a top-level session's still does", async () => {
  const agent = await loadAgent(TOY);
  const query = (sql: string, params: unknown[] = []) => {
    if (sql.includes("SELECT parent_session_id FROM agents.sessions")) {
      const sid = params[0] as string;
      return Promise.resolve({ rows: [{ parent_session_id: sid === "child-1" ? "parent-1" : null }] });
    }
    return Promise.resolve({ rows: [] });
  };
  const store = createStore(query as never);

  const topDepth = (await store.isChildSession("top-1")) ? 1 : 0;
  const childDepth = (await store.isChildSession("child-1")) ? 1 : 0;
  assertEquals(topDepth, 0, "a session with no parent_session_id is depth 0");
  assertEquals(childDepth, 1, "a session WITH a parent_session_id is depth 1");

  const top = capturingModel(textChunks("ok"));
  await runTurn({
    agent, sessionId: "top-1", turnId: "t-1", history: [], message: "hi",
    store, emit: () => {}, model: top.model, depth: topDepth,
  });
  assert(
    top.calls[0].tools?.some((t: { name: string }) => t.name === "agent"),
    "a top-level turn must still get the built-in agent tool",
  );

  const child = capturingModel(textChunks("ok"));
  await runTurn({
    agent, sessionId: "child-1", turnId: "t-2", history: [], message: "hi",
    store, emit: () => {}, model: child.model, depth: childDepth,
  });
  assert(
    !child.calls[0].tools?.some((t: { name: string }) => t.name === "agent"),
    "a child session's own turn must NOT get the agent tool — this is what keeps depth capped at one level",
  );
});

// ToolContext.emit: the session path publishes a live tool.event and persists a
// `custom` step through the SAME stepSeq counter as every other step (asserted
// via the raw insert params here), so every persisted step this turn —
// including this one — has a unique, monotonically assigned seq and replays in
// real call order.
Deno.test("ToolContext.emit publishes a live tool.event and persists a custom step", async () => {
  const agent = await loadAgent(TOY);
  agent.tools.emitter = {
    description: "emits a custom progress event",
    inputSchema: { type: "object", properties: {} },
    execute: (_input: unknown, ctx?: { emit?: (name: string, data: unknown) => void }) => {
      ctx?.emit?.("progress", { step: 1 });
      return Promise.resolve({ ok: true });
    },
  };
  const inserted: Array<{ seq: number; kind: string; name: string | null; payload: unknown }> = [];
  const fn = (sql: string, params: unknown[] = []) => {
    if (sql.includes("RETURNING id, seq")) return Promise.resolve({ rows: [{ id: "t-1", seq: 1 }] });
    if (sql.includes("INSERT INTO agents.steps")) {
      inserted.push({ seq: params[1] as number, kind: params[2] as string, name: params[3] as string | null, payload: params[4] });
      return Promise.resolve({ rows: [] });
    }
    return Promise.resolve({ rows: [] });
  };
  const store = createStore(fn as never);
  const events: AgentEvent[] = [];
  await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "go", store, emit: (e) => events.push(e),
    model: sequencedModel(toolCallChunks("emitter", {}), textChunks("done")),
  });

  const live = events.find((e) => e.type === "tool.event") as { data: { name: string; payload: unknown } } | undefined;
  assert(live, "expected a live tool.event");
  assertEquals(live.data, { name: "progress", payload: { step: 1 } });

  const persisted = inserted.find((s) => s.kind === "custom");
  assert(persisted, "expected a persisted custom step");
  assertEquals(persisted!.name, "progress");
  assertEquals(persisted!.payload, JSON.stringify({ step: 1 }));

  // toolEmit shares the runner's single stepSeq counter, not a side
  // channel: every persisted step this turn has a distinct seq (no
  // collision with the surrounding tool-call/tool-result/text/finish
  // steps). NOTE: the custom step's seq is NOT guaranteed to fall between
  // its own tool-call and tool-result — the AI SDK invokes tool.execute()
  // as part of its own internal step processing, which can complete before
  // this loop's `await persist("tool-call", ...)` for the very call that
  // triggered it (verified empirically with this synchronous mock tool);
  // only seq-uniqueness/monotonicity is a runner.ts guarantee (see
  // runner.ts's toolEmit comment).
  const seqs = inserted.map((s) => s.seq);
  assertEquals(new Set(seqs).size, seqs.length, `duplicate seq: [${inserted.map((s) => `${s.kind}#${s.seq}`).join(", ")}]`);
});

// A tool that never calls ctx.emit (every other toy-agent tool, and the toy
// agent's own eve-eval-covered echo tool) must not produce a tool.event —
// the channel is opt-in per tool, not automatic.
Deno.test("a tool that never calls ctx.emit produces no tool.event", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  const events: AgentEvent[] = [];
  await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "echo", store, emit: (e) => events.push(e),
    model: sequencedModel(toolCallChunks("echo", { text: "hi" }), textChunks("done")),
  });
  assert(!events.some((e) => e.type === "tool.event"));
});

// Sticky tool-consent decisions: authoredTool's needsApproval branch checks
// store.getToolConsent(userId, plugin, agent, tool) BEFORE creating a one-shot
// approval request.
Deno.test("needsApproval tool with an 'always' consent on file executes immediately, no approval request", async () => {
  const agent = await loadAgent(TOY);
  agent.tools.guarded = {
    description: "guarded", inputSchema: { type: "object", properties: {} },
    needsApproval: true,
    execute: () => Promise.resolve({ ran: true }),
  };
  const { buildSdkTools } = await import("./toolset.ts");
  const consents = new Map([["user-1|toy-agent|toy|guarded", "always"]]);
  const store = {
    getToolConsent: (userId: string, plugin: string, agentName: string, tool: string) =>
      Promise.resolve(consents.get(`${userId}|${plugin}|${agentName}|${tool}`) ?? null),
    // Any call into the one-shot approval flow is a bug for this test.
    createApproval: () => Promise.reject(new Error("should not create an approval request")),
  };
  const tools = await buildSdkTools({
    agent, sessionId: "s-1", depth: 0, userId: "user-1", plugin: "toy-agent", agentName: "toy",
    // deno-lint-ignore no-explicit-any
    store: store as any,
  });
  const result = await (tools.guarded as { execute: (input: unknown) => Promise<unknown> }).execute({});
  assertEquals(result, { ran: true });
});

Deno.test("needsApproval tool with a 'never' consent on file is denied immediately, no approval request", async () => {
  const agent = await loadAgent(TOY);
  agent.tools.guarded = {
    description: "guarded", inputSchema: { type: "object", properties: {} },
    needsApproval: true,
    execute: () => Promise.resolve({ ran: true }),
  };
  const { buildSdkTools } = await import("./toolset.ts");
  const store = {
    getToolConsent: () => Promise.resolve("never" as const),
    createApproval: () => Promise.reject(new Error("should not create an approval request")),
  };
  const tools = await buildSdkTools({
    agent, sessionId: "s-1", depth: 0, userId: "user-1", plugin: "toy-agent", agentName: "toy",
    // deno-lint-ignore no-explicit-any
    store: store as any,
  });
  const result = await (tools.guarded as { execute: (input: unknown) => Promise<unknown> }).execute({});
  assertEquals(result, { error: "denied by user" });
});

Deno.test("needsApproval tool with no consent on file falls through to the one-shot approval flow", async () => {
  const agent = await loadAgent(TOY);
  agent.tools.guarded = {
    description: "guarded", inputSchema: { type: "object", properties: {} },
    needsApproval: true,
    execute: () => Promise.resolve({ ran: true }),
  };
  const { buildSdkTools } = await import("./toolset.ts");
  let created = false;
  const store = {
    getToolConsent: () => Promise.resolve(null),
    createApproval: () => {
      created = true;
      return Promise.resolve("r-1");
    },
    getApprovalDecision: () => Promise.resolve("approve"),
  };
  const tools = await buildSdkTools({
    agent, sessionId: "s-1", turnId: "t-1", depth: 0, userId: "user-1", plugin: "toy-agent", agentName: "toy",
    emit: () => {}, approvalPollMs: 5,
    // deno-lint-ignore no-explicit-any
    store: store as any,
  });
  const result = await (tools.guarded as { execute: (input: unknown) => Promise<unknown> }).execute({});
  assert(created, "expected createApproval to be called");
  assertEquals(result, { ran: true });
});

Deno.test("needsApproval tool with no userId skips the sticky lookup entirely (anonymous session)", async () => {
  const agent = await loadAgent(TOY);
  agent.tools.guarded = {
    description: "guarded", inputSchema: { type: "object", properties: {} },
    needsApproval: true,
    execute: () => Promise.resolve({ ran: true }),
  };
  const { buildSdkTools } = await import("./toolset.ts");
  const store = {
    getToolConsent: () => Promise.reject(new Error("should not be called without a userId")),
    createApproval: () => Promise.resolve("r-1"),
    getApprovalDecision: () => Promise.resolve("approve"),
  };
  const tools = await buildSdkTools({
    agent, sessionId: "s-1", turnId: "t-1", depth: 0, plugin: "toy-agent", agentName: "toy",
    emit: () => {}, approvalPollMs: 5,
    // deno-lint-ignore no-explicit-any
    store: store as any,
  });
  const result = await (tools.guarded as { execute: (input: unknown) => Promise<unknown> }).execute({});
  assertEquals(result, { ran: true });
});

Deno.test("built-in agent tool guards subagent lookup against prototype-polluting names", async () => {
  // "__proto__"/"constructor" resolve through the prototype chain on a
  // plain `subagents[name]` lookup (returning Object.prototype/Function
  // itself, not undefined) — must fall into the ordinary "unknown
  // subagent" result instead of crashing the turn on a bogus target.
  const agent = await loadAgent(TOY);
  const { buildSdkTools } = await import("./toolset.ts");
  const tools = await buildSdkTools({ agent, sessionId: "s-1", depth: 0 });
  const agentTool = tools.agent as { execute: (input: unknown) => Promise<unknown> };
  for (const bogus of ["__proto__", "constructor"]) {
    const result = await agentTool.execute({ agent: bogus, prompt: "hi" });
    assertEquals(result, { error: `unknown subagent "${bogus}"`, available: Object.keys(agent.subagents) });
  }
});

// Adjudicated core fix: ToolContext.sql must be restricted to authored
// (static agent.tools) tools. A provider-sourced (dynamic-tools.ts/MCP) tool
// is less trusted than a static, code-reviewed authored tool, so it must not
// get a live Postgres query function — see authoredTool's `isAuthored` param
// in toolset.ts.
Deno.test("authored tools get ToolContext.sql; provider-sourced (dynamic-tools) tools do not", async () => {
  const agent = await loadAgent(TOY);
  agent.tools.authoredEcho = {
    description: "authored tool reporting whether ctx.sql is wired",
    inputSchema: { type: "object", properties: {} },
    execute: (_input: unknown, ctx?: { sql?: unknown }) => Promise.resolve({ hasSql: typeof ctx?.sql === "function" }),
  };
  agent.toolProvider = () =>
    Promise.resolve({
      dynamicEcho: {
        description: "provider-sourced tool reporting whether ctx.sql is wired",
        inputSchema: { type: "object", properties: {} },
        execute: (_input: unknown, ctx?: { sql?: unknown }) => Promise.resolve({ hasSql: typeof ctx?.sql === "function" }),
      },
    });
  const { buildSdkTools } = await import("./toolset.ts");
  const tools = await buildSdkTools({
    agent, sessionId: "s-1", depth: 0,
    hookCtx: { sessionId: "s-1", env: () => undefined, sql: (_q: string) => Promise.resolve({ rows: [] }) },
  });

  const authoredResult = await (tools.authoredEcho as { execute: (input: unknown) => Promise<unknown> }).execute({});
  assertEquals(authoredResult, { hasSql: true });

  const dynamicResult = await (tools.dynamicEcho as { execute: (input: unknown) => Promise<unknown> }).execute({});
  assertEquals(dynamicResult, { hasSql: false });
});

// ---------------------------------------------------------------------------
// Task 3: onTurnEnd + buildUserMessage.
// ---------------------------------------------------------------------------

Deno.test("runTurn: onTurnEnd receives the final text and finishReason", async () => {
  const agent = await loadAgent(TOY);
  // Collected rather than held in a `let ... | null`: TS narrows such a
  // binding to `null` at the read site (it cannot see the callback assign to
  // it), which made `seen?.text` an access on `never`. An array also lets the
  // test say the hook ran EXACTLY once, which the nullable form never checked.
  const seen: { text: string; finishReason: string }[] = [];
  agent.config.onTurnEnd = (turn: { text: string; finishReason: string }) => {
    seen.push(turn);
    return Promise.resolve();
  };
  const { store } = memoryStoreCalls();
  const out = await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "hello", store, emit: () => {},
    model: sequencedModel(textChunks("all done")),
    hookCtx: fakeHookCtx(),
  });
  assertEquals(out.text, "all done");
  assertEquals(seen.length, 1, "onTurnEnd must run exactly once per turn");
  assertEquals(seen[0]?.text, "all done");
  assertEquals(seen[0]?.finishReason, "stop");
});

Deno.test("runTurn: a throwing onTurnEnd does not fail the turn", async () => {
  const agent = await loadAgent(TOY);
  agent.config.onTurnEnd = () => Promise.reject(new Error("stop hook exploded"));
  const { store } = memoryStoreCalls();
  const out = await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "hello", store, emit: () => {},
    model: sequencedModel(textChunks("done")),
    hookCtx: fakeHookCtx(),
  });
  assertEquals(out.text, "done");
});

// Controller ruling (task-3): onTurnEnd runs AFTER persistText() and the turn
// has already succeeded, so a missing hookCtx must neither throw (that would
// retro-fail completed work) nor silently no-op (a configured-but-unrunnable
// hook is a caller wiring bug worth surfacing) — it warns and skips.
Deno.test("runTurn: a configured onTurnEnd hook with no hookCtx warns and is skipped, without failing the turn", async () => {
  const agent = await loadAgent(TOY);
  let called = false;
  agent.config.onTurnEnd = () => {
    called = true;
    return Promise.resolve();
  };
  const { store } = memoryStoreCalls();
  const warnings: unknown[][] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };
  let out: { text: string; finishReason: string };
  try {
    out = await runTurn({
      agent, sessionId: "s-1", turnId: "t-1", history: [],
      message: "hello", store, emit: () => {},
      model: sequencedModel(textChunks("done")),
      // no hookCtx
    });
  } finally {
    console.warn = originalWarn;
  }
  assertEquals(out.text, "done");
  assert(!called, "onTurnEnd must not run without a hookCtx");
  assert(
    warnings.some((args) => String(args[0]).includes("onTurnEnd") && String(args[0]).includes("hookCtx")),
    `expected a console.warn mentioning onTurnEnd/hookCtx, got: ${JSON.stringify(warnings)}`,
  );
});

Deno.test("runTurn: buildUserMessage rewrites the user message reaching the model", async () => {
  const agent = await loadAgent(TOY);
  agent.config.buildUserMessage = (base: string) => Promise.resolve(`${base}\n\n<extra>attached</extra>`);
  const { store } = memoryStoreCalls();
  const { model, calls } = capturingModel(textChunks("ok"));
  const out = await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "build it", store, emit: () => {}, model,
    hookCtx: fakeHookCtx(),
  });
  assertEquals(out.text, "ok");
  assertEquals(calls.length, 1);
  const userMsg = calls[0].prompt.find((m: { role: string }) => m.role === "user");
  assert(userMsg, "expected a user message in the model's prompt");
  // ai@6 normalizes a string `content` into a text-part array at the
  // LanguageModelV3Prompt level (verified via a scratch probe of
  // streamText's doStream options) — reassemble it back to plain text.
  // deno-lint-ignore no-explicit-any
  const userText = Array.isArray(userMsg.content)
    ? userMsg.content.map((p: { text?: string }) => p.text ?? "").join("")
    : userMsg.content;
  assertEquals(userText, "build it\n\n<extra>attached</extra>");
});

// The system prompt is cache-pointed (withSystemCachePoint) precisely because
// it is stable across turns. Attachments folded into it by buildUserMessage
// would invalidate the prompt cache on every request — genuinely constrain
// this by reading the model's actual system message, not just runTurn's
// return value.
Deno.test("runTurn: buildUserMessage leaves the (cache-pointed) system prompt untouched", async () => {
  const agent = await loadAgent(TOY);
  agent.config.buildUserMessage = (base: string) => Promise.resolve(`${base} EXTRA`);
  const { store } = memoryStoreCalls();
  const { model, calls } = capturingModel(textChunks("ok"));
  await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "hi", store, emit: () => {}, model,
    hookCtx: fakeHookCtx(),
  });
  const systemMsg = calls[0].prompt.find((m: { role: string }) => m.role === "system");
  assert(systemMsg, "expected a system message in the model's prompt");
  assert(
    !String(systemMsg.content).includes("EXTRA"),
    "buildUserMessage must not leak into the cache-pointed system prompt",
  );
});

Deno.test("runTurn: a configured buildUserMessage hook without a hookCtx fails loudly instead of silently skipping the hook", async () => {
  const agent = await loadAgent(TOY);
  agent.config.buildUserMessage = (base: string) => Promise.resolve(base);
  const { store } = memoryStoreCalls();
  await assertRejects(
    () =>
      runTurn({
        agent, sessionId: "s-1", turnId: "t-1", history: [],
        message: "hello", store, emit: () => {},
        model: sequencedModel(textChunks("hi")), // no hookCtx
      }),
    Error,
    "hookCtx",
  );
});

// --- Compaction-trigger usage accounting -----------------------------------
// ai@6's fullStream carries per-step usage ONLY on `finish-step`; the terminal
// `finish` part carries `totalUsage`, which its own types document as "the sum
// of all step usages". runner.ts must persist the LAST step's inputTokens as a
// separate `lastStepInputTokens` field, because that — not the sum — is what
// approximates how full the context window is. store.ts's getLastTurnUsage
// feeds it straight into compact.ts's compaction threshold.
// deno-lint-ignore no-explicit-any
function usageCapturingStore(): { store: ReturnType<typeof createStore>; inserted: Array<{ kind: string; usage: any }> } {
  // deno-lint-ignore no-explicit-any
  const inserted: Array<{ kind: string; usage: any }> = [];
  const fn = (sql: string, params: unknown[]) => {
    if (sql.includes("INSERT INTO agents.steps")) {
      inserted.push({
        kind: params[2] as string,
        usage: params[5] == null ? null : JSON.parse(params[5] as string),
      });
    }
    if (sql.includes("RETURNING id, seq")) return Promise.resolve({ rows: [{ id: "t-1", seq: 1 }] });
    return Promise.resolve({ rows: [] });
  };
  return { store: createStore(fn as never), inserted };
}

Deno.test("a multi-step turn persists the LAST step's input tokens, not the summed total", async () => {
  const agent = await loadAgent(TOY);
  const { store, inserted } = usageCapturingStore();

  // Step 1 prefills 30_000 tokens and calls a tool; step 2 prefills 30_400
  // (the tool result appended to the same context). totalUsage sums those to
  // 60_400 — a number describing no context that ever existed.
  const step1 = [
    { type: "tool-call", toolCallId: "c-1", toolName: "shout", input: JSON.stringify({ text: "hi" }) },
    {
      type: "finish",
      finishReason: { unified: "tool-calls", raw: "tool-calls" },
      usage: { inputTokens: { total: 30_000 }, outputTokens: { total: 10 } },
    },
  ];
  const step2 = [
    { type: "text-start", id: "1" },
    { type: "text-delta", id: "1", delta: "done" },
    { type: "text-end", id: "1" },
    {
      type: "finish",
      finishReason: { unified: "stop", raw: "stop" },
      usage: { inputTokens: { total: 30_400 }, outputTokens: { total: 4 } },
    },
  ];
  await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "shout", store, emit: () => {},
    model: sequencedModel(step1, step2),
  });

  const finish = inserted.find((s) => s.kind === "finish");
  assert(finish, "no finish step was persisted");
  assertEquals(finish.usage.lastStepInputTokens, 30_400);
  // The summed total is still persisted under its billing name — it is just
  // no longer what the compaction threshold reads.
  assertEquals(finish.usage.inputTokens, 60_400);
});

Deno.test("a single-step turn's lastStepInputTokens equals its only step's prefill", async () => {
  const agent = await loadAgent(TOY);
  const { store, inserted } = usageCapturingStore();
  await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "hi", store, emit: () => {},
    model: sequencedModel([
      { type: "text-start", id: "1" },
      { type: "text-delta", id: "1", delta: "yo" },
      { type: "text-end", id: "1" },
      {
        type: "finish",
        finishReason: { unified: "stop", raw: "stop" },
        usage: { inputTokens: { total: 4_242 }, outputTokens: { total: 2 } },
      },
    ]),
  });
  const finish = inserted.find((s) => s.kind === "finish");
  assert(finish, "no finish step was persisted");
  assertEquals(finish.usage.lastStepInputTokens, 4_242);
  assertEquals(finish.usage.inputTokens, 4_242);
});

// ---------------------------------------------------------------------------
// Task 12 (2026-08-27-agent-orchestration): agent_send / prepareStep. A child
// has exactly ONE turn, so a message queued for it (spawn.ts's sendToChild)
// is only meaningful DURING that turn — prepareStep is the only hook that
// runs BETWEEN steps of an already-streaming turn. See
// .superpowers/sdd/2026-08-27-agent-orchestration/task-12-brief.md.
// ---------------------------------------------------------------------------

Deno.test("makePrepareStep injects a pending follow-up before the next step", async () => {
  const drained: string[] = [];
  const { prepareStep: prepare } = makePrepareStep({
    sessionId: "c-1",
    store: {
      takeFollowUps: (sid: string) => {
        drained.push(sid);
        return Promise.resolve([{ message: "stop and summarize", originChildSessionId: null }]);
      },
    },
  });
  const out = await prepare({ messages: [{ role: "user", content: "go" }] } as never);
  assertEquals(drained, ["c-1"]);
  const msgs = (out as { messages: unknown[] }).messages;
  assertEquals(msgs.length, 2);
  assert(JSON.stringify(msgs[1]).includes("stop and summarize"));
});

Deno.test("makePrepareStep leaves messages untouched when nothing is pending", async () => {
  const { prepareStep: prepare } = makePrepareStep({
    sessionId: "c-1",
    store: { takeFollowUps: () => Promise.resolve([]) },
  });
  const out = await prepare({ messages: [{ role: "user", content: "go" }] } as never);
  assertEquals(out, {});
});

Deno.test("runTurn wires prepareStep to drain a child session's pending follow-ups between steps", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  const drainCalls: number[] = [];
  const wrapped = {
    ...store,
    takeFollowUps: (_sid: string) => {
      drainCalls.push(drainCalls.length);
      // Nothing pending before step 1; a message lands before step 2.
      return Promise.resolve(
        drainCalls.length === 1 ? [] : [{ message: "please wrap up now", originChildSessionId: null }],
      );
    },
  };
  const { model, calls } = capturingModel(toolCallChunks("echo", { text: "hi" }), textChunks("done"));
  await runTurn({
    agent, sessionId: "c-1", turnId: "t-1", history: [],
    message: "start", store: wrapped as never, emit: () => {},
    model, depth: 1,
  });
  assert(drainCalls.length >= 2, "prepareStep should run before each step of a child's turn");
  const secondCallPrompt = JSON.stringify(calls[1]?.prompt ?? calls[1]);
  assert(secondCallPrompt.includes("please wrap up now"), "the pending follow-up should reach the model's next step");
});

// --- agent_stop's interrupt half (aborts.ts) --------------------------------
//
// The signal must reach the PROVIDER call, not merely be accepted by runTurn:
// what an interrupt has to cancel is the in-flight model request, which is
// the only thing here that can be mid-flight for minutes while the child
// keeps calling tools and keeps billing.
Deno.test("runTurn hands its abort signal to the model call", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  const controller = new AbortController();
  const { model, calls } = capturingModel(textChunks("done"));
  await runTurn({
    agent, sessionId: "c-1", turnId: "t-1", history: [],
    message: "explore", store, emit: () => {},
    model, depth: 1, abortSignal: controller.signal,
  });
  assertEquals(calls[0].abortSignal, controller.signal, "the model call must receive the turn's abort signal");
});

// ai emits an `abort` part and then simply ENDS the stream. Left unhandled,
// runTurn would return normally and a stopped turn would be reported as a
// completed one — and handler.ts would take its success path, delivery to the
// parent included, for a turn that produced nothing.
Deno.test("an aborted turn fails (and persists why) rather than reporting a completed turn", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  const steps: Array<{ kind: string; payload: unknown }> = [];
  const recording = {
    ...store,
    addStep: (_t: string, _s: number, kind: string, _n: unknown, payload: unknown) => {
      steps.push({ kind, payload });
      return Promise.resolve();
    },
  };
  const controller = new AbortController();
  const model = new MockLanguageModelV3({
    // Stalls until the abort lands — the shape a real long child turn has
    // when its parent stops it.
    // deno-lint-ignore no-explicit-any
    doStream: async (options: any) => {
      await new Promise<void>((resolve) => {
        if (options.abortSignal?.aborted) return resolve();
        options.abortSignal?.addEventListener("abort", () => resolve());
      });
      // An empty stream rather than simulateReadableStream: the latter
      // schedules a real timer per chunk, and nothing consumes them once the
      // turn has been aborted — Deno's leak sanitizer counts those.
      return {
        stream: new ReadableStream({
          start(c) {
            c.close();
          },
        }),
      };
    },
  });
  const run = runTurn({
    agent, sessionId: "c-1", turnId: "t-1", history: [],
    message: "explore", store: recording as never, emit: () => {},
    model, depth: 1, abortSignal: controller.signal,
  });
  controller.abort();
  const err = await assertRejects(() => run, Error);
  assert(err.message.includes("aborted"), `expected an abort failure, got: ${err.message}`);
  const errorStep = steps.find((s) => s.kind === "error");
  assert(errorStep, "an aborted turn must persist an error step so a replay shows why it stops here");
  assert(
    JSON.stringify(errorStep.payload).includes("aborted"),
    `the persisted reason must say the turn was aborted, got: ${JSON.stringify(errorStep.payload)}`,
  );
});

Deno.test("runTurn never calls takeFollowUps for a top-level (non-child) turn — the hot-path cost note", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  let called = false;
  const wrapped = {
    ...store,
    takeFollowUps: (_sid: string) => {
      called = true;
      return Promise.resolve([]);
    },
  };
  await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "hi", store: wrapped as never, emit: () => {},
    model: sequencedModel(textChunks("ok")),
    // depth omitted entirely — the overwhelmingly common (top-level) case.
  });
  assertEquals(called, false, "a top-level turn must not query the follow-up queue at all");
});

// --- model-call retry wiring (service/retry.ts) ------------------------------

// A rate limit that arrives as an `error` PART rather than a rejection — the
// case runner.ts's own comment flags, and the one a naive
// withModelRetry(() => streamText(...)) cannot see at all.
const rateLimited = () =>
  new APICallError({
    message: "rate limit exceeded",
    url: "https://example.test/v1",
    requestBodyValues: {},
    statusCode: 429,
  });

Deno.test("runTurn retries a 429 that arrives before any output, and publishes model.retrying", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  const events: AgentEvent[] = [];
  const waits: number[] = [];

  const res = await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "hello", store, emit: (e) => events.push(e),
    model: sequencedModel([{ type: "error", error: rateLimited() }], textChunks("hi there")),
    retrySleep: (ms) => (waits.push(ms), Promise.resolve()),
  });

  assertEquals(res.text, "hi there");
  assertEquals(waits, [5_000]);
  const retrying = events.filter((e) => e.type === "model.retrying");
  assertEquals(retrying.length, 1);
  const data = (retrying[0] as { data: { attempt: number; delayMs: number; phase: string; turnId?: string } }).data;
  assertEquals(data.attempt, 1);
  assertEquals(data.delayMs, 5_000);
  assertEquals(data.phase, "turn");
  assertEquals(data.turnId, "t-1");
  // The abandoned attempt contributed no text and no duplicate turn boundary.
  assertEquals(events.filter((e) => e.type === "turn.completed").length, 1);
  assertEquals(
    events.filter((e) => e.type === "message.appended").map((e) => (e as { data: { messageDelta: string } }).data.messageDelta),
    ["hi there"],
  );
});

Deno.test("runTurn does not retry a 401 — it fails the turn on the first attempt", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  const events: AgentEvent[] = [];
  const waits: number[] = [];
  let starts = 0;

  const model = new MockLanguageModelV3({
    doStream: () => {
      starts++;
      return Promise.resolve({
        stream: simulateReadableStream({
          chunks: [{
            type: "error",
            error: new APICallError({
              message: "invalid api key",
              url: "https://example.test/v1",
              requestBodyValues: {},
              statusCode: 401,
            }),
          }],
        }),
      });
    },
  });

  await assertRejects(() =>
    runTurn({
      agent, sessionId: "s-1", turnId: "t-1", history: [],
      message: "hello", store, emit: (e) => events.push(e),
      model,
      retrySleep: (ms) => (waits.push(ms), Promise.resolve()),
    })
  );

  assertEquals(starts, 1, "an auth failure must not be re-requested");
  assertEquals(waits, []);
  assertEquals(events.filter((e) => e.type === "model.retrying").length, 0);
});

Deno.test("runTurn does NOT retry a 429 that arrives after text was already emitted", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  const events: AgentEvent[] = [];
  const waits: number[] = [];
  let starts = 0;

  const model = new MockLanguageModelV3({
    doStream: () => {
      starts++;
      return Promise.resolve({
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start", id: "1" },
            { type: "text-delta", id: "1", delta: "partial" },
            { type: "error", error: rateLimited() },
          ],
        }),
      });
    },
  });

  // Retrying here would re-stream "partial" into the channel a second time.
  // The contract is pre-output only, so the turn fails instead.
  await assertRejects(() =>
    runTurn({
      agent, sessionId: "s-1", turnId: "t-1", history: [],
      message: "hello", store, emit: (e) => events.push(e),
      model,
      retrySleep: (ms) => (waits.push(ms), Promise.resolve()),
    })
  );

  assertEquals(starts, 1);
  assertEquals(waits, []);
  assertEquals(events.filter((e) => e.type === "message.appended").length, 1);
});

// The retry contract is defined over stream PARTS, but prepareStep fires
// BEFORE any part exists — and for a child turn it is DESTRUCTIVE
// (takeFollowUps is a DELETE ... RETURNING). An abandoned attempt therefore
// takes the row out of the queue and then throws away the prompt it was
// injected into. Without makePrepareStep's carry-across buffer the message is
// gone from both the database and the retried request, while sendToChild has
// already told the sender it was queued.
Deno.test("a retried child turn still delivers a follow-up the abandoned attempt drained", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  let drains = 0;
  const wrapped = {
    ...store,
    takeFollowUps: (_sid: string) => {
      drains++;
      // DELETE ... RETURNING: only the FIRST drain ever sees the row.
      return Promise.resolve(
        drains === 1 ? [{ message: "stop and summarize", originChildSessionId: null }] : [],
      );
    },
  };

  // capturingModel records each doStream call's options, so the assertions
  // below read the prompt the model was ACTUALLY handed on each attempt.
  const { model, calls } = capturingModel([{ type: "error", error: rateLimited() }], textChunks("ok"));
  const waits: number[] = [];
  const res = await runTurn({
    agent, sessionId: "c-1", turnId: "t-1", history: [],
    message: "explore", store: wrapped as never, emit: () => {},
    model, depth: 1,
    retrySleep: (ms) => (waits.push(ms), Promise.resolve()),
  });

  assertEquals(res.text, "ok");
  assertEquals(waits, [5_000], "the 429 must have been retried");
  assertEquals(calls.length, 2, "the model must have been called twice");
  assertEquals(drains, 2, "the retried attempt runs prepareStep again");
  assert(
    JSON.stringify(calls[0]?.prompt).includes("stop and summarize"),
    "sanity: the first attempt did receive the follow-up",
  );
  // The queue is empty by now, so ONLY the carry-across buffer can put the
  // message in front of the model on the second attempt.
  assert(
    JSON.stringify(calls[1]?.prompt).includes("stop and summarize"),
    "the drained follow-up never reached the model on the retry: " + JSON.stringify(calls[1]?.prompt),
  );
});

// The buffer must not turn "delivered once" into "delivered every step".
// Worth pinning because the two facts that make it safe are both non-obvious:
// a committing part from step 1 clears the buffer before step 2 prepareStep
// runs, AND ai@6 per-step "messages" override does NOT persist into later
// steps (verified here - step 2 prompt is the SDK own accumulated
// conversation, with no trace of step 1 override). So the message reaches the
// model exactly once, which is the pre-existing semantic the carry-across
// buffer had to preserve rather than change.
Deno.test("a follow-up delivered to one step is not re-injected into the next", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  let drains = 0;
  const wrapped = {
    ...store,
    takeFollowUps: (_sid: string) => {
      drains++;
      return Promise.resolve(
        drains === 1 ? [{ message: "wrap up now", originChildSessionId: null }] : [],
      );
    },
  };
  const { model, calls } = capturingModel(toolCallChunks("echo", { text: "hi" }), textChunks("done"));

  await runTurn({
    agent, sessionId: "c-1", turnId: "t-1", history: [],
    message: "start", store: wrapped as never, emit: () => {},
    model, depth: 1,
  });

  assert(drains >= 2, "prepareStep runs before each step");
  const per = calls.map((c) => JSON.stringify(c?.prompt ?? c).split("wrap up now").length - 1);
  const total = per.reduce((a: number, b: number) => a + b, 0);
  assertEquals(total, 1, "the follow-up must reach the model exactly once across the turn, got " + per);
  assertEquals(per[0], 1, "and it must be the step it was injected into that carried it");
});

// The test above drains at step 0, which is the case that was ALREADY safe:
// the seal clears the buffer before step 1 ever asks. The dangerous case is a
// message that arrives LATER — which is the case agent_send exists for, since
// a message sent while the child is inside a long tool call reaches step >= 1
// by construction. After the stream has sealed there is no further attempt to
// carry into, so continuing to carry is not merely redundant, it re-injects
// the same instruction into every remaining step of the turn.
Deno.test("a follow-up arriving at a LATER step is delivered once, not re-injected into every remaining step", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  let drains = 0;
  const wrapped = {
    ...store,
    takeFollowUps: (_sid: string) => {
      drains++;
      // Nothing queued before step 0; the message lands during the turn, on
      // the SECOND drain.
      return Promise.resolve(
        drains === 2 ? [{ message: "do X now", originChildSessionId: null }] : [],
      );
    },
  };
  // Three steps: two tool calls (distinct ids) then a closing text step, so
  // there are two prepareStep calls AFTER the one that picked the message up.
  const { model, calls } = capturingModel(
    toolCallChunks("echo", { text: "one" }, "c-1"),
    toolCallChunks("echo", { text: "two" }, "c-2"),
    textChunks("done"),
  );

  await runTurn({
    agent, sessionId: "c-1", turnId: "t-1", history: [],
    message: "start", store: wrapped as never, emit: () => {},
    model, depth: 1,
  });

  assert(drains >= 3, "the turn must have run at least three steps, got " + drains);
  const per = calls.map((c) => JSON.stringify(c?.prompt ?? c).split("do X now").length - 1);
  const total = per.reduce((a: number, b: number) => a + b, 0);
  assertEquals(total, 1, "the follow-up must reach the model exactly once across the turn, per-step counts: " + per);
});

Deno.test("resolveMaxSteps overrides the configured step budget per turn", async () => {
  const agent = await loadAgent(TOY);
  agent.config.maxSteps = 25;
  agent.config.resolveMaxSteps = () => Promise.resolve(1);
  const { store } = memoryStoreCalls();
  const model = sequencedModel(toolCallChunks("echo", { text: "a" }), textChunks("done"));
  await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [], message: "go", store, emit: () => {},
    model, hookCtx: fakeHookCtx(),
  });
  assertEquals(model.doStreamCalls.length, 1, "one model step, then the overridden budget stops the turn");
});

Deno.test("resolveMaxSteps returning undefined keeps the configured budget", async () => {
  const agent = await loadAgent(TOY);
  agent.config.maxSteps = 25;
  agent.config.resolveMaxSteps = () => Promise.resolve(undefined);
  const { store } = memoryStoreCalls();
  const model = sequencedModel(toolCallChunks("echo", { text: "a" }), textChunks("done"));
  await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [], message: "go", store, emit: () => {},
    model, hookCtx: fakeHookCtx(),
  });
  assertEquals(model.doStreamCalls.length, 2);
});

// A tool that throws is reported to the model inside the turn by the AI SDK
// (a `tool-error` stream part). It must also be persisted, or a replayed
// session backfills the call with the "turn was interrupted" placeholder,
// which is false.
Deno.test("a throwing tool persists a failed tool-result step and emits a failed action.result", async () => {
  const agent = await loadAgent(TOY);
  agent.tools.breaker = {
    description: "always throws",
    inputSchema: { type: "object", properties: {} },
    execute: () => Promise.reject(new Error("old_text not found in file")),
  };
  const inserted: Array<{ kind: string; name: string | null; payload: unknown }> = [];
  const fn = (sql: string, params: unknown[] = []) => {
    if (sql.includes("RETURNING id, seq")) return Promise.resolve({ rows: [{ id: "t-1", seq: 1 }] });
    if (sql.includes("INSERT INTO agents.steps")) {
      inserted.push({ kind: params[2] as string, name: params[3] as string | null, payload: params[4] });
    }
    return Promise.resolve({ rows: [] });
  };
  const events: AgentEvent[] = [];
  await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "edit it", store: createStore(fn as never), emit: (e) => events.push(e),
    model: sequencedModel(toolCallChunks("breaker", {}), textChunks("that failed")),
  });

  const step = inserted.find((s) => s.kind === "tool-result");
  assert(step, `expected a persisted tool-result step, got [${inserted.map((s) => s.kind).join(", ")}]`);
  assertEquals(step!.name, "breaker");
  const payload = typeof step!.payload === "string" ? JSON.parse(step!.payload) : step!.payload;
  assertEquals(payload, { toolCallId: "c-1", output: { error: "old_text not found in file" }, isError: true });

  const result = events.find((e) => e.type === "action.result") as
    | { data: { status: string; result: { callId: string; output: unknown }; error?: { message: string } } }
    | undefined;
  assert(result, "expected an action.result event");
  assertEquals(result!.data.status, "failed");
  assertEquals(result!.data.result.callId, "c-1");
  assertEquals(result!.data.result.output, { error: "old_text not found in file" });
  assertEquals(result!.data.error?.message, "old_text not found in file");
});

// --- mid-turn compaction (context/midturn.ts) --------------------------------

// What store.takeSteerableFollowUps returns for a turn that is still running.
const drained = (messages: string[]) => ({ messages, turnRunning: true, turnError: null });

// Every persisted step, payload parsed — enough to replay the turn through
// history.ts afterwards.
function stepCapturingStore() {
  const steps: Array<{ kind: string; name: string | null; payload: unknown }> = [];
  const fn = (sql: string, params: unknown[] = []) => {
    if (sql.includes("RETURNING id, seq")) return Promise.resolve({ rows: [{ id: "t-2", seq: 2 }] });
    if (sql.includes("INSERT INTO agents.steps")) {
      steps.push({
        kind: params[2] as string,
        name: params[3] as string | null,
        payload: params[4] == null ? null : JSON.parse(params[4] as string),
      });
    }
    return Promise.resolve({ rows: [] });
  };
  return { store: createStore(fn as never), steps };
}

// Each echo carries ~10k chars in its input AND its output, so every step
// adds ~5k tokens to the prompt; a 17k ceiling is crossed after 3-4 steps.
const BIG = (ch: string) => ch.repeat(10_000);
async function compactingTurn(opts: {
  compactAtTokens: number;
  summarizer: (req: { system: string; messages: unknown[] }) => Promise<string>;
  history?: unknown[];
  modelId?: { provider?: string; modelId?: string };
}) {
  const base = await loadAgent(TOY);
  const agent: LoadedAgent = {
    ...base,
    config: { ...base.config, context: { ...DEFAULT_CONTEXT_CONFIG, compactAtTokens: opts.compactAtTokens } },
  };
  const { store, steps } = stepCapturingStore();
  const events: AgentEvent[] = [];
  const { model, calls } = capturingModelAs(
    opts.modelId ?? {},
    toolCallChunks("echo", { text: BIG("A") }, "c-1"),
    toolCallChunks("echo", { text: BIG("B") }, "c-2"),
    toolCallChunks("echo", { text: BIG("C") }, "c-3"),
    toolCallChunks("echo", { text: BIG("D") }, "c-4"),
    textChunks("done"),
  );
  const res = await runTurn({
    agent, sessionId: "s-1", turnId: "t-2", history: opts.history ?? [],
    message: "please echo four things", store, emit: (e) => events.push(e),
    model, summarizer: opts.summarizer,
  });
  return { res, calls, steps, events };
}

// deno-lint-ignore no-explicit-any
function assertNoOrphanResults(prompt: any[]) {
  const calls = new Set<string>();
  for (const m of prompt) {
    if (m.role === "assistant") for (const p of m.content) if (p.type === "tool-call") calls.add(p.toolCallId);
    if (m.role === "tool") for (const p of m.content) assert(calls.has(p.toolCallId), `orphan result ${p.toolCallId}`);
  }
}

Deno.test("mid-turn compaction: a turn over the threshold gets a compacted prompt on the next step", async () => {
  const seen: string[] = [];
  const { res, calls, steps, events } = await compactingTurn({
    compactAtTokens: 17_000,
    summarizer: (req) => {
      seen.push(JSON.stringify(req.messages));
      return Promise.resolve("SUMMARY: echoed A and B");
    },
  });
  assertEquals(res.text, "done");
  assertEquals(calls.length, 5);
  const last = calls[4].prompt;
  const s = JSON.stringify(last);
  assert(!s.includes(BIG("A")), "the oldest tool call/output must be gone");
  assert(s.includes("SUMMARY: echoed A and B"), "the summary must be in the prompt");
  assert(s.includes("Summary of earlier work in this turn"), "the summary must be labelled as such");
  assert(s.includes("please echo four things"), "the user message must survive intact");
  // The latest tool pair is intact: its call and its result.
  type PromptMsg = { role: string; content: Array<{ toolCallId?: string }> };
  const has = (role: string) => (m: PromptMsg) => m.role === role && m.content.some((p) => p.toolCallId === "c-4");
  const lastCall = (last as PromptMsg[]).find(has("assistant"));
  const lastResult = (last as PromptMsg[]).find(has("tool"));
  assert(lastCall && lastResult, "the latest tool pair must be intact");
  assertNoOrphanResults(last);
  assertEquals(last[0].role, "system", "the system prompt is kept");
  // The summarizer saw what was compacted away.
  assert(seen.length >= 1 && seen[0].includes("AAAA"));
  // A checkpoint step was persisted and an event emitted.
  const cps = steps.filter((st) => st.kind === "compaction");
  assert(cps.length >= 1);
  assertEquals((cps[0].payload as { midTurn: boolean }).midTurn, true);
  const ev = events.find((e) => e.type === "context.compacted") as { data: { midTurn?: boolean; turnId?: string } } | undefined;
  assert(ev && ev.data.midTurn === true && ev.data.turnId === "t-2");
});

Deno.test("mid-turn compaction: a skill load it summarized away is sent in full again", async () => {
  const base = await loadAgent(TOY);
  const agent: LoadedAgent = {
    ...base,
    config: { ...base.config, context: { ...DEFAULT_CONTEXT_CONFIG, compactAtTokens: 17_000 } },
  };
  const { store, steps } = stepCapturingStore();
  const events: AgentEvent[] = [];
  const { model } = capturingModel(
    toolCallChunks("skill", { name: "greeting-style" }, "c-1"),
    toolCallChunks("echo", { text: BIG("A") }, "c-2"),
    toolCallChunks("echo", { text: BIG("B") }, "c-3"),
    toolCallChunks("echo", { text: BIG("C") }, "c-4"),
    toolCallChunks("echo", { text: BIG("D") }, "c-5"),
    toolCallChunks("skill", { name: "greeting-style" }, "c-6"),
    textChunks("done"),
  );
  await runTurn({
    agent, sessionId: "s-1", turnId: "t-2", history: [],
    message: "greet, echo, greet", store, emit: (e) => events.push(e), model,
    summarizer: () => Promise.resolve("SUMMARY"),
  });
  const cp = steps.find((st) => st.kind === "compaction")?.payload as { summarizedToolCallIds: string[] } | undefined;
  assert(cp?.summarizedToolCallIds.includes("c-1"), "the test needs the first skill load compacted away");
  const result = events.find((e) => e.type === "action.result" && (e as { data: { result: { callId: string } } }).data.result.callId === "c-6") as
    | { data: { result: { output: { content?: string; alreadyLoaded?: boolean } } } }
    | undefined;
  assert(result, "the second skill load ran");
  assertEquals(result!.data.result.output.alreadyLoaded, undefined);
  assert(result!.data.result.output.content?.includes("Ahoy"));
});

Deno.test("mid-turn compaction: below the threshold nothing changes", async () => {
  let called = false;
  const { res, calls, steps } = await compactingTurn({
    compactAtTokens: 1_000_000,
    summarizer: () => {
      called = true;
      return Promise.resolve("never");
    },
  });
  assertEquals(res.text, "done");
  assertEquals(called, false);
  const s = JSON.stringify(calls[4].prompt);
  for (const ch of ["A", "B", "C", "D"]) assert(s.includes(BIG(ch)));
  assert(!steps.some((st) => st.kind === "compaction"));
});

Deno.test("mid-turn compaction: a summarizer failure leaves the turn running, uncompacted", async () => {
  const { res, calls, steps, events } = await compactingTurn({
    compactAtTokens: 17_000,
    summarizer: () => Promise.reject(new Error("summarizer 502")),
  });
  assertEquals(res.text, "done");
  assertEquals(calls.length, 5);
  assert(JSON.stringify(calls[4].prompt).includes(BIG("A")));
  assert(!steps.some((st) => st.kind === "compaction"));
  assert(!events.some((e) => e.type === "context.compacted"));
});

Deno.test("mid-turn compaction: replaying the session afterwards matches what the model saw", async () => {
  const prior: TurnRow = {
    seq: 1, message: "earlier question", metadata: null,
    steps: [
      { kind: "tool-call", name: "echo", payload: { toolCallId: "h-1", input: { text: "H" } } },
      { kind: "tool-result", name: "echo", payload: { toolCallId: "h-1", output: { echoed: BIG("H") } } },
      { kind: "text", name: null, payload: { text: "earlier answer" } },
    ],
  };
  const cfg = DEFAULT_CONTEXT_CONFIG;
  const history = ensureToolResultsPresent(assembleHistory([prior], cfg));
  const { calls, steps } = await compactingTurn({
    compactAtTokens: 17_000,
    summarizer: () => Promise.resolve("SUMMARY-X"),
    history,
  });
  const current: TurnRow = { seq: 2, message: "please echo four things", metadata: null, steps };
  const replay = ensureToolResultsPresent(assembleHistory([prior, current], cfg));
  const s = JSON.stringify(replay);
  assert(s.includes("SUMMARY-X"), "replay starts from the checkpoint summary");
  assert(!s.includes(BIG("A")), "summarized steps are not replayed");
  assert(!s.includes(BIG("H")), "summarized history is not replayed");
  assert(s.includes(BIG("D")), "kept steps replay");
  assert(s.includes("done"), "the turn's final text replays");
  assert(!s.includes(SYNTHETIC_RESULT_TEXT), "no call left without its result");
  const users = (c: string) => replay.filter((m) => m.role === "user" && m.content === c).length;
  assertEquals(users("please echo four things"), 1);
  assertEquals(users("earlier question"), 1);
  // Every tool call the model saw on its final step is in the replay — the
  // next turn continues from the same context the turn ended with.
  for (const m of calls[4].prompt) {
    if (m.role !== "assistant") continue;
    for (const p of m.content) if (p.type === "tool-call") assert(s.includes(`"${p.toolCallId}"`), `${p.toolCallId} missing`);
  }
  // And nothing summarized away reappears.
  assert(!s.includes(`"c-1"`));
});

// A message steered in mid-turn and then kept by a mid-turn compaction lives
// in the checkpoint's prefix; its own `user-message` step must not replay it a
// second time.
Deno.test("mid-turn compaction after a steer: the replay carries the steered message once, like the model saw", async () => {
  const base = await loadAgent(TOY);
  const agent: LoadedAgent = {
    ...base,
    config: { ...base.config, context: { ...DEFAULT_CONTEXT_CONFIG, compactAtTokens: 17_000 } },
  };
  const { store, steps } = stepCapturingStore();
  let drains = 0;
  const wrapped = { ...store, takeSteerableFollowUps: () => Promise.resolve(drained(++drains === 2 ? ["STEERED-MSG"] : [])) };
  const { model, calls } = capturingModel(
    toolCallChunks("echo", { text: BIG("A") }, "c-1"),
    toolCallChunks("echo", { text: BIG("B") }, "c-2"),
    toolCallChunks("echo", { text: BIG("C") }, "c-3"),
    toolCallChunks("echo", { text: BIG("D") }, "c-4"),
    textChunks("done"),
  );
  await runTurn({
    agent, sessionId: "s-1", turnId: "t-2", history: [],
    message: "please echo four things", store: wrapped as never, emit: () => {},
    model, depth: 0, summarizer: () => Promise.resolve("SUMMARY-X"),
  });
  const count = (x: unknown) => JSON.stringify(x).split("STEERED-MSG").length - 1;
  assert(steps.some((s) => s.kind === "compaction"), "the turn must have compacted");
  assertEquals(count(calls[4].prompt), 1, "the model saw it once");
  const current: TurnRow = { seq: 2, message: "please echo four things", metadata: null, steps } as never;
  const replay = ensureToolResultsPresent(assembleHistory([current], DEFAULT_CONTEXT_CONFIG));
  assertEquals(count(replay), 1, `replayed ${count(replay)} times: ${JSON.stringify(replay).slice(0, 400)}`);
  assertNoOrphanResults(replay);
});

// Text a summarized step produced (a preamble before its tool call) was
// replaced by the summary live; the replay must not bring it back.
Deno.test("mid-turn compaction: text from summarized steps does not replay, text from kept steps does", async () => {
  const base = await loadAgent(TOY);
  const agent: LoadedAgent = {
    ...base,
    config: { ...base.config, context: { ...DEFAULT_CONTEXT_CONFIG, compactAtTokens: 17_000 } },
  };
  const { store, steps } = stepCapturingStore();
  const withText = (text: string, chunks: unknown[]) => [
    { type: "text-start", id: "t" },
    { type: "text-delta", id: "t", delta: text },
    { type: "text-end", id: "t" },
    ...chunks,
  ];
  const { model, calls } = capturingModel(
    withText("PRE-A ", toolCallChunks("echo", { text: BIG("A") }, "c-1")),
    withText("PRE-B ", toolCallChunks("echo", { text: BIG("B") }, "c-2")),
    withText("PRE-C ", toolCallChunks("echo", { text: BIG("C") }, "c-3")),
    withText("PRE-D ", toolCallChunks("echo", { text: BIG("D") }, "c-4")),
    textChunks("done"),
  );
  await runTurn({
    agent, sessionId: "s-1", turnId: "t-2", history: [],
    message: "please echo four things", store, emit: () => {},
    model, summarizer: () => Promise.resolve("SUMMARY-X"),
  });
  const live = JSON.stringify(calls[4].prompt);
  assert(!live.includes("PRE-A"), "the model no longer saw the summarized preamble");
  const current: TurnRow = { seq: 2, message: "please echo four things", metadata: null, steps } as never;
  const replay = JSON.stringify(ensureToolResultsPresent(assembleHistory([current], DEFAULT_CONTEXT_CONFIG)));
  for (const p of ["PRE-A", "PRE-B", "PRE-C", "PRE-D"]) {
    assertEquals(replay.includes(p), live.includes(p), `${p}: replay must match what the model saw`);
  }
  assert(replay.includes("done"), "the final answer still replays");
});

// --- steering (steer.ts) and user cancel -------------------------------------

Deno.test("steering: a message queued while a top-level multi-step turn runs reaches the model at the next step", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  const steps: Array<{ kind: string; payload: unknown }> = [];
  let drains = 0;
  const wrapped = {
    ...store,
    // Nothing before step 0; the message lands while step 0's tool runs.
    takeSteerableFollowUps: (_sid: string) => Promise.resolve(drained(++drains === 2 ? ["use the staging db instead"] : [])),
    addStep: (_t: string, _s: number, kind: string, _n: unknown, payload: unknown) => {
      steps.push({ kind, payload });
      return Promise.resolve();
    },
  };
  const events: AgentEvent[] = [];
  const { model, calls } = capturingModel(
    toolCallChunks("echo", { text: "one" }, "c-1"),
    toolCallChunks("echo", { text: "two" }, "c-2"),
    textChunks("done"),
  );
  await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "migrate it", store: wrapped as never, emit: (e) => events.push(e),
    model, depth: 0,
  });
  const prompts = calls.map((c) => JSON.stringify(c.prompt));
  assert(!prompts[0].includes("use the staging db"), "not before it was sent");
  assert(prompts[1].includes("use the staging db instead"), "the next step must see the steered message");
  assert(prompts[2].includes("use the staging db instead"), "and it stays part of the conversation for later steps");
  assertEquals(prompts[2].split("use the staging db instead").length - 1, 1, "exactly once per prompt");
  assert(steps.some((s) => s.kind === "user-message" && (s.payload as { text: string }).text === "use the staging db instead"));
  assert(events.some((e) => e.type === "message.steered"));
});

Deno.test("steering is top-level only: no steering drain without depth 0", async () => {
  const agent = await loadAgent(TOY);
  for (const depth of [undefined, 1]) {
    const { store } = memoryStoreCalls();
    let steerDrains = 0;
    const wrapped = {
      ...store,
      takeSteerableFollowUps: () => {
        steerDrains++;
        return Promise.resolve(drained([]));
      },
    };
    await runTurn({
      agent, sessionId: "s-1", turnId: "t-1", history: [],
      message: "hi", store: wrapped as never, emit: () => {},
      model: sequencedModel(toolCallChunks("echo", { text: "x" }), textChunks("ok")),
      ...(depth === undefined ? {} : { depth }),
    });
    assertEquals(steerDrains, 0, `depth ${depth} must not steer`);
  }
});

Deno.test("a user-cancelled turn persists an error step marked cancelled", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  const steps: Array<{ kind: string; payload: unknown }> = [];
  const recording = {
    ...store,
    takeSteerableFollowUps: () => Promise.resolve(drained([])),
    addStep: (_t: string, _s: number, kind: string, _n: unknown, payload: unknown) => {
      steps.push({ kind, payload });
      return Promise.resolve();
    },
  };
  const controller = new AbortController();
  const model = new MockLanguageModelV3({
    // deno-lint-ignore no-explicit-any
    doStream: async (options: any) => {
      await new Promise<void>((resolve) => {
        if (options.abortSignal?.aborted) return resolve();
        options.abortSignal?.addEventListener("abort", () => resolve());
      });
      return { stream: new ReadableStream({ start(c) { c.close(); } }) };
    },
  });
  const run = runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "long job", store: recording as never, emit: () => {},
    model, depth: 0, abortSignal: controller.signal,
  });
  controller.abort(TURN_CANCEL_REASON);
  await assertRejects(() => run, Error);
  const errorStep = steps.find((s) => s.kind === "error");
  assert(errorStep);
  assertEquals((errorStep.payload as { cancelled?: boolean }).cancelled, true);
});

// --- conversation-tail prompt caching ----------------------------------------
// Every step of a tool loop re-sends the whole history. On anthropic/bedrock
// only what sits before a cache marker is read back cheaply, so the tail of the
// conversation the model actually receives (after compaction, steering and
// child follow-ups) carries markers: on its last message, and on the last
// message of the previous step so that step's prefix is a cache hit.

const ANTHROPIC_ID = { provider: "anthropic.messages", modelId: "claude-sonnet-5" };
const BEDROCK_CLAUDE_ID = { provider: "amazon-bedrock", modelId: "us.anthropic.claude-sonnet-4-6" };
// deno-lint-ignore no-explicit-any
const hasMarker = (o: any) => !!(o?.providerOptions?.anthropic?.cacheControl || o?.providerOptions?.bedrock?.cachePoint);
// deno-lint-ignore no-explicit-any
const markedMessageIdx = (prompt: any[]) => prompt.flatMap((m, i) => (m.role !== "system" && hasMarker(m) ? [i] : []));
// deno-lint-ignore no-explicit-any
const totalMarkers = (call: any) =>
  call.prompt.filter(hasMarker).length + (call.tools ?? []).filter(hasMarker).length;
const threeStepChunks = () => [
  toolCallChunks("echo", { text: "one" }, "c-1"),
  toolCallChunks("echo", { text: "two" }, "c-2"),
  textChunks("done"),
];

Deno.test("prompt caching: an anthropic turn marks the conversation tail on every step, within 4 breakpoints", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  const { model, calls } = capturingModelAs(ANTHROPIC_ID, ...threeStepChunks());
  const out = await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [{ role: "user", content: "earlier" }, { role: "assistant", content: "ok" }],
    message: "echo twice", store, emit: () => {}, model,
  });
  assertEquals(out.text, "done");
  assertEquals(calls.length, 3);
  for (const [i, call] of calls.entries()) {
    const prompt = call.prompt;
    const last = prompt.length - 1;
    // The system marker is unchanged.
    assertEquals(prompt[0].role, "system");
    assertEquals(prompt[0].providerOptions?.anthropic?.cacheControl, { type: "ephemeral" });
    assertEquals(prompt[last].providerOptions?.anthropic?.cacheControl, { type: "ephemeral" }, `step ${i}: last message`);
    // Step 0 has no previous step inside this turn; later steps also mark the
    // message the previous step ended on (its prompt length - 1, system excluded).
    const expected = i === 0 ? [last] : [calls[i - 1].prompt.length - 1, last];
    assertEquals(markedMessageIdx(prompt), expected, `step ${i}`);
    assert(totalMarkers(call) <= 4, `step ${i}: ${totalMarkers(call)} cache breakpoints`);
  }
});

Deno.test("prompt caching: with a tool breakpoint (deferred tools) a later step uses exactly the 4 allowed breakpoints", async () => {
  const base = await loadAgent(TOY);
  const agent: LoadedAgent = {
    ...base,
    config: { ...base.config, context: { ...base.config.context, deferredTools: ["shout"] } },
  };
  const { store } = memoryStoreCalls();
  const { model, calls } = capturingModelAs(ANTHROPIC_ID, ...threeStepChunks());
  await runTurn({ agent, sessionId: "s-1", turnId: "t-1", history: [], message: "echo twice", store, emit: () => {}, model });
  assertEquals(calls.length, 3);
  // deno-lint-ignore no-explicit-any
  assertEquals(calls[2].tools.filter(hasMarker).length, 1, JSON.stringify(calls[2].tools.map((t: any) => t.name)));
  assertEquals(totalMarkers(calls[0]), 3);
  assertEquals(totalMarkers(calls[2]), 4);
});

Deno.test("prompt caching: markers never reach the stored history or the persisted steps", async () => {
  const agent = await loadAgent(TOY);
  const { store, steps } = stepCapturingStore();
  const history = [{ role: "user", content: "earlier" }, { role: "assistant", content: "ok" }];
  const before = JSON.stringify(history);
  const { model } = capturingModelAs(ANTHROPIC_ID, ...threeStepChunks());
  await runTurn({ agent, sessionId: "s-1", turnId: "t-1", history, message: "echo twice", store, emit: () => {}, model });
  assertEquals(JSON.stringify(history), before);
  assert(!JSON.stringify(steps).includes("cacheControl"));
});

Deno.test("prompt caching: a bedrock anthropic model gets a cachePoint on the conversation tail", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  const { model, calls } = capturingModelAs(BEDROCK_CLAUDE_ID, ...threeStepChunks());
  await runTurn({ agent, sessionId: "s-1", turnId: "t-1", history: [], message: "echo twice", store, emit: () => {}, model });
  for (const call of calls) {
    const last = call.prompt[call.prompt.length - 1];
    assertEquals(last.providerOptions?.bedrock?.cachePoint, { type: "default" });
    assertEquals(last.providerOptions?.anthropic, undefined);
    assert(totalMarkers(call) <= 4);
  }
  assertEquals(markedMessageIdx(calls[2].prompt).length, 2);
});

Deno.test("prompt caching: openai, non-anthropic bedrock and other models get no message markers", async () => {
  for (const id of [
    { provider: "openai.responses", modelId: "gpt-5" },
    { provider: "amazon-bedrock", modelId: "zai.glm-5" },
    { provider: "amazon-bedrock", modelId: "global.openai.gpt-6-luna" },
    {},
  ]) {
    const agent = await loadAgent(TOY);
    const { store } = memoryStoreCalls();
    const { model, calls } = capturingModelAs(id, ...threeStepChunks());
    await runTurn({ agent, sessionId: "s-1", turnId: "t-1", history: [], message: "echo twice", store, emit: () => {}, model });
    assertEquals(calls.length, 3);
    for (const call of calls) assertEquals(totalMarkers(call), 0, JSON.stringify(id));
  }
});

Deno.test("prompt caching: markers go on the compacted prompt the model receives", async () => {
  const { calls } = await compactingTurn({
    compactAtTokens: 17_000,
    summarizer: () => Promise.resolve("SUMMARY: echoed A and B"),
    modelId: ANTHROPIC_ID,
  });
  assertEquals(calls.length, 5);
  for (const [i, call] of calls.entries()) {
    const prompt = call.prompt;
    assert(hasMarker(prompt[prompt.length - 1]), `step ${i}: the last message of the sent prompt is marked`);
    assert(markedMessageIdx(prompt).length <= 2, `step ${i}`);
    assert(markedMessageIdx(prompt).every((idx: number) => idx < prompt.length), `step ${i}`);
    assert(totalMarkers(call) <= 4, `step ${i}`);
  }
  assert(JSON.stringify(calls[4].prompt).includes("SUMMARY: echoed A and B"), "step 4 was compacted");
});

Deno.test("prompt caching: a steered message is part of the marked tail", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  let drains = 0;
  const wrapped = {
    ...store,
    takeSteerableFollowUps: (_sid: string) => Promise.resolve(drained(++drains === 2 ? ["use the staging db instead"] : [])),
    addStep: () => Promise.resolve(),
  };
  const { model, calls } = capturingModelAs(ANTHROPIC_ID, ...threeStepChunks());
  await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [],
    message: "migrate it", store: wrapped as never, emit: () => {}, model, depth: 0,
  });
  const step1 = calls[1].prompt;
  const last = step1[step1.length - 1];
  assert(JSON.stringify(last).includes("use the staging db instead"), "the steered message is the last one the model sees");
  assert(hasMarker(last), "and it carries the cache marker");
  assertEquals(markedMessageIdx(step1).length, 2);
});

Deno.test("prompt caching: a child's follow-up is part of the marked tail", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  let takes = 0;
  const wrapped = {
    ...store,
    takeFollowUps: () => Promise.resolve(++takes === 2 ? [{ message: "FOLLOW-UP", originChildSessionId: null }] : []),
    addStep: () => Promise.resolve(),
  };
  const { model, calls } = capturingModelAs(ANTHROPIC_ID, ...threeStepChunks());
  await runTurn({
    agent, sessionId: "c-1", turnId: "t-1", history: [],
    message: "work", store: wrapped as never, emit: () => {}, model, depth: 1,
  });
  const step1 = calls[1].prompt;
  const last = step1[step1.length - 1];
  assert(JSON.stringify(last).includes("FOLLOW-UP"));
  assert(hasMarker(last));
});

Deno.test("turn.completed usage carries cache read/write and reasoning tokens summed over the turn's steps", async () => {
  const agent = await loadAgent(TOY);
  const { store, inserted } = usageCapturingStore();
  const usage = (input: number, cacheRead: number, cacheWrite: number, output: number, reasoning: number) => ({
    inputTokens: { total: input, noCache: input - cacheRead - cacheWrite, cacheRead, cacheWrite },
    outputTokens: { total: output, text: output - reasoning, reasoning },
  });
  const step1 = [
    { type: "tool-call", toolCallId: "c-1", toolName: "echo", input: JSON.stringify({ text: "hi" }) },
    { type: "finish", finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage: usage(1_000, 0, 900, 50, 20) },
  ];
  const step2 = [
    { type: "text-start", id: "1" },
    { type: "text-delta", id: "1", delta: "done" },
    { type: "text-end", id: "1" },
    { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: usage(1_100, 900, 150, 30, 10) },
  ];
  const events: AgentEvent[] = [];
  await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [], message: "echo", store,
    emit: (e) => events.push(e), model: capturingModelAs(ANTHROPIC_ID, step1, step2).model,
  });
  const done = events.find((e) => e.type === "turn.completed") as Extract<AgentEvent, { type: "turn.completed" }>;
  assert(done?.data.usage);
  assertEquals(done.data.usage.inputTokens, 2_100);
  assertEquals(done.data.usage.outputTokens, 80);
  assertEquals(done.data.usage.cacheReadInputTokens, 900);
  assertEquals(done.data.usage.cacheWriteInputTokens, 1_050);
  assertEquals(done.data.usage.reasoningTokens, 30);
  const finish = inserted.find((s) => s.kind === "finish");
  assertEquals(finish?.usage.reasoningTokens, 30);
  assertEquals(finish?.usage.cacheReadInputTokens, 900);
});

Deno.test("turn.completed usage leaves cache/reasoning fields unset when the provider reports none", async () => {
  const agent = await loadAgent(TOY);
  const { store } = memoryStoreCalls();
  const events: AgentEvent[] = [];
  await runTurn({
    agent, sessionId: "s-1", turnId: "t-1", history: [], message: "hi", store,
    emit: (e) => events.push(e), model: sequencedModel(textChunks("yo")),
  });
  const done = events.find((e) => e.type === "turn.completed") as Extract<AgentEvent, { type: "turn.completed" }>;
  assertEquals(done.data.usage?.inputTokens, 1);
  assertEquals(done.data.usage?.outputTokens, 1);
  assertEquals(done.data.usage?.cacheReadInputTokens, undefined);
  assertEquals(done.data.usage?.reasoningTokens, undefined);
});

// --- per-request image cap -----------------------------------------------------
// Every step re-sends the turn's tool images; providers cap them per request
// (Bedrock 20, Anthropic 100). Only the newest AGENTS_IMAGE_MAX_PER_REQUEST
// (default 4) stay as images; older results go as their text note.

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
async function lookingAgent(): Promise<LoadedAgent> {
  const base = await loadAgent(TOY);
  return {
    ...base,
    tools: {
      ...base.tools,
      look: {
        description: "look",
        inputSchema: { type: "object", properties: {} },
        execute: () =>
          Promise.resolve({ type: "tool-media", text: "a screenshot", media: [{ type: "image", data: PNG_1X1, mediaType: "image/png", label: "s.png" }] }),
      } as unknown as ToolDef,
    },
  };
}
// deno-lint-ignore no-explicit-any
const promptImages = (prompt: any[]) => JSON.stringify(prompt).split('"image-data"').length - 1;

Deno.test("image cap: a long screenshot loop sends only the newest 4 images per request; cache markers stay last", async () => {
  const agent = await lookingAgent();
  const { store } = memoryStoreCalls();
  const steps = Array.from({ length: 6 }, (_, i) => toolCallChunks("look", {}, `c-${i}`));
  const { model, calls } = capturingModelAs(ANTHROPIC_ID, ...steps, textChunks("done"));
  const out = await runTurn({ agent, sessionId: "s-1", turnId: "t-1", history: [], message: "look a lot", store, emit: () => {}, model });
  assertEquals(out.text, "done");
  assertEquals(calls.length, 7);
  assertEquals(calls.map((c) => promptImages(c.prompt)), [0, 1, 2, 3, 4, 4, 4]);
  const last = calls[6].prompt;
  // The oldest results now carry their note, saying the image is not shown.
  // deno-lint-ignore no-explicit-any
  const first = last.find((m: any) => m.role === "tool" && m.content[0].toolCallId === "c-0").content[0].output;
  assertEquals(first.type, "text");
  assert(first.value.includes("Image not shown"), first.value);
  assertEquals(last.at(-1).providerOptions?.anthropic?.cacheControl, { type: "ephemeral" });
  assert(totalMarkers(calls[6]) <= 4);
});

Deno.test("image cap: AGENTS_IMAGE_MAX_PER_REQUEST overrides the default", async () => {
  const saved = Deno.env.get("AGENTS_IMAGE_MAX_PER_REQUEST");
  Deno.env.set("AGENTS_IMAGE_MAX_PER_REQUEST", "2");
  try {
    const agent = await lookingAgent();
    const { store } = memoryStoreCalls();
    const steps = Array.from({ length: 4 }, (_, i) => toolCallChunks("look", {}, `c-${i}`));
    const { model, calls } = capturingModelAs(ANTHROPIC_ID, ...steps, textChunks("done"));
    await runTurn({ agent, sessionId: "s-1", turnId: "t-1", history: [], message: "look", store, emit: () => {}, model });
    assertEquals(calls.map((c) => promptImages(c.prompt)), [0, 1, 2, 2, 2]);
  } finally {
    if (saved === undefined) Deno.env.delete("AGENTS_IMAGE_MAX_PER_REQUEST");
    else Deno.env.set("AGENTS_IMAGE_MAX_PER_REQUEST", saved);
  }
});
