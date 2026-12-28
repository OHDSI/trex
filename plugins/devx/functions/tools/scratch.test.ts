// deno test --no-check --allow-all plugins/devx/functions/tools/scratch.test.ts
import { assertEquals, assertStringIncludes } from "jsr:@std/assert";
import {
  ensureScratchDir,
  excludeFromGit,
  gitCommonDir,
  resetScratchCache,
  SCRATCH_DIR,
  scratchEnv,
  scratchExportLine,
  scratchPathFor,
} from "./scratch.ts";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const out = await new Deno.Command("git", { args, cwd, stdout: "piped", stderr: "piped" }).output();
  if (!out.success) throw new Error(`git ${args.join(" ")}: ${new TextDecoder().decode(out.stderr)}`);
  return new TextDecoder().decode(out.stdout);
}

async function repoWithWorktree(): Promise<{ root: string; main: string; linked: string }> {
  const root = await Deno.makeTempDir({ prefix: "devx-scratch-" });
  const main = `${root}/repo`;
  await Deno.mkdir(main);
  await git(main, "init", "-q");
  await git(main, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
  const linked = `${main}/.worktrees/task`;
  await git(main, "worktree", "add", "-q", "-b", "task", linked);
  return { root, main, linked };
}

Deno.test("scratch dir and env sit inside the workspace", () => {
  assertEquals(SCRATCH_DIR, ".devx-tmp");
  assertEquals(scratchPathFor("/w/app/"), "/w/app/.devx-tmp");
  assertEquals(scratchEnv("/w/app"), {
    TMPDIR: "/w/app/.devx-tmp",
    TMP: "/w/app/.devx-tmp",
    TEMP: "/w/app/.devx-tmp",
    PIP_CACHE_DIR: "/w/app/.devx-tmp/pip-cache",
  });
});

Deno.test("the export line is one shell line that survives quotes in the path", async () => {
  const ws = "/w/it's here";
  const line = scratchExportLine(ws);
  assertEquals(line.includes("\n"), false);
  const out = await new Deno.Command("sh", {
    args: ["-c", `${line}\nprintf '%s|%s|%s|%s' "$TMPDIR" "$TMP" "$TEMP" "$PIP_CACHE_DIR"`],
    stdout: "piped",
  }).output();
  assertEquals(
    new TextDecoder().decode(out.stdout),
    `${ws}/.devx-tmp|${ws}/.devx-tmp|${ws}/.devx-tmp|${ws}/.devx-tmp/pip-cache`,
  );
});

Deno.test("gitCommonDir finds the common dir of a main tree and of a linked worktree, and null elsewhere", async () => {
  const { root, main, linked } = await repoWithWorktree();
  try {
    assertEquals(await gitCommonDir(main), `${main}/.git`);
    assertEquals(await Deno.realPath((await gitCommonDir(linked))!), await Deno.realPath(`${main}/.git`));
    assertEquals(await gitCommonDir(root), null);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("ensureScratchDir creates the dir and keeps it out of git in every worktree, once", async () => {
  const { root, main, linked } = await repoWithWorktree();
  resetScratchCache();
  try {
    assertEquals(await ensureScratchDir(linked), `${linked}/.devx-tmp`);
    await Deno.writeTextFile(`${linked}/.devx-tmp/check.log`, "x");
    assertEquals((await git(linked, "status", "--porcelain")).trim(), "");
    await ensureScratchDir(main);
    await Deno.mkdir(`${main}/.devx-tmp`, { recursive: true });
    await Deno.writeTextFile(`${main}/.devx-tmp/a`, "x");
    const status = await git(main, "status", "--porcelain");
    assertEquals(status.includes(".devx-tmp"), false);
    const exclude = await Deno.readTextFile(`${main}/.git/info/exclude`);
    assertEquals(exclude.split("\n").filter((l) => l === ".devx-tmp/").length, 1);
    // Ignored files do not hold up removing the worktree.
    await git(main, "worktree", "remove", linked);
  } finally {
    resetScratchCache();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("ensureScratchDir outside a git repository still creates the dir", async () => {
  const root = await Deno.makeTempDir({ prefix: "devx-scratch-plain-" });
  resetScratchCache();
  try {
    await ensureScratchDir(root);
    assertEquals((await Deno.stat(`${root}/.devx-tmp`)).isDirectory, true);
  } finally {
    resetScratchCache();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("excludeFromGit appends a line once, after a missing final newline", async () => {
  const common = await Deno.makeTempDir({ prefix: "devx-scratch-exclude-" });
  try {
    await Deno.mkdir(`${common}/info`);
    await Deno.writeTextFile(`${common}/info/exclude`, "# comment");
    await excludeFromGit(common, ".devx-tmp");
    await excludeFromGit(common, ".devx-tmp");
    assertStringIncludes(await Deno.readTextFile(`${common}/info/exclude`), "# comment\n.devx-tmp/\n");
    assertEquals((await Deno.readTextFile(`${common}/info/exclude`)).match(/\.devx-tmp\//g)?.length, 1);
  } finally {
    await Deno.remove(common, { recursive: true });
  }
});
