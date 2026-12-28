// Per-conversation link between a claw channel session and the shared Code
// agent session it is facilitating. claw is a facilitator, not a state machine:
// it needs only enough to keep talking to the SAME Code session across the
// parked Discord turns — the Code session id and the stream cursor. All the
// conversational memory (the discussion, clarifications, decisions) lives in
// claw's own replayed session history, not here.
import { type ChannelEntry, channelEntriesIn, humanMessagesIn, turnMessageText, type HumanMessage } from "./human-message.ts";
import { redactSecrets } from "./redact.ts";

export type QueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;

// A single settled decision, so a hand-off carries what the channel already
// agreed instead of re-opening it. Append-only: a reversal is recorded as a
// NEW entry, never an edit of an earlier one (see renderDecisionLedger).
export interface Decision {
  at: string; // ISO timestamp, set by appendDecision
  question: string;
  decision: string;
}

export interface Orchestration {
  sessionId: string; // claw session id (PK)
  codeSessionId: string | null; // the shared Code agent session, once opened
  eventCursor: number; // position in the Code session's event stream
  appId: string | null; // devx app the Code session is scoped to (fixed per task)
  // The devx chat id used to mirror an eve-transport turn into
  // devx.chats/devx.messages for UI visibility — a DIFFERENT identifier from
  // codeSessionId (which, on the eve transport, holds the eve session id, not
  // a devx chat). Optional like `decisions` below: upsertOrchestration never
  // writes this column (see setDevxChatId, which touches ONLY this column),
  // so callers building an Orchestration to upsert don't need to supply it.
  // readOrchestration always populates it (null when unset).
  devxChatId?: string | null;
  // Optional, not required — upsertOrchestration never writes this column
  // (see below), so callers building an Orchestration to upsert don't need
  // to supply it. readOrchestration always populates it (with
  // [] when there are none) so claw's own instructions (agent.ts's
  // buildInstructions -> renderStateForPrompt) can see the ledger too, not just
  // the coder hand-off in askCore.
  decisions?: Decision[];
  // The coder's auto-review cursor: the newest review this thread has already
  // been told about (V7__auto_review_cursor.sql). Optional like devxChatId —
  // setAutoReviewSince is the only writer.
  autoReviewSince?: string | null;
  // The coder turn the last hand-off waited on (V8__coder_turn_id.sql), so a
  // re-attach after an approval filters the stream to that turn (see
  // code-session.ts's StreamArgs.turnId). Written by upsertOrchestration with
  // every cursor; null when the server reported none.
  codeTurnId?: string | null;
}

interface Row {
  session_id: string;
  code_session_id: string | null;
  event_cursor: number | string;
  app_id: string | null;
  devx_chat_id?: string | null;
  decisions?: Decision[] | null;
  auto_review_since?: string | Date | null;
  code_turn_id?: string | null;
}

export async function readOrchestration(sql: QueryFn, sessionId: string): Promise<Orchestration | null> {
  const { rows } = await sql(
    `SELECT session_id, code_session_id, event_cursor, app_id, decisions, devx_chat_id, auto_review_since, code_turn_id
       FROM claw.orchestrations WHERE session_id = $1`,
    [sessionId],
  );
  const r = rows[0] as Row | undefined;
  if (!r) return null;
  return {
    sessionId: r.session_id,
    codeSessionId: r.code_session_id,
    eventCursor: Number(r.event_cursor) || 0,
    appId: r.app_id ?? null,
    devxChatId: r.devx_chat_id ?? null,
    autoReviewSince: r.auto_review_since ? new Date(r.auto_review_since).toISOString() : null,
    codeTurnId: r.code_turn_id ?? null,
    decisions: Array.isArray(r.decisions) ? r.decisions : [],
  };
}

export async function upsertOrchestration(sql: QueryFn, o: Orchestration): Promise<void> {
  await sql(
    // code_turn_id travels with the cursor: both describe where the thread's
    // read of the coder stands, so a write that moves one must set the other
    // (null included — a turn with no reported id must not leave an older
    // turn's id behind for the next re-attach to filter on).
    `INSERT INTO claw.orchestrations (session_id, code_session_id, event_cursor, app_id, code_turn_id, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (session_id) DO UPDATE SET
       code_session_id = EXCLUDED.code_session_id,
       event_cursor = EXCLUDED.event_cursor,
       app_id = EXCLUDED.app_id,
       code_turn_id = EXCLUDED.code_turn_id,
       updated_at = now()`,
    [o.sessionId, o.codeSessionId, o.eventCursor, o.appId, o.codeTurnId ?? null],
  );
}

// Appends one decision to the ledger. Uses the same upsert-on-conflict shape
// as upsertOrchestration so a decision can be recorded even before a coder
// session exists (code_session_id/app_id start NULL) — but unlike
// upsertOrchestration, the ON CONFLICT branch touches ONLY decisions and
// updated_at. It must NEVER also write code_session_id/app_id: those columns
// hold the live coder-chat link, and a concurrent/later appendDecision must
// not be able to wipe it back to NULL.
export async function appendDecision(
  sql: QueryFn,
  sessionId: string,
  d: Omit<Decision, "at">,
): Promise<void> {
  await sql(
    `INSERT INTO claw.orchestrations (session_id, code_session_id, event_cursor, app_id, decisions, updated_at)
       VALUES ($1, NULL, 0, NULL, jsonb_build_array($2::jsonb), now())
     ON CONFLICT (session_id) DO UPDATE
       SET decisions = claw.orchestrations.decisions || $2::jsonb, updated_at = now()`,
    [sessionId, JSON.stringify({ at: new Date().toISOString(), ...d })],
  );
}

// Sets the devx chat id used to mirror an eve-transport turn into
// devx.chats/devx.messages, in isolation — same ON-CONFLICT-touches-only-this-
// column shape as appendDecision, so this can never clobber the live coder
// session id/app/cursor the main upsertOrchestration write owns.
export async function setDevxChatId(sql: QueryFn, sessionId: string, devxChatId: string): Promise<void> {
  await sql(
    `INSERT INTO claw.orchestrations (session_id, code_session_id, event_cursor, app_id, devx_chat_id, updated_at)
       VALUES ($1, NULL, 0, NULL, $2, now())
     ON CONFLICT (session_id) DO UPDATE
       SET devx_chat_id = EXCLUDED.devx_chat_id, updated_at = now()`,
    [sessionId, devxChatId],
  );
}

export async function readDecisions(sql: QueryFn, sessionId: string): Promise<Decision[]> {
  const { rows } = await sql(`SELECT decisions FROM claw.orchestrations WHERE session_id = $1`, [sessionId]);
  const r = rows[0] as { decisions?: Decision[] } | undefined;
  return Array.isArray(r?.decisions) ? r!.decisions : [];
}

// Renders the ledger oldest-first: it is append-only, so the LAST line is
// whatever is currently true — a reversal shows up as a new line below the
// decision it reverses, never as an edit in place. Whitespace in
// question/decision is collapsed to a single space so a multi-line value
// (e.g. a decision string with an embedded newline) can never break the
// one-bullet-per-line rendering.
const collapseWhitespace = (s: string): string => s.replace(/\s+/g, " ").trim();

export function renderDecisionLedger(ds: Decision[]): string {
  if (ds.length === 0) return "";
  // Only the newest answer per question is rendered: a superseded one is noise
  // in every hand-off, and the ledger otherwise grows without bound.
  const latest = new Map<string, Decision>();
  for (const d of ds) {
    const key = collapseWhitespace(d.question).toLowerCase();
    latest.delete(key);
    latest.set(key, d);
  }
  const lines = [...latest.values()]
    .map((d) => `- ${collapseWhitespace(d.question)}: ${collapseWhitespace(d.decision)}`)
    .join("\n");
  // The coder reads this too, and to it claw is one person — no "team".
  return `Already settled (do NOT re-open these — for the same question, the LATEST entry below is the current answer):\n${lines}\n\n`;
}

export function renderStateForPrompt(o: Orchestration | null): string {
  const session = !o || !o.codeSessionId
    ? "\n\n## Coding-agent session\nNo coding-agent session yet — you have not delegated anything for this conversation. Once the ask is clear, use askCodeAgent to open one."
    : "\n\n## Coding-agent session\nA coding-agent session is active for this conversation (askCodeAgent continues the SAME one). Keep facilitating: relay the team's clarified answers to it and post its replies back to the channel.";
  // claw's OWN instructions need the ledger too, not just the coder
  // hand-off in askCore — otherwise claw is
  // told to "check the decisions already settled" (facilitate-coding-task.md)
  // with no way to actually see them. Reuses renderDecisionLedger rather than
  // a second renderer; unchanged (byte-identical) when there are no decisions.
  const ledger = renderDecisionLedger(o?.decisions ?? []);
  return ledger ? `${session}\n\n${ledger}` : session;
}

// Whether the coder's gates go to its auto-mode reviewer first. A thread with
// no row yet reads as on, the default (V6__coder_auto_mode.sql).
export async function readAutoMode(sql: QueryFn, sessionId: string): Promise<boolean> {
  const { rows } = await sql(`SELECT auto_mode FROM claw.orchestrations WHERE session_id = $1`, [sessionId]);
  const r = rows[0] as { auto_mode?: boolean } | undefined;
  return r?.auto_mode !== false;
}

// Same ON-CONFLICT-touches-only-this-column shape as setDevxChatId.
export async function setAutoMode(sql: QueryFn, sessionId: string, on: boolean): Promise<void> {
  await sql(
    `INSERT INTO claw.orchestrations (session_id, code_session_id, event_cursor, app_id, auto_mode, updated_at)
       VALUES ($1, NULL, 0, NULL, $2, now())
     ON CONFLICT (session_id) DO UPDATE
       SET auto_mode = EXCLUDED.auto_mode, updated_at = now()`,
    [sessionId, on],
  );
}

// Same ON-CONFLICT-touches-only-this-column shape as setDevxChatId.
export async function setAutoReviewSince(sql: QueryFn, sessionId: string, since: string): Promise<void> {
  await sql(
    `INSERT INTO claw.orchestrations (session_id, code_session_id, event_cursor, app_id, auto_review_since, updated_at)
       VALUES ($1, NULL, 0, NULL, $2, now())
     ON CONFLICT (session_id) DO UPDATE
       SET auto_review_since = EXCLUDED.auto_review_since, updated_at = now()`,
    [sessionId, since],
  );
}

const TEAM_MESSAGES = 6;
// Turns read to find them: wake turns and attachment-only posts carry none.
const TEAM_TURNS = 12;
const TEAM_MESSAGE_CHARS = 2_000;

// The latest things teammates wrote in this claw session — their own words
// only (see human-message.ts) — for the coder's reviewer to take
// authorization from (core's auto-review.ts reads them from the turn's
// metadata.senderMessages and trusts them as the user's). History blocks,
// relayed bot text and wake turns are never included.
export async function recentTeamMessages(
  sql: QueryFn,
  sessionId: string,
): Promise<Array<{ author?: string; content: string }>> {
  const { rows } = await sql(
    `SELECT message FROM agents.turns WHERE session_id = $1 ORDER BY seq DESC LIMIT $2`,
    [sessionId, TEAM_TURNS],
  );
  const out: Array<{ author?: string; content: string }> = [];
  for (const r of (rows as Array<{ message: unknown }>).reverse()) {
    const text = turnMessageText(r.message);
    if (text === null) continue;
    for (const m of humanMessagesIn(text)) {
      // Masked before it leaves claw: a pasted credential must not reach the
      // reviewer or be stored in the coder's turn metadata.
      const clean = redactSecrets(m.content);
      const content = clean.length > TEAM_MESSAGE_CHARS ? `${clean.slice(0, TEAM_MESSAGE_CHARS)}…` : clean;
      const last = out[out.length - 1];
      if (last && last.author === m.author && last.content === content) continue;
      out.push(m.author ? { author: m.author, content } : { content });
    }
  }
  return out.slice(-TEAM_MESSAGES);
}

// What the humans wrote in this session's newest turn — the one running now.
export async function latestHumanMessages(sql: QueryFn, sessionId: string): Promise<HumanMessage[]> {
  const { rows } = await sql(
    `SELECT message FROM agents.turns WHERE session_id = $1 ORDER BY seq DESC LIMIT 1`,
    [sessionId],
  );
  const text = turnMessageText((rows[0] as { message?: unknown } | undefined)?.message);
  return text === null ? [] : humanMessagesIn(text);
}

export interface CoderGate {
  // Already approved or denied.
  decided: boolean;
  createdAt: number;
  // The only gate the coder session is waiting on.
  only: boolean;
}

// The coder's gate `requestId`, or null when the session has no such request.
export async function readCoderGate(
  sql: QueryFn,
  codeSessionId: string,
  requestId: string,
): Promise<CoderGate | null> {
  const { rows } = await sql(
    `SELECT request_id, decision, created_at FROM agents.approvals
      WHERE session_id = $1 AND (decision IS NULL OR request_id::text = $2)`,
    [codeSessionId, requestId],
  );
  const all = rows as Array<{ request_id: string; decision: string | null; created_at: string | Date }>;
  const gate = all.find((r) => r.request_id === requestId);
  if (!gate) return null;
  return {
    decided: gate.decision !== null,
    createdAt: new Date(gate.created_at).getTime(),
    only: all.filter((r) => r.decision === null).length === 1,
  };
}

// What people did in this session's channel since `since`, oldest first: what
// started each turn, and what was steered into a running one. Of a turn caused
// by a subagent's result only the human parts count.
export async function channelEntriesSince(
  sql: QueryFn,
  sessionId: string,
  since: number,
): Promise<Array<ChannelEntry & { recordedAt: number }>> {
  const { rows } = await sql(
    `SELECT message, metadata, at FROM (
       SELECT message::text AS message, metadata, started_at AS at
         FROM agents.turns WHERE session_id = $1
       UNION ALL
       SELECT (s.payload->'text')::text, NULL::jsonb, s.started_at
         FROM agents.steps s JOIN agents.turns t ON t.id = s.turn_id
        WHERE t.session_id = $1 AND s.kind = 'user-message'
     ) m WHERE at >= $2::timestamptz ORDER BY at`,
    [sessionId, new Date(since).toISOString()],
  );
  const out: Array<ChannelEntry & { recordedAt: number }> = [];
  for (const r of rows as Array<{ message: unknown; metadata: unknown; at: string | Date }>) {
    const meta = r.metadata as { origin?: unknown; userParts?: unknown } | null;
    const text = turnMessageText(r.message);
    const texts = meta?.origin === "child-result"
      ? (Array.isArray(meta.userParts) ? meta.userParts.filter((p): p is string => typeof p === "string") : [])
      : text === null
      ? []
      : [text];
    const recordedAt = new Date(r.at).getTime();
    for (const t of texts) for (const e of channelEntriesIn(t)) out.push({ ...e, recordedAt });
  }
  return out;
}
