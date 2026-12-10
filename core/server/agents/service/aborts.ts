// The per-worker turn abort registry: how `agent_stop` actually interrupts a
// child instead of merely abandoning it, and how POST /eve/v1/session/:id/cancel
// interrupts a top-level turn.
//
// Scope, stated plainly because the tool description and COMPAT.md both
// promise exactly this and no more: this registry is PER WORKER (per isolate).
// A child's turn registers here on the worker that is running it, and
// `abortChildTurn` can only reach a controller that lives in the SAME
// process. A parent turn running on a different worker — an entirely ordinary
// arrangement, since a child's turn is started fire-and-forget and a parent
// can be woken by a reap on any worker — finds nothing here and falls back to
// what `agent_stop` has always done: mark the child's turns `failed` in the
// database so the parent stops waiting and the result is discarded on
// arrival. That fallback is not a degradation of the interrupt, it is the
// pre-existing behaviour; the interrupt is added on top of it where it is
// reachable.
//
// Making this cross-process would need a notification channel the store does
// not have (there is no LISTEN/NOTIFY wiring in this runtime — see spawn.ts's
// note on agent_wait polling for the same gap), so it is deliberately out of
// scope here rather than half-built.

// Keyed by SESSION id — for a child, the same id `agent_stop` is handed; for
// a top-level session, the id POST /eve/v1/session/:id/cancel names. Every
// running turn on this worker registers here (handler.ts's startTurn), not
// only children, so a human can interrupt a top-level turn too. Entries are
// added when a turn starts and removed when it ends, in that turn's
// `finally`, so a long-lived worker holds one entry per genuinely-running
// turn and nothing else.
const controllers = new Map<string, AbortController>();

/**
 * The abort reason a user cancel carries (the cancel route). Distinguishes an
 * interrupt the user asked for from agent_stop (which aborts with no reason)
 * so the turn can end as "cancelled" rather than "failed". A string, not an
 * Error: ai serializes the reason into its `abort` stream part with
 * getErrorMessage, and a string survives that unchanged.
 */
export const TURN_CANCEL_REASON = "turn cancelled by user";

/**
 * What a cancelled turn's row carries in `agents.turns.error` (status stays
 * `failed` — V1's CHECK allows nothing else, and every reader of `failed`
 * already treats it as "ended, not completed"). history.ts keys the
 * <turn_aborted> note off exactly this text, so it must never change.
 */
export const TURN_CANCELLED_ERROR = "turn cancelled by user";

/** Whether this signal was aborted by a user cancel (not agent_stop, not a timeout). */
export function isUserCancel(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true && signal.reason === TURN_CANCEL_REASON;
}

/**
 * Registers a fresh controller for a turn about to start, replacing any
 * stale entry for the same session (a previous turn that died without
 * clearing — a crash between registration and its `finally`). Returns the
 * controller so the caller can hand its signal to `streamText` and pass the
 * controller itself back to `clearTurnAbort`.
 */
export function registerTurnAbort(sessionId: string): AbortController {
  const controller = new AbortController();
  controllers.set(sessionId, controller);
  return controller;
}

/**
 * Removes a finished turn's controller — the leak guard. Takes the controller
 * it registered, not just the id, so a turn that ends LATE (after a newer turn
 * for the same session has already registered) cannot unregister the newer
 * turn's controller and leave it un-abortable.
 */
export function clearTurnAbort(sessionId: string, controller: AbortController): void {
  if (controllers.get(sessionId) === controller) controllers.delete(sessionId);
}

/**
 * Aborts a turn running on THIS worker. Returns whether one was found:
 * `false` means the turn is running somewhere else (or has already ended),
 * and the caller's database marking is the whole of the stop — see this
 * module's own header. `reason` is handed to the controller; pass
 * TURN_CANCEL_REASON for a user cancel.
 */
export function abortTurn(sessionId: string, reason?: unknown): boolean {
  const controller = controllers.get(sessionId);
  if (!controller) return false;
  if (reason === undefined) controller.abort();
  else controller.abort(reason);
  // Dropped immediately rather than left for the turn's own `finally`: the
  // turn is over as far as anyone is concerned, and a second stop of the same
  // turn should report "not running here" rather than abort a spent
  // controller.
  controllers.delete(sessionId);
  return true;
}

/** Whether a turn for this session is registered (running) on this worker. */
export function hasTurnAbort(sessionId: string): boolean {
  return controllers.has(sessionId);
}

/** Live entries — for tests, and for a leak assertion if one is ever wanted. */
export function liveTurnAborts(): number {
  return controllers.size;
}

// The child-named originals, kept as aliases: agent_stop (spawn.ts) and its
// tests speak of children, and the registry they use is the same one.
export const registerChildTurnAbort = registerTurnAbort;
export const clearChildTurnAbort = clearTurnAbort;
export const abortChildTurn = (sessionId: string): boolean => abortTurn(sessionId);
export const liveChildTurnAborts = liveTurnAborts;
