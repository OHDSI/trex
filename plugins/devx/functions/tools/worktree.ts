// @ts-nocheck - Deno edge function
import type { ToolDefinition } from "./types.ts";
import { duckdb, escapeSql } from "../duckdb.ts";
import { validateBranchName } from "../git.ts";
import { resolve } from "node:path";
import { excludeFromGit } from "./scratch.ts";
import { describeSubmoduleInit, initWorktreeSubmodules } from "../worktree_submodules.ts";

// Worktrees the coder creates itself live in the workspace's own .worktrees/
// directory. They used to go to /tmp/devx-worktrees, outside the workspace —
// so the file tools (path_safety.ts's safeJoin accepts only paths inside the
// workspace) refused every edit there, and the coder fell back to shell
// heredocs. Inside the workspace they are reachable by the file tools,
// persist with the workspace, and sit next to the per-task worktrees devx
// creates itself (tools/workspace.ts's getRunWorktreePath).
export const WORKTREES_DIR = ".worktrees";

/** A worktree name: one path segment that is also a valid branch name. */
export function worktreeName(name: string): string {
  validateBranchName(name);
  if (name.includes("/")) throw new Error(`Invalid worktree name: "${name}" (no "/")`);
  return name;
}

export function worktreePathFor(workspacePath: string, name: string): string {
  return `${workspacePath.replace(/\/+$/, "")}/${WORKTREES_DIR}/${worktreeName(name)}`;
}

/**
 * Is the tree `git rev-parse --git-dir --git-common-dir` was run in (`cwd`) a
 * LINKED worktree — its git dir differs from the common one? Then it already
 * is this task's isolated tree, and another worktree would only split the
 * work. git prints either path relative to cwd or absolute depending on where
 * it runs, so both are resolved before comparing.
 */
export function isLinkedWorktree(revParseOutput: string, cwd: string): boolean {
  const [gitDir, commonDir] = revParseOutput.trim().split("\n").map((l) => l.trim());
  if (!gitDir || !commonDir) return false;
  return resolve(cwd, gitDir) !== resolve(cwd, commonDir);
}

async function run(cwd: string, cmd: string): Promise<{ ok: boolean; output: string; stdout: string; exitCode: number }> {
  const raw = await duckdb(
    `SELECT * FROM trex_devx_run_command('${escapeSql(cwd)}', '${escapeSql(cmd)}')`,
  );
  const r = JSON.parse(raw);
  const exitCode = r.exit_code ?? (r.ok === false ? 1 : 0);
  return {
    ok: exitCode === 0 && r.ok !== false,
    output: r.output || "",
    stdout: String(r.stdout ?? r.output ?? ""),
    exitCode,
  };
}

// Keep .worktrees/ out of `git status` and `git add -A` in every worktree of
// the repository: info/exclude lives in the common git dir, so one line covers
// them all. Otherwise a worktree nested in a tree reads as an untracked
// directory there, and `git add -A` commits it as an embedded repository.
async function excludeWorktreesDir(workspacePath: string): Promise<void> {
  try {
    const r = await run(workspacePath, "git rev-parse --git-common-dir");
    const out = r.stdout.trim().split("\n").pop()?.trim();
    if (!r.ok || !out) return;
    // Relative to the workspace (".git") in a main tree, absolute in a linked one.
    await excludeFromGit(resolve(workspacePath, out), WORKTREES_DIR);
  } catch (err) {
    console.warn("[worktree] could not add .worktrees/ to info/exclude:", err?.message || err);
  }
}

export const enterWorktreeTool: ToolDefinition<{ name?: string }> = {
  name: "EnterWorktree",
  description:
    `Create a git worktree for isolated work: a new branch, and a worktree at ${WORKTREES_DIR}/{name} inside the workspace, ` +
    "based on the current HEAD. Edit its files with the normal file tools, by the absolute path this tool reports " +
    `or relative as ${WORKTREES_DIR}/{name}/... Not for a task that already runs in its own worktree — the tool then ` +
    "says so and creates nothing.",
  parameters: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "Worktree and branch name (defaults to a random ID)",
      },
    },
    required: [],
  },
  defaultConsent: "ask",
  modifiesState: true,
  execute: async (args, ctx) => {
    let name: string;
    let worktreePath: string;
    try {
      name = worktreeName(args.name || crypto.randomUUID().slice(0, 8));
      worktreePath = worktreePathFor(ctx.workspacePath, name);
    } catch (err) {
      return `Error creating worktree: ${err.message || String(err)}`;
    }
    try {
      const dirs = await run(ctx.workspacePath, "git rev-parse --git-dir --git-common-dir");
      if (dirs.ok && isLinkedWorktree(dirs.stdout, ctx.workspacePath)) {
        return `Not created: ${ctx.workspacePath} is already this task's isolated git worktree. ` +
          "Do your work here, on its branch — a second worktree would only split the work across two trees.";
      }
      await Deno.mkdir(`${ctx.workspacePath}/${WORKTREES_DIR}`, { recursive: true });
      await excludeWorktreesDir(ctx.workspacePath);
      const result = await run(ctx.workspacePath, `git worktree add ${worktreePath} -b ${name}`);
      if (!result.ok) {
        return `Failed to create worktree (exit code ${result.exitCode}):\n${result.output}`;
      }
      // Say which code the new tree holds: it starts from HEAD, which is only
      // as current as the branch the workspace happens to be on.
      const base = await run(worktreePath, "git log -1 --format=%h|%cI HEAD").catch(() => null);
      const [commit, date] = base?.ok ? base.stdout.trim().split("|") : [];
      const baseLine = commit && date ? ` Based on ${commit} (${date.slice(0, 10)}).` : "";
      // `git worktree add` leaves submodules empty; check them out like the
      // workspace has them. Never fails the tool — what is missing is reported.
      const subs = await initWorktreeSubmodules(worktreePath, ctx.workspacePath);
      const subLine = [
        subs.initialised.length ? `Submodules checked out: ${subs.initialised.join(", ")}.` : "",
        describeSubmoduleInit(subs) ?? "",
      ].filter(Boolean).join(" ");
      return `Worktree created at ${worktreePath} on branch ${name}.${baseLine}${subLine ? `\n${subLine}` : ""}\n${result.output}`;
    } catch (err) {
      return `Error creating worktree: ${err.message || String(err)}`;
    }
  },
  getConsentPreview: (args) => `git worktree add ${WORKTREES_DIR}/${args.name || "<random>"}`,
};

export const exitWorktreeTool: ToolDefinition<{ name: string }> = {
  name: "ExitWorktree",
  description: "Remove a git worktree created with EnterWorktree, by name.",
  parameters: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "Name of the worktree to remove",
      },
    },
    required: ["name"],
  },
  defaultConsent: "ask",
  modifiesState: true,
  execute: async (args, ctx) => {
    let worktreePath: string;
    try {
      worktreePath = worktreePathFor(ctx.workspacePath, args.name);
    } catch (err) {
      return `Error removing worktree: ${err.message || String(err)}`;
    }
    try {
      const result = await run(ctx.workspacePath, `git worktree remove ${worktreePath}`);
      if (!result.ok) {
        return `Failed to remove worktree (exit code ${result.exitCode}):\n${result.output}`;
      }
      return `Worktree ${args.name} removed.\n${result.output}`;
    } catch (err) {
      return `Error removing worktree: ${err.message || String(err)}`;
    }
  },
  getConsentPreview: (args) => `git worktree remove ${WORKTREES_DIR}/${args.name}`,
};
