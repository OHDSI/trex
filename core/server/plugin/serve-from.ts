// Dev-only "serve this function from my worktree copy" override.
//
// The devx coder edits a COPY of a platform plugin inside its git worktree under
// DEVX_WORKSPACE_DIR, while trex keeps serving the plugin from where it was
// registered (e.g. /usr/src/bundled-plugins/d2e-functions). Registering the copy
// as a second plugin is a no-op (the package name is already taken) and a
// different URL prefix would break the function's own routing on originalUrl.
// So instead a single request can ask to run against the copy:
//
//   x-devx-serve-from: <absolute path to the copy of the plugin's ROOT dir>
//
// The route, auth and request stay exactly as they are; only the worker's
// servicePath / import map / TREX_FUNCTION_PATH are remapped into the copy. The
// response then carries `x-devx-served-from: <dir>` so the caller can prove
// which code answered.
//
// Guard rails:
//  - Only when DEVX_HOT_RELOAD === "true" (dev stacks). Otherwise the header is
//    ignored and stripped, so production behaviour is unchanged.
//  - Only for authenticated requests (403 otherwise).
//  - The copy must resolve (realpath) inside realpath(DEVX_WORKSPACE_DIR), carry
//    a package.json with the SAME package name, and contain the mapped function
//    entry (and import map). Any failure is a 400 — never a silent fallback to
//    the deployed code, which a test would mistake for its own edit.

import { isAbsolute, join, normalize, relative, resolve, sep as SEPARATOR } from "node:path";

export const SERVE_FROM_HEADER = "x-devx-serve-from";
export const SERVED_FROM_HEADER = "x-devx-served-from";

export function serveFromEnabled(get: (k: string) => string | undefined = (k) => Deno.env.get(k)): boolean {
  return get("DEVX_HOT_RELOAD") === "true";
}

export function devxWorkspaceDir(get: (k: string) => string | undefined = (k) => Deno.env.get(k)): string {
  return get("DEVX_WORKSPACE_DIR") || "/tmp/devx-workspaces";
}

export interface ServeFromInput {
  /** Raw header value (undefined when absent). */
  header: string | string[] | undefined;
  /** DEVX_HOT_RELOAD === "true". */
  enabled: boolean;
  /** The request passed trex authentication (verified user or service role). */
  authenticated: boolean;
  /** DEVX_WORKSPACE_DIR. */
  workspaceDir: string;
  /** Registered plugin root (dir containing the plugin's package.json). */
  pluginRoot: string;
  /** Registered plugin package name (package.json `name`). */
  pluginName: string;
  /** Registered worker entry (normally `${pluginRoot}${fncfg.function}`). */
  servicePath: string;
  /** Registered import map path, a URL, or null. */
  importMapPath: string | null;
}

export type ServeFromResult =
  | { kind: "none" }
  | { kind: "error"; status: 400 | 403; error: string }
  | {
    kind: "override";
    /** Real path of the copy's root. */
    serveFrom: string;
    servicePath: string;
    importMapPath: string | null;
  };

function err(status: 400 | 403, error: string): ServeFromResult {
  return { kind: "error", status, error };
}

/** True when `child` equals `parent` or is beneath it (both absolute, normalized). */
export function isPathInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(".." + SEPARATOR);
}

async function realpathOrNull(p: string): Promise<string | null> {
  try {
    return await Deno.realPath(p);
  } catch {
    return null;
  }
}

// Map a path under the registered plugin root onto the same relative location
// under the copy, then require it to exist and stay inside the workspace.
async function mapIntoCopy(
  what: string,
  original: string,
  pluginRoot: string,
  serveFrom: string,
  wsReal: string,
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const rel = relative(resolve(pluginRoot), resolve(original));
  if (rel === "" || isAbsolute(rel) || rel === ".." || rel.startsWith(".." + SEPARATOR)) {
    return {
      ok: false,
      error: `${SERVE_FROM_HEADER}: the registered ${what} (${original}) is not under the plugin root ` +
        `(${pluginRoot}), so it cannot be mapped into the copy`,
    };
  }
  const mapped = join(serveFrom, rel);
  const mappedReal = await realpathOrNull(mapped);
  if (mappedReal === null) {
    return { ok: false, error: `${SERVE_FROM_HEADER}: ${what} not found in the copy: ${mapped}` };
  }
  if (!isPathInside(wsReal, mappedReal)) {
    return { ok: false, error: `${SERVE_FROM_HEADER}: ${what} in the copy resolves outside the devx workspace` };
  }
  return { ok: true, path: mapped };
}

/**
 * Decide whether (and how) a request overrides the code its function runs.
 * Pure apart from read-only filesystem checks; never throws.
 */
export async function resolveServeFrom(input: ServeFromInput): Promise<ServeFromResult> {
  const { header, enabled } = input;
  if (!enabled || header === undefined) return { kind: "none" };

  if (!input.authenticated) {
    return err(403, `${SERVE_FROM_HEADER} requires an authenticated request`);
  }

  if (Array.isArray(header)) {
    return err(400, `${SERVE_FROM_HEADER} must be a single absolute path`);
  }
  const raw = header.trim();
  if (raw === "") return err(400, `${SERVE_FROM_HEADER} is empty`);
  if (raw.includes("\0")) return err(400, `${SERVE_FROM_HEADER} contains a NUL byte`);
  if (!isAbsolute(raw)) return err(400, `${SERVE_FROM_HEADER} must be an absolute path, got: ${raw}`);
  if (raw.split(/[\\/]+/).includes("..")) {
    return err(400, `${SERVE_FROM_HEADER} must not contain '..' segments`);
  }

  const wsReal = await realpathOrNull(input.workspaceDir);
  if (wsReal === null) {
    return err(400, `${SERVE_FROM_HEADER}: devx workspace dir does not exist: ${input.workspaceDir}`);
  }
  const serveFrom = await realpathOrNull(normalize(raw));
  if (serveFrom === null) {
    return err(400, `${SERVE_FROM_HEADER}: directory does not exist: ${raw}`);
  }
  if (!isPathInside(wsReal, serveFrom) || serveFrom === wsReal) {
    return err(400, `${SERVE_FROM_HEADER}: ${raw} is not inside the devx workspace (${input.workspaceDir})`);
  }

  let pkgName: unknown;
  try {
    pkgName = JSON.parse(await Deno.readTextFile(join(serveFrom, "package.json")))?.name;
  } catch {
    return err(400, `${SERVE_FROM_HEADER}: no readable package.json in ${raw} (must point at the plugin's root dir)`);
  }
  if (pkgName !== input.pluginName) {
    return err(
      400,
      `${SERVE_FROM_HEADER}: package name mismatch — ${raw}/package.json is ` +
        `${JSON.stringify(pkgName)}, this route is served by ${JSON.stringify(input.pluginName)}`,
    );
  }

  const svc = await mapIntoCopy("function entry", input.servicePath, input.pluginRoot, serveFrom, wsReal);
  if (!svc.ok) return err(400, svc.error);

  let importMapPath: string | null = input.importMapPath;
  // Only filesystem import maps are remapped; URL/specifier maps (`r.imports`
  // containing ":") are location-independent and kept as registered.
  if (importMapPath && importMapPath.indexOf(":") < 0) {
    const im = await mapIntoCopy("import map", importMapPath, input.pluginRoot, serveFrom, wsReal);
    if (!im.ok) return err(400, im.error);
    importMapPath = im.path;
  }

  return { kind: "override", serveFrom, servicePath: svc.path, importMapPath };
}
