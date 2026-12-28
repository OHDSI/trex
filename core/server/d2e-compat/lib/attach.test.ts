import { assertEquals, assertRejects } from "jsr:@std/assert";
import {
  bigqueryCredentialsFromRow,
  bigquerySecretSql,
  databricksExtrasFromRow,
  ensureCacheAttached,
  ensureSourceAttached,
  extraFields,
  hanaExtrasFromRow,
  MAX_ATTACH_IDS,
  normalizeCacheDir,
  normalizeDialect,
  parseAttachBody,
  redactSecrets,
  removeGoogleCredentials,
  snowflakeExtrasFromRow,
  writeGoogleCredentials,
  type SourceCredential,
} from "./attach.ts";
// Test-only import: the native builder ships in the trex binary, not in the core eszip.
import { buildDatabricksAttachSql } from "../../../../plugins/runtime/ext/trex/js/redact.js";

function captureSql(c: SourceCredential): Promise<string[]> {
  const calls: string[] = [];
  const exec = (sql: string) => {
    calls.push(sql);
    return sql.startsWith("SELECT current_setting") ? [{ v: 0 }] : [];
  };
  return ensureSourceAttached(c, { exec }).then(() => calls);
}

const SA_KEY = {
  type: "service_account",
  project_id: "my-proj",
  private_key: "-----BEGIN PRIVATE KEY-----\nMII\n-----END PRIVATE KEY-----\n",
  client_email: "svc@my-proj.iam.gserviceaccount.com",
};

const bqBase: SourceCredential = {
  id: "bq",
  dialect: "bigquery",
  host: "my-proj",
  name: "my_dataset",
  adminUsername: "",
  adminPassword: "",
  googleCredentials: SA_KEY,
};

const BQ_SECRET = bigquerySecretSql("bq", "my-proj", SA_KEY);

Deno.test("bigquery creates a project-scoped secret, then attaches with it", async () => {
  assertEquals(await captureSql(bqBase), [
    BQ_SECRET,
    "ATTACH IF NOT EXISTS 'project=my-proj dataset=my_dataset' AS bq__srcdb (TYPE bigquery, SECRET bq__srcdb_secret, READ_ONLY)",
  ]);
});

Deno.test("bigquery with blank dataset attaches project-level (all schemas)", async () => {
  assertEquals(
    (await captureSql({ ...bqBase, name: "" }))[1],
    "ATTACH IF NOT EXISTS 'project=my-proj' AS bq__srcdb (TYPE bigquery, SECRET bq__srcdb_secret, READ_ONLY)",
  );
});

Deno.test("bigquery with whitespace-only dataset attaches project-level", async () => {
  assertEquals(
    (await captureSql({ ...bqBase, name: "   " }))[1],
    "ATTACH IF NOT EXISTS 'project=my-proj' AS bq__srcdb (TYPE bigquery, SECRET bq__srcdb_secret, READ_ONLY)",
  );
});

Deno.test("bigquery quote-escapes interpolated values", async () => {
  assertEquals(
    (await captureSql({ ...bqBase, host: "pro'j", name: "da'ta" }))[1],
    "ATTACH IF NOT EXISTS 'project=pro''j dataset=da''ta' AS bq__srcdb (TYPE bigquery, SECRET bq__srcdb_secret, READ_ONLY)",
  );
});

Deno.test("bigquerySecretSql quote-escapes the key and the project", () => {
  const sql = bigquerySecretSql("bq", "pro'j", { ...SA_KEY, client_email: "o'brien@x" });
  assertEquals(sql.startsWith("CREATE OR REPLACE SECRET bq__srcdb_secret (TYPE bigquery, SERVICE_ACCOUNT_JSON '"), true);
  assertEquals(sql.includes("SCOPE 'bq://pro''j'"), true);
  assertEquals(sql.includes("o''brien@x"), true);
});

Deno.test("bigquery attach never touches the filesystem", async () => {
  // CI runs this file without GOOGLE_APPLICATION_CREDENTIALS and without /usr/src/data.
  const before = Deno.env.get("GOOGLE_APPLICATION_CREDENTIALS");
  Deno.env.set("GOOGLE_APPLICATION_CREDENTIALS", "/nonexistent-dir/key.json");
  try {
    await captureSql(bqBase);
  } finally {
    if (before === undefined) Deno.env.delete("GOOGLE_APPLICATION_CREDENTIALS");
    else Deno.env.set("GOOGLE_APPLICATION_CREDENTIALS", before);
  }
});

Deno.test("redactSecrets strips an inline service-account key", () => {
  const out = redactSecrets(`Invalid Input Error: failed: ${BQ_SECRET}`);
  assertEquals(out.includes("BEGIN PRIVATE KEY"), false);
  assertEquals(out.includes("SERVICE_ACCOUNT_JSON '[REDACTED]'"), true);
});

Deno.test("bigquery without a service-account key refuses to attach", async () => {
  await assertRejects(
    () => ensureSourceAttached({ ...bqBase, googleCredentials: undefined }, { exec: () => {} }),
    Error,
    "no service-account key",
  );
});

Deno.test("bigqueryCredentialsFromRow unwraps the Internal wrapper", () => {
  assertEquals(bigqueryCredentialsFromRow({ Internal: SA_KEY }), SA_KEY);
});

Deno.test("bigqueryCredentialsFromRow returns undefined for an empty/unconfigured row", () => {
  assertEquals(bigqueryCredentialsFromRow({}), undefined);
  assertEquals(bigqueryCredentialsFromRow({ Internal: {} }), undefined);
  assertEquals(bigqueryCredentialsFromRow(null), undefined);
});

Deno.test("bigqueryCredentialsFromRow parses a JSON-string extra column", () => {
  assertEquals(bigqueryCredentialsFromRow(JSON.stringify({ Internal: SA_KEY })), SA_KEY);
});

Deno.test("bigqueryCredentialsFromRow ignores an extra that is not a service-account key", () => {
  assertEquals(bigqueryCredentialsFromRow({ Internal: { sslmode: "require" } }), undefined);
  assertEquals(bigqueryCredentialsFromRow({ Internal: { type: "service_account" } }), undefined);
});

Deno.test("snowflakeExtrasFromRow reads the portal's Internal wrapper", () => {
  assertEquals(
    snowflakeExtrasFromRow({ Internal: { warehouse: "WH", privateKey: "PEM" } }).warehouse,
    "WH",
  );
  assertEquals(
    snowflakeExtrasFromRow(JSON.stringify({ Internal: { privateKey: "PEM" } })).privateKey,
    "PEM",
  );
});

Deno.test("extraFields keeps reading an unwrapped legacy row", () => {
  assertEquals(extraFields({ warehouse: "WH" }), { warehouse: "WH" });
  assertEquals(extraFields({ Internal: {}, warehouse: "WH" }), { Internal: {}, warehouse: "WH" });
  assertEquals(extraFields("not json"), {});
  assertEquals(extraFields(null), {});
});

// PR #2835: the HANA boot block attaches a `${code}_cache` catalog and creates
// the .db file if it is missing.
Deno.test("cache attach with createDbFileIfMissing attaches the _cache catalog", async () => {
  const calls: string[] = [];
  await ensureCacheAttached("myds_cache", {
    cacheDir: "/usr/src/data/cache",
    createDbFileIfMissing: true,
    exec: (sql) => {
      calls.push(sql);
    },
  });
  assertEquals(calls, [
    "ATTACH IF NOT EXISTS '/usr/src/data/cache/myds_cache.db' AS myds_cache",
  ]);
});

Deno.test("cache attach without the flag skips a missing file", async () => {
  const calls: string[] = [];
  await ensureCacheAttached("myds_cache", {
    cacheDir: "/nonexistent-cache-dir-xyz",
    exec: (sql) => {
      calls.push(sql);
    },
  });
  assertEquals(calls, []);
});

Deno.test("parseAttachBody accepts cache and connection ids", () => {
  assertEquals(parseAttachBody({ cacheIds: ["cache_a"], connectionIds: ["source_a"] }), {
    cacheIds: ["cache_a"],
    connectionIds: ["source_a"],
  });
});

Deno.test("parseAttachBody defaults the absent field to an empty array", () => {
  // The production call shape: one cacheId, no connectionIds.
  assertEquals(parseAttachBody({ cacheIds: ["cache_a"] }), {
    cacheIds: ["cache_a"],
    connectionIds: [],
  });
});

Deno.test("parseAttachBody rejects missing fields, wrong types, and malformed ids", () => {
  // Each case asserts the MESSAGE, so a TypeError from a coding mistake (e.g. a
  // sparse array reaching isValidIdentifier) can't masquerade as validation.
  const cases: Array<[unknown, string]> = [
    [{}, "request body must include cacheIds or connectionIds"],
    [null, "request body must be an object"],
    [[], "request body must be an object"],
    ["cache_a", "request body must be an object"],
    [{ cacheIds: "cache_a" }, "cacheIds must be an array of strings"],
    [{ cacheIds: [1] }, "cacheIds[0] must be a string"],
    [{ cacheIds: ["a", undefined] }, "cacheIds[1] must be a string"],
    [{ cacheIds: ["bad-id"] }, 'invalid cacheIds entry "bad-id"'],
    [{ connectionIds: [""] }, 'invalid connectionIds entry ""'],
    [{ cacheIds: ["../etc/passwd"] }, "invalid cacheIds entry"],
    [{ cacheIds: ["a' AS x"] }, "invalid cacheIds entry"],
    // Both lists empty attaches nothing; answering 200 would look like success.
    [{ cacheIds: [] }, "cacheIds and connectionIds are both empty"],
    [{ cacheIds: null }, "cacheIds and connectionIds are both empty"],
    [{ cacheIds: [], connectionIds: [] }, "cacheIds and connectionIds are both empty"],
  ];
  for (const [body, expected] of cases) {
    let message = "<did not throw>";
    try {
      parseAttachBody(body);
    } catch (e) {
      assertEquals(e instanceof Error, true, `${JSON.stringify(body)} threw a non-Error`);
      message = (e as Error).message;
    }
    assertEquals(
      message.includes(expected),
      true,
      `body ${JSON.stringify(body)}: expected "${expected}", got "${message}"`,
    );
  }
});

Deno.test("parseAttachBody enforces the length reservations per field", () => {
  const cache128 = "c".repeat(128);
  const conn121 = "s".repeat(121);
  assertEquals(parseAttachBody({ cacheIds: [cache128] }).cacheIds, [cache128]);
  // `${id}__srcdb` must still fit in 128 chars.
  assertEquals(parseAttachBody({ connectionIds: [conn121] }).connectionIds, [conn121]);
  for (const body of [{ cacheIds: ["c".repeat(129)] }, { connectionIds: ["s".repeat(122)] }]) {
    let threw = false;
    try {
      parseAttachBody(body);
    } catch {
      threw = true;
    }
    assertEquals(threw, true, `${JSON.stringify(body).slice(0, 40)} should be rejected`);
  }
});

Deno.test("parseAttachBody dedupes and caps the number of ids", () => {
  assertEquals(parseAttachBody({ cacheIds: ["a", "a", "b", "a"] }).cacheIds, ["a", "b"]);
  let message = "<did not throw>";
  try {
    parseAttachBody({ cacheIds: Array.from({ length: MAX_ATTACH_IDS + 1 }, (_, i) => `c_${i}`) });
  } catch (e) {
    message = (e as Error).message;
  }
  assertEquals(message.includes(`max ${MAX_ATTACH_IDS} per request`), true, message);
});

Deno.test("normalizeDialect maps the stored spelling onto the attach branches", () => {
  // trexdb.database.dialect defaults to "postgresql"; ensureSourceAttached
  // matches "postgres". Mirrors nativeDialect()/flowDialect().
  assertEquals(normalizeDialect("postgresql"), "postgres");
  assertEquals(normalizeDialect("PostgreSQL"), "postgres");
  assertEquals(normalizeDialect("  postgres  "), "postgres");
  assertEquals(normalizeDialect("hana"), "hana");
  assertEquals(normalizeDialect(null), "");
  assertEquals(normalizeDialect(undefined), "");
});

Deno.test("a postgresql source attaches instead of being silently skipped", async () => {
  const calls = await captureSql({
    id: "pg",
    dialect: "postgresql", // the value the schema and POST /trex/db/ actually store
    host: "db",
    port: 5432,
    name: "app",
    adminUsername: "u",
    adminPassword: "p",
  });
  assertEquals(calls, [
    "CREATE OR REPLACE SECRET pg__srcdb_secret (TYPE postgres, PASSWORD 'p')",
    "ATTACH IF NOT EXISTS 'host=db port=5432 dbname=app user=u' AS pg__srcdb (TYPE postgres, SECRET pg__srcdb_secret)",
    "DROP SECRET IF EXISTS pg__srcdb_secret",
  ]);
});

Deno.test("a postgres source's secret is dropped when its ATTACH fails", async () => {
  const calls: string[] = [];
  const exec = (sql: string) => {
    calls.push(sql);
    if (sql.startsWith("ATTACH")) throw new Error("connection refused");
  };
  await assertRejects(() =>
    ensureSourceAttached(
      { id: "pg", dialect: "postgres", host: "db", port: 5432, name: "app", adminUsername: "u", adminPassword: "p" },
      { exec },
    )
  );
  assertEquals(calls.at(-1), "DROP SECRET IF EXISTS pg__srcdb_secret");
});

Deno.test("ensureSourceAttached reports whether it attached anything", async () => {
  const pg: SourceCredential = {
    id: "pg",
    dialect: "postgresql",
    host: "db",
    port: 5432,
    name: "app",
    adminUsername: "u",
    adminPassword: "p",
  };
  assertEquals(await ensureSourceAttached(pg, { exec: () => {} }), true);
  assertEquals(await ensureSourceAttached({ ...pg, dialect: "oracle" }, { exec: () => {} }), false);
});

Deno.test("ensureSourceAttached attaches HANA as a read-only hana catalog", async () => {
  const hana: SourceCredential = {
    id: "hanadb",
    dialect: "hana",
    host: "hana.example",
    port: 39041,
    name: "HXE",
    adminUsername: "ADMIN",
    adminPassword: "p'w",
  };
  const secret = (url: string) => `SELECT * FROM trex_hana_create_secret('hanadb__srcdb_secret', url = '${url}')`;
  assertEquals(await captureSql(hana), [
    secret("hdbsql://ADMIN:p''w@hana.example:39041/HXE?db=HXE"),
    "ATTACH IF NOT EXISTS 'hdbsql://ADMIN@hana.example:39041/HXE?db=HXE' AS hanadb__srcdb (TYPE hana, SECRET 'hanadb__srcdb_secret')",
  ]);
  assertEquals(
    await captureSql({ ...hana, ...hanaExtrasFromRow({ Internal: { encrypt: "true", validateCertificate: false } }) }),
    [
      secret("hdbsqls://ADMIN:p''w@hana.example:39041/HXE?db=HXE&insecure_omit_server_certificate_check"),
      "ATTACH IF NOT EXISTS 'hdbsqls://ADMIN@hana.example:39041/HXE?db=HXE&insecure_omit_server_certificate_check' AS hanadb__srcdb (TYPE hana, SECRET 'hanadb__srcdb_secret')",
    ],
  );
  assertEquals(
    await captureSql({ ...hana, ...hanaExtrasFromRow({ useTLS: true }) }),
    [
      secret("hdbsqls://ADMIN:p''w@hana.example:39041/HXE?db=HXE"),
      "ATTACH IF NOT EXISTS 'hdbsqls://ADMIN@hana.example:39041/HXE?db=HXE' AS hanadb__srcdb (TYPE hana, SECRET 'hanadb__srcdb_secret')",
    ],
  );
});

Deno.test("ensureSourceAttached limits a HANA catalog to the schemas in extra.schemas", async () => {
  const hana: SourceCredential = {
    id: "hanadb",
    dialect: "hana",
    host: "hana.example",
    port: 39041,
    name: "HXE",
    adminUsername: "ADMIN",
    adminPassword: "pw",
  };
  const url = "hdbsql://ADMIN@hana.example:39041/HXE?db=HXE";
  const secret =
    "SELECT * FROM trex_hana_create_secret('hanadb__srcdb_secret', url = 'hdbsql://ADMIN:pw@hana.example:39041/HXE?db=HXE')";
  assertEquals(
    await captureSql({ ...hana, ...hanaExtrasFromRow({ Internal: { schemas: " CDM , VOCAB,,O'B" } }) }),
    [secret, `ATTACH IF NOT EXISTS '${url}' AS hanadb__srcdb (TYPE hana, SECRET 'hanadb__srcdb_secret', SCHEMAS 'CDM,VOCAB,O''B')`],
  );
  assertEquals(
    await captureSql({ ...hana, ...hanaExtrasFromRow({ schemas: ["CDM", " ", "CDM", 7] }) }),
    [secret, `ATTACH IF NOT EXISTS '${url}' AS hanadb__srcdb (TYPE hana, SECRET 'hanadb__srcdb_secret', SCHEMAS 'CDM')`],
  );
  assertEquals(hanaExtrasFromRow({ schemas: " , " }).hanaSchemas, undefined);
  assertEquals(
    await withHanaWritableEnv(
      "true",
      () => captureSql({ ...hana, ...hanaExtrasFromRow({ schemas: "CDM" }) }),
    ),
    [secret, `ATTACH IF NOT EXISTS '${url}' AS hanadb__srcdb (TYPE hana, SECRET 'hanadb__srcdb_secret', SCHEMAS 'CDM', WRITABLE true)`],
  );
});

async function withHanaWritableEnv<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const prev = Deno.env.get("TREX_HANA_WRITABLE");
  if (value === undefined) Deno.env.delete("TREX_HANA_WRITABLE");
  else Deno.env.set("TREX_HANA_WRITABLE", value);
  try {
    return await fn();
  } finally {
    if (prev === undefined) Deno.env.delete("TREX_HANA_WRITABLE");
    else Deno.env.set("TREX_HANA_WRITABLE", prev);
  }
}

Deno.test("HANA ATTACH adds WRITABLE true only when TREX_HANA_WRITABLE is exactly true", async () => {
  const hana: SourceCredential = {
    id: "hanadb",
    dialect: "hana",
    host: "hana.example",
    port: 39041,
    name: "HXE",
    adminUsername: "ADMIN",
    adminPassword: "pw",
  };
  const url = "hdbsql://ADMIN@hana.example:39041/HXE?db=HXE";
  const secret =
    "SELECT * FROM trex_hana_create_secret('hanadb__srcdb_secret', url = 'hdbsql://ADMIN:pw@hana.example:39041/HXE?db=HXE')";
  const readOnly = `ATTACH IF NOT EXISTS '${url}' AS hanadb__srcdb (TYPE hana, SECRET 'hanadb__srcdb_secret')`;
  assertEquals(await withHanaWritableEnv(undefined, () => captureSql(hana)), [secret, readOnly]);
  for (const v of ["false", "TRUE", "1", ""]) {
    assertEquals(await withHanaWritableEnv(v, () => captureSql(hana)), [secret, readOnly]);
  }
  assertEquals(await withHanaWritableEnv("true", () => captureSql(hana)), [
    secret,
    `ATTACH IF NOT EXISTS '${url}' AS hanadb__srcdb (TYPE hana, SECRET 'hanadb__srcdb_secret', WRITABLE true)`,
  ]);
});

Deno.test("redactSecrets strips the HANA password from an ATTACH url", () => {
  const out = redactSecrets("Connection failed for 'hdbsqls://ADMIN:s3cret@hana:39041/HXE?db=HXE'");
  assertEquals(out.includes("s3cret"), false, out);
});

Deno.test("redactSecrets strips the password DuckDB echoes back from a failed ATTACH", () => {
  const real =
    `IO Error: Unable to connect to Postgres at "host=db port=5432 dbname=app user=alice password=SUPERSECRET123": connection refused`;
  const out = redactSecrets(real);
  assertEquals(out.includes("SUPERSECRET123"), false, out);
  assertEquals(out.includes("password=[REDACTED]"), true, out);
  // Non-secret context is preserved so the error is still diagnosable.
  assertEquals(out.includes("host=db"), true, out);
  assertEquals(out.includes("connection refused"), true, out);
});

Deno.test("redactSecrets strips the password of a secret-creating statement", () => {
  for (
    const sql of [
      "CREATE OR REPLACE SECRET pg__srcdb_secret (TYPE postgres, PASSWORD 'it''s s3cret')",
      "SELECT * FROM trex_hana_create_secret('h__srcdb_secret', url = 'hdbsql://ADMIN:it''s-s3cret@h:39041/HXE')",
    ]
  ) {
    const out = redactSecrets(`Parser Error: syntax error at or near "x"\nLINE 1: ${sql}`);
    assertEquals(out.includes("s3cret"), false, out);
    assertEquals(out.includes("[REDACTED]"), true, out);
  }
});

Deno.test("no source password reaches an ATTACH statement", async () => {
  const base = { host: "h", port: 5432, name: "db", adminUsername: "u", adminPassword: "S3CRET-pw" };
  for (const dialect of ["postgresql", "hana"]) {
    const calls = await captureSql({ id: "src", dialect, ...base });
    const attach = calls.filter((sql) => sql.startsWith("ATTACH"));
    assertEquals(attach.length, 1, calls.join("\n"));
    assertEquals(attach[0].includes("S3CRET"), false, attach[0]);
  }
});

Deno.test("redactSecrets strips the snowflake PEM and passphrase clauses", () => {
  const sql =
    `CREATE OR REPLACE SECRET s (TYPE snowflake, PRIVATE_KEY '-----BEGIN PRIVATE KEY-----abc', PRIVATE_KEY_PASSPHRASE 'pp')`;
  const out = redactSecrets(sql);
  assertEquals(out.includes("BEGIN PRIVATE KEY"), false, out);
  assertEquals(out.includes("'pp'"), false, out);
});

Deno.test("normalizeCacheDir falls back for a set-but-empty env var", () => {
  // Deno.env.get returns "" for `TREX__CACHE_DIR=`; `??` would keep that ""
  // and resolve every cache file against the filesystem root.
  assertEquals(normalizeCacheDir(""), "/usr/src/data/cache");
  assertEquals(normalizeCacheDir(undefined), "/usr/src/data/cache");
  assertEquals(normalizeCacheDir("/mnt/cache/"), "/mnt/cache");
  assertEquals(normalizeCacheDir("/mnt/cache//"), "/mnt/cache");
  assertEquals(normalizeCacheDir("/mnt/cache"), "/mnt/cache");
});

Deno.test("postgres branch is unchanged", async () => {
  const calls = await captureSql({
    id: "pg",
    dialect: "postgres",
    host: "db",
    port: 5432,
    name: "app",
    adminUsername: "u",
    adminPassword: "p",
  });
  assertEquals(calls, [
    "CREATE OR REPLACE SECRET pg__srcdb_secret (TYPE postgres, PASSWORD 'p')",
    "ATTACH IF NOT EXISTS 'host=db port=5432 dbname=app user=u' AS pg__srcdb (TYPE postgres, SECRET pg__srcdb_secret)",
    "DROP SECRET IF EXISTS pg__srcdb_secret",
  ]);
});

Deno.test("a postgres source's secret is dropped when its ATTACH fails", async () => {
  const calls: string[] = [];
  const exec = (sql: string) => {
    calls.push(sql);
    if (sql.startsWith("ATTACH")) throw new Error("connection refused");
  };
  await assertRejects(() =>
    ensureSourceAttached(
      { id: "pg", dialect: "postgres", host: "db", port: 5432, name: "app", adminUsername: "u", adminPassword: "p" },
      { exec },
    )
  );
  assertEquals(calls.at(-1), "DROP SECRET IF EXISTS pg__srcdb_secret");
});

Deno.test("snowflake creates a SECRET then ATTACHes read-only", async () => {
  const calls = await captureSql({
    id: "sf_alpha",
    dialect: "snowflake",
    host: "myorg-myaccount",
    name: "OMOP_DB",
    adminUsername: "SVC_USER",
    adminPassword: "",
    warehouse: "COMPUTE_WH",
    schema: "CDM",
    role: "D2E_READER",
    privateKey: "-----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----",
  });
  assertEquals(calls, [
    "LOAD snowflake",
    "CREATE OR REPLACE SECRET sf_alpha__srcdb_secret (TYPE snowflake, ACCOUNT 'myorg-myaccount', USER 'SVC_USER', AUTH_TYPE 'key_pair', PRIVATE_KEY '-----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----', WAREHOUSE 'COMPUTE_WH', DATABASE 'OMOP_DB', SCHEMA 'CDM', ROLE 'D2E_READER')",
    "ATTACH IF NOT EXISTS '' AS sf_alpha__srcdb (TYPE snowflake, SECRET sf_alpha__srcdb_secret, READ_ONLY)",
  ]);
});

Deno.test("snowflake omits optional clauses when unset", async () => {
  const calls = await captureSql({
    id: "sf_min",
    dialect: "snowflake",
    host: "acct",
    name: "DB",
    adminUsername: "U",
    adminPassword: "",
    privateKey: "KEY",
  });
  assertEquals(calls, [
    "LOAD snowflake",
    "CREATE OR REPLACE SECRET sf_min__srcdb_secret (TYPE snowflake, ACCOUNT 'acct', USER 'U', AUTH_TYPE 'key_pair', PRIVATE_KEY 'KEY', DATABASE 'DB')",
    "ATTACH IF NOT EXISTS '' AS sf_min__srcdb (TYPE snowflake, SECRET sf_min__srcdb_secret, READ_ONLY)",
  ]);
});

Deno.test("snowflake without a private key throws a clear error", async () => {
  const calls: string[] = [];
  let threw = false;
  try {
    await ensureSourceAttached(
      { id: "sf_bad", dialect: "snowflake", host: "acct", name: "DB", adminUsername: "U", adminPassword: "" },
      { exec: (sql) => { calls.push(sql); } },
    );
  } catch (e) {
    threw = true;
    assertEquals((e as Error).message.includes("snowflake key-pair"), true);
  }
  assertEquals(threw, true);
  assertEquals(calls.length, 0);
});

Deno.test("snowflakeExtrasFromRow — reads extras directly off extra, tolerates missing", () => {
  assertEquals(
    snowflakeExtrasFromRow({ warehouse: "WH", schema: "CDM", role: "R", privateKey: "PEM", privateKeyPassphrase: "pp" }),
    { warehouse: "WH", schema: "CDM", role: "R", privateKey: "PEM", privateKeyPassphrase: "pp" },
  );
  assertEquals(
    snowflakeExtrasFromRow(null),
    { warehouse: undefined, schema: undefined, role: undefined, privateKey: undefined, privateKeyPassphrase: undefined },
  );
});

async function withCredentialsPath(fn: (path: string) => Promise<void>) {
  const dir = await Deno.makeTempDir();
  const before = Deno.env.get("GOOGLE_APPLICATION_CREDENTIALS");
  Deno.env.set("GOOGLE_APPLICATION_CREDENTIALS", `${dir}/google-credentials.json`);
  try {
    await fn(`${dir}/google-credentials.json`);
  } finally {
    if (before === undefined) Deno.env.delete("GOOGLE_APPLICATION_CREDENTIALS");
    else Deno.env.set("GOOGLE_APPLICATION_CREDENTIALS", before);
    await Deno.remove(dir, { recursive: true });
  }
}

const exists = (p: string) => Deno.stat(p).then(() => true, () => false);

Deno.test("removeGoogleCredentials deletes a key file trex wrote", async () => {
  await withCredentialsPath(async (path) => {
    await writeGoogleCredentials(SA_KEY);
    await removeGoogleCredentials();
    assertEquals(await exists(path), false);
    await removeGoogleCredentials(); // already gone: no error
  });
});

Deno.test("removeGoogleCredentials leaves a file trex did not write", async () => {
  await withCredentialsPath(async (path) => {
    await Deno.writeTextFile(path, "{}");
    await removeGoogleCredentials();
    assertEquals(await exists(path), true);
  });
});

const dbxBase: SourceCredential = {
  id: "dbx",
  dialect: "databricks",
  host: "adb-123.azuredatabricks.net",
  name: "omop_catalog",
  adminUsername: "token",
  adminPassword: "dapi-secret",
  warehouse: "wh123",
};

Deno.test("databricks with a PAT creates a TOKEN secret and attaches WRITABLE", async () => {
  assertEquals(await captureSql(dbxBase), [
    "LOAD databricks",
    "CREATE OR REPLACE SECRET dbx__srcdb_secret (TYPE databricks, HOST 'adb-123.azuredatabricks.net', WAREHOUSE_ID 'wh123', TOKEN 'dapi-secret')",
    "SELECT current_setting('dbx_statement_timeout_ms') AS v",
    "SET dbx_statement_timeout_ms = 30000",
    "ATTACH IF NOT EXISTS 'omop_catalog' AS dbx__srcdb (TYPE databricks, SECRET dbx__srcdb_secret)",
    "SET dbx_statement_timeout_ms = 0",
  ]);
});

Deno.test("databricks restores the statement timeout when the ATTACH fails", async () => {
  const calls: string[] = [];
  const exec = (sql: string) => {
    calls.push(sql);
    if (sql.startsWith("ATTACH")) throw new Error("warehouse did not start");
    return sql.startsWith("SELECT current_setting") ? [{ v: 0 }] : [];
  };
  await assertRejects(() => ensureSourceAttached(dbxBase, { exec }), Error, "warehouse did not start");
  assertEquals(calls.at(-1), "SET dbx_statement_timeout_ms = 0");
});

Deno.test("databricks restores an operator's global timeout instead of the default", async () => {
  const calls: string[] = [];
  const exec = (sql: string) => {
    calls.push(sql);
    return sql.startsWith("SELECT current_setting") ? [{ v: "120000" }] : [];
  };
  await ensureSourceAttached(dbxBase, { exec });
  assertEquals(calls.at(-1), "SET dbx_statement_timeout_ms = 120000");
  assertEquals(calls.some((c) => c.startsWith("RESET")), false);
});

Deno.test("databricks with a blank username refuses to attach", async () => {
  await assertRejects(() => captureSql({ ...dbxBase, adminUsername: " " }), Error, "no username");
});

Deno.test("databricks with a client id uses service-principal auth", async () => {
  const calls = await captureSql({ ...dbxBase, adminUsername: "sp-client-id", adminPassword: "sp-secret" });
  assertEquals(
    calls[1],
    "CREATE OR REPLACE SECRET dbx__srcdb_secret (TYPE databricks, HOST 'adb-123.azuredatabricks.net', WAREHOUSE_ID 'wh123', CLIENT_ID 'sp-client-id', CLIENT_SECRET 'sp-secret')",
  );
});

Deno.test("databricks adds SCHEMA when set and quote-escapes values", async () => {
  const calls = await captureSql({ ...dbxBase, name: "o'cat", schema: "cdm", adminPassword: "a'b" });
  assertEquals(calls[1].includes("TOKEN 'a''b'"), true);
  assertEquals(
    calls[4],
    "ATTACH IF NOT EXISTS 'o''cat' AS dbx__srcdb (TYPE databricks, SECRET dbx__srcdb_secret, SCHEMA 'cdm')",
  );
});

Deno.test("databricks never attaches READ_ONLY", async () => {
  const calls = await captureSql(dbxBase);
  assertEquals(calls.some((c) => c.includes("READ_ONLY")), false);
});

Deno.test("databricks falls back to a community install when LOAD fails", async () => {
  const calls: string[] = [];
  let first = true;
  const exec = (sql: string) => {
    calls.push(sql);
    if (sql === "LOAD databricks" && first) {
      first = false;
      throw new Error("not installed");
    }
  };
  await ensureSourceAttached(dbxBase, { exec });
  assertEquals(calls.slice(0, 3), ["LOAD databricks", "INSTALL databricks FROM community", "LOAD databricks"]);
});

Deno.test("databricks without a warehouse id or secret refuses to attach", async () => {
  await assertRejects(() => captureSql({ ...dbxBase, warehouse: undefined }), Error, "no SQL warehouse id");
  await assertRejects(() => captureSql({ ...dbxBase, adminPassword: "" }), Error, "no token or client secret");
});

Deno.test("databricks d2e and native paths emit the same SECRET and ATTACH", async () => {
  for (const c of [
    dbxBase,
    { ...dbxBase, adminUsername: "sp-client-id", adminPassword: "sp-secret" },
    { ...dbxBase, name: "o'cat", schema: "cdm", adminPassword: "a'b" },
  ]) {
    // Only the SECRET and ATTACH: LOAD and the timeout save/SET/restore wrap them on both paths.
    const d2e = (await captureSql(c)).filter((s) => /^(CREATE OR REPLACE SECRET|ATTACH)/.test(s));
    const native = buildDatabricksAttachSql(`${c.id}__srcdb`, {
      host: c.host,
      catalog: c.name,
      warehouse: c.warehouse,
      schema: c.schema,
      user: c.adminUsername,
      secret: c.adminPassword,
    });
    assertEquals(d2e, native);
  }
});

Deno.test("databricksExtrasFromRow reads warehouse / warehouseId and schema", () => {
  assertEquals(databricksExtrasFromRow({ Internal: { warehouse: "wh1", schema: "cdm" } }), { warehouse: "wh1", schema: "cdm" });
  assertEquals(databricksExtrasFromRow({ warehouseId: "wh2" }), { warehouse: "wh2", schema: undefined });
  assertEquals(databricksExtrasFromRow(null), { warehouse: undefined, schema: undefined });
  assertEquals(databricksExtrasFromRow({ warehouse: 123, schema: 5 }), { warehouse: "123", schema: "5" });
});

Deno.test("redactSecrets strips databricks TOKEN and CLIENT_SECRET clauses", () => {
  const out = redactSecrets("CREATE SECRET s (TYPE databricks, TOKEN 'dapi123', CLIENT_ID 'id', CLIENT_SECRET 'shh')");
  assertEquals(out.includes("dapi123"), false);
  assertEquals(out.includes("shh"), false);
  assertEquals(out.includes("CLIENT_ID 'id'"), true);
});

Deno.test("redactSecrets hides the whole secret when it contains an escaped quote", () => {
  const out = redactSecrets(
    "CREATE SECRET s (TYPE databricks, TOKEN 'dapi''tail', CLIENT_SECRET 'ab''cd', PRIVATE_KEY 'k''ey')",
  );
  assertEquals(out.includes("tail"), false, out);
  assertEquals(out.includes("cd"), false, out);
  assertEquals(out.includes("ey'"), false, out);
  assertEquals(out.includes("TOKEN [REDACTED], CLIENT_SECRET [REDACTED], PRIVATE_KEY [REDACTED]"), true, out);
});
