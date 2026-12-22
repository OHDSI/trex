import { pool } from "../db.ts";
import { sessionIdleTimeoutSeconds } from "./session-timeout.ts";

// Neither refresh grant touches the engine session, so without this an active user's
// session would count as idle after one window. It never revives an idle session, and
// never fails the grant: by now the refresh token has already been rotated.
export async function slideEngineSession(sessionId: string | null | undefined): Promise<void> {
  const idle = sessionIdleTimeoutSeconds();
  if (idle === null || !sessionId) return;
  try {
    await pool.query(
      `UPDATE trexdb.session SET "updatedAt" = NOW()
        WHERE id = $1 AND "expiresAt" > NOW() AND "updatedAt" > NOW() - make_interval(secs => $2)`,
      [sessionId, idle],
    );
  } catch (err) {
    console.warn("[auth] engine session idle slide failed:", err);
  }
}
