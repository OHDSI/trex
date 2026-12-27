import assert, { deepStrictEqual as assertEquals, rejects as assertRejects } from "node:assert/strict";
import express from "express";
import { Pool } from "pg";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { createGatewaySigner } from "../agents/gateway/discord.ts";
import { _resetDekCache, _setDekForTests } from "../auth/dek.ts";
import { signAccessToken } from "../auth/jwt.ts";
import { mountReleases } from "./routes.ts";
import { Releases, type Reply } from "./service.ts";
import { decide, settings } from "./store.ts";
import { BASE_PATH, PLUGINS_BASE_PATH } from "../config.ts";

const db = Deno.env.get("CLAW_TEST_DATABASE_URL");
Deno.test({
  name: "signed Discord → expiring grant → atomic tag → durable workflow result",
  ignore: !db,
  async fn() {
    const pool = new Pool({ connectionString: db });
    const user = "111111111111111111",
      other = "222222222222222222",
      channel = "333333333333333333",
      guild = "444444444444444444";
    const signer = await createGatewaySigner();
    const env = {
      DISCORD_PUBLIC_KEY: signer.publicKeyHex,
      DISCORD_BOT_TOKEN: "fake",
      DISCORD_APPLICATION_ID: "555555555555555555",
      DISCORD_ALLOWED_USERS: user + "," + other,
      DISCORD_ALLOWED_CHANNELS: channel,
      DISCORD_GATEWAY: "1",
      DISCORD_MESSAGES: "1",
    };
    const app = express();
    const stop = mountReleases(app, pool, () => env);
    app.post(PLUGINS_BASE_PATH + "/trex/claw/eve/v1/discord", (req, res) => {
      res.json({ ordinary: JSON.parse(req.body.toString()).id });
    });
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert(address && typeof address !== "string");
    const base = "http://127.0.0.1:" + address.port;
    const oldKey = Deno.env.get("TREX_ROOT_KEY");
    Deno.env.set("TREX_ROOT_KEY", btoa("1".repeat(32)));
    _setDekForTests(new Uint8Array(32).fill(1));
    const real = globalThis.fetch;
    let head = "a".repeat(40), tagSha = "", creates = 0, published = false;
    const posted: { content: string; components: { components: { custom_id: string }[] }[] }[] = [];
    const fake = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname === "discord.com") {
        if (init?.method === "GET") return Response.json({ guild_id: guild });
        posted.push(JSON.parse(String(init?.body)));
        return Response.json({ id: channel });
      }
      assertEquals(url.hostname, "api.github.com");
      if (url.pathname.endsWith("/access_tokens")) return Response.json({ token: "installation" });
      if (url.pathname.endsWith("/branches/main")) return Response.json({ commit: { sha: head } });
      if (url.pathname.endsWith("/check-runs")) {
        return Response.json({ total_count: 1, check_runs: [{ conclusion: "success" }] });
      }
      if (url.pathname.endsWith("/status")) {
        return Response.json({ total_count: 0 });
      }
      if (url.pathname.endsWith("/releases")) return Response.json([]);
      if (url.pathname.includes("/git/ref/tags/")) {
        return tagSha ? Response.json({ object: { sha: tagSha } }) : new Response(null, { status: 404 });
      }
      if (url.pathname.endsWith("/git/refs")) {
        assertEquals(init?.method, "POST");
        const body = JSON.parse(String(init?.body));
        assertEquals(body.ref, "refs/tags/v1.0.0-beta.1");
        creates++;
        tagSha = body.sha;
        // Simulate losing the response after GitHub has already created the tag.
        throw new TypeError("Disconnected");
      }
      if (url.pathname.includes("/actions/workflows/plugin-ci.yml/runs")) {
        return Response.json({
          workflow_runs: [
            {
              head_branch: "v1.0.0-beta.1",
              head_sha: head,
              status: published ? "completed" : "in_progress",
              conclusion: published ? "success" : null,
              html_url: "https://github.com/run",
            },
          ],
        });
      }
      if (url.pathname.includes("/releases/tags/")) {
        return published
          ? Response.json({
            draft: false,
            prerelease: true,
            tag_name: "v1.0.0-beta.1",
            html_url: "https://github.com/release",
          })
          : new Response(null, { status: 404 });
      }
      throw Error("Unexpected request");
    };
    globalThis.fetch = (input, init) => Promise.resolve(fake(input, init));
    let interaction = 100000000000000000n;
    const event = async (data: unknown, id = user, invalid = false, channelId = channel, mention = false) => {
      const raw = JSON.stringify({
        id: String(++interaction),
        application_id: env.DISCORD_APPLICATION_ID,
        channel_id: channelId,
        guild_id: guild,
        member: { user: { id } },
        type: typeof data === "string" ? 2 : 3,
        data: typeof data === "string" ? { name: "trex", options: [{ name: "message", value: data }] } : data,
        ...(mention
          ? { type: 0, author: { id }, content: "<@" + env.DISCORD_APPLICATION_ID + "> " + data }
          : {}),
      });
      const stamp = String(Math.floor(Date.now() / 1000));
      const signature = await signer.sign(stamp, raw);
      const res = await real(
        base + PLUGINS_BASE_PATH + "/trex/claw/eve/v1/discord" + (mention ? "/messages" : ""),
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-signature-ed25519": signature,
            "x-signature-timestamp": stamp,
          },
          body: invalid ? raw + " " : raw,
        },
      );
      return res.ok ? await res.json() : await res.text();
    };
    const service = () =>
      new Releases(pool, () => env, (_channel: string, reply: Reply) => {
        posted.push({ content: reply.content, components: [] });
        return Promise.resolve();
      });
    const tick = async () => {
      await pool.query("UPDATE claw.releases SET poll_after=now()");
      await service().tick();
    };
    const wait = async (index: number) => {
      for (let i = 0; i < 150 && !posted[index]; i++) await new Promise((r) => setTimeout(r, 20));
      assert(posted[index], "missing Discord response");
      return posted[index];
    };
    const preview = async (mention = false) => {
      const index = posted.length;
      await event("release trex 1.0.0-beta.1", user, false, channel, mention);
      const reply = await wait(index);
      assert(reply.content.includes(head));
      return { component_type: 2, custom_id: reply.components[0].components[0].custom_id };
    };
    try {
      // Use a fresh disposable database only. Fail rather than altering an existing installation.
      await pool.query("CREATE SCHEMA claw");
      for (
        const file of Array.from(
          Deno.readDirSync(new URL("../../../plugins/claw/migrations", import.meta.url)),
        ).filter((f) => f.name.endsWith(".sql")).sort((a, b) =>
          a.name.localeCompare(b.name, "en", { numeric: true })
        )
      ) {
        await pool.query(
          await Deno.readTextFile(new URL("../../../plugins/claw/migrations/" + file.name, import.meta.url)),
        );
      }
      const adminUser = { id: crypto.randomUUID(), email: null, role: "admin" };
      const session = crypto.randomUUID();
      await pool.query(`CREATE SCHEMA trexdb;
        CREATE TABLE trexdb."user"(id text,role text,banned boolean,"deletedAt" timestamptz,"mustChangePassword" boolean);
        CREATE TABLE trexdb.refresh_token("userId" text,session_id uuid,revoked boolean)`);
      await pool.query('INSERT INTO trexdb."user"(id,role) VALUES ($1,$2)', [adminUser.id, adminUser.role]);
      await pool.query("INSERT INTO trexdb.refresh_token VALUES ($1,$2,false)", [adminUser.id, session]);
      const admin = await signAccessToken(adminUser, session);
      const inactive = await signAccessToken(adminUser, crypto.randomUUID());
      const regular = await signAccessToken(
        { id: crypto.randomUUID(), email: null, role: "user" },
        crypto.randomUUID(),
      );
      const api = async (token: string, body?: unknown) =>
        await real(base + BASE_PATH + "/admin/claw/releases", {
          method: body ? "PUT" : "GET",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
          body: body ? JSON.stringify(body) : undefined,
        });
      for (const token of ["", regular, inactive]) {
        const result = await api(token, { enabled: true });
        assertEquals(result.status, 403);
        await result.text();
      }
      const initial = await (await api(admin)).json();
      assertEquals(initial.enabled, false);
      const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
        type: "pkcs1",
        format: "pem",
      });
      const change = {
        ...initial,
        enabled: true,
        projects: initial.projects.map((p: object) => ({ ...p, enabled: true })),
        grants: [{ project: "trex", discord_user_id: user, prerelease: true, stable: false }],
        app: { app_id: "123", installation_id: "456", private_key: pem },
      };
      const saved = await (await api(admin, change)).json();
      assertEquals(saved.app?.connected, true, JSON.stringify(saved.error));
      assert(!JSON.stringify(saved).includes("PRIVATE KEY"));
      assert(!JSON.stringify(saved).includes("encrypted_key"));
      assertEquals(await event("release trex 1.0.0", user, true), "Unauthorized");
      assert((await event("help")).ordinary);
      for (
        const [id, cmd] of [[other, "release trex 1.0.0-beta.1"], [user, "release trex 1.0.0"], [
          user,
          "release sibyl 1.0.0-beta.1",
        ]]
      ) {
        const i = posted.length;
        await event(cmd, id);
        assert((await wait(i)).content.includes("permission"));
      }
      const first = await preview(true);
      assertEquals((await event(first, other)).type, 4);
      assertEquals((await event(first, user, false, other)).type, 4);
      env.DISCORD_ALLOWED_USERS = other;
      assertEquals((await event(first)).type, 4);
      env.DISCORD_ALLOWED_USERS = user + "," + other;
      const policy = await settings(pool);
      assertEquals((await (await api(admin, { ...policy, grants: [] })).json()).grants, []);
      assertEquals((await event(first)).type, 4);
      await (await api(admin, { ...policy, revision: policy.revision + 1 })).text();
      const expired = await preview();
      await pool.query(
        "UPDATE claw.releases SET expires_at=now()-interval '1 minute' WHERE status='pending'",
      );
      assertEquals((await event(expired)).type, 4);
      const cancel = await preview();
      assertEquals(
        (await event({ ...cancel, custom_id: cancel.custom_id.replace("confirm", "cancel") })).type,
        7,
      );
      assertEquals((await event(cancel)).type, 4);
      const revoked = await preview();
      assertEquals((await event(revoked)).type, 7);
      const prior = await settings(pool);
      const disabled = await (await api(admin, { ...prior, enabled: false })).json();
      assertEquals(disabled.enabled, false);
      await tick();
      assertEquals(creates, 0);
      assertEquals((await api(admin, prior)).status, 400);
      await (await api(admin, { ...prior, revision: disabled.revision })).text();
      const stale = await preview();
      assertEquals((await event(stale)).type, 7);
      head = "b".repeat(40);
      await tick();
      assertEquals(creates, 0);
      await tick();
      const ok = await preview();
      const second = await preview();
      const answers = await Promise.all([event(ok), event(ok)]);
      assertEquals(answers.map((a) => a.type).sort(), [4, 7]);
      await assertRejects(() =>
        decide(pool, env, { guild, channel, userId: user }, second.custom_id.split(":")[2], true)
      );
      await Promise.all([tick(), service().tick()]);
      assertEquals(creates, 1);
      assertEquals(tagSha, head);
      await tick();
      assertEquals(creates, 1);
      assertEquals((await pool.query("SELECT * FROM claw.releases WHERE status='running'")).rowCount, 1);
      published = true;
      await tick();
      await tick();
      assertEquals(creates, 1);
      assertEquals(
        posted.at(-1)?.content,
        "trex v1.0.0-beta.1 · published https://github.com/run https://github.com/release",
      );
      assertEquals((await pool.query("SELECT * FROM claw.releases WHERE status='published'")).rowCount, 1);
      await assertRejects(() => pool.query("DELETE FROM claw.release_audit"));
    } finally {
      stop();
      globalThis.fetch = real;
      _resetDekCache();
      if (oldKey === undefined) Deno.env.delete("TREX_ROOT_KEY");
      else Deno.env.set("TREX_ROOT_KEY", oldKey);
      server.close();
      await pool.end();
    }
  },
});
