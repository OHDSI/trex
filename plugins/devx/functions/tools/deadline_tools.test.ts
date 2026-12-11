// deno test --no-check --allow-all --node-modules-dir=none plugins/devx/functions/tools/deadline_tools.test.ts
//
// TypeCheck and AddDependency run under a fixed 300 s deadline through
// trex_devx_run_command_timeout. Stubs the globalThis.Trex seam duckdb() reads.
import { assert, assertEquals, assertRejects, assertStringIncludes } from "jsr:@std/assert";
import { runTypeChecksTool, TYPECHECK_TIMEOUT_MS } from "./run_type_checks.ts";
import { ADD_DEPENDENCY_TIMEOUT_MS, addDependencyTool } from "./add_dependency.ts";

async function withRow<T>(row: Record<string, unknown>, fn: () => Promise<T>) {
  const sql: string[] = [];
  const original = (globalThis as any).Trex;
  (globalThis as any).Trex = {
    databaseManager: () => ({
      getConnection: () => ({
        connection: {
          execute: async (q: string) => {
            sql.push(q);
            return [{ column0: JSON.stringify(row) }];
          },
          close: () => {},
        },
      }),
    }),
  };
  try {
    return { result: await fn(), sql };
  } finally {
    (globalThis as any).Trex = original;
  }
}

const ctx = { workspacePath: "/tmp/ws" } as any;

Deno.test("TypeCheck runs tsc with a 300 s deadline", async () => {
  assertEquals(TYPECHECK_TIMEOUT_MS, 300_000);
  const { result, sql } = await withRow(
    { ok: true, exit_code: 0, stdout: "", stderr: "", output: "", timed_out: false },
    () => runTypeChecksTool.execute({} as any, ctx),
  );
  assertEquals(result, "No type errors found.");
  assertStringIncludes(sql[0], "trex_devx_run_command_timeout('/tmp/ws', 'npx tsc --noEmit --pretty false', '300000')");
});

Deno.test("TypeCheck returns stdout and stderr on failure", async () => {
  const { result } = await withRow(
    { ok: false, exit_code: 2, stdout: "src/a.ts(1,1): error TS1\n", stderr: "npm warn x\n", output: "src/a.ts(1,1): error TS1\nnpm warn x", timed_out: false },
    () => runTypeChecksTool.execute({} as any, ctx),
  );
  assertStringIncludes(result, "error TS1");
  assertStringIncludes(result, "npm warn x");
});

Deno.test("TypeCheck reports a timeout", async () => {
  const { result } = await withRow(
    { ok: false, exit_code: -1, stdout: "", stderr: "", output: "", timed_out: true },
    () => runTypeChecksTool.execute({} as any, ctx),
  );
  assert(result.startsWith("Type check timed out after 300s"), result);
});

Deno.test("AddDependency runs npm install with a 300 s deadline", async () => {
  assertEquals(ADD_DEPENDENCY_TIMEOUT_MS, 300_000);
  const { result, sql } = await withRow(
    { ok: true, exit_code: 0, stdout: "added 2 packages\n", stderr: "", output: "added 2 packages", timed_out: false },
    () => addDependencyTool.execute({ packages: ["zod", "@scope/pkg@1.2.3"], dev: true }, ctx),
  );
  assertStringIncludes(sql[0], "trex_devx_run_command_timeout('/tmp/ws', 'npm install --save-dev zod @scope/pkg@1.2.3', '300000')");
  assertStringIncludes(result, "Installed: zod, @scope/pkg@1.2.3");
  assertStringIncludes(result, "added 2 packages");
});

Deno.test("AddDependency throws on a timeout", async () => {
  const original = (globalThis as any).Trex;
  (globalThis as any).Trex = {
    databaseManager: () => ({
      getConnection: () => ({
        connection: {
          execute: async () => [{ column0: JSON.stringify({ ok: false, exit_code: -1, output: "", timed_out: true }) }],
          close: () => {},
        },
      }),
    }),
  };
  try {
    await assertRejects(() => addDependencyTool.execute({ packages: ["zod"] }, ctx), Error, "timed out after 300s");
  } finally {
    (globalThis as any).Trex = original;
  }
});

Deno.test("AddDependency surfaces stderr on failure", async () => {
  const original = (globalThis as any).Trex;
  (globalThis as any).Trex = {
    databaseManager: () => ({
      getConnection: () => ({
        connection: {
          execute: async () => [{ column0: JSON.stringify({ ok: false, exit_code: 1, stdout: "", stderr: "npm ERR! 404 nope", output: "npm ERR! 404 nope", timed_out: false }) }],
          close: () => {},
        },
      }),
    }),
  };
  try {
    await assertRejects(() => addDependencyTool.execute({ packages: ["nope"] }, ctx), Error, "npm ERR! 404 nope");
  } finally {
    (globalThis as any).Trex = original;
  }
});
