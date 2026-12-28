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
