// eve session stream version 27 for GET /eve/v1/session/:id/stream.
//
// eve 1.x clients (`eve eval --url`, `eve/client`) accept only stream version
// 27 and say so through the `x-eve-stream-version` response header; they send
// no version preference of their own. trex's internal events keep the v26
// vocabulary, so this module derives a deterministic v26 line sequence from
// what the store persisted (turns and their steps) and translates it with
// eve's own v26 reader (../eve-protocol, taken over from eve 1.10.0).
//
// The sequence is rebuilt from the store rather than taken from the live
// publish() fan-out: positions must be identical on every read of the same
// session, because eve clients resume with ?startIndex=<position>. Publish-only
// events (text deltas, tool.event, message.queued, ...) have no stored row, so
// they are not part of this stream.
import { createV26HistoryReader } from "../eve-protocol/execution/v26-history.js";
import { subscribe } from "./stream.ts";

export const STREAM_VERSION = "27";
export const STREAM_VERSION_HEADER = "x-eve-stream-version";
const POLL_MS = 250;
const encoder = new TextEncoder();

interface HistoryStep { kind: string; name: string | null; payload: unknown }
export interface HistoryTurn { id: string; seq: number; message: unknown; metadata?: unknown; steps: HistoryStep[] }
type V26Line = { type: string; data: Record<string, unknown>; meta?: { deliveryIds: string[] } };

export interface V27StreamStore {
  getHistory(sessionId: string): Promise<HistoryTurn[]>;
}

// True when the caller asked for the v26 vocabulary instead of v27, with the
// request header or `?streamVersion=26` (trex's own clients use the query
// parameter, which needs no change to how they build headers).
export function wantsV26(req: Request): boolean {
  return req.headers.get(STREAM_VERSION_HEADER) === "26" ||
    new URL(req.url).searchParams.get("streamVersion") === "26";
}

function userMessage(message: unknown): Record<string, unknown> {
  if (typeof message === "string") return { message };
  if (Array.isArray(message)) return { parts: message };
  if (message && typeof message === "object") {
    const m = message as { parts?: unknown; text?: unknown; content?: unknown };
    if (Array.isArray(m.parts)) return { parts: m.parts };
    if (typeof m.text === "string") return { message: m.text };
    if (typeof m.content === "string") return { message: m.content };
  }
  return { message: "" };
}

// The v26 action.result body for a stored tool-result row (minus turnId). A
// row flagged isError is a tool that threw (runner.ts's tool-error case);
// eve's translator settles its call as `failed` with this error.
export function toolResultData(toolName: string | null, p: Record<string, unknown>): Record<string, unknown> {
  const result = { kind: "tool-result", callId: p.toolCallId, toolName, output: p.output };
  if (p.isError !== true) return { result, status: "completed" };
  const message = typeof p.output === "string" ? p.output : (p.output as { error?: unknown } | null)?.error;
  return {
    result,
    status: "failed",
    error: { code: "tool_failed", message: typeof message === "string" ? message : "tool failed" },
  };
}

// The v26 lines for a session, in a fixed order that only ever grows by
// appending as the store records more steps. A model step starts at its first
// model output (text or tool call) and ends when the next step starts or the
// turn finishes.
export function historyToV26Lines(turns: HistoryTurn[]): V26Line[] {
  const lines: V26Line[] = [{ type: "session.started", data: {} }];
  for (const turn of turns) {
    const turnId = turn.id;
    // The delivery id the POST that started this turn returned (handler.ts).
    const deliveryId = (turn.metadata as { eveDeliveryId?: unknown } | null | undefined)?.eveDeliveryId;
    const meta = typeof deliveryId === "string" ? { deliveryIds: [deliveryId] } : undefined;
    lines.push({ type: "turn.started", data: { turnId }, ...(meta && { meta }) });
    lines.push({ type: "message.received", data: { turnId, ...userMessage(turn.message) }, ...(meta && { meta }) });
    let stepIndex = -1;
    let stepOpen = false;
    let afterToolResult = true;
    const startStep = () => {
      stepIndex += 1;
      stepOpen = true;
      lines.push({ type: "step.started", data: { turnId, stepIndex } });
    };
    const endStep = (finishReason?: unknown, usage?: unknown) => {
      if (!stepOpen) return;
      stepOpen = false;
      lines.push({ type: "step.completed", data: { turnId, stepIndex, finishReason, usage } });
    };
    // Messages steered into this running turn (steer.ts). Each becomes a
    // message.received the turn consumes — eve's shape for a delivery taken
    // by a running turn — emitted where the model saw it: after the step it
    // arrived during, before the next one. Held rather than emitted at its own
    // seq, which can sit between a tool call and its result. Released only by
    // a LATER row (never at the end of what is stored so far), so a position,
    // once read, never moves.
    let steered: Record<string, unknown>[] = [];
    const releaseSteered = () => {
      for (const s of steered) lines.push({ type: "message.received", data: { turnId, ...userMessage(s.text) } });
      steered = [];
    };
    for (const step of turn.steps) {
      const p = (step.payload ?? {}) as Record<string, unknown>;
      if (step.kind === "user-message") {
        steered.push(p);
        continue;
      }
      const modelOutput = step.kind === "text" || step.kind === "tool-call" || step.kind === "client-tool-call";
      if (modelOutput && steered.length > 0) {
        endStep("tool-calls");
        releaseSteered();
      }
      if (modelOutput && (afterToolResult || !stepOpen)) {
        endStep("tool-calls");
        startStep();
      }
      switch (step.kind) {
        case "text":
          lines.push({ type: "message.completed", data: { turnId, stepIndex, message: p.text, finishReason: p.finishReason ?? "stop" } });
          afterToolResult = false;
          break;
        case "tool-call":
        case "client-tool-call": {
          // trex's built-in `skill` tool is eve's skill load, so eve clients
          // report it through calledSkill(name) rather than as a tool.
          const skillName = step.name === "skill" ? (p.input as { name?: unknown } | undefined)?.name : undefined;
          const action = typeof skillName === "string"
            ? { kind: "load-skill", callId: p.toolCallId, name: skillName, input: p.input }
            : { kind: "tool-call", callId: p.toolCallId, toolName: step.name, input: p.input };
          lines.push({ type: "actions.requested", data: { turnId, stepIndex, actions: [action] } });
          afterToolResult = false;
          break;
        }
        case "tool-result":
          lines.push({ type: "action.result", data: { turnId, ...toolResultData(step.name, p) } });
          afterToolResult = true;
          break;
        case "finish":
          endStep(p.finishReason, p.usage);
          releaseSteered();
          lines.push({ type: "turn.completed", data: { turnId } });
          break;
        case "error":
          endStep("error");
          releaseSteered();
          // A turn the user cancelled (runner.ts marks its error step) ends
          // in eve's `cancelled` outcome rather than `failed`.
          lines.push(
            p.cancelled === true
              ? { type: "turn.cancelled", data: { turnId } }
              : { type: "turn.failed", data: { turnId, message: p.message } },
          );
          break;
        default:
          // Steps with no v27 meaning (custom tool events, ...) still occupy a
          // position so the numbering stays stable.
          lines.push({ type: `trex.${step.kind}`, data: { turnId } });
      }
    }
  }
  return lines;
}

function resolveStart(raw: string | null, tailIndex: number): number | Response {
  if (raw === null) return 0;
  const n = Number(raw);
  if (!/^-?\d+$/.test(raw) || !Number.isSafeInteger(n)) {
    return Response.json({ error: "Expected startIndex to be an integer.", ok: false }, { status: 400 });
  }
  return n < 0 ? Math.max(0, tailIndex + 1 + n) : n;
}

// GET /eve/v1/session/:id/stream in stream version 27.
export async function streamV27(
  req: Request,
  sessionId: string,
  store: V27StreamStore,
): Promise<Response> {
  const url = new URL(req.url);
  const followParam = url.searchParams.get("follow");
  const follow = followParam !== "0" && followParam !== "false";
  const includeTail = !follow || ["1", "true"].includes(url.searchParams.get("includeTailIndex") ?? "");

  let lines = historyToV26Lines(await store.getHistory(sessionId));
  const tailIndex = lines.length - 1;
  const start = resolveStart(url.searchParams.get("startIndex"), tailIndex);
  if (start instanceof Response) return start;

  const reader = createV26HistoryReader();
  let fed = 0;
  let wake: (() => void) | undefined;
  let unsub: (() => void) | undefined;
  let closed = false;

  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      // Headers only leave once the body produces a chunk; eve's reader skips
      // blank lines, so a newline flushes them without adding a record.
      controller.enqueue(encoder.encode("\n"));
      const drain = (upTo: number) => {
        for (; fed < upTo; fed++) {
          const out = reader.read(lines[fed], fed);
          if (fed >= start) {
            controller.enqueue(encoder.encode(JSON.stringify(out ?? { $eve: "position", next: fed + 1 }) + "\n"));
          }
        }
      };
      drain(follow ? lines.length : tailIndex + 1);
      if (!follow) {
        controller.close();
        return;
      }
      unsub = subscribe(sessionId, () => wake?.());
      req.signal.addEventListener("abort", () => { closed = true; wake?.(); });
      while (!closed) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, POLL_MS);
          wake = () => { clearTimeout(timer); resolve(); };
        });
        if (closed) break;
        try {
          lines = historyToV26Lines(await store.getHistory(sessionId));
          drain(lines.length);
        } catch (e) {
          unsub?.();
          controller.error(e);
          return;
        }
      }
      unsub?.();
      try { controller.close(); } catch { /* already closed */ }
    },
    cancel() {
      closed = true;
      unsub?.();
      wake?.();
    },
  });

  const headers = new Headers({
    "cache-control": "no-store, no-transform",
    "content-type": "application/x-ndjson; charset=utf-8",
    "x-accel-buffering": "no",
    "x-eve-session-id": sessionId,
    "x-eve-stream-format": "ndjson",
    [STREAM_VERSION_HEADER]: STREAM_VERSION,
  });
  if (includeTail) headers.set("x-eve-stream-tail-index", String(tailIndex));
  return new Response(body, { headers });
}
