// deno test --no-check --allow-all --node-modules-dir=none plugins/devx/functions/tools/bash.test.ts
//
// Bash runs through devx-ext's trex_devx_run_command_timeout. The bridge
// lives behind globalThis.Trex.databaseManager() (functions/duckdb.ts), so
// these tests stub that one seam and assert on the SQL Bash sends and on how
// it renders the bridge's JSON row.
import { assert, assertEquals, assertMatch, assertStringIncludes } from "jsr:@std/assert";
import { BASH_DEFAULT_TIMEOUT_S, BASH_MAX_TIMEOUT_S, bashScript, bashTool, truncateMiddle } from "./bash.ts";
import { resetScratchCache } from "./scratch.ts";

type Row = Record<string, unknown>;

// Every run sets up the workspace's scratch dir, so the workspace is a
// throwaway directory rather than a real path.
const WORKSPACE = Deno.makeTempDirSync({ prefix: "devx-bash-test-" });
globalThis.addEventListener("unload", () => {
  try {
    Deno.removeSync(WORKSPACE, { recursive: true });
  } catch { /* already gone */ }
});

async function runWith(row: Row, args: Record<string, unknown>, workspacePath = WORKSPACE) {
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
    const out = await bashTool.execute(args as any, { workspacePath } as any);
    return { out, sql };
  } finally {
    (globalThis as any).Trex = original;
  }
}

const okRow = (over: Row = {}): Row => ({
  ok: true, exit_code: 0, stdout: "hello\n", stderr: "", output: "hello", timed_out: false, wall_ms: 1234, ...over,
});

function timeoutArg(q: string): number {
  const m = q.match(/trex_devx_run_command_timeout\('[^']*', '[^']*', '(\d+)'\)/);
  assert(m, `expected a trex_devx_run_command_timeout call, got: ${q}`);
  return Number(m![1]);
}

Deno.test("Bash runs through the timeout variant with the 120 s default", async () => {
  const { sql } = await runWith(okRow(), { command: "echo hello" });
  assertEquals(sql.length, 1);
  assertEquals(timeoutArg(sql[0]), BASH_DEFAULT_TIMEOUT_S * 1000);
  assertEquals(BASH_DEFAULT_TIMEOUT_S, 120);
});

Deno.test("Bash honours an explicit timeout in seconds", async () => {
  const { sql } = await runWith(okRow(), { command: "echo hello", timeout: 5 });
  assertEquals(timeoutArg(sql[0]), 5000);
});

Deno.test("Bash clamps the timeout to 600 s and ignores nonsense", async () => {
  assertEquals(BASH_MAX_TIMEOUT_S, 600);
  assertEquals(timeoutArg((await runWith(okRow(), { command: "x", timeout: 100000 })).sql[0]), 600_000);
  assertEquals(timeoutArg((await runWith(okRow(), { command: "x", timeout: -3 })).sql[0]), 120_000);
  assertEquals(timeoutArg((await runWith(okRow(), { command: "x", timeout: "abc" })).sql[0]), 120_000);
});

Deno.test("Bash formats exit code, wall time and output", async () => {
  const { out } = await runWith(okRow(), { command: "echo hello" });
  assertEquals(out, "Exit code: 0\nWall time: 1.2s\nOutput:\nhello");
});

Deno.test("Bash keeps stderr even when stdout is non-empty", async () => {
  const { out } = await runWith(
    okRow({ ok: false, exit_code: 2, stdout: "compiling\n", stderr: "error TS2322: bad\n", output: "compiling\nerror TS2322: bad" }),
    { command: "npx tsc" },
  );
  assertStringIncludes(out, "Exit code: 2");
  assertStringIncludes(out, "compiling");
  assertStringIncludes(out, "error TS2322: bad");
});

Deno.test("Bash reports a timeout with the partial output", async () => {
  const { out } = await runWith(
    okRow({ ok: false, exit_code: -1, stdout: "started\n", output: "started", timed_out: true, wall_ms: 5003 }),
    { command: "sleep 100", timeout: 5 },
  );
  assert(out.startsWith("Command timed out after 5s"), out);
  assertStringIncludes(out, "started");
});

Deno.test("Bash says so when there is no output", async () => {
  const { out } = await runWith(okRow({ stdout: "", output: "" }), { command: "true" });
  assertStringIncludes(out, "Output:\n(no output)");
});

Deno.test("Bash still renders an old-extension row that only has `output`", async () => {
  const { out } = await runWith({ ok: true, exit_code: 0, output: "legacy" }, { command: "echo legacy" });
  assertStringIncludes(out, "Exit code: 0");
  assertStringIncludes(out, "legacy");
});

Deno.test("Bash truncates huge output in the middle, keeping head and tail", async () => {
  const big = "HEAD\n" + "x".repeat(100_000) + "\nTAIL";
  const { out } = await runWith(okRow({ stdout: big, output: big }), { command: "cat big" });
  assert(out.length < 40_000, `output not truncated: ${out.length}`);
  assertMatch(out, /Warning: truncated output \(original length: 100010 chars, total lines: 3\)/);
  assertStringIncludes(out, "HEAD");
  assertStringIncludes(out, "TAIL");
});

Deno.test("truncateMiddle leaves short text alone", () => {
  assertEquals(truncateMiddle("short", 100), "short");
});

Deno.test("Bash runs every command with TMPDIR and friends in the workspace's scratch dir", async () => {
  const script = bashScript('echo "$TMPDIR"', "/w/app");
  const [first, second] = script.split("\n");
  assertStringIncludes(first, "export TMPDIR='/w/app/.devx-tmp'");
  assertStringIncludes(first, "TMP='/w/app/.devx-tmp' TEMP='/w/app/.devx-tmp' PIP_CACHE_DIR='/w/app/.devx-tmp/pip-cache'");
  assertEquals(second, 'echo "$TMPDIR"');
  const out = await new Deno.Command("sh", { args: ["-c", script], stdout: "piped" }).output();
  assertEquals(new TextDecoder().decode(out.stdout).trim(), "/w/app/.devx-tmp");
});

Deno.test("Bash creates the scratch dir before the command runs", async () => {
  const ws = await Deno.makeTempDir({ prefix: "devx-bash-scratch-" });
  resetScratchCache();
  try {
    await runWith(okRow(), { command: "true" }, ws);
    assertEquals((await Deno.stat(`${ws}/.devx-tmp`)).isDirectory, true);
  } finally {
    resetScratchCache();
    await Deno.remove(ws, { recursive: true });
  }
});

Deno.test("Bash's description tells the coder where temporary files go", () => {
  assertStringIncludes(bashTool.description, "TMPDIR, TMP and TEMP point at the workspace's own scratch directory");
  assertStringIncludes(bashTool.description, "not in /tmp");
});
