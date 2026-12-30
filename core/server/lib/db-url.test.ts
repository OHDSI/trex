import { assertEquals } from "jsr:@std/assert";
import { setResolvedAuthenticatorPassword, toAuthenticatorUrl, withAuthenticatorPassword } from "./db-url.ts";

Deno.test("toAuthenticatorUrl swaps user and password to authenticator", () => {
  assertEquals(
    toAuthenticatorUrl("postgres://postgres:secret@db:5432/testdb"),
    "postgres://authenticator:authenticator_pass@db:5432/testdb",
  );
});

Deno.test("toAuthenticatorUrl preserves host, port, db name and query params", () => {
  assertEquals(
    toAuthenticatorUrl("postgresql://owner:pw@127.0.0.1:6543/trex?sslmode=require"),
    "postgresql://authenticator:authenticator_pass@127.0.0.1:6543/trex?sslmode=require",
  );
});

Deno.test("toAuthenticatorUrl only rewrites the first @ (credential segment)", () => {
  assertEquals(
    toAuthenticatorUrl("postgres://postgres@db:5432/testdb"),
    "postgres://authenticator:authenticator_pass@db:5432/testdb",
  );
});

Deno.test("toAuthenticatorUrl throws when the URL has no credential segment", () => {
  let threw = false;
  try {
    toAuthenticatorUrl("postgres://db:5432/testdb");
  } catch {
    threw = true;
  }
  assertEquals(threw, true);
});

function withPasswordEnv(value: string | undefined, fn: () => void) {
  const before = Deno.env.get("TREX_AUTHENTICATOR_PASSWORD");
  const set = (v: string | undefined) =>
    v === undefined ? Deno.env.delete("TREX_AUTHENTICATOR_PASSWORD") : Deno.env.set("TREX_AUTHENTICATOR_PASSWORD", v);
  set(value);
  try {
    fn();
  } finally {
    set(before);
  }
}

Deno.test("TREX_AUTHENTICATOR_PASSWORD is used for the derived URL, escaped", () => {
  withPasswordEnv("p@ss/$&:w", () => {
    const url = new URL(toAuthenticatorUrl("postgres://postgres:secret@db:5432/testdb?sslmode=require"));
    assertEquals([url.username, decodeURIComponent(url.password)], ["authenticator", "p@ss/$&:w"]);
    assertEquals([url.host, url.pathname, url.search], ["db:5432", "/testdb", "?sslmode=require"]);
  });
});

Deno.test("withAuthenticatorPassword fills in only the built-in or a missing password", () => {
  withPasswordEnv("configured", () => {
    const expected = "postgres://authenticator:configured@db:5432/x";
    assertEquals(withAuthenticatorPassword("postgres://authenticator:authenticator_pass@db:5432/x"), expected);
    assertEquals(withAuthenticatorPassword("postgres://authenticator@db:5432/x"), expected);
    for (
      const other of [
        "postgres://authenticator:own@db:5432/x",
        "postgres://authenticator:authenticator_pass2@db:5432/x",
        "postgres://rest:authenticator_pass@db:5432/x",
        "host=db user=authenticator",
      ]
    ) assertEquals(withAuthenticatorPassword(other), other);
  });
});

Deno.test("an unset or empty TREX_AUTHENTICATOR_PASSWORD changes no URL", () => {
  const builtIn = "postgres://authenticator:authenticator_pass@db:5432/x";
  for (const value of [undefined, ""]) {
    withPasswordEnv(value, () => {
      assertEquals(withAuthenticatorPassword(builtIn), builtIn);
      assertEquals(toAuthenticatorUrl("postgres://postgres:secret@db:5432/x"), builtIn);
    });
  }
});

Deno.test("without TREX_AUTHENTICATOR_PASSWORD the password trex derived is used, and a configured one wins", () => {
  setResolvedAuthenticatorPassword("derived");
  try {
    withPasswordEnv(undefined, () => {
      assertEquals(
        withAuthenticatorPassword("postgres://authenticator:authenticator_pass@db:5432/x"),
        "postgres://authenticator:derived@db:5432/x",
      );
      assertEquals(toAuthenticatorUrl("postgres://postgres:secret@db:5432/x"), "postgres://authenticator:derived@db:5432/x");
    });
    withPasswordEnv("configured", () => {
      assertEquals(toAuthenticatorUrl("postgres://postgres:secret@db:5432/x"), "postgres://authenticator:configured@db:5432/x");
    });
  } finally {
    setResolvedAuthenticatorPassword(undefined);
  }
});
