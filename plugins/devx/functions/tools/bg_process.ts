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
/** Output the process manager keeps per process (both streams), oldest evicted first. */
export const BG_MAX_BUFFER_BYTES = 1024 * 1024;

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

// ---------------------------------------------------------------------------
// Interactive shells and REPLs.
//
// Every BashInput is gated on its own text. Behind a shell or a REPL that text
// IS a command, and one command can be split across calls (`g` with newline
// false, then `it push origin main`; `su` then `do rm -rf /`; a trailing
// backslash continuation), so no fragment trips the escalate floor or the
// default-branch push rule. A persistent shell also keeps aliases, functions,
// cwd and env between calls, so no per-call check of its input can ever be
// complete. Core's gate cannot close this: it derives the scope key purely
// from the tool input ({id, text}; scope-key.ts is pure by contract, with no
// access to devx-ext's process registry), so it cannot know what an id runs.
//
// So BashStart refuses anything that would read commands from BashInput: a
// shell or interpreter with no script or command to run, and the patterns
// that turn input lines into commands (a read+eval loop, xargs, awk's
// system()). Best-effort in the same sense as the escalate floor: a script or
// program that itself opens a shell is not seen here, but the BashStart
// command itself is still gated and reviewed as a whole.

interface Segment {
  words: string[];
  /** stdin is redirected (`<`, a heredoc), so it is not BashInput's pipe. */
  stdin: boolean;
  /** Fed by a pipe from the previous command. */
  piped: boolean;
}

/** Splits a shell command into simple commands, with quotes removed and heredoc bodies skipped. */
export function shellSegments(src: string): Segment[] {
  const segs: Segment[] = [];
  let words: string[] = [];
  let stdin = false;
  let piped = false;
  let cur = "";
  let has = false;
  let op: string | null = null;
  const heredocs: Array<{ delim: string; strip: boolean }> = [];
  const endWord = () => {
    if (!has) return;
    if (op !== null) {
      if (op === "<<" || op === "<<-") heredocs.push({ delim: cur, strip: op === "<<-" });
      op = null;
    } else words.push(cur);
    cur = "";
    has = false;
  };
  const endSeg = (nextPiped: boolean) => {
    endWord();
    op = null;
    if (words.length) segs.push({ words, stdin, piped });
    words = [];
    stdin = false;
    piped = nextPiped;
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "'") {
      const j = src.indexOf("'", i + 1);
      const end = j === -1 ? src.length : j;
      cur += src.slice(i + 1, end);
      has = true;
      i = end + 1;
      continue;
    }
    if (c === '"') {
      has = true;
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\" && i + 1 < src.length) {
          cur += src[i + 1];
          i += 2;
        } else {
          cur += src[i];
          i++;
        }
      }
      i++;
      continue;
    }
    if (c === "\\") {
      if (src[i + 1] === "\n") {
        i += 2;
        continue;
      }
      if (i + 1 < src.length) {
        cur += src[i + 1];
        has = true;
      }
      i += 2;
      continue;
    }
    if (c === "#" && !has) {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "\n") {
      endSeg(false);
      i++;
      for (const h of heredocs.splice(0)) {
        while (i < src.length) {
          const nl = src.indexOf("\n", i);
          const stop = nl === -1 ? src.length : nl;
          const line = src.slice(i, stop);
          i = stop + 1;
          if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim) break;
        }
      }
      continue;
    }
    if (c === "<" || c === ">" || (c === "&" && src[i + 1] === ">")) {
      const fd = has && /^\d+$/.test(cur) ? cur : "";
      if (fd) {
        cur = "";
        has = false;
      } else endWord();
      const m = src.slice(i).match(/^(&>>|&>|<<<|<<-|<<|<>|<&|>>|>&|>\||<|>)/)!;
      if (m[1].startsWith("<") && (fd === "" || fd === "0")) stdin = true;
      op = m[1];
      i += m[1].length;
      continue;
    }
    if (c === ";" || c === "&" || c === "|" || c === "(" || c === ")" || c === "`") {
      // `$(...)`: the `$` belongs to the substitution, not to a word.
      if (c === "(" && has && cur.endsWith("$")) {
        cur = cur.slice(0, -1);
        has = cur.length > 0;
      }
      const pipe = c === "|" && src[i + 1] !== "|" && src[i - 1] !== "|";
      endSeg(pipe);
      i++;
      continue;
    }
    if (/\s/.test(c)) {
      endWord();
      i++;
      continue;
    }
    cur += c;
    has = true;
    i++;
  }
  endSeg(false);
  return segs;
}

type Hit = string | null;
/** A rule's answer: true = this program is bare, a string = a nested offender. */
type Verdict = boolean | string | null;

const MAX_NESTING = 4;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}"]);
const STDIN_PATHS = new Set(["/dev/stdin", "/dev/fd/0", "/proc/self/fd/0"]);
const READERS = new Set(["read", "mapfile", "readarray"]);
const base = (w: string) => w.slice(w.lastIndexOf("/") + 1);

/** `python -m <module>` that starts a REPL or a debugger reading stdin. */
const REPL_MODULES = new Set([
  "code", "pdb", "ipdb", "pudb", "idlelib", "asyncio", "sqlite3", "IPython", "bpython", "ptpython", "ptipython",
]);

/** `<program> <subcommand>` pairs that open a REPL or a shell (`python manage.py shell`, `rails c`). */
const REPL_SUBCOMMANDS: Array<[RegExp, Set<string>]> = [
  [/^manage\.py$/, new Set(["shell", "dbshell", "shell_plus"])],
  [/^rails$/, new Set(["console", "c", "dbconsole", "db"])],
  [/^artisan$/, new Set(["tinker"])],
  [/^flask$/, new Set(["shell"])],
  [/^(poetry|pipenv|hatch|devbox)$/, new Set(["shell"])],
  [/^lein$/, new Set(["repl"])],
  [/^sbt$/, new Set(["console", "consoleQuick", "consoleProject"])],
  [/^dotnet$/, new Set(["fsi"])],
];

interface Spec {
  /** Flags whose argument is code or a command to run: not bare. */
  code?: string[];
  /** Flags that make the program interactive. */
  bare?: string[];
  /** Flags that take a separate argument. */
  values?: string[];
  /** Single-dash flag clusters (`-ic`, `-lc`), by letter. */
  cluster?: { code?: string; bare?: string; values?: string; module?: string; codeWins?: boolean };
  /** The first operand is a script to run (so `-`/`/dev/stdin` is bare). */
  script?: boolean;
  /** Script operands that start a debugger or REPL (`node inspect app.js`). */
  replScripts?: string[];
  /** Not bare once this many operands are given (`sqlite3 db 'select 1'`). */
  operands?: number;
  /** An operand matching this is a script to run (`mongosh x.js`). */
  scriptOperand?: RegExp;
  /** Flags accepted with a leading `+` (`sh +o posix`). */
  plus?: boolean;
  /** The code argument is a shell command to check in turn (`sh -c '...'`). */
  nested?: boolean;
  /** Everything after this word is the program's own arguments (`R --args`). */
  argsStop?: string;
}

/** The first word after index k that is not an option (a shell's `-c` payload). */
function firstOperand(args: string[], k: number): string | undefined {
  for (let j = k + 1; j < args.length; j++) {
    if (args[j] === "--") return args[j + 1];
    if (!args[j].startsWith("-") && !args[j].startsWith("+")) return args[j];
  }
  return undefined;
}

function scriptVerdict(spec: Spec, a: string): Verdict {
  if (STDIN_PATHS.has(a)) return true;
  if (spec.replScripts?.includes(a)) return true;
  return null;
}

function parseSpec(spec: Spec, args: string[], depth: number): Verdict {
  const code = (payload: string | undefined): Verdict =>
    spec.nested && payload !== undefined ? interactiveProgram(payload, depth + 1) : null;
  let operands = 0;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (spec.argsStop && a === spec.argsStop) break;
    if (a === "--") {
      const rest = args.slice(k + 1);
      if (spec.script && rest.length) return scriptVerdict(spec, rest[0]);
      operands += rest.length;
      break;
    }
    if (a === "-") {
      if (spec.script) return true;
      operands++;
      continue;
    }
    const isOpt = a.length > 1 && (a.startsWith("-") || (spec.plus === true && a.startsWith("+")));
    if (isOpt) {
      const eq = a.startsWith("--") ? a.indexOf("=") : -1;
      const flag = eq === -1 ? a : a.slice(0, eq);
      const inline = eq === -1 ? undefined : a.slice(eq + 1);
      if (spec.bare?.includes(flag)) return true;
      if (spec.code?.includes(flag)) return code(inline ?? (spec.nested ? firstOperand(args, k) : args[k + 1]));
      if (spec.values?.includes(flag)) {
        if (inline === undefined) k++;
        continue;
      }
      if (spec.cluster && !a.startsWith("--")) {
        const cl = spec.cluster;
        for (let j = 1; j < a.length; j++) {
          const ch = a[j];
          if (cl.bare?.includes(ch) && !(cl.codeWins && [...a].some((x) => cl.code?.includes(x)))) return true;
          if (cl.code?.includes(ch)) return code(spec.nested ? firstOperand(args, k) : (a.slice(j + 1) || args[k + 1]));
          if (cl.module?.includes(ch)) {
            const mod = a.slice(j + 1) || args[k + 1];
            return mod !== undefined && REPL_MODULES.has(mod);
          }
          if (cl.values?.includes(ch)) {
            if (j === a.length - 1) k++;
            break;
          }
        }
        continue;
      }
      // An attached short code flag: -c"select 1", -e'...'.
      if (!a.startsWith("--") && spec.code?.some((f) => f.length === 2 && a.startsWith(f))) {
        return code(a.slice(2));
      }
      continue;
    }
    operands++;
    if (spec.script && operands === 1) return scriptVerdict(spec, a);
    if (spec.scriptOperand?.test(a)) return null;
    if (spec.operands !== undefined && operands >= spec.operands) return null;
  }
  return true;
}

const SHELL: Spec = {
  code: ["--command"],
  bare: ["--interactive"],
  values: ["--rcfile", "--init-file", "--init-command", "-o", "-O", "+o", "+O", "-C"],
  cluster: { code: "c", bare: "is", values: "oO", codeWins: true },
  script: true,
  plus: true,
  nested: true,
};
const PYTHON: Spec = { cluster: { code: "c", module: "m", bare: "i", values: "WXQ" }, script: true };
const NODE: Spec = {
  code: ["-e", "--eval", "-p", "--print", "-pe", "-ep", "-c", "--check", "-v", "--version", "-h", "--help", "--test", "--run"],
  bare: ["-i", "--interactive"],
  values: [
    "-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--input-type", "--title",
    "--env-file", "--inspect-port", "--watch-path", "--test-name-pattern", "--test-reporter",
    "--test-reporter-destination",
  ],
  script: true,
  replScripts: ["inspect", "debug"],
};
const TS_NODE: Spec = { code: ["-e", "--eval", "-p", "--print", "-v", "--version", "-h", "--help"], bare: ["-i", "--interactive"], script: true };
const RUBY: Spec = { cluster: { code: "e", values: "IrCEF" }, script: true };
const PERL: Spec = { cluster: { code: "eE", bare: "d", values: "IMm" }, script: true };
const PHP: Spec = {
  bare: ["-a", "--interactive"],
  code: [
    "-r", "--run", "-f", "--file", "-S", "--server", "-l", "--syntax-check", "-v", "--version", "-i", "--info", "-m",
    "--modules", "-h", "--help", "-B", "-R", "-F", "-E",
  ],
  values: ["-c", "--php-ini", "-d", "--define", "-t", "--docroot", "-z", "--zend-extension"],
  script: true,
};
const LUA: Spec = { cluster: { code: "e", bare: "i", values: "lW" }, script: true };
const R_SPEC: Spec = { code: ["-e", "-f", "--file", "--version", "-h", "--help"], operands: 1, argsStop: "--args" };
const JULIA: Spec = {
  code: ["-e", "--eval", "-E", "--print", "-v", "--version", "-h", "--help"],
  bare: ["-i", "--interactive"],
  values: ["-t", "--threads", "-p", "--procs", "-J", "--sysimage", "-L", "--load", "-C", "--cpu-target", "--machine-file", "-H", "--home"],
  script: true,
};
const PSQL: Spec = {
  code: ["-c", "--command", "-f", "--file", "-l", "--list", "-V", "--version", "-?", "--help"],
  values: [
    "-d", "--dbname", "-h", "--host", "-p", "--port", "-U", "--username", "-v", "--set", "--variable", "-P", "--pset",
    "-o", "--output", "-L", "--log-file", "-T", "--table-attr", "-F", "--field-separator", "-R", "--record-separator",
  ],
};
const MYSQL: Spec = {
  code: ["-e", "--execute", "-V", "--version", "--help", "-?"],
  values: [
    "-u", "--user", "-h", "--host", "-P", "--port", "-D", "--database", "-S", "--socket", "--defaults-file",
    "--defaults-extra-file", "--protocol", "--default-character-set",
  ],
};
const SQLITE: Spec = {
  code: ["-version", "--version", "-help", "--help"],
  values: [
    "-cmd", "--cmd", "-init", "--init", "-separator", "--separator", "-newline", "--newline", "-nullvalue", "--nullvalue",
    "-mmap", "--mmap", "-vfs", "--vfs", "-lookaside", "-pagecache", "-heap", "-maxsize", "--maxsize",
  ],
  operands: 2,
};
const DUCKDB: Spec = {
  code: ["-c", "-s", "-f", "-version", "--version", "-help", "--help"],
  values: ["-cmd", "-init", "-separator", "-nullvalue", "-newline"],
  operands: 2,
};
const REDIS: Spec = {
  bare: ["--pipe"],
  code: [
    "--eval", "--version", "-v", "--help", "--stat", "--bigkeys", "--memkeys", "--hotkeys", "--scan", "--latency",
    "--latency-history", "--latency-dist", "--rdb", "--functions-rdb", "--intrinsic-latency", "--lru-test", "--replica",
    "--slave",
  ],
  values: [
    "-h", "-p", "-s", "-a", "-u", "-n", "-r", "-i", "-d", "-D", "--user", "--pass", "--cacert", "--cacertdir", "--cert",
    "--key", "--sni", "--tls-ciphers", "--tls-ciphersuites", "--pattern", "--count", "--quoted-pattern",
    "--memkeys-samples",
  ],
  operands: 1,
};
const MONGO: Spec = {
  bare: ["--shell"],
  code: ["--eval", "-f", "--file", "--version", "--help", "-h"],
  values: [
    "--host", "--port", "-u", "--username", "-p", "--password", "--authenticationDatabase", "--authenticationMechanism",
    "--apiVersion", "--tlsCAFile", "--tlsCertificateKeyFile",
  ],
  scriptOperand: /\.js$/,
};
const SU: Spec = {
  code: ["-c", "--command", "--session-command"],
  values: ["-s", "--shell", "-g", "--group", "-G", "--supp-group", "-w", "--whitelist-environment"],
  nested: true,
};
const SCRIPT: Spec = {
  code: ["-c", "--command"],
  values: ["-T", "--log-timing", "-I", "--log-in", "-O", "--log-out", "-B", "--log-io", "-m", "--logging-format", "-E", "--echo"],
  nested: true,
};
const GHCI: Spec = { code: ["-e", "--version"] };
const GDB: Spec = { code: ["-batch", "--batch", "--version", "-version", "--help"] };
const LLDB: Spec = { code: ["-b", "--batch", "--version", "-v", "--help", "-h"] };
const TCL: Spec = { script: true };
const EXPECT: Spec = { code: ["-c", "-f", "-v"], bare: ["-i"], script: true };
const LFTP: Spec = { code: ["-c", "-f", "--version", "--help"] };
const REPL_WITHOUT_OPERAND: Spec = { operands: 1 };

/** Programs that are always interactive here. */
const ALWAYS_BARE = new Set([
  "irb", "pry", "jshell", "iex", "jdb", "pdb", "pdb3", "ipdb", "telnet", "ftp", "tftp", "mosh", "cu", "minicom", "picocom",
]);

/** Walks a single-dash cluster: its flag letters, and whether a value-taking one at its end takes the next word. */
function walkCluster(a: string, valueChars: string): { chars: string; consumesNext: boolean } {
  let chars = "";
  for (let j = 1; j < a.length; j++) {
    chars += a[j];
    if (valueChars.includes(a[j])) return { chars, consumesNext: j === a.length - 1 };
  }
  return { chars, consumesNext: false };
}

/** Skips leading options; returns the index of the first operand. */
function skipOptions(args: string[], k: number, values: Set<string>, valueChars = ""): number {
  for (; k < args.length; k++) {
    const a = args[k];
    if (a === "--") return k + 1;
    if (!a.startsWith("-") || a === "-") return k;
    if (a.startsWith("--")) {
      if (!a.includes("=") && values.has(a)) k++;
      continue;
    }
    if (values.has(a)) {
      k++;
      continue;
    }
    if (valueChars && walkCluster(a, valueChars).consumesNext) k++;
  }
  return k;
}

function sshRule(args: string[], depth: number): Verdict {
  let noCommand = false;
  let k = 0;
  for (; k < args.length; k++) {
    const a = args[k];
    if (a === "--") {
      k++;
      break;
    }
    if (!a.startsWith("-") || a === "-") break;
    const w = walkCluster(a, "bcDEeFIiJLlmOopQRSwBPW");
    // -W forwards stdin to a remote port: input goes wherever that leads.
    if (w.chars.includes("W")) return true;
    if (w.chars.includes("N")) noCommand = true;
    if (w.consumesNext) k++;
  }
  const command = args.slice(k + 1);
  if (command.length) return interactiveProgram(command.join(" "), depth + 1);
  return !noCommand;
}

function netcatRule(args: string[]): Verdict {
  for (const a of args) {
    if (a === "--listen" || a.startsWith("--exec") || a.startsWith("--sh-exec")) return null;
    if (a.startsWith("-") && !a.startsWith("--")) {
      // Listening, scanning, or running a program on the connection.
      if (/[lzec]/.test(walkCluster(a, "IiMmOPpqsTVwXxec").chars)) return null;
    }
  }
  return true;
}

function socatRule(args: string[]): Verdict {
  return args.some((a) => /^(-|stdin|stdio|readline)([,:]|$)/i.test(a)) ? true : null;
}

function sudoRule(args: string[], depth: number, doas: boolean): Verdict {
  const values = new Set(
    doas ? ["-u", "-C"] : [
      "-u", "--user", "-g", "--group", "-C", "--close-from", "-D", "--chdir", "-h", "--host", "-p", "--prompt", "-r",
      "--role", "-t", "--type", "-U", "--other-user", "-T", "--command-timeout", "-R", "--chroot",
    ],
  );
  let shell = false;
  let k = 0;
  for (; k < args.length; k++) {
    const a = args[k];
    if (a === "--") {
      k++;
      break;
    }
    if (!a.startsWith("-") || a === "-") break;
    if (a === "--login" || a === "--shell") {
      shell = true;
      continue;
    }
    if (a.startsWith("--")) {
      if (!a.includes("=") && values.has(a)) k++;
      continue;
    }
    if (values.has(a)) {
      k++;
      continue;
    }
    const w = walkCluster(a, doas ? "uC" : "ugCDhprtUTR");
    if (/[is]/.test(w.chars.replace(/[ugCDhprtUTR].*$/, ""))) shell = true;
    if (w.consumesNext) k++;
  }
  const command = args.slice(k);
  if (command.length === 0) return shell;
  return shell ? interactiveProgram(command.join(" "), depth + 1) : bareWords(command, depth, true);
}

/** chroot/unshare/nsenter: with no command they run an interactive $SHELL. */
function newShellRule(args: string[], depth: number, values: Set<string>, rootOperand: boolean): Verdict {
  let k = skipOptions(args, 0, values);
  if (rootOperand) k++;
  const command = args.slice(k);
  if (command.length === 0) return true;
  return bareWords(command, depth, true);
}

const DOCKER_GLOBAL_VALUES = new Set(["-H", "--host", "--context", "-c", "--config", "-l", "--log-level"]);
const DOCKER_RUN_VALUES = new Set([
  "-e", "--env", "-v", "--volume", "-w", "--workdir", "-u", "--user", "--name", "-p", "--publish", "--network", "--net",
  "--env-file", "-l", "--label", "--mount", "--add-host", "--cpus", "-m", "--memory", "--platform", "-h", "--hostname",
  "--pull", "--restart", "--device", "--cap-add", "--cap-drop", "--security-opt", "--tmpfs", "--ulimit", "--log-driver",
  "--log-opt", "--ipc", "--pid", "--dns", "--gpus", "--shm-size", "--stop-signal", "--detach-keys", "-a", "--attach",
  "--index", "--cidfile", "--group-add", "--runtime", "--user-ns", "--userns", "--expose", "--link", "--volumes-from",
]);

/** `docker run|exec|start` with stdin attached: what runs in the container reads BashInput. */
function dockerRule(args: string[], depth: number, compose: boolean): Verdict {
  let k = skipOptions(args, 0, compose ? new Set(["-f", "--file", "-p", "--project-name", "--profile", "--env-file", "--project-directory", "--ansi", "--progress"]) : DOCKER_GLOBAL_VALUES);
  let sub = args[k++];
  if (!compose && sub === "container") sub = args[k++];
  if (!compose && sub === "compose") return dockerRule(args.slice(k), depth, true);
  if (sub === "attach") return true;
  if (sub !== "run" && sub !== "exec" && (compose || sub !== "start")) return null;
  // compose run/exec attach stdin by default; docker needs -i.
  let interactive = compose;
  let entrypoint: string | undefined;
  for (; k < args.length; k++) {
    const a = args[k];
    if (a === "--") {
      k++;
      break;
    }
    if (!a.startsWith("-") || a === "-") break;
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const flag = eq === -1 ? a : a.slice(0, eq);
    const inline = eq === -1 ? undefined : a.slice(eq + 1);
    if (flag === "--detach" || flag === "-d") return null;
    if (flag === "--interactive") {
      interactive = inline !== "false";
      continue;
    }
    if (flag === "--entrypoint") {
      entrypoint = inline ?? args[++k];
      continue;
    }
    if (DOCKER_RUN_VALUES.has(flag)) {
      if (inline === undefined) k++;
      continue;
    }
    if (!a.startsWith("--")) {
      const w = walkCluster(a, "evwuplmha");
      if (w.chars.includes("d")) return null;
      if (w.chars.includes("i")) interactive = true;
      if (w.consumesNext) k++;
    }
  }
  if (!interactive) return null;
  if (sub === "start") return true;
  const command = args.slice(k + 1);
  const full = entrypoint ? [entrypoint, ...command] : command;
  // No command: the image's default, often a shell (`docker run -it ubuntu`).
  // A compose service's default is its app, and exec requires a command.
  if (full.length === 0) return !compose && sub === "run";
  return bareWords(full, depth, true);
}

function kubectlRule(args: string[], depth: number): Verdict {
  const k = skipOptions(args, 0, new Set(["-n", "--namespace", "--context", "--kubeconfig", "-s", "--server", "--cluster", "--user"]));
  const sub = args[k];
  if (!["exec", "attach", "run", "debug"].includes(sub)) return null;
  const dd = args.indexOf("--");
  const opts = dd === -1 ? args.slice(k + 1) : args.slice(k + 1, dd);
  const interactive = opts.some((a) =>
    a === "--stdin" || a === "--stdin=true" || (a.startsWith("-") && !a.startsWith("--") && a.slice(1).includes("i"))
  );
  if (!interactive) return null;
  if (sub === "attach") return true;
  const command = dd === -1 ? [] : args.slice(dd + 1);
  if (command.length === 0) return true;
  return bareWords(command, depth, true);
}

function nixRule(name: string, args: string[], depth: number): Verdict {
  if (name === "nix") {
    if (args[0] !== "develop" && args[0] !== "shell") return null;
    args = args.slice(1);
  }
  const codeFlags = name === "nix" ? ["-c", "--command"] : ["--run", "--command"];
  for (let k = 0; k < args.length; k++) {
    if (codeFlags.includes(args[k])) {
      return name === "nix" ? bareWords(args.slice(k + 1), depth, true) : interactiveProgram(args[k + 1] ?? "", depth + 1);
    }
  }
  return true;
}

/** Input lines become arguments of a command (`xargs rm`), unless the arguments come from elsewhere. */
function xargsRule(args: string[], fed: boolean): Verdict {
  if (args.some((a) => a === "-a" || a.startsWith("--arg-file") || /^-a./.test(a) || a === ":::" || a === "::::")) return null;
  return fed;
}

/** awk turning input lines into commands: system(), `| getline` or a pipe to a computed command. */
function awkRule(args: string[], fed: boolean): Verdict {
  const values = new Set(["-F", "-v", "-W", "--field-separator", "--assign"]);
  let k = 0;
  for (; k < args.length; k++) {
    const a = args[k];
    if (a === "--") {
      k++;
      break;
    }
    if (!a.startsWith("-") || a === "-") break;
    // A program file cannot be read from here; the command is still reviewed.
    if (a === "-f" || a.startsWith("--file") || /^-f./.test(a)) return null;
    if (values.has(a)) k++;
  }
  const program = args[k] ?? "";
  if (args.length > k + 1 || !fed) return null;
  return /\bsystem\s*\(|\|\s*getline|print[f]?[^;}]*\|\s*[^\s"]/.test(program);
}

interface Wrapper {
  values?: string[];
  /** Operands before the command (timeout's duration). */
  positional?: number;
  /** Flags after which it runs nothing (command -v). */
  stop?: string[];
}

const WRAPPERS: Record<string, Wrapper> = {
  env: { values: ["-u", "--unset", "-C", "--chdir"] },
  exec: { values: ["-a"] },
  nohup: {},
  setsid: {},
  unbuffer: {},
  builtin: {},
  coproc: {},
  chronic: {},
  firejail: {},
  time: { values: ["-f", "--format", "-o", "--output"] },
  stdbuf: { values: ["-i", "-o", "-e"] },
  timeout: { values: ["-k", "--kill-after", "-s", "--signal"], positional: 1 },
  nice: { values: ["-n", "--adjustment"] },
  ionice: { values: ["-c", "--class", "-n", "--classdata"], stop: ["-p", "--pid", "-P", "--pgid", "-u", "--uid"] },
  command: { stop: ["-v", "-V"] },
  strace: { values: ["-o", "-e", "-s", "-u", "-E", "-a", "-b", "-I", "-O", "-P", "-S", "-X"], stop: ["-p"] },
  ltrace: { values: ["-o", "-e", "-s", "-u", "-a", "-n", "-l", "-x"], stop: ["-p"] },
  taskset: { positional: 1, stop: ["-p", "--pid"] },
  chrt: { positional: 1, stop: ["-p", "--pid"] },
  rlwrap: { values: ["-f", "--file", "-H", "--history-filename", "-l", "--logfile", "-p", "-P", "-q", "-s", "-S", "-t", "-w", "-z", "-C", "-D", "-g", "-e", "-O"] },
  npx: { values: ["-p", "--package", "-c", "--call", "-w", "--workspace"] },
  bunx: { values: ["-p", "--package"] },
  pnpx: {},
  uvx: { values: ["--from", "--with", "--python", "-p"] },
};

/** `<tool> <subcommand> <command...>`: package-manager and env runners. */
const SUB_WRAPPERS: Record<string, { subs: string[]; values?: string[] }> = {
  uv: { subs: ["run"], values: ["--with", "--python", "-p", "--project", "--directory", "--env-file", "--extra", "--group", "--package", "--index", "-w", "--with-requirements"] },
  poetry: { subs: ["run"] },
  pipenv: { subs: ["run"] },
  pdm: { subs: ["run"] },
  hatch: { subs: ["run"] },
  rye: { subs: ["run"] },
  conda: { subs: ["run"], values: ["-n", "--name", "-p", "--prefix", "--cwd"] },
  mamba: { subs: ["run"], values: ["-n", "--name", "-p", "--prefix", "--cwd"] },
  micromamba: { subs: ["run"], values: ["-n", "--name", "-p", "--prefix", "--cwd"] },
  pipx: { subs: ["run"], values: ["--spec", "--python"] },
  npm: { subs: ["exec", "x"], values: ["-p", "--package", "-c", "--call", "-w", "--workspace"] },
  pnpm: { subs: ["exec", "dlx"], values: ["--filter", "-C", "--dir", "--package"] },
  yarn: { subs: ["exec", "dlx"], values: ["-p", "--package"] },
  bundle: { subs: ["exec"] },
  mise: { subs: ["exec", "x"] },
  asdf: { subs: ["exec"] },
};

function wrapped(name: string, w: Wrapper, args: string[], depth: number, fed: boolean): Hit {
  let k = 0;
  for (; k < args.length; k++) {
    const a = args[k];
    if (a === "--") {
      k++;
      break;
    }
    if (!a.startsWith("-") || a === "-") break;
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const flag = eq === -1 ? a : a.slice(0, eq);
    if (w.stop?.includes(flag)) return null;
    // env -S splits its argument into a command line of its own.
    if (name === "env" && (flag === "-S" || flag === "--split-string")) {
      const payload = eq === -1 ? args[k + 1] ?? "" : a.slice(eq + 1);
      const restAt = eq === -1 ? k + 2 : k + 1;
      return interactiveProgram([payload, ...args.slice(restAt)].join(" "), depth + 1);
    }
    if (w.values?.includes(flag) && eq === -1) k++;
  }
  k += w.positional ?? 0;
  const rest = args.slice(k);
  return rest.length ? bareWords(rest, depth, fed) : null;
}

const PROGRAM_RULES: Record<string, (args: string[], depth: number, fed: boolean, name: string) => Verdict> = {
  deno: (args) => {
    const sub = args.find((a) => !a.startsWith("-"));
    return sub === undefined || sub === "repl";
  },
  bun: (args) => args.find((a) => !a.startsWith("-")) === "repl",
  ssh: (args, depth) => sshRule(args, depth),
  nc: (args) => netcatRule(args),
  ncat: (args) => netcatRule(args),
  netcat: (args) => netcatRule(args),
  socat: (args) => socatRule(args),
  sftp: (args) => !args.some((a) => a === "-b" || /^-b./.test(a)),
  sudo: (args, depth) => sudoRule(args, depth, false),
  doas: (args, depth) => sudoRule(args, depth, true),
  chroot: (args, depth) => newShellRule(args, depth, new Set(), true),
  unshare: (args, depth) => newShellRule(args, depth, new Set(["-S", "--setuid", "-G", "--setgid", "-R", "--root", "-w", "--wd"]), false),
  nsenter: (args, depth) => newShellRule(args, depth, new Set(["-t", "--target", "-S", "--setuid", "-G", "--setgid"]), false),
  docker: (args, depth) => dockerRule(args, depth, false),
  podman: (args, depth) => dockerRule(args, depth, false),
  nerdctl: (args, depth) => dockerRule(args, depth, false),
  "docker-compose": (args, depth) => dockerRule(args, depth, true),
  "podman-compose": (args, depth) => dockerRule(args, depth, true),
  kubectl: (args, depth) => kubectlRule(args, depth),
  oc: (args, depth) => kubectlRule(args, depth),
  nix: (args, depth) => nixRule("nix", args, depth),
  "nix-shell": (args, depth) => nixRule("nix-shell", args, depth),
  xargs: (args, _d, fed) => xargsRule(args, fed),
  parallel: (args, _d, fed) => xargsRule(args, fed),
  awk: (args, _d, fed) => awkRule(args, fed),
  gawk: (args, _d, fed) => awkRule(args, fed),
  mawk: (args, _d, fed) => awkRule(args, fed),
  nawk: (args, _d, fed) => awkRule(args, fed),
  source: (args) => args.length === 0 || STDIN_PATHS.has(args[0]) || args[0] === "-",
  ".": (args) => args.length === 0 || STDIN_PATHS.has(args[0]) || args[0] === "-",
};

const SPECS: Array<[RegExp, Spec]> = [
  [/^(sh|bash|dash|zsh|ksh|mksh|pdksh|oksh|ash|yash|fish|tcsh|csh|rbash|xonsh|elvish|nu)$/, SHELL],
  [/^(python|pypy|ipython|bpython|ptpython|ptipython)[\d.]*$/, PYTHON],
  [/^(node|nodejs)$/, NODE],
  [/^(ts-node|tsx|coffee)$/, TS_NODE],
  [/^(ruby|jruby)[\d.]*$/, RUBY],
  [/^perl[\d.]*$/, PERL],
  [/^php[\d.]*$/, PHP],
  [/^(lua[\d.]*|luajit)$/, LUA],
  [/^R$/, R_SPEC],
  [/^julia$/, JULIA],
  [/^psql$/, PSQL],
  [/^(mysql|mariadb)$/, MYSQL],
  [/^sqlite3?$/, SQLITE],
  [/^duckdb$/, DUCKDB],
  [/^(redis|valkey|keydb)-cli$/, REDIS],
  [/^(mongo|mongosh)$/, MONGO],
  [/^su$/, SU],
  [/^script$/, SCRIPT],
  [/^ghci$/, GHCI],
  [/^gdb$/, GDB],
  [/^lldb$/, LLDB],
  [/^(tclsh|wish|jimsh)[\d.]*$/, TCL],
  [/^expect$/, EXPECT],
  [/^lftp$/, LFTP],
  [/^(clj|clojure|scala|sbt|erl|lein|racket|guile|sbcl|ocaml|utop|swipl|gforth|bc|dc)$/, REPL_WITHOUT_OPERAND],
];

/** The offending program of one simple command, or null. `fed`: its stdin is BashInput's pipe. */
function bareWords(words: string[], depth: number, fed: boolean): Hit {
  let i = 0;
  while (i < words.length && (ASSIGNMENT.test(words[i]) || KEYWORDS.has(words[i]))) i++;
  if (i >= words.length) return null;
  const raw = words[i];
  const args = words.slice(i + 1);
  if (/^\$\{?(SHELL|BASH|0)\}?$/.test(raw)) return raw;
  const name = base(raw);
  for (let j = i; j < words.length - 1; j++) {
    const w = base(words[j]);
    for (const [re, subs] of REPL_SUBCOMMANDS) if (re.test(w) && subs.has(words[j + 1])) return `${w} ${words[j + 1]}`;
  }
  if (ALWAYS_BARE.has(name)) return name;
  if (name === "busybox" || name === "toybox") return args.length ? bareWords(args, depth, fed) : null;
  const w = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : undefined;
  if (w) return wrapped(name, w, args, depth, fed);
  const sw = Object.hasOwn(SUB_WRAPPERS, name) ? SUB_WRAPPERS[name] : undefined;
  if (sw) {
    const k = skipOptions(args, 0, new Set(sw.values ?? []));
    if (!sw.subs.includes(args[k])) return null;
    let rest = args.slice(skipOptions(args, k + 1, new Set(sw.values ?? [])));
    const dd = rest.indexOf("--");
    if ((name === "mise" || name === "asdf") && dd !== -1) rest = rest.slice(dd + 1);
    return rest.length ? bareWords(rest, depth, fed) : null;
  }
  const rule = Object.hasOwn(PROGRAM_RULES, name) ? PROGRAM_RULES[name] : undefined;
  const spec = rule ? undefined : SPECS.find(([re]) => re.test(name))?.[1];
  if (!rule && !spec) return null;
  const v = rule ? rule(args, depth, fed, name) : parseSpec(spec!, args, depth);
  if (v === true) return name;
  return typeof v === "string" ? v : null;
}

/**
 * The program in `command` that would read commands from BashInput (a bare
 * shell or REPL, or a loop that runs its input), or null when there is none.
 */
export function interactiveProgram(command: string, depth = 0): Hit {
  if (depth > MAX_NESTING) return null;
  const segs = shellSegments(command);
  let reads = false;
  let runs: string | null = null;
  for (let s = 0; s < segs.length; s++) {
    const seg = segs[s];
    let i = 0;
    while (i < seg.words.length && (ASSIGNMENT.test(seg.words[i]) || KEYWORDS.has(seg.words[i]))) i++;
    const raw = seg.words[i] ?? "";
    const name = base(raw);
    if (READERS.has(name)) reads = true;
    // What a read loop could run its line with: eval, source, a bare `$line`,
    // or any program handed a `$variable` as code (`sh -c "$l"`).
    if (["eval", "source", "."].includes(name) || raw.startsWith("$")) runs ??= raw;
    else if (seg.words.slice(i + 1).some((w) => w.startsWith("$")) && name && interactiveName(name)) runs ??= name;
    if (seg.stdin) continue;
    // A pipe from `cat`/`tee` without files passes BashInput straight through.
    const prev = s > 0 ? segs[s - 1] : undefined;
    const passthrough = prev !== undefined && ["cat", "tee"].includes(base(prev.words[0] ?? "")) &&
      !prev.words.slice(1).some((w) => !w.startsWith("-"));
    const fed = !seg.piped || passthrough;
    const hit = bareWords(seg.words, depth, fed);
    if (hit) return hit;
  }
  if (reads && runs) return `read + ${runs}`;
  return null;
}

function interactiveName(name: string): boolean {
  return SPECS.some(([re, spec]) => re.test(name) && (spec === SHELL || spec === PYTHON || spec === NODE || spec === RUBY || spec === PERL || spec === PHP));
}

/** A trailing unescaped backslash: the line continues in the next write. */
export function endsInContinuation(text: string): boolean {
  const m = text.replace(/\r?\n$/, "").match(/\\+$/);
  return m !== null && m[0].length % 2 === 1;
}

function refuseInteractive(program: string): string {
  return `Error: BashStart does not start an interactive shell or REPL (\`${program}\` would read commands from ` +
    `BashInput, and a command typed into it piece by piece is never checked as a whole). Use Bash for shell ` +
    `commands (each is checked as a whole), or give the program its script or command (for example ` +
    `\`python3 script.py\`, \`psql -c "..."\`, \`sh -c "..."\`). BashStart is for programs: servers, watchers, test ` +
    `runs, and CLIs whose prompts you answer.`;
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
      "to behave differently. BashStart does not start an interactive shell or REPL (bash, python, node, psql, " +
      "ssh, ... with no script or command): run shell commands with Bash, and give an interpreter its script or " +
      "command.",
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
      const interactive = interactiveProgram(args.command);
      if (interactive) return refuseInteractive(interactive);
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
            max_buffer_bytes: BG_MAX_BUFFER_BYTES,
            limits: [
              // shared: refused without counts, which would tell one session
              // how many processes the other sessions on this server run.
              { prefix: BG_PREFIX, max: BG_MAX_TOTAL, shared: true },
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
        // A turn aborted while the process was starting: watchTurnAbort's
        // stopPrefix may have run before it was registered, so stop it here.
        if (ctx.signal?.aborted) {
          await backend.stop(rid).catch(() => {});
          return `Process ${id}: the turn was cancelled; its processes are being stopped.`;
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
      "Write text to the standard input of a process started with BashStart (answer a prompt it is " +
      "waiting on), then return the output it produces within wait_seconds. A newline is appended unless the text already " +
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
      if (endsInContinuation(text)) {
        return "Error: the text ends in a line continuation (a trailing backslash). Send each input line whole; " +
          "a command split across BashInput calls is never checked as a whole.";
      }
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
