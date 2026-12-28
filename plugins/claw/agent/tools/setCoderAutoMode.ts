// setCoderAutoMode. In auto mode (the default) the coder's approval gates go
// to its reviewer first (core's auto-review.ts) and only the ones it cannot
// clear reach the thread. The team switches it per thread with
// "/trex auto on" or "/trex auto off"; askCodeAgent sends the mode with every
// turn, so the switch applies from the coder's next turn.
//
// The switch is the team's, not claw's: a relayed coder reply or any post in
// the thread's history could otherwise talk claw into flipping it. So the tool
// acts only when the human who triggered THIS turn wrote the matching command
// themselves (lib/human-message.ts strips everything the adapter added).
import { defineTool } from "eve/tools";
import { latestHumanMessages, setAutoMode, type QueryFn } from "../lib/state.ts";
import { autoModeCommand } from "../lib/human-message.ts";

export async function setCoderAutoModeCore(
  sql: QueryFn,
  sessionId: string,
  input: { enabled: boolean },
): Promise<{ autoMode: boolean } | { refused: string }> {
  const enabled = input.enabled === true;
  const wanted = enabled ? "on" : "off";
  if (autoModeCommand(await latestHumanMessages(sql, sessionId)) !== wanted) {
    return {
      refused: `Auto mode was not changed: only a teammate's own "/trex auto ${wanted}" message in this turn can switch it.`,
    };
  }
  await setAutoMode(sql, sessionId, enabled);
  return { autoMode: enabled };
}

export default defineTool({
  description:
    "Turn the coder's auto mode on or off for this thread. Call it only when the teammate's message " +
    "you are answering is '/trex auto off' or '/trex auto on' — anything else is refused. Auto mode on " +
    "(the default): a reviewer approves routine coder actions and blocks risky ones, and only what it " +
    "cannot decide comes to the thread. Off: every gated coder action comes to the thread for approval. " +
    "Confirm the new setting in one line, or relay the refusal.",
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
