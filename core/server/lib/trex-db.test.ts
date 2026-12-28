import { assertEquals, assertRejects } from "jsr:@std/assert";
import { listAllCatalogs, withTrexDb } from "./trex-db.ts";

function stubTrex(opts: { closeThrows?: boolean } = {}) {
  const events: string[] = [];
  (globalThis as any).Trex = {
    TrexDB: class {
      constructor(name: string) {
        events.push(`open ${name}`);
      }
      execute(sql: string) {
        events.push(sql);
        return sql === "bad" ? Promise.reject(new Error("query failed")) : Promise.resolve([{ n: 1 }]);
      }
      close() {
        events.push("close");
        if (opts.closeThrows) throw new Error("close failed");
      }
    },
  };
  return events;
}

Deno.test("withTrexDb closes the handle after the callback settles", async () => {
  const events = stubTrex();
  const rows = await withTrexDb("memory", async (conn) => {
    await conn.execute("a", []);
    await new Promise((resolve) => setTimeout(resolve, 1));
    return await conn.execute("b", []);
  });
  assertEquals(rows, [{ n: 1 }]);
  assertEquals(events, ["open memory", "a", "b", "close"]);
});

Deno.test("withTrexDb closes the handle when the callback fails", async () => {
  const events = stubTrex();
  await assertRejects(() => withTrexDb("memory", (conn) => conn.execute("bad", [])), Error, "query failed");
  assertEquals(events, ["open memory", "bad", "close"]);
});

Deno.test("a failing close hides neither the result nor the original error", async () => {
  stubTrex({ closeThrows: true });
  assertEquals(await withTrexDb("memory", (conn) => conn.execute("a", [])), [{ n: 1 }]);
  await assertRejects(() => withTrexDb("memory", (conn) => conn.execute("bad", [])), Error, "query failed");
});

Deno.test("listAllCatalogs limits the databricks lookups in the session of the listing", async () => {
  const events = stubTrex();
  await listAllCatalogs("list");
  assertEquals(events.slice(2), [
    "SET dbx_statement_timeout_ms = 30000",
    "SET dbx_http_timeout_ms = 15000",
    "SET dbx_http_retries = 1",
    "list",
    "close",
  ]);
});

// Besides the helper, these close their handle in a `finally` of their own.
const OPENS_DIRECTLY = ["d2e-compat/dbm-sync.ts", "d2e-compat/routes.ts", "lib/trex-db.ts"];

async function* sources(dir: URL, prefix = ""): AsyncGenerator<string> {
  for await (const entry of Deno.readDir(dir)) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const path = prefix + entry.name;
    if (entry.isDirectory) yield* sources(new URL(`${entry.name}/`, dir), `${path}/`);
    else if (/\.ts$/.test(entry.name) && !entry.name.endsWith(".test.ts")) yield path;
  }
}

Deno.test("core/server opens engine handles only through withTrexDb", async () => {
  const root = new URL("../", import.meta.url);
  const found: string[] = [];
  for await (const path of sources(root)) {
    const text = await Deno.readTextFile(new URL(path, root));
    if (/\bnew\b[^;\n]*\bTrexDB\s*\(/.test(text)) found.push(path);
  }
  assertEquals(found.sort(), OPENS_DIRECTLY);
});
