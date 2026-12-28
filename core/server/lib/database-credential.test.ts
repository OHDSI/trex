// Needs a Postgres with every core/schema migration applied:
//   CREDENTIAL_TEST_DATABASE_URL=postgres://... deno test -A lib/database-credential.test.ts
import { assertEquals, assertRejects, assertStringIncludes } from "jsr:@std/assert";

const url = Deno.env.get("CREDENTIAL_TEST_DATABASE_URL");
if (url) Deno.env.set("DATABASE_URL", url);

const PEM = (label: string, der: ArrayBuffer) =>
  `-----BEGIN ${label}-----\n${btoa(String.fromCharCode(...new Uint8Array(der)))}\n-----END ${label}-----`;

function dbTest(name: string, fn: (t: any) => Promise<void>) {
  Deno.test({
    name,
    ignore: !url,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const { pool } = await import("../db.ts");
      const { _setDekForTests } = await import("../auth/dek.ts");
      const { decryptSecret } = await import("../auth/crypto.ts");
      const lib = await import("./database-credential.ts");
      _setDekForTests(new Uint8Array(32).fill(7));
      const id = `db_${crypto.randomUUID().replaceAll("-", "")}`;
      await pool.query(
        `INSERT INTO trexdb.database (id, host, "databaseName") VALUES ($1, 'h', 'd')`,
        [id],
      );
      /** Rows as [username, userScope, password], decrypted; plaintext rows are marked. */
      const stored = async () => {
        const { rows } = await pool.query(
          `SELECT * FROM trexdb.database_credential WHERE "databaseId" = $1
            ORDER BY "userScope" NULLS FIRST, username`,
          [id],
        );
        return await Promise.all(rows.map(async (r: any) => [
          r.username,
          r.userScope,
          r.password_encrypted ? await decryptSecret(r.password_encrypted) : r.password && `plain:${r.password}`,
        ]));
      };
      const save = (creds: any[], opts?: any) =>
        lib.inTransaction(pool, (c) => lib.saveDatabaseCredentials(c, id, creds, opts));
      try {
        await fn({ pool, lib, id, stored, save });
      } finally {
        await pool.query(`DELETE FROM trexdb.database WHERE id = $1`, [id]);
      }
    },
  });
}

const callFunction = (pool: any, ...args: unknown[]) =>
  pool.query(`SELECT * FROM trexdb.save_database_credential($1, $2, $3, $4, $5)`, args);

dbTest("save_database_credential inserts, then updates the same scope", async ({ pool, id, stored }) => {
  await callFunction(pool, id, "u", "one", "Admin", null);
  await callFunction(pool, id, "u", "two", "Admin", "Internal");
  await callFunction(pool, id, "u", "three", "Read", null);
  assertEquals(await stored(), [["u", "Admin", "plain:two"], ["u", "Read", "plain:three"]]);
});

dbTest("save_database_credential keeps one row without a scope", async ({ pool, id, stored }) => {
  await Promise.all(["a", "b", "c", "d"].map((p) => callFunction(pool, id, "u", p, null, null)));
  await callFunction(pool, id, "u", "last", null, null);
  assertEquals(await stored(), [["u", null, "plain:last"]]);
  await assertRejects(() => callFunction(pool, id, "u", null, null, null), Error, "required");
});

dbTest("save_database_credential replaces an encrypted password", async ({ pool, lib, id, stored, save }) => {
  await save([{ username: "u", password: "old", userScope: "Admin" }]);
  await callFunction(pool, id, "u", "new", "Admin", null);
  assertEquals((await lib.loadDatabaseCredential(pool, id))?.password, "new");
  assertEquals(await lib.encryptPlaintextCredentials(pool, id), { found: 1, encrypted: 1 });
  assertEquals(await stored(), [["u", "Admin", "new"]]);
});

dbTest("only service_role may call save_database_credential", async ({ pool }) => {
  const { rows } = await pool.query(
    `SELECT r AS role, has_function_privilege(r, 'trexdb.save_database_credential(text,text,text,text,text)', 'EXECUTE') AS ok
       FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r`,
  );
  assertEquals(rows.map((r: any) => r.ok), [false, false, true]);
});

dbTest("the GraphQL mutation leaves an encrypted credential", async ({ id, stored }) => {
  const { createPostGraphile } = await import("../postgraphile.ts");
  const { grafast } = await import("postgraphile/grafast");
  const pgl = createPostGraphile(url!, ["trexdb"]);
  try {
    const run = async (scope: string | null, password: string) => {
      const { schema, resolvedPreset } = await pgl.getSchemaResult();
      const result: any = await grafast({
        schema,
        resolvedPreset,
        source: `mutation ($id: String!, $p: String!, $s: String) {
          saveDatabaseCredential(input: { pDatabaseId: $id, pUsername: "u", pPassword: $p, pUserScope: $s }) {
            result { username userScope }
          }
        }`,
        variableValues: { id, p: password, s: scope },
        requestContext: {
          req: { pgSettings: { role: "service_role", "app.user_role": "admin" } },
        } as any,
      });
      assertEquals(result.errors, undefined);
      return result.data.saveDatabaseCredential.result;
    };
    assertEquals({ ...(await run(null, "p1")) }, { username: "u", userScope: null });
    await run("Admin", "p2");
    await run("Admin", "p3");
    assertEquals(await stored(), [["u", null, "p1"], ["u", "Admin", "p3"]]);
  } finally {
    await pgl.release();
  }
});

dbTest("loadDatabaseCredential decrypts, prefers Admin and falls back to plaintext", async ({ pool, lib, id, save }) => {
  assertEquals(await lib.loadDatabaseCredential(pool, id), null);
  await callFunction(pool, id, "reader", "plain", "Read", null);
  assertEquals(await lib.loadDatabaseCredential(pool, id), { username: "reader", password: "plain" });
  await save([{ username: "owner", password: "secret", userScope: "Admin" }]);
  await save([{ username: "reader", password: "newer", userScope: "Read" }]);
  assertEquals(await lib.loadDatabaseCredential(pool, id), { username: "owner", password: "secret" });
});

dbTest("a save without a password keeps the stored one", async ({ stored, save }) => {
  await save([{ username: "u", password: "keep", userScope: "Admin" }]);
  await save([{ username: "u", userScope: "Admin" }], { replace: true });
  await save([{ username: "u", password: "", userScope: "Admin" }], { replace: true });
  assertEquals(await stored(), [["u", "Admin", "keep"]]);
  for (const change of [
    { username: "renamed", userScope: "Admin" },
    { username: "u", userScope: "Admin", serviceScope: "DataPlatform" },
    { username: "u", userScope: "Read" },
  ]) {
    await assertRejects(() => save([change], { replace: true }), Error, "Provide a password");
    assertEquals(await stored(), [["u", "Admin", "keep"]]);
  }
});

dbTest("replace takes over the same scopes and nothing else", async ({ stored, save }) => {
  const both = ["Admin", "Read"].map((userScope) => ({
    username: "old", password: "p", userScope, serviceScope: "Internal",
  }));
  await save([...both, { username: "other", password: "o", userScope: "Read", serviceScope: "DataPlatform" }], { replace: true });
  await save([{ username: "new", password: "n", userScope: "Admin", serviceScope: "Internal" }], { replace: true });
  assertEquals(await stored(), [["new", "Admin", "n"], ["old", "Read", "p"], ["other", "Read", "o"]]);
  await save([{ username: "second", password: "s", userScope: "Admin", serviceScope: "Internal" }]);
  assertEquals((await stored()).filter((r: any) => r[1] === "Admin").length, 2);
});

dbTest("a d2e credential is stored decrypted, and an unreadable one is an error", async ({ stored, save }) => {
  const { CredentialDecryptError, readD2eCredential } = await import("../d2e-compat/db-credential.ts");
  const keys = await crypto.subtle.generateKey(
    { name: "RSA-OAEP", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["encrypt", "decrypt"],
  );
  Deno.env.set("DB_CREDENTIALS__PRIVATE_KEY", PEM("PRIVATE KEY", await crypto.subtle.exportKey("pkcs8", keys.privateKey)));
  const salt = "c2FsdA==";
  const sealed = await crypto.subtle.encrypt({ name: "RSA-OAEP" }, keys.publicKey, new TextEncoder().encode(`pa${salt}ss`));
  const cred = {
    username: "u", salt, userScope: "Admin", serviceScope: "Internal",
    password: btoa(String.fromCharCode(...new Uint8Array(sealed))),
  };
  await save([await readD2eCredential(cred)], { replace: true });
  assertEquals(await stored(), [["u", "Admin", "pass"]]);

  const error = await assertRejects(
    () => readD2eCredential({ ...cred, password: btoa("x".repeat(256)) }),
    CredentialDecryptError,
  );
  assertStringIncludes(error.message, "Admin");
});

dbTest("PUT /trex/db/ changes nothing when a credential cannot be read", async ({ pool, id, stored, save }) => {
  const { mountD2eRoutes } = await import("../d2e-compat/routes.ts");
  const handlers: Record<string, any> = {};
  const app = new Proxy({}, {
    get: (_t, verb: string) => (path: string, ...fns: any[]) => {
      handlers[`${verb} ${path}`] = fns.at(-1);
    },
  });
  mountD2eRoutes(app as any);
  const put = async (body: unknown) => {
    const res = { code: 200, body: undefined as any };
    const reply: any = {
      status: (code: number) => (res.code = code, reply),
      json: (value: unknown) => void (res.body = value),
      send: (value: unknown) => void (res.body = value),
    };
    await handlers["put /trex/db/"]({ body }, reply);
    return res;
  };
  const host = async () =>
    (await pool.query(`SELECT host FROM trexdb.database WHERE id = $1`, [id])).rows[0].host;

  await save([{ username: "u", password: "p", userScope: "Admin", serviceScope: "Internal" }]);
  const unreadable = { username: "v", password: "bm8=", salt: "c2FsdA==", userScope: "Admin", serviceScope: "Internal" };
  const refused = await put({ id, host: "changed", credentials: [unreadable] });
  assertEquals(refused.code, 400);
  assertStringIncludes(refused.body.message, "Admin");
  assertEquals([await host(), await stored()], ["h", [["u", "Admin", "p"]]]);

  // The d2e details dialog and dataset service send no credentials at all.
  assertEquals((await put({ id, host: "changed" })).code, 200);
  assertEquals([await host(), await stored()], ["changed", [["u", "Admin", "p"]]]);
});

dbTest("the legacy registry migration skips only the unreadable credential", async ({ pool, id, stored }) => {
  const { migrateLegacyDatabaseRegistry } = await import("../d2e-compat/dbm-migrate.ts");
  await pool.query(`CREATE SCHEMA trex`);
  try {
    await pool.query(`CREATE TABLE trex.db (id text, host text, port int, name text, dialect text,
      vocab_schemas jsonb, db_extra jsonb, credentials jsonb)`);
    await pool.query(`INSERT INTO trex.db VALUES ($1, 'legacy', 5432, 'd', 'postgresql', NULL, NULL, $2)`, [
      id,
      JSON.stringify([
        { username: "u", password: "bm8=", salt: "c2FsdA==", userScope: "Admin" },
        { username: "r", password: "p", userScope: "Read" },
      ]),
    ]);
    await migrateLegacyDatabaseRegistry();
    assertEquals(await stored(), [["r", "Read", "p"]]);
  } finally {
    await pool.query(`DROP SCHEMA trex CASCADE`);
    await pool.query(`DELETE FROM trexdb.setting WHERE key = 'd2e_compat.legacyDbMigrated'`);
  }
});

dbTest("registry retries use fresh data and cannot downgrade unreadable ciphertext", async ({ lib }) => {
  await assertRejects(() => lib.recoverPassword("stale", "invalid"));
  assertEquals(await lib.recoverPassword("legacy", null), "legacy");
  const { registryPublisher } = await import("../d2e-compat/credential-sync.ts");
  const retries: (() => void)[] = [];
  const seen: number[] = [];
  let generation = 1;
  const publish = registryPublisher(
    () => Promise.resolve("written"),
    () => {
      seen.push(generation);
      return Promise.resolve(generation === 1 ? "failed" : "written");
    },
    (fn) => retries.push(fn),
  );
  assertEquals(await publish(), false);
  assertEquals(await publish(), false);
  assertEquals(retries.length, 1);
  generation++;
  retries[0]();
  assertEquals(await publish(), true);
  assertEquals(seen, [1, 1, 2, 2]);
});

dbTest("rotate Read independently and republish after restart", async ({ pool, id, save }) => {
  const { syncTrexDatabaseManager, getRegistrationEpoch } = await import("../d2e-compat/dbm-sync.ts");
  const { syncPrefectDatabaseCredentials } = await import("../d2e-compat/prefect-sync.ts");
  const { registryPublisher } = await import("../d2e-compat/credential-sync.ts");
  const host = globalThis as any;
  const before = host.Trex;
  const base = Deno.env.get("PREFECT_API_URL");
  const originalFetch = globalThis.fetch;
  let native: any;
  let flow: any;
  try {
    const manager = { setCredentials: (all: any[]) => native = all.find((d) => d.code === id) };
    host.Trex = { DatabaseManager: { getDatabaseManager: () => manager } };
    Deno.env.set("PREFECT_API_URL", "http://prefect.invalid");
    globalThis.fetch = (url, init) => {
      if (String(url).endsWith("/block_documents/")) {
        flow = JSON.parse(String(init?.body)).data.value.find((d: any) => d.databaseCode === id);
      }
      return Promise.resolve(Response.json(String(url).endsWith("/filter") ? [{ id: "schema" }] : { id: "type" }));
    };
    const publish = registryPublisher(syncTrexDatabaseManager, syncPrefectDatabaseCredentials, () => {});
    const epoch = getRegistrationEpoch();
    const read = { username: "both", userScope: "Read", serviceScope: "Internal" };
    await save([{ ...read, password: "first" }, { ...read, userScope: "Admin", password: "admin" }]);
    assertEquals(await publish(), true);
    assertEquals(flow.readPassword, "first");
    await save([{ ...read, password: "second" }], { replace: true });
    assertEquals(await publish(), true);
    assertEquals(getRegistrationEpoch(), epoch + 2);
    assertEquals(native.credentials.find((c: any) => c.userScope === "Read").password, "second");
    assertEquals([flow.readPassword, flow.adminPassword], ["second", "admin"]);
    native = flow = undefined;
    assertEquals(await registryPublisher(syncTrexDatabaseManager, syncPrefectDatabaseCredentials)(), true);
    assertEquals(flow.readPassword, "second");
    await pool.query(`UPDATE trexdb.database_credential SET password_encrypted = 'invalid'
      WHERE "databaseId" = $1 AND "userScope" = 'Read'`, [id]);
    assertEquals(await publish(), false);
    assertEquals(getRegistrationEpoch(), epoch + 3);
    assertEquals(flow.readPassword, "second");
  } finally {
    globalThis.fetch = originalFetch;
    if (before === undefined) delete host.Trex;
    else host.Trex = before;
    if (base === undefined) Deno.env.delete("PREFECT_API_URL");
    else Deno.env.set("PREFECT_API_URL", base);
  }
});
