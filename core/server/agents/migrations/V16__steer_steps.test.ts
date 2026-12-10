import { assert } from "jsr:@std/assert";

const sqlText = await Deno.readTextFile(new URL("./V16__steer_steps.sql", import.meta.url));
const v8 = await Deno.readTextFile(new URL("./V8__context.sql", import.meta.url));

const kinds = (sql: string): string[] => {
  const m = sql.match(/CHECK \(kind IN \(([^)]*)\)\)/);
  assert(m, "no kind CHECK found");
  return [...m[1].matchAll(/'([^']+)'/g)].map((k) => k[1]);
};

// Re-adding the constraint must not drop a kind an earlier migration allowed —
// every existing row has to stay valid.
Deno.test("V16 allows 'user-message' and keeps every step kind V8 allowed", () => {
  const now = kinds(sqlText);
  assert(now.includes("user-message"));
  for (const k of kinds(v8)) assert(now.includes(k), `V16 dropped step kind '${k}'`);
});
