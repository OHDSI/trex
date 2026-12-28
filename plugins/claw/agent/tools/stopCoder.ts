// stopCoder — interrupt the coder's running turn when the team asks ("/trex
// stop", "stop", "cancel that"). Calls core's POST /eve/v1/session/:id/cancel
// on the thread's coder session (claw.orchestrations.code_session_id): the
// coder's model call stops, any gate it is parked on is denied, and its next
// turn is told the previous one was interrupted. Messages queued for the coder
// stay queued and ride its next turn.
//
// No eval stub: the eval harness stubs askCodeAgent, so no coder turn is ever
// running there to stop.
import { defineTool } from "eve/tools";
import { cancelCodeTurn, type TokioClient } from "../lib/code-session.ts";
import { tokioClientFromGlobal } from "../lib/tokio.ts";
import { readOrchestration, type QueryFn } from "../lib/state.ts";
import { effectiveUserId } from "./askCodeAgent.ts";

export interface StopDeps {
  cancel?: typeof cancelCodeTurn;
}

export interface StopResult {
  stopped: boolean;
  reply: string;
  error?: string;
}

// Exported separately so this is testable without going through defineTool's
// execute plumbing (same shape as recordDecisionCore/resolveCore).
export async function stopCoderCore(
  sql: QueryFn,
  client: TokioClient,
  ctx: { sessionId: string; userId?: string },
  deps: StopDeps = {},
): Promise<StopResult> {
  const cancel = deps.cancel ?? cancelCodeTurn;
  const codeSessionId = (await readOrchestration(sql, ctx.sessionId))?.codeSessionId;
  if (!codeSessionId) {
    return { stopped: false, reply: "There is no coder session on this thread — nothing to stop." };
  }
  const out = await cancel(client, { codeSessionId, userId: ctx.userId });
  if (out.error) {
    return { stopped: false, error: out.error, reply: `Could not stop the coder (${out.error}).` };
  }
  if (!out.cancelled) {
    return { stopped: false, reply: "The coder isn't working on anything right now — nothing to stop." };
  }
  return {
    stopped: true,
    reply: "Stopped the coder. Anything it was in the middle of may be partly done; tell me what to do next.",
  };
}

export default defineTool({
  description:
    "Stop the coding agent's current work. Call this when a teammate asks to stop or cancel the " +
    "coder, e.g. '/trex stop', 'stop', 'cancel that', 'hold on, stop'. It interrupts the coder's " +
    "running turn (and denies any approval it is waiting on). Post the returned `reply` to the " +
    "thread in one line. Do NOT call askCodeAgent in the same turn unless the team also gave a new " +
    "instruction.",
  inputSchema: { type: "object", properties: {} },
  execute: (_input, ctx) => {
    if (!ctx?.sql) throw new Error("stopCoder: ctx.sql unavailable");
    const userId = effectiveUserId(ctx.userId, (k) => Deno.env.get(k));
    const client = tokioClientFromGlobal();
    if (!client) throw new Error("stopCoder: Trex.req unavailable");
    return stopCoderCore(ctx.sql, client, { sessionId: ctx.sessionId, userId });
  },
});
