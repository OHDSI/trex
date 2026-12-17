// The per-task git worktree a channel (claw) session runs in on the eve loop.
//
// claw drives the coder through eve sessions (plugins/claw/agent/lib/
// code-session.ts, metadata.profile "channel"), and that path used to resolve
// every tool to the SHARED app workspace — no per-task worktree at all, while
// the prompt and claw's own skill both promised one. The coder then built and
// tested whatever that shared checkout happened to hold (once a feature branch
// five months behind the remote, with another task's leftovers), and every
// worktree it made for itself branched from there.
//
// This gives each channel task the same worktree the legacy /stream path gives
// a chat (functions/chat_worktree.ts's ensureChatWorktree): created on the
// task's first turn from a freshly fetched origin/<default>, reused unchanged
// on every later turn. It is keyed on the ROOT session id — a subagent is a
// child session carrying its parent's metadata, and must work in its parent's
// tree, not get one of its own.
import type { QueryFn } from "eve/core/eve-shim/types.ts";
import { describeTaskWorkspace, ensureChatWorktree } from "../../functions/chat_worktree.ts";
import { ensureAppWorkspace, getAppWorkspacePath, getRunWorktreePath } from "../../functions/tools/workspace.ts";
import type { TaskWorkspace } from "../../functions/coder_context.ts";

/** Same reading as agent.ts's readProfile, which this module cannot import
 * without a cycle (agent.ts imports this file). */
export function isChannelProfile(metadata: unknown): boolean {
  return (metadata as { profile?: unknown } | null | undefined)?.profile === "channel";
}

const CACHE_MAX = 512;
function bounded<V>(map: Map<string, V>, key: string, value: V): V {
  if (map.size >= CACHE_MAX) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
  return value;
}

// A session's parent never changes, so its root is cached for the worker's
// lifetime (bounded like session_scope.ts's cache).
const roots = new Map<string, string>();

/**
 * The top-level session `sessionId` descends from (itself when it has no
 * parent). Without a query fn, or when the lookup fails, the session is taken
 * as its own root — uncached, so a later call with a working query fn still
 * gets the real answer.
 */
export async function rootSessionId(sessionId: string, sql?: QueryFn): Promise<string> {
  const cached = roots.get(sessionId);
  if (cached) return cached;
  if (!sql) return sessionId;
  try {
    const r = await sql(
      `WITH RECURSIVE chain AS (
         SELECT id, parent_session_id, 0 AS depth FROM agents.sessions WHERE id = $1
         UNION ALL
         SELECT s.id, s.parent_session_id, c.depth + 1
           FROM agents.sessions s JOIN chain c ON s.id = c.parent_session_id
          WHERE c.depth < 32
       )
       SELECT id FROM chain ORDER BY depth DESC LIMIT 1`,
      [sessionId],
    );
    const root = (r.rows[0] as { id?: unknown } | undefined)?.id;
    if (typeof root !== "string" || root === "") return sessionId;
    return bounded(roots, sessionId, root);
  } catch (e) {
    console.warn(`devx: could not resolve the root of session ${sessionId}; treating it as its own root:`, e instanceof Error ? e.message : e);
    return sessionId;
  }
}

// What ensureTaskWorkspace decided for a root session on this worker: the
// worktree path, or null when it fell back to the shared app workspace. The
// path-only readers below consult this first, so a worktree directory left
// behind by a failed setup is never written to while the prompt says otherwise.
const outcomes = new Map<string, string | null>();
const taskKey = (userId: string, appId: string, root: string) => `${userId}\0${appId}\0${root}`;

export interface TaskWorktreeDeps {
  ensure?: typeof ensureChatWorktree;
  describe?: typeof describeTaskWorkspace;
  appWorkspace?: typeof ensureAppWorkspace;
  isDirectory?: (path: string) => Promise<boolean>;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isDirectory;
  } catch {
    return false;
  }
}

export interface TaskSessionInfo {
  sessionId: string;
  userId?: string;
  appId?: string;
  metadata?: unknown;
  sql?: QueryFn;
}

// One setup per request: buildUserMessage and buildInstructions are handed the
// same HookCtx object, and must not each run the git round trips. Concurrent
// turns of one task (a parent and its subagents) share the in-flight setup.
const byCtx = new WeakMap<object, Promise<TaskWorkspace | undefined>>();
const inFlight = new Map<string, Promise<TaskWorkspace | undefined>>();

/**
 * Create (first turn) or reuse (every later turn) the task's worktree and
 * describe it for the prompt. undefined when this is not a channel session
 * with an app, or the app is not a git repo — the caller's workspace then
 * applies and there is nothing to describe.
 *
 * Never throws for a git problem: when the worktree cannot be set up, the turn
 * runs in the shared app workspace as it always did, and the description says
 * so (isolated: false) instead of pretending otherwise.
 *
 * A child session never creates one: it uses its root's worktree when that
 * exists and the derived workspace otherwise.
 */
export function ensureTaskWorkspace(
  info: TaskSessionInfo,
  ctx?: object,
  deps: TaskWorktreeDeps = {},
): Promise<TaskWorkspace | undefined> {
  const memo = ctx ? byCtx.get(ctx) : undefined;
  if (memo) return memo;
  const p = setUp(info, deps);
  if (ctx) byCtx.set(ctx, p);
  return p;
}

async function setUp(info: TaskSessionInfo, deps: TaskWorktreeDeps): Promise<TaskWorkspace | undefined> {
  const { userId, appId } = info;
  if (!userId || !appId || !isChannelProfile(info.metadata)) return undefined;
  const ensure = deps.ensure ?? ensureChatWorktree;
  const describe = deps.describe ?? describeTaskWorkspace;
  const appWorkspace = deps.appWorkspace ?? ensureAppWorkspace;
  const dirExists = deps.isDirectory ?? isDirectory;
  const repoRoot = getAppWorkspacePath(userId, appId);
  const root = await rootSessionId(info.sessionId, info.sql);

  const key = taskKey(userId, appId, root);
  if (root !== info.sessionId) {
    const path = getRunWorktreePath(userId, appId, root);
    if (outcomes.get(key) === null || !(await dirExists(path))) return undefined;
    return await describe(repoRoot, path, true);
  }

  const pending = inFlight.get(key);
  if (pending) return pending;
  const run = (async () => {
    try {
      // No sql handle on purpose: the branch name is then the stable
      // `claw/<session id>` (chat_branch.ts) — the pinned `<user>/<topic>`
      // name lives on a devx.chats row, which an eve session does not have,
      // and an unpinnable name would differ next turn and trip the reuse guard.
      const wt = await ensure(userId, appId, root);
      if (!wt) return undefined; // not a git repo — nothing to branch from
      bounded(outcomes, key, wt);
      return await describe(repoRoot, wt, true);
    } catch (e) {
      console.warn(
        `devx: no isolated worktree for channel session ${root} (${e instanceof Error ? e.message : e}); ` +
          `running in the shared app workspace`,
      );
      bounded(outcomes, key, null);
      return await describe(repoRoot, await appWorkspace(userId, appId), false);
    }
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, run);
  return run;
}

/**
 * The task worktree's path for the path-only callers (tool context, consent
 * scope, turn diff), or undefined to use the derived workspace. What
 * ensureTaskWorkspace decided on this worker wins; a worker that has not run
 * it (the turn-diff route) takes the worktree when its directory exists.
 */
export async function taskWorkspacePath(info: TaskSessionInfo, deps: TaskWorktreeDeps = {}): Promise<string | undefined> {
  const { userId, appId } = info;
  if (!userId || !appId || !isChannelProfile(info.metadata)) return undefined;
  const root = await rootSessionId(info.sessionId, info.sql);
  const decided = outcomes.get(taskKey(userId, appId, root));
  if (decided !== undefined) return decided ?? undefined;
  const path = getRunWorktreePath(userId, appId, root);
  return (await (deps.isDirectory ?? isDirectory)(path)) ? path : undefined;
}

/** Test seam: forget every cached root and outcome. */
export function resetTaskWorktreeCaches(): void {
  roots.clear();
  outcomes.clear();
  inFlight.clear();
}
