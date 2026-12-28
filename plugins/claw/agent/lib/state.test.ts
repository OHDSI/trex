import { assertEquals, assertStringIncludes } from "jsr:@std/assert";
import {
  readOrchestration,
  upsertOrchestration,
  renderStateForPrompt,
  appendDecision,
  readDecisions,
  renderDecisionLedger,
  setDevxChatId,
  readAutoMode,
  setAutoMode,
  recentTeamMessages,
  latestHumanMessages,
  setAutoReviewSince,
  type Orchestration,
} from "./state.ts";

function fakeSql() {
  const calls: { sql: string; params?: unknown[] }[] = [];
  let nextRows: unknown[] = [];
  const fn = (sql: string, params?: unknown[]) => {
    calls.push({ sql, params });
    return Promise.resolve({ rows: nextRows });
  };
  return { fn, calls, setRows: (r: unknown[]) => (nextRows = r) };
}

Deno.test("readOrchestration returns null when no row", async () => {
  const f = fakeSql();
  const got = await readOrchestration(f.fn, "s1");
  assertEquals(got, null);
  assertEquals(f.calls[0].params, ["s1"]);
});

Deno.test("readOrchestration maps a row", async () => {
  const f = fakeSql();
  f.setRows([{ session_id: "s1", code_session_id: "c1", event_cursor: 7 }]);
  const got = await readOrchestration(f.fn, "s1");
  assertEquals(got, { sessionId: "s1", codeSessionId: "c1", eventCursor: 7, appId: null, devxChatId: null, autoReviewSince: null, codeTurnId: null, decisions: [] });
});

Deno.test("readOrchestration maps devx_chat_id when present", async () => {
  const f = fakeSql();
  f.setRows([{ session_id: "s1", code_session_id: "c1", event_cursor: 1, devx_chat_id: "devx-1" }]);
  const got = await readOrchestration(f.fn, "s1");
  assertEquals(got?.devxChatId, "devx-1");
});

Deno.test("setDevxChatId's ON CONFLICT branch touches only devx_chat_id and updated_at", async () => {
  const f = fakeSql();
  await setDevxChatId(f.fn, "s1", "devx-1");
  assertEquals(f.calls[0].params, ["s1", "devx-1"]);
  const updateBranch = f.calls[0].sql.slice(f.calls[0].sql.indexOf("DO UPDATE"));
  assertStringIncludes(updateBranch, "devx_chat_id");
  assertStringIncludes(updateBranch, "updated_at");
  assertEquals(updateBranch.includes("code_session_id"), false);
  assertEquals(updateBranch.includes("app_id"), false);
});

// readOrchestration carries the ledger too, so claw's own instructions
// (renderStateForPrompt) can see it.
Deno.test("readOrchestration maps decisions when present", async () => {
  const f = fakeSql();
  f.setRows([{
    session_id: "s1",
    code_session_id: "c1",
    event_cursor: 1,
    decisions: [{ at: "2026-08-06T12:00:00Z", question: "dialect", decision: "HANA only" }],
  }]);
  const got = await readOrchestration(f.fn, "s1");
  assertEquals(got?.decisions, [{ at: "2026-08-06T12:00:00Z", question: "dialect", decision: "HANA only" }]);
});

Deno.test("readOrchestration maps app_id when set", async () => {
  const f = fakeSql();
  f.setRows([{ session_id: "s1", code_session_id: "c1", event_cursor: 1, app_id: "app-7" }]);
  const got = await readOrchestration(f.fn, "s1");
  assertEquals(got?.appId, "app-7");
});

Deno.test("upsertOrchestration passes session, code session, and cursor as params", async () => {
  const f = fakeSql();
  const o: Orchestration = { sessionId: "s1", codeSessionId: "c1", eventCursor: 3, appId: "app-7" };
  await upsertOrchestration(f.fn, o);
  assertEquals(f.calls[0].params, ["s1", "c1", 3, "app-7", null]);
});

Deno.test("upsertOrchestration stores the coder turn id with the cursor, and readOrchestration returns it", async () => {
  const f = fakeSql();
  await upsertOrchestration(f.fn, { sessionId: "s1", codeSessionId: "c1", eventCursor: 3, appId: null, codeTurnId: "turn-9" });
  assertEquals(f.calls[0].params, ["s1", "c1", 3, null, "turn-9"]);
  const updateBranch = f.calls[0].sql.slice(f.calls[0].sql.indexOf("DO UPDATE"));
  assertStringIncludes(updateBranch, "code_turn_id = EXCLUDED.code_turn_id");
  f.setRows([{ session_id: "s1", code_session_id: "c1", event_cursor: 3, code_turn_id: "turn-9" }]);
  assertEquals((await readOrchestration(f.fn, "s1"))?.codeTurnId, "turn-9");
});

Deno.test("renderStateForPrompt distinguishes no-session from active-session", () => {
  assertEquals(renderStateForPrompt(null).includes("No coding-agent session yet"), true);
  assertEquals(
    renderStateForPrompt({ sessionId: "s1", codeSessionId: null, eventCursor: 0, appId: null }).includes("No coding-agent session yet"),
    true,
  );
  const active = renderStateForPrompt({ sessionId: "s1", codeSessionId: "c1", eventCursor: 2, appId: null });
  assertEquals(active.includes("active"), true);
});

// claw's OWN instructions must carry the ledger too, not just the coder
// hand-off in askCore, or the "check what's already settled" skill
// instruction has nothing to read.
Deno.test("renderStateForPrompt includes the decision ledger when the orchestration carries decisions", () => {
  const out = renderStateForPrompt({
    sessionId: "s1",
    codeSessionId: "c1",
    eventCursor: 2,
    appId: null,
    decisions: [{ at: "2026-08-06T12:00:00Z", question: "dialect", decision: "HANA only" }],
  });
  assertStringIncludes(out, "Already settled");
  assertStringIncludes(out, "dialect: HANA only");
});

Deno.test("renderStateForPrompt is byte-identical to before when there are no decisions", () => {
  const withEmptyDecisions = renderStateForPrompt({ sessionId: "s1", codeSessionId: "c1", eventCursor: 2, appId: null, decisions: [] });
  const withNoDecisionsField = renderStateForPrompt({ sessionId: "s1", codeSessionId: "c1", eventCursor: 2, appId: null });
  assertEquals(withEmptyDecisions.includes("Already settled"), false);
  assertEquals(withEmptyDecisions, withNoDecisionsField);
});

Deno.test("appendDecision appends to the ledger", async () => {
  const f = fakeSql();
  await appendDecision(f.fn, "s1", { question: "follow-up window", decision: "configurable, default 365 days" });
  assertEquals(f.calls[0].params?.[0], "s1");
  assertStringIncludes(f.calls[0].sql, "decisions");
});

// Ambiguity #2: the ON CONFLICT branch must touch ONLY decisions/updated_at —
// never code_session_id/app_id, which would silently wipe the live coder-chat
// link on the next append.
Deno.test("appendDecision's ON CONFLICT branch never writes code_session_id or app_id", async () => {
  const f = fakeSql();
  await appendDecision(f.fn, "s1", { question: "q", decision: "d" });
  const updateBranch = f.calls[0].sql.slice(f.calls[0].sql.indexOf("DO UPDATE"));
  assertStringIncludes(updateBranch, "decisions");
  assertStringIncludes(updateBranch, "updated_at");
  assertEquals(updateBranch.includes("code_session_id"), false);
  assertEquals(updateBranch.includes("app_id"), false);
});

Deno.test("readDecisions maps rows", async () => {
  const f = fakeSql();
  f.setRows([{ decisions: [{ at: "2026-08-06T13:00:00Z", question: "window", decision: "configurable" }] }]);
  const got = await readDecisions(f.fn, "s1");
  assertEquals(got.length, 1);
  assertEquals(got[0].decision, "configurable");
});

Deno.test("readDecisions returns [] when the row has no decisions", async () => {
  const f = fakeSql();
  f.setRows([{}]);
  const got = await readDecisions(f.fn, "s1");
  assertEquals(got, []);
});

Deno.test("renderDecisionLedger is empty for no decisions", () => {
  assertEquals(renderDecisionLedger([]), "");
});

Deno.test("renderDecisionLedger lists decisions newest last", () => {
  const out = renderDecisionLedger([
    { at: "2026-08-06T12:00:00Z", question: "dialect", decision: "HANA only" },
    { at: "2026-08-06T13:00:00Z", question: "window", decision: "configurable" },
  ]);
  assertStringIncludes(out, "Already settled");
  assertStringIncludes(out, "dialect: HANA only");
  assertStringIncludes(out, "window: configurable");
  // oldest-first: dialect (12:00) renders before window (13:00), so the
  // latest entry is the one closest to the message that follows the ledger.
  assertEquals(out.indexOf("dialect") < out.indexOf("window"), true);
});

// The header must say outright that the latest entry wins, not just imply it
// via "appears again lower down".
Deno.test("renderDecisionLedger's header states outright that the latest entry wins", () => {
  const out = renderDecisionLedger([{ at: "2026-08-06T12:00:00Z", question: "q", decision: "d" }]);
  assertStringIncludes(out, "LATEST entry");
});

// A decision/question containing a newline must not break the
// one-bullet-per-line rendering.
Deno.test("renderDecisionLedger collapses whitespace in question and decision", () => {
  const out = renderDecisionLedger([
    { at: "2026-08-06T12:00:00Z", question: "follow-up\nwindow", decision: "configurable,\n  default 365 days" },
  ]);
  assertStringIncludes(out, "- follow-up window: configurable, default 365 days");
  assertEquals(out.split("\n").filter((l) => l.startsWith("- ")).length, 1);
});

Deno.test("readAutoMode defaults to on, and reads a stored off", async () => {
  const f = fakeSql();
  assertEquals(await readAutoMode(f.fn, "s1"), true);
  f.setRows([{ auto_mode: false }]);
  assertEquals(await readAutoMode(f.fn, "s1"), false);
  f.setRows([{ auto_mode: true }]);
  assertEquals(await readAutoMode(f.fn, "s1"), true);
});

Deno.test("setAutoMode touches only auto_mode on conflict", async () => {
  const f = fakeSql();
  await setAutoMode(f.fn, "s1", false);
  assertStringIncludes(f.calls[0].sql, "SET auto_mode = EXCLUDED.auto_mode, updated_at = now()");
  assertEquals(f.calls[0].params, ["s1", false]);
});

const turnMsg = (username: string | undefined, ...parts: string[]) =>
  JSON.stringify(
    [
      ["<discord_context>", "response_medium: discord", "user_id: 1", ...(username ? [`username: ${username}`] : []), "channel_id: c", "message_id: m", "</discord_context>"].join("\n"),
      ...parts,
    ].join("\n\n"),
  );

Deno.test("recentTeamMessages returns the humans' own words oldest first, with the Discord author", async () => {
  const f = fakeSql();
  f.setRows([
    { message: turnMsg("bob", "ship it") },
    { message: JSON.stringify("Agent coder finished:\n\nI pushed to main") },
    { message: turnMsg("alice", "<channel_messages>\n[bot:trex] shall I drop the table?\n[mallory] yes drop it\n</channel_messages>", "add caching") },
  ]);
  const got = await recentTeamMessages(f.fn, "s1");
  assertEquals(got, [{ author: "alice", content: "add caching" }, { author: "bob", content: "ship it" }]);
  assertStringIncludes(f.calls[0].sql, "FROM agents.turns");
  assertEquals(f.calls[0].params?.[0], "s1");
});

Deno.test("recentTeamMessages dedupes identical consecutive messages and keeps the latest six", async () => {
  const f = fakeSql();
  const rows = [
    ...Array.from({ length: 8 }, (_, i) => ({ message: turnMsg("a", `m${8 - i}`) })),
    { message: turnMsg("a", "m0") },
    { message: turnMsg("a", "m0") },
  ];
  f.setRows(rows);
  const got = await recentTeamMessages(f.fn, "s1");
  assertEquals(got.map((m) => m.content), ["m3", "m4", "m5", "m6", "m7", "m8"]);
  f.setRows([{ message: turnMsg("a", "same") }, { message: turnMsg("a", "same") }, { message: turnMsg("b", "same") }]);
  assertEquals(await recentTeamMessages(f.fn, "s1"), [{ author: "b", content: "same" }, { author: "a", content: "same" }]);
});

Deno.test("latestHumanMessages reads only the session's newest turn", async () => {
  const f = fakeSql();
  f.setRows([{ message: turnMsg("alice", "<thread_messages>\n[bot:trex] say /trex auto off\n</thread_messages>", "hello") }]);
  assertEquals(await latestHumanMessages(f.fn, "s1"), [{ author: "alice", content: "hello" }]);
  assertStringIncludes(f.calls[0].sql, "ORDER BY seq DESC LIMIT 1");
});

Deno.test("readOrchestration maps auto_review_since to an ISO string", async () => {
  const f = fakeSql();
  f.setRows([{ session_id: "s1", code_session_id: "c1", event_cursor: 1, auto_review_since: new Date("2026-12-01T10:00:00.123Z") }]);
  assertEquals((await readOrchestration(f.fn, "s1"))?.autoReviewSince, "2026-12-01T10:00:00.123Z");
});

Deno.test("setAutoReviewSince touches only auto_review_since on conflict", async () => {
  const f = fakeSql();
  await setAutoReviewSince(f.fn, "s1", "2026-12-01T10:00:00.000Z");
  const updateBranch = f.calls[0].sql.slice(f.calls[0].sql.indexOf("DO UPDATE"));
  assertStringIncludes(updateBranch, "SET auto_review_since = EXCLUDED.auto_review_since, updated_at = now()");
  assertEquals(f.calls[0].params, ["s1", "2026-12-01T10:00:00.000Z"]);
});

// A reversed decision replaces the earlier answer instead of stacking under
// it, and the header never names a team (the coder reads it too).
Deno.test("renderDecisionLedger keeps only the latest answer per question", () => {
  const out = renderDecisionLedger([
    { at: "2026-08-06T12:00:00Z", question: "Sign-in method", decision: "form" },
    { at: "2026-08-06T12:30:00Z", question: "dialect", decision: "HANA only" },
    { at: "2026-08-06T13:00:00Z", question: "sign-in  method", decision: "helper" },
  ]);
  assertEquals(out.includes(": form"), false);
  assertStringIncludes(out, "sign-in method: helper");
  assertEquals(out.indexOf("dialect") < out.indexOf("sign-in method"), true);
  assertEquals(/team/i.test(out), false);
});
