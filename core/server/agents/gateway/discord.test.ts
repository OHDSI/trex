// Discord gateway-mode client tests. NO live Discord and NO live worker — the
// WebSocket is a scripted fake and both HTTP legs (loopback channel route +
// interaction callback) are captured through an injected fetch. The signature
// leg is verified with the SAME vendored WebCrypto verify the channel adapter
// runs, so a signer/verify drift would fail here, not in production.

import { assert, assertEquals, assertExists } from "jsr:@std/assert";
import {
  componentOpensModal,
  createGatewaySigner,
  DiscordGatewayClient,
  gatewayModeEnabled,
  type GatewaySocket,
} from "./discord.ts";
import { verifyDiscordSignature } from "../channels/vendor/discord/verify.ts";

// ---- fakes -----------------------------------------------------------------

class FakeSocket implements GatewaySocket {
  sent: Array<Record<string, unknown>> = [];
  closedWith: { code?: number; reason?: string } | null = null;
  onopen: ((ev?: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number, reason?: string): void {
    if (this.closedWith) return;
    this.closedWith = { code, reason };
    this.onclose?.({ code: code ?? 1000, reason });
  }
  // test drivers
  emit(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
  serverClose(code: number, reason = ""): void {
    if (this.closedWith) return;
    this.closedWith = { code, reason };
    this.onclose?.({ code, reason });
  }
  lastSent(): Record<string, unknown> | undefined {
    return this.sent[this.sent.length - 1];
  }
}

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

function fakeFetch(respond: (req: CapturedRequest) => Response) {
  const calls: CapturedRequest[] = [];
  const fn = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const req: CapturedRequest = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === "string" ? init.body : "",
    };
    calls.push(req);
    return respond(req);
  }) as typeof fetch;
  return { fn, calls };
}

// Waits until `cond` holds (async forwarding legs land on later microtasks/timers).
async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
}

function makeClient(opts: {
  respond?: (req: CapturedRequest) => Response;
  signer: Awaited<ReturnType<typeof createGatewaySigner>>;
  gatewayUrl?: string;
  intents?: number;
  messageForwardUrl?: string;
}) {
  const sockets: FakeSocket[] = [];
  const { fn, calls } = fakeFetch(opts.respond ?? (() => Response.json({ type: 5 })));
  const client = new DiscordGatewayClient({
    botToken: "bot-token-1",
    forwardUrl: "http://127.0.0.1:8001/plugins/trex/claw/eve/v1/discord",
    signer: opts.signer,
    apiBaseUrl: "https://discord.test/api/v10",
    gatewayUrl: opts.gatewayUrl ?? "wss://gateway.test",
    fetch: fn,
    reconnectBaseMs: 1,
    intents: opts.intents,
    messageForwardUrl: opts.messageForwardUrl,
    createSocket: (url) => {
      const s = new FakeSocket();
      (s as FakeSocket & { url?: string }).url = url;
      sockets.push(s);
      return s;
    },
  });
  return { client, sockets, calls };
}

// ---- protocol --------------------------------------------------------------

Deno.test("gateway: HELLO → IDENTIFY with token and 0 intents, then heartbeats with last seq", async () => {
  const signer = await createGatewaySigner();
  const { client, sockets } = makeClient({ signer });
  client.start();
  await until(() => sockets.length === 1);
  const s = sockets[0];

  s.emit({ op: 10, d: { heartbeat_interval: 15 } });
  assertEquals(s.sent[0].op, 2);
  const d = s.sent[0].d as { token: string; intents: number; properties: Record<string, string> };
  assertEquals(d.token, "bot-token-1");
  assertEquals(d.intents, 0);
  assertExists(d.properties);

  // seq updates ride any frame; the next heartbeat must echo it. ACK each
  // beat so the zombie detector stays quiet.
  s.emit({ op: 0, t: "READY", s: 7, d: { session_id: "sess-1", resume_gateway_url: "wss://resume.test" } });
  await until(() => s.sent.some((m) => m.op === 1));
  const beat = s.sent.find((m) => m.op === 1)!;
  assertEquals(beat.d, 7);
  s.emit({ op: 11 });

  client.stop();
});

Deno.test("gateway: op 1 heartbeat request is answered immediately", async () => {
  const signer = await createGatewaySigner();
  const { client, sockets } = makeClient({ signer });
  client.start();
  await until(() => sockets.length === 1);
  const s = sockets[0];
  s.emit({ op: 10, d: { heartbeat_interval: 60_000 } });
  s.emit({ op: 0, t: "READY", s: 3, d: { session_id: "x", resume_gateway_url: "wss://r.test" } });
  s.emit({ op: 1 });
  assertEquals(s.lastSent(), { op: 1, d: 3 });
  client.stop();
});

// ---- interaction forwarding -------------------------------------------------

function interactionClient(signer: Awaited<ReturnType<typeof createGatewaySigner>>, respond: (req: CapturedRequest) => Response) {
  const { fn, calls } = fakeFetch(respond);
  const sockets: FakeSocket[] = [];
  const client = new DiscordGatewayClient({
    botToken: "t",
    forwardUrl: "http://127.0.0.1:8001/plugins/trex/claw/eve/v1/discord",
    signer,
    apiBaseUrl: "https://discord.test/api/v10",
    gatewayUrl: "wss://gateway.test",
    fetch: fn,
    createSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
  });
  return { client, sockets, calls };
}

Deno.test("gateway: command → pre-ACK deferred → signed loopback POST → deferred route response dropped", async () => {
  const signer = await createGatewaySigner();
  const { client, sockets, calls } = interactionClient(signer, (req) => {
    if (req.url.endsWith("/eve/v1/discord")) return Response.json({ type: 5, data: { flags: 64 } });
    return new Response(null, { status: 204 });
  });
  client.start();
  await until(() => sockets.length === 1);
  const s = sockets[0];
  s.emit({ op: 10, d: { heartbeat_interval: 60_000 } });

  const interaction = {
    id: "inter-1",
    token: "inter-token",
    type: 2,
    application_id: "app-1",
    channel_id: "chan-1",
    data: { name: "claw" },
    member: { user: { id: "user-1", username: "peter" } },
  };
  s.emit({ op: 0, t: "INTERACTION_CREATE", s: 1, d: interaction });
  await until(() => calls.length === 2);
  await new Promise((r) => setTimeout(r, 30));

  // Leg 1: the IMMEDIATE deferred ACK — sent before the route runs so a cold
  // worker boot can't blow Discord's 3s interaction deadline.
  const ack = calls[0];
  assertEquals(ack.method, "POST");
  assertEquals(ack.url, "https://discord.test/api/v10/interactions/inter-1/inter-token/callback");
  assertEquals(JSON.parse(ack.body), { type: 5 });

  // Leg 2: the loopback POST, signed exactly like a Discord webhook — verified
  // with the vendored WebCrypto verify the adapter itself runs.
  const loop = calls[1];
  assertEquals(loop.method, "POST");
  assertEquals(loop.url, "http://127.0.0.1:8001/plugins/trex/claw/eve/v1/discord");
  assertEquals(JSON.parse(loop.body), interaction);
  const ok = await verifyDiscordSignature({
    body: loop.body,
    publicKey: signer.publicKeyHex,
    signature: loop.headers["x-signature-ed25519"],
    timestamp: loop.headers["x-signature-timestamp"],
  });
  assert(ok, "loopback signature must verify against the signer public key");

  // The route's response was the same deferred ACK — nothing further is sent.
  assertEquals(calls.length, 2);
  client.stop();
});

Deno.test("gateway: route message response (type 4) after pre-ACK is PATCHed onto the deferred original", async () => {
  const signer = await createGatewaySigner();
  const { client, sockets, calls } = interactionClient(signer, (req) => {
    if (req.url.endsWith("/eve/v1/discord")) {
      return Response.json({ type: 4, data: { content: "You are not authorized to use this bot here.", flags: 64 } });
    }
    return new Response(null, { status: 204 });
  });
  client.start();
  await until(() => sockets.length === 1);
  sockets[0].emit({ op: 10, d: { heartbeat_interval: 60_000 } });
  sockets[0].emit({
    op: 0,
    t: "INTERACTION_CREATE",
    s: 1,
    d: { id: "inter-2", token: "tok-2", type: 2, application_id: "app-1" },
  });
  await until(() => calls.length === 3);
  const edit = calls[2];
  assertEquals(edit.method, "PATCH");
  assertEquals(edit.url, "https://discord.test/api/v10/webhooks/app-1/tok-2/messages/@original");
  assertEquals(JSON.parse(edit.body).content, "You are not authorized to use this bot here.");
  client.stop();
});

Deno.test("gateway: component interaction pre-ACKs with DEFERRED_UPDATE_MESSAGE (type 6)", async () => {
  const signer = await createGatewaySigner();
  const { client, sockets, calls } = interactionClient(signer, (req) => {
    if (req.url.endsWith("/eve/v1/discord")) return Response.json({ type: 6 });
    return new Response(null, { status: 204 });
  });
  client.start();
  await until(() => sockets.length === 1);
  sockets[0].emit({ op: 10, d: { heartbeat_interval: 60_000 } });
  sockets[0].emit({
    op: 0,
    t: "INTERACTION_CREATE",
    s: 1,
    d: { id: "inter-3", token: "tok-3", type: 3, application_id: "app-1" },
  });
  await until(() => calls.length === 2);
  assertEquals(JSON.parse(calls[0].body), { type: 6 });
  client.stop();
});

// The selection outcome ("✅ Approved — by @user", controls removed) is a type-7
// UPDATE_MESSAGE; after the type-6 pre-ACK it can no longer be the callback, so
// it is delivered as an edit of @original — which, after DEFERRED_UPDATE_MESSAGE,
// IS the component's message. It used to be dropped, leaving the buttons live.
Deno.test("gateway: component UPDATE_MESSAGE (type 7) after pre-ACK is PATCHed onto @original", async () => {
  const signer = await createGatewaySigner();
  const outcome = { content: "Approve **the plan**?\n\n✅ Approved — by <@user-1>", components: [] };
  const { client, sockets, calls } = interactionClient(signer, (req) => {
    if (req.url.endsWith("/eve/v1/discord")) return Response.json({ type: 7, data: outcome });
    return new Response(null, { status: 200 });
  });
  client.start();
  await until(() => sockets.length === 1);
  sockets[0].emit({ op: 10, d: { heartbeat_interval: 60_000 } });
  sockets[0].emit({
    op: 0,
    t: "INTERACTION_CREATE",
    s: 1,
    d: { id: "inter-7", token: "tok-7", type: 3, application_id: "app-1", data: { custom_id: "eve_input:abc", component_type: 2 } },
  });
  await until(() => calls.length === 3);
  assertEquals(JSON.parse(calls[0].body), { type: 6 });
  const edit = calls[2];
  assertEquals(edit.method, "PATCH");
  assertEquals(edit.url, "https://discord.test/api/v10/webhooks/app-1/tok-7/messages/@original");
  assertEquals(JSON.parse(edit.body), outcome);
  client.stop();
});

// A component's @original is the message the control sits on — a type-4 reply
// (e.g. the allow-list rejection) must not overwrite it; it goes out as a
// follow-up, which keeps its ephemeral flag.
Deno.test("gateway: component message reply (type 4) after pre-ACK is sent as a follow-up, not an edit", async () => {
  const signer = await createGatewaySigner();
  const reply = { content: "You are not authorized to use this bot here.", flags: 64 };
  const { client, sockets, calls } = interactionClient(signer, (req) => {
    if (req.url.endsWith("/eve/v1/discord")) return Response.json({ type: 4, data: reply });
    return new Response(null, { status: 200 });
  });
  client.start();
  await until(() => sockets.length === 1);
  sockets[0].emit({ op: 10, d: { heartbeat_interval: 60_000 } });
  sockets[0].emit({
    op: 0,
    t: "INTERACTION_CREATE",
    s: 1,
    d: { id: "inter-8", token: "tok-8", type: 3, application_id: "app-1", data: { custom_id: "eve_choice:a" } },
  });
  await until(() => calls.length === 3);
  const followUp = calls[2];
  assertEquals(followUp.method, "POST");
  assertEquals(followUp.url, "https://discord.test/api/v10/webhooks/app-1/tok-8");
  assertEquals(JSON.parse(followUp.body), reply);
  client.stop();
});

// A modal (type 9) is only valid as the FIRST response, so components that open
// one (postQuestion's "Answer", freeform HITL) are not pre-ACKed.
for (const customId of ["eve_question", "eve_input_freeform:cmVxLTE"]) {
  Deno.test(`gateway: modal-opening component (${customId}) is NOT pre-ACKed — the modal IS the callback`, async () => {
    const signer = await createGatewaySigner();
    const modal = { type: 9, data: { custom_id: "eve_question_modal", title: "Q", components: [] } };
    const { client, sockets, calls } = interactionClient(signer, (req) => {
      if (req.url.endsWith("/eve/v1/discord")) return Response.json(modal);
      return new Response(null, { status: 204 });
    });
    client.start();
    await until(() => sockets.length === 1);
    sockets[0].emit({ op: 10, d: { heartbeat_interval: 60_000 } });
    sockets[0].emit({
      op: 0,
      t: "INTERACTION_CREATE",
      s: 1,
      d: { id: "inter-9", token: "tok-9", type: 3, application_id: "app-1", data: { custom_id: customId, component_type: 2 } },
    });
    await until(() => calls.length === 2);
    await new Promise((r) => setTimeout(r, 30));
    assert(calls[0].url.endsWith("/eve/v1/discord"));
    assertEquals(calls[1].url, "https://discord.test/api/v10/interactions/inter-9/tok-9/callback");
    assertEquals(JSON.parse(calls[1].body), modal);
    assertEquals(calls.length, 2);
    client.stop();
  });
}

Deno.test("componentOpensModal matches only the modal-opening custom_ids", () => {
  assert(componentOpensModal("eve_question"));
  assert(componentOpensModal("eve_input_freeform:abc"));
  assert(!componentOpensModal("eve_question_modal"));
  assert(!componentOpensModal("eve_input:abc"));
  assert(!componentOpensModal("eve_choice:a"));
  assert(!componentOpensModal(undefined));
});

Deno.test("gateway: modal submit (type 5) is NOT pre-ACKed — the route's response IS the callback", async () => {
  const signer = await createGatewaySigner();
  const { client, sockets, calls } = interactionClient(signer, (req) => {
    if (req.url.endsWith("/eve/v1/discord")) {
      return Response.json({ type: 4, data: { content: "Answer received.", flags: 64 } });
    }
    return new Response(null, { status: 204 });
  });
  client.start();
  await until(() => sockets.length === 1);
  sockets[0].emit({ op: 10, d: { heartbeat_interval: 60_000 } });
  sockets[0].emit({
    op: 0,
    t: "INTERACTION_CREATE",
    s: 1,
    d: { id: "inter-4", token: "tok-4", type: 5, application_id: "app-1" },
  });
  await until(() => calls.length === 2);
  // Leg 1 is the loopback (no pre-ACK); leg 2 is the route response as callback.
  assert(calls[0].url.endsWith("/eve/v1/discord"));
  assertEquals(calls[1].url, "https://discord.test/api/v10/interactions/inter-4/tok-4/callback");
  assertEquals(JSON.parse(calls[1].body), { type: 4, data: { content: "Answer received.", flags: 64 } });
  client.stop();
});

Deno.test("gateway: a rejected loopback POST (401) sends nothing beyond the pre-ACK", async () => {
  const signer = await createGatewaySigner();
  const { client, sockets, calls } = interactionClient(signer, (req) => {
    if (req.url.endsWith("/eve/v1/discord")) return new Response("unauthorized", { status: 401 });
    return new Response(null, { status: 204 });
  });
  client.start();
  await until(() => sockets.length === 1);
  sockets[0].emit({ op: 10, d: { heartbeat_interval: 60_000 } });
  sockets[0].emit({ op: 0, t: "INTERACTION_CREATE", s: 1, d: { id: "i", token: "tok", type: 2 } });
  await until(() => calls.length === 2);
  // Give a would-be third leg a chance to (wrongly) fire.
  await new Promise((r) => setTimeout(r, 30));
  assertEquals(calls.length, 2); // pre-ACK + rejected loopback, nothing else
  client.stop();
});

// ---- reconnect / resume ------------------------------------------------------

Deno.test("gateway: op 7 RECONNECT → new connection RESUMEs with session id and seq", async () => {
  const signer = await createGatewaySigner();
  const { client, sockets } = makeClient({ signer });
  client.start();
  await until(() => sockets.length === 1);
  const s1 = sockets[0];
  s1.emit({ op: 10, d: { heartbeat_interval: 60_000 } });
  s1.emit({ op: 0, t: "READY", s: 11, d: { session_id: "sess-9", resume_gateway_url: "wss://resume.test" } });

  s1.emit({ op: 7 });
  await until(() => sockets.length === 2);
  const s2 = sockets[1];
  assert(String((s2 as FakeSocket & { url?: string }).url).startsWith("wss://resume.test"));
  s2.emit({ op: 10, d: { heartbeat_interval: 60_000 } });
  assertEquals(s2.sent[0], { op: 6, d: { token: "bot-token-1", session_id: "sess-9", seq: 11 } });
  client.stop();
});

Deno.test("gateway: INVALID_SESSION (d=false) drops the session and re-IDENTIFYs", async () => {
  const signer = await createGatewaySigner();
  const { client, sockets } = makeClient({ signer });
  client.start();
  await until(() => sockets.length === 1);
  const s1 = sockets[0];
  s1.emit({ op: 10, d: { heartbeat_interval: 60_000 } });
  s1.emit({ op: 0, t: "READY", s: 2, d: { session_id: "sess", resume_gateway_url: "wss://resume.test" } });
  s1.emit({ op: 9, d: false });
  await until(() => sockets.length === 2);
  const s2 = sockets[1];
  s2.emit({ op: 10, d: { heartbeat_interval: 60_000 } });
  assertEquals(s2.sent[0].op, 2, "must IDENTIFY, not RESUME, after an unresumable session");
  client.stop();
});

Deno.test("gateway: fatal close code 4004 stops the client (no reconnect)", async () => {
  const signer = await createGatewaySigner();
  const { client, sockets } = makeClient({ signer });
  client.start();
  await until(() => sockets.length === 1);
  sockets[0].emit({ op: 10, d: { heartbeat_interval: 60_000 } });
  sockets[0].serverClose(4004, "Authentication failed.");
  await new Promise((r) => setTimeout(r, 30));
  assertEquals(sockets.length, 1, "no reconnect after a fatal close");
  assertEquals(client.running, false);
});

Deno.test("gateway: non-fatal close reconnects with backoff", async () => {
  const signer = await createGatewaySigner();
  const { client, sockets } = makeClient({ signer });
  client.start();
  await until(() => sockets.length === 1);
  sockets[0].emit({ op: 10, d: { heartbeat_interval: 60_000 } });
  sockets[0].serverClose(1006, "abnormal");
  await until(() => sockets.length === 2);
  client.stop();
});

Deno.test("gateway: discovers the URL via GET /gateway/bot when none is configured", async () => {
  const signer = await createGatewaySigner();
  const { fn, calls } = fakeFetch((req) => {
    if (req.url.endsWith("/gateway/bot")) return Response.json({ url: "wss://discovered.test" });
    return new Response(null, { status: 204 });
  });
  const sockets: Array<FakeSocket & { url?: string }> = [];
  const client = new DiscordGatewayClient({
    botToken: "bot-token-2",
    forwardUrl: "http://local/eve/v1/discord",
    signer,
    apiBaseUrl: "https://discord.test/api/v10",
    fetch: fn,
    createSocket: (url) => {
      const s = new FakeSocket() as FakeSocket & { url?: string };
      s.url = url;
      sockets.push(s);
      return s;
    },
  });
  client.start();
  await until(() => sockets.length === 1);
  assertEquals(calls[0].url, "https://discord.test/api/v10/gateway/bot");
  assertEquals(calls[0].headers["authorization"], "Bot bot-token-2");
  assert(sockets[0].url!.startsWith("wss://discovered.test"));
  client.stop();
});

// ---- switch parsing ----------------------------------------------------------

Deno.test("gatewayModeEnabled accepts 1/true/gateway/yes/on and rejects the rest", () => {
  for (const v of ["1", "true", "TRUE", "gateway", "yes", "on"]) assert(gatewayModeEnabled(v), v);
  for (const v of [undefined, "", "0", "false", "webhook", "off"]) assert(!gatewayModeEnabled(v), String(v));
});

// ---- message forwarding ------------------------------------------------------

const MESSAGE_EVENT = {
  id: "msg-1",
  channel_id: "thread-1",
  guild_id: "guild-1",
  content: "<@app-1> hello",
  author: { id: "user-1", username: "alice", bot: false },
  mentions: [{ id: "app-1" }],
};

Deno.test("gateway: MESSAGE_CREATE is signed and forwarded to messageForwardUrl, no callback leg", async () => {
  const signer = await createGatewaySigner();
  const { client, sockets, calls } = makeClient({
    signer,
    messageForwardUrl: "http://127.0.0.1:8001/plugins/trex/claw/eve/v1/discord/messages",
  });
  client.start();
  await until(() => sockets.length === 1);
  sockets[0].emit({ op: 10, d: { heartbeat_interval: 60_000 } });
  sockets[0].emit({ op: 0, t: "MESSAGE_CREATE", s: 1, d: MESSAGE_EVENT });
  await until(() => calls.some((c) => c.url.endsWith("/discord/messages")));
  const fwd = calls.find((c) => c.url.endsWith("/discord/messages"))!;
  assertEquals(fwd.method, "POST");
  assertEquals(JSON.parse(fwd.body).id, "msg-1");
  // Signed with the ephemeral key — verify with the SAME vendored verifier.
  const ok = await verifyDiscordSignature({
    publicKey: signer.publicKeyHex,
    signature: fwd.headers["x-signature-ed25519"],
    timestamp: fwd.headers["x-signature-timestamp"],
    body: fwd.body,
  });
  assert(ok);
  // No interaction-callback POST for messages.
  assert(!calls.some((c) => c.url.includes("/interactions/")));
  client.stop();
});

Deno.test("gateway: bot-authored MESSAGE_CREATE is dropped before forwarding", async () => {
  const signer = await createGatewaySigner();
  const { client, sockets, calls } = makeClient({
    signer,
    messageForwardUrl: "http://127.0.0.1:8001/x/messages",
  });
  client.start();
  await until(() => sockets.length === 1);
  sockets[0].emit({ op: 10, d: { heartbeat_interval: 60_000 } });
  sockets[0].emit({
    op: 0,
    t: "MESSAGE_CREATE",
    s: 1,
    d: { ...MESSAGE_EVENT, author: { id: "app-1", username: "trex", bot: true } },
  });
  // Give the (non-)forwarding a beat, then confirm nothing went out.
  await new Promise((r) => setTimeout(r, 50));
  assert(!calls.some((c) => c.url.includes("/messages")));
  client.stop();
});

Deno.test("gateway: IDENTIFY carries the configured intents", async () => {
  const signer = await createGatewaySigner();
  const { client, sockets } = makeClient({ signer, intents: (1 << 9) | (1 << 15) });
  client.start();
  await until(() => sockets.length === 1);
  sockets[0].emit({ op: 10, d: { heartbeat_interval: 60_000 } });
  await until(() => sockets[0].sent.some((m) => m.op === 2));
  const identify = sockets[0].sent.find((m) => m.op === 2)!;
  assertEquals((identify.d as { intents: number }).intents, 33280);
  client.stop();
});

Deno.test("gateway: transient 5xx on the messages route is retried until it succeeds", async () => {
  const signer = await createGatewaySigner();
  let hits = 0;
  const { fn, calls } = fakeFetch((req) => {
    if (req.url.endsWith("/messages")) {
      hits++;
      // First two attempts land mid worker-recycle; third succeeds.
      return hits < 3 ? new Response("worker recycling", { status: 503 }) : new Response(null, { status: 200 });
    }
    return new Response(null, { status: 204 });
  });
  const sockets: FakeSocket[] = [];
  const client = new DiscordGatewayClient({
    botToken: "t",
    forwardUrl: "http://local/eve/v1/discord",
    messageForwardUrl: "http://local/eve/v1/discord/messages",
    signer,
    apiBaseUrl: "https://discord.test/api/v10",
    gatewayUrl: "wss://gateway.test",
    fetch: fn,
    forwardRetryBaseMs: 1,
    createSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
  });
  client.start();
  await until(() => sockets.length === 1);
  sockets[0].emit({ op: 10, d: { heartbeat_interval: 60_000 } });
  sockets[0].emit({ op: 0, t: "MESSAGE_CREATE", s: 1, d: MESSAGE_EVENT });
  await until(() => hits === 3);
  assertEquals(calls.filter((c) => c.url.endsWith("/messages")).length, 3);
  client.stop();
});

Deno.test("gateway: messages route down for all attempts drops the message without throwing", async () => {
  const signer = await createGatewaySigner();
  let hits = 0;
  const { fn } = fakeFetch((req) => {
    if (req.url.endsWith("/messages")) {
      hits++;
      throw new Error("connection refused");
    }
    return new Response(null, { status: 204 });
  });
  const sockets: FakeSocket[] = [];
  const client = new DiscordGatewayClient({
    botToken: "t",
    forwardUrl: "http://local/eve/v1/discord",
    messageForwardUrl: "http://local/eve/v1/discord/messages",
    signer,
    apiBaseUrl: "https://discord.test/api/v10",
    gatewayUrl: "wss://gateway.test",
    fetch: fn,
    forwardRetryBaseMs: 1,
    forwardAttempts: 2,
    createSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
  });
  client.start();
  await until(() => sockets.length === 1);
  sockets[0].emit({ op: 10, d: { heartbeat_interval: 60_000 } });
  sockets[0].emit({ op: 0, t: "MESSAGE_CREATE", s: 1, d: MESSAGE_EVENT });
  await until(() => hits === 2);
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(hits, 2, "exactly forwardAttempts attempts, then give up");
  client.stop();
});

Deno.test("gateway: connection that never READYs is closed by the watchdog and reconnects", async () => {
  const signer = await createGatewaySigner();
  const sockets: FakeSocket[] = [];
  const { fn } = fakeFetch(() => new Response(null, { status: 204 }));
  const client = new DiscordGatewayClient({
    botToken: "t",
    forwardUrl: "http://local/eve/v1/discord",
    signer,
    apiBaseUrl: "https://discord.test/api/v10",
    gatewayUrl: "wss://gateway.test",
    fetch: fn,
    reconnectBaseMs: 1,
    readyTimeoutMs: 15,
    createSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
  });
  client.start();
  await until(() => sockets.length === 1);
  // HELLO arrives and heartbeats run, but READY never comes (half-open session).
  sockets[0].emit({ op: 10, d: { heartbeat_interval: 60_000 } });
  await until(() => sockets.length === 2);
  assertEquals(sockets[0].closedWith?.code, 4903);
  client.stop();
});

Deno.test("gateway: watchdog does not fire on a connection that reached READY", async () => {
  const signer = await createGatewaySigner();
  const sockets: FakeSocket[] = [];
  const { fn } = fakeFetch(() => new Response(null, { status: 204 }));
  const client = new DiscordGatewayClient({
    botToken: "t",
    forwardUrl: "http://local/eve/v1/discord",
    signer,
    apiBaseUrl: "https://discord.test/api/v10",
    gatewayUrl: "wss://gateway.test",
    fetch: fn,
    readyTimeoutMs: 15,
    createSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
  });
  client.start();
  await until(() => sockets.length === 1);
  sockets[0].emit({ op: 10, d: { heartbeat_interval: 60_000 } });
  sockets[0].emit({ op: 0, t: "READY", s: 1, d: { session_id: "s", resume_gateway_url: "wss://r.test" } });
  await new Promise((r) => setTimeout(r, 40));
  assertEquals(sockets.length, 1, "no watchdog-triggered reconnect after READY");
  assertEquals(sockets[0].closedWith, null);
  client.stop();
});

Deno.test("gateway: MESSAGE_CREATE without messageForwardUrl is ignored", async () => {
  const signer = await createGatewaySigner();
  const { client, sockets, calls } = makeClient({ signer });
  client.start();
  await until(() => sockets.length === 1);
  sockets[0].emit({ op: 10, d: { heartbeat_interval: 60_000 } });
  sockets[0].emit({ op: 0, t: "MESSAGE_CREATE", s: 1, d: MESSAGE_EVENT });
  await new Promise((r) => setTimeout(r, 50));
  assertEquals(calls.filter((c) => c.method === "POST").length, 0);
  client.stop();
});
