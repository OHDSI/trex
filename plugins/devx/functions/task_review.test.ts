import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert";
import {
  assessReviewCompletion,
  describeTargetForReview,
  hasNoChanges,
  resolveReviewTarget,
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
