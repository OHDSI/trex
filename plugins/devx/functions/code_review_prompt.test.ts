import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert";
import {
  CODE_REVIEW_SYSTEM_PROMPT,
  levelForPriority,
  markDiffOverlap,
  parseCodeReviewFindings,
  parseCodeReviewOverall,
  priorityForLevel,
} from "./code_review_prompt.ts";

// ── Prompt: Codex's bug criteria, kept alongside trex's own rules ─────────

Deno.test("the prompt carries Codex's criteria for what counts as a bug", () => {
  const p = CODE_REVIEW_SYSTEM_PROMPT;
  // introduced by the change, not pre-existing
  assertStringIncludes(p, "introduced by the change under review");
  assertStringIncludes(p, "Pre-existing issues must not be flagged");
  // the author would fix it, meaningful impact, discrete and actionable
  assertStringIncludes(p, "would likely fix it if they were made aware of it");
  assertStringIncludes(p, "meaningfully impacts");
  assertStringIncludes(p, "discrete and actionable");
  // provably affected code, no speculation, not an intentional change
  assertStringIncludes(p, "identify the other parts of the code that are provably affected");
  assertStringIncludes(p, "unstated assumptions");
  assertStringIncludes(p, "intentional change by the author");
  // prefer no findings over weak ones
  assertStringIncludes(p, "prefer outputting no findings");
});

Deno.test("the prompt carries Codex's comment style guidance", () => {
  const p = CODE_REVIEW_SYSTEM_PROMPT;
  assertStringIncludes(p, "one issue per finding");
  assertStringIncludes(p, "at most one paragraph");
  assertStringIncludes(p, "matter-of-fact");
  assertStringIncludes(p, "should not claim that an issue is more severe than it actually is");
  assertStringIncludes(p, "scenarios, environments, or inputs");
});

Deno.test("the prompt keeps trex's focus areas and the quote-the-line evidence gate", () => {
  const p = CODE_REVIEW_SYSTEM_PROMPT;
  assertStringIncludes(p, "## Enum & value completeness");
  assertStringIncludes(p, "## Data migration safety");
  assertStringIncludes(p, "Quote the motivating line.");
  assertStringIncludes(p, "If you cannot quote it, you have not verified it");
});

Deno.test("the prompt asks for priority, confidence, a diff-overlapping location and one overall verdict", () => {
  const p = CODE_REVIEW_SYSTEM_PROMPT;
  assertStringIncludes(p, 'priority="P0|P1|P2|P3"');
  assertStringIncludes(p, 'confidence="');
  assertStringIncludes(p, 'file="');
  assertStringIncludes(p, 'lines="');
  assertStringIncludes(p, "must overlap the change under review");
  assertStringIncludes(p, "<code-review-overall");
  assertStringIncludes(p, 'correctness="correct|incorrect"');
});

// ── Parser: old and new formats ───────────────────────────────────────────

Deno.test("an old-format finding still parses, with its priority derived from its level", () => {
  const text = `<code-review-finding title="Race in session update" level="high">
**Issue**: x
</code-review-finding>`;
  assertEquals(parseCodeReviewFindings(text), [
    { title: "Race in session update", level: "high", priority: "P1", description: "**Issue**: x" },
  ]);
});

Deno.test("a new-format finding parses priority, confidence, file and line range in any attribute order", () => {
  const text = `<code-review-finding priority="P0" title="Drops rows on retry" confidence="0.9" file="src/a.ts" lines="12-15" level="critical">
Body text.
</code-review-finding>`;
  assertEquals(parseCodeReviewFindings(text), [{
    title: "Drops rows on retry",
    level: "critical",
    priority: "P0",
    confidence: 0.9,
    file: "src/a.ts",
    lines: { start: 12, end: 15 },
    description: "Body text.",
  }]);
});

Deno.test("level is derived from priority when only the priority is given, so old consumers still sort it", () => {
  const [f] = parseCodeReviewFindings(`<code-review-finding title="T" priority="P2" lines="7">b</code-review-finding>`);
  assertEquals(f.level, "medium");
  assertEquals(f.priority, "P2");
  assertEquals(f.lines, { start: 7, end: 7 });
});

Deno.test("malformed confidence and line values are dropped, not guessed", () => {
  const [f] = parseCodeReviewFindings(
    `<code-review-finding title="T" level="low" confidence="very" lines="abc">b</code-review-finding>`,
  );
  assertEquals(f.confidence, undefined);
  assertEquals(f.lines, undefined);
  const [g] = parseCodeReviewFindings(`<code-review-finding title="T" level="low" confidence="7">b</code-review-finding>`);
  assertEquals(g.confidence, 1); // clamped into 0..1
});

Deno.test("the priority/level mapping round-trips", () => {
  for (const [p, l] of [["P0", "critical"], ["P1", "high"], ["P2", "medium"], ["P3", "low"]] as const) {
    assertEquals(levelForPriority(p), l);
    assertEquals(priorityForLevel(l), p);
  }
  assertEquals(priorityForLevel("whatever"), undefined);
});

Deno.test("the overall verdict parses; a missing one is null", () => {
  assertEquals(
    parseCodeReviewOverall(
      `findings...\n<code-review-overall correctness="incorrect" confidence="0.8">The retry path drops rows.</code-review-overall>`,
    ),
    { correctness: "incorrect", confidence: 0.8, explanation: "The retry path drops rows." },
  );
  assertEquals(
    parseCodeReviewOverall(`<code-review-overall confidence="0.7" correctness="correct">Fine.</code-review-overall>`),
    { correctness: "correct", confidence: 0.7, explanation: "Fine." },
  );
  assertEquals(parseCodeReviewOverall("no verdict here"), null);
  assertEquals(parseCodeReviewOverall(`<code-review-overall correctness="maybe">x</code-review-overall>`), null);
});

Deno.test("the example in the prompt parses with the shipped parser", () => {
  const findings = parseCodeReviewFindings(CODE_REVIEW_SYSTEM_PROMPT);
  assert(findings.some((f) => f.confidence !== undefined && f.file && f.lines));
  assert(parseCodeReviewOverall(CODE_REVIEW_SYSTEM_PROMPT) !== null);
});

// ── Diff overlap ──────────────────────────────────────────────────────────

const DIFF = `diff --git a/src/a.ts b/src/a.ts
index 1..2 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -10,3 +10,5 @@ fn
 x
+y
+z
@@ -40,0 +44,2 @@
+q
+r
diff --git a/src/gone.ts b/src/gone.ts
--- a/src/gone.ts
+++ /dev/null
@@ -1,3 +0,0 @@
-a
`;

Deno.test("findings are marked by whether their location overlaps the reviewed diff", () => {
  const base = { title: "t", level: "high", description: "d" };
  const out = markDiffOverlap([
    { ...base, file: "src/a.ts", lines: { start: 12, end: 12 } }, // inside hunk 10-14
    { ...base, file: "src/a.ts", lines: { start: 30, end: 31 } }, // between hunks
    { ...base, file: "/home/u/app/.worktrees/s/src/a.ts", lines: { start: 44, end: 50 } }, // absolute, overlaps 44-45
    { ...base, file: "src/other.ts", lines: { start: 1, end: 2 } }, // not in the diff
    { ...base, file: "src/new.ts", lines: { start: 100, end: 100 } }, // untracked file: wholly new
    { ...base, file: "src/a.ts" }, // file only
    { ...base }, // no location: unknown, left unmarked
  ], DIFF, ["src/new.ts"]);
  assertEquals(out.map((f) => f.inDiff), [true, false, true, false, true, true, undefined]);
});

Deno.test("no diff known: findings are left unmarked", () => {
  const f = { title: "t", level: "high", description: "d", file: "x.ts", lines: { start: 1, end: 1 } };
  assertEquals(markDiffOverlap([f], null, [])[0].inDiff, undefined);
});
