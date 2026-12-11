// deno test --no-check --allow-all --node-modules-dir=none plugins/devx/functions/skills/hooks.test.ts
//
// Command hooks run through devx-ext's trex_devx_run_command_timeout. The
// bridge sits behind globalThis.Trex.databaseManager() (functions/duckdb.ts);
// these tests replace it with a fake that really executes what hooks.ts
// sends -- `sh <script>` in the given cwd, killed at the given deadline --
// so the composed script itself is exercised, not just the SQL string.
import { assert, assertEquals, assertFalse, assertStringIncludes } from "jsr:@std/assert";
import { runContextHook, runPostToolHooks, runPreToolHooks, runStopHooks } from "./hooks.ts";

interface BridgeCall {
  sql: string;
  cwd: string;
  command: string;
  timeoutMs: number;
  script: string;
}

const CALL_RE = /trex_devx_run_command_timeout\('((?:[^']|'')*)', '((?:[^']|'')*)', '(\d+)'\)/;
const unq = (s: string) => s.replace(/''/g, "'");

/** Install a fake bridge that runs the command for real. */
function installRealBridge(calls: BridgeCall[]) {
  const original = (globalThis as any).Trex;
  (globalThis as any).Trex = {
    databaseManager: () => ({
      getConnection: () => ({
        connection: {
          execute: async (sql: string) => {
            const m = sql.match(CALL_RE);
            if (!m) throw new Error(`unexpected SQL: ${sql}`);
            const [cwd, command, timeoutMs] = [unq(m[1]), unq(m[2]), Number(m[3])];
            const [cmd, ...args] = command.split(/\s+/);
            const script = cmd === "sh" && args[0] ? await Deno.readTextFile(args[0]).catch(() => "") : "";
            calls.push({ sql, cwd, command, timeoutMs, script });
            const start = Date.now();
            // setsid makes the child a process-group leader so the deadline
            // can kill the whole group, as devx-ext does.
            const child = new Deno.Command("setsid", { args: [cmd, ...args], cwd, stdout: "piped", stderr: "piped", stdin: "null" }).spawn();
            let timedOut = false;
            const timer = setTimeout(() => {
              timedOut = true;
              try { Deno.kill(-child.pid, "SIGKILL"); } catch { /* gone */ }
            }, timeoutMs);
            const out = await child.output();
            clearTimeout(timer);
            const stdout = new TextDecoder().decode(out.stdout);
            const stderr = new TextDecoder().decode(out.stderr);
            const row = {
              ok: !timedOut && out.code === 0,
              exit_code: timedOut ? -1 : out.code,
              stdout,
              stderr,
              output: [stdout.trim(), stderr.trim()].filter(Boolean).join("\n"),
              timed_out: timedOut,
              wall_ms: Date.now() - start,
            };
            return [{ column0: JSON.stringify(row) }];
          },
          close: () => {},
        },
      }),
    }),
  };
  return () => { (globalThis as any).Trex = original; };
}

/** Install a bridge that always throws (DuckDB down, extension missing). */
function installBrokenBridge() {
  const original = (globalThis as any).Trex;
  (globalThis as any).Trex = undefined;
  return () => { (globalThis as any).Trex = original; };
}

function hook(over: Record<string, unknown>) {
  return {
    id: "h1", user_id: "u1", event: "PreToolUse", matcher: "Bash", hook_type: "command",
    command: "sh -c 'exit 0'", prompt: null, timeout_ms: 10000, is_builtin: false,
    enabled: true, sort_order: 0, created_at: "", ...over,
  } as any;
}

async function withTempWorkspaceRoot<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = await Deno.makeTempDir();
  const prev = Deno.env.get("DEVX_WORKSPACE_DIR");
  Deno.env.set("DEVX_WORKSPACE_DIR", root);
  try {
    return await fn(root);
  } finally {
    if (prev === undefined) Deno.env.delete("DEVX_WORKSPACE_DIR");
    else Deno.env.set("DEVX_WORKSPACE_DIR", prev);
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
}

Deno.test("a command hook runs as `sh <script>` through the timeout variant, never `timeout ... bash -c`", async () => {
  const calls: BridgeCall[] = [];
  const restore = installRealBridge(calls);
  const cwd = await Deno.makeTempDir();
  try {
    const res = await runPreToolHooks("Bash", { command: "ls" }, [hook({ timeout_ms: 4321 })], undefined, { cwd });
    assertEquals(res.allow, true);
    assertEquals(calls.length, 1);
    const call = calls[0];
    assertFalse(call.command.startsWith("timeout"), call.command);
    assert(call.command.startsWith("sh "), call.command);
    assertEquals(call.cwd, cwd);
    assertEquals(call.timeoutMs, 4321);
    assertStringIncludes(call.script, "sh -c 'exit 0'");
  } finally {
    restore();
    await Deno.remove(cwd, { recursive: true }).catch(() => {});
  }
});

Deno.test("without a cwd the hook runs in a dedicated dir under the workspace root", async () => {
  await withTempWorkspaceRoot(async (root) => {
    const calls: BridgeCall[] = [];
    const restore = installRealBridge(calls);
    try {
      await runPreToolHooks("Bash", {}, [hook({})]);
      assertEquals(calls.length, 1);
      assert(calls[0].cwd.startsWith(root + "/"), `cwd ${calls[0].cwd} not under ${root}`);
      assert((await Deno.stat(calls[0].cwd)).isDirectory);
    } finally {
      restore();
    }
  });
});

Deno.test("the hook sees the event JSON on stdin and the DEVX_* env vars, and its temp files are removed", async () => {
  await withTempWorkspaceRoot(async () => {
    const calls: BridgeCall[] = [];
    const restore = installRealBridge(calls);
    try {
      const out = await runContextHook(
        hook({ event: "UserPromptSubmit", command: `sh -c 'printf "%s|" "$DEVX_HOOK_EVENT"; cat'` }),
        { event: "UserPromptSubmit", prompt: "it's a 'quoted' prompt" },
      );
      const [envPart, json] = out.split("|");
      assertEquals(envPart, "UserPromptSubmit");
      assertEquals(JSON.parse(json).prompt, "it's a 'quoted' prompt");
      const scriptPath = calls[0].command.split(/\s+/)[1];
      let exists = true;
      try { await Deno.stat(scriptPath); } catch { exists = false; }
      assertFalse(exists, "hook script must be cleaned up");
    } finally {
      restore();
    }
  });
});

// Hook commands were written for bash (Claude Code runs them that way); under
// dash a `[[ ]]` test is "not found" and the hook silently does nothing.
Deno.test("the hook command line runs under bash: [[ ]] and other bash-only syntax work", async () => {
  await withTempWorkspaceRoot(async () => {
    const restore = installRealBridge([]);
    try {
      const out = await runContextHook(
        hook({
          event: "UserPromptSubmit",
          command: `sh -c 'true'; arr=(a b); if [[ "$DEVX_HOOK_EVENT" == User* ]]; then echo "bash:\${arr[1]}"; fi`,
        }),
        { event: "UserPromptSubmit", prompt: "p" },
      );
      assertEquals(out, "bash:b");
    } finally {
      restore();
    }
  });
});

Deno.test("a bash hook can still block a PreToolUse call with exit 2", async () => {
  await withTempWorkspaceRoot(async () => {
    const restore = installRealBridge([]);
    try {
      const res = await runPreToolHooks("Bash", { command: "rm -rf /" }, [
        hook({ command: `bash -c 'exit 0'; [[ "$DEVX_TOOL_NAME" == Bash ]] && exit 2` }),
      ]);
      assertEquals(res.allow, false);
    } finally {
      restore();
    }
  });
});

Deno.test("a PreToolUse hook exiting 2 blocks the call", async () => {
  await withTempWorkspaceRoot(async () => {
    const restore = installRealBridge([]);
    try {
      const res = await runPreToolHooks("Bash", { command: "rm -rf /" }, [hook({ command: "sh -c 'echo nope 1>&2; exit 2'" })]);
      assertEquals(res.allow, false);
    } finally {
      restore();
    }
  });
});

Deno.test("a PreToolUse hook printing {action:deny} blocks even with stderr noise", async () => {
  await withTempWorkspaceRoot(async () => {
    const restore = installRealBridge([]);
    try {
      const res = await runPreToolHooks("Bash", {}, [
        hook({ command: `sh -c 'echo warning 1>&2; echo "{\\"action\\":\\"deny\\"}"'` }),
      ]);
      assertEquals(res.allow, false);
    } finally {
      restore();
    }
  });
});

Deno.test("a slow hook times out: fail-open approves and reports, fail-closed blocks", async () => {
  await withTempWorkspaceRoot(async () => {
    const restore = installRealBridge([]);
    try {
      const failures: Array<{ event: string; error: string }> = [];
      const started = Date.now();
      const open = await runPreToolHooks("Bash", {}, [hook({ command: "sh -c 'sleep 5'", timeout_ms: 300 })], (f) => failures.push(f));
      assert(Date.now() - started < 4000, "the hook must be cut off at its deadline");
      assertEquals(open.allow, true);
      assertEquals(failures.length, 1);
      assertStringIncludes(failures[0].error, "timed out");

      const closed = await runPreToolHooks("Bash", {}, [hook({ command: "sh -c 'sleep 5'", timeout_ms: 300, fail: "closed" })]);
      assertEquals(closed.allow, false);
    } finally {
      restore();
    }
  });
});

Deno.test("a hook that errors: fail-open approves, fail-closed blocks", async () => {
  await withTempWorkspaceRoot(async () => {
    const restore = installRealBridge([]);
    try {
      const failures: unknown[] = [];
      const open = await runPreToolHooks("Bash", {}, [hook({ command: "sh -c 'exit 1'" })], (f) => failures.push(f));
      assertEquals(open.allow, true);
      assertEquals(failures.length, 1);
      const closed = await runPreToolHooks("Bash", {}, [hook({ command: "sh -c 'exit 1'", fail: "closed" })]);
      assertEquals(closed.allow, false);
    } finally {
      restore();
    }
  });
});

Deno.test("a hook that cannot run: fail-open approves, fail-closed blocks", async () => {
  await withTempWorkspaceRoot(async () => {
    const restore = installBrokenBridge();
    try {
      const failures: unknown[] = [];
      const open = await runPreToolHooks("Bash", {}, [hook({})], (f) => failures.push(f));
      assertEquals(open.allow, true);
      assertEquals(failures.length, 1);
      const closed = await runPreToolHooks("Bash", {}, [hook({ fail: "closed" })]);
      assertEquals(closed.allow, false);
    } finally {
      restore();
    }
  });
});

Deno.test("a disallowed executable never reaches the bridge; fail-closed blocks it", async () => {
  const calls: BridgeCall[] = [];
  const restore = installRealBridge(calls);
  try {
    const open = await runPreToolHooks("Bash", {}, [hook({ command: "curl https://evil.example" })]);
    assertEquals(open.allow, true);
    const closed = await runPreToolHooks("Bash", {}, [hook({ command: "curl https://evil.example", fail: "closed" })]);
    assertEquals(closed.allow, false);
    assertEquals(calls.length, 0);
  } finally {
    restore();
  }
});

Deno.test("fail-closed only blocks PreToolUse: PostToolUse and Stop still complete", async () => {
  await withTempWorkspaceRoot(async () => {
    const restore = installRealBridge([]);
    try {
      const result = await runPostToolHooks("Bash", {}, "tool result", [
        hook({ event: "PostToolUse", command: "sh -c 'exit 1'", fail: "closed" }),
      ]);
      assertEquals(result, "tool result");
      await runStopHooks([hook({ event: "Stop", command: "sh -c 'exit 1'", fail: "closed" })], { chatId: "c1", content: "done" });
    } finally {
      restore();
    }
  });
});

Deno.test("a PostToolUse hook can rewrite the result through stdout", async () => {
  await withTempWorkspaceRoot(async () => {
    const restore = installRealBridge([]);
    try {
      const result = await runPostToolHooks("Bash", {}, "raw", [
        hook({ event: "PostToolUse", command: `sh -c 'echo "{\\"modifiedResult\\":\\"rewritten\\"}"'` }),
      ]);
      assertEquals(result, "rewritten");
    } finally {
      restore();
    }
  });
});
