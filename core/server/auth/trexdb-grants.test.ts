import { assertEquals } from "jsr:@std/assert";

const DATABASE_URL = Deno.env.get("DATABASE_URL");
// deno-lint-ignore no-explicit-any
type Client = any;

/** Runs in a transaction that is always rolled back, so nothing here outlives the test. */
function dbTest(name: string, fn: (db: Client) => Promise<void>) {
  Deno.test({
    name,
    ignore: !DATABASE_URL,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const { pool } = await import("../db.ts");
      const db = await pool.connect();
      try {
        await db.query("BEGIN");
        await fn(db);
      } finally {
        await db.query("ROLLBACK");
        db.release();
      }
    },
  });
}

/** trexdb tables `role` holds any privilege on, column grants included. */
async function reachable(db: Client, role: string): Promise<string[]> {
  const { rows } = await db.query(
    `SELECT relname FROM pg_class
      WHERE relnamespace = 'trexdb'::regnamespace AND relkind IN ('r', 'p', 'v', 'm', 'f')
        AND (has_table_privilege($1, oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
             OR has_any_column_privilege($1, oid, 'SELECT, INSERT, UPDATE, REFERENCES'))
      ORDER BY relname COLLATE "C"`,
    [role],
  );
  return rows.map((r: { relname: string }) => r.relname);
}

// A table added here must have row level security with a policy for the signed-in user.
const SIGNED_IN_TABLES = [
  "account",
  "api_key",
  "dashboard",
  "database",
  "refresh_token",
  "role",
  "session",
  "sso_provider",
  "subscription",
  "user",
  "user_role",
];

dbTest("authenticated reaches only the trexdb tables whose policies serve it", async (db) => {
  assertEquals(await reachable(db, "authenticated"), SIGNED_IN_TABLES);
  const { rows } = await db.query(
    `SELECT relname FROM pg_class
      WHERE relnamespace = 'trexdb'::regnamespace AND relname = ANY($1) AND NOT relrowsecurity`,
    [SIGNED_IN_TABLES],
  );
  assertEquals(rows, []);
});

dbTest("anon reaches no trexdb table", async (db) => {
  assertEquals(await reachable(db, "anon"), []);
});

dbTest("service_role keeps the OIDC provider tables", async (db) => {
  const { rows } = await db.query(
    `SELECT bool_and(has_table_privilege('service_role', oid, 'SELECT')
                 AND has_table_privilege('service_role', oid, 'INSERT')
                 AND has_table_privilege('service_role', oid, 'UPDATE')
                 AND has_table_privilege('service_role', oid, 'DELETE')) AS ok, count(*)::int AS n
       FROM pg_class WHERE relnamespace = 'trexdb'::regnamespace AND relkind = 'r' AND relname LIKE 'oauth%'`,
  );
  assertEquals(rows, [{ ok: true, n: 7 }]);
});

dbTest("a new trexdb table is granted to service_role only", async (db) => {
  await db.query("CREATE TABLE trexdb.grants_probe (id SERIAL PRIMARY KEY)");
  const { rows } = await db.query(
    `SELECT r AS role, has_table_privilege(r, 'trexdb.grants_probe', 'SELECT, INSERT, UPDATE, DELETE') AS "table",
            has_sequence_privilege(r, 'trexdb.grants_probe_id_seq', 'USAGE, SELECT, UPDATE') AS "sequence"
       FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r`,
  );
  assertEquals(rows, [
    { role: "anon", table: false, sequence: false },
    { role: "authenticated", table: false, sequence: false },
    { role: "service_role", table: true, sequence: true },
  ]);
});

dbTest("authenticated reads but does not write sessions, refresh tokens and API keys", async (db) => {
  const { rows } = await db.query(
    `SELECT t AS "table", has_table_privilege('authenticated', t, 'SELECT') AS read,
            has_table_privilege('authenticated', t, 'INSERT, UPDATE, DELETE, TRUNCATE')
              OR has_any_column_privilege('authenticated', t, 'INSERT, UPDATE') AS write,
            has_table_privilege('service_role', t, 'UPDATE') AS service
       FROM unnest(ARRAY['trexdb.session', 'trexdb.refresh_token', 'trexdb.api_key']) t`,
  );
  assertEquals(rows, ["session", "refresh_token", "api_key"].map((t) => (
    { table: `trexdb.${t}`, read: true, write: false, service: true }
  )));
});
