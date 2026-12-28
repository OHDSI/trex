// Context-checkpoint summarization: builds the request that asks a model for
// a handoff summary of the turns being compacted away, and runs it. See
// prompts.ts for why SUMMARIZATION_PROMPT/SUMMARY_PREFIX live outside this
// file (avoiding a circular import with history.ts) — import them from there
// directly; this module deliberately re-exports neither.
import { assembleHistory, isMidTurnCheckpoint, type ModelMessage, type TurnRow } from "./history.ts";
import { type ContextConfig, estimateTokens, resolveContextWindow, shouldCompact } from "./budget.ts";
import { capHookOutput } from "./hook-output.ts";
import { MID_TURN_SUMMARY_PREFIX, SUMMARIZATION_PROMPT, SUMMARY_PREFIX } from "./prompts.ts";
import { TRUNCATION_HEADER_OVERHEAD, truncateMiddle } from "./truncate.ts";
import type { AgentEvent } from "../events.ts";
import type { AgentConfig, HookCtx } from "../../eve-shim/types.ts";

/**
 * Renders assembled messages as a plain-text transcript for the summarizer.
 *
 * The summarization call declares NO `tools`, so handing it the structured
 * messages — which carry `tool-call` and `tool-result` parts — asks a provider
 * to accept tool blocks for tools it was never told about. Anthropic rejects
 * that outright, and the rejection was swallowed by maybeCompact's
 * drop-fallback, so the summarizer would in practice have NEVER run: every
 * compaction would silently degrade to dropping turns.
 *
 * Flattening also loses nothing that matters. A summarizer is asked for a
 * handoff narrative, not a replayable transcript; it has no use for a
 * toolCallId or a structured input envelope, only for what was called and
 * what came back.
 */
export function flattenForSummary(
  // deno-lint-ignore no-explicit-any
  msgs: ModelMessage[] | readonly any[],
  // Mid-turn compaction (midturn.ts) summarizes live ai messages whose tool
  // outputs have not been through history.ts's tier caps; this bounds each one
  // so the summarizer's own request fits.
  opts: { maxOutputChars?: number } = {},
): string {
  const lines: string[] = [];
  // Tolerant of both history.ts's shape and the ai SDK's live one (string or
  // part-array content, reasoning parts): anything unrecognised is skipped.
  // deno-lint-ignore no-explicit-any
  const text = (c: any): string =>
    typeof c === "string"
      ? c
      : Array.isArray(c)
      // deno-lint-ignore no-explicit-any
      ? c.filter((p: any) => p?.type === "text").map((p: any) => p.text).join("\n")
      : "";
  // deno-lint-ignore no-explicit-any
  for (const m of msgs as any[]) {
    if (m.role === "user") {
      const t = text(m.content);
      lines.push(t.startsWith(SUMMARY_PREFIX) || t.startsWith(MID_TURN_SUMMARY_PREFIX) ? `Earlier summary: ${t}` : `User: ${t}`);
      continue;
    }
    if (m.role === "assistant") {
      if (typeof m.content === "string") {
        if (m.content) lines.push(`Assistant: ${m.content}`);
        continue;
      }
      for (const p of m.content ?? []) {
        if (p.type === "text") lines.push(`Assistant: ${p.text}`);
        else if (p.type === "tool-call") lines.push(`Assistant called ${p.toolName}(${JSON.stringify(p.input ?? {})})`);
      }
      continue;
    }
    if (m.role !== "tool") continue;
    for (const p of m.content ?? []) {
      if (p.type !== "tool-result") continue;
      // history.ts tags every replayed output as ai@6's ToolResultOutput
      // ({type,value}); unwrap it so the summarizer reads the tool's actual
      // output rather than the envelope around it. A bare value (a
      // hand-built message) is still rendered as-is.
      const raw: unknown = p.output !== null && typeof p.output === "object" && "value" in p.output
        ? (p.output as { value: unknown }).value
        : p.output;
      // A live image result (tool-media.ts, `content` output): its text, and
      // a marker per image instead of the base64 the summarizer cannot read.
      const output = p.output?.type === "content" && Array.isArray(raw)
        ? (raw as Array<{ type?: string; text?: string; mediaType?: string }>)
          .map((part) => part?.type === "text" ? part.text ?? "" : `[image: ${part?.mediaType ?? "unknown"}]`)
          .join("\n")
        : typeof raw === "string"
        ? raw
        : JSON.stringify(raw ?? "");
      const capped = opts.maxOutputChars !== undefined ? truncateMiddle(output, opts.maxOutputChars) : output;
      lines.push(`Result of ${p.toolName}: ${capped}`);
    }
  }
  return lines.join("\n");
}

export function buildSummarizationRequest(
  transcript: string,
  config: ContextConfig,
): { system: string; messages: ModelMessage[] } {
  return {
    system: config.summarizationPrompt ?? SUMMARIZATION_PROMPT,
    messages: [{ role: "user", content: transcript }],
  };
}

export async function summarize(
  transcript: string,
  config: ContextConfig,
  callModel: (req: { system: string; messages: ModelMessage[] }) => Promise<string>,
): Promise<string> {
  return await callModel(buildSummarizationRequest(transcript, config));
}

/** Fraction of the context window a compaction summary may occupy. */
export const SUMMARY_WINDOW_SHARE = 0.25;

export type CompactOutcome =
  | { compacted: false }
  | { compacted: true; via: "summary" | "drop"; summary?: string; replacedTurnSeqTo: number };

// Runs one onCompact phase, swallowing any throw — compaction runs to
// relieve context pressure and must not be blocked by a hook. Mirrors
// runner.ts's onTurnEnd posture: a hookCtx-less config is a caller wiring
// bug, not a hook failure, so it warns rather than throwing or silently
// skipping.
export async function runOnCompact(
  onCompact: AgentConfig["onCompact"] | undefined,
  hookCtx: HookCtx | undefined,
  phase: "pre" | "post",
  info: { messageCount: number; tokenEstimate: number },
): Promise<string | undefined> {
  if (!onCompact) return undefined;
  if (!hookCtx) {
    console.warn(`agents: onCompact(${phase}) hook configured but no request context (hookCtx) available — skipping`);
    return undefined;
  }
  try {
    const result = await onCompact(phase, info, hookCtx);
    return typeof result === "string" ? result : undefined;
  } catch (err) {
    console.error(`agents: onCompact(${phase}) hook failed:`, err);
    return undefined;
  }
}

// Pre-turn: called once, before a turn starts. Compaction WITHIN a running
// turn is midturn.ts's job (runner.ts wires it into prepareStep); it leaves a
// `midTurn` checkpoint on the turn, which this function must compact past —
// see the cutoff below.
export async function maybeCompact(opts: {
  turns: TurnRow[];
  msgs: ModelMessage[];
  config: ContextConfig;
  modelId: string;
  observedInputTokens?: number;
  // Token cost of the fixed system-prompt + tool-schema prefix, applied to
  // the estimate fallback ONLY — see the inputTokens comment below.
  prefixTokens?: number;
  callModel: (req: { system: string; messages: ModelMessage[] }) => Promise<string>;
  // Session stream publisher. Optional so unit tests and any caller without a
  // stream can omit it; the spec's error table requires a warning event when
  // summarization fails, and a console.warn is not one — nobody watching the
  // session sees it, and the user is the only party who can supply again what
  // the drop fallback just discarded.
  emit?: (e: AgentEvent) => void;
  // Task 6: observes compaction and may preserve something the summarizer
  // would otherwise drop. Mirrors runner.ts's onTurnEnd posture: a hookCtx is
  // required to run it, since it is the hook's only route to the caller's
  // world (sql, env, principal) — configured-but-unrunnable warns rather than
  // throwing or silently no-op'ing.
  onCompact?: AgentConfig["onCompact"];
  hookCtx?: HookCtx;
}): Promise<CompactOutcome> {
  const { turns, msgs, config, modelId, observedInputTokens, prefixTokens, callModel, emit, onCompact, hookCtx } =
    opts;
  const window = resolveContextWindow(modelId, config.contextWindow);
  // Prefer server-observed usage (runner.ts persists it on every turn's
  // "finish" step) over estimateTokens: the estimate is a char/4 heuristic
  // over the locally-assembled messages, which can drift from what the
  // provider actually counted (provider-side formatting overhead is not
  // visible to estimateTokens at all).
  //
  // `prefixTokens` is added to the ESTIMATE only, never to the observed
  // count. The observed value is the provider's own figure for the final
  // request and already includes the system prompt and the tool schemas;
  // adding the prefix there would double-count it. The estimate, measured
  // over the assembled messages, includes neither — and that fallback is the
  // live path for a session's first turn and for every session persisted
  // before lastStepInputTokens existed, so leaving it out under-counted the
  // real prefill by a fixed several thousand tokens on exactly the sessions
  // with no better number available.
  const inputTokens = observedInputTokens ?? (estimateTokens(JSON.stringify(msgs)) + (prefixTokens ?? 0));
  if (
    turns.length === 0 ||
    // config.compactAtTokens is undefined for every agent that does not set
    // it, which shouldCompact treats as "fraction alone" — unchanged.
    !shouldCompact({ inputTokens, window, fraction: config.compactAtFraction, ceiling: config.compactAtTokens })
  ) {
    return { compacted: false };
  }
  // Compact the oldest turns, keeping the most recent `keep` verbatim. When
  // the whole history is at or under `keep` turns there is nothing "old" to
  // leave alone in the usual sense — but we are ALREADY over the trigger
  // threshold, and pre-turn compaction is the only chance to reclaim budget
  // before the next turn's request is built (a turn that exhausts the window
  // mid-stream just fails — see the module comment). So compact at least the
  // single oldest turn rather than doing nothing.
  const keep = config.verbatimTurnsAfterCompaction;
  // A mid-turn checkpoint is a replay START point (history.ts): every turn
  // before the one carrying it is already folded into its prefix. A boundary
  // placed earlier than that turn would be superseded by the mid-turn
  // checkpoint on replay, so the summary would shorten nothing and every
  // following turn would compact again. Compact through that turn instead.
  let lastMidTurn = -1;
  for (const [i, t] of turns.entries()) {
    if (t.steps.some((s) => s.kind === "compaction" && isMidTurnCheckpoint(s.payload))) lastMidTurn = i;
  }
  const cutoff = Math.max(1, turns.length - keep, lastMidTurn + 1);
  const replacedTurnSeqTo = turns[cutoff - 1].seq;
  const hookInfo = { messageCount: msgs.length, tokenEstimate: inputTokens };
  // pre runs before the summary input is assembled (both the summary and
  // drop-fallback branches below are "before" it in that sense) — its return
  // value, if any, is spliced into that input verbatim, below.
  const preserved = await runOnCompact(onCompact, hookCtx, "pre", hookInfo);
  // Cap what the pre hook preserved before it enters the summarizer's own
  // input — an unbounded onCompact hook would blow the very budget this
  // compaction is running to relieve. capHookOutput never throws; the outer
  // catch is defense-in-depth matching this function's fail-open posture.
  // No spillPath: the summarizer has no file access, so a pointer here would
  // be inert — truncation is the only honest degradation.
  let cappedPreserved: string | undefined;
  if (preserved !== undefined) {
    try {
      cappedPreserved = (await capHookOutput(preserved)).text;
    } catch (err) {
      console.error("[agents] failed to cap preserved compaction context:", err);
    }
  }
  try {
    // Summarize ONLY the turns being compacted away. Passing the whole
    // history also summarized the `keep` most recent turns, which survive
    // verbatim right below the summary — so the model was handed the same
    // content twice, once condensed and once in full, contradicting this
    // module's own header and wasting the budget compaction is reclaiming.
    // Re-assembled from the compacted slice rather than sliced out of
    // `msgs`: message count and turn count do not correspond (one turn emits
    // a user message plus one message per step), so there is no honest index
    // to cut `msgs` at.
    //
    // ensureToolResultsPresent is deliberately NOT applied — it exists to
    // satisfy a provider's tool_use/tool_result pairing rule, and
    // flattenForSummary emits no tool blocks for a provider to reject.
    const transcript = flattenForSummary(assembleHistory(turns.slice(0, cutoff), config));
    // The pre hook's whole point: keep something the summarizer would
    // otherwise drop. Appended, not prepended — the transcript's own chronology
    // stays intact for the summarizer to read top to bottom.
    const summaryInput = cappedPreserved !== undefined ? `${transcript}\n${cappedPreserved}` : transcript;
    const raw = await summarize(summaryInput, config, callModel);
    // A summary that itself exceeds the window defeats the purpose. Allow it
    // a quarter of the window and truncate the rest away. truncateMiddle's
    // maxChars bounds RETAINED content only — its warning header and
    // omission marker are additional (see truncate.ts) — so the cap passed
    // in must already have that overhead subtracted, or the result can come
    // back slightly OVER the intended budget.
    const cap = Math.max(0, Math.floor(window * SUMMARY_WINDOW_SHARE * 4) - TRUNCATION_HEADER_OVERHEAD);
    const summary = truncateMiddle(raw, cap);
    // Isolated for the same reason as the failure path below, and for one
    // more: a throwing subscriber here would otherwise fall into the catch
    // and report `via: "drop"` for a summarization that actually SUCCEEDED,
    // discarding the summary it just paid a model call for.
    try {
      emit?.({ type: "context.compacted", data: { via: "summary", replacedTurnSeqTo } });
    } catch (e) {
      console.error("[agents] failed to publish the compaction event:", e);
    }
    await runOnCompact(onCompact, hookCtx, "post", hookInfo);
    return { compacted: true, via: "summary", summary, replacedTurnSeqTo };
  } catch (err) {
    // Never fail the turn because the summarizer did. Drop oldest whole
    // turns instead — never mid-turn, which would orphan a tool call and get
    // the request rejected by the provider.
    const warning = err instanceof Error ? err.message : String(err);
    console.warn("[agents] summarization failed, dropping oldest turns:", err);
    // Isolated: emit publishes to live subscribers, and a throwing subscriber
    // must not convert a successful drop-fallback into a failed compaction —
    // reclaiming the budget is the point, telling someone about it is a
    // courtesy.
    try {
      emit?.({ type: "context.compacted", data: { via: "drop", replacedTurnSeqTo, warning } });
    } catch (e) {
      console.error("[agents] failed to publish the compaction warning event:", e);
    }
    await runOnCompact(onCompact, hookCtx, "post", hookInfo);
    return { compacted: true, via: "drop", replacedTurnSeqTo };
  }
}
