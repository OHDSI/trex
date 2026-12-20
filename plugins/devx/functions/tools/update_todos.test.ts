import { assertEquals } from "jsr:@std/assert";
import { updateTodosTool } from "./update_todos.ts";

// A sql fn that fails any query the way Postgres does when "" reaches the
// uuid devx.todos.chat_id column, and records what it was asked.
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

function ctx(chatId: string, sessionId: string | undefined, sql: unknown, sent: unknown[] = []) {
  return {
    chatId,
    sessionId,
    userId: "u-1",
    appId: null,
    workspacePath: "/nonexistent",
    send: (data: unknown) => sent.push(data),
    sql,
    requireConsent: () => Promise.resolve(true),
  };
}

Deno.test("TodoWrite without a chat keeps todos per session and never queries devx.todos", async () => {
  const db = uuidStrictSql();
  const sent: unknown[] = [];
  const c = ctx("", "s-todo-1", db.sql, sent);

  const first = await updateTodosTool.execute(
    {
      mode: "replace",
      todos: [
        { id: "1", content: "read the code", status: "in_progress" },
        { id: "2", content: "write the fix", status: "pending" },
      ],
    },
    c as never,
  );
  assertEquals(first, "Todos updated (0/2 completed)");

  const second = await updateTodosTool.execute(
    {
      mode: "merge",
      todos: [
        { id: "1", status: "completed" },
        { id: "2", content: "write the fix and a test" },
        { id: "3", content: "run the suite", status: "pending" },
      ],
    },
    c as never,
  );
  assertEquals(second, "Todos updated (1/3 completed)");
  assertEquals(db.queries, []);
  assertEquals(sent.at(-1), {
    type: "todos",
    todos: [
      { id: "1", content: "read the code", status: "completed" },
      { id: "2", content: "write the fix and a test", status: "pending" },
      { id: "3", content: "run the suite", status: "pending" },
    ],
  });
});

Deno.test("TodoWrite without a chat does not share todos between sessions", async () => {
  const db = uuidStrictSql();
  await updateTodosTool.execute(
    { mode: "replace", todos: [{ id: "a", content: "session a", status: "pending" }] },
    ctx("", "s-todo-a", db.sql) as never,
  );
  const sent: unknown[] = [];
  const result = await updateTodosTool.execute(
    { mode: "merge", todos: [{ id: "a", status: "completed" }] },
    ctx("", "s-todo-b", db.sql, sent) as never,
  );
  assertEquals(result, "Todos updated (0/0 completed)");
  assertEquals(sent, [{ type: "todos", todos: [] }]);
});

Deno.test("TodoWrite without a chat or session still succeeds without touching the DB", async () => {
  const db = uuidStrictSql();
  const result = await updateTodosTool.execute(
    { mode: "merge", todos: [{ id: "x", content: "one-off", status: "completed" }] },
    ctx("", undefined, db.sql) as never,
  );
  assertEquals(result, "Todos updated (1/1 completed)");
  assertEquals(db.queries, []);
});

Deno.test("TodoWrite with a chat still writes devx.todos keyed by chat_id", async () => {
  const db = uuidStrictSql();
  await updateTodosTool.execute(
    { mode: "merge", todos: [{ id: "1", content: "persist me", status: "pending" }] },
    ctx("11111111-1111-1111-1111-111111111111", "s-todo-chat", db.sql) as never,
  );
  assertEquals(db.queries.length, 2);
  assertEquals(db.queries[0].params[0], "11111111-1111-1111-1111-111111111111");
  assertEquals(db.queries[1].params, ["11111111-1111-1111-1111-111111111111"]);
});
