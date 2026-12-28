// Assembles agents.turns/agents.steps rows into the ai@6 ModelMessage[]
// shape streamText consumes (runner.ts). Fixes the defect where handler.ts's
// historyForModel kept only the per-turn text step: tool-call/tool-result
// steps were replayed to the UI but never sent back to the model, so turn 2
// had no idea what turn 1's tools actually did.
import type { ContextConfig } from "./budget.ts";
import { truncateMiddle } from "./truncate.ts";
import { SUMMARY_PREFIX } from "./prompts.ts";
import { TURN_CANCELLED_ERROR } from "../aborts.ts";
import { isToolMediaResult } from "../tool-media.ts";

export interface StepRow {
  kind: string;
  name: string | null;
  payload: unknown;
}

export interface TurnRow {
  // Optional: task-11 fixtures and most callers only need `seq` for ordering.
  // handler.ts's pre-turn compaction wiring (compact.ts's maybeCompact) needs
  // the row's actual id to attach a "compaction" step to the right turn, so
  // store.ts's getHistory now selects it too.
  id?: string;
  seq: number;
  message: unknown;
  metadata: unknown;
  steps: StepRow[];
  // agents.turns.status / .error, read so a turn the user cancelled can be
  // told apart (status `failed`, error TURN_CANCELLED_ERROR — see aborts.ts).
  // Optional: fixtures and older callers that never read them get no note.
  status?: string;
  error?: string | null;
}

// Codex's interrupt note, injected after a turn the user cancelled. Without it
// the next turn's model sees its own last tool call (with a synthetic
// "interrupted" result, or a real one) and reasonably assumes the work it was
// doing finished — when the human actually stopped it mid-flight.
export const TURN_ABORTED_NOTE = `<turn_aborted>
The user interrupted the previous turn on purpose. Whatever it was doing was stopped before it finished; any tool calls it made may have partially executed. Do not assume its last action completed — verify the current state before continuing or retrying.
</turn_aborted>`;

function wasCancelled(t: TurnRow): boolean {
  return t.status === "failed" && t.error === TURN_CANCELLED_ERROR;
}

export type AssistantPart =
  | { type: "text"; text: string }
  | { type: "tool-call"; toolCallId: string; toolName: string; input: unknown };
// ai@6 requires a tool result's `output` to be the tagged ToolResultOutput
// union, not a bare value: standardizePrompt rejects anything else with
// AI_InvalidPromptError BEFORE the provider is reached, so every turn that
// followed a turn containing a tool call died. Only the two shapes a replay
// can produce are modelled here: `text`/`json` for a result, `error-text` for
// a tool that threw (runner.ts persists those flagged isError).
// `execution-denied` belongs to the SDK's own live path, which builds its
// messages itself.
export type ToolResultOutput =
  | { type: "text"; value: string }
  | { type: "json"; value: unknown }
  | { type: "error-text"; value: string };
export type ToolResultPart = { type: "tool-result"; toolCallId: string; toolName: string; output: ToolResultOutput };
export type ModelMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: AssistantPart[] }
  | { role: "tool"; content: ToolResultPart[] };

/** A "compaction" step written by midturn.ts while its turn was still running. */
export function isMidTurnCheckpoint(payload: unknown): boolean {
  return (payload as { midTurn?: unknown } | null)?.midTurn === true;
}

export function assembleHistory(turns: TurnRow[], config: ContextConfig): ModelMessage[] {
  const msgs: ModelMessage[] = [];

  // Resume from the newest compaction checkpoint, if one exists. Only the
  // LATEST checkpoint matters — an earlier one is itself inside the range
  // this one already replaced. Steps are in seq order, so a turn carrying
  // both kinds resolves to whichever was written last.
  //
  // Pre-turn (compact.ts's maybeCompact): everything up to and including the
  // turn that carries the step was folded into its summary and is never
  // replayed again.
  //
  // Mid-turn (midturn.ts): the checkpoint's turn is still replayed, but from
  // the checkpoint's `prefix` — the kept user messages, the summary, and any
  // kept message that came from before the turn — followed by the turn's own
  // steps minus the ones the summary replaced (`summarizedToolCallIds`). That
  // is exactly what the model saw for the rest of the turn. Filtering by id,
  // not by position, matters: a summarized step's tool-result can be persisted
  // AFTER the checkpoint (the stream consumer lags the SDK's step loop).
  // Steered messages and text are skipped by count instead (`steeredInPrefix`
  // user-message steps, `summarizedTextChars` of the turn's text): neither
  // has an id, both are persisted in order, and the prefix already holds the
  // steered messages it kept while the summary stands for the rest.
  let scopeStart = 0;
  let summary: string | null = null;
  let midTurn: { prefix: ModelMessage[]; summarized: Set<string>; steered: number; textChars: number } | null = null;
  for (const [i, t] of turns.entries()) {
    for (const step of t.steps) {
      if (step.kind !== "compaction") continue;
      // Pre-turn: only `summary` is read. The payload also carries
      // replacedTurnSeqTo / replacedTurnSeqFrom / tokensBefore / tokensAfter
      // (see handler.ts's persist), but resumption here is by ARRAY POSITION —
      // the checkpoint step hangs off the last replaced turn, so `i + 1` is
      // the resume point.
      const p = step.payload as {
        summary?: string;
        prefix?: ModelMessage[];
        summarizedToolCallIds?: string[];
        steeredInPrefix?: number;
        summarizedTextChars?: number;
      };
      if (isMidTurnCheckpoint(p)) {
        midTurn = {
          prefix: p.prefix ?? [],
          summarized: new Set(p.summarizedToolCallIds ?? []),
          steered: p.steeredInPrefix ?? 0,
          textChars: p.summarizedTextChars ?? 0,
        };
        summary = null;
        scopeStart = i;
      } else {
        midTurn = null;
        summary = p.summary ?? null;
        scopeStart = i + 1;
      }
    }
  }
  const scoped = turns.slice(scopeStart);
  if (midTurn) msgs.push(...midTurn.prefix);
  else if (summary) msgs.push({ role: "user", content: SUMMARY_PREFIX + summary });

  // Last `freshTurns` turns (inclusive, counting back from the most recent)
  // keep near-full tool output; everything older is squeezed hard — recent
  // context matters far more to the model than a stale tool dump. Counted
  // within the post-checkpoint scope, not the raw turn list.
  const freshFrom = Math.max(0, scoped.length - config.freshTurns);
  for (const [turnIndex, t] of scoped.entries()) {
    // The mid-turn checkpoint's own turn: its user message is in the prefix
    // (or was deliberately truncated/dropped there), and its summarized steps
    // are in the summary.
    const summarized = midTurn && turnIndex === 0 ? midTurn.summarized : null;
    let skipSteered = summarized ? midTurn!.steered : 0;
    let skipText = summarized ? midTurn!.textChars : 0;
    if (!summarized) {
      msgs.push({ role: "user", content: typeof t.message === "string" ? t.message : JSON.stringify(t.message) });
    }
    // A message steered into this turn between steps (service/steer.ts). The
    // model saw it right before its NEXT output, so that is where it replays —
    // held until then rather than placed at its own seq, which can land
    // between a tool call and its result (the steer is persisted from
    // prepareStep, which can run ahead of the loop persisting the previous
    // step's results). A provider rejects a user message inside that pair.
    let steered: string[] = [];
    const flushSteered = () => {
      for (const text of steered) msgs.push({ role: "user", content: text });
      steered = [];
    };
    for (const s of t.steps) {
      const p = (s.payload ?? {}) as Record<string, unknown>;
      if (s.kind === "user-message") {
        if (skipSteered > 0) skipSteered--;
        else if (typeof p.text === "string") steered.push(p.text);
        continue;
      }
      let text = typeof p.text === "string" ? p.text : undefined;
      if (s.kind === "text" && text !== undefined && skipText > 0) {
        const cut = Math.min(skipText, text.length);
        skipText -= cut;
        text = text.slice(cut);
        if (!text) continue;
      }
      if (summarized && (s.kind === "tool-call" || s.kind === "tool-result") && summarized.has(String(p.toolCallId))) {
        continue;
      }
      if (s.kind === "text" || s.kind === "tool-call") flushSteered();
      if (s.kind === "text" && text !== undefined) {
        msgs.push({ role: "assistant", content: [{ type: "text", text }] });
      } else if (s.kind === "tool-call") {
        msgs.push({
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: String(p.toolCallId), toolName: s.name ?? "", input: p.input }],
        });
      } else if (s.kind === "tool-result") {
        const cap = turnIndex >= freshFrom ? config.freshToolOutputChars : config.staleToolOutputChars;
        msgs.push({
          role: "tool",
          content: [{
            type: "tool-result", toolCallId: String(p.toolCallId),
            toolName: s.name ?? "",
            output: p.isError === true ? toErrorOutput(p.output, cap) : toResultOutput(p.output, cap),
          }],
        });
      }
    }
    // Steered in after the turn's last output (it was cancelled, or failed,
    // before the model answered it): still part of what the user said.
    flushSteered();
    if (wasCancelled(t)) msgs.push({ role: "user", content: TURN_ABORTED_NOTE });
  }
  return msgs;
}

/**
 * Tags a stored tool output as ai@6's ToolResultOutput, applying the tier cap.
 *
 * toolset.ts's wrapToolWithCap returns a result UNCHANGED when it already
 * fits, so agents.steps genuinely holds objects as well as strings: a
 * structured result stays structured (`json`) instead of being flattened into
 * a string the model has to re-parse. Only the string form is truncatable, so
 * anything over the tier cap is serialized once and lands as `text` carrying
 * truncateMiddle's header. The stale tier's cap is far smaller than the
 * storage-time cap, so an object CAN be over it here despite being under it
 * when stored — measuring rather than assuming is what keeps the stale
 * squeeze real.
 *
 * null/undefined becomes `{type:"json", value:null}`: a tool that returned
 * nothing is faithfully "no value", and json reaches the wire as the literal
 * `null` rather than as an empty text block, which some providers reject.
 */
function toResultOutput(output: unknown, cap: number): ToolResultOutput {
  if (typeof output === "string") return { type: "text", value: truncateMiddle(output, cap) };
  // An image result is resolved to text before it is stored (toolset.ts via
  // tool-media.ts), so this only catches one that reached storage some other
  // way: replay its text and a note, never re-send the base64 every turn.
  if (isToolMediaResult(output)) {
    const names = output.media.map((m) => m?.label ?? m?.mediaType ?? "image").join(", ");
    return { type: "text", value: truncateMiddle(`${output.text}\n\n[Image from an earlier turn, not re-sent: ${names}]`, cap) };
  }
  if (output === null || output === undefined) return { type: "json", value: null };
  let text: string | undefined;
  try {
    text = JSON.stringify(output);
  } catch {
    // Circular / BigInt-bearing: wrapToolWithCap deliberately passes such a
    // result through uncapped rather than failing the tool, so it can reach
    // storage. Failing to MEASURE it must not kill the turn replaying it.
    return { type: "text", value: truncateMiddle(String(output), cap) };
  }
  // undefined comes back for a value JSON cannot represent at all (a bare
  // function or symbol) — nothing to send, same as no result.
  if (text === undefined) return { type: "json", value: null };
  return text.length <= cap ? { type: "json", value: output } : { type: "text", value: truncateMiddle(text, cap) };
}

// A tool that threw: runner.ts stores `{error: message}` as the output. The
// model gets the message as an error result, the same shape the SDK gave it
// live within the turn.
function toErrorOutput(output: unknown, cap: number): ToolResultOutput {
  const message = (output as { error?: unknown } | null)?.error;
  const text = typeof message === "string" ? message : typeof output === "string" ? output : JSON.stringify(output ?? "tool failed");
  return { type: "error-text", value: truncateMiddle(text, cap) };
}

export const SYNTHETIC_RESULT_TEXT = "[no result recorded — turn was interrupted]";

/**
 * Every tool-call must have a matching tool-result or the provider rejects the
 * request. Runs on EVERY assembly, not just on resume: an interrupted turn
 * would otherwise poison the session permanently.
 */
export function ensureToolResultsPresent(msgs: ModelMessage[]): ModelMessage[] {
  const resolved = new Set<string>();
  for (const m of msgs) {
    if (m.role === "tool") for (const p of m.content) resolved.add(p.toolCallId);
  }
  const out: ModelMessage[] = [];
  for (const m of msgs) {
    out.push(m);
    if (m.role !== "assistant") continue;
    for (const part of m.content) {
      if (part.type !== "tool-call" || resolved.has(part.toolCallId)) continue;
      out.push({
        role: "tool",
        content: [{
          type: "tool-result", toolCallId: part.toolCallId,
          toolName: part.toolName, output: { type: "text", value: SYNTHETIC_RESULT_TEXT },
        }],
      });
      resolved.add(part.toolCallId);
    }
  }
  return out;
}
