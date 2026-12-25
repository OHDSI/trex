// What a devx check agent (code/security/... review) runs against, and whether
// its run actually finished.
//
// A claw task's coder works in its own per-task worktree (agent/lib/
// task_worktree.ts: `<app>/.worktrees/<root session id>`, branch
// `claw/<root session id>`). A review started for that task used to run in the
// SHARED app workspace instead, so its GitDiff was empty, it explored unrelated
// code until it hit its step cap, and its empty findings list was then reported
// as "no findings" — a clean result for a review that never saw the change.
//
// resolveReviewTarget points the review at the task's worktree (derived from
// the coder session id through the same generator the coder uses — never a
// client-supplied path) and computes the change it is meant to review.
// assessReviewCompletion tells "found nothing" apart from "did not finish".
import { getAppWorkspacePath, getRunWorktreePath } from "./tools/workspace.ts";
import { describeWorktreeBase } from "./chat_worktree.ts";
import { gitOps, normalizeUncommittedDiff } from "./git.ts";

type Sql = (query: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

/** The top-level session `$1` descends from. Shared with agent/lib/
 * task_worktree.ts's rootSessionId, which keys the task worktree on it. */
export const ROOT_SESSION_SQL = `WITH RECURSIVE chain AS (
         SELECT id, parent_session_id, 0 AS depth FROM agents.sessions WHERE id = $1
         UNION ALL
         SELECT s.id, s.parent_session_id, c.depth + 1
           FROM agents.sessions s JOIN chain c ON s.id = c.parent_session_id
          WHERE c.depth < 32
       )
       SELECT id FROM chain ORDER BY depth DESC LIMIT 1`;

/** The root of `sessionId`, or null when there is no such session. */
export async function lookupRootSessionId(sql: Sql, sessionId: string): Promise<string | null> {
  const r = await sql(ROOT_SESSION_SQL, [sessionId]);
  const root = (r.rows[0] as { id?: unknown } | undefined)?.id;
  return typeof root === "string" && root !== "" ? root : null;
}

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

export type ReviewTarget =
  | {
    kind: "shared";
    path: string;
    /** Set when a task was named but its worktree could not be used. */
    note?: string;
  }
  | {
    kind: "task";
    path: string;
    branch: string | null;
    /** `origin/<default>`, the app workspace's HEAD (no remote at all),
     * LAST_COMMIT_BASE (a remote exists but its base branch could not be
     * resolved: uncommitted changes plus the last commit), or "HEAD" (only
     * uncommitted changes are known). */
    baseRef: string;
    baseCommit: string | null;
    /** null = could not be computed (unknown, NOT "no changes"). */
    diff: string | null;
    untracked: string[];
    /** Why the change is narrower than the task's whole branch, when it is. */
    note?: string;
  }
  | { kind: "invalid"; error: string };

/** baseRef when the review covers the uncommitted changes plus the last commit. */
export const LAST_COMMIT_BASE = "last-commit";

export interface ReviewTargetDeps {
  isWorktree?: (path: string) => Promise<boolean>;
  describeBase?: typeof describeWorktreeBase;
  branchOf?: (path: string) => Promise<string | null>;
  diffFrom?: (path: string, base: string) => Promise<string>;
  uncommittedDiff?: (path: string) => Promise<string>;
  untracked?: (path: string) => Promise<string[]>;
  /** The app workspace's HEAD commit (no-remote base fallback). */
  appHead?: (appRoot: string) => Promise<string | null>;
  mergeBase?: (path: string, a: string, b: string) => Promise<string | null>;
  worktreeHead?: (path: string) => Promise<string | null>;
  /** Is an `origin` remote configured for the app repo? */
  hasRemote?: (appRoot: string) => Promise<boolean>;
  /** The worktree HEAD's first parent. */
  parentOf?: (path: string) => Promise<string | null>;
  /** Is the worktree's HEAD a merge commit? */
  isMerge?: (path: string) => Promise<boolean>;
}

// HEAD^2 resolves only on a merge commit.
const headIsMerge = (p: string) => gitOps.revParse(p, "HEAD^2").then((c) => c !== null);

const MERGE_NOTE = "the last commit is a merge, so its diff against its first parent includes everything the merge " +
  "brought in, not only the task's own edits";

/**
 * With no remote default branch, describeWorktreeBase can only name the
 * worktree's own HEAD — and diffing from that shows uncommitted edits alone,
 * so a coder that committed its work left the review an empty change. The
 * task branch was cut from the app workspace's HEAD (resolveStartPoint's
 * fallback), so the merge-base with it is where the task's work starts.
 * Null when it cannot be computed or is the worktree's HEAD itself.
 */
async function localTaskBase(appRoot: string, path: string, deps: ReviewTargetDeps): Promise<string | null> {
  try {
    const appHead = await (deps.appHead ?? ((r) => gitOps.revParse(r, "HEAD")))(appRoot);
    if (!appHead) return null;
    const mb = await (deps.mergeBase ?? ((p, a, b) => gitOps.mergeBase(p, a, b)))(path, "HEAD", appHead);
    if (!mb) return null;
    const head = await (deps.worktreeHead ?? ((p) => gitOps.revParse(p, "HEAD")))(path);
    return head && (head.startsWith(mb) || mb.startsWith(head)) ? null : mb;
  } catch {
    return null;
  }
}

// A linked worktree has a `.git` FILE pointing at the main repo's gitdir; the
// app root (or a stray directory) does not.
async function isLinkedWorktree(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(`${path}/.git`)).isFile;
  } catch {
    return false;
  }
}

export async function resolveReviewTarget(
  args: { userId: string; appId: string; codeSessionId?: unknown; sql: Sql },
  deps: ReviewTargetDeps = {},
): Promise<ReviewTarget> {
  const { userId, appId, codeSessionId, sql } = args;
  const appRoot = getAppWorkspacePath(userId, appId);
  if (codeSessionId === undefined || codeSessionId === null || codeSessionId === "") {
    return { kind: "shared", path: appRoot };
  }
  if (typeof codeSessionId !== "string" || !SESSION_ID.test(codeSessionId)) {
    return { kind: "invalid", error: "codeSessionId must be a session id" };
  }

  let root: string | null;
  try {
    root = await lookupRootSessionId(sql, codeSessionId);
  } catch (e) {
    console.warn(`[devx] review: could not resolve coder session ${codeSessionId}:`, e instanceof Error ? e.message : e);
    root = null;
  }
  if (!root) {
    return { kind: "shared", path: appRoot, note: `coder session ${codeSessionId} was not found` };
  }

  // Derived, never accepted from the caller: the same path task_worktree.ts
  // gives the coder, always under THIS user's app directory. The prefix check
  // is a backstop for the generator, not the primary guard.
  const path = getRunWorktreePath(userId, appId, root);
  if (!path.startsWith(`${appRoot}/.worktrees/`)) {
    return { kind: "invalid", error: "derived task worktree is outside the app workspace" };
  }
  if (!(await (deps.isWorktree ?? isLinkedWorktree)(path))) {
    return { kind: "shared", path: appRoot, note: "the task has no worktree yet" };
  }

  const base = await (deps.describeBase ?? describeWorktreeBase)(appRoot, path).catch(() => null);
  const branch = await (deps.branchOf ??
    ((p: string) => gitOps.revParse(p, "--abbrev-ref HEAD").then((b) => (b && b !== "HEAD" ? b : null))))(path)
    .catch(() => null);
  let baseRef = base?.ref ?? "HEAD";
  let baseCommit = base?.commit ?? null;
  let note: string | undefined;
  if (baseRef === "HEAD") {
    const remote = await (deps.hasRemote ?? ((r) => gitOps.hasRemote(r, "origin")))(appRoot).catch(() => false);
    if (!remote) {
      // No remote at all: the task branch was cut from the app workspace's HEAD.
      const local = await localTaskBase(appRoot, path, deps);
      if (local) {
        baseRef = "the app workspace's HEAD (merge-base)";
        baseCommit = local;
      }
    } else {
      // A remote exists but its base branch did not resolve. The app
      // workspace may have a teammate's branch checked out, so its HEAD is no
      // base; review what is certainly the task's: uncommitted + last commit.
      const parent = await (deps.parentOf ?? ((p) => gitOps.revParse(p, "HEAD^1")))(path).catch(() => null);
      if (parent && COMMIT.test(parent)) {
        baseRef = LAST_COMMIT_BASE;
        baseCommit = parent;
        const merge = await (deps.isMerge ?? headIsMerge)(path).catch(() => false);
        note = "the remote's base branch could not be resolved, so this covers the uncommitted changes plus the " +
          `last commit only${merge ? `; ${MERGE_NOTE}` : ""}`;
      } else {
        note = "the remote's base branch could not be resolved, so only the uncommitted changes are shown";
      }
    }
  }
  let diff: string | null = null;
  try {
    diff = baseRef !== "HEAD" && baseCommit
      ? await (deps.diffFrom ?? ((p, b) => gitOps.diffFrom(p, b)))(path, baseCommit)
      : normalizeUncommittedDiff(await (deps.uncommittedDiff ?? ((p) => gitOps.diff(p)))(path));
  } catch (e) {
    console.warn(`[devx] review: could not diff task worktree ${path}:`, e instanceof Error ? e.message : e);
  }
  const untracked = await (deps.untracked ?? ((p) => gitOps.untrackedFiles(p)))(path).catch(() => []);
  return { kind: "task", path, branch, baseRef, baseCommit, diff, untracked, ...(note ? { note } : {}) };
}

/** True only when the change is KNOWN to be empty — an uncomputable diff is
 * not evidence of no changes. */
export function hasNoChanges(target: ReviewTarget): boolean {
  return target.kind === "task" && target.diff !== null && target.diff.trim() === "" && target.untracked.length === 0;
}

const MAX_DIFF_CHARS = 20_000;

/** The part of the review's user message that names the change under review. */
export function describeTargetForReview(target: ReviewTarget): string {
  if (target.kind !== "task") return "";
  const base = target.baseRef === "HEAD"
    ? "its last commit (no base branch is known, so only uncommitted changes are shown)"
    : target.baseRef === LAST_COMMIT_BASE
    ? `the parent of its last commit (${target.baseCommit}): the uncommitted changes plus the last commit`
    : `${target.baseRef} at ${target.baseCommit}`;
  let out = `\n\n## The change under review\n\nYou are working in the task's own worktree` +
    `${target.branch ? ` (branch \`${target.branch}\`)` : ""}. Review THIS change, relative to ${base}. ` +
    `GitDiff shows only uncommitted edits, so the full change is given here. Explore other code only as ` +
    `far as needed to judge the change.`;
  if (target.note) out += ` Note: ${target.note}.`;
  if (target.diff === null) {
    out += `\n\nThe diff could not be computed; use GitDiff, GitLog and GitStatus to find the change.`;
  } else if (target.diff.trim() !== "") {
    out += `\n\n\`\`\`diff\n${clipDiff(target.diff)}\n\`\`\``;
  }
  if (target.untracked.length > 0) {
    out += `\n\nNew, not yet committed files (not in the diff above — Read them):\n` +
      target.untracked.slice(0, 200).map((f) => `- ${f}`).join("\n");
  }
  return out;
}

// ── The shared app workspace ─────────────────────────────────────────

/**
 * What a review of the SHARED app workspace (the devx UI's review button, or
 * a task with no worktree) reviews. It used to be told to review "this
 * codebase", which made every pre-existing issue fair game; like Codex's
 * targets it now reviews a change: the uncommitted changes when there are
 * any, else the last commit. Null when neither can be computed (a lone root
 * commit, git failing) — the caller then falls back to a codebase review.
 */
export type SharedChange =
  | { kind: "uncommitted"; diff: string; untracked: string[] }
  | { kind: "last-commit"; diff: string; untracked: string[]; commit: string; merge?: boolean };

export interface SharedChangeDeps {
  uncommittedDiff?: (path: string) => Promise<string>;
  untracked?: (path: string) => Promise<string[]>;
  parentOf?: (path: string) => Promise<string | null>;
  headOf?: (path: string) => Promise<string | null>;
  diffRange?: (path: string, from: string, to: string) => Promise<string>;
  isMerge?: (path: string) => Promise<boolean>;
}

const COMMIT = /^[0-9a-f]{4,64}$/;

export async function resolveSharedChange(path: string, deps: SharedChangeDeps = {}): Promise<SharedChange | null> {
  const diff = await (deps.uncommittedDiff ?? ((p) => gitOps.diff(p)))(path)
    .then(normalizeUncommittedDiff)
    .catch(() => null);
  const untracked = await (deps.untracked ?? ((p) => gitOps.untrackedFiles(p)))(path).catch(() => [] as string[]);
  if ((diff !== null && diff.trim() !== "") || untracked.length > 0) {
    return { kind: "uncommitted", diff: diff ?? "", untracked };
  }
  try {
    // HEAD^1: the first parent, so a merge commit shows what it merged in.
    const parent = await (deps.parentOf ?? ((p) => gitOps.revParse(p, "HEAD^1")))(path);
    const head = await (deps.headOf ?? ((p) => gitOps.revParse(p, "HEAD")))(path);
    if (!parent || !head || !COMMIT.test(parent) || !COMMIT.test(head)) return null;
    const last = await (deps.diffRange ?? ((p, from, to) => gitOps.diffRange(p, from, to)))(path, parent, head);
    if (last.trim() === "") return null;
    const merge = await (deps.isMerge ?? headIsMerge)(path).catch(() => false);
    return { kind: "last-commit", diff: last, untracked: [], commit: head, ...(merge ? { merge: true } : {}) };
  } catch {
    return null;
  }
}

function clipDiff(diff: string): string {
  return diff.length > MAX_DIFF_CHARS
    ? `${diff.slice(0, MAX_DIFF_CHARS)}\n... (diff truncated; Read the changed files for the rest)`
    : diff;
}

/** The part of a shared-workspace review's user message naming the change. */
export function describeSharedChangeForReview(change: SharedChange | null): string {
  if (!change) return "";
  const what = change.kind === "uncommitted"
    ? "the workspace's uncommitted changes"
    : `the workspace's last commit (${change.commit.slice(0, 12)}) — there are no uncommitted changes`;
  let out = `\n\n## The change under review\n\nReview ${what}. Explore other code only as far as needed to ` +
    `judge the change; do not report issues in code it did not touch.`;
  if (change.kind === "last-commit" && change.merge) out += ` Note: ${MERGE_NOTE}.`;
  if (change.diff.trim() !== "") out += `\n\n\`\`\`diff\n${clipDiff(change.diff)}\n\`\`\``;
  if (change.untracked.length > 0) {
    out += `\n\nNew, not yet committed files (not in the diff above — Read them):\n` +
      change.untracked.slice(0, 200).map((f) => `- ${f}`).join("\n");
  }
  return out;
}

// ── Completion ───────────────────────────────────────────────────────

/** The line a review ends its reply with once it has actually finished. */
export const REVIEW_COMPLETE_MARKER = "<review-complete/>";

export const REVIEW_COMPLETION_INSTRUCTION =
  `\n\n---\n\nWhen your review is finished, end your reply with the line ${REVIEW_COMPLETE_MARKER} — ` +
  `also when you found nothing to report. Do not write it if you could not finish the review.`;

// core/server/agents/service/runner.ts's fallback replies for a turn that
// produced no closing text (e.g. it hit the step cap mid tool loop).
const NO_REPLY_FALLBACKS = ["ended without a reply", "finished without producing a reply"];

export type ReviewCompletion = { complete: true } | { complete: false; reason: string };

/**
 * Did the review agent finish? Zero findings counts as a clean review only
 * when the agent said it finished; anything else (no reply, a cut-off reply,
 * no structured result) is incomplete, never "0 findings".
 */
export function assessReviewCompletion(
  result: { content?: string | null; finishReason?: string | null },
  findingsCount: number,
): ReviewCompletion {
  const content = result.content ?? "";
  // Real findings are reported even from a run that did not finish cleanly.
  if (findingsCount > 0) return { complete: true };
  if (NO_REPLY_FALLBACKS.some((t) => content.includes(t))) {
    return { complete: false, reason: "the review agent ended without a reply (it likely ran out of steps)" };
  }
  if (result.finishReason === "length") {
    return { complete: false, reason: "the review agent's reply was cut off at the output limit" };
  }
  if (content.includes(REVIEW_COMPLETE_MARKER)) return { complete: true };
  if (content.trim() === "") return { complete: false, reason: "the review agent produced no reply" };
  return { complete: false, reason: "the review agent did not report a finished review" };
}

// ── Previous findings ────────────────────────────────────────────────

/**
 * Which tree a review ran against, stored on each finding (`reviewTarget`) so
 * the next review is only reminded of findings from the same target: the
 * shared app workspace, or one task's worktree (named by its root session id,
 * never by a filesystem path).
 */
export function reviewTargetKey(target: ReviewTarget): string {
  if (target.kind === "task") return `task:${target.path.split("/").filter(Boolean).pop() ?? ""}`;
  return "shared";
}

interface PreviousFinding {
  title?: unknown;
  level?: unknown;
  description?: unknown;
  inDiff?: unknown;
  reviewTarget?: unknown;
}

/**
 * The "a previous review found these" section of a review's user message, or
 * "" when nothing relevant is left. Only findings of the same target are
 * listed (rows from before targets were stored count as the shared
 * workspace's). A change-scoped review (code review of a diff) also drops
 * findings that were outside the change, and is asked to re-report a previous
 * finding only when it still meets the change-scope rule — never "MUST".
 */
export function previousFindingsContext(
  findings: PreviousFinding[] | null | undefined,
  createdAt: unknown,
  opts: { targetKey: string; changeScoped: boolean },
): string {
  if (!Array.isArray(findings)) return "";
  const relevant = findings.filter((f) => {
    if (!f || typeof f.title !== "string") return false;
    const sameTarget = typeof f.reviewTarget === "string"
      ? f.reviewTarget === opts.targetKey
      : !opts.changeScoped && opts.targetKey === "shared";
    if (!sameTarget) return false;
    return !(opts.changeScoped && f.inDiff === false);
  });
  if (relevant.length === 0) return "";
  const list = relevant.map((f) =>
    `- [${String(f.level ?? "")}] ${f.title}: ${String(f.description ?? "").substring(0, 200)}`
  ).join("\n");
  const ask = opts.changeScoped
    ? "For each previous finding, check whether it is still present. Re-report it only if it is still present AND " +
      "still meets the review's criteria for THIS change (introduced by it, located in it); otherwise leave it out. " +
      "Do not drop a finding that still qualifies just to make room for new ones. New findings should also be reported."
    : "For each previous finding, check if it is still present. If it is still present, include it again in your " +
      "findings. If it has been fixed, do NOT include it. Do NOT drop previous findings just because you want to " +
      "report new ones — if the issue still exists, it MUST appear in your output. New findings should also be reported.";
  return `\n\n---\n\nIMPORTANT: A previous review found these issues (from ${String(createdAt)}):\n\n${list}\n\n${ask}`;
}
