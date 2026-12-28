// Parity test (task-v2-brief.md / task-v2b): asserts the ported agent dir's
// tool-name set equals the legacy TOOL_DEFINITIONS name set, MODULO an
// explicit, documented exclusion list. This is the "honest accounting" the
// plan calls for — only once both batches (A: fs/workspace/bash/git/github,
// 25 entries; B: db/web/planning/tasks/app-control/kb/playwright/cron/
// tool-search, 41 entries, 40 since SendMessage was removed) exist does this equation close:
//
//   TOOL_DEFINITIONS names  ==  loadAgent(devx/agent).tools keys  ∪  EXCLUDED
//
// EXCLUDED tools are legacy-loop-internal: they reach into the AI-SDK
// chat-completion loop's own plumbing (streamAgentChat, devx.messages/
// devx.compacted_contexts row shapes the loop itself reads back) in a way
// that has no eve/agents equivalent, or are no-op stubs never meant to be
// load-bearing. Each entry below cites the file:line evidence.
import { assert, assertEquals } from "jsr:@std/assert";
import { loadAgent } from "../../../../core/server/agents/loader.ts";
import { TOOL_DEFINITIONS } from "../../functions/tools/registry.ts";
import { assembleHistory, type TurnRow } from "../../../../core/server/agents/service/context/history.ts";

const AGENT_DIR = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

// name -> reason, with file:line evidence.
const EXCLUDED: Record<string, string> = {
  // functions/tools/skill_tool.ts:27-29 — execute() is a hardcoded string
  // template ("Skill '${args.skill}' invoked with args: ...") with no
  // dispatch to any real skill runner. A legacy no-op stub; nothing to port.
  "Skill": "legacy no-op stub — execute() returns a canned string, never invokes anything (functions/tools/skill_tool.ts:27-29)",

  // functions/tools/compact_context.ts:20-49 — reads/writes devx.messages
  // and devx.compacted_contexts directly, and its own doc comment
  // (line 51) says the result is consulted by "future requests" — meaning
  // the legacy AI-SDK loop's own history-building code, which the eve/agents
  // loop does not have or use. Legacy-loop-internal.
  "CompactContext": "legacy-loop-internal — manipulates devx.messages/devx.compacted_contexts, tables only the legacy AI-SDK history builder reads back (functions/tools/compact_context.ts:20-49)",

  // functions/tools/spawn_agent.ts:83-84,118-135 — dynamically imports
  // `streamAgentChat` from the legacy ../agent.ts loop and re-enters it
  // recursively to run a subagent turn. Superseded by eve's own built-in
  // Agent/subagent tool support; the legacy recursive-streamAgentChat
  // mechanism has no meaning inside the new loop.
  "Agent": "replaced by the built-in agent tool — legacy execute() dynamically imports and re-enters streamAgentChat (functions/tools/spawn_agent.ts:83-84, :118)",
};

Deno.test("parity: ported tool-name set equals legacy TOOL_DEFINITIONS minus the documented exclusion list", async () => {
  const agent = await loadAgent(AGENT_DIR);
  const portedNames = new Set(Object.keys(agent.tools));
  const legacyNames = new Set(TOOL_DEFINITIONS.map((t) => t.name));
  const excludedNames = new Set(Object.keys(EXCLUDED));

  // Every excluded name must actually exist in the legacy registry (guards
  // against a stale exclusion list referring to a renamed/removed tool).
  for (const name of excludedNames) {
    assert(legacyNames.has(name), `excluded tool "${name}" is not in TOOL_DEFINITIONS — stale exclusion?`);
  }

  // Nothing ported should also be excluded (mutually exclusive sets).
  for (const name of excludedNames) {
    assert(!portedNames.has(name), `"${name}" is both ported and excluded — pick one`);
  }

  const expectedPorted = new Set([...legacyNames].filter((n) => !excludedNames.has(n)));

  const missing = [...expectedPorted].filter((n) => !portedNames.has(n));
  const unexpected = [...portedNames].filter((n) => !expectedPorted.has(n));

  assertEquals(missing, [], `tools in TOOL_DEFINITIONS but not ported (and not excluded): ${missing.join(", ")}`);
  assertEquals(unexpected, [], `ported tools not present in TOOL_DEFINITIONS: ${unexpected.join(", ")}`);
  assertEquals(portedNames.size, expectedPorted.size);
});

// A and B are the historical port batches and are closed. Tools added to the
// legacy registry afterwards get their own term, so a later addition surfaces
// here as a distinct number instead of silently inflating a closed batch.
// Batch B shipped 41; SendMessage (a stub that reported delivery and sent
// nothing) was later removed outright, so 40 remain.
Deno.test("parity: registry total accounts for exactly batch A (25) + batch B (40) + Figma (2) + ApplyPatch (1) + background processes (4) + exclusions (3)", () => {
  assertEquals(TOOL_DEFINITIONS.length, 25 + 40 + 2 + 1 + 4 + 3);
});

// ---------------------------------------------------------------------------
// Task 16, Step 5, deviation from task-16-brief.md: the brief's sample test
// asserts a bare `assembleHistory(turns, DEFAULT_CONTEXT_CONFIG)` — but that
// exact fixture and assertion (4 messages, roles
// user/assistant/tool/assistant, a Bash tool-call/tool-result round trip
// folded into history) is ALREADY covered, near-verbatim, by core's own
// "assembleHistory emits tool-call and tool-result parts in seq order" test
// (core/server/agents/service/context/history.test.ts) — adding an
// identical copy here would be pure duplication, not new coverage, and
// doesn't fit this file's actual theme (tool-NAME-set parity, not history
// assembly). What's genuinely devx-specific and worth pinning HERE instead:
// that DEVX'S OWN resolved context config (agent.config.context — via a real
// loadAgent(AGENT_DIR), not a bare DEFAULT_CONTEXT_CONFIG import) still
// preserves this divergence from the legacy loop, so a future devx-specific
// override (e.g. a tighter freshTurns/freshToolOutputChars) can't silently
// regress the tool-call round trip that Task 8 exists to guarantee.
// ---------------------------------------------------------------------------
Deno.test("parity: devx's own context config still preserves tool calls the legacy loop dropped", async () => {
  const agent = await loadAgent(AGENT_DIR);
  const turns: TurnRow[] = [{
    seq: 1,
    message: "run the tests",
    metadata: null,
    steps: [
      { kind: "tool-call", name: "Bash", payload: { toolCallId: "c1", input: { command: "npm test" } } },
      { kind: "tool-result", name: "Bash", payload: { toolCallId: "c1", output: "2 failing" } },
      { kind: "text", name: null, payload: { text: "Two tests fail." } },
    ],
  }];
  // The legacy AI-SDK loop's history builder (functions/agent.ts) persisted
  // only the final text step per turn — turn 2 had no idea what turn 1's
  // tools did. This loop's assembleHistory (Task 8) folds tool-call/
  // tool-result steps back in too: 4 messages, not 2. Deliberate divergence,
  // not a bug.
  const msgs = assembleHistory(turns, agent.config.context);
  assertEquals(msgs.length, 4);
  assertEquals(msgs.map((m) => m.role), ["user", "assistant", "tool", "assistant"]);
});
