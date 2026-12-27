import type { Request, Response, NextFunction } from "express";
import { Pool } from "pg";
import { verifyAccessToken } from "../auth/jwt.ts";
import { isSbKey, resolveSbKeyRole } from "../auth/sb-keys.ts";
import { poolSsl } from "../lib/db-ssl.ts";
import { pgRoleForUserRole } from "../lib/pg-role.ts";

let pool: InstanceType<typeof Pool> | null = null;

function getPool(): InstanceType<typeof Pool> {
  if (!pool) {
    const databaseUrl = Deno.env.get("DATABASE_URL");
    if (databaseUrl) {
      pool = new Pool({
        connectionString: databaseUrl,
        options: "-c search_path=trexdb,public",
        ...poolSsl(databaseUrl),
      });
    }
  }
  return pool!;
}

async function applicationRolesFor(userId: string): Promise<string[]> {
  try {
    const p = getPool();
    if (!p) return [];
    const result = await p.query(
      `SELECT r.name FROM trexdb.user_role ur
       JOIN trexdb.role r ON ur."roleId" = r.id
       WHERE ur."userId" = $1`,
      [userId],
    );
    return result.rows.map((row: any) => row.name);
  } catch {
    return [];
  }
}

/** Whether the stored account is an active admin, whatever the token says. */
export async function hasAdminAccount(userId: string): Promise<boolean> {
  try {
    const result = await getPool()?.query(
      `SELECT 1 FROM trexdb."user"
        WHERE id = $1 AND role = 'admin' AND banned IS NOT TRUE AND "deletedAt" IS NULL`,
      [userId],
    );
    return !!result?.rows.length;
  } catch {
    return false;
  }
}

export async function authContext(
  req: Request,
  _res: Response,
  next: NextFunction,
) {
  try {
    // 0. A user a trusted front end vouched for. vouch-exchange.ts verified the
    // service key and resolved the user before any route ran; the identity is
    // taken from its marker rather than from the headers because the
    // Authorization header on such a request may be the front end's own token,
    // which trex cannot verify.
    const vouched = (req as any).vouched as
      | { userId: string; role: "admin" | "user"; claims: Record<string, unknown> }
      | undefined;
    if (vouched) {
      (req as any).pgSettings = {
        role: pgRoleForUserRole(vouched.role),
        "app.user_id": vouched.userId,
        "app.user_role": vouched.role,
        "request.jwt.claims": JSON.stringify(vouched.claims),
      };
      (req as any).applicationRoles = await applicationRolesFor(vouched.userId);
      return next();
    }

    // 1. Check Bearer token (Authorization header) or sb-access-token cookie.
    // The ?token= query parameter is intentionally NOT accepted: URLs leak
    // through access logs, browser history, and Referer headers, so any
    // bearer credential in the query string is a credential disclosure
    // vector. Use the Authorization header or the sb-access-token cookie.
    const authHeader = req.headers.authorization;
    const cookieToken = req.headers.cookie
      ?.split(";")
      .map((c) => c.trim())
      .find((c) => c.startsWith("sb-access-token="))
      ?.split("=")
      .slice(1)
      .join("=");
    const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : cookieToken;
    if (bearerToken) {
      const token = bearerToken;
      const claims = await verifyAccessToken(token);
      // Long-lived service_role / anon keys must only be sent via the `apikey`
      // header. Accepting them in the user-bearer channels (Authorization
      // Bearer, sb-access-token cookie) would let any holder of the
      // service_role key impersonate admin from a browser context or via a
      // leaked URL. Fall through to the apikey-header branch instead.
      if (claims && claims.role !== "service_role" && claims.role !== "anon") {
        const trexRole = claims.app_metadata?.trex_role || "user";
        (req as any).pgSettings = {
          role: pgRoleForUserRole(trexRole),
          "app.user_id": claims.sub,
          "app.user_role": trexRole,
          "request.jwt.claims": JSON.stringify(claims),
        };

        (req as any).applicationRoles = await applicationRolesFor(claims.sub);

        return next();
      }
    }

    // 2. Check apikey header (anon/service_role — legacy JWT or new sb_ key)
    const apikey = req.headers.apikey as string | undefined;
    if (apikey) {
      // New-format keys resolve by equality; same channel policy as legacy
      // long-lived keys — only the apikey header grants these roles.
      const sbRole = isSbKey(apikey) ? await resolveSbKeyRole(apikey) : null;
      if (sbRole === "anon") {
        (req as any).pgSettings = {
          role: "anon",
          "request.jwt.claims": JSON.stringify({ role: "anon" }),
        };
        (req as any).applicationRoles = [];
        return next();
      }
      if (sbRole === "service_role") {
        (req as any).pgSettings = {
          role: "service_role",
          "app.user_role": "admin",
          "request.jwt.claims": JSON.stringify({ role: "service_role" }),
        };
        (req as any).applicationRoles = [];
        return next();
      }

      const claims = await verifyAccessToken(apikey);
      if (claims?.role === "anon") {
        (req as any).pgSettings = {
          role: "anon",
          "request.jwt.claims": JSON.stringify(claims),
        };
        (req as any).applicationRoles = [];
        return next();
      }
      if (claims?.role === "service_role") {
        (req as any).pgSettings = {
          role: "service_role",
          "app.user_role": "admin",
          "request.jwt.claims": JSON.stringify(claims),
        };
        (req as any).applicationRoles = [];
        return next();
      }
    }

    // 3. No valid auth — set empty context
    (req as any).pgSettings = { role: "anon" };
    (req as any).applicationRoles = [];
  } catch {
    (req as any).pgSettings = { role: "anon" };
    (req as any).applicationRoles = [];
  }

  next();
}
