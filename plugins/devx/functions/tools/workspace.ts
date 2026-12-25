// @ts-nocheck - Deno edge function
/**
 * Workspace management — each user gets an isolated workspace directory.
 *
 * With allowHostFsAccess enabled for the devx plugin, Deno.writeTextFile
 * and Deno.mkdir write to the real host filesystem (not an ephemeral TmpFs).
 */

import { isAbsolute, join, relative, sep } from "node:path";
import { gitOps } from "../git.ts";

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

/** At most this many nested instruction files are listed by path. */
export const NESTED_INSTRUCTIONS_LIMIT = 20;
// Bounds the walk on a large tree; dot-directories (.git, .worktrees,
// .devx-tmp) and node_modules are never entered, symlinks never followed.
const NESTED_WALK_MAX_DIRS = 5000;
const NESTED_WALK_MAX_DEPTH = 8;

/** Lists root-relative instruction files, or null when it cannot (not a git
 * repo, git unavailable) — the directory walk is used then. */
export type InstructionFileLister = (root: string) => Promise<string[] | null>;

const gitInstructionLister: InstructionFileLister = (root) =>
  gitOps.listFilesNamed(root, INSTRUCTION_FILES).catch(() => null);

// The listing runs on every coder turn; a large tree costs a few hundred ms.
// Keyed by workspace, kept briefly: a file added mid-task shows up within it.
const NESTED_LISTING_TTL_MS = 30_000;
const nestedListingCache = new Map<string, { at: number; files: string[] }>();

async function listedInstructionFiles(root: string, lister: InstructionFileLister): Promise<string[] | null> {
  const hit = nestedListingCache.get(root);
  if (hit && Date.now() - hit.at < NESTED_LISTING_TTL_MS) return hit.files;
  const files = await lister(root).catch(() => null);
  if (files === null) return null;
  if (nestedListingCache.size > 256) nestedListingCache.clear();
  nestedListingCache.set(root, { at: Date.now(), files });
  return files;
}

/** Root-relative paths of INSTRUCTION_FILES anywhere under `root`, minus
 * `skip`, breadth first. From git when the workspace is a repo (so ignored
 * build output, vendored code and fixtures stay out), else by walking. */
async function findNestedInstructionFiles(
  root: string,
  skip: Set<string>,
  lister: InstructionFileLister,
): Promise<{ paths: string[]; more: number }> {
  const listed = await listedInstructionFiles(root, lister);
  if (listed === null) return await walkNestedInstructionFiles(root, skip);
  const depth = (p: string) => p.split("/").length;
  const candidates = listed
    .filter((p) => {
      const segments = p.split("/");
      return (INSTRUCTION_FILES as readonly string[]).includes(segments[segments.length - 1]) &&
        !segments.some((s) => s.startsWith(".") || s === "node_modules" || s === "..") &&
        !skip.has(join(root, p));
    })
    .sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0));
  return {
    paths: candidates.slice(0, NESTED_INSTRUCTIONS_LIMIT),
    more: Math.max(0, candidates.length - NESTED_INSTRUCTIONS_LIMIT),
  };
}

async function walkNestedInstructionFiles(root: string, skip: Set<string>): Promise<{ paths: string[]; more: number }> {
  const paths: string[] = [];
  let more = 0;
  let visited = 0;
  let level = [root];
  for (let depth = 0; depth <= NESTED_WALK_MAX_DEPTH && level.length > 0; depth++) {
    const next: string[] = [];
    for (const dir of level) {
      if (++visited > NESTED_WALK_MAX_DIRS) return { paths, more };
      let entries: Deno.DirEntry[];
      try {
        entries = await Array.fromAsync(Deno.readDir(dir));
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      for (const e of entries) {
        const path = join(dir, e.name);
        if (e.isDirectory && !e.name.startsWith(".") && e.name !== "node_modules") next.push(path);
        if (!e.isFile || !(INSTRUCTION_FILES as readonly string[]).includes(e.name) || skip.has(path)) continue;
        if (paths.length < NESTED_INSTRUCTIONS_LIMIT) paths.push(relative(root, path));
        else more++;
      }
    }
    level = next;
  }
  return { paths, more };
}

/** Layered project instructions, like AGENTS.md discovery: every
 * INSTRUCTION_FILES entry present in each directory from `root` down to
 * `cwd`, root first, each under a heading with its root-relative path, cut at
 * `budget` bytes with a marker. Instruction files elsewhere in the tree are
 * listed by path only (capped), after the inlined ones, so the model reads
 * them before editing under their directory. undefined when no file exists. */
export async function readLayeredProjectInstructions(
  root: string,
  cwd: string = root,
  budget: number = PROJECT_INSTRUCTIONS_BUDGET,
  opts: { listFiles?: InstructionFileLister } = {},
): Promise<string | undefined> {
  const sections: string[] = [];
  const inlined = new Set<string>();
  for (const dir of rootToCwd(root, cwd)) {
    for (const name of INSTRUCTION_FILES) {
      const path = join(dir, name);
      inlined.add(path);
      const content = await readIfFile(path, root);
      if (content !== undefined) sections.push(`## ${relative(root, path)}\n${content.trimEnd()}`);
    }
  }
  const nested = await findNestedInstructionFiles(root, inlined, opts.listFiles ?? gitInstructionLister);
  if (nested.paths.length > 0) {
    const more = nested.more > 0 ? `\n- (${nested.more} more not listed)` : "";
    // Last: the header says later sections are more specific, and these are
    // the most specific of all (for the files under them).
    sections.push(
      `## Nested instruction files\nNot inlined. Each applies to the files under its directory and takes precedence over instructions from the directories above it (deeper wins); read it before editing files there.\n${
        nested.paths.map((p) => `- ${p}`).join("\n")
      }${more}`,
    );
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
