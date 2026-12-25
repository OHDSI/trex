import { assert, assertEquals, assertRejects, assertStringIncludes } from "jsr:@std/assert";
import askCodeAgentTool, { askCore, providerFromSettings, routeCodeTurn, type CodeTurnOutcome, type TransportDeps } from "./askCodeAgent.ts";
import type { CodeTurnArgs } from "../lib/code-stream.ts";
import { CODE_BASE, codeProgressOf, type TokioClient } from "../lib/code-session.ts";
import type { MirrorDeps } from "../lib/chat-mirror.ts";

function fakeSql() {
  const store = new Map<string, any>();
  const calls: string[] = [];
  const fn = (sql: string, params: unknown[] = []) => {
    calls.push(sql.split("\n")[0].trim());
    if (sql.startsWith("SELECT")) {
      const r = store.get(String(params[0]));
      return Promise.resolve({ rows: r ? [r] : [] });
    }
    // setAutoReviewSince writes only its own column.
    if (sql.includes("auto_review_since")) {
      store.set(String(params[0]), { ...(store.get(String(params[0])) ?? { session_id: params[0] }), auto_review_since: params[1] });
      return Promise.resolve({ rows: [] });
    }
    store.set(String(params[0]), {
      session_id: params[0], code_session_id: params[1], event_cursor: params[2], app_id: params[3] ?? null,
      code_turn_id: params[4] ?? null,
    });
    return Promise.resolve({ rows: [] });
  };
  return { fn, store, calls };
}

// Stubs code-stream's runCodeTurn: records the args askCore passed and returns a
// canned reply + chat id, so the orchestration logic is exercised without a
// live coder.
function stubTurn(reply = "ok", chatId = "chat-1") {
  const seen: CodeTurnArgs[] = [];
  const fn = (args: CodeTurnArgs) => {
    seen.push(args);
    return Promise.resolve({ chatId, replyText: reply });
  };
  return { fn, seen };
}

Deno.test("askCore opens a coder chat on first use and stores its id", async () => {
  const sql = fakeSql();
  const turn = stubTurn("on it — here is my plan", "chat-1");
  const out = await askCore(
    sql.fn,
    { sessionId: "s1", userId: "u1" },
    { message: "Build X with acceptance criteria Y" },
    turn.fn,
  );
  assertEquals(out.reply, "on it — here is my plan");
  assertEquals(turn.seen[0].chatId, null); // first use — no prior chat
  assertEquals(turn.seen[0].message, "Build X with acceptance criteria Y");
  assertEquals(turn.seen[0].userId, "u1");
  const row = sql.store.get("s1");
  assertEquals(row.code_session_id, "chat-1");
  assertEquals(Number(row.event_cursor), 0);
});

Deno.test("askCore passes the chosen app on first call and persists it", async () => {
  const sql = fakeSql();
  const turn = stubTurn();
  await askCore(sql.fn, { sessionId: "s1", userId: "u1" }, { message: "Build X", app: "app-7" }, turn.fn);
  assertEquals(turn.seen[0].appId, "app-7");
  assertEquals(sql.store.get("s1").app_id, "app-7");
});

Deno.test("askCore keeps the stored app once the chat exists (mid-task change ignored)", async () => {
  const sql = fakeSql();
  sql.store.set("s1", { session_id: "s1", code_session_id: "chat-1", event_cursor: 0, app_id: "app-7" });
  const turn = stubTurn();
  await askCore(sql.fn, { sessionId: "s1", userId: "u1" }, { message: "continue", app: "app-9" }, turn.fn);
  assertEquals(turn.seen[0].appId, "app-7"); // stored app wins
  assertEquals(sql.store.get("s1").app_id, "app-7");
});

Deno.test("askCore continues the SAME coder chat", async () => {
  const sql = fakeSql();
  sql.store.set("s1", { session_id: "s1", code_session_id: "chat-1", event_cursor: 0, app_id: null });
  const turn = stubTurn("answered", "chat-1");
  const out = await askCore(
    sql.fn,
    { sessionId: "s1", userId: "u1" },
    { message: "the team says: use option B" },
    turn.fn,
  );
  assertEquals(out.reply, "answered");
  assertEquals(turn.seen[0].chatId, "chat-1"); // continues the stored chat
});

// The heartbeat is wired through askCodeAgent so claw can still show a sign of
// life while blocked inside this hand-off.
Deno.test("askCore passes onProgress to the coder turn when a channelId is available", async () => {
  const sql = fakeSql();
  const turn = stubTurn();
  await askCore(sql.fn, { sessionId: "s1", userId: "u1", channelId: "chan-1" }, { message: "go" }, turn.fn);
  assertEquals(typeof turn.seen[0].onProgress, "function");
});

Deno.test("askCore passes no onProgress at all when there is no channelId — never a no-op timer", async () => {
  const sql = fakeSql();
  const turn = stubTurn();
  await askCore(sql.fn, { sessionId: "s1", userId: "u1" }, { message: "go" }, turn.fn);
  assertEquals(turn.seen[0].onProgress, undefined);
});

Deno.test("askCore's onProgress posts 'Still on it: <note>' to the channel and swallows a post failure", async () => {
  const sql = fakeSql();
  const turn = stubTurn();
  const originalFetch = globalThis.fetch;
  const originalToken = Deno.env.get("DISCORD_BOT_TOKEN");
  const posts: { url: string; body: unknown }[] = [];
  try {
    Deno.env.set("DISCORD_BOT_TOKEN", "tok-1");
    globalThis.fetch = ((url: string, init?: RequestInit) => {
      posts.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return Promise.resolve(new Response("{}", { status: 500 })); // fails — must be swallowed
    }) as typeof fetch;

    await askCore(sql.fn, { sessionId: "s1", userId: "u1", channelId: "chan-1" }, { message: "go" }, turn.fn);
    const onProgress = turn.seen[0].onProgress!;
    onProgress("running tests");
    // Fire-and-forget: give the swallowed rejection a tick to settle before
    // asserting — a failing heartbeat must never surface as an unhandled
    // rejection or throw back into the caller.
    await new Promise((r) => setTimeout(r, 0));

    assertEquals(posts.length, 1);
    assertEquals(posts[0].url.includes("chan-1"), true);
    assertEquals((posts[0].body as { content: string }).content, "Still on it: running tests");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) Deno.env.delete("DISCORD_BOT_TOKEN");
    else Deno.env.set("DISCORD_BOT_TOKEN", originalToken);
  }
});

// Settled decisions ride every hand-off.
Deno.test("askCore prepends the decision ledger to the forwarded message when decisions exist", async () => {
  const sql = fakeSql();
  sql.store.set("s1", {
    session_id: "s1",
    code_session_id: "chat-1",
    event_cursor: 0,
    app_id: null,
    decisions: [{ at: "2026-08-06T12:00:00Z", question: "follow-up window", decision: "configurable, default 365 days" }],
  });
  const turn = stubTurn();
  await askCore(sql.fn, { sessionId: "s1", userId: "u1" }, { message: "next step: implement it" }, turn.fn);
  assertStringIncludes(turn.seen[0].message, "Already settled");
  assertStringIncludes(turn.seen[0].message, "follow-up window: configurable, default 365 days");
  assertStringIncludes(turn.seen[0].message, "next step: implement it");
});

Deno.test("askCore leaves the message untouched when there are no decisions yet", async () => {
  const sql = fakeSql();
  const turn = stubTurn();
  await askCore(sql.fn, { sessionId: "s1", userId: "u1" }, { message: "Build X" }, turn.fn);
  assertEquals(turn.seen[0].message, "Build X");
});

// The coder's reply ends with a machine trailer; the channel must never see
// it, and claw gets the parsed facts back.
Deno.test("askCore strips the handoff trailer from the reply and returns it parsed", async () => {
  const sql = fakeSql();
  const reply = 'Implemented and tested.\n\n<handoff track="light" saved="trex/specs/x.md" tests="4/4 pass"/>';
  const turn = stubTurn(reply);
  const out = await askCore(sql.fn, { sessionId: "s1", userId: "u1" }, { message: "go" }, turn.fn);
  assertEquals(out.reply, "Implemented and tested.");
  assertEquals(out.trailer?.track, "light");
  assertEquals(out.trailer?.saved, "trex/specs/x.md");
  assertEquals(out.trailer?.tests, "4/4 pass");
});

Deno.test("askCore returns a null trailer and the reply unchanged when the coder sends no trailer", async () => {
  const sql = fakeSql();
  const turn = stubTurn("Just prose, no trailer.");
  const out = await askCore(sql.fn, { sessionId: "s1", userId: "u1" }, { message: "go" }, turn.fn);
  assertEquals(out.reply, "Just prose, no trailer.");
  assertEquals(out.trailer, null);
});

// --- a coder turn that parks on a human approval ---------------------------

// Stubs the EVE transport's richer result: how the turn ended, where the cursor
// got to, and what it is parked on.
function stubEveTurn(result: Partial<CodeTurnOutcome>) {
  const seen: CodeTurnArgs[] = [];
  const fn = (args: CodeTurnArgs) => {
    seen.push(args);
    return Promise.resolve({ chatId: "chat-1", replyText: "", ...result } as CodeTurnOutcome);
  };
  return { fn, seen };
}

async function withDiscord(fn: (posts: { url: string; body: Record<string, unknown> }[]) => Promise<void>) {
  const originalFetch = globalThis.fetch;
  const originalToken = Deno.env.get("DISCORD_BOT_TOKEN");
  const posts: { url: string; body: Record<string, unknown> }[] = [];
  try {
    Deno.env.set("DISCORD_BOT_TOKEN", "tok-1");
    globalThis.fetch = ((url: string, init?: RequestInit) => {
      posts.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
      return Promise.resolve(new Response(JSON.stringify({ id: "msg-1" }), { status: 200 }));
    }) as typeof fetch;
    await fn(posts);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) Deno.env.delete("DISCORD_BOT_TOKEN");
    else Deno.env.set("DISCORD_BOT_TOKEN", originalToken);
  }
}

Deno.test("askCore posts the coder's approval gate to the thread and reports the park instead of a reply", async () => {
  await withDiscord(async (posts) => {
    const sql = fakeSql();
    const turn = stubEveTurn({
      nextCursor: 5,
      reason: "input-requested",
      pending: [{ requestId: "req-1", toolName: "runCommand", input: { cmd: "rm -rf build" } }],
    });
    const out = await askCore(
      sql.fn,
      { sessionId: "s1", userId: "u1", channelId: "chan-1" },
      { message: "go" },
      turn.fn,
    );

    assertEquals(posts.length, 1);
    assertStringIncludes(posts[0].url, "/channels/chan-1/messages");
    const row = (posts[0].body.components as Array<{ components: Array<Record<string, unknown>> }>)[0].components[0];
    // Buttons now, so the decision rides in the custom_id after the prefix
    // the adapter keys on.
    assertEquals(row.custom_id, "eve_choice:approve req-1");
    assertStringIncludes(out.reply, "req-1");
    assertStringIncludes(out.reply, "PAUSED");
    assertEquals(out.trailer, null);
    // The cursor the park reported is what a re-attach will resume from.
    assertEquals(Number(sql.store.get("s1").event_cursor), 5);
  });
});

Deno.test("askCore still hands the requestId over when there is no channel to render the gate in", async () => {
  const sql = fakeSql();
  const turn = stubEveTurn({
    nextCursor: 2,
    reason: "input-requested",
    pending: [{ requestId: "req-1", toolName: "runCommand", input: {} }],
  });
  const out = await askCore(sql.fn, { sessionId: "s1", userId: "u1" }, { message: "go" }, turn.fn);
  assertStringIncludes(out.reply, "req-1");
  assertStringIncludes(out.reply, "resolveCoderApproval");
});

Deno.test("askCore stores the turn's cursor when the transport reports one, and 0 when it does not", async () => {
  const eve = fakeSql();
  await askCore(eve.fn, { sessionId: "s1", userId: "u1" }, { message: "go" }, stubEveTurn({
    replyText: "done",
    nextCursor: 12,
    reason: "completed",
  }).fn);
  assertEquals(Number(eve.store.get("s1").event_cursor), 12);

  const legacy = fakeSql();
  await askCore(legacy.fn, { sessionId: "s1", userId: "u1" }, { message: "go" }, stubTurn("done").fn);
  assertEquals(Number(legacy.store.get("s1").event_cursor), 0);
});

// --- routeCodeTurn: real provider-based routing wired for production --------
// (askCore's own tests above always inject an explicit runTurn stub and so
// never exercise this; these tests drive routeCodeTurn directly with fake
// deps — never mintToken/Trex.req, which only resolve inside a staged worker.)

function baseArgs(overrides: Partial<CodeTurnArgs> = {}): CodeTurnArgs {
  return { chatId: null, message: "go", userId: "u1", appId: null, ...overrides };
}

function fakeClient(): TokioClient {
  return { req: () => Promise.resolve(new Response("{}", { status: 200 })) };
}

Deno.test("routeCodeTurn calls the eve transport for a claude-code account too", async () => {
  const seenEve: unknown[] = [];
  const deps: TransportDeps = {
    runLegacy: () => {
      throw new Error("must not call legacy — eve hosts the sidecar since phase 2");
    },
    runEve: (_client, runArgs) => {
      seenEve.push(runArgs);
      return Promise.resolve({ codeSessionId: "sess-1", replyText: "ok", nextCursor: 2, reason: "completed", pending: [] });
    },
    getClient: () => fakeClient(),
  };
  const out = await routeCodeTurn(baseArgs(), 0, deps);
  assertEquals(out.replyText, "ok");
  assertEquals(out.transport, "eve");
  assertEquals(seenEve.length, 1);
});

Deno.test("routeCodeTurn calls the eve transport for a non-claude-code account", async () => {
  const seenEve: unknown[] = [];
  const deps: TransportDeps = {
    runLegacy: () => {
      throw new Error("must not call legacy for an anthropic account");
    },
    runEve: (_client, runArgs) => {
      seenEve.push(runArgs);
      return Promise.resolve({
        codeSessionId: "sess-1",
        replyText: "done",
        nextCursor: 7,
        reason: "completed",
        pending: [],
      });
    },
    getClient: () => fakeClient(),
  };
  const out = await routeCodeTurn(baseArgs({ chatId: "sess-0" }), 3, deps);
  assertEquals(out.chatId, "sess-1");
  assertEquals(out.replyText, "done");
  assertEquals(out.nextCursor, 7);
  assertEquals(out.reason, "completed");
  assertEquals(seenEve.length, 1);
  assertEquals((seenEve[0] as { codeSessionId: string }).codeSessionId, "sess-0");
  assertEquals((seenEve[0] as { startCursor: number }).startCursor, 3);
});

// The transport no longer depends on the account's provider, so a turn must not
// read devx settings to pick one — reading them first is what deadlocked a
// fresh deployment (the read threw on the `null` body of a missing row, and the
// only code that CREATES that row ran after it).
Deno.test("routeCodeTurn reads no settings before the turn — nothing to fail, nothing to fall back from", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    throw new Error("must not read devx settings to choose a transport");
  }) as typeof fetch;
  try {
    const out = await routeCodeTurn(baseArgs(), 0, {
      ensureProvider: () => Promise.resolve(),
      runLegacy: () => {
        throw new Error("must not call legacy");
      },
      runEve: () =>
        Promise.resolve({ codeSessionId: "sess-1", replyText: "ok", nextCursor: 1, reason: "completed", pending: [] }),
      getClient: () => fakeClient(),
    });
    assertEquals(out.transport, "eve");
  } finally {
    globalThis.fetch = realFetch;
  }
});

Deno.test("providerFromSettings tolerates the null body a missing devx.settings row returns", () => {
  assertEquals(providerFromSettings(null), undefined);
  assertEquals(providerFromSettings({}), undefined);
  assertEquals(providerFromSettings({ provider: 7 }), undefined);
  assertEquals(providerFromSettings({ provider: "claude-code" }), "claude-code");
});

Deno.test("routeCodeTurn refuses attachments with no appId on the eve transport instead of silently dropping them", async () => {
  const deps: TransportDeps = {
    runEve: () => {
      throw new Error("must not reach the coder — attachments would be silently dropped");
    },
    getClient: () => fakeClient(),
  };
  const args = baseArgs({ appId: null, attachments: [{ name: "a.png", url: "https://x/a.png" }] });
  await assertRejects(() => routeCodeTurn(args, 0, deps), Error, "attachments need an app");
});

Deno.test("routeCodeTurn allows attachments through on eve when an appId is present", async () => {
  const seenEve: unknown[] = [];
  const deps: TransportDeps = {
    runEve: (_client, runArgs) => {
      seenEve.push(runArgs);
      return Promise.resolve({ codeSessionId: "sess-1", replyText: "ok", nextCursor: 1, reason: "completed", pending: [] });
    },
    getClient: () => fakeClient(),
  };
  const args = baseArgs({ appId: "app-1", attachments: [{ name: "a.png", url: "https://x/a.png" }] });
  await routeCodeTurn(args, 0, deps);
  assertEquals(seenEve.length, 1);
});

Deno.test("routeCodeTurn throws when eve is chosen but Trex.req is unavailable", async () => {
  const deps: TransportDeps = {
    runEve: () => {
      throw new Error("must not call eve with no client");
    },
    getClient: () => null,
  };
  await assertRejects(() => routeCodeTurn(baseArgs(), 0, deps), Error, "Trex.req unavailable");
});

// CLAW_CODER_PROVIDER used to be asserted only inside the legacy runCodeTurn;
// with everything on eve, an unasserted pin would be silently ignored and a
// live verification would run against settings nobody wrote.
Deno.test("routeCodeTurn asserts the pinned coder provider BEFORE the eve turn", async () => {
  const order: string[] = [];
  const deps: TransportDeps = {
    ensureProvider: (userId) => {
      order.push(`ensure:${userId}`);
      return Promise.resolve();
    },
    runEve: () => {
      order.push("eve");
      return Promise.resolve({ codeSessionId: "sess-1", replyText: "ok", nextCursor: 1, reason: "completed", pending: [] });
    },
    getClient: () => fakeClient(),
  };
  await routeCodeTurn(baseArgs(), 0, deps);
  assertEquals(order, ["ensure:u1", "eve"]);
});

// Routing claude-code to eve must not bypass the create-body flag: without it
// the hard escalate tier reads the session as unapprovable and the ship step's
// `git push` is DENIED outright rather than relayed to the channel.
Deno.test("a claude-code session opened through the eve transport declares approverReachable", async () => {
  const reqs: { url: string; init: { method: string; body?: string } }[] = [];
  const client: TokioClient = {
    req(url, init) {
      reqs.push({ url, init });
      if (url.includes("/pending-approval")) return Promise.resolve(Response.json({ pending: null }));
      if (init.method === "POST") return Promise.resolve(Response.json({ sessionId: "code-1" }));
      const events = [
        { type: "message.completed", data: { message: "shipped" } },
        { type: "turn.completed", data: {} },
      ].map((e) => JSON.stringify(e)).join("\n") + "\n";
      return Promise.resolve(new Response(events, { headers: { "content-type": "application/x-ndjson" } }));
    },
    // Production streams over a loopback fetch (see openEventStream); this seam
    // keeps the stream on the fake so the test needs no live mount or token.
    stream(url, init) {
      return client.req(url, { ...init });
    },
  };
  // No runEve stub: this drives code-session.ts's real runCodeTurn.
  const out = await routeCodeTurn(baseArgs(), 0, {
    runLegacy: () => {
      throw new Error("must not call legacy for a claude-code account");
    },
    getClient: () => client,
  });
  assertEquals(out.transport, "eve");
  assertEquals(out.replyText, "shipped");
  const create = reqs.find((r) => r.init.method === "POST");
  assert(create, "expected a session create POST");
  assertEquals(JSON.parse(create.init.body ?? "{}").approverReachable, true);
});

// --- devx-UI mirroring: eve turns only, never legacy ------------------------
// (regression: PR #176's live devx-UI visibility was built on the legacy
// transport's server-side /chats,/messages writes; the eve transport never
// touches those tables on its own — see chat-mirror.ts.)

// Like fakeSql above, but MERGES writes into a session's row instead of
// overwriting it wholesale — askCore issues two distinct writes per eve turn
// (the main orchestration upsert, and chat-mirror's dedicated devx_chat_id
// write), which must coexist the same way they do against the real table.
function fakeSqlMerging() {
  const store = new Map<string, any>();
  const fn = (sql: string, params: unknown[] = []) => {
    if (sql.trim().startsWith("SELECT")) {
      const r = store.get(String(params[0]));
      return Promise.resolve({ rows: r ? [r] : [] });
    }
    const existing = store.get(String(params[0])) ?? { session_id: params[0] };
    if (sql.includes("devx_chat_id = EXCLUDED.devx_chat_id")) {
      store.set(String(params[0]), { ...existing, devx_chat_id: params[1] });
    } else {
      store.set(String(params[0]), {
        ...existing,
        code_session_id: params[1],
        event_cursor: params[2],
        app_id: params[3] ?? null,
        code_turn_id: params[4] ?? null,
      });
    }
    return Promise.resolve({ rows: [] });
  };
  return { fn, store };
}

function stubEveTurnWithTransport(overrides: Partial<CodeTurnOutcome> = {}) {
  return (_args: CodeTurnArgs): Promise<CodeTurnOutcome> =>
    Promise.resolve({
      chatId: "sess-1",
      replyText: "done",
      nextCursor: 1,
      reason: "completed",
      pending: [],
      transport: "eve",
      ...overrides,
    });
}

Deno.test("askCore mirrors an eve turn into devx once and reuses the chat on the next turn", async () => {
  const sql = fakeSqlMerging();
  const ensureCalls: Array<string | null> = [];
  const postedRoles: string[] = [];
  const mirrorDeps: MirrorDeps = {
    mintToken: () => Promise.resolve("tok"),
    ensureChat: (_token, _appId, existingChatId) => {
      ensureCalls.push(existingChatId);
      return Promise.resolve("devx-chat-1");
    },
    fetch: ((_url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      postedRoles.push(body.role);
      return Promise.resolve(new Response("{}", { status: 200 }));
    }) as typeof fetch,
  };

  await askCore(sql.fn, { sessionId: "s1", userId: "u1" }, { message: "go" }, stubEveTurnWithTransport(), mirrorDeps);
  await askCore(sql.fn, { sessionId: "s1", userId: "u1" }, { message: "go again" }, stubEveTurnWithTransport(), mirrorDeps);

  assertEquals(ensureCalls, [null, "devx-chat-1"]); // created once, reused on turn 2
  assertEquals(postedRoles, ["user", "assistant", "user", "assistant"]);
  assertEquals(sql.store.get("s1").devx_chat_id, "devx-chat-1");
});

Deno.test("askCore does not mirror a legacy-transport turn", async () => {
  const sql = fakeSqlMerging();
  let mintCalled = false;
  const mirrorDeps: MirrorDeps = {
    mintToken: () => {
      mintCalled = true;
      return Promise.resolve("tok");
    },
  };
  const turn = stubTurn("ok", "chat-1"); // no `transport` field — legacy shape
  await askCore(sql.fn, { sessionId: "s1", userId: "u1" }, { message: "go" }, turn.fn, mirrorDeps);
  assertEquals(mintCalled, false);
});

Deno.test("askCore's turn result is intact even when eve mirroring fails outright (chat creation)", async () => {
  const sql = fakeSqlMerging();
  const mirrorDeps: MirrorDeps = { mintToken: () => Promise.reject(new Error("mint failed")) };
  const out = await askCore(
    sql.fn,
    { sessionId: "s1", userId: "u1" },
    { message: "go" },
    stubEveTurnWithTransport({ replyText: "done" }),
    mirrorDeps,
  );
  assertEquals(out.reply, "done");
});

Deno.test("askCore's turn result is intact even when eve mirroring's message POST fails", async () => {
  const sql = fakeSqlMerging();
  const mirrorDeps: MirrorDeps = {
    mintToken: () => Promise.resolve("tok"),
    ensureChat: () => Promise.resolve("devx-chat-1"),
    fetch: (() => Promise.resolve(new Response("fail", { status: 500 }))) as typeof fetch,
  };
  const out = await askCore(
    sql.fn,
    { sessionId: "s1", userId: "u1" },
    { message: "go" },
    stubEveTurnWithTransport({ replyText: "done" }),
    mirrorDeps,
  );
  assertEquals(out.reply, "done");
});

// --- Coder-voice contract: TEXT guard, not a behaviour guard -----------------
//
// This only asserts the PROMPT TEXT hasn't regressed — it cannot verify that
// claw actually behaves this way at runtime (that needs a live model turn).
// The real behavioural check is
// plugins/claw/agent/evals/evals/modes/coder-gets-summary-not-transcript.eval.ts,
// which drives claw against a seeded multi-participant discussion and asserts
// on the RECORDED askCodeAgent argument — but that eval suite needs a live
// stack and is not wired into any CI workflow (see evals/README.md), so
// nothing runs it automatically today. This test exists so an edit that walks
// the description back toward "relay the participants" (the exact instruction
// that produced the leak — see git history on this file) fails the ordinary
// `deno test` gate instead of silently reverting the contract.

function messageInputDescription(): string {
  const schema = askCodeAgentTool.inputSchema as { properties?: Record<string, { description?: unknown }> };
  const description = schema.properties?.message?.description;
  assert(typeof description === "string", "askCodeAgent's `message` input must have a string description");
  return description;
}

Deno.test("askCodeAgent's tool description does not regress toward relaying the channel", () => {
  const description = askCodeAgentTool.description;
  assert(!description.toLowerCase().includes("relay the participants"), "must not reintroduce the transcript-relaying instruction");
  assertStringIncludes(description, "YOUR OWN summary");
  assertStringIncludes(description, "channel, thread, participant, or Discord");
});

Deno.test("askCodeAgent's message input description does not regress toward relaying the channel", () => {
  const description = messageInputDescription();
  assert(!description.toLowerCase().includes("relay the participants"), "must not reintroduce the transcript-relaying instruction");
  assertStringIncludes(description, "YOUR OWN summary");
  assertStringIncludes(description, "channel, thread, participant, or Discord");
});

Deno.test("instructions.md still has the Talking to the coder section", async () => {
  const text = await Deno.readTextFile(new URL("../instructions.md", import.meta.url));
  assertStringIncludes(text, "## Talking to the coder");
});

// --- session-restart notice -------------------------------------------------
// The 404 self-heal (code-session.ts) fires on every thread open at the moment
// claw's coder moves to eve. Without a word in the channel it looks exactly
// like a coder that inexplicably forgot the conversation.

// Captures Discord POSTs made through the global fetch. The mirror has its own
// injected fetch, so anything caught here is a channel post.
function captureDiscordPosts() {
  const posts: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (typeof body.content === "string") posts.push(body.content);
    return Promise.resolve(new Response(JSON.stringify({ id: "m1" }), { status: 200 }));
  }) as typeof fetch;
  return { posts, restore: () => { globalThis.fetch = real; } };
}

const quietMirror: MirrorDeps = {
  mintToken: () => Promise.resolve("tok"),
  ensureChat: () => Promise.resolve("devx-chat-1"),
  fetch: (() => Promise.resolve(new Response("{}", { status: 200 }))) as typeof fetch,
};

Deno.test("askCore tells the channel when the coder session had to be restarted", async () => {
  const sql = fakeSqlMerging();
  const cap = captureDiscordPosts();
  Deno.env.set("DISCORD_BOT_TOKEN", "bot-token");
  try {
    await askCore(
      sql.fn,
      { sessionId: "s1", userId: "u1", channelId: "chan-1" },
      { message: "go" },
      stubEveTurnWithTransport({ restarted: true }),
      quietMirror,
    );
  } finally {
    cap.restore();
    Deno.env.delete("DISCORD_BOT_TOKEN");
  }
  assertEquals(cap.posts.length, 1);
  assertStringIncludes(cap.posts[0], "lost my working context");
  // The team never hears about "the coder" (instructions.md, Voice).
  assertEquals(/coder/i.test(cap.posts[0]), false);
});

Deno.test("an ordinary turn says nothing — the notice is not a generic warning", async () => {
  const sql = fakeSqlMerging();
  const cap = captureDiscordPosts();
  Deno.env.set("DISCORD_BOT_TOKEN", "bot-token");
  try {
    await askCore(
      sql.fn,
      { sessionId: "s1", userId: "u1", channelId: "chan-1" },
      { message: "go" },
      stubEveTurnWithTransport(), // no restart: a normal create/continue
      quietMirror,
    );
  } finally {
    cap.restore();
    Deno.env.delete("DISCORD_BOT_TOKEN");
  }
  assertEquals(cap.posts, []);
});

Deno.test("a restart with no channel to post to still returns the turn", async () => {
  const sql = fakeSqlMerging();
  const cap = captureDiscordPosts();
  try {
    const out = await askCore(
      sql.fn,
      { sessionId: "s1", userId: "u1" }, // no channelId
      { message: "go" },
      stubEveTurnWithTransport({ restarted: true, replyText: "done" }),
      quietMirror,
    );
    assertEquals(out.reply, "done");
  } finally {
    cap.restore();
  }
  assertEquals(cap.posts, []);
});

Deno.test("warnMissingTrailer logs once per coder session", async () => {
  const { warnMissingTrailer } = await import("./askCodeAgent.ts");
  const original = console.warn;
  const seen: string[] = [];
  console.warn = (msg: string) => { seen.push(msg); };
  try {
    warnMissingTrailer("code-a");
    warnMissingTrailer("code-a");
    warnMissingTrailer("code-b");
  } finally {
    console.warn = original;
  }
  assertEquals(seen.length, 2);
  assert(seen[0].includes("code-a") && seen[1].includes("code-b"));
});

Deno.test("askCore runs the coder in auto mode by default, with the team's messages", async () => {
  const sql = fakeSql();
  const turn = stubTurn();
  await askCore(sql.fn, { sessionId: "s1", userId: "u1" }, { message: "Build X" }, turn.fn);
  assertEquals(turn.seen[0].approvalMode, "auto");
  assert(Array.isArray(turn.seen[0].senderMessages));
});

Deno.test("askCore runs the coder in ask mode once the thread switched auto mode off", async () => {
  const sql = fakeSql();
  sql.store.set("s1", { session_id: "s1", code_session_id: null, event_cursor: 0, app_id: null, auto_mode: false });
  const turn = stubTurn();
  await askCore(sql.fn, { sessionId: "s1", userId: "u1" }, { message: "Build X" }, turn.fn);
  assertEquals(turn.seen[0].approvalMode, "ask");
});

Deno.test("askCore reports blocked actions and a count of approved ones, and stays quiet otherwise", async () => {
  const sql = fakeSql();
  const reviewed = (autoReviews: unknown[]) => (_args: CodeTurnArgs) =>
    Promise.resolve({ chatId: "chat-1", replyText: "done", autoReviews } as CodeTurnOutcome);
  const out = await askCore(sql.fn, { sessionId: "s1", userId: "u1" }, { message: "go" }, reviewed([
    { tool: "Bash", decision: "approve", rationale: null },
    { tool: "Bash", decision: "approve", rationale: null },
    { tool: "ExecuteSQL", decision: "deny", rationale: "drops a shared table" },
  ]));
  assertStringIncludes(out.reply, "approved 2 actions");
  assertStringIncludes(out.reply, "Blocked ExecuteSQL: drops a shared table");
  const quiet = await askCore(sql.fn, { sessionId: "s2", userId: "u1" }, { message: "go" }, reviewed([]));
  assertEquals(quiet.reply, "done");
});

Deno.test("askCore reports the reviews made before a turn parked, alongside the gate", async () => {
  const sql = fakeSql();
  const parked = (_args: CodeTurnArgs) =>
    Promise.resolve({
      chatId: "chat-1",
      replyText: "",
      reason: "input-requested",
      pending: [{ requestId: "r1", toolName: "Bash", input: { command: "npm publish" } }],
      autoReviews: [
        { tool: "Bash", decision: "approve", rationale: null, createdAt: "2099-12-01T10:00:01.000Z" },
        { tool: "Write", decision: "deny", rationale: "writes outside the repo", createdAt: "2099-12-01T10:00:02.000Z" },
      ],
    } as CodeTurnOutcome);
  const out = await askCore(sql.fn, { sessionId: "s1", userId: "u1" }, { message: "go" }, parked);
  assertStringIncludes(out.reply, "PAUSED");
  assertStringIncludes(out.reply, "approved 1 action");
  assertStringIncludes(out.reply, "Blocked Write: writes outside the repo");
  assertEquals(sql.store.get("s1").auto_review_since, "2099-12-01T10:00:02.000Z");
});

Deno.test("askCore lists reviews from the thread's cursor and reports each one once", async () => {
  const sql = fakeSql();
  const seen: CodeTurnArgs[] = [];
  const reviewedFrom = (autoReviews: unknown[]) => (args: CodeTurnArgs) => {
    seen.push(args);
    return Promise.resolve({ chatId: "chat-1", replyText: "done", autoReviews } as CodeTurnOutcome);
  };
  const before = Date.now();
  await askCore(sql.fn, { sessionId: "s1", userId: "u1" }, { message: "go" }, reviewedFrom([]));
  // No cursor yet: the turn's own start, which becomes the cursor.
  const first = Date.parse(seen[0].autoReviewSince!);
  assert(first >= before - 1 && first <= Date.now(), seen[0].autoReviewSince);
  assertEquals(sql.store.get("s1").auto_review_since, seen[0].autoReviewSince);

  sql.store.get("s1").auto_review_since = "2026-12-01T10:00:02.000Z";
  // The server's `since` filter is microsecond-exact while createdAt is
  // millisecond-rounded, so the newest review seen can come back once more.
  const out = await askCore(sql.fn, { sessionId: "s1", userId: "u1" }, { message: "go" }, reviewedFrom([
    { tool: "Write", decision: "deny", rationale: "old", createdAt: "2026-12-01T10:00:02.000Z" },
    { tool: "Bash", decision: "deny", rationale: "new", createdAt: "2026-12-01T10:00:03.000Z" },
  ]));
  assertEquals(seen[1].autoReviewSince, "2026-12-01T10:00:02.000Z");
  assertEquals(out.reply.includes("old"), false);
  assertStringIncludes(out.reply, "Blocked Bash: new");
  assertEquals(sql.store.get("s1").auto_review_since, "2026-12-01T10:00:03.000Z");
});

Deno.test("askCore sends no review cursor in ask mode", async () => {
  const sql = fakeSql();
  sql.store.set("s1", { session_id: "s1", code_session_id: null, event_cursor: 0, app_id: null, auto_mode: false });
  const turn = stubTurn();
  await askCore(sql.fn, { sessionId: "s1", userId: "u1" }, { message: "Build X" }, turn.fn);
  assertEquals(turn.seen[0].autoReviewSince, undefined);
});

// ---------------------------------------------------------------------------
// A failed coder turn must not leave the stored cursor behind: the next
// hand-off would replay the failed turn, its end included, and (without a
// turn id to filter by) take that end for its own reply.


function ndjsonResponse(...events: unknown[]): Response {
  return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n", {
    headers: { "content-type": "application/x-ndjson" },
  });
}

// A scripted coder: each continue answers `turnId`, each stream GET is checked
// against the cursor it should start from and answers the given events.
function scriptedCoder(script: Array<{ turnId?: string; expectStartIndex: number; events: unknown[] }>) {
  const urls: string[] = [];
  let step = 0;
  const client: TokioClient = {
    req(url) {
      urls.push(url);
      if (url.includes("/pending-approval")) {
        return Promise.resolve(new Response(JSON.stringify({ pending: null })));
      }
      const s = script[step];
      return Promise.resolve(new Response(
        JSON.stringify({ accepted: true, sessionId: "code-1", ...(s.turnId ? { turnId: s.turnId } : {}) }),
        { status: 202, headers: { "content-type": "application/json" } },
      ));
    },
    stream(url) {
      urls.push(url);
      const s = script[step++];
      assertStringIncludes(url, `stream?startIndex=${s.expectStartIndex}&`);
      return Promise.resolve(ndjsonResponse(...s.events));
    },
  };
  return { client, urls };
}

// askCore's real eve routing, minus the provider write and the devx mirror.
function eveVia(client: TokioClient, sql: ReturnType<typeof fakeSql>) {
  return async (args: CodeTurnArgs): Promise<CodeTurnOutcome> => {
    const cursor = Number(sql.store.get("s1")?.event_cursor ?? 0);
    const out = await routeCodeTurn(args, cursor, { ensureProvider: () => Promise.resolve(), getClient: () => client });
    return { ...out, transport: undefined };
  };
}

Deno.test("a failed turn stores the cursor it reached, so the next ask does not replay it", async () => {
  const sql = fakeSql();
  sql.store.set("s1", { session_id: "s1", code_session_id: "code-1", event_cursor: 4, app_id: null });
  const coder = scriptedCoder([
    {
      turnId: "turn-1",
      expectStartIndex: 4,
      events: [
        { type: "actions.requested", data: { turnId: "turn-1", actions: [] } },
        { type: "action.result", data: { turnId: "turn-1" } },
        { type: "message.completed", data: { turnId: "turn-1", message: "half done" } },
        { type: "turn.failed", data: { turnId: "turn-1", message: "model overloaded" } },
      ],
    },
    // An older server: no turn id, so only the cursor protects this read.
    {
      expectStartIndex: 8,
      events: [
        { type: "message.completed", data: { turnId: "turn-2", message: "second reply" } },
        { type: "turn.completed", data: { turnId: "turn-2" } },
      ],
    },
  ]);

  // The failure reads exactly as before.
  await assertRejects(
    () => askCore(sql.fn, { sessionId: "s1", userId: "u1" }, { message: "first" }, eveVia(coder.client, sql)),
    Error,
    "code turn failed: model overloaded",
  );
  assertEquals(Number(sql.store.get("s1").event_cursor), 8);
  assertEquals(sql.store.get("s1").code_turn_id, "turn-1");
  assertEquals(sql.store.get("s1").code_session_id, "code-1");

  const out = await askCore(sql.fn, { sessionId: "s1", userId: "u1" }, { message: "second" }, eveVia(coder.client, sql));
  assertEquals(out.reply, "second reply");
  assertEquals(Number(sql.store.get("s1").event_cursor), 10);
  assertEquals(sql.store.get("s1").code_turn_id, null);
  assertEquals(coder.urls.filter((u) => u.includes("/stream")).length, 2);
  assert(coder.urls.every((u) => !u.includes("/stream") || u.startsWith(`${CODE_BASE}/eve/v1/session/code-1/stream`)));
});

Deno.test("askCore stores the coder turn id it followed with the cursor", async () => {
  const sql = fakeSql();
  await askCore(sql.fn, { sessionId: "s1", userId: "u1" }, { message: "go" }, stubEveTurn({
    replyText: "done",
    nextCursor: 3,
    reason: "input-requested",
    pending: [],
    turnId: "turn-7",
  }).fn);
  assertEquals(sql.store.get("s1").code_turn_id, "turn-7");
});

Deno.test("a failure that carries no stream position leaves the stored row alone", async () => {
  const sql = fakeSql();
  sql.store.set("s1", { session_id: "s1", code_session_id: "code-1", event_cursor: 4, app_id: null, code_turn_id: "turn-0" });
  const failing = () => Promise.reject(new Error("legacy transport down"));
  await assertRejects(() => askCore(sql.fn, { sessionId: "s1", userId: "u1" }, { message: "go" }, failing), Error, "legacy transport down");
  assertEquals(sql.store.get("s1"), { session_id: "s1", code_session_id: "code-1", event_cursor: 4, app_id: null, code_turn_id: "turn-0" });
  assertEquals(codeProgressOf(new Error("x")), undefined);
});

// --- attachment author ------------------------------------------------------
// Several people post screenshots/mockups into one task thread; the coder is
// told whose file is whose, so each relayed entry carries its poster.

Deno.test("askCore relays attachments verbatim, including who posted each one", async () => {
  const sql = fakeSql();
  const turn = stubTurn();
  const attachments = [
    { name: "mock.png", url: "https://cdn.example/mock.png", contentType: "image/png", author: "alice" },
    { name: "bug.png", url: "https://cdn.example/bug.png", author: "bob" },
    { name: "old.png", url: "https://cdn.example/old.png" },
  ];
  await askCore(sql.fn, { sessionId: "s1", userId: "u1" }, { message: "build X", app: "app-7", attachments }, turn.fn);
  assertEquals(turn.seen[0].attachments, attachments);
});

Deno.test("askCodeAgent's attachments schema takes an optional author", () => {
  const schema = askCodeAgentTool.inputSchema as any;
  const items = schema.properties.attachments.items;
  assertEquals(items.properties.author.type, "string");
  assertEquals(items.required, ["name", "url"]);
  assertStringIncludes(schema.properties.attachments.description, "author");
});
