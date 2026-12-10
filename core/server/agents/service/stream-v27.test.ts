// deno test --no-check --allow-all --node-modules-dir=none agents/service/stream-v27.test.ts
//
// The v27 stream is checked against eve's own stream checker (eve/events), so
// a translation eve would reject fails here rather than in a live `eve eval`.
import { assert, assertEquals } from "jsr:@std/assert";
import { createStreamChecker } from "../eve-protocol/public/events/stream-checker.js";
import { historyToV26Lines, streamV27, wantsV26, type HistoryTurn } from "./stream-v27.ts";

const echoTurn: HistoryTurn = {
  id: "11111111-1111-1111-1111-111111111111",
  seq: 1,
  message: "echo banana",
  metadata: { eveDeliveryId: "delivery_a" },
  steps: [
    { kind: "tool-call", name: "echo", payload: { toolCallId: "c-1", input: { text: "banana" } } },
    { kind: "tool-result", name: "echo", payload: { toolCallId: "c-1", output: { echoed: "banana" } } },
    { kind: "text", name: null, payload: { text: "Echoed it: banana banana", finishReason: "stop" } },
    { kind: "finish", name: null, payload: { finishReason: "stop" } },
  ],
};

async function readLines(res: Response): Promise<unknown[]> {
  return (await res.text()).split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
}

type Fact = { type: string; data: Record<string, unknown> };
const facts = (lines: unknown[]): Fact[] =>
  lines.flatMap((l) => (l && typeof l === "object" && "facts" in l ? (l as { facts: Fact[] }).facts : []));

function streamRequest(query = "") {
  return new Request(`http://local/eve/v1/session/s-1/stream${query}`);
}

Deno.test("historyToV26Lines wraps each model step and carries the turn's delivery id", () => {
  const lines = historyToV26Lines([echoTurn]);
  assertEquals(lines.map((l) => l.type), [
    "session.started",
    "turn.started",
    "message.received",
    "step.started",
    "actions.requested",
    "action.result",
    "step.completed",
    "step.started",
    "message.completed",
    "step.completed",
    "turn.completed",
  ]);
  assertEquals(lines[1].meta, { deliveryIds: ["delivery_a"] });
  assertEquals(lines[3].data.stepIndex, 0);
  assertEquals(lines[7].data.stepIndex, 1);
});

Deno.test("v27 stream of a finished turn passes eve's stream checker", async () => {
  const res = await streamV27(streamRequest("?follow=false"), "s-1", { getHistory: () => Promise.resolve([echoTurn]) });
  assertEquals(res.headers.get("x-eve-stream-version"), "27");
  assertEquals(res.headers.get("x-eve-stream-format"), "ndjson");
  const lines = await readLines(res);
  assertEquals(res.headers.get("x-eve-stream-tail-index"), String(lines.length - 1));

  const checker = createStreamChecker();
  lines.forEach((line, position) => {
    if (line && typeof line === "object" && "$eve" in line) return;
    assertEquals(checker.check(line as never, position), []);
  });

  const types = facts(lines).map((f) => f.type);
  for (const t of ["turn.started", "delivery.admitted", "call.requested", "call.settled", "content.completed", "turn.settled"]) {
    assert(types.includes(t), `missing ${t} in ${types.join(", ")}`);
  }
  const admitted = facts(lines).find((f) => f.type === "delivery.admitted");
  assertEquals(admitted?.data.deliveryId, "delivery_a");
  const settled = facts(lines).find((f) => f.type === "turn.settled");
  assertEquals(settled?.data.outcome, "completed");
  const reply = facts(lines).find((f) => f.type === "content.completed" && f.data.phase === "reply");
  assertEquals(reply?.data.value, "Echoed it: banana banana");
});

Deno.test("the built-in skill tool is reported as a skill load", async () => {
  const turn: HistoryTurn = {
    id: "t-skill", seq: 1, message: "load it", metadata: null,
    steps: [
      { kind: "tool-call", name: "skill", payload: { toolCallId: "c-s", input: { name: "testing-d2e-ui" } } },
      { kind: "tool-result", name: "skill", payload: { toolCallId: "c-s", output: { name: "testing-d2e-ui", content: "..." } } },
      { kind: "finish", name: null, payload: { finishReason: "stop" } },
    ],
  };
  const lines = await readLines(await streamV27(streamRequest("?follow=false"), "s-1", { getHistory: () => Promise.resolve([turn]) }));
  const requested = facts(lines).find((f) => f.type === "call.requested");
  assertEquals(requested?.data.capability, { kind: "skill", name: "testing-d2e-ui" });
});

Deno.test("v27 stream resumes from ?startIndex with the same positions", async () => {
  const store = { getHistory: () => Promise.resolve([echoTurn]) };
  const all = await readLines(await streamV27(streamRequest("?follow=false"), "s-1", store));
  const tail = await readLines(await streamV27(streamRequest("?follow=false&startIndex=4"), "s-1", store));
  assertEquals(tail, all.slice(4));
  const last = await readLines(await streamV27(streamRequest("?follow=false&startIndex=-1"), "s-1", store));
  assertEquals(last, all.slice(-1));
});

Deno.test("v27 stream rejects a non-integer startIndex", async () => {
  const res = await streamV27(streamRequest("?startIndex=abc"), "s-1", { getHistory: () => Promise.resolve([]) });
  assertEquals(res.status, 400);
  await res.body?.cancel();
});

Deno.test("wantsV26 accepts the request header or the streamVersion query parameter", () => {
  assert(wantsV26(new Request("http://local/stream", { headers: { "x-eve-stream-version": "26" } })));
  assert(wantsV26(new Request("http://local/stream?streamVersion=26")));
  assert(!wantsV26(new Request("http://local/stream")));
});

Deno.test("a failed tool result settles its call as failed", async () => {
  const turn: HistoryTurn = {
    id: "t-fail", seq: 1, message: "edit it", metadata: null,
    steps: [
      { kind: "tool-call", name: "Edit", payload: { toolCallId: "c-e", input: { path: "a.ts" } } },
      {
        kind: "tool-result", name: "Edit",
        payload: { toolCallId: "c-e", output: { error: "old_text not found" }, isError: true },
      },
      { kind: "text", name: null, payload: { text: "The edit failed.", finishReason: "stop" } },
      { kind: "finish", name: null, payload: { finishReason: "stop" } },
    ],
  };
  const lines = await readLines(await streamV27(streamRequest("?follow=false"), "s-1", { getHistory: () => Promise.resolve([turn]) }));
  const checker = createStreamChecker();
  lines.forEach((line, position) => {
    if (line && typeof line === "object" && "$eve" in line) return;
    assertEquals(checker.check(line as never, position), []);
  });
  const settled = facts(lines).find((f) => f.type === "call.settled");
  assertEquals(settled?.data.outcome, "failed");
  assertEquals((settled?.data.error as { message?: string } | undefined)?.message, "old_text not found");
});

async function checkedLines(turns: HistoryTurn[]) {
  const lines = await readLines(await streamV27(streamRequest("?follow=false"), "s-1", { getHistory: () => Promise.resolve(turns) }));
  const checker = createStreamChecker();
  lines.forEach((line, position) => {
    if (line && typeof line === "object" && "$eve" in line) return;
    assertEquals(checker.check(line as never, position), [], `line ${position}: ${JSON.stringify(line)}`);
  });
  return lines;
}

// A turn the user cancelled (POST .../cancel) ends in eve's `cancelled`
// outcome, not `failed`: nothing went wrong, someone stopped it.
Deno.test("a user-cancelled turn settles as cancelled and passes eve's stream checker", async () => {
  const cancelled: HistoryTurn = {
    id: "t-cancel", seq: 1, message: "run the migration", metadata: null,
    steps: [
      { kind: "tool-call", name: "Bash", payload: { toolCallId: "c-b", input: { cmd: "migrate" } } },
      { kind: "error", name: null, payload: { message: "agents: turn aborted: turn cancelled by user", cancelled: true } },
    ],
  };
  const next: HistoryTurn = { ...echoTurn, id: "t-next", seq: 2, metadata: null };
  const lines = await checkedLines([cancelled, next]);
  const ends = facts(lines).filter((f) => f.type === "turn.settled").map((f) => f.data.outcome);
  assertEquals(ends, ["cancelled", "completed"]);
});

Deno.test("an ordinary failure still settles as failed", async () => {
  const failed: HistoryTurn = {
    id: "t-f", seq: 1, message: "go", metadata: null,
    steps: [{ kind: "error", name: null, payload: { message: "model exploded" } }],
  };
  const lines = await checkedLines([failed]);
  assertEquals(facts(lines).find((f) => f.type === "turn.settled")?.data.outcome, "failed");
});

// A message steered into a running turn (steer.ts) is a delivery the running
// turn consumes — eve's own shape for that — placed before the step that
// answered it, even when its row was persisted ahead of a tool result.
Deno.test("a steered message is consumed by the running turn and passes eve's stream checker", async () => {
  const steered: HistoryTurn = {
    id: "t-steer", seq: 1, message: "build it", metadata: null,
    steps: [
      { kind: "tool-call", name: "Bash", payload: { toolCallId: "c-1", input: { cmd: "make" } } },
      { kind: "user-message", name: null, payload: { text: "use release mode" } },
      { kind: "tool-result", name: "Bash", payload: { toolCallId: "c-1", output: "built" } },
      { kind: "text", name: null, payload: { text: "Rebuilt in release mode.", finishReason: "stop" } },
      { kind: "finish", name: null, payload: { finishReason: "stop" } },
    ],
  };
  const lines = await checkedLines([steered]);
  const consumed = facts(lines).filter((f) => f.type === "delivery.consumed");
  assertEquals(consumed.length, 2, "the turn's own message and the steered one");
  assertEquals(consumed[1].data.turnId, "t-steer");
  assert(JSON.stringify(consumed[1].data).includes("use release mode"));
  assertEquals(facts(lines).find((f) => f.type === "turn.settled")?.data.outcome, "completed");

  const v26 = historyToV26Lines([steered]).map((l) => l.type);
  assert(v26.indexOf("message.received", 3) > v26.indexOf("action.result"), "after the tool result, not between call and result");
});

Deno.test("steered and cancel lines keep positions stable across reads", () => {
  const t: HistoryTurn = {
    id: "t-x", seq: 1, message: "m", metadata: null,
    steps: [
      { kind: "tool-call", name: "Bash", payload: { toolCallId: "c-1", input: {} } },
      { kind: "tool-result", name: "Bash", payload: { toolCallId: "c-1", output: "ok" } },
      { kind: "user-message", name: null, payload: { text: "stop" } },
      { kind: "error", name: null, payload: { message: "cancelled", cancelled: true } },
    ],
  };
  assertEquals(historyToV26Lines([t]), historyToV26Lines([t]));
  const types = historyToV26Lines([t]).map((l) => l.type);
  assert(types.includes("message.received"));
  assertEquals(types[types.length - 1], "turn.cancelled");
});
