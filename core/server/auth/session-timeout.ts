// SESSION_IDLE_TIMEOUT_MINUTES and SESSION_MAX_LIFETIME_HOURS. Unset keeps the
// previous limits: 1 h access tokens, REFRESH_TOKEN_TTL_DAYS, 7-day engine session.
import { refreshTokenTtlDays } from "./refresh-token-ttl.ts";

export const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 3600;
// Access tokens last half of it, and Atlas renews 7 minutes before expiry; below this
// it would renew in a tight loop and Atlas3's own 5-minute expiry warning would show.
export const MIN_IDLE_TIMEOUT_MINUTES = 20;
// Better Auth's default session expiresIn, which until now was trex's only inactivity limit.
const DEFAULT_ENGINE_SESSION_SECONDS = 7 * 24 * 3600;

const warned = new Set<string>();
function warnOnce(message: string) {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(`[auth] ${message}`);
}

function positiveNumber(name: string): number | null {
  const raw = Deno.env.get(name)?.trim();
  if (!raw) return null;
  const n = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : NaN;
  if (Number.isFinite(n) && n > 0) return n;
  warnOnce(`${name}=${raw} is not a positive decimal number; ignoring it`);
  return null;
}

export function sessionIdleTimeoutSeconds(): number | null {
  const minutes = positiveNumber("SESSION_IDLE_TIMEOUT_MINUTES");
  if (minutes === null) return null;
  if (minutes < MIN_IDLE_TIMEOUT_MINUTES) {
    warnOnce(`SESSION_IDLE_TIMEOUT_MINUTES=${minutes} is below ${MIN_IDLE_TIMEOUT_MINUTES}; using ${MIN_IDLE_TIMEOUT_MINUTES}`);
    return MIN_IDLE_TIMEOUT_MINUTES * 60;
  }
  return Math.floor(minutes * 60);
}

// The value the server enforces, for the browser guards; "" when unset.
export function sessionIdleTimeoutMinutesForClient(): string {
  const idle = sessionIdleTimeoutSeconds();
  return idle === null ? "" : String(idle / 60);
}

export function sessionMaxLifetimeSeconds(): number | null {
  const hours = positiveNumber("SESSION_MAX_LIFETIME_HOURS");
  return hours === null ? null : Math.floor(hours * 3600);
}

// Half the idle window, so a client that refreshes only once its token has expired
// still lands inside the refresh window; never past the session's max lifetime
// either, when its sign-in time is known.
export function accessTokenTtlSeconds(signedInAt?: Date | string | number, now: number = Date.now()): number {
  let ttl = DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
  const idle = sessionIdleTimeoutSeconds();
  if (idle !== null) ttl = Math.min(ttl, Math.floor(idle / 2));
  const max = sessionMaxLifetimeSeconds();
  if (max !== null) {
    const left = signedInAt === undefined ? max : max - elapsedSeconds(signedInAt, now);
    ttl = Math.min(ttl, Math.max(1, Math.floor(left)));
  }
  return ttl;
}

// The provider plugin sets exp = iat + ttl on every rotation, so this is an idle window.
export function oidcRefreshTokenTtlSeconds(): number {
  const ttl = refreshTokenTtlDays() * 24 * 60 * 60;
  const idle = sessionIdleTimeoutSeconds();
  return idle === null ? ttl : Math.min(ttl, idle);
}

// The cookie lives as long as the session may, never longer than the 7-day default;
// idle is checked on updatedAt, which a refresh bumps, because re-issuing the cookie
// from a token request is not possible.
export function engineSessionOptions(): { expiresIn: number } | undefined {
  const max = sessionMaxLifetimeSeconds();
  return max === null ? undefined : { expiresIn: Math.min(max, DEFAULT_ENGINE_SESSION_SECONDS) };
}

function elapsedSeconds(since: Date | string | number, now: number): number {
  const at = new Date(since).getTime();
  return Number.isFinite(at) ? (now - at) / 1000 : Infinity;
}

export function isPastIdleTimeout(lastActivity: Date | string | number, now: number = Date.now()): boolean {
  const idle = sessionIdleTimeoutSeconds();
  return idle !== null && elapsedSeconds(lastActivity, now) > idle;
}

export function isPastMaxLifetime(signedInAt: Date | string | number | null | undefined, now: number = Date.now()): boolean {
  const max = sessionMaxLifetimeSeconds();
  return max !== null && elapsedSeconds(signedInAt ?? NaN, now) > max;
}
