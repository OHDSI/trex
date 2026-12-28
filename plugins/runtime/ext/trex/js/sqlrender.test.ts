import { assertEquals, assertThrows } from "jsr:@std/assert@1";
import { createSqlRender } from "./sqlrender.js";

Deno.test("SQLRender forwards SQL and translation metadata as data", () => {
  const sql = "SELECT 'x;☃' FROM $$SCHEMA$$.person WHERE person_id = ?";
  const options = {
    schemaPlaceholders: { SCHEMA: "cdm" },
    paramTypes: ["number"],
    paramStyle: "dollar",
  };
  const api = createSqlRender((request: string) => {
    assertEquals(JSON.parse(request), ["translate", [
      sql,
      "hana",
      "duckdb",
      JSON.stringify(options),
    ]]);
    return JSON.stringify({ Ok: "SELECT $1" });
  });
  assertEquals(api.translateFrom(sql, "hana", "duckdb", options), "SELECT $1");
});

Deno.test("SQLRender forwards structured errors and supports subsequent calls", () => {
  const api = createSqlRender((request: string) =>
    JSON.stringify(
      JSON.parse(request)[0] === "translate"
        ? {
          Err: {
            kind: "Unsupported",
            construct: "predicate",
            message: "unsupported",
          },
        }
        : { Ok: '["SELECT 1"]' },
    )
  );
  const err = assertThrows(() =>
    api.translateFrom("sql", "hana", "postgresql")
  );
  assertEquals((err as { kind?: string }).kind, "Unsupported");
  assertEquals((err as { construct?: string }).construct, "predicate");
  assertEquals(api.split("SELECT 1;"), ["SELECT 1"]);
});
