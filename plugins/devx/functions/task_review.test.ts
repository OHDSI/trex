import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert";
import {
  assessReviewCompletion,
  describeTargetForReview,
  hasNoChanges,
  previousFindingsContext,
  reviewTargetKey,
  describeSharedChangeForReview,
  resolveReviewTarget,
  resolveSharedChange,
  REVIEW_COMPLETE_MARKER,
  ROOT_SESSION_SQL,
} from "./task_review.ts";
import { getAppWorkspacePath, getRunWorktreePath } from "./tools/workspace.ts";
import { acceptDeclaredWorkspace } from "../agent/lib/session_scope.ts";

const USER = "user-1";
const APP = "app-1";

// agents.sessions stub: `parents` maps a session id to its parent (null = root).
function sessionsSql(parents: Record<string, string | null>) {
  const queries: string[] = [];
  const sql = (q: string, params?: unknown[]) => {
    queries.push(q);
    let id = String(params?.[0]);
    if (!(id in parents)) return Promise.resolve({ rows: [] });
    while (parents[id]) id = parents[id]!;
    return Promise.resolve({ rows: [{ id }] });
  };
  return { sql, queries };
}

const gitDeps = (over: Record<string, unknown> = {}) => ({
  isWorktree: () => Promise.resolve(true),
  hasRemote: () => Promise.resolve(false),
  describeBase: () => Promise.resolve({ ref: "origin/develop", commit: "abc1234", date: "2026-12-20T00:00:00Z", behind: 0 }),
  branchOf: () => Promise.resolve("claw/sess-root"),
  diffFrom: () => Promise.resolve("diff --git a/x.ts b/x.ts\n+changed"),
  uncommittedDiff: () => Promise.resolve(""),
  untracked: () => Promise.resolve([] as string[]),
  ...over,
});

Deno.test("a task review targets the coder's own worktree — the path task_worktree.ts gives it", async () => {
  const { sql, queries } = sessionsSql({ "sess-root": null });
  const diffed: Array<[string, string]> = [];
  const t = await resolveReviewTarget(
    { userId: USER, appId: APP, codeSessionId: "sess-root", sql },
    gitDeps({ diffFrom: (p: string, b: string) => (diffed.push([p, b]), Promise.resolve("+x")) }),
  );
  assertEquals(t.kind, "task");
  if (t.kind !== "task") return;
  assertEquals(t.path, getRunWorktreePath(USER, APP, "sess-root"));
  assertEquals(t.branch, "claw/sess-root");
  // The diff covers the branch's commits, not just uncommitted edits.
  assertEquals(diffed, [[t.path, "abc1234"]]);
  assertEquals(queries, [ROOT_SESSION_SQL]);
  // The agent accepts it as a declared workspace, so the review's tools run there.
  assertEquals(acceptDeclaredWorkspace(t.path, USER), t.path);
});

Deno.test("a subagent's session id resolves to its root's worktree", async () => {
  const { sql } = sessionsSql({ "sess-root": null, "sess-child": "sess-root" });
  const t = await resolveReviewTarget({ userId: USER, appId: APP, codeSessionId: "sess-child", sql }, gitDeps());
  assertEquals(t.kind === "task" && t.path, getRunWorktreePath(USER, APP, "sess-root"));
});

Deno.test("no task named: the shared app workspace, as before, with no note", async () => {
  const { sql, queries } = sessionsSql({});
  const t = await resolveReviewTarget({ userId: USER, appId: APP, sql }, gitDeps());
  assertEquals(t, { kind: "shared", path: getAppWorkspacePath(USER, APP) });
  assertEquals(queries, []);
});

Deno.test("a task with no worktree yet falls back to the shared workspace and says why", async () => {
  const { sql } = sessionsSql({ "sess-root": null });
  const t = await resolveReviewTarget(
    { userId: USER, appId: APP, codeSessionId: "sess-root", sql },
    gitDeps({ isWorktree: () => Promise.resolve(false) }),
  );
  assertEquals(t, { kind: "shared", path: getAppWorkspacePath(USER, APP), note: "the task has no worktree yet" });
});

Deno.test("an unknown coder session falls back to the shared workspace and says so", async () => {
  const { sql } = sessionsSql({});
  const t = await resolveReviewTarget({ userId: USER, appId: APP, codeSessionId: "nope", sql }, gitDeps());
  assertEquals(t.kind, "shared");
  assertStringIncludes((t as { note?: string }).note ?? "", "not found");
});

Deno.test("a session id shaped like a path is refused, never turned into a workspace", async () => {
  const { sql, queries } = sessionsSql({});
  for (const bad of ["../other-user", "a/b", 42, "x".repeat(200)]) {
    const t = await resolveReviewTarget({ userId: USER, appId: APP, codeSessionId: bad, sql }, gitDeps());
    assertEquals(t.kind, "invalid");
  }
  assertEquals(queries, []);
});

Deno.test("an empty task branch is 'no changes'; an uncomputable diff is not", async () => {
  const { sql } = sessionsSql({ "sess-root": null });
  const args = { userId: USER, appId: APP, codeSessionId: "sess-root", sql };
  const empty = await resolveReviewTarget(args, gitDeps({ diffFrom: () => Promise.resolve("") }));
  assert(hasNoChanges(empty));
  const newFile = await resolveReviewTarget(
    args,
    gitDeps({ diffFrom: () => Promise.resolve(""), untracked: () => Promise.resolve(["src/new.ts"]) }),
  );
  assert(!hasNoChanges(newFile));
  const failed = await resolveReviewTarget(args, gitDeps({ diffFrom: () => Promise.reject(new Error("git broke")) }));
  assert(!hasNoChanges(failed));
});

Deno.test("the review message carries the task's change and its base", async () => {
  const { sql } = sessionsSql({ "sess-root": null });
  const t = await resolveReviewTarget(
    { userId: USER, appId: APP, codeSessionId: "sess-root", sql },
    gitDeps({ untracked: () => Promise.resolve(["src/new.ts"]) }),
  );
  const msg = describeTargetForReview(t);
  assertStringIncludes(msg, "claw/sess-root");
  assertStringIncludes(msg, "origin/develop at abc1234");
  assertStringIncludes(msg, "+changed");
  assertStringIncludes(msg, "- src/new.ts");
  assertEquals(describeTargetForReview({ kind: "shared", path: "/x" }), "");
});

Deno.test("with no remote base, a task review diffs from the merge-base with the app workspace's HEAD, not just uncommitted edits", async () => {
  const { sql } = sessionsSql({ "sess-root": null });
  const diffed: Array<[string, string]> = [];
  const t = await resolveReviewTarget(
    { userId: USER, appId: APP, codeSessionId: "sess-root", sql },
    gitDeps({
      describeBase: () => Promise.resolve({ ref: "HEAD", commit: "fff0000", date: "2026-12-20T00:00:00Z", behind: null }),
      appHead: (root: string) => Promise.resolve(root === getAppWorkspacePath(USER, APP) ? "aaa1111" : null),
      mergeBase: (_p: string, a: string, b: string) => Promise.resolve(a === "HEAD" && b === "aaa1111" ? "bbb2222" : null),
      worktreeHead: () => Promise.resolve("fff0000"),
      diffFrom: (p: string, b: string) => (diffed.push([p, b]), Promise.resolve("+committed work")),
      uncommittedDiff: () => Promise.reject(new Error("must not be used")),
    }),
  );
  assertEquals(t.kind === "task" && t.diff, "+committed work");
  assertEquals(diffed, [[getRunWorktreePath(USER, APP, "sess-root"), "bbb2222"]]);
  assertEquals(t.kind === "task" && t.baseCommit, "bbb2222");
  assertStringIncludes(describeTargetForReview(t), "bbb2222");
});

Deno.test("with no remote base and no usable merge-base, a task review falls back to uncommitted edits", async () => {
  const { sql } = sessionsSql({ "sess-root": null });
  const t = await resolveReviewTarget(
    { userId: USER, appId: APP, codeSessionId: "sess-root", sql },
    gitDeps({
      describeBase: () => Promise.resolve({ ref: "HEAD", commit: "fff0000", date: "2026-12-20T00:00:00Z", behind: null }),
      appHead: () => Promise.resolve("aaa1111"),
      // the worktree is at the app's HEAD: the merge-base is its own HEAD
      mergeBase: () => Promise.resolve("fff0000"),
      worktreeHead: () => Promise.resolve("fff0000"),
      uncommittedDiff: () => Promise.resolve("+uncommitted"),
    }),
  );
  assertEquals(t.kind === "task" && t.diff, "+uncommitted");
  assertEquals(t.kind === "task" && t.baseRef, "HEAD");
});

// The shared app workspace (the devx UI's review button, or a task with no
// worktree) used to be reviewed as "this codebase", so every pre-existing
// issue was fair game. It now reviews a change, as Codex does.
Deno.test("the shared workspace reviews its uncommitted changes when there are any", async () => {
  const c = await resolveSharedChange("/ws", {
    uncommittedDiff: () => Promise.resolve("+wip"),
    untracked: () => Promise.resolve(["n.ts"]),
    parentOf: () => Promise.reject(new Error("must not be used")),
  });
  assertEquals(c, { kind: "uncommitted", diff: "+wip", untracked: ["n.ts"] });
  const msg = describeSharedChangeForReview(c);
  assertStringIncludes(msg, "uncommitted changes");
  assertStringIncludes(msg, "+wip");
  assertStringIncludes(msg, "- n.ts");
});

Deno.test("a clean shared workspace reviews its last commit", async () => {
  const diffed: string[] = [];
  const c = await resolveSharedChange("/ws", {
    uncommittedDiff: () => Promise.resolve(""),
    untracked: () => Promise.resolve([]),
    parentOf: () => Promise.resolve("ccc3333"),
    headOf: () => Promise.resolve("ddd4444"),
    diffRange: (_p: string, from: string, to: string) => (diffed.push(`${from}..${to}`), Promise.resolve("+last")),
  });
  assertEquals(c, { kind: "last-commit", diff: "+last", untracked: [], commit: "ddd4444" });
  assertEquals(diffed, ["ccc3333..ddd4444"]);
  assertStringIncludes(describeSharedChangeForReview(c), "last commit (ddd4444)");
});

Deno.test("a shared workspace with no change to point at falls back to a whole-codebase review (null)", async () => {
  const c = await resolveSharedChange("/ws", {
    uncommittedDiff: () => Promise.resolve(""),
    untracked: () => Promise.resolve([]),
    parentOf: () => Promise.resolve(null), // a single root commit, or git failed
    headOf: () => Promise.resolve("ddd4444"),
  });
  assertEquals(c, null);
  assertEquals(describeSharedChangeForReview(null), "");
});

Deno.test("a review that ran out of steps is incomplete, not zero findings", () => {
  const c = assessReviewCompletion(
    { content: 'That step ended without a reply. Say "retry" and I\'ll run it again.', finishReason: "stop" },
    0,
  );
  assertEquals(c.complete, false);
});

Deno.test("zero findings count as clean only when the review says it finished", () => {
  assertEquals(assessReviewCompletion({ content: `Nothing to report.\n${REVIEW_COMPLETE_MARKER}` }, 0), { complete: true });
  assertEquals(assessReviewCompletion({ content: "I looked at a few files." }, 0).complete, false);
  assertEquals(assessReviewCompletion({ content: "" }, 0).complete, false);
  assertEquals(assessReviewCompletion({ content: `x ${REVIEW_COMPLETE_MARKER}`, finishReason: "length" }, 0).complete, false);
  // Real findings are always reported.
  assertEquals(assessReviewCompletion({ content: "<code-review-finding ...>" }, 2), { complete: true });
});

// devx-ext's trex_devx_git_diff returns the literal "No changes" for a clean
// tree (and when git fails), never "".
Deno.test("a clean shared workspace ('No changes' from devx-ext) reviews its last commit, not an empty uncommitted change", async () => {
  const c = await resolveSharedChange("/ws", {
    uncommittedDiff: () => Promise.resolve("No changes"),
    untracked: () => Promise.resolve([]),
    parentOf: () => Promise.resolve("ccc3333"),
    headOf: () => Promise.resolve("ddd4444"),
    diffRange: () => Promise.resolve("+last"),
  });
  assertEquals(c?.kind, "last-commit");
  assertEquals(c?.diff, "+last");
});

Deno.test("untracked files beside a 'No changes' diff are an uncommitted change with an empty diff", async () => {
  const c = await resolveSharedChange("/ws", {
    uncommittedDiff: () => Promise.resolve("No changes\n"),
    untracked: () => Promise.resolve(["n.ts"]),
  });
  assertEquals(c, { kind: "uncommitted", diff: "", untracked: ["n.ts"] });
  assert(!describeSharedChangeForReview(c).includes("No changes"));
});

Deno.test("a task worktree with no base and 'No changes' from devx-ext is known to have no changes", async () => {
  const { sql } = sessionsSql({ "sess-root": null });
  const t = await resolveReviewTarget(
    { userId: USER, appId: APP, codeSessionId: "sess-root", sql },
    gitDeps({
      describeBase: () => Promise.resolve(null),
      appHead: () => Promise.resolve(null),
      uncommittedDiff: () => Promise.resolve("No changes"),
    }),
  );
  assertEquals(t.kind === "task" && t.diff, "");
  assert(hasNoChanges(t));
});

// A teammate's branch may be checked out in the app workspace: its HEAD is a
// base only when there is no remote at all.
Deno.test("with a remote whose base branch cannot be resolved, a task review covers uncommitted + last commit and says why — never the app workspace's HEAD", async () => {
  const { sql } = sessionsSql({ "sess-root": null });
  const diffed: Array<[string, string]> = [];
  const t = await resolveReviewTarget(
    { userId: USER, appId: APP, codeSessionId: "sess-root", sql },
    gitDeps({
      describeBase: () => Promise.resolve({ ref: "HEAD", commit: "fff0000", date: "2026-12-20T00:00:00Z", behind: null }),
      hasRemote: () => Promise.resolve(true),
      appHead: () => Promise.reject(new Error("must not be used")),
      mergeBase: () => Promise.reject(new Error("must not be used")),
      parentOf: () => Promise.resolve("eee5555"),
      isMerge: () => Promise.resolve(false),
      diffFrom: (p: string, b: string) => (diffed.push([p, b]), Promise.resolve("+last and wip")),
    }),
  );
  assertEquals(diffed, [[getRunWorktreePath(USER, APP, "sess-root"), "eee5555"]]);
  assertEquals(t.kind === "task" && t.diff, "+last and wip");
  const msg = describeTargetForReview(t);
  assertStringIncludes(msg, "could not be resolved");
  assertStringIncludes(msg, "last commit");
  assert(!msg.includes("merge"));
});

Deno.test("last-commit mode on a merge commit diffs against the first parent and says it is a merge", async () => {
  const { sql } = sessionsSql({ "sess-root": null });
  const t = await resolveReviewTarget(
    { userId: USER, appId: APP, codeSessionId: "sess-root", sql },
    gitDeps({
      describeBase: () => Promise.resolve({ ref: "HEAD", commit: "fff0000", date: "2026-12-20T00:00:00Z", behind: null }),
      hasRemote: () => Promise.resolve(true),
      parentOf: () => Promise.resolve("eee5555"),
      isMerge: () => Promise.resolve(true),
      diffFrom: () => Promise.resolve("+merged"),
    }),
  );
  assertStringIncludes(describeTargetForReview(t), "is a merge");
});

Deno.test("with no remote at all, the merge-base with the app workspace's HEAD is still used", async () => {
  const { sql } = sessionsSql({ "sess-root": null });
  const t = await resolveReviewTarget(
    { userId: USER, appId: APP, codeSessionId: "sess-root", sql },
    gitDeps({
      describeBase: () => Promise.resolve({ ref: "HEAD", commit: "fff0000", date: "2026-12-20T00:00:00Z", behind: null }),
      hasRemote: () => Promise.resolve(false),
      appHead: () => Promise.resolve("aaa1111"),
      mergeBase: () => Promise.resolve("bbb2222"),
      worktreeHead: () => Promise.resolve("fff0000"),
      diffFrom: () => Promise.resolve("+committed work"),
    }),
  );
  assertEquals(t.kind === "task" && t.baseCommit, "bbb2222");
});

Deno.test("a clean shared workspace whose last commit is a merge says so", async () => {
  const c = await resolveSharedChange("/ws", {
    uncommittedDiff: () => Promise.resolve("No changes"),
    untracked: () => Promise.resolve([]),
    parentOf: () => Promise.resolve("ccc3333"),
    headOf: () => Promise.resolve("ddd4444"),
    isMerge: () => Promise.resolve(true),
    diffRange: () => Promise.resolve("+merged"),
  });
  assertStringIncludes(describeSharedChangeForReview(c), "is a merge");
});

// ── Previous findings fed back into the next review ─────────────────────

Deno.test("a change-scoped review is reminded only of previous findings in this target's change, without MUST", () => {
  const prev = [
    { title: "kept", level: "high", description: "d", reviewTarget: "task:s1", inDiff: true },
    { title: "outside", level: "high", description: "d", reviewTarget: "task:s1", inDiff: false },
    { title: "other task", level: "high", description: "d", reviewTarget: "task:s2" },
    { title: "legacy", level: "high", description: "d" },
  ];
  const ctx = previousFindingsContext(prev, "2026-12-20", { targetKey: "task:s1", changeScoped: true });
  assertStringIncludes(ctx, "kept");
  for (const t of ["outside", "other task", "legacy"]) assert(!ctx.includes(t), t);
  assert(!ctx.includes("MUST"));
  assertEquals(
    previousFindingsContext(prev.slice(1), "2026-12-20", { targetKey: "task:s1", changeScoped: true }),
    "",
  );
});

Deno.test("a codebase review keeps the previous findings of its own target, legacy rows included", () => {
  const prev = [
    { title: "legacy", level: "high", description: "d" },
    { title: "task one", level: "high", description: "d", reviewTarget: "task:s1" },
  ];
  const ctx = previousFindingsContext(prev, "2026-12-20", { targetKey: "shared", changeScoped: false });
  assertStringIncludes(ctx, "legacy");
  assert(!ctx.includes("task one"));
});

Deno.test("review target keys name the task, not a filesystem path", () => {
  assertEquals(reviewTargetKey({ kind: "shared", path: "/x/app" }), "shared");
  assertEquals(
    reviewTargetKey({ kind: "task", path: "/x/app/.worktrees/sess-1", branch: null, baseRef: "HEAD", baseCommit: null, diff: "", untracked: [] }),
    "task:sess-1",
  );
});
