// HTTP surface per spec §6: eve session API (compat) + AI SDK chat endpoint.
// deno-lint-ignore-file no-explicit-any
import { convertToModelMessages, generateText, streamText, stepCountIs, createUIMessageStream, createUIMessageStreamResponse } from "ai";
import type { LoadedAgent } from "../loader.ts";
import type { AgentStore } from "./store.ts";
import { runTurn } from "./runner.ts";
import { resolveEngineForTurn, runDelegatedTurn } from "./engine/delegate.ts";
import type { AgentEngine } from "../eve-shim/types.ts";
import {
  COMPACTION_MAX_ATTEMPTS,
  COMPACTION_MAX_RETRY_DELAY_MS,
  type ModelRetryOpts,
  retryEmitter,
  withModelRetry,
} from "./retry.ts";
import { publish, subscribe, ndjsonEncode } from "./stream.ts";
import { streamV27, toolResultData, wantsV26 } from "./stream-v27.ts";
import { agentInfo } from "./agent-info.ts";

// One newline, sent as a stream's first chunk so the response headers reach
// the consumer immediately (see the stream route for why that matters).
const PRIMING_CHUNK = new TextEncoder().encode("\n");
import { buildSdkTools, buildSystemPrompt, inheritChildModel, resolveInstructions, restrictChildSkills, restrictChildTools } from "./toolset.ts";
import { cacheProviderOptions, mergeProviderOptions, parseModelString, reasoningEffortProviderOptions, resolveModelForTurn, withSystemCachePoint } from "./model.ts";
import type { AgentEvent } from "./events.ts";
import type { HookCtx, QueryFn } from "../eve-shim/types.ts";
import { createChannelHandler, type ChannelSessionStarted } from "../channels/layer.ts";
import type { ChannelStore } from "../channels/store.ts";
import { resolveApprovalDecision } from "./approvals.ts";
import { stampTurnOrigin } from "./auto-review.ts";
import { parseEscalateList, resolveEscalateFor, type EscalateList } from "./approval-policy.ts";
import { handleOAuthCallback, handleOAuthStart } from "../connections/oauth/routes.ts";
import type { OAuthProviderDeps } from "../connections/provider.ts";
import { looksLikeGateResponse, matchGateText } from "../channels/gate-text.ts";
import { assembleHistory, ensureToolResultsPresent, type ModelMessage, type TurnRow } from "./context/history.ts";
import { estimatePrefixTokens, estimateTokens, type ContextConfig } from "./context/budget.ts";
import { maybeCompact } from "./context/compact.ts";
import { partitionTools } from "./context/toolsplit.ts";
import { SUMMARY_PREFIX } from "./context/prompts.ts";
import { createSpawnCapabilities, type SpawnCapabilities, stopChildSession } from "./spawn.ts";
import { MAX_CONSECUTIVE_WAKES } from "./orchestration.ts";
// Shared with service/sweep.ts's periodic reap path so a parent sees ONE
// consistent message for "your child's worker stopped responding" whichever
// reap path (this lazy one, or the periodic sweep) noticed first.
import { ABANDONED_CHILD_ERROR } from "./sweep.ts";

type EnvFn = (k: string) => string | undefined;

// OAuth broker wiring. index.ts builds this (a DEK-backed OAuthStore +
// the HMAC state secret) only when the worker has a root key; absent → oauth
// connections are skipped and the /oauth routes 404. Combines OAuthProviderDeps
// (threaded to the connection provider) with the routes' basePath.
export interface OAuthBrokerDeps extends OAuthProviderDeps {
  basePath: string;
}

// The deployment escalate floor is deployment configuration, so it is read
// ONCE here, at module load — not per turn and not per tool call. handler.ts
// is the only reader of AGENTS_ESCALATE_TOOLS; toolset.ts/approvals.ts take
// the parsed list as a parameter and fall back to the same default when
// nobody passes one.
const ENV_ESCALATE_LIST = parseEscalateList(Deno.env.get("AGENTS_ESCALATE_TOOLS"));

// Agent override beats the deployment env, which beats the built-in default.
// Thin wrapper: the actual precedence logic (resolveEscalateFor) is pure and
// unit-tested directly against a caller-supplied deployment list, since
// ENV_ESCALATE_LIST is a module const a test cannot vary.
function resolveEscalate(deps: Deps): EscalateList {
  const list = resolveEscalateFor(deps.agent.config.escalate, ENV_ESCALATE_LIST, deps.agentName);
  // Copy so a capturing test hook can only observe, never mutate, the list a
  // real caller goes on to use.
  deps.captureEscalate?.([...list]);
  return list;
}

// Exported so index.ts can build a real, wake-capable DeliverDeps (via
// buildDeliverDeps, below) for the periodic sweep — see that function's own
// comment for why the sweep needs one at all.
export interface Deps {
  agent: LoadedAgent;
  store: AgentStore;
  plugin: string;
  agentName: string;
  basePath: string;
  model?: any;
  // The worker's pg pool query fn, threaded through to hookCtx.sql —
  // index.ts passes the real pool query; tests inject a fake. Optional so
  // existing createHandler callers/tests that never configure a hook keep
  // working; a hook that actually calls ctx.sql without one configured
  // fails loudly at call time instead of silently no-oping.
  sql?: QueryFn;
  env?: EnvFn;
  // Channel layer. Optional so existing createHandler callers/tests
  // that never exercise channels keep working; when set, {basePath}/eve/v1/
  // <channelId>/* is dispatched to the channel layer (see the channel branch
  // below). channel routes are auth-exempt at the proxy — see plugin/agents.ts.
  channelStore?: ChannelStore;
  // Delivery-registration hook, threaded straight through to the layer.
  onSessionStarted?: (info: ChannelSessionStarted) => void;
  // OAuth broker. When set: the /eve/v1/oauth/<connector>/{start,callback}
  // consent routes are mounted (auth-exempt at the proxy, gated by signed state)
  // AND the connection provider gets the broker so kind:"oauth" connections
  // resolve/park tokens. Unset → those routes 404 and oauth connections skip.
  oauth?: OAuthBrokerDeps;
  // Test seam for the model-call retry schedule (service/retry.ts), threaded
  // to BOTH retried call sites: the compaction summarizer here and, via
  // runTurn's own retrySleep, the turn loop. Undefined in production, where
  // retry.ts uses a real timer.
  retrySleep?: ModelRetryOpts["sleep"];
  // Test seam: called with the per-turn resolved escalate list every time
  // resolveEscalate runs. Undefined in production.
  captureEscalate?: (list: EscalateList) => void;
}

const defaultEnv: EnvFn = (k) => Deno.env.get(k);
const unconfiguredSql: QueryFn = () =>
  Promise.reject(new Error("agents: hookCtx.sql used but no sql query fn was configured for this handler"));

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

// Task 11's diff mechanism. core/server/agents has no workspace/filesystem
// concept of its own (scope-key.ts's touchedPaths is deliberately pure —
// computed from tool inputs, never the disk); devx's GitDiff tool goes
// through a DuckDB table function (trex_devx_git_diff) only the plugin
// runtime has loaded, which core has no business reaching into. Shelling out
// to `git diff` scoped to exactly the recorded paths, in a cwd the AGENT
// resolves (agent.config.resolveWorkspace — never guessed), is the narrowest
// thing reachable from this layer. `--` is load-bearing: it stops a model-authored
// path like "--output=x" from being read as a git flag (args-array form
// already rules out shell injection). Distinguishes "nothing to show" from
// "couldn't look" — fix round 1: a swallowed failure is indistinguishable
// from a clean turn, which is worse than surfacing it.
//
// SECURITY (final review, finding 1): `git diff` is SCRIPTABLE by the repo it
// runs in — `diff.external` and a `diff.<driver>.textconv` reachable through
// .gitattributes both execute arbitrary commands — and the coder writing into
// that workspace can author .git/config. So this child is (a) given a cleared,
// explicitly rebuilt environment, so a driver that does run never sees
// ANTHROPIC_API_KEY/DATABASE_URL/the DEK/Discord/Logto secrets, (b) told not
// to run drivers at all, and (c) time-bounded so a slow one cannot wedge the
// request.
const GIT_DIFF_TIMEOUT_MS = 15_000;

// Mirrors plugins/devx-ext/src/subprocess.rs's run_git (GIT_TERMINAL_PROMPT
// plus the safe.directory GIT_CONFIG_* triple, on an otherwise cleared
// environment) — the two are the same non-interactive-git contract and must
// not drift. Only PATH/HOME are carried over from the worker.
function gitChildEnv(): Record<string, string> {
  return {
    PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
    HOME: Deno.env.get("HOME") ?? "/tmp",
    GIT_TERMINAL_PROMPT: "0",
    // Containers run git as a different uid than the workspace's owner.
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "safe.directory",
    GIT_CONFIG_VALUE_0: "*",
  };
}

// `-c` pairs must precede the subcommand. These neutralize the CONFIGURED
// drivers; the per-command --no-ext-diff/--no-textconv below neutralize the
// invocation. Both, deliberately: either alone is one forgotten flag away
// from executing a repo-authored command.
const GIT_SAFE_CONFIG = ["-c", "diff.external=", "-c", "core.attributesFile=/dev/null"];
const GIT_DIFF_FLAGS = ["--no-ext-diff", "--no-textconv"];

// One environment-stripped, time-bounded git child. `okCodes` is a parameter
// because `diff --no-index` reports "the files differ" as exit 1 — the
// SUCCESS case for an untracked file.
async function runGit(
  cwd: string,
  args: string[],
  okCodes: number[] = [0],
): Promise<{ ok: true; out: string } | { ok: false; error: string }> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), GIT_DIFF_TIMEOUT_MS);
  try {
    const { code, stdout, stderr } = await new Deno.Command("git", {
      args: [...GIT_SAFE_CONFIG, ...args],
      cwd,
      clearEnv: true,
      env: gitChildEnv(),
      signal: ac.signal,
      stdin: "null",
    }).output();
    if (!okCodes.includes(code)) {
      const error = ac.signal.aborted
        ? `git ${args[0]} timed out after ${GIT_DIFF_TIMEOUT_MS}ms`
        : new TextDecoder().decode(stderr).trim() || `git ${args[0]} exited ${code}`;
      return { ok: false, error };
    }
    return { ok: true, out: new TextDecoder().decode(stdout) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  } finally {
    clearTimeout(timer);
  }
}

async function pathExists(cwd: string, p: string): Promise<boolean> {
  try {
    await Deno.lstat(p.startsWith("/") ? p : `${cwd}/${p}`);
    return true;
  } catch {
    return false;
  }
}

async function gitDiffForPaths(cwd: string, paths: string[]): Promise<{ ok: true; diff: string } | { ok: false; error: string }> {
  // Which recorded paths git already knows about. One child, and its failure
  // doubles as the "is this even a repo" probe.
  const listed = await runGit(cwd, ["ls-files", "-z", "--", ...paths]);
  if (!listed.ok) {
    console.error(`agents: git ls-files failed in ${cwd}: ${listed.error}`);
    return { ok: false, error: listed.error };
  }
  const tracked = new Set(listed.out.split("\0").filter((p) => p.length > 0));
  const trackedPaths = paths.filter((p) => tracked.has(p));
  const untracked: string[] = [];
  for (const p of paths) {
    // A path neither tracked nor on disk (deleted outright, or a workspace
    // that never held it) contributes nothing — `--no-index` errors on it.
    if (!tracked.has(p) && await pathExists(cwd, p)) untracked.push(p);
  }
  // Every recorded path is invisible here: almost always a workspace/root
  // mismatch, never "the turn changed nothing". Reported as "couldn't look"
  // so it cannot be read as a clean turn (see the route's three shapes).
  if (trackedPaths.length === 0 && untracked.length === 0) {
    return {
      ok: false,
      error: `none of this turn's ${paths.length} touched path(s) are tracked by, or present in, ${cwd}`,
    };
  }

  const parts: string[] = [];
  if (trackedPaths.length > 0) {
    // `diff HEAD`, not bare `diff`: staged changes are as much this turn's
    // work as unstaged ones, and bare `diff` shows neither for a file the
    // coder created and added. Strictly read-only — no `git add -N`.
    const hasHead = (await runGit(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"])).ok;
    // A repo with no commits has no HEAD to diff against: compare index and
    // worktree separately instead, the same pair devx's git.rs joins.
    const forms = hasHead ? [["diff", ...GIT_DIFF_FLAGS, "HEAD"]] : [["diff", ...GIT_DIFF_FLAGS, "--cached"], ["diff", ...GIT_DIFF_FLAGS]];
    for (const form of forms) {
      const r = await runGit(cwd, [...form, "--", ...trackedPaths]);
      if (!r.ok) {
        console.error(`agents: git diff failed in ${cwd}: ${r.error}`);
        return { ok: false, error: r.error };
      }
      if (r.out) parts.push(r.out);
    }
  }
  for (const p of untracked) {
    // The read-only stand-in for `git add -N` + diff: /dev/null against the
    // file produces a real new-file diff without touching the index.
    const r = await runGit(cwd, ["diff", ...GIT_DIFF_FLAGS, "--no-index", "--", "/dev/null", p], [0, 1]);
    if (!r.ok) {
      console.error(`agents: git diff --no-index failed for ${p} in ${cwd}: ${r.error}`);
      return { ok: false, error: r.error };
    }
    if (r.out) parts.push(r.out);
  }
  return { ok: true, diff: parts.join("") };
}

// Rebuilds prior turns into the ai@6 ModelMessage[] shape streamText
// consumes. Fixes the defect where the model never saw what its own tool
// calls actually did: tool-call/tool-result steps are now replayed back into
// the request messages (assembleHistory), not just the turn's final text,
// and any tool-call left unresolved by an interrupted turn gets a synthetic
// result so the provider never rejects the request (ensureToolResultsPresent).
export async function buildHistory(sessionId: string, store: AgentStore, config: ContextConfig): Promise<ModelMessage[]> {
  const turns = await store.getHistory(sessionId);
  return ensureToolResultsPresent(assembleHistory(turns as TurnRow[], config));
}

// Maps a persisted `agents.steps` row back to the same wire vocabulary
// runner.ts emits live (events.ts), so a stream replay and a live tail are
// indistinguishable to a client. "text" (the final concatenated assistant
// text plus the finishReason it ended with, persisted once per turn — see
// runner.ts's `finally` block) has no live per-delta equivalent in storage,
// so it replays as a single message.completed event (the event eve's own
// client actually reads the final reply off — see events.ts) rather than
// the incremental message.appended deltas eve's live stream would have
// shown; a replaying client never sees those deltas, only the final text.
export function stepToEvent(row: { turn_id: string; kind: string; name: string | null; payload: unknown; usage?: unknown }): unknown {
  const p = (row.payload ?? {}) as Record<string, unknown>;
  const turnId = row.turn_id;
  switch (row.kind) {
    case "tool-call":
      return { type: "actions.requested", data: { turnId, actions: [{ kind: "tool-call", callId: p.toolCallId, toolName: row.name, input: p.input }] } };
    case "client-tool-call":
      return { type: "actions.requested", data: { turnId, actions: [{ kind: "tool-call", callId: p.toolCallId, toolName: row.name, input: p.input, clientOnly: true }] } };
    case "tool-result":
      return { type: "action.result", data: { turnId, ...toolResultData(row.name, p) } };
    case "finish":
      return { type: "turn.completed", data: { turnId, finishReason: p.finishReason, usage: row.usage ?? {} } };
    case "error":
      // `cancelled` (runner.ts's errorPayload) replays a user cancel the way
      // it was published live — see startTurn's catch.
      return { type: "turn.failed", data: { turnId, message: p.message, ...(p.cancelled === true ? { cancelled: true } : {}) } };
    case "user-message":
      // A message steered into the running turn (steer.ts) — same shape as
      // the live event it was published as.
      return { type: "message.steered", data: { turnId, text: p.text } };
    case "text":
      return { type: "message.completed", data: { turnId, message: p.text, finishReason: p.finishReason ?? "stop" } };
    case "custom":
      // ToolContext.emit's persisted step (runner.ts's toolEmit) — the
      // payload IS the data a tool passed to emit(name, data), not
      // necessarily an object, so read `row.payload` raw rather than the
      // `p` fallback above (which coerces null to `{}`, wrong for a tool
      // that legitimately emitted `null`/a primitive/an array).
      return { type: "tool.event", data: { name: row.name, payload: row.payload } };
    default:
      // "model" / "approval-request" steps are not currently persisted by
      // runner.ts — fall back to a passthrough so an unexpected kind is
      // still visible on the stream rather than silently dropped.
      return { type: row.kind, data: { turnId, name: row.name, ...p } };
  }
}

type PersistedStep = Parameters<typeof stepToEvent>[0];

export const CROSS_WORKER_POLL_MS = 500;
// A turn that ended this recently is the one a just-attaching eve client is
// waiting for (it POSTs, then opens /stream). Anything older was already read
// by whoever attached, so re-sending it would only hand a re-attaching relay a
// stale turn boundary.
export const CROSS_WORKER_GRACE_MS = 30_000;

// publish() reaches only the subscribers of the worker that ran the turn, and
// session.waiting / session.failed are never persisted. The edge runtime can
// boot more than one worker for an agent's servicePath, so a /stream request
// served by a different worker than the turn's sees nothing live, replay has
// no boundary event, and an eve client (t.send(), MessageResponse.result())
// waits forever. Until a live event shows this worker runs the turn, poll the
// DB and send the awaited turn's persisted events plus the boundary that live
// delivery would have sent.
//
// `turnId` (the stream route's ?turnId=, the id a session route returned for
// the message just sent) names the awaited turn outright. Without it the
// awaited turn is whichever is latest at attach time — and a client that
// attaches before its own turn's row exists would be handed the PREVIOUS
// turn's boundary. With it, the poll waits for that turn's row to appear. The
// boundary events carry the awaited turn's id so a client can check they are
// about its turn (live session.waiting/session.failed carry none — see
// channels/delivery.ts for why).
async function startCrossWorkerFallback(opts: {
  store: Pick<AgentStore, "listEvents" | "getLatestTurn">;
  sessionId: string;
  startIndex: number;
  allRows: PersistedStep[];
  controller: ReadableStreamDefaultController<Uint8Array>;
  turnId?: string;
}): Promise<(() => void) | undefined> {
  const { store, sessionId, startIndex, allRows, controller } = opts;
  const latest = await store.getLatestTurn(sessionId).catch(() => null);
  if (!opts.turnId || latest?.id === opts.turnId) {
    if (!latest) return undefined;
    const recent = latest.finishedAt !== null && Date.now() - latest.finishedAt.getTime() < CROSS_WORKER_GRACE_MS;
    if (latest.status !== "running" && !recent) return undefined;
  }

  const awaited = opts.turnId ?? latest!.id;
  const sent = new Set<number>();
  allRows.forEach((_, i) => { if (i >= startIndex) sent.add(i); });
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    stopped = true;
    if (timer !== undefined) clearInterval(timer);
  };
  const tick = async () => {
    if (stopped) return;
    try {
      const turn = await store.getLatestTurn(sessionId);
      if (stopped || !turn || turn.id !== awaited || turn.status === "running") return;
      const rows = await store.listEvents(sessionId);
      if (stopped) return;
      rows.forEach((row, i) => {
        if (row.turn_id === awaited && !sent.has(i)) {
          controller.enqueue(ndjsonEncode(stepToEvent(row)));
          sent.add(i);
        }
      });
      // A cancelled turn leaves the session waiting, not failed (startTurn's
      // catch publishes the same live).
      const failure = rows.find((r) =>
        r.turn_id === awaited && r.kind === "error" &&
        (r.payload as { cancelled?: unknown } | null)?.cancelled !== true
      );
      controller.enqueue(ndjsonEncode(failure
        ? { type: "session.failed", data: { sessionId, turnId: awaited, message: String((failure.payload as { message?: unknown } | null)?.message ?? "turn failed") } }
        : { type: "session.waiting", data: { wait: "next-user-message", turnId: awaited } }));
      stop();
    } catch {
      // A closed stream or a transient DB error; the next tick retries.
    }
  };
  timer = setInterval(tick, CROSS_WORKER_POLL_MS);
  void tick();
  return stop;
}

// Per-request context for the agent's resolveModel/buildInstructions hooks —
// built fresh on every call, never cached. `userId` must come from the caller's
// x-user-id-derived value only (never metadata, which is client-supplied
// request payload) — see createHandler's createdBy.
function buildHookCtx(deps: Deps, sessionId: string, metadata: unknown, bearerToken: string | undefined, userId: string | undefined): HookCtx {
  return {
    sessionId, bearerToken, userId, metadata,
    // OAuth broker principal: a native session's end-user principal IS
    // its x-user-id. A channel session (no x-user-id) leaves this undefined, so
    // a user-scoped oauth connection fails closed (principal_required) until the
    // channel principal is threaded here — see the report's follow-up note.
    principal: userId ? { principalType: "user", principalId: userId } : undefined,
    env: deps.env ?? defaultEnv,
    sql: deps.sql ?? unconfiguredSql,
    // Same `tool.event` wire shape as toolEmit (see runner.ts) so a hook
    // failure rides the same channel a subscriber already listens on.
    emit: (name, data) => publish(sessionId, { type: "tool.event", data: { name, payload: data } }),
  };
}

// The connection-provider opts for a turn: the OAuth broker deps
// when configured, so kind:"oauth" connections resolve/park tokens. Built fresh
// per call; undefined when no broker is wired (oauth connections then skip).
function connectionOptsFor(deps: Deps) {
  return deps.oauth ? { oauth: deps.oauth } : undefined;
}

// Used both as the lazy-reap cutoff below (startTurn, fired on-message) and,
// re-exported, as the periodic sweep's cutoff (service/index.ts wires
// service/sweep.ts's startStaleTurnSweep with this same constant). A session
// nobody messages again after it gets stuck would never hit the lazy path
// below; the sweep is what actually recovers it — see sweep.ts's header.
//
// Defined in ./turn-lifetime.ts so plugin/agents.ts can size the worker's
// lifetime to it without importing this module's graph (`ai`, loader, runner).
// Re-exported here because existing callers import it from handler.ts.
export { HEARTBEAT_STALE_MS, STALE_TURN_MS } from "./turn-lifetime.ts";
import { HEARTBEAT_STALE_MS, STALE_TURN_MS } from "./turn-lifetime.ts";
import { startTurnHeartbeat } from "./heartbeat.ts";
import { abortTurn, clearTurnAbort, isUserCancel, registerTurnAbort, TURN_CANCEL_REASON, TURN_CANCELLED_ERROR } from "./aborts.ts";
import { notifyReaped } from "./reap-notify.ts";

// A turn's `message` column (and the follow-up queue) both want a plain
// string; non-string messages (only possible on the native /eve/v1/session
// routes, which accept arbitrary JSON) are stringified the same way
// runner.ts's own userContent conversion does.
const asText = (m: unknown): string => typeof m === "string" ? m : JSON.stringify(m);

// Everything a turn needs beyond (deps, sessionId, message), as a NAMED
// object rather than a positional tail. It used to be nine positional
// parameters, and the cost of that was a real, shipped defect: the child
// call site passed `undefined` for metadata/bearerToken/userId simply by
// stopping early, so every delegated turn on an agent whose resolveModel
// requires an authenticated user died at model resolution. A caller can no
// longer under-supply by accident — it has to name what it is omitting.
export interface StartTurnOpts {
  // Caller-supplied JSON on the session routes (`body.metadata`); the
  // filterTools/buildInstructions hooks read it, so a CHILD turn must be
  // given the parent's or the child is filtered under a different (empty)
  // mode than the session it belongs to.
  metadata?: unknown;
  bearerToken?: string;
  userId?: string;
  onTurnCreated?: (turnId: string) => void;
  // Set only by a child session's very first turn (see spawn.ts's
  // spawnChild / createSpawnCapabilities' startChildTurn below) — the
  // parent's forked history slice, seeded directly since a brand-new child
  // session has no persisted turns of its own for buildHistory to assemble
  // from.
  seedHistory?: ModelMessage[];
  // Set ONLY by deliverChildResult's own `wake` call and by the
  // drain-and-chain tail below — the id of the child whose completion is
  // starting this turn. Deliberately a dedicated field, never smuggled
  // inside `metadata`: on the session routes, `metadata` is `body.metadata`,
  // caller-supplied JSON. A wake marker keyed off metadata would let any
  // external caller send `{"metadata":{"wokenBy":"x"}}` and have their own,
  // human-started turn silently treated as wake-started — skipping
  // resetConsecutiveWakes and walking a session toward
  // MAX_CONSECUTIVE_WAKES with nothing in the logs to explain why its
  // fan-outs went quiet. Keying the reset decision off a field no route
  // ever forwards from request input makes that structurally impossible
  // regardless of how many ingress points exist now or are added later —
  // stripping a reserved key from client metadata at each route would need
  // every current AND future ingress point to remember to do it; this
  // doesn't.
  wokenByChildId?: string;
  // The id the turn row gets if this message starts one — reserved by the
  // session routes so they can hand it back before the row exists (see
  // TurnStart). Unset, the database picks the id.
  turnId?: string;
}

// What happened to the message startTurn was given, as soon as that is
// decided — which is long before the turn ends, and before the turn row even
// exists (a pre-turn compaction can take a whole model call). The session
// routes return it so a client can tell ITS turn's events from an earlier
// turn's: a stream attached from a cursor that lags the server's event index
// replays the previous turn's message.completed/turn.completed, and a client
// that takes the first terminal event it sees returns the previous turn's
// reply while the new turn is still running.
//
//   started     — the message drives a new turn whose id is `turnId` (the id
//                 reserved via StartTurnOpts.turnId when one was given).
//   queued      — a turn was already running; the message waits in the
//                 follow-up queue, which that turn's next step may steer in
//                 or a turn chained after it will run.
//   not-started — neither: the queue write failed or the turn was refused.
export type TurnStart =
  | { status: "started"; turnId?: string }
  | { status: "queued"; runningTurnId: string }
  | { status: "not-started" };

function startTurn(
  deps: Deps,
  sessionId: string,
  message: unknown,
  opts: StartTurnOpts = {},
): Promise<TurnStart> {
  const { metadata, bearerToken, userId, onTurnCreated, seedHistory, wokenByChildId, turnId: reservedTurnId } = opts;
  // First call wins; every exit of the IIFE below settles it at the latest
  // when the IIFE ends (the .finally), so the promise never hangs.
  let settle!: (start: TurnStart) => void;
  const decided = new Promise<TurnStart>((resolve) => { settle = resolve; });
  // Fire and forget: the turn streams via publish(); errors land as error
  // events + failed turn status, never as unhandled rejections.
  (async () => {
    // "One turn at a time per session". 43 of 263 real turns (16%) started
    // while the previous turn on the same session was still running — in one
    // case two turns drove the same coding-agent chat 22s apart with
    // contradictory instructions, and the coder acted on the wrong one. A
    // message that arrives while a turn is still running is queued instead of
    // started as a second, concurrent turn; startTurn is the single choke point
    // every caller (channel adapters via layer.ts's send(), and native
    // /eve/v1/session[/:id]) goes through, so this check covers all of them.
    //
    // Not airtight: the window between this getRunningTurn read and the
    // addTurn write below is check-then-act, not a DB-level lock, and it is
    // NOT millisecond-scale. Awaited between the two: takeFollowUps,
    // getHistory, getLastTurnUsage, and — whenever the session is over the
    // compaction threshold — a whole generateText summarization call plus
    // the addStep that persists its checkpoint and a second getHistory to
    // re-read it. So the window spans several network round trips on an
    // ordinary turn and a full model call on a compacting one; it has grown
    // since this comment was first written, not shrunk. A webhook
    // redelivery or a genuine double-submit landing in that window can still
    // both pass the check — which is why this is no longer the only defense:
    // idx_agents_turns_one_running_per_session (V9__orchestration.sql) is a
    // partial unique index on agents.turns(session_id) WHERE status =
    // 'running', so a loser of that race is rejected at the database. This
    // check stays as the primary, cheap path (it QUEUES the message, which is
    // the behaviour we actually want) and the index is the backstop; the
    // addTurn call further down requeues whatever it was handed if the index
    // rejects it, so a loser never drops its message.
    let running = await deps.store.getRunningTurn(sessionId);
    if (running) {
      // Lazy reaping, not a scheduler — this repo has none to invent into.
      // Serialization means a turn stuck `running` forever (a worker
      // crash/redeploy mid-turn — the same 21-turn defect reapStaleTurns
      // exists for) now wedges every LATER message on that session too, not
      // just races one. Rather than adding a scheduler, reap on the way in:
      // if the running turn is actually stale, this marks it failed and
      // clears it, so the message below proceeds as a normal turn instead of
      // being queued behind a zombie forever. A genuinely live turn is
      // untouched (the cutoff only matches turns older than it) and falls
      // through to the queue exactly as before.
      //
      // This runs on EVERY message that lands on a busy session, so a
      // transient reap/re-read failure here is a real failure mode, not
      // hypothetical. It must not escape to the outer
      // "turn crashed" catch below (no turn was ever created on this path —
      // same reasoning as the queueFollowUp catch a few lines down) and it
      // must not silently drop the incoming message either. Degrade to the
      // safe assumption instead: keep treating the session as busy (the
      // `running` value already read above), log distinctly, and fall
      // through to the queue branch so the message still gets queued and
      // still gets acknowledged.
      try {
        const reaped = await deps.store.reapStaleTurns(sessionId, STALE_TURN_MS, HEARTBEAT_STALE_MS);
        running = await deps.store.getRunningTurn(sessionId);
        // The lazy path used to reap in total silence: the turn just vanished,
        // and the human — who had already been waiting on it — got no hint
        // that anything had gone wrong or that their message was now driving a
        // fresh turn. publish() cannot carry this: no delivery is registered
        // for THIS message's turn yet (registerForTurn runs after addTurn,
        // further down), so the event would go to no subscriber.
        if (reaped.length > 0) {
          await notifyReapedForSession(deps, sessionId, reaped);
          // 2026-08-27 orchestration task 13: the reaped SESSION might itself
          // be a DETACHED CHILD whose PARENT is waiting to hear about it —
          // reapStaleTurns only flips a DB row, it has no route to
          // deliverChildResult on its own. Safe to call unconditionally:
          // deliverChildResult no-ops for a top-level or blocking session
          // (its own getSession/detached check), and is itself idempotent
          // per child (see its Invariant 5) — a race against this same
          // child's turn finishing on its own cannot double-deliver.
          await deliverChildResult(buildDeliverDeps(deps), sessionId, {
            error: ABANDONED_CHILD_ERROR,
          }).catch((e) =>
            console.error(`agents: deliverChildResult failed after reaping session ${sessionId}:`, e)
          );
        }
      } catch (e) {
        console.error(`agents: stale-turn reap failed for session ${sessionId} (treating session as busy):`, e);
      }
    }
    if (running) {
      // A pending approval gate keeps its turn `status='running'` for the whole
      // approval poll (up to 30 minutes). A QUALIFIED reply to that gate — e.g.
      // "yes but first explain why the chunk count is wrong" — is not a bare
      // yes/no, so matchGateText correctly returns null (see gate-text.ts) and
      // a pre-checking caller (discord.ts's tryResolveGate) falls through to
      // here with the gate STILL pending. Queueing that reply behind the very
      // gate it answers stalls the thread for the rest of the poll, with
      // neither side able to move — the human is waiting on the queued reply to
      // be seen, and the running turn is waiting on a click that will never
      // come because the human already replied in words. Deny the pending gate
      // so the parked awaitApproval returns immediately and the coder revises.
      // The reply is queued FIRST, before the denial: the denied gate lets the
      // running turn go on to its next step at once, and that step's steering
      // drain (steer.ts) takes the reply straight into the same turn — the
      // reply reaches the coder's revision at its next step rather than
      // waiting for the turn to end. Denying first would race that drain and
      // could let the step run without it. This matches the skill's existing
      // "Deny -> relay the team's changes, have the coder revise, gate again"
      // semantics (facilitate-coding-task.md).
      //
      // Deliberately narrow: only a gate the incoming text does NOT already
      // match is denied here. A caller that never pre-checks the gate (only
      // discord.ts does today) can still land here with matching text (e.g.
      // a bare "approve" on a channel with no pre-check) — that text is left
      // for the existing queue/fold path exactly as before; this fix does
      // not add gate resolution for callers that opted out of it.
      //
      // asText(message) here is the message the channel adapter actually
      // composed — for Discord (the only
      // adapter that reaches this path) that's always a `<discord_context>`
      // block plus the human's words (adapters/discord.ts's sendToThread),
      // so matchGateText(asText(message), ...) is essentially ALWAYS null —
      // decision or not. Denying on that alone turned any thread chatter
      // ("fyi @alice is out today", a stray emoji) into an auto-deny.
      // looksLikeGateResponse (gate-text.ts) strips the composed wrapper and
      // asks the narrower question: do the human's actual words look like
      // they're answering the gate at all? Only deny when BOTH hold: the
      // composed text isn't a clean resolution (matchGateText -> null) AND
      // the underlying words plausibly are about the gate.
      try {
        // A wake that lost to a running turn puts its text back WITH its
        // origin, so the turn that eventually drains it knows this particular
        // row is a child's result and not somebody asking for something. The
        // origin travels on the row itself (V10), so "if you can see the
        // result, you can see why it is here" is true by construction rather
        // than by getting two writes in the right order.
        await deps.store.queueFollowUp(sessionId, asText(message), wokenByChildId);
      } catch (e) {
        // Distinct from the "turn crashed" catch below: no turn was ever
        // created on this path, so that wording would misdescribe a queue
        // write failure as a turn failure. The gate is left pending: denying
        // it for a reply that was lost would leave the turn revising with no
        // instruction, where a pending gate can still be answered.
        console.error(`agents: follow-up queue write failed for session ${sessionId} (message dropped):`, e);
        settle({ status: "not-started" });
        return;
      }
      let deniedPendingGate = false;
      try {
        const pending = await deps.store.getSinglePendingApproval(sessionId);
        if (
          pending && matchGateText(asText(message), pending.options) === null &&
          looksLikeGateResponse(asText(message), pending.options)
        ) {
          const resolved = await resolveApprovalDecision(
            deps.store,
            sessionId,
            { requestId: pending.requestId, decision: "deny" },
            { plugin: deps.plugin, agentName: deps.agentName, userId, escalate: resolveEscalate(deps) },
          );
          deniedPendingGate = resolved.ok;
        }
      } catch (e) {
        // Never let a pending-gate check failure escape to the outer "turn
        // crashed" catch (no turn was created/touched on this path) — degrade
        // to "queued without resolving", same posture as the reap-failure
        // branch above.
        console.error(`agents: pending-gate check failed for session ${sessionId} (queued without resolving):`, e);
      }
      // Queued messages previously vanished with no acknowledgement until
      // the next turn happened to fold them in. message.queued is a
      // turn-agnostic trex extension to the event
      // vocabulary (same pattern as session.waiting/session.failed in
      // events.ts — live-only, not persisted/replayed) so it reaches
      // whichever channel delivery subscription is already live for this
      // session's running turn (delivery.ts passes through any event with
      // no turnId to every active subscriber). The Discord adapter turns
      // it into a one-line reply (see discord.ts's builtinEvents) rather
      // than a message reaction, since the original Discord message id
      // isn't threaded through session state to react to. `deniedPendingGate`
      // lets that ack say what actually happened instead of always
      // implying the ball is still in the running turn's court.
      publish(sessionId, { type: "message.queued", data: { text: asText(message), deniedPendingGate } });
      // Settled last, so a caller that gets the answer sees the gate already
      // decided as well.
      settle({ status: "queued", runningTurnId: running.id });
      return;
    }

    // THE WAKE BUDGET, and the one place it is accounted. It counts TURNS
    // this session ran because a child completed rather than because anyone
    // asked — "how far the system has run without anyone asking it to". This
    // is the only point at which such a turn is created, so it is the only
    // point that may charge for one.
    //
    // Deliberately NOT per delivered result. Three children draining into one
    // chained turn are one turn, one model call, one unit — charging three
    // would make a canonical eight-way fan-out consume 80% of the budget
    // inside a single human-requested turn, and two rounds under one human
    // request would exhaust it, after which a child completing on an idle
    // parent is silently not delivered until a human speaks again. Likewise a
    // result that `makePrepareStep` injects into an already-running turn
    // between steps costs no turn, no model call and no billing, so it must
    // cost no budget.
    //
    // `wokenByChildId` covers both shapes of child-caused turn: a wake
    // (deliverChildResult's own `wake` call) and a chain (the drain-and-chain
    // tail below, which learns it from the origin recorded on the followup
    // rows it drained). It
    // is a dedicated parameter rather than anything in `metadata` —
    // `metadata` is client-supplied on the session routes (`body.metadata`),
    // so keying off it would let an external caller's own
    // `{"metadata":{"wokenBy":"..."}}` pass their own turn off as
    // child-caused, skipping the reset and walking a session toward the cap
    // with nothing in the logs to explain why its fan-outs went quiet.
    if (wokenByChildId) {
      // A failed bump must not fail the turn over bookkeeping, but it must
      // also not silently uncap the loop: degrade to "charged, not capped"
      // (0) and log, rather than guessing a number that could refuse a
      // legitimate turn.
      const wakes = await deps.store.bumpConsecutiveWakes(sessionId).catch((e) => {
        console.error(`agents: bumpConsecutiveWakes failed for session ${sessionId} (continuing uncapped):`, e);
        return 0;
      });
      if (wakes >= MAX_CONSECUTIVE_WAKES) {
        console.warn(
          `agents: refusing to run a child-caused turn on session ${sessionId} (woken by child ${wokenByChildId}) — ` +
            `${wakes} consecutive child-caused turns reached MAX_CONSECUTIVE_WAKES (${MAX_CONSECUTIVE_WAKES}). ` +
            `The results are queued and ride the next time something else (a human, a channel) messages this session.`,
        );
        // Both child-caused callers hand over text they have ALREADY drained
        // out of the queue, so refusing means putting it back — the same
        // obligation the turn-start guard below has. It goes back WITH its
        // origin: this is still a child's result, and the row must keep
        // saying so however many times it is requeued.
        await deps.store.queueFollowUp(sessionId, asText(message), wokenByChildId).catch((e) =>
          console.error(`agents: requeue after refusing a capped wake failed for session ${sessionId}:`, e)
        );
        return;
      }
    } else {
      // Reset on every turn NOT caused by a child, so a session legitimately
      // woken many times over a long life, with real messages in between,
      // never creeps toward the cap. Best-effort, same posture as the other
      // non-critical bookkeeping here.
      await deps.store.resetConsecutiveWakes(sessionId).catch((e) =>
        console.error(`agents: resetConsecutiveWakes failed for session ${sessionId} (continuing):`, e)
      );
    }

    // Built once, up front, so both the pre-turn compaction call below and
    // the real turn's runTurn call (further down) share the same per-request
    // hookCtx — resolveModel/buildInstructions hooks are meant to be called
    // fresh per REQUEST, not per model resolution within it. Synchronous, and
    // deliberately OUTSIDE the requeue guard below: it touches no queue.
    const hookCtx = buildHookCtx(deps, sessionId, metadata, bearerToken, userId);
    // Decided: this message starts a turn. Settled here rather than at addTurn
    // so a caller is not held up by the pre-turn work below (a compaction is a
    // whole model call). If that work fails, the message is requeued and no
    // row with this id is ever written — the turn a later message chains runs
    // it instead, under its own id.
    settle({ status: "started", ...(reservedTurnId ? { turnId: reservedTurnId } : {}) });

    // THE REQUEUE GUARD, and everything it has to cover.
    //
    // From the drain below to addTurn further down, the text driving this turn
    // exists in exactly one place: this function's local variables. It has
    // been DELETED from agents.turn_followups (takeFollowUps is a
    // DELETE...RETURNING) and no turn row holds it yet — and on a wake it was
    // drained even earlier, by deliverChildResult, which hands it straight in
    // as `message`. Anything that throws in between destroys it outright: the
    // outer fire-and-forget catch merely logs "turn crashed", and a child's
    // entire result, or a human's queued instruction, is gone with no turn,
    // no queue row and no event to say so.
    //
    // An earlier fix wrapped only addTurn, which is the LIKELIEST thrower
    // (V9's one-running-turn index rejects a waker that lost the
    // check-then-act race) but nowhere near the only one. Between the drain
    // and addTurn sit getHistory, assembleHistory, getLastTurnUsage and
    // maybeCompact — and maybeCompact, on a session over its threshold, makes
    // a whole generateText model call, the single most failure-prone thing in
    // this function. So the guard starts at the drain, not at addTurn, and
    // its catch puts the text back exactly as the addTurn case always did:
    // wake marker first, then the row (see deliverChildResult for why that
    // order is load-bearing).
    //
    // `turnMessage` starts as `message` so that even a takeFollowUps failure
    // — where nothing was folded in, but a wake's own already-drained text is
    // still in hand — requeues what it has instead of dropping it.
    let turn: { id: string; seq: number };
    let turnMessage: unknown = message;
    let history: ModelMessage[] = [];
    // The external engine this turn runs on, or undefined for runner.ts's
    // model loop (service/engine/delegate.ts). Resolved inside the guarded
    // block below so a throwing hook requeues the message like every other
    // pre-turn failure there, rather than destroying it.
    let engine: AgentEngine | undefined;
    // The origin to stamp on the requeued row if this block fails — see where
    // it is computed, just after the drain.
    let requeueOrigin: string | undefined = wokenByChildId;
    try {
      // Fold in anything queued while an earlier turn on this session was
      // running (see above) — it rides along with this turn's message instead
      // of racing it as a separate turn. Ordinary case (nothing queued) is a
      // no-op DB round trip that leaves `message` untouched.
      //
      // `queued` items arrived and were queued BEFORE this call's `message`
      // (they were queued behind a
      // turn that has since finished or failed; `message` is what just
      // triggered THIS startTurn call, chronologically after all of them) —
      // store.ts's takeFollowUps docstring promises "in the order they
      // arrived", so they must lead, not trail.
      const queued = await deps.store.takeFollowUps(sessionId);
      turnMessage = queued.length > 0
        ? [...queued.map((q) => q.message), asText(message)].join("\n\n")
        : message;
      // Whatever origins those rows carried are folded into THIS turn's
      // message, so if this turn has to put the text back (the catch below),
      // it must hand back an origin too or a child's result silently becomes
      // an anonymous one. `wokenByChildId` — this turn's own reason for
      // existing — takes precedence; a drained row's origin covers the case
      // where an EXTERNAL message folded in a child's queued result.
      requeueOrigin = wokenByChildId ?? queued.find((q) => q.originChildSessionId)?.originChildSessionId ?? undefined;

      // Pre-turn compaction (task 12; see compact.ts's maybeCompact for the
      // full rationale). Compaction inside a running turn is separate — see
      // context/midturn.ts, wired into runner.ts's prepareStep — and leaves a
      // mid-turn checkpoint that history.ts replays from. Cheap no-op on the common case: an empty or
      // comfortably-under-budget session short-circuits inside maybeCompact
      // without ever calling a model.
      // Resolved BEFORE the compaction block, not at the run call below,
      // because it decides whether that block runs at all.
      engine = await resolveEngineForTurn(deps.agent, hookCtx);
      const priorTurns = (await deps.store.getHistory(sessionId)) as TurnRow[];
      // Assembled ONCE and reused as this turn's `history` on the common path.
      // The compaction check needs the assembled messages anyway (to size the
      // estimate fallback and the tokensBefore/tokensAfter payload), and the
      // turn needs exactly the same messages — running getHistory +
      // assembleHistory + ensureToolResultsPresent twice per turn bought
      // nothing. Only a compaction that actually persisted a checkpoint makes
      // this stale, and that path re-fetches below.
      history = ensureToolResultsPresent(
        assembleHistory(priorTurns, deps.agent.config.context),
      );
      // A brand-new child session has no persisted turns of its own (priorTurns
      // is always [] here), so this can never clobber a session's real history.
      if (seedHistory && seedHistory.length > 0) history = seedHistory;
      let compacted = false;
      // NOT for a delegated turn. The engine keeps its own transcript and is
      // never handed `history` (DelegatedTurnOpts has no such field), so
      // summarizing it would shorten something nothing reads — and it would
      // do so through resolveModel, which a sidecar account has no model
      // credentials for, leaving maybeCompact's catch to silently drop the
      // oldest turns from eve's own record of the session instead.
      if (!engine && priorTurns.length > 0) {
        const priorMsgs = history;
        const lastUsage = await deps.store.getLastTurnUsage(sessionId).catch((e) => {
          console.error(`agents: getLastTurnUsage failed for session ${sessionId} (falling back to an estimate):`, e);
          return null;
        });
        // parseModelString throws on anything not "provider/model-id" shaped.
        // This whole pre-turn block runs before addTurn, with no enclosing
        // try/catch of its own — it's covered only by the outer fire-and-forget
        // IIFE's `.catch(... "turn crashed" ...)`, which produces no
        // turn.failed/session.failed (see that catch's own comment below), so
        // a malformed static config.model would silently hang every /stream
        // reader on this session instead of failing the turn gracefully the
        // way it used to inside runTurn. Degrade to "" (same as the
        // config.model-absent case) — resolveContextWindow("") falls back to
        // the conservative FALLBACK_CONTEXT_WINDOW — and log it so it's
        // diagnosable.
        let modelId = "";
        try {
          if (deps.agent.config.model) modelId = parseModelString(deps.agent.config.model).modelId;
        } catch (e) {
          console.error(
            `agents: could not parse agent model "${deps.agent.config.model}" for session ${sessionId} (using the conservative fallback context window):`,
            e,
          );
        }
        // The system-prompt + tool-schema term the estimate fallback was
        // missing. maybeCompact applies it to the estimate only (the observed
        // count already includes both); it is computed unconditionally anyway
        // because the tokensAfter figure below is always an estimate and so
        // always needs it, and a before/after pair measured two different ways
        // is not a pair.
        //
        // Every input here is already resolved, in memory, and synchronous:
        // buildSystemPrompt is string concatenation over agent.instructions +
        // agent.skills + metadata, agent.tools was populated at load time, and
        // partitionTools is a single pass. NOTHING is awaited, deliberately —
        // this block sits inside the check-then-act window documented at the
        // getRunningTurn read above, and that window must not grow again. The
        // cost of that constraint is a floor rather than an exact figure
        // (see estimatePrefixTokens): a buildInstructions hook's output and the
        // dynamic/connection/built-in tools are all behind an await and stay
        // uncounted. Under-counting by less is the whole improvement here;
        // under-counting by nothing would cost a wider race.
        const prefixTokens = estimatePrefixTokens(
          buildSystemPrompt(deps.agent, metadata),
          // Deferred tools are withheld from the request unless activated, so
          // the core partition is what actually ships. `activated` is passed
          // empty rather than read: getActivatedTools is an awaited round trip
          // (it happens after addTurn, below) and pulling it up here to sharpen
          // an estimate is exactly the widening this comment rules out.
          partitionTools(deps.agent.tools, [], deps.agent.config.context.deferredTools).core,
        );
        const outcome = await maybeCompact({
          turns: priorTurns,
          msgs: priorMsgs,
          config: deps.agent.config.context,
          modelId,
          observedInputTokens: lastUsage?.inputTokens,
          prefixTokens,
          // Model resolution happens lazily, INSIDE callModel: a throw here
          // (a rejecting resolveModel hook, no credentials, a provider error)
          // rejects summarize() the exact same way a 502 mid-call would, which
          // maybeCompact's own catch turns into the drop-oldest-turns
          // fallback — so a broken model can never prevent that fallback from
          // still reclaiming budget, and (requirement 5) can never fail the
          // turn itself either.
          // Retried on 429/5xx/connection failure (service/retry.ts) BEFORE
          // maybeCompact's catch ever sees the error. This call site needs it
          // more than the turn loop does, not less: its failure mode is
          // silent. maybeCompact treats any throw as "summarizer unavailable"
          // and drops the oldest turns instead — so without a retry, a single
          // rate-limit blip permanently costs the user history that a summary
          // would have preserved, and all they see is a warning after the
          // fact. Model resolution stays INSIDE the retried function so a
          // transient credential-broker failure is retried too; a terminal one
          // still falls through to the drop fallback exactly as before.
          callModel: (req) =>
            withModelRetry(async () => {
              const model = deps.model ?? await resolveModelForTurn(deps.agent.config, hookCtx);
              const { text } = await generateText({
                model,
                system: req.system,
                messages: req.messages as any,
                maxOutputTokens: deps.agent.config.maxOutputTokens,
              });
              return text;
            }, {
              // Turn-agnostic: compaction runs before addTurn, so there is no
              // turnId to attach yet (see events.ts's model.retrying).
              onRetry: retryEmitter((e) => publish(sessionId, e), { phase: "compaction" }),
              // A SMALLER budget than the turn loop's, on purpose: this call
              // sits before addTurn, so its backoff is turn-start latency the
              // user waits through — and unlike the turn loop it has a
              // fallback that reaches a usable outcome immediately. See the
              // constants' own comment in retry.ts.
              maxAttempts: COMPACTION_MAX_ATTEMPTS,
              maxDelayMs: COMPACTION_MAX_RETRY_DELAY_MS,
              sleep: deps.retrySleep,
            }),
          // The spec's error table requires a warning EVENT when summarization
          // fails, not just a log line: the drop fallback silently discards
          // turns the summary would have preserved, and the user is the only
          // one who can supply that context again. Published on the session
          // stream even though no turn exists yet (compaction is pre-turn) —
          // context.compacted is turn-agnostic for exactly this reason.
          emit: (e) => publish(sessionId, e),
          onCompact: deps.agent.config.onCompact,
          hookCtx,
        });
        if (outcome.compacted) {
          compacted = true;
          // The compaction step is attached to the LAST turn being replaced
          // (replacedTurnSeqTo), not to the new turn about to be created:
          // history.ts's assembleHistory resumes assembly right after the
          // newest turn carrying a "compaction" step, so attaching it there is
          // what makes the verbatimTurnsAfterCompaction window (the turns
          // AFTER this boundary) survive into the rebuilt history below,
          // instead of being discarded along with the replaced range.
          const boundaryTurn = priorTurns.find((t) => t.seq === outcome.replacedTurnSeqTo);
          if (boundaryTurn?.id) {
            // Both halves of the pair count the fixed prefix: the observed
            // value includes it already, and each estimate adds it explicitly.
            // Without that, tokensAfter measured a strictly smaller thing than
            // tokensBefore and the reported saving was inflated by the prefix.
            const tokensBefore = lastUsage?.inputTokens ?? (estimateTokens(JSON.stringify(priorMsgs)) + prefixTokens);
            // Local reconstruction of what assembleHistory will produce once
            // the step below is persisted and re-fetched — purely to size
            // tokensAfter for the payload; the actual `history` used to drive
            // this turn still comes from the real re-fetch further down.
            const keptTurns = priorTurns.slice(priorTurns.indexOf(boundaryTurn) + 1);
            const keptMsgs = ensureToolResultsPresent(assembleHistory(keptTurns, deps.agent.config.context));
            const afterMsgs: ModelMessage[] = outcome.summary
              ? [{ role: "user", content: SUMMARY_PREFIX + outcome.summary }, ...keptMsgs]
              : keptMsgs;
            await deps.store.addStep(
              boundaryTurn.id,
              boundaryTurn.steps.length + 1,
              "compaction",
              null,
              {
                summary: outcome.summary,
                replacedTurnSeqFrom: priorTurns[0].seq,
                replacedTurnSeqTo: outcome.replacedTurnSeqTo,
                tokensBefore,
                tokensAfter: estimateTokens(JSON.stringify(afterMsgs)) + prefixTokens,
              },
            ).catch((e) =>
              console.error(`agents: failed to persist compaction step for session ${sessionId} (continuing without it):`, e)
            );
          } else {
            console.error(
              `agents: compaction outcome had no matching turn for seq ${outcome.replacedTurnSeqTo} on session ${sessionId} — skipping persist`,
            );
          }
        }
      }

      // Re-fetched ONLY when compaction just persisted a checkpoint — that is
      // the single thing that can have invalidated the assembly done above,
      // and it goes through the same buildHistory path every other call uses,
      // so checkpoint-resume logic keeps exactly one implementation
      // (history.ts's assembleHistory). On every other turn the messages
      // assembled above are already exactly right.
      if (compacted) history = await buildHistory(sessionId, deps.store, deps.agent.config.context);
      // The realistic thrower here since V9 is
      // idx_agents_turns_one_running_per_session: a second waker that passed
      // the getRunningTurn check at the top of this function, then lost the
      // race over the several round trips (and, on a compacting session, a
      // whole generateText call) between there and here. The spec's promise
      // for exactly that case is "the unique index serializes; the loser
      // queues its followup" — which the catch below delivers, along with
      // every other way this block can fail.
      // A turn carrying a child's result is marked so (auto-review.ts): auto
      // mode's reviewer must never read a child's output as the user's words.
      // The human messages folded into it are kept apart so they still count;
      // a wake's own `message` is the child's result.
      turn = await deps.store.addTurn(
        sessionId,
        turnMessage,
        stampTurnOrigin(metadata, {
          childAgentId: requeueOrigin,
          userParts: [
            ...queued.filter((q) => !q.originChildSessionId).map((q) => q.message),
            ...(wokenByChildId ? [] : [asText(message)]),
          ],
        }),
        reservedTurnId,
      );
    } catch (e) {
      console.error(
        `agents: could not create a turn for session ${sessionId} (requeueing the message rather than dropping it):`,
        e,
      );
      // The origin rides back on the row with the text (V10), in one write:
      // the turn that beat this one will drain the followup and chain a turn
      // for it, and that chained turn must still be recognised as
      // child-caused, or it resets the wake budget and the runaway guard goes
      // back to being unreachable by exactly the race this branch exists for.
      await deps.store.queueFollowUp(sessionId, asText(turnMessage), requeueOrigin).catch((e2) =>
        console.error(
          `agents: requeue after a failed turn start ALSO failed for session ${sessionId} (message lost):`,
          e2,
        )
      );
      // The budget was charged up front for a turn that did not happen. The
      // requeued text will be drained by a chained turn that charges its own
      // unit, so keeping this one would bill twice for one turn and walk a
      // wide fan-out toward the cap on races alone.
      if (wokenByChildId) {
        await deps.store.refundConsecutiveWake(sessionId).catch((e2) =>
          console.error(`agents: refunding the wake budget failed for session ${sessionId}:`, e2)
        );
      }
      return;
    }
    // What makes agent_stop (a child) and POST .../cancel (any session) an
    // interrupt rather than only an abandonment, for a turn running on THIS
    // worker: the controller is registered under the session id and its
    // signal goes to streamText. Cleared in the `finally` below, which is
    // also what keeps the registry from leaking. See aborts.ts for the
    // per-worker limitation this deliberately does not paper over.
    //
    // Registered the moment the turn row exists — before turn.started and the
    // several reads below. A cancel in that window used to find no controller,
    // mark the row failed in the database and leave the turn running here
    // anyway. Now it aborts this signal, and the turn ends as cancelled as
    // soon as it reaches the model call.
    const abort = registerTurnAbort(sessionId);
    // Surface the freshly-created turn id to the caller (the channel layer uses
    // it to scope its background delivery to THIS turn) BEFORE publishing any
    // event, so a subscriber registered here can't miss the turn's events.
    // Isolated: delivery registration runs synchronous adapter code
    // (buildChannelCtx). A throw there must NEVER abort the turn — otherwise the
    // IIFE unwinds before turn.started/runTurn and the turn dies with no
    // turn.failed/session.failed, hanging every /stream reader. Log and carry on.
    try {
      onTurnCreated?.(turn.id);
    } catch (e) {
      console.error(`agents: channel delivery registration failed for turn ${turn.id}:`, e);
    }
    publish(sessionId, { type: "turn.started", data: { turnId: turn.id, sequence: turn.seq } });
    // Liveness stamp for as long as this turn runs. Without it the only signal
    // that a turn is still alive is `started_at`, so a worker killed mid-turn
    // (crash, redeploy, or the runtime's EarlyDrop at half of workerTimeoutMs)
    // leaves the row `running` and every later message on the session queued
    // behind it until the two-hour started_at cutoff.
    const heartbeat = startTurnHeartbeat(deps.store, turn.id);
    // Built fresh per turn (spawnChild forks THIS turn's parent history at
    // spawn time, and a spawned child's parent_turn_id is this turn's own
    // id — neither is known any earlier in this function). true: this
    // session is durable and gets revisited, so a detached child (Task 9+)
    // can be woken later — see buildSpawnCapabilities' own comment for why
    // /chat passes false here instead.
    const spawn = buildSpawnCapabilities(deps, sessionId, turn.id, true, { metadata, bearerToken, userId });
    // Built once, reused by both the success and failure delivery calls
    // below — see buildDeliverDeps' own comment.
    const deliverDeps = buildDeliverDeps(deps);
    // Runs whatever was queued while this turn ran as the next turn. True when
    // there was something.
    const chainFollowUps = async (): Promise<boolean> => {
      const followUps = await deps.store.takeFollowUps(sessionId);
      if (followUps.length === 0) return false;
      // Was this chain CAUSED by a child completing during this turn?
      // Answered from the rows THIS drain actually took, nothing else.
      // deliverChildResult records the originating child on the row it
      // queues when the parent already has a turn running (it cannot
      // wake one), so a chain that drained any child-caused row is
      // itself child-caused; a chain that drained only human/channel
      // messages is not. Threading it into the chained turn's
      // wokenByChildId is what stops that turn from zeroing
      // consecutive_wakes — without it the runaway guard could never
      // fire at all for the loop it exists to bound: parent wakes,
      // spawns, the child finishes fast, its result is queued rather
      // than woken, the chain resets the counter, forever.
      //
      // This replaces a session-level stamp (V9's
      // pending_wake_child_id) that could only be retired by an
      // external turn STARTING a turn of its own. Under sustained
      // mid-turn traffic that turn never came: every message folded
      // into a chain instead, each chain saw the standing stamp, and a
      // legitimate reset was deferred for an unbounded number of turns.
      // Reading the origin off the drained rows removes the deferral
      // outright — no read, no failure mode, no bookkeeping round trip.
      const wokenBy = followUps.find((f) => f.originChildSessionId)?.originChildSessionId ?? null;
      startTurn(deps, sessionId, followUps.map((f) => f.message).join("\n\n"), {
        metadata: withoutDeliveryId(metadata),
        bearerToken,
        userId,
        onTurnCreated,
        ...(wokenBy ? { wokenByChildId: wokenBy } : {}),
      });
      return true;
    };
    // Read inside the try: a failed read must end the turn like any other
    // failure, not leave it running with its heartbeat still ticking.
    let depth: number | undefined;
    try {
      // Depth, from DURABLE STATE (store.isChildSession), not a value threaded
      // down from spawn time — see toolset.ts's ToolBuildCtx.depth and
      // store.ts's isChildSession for why: a passed parameter would be
      // forgotten by a future spawn call site and lost entirely once a reaped
      // child turn is restarted by a different worker, while parent_session_id
      // cannot drift from the truth. This is what keeps a child structurally
      // unable to spawn its own children (the spec's wake-loop safety
      // argument depends on exactly this). Checked fresh on EVERY turn, not
      // cached: nothing here distinguishes a session's first turn from any
      // later one. A read failure is left to fail the turn (the catch below)
      // rather than guessed in either direction — this table was just written
      // to (addTurn, above) moments ago, and guessing 0 on a blip could let a
      // child spawn a grandchild for the one turn it guessed wrong.
      depth = (await deps.store.isChildSession(sessionId)) ? 1 : 0;
      // Once per turn, not per tool call: buildSdkTools spreads this ctx into
      // every authored tool, and a per-call query would issue one round trip per
      // gated call. Channel binding forces unattended — a channel session has no
      // browser consent UI to answer a gate.
      const channelBound = await deps.store.isChannelBound(sessionId);
      const unattended = channelBound || await deps.store.isUnattended(sessionId);
      // Separate from both: whether anyone can be shown a gate and click it.
      // A relayed session (claw's coder) is neither channel-bound nor
      // unattended, yet has an approver — see approval-policy.ts.
      const approverReachable = await deps.store.isApproverReachable(sessionId);
      const approvalMode = await deps.store.getApprovalMode(sessionId);
      // The cut-over: an engine executes the whole turn on its own loop, so
      // none of runTurn's model/tool wiring applies to it (see delegate.ts).
      if (engine) {
        await runDelegatedTurn({
          agent: deps.agent, engine, sessionId, turnId: turn.id, message: turnMessage, metadata,
          store: deps.store, emit: (e) => publish(sessionId, e), hookCtx,
          abortSignal: abort.signal,
        });
      } else {
        // Task 15: whatever ToolSearch has activated on earlier turns of THIS
        // session, read fresh (never cached) so a tool activated last turn is
        // still visible this turn.
        //
        // NOT caught into "none activated". Step 6 of buildSdkTools WITHHOLDS
        // every deferred tool this does not name, so an empty answer silently
        // NARROWS the turn's tool set - and a session that pre-activated a
        // declared allowlist (see COMPAT.md's allowlist-plus-deferral entry)
        // would then run without the tools it declared and still report a clean
        // result. A failed turn is visible and retryable; a silently narrowed
        // one is not.
        //
        // Inside this try, not beside `depth` above: a throw between
        // turn.started and here escapes to the fire-and-forget IIFE's catch,
        // which publishes no turn.failed and hangs every /stream reader. Here
        // the catch below turns it into a real turn.failed/session.failed.
        // Read only when the agent defers something - for every other agent the
        // value is unused (Step 6 is gated on the same emptiness), which keeps
        // both the round trip and this failure mode off them entirely.
        const activatedTools = deps.agent.config.context.deferredTools.length > 0
          ? await deps.store.getActivatedTools(sessionId)
          : [];
        await runTurn({
          agent: deps.agent, sessionId, turnId: turn.id, history, message: turnMessage, metadata,
          store: deps.store, emit: (e) => publish(sessionId, e),
          model: deps.model, bearerToken, userId, hookCtx,
          plugin: deps.plugin, agentName: deps.agentName,
          connectionOpts: connectionOptsFor(deps),
          activatedTools,
          spawn,
          depth,
          unattended,
          channelBound,
          approverReachable,
          approvalMode,
          escalate: resolveEscalate(deps),
          retrySleep: deps.retrySleep,
          abortSignal: abort.signal,
          abortTurn: (reason) => abort.abort(reason),
        });
      }
      // Fix round 1 (2026-08-27-agent-orchestration, tasks 12-13 review):
      // `finishTurn` is now scoped to `WHERE status = 'running'` and reports
      // whether THIS call actually won that transition. `false` means a reap
      // (the periodic sweep or the lazy on-message reap) already marked this
      // turn `failed` and — because reapStaleTurns' own UPDATE is the same
      // kind of atomic, mutually-exclusive transition — has ALREADY called
      // deliverChildResult for this child. Walking into the follow-up chain
      // or calling deliverChildResult again here would be exactly the
      // stalled-worker resurrection this scoping exists to prevent: a worker
      // that merely stalled past the heartbeat cutoff (not actually died)
      // resurfacing after its turn was already given up on.
      const finished = await deps.store.finishTurn(turn.id, "completed");
      if (finished) {
        // A follow-up may have been queued WHILE this turn ran (the
        // getRunningTurn check above only sees turns that existed before
        // THIS one started). Drain and run it immediately as the next turn —
        // rather than publishing session.waiting and waiting for some future
        // message to arrive and pick it up — so an instruction the user
        // already sent during the busy window is never silently stranded in
        // the queue. Reuses onTurnCreated so a channel's delivery still gets
        // registered for this follow-up turn.
        //
        // TOP-LEVEL ONLY (depth===0). A child has exactly one turn by design
        // (spawn.ts's sendToChild / runner.ts's makePrepareStep both document
        // this as the reason mid-turn delivery exists at all) — chaining a
        // second turn here for a child would silently contradict that
        // whenever an agent_send message lands in the narrow window after
        // the child's last prepareStep call but before this finishTurn: the
        // SAME message would sometimes be read mid-turn (if it arrived
        // earlier) and sometimes start a whole new turn (if it arrived in
        // this window) — different behavior for the same call, decided by
        // timing the caller cannot observe. Gating this on depth makes
        // sendToChild's own contract honest: delivered mid-turn while the
        // child is running, `{delivered:false}` otherwise. Any follow-up
        // still queued for a child at this point is simply never read
        // (documented consequence — see makePrepareStep's own comment).
        if (depth === 0 && await chainFollowUps()) return;
        // This session IS a child (depth===1) and its own work has genuinely
        // ended (no follow-up chain above) — tell its parent. Only meaningful
        // for a DETACHED child; deliverChildResult itself no-ops for a
        // blocking one (spawn.ts's awaitChild reads the result directly).
        // Gated on `depth` (already known, no extra query) rather than always
        // calling deliverChildResult and letting its own getSession check
        // no-op — the overwhelming majority of turns are top-level.
        if (depth === 1) {
          const text = await readChildResultText(deps.store, sessionId).catch((e) => {
            console.error(`agents: could not read child ${sessionId}'s result for delivery to its parent:`, e);
            return "";
          });
          deliverChildResult(deliverDeps, sessionId, { text }).catch((e) =>
            console.error(`agents: deliverChildResult failed for child ${sessionId}:`, e)
          );
        }
        // eve's client (t.send()/MessageResponse.result()) ends its per-turn
        // read on session.waiting/session.completed/session.failed, not
        // turn.completed — see events.ts. We have no multi-turn parking
        // state, so "turn completed" and "session parked, ready for the next
        // message" are the same moment for us.
        publish(sessionId, { type: "session.waiting", data: { wait: "next-user-message" } });
      } else {
        console.error(
          `agents: turn ${turn.id} for session ${sessionId} completed, but was already reaped as abandoned before this could commit — discarding the stale completion (something else already owns this turn's outcome)`,
        );
      }
    } catch (e) {
      // A user cancel (POST .../cancel) ends here too, however the abort
      // surfaced. It is recorded as `failed` with TURN_CANCELLED_ERROR (what
      // history.ts's <turn_aborted> note keys on), flagged `cancelled` on the
      // wire, and leaves the session waiting rather than failed: nothing went
      // wrong, and the next message starts a fresh turn. Queued followups are
      // deliberately NOT chained here (Codex: an interrupt ends the turn; the
      // next user input starts the next one, draining the queue as it does).
      const cancelled = isUserCancel(abort.signal);
      const msg = cancelled ? TURN_CANCELLED_ERROR : e instanceof Error ? e.message : String(e);
      publish(sessionId, {
        type: "turn.failed",
        data: { turnId: turn.id, message: msg, ...(cancelled ? { cancelled: true } : {}) },
      });
      // See the success path's own comment above — `finished` distinguishes
      // "this call owns the turn's outcome" from "a reap already does".
      const finished = await deps.store.finishTurn(turn.id, "failed", msg);
      if (finished) {
        // Messages queued behind a failed turn run next, as they do after one
        // that completed; nobody would otherwise pick them up.
        const chained = !cancelled && depth === 0 &&
          await chainFollowUps().catch((e2) => {
            console.error(`agents: chaining queued messages failed for session ${sessionId}:`, e2);
            return false;
          });
        if (chained) return;
        publish(
          sessionId,
          cancelled
            ? { type: "session.waiting", data: { wait: "next-user-message" } }
            : { type: "session.failed", data: { sessionId, message: msg } },
        );
        // A thrown turn is still a terminal state for a child — the parent
        // must hear about it too (invariant: a failure must reach the parent,
        // never vanish silently into a queue nobody drains). Also when the depth
        // could not be read: delivery is a no-op for a session with no parent.
        if (depth !== 0) {
          deliverChildResult(deliverDeps, sessionId, { error: msg }).catch((e2) =>
            console.error(`agents: deliverChildResult failed for child ${sessionId}:`, e2)
          );
        }
      } else {
        console.error(
          `agents: turn ${turn.id} for session ${sessionId} failed, but was already finished/reaped by something else — discarding this stale failure (something else already owns this turn's outcome)`,
        );
      }
    } finally {
      // Both exits stop the ticker: a turn that ended is no longer alive, and
      // a beat landing after finishTurn would be a lie. (store.heartbeatTurn's
      // `status = 'running'` guard makes that harmless, but leaving the timer
      // running would leak one per turn for the worker's whole lifetime.)
      heartbeat.stop();
      // Same reason, same place: a turn that finished on its own is no longer
      // stoppable, and a worker that ran thousands of turns must not still
      // be holding thousands of controllers. Passing the controller (not just
      // the id) means a turn ending LATE cannot unregister a newer turn's.
      clearTurnAbort(sessionId, abort);
    }
  })().catch((e) => console.error("agents: turn crashed:", e))
    .finally(() => settle({ status: "not-started" }));
  return decided;
}

// The fields a session route adds to its response for a TurnStart. Additive
// only: older clients ignore them.
function turnStartFields(start: TurnStart | undefined): Record<string, unknown> {
  if (start?.status === "started" && start.turnId) return { turnId: start.turnId };
  if (start?.status === "queued") return { queued: true, runningTurnId: start.runningTurnId };
  return {};
}

// The cancel route's half of stopping a session: every child still running
// is stopped the way agent_stop stops one, and whatever gate its turn is
// parked on is denied. Returns how many were stopped. Never throws — a child
// that cannot be stopped is logged and the cancel of the session itself
// still stands.
async function stopLiveChildren(store: AgentStore, sessionId: string): Promise<number> {
  let children;
  try {
    children = await store.listChildren(sessionId, { liveOnly: true });
  } catch (e) {
    console.error(`agents: cancel could not list session ${sessionId}'s children:`, e);
    return 0;
  }
  let stopped = 0;
  for (const child of children) {
    if (child.status !== "running") continue;
    try {
      const turn = await store.getRunningTurn(child.agentId);
      await stopChildSession(store, child.agentId);
      if (turn) await store.denyTurnApprovals([turn.id]);
      stopped++;
    } catch (e) {
      console.error(`agents: cancel could not stop child ${child.agentId} of session ${sessionId}:`, e);
    }
  }
  return stopped;
}

// Reads back a just-finished turn's result the same way spawn.ts's
// awaitChild does for a BLOCKING child, so a DETACHED child's delivered
// result matches what a blocking parent would have seen for the identical
// turn: `lastStepText` (step-scoped), never the full cross-step `text`
// runTurn returns — a preamble step ("Let me check...") before the real
// answer must not leak into what's delivered. Not exported: only
// deliverChildResult's own caller (startTurn, above) needs it.
async function readChildResultText(store: AgentStore, sessionId: string): Promise<string> {
  const turns = await store.getHistory(sessionId);
  const steps = (turns[turns.length - 1]?.steps ?? []) as Array<{ kind: string; payload: unknown }>;
  const textStep = [...steps].reverse().find((s) => s.kind === "text");
  const payload = textStep?.payload as { text?: string; lastStepText?: string } | undefined;
  return payload?.lastStepText ?? payload?.text ?? "";
}

export type ChildOutcome = { text: string } | { error: string };

// Deliberately narrow — not the full Deps/AgentStore — so deliverChildResult
// is unit-testable without a real agent/model/runTurn. The DB-shaped
// bookkeeping calls are `Pick`ed straight off AgentStore, so a test fake is
// checked against the real method signatures; `wake` is a plain callback the
// real call site (startTurn, above) binds to itself, the same pattern
// spawn.ts's SpawnDeps.startChildTurn already uses to keep spawn.ts decoupled
// from this module's concrete startTurn.
export interface DeliverDeps {
  store: Pick<
    AgentStore,
    | "getSession"
    | "queueFollowUp"
    | "getRunningTurn"
    | "takeFollowUps"
  >;
  /**
   * Starts (or resumes) the parent session's next turn. Fire-and-forget,
   * same posture as startTurn itself. `childSessionId` is threaded straight
   * into startTurn's dedicated `wokenByChildId` parameter — never packed
   * into a `metadata` object, which on the real call site is a value a
   * client could otherwise forge (see startTurn's own comment).
   */
  wake(sessionId: string, message: string, childSessionId: string): void;
}

// Builds a real, wake-capable DeliverDeps from a full Deps — `wake` closes
// over THIS Deps and calls the module-private startTurn, exactly mirroring
// buildSpawnCapabilities' own startChildTurn closure. Used at THREE call
// sites now (2026-08-27 orchestration task 13): startTurn's own success tail
// and failure catch (below), AND startTurn's lazy on-message reap branch
// (above) — all three need the SAME wake capability, so this is factored out
// once rather than reconstructed at each site. Exported so index.ts can also
// build one for the PERIODIC sweep (service/sweep.ts's `deliver` option) —
// that path has no `Deps` of its own; it is handed a real one built from the
// exact same object index.ts already constructs for createHandler.
export function buildDeliverDeps(deps: Deps): DeliverDeps {
  return {
    store: deps.store,
    // wokenByChildId lands in startTurn's dedicated parameter (see its own
    // comment), never in `metadata` — metadata here is `undefined`: this
    // synthetic turn has no client-supplied context of its own, the same
    // as a brand-new child session's first turn.
    wake: (sid, msg, childId) => startTurn(deps, sid, msg, { wokenByChildId: childId }),
  };
}

/**
 * A child's turn has ended. Tell its parent, and wake the parent if nobody
 * else is going to.
 *
 * Invariant 1 (priority order): a BLOCKING child (detached: false) returns
 * through the tool call that started it — spawn.ts's awaitChild polls the
 * child's own history directly. This must NOT queue anything for a blocking
 * child: a followup would spawn a redundant parent turn the instant the
 * parent's own turn (the one awaiting this child) ends.
 *
 * Invariant 2: a failure must reach the parent exactly like a success does —
 * both outcomes fold into the SAME queued-followup-then-maybe-wake path
 * below, just with different wording. A result that silently vanished into a
 * queue nobody ever drains is worse than a visible error.
 *
 * Invariant 3: one turn at a time. A parent already running a turn will
 * drain this followup itself once it finishes (see startTurn's own
 * takeFollowUps call) — starting a second turn here is exactly the bug
 * idx_agents_turns_one_running_per_session (V9) exists to make impossible.
 * This check is the primary defense, but it is check-then-act: a waker can
 * pass it and still lose to the index by the time startTurn reaches addTurn.
 * That loss is handled, not merely tolerated — startTurn requeues whatever
 * it was handed (and hands back the wake marker with it), so the spec's
 * "the unique index serializes; the loser queues its followup" holds even
 * though the text has already been drained out of the queue by then.
 *
 * Invariant 4: the wake budget, which this function does NOT account for.
 * MAX_CONSECUTIVE_WAKES bounds a parent that spawns a child on every wake
 * into an unbroken chain that would otherwise run forever, one real model
 * call per link, billed to the caller's own API key. The quantity being
 * bounded is TURNS nobody asked for, so it is charged in startTurn, at the
 * one point such a turn is created — covering both the `wake` below and the
 * chained turn the parent's own drain-and-chain tail starts, which the
 * origin recorded on the followup row queued above identifies. Delivering a result costs
 * nothing on its own: N results drained into one chained turn are one unit,
 * and a result injected mid-turn by makePrepareStep is none at all.
 * resetConsecutiveWakes (called from startTurn on any turn NOT caused by a
 * child) is what keeps this counter measuring "how far this run has gone
 * with nobody asking" rather than "how many child-caused turns this session
 * has ever had" — without that reset, a long-lived session woken
 * legitimately many times would eventually hit this cap for no good reason.
 *
 * Invariant 5 (2026-08-27 orchestration task 13, closed at the root in fix
 * round 1): delivers AT MOST ONCE per child. Before task 13 there were
 * exactly two callers — the turn's own success tail and its failure catch
 * (both in startTurn, above) — which are structurally mutually exclusive (a
 * turn ends exactly one way). Task 13 added a THIRD caller: a reap (either
 * the periodic sweep or the lazy on-message reap), which CAN race a turn
 * that is genuinely still finishing on its own — reapStaleTurns' heartbeat
 * cutoff can fire on a worker that merely stalled (a GC pause, event-loop
 * starvation) rather than actually died.
 *
 * This is NOT enforced here with a guard of its own — deliverChildResult
 * trusts its caller. It is enforced structurally, one level up, by making
 * every caller gate on an atomic, mutually-exclusive DATABASE transition
 * before it ever gets here: store.finishTurn is now scoped to `WHERE status
 * = 'running'` and reports whether the caller actually won that transition
 * (handler.ts's success tail and failure catch both check this before
 * calling deliverChildResult), and store.reapStaleTurns was already scoped
 * the same way (both reap paths only call deliverChildResult when
 * `reaped.length > 0`, i.e. they actually won it). Since a turn has exactly
 * one `status` column and every mutator that can end it now competes for the
 * same `WHERE status = 'running'` row via a single atomic UPDATE, at most one
 * of {this turn's own success, this turn's own failure, a reap} can ever
 * "win" — so at most one caller ever reaches this function for a given
 * child's turn. An earlier fix used a per-process WeakMap keyed on store
 * identity as a belt-and-suspenders guard here; it was removed once the
 * database became the sole arbiter (see task-12-13-report.md's fix-round-1
 * section) — a workaround left beside its own root fix only invites drift
 * between the two.
 */
export async function deliverChildResult(
  deps: DeliverDeps,
  childSessionId: string,
  outcome: ChildOutcome,
): Promise<void> {
  const child = await deps.store.getSession(childSessionId) as
    | { parent_session_id?: string | null; detached?: boolean; nickname?: string | null }
    | null;
  if (!child?.parent_session_id || !child.detached) return;

  const parentSessionId = child.parent_session_id;
  const who = child.nickname || childSessionId;
  // A child whose final step produced no text (a tool-only turn that ended
  // without a closing reply) must still say so explicitly — silently
  // queuing "Agent x finished:\n\n" with nothing after it reads, to a
  // model, exactly like a truncated message, not like a turn that
  // genuinely had nothing to report.
  const text = "error" in outcome
    ? `Agent ${who} failed: ${outcome.error}`
    : outcome.text.trim()
    ? `Agent ${who} finished:\n\n${outcome.text}`
    : `Agent ${who} finished with no output (its final step produced no text).`;

  // The row carries WHY it is here, written with it in a single INSERT
  // (V10__followup_origin.sql). Whichever turn ends up draining this followup
  // reads the origin straight off the row and learns it was caused by a child
  // — and so must not reset the wake budget.
  //
  // This used to be a separate stamp on the SESSION, written first so a
  // drainer could never see the row without the marker. One slot per session
  // could not tell one sibling's delivery from another's under a fan-out, and
  // — because only an external turn retired it — a session taking steady
  // mid-turn traffic could defer a legitimate budget reset indefinitely. Per
  // row, both problems are gone: N siblings write N origins, and a row's
  // origin disappears exactly when that row is drained.
  await deps.store.queueFollowUp(parentSessionId, text, childSessionId);

  // No budget accounting here, deliberately. Delivering a result is not
  // what costs anything — running a TURN for it is, and this function creates
  // no turn: the wake below goes through startTurn, which charges (and can
  // refuse) exactly once for the turn it is about to create, whether that
  // turn came from this wake or from the parent's own drain-and-chain tail.
  // See startTurn's own comment for why the unit is turns and not deliveries.
  //
  // The parent is mid-turn: it will drain the followup queued above when it
  // finishes and chain a turn for it, and the origin on that row is what
  // tells that turn it was child-caused.
  if (await deps.store.getRunningTurn(parentSessionId)) return;

  // Drained here, not left for startTurn to re-drain, so the drain and the
  // start below cannot interleave with another waker racing the same check —
  // see startTurn's own takeFollowUps call, which this bypasses by passing
  // the result straight into `wake`.
  const queued = await deps.store.takeFollowUps(parentSessionId);
  if (queued.length === 0) return; // another waker already won this race
  // This drain may well have swept up SIBLINGS' results too (a fan-out
  // finishes several children at once), and they all ride into one turn —
  // which is one turn, one model call, one unit of budget, so any of their
  // origins identifies it correctly as child-caused. `childSessionId` (this
  // waker's own child) is used because it is the one this call is certain
  // about; the drained rows' own origins are equally valid and cost a scan.
  // Nothing is left behind either way: draining a row takes its origin with
  // it, which is the whole advantage over the single session-wide slot this
  // replaced.
  deps.wake(parentSessionId, queued.map((q) => q.message).join("\n\n"), childSessionId);
}

// Shared by every route that can delegate (the session/turn path above and
// /chat below) so there is exactly ONE wiring of ctx.spawn, and therefore
// exactly one implementation of delegation (toolset.ts's runAsChild) for the
// built-in `agent` tool to go through — see fix-round-1 in
// task-6-7-report.md for why a second, divergent implementation
// (the old in-process runSubagent, now deleted) was a bug factory: fork_turns
// honored on one route and silently ignored on the other, errors returned on
// one and thrown on the other, progress events differing between them.
//
// `allowDetached` is the one real difference between the two callers: the
// session path's session is durable and gets revisited (a later message, the
// periodic sweep, ...), so a detached child (Task 9's agent_spawn onward) can
// be woken later by something. /chat's session is created fresh per request
// and never revisited (COMPAT.md) — a detached child spawned from it would be
// silently orphaned, since nothing will ever poll or wake for its result. See
// spawn.ts's SpawnCapabilities.allowDetached for where this is actually
// enforced (spawnChild itself refuses a detached request when this is
// false — not just a "don't register the tool" convention a future built-in
// could get wrong).
//
// `parent` carries the request identity of the turn doing the spawning —
// the metadata, bearer token and user id startTurn was called with. All
// three must reach the child's own turn:
//   - userId, because buildHookCtx copies it onto HookCtx and runner.ts
//     resolves the model through resolveModelForTurn(config, hookCtx). An
//     agent whose resolveModel requires an authenticated user (devx: "devx
//     agent requires an authenticated user") kills EVERY child at model
//     resolution without it — the deleted in-process runSubagent spread the
//     parent's ctx and so never had this problem.
//   - bearerToken, for the same reason, plus every hook/tool that
//     authenticates downstream on the caller's behalf.
//   - metadata, because filterTools is handed it: a child built with
//     `metadata: undefined` is filtered under "no mode", i.e. ALLOW
//     EVERYTHING, which is how a read-only (ask-mode) session could spawn a
//     fully write-capable child.
// It is also what `created_by` on the child session is taken from, so a
// child is owned by the human who caused it rather than being anonymous.
function buildSpawnCapabilities(
  deps: Deps,
  sessionId: string,
  turnId: string,
  allowDetached: boolean,
  parent: { metadata: unknown; bearerToken?: string; userId?: string },
): SpawnCapabilities {
  return createSpawnCapabilities({
    sessionId,
    turnId,
    plugin: deps.plugin,
    agent: deps.agentName,
    store: deps.store,
    config: deps.agent.config.context,
    allowDetached,
    createdBy: parent.userId,
    startChildTurn: (o) => {
      // A named subagent's child turn must run under ITS OWN
      // instructions/tools/model (when it declares one), not the parent's —
      // mirrors the Object.hasOwn guard resolveTarget applies before a
      // subagent name ever reaches here (toolset.ts), repeated defensively so
      // a bogus value can never resolve through the prototype chain.
      const rawChildAgent = o.subagent && Object.hasOwn(deps.agent.subagents, o.subagent)
        ? deps.agent.subagents[o.subagent]
        : deps.agent;
      if (o.subagent && rawChildAgent === deps.agent) {
        console.error(
          `agents: spawnChild resolved an unknown subagent "${o.subagent}" on session ${sessionId} — running the child as a copy of the parent instead`,
        );
      }
      // Task 14: reducing only — a named subagent's skills AND tools are
      // intersected against the PARENT session's own, never a superset of
      // them (the spec's "tools and skills intersect the parent's, never
      // union"). No-op for self-delegation (rawChildAgent === deps.agent).
      // The tool intersection is the durable half of the ask-mode fix: even
      // if a future ingress point forgets to thread `metadata` down (so
      // filterTools would run the child under a different mode than its
      // parent), a subagent still cannot be handed a tool its parent's own
      // agent definition does not carry.
      //
      // A subagent that declares no model runs on the parent's model
      // resolution (its resolveModel hook / model), not the runtime default
      // — see toolset.ts's inheritChildModel.
      const childAgent = inheritChildModel(
        deps.agent,
        restrictChildTools(deps.agent, restrictChildSkills(deps.agent, rawChildAgent)),
      );
      startTurn(
        { ...deps, agent: childAgent },
        o.sessionId,
        o.message,
        {
          // The parent's request identity, in full — see this function's
          // own `parent` comment for why each of the three matters.
          metadata: withoutDeliveryId(parent.metadata),
          bearerToken: parent.bearerToken,
          userId: parent.userId,
          seedHistory: o.history,
        },
      );
    },
  });
}

// Reap notifications need the agent's channel definitions and the channel
// store, both of which live on Deps — bridged here so startTurn's lazy path and
// index.ts's sweep can share one notifier (service/reap-notify.ts).
async function notifyReapedForSession(
  deps: Deps,
  sessionId: string,
  reaped: Array<{ id: string; metadata: unknown }>,
): Promise<void> {
  const channelStore = deps.channelStore;
  if (!channelStore) return;
  await notifyReaped(sessionId, reaped, {
    channels: deps.agent.channels ?? {},
    channelForSession: (id) => channelStore.channelForSession(id),
  });
}

// eve 1.x clients wait on the stream for the delivery a POST returns, so the
// id is recorded on the turn (metadata.eveDeliveryId) and stream-v27.ts
// reports that turn's delivery under the same id.
function newDeliveryId(): string {
  return `delivery_${crypto.randomUUID()}`;
}

// A delivery id belongs to the one turn its POST started; turns that carry
// metadata forward (drained follow-ups, delegated children) must not reuse it.
function withoutDeliveryId(metadata: unknown): unknown {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata) || !("eveDeliveryId" in metadata)) return metadata;
  const { eveDeliveryId: _dropped, ...rest } = metadata as Record<string, unknown>;
  return rest;
}

function withDeliveryId(metadata: unknown, deliveryId: string | undefined): unknown {
  if (deliveryId === undefined) return metadata;
  const base = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata as Record<string, unknown> : {};
  return { ...base, eveDeliveryId: deliveryId };
}

// On an agent with platform channels, `metadata.channelId` is where tools post.
// Only the channel layer sets it; a session route caller may not choose it.
function setsDeliveryChannel(agent: LoadedAgent, metadata: unknown): boolean {
  return Object.keys(agent.channels ?? {}).some((id) => id !== "eve") &&
    !!metadata && typeof metadata === "object" && "channelId" in metadata;
}
const DELIVERY_CHANNEL_ERROR = "metadata.channelId is set by the agent's channels";

export function createHandler(deps: Deps): (req: Request) => Promise<Response> {
  const { agent, store, basePath } = deps;

  // Channel dispatch is only wired when a channelStore is configured (index.ts
  // always sets one; unit tests that don't exercise channels leave it unset).
  const channelHandler = deps.channelStore
    ? createChannelHandler({
        agent,
        store,
        channelStore: deps.channelStore,
        plugin: deps.plugin,
        agentName: deps.agentName,
        basePath,
        // Channel sessions have no trex user, so no bearerToken/userId here.
        startTurn: (sessionId, message, metadata, onTurnCreated) =>
          startTurn(deps, sessionId, message, { metadata, onTurnCreated }),
        subscribe,
        env: deps.env,
        onSessionStarted: deps.onSessionStarted,
      })
    : undefined;

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    let path = url.pathname;
    // Anchor on basePath: the control server only proxies prefixed paths to
    // this worker, so an unprefixed path is never one of our routes.
    if (basePath) {
      if (!path.startsWith(basePath)) return json({ error: "not found" }, 404);
      path = path.slice(basePath.length);
    }
    if (!path.startsWith("/")) path = `/${path}`;
    const bearerToken = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "") || undefined;
    // The control-server proxy (plugin/function.ts) injects x-user-id from
    // the auth-context middleware for @trex-scoped plugins; carry it into
    // created_by so a session's owner is recoverable. Absent for
    // unauthenticated/d2e-style requests — createSession treats undefined
    // as NULL.
    const createdBy = req.headers.get("x-user-id") || undefined;

    // All routes into a session must agree on its host, including when a
    // caller presents a private session to another (less restrictive) agent.
    const owned = agent.config.requireSessionOwner === true;
    if (owned && !createdBy) return json({ error: "agent requires an authenticated user" }, 401);
    const target = path.match(/^\/eve\/v1\/session\/([^/]+)/);
    if (target) {
      const row = await store.getSession(target[1]);
      if ((row?.plugin != null && row.plugin !== deps.plugin) ||
        (row?.agent != null && row.agent !== deps.agentName) ||
        (owned && (!row?.created_by || row.created_by !== createdBy))) {
        return json({ error: "session not found" }, 404);
      }
    }

    // Pre-eve alias, kept for back-compat with existing callers/tests —
    // /eve/v1/health below is the eve-documented route (Targets: "the
    // runner polls /eve/v1/health, verifies /eve/v1/info").
    if (req.method === "GET" && path === "/healthz") {
      return json({ agent: deps.agentName, tools: Object.keys(agent.tools) });
    }

    if (req.method === "GET" && path === "/eve/v1/health") {
      // eve 1.x clients validate this exact shape (HealthResultSchema, strict).
      return json({ ok: true, status: "ready", workflowId: deps.agentName });
    }

    if (req.method === "GET" && path === "/eve/v1/info") {
      return json(agentInfo(agent, deps.agentName));
    }

    if (req.method === "POST" && path === "/eve/v1/session") {
      const body = await req.json().catch(() => ({}));
      if (setsDeliveryChannel(agent, body.metadata)) return json({ error: DELIVERY_CHANNEL_ERROR }, 400);
      // Strict === true: a truthy string from a request body must never widen
      // an approval gate (functions/autonomy.ts states the same rule).
      const sessionId = await store.createSession(
        deps.plugin,
        deps.agentName,
        createdBy,
        body.unattended === true,
        body.approverReachable === true,
        body.approvalMode === "auto" ? "auto" : "ask",
      );
      const deliveryId = body.message != null ? newDeliveryId() : undefined;
      // Awaits only the queue decision (see TurnStart), never the turn.
      const start = body.message != null
        ? await startTurn(deps, sessionId, body.message, {
          metadata: withDeliveryId(body.metadata, deliveryId),
          bearerToken,
          userId: createdBy,
          turnId: crypto.randomUUID(),
        })
        : undefined;
      // eve returns separate sessionId/continuationToken handles (one owned by
      // the channel, one by the runtime — see COMPAT.md). We have no channel
      // layer, so continuationToken is the sessionId.
      return json(
        { sessionId, continuationToken: sessionId, ...(deliveryId && { deliveryId }), ...turnStartFields(start) },
        200,
        { "x-eve-session-id": sessionId },
      );
    }

    // Follow-up: POST /eve/v1/session/:id (eve's bare-id route, not our old
    // /message suffix — see COMPAT.md). Accepts `message` and/or
    // `inputResponses` (structured HITL answers, `{requestId, optionId}[]`);
    // `optionId` must be "approve"/"deny" — we don't implement ask_question,
    // so any other optionId is rejected.
    const bare = path.match(/^\/eve\/v1\/session\/([^/]+)$/);
    if (bare && req.method === "POST") {
      const [, sessionId] = bare;
      const session = await store.getSession(sessionId);
      if (!session) return json({ error: "session not found" }, 404);
      const body = await req.json().catch(() => ({}));
      if (setsDeliveryChannel(agent, body.metadata)) return json({ error: DELIVERY_CHANNEL_ERROR }, 400);
      // In auto mode a message carries authorization (the reviewer trusts the
      // session's `user` messages), so only the owner may send one.
      if (
        body.message != null && session.created_by != null && session.created_by !== createdBy &&
        await store.getApprovalMode(sessionId) === "auto"
      ) {
        return json({ error: "only the session owner can message a session in auto mode" }, 403);
      }
      // Auto mode is switched by the session owner only: it decides who
      // answers this session's gates. Applied before a message in the same
      // body starts its turn, so that turn already runs in the new mode.
      const approvalMode = body.approvalMode === "auto" || body.approvalMode === "ask" ? body.approvalMode : undefined;
      if (approvalMode) {
        if (session.created_by != null && session.created_by !== createdBy) {
          return json({ error: "approval mode can only be changed by the session owner" }, 403);
        }
        await store.setApprovalMode(sessionId, approvalMode);
      }
      if (Array.isArray(body.inputResponses)) {
        // Session-ownership check: a session with a known owner (created_by set
        // from x-user-id at creation) only lets that same owner resolve its
        // pending approvals — without this, any authenticated caller who learns
        // (sessionId, requestId) could resolve someone else's approval and,
        // with sticky always/never, accrue a durable consent on their behalf.
        // Anonymous sessions (created_by NULL) keep the pre-existing behavior:
        // anyone who has the sessionId can resolve. Checked once for the whole
        // batch, before any request in it is touched.
        if (session.created_by != null && session.created_by !== createdBy) {
          return json({ error: "approval can only be resolved by the session owner" }, 403);
        }
        for (const r of body.inputResponses) {
          if (!r?.requestId || !["approve", "deny", "always", "never"].includes(r.optionId)) {
            return json({ error: "inputResponses[].requestId and optionId (approve|deny|always|never) required" }, 400);
          }
          // Sticky verbs need an identity to key the consent on — see
          // resolveApprovalDecision. Anonymous sessions (no x-user-id) can
          // still approve/deny, just not stick the decision.
          if ((r.optionId === "always" || r.optionId === "never") && !createdBy) {
            return json({ error: "always/never decisions require an authenticated user" }, 400);
          }
          const resolved = await resolveApprovalDecision(
            store,
            sessionId,
            { requestId: r.requestId, decision: r.optionId },
            { plugin: deps.plugin, agentName: deps.agentName, userId: createdBy, escalate: resolveEscalate(deps) },
          );
          // Only a refused decision 400s (same rule as the /approval route).
          // Any other failure must fall through, or an `{inputResponses,
          // message}` body would lose its message every time the gate's turn
          // has already finished.
          if (resolved.refused && resolved.error) return json({ error: resolved.error }, 400);
        }
      }
      const deliveryId = body.message != null ? newDeliveryId() : undefined;
      let start: TurnStart | undefined;
      if (body.message != null) {
        // Awaits only the queue decision (see TurnStart), never the turn.
        start = await startTurn(deps, sessionId, body.message, {
          metadata: withDeliveryId(body.metadata, deliveryId),
          bearerToken,
          userId: createdBy,
          turnId: crypto.randomUUID(),
        });
      }
      else if (!Array.isArray(body.inputResponses) && !approvalMode) {
        return json({ error: "message, inputResponses or approvalMode required" }, 400);
      }
      return json({ accepted: true, sessionId, ...(deliveryId && { deliveryId }), ...turnStartFields(start) }, 202);
    }

    // Additive (not part of eve's documented HTTP surface — see COMPAT.md):
    // interrupt the session's running turn (Codex "interrupt"). Owner-only,
    // like the approval routes. `{cancelled:false}` means nothing was running.
    //
    // A turn on THIS worker is aborted through its controller (aborts.ts):
    // its model call and every later step stop, and startTurn's catch records
    // it as cancelled. A turn running on another worker cannot be reached
    // from here, so it is marked cancelled in the database instead — the same
    // fallback agent_stop uses; that worker's own completion is then
    // discarded (finishTurn only wins a `running` row). Either way any gate
    // the turn is parked on is denied, so a late click cannot answer it.
    // Queued messages stay queued: the next message drains them.
    //
    // The session's live children are stopped too, exactly as agent_stop
    // stops one (spawn.ts's stopChildSession) plus their gates denied:
    // otherwise they keep running, and their results wake the session the
    // user just stopped.
    const cancelRoute = path.match(/^\/eve\/v1\/session\/([^/]+)\/cancel$/);
    if (cancelRoute && req.method === "POST") {
      const [, sessionId] = cancelRoute;
      const session = await store.getSession(sessionId);
      if (!session) return json({ error: "session not found" }, 404);
      if (session.created_by != null && session.created_by !== createdBy) {
        return json({ error: "a turn can only be cancelled by the session owner" }, 403);
      }
      const running = await store.getRunningTurn(sessionId);
      const local = abortTurn(sessionId, TURN_CANCEL_REASON);
      if (running) {
        await store.denyTurnApprovals([running.id]).catch((e) =>
          console.error(`agents: cancel could not deny turn ${running.id}'s approvals:`, e)
        );
      }
      const stoppedChildren = await stopLiveChildren(store, sessionId);
      if (local) return json({ cancelled: true });
      if (!running) return json({ cancelled: stoppedChildren > 0 });
      const marked = await store.failTurnsForSession(sessionId, TURN_CANCELLED_ERROR);
      if (marked > 0) {
        publish(sessionId, {
          type: "turn.failed",
          data: { turnId: running.id, message: TURN_CANCELLED_ERROR, cancelled: true },
        });
        publish(sessionId, { type: "session.waiting", data: { wait: "next-user-message" } });
      }
      return json({ cancelled: marked > 0 });
    }

    // Additive convenience route (not part of eve's documented HTTP surface
    // — see COMPAT.md): resolve a single approval directly by requestId
    // instead of routing it through a follow-up `inputResponses` message.
    const approval = path.match(/^\/eve\/v1\/session\/([^/]+)\/approval$/);
    if (approval && req.method === "POST") {
      const [, sessionId] = approval;
      const session = await store.getSession(sessionId);
      if (!session) return json({ error: "session not found" }, 404);
      // Same session-ownership check as the inputResponses path above — see
      // that branch's comment.
      if (session.created_by != null && session.created_by !== createdBy) {
        return json({ error: "approval can only be resolved by the session owner" }, 403);
      }
      const body = await req.json().catch(() => ({}));
      if (!body.requestId || !["approve", "deny", "always", "never"].includes(body.decision)) {
        return json({ error: "requestId and decision (approve|deny|always|never) required" }, 400);
      }
      if ((body.decision === "always" || body.decision === "never") && !createdBy) {
        return json({ error: "always/never decisions require an authenticated user" }, 400);
      }
      const { ok, error, refused } = await resolveApprovalDecision(
        store,
        sessionId,
        { requestId: body.requestId, decision: body.decision },
        { plugin: deps.plugin, agentName: deps.agentName, userId: createdBy, escalate: resolveEscalate(deps) },
      );
      if (ok) return json({ resolved: true });
      // A refused decision is a bad request, not a missing resource. Every
      // other failure keeps today's 404 — the request really was unknown,
      // already decided, or belongs to a turn that is no longer running.
      if (refused && error) return json({ error }, 400);
      return json({ error: "unknown or already-decided request" }, 404);
    }

    // Additive, read-only (not part of eve's documented HTTP surface): lets a
    // caller ASK whether a gate is pending instead of relying on `input.requested`
    // arriving on a live stream — that event has no stepToEvent mapping (it is
    // never persisted/replayed), so a caller that attaches after it was published
    // would otherwise see nothing until the turn's approval timeout. Mirrors
    // getSinglePendingApproval's own null-when-ambiguous semantic verbatim: null
    // covers both "nothing pending" and "more than one pending" (never guess which).
    const pendingApproval = path.match(/^\/eve\/v1\/session\/([^/]+)\/pending-approval$/);
    if (pendingApproval && req.method === "GET") {
      const [, sessionId] = pendingApproval;
      const session = await store.getSession(sessionId);
      if (!session) return json({ error: "session not found" }, 404);
      // Same session-ownership check as the approval/inputResponses routes above
      // — a session with a known owner only lets that owner read its own gate.
      if (session.created_by != null && session.created_by !== createdBy) {
        return json({ error: "pending approval can only be read by the session owner" }, 403);
      }
      const pending = await store.getSinglePendingApproval(sessionId);
      return json({ pending: pending && { ...pending, input: await store.getApprovalInput(pending.requestId) } });
    }

    // Additive (not part of eve's surface): what auto mode's reviewer decided
    // without asking anyone, so a relay can report it (auto-review.ts).
    const autoReviews = path.match(/^\/eve\/v1\/session\/([^/]+)\/auto-reviews$/);
    if (autoReviews && req.method === "GET") {
      const [, sessionId] = autoReviews;
      const session = await store.getSession(sessionId);
      if (!session) return json({ error: "session not found" }, 404);
      if (session.created_by != null && session.created_by !== createdBy) {
        return json({ error: "reviews can only be read by the session owner" }, 403);
      }
      const since = url.searchParams.get("since");
      if (since !== null && Number.isNaN(Date.parse(since))) return json({ error: "since must be a timestamp" }, 400);
      const rows = await store.listAutoReviews(sessionId, since ? { since } : {});
      return json({
        reviews: rows.map((r) => ({
          requestId: r.request_id,
          tool: r.tool,
          input: r.input,
          decision: r.decision,
          risk: r.review?.risk ?? null,
          authorization: r.review?.authorization ?? null,
          rationale: r.review?.rationale ?? null,
          createdAt: new Date(r.created_at).toISOString(),
        })),
      });
    }

    const stream = path.match(/^\/eve\/v1\/session\/([^/]+)\/stream$/);
    if (stream && req.method === "GET") {
      const [, sessionId] = stream;
      const session = await store.getSession(sessionId);
      if (!session) return json({ error: "session not found" }, 404);
      // Stream version 27 unless the caller asks for the v26 vocabulary this
      // route served before (see stream-v27.ts).
      if (!wantsV26(req)) return streamV27(req, sessionId, store);
      // eve reconnects with ?startIndex=<count> (event-count cursor); we also
      // keep our own ?replayOnly=1 (skip the live tail — useful for tests and
      // the eval-runner fallback) as an additive extension. See COMPAT.md.
      const startIndex = Number(url.searchParams.get("startIndex") ?? "0") || 0;
      const replayOnly = url.searchParams.get("replayOnly") === "1";
      // Additive: the turn the caller is waiting for (a session route's
      // `turnId`), so the cross-worker fallback awaits that turn and not
      // whichever happened to be latest at attach time.
      const awaitTurnId = url.searchParams.get("turnId") || undefined;
      // Hoisted so the abort listener and the stream's cancel() (consumer
      // detached without an abort event) share the same unsubscribe.
      let unsub: (() => void) | undefined;
      let stopFallback: (() => void) | undefined;
      let detached = false;
      const body = new ReadableStream({
        async start(controller) {
          // Flush a byte before anything that can await. The response headers
          // do not reach the client until the body produces its first chunk,
          // and this body often produces none for a while: a consumer
          // re-attaching at its own cursor replays an EMPTY slice, and a turn
          // parked on an approval gate publishes nothing until the gate is
          // answered. The attach then hangs instead of returning.
          //
          // That cost a 30-minute deadlock in production. claw attaches the
          // stream BEFORE sending an approval decision (deliberately — see
          // resolveCoderApproval.ts: a later attach can miss the next gate's
          // live-only input.requested), so an attach that never returns means
          // the decision is never sent, the coder stays parked, and the gate
          // expires on a decision the human made seconds after it was posted.
          //
          // A bare newline is a no-op line for every consumer here (they trim
          // and skip empties — e.g. code-session.ts's reader), so it primes
          // the headers without entering the event vocabulary.
          controller.enqueue(PRIMING_CHUNK);
          // Subscribe to the live tail BEFORE awaiting listEvents(): if we
          // replayed first and subscribed after, an event published in
          // that window (between the listEvents query and the subscribe
          // call) would be lost — neither in the replay snapshot nor seen
          // live. Subscribing first means such an event lands in `buffer`
          // instead; it's flushed right after replay so output order stays
          // replay-then-live. See COMPAT.md's durability section for the
          // resulting (rare, harmless) at-least-once double-delivery case.
          let buffering = !replayOnly;
          const buffer: AgentEvent[] = [];
          if (!replayOnly) {
            unsub = subscribe(sessionId, (e) => {
              stopFallback?.();
              try {
                if (buffering) buffer.push(e);
                else controller.enqueue(ndjsonEncode(e));
              } catch { unsub?.(); }
            });
          }
          let allRows: PersistedStep[] = [];
          try {
            allRows = await store.listEvents(sessionId);
            const past = allRows.slice(startIndex);
            for (const ev of past) controller.enqueue(ndjsonEncode(stepToEvent(ev)));
          } catch (e) {
            // If replay fails, the subscriber registered above would leak
            // permanently in buffering mode (buffer growing on every
            // publish; the abort listener isn't attached yet and cancel()
            // never fires on an errored stream) — release it first, then
            // surface the failure to the consumer.
            unsub?.();
            controller.error(e);
            return;
          }
          if (replayOnly) { controller.close(); return; }
          // Flush anything that arrived live while we were awaiting
          // listEvents() — buffered events come after the replay snapshot,
          // preserving chronological order for the common case.
          buffering = false;
          for (const e of buffer) {
            try { controller.enqueue(ndjsonEncode(e)); } catch { unsub?.(); break; }
          }
          if (buffer.length === 0 && !detached) {
            stopFallback = await startCrossWorkerFallback({ store, sessionId, startIndex, allRows, controller, turnId: awaitTurnId });
            // The consumer can detach while the fallback's first lookup is in flight.
            if (detached) stopFallback?.();
          }
          req.signal.addEventListener("abort", () => { detached = true; unsub?.(); stopFallback?.(); try { controller.close(); } catch { /* closed */ } });
        },
        cancel() { detached = true; unsub?.(); stopFallback?.(); },
      });
      return new Response(body, {
        headers: { "content-type": "application/x-ndjson", "cache-control": "no-cache", connection: "keep-alive" },
      });
    }

    // Task 11: read-only diff of exactly what this turn's file tools touched
    // (Task 10's touched_paths). Only Write/Edit/DeleteFile/CopyFile/RenameFile
    // are tracked (scope-key.ts's touchedPaths) — a turn whose changes came
    // from a Bash command reports an empty diff here, not an error. Fix
    // round 1: "no paths" (empty diff) and "couldn't produce a diff" (error,
    // no diff key) are kept distinguishable in the body — a caller must never
    // be told "nothing changed" when the truth is "we could not look".
    const diffRoute = path.match(/^\/eve\/v1\/session\/([^/]+)\/turn\/([^/]+)\/diff$/);
    if (diffRoute && req.method === "GET") {
      const [, sessionId, turnId] = diffRoute;
      // Session-scoped in the store query itself (see turnBelongsToSession) —
      // a turn from another session 404s exactly like an unknown one.
      if (!(await store.turnBelongsToSession(turnId, sessionId))) return json({ error: "turn not found" }, 404);
      const paths = await store.getTouchedPaths(turnId);
      if (paths.length === 0) return json({ paths, diff: "" });
      // Fix round 2: agent.config.resolveWorkspace (deployment-authored, like
      // resolveModel/buildInstructions), not Deps — there is exactly one
      // generic Deps-construction site (service/index.ts) shared by every
      // agent, so nothing plugin-specific can hook it there. This route has
      // no live request/HookCtx (a bare GET), so it hands over what the
      // store can tell it instead: the session's own created_by as userId,
      // and the TURN's OWN metadata (not this request's, which has none).
      const cwd = agent.config.resolveWorkspace
        ? await agent.config.resolveWorkspace({
          sessionId,
          turnId,
          userId: (await store.getSession(sessionId))?.created_by ?? undefined,
          metadata: await store.getTurnMetadata(turnId),
        })
        : undefined;
      if (!cwd) return json({ paths, error: "no workspace available to diff against" });
      const result = await gitDiffForPaths(cwd, paths);
      return result.ok ? json({ paths, diff: result.diff }) : json({ paths, error: result.error });
    }

    if (req.method === "POST" && path === "/chat") {
      // Stateless UIMessage chat for useChat frontends (Pythia). Persists a
      // session per request for observability, but history comes from the client.
      const body = await req.json().catch(() => ({}));
      if (!Array.isArray(body.messages) || body.messages.length === 0) return json({ error: "messages[] required" }, 400);
      if (setsDeliveryChannel(agent, body.metadata)) return json({ error: DELIVERY_CHANNEL_ERROR }, 400);
      // Same strict === true as the session route: /chat is the SECOND live
      // session-creation route, and a flag wired on only one of them leaves
      // the other silently attended.
      const unattended = body.unattended === true;
      const approverReachable = body.approverReachable === true;
      const sessionId = await store.createSession(deps.plugin, deps.agentName, createdBy, unattended, approverReachable);
      const turn = await store.addTurn(sessionId, body.messages.at(-1), body.metadata);
      // Same hooks as the session path: built fresh per request, never
      // cached — resolveModelForTurn/resolveInstructions apply
      // config.resolveModel/buildInstructions when configured.
      const hookCtx = buildHookCtx(deps, sessionId, body.metadata, bearerToken, createdBy);
      // Refused, not delegated: a delegated turn carries no history and resumes
      // the ENGINE's transcript from a durable session id, which /chat — new
      // session per request, history from the client — has not (COMPAT.md).
      // Before resolveModel, whose throw for a sidecar account WAS the 500.
      const engine = await resolveEngineForTurn(agent, hookCtx);
      if (engine) {
        const error = `this agent runs on the "${engine.name}" engine, which POST /chat cannot execute: ` +
          `a delegated turn resumes the engine's own transcript from a durable session id, and /chat ` +
          `creates a new session per request. Use the session API instead.`;
        await store.finishTurn(turn.id, "failed", error).catch((e) => console.error("agents: chat persist failed:", e));
        return json({ error, engine: engine.name, use: "POST /eve/v1/session" }, 501);
      }
      const model = deps.model ?? await resolveModelForTurn(agent.config, hookCtx);
      const system = await resolveInstructions(agent, body.metadata, hookCtx);
      // ai@6's convertToModelMessages is async (Promise<ModelMessage[]>) —
      // the brief assumed the v2-era sync signature. `deno check` rejected
      // passing the bare Promise as streamText's `messages`; awaiting it is
      // the only change, no effect on the endpoint contract.
      const modelMessages = await convertToModelMessages(body.messages);
      let chatStepSeq = 0;
      const persistChatStep = (kind: string, name: string | null, payload: unknown, usage?: unknown) =>
        store.addStep(turn.id, ++chatStepSeq, kind, name, payload, usage)
          .catch((e) => console.error("agents: chat persist failed:", e));
      // /chat's emit channel — writes a `data-${name}` UIMessage part
      // interleaved into the SAME stream useChat consumes, AI SDK v6's
      // documented convention for custom data parts. Unlike the session
      // path (runner.ts's toolEmit), this is stream-only: no agents.steps
      // write, matching /chat's existing behavior of never persisting
      // tool-call/tool-result steps either (only the final "text" step, in
      // onFinish below) — /chat is the stateless per-request endpoint
      // (history comes from the client, not replay), so there is nothing to
      // replay a custom event into.
      //
      // Late-bound writer indirection: tools are built HERE, in the setup
      // phase, so a setup-time throw (a throwing filterTools hook, a broken
      // tool build) still rejects this route with an HTTP error exactly as it
      // did before this change — moving buildSdkTools inside the stream's
      // execute() would demote those to a 200 + in-stream SSE error frame. But
      // the writer that toolEmit needs to write to only exists inside execute()
      // — so toolEmit targets this rebindable slot instead, and execute()
      // points it at the real writer before any tool can run. An emit fired
      // before the stream opens is dropped silently — same fire-and-forget
      // posture as the rest of ToolContext.emit.
      let writeData: ((part: { type: `data-${string}`; data: unknown }) => void) | undefined;
      const toolEmit = (name: string, data: unknown) => {
        writeData?.({ type: `data-${name}`, data });
      };
      // Shared tool builder (same as the session runner). No emit/turnId here
      // for the approval AgentEvent channel, so needsApproval tools answer with
      // an "use the session API" error instead of hanging a stateless request.
      // Async (dynamic-tools.ts provider); hookCtx is the same one just used
      // for resolveModelForTurn/resolveInstructions above.
      //
      // No activatedTools read here, deliberately — unlike startTurn, which
      // reads what earlier turns of the SAME session activated. `sessionId`
      // above was created moments ago by this very request, so
      // getActivatedTools could only ever answer [] : a guaranteed-empty
      // round trip on every /chat call. buildSdkTools defaults to the same
      // [], so omitting it is behaviour-identical.
      //
      // The consequence is a real limitation, recorded in COMPAT.md:
      // ToolSearch on /chat still WRITES activated_tools, and nothing will
      // ever read it back, so a deferred tool cannot be reached on this
      // endpoint at all. Fixing that needs a session id the caller supplies
      // and reuses across requests — which is exactly the statelessness
      // /chat is defined by ("history comes from the client"), plus an
      // ownership check on a client-supplied id. Activation only takes
      // effect from the NEXT request, so nothing short of a client that
      // persists the id would help. There is no such client: the one
      // in-repo caller (devx's AGENTS_CHAT_URL) moved to the session API
      // and is now unreferenced.
      // false: /chat's session is created fresh per request and never
      // revisited — see buildSpawnCapabilities' own comment. The built-in
      // `agent` tool still works (spawnChild/awaitChild both run and
      // resolve inside THIS request, same as the session path), but a
      // detached child (Task 9's agent_spawn onward) would be orphaned, so
      // spawnChild refuses one outright.
      const spawn = buildSpawnCapabilities(deps, sessionId, turn.id, false, {
        metadata: body.metadata,
        bearerToken,
        userId: createdBy,
      });
      const tools = await buildSdkTools({
        agent, sessionId, metadata: body.metadata, bearerToken, userId: createdBy, model, store, hookCtx, toolEmit,
        plugin: deps.plugin, agentName: deps.agentName,
        connectionOpts: connectionOptsFor(deps),
        spawn,
        // Taken from the body rather than read back: this session was created
        // by THIS request moments ago, so store.isUnattended could only echo
        // the value just written, and a /chat session is never channel-bound.
        unattended,
        channelBound: false,
        approverReachable,
        escalate: resolveEscalate(deps),
      });
      // Switched from the bare `result.toUIMessageStreamResponse()` to
      // createUIMessageStream + writer.merge so ToolContext.emit has somewhere
      // to write on this path — a plain streamText UIMessage stream has no way
      // to interleave extra parts into itself; wrapping it in a writer-driven
      // stream does (confirmed against the installed ai@6.0.219 package:
      // `createUIMessageStream`/`createUIMessageStreamResponse` and
      // `UIMessageStreamWriter.write`/`.merge`). streamText stays inside
      // execute() (it IS the streaming phase); only the setup calls above run
      // before the stream so their failures keep the same HTTP-error semantics
      // as before.
      const uiStream = createUIMessageStream({
        execute: ({ writer }) => {
          writeData = (p) => writer.write(p);
          // NOT wrapped in the model-call retry the other three sites use
          // (service/retry.ts) — deliberately, not an oversight.
          //
          // Those three are background, server-owned work: a turn, a child's
          // turn, and the compaction summarizer. Nobody is holding a
          // connection open on them, and a 429 there DESTROYS work only the
          // server had — a child's result, a summary the user can no longer
          // supply again. Spending up to ~75s of backoff to save it is
          // straightforwardly right.
          //
          // /chat is the opposite on both counts. It is a synchronous
          // browser-facing stream, and the CONVERSATION it sends the model
          // comes from the client, not from the database (this route does
          // create a session and turn row, and persists a final text step, but
          // purely for observability — it never reads either back). So a
          // client retry is immediate, cheap, and loses nothing: the caller
          // still holds every message it would re-post. Retrying here would
          // trade a fast failure for a browser connection that hangs through
          // the whole backoff schedule and may still fail at the end of it.
          //
          // What a 429 here DOES leave behind is the turn row above, stuck
          // `running` — onFinish never fires, so finishTurn is never called.
          // That is pre-existing and already handled: the stale-turn sweep
          // (service/sweep.ts) reaps it after STALE_TURN_MS. Retrying would
          // only hold that row open longer.
          //
          // One caveat worth knowing before "improving" this: the failure IS
          // surfaced to the client (as a UIMessage error part, which is what
          // useChat's `error` state reads), but createUIMessageStream's
          // default onError masks the reason to a bare "An error occurred."
          // to avoid leaking server error detail. So the panel shows an
          // error, not specifically "rate limited". If that reason should
          // reach the user, the fix is an explicit `onError` here — not a
          // retry.
          const result = streamText({
            model,
            // Same system cache-point wrap as runner.ts/toolset.ts (see
            // withSystemCachePoint in model.ts) — bedrock cachePoint /
            // anthropic cacheControl, no-op elsewhere.
            system: withSystemCachePoint(model, system),
            messages: modelMessages,
            tools,
            stopWhen: stepCountIs(agent.config.maxSteps ?? 25),
            maxOutputTokens: agent.config.maxOutputTokens,
            // Same openai prompt-cache routing and reasoning effort as runner.ts.
            providerOptions: mergeProviderOptions(
              cacheProviderOptions(model, agent.dir),
              reasoningEffortProviderOptions(model, agent.config.reasoningEffort, agent.dir),
            ),
            // Record tool calls and results as steps, with the same kinds the
            // session runner uses (runner.ts), so a /chat turn shows which tools
            // ran and what they returned, not only its final text. A turn whose
            // last segment ends without a client continuation has no other record
            // of its tool calls.
            onStepFinish: async (step) => {
              for (const tc of step.toolCalls ?? []) {
                const clientOnly = !(tools as Record<string, { execute?: unknown }>)[tc.toolName]?.execute;
                await persistChatStep(clientOnly ? "client-tool-call" : "tool-call", tc.toolName,
                  { toolCallId: tc.toolCallId, input: tc.input });
              }
              for (const tr of step.toolResults ?? []) {
                await persistChatStep("tool-result", tr.toolName, { toolCallId: tr.toolCallId, output: tr.output });
              }
            },
            onFinish: async ({ text, totalUsage }) => {
              await persistChatStep("text", null, { text }, totalUsage);
              await store.finishTurn(turn.id, "completed")
                .catch((e) => console.error("agents: chat persist failed:", e));
            },
          });
          // task-u1: attach usage to the finish part's messageMetadata so
          // /chat's stateless clients (useChat) can read token counts —
          // previously toUIMessageStream() was called with no options, so
          // the finish part shipped as bare {type:"finish",finishReason}
          // and totalUsage never reached the wire (it was only persisted to
          // agents.steps above, for observability). messageMetadata is
          // called on both "start" and "finish" TextStreamParts (ai@6's
          // UIMessageStreamOptions); only "finish" carries totalUsage.
          writer.merge(result.toUIMessageStream({
            messageMetadata: ({ part }) => part.type === "finish" ? { usage: part.totalUsage } : undefined,
          }));
        },
      });
      return createUIMessageStreamResponse({ stream: uiStream });
    }

    // OAuth consent routes: {basePath}/eve/v1/oauth/<connector>/{start,
    // callback}. EXEMPT from proxy auth (channelAuthExemptPattern excludes only
    // session|health|info|eve, so `oauth` falls through to the exemption) — a
    // provider's browser redirect carries no trex JWT; the signed `state` is the
    // sole authenticator (verified inside the handlers before any redirect or
    // token write). Matched BEFORE the channel branch so an agent that happens to
    // declare a channel named "oauth" can't shadow the broker. 404 when no broker
    // is configured (deps.oauth unset).
    const oauthM = path.match(/^\/eve\/v1\/oauth\/([^/]+)\/(start|callback)$/);
    if (oauthM && req.method === "GET") {
      if (!deps.oauth) return json({ error: "oauth not configured" }, 404);
      const [, connector, kind] = oauthM;
      const routeDeps = {
        connector,
        store: deps.oauth.store,
        secret: deps.oauth.secret,
        basePath,
        fetch: deps.oauth.fetch,
      };
      return kind === "start" ? handleOAuthStart(req, routeDeps) : handleOAuthCallback(req, routeDeps);
    }

    // Channel branch: {basePath}/eve/v1/{channelId}{routePath}, where
    // channelId is one of the agent's loaded channels (never `session`/`health`/
    // `info`, which the explicit routes above already handled). Served WITHOUT
    // the x-user-id/JWT the session/chat routes rely on: the proxy exempts these
    // subpaths from pluginAuthz (see plugin/agents.ts) and the adapter's own
    // signature verify() authenticates the caller inside the route handler. The
    // session/chat routes above are untouched — their proxy auth is unchanged.
    if (channelHandler) {
      const ch = path.match(/^\/eve\/v1\/([^/]+)(?:\/.*)?$/);
      // Object.hasOwn (not a truthy index): a request to /eve/v1/constructor/x
      // must NOT match an inherited prototype key — that would enter the layer
      // and 500 on undefined routes. Inherited/unknown keys fall through to the
      // final 404 below. The layer re-guards the same way as defense in depth.
      if (ch && Object.hasOwn(agent.channels, ch[1])) return channelHandler(req);
    }

    return json({ error: "not found" }, 404);
  };
}
