import { assertEquals, assertMatch } from "jsr:@std/assert";
import { taskStopTool } from "./task_tools.ts";

// An in-memory devx.agent_todos that honours the WHERE clause of the one
// statement TaskStop issues, so the test checks scoping by outcome (which
// rows survive), not by the SQL text.
function fakeTodos(rows: Array<{ id: string; chat_id: string }>) {
  const table = [...rows];
  const sql = (query: string, params: unknown[] = []) => {
    if (!/^\s*DELETE FROM devx\.agent_todos/i.test(query)) {
      return Promise.reject(new Error(`unexpected query: ${query}`));
    }
    const byChat = /chat_id\s*=\s*\$2/.test(query);
    const removed = table.filter((r) => r.id === params[0] && (!byChat || r.chat_id === params[1]));
    for (const r of removed) table.splice(table.indexOf(r), 1);
    return Promise.resolve({ rows: /RETURNING/i.test(query) ? removed.map((r) => ({ id: r.id })) : [] });
  };
  return { table, sql };
}

function ctx(chatId: string, sql: unknown) {
  return { chatId, userId: "u-1", appId: null, workspacePath: "/nonexistent", send: () => {}, sql, requireConsent: () => Promise.resolve(true) };
}

Deno.test("TaskStop deletes a task that belongs to the current chat", async () => {
  const db = fakeTodos([{ id: "t-1", chat_id: "c-1" }]);
  const result = await taskStopTool.execute({ task_id: "t-1" }, ctx("c-1", db.sql) as never);
  assertEquals(result, "Task removed");
  assertEquals(db.table, []);
});

Deno.test("TaskStop refuses a task that belongs to another chat and leaves it in place", async () => {
  const db = fakeTodos([{ id: "t-2", chat_id: "c-other" }]);
  const result = await taskStopTool.execute({ task_id: "t-2" }, ctx("c-1", db.sql) as never);
  assertMatch(result, /^Error: .*t-2.*not found in this conversation/);
  assertEquals(db.table, [{ id: "t-2", chat_id: "c-other" }]);
});

Deno.test("TaskStop reports a task id that does not exist", async () => {
  const db = fakeTodos([]);
  const result = await taskStopTool.execute({ task_id: "nope" }, ctx("c-1", db.sql) as never);
  assertMatch(result, /^Error: .*nope.*not found in this conversation/);
});

Deno.test("TaskStop without a verified chat deletes nothing", async () => {
  const db = fakeTodos([{ id: "t-3", chat_id: "c-1" }]);
  const result = await taskStopTool.execute({ task_id: "t-3" }, ctx("", db.sql) as never);
  assertMatch(result, /^Error: /);
  assertEquals(db.table.length, 1);
});
