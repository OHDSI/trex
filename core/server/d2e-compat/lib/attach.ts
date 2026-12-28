const IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const MAX_IDENTIFIER_LEN = 128;
// `${id}__srcdb` must also fit within MAX_IDENTIFIER_LEN; reserve the suffix length.
const SRCDB_SUFFIX = "__srcdb";
const MAX_SOURCE_ID_LEN = MAX_IDENTIFIER_LEN - SRCDB_SUFFIX.length;

export function isValidIdentifier(s: string): boolean {
  return s.length > 0 && s.length <= MAX_IDENTIFIER_LEN && IDENTIFIER_RE.test(s);
}

/** A source id that `<id>__srcdb` and `<id>__srcdb_secret` can be built from. */
export function isValidSourceId(id: string): boolean {
  return isValidIdentifier(id) && id.length <= MAX_SOURCE_ID_LEN;
}

// Escape a single value for safe inclusion inside a single-quoted SQL string.
function sqlQuote(s: string): string {
  return s.replace(/'/g, "''");
}

// Strip trailing slashes so `${dir}/${id}.db` never doubles up, mirroring how
// config.ts normalizes BASE_PATH. Exported for unit tests (CACHE_DIR itself is
// frozen at import time, so the resolution can only be tested through this).
export function normalizeCacheDir(raw: string | undefined): string {
  // `||` not `??`: Deno.env.get returns "" for a var that is SET BUT EMPTY
  // (`TREX__CACHE_DIR=` in an env_file, or `=${UNSET_VAR}`). With `??` that ""
  // survives and every cache path resolves against the filesystem root.
  const dir = raw || "/usr/src/data/cache";
  return dir.replace(/\/+$/, "") || "/";
}

// NOTE: the other readers of these same .db files still hardcode "./data/cache"
// — plugins/runtime/ext/trex/js/trex_lib.js (#add_duckdb), the embedded trexsql
// WebAPI (trexsql.cache-path), and boot.ts's FHIR default. Under the image's
// WORKDIR /usr/src those resolve to this same directory, so the DEFAULT is
// consistent; overriding this var without moving those too would split the
// cache directory. Keep it equal to the container's cache mount.
export const CACHE_DIR = normalizeCacheDir(Deno.env.get("TREX__CACHE_DIR"));

const SECRET_SQL_KEYS = ["password", "passwd", "secret", "token", "credential", "authorization"];

/**
 * Strip credential values out of a DuckDB/libpq error string before it is
 * returned to a caller or logged. The statements below that create secrets
 * carry decrypted source passwords, and DuckDB echoes a failing statement and
 * the whole DSN back in its errors ("Unable to connect to Postgres at ...").
 * Mirrors redactSecrets() in plugins/runtime/ext/trex/js/trex_lib.js, plus the
 * Snowflake PEM/passphrase clauses that use `KEY '...'` rather than `key=...`.
 */
export function redactSecrets(text: string): string {
  let out = text;
  // A password SQL literal, '' escapes included: CREATE SECRET ... (TYPE postgres, PASSWORD 'pw'). Before the
  // key=value pass, which stops at the first quote.
  out = out.replace(/(\bPASSWORD\s*=?\s*)'(?:[^']|'')*'/gi, "$1'[REDACTED]'");
  for (const key of SECRET_SQL_KEYS) {
    out = out.replace(
      new RegExp(`(${key}\\s*[=:]\\s*)('[^']*'|"[^"]*"|[^\\s'",;)]+)`, "gi"),
      "$1[REDACTED]",
    );
  }
  // Snowflake: PRIVATE_KEY '-----BEGIN ...', PRIVATE_KEY_PASSPHRASE 'pp'.
  out = out.replace(/(PRIVATE_KEY(?:_PASSPHRASE)?\s+)('(?:[^']|'')*'|"[^"]*")/gi, "$1[REDACTED]");
  // Databricks: TOKEN 'dapi...', CLIENT_SECRET '...' (space-separated, no `=`).
  out = out.replace(/(\b(?:TOKEN|CLIENT_SECRET)\s+)('(?:[^']|'')*'|"[^"]*")/gi, "$1[REDACTED]");
  // BigQuery: SERVICE_ACCOUNT_JSON '{...}', with '' escapes inside the literal.
  out = out.replace(/(SERVICE_ACCOUNT_JSON\s+)'(?:[^']|'')*'/gi, "$1'[REDACTED]'");
  // URI userinfo: scheme://user:secret@host
  return out.replace(/([a-z][a-z0-9+.-]*:\/\/[^:/?#\s]+:)([^@\s]+)(@)/gi, "$1[REDACTED]$3");
}

/**
 * trexdb.database.dialect stores "postgresql" (the schema default, and what
 * POST /trex/db/ writes), but the ensureSourceAttached branches below match
 * "postgres". Without this every postgres source falls through to the
 * unsupported-dialect skip. Mirrors nativeDialect() in dbm-sync.ts and
 * flowDialect() in prefect-sync.ts.
 */
export function normalizeDialect(dialect: string | null | undefined): string {
  const d = (dialect ?? "").trim().toLowerCase();
  return d === "postgresql" ? "postgres" : d;
}

/** Longest a Databricks ATTACH may wait for a stopped SQL warehouse to start
 *  (a measured serverless cold start took about 8 s). Same cap as the native
 *  #add_databricks in plugins/runtime/ext/trex/js/trex_lib.js. */
export const DATABRICKS_ATTACH_TIMEOUT_MS = 30_000;

export type ExecFn = (sql: string) => Promise<unknown> | unknown;

export interface AttachOpts {
  cacheDir?: string;
  createDbFileIfMissing?: boolean;
  exec: ExecFn;
}

function fileExists(p: string): boolean {
  try {
    return Deno.statSync(p).isFile;
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return false;
    throw e;
  }
}

export async function ensureCacheAttached(
  cacheId: string,
  opts: AttachOpts,
): Promise<void> {
  if (!isValidIdentifier(cacheId)) {
    throw new Error(`invalid identifier: ${cacheId}`);
  }
  const dir = opts.cacheDir ?? CACHE_DIR;
  const createDbFileIfMissing = opts.createDbFileIfMissing ?? false;
  const filePath = `${dir}/${cacheId}.db`;
  if (!fileExists(filePath)) {
    if (!createDbFileIfMissing) return;
    // DuckDB's ATTACH creates the .db file but NOT its parent directory, so a
    // brand-new cache on a fresh volume fails with "Cannot open file ... No
    // such file or directory". trexsql's db.clj does the same mkdirs.
    // Best-effort: if the dir can't be created the ATTACH below reports why.
    try {
      Deno.mkdirSync(dir, { recursive: true });
    } catch { /* surfaced by the ATTACH */ }
  }
  const attachSql = `ATTACH IF NOT EXISTS '${filePath}' AS ${cacheId}`;
  await opts.exec(attachSql);
}

export interface SourceCredential {
  id: string;
  dialect: "postgres" | "bigquery" | "snowflake" | "databricks" | string;
  host: string;
  port?: number;
  name: string;
  adminUsername: string;
  adminPassword: string;
  // Snowflake key-pair extras (all from the trex.db `extra` jsonb, mirroring how
  // BigQuery stores its long service-account key). adminUsername = Snowflake user;
  // the PEM private key is `privateKey` (NOT adminPassword — a PEM is too long for
  // the RSA-encrypted, 420-char-capped credential store).
  warehouse?: string;
  schema?: string;
  role?: string;
  privateKey?: string;
  privateKeyPassphrase?: string;
  googleCredentials?: Record<string, unknown>;
  // HANA TLS settings from `extra`.
  hanaTls?: boolean;
  hanaValidateCertificate?: boolean;
  // HANA schemas the catalog is limited to (`extra.schemas`); every readable schema when unset.
  hanaSchemas?: string[];
}

// The portal saves extra as {Internal: {...}}; rows written straight through
// the API hold the fields unwrapped. jsonb may also arrive as a string.
export function extraFields(dbExtra: unknown): Record<string, unknown> {
  let extra: unknown = dbExtra ?? {};
  if (typeof extra === "string") {
    try { extra = JSON.parse(extra || "{}"); } catch { return {}; }
  }
  if (!extra || typeof extra !== "object") return {};
  const inner = (extra as Record<string, unknown>).Internal;
  if (inner && typeof inner === "object" && Object.keys(inner).length > 0) {
    return inner as Record<string, unknown>;
  }
  return extra as Record<string, unknown>;
}

/**
 * Databricks extras from `extra`: `warehouse` = SQL warehouse id (required),
 * `schema` = optional default schema. Credentials stay in the normal columns:
 * host = workspace host, databaseName = Unity Catalog catalog,
 * username "token" + password = personal access token, or
 * username = service-principal client id + password = client secret.
 */
export function databricksExtrasFromRow(dbExtra: unknown): Pick<SourceCredential, "warehouse" | "schema"> {
  // deno-lint-ignore no-explicit-any
  const extra: any = extraFields(dbExtra);
  // Stored JSON may hold a number; sqlQuote needs a string.
  const warehouse = extra.warehouse ?? extra.warehouseId;
  return {
    warehouse: warehouse == null ? undefined : String(warehouse),
    schema: extra.schema == null ? undefined : String(extra.schema),
  };
}

export function snowflakeExtrasFromRow(dbExtra: unknown): Pick<
  SourceCredential,
  "warehouse" | "schema" | "role" | "privateKey" | "privateKeyPassphrase"
> {
  // deno-lint-ignore no-explicit-any
  const extra: any = extraFields(dbExtra);
  return {
    warehouse: extra.warehouse,
    schema: extra.schema,
    role: extra.role,
    privateKey: extra.privateKey,
    privateKeyPassphrase: extra.privateKeyPassphrase,
  };
}

function flag(v: unknown): boolean | undefined {
  if (typeof v === "boolean") return v;
  if (typeof v === "string" && v.trim() !== "") return v.trim().toLowerCase() === "true";
  return undefined;
}

/** Schema names from a comma-separated string or a string array; undefined when none are given. */
function schemaList(v: unknown): string[] | undefined {
  const raw = typeof v === "string" ? v.split(",") : Array.isArray(v) ? v : [];
  const names = raw.filter((s): s is string => typeof s === "string").map((s) => s.trim()).filter((s) => s !== "");
  return names.length > 0 ? [...new Set(names)] : undefined;
}

export function hanaExtrasFromRow(dbExtra: unknown): Pick<
  SourceCredential,
  "hanaTls" | "hanaValidateCertificate" | "hanaSchemas"
> {
  const extra = extraFields(dbExtra);
  return {
    hanaTls: flag(extra.useTLS) ?? flag(extra.encrypt) ?? false,
    hanaValidateCertificate: flag(extra.validateCertificate) ?? flag(extra.sslValidateCertificate) ?? true,
    hanaSchemas: schemaList(extra.schemas),
  };
}

/**
 * The hdbsql(s) URL the hana extension connects with. Credentials stay raw: the
 * extension takes the userinfo literally and never percent-decodes it. The tenant
 * database is selected only by the `db=` parameter; the path segment is required
 * by the URL validator.
 */
export function hanaConnectionUrl(c: SourceCredential): string {
  return hanaUrl(c, `${c.adminUsername}:${c.adminPassword}`);
}

/**
 * hanaConnectionUrl without the password, for `ATTACH ... (TYPE hana, SECRET ...)`: the extension takes the
 * password from the secret, so duckdb_databases().path never shows it.
 */
export function hanaAttachUrl(c: SourceCredential): string {
  return hanaUrl(c, c.adminUsername);
}

function hanaUrl(c: SourceCredential, userinfo: string): string {
  const params = [`db=${c.name}`];
  if (c.hanaTls && c.hanaValidateCertificate === false) {
    params.push("insecure_omit_server_certificate_check");
  }
  const scheme = c.hanaTls ? "hdbsqls" : "hdbsql";
  return `${scheme}://${userinfo}@${c.host}:${c.port}/${c.name}?${params.join("&")}`;
}

export function bigqueryCredentialsFromRow(dbExtra: unknown): Record<string, unknown> | undefined {
  const key = extraFields(dbExtra);
  const nonEmpty = (v: unknown) => typeof v === "string" && v.trim() !== "";
  return key.type === "service_account" && nonEmpty(key.private_key) && nonEmpty(key.client_email)
    ? key
    : undefined;
}

export function bigquerySecretSql(id: string, project: string, key: Record<string, unknown>): string {
  return `CREATE OR REPLACE SECRET ${id}${SRCDB_SUFFIX}_secret (TYPE bigquery, ` +
    `SERVICE_ACCOUNT_JSON '${sqlQuote(JSON.stringify(key))}', SCOPE 'bq://${sqlQuote(project)}')`;
}

export function googleCredentialsPath(): string {
  return Deno.env.get("GOOGLE_APPLICATION_CREDENTIALS") || "/usr/src/data/google-credentials.json";
}

// Marks the key file as trex's, so a file an operator put there is never removed.
const OWNED_SUFFIX = ".trex-owned";

/** WebAPI's BigQuery driver (OAuthType=3) reads Application Default Credentials from this file. */
export async function writeGoogleCredentials(key: Record<string, unknown>): Promise<void> {
  await Deno.writeTextFile(googleCredentialsPath(), JSON.stringify(key), { mode: 0o600 });
  await Deno.writeTextFile(googleCredentialsPath() + OWNED_SUFFIX, "");
}

/** Removes a key file trex wrote, so a deleted or cleared key stops authenticating WebAPI. */
export async function removeGoogleCredentials(): Promise<void> {
  const path = googleCredentialsPath();
  const owned = await Deno.stat(path + OWNED_SUFFIX).then(() => true, () => false);
  if (!owned) return;
  await Deno.remove(path).catch((e) => {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  });
  await Deno.remove(path + OWNED_SUFFIX);
}

/**
 * Attach a source database as `<id>__srcdb`. Returns true when an ATTACH was
 * issued, false when the dialect has no source-attach mapping — callers must
 * not report a skip as a success.
 */
export async function ensureSourceAttached(
  c: SourceCredential,
  opts: { exec: ExecFn },
): Promise<boolean> {
  if (!isValidSourceId(c.id)) {
    throw new Error(`invalid identifier: ${c.id}`);
  }
  const alias = `${c.id}${SRCDB_SUFFIX}`;
  const dialect = normalizeDialect(c.dialect);
  if (dialect === "postgres") {
    // Credentials are quote-escaped because they're interpolated inside
    // single-quoted DuckDB strings. Identifier alias is already validated above.
    // The password goes into a secret, so it never shows in the path that
    // duckdb_databases() reports to every SQL user. The attached catalog keeps
    // the connection string it built, so the secret is dropped right after:
    // left in place, any SQL user could name it in an ATTACH to another host,
    // which would then be sent the password.
    const host = sqlQuote(c.host);
    const name = sqlQuote(c.name);
    const user = sqlQuote(c.adminUsername);
    await opts.exec(
      `CREATE OR REPLACE SECRET ${alias}_secret (TYPE postgres, PASSWORD '${sqlQuote(c.adminPassword)}')`,
    );
    try {
      await opts.exec(
        `ATTACH IF NOT EXISTS 'host=${host} port=${c.port} dbname=${name} user=${user}' AS ${alias} (TYPE postgres, SECRET ${alias}_secret)`,
      );
    } finally {
      await opts.exec(`DROP SECRET IF EXISTS ${alias}_secret`);
    }
    return true;
  }
  if (dialect === "bigquery") {
    if (!c.googleCredentials) {
      throw new Error(`bigquery source ${c.id} has no service-account key in extra`);
    }
    // A secret per source: the process-wide ADC file holds one key, so with two
    // sources the second would attach as the first's service account.
    await opts.exec(bigquerySecretSql(c.id, c.host, c.googleCredentials));
    const host = sqlQuote(c.host);
    // An empty/blank dataset attaches the whole project, exposing every dataset
    // as a schema (queryable as `<alias>.<dataset>.<table>`). A specified
    // dataset pins the connection to that single schema (legacy behavior).
    const dataset = c.name?.trim() ?? "";
    const conn = dataset
      ? `project=${host} dataset=${sqlQuote(dataset)}`
      : `project=${host}`;
    await opts.exec(
      `ATTACH IF NOT EXISTS '${conn}' AS ${alias} (TYPE bigquery, SECRET ${alias}_secret, READ_ONLY)`,
    );
    return true;
  }
  if (dialect === "snowflake") {
    // Confirmed against iqea-ai/duckdb-snowflake extension docs (community extension):
    // key-pair auth requires AUTH_TYPE 'key_pair' explicitly; PRIVATE_KEY is the PEM
    // key content (not a file path in this usage). ROLE is included as an optional
    // parameter — not explicitly documented but accepted by the extension.
    // The PEM private key comes from `extra` (c.privateKey); adminUsername = Snowflake user.
    if (!c.privateKey) {
      throw new Error(`snowflake key-pair auth requires a private key for ${c.id}`);
    }
    // The community snowflake extension is not autoloaded by DuckDB the way core
    // scanners are, so load it explicitly before CREATE SECRET (TYPE snowflake).
    // Preinstalled in the image (offline LOAD); fall back to a community install.
    try {
      await opts.exec("LOAD snowflake");
    } catch (_e) {
      await opts.exec("INSTALL snowflake FROM community");
      await opts.exec("LOAD snowflake");
    }
    const account = sqlQuote(c.host);
    const user = sqlQuote(c.adminUsername);
    const privateKey = sqlQuote(c.privateKey);
    const secretName = `${alias}_secret`;
    const parts = [
      `TYPE snowflake`,
      `ACCOUNT '${account}'`,
      `USER '${user}'`,
      `AUTH_TYPE 'key_pair'`,
      `PRIVATE_KEY '${privateKey}'`,
    ];
    if (c.privateKeyPassphrase) parts.push(`PRIVATE_KEY_PASSPHRASE '${sqlQuote(c.privateKeyPassphrase)}'`);
    if (c.warehouse) parts.push(`WAREHOUSE '${sqlQuote(c.warehouse)}'`);
    if (c.name) parts.push(`DATABASE '${sqlQuote(c.name)}'`);
    if (c.schema) parts.push(`SCHEMA '${sqlQuote(c.schema)}'`);
    if (c.role) parts.push(`ROLE '${sqlQuote(c.role)}'`);
    await opts.exec(`CREATE OR REPLACE SECRET ${secretName} (${parts.join(", ")})`);
    await opts.exec(
      `ATTACH IF NOT EXISTS '' AS ${alias} (TYPE snowflake, SECRET ${secretName}, READ_ONLY)`,
    );
    return true;
  }
  if (dialect === "databricks") {
    // Community `databricks` extension (altertable-ai/duckdb-databricks): one
    // ATTACH = one Unity Catalog catalog, through the SQL Statement Execution API
    // of a SQL warehouse. Attached WRITABLE (no READ_ONLY), like postgres: d2e
    // writes cohort / DC results to the source via `<id>__srcdb` (#3142).
    if (!c.warehouse) {
      throw new Error(`databricks source ${c.id} has no SQL warehouse id in extra`);
    }
    if (!c.adminPassword) {
      throw new Error(`databricks source ${c.id} has no token or client secret`);
    }
    // Not autoloaded (community extension): preinstalled in the image, else install.
    try {
      await opts.exec("LOAD databricks");
    } catch (_e) {
      await opts.exec("INSTALL databricks FROM community");
      await opts.exec("LOAD databricks");
    }
    const user = (c.adminUsername ?? "").trim();
    if (!user) {
      throw new Error(`databricks source ${c.id} has no username ('token' for a PAT, or the client id)`);
    }
    const secretName = `${alias}_secret`;
    const parts = [
      `TYPE databricks`,
      `HOST '${sqlQuote(c.host)}'`,
      `WAREHOUSE_ID '${sqlQuote(c.warehouse)}'`,
    ];
    // Same convention as the Databricks JDBC driver: user "token" = PAT.
    if (user.toLowerCase() === "token") {
      parts.push(`TOKEN '${sqlQuote(c.adminPassword)}'`);
    } else {
      parts.push(`CLIENT_ID '${sqlQuote(user)}'`, `CLIENT_SECRET '${sqlQuote(c.adminPassword)}'`);
    }
    await opts.exec(`CREATE OR REPLACE SECRET ${secretName} (${parts.join(", ")})`);
    // The extension copies the secret into the catalog at ATTACH time, and
    // IF NOT EXISTS skips a catalog that is already attached. So a rotated
    // token or client secret takes effect only after a Trex restart.
    const schemaOpt = c.schema ? `, SCHEMA '${sqlQuote(c.schema)}'` : "";
    // ATTACH waits for a stopped warehouse to start, with no limit by default, and
    // the exec is synchronous. Cap the wait, then put back the previous value
    // (RESET would drop an operator's SET GLOBAL to the extension default).
    const rows = await opts.exec("SELECT current_setting('dbx_statement_timeout_ms') AS v");
    const previous = Number((rows as Array<{ v?: unknown }> | undefined)?.[0]?.v);
    await opts.exec(`SET dbx_statement_timeout_ms = ${DATABRICKS_ATTACH_TIMEOUT_MS}`);
    try {
      await opts.exec(
        `ATTACH IF NOT EXISTS '${sqlQuote(c.name ?? "")}' AS ${alias} (TYPE databricks, SECRET ${secretName}${schemaOpt})`,
      );
    } finally {
      await opts.exec(
        `SET dbx_statement_timeout_ms = ${Number.isInteger(previous) && previous >= 0 ? previous : 0}`,
      );
    }
    return true;
  }
  if (dialect === "hana") {
    // Every HANA schema the user can see, or each of c.hanaSchemas, is
    // `<id>__srcdb.<schema>`. Every session routed to this server copies the
    // whole catalog, so limiting it keeps those sessions cheap. The catalog
    // is read-only (reads go through trex_hana_scan) unless TREX_HANA_WRITABLE=true.
    // The URL with the password goes into a secret the hana extension keeps;
    // the ATTACH names it without, since duckdb_databases() shows every SQL
    // user the path.
    const secretName = `${alias}_secret`;
    await opts.exec(
      `SELECT * FROM trex_hana_create_secret('${secretName}', url = '${sqlQuote(hanaConnectionUrl(c))}')`,
    );
    const attachOptions = ["TYPE hana", `SECRET '${secretName}'`];
    if (c.hanaSchemas?.length) {
      attachOptions.push(`SCHEMAS '${sqlQuote(c.hanaSchemas.join(","))}'`);
    }
    if (Deno.env.get("TREX_HANA_WRITABLE") === "true") {
      attachOptions.push("WRITABLE true");
    }
    await opts.exec(
      `ATTACH IF NOT EXISTS '${sqlQuote(hanaAttachUrl(c))}' AS ${alias} (${attachOptions.join(", ")})`,
    );
    return true;
  }
  // No source-attach mapping for this dialect. Report the skip so callers
  // don't claim it was attached.
  return false;
}

export interface EnsureAttachedInput {
  connections?: SourceCredential[];
  cacheIds?: string[];
}

export interface AttachRequest {
  cacheIds: string[];
  connectionIds: string[];
}

// Each id costs a DB round-trip and/or an ATTACH that permanently adds a
// catalog + open file handle to the process-wide DuckDB instance (session
// teardown never DETACHes), so the request must not be unbounded.
export const MAX_ATTACH_IDS = 64;

// Indexed loop rather than .some()/.every(): those skip array holes, which would
// let a sparse array through the type check and blow up as a TypeError inside
// isValidIdentifier instead of a clean validation error.
function parseIds(value: unknown, field: string, maxLen: number): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${field} must be an array of strings`);
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const id = value[i];
    if (typeof id !== "string") {
      throw new Error(`${field}[${i}] must be a string`);
    }
    if (!isValidIdentifier(id) || id.length > maxLen) {
      throw new Error(
        `invalid ${field} entry ${JSON.stringify(id)}: must match ` +
          `${IDENTIFIER_RE.source} and be at most ${maxLen} characters`,
      );
    }
    // Duplicates would re-run the same ATTACH; harmless but wasteful.
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

export function parseAttachBody(body: unknown): AttachRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("request body must be an object");
  }
  const input = body as Record<string, unknown>;
  // hasOwn, not `in`: `in` also walks the prototype chain.
  if (!Object.hasOwn(input, "cacheIds") && !Object.hasOwn(input, "connectionIds")) {
    throw new Error("request body must include cacheIds or connectionIds");
  }
  const rawCache = input.cacheIds;
  const rawConn = input.connectionIds;
  const total = (Array.isArray(rawCache) ? rawCache.length : 0) +
    (Array.isArray(rawConn) ? rawConn.length : 0);
  if (total > MAX_ATTACH_IDS) {
    throw new Error(`too many ids: ${total} (max ${MAX_ATTACH_IDS} per request)`);
  }
  const cacheIds = parseIds(rawCache, "cacheIds", MAX_IDENTIFIER_LEN);
  const connectionIds = parseIds(rawConn, "connectionIds", MAX_SOURCE_ID_LEN);
  // A body of `{}`, `{"cacheIds": null}` or `{"cacheIds": []}` would otherwise
  // attach nothing and still answer 200 — indistinguishable from success for a
  // caller that typo'd the field name and will fail later with
  // "Catalog ... does not exist", far from the cause.
  if (cacheIds.length === 0 && connectionIds.length === 0) {
    throw new Error("cacheIds and connectionIds are both empty");
  }
  return { cacheIds, connectionIds };
}

export async function ensureAttached(
  input: EnsureAttachedInput,
  opts: AttachOpts,
): Promise<void> {
  for (const c of input.connections ?? []) {
    await ensureSourceAttached(c, { exec: opts.exec });
  }
  for (const cid of input.cacheIds ?? []) {
    await ensureCacheAttached(cid, opts);
  }
}
