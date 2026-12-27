import { assertEquals } from "jsr:@std/assert";
import { Pool } from "pg";
import { signAccessToken } from "../auth/jwt.ts";
import type { ResolvedCredential } from "../auth/sb-keys.ts";
import "./authz.ts";
import { _handleJoin, channelsByTopic } from "./channel.ts";
import type { PhoenixMessage } from "./protocol.ts";
import { _onMessage, RealtimeSocket } from "./socket.ts";

if (!Deno.env.get("TREX_ROOT_KEY")) {
  Deno.env.set("TREX_ROOT_KEY", btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))));
}

const now = () => Math.floor(Date.now() / 1000);
const tokenFor = (id: string, exp?: number) => signAccessToken({ id, email: null, role: "user" }, "s1", exp);

function openSocket(claims: Record<string, unknown>) {
  const sent: PhoenixMessage[] = [];
  const ws = { readyState: 1, bufferedAmount: 0, send: (raw: string) => sent.push(JSON.parse(raw)), close() {} };
  // deno-lint-ignore no-explicit-any
  const sock = new RealtimeSocket(ws as any, claims as unknown as ResolvedCredential);
  const join = (name: string, payload: Record<string, unknown> = {}) =>
    _handleJoin(sock, { topic: `realtime:${name}`, event: "phx_join", ref: "1", join_ref: "1", payload });
  const refresh = (name: string, access_token: string) =>
    _onMessage(sock, JSON.stringify({ topic: `realtime:${name}`, event: "access_token", ref: "2", payload: { access_token } }));
  const events = (name: string) => sent.filter((m) => m.topic === `realtime:${name}`).map((m) => m.event);
  const lastReply = () => sent.filter((m) => m.event === "phx_reply").at(-1)?.payload;
  return { sock, sent, join, refresh, events, lastReply };
}

Deno.test("channels are closed when the token expires, and joins need a new one", async () => {
  const s = openSocket({ role: "authenticated", sub: "u1", exp: now() + 1 });
  try {
    await s.join("exp1");
    assertEquals(channelsByTopic.get("realtime:exp1")?.size, 1);
    await new Promise((r) => setTimeout(r, 1200));
    assertEquals(s.sock.channels.size, 0);
    assertEquals(channelsByTopic.get("realtime:exp1")?.size, 0);
    assertEquals(s.events("exp1").slice(-2), ["system", "phx_close"]);

    await s.join("exp1");
    assertEquals(s.lastReply().status, "error");
    await s.join("exp1", { access_token: await tokenFor("u1") });
    assertEquals(s.lastReply().status, "ok");
  } finally {
    s.sock.dispose();
  }
});

Deno.test("a refreshed token replaces the earlier expiry", async () => {
  const s = openSocket({ role: "authenticated", sub: "u1", exp: now() + 1 });
  try {
    await s.join("exp2");
    await s.refresh("exp2", await tokenFor("u1"));
    await new Promise((r) => setTimeout(r, 1200));
    assertEquals(s.sock.channels.size, 1);
  } finally {
    s.sock.dispose();
  }
});

Deno.test("credentials without an expiry and far-off expiries keep their channels", async () => {
  for (const claims of [{ role: "anon" }, { role: "anon", exp: now() + 10 * 365 * 86400 }]) {
    const s = openSocket(claims);
    await s.join("exp3");
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(s.sock.channels.size, 1);
    s.sock.dispose();
    assertEquals(s.sock.channels.size, 0);
  }
});

Deno.test("an invalid token closes the channel it was sent for", async () => {
  const s = openSocket({ role: "anon" });
  try {
    await s.join("bad1");
    await s.join("bad2");
    await s.refresh("bad1", "not-a-token");
    assertEquals([...s.sock.channels.keys()], ["realtime:bad2"]);
    assertEquals(s.sock.claims, { role: "anon" });
    await s.join("bad3", { access_token: "not-a-token" });
    assertEquals(s.lastReply().status, "error");
  } finally {
    s.sock.dispose();
  }
});

Deno.test("concurrent joins of one topic leave one channel", async () => {
  const s = openSocket({ role: "anon" });
  await Promise.all([s.join("twice"), s.join("twice")]);
  assertEquals(channelsByTopic.get("realtime:twice")?.size, 1);
  s.sock.dispose();
  assertEquals(channelsByTopic.get("realtime:twice")?.size, 0);
});

// DB-backed: policies on realtime.messages decide. Requires the realtime migrations.
Deno.test({
  name: "a refreshed token re-evaluates every private channel",
  ignore: !Deno.env.get("DATABASE_URL"),
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const pool = new Pool({ connectionString: Deno.env.get("DATABASE_URL") });
    const drop = () => pool.query("DROP POLICY IF EXISTS rt_socket_owner ON realtime.messages");
    const s = openSocket({ role: "anon" });
    try {
      await drop();
      // alice may use a:* and shared; bob only shared.
      await pool.query(`CREATE POLICY rt_socket_owner ON realtime.messages FOR SELECT TO authenticated USING (
        realtime.topic() = 'shared' OR
        (realtime.topic() LIKE 'a:%' AND current_setting('request.jwt.claims', true)::jsonb ->> 'sub' = 'alice'))`);
      const config = { private: true };
      await s.join("shared", { config });
      assertEquals(s.lastReply().status, "error"); // anon

      const access_token = await tokenFor("alice");
      for (const name of ["shared", "a:1", "a:2"]) {
        await s.join(name, { config, access_token });
        assertEquals(s.lastReply().status, "ok", name);
      }
      await s.join("public-one");

      await s.refresh("shared", await tokenFor("bob"));
      assertEquals([...s.sock.channels.keys()].sort(), ["realtime:public-one", "realtime:shared"]);
      assertEquals(s.events("a:1").slice(-2), ["system", "phx_close"]);
      assertEquals(s.events("a:2").slice(-2), ["system", "phx_close"]);
      assertEquals(channelsByTopic.get("realtime:a:1")?.size, 0);
    } finally {
      s.sock.dispose();
      await drop().catch(() => {});
      await pool.end();
    }
  },
});
