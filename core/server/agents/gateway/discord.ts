// Discord GATEWAY mode (host-side): an outbound WebSocket client that replaces
// the inbound interactions webhook, so a deployment without a public URL can
// still drive a Discord-channel agent. Discord routes interactions to the
// gateway whenever no Interactions Endpoint URL is configured in the developer
// portal — same bot, same token, same interaction payloads; only the transport
// direction changes.
//
// This module runs in the MAIN server process (it is deliberately NOT in the
// worker staging list in plugin/agents.ts — a worker isolate can be reclaimed
// and cannot hold a persistent socket). It is a pure transport shim in front
// of the UNCHANGED discord channel adapter:
//
//   gateway INTERACTION_CREATE
//     → sign(timestamp + body) with a boot-time ephemeral Ed25519 keypair
//     → POST to the agent's local channel route ({base}/eve/v1/<channel>)
//     → forward the route's response body (an interaction-callback payload:
//       deferred ACK / message / modal) to POST /interactions/{id}/{token}/callback
//
// TRUST BOUNDARY: the channel route still runs signature-before-send — the
// worker's DISCORD_PUBLIC_KEY is overridden to the ephemeral PUBLIC key at
// registration (plugin/agents.ts), so the only principal that can reach
// send() is the holder of the ephemeral PRIVATE key: this process. In gateway
// mode Discord never POSTs webhooks (no endpoint URL is registered), so the
// real application public key is unused and the override loses nothing.

import { hexToBytes } from "../channels/vendor/discord/shared.ts";
import { DISCORD_HITL_FREEFORM_CUSTOM_ID_PREFIX } from "../channels/vendor/discord/hitl.ts";

const te = new TextEncoder();

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Signs loopback requests the same way Discord signs webhooks (Ed25519 over timestamp+body). */
export interface DiscordGatewaySigner {
  publicKeyHex: string;
  sign(timestamp: string, body: string): Promise<string>;
}

/** Generates the boot-time ephemeral keypair. The private key never leaves this process. */
export async function createGatewaySigner(): Promise<DiscordGatewaySigner> {
  const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const publicKeyHex = bytesToHex(new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey)));
  return {
    publicKeyHex,
    async sign(timestamp, body) {
      const sig = await crypto.subtle.sign("Ed25519", kp.privateKey, te.encode(`${timestamp}${body}`));
      return bytesToHex(new Uint8Array(sig));
    },
  };
}

// Minimal socket surface (native WebSocket satisfies it; tests inject a fake).
export interface GatewaySocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
}

const OP = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const;

// Close codes after which reconnecting can never succeed (bad token, bad
// intents, …) — the client stops and logs instead of hammering Discord.
const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

export interface DiscordGatewayClientOptions {
  botToken: string;
  /** Local channel route the signed interaction is POSTed to. */
  forwardUrl: string;
  signer: DiscordGatewaySigner;
  /** Discord REST base. Default https://discord.com/api/v10. */
  apiBaseUrl?: string;
  /** Skip GET /gateway/bot discovery (tests / fixed URL). */
  gatewayUrl?: string;
  /** Gateway intents. Interactions need none — default 0. */
  intents?: number;
  /** When set, MESSAGE_CREATE dispatches are signed and POSTed here (messages mode). */
  messageForwardUrl?: string;
  /** Log prefix, e.g. "@trex/claw/claw". */
  label?: string;
  fetch?: typeof fetch;
  createSocket?: (url: string) => GatewaySocket;
  /** Reconnect backoff base in ms (default 1000; doubled per attempt, capped at 60s). */
  reconnectBaseMs?: number;
  /**
   * Loopback forward retries: attempts (default 3) and backoff base in ms
   * (default 500; doubled per attempt). Only network errors and 5xx are
   * retried — the loopback route runs in a worker isolate that recycles
   * every ~15 min, so a POST landing mid-recycle used to drop the event.
   */
  forwardAttempts?: number;
  forwardRetryBaseMs?: number;
  /**
   * Abort a connection that never reaches READY/RESUMED (default 30s). A
   * half-open session that ACKs heartbeats but never completes the handshake
   * would otherwise linger forever, silently receiving nothing.
   */
  readyTimeoutMs?: number;
}

export class DiscordGatewayClient {
  #opts: DiscordGatewayClientOptions;
  #fetch: typeof fetch;
  #createSocket: (url: string) => GatewaySocket;
  #label: string;

  #running = false;
  #socket: GatewaySocket | null = null;
// `number` is the browser/Deno return type; under this workspace's node typings
// setTimeout/setInterval return a Node `Timeout` object instead. Deriving the
// type from the function keeps it correct either way — hardcoding `number` is
// what `deno check` flags here.
  #heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #readyTimer: ReturnType<typeof setTimeout> | undefined;
  #heartbeatAcked = true;
  #seq: number | null = null;
  #sessionId: string | null = null;
  #resumeUrl: string | null = null;
  #attempts = 0;

  constructor(opts: DiscordGatewayClientOptions) {
    this.#opts = opts;
    this.#fetch = opts.fetch ?? fetch;
    this.#createSocket = opts.createSocket ?? ((url) => new WebSocket(url) as unknown as GatewaySocket);
    this.#label = opts.label ? `agents/discord-gateway[${opts.label}]` : "agents/discord-gateway";
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    void this.#connect();
  }

  stop(): void {
    this.#running = false;
    clearTimeout(this.#reconnectTimer);
    clearTimeout(this.#readyTimer);
    clearInterval(this.#heartbeatTimer);
    try {
      this.#socket?.close(1000, "client stop");
    } catch { /* already closed */ }
    this.#socket = null;
  }

  get running(): boolean {
    return this.#running;
  }

  async #gatewayUrl(): Promise<string> {
    if (this.#opts.gatewayUrl) return this.#opts.gatewayUrl;
    const api = this.#opts.apiBaseUrl ?? "https://discord.com/api/v10";
    const res = await this.#fetch(`${api}/gateway/bot`, {
      headers: { authorization: `Bot ${this.#opts.botToken}` },
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`GET /gateway/bot failed: ${res.status}`);
    }
    const { url } = await res.json() as { url: string };
    return url;
  }

  async #connect(): Promise<void> {
    if (!this.#running) return;
    let url: string;
    const resuming = !!(this.#sessionId && this.#resumeUrl);
    try {
      url = resuming ? this.#resumeUrl! : await this.#gatewayUrl();
    } catch (e) {
      console.warn(`${this.#label}: gateway URL discovery failed, retrying:`, e);
      this.#scheduleReconnect();
      return;
    }
    const full = url.includes("?") ? url : `${url}/?v=10&encoding=json`;
    let socket: GatewaySocket;
    try {
      socket = this.#createSocket(full);
    } catch (e) {
      console.warn(`${this.#label}: socket creation failed, retrying:`, e);
      this.#scheduleReconnect();
      return;
    }
    this.#socket = socket;
    this.#heartbeatAcked = true;

    // Ready watchdog: if this connection never completes the handshake
    // (READY on identify, RESUMED on resume) it is deaf — Discord dispatches
    // nothing on a half-open session even when heartbeats keep ACKing. Force
    // a fresh reconnect instead of lingering.
    clearTimeout(this.#readyTimer);
    this.#readyTimer = setTimeout(() => {
      if (this.#socket !== socket) return;
      console.warn(`${this.#label}: no READY/RESUMED within ${this.#opts.readyTimeoutMs ?? 30_000}ms — closing half-open connection`);
      try {
        socket.close(4903, "ready timeout");
      } catch { /* already closed */ }
    }, this.#opts.readyTimeoutMs ?? 30_000);

    socket.onmessage = (ev) => {
      try {
        this.#handleMessage(JSON.parse(String(ev.data)));
      } catch (e) {
        console.warn(`${this.#label}: malformed gateway frame dropped:`, e);
      }
    };
    socket.onerror = () => {
      // onclose always follows onerror; reconnect is handled there.
    };
    socket.onclose = (ev) => {
      clearInterval(this.#heartbeatTimer);
      if (this.#socket !== socket) return; // superseded by a newer connection
      clearTimeout(this.#readyTimer);
      this.#socket = null;
      if (!this.#running) return;
      if (FATAL_CLOSE_CODES.has(ev.code)) {
        console.error(`${this.#label}: gateway closed with fatal code ${ev.code} (${ev.reason ?? ""}) — giving up. Check the bot token / intents.`);
        this.#running = false;
        return;
      }
      console.warn(`${this.#label}: gateway closed (code ${ev.code}) — reconnecting`);
      this.#scheduleReconnect();
    };
  }

  #scheduleReconnect(): void {
    if (!this.#running) return;
    const base = this.#opts.reconnectBaseMs ?? 1000;
    const delay = Math.min(base * 2 ** this.#attempts, 60_000);
    this.#attempts++;
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = setTimeout(() => void this.#connect(), delay);
  }

  #send(payload: unknown): void {
    try {
      this.#socket?.send(JSON.stringify(payload));
    } catch (e) {
      console.warn(`${this.#label}: gateway send failed:`, e);
    }
  }

  #handleMessage(msg: { op: number; d?: unknown; s?: number | null; t?: string | null }): void {
    if (typeof msg.s === "number") this.#seq = msg.s;
    switch (msg.op) {
      case OP.HELLO: {
        const interval = (msg.d as { heartbeat_interval?: number })?.heartbeat_interval ?? 41_250;
        this.#startHeartbeat(interval);
        if (this.#sessionId && this.#resumeUrl) {
          this.#send({ op: OP.RESUME, d: { token: this.#opts.botToken, session_id: this.#sessionId, seq: this.#seq } });
        } else {
          this.#send({
            op: OP.IDENTIFY,
            d: {
              token: this.#opts.botToken,
              intents: this.#opts.intents ?? 0,
              properties: { os: "linux", browser: "trex", device: "trex" },
            },
          });
        }
        break;
      }
      case OP.HEARTBEAT:
        this.#send({ op: OP.HEARTBEAT, d: this.#seq });
        break;
      case OP.HEARTBEAT_ACK:
        this.#heartbeatAcked = true;
        break;
      case OP.RECONNECT:
        // Discord asks us to resume on a fresh connection.
        this.#socket?.close(4900, "reconnect requested");
        break;
      case OP.INVALID_SESSION:
        // d=true → session is resumable; d=false → identify from scratch.
        if (msg.d !== true) {
          // Re-identifying starts a fresh session: dispatches between the last
          // seen seq and the new READY are gone (Discord replays only on
          // RESUME). Log the gap so a missed mention is diagnosable.
          console.warn(`${this.#label}: session invalidated (unresumable) — dispatches after seq ${this.#seq} are lost; re-identifying`);
          this.#sessionId = null;
          this.#resumeUrl = null;
        }
        this.#socket?.close(4901, "invalid session");
        break;
      case OP.DISPATCH:
        this.#handleDispatch(msg.t ?? "", msg.d);
        break;
      default:
        break;
    }
  }

  #startHeartbeat(intervalMs: number): void {
    clearInterval(this.#heartbeatTimer);
    this.#heartbeatAcked = true;
    this.#heartbeatTimer = setInterval(() => {
      if (!this.#heartbeatAcked) {
        // Zombie connection: the last heartbeat was never ACKed. Close and
        // resume — per the gateway docs, close with a non-1000 code.
        console.warn(`${this.#label}: heartbeat not ACKed — closing zombie connection`);
        this.#socket?.close(4902, "heartbeat timeout");
        return;
      }
      this.#heartbeatAcked = false;
      this.#send({ op: OP.HEARTBEAT, d: this.#seq });
    }, intervalMs);
  }

  #handleDispatch(t: string, d: unknown): void {
    switch (t) {
      case "READY": {
        const ready = d as { session_id?: string; resume_gateway_url?: string };
        this.#sessionId = ready?.session_id ?? null;
        this.#resumeUrl = ready?.resume_gateway_url ?? null;
        this.#attempts = 0;
        clearTimeout(this.#readyTimer);
        console.log(`${this.#label}: gateway READY (session ${this.#sessionId})`);
        break;
      }
      case "RESUMED":
        this.#attempts = 0;
        clearTimeout(this.#readyTimer);
        console.log(`${this.#label}: gateway session resumed`);
        break;
      case "INTERACTION_CREATE": {
        // Receipt log: without it, "bot didn't react" incidents can't be
        // attributed to Discord-side loss vs. forward-side loss.
        const i = d as { id?: string; type?: number };
        console.log(`${this.#label}: INTERACTION_CREATE ${i?.id} (type ${i?.type}) received`);
        void this.#forwardInteraction(d).catch((e) => {
          console.error(`${this.#label}: interaction forwarding failed:`, e);
        });
        break;
      }
      case "MESSAGE_CREATE": {
        const m = d as { id?: string; channel_id?: string; author?: { id?: string; username?: string; bot?: boolean } };
        // Bot-authored messages (incl. our own replies) are dropped in
        // #forwardMessage; don't log them either — one line per own reply
        // would be pure noise.
        if (m?.author?.bot !== true) {
          console.log(`${this.#label}: MESSAGE_CREATE ${m?.id} from ${m?.author?.username ?? m?.author?.id} in ${m?.channel_id} received`);
        }
        void this.#forwardMessage(d).catch((e) => {
          console.error(`${this.#label}: message forwarding failed:`, e);
        });
        break;
      }
      default:
        break;
    }
  }

  // Loopback POST with bounded retry. The channel route runs in a worker
  // isolate that recycles every ~15 min; a POST landing mid-recycle fails
  // transiently (connection refused / 5xx) and used to drop the event
  // outright. Retries only network errors and 5xx — a 4xx (unauthorized,
  // malformed) is deterministic and returned to the caller as-is. Returns
  // null when all attempts failed.
  async #loopbackPost(url: string, init: RequestInit, what: string): Promise<Response | null> {
    const attempts = this.#opts.forwardAttempts ?? 3;
    const base = this.#opts.forwardRetryBaseMs ?? 500;
    for (let i = 0; i < attempts; i++) {
      try {
        const res = await this.#fetch(url, init);
        if (res.status < 500) return res;
        const text = await res.text().catch(() => "");
        console.warn(`${this.#label}: ${what} returned ${res.status} (attempt ${i + 1}/${attempts}): ${text.slice(0, 200)}`);
      } catch (e) {
        console.warn(`${this.#label}: ${what} network error (attempt ${i + 1}/${attempts}):`, e);
      }
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, base * 2 ** i));
    }
    return null;
  }

  // The gateway INTERACTION_CREATE `d` payload is byte-for-byte the same
  // interaction object Discord would POST to a webhook endpoint, so the
  // channel route parses it unchanged; only the ACK travels differently
  // (REST callback instead of the HTTP response).
  //
  // PRE-ACK: Discord voids an interaction ~3s after dispatch, and the loopback
  // POST can exceed that on a cold worker boot (staging + module graph + DB) —
  // the first live /trex died exactly this way ("Unknown interaction" 10062,
  // then the delivery fallbacks). So commands are ACKed deferred (type 5) and
  // components deferred-update (type 6) IMMEDIATELY, before the route runs; the
  // route's real response is reconciled afterwards (#deliverAfterAck): an
  // identical deferred ACK is dropped, a message (type 4) and a component
  // UPDATE_MESSAGE (type 7) are delivered through the interaction webhook.
  // Not pre-ACKed: modal submits (a fast resume on an already-warm worker;
  // their response must be the callback itself) and components that OPEN a
  // modal (type 9 is only valid as the first response — see
  // componentOpensModal).
  async #forwardInteraction(d: unknown): Promise<void> {
    const interaction = d as {
      id?: string;
      token?: string;
      type?: number;
      application_id?: string;
      data?: { custom_id?: unknown };
    };
    if (!interaction?.id || !interaction?.token) {
      console.warn(`${this.#label}: interaction without id/token dropped`);
      return;
    }
    const api = this.#opts.apiBaseUrl ?? "https://discord.com/api/v10";
    const callbackUrl = `${api}/interactions/${interaction.id}/${interaction.token}/callback`;
    const postJson = (url: string, payload: unknown, method = "POST") =>
      this.#fetch(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });

    // 2 = APPLICATION_COMMAND → DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE (5);
    // 3 = MESSAGE_COMPONENT → DEFERRED_UPDATE_MESSAGE (6) — type 6, not 5, so
    // the @original edit in #deliverAfterAck targets the component's message.
    const ackType = interaction.type === 2
      ? 5
      : interaction.type === 3 && !componentOpensModal(interaction.data?.custom_id)
      ? 6
      : null;
    let acked = false;
    if (ackType !== null) {
      const ack = await postJson(callbackUrl, { type: ackType });
      if (ack.ok) {
        acked = true;
        await ack.body?.cancel();
      } else {
        const text = await ack.text().catch(() => "");
        console.warn(`${this.#label}: pre-ACK failed (${ack.status}): ${text.slice(0, 200)} — falling back to post-route callback`);
      }
    }

    const body = JSON.stringify(d);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = await this.#opts.signer.sign(timestamp, body);
    const res = await this.#loopbackPost(this.#opts.forwardUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-signature-ed25519": signature,
        "x-signature-timestamp": timestamp,
      },
      body,
    }, "channel route");
    if (!res) {
      console.error(`${this.#label}: channel route unreachable after retries — interaction ${interaction.id} dropped`);
      return;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      console.error(`${this.#label}: channel route rejected interaction (${res.status}): ${text.slice(0, 300)}`);
      return;
    }
    let callback: { type?: number; data?: unknown };
    try {
      callback = await res.json();
    } catch {
      console.error(`${this.#label}: channel route returned a non-JSON body — no callback sent`);
      return;
    }

    if (!acked) {
      const cb = await postJson(callbackUrl, callback);
      if (!cb.ok) {
        const text = await cb.text().catch(() => "");
        console.error(`${this.#label}: interaction callback failed (${cb.status}): ${text.slice(0, 300)}`);
      } else {
        await cb.body?.cancel();
      }
      return;
    }

    await this.#deliverAfterAck(ackType!, callback, interaction, `${api}/webhooks`, postJson);
  }

  // Reconciles the route's response with the deferred ACK already sent. The
  // interaction token stays valid for 15 minutes, so the route's payload is
  // delivered through the interaction webhook instead of the callback.
  async #deliverAfterAck(
    ackType: number,
    callback: { type?: number; data?: unknown },
    interaction: { id?: string; token?: string; application_id?: string },
    webhooksBase: string,
    postJson: (url: string, payload: unknown, method?: string) => Promise<Response>,
  ): Promise<void> {
    if (callback.type === 5 || callback.type === 6) return; // same deferred ACK — nothing to add
    const appId = interaction.application_id;
    const webhook = appId ? `${webhooksBase}/${appId}/${interaction.token}` : null;
    const send = async (url: string, method: string, what: string) => {
      const res = await postJson(url, callback.data ?? {}, method);
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        console.error(`${this.#label}: post-ACK ${what} failed (${res.status}): ${text.slice(0, 300)}`);
      } else {
        await res.body?.cancel();
      }
    };
    if (webhook && callback.type === 7 && ackType === 6) {
      // UPDATE_MESSAGE (the adapter's selection outcome: "✅ Approved — by
      // @user", controls removed). After DEFERRED_UPDATE_MESSAGE the
      // interaction's @original IS the component's message, so the same data
      // PATCHed there is exactly what type 7 would have done.
      await send(`${webhook}/messages/@original`, "PATCH", "message update");
      return;
    }
    if (webhook && callback.type === 4) {
      if (ackType === 6) {
        // A component's @original is the message the control sits on (e.g. the
        // approval prompt) — editing it would overwrite that message for
        // everyone. Send a follow-up instead; it honors the ephemeral flag.
        await send(webhook, "POST", "follow-up message");
        return;
      }
      // CHANNEL_MESSAGE_WITH_SOURCE after a command's deferred ACK (the
      // adapter's immediate replies: handler failure, ignored command,
      // allow-list rejection) — deliver by editing the deferred original.
      // Ephemerality is lost (the deferred ACK was public); acceptable for
      // these error surfaces.
      await send(`${webhook}/messages/@original`, "PATCH", "message edit");
      return;
    }
    console.error(`${this.#label}: route returned callback type ${callback.type} which cannot be delivered after a deferred ACK (type ${ackType}) — dropped`);
  }

  // Messages have no interaction token: no pre-ACK, no callback — one signed
  // loopback POST and done. Bot-authored messages (incl. our own replies) are
  // dropped HERE so the loop-prevention holds even if the route changes.
  async #forwardMessage(d: unknown): Promise<void> {
    const url = this.#opts.messageForwardUrl;
    if (!url) return;
    const message = d as { id?: string; author?: { bot?: boolean } };
    if (!message?.id || message.author?.bot === true) return;
    const body = JSON.stringify(d);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = await this.#opts.signer.sign(timestamp, body);
    const res = await this.#loopbackPost(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-signature-ed25519": signature,
        "x-signature-timestamp": timestamp,
      },
      body,
    }, "messages route");
    if (!res) {
      console.error(`${this.#label}: messages route unreachable after retries — message ${message.id} dropped`);
      return;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      console.error(`${this.#label}: messages route rejected message (${res.status}): ${text.slice(0, 300)}`);
      return;
    }
    await res.body?.cancel();
  }
}

// Components whose route response is a MODAL (callback type 9). A modal can
// only be the FIRST response to an interaction — never after a deferred ACK —
// so these are not pre-ACKed (see #forwardInteraction). Mirrors the discord
// channel adapter's handleComponent: postQuestion's "Answer" button
// (QUESTION_CUSTOM_ID there) and the freeform-HITL "Type your answer" button.
const MODAL_OPENER_CUSTOM_ID = "eve_question";

/** True when a component interaction's route answers with a modal. */
export function componentOpensModal(customId: unknown): boolean {
  if (typeof customId !== "string") return false;
  return customId === MODAL_OPENER_CUSTOM_ID || customId.startsWith(DISCORD_HITL_FREEFORM_CUSTOM_ID_PREFIX);
}

/** Truthiness of the DISCORD_GATEWAY switch ("1"/"true"/"gateway", case-insensitive). */
export function gatewayModeEnabled(value: string | undefined): boolean {
  if (!value) return false;
  return ["1", "true", "gateway", "yes", "on"].includes(value.trim().toLowerCase());
}

// hexToBytes is re-exported so the wiring/tests don't reach into vendor paths.
export { hexToBytes };
