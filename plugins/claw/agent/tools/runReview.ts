// runReview — runs one of devx's maintained check agents (code, security, QA,
// design reviews, plus the docs-update writer) and returns its structured
// findings. For "docs" the agent WRITES documentation into the app's docs
// website on the SHARED workspace and its findings are the pages touched — so
// during a facilitated task (where work lives on a feature worktree) claw
// instead asks the coder to run its documenting skill; this kind is for
// standalone docs updates outside a task.
//
// Why this exists: without it the only way for claw to get a review is to ask the
// coding agent to "do a security review", which improvises one from a general-purpose
// coder. That path never loads devx's review system prompts, never applies their tool
// allowlists or step caps, and writes nothing to devx.agent_results — so the review is
// absent from the app's review history in the devx UI. This tool drives the same
// endpoint the devx UI's review buttons do, so a review requested in Discord and one
// clicked in the browser are the same run, stored the same way.
//
// Transport mirrors code-stream.ts: a direct loopback fetch carrying a minted user
// token, not Trex.req — the review agent runs for minutes and the inter-service
// channel buffers the whole response under a 30s timeout.
import { defineTool } from "eve/tools";
import { apiBase, mintToken } from "../lib/code-stream.ts";
import { effectiveUserId } from "./askCodeAgent.ts";
import { isEvalMode, evalStubs } from "../lib/eval-stubs.ts";
import { readDecisions, readOrchestration, type QueryFn } from "../lib/state.ts";
import { checksDeclinedBy } from "../lib/checks-decision.ts";

const KINDS = ["code", "security", "qa", "design", "docs"] as const;
export type ReviewKind = typeof KINDS[number];

export interface ReviewFinding {
  title: string;
  level: string;
  description: string;
  // Code review (devx's Codex-style rubric). Absent on other kinds and on
  // results from before it — absent confidence means unknown, not low.
  priority?: string;
  confidence?: number;
  file?: string;
  lines?: { start: number; end: number };
  /** false = located outside the reviewed diff (pre-existing code). */
  inDiff?: boolean;
}

/** The code review's ship / don't-ship verdict. */
export interface ReviewOverall {
  correctness: "correct" | "incorrect";
  confidence?: number;
  explanation: string;
}

/** Findings left out of the posted list, by reason. */
export interface OmittedFindings {
  lowConfidence: number;
  outsideChange: number;
}

// The thread is read by several people deciding whether to ship; a finding
// the reviewer itself is unsure of costs all of them attention. Below this it
// is counted, not listed. CLAW_REVIEW_MIN_CONFIDENCE overrides it (0..1).
export const DEFAULT_MIN_CONFIDENCE = 0.5;

export function minConfidenceFrom(env: (k: string) => string | undefined): number {
  const raw = env("CLAW_REVIEW_MIN_CONFIDENCE");
  if (raw === undefined || raw.trim() === "") return DEFAULT_MIN_CONFIDENCE;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : DEFAULT_MIN_CONFIDENCE;
}

const LEVEL_PRIORITY: Record<string, string> = { critical: "P0", high: "P1", medium: "P2", low: "P3" };

/** P0..P3 from the finding's priority, else its level; null when neither maps. */
export function priorityOf(f: ReviewFinding): string | null {
  const p = f.priority?.toUpperCase();
  if (p && /^P[0-3]$/.test(p)) return p;
  return LEVEL_PRIORITY[(f.level ?? "").toLowerCase()] ?? null;
}

/**
 * The findings worth listing to the team, most severe first (then most
 * confident), and how many were left out: below `minConfidence`, or located
 * outside the reviewed change. A finding with no confidence is kept. A P0/P1
 * finding is never hidden just for being outside the change — the overlap
 * check is a heuristic, and a blocker is worth a look; it is listed, and the
 * report marks it as outside the change.
 */
export function selectFindings(
  findings: ReviewFinding[],
  minConfidence: number,
): { shown: ReviewFinding[]; omitted: OmittedFindings } {
  const omitted: OmittedFindings = { lowConfidence: 0, outsideChange: 0 };
  const shown: ReviewFinding[] = [];
  for (const f of findings) {
    const blocker = /^P[01]$/.test(priorityOf(f) ?? "");
    if (f.inDiff === false && !blocker) omitted.outsideChange++;
    else if (typeof f.confidence === "number" && f.confidence < minConfidence) omitted.lowConfidence++;
    else shown.push(f);
  }
  const rank = (f: ReviewFinding) => {
    const p = priorityOf(f);
    return p ? Number(p[1]) : 4;
  };
  shown.sort((a, b) => rank(a) - rank(b) || (b.confidence ?? 0) - (a.confidence ?? 0));
  return { shown, omitted };
}

// "complete" is the ONLY status whose empty findings list means "nothing
// found". A review that stopped early (no reply, step cap, timeout, a stream
// that ended without its result) is "incomplete"; a task branch with nothing
// on it is "no_changes". Reporting either as "0 findings" is how a review that
// never saw the change once came back as a clean result.
export type ReviewStatus = "complete" | "incomplete" | "no_changes" | "error";

export interface RunReviewResult {
  kind: ReviewKind;
  status: ReviewStatus;
  reviewId?: string;
  /** The findings to relay: filtered and ordered (selectFindings). */
  findings: ReviewFinding[];
  /** Level counts over ALL findings, listed or not. */
  counts: Record<string, number>;
  /** Code review's verdict, when the review gave one. */
  overall?: ReviewOverall;
  /** Findings not in `findings`, by reason. */
  omitted?: OmittedFindings;
  /** True only for a complete review that reported NO findings at all —
   * an empty `findings` list can also mean every finding was filtered out. */
  clean?: boolean;
  error?: string;
  /** What was reviewed: the task's own worktree, or the shared app workspace. */
  target?: "task-worktree" | "shared";
  /** Why a task review fell back to the shared workspace, when it did. */
  targetNote?: string;
  /** One line to post as-is; never claims a clean result it did not get. */
  report: string;
}

// Kinds that review the task's change and so must run in the task's worktree.
// qa/design test the running dev server; docs writes into the shared tree.
const TASK_SCOPED_KINDS: ReadonlySet<ReviewKind> = new Set(["code", "security"]);

export function reviewReport(r: Omit<RunReviewResult, "report">): string {
  const s = discordSafe(rawReviewReport(r));
  return s.length > MAX_REPORT_CHARS ? `${s.slice(0, MAX_REPORT_CHARS - 1)}…` : s;
}

function rawReviewReport(r: Omit<RunReviewResult, "report">): string {
  const name = r.kind === "docs" ? "docs update" : `${r.kind} review`;
  const where = r.target === "shared" && r.targetNote
    ? ` (ran on the shared app workspace, not the task's worktree: ${r.targetNote})`
    : "";
  switch (r.status) {
    case "no_changes":
      return `The ${name} did not run: no changes found to review on the task's worktree.`;
    case "incomplete":
      return `The ${name} did not complete${r.error ? ` (${r.error.replace(/^The review did not complete:\s*/i, "").replace(/\.$/, "")})` : ""} — ` +
        `this is NOT a clean result; nothing can be said about the change yet${where}.`;
    case "error":
      return `The ${name} could not run: ${r.error ?? "unknown error"}${where}.`;
    case "complete":
      return completeReport(name, r, where);
  }
}

// Discord caps a message at 2000 characters; leave room for a title.
const MAX_REPORT_CHARS = 1800;
const MAX_LISTED = 8;
const MAX_SNIPPET = 220;
const MAX_EXPLANATION = 300;
const MAX_TITLE = 120;
// Room kept for the closing notes line while findings are listed.
const NOTES_RESERVE = 200;

function clip(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/**
 * Text posted to a shared Discord thread comes from model output (titles,
 * bodies, file names). Defence in depth beside allowed_mentions: no user,
 * role or channel mention syntax, no @everyone/@here, and no code fence that
 * would swallow the rest of the message.
 */
export function discordSafe(s: string): string {
  return s
    .replace(/`{3,}/g, "'".repeat(3))
    .replace(/<(@[!&]?|#)/g, "<\u200b$1")
    .replace(/@(everyone|here)/gi, "@\u200b$1");
}

/** The first sentence-ish of a finding's body, minus markdown labels. */
function snippet(description: string): string {
  const firstPara = description.split(/\n\s*\n/)[0] ?? "";
  const text = firstPara.replace(/\*\*[A-Za-z ]+\*\*:\s*/g, "").replace(/\s+/g, " ").trim();
  return text.length > MAX_SNIPPET ? `${text.slice(0, MAX_SNIPPET - 1).trimEnd()}…` : text;
}

function findingLine(f: ReviewFinding): string {
  const p = priorityOf(f);
  const loc = f.file
    ? `\`${f.file.replace(/`/g, "'")}${f.lines ? `:${f.lines.start === f.lines.end ? f.lines.start : `${f.lines.start}-${f.lines.end}`}` : ""}\``
    : null;
  const meta = [loc, typeof f.confidence === "number" ? `confidence ${f.confidence.toFixed(2)}` : null]
    .filter(Boolean).join(", ");
  const body = snippet(f.description ?? "");
  const outside = f.inDiff === false ? " — outside the change" : "";
  return `- ${p ? `[${p}] ` : ""}${clip(f.title ?? "", MAX_TITLE)}${meta ? ` (${meta})` : ""}${outside}${body ? `: ${body}` : ""}`;
}

function completeReport(name: string, r: Omit<RunReviewResult, "report">, where: string): string {
  const o = r.overall;
  const verdict = o
    ? `patch is ${o.correctness}${typeof o.confidence === "number" ? ` (confidence ${o.confidence.toFixed(2)})` : ""}`
    : null;
  const omitted = r.omitted ?? { lowConfidence: 0, outsideChange: 0 };
  const total = Object.values(r.counts).reduce((a, b) => a + b, 0) || r.findings.length;

  let head: string;
  if (verdict) {
    const explanation = o!.explanation ? ` ${clip(o!.explanation, MAX_EXPLANATION)}` : "";
    head = r.findings.length === 0 && total === 0
      ? `The ${name} completed: ${verdict}, no findings${where}.${explanation}`
      : `The ${name} completed: ${verdict}${where}.${explanation}`;
  } else {
    if (total === 0) return `The ${name} completed and reported no findings${where}.`;
    const parts = Object.entries(r.counts).map(([level, n]) => `${n} ${level}`).join(", ");
    head = `The ${name} completed with ${total} finding(s)${parts ? ` (${parts})` : ""}${where}.`;
  }

  const lines = [head];
  let used = head.length;
  let listed = 0;
  for (const f of r.findings) {
    if (listed >= MAX_LISTED) break;
    const line = findingLine(f);
    if (used + 1 + line.length + NOTES_RESERVE > MAX_REPORT_CHARS) break;
    lines.push(line);
    used += 1 + line.length;
    listed++;
  }
  const notes: string[] = [];
  if (listed < r.findings.length) notes.push(`${r.findings.length - listed} more not listed`);
  if (omitted.lowConfidence > 0) {
    notes.push(`${omitted.lowConfidence} lower-confidence finding${omitted.lowConfidence === 1 ? "" : "s"} not listed`);
  }
  if (omitted.outsideChange > 0) {
    notes.push(`${omitted.outsideChange} finding${omitted.outsideChange === 1 ? "" : "s"} outside the change not listed`);
  }
  if (notes.length > 0) lines.push(`${notes.join("; ")} (see the devx UI).`);
  const out = lines.join("\n");
  // Backstop: head and notes are bounded, but never post past the cap.
  return out.length > MAX_REPORT_CHARS ? `${out.slice(0, MAX_REPORT_CHARS - 1)}…` : out;
}

function withReport(r: Omit<RunReviewResult, "report">): RunReviewResult {
  return { ...r, report: reviewReport(r) };
}

export interface ReviewAvailability {
  available: string[];
  unavailable: Array<{ kind: string; reason: string }>;
}

// qa/design drive a browser against the app's dev server. Offering them when it
// is not running produced 19 failed review attempts and zero successes, so the
// menu asks this first and omits what cannot run.
export function availabilityFrom(state: { devServerRunning: boolean }): ReviewAvailability {
  const available: string[] = ["code", "security"];
  const unavailable: Array<{ kind: string; reason: string }> = [];
  if (state.devServerRunning) {
    available.push("qa", "design");
  } else {
    unavailable.push(
      { kind: "qa", reason: "the app's dev server is not running" },
      { kind: "design", reason: "the app's dev server is not running" },
    );
  }
  return { available, unavailable };
}

// The exact status buildBrowserReviewMessage (devx's security_routes.ts) checks
// before running qa/design: GET .../apps/:id/server/status, requiring
// status === "running" AND a port. Probing here lets the checks menu skip what
// would fail instead of learning that from a wasted review attempt.
export async function probeDevServerState(
  appId: string,
  userId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ devServerRunning: boolean }> {
  try {
    const token = await mintToken(userId);
    const res = await fetchImpl(`${apiBase()}/apps/${appId}/server/status`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return { devServerRunning: false };
    const body = await res.json();
    return { devServerRunning: body?.status === "running" && !!body?.port };
  } catch {
    // Unreachable API, non-JSON body, etc. — treat as "not running" rather
    // than throwing out of a probe whose whole point is to avoid a failure.
    return { devServerRunning: false };
  }
}

/**
 * The coder session whose worktree a review of `appId` should target: the
 * thread's own coder session, when it works on that app. devx derives the
 * worktree from it server-side (functions/task_review.ts) — claw never sends
 * a path.
 */
export async function taskCodeSessionFor(
  sql: QueryFn | undefined,
  clawSessionId: string | undefined,
  appId: string,
  kind: ReviewKind,
): Promise<string | undefined> {
  if (!sql || !clawSessionId || !TASK_SCOPED_KINDS.has(kind)) return undefined;
  const o = await readOrchestration(sql, clawSessionId);
  if (!o?.codeSessionId || o.appId !== appId) return undefined;
  return o.codeSessionId;
}

// The probe is the first step of the checks question (ship-coding-task.md step
// 10). When the ledger already says no PR / no checks, the probe answers with
// that instead of an availability list, so claw never reaches the menu. Null
// (probe as normal) on any ledger read failure.
export async function probeSkipFromLedger(
  sql: QueryFn | undefined,
  sessionId: string | undefined,
): Promise<{ available: string[]; unavailable: Array<{ kind: string; reason: string }>; skipChecks: true; reason: string } | null> {
  if (!sql || !sessionId) return null;
  try {
    const d = checksDeclinedBy(await readDecisions(sql, sessionId));
    if (!d) return null;
    return {
      available: [],
      unavailable: [],
      skipChecks: true,
      reason:
        `The team already settled this — "${d.question}: ${d.decision}" is in the decision ledger, and no PR / ` +
        "no checks means no checks. Do NOT post the checks menu or ask the checks question. Say in one line what " +
        "you recorded and proceed past the checks step (skip any PR the team declined) to closing the loop.",
    };
  } catch (e) {
    console.error("runReview: could not read the decision ledger, probing as normal:", e);
    return null;
  }
}

export async function runReviewCore(
  appId: string,
  kind: ReviewKind,
  userId: string,
  fetchImpl: typeof fetch = fetch,
  opts: { codeSessionId?: string; mint?: (userId: string) => Promise<string>; minConfidence?: number } = {},
): Promise<RunReviewResult> {
  const token = await (opts.mint ?? mintToken)(userId);
  const res = await fetchImpl(`${apiBase()}/apps/${appId}/${kind}/review`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(opts.codeSessionId ? { codeSessionId: opts.codeSessionId } : {}),
  });
  const targetHeader = res.headers.get("x-devx-review-target");
  const target: RunReviewResult["target"] = targetHeader === "task-worktree" || targetHeader === "shared"
    ? targetHeader
    : undefined;
  // Only worth saying when a task was named and the review still could not
  // use its worktree — the report must not let that pass for a task review.
  const targetNote = opts.codeSessionId && target === "shared"
    ? clip(res.headers.get("x-devx-review-target-note") ?? "devx did not use the task's worktree", 200)
    : undefined;
  const where = { ...(target ? { target } : {}), ...(targetNote ? { targetNote } : {}) };

  // The QA and design reviews drive a browser against the app's dev server and
  // refuse to run when it is down; that arrives as a JSON error, not a stream.
  const contentType = res.headers.get("content-type") ?? "";
  if (!res.ok || !contentType.includes("text/event-stream")) {
    let detail = `HTTP ${res.status}`;
    let code: string | undefined;
    try {
      const body = await res.json();
      if (body?.error) detail = body.error;
      if (typeof body?.code === "string") code = body.code;
    } catch {
      // non-JSON body — keep the status line
    }
    const status: ReviewStatus = code === "no_changes" ? "no_changes" : "error";
    return withReport({ kind, status, findings: [], counts: {}, error: detail, ...where });
  }

  // Drain the SSE stream. Progress events (chunk / tool_call_start / step) drive the
  // devx UI and are not useful here; the terminal event carries the persisted review.
  let review: { id?: string; findings?: ReviewFinding[]; overall?: ReviewOverall | null } | undefined;
  // devx ends a run that failed or did not finish with a `<prefix>_error`
  // frame instead of a review; `incomplete` marks one that ran but stopped
  // before reporting (no reply, step cap).
  let failure: { error: string; incomplete: boolean } | undefined;
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const evt = JSON.parse(payload);
        if (evt?.review) review = evt.review;
        else if (typeof evt?.type === "string" && evt.type.endsWith("_error")) {
          failure = { error: String(evt.error ?? "the review failed"), incomplete: evt.incomplete === true };
        }
      } catch {
        // partial or non-JSON frame — the next chunk completes it
      }
    }
  }

  if (!review || !Array.isArray(review.findings)) {
    // A run error (timeout, a failed turn) is as unfinished as a run that
    // stopped early: either way the change was not reviewed.
    const error = failure?.error ?? "the review ended without reporting a result";
    return withReport({ kind, status: "incomplete", findings: [], counts: {}, error, ...where });
  }
  const counts: Record<string, number> = {};
  for (const f of review.findings) {
    const level = (f.level ?? "unknown").toLowerCase();
    counts[level] = (counts[level] ?? 0) + 1;
  }
  const { shown, omitted } = selectFindings(
    review.findings,
    opts.minConfidence ?? minConfidenceFrom((k) => Deno.env.get(k)),
  );
  const o = review.overall;
  const overall: ReviewOverall | undefined =
    o && (o.correctness === "correct" || o.correctness === "incorrect")
      ? {
        correctness: o.correctness,
        ...(typeof o.confidence === "number" ? { confidence: o.confidence } : {}),
        explanation: String(o.explanation ?? ""),
      }
      : undefined;
  return withReport({
    kind,
    status: "complete",
    reviewId: review.id,
    ...(overall ? { overall } : {}),
    findings: shown,
    counts,
    omitted,
    clean: review.findings.length === 0,
    ...where,
  });
}

export default defineTool({
  description:
    "Run one of devx's check agents against an app and return its findings. `kind` is " +
    "'code', 'security', 'qa', 'design' (reviews) or 'docs' (writes feature documentation " +
    "into the app's docs website; findings list the pages touched). Prefer this over asking " +
    "the coding agent to improvise: it uses devx's maintained prompts and stores the result " +
    "in the app's history, so the team can re-read it in the devx UI. Runs take minutes. " +
    "'qa' and 'design' drive a browser and need the app's dev server running — they " +
    "return an error saying so if it is not. 'docs' works on the SHARED app workspace — " +
    "during a facilitated task whose work lives on a feature worktree, have the coder run " +
    "its documenting-d2e-features skill instead so the docs land on the feature branch. " +
    "'code' and 'security' run against this thread's task worktree (the coder's branch) when " +
    "the thread has a coder session on that app. Post the returned `report` line: only " +
    "`clean: true` (status 'complete' with no findings at all) means 'nothing found' — an empty " +
    "`findings` list alone may just mean everything was filtered out (see `omitted`); 'incomplete' " +
    "means the review did not finish and 'no_changes' means there was nothing to review; " +
    "never report either as '0 findings'. A code review's `overall` is its ship / don't-ship verdict " +
    "(patch is correct/incorrect, with confidence); `findings` are already filtered to the ones above the " +
    "confidence threshold, most severe first, and `omitted` counts the rest — the `report` says all of that. " +
    "Report the findings; do not fix anything without asking first. Call with " +
    "`probe: true` (no `kind` needed) BEFORE offering checks: it returns which kinds " +
    "are actually runnable right now, without running anything, so you never offer a " +
    "check that is known to fail. If the team already said no PR / no checks, the probe " +
    "returns `skipChecks: true` with a reason instead — then do not offer checks at all.",
  inputSchema: {
    type: "object",
    properties: {
      app: {
        type: "string",
        description: "devx app id (from listApps) to review.",
      },
      kind: {
        type: "string",
        enum: [...KINDS],
        description: "Which review to run. Not needed when `probe` is true.",
      },
      probe: {
        type: "boolean",
        description:
          "Check availability instead of running anything. Returns " +
          "{available, unavailable} — 'code' and 'security' are always available; " +
          "'qa' and 'design' need the app's dev server and are reported unavailable " +
          "with a reason when it is not running.",
      },
    },
    required: ["app"],
  },
  execute: async (input, ctx) => {
    if (input.probe) {
      const skip = await probeSkipFromLedger(ctx?.sql, ctx?.sessionId);
      if (skip) return skip;
      if (isEvalMode(ctx)) return availabilityFrom({ devServerRunning: true });
      const userId = effectiveUserId(ctx?.userId, (k) => Deno.env.get(k));
      if (!userId) throw new Error("runReview: no user id — set CLAW_CODE_USER_ID");
      return availabilityFrom(await probeDevServerState(input.app, userId));
    }
    if (isEvalMode(ctx)) return evalStubs.runReview(ctx, input.kind);
    const userId = effectiveUserId(ctx?.userId, (k) => Deno.env.get(k));
    if (!userId) throw new Error("runReview: no user id — set CLAW_CODE_USER_ID");
    if (!input.kind || !KINDS.includes(input.kind)) {
      throw new Error(`runReview: unknown kind '${input.kind}' (expected ${KINDS.join(", ")})`);
    }
    const codeSessionId = await taskCodeSessionFor(ctx?.sql, ctx?.sessionId, input.app, input.kind);
    return await runReviewCore(input.app, input.kind, userId, fetch, { codeSessionId });
  },
});
