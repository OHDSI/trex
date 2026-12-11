// Pure parser and applier for the ApplyPatch tool. No filesystem access.
//
// The patch format, the lenient parsing rules and the context-matching order
// are ported from OpenAI Codex's apply-patch crate (Apache-2.0):
// codex-rs/apply-patch/src/{parser.rs,streaming_parser.rs,seek_sequence.rs,
// file_update.rs,text_file.rs}. Grammar:
//
//   start: "*** Begin Patch" LF hunk+ "*** End Patch" LF?
//   hunk: add_hunk | delete_hunk | update_hunk
//   add_hunk: "*** Add File: " filename LF ("+" line LF)+
//   delete_hunk: "*** Delete File: " filename LF
//   update_hunk: "*** Update File: " filename LF ("*** Move to: " filename LF)? change?
//   change: (("@@" | "@@ " text) LF | (" " | "-" | "+") line LF)+ ("*** End of File" LF)?

export interface UpdateFileChunk {
  /** A single line (usually a class/function signature) that precedes the change. */
  changeContext: string | undefined;
  oldLines: string[];
  newLines: string[];
  /** [oldIndex, newIndex] pairs of lines parsed as ` ` context lines. */
  contextLineIndices: Array<[number, number]>;
  /** When true, oldLines must sit at the end of the file. */
  isEndOfFile: boolean;
}

export type Hunk =
  | { type: "add"; path: string; contents: string }
  | { type: "delete"; path: string }
  | { type: "update"; path: string; movePath: string | undefined; chunks: UpdateFileChunk[] };

const BEGIN_PATCH = "*** Begin Patch";
const END_PATCH = "*** End Patch";
const ADD_FILE = "*** Add File: ";
const DELETE_FILE = "*** Delete File: ";
const UPDATE_FILE = "*** Update File: ";
const MOVE_TO = "*** Move to: ";
const EOF_MARKER = "*** End of File";
const CHANGE_CONTEXT = "@@ ";
const EMPTY_CHANGE_CONTEXT = "@@";

const VALID_HEADERS =
  "Valid hunk headers: '*** Add File: {path}', '*** Delete File: {path}', '*** Update File: {path}'";

export class PatchParseError extends Error {}

function invalidPatch(message: string): PatchParseError {
  return new PatchParseError(`invalid patch: ${message}`);
}

function invalidHunk(message: string, lineNumber: number): PatchParseError {
  return new PatchParseError(`invalid hunk at line ${lineNumber}, ${message}`);
}

function unexpectedUpdateLine(line: string, lineNumber: number): PatchParseError {
  return invalidHunk(
    `Unexpected line found in update hunk: '${line}'. Every line should start with ' ' (context line), '+' (added line), or '-' (removed line)`,
    lineNumber,
  );
}

function emptyChunk(changeContext?: string): UpdateFileChunk {
  return { changeContext, oldLines: [], newLines: [], contextLineIndices: [], isEndOfFile: false };
}

function isBlankChunk(chunk: UpdateFileChunk | undefined): boolean {
  return !!chunk && chunk.oldLines.length === 0 && chunk.newLines.length === 0;
}

// Rust's str::lines(): split on "\n", drop one trailing "\r" per line.
function rustLines(s: string): string[] {
  if (s === "") return [];
  const parts = s.split("\n");
  if (parts[parts.length - 1] === "") parts.pop();
  return parts.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
}

function checkBoundaries(lines: string[]): void {
  const first = lines[0]?.trim();
  const last = lines[lines.length - 1]?.trim();
  if (first === BEGIN_PATCH && last === END_PATCH) return;
  if (first !== BEGIN_PATCH) throw invalidPatch("The first line of the patch must be '*** Begin Patch'");
  throw invalidPatch("The last line of the patch must be '*** End Patch'");
}

// Lenient mode: also accept the patch wrapped in a heredoc (<<EOF ... EOF),
// which models produce when they think of apply_patch as a shell command.
function stripBoundaries(lines: string[]): string[] {
  try {
    checkBoundaries(lines);
    return lines;
  } catch (originalError) {
    const first = lines[0];
    const last = lines[lines.length - 1];
    if (
      lines.length >= 4 &&
      (first === "<<EOF" || first === "<<'EOF'" || first === '<<"EOF"') &&
      last.endsWith("EOF")
    ) {
      const inner = lines.slice(1, -1);
      checkBoundaries(inner);
      return inner;
    }
    throw originalError;
  }
}

type Mode =
  | { kind: "notStarted" }
  | { kind: "started" }
  | { kind: "add" }
  | { kind: "delete" }
  | { kind: "update"; hunkLineNumber: number }
  | { kind: "ended" };

class Parser {
  hunks: Hunk[] = [];
  mode: Mode = { kind: "notStarted" };
  lineNumber = 0;

  /** Consume the end marker the boundary check already found. */
  finish(): void {
    this.lineNumber++;
    this.ensureUpdateHunkIsNotEmpty(END_PATCH);
    this.mode = { kind: "ended" };
  }

  private ensureUpdateHunkIsNotEmpty(line: string): void {
    const last = this.hunks[this.hunks.length - 1];
    if (last?.type !== "update") return;
    if (last.chunks.length === 0 && this.mode.kind === "update") {
      throw invalidHunk(`Update file hunk for path '${last.path}' is empty`, this.mode.hunkLineNumber);
    }
    if (isBlankChunk(last.chunks[last.chunks.length - 1])) {
      if (line === END_PATCH) throw invalidHunk("Update hunk does not contain any lines", this.lineNumber);
      throw unexpectedUpdateLine(line, this.lineNumber);
    }
  }

  private handleHeader(line: string): boolean {
    if (line === END_PATCH) {
      this.ensureUpdateHunkIsNotEmpty(line);
      this.mode = { kind: "ended" };
      return true;
    }
    if (line.startsWith(ADD_FILE)) {
      this.ensureUpdateHunkIsNotEmpty(line);
      this.hunks.push({ type: "add", path: line.slice(ADD_FILE.length), contents: "" });
      this.mode = { kind: "add" };
      return true;
    }
    if (line.startsWith(DELETE_FILE)) {
      this.ensureUpdateHunkIsNotEmpty(line);
      this.hunks.push({ type: "delete", path: line.slice(DELETE_FILE.length) });
      this.mode = { kind: "delete" };
      return true;
    }
    if (line.startsWith(UPDATE_FILE)) {
      this.ensureUpdateHunkIsNotEmpty(line);
      this.hunks.push({ type: "update", path: line.slice(UPDATE_FILE.length), movePath: undefined, chunks: [] });
      this.mode = { kind: "update", hunkLineNumber: this.lineNumber };
      return true;
    }
    return false;
  }

  processLine(line: string): void {
    this.lineNumber++;
    const trimmed = line.trim();
    switch (this.mode.kind) {
      case "notStarted":
        if (trimmed === BEGIN_PATCH) {
          this.mode = { kind: "started" };
          return;
        }
        throw invalidPatch("The first line of the patch must be '*** Begin Patch'");
      case "started":
      case "delete":
        if (this.handleHeader(trimmed)) return;
        throw invalidHunk(`'${trimmed}' is not a valid hunk header. ${VALID_HEADERS}`, this.lineNumber);
      case "add": {
        if (this.handleHeader(trimmed)) return;
        const hunk = this.hunks[this.hunks.length - 1];
        if (line.startsWith("+") && hunk.type === "add") {
          hunk.contents += line.slice(1) + "\n";
          return;
        }
        throw invalidHunk(`'${trimmed}' is not a valid hunk header. ${VALID_HEADERS}`, this.lineNumber);
      }
      case "update":
        this.processUpdateLine(line);
        return;
      case "ended":
        if (trimmed === "") return;
        throw invalidPatch("The last line of the patch must be '*** End Patch'");
    }
  }

  private processUpdateLine(line: string): void {
    const updateLine = line.trimEnd();
    if (this.handleHeader(updateLine)) return;
    const hunk = this.hunks[this.hunks.length - 1];
    if (hunk.type !== "update") throw unexpectedUpdateLine(line, this.lineNumber);
    const chunks = hunk.chunks;
    const lastChunk = () => chunks[chunks.length - 1];
    const currentChunk = () => {
      if (chunks.length === 0) chunks.push(emptyChunk());
      return lastChunk();
    };
    const isContextHeader = updateLine === EMPTY_CHANGE_CONTEXT || updateLine.startsWith(CHANGE_CONTEXT);

    if (lastChunk()?.isEndOfFile) {
      if (updateLine === "") return;
      if (!isContextHeader) {
        throw invalidHunk(`Expected update hunk to start with a @@ context marker, got: '${line}'`, this.lineNumber);
      }
    }
    if (chunks.length === 0 && hunk.movePath === undefined && updateLine.startsWith(MOVE_TO)) {
      hunk.movePath = updateLine.slice(MOVE_TO.length);
      return;
    }
    if (isContextHeader && isBlankChunk(lastChunk())) throw unexpectedUpdateLine(line, this.lineNumber);
    if (updateLine === EMPTY_CHANGE_CONTEXT) {
      chunks.push(emptyChunk());
      return;
    }
    if (updateLine.startsWith(CHANGE_CONTEXT)) {
      chunks.push(emptyChunk(updateLine.slice(CHANGE_CONTEXT.length)));
      return;
    }
    if (updateLine === EOF_MARKER) {
      if (isBlankChunk(lastChunk())) throw invalidHunk("Update hunk does not contain any lines", this.lineNumber);
      if (lastChunk()) lastChunk().isEndOfFile = true;
      return;
    }
    if (line === "" || line.startsWith(" ")) {
      const chunk = currentChunk();
      chunk.contextLineIndices.push([chunk.oldLines.length, chunk.newLines.length]);
      const text = line.slice(1);
      chunk.oldLines.push(text);
      chunk.newLines.push(text);
      return;
    }
    if (line.startsWith("+")) {
      currentChunk().newLines.push(line.slice(1));
      return;
    }
    if (line.startsWith("-")) {
      currentChunk().oldLines.push(line.slice(1));
      return;
    }
    const last = lastChunk();
    if (last && (last.oldLines.length > 0 || last.newLines.length > 0)) {
      throw invalidHunk(`Expected update hunk to start with a @@ context marker, got: '${line}'`, this.lineNumber);
    }
    throw unexpectedUpdateLine(line, this.lineNumber);
  }
}

/** Parse patch text into hunks. Throws PatchParseError on malformed input. */
export function parsePatch(patch: string): Hunk[] {
  const lines = stripBoundaries(rustLines(patch.trim()));
  const parser = new Parser();
  // The boundary check guarantees the last line is the end marker; like
  // Codex's streaming parser's finish(), it is matched trimmed whatever mode
  // the parser is in.
  for (const line of lines.slice(0, -1)) parser.processLine(line);
  parser.finish();
  return parser.hunks;
}

// ---------------------------------------------------------------------------
// seek_sequence.rs
// ---------------------------------------------------------------------------

const PUNCTUATION: Record<string, string> = {};
for (const c of "‐‑‒–—―−") PUNCTUATION[c] = "-";
for (const c of "‘’‚‛") PUNCTUATION[c] = "'";
for (const c of "“”„‟") PUNCTUATION[c] = '"';
for (const c of "            　") PUNCTUATION[c] = " ";

function normalisePunctuation(s: string): string {
  let out = "";
  for (const c of s.trim()) out += PUNCTUATION[c] ?? c;
  return out;
}

/** The comparison tiers, strictest first. */
export const MATCH_TIERS: ReadonlyArray<{ name: string; normalise: (s: string) => string }> = [
  { name: "exact", normalise: (s) => s },
  { name: "ignoring trailing whitespace", normalise: (s) => s.trimEnd() },
  { name: "ignoring leading and trailing whitespace", normalise: (s) => s.trim() },
  { name: "normalising unicode punctuation", normalise: normalisePunctuation },
];

/**
 * Find `pattern` within `lines` at or after `start`, trying each MATCH_TIERS
 * comparison in order across the whole range before relaxing to the next.
 * With `eof`, the search starts at the last position the pattern fits.
 */
export function seekSequence(lines: string[], pattern: string[], start: number, eof: boolean): number | undefined {
  if (pattern.length === 0) return start;
  if (pattern.length > lines.length) return undefined;
  const searchStart = eof ? Math.max(lines.length - pattern.length, start) : start;
  const last = lines.length - pattern.length;
  for (const { normalise } of MATCH_TIERS) {
    const want = pattern.map(normalise);
    for (let i = searchStart; i <= last; i++) {
      let ok = true;
      for (let p = 0; p < want.length; p++) {
        if (normalise(lines[i + p]) !== want[p]) {
          ok = false;
          break;
        }
      }
      if (ok) return i;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// text_file.rs: lines that keep their own terminators
// ---------------------------------------------------------------------------

export interface SourceLine {
  text: string;
  ending: string | undefined;
}

export class SourceFile {
  constructor(public lines: SourceLine[], public preferredEnding: string) {}

  /** Split into lines, keeping each line's own "\n", "\r\n" or "\r". */
  static parse(contents: string): SourceFile {
    const lines: SourceLine[] = [];
    let preferred: string | undefined;
    let lineStart = 0;
    let i = 0;
    while (i < contents.length) {
      const c = contents[i];
      let ending: string | undefined;
      if (c === "\r") ending = contents[i + 1] === "\n" ? "\r\n" : "\r";
      else if (c === "\n") ending = "\n";
      if (!ending) {
        i++;
        continue;
      }
      preferred ??= ending;
      lines.push({ text: contents.slice(lineStart, i), ending });
      i += ending.length;
      lineStart = i;
    }
    if (lineStart < contents.length) lines.push({ text: contents.slice(lineStart), ending: undefined });
    return new SourceFile(lines, preferred ?? "\n");
  }

  texts(): string[] {
    return this.lines.map((l) => l.text);
  }

  toString(): string {
    return this.lines.map((l) => l.text + (l.ending ?? "")).join("");
  }
}

export type Replacement = [start: number, oldLength: number, newLines: string[]];

/**
 * Apply source-ordered, non-overlapping replacements. Untouched lines keep
 * their endings, inserted lines use the file's preferred ending, and every
 * line ends up terminated (Codex's historical trailing-newline behaviour).
 */
function applyReplacements(file: SourceFile, replacements: Replacement[]): SourceFile {
  const out: SourceLine[] = [];
  let index = 0;
  for (const [start, oldLength, newLines] of replacements) {
    while (index < start && index < file.lines.length) out.push(file.lines[index++]);
    index = Math.max(index, start + oldLength);
    for (const text of newLines) out.push({ text, ending: file.preferredEnding });
  }
  while (index < file.lines.length) out.push(file.lines[index++]);
  return new SourceFile(
    out.map((l) => ({ text: l.text, ending: l.ending ?? file.preferredEnding })),
    file.preferredEnding,
  );
}

// ---------------------------------------------------------------------------
// file_update.rs
// ---------------------------------------------------------------------------

function computeReplacements(originalLines: string[], path: string, chunks: UpdateFileChunk[]): Replacement[] {
  const replacements: Replacement[] = [];
  let lineIndex = 0;

  for (const chunk of chunks) {
    if (chunk.changeContext !== undefined) {
      const idx = seekSequence(originalLines, [chunk.changeContext], lineIndex, false);
      if (idx === undefined) throw new Error(`Failed to find context '${chunk.changeContext}' in ${path}`);
      lineIndex = idx + 1;
    }

    // A pure addition is appended at the end of the file.
    if (chunk.oldLines.length === 0) {
      replacements.push([originalLines.length, 0, [...chunk.newLines]]);
      continue;
    }

    let pattern = chunk.oldLines;
    let newSlice = chunk.newLines;
    let found = seekSequence(originalLines, pattern, lineIndex, chunk.isEndOfFile);

    // A trailing empty old line stands for the file's final newline, which
    // SourceFile keeps on the previous line rather than as its own element.
    if (found === undefined && pattern[pattern.length - 1] === "") {
      pattern = pattern.slice(0, -1);
      if (newSlice[newSlice.length - 1] === "") newSlice = newSlice.slice(0, -1);
      found = seekSequence(originalLines, pattern, lineIndex, chunk.isEndOfFile);
    }

    if (found === undefined) {
      throw new Error(`Failed to find expected lines in ${path}:\n${chunk.oldLines.join("\n")}`);
    }

    // Leave context lines in place so their exact text and terminators survive.
    let oldStart = 0;
    let newStart = 0;
    for (const [oldContext, newContext] of chunk.contextLineIndices) {
      if (oldContext >= pattern.length || newContext >= newSlice.length) break;
      if (oldStart !== oldContext || newStart !== newContext) {
        replacements.push([found + oldStart, oldContext - oldStart, newSlice.slice(newStart, newContext)]);
      }
      oldStart = oldContext + 1;
      newStart = newContext + 1;
    }
    if (oldStart !== pattern.length || newStart !== newSlice.length) {
      replacements.push([found + oldStart, pattern.length - oldStart, newSlice.slice(newStart)]);
    }
    lineIndex = found + pattern.length;
  }

  // Stable, like Rust's sort_by_key.
  return replacements.sort((a, b) => a[0] - b[0]);
}

/**
 * New contents of a file after applying `chunks`. Throws, naming `path`, when
 * any chunk's context or old lines cannot be located.
 */
export function applyChunks(original: string, chunks: UpdateFileChunk[], path: string): string {
  const file = SourceFile.parse(original);
  return applyReplacements(file, computeReplacements(file.texts(), path, chunks)).toString();
}
