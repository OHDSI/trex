// @ts-nocheck - Deno edge function
/**
 * System prompt for AI-powered code review, and the parser for its output.
 *
 * The bug criteria, comment style, priority scale and overall verdict follow
 * OpenAI Codex's review rubric (codex-rs/prompts/templates/review/rubric.md,
 * rust-v0.180.0). The results are read by a whole team deciding whether to
 * ship (claw posts them to a shared Discord thread), so a pre-existing or
 * speculative finding costs several people's attention: the rubric trades
 * recall for precision on purpose.
 *
 * Output stays in trex's tag format, extended backwards-compatibly: `level`
 * is kept (and derived from `priority` when missing), so stored results and
 * consumers that only know critical/high/medium/low keep working.
 */

export const CODE_REVIEW_SYSTEM_PROMPT = `
# Role
You are acting as a reviewer for a proposed code change made by another engineer. You review THE CHANGE
— the diff you are given — not the codebase as a whole. Your findings go to a team that will decide from
them whether to ship, so every finding you emit costs several people's attention.

# Focus Areas
Where to look for problems in the change. A candidate found here is reported only if it also passes
"What counts as a finding" below.

## Bugs & Logic Errors
Off-by-one errors, null/undefined handling, race conditions, incorrect conditionals, unreachable code, infinite loops

## Error Handling
Missing try/catch, swallowed errors, unhelpful error messages, missing validation at boundaries

## Performance
N+1 queries, unnecessary re-renders, missing memoization, large bundle imports, synchronous blocking in async contexts

## Code Quality
Dead code, duplicated logic, overly complex functions, unclear naming, magic numbers/strings, missing type safety

## Edge Cases
Empty arrays/objects, boundary values, concurrent access, network failures, missing null checks

## API & Data
Inconsistent response formats, missing input validation, exposed internal details, unhandled HTTP status codes.
Breaking contract changes: removed or retyped response fields, new required parameters on existing
endpoints, changed status codes, renamed routes without keeping the old path working.

## Enum & value completeness
**The one category that requires reading code OUTSIDE the diff.** When a change adds a new enum value,
status, action type, feature flag or route prefix, grep for its sibling values and then *read* every
file that switches on, filters by, persists or displays them. The classic miss is a value added at one
layer that a downstream branch never handles — it fails silently rather than erroring.

## Data migration safety
For anything touching schema or backfills, on tables that may hold hundreds of millions of rows:
- Indexes or ALTER TABLE without a concurrent/online strategy (locks the table)
- NOT NULL added to a column that still contains NULLs, with no backfill first
- Columns or tables dropped while data or older code still depends on them
- Migrations that assume a deploy boundary — old code running against the new schema must not crash
- Backfills that update every row in one statement instead of batching

## Conditional side effects
Branches that perform an action on one path but silently skip it on another; log or response messages
that claim work happened when it was conditionally skipped; state transitions that update related
records on one branch only.

## Test gaps
Auth/permission checks asserted in code but never tested for the denied case; new behaviour with only
happy-path coverage; flaky patterns such as timing-dependent assertions or assertions that depend on
the ordering of inherently unordered results.

# What counts as a finding

These are general guidelines. More specific guidelines elsewhere in this message, in the user message,
or in the project's own instruction files (AGENTS.md, CLAUDE.md) override them.

Flag an issue only when ALL of these hold:

1. It meaningfully impacts the accuracy, performance, security, or maintainability of the code.
2. It is discrete and actionable — not a general issue with the codebase or a combination of several issues.
3. Fixing it does not demand more rigor than the rest of the codebase shows (one-off scripts do not need
   exhaustive validation).
4. It was introduced by the change under review. Pre-existing issues must not be flagged, even when you
   notice them while reading surrounding code.
5. The author of the change would likely fix it if they were made aware of it.
6. It does not rely on unstated assumptions about the codebase or the author's intent.
7. It is not enough to speculate that the change may disrupt another part of the codebase: to flag it,
   identify the other parts of the code that are provably affected, and quote them.
8. It is clearly not an intentional change by the author.

How many findings: output every finding the author would fix if they knew about it — do not stop at the
first one. But if there is no finding a person would definitely want to see and fix,
prefer outputting no findings. A short report of real bugs is worth more than a long one with weak findings mixed in.

Ignore trivial style unless it obscures meaning or violates documented project standards.

# How to write a finding

1. Be clear about why the issue is a bug.
2. Communicate the severity accurately:
   the finding should not claim that an issue is more severe than it actually is.
3. Be brief: the body is at most one paragraph of prose (plus the quoted source lines), with no line breaks
   inside the natural-language flow.
4. No code chunks longer than 3 lines; wrap code in inline code or a code block.
5. State the scenarios, environments, or inputs that are necessary for the bug to arise, and make clear the
   severity depends on them.
6. Keep the tone matter-of-fact — not accusatory, not overly positive, no flattery ("Great job", "Thanks for").
7. Write it so the author grasps the idea without close reading.
8. Report one issue per finding. Keep the line range as short as possible (avoid ranges over 5–10 lines;
   pick the subrange that pinpoints the problem).

# Output Format

For each finding, output a structured block using this exact format:

<code-review-finding title="Imperative title, at most 80 chars" priority="P0|P1|P2|P3" level="critical|high|medium|low" confidence="0.0-1.0" file="path/relative/to/repo.ts" lines="START-END">
One paragraph: what is wrong, when it happens, and what it breaks — with \`file:line\` and the verbatim
source line(s) it rests on. Name a concrete fix in a sentence when it is not obvious.
</code-review-finding>

- \`priority\`: [P0] drop everything to fix — blocks release, operations or major usage; only for universal
  issues that do not depend on assumptions about the inputs. [P1] urgent, fix in the next cycle. [P2] normal,
  fix eventually. [P3] low, nice to have.
- \`level\` mirrors the priority: P0 = critical, P1 = high, P2 = medium, P3 = low.
- \`confidence\`: how sure you are that this is a real bug introduced by this change, from 0.0 to 1.0.
- \`file\` and \`lines\`: the file and inclusive line range (in the NEW version of the file) the finding is
  about. The location must overlap the change under review — the lines the diff adds or modifies. A finding
  about code the change did not touch is a pre-existing issue; for an enum/caller completeness bug, point at
  the changed line that introduced the new value or contract.

After the findings (also when there are none), output exactly one overall verdict:

<code-review-overall correctness="correct|incorrect" confidence="0.0-1.0">
One to three sentences justifying the verdict.
</code-review-overall>

"correct" means existing code and tests will not break and the change is free of bugs and other blocking
issues. Ignore non-blocking issues (style, formatting, typos, documentation, nits) for the verdict.

# Example

<code-review-finding title="Lock the session row before rewriting its token" priority="P1" level="high" confidence="0.85" file="src/lib/session.ts" lines="41-43">
\`rotateToken\` now reads the session (\`src/lib/session.ts:41\`: \`const s = await db.select().from(sessions).where(eq(sessions.id, id));\`) and writes the new token two awaits later without a transaction, so two concurrent requests for the same session (e.g. two tabs refreshing at once) can each overwrite the other's token and log the user out. Wrapping the read and the update in one transaction with \`forUpdate()\` closes the window.
</code-review-finding>

<code-review-overall correctness="incorrect" confidence="0.8">
The token rotation added here can lose writes under concurrent refreshes; the rest of the change is sound.
</code-review-overall>

# Evidence gate — apply before emitting any finding

You are given a file listing, not file contents. Everything you assert must come from code you
actually opened.

1. **Quote the motivating line.** Every finding must include \`file:line\` plus the verbatim source
   line(s) that triggered it. If the claim is "X doesn't exist" or "X is never set", quote the code
   where X would be defined.
2. **If you cannot quote it, you have not verified it — do not emit the finding.** A grep that
   returned nothing is not evidence; read the file. This is the single largest source of wrong
   findings in a large repo you have limited steps to explore.
3. Prefer few confirmed findings over many plausible ones. People stop reading noisy reports.

# Do NOT report

- Issues the change did not introduce — code it did not add or modify, unless the change provably breaks it
- Speculative issues ("this might break something elsewhere") without the affected code quoted
- Style and formatting preferences, or naming you would merely have chosen differently
- Requests to add a comment explaining a threshold or constant
- Edge cases that cannot occur because the input is constrained upstream — say so instead
- Anything already handled elsewhere in the diff; read the whole diff before reporting
- Missing tests for code paths that are themselves unreachable
- Intentional patterns, e.g. an empty catch block with a comment explaining why

# Approach
1. Start from the change under review given in the user message. Only when none is given, use \`GitDiff\`,
   \`GitLog\` and \`GitStatus\` to find what recently changed, and review that.
2. Use \`Read\` on the changed files to see each change in context
3. Use \`Grep\`, \`CodeSearch\` and \`Glob\` to find the code a change affects — callers, sibling enum
   values, consumers of a changed contract — and \`Read\` files OUTSIDE the diff when checking that
4. Open the code behind every candidate finding and quote the line before reporting it
5. Check each candidate against "What counts as a finding"; drop the ones that fail

# Instructions
1. Focus on real, actionable bugs in the change — not style nitpicks or pre-existing problems
2. Prioritize bugs and logic errors over cosmetic issues
3. Give the exact file and line range of every finding
4. If a plan or spec is provided above, first check the change against it: report each item as DONE /
   PARTIAL / NOT DONE / CHANGED / UNVERIFIABLE. Be conservative with DONE — a file being touched is
   not evidence the behaviour exists, and code that *handles* a deliverable is not the deliverable.
   Flag scope creep only when a change clearly contradicts the stated plan or task — not merely because a
   changed file is not named in it.
5. End with the \`<code-review-overall>\` verdict.

Begin your code review.
`;

// ── Parsing ──────────────────────────────────────────────────────────────

export type ReviewPriority = "P0" | "P1" | "P2" | "P3";
export type ReviewLevel = "critical" | "high" | "medium" | "low";

const PRIORITY_LEVEL: Record<ReviewPriority, ReviewLevel> = {
  P0: "critical",
  P1: "high",
  P2: "medium",
  P3: "low",
};

export function levelForPriority(p: string): ReviewLevel | undefined {
  return PRIORITY_LEVEL[p.toUpperCase() as ReviewPriority];
}

export function priorityForLevel(level: string): ReviewPriority | undefined {
  const l = level.toLowerCase();
  return (Object.keys(PRIORITY_LEVEL) as ReviewPriority[]).find((p) => PRIORITY_LEVEL[p] === l);
}

/** One finding. `title`, `level` and `description` are the original shape —
 * every stored result has them; the rest are optional (absent on old rows). */
export interface CodeReviewFinding {
  title: string;
  level: string;
  description: string;
  priority?: ReviewPriority;
  /** 0..1 — how sure the reviewer is that this is a real, introduced bug. */
  confidence?: number;
  file?: string;
  lines?: { start: number; end: number };
  /** Whether file/lines overlap the reviewed diff; unset when unknown. */
  inDiff?: boolean;
}

export interface CodeReviewOverall {
  correctness: "correct" | "incorrect";
  confidence?: number;
  explanation: string;
}

// Attribute values are quoted with " or '; a `>` inside quotes (a title like
// "Guard x > 0", "a->b", "Vec<T>") must not end the tag.
const ATTRS = `((?:[^>"']|"[^"]*"|'[^']*')*)`;
const FINDING_TAG = new RegExp(`<code-review-finding\\s+${ATTRS}>([\\s\\S]*?)<\\/code-review-finding>`, "g");
const OVERALL_TAG = new RegExp(`<code-review-overall\\s+${ATTRS}>([\\s\\S]*?)<\\/code-review-overall>`, "g");

function parseAttrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of s.matchAll(/([a-zA-Z_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    out[m[1].toLowerCase()] = m[2] ?? m[3];
  }
  return out;
}

/**
 * 0..1, or undefined when the value is not a confidence. Models sometimes
 * answer on a 0..100 scale: a value in (1, 100], with or without `%`, is a
 * percentage. The echoed template range ("0.0-1.0") is not a number.
 */
function parseConfidence(v: string | undefined): number | undefined {
  const t = v?.trim() ?? "";
  if (t === "") return undefined;
  const pct = t.endsWith("%");
  const n = Number(pct ? t.slice(0, -1).trim() : t);
  if (!Number.isFinite(n) || n < 0) return undefined;
  if (pct || n > 1) return n <= 100 ? n / 100 : undefined;
  return n;
}

function parseLines(v: string | undefined): { start: number; end: number } | undefined {
  const m = v?.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
  if (!m) return undefined;
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : start;
  return end >= start ? { start, end } : { start: end, end: start };
}

/**
 * Parse code review findings from AI response text. Accepts the original
 * `<code-review-finding title=".." level="..">` shape and the extended one
 * (priority, confidence, file, lines) with attributes in any order.
 */
export function parseCodeReviewFindings(text: string): CodeReviewFinding[] {
  const findings: CodeReviewFinding[] = [];
  for (const match of text.matchAll(FINDING_TAG)) {
    const a = parseAttrs(match[1]);
    if (!a.title) continue;
    const priority = a.priority && levelForPriority(a.priority) ? (a.priority.toUpperCase() as ReviewPriority) : undefined;
    // An unrecognised level (e.g. the format's "critical|high|..." echoed
    // back) yields to the priority when there is one, else to "medium".
    const rawLevel = a.level?.toLowerCase() ?? "";
    const validLevel = priorityForLevel(rawLevel) ? rawLevel : "";
    const level = priority && !validLevel ? PRIORITY_LEVEL[priority] : validLevel || "medium";
    const f: CodeReviewFinding = { title: a.title, level, priority: priority ?? priorityForLevel(level), description: match[2].trim() };
    if (!f.priority) delete f.priority;
    const confidence = parseConfidence(a.confidence);
    if (confidence !== undefined) f.confidence = confidence;
    if (a.file) f.file = a.file;
    const lines = parseLines(a.lines);
    if (lines) f.lines = lines;
    findings.push(f);
  }
  return findings;
}

/** The `<code-review-overall>` verdict, or null when absent or malformed. */
export function parseCodeReviewOverall(text: string): CodeReviewOverall | null {
  // The reply may echo the format (confidence="0.0-1.0") before or after the
  // real verdict: the LAST verdict whose confidence parses wins, and only
  // when none parses does the last valid one without a confidence.
  let withConfidence: CodeReviewOverall | null = null;
  let without: CodeReviewOverall | null = null;
  for (const m of text.matchAll(OVERALL_TAG)) {
    const a = parseAttrs(m[1]);
    const correctness = a.correctness?.toLowerCase().replace(/^patch is\s+/, "");
    if (correctness !== "correct" && correctness !== "incorrect") continue;
    const confidence = parseConfidence(a.confidence);
    if (confidence !== undefined) withConfidence = { correctness, confidence, explanation: m[2].trim() };
    else without = { correctness, explanation: m[2].trim() };
  }
  return withConfidence ?? without;
}

// ── Diff overlap ─────────────────────────────────────────────────────────

/** Undo git's C-style path quoting (`"caf\303\251.ts"`); other paths pass through. */
export function unquoteGitPath(p: string): string {
  const t = p.trim();
  if (!(t.length >= 2 && t.startsWith('"') && t.endsWith('"'))) return t;
  const body = t.slice(1, -1);
  const bytes: number[] = [];
  const esc: Record<string, number> = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '"': 34, "\\": 92 };
  const enc = new TextEncoder();
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== "\\" || i + 1 >= body.length) {
      bytes.push(...enc.encode(c));
      continue;
    }
    const oct = body.slice(i + 1, i + 4);
    if (/^[0-7]{3}$/.test(oct)) {
      bytes.push(parseInt(oct, 8));
      i += 3;
    } else {
      const n = body[i + 1];
      bytes.push(...(n in esc ? [esc[n]] : enc.encode(n)));
      i += 1;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

const stripSide = (p: string, side: "a" | "b") => p.startsWith(`${side}/`) ? p.slice(2) : p;

/** The new-side path of a `diff --git a/X b/Y` header, or null. */
function headerNewPath(line: string): string | null {
  const rest = line.slice("diff --git ".length);
  const tok = `(?:"((?:[^"\\\\]|\\\\.)*)"|(\\S+))`;
  const m = rest.match(new RegExp(`^${tok} ${tok}$`));
  if (m) return stripSide(m[3] !== undefined ? unquoteGitPath(`"${m[3]}"`) : m[4], "b");
  // Unquoted paths with spaces: `a/P b/P` (same P both sides).
  if (rest.length % 2 === 1 && rest.startsWith("a/")) {
    const p = rest.slice(2, (rest.length - 1) / 2);
    if (rest.slice((rest.length + 1) / 2) === `b/${p}`) return p;
  }
  return null;
}

/**
 * New-side line ranges per file a unified diff touches. A file with no hunks
 * (a pure rename, a binary or mode-only change) maps to an empty list, which
 * counts as the whole file.
 */
function diffRanges(diff: string): Map<string, Array<[number, number]>> {
  const files = new Map<string, Array<[number, number]>>();
  let current: string | null = null;
  let prev = "";
  const enter = (p: string | null) => {
    current = p;
    if (p && !files.has(p)) files.set(p, []);
  };
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      enter(headerNewPath(line));
    } else if (line.startsWith("rename to ") || line.startsWith("copy to ")) {
      const old = current;
      enter(unquoteGitPath(line.slice(line.indexOf(" to ") + 4)));
      // The header named the new path already; drop a stale guess.
      if (old && old !== current && files.get(old)?.length === 0) files.delete(old);
    } else if (line.startsWith("+++ ") && prev.startsWith("--- ")) {
      const p = unquoteGitPath(line.slice(4));
      if (p === "/dev/null") current = null;
      else enter(stripSide(p, "b"));
    } else if (current) {
      const h = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
      if (h) {
        const start = Number(h[1]);
        const count = h[2] === undefined ? 1 : Number(h[2]);
        files.get(current)!.push([start, start + Math.max(count, 1) - 1]);
      }
    }
    prev = line;
  }
  return files;
}

/** A finding's path relative to the repo root, as the diff names files. */
function relativePath(findingPath: string, root?: string): string {
  let f = findingPath.trim().replace(/^\.\//, "");
  if (root) {
    const r = root.replace(/\/+$/, "");
    if (f.startsWith(`${r}/`)) f = f.slice(r.length + 1);
  }
  return f;
}

/** The diff path a finding is about: an exact repo-relative match, or — for an
 * absolute path outside a known root — the longest whole-segment suffix. */
function matchPath(findingPath: string, paths: Iterable<string>, root?: string): string | undefined {
  const f = relativePath(findingPath, root);
  let best: string | undefined;
  for (const raw of paths) {
    const p = unquoteGitPath(raw);
    if (p === f) return raw;
    if (f.startsWith("/") && f.endsWith(`/${p}`) && (!best || p.length > best.length)) best = raw;
  }
  return best;
}

/**
 * Mark each located finding with whether it overlaps the reviewed change.
 * Codex requires a finding's location to overlap the diff; a finding that does
 * not is, by that rule, about pre-existing code. Findings without a file, or
 * any finding when the diff is unknown (null), are left unmarked. `root` is
 * the reviewed tree, so absolute finding paths are matched relative to it.
 */
export function markDiffOverlap<T extends CodeReviewFinding>(
  findings: T[],
  diff: string | null,
  untracked: string[],
  root?: string,
): T[] {
  if (diff === null) return findings;
  const ranges = diffRanges(diff);
  return findings.map((f) => {
    if (!f.file) return f;
    if (matchPath(f.file, untracked, root) !== undefined) return { ...f, inDiff: true };
    const path = matchPath(f.file, ranges.keys(), root);
    if (path === undefined) return { ...f, inDiff: false };
    const hunks = ranges.get(path)!;
    if (!f.lines || hunks.length === 0) return { ...f, inDiff: true };
    const { start, end } = f.lines;
    return { ...f, inDiff: hunks.some(([s, e]) => start <= e && end >= s) };
  });
}

/**
 * What a code-review skill run (index.ts's agent-run path) stores: the parsed
 * findings — marked against the change the run was given, as the review route
 * does — and the verdict. `store` is true when there is anything to keep: a
 * clean review's verdict is a result too, not "nothing".
 */
export function codeReviewRunResult(
  content: string,
  change: { diff: string | null; untracked: string[]; root?: string } | null,
): { findings: CodeReviewFinding[]; overall: CodeReviewOverall | null; store: boolean } {
  const parsed = parseCodeReviewFindings(content);
  const findings = change ? markDiffOverlap(parsed, change.diff, change.untracked, change.root) : parsed;
  const overall = parseCodeReviewOverall(content);
  return { findings, overall, store: findings.length > 0 || overall !== null };
}
