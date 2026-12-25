// Unit tests for the devx eve-adapter (task-v1-brief.md): toDevxCtx/wrap,
// exercised against a fake ToolContext. ensureWorkspace/ensureAppWorkspace
// are NOT mocked — they touch the real filesystem under DEVX_WORKSPACE_DIR
// (redirected to a scratch dir below), matching devx's existing precedent
// of exercising the real fs in tests rather than injecting a fake one.
//
// Manifest loading (loadAgent + buildAgentWorkerConfig against this same
// plugins/devx/agent dir) is instead covered by
// core/server/plugin/agents.test.ts, NOT here — see this file's design note
// in the task-v1 report for why: this file's only runtime dependency is the
// "eve"/"eve/tools" bare specifiers (resolved for local runs via
// plugins/devx/agent/local-test-import-map.json, a plain import map that
// is neither a `deno.json` picked up by buildAgentWorkerConfig's own merge
// nor a workspace-member config Deno's root workspace would reject), while
// loadAgent/buildAgentWorkerConfig transitively pull in express/pg/edn-data
// — real dependencies only resolvable inside core/server's own, already
// fully-configured Deno workspace member.
import { assert, assertEquals, assertRejects } from "jsr:@std/assert";
import { toDevxCtx, wrap } from "./context.ts";
import type { LegacyToolDef } from "./context.ts";
import type { ToolContext } from "../../../../core/server/agents/eve-shim/types.ts";
import { getRunWorktreePath } from "../../functions/tools/workspace.ts";
import { loadSessionScope } from "./session_scope.ts";
import TodoWriteTool from "../tools/TodoWrite.ts";

// Redirect workspace.ts's DEFAULT_WORKSPACE_DIR to a scratch dir for the
// duration of this test file, so tests don't write into the shared
// /tmp/devx-workspaces used by a real running server.
const SCRATCH = await Deno.makeTempDir({ prefix: "devx-agent-context-test-" });
Deno.env.set("DEVX_WORKSPACE_DIR", SCRATCH);

function fakeToolContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    sessionId: "s-1",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// toDevxCtx
// ---------------------------------------------------------------------------

Deno.test("toDevxCtx: userId comes ONLY from ToolContext.userId, never from metadata", async () => {
  const ctx = fakeToolContext({
    userId: "real-user",
    // deno-lint-ignore no-explicit-any
    metadata: { mode: "build", chatId: "c-1", userId: "attacker-supplied-id" } as any,
    sql: () => Promise.resolve({ rows: [] }),
  });
  const devxCtx = await toDevxCtx(ctx as ToolContext & { sql: NonNullable<ToolContext["sql"]> });
  assertEquals(devxCtx.userId, "real-user");
});

Deno.test("toDevxCtx: workspacePath uses ensureWorkspace when metadata has no appId", async () => {
  const ctx = fakeToolContext({
    userId: "u-1",
    metadata: { mode: "build", chatId: "c-1" },
    sql: () => Promise.resolve({ rows: [{ ok: true }] }), // c-1 owned by u-1
  });
  const devxCtx = await toDevxCtx(ctx as ToolContext & { sql: NonNullable<ToolContext["sql"]> });
  assertEquals(devxCtx.workspacePath, `${SCRATCH}/u-1`);
  assert((await Deno.stat(devxCtx.workspacePath)).isDirectory);
  assertEquals(devxCtx.appId, null);
  assertEquals(devxCtx.chatId, "c-1");
});

Deno.test("toDevxCtx: workspacePath uses ensureAppWorkspace when metadata carries an appId", async () => {
  const ctx = fakeToolContext({
    userId: "u-2",
    metadata: { mode: "build", chatId: "c-2", appId: "app-9" },
    sql: () => Promise.resolve({ rows: [{ ok: true }] }), // c-2 owned by u-2
  });
  const devxCtx = await toDevxCtx(ctx as ToolContext & { sql: NonNullable<ToolContext["sql"]> });
  assertEquals(devxCtx.workspacePath, `${SCRATCH}/u-2/app-9`);
  assert((await Deno.stat(devxCtx.workspacePath)).isDirectory);
  assertEquals(devxCtx.appId, "app-9");
});

// resolveWorkspace decides the consent scope key; THIS decides where the
// turn's file tools actually write. An autonomous run's isolated worktree is
// only isolated if both agree, so both go through acceptDeclaredWorkspace.
Deno.test("toDevxCtx: an accepted declared workspace is where the tools run, not the app workspace", async () => {
  const declared = getRunWorktreePath("u-wt-1", "app-wt", "run-3");
  await loadSessionScope("s-ctx-declared", () => Promise.resolve({ rows: [{ workspace_path: declared }] }));
  const ctx = fakeToolContext({
    sessionId: "s-ctx-declared",
    userId: "u-wt-1",
    metadata: { mode: "build", chatId: "c-wt", appId: "app-wt" },
    sql: () => Promise.resolve({ rows: [{ ok: true }] }),
  });
  const devxCtx = await toDevxCtx(ctx as ToolContext & { sql: NonNullable<ToolContext["sql"]> });
  assertEquals(devxCtx.workspacePath, declared);
});

Deno.test("toDevxCtx: a declared workspace devx could not have produced is rejected, tools stay in the app workspace", async () => {
  await loadSessionScope("s-ctx-declared-bad", () => Promise.resolve({ rows: [{ workspace_path: "/etc" }] }));
  const ctx = fakeToolContext({
    sessionId: "s-ctx-declared-bad",
    userId: "u-wt-2",
    metadata: { mode: "build", chatId: "c-wt", appId: "app-wt" },
    sql: () => Promise.resolve({ rows: [{ ok: true }] }),
  });
  const devxCtx = await toDevxCtx(ctx as ToolContext & { sql: NonNullable<ToolContext["sql"]> });
  assertEquals(devxCtx.workspacePath, `${SCRATCH}/u-wt-2/app-wt`);
});

Deno.test("toDevxCtx: send routes through evectx.emit, defaulting the event name to 'devx'", async () => {
  const emitted: Array<[string, unknown]> = [];
  const ctx = fakeToolContext({
    userId: "u-3",
    metadata: { mode: "build", chatId: "c-3" },
    sql: () => Promise.resolve({ rows: [{ ok: true }] }), // c-3 owned by u-3
    emit: (name, data) => emitted.push([name, data]),
  });
  const devxCtx = await toDevxCtx(ctx as ToolContext & { sql: NonNullable<ToolContext["sql"]> });
  devxCtx.send({ type: "custom-event", value: 1 });
  devxCtx.send({ value: 2 }); // no `type` field -> defaults to "devx"
  assertEquals(emitted, [
    ["custom-event", { type: "custom-event", value: 1 }],
    ["devx", { value: 2 }],
  ]);
});

Deno.test("toDevxCtx: send is a no-op (does not throw) when evectx.emit is unwired", async () => {
  const ctx = fakeToolContext({
    userId: "u-4",
    metadata: { mode: "build", chatId: "c-4" },
    sql: () => Promise.resolve({ rows: [] }),
  });
  const devxCtx = await toDevxCtx(ctx as ToolContext & { sql: NonNullable<ToolContext["sql"]> });
  devxCtx.send({ type: "x" }); // must not throw
});

Deno.test("toDevxCtx: sql is passed through verbatim", async () => {
  const sql = (_q: string) => Promise.resolve({ rows: [{ ok: true }] });
  const ctx = fakeToolContext({ userId: "u-5", metadata: { mode: "build", chatId: "c-5" }, sql });
  const devxCtx = await toDevxCtx(ctx as ToolContext & { sql: NonNullable<ToolContext["sql"]> });
  assertEquals(devxCtx.sql, sql);
  assertEquals(await devxCtx.sql("select 1"), { rows: [{ ok: true }] });
});

Deno.test("toDevxCtx: the turn's abort signal reaches the tool (background processes stop with it)", async () => {
  const ac = new AbortController();
  const ctx = { ...fakeToolContext({ userId: "u-5", metadata: { mode: "build" }, sql: () => Promise.resolve({ rows: [] }) }), signal: ac.signal };
  const devxCtx = await toDevxCtx(ctx as ToolContext & { sql: NonNullable<ToolContext["sql"]> });
  assertEquals(devxCtx.signal, ac.signal);
});

Deno.test("toDevxCtx: requireConsent always resolves true (approval is enforced upstream by needsApproval)", async () => {
  const ctx = fakeToolContext({ userId: "u-6", metadata: { mode: "build", chatId: "c-6" }, sql: () => Promise.resolve({ rows: [] }) });
  const devxCtx = await toDevxCtx(ctx as ToolContext & { sql: NonNullable<ToolContext["sql"]> });
  assertEquals(await devxCtx.requireConsent({ toolName: "anything" }), true);
});

Deno.test("toDevxCtx: throws a clear error when ToolContext.sql is missing", async () => {
  const ctx = fakeToolContext({ userId: "u-7", metadata: { mode: "build", chatId: "c-7" } });
  await assertRejects(
    // deno-lint-ignore no-explicit-any
    () => toDevxCtx(ctx as any),
    Error,
    "hookCtx.sql",
  );
});

// ---------------------------------------------------------------------------
// toDevxCtx: chat-ownership verification (SECURITY, final-007 review
// finding #1) — metadata.chatId is client-supplied and must never reach a
// chat-scoped write (e.g. functions/tools/update_todos.ts's
// `DELETE FROM devx.todos WHERE chat_id = $1`) unless verified against the
// AUTHENTICATED userId. Each test uses a unique userId/chatId pair so the
// module-level ownership cache never leaks a verdict across cases.
// ---------------------------------------------------------------------------

Deno.test("toDevxCtx: owned chat (devx.chats row matches userId) passes chatId through", async () => {
  const queries: Array<[string, unknown[] | undefined]> = [];
  const ctx = fakeToolContext({
    userId: "owner-1",
    metadata: { mode: "build", chatId: "chat-owned-1" },
    sql: (q, params) => {
      queries.push([q, params]);
      return Promise.resolve({ rows: [{ "?column?": 1 }] });
    },
  });
  const devxCtx = await toDevxCtx(ctx as ToolContext & { sql: NonNullable<ToolContext["sql"]> });
  assertEquals(devxCtx.chatId, "chat-owned-1");
  assertEquals(queries.length, 1);
  assert(/devx\.chats/.test(queries[0][0]));
  assertEquals(queries[0][1], ["chat-owned-1", "owner-1"]);
});

Deno.test("toDevxCtx: foreign chat (no matching devx.chats row) blanks chatId AND appId", async () => {
  const ctx = fakeToolContext({
    userId: "attacker-1",
    metadata: { mode: "build", chatId: "victims-chat", appId: "app-should-not-leak" },
    sql: () => Promise.resolve({ rows: [] }), // no row: not owned by attacker-1
  });
  const devxCtx = await toDevxCtx(ctx as ToolContext & { sql: NonNullable<ToolContext["sql"]> });
  assertEquals(devxCtx.chatId, "");
  assertEquals(devxCtx.appId, null);
});

Deno.test("TodoWrite in a channel session (no chatId) keeps todos per session instead of writing '' to devx.todos", async () => {
  const params: unknown[][] = [];
  const sql = (_query: string, p: unknown[] = []) => {
    params.push(p);
    return p.some((v) => v === "")
      ? Promise.reject(new Error('invalid input syntax for type uuid: ""'))
      : Promise.resolve({ rows: [] });
  };
  const ctx = fakeToolContext({ sessionId: "s-ctx-channel-todos", userId: "u-channel", metadata: {}, sql });
  // deno-lint-ignore no-explicit-any
  const result = await (TodoWriteTool as any).execute(
    { mode: "replace", todos: [{ id: "1", content: "triage", status: "in_progress" }] },
    ctx,
  );
  assertEquals(result, "Todos updated (0/1 completed)");
  assertEquals(params.some((p) => p.includes("")), false);
});

Deno.test("toDevxCtx: no authenticated userId blanks chatId (anonymous sessions get no chat-scoped writes)", async () => {
  let sqlCalled = false;
  const ctx = fakeToolContext({
    userId: undefined,
    metadata: { mode: "build", chatId: "some-chat" },
    sql: () => {
      sqlCalled = true;
      return Promise.resolve({ rows: [{ ok: true }] });
    },
  });
  const devxCtx = await toDevxCtx(ctx as ToolContext & { sql: NonNullable<ToolContext["sql"]> });
  assertEquals(devxCtx.chatId, "");
  // Verification is skipped entirely (no userId to check against) rather
  // than issuing a query that could never establish ownership anyway.
  assertEquals(sqlCalled, false);
});

Deno.test("toDevxCtx: a sql error during ownership verification fails CLOSED (chatId blanked, not thrown)", async () => {
  const ctx = fakeToolContext({
    userId: "owner-2",
    metadata: { mode: "build", chatId: "chat-db-error" },
    sql: () => Promise.reject(new Error("connection reset")),
  });
  const devxCtx = await toDevxCtx(ctx as ToolContext & { sql: NonNullable<ToolContext["sql"]> });
  assertEquals(devxCtx.chatId, "");
  assertEquals(devxCtx.appId, null);
});

Deno.test("toDevxCtx: chatId absent from metadata skips ownership verification entirely (no chat-scoped claim to check)", async () => {
  let sqlCalled = false;
  const ctx = fakeToolContext({
    userId: "u-9",
    metadata: { mode: "build", chatId: "", appId: "app-9" },
    sql: () => {
      sqlCalled = true;
      return Promise.resolve({ rows: [] });
    },
  });
  const devxCtx = await toDevxCtx(ctx as ToolContext & { sql: NonNullable<ToolContext["sql"]> });
  assertEquals(devxCtx.chatId, "");
  assertEquals(devxCtx.appId, "app-9"); // untouched: no chatId claim was ever made
  assertEquals(sqlCalled, false);
});

Deno.test("toDevxCtx: ownership verdicts are cached per (userId, chatId) — repeat calls don't re-query", async () => {
  let calls = 0;
  const ctx = fakeToolContext({
    userId: "owner-cache",
    metadata: { mode: "build", chatId: "chat-cache-1" },
    sql: () => {
      calls++;
      return Promise.resolve({ rows: [{ ok: true }] });
    },
  });
  const first = await toDevxCtx(ctx as ToolContext & { sql: NonNullable<ToolContext["sql"]> });
  const second = await toDevxCtx(ctx as ToolContext & { sql: NonNullable<ToolContext["sql"]> });
  assertEquals(first.chatId, "chat-cache-1");
  assertEquals(second.chatId, "chat-cache-1");
  assertEquals(calls, 1);
});

// ---------------------------------------------------------------------------
// wrap()
// ---------------------------------------------------------------------------

function legacyDef(overrides: Partial<LegacyToolDef<{ x?: number }>> = {}): LegacyToolDef<{ x?: number }> {
  return {
    description: "a legacy devx tool",
    schema: { type: "object", properties: { x: { type: "number" } } },
    execute: (args) => Promise.resolve(`got ${JSON.stringify(args)}`),
    ...overrides,
  };
}

Deno.test("wrap: defaultConsent 'ask' maps to needsApproval: true", () => {
  const tool = wrap(legacyDef({ defaultConsent: "ask" }));
  assertEquals(tool.needsApproval, true);
});

Deno.test("wrap: defaultConsent 'always'/'never'/undefined does NOT set needsApproval", () => {
  assertEquals(wrap(legacyDef({ defaultConsent: "always" })).needsApproval, false);
  assertEquals(wrap(legacyDef({ defaultConsent: "never" })).needsApproval, false);
  assertEquals(wrap(legacyDef({})).needsApproval, false);
});

Deno.test("wrap: modifiesState is carried through as a passthrough field", () => {
  assertEquals(wrap(legacyDef({ modifiesState: true })).modifiesState, true);
  assertEquals(wrap(legacyDef({ modifiesState: false })).modifiesState, false);
  assertEquals(wrap(legacyDef({})).modifiesState, undefined);
});

Deno.test("wrap: description/inputSchema pass through unchanged", () => {
  const schema = { type: "object", properties: { x: { type: "number" } } };
  const tool = wrap(legacyDef({ description: "desc here", schema }));
  assertEquals(tool.description, "desc here");
  assertEquals(tool.inputSchema, schema);
});

Deno.test("wrap: execute adapts ToolContext to DevxAgentContext and forwards args/result", async () => {
  // deno-lint-ignore no-explicit-any
  let seenCtx: any;
  const tool = wrap(
    legacyDef({
      execute: (args, ctx) => {
        seenCtx = ctx;
        return Promise.resolve(`x=${args.x}`);
      },
    }),
  );
  const evectx = fakeToolContext({
    userId: "u-8",
    metadata: { mode: "build", chatId: "c-8" },
    sql: () => Promise.resolve({ rows: [{ ok: true }] }), // c-8 owned by u-8
  });
  const result = await tool.execute!({ x: 42 }, evectx);
  assertEquals(result, "x=42");
  assertEquals(seenCtx.userId, "u-8");
  assertEquals(seenCtx.chatId, "c-8");
  assertEquals(typeof seenCtx.send, "function");
  assertEquals(typeof seenCtx.sql, "function");
  assertEquals(typeof seenCtx.requireConsent, "function");
});

Deno.test("wrap: __trexTool brand is set (loader.ts checks this on every tools/*.ts default export)", () => {
  const tool = wrap(legacyDef()) as unknown as { __trexTool?: boolean };
  assertEquals(tool.__trexTool, true);
});

Deno.test("wrap: executeRich, when given, is what the agents loop runs, and its media result passes through", async () => {
  const media = { type: "tool-media", text: "an image", media: [{ type: "image", data: "AAAA", mediaType: "image/png" }] };
  const tool = wrap(
    legacyDef({
      execute: () => Promise.resolve("legacy text"),
      executeRich: () => Promise.resolve(media),
    }),
  );
  const result = await tool.execute!({}, fakeToolContext({ userId: "u-rich", sql: () => Promise.resolve({ rows: [] }) }));
  assertEquals(result, media);
});
