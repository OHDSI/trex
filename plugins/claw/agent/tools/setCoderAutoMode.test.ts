import { assertEquals, assertStringIncludes } from "jsr:@std/assert";
import { setCoderAutoModeCore } from "./setCoderAutoMode.ts";

Deno.test("setCoderAutoModeCore stores the thread's auto mode", async () => {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const sql = (q: string, params?: unknown[]) => {
    calls.push({ sql: q, params });
    return Promise.resolve({ rows: [] });
  };
  assertEquals(await setCoderAutoModeCore(sql, "s1", { enabled: false }), { autoMode: false });
  assertStringIncludes(calls[0].sql, "auto_mode");
  assertEquals(calls[0].params, ["s1", false]);
  assertEquals(await setCoderAutoModeCore(sql, "s1", { enabled: true }), { autoMode: true });
});
