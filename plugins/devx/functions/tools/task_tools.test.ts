import { assertEquals, assertMatch } from "jsr:@std/assert";
import { taskGetTool, taskStopTool, taskUpdateTool } from "./task_tools.ts";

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

// --- TaskGet / TaskUpdate -----------------------------------------------------
// A fake that honours `id = $n` and `chat_id = $n` in the WHERE clause and
// `status/content = $n` in SET, so scoping is checked by outcome.
type Todo = { id: string; chat_id: string; content: string; status: string };

function fakeTodoTable(rows: Todo[]) {
  const table = rows.map((r) => ({ ...r }));
  const param = (clause: string, col: string, params: unknown[]) => {
    const m = clause.match(new RegExp(`\\b${col}\\s*=\\s*\\$(\\d+)`));
    return m ? params[Number(m[1]) - 1] : undefined;
  };
  const sql = (query: string, params: unknown[] = []) => {
    const where = query.split(/\bWHERE\b/i)[1] ?? "";
    const id = param(where, "id", params);
    const chat = param(where, "chat_id", params);
    const hits = table.filter((r) => r.id === id && (chat === undefined || r.chat_id === chat));
    if (/^\s*SELECT/i.test(query)) {
      return Promise.resolve({ rows: hits.map((r) => ({ ...r, created_at: "c", updated_at: "u" })) });
    }
    if (/^\s*UPDATE/i.test(query)) {
      const set = query.split(/\bWHERE\b/i)[0];
      for (const r of hits) {
        const status = param(set, "status", params);
        const content = param(set, "content", params);
        if (status !== undefined) r.status = status as string;
        if (content !== undefined) r.content = content as string;
      }
      return Promise.resolve({ rows: /RETURNING/i.test(query) ? hits.map((r) => ({ id: r.id })) : [] });
    }
    return Promise.reject(new Error(`unexpected query: ${query}`));
  };
  return { table, sql };
}

const mine: Todo = { id: "t-1", chat_id: "c-1", content: "mine", status: "pending" };
const theirs: Todo = { id: "t-2", chat_id: "c-other", content: "secret plan", status: "pending" };

Deno.test("TaskGet returns a task of the current chat", async () => {
  const db = fakeTodoTable([mine, theirs]);
  const result = await taskGetTool.execute({ task_id: "t-1" }, ctx("c-1", db.sql) as never);
  assertMatch(result, /Content: mine/);
});

Deno.test("TaskGet does not reveal another chat's task", async () => {
  const db = fakeTodoTable([mine, theirs]);
  const result = await taskGetTool.execute({ task_id: "t-2" }, ctx("c-1", db.sql) as never);
  assertMatch(result, /not found/);
  assertEquals(result.includes("secret plan"), false);
});

Deno.test("TaskGet without a verified chat reads nothing", async () => {
  const db = fakeTodoTable([{ ...mine, chat_id: "" }]);
  const result = await taskGetTool.execute({ task_id: "t-1" }, ctx("", db.sql) as never);
  assertMatch(result, /not found/);
});

for (const args of [{ status: "completed" }, { content: "changed" }, { status: "completed", content: "changed" }]) {
  const label = Object.keys(args).join("+");
  Deno.test(`TaskUpdate (${label}) updates a task of the current chat`, async () => {
    const db = fakeTodoTable([mine]);
    const result = await taskUpdateTool.execute({ task_id: "t-1", ...args }, ctx("c-1", db.sql) as never);
    assertEquals(result, "Task updated");
    assertEquals(db.table[0], { ...mine, ...args });
  });

  Deno.test(`TaskUpdate (${label}) leaves another chat's task untouched and says so`, async () => {
    const db = fakeTodoTable([theirs]);
    const result = await taskUpdateTool.execute({ task_id: "t-2", ...args }, ctx("c-1", db.sql) as never);
    assertMatch(result, /^Error: .*t-2.*not found in this conversation/);
    assertEquals(db.table[0], theirs);
  });
}

Deno.test("TaskUpdate without a verified chat updates nothing", async () => {
  const db = fakeTodoTable([{ ...mine, chat_id: "" }]);
  const result = await taskUpdateTool.execute({ task_id: "t-1", status: "completed" }, ctx("", db.sql) as never);
  assertMatch(result, /^Error: /);
  assertEquals(db.table[0].status, "pending");
});

Deno.test("TaskStop without a verified chat deletes nothing", async () => {
  const db = fakeTodos([{ id: "t-3", chat_id: "c-1" }]);
  const result = await taskStopTool.execute({ task_id: "t-3" }, ctx("", db.sql) as never);
  assertMatch(result, /^Error: /);
  assertEquals(db.table.length, 1);
});
