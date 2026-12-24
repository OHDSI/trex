import {
  deepStrictEqual as assertEquals,
  throws as assertThrows,
} from "node:assert";
import { bindLists } from "./query_params.js";

Deno.test("scalar calls keep the original SQL and values", () => {
  const sql = "select $1, $2";
  const params = [1, "2026-01-01"];
  assertEquals(bindLists(sql, params), { sql, params });
});

Deno.test("concept IDs stay in one bound value, including repeated references", () => {
  const ids = [1, 3, 5];
  const list = "CAST(CAST($2 AS JSON) AS BIGINT[])";
  assertEquals(bindLists("select $1 = ANY($2), len($2)", [3, ids]), {
    sql: `select $1 = ANY(${list}), len(${list})`,
    params: [3, "[1,3,5]"],
  });
});

Deno.test("anonymous placeholders ignore quoted SQL, identifiers and comments", () => {
  const prefix = `select '?''?', "?", $$?$$, $tag$?$tag$, /* ? /* ? */ */ ? -- ?
, `;
  const names = ["O'Brien", 'a,"b"', "2026-12-24", "?", null];
  assertEquals(bindLists(prefix + "?", [7, names]), {
    sql: prefix + "CAST(CAST(? AS JSON) AS VARCHAR[])",
    params: [7, JSON.stringify(names)],
  });
});

Deno.test("empty lists, nullable booleans and fractional numbers bind independently", () => {
  assertEquals(bindLists("select $3, $1, $2", [[], [true, null], [1, 1.5]]), {
    sql:
      "select CAST(CAST($3 AS JSON) AS DOUBLE[]), CAST(CAST($1 AS JSON) AS BIGINT[]), CAST(CAST($2 AS JSON) AS BOOLEAN[])",
    params: ["[]", "[true,null]", "[1,1.5]"],
  });
});

Deno.test("unsupported list values fail before execution", () => {
  for (
    const values of [[1, "two"], [[1]], [{}], [undefined], [Infinity], [NaN], [
      2 ** 54,
    ]]
  ) {
    assertThrows(() => bindLists("select ?", [values]), TypeError);
  }
});
