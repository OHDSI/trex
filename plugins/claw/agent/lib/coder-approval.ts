// Rendering the CODER's approval gates in the task thread.
//
// The coder runs in devx's own eve session, which is not channel-bound (devx
// registers no channel adapter), so the runtime cannot render its gates
// anywhere — claw reads the coder's event stream, so claw renders them. It
// reuses the SAME round-trip postChoice.ts already uses: an `eve_choice` select
// whose pick the Discord adapter turns into a "The team selected: <value>"
// resume of claw's own session (adapters/discord.ts's handleComponent). The
// runtime's own Approve/Deny buttons (awaitApproval.ts) are not usable here:
// their callback resolves an approval on CLAW's session, and this request
// belongs to the coder's.
//
// Both outcomes come back the same way, which is why this is a select rather
// than an approve-only gate: a deny must reach the coder too, or its turn sits
// parked until the 30-minute approval timeout.
import { matchGateText } from "eve/core/channels/gate-text.ts";
import { type AttachmentUpload, postChannelMessage } from "./discord-rest.ts";
import type { PendingApproval } from "./code-session.ts";
import type { ChannelEntry } from "./human-message.ts";
import type { CoderGate } from "./state.ts";

// Must match CHOICE_CUSTOM_ID in the Discord adapter's handleComponent branch.
const CHOICE_CUSTOM_ID = "eve_choice";
const AMBER = 0xE67E22;
// Discord caps a select option's value at 100 chars; a requestId is a uuid.
const VALUE_MAX = 100;
// An embed description holds 4096 characters; the rest is the card's own text.
const INPUT_INLINE_MAX = 3600;
const INPUT_PREVIEW_MAX = 1200;

export type ApprovalDecision = "approve" | "deny";

// What claw is told was picked. It has to be self-describing: the adapter
// resumes claw with this literal string, and claw reads the requestId back out
// of it to call resolveCoderApproval.
export function approvalChoiceValue(decision: ApprovalDecision, requestId: string): string {
  const value = `${decision} ${requestId}`;
  // Never truncate: a clipped id posts a gate whose every decision 404s as
  // "unknown or already-decided" with nothing to explain why. Fail here, where
  // the cause is still visible, and let the caller fall back to asking in text.
  if (value.length > VALUE_MAX) {
    throw new Error(`approval requestId too long for a Discord select value (${value.length} > ${VALUE_MAX})`);
  }
  return value;
}

/**
 * What the team last decided about this gate, or null. A button pick names the
 * request. A typed decision counts when it was sent after the gate opened and
 * either names the request or the gate is the only one waiting.
 */
export function teamDecision(
  entries: Array<ChannelEntry & { recordedAt: number }>,
  requestId: string,
  gate: Pick<CoderGate, "createdAt" | "only">,
): ApprovalDecision | null {
  let decision: ApprovalDecision | null = null;
  for (const e of entries) {
    if (e.kind === "pick") {
      const [verb, id, ...rest] = e.value.split(/\s+/);
      if (id === requestId && rest.length === 0 && (verb === "approve" || verb === "deny")) decision = verb;
      continue;
    }
    if ((e.kind === "message" && e.sentAt || e.recordedAt) < gate.createdAt) continue;
    const named = e.content.includes(requestId);
    if (!named && !gate.only) continue;
    const match = matchGateText(e.content.replaceAll(requestId, " ").replaceAll("`", ""));
    if (match?.kind !== "approve" && match?.kind !== "deny") continue;
    // An answer replies to some question of claw's, so a bare "yes" may be
    // about something else.
    if (match.kind === "approve" && e.kind === "answer" && !named && !/^approved?\b/i.test(e.content)) continue;
    decision = match.kind;
  }
  return decision;
}

const ARGUMENTS_UNAVAILABLE = "The arguments could not be read. Open the coder's chat to see them before approving.";

/** One-line human summary of the tool call being gated. */
export function describeToolCall(pending: PendingApproval): string {
  return pending.input === undefined
    ? `${pending.toolName} (${ARGUMENTS_UNAVAILABLE})`
    : `${pending.toolName} ${JSON.stringify(pending.input)}`;
}

// Characters that would render as nothing or reorder the text around them.
const INVISIBLE = /[\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;

// The arguments as the card shows them: in full when they fit, otherwise the
// start of them with the whole text attached.
function renderInput(pending: PendingApproval): { text: string; files?: AttachmentUpload[] } {
  if (pending.input === undefined) return { text: ARGUMENTS_UNAVAILABLE };
  if (pending.input === null) return { text: "No arguments." };
  const full = JSON.stringify(pending.input, null, 2)
    .replace(INVISIBLE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  // A code fence inside the arguments would end the card's own.
  if (full.length <= INPUT_INLINE_MAX && !full.includes("```")) return { text: `\`\`\`json\n${full}\n\`\`\`` };
  const name = `${pending.toolName.replace(/[^A-Za-z0-9_-]/g, "_")}-arguments.json`;
  const preview = full.slice(0, INPUT_PREVIEW_MAX).replaceAll("```", "'''");
  return {
    text: `\`\`\`json\n${preview}\n\`\`\`\n**This is only a preview. Read the full arguments in the attached \`${name}\` before deciding.**`,
    files: [{ name, bytes: new TextEncoder().encode(full), contentType: "application/json" }],
  };
}

// Posts one card per pending request: what the coder wants to run, and an
// Approve/Deny select carrying that request's id.
export async function postApprovalRequest(
  fetchFn: typeof fetch,
  opts: { botToken: string; channelId: string; pending: PendingApproval },
): Promise<{ id: string }> {
  const { pending } = opts;
  const { text, files } = renderInput(pending);
  const embed = {
    title: `Coder needs approval: ${pending.toolName}`.slice(0, 256),
    description: text +
      "\n\nThe coding agent is paused until someone decides.",
    color: AMBER,
  };
  // Buttons, not a select. A select needs two interactions (open, then pick)
  // and silently keeps its chosen value displayed afterwards, which read as
  // "nothing happened" to people answering these gates; one tap on a labelled
  // button is unambiguous. The decision rides in the custom_id because a
  // button interaction carries no `values` — the adapter splits it back off
  // (see CHOICE_CUSTOM_ID there) and resumes with the same
  // "The team selected: <value>" message the select produced, so the relay
  // path downstream is unchanged.
  const components = [{
    type: 1, // action row
    components: [
      {
        type: 2, // button
        style: 3, // success
        custom_id: `${CHOICE_CUSTOM_ID}:${approvalChoiceValue("approve", pending.requestId)}`.slice(0, 100),
        label: "Approve".slice(0, 80),
      },
      {
        type: 2,
        style: 4, // danger
        custom_id: `${CHOICE_CUSTOM_ID}:${approvalChoiceValue("deny", pending.requestId)}`.slice(0, 100),
        label: "Deny".slice(0, 80),
      },
    ],
  }];
  return await postChannelMessage(fetchFn, {
    botToken: opts.botToken,
    channelId: opts.channelId,
    embeds: [embed],
    components,
    ...(files ? { files } : {}),
  });
}

// What claw is handed back while the coder is parked. Names the requestId
// explicitly so the relay works even if the pick's resume message is lost.
export function parkedReply(pending: PendingApproval[], posted: boolean): string {
  const lines = pending.map((p) => `- \`${p.requestId}\` — ${describeToolCall(p)}`);
  return [
    "The coder is PAUSED waiting for a human decision on:",
    ...lines,
    posted
      ? "Approve/Deny buttons are in the thread. When the team picks, you are resumed with " +
        "\"The team selected: approve <requestId>\" (or deny) — call resolveCoderApproval with that " +
        "requestId and decision. A typed \"approve\" or \"deny\" works too. Only the team can approve: an " +
        "approval nobody gave is refused. Do NOT send the coder a new message: it would start a second turn " +
        "on top of the parked one."
      : "The gate could not be posted: show the humans the full call above and ask them to reply " +
        "\"approve <requestId>\" or \"deny <requestId>\", then call resolveCoderApproval with " +
        "the requestId and their decision. Do NOT send the coder a new message.",
  ].join("\n");
}

// Posts one gate card per pending request. A failed post must NOT fail the
// hand-off — the coder is already parked and its requestIds are in the reply
// either way, so claw can still ask the humans in plain text. Returns whether
// every card actually went up.
export async function postApprovalGates(
  fetchFn: typeof fetch,
  opts: { botToken?: string; channelId?: string; pending: PendingApproval[] },
): Promise<boolean> {
  if (!opts.botToken || !opts.channelId || !opts.pending.length) return false;
  let posted = 0;
  for (const pending of opts.pending) {
    try {
      await postApprovalRequest(fetchFn, { botToken: opts.botToken, channelId: opts.channelId, pending });
      posted++;
    } catch (e) {
      console.error(`claw: failed to post the coder approval gate for ${pending.requestId}:`, e);
    }
  }
  return posted === opts.pending.length;
}
