// A channel (claw) task's own worktree on the eve loop: created on the task's
// first turn, reused after, shared with its subagents, and never a reason to
// fail the turn. The git and filesystem steps are injected — chat_worktree.ts
// has its own tests for how the worktree itself is built.
import { assertEquals } from "jsr:@std/assert";
import {
  ensureTaskWorkspace,
  isChannelProfile,
  resetTaskWorktreeCaches,
  rootSessionId,
  type TaskWorktreeDeps,
  taskWorkspacePath,
} from "./task_worktree.ts";
import { getAppWorkspacePath, getRunWorktreePath } from "../../functions/tools/workspace.ts";

const channel = { profile: "channel", appId: "app1" };

// agents.sessions as a parent map: id -> parent id (null = top level).
function sessionsSql(parents: Record<string, string | null>) {
  const calls: unknown[][] = [];
  const sql = (_q: string, params: unknown[] = []) => {
    calls.push(params);
    let id = String(params[0]);
    if (!(id in parents)) return Promise.resolve({ rows: [] });
    while (parents[id]) id = parents[id] as string;
    return Promise.resolve({ rows: [{ id }] });
  };
  return { sql, calls };
}

function fakeDeps(over: Partial<TaskWorktreeDeps> = {}) {
  const ensured: string[] = [];
  const deps: TaskWorktreeDeps = {
    ensure: (userId: string, appId: string, chatId: string) => {
      ensured.push(chatId);
      return Promise.resolve(getRunWorktreePath(userId, appId, chatId));
    },
    describe: (_repoRoot: string, path: string, isolated: boolean) =>
      Promise.resolve({ path, branch: isolated ? "claw/x" : "feature/old", isolated, base: null }),
    appWorkspace: (userId: string, appId: string) => Promise.resolve(getAppWorkspacePath(userId, appId)),
    isDirectory: () => Promise.resolve(true),
    ...over,
  };
  return { deps, ensured };
}

function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const warn = console.warn;
  console.warn = () => {};
  return fn().finally(() => { console.warn = warn; });
}

Deno.test("isChannelProfile: only the exact channel profile", () => {
  assertEquals(isChannelProfile({ profile: "channel" }), true);
  assertEquals(isChannelProfile({ profile: "ui" }), false);
  assertEquals(isChannelProfile({}), false);
  assertEquals(isChannelProfile(undefined), false);
});

Deno.test("a browser (non-channel) session gets no task worktree — behaviour unchanged", async () => {
  resetTaskWorktreeCaches();
  const { deps, ensured } = fakeDeps();
  const ws = await ensureTaskWorkspace({ sessionId: "s1", userId: "u1", appId: "app1", metadata: { appId: "app1" } }, undefined, deps);
  assertEquals(ws, undefined);
  assertEquals(ensured, []);
  assertEquals(await taskWorkspacePath({ sessionId: "s1", userId: "u1", appId: "app1", metadata: {} }, deps), undefined);
});

Deno.test("an app-less channel session has nothing to branch from", async () => {
  resetTaskWorktreeCaches();
  const { deps, ensured } = fakeDeps();
  assertEquals(await ensureTaskWorkspace({ sessionId: "s1", userId: "u1", metadata: channel }, undefined, deps), undefined);
  assertEquals(ensured, []);
});

Deno.test("a channel task runs in its own worktree, keyed on its session", async () => {
  resetTaskWorktreeCaches();
  const { sql } = sessionsSql({ s1: null });
  const { deps, ensured } = fakeDeps();
  const ws = await ensureTaskWorkspace({ sessionId: "s1", userId: "u1", appId: "app1", metadata: channel, sql }, undefined, deps);
  const expected = getRunWorktreePath("u1", "app1", "s1");
  assertEquals(ws?.path, expected);
  assertEquals(ws?.isolated, true);
  assertEquals(ensured, ["s1"]);
  // The tools and the consent scope resolve to the same tree.
  assertEquals(await taskWorkspacePath({ sessionId: "s1", userId: "u1", appId: "app1", metadata: channel, sql }, deps), expected);
});

Deno.test("one request sets the worktree up once, however many hooks ask", async () => {
  resetTaskWorktreeCaches();
  const { deps, ensured } = fakeDeps();
  const ctx = {};
  const info = { sessionId: "s1", userId: "u1", appId: "app1", metadata: channel };
  await ensureTaskWorkspace(info, ctx, deps);
  await ensureTaskWorkspace(info, ctx, deps);
  assertEquals(ensured, ["s1"]);
});

Deno.test("a subagent works in its root session's worktree and never creates its own", async () => {
  resetTaskWorktreeCaches();
  const { sql } = sessionsSql({ root: null, child: "root", grandchild: "child" });
  const { deps, ensured } = fakeDeps();
  const ws = await ensureTaskWorkspace(
    { sessionId: "grandchild", userId: "u1", appId: "app1", metadata: channel, sql },
    undefined,
    deps,
  );
  assertEquals(ws?.path, getRunWorktreePath("u1", "app1", "root"));
  assertEquals(ensured, []);
  assertEquals(
    await taskWorkspacePath({ sessionId: "child", userId: "u1", appId: "app1", metadata: channel, sql }, deps),
    getRunWorktreePath("u1", "app1", "root"),
  );
});

Deno.test("a subagent whose root has no worktree uses the derived workspace", async () => {
  resetTaskWorktreeCaches();
  const { sql } = sessionsSql({ root: null, child: "root" });
  const { deps } = fakeDeps({ isDirectory: () => Promise.resolve(false) });
  const ws = await ensureTaskWorkspace({ sessionId: "child", userId: "u1", appId: "app1", metadata: channel, sql }, undefined, deps);
  assertEquals(ws, undefined);
});

Deno.test("a worktree that cannot be set up falls back to the shared app tree, and says so", async () => {
  resetTaskWorktreeCaches();
  const { deps } = fakeDeps({ ensure: () => Promise.reject(new Error("quarantine failed")) });
  const ws = await quietly(() =>
    ensureTaskWorkspace({ sessionId: "s1", userId: "u1", appId: "app1", metadata: channel }, undefined, deps)
  );
  assertEquals(ws?.path, getAppWorkspacePath("u1", "app1"));
  assertEquals(ws?.isolated, false);
  // A leftover worktree directory must not be written to while the prompt
  // tells the coder it is in the app tree.
  assertEquals(await taskWorkspacePath({ sessionId: "s1", userId: "u1", appId: "app1", metadata: channel }, deps), undefined);
});

Deno.test("a non-git app keeps the derived workspace", async () => {
  resetTaskWorktreeCaches();
  const { deps } = fakeDeps({ ensure: () => Promise.resolve(null) });
  assertEquals(
    await ensureTaskWorkspace({ sessionId: "s1", userId: "u1", appId: "app1", metadata: channel }, undefined, deps),
    undefined,
  );
});

Deno.test("a cold worker (no setup ran here) takes the worktree only when its directory exists", async () => {
  resetTaskWorktreeCaches();
  const info = { sessionId: "s9", userId: "u1", appId: "app1", metadata: channel };
  assertEquals(await taskWorkspacePath(info, { isDirectory: () => Promise.resolve(false) }), undefined);
  assertEquals(await taskWorkspacePath(info, { isDirectory: () => Promise.resolve(true) }), getRunWorktreePath("u1", "app1", "s9"));
});

Deno.test("rootSessionId: cached once resolved; without a query fn the session is its own root", async () => {
  resetTaskWorktreeCaches();
  assertEquals(await rootSessionId("c1"), "c1");
  const { sql, calls } = sessionsSql({ p1: null, c1: "p1" });
  assertEquals(await rootSessionId("c1", sql), "p1");
  assertEquals(await rootSessionId("c1", sql), "p1");
  assertEquals(calls.length, 1);
  // Cached for path-only callers that hold no query fn.
  assertEquals(await rootSessionId("c1"), "p1");
});

Deno.test("rootSessionId: a failed lookup is not cached and degrades to the session itself", async () => {
  resetTaskWorktreeCaches();
  const failing = () => Promise.reject(new Error("connection reset"));
  assertEquals(await quietly(() => rootSessionId("c1", failing)), "c1");
  const { sql } = sessionsSql({ p1: null, c1: "p1" });
  assertEquals(await rootSessionId("c1", sql), "p1");
});
