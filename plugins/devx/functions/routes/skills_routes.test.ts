// deno test --no-check --allow-all plugins/devx/functions/routes/skills_routes.test.ts
import { assertEquals, assertStringIncludes } from "jsr:@std/assert";
import { handleSkillsRoutes } from "./skills_routes.ts";

const CORS = { "content-type": "application/json" };
const USER = "00000000-0000-0000-0000-000000000001";

function patch(body: unknown): Request {
  return new Request("http://x/skills/hooks/h1", { method: "PATCH", body: JSON.stringify(body) });
}

function makeSql() {
  const calls: { query: string; params: unknown[] }[] = [];
  const sql = (query: string, params: unknown[] = []) => {
    calls.push({ query, params });
    return Promise.resolve({ rows: [{ id: "h1", fail: params[0] }] });
  };
  return { sql, calls };
}

// devx.hooks.fail is NOT NULL: a null must be refused up front, not reach
// the UPDATE and come back as a 500.
Deno.test("PATCH hook with fail: null is a 400 and never reaches the database", async () => {
  const { sql, calls } = makeSql();
  const res = await handleSkillsRoutes("/hooks/h1", "PATCH", patch({ fail: null }), USER, sql, CORS);
  assertEquals(res.status, 400);
  assertStringIncludes((await res.json()).error, "fail");
  assertEquals(calls.length, 0);
});

Deno.test("PATCH hook with an invalid fail value is a 400", async () => {
  const { sql, calls } = makeSql();
  const res = await handleSkillsRoutes("/hooks/h1", "PATCH", patch({ fail: "maybe" }), USER, sql, CORS);
  assertEquals(res.status, 400);
  assertEquals(calls.length, 0);
});

Deno.test("PATCH hook with fail: closed updates, scoped to the user", async () => {
  const { sql, calls } = makeSql();
  const res = await handleSkillsRoutes("/hooks/h1", "PATCH", patch({ fail: "closed" }), USER, sql, CORS);
  assertEquals(res.status, 200);
  assertEquals(calls.length, 1);
  assertStringIncludes(calls[0].query, "fail = $1");
  assertEquals(calls[0].params, ["closed", "h1", USER]);
});

Deno.test("PATCH hook without fail leaves it alone", async () => {
  const { sql, calls } = makeSql();
  const res = await handleSkillsRoutes("/hooks/h1", "PATCH", patch({ enabled: false }), USER, sql, CORS);
  assertEquals(res.status, 200);
  assertEquals(calls[0].query.includes("fail"), false);
});
