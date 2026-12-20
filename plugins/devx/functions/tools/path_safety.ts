// @ts-nocheck - Deno edge function
/**
 * Path safety utilities — prevents directory traversal attacks.
 * All tool file operations must use safeJoin() to resolve paths.
 */

import { basename, dirname, isAbsolute, join, resolve, relative } from "node:path";

/** Does `rel` (from path.relative) leave the directory it is relative to? */
function escapes(rel: string): boolean {
  return rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel);
}

/**
 * The real (symlink-free) location of `p`, which need not exist yet: the
 * longest existing prefix is resolved by the filesystem and the not-yet-
 * existing remainder appended to it. A path with no existing prefix at all
 * comes back unchanged.
 */
function realLocation(p: string): string {
  const tail: string[] = [];
  let cur = p;
  for (;;) {
    try {
      const real = Deno.realPathSync(cur);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return p;
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

/**
 * Safely join a base path with user-provided path segments.
 * Throws if the resulting path escapes the base directory.
 *
 * The first segment may be ABSOLUTE when it lies inside the base: a worktree
 * the coder made with EnterWorktree lives in `<workspace>/.worktrees/<name>`,
 * and the coder naturally addresses its files by the absolute path that tool
 * reported. Rejecting those outright left it unable to Edit/Write its own
 * worktree and falling back to shell heredocs. Anything outside the base —
 * lexically, or through a symlink — is still refused.
 */
export function safeJoin(basePath: string, ...paths: string[]): string {
  const resolvedBase = resolve(basePath);
  paths.forEach((p, i) => {
    if (!p || p.trim() === "") {
      throw new Error("Empty path segment not allowed");
    }
    // Reject home-relative, Windows drive letters, UNC — and absolute paths,
    // except a leading one that stays inside the base.
    const absolute = /^[/\\]/.test(p);
    const insideBase = i === 0 && isAbsolute(p) && !escapes(relative(resolvedBase, resolve(p)));
    if ((absolute && !insideBase) || /^~/.test(p) || /^[a-zA-Z]:/.test(p) || /^\\\\/.test(p)) {
      throw new Error(`Absolute or special paths not allowed: "${p}"`);
    }
  });

  const joined = isAbsolute(paths[0]) ? resolve(...paths) : resolve(join(basePath, ...paths));
  const rel = relative(resolvedBase, joined);

  // If the relative path starts with ".." we've escaped the base
  if (escapes(rel)) {
    throw new Error(`Path traversal detected: "${paths.join("/")}"`);
  }

  // .git holds executable configuration (hooks run on git operations; config
  // can set diff.external), so a model write there is code execution, not
  // data. git_identity.ts writes .git/devx.gitconfig via plain join(), not
  // safeJoin, so it is unaffected.
  if (rel.split(/[/\\]/).some((segment) => segment === ".git")) {
    throw new Error(`Refusing to write inside .git: "${paths.join("/")}"`);
  }

  // The checks above are lexical; a symlink inside the workspace can still
  // point anywhere (`ln -s / escape`, or at .git). Compare real locations too.
  const realRel = relative(realLocation(resolvedBase), realLocation(joined));
  if (escapes(realRel)) {
    throw new Error(`Path escapes the workspace through a symlink: "${paths.join("/")}"`);
  }
  if (realRel.split(/[/\\]/).some((segment) => segment === ".git")) {
    throw new Error(`Refusing to write inside .git: "${paths.join("/")}"`);
  }

  return joined;
}

/**
 * Validate that a resolved path is within the base directory.
 */
export function validatePath(basePath: string, fullPath: string): void {
  const resolvedBase = resolve(basePath);
  const resolvedFull = resolve(fullPath);
  const rel = relative(resolvedBase, resolvedFull);

  if (rel.startsWith("..") || rel.startsWith("/")) {
    throw new Error(`Path "${fullPath}" is outside workspace`);
  }
}

/** Directories excluded from searches and listings by default */
export const EXCLUDED_DIRS = new Set([
  "node_modules", ".git", "dist", "build", ".next", ".venv", "venv",
  "__pycache__", ".cache", ".turbo", ".nuxt", "coverage",
]);

/** Files excluded from searches by default */
export const EXCLUDED_FILES = new Set([
  "pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lockb",
]);
