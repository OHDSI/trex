// What a human actually wrote, recovered from a claw turn message.
//
// The Discord adapter (core's channels/adapters/discord.ts) composes each turn
// as blank-line-joined parts: a <discord_context> block, then optional
// <thread_messages>/<channel_messages> history (other people's posts and the
// bot's own relayed words), then an optional <attachments> block, then the
// author's text. Queued follow-ups are folded into one turn, again joined by a
// blank line, and a finished subagent arrives as "Agent X finished:\n\n…".
// Only the author's text is theirs; everything else is context and must never
// be passed off as something a teammate said.

export interface HumanMessage {
  author?: string;
  content: string;
  // The slash command the message came from (command_name in the context
  // block), when it was one.
  command?: string;
}

const CONTEXT_BLOCK = /<discord_context>\n([\s\S]*?)\n<\/discord_context>/g;
// formatMessagesBlock flattens every history line's newlines, and
// formatAttachmentsBlock writes one JSON line, so the closing tag on its own
// line can only be the adapter's own.
const LEADING_BLOCK = /^<(thread_messages|channel_messages|attachments)>\n[\s\S]*?\n<\/\1>/;
const WAKE = /(?:^|\n\n)Agent [^\n]* finished:\n/;
const ATTACHMENT_ONLY = "(The user posted the file(s) in the <attachments> block above without any message text.)";

// agents.turns.message is a TEXT column holding JSON.stringify(message).
export function turnMessageText(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "string" ? parsed : raw;
  } catch {
    return raw;
  }
}

function field(block: string, name: string): string | undefined {
  const m = block.match(new RegExp(`^${name}:[ \\t]*(.+)$`, "m"));
  const v = m?.[1].trim();
  return v || undefined;
}

// The author's text of each <discord_context> block, with the block's fields.
function authoredSegments(text: string): Array<{ block: string; content: string }> {
  const blocks = [...text.matchAll(CONTEXT_BLOCK)];
  const out: Array<{ block: string; content: string }> = [];
  blocks.forEach((b, i) => {
    const start = b.index! + b[0].length;
    const end = i + 1 < blocks.length ? blocks[i + 1].index! : text.length;
    let segment = text.slice(start, end);
    const wake = segment.match(WAKE);
    if (wake) segment = segment.slice(0, wake.index);
    segment = segment.trimStart();
    for (let m = segment.match(LEADING_BLOCK); m; m = segment.match(LEADING_BLOCK)) {
      segment = segment.slice(m[0].length).trimStart();
    }
    const content = segment.replace(ATTACHMENT_ONLY, "").trim();
    if (content) out.push({ block: b[1], content });
  });
  return out;
}

export function humanMessagesIn(text: string): HumanMessage[] {
  return authoredSegments(text).map(({ block, content }) => {
    const author = field(block, "username");
    const command = field(block, "command_name");
    return { ...(author ? { author } : {}), content, ...(command ? { command } : {}) };
  });
}

// What people did in the channel, as one turn message records it: a button or
// select pick and a question's typed answer (the adapter sends both without a
// context block), or a message, with when it was sent when its id tells.
export type ChannelEntry =
  | { kind: "pick"; value: string }
  | { kind: "answer"; content: string }
  | { kind: "message"; content: string; sentAt?: number };

const PICK = /^The team selected: (.+)$/;
const DISCORD_EPOCH_MS = 1_420_070_400_000;

function sentAt(block: string): number | undefined {
  const id = field(block, "message_id") ?? field(block, "interaction_id");
  return id && /^\d{15,20}$/.test(id) ? Number(BigInt(id) >> 22n) + DISCORD_EPOCH_MS : undefined;
}

export function channelEntriesIn(text: string): ChannelEntry[] {
  const out: ChannelEntry[] = [];
  // A pick is a paragraph of its own; the rest of the segment is returned.
  const takePicks = (segment: string): string => {
    const rest: string[] = [];
    for (const part of segment.split("\n\n")) {
      const pick = part.match(PICK);
      if (pick) out.push({ kind: "pick", value: pick[1].trim() });
      else rest.push(part);
    }
    return rest.join("\n\n").trim();
  };
  const first = text.search(/<discord_context>\n/);
  const lead = (first === -1 ? text : text.slice(0, first)).split(WAKE)[0].trim();
  if (/^(The team selected|Answer): /.test(lead)) {
    const rest = takePicks(lead);
    if (rest.startsWith("Answer: ")) out.push({ kind: "answer", content: rest.slice("Answer: ".length).trim() });
  }
  for (const { block, content } of authoredSegments(text)) {
    const at = out.length;
    const typed = takePicks(content);
    const when = sentAt(block);
    // Picks folded in after a message were made after it.
    if (typed) out.splice(at, 0, { kind: "message", content: typed, ...(when !== undefined ? { sentAt: when } : {}) });
  }
  return out;
}

// "/trex auto on|off" typed in a message, or the /trex slash command whose
// message is "auto on|off". The last one wins.
export function autoModeCommand(messages: HumanMessage[]): "on" | "off" | null {
  let found: "on" | "off" | null = null;
  for (const m of messages) {
    for (const hit of m.content.matchAll(/(?:^|\s)\/trex\s+auto\s+(on|off)(?![\w-])/gi)) {
      found = hit[1].toLowerCase() as "on" | "off";
    }
    if (m.command === "trex") {
      const hit = m.content.match(/^\s*auto\s+(on|off)(?![\w-])/i);
      if (hit) found = hit[1].toLowerCase() as "on" | "off";
    }
  }
  return found;
}
