// Reads and writes of trexdb.database_credential. Passwords are stored in
// password_encrypted; the plaintext column only holds a value between
// save_database_credential() and encryptPlaintextCredentials().

import { decryptSecret, encryptSecret } from "../auth/crypto.ts";

export interface Queryable {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;
}

interface ConnectionPool extends Queryable {
  connect: () => Promise<Queryable & { release: () => void }>;
}

export async function inTransaction<T>(
  pool: ConnectionPool,
  fn: (client: Queryable) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** The credential to connect to a database with: Admin first, then the newest. */
export async function loadDatabaseCredential(
  db: Queryable,
  databaseId: string,
): Promise<{ username: string; password: string | null } | null> {
  const { rows } = await db.query(
    `SELECT username, password, password_encrypted
       FROM trexdb.database_credential
      WHERE "databaseId" = $1
      ORDER BY ("userScope" = 'Admin') DESC NULLS LAST, "updatedAt" DESC NULLS LAST
      LIMIT 1`,
    [databaseId],
  );
  if (rows.length === 0) return null;
  const { username, password, password_encrypted } = rows[0];
  return {
    username,
    password: password_encrypted ? await decryptSecret(password_encrypted) : password,
  };
}

export class CredentialInputError extends Error {}

export async function recoverPassword(
  plain: string | null | undefined,
  encrypted: string | null | undefined,
): Promise<string> {
  // Legacy rows can be plaintext only. Never substitute another value when
  // an existing encrypted credential cannot be read.
  return encrypted == null ? plain ?? "" : await decryptSecret(encrypted);
}

export interface CredentialInput {
  username: string;
  /** Empty or missing keeps the password that is stored already. */
  password?: string | null;
  userScope?: string | null;
  serviceScope?: string | null;
}

const serviceScopeOf = (c: { serviceScope?: string | null }) => c.serviceScope || "Internal";

/**
 * Save credentials, one row per (databaseId, username, userScope). Needs a
 * transaction: the database row is locked, because the unique index does not
 * cover rows without a userScope.
 *
 * With `replace`, each credential takes the place of the ones stored for the
 * same scopes under usernames that `credentials` does not mention.
 */
export async function saveDatabaseCredentials(
  client: Queryable,
  databaseId: string,
  credentials: CredentialInput[],
  opts: { replace?: boolean } = {},
): Promise<void> {
  await client.query(`SELECT 1 FROM trexdb.database WHERE id = $1 FOR UPDATE`, [databaseId]);
  for (const cred of credentials) {
    const userScope = cred.userScope ?? null;
    const { rows } = await client.query(
      `SELECT id, username, password, password_encrypted, "serviceScope"
         FROM trexdb.database_credential
        WHERE "databaseId" = $1 AND "userScope" IS NOT DISTINCT FROM $2
        ORDER BY "updatedAt" DESC NULLS LAST, id`,
      [databaseId, userScope],
    );
    const current = rows.find((r) => r.username === cred.username);
    const named = new Set(
      credentials.filter((c) => (c.userScope ?? null) === userScope).map((c) => c.username),
    );
    const replaced = opts.replace
      ? rows.filter((r) => !named.has(r.username) && serviceScopeOf(r) === serviceScopeOf(cred))
      : [];

    let password: string | null = null;
    let passwordEncrypted: string | null = null;
    const kept = current && serviceScopeOf(current) === serviceScopeOf(cred) ? current : undefined;
    if (!cred.password && !kept && (current || replaced.length || opts.replace)) {
      throw new CredentialInputError("Provide a password for a new account or scope");
    }
    if (cred.password || (cred.password === "" && !kept)) {
      passwordEncrypted = await encryptSecret(cred.password);
    } else if (kept) {
      password = kept.password;
      passwordEncrypted = kept.password_encrypted;
    }

    const serviceScope = cred.serviceScope ?? null;
    if (current) {
      await client.query(
        `UPDATE trexdb.database_credential
            SET password = $2, password_encrypted = $3, "serviceScope" = $4, "updatedAt" = NOW()
          WHERE id = $1`,
        [current.id, password, passwordEncrypted, serviceScope],
      );
    } else {
      await client.query(
        `INSERT INTO trexdb.database_credential
           ("databaseId", username, password, password_encrypted, "userScope", "serviceScope")
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [databaseId, cred.username, password, passwordEncrypted, userScope, serviceScope],
      );
    }
    if (replaced.length > 0) {
      await client.query(`DELETE FROM trexdb.database_credential WHERE id = ANY($1::text[])`, [
        replaced.map((r) => r.id),
      ]);
    }
  }
}

/** Move plaintext passwords into password_encrypted, for one database or for all. */
export async function encryptPlaintextCredentials(
  db: Queryable,
  databaseId: string | null = null,
): Promise<{ found: number; encrypted: number }> {
  const { rows } = await db.query(
    `SELECT id, password FROM trexdb.database_credential
      WHERE password_encrypted IS NULL AND password IS NOT NULL
        AND ($1::text IS NULL OR "databaseId" = $1)`,
    [databaseId],
  );
  let encrypted = 0;
  for (const row of rows) {
    try {
      // The password check keeps a save that lands in between.
      await db.query(
        `UPDATE trexdb.database_credential
            SET password_encrypted = $1, password = NULL, "updatedAt" = NOW()
          WHERE id = $2 AND password = $3`,
        [await encryptSecret(row.password), row.id, row.password],
      );
      encrypted++;
    } catch (e) {
      console.error(`Failed to encrypt database credential ${row.id}:`, e);
    }
  }
  return { found: rows.length, encrypted };
}
