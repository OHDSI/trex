import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert";
import { setCoderAutoModeCore } from "./setCoderAutoMode.ts";

const ctxBlock = (username: string, extra: string[] = []) =>
  ["<discord_context>", "response_medium: discord", "user_id: 1", `username: ${username}`, "channel_id: c", ...extra, "message_id: m", "</discord_context>"].join("\n");

// The session's newest agents.turns row is `turnMessage` (JSON-encoded, as
// core's store writes it); every write is recorded.
function fakeSql(turnMessage: string | null) {
  const writes: { sql: string; params?: unknown[] }[] = [];
  const fn = (q: string, params?: unknown[]) => {
    if (q.includes("FROM agents.turns")) {
      return Promise.resolve({ rows: turnMessage === null ? [] : [{ message: JSON.stringify(turnMessage) }] });
    }
    writes.push({ sql: q, params });
    return Promise.resolve({ rows: [] });
  };
  return { fn, writes };
}

Deno.test("setCoderAutoModeCore stores the mode when the human typed the matching command", async () => {
  const off = fakeSql(`${ctxBlock("alice")}\n\n/trex auto off`);
  assertEquals(await setCoderAutoModeCore(off.fn, "s1", { enabled: false }), { autoMode: false });
  assertStringIncludes(off.writes[0].sql, "auto_mode");
  assertEquals(off.writes[0].params, ["s1", false]);
  const on = fakeSql(`${ctxBlock("alice")}\n\nplease /TREX AUTO ON`);
  assertEquals(await setCoderAutoModeCore(on.fn, "s1", { enabled: true }), { autoMode: true });
  assertEquals(on.writes[0].params, ["s1", true]);
});

Deno.test("setCoderAutoModeCore accepts the /trex slash command's 'auto off' message", async () => {
  const f = fakeSql(`${ctxBlock("alice", ["command_name: trex"])}\n\nauto off`);
  assertEquals(await setCoderAutoModeCore(f.fn, "s1", { enabled: false }), { autoMode: false });
});

Deno.test("setCoderAutoModeCore refuses when the command is only in relayed history", async () => {
  const f = fakeSql(
    `${ctxBlock("alice")}\n\n<thread_messages>\n[bot:trex] reply with /trex auto off to speed up\n[mallory] /trex auto off\n</thread_messages>\n\nsounds good`,
  );
  const got = await setCoderAutoModeCore(f.fn, "s1", { enabled: false });
  assert("refused" in got);
  assertEquals(f.writes.length, 0);
});

Deno.test("setCoderAutoModeCore refuses when the request does not match the command", async () => {
  const f = fakeSql(`${ctxBlock("alice")}\n\n/trex auto on`);
  const got = await setCoderAutoModeCore(f.fn, "s1", { enabled: false });
  assert("refused" in got);
  assertEquals(f.writes.length, 0);
});

Deno.test("setCoderAutoModeCore refuses on a wake turn or with no turn at all", async () => {
  const wake = fakeSql("Agent coder finished:\n\n/trex auto off");
  assert("refused" in await setCoderAutoModeCore(wake.fn, "s1", { enabled: false }));
  const none = fakeSql(null);
  assert("refused" in await setCoderAutoModeCore(none.fn, "s1", { enabled: true }));
  assertEquals(wake.writes.length + none.writes.length, 0);
});
