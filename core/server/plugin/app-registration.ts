// Runtime registration of devx apps: which directories may be registered and
// which apps an administrator has approved. The approval is stored as the app
// path it was given for (devx.apps.registered_path), so moving an app needs a
// new one.
import { isAbsolute, join } from "node:path";
import { devxWorkspaceDir, isPathInside } from "./serve-from.ts";

type Query = (sql: string, params?: unknown[]) => Promise<{ rows: { id: string; path: string }[] }>;

async function realPath(p: string): Promise<string | null> {
  try {
    return await Deno.realPath(p);
  } catch {
    return null;
  }
}

/** The real path of `dir` when it lies in one of `roots`; `null` when it does not exist. */
export async function resolveAppDir(
  dir: string,
  roots: string[] = [devxWorkspaceDir(), "/var/devx-workspaces"],
): Promise<{ dir: string; contained: boolean } | null> {
  const real = await realPath(dir);
  if (real === null) return null;
  for (const root of roots) {
    const realRoot = await realPath(root);
    if (realRoot !== null && isPathInside(realRoot, real)) return { dir: real, contained: true };
  }
  return { dir: real, contained: false };
}

/** Remember an administrator's registration so the app is served again after a restart. */
export async function approveApp(query: Query, dir: string, workspaceDir = devxWorkspaceDir()): Promise<void> {
  const { rows } = await query(`SELECT id, path FROM devx.apps WHERE path IS NOT NULL AND path != ''`);
  for (const row of rows) {
    if (await realPath(join(workspaceDir, row.path)) !== dir) continue;
    await query(`UPDATE devx.apps SET registered_path = path WHERE id = $1 AND path = $2`, [row.id, row.path]);
  }
}

/** Register every approved app at boot. Returns how many were registered. */
export async function registerApprovedApps(
  query: Query,
  register: (dir: string) => Promise<{ ok: boolean; error?: string }>,
  workspaceDir = devxWorkspaceDir(),
): Promise<number> {
  const { rows } = await query(
    `SELECT id, path FROM devx.apps WHERE path IS NOT NULL AND path != '' AND registered_path = path`,
  );
  let count = 0;
  for (const row of rows) {
    const app = isAbsolute(row.path) ? null : await resolveAppDir(join(workspaceDir, row.path), [workspaceDir]);
    if (!app?.contained) {
      if (app) console.warn(`devx app ${row.id} skipped: its directory is outside the devx workspace`);
      continue;
    }
    if (await realPath(join(app.dir, "package.json")) === null) continue;
    if ((await register(app.dir)).ok) count++;
  }
  return count;
}
