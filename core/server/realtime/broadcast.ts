import { channelsByTopic, type Channel } from "./channel.ts";
import { registerChannelEventHandler } from "./socket.ts";
import { reply, type PhoenixMessage } from "./protocol.ts";
import type { RealtimeSocket } from "./socket.ts";

/**
 * Relay `event`/`payload` to every channel subscribed to `topic` (full
 * "realtime:..." topic), optionally excluding one channel (the sender). Public and
 * private channels of the same name are separate: only those matching `private`
 * (default false) receive the message.
 * Returns the number of channels the message was delivered to. Reused by
 * broadcast-from-DB (Task 10).
 */
export function broadcastToTopic(topic: string, event: string, payload: any, opts: { except?: Channel; private?: boolean } = {}): number {
  let n = 0;
  for (const ch of channelsByTopic.get(topic) ?? []) {
    if (ch === opts.except || !!ch.isPrivate !== !!opts.private) continue;
    if (event === "presence_diff" && ch.isPrivate && !ch.canReadPresence) continue;
    ch.send(event, payload);
    n++;
  }
  return n;
}

export async function _handleBroadcast(sock: RealtimeSocket, msg: PhoenixMessage): Promise<void> {
  const ch = sock.channels.get(msg.topic);
  if (!ch) return;
  // Private channels require WRITE authorization to broadcast. The authz join hook
  // stashes ch.canWrite; a READ-only member could otherwise join and fan a frame out
  // to everyone. Drop silently to match the HTTP POST /api/broadcast path (which also
  // silently drops unauthorized private messages) — don't error the socket.
  if (ch.isPrivate && !ch.canWrite) return;
  broadcastToTopic(msg.topic, "broadcast", msg.payload, {
    private: ch.isPrivate,
    except: ch.broadcastCfg.self ? undefined : ch,
  });
  if (ch.broadcastCfg.ack) sock.send(reply(msg, "ok", {}));
}

registerChannelEventHandler("broadcast", _handleBroadcast);
