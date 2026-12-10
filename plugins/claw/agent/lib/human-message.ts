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

export function humanMessagesIn(text: string): HumanMessage[] {
  const blocks = [...text.matchAll(CONTEXT_BLOCK)];
  const out: HumanMessage[] = [];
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
    if (!content) return;
    const author = field(b[1], "username");
    const command = field(b[1], "command_name");
    out.push({ ...(author ? { author } : {}), content, ...(command ? { command } : {}) });
  });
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
