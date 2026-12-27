import type { VerifiedActor } from "./actor.ts";

const WEBAPI_BASE_URL = "http://localhost:8080/WebAPI";

export function recordWebApiMetric(event: "exchange" | "join" | "proxy", status: number, started: number) {
  if (Deno.env.get("D2E_WEBAPI_AUTH_METRICS") === "true") {
    console.info(JSON.stringify({
      target: "webapi", event, status, durationMs: Math.round(performance.now() - started),
    }));
  }
}

type ExchangeResult =
  | { status: 200; jwt: string }
  | { status: 401 | 403 | 502; jwt: null };

const unavailable = { status: 502, jwt: null } as const;

function credential(value: unknown): ExchangeResult {
  return typeof value === "string" && /^[!-~]+$/.test(value)
    ? { status: 200, jwt: value }
    : unavailable;
}

async function rejected(response: Response): Promise<ExchangeResult> {
  await response.body?.cancel();
  const { status } = response;
  return status === 401 || status === 403 ? { status, jwt: null } : unavailable;
}

// Older WebAPI builds return the session inline or in Bearer. Newer ones
// return a single-use code. Never log a response body or a URL carrying a code.
async function exchangeToken(token: string, login: string, signal: AbortSignal): Promise<ExchangeResult> {
  const response = await fetch(`${WEBAPI_BASE_URL}/user/login/openidDirect`, {
    method: "GET", redirect: "error", signal,
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) return rejected(response);

  const body = await response.json().catch(() => null);
  if (body?.login != null && body.login !== login) return unavailable;
  const direct = body?.jwt || response.headers.get("Bearer");
  if (direct) return credential(direct);
  if (typeof body?.code !== "string" || !body.code) return unavailable;

  const redeemed = await fetch(
    `${WEBAPI_BASE_URL}/user/login/otc?code=${encodeURIComponent(body.code)}`,
    { redirect: "error", signal },
  );
  if (!redeemed.ok) return rejected(redeemed);
  const result = await redeemed.json();
  if (result?.login != null && result.login !== login) return unavailable;
  return credential(result?.jwt);
}

// openidDirect deletes and recreates SEC_USER_ROLE rows. Concurrent logins
// for the same WebAPI login can cause optimistic locking failures. Serialize
// those writes locally, but only share a pending result for the exact same
// verified token (including issuer, session, grants and audience).
type Exchange = Promise<ExchangeResult>;
const inflight = new Map<string, Exchange>();
const writers = new Map<string, Exchange>();

// Per-process key. Neither the bearer nor a stable identifier is a map key.
let fingerprintKey: Promise<CryptoKey> | undefined;
async function fingerprint(actor: VerifiedActor, token: string): Promise<string> {
  fingerprintKey ??= crypto.subtle.generateKey(
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const bytes = new TextEncoder().encode(JSON.stringify([actor.issuer, actor.subject, actor.sessionId, token]));
  const digest = await crypto.subtle.sign("HMAC", await fingerprintKey, bytes);
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

export async function getWebApiToken(actor: VerifiedActor, token: string): Promise<ExchangeResult> {
  const started = performance.now();
  let key: string;
  try {
    key = await fingerprint(actor, token);
  } catch {
    recordWebApiMetric("exchange", 502, started);
    return unavailable;
  }
  const running = inflight.get(key);
  if (running) {
    const result = await running;
    recordWebApiMetric("join", result.status, started);
    return result;
  }

  const login = actor.subject.toLowerCase();
  const previous = writers.get(login);
  const signal = AbortSignal.timeout(30_000);
  const exchange = (async () => {
    if (previous) await previous;
    try {
      signal.throwIfAborted();
      return await exchangeToken(token, login, signal);
    } catch {
      console.error("[d2e-compat] WebAPI exchange failed");
      return unavailable;
    }
  })().finally(() => {
    inflight.delete(key);
    if (writers.get(login) === exchange) writers.delete(login);
  });
  writers.set(login, exchange);
  inflight.set(key, exchange);
  const result = await exchange;
  recordWebApiMetric("exchange", result.status, started);
  return result;
}
