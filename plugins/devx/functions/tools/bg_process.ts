// @ts-nocheck - Deno edge function
// Background and interactive shell processes: BashStart / BashOutput /
// BashInput / BashKill (the shape of Codex's exec_command + write_stdin).
//
// Processes live in devx-ext's process manager (plugins/devx-ext/src/
// process_manager.rs, the trex_devx_process_* functions the dev server also
// uses), not in this worker: a worker is recycled independently of the turns
// it serves, and the process registry, the read cursor and the reaper must
// outlive it.
//
// Scoping. Every process id is `devx-bash:<scope>:<id>`, where <scope> is the
// agent session (`s-<sessionId>`), or on the legacy chat route the verified
// chat (`c-<chatId>`). The tools only ever build ids under the CALLER's own
// prefix and the short id the model passes must match `bg-<hex>`, so one
// task's coder cannot name, read, write to or kill another task's process.
// Several people sharing one claw thread share that thread's coder session,
// and so its processes.
//
// Lifecycle. Processes survive across turns of the same session (a dev server
// started in one claw step can be tested in the next), and die:
//  - when killed (BashKill), or when they exit and their output has been read;
//  - when a turn of the session is aborted: cancelled by a user, stopped by a
//    parent (agent_stop), or ended elsewhere because the sweep reaped it.
//    watchTurnAbort is armed on every devx tool call (agent/lib/context.ts's
//    wrap), so it covers any aborted turn that made a tool call;
//  - after BG_IDLE_TIMEOUT_MS with no read, write or kill, or BG_MAX_LIFETIME_MS
//    after start, enforced by devx-ext's reaper thread (so it holds even when
//    no worker is alive), which is what stops processes of a task that just
//    goes quiet: core has no session-end event to hook;
//  - on a normal trex exit (devx-ext's atexit hook kills their groups).
// Each process runs in its own process group, so killing it kills its
// children too, and its background jobs die with it when the shell exits.
import type { AgentContext, ToolDefinition } from "./types.ts";
import { escapeSql, openMemoryConnection } from "../duckdb.ts";
import { ensureScratchDir, scratchExportLine } from "./scratch.ts";

export const BG_PREFIX = "devx-bash:";
export const BG_MAX_PER_SESSION = 8;
export const BG_MAX_TOTAL = 64;
export const BG_IDLE_TIMEOUT_MS = 60 * 60 * 1000;
export const BG_MAX_LIFETIME_MS = 8 * 60 * 60 * 1000;
/** Retained characters of one read; the rest is cut from the middle. */
export const BG_MAX_OUTPUT_CHARS = 20_000;
export const BG_START_DEFAULT_WAIT_S = 10;
export const BG_START_MAX_WAIT_S = 60;
export const BG_OUTPUT_DEFAULT_WAIT_S = 10;
export const BG_OUTPUT_MAX_WAIT_S = 300;
export const BG_INPUT_DEFAULT_WAIT_S = 2;
export const BG_INPUT_MAX_WAIT_S = 60;
const POLL_MS = 250;
/** An exited process whose pipes stay open (a setsid'd grandchild) is done after this. */
const EOF_GRACE_MS = 1_000;
const LABEL_MAX = 200;
const ID_RE = /^bg-[0-9a-f]{8}$/;

export interface OutputChunk {
  exists: boolean;
  lines: Array<{ text: string; nl: boolean }>;
  dropped: number;
  running: boolean;
  exitCode: number | null;
  outputDone: boolean;
}

export interface ProcInfo {
  id: string;
  label: string;
  running: boolean;
  exitCode: number | null;
  startedMs: number;
}

export interface ProcessBackend {
  start(rid: string, config: Record<string, unknown>): Promise<void>;
  /** New output since the last read (the process manager keeps the cursor). */
  output(rid: string): Promise<OutputChunk>;
  input(rid: string, text: string): Promise<void>;
  stop(rid: string): Promise<void>;
  list(prefix: string): Promise<ProcInfo[]>;
  stopPrefix(prefix: string): Promise<number>;
  close?(): void;
}

export interface BgDeps {
  backend: () => ProcessBackend;
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** devx-ext's process manager, over one pooled connection per tool call. */
export function duckdbBackend(): ProcessBackend {
  let conn: ReturnType<typeof openMemoryConnection> | null = null;
  const q = async (sql: string): Promise<any> => {
    conn ??= openMemoryConnection();
    const raw = await conn.query(sql);
    return raw ? JSON.parse(raw) : {};
  };
  return {
    async start(rid, config) {
      await q(`SELECT * FROM trex_devx_process_start('${escapeSql(rid)}', '${escapeSql(JSON.stringify(config))}')`);
    },
    async output(rid) {
      const r = await q(`SELECT * FROM trex_devx_process_output('${escapeSql(rid)}', 'unread')`);
      return {
        exists: r.exists !== false,
        lines: (r.lines ?? []).map((l: any) => ({ text: String(l.text ?? ""), nl: l.nl !== false })),
        dropped: Number(r.dropped ?? 0),
        running: r.running !== false,
        exitCode: typeof r.exit_code === "number" ? r.exit_code : null,
        outputDone: r.output_done === true,
      };
    },
    async input(rid, text) {
      await q(`SELECT * FROM trex_devx_process_input('${escapeSql(rid)}', '${escapeSql(text)}')`);
    },
    async stop(rid) {
      await q(`SELECT * FROM trex_devx_process_stop('${escapeSql(rid)}', '')`);
    },
    async list(prefix) {
      const r = await q(`SELECT * FROM trex_devx_process_list('${escapeSql(prefix)}', '')`);
      return (r.processes ?? []).map((p: any) => ({
        id: String(p.id),
        label: String(p.label ?? ""),
        running: p.running !== false,
        exitCode: typeof p.exit_code === "number" ? p.exit_code : null,
        startedMs: Number(p.started_ms ?? 0),
      }));
    },
    async stopPrefix(prefix) {
      const r = await q(`SELECT * FROM trex_devx_process_stop_prefix('${escapeSql(prefix)}', '')`);
      return Number(r.stopped ?? 0);
    },
    close() {
      conn?.close();
      conn = null;
    },
  };
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export const defaultDeps: BgDeps = { backend: duckdbBackend, now: () => Date.now(), sleep: abortableSleep };

/** The id prefix of the caller's own processes, or null when it has no scope. */
export function scopePrefix(ctx: Pick<AgentContext, "sessionId" | "chatId">): string | null {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "_");
  if (ctx.sessionId) return `${BG_PREFIX}s-${clean(ctx.sessionId)}:`;
  if (ctx.chatId) return `${BG_PREFIX}c-${clean(ctx.chatId)}:`;
  return null;
}

const NO_SCOPE = "Error: background processes need a session (or a chat) to belong to; use Bash instead.";

function clampSeconds(raw: unknown, dflt: number, max: number): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (raw === undefined || raw === null || !Number.isFinite(n) || n < 0) return dflt;
  return Math.min(n, max);
}

/** Head/tail accumulator: memory stays bounded however much a process writes. */
class Capped {
  private head = "";
  private tail = "";
  private total = 0;
  constructor(private max: number) {}
  push(s: string) {
    if (!s) return;
    this.total += s.length;
    const half = Math.floor(this.max / 2);
    if (this.head.length < half) {
      const take = s.slice(0, half - this.head.length);
      this.head += take;
      s = s.slice(take.length);
    }
    if (s) this.tail = (this.tail + s).slice(-(this.max - half));
  }
  toString(): string {
    const kept = this.head.length + this.tail.length;
    if (this.total <= kept) return this.head + this.tail;
    return `Warning: truncated output (original length: ${this.total} chars)\n\n${this.head}` +
      `\n\n[... ${this.total - kept} chars omitted ...]\n\n${this.tail}`;
  }
}

interface Collected {
  text: string;
  dropped: number;
  gone: boolean;
  exitCode: number | null;
  aborted: boolean;
}

/**
 * Reads new output for up to `waitMs`, returning early once the process has
 * exited and its output is all in (or EOF_GRACE_MS after exit, if something
 * still holds its pipes), or when the turn aborts.
 */
async function collect(
  backend: ProcessBackend,
  deps: BgDeps,
  rid: string,
  waitMs: number,
  signal?: AbortSignal,
): Promise<Collected> {
  const out = new Capped(BG_MAX_OUTPUT_CHARS);
  const start = deps.now();
  let dropped = 0;
  let exitSeenAt: number | null = null;
  for (;;) {
    const chunk = await backend.output(rid);
    if (!chunk.exists) return { text: out.toString(), dropped, gone: true, exitCode: null, aborted: false };
    dropped += chunk.dropped;
    for (const l of chunk.lines) out.push(l.nl ? `${l.text}\n` : l.text);
    if (chunk.exitCode !== null) {
      exitSeenAt ??= deps.now();
      if (chunk.outputDone || deps.now() - exitSeenAt >= EOF_GRACE_MS) {
        return { text: out.toString(), dropped, gone: false, exitCode: chunk.exitCode, aborted: false };
      }
    }
    if (signal?.aborted) return { text: out.toString(), dropped, gone: false, exitCode: null, aborted: true };
    if (deps.now() - start >= waitMs) {
      return { text: out.toString(), dropped, gone: false, exitCode: null, aborted: false };
    }
    await deps.sleep(Math.min(POLL_MS, Math.max(1, waitMs - (deps.now() - start))), signal);
  }
}

/** Renders a read; a process that finished and was fully read is removed. */
async function report(backend: ProcessBackend, rid: string, id: string, c: Collected): Promise<string> {
  const lines: string[] = [];
  if (c.aborted) lines.push(`Process ${id}: the turn was cancelled; its processes are being stopped.`);
  else if (c.exitCode !== null) {
    lines.push(`Process ${id} exited with code ${c.exitCode}.`);
    await backend.stop(rid).catch(() => {});
  } else {
    lines.push(
      `Process ${id} is still running. Read more with BashOutput {"id":"${id}"}; ` +
        `stop it with BashKill {"id":"${id}"} once you no longer need it.`,
    );
  }
  if (c.dropped > 0) lines.push(`[${c.dropped} earlier lines were dropped from the buffer before they were read]`);
  lines.push("Output:");
  lines.push(c.text.replace(/\n$/, "") || "(no new output)");
  return lines.join("\n");
}

function shortId(rid: string, prefix: string): string {
  return rid.startsWith(prefix) ? rid.slice(prefix.length) : rid;
}

async function describeRunning(backend: ProcessBackend, prefix: string): Promise<string> {
  const procs = await backend.list(prefix).catch(() => []);
  const running = procs.filter((p) => p.running);
  if (running.length === 0) return "";
  return "\nRunning in this session:\n" +
    running.map((p) => `- ${shortId(p.id, prefix)}: ${p.label}`).join("\n");
}

function notFound(id: string): string {
  return `No background process "${id}" in this session (it may have finished and been fully read, been killed, ` +
    `or been stopped after ${Math.round(BG_IDLE_TIMEOUT_MS / 60_000)} idle minutes). ` +
    `Call BashOutput without an id to list this session's processes.`;
}

/** Resolves a model-supplied id to a full process id under the caller's scope. */
function resolveId(raw: unknown, prefix: string): { rid: string; id: string } | { error: string } {
  const id = typeof raw === "string" ? raw.trim() : "";
  if (!ID_RE.test(id)) return { error: `Invalid process id "${String(raw ?? "")}". ${notFound(id)}` };
  return { rid: `${prefix}${id}`, id };
}

/**
 * Kills the caller's processes when its turn aborts (cancel, agent_stop, or a
 * turn the sweep reaped). Idempotent per signal and scope.
 */
const watched = new WeakMap<AbortSignal, Set<string>>();
export function watchTurnAbort(
  signal: AbortSignal | undefined,
  ctx: Pick<AgentContext, "sessionId" | "chatId">,
  deps: BgDeps = defaultDeps,
): void {
  if (!signal) return;
  const prefix = scopePrefix(ctx);
  if (!prefix) return;
  let set = watched.get(signal);
  if (!set) watched.set(signal, set = new Set());
  if (set.has(prefix)) return;
  set.add(prefix);
  const kill = () => {
    const backend = deps.backend();
    backend.stopPrefix(prefix)
      .catch((e) => console.error(`devx: could not stop background processes of ${prefix} after an abort:`, e))
      .finally(() => backend.close?.());
  };
  if (signal.aborted) kill();
  else signal.addEventListener("abort", kill, { once: true });
}

async function withBackend<T>(deps: BgDeps, fn: (b: ProcessBackend) => Promise<T>): Promise<T> {
  const backend = deps.backend();
  try {
    return await fn(backend);
  } finally {
    backend.close?.();
  }
}

const WHEN_TO_USE =
  "Use Bash for commands that finish on their own within its timeout. Use BashStart for anything long-running or " +
  "interactive: dev servers, file watchers, long test suites or builds, and CLIs that prompt for input. ";
const RULES =
  "Poll a running process with BashOutput (it returns only output you have not seen yet, then the exit code once it " +
  "is done). Do not end your turn while a process whose result you still need is running: keep polling until it " +
  "finishes. Kill what you started with BashKill once you no longer need it. A process may stay up across turns of " +
  `this conversation (for example a dev server you test in the next step), but it is stopped when a turn is cancelled, ` +
  `after ${Math.round(BG_IDLE_TIMEOUT_MS / 60_000)} minutes in which nothing reads it, and ` +
  `${Math.round(BG_MAX_LIFETIME_MS / 3_600_000)} hours after it started. At most ${BG_MAX_PER_SESSION} run at once.`;

export function makeBgTools(deps: BgDeps = defaultDeps) {
  const bashStart: ToolDefinition<{ command: string; wait_seconds?: number; description?: string }> = {
    name: "BashStart",
    description:
      "Start a shell command in the background and return its output so far. " + WHEN_TO_USE +
      "The command runs exactly like Bash (via `sh` in the workspace, same environment, TMPDIR in .devx-tmp/). " +
      "It waits up to wait_seconds: if the command finishes by then you get its output and exit code; otherwise you " +
      "get the output so far and a process id. " + RULES +
      " There is no terminal (no TTY): prefer non-interactive flags, and expect programs that need a real terminal " +
      "to behave differently.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "The shell command to run" },
        wait_seconds: {
          type: "number",
          description:
            `How long to wait for output or exit before returning (default ${BG_START_DEFAULT_WAIT_S}, max ${BG_START_MAX_WAIT_S})`,
        },
        description: { type: "string", description: "Brief description of what this command does (for logging)" },
      },
      required: ["command"],
    },
    defaultConsent: "ask",
    modifiesState: true,
    getConsentPreview: (args) => `$ ${args.command} &`,
    execute: async (args, ctx) => {
      const prefix = scopePrefix(ctx);
      if (!prefix) return NO_SCOPE;
      if (typeof args.command !== "string" || !args.command.trim()) return "Error: command is required.";
      watchTurnAbort(ctx.signal, ctx, deps);
      const id = `bg-${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
      const rid = `${prefix}${id}`;
      // run_command-style argv splitting has no shell, so the command goes in
      // a script; it deletes itself once sh has opened it, and its first line
      // is Bash's scratch export (same one-line offset as bashScript).
      const scriptPath = `/tmp/.devx-bg-${id.slice(3)}.sh`;
      return await withBackend(deps, async (backend) => {
        try {
          await ensureScratchDir(ctx.workspacePath);
          await Deno.writeTextFile(
            scriptPath,
            `rm -f -- "$0"; ${scratchExportLine(ctx.workspacePath)}\n${args.command}\n`,
          );
          await backend.start(rid, {
            path: ctx.workspacePath,
            command: `sh ${scriptPath}`,
            process_group: true,
            partial_lines: true,
            raw_stdin: true,
            label: args.command.replace(/\s+/g, " ").trim().slice(0, LABEL_MAX),
            idle_timeout_ms: BG_IDLE_TIMEOUT_MS,
            max_lifetime_ms: BG_MAX_LIFETIME_MS,
            limits: [
              { prefix: BG_PREFIX, max: BG_MAX_TOTAL },
              { prefix, max: BG_MAX_PER_SESSION },
            ],
          });
        } catch (err) {
          try {
            await Deno.remove(scriptPath);
          } catch { /* sh already removed it, or it was never written */ }
          const msg = err?.message || String(err);
          if (/limit/i.test(msg)) {
            return `Error starting process: ${msg}. Kill one you no longer need with BashKill first.` +
              await describeRunning(backend, prefix);
          }
          return `Error starting process: ${msg}`;
        }
        const waitMs = clampSeconds(args.wait_seconds, BG_START_DEFAULT_WAIT_S, BG_START_MAX_WAIT_S) * 1000;
        return await report(backend, rid, id, await collect(backend, deps, rid, waitMs, ctx.signal));
      });
    },
  };

  const bashOutput: ToolDefinition<{ id?: string; wait_seconds?: number }> = {
    name: "BashOutput",
    description:
      "Read new output from a process started with BashStart: everything it wrote since your last read, then its " +
      "exit code once it has finished. Waits up to wait_seconds, returning early when the process exits; use a " +
      "longer wait for a slow test suite or build instead of polling in a tight loop. Without an id, lists this " +
      "session's background processes. " + RULES,
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "The process id BashStart returned (omit to list processes)" },
        wait_seconds: {
          type: "number",
          description:
            `How long to wait for more output or exit (default ${BG_OUTPUT_DEFAULT_WAIT_S}, max ${BG_OUTPUT_MAX_WAIT_S})`,
        },
      },
    },
    defaultConsent: "always",
    modifiesState: false,
    execute: async (args, ctx) => {
      const prefix = scopePrefix(ctx);
      if (!prefix) return NO_SCOPE;
      watchTurnAbort(ctx.signal, ctx, deps);
      return await withBackend(deps, async (backend) => {
        try {
          if (args.id === undefined || args.id === null || args.id === "") {
            const procs = await backend.list(prefix);
            if (procs.length === 0) return "No background processes in this session.";
            return "Background processes in this session:\n" + procs.map((p) =>
              `- ${shortId(p.id, prefix)}: ${p.running ? "running" : `exited with code ${p.exitCode}`} — ${p.label}`
            ).join("\n");
          }
          const r = resolveId(args.id, prefix);
          if ("error" in r) return r.error;
          const waitMs = clampSeconds(args.wait_seconds, BG_OUTPUT_DEFAULT_WAIT_S, BG_OUTPUT_MAX_WAIT_S) * 1000;
          const c = await collect(backend, deps, r.rid, waitMs, ctx.signal);
          if (c.gone) return notFound(r.id);
          return await report(backend, r.rid, r.id, c);
        } catch (err) {
          return `Error reading process output: ${err?.message || String(err)}`;
        }
      });
    },
  };

  const bashInput: ToolDefinition<{ id: string; text: string; newline?: boolean; wait_seconds?: number }> = {
    name: "BashInput",
    description:
      "Write text to the standard input of a process started with BashStart (answer a prompt, send a command to a " +
      "REPL), then return the output it produces within wait_seconds. A newline is appended unless the text already " +
      "ends with one or newline is false. There is no terminal, so control keys such as Ctrl-C do not signal the " +
      "process; use BashKill to stop it.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "The process id BashStart returned" },
        text: { type: "string", description: "The text to write" },
        newline: { type: "boolean", description: "Append a newline (default true)" },
        wait_seconds: {
          type: "number",
          description: `How long to wait for output afterwards (default ${BG_INPUT_DEFAULT_WAIT_S}, max ${BG_INPUT_MAX_WAIT_S})`,
        },
      },
      required: ["id", "text"],
    },
    defaultConsent: "ask",
    modifiesState: true,
    getConsentPreview: (args) => `${args.id} < ${args.text}`,
    execute: async (args, ctx) => {
      const prefix = scopePrefix(ctx);
      if (!prefix) return NO_SCOPE;
      watchTurnAbort(ctx.signal, ctx, deps);
      const r = resolveId(args.id, prefix);
      if ("error" in r) return r.error;
      const text = String(args.text ?? "");
      const payload = args.newline === false || text.endsWith("\n") ? text : `${text}\n`;
      return await withBackend(deps, async (backend) => {
        try {
          const procs = await backend.list(r.rid);
          if (!procs.some((p) => p.id === r.rid)) return notFound(r.id);
          await backend.input(r.rid, payload);
          const waitMs = clampSeconds(args.wait_seconds, BG_INPUT_DEFAULT_WAIT_S, BG_INPUT_MAX_WAIT_S) * 1000;
          const c = await collect(backend, deps, r.rid, waitMs, ctx.signal);
          if (c.gone) return notFound(r.id);
          return await report(backend, r.rid, r.id, c);
        } catch (err) {
          return `Error writing to process: ${err?.message || String(err)}`;
        }
      });
    },
  };

  const bashKill: ToolDefinition<{ id: string }> = {
    name: "BashKill",
    description:
      "Stop a process started with BashStart, together with every process it started. Pass id \"all\" to stop all " +
      "of this session's background processes. Kill what you started once you no longer need it.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "The process id BashStart returned, or \"all\"" },
      },
      required: ["id"],
    },
    defaultConsent: "always",
    modifiesState: true,
    execute: async (args, ctx) => {
      const prefix = scopePrefix(ctx);
      if (!prefix) return NO_SCOPE;
      return await withBackend(deps, async (backend) => {
        try {
          if (args.id === "all") {
            const n = await backend.stopPrefix(prefix);
            return `Stopped ${n} background process${n === 1 ? "" : "es"}.`;
          }
          const r = resolveId(args.id, prefix);
          if ("error" in r) return r.error;
          const procs = await backend.list(r.rid);
          if (!procs.some((p) => p.id === r.rid)) return notFound(r.id);
          await backend.stop(r.rid);
          return `Process ${r.id} killed.`;
        } catch (err) {
          return `Error killing process: ${err?.message || String(err)}`;
        }
      });
    },
  };

  return { bashStart, bashOutput, bashInput, bashKill };
}

export const { bashStart: bashStartTool, bashOutput: bashOutputTool, bashInput: bashInputTool, bashKill: bashKillTool } =
  makeBgTools();
