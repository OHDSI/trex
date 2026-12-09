import { assertEquals } from "jsr:@std/assert";
import { buildDatabricksAttachSql, buildPostgresAttachSql, extraFields, redactSecrets } from "./redact.js";

const PEM = "-----BEGIN PRIVATE KEY-----\nMII\n-----END PRIVATE KEY-----\n";

Deno.test("a key=value password is redacted", () => {
  assertEquals(
    redactSecrets("ATTACH 'host=h user=u password=pw' AS x (TYPE postgres)"),
    "ATTACH 'host=h user=u password=[REDACTED] AS x (TYPE postgres)",
  );
});

Deno.test("a bigquery secret's inline service-account key is redacted", () => {
  const json = JSON.stringify({ type: "service_account", private_key: PEM, client_email: "o'brien@x" })
    .replace(/'/g, "''");
  const out = redactSecrets(
    `CREATE OR REPLACE SECRET bq__srcdb_secret (TYPE bigquery, SERVICE_ACCOUNT_JSON '${json}', SCOPE 'bq://p')`,
  );
  assertEquals(out.includes("BEGIN PRIVATE KEY"), false);
  assertEquals(out.includes("SERVICE_ACCOUNT_JSON '[REDACTED]', SCOPE 'bq://p'"), true);
});

Deno.test("a snowflake secret's PEM and passphrase are redacted", () => {
  const out = redactSecrets(`CREATE SECRET s (TYPE snowflake, PRIVATE_KEY '${PEM}', PRIVATE_KEY_PASSPHRASE 'pp')`);
  assertEquals(out.includes("BEGIN PRIVATE KEY"), false);
  assertEquals(out.includes("'pp'"), false);
});

Deno.test("a postgres DSN echoed in an attach error is redacted", () => {
  const out = redactSecrets(
    'IO Error: Unable to connect to Postgres at "host=db port=5432 dbname=cdm user=admin password=s3cr3t": ' +
      "connection refused",
  );
  assertEquals(out.includes("s3cr3t"), false);
  assertEquals(out.includes("user=admin password=[REDACTED]"), true);
  assertEquals(out.endsWith("connection refused"), true);
});

Deno.test("a quoted libpq password with spaces and escaped quotes is redacted whole", () => {
  const out = redactSecrets("host=db password='my pa\\'ss word' dbname=cdm");
  assertEquals(out, "host=db password=[REDACTED] dbname=cdm");
});

Deno.test("a quoted password ending in a backslash is still redacted", () => {
  const out = redactSecrets("host=db password='abc\\' dbname=cdm");
  assertEquals(out.includes("abc"), false);
});

Deno.test("URL userinfo is redacted", () => {
  assertEquals(
    redactSecrets("failed: postgresql://admin:s3cr3t@db:5432/cdm"),
    "failed: postgresql://admin:[REDACTED]@db:5432/cdm",
  );
  assertEquals(
    redactSecrets("hdbsqls://u:p@ss@hana:39015/HDB"),
    "hdbsqls://u:[REDACTED]@hana:39015/HDB",
  );
});

// libpq conninfo parsing (PQconninfoParse): `key = value`, a value either single-quoted with backslash escapes or
// unquoted up to whitespace with backslash escapes.
function parseConninfo(conninfo: string): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  const skip = () => {
    while (i < conninfo.length && /\s/.test(conninfo[i])) i++;
  };
  while (true) {
    skip();
    if (i >= conninfo.length) return out;
    const eq = conninfo.indexOf("=", i);
    if (eq < 0) throw new Error(`missing "=" after "${conninfo.slice(i)}"`);
    const key = conninfo.slice(i, eq).trim();
    i = eq + 1;
    skip();
    let value = "";
    if (conninfo[i] === "'") {
      i++;
      while (true) {
        if (i >= conninfo.length) throw new Error("unterminated quoted string");
        const c = conninfo[i++];
        if (c === "\\") value += conninfo[i++];
        else if (c === "'") break;
        else value += c;
      }
    } else {
      while (i < conninfo.length && !/\s/.test(conninfo[i])) {
        const c = conninfo[i++];
        value += c === "\\" ? conninfo[i++] : c;
      }
    }
    out[key] = value;
  }
}

function sqlLiteralBody(sql: string): string {
  const m = sql.match(/^ATTACH IF NOT EXISTS '((?:[^']|'')*)' AS (\w+) \(TYPE postgres\)$/);
  if (!m) throw new Error(`not a well-formed ATTACH: ${sql}`);
  return m[1].replace(/''/g, "'");
}

const PASSWORDS = [
  "plain",
  "semi;colon",
  "com,ma",
  "paren)close",
  "o'brien",
  'dou"ble',
  "back\\slash",
  "trailing\\",
  "at@sign",
  "with space",
  "key=value",
  "a'b\\c d;e,f)g\"h@i=j",
  "' OR '1'='1",
];

Deno.test("the postgres ATTACH carries every password as one libpq value", () => {
  for (const password of PASSWORDS) {
    const credentials = { host: "db host", port: 5432, databaseName: "cd'm", user: "u\\x", password };
    const sql = buildPostgresAttachSql("x__srcdb", credentials);
    assertEquals(parseConninfo(sqlLiteralBody(sql)), {
      host: "db host",
      port: "5432",
      dbname: "cd'm",
      user: "u\\x",
      password,
    }, password);
  }
});

function assertNoneOf(out: string, password: string) {
  const distinctive = password.replace(/[\s'"\;,)@=]/g, "");
  if (distinctive) assertEquals(out.includes(distinctive), false, `${password} -> ${out}`);
  for (const piece of password.split(/[\s'"\;,)@=]+/).filter((p) => p.length > 1)) {
    assertEquals(out.includes(piece), false, `${password} -> ${out}`);
  }
}

Deno.test("no part of a quoted password survives redaction, in the SQL or in an echoed conninfo", () => {
  for (const raw of PASSWORDS) {
    const password = `Zq${raw}Zq`;
    const sql = buildPostgresAttachSql("x", { host: "h", port: 5432, databaseName: "d", user: "u", password });
    const sqlOut = redactSecrets(sql);
    assertNoneOf(sqlOut, password);
    assertEquals(sqlOut.includes("password=[REDACTED]"), true, sqlOut);
    assertEquals(sqlOut.endsWith(" AS x (TYPE postgres)"), true, sqlOut);
    const echoed = `IO Error: Unable to connect to Postgres at "${sqlLiteralBody(sql)}": refused`;
    const echoedOut = redactSecrets(echoed);
    assertNoneOf(echoedOut, password);
    assertEquals(echoedOut.endsWith(": refused"), true, echoedOut);
  }
});

Deno.test("an unquoted password is redacted up to the next whitespace", () => {
  assertEquals(
    redactSecrets("host=h password=Zq;a,b)c'd\"e@f=gZq dbname=d"),
    "host=h password=[REDACTED] dbname=d",
  );
});

Deno.test("databricks attach uses a PAT when the user is 'token' or blank", () => {
  const [ca, secret, attach] = buildDatabricksAttachSql(
    "dbx__srcdb",
    { host: "h.cloud.databricks.com", catalog: "work'space", warehouse: "w1", user: "token", secret: "dapi1" },
    "/ca.crt",
  );
  assertEquals(ca, "SET GLOBAL dbx_ca_cert = '/ca.crt'");
  assertEquals(
    secret,
    "CREATE OR REPLACE SECRET dbx__srcdb_secret (TYPE databricks, HOST 'h.cloud.databricks.com', WAREHOUSE_ID 'w1', TOKEN 'dapi1')",
  );
  assertEquals(attach, "ATTACH IF NOT EXISTS 'work''space' AS dbx__srcdb (TYPE databricks, SECRET dbx__srcdb_secret)");
  assertEquals(buildDatabricksAttachSql("d", { host: "h", catalog: "c", warehouse: "w", user: "", secret: "p" }, "/c")[1]
    .includes("TOKEN 'p'"), true);
});

Deno.test("databricks attach uses client id + secret for a service principal, and the default schema", () => {
  const [, secret, attach] = buildDatabricksAttachSql(
    "d__srcdb",
    { host: "h", catalog: "c", warehouse: "w", schema: "s", user: "sp-id", secret: "sp-secret" },
    "/c",
  );
  assertEquals(secret.endsWith("CLIENT_ID 'sp-id', CLIENT_SECRET 'sp-secret')"), true);
  assertEquals(attach.endsWith("SECRET d__srcdb_secret, SCHEMA 's')"), true);
});

Deno.test("databricks attach refuses a source without a warehouse or a secret", () => {
  let threw = 0;
  for (const c of [{ secret: "p" }, { warehouse: "w" }]) {
    try { buildDatabricksAttachSql("d", { host: "h", catalog: "c", ...c }, "/c"); } catch { threw++; }
  }
  assertEquals(threw, 2);
});

Deno.test("a databricks secret's token and client secret are redacted", () => {
  const out = redactSecrets("CREATE SECRET s (TYPE databricks, TOKEN 'dapi1', CLIENT_ID 'id', CLIENT_SECRET 'x''y')");
  assertEquals(out, "CREATE SECRET s (TYPE databricks, TOKEN '[REDACTED]', CLIENT_ID 'id', CLIENT_SECRET '[REDACTED]')");
});

Deno.test("extraFields unwraps the portal's Internal wrapper and parses strings", () => {
  assertEquals(extraFields({ Internal: { warehouse: "w" } }), { warehouse: "w" });
  assertEquals(extraFields('{"warehouse":"w"}'), { warehouse: "w" });
  assertEquals(extraFields(null), {});
});
