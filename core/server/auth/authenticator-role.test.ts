import { assertEquals, assertRejects } from "jsr:@std/assert";
import pg from "pg";
import { applyAuthenticatorPassword } from "./authenticator-role.ts";
import { toAuthenticatorUrl } from "../lib/db-url.ts";

// Roles belong to the whole server, so the password is restored after each test.
const DATABASE_URL = Deno.env.get("DATABASE_URL");
const BUILT_IN = "authenticator_pass";

function dbTest(name: string, fn: (pool: pg.Pool) => Promise<void>) {
  Deno.test({
    name,
    ignore: !DATABASE_URL,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const pool = new pg.Pool({ connectionString: DATABASE_URL });
      try {
        await fn(pool);
      } finally {
        await applyAuthenticatorPassword(pool, BUILT_IN);
        await pool.end();
      }
    },
  });
}

/** The stored verifier, which changes with every ALTER ROLE ... PASSWORD. */
async function verifier(pool: pg.Pool): Promise<string> {
  return (await pool.query("SELECT rolpassword FROM pg_authid WHERE rolname = 'authenticator'")).rows[0].rolpassword;
}

/** null when the login succeeds, otherwise its SQLSTATE. */
async function login(password: string): Promise<string | null> {
  const client = new pg.Client({ connectionString: toAuthenticatorUrl(DATABASE_URL!, password) });
  try {
    await client.connect();
    return null;
  } catch (err) {
    return (err as { code: string }).code;
  } finally {
    await client.end().catch(() => {});
  }
}

dbTest("the configured password replaces the built-in one, whatever it contains", async (pool) => {
  const password = `it's "quo\\ted" $1 %s @/:`;
  await applyAuthenticatorPassword(pool, password);
  assertEquals(await login(password), null);
  assertEquals(await login(BUILT_IN), "28P01");
  await applyAuthenticatorPassword(pool, password);
  assertEquals(await login(password), null);
});

dbTest("nodes that boot together all succeed", async (pool) => {
  await Promise.all(Array.from({ length: 8 }, () => applyAuthenticatorPassword(pool, "shared")));
  assertEquals(await login("shared"), null);
});

dbTest("without a configured password the role is left alone", async (pool) => {
  const before = await verifier(pool);
  await applyAuthenticatorPassword(pool, "");
  assertEquals(await verifier(pool), before);
});

dbTest("a database user that may not alter the role gets a clear error", async (pool) => {
  const role = `plain_${crypto.randomUUID().slice(0, 8)}`;
  await pool.query(`CREATE ROLE ${role} LOGIN PASSWORD 'plain'`);
  const url = new URL(DATABASE_URL!);
  url.username = role;
  url.password = "plain";
  const plain = new pg.Pool({ connectionString: url.href });
  try {
    const before = await verifier(pool);
    await assertRejects(
      () => applyAuthenticatorPassword(plain, "configured"),
      Error,
      "could not apply TREX_AUTHENTICATOR_PASSWORD to the authenticator role",
    );
    assertEquals(await verifier(pool), before);
  } finally {
    await plain.end();
    await pool.query(`DROP ROLE ${role}`);
  }
});
