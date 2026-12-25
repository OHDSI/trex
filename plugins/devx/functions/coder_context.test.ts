// plugins/devx/functions/coder_context.test.ts
import { assertEquals, assertStringIncludes } from "jsr:@std/assert";
import { buildCoderContext, buildScratchRule, buildWorktreeRule, DEFAULT_MAX_STEPS } from "./coder_context.ts";

const base = { mode: "agent", settings: {} };

Deno.test("channel turn carries the gated protocol and the reply contract", async () => {
  const { systemPrompt } = await buildCoderContext({ ...base, remoteChannel: true });
  assertStringIncludes(systemPrompt, "<gated_protocol>");
  assertStringIncludes(systemPrompt, "<reply_contract>");
  assertStringIncludes(systemPrompt, "<commit-pr-hygiene>");
});

// The skills protocol (using-skills) says to announce every skill and comes
// FIRST in the prompt; the channel reply style must come after it and name the
// override, or the relayed replies keep opening with "Using X to ...".
Deno.test("channel turn: the reply style overrides skill announcements and comes after the skills protocol", async () => {
  const { systemPrompt } = await buildCoderContext({ ...base, remoteChannel: true });
  const protocolAt = systemPrompt.indexOf("<skills-protocol>");
  const styleAt = systemPrompt.indexOf("<channel_reply_style>");
  assertEquals(protocolAt >= 0 && styleAt > protocolAt, true, "reply style must follow the skills protocol");
  assertStringIncludes(systemPrompt, "unless your reply-style instructions say not to announce skills");
  const style = systemPrompt.slice(styleAt, systemPrompt.indexOf("</channel_reply_style>"));
  assertStringIncludes(style, "Don't announce skills");
  assertStringIncludes(style, "overrides every");
  assertStringIncludes(style, "Lead with the outcome");
  assertStringIncludes(style, "only when one was at risk or crossed");
});

Deno.test("ui turn: no channel reply style", async () => {
  const { systemPrompt } = await buildCoderContext({ ...base, remoteChannel: false });
  assertEquals(systemPrompt.includes("<channel_reply_style>"), false);
});

Deno.test("channel turn does NOT tell the coder to use the blocking question tool", async () => {
  const { systemPrompt } = await buildCoderContext({ ...base, remoteChannel: true, askToolAvailable: true });
  assertEquals(systemPrompt.includes("<asking-questions>"), false);
});

Deno.test("ui turn keeps the workbench prompt", async () => {
  const { systemPrompt } = await buildCoderContext({ ...base, remoteChannel: false, askToolAvailable: true });
  assertEquals(systemPrompt.includes("<gated_protocol>"), false);
});

// askToolAvailable is a per-engine capability fact (only the claude-code
// sidecar registers mcp__ask__ask_question), independent of the ui/channel
// profile split. buildCoderContext must gate the rule on BOTH: the profile
// allowing blocking questions at all, AND the calling engine actually having
// the tool the rule instructs the model to call.
Deno.test("ui turn + tool available: question rule is present", async () => {
  const { systemPrompt } = await buildCoderContext({ ...base, remoteChannel: false, askToolAvailable: true });
  assertStringIncludes(systemPrompt, "<asking-questions>");
});

Deno.test("ui turn + tool unavailable: question rule is absent (ai-sdk has no ask_question tool)", async () => {
  const { systemPrompt } = await buildCoderContext({ ...base, remoteChannel: false, askToolAvailable: false });
  assertEquals(systemPrompt.includes("<asking-questions>"), false);
});

Deno.test("ui turn + askToolAvailable omitted: question rule is absent (safe default)", async () => {
  const { systemPrompt } = await buildCoderContext({ ...base, remoteChannel: false });
  assertEquals(systemPrompt.includes("<asking-questions>"), false);
});

Deno.test("channel turn: question rule is absent regardless of tool availability", async () => {
  const withTool = await buildCoderContext({ ...base, remoteChannel: true, askToolAvailable: true });
  const withoutTool = await buildCoderContext({ ...base, remoteChannel: true, askToolAvailable: false });
  assertEquals(withTool.systemPrompt.includes("<asking-questions>"), false);
  assertEquals(withoutTool.systemPrompt.includes("<asking-questions>"), false);
});

Deno.test("the component-selection line is appended only when selected, one wording", async () => {
  const off = await buildCoderContext({ ...base });
  const on = await buildCoderContext({ ...base, hasComponentSelection: true });
  assertEquals(off.systemPrompt.includes("selected specific components"), false);
  assertStringIncludes(
    on.systemPrompt,
    "The user has selected specific components for editing. Focus your modifications on those components.",
  );
  assertEquals(on.systemPrompt.includes("code snippets are in the user's message"), false);
});

Deno.test("step budget: explicit setting wins on a ui turn", async () => {
  assertEquals((await buildCoderContext({ ...base, settings: { max_steps: 25 } })).maxSteps, 25);
});

Deno.test("step budget: unset falls back to the shared default", async () => {
  assertEquals((await buildCoderContext({ ...base, settings: {} })).maxSteps, DEFAULT_MAX_STEPS);
  assertEquals(DEFAULT_MAX_STEPS, 100);
});

Deno.test("step budget: the channel floor lifts a lower setting", async () => {
  const { maxSteps } = await buildCoderContext({ ...base, remoteChannel: true, settings: { max_steps: 25 } });
  assertEquals(maxSteps, 200);
});

Deno.test("step budget: a setting above the channel floor is kept", async () => {
  const { maxSteps } = await buildCoderContext({ ...base, remoteChannel: true, settings: { max_steps: 500 } });
  assertEquals(maxSteps, 500);
});

// ---- <worktree-hygiene>: which tree the coder is in, and what it is built on

const worktree = {
  path: "/tmp/devx-workspaces/u/app/.worktrees/s1",
  branch: "claw/s1",
  isolated: true,
  base: { ref: "origin/develop", commit: "0123456", date: "2026-12-16T09:30:00+00:00", behind: 3 },
};

Deno.test("without a described workspace the rule claims no isolation it cannot vouch for", () => {
  const rule = buildWorktreeRule(undefined);
  assertStringIncludes(rule, "<worktree-hygiene>");
  assertEquals(rule.includes("isolated branch created for this task"), false);
});

Deno.test("a per-task worktree is named with its branch, base commit, date and drift", () => {
  const rule = buildWorktreeRule(worktree);
  assertStringIncludes(rule, worktree.path);
  assertStringIncludes(rule, "claw/s1");
  assertStringIncludes(rule, "based on origin/develop at 0123456 (2026-12-16)");
  assertStringIncludes(rule, "3 newer commit(s)");
  // The base must travel with every reported result.
  assertStringIncludes(rule, "State this base (commit and date)");
});

Deno.test("inside a per-task worktree the coder is told not to create another one", () => {
  const rule = buildWorktreeRule(worktree);
  assertStringIncludes(rule, "Do NOT create another worktree");
  assertStringIncludes(rule, "EnterWorktree");
});

Deno.test("an up-to-date base says so instead of reporting zero drift", () => {
  const rule = buildWorktreeRule({ ...worktree, base: { ...worktree.base, behind: 0 } });
  assertStringIncludes(rule, "tip of origin/develop as last fetched");
});

Deno.test("a fallback to the shared app workspace is stated, never dressed up as isolation", () => {
  const rule = buildWorktreeRule({
    path: "/tmp/devx-workspaces/u/app",
    branch: "feature/old",
    isolated: false,
    base: { ref: "HEAD", commit: "fedcba9", date: "2026-07-01T00:00:00+00:00", behind: null },
  });
  assertStringIncludes(rule, "No isolated worktree could be set up");
  assertStringIncludes(rule, "its HEAD is fedcba9 (2026-07-01)");
  assertEquals(rule.includes("already in the isolated git worktree"), false);
});

Deno.test("an unknown base is reported as unknown", () => {
  assertStringIncludes(buildWorktreeRule({ ...worktree, base: null }), "could not be determined");
});

Deno.test("the described workspace reaches the assembled channel prompt", async () => {
  const { systemPrompt } = await buildCoderContext({ ...base, remoteChannel: true, taskWorkspace: worktree });
  assertStringIncludes(systemPrompt, "based on origin/develop at 0123456 (2026-12-16)");
});

// --- Scratch space (tools/scratch.ts) --------------------------------------

const taskTree = { path: "/ws/u/app/.worktrees/claw-s1", branch: "claw/s1", isolated: true, base: null };

Deno.test("scratch rule names the task worktree's scratch dir and keeps the coder out of /tmp", () => {
  const rule = buildScratchRule(taskTree, "ai-sdk");
  assertStringIncludes(rule, "<scratch-space>");
  assertStringIncludes(rule, "`/ws/u/app/.worktrees/claw-s1/.devx-tmp/`");
  assertStringIncludes(rule, "never in /tmp");
  assertStringIncludes(rule, "virtual environment");
  // On the ai-sdk loop the Bash tool exports it.
  assertStringIncludes(rule, "TMPDIR, TMP, TEMP and PIP_CACHE_DIR pointing there");
});

Deno.test("scratch rule without a task worktree points at the workspace root's .devx-tmp", () => {
  assertStringIncludes(buildScratchRule(undefined), "`.devx-tmp/` at the root of your workspace");
});

Deno.test("scratch rule on the sidecar engine does not promise a TMPDIR the SDK's Bash never sets", () => {
  const rule = buildScratchRule(taskTree, "claude-code");
  assertEquals(rule.includes("TMPDIR"), false);
  assertStringIncludes(rule, "mkdir -p");
});

Deno.test("buildCoderContext renders the scratch rule after the worktree rule", async () => {
  const { systemPrompt } = await buildCoderContext({ ...base, remoteChannel: true, taskWorkspace: taskTree });
  const wt = systemPrompt.indexOf("<worktree-hygiene>");
  const scratch = systemPrompt.indexOf("<scratch-space>");
  assertEquals(wt >= 0 && scratch > wt, true);
  assertStringIncludes(systemPrompt, "/ws/u/app/.worktrees/claw-s1/.devx-tmp/");
});

// Teammates push to the same task branch: every worktree rule variant tells
// the coder to look upstream before committing, with git that never waits on
// a pager or editor.
Deno.test("every worktree rule variant asks for an upstream look before committing, non-interactively", () => {
  for (
    const rule of [
      buildWorktreeRule(undefined),
      buildWorktreeRule(worktree),
      buildWorktreeRule({ ...worktree, isolated: false }),
    ]
  ) {
    assertStringIncludes(rule, "Before committing, fetch and look at what changed upstream");
    assertStringIncludes(rule, "no remote");
    assertStringIncludes(rule, "non-interactive git");
  }
});
