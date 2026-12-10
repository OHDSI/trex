// setCoderAutoMode. In auto mode (the default) the coder's approval gates go
// to its reviewer first (core's auto-review.ts) and only the ones it cannot
// clear reach the thread. The team switches it per thread with
// "/trex auto on" or "/trex auto off"; askCodeAgent sends the mode with every
// turn, so the switch applies from the coder's next turn.
import { defineTool } from "eve/tools";
import { setAutoMode, type QueryFn } from "../lib/state.ts";

export async function setCoderAutoModeCore(
  sql: QueryFn,
  sessionId: string,
  input: { enabled: boolean },
): Promise<{ autoMode: boolean }> {
  await setAutoMode(sql, sessionId, input.enabled === true);
  return { autoMode: input.enabled === true };
}

export default defineTool({
  description:
    "Turn the coder's auto mode on or off for this thread. Call it only when a teammate explicitly " +
    "asks, e.g. '/trex auto off' or '/trex auto on'. Auto mode on (the default): a reviewer approves " +
    "routine coder actions and blocks risky ones, and only what it cannot decide comes to the thread. " +
    "Off: every gated coder action comes to the thread for approval. Confirm the new setting in one line.",
  inputSchema: {
    type: "object",
    properties: { enabled: { type: "boolean", description: "true for auto mode on, false for off." } },
    required: ["enabled"],
  },
  execute: (input, ctx) => {
    if (!ctx?.sql) throw new Error("setCoderAutoMode: ctx.sql unavailable");
    return setCoderAutoModeCore(ctx.sql, ctx.sessionId, input as { enabled: boolean });
  },
});
