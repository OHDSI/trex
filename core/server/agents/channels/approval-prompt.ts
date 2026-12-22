// Prompt text for a tool-approval `input.requested` card, shared by every
// channel adapter.
//
// trex's input.requested carries only the gated tool call (toolName + input),
// no eve-style prompt. Rendering just the tool name ("Approve `awaitApproval`?")
// tells the human nothing about WHAT they are approving. When the call's input
// carries a short human-readable subject — claw's awaitApproval takes
// `{ what: "the plan" }` — the prompt names that instead
// ("Approve **the plan**?"); otherwise it falls back to the tool name.

/** How the subject is emphasized: `markdown` (**x**), `slack` mrkdwn (*x*), or `plain`. */
export type ApprovalPromptStyle = "markdown" | "slack" | "plain";

const SUBJECT_MAX = 200;

/** The human-readable subject of an approval request, or null when the tool input carries none. */
export function approvalSubject(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const what = (input as { what?: unknown }).what;
  if (typeof what !== "string") return null;
  const flat = what.replace(/\s+/g, " ").trim();
  if (!flat) return null;
  return flat.length > SUBJECT_MAX ? `${flat.slice(0, SUBJECT_MAX - 3).trimEnd()}...` : flat;
}

/** "Approve <subject>?" for a tool-approval request, falling back to the tool name. */
export function approvalPrompt(
  action: { toolName?: string; input?: unknown } | undefined,
  style: ApprovalPromptStyle = "markdown",
): string {
  const subject = approvalSubject(action?.input);
  const toolName = action?.toolName ?? "action";
  if (subject === null) return style === "plain" ? `Approve ${toolName}?` : `Approve \`${toolName}\`?`;
  if (style === "plain") return `Approve ${subject}?`;
  // Emphasis markers inside the subject would close the bold early.
  if (style === "slack") return `Approve *${subject.replace(/\*/g, "")}*?`;
  return `Approve **${subject.replace(/\*/g, "")}**?`;
}
