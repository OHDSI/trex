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
	// A password SQL literal ('' escapes included): CREATE SECRET ... (TYPE postgres, PASSWORD 'pw'). Before the
	// key=value pass.
	out = out.replace(/(\bPASSWORD\s+)'(?:[^']|'')*'/gi, "$1'[REDACTED]'");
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

// The secret holding the password of the postgres database attached as <name>.
export function postgresSecretName(name) {
	return `${name}_secret`;
}

// `CREATE OR REPLACE SECRET <name>_secret (TYPE postgres, PASSWORD '...')`: the password of
// buildPostgresAttachSql's ATTACH, kept out of its path, which duckdb_databases() shows to every SQL user. The
// extension escapes it for libpq. Drop the secret once attached (the catalog keeps the connection string): left in
// place, any SQL user could name it in an ATTACH to another host, which would then be sent the password.
export function buildPostgresSecretSql(name, password) {
	return `CREATE OR REPLACE SECRET ${postgresSecretName(name)} (TYPE postgres, PASSWORD '${String(password).replace(/'/g, "''")}')`;
}

// `ATTACH IF NOT EXISTS '<conninfo>' AS <name> (TYPE postgres, SECRET <name>_secret)` with every conninfo value
// libpq-quoted and the whole string escaped as a SQL literal; the password comes from buildPostgresSecretSql.
export function buildPostgresAttachSql(name, { host, port, databaseName, user }) {
	const conninfo = [
		["host", host],
		["port", port],
		["dbname", databaseName],
		["user", user],
	]
		.map(([key, value]) => `${key}=${libpqQuote(value)}`)
		.join(" ");
	return `ATTACH IF NOT EXISTS '${conninfo.replace(/'/g, "''")}' AS ${name} (TYPE postgres, SECRET ${postgresSecretName(name)})`;
}

function sqlLiteral(value) {
	return `'${String(value ?? "").replace(/'/g, "''")}'`;
}

// Fields of the trexdb `extra` jsonb. The portal saves it as {Internal: {...}}; rows written straight through the
// API hold the fields unwrapped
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

// Bounds one ATTACH, which is synchronous: a stopped warehouse may take 30s to start, an unreachable host fails after
// two 15s requests (a healthy submit answers within 10s). Same values as DATABRICKS_LIMITS in
// core/server/lib/trex-db.ts.
const DATABRICKS_LIMITS = { dbx_statement_timeout_ms: 30000, dbx_http_timeout_ms: 15000, dbx_http_retries: 1 };

// The secret and ATTACH of a databricks source. Attached writable, like postgres.
export function buildDatabricksAttachSql(name, { host, catalog, warehouse, user, secret }) {
	if (!warehouse) throw new Error(`databricks source ${name} has no SQL warehouse id in extra`);
	if (!secret) throw new Error(`databricks source ${name} has no token or client secret`);
	const login = String(user ?? "").trim();
	if (!login) throw new Error(`databricks source ${name} has no username ('token' for a PAT, or the client id)`);
	const secretName = `${name}_secret`;
	const parts = ["TYPE databricks", `HOST ${sqlLiteral(host)}`, `WAREHOUSE_ID ${sqlLiteral(warehouse)}`];
	if (login.toLowerCase() === "token") {
		parts.push(`TOKEN ${sqlLiteral(secret)}`);
	} else {
		parts.push(`CLIENT_ID ${sqlLiteral(login)}`, `CLIENT_SECRET ${sqlLiteral(secret)}`);
	}
	return [
		`CREATE OR REPLACE SECRET ${secretName} (${parts.join(", ")})`,
		`ATTACH IF NOT EXISTS ${sqlLiteral(catalog)} AS ${name} (TYPE databricks, SECRET ${secretName})`,
	];
}

// Attach a databricks source. `run` must execute every statement in one session, or the limits are gone before the
// ATTACH. The secret is dropped once attached, as for postgres: the catalog keeps its own copy.
export function attachDatabricks(run, name, credentials) {
	const [secretSql, attachSql] = buildDatabricksAttachSql(name, credentials);
	const keys = Object.keys(DATABRICKS_LIMITS);
	const [previous] = run(`SELECT ${keys.map((k) => `current_setting('${k}') AS ${k}`).join(", ")}`);
	try {
		for (const k of keys) run(`SET ${k} = ${DATABRICKS_LIMITS[k]}`);
		run(secretSql);
		run(attachSql);
	} finally {
		run(`DROP SECRET IF EXISTS ${name}_secret`);
		for (const k of keys) run(`SET ${k} = ${Number(previous[k])}`);
	}
}

// Remembers failed attaches, so that a registry write does not wait again for a source that just failed. A changed
// connection is tried at once.
export function createAttachBackoff(ms, now = Date.now) {
	const failures = new Map();
	return {
		shouldSkip(id, connection) {
			const f = failures.get(id);
			return !!f && f.connection === JSON.stringify(connection) && now() - f.at < ms;
		},
		failed(id, connection) {
			failures.set(id, { connection: JSON.stringify(connection), at: now() });
		},
		succeeded(id) {
			failures.delete(id);
		},
	};
}
