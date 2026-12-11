// @ts-nocheck - Deno edge function
/**
 * Workspace management — each user gets an isolated workspace directory.
 *
 * With allowHostFsAccess enabled for the devx plugin, Deno.writeTextFile
 * and Deno.mkdir write to the real host filesystem (not an ephemeral TmpFs).
 */

import { isAbsolute, join, relative, sep } from "node:path";

const DEFAULT_WORKSPACE_DIR = "/tmp/devx-workspaces";

function getBaseDir(): string {
  return Deno.env.get("DEVX_WORKSPACE_DIR") || DEFAULT_WORKSPACE_DIR;
}

/** Get the workspace path for a user (does not create it) */
export function getWorkspacePath(userId: string): string {
  const safeId = userId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return join(getBaseDir(), safeId);
}

/** Ensure a user's workspace directory exists, return the path */
export async function ensureWorkspace(userId: string): Promise<string> {
  const wsPath = getWorkspacePath(userId);
  await Deno.mkdir(wsPath, { recursive: true });
  return wsPath;
}

function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/** Get the workspace path for a specific app (does not create it) */
export function getAppWorkspacePath(userId: string, appId: string): string {
  return join(getBaseDir(), sanitizeId(userId), sanitizeId(appId));
}

/** Ensure an app's workspace directory exists, return the path */
export async function ensureAppWorkspace(userId: string, appId: string): Promise<string> {
  const wsPath = getAppWorkspacePath(userId, appId);
  await Deno.mkdir(wsPath, { recursive: true });
  return wsPath;
}

/** Project rules filenames, in preference order. TREX.md is the current
 * convention; AI_RULES.md is the legacy name kept for backward compatibility. */
export const PROJECT_RULES_FILES = ["TREX.md", "AI_RULES.md"] as const;

/** Read the project rules file from a workspace, preferring TREX.md and falling
 * back to the legacy AI_RULES.md. Returns undefined if neither exists. */
export async function readProjectRules(workspacePath: string): Promise<string | undefined> {
  for (const name of PROJECT_RULES_FILES) {
    const content = await readIfFile(join(workspacePath, name), workspacePath);
    if (content !== undefined) return content;
  }
  return undefined;
}

/** Instruction files read from every directory on the root-to-cwd path, in
 * this order. AGENTS.md is the cross-tool convention, TREX.md the devx one,
 * AI_RULES.md the legacy name. */
export const INSTRUCTION_FILES = ["AGENTS.md", "TREX.md", "AI_RULES.md"] as const;

/** Upper bound, in UTF-8 bytes, on the concatenated project instructions. */
export const PROJECT_INSTRUCTIONS_BUDGET = 32 * 1024;

const INSTRUCTIONS_HEADER =
  "# Project instructions\nRead from the workspace root down to the working directory; later (deeper) sections are more specific and take precedence over earlier ones and over any rules above them.";

/** Directories from root down to cwd, root first. A cwd outside root yields
 * just the root. */
function rootToCwd(root: string, cwd: string): string[] {
  const rel = relative(root, cwd);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return [root];
  const dirs = [root];
  let dir = root;
  for (const segment of rel.split(sep)) {
    dir = join(dir, segment);
    dirs.push(dir);
  }
  return dirs;
}

/** Read `path` only if it resolves to a regular file inside `root`. The
 * workspace is writable by users and agents, so an instruction file (or a
 * directory on the way to it) symlinked elsewhere — AGENTS.md ->
 * /proc/self/environ — must not pull host content into the prompt. Symlinks
 * that stay inside the workspace are fine. */
async function readIfFile(path: string, root: string): Promise<string | undefined> {
  try {
    const [real, realRoot] = await Promise.all([Deno.realPath(path), Deno.realPath(root)]);
    const rel = relative(realRoot, real);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
    if (!(await Deno.stat(real)).isFile) return undefined;
    return await Deno.readTextFile(real);
  } catch {
    return undefined;
  }
}

/** Layered project instructions, like AGENTS.md discovery: every
 * INSTRUCTION_FILES entry present in each directory from `root` down to
 * `cwd`, root first, each under a heading with its root-relative path, cut at
 * `budget` bytes with a marker. undefined when no file exists. */
export async function readLayeredProjectInstructions(
  root: string,
  cwd: string = root,
  budget: number = PROJECT_INSTRUCTIONS_BUDGET,
): Promise<string | undefined> {
  const sections: string[] = [];
  for (const dir of rootToCwd(root, cwd)) {
    for (const name of INSTRUCTION_FILES) {
      const path = join(dir, name);
      const content = await readIfFile(path, root);
      if (content !== undefined) sections.push(`## ${relative(root, path)}\n${content.trimEnd()}`);
    }
  }
  if (sections.length === 0) return undefined;

  const encoder = new TextEncoder();
  let out = INSTRUCTIONS_HEADER;
  let used = encoder.encode(out).length;
  for (const section of sections) {
    const piece = `\n\n${section}`;
    const size = encoder.encode(piece).length;
    if (used + size <= budget) {
      out += piece;
      used += size;
      continue;
    }
    // Keep what fits of this section next to the marker, dropping a split
    // trailing character, so the whole result stays within budget.
    const marker = `\n\n[... project instructions truncated at the ${Math.round(budget / 1024)} KiB budget ...]`;
    const room = Math.max(0, budget - used - encoder.encode(marker).length);
    out += new TextDecoder().decode(encoder.encode(piece).subarray(0, room)).replace(/�$/, "");
    out += marker;
    break;
  }
  return out;
}

/** Path to an isolated run worktree under an app: <appWs>/.worktrees/<runId>.
 * Used to run agent-driven plan execution in isolation from the main tree. */
export function getRunWorktreePath(userId: string, appId: string, runId: string): string {
  return join(getAppWorkspacePath(userId, appId), ".worktrees", sanitizeId(runId));
}

/** Ensure the .worktrees parent dir exists for an app (git worktree add needs
 * the parent to exist; the leaf must NOT exist). */
export async function ensureWorktreeParent(userId: string, appId: string): Promise<void> {
  await Deno.mkdir(join(getAppWorkspacePath(userId, appId), ".worktrees"), { recursive: true });
}
