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
