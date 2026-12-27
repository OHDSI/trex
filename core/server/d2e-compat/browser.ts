import type { Express, Request } from "express";
import { BASE_PATH } from "../config.ts";
import { signAccessToken } from "../auth/jwt.ts";
import { verifyIdpToken } from "./auth.ts";
import { resolveIdpConfig } from "./idp.ts";
import { actorFromVerifiedClaims } from "./lib/actor.ts";

const endpoint = BASE_PATH + "/d2e/session";
const cookie = "__Host-trex-d2e";
const marker = "x-d2e-session";
const lifetime = 300;
type Grant = { token: string; subject: string; expires: number; browser: string };

async function verifyUser(token: string) {
  const claims = await verifyIdpToken(token);
  if (!claims) return null;
  const actor = actorFromVerifiedClaims(claims);
  const { resource, idp, clientId } = resolveIdpConfig(Deno.env.toObject());
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (idp !== "trex" || !clientId || claims.client_id !== clientId) return null;
  if (!actor || !resource || !audiences.includes(resource) ||
      claims.grant_type === "client_credentials" || claims.client_id === actor.subject ||
      claims.trex_role === "service" || typeof claims.exp !== "number") return null;
  if (!actor.sessionId) return null;
  // Do not rely on the compatibility middleware's positive session cache.
  const { pool } = await import("../db.ts");
  const result = await pool.query(
    'SELECT 1 FROM trexdb.session WHERE id = $1 AND "userId" = $2 AND "expiresAt" > now()',
    [actor.sessionId, actor.subject],
  );
  if (!result.rows.length) return null;
  return {
    subject: actor.subject, expires: claims.exp,
    email: typeof claims.email === "string" ? claims.email : null,
  };
}

type User = NonNullable<Awaited<ReturnType<typeof verifyUser>>>;

async function nativeToken(user: User) {
  // D2E's existing ownership key is the exact IdP subject. Only the gateway
  // signs. D2E system administrators do not acquire trex service_role.
  const exp = Math.min(user.expires, Math.floor(Date.now() / 1000) + lifetime);
  const access_token = await signAccessToken({
    id: user.subject, email: user.email, role: "user",
    app_metadata: { provider: "trex", providers: ["trex"] },
  }, crypto.randomUUID(), exp);
  return { access_token, token_type: "bearer", expires_at: exp };
}

function browserId(req: Request) {
  return req.headers.cookie?.split(/;\s*/).find((v) => v.startsWith(cookie + "="))?.slice(cookie.length + 1);
}

export function mountBrowserAuth(app: Express, verify = verifyUser, issue = nativeToken) {
  // Explicit cutover for clients that still need a native bearer.
  if (Deno.env.get("D2E_NATIVE_EXCHANGE") === "true") {
    app.post("/trex-token", async (req, res) => {
      res.set("Cache-Control", "no-store");
      try {
        const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
        const user = token && await verify(token);
        if (!user) return res.sendStatus(401);
        return res.json(await issue(user));
      } catch {
        return res.sendStatus(503);
      }
    });
  }

  const origin = Deno.env.get("D2E_BROWSER_ORIGIN");
  app.get(BASE_PATH + "/d2e/capabilities", (_req, res) => {
    res.set("Cache-Control", "no-store").json({ browserSession: !!origin });
  });
  if (!origin) {
    app.use((req, res, next) => {
      if (req.get(marker) !== undefined) return res.sendStatus(503);
      next();
    });
    return;
  }
  if (new URL(origin).origin !== origin || !origin.startsWith("https://")) {
    throw new Error("D2E_BROWSER_ORIGIN requires an exact HTTPS origin");
  }
  const grants = new Map<string, Grant>();
  const sweep = setInterval(() => {
    for (const [id, grant] of grants) if (grant.expires <= Date.now()) grants.delete(id);
  }, 30_000);
  Deno.unrefTimer(sweep);

  app.use(async (req, res, next) => {
    const id = req.get(marker);
    const control = req.path === endpoint;
    const browser = browserId(req);
    if (browser !== undefined) {
      req.headers.cookie = req.headers.cookie!.split(/;\s*/).filter((v) => !v.startsWith(cookie + "=")).join("; ");
    }
    if (!control && id === undefined) return next();
    res.set("Cache-Control", "no-store");
    if ((!req.headers.origin && !(req.method === "GET" && req.get("sec-fetch-site") === "same-origin")) ||
        (req.headers.origin && req.headers.origin !== origin) || !id ||
        req.headers.apikey || req.headers["x-api-key"] || (req as any).vouched) {
      return res.sendStatus(403);
    }
    try {
      if (control && req.method === "POST" && id === "create") {
        const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
        if (!token) return res.sendStatus(401);
        const user = await verify(token);
        // Only a local provider can check logout on every session request.
        if (!user) return res.sendStatus(401);
        if (grants.size >= 4096) return res.sendStatus(503);
        const binding = browser && /^[a-f0-9-]{36}$/.test(browser) ? browser : crypto.randomUUID();
        const handle = crypto.randomUUID();
        const expires = Math.min(user.expires * 1000, Date.now() + lifetime * 1000);
        grants.set(handle, { token, subject: user.subject, expires, browser: binding });
        res.cookie(cookie, binding, { secure: true, httpOnly: true, sameSite: "strict", path: "/" });
        return res.json({ handle, expires });
      }
      const grant = grants.get(id);
      if (!grant || grant.browser !== browser || req.headers.authorization) return res.sendStatus(401);
      if (control && req.method === "DELETE") {
        for (const [key, g] of grants) {
          if (g.browser === browser && g.subject === grant.subject) grants.delete(key);
        }
        return res.sendStatus(204);
      }
      const graphql = req.path === BASE_PATH + "/graphql" && req.method === "POST";
      const cohorts = /^\/WebAPI\/cohortdefinition(?:\/\d+)?$/.test(req.path) && req.method === "GET";
      if ((!graphql && !cohorts) || req.url.includes("?")) return res.sendStatus(403);
      const user = grant.expires > Date.now() && await verify(grant.token);
      if (!user || user.subject !== grant.subject) {
        grants.delete(id);
        return res.sendStatus(401);
      }
      const bearer = graphql ? (await issue(user)).access_token : grant.token;
      if (grants.get(id) !== grant || grant.expires <= Date.now()) return res.sendStatus(401);
      delete req.headers.cookie;
      delete req.headers[marker];
      req.headers.authorization = "Bearer " + bearer;
      return next();
    } catch {
      return res.sendStatus(503);
    }
  });
  return () => clearInterval(sweep);
}
