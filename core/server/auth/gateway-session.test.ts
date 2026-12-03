// A trex access token must stop verifying at the d2e-compat gateway once the
// session it was issued under has ended, and ending that session must take the
// refresh chain with it, offline_access included.
//
// Gated on DATABASE_URL like the other auth suites.
import { assertEquals, assertNotEquals } from "jsr:@std/assert";
import { exportJWK, generateKeyPair, SignJWT } from "npm:jose";

const DATABASE_URL = Deno.env.get("DATABASE_URL");
const VALID_ROOT = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i)));
const PORT = 39291;

// deno-lint-ignore no-explicit-any
type Pool = any;

const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
const jwk = { ...(await exportJWK(publicKey)), kid: "gw-session", alg: "RS256", use: "sig" };

function dbTest(
  name: string,
  fn: (ctx: { pool: Pool; userId: string; sessionId: string; sign: (sid: string) => Promise<string> }) => Promise<void>,
) {
  Deno.test({
    name,
    ignore: !DATABASE_URL,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const saved = Object.fromEntries(
        ["TREX_ROOT_KEY", "D2E_IDP", "TREX_OIDC_ISSUER"].map((k) => [k, Deno.env.get(k)]),
      );
      Deno.env.set("TREX_ROOT_KEY", VALID_ROOT);
      Deno.env.set("D2E_IDP", "trex");
      Deno.env.set("TREX_OIDC_ISSUER", `http://localhost:${PORT}`);
      const { resolveIdpConfig } = await import("../d2e-compat/idp.ts");
      const { issuer, jwksUri, audiences } = resolveIdpConfig(Deno.env.toObject());
      const jwksPath = new URL(jwksUri).pathname;

      const server = Deno.serve({ port: PORT, onListen() {} }, (req) =>
        new URL(req.url).pathname === jwksPath
          ? Response.json({ keys: [jwk] })
          : new Response("not found", { status: 404 }));

      const sign = (sid: string) =>
        new SignJWT({ sid })
          .setProtectedHeader({ alg: "RS256", kid: "gw-session" })
          .setSubject(userId)
          .setIssuer(issuer)
          .setAudience(audiences.length ? audiences : issuer)
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(privateKey);

      const { pool } = await import("../db.ts");
      const userId = crypto.randomUUID();
      const sessionId = `s-${userId}`;
      await pool.query(
        `INSERT INTO trexdb."user" (id, name, email, role, "emailVerified")
         VALUES ($1, 'G', $2, 'user', true)`,
        [userId, `gw-${userId.slice(0, 8)}@example.com`],
      );
      await pool.query(
        `INSERT INTO trexdb.session (id, "userId", token, "expiresAt") VALUES ($1, $2, $3, NOW() + interval '1 day')`,
        [sessionId, userId, `t-${userId}`],
      );
      try {
        await fn({ pool, userId, sessionId, sign });
      } finally {
        await pool.query(`DELETE FROM trexdb."user" WHERE id = $1`, [userId]);
        await server.shutdown();
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) Deno.env.delete(k);
          else Deno.env.set(k, v);
        }
      }
    },
  });
}

dbTest("a token verifies while its session lives and is refused once it ends", async ({ pool, sessionId, sign }) => {
  const { verifyIdpToken, _resetSessionCache } = await import("../d2e-compat/auth.ts");
  _resetSessionCache();
  const token = await sign(sessionId);
  assertNotEquals(await verifyIdpToken(token), null);

  await pool.query(`DELETE FROM trexdb.session WHERE id = $1`, [sessionId]);
  _resetSessionCache();
  assertEquals(await verifyIdpToken(token), null);
});

dbTest("a token naming an expired session is refused", async ({ pool, sessionId, sign }) => {
  const { verifyIdpToken, _resetSessionCache } = await import("../d2e-compat/auth.ts");
  _resetSessionCache();
  await pool.query(`UPDATE trexdb.session SET "expiresAt" = NOW() - interval '1 minute' WHERE id = $1`, [sessionId]);
  assertEquals(await verifyIdpToken(await sign(sessionId)), null);
});

dbTest("a token naming an unknown session is refused", async ({ sign }) => {
  const { verifyIdpToken, _resetSessionCache } = await import("../d2e-compat/auth.ts");
  _resetSessionCache();
  assertEquals(await verifyIdpToken(await sign(`missing-${crypto.randomUUID()}`)), null);
});

dbTest("deleting a session revokes its offline_access refresh tokens", async ({ pool, userId, sessionId }) => {
  const keys = await import("./keys.ts");
  keys._resetRootKeyCache();
  const { auth } = await import("./better-auth.ts");
  const clientId = `gw-${userId.slice(0, 8)}`;
  await pool.query(
    `INSERT INTO trexdb."oauthClient" (id, "clientId", "redirectUris") VALUES ($1, $1, '[]'::jsonb)`,
    [clientId],
  );
  try {
    await pool.query(
      `INSERT INTO trexdb."oauthRefreshToken" (id, token, "clientId", "sessionId", "userId", "expiresAt", "createdAt", scopes)
       VALUES ($1, $1, $2, $3, $4, NOW() + interval '1 day', NOW(), '["openid","offline_access"]'::jsonb)`,
      [`ort-${userId}`, clientId, sessionId, userId],
    );
    const ctx = await auth.$context;
    await ctx.internalAdapter.deleteSession(`t-${userId}`);
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM trexdb."oauthRefreshToken" WHERE "userId" = $1`,
      [userId],
    );
    assertEquals(rows[0].n, 0);
  } finally {
    await pool.query(`DELETE FROM trexdb."oauthClient" WHERE id = $1`, [clientId]);
  }
});
