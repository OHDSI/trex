/** The part of a Trex.TrexDB handle that short-lived callers use. */
export interface TrexDbHandle {
  execute: (sql: string, params: unknown[]) => Promise<any>;
}

/**
 * Run `fn` with one engine session and release it afterwards. A handle that is
 * never closed keeps its session leased, so open handles only through here.
 *
 * Temp tables, USE, SET and transactions end with `fn`. Attached databases,
 * secrets and loaded extensions belong to the engine and stay.
 */
export async function withTrexDb<T>(
  name: string,
  fn: (conn: TrexDbHandle) => Promise<T>,
): Promise<T> {
  const conn = new (globalThis as any).Trex.TrexDB(name);
  try {
    return await fn(conn);
  } finally {
    try {
      conn.close();
    } catch (e) {
      // Not rethrown: it would replace the result or error of `fn`.
      console.error(`Failed to close engine session: ${e instanceof Error ? e.message : e}`);
    }
  }
}

/** Bounds how long one Databricks statement may block: 30s for a stopped
 *  warehouse to start, two 15s requests for an unreachable host. Same values as
 *  in plugins/runtime/ext/trex/js/redact.js. */
export const DATABRICKS_LIMITS = {
  dbx_statement_timeout_ms: 30_000,
  dbx_http_timeout_ms: 15_000,
  dbx_http_retries: 1,
} as const;

/** Run a listing over every attached catalog (duckdb_tables(), duckdb_schemas()).
 *  An attached Databricks source loads its metadata from the warehouse then,
 *  which has no time limit by default. */
export function listAllCatalogs(sql: string): Promise<any> {
  return withTrexDb("memory", async (conn) => {
    const found = await conn.execute("SELECT 1 FROM duckdb_databases() WHERE type = 'databricks' LIMIT 1", []);
    if ((found?.rows ?? found ?? []).length > 0) {
      for (const [key, value] of Object.entries(DATABRICKS_LIMITS)) {
        await conn.execute(`SET ${key} = ${value}`, []);
      }
    }
    return await conn.execute(sql, []);
  });
}
