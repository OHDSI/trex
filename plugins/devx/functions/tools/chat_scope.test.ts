import { assertEquals, assertMatch, assertRejects } from "jsr:@std/assert";
import { createSessionStore, hasChat } from "./chat_scope.ts";
import { taskCreateTool, taskGetTool, taskListTool, taskStopTool, taskUpdateTool } from "./task_tools.ts";
import { cronCreateTool } from "./cron.ts";
import { setChatSummaryTool } from "./set_chat_summary.ts";
import { executeSqlTool } from "./execute_sql.ts";
import { compactContextTool } from "./compact_context.ts";
import { exitPlanTool, planningQuestionnaireTool, writePlanTool } from "./plan_tools.ts";
import { spawnAgentTool } from "./spawn_agent.ts";

// Channel sessions reach the tools with chatId "" (see chat_scope.ts). The
// fake sql fn fails the way Postgres does when "" reaches a uuid column and
// records every query, so each test checks both that the tool behaves and
// that it never sent "" to the DB.
function uuidStrictSql() {
  const queries: Array<{ query: string; params: unknown[] }> = [];
  const sql = (query: string, params: unknown[] = []) => {
    queries.push({ query, params });
    if (params.some((p) => p === "")) {
      return Promise.reject(new Error('invalid input syntax for type uuid: ""'));
    }
    return Promise.resolve({ rows: [] });
  };
  return { sql, queries };
}

function channelCtx(sessionId: string | undefined, sql: unknown, sent: unknown[] = []) {
  return {
    chatId: "",
    sessionId,
    userId: "u-channel",
    appId: null,
    workspacePath: "/nonexistent",
    send: (data: unknown) => sent.push(data),
    sql,
    requireConsent: () => Promise.resolve(true),
  };
}

Deno.test("hasChat is false only for an empty or missing chatId", () => {
  assertEquals(hasChat({ chatId: "" }), false);
  assertEquals(hasChat({ chatId: undefined as unknown as string }), false);
  assertEquals(hasChat({ chatId: "11111111-1111-1111-1111-111111111111" }), true);
});

Deno.test("createSessionStore keeps nothing without a session id and evicts the oldest session at the cap", () => {
  const store = createSessionStore<number>(2);
  store.set(undefined, 1);
  assertEquals(store.get(undefined), undefined);
  store.set("a", 1);
  store.set("b", 2);
  store.set("a", 3); // re-inserted, so "b" is now the oldest
  store.set("c", 4);
  assertEquals([store.get("a"), store.get("b"), store.get("c")], [3, undefined, 4]);
});

Deno.test("Task tools without a chat keep tasks per session and never query devx.agent_todos", async () => {
  const db = uuidStrictSql();
  const ctx = channelCtx("s-chat-scope-tasks", db.sql);

  assertEquals(await taskCreateTool.execute({ subject: "triage", description: "issue 12" }, ctx as never), "Task created: triage");
  assertEquals(await taskCreateTool.execute({ subject: "reply", status: "in_progress" }, ctx as never), "Task created: reply");

  const list = await taskListTool.execute({}, ctx as never);
  assertMatch(list, /^Tasks \(2\):/);
  assertMatch(list, /- \[pending\] triage: issue 12 \(id: /);
  const id = list.match(/triage: issue 12 \(id: ([^)]+)\)/)![1];

  assertMatch(await taskGetTool.execute({ task_id: id }, ctx as never), /Content: triage: issue 12\n  Status: pending/);
  assertEquals(await taskUpdateTool.execute({ task_id: id, status: "completed" }, ctx as never), "Task updated");
  assertMatch(await taskGetTool.execute({ task_id: id }, ctx as never), /Status: completed/);
  assertEquals(await taskStopTool.execute({ task_id: id }, ctx as never), "Task removed");
  assertMatch(await taskListTool.execute({}, ctx as never), /^Tasks \(1\):\n- \[in_progress\] reply/);

  assertEquals(db.queries, []);
});

Deno.test("Task tools without a chat do not see another session's tasks", async () => {
  const db = uuidStrictSql();
  await taskCreateTool.execute({ subject: "private" }, channelCtx("s-chat-scope-owner", db.sql) as never);
  const owner = await taskListTool.execute({}, channelCtx("s-chat-scope-owner", db.sql) as never);
  const id = owner.match(/\(id: ([^)]+)\)/)![1];

  const other = channelCtx("s-chat-scope-other", db.sql);
  assertEquals(await taskListTool.execute({}, other as never), "No tasks found for this conversation.");
  assertEquals(await taskGetTool.execute({ task_id: id }, other as never), `Task not found: ${id}`);
  assertMatch(await taskUpdateTool.execute({ task_id: id, status: "completed" }, other as never), /^Error: .*not found/);
  assertMatch(await taskStopTool.execute({ task_id: id }, other as never), /^Error: .*not found/);
  assertMatch(await taskListTool.execute({}, channelCtx("s-chat-scope-owner", db.sql) as never), /\[pending\] private/);
  assertEquals(db.queries, []);
});

Deno.test("TaskCreate without a chat or session refuses instead of losing the task", async () => {
  const db = uuidStrictSql();
  assertMatch(await taskCreateTool.execute({ subject: "x" }, channelCtx(undefined, db.sql) as never), /^Error: TaskCreate needs a devx chat/);
  assertEquals(db.queries, []);
});

Deno.test("CronCreate without a chat returns a clear error and creates nothing", async () => {
  const db = uuidStrictSql();
  const result = await cronCreateTool.execute({ schedule: "0 * * * *", prompt: "check" }, channelCtx("s-1", db.sql) as never);
  assertMatch(result, /^Error: CronCreate needs a devx chat and is not available in channel sessions/);
  assertEquals(db.queries, []);
});

Deno.test("SetChatSummary without a chat is a no-op", async () => {
  const db = uuidStrictSql();
  const result = await setChatSummaryTool.execute({ summary: "title" }, channelCtx("s-1", db.sql) as never);
  assertEquals(result, "No devx chat in this session; summary not stored.");
  assertEquals(db.queries, []);
});

Deno.test("ExecuteSQL without a chat rejects with a clear error before any query", async () => {
  const db = uuidStrictSql();
  await assertRejects(
    () => executeSqlTool.execute({ sql: "select 1" }, channelCtx("s-1", db.sql) as never),
    Error,
    "ExecuteSQL needs a devx chat and is not available in channel sessions",
  );
  assertEquals(db.queries, []);
});

Deno.test("CompactContext without a chat returns a clear error", async () => {
  const db = uuidStrictSql();
  const result = await compactContextTool.execute({}, channelCtx("s-1", db.sql) as never);
  assertMatch(result, /^Error: CompactContext needs a devx chat/);
  assertEquals(db.queries, []);
});

Deno.test("AskUserQuestion without a chat returns a clear error instead of waiting for an answer", async () => {
  const db = uuidStrictSql();
  const sent: unknown[] = [];
  const result = await planningQuestionnaireTool.execute(
    { questions: [{ id: "q1", type: "text", label: "Which repo?" }] },
    channelCtx("s-1", db.sql, sent) as never,
  );
  assertMatch(result, /^Error: AskUserQuestion needs a devx chat.*Ask the questions in your reply instead\./);
  assertEquals(db.queries, []);
  assertEquals(sent, []);
});

Deno.test("WritePlan and ExitPlanMode without a chat skip devx.plans but still notify the client", async () => {
  const db = uuidStrictSql();
  const sent: unknown[] = [];
  const ctx = channelCtx("s-1", db.sql, sent);
  assertEquals(await writePlanTool.execute({ content: "# Plan" }, ctx as never), "Plan written and displayed to user.");
  assertMatch(await exitPlanTool.execute({ confirmation: true }, ctx as never), /^Plan accepted\./);
  assertEquals(db.queries, []);
  assertEquals(sent, [{ type: "plan_update", content: "# Plan" }, { type: "plan_exit", mode: "agent" }]);
});

Deno.test("Agent (spawn) without a chat returns a clear error and records no run", async () => {
  const db = uuidStrictSql();
  const result = await spawnAgentTool.execute({ agent_name: "reviewer", task: "review" }, channelCtx("s-1", db.sql) as never);
  assertMatch(result, /^Error: Agent needs a devx chat/);
  assertEquals(db.queries, []);
});
