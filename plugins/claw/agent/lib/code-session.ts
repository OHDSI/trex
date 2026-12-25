// plugins/claw/agent/lib/code-session.ts
// mintToken is shared with the legacy path, which mints the same user token.
import { mintToken } from "./code-stream.ts";
export const CODE_SERVICE = "devx/agents/devx-agent";
// Absolute base: the request rides the intra-cluster Trex.req channel, where the
// listener rebuilds it via `new Request(url)` — which rejects a bare path. Routing
// is keyed on CODE_SERVICE, and the receiving handler anchors on url.pathname, so
// the placeholder host is inert; only an absolute URL clears the Request ctor.
export const CODE_BASE = "http://localhost/plugins/trex/devx-agent";

export interface TokioClient {
  req(url: string, init: { method: string; headers?: Record<string, string>; body?: string }): Promise<Response>;
  /**
   * Optional override for the event stream only. Production leaves it unset so
   * attachCodeStream uses the loopback fetch (see openEventStream for why the
   * channel cannot carry a stream); tests set it to drive the stream from a
   * fake without a live mount.
   */
  stream?(url: string, init: { method: string; headers?: Record<string, string> }): Promise<Response>;
}

export interface RunArgs {
  codeSessionId: string | null;
  message: string;
  userId?: string;
  startCursor: number;
  /** devx app (devx.apps.id) the Code session works in; sent as metadata.appId on EVERY turn. */
  appId?: string | null;
  // Channel attachments relayed verbatim (metadata only, name/url/contentType)
  // — same shape as code-stream.ts's CodeTurnArgs.attachments. devx's
  // readMetadata/materializeAttachments on the receiving end expect exactly
  // this shape; the devx side downloads them into the coder's workspace.
  attachments?: Array<{ name: string; url: string; contentType?: string; author?: string }>;
  // "auto": the coder's gates go to its reviewer first (core's auto-review.ts).
  // Sent on every request so a switch takes effect on the next turn.
  approvalMode?: "ask" | "auto";
  // The team's own recent messages, which the reviewer takes authorization
  // from; claw's relayed wording counts only as evidence.
  senderMessages?: Array<{ author?: string; content: string }>;
  // Auto mode: list the reviews made after this instant (the thread's cursor,
  // see state.ts's autoReviewSince) instead of after this turn's start, so
  // reviews made after a parked turn resumed are not lost.
  autoReviewSince?: string;
  // Invoked on a timer while the event stream is open, independent of events
  // arriving — a long silent tool run (build/test) must not read as dead. See
  // code-stream.ts's HEARTBEAT_MS for why this exists (#238).
  onHeartbeat?: () => void;
  // Bounds the event stream so a hung upstream cannot wedge the caller
  // forever — see code-stream.ts's TURN_TIMEOUT_MS. Defaults to the same value.
  timeoutMs?: number;
}

// Same cadence as code-stream.ts's HEARTBEAT_MS: a Discord thread wants a sign
// of life every few minutes, not sooner.
const HEARTBEAT_MS = 300_000;

// Same bound as code-stream.ts's TURN_TIMEOUT_MS: generous, but finite, so a
// hung stream doesn't wedge the caller until an external reaper intervenes.
const DEFAULT_TIMEOUT_MS = 90 * 60_000;

interface Event { type: string; data?: Record<string, unknown> }

// Event kinds the server can REPLAY, i.e. the ones `startIndex` counts. Derived
// from handler.ts's stepToEvent, which is the only mapping from a persisted
// `agents.steps` row back onto the wire vocabulary: tool-call/client-tool-call →
// actions.requested, tool-result → action.result, text → message.completed,
// finish → turn.completed, error → turn.failed, custom → tool.event. Each is
// emitted live 1:1 with the step it persists (runner.ts emits one action per
// actions.requested and persists exactly one row), so counting these — and only
// these — keeps our cursor equal to the server's index.
// Everything else on the wire is live-only and MUST NOT be counted:
// turn.started, message.appended, input.requested, session.waiting,
// session.failed, message.queued.
//
// Known, tolerated drift: "compaction" steps. The server persists them (a
// mid-turn checkpoint, and a pre-turn summary written into an OLDER turn,
// which shifts every later index), they replay under their raw kind and go out
// live as context.compacted, so no counting here can match the server exactly.
// Each one leaves this cursor one behind, i.e. the next attach replays a little
// of what it already saw. That is harmless as long as the read knows its turn
// (StreamArgs.turnId): a replayed earlier turn's end is counted and skipped,
// never taken for this turn's. Only an over-count would lose events, and
// compaction cannot cause one.
const REPLAYABLE = new Set([
  "actions.requested",
  "action.result",
  "message.completed",
  "turn.completed",
  "turn.failed",
  "tool.event",
  // user-message → message.steered: a message steered into the running turn
  // (core's service/steer.ts) is a stored step like the others.
  "message.steered",
]);

// One tool call the coder has parked on, waiting for a human. Mirrors
// core/server/agents/service/events.ts's InputRequestItem, flattened: the wire
// shape is { requestId, action: { kind, callId, toolName, input } } and only
// requestId/toolName/input are actionable here.
export interface PendingApproval {
  requestId: string;
  toolName: string;
  input: unknown;
}

// Why the event stream stopped. ONLY "input-requested" means the turn is still
// running — parked on a human decision, resumable via resolveCodeApproval +
// reattachCodeTurn. Every other reason means the turn is over.
export type TurnEnd = "completed" | "waiting" | "input-requested" | "stream-ended";

export interface TurnResult {
  codeSessionId: string;
  replyText: string;
  nextCursor: number;
  reason: TurnEnd;
  /** Non-empty only when reason is "input-requested". */
  pending: PendingApproval[];
  /**
   * The stored session id was unknown to the server and this turn ran on a
   * fresh session instead — so the coder has none of the earlier history.
   * Set only on that path, never on an ordinary create.
   */
  restarted?: boolean;
  /** Auto mode only: what the coder's reviewer decided during this turn. */
  autoReviews?: AutoReview[];
  /**
   * The coder turn this read followed (StreamArgs.turnId, or the turn it
   * switched to). Stored with nextCursor so a re-attach filters the same way.
   */
  turnId?: string;
}

// Where a read of the coder's stream had got to when it failed. A failed turn
// (turn.failed, a timeout, a broken stream) still consumed events, and a caller
// that keeps its old cursor replays all of them on the next hand-off —
// including the failed turn's own end, which the next read would otherwise
// have to filter out. Attached to the thrown error (codeProgressOf) so the
// error itself, and what the channel is told, stays exactly as it was.
export interface CodeProgress {
  codeSessionId: string;
  nextCursor: number;
  turnId?: string;
}

const PROGRESS_KEY = "codeProgress";

function withProgress(e: unknown, progress: CodeProgress): unknown {
  if (typeof e === "object" && e !== null && !(PROGRESS_KEY in e)) {
    Object.defineProperty(e, PROGRESS_KEY, { value: progress, enumerable: false });
  }
  return e;
}

/** The stream position a failed turn reached, when the failure carries one. */
export function codeProgressOf(e: unknown): CodeProgress | undefined {
  if (typeof e !== "object" || e === null || !(PROGRESS_KEY in e)) return undefined;
  return (e as Record<string, unknown>)[PROGRESS_KEY] as CodeProgress;
}

// One decision of the coder's auto-mode reviewer (core's auto-review.ts),
// as GET /eve/v1/session/:id/auto-reviews lists it.
export interface AutoReview {
  tool: string;
  decision: "approve" | "deny";
  rationale: string | null;
  // ISO timestamp, millisecond precision (handler.ts's toISOString).
  createdAt?: string;
}

interface StreamArgs {
  codeSessionId: string;
  startCursor: number;
  userId?: string;
  onHeartbeat?: () => void;
  timeoutMs?: number;
  /**
   * The coder turn this read is waiting for (see turnOf). Set, a terminal
   * event of any other turn is counted for the cursor but otherwise skipped.
   * Unset (an older server, or a re-attach that never learned it), the first
   * terminal event ends the read as before.
   */
  turnId?: string;
}

// Which coder turn a message just sent will be answered by, from the session
// route's response (handler.ts's TurnStart): the turn it started, or — when a
// turn was already running and the message was queued behind it — that
// running turn, whose next step may steer the message in and whose end is
// what a caller would have stopped at anyway. Undefined from a server that
// reports neither.
//
// Why it matters: the stream is attached from the stored cursor, and when that
// cursor lags the server's event index (a turn that threw before its cursor was
// stored, a persisted step kind REPLAYABLE does not count) the replay opens
// with the PREVIOUS turn's message.completed and turn.completed. Taking those
// for this turn's end returned the previous reply in under a second while the
// coder was still working — and claw's follow-up then landed in the middle of
// the running turn.
function turnOf(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const b = body as { turnId?: unknown; queued?: unknown; runningTurnId?: unknown };
  if (typeof b.turnId === "string" && b.turnId) return b.turnId;
  if (b.queued === true && typeof b.runningTurnId === "string" && b.runningTurnId) return b.runningTurnId;
  return undefined;
}

function parseRequests(value: unknown): PendingApproval[] {
  if (!Array.isArray(value)) return [];
  const out: PendingApproval[] = [];
  for (const raw of value) {
    if (typeof raw !== "object" || raw === null) continue;
    const item = raw as { requestId?: unknown; action?: { toolName?: unknown; input?: unknown } };
    if (typeof item.requestId !== "string" || !item.requestId) continue;
    out.push({
      requestId: item.requestId,
      toolName: typeof item.action?.toolName === "string" ? item.action.toolName : "unknown",
      input: item.action?.input,
    });
  }
  return out;
}

function headers(userId?: string): Record<string, string> {
  const h: Record<string, string> = { "content-type": "application/json" };
  if (userId) h["x-user-id"] = userId;
  return h;
}

// Ask directly whether a gate is pending (handler.ts's additive, read-only
// GET /pending-approval) instead of relying on `input.requested` arriving on
// a live stream — that event has no stepToEvent mapping (never persisted or
// replayed), so a stream that attaches after it was published sees nothing
// and would otherwise block until the turn's timeout. A plain DB read, so it
// is exact regardless of subscribe timing. Best-effort: a failed query must
// not fail the turn — it just means we fall back to reading the stream.
async function getPendingApproval(
  client: TokioClient,
  args: { codeSessionId: string; userId?: string },
): Promise<PendingApproval | null> {
  try {
    const res = await client.req(
      `${CODE_BASE}/eve/v1/session/${args.codeSessionId}/pending-approval`,
      { method: "GET", headers: headers(args.userId) },
    );
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as { pending?: { requestId: string; tool: string } | null } | null;
    const p = body?.pending;
    // The route mirrors getSinglePendingApproval's shape (requestId/tool), not
    // toolset.ts's input.requested wire shape — no raw tool-call `input` to
    // preview here; coder-approval.ts's renderer already handles that (falls
    // back to "No arguments.").
    return p ? { requestId: p.requestId, toolName: p.tool, input: undefined } : null;
  } catch (e) {
    console.error(`claw: pending-approval query failed for session ${args.codeSessionId} (falling back to the stream):`, e);
    return null;
  }
}

// What the server said, appended to a status-code error so the channel sees a
// cause rather than a number. The plugin route's catch-all already sends one
// (function.ts: `res.status(500).json({ msg: String(err) })`), and dropping it
// is how a hard failure — an agent whose module graph cannot resolve — read as
// a bare "500" in the thread for eleven days while the real message sat in the
// server log.
//
// Capped: this text rides into a chat channel and an agent stack trace would
// otherwise bury the reply. A read failure yields "" rather than throwing — the
// status is the fact we are sure of, and a body-read error must never replace
// it (that would trade one undiagnosable failure for another).
const ERROR_BODY_MAX = 600;

async function serverDetail(res: Response): Promise<string> {
  let raw: string;
  try {
    raw = await res.text();
  } catch {
    return "";
  }
  if (!raw) return "";
  // The route wraps the cause in {"msg": ...}; unwrap it when present so the
  // channel gets the sentence, not the JSON envelope around it.
  let text = raw;
  try {
    const parsed = JSON.parse(raw);
    const msg = parsed?.msg ?? parsed?.error ?? parsed?.message;
    if (typeof msg === "string" && msg) text = msg;
  } catch {
    // Not JSON — use the raw body.
  }
  text = text.replace(/\s+/g, " ").trim();
  if (!text) return "";
  return ` ${text.length > ERROR_BODY_MAX ? `${text.slice(0, ERROR_BODY_MAX)}…` : text}`;
}

export async function runCodeTurn(
  client: TokioClient,
  args: RunArgs,
): Promise<TurnResult> {
  // No `metadata.mode`: an unset mode means the Code agent's readMode() returns
  // undefined, which its filterTools treats as "allow ALL tools" (devx
  // agent.ts:193-194). That is the ONLY mode in which the coder's superpowers
  // skills + subagents are available — its "plan" mode strips the skill/agent
  // tools (PLAN_MODE_TOOLS), and "build" mode strips every tool. So claw always
  // talks to the coder with the full toolset and lets it run its own gated
  // planning/implementation process.
  //
  // metadata.appId scopes the coder to a devx app: its buildInstructions loads
  // that app's project rules and its tools run in the app workspace. Metadata
  // is read per TURN (handler.ts's addTurn), so it rides every request, not
  // just session create.
  //
  // attachments key omitted entirely (not sent as []) when there are none —
  // matches code-stream.ts's `...(attachments?.length ? { attachments } : {})`.
  // profile "channel" selects devx's channel coder profile: the gated-step
  // prompt with the <handoff> reply contract claw parses (handoff-trailer.ts),
  // no preview tools, and no blocking question tool (nobody is at the keyboard).
  const metadata = {
    profile: "channel",
    ...(args.appId ? { appId: args.appId } : {}),
    ...(args.attachments?.length ? { attachments: args.attachments } : {}),
    ...(args.senderMessages?.length ? { senderMessages: args.senderMessages } : {}),
  };
  const turnBody = {
    message: args.message,
    metadata,
    ...(args.approvalMode ? { approvalMode: args.approvalMode } : {}),
  };
  const body = JSON.stringify(turnBody);
  // Session-create only (handler.ts reads it once, at createSession, and never
  // from per-turn metadata): claw WATCHES this coder session and relays its
  // gates to the channel — postApprovalGates posts them, resolveCoderApproval
  // carries the answer back — so an approver really is reachable even though
  // the session is neither channel-bound nor unattended. Without this the hard
  // escalate tier reads it as unapprovable and the ship step's `git push` is
  // denied outright instead of asked. See approval-policy.ts.
  const createBody = JSON.stringify({ ...turnBody, approverReachable: true });

  // The turn the message is answered by rides back on both routes (turnOf).
  let turnId: string | undefined;
  const createSession = async (): Promise<string> => {
    const res = await client.req(`${CODE_BASE}/eve/v1/session`, { method: "POST", headers: headers(args.userId), body: createBody });
    if (!res.ok) throw new Error(`code create failed: ${res.status}${await serverDetail(res)}`);
    const j = await res.json();
    turnId = turnOf(j);
    return j.sessionId as string;
  };

  // 1) Start (create) or continue the turn.
  const turnStartedAt = new Date().toISOString();
  let codeSessionId = args.codeSessionId;
  let startCursor = args.startCursor;
  let restarted = false;
  if (!codeSessionId) {
    codeSessionId = await createSession();
  } else {
    const res = await client.req(`${CODE_BASE}/eve/v1/session/${codeSessionId}`, { method: "POST", headers: headers(args.userId), body });
    // A stored id the server does not know (handler.ts:1642 is this route's
    // only 404): a devx chat id stored before claw moved to eve, a pruned
    // session, a restored database. Open a fresh one ONCE rather than
    // stranding the thread — a second failure throws like any other. The new
    // session has no history, so the cursor restarts with it.
    if (res.status === 404) {
      console.warn(`claw: coder session ${codeSessionId} is unknown to the server (404) — starting a fresh session`);
      codeSessionId = await createSession();
      startCursor = 0;
      restarted = true;
    } else if (!res.ok) {
      throw new Error(`code continue failed: ${res.status}${await serverDetail(res)}`);
    } else {
      // Best effort: a body that is not JSON just means no turn id to go by.
      turnId = turnOf(await res.json().catch(() => null));
    }
  }

  // 2) Stream the turn's events from startCursor until the turn ends. Safe to
  // attach AFTER the message here: everything a turn does before we attach is
  // persisted, so the replay carries it (an approval gate is the one thing that
  // is not — see resolveCoderApproval.ts, which attaches first).
  let result: TurnResult;
  try {
    result = await streamTurn(client, {
      codeSessionId,
      startCursor,
      userId: args.userId,
      onHeartbeat: args.onHeartbeat,
      timeoutMs: args.timeoutMs,
      ...(turnId ? { turnId } : {}),
    });
  } catch (e) {
    // A failure before any event was read (the attach itself) still reports
    // the session: after a 404 restart it is a NEW session, at cursor 0.
    throw withProgress(e, { codeSessionId, nextCursor: startCursor, ...(turnId ? { turnId } : {}) });
  }
  const autoReviews = args.approvalMode === "auto"
    ? await listAutoReviews(client, codeSessionId, args.autoReviewSince ?? turnStartedAt, args.userId)
    : undefined;
  return {
    ...result,
    ...(restarted ? { restarted: true } : {}),
    ...(autoReviews ? { autoReviews } : {}),
  };
}

// Best effort: a failure here must not fail a turn that already ran.
export async function listAutoReviews(
  client: TokioClient,
  codeSessionId: string,
  since: string,
  userId?: string,
): Promise<AutoReview[] | undefined> {
  try {
    const res = await client.req(
      `${CODE_BASE}/eve/v1/session/${codeSessionId}/auto-reviews?since=${encodeURIComponent(since)}`,
      { method: "GET", headers: headers(userId) },
    );
    if (!res.ok) return undefined;
    const body = await res.json() as { reviews?: AutoReview[] };
    return Array.isArray(body.reviews) ? body.reviews : undefined;
  } catch {
    return undefined;
  }
}

// Re-attach to a turn already in flight — used after a parked approval is
// resolved, to collect the REST of that turn. Sending a fresh message instead
// would start a SECOND turn on top of the parked one.
export function reattachCodeTurn(client: TokioClient, args: StreamArgs): Promise<TurnResult> {
  return streamTurn(client, args);
}

// Resolve one parked approval (handler.ts's additive
// POST /eve/v1/session/:id/approval). A refusal is a normal outcome — an
// expired or already-decided request 4xxs — so this reports it instead of
// throwing; only the caller knows whether to re-ask the channel.
export async function resolveCodeApproval(
  client: TokioClient,
  args: { codeSessionId: string; requestId: string; decision: "approve" | "deny"; userId?: string },
): Promise<{ resolved: boolean; error?: string }> {
  const res = await client.req(`${CODE_BASE}/eve/v1/session/${args.codeSessionId}/approval`, {
    method: "POST",
    headers: headers(args.userId),
    body: JSON.stringify({ requestId: args.requestId, decision: args.decision }),
  });
  if (res.ok) return { resolved: true };
  const detail = await res.json().catch(() => ({}));
  const message = (detail as { error?: unknown }).error;
  return { resolved: false, error: `${res.status}: ${typeof message === "string" ? message : "approval not resolved"}` };
}

// Interrupt the coder's running turn (handler.ts's additive
// POST /eve/v1/session/:id/cancel). `cancelled: false` with no error means the
// coder was idle — nothing to stop. A refusal (403/404) is reported, not
// thrown, like resolveCodeApproval: only the caller knows what to tell the
// channel.
export async function cancelCodeTurn(
  client: TokioClient,
  args: { codeSessionId: string; userId?: string },
): Promise<{ cancelled: boolean; error?: string }> {
  const res = await client.req(`${CODE_BASE}/eve/v1/session/${args.codeSessionId}/cancel`, {
    method: "POST",
    headers: headers(args.userId),
    body: "{}",
  });
  if (res.ok) {
    const body = (await res.json().catch(() => ({}))) as { cancelled?: unknown };
    return { cancelled: body.cancelled === true };
  }
  return { cancelled: false, error: `${res.status}:${await serverDetail(res)}`.trim() };
}

// A stream that is already SUBSCRIBED but not yet consumed. The split exists so
// a caller can subscribe BEFORE doing the thing that produces the events it
// needs — handler.ts's stream route subscribes to the live tail before it
// replays (handler.ts:1678-1723), so an attach that has returned cannot miss
// what happens next.
export interface AttachedStream {
  /** Read until the turn ends or parks on a human. */
  collect(): Promise<TurnResult>;
  cancel(): Promise<void>;
}

// The coder's event stream goes over a DIRECT loopback fetch, not Trex.req.
//
// Trex.req is right for the short request/response calls above (create,
// continue, approvals): the channel asserts claw's identity with x-user-id and
// needs no token. It is wrong for a stream. The inter-service channel
// (core/server/plugin/function.ts) buffers a whole response before handing it
// back, under an op_req timeout a coding turn outlives — so attaching the
// event stream through it came back as a BODYLESS 500. The hand-off then
// reported "code stream failed: 500" while the coder's turn carried on
// running, orphaned, in the background: the session row said `running` long
// after the channel had given up.
//
// code-stream.ts reached this same conclusion for the legacy path (see its
// header): a plain HTTP connection streams the turn with no such cap. That
// lesson was lost when the coder moved to the eve session path, which routed
// every call — this one included — through the channel.
//
// The agent mount enforces verify_jwt, so the fetch carries a minted user
// token, granting claw nothing beyond the CLAW_CODE_USER_ID identity it
// already asserts via x-user-id.
export function agentLoopbackBase(): string {
  const root = Deno.env.get("DISCORD_GATEWAY_LOOPBACK_URL")?.trim() || "http://127.0.0.1:33001";
  return `${root.replace(/\/+$/, "")}/plugins/trex/devx-agent`;
}

// The stream route's query. ?turnId= (handler.ts) makes the server's
// cross-worker fallback wait for that turn rather than whichever turn is
// latest when this attach lands, which may still be the previous one.
function streamQuery(args: { startCursor: number; turnId?: string }): string {
  const turn = args.turnId ? `&turnId=${encodeURIComponent(args.turnId)}` : "";
  return `startIndex=${args.startCursor}&streamVersion=26${turn}`;
}

/** Open the turn's event stream. fetchImpl/mint are injected for tests. */
export async function openEventStream(
  args: { codeSessionId: string; startCursor: number; userId?: string; turnId?: string },
  fetchImpl: typeof fetch = fetch,
  mint: (userId: string) => Promise<string> = mintToken,
): Promise<Response> {
  const url = `${agentLoopbackBase()}/eve/v1/session/${args.codeSessionId}/stream?${streamQuery(args)}`;
  const h: Record<string, string> = { ...headers(args.userId) };
  // No user id means nothing to mint for; let the mount reject it so the caller
  // reports that status rather than throwing something less informative here.
  if (args.userId) h["authorization"] = `Bearer ${await mint(args.userId)}`;
  return await fetchImpl(url, { method: "GET", headers: h });
}

export async function attachCodeStream(client: TokioClient, args: StreamArgs): Promise<AttachedStream> {
  // startIndex counts the session's persisted events and so does nextCursor
  // (see REPLAYABLE) — a re-attach resumes exactly where the last one stopped,
  // replaying nothing it has already seen and skipping nothing it has not.
  // client.stream is a test seam; unset in production, where the stream must
  // not ride the channel.
  const res = client.stream
    ? await client.stream(
      `${CODE_BASE}/eve/v1/session/${args.codeSessionId}/stream?${streamQuery(args)}`,
      { method: "GET", headers: headers(args.userId) },
    )
    : await openEventStream(args);
  if (!res.ok || !res.body) throw new Error(`code stream failed: ${res.status}${res.ok ? "" : await serverDetail(res)}`);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  return {
    collect: () => consumeStream(client, reader, args),
    cancel: async () => {
      try { await reader.cancel(); } catch { /* already closed */ }
    },
  };
}

async function streamTurn(client: TokioClient, args: StreamArgs): Promise<TurnResult> {
  const attached = await attachCodeStream(client, args);
  return await attached.collect();
}

// Wraps a would-be terminal return in a pending-approval query first: if a
// gate is pending, that's the real outcome regardless of what the stream did
// or didn't show (a query is exact; the stream is not, for a live-only event
// — see getPendingApproval). Used both before this attach's first read (a gate
// published before we subscribed is otherwise invisible and would block until
// timeoutMs) and at the stream-ended fallback (a connection that closed with
// no terminal event is ambiguous the same way).
async function resultOrPendingGate(
  client: TokioClient,
  args: StreamArgs,
  cursor: number,
  replyText: string,
  fallback: TurnResult,
): Promise<TurnResult> {
  const pending = await getPendingApproval(client, { codeSessionId: args.codeSessionId, userId: args.userId });
  return pending
    ? {
      codeSessionId: args.codeSessionId,
      replyText,
      nextCursor: cursor,
      reason: "input-requested",
      pending: [pending],
      ...(fallback.turnId ? { turnId: fallback.turnId } : {}),
    }
    : fallback;
}

async function consumeStream(
  client: TokioClient,
  reader: ReadableStreamDefaultReader<string>,
  args: StreamArgs,
): Promise<TurnResult> {
  const codeSessionId = args.codeSessionId;
  // A gate published before this attach subscribed is live-only (no
  // stepToEvent mapping) and so is invisible to both replay and the live tail
  // — ask the approvals table directly before ever blocking on a read that
  // may never come (see getPendingApproval).
  const early = await resultOrPendingGate(client, args, args.startCursor, "", {
    codeSessionId, replyText: "", nextCursor: args.startCursor, reason: "stream-ended", pending: [],
    ...(args.turnId ? { turnId: args.turnId } : {}),
  });
  if (early.reason === "input-requested") {
    try { await reader.cancel(); } catch { /* already closed */ }
    return early;
  }
  let buf = "";
  let read = 0;
  let replyText = "";
  // The turn this read waits for (StreamArgs.turnId), and whether any of its
  // events has arrived yet.
  let target = args.turnId;
  let targetSeen = false;
  // Timer-driven, not event-driven: a long tool run (build/test) produces no
  // events for minutes, which is exactly the stretch worth reporting on.
  const beat = args.onHeartbeat
    ? setInterval(args.onHeartbeat, HEARTBEAT_MS)
    : undefined;
  const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    reader.cancel().catch(() => { /* already closed */ });
  }, timeoutMs);
  try {
    // deno-lint-ignore no-constant-condition
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        if (timedOut) throw new Error(`code stream timed out after ${timeoutMs}ms`);
        break;
      }
      buf += value;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const ev = JSON.parse(line) as Event;
        const d = (ev.data ?? {}) as Record<string, unknown>;
        // Counted BEFORE the terminal branches so the cursor includes the event
        // that ended the read, and only for kinds the server can replay.
        // Counted whichever turn it belongs to: the cursor tracks the server's
        // index, which counts every turn's rows.
        if (REPLAYABLE.has(ev.type)) read++;
        const evTurnId = typeof d.turnId === "string" ? d.turnId : undefined;
        if (target) {
          if (evTurnId === target) {
            targetSeen = true;
          } else if (ev.type === "turn.started" && evTurnId && !targetSeen) {
            // turn.started is live-only, so never a replay of an older turn.
            // Turns on a session run one at a time, so another turn starting
            // before any sign of ours means ours was never created: it lost
            // the start race, or its pre-turn work failed, and the server
            // requeued the message for a later turn. Follow the turn that
            // did start rather than wait out the timeout for one that won't.
            target = evTurnId;
            targetSeen = true;
          }
        }
        // Another turn's end — most often the previous turn, replayed because
        // the cursor lags. session.waiting/session.failed are live-only and
        // carry no turnId except from the server's cross-worker fallback (which
        // can report the PREVIOUS turn when we attach before ours exists), so
        // with a target only a tagged one for our turn ends the read. Our own
        // turn always publishes turn.completed/turn.failed first anyway.
        const foreign = target !== undefined && (
          ev.type === "session.waiting" || ev.type === "session.failed"
            ? evTurnId !== target
            : evTurnId !== undefined && evTurnId !== target
        );
        if (foreign && (
          ev.type === "message.completed" || ev.type === "turn.completed" || ev.type === "turn.failed" ||
          ev.type === "session.waiting" || ev.type === "session.failed"
        )) {
          continue;
        }
        if (ev.type === "message.completed") {
          // Step-1 pre-read (runner.ts:182-184): the assistant text field on
          // message.completed is `message` (data: { turnId, message: text,
          // finishReason }). Kept `text`/`content` as defensive fallbacks
          // for other emitters.
          replyText = String(d.text ?? d.content ?? d.message ?? replyText);
        } else if (ev.type === "turn.failed" || ev.type === "session.failed") {
          throw new Error(`code turn failed: ${String(d.message ?? "unknown")}`);
        } else if (ev.type === "input.requested") {
          // The coder is gated on a human: nothing further reaches this stream
          // until the request is decided (toolset.ts parks the turn for 30
          // minutes), so stop reading and hand the request up for the channel
          // to render.
          await reader.cancel();
          return {
            codeSessionId,
            replyText,
            nextCursor: args.startCursor + read,
            reason: "input-requested",
            pending: parseRequests(d.requests),
            ...(target ? { turnId: target } : {}),
          };
        } else if (ev.type === "session.waiting" || ev.type === "turn.completed") {
          await reader.cancel();
          return {
            codeSessionId,
            replyText,
            nextCursor: args.startCursor + read,
            reason: ev.type === "turn.completed" ? "completed" : "waiting",
            pending: [],
            ...(target ? { turnId: target } : {}),
          };
        }
      }
    }
  } catch (e) {
    throw withProgress(e, {
      codeSessionId,
      nextCursor: args.startCursor + read,
      ...(target ? { turnId: target } : {}),
    });
  } finally {
    // Cleared on every exit path — including the throw paths above — so
    // neither timer outlives the stream it measures/bounds.
    if (beat !== undefined) clearInterval(beat);
    clearTimeout(timeout);
    try { await reader.cancel(); } catch { /* already closed */ }
  }
  // The connection closed with no terminal event ever seen — ambiguous
  // whether the turn is genuinely over or a gate published right as it
  // dropped was missed. One more direct check before calling it "ended".
  return await resultOrPendingGate(client, args, args.startCursor + read, replyText, {
    codeSessionId, replyText, nextCursor: args.startCursor + read, reason: "stream-ended", pending: [],
    ...(target ? { turnId: target } : {}),
  });
}
