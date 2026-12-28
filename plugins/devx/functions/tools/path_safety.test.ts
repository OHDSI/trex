// deno test --no-check --allow-all plugins/devx/functions/tools/path_safety.test.ts
//
// Coverage for safeJoin: traversal/absolute-path rejection plus the .git
// segment guard (a model-authored write into .git is code execution, not
// data — see the comment on safeJoin).
import { assertEquals, assertThrows } from "jsr:@std/assert";
import { safeJoin } from "./path_safety.ts";

const base = "/workspace/repo";

Deno.test("safeJoin refuses writes into .git at any depth", () => {
  assertThrows(() => safeJoin(base, ".git/config"), Error, ".git");
  assertThrows(() => safeJoin(base, ".git/hooks/post-checkout"), Error, ".git");
  assertThrows(() => safeJoin(base, "sub/.git/config"), Error, ".git");
});

Deno.test("safeJoin allows paths that merely contain the letters git", () => {
  assertEquals(safeJoin(base, ".gitignore"), `${base}/.gitignore`);
  assertEquals(safeJoin(base, ".gitattributes"), `${base}/.gitattributes`);
  assertEquals(safeJoin(base, "gitlab/config"), `${base}/gitlab/config`);
  assertEquals(safeJoin(base, "my.git.backup/x"), `${base}/my.git.backup/x`);
});

Deno.test("safeJoin still joins normal relative paths", () => {
  assertEquals(safeJoin(base, "src/index.ts"), `${base}/src/index.ts`);
});

Deno.test("safeJoin still rejects absolute paths", () => {
  assertThrows(() => safeJoin(base, "/etc/passwd"), Error, "Absolute or special paths");
});

Deno.test("safeJoin still rejects traversal escapes", () => {
  assertThrows(() => safeJoin(base, "../escape"), Error, "Path traversal detected");
});

// ---- worktrees the coder creates with EnterWorktree (<workspace>/.worktrees/)

Deno.test("safeJoin accepts files inside a workspace worktree, relative or absolute", () => {
  assertEquals(safeJoin(base, ".worktrees/fix-x/src/a.ts"), `${base}/.worktrees/fix-x/src/a.ts`);
  assertEquals(safeJoin(base, `${base}/.worktrees/fix-x/src/a.ts`), `${base}/.worktrees/fix-x/src/a.ts`);
  assertEquals(safeJoin(base, `${base}/src/index.ts`), `${base}/src/index.ts`);
});

Deno.test("safeJoin rejects an absolute path outside the workspace, including a prefix look-alike", () => {
  assertThrows(() => safeJoin(base, "/tmp/devx-worktrees/x/a.ts"), Error, "Absolute or special paths");
  assertThrows(() => safeJoin(base, `${base}-evil/a.ts`), Error, "Absolute or special paths");
  assertThrows(() => safeJoin(base, "src", "/etc/passwd"), Error, "Absolute or special paths");
});

Deno.test("safeJoin rejects `..` escapes out of a worktree and out of the workspace", () => {
  assertThrows(() => safeJoin(base, `${base}/.worktrees/fix-x/../../../etc/passwd`), Error, "Absolute or special paths");
  assertThrows(() => safeJoin(base, ".worktrees/fix-x/../../../escape"), Error, "Path traversal detected");
});

Deno.test("safeJoin still refuses .git inside a worktree", () => {
  assertThrows(() => safeJoin(base, `${base}/.worktrees/fix-x/.git`), Error, ".git");
  assertThrows(() => safeJoin(base, ".worktrees/fix-x/.git/config"), Error, ".git");
});

Deno.test("safeJoin rejects a symlink that leads out of the workspace", async () => {
  const root = await Deno.makeTempDir();
  try {
    const ws = `${root}/ws`;
    const outside = `${root}/outside`;
    await Deno.mkdir(`${ws}/.worktrees/fix-x`, { recursive: true });
    await Deno.mkdir(outside);
    await Deno.writeTextFile(`${outside}/secret`, "x");
    await Deno.symlink(outside, `${ws}/.worktrees/fix-x/link`);
    // An existing file and a not-yet-existing one behind the link alike.
    assertThrows(() => safeJoin(ws, ".worktrees/fix-x/link/secret"), Error, "symlink");
    assertThrows(() => safeJoin(ws, `${ws}/.worktrees/fix-x/link/new-file`), Error, "symlink");
    // A symlink that stays inside the workspace is fine.
    await Deno.mkdir(`${ws}/src`);
    await Deno.symlink(`${ws}/src`, `${ws}/.worktrees/fix-x/src-link`);
    assertEquals(safeJoin(ws, ".worktrees/fix-x/src-link/a.ts"), `${ws}/.worktrees/fix-x/src-link/a.ts`);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("safeJoin rejects a symlink that leads into .git", async () => {
  const ws = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${ws}/.git/hooks`, { recursive: true });
    await Deno.symlink(`${ws}/.git`, `${ws}/innocent`);
    assertThrows(() => safeJoin(ws, "innocent/hooks/post-checkout"), Error, ".git");
  } finally {
    await Deno.remove(ws, { recursive: true });
  }
});

Deno.test("safeJoin works when the workspace itself is reached through a symlink", async () => {
  const root = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${root}/real/src`, { recursive: true });
    await Deno.symlink(`${root}/real`, `${root}/ws`);
    assertEquals(safeJoin(`${root}/ws`, "src/a.ts"), `${root}/ws/src/a.ts`);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
