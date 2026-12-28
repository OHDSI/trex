// Turns "service key + vouched user" into that user's own credentials, before
// any route runs.
//
// A front end that authenticates users on trex's behalf (see
// vouched-identity.ts) calls with the service_role key and names the user. It
// is not enough for authContext to act on that: several routes are mounted
// ahead of authContext and read `apikey` themselves, promoting it to the
// bearer (PostgREST, edge functions, realtime). Left in place, the service key
// would make a vouched non-admin service_role on every one of them.
//
// So this runs first and exchanges the credentials in the request itself:
//
//   - `apikey` becomes a short-lived trex access token for the vouched user,
//     so anything downstream that reads it sees that user and never the key;
//   - `Authorization` is set to the same token if the request has none. One
//     that is already there is the front end's own (the agent hands it to its
//     tools to call the front end back) and is left alone — authContext takes
//     the identity from the marker below instead;
//   - the vouch headers are removed, so nothing later can act on them.
//
// On any request without a valid service key the vouch headers are simply
// dropped: they mean nothing there and must not reach a plugin worker that
// might think otherwise.
import type { NextFunction, Request, Response } from "express";
import { PLUGINS_BASE_PATH } from "../config.ts";
import { signAccessToken, verifyAccessToken } from "../auth/jwt.ts";
import { isSbKey, resolveSbKeyRole } from "../auth/sb-keys.ts";
import {
  readVouched,
  resolveVouchedUserId,
  type Vouched,
  vouchedEmail,
} from "./vouched-identity.ts";

const VOUCH_HEADERS = [
  "x-trex-vouched-login",
  "x-trex-vouched-role",
  "x-trex-vouched-issuer",
];

export interface VouchedRequestIdentity {
  userId: string;
  role: "admin" | "user";
  claims: Record<string, unknown>;
}

let resolveVouched: (v: Vouched) => Promise<string> = (v) => resolveVouchedUserId(v);

export function __setVouchResolverForTest(fn: (v: Vouched) => Promise<string>): void {
  resolveVouched = fn;
}

async function isServiceRoleKey(apikey: unknown): Promise<boolean> {
  if (typeof apikey !== "string" || !apikey) return false;
  if (isSbKey(apikey)) return (await resolveSbKeyRole(apikey)) === "service_role";
  return (await verifyAccessToken(apikey))?.role === "service_role";
}

export async function vouchExchange(req: Request, res: Response, next: NextFunction) {
  const headers = req.headers as Record<string, string | string[] | undefined>;
  if (!VOUCH_HEADERS.some((h) => headers[h] !== undefined)) return next();

  let trusted = false;
  try {
    trusted = await isServiceRoleKey(headers.apikey);
  } catch {
    trusted = false;
  }
  const vouched = trusted ? readVouched(headers) : null;
  for (const h of VOUCH_HEADERS) delete headers[h];
  if (!trusted) return next();

  // From here the caller holds the service key and asked to act as a user. A
  // vouch that cannot be used is refused: carrying on as service_role would
  // turn a malformed header, or a database that cannot resolve the user, into
  // admin.
  try {
    if (!vouched) throw new Error("malformed vouched identity");
    // WebAPI relays its own bearer only for Pythia tool callbacks. Make sure
    // it identifies the same account as the trusted conversation owner.
    if (Deno.env.get("TREX_PYTHIA_VERIFY_ACTOR") === "true" &&
        vouched.issuer === "webapi" &&
        ["ohdsi", "trex"].some((scope) => req.path.startsWith(PLUGINS_BASE_PATH + "/" + scope + "/pythia/")) &&
        !req.path.endsWith("/healthz") && !req.path.endsWith("/health")) {
      const auth = headers.authorization;
      if (typeof auth !== "string" || !/^Bearer [^\s,]+$/i.test(auth)) {
        return res.status(401).json({ error: "WebAPI bearer required" });
      }
      const base = Deno.env.get("BAO_AGENT_WEBAPI_URL") || "http://localhost:8080/WebAPI";
      const response = await fetch(base.replace(/\/$/, "") + "/user/me", {
        headers: { Authorization: auth }, redirect: "error", signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return res.status(response.status === 403 ? 403 : 401).json({ error: "WebAPI actor unavailable" });
      }
      const login = (await response.json())?.user?.login;
      if (login !== vouched.login || /^anonymous(?:user)?$/i.test(login)) {
        return res.status(403).json({ error: "WebAPI actor mismatch" });
      }
    }
    const userId = await resolveVouched(vouched);
    const token = await signAccessToken(
      {
        id: userId,
        email: vouchedEmail(vouched),
        role: vouched.role,
        app_metadata: { vouched: { issuer: vouched.issuer, login: vouched.login } },
      },
      `vouched:${vouched.issuer}`,
    );
    headers.apikey = token;
    if (!headers.authorization) headers.authorization = `Bearer ${token}`;
    const identity: VouchedRequestIdentity = {
      userId,
      role: vouched.role,
      claims: (await verifyAccessToken(token)) as unknown as Record<string, unknown>,
    };
    // deno-lint-ignore no-explicit-any
    (req as any).vouched = identity;
    return next();
  } catch (err) {
    console.error("[auth] vouched identity refused:", (err as Error).message);
    res.status(401).json({ error: "Unauthorized" });
  }
}
