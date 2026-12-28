// The one-shot approval gate a needsApproval tool call passes before it may
// execute: sticky-consent lookup, escalate verdict, and — when the verdict is
// `gate` — the approval row, the `input.requested` event and the poll that
// waits for a human. Lifted verbatim out of toolset.ts's authoredTool so the
// external-engine path (service/engine/delegate.ts's engine runs its OWN
// tools and never reaches authoredTool) gates through the same code rather
// than a second copy that can drift on what "gated" means.
import type { AgentStore } from "./store.ts";
import type { AgentEvent } from "./events.ts";
import { DEFAULT_ESCALATE_LIST, type EscalateList, matchEscalate, resolveApproval } from "./approval-policy.ts";
import { autoReview, type AutoReviewStore, type GenerateFn, type ReviewContext, READ_ONLY_RULE, rootUserMessages } from "./auto-review.ts";
import { readOnlyCommandToRun } from "./read-only-command.ts";
import { coarseScopeKey, legacyScopeKey } from "./scope-key.ts";

// Exported for tests. An explicit approvalPollMs stays flat (tests depend on a
// deterministic cadence); the default doubles to a 5s ceiling, cutting a
// 30-minute park from ~3600 round-trips to ~370.
// How long an unanswered gate waits before it is announced again.
const REMINDER_MS = 5 * 60_000;
export const INITIAL_POLL_MS = 500;
export function nextPollDelay(current: number, flat: number | undefined): number {
  // A non-positive flat value (e.g. approvalPollMs: 0) is not a valid flat
  // cadence — busy-looping getApprovalDecision for up to 30 minutes — so it
  // falls back to the default backoff schedule instead.
  return flat !== undefined && flat > 0 ? flat : Math.min(current * 2, 5_000);
}

// Only the three store calls the gate makes, so a caller outside handler.ts's
// Deps (a test, an engine) can supply what it has — same posture as
// DelegatedTurnOpts.store.
export type ApprovalGateStore = Pick<AgentStore, "getToolConsent" | "createApproval" | "getApprovalDecision">;

export interface ApprovalGateOpts {
  toolName: string;
  input: unknown;
  // Already derived by the caller (deriveScopeKey), because the engine path
  // must map the SDK's argument names onto devx's first (engine/tool-input.ts).
  scopeKey: string;
  sessionId: string;
  store?: ApprovalGateStore;
  turnId?: string;
  emit?: (e: AgentEvent) => void;
  userId?: string;
  plugin?: string;
  agentName?: string;
  unattended?: boolean;
  channelBound?: boolean;
  // See approval-policy.ts's ApprovalPolicyInput.approverReachable. Absent is
  // "no approver", so an unwired caller keeps denying hard-tier calls.
  approverReachable?: boolean;
  // ToolDef needsApproval "human": always a person's decision. Bypasses sticky
  // consent and the auto-mode reviewer — an LLM approving a plan on the team's
  // behalf is exactly what such a gate exists to prevent.
  humanOnly?: boolean;
  escalate?: EscalateList;
  approvalPollMs?: number;
  approvalTimeoutMs?: number;
  // An aborted turn stops waiting for a decision that can no longer drive
  // anything. authoredTool passes the abortSignal ai hands its execute; the
  // engine path passes the turn's.
  signal?: AbortSignal;
  // Auto mode (auto-review.ts): with approvalMode "auto" and a reviewer, a
  // gate is put to the reviewer before any human is asked.
  approvalMode?: "ask" | "auto";
  // Shown to the auto-mode reviewer (auto-review.ts's buildReviewInput).
  toolDescription?: string;
  // Called when a rule, not a person or the reviewer, allowed the call, with
  // the input to run in its place (read-only-command.ts's readOnlyCommandToRun).
  onRuleAllowed?: (inputToRun: Record<string, unknown>) => void;
  // Where the agent works and where its own skills live, also for the
  // reviewer: a write inside the workspace or its scratch directory is the
  // project's own, and a skill script the command runs is shown to it.
  reviewContext?: ReviewContext;
  reviewer?: {
    generate: GenerateFn;
    store: AutoReviewStore & Pick<AgentStore, "recordAutoReview"> & {
      getSession(id: string): Promise<{ parent_session_id?: string | null } | null>;
      getApprovalMode?(id: string): Promise<"ask" | "auto">;
    };
  };
}

// Sessions nest this deep at most before the walk gives up.
const MAX_SESSION_DEPTH = 16;

// The session at the top of `sessionId`'s parent chain: the conversation a
// person is actually in. A broken chain (a missing session, a cycle, too
// deep) stops at the last session found, still marked a child.
async function rootSessionOf(
  store: { getSession(id: string): Promise<{ parent_session_id?: string | null } | null> },
  sessionId: string,
): Promise<{ id: string; isChild: boolean }> {
  let id = sessionId;
  const seen = new Set([id]);
  for (let depth = 0; depth < MAX_SESSION_DEPTH; depth++) {
    const parent = (await store.getSession(id))?.parent_session_id;
    if (!parent || seen.has(parent)) break;
    seen.add(parent);
    id = parent;
  }
  return { id, isChild: id !== sessionId };
}

// `null` means the call may proceed; `{ error }` is the refusal to hand back
// to the caller as the tool's result.
export async function runApprovalGate(o: ApprovalGateOpts): Promise<{ error: string } | null> {
  const { store, turnId, emit, userId, plugin, agentName, toolName, input, scopeKey } = o;
  // A sticky decision short-circuits the one-shot flow entirely.
  // Only consulted when there's an identity to key it on — an
  // anonymous session (no userId, e.g. no x-user-id header) has no
  // consent to look up and always goes through the per-call approval
  // flow below, same as when there is no sticky consent at all.
  let consent: "always" | "never" | null = null;
  if (store && userId && plugin && agentName && !o.humanOnly) {
    consent = await store.getToolConsent(userId, plugin, agentName, toolName, scopeKey);
    if (consent === null) {
      // A stored row is matched by EXACT scope_key (store.ts's getToolConsent),
      // so giving Bash keys a subcommand orphaned every consent recorded under
      // the old coarse key. Honouring a `never` from it keeps a standing
      // refusal refusing; an `always` is deliberately NOT honoured, because a
      // grant on `git` never covered `git push` and must not silently widen
      // into it. Fail-safe in both directions, so no rows need deleting.
      const legacy = legacyScopeKey(toolName, input, scopeKey);
      const older = [coarseScopeKey(scopeKey), legacy, legacy && coarseScopeKey(legacy)];
      for (const key of new Set(older.filter((k): k is string => !!k))) {
        const prior = await store.getToolConsent(userId, plugin, agentName, toolName, key);
        if (prior === "never") {
          consent = "never";
          break;
        }
      }
    }
  }
  const verdict = resolveApproval({
    toolName,
    scopeKey,
    consent,
    unattended: o.unattended === true,
    channelBound: o.channelBound === true,
    approverReachable: o.approverReachable === true,
    humanOnly: o.humanOnly === true,
    escalate: o.escalate ?? DEFAULT_ESCALATE_LIST,
  });
  if (verdict.outcome === "deny") {
    return verdict.reason === "consent-never"
      ? { error: "denied by user" }
      : { error: "requires approval but this session has no approver" };
  }
  if (verdict.outcome === "gate") {
    if (!store || !turnId || !emit) {
      return { error: "approval required — use the session API" };
    }
    const reviewStore = o.reviewer?.store;
    const root = reviewStore ? await rootSessionOf(reviewStore, o.sessionId) : undefined;
    // The mode as it is NOW, on the root session (a child follows the
    // conversation that started it): the owner switching auto off reaches a
    // running turn and its running children at their next gate. The value
    // read at turn start is the fallback for a store that cannot say.
    let mode = o.approvalMode;
    if (reviewStore?.getApprovalMode && root) {
      mode = await reviewStore.getApprovalMode(root.id).catch((e) => {
        console.error(`agents: reading the approval mode of ${root.id} failed (asking a human):`, e);
        return "ask" as const;
      });
    }
    if (mode === "auto" && !o.humanOnly && o.reviewer && reviewStore && root) {
      const decision = await autoReview({
        toolName,
        toolDescription: o.toolDescription,
        input,
        tier: matchEscalate(o.escalate ?? DEFAULT_ESCALATE_LIST, toolName, scopeKey),
        sessionId: o.sessionId,
        turnId,
        store: reviewStore,
        generate: o.reviewer.generate,
        isChild: root.isChild,
        rootUserMessages: root.isChild ? rootUserMessages(await reviewStore.getHistory(root.id)) : undefined,
        context: o.reviewContext,
        signal: o.signal,
      });
      // A turn aborted while its action was under review runs nothing and
      // asks no one.
      if (decision.kind === "aborted" || o.signal?.aborted) return { error: "turn aborted" };
      if (decision.kind !== "ask") {
        const { risk, authorization, rationale } = decision.review;
        await reviewStore.recordAutoReview(
          o.sessionId,
          turnId,
          toolName,
          input,
          scopeKey,
          decision.kind === "allow" ? "approve" : "deny",
          { risk, authorization, rationale, ...(decision.kind === "allow" && decision.rule ? { rule: decision.rule } : {}) },
        );
        if (decision.kind !== "allow") return { error: decision.message };
        if (decision.rule === READ_ONLY_RULE) {
          const { command } = input as { command: string };
          o.onRuleAllowed?.({ ...(input as Record<string, unknown>), command: readOnlyCommandToRun(command) });
        }
        return null;
      }
      // "ask": the reviewer could not or should not decide; a human does.
    }
    const requestId = await store.createApproval(o.sessionId, turnId, toolName, input, scopeKey);
    emit({
      type: "input.requested",
      data: { turnId, requests: [{ requestId, action: { kind: "tool-call", callId: requestId, toolName, input } }] },
    });
    // 7 of 43 real gates were clicked after the 5-minute poll window had
    // already given up (median human response was ~15 minutes). Raised to
    // 30 minutes; caller override (tests, other callers) is unchanged.
    // plugins/devx/fn-claude-code/server.js's PERMISSION_WAIT_MS is this plus a
    // one-minute margin: on the delegated path the sidecar polls for the
    // decision file in parallel and its timer starts FIRST, so the margin is
    // what makes this gate — not that one — the side that decides. Raising
    // this number means raising that one too.
    const deadline = Date.now() + (o.approvalTimeoutMs ?? 1_800_000);
    // An explicit approvalPollMs stays flat — tests depend on a
    // deterministic cadence. The default backs off 500ms -> 5s, cutting
    // a 30-minute park from ~3600 round-trips to ~370.
    const flat = o.approvalPollMs;
    // A non-positive flat (approvalPollMs: 0) must not seed the loop at
    // 0ms either — see nextPollDelay's own guard above.
    let wait = flat !== undefined && flat > 0 ? flat : INITIAL_POLL_MS;
    let decision: string | null = null;
    // Re-announce an unanswered gate periodically. A channel moves on: the card
    // scrolls away, or the person who could answer it was not looking when it
    // was posted, and the gate then expires in silence. Re-emitting the SAME
    // requestId is idempotent for the relay — a consumer re-posts the card and
    // the decision still resolves the original request.
    //
    // Only reaches a channel while something is attached to the stream (the
    // live-only input.requested is not replayed, by design — see events.ts), so
    // it covers the case where the coder parks again mid-turn with the relay
    // still reading. The first gate of a turn, posted after the relay has
    // detached, is not re-announced by this alone.
    let nextReminder = Date.now() + REMINDER_MS;
    while (Date.now() < deadline) {
      // Checked at the top of the tick rather than racing the sleep: one
      // poll interval of lateness is cheaper than a second timer per wait.
      if (o.signal?.aborted) return { error: "turn aborted" };
      decision = await store.getApprovalDecision(requestId);
      if (decision) break;
      if (Date.now() >= nextReminder) {
        nextReminder = Date.now() + REMINDER_MS;
        emit({
          type: "input.requested",
          data: {
            turnId,
            requests: [{ requestId, action: { kind: "tool-call", callId: requestId, toolName, input } }],
            reminder: true,
          },
        });
      }
      await new Promise((r) => setTimeout(r, wait));
      wait = nextPollDelay(wait, flat);
    }
    if (decision !== "approve") {
      return { error: decision === "deny" ? "denied by user" : "approval timed out" };
    }
  }
  // verdict.outcome === "allow" falls through to execute.
  return null;
}
