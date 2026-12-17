// deno test --no-check --allow-all plugins/devx/functions/tools/worktree.test.ts
//
// EnterWorktree/ExitWorktree address worktrees inside the workspace's own
// .worktrees/ directory — the only place the file tools can reach them.
import { assertEquals, assertThrows } from "jsr:@std/assert";
import { isLinkedWorktree, worktreeName, worktreePathFor } from "./worktree.ts";
import { safeJoin } from "./path_safety.ts";

const ws = "/tmp/devx-workspaces/u1/app1";

Deno.test("worktrees go under the workspace's .worktrees/, not /tmp/devx-worktrees", () => {
  assertEquals(worktreePathFor(ws, "fix-x"), `${ws}/.worktrees/fix-x`);
  assertEquals(worktreePathFor(`${ws}/`, "fix-x"), `${ws}/.worktrees/fix-x`);
});

Deno.test("a worktree EnterWorktree creates is editable through the file tools' path check", () => {
  const wt = worktreePathFor(ws, "fix-x");
  assertEquals(safeJoin(ws, `${wt}/src/a.ts`), `${wt}/src/a.ts`);
});

Deno.test("worktree names are one safe path segment and a valid branch name", () => {
  assertEquals(worktreeName("fix-x"), "fix-x");
  assertThrows(() => worktreeName("../escape"), Error);
  assertThrows(() => worktreeName("a/b"), Error);
  assertThrows(() => worktreeName("-b"), Error);
  assertThrows(() => worktreeName("a b"), Error);
  assertThrows(() => worktreePathFor(ws, ".."), Error);
});

Deno.test("isLinkedWorktree: a linked worktree's git dir differs from the common dir", () => {
  // Main tree: both relative and equal.
  assertEquals(isLinkedWorktree(".git\n.git\n", ws), false);
  // A subdirectory of the main tree: absolute vs relative, same directory.
  assertEquals(isLinkedWorktree(`${ws}/.git\n../.git\n`, `${ws}/sub`), false);
  // A linked worktree.
  assertEquals(isLinkedWorktree(`${ws}/.git/worktrees/s1\n${ws}/.git\n`, `${ws}/.worktrees/s1`), true);
  // Unreadable output never claims isolation.
  assertEquals(isLinkedWorktree("", ws), false);
});
