import { assertEquals } from "jsr:@std/assert";
import {
  accessTokenTtlSeconds,
  engineSessionOptions,
  isPastIdleTimeout,
  isPastMaxLifetime,
  oidcRefreshTokenTtlSeconds,
  sessionIdleTimeoutSeconds,
  sessionMaxLifetimeSeconds,
} from "./session-timeout.ts";

const NOW = 1_700_000_000_000;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

function withEnv(env: Record<string, string | undefined>, fn: () => void) {
  const keys = ["SESSION_IDLE_TIMEOUT_MINUTES", "SESSION_MAX_LIFETIME_HOURS", "REFRESH_TOKEN_TTL_DAYS"];
  const saved = Object.fromEntries(keys.map((k) => [k, Deno.env.get(k)]));
  try {
    for (const k of keys) {
      const v = env[k];
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
}

Deno.test("unset keeps the previous limits", () => {
  withEnv({}, () => {
    assertEquals(sessionIdleTimeoutSeconds(), null);
    assertEquals(sessionMaxLifetimeSeconds(), null);
    assertEquals(accessTokenTtlSeconds(), 3600);
    assertEquals(oidcRefreshTokenTtlSeconds(), 30 * 24 * 3600);
    assertEquals(engineSessionOptions(), undefined);
    assertEquals(isPastIdleTimeout(NOW - 365 * 24 * HOUR, NOW), false);
    assertEquals(isPastMaxLifetime(NOW - 365 * 24 * HOUR, NOW), false);
  });
});

Deno.test("invalid values are treated as unset", () => {
  withEnv({ SESSION_IDLE_TIMEOUT_MINUTES: "garbage", SESSION_MAX_LIFETIME_HOURS: "-1" }, () => {
    assertEquals(sessionIdleTimeoutSeconds(), null);
    assertEquals(sessionMaxLifetimeSeconds(), null);
  });
});

Deno.test("an idle timeout caps the access token and the OIDC refresh window", () => {
  withEnv({ SESSION_IDLE_TIMEOUT_MINUTES: "30" }, () => {
    assertEquals(accessTokenTtlSeconds(), 1800);
    assertEquals(oidcRefreshTokenTtlSeconds(), 1800);
    assertEquals(engineSessionOptions(), undefined);
  });
});

Deno.test("the engine session and its cookie live for the max lifetime", () => {
  withEnv({ SESSION_IDLE_TIMEOUT_MINUTES: "30", SESSION_MAX_LIFETIME_HOURS: "12" }, () => {
    assertEquals(engineSessionOptions(), { expiresIn: 12 * 3600 });
  });
});

Deno.test("an idle timeout longer than an hour leaves the access token at an hour", () => {
  withEnv({ SESSION_IDLE_TIMEOUT_MINUTES: "120" }, () => {
    assertEquals(accessTokenTtlSeconds(), 3600);
    assertEquals(oidcRefreshTokenTtlSeconds(), 7200);
  });
});

Deno.test("idle boundary: exactly at the timeout is not idle, just over is", () => {
  withEnv({ SESSION_IDLE_TIMEOUT_MINUTES: "30" }, () => {
    assertEquals(isPastIdleTimeout(NOW - 30 * MIN, NOW), false);
    assertEquals(isPastIdleTimeout(NOW - 30 * MIN - 1, NOW), true);
  });
});

Deno.test("max lifetime boundary and string timestamps", () => {
  withEnv({ SESSION_MAX_LIFETIME_HOURS: "12" }, () => {
    assertEquals(isPastMaxLifetime(new Date(NOW - 12 * HOUR).toISOString(), NOW), false);
    assertEquals(isPastMaxLifetime(new Date(NOW - 12 * HOUR - 1), NOW), true);
  });
});

Deno.test("fails closed on an unparseable timestamp when a limit is set", () => {
  withEnv({ SESSION_IDLE_TIMEOUT_MINUTES: "30", SESSION_MAX_LIFETIME_HOURS: "12" }, () => {
    assertEquals(isPastIdleTimeout("not-a-date", NOW), true);
    assertEquals(isPastMaxLifetime("not-a-date", NOW), true);
  });
});
