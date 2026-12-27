// plugin-update replaces the installed version in place: it never removes the
// old one itself, and it reports the install function's result row.
//
// Gated on DATABASE_URL and dynamically imported because plugins.ts pulls in
// db.ts, which throws at module load without one.
import { assertEquals, assertStringIncludes } from "jsr:@std/assert";

const dbUrl = Deno.env.get("DATABASE_URL");

// deno-lint-ignore no-explicit-any
type Handler = (args: any) => Promise<any>;

async function pluginUpdate(row: unknown): Promise<{ handler: Handler; statements: string[] }> {
  const statements: string[] = [];
  // deno-lint-ignore no-explicit-any
  (globalThis as any).Trex = {
    TrexDB: class {
      execute(sql: string) {
        statements.push(sql);
        return Promise.resolve([{ install_results: JSON.stringify(row) }]);
      }
    },
  };
  const { registerPluginTools } = await import("./plugins.ts");
  const tools = new Map<string, Handler>();
  registerPluginTools({
    tool: (name: string, _desc: string, _schema: unknown, fn: Handler) => tools.set(name, fn),
    // deno-lint-ignore no-explicit-any
  } as any);
  return { handler: tools.get("plugin-update")!, statements };
}

const options = { ignore: !dbUrl, sanitizeResources: false, sanitizeOps: false };

Deno.test("plugin-update installs over the existing version", options, async () => {
  const { handler, statements } = await pluginUpdate({ success: true, version: "2.0.0" });
  const res = await handler({ packageName: "@trex/demo", version: "2.0.0" });
  assertEquals(res.isError, undefined);
  assertEquals(statements.length, 1);
  assertStringIncludes(statements[0], "trex_plugin_install('@trex/demo@2.0.0'");
});

for (const row of [{ success: false, error: "HTTP 404" }, { error: "HTTP 404" }]) {
  Deno.test(`plugin-update reports ${JSON.stringify(row)} as a failure`, options, async () => {
    const { handler, statements } = await pluginUpdate(row);
    const res = await handler({ packageName: "@trex/demo" });
    assertEquals(res.isError, true);
    assertStringIncludes(res.content[0].text, "HTTP 404");
    assertEquals(statements.length, 1);
  });
}
