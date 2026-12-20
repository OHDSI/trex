import { assertEquals } from "jsr:@std/assert";
import { describeTaskWorkspace, describeWorktreeBase, ensureChatWorktree, resolveStartPoint } from "./chat_worktree.ts";
import { gitOps } from "./git.ts";

Deno.test("a non-git app has no worktree to branch from, and says so with null", async () => {
  // getAppWorkspacePath resolves under /tmp/devx-workspaces; a path with no
  // .git is the one case the function is allowed to answer with null.
  const result = await ensureChatWorktree("no-such-user", `missing-${crypto.randomUUID()}`, "chat-1");
  assertEquals(result, null);
});

Deno.test("the module exports exactly the shared entry point both engines import", () => {
  assertEquals(typeof ensureChatWorktree, "function");
});

/**
 * gitOps reaches git through a DuckDB table function, so these swap its
 * private runGit seam (same approach as git_default_branch.test.ts). Each key
 * is matched as a substring of the command, first match wins.
 */
function withGit(responses: Record<string, string | Error>, run: (cmds: string[]) => void = () => {}) {
  const cmds: string[] = [];
  // deno-lint-ignore no-explicit-any
  const original = (gitOps as any).runGit;
  // deno-lint-ignore no-explicit-any
  (gitOps as any).runGit = (_repo: string, cmd: string) => {
    cmds.push(cmd);
    const hit = Object.entries(responses).find(([k]) => cmd.includes(k));
    if (!hit) return Promise.reject(new Error(`unstubbed: ${cmd}`));
    return hit[1] instanceof Error ? Promise.reject(hit[1]) : Promise.resolve(hit[1]);
  };
  const warn = console.warn;
  console.warn = () => {};
  return {
    [Symbol.dispose]() {
      // deno-lint-ignore no-explicit-any
      (gitOps as any).runGit = original;
      console.warn = warn;
      run(cmds);
    },
  };
}

Deno.test("resolveStartPoint: a new task branch starts from a freshly fetched origin/<default>", async () => {
  let seen: string[] = [];
  {
    using _ = withGit({
      "git remote": "origin\n",
      "--abbrev-ref origin/HEAD": "origin/develop\n",
      "git fetch": "",
    }, (cmds) => { seen = cmds; });
    assertEquals(await resolveStartPoint("/repo", "claw/t1"), "origin/develop");
  }
  // The fetch happens BEFORE the start point is handed out — basing on an
  // unfetched origin/develop is how a worktree ends up months behind.
  assertEquals(seen.includes("git fetch origin +refs/heads/develop:refs/remotes/origin/develop"), true);
});

Deno.test("resolveStartPoint: a failed fetch uses the last fetched copy when there is one", async () => {
  using _ = withGit({
    "git remote": "origin\n",
    "--abbrev-ref origin/HEAD": "origin/develop\n",
    "git fetch": new Error("could not resolve host"),
    "rev-parse --verify --quiet origin/develop": "abc",
    "git rev-parse origin/develop": "abc123\n",
  });
  assertEquals(await resolveStartPoint("/repo", "claw/t1"), "origin/develop");
});

Deno.test("resolveStartPoint: a failed fetch with nothing fetched before falls back to HEAD, not a failure", async () => {
  using _ = withGit({
    "git remote": "origin\n",
    "--abbrev-ref origin/HEAD": "origin/develop\n",
    "git fetch": new Error("could not resolve host"),
    "rev-parse --verify --quiet origin/develop": new Error("missing"),
    "git rev-parse HEAD": "def456\n",
  });
  assertEquals(await resolveStartPoint("/repo", "claw/t1"), undefined);
});

Deno.test("resolveStartPoint: a repo with no origin remote falls back to HEAD without touching the network", async () => {
  let seen: string[] = [];
  {
    using _ = withGit({ "git remote": "" }, (cmds) => { seen = cmds; });
    assertEquals(await resolveStartPoint("/repo", "claw/t1"), undefined);
  }
  assertEquals(seen, ["git remote"]);
});

Deno.test("resolveStartPoint: an unresolvable default branch falls back to HEAD", async () => {
  using _ = withGit({
    "git remote": "origin\n",
    "--abbrev-ref origin/HEAD": new Error("no symbolic ref"),
    "refs/remotes/origin/": new Error("missing"),
    "ls-remote": new Error("unreachable"),
    "git rev-parse HEAD": "def456\n",
  });
  assertEquals(await resolveStartPoint("/repo", "claw/t1"), undefined);
});

Deno.test("describeWorktreeBase: the merge-base with origin/<default>, its date, and how far behind it is", async () => {
  using _ = withGit({
    "git remote": "origin\n",
    "--abbrev-ref origin/HEAD": "origin/develop\n",
    "merge-base HEAD origin/develop": "0123456789abcdef\n",
    "git log -1 --format=%h|%cI 0123456789abcdef": "0123456|2026-07-14T09:30:00+00:00\n",
    "rev-list --count 0123456789abcdef..origin/develop": "412\n",
  });
  assertEquals(await describeWorktreeBase("/repo", "/repo/.worktrees/t1"), {
    ref: "origin/develop",
    commit: "0123456",
    date: "2026-07-14T09:30:00+00:00",
    behind: 412,
  });
});

Deno.test("describeWorktreeBase: without a remote base it describes HEAD instead", async () => {
  using _ = withGit({
    "git remote": "",
    "git log -1 --format=%h|%cI HEAD": "fedcba9|2026-12-01T10:00:00+00:00\n",
  });
  assertEquals(await describeWorktreeBase("/repo", "/repo"), {
    ref: "HEAD",
    commit: "fedcba9",
    date: "2026-12-01T10:00:00+00:00",
    behind: null,
  });
});

Deno.test("describeTaskWorkspace: names the branch; a detached HEAD has none", async () => {
  {
    using _ = withGit({
      "--abbrev-ref HEAD": "claw/t1\n",
      "git remote": "",
      "git log": "fedcba9|2026-12-01T10:00:00+00:00\n",
    });
    const ws = await describeTaskWorkspace("/repo", "/repo/.worktrees/t1", true);
    assertEquals(ws.branch, "claw/t1");
    assertEquals(ws.isolated, true);
    assertEquals(ws.base?.commit, "fedcba9");
  }
  {
    using _ = withGit({ "--abbrev-ref HEAD": "HEAD\n", "git remote": "", "git log": new Error("x") });
    const ws = await describeTaskWorkspace("/repo", "/repo", false);
    assertEquals(ws, { path: "/repo", branch: null, isolated: false, base: null });
  }
});
