// Mid-turn context compaction, modelled on OpenAI Codex's: compact.ts's
// maybeCompact only runs BEFORE a turn, so a single long turn (a coder doing
// 100+ tool steps) could outgrow the window and fail. This runs inside
// streamText's prepareStep, between steps, and replaces the older part of the
// in-flight message list with a summary.
//
// Kept verbatim: the system prompt (streamText carries it separately, so it is
// never in this list), every user message newest-first within a token budget,
// and the last few steps, whole — a step is an assistant message plus the
// tool messages after it, so a split there can never orphan a tool-result.
// Summarized: everything else (older assistant text, tool calls and results,
// and any earlier summary), via the same summarizer compact.ts uses.
//
// Persisted as a "compaction" step flagged `midTurn: true` (history.ts reads
// it on replay — see assembleHistory). The payload carries what replay needs
// to rebuild exactly what the model saw: `prefix` (the kept user messages,
// the summary, and any kept message that is NOT one of this turn's own steps)
// and `summarizedToolCallIds` (this turn's steps that the summary replaced).
// Two counts cover what ids cannot: `steeredInPrefix`, how many of the turn's
// steered messages (steer.ts, persisted as `user-message` steps, in order) sit
// before the split — kept in the prefix or summarized, either way not to be
// replayed from their own steps again — and `summarizedTextChars`, how much of
// the turn's text (persisted once, as one concatenated `text` step) belonged
// to summarized steps. Everything else replays from the turn's own steps.
// deno-lint-ignore-file no-explicit-any
import { type ContextConfig, estimateTokens, shouldCompact } from "./budget.ts";
import { buildSummarizationRequest, flattenForSummary, runOnCompact, SUMMARY_WINDOW_SHARE } from "./compact.ts";
import { capHookOutput } from "./hook-output.ts";
import { MID_TURN_SUMMARY_PREFIX, SUMMARY_PREFIX } from "./prompts.ts";
import { TRUNCATION_HEADER_OVERHEAD, truncateMiddle } from "./truncate.ts";
import type { ModelMessage } from "./history.ts";
import { IMAGE_TOKEN_ESTIMATE, mediaAwareJson } from "../tool-media.ts";
import type { AgentEvent } from "../events.ts";
import type { AgentConfig, HookCtx } from "../../eve-shim/types.ts";

export { MID_TURN_SUMMARY_PREFIX };

/** How many of the most recent steps survive a mid-turn compaction verbatim. */
export const MID_TURN_KEEP_STEPS = 3;

/** Token budget for the user messages kept verbatim (Codex keeps ~20k). */
export const USER_MESSAGE_BUDGET_TOKENS = 20_000;

/** A compaction must summarize at least this share of the prompt to be worth a model call. */
export const MIN_SUMMARIZED_SHARE = 0.1;

export interface MidTurnPlan {
  users: any[];
  summarize: any[];
  tail: any[];
  splitIndex: number;
}

export interface MidTurnCheckpoint {
  midTurn: true;
  summary: string;
  prefix: unknown[];
  summarizedToolCallIds: string[];
  steeredInPrefix: number;
  summarizedTextChars: number;
  tokensBefore: number;
  tokensAfter: number;
}

// Inline images (tool-media.ts) count as a fixed estimate, not by base64 length.
const tokensOf = (v: unknown) => {
  const { json, images } = mediaAwareJson(v);
  return estimateTokens(json) + images * IMAGE_TOKEN_ESTIMATE;
};

/** A message a compaction produced (pre-turn or mid-turn), as opposed to something the user said. */
export function isSummaryMessage(m: any): boolean {
  return m?.role === "user" && typeof m.content === "string" &&
    (m.content.startsWith(SUMMARY_PREFIX) || m.content.startsWith(MID_TURN_SUMMARY_PREFIX));
}

function userText(m: any): string | null {
  if (typeof m.content === "string") return m.content;
  if (!Array.isArray(m.content)) return null;
  const texts = m.content.filter((p: any) => p?.type === "text" && typeof p.text === "string");
  return texts.length === m.content.length ? texts.map((p: any) => p.text).join("\n") : null;
}

/**
 * The user messages to keep, newest first within `budgetTokens`, returned in
 * their original order. The one that crosses the budget is truncated to what
 * is left (or dropped, when it cannot be truncated); anything older is dropped.
 */
export function selectUserMessages(msgs: any[], budgetTokens = USER_MESSAGE_BUDGET_TOKENS): any[] {
  const kept: any[] = [];
  let remaining = budgetTokens;
  for (let i = msgs.length - 1; i >= 0 && remaining > 0; i--) {
    const m = msgs[i];
    const text = userText(m);
    const cost = text !== null ? estimateTokens(text) : tokensOf(m.content);
    if (cost <= remaining) {
      kept.unshift(m);
      remaining -= cost;
      continue;
    }
    const chars = remaining * 4 - TRUNCATION_HEADER_OVERHEAD;
    if (text !== null && chars > 0) kept.unshift({ role: "user", content: truncateMiddle(text, chars) });
    break;
  }
  return kept;
}

function textChars(m: any): number {
  if (typeof m.content === "string") return m.content.length;
  if (!Array.isArray(m.content)) return 0;
  let n = 0;
  for (const p of m.content) if (p?.type === "text" && typeof p.text === "string") n += p.text.length;
  return n;
}

function toolCallIds(msgs: any[]): string[] {
  const ids: string[] = [];
  for (const m of msgs) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const p of m.content) if (p?.type === "tool-call") ids.push(String(p.toolCallId));
  }
  return ids;
}

// Defensive: a split at an assistant message cannot orphan a result, but a
// provider rejects the whole request if one ever slips through.
function dropOrphanResults(msgs: any[]): any[] {
  const calls = new Set(toolCallIds(msgs));
  const out: any[] = [];
  for (const m of msgs) {
    if (m.role !== "tool" || !Array.isArray(m.content)) {
      out.push(m);
      continue;
    }
    const content = m.content.filter((p: any) => p?.type !== "tool-result" || calls.has(String(p.toolCallId)));
    if (content.length > 0) out.push(content.length === m.content.length ? m : { ...m, content });
  }
  return out;
}

/**
 * Splits `messages` into what survives and what is summarized, or null when
 * there is nothing worth summarizing. Tries to keep `keepSteps` recent steps
 * and keeps fewer only when the older part would otherwise be below
 * `minSummarizeTokens` — huge recent tool output is exactly when that matters.
 */
export function planMidTurnCompaction(
  messages: any[],
  opts: { keepSteps?: number; userBudgetTokens?: number; minSummarizeTokens?: number } = {},
): MidTurnPlan | null {
  const keepSteps = opts.keepSteps ?? MID_TURN_KEEP_STEPS;
  for (let k = keepSteps; k >= 1; k--) {
    let seen = 0;
    let split = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "assistant" && ++seen === k) {
        split = i;
        break;
      }
    }
    if (split <= 0) continue;
    const head = messages.slice(0, split);
    const keepInPlace = (m: any) => m.role === "system" || (m.role === "user" && !isSummaryMessage(m));
    const summarize = head.filter((m) => !keepInPlace(m));
    if (summarize.length === 0) continue;
    if (opts.minSummarizeTokens !== undefined && tokensOf(summarize) < opts.minSummarizeTokens) continue;
    const system = head.filter((m) => m.role === "system");
    const users = selectUserMessages(head.filter((m) => m.role === "user" && !isSummaryMessage(m)), opts.userBudgetTokens);
    return { users: [...system, ...users], summarize, tail: dropOrphanResults(messages.slice(split)), splitIndex: split };
  }
  return null;
}

/**
 * Per-turn compaction state for prepareStep. streamText hands prepareStep the
 * FULL uncompacted list on every step (initial messages + every response so
 * far) and applies an override to that one step only, so once compacted the
 * checkpoint has to be re-applied to every later step: `prefix` replaces the
 * first `coveredLen` messages of whatever streamText passes in.
 */
export function makeMidTurnCompactor(deps: {
  config: ContextConfig;
  window: number;
  // System prompt + tool schemas, which the messages do not include.
  prefixTokens: number;
  // How many leading messages streamText was given (history + the turn's user
  // message) — i.e. which messages are NOT this turn's own steps.
  initialMessageCount: number;
  turnId: string;
  callModel: (req: { system: string; messages: ModelMessage[] }) => Promise<string>;
  persist: (checkpoint: MidTurnCheckpoint) => Promise<void> | void;
  emit?: (e: AgentEvent) => void;
  onCompact?: AgentConfig["onCompact"];
  hookCtx?: HookCtx;
  // Applied to the effective list before anything is estimated or kept, so
  // the size this sees is the size the model gets: runner.ts passes the
  // per-request image cap (tool-media.ts limitRequestImages), without which
  // every image of the turn would count although only the newest are sent.
  shapeMessages?: (messages: any[]) => any[];
}) {
  let state: {
    prefix: any[];
    coveredLen: number;
    nonStepCount: number;
    summarizedIds: string[];
    steeredInPrefix: number;
    summarizedTextChars: number;
  } | undefined;
  // Raw message count the previous step was built from, to size what arrived since.
  let lastRawLen: number | undefined;
  // One failed summarization per turn is enough: retrying a broken summarizer
  // on every remaining step would add a model call (and its retries) per step
  // to a turn that is already struggling.
  let disabled = false;

  const prepare = async (args: { messages: any[]; steps?: any[] }): Promise<any[] | undefined> => {
    const raw = args.messages;
    const joined = state ? [...state.prefix, ...raw.slice(state.coveredLen)] : raw;
    const effective = deps.shapeMessages ? deps.shapeMessages(joined) : joined;
    const unchanged = state || effective !== raw ? effective : undefined;
    const sinceLast = lastRawLen === undefined ? undefined : raw.slice(lastRawLen);
    lastRawLen = raw.length;
    if (disabled) return unchanged;

    const estimate = tokensOf(effective) + deps.prefixTokens;
    // The provider's own count for the previous request, plus what was appended
    // since, catches content the char/4 estimate under-counts (dense code).
    const observedPrev = args.steps?.at(-1)?.usage?.inputTokens;
    const observed = typeof observedPrev === "number" && sinceLast ? observedPrev + tokensOf(sinceLast) : 0;
    const inputTokens = Math.max(estimate, observed);
    const { config } = deps;
    if (!shouldCompact({ inputTokens, window: deps.window, fraction: config.compactAtFraction, ceiling: config.compactAtTokens })) {
      return unchanged;
    }
    const plan = planMidTurnCompaction(effective, { minSummarizeTokens: Math.ceil(estimate * MIN_SUMMARIZED_SHARE) });
    if (!plan) return unchanged;

    const hookInfo = { messageCount: effective.length, tokenEstimate: inputTokens };
    let summary: string;
    try {
      const preserved = await runOnCompact(deps.onCompact, deps.hookCtx, "pre", hookInfo);
      const extra = preserved === undefined ? "" : `\n${(await capHookOutput(preserved)).text}`;
      // The summarizer gets a window too: cap each tool output, then the whole.
      const transcript = flattenForSummary(plan.summarize, { maxOutputChars: config.freshToolOutputChars }) + extra;
      const maxChars = Math.max(0, Math.floor(deps.window * 0.5 * 4) - TRUNCATION_HEADER_OVERHEAD);
      const raw = await deps.callModel(buildSummarizationRequest(truncateMiddle(transcript, maxChars), config));
      const cap = Math.max(0, Math.floor(deps.window * SUMMARY_WINDOW_SHARE * 4) - TRUNCATION_HEADER_OVERHEAD);
      summary = truncateMiddle(raw, cap);
    } catch (err) {
      // Never fail the turn because the summarizer did: send the uncompacted
      // messages and let the provider decide, as before this existed.
      console.warn("[agents] mid-turn summarization failed, continuing uncompacted:", err);
      disabled = true;
      return unchanged;
    }

    const summaryMsg = { role: "user" as const, content: MID_TURN_SUMMARY_PREFIX + summary };
    const next = [...plan.users, summaryMsg, ...plan.tail];
    const tokensAfter = tokensOf(next) + deps.prefixTokens;
    if (tokensAfter >= estimate) {
      console.warn("[agents] mid-turn compaction would not shrink the prompt; skipping it");
      return unchanged;
    }

    const nonStepCount = state ? state.nonStepCount : deps.initialMessageCount;
    const tailNonStep = plan.tail.slice(0, Math.max(0, nonStepCount - plan.splitIndex));
    const summarizedIds = [...new Set([...(state?.summarizedIds ?? []), ...toolCallIds(plan.summarize)])];
    // This turn's own steps that the split moved out of the verbatim part:
    // everything before the split that is not a non-step message. A user
    // message there is a steered one (the turn's own user message and
    // history are non-step), and an assistant message there carried text
    // the summary now stands for.
    const stepHead = effective.slice(nonStepCount, plan.splitIndex);
    const steeredInPrefix = (state?.steeredInPrefix ?? 0) +
      stepHead.filter((m) => m.role === "user" && !isSummaryMessage(m)).length;
    const summarizedTextChars = (state?.summarizedTextChars ?? 0) +
      stepHead.filter((m) => m.role === "assistant").reduce((n, m) => n + textChars(m), 0);
    state = {
      prefix: next,
      coveredLen: raw.length,
      nonStepCount: plan.users.length + 1 + tailNonStep.length,
      summarizedIds,
      steeredInPrefix,
      summarizedTextChars,
    };
    try {
      await deps.persist({
        midTurn: true,
        summary,
        prefix: [...plan.users, summaryMsg, ...tailNonStep],
        summarizedToolCallIds: summarizedIds,
        steeredInPrefix,
        summarizedTextChars,
        tokensBefore: inputTokens,
        tokensAfter,
      });
    } catch (e) {
      console.error("[agents] failed to persist the mid-turn compaction step:", e);
    }
    try {
      deps.emit?.({ type: "context.compacted", data: { via: "summary", replacedTurnSeqTo: -1, midTurn: true, turnId: deps.turnId } });
    } catch (e) {
      console.error("[agents] failed to publish the mid-turn compaction event:", e);
    }
    await runOnCompact(deps.onCompact, deps.hookCtx, "post", hookInfo);
    return next;
  };

  return { prepare };
}
