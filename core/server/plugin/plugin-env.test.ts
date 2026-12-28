import { assertEquals } from "jsr:@std/assert";
if (!Deno.env.get("DATABASE_URL")) Deno.env.set("DATABASE_URL", "postgres://u:p@127.0.0.1:1/none");
const { pluginEnv, substituteEnvVarsInObject } = await import("./function.ts");

const manifest = { _shared: { A: "${PLUGIN_ENV_TEST_A}", B: "${PLUGIN_ENV_TEST_B:-none}", TZ: "${TZ:-UTC}" } };

Deno.test("installed plugins substitute any host variable", () => {
  Deno.env.set("PLUGIN_ENV_TEST_A", "a");
  Deno.env.set("PLUGIN_ENV_TEST_B", "b");
  assertEquals(substituteEnvVarsInObject(manifest, pluginEnv(false))._shared.A, "a");
  assertEquals(substituteEnvVarsInObject(manifest)._shared.B, "b");
});

Deno.test("runtime-registered plugins substitute listed variables only", () => {
  Deno.env.set("PLUGIN_ENV_TEST_A", "a");
  Deno.env.set("PLUGIN_ENV_TEST_B", "b");
  Deno.env.set("TZ", "Europe/Berlin");
  assertEquals(substituteEnvVarsInObject(manifest, pluginEnv(true)), {
    _shared: { A: "", B: "none", TZ: "Europe/Berlin" },
  });
  Deno.env.set("DEVX_APP_ENV_ALLOWLIST", "PLUGIN_ENV_TEST_A, OTHER");
  try {
    assertEquals(substituteEnvVarsInObject(manifest, pluginEnv(true))._shared.A, "a");
  } finally {
    Deno.env.delete("DEVX_APP_ENV_ALLOWLIST");
  }
});
