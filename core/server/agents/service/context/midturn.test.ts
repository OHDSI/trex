// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals } from "jsr:@std/assert";
import {
  makeMidTurnCompactor,
  MID_TURN_KEEP_STEPS,
  MID_TURN_SUMMARY_PREFIX,
  planMidTurnCompaction,
  selectUserMessages,
} from "./midturn.ts";
import { DEFAULT_CONTEXT_CONFIG } from "./budget.ts";
import { SUMMARY_PREFIX } from "./prompts.ts";
import { limitRequestImages } from "../tool-media.ts";

const user = (content: string) => ({ role: "user", content });
const call = (id: string, input: unknown = {}) => ({
  role: "assistant",
  content: [{ type: "tool-call", toolCallId: id, toolName: "Read", input }],
});
const result = (id: string, value: unknown) => ({
  role: "tool",
  content: [{ type: "tool-result", toolCallId: id, toolName: "Read", output: { type: "json", value } }],
});

// A turn of `n` tool steps, each carrying `size` chars of output.
function turnOf(n: number, size: number, message = "do the thing") {
  const msgs: any[] = [user(message)];
  for (let i = 1; i <= n; i++) {
    msgs.push(call(`c-${i}`, { path: `f${i}` }));
    msgs.push(result(`c-${i}`, `${String(i)}`.repeat(size)));
  }
  return msgs;
}

function assertNoOrphans(msgs: any[]) {
  const calls = new Set<string>();
  for (const m of msgs) {
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const p of m.content) if (p.type === "tool-call") calls.add(p.toolCallId);
    }
    if (m.role === "tool") {
      for (const p of m.content) assert(calls.has(p.toolCallId), `orphan tool-result ${p.toolCallId}`);
    }
  }
}

Deno.test("planMidTurnCompaction keeps the last steps whole and summarizes the rest", () => {
  const msgs = turnOf(6, 100);
  const plan = planMidTurnCompaction(msgs);
  assert(plan);
  // tail starts at an assistant message and holds the last MID_TURN_KEEP_STEPS steps
  assertEquals(plan.tail[0].role, "assistant");
  assertEquals(plan.tail.filter((m: any) => m.role === "assistant").length, MID_TURN_KEEP_STEPS);
  assertEquals(plan.users, [user("do the thing")]);
  // the summarized part is every older call/result, and no user message
  assert(plan.summarize.every((m: any) => m.role !== "user"));
  assertEquals(plan.summarize.length + plan.users.length + plan.tail.length, msgs.length);
  assertNoOrphans([...plan.users, ...plan.tail]);
});

Deno.test("planMidTurnCompaction returns null when there is nothing older than the kept steps", () => {
  // One step: keeping even a single step leaves only the user message behind.
  assertEquals(planMidTurnCompaction(turnOf(1, 100)), null);
  assertEquals(planMidTurnCompaction([user("hi")]), null);
});

Deno.test("planMidTurnCompaction keeps fewer steps when the older part is too small to be worth it", () => {
  // Last steps are huge, the older ones tiny: keeping 3 would leave nothing
  // worth summarizing, so it falls back to keeping fewer.
  const msgs: any[] = [user("go"), call("c-1"), result("c-1", "x"), call("c-2"), result("c-2", "y".repeat(5000))];
  msgs.push(call("c-3"), result("c-3", "z".repeat(5000)), call("c-4"), result("c-4", "w".repeat(10)));
  const plan = planMidTurnCompaction(msgs, { minSummarizeTokens: 1000 });
  assert(plan);
  assert(JSON.stringify(plan.summarize).includes("y".repeat(5000)));
  assertNoOrphans([...plan.users, ...plan.tail]);
});

Deno.test("planMidTurnCompaction lifts history user messages above the summary and drops earlier summaries", () => {
  const msgs: any[] = [
    user(SUMMARY_PREFIX + "old summary"),
    user("first request"),
    call("h-1"),
    result("h-1", "old"),
    ...turnOf(5, 10, "second request"),
  ];
  const plan = planMidTurnCompaction(msgs);
  assert(plan);
  assertEquals(plan.users.map((m: any) => m.content), ["first request", "second request"]);
  assert(JSON.stringify(plan.summarize).includes("old summary"), "an earlier summary is folded into the new one");
});

Deno.test("selectUserMessages keeps the newest user messages within the token budget, truncating the oldest kept one", () => {
  const msgs = [user("a".repeat(4000)), user("b".repeat(4000)), user("c".repeat(400))];
  // 1500 tokens ~ 6000 chars: c (100 tok) and b (1000 tok) fit, a is truncated.
  const kept = selectUserMessages(msgs, 1500);
  assertEquals(kept.length, 3);
  assertEquals(kept[1].content, "b".repeat(4000));
  assertEquals(kept[2].content, "c".repeat(400));
  assert(kept[0].content.length < 4000 && kept[0].content.includes("truncated"));
  // A budget exhausted by newer messages drops the oldest entirely.
  const tight = selectUserMessages(msgs, 1100);
  assertEquals(tight.map((m: any) => m.content[0]), ["b", "c"]);
});

// --- the stateful compactor -------------------------------------------------

function compactor(over: Record<string, unknown> = {}) {
  const persisted: any[] = [];
  const events: any[] = [];
  const seen: string[] = [];
  const c = makeMidTurnCompactor({
    config: { ...DEFAULT_CONTEXT_CONFIG, compactAtTokens: 3_000 },
    window: 200_000,
    prefixTokens: 0,
    initialMessageCount: 1,
    turnId: "t-1",
    callModel: (req) => {
      seen.push(req.messages[0].content as string);
      return Promise.resolve("SUMMARY-TEXT");
    },
    persist: (p) => {
      persisted.push(p);
    },
    emit: (e) => events.push(e),
    ...over,
  });
  return { c, persisted, events, seen };
}

Deno.test("compactor leaves messages alone below the threshold", async () => {
  const { c, persisted, seen } = compactor();
  const out = await c.prepare({ messages: turnOf(5, 10), steps: [] });
  assertEquals(out, undefined);
  assertEquals(persisted.length, 0);
  assertEquals(seen.length, 0);
});

Deno.test("compactor replaces older steps with a labelled summary above the threshold", async () => {
  const { c, persisted, events, seen } = compactor();
  const msgs = turnOf(6, 3000);
  const out = await c.prepare({ messages: msgs, steps: [] });
  assert(out, "expected a compacted message list");
  assertEquals(out[0], user("do the thing"));
  assertEquals(out[1].role, "user");
  assert(out[1].content.startsWith(MID_TURN_SUMMARY_PREFIX));
  assert(out[1].content.includes("SUMMARY-TEXT"));
  assert(!JSON.stringify(out).includes("1".repeat(3000)), "older tool output must be gone");
  assert(JSON.stringify(out).includes("6".repeat(3000)), "the latest tool output must survive");
  assertNoOrphans(out);
  assert(seen[0].includes("1".repeat(100)), "the summarizer sees the older output");
  assertEquals(persisted.length, 1);
  assertEquals(persisted[0].midTurn, true);
  assertEquals(persisted[0].summary, "SUMMARY-TEXT");
  assertEquals(persisted[0].summarizedToolCallIds, ["c-1", "c-2", "c-3"]);
  // Only messages that are not this turn's own steps go in the stored prefix.
  assertEquals(persisted[0].prefix.length, 2);
  assert(persisted[0].tokensAfter < persisted[0].tokensBefore);
  assertEquals(events.map((e) => e.type), ["context.compacted"]);
  assertEquals(events[0].data.midTurn, true);
  assertEquals(events[0].data.turnId, "t-1");
});

Deno.test("compactor keeps applying its checkpoint to later steps without re-summarizing", async () => {
  const { c, persisted } = compactor();
  const msgs = turnOf(6, 3000);
  const first = await c.prepare({ messages: msgs, steps: [] });
  assert(first);
  const next = [...msgs, call("c-7"), result("c-7", "seven")];
  const second = await c.prepare({ messages: next, steps: [] });
  assert(second);
  assertEquals(second.slice(0, first.length), first);
  assertEquals(second.slice(first.length), [call("c-7"), result("c-7", "seven")]);
  assertEquals(persisted.length, 1);
});

Deno.test("a summarizer failure leaves the messages uncompacted and does not throw", async () => {
  const { c, persisted, events } = compactor({ callModel: () => Promise.reject(new Error("502")) });
  const out = await c.prepare({ messages: turnOf(6, 3000), steps: [] });
  assertEquals(out, undefined);
  assertEquals(persisted.length, 0);
  assertEquals(events.length, 0);
});

Deno.test("compactor does not compact when the summary would not make the prompt smaller", async () => {
  const { c, persisted } = compactor({ callModel: () => Promise.resolve("S".repeat(200_000)) });
  const out = await c.prepare({ messages: turnOf(6, 3000), steps: [] });
  assertEquals(out, undefined);
  assertEquals(persisted.length, 0);
});

Deno.test("compactor honours the provider's observed prefill when it exceeds the estimate", async () => {
  const { c, persisted } = compactor();
  const msgs = turnOf(6, 10);
  // First call records what was sent; the provider then reports a prefill far
  // above the char/4 estimate.
  assertEquals(await c.prepare({ messages: msgs.slice(0, -2), steps: [] }), undefined);
  const out = await c.prepare({ messages: msgs, steps: [{ usage: { inputTokens: 50_000 } }] });
  assert(out);
  assertEquals(persisted.length, 1);
});

// What replay needs to skip that has no id: steered user messages (counted,
// in order) and the text of summarized steps (counted in chars). Both
// accumulate across compactions — a steered message kept verbatim in one
// checkpoint's tail is summarized by the next.
Deno.test("compactor counts the steered messages and step text a checkpoint covers, across compactions", async () => {
  const { c, persisted } = compactor();
  const withText = (text: string, id: string) => ({
    role: "assistant",
    content: [{ type: "text", text }, { type: "tool-call", toolCallId: id, toolName: "Read", input: {} }],
  });
  const msgs: any[] = [user("do the thing")];
  for (let i = 1; i <= 6; i++) {
    if (i === 5) msgs.push(user("STEERED"));
    msgs.push(i === 1 || i === 5 ? withText(`PRE${i}`, `c-${i}`) : call(`c-${i}`));
    msgs.push(result(`c-${i}`, String(i).repeat(3000)));
  }
  const first = await c.prepare({ messages: msgs, steps: [] });
  assert(first);
  assertEquals(persisted.length, 1);
  assertEquals(persisted[0].steeredInPrefix, 0, "the steered message is in the kept tail, a step of its own");
  assertEquals(persisted[0].summarizedTextChars, "PRE1".length);

  const more = [...msgs];
  for (let i = 7; i <= 9; i++) more.push(call(`c-${i}`), result(`c-${i}`, String(i).repeat(3000)));
  const second = await c.prepare({ messages: more, steps: [] });
  assert(second);
  assertEquals(persisted.length, 2);
  assertEquals(persisted[1].steeredInPrefix, 1, "now before the split: covered by the prefix");
  assertEquals(persisted[1].summarizedTextChars, "PRE1".length + "PRE5".length);
  assertEquals(JSON.stringify(second).split("STEERED").length - 1, 1);
});

Deno.test("compactor does not count an inline image's base64 as text tokens", async () => {
  // A 1.2 MB screenshot is ~300k chars/4 "tokens" by length, but a model
  // bills it at roughly a fixed ~1.6k; counted by length it would force a
  // compaction the real prompt never needed.
  const { c, persisted } = compactor();
  const msgs: any[] = [user("look at the page"), call("c-1"), {
    role: "tool",
    content: [{
      type: "tool-result",
      toolCallId: "c-1",
      toolName: "BrowserScreenshot",
      output: {
        type: "content",
        value: [{ type: "text", text: "Screenshot captured" }, {
          type: "image-data",
          data: "A".repeat(1_200_000),
          mediaType: "image/png",
        }],
      },
    }],
  }, call("c-2"), result("c-2", "ok")];
  const out = await c.prepare({ messages: msgs, steps: [] });
  assertEquals(out, undefined);
  assertEquals(persisted.length, 0);
});

// Only the newest images are sent (runner.ts passes tool-media.ts's
// limitRequestImages as shapeMessages); the estimate must count just those,
// or every screenshot of the turn would push toward a needless compaction.
Deno.test("compactor estimates the shaped list (per-request image cap), not every image of the turn", async () => {
  const imageStep = (id: string) => [call(id), {
    role: "tool",
    content: [{
      type: "tool-result",
      toolCallId: id,
      toolName: "Read",
      output: { type: "content", value: [{ type: "text", text: "img" }, { type: "image-data", data: "QUFB", mediaType: "image/png" }] },
    }],
  }];
  const msgs: any[] = [user("look"), ...["c-1", "c-2", "c-3", "c-4"].flatMap(imageStep), call("c-5"), result("c-5", "ok")];
  // 4 images ~ 6.4k tokens: over the 3k threshold, so unshaped it compacts.
  const control = compactor();
  assert(await control.c.prepare({ messages: msgs, steps: [] }));
  assertEquals(control.persisted.length, 1);

  const { c, persisted } = compactor({ shapeMessages: (m: any[]) => limitRequestImages(m, 1) });
  const out = await c.prepare({ messages: msgs, steps: [] });
  assertEquals(persisted.length, 0, "one image (~1.6k) stays under the threshold");
  assert(out, "the shaped list is what gets sent");
  assertEquals(JSON.stringify(out).split("image-data").length - 1, 1);
});
