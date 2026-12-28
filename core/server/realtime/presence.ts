// Loaded first so its join hook refuses a private channel before any state is sent.
import "./authz.ts";
import { onJoinHooks, onLeaveHooks, onRefreshHooks, type Channel } from "./channel.ts";
import { registerChannelEventHandler, type RealtimeSocket } from "./socket.ts";
import { broadcastToTopic } from "./broadcast.ts";
import { reply, type PhoenixMessage } from "./protocol.ts";

type Meta = Record<string, unknown> & { phx_ref: string };
// topic -> key -> metas, kept apart for public and private channels
type PresenceState = Map<string, Map<string, Meta[]>>;
const publicPresence: PresenceState = new Map();
const privatePresence: PresenceState = new Map();
const presenceOf = (ch: Channel) => ch.isPrivate ? privatePresence : publicPresence;
// channel -> its tracked key (so teardown knows what to remove)
const trackedKey = new WeakMap<Channel, string>();

function stateOf(ch: Channel): Record<string, { metas: Meta[] }> {
  const out: Record<string, { metas: Meta[] }> = {};
  for (const [key, metas] of presenceOf(ch).get(ch.topic) ?? []) out[key] = { metas };
  return out;
}

onJoinHooks.push(async (ch) => {
  if (ch.isPrivate && !ch.canReadPresence) return;
  ch.send("presence_state", stateOf(ch));
});

onRefreshHooks.push(async (ch) => {
  const key = trackedKey.get(ch);
  if (key !== undefined && ch.isPrivate && !ch.canWritePresence) removeKey(ch, key);
});

onLeaveHooks.push(async (ch) => {
  const key = trackedKey.get(ch);
  if (key === undefined) return;
  removeKey(ch, key);
});

function removeKey(ch: Channel, key: string): void {
  const presence = presenceOf(ch);
  const topicMap = presence.get(ch.topic);
  const metas = topicMap?.get(key);
  if (!topicMap || !metas) return;
  topicMap.delete(key);
  if (topicMap.size === 0) presence.delete(ch.topic);
  trackedKey.delete(ch);
  broadcastToTopic(ch.topic, "presence_diff", { joins: {}, leaves: { [key]: { metas } } }, { private: ch.isPrivate });
}

export async function _handlePresence(sock: RealtimeSocket, msg: PhoenixMessage): Promise<void> {
  const ch = sock.channels.get(msg.topic);
  if (!ch) return;
  const kind = msg.payload?.event;
  if (kind === "track") {
    if (ch.isPrivate && !ch.canWritePresence) {
      sock.send(reply(msg, "error", { reason: `You do not have permissions to track presence on this Channel topic: ${ch.subTopic}` }));
      return;
    }
    const presence = presenceOf(ch);
    const key = ch.presenceKey;
    const meta: Meta = { ...(msg.payload?.payload ?? {}), phx_ref: crypto.randomUUID().slice(0, 12) };
    let topicMap = presence.get(ch.topic);
    if (!topicMap) presence.set(ch.topic, topicMap = new Map());
    const prev = topicMap.get(key);
    topicMap.set(key, [meta]);
    trackedKey.set(ch, key);
    broadcastToTopic(ch.topic, "presence_diff", {
      joins: { [key]: { metas: [meta] } },
      leaves: prev ? { [key]: { metas: prev } } : {},
    }, { private: ch.isPrivate });
  } else if (kind === "untrack") {
    const key = trackedKey.get(ch);
    if (key !== undefined) removeKey(ch, key);
  }
  sock.send(reply(msg, "ok", {}));
}

registerChannelEventHandler("presence", _handlePresence);
