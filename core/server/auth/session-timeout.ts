// SESSION_IDLE_TIMEOUT_MINUTES and SESSION_MAX_LIFETIME_HOURS. Unset keeps the
// previous limits: 1 h access tokens, REFRESH_TOKEN_TTL_DAYS, 7-day engine session.
import { refreshTokenTtlDays } from "./refresh-token-ttl.ts";

export const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 3600;

function positiveNumber(name: string): number | null {
  const raw = Deno.env.get(name);
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function sessionIdleTimeoutSeconds(): number | null {
  const minutes = positiveNumber("SESSION_IDLE_TIMEOUT_MINUTES");
  return minutes === null ? null : Math.floor(minutes * 60);
}

export function sessionMaxLifetimeSeconds(): number | null {
  const hours = positiveNumber("SESSION_MAX_LIFETIME_HOURS");
  return hours === null ? null : Math.floor(hours * 3600);
}

// A refresh is the only activity trex sees, so a bearer must not outlive the idle window.
export function accessTokenTtlSeconds(): number {
  const idle = sessionIdleTimeoutSeconds();
  return idle === null ? DEFAULT_ACCESS_TOKEN_TTL_SECONDS : Math.min(DEFAULT_ACCESS_TOKEN_TTL_SECONDS, idle);
}

// The provider plugin sets exp = iat + ttl on every rotation, so this is an idle window.
export function oidcRefreshTokenTtlSeconds(): number {
  const ttl = refreshTokenTtlDays() * 24 * 60 * 60;
  const idle = sessionIdleTimeoutSeconds();
  return idle === null ? ttl : Math.min(ttl, idle);
}

// The cookie lives as long as the session may; idle is checked on updatedAt, which a
// refresh bumps, because re-issuing the cookie from a token request is not possible.
export function engineSessionOptions(): { expiresIn: number } | undefined {
  const max = sessionMaxLifetimeSeconds();
  return max === null ? undefined : { expiresIn: max };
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
