import { assertEquals, assertStringIncludes } from "jsr:@std/assert";
import { stopCoderCore } from "./stopCoder.ts";
import type { TokioClient } from "../lib/code-session.ts";

function fakeSql(row?: Record<string, unknown>) {
  return (_sql: string, params: unknown[] = []) =>
    Promise.resolve({ rows: row && row.session_id === params[0] ? [row] : [] });
}

const NO_CLIENT: TokioClient = {
  req: () => Promise.reject(new Error("the transport must be reached through the injected deps")),
};

const ORCH = { session_id: "claw-1", code_session_id: "code-9", event_cursor: 4, app_id: null, decisions: [] };

Deno.test("stopCoderCore cancels the thread's coder session and says so", async () => {
  const seen: Array<{ codeSessionId: string; userId?: string }> = [];
  const out = await stopCoderCore(fakeSql(ORCH), NO_CLIENT, { sessionId: "claw-1", userId: "u1" }, {
    cancel: (_c, a) => {
      seen.push(a);
      return Promise.resolve({ cancelled: true });
    },
  });
  assertEquals(seen, [{ codeSessionId: "code-9", userId: "u1" }]);
  assertEquals(out.stopped, true);
  assertStringIncludes(out.reply, "Stopped");
});

Deno.test("stopCoderCore reports an idle coder without pretending it stopped something", async () => {
  const out = await stopCoderCore(fakeSql(ORCH), NO_CLIENT, { sessionId: "claw-1", userId: "u1" }, {
    cancel: () => Promise.resolve({ cancelled: false }),
  });
  assertEquals(out.stopped, false);
  assertStringIncludes(out.reply, "isn't working on anything");
});

Deno.test("stopCoderCore with no coder session on the thread calls nothing", async () => {
  let called = false;
  const out = await stopCoderCore(fakeSql(), NO_CLIENT, { sessionId: "claw-1", userId: "u1" }, {
    cancel: () => {
      called = true;
      return Promise.resolve({ cancelled: true });
    },
  });
  assertEquals(called, false);
  assertEquals(out.stopped, false);
  assertStringIncludes(out.reply, "no coder");
});

Deno.test("stopCoderCore surfaces a refused cancel", async () => {
  const out = await stopCoderCore(fakeSql(ORCH), NO_CLIENT, { sessionId: "claw-1", userId: "u1" }, {
    cancel: () => Promise.resolve({ cancelled: false, error: "403: a turn can only be cancelled by the session owner" }),
  });
  assertEquals(out.stopped, false);
  assertStringIncludes(out.error ?? "", "403");
  assertStringIncludes(out.reply, "403");
});
