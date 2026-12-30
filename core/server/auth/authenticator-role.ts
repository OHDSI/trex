import { Client, type Pool } from "pg";
import { poolSsl } from "../lib/db-ssl.ts";
import { toAuthenticatorUrl, authenticatorPassword, setResolvedAuthenticatorPassword } from "../lib/db-url.ts";
import { deriveSubkey, LABELS } from "./keys.ts";

/**
 * Whether the DATABASE_URL user may set the role's password: a superuser, or
 * CREATEROLE plus, from PostgreSQL 16, the ADMIN option on the role. Before
 * V1 has created the role, CREATEROLE is enough: its creator holds that option.
 */
const CAN_ALTER_AUTHENTICATOR = `
  SELECT r.rolsuper OR (r.rolcreaterole AND (
           current_setting('server_version_num')::int < 160000
           OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticator')
           OR pg_has_role(current_user, 'authenticator', 'MEMBER WITH ADMIN OPTION')
         )) AS can_alter
    FROM pg_roles r WHERE r.rolname = current_user`;

/**
 * Settle the password before anything builds an authenticator URL: plugins
 * capture theirs (PGRST_DB_URI) when they register. A configured
 * TREX_AUTHENTICATOR_PASSWORD is used as is. Without one, trex derives a
 * per-installation password from TREX_ROOT_KEY, so no installation keeps V1's
 * public one, unless the DATABASE_URL user may not change it: the role then
 * keeps V1's password, with a warning instead of a failed boot.
 */
export async function resolveAuthenticatorPassword(
  pool: Pool,
  options: { attempts?: number; delayMs?: number } = {},
): Promise<void> {
  setResolvedAuthenticatorPassword(undefined);
  if (Deno.env.get("TREX_AUTHENTICATOR_PASSWORD")) return;
  const { attempts = 30, delayMs = 2000 } = options;
  let canAlter: boolean | undefined;
  // Postgres may still be starting next to trex.
  for (let attempt = 1; canAlter === undefined; attempt++) {
    try {
      canAlter = (await pool.query(CAN_ALTER_AUTHENTICATOR)).rows[0]?.can_alter === true;
    } catch (err) {
      if (attempt >= attempts) throw err;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  if (!canAlter) {
    console.warn(
      "[boot] the authenticator role keeps its built-in password: the DATABASE_URL user may not change it. " +
        "Grant it the ADMIN option (GRANT authenticator TO <user> WITH ADMIN OPTION) or set TREX_AUTHENTICATOR_PASSWORD.",
    );
    return;
  }
  // Same value as derive-secrets.ts writes for TREX_DERIVE_AUTHENTICATOR_PASSWORD.
  const bytes = await deriveSubkey(LABELS.authenticatorPassword);
  setResolvedAuthenticatorPassword(Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(""));
}

/**
 * Give the `authenticator` role the configured or derived password. No-op without one.
 * Call after the core migrations, since V1 creates the role and sets its
 * password, and before anything connects as it.
 */
export async function applyAuthenticatorPassword(
  pool: Pool,
  password: string | undefined = authenticatorPassword(),
): Promise<void> {
  const configured = Deno.env.get("TREX_AUTHENTICATOR_VERSION");
  if (!password && !configured) return;
  if (!password) throw new Error("Missing TREX_AUTHENTICATOR_PASSWORD for configured version");
  const version = Number(configured || "1");
  if (!Number.isSafeInteger(version) || version < 1) throw new Error("Invalid TREX_AUTHENTICATOR_VERSION");
  const client = await pool.connect();
  let failed = true;
  try {
    await client.query("BEGIN");
    // Nodes booting together would otherwise fail with "tuple concurrently updated".
    await client.query("SELECT pg_advisory_xact_lock(hashtext('trex.authenticator_password'))");
    // Store only a monotonic generation on the role itself. The marker and
    // password commit together. A replica with old configuration cannot undo it.
    const { rows } = await client.query(`
      SELECT split_part(setting, '=', 2) AS version
        FROM pg_roles CROSS JOIN LATERAL unnest(rolconfig) AS setting
       WHERE rolname = 'authenticator' AND split_part(setting, '=', 1) = 'trex.authenticator_version'
    `);
    const previous = Number(rows[0]?.version ?? 0);
    if (!Number.isSafeInteger(previous) || version < previous) throw new Error("Stale authenticator version");
    if (version > previous) {
      // ALTER ROLE takes no bind parameters.
      await client.query(`ALTER ROLE authenticator PASSWORD ${client.escapeLiteral(password)}`);
      await client.query(`ALTER ROLE authenticator SET trex.authenticator_version = '${version}'`);
    } else {
      // Reject a changed password supplied without a version bump.
      const connectionString = toAuthenticatorUrl(Deno.env.get("DATABASE_URL")!, password);
      const probe = new Client({ connectionString, ...poolSsl(connectionString), connectionTimeoutMillis: 10000 });
      try {
        await probe.connect();
      } finally {
        await probe.end().catch(() => {});
      }
    }
    await client.query("COMMIT");
    failed = false;
  } catch (err) {
    const { code } = err as { code?: string };
    throw new Error(
      `could not apply TREX_AUTHENTICATOR_PASSWORD to the authenticator role (${code ?? "verify version and configuration"})` +
        (code === "42501"
          ? ". The DATABASE_URL user needs the ADMIN option on that role (GRANT authenticator TO <user> " +
            "WITH ADMIN OPTION); or leave TREX_AUTHENTICATOR_PASSWORD unset to keep the role as it is."
          : !Deno.env.get("TREX_AUTHENTICATOR_PASSWORD")
          ? ". If TREX_AUTHENTICATOR_PASSWORD was set before, set it again with its version."
          : ""),
    );
  } finally {
    // Destroyed on failure: it may still be inside the aborted transaction.
    client.release(failed);
  }
}
