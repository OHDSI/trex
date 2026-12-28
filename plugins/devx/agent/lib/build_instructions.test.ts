// Unit tests for agent.ts's buildInstructions hook (task-1-brief.md,
// 2026-08-21-agents-loop-coder-contract: buildInstructions now consumes the
// shared functions/coder_context.ts::buildCoderContext instead of hand-
// assembling the prompt). This loop's own remaining contribution is the
// rules section: the user's devx.settings.ai_rules followed by the layered
// project instruction files (AGENTS.md/TREX.md/AI_RULES.md, workspace root
// down to the working directory, for app AND user workspaces), falling back
// to DEFAULT_AI_RULES only when neither exists. It is handed to
// buildCoderContext RAW and wrapped by prompts.ts's own wrapAiRules (real
// rules in <user_defined_ai_rules>; DEFAULT_AI_RULES unwrapped).
//
// `base` (the first argument) is accepted for hook-signature compatibility
// only and is IGNORED — the assembled prompt's spine now comes entirely from
// buildCoderContext, not from the static instructions.md content the caller
// hands in as `base`. Tests below assert `base`'s literal text ("BASE
// PROMPT") does NOT appear in the result, to make that explicit.
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert";
import type { HookCtx } from "../../../../core/server/agents/eve-shim/types.ts";
import agentConfig from "../agent.ts";
import { ensureAppWorkspace, ensureWorkspace, getRunWorktreePath } from "../../functions/tools/workspace.ts";
import { DEFAULT_AI_RULES } from "../../functions/prompts.ts";
import { loadSkillsForPrompt } from "../../functions/skills/resolver.ts";

const buildInstructions = agentConfig.buildInstructions!;

// The shared contract markers buildCoderContext adds that the old
// hand-assembled prompt never carried (task-1-brief.md's whole point: this
// loop got none of these before).
function assertCarriesSharedContract(result: string) {
  assertStringIncludes(result, "<skills-protocol>");
  assertStringIncludes(result, "<skill-usage>");
  assertStringIncludes(result, "<commit-pr-hygiene>");
  // askToolAvailable is false on this loop (no mcp__ask__ask_question tool
  // registered) — the blocking ask-question rule must NOT be injected.
  assert(!result.includes("<asking-questions>"), "ask-question rule must be absent: this loop has no mcp__ask__ask_question tool");
  // `base` is accepted but ignored; it must not leak into the result.
  assert(!result.includes("BASE PROMPT"), "the static `base` argument must not appear in the assembled prompt");
}

// Redirect workspace.ts's DEFAULT_WORKSPACE_DIR to a scratch dir, same
// precedent as context.test.ts / tools_batch_a.test.ts.
const SCRATCH = await Deno.makeTempDir({ prefix: "devx-agent-build-instructions-test-" });
Deno.env.set("DEVX_WORKSPACE_DIR", SCRATCH);

function fakeHookCtx(overrides: Partial<HookCtx> & { aiRules?: string | null } = {}): HookCtx {
  const { aiRules, ...rest } = overrides;
  return {
    sessionId: "s-1",
    env: () => undefined,
    userId: "u-1",
    sql: (query: string) => {
      if (query.includes("FROM devx.settings")) {
        return Promise.resolve({ rows: aiRules !== undefined ? [{ ai_rules: aiRules }] : [] });
      }
      // buildInstructions now also loads the skills listing (loadSkillMetadata,
      // resolver.ts) via devx.skills; no skills configured in these fixtures.
      if (query.includes("FROM devx.skills")) {
        return Promise.resolve({ rows: [] });
      }
      // buildInstructions also primes the session's V14 scope (session_scope.ts),
      // the snapshot the synchronous filterTools reads. A ROW with nothing
      // declared — a MISSING row now fails the turn rather than reading as
      // unrestricted (session_scope.ts).
      if (query.includes("FROM agents.sessions")) {
        return Promise.resolve({ rows: [{}] });
      }
      throw new Error(`unexpected query: ${query}`);
    },
    ...rest,
  };
}

function wrapped(rules: string): string {
  return `<user_defined_ai_rules>\n${rules}\n</user_defined_ai_rules>`;
}

// The single <user_defined_ai_rules> block, or undefined.
function rulesBlock(result: string): string | undefined {
  return result.match(/<user_defined_ai_rules>\n([\s\S]*?)\n<\/user_defined_ai_rules>/)?.[1];
}

Deno.test("buildInstructions: user ai_rules come first and app project files after them, in one wrapped section — and the prompt carries the shared coder contract", async () => {
  const userId = "u-project-wins";
  const appId = "app-1";
  const wsPath = await ensureAppWorkspace(userId, appId);
  await Deno.writeTextFile(`${wsPath}/TREX.md`, "Use 2-space indentation.");

  const ctx = fakeHookCtx({ userId, metadata: { chatId: "c-1", appId }, aiRules: "Always use TypeScript." });
  const result = await buildInstructions("BASE PROMPT", ctx);
  assertCarriesSharedContract(result);
  assertEquals(result.split("<user_defined_ai_rules>").length, 2, "exactly one wrapped rules section");
  const block = rulesBlock(result)!;
  const user = block.indexOf("Always use TypeScript.");
  const project = block.indexOf("## TREX.md\nUse 2-space indentation.");
  assert(user === 0 && project > user, block);
  assertStringIncludes(block, "take precedence");
  assert(!result.includes("ALWAYS try to use the shadcn/ui library."), "defaults must not be added alongside real rules");
});

Deno.test("buildInstructions: AGENTS.md is picked up before TREX.md and AI_RULES.md", async () => {
  const userId = "u-agents-md";
  const appId = "app-agents";
  const wsPath = await ensureAppWorkspace(userId, appId);
  await Deno.writeTextFile(`${wsPath}/AI_RULES.md`, "legacy rules");
  await Deno.writeTextFile(`${wsPath}/TREX.md`, "trex rules");
  await Deno.writeTextFile(`${wsPath}/AGENTS.md`, "agents rules");

  const block = rulesBlock(await buildInstructions("BASE PROMPT", fakeHookCtx({ userId, metadata: { chatId: "c-1", appId } })))!;
  const a = block.indexOf("## AGENTS.md\nagents rules");
  const t = block.indexOf("## TREX.md\ntrex rules");
  const l = block.indexOf("## AI_RULES.md\nlegacy rules");
  assert(a >= 0 && t > a && l > t, block);
});

Deno.test("buildInstructions: project files alone (no user ai_rules) are wrapped, without defaults", async () => {
  const userId = "u-project-only";
  const appId = "app-project-only";
  const wsPath = await ensureAppWorkspace(userId, appId);
  await Deno.writeTextFile(`${wsPath}/AGENTS.md`, "Run deno fmt.");

  const result = await buildInstructions("BASE PROMPT", fakeHookCtx({ userId, metadata: { chatId: "c-1", appId } }));
  assertStringIncludes(rulesBlock(result)!, "## AGENTS.md\nRun deno fmt.");
  assert(!result.includes("ALWAYS try to use the shadcn/ui library."), "defaults apply only when there are no rules at all");
});

Deno.test("buildInstructions: user ai_rules win when appId is set but no project rules file exists", async () => {
  const userId = "u-user-wins-no-file";
  const appId = "app-2";
  await ensureAppWorkspace(userId, appId); // exists, but carries no TREX.md/AI_RULES.md

  const ctx = fakeHookCtx({ userId, metadata: { chatId: "c-1", appId }, aiRules: "Always use TypeScript." });
  const result = await buildInstructions("BASE PROMPT", ctx);
  assertCarriesSharedContract(result);
  assertStringIncludes(result, wrapped("Always use TypeScript."));
});

Deno.test("buildInstructions: user ai_rules win when there is no appId — the shared coder contract carries the legacy precedence winner, wrapped", async () => {
  const ctx = fakeHookCtx({ metadata: { chatId: "c-1" }, aiRules: "Always use TypeScript." });
  const result = await buildInstructions("BASE PROMPT", ctx);
  assertCarriesSharedContract(result);
  assertStringIncludes(result, wrapped("Always use TypeScript."));
});

Deno.test("buildInstructions: DEFAULT_AI_RULES (unwrapped) when neither project rules nor user ai_rules exist", async () => {
  const ctx = fakeHookCtx({ metadata: { chatId: "c-1" } });
  const result = await buildInstructions("BASE PROMPT", ctx);
  assertCarriesSharedContract(result);
  // A distinctive substring of the real constant, and NOT wrapAiRules's
  // user-rules wrapper (the default goes in unwrapped, per wrapAiRules).
  assert(result.includes("ALWAYS try to use the shadcn/ui library."), "expected a distinctive DEFAULT_AI_RULES substring");
  assert(!result.includes("<user_defined_ai_rules>"), "DEFAULT_AI_RULES must not be wrapped");
});

Deno.test("buildInstructions: without an appId the user workspace's own instruction files are read too", async () => {
  const userId = "u-no-app-gate";
  const wsPath = await ensureWorkspace(userId);
  await Deno.writeTextFile(`${wsPath}/TREX.md`, "User workspace rules.");

  const ctx = fakeHookCtx({ userId, metadata: { chatId: "c-1" }, aiRules: "Always use TypeScript." });
  const block = rulesBlock(await buildInstructions("BASE PROMPT", ctx))!;
  assert(block.startsWith("Always use TypeScript."), block);
  assertStringIncludes(block, "## TREX.md\nUser workspace rules.");
});

Deno.test("buildInstructions: an app chat reads the app workspace, not the user workspace above it", async () => {
  const userId = "u-app-not-user";
  const appId = "app-scoped";
  await Deno.writeTextFile(`${await ensureWorkspace(userId)}/AGENTS.md`, "user-level file");
  await Deno.writeTextFile(`${await ensureAppWorkspace(userId, appId)}/AGENTS.md`, "app-level file");

  const result = await buildInstructions("BASE PROMPT", fakeHookCtx({ userId, metadata: { chatId: "c-1", appId } }));
  assertStringIncludes(result, "app-level file");
  assert(!result.includes("user-level file"), "the app chat's workspace root is the app dir");
});

Deno.test("buildInstructions: a session declared on a run worktree reads the worktree's files, not the app tree's", async () => {
  const userId = "u-run-worktree";
  const appId = "app-run";
  await Deno.writeTextFile(`${await ensureAppWorkspace(userId, appId)}/AGENTS.md`, "main tree file");
  const worktree = getRunWorktreePath(userId, appId, "run-1");
  await Deno.mkdir(worktree, { recursive: true });
  await Deno.writeTextFile(`${worktree}/AGENTS.md`, "worktree file");

  const base = fakeHookCtx({ userId, metadata: { chatId: "c-1", appId } });
  const ctx: HookCtx = {
    ...base,
    sessionId: "s-run-worktree",
    sql: (query: string, params?: unknown[]) =>
      query.includes("FROM agents.sessions")
        ? Promise.resolve({ rows: [{ workspace_path: worktree }] })
        : base.sql(query, params),
  };
  const result = await buildInstructions("BASE PROMPT", ctx);
  assertStringIncludes(result, "worktree file");
  assert(!result.includes("main tree file"), "the run worktree is its own root");
});

Deno.test("buildInstructions: empty-string user ai_rules falls through to DEFAULT_AI_RULES (legacy `|| undefined` falsiness)", async () => {
  const ctx = fakeHookCtx({ metadata: { chatId: "c-1" }, aiRules: "" });
  const result = await buildInstructions("BASE PROMPT", ctx);
  assert(result.includes("ALWAYS try to use the shadcn/ui library."), "expected DEFAULT_AI_RULES to win");
  assert(!result.includes("<user_defined_ai_rules>"), "DEFAULT_AI_RULES must not be wrapped");
});

Deno.test("buildInstructions: no ctx.userId appends DEFAULT_AI_RULES (no settings/workspace lookup possible, no throw)", async () => {
  const ctx = fakeHookCtx({
    userId: undefined,
    metadata: { chatId: "c-1" },
    sql: () => Promise.reject(new Error("should not query without a userId")),
  });
  const result = await buildInstructions("BASE PROMPT", ctx);
  assert(result.includes("ALWAYS try to use the shadcn/ui library."), "expected DEFAULT_AI_RULES to win");
  assert(!result.includes("<user_defined_ai_rules>"), "DEFAULT_AI_RULES must not be wrapped");
});

// task-1-brief.md Step 2's required tests: the assembled instructions now
// carry the shared coder contract, and the legacy ai_rules precedence
// survives the switch to buildCoderContext.
Deno.test("agents-loop instructions carry the shared coder contract", async () => {
  const ctx = fakeHookCtx({ metadata: { chatId: "c-1" } });
  const out = await buildInstructions("BASE PROMPT", ctx);
  assertStringIncludes(out, "<skills-protocol>");
  assertStringIncludes(out, "<commit-pr-hygiene>");
});

Deno.test("agents-loop instructions keep the legacy ai_rules precedence", async () => {
  // user rules present, no appId -> user rules win, wrapped
  const ctx = fakeHookCtx({ metadata: { chatId: "c-1" }, aiRules: "USER RULES" });
  const out = await buildInstructions("BASE PROMPT", ctx);
  assertStringIncludes(out, "<user_defined_ai_rules>");
  assertStringIncludes(out, "USER RULES");
});

// R12: the eve prompt must only advertise skills eve can actually LOAD.
// This loop's loader is core's `skillTool`, which resolves against the
// `agent/skills -> ../skills` symlink — i.e. the filesystem-synced built-ins
// (skills/sync.ts upserts exactly those with is_builtin = true, under the
// same names). A user-created devx.skills row has no file behind it, so
// naming it here would have the model call `skill` and get `unknown skill`.
const SKILL_ROWS = [
  {
    id: "s1",
    name: "brainstorming",
    slug: "brainstorming",
    description: "Explore an idea before building it",
    allowed_tools: null,
    mode: "agent",
    aliases: [],
    is_builtin: true,
  },
  {
    id: "s2",
    name: "my-custom-skill",
    slug: "my-custom-skill",
    description: "A skill the user created in the UI",
    allowed_tools: null,
    mode: "agent",
    aliases: [],
    is_builtin: false,
  },
];

function ctxWithSkills(): HookCtx {
  return {
    sessionId: "s-1",
    env: () => undefined,
    userId: "u-skills",
    metadata: { chatId: "c-1" },
    sql: (query: string) => {
      if (query.includes("FROM devx.settings")) return Promise.resolve({ rows: [] });
      if (query.includes("FROM devx.skills")) return Promise.resolve({ rows: SKILL_ROWS });
      throw new Error(`unexpected query: ${query}`);
    },
  };
}

Deno.test("eve listing excludes a non-builtin skill skillTool could never resolve", async () => {
  const out = await buildInstructions("BASE PROMPT", ctxWithSkills());
  assertStringIncludes(out, "<available-skills>");
  assertStringIncludes(out, "- brainstorming: Explore an idea before building it");
  assert(
    !out.includes("my-custom-skill"),
    "a user-created skill has no file behind the agent/skills symlink — advertising it makes `skill` return `unknown skill`",
  );
});

Deno.test("the legacy listing still carries the same non-builtin skill (deliberate divergence)", async () => {
  const sqlFn = (_q: string, _p?: unknown[]) => Promise.resolve({ rows: SKILL_ROWS });
  // No opts = exactly what functions/agent.ts, claude_code_agent.ts and
  // index.ts pass, so this is the legacy listing, unchanged.
  const legacy = await loadSkillsForPrompt("u-skills", sqlFn);
  assertEquals(legacy.map((s) => s.name), ["brainstorming", "my-custom-skill"]);
  // ...and the eve flavour of the same call drops it.
  const eve = await loadSkillsForPrompt("u-skills", sqlFn, { builtinOnly: true });
  assertEquals(eve.map((s) => s.name), ["brainstorming"]);
});

Deno.test("buildInstructions: profile=channel uses the channel coder prompt with the handoff reply contract", async () => {
  const channel = await buildInstructions("BASE PROMPT", fakeHookCtx({ metadata: { profile: "channel" } }));
  assertStringIncludes(channel, "<reply_contract>");
  assertStringIncludes(channel, "<remote_channel_context>");
  const browser = await buildInstructions("BASE PROMPT", fakeHookCtx());
  assert(!browser.includes("<reply_contract>"), "the browser workbench prompt must not carry the channel reply contract");
});
