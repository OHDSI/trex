import { escapeSql } from "../lib/sql.ts";
import { waitForAttachedDatabase } from "../lib/db-wait.ts";
import { withTrexDb } from "../lib/trex-db.ts";

// import.meta.url points into the eszip's compile dir in the packaged image,
// so fall back to the on-disk copy (same as resolveAgentsRuntimeDir).
async function resolveMigrationsDir(): Promise<string> {
  const candidates = [
    new URL("./migrations", import.meta.url).pathname,
    `${Deno.cwd()}/core/server/realtime/migrations`,
  ];
  for (const c of candidates) {
    try {
      if ((await Deno.stat(c)).isDirectory) return c;
    } catch { /* try next candidate */ }
  }
  return candidates[0];
}

/**
 * Apply the vendored WALRUS realtime schema migrations.
 *
 * Mirrors Plugins.applyMigrations (core/server/plugin/plugin.ts): opens an
 * in-memory TrexDB connection, waits for the attached `_config` (Postgres)
 * catalog to appear — core/server is spawned before the host ATTACHes it — then
 * runs trex_migration_run_schema against the migrations directory. Idempotent:
 * trex_migration_run_schema tracks applied versions and the SQL itself is
 * re-runnable, so this is safe to call on every boot.
 */
export async function applyRealtimeMigrations(): Promise<void> {
  const dir = await resolveMigrationsDir();
  const ready = await withTrexDb("memory", (conn) => waitForAttachedDatabase(conn, "_config"));
  if (!ready) {
    throw new Error("realtime migrations: _config catalog not attached");
  }
  const sql =
    `SELECT version, name, status FROM trex_migration_run_schema('${escapeSql(dir)}', 'realtime', '_config')`;
  const result = await withTrexDb("memory", (conn) => conn.execute(sql, []));
  const rows = result?.rows || result || [];
  const failed = rows.filter((r: any) => (r.status ?? r[2]) === "failed");
  if (failed.length > 0) {
    throw new Error(`realtime migrations failed: ${JSON.stringify(failed)}`);
  }
  console.log(`realtime: ${rows.length} migration(s) checked`);
}
