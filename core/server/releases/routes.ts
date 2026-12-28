import express from "express";
import type { Pool } from "pg";
import { Buffer } from "node:buffer";
import { apiLimiter } from "../middleware/rate-limit.ts";
import { BASE_PATH, PLUGINS_BASE_PATH } from "../config.ts";
import { verifyAccessToken } from "../auth/jwt.ts";
import { type DiscordEnv, ReleaseError } from "./policy.ts";
import { discord, dispatch } from "./discord.ts";
import { message, Releases } from "./service.ts";
import { connection, overview, saveSettings, testConnection } from "./store.ts";

export function mountReleases(app: express.Express, pool: Pool, env: () => DiscordEnv) {
  const service = new Releases(pool, env, async (channel, reply) => {
    await discord(env(), channel, reply);
  });
  const admin = `${BASE_PATH}/admin/claw/releases`;
  app.all([admin, admin + "/check"], apiLimiter, express.json({ limit: "256kb" }), async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const header = req.headers.authorization;
      const claims = header?.startsWith("Bearer ") ? await verifyAccessToken(header.slice(7)) : null;
      if (
        !claims?.sub || claims.role !== "authenticated" || !claims.session_id ||
        claims.app_metadata?.trex_role !== "admin" ||
        !/^[a-f0-9-]{36}$/i.test(claims.session_id) ||
        !(await pool.query(
          `SELECT 1 FROM trexdb."user" u JOIN trexdb.refresh_token t ON t."userId"=u.id
           WHERE u.id=$1 AND t.session_id=$2 AND NOT t.revoked AND u.role='admin'
           AND u."deletedAt" IS NULL AND u.banned IS NOT TRUE AND u."mustChangePassword" IS NOT TRUE LIMIT 1`,
          [claims.sub, claims.session_id],
        )).rowCount
      ) {
        res.status(403).json({ error: "Trex administrator required." });
        return;
      }
      if (req.path === admin + "/check" && req.method === "POST") {
        await testConnection(await connection(pool));
        res.json({ ok: true });
        return;
      }
      if (req.path !== admin || !["GET", "PUT"].includes(req.method)) {
        res.sendStatus(405);
        return;
      }
      if (req.method === "PUT") await saveSettings(pool, env(), claims.sub, req.body);
      res.json(await overview(pool, env()));
    } catch (e) {
      res.status(e instanceof ReleaseError ? 400 : 503).json({ error: message(e) });
    }
  });

  const route = `${PLUGINS_BASE_PATH}/trex/claw/eve/v1/discord`;
  // The plugin proxy preserves Buffer bodies byte-for-byte for ordinary
  // interactions. Never turn an invalid signature into a normal agent request.
  app.post(
    [route, route + "/messages"],
    express.raw({ type: "*/*", limit: "2mb" }),
    async (req, res, next) => {
      if (!Buffer.isBuffer(req.body) || !env().DISCORD_PUBLIC_KEY) return next();
      const request = new Request("https://discord.invalid/inbound", {
        method: "POST",
        headers: {
          "x-signature-ed25519": req.get("x-signature-ed25519") ?? "",
          "x-signature-timestamp": req.get("x-signature-timestamp") ?? "",
        },
        body: new Uint8Array(req.body),
      });
      try {
        const result = await dispatch(service, request, req.path.replace(/\/$/, "").endsWith("/messages"));
        if (result) {
          res.json(result);
          return;
        }
      } catch {
        res.sendStatus(401);
        return;
      }
      next();
    },
  );
  let active = false;
  const timer = setInterval(async () => {
    if (active || !env().DISCORD_BOT_TOKEN) return;
    active = true;
    try {
      await service.tick();
    } catch {
      console.warn("Claw release polling unavailable");
    } finally {
      active = false;
    }
  }, 10000);
  return () => clearInterval(timer);
}
