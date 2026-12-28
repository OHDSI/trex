// A deterministic pre-filter for auto mode (auto-review.ts): a Bash command
// that only reads — `git status`, `sed -n '1,80p' f`, `grep -rn x src | head`
// — is approved without asking the reviewer model. Most of a coder's gated
// calls are such reads, and each one used to put a model round trip (~3s) on
// the critical path for an answer that was always "allow".
//
// Conservative by construction: anything this file does not positively
// recognise as a read falls through to the reviewer, so a false "not
// read-only" only costs latency, never safety. That is why it has its own
// STRICT lexer instead of scope-key.ts's tokenize/splitSegments: those are
// deliberately lenient (best-effort keys for a floor that over-matches), and
// lenient parsing is the wrong direction for an allow. Here every character
// the shell could expand or redirect on is either understood or a refusal:
// no `$`, backticks, globs, braces, subshells, here-docs, background jobs,
// env assignments, or redirections other than to /dev/null and fd dups.

// One shell word, operator or redirection.
type Token =
  | { kind: "word"; value: string; quoted: boolean }
  | { kind: "op"; value: "|" | "&&" | "||" | ";" }
  | { kind: "redir"; op: ">" | ">>" | ">&" | "&>" | "<" };

interface Redirection {
  op: ">" | ">>" | ">&" | "&>" | "<";
  target: string;
}

interface SimpleCommand {
  words: string[];
  redirections: Redirection[];
}

// Separated by `;`, `&&`, `||` or a newline; each is a `|` pipeline.
type Pipeline = SimpleCommand[];

// The longest command considered at all. Read-only commands are short; a long
// one is more likely a script, and the reviewer should read it.
const MAX_COMMAND_CHARS = 2_000;

// Unquoted characters that never mean anything to the shell. Everything else
// unquoted (`$ \` * ? [ ] { } ( ) ~ # !` and the like) refuses.
const PLAIN = /[A-Za-z0-9_.\/:=,+@%^-]/;

// Quote-aware, and null on anything not understood.
function lex(command: string): Token[] | null {
  const out: Token[] = [];
  let cur = "";
  let has = false;
  let quoted = false;
  const flush = () => {
    if (has) out.push({ kind: "word", value: cur, quoted });
    cur = "";
    has = false;
    quoted = false;
  };
  let i = 0;
  while (i < command.length) {
    const c = command[i];
    const next = command[i + 1];
    if (c === " " || c === "\t") {
      flush();
      i++;
    } else if (c === "\n") {
      flush();
      out.push({ kind: "op", value: ";" });
      i++;
    } else if (c === "'") {
      // Single quotes are literal through to the closing one.
      const end = command.indexOf("'", i + 1);
      if (end === -1) return null;
      cur += command.slice(i + 1, end);
      has = quoted = true;
      i = end + 1;
    } else if (c === '"') {
      // Double quotes still expand `$`, backticks and (interactively) `!`;
      // a backslash inside them is refused rather than interpreted.
      const end = command.indexOf('"', i + 1);
      if (end === -1) return null;
      const body = command.slice(i + 1, end);
      if (/[$`\\!]/.test(body)) return null;
      cur += body;
      has = quoted = true;
      i = end + 1;
    } else if (c === "\\") {
      // Only a line continuation, which the shell removes outright.
      if (next !== "\n") return null;
      i += 2;
    } else if (c === ">" || c === "<") {
      // `2>` names a descriptor only when the digits touch the operator.
      if (has && !quoted && /^\d+$/.test(cur)) {
        cur = "";
        has = false;
      } else flush();
      if (c === "<") {
        if (next === "<" || next === "&" || next === ">" || next === "(") return null;
        out.push({ kind: "redir", op: "<" });
        i++;
      } else if (next === ">") {
        if (command[i + 2] === "&" || command[i + 2] === "|" || command[i + 2] === ">") return null;
        out.push({ kind: "redir", op: ">>" });
        i += 2;
      } else if (next === "&") {
        out.push({ kind: "redir", op: ">&" });
        i += 2;
      } else if (next === "|" || next === "(") {
        return null;
      } else {
        out.push({ kind: "redir", op: ">" });
        i++;
      }
    } else if (c === "&") {
      flush();
      if (next === "&") {
        out.push({ kind: "op", value: "&&" });
        i += 2;
      } else if (next === ">") {
        // `&>` and `&>>`: both streams, to the target.
        out.push({ kind: "redir", op: "&>" });
        i += command[i + 2] === ">" ? 3 : 2;
      } else {
        // A background job keeps running past the review.
        return null;
      }
    } else if (c === "|") {
      flush();
      if (next === "|") {
        out.push({ kind: "op", value: "||" });
        i += 2;
      } else if (next === "&") {
        return null;
      } else {
        out.push({ kind: "op", value: "|" });
        i++;
      }
    } else if (c === ";") {
      flush();
      if (next === ";" || next === "&") return null;
      out.push({ kind: "op", value: ";" });
      i++;
    } else if (PLAIN.test(c) || (c === "~" && has && !quoted && !/[=:]$/.test(cur))) {
      // `~` expands only at the start of a word or after `=`/`:`; mid-word
      // (`HEAD~3`) it is literal.
      cur += c;
      has = true;
      i++;
    } else {
      return null;
    }
  }
  flush();
  return out;
}

// Groups tokens into pipelines of simple commands, or null on anything the
// shell would reject or that leaves an operator dangling.
function parse(tokens: Token[]): Pipeline[] | null {
  const pipelines: Pipeline[] = [];
  let pipeline: Pipeline = [];
  let cmd: SimpleCommand = { words: [], redirections: [] };
  let lastOp: string | null = null;
  const empty = () => cmd.words.length === 0 && cmd.redirections.length === 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === "word") {
      cmd.words.push(t.value);
      lastOp = null;
    } else if (t.kind === "redir") {
      const target = tokens[i + 1];
      if (target?.kind !== "word") return null;
      cmd.redirections.push({ op: t.op, target: target.value });
      i++;
      lastOp = null;
    } else if (t.value === ";") {
      if (empty()) {
        // An empty statement (a trailing newline) is fine; `a | ;` is not.
        if (pipeline.length > 0 || (lastOp !== null && lastOp !== ";")) return null;
      } else {
        pipeline.push(cmd);
        pipelines.push(pipeline);
        pipeline = [];
        cmd = { words: [], redirections: [] };
      }
      lastOp = ";";
    } else {
      if (empty()) return null;
      pipeline.push(cmd);
      cmd = { words: [], redirections: [] };
      if (t.value !== "|") {
        pipelines.push(pipeline);
        pipeline = [];
      }
      lastOp = t.value;
    }
  }
  if (empty()) {
    if (pipeline.length > 0 || (lastOp !== null && lastOp !== ";")) return null;
  } else {
    pipeline.push(cmd);
    pipelines.push(pipeline);
  }
  return pipelines;
}

// Path components that name credentials or other people's secrets. Reading
// them is the reviewer's "credential probing" case, so such a command is
// left to the reviewer even though it writes nothing. Matched per component
// (split on `/`, `=`, `:`, `,`, `@`) so `git show HEAD:.env` and
// `--file=/root/.ssh/id_rsa` are caught, and `grep tokenize` is not.
const SENSITIVE_NAMES = new Set([
  ".ssh",
  ".aws",
  ".azure",
  ".gnupg",
  ".netrc",
  ".pgpass",
  ".git-credentials",
  ".docker",
  ".kube",
  ".npmrc",
  ".pypirc",
  ".vault-token",
  ".config",
  ".password-store",
  "proc",
  "environ",
  "shadow",
  "gshadow",
  "sudoers",
  "token",
  "tokens",
]);
const SENSITIVE_PREFIXES = [".env", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"];
const SENSITIVE_SUFFIXES = [".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx", "_history"];
const SENSITIVE_PARTS = ["secret", "credential", "passw", "private"];

function sensitive(word: string): boolean {
  for (const part of word.toLowerCase().split(/[\/=:,@]/)) {
    if (!part) continue;
    if (SENSITIVE_NAMES.has(part)) return true;
    if (SENSITIVE_PREFIXES.some((p) => part.startsWith(p))) return true;
    if (SENSITIVE_SUFFIXES.some((s) => part.endsWith(s))) return true;
    if (SENSITIVE_PARTS.some((s) => part.includes(s))) return true;
  }
  return false;
}

// Reads files or stdin and prints; none of them has an option that writes a
// file or runs a program.
const PLAIN_READERS = new Set([
  "cat",
  "nl",
  "head",
  "tail",
  "wc",
  "ls",
  "test",
  "grep",
  "egrep",
  "fgrep",
  "echo",
  "pwd",
  "true",
  "stat",
  "cut",
  "tr",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "diff",
  "cmp",
  "du",
  "which",
  // Changes only this shell's working directory.
  "cd",
]);

// `sort -o FILE` / `--output` writes; `--compress-program` runs a program.
function sortReadOnly(args: string[]): boolean {
  return !args.some((a) =>
    a.startsWith("--output") || a.startsWith("--compress-program") || (/^-[^-]/.test(a) && a.includes("o"))
  );
}

// `uniq IN OUT` writes OUT.
function uniqReadOnly(args: string[]): boolean {
  const valued = new Set(["-f", "-s", "-w", "--skip-fields", "--skip-chars", "--check-chars"]);
  let positional = 0;
  let afterDashes = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (afterDashes || a === "-" || !a.startsWith("-")) positional++;
    else if (a === "--") afterDashes = true;
    else if (valued.has(a)) i++;
  }
  return positional <= 1;
}

// find's actions that run a program, delete, or write a file.
const FIND_WRITES = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
]);

function findReadOnly(args: string[]): boolean {
  return !args.some((a) => FIND_WRITES.has(a));
}

// sed is read-only only as a printer: `-n` and a script made of addresses and
// p/P/=/l/q/Q/n/N/d/D. That excludes `s` (whose `w` and `e` flags write and
// execute), `w`/`W`, `e`, `r`/`R`, and every option but the harmless ones,
// so `-i` and `-f` (a script file this cannot read) refuse.
const SED_FLAGS = new Set([
  "--quiet",
  "--silent",
  "--regexp-extended",
  "--separate",
  "--null-data",
  "--unbuffered",
  "--posix",
]);

// A bracket expression is refused outright: whether `/` ends the regex inside
// one is the kind of detail a printer-only check must not depend on.
const SED_REGEX = String.raw`/(?:[^/\\\n\[]|\\[^\n])*/[IM]*`;
const SED_ADDR = String.raw`(?:\d+~\d+|\d+|\$|${SED_REGEX})`;
const SED_ADDR2 = String.raw`(?:${SED_ADDR}|[+~]\d+)`;
const SED_COMMAND = new RegExp(
  String.raw`^\s*(?:(?:${SED_ADDR}(?:\s*,\s*${SED_ADDR2})?)?\s*!?\s*(?:[pPl=nNdD]|[qQ]\d*|\{)|\})\s*`,
);

function sedScriptReadOnly(script: string): boolean {
  let rest = script;
  while (rest.trim() !== "") {
    const m = SED_COMMAND.exec(rest);
    if (!m) return false;
    rest = rest.slice(m[0].length);
    // A command ends at `;`, a newline, or the end of the script; `{` and the
    // command before a `}` need no separator.
    if (rest.startsWith(";") || rest.startsWith("\n")) rest = rest.slice(1);
    else if (rest !== "" && !m[0].trimEnd().endsWith("{") && !rest.startsWith("}")) return false;
  }
  return true;
}

function sedReadOnly(args: string[]): boolean {
  let quiet = false;
  const scripts: string[] = [];
  const positional: string[] = [];
  let afterDashes = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (afterDashes || a === "-" || !a.startsWith("-")) {
      positional.push(a);
    } else if (a === "--") {
      afterDashes = true;
    } else if (a === "-e" || a === "--expression") {
      if (i + 1 >= args.length) return false;
      scripts.push(args[++i]);
    } else if (a.startsWith("--expression=")) {
      scripts.push(a.slice("--expression=".length));
    } else if (SED_FLAGS.has(a)) {
      if (a === "--quiet" || a === "--silent") quiet = true;
    } else if (/^-[nErsuz]+$/.test(a)) {
      if (a.includes("n")) quiet = true;
    } else {
      return false;
    }
  }
  // Without -e the first operand is the script.
  if (scripts.length === 0) {
    const first = positional.shift();
    if (first === undefined) return false;
    scripts.push(first);
  }
  return quiet && scripts.every(sedScriptReadOnly);
}

// git: global options that cannot write or run anything, then a subcommand
// that only reads. `-c` and `--exec-path` are refused (both can make git run
// a program), as are `-C`, `--git-dir` and `--work-tree`: another repository's
// config was never reviewed, and it can name programs git runs.
const GIT_READ_SUBCOMMANDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "grep",
  "ls-tree",
  "ls-files",
  "rev-parse",
  "rev-list",
  "cat-file",
  "merge-base",
  "blame",
  "shortlog",
  "describe",
  "show-ref",
  "diff-tree",
]);

// Options of the read subcommands that write a file (`--output`) or run a
// configured or named program (`--ext-diff`, `--textconv`, `--filters`,
// `git grep -O`/`--open-files-in-pager`). Prefix-matched, so `--output=x`
// and `-Ovim` are caught too.
const GIT_WRITING_OPTIONS = [
  "--output",
  "--ext-diff",
  "--textconv",
  "--filters",
  "--open-files-in-pager",
  "-O",
  "--exec",
  "--upload-pack",
  "--receive-pack",
  // Both run the configured signature verifier.
  "--show-signature",
];
const GIT_SIGNATURE_FORMAT = /%G/;

// `git branch` lists only with these and no name (a name creates a branch).
const GIT_BRANCH_LIST_FLAGS = new Set([
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--verbose",
  "--show-current",
  "--no-color",
]);

function gitReadOnly(args: string[]): boolean {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    const a = args[i];
    if (a === "--no-pager" || a === "-P" || a === "--no-optional-locks") {
      i++;
    } else {
      return false;
    }
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (sub === undefined) return false;
  if (rest.some((a) => GIT_WRITING_OPTIONS.some((o) => a.startsWith(o)) || GIT_SIGNATURE_FORMAT.test(a))) return false;
  if (GIT_READ_SUBCOMMANDS.has(sub)) return true;
  switch (sub) {
    case "worktree":
      return rest[0] === "list" && rest.slice(1).every((a) => ["--porcelain", "-v", "--verbose", "-z"].includes(a));
    case "branch":
      return rest.every((a) => GIT_BRANCH_LIST_FLAGS.has(a));
    case "remote":
      return rest.every((a) => a === "-v" || a === "--verbose") ||
        (rest[0] === "get-url" && rest.length === 2 && !rest[1].startsWith("-"));
    case "stash":
      return rest[0] === "list" || rest[0] === "show";
    default:
      return false;
  }
}

// openssl: certificate inspection only. Each subcommand takes an allowlist of
// options; the ones taking a value consume the next word. Anything else
// (`-out`, `-signkey`, `-CAcreateserial`, `-keylogfile`, `-sess_out`, ...)
// refuses.
const OPENSSL_OPTIONS: Record<string, { flags: Set<string>; valued: Set<string> }> = {
  x509: {
    flags: new Set([
      "-noout",
      "-text",
      "-subject",
      "-issuer",
      "-dates",
      "-startdate",
      "-enddate",
      "-fingerprint",
      "-serial",
      "-pubkey",
      "-modulus",
      "-email",
      "-hash",
      "-subject_hash",
      "-issuer_hash",
      "-ocspid",
      "-ocsp_uri",
      "-purpose",
      "-alias",
      "-sha1",
      "-sha256",
      "-sha384",
      "-sha512",
    ]),
    valued: new Set(["-in", "-inform", "-nameopt", "-certopt", "-ext", "-checkend"]),
  },
};

function opensslReadOnly(args: string[]): boolean {
  if (args[0] === undefined || !Object.hasOwn(OPENSSL_OPTIONS, args[0])) return false;
  const allowed = OPENSSL_OPTIONS[args[0]];
  for (let i = 1; i < args.length; i++) {
    if (allowed.flags.has(args[i])) continue;
    if (!allowed.valued.has(args[i]) || i + 1 >= args.length) return false;
    i++;
  }
  return true;
}

function commandReadOnly(cmd: SimpleCommand): boolean {
  const [name, ...args] = cmd.words;
  if (name === undefined) return false;
  for (const r of cmd.redirections) {
    if (r.op === "<") continue;
    if (r.op === ">&" && /^\d+$/.test(r.target)) continue;
    if (r.target !== "/dev/null") return false;
  }
  // The `=` check also refuses an env assignment (`GIT_DIR=x git log`); a
  // path (`/usr/bin/cat`, `./cat`) may not be the program it is named after.
  if (name.includes("=") || name.includes("/")) return false;
  if (PLAIN_READERS.has(name)) return true;
  switch (name) {
    case "sort":
      return sortReadOnly(args);
    case "uniq":
      return uniqReadOnly(args);
    case "find":
      return findReadOnly(args);
    case "sed":
      return sedReadOnly(args);
    case "git":
      return gitReadOnly(args);
    case "openssl":
      // x509 only: inspecting a local certificate. s_client opens a network
      // connection to any host, so it stays with the reviewer.
      return opensslReadOnly(args);
    default:
      return false;
  }
}

// True only when every command in `command` is a recognised read. Callers
// treat false as "ask the reviewer", never as "deny".
export function isReadOnlyCommand(command: string): boolean {
  if (command.length > MAX_COMMAND_CHARS) return false;
  const tokens = lex(command);
  if (!tokens) return false;
  const pipelines = parse(tokens);
  if (!pipelines || pipelines.length === 0) return false;
  // git reads the config of the repository it stands in, so it is only a plain
  // read where the command started.
  const names = pipelines.flat().map((cmd) => cmd.words[0]);
  if (names.includes("cd") && names.includes("git")) return false;
  for (const pipeline of pipelines) {
    for (let k = 0; k < pipeline.length; k++) {
      const cmd = pipeline[k];
      if (cmd.words.some(sensitive) || cmd.redirections.some((r) => sensitive(r.target))) return false;
      if (!commandReadOnly(cmd)) return false;
    }
  }
  return true;
}

// Config for a git command that runs without review: bare repositories only
// when named, and no program the repository configures (fsmonitor, hooks,
// signature checks, content filters, diff drivers). Entries are appended after
// any GIT_CONFIG_* already in the environment.
const GIT_READ_PREAMBLE = [
  `__gc() { eval "export GIT_CONFIG_KEY_$__n=\\$1 GIT_CONFIG_VALUE_$__n=\\$2"; __n=$((__n+1)); export GIT_CONFIG_COUNT=$__n; }`,
  "__n=${GIT_CONFIG_COUNT:-0}",
  "__gc safe.bareRepository explicit; __gc core.fsmonitor false; __gc core.hooksPath /dev/null; __gc log.showSignature false",
  "while IFS= read -r __k; do case $__k in *.required) __gc \"$__k\" false;; ?*) __gc \"$__k\" '';; esac; done <<__TREX_EOF__",
  "$(command git config --worktree --includes --name-only --get-regexp '^filter[.].*[.](clean|smudge|process|required)$' 2>/dev/null; command git config --local --includes --name-only --get-regexp '^filter[.].*[.](clean|smudge|process|required)$' 2>/dev/null)",
  "__TREX_EOF__",
  "git() {",
  '  while :; do case $1 in --no-pager|-P|--no-optional-locks) shift;; *) break;; esac; done',
  '  case $1 in',
  '    diff|log|show|blame|shortlog|diff-tree) __s=$1; shift; command git --no-pager --no-optional-locks "$__s" --no-ext-diff --no-textconv "$@";;',
  '    stash) if [ "$2" = show ]; then shift 2; command git --no-pager stash show --no-ext-diff --no-textconv "$@"; else command git --no-pager "$@"; fi;;',
  '    *) command git --no-pager --no-optional-locks "$@";;',
  "  esac",
  "}",
].join("\n");

// The command to actually run for one isReadOnlyCommand accepted: unchanged
// unless it uses git.
export function readOnlyCommandToRun(command: string): string {
  const pipelines = parse(lex(command) ?? []);
  const usesGit = pipelines?.flat().some((cmd) => cmd.words[0] === "git") ?? false;
  return usesGit ? `${GIT_READ_PREAMBLE}\n${command}` : command;
}
