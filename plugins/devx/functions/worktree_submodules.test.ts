// deno test --no-check --allow-all plugins/devx/functions/worktree_submodules.test.ts
//
// A new task worktree gets its submodules checked out the way the app
// workspace has them. These run real git against temp repos: a superproject
// with one submodule, whose "remote" is another temp repo.
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert";
import {
  type CmdResult,
  describeSubmoduleInit,
  initWorktreeSubmodules,
  resetSubmoduleFailures,
  type RunCmd,
  submoduleNote,
} from "./worktree_submodules.ts";
import { describeTaskWorkspace, ensureChatWorktree } from "./chat_worktree.ts";
import { enterWorktreeTool } from "./tools/worktree.ts";
import { buildWorktreeRule } from "./coder_context.ts";

const HERMETIC_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

/** Like devx-ext's run_command: split on whitespace, no shell. */
function realRun(extraEnv: Record<string, string> = {}): RunCmd & { cmds: string[] } {
  const cmds: string[] = [];
  const fn = (async (cwd: string, cmd: string, _timeoutMs: number): Promise<CmdResult> => {
    cmds.push(cmd);
    const [bin, ...args] = cmd.split(/\s+/).filter(Boolean);
    const out = await new Deno.Command(bin, { args, cwd, env: { ...HERMETIC_ENV, ...extraEnv }, stdout: "piped", stderr: "piped" })
      .output();
    const stdout = new TextDecoder().decode(out.stdout);
    const stderr = new TextDecoder().decode(out.stderr);
    return { ok: out.success, stdout, output: [stdout.trim(), stderr.trim()].filter(Boolean).join("\n"), timedOut: false };
  }) as RunCmd & { cmds: string[] };
  fn.cmds = cmds;
  return fn;
}

// Only test setup may use local-path remotes freely; the code under test must
// make its local clone work on its own.
const LOCAL_OK = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "always" };

async function sh(cwd: string, cmd: string): Promise<string> {
  const r = await realRun(LOCAL_OK)(cwd, cmd, 0);
  if (!r.ok) throw new Error(`${cmd}: ${r.output}`);
  return r.stdout.trim();
}

const exists = (p: string) => Deno.lstat(p).then(() => true, () => false);

/** upstream submodule repo + app (main tree) with the submodule checked out. */
async function fixture(opts: { initInParent?: boolean } = {}) {
  const root = await Deno.makeTempDir({ prefix: "devx-submodules-" });
  const upstream = `${root}/upstream-sub`;
  await Deno.mkdir(upstream);
  await sh(upstream, "git init -q -b main");
  await Deno.writeTextFile(`${upstream}/index.ts`, "export const x = 1;\n");
  await sh(upstream, "git add index.ts");
  await sh(upstream, "git commit -q -m sub1");

  const app = `${root}/app`;
  await Deno.mkdir(app);
  await sh(app, "git init -q -b main");
  await sh(app, `git submodule add -q ${upstream} libs/notebook`);
  await sh(app, "git commit -q -m add-submodule");
  if (opts.initInParent === false) {
    await sh(app, "git submodule deinit -q -f libs/notebook");
  }
  return { root, upstream, app };
}

Deno.test("a new worktree gets the parent's submodules, cloned from the parent's own copy (no network)", async () => {
  resetSubmoduleFailures();
  const { root, upstream, app } = await fixture();
  try {
    const wt = `${app}/.worktrees/task1`;
    await sh(app, `git worktree add -q ${wt} -b task1`);
    assertEquals(await exists(`${wt}/libs/notebook/index.ts`), false);
    // The remote is gone: only the parent's object store can supply it. And no
    // protocol.file override in this env: the local clone must allow itself.
    await Deno.rename(upstream, `${upstream}-gone`);

    const run = realRun();
    const r = await initWorktreeSubmodules(wt, app, { run });
    assertEquals(r, { initialised: ["libs/notebook"], failed: [], skipped: [] });
    assertEquals(await Deno.readTextFile(`${wt}/libs/notebook/index.ts`), "export const x = 1;\n");
    // origin points at the real remote, not at the parent's repository.
    assertEquals(await sh(`${wt}/libs/notebook`, "git remote get-url origin"), upstream);
    // The shared superproject config still names the real remote too.
    assertEquals(await sh(app, "git config --get submodule.libs/notebook.url"), upstream);
    assertEquals(describeSubmoduleInit(r), null);
    assertEquals(await submoduleNote(wt, app, run), null);
    // The parent's checkout is untouched.
    assertEquals(await exists(`${app}/libs/notebook/index.ts`), true);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a submodule commit the parent never fetched is fetched from the remote", async () => {
  resetSubmoduleFailures();
  const { root, upstream, app } = await fixture();
  try {
    // Move the submodule pointer on a branch to a commit only upstream has.
    await Deno.writeTextFile(`${upstream}/index.ts`, "export const x = 2;\n");
    await sh(upstream, "git commit -q -am sub2");
    const sub2 = await sh(upstream, "git rev-parse HEAD");
    await sh(app, "git branch newer");
    const scratch = `${root}/scratch`;
    await sh(app, `git worktree add -q ${scratch} newer`);
    await sh(scratch, `git update-index --cacheinfo 160000,${sub2},libs/notebook`);
    await sh(scratch, "git commit -q -m bump");
    await sh(app, `git worktree remove --force ${scratch}`);

    const wt = `${app}/.worktrees/task2`;
    await sh(app, `git worktree add -q ${wt} -b task2 newer`);
    const r = await initWorktreeSubmodules(wt, app, { run: realRun(LOCAL_OK) });
    assertEquals(r.failed, []);
    assertEquals(r.initialised, ["libs/notebook"]);
    assertEquals(await Deno.readTextFile(`${wt}/libs/notebook/index.ts`), "export const x = 2;\n");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a submodule that cannot be checked out does not throw, and is described with the fix", async () => {
  resetSubmoduleFailures();
  const { root, upstream, app } = await fixture();
  try {
    await Deno.writeTextFile(`${upstream}/index.ts`, "export const x = 2;\n");
    await sh(upstream, "git commit -q -am sub2");
    const sub2 = await sh(upstream, "git rev-parse HEAD");
    const scratch = `${root}/scratch`;
    await sh(app, `git worktree add -q ${scratch} -b newer`);
    await sh(scratch, `git update-index --cacheinfo 160000,${sub2},libs/notebook`);
    await sh(scratch, "git commit -q -m bump");
    await sh(app, `git worktree remove --force ${scratch}`);
    // Neither the parent nor the (now unreachable) remote has that commit.
    await Deno.remove(upstream, { recursive: true });

    const wt = `${app}/.worktrees/task3`;
    await sh(app, `git worktree add -q ${wt} -b task3 newer`);
    const warn = console.warn;
    console.warn = () => {};
    let r;
    try {
      r = await initWorktreeSubmodules(wt, app, { run: realRun(LOCAL_OK) });
    } finally {
      console.warn = warn;
    }
    assertEquals(r.initialised, []);
    assertEquals(r.failed.map((f) => f.path), ["libs/notebook"]);
    assert(r.failed[0].reason.length > 0);
    const line = describeSubmoduleInit(r)!;
    assertStringIncludes(line, "Submodules not initialised: libs/notebook (");
    assertStringIncludes(line, "git submodule update --init --recursive -- libs/notebook");
    assertStringIncludes(line, "before building");

    // Later turns still say so (with the recorded reason) ...
    const note = await submoduleNote(wt, app, realRun());
    assertStringIncludes(note!, "Submodules not initialised: libs/notebook");
    assertStringIncludes(note!, r.failed[0].reason);
    // ... and the coder's prompt carries it.
    const rule = buildWorktreeRule({ path: wt, branch: "task3", isolated: true, base: null, submodules: note });
    assertStringIncludes(rule, "Submodules not initialised: libs/notebook");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("submodules the parent has not checked out are left alone and mentioned", async () => {
  resetSubmoduleFailures();
  const { root, app } = await fixture({ initInParent: false });
  try {
    const wt = `${app}/.worktrees/task4`;
    await sh(app, `git worktree add -q ${wt} -b task4`);
    const run = realRun(LOCAL_OK);
    const r = await initWorktreeSubmodules(wt, app, { run });
    assertEquals(r, { initialised: [], failed: [], skipped: ["libs/notebook"] });
    assertEquals(run.cmds.some((c) => c.includes("submodule update")), false);
    assertEquals(await exists(`${wt}/libs/notebook/.git`), false);
    assertStringIncludes(describeSubmoduleInit(r)!, "app workspace does not have them either: libs/notebook");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a repo without .gitmodules runs no git at all", async () => {
  const root = await Deno.makeTempDir({ prefix: "devx-submodules-" });
  try {
    await sh(root, "git init -q -b main");
    const run = realRun();
    const r = await initWorktreeSubmodules(root, root, { run });
    assertEquals(r, { initialised: [], failed: [], skipped: [] });
    assertEquals(run.cmds, []);
    assertEquals(await submoduleNote(`${root}/x`, root, run), null);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("the time budget bounds it: a hanging clone is reported, not thrown", async () => {
  resetSubmoduleFailures();
  const { root, app } = await fixture();
  try {
    const wt = `${app}/.worktrees/task5`;
    await sh(app, `git worktree add -q ${wt} -b task5`);
    const real = realRun();
    let clock = 0;
    const budgets: number[] = [];
    const run: RunCmd = async (cwd, cmd, timeoutMs) => {
      budgets.push(timeoutMs);
      if (cmd.includes("submodule update")) {
        clock += timeoutMs; // runs until killed
        return { ok: false, stdout: "", output: "killed", timedOut: true };
      }
      return await real(cwd, cmd, timeoutMs);
    };
    const warn = console.warn;
    console.warn = () => {};
    let r;
    try {
      r = await initWorktreeSubmodules(wt, app, { run, timeoutMs: 5_000, now: () => clock });
    } finally {
      console.warn = warn;
    }
    assertEquals(r.failed.map((f) => f.path), ["libs/notebook"]);
    assertStringIncludes(r.failed[0].reason, "5s budget");
    assert(budgets.every((b) => b <= 5_000));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

/** globalThis.Trex whose devx-ext bridge really runs the command. */
function withRealBridge(env: Record<string, string> = {}) {
  const original = (globalThis as any).Trex;
  const cmds: string[] = [];
  const run = realRun(env);
  (globalThis as any).Trex = {
    databaseManager: () => ({
      getConnection: () => ({
        connection: {
          execute: async (q: string) => {
            const m = q.match(/trex_devx_run_command(?:_timeout)?\('((?:[^']|'')*)', '((?:[^']|'')*)'/);
            if (!m) throw new Error(`unsupported in test: ${q}`);
            const [cwd, cmd] = [m[1], m[2]].map((s) => s.replaceAll("''", "'"));
            cmds.push(cmd);
            const r = await run(cwd, cmd, 0);
            return [{ column0: JSON.stringify({ ok: r.ok, exit_code: r.ok ? 0 : 1, stdout: r.stdout, output: r.output, timed_out: false }) }];
          },
          close: () => {},
        },
      }),
    }),
  };
  return {
    cmds,
    [Symbol.dispose]() {
      (globalThis as any).Trex = original;
    },
  };
}

Deno.test("ensureChatWorktree: a NEW task worktree has its submodules; a reused one is not touched again", async () => {
  resetSubmoduleFailures();
  const base = await Deno.makeTempDir({ prefix: "devx-ws-" });
  const prevDir = Deno.env.get("DEVX_WORKSPACE_DIR");
  Deno.env.set("DEVX_WORKSPACE_DIR", base);
  const warn = console.warn;
  console.warn = () => {};
  try {
    const { root, app } = await fixture();
    const repoRoot = `${base}/u1/a1`;
    await Deno.mkdir(`${base}/u1`, { recursive: true });
    await Deno.rename(app, repoRoot);
    await sh(repoRoot, "git submodule absorbgitdirs");
    using bridge = withRealBridge();
    const wt = await ensureChatWorktree("u1", "a1", "sess1");
    assertEquals(wt, `${repoRoot}/.worktrees/sess1`);
    assertEquals(await Deno.readTextFile(`${wt}/libs/notebook/index.ts`), "export const x = 1;\n");
    const ws = await describeTaskWorkspace(repoRoot, wt!, true);
    assertEquals(ws.submodules, undefined);

    const updatesBefore = bridge.cmds.filter((c) => c.includes("submodule update")).length;
    assertEquals(updatesBefore, 1);
    assertEquals(await ensureChatWorktree("u1", "a1", "sess1"), wt);
    assertEquals(bridge.cmds.filter((c) => c.includes("submodule update")).length, updatesBefore);
    await Deno.remove(root, { recursive: true });
  } finally {
    console.warn = warn;
    if (prevDir === undefined) Deno.env.delete("DEVX_WORKSPACE_DIR");
    else Deno.env.set("DEVX_WORKSPACE_DIR", prevDir);
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("EnterWorktree: the coder's own worktree gets the workspace's submodules", async () => {
  resetSubmoduleFailures();
  const { root, app } = await fixture();
  try {
    using _ = withRealBridge();
    const out = await enterWorktreeTool.execute({ name: "feat-x" }, { workspacePath: app } as any);
    const wt = `${app}/.worktrees/feat-x`;
    assertStringIncludes(out, `Worktree created at ${wt}`);
    assertStringIncludes(out, "Submodules checked out: libs/notebook.");
    assertEquals(await Deno.readTextFile(`${wt}/libs/notebook/index.ts`), "export const x = 1;\n");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("EnterWorktree: a submodule failure is reported in the result, the worktree still created", async () => {
  resetSubmoduleFailures();
  const { root, app } = await fixture();
  try {
    // Break the parent's copy and the remote: nothing can supply the submodule.
    const modules = `${app}/.git/modules/libs/notebook`;
    await Deno.remove(modules, { recursive: true });
    await Deno.remove(`${root}/upstream-sub`, { recursive: true });
    // The parent still has a checkout, just an unusable one.
    await Deno.writeTextFile(`${app}/libs/notebook/.git`, `gitdir: ${modules}\n`);
    using _ = withRealBridge();
    const warn = console.warn;
    console.warn = () => {};
    let out: string;
    try {
      out = await enterWorktreeTool.execute({ name: "feat-y" }, { workspacePath: app } as any);
    } finally {
      console.warn = warn;
    }
    assertStringIncludes(out, `Worktree created at ${app}/.worktrees/feat-y`);
    assertStringIncludes(out, "Submodules not initialised: libs/notebook (");
    assertStringIncludes(out, "git submodule update --init --recursive -- libs/notebook");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
