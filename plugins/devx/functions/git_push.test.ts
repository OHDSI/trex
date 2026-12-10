import { assertEquals, assertThrows } from "jsr:@std/assert";
import { pushSql, validateBranchName } from "./git.ts";

Deno.test("pushSql: without a branch pushes the current branch (HEAD)", () => {
  assertEquals(
    pushSql("/ws", "https://github.com/a/b.git"),
    "SELECT * FROM trex_devx_git_push('/ws', 'https://github.com/a/b.git')",
  );
  assertEquals(
    pushSql("/ws", "https://github.com/a/b.git", ""),
    "SELECT * FROM trex_devx_git_push('/ws', 'https://github.com/a/b.git')",
  );
});

Deno.test("pushSql: a given branch is passed through, not dropped", () => {
  assertEquals(
    pushSql("/ws", "https://github.com/a/b.git", "feature/x"),
    "SELECT * FROM trex_devx_git_push_branch('/ws', 'https://github.com/a/b.git', 'feature/x')",
  );
});

Deno.test("pushSql: rejects branch names git would refuse or read as options", () => {
  for (const bad of ["-f", "--force", "a..b", "a b", "x:y", "a//b", ".hidden", "a/.b", "a/", "a.", "a@{1}", "@", "x.lock", "HEAD", "it's"]) {
    assertThrows(() => pushSql("/ws", "https://github.com/a/b.git", bad), Error, "Invalid branch name", `accepted ${bad}`);
  }
});

Deno.test("validateBranchName: ordinary names pass", () => {
  for (const ok of ["main", "feature/x", "devx/chat-12", "v1.2", "a_b-c"]) validateBranchName(ok);
});
