import { assertEquals } from "jsr:@std/assert";
import { buildPostgresAttachSql, buildPostgresSecretSql, redactSecrets } from "./redact.js";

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

/** The one SQL string literal of an ATTACH or CREATE SECRET statement, unescaped. */
function sqlLiteralBody(sql: string): string {
  const m = sql.match(/^(?:ATTACH IF NOT EXISTS |CREATE OR REPLACE SECRET \w+ \(TYPE postgres, PASSWORD )'((?:[^']|'')*)'/);
  if (!m) throw new Error(`not a well-formed statement: ${sql}`);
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

Deno.test("the postgres ATTACH carries every value as one libpq value, and no password", () => {
  for (const password of PASSWORDS) {
    const credentials = { host: "db host", port: 5432, databaseName: "cd'm", user: "u\\x", password };
    const sql = buildPostgresAttachSql("x__srcdb", credentials);
    assertEquals(parseConninfo(sqlLiteralBody(sql)), {
      host: "db host",
      port: "5432",
      dbname: "cd'm",
      user: "u\\x",
    }, password);
    assertEquals(sql.endsWith(" AS x__srcdb (TYPE postgres, SECRET x__srcdb_secret)"), true, sql);
    assertEquals(sqlLiteralBody(buildPostgresSecretSql("x__srcdb", password)), password, password);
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
    const sql = buildPostgresSecretSql("x", password);
    // Exact: nothing of the password is left (assertNoneOf would trip over "OR" in "OR REPLACE").
    const sqlOut = redactSecrets(sql);
    assertEquals(sqlOut, "CREATE OR REPLACE SECRET x_secret (TYPE postgres, PASSWORD '[REDACTED]')", sqlOut);
    const conninfo = `host='h' port='5432' dbname='d' user='u' password='${password.replace(/[\\']/g, (c) => `\\${c}`)}'`;
    const echoed = `IO Error: Unable to connect to Postgres at "${conninfo}": refused`;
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
