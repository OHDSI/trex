// Ports src/PostgREST/Admin.hs — health/inspection endpoints.
//
// PostgREST serves these on a separate admin port; here they live under
// /admin/* on both mounts, including the public /rest/v1. Liveness and
// readiness are open to health checks; the config needs the service role.

import { authenticate } from "./auth/jwt.ts";
import { type AppConfig, getConfig } from "./config.ts";
import { adminRoleRequired, jwtTokenRequired } from "./errors.ts";
import { getSchemaCache } from "./schema-cache/index.ts";

const REDACTED = "<redacted>";

/** Same rule as the server's admin APIs: the service role or a trex admin. */
async function requireAdmin(authorization: string | null, config: AppConfig): Promise<void> {
  const { claims, role, authed } = await authenticate(authorization, config);
  const appMetadata = claims.app_metadata as { trex_role?: unknown } | undefined;
  if (role === "service_role" || appMetadata?.trex_role === "admin") return;
  throw authed ? adminRoleRequired() : jwtTokenRequired("Authentication is required");
}

/** Settings with a dotted name are application-defined, so their values stay private. */
function redactConfig(config: AppConfig): Record<string, unknown> {
  const redactIf = (settings: Record<string, string>, secret: (name: string) => boolean) =>
    Object.fromEntries(Object.entries(settings).map(([k, v]) => [k, secret(k) ? REDACTED : v]));
  return {
    ...config,
    jwtSecret: config.jwtSecret === null ? null : REDACTED,
    appSettings: redactIf(config.appSettings, () => true),
    roleSettings: Object.fromEntries(
      Object.entries(config.roleSettings).map(([role, s]) => [role, redactIf(s, (name) => name.includes("."))]),
    ),
  };
}

/**
 * Handles /admin/* paths. `path` is the in-API path (e.g. "/admin/live").
 * Returns null for unknown admin paths.
 */
export async function handleAdmin(path: string, method: string, authorization: string | null): Promise<Response | null> {
  if (method !== "GET" && method !== "HEAD") return null;
  switch (path) {
    case "/admin/live":
      // The worker responding at all means the event loop is alive.
      return new Response(null, { status: 200 });
    case "/admin/ready":
      // Admin.hs isReady: 503 until the schema cache has loaded.
      try {
        await getSchemaCache();
        return new Response(null, { status: 200 });
      } catch {
        return new Response(null, { status: 503 });
      }
    case "/admin/config": {
      // Admin.hs config reply (Config.hs toText dump) — effective config as
      // JSON with secret values redacted.
      const config = await getConfig();
      await requireAdmin(authorization, config);
      return new Response(JSON.stringify(redactConfig(config), null, 2), {
        status: 200,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
    case "/admin/schema_cache":
      // TODO(phase 4+): dump the loaded schema cache (needs JSON encoders).
      return new Response(JSON.stringify({ error: "not implemented" }), {
        status: 501,
        headers: { "Content-Type": "application/json" },
      });
    case "/admin/metrics":
      // Deliberately stubbed — trex has its own metrics story.
      return new Response("metrics not supported", { status: 501 });
    default:
      return null;
  }
}
