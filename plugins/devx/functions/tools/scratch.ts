// @ts-nocheck - Deno edge function
// The coder's per-workspace scratch directory: `<workspace>/.devx-tmp/`.
//
// The coder used to put throwaway files — logs it greps afterwards, a
// virtualenv to run a test, a download — in the shared /tmp, and the auto-mode
// reviewer (core's auto-review.ts) rightly refused: /tmp is shared by every
// task on the server, a predictable path there can be someone else's file, and
// a dependency installed there is an environment change outside the project.
// Inside the task's own tree the same files are the project's own, go away
// with the worktree, and the file tools can read them.
//
// The Bash tool exports TMPDIR/TMP/TEMP (and PIP_CACHE_DIR) pointing here, so
// `mktemp`, Python's tempfile, pip and most build tools land here without the
// coder doing anything; the prompt (coder_context.ts) tells it to use the
// directory for everything else. info/exclude keeps it out of `git status`
// and `git add -A` in every worktree of the repository.
import { resolve } from "node:path";

export const SCRATCH_DIR = ".devx-tmp";

export function scratchPathFor(workspacePath: string): string {
  return `${workspacePath.replace(/\/+$/, "")}/${SCRATCH_DIR}`;
}

/** The environment a coder shell command runs with. */
export function scratchEnv(workspacePath: string): Record<string, string> {
  const dir = scratchPathFor(workspacePath);
  return { TMPDIR: dir, TMP: dir, TEMP: dir, PIP_CACHE_DIR: `${dir}/pip-cache` };
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * A shell line that exports scratchEnv. Prepended to the command's script on
 * one line, so it shifts the script's line numbers by exactly one.
 */
export function scratchExportLine(workspacePath: string): string {
  const env = scratchEnv(workspacePath);
  return `export ${Object.entries(env).map(([k, v]) => `${k}=${shellQuote(v)}`).join(" ")}`;
}

/**
 * The common git dir of the repository whose worktree is `workspacePath`,
 * read off the filesystem (no git process): `.git` is that directory in a
 * main tree, and a `gitdir:` file in a linked worktree whose git dir names
 * the common one in its `commondir` file. null when the workspace is not a
 * git worktree root.
 */
export async function gitCommonDir(workspacePath: string): Promise<string | null> {
  const dotGit = `${workspacePath.replace(/\/+$/, "")}/.git`;
  let st: Deno.FileInfo;
  try {
    st = await Deno.stat(dotGit);
  } catch {
    return null;
  }
  if (st.isDirectory) return dotGit;
  try {
    const m = (await Deno.readTextFile(dotGit)).match(/^gitdir:\s*(.+)$/m);
    if (!m) return null;
    const gitDir = resolve(workspacePath, m[1].trim());
    let common = gitDir;
    try {
      common = resolve(gitDir, (await Deno.readTextFile(`${gitDir}/commondir`)).trim());
    } catch { /* no commondir: the git dir is the common one */ }
    return common;
  } catch {
    return null;
  }
}

/**
 * Add `<dir>/` to the repository's info/exclude, once. info/exclude lives in
 * the common git dir, so one line covers every worktree of the repository.
 * Best effort: a failure only means the directory shows as untracked.
 */
export async function excludeFromGit(commonDir: string, dir: string): Promise<void> {
  try {
    const exclude = `${commonDir}/info/exclude`;
    let current = "";
    try {
      current = await Deno.readTextFile(exclude);
    } catch { /* created below */ }
    const lines = current.split("\n").map((l) => l.trim());
    if (lines.includes(`${dir}/`) || lines.includes(`/${dir}/`)) return;
    await Deno.mkdir(`${commonDir}/info`, { recursive: true });
    const sep = current && !current.endsWith("\n") ? "\n" : "";
    await Deno.writeTextFile(exclude, `${sep}${dir}/\n`, { append: true });
  } catch (err) {
    console.warn(`[scratch] could not add ${dir}/ to ${commonDir}/info/exclude:`, err?.message || err);
  }
}

// Workspaces whose scratch directory is set up on this worker. Bounded like
// the other per-worker caches; a forgotten entry only costs one more mkdir.
const ready = new Set<string>();
const READY_MAX = 512;

/**
 * Create the scratch directory and keep it out of git. Cheap after the first
 * call per workspace. Never throws: a command still runs without it (mkdir
 * failing there would fail the command's own writes the same way).
 */
export async function ensureScratchDir(workspacePath: string): Promise<string> {
  const dir = scratchPathFor(workspacePath);
  if (ready.has(workspacePath)) return dir;
  try {
    await Deno.mkdir(dir, { recursive: true });
  } catch (err) {
    console.warn(`[scratch] could not create ${dir}:`, err?.message || err);
    return dir;
  }
  const common = await gitCommonDir(workspacePath);
  if (common) await excludeFromGit(common, SCRATCH_DIR);
  if (ready.size >= READY_MAX) ready.clear();
  ready.add(workspacePath);
  return dir;
}

/** Test seam. */
export function resetScratchCache(): void {
  ready.clear();
}
