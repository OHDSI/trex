import { assertEquals, assertStringIncludes } from "jsr:@std/assert";
import { constructSystemPrompt } from "./prompts.ts";
import { resolveCoderProfile } from "./coder_profile.ts";

// The UI path must stay byte-identical after adding the `profile` parameter.
// resolveCoderProfile({}) (no remoteChannel) yields basePrompt: null, which
// constructSystemPrompt's `if (profile?.basePrompt)` branch treats as falsy —
// so passing the ui profile MUST produce exactly what omitting the argument
// produced before this parameter existed. Assert that equivalence directly,
// for every mode, rather than trusting it by inspection.
const uiProfile = resolveCoderProfile({});

Deno.test("ui profile leaves build-mode prompt unchanged", () => {
  const withoutProfile = constructSystemPrompt("build", undefined, undefined);
  const withUiProfile = constructSystemPrompt("build", undefined, undefined, uiProfile);
  assertEquals(withUiProfile, withoutProfile);
});

Deno.test("ui profile leaves agent-mode prompt unchanged", () => {
  const withoutProfile = constructSystemPrompt("agent", undefined, undefined);
  const withUiProfile = constructSystemPrompt("agent", undefined, undefined, uiProfile);
  assertEquals(withUiProfile, withoutProfile);
});

Deno.test("ui profile leaves ask-mode prompt unchanged", () => {
  const withoutProfile = constructSystemPrompt("ask", undefined, undefined);
  const withUiProfile = constructSystemPrompt("ask", undefined, undefined, uiProfile);
  assertEquals(withUiProfile, withoutProfile);
});

Deno.test("ui profile leaves plan-mode prompt unchanged", () => {
  const withoutProfile = constructSystemPrompt("plan", undefined, undefined);
  const withUiProfile = constructSystemPrompt("plan", undefined, undefined, uiProfile);
  assertEquals(withUiProfile, withoutProfile);
});

Deno.test("ui profile leaves custom ai_rules and skill context unchanged", () => {
  const rules = "# Custom Rules\n- do the thing";
  const skill = "some active skill context";
  const withoutProfile = constructSystemPrompt("agent", rules, skill);
  const withUiProfile = constructSystemPrompt("agent", rules, skill, uiProfile);
  assertEquals(withUiProfile, withoutProfile);
});

Deno.test("channel profile replaces the base prompt instead of decorating it", () => {
  const channelProfile = resolveCoderProfile({ remoteChannel: true });
  const prompt = constructSystemPrompt("agent", undefined, undefined, channelProfile);
  assertEquals(prompt.includes("iframe"), false);
  assertEquals(prompt.includes("STOP after the step"), true);
});

// [[AI_RULES]] was silently dropped from the channel prompt
// because CHANNEL_CODER_SYSTEM_PROMPT had no placeholder for
// wrapAiRules(...) to land in — String.replace on an absent substring is a
// silent no-op. This is the assertion that would have caught it: the app's
// actual project rules (e.g. TREX.md content) must appear in the built
// channel-profile prompt, not just the literal placeholder disappearing.
Deno.test("channel profile prompt carries the app's own ai_rules", () => {
  const channelProfile = resolveCoderProfile({ remoteChannel: true });
  const rules = "# Project Rules\n- Use the shared SQL pool, never open a new connection.";
  const prompt = constructSystemPrompt("agent", rules, undefined, channelProfile);
  assertStringIncludes(prompt, "Use the shared SQL pool, never open a new connection.");
  assertEquals(prompt.includes("[[AI_RULES]]"), false);
});

// Filling the [[AI_RULES]] gap with DEFAULT_AI_RULES (the
// React/Tailwind/shadcn workbench boilerplate) made things worse than the
// original bug — a channel coder on a non-React repo (this repo's own root
// has neither ai_rules nor TREX.md/AI_RULES.md) would be told, inside its own
// system prompt, that it's building a React app with shadcn/ui. With no
// aiRules supplied, the channel prompt must say nothing about a tech stack,
// not assert a wrong one.
Deno.test("channel profile with no ai_rules asserts no tech stack at all", () => {
  const channelProfile = resolveCoderProfile({ remoteChannel: true });
  const prompt = constructSystemPrompt("agent", undefined, undefined, channelProfile);
  assertEquals(prompt.toLowerCase().includes("shadcn"), false);
  assertEquals(prompt.includes("React application"), false);
  assertEquals(prompt.includes("[[AI_RULES]]"), false);
});

// The channel profile used to replace LOCAL_AGENT_SYSTEM_PROMPT wholesale,
// dropping KNOWLEDGE_BASE_BLOCK and the tool-use guidance blocks even though
// the design intent says "KB stays identical, only the interaction contract
// differs" — the kb MCP server is still registered, so the coder had the tools
// but was never told they're authoritative. Composing from the SAME exported
// blocks the ui profile uses (prompts_channel.ts) fixes this by construction.
Deno.test("channel profile prompt carries the knowledge base block's distinguishing text", () => {
  const channelProfile = resolveCoderProfile({ remoteChannel: true });
  const prompt = constructSystemPrompt("agent", undefined, undefined, channelProfile);
  assertStringIncludes(prompt, "`KBSearch`");
  assertStringIncludes(prompt, "For trex, d2e and OHDSI/OMOP/Strategus questions, prefer the knowledge base over the web");
});

Deno.test("channel profile prompt carries the tool-calling and development-workflow guidance", () => {
  const channelProfile = resolveCoderProfile({ remoteChannel: true });
  const prompt = constructSystemPrompt("agent", undefined, undefined, channelProfile);
  assertStringIncludes(prompt, "<tool_calling>");
  assertStringIncludes(prompt, "<autonomy>");
  assertStringIncludes(prompt, "<approval_review>");
  assertStringIncludes(prompt, "<final_answer>");
  assertStringIncludes(prompt, "<file_editing_tool_selection>");
  assertStringIncludes(prompt, "<development_workflow>");
  assertStringIncludes(prompt, "<web_research>");
  assertStringIncludes(prompt, "<general_guidelines>");
});

// Only the preview-panel casualties (APP_COMMANDS_BLOCK / IMAGE_GENERATION_BLOCK)
// were intended to be dropped — this pins that restoring the other blocks did
// not also resurrect what has no meaning on a channel turn (there is no
// preview panel, no RestartApp/RefreshPreview, no GenerateImage tool offered).
Deno.test("channel profile prompt still omits the preview-panel/iframe framing and RestartApp", () => {
  const channelProfile = resolveCoderProfile({ remoteChannel: true });
  const prompt = constructSystemPrompt("agent", undefined, undefined, channelProfile);
  assertEquals(prompt.includes("iframe"), false);
  assertEquals(prompt.includes("RestartApp"), false);
  assertEquals(prompt.includes("RefreshPreview"), false);
  assertEquals(prompt.includes("<app_commands>"), false);
  assertEquals(prompt.includes("GenerateImage"), false);
});

// Nobody is at the keyboard on a channel turn: the question tool is withheld
// (agent.ts filterTools) and the gated protocol says to put the question in the
// reply. The ui-only <asking_the_user> block must not leak in and say otherwise,
// and nothing may tell the coder to have someone interact with the app.
Deno.test("channel profile prompt never steers the coder to a question tool or to the user's hands", () => {
  const channelProfile = resolveCoderProfile({ remoteChannel: true });
  const prompt = constructSystemPrompt("agent", undefined, undefined, channelProfile);
  assertEquals(prompt.includes("AskUserQuestion"), false);
  assertEquals(prompt.includes("<asking_the_user>"), false);
  assertEquals(prompt.includes("ask the user to"), false);
  assertStringIncludes(prompt, "don't wait on a question tool");
});

Deno.test("ui profile prompt keeps the question tool guidance", () => {
  const prompt = constructSystemPrompt("agent", undefined, undefined, uiProfile);
  assertStringIncludes(prompt, "<asking_the_user>");
  assertStringIncludes(prompt, "`AskUserQuestion`");
});

// Auto mode: a call the reviewer blocks must not be retried or routed around
// (core/server/agents/service/auto-review.ts rejectionMessage). Both profiles
// get the rule; the channel profile also says where the blocker is reported.
Deno.test("both profiles tell the coder not to work around an approval-review block", () => {
  const channelProfile = resolveCoderProfile({ remoteChannel: true });
  for (
    const prompt of [
      constructSystemPrompt("agent", undefined, undefined, uiProfile),
      constructSystemPrompt("agent", undefined, undefined, channelProfile),
    ]
  ) {
    assertStringIncludes(prompt, "blocked by automatic approval review");
    assertStringIncludes(prompt, "don't retry it");
  }
  assertStringIncludes(
    constructSystemPrompt("agent", undefined, undefined, channelProfile),
    "an action blocked by automatic approval review goes in `blocked`",
  );
});

// The reply contract's `triggers` attribute must name the SAME four labels,
// in the SAME wording, that step 5 of facilitate-coding-task.md asks the
// coder to choose among — a mismatch
// here is exactly how the trailer and the skill's prose silently drift apart.
Deno.test("channel profile reply contract names the same four FULL-track trigger labels as the skill's step 5", () => {
  const channelProfile = resolveCoderProfile({ remoteChannel: true });
  const prompt = constructSystemPrompt("agent", undefined, undefined, channelProfile);
  assertStringIncludes(prompt, "triggers=");
  for (const label of ["new subsystem", "schema change", "multiple components", "design space"]) {
    assertStringIncludes(prompt, label);
  }
});

// Edit has no "// ... existing code ..." support, and the edit tools report
// what they changed, so the prompt must not claim the one or demand a re-read.
Deno.test("file editing guidance steers multi-hunk edits to ApplyPatch and drops the re-read rule", () => {
  const channelProfile = resolveCoderProfile({ remoteChannel: true });
  for (
    const prompt of [
      constructSystemPrompt("agent", undefined, undefined),
      constructSystemPrompt("agent", undefined, undefined, channelProfile),
    ]
  ) {
    assertStringIncludes(prompt, "`ApplyPatch`");
    assertStringIncludes(prompt, "Do not re-read a file just to confirm an edit");
    assertEquals(prompt.includes("existing code ..."), false);
    assertEquals(prompt.includes("read the file to verify"), false);
  }
});

// Codex-derived working rules. claw drives one coder for several people who
// share a task branch, so every profile and engine must carry them: a rule
// that only reaches the ui prompt (or only the ai-sdk tool blocks) does not
// protect a teammate's push.
function everyCoderPrompt(): Array<[string, string]> {
  const channelProfile = resolveCoderProfile({ remoteChannel: true });
  const out: Array<[string, string]> = [];
  for (const engine of ["ai-sdk", "claude-code"] as const) {
    out.push([`ui/${engine}`, constructSystemPrompt("agent", undefined, undefined, uiProfile, engine)]);
    out.push([`channel/${engine}`, constructSystemPrompt("agent", undefined, undefined, channelProfile, engine)]);
  }
  return out;
}

Deno.test("every profile and engine carries the shared working rules once", () => {
  const rules = [
    'Never revert, overwrite or "clean up" changes you did not make', // others' changes
    "if they conflict with the task, stop and say so", // conflict -> report, don't undo
    "at the root cause", // scope
    "mention unrelated bugs or failing tests", // scope: report, don't fix
    "decisions you made without explicit guidance", // disclosure
    "exactly one step in progress", // plan discipline
    "never several at once",
    '"keep going"', // self-check
    "Default to ASCII", // encoding
  ];
  for (const [name, prompt] of everyCoderPrompt()) {
    for (const rule of rules) {
      assertEquals(prompt.split(rule).length - 1, 1, `${name}: expected "${rule}" exactly once`);
    }
  }
});

// The gated protocol stops after each step; the "keep going" check must not
// push a planning or approval step into implementation.
Deno.test("channel profile limits the keep-going check to the implement step", () => {
  const prompt = constructSystemPrompt("agent", undefined, undefined, resolveCoderProfile({ remoteChannel: true }));
  assertStringIncludes(prompt.replace(/\s+/g, " "), "keep-going check in <autonomy> applies only to an implement step");
});

// The facilitator relays the reply prose; the handoff line is for tooling.
Deno.test("channel profile puts disclosures in the prose and leftovers in the handoff", () => {
  const prompt = constructSystemPrompt("agent", undefined, undefined, resolveCoderProfile({ remoteChannel: true }));
  const flat = prompt.replace(/\s+/g, " ");
  assertStringIncludes(flat, "decisions made without the team's explicit guidance belong in the prose");
  assertStringIncludes(flat, "Unrelated bugs or failing tests you left alone go in `remaining`");
  assertStringIncludes(flat, "goes in `blocked` as what it was and why the task needs it; so do changes by others that conflict with the task");
});

// "keep going" inside a gated step must never mean starting the next step.
Deno.test("channel profile scopes the keep-going check to within the current step", () => {
  const prompt = constructSystemPrompt("agent", undefined, undefined, resolveCoderProfile({ remoteChannel: true }))
    .replace(/\s+/g, " ");
  assertStringIncludes(prompt, "only within the current step");
});

// The finishing skill must agree with "mention unrelated failing tests instead
// of fixing them": failures this change caused block; pre-existing ones are
// reported with evidence and do not.
Deno.test("the finishing skill blocks only on failures this change caused", async () => {
  const skill = (await Deno.readTextFile(new URL("../skills/finishing-a-development-branch/SKILL.md", import.meta.url)))
    .replace(/\s+/g, " ");
  assertStringIncludes(skill, "caused by this change");
  assertStringIncludes(skill, "fail on the base");
  assertEquals(skill.includes("Must fix before completing"), false);
});
