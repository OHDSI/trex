import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert";
import {
  availabilityFrom,
  minConfidenceFrom,
  probeSkipFromLedger,
  type ReviewFinding,
  reviewReport,
  runReviewCore,
  selectFindings,
  taskCodeSessionFor,
} from "./runReview.ts";

Deno.test("code and security are always available", () => {
  const got = availabilityFrom({ devServerRunning: false });
  assertEquals(got.available, ["code", "security"]);
});

Deno.test("qa and design need the dev server and say so when missing", () => {
  const got = availabilityFrom({ devServerRunning: false });
  assertEquals(got.unavailable, [
    { kind: "qa", reason: "the app's dev server is not running" },
    { kind: "design", reason: "the app's dev server is not running" },
  ]);
});

Deno.test("everything is available with a dev server", () => {
  const got = availabilityFrom({ devServerRunning: true });
  assertEquals(got.available, ["code", "security", "qa", "design"]);
  assertEquals(got.unavailable, []);
});

// ── Task worktree targeting and incomplete reviews ─────────────────────

const mint = () => Promise.resolve("tok");

function sse(frames: unknown[], headers: Record<string, string> = {}): Response {
  const body = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("");
  return new Response(body, { headers: { "content-type": "text/event-stream", ...headers } });
}

function recordingFetch(res: () => Response) {
  const calls: Array<{ url: string; body: unknown }> = [];
  const f = ((url: string, init?: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
    return Promise.resolve(res());
  }) as unknown as typeof fetch;
  return { f, calls };
}

function orchestrationSql(row: { code_session_id: string | null; app_id: string | null } | null) {
  return (_q: string, _p?: unknown[]) =>
    Promise.resolve({
      rows: row ? [{ session_id: "claw-1", event_cursor: 0, decisions: [], ...row }] : [],
    });
}

Deno.test("a code review targets the thread's coder session, so devx runs it in the task worktree", async () => {
  const codeSessionId = await taskCodeSessionFor(
    orchestrationSql({ code_session_id: "sess-42", app_id: "app-1" }),
    "claw-1",
    "app-1",
    "code",
  );
  assertEquals(codeSessionId, "sess-42");
  const { f, calls } = recordingFetch(() =>
    sse([{ type: "code_review_done", review: { id: "r1", findings: [] } }], { "x-devx-review-target": "task-worktree" })
  );
  const r = await runReviewCore("app-1", "code", "u1", f, { codeSessionId, mint });
  assertEquals(calls[0].body, { codeSessionId: "sess-42" });
  assert(calls[0].url.endsWith("/apps/app-1/code/review"));
  assertEquals(r.status, "complete");
  assertEquals(r.target, "task-worktree");
  assertEquals(r.report, "The code review completed and reported no findings.");
});

Deno.test("no task worktree is targeted for another app, a kind that is not task-scoped, or no coder yet", async () => {
  const sql = orchestrationSql({ code_session_id: "sess-42", app_id: "app-1" });
  assertEquals(await taskCodeSessionFor(sql, "claw-1", "app-2", "code"), undefined);
  assertEquals(await taskCodeSessionFor(sql, "claw-1", "app-1", "qa"), undefined);
  assertEquals(await taskCodeSessionFor(sql, "claw-1", "app-1", "docs"), undefined);
  assertEquals(await taskCodeSessionFor(orchestrationSql(null), "claw-1", "app-1", "security"), undefined);
  assertEquals(await taskCodeSessionFor(undefined, "claw-1", "app-1", "code"), undefined);
  const { f, calls } = recordingFetch(() => sse([{ type: "code_review_done", review: { id: "r1", findings: [] } }]));
  await runReviewCore("app-1", "code", "u1", f, { mint });
  assertEquals(calls[0].body, {});
});

Deno.test("a task review that fell back to the shared workspace says so in its report", async () => {
  const { f } = recordingFetch(() =>
    sse([{ type: "review_done", review: { id: "r1", findings: [] } }], {
      "x-devx-review-target": "shared",
      "x-devx-review-target-note": "the task has no worktree yet",
    })
  );
  const r = await runReviewCore("app-1", "security", "u1", f, { codeSessionId: "sess-42", mint });
  assertEquals(r.target, "shared");
  assertEquals(r.targetNote, "the task has no worktree yet");
  assertStringIncludes(r.report, "not the task's worktree: the task has no worktree yet");
});

Deno.test("a review that ended without its result is incomplete, never 0 findings", async () => {
  const { f } = recordingFetch(() =>
    sse([
      { type: "code_review_progress", message: "Analyzing..." },
      {
        type: "code_review_error",
        error: "The review did not complete: the review agent ended without a reply (it likely ran out of steps).",
        incomplete: true,
      },
    ])
  );
  const r = await runReviewCore("app-1", "code", "u1", f, { codeSessionId: "sess-42", mint });
  assertEquals(r.status, "incomplete");
  assertEquals(r.findings, []);
  assertStringIncludes(r.report, "The code review did not complete");
  assertStringIncludes(r.report, "ran out of steps");
  assertStringIncludes(r.report, "NOT a clean result");
  assert(!/0 findings|no findings/i.test(r.report), r.report);
});

Deno.test("a stream that closes with no review and no error is incomplete too", async () => {
  const { f } = recordingFetch(() => sse([{ type: "review_progress", message: "Starting review agent..." }]));
  const r = await runReviewCore("app-1", "security", "u1", f, { mint });
  assertEquals(r.status, "incomplete");
  assertStringIncludes(r.report, "did not complete");
  assert(!/no findings/i.test(r.report), r.report);
});

Deno.test("a run error (timeout) is reported as incomplete, not clean", async () => {
  const { f } = recordingFetch(() =>
    sse([{ type: "review_error", error: "eve turn timed out after 5400000ms" }])
  );
  const r = await runReviewCore("app-1", "security", "u1", f, { mint });
  assertEquals(r.status, "incomplete");
  assertStringIncludes(r.report, "timed out");
});

Deno.test("a task branch with nothing on it is no_changes, not a clean review", async () => {
  const { f } = recordingFetch(() =>
    Response.json(
      { error: "No changes found to review on the task's worktree (branch claw/sess-42).", code: "no_changes" },
      { status: 409 },
    )
  );
  const r = await runReviewCore("app-1", "code", "u1", f, { codeSessionId: "sess-42", mint });
  assertEquals(r.status, "no_changes");
  assertEquals(r.report, "The code review did not run: no changes found to review on the task's worktree.");
});

Deno.test("a complete review with findings reports them with counts and lists them", () => {
  const report = reviewReport({
    kind: "security",
    status: "complete",
    findings: [{ title: "t", level: "high", description: "d" }],
    counts: { high: 1 },
  });
  assertEquals(report, "The security review completed with 1 finding(s) (1 high).\n- [P1] t: d");
});

// ── Codex-style verdict and confidence filtering ──────────────────────────

const F = (over: Partial<ReviewFinding>): ReviewFinding => ({ title: "t", level: "medium", description: "d", ...over });

Deno.test("findings below the confidence threshold or outside the change are counted, not listed", () => {
  const { shown, omitted } = selectFindings([
    F({ title: "weak", confidence: 0.3 }),
    F({ title: "solid", confidence: 0.8 }),
    F({ title: "old-format" }), // no confidence: unknown is not low
    F({ title: "elsewhere", confidence: 0.95, inDiff: false }),
    F({ title: "at threshold", confidence: 0.5 }),
  ], 0.5);
  assertEquals(shown.map((f) => f.title).sort(), ["at threshold", "old-format", "solid"]);
  assertEquals(omitted, { lowConfidence: 1, outsideChange: 1 });
});

Deno.test("shown findings are ordered most severe first, then by confidence", () => {
  const { shown } = selectFindings([
    F({ title: "p2 sure", priority: "P2", confidence: 0.99 }),
    F({ title: "p0", priority: "P0", confidence: 0.6 }),
    F({ title: "high level only", level: "high" }),
    F({ title: "p1 sure", priority: "P1", confidence: 0.9 }),
    F({ title: "p3", level: "low", confidence: 0.9 }),
  ], 0.5);
  assertEquals(shown.map((f) => f.title), ["p0", "p1 sure", "high level only", "p2 sure", "p3"]);
});

Deno.test("the threshold is configurable through CLAW_REVIEW_MIN_CONFIDENCE, default 0.5", () => {
  assertEquals(minConfidenceFrom(() => undefined), 0.5);
  assertEquals(minConfidenceFrom((k) => (k === "CLAW_REVIEW_MIN_CONFIDENCE" ? "0.7" : undefined)), 0.7);
  assertEquals(minConfidenceFrom(() => "not a number"), 0.5);
  assertEquals(minConfidenceFrom(() => "3"), 0.5);
});

Deno.test("runReviewCore returns the verdict and only the findings worth the team's attention", async () => {
  const { f } = recordingFetch(() =>
    sse([{
      type: "code_review_done",
      review: {
        id: "r9",
        overall: { correctness: "incorrect", confidence: 0.8, explanation: "The retry path drops rows." },
        findings: [
          F({ title: "Speculative", priority: "P2", level: "medium", confidence: 0.2 }),
          F({
            title: "Drops rows on retry",
            priority: "P1",
            level: "high",
            confidence: 0.9,
            file: "src/a.ts",
            lines: { start: 12, end: 15 },
            description: "**Issue**: The retry loop resets `offset` to 0, so rows fetched before the failure are skipped.\n\n**Impact**: data loss",
            inDiff: true,
          }),
        ],
      },
    }], { "x-devx-review-target": "task-worktree" })
  );
  const r = await runReviewCore("app-1", "code", "u1", f, { codeSessionId: "s", mint, minConfidence: 0.5 });
  assertEquals(r.status, "complete");
  assertEquals(r.overall, { correctness: "incorrect", confidence: 0.8, explanation: "The retry path drops rows." });
  assertEquals(r.findings.map((x) => x.title), ["Drops rows on retry"]);
  assertEquals(r.omitted, { lowConfidence: 1, outsideChange: 0 });
  assertEquals(r.counts, { medium: 1, high: 1 });
  assertEquals(
    r.report,
    "The code review completed: patch is incorrect (confidence 0.80). The retry path drops rows.\n" +
      "- [P1] Drops rows on retry (`src/a.ts:12-15`, confidence 0.90): The retry loop resets `offset` to 0, so rows fetched before the failure are skipped.\n" +
      "1 lower-confidence finding not listed (see the devx UI).",
  );
});

Deno.test("a clean verdict with no findings says so in one line", () => {
  const report = reviewReport({
    kind: "code",
    status: "complete",
    findings: [],
    counts: {},
    overall: { correctness: "correct", confidence: 0.9, explanation: "Small, well-tested change." },
  });
  assertEquals(report, "The code review completed: patch is correct (confidence 0.90), no findings. Small, well-tested change.");
});

Deno.test("the Discord report stays compact: long descriptions are clipped and the list is capped", () => {
  const findings = Array.from({ length: 12 }, (_, i) =>
    F({ title: `Issue ${i}`, priority: "P2", confidence: 0.9, description: "x".repeat(1000) })
  );
  const report = reviewReport({
    kind: "code",
    status: "complete",
    findings,
    counts: { medium: 12 },
    overall: { correctness: "incorrect", confidence: 0.7, explanation: "Several problems." },
  });
  assert(report.length < 1900, `report is ${report.length} chars`);
  assertStringIncludes(report, "- [P2] Issue 0");
  assertStringIncludes(report, "more not listed");
});

function ledgerSql(decisions: Array<{ question: string; decision: string }>) {
  return () => Promise.resolve({ rows: [{ decisions: decisions.map((x) => ({ at: "2026-12-22T00:00:00Z", ...x })) }] });
}

Deno.test("probe answers skipChecks when the ledger says no PR", async () => {
  const got = await probeSkipFromLedger(ledgerSql([{ question: "PR scope", decision: "No — test task" }]), "s1");
  assert(got);
  assertEquals(got!.skipChecks, true);
  assertEquals(got!.available, []);
  assert(got!.reason.includes("PR scope: No — test task"));
});

Deno.test("probe proceeds normally without a decline", async () => {
  assertEquals(await probeSkipFromLedger(ledgerSql([]), "s1"), null);
  assertEquals(await probeSkipFromLedger(undefined, "s1"), null);
  assertEquals(await probeSkipFromLedger(() => Promise.reject(new Error("x")), "s1"), null);
});

// ── Review fixes: P0/P1 outside the diff, the length cap, clean, Discord ───

Deno.test("a P0/P1 finding outside the diff is listed, marked as outside the change; lower ones are counted", () => {
  const { shown, omitted } = selectFindings([
    F({ title: "p1 elsewhere", priority: "P1", confidence: 0.9, inDiff: false, file: "src/x.ts" }),
    F({ title: "p0 elsewhere", level: "critical", inDiff: false }),
    F({ title: "p2 elsewhere", priority: "P2", confidence: 0.9, inDiff: false }),
  ], 0.5);
  assertEquals(shown.map((f) => f.title), ["p0 elsewhere", "p1 elsewhere"]);
  assertEquals(omitted, { lowConfidence: 0, outsideChange: 1 });
  const report = reviewReport({ kind: "code", status: "complete", findings: shown, counts: { critical: 1, high: 1, medium: 1 }, omitted });
  assertStringIncludes(report, "p1 elsewhere");
  assertStringIncludes(report, "outside the change");
});

Deno.test("the report never exceeds 1800 chars, even with a huge verdict explanation and notes", () => {
  const findings = Array.from({ length: 12 }, (_, i) =>
    F({ title: `Issue ${i} ${"t".repeat(70)}`, priority: "P2", confidence: 0.9, file: `src/${"d/".repeat(40)}f${i}.ts`, description: "x".repeat(1000) })
  );
  const report = reviewReport({
    kind: "code",
    status: "complete",
    findings,
    counts: { medium: 12 },
    omitted: { lowConfidence: 3, outsideChange: 4 },
    overall: { correctness: "incorrect", confidence: 0.7, explanation: "e".repeat(3000) },
  });
  assert(report.length <= 1800, `report is ${report.length} chars`);
  assertStringIncludes(report, "- [P2] Issue 0");
  assertStringIncludes(report, "lower-confidence");
  assertStringIncludes(report, "outside the change");
});

Deno.test("a complete review whose findings were all filtered out is not clean", async () => {
  const { f } = recordingFetch(() =>
    sse([{ type: "code_review_done", review: { id: "r1", findings: [F({ confidence: 0.1 })] } }])
  );
  const r = await runReviewCore("app-1", "code", "u1", f, { mint, minConfidence: 0.5 });
  assertEquals(r.status, "complete");
  assertEquals(r.findings, []);
  assertEquals(r.clean, false);
  const { f: f2 } = recordingFetch(() => sse([{ type: "code_review_done", review: { id: "r2", findings: [] } }]));
  assertEquals((await runReviewCore("app-1", "code", "u1", f2, { mint })).clean, true);
});

Deno.test("posted text cannot ping people or break out of code formatting", () => {
  const report = reviewReport({
    kind: "code",
    status: "complete",
    findings: [F({
      title: "Ping <@123> and <@&456> in <#789> @everyone",
      priority: "P1",
      file: "src/we`ird.ts",
      description: "Bad: ```js\nboom()\n``` then @here",
    })],
    counts: { high: 1 },
    overall: { correctness: "incorrect", explanation: "see <@!42>" },
  });
  for (const bad of ["<@123>", "<@&456>", "<#789>", "<@!42>", "@everyone", "@here", "```", "we`ird"]) {
    assert(!report.includes(bad), `report contains ${bad}: ${report}`);
  }
});
