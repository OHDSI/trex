// askCodeAgent — claw's single hand-off to the coding agent. It forwards a
// message to the SHARED Code agent session (opening one on first use) with the
// FULL toolset (no devx mode: see lib/code-session.ts for why) and returns the
// coder's reply with its machine trailer parsed off (see handoff-trailer.ts) —
// `reply` is the prose the channel should see, `trailer` the structured facts
// (track/saved/tests/blocked/needs/done/remaining/triggers) the reply ended
// with, or null when the coder sent none. claw uses it to hand over clear instructions
// and to relay participants' clarified answers; the coder runs its own gated
// planning/implementation from there.
//
// App scoping: the optional `app` input (devx.apps.id, from listApps) is
// honored on the FIRST call of a task — it fixes which app workspace/project
// rules the Code session runs with, and rides every subsequent turn as
// metadata.appId. Once the session exists the stored app wins; a different
// `app` mid-task is ignored (one task = one thread = one app).
import { defineTool } from "eve/tools";
import { apiBase, assertCoderProvider, mintToken, runCodeTurn as runLegacyTurn, type CodeTurnArgs } from "../lib/code-stream.ts";
import { codeProgressOf, runCodeTurn as runEveTurn, type PendingApproval, type TokioClient, type TurnEnd } from "../lib/code-session.ts";
import { tokioClientFromGlobal } from "../lib/tokio.ts";
import { chooseCoderTransport } from "../lib/code-route.ts";
import { parkedReply, postApprovalGates } from "../lib/coder-approval.ts";
import {
  readAutoMode,
  readDecisions,
  readOrchestration,
  recentTeamMessages,
  renderDecisionLedger,
  setAutoReviewSince,
  upsertOrchestration,
  type QueryFn,
} from "../lib/state.ts";
import type { AutoReview } from "../lib/code-session.ts";
import { mirrorEveTurn, type MirrorDeps } from "../lib/chat-mirror.ts";
import { isEvalMode, evalStubs } from "../lib/eval-stubs.ts";
import { postChannelMessage } from "../lib/discord-rest.ts";
import { parseTrailer, type HandoffTrailer } from "../lib/handoff-trailer.ts";

// The eve transport (code-session.ts) reports HOW the turn ended and, when it
// parked on a human approval, which requests are pending. The legacy /stream
// transport reports neither — and a result without them means exactly what its
// absence says: the turn ran to the end.
export interface CodeTurnOutcome {
  chatId: string;
  replyText: string;
  nextCursor?: number;
  reason?: TurnEnd;
  pending?: PendingApproval[];
  // Auto mode: what the coder's reviewer decided during the turn.
  autoReviews?: AutoReview[];
  // The coder's stored session was gone and the turn ran on a fresh one (see
  // code-session.ts's 404 branch) — the thread's earlier context is lost.
  restarted?: boolean;
  // The coder turn the eve read followed (code-session.ts's TurnResult.turnId);
  // stored with nextCursor so resolveCoderApproval's re-attach filters by it.
  turnId?: string;
  // Set only by routeCodeTurn's real branches (absent from existing test
  // stubs by design). Eve turns need mirroring into devx.chats/devx.messages
  // for UI visibility (chat-mirror.ts); the legacy transport already writes
  // those server-side and must never be mirrored a second time.
  transport?: "legacy" | "eve";
}

interface Input {
  message: string;
  app?: string;
  // Files the team attached in the channel (from an <attachments> block),
  // relayed VERBATIM — claw never downloads, describes, or embeds them. The
  // devx side materializes them into the coder's workspace. `author` is the
  // Discord username of whoever posted the file (the block carries it), so
  // the coder can tell whose screenshot/mockup it is.
  attachments?: Array<{ name: string; url: string; contentType?: string; author?: string }>;
}

// Discord sessions carry no trex user; CLAW_CODE_USER_ID pins the Code
// session (workspaces + app ownership are user-scoped) to the deployment's
// devx user so claw's coder sees the same apps/workspaces as the devx UI.
export function effectiveUserId(ctxUserId: string | undefined, env: (k: string) => string | undefined): string | undefined {
  // Empty string counts as unset: the manifest's `${CLAW_CODE_USER_ID:-}`
  // substitution bakes "" into the worker env when the host var is absent.
  if (ctxUserId?.trim()) return ctxUserId;
  const fromEnv = env("CLAW_CODE_USER_ID")?.trim();
  return fromEnv || undefined;
}

// GET /settings answers a bare `null` for an account with no devx.settings
// row (index.ts:1355) — a fresh deployment, not an error — so this must never
// index into the body blind.
export function providerFromSettings(body: unknown): string | undefined {
  const provider = (body as { provider?: unknown } | null)?.provider;
  return typeof provider === "string" ? provider : undefined;
}

// Reads the coder account's provider the SAME way code-stream.ts's
// ensureCoderProvider does (mint the same access token, GET the devx-api
// settings mount) rather than inventing a second path to the same data.
// NOT on the turn path any more: the transport no longer depends on the
// provider, so a turn must not mint, fetch, or fail for a value nothing reads.
// Kept as the other half of chooseCoderTransport's rollback — restoring
// per-provider routing means restoring this call — and deleted with it.
export async function fetchCoderProvider(userId: string): Promise<string | undefined> {
  const token = await mintToken(userId);
  const res = await fetch(`${apiBase()}/settings`, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`coder settings fetch failed: ${res.status}`);
  return providerFromSettings(await res.json().catch(() => null));
}

// Injected so routeCodeTurn can be exercised in tests without ever invoking
// mintToken/Trex.req (mintToken's dynamic import only resolves inside a staged
// worker — see code-stream.ts's header — and Trex.req does not exist outside
// one either).
export interface TransportDeps {
  ensureProvider?: (userId: string) => Promise<void>;
  runLegacy?: (args: CodeTurnArgs) => Promise<CodeTurnOutcome>;
  runEve?: typeof runEveTurn;
  getClient?: () => TokioClient | null;
}

// Real production routing, used only when the caller supplies no runTurn
// override (see askCore below). Exported for testing only.
export async function routeCodeTurn(
  args: CodeTurnArgs,
  startCursor: number,
  deps: TransportDeps = {},
): Promise<CodeTurnOutcome> {
  const ensureProvider = deps.ensureProvider ?? assertCoderProvider;
  const runLegacy = deps.runLegacy ?? runLegacyTurn;
  const runEve = deps.runEve ?? runEveTurn;
  const getClient = deps.getClient ?? tokioClientFromGlobal;

  // Nothing is read to decide this: every provider runs on eve (code-route.ts),
  // and the account's settings row may not even exist yet on a fresh
  // deployment — assertCoderProvider below is what creates it.
  const transport = chooseCoderTransport();
  if (transport === "legacy") return { ...(await runLegacy(args)), transport: "legacy" };

  // devx's buildUserMessage (agent.ts:583) materializes attachments only when
  // userId AND appId AND attachments all hold — with no appId they vanish
  // silently (the turn succeeds, no files land). Fail loudly here instead.
  if (args.attachments?.length && !args.appId) {
    throw new Error("askCodeAgent: attachments need an app (pass `app`) to reach the coder on the eve transport");
  }
  const client = getClient();
  if (!client) throw new Error("askCodeAgent: Trex.req unavailable for the eve transport");
  // Before the turn, not after: devx resolves the engine per turn from the
  // account's settings, so a deployment-pinned provider has to be written
  // first. The legacy transport asserted it inline and nothing routes there
  // now — without this call CLAW_CODER_PROVIDER would be silently inert.
  await ensureProvider(args.userId);
  const onProgress = args.onProgress;
  const result = await runEve(client, {
    codeSessionId: args.chatId,
    message: args.message,
    userId: args.userId,
    startCursor,
    appId: args.appId,
    attachments: args.attachments,
    approvalMode: args.approvalMode,
    senderMessages: args.senderMessages,
    autoReviewSince: args.autoReviewSince,
    // eve's heartbeat carries no activity text (unlike streamTurn's chunk
    // accumulation), so this uses the same fallback summarizeActivity gives
    // before any prose has arrived.
    onHeartbeat: onProgress ? () => onProgress("still working") : undefined,
  });
  return {
    chatId: result.codeSessionId,
    replyText: result.replyText,
    nextCursor: result.nextCursor,
    reason: result.reason,
    pending: result.pending,
    restarted: result.restarted,
    autoReviews: result.autoReviews,
    ...(result.turnId ? { turnId: result.turnId } : {}),
    transport: "eve",
  };
}

// A failed eve turn still read part of the coder's stream (code-session.ts's
// codeProgressOf). Keeping the old cursor would make the next hand-off replay
// all of it, the failed turn's end included. Best effort and silent: the
// caller rethrows the original error, so the channel sees exactly the same
// failure as before, and a failed write here must not replace it.
export async function storeFailedTurnProgress(
  sql: QueryFn,
  sessionId: string,
  appId: string | null,
  e: unknown,
): Promise<void> {
  const progress = codeProgressOf(e);
  if (!progress) return;
  await upsertOrchestration(sql, {
    sessionId,
    codeSessionId: progress.codeSessionId,
    eventCursor: progress.nextCursor,
    appId,
    codeTurnId: progress.turnId ?? null,
  }).catch((err) => console.error(`claw: could not store the coder cursor after a failed turn (session ${sessionId}):`, err));
}

export async function askCore(
  sql: QueryFn,
  ctx: { sessionId: string; userId: string; channelId?: string },
  input: Input,
  // Injected for testability; tests pass a stub so askCore's orchestration can
  // be exercised without a live coder. Omitted (production) routes for real
  // via routeCodeTurn, chosen by the account's provider.
  runTurn?: (args: CodeTurnArgs) => Promise<CodeTurnOutcome>,
  // Injected for testability, same as runTurn — production omits it and
  // chat-mirror.ts's real mintToken/ensureChat/fetch are used.
  mirrorDeps?: MirrorDeps,
): Promise<{ reply: string; trailer: HandoffTrailer | null }> {
  const prior = await readOrchestration(sql, ctx.sessionId);
  // codeSessionId now holds the devx chat id; the stored app wins once the chat
  // exists, the input picks it on first use only.
  const appId = prior?.codeSessionId ? prior.appId : (input.app ?? prior?.appId ?? null);
  if (prior?.codeSessionId && input.app && input.app !== prior.appId) {
    console.warn(`claw: askCodeAgent ignored app change '${input.app}' — chat is fixed to '${prior.appId}'`);
  }
  // While this hand-off is blocked, claw can post nothing else to the channel —
  // the heartbeat is the only sign of life the thread gets for a long step. No
  // channel, no timer: a channelId-less caller (no ctx.metadata.channelId) gets
  // no onProgress at all, rather than a no-op that still burns an interval for
  // nothing.
  const onProgress = ctx.channelId
    ? (note: string) => {
        // Fire-and-forget: a failed heartbeat must never fail the turn — a
        // Discord outage must not break a coding hand-off.
        postChannelMessage(fetch, {
          botToken: Deno.env.get("DISCORD_BOT_TOKEN")!,
          channelId: ctx.channelId!,
          content: `Still on it: ${note}`,
        }).catch(() => {});
      }
    : undefined;
  // Prepend what the team already settled, so the coder (and claw, reading its
  // own reply back) is never re-asked something a hand-off ago already
  // answered.
  const ledger = renderDecisionLedger(await readDecisions(sql, ctx.sessionId));
  const message = ledger ? `${ledger}${input.message}` : input.message;
  const auto = await readAutoMode(sql, ctx.sessionId);
  // Reviews are listed from the thread's cursor, so the ones made after an
  // earlier turn parked and resumed are reported here rather than lost. No
  // cursor yet: this turn's start.
  const reviewSince = prior?.autoReviewSince ?? new Date().toISOString();
  const turnArgs: CodeTurnArgs = {
    chatId: prior?.codeSessionId ?? null,
    message,
    userId: ctx.userId,
    appId,
    ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    ...(onProgress ? { onProgress } : {}),
    approvalMode: auto ? "auto" : "ask",
    ...(auto ? { autoReviewSince: reviewSince } : {}),
    senderMessages: await recentTeamMessages(sql, ctx.sessionId),
  };
  let outcome: CodeTurnOutcome;
  try {
    outcome = runTurn ? await runTurn(turnArgs) : await routeCodeTurn(turnArgs, prior?.eventCursor ?? 0);
  } catch (e) {
    await storeFailedTurnProgress(sql, ctx.sessionId, appId, e);
    throw e;
  }
  // The cursor is what a re-attach resumes from after a parked approval, so it
  // must be stored on EVERY turn. The legacy /stream path reports none (each
  // turn streams to completion there) and keeps writing 0.
  await upsertOrchestration(sql, {
    sessionId: ctx.sessionId,
    codeSessionId: outcome.chatId,
    eventCursor: outcome.nextCursor ?? 0,
    appId,
    codeTurnId: outcome.turnId ?? null,
  });
  // A restart is invisible from the channel otherwise: the coder simply stops
  // remembering the thread, which reads as a bug. Same posting mechanism as the
  // heartbeat and the approval gates, and a Discord failure must not fail the
  // turn — the coder's work is already done by here.
  if (outcome.restarted && ctx.channelId) {
    const botToken = Deno.env.get("DISCORD_BOT_TOKEN");
    if (botToken) {
      await postChannelMessage(fetch, {
        botToken,
        channelId: ctx.channelId,
        content:
          "Note: I lost my working context from earlier in this thread and picked up on a fresh session. " +
          "I'll re-establish whatever is needed from here.",
      }).catch((e) => console.error("claw: failed to post the coder session-restart notice:", e));
    }
  }
  // Eve turns never touch devx.chats/devx.messages themselves (see
  // chat-mirror.ts) — mirror this turn so the devx UI shows it, same as the
  // legacy transport already does server-side. Never for legacy: that would
  // double-write what /stream already persisted.
  if (outcome.transport === "eve") {
    await mirrorEveTurn(sql, {
      sessionId: ctx.sessionId,
      userId: ctx.userId,
      appId,
      existingDevxChatId: prior?.devxChatId ?? null,
      userMessage: message,
      replyText: outcome.replyText,
    }, mirrorDeps);
  }
  const reviews = await reportAutoReviews(sql, ctx.sessionId, outcome.autoReviews, reviewSince);
  // Parked on a human: the coder's turn is still open, so the channel gets the
  // gate and claw gets the requestIds — NOT a reply to relay. Sending the coder
  // another message here would start a second turn on top of the parked one.
  if (outcome.reason === "input-requested") {
    const pending = outcome.pending ?? [];
    const posted = await postApprovalGates(fetch, {
      botToken: Deno.env.get("DISCORD_BOT_TOKEN"),
      channelId: ctx.channelId,
      pending,
    });
    return { reply: withAutoReviews(parkedReply(pending, posted), reviews), trailer: null };
  }
  // The coder ends its reply with a machine trailer (see prompts_channel.ts's
  // <reply_contract>); strip it from what the channel sees and hand the parsed
  // facts back alongside.
  const { trailer, body } = parseTrailer(outcome.replyText);
  if (!trailer && body.trim()) warnMissingTrailer(outcome.chatId);
  return { reply: withAutoReviews(body, reviews), trailer };
}

export function withAutoReviews(reply: string, rendered: string): string {
  return rendered ? `${reply}\n\n${rendered}` : reply;
}

// The reviews listed since the thread's cursor that it has not been told
// about yet, rendered, with the cursor advanced past them. `reviews` is
// undefined when nothing was listed (ask mode, or the listing failed): the
// cursor then stays where it is. The server filters `since` at microsecond
// precision but reports createdAt in milliseconds, so the newest review
// already reported can come back once more — dropped here.
export async function reportAutoReviews(
  sql: QueryFn,
  sessionId: string,
  reviews: AutoReview[] | undefined,
  since: string,
): Promise<string> {
  if (!reviews) return "";
  const after = Date.parse(since);
  const fresh = reviews.filter((r) => !r.createdAt || !(Date.parse(r.createdAt) <= after));
  let cursor = since;
  for (const r of fresh) {
    if (r.createdAt && Date.parse(r.createdAt) > Date.parse(cursor)) cursor = r.createdAt;
  }
  await setAutoReviewSince(sql, sessionId, cursor);
  return renderAutoReviews(fresh);
}

// The thread hears about blocked actions and gets one line counting the
// approved ones; individual approvals would only be noise.
export function renderAutoReviews(reviews: AutoReview[]): string {
  const approved = reviews.filter((r) => r.decision === "approve").length;
  const blocked = reviews.filter((r) => r.decision === "deny");
  const lines: string[] = [];
  if (approved > 0) lines.push(`Auto review approved ${approved} action${approved === 1 ? "" : "s"} without asking.`);
  for (const b of blocked) lines.push(`Blocked ${b.tool}: ${b.rationale ?? "no reason given"}`);
  return lines.join("\n");
}

// A finished coder reply without the <handoff> line means the coder did not
// run with the channel profile's reply contract; claw then falls back to the
// prose. Logged once per coder session so the regression is visible without
// flooding the log.
const warnedMissingTrailer = new Set<string>();
export function warnMissingTrailer(codeSessionId: string): void {
  if (warnedMissingTrailer.has(codeSessionId)) return;
  warnedMissingTrailer.add(codeSessionId);
  console.warn(`claw: coder session ${codeSessionId} replied without a <handoff> trailer; falling back to the prose`);
}

export default defineTool({
  description:
    "Send a message to the shared coding-agent session and return its reply. " +
    "It continues the SAME session across calls. Stop the coder only at the gates your " +
    "skill names — the design/plan gates (FULL track), a change of scope, anything outside " +
    "its worktree, credentials, destructive steps, and commit/PR — e.g. 'run your " +
    "brainstorming skill and present options, do not write code, stop'. Everything inside " +
    "approved work is the coder's to do without stopping: give it standing authority to " +
    "diagnose, retry, rebuild and adjust how it verifies, and keep each message to the goal, " +
    "the acceptance check and the hard limits. Every message you " +
    "send is YOUR OWN summary, in your own words, of what's needed — including a clarified " +
    "answer, never a copy of a channel message. To the coder you are one person: never " +
    "mention a team, channel, thread, participant, or Discord. Pass `app` (a devx app id " +
    "from listApps) on the FIRST call when the task targets an existing app — it fixes the " +
    "coder's workspace and project rules for the whole task and cannot be changed later.",
  inputSchema: {
    type: "object",
    properties: {
      message: {
        type: "string",
        description:
          "The clear single-step instruction, answer, or message for the coding agent — always " +
          "YOUR OWN summary in the first person singular, never a copied channel message, and " +
          "never naming a team, channel, thread, participant, or Discord.",
      },
      app: {
        type: "string",
        description:
          "Optional devx app id (from listApps) scoping the task to that app's workspace and project rules. Only honored on the first call of a task.",
      },
      attachments: {
        type: "array",
        description:
          "Files the team attached in the channel, copied VERBATIM from the message's <attachments> block (name/url/contentType/author) — or from an [attachment: {...}] entry in the thread/channel history block when the file was posted in an earlier message. They are materialized into the coder's workspace automatically — do not download, describe, or paste them anywhere yourself. Never claim a file is available to the coder before relaying it here.",
        items: {
          type: "object",
          properties: {
            name: { type: "string", description: "Filename as attached, e.g. screen.png." },
            url: { type: "string", description: "The attachment url from the <attachments> block, unchanged." },
            contentType: { type: "string", description: "MIME type when present, e.g. image/png." },
            author: { type: "string", description: "Who posted the file (the entry's author), unchanged, when present." },
          },
          required: ["name", "url"],
        },
      },
    },
    required: ["message"],
  },
  execute: (input, ctx) => {
    if (isEvalMode(ctx)) return evalStubs.askCodeAgent((input as Input).message);
    if (!ctx?.sql) throw new Error("askCodeAgent: ctx.sql unavailable");
    const userId = effectiveUserId(ctx.userId, (k) => Deno.env.get(k));
    // The coder chat is user-scoped (workspaces, app ownership, minted token
    // subject); without a resolvable user there is nothing to talk to.
    if (!userId) throw new Error("askCodeAgent: no user id (set CLAW_CODE_USER_ID)");
    const channelId = (ctx.metadata as { channelId?: string } | undefined)?.channelId;
    return askCore(ctx.sql, { sessionId: ctx.sessionId, userId, channelId }, input as Input);
  },
});
