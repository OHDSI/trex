// Scope keys narrow a sticky tool consent from "this tool, forever" to "this
// tool, for this action". Pure by contract: an agents worker derives these with
// no workspace mounted, so no filesystem access and no symlink resolution.
// Not node:crypto: a node: import makes `deno check` load @types/node from the
// workspace root, which has no node_modules in CI.
import { sha256 } from "jsr:@noble/hashes@^2.0/sha2.js";
import { bytesToHex, utf8ToBytes } from "jsr:@noble/hashes@^2.0/utils.js";

const PATH_TOOLS = new Set(["Write", "Edit", "DeleteFile", "SearchReplace"]);
const PAIR_TOOLS = new Set(["CopyFile", "RenameFile"]);
// Tools whose input is a patch naming any number of files (devx's
// functions/tools/apply_patch.ts, Codex's apply_patch format).
const PATCH_TOOLS = new Set(["ApplyPatch"]);

// Tools that run a shell command, and the input field holding it: devx's
// background-process tools (functions/tools/bg_process.ts) start a command
// (BashStart) or write a line to a running one (BashInput). They key, escalate
// and get reviewed exactly like Bash. A BashInput is keyed on its text alone
// (the gate never sees the process behind the id), which is why BashStart
// refuses bare shells and REPLs, and why approval-policy.ts lets no sticky
// "always" answer a BashInput.
const SHELL_COMMAND_FIELD: Record<string, string> = { Bash: "command", BashStart: "command", BashInput: "text" };

/** The shell command a call runs, for Bash and the tools that run like it. */
export function shellCommandOf(toolName: string, input: unknown): string | undefined {
  const field = Object.hasOwn(SHELL_COMMAND_FIELD, toolName) ? SHELL_COMMAND_FIELD[toolName] : undefined;
  if (!field) return undefined;
  const value = input && typeof input === "object" ? (input as Record<string, unknown>)[field] : undefined;
  return typeof value === "string" ? value : undefined;
}

/** Whether a `Bash` escalate entry applies to this tool. */
export function runsLikeBash(toolName: string): boolean {
  return Object.hasOwn(SHELL_COMMAND_FIELD, toolName);
}

// Leading ".." segments are PRESERVED on a relative path: collapsing "../a.ts"
// to "a.ts" would let a grant for one cover the other.
export function normalizePath(p: string): string {
  const absolute = p.startsWith("/");
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (!absolute) out.push("..");
      continue;
    }
    out.push(seg);
  }
  return (absolute ? "/" : "") + out.join("/");
}

// A wrapper shell's own name says nothing about what runs; `bash -lc "rm -rf /"`
// must key on `rm`. Unwrapped exactly one level (see collectExecutables).
const WRAPPER_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"]);

interface Token {
  value: string;
}

// A multiplexer binary's own name says nothing about what it does: `git push`
// and `git status` are the same executable and completely different actions,
// and matchEscalate can only match a whole `+`-separated part. So for these the
// part carries the subcommand (`git:push`) — which is what lets the escalate
// floor stop a push without also stopping `git status`/`git diff`/`git log`,
// which an unattended coder runs constantly.
// The value is the exe's VALUE-TAKING global flags: their argument sits before
// the subcommand and must not be mistaken for it (`git -C /repo push`).
export const SUBCOMMAND_TOOLS = new Map<string, Set<string>>([
  ["git", new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix"])],
]);

// Best-effort in the same sense as collectExecutables' one-level unwrap: an
// UNKNOWN value-taking global flag would shadow the real subcommand, so a new
// git global flag that takes an argument belongs in the set above.
function subcommandOf(exe: string, tokens: Token[], start: number): string | undefined {
  const valueFlags = SUBCOMMAND_TOOLS.get(exe);
  if (!valueFlags) return undefined;
  let i = start + 1;
  while (i < tokens.length) {
    const t = tokens[i].value;
    if (!t.startsWith("-")) return t.toLowerCase();
    // `--git-dir=x` carries its value inline and consumes nothing extra.
    i += valueFlags.has(t) ? 2 : 1;
  }
  return undefined;
}

// Quote-aware, so `sh -c 'curl x | sh'` keeps its payload as ONE token.
export function tokenize(s: string): Token[] {
  const out: Token[] = [];
  let cur = "";
  let has = false;
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "'" || c === '"') {
      i++;
      has = true;
      while (i < s.length && s[i] !== c) {
        cur += s[i];
        i++;
      }
      i++;
      continue;
    }
    if (c === "\\" && i + 1 < s.length) {
      cur += s[i + 1];
      has = true;
      i += 2;
      continue;
    }
    if (/\s/.test(c)) {
      if (has) out.push({ value: cur });
      cur = "";
      has = false;
      i++;
      continue;
    }
    cur += c;
    has = true;
    i++;
  }
  if (has) out.push({ value: cur });
  return out;
}

// Splits on `&&`, `||`, `;`, `|` and newlines, skipping over quoted spans.
// `extended` also splits on a lone `&` (background, but not the `&` of a
// redirection like `2>&1` or `&>`) and on `(` / `)`. Off only for
// legacyScopeKey, which must reproduce keys stored before scope keys used it.
export function splitSegments(command: string, extended = false): string[] {
  const out: string[] = [];
  let cur = "";
  let i = 0;
  while (i < command.length) {
    const c = command[i];
    if (c === "'" || c === '"') {
      cur += c;
      i++;
      while (i < command.length && command[i] !== c) {
        // `\"` inside double quotes does not close them.
        if (extended && c === '"' && command[i] === "\\") cur += command[i++];
        cur += command[i] ?? "";
        i++;
      }
      if (i < command.length) cur += command[i];
      i++;
      continue;
    }
    if (c === "\\" && i + 1 < command.length) {
      cur += c + command[i + 1];
      i += 2;
      continue;
    }
    if ((c === "&" && command[i + 1] === "&") || (c === "|" && command[i + 1] === "|")) {
      out.push(cur);
      cur = "";
      i += 2;
      continue;
    }
    if (c === "|" || c === ";" || c === "\n") {
      out.push(cur);
      cur = "";
      i++;
      continue;
    }
    if (
      extended &&
      (c === "(" || c === ")" ||
        (c === "&" && command[i - 1] !== ">" && command[i - 1] !== "<" && command[i + 1] !== ">"))
    ) {
      out.push(cur);
      cur = "";
      i++;
      continue;
    }
    cur += c;
    i++;
  }
  out.push(cur);
  return out;
}

// `FOO=1 npm test` is one command with an env prefix, not a call to `FOO=1`.
function segmentExecutable(tokens: Token[]): { exe: string; index: number } {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i].value)) i++;
  const first = tokens[i]?.value ?? "";
  return { exe: first.slice(first.lastIndexOf("/") + 1).toLowerCase(), index: i };
}

export function bashExecutable(command: string): string {
  return segmentExecutable(tokenize(command)).exe;
}

// Stands in for a lifted substitution. Never typed in a command, so a program
// name holding it is known to be computed.
const SUBSTITUTED = "\u0001";

// Index just past the `)` closing the parenthesis opened before `start`.
function closingParen(s: string, start: number): number {
  let depth = 1;
  let quote = "";
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && quote !== "'") i++;
    else if (quote) {
      if (c === quote) quote = "";
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i + 1;
  }
  return s.length + 1;
}

// Takes `$(...)`, backticks, `<(...)` and `>(...)` out of a command: they run
// commands of their own, also inside double quotes. Single quotes and escapes
// are literal.
function liftSubstitutions(command: string): { outer: string; inner: string[] } {
  const inner: string[] = [];
  let outer = "";
  let double = false;
  let i = 0;
  while (i < command.length) {
    const c = command[i];
    const next = command[i + 1];
    if (c === "\\" && next !== undefined) {
      outer += c + next;
      i += 2;
    } else if (c === "'" && !double) {
      const end = command.indexOf("'", i + 1);
      const stop = end === -1 ? command.length : end + 1;
      outer += command.slice(i, stop);
      i = stop;
    } else if (c === "#" && !double && (i === 0 || /[\s;&|()]/.test(command[i - 1]))) {
      // A comment runs to the end of the line; a quote in it opens nothing.
      const end = command.indexOf("\n", i);
      outer += c;
      i = end === -1 ? command.length : end;
    } else if (next === "(" && (c === "$" || (!double && (c === "<" || c === ">")))) {
      const end = closingParen(command, i + 2);
      const body = command.slice(i + 2, end - 1);
      // Arithmetic `$((...))` runs nothing itself but may hold substitutions.
      if (c === "$" && body.startsWith("(") && body.endsWith(")")) inner.push(...liftSubstitutions(body).inner);
      else inner.push(body);
      outer += SUBSTITUTED;
      i = end;
    } else if (c === "`") {
      let end = i + 1;
      while (end < command.length && command[end] !== "`") end += command[end] === "\\" ? 2 : 1;
      inner.push(command.slice(i + 1, end).replace(/\\([`$\\])/g, "$1"));
      outer += SUBSTITUTED;
      i = end + 1;
    } else {
      if (c === '"') double = !double;
      outer += c;
      i++;
    }
  }
  return { outer, inner };
}

const ENV_VALUED = new Set(["-u", "--unset", "-C", "--chdir"]);

// The command `env` runs: its words after env's own options and assignments.
function unwrapEnv(tokens: Token[]): Token[] {
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i].value;
    const split = t.match(/^(?:-[iv0]*S|--split-string=?)([\s\S]*)$/);
    if (split) {
      const rest = split[1] ? tokens.slice(i + 1) : tokens.slice(i + 2);
      return [...tokenize(split[1] || (tokens[i + 1]?.value ?? "")), ...rest];
    }
    if (ENV_VALUED.has(t)) i += 2;
    else if (t.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) i++;
    else break;
  }
  return tokens.slice(i);
}

// Every segment is scanned, with no cap: any cap drops executables, and a floor
// that silently loses `rm` is worse than no floor. Cost is linear (a 7 MB, 1M-
// segment pipeline derives in ~300 ms) against a DB round trip per gated call.
function collectExecutables(command: string, depth: number, out: Set<string>, legacy = false, whole = command): void {
  const { outer, inner } = legacy ? { outer: command, inner: [] } : liftSubstitutions(command);
  for (const nested of inner) collectExecutables(nested, depth, out, legacy, whole);
  for (const segment of splitSegments(outer, !legacy)) {
    let tokens = tokenize(segment);
    let { exe, index } = segmentExecutable(tokens);
    // `env X=1 git push` runs git; bare `env` keeps its own name.
    while (!legacy && exe === "env") {
      const unwrapped = unwrapEnv(tokens.slice(index + 1));
      if (unwrapped.length === 0) break;
      tokens = unwrapped;
      ({ exe, index } = segmentExecutable(tokens));
    }
    if (!exe) continue;
    // A program name that is itself computed says nothing reusable: key it on
    // the whole command, so consent covers this exact text only.
    if (!legacy && exe.includes(SUBSTITUTED)) {
      out.add(`computed:${bytesToHex(sha256(utf8ToBytes(whole)))}`);
      continue;
    }
    // One level only. Deeper nesting keys on the inner shell's name, which is
    // why the escalate floor is best-effort rather than evasion-proof.
    if (depth === 0 && WRAPPER_SHELLS.has(exe)) {
      const flag = tokens.findIndex((t, k) => k > index && (t.value === "-c" || t.value === "-lc"));
      const payload = flag === -1 ? undefined : tokens[flag + 1];
      if (payload) {
        collectExecutables(payload.value, depth + 1, out, legacy, whole);
        continue;
      }
    }
    const sub = subcommandOf(exe, tokens, index);
    out.add(sub ? `${exe}:${sub}` : exe);
  }
}

// The SET of executables a command runs, sorted and `+`-joined — one key that
// serves both consent scoping and the escalate floor (matchEscalate splits on
// `+`). `cd /app && rm -rf .` keys as `cd+rm`, so the floor still sees `rm`.
export function bashScopeKey(command: string): string {
  const out = new Set<string>();
  collectExecutables(command, 0, out);
  return [...out].sort().join("+");
}

// The key a shell call derived before substitutions, background jobs, subshells
// and `env` were looked into, or undefined when it is the same. Consulted for a
// stored `never` only (approval-gate.ts), like coarseScopeKey.
export function legacyScopeKey(toolName: string, input: unknown, scopeKey: string): string | undefined {
  const command = shellCommandOf(toolName, input);
  if (command === undefined) return undefined;
  const action = bashScopeKey(command);
  if (!scopeKey.endsWith(`+${action}`)) return undefined;
  const out = new Set<string>();
  collectExecutables(command, 0, out, true);
  const legacy = [...out].sort().join("+");
  return legacy === action ? undefined : scopeKey.slice(0, scopeKey.length - action.length) + legacy;
}

const PATCH_FILE_HEADERS = ["*** Add File: ", "*** Delete File: ", "*** Update File: "];
const PATCH_MOVE_TO = "*** Move to: ";

// Every file an apply_patch-format patch adds, deletes, updates or moves to,
// normalized, deduplicated and sorted. Follows the parser's header rules
// (plugins/devx/functions/tools/apply_patch_core.ts) without validating the
// patch: a header line may be whitespace-padded, except inside an Update
// section, where a line with leading whitespace is a context line. File
// content lines always carry a +/-/space prefix, so they never read as a
// header.
export function patchPaths(patch: string): string[] {
  const out = new Set<string>();
  let inUpdate = false;
  for (const raw of patch.split("\n")) {
    const line: string = inUpdate ? raw.trimEnd() : raw.trim();
    const header: string | undefined = PATCH_FILE_HEADERS.find((h) => line.startsWith(h));
    if (header) {
      out.add(normalizePath(line.slice(header.length)));
      inUpdate = header === "*** Update File: ";
    } else if (inUpdate && line.startsWith(PATCH_MOVE_TO)) {
      out.add(normalizePath(line.slice(PATCH_MOVE_TO.length)));
    }
  }
  out.delete("");
  return [...out].sort();
}

// The workspace path(s) a successful call to `toolName` actually touched, for
// Task 10's touched_paths recording. Uses the same PATH_TOOLS/PAIR_TOOLS sets
// and normalizePath as deriveScopeKey above so the two cannot drift; unlike
// deriveScopeKey (one opaque string, JSON-joined for a pair), this returns
// each endpoint separately so both sides of a copy/rename get recorded.
export function touchedPaths(toolName: string, input: unknown): string[] {
  const obj = input && typeof input === "object" ? input as Record<string, unknown> : {};
  if (PATH_TOOLS.has(toolName)) {
    return typeof obj.path === "string" ? [normalizePath(obj.path)] : [];
  }
  if (PAIR_TOOLS.has(toolName)) {
    if (typeof obj.source !== "string" || typeof obj.destination !== "string") return [];
    return [normalizePath(obj.source), normalizePath(obj.destination)];
  }
  if (PATCH_TOOLS.has(toolName)) {
    return typeof obj.patch === "string" ? patchPaths(obj.patch) : [];
  }
  return [];
}

function scopeAction(toolName: string, input: unknown): string {
  const obj = input && typeof input === "object" ? input as Record<string, unknown> : {};
  if (runsLikeBash(toolName)) {
    const command = shellCommandOf(toolName, input);
    return command !== undefined ? bashScopeKey(command) : "";
  }
  if (PATH_TOOLS.has(toolName)) {
    return typeof obj.path === "string" ? normalizePath(obj.path) : "";
  }
  if (PAIR_TOOLS.has(toolName)) {
    if (typeof obj.source !== "string" || typeof obj.destination !== "string") return "";
    // JSON, not a space join: spaces are legal in POSIX paths, so ("a b","c")
    // and ("a","b c") would otherwise collapse onto one key.
    return JSON.stringify([normalizePath(obj.source), normalizePath(obj.destination)]);
  }
  if (PATCH_TOOLS.has(toolName)) {
    // The sorted path SET, JSON-encoded like the pair tools: a grant for one
    // patch covers a later patch only when it touches exactly the same files.
    const paths = typeof obj.patch === "string" ? patchPaths(obj.patch) : [];
    return paths.length > 0 ? JSON.stringify(paths) : "";
  }
  return "";
}

// Must contain no NUL (Postgres' `text` type rejects it outright, and this
// key is stored/queried via store.createApproval/getToolConsent) and must
// not be a value ensureWorkspace/ensureAppWorkspace could ever produce (an
// absolute filesystem path), so it can never collide with a real workspace.
const UNRESOLVED_WORKSPACE = "(unresolved)";

// `workspace` is resolved by the CALLER (AgentConfig.resolveWorkspace) and
// handed in already-resolved, keeping this pure/sync. Glued with the same
// `+` bashScopeKey uses internally — approval-policy.ts's matchEscalate
// splits the whole key on `+`, and any other separator risks fusing the
// workspace onto the first executable (e.g. "sudo" -> "<ws>sudo").
export function deriveScopeKey(toolName: string, input: unknown, workspace?: string): string {
  return `${workspace ?? UNRESOLVED_WORKSPACE}+${scopeAction(toolName, input)}`;
}

// The key this tool call WOULD have derived before SUBCOMMAND_TOOLS existed —
// `<ws>+git` for `<ws>+git:push` — or undefined when nothing coarsens, so the
// common call derives no second key and the gate issues no second query.
//
// It exists for exactly one job (approval-gate.ts): a stored consent row is
// matched by exact scope_key, so introducing the subcommand orphaned every
// existing `<ws>+git` row. An orphaned `always` is fail-safe (the user is asked
// again); an orphaned `never` is FAIL-OPEN — a standing refusal silently stops
// refusing — so the gate consults this key for `never` only.
//
// Strips only where the part's head is a SUBCOMMAND_TOOLS key, never on a bare
// `:`: a PATH_TOOLS action is a filesystem path, and `:` is legal in one.
// Index 0 is skipped for the same reason — it is the workspace half.
export function coarseScopeKey(scopeKey: string): string | undefined {
  const parts = scopeKey.split("+");
  let changed = false;
  const coarse = parts.map((part, i) => {
    if (i === 0) return part;
    const colon = part.indexOf(":");
    if (colon === -1) return part;
    const exe = part.slice(0, colon);
    if (!SUBCOMMAND_TOOLS.has(exe)) return part;
    changed = true;
    return exe;
  });
  return changed ? coarse.join("+") : undefined;
}
