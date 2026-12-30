import { assert, assertEquals, assertRejects } from "jsr:@std/assert";
import pg from "pg";
import { applyAuthenticatorPassword, resolveAuthenticatorPassword } from "./authenticator-role.ts";
import { authenticatorPassword, setResolvedAuthenticatorPassword, toAuthenticatorUrl } from "../lib/db-url.ts";
import { _resetRootKeyCache } from "./keys.ts";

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
        setResolvedAuthenticatorPassword(undefined);
        await pool.query("ALTER ROLE authenticator RESET trex.authenticator_version");
        await pool.query("COMMENT ON ROLE authenticator IS NULL");
        await pool.query("ALTER ROLE authenticator PASSWORD 'authenticator_pass'");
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
    const err = await assertRejects(
      () => applyAuthenticatorPassword(plain, "configured"),
      Error,
      "could not apply TREX_AUTHENTICATOR_PASSWORD to the authenticator role",
    );
    // Postgres's own reason, and the hint that applies to it.
    assert(err.message.includes("permission denied"), err.message);
    assert(err.message.includes("WITH ADMIN OPTION"), err.message);
    assertEquals(await verifier(pool), before);
  } finally {
    await plain.end();
    await pool.query(`DROP ROLE ${role}`);
  }
});

dbTest("rotation survives restarts and rejects stale replicas", async (pool) => {
  const key = "TREX_AUTHENTICATOR_VERSION";
  const previous = Deno.env.get(key);
  try {
    Deno.env.set(key, "1");
    await applyAuthenticatorPassword(pool, "initial");
    const before = await verifier(pool);
    await applyAuthenticatorPassword(pool, "initial");
    assertEquals(await verifier(pool), before);
    await assertRejects(() => applyAuthenticatorPassword(pool, "changed"));
    Deno.env.set(key, "2");
    await applyAuthenticatorPassword(pool, "changed");
    Deno.env.set(key, "1");
    await assertRejects(() => applyAuthenticatorPassword(pool, "initial"));
    assertEquals(await login("initial"), "28P01");
    assertEquals(await login("changed"), null);
  } finally {
    if (previous === undefined) Deno.env.delete(key);
    else Deno.env.set(key, previous);
  }
});

/** Run with these variables set (undefined deletes one), restoring them afterwards. */
async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>) {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, Deno.env.get(k)]));
  const apply = (v: Record<string, string | undefined>) => {
    for (const [k, value] of Object.entries(v)) value === undefined ? Deno.env.delete(k) : Deno.env.set(k, value);
    _resetRootKeyCache();
  };
  apply(vars);
  try {
    await fn();
  } finally {
    apply(before);
  }
}

const ROOT_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const UNCONFIGURED = { TREX_AUTHENTICATOR_PASSWORD: undefined, TREX_AUTHENTICATOR_VERSION: undefined };

dbTest("without a configured password the role gets one derived from the root key", async (pool) => {
  await withEnv({ ...UNCONFIGURED, TREX_ROOT_KEY: ROOT_KEY }, async () => {
    await resolveAuthenticatorPassword(pool);
    const derived = authenticatorPassword();
    assert(/^[0-9a-f]{64}$/.test(derived ?? ""), `unexpected derived password: ${derived}`);
    await applyAuthenticatorPassword(pool);
    assertEquals(await login(derived!), null);
    assertEquals(await login(BUILT_IN), "28P01");
    // Every node and every restart derives the same password.
    await resolveAuthenticatorPassword(pool);
    assertEquals(authenticatorPassword(), derived);
    await applyAuthenticatorPassword(pool);
    assertEquals(await login(derived!), null);
  });
});

dbTest("a configured password is used instead of the derived one", async (pool) => {
  await withEnv({ TREX_AUTHENTICATOR_PASSWORD: "configured", TREX_AUTHENTICATOR_VERSION: undefined, TREX_ROOT_KEY: ROOT_KEY }, async () => {
    await resolveAuthenticatorPassword(pool);
    assertEquals(authenticatorPassword(), "configured");
  });
});

dbTest("a database user that may not alter the role keeps the built-in password instead of failing", async (pool) => {
  const role = `plain_${crypto.randomUUID().slice(0, 8)}`;
  await pool.query(`CREATE ROLE ${role} LOGIN PASSWORD 'plain'`);
  const url = new URL(DATABASE_URL!);
  url.username = role;
  url.password = "plain";
  const plain = new pg.Pool({ connectionString: url.href });
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
  try {
    await withEnv({ ...UNCONFIGURED, TREX_ROOT_KEY: ROOT_KEY }, async () => {
      const before = await verifier(pool);
      await resolveAuthenticatorPassword(plain);
      assertEquals(authenticatorPassword(), undefined);
      await applyAuthenticatorPassword(plain);
      assertEquals(await verifier(pool), before);
      assert(warnings.some((w) => w.includes("keeps its built-in password")), warnings.join("\n"));
    });
  } finally {
    console.warn = warn;
    await plain.end();
    await pool.query(`DROP ROLE ${role}`);
  }
});

/** Run fn with a pool for a fresh role of these attributes, as managed Postgres gives its admin. */
async function withRole(pool: pg.Pool, attributes: string, setup: (role: string) => Promise<void>, fn: (p: pg.Pool) => Promise<void>) {
  const role = `managed_${crypto.randomUUID().slice(0, 8)}`;
  await pool.query(`CREATE ROLE ${role} LOGIN ${attributes} PASSWORD 'managed'`);
  const url = new URL(DATABASE_URL!);
  url.username = role;
  url.password = "managed";
  const managed = new pg.Pool({ connectionString: url.href });
  try {
    await setup(role);
    await fn(managed);
  } finally {
    await managed.end();
    await pool.query(`DROP ROLE ${role}`);
  }
}

dbTest("an admin without superuser, as on Azure, can set and rotate the password", async (pool) => {
  await withRole(pool, "CREATEROLE", (role) => pool.query(`GRANT authenticator TO ${role} WITH ADMIN OPTION`).then(() => {}), async (managed) => {
    const key = "TREX_AUTHENTICATOR_VERSION";
    const previous = Deno.env.get(key);
    try {
      Deno.env.set(key, "1");
      await applyAuthenticatorPassword(managed, "initial");
      assertEquals(await login("initial"), null);
      Deno.env.set(key, "2");
      await applyAuthenticatorPassword(managed, "changed");
      assertEquals(await login("changed"), null);
      Deno.env.set(key, "1");
      await assertRejects(() => applyAuthenticatorPassword(managed, "initial"));
      // The version lives in the role's comment, not in a role setting.
      const { rows } = await pool.query(
        "SELECT shobj_description(oid, 'pg_authid') AS comment, rolconfig FROM pg_roles WHERE rolname = 'authenticator'",
      );
      assertEquals([rows[0].comment, rows[0].rolconfig], ["trex.authenticator_version=2", null]);
    } finally {
      if (previous === undefined) Deno.env.delete(key);
      else Deno.env.set(key, previous);
    }
  });
});

dbTest("a version stored as a role setting by an earlier trex still counts", async (pool) => {
  const key = "TREX_AUTHENTICATOR_VERSION";
  const previous = Deno.env.get(key);
  try {
    await pool.query("ALTER ROLE authenticator PASSWORD 'second'");
    await pool.query("ALTER ROLE authenticator SET trex.authenticator_version = '2'");
    Deno.env.set(key, "1");
    await assertRejects(() => applyAuthenticatorPassword(pool, "first"), Error, "Stale authenticator version");
    Deno.env.set(key, "2");
    await applyAuthenticatorPassword(pool, "second");
    Deno.env.set(key, "3");
    await applyAuthenticatorPassword(pool, "third");
    assertEquals(await login("third"), null);
  } finally {
    if (previous === undefined) Deno.env.delete(key);
    else Deno.env.set(key, previous);
  }
});
