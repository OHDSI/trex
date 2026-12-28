// Stream event vocabulary, reconciled against real eve (npm `eve@0.19.0`,
// see COMPAT.md). Verified two ways: eve's *public* docs
// (docs/concepts/sessions-runs-and-streaming.md — event names, high-level
// semantics) AND, because the docs undersell how strict the wire shape
// actually is, eve's bundled client source
// (dist/src/protocol/message.js's create*Event() builders and
// dist/src/evals/runner/derive-run-facts.js, which is what `eve eval`'s
// `t.calledTool()`/`t.succeeded()` actually read off the stream) — live
// end-to-end against the real `eve eval` CLI (see COMPAT.md's e2e section).
//
// Every eve event is `{ type, data }` — NOT flat fields on the event
// itself. This file mirrors that envelope and the `data` shapes eve's own
// client code destructures (`actions[].kind/callId/toolName/input`,
// `result.kind/callId/toolName/output`, `messageSoFar`, etc.), not just the
// prose event names. We implement the core turn/message/action/session
// lifecycle eve documents, and additively extend `actions.requested`'s
// action items with `clientOnly` so a frontend can tell a client-rendered
// proposal card from a server-executed tool call. We do NOT implement eve's
// full vocabulary (subagent.*, compaction.*, authorization.*, reasoning.*,
// step.*) — see COMPAT.md for the exact list and why.
//
// message.completed IS implemented (added after a live `eve eval --url` run
// against a real eve target proved it load-bearing, not cosmetic): eve's own
// client (`#client/session-utils.js`'s `extractCompletedMessage`, which
// backs `t.reply` and the `includes()`/`messageIncludes` eval assertion)
// only reads the final assistant text off a `message.completed` event whose
// `finishReason !== "tool-calls"` — it never falls back to
// `message.appended`'s `messageSoFar`. Without it, `t.reply` is always
// `null` and any eval asserting on reply text fails even though the turn
// completed successfully and the text was streamed. See COMPAT.md's
// eve-eval section for the exact run that surfaced this.
//
// session.waiting / session.failed ARE included despite the smaller
// vocabulary, even though we have no multi-turn "parked" durability: eve's
// own client (`MessageResponse.result()`) ends its per-turn read
// specifically on session.waiting, session.completed, or session.failed —
// NOT on turn.completed/turn.failed (confirmed in derive-run-facts.js's
// `TURN_EPILOGUE_EVENT_TYPES`). Without one of those three, a real eve
// client (including `eve eval`) hangs forever after a turn finishes. We
// emit session.waiting right after a successful turn.completed (our "turn
// ended, ready for the next message" is eve's "session parked between
// turns") and session.failed right after turn.failed. We never emit
// session.completed (no concept of a session reaching a terminal,
// non-resumable end).

export interface ActionRequestItem {
  kind: "tool-call";
  callId: string;
  toolName: string;
  input: unknown;
  clientOnly?: boolean; // additive, not part of eve's shape — see COMPAT.md
}

export interface ActionResultData {
  kind: "tool-result";
  callId: string;
  toolName: string;
  output: unknown;
}

export interface InputRequestItem {
  requestId: string;
  action: { kind: "tool-call"; callId: string; toolName: string; input: unknown };
}

export type AgentEvent =
  | { type: "turn.started"; data: { turnId: string; sequence: number } }
  | { type: "message.appended"; data: { turnId: string; messageDelta: string; messageSoFar: string } }
  | { type: "message.completed"; data: { turnId: string; message: string; finishReason: string } }
  | { type: "actions.requested"; data: { turnId: string; actions: ActionRequestItem[] } }
  // `error` accompanies a `failed` result from a tool that threw (runner.ts's
  // tool-error case); eve's translator carries it onto call.settled.
  | {
    type: "action.result";
    data: {
      turnId: string;
      result: ActionResultData;
      status: "completed" | "failed";
      error?: { code: string; message: string };
    };
  }
  // `reminder` marks a RE-announcement of a request already asked (see
  // approval-gate.ts): same requestId, so a relay can re-post the card
  // without a consumer mistaking it for a second, distinct request.
  | { type: "input.requested"; data: { turnId: string; requests: InputRequestItem[]; reminder?: boolean } }
  // usage/finishReason are additive here (eve puts them on step.completed,
  // which we don't implement — see COMPAT.md) rather than turn.completed.
  // The cache/reasoning fields are set by runner.ts where the provider reports
  // them (totals over the turn's steps); lastStepInputTokens is the final
  // request's prefill, which compaction reads as the context size.
  | {
    type: "turn.completed";
    data: {
      turnId: string;
      usage?: {
        inputTokens?: number;
        outputTokens?: number;
        lastStepInputTokens?: number;
        cacheReadInputTokens?: number;
        cacheWriteInputTokens?: number;
        reasoningTokens?: number;
      };
      finishReason?: string;
    };
  }
  // `cancelled` marks a turn the user interrupted (POST .../cancel). Kept on
  // turn.failed rather than a new terminal type so every existing reader of
  // turn ends (channel delivery, claw's code-session cursor) still sees one;
  // the v27 stream translates it to eve's `turn.cancelled` (stream-v27.ts).
  | { type: "turn.failed"; data: { turnId: string; message: string; cancelled?: boolean } }
  // Trex extension: a message sent while this turn was running was delivered
  // to it at a step boundary (service/steer.ts) instead of waiting for the
  // turn to end. Persisted as a `user-message` step and replayed as this same
  // event, so it counts toward a replay cursor like any other stored step.
  | { type: "message.steered"; data: { turnId: string; text: string } }
  // turnId: set only by the stream route's cross-worker fallback, which knows
  // which turn it is reporting on (handler.ts's startCrossWorkerFallback).
  | { type: "session.waiting"; data: { wait: "next-user-message"; turnId?: string } }
  | { type: "session.failed"; data: { sessionId: string; message: string; turnId?: string } }
  // Trex extension (not part of eve's documented vocabulary — see
  // COMPAT.md): an authored tool's ToolContext.emit(name, data) call,
  // published verbatim as `{name, payload: data}`. Persisted as an
  // `agents.steps` row with `kind: 'custom'` (runner.ts's toolEmit; the
  // steps.kind CHECK constraint was widened for this in
  // migrations/V2__custom_steps.sql), so — unlike turn.started/
  // input.requested/session.waiting/session.failed above — this one IS
  // replayable (handler.ts's stepToEvent maps a `custom` step straight back
  // to `tool.event`).
  | { type: "tool.event"; data: { name: string; payload: unknown } }
  // Trex extension (not part of eve's documented vocabulary): fired when
  // startTurn folds a message into the follow-up queue instead of starting it
  // as a second concurrent turn on a busy session, so a channel adapter with a
  // live delivery subscription can acknowledge receipt instead of the message
  // silently vanishing until the next turn happens to fold it in. Turn-agnostic
  // (no turnId) and live-only — not persisted/replayed — same posture as
  // session.waiting/session.failed above.
  //
  // `deniedPendingGate` is set when the queued message ALSO denied a pending
  // approval gate (handler.ts's startTurn resolves it before queueing). It
  // changes what the acknowledgement can truthfully say: the generic "queued,
  // I'll get to it" line implies the ball is still in the running turn's court,
  // when a denied gate puts it back in the human's — the gate is closed and
  // their reply is about to drive the revision. Optional so a publisher that
  // never checks a gate can omit it (absent === false).
  | { type: "message.queued"; data: { text: string; deniedPendingGate?: boolean } }
  // Trex extension (not part of eve's documented vocabulary): fired by the
  // periodic stale-turn sweep (service/sweep.ts) when it reaps one or more
  // turns stuck `running` on this session — the same recovery handler.ts's
  // lazy on-message reap performs, just triggered by the sweep's timer
  // instead of a new message arriving. Turn-agnostic (no single turnId — a
  // sweep tick can reap more than one stale turn on a session) and
  // live-only, same wire posture as message.queued above (not
  // persisted/replayed) — but UNLIKE message.queued, a subscriber missing
  // this event is a KNOWN LIMITATION, not an acceptable outcome. A reap only
  // happens ≥2 hours after the turn started, and the dominant cause of a
  // stuck turn is a worker crash/redeploy — in exactly that case the isolate
  // that held the subscription is gone, so this publishes into an empty
  // subscriber set and the human is told nothing. Best-effort delivery is
  // frequently lost for this event specifically; making it reliable needs a
  // durable out-of-band delivery path (e.g. via agents.channel_sessions) —
  // tracked as a follow-up, not fixed here.
  | { type: "turn.reaped"; data: { count: number; reason: "stale" } }
  // Trex extension (not part of eve's documented vocabulary): pre-turn
  // context compaction replaced the oldest turns of this session (see
  // context/compact.ts). Emitted so a user watching the stream can see WHY
  // the agent's memory of early turns just changed shape, rather than
  // silently discovering it mid-answer.
  //
  // `warning` carries the reason the summarizer could not run, and is
  // present exactly when `via` is "drop" — the spec's error table requires a
  // warning event on that path, because dropping turns loses information a
  // summary would have kept and the user is the only one who can supply it
  // again. Turn-agnostic (compaction runs BEFORE the turn is created, so
  // there is no turnId yet) and live-only, same wire posture as
  // message.queued/turn.reaped above.
  | {
    type: "context.compacted";
    // `midTurn` marks a compaction INSIDE a running turn (context/midturn.ts):
    // it carries that turn's id, and replacedTurnSeqTo is -1 because no whole
    // turn was replaced.
    data: { via: "summary" | "drop"; replacedTurnSeqTo: number; warning?: string; midTurn?: boolean; turnId?: string };
  }
  // Trex extension (not part of eve's documented vocabulary): a model call
  // was refused with a 429/5xx/connection error and will be retried after
  // `delayMs` (see service/retry.ts). Emitted so a client can show "rate
  // limited, retrying in 10s" instead of appearing hung — the backoff
  // schedule tops out at a 60s wait, long enough that silence reads as a hang.
  //
  // `phase` says WHICH model call is being retried, because they fail
  // differently from the user's point of view: "turn" is the turn's own
  // streamText, "compaction" is the pre-turn summarization call whose failure
  // silently degrades to dropping the oldest turns. Turn-agnostic when
  // `phase` is "compaction" (compaction runs BEFORE the turn is created, so
  // there is no turnId yet) — same wire posture as context.compacted above:
  // live-only, not persisted, not replayed.
  | {
    type: "model.retrying";
    data: {
      turnId?: string;
      phase: "turn" | "compaction";
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      reason: string;
    };
  };
