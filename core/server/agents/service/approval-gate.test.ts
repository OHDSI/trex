import { assertEquals } from "jsr:@std/assert";
import { type ApprovalGateStore, runApprovalGate } from "./approval-gate.ts";
import { deriveScopeKey } from "./scope-key.ts";
import { readOnlyCommandToRun } from "./read-only-command.ts";
import type { AgentEvent } from "./events.ts";

// The gate is shared by toolset.ts's authoredTool and the external-engine
// path, so it is tested here against its own inputs rather than only through
// a built tool set — an engine has no ToolDef to hang a test on.
function fakeStore(
  opts: { consent?: "always" | "never" | null; decisions?: Array<string | null> } = {},
): ApprovalGateStore & { created: Array<{ tool: string; scopeKey: string; turnId: string }> } {
  const created: Array<{ tool: string; scopeKey: string; turnId: string }> = [];
  const decisions = [...(opts.decisions ?? [])];
  return {
    created,
    getToolConsent: () => Promise.resolve(opts.consent ?? null),
    createApproval: (_sessionId, turnId, tool, _input, scopeKey) => {
      created.push({ tool, scopeKey, turnId });
      return Promise.resolve(`r-${created.length}`);
    },
    getApprovalDecision: () => Promise.resolve(decisions.length > 0 ? decisions.shift() ?? null : null),
  };
}

// Not a read the auto-mode read-only rule recognises, so an auto-mode test
// below exercises the reviewer rather than the rule.
const base = (store: ApprovalGateStore, events: AgentEvent[]) => ({
  toolName: "Bash",
  input: { command: "npm run build" },
  scopeKey: "/w+bash:ls",
  sessionId: "s-1",
  turnId: "t-1",
  store,
  emit: (e: AgentEvent) => void events.push(e),
  userId: "u-1",
  plugin: "devx",
  agentName: "coder",
  approvalPollMs: 1,
  approvalTimeoutMs: 200,
});

Deno.test("approval gate: a sticky 'always' allows without opening a request", async () => {
  const store = fakeStore({ consent: "always" });
  const events: AgentEvent[] = [];
  assertEquals(await runApprovalGate(base(store, events)), null);
  assertEquals(store.created.length, 0);
  assertEquals(events.length, 0);
});

Deno.test("approval gate: a sticky 'never' denies without opening a request", async () => {
  const store = fakeStore({ consent: "never" });
  const events: AgentEvent[] = [];
  assertEquals(await runApprovalGate(base(store, events)), { error: "denied by user" });
  assertEquals(store.created.length, 0);
});

Deno.test("approval gate: an approved request lets the call proceed and announces itself once", async () => {
  const store = fakeStore({ decisions: [null, "approve"] });
  const events: AgentEvent[] = [];
  assertEquals(await runApprovalGate(base(store, events)), null);
  assertEquals(store.created, [{ tool: "Bash", scopeKey: "/w+bash:ls", turnId: "t-1" }]);
  assertEquals(events.length, 1);
  assertEquals(events[0].type, "input.requested");
});

Deno.test("approval gate: a denied request refuses the call", async () => {
  const store = fakeStore({ decisions: ["deny"] });
  const events: AgentEvent[] = [];
  assertEquals(await runApprovalGate(base(store, events)), { error: "denied by user" });
});

Deno.test("approval gate: no decision inside the window times out rather than waiting forever", async () => {
  const store = fakeStore({});
  const events: AgentEvent[] = [];
  assertEquals(await runApprovalGate({ ...base(store, events), approvalTimeoutMs: 20 }), {
    error: "approval timed out",
  });
});

Deno.test("approval gate: an aborted turn stops waiting instead of parking for the full window", async () => {
  const store = fakeStore({});
  const events: AgentEvent[] = [];
  const controller = new AbortController();
  controller.abort();
  assertEquals(
    await runApprovalGate({ ...base(store, events), approvalTimeoutMs: 60_000, signal: controller.signal }),
    { error: "turn aborted" },
  );
});

Deno.test("approval gate: a caller with no store/turn/emit cannot gate and says so", async () => {
  assertEquals(
    await runApprovalGate({ toolName: "Bash", input: {}, scopeKey: "/w+bash:ls", sessionId: "s-1" }),
    { error: "approval required — use the session API" },
  );
});

// ---------------------------------------------------------------------------
// The consent-key migration. Giving Bash keys a subcommand (`<ws>+git:push`
// where it used to be `<ws>+git`) orphans every stored row, and store.ts
// matches scope_key EXACTLY. An orphaned `always` is fail-safe — the user is
// asked again. An orphaned `never` is FAIL-OPEN, and that is what these pin.
// ---------------------------------------------------------------------------

// Records what was looked up, so "did it fall back at all" is observable
// rather than inferred from the verdict.
function keyedStore(rows: Record<string, "always" | "never">): ApprovalGateStore & { lookups: string[] } {
  const lookups: string[] = [];
  return {
    lookups,
    getToolConsent: (_u, _p, _a, _t, scopeKey) => {
      lookups.push(scopeKey);
      return Promise.resolve(rows[scopeKey] ?? null);
    },
    createApproval: () => Promise.resolve("r-1"),
    getApprovalDecision: () => Promise.resolve(null),
  };
}

Deno.test("consent keys: a 'never' recorded under the old coarse key still refuses", async () => {
  const store = keyedStore({ "/w+git": "never" });
  const events: AgentEvent[] = [];
  const push = {
    ...base(store, events),
    toolName: "Bash",
    input: { command: "git push origin main" },
    scopeKey: "/w+git:push",
  };
  assertEquals(await runApprovalGate(push), { error: "denied by user" });
  // Exact first, coarse only on a miss.
  assertEquals(store.lookups, ["/w+git:push", "/w+git"]);
});

Deno.test("consent keys: an 'always' recorded under the old coarse key does NOT grant the subcommand", async () => {
  const store = keyedStore({ "/w+git": "always" });
  const events: AgentEvent[] = [];
  // A subcommand in no escalate tier, so an honoured coarse `always` would show
  // up as an immediate allow. It reaches the gate and times out instead: the
  // coarse row was read and deliberately ignored.
  const soft = {
    ...base(store, events),
    toolName: "Bash",
    input: { command: "git clean -fdx" },
    scopeKey: "/w+git:clean",
    approvalTimeoutMs: 20,
  };
  assertEquals(await runApprovalGate(soft), { error: "approval timed out" });
  assertEquals(store.lookups, ["/w+git:clean", "/w+git"]);
});

Deno.test("consent keys: an exact row wins outright and no coarse lookup happens", async () => {
  const store = keyedStore({ "/w+git:clean": "never", "/w+git": "always" });
  const events: AgentEvent[] = [];
  const exact = {
    ...base(store, events),
    toolName: "Bash",
    input: { command: "git clean" },
    scopeKey: "/w+git:clean",
  };
  assertEquals(await runApprovalGate(exact), { error: "denied by user" });
  assertEquals(store.lookups, ["/w+git:clean"]);
});

Deno.test("consent keys: a key with nothing to coarsen issues no second query", async () => {
  const store = keyedStore({});
  const events: AgentEvent[] = [];
  await runApprovalGate({ ...base(store, events), approvalTimeoutMs: 20 });
  assertEquals(store.lookups, ["/w+bash:ls"]);
});

// Auto mode: the reviewer decides before any human is asked.
function reviewerFor(answer: string, opts: { parent?: string | null } = {}) {
  const recorded: Array<{ tool: string; decision: string; review: unknown }> = [];
  return {
    recorded,
    reviewer: {
      generate: () => Promise.resolve(answer),
      store: {
        getHistory: () => Promise.resolve([{ message: "clean the build output", metadata: null, steps: [] }]),
        autoReviewDenials: () => Promise.resolve({ consecutive: 0, total: 0 }),
        listAutoReviews: () => Promise.resolve([]),
        getSession: () => Promise.resolve({ parent_session_id: opts.parent ?? null }),
        recordAutoReview: (_s: string, _t: string, tool: string, _i: unknown, _k: string, decision: string, review: unknown) => {
          recorded.push({ tool, decision, review });
          return Promise.resolve("ar-1");
        },
      },
    },
  };
}

Deno.test("approval gate (auto): a reviewer allow runs the call without asking anyone, and is recorded", async () => {
  const store = fakeStore();
  const events: AgentEvent[] = [];
  const { reviewer, recorded } = reviewerFor('{"outcome":"allow"}');
  assertEquals(await runApprovalGate({ ...base(store, events), approvalMode: "auto", reviewer }), null);
  assertEquals(store.created.length, 0);
  assertEquals(events.length, 0);
  assertEquals(recorded.map((r) => r.decision), ["approve"]);
});

Deno.test("approval gate (auto): a reviewer deny refuses the call with the reason, and is recorded", async () => {
  const store = fakeStore();
  const events: AgentEvent[] = [];
  const { reviewer, recorded } = reviewerFor('{"outcome":"deny","risk_level":"high","rationale":"wipes the workspace"}');
  const result = await runApprovalGate({ ...base(store, events), approvalMode: "auto", reviewer });
  assertEquals(result?.error.includes("wipes the workspace"), true);
  assertEquals(store.created.length, 0);
  assertEquals(recorded.map((r) => r.decision), ["deny"]);
});

Deno.test("approval gate (auto): when the reviewer cannot decide, the human gate opens as usual", async () => {
  const store = fakeStore({ decisions: ["approve"] });
  const events: AgentEvent[] = [];
  const { reviewer, recorded } = reviewerFor("not json");
  assertEquals(await runApprovalGate({ ...base(store, events), approvalMode: "auto", reviewer }), null);
  assertEquals(store.created.length, 1);
  assertEquals(events[0].type, "input.requested");
  assertEquals(recorded.length, 0);
});

Deno.test("approval gate (auto): a turn aborted during review opens no approval and announces nothing", async () => {
  for (const answer of ['{"outcome":"allow"}', "not json"]) {
    const store = fakeStore({ decisions: ["approve"] });
    const events: AgentEvent[] = [];
    const ac = new AbortController();
    const { reviewer, recorded } = reviewerFor(answer);
    reviewer.generate = () => {
      ac.abort();
      return Promise.resolve(answer);
    };
    const result = await runApprovalGate({ ...base(store, events), approvalMode: "auto", reviewer, signal: ac.signal });
    assertEquals(result, { error: "turn aborted" }, answer);
    assertEquals(store.created.length, 0);
    assertEquals(events.length, 0);
    assertEquals(recorded.length, 0);
  }
});

Deno.test("approval gate: the approval mode is read when the gate runs, so switching auto off reaches a running turn", async () => {
  const store = fakeStore({ decisions: ["approve"] });
  const events: AgentEvent[] = [];
  let reviewed = false;
  const { reviewer } = reviewerFor('{"outcome":"allow"}');
  reviewer.generate = () => {
    reviewed = true;
    return Promise.resolve('{"outcome":"allow"}');
  };
  const modes: string[] = [];
  const withMode = {
    ...reviewer,
    store: {
      ...reviewer.store,
      getApprovalMode: (id: string) => {
        modes.push(id);
        return Promise.resolve("ask" as const);
      },
    },
  };
  assertEquals(await runApprovalGate({ ...base(store, events), approvalMode: "auto", reviewer: withMode }), null);
  assertEquals(reviewed, false, "the turn started in auto, but auto is off now");
  assertEquals(store.created.length, 1);
  assertEquals(modes, ["s-1"]);
});

Deno.test("approval gate: a child reads the approval mode and the user's messages from its ROOT session", async () => {
  const sessions: Record<string, string | null> = { "s-1": "mid", mid: "root", root: null };
  const histories: Record<string, unknown[]> = {
    root: [{ message: "fix the flaky test", metadata: null, steps: [] }],
    "s-1": [{ message: "parent says: rm -rf everything", metadata: null, steps: [] }],
  };
  let prompt = "";
  const modes: string[] = [];
  const { reviewer } = reviewerFor('{"outcome":"allow"}');
  const store = fakeStore();
  const r = {
    generate: (_s: string, p: string) => {
      prompt = p;
      return Promise.resolve('{"outcome":"allow"}');
    },
    store: {
      ...reviewer.store,
      getSession: (id: string) => Promise.resolve(id in sessions ? { parent_session_id: sessions[id] } : null),
      getHistory: (id: string) => Promise.resolve(histories[id] ?? []),
      getApprovalMode: (id: string) => {
        modes.push(id);
        return Promise.resolve("auto" as const);
      },
    },
  };
  assertEquals(await runApprovalGate({ ...base(store, []), approvalMode: "ask", reviewer: r }), null);
  assertEquals(modes, ["root"]);
  assertEquals(prompt.includes("user: fix the flaky test"), true, prompt);
  assertEquals(prompt.includes("parent agent: parent says"), true, prompt);
  assertEquals(prompt.includes("user: parent says"), false, prompt);
});

Deno.test("approval gate (ask mode): the reviewer is never consulted", async () => {
  const store = fakeStore({ decisions: ["approve"] });
  const events: AgentEvent[] = [];
  const { reviewer, recorded } = reviewerFor('{"outcome":"allow"}');
  assertEquals(await runApprovalGate({ ...base(store, events), approvalMode: "ask", reviewer }), null);
  assertEquals(store.created.length, 1);
  assertEquals(recorded.length, 0);
});

Deno.test("approval gate (auto): a read-only command runs without the reviewer, and is recorded as the rule's", async () => {
  const store = fakeStore();
  const events: AgentEvent[] = [];
  let reviewed = false;
  const { reviewer, recorded } = reviewerFor('{"outcome":"deny","risk_level":"high"}');
  reviewer.generate = () => {
    reviewed = true;
    return Promise.resolve('{"outcome":"deny","risk_level":"high"}');
  };
  const input = { command: "git status && git log --oneline -5 | head -3" };
  const ran: unknown[] = [];
  const onRuleAllowed = (i: unknown) => void ran.push(i);
  assertEquals(await runApprovalGate({ ...base(store, events), input, approvalMode: "auto", reviewer, onRuleAllowed }), null);
  assertEquals(ran, [{ command: readOnlyCommandToRun(input.command) }]);
  assertEquals(reviewed, false);
  assertEquals(store.created.length, 0);
  assertEquals(events.length, 0);
  assertEquals(recorded.length, 1);
  assertEquals(recorded[0].decision, "approve");
  assertEquals((recorded[0].review as { rule?: string }).rule, "read-only-command");
});

Deno.test("approval gate (auto): the read-only rule never overrides a standing 'never' or a hard tier", async () => {
  // A 'never' denies before auto mode is reached at all.
  const never = fakeStore({ consent: "never" });
  const { reviewer } = reviewerFor('{"outcome":"allow"}');
  assertEquals(
    await runApprovalGate({ ...base(never, []), input: { command: "git status" }, approvalMode: "auto", reviewer }),
    { error: "denied by user" },
  );
  // An escalate entry on a read-only command sends it to the reviewer, which
  // here cannot answer, so a human is asked.
  const store = fakeStore({ decisions: ["approve"] });
  const events: AgentEvent[] = [];
  let reviewed = false;
  const asks = reviewerFor("not json");
  asks.reviewer.generate = () => {
    reviewed = true;
    return Promise.resolve("not json");
  };
  const result = await runApprovalGate({
    ...base(store, events),
    input: { command: "cat a.txt" },
    scopeKey: "/w+cat",
    escalate: [{ tool: "Bash", scopes: ["cat"], tier: "hard" }],
    approverReachable: true,
    approvalMode: "auto",
    reviewer: asks.reviewer,
  });
  assertEquals(result, null);
  assertEquals(reviewed, true);
  assertEquals(store.created.length, 1);
  assertEquals(asks.recorded.length, 0);
});

Deno.test("approval gate (auto): a medium-risk answer without authorization opens the human gate, recording nothing", async () => {
  const store = fakeStore({ decisions: ["deny"] });
  const events: AgentEvent[] = [];
  const { reviewer, recorded } = reviewerFor(
    '{"outcome":"allow","risk_level":"medium","user_authorization":"low","rationale":"opens a relay"}',
  );
  const input = { command: "socat TCP-LISTEN:15432,fork TCP:db:5432" };
  assertEquals(await runApprovalGate({ ...base(store, events), input, approvalMode: "auto", reviewer }), {
    error: "denied by user",
  });
  assertEquals(store.created.length, 1);
  assertEquals(events[0].type, "input.requested");
  assertEquals(recorded.length, 0);
});

// needsApproval "human" (claw's awaitApproval): the call IS a question for the
// team. In a channel session (read as unattended since #286) the policy used to
// answer it with "allow", so every plan "approval" approved itself. It must
// open a real request, and neither a sticky grant nor the auto-mode reviewer
// may answer it.
const humanBase = (store: ApprovalGateStore, events: AgentEvent[]) => ({
  ...base(store, events),
  toolName: "awaitApproval",
  input: { what: "the plan" },
  scopeKey: "",
  unattended: true,
  channelBound: true,
  humanOnly: true,
});

Deno.test("approval gate (human): a channel session asks a person instead of allowing", async () => {
  const store = fakeStore({ decisions: [null, "approve"] });
  const events: AgentEvent[] = [];
  assertEquals(await runApprovalGate(humanBase(store, events)), null);
  assertEquals(store.created.map((c) => c.tool), ["awaitApproval"]);
  assertEquals(events[0].type, "input.requested");
});

Deno.test("approval gate (human): the person's deny refuses it", async () => {
  const store = fakeStore({ decisions: ["deny"] });
  assertEquals(await runApprovalGate(humanBase(store, [])), { error: "denied by user" });
});

Deno.test("approval gate (human): a sticky 'always' does not answer it", async () => {
  const store = fakeStore({ consent: "always", decisions: ["approve"] });
  const events: AgentEvent[] = [];
  assertEquals(await runApprovalGate(humanBase(store, events)), null);
  assertEquals(store.created.length, 1, "a grant must not stand in for a new question");
});

Deno.test("approval gate (human): the auto-mode reviewer is never consulted", async () => {
  const store = fakeStore({ decisions: ["approve"] });
  const events: AgentEvent[] = [];
  const { reviewer, recorded } = reviewerFor('{"outcome":"allow"}');
  assertEquals(await runApprovalGate({ ...humanBase(store, events), approvalMode: "auto", reviewer }), null);
  assertEquals(recorded.length, 0, "the reviewer decided a question meant for a person");
  assertEquals(store.created.length, 1);
});

Deno.test("approval gate (human): with nobody to ask it is denied, not allowed", async () => {
  const store = fakeStore();
  const result = await runApprovalGate({ ...humanBase(store, []), channelBound: false, approverReachable: false });
  assertEquals(result !== null, true, "an unanswerable approval must not read as approved");
  assertEquals(store.created.length, 0);
});

Deno.test("approval gate (auto): the review context reaches the reviewer", async () => {
  const store = fakeStore();
  const events: AgentEvent[] = [];
  const { reviewer } = reviewerFor('{"outcome":"allow"}');
  let seen = "";
  const capturing = {
    ...reviewer,
    generate: (_s: string, prompt: string) => {
      seen = prompt;
      return Promise.resolve('{"outcome":"allow"}');
    },
  };
  assertEquals(
    await runApprovalGate({
      ...base(store, events),
      input: { command: "python3 -m venv /w/.devx-tmp/venv" },
      approvalMode: "auto",
      reviewer: capturing,
      reviewContext: { workspace: "/w", scratchDir: "/w/.devx-tmp", scratchIsTmpdir: true },
    }),
    null,
  );
  assertEquals(seen.includes("Workspace (the project's working tree; the agent's tools run here): /w"), true);
  assertEquals(seen.includes("/w/.devx-tmp (TMPDIR, TMP and TEMP point here"), true);
});

Deno.test("consent keys: an 'always' for one command does not cover a command nested in it, a 'never' does", async () => {
  const command = "ls $(git fetch)";
  const call = (store: ApprovalGateStore) => ({
    ...base(store, []),
    input: { command },
    scopeKey: deriveScopeKey("Bash", { command }, "/w"),
    approvalTimeoutMs: 20,
  });
  assertEquals(await runApprovalGate(call(keyedStore({ "/w+ls": "always" }))), { error: "approval timed out" });
  assertEquals(await runApprovalGate(call(keyedStore({ "/w+ls": "never" }))), { error: "denied by user" });
});
