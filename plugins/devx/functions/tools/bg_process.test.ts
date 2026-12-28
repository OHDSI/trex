// deno test --no-check --allow-all --node-modules-dir=none plugins/devx/functions/tools/bg_process.test.ts
//
// The background-process tools against a fake process manager (the real one
// is devx-ext's trex_devx_process_* functions, covered by cargo tests in
// plugins/devx-ext/src/process_manager_bg_tests.rs). A fake clock drives the
// waits, so nothing here sleeps for real.
import { assert, assertEquals, assertMatch, assertStringIncludes } from "jsr:@std/assert";
import {
  BG_IDLE_TIMEOUT_MS,
  BG_MAX_LIFETIME_MS,
  BG_MAX_OUTPUT_CHARS,
  BG_MAX_PER_SESSION,
  BG_MAX_TOTAL,
  BG_PREFIX,
  duckdbBackend,
  type BgDeps,
  makeBgTools,
  type OutputChunk,
  type ProcessBackend,
  type ProcInfo,
  scopePrefix,
  watchTurnAbort,
} from "./bg_process.ts";

const WORKSPACE = Deno.makeTempDirSync({ prefix: "devx-bg-test-" });
globalThis.addEventListener("unload", () => {
  try {
    Deno.removeSync(WORKSPACE, { recursive: true });
  } catch { /* already gone */ }
});

interface FakeProc {
  config: Record<string, unknown>;
  script: string;
  /** [time ms, text, nl] — becomes readable once the clock passes it. */
  events: Array<[number, string, boolean?]>;
  exitAt?: number;
  exitCode?: number;
  /** Pipes stay open after exit (a setsid'd grandchild holding them). */
  pipesHeld?: boolean;
  cursor: number;
  inputs: string[];
  onInput?: (text: string, p: FakeProc) => void;
}

class FakeBackend implements ProcessBackend {
  procs = new Map<string, FakeProc>();
  stopped: string[] = [];
  stoppedPrefixes: string[] = [];
  nextProgram: Partial<FakeProc> = {};
  startError?: string;
  constructor(private clock: { t: number }) {}

  start(rid: string, config: Record<string, unknown>): Promise<void> {
    if (this.startError) return Promise.reject(new Error(this.startError));
    const command = String(config.command);
    const scriptPath = command.replace(/^sh /, "");
    const script = Deno.readTextFileSync(scriptPath);
    const base = this.clock.t;
    const prog = this.nextProgram;
    this.nextProgram = {};
    this.procs.set(rid, {
      config,
      script,
      events: (prog.events ?? []).map(([at, text, nl]) => [base + at, text, nl]),
      exitAt: prog.exitAt === undefined ? undefined : base + prog.exitAt,
      exitCode: prog.exitCode,
      pipesHeld: prog.pipesHeld,
      cursor: 0,
      inputs: [],
      onInput: prog.onInput,
    });
    return Promise.resolve();
  }

  output(rid: string): Promise<OutputChunk> {
    const p = this.procs.get(rid);
    if (!p) return Promise.resolve({ exists: false, lines: [], dropped: 0, running: false, exitCode: null, outputDone: true });
    const exited = p.exitAt !== undefined && this.clock.t >= p.exitAt;
    const ready = p.events.filter(([at]) => at <= this.clock.t);
    const lines = ready.slice(p.cursor).map(([, text, nl]) => ({ text, nl: nl ?? true }));
    p.cursor = ready.length;
    return Promise.resolve({
      exists: true,
      lines,
      dropped: 0,
      running: !exited,
      exitCode: exited ? (p.exitCode ?? 0) : null,
      outputDone: exited && !p.pipesHeld,
    });
  }

  input(rid: string, text: string): Promise<void> {
    const p = this.procs.get(rid);
    if (!p) return Promise.reject(new Error(`Process not found: ${rid}`));
    p.inputs.push(text);
    p.onInput?.(text, p);
    return Promise.resolve();
  }

  stop(rid: string): Promise<void> {
    this.stopped.push(rid);
    this.procs.delete(rid);
    return Promise.resolve();
  }

  list(prefix: string): Promise<ProcInfo[]> {
    return Promise.resolve(
      [...this.procs.entries()].filter(([id]) => id.startsWith(prefix)).map(([id, p]) => {
        const exited = p.exitAt !== undefined && this.clock.t >= p.exitAt;
        return { id, label: String(p.config.label ?? ""), running: !exited, exitCode: exited ? (p.exitCode ?? 0) : null, startedMs: 0 };
      }),
    );
  }

  stopPrefix(prefix: string): Promise<number> {
    this.stoppedPrefixes.push(prefix);
    let n = 0;
    for (const id of [...this.procs.keys()]) {
      if (id.startsWith(prefix)) {
        this.procs.delete(id);
        n++;
      }
    }
    return Promise.resolve(n);
  }
}

function setup() {
  const clock = { t: 1_000_000 };
  const backend = new FakeBackend(clock);
  const deps: BgDeps = {
    backend: () => backend,
    now: () => clock.t,
    sleep: (ms: number, signal?: AbortSignal) => {
      if (signal?.aborted) return Promise.resolve();
      clock.t += ms;
      return Promise.resolve();
    },
  };
  const tools = makeBgTools(deps);
  return { clock, backend, deps, ...tools };
}

const ctxFor = (sessionId: string, extra: Record<string, unknown> = {}) =>
  ({ sessionId, chatId: "", userId: "u1", workspacePath: WORKSPACE, ...extra }) as any;

function idOf(out: string): string {
  const m = out.match(/\b(bg-[0-9a-f]+)\b/);
  assert(m, `no process id in: ${out}`);
  return m![1];
}

Deno.test("BashStart: a command that finishes within the wait returns its output and exit code", async () => {
  const { backend, bashStart } = setup();
  backend.nextProgram = { events: [[100, "building"], [2000, "done"]], exitAt: 2500, exitCode: 3 };
  const out = await bashStart.execute({ command: "npm run build" }, ctxFor("s1"));
  assertStringIncludes(out, "exited with code 3");
  assertStringIncludes(out, "building\ndone");
  // Finished and fully read: removed from the process manager, so it neither
  // lingers nor counts against the limit.
  assertEquals(backend.procs.size, 0);
  assertEquals(backend.stopped.length, 1);
});

Deno.test("BashStart: a process still running after the wait comes back with an id", async () => {
  const { clock, backend, bashStart } = setup();
  backend.nextProgram = { events: [[500, "listening on http://localhost:5173"]] };
  const t0 = clock.t;
  const out = await bashStart.execute({ command: "npm run dev", wait_seconds: 3 }, ctxFor("s1"));
  const id = idOf(out);
  assertMatch(id, /^bg-[0-9a-f]{8}$/);
  assertStringIncludes(out, "still running");
  assertStringIncludes(out, "listening on http://localhost:5173");
  assertStringIncludes(out, "BashOutput");
  assert(clock.t - t0 >= 3000 && clock.t - t0 < 4000, `waited ${clock.t - t0}ms`);
  assertEquals(backend.procs.size, 1);
});

Deno.test("BashStart: default wait is 10 s and an over-long wait is clamped", async () => {
  const { clock, backend, bashStart } = setup();
  backend.nextProgram = {};
  let t0 = clock.t;
  await bashStart.execute({ command: "sleep 100" }, ctxFor("s1"));
  assert(clock.t - t0 >= 10_000 && clock.t - t0 < 11_000, `default wait ${clock.t - t0}`);
  t0 = clock.t;
  await bashStart.execute({ command: "sleep 100", wait_seconds: 10_000 }, ctxFor("s1"));
  assert(clock.t - t0 <= 61_000, `clamped wait ${clock.t - t0}`);
});

Deno.test("BashStart: runs like Bash — workspace cwd, scratch env, own group, scoped id, limits and reaping", async () => {
  const { backend, bashStart } = setup();
  const out = await bashStart.execute({ command: "npm run dev -- --port 4000", wait_seconds: 0 }, ctxFor("sess-A"));
  const id = idOf(out);
  const [[rid, p]] = [...backend.procs.entries()];
  assertEquals(rid, `${BG_PREFIX}s-sess-A:${id}`);
  assertEquals(p.config.path, WORKSPACE);
  assertMatch(String(p.config.command), /^sh \/tmp\/\.devx-bg-[0-9a-f]+\.sh$/);
  assertEquals(p.config.port, undefined, "a background shell gets no PORT, exactly like Bash");
  assertEquals(p.config.process_group, true);
  assertEquals(p.config.partial_lines, true);
  assertEquals(p.config.raw_stdin, true);
  assertEquals(p.config.idle_timeout_ms, BG_IDLE_TIMEOUT_MS);
  assertEquals(p.config.max_lifetime_ms, BG_MAX_LIFETIME_MS);
  assertEquals(p.config.limits, [
    { prefix: BG_PREFIX, max: BG_MAX_TOTAL, shared: true },
    { prefix: `${BG_PREFIX}s-sess-A:`, max: BG_MAX_PER_SESSION },
  ]);
  assertEquals(p.config.label, "npm run dev -- --port 4000");
  // The script deletes itself, then sets up the scratch env on the same line
  // (Bash's one-line offset), then runs the command.
  const lines = p.script.split("\n");
  assertMatch(lines[0], /^rm -f -- "\$0"; export TMPDIR=/);
  assertEquals(lines[1], "npm run dev -- --port 4000");
  assert(Deno.statSync(`${WORKSPACE}/.devx-tmp`).isDirectory, "scratch dir created like Bash");
});

Deno.test("BashStart: a failed start removes its script and reports the error", async () => {
  const { backend, bashStart } = setup();
  backend.startError = "sh spawn failed: boom";
  const before = [...Deno.readDirSync("/tmp")].filter((e) => e.name.startsWith(".devx-bg-")).length;
  const out = await bashStart.execute({ command: "x" }, ctxFor("s1"));
  assertStringIncludes(out, "boom");
  const after = [...Deno.readDirSync("/tmp")].filter((e) => e.name.startsWith(".devx-bg-")).length;
  assert(after <= before, "script left behind");
});

Deno.test("BashStart: at the limit, the error names what is running and how to free a slot", async () => {
  const { backend, bashStart } = setup();
  backend.nextProgram = {};
  const first = idOf(await bashStart.execute({ command: "npm run dev", wait_seconds: 0 }, ctxFor("s1")));
  backend.startError = "process limit reached: 8 of 8 running for this scope";
  const out = await bashStart.execute({ command: "npm test", wait_seconds: 0 }, ctxFor("s1"));
  assertStringIncludes(out, "limit");
  assertStringIncludes(out, first);
  assertStringIncludes(out, "npm run dev");
  assertStringIncludes(out, "BashKill");
});

Deno.test("scoping: another session can neither read, write to, list nor kill a process", async () => {
  const { clock, backend, bashStart, bashOutput, bashInput, bashKill } = setup();
  backend.nextProgram = { events: [[10, "secret output"]] };
  const id = idOf(await bashStart.execute({ command: "npm run dev", wait_seconds: 0 }, ctxFor("A")));

  const read = await bashOutput.execute({ id, wait_seconds: 0 }, ctxFor("B"));
  assertMatch(read, /No background process/);
  assert(!read.includes("secret output"));
  const wrote = await bashInput.execute({ id, text: "rm -rf /" }, ctxFor("B"));
  assertMatch(wrote, /No background process/);
  const killed = await bashKill.execute({ id }, ctxFor("B"));
  assertMatch(killed, /No background process/);
  const listed = await bashOutput.execute({}, ctxFor("B"));
  assert(!listed.includes(id), listed);
  const all = await bashKill.execute({ id: "all" }, ctxFor("B"));
  assertStringIncludes(all, "0");

  assertEquals(backend.procs.size, 1, "A's process must survive B's attempts");
  assertEquals(backend.procs.values().next().value!.inputs, []);
  // A itself still can.
  clock.t += 100;
  assertStringIncludes(await bashOutput.execute({ id, wait_seconds: 0 }, ctxFor("A")), "secret output");
});

Deno.test("scoping: an id cannot smuggle another scope's prefix", async () => {
  const { backend, bashStart, bashOutput, bashKill } = setup();
  backend.nextProgram = {};
  const id = idOf(await bashStart.execute({ command: "x", wait_seconds: 0 }, ctxFor("A")));
  for (const bad of [`../${id}`, `s-A:${id}`, `${BG_PREFIX}s-A:${id}`, "", "bg-zz", `${id}:x`]) {
    assertMatch(await bashOutput.execute({ id: bad, wait_seconds: 0 }, ctxFor("B")), /No background process|Invalid process id/);
    assertMatch(await bashKill.execute({ id: bad }, ctxFor("B")), /No background process|Invalid process id/);
  }
  assertEquals(backend.procs.size, 1);
});

Deno.test("scoping: the session id wins, a chat id is the legacy fallback, nothing at all is refused", async () => {
  assertEquals(scopePrefix({ sessionId: "abc", chatId: "c1" } as any), `${BG_PREFIX}s-abc:`);
  assertEquals(scopePrefix({ chatId: "c1" } as any), `${BG_PREFIX}c-c1:`);
  // Separator characters cannot widen the prefix onto another scope.
  assertEquals(scopePrefix({ sessionId: "a:b" } as any), `${BG_PREFIX}s-a_b:`);
  assertEquals(scopePrefix({ chatId: "" } as any), null);
  const { bashStart } = setup();
  assertMatch(await bashStart.execute({ command: "x" }, ctxFor("", { chatId: "" })), /need a session/);
});

Deno.test("BashOutput: returns only new output, and the exit code once done", async () => {
  const { clock, backend, bashStart, bashOutput } = setup();
  backend.nextProgram = { events: [[100, "one"], [5_000, "two"], [9_000, "three"]], exitAt: 9_500, exitCode: 0 };
  const id = idOf(await bashStart.execute({ command: "npm test", wait_seconds: 1 }, ctxFor("s1")));
  clock.t += 4_500;
  const second = await bashOutput.execute({ id, wait_seconds: 1 }, ctxFor("s1"));
  assertStringIncludes(second, "two");
  assert(!second.includes("one"), second);
  assertStringIncludes(second, "still running");
  const third = await bashOutput.execute({ id, wait_seconds: 30 }, ctxFor("s1"));
  assertStringIncludes(third, "three");
  assertStringIncludes(third, "exited with code 0");
  assertEquals(backend.procs.size, 0, "a finished, fully read process is removed");
  assertMatch(await bashOutput.execute({ id, wait_seconds: 0 }, ctxFor("s1")), /No background process/);
});

Deno.test("BashOutput: waits return as soon as the process exits", async () => {
  const { clock, backend, bashStart, bashOutput } = setup();
  backend.nextProgram = { exitAt: 3_000, exitCode: 1 };
  const id = idOf(await bashStart.execute({ command: "x", wait_seconds: 1 }, ctxFor("s1")));
  const t0 = clock.t;
  const out = await bashOutput.execute({ id, wait_seconds: 120 }, ctxFor("s1"));
  assertStringIncludes(out, "exited with code 1");
  assert(clock.t - t0 < 3_000, `kept waiting after exit: ${clock.t - t0}ms`);
});

Deno.test("BashOutput: an exited process whose pipes are held open still finishes after a grace", async () => {
  const { clock, backend, bashStart } = setup();
  backend.nextProgram = { events: [[10, "bye"]], exitAt: 100, exitCode: 0, pipesHeld: true };
  const t0 = clock.t;
  const out = await bashStart.execute({ command: "x", wait_seconds: 60 }, ctxFor("s1"));
  assertStringIncludes(out, "exited with code 0");
  assert(clock.t - t0 < 5_000, `waited ${clock.t - t0}ms`);
});

Deno.test("BashOutput: partial lines join without a newline, dropped lines are reported", async () => {
  const { clock, backend, bashStart, bashOutput } = setup();
  backend.nextProgram = { events: [[10, "Proceed? [y/N] ", false]] };
  const id = idOf(await bashStart.execute({ command: "x", wait_seconds: 1 }, ctxFor("s1")));
  const p = [...backend.procs.values()][0];
  p.events.push([clock.t + 10, "y", true]);
  const orig = backend.output.bind(backend);
  let first = true;
  backend.output = async (rid) => {
    const c = await orig(rid);
    const dropped = first ? 42 : 0;
    first = false;
    return { ...c, dropped };
  };
  const out = await bashOutput.execute({ id, wait_seconds: 1 }, ctxFor("s1"));
  assertStringIncludes(out, "42 earlier lines");
  assertStringIncludes(out, "y");
});

Deno.test("BashOutput: one read is capped, head and tail kept", async () => {
  const { backend, bashStart } = setup();
  const lines: Array<[number, string]> = [];
  for (let i = 0; i < 4_000; i++) lines.push([10, `line ${i} ${"x".repeat(20)}`]);
  backend.nextProgram = { events: lines, exitAt: 20, exitCode: 0 };
  const out = await bashStart.execute({ command: "x", wait_seconds: 1 }, ctxFor("s1"));
  assert(out.length < BG_MAX_OUTPUT_CHARS + 1_000, `read not capped: ${out.length}`);
  assertStringIncludes(out, "truncated");
  assertStringIncludes(out, "line 0 ");
  assertStringIncludes(out, "line 3999 ");
});

Deno.test("BashOutput without an id lists this session's processes", async () => {
  const { backend, bashStart, bashOutput } = setup();
  backend.nextProgram = {};
  const a = idOf(await bashStart.execute({ command: "npm run dev", wait_seconds: 0 }, ctxFor("s1")));
  backend.nextProgram = {};
  await bashStart.execute({ command: "npm run other", wait_seconds: 0 }, ctxFor("s2"));
  const out = await bashOutput.execute({}, ctxFor("s1"));
  assertStringIncludes(out, a);
  assertStringIncludes(out, "npm run dev");
  assert(!out.includes("npm run other"), out);
  assertMatch(await bashOutput.execute({}, ctxFor("s3")), /No background processes/);
});

Deno.test("BashInput: writes a line (newline added once) and returns the reply", async () => {
  const { backend, bashStart, bashInput, clock } = setup();
  backend.nextProgram = {
    events: [[10, "name? ", false]],
    onInput: (text, p) => p.events.push([clock.t + 100, `hello ${text.trim()}`]),
  };
  const id = idOf(await bashStart.execute({ command: "x", wait_seconds: 1 }, ctxFor("s1")));
  const out = await bashInput.execute({ id, text: "bob" }, ctxFor("s1"));
  assertStringIncludes(out, "hello bob");
  await bashInput.execute({ id, text: "again\n" }, ctxFor("s1"));
  await bashInput.execute({ id, text: "q", newline: false }, ctxFor("s1"));
  assertEquals([...backend.procs.values()][0].inputs, ["bob\n", "again\n", "q"]);
});

Deno.test("BashKill: stops one process, or all of this session's", async () => {
  const { backend, bashStart, bashKill } = setup();
  backend.nextProgram = {};
  const a = idOf(await bashStart.execute({ command: "a", wait_seconds: 0 }, ctxFor("s1")));
  backend.nextProgram = {};
  await bashStart.execute({ command: "b", wait_seconds: 0 }, ctxFor("s1"));
  backend.nextProgram = {};
  await bashStart.execute({ command: "c", wait_seconds: 0 }, ctxFor("s2"));
  assertStringIncludes(await bashKill.execute({ id: a }, ctxFor("s1")), "killed");
  assertEquals(backend.stopped, [`${BG_PREFIX}s-s1:${a}`]);
  assertStringIncludes(await bashKill.execute({ id: "all" }, ctxFor("s1")), "1");
  assertEquals(backend.stoppedPrefixes, [`${BG_PREFIX}s-s1:`]);
  assertEquals(backend.procs.size, 1, "the other session's process survives");
});

Deno.test("tool metadata: start/input/kill modify state, output does not; start/input ask like Bash", () => {
  const { bashStart, bashOutput, bashInput, bashKill } = setup();
  assertEquals([bashStart.name, bashOutput.name, bashInput.name, bashKill.name], ["BashStart", "BashOutput", "BashInput", "BashKill"]);
  assertEquals(bashStart.modifiesState, true);
  assertEquals(bashInput.modifiesState, true);
  assertEquals(bashKill.modifiesState, true);
  assertEquals(bashOutput.modifiesState, false);
  assertEquals(bashStart.defaultConsent, "ask");
  assertEquals(bashInput.defaultConsent, "ask");
  assertEquals(bashOutput.defaultConsent, "always");
  assertEquals(bashKill.defaultConsent, "always");
  assertStringIncludes(bashStart.description, "Bash");
  assertStringIncludes(bashStart.description, "BashOutput");
  assertStringIncludes(bashStart.description, "BashKill");
  assertMatch(bashStart.description, /end your turn/i);
});

Deno.test("cancellation: an aborted turn kills the session's processes, once", async () => {
  const { backend, bashStart, deps } = setup();
  backend.nextProgram = {};
  await bashStart.execute({ command: "npm run dev", wait_seconds: 0 }, ctxFor("s1"));
  backend.nextProgram = {};
  await bashStart.execute({ command: "npm run dev", wait_seconds: 0 }, ctxFor("s2"));
  const ac = new AbortController();
  watchTurnAbort(ac.signal, ctxFor("s1"), deps);
  watchTurnAbort(ac.signal, ctxFor("s1"), deps);
  ac.abort("turn cancelled by user");
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(backend.stoppedPrefixes, [`${BG_PREFIX}s-s1:`]);
  assertEquals(backend.procs.size, 1);
});

Deno.test("cancellation: a BashStart waiting on its process returns when the turn aborts", async () => {
  const { backend, bashStart, clock } = setup();
  backend.nextProgram = {};
  const ac = new AbortController();
  ac.abort("turn cancelled by user");
  const t0 = clock.t;
  const out = await bashStart.execute({ command: "sleep 100", wait_seconds: 30 }, ctxFor("s1", { signal: ac.signal }));
  assert(clock.t - t0 < 1_000, `kept waiting after abort: ${clock.t - t0}`);
  assertMatch(out, /cancel|abort/i);
  assertEquals(backend.stoppedPrefixes, [`${BG_PREFIX}s-s1:`]);
});

function stubTrex(reply: (q: string) => unknown, onClose = () => {}) {
  const original = (globalThis as any).Trex;
  (globalThis as any).Trex = {
    databaseManager: () => ({
      getConnection: () => ({
        connection: {
          execute: (q: string) => Promise.resolve([{ column0: JSON.stringify(reply(q)) }]),
          close: onClose,
        },
      }),
    }),
  };
  return () => (globalThis as any).Trex = original;
}

// The duckdb backend against rows shaped exactly like devx-ext's replies
// (process_manager.rs), with the Trex bridge stubbed as bash.test.ts does.
Deno.test("duckdbBackend: calls the trex_devx_process_* functions and parses their replies", async () => {
  const sql: string[] = [];
  const replies: Record<string, unknown> = {
    trex_devx_process_start: { ok: true, port: null, pid: 42 },
    trex_devx_process_output: {
      lines: [{ id: 3, type: "stdout", text: "name? ", ts: 1, nl: false }],
      last_id: 3, dropped: 2, running: false, exit_code: 7, output_done: true,
    },
    trex_devx_process_input: { ok: true },
    trex_devx_process_stop: { ok: true },
    trex_devx_process_list: {
      processes: [{ id: "devx-bash:s-a:bg-1", label: "npm run dev", pid: 42, running: true, exit_code: null, started_ms: 5, last_access_ms: 6 }],
    },
    trex_devx_process_stop_prefix: { ok: true, stopped: 3 },
  };
  let closed = 0;
  const restore = stubTrex((q) => {
    sql.push(q);
    return replies[q.match(/FROM (trex_devx_process_\w+)\(/)![1]];
  }, () => closed++);
  try {
    const b = duckdbBackend();
    await b.start("devx-bash:s-a:bg-1", { path: "/w", command: "sh /tmp/x.sh", label: "it's" });
    assertEquals(await b.output("devx-bash:s-a:bg-1"), {
      exists: true, lines: [{ text: "name? ", nl: false }], dropped: 2, running: false, exitCode: 7, outputDone: true,
    });
    await b.input("devx-bash:s-a:bg-1", "it's\n");
    await b.stop("devx-bash:s-a:bg-1");
    assertEquals(await b.list("devx-bash:s-a:"), [
      { id: "devx-bash:s-a:bg-1", label: "npm run dev", running: true, exitCode: null, startedMs: 5 },
    ]);
    assertEquals(await b.stopPrefix("devx-bash:s-a:"), 3);
    b.close!();
    assertEquals(closed, 1, "one pooled connection per tool call, returned on close");
    assertEquals(sql[0], `SELECT * FROM trex_devx_process_start('devx-bash:s-a:bg-1', '{"path":"/w","command":"sh /tmp/x.sh","label":"it''s"}')`);
    assertEquals(sql[1], "SELECT * FROM trex_devx_process_output('devx-bash:s-a:bg-1', 'unread')");
    assertEquals(sql[2], "SELECT * FROM trex_devx_process_input('devx-bash:s-a:bg-1', 'it''s\n')");
    assertEquals(sql[3], "SELECT * FROM trex_devx_process_stop('devx-bash:s-a:bg-1', '')");
    assertEquals(sql[4], "SELECT * FROM trex_devx_process_list('devx-bash:s-a:', '')");
    assertEquals(sql[5], "SELECT * FROM trex_devx_process_stop_prefix('devx-bash:s-a:', '')");
  } finally {
    restore();
  }
});

Deno.test("duckdbBackend: a process the manager no longer has reads as gone", async () => {
  const restore = stubTrex(() => ({ lines: [], last_id: 0, exists: false }));
  try {
    assertEquals((await duckdbBackend().output("x")).exists, false);
  } finally {
    restore();
  }
});

// ---------------------------------------------------------------------------
// A persistent shell or REPL would let one command be split across BashInput
// calls, each checked alone (the escalate floor and the default-branch push
// rule never see `git push origin main` whole), and it keeps aliases,
// functions, cwd and env between calls. BashStart refuses them.

const BARE = [
  "sh",
  "bash",
  "/bin/bash",
  "bash -i",
  "bash -l",
  "bash -s",
  "sh -",
  "dash",
  "zsh",
  "ksh",
  "fish",
  "busybox sh",
  "FOO=1 bash",
  "env bash",
  "env -i PATH=/bin sh",
  "env -S 'python3 -i'",
  "exec sh",
  "nohup bash",
  "stdbuf -oL sh",
  "timeout 600 python3",
  "timeout -s KILL 600 sh",
  "nice -n 5 node",
  "command sh",
  "\\sh",
  '"$SHELL"',
  "python",
  "python3",
  "python3.12 -u",
  "python -i",
  "python3 -i script.py",
  "python3 -",
  "python3 -m code",
  "python3 -m pdb app.py",
  "python3 /dev/stdin",
  "ipython",
  "node",
  "node -i",
  "node --interactive",
  "node inspect app.js",
  "deno",
  "deno repl",
  "bun repl",
  "irb",
  "ruby",
  "perl",
  "perl -de0",
  "php -a",
  "psql",
  "psql -h localhost -U postgres mydb",
  "mysql -u root",
  "sqlite3 app.db",
  "duckdb",
  "duckdb data.db",
  "redis-cli",
  "redis-cli -h localhost -p 6379",
  "mongosh",
  "mongo mongodb://localhost/test",
  "ssh host",
  "ssh -p 2222 user@host",
  "ssh host bash",
  "telnet host 23",
  "nc host 4444",
  "R",
  "julia",
  "ghci",
  "lua",
  "su",
  "su - root",
  "sudo -i",
  "sudo -u app bash",
  "script -q /dev/null",
  "chroot /srv/root",
  "cd app && bash",
  "true; sh",
  "cat | sh",
  "cat | python3",
  "echo hi && (bash)",
  "{ sh; }",
  "x=$(sh)",
  "if true; then sh; fi",
  "bash -c 'sh'",
  "sh -c \"cd /tmp && python3\"",
  'while read l; do eval "$l"; done',
  "while read -r l; do $l; done",
  "xargs -n1 sh -c",
  "xargs rm -rf",
  "poetry run python",
  "uv run python3",
  "npx ts-node",
  "python manage.py shell",
  "rails console",
  "docker run -it ubuntu",
  "docker exec -i web bash",
  "kubectl exec -it pod -- sh",
  "awk '{ system($0) }'",
];

const PROGRAMS = [
  "npm run dev",
  "npm test -- --watch",
  "pnpm dev --port 4000",
  "vite --host",
  "python3 -m http.server 8000",
  "python3 app.py",
  "python -c 'print(1)'",
  "python3 -u -m pytest -x",
  "node server.js",
  "node -e 'setInterval(()=>{},1000)'",
  "deno run -A main.ts",
  "deno task dev",
  "bun run dev",
  "sh -c 'npm run dev'",
  "bash scripts/dev.sh",
  "bash -lc 'cargo watch -x test'",
  "sh ./start.sh --port 3000",
  "cd app && npm run dev",
  "FOO=1 npm start",
  "env NODE_ENV=test npm test",
  "timeout 600 npm test",
  "psql -c 'select 1'",
  "psql -f migrate.sql mydb",
  "psql mydb < dump.sql",
  "mysql -e 'select 1'",
  "sqlite3 app.db 'select 1'",
  "duckdb -c 'select 1'",
  "redis-cli ping",
  "redis-cli -h localhost monitor",
  "mongosh --eval 'db.stats()'",
  "ssh host uptime",
  "ssh -N -L 5432:localhost:5432 host",
  "ruby script.rb",
  "ruby -e 'puts 1'",
  "perl -e 'print 1'",
  "php -S localhost:8000",
  "php artisan serve",
  "lua script.lua",
  "Rscript analysis.R",
  "julia script.jl",
  "cargo watch -x run",
  "git log --oneline",
  "tail -f log.txt",
  "npx vite",
  "uv run pytest",
  "poetry run python app.py",
  "python3 <<'EOF'\nimport sys\nprint(1)\nEOF",
  "cat <<EOF > notes.txt\nsh\nbash -i\nEOF\nnpm run dev",
  "echo 'run sh to start' && npm run dev",
  "docker run --rm -p 8080:80 nginx",
  "docker compose up",
  "make watch",
  "pytest -x # then sh",
  "xargs -a files.txt rm",
  "find . -name '*.ts' | xargs wc -l < /dev/null",
  "awk '{ print $1 }' access.log",
  "yes | npx create-vite app",
];

for (const command of BARE) {
  Deno.test(`BashStart refuses a bare interactive shell or REPL: ${JSON.stringify(command)}`, async () => {
    const { backend, bashStart } = setup();
    const out = await bashStart.execute({ command }, ctxFor("s1"));
    assertMatch(out, /^Error: /, out);
    assertStringIncludes(out, "Use Bash");
    assertEquals(backend.procs.size, 0, "nothing may be started");
  });
}

for (const command of PROGRAMS) {
  Deno.test(`BashStart still starts a program: ${JSON.stringify(command)}`, async () => {
    const { backend, bashStart } = setup();
    backend.nextProgram = {};
    const out = await bashStart.execute({ command, wait_seconds: 0 }, ctxFor("s1"));
    assert(!out.startsWith("Error"), out);
    assertEquals(backend.procs.size, 1);
  });
}

Deno.test("BashInput refuses a trailing line continuation (a command split across calls)", async () => {
  const { backend, bashStart, bashInput } = setup();
  backend.nextProgram = {};
  const id = idOf(await bashStart.execute({ command: "node prompt.js", wait_seconds: 0 }, ctxFor("s1")));
  for (const text of ["git push origin \\", "git push origin \\\n", "sudo \\\r\n", "a \\\\\\"]) {
    const out = await bashInput.execute({ id, text }, ctxFor("s1"));
    assertMatch(out, /^Error: /, `${JSON.stringify(text)} -> ${out}`);
  }
  // An escaped backslash is not a continuation.
  const ok = await bashInput.execute({ id, text: "C:\\\\" }, ctxFor("s1"));
  assert(!ok.startsWith("Error"), ok);
  assertEquals([...backend.procs.values()][0].inputs, ["C:\\\\\n"]);
});

Deno.test("the split-command bypasses from the review are closed at BashStart", async () => {
  const { backend, bashStart } = setup();
  // BashStart `sh`, then BashInput "g" (newline:false) + "it push origin main";
  // a trailing-backslash continuation; "su" + "do rm -rf". Each needs a shell
  // reading BashInput, which can no longer be started.
  for (const command of ["sh", "bash", "sh -i", "env sh", "exec bash -l"]) {
    const out = await bashStart.execute({ command }, ctxFor("s1"));
    assertMatch(out, /^Error: /, out);
  }
  assertEquals(backend.procs.size, 0);
});

Deno.test("cancellation: a turn aborted while BashStart is starting stops the new process", async () => {
  const { backend, bashStart } = setup();
  backend.nextProgram = {};
  const ac = new AbortController();
  // The abort lands after watchTurnAbort's stopPrefix ran (nothing to stop
  // yet) but before the process manager registered the process.
  const realStart = backend.start.bind(backend);
  backend.start = async (rid, config) => {
    ac.abort("turn cancelled by user");
    await new Promise((r) => setTimeout(r, 0));
    await realStart(rid, config);
  };
  const out = await bashStart.execute({ command: "npm run dev", wait_seconds: 30 }, ctxFor("s1", { signal: ac.signal }));
  assertMatch(out, /cancel/i);
  assertEquals(backend.procs.size, 0, "the process outlived its aborted turn");
});

Deno.test("BashStart: the server-wide cap is reported without the session's list", async () => {
  const { backend, bashStart } = setup();
  backend.startError = "too many background processes on this server; try again later";
  const out = await bashStart.execute({ command: "npm test", wait_seconds: 0 }, ctxFor("s1"));
  assertStringIncludes(out, "try again later");
});

Deno.test("BashStart: passes an output byte cap and marks the server-wide limit shared", async () => {
  const { backend, bashStart } = setup();
  backend.nextProgram = {};
  await bashStart.execute({ command: "npm run dev", wait_seconds: 0 }, ctxFor("s1"));
  const [p] = [...backend.procs.values()];
  assertEquals(p.config.max_buffer_bytes, 1024 * 1024);
  assertEquals((p.config.limits as any[])[0].shared, true);
});
