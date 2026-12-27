import type { Pool } from "pg";
import { authenticatorPassword } from "../lib/db-url.ts";

/**
 * Give the `authenticator` role the configured password. No-op without one.
 * Call after the core migrations, since V1 creates the role and sets its
 * password, and before anything connects as it.
 */
export async function applyAuthenticatorPassword(
  pool: Pool,
  password: string | undefined = authenticatorPassword(),
): Promise<void> {
  if (!password) return;
  const client = await pool.connect();
  let failed = true;
  try {
    await client.query("BEGIN");
    // Nodes booting together would otherwise fail with "tuple concurrently updated".
    await client.query("SELECT pg_advisory_xact_lock(hashtext('trex.authenticator_password'))");
    // ALTER ROLE takes no bind parameters.
    await client.query(`ALTER ROLE authenticator PASSWORD ${client.escapeLiteral(password)}`);
    await client.query("COMMIT");
    failed = false;
  } catch (err) {
    const { code, message } = err as { code?: string; message?: string };
    throw new Error(
      `could not apply TREX_AUTHENTICATOR_PASSWORD to the authenticator role: ${message}` +
        (code === "42501"
          ? ". The DATABASE_URL user needs the ADMIN option on that role (GRANT authenticator TO <user> " +
            "WITH ADMIN OPTION); or set TREX_AUTHENTICATOR_PASSWORD to an empty value to keep the role as it is."
          : ""),
    );
  } finally {
    // Destroyed on failure: it may still be inside the aborted transaction.
    client.release(failed);
  }
}
