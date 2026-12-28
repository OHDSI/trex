// @ts-nocheck - Deno edge function, not compiled by tsc
// plugins/devx/functions/coder_context.ts
// The one place a coder turn's system prompt and step budget are assembled.
// Both engines (ai-sdk, the Claude Agent SDK sidecar) consume this; neither
// may append to the prompt afterwards. Before this existed the two assembled
// it separately and had already drifted apart — the channel profile reached
// only one of them, and even the component-selection sentence was worded
// two ways.
import { constructSystemPrompt, type CoderEngine } from "./prompts.ts";
import { resolveCoderProfile } from "./coder_profile.ts";
import type { WorktreeBase } from "./chat_worktree.ts";
import { SCRATCH_DIR, scratchPathFor } from "./tools/scratch.ts";

export const DEFAULT_MAX_STEPS = 100;

export const COMPONENT_SELECTION_LINE =
  "\nThe user has selected specific components for editing. Focus your modifications on those components.";

// Only the ui profile (blockingQuestions: true) gets told to call
// mcp__ask__ask_question — a human is at the keyboard to answer it. That
// handler (see /pending-responses below and server.js's askServer) polls for
// up to 5 minutes for a reply written by the browser UI; on a channel turn
// nobody is watching this devx chat, so calling it just burns the full
// timeout and comes back empty. The channel profile's own prompt
// (CHANNEL_CODER_SYSTEM_PROMPT's <gated_protocol>) already tells the coder to
// put the question in its reply and stop instead — injecting this rule too
// would tell it to do both, the exact "two agents at once" defect this
// profile split exists to remove. Exported so it's unit-testable without the
// network/duckdb side effects the rest of this module carries.
export function buildAskQuestionRule(profile: { blockingQuestions: boolean }): string {
  if (!profile.blockingQuestions) return "";
  return `<asking-questions>\nWhenever you need to ask the user ANYTHING — a clarifying question, a choice between options, or a confirmation — you MUST use the \`mcp__ask__ask_question\` tool. Pass \`options\` for a single choice, add \`multiSelect: true\` for multiple, or omit \`options\` for free text. This applies everywhere, not only during brainstorming. NEVER write a question as plain text in your reply: plain-text questions do NOT render as an interactive prompt and the user may not answer them.\n</asking-questions>`;
}

const SKILL_USAGE_RULE = `<skill-usage>\nThe skills above are real; load one with your skill tool. When the user asks you to build a feature, component, app, or mockups, FIRST invoke the appropriate skill (e.g. the brainstorming skill to explore the idea and present design options) BEFORE writing app code. Do not jump straight to implementation, and do not write throwaway mockups into the user's app.\n</skill-usage>`;

// Belt-and-braces with the sidecar's includeCoAuthoredBy=false (server.js
// disableCoderAttribution): that suppresses the SDK's automatic trailer/
// footer; this stops the model from MENTIONING the tooling in text it
// writes itself.
const COMMIT_HYGIENE_RULE = `<commit-pr-hygiene>\nCommits, branch names, and pull-request text belong to the user, not the tooling. Never mention Claude, Anthropic, AI, or that the work was generated/assisted, anywhere in a commit message, commit trailer (no Co-Authored-By: Claude or similar), branch name, PR title, or PR description. Write them exactly as the human author of the change would. Branch names always follow <github-username>/<topic> (the connected GitHub account's username, short kebab-case topic, e.g. p-hoffmann/fix-filter-race).\nBranches are created DIRECTLY in the app repository and pushed to its origin — the connected account has push access. Never fork the repository or push to a fork (no \`gh repo fork\`, no \`gh pr create --fork\`); if pushing to origin fails, report the permission problem instead of falling back to a fork.\nIf you wrote a plan or spec for the change (e.g. under trex/plans/), COMMIT that file to the same feature branch before opening the PR — the plan is part of the reviewable change, not a scratch artifact. Keep it updated if the implementation diverges from it.\nNever commit \`trex/screenshots/\` — those images are posted to the channel, not reviewed in the diff.\n</commit-pr-hygiene>`;

// The workspace you are given IS an isolated branch of its own. Every locked
// chat observed in production began the same way: the coder checked out some
// other branch and left it checked out at turn end. The guard then refused the
// next turn — before the coder starts, so nothing in-session could repair it.
// Defence in depth only: chat_worktree.ts must (and does) recover regardless.
const WORKTREE_HYGIENE_BODY = `If you must check out a different branch (to inspect or iterate on an existing PR), switch BACK to the branch you started on before you finish the turn, and commit or stash anything you changed first. A turn that ends on someone else's branch with uncommitted files leaves the workspace unusable for the next message.\nNever end a turn with a rebase, merge, cherry-pick or revert half-finished — complete it or abort it.\nNever rename or delete the branch you were given.\nBefore committing, fetch and look at what changed upstream (your branch's remote and its base); if the repo has no remote (\`git remote\` prints nothing), skip this. Use non-interactive git (no pager, editor or \`-i\`).`;

// Deliberately claims no isolation: a caller that passes no TaskWorkspace may
// well be running the coder in the shared app workspace, and telling it "you
// are on an isolated branch created for this task" there was simply false.
const WORKTREE_HYGIENE_RULE = `<worktree-hygiene>\nDo your work on the branch that is checked out when the turn starts. You rarely need another branch; do not create one just to have a nicer name.\n${WORKTREE_HYGIENE_BODY}\n</worktree-hygiene>`;

/**
 * Where this turn's coder runs, when the caller set that up: the per-task
 * worktree (isolated) or, when one could not be created, the shared app
 * workspace. `base` is chat_worktree.ts's describeWorktreeBase.
 */
export interface TaskWorkspace {
  path: string;
  branch: string | null;
  isolated: boolean;
  base: WorktreeBase | null;
  /** Submodules missing from the tree and how to get them (worktree_submodules.ts); omitted/null when none are. */
  submodules?: string | null;
}

function describeBase(base: WorktreeBase | null): string {
  if (!base) return "Its base commit could not be determined.";
  const day = base.date.slice(0, 10);
  if (base.ref === "HEAD") {
    return `It has no remote default branch to compare against; its HEAD is ${base.commit} (${day}).`;
  }
  const drift = base.behind === null
    ? ""
    : base.behind === 0
    ? ` That is the tip of ${base.ref} as last fetched.`
    : ` ${base.ref} has ${base.behind} newer commit(s) since — your tree does not contain them.`;
  return `It is based on ${base.ref} at ${base.commit} (${day}).${drift}`;
}

// The rule the coder sees about its tree. Without a TaskWorkspace (a caller
// that set none up, e.g. the browser workbench) it is the plain hygiene rule.
// With one, it also names the tree, its branch and the upstream commit it is
// built on: a build or test "pass" means nothing unless everyone can see which
// code it ran against — a coder once tested a five-month-old checkout while
// the stack served current code, and nobody could tell from its report.
export function buildWorktreeRule(ws?: TaskWorkspace | null): string {
  if (!ws) return WORKTREE_HYGIENE_RULE;
  const branch = ws.branch ? ` on branch ${ws.branch}` : "";
  const report = "State this base (commit and date) when you report build or test results, so a pass is tied to the code it ran against.";
  if (!ws.isolated) {
    return `<worktree-hygiene>\nNo isolated worktree could be set up for this task, so you are working directly in the shared app workspace at ${ws.path}${branch}. ${describeBase(ws.base)} ${report} Other tasks use this tree too: do not switch its branch.\n${WORKTREE_HYGIENE_BODY}\n</worktree-hygiene>`;
  }
  const submodules = ws.submodules ? ` ${ws.submodules}` : "";
  return `<worktree-hygiene>\nYou are already in the isolated git worktree created for this task, at ${ws.path}${branch}. It was set up for you automatically and stays the same across turns — do your work on it. ${describeBase(ws.base)}${submodules} ${report}\nDo NOT create another worktree: no EnterWorktree, no \`git worktree add\`. If a skill (e.g. using-git-worktrees) says to create one, its "already in a linked worktree" case applies — skip that step. You rarely need another branch; do not create one just to have a nicer name.\n${WORKTREE_HYGIENE_BODY}\n</worktree-hygiene>`;
}

// Where throwaway files go. The shared /tmp is the server's, not the task's:
// a log or virtualenv there is an environment change the auto-mode reviewer
// refuses (and should), and a predictable /tmp path can be another task's
// file. The scratch directory sits inside the workspace (tools/scratch.ts),
// is kept out of git, and goes away with the worktree. On the ai-sdk loop the
// Bash tool already points TMPDIR/TMP/TEMP/PIP_CACHE_DIR there; the sidecar's
// own Bash does not, so there the coder is told to name the path itself.
export function buildScratchRule(ws?: TaskWorkspace | null, engine: CoderEngine = "ai-sdk"): string {
  const where = ws ? `\`${scratchPathFor(ws.path)}/\`` : `\`${SCRATCH_DIR}/\` at the root of your workspace`;
  const env = engine === "ai-sdk"
    ? " Your Bash commands already run with TMPDIR, TMP, TEMP and PIP_CACHE_DIR pointing there, so `mktemp`, Python's tempfile and pip use it on their own; refer to it as `$TMPDIR` or by its full path."
    : " Create it with `mkdir -p` if it does not exist, and refer to it by its full path.";
  return `<scratch-space>\nPut every temporary file — command output you save to grep later, logs, downloads, throwaway scripts, a Python virtual environment for running tests — in the scratch directory ${where}, never in /tmp or anywhere else outside the workspace. It is yours alone, kept out of git, and removed with the worktree.${env} Never commit anything from it.\n</scratch-space>`;
}

// Always-on preamble: the using-skills skill content is injected into
// every session's system prompt. Loaded lazily and cached for the worker
// lifecycle (skills/sync.ts already resolves the same plugin base path).
let _skillsPreamble: string | null = null;
async function loadSkillsPreamble(): Promise<string> {
  if (_skillsPreamble !== null) return _skillsPreamble;
  try {
    const fnPath = Deno.env.get("TREX_FUNCTION_PATH") || new URL("../", import.meta.url).pathname;
    const pluginBase = fnPath.replace(/\/functions\/?$/, "").replace(/\/$/, "");
    const body = await Deno.readTextFile(`${pluginBase}/skills/using-skills/SKILL.md`);
    // Strip frontmatter so the body reads as a system-prompt section, not a skill file.
    const stripped = body.replace(/^---\n[\s\S]*?\n---\n+/, "");
    _skillsPreamble = stripped.trim();
  } catch (err) {
    console.warn("[coder_context] using-skills preamble not loaded:", err?.message || err);
    _skillsPreamble = "";
  }
  return _skillsPreamble;
}

export interface CoderContextInput {
  mode: string;
  aiRules?: string;
  skillContext?: string;
  remoteChannel?: boolean;
  hasComponentSelection?: boolean;
  settings: { max_steps?: number };
  // Enabled skills for this user, rendered as a listing immediately before
  // SKILL_USAGE_RULE -- which tells the model "The skills above are real and
  // invocable", a sentence that previously referred to nothing on either loop.
  // Sourced from devx.skills via loadSkillMetadata so both loops render the
  // identical block from one place.
  skills?: Array<{ name: string; description: string }>;
  // Whether THIS engine actually registers the mcp__ask__ask_question tool
  // that buildAskQuestionRule's <asking-questions> block instructs the model
  // to call. Today that tool exists only in the claude-code sidecar
  // (fn-claude-code/server.js) — the ai-sdk tool registry (tools/registry.ts)
  // doesn't have it. Telling a model to MUST use a tool it doesn't have, and
  // to NEVER ask in plain text instead, silently breaks its only real way to
  // ask a question. This is a per-engine tool-availability fact, not
  // something the ui/channel profile can infer, so it is threaded in
  // explicitly rather than derived. Defaults to false (safe: no engine is
  // assumed to have the tool unless it says so).
  askToolAvailable?: boolean;
  // Which loop runs the turn. The claude-code sidecar runs the Claude Agent
  // SDK's own tools (different names, Edit's `old_string`, Bash timeout in
  // ms), so the prompt's tool blocks must describe those, not the ai-sdk
  // registry's. Defaults to "ai-sdk".
  engine?: CoderEngine;
  // Where the coder runs this turn (see TaskWorkspace). Omitted = the caller
  // set up no task worktree it can describe; the plain hygiene rule applies.
  taskWorkspace?: TaskWorkspace | null;
}

export interface CoderContext {
  systemPrompt: string;
  maxSteps: number;
}

export async function buildCoderContext(input: CoderContextInput): Promise<CoderContext> {
  const profile = resolveCoderProfile({ remoteChannel: input.remoteChannel === true });

  let systemPrompt = constructSystemPrompt(input.mode, input.aiRules, input.skillContext, profile, input.engine ?? "ai-sdk");

  const skillsPreamble = await loadSkillsPreamble();
  if (skillsPreamble) {
    // Gate on BOTH: the profile allowing blocking questions at all (ui, not
    // channel — buildAskQuestionRule already enforces this), AND the calling
    // engine actually providing the tool the rule tells the model to call.
    const askQuestionRule = input.askToolAvailable ? buildAskQuestionRule(profile) : "";
    const skillsListing = (input.skills ?? []).length > 0
      ? `<available-skills>\n${(input.skills ?? []).map((s) => `- ${s.name}: ${s.description}`).join("\n")}\n</available-skills>\n\n`
      : "";
    systemPrompt =
      `<skills-protocol>\n${skillsPreamble}\n</skills-protocol>\n\n${skillsListing}${SKILL_USAGE_RULE}\n\n` +
      `${askQuestionRule ? askQuestionRule + "\n\n" : ""}${COMMIT_HYGIENE_RULE}\n\n${buildWorktreeRule(input.taskWorkspace)}\n\n` +
      `${buildScratchRule(input.taskWorkspace, input.engine ?? "ai-sdk")}\n\n${systemPrompt}`;
  }

  if (input.hasComponentSelection) systemPrompt += COMPONENT_SELECTION_LINE;

  // Channel turns run long, unattended, multi-step protocols (plan, implement,
  // verify) — never let a lower per-user setting starve one below the floor the
  // profile needs to finish a step.
  const maxSteps = Math.max(input.settings?.max_steps || DEFAULT_MAX_STEPS, profile.maxStepsFloor);

  return { systemPrompt, maxSteps };
}
