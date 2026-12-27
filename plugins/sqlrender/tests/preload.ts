// Test-only Deno adapter for running downstream suites outside Trex. Use only
// with a trusted local build. Production dispatch goes through op_sqlrender.
import { createSqlRender } from "../../runtime/ext/trex/js/sqlrender.js";

const path = new URL(
  "../build/debug/extension/sqlrender/sqlrender.trex",
  import.meta.url,
);
const lib = Deno.dlopen(path, {
  trex_sqlrender_call_v1: { parameters: ["buffer"], result: "pointer" },
  trex_sqlrender_free_v1: { parameters: ["pointer"], result: "void" },
});
const sqlrender = createSqlRender((request: string) => {
  const input = new TextEncoder().encode(request + "\0");
  const output = lib.symbols.trex_sqlrender_call_v1(input);
  if (!output) throw new Error("SQLRender extension failed");
  try {
    return new Deno.UnsafePointerView(output).getCString();
  } finally {
    lib.symbols.trex_sqlrender_free_v1(output);
  }
});
Object.defineProperty(globalThis, "Trex", {
  writable: true,
  configurable: true,
  value: { databaseManager: () => ({ sqlrender }) },
});
