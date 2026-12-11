import type { EveEvalContext, EveEvalTurn } from "eve/evals";

// A channel turn is a turn whose request carries metadata.profile ===
// "channel" (agent.ts readProfile), which is how claw drives the coder. Like
// modes/helpers.ts, it goes through the raw HTTP route because t.send() has no
// metadata field.
export async function sendAsChannel(t: EveEvalContext, message: string): Promise<EveEvalTurn> {
  const res = await t.target.fetch("/eve/v1/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message, metadata: { profile: "channel" } }),
    signal: t.abortSignal,
  });
  if (!res.ok) {
    throw new Error(`session create failed: ${res.status} ${await res.text()}`);
  }
  const { sessionId } = (await res.json()) as { sessionId: string };
  return await t.target.attach(sessionId).nextTurn();
}

export interface Handoff {
  attrs: Record<string, string>;
  body: string;
}

// The same reading claw applies (plugins/claw/agent/lib/handoff-trailer.ts):
// only the LAST "<handoff" counts, and only if nothing but the tag and
// whitespace follows it. Copied rather than imported: the evals run under
// Node from this directory and cannot reach claw's Deno module.
export function parseHandoff(reply: string | undefined): Handoff | null {
  if (!reply) return null;
  const idx = reply.lastIndexOf("<handoff");
  if (idx === -1) return null;
  const m = /^<handoff\b([\s\S]*?)\/?>\s*$/.exec(reply.slice(idx));
  if (!m) return null;
  const attrs: Record<string, string> = {};
  for (const a of m[1].matchAll(/(?:^|\s)([a-z]+)="([^"]*)"/g)) attrs[a[1]] = a[2].trim();
  return { attrs, body: reply.slice(0, idx).trimEnd() };
}

// Every attribute the <reply_contract> lists; the coder writes them all and
// leaves the ones that don't apply empty.
export const HANDOFF_ATTRS = ["saved", "tests", "done", "remaining", "blocked", "needs"] as const;
