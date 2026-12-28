import { WebSocketServer, type WebSocket } from "ws";
import { resolveApiCredential, type ResolvedCredential } from "../auth/sb-keys.ts";
import { decodeFrame, encodeFrame, reply, type PhoenixMessage } from "./protocol.ts";
import type { Channel } from "./channel.ts";

const HEARTBEAT_TIMEOUT_MS = 90_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Milliseconds until the credential expires; sb_ keys carry no expiry. */
function msUntilExpiry(claims: ResolvedCredential): number {
  return "exp" in claims && typeof claims.exp === "number" ? claims.exp * 1000 - Date.now() : Infinity;
}

export function tokenExpired(claims: ResolvedCredential): boolean {
  return msUntilExpiry(claims) <= 0;
}

export class RealtimeSocket {
  id = crypto.randomUUID();
  channels = new Map<string, Channel>(); // key: topic
  lastSeen = Date.now();
  closed = false;
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private tokenUpdate: Promise<void> = Promise.resolve();
  constructor(private ws: WebSocket, public claims: ResolvedCredential, public token = "") {
    this.watchExpiry();
  }

  /**
   * Replace the socket's credential and re-evaluate every joined channel with it.
   * Rejects, changing nothing, when the token does not verify. Updates run one at a
   * time so the channels always end up judged by the latest token.
   */
  setToken(token: string): Promise<void> {
    const update = this.tokenUpdate.then(async () => {
      // Fail closed: a throw (e.g. key-derivation failure) counts as an invalid token.
      const claims = await resolveApiCredential(token).catch(() => null);
      if (!claims) throw new Error("invalid or expired access token");
      this.claims = claims;
      this.token = token;
      this.watchExpiry();
      await Promise.all([...this.channels.values()].map((ch) =>
        ch.refresh().catch((e) => ch.close(e instanceof Error ? e.message : String(e)))
      ));
    });
    this.tokenUpdate = update.catch(() => {});
    return update;
  }

  /** Close all channels once the token expires. The socket stays open for a new token. */
  private watchExpiry(): void {
    clearTimeout(this.expiryTimer);
    const ms = msUntilExpiry(this.claims);
    if (this.closed || ms === Infinity) return;
    if (ms <= 0) {
      for (const ch of [...this.channels.values()]) ch.close("access token has expired");
      return;
    }
    this.expiryTimer = setTimeout(() => this.watchExpiry(), Math.min(ms, MAX_TIMER_MS));
  }

  /** Release everything held for a closed connection. */
  dispose(): void {
    this.closed = true;
    clearTimeout(this.expiryTimer);
    for (const ch of [...this.channels.values()]) ch.teardown();
  }

  send(msg: PhoenixMessage): void {
    if (this.ws.readyState !== 1) return;
    // Slow-client guard: kill rather than buffer unboundedly (spec: no backpressure into WAL pipeline)
    if (this.ws.bufferedAmount > 4 * 1024 * 1024) { this.close(1008, "too slow"); return; }
    this.ws.send(encodeFrame(msg));
  }
  close(code = 1000, reason = ""): void { try { this.ws.close(code, reason); } catch { /* already closed */ } }
}

export const sockets = new Set<RealtimeSocket>();

type ChannelEventHandler = (sock: RealtimeSocket, msg: PhoenixMessage) => Promise<void>;
const handlers = new Map<string, ChannelEventHandler>();
export function registerChannelEventHandler(event: string, fn: ChannelEventHandler): void {
  handlers.set(event, fn);
}

const wss = new WebSocketServer({ noServer: true });

/** Returns true if the upgrade was consumed. Wire into server.on("upgrade") in Task 11. */
export function handleUpgrade(req: any, socket: any, head: any, wsPath: string): boolean {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname !== wsPath) return false;
  const token = url.searchParams.get("apikey") ?? url.searchParams.get("token") ?? "";
  const reject = () => {
    try {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
    } catch { /* socket already gone */ }
  };
  resolveApiCredential(token)
    .then((claims) => {
      // Fail closed: no claims (invalid/expired token) rejects the upgrade.
      if (!claims) {
        reject();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws: WebSocket) => onConnection(ws, claims, token));
    })
    // Fail closed: any throw (e.g. key-derivation failure) also rejects, never crashes.
    .catch(reject);
  return true;
}

function onConnection(ws: WebSocket, claims: ResolvedCredential, token: string): void {
  const sock = new RealtimeSocket(ws, claims, token);
  sockets.add(sock);
  const idleTimer = setInterval(() => {
    if (Date.now() - sock.lastSeen > HEARTBEAT_TIMEOUT_MS) sock.close(1001, "heartbeat timeout");
  }, 30_000);
  ws.on("message", (data: unknown) => void _onMessage(sock, String(data)));
  ws.on("close", () => {
    clearInterval(idleTimer);
    sockets.delete(sock);
    sock.dispose();
  });
  ws.on("error", () => sock.close());
}

export async function _onMessage(sock: RealtimeSocket, raw: string): Promise<void> {
  sock.lastSeen = Date.now();
  const msg = decodeFrame(raw);
  if (!msg) return;
  if (msg.topic === "phoenix" && msg.event === "heartbeat") {
    sock.send(reply(msg, "ok", {}));
    return;
  }
  if (msg.event === "access_token") {
    try {
      await sock.setToken(msg.payload?.access_token ?? "");
    } catch (e) {
      const message = (e as Error).message;
      const ch = sock.channels.get(msg.topic);
      if (ch) ch.close(message);
      else {
        sock.send({ topic: msg.topic, event: "system", ref: null,
          payload: { status: "error", extension: "system", message } });
      }
    }
    return;
  }
  const h = handlers.get(msg.event);
  if (h) await h(sock, msg);
}
