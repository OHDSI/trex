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
