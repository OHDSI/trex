import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { redactSecrets } from "./redact.ts";

Deno.test("redactSecrets masks credential values a teammate might paste", () => {
  const cases: Array<[string, string]> = [
    ["the admin password is Hunter2Example99", "Hunter2Example99"],
    ["password: `S3cret-value!`", "S3cret-value!"],
    ["use pw=abc123def", "abc123def"],
    ["API key: sk-proj-abcdefghijklmnopqrstuvwx", "sk-proj-abcdefghijklmnopqrstuvwx"],
    ["token ghp_abcdefghijklmnopqrstuvwxyz0123", "ghp_abcdefghijklmnopqrstuvwxyz0123"],
    ["Authorization: Bearer abcdefghijklmnop.qrs", "abcdefghijklmnop.qrs"],
    ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl is my token", "eyJhbGciOiJIUzI1NiJ9"],
    ["postgres://admin:topsecret@db:5432/x", "topsecret"],
    ["AWS AKIAABCDEFGHIJKLMNOP", "AKIAABCDEFGHIJKLMNOP"],
  ];
  for (const [input, secret] of cases) {
    const out = redactSecrets(input);
    assertEquals(out.includes(secret), false, `${input} -> ${out}`);
    assertStringIncludes(out, "[redacted]");
  }
});

Deno.test("redactSecrets leaves ordinary discussion alone", () => {
  for (
    const s of [
      "make the Add user button purple",
      "the password reset page should show a hint",
      "rotate the token after the demo",
      "see https://github.com/OHDSI/trex/pull/417",
    ]
  ) {
    assertEquals(redactSecrets(s), s);
  }
});
