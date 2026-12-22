// Check out a NEW linked worktree's submodules the way the tree it was made
// from has them.
//
// `git worktree add` checks out the superproject only: every submodule in the
// new tree is an empty directory. A coder task on Data2Evidence then failed its
// portal build because `@trex/notebook` (the plugins/ui/libs/react-notebook
// submodule) was not there, while the app workspace it branched from had it.
//
// Plain `git submodule update --init` in the worktree is not the answer on its
// own: a linked worktree keeps its submodules' repositories under its OWN git
// dir (`.git/worktrees/<name>/modules/<submodule>`), never sharing the ones the
// main checkout already has, so each task would clone every submodule from the
// network again (git-worktree(1) BUGS: submodule support is incomplete).
//
// Instead each submodule the parent tree has checked out is cloned from the
// parent's own submodule repository — a local clone, so git hard-links the
// objects instead of copying or downloading them, and the new repository does
// not depend on the parent's (unlike `--reference`, whose alternates break when
// the parent later prunes objects) — and its `origin` is then pointed back at
// the real remote. A commit the parent has never fetched makes that checkout
// fail; the submodule is then updated once more, normally, from its remote.
// Submodules the parent never checked out are left alone, as they are there.
//
// None of this may fail the task: the whole thing runs under one time budget,
// never throws, and whatever could not be checked out is described to the
// coder with the command that finishes the job.
import { duckdb, escapeSql } from "./duckdb.ts";

export interface CmdResult {
  ok: boolean;
  stdout: string;
  /** stdout + stderr, for error reporting. */
  output: string;
  timedOut: boolean;
}

/** Runs `cmd` (split on whitespace, no shell) in `cwd`, killed after `timeoutMs`. */
export type RunCmd = (cwd: string, cmd: string, timeoutMs: number) => Promise<CmdResult>;

/** The devx-ext bridge every devx git call goes through. */
export const runViaDevxExt: RunCmd = async (cwd, cmd, timeoutMs) => {
  const raw = await duckdb(
    `SELECT * FROM trex_devx_run_command_timeout('${escapeSql(cwd)}', '${escapeSql(cmd)}', '${Math.max(1, Math.round(timeoutMs))}')`,
  );
  const r = JSON.parse(raw);
  const exitCode = r.exit_code ?? (r.ok === false ? 1 : 0);
  return {
    ok: exitCode === 0 && r.ok !== false && !r.timed_out,
    stdout: String(r.stdout ?? r.output ?? ""),
    output: String(r.output ?? ""),
    timedOut: r.timed_out === true,
  };
};

/** Default time budget for checking out all of a new worktree's submodules. */
export const SUBMODULE_INIT_TIMEOUT_MS = 180_000;
const MAX_DEPTH = 4;

export interface SubmoduleInit {
  /** Submodule paths (relative to the worktree) now checked out. */
  initialised: string[];
  /** Submodules the parent has but the new worktree could not get. */
  failed: { path: string; reason: string }[];
  /** Submodules the parent has not checked out either; left alone. */
  skipped: string[];
}

export interface SubmoduleInitOptions {
  run?: RunCmd;
  timeoutMs?: number;
  now?: () => number;
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** Never let a token from an https remote reach a log line or the prompt. */
export function stripCredentials(text: string): string {
  return text.replace(/(https?:\/\/)[^\s/@]+@/g, "$1");
}

function lastLine(text: string): string {
  const lines = stripCredentials(text).split("\n").map((l) => l.trim()).filter(Boolean);
  const fatal = lines.find((l) => /^(fatal|error):/i.test(l));
  return (fatal ?? lines.at(-1) ?? "unknown error").slice(0, 300);
}

/** `name` and `path` of every submodule `.gitmodules` in `dir` declares. */
async function listSubmodules(dir: string, run: RunCmd, timeoutMs: number): Promise<{ name: string; path: string }[]> {
  const r = await run(dir, "git config -f .gitmodules --get-regexp ^submodule\\..*\\.path$", timeoutMs);
  if (!r.ok) return []; // exit 1 = no entries
  const out: { name: string; path: string }[] = [];
  for (const line of r.stdout.split("\n")) {
    const m = line.trim().match(/^submodule\.(.+)\.path\s+(.+)$/);
    if (m) out.push({ name: m[1], path: m[2].trim() });
  }
  return out;
}

// Per worker: why a worktree's submodules could not be checked out, so the
// description on later turns can still say why (it re-checks the tree itself).
const failures = new Map<string, Map<string, string>>();
function remember(worktree: string, failed: { path: string; reason: string }[]): void {
  if (failures.size >= 256) {
    const oldest = failures.keys().next().value;
    if (oldest !== undefined) failures.delete(oldest);
  }
  failures.set(worktree, new Map(failed.map((f) => [f.path, f.reason])));
}

/**
 * Check out `worktree`'s submodules like `parent` (the tree it was created
 * from) has them. Call once, right after `git worktree add` — never for a
 * reused worktree. Never throws.
 */
export async function initWorktreeSubmodules(
  worktree: string,
  parent: string,
  opts: SubmoduleInitOptions = {},
): Promise<SubmoduleInit> {
  const result: SubmoduleInit = { initialised: [], failed: [], skipped: [] };
  const run = opts.run ?? runViaDevxExt;
  const now = opts.now ?? Date.now;
  const budget = opts.timeoutMs ?? SUBMODULE_INIT_TIMEOUT_MS;
  const deadline = now() + budget;
  const remaining = () => deadline - now();
  const exhausted = `gave up: the ${Math.round(budget / 1000)}s budget for checking out submodules ran out`;

  async function git(cwd: string, cmd: string): Promise<CmdResult> {
    const left = remaining();
    if (left <= 0) return { ok: false, stdout: "", output: exhausted, timedOut: true };
    try {
      const r = await run(cwd, cmd, left);
      return r.timedOut ? { ...r, ok: false, output: exhausted } : r;
    } catch (e) {
      return { ok: false, stdout: "", output: e instanceof Error ? e.message : String(e), timedOut: false };
    }
  }

  async function level(wt: string, par: string, prefix: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH || !(await exists(`${wt}/.gitmodules`))) return;
    const entries = await listSubmodules(wt, async (c, cmd) => await git(c, cmd), 0);
    for (const { name, path } of entries) {
      const shown = `${prefix}${path}`;
      if (/\s/.test(name) || /\s/.test(path)) {
        result.failed.push({ path: shown, reason: "its name or path contains whitespace, which devx cannot pass to git" });
        continue;
      }
      const wtSub = `${wt}/${path}`;
      const parSub = `${par}/${path}`;
      if (await exists(`${wtSub}/.git`)) {
        result.initialised.push(shown);
        await level(wtSub, parSub, `${shown}/`, depth + 1);
        continue;
      }
      if (!(await exists(`${parSub}/.git`))) {
        result.skipped.push(shown);
        continue;
      }
      if (remaining() <= 0) {
        result.failed.push({ path: shown, reason: exhausted });
        continue;
      }

      const gitDir = await git(parSub, "git rev-parse --absolute-git-dir");
      const source = gitDir.ok ? gitDir.stdout.trim().split("\n").pop()?.trim() : undefined;
      let remoteUrl = (await git(parSub, "git remote get-url origin")).stdout.trim();
      if (!remoteUrl) remoteUrl = (await git(par, `git config --get submodule.${name}.url`)).stdout.trim();

      let r: CmdResult = { ok: false, stdout: "", output: "the app workspace's copy could not be located", timedOut: false };
      if (source && !/\s/.test(source)) {
        // Clone from the parent's repository. protocol.file is needed because
        // git refuses local transports for submodules by default (a guard
        // against untrusted repos smuggling in local paths — this path is
        // the parent tree's own submodule, not something the repo declared).
        r = await git(
          wt,
          `git -c protocol.file.allow=always -c submodule.${name}.url=${source} submodule update --init -- ${path}`,
        );
        if (await exists(`${wtSub}/.git`)) {
          // Push, fetch and the fallback below must go to the real remote.
          if (remoteUrl && !/\s/.test(remoteUrl)) await git(wtSub, `git remote set-url origin ${remoteUrl}`);
        }
      }
      if (!r.ok && remaining() > 0) {
        // The parent lacks the commit (or its copy is unusable): fetch it.
        const local = r;
        r = await git(wt, `git submodule update --init -- ${path}`);
        if (!r.ok && !r.timedOut && local.output) r = { ...r, output: `${lastLine(r.output)} (local copy: ${lastLine(local.output)})` };
      }
      if (r.ok) {
        result.initialised.push(shown);
        await level(wtSub, parSub, `${shown}/`, depth + 1);
      } else {
        result.failed.push({ path: shown, reason: r.timedOut ? exhausted : lastLine(r.output) });
      }
    }
  }

  try {
    await level(worktree, parent, "", 0);
  } catch (e) {
    result.failed.push({ path: "(all)", reason: e instanceof Error ? e.message : String(e) });
  }
  if (result.failed.length) {
    remember(worktree, result.failed);
    console.warn(
      `[worktree-submodules] ${worktree}: ${result.failed.length} submodule(s) not checked out — ` +
        result.failed.map((f) => `${f.path}: ${f.reason}`).join("; "),
    );
  }
  return result;
}

function listPaths(paths: string[], max = 8): string {
  return paths.length <= max ? paths.join(", ") : `${paths.slice(0, max).join(", ")} and ${paths.length - max} more`;
}

/**
 * The line the coder sees about submodules that are missing, or null when
 * there is nothing to say.
 */
export function describeSubmoduleInit(r: SubmoduleInit): string | null {
  const parts: string[] = [];
  const failed = r.failed.filter((f) => f.path !== "(all)");
  if (r.failed.length) {
    const paths = failed.map((f) => f.path);
    parts.push(
      `Submodules not initialised: ${r.failed.map((f) => `${f.path} (${f.reason})`).join("; ")}. ` +
        `Run \`git submodule update --init --recursive${paths.length ? ` -- ${paths.join(" ")}` : ""}\` before building.`,
    );
  }
  if (r.skipped.length) {
    parts.push(
      `Submodules not checked out here because the app workspace does not have them either: ${listPaths(r.skipped)} — ` +
        "run `git submodule update --init -- <path>` if the build needs one.",
    );
  }
  return parts.length ? parts.join(" ") : null;
}

/**
 * The submodule line for a worktree's description on any turn: re-checks the
 * tree (a coder that ran the update itself is no longer told to), and names
 * the reason recorded when it was created, when this worker saw that. Only the
 * top level is checked. Never throws; null when nothing is missing.
 */
export async function submoduleNote(worktree: string, parent: string, run: RunCmd = runViaDevxExt): Promise<string | null> {
  try {
    if (worktree === parent || !(await exists(`${worktree}/.gitmodules`))) return null;
    const entries = await listSubmodules(worktree, async (c, cmd) => {
      try {
        return await run(c, cmd, 30_000);
      } catch (e) {
        return { ok: false, stdout: "", output: String(e), timedOut: false };
      }
    }, 30_000);
    const known = failures.get(worktree);
    // `-` = never initialised here. A clone whose checkout failed is there but
    // not at the recorded commit (`+`); only a recorded failure tells that
    // apart from a coder who moved the submodule on purpose.
    const status = await run(worktree, "git submodule status", 30_000).catch(() => null);
    const state = new Map<string, string>();
    for (const line of status?.ok ? status.stdout.split("\n") : []) {
      const m = line.match(/^([-+U ])[0-9a-f]+ (\S+)/);
      if (m) state.set(m[2], m[1]);
    }
    const r: SubmoduleInit = { initialised: [], failed: [], skipped: [] };
    for (const { path } of entries) {
      const s = state.get(path);
      const missing = s !== undefined
        ? s === "-" || (s === "+" && known?.has(path))
        : !(await exists(`${worktree}/${path}/.git`));
      if (!missing) continue;
      if (await exists(`${parent}/${path}/.git`)) {
        r.failed.push({ path, reason: known?.get(path) ?? "not checked out in this worktree" });
      } else {
        r.skipped.push(path);
      }
    }
    return describeSubmoduleInit(r);
  } catch {
    return null;
  }
}

/** Test seam: forget recorded failure reasons. */
export function resetSubmoduleFailures(): void {
  failures.clear();
}
