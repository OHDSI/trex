// Steering (Codex "steer"): a message a human sends while a top-level turn is
// running reaches the model at the NEXT step boundary of that same turn,
// instead of waiting in agents.turn_followups for the turn to end.
//
// How it gets there: handler.ts's startTurn already queues a message that
// lands on a busy session (queueFollowUp). Between steps, runner.ts calls this
// module's prepareStep, which drains the queue (only rows with no child
// origin — see store.takeSteerableFollowUps) and adds what it took to the
// step's prompt as one user message, joined the same way startTurn joins
// drained followups into a turn's message. The drain only takes anything
// while the turn's row is still `running`; a turn ended from another worker
// takes nothing and is stopped (onTurnStopped).
//
// Persisted as a `user-message` step on the running turn (V16) and announced
// live as `message.steered`, so a replay is the conversation the model saw
// (context/history.ts places it before the next assistant output). This
// mirrors how a drained followup that STARTS a turn is persisted: it becomes
// part of the stored conversation the moment it leaves the queue.
//
// Top-level turns only. A child's mid-turn delivery is runner.ts's
// makePrepareStep, with its own (different) semantics.
//
// Kept out of runner.ts on purpose: the runner wires this with one line, so
// other changes to step preparation (e.g. mid-turn compaction) can compose
// with it. It works on the SDK's raw per-step `messages` (initial prompt plus
// the responses so far), so anything that rewrites those messages should run
// on this function's output, not before it.
// deno-lint-ignore-file no-explicit-any
import type { AgentStore } from "./store.ts";
import type { AgentEvent } from "./events.ts";

export interface SteerDeps {
  sessionId: string;
  turnId: string;
  store: Pick<AgentStore, "takeSteerableFollowUps">;
  emit: (e: AgentEvent) => void;
  // runner.ts's own persist(), so the step takes the turn's next seq.
  persist: (kind: string, name: string | null, payload: unknown) => Promise<unknown>;
  // Called when the drain finds this turn's row no longer running — it was
  // cancelled, stopped or reaped from another worker, whose abort cannot
  // reach this one (aborts.ts). The runner aborts the turn here, so it stops
  // at this step rather than running to the end with its result discarded.
  // `error` is the row's error, e.g. TURN_CANCELLED_ERROR.
  onTurnStopped?: (error: string | null) => void;
}

export function makeSteer(deps: SteerDeps) {
  // Every message steered into this turn, with where it was delivered: the
  // length of the step's message list at that moment. ai applies a
  // prepareStep `messages` override to ONE step only and rebuilds the next
  // step's list from the initial prompt plus responses, so each step has to
  // get them all back, in place. Never cleared: a retried attempt (retry.ts)
  // restarts from the initial prompt, and the queue no longer holds what the
  // abandoned attempt drained.
  const steered: Array<{ at: number; text: string }> = [];

  const prepareStep = async ({ messages }: { messages: any[] }) => {
    let taken: string[] = [];
    let stopped: { error: string | null } | undefined;
    try {
      const drain = await deps.store.takeSteerableFollowUps(deps.sessionId, deps.turnId);
      if (drain.turnRunning) taken = drain.messages;
      else stopped = { error: drain.turnError };
    } catch (e) {
      // Nothing was taken, so nothing is lost: the rows stay queued for the
      // end-of-turn chain. A failed drain must not fail the step.
      console.error(`agents: steering drain failed for session ${deps.sessionId} (left queued):`, e);
    }
    if (stopped) {
      // Nothing was taken: what is queued belongs to the next turn. Aborting
      // stops the model call; the throw stops the step from starting at all,
      // which an abort alone does not guarantee (the SDK only hands the
      // signal to the provider).
      deps.onTurnStopped?.(stopped.error);
      throw new Error(`agents: turn ${deps.turnId} is no longer running (${stopped.error ?? "ended elsewhere"})`);
    }
    if (taken.length > 0) {
      const text = taken.join("\n\n");
      steered.push({ at: messages.length, text });
      deps.emit({ type: "message.steered", data: { turnId: deps.turnId, text } });
      await deps.persist("user-message", null, { text });
    }
    if (steered.length === 0) return {};
    return { messages: withSteered(messages, steered) };
  };

  // Same shape as makePrepareStep's, so runner.ts can treat both alike.
  // Nothing to settle: `steered` is per turn and never re-drained.
  const commit = () => {};

  return { prepareStep, commit };
}

function withSteered(messages: any[], steered: Array<{ at: number; text: string }>): any[] {
  const out: any[] = [];
  let i = 0;
  for (const s of steered) {
    const at = Math.min(s.at, messages.length);
    while (i < at) out.push(messages[i++]);
    out.push({ role: "user", content: s.text });
  }
  while (i < messages.length) out.push(messages[i++]);
  return out;
}
