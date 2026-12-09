// Redact secrets from a string before logging. SQL we log can embed
// connection strings - e.g. `ATTACH '... password=mypass' (TYPE postgres)`
// or `hdbsql://user:pass@host` - and those must never reach stdout in
// cleartext. Mirrors the key list used by the Rust SwarmLogger::sanitize.
const SECRET_KEYS = ['password', 'passwd', 'secret', 'token', 'credential', 'authorization'];
// A secret value, tried in order: a libpq-quoted value inside a SQL literal (quotes doubled), a libpq-quoted value
// (backslash escapes, up to the closing unescaped quote or the end), a double-quoted value, anything else up to the
// next whitespace.
const SECRET_VALUE = String.raw`''(?:[^'\\]|\\(?:''|[^'])|'(?!'))*''|'(?:[^'\\]|\\.)*(?:'|$)|"[^"]*"|\S+`;

export function redactSecrets(text) {
	if (typeof text !== 'string') return text;
	let out = text;
	// key=value / key:value.
	for (const key of SECRET_KEYS) {
		const re = new RegExp(`(${key}\\s*[=:]\\s*)(${SECRET_VALUE})`, 'gi');
		out = out.replace(re, '$1[REDACTED]');
	}
	// Key material inside CREATE SECRET literals ('' escapes included); mirrors
	// core/server/d2e-compat/lib/attach.ts redactSecrets.
	out = out.replace(/(PRIVATE_KEY(?:_PASSPHRASE)?\s+)'(?:[^']|'')*'/gi, "$1'[REDACTED]'");
	out = out.replace(/(SERVICE_ACCOUNT_JSON\s+)'(?:[^']|'')*'/gi, "$1'[REDACTED]'");
	// Databricks secret: TOKEN '<pat>' / CLIENT_SECRET '<secret>'.
	out = out.replace(/(\b(?:TOKEN|CLIENT_SECRET)\s+)'(?:[^']|'')*'/gi, "$1'[REDACTED]'");
	// URI userinfo: scheme://user:secret@host  ->  scheme://user:[REDACTED]@host. Up to the last '@', as a
	// password may contain one.
	out = out.replace(/([a-z][a-z0-9+.-]*:\/\/[^:/?#\s]+:)(\S+)(@)/gi, '$1[REDACTED]$3');
	return out;
}

// One libpq connection-string value: quoted, with backslash and single quote backslash-escaped, so any character
// (spaces, quotes, `;`, `=`, ...) stays inside the value.
export function libpqQuote(value) {
	return `'${String(value).replace(/[\\']/g, (c) => `\\${c}`)}'`;
}

// `ATTACH IF NOT EXISTS '<conninfo>' AS <name> (TYPE postgres)` with every conninfo value libpq-quoted and the
// whole string escaped as a SQL literal.
export function buildPostgresAttachSql(name, { host, port, databaseName, user, password }) {
	const conninfo = [
		["host", host],
		["port", port],
		["dbname", databaseName],
		["user", user],
		["password", password],
	]
		.map(([key, value]) => `${key}=${libpqQuote(value)}`)
		.join(" ");
	return `ATTACH IF NOT EXISTS '${conninfo.replace(/'/g, "''")}' AS ${name} (TYPE postgres)`;
}

// SQL string literal: single quotes doubled.
function sqlLiteral(value) {
	return `'${String(value ?? "").replace(/'/g, "''")}'`;
}

// Fields of the trexdb `extra` jsonb. The portal saves it as {Internal: {...}}; rows written straight through the
// API hold the fields unwrapped; jsonb may arrive as a string. Mirrors core/server/d2e-compat/lib/attach.ts
// extraFields.
export function extraFields(dbExtra) {
	let extra = dbExtra ?? {};
	if (typeof extra === "string") {
		try { extra = JSON.parse(extra || "{}"); } catch { return {}; }
	}
	if (!extra || typeof extra !== "object") return {};
	const inner = extra.Internal;
	if (inner && typeof inner === "object" && Object.keys(inner).length > 0) return inner;
	return extra;
}

// Statements that attach one Databricks Unity Catalog catalog as <name> with the community `databricks` extension
// (after LOAD databricks). host = workspace host, catalog = Unity Catalog catalog, warehouse = SQL warehouse id,
// user "token" or blank = personal access token in `secret`, else a service-principal client id + client secret.
// Attached writable, like postgres: d2e writes cohort and DC results to the source. Mirrors the databricks branch of
// core/server/d2e-compat/lib/attach.ts ensureSourceAttached.
export function buildDatabricksAttachSql(name, { host, catalog, warehouse, schema, user, secret }, caCert) {
	if (!warehouse) throw new Error(`databricks source ${name} has no SQL warehouse id in extra`);
	if (!secret) throw new Error(`databricks source ${name} has no token or client secret`);
	const secretName = `${name}_secret`;
	const login = String(user ?? "").trim();
	const parts = ["TYPE databricks", `HOST ${sqlLiteral(host)}`, `WAREHOUSE_ID ${sqlLiteral(warehouse)}`];
	if (login === "" || login.toLowerCase() === "token") {
		parts.push(`TOKEN ${sqlLiteral(secret)}`);
	} else {
		parts.push(`CLIENT_ID ${sqlLiteral(login)}`, `CLIENT_SECRET ${sqlLiteral(secret)}`);
	}
	const schemaOpt = schema ? `, SCHEMA ${sqlLiteral(schema)}` : "";
	return [
		// The extension's HTTP client looks for CA certs outside the Debian path and fails TLS. GLOBAL, so every
		// later session that reads <name> gets it too.
		`SET GLOBAL dbx_ca_cert = ${sqlLiteral(caCert)}`,
		`CREATE OR REPLACE SECRET ${secretName} (${parts.join(", ")})`,
		`ATTACH IF NOT EXISTS ${sqlLiteral(catalog)} AS ${name} (TYPE databricks, SECRET ${secretName}${schemaOpt})`,
	];
}
