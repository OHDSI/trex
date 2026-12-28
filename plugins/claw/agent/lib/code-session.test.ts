// plugins/claw/agent/lib/code-session.test.ts
import { assert, assertEquals, assertRejects, assertStringIncludes } from "jsr:@std/assert";
import { FakeTime } from "jsr:@std/testing/time";
import { attachCodeStream, cancelCodeTurn, codeProgressOf, listAutoReviews, CODE_BASE, openEventStream, reattachCodeTurn, resolveCodeApproval, runCodeTurn, type TokioClient } from "./code-session.ts";

function ndjson(...events: unknown[]): Response {
  const body = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
  return new Response(body, { headers: { "content-type": "application/x-ndjson" } });
}

// Builds a Response whose body is a real ReadableStream that enqueues each
// string in `chunks` as a separate chunk (separate reader.read() calls),
// so cross-chunk line buffering and early-stop behavior are actually exercised.
function ndjsonChunks(chunks: string[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(new TextEncoder().encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson" } });
}

// Builds a Response whose ReadableStream body stays open under an externally
// held controller, and records whether the reader was cancelled. ndjson()/
// ndjsonChunks() both close their body synchronously in `start()`, so neither
// can express a stream that goes quiet for a while — needed to drive the
// heartbeat/timeout with FakeTime instead of a real multi-minute wait.
function openStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const state = { cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel() {
      state.cancelled = true;
    },
  });
  const response = new Response(stream, { headers: { "content-type": "application/x-ndjson" } });
  return { response, get controller() { return controller; }, state };
}

// Records requests; returns queued responses in order. GET .../pending-approval
// is intercepted separately (and does NOT consume `responses`) since every
// consumeStream() call now issues one — see resultOrPendingGate in
// code-session.ts — and the vast majority of existing tests here have nothing
// to do with that query. Defaults to "nothing pending"; pass `pendingApproval`
// to simulate a gate the query itself discovers.
function fakeClient(
  responses: Response[],
  opts: { pendingApproval?: { requestId: string; tool: string }; autoReviews?: unknown[] } = {},
) {
  const reqs: { url: string; init: any }[] = [];
  const client: TokioClient = {
    req(url, init) {
      reqs.push({ url, init });
      if (url.includes("/auto-reviews")) {
        return Promise.resolve(
          new Response(JSON.stringify({ reviews: opts.autoReviews ?? [] }), {
            headers: { "content-type": "application/json" },
          }),
        );
      }
      if (url.includes("/pending-approval")) {
        return Promise.resolve(
          new Response(JSON.stringify({ pending: opts.pendingApproval ?? null }), {
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return Promise.resolve(responses.shift()!);
    },
    // The stream is a loopback fetch in production; drive it from the same
    // scripted responses here so these tests need no live mount.
    stream(url, init) {
      return client.req(url, { ...init });
    },
  };
  return { client, reqs };
}

Deno.test("runCodeTurn creates a session then streams the reply (no mode = full tools)", async () => {
  const create = new Response(JSON.stringify({ sessionId: "code-1", continuationToken: "code-1" }), {
    headers: { "content-type": "application/json" },
  });
  const stream = ndjson(
    { type: "turn.started", data: { turnId: "t1", sequence: 0 } },
    { type: "message.completed", data: { text: "PLAN: do the thing" } },
    { type: "session.waiting", data: { wait: "next-user-message" } },
  );
  const { client, reqs } = fakeClient([create, stream]);

  const res = await runCodeTurn(client, {
    codeSessionId: null, message: "build X", userId: "u1", startCursor: 0,
  });

  assertEquals(res.codeSessionId, "code-1");
  assertEquals(res.replyText, "PLAN: do the thing");
  assertEquals(res.restarted, undefined); // an ordinary create is not a restart
  // Only message.completed is replayable; turn.started/session.waiting are
  // live-only and must not move the cursor (see REPLAYABLE).
  assertEquals(res.nextCursor, 1);
  // create POST
  assertEquals(reqs[0].url, `${CODE_BASE}/eve/v1/session`);
  assertEquals(reqs[0].init.method, "POST");
  const body = JSON.parse(reqs[0].init.body);
  assertEquals(body.message, "build X");
  // No devx mode is sent — an unset mode means the Code agent gets its full
  // toolset (the only mode its superpowers skills/subagents are available in).
  // profile "channel" selects devx's channel coder profile (reply contract,
  // no preview tools, no blocking question tool).
  assertEquals(body.metadata, { profile: "channel" });
  assertEquals(reqs[0].init.headers["x-user-id"], "u1");
  // stream GET from startIndex 0
  assertEquals(reqs[1].url, `${CODE_BASE}/eve/v1/session/code-1/stream?startIndex=0&streamVersion=26`);
  assertEquals(reqs[1].init.method, "GET");
});

Deno.test("runCodeTurn sends metadata.appId on create AND continue when an app is chosen", async () => {
  const create = new Response(JSON.stringify({ sessionId: "code-1" }), {
    headers: { "content-type": "application/json" },
  });
  const stream1 = ndjson(
    { type: "message.completed", data: { text: "ok" } },
    { type: "session.waiting", data: {} },
  );
  const { client, reqs } = fakeClient([create, stream1]);
  await runCodeTurn(client, { codeSessionId: null, message: "build X", startCursor: 0, appId: "app-7" });
  assertEquals(JSON.parse(reqs[0].init.body).metadata, { profile: "channel", appId: "app-7" });

  const cont = new Response(JSON.stringify({ accepted: true }), { status: 202 });
  const stream2 = ndjson(
    { type: "message.completed", data: { text: "ok" } },
    { type: "session.waiting", data: {} },
  );
  const { client: client2, reqs: reqs2 } = fakeClient([cont, stream2]);
  await runCodeTurn(client2, { codeSessionId: "code-1", message: "continue", startCursor: 2, appId: "app-7" });
  assertEquals(JSON.parse(reqs2[0].init.body).metadata, { profile: "channel", appId: "app-7" });
});

Deno.test("runCodeTurn relays attachments as metadata.attachments, in devx's expected shape, on create AND continue", async () => {
  // `author` (who posted it in the thread) is optional and rides along as is.
  const attachments = [
    { name: "shot.png", url: "https://cdn.example/shot.png", contentType: "image/png", author: "alice" },
    { name: "old.png", url: "https://cdn.example/old.png" },
  ];

  const create = new Response(JSON.stringify({ sessionId: "code-1" }), {
    headers: { "content-type": "application/json" },
  });
  const stream1 = ndjson(
    { type: "message.completed", data: { text: "ok" } },
    { type: "session.waiting", data: {} },
  );
  const { client, reqs } = fakeClient([create, stream1]);
  await runCodeTurn(client, {
    codeSessionId: null, message: "build X", startCursor: 0, appId: "app-7", attachments,
  });
  // appId must still ride the turn alongside attachments, not be displaced by it.
  assertEquals(JSON.parse(reqs[0].init.body).metadata, { profile: "channel", appId: "app-7", attachments });

  const cont = new Response(JSON.stringify({ accepted: true }), { status: 202 });
  const stream2 = ndjson(
    { type: "message.completed", data: { text: "ok" } },
    { type: "session.waiting", data: {} },
  );
  const { client: client2, reqs: reqs2 } = fakeClient([cont, stream2]);
  await runCodeTurn(client2, {
    codeSessionId: "code-1", message: "continue", startCursor: 2, appId: "app-7", attachments,
  });
  assertEquals(JSON.parse(reqs2[0].init.body).metadata, { profile: "channel", appId: "app-7", attachments });
});

Deno.test("runCodeTurn sends no attachments key at all when there are none", async () => {
  const create = new Response(JSON.stringify({ sessionId: "code-1" }), {
    headers: { "content-type": "application/json" },
  });
  const stream = ndjson(
    { type: "message.completed", data: { text: "ok" } },
    { type: "session.waiting", data: {} },
  );
  const { client, reqs } = fakeClient([create, stream]);
  await runCodeTurn(client, { codeSessionId: null, message: "build X", startCursor: 0, appId: "app-7" });
  const metadata = JSON.parse(reqs[0].init.body).metadata;
  assertEquals("attachments" in metadata, false);
});

Deno.test("runCodeTurn continues an existing session with startCursor", async () => {
  const cont = new Response(JSON.stringify({ accepted: true }), {
    status: 202, headers: { "content-type": "application/json" },
  });
  const stream = ndjson(
    { type: "message.completed", data: { text: "done: 0 checks failing" } },
    { type: "session.waiting", data: { wait: "next-user-message" } },
  );
  const { client, reqs } = fakeClient([cont, stream]);

  const res = await runCodeTurn(client, {
    codeSessionId: "code-1", message: "implement it", startCursor: 5,
  });

  assertEquals(res.codeSessionId, "code-1");
  assertEquals(res.replyText, "done: 0 checks failing");
  assertEquals(res.nextCursor, 6); // 5 + the one replayable event (message.completed)
  assertEquals(reqs[0].url, `${CODE_BASE}/eve/v1/session/code-1`);
  assertEquals(reqs[1].url, `${CODE_BASE}/eve/v1/session/code-1/stream?startIndex=5&streamVersion=26`);
});

Deno.test("runCodeTurn throws on turn.failed", async () => {
  const create = new Response(JSON.stringify({ sessionId: "code-2" }), {
    headers: { "content-type": "application/json" },
  });
  const stream = ndjson({ type: "turn.failed", data: { turnId: "t1", message: "boom" } });
  const { client } = fakeClient([create, stream]);
  let threw = "";
  try {
    await runCodeTurn(client, { codeSessionId: null, message: "x", startCursor: 0 });
  } catch (e) { threw = (e as Error).message; }
  assertEquals(threw.includes("boom"), true);
});

Deno.test("runCodeTurn parses a JSON event line split across two stream chunks", async () => {
  const create = new Response(JSON.stringify({ sessionId: "code-3" }), {
    headers: { "content-type": "application/json" },
  });
  // The message.completed event's JSON is split mid-line across two chunks;
  // only the trailing chunk completes the line and adds the terminal event.
  const stream = ndjsonChunks([
    '{"type":"message.comp',
    'leted","data":{"text":"HELLO"}}\n{"type":"session.waiting","data":{}}\n',
  ]);
  const { client } = fakeClient([create, stream]);

  const res = await runCodeTurn(client, {
    codeSessionId: null, message: "build X", startCursor: 0,
  });

  assertEquals(res.codeSessionId, "code-3");
  assertEquals(res.replyText, "HELLO");
  assertEquals(res.nextCursor, 1);
});

Deno.test("runCodeTurn stops reading at the terminal event and ignores trailing events", async () => {
  const create = new Response(JSON.stringify({ sessionId: "code-4" }), {
    headers: { "content-type": "application/json" },
  });
  // session.waiting is the terminal event; a replayable action.result arrives
  // after it in the same stream (simulating a keep-alive tail that stays open).
  // If the reader kept draining instead of stopping at the terminal event,
  // nextCursor would count that second event too.
  const stream = ndjsonChunks([
    '{"type":"message.completed","data":{"text":"DONE"}}\n' +
      '{"type":"session.waiting","data":{}}\n' +
      '{"type":"action.result","data":{"turnId":"t2"}}\n',
  ]);
  const { client } = fakeClient([create, stream]);

  const res = await runCodeTurn(client, {
    codeSessionId: null, message: "build X", startCursor: 10,
  });

  assertEquals(res.codeSessionId, "code-4");
  assertEquals(res.replyText, "DONE");
  assertEquals(res.nextCursor, 11);
});

Deno.test("runCodeTurn throws on session.failed", async () => {
  const create = new Response(JSON.stringify({ sessionId: "code-5" }), {
    headers: { "content-type": "application/json" },
  });
  const stream = ndjson({ type: "session.failed", data: { message: "kaput" } });
  const { client } = fakeClient([create, stream]);
  let threw = "";
  try {
    await runCodeTurn(client, { codeSessionId: null, message: "x", startCursor: 0 });
  } catch (e) { threw = (e as Error).message; }
  assertEquals(threw.includes("kaput"), true);
});

// Timer wiring, mirroring code-stream.test.ts's heartbeat test: the beat is
// driven by a timer started when the stream opens, not by incoming events, so
// it must keep firing through a stretch with no events and stop the instant
// the turn returns.
Deno.test("runCodeTurn's heartbeat fires on its own timer while the stream is silent, and is cleared when the turn returns", async () => {
  const time = new FakeTime();
  try {
    const create = new Response(JSON.stringify({ sessionId: "code-6" }), {
      headers: { "content-type": "application/json" },
    });
    const { response: stream, controller } = openStream();
    const { client } = fakeClient([create, stream]);

    let beats = 0;
    const turn = runCodeTurn(client, {
      codeSessionId: null, message: "x", startCursor: 0, onHeartbeat: () => beats++,
    });

    // Two full heartbeat intervals pass with the stream open and no events
    // ever sent — an event-driven beat would never fire here.
    await time.tickAsync(300_000);
    await time.tickAsync(300_000);
    assertEquals(beats, 2);

    const enc = new TextEncoder();
    controller.enqueue(enc.encode(
      `${JSON.stringify({ type: "message.completed", data: { text: "done" } })}\n` +
        `${JSON.stringify({ type: "session.waiting", data: {} })}\n`,
    ));
    controller.close();
    const res = await turn;
    assertEquals(res.replyText, "done");

    // The finally block clears the interval once the turn returns; advancing
    // the clock further must not produce another beat.
    await time.tickAsync(300_000);
    assertEquals(beats, 2, "onHeartbeat must not fire after the turn has returned");
  } finally {
    time.restore();
  }
});

Deno.test("runCodeTurn rejects and cancels the reader when timeoutMs is exceeded", async () => {
  const time = new FakeTime();
  try {
    const create = new Response(JSON.stringify({ sessionId: "code-7" }), {
      headers: { "content-type": "application/json" },
    });
    const { response: stream, state } = openStream();
    const { client } = fakeClient([create, stream]);

    const turn = runCodeTurn(client, {
      codeSessionId: null, message: "x", startCursor: 0, timeoutMs: 10_000,
    });
    // Swallow the eventual rejection so it isn't reported as an unhandled
    // rejection while the clock is advanced below.
    turn.catch(() => {});

    await time.tickAsync(10_000);

    let threw = "";
    try {
      await turn;
    } catch (e) {
      threw = (e as Error).message;
    }
    // Let the pipeThrough machinery's internal pipe promises settle (they
    // resolve via microtasks driven off the same fake clock).
    await time.tickAsync(0);
    await time.tickAsync(0);
    assert(threw.toLowerCase().includes("timeout") || threw.toLowerCase().includes("timed out"), threw);
    assert(threw.includes("10000") || threw.includes("10 000") || threw.includes("10s"), threw);
    assertEquals(state.cancelled, true, "the stream must be actively cancelled, not merely abandoned");
  } finally {
    time.restore();
  }
});

// --- approval gates: input.requested, terminal reason, re-attach ------------

Deno.test("runCodeTurn surfaces an input.requested gate instead of waiting on it, in toolset.ts's emitted shape", async () => {
  const create = new Response(JSON.stringify({ sessionId: "code-8" }), {
    headers: { "content-type": "application/json" },
  });
  // Exactly what toolset.ts emits: { turnId, requests: [{ requestId, action:
  // { kind, callId, toolName, input } }] }.
  const stream = ndjson(
    { type: "turn.started", data: { turnId: "t1", sequence: 0 } },
    {
      type: "input.requested",
      data: {
        turnId: "t1",
        requests: [{
          requestId: "req-1",
          action: { kind: "tool-call", callId: "req-1", toolName: "runCommand", input: { cmd: "rm -rf build" } },
        }],
      },
    },
  );
  const { client } = fakeClient([create, stream]);

  const res = await runCodeTurn(client, { codeSessionId: null, message: "clean up", startCursor: 0 });

  assertEquals(res.reason, "input-requested");
  assertEquals(res.pending, [{ requestId: "req-1", toolName: "runCommand", input: { cmd: "rm -rf build" } }]);
  // Neither turn.started nor input.requested is persisted, so neither advances
  // the cursor — the re-attach must resume at the same index.
  assertEquals(res.nextCursor, 0);
});

Deno.test("runCodeTurn reports which terminal state it hit — completed vs waiting vs parked", async () => {
  const mk = (terminal: unknown) => {
    const create = new Response(JSON.stringify({ sessionId: "code-9" }), {
      headers: { "content-type": "application/json" },
    });
    return fakeClient([create, ndjson({ type: "message.completed", data: { text: "ok" } }, terminal)]);
  };

  const done = await runCodeTurn(mk({ type: "turn.completed", data: { turnId: "t1" } }).client, {
    codeSessionId: null,
    message: "x",
    startCursor: 0,
  });
  assertEquals(done.reason, "completed");
  assertEquals(done.pending, []);

  const waiting = await runCodeTurn(mk({ type: "session.waiting", data: { wait: "next-user-message" } }).client, {
    codeSessionId: null,
    message: "x",
    startCursor: 0,
  });
  assertEquals(waiting.reason, "waiting");

  const parkedEvent = {
    type: "input.requested",
    data: { turnId: "t1", requests: [{ requestId: "r", action: { toolName: "t" } }] },
  };
  const parked = await runCodeTurn(mk(parkedEvent).client, { codeSessionId: null, message: "x", startCursor: 0 });
  assertEquals(parked.reason, "input-requested");
  // A caller can always tell the parked case from the finished ones.
  assert(parked.reason !== done.reason && parked.reason !== waiting.reason);
});

Deno.test("a parked turn's cursor carries into the re-attach: monotonic, and only the remainder is counted", async () => {
  const create = new Response(JSON.stringify({ sessionId: "code-10" }), {
    headers: { "content-type": "application/json" },
  });
  const parkStream = ndjson(
    { type: "turn.started", data: { turnId: "t1", sequence: 0 } },
    { type: "message.completed", data: { text: "about to run it" } },
    {
      type: "input.requested",
      data: { turnId: "t1", requests: [{ requestId: "req-1", action: { toolName: "runCommand", input: {} } }] },
    },
  );
  const { client, reqs } = fakeClient([create, parkStream]);
  const parked = await runCodeTurn(client, { codeSessionId: null, message: "go", startCursor: 0 });
  assertEquals(parked.reason, "input-requested");
  // One replayable event before the gate (message.completed).
  assertEquals(parked.nextCursor, 1);

  // The remainder of the SAME turn, from the cursor the park reported.
  const restStream = ndjson(
    { type: "action.result", data: { turnId: "t1" } },
    { type: "message.completed", data: { text: "done" } },
    { type: "turn.completed", data: { turnId: "t1" } },
  );
  const { client: c2, reqs: reqs2 } = fakeClient([restStream]);
  const rest = await reattachCodeTurn(c2, { codeSessionId: parked.codeSessionId, startCursor: parked.nextCursor });

  assertEquals(reqs2[0].url, `${CODE_BASE}/eve/v1/session/code-10/stream?startIndex=1&streamVersion=26`);
  assertEquals(reqs2[0].init.method, "GET");
  // No fresh message: a re-attach must never start a second turn. The second
  // request is consumeStream's own pending-approval query (resultOrPendingGate),
  // issued before the first read — not a message, and not counted by REPLAYABLE.
  assertEquals(reqs2.length, 2);
  assertEquals(reqs2[1].url, `${CODE_BASE}/eve/v1/session/code-10/pending-approval`);
  assertEquals(rest.reason, "completed");
  assertEquals(rest.replyText, "done");
  // Monotonic, and counting ONLY the three replayable events not already seen.
  assert(rest.nextCursor > parked.nextCursor, `${rest.nextCursor} must exceed ${parked.nextCursor}`);
  assertEquals(rest.nextCursor, parked.nextCursor + 3);
  // The first attach really did start at 0, so the re-attach skipped it rather
  // than replaying it.
  assertEquals(reqs[1].url.endsWith("startIndex=0&streamVersion=26"), true);
});

Deno.test("a re-attach that finds the turn still parked returns rather than spinning", async () => {
  const stream = ndjson({
    type: "input.requested",
    data: { turnId: "t1", requests: [{ requestId: "req-2", action: { toolName: "writeFile", input: { path: "a" } } }] },
  });
  const { client } = fakeClient([stream]);
  const res = await reattachCodeTurn(client, { codeSessionId: "code-11", startCursor: 4 });
  assertEquals(res.reason, "input-requested");
  assertEquals(res.pending.map((p) => p.requestId), ["req-2"]);
  assertEquals(res.nextCursor, 4); // input.requested is live-only: the cursor stands still
});

// The bug this pins: input.requested is live-only, so a re-attach that opens
// AFTER a gate was published sees nothing on the stream and used to block
// until timeoutMs (90 minutes — see DEFAULT_TIMEOUT_MS). openStream() never
// enqueues or closes, so if resultOrPendingGate's check did not run before the
// first read, this test would hang rather than resolve.
Deno.test("a re-attach to a turn parked on a gate it never saw live renders that gate instead of blocking on the stream", async () => {
  const { response: stream, state } = openStream();
  const gate = { requestId: "req-9", tool: "runCommand" };
  const { client, reqs } = fakeClient([stream], { pendingApproval: gate });

  const res = await reattachCodeTurn(client, { codeSessionId: "code-20", startCursor: 3 });

  assertEquals(res.reason, "input-requested");
  assertEquals(res.pending, [{ requestId: "req-9", toolName: "runCommand", input: undefined }]);
  // Nothing was ever read from the stream — the cursor stands still, and the
  // never-used reader is released rather than left open.
  assertEquals(res.nextCursor, 3);
  assertEquals(state.cancelled, true);
  assertEquals(reqs[1].url, `${CODE_BASE}/eve/v1/session/code-20/pending-approval`);
});

Deno.test("a gate found by the pending-approval query carries its arguments when the server reports them", async () => {
  const { response: stream } = openStream();
  const { client } = fakeClient([stream], { pendingApproval: { requestId: "req-9", tool: "Bash", input: { command: "ls" } } });
  const res = await reattachCodeTurn(client, { codeSessionId: "code-22", startCursor: 0 });
  assertEquals(res.pending, [{ requestId: "req-9", toolName: "Bash", input: { command: "ls" } }]);
});

// The dedup guarantee: a gate that is BOTH sitting live on the stream AND
// visible to the pending-approval query must still surface exactly once.
// resultOrPendingGate runs before the first read, so when it finds something
// it returns immediately — the live event for that same requestId is never
// even reached, by construction, not by filtering it out after the fact.
Deno.test("a gate visible on the stream AND via the pending-approval query still surfaces exactly once", async () => {
  const stream = ndjson({
    type: "input.requested",
    data: { turnId: "t1", requests: [{ requestId: "req-9", action: { toolName: "runCommand", input: {} } }] },
  });
  const gate = { requestId: "req-9", tool: "runCommand" };
  const { client } = fakeClient([stream], { pendingApproval: gate });

  const res = await reattachCodeTurn(client, { codeSessionId: "code-21", startCursor: 0 });

  assertEquals(res.reason, "input-requested");
  assertEquals(res.pending.length, 1);
  assertEquals(res.pending[0].requestId, "req-9");
});

// A message steered into the coder's running turn is a stored step on the
// server (a `user-message` row), so it occupies a stream position like any
// other replayable event — not counting it would leave the cursor one behind.
Deno.test("a steered message counts toward the cursor", async () => {
  const cont = new Response(JSON.stringify({ accepted: true }), {
    status: 202, headers: { "content-type": "application/json" },
  });
  const stream = ndjson(
    { type: "message.steered", data: { turnId: "t", text: "use staging" } },
    { type: "message.completed", data: { message: "done" } },
    { type: "session.waiting", data: { wait: "next-user-message" } },
  );
  const { client } = fakeClient([cont, stream]);
  const res = await runCodeTurn(client, { codeSessionId: "code-1", message: "go", startCursor: 5 });
  assertEquals(res.nextCursor, 7);
});

// A turn the team cancelled ends the read like any failure (the coder stops).
Deno.test("a cancelled coder turn ends the read as a failure", async () => {
  const cont = new Response(JSON.stringify({ accepted: true }), {
    status: 202, headers: { "content-type": "application/json" },
  });
  const stream = ndjson({ type: "turn.failed", data: { turnId: "t", message: "turn cancelled by user", cancelled: true } });
  const { client } = fakeClient([cont, stream]);
  await assertRejects(
    () => runCodeTurn(client, { codeSessionId: "code-1", message: "go", startCursor: 0 }),
    Error,
    "turn cancelled by user",
  );
});

Deno.test("cancelCodeTurn posts the cancel route with the usual headers and reports what it stopped", async () => {
  const { client, reqs } = fakeClient([new Response(JSON.stringify({ cancelled: true }), { status: 200 })]);
  assertEquals(await cancelCodeTurn(client, { codeSessionId: "code-12", userId: "u1" }), { cancelled: true });
  assertEquals(reqs[0].url, `${CODE_BASE}/eve/v1/session/code-12/cancel`);
  assertEquals(reqs[0].init.method, "POST");
  assertEquals(reqs[0].init.headers["x-user-id"], "u1");
  assertEquals(reqs[0].init.headers["content-type"], "application/json");
});

Deno.test("cancelCodeTurn reports an idle coder as not cancelled", async () => {
  const { client } = fakeClient([new Response(JSON.stringify({ cancelled: false }), { status: 200 })]);
  assertEquals(await cancelCodeTurn(client, { codeSessionId: "code-12" }), { cancelled: false });
});

Deno.test("cancelCodeTurn reports a refusal instead of throwing", async () => {
  const { client } = fakeClient([
    new Response(JSON.stringify({ error: "a turn can only be cancelled by the session owner" }), { status: 403 }),
  ]);
  const out = await cancelCodeTurn(client, { codeSessionId: "code-12", userId: "u2" });
  assertEquals(out.cancelled, false);
  assertStringIncludes(out.error ?? "", "403");
  assertStringIncludes(out.error ?? "", "session owner");
});

Deno.test("resolveCodeApproval posts the decision to the approval route and reports success", async () => {
  const { client, reqs } = fakeClient([new Response(JSON.stringify({ resolved: true }), { status: 200 })]);
  const out = await resolveCodeApproval(client, {
    codeSessionId: "code-12",
    requestId: "req-1",
    decision: "approve",
    userId: "u1",
  });
  assertEquals(out, { resolved: true });
  assertEquals(reqs[0].url, `${CODE_BASE}/eve/v1/session/code-12/approval`);
  assertEquals(reqs[0].init.method, "POST");
  assertEquals(JSON.parse(reqs[0].init.body), { requestId: "req-1", decision: "approve" });
  assertEquals(reqs[0].init.headers["x-user-id"], "u1");
});

Deno.test("resolveCodeApproval reports a refused/expired request instead of throwing", async () => {
  const { client } = fakeClient([
    new Response(JSON.stringify({ error: "unknown or already-decided request" }), {
      status: 404,
      headers: { "content-type": "application/json" },
    }),
  ]);
  const out = await resolveCodeApproval(client, { codeSessionId: "code-13", requestId: "req-9", decision: "deny" });
  assertEquals(out.resolved, false);
  assert(out.error?.includes("404"), out.error);
  assert(out.error?.includes("already-decided"), out.error);
});

// The bug this pins: message.appended is emitted PER TOKEN DELTA
// (runner.ts:395) and has no stepToEvent mapping, so counting it made the
// cursor run hundreds ahead of the server's index and slice(startIndex)
// returned nothing on every re-attach — replay was not "skipping what was seen",
// it was off entirely.
Deno.test("nextCursor counts only replayable events — a turn of token deltas advances it by two, not by hundreds", async () => {
  const create = new Response(JSON.stringify({ sessionId: "code-14" }), {
    headers: { "content-type": "application/json" },
  });
  const deltas = Array.from({ length: 200 }, (_, i) => ({
    type: "message.appended",
    data: { turnId: "t1", messageDelta: "x", messageSoFar: "x".repeat(i + 1) },
  }));
  const stream = ndjson(
    { type: "turn.started", data: { turnId: "t1", sequence: 0 } },
    ...deltas,
    { type: "message.completed", data: { text: "done" } },
    { type: "turn.completed", data: { turnId: "t1" } },
  );
  const { client } = fakeClient([create, stream]);

  const res = await runCodeTurn(client, { codeSessionId: null, message: "x", startCursor: 0 });

  // text -> message.completed and finish -> turn.completed are the only two
  // persisted steps this turn produced.
  assertEquals(res.nextCursor, 2);
  assertEquals(res.replyText, "done");
});

Deno.test("every replayable kind advances the cursor, and no live-only kind does", async () => {
  const replayable = ndjson(
    { type: "actions.requested", data: { turnId: "t1", actions: [] } },
    { type: "action.result", data: { turnId: "t1" } },
    { type: "tool.event", data: { name: "n", payload: {} } },
    { type: "message.completed", data: { text: "done" } },
    { type: "turn.completed", data: { turnId: "t1" } },
  );
  const counted = await reattachCodeTurn(fakeClient([replayable]).client, { codeSessionId: "c", startCursor: 0 });
  assertEquals(counted.nextCursor, 5);

  const liveOnly = ndjson(
    { type: "turn.started", data: { turnId: "t1", sequence: 0 } },
    { type: "message.appended", data: { turnId: "t1", messageDelta: "a" } },
    { type: "message.queued", data: {} },
    { type: "session.waiting", data: {} },
  );
  const ignored = await reattachCodeTurn(fakeClient([liveOnly]).client, { codeSessionId: "c", startCursor: 9 });
  assertEquals(ignored.nextCursor, 9);
});

// attachCodeStream is split out precisely so a caller can subscribe before it
// causes the events it needs; the GET must have happened by the time it returns.
Deno.test("attachCodeStream issues the stream GET before collect() is ever called", async () => {
  const stream = ndjson(
    { type: "message.completed", data: { text: "done" } },
    { type: "turn.completed", data: { turnId: "t1" } },
  );
  const { client, reqs } = fakeClient([stream]);

  const attached = await attachCodeStream(client, { codeSessionId: "code-15", startCursor: 4 });
  // Subscribed already — nothing has been read yet.
  assertEquals(reqs.length, 1);
  assertEquals(reqs[0].url, `${CODE_BASE}/eve/v1/session/code-15/stream?startIndex=4&streamVersion=26`);
  assertEquals(reqs[0].init.method, "GET");

  const res = await attached.collect();
  assertEquals(res.replyText, "done");
  assertEquals(res.nextCursor, 6);
});

// Claw WATCHES the coder session and relays its gates to the channel
// (postApprovalGates posts them, resolveCoderApproval carries the answer
// back), but the session is neither channel-bound nor unattended. Without this
// flag eve's hard escalate tier reads it as unapprovable and the ship step's
// `git push` is denied outright instead of being asked — see
// core/server/agents/service/approval-policy.ts.
Deno.test("runCodeTurn declares a reachable approver on create, and only on create", async () => {
  const create = new Response(JSON.stringify({ sessionId: "code-1" }), {
    headers: { "content-type": "application/json" },
  });
  const stream1 = ndjson(
    { type: "message.completed", data: { text: "ok" } },
    { type: "session.waiting", data: {} },
  );
  const { client, reqs } = fakeClient([create, stream1]);
  await runCodeTurn(client, { codeSessionId: null, message: "ship it", startCursor: 0 });
  assertEquals(JSON.parse(reqs[0].init.body).approverReachable, true);

  // The continue POST must not carry it: handler.ts reads it once, at
  // createSession, and a per-turn flag that looks like it widens a gate
  // invites someone to start honouring it.
  const cont = new Response(JSON.stringify({ accepted: true }), { status: 202 });
  const stream2 = ndjson(
    { type: "message.completed", data: { text: "ok" } },
    { type: "session.waiting", data: {} },
  );
  const { client: client2, reqs: reqs2 } = fakeClient([cont, stream2]);
  await runCodeTurn(client2, { codeSessionId: "code-1", message: "again", startCursor: 2 });
  assertEquals(JSON.parse(reqs2[0].init.body).approverReachable, undefined);
});

// A stored id the server no longer knows — a devx chat id written before claw
// moved to eve, a pruned session, a restored database. The thread must not
// strand on it.
Deno.test("a continue that 404s opens a fresh session once, from cursor 0", async () => {
  const gone = new Response(JSON.stringify({ error: "session not found" }), { status: 404 });
  const create = new Response(JSON.stringify({ sessionId: "code-new" }), {
    headers: { "content-type": "application/json" },
  });
  const stream = ndjson(
    { type: "message.completed", data: { text: "picked it up" } },
    { type: "turn.completed", data: {} },
  );
  const { client, reqs } = fakeClient([gone, create, stream]);

  const res = await runCodeTurn(client, {
    codeSessionId: "devx-chat-id", message: "carry on", userId: "u1", startCursor: 5,
  });

  assertEquals(res.codeSessionId, "code-new");
  assertEquals(res.replyText, "picked it up");
  // Flagged so askCore can tell the channel the coder lost this thread.
  assertEquals(res.restarted, true);
  // The fresh session has no history: the cursor restarts with it, and the
  // stream must be attached at 0, not at the dead session's 5.
  assertEquals(res.nextCursor, 2);
  assert(reqs[1].url.endsWith("/eve/v1/session"), "expected a session create after the 404");
  assertEquals(JSON.parse(reqs[1].init.body).approverReachable, true);
  assert(reqs[2].url.includes("startIndex=0"), `streamed from the wrong index: ${reqs[2].url}`);
});

Deno.test("a second failure after the 404 re-create is a real error, not another retry", async () => {
  const gone = new Response(JSON.stringify({ error: "session not found" }), { status: 404 });
  const createFailed = new Response("nope", { status: 500 });
  const { client } = fakeClient([gone, createFailed]);
  await assertRejects(
    () => runCodeTurn(client, { codeSessionId: "stale", message: "go", startCursor: 1 }),
    Error,
    "code create failed: 500",
  );
});

Deno.test("a non-404 continue failure still fails the turn — only a gone session self-heals", async () => {
  const boom = new Response("upstream exploded", { status: 500 });
  const { client } = fakeClient([boom]);
  await assertRejects(
    () => runCodeTurn(client, { codeSessionId: "code-1", message: "go", startCursor: 1 }),
    Error,
    "code continue failed: 500",
  );
});

// ---------------------------------------------------------------------------
// The coder's HTTP failures must carry the SERVER's explanation, not just a
// status code. The plugin route already sends one — function.ts's catch-all
// answers `{"msg": "<the error>"}` with its 500 — and these three throws used
// to drop it, so a real outage read as a bare "500" in the channel.
//
// That cost eleven days: every coding hand-off failed with "coding-session
// creation returns server error 500" while the actual cause (an agent whose
// module graph could not resolve) sat in the server log, invisible to anyone
// reading the thread. The body said exactly which module was missing.
// ---------------------------------------------------------------------------

Deno.test("a failed session create reports the server's message, not just the status", async () => {
  const boom = new Response(
    JSON.stringify({ msg: 'Module not found: file:///core/server/agents/service/context/hook-output.ts' }),
    { status: 500 },
  );
  const { client } = fakeClient([boom]);
  const err = await assertRejects(() => runCodeTurn(client, { message: "go", startCursor: 0 }), Error);
  assertStringIncludes(err.message, "code create failed: 500");
  assertStringIncludes(err.message, "hook-output.ts");
});

Deno.test("a failed continue reports the server's message", async () => {
  const boom = new Response(JSON.stringify({ msg: "worker boot error: failed to bootstrap runtime" }), { status: 500 });
  const { client } = fakeClient([boom]);
  const err = await assertRejects(
    () => runCodeTurn(client, { codeSessionId: "code-1", message: "go", startCursor: 1 }),
    Error,
  );
  assertStringIncludes(err.message, "code continue failed: 500");
  assertStringIncludes(err.message, "failed to bootstrap runtime");
});

Deno.test("a failed stream attach reports the server's message", async () => {
  const ok = new Response(JSON.stringify({ sessionId: "code-1" }), { status: 201 });
  const boom = new Response(JSON.stringify({ msg: "stream gone" }), { status: 503 });
  const { client } = fakeClient([ok, boom]);
  const err = await assertRejects(() => runCodeTurn(client, { message: "go", startCursor: 0 }), Error);
  assertStringIncludes(err.message, "code stream failed: 503");
  assertStringIncludes(err.message, "stream gone");
});

// A body that cannot be read must never replace the status with a read error:
// the status is the fact we are certain of, and losing it would make a
// diagnosable failure undiagnosable — the very thing this change fixes.
Deno.test("an unreadable error body still yields the status", async () => {
  const unreadable = new Response(null, { status: 502 });
  Object.defineProperty(unreadable, "text", {
    value: () => Promise.reject(new Error("connection reset while reading body")),
  });
  const { client } = fakeClient([unreadable]);
  const err = await assertRejects(() => runCodeTurn(client, { message: "go", startCursor: 0 }), Error);
  assertStringIncludes(err.message, "code create failed: 502");
  // The read failure is swallowed, not surfaced as if it were the server's reply.
  assert(!err.message.includes("connection reset"), `leaked the body-read error: ${err.message}`);
});

// The body rides into a chat channel, so it is capped. An agent stack trace can
// run to thousands of characters and would otherwise bury the reply.
Deno.test("an oversized error body is truncated", async () => {
  const huge = new Response(JSON.stringify({ msg: "E".repeat(5000) }), { status: 500 });
  const { client } = fakeClient([huge]);
  const err = await assertRejects(() => runCodeTurn(client, { message: "go", startCursor: 0 }), Error);
  assertStringIncludes(err.message, "code create failed: 500");
  assert(err.message.length < 1200, `error message not capped: ${err.message.length} chars`);
});

// ---------------------------------------------------------------------------
// The event stream must NOT ride Trex.req. The channel buffers a whole
// response under an op_req timeout a coding turn outlives, so attaching
// through it returned a bodyless 500: the hand-off reported "code stream
// failed: 500" while the coder's turn kept running, orphaned. code-stream.ts
// documented this for the legacy path; the eve path has to honour it too.
// ---------------------------------------------------------------------------

Deno.test("openEventStream goes to the loopback mount, not the Trex.req placeholder host", async () => {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const fakeFetch = ((url: string | URL | Request, init?: RequestInit) => {
    seen.push({
      url: String(url),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
    });
    return Promise.resolve(new Response("", { status: 200 }));
  }) as unknown as typeof fetch;

  await openEventStream(
    { codeSessionId: "code-1", startCursor: 7, userId: "u1" },
    fakeFetch,
    () => Promise.resolve("minted-token"),
  );

  assertEquals(seen.length, 1);
  // A real loopback host, never CODE_BASE's inert "localhost" placeholder.
  assertStringIncludes(seen[0].url, "/plugins/trex/devx-agent/eve/v1/session/code-1/stream");
  assertStringIncludes(seen[0].url, "startIndex=7");
  assert(
    !seen[0].url.startsWith("http://localhost/"),
    `must not reuse the Trex.req placeholder base: ${seen[0].url}`,
  );
  // The agent mount enforces verify_jwt, so the minted token has to ride along
  // — and x-user-id stays, which is the identity the channel asserted before.
  assertEquals(seen[0].headers["authorization"], "Bearer minted-token");
  assertEquals(seen[0].headers["x-user-id"], "u1");
});

Deno.test("openEventStream mints nothing when there is no user id", async () => {
  let minted = 0;
  const fakeFetch = (() => Promise.resolve(new Response("", { status: 401 }))) as unknown as typeof fetch;
  const res = await openEventStream(
    { codeSessionId: "code-1", startCursor: 0 },
    fakeFetch,
    () => { minted++; return Promise.resolve("t"); },
  );
  assertEquals(minted, 0, "no user id means there is nothing to mint for");
  // The mount's rejection is reported by the caller rather than masked here.
  assertEquals(res.status, 401);
});

Deno.test("runCodeTurn sends the approval mode on create and on continue, and team messages as metadata", async () => {
  const created = new Response(JSON.stringify({ sessionId: "code-1" }), { headers: { "content-type": "application/json" } });
  const stream = ndjson({ type: "message.completed", data: { text: "ok" } }, { type: "session.waiting", data: {} });
  const senderMessages = [{ author: "alice", content: "go with B" }];
  const { client, reqs } = fakeClient([created, stream]);
  await runCodeTurn(client, { codeSessionId: null, message: "build", startCursor: 0, approvalMode: "auto", senderMessages });
  const createBody = JSON.parse(reqs[0].init.body);
  assertEquals(createBody.approvalMode, "auto");
  assertEquals(createBody.metadata.senderMessages, senderMessages);

  const accepted = new Response(JSON.stringify({ accepted: true }), { status: 202, headers: { "content-type": "application/json" } });
  const stream2 = ndjson({ type: "message.completed", data: { text: "ok" } }, { type: "session.waiting", data: {} });
  const { client: c2, reqs: reqs2 } = fakeClient([accepted, stream2]);
  await runCodeTurn(c2, { codeSessionId: "code-1", message: "next", startCursor: 1, approvalMode: "ask" });
  assertEquals(JSON.parse(reqs2[0].init.body).approvalMode, "ask");
});

Deno.test("runCodeTurn in auto mode reports what the reviewer decided during the turn", async () => {
  const created = new Response(JSON.stringify({ sessionId: "code-1" }), { headers: { "content-type": "application/json" } });
  const stream = ndjson({ type: "message.completed", data: { text: "ok" } }, { type: "session.waiting", data: {} });
  const reviews = [
    { tool: "Bash", decision: "approve", rationale: null },
    { tool: "Bash", decision: "deny", rationale: "would delete the shared database" },
  ];
  const { client, reqs } = fakeClient([created, stream], { autoReviews: reviews });
  const res = await runCodeTurn(client, { codeSessionId: null, message: "build", startCursor: 0, approvalMode: "auto" });
  assertEquals(res.autoReviews, reviews);
  const get = reqs.find((r) => r.url.includes("/auto-reviews"));
  assert(get && /\/eve\/v1\/session\/code-1\/auto-reviews\?since=\d{4}-/.test(get.url), get?.url);
});

Deno.test("runCodeTurn lists reviews from the caller's cursor when it has one", async () => {
  const created = new Response(JSON.stringify({ sessionId: "code-1" }), { headers: { "content-type": "application/json" } });
  const stream = ndjson({ type: "message.completed", data: { text: "ok" } }, { type: "session.waiting", data: {} });
  const { client, reqs } = fakeClient([created, stream], { autoReviews: [] });
  await runCodeTurn(client, {
    codeSessionId: null,
    message: "build",
    startCursor: 0,
    approvalMode: "auto",
    autoReviewSince: "2026-12-01T10:00:00.123Z",
  });
  const get = reqs.find((r) => r.url.includes("/auto-reviews"));
  assert(get?.url.endsWith(`since=${encodeURIComponent("2026-12-01T10:00:00.123Z")}`), get?.url);
});

Deno.test("listAutoReviews is best effort", async () => {
  const failing: TokioClient = { req: () => Promise.reject(new Error("down")) };
  assertEquals(await listAutoReviews(failing, "code-1", "2026-12-01T10:00:00.000Z"), undefined);
});

Deno.test("runCodeTurn in ask mode does not ask for reviews", async () => {
  const created = new Response(JSON.stringify({ sessionId: "code-1" }), { headers: { "content-type": "application/json" } });
  const stream = ndjson({ type: "message.completed", data: { text: "ok" } }, { type: "session.waiting", data: {} });
  const { client, reqs } = fakeClient([created, stream]);
  const res = await runCodeTurn(client, { codeSessionId: null, message: "build", startCursor: 0 });
  assertEquals(res.autoReviews, undefined);
  assert(!reqs.some((r) => r.url.includes("/auto-reviews")));
});

// ---------------------------------------------------------------------------
// Stale replay. The stream is attached from the stored cursor; when that cursor
// lags the server's event index, the replay opens with the PREVIOUS turn's
// message.completed + turn.completed. The session routes now say which turn
// the message started (handler.ts's TurnStart) and every event carries
// data.turnId, so only that turn's end may end the read.

function accepted(body: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ accepted: true, sessionId: "code-1", ...body }), {
    status: 202, headers: { "content-type": "application/json" },
  });
}

// What a lagging cursor gets: the previous turn's end, replayed, then the new
// turn's own events.
function staleThenNew(newTurnId: string) {
  return ndjson(
    { type: "message.completed", data: { turnId: "turn-prev", message: "previous reply", finishReason: "stop" } },
    { type: "turn.completed", data: { turnId: "turn-prev", finishReason: "stop" } },
    { type: "turn.started", data: { turnId: newTurnId, sequence: 7 } },
    { type: "actions.requested", data: { turnId: newTurnId, actions: [{ kind: "tool-call", callId: "c1", toolName: "Bash", input: {} }] } },
    { type: "action.result", data: { turnId: newTurnId, callId: "c1" } },
    { type: "message.completed", data: { turnId: newTurnId, message: "new reply", finishReason: "stop" } },
    { type: "turn.completed", data: { turnId: newTurnId, finishReason: "stop" } },
    { type: "session.waiting", data: { wait: "next-user-message" } },
  );
}

Deno.test("a stale replay of the previous turn's end is skipped: the new turn's reply is returned", async () => {
  const { client, reqs } = fakeClient([accepted({ turnId: "turn-new" }), staleThenNew("turn-new")]);

  const res = await runCodeTurn(client, { codeSessionId: "code-1", message: "next step", startCursor: 10 });

  assertEquals(res.replyText, "new reply");
  assertEquals(res.reason, "completed");
  // Skipped events still count: the cursor follows the server's index, which
  // counts the previous turn's rows too. 2 stale + 4 of the new turn.
  assertEquals(res.nextCursor, 16);
  // The turn id also rides the attach, for the server's cross-worker fallback.
  assertEquals(reqs[1].url, `${CODE_BASE}/eve/v1/session/code-1/stream?startIndex=10&streamVersion=26&turnId=turn-new`);
});

Deno.test("without a turn id from the server, the first terminal event still ends the read (older server)", async () => {
  const { client, reqs } = fakeClient([accepted({}), staleThenNew("turn-new")]);

  const res = await runCodeTurn(client, { codeSessionId: "code-1", message: "next step", startCursor: 10 });

  assertEquals(res.replyText, "previous reply");
  assertEquals(res.nextCursor, 12);
  assertEquals(reqs[1].url, `${CODE_BASE}/eve/v1/session/code-1/stream?startIndex=10&streamVersion=26`);
});

Deno.test("a continue whose body is not JSON keeps the old behaviour", async () => {
  const cont = new Response("accepted", { status: 202 });
  const { client } = fakeClient([cont, staleThenNew("turn-new")]);
  const res = await runCodeTurn(client, { codeSessionId: "code-1", message: "next step", startCursor: 10 });
  assertEquals(res.replyText, "previous reply");
});

Deno.test("the turn id from session create is honoured too", async () => {
  const create = new Response(JSON.stringify({ sessionId: "code-9", continuationToken: "code-9", turnId: "turn-new" }), {
    headers: { "content-type": "application/json" },
  });
  const { client } = fakeClient([create, staleThenNew("turn-new")]);
  const res = await runCodeTurn(client, { codeSessionId: null, message: "start", startCursor: 0 });
  assertEquals(res.codeSessionId, "code-9");
  assertEquals(res.replyText, "new reply");
});

Deno.test("a stale turn.failed of the previous turn does not fail the new turn", async () => {
  const stream = ndjson(
    { type: "turn.failed", data: { turnId: "turn-prev", message: "old failure" } },
    { type: "message.completed", data: { turnId: "turn-new", message: "new reply" } },
    { type: "turn.completed", data: { turnId: "turn-new" } },
  );
  const { client } = fakeClient([accepted({ turnId: "turn-new" }), stream]);
  const res = await runCodeTurn(client, { codeSessionId: "code-1", message: "go", startCursor: 3 });
  assertEquals(res.replyText, "new reply");
  assertEquals(res.nextCursor, 6);
});

Deno.test("a message queued behind a running turn waits for THAT turn, not an older one replayed", async () => {
  const stream = ndjson(
    { type: "message.completed", data: { turnId: "turn-prev", message: "previous reply" } },
    { type: "turn.completed", data: { turnId: "turn-prev" } },
    { type: "message.steered", data: { turnId: "turn-running", text: "next step" } },
    { type: "message.completed", data: { turnId: "turn-running", message: "running turn's reply" } },
    { type: "turn.completed", data: { turnId: "turn-running" } },
  );
  const { client, reqs } = fakeClient([accepted({ queued: true, runningTurnId: "turn-running" }), stream]);
  const res = await runCodeTurn(client, { codeSessionId: "code-1", message: "next step", startCursor: 0 });
  assertEquals(res.replyText, "running turn's reply");
  assertEquals(res.nextCursor, 5);
  assertStringIncludes(reqs[1].url, "&turnId=turn-running");
});

Deno.test("with a turn id, an untagged session.waiting is not taken for the turn's end; a tagged one for our turn is", async () => {
  const stream = ndjson(
    { type: "message.completed", data: { turnId: "turn-prev", message: "previous reply" } },
    // The server's cross-worker fallback, reporting the previous turn because
    // we attached before ours existed (an older server sends it untagged).
    { type: "session.waiting", data: { wait: "next-user-message" } },
    { type: "session.waiting", data: { wait: "next-user-message", turnId: "turn-prev" } },
    { type: "message.completed", data: { turnId: "turn-new", message: "new reply" } },
    { type: "session.waiting", data: { wait: "next-user-message", turnId: "turn-new" } },
  );
  const { client } = fakeClient([accepted({ turnId: "turn-new" }), stream]);
  const res = await runCodeTurn(client, { codeSessionId: "code-1", message: "go", startCursor: 0 });
  assertEquals(res.replyText, "new reply");
  assertEquals(res.reason, "waiting");
  assertEquals(res.nextCursor, 2);
});

Deno.test("a stale session.failed for another turn does not fail the read", async () => {
  const stream = ndjson(
    { type: "session.failed", data: { sessionId: "code-1", message: "old", turnId: "turn-prev" } },
    { type: "message.completed", data: { turnId: "turn-new", message: "new reply" } },
    { type: "turn.completed", data: { turnId: "turn-new" } },
  );
  const { client } = fakeClient([accepted({ turnId: "turn-new" }), stream]);
  const res = await runCodeTurn(client, { codeSessionId: "code-1", message: "go", startCursor: 0 });
  assertEquals(res.replyText, "new reply");
});

Deno.test("if another turn starts before any sign of ours, the read follows that turn instead of waiting forever", async () => {
  // The reserved turn lost the start race; the server requeued the message
  // and a different turn ran instead.
  const stream = ndjson(
    { type: "message.completed", data: { turnId: "turn-prev", message: "previous reply" } },
    { type: "turn.completed", data: { turnId: "turn-prev" } },
    { type: "turn.started", data: { turnId: "turn-winner", sequence: 8 } },
    { type: "message.completed", data: { turnId: "turn-winner", message: "winner's reply" } },
    { type: "turn.completed", data: { turnId: "turn-winner" } },
  );
  const { client } = fakeClient([accepted({ turnId: "turn-reserved" }), stream]);
  const res = await runCodeTurn(client, { codeSessionId: "code-1", message: "go", startCursor: 0 });
  assertEquals(res.replyText, "winner's reply");
  assertEquals(res.reason, "completed");
});

Deno.test("an approval gate still parks the read when a turn id is known", async () => {
  const stream = ndjson(
    { type: "message.completed", data: { turnId: "turn-prev", message: "previous reply" } },
    { type: "turn.completed", data: { turnId: "turn-prev" } },
    { type: "actions.requested", data: { turnId: "turn-new", actions: [] } },
    {
      type: "input.requested",
      data: { requests: [{ requestId: "r-1", action: { kind: "tool-call", callId: "c1", toolName: "Bash", input: { command: "git push" } } }] },
    },
  );
  const { client } = fakeClient([accepted({ turnId: "turn-new" }), stream]);
  const res = await runCodeTurn(client, { codeSessionId: "code-1", message: "ship it", startCursor: 4 });
  assertEquals(res.reason, "input-requested");
  assertEquals(res.pending.map((p) => p.requestId), ["r-1"]);
  assertEquals(res.replyText, "");
  assertEquals(res.nextCursor, 7);
});

// A failed read reports how far it got (codeProgressOf), so the caller can
// store that cursor instead of replaying the failed turn next time.
Deno.test("a turn.failed carries the cursor and turn the read reached, with the error message unchanged", async () => {
  const stream = ndjson(
    { type: "message.completed", data: { turnId: "turn-prev", message: "previous reply" } },
    { type: "actions.requested", data: { turnId: "turn-new", actions: [] } },
    { type: "turn.failed", data: { turnId: "turn-new", message: "boom" } },
  );
  const { client } = fakeClient([accepted({ turnId: "turn-new" }), stream]);
  const err = await assertRejects(
    () => runCodeTurn(client, { codeSessionId: "code-1", message: "go", startCursor: 5 }),
    Error,
    "code turn failed: boom",
  );
  assertEquals((err as Error).message, "code turn failed: boom");
  assertEquals(codeProgressOf(err), { codeSessionId: "code-1", nextCursor: 8, turnId: "turn-new" });
});

Deno.test("a failed stream attach reports the starting cursor — of the NEW session after a 404 restart", async () => {
  const gone = new Response("{}", { status: 404 });
  const create = new Response(JSON.stringify({ sessionId: "code-2", turnId: "turn-a" }), {
    headers: { "content-type": "application/json" },
  });
  const badStream = new Response("nope", { status: 500 });
  const { client } = fakeClient([gone, create, badStream]);
  const err = await assertRejects(() => runCodeTurn(client, { codeSessionId: "code-1", message: "go", startCursor: 40 }));
  assertEquals(codeProgressOf(err), { codeSessionId: "code-2", nextCursor: 0, turnId: "turn-a" });
});

Deno.test("a timed-out read reports the events it had counted", async () => {
  using time = new FakeTime();
  const s = openStream();
  const { client } = fakeClient([accepted({ turnId: "turn-new" }), s.response]);
  const p = runCodeTurn(client, { codeSessionId: "code-1", message: "go", startCursor: 2, timeoutMs: 1_000 });
  await time.tickAsync(0);
  s.controller.enqueue(new TextEncoder().encode(JSON.stringify({ type: "action.result", data: { turnId: "turn-new" } }) + "\n"));
  await time.tickAsync(0);
  const rejected = assertRejects(() => p, Error, "timed out");
  await time.tickAsync(1_001);
  const err = await rejected;
  assertEquals(codeProgressOf(err), { codeSessionId: "code-1", nextCursor: 3, turnId: "turn-new" });
});

Deno.test("a completed read reports the turn it followed", async () => {
  const { client } = fakeClient([accepted({ turnId: "turn-new" }), staleThenNew("turn-new")]);
  const res = await runCodeTurn(client, { codeSessionId: "code-1", message: "go", startCursor: 0 });
  assertEquals(res.turnId, "turn-new");
  const old = fakeClient([accepted({}), staleThenNew("turn-new")]);
  assertEquals((await runCodeTurn(old.client, { codeSessionId: "code-1", message: "go", startCursor: 0 })).turnId, undefined);
});
