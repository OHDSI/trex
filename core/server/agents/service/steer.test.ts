// deno test --no-check --allow-all --node-modules-dir=none agents/service/steer.test.ts
import { assert, assertEquals, assertRejects } from "jsr:@std/assert";
import { makeSteer } from "./steer.ts";
import type { AgentEvent } from "./events.ts";

function harness(queue: string[][]) {
  const persisted: Array<{ kind: string; payload: unknown }> = [];
  const events: AgentEvent[] = [];
  const steer = makeSteer({
    sessionId: "s-1",
    turnId: "t-1",
    store: {
      takeSteerableFollowUps: () =>
        Promise.resolve({ messages: queue.shift() ?? [], turnRunning: true, turnError: null }),
    },
    emit: (e) => events.push(e),
    persist: (kind, _name, payload) => {
      persisted.push({ kind, payload });
      return Promise.resolve();
    },
  });
  return { steer, persisted, events };
}

const u = (content: string) => ({ role: "user", content });

Deno.test("nothing queued leaves the step untouched", async () => {
  const { steer, persisted } = harness([[]]);
  assertEquals(await steer.prepareStep({ messages: [u("go")] }), {});
  assertEquals(persisted, []);
});

Deno.test("a queued message is appended as a user message, persisted and announced", async () => {
  const { steer, persisted, events } = harness([["use release mode", "and skip docs"]]);
  const out = await steer.prepareStep({ messages: [u("go"), { role: "assistant", content: "x" }] });
  assertEquals((out as { messages: unknown[] }).messages, [
    u("go"),
    { role: "assistant", content: "x" },
    u("use release mode\n\nand skip docs"),
  ]);
  assertEquals(persisted, [{ kind: "user-message", payload: { text: "use release mode\n\nand skip docs" } }]);
  assertEquals(events, [{ type: "message.steered", data: { turnId: "t-1", text: "use release mode\n\nand skip docs" } }]);
});

// ai's prepareStep override applies to ONE step: the next step's `messages`
// are rebuilt from the initial prompt plus the responses so far, without it.
// A steered message is part of the conversation from then on, so it has to be
// put back — where it was, not at the end.
Deno.test("a steered message stays in every later step, at the position it was delivered", async () => {
  const { steer } = harness([["steer me"], [], []]);
  const step1 = [u("go"), { role: "assistant", content: "a1" }, { role: "tool", content: "r1" }];
  await steer.prepareStep({ messages: step1 });
  const step2 = [...step1, { role: "assistant", content: "a2" }, { role: "tool", content: "r2" }];
  const out = (await steer.prepareStep({ messages: step2 })) as { messages: unknown[] };
  assertEquals(out.messages, [...step1, u("steer me"), { role: "assistant", content: "a2" }, { role: "tool", content: "r2" }]);
  assertEquals(JSON.stringify(out.messages).split("steer me").length - 1, 1, "delivered once per prompt");
});

// A retried attempt (retry.ts) restarts from the initial prompt; the drained
// message must still reach it — the queue no longer holds it.
Deno.test("a retried first step still carries what the abandoned attempt drained", async () => {
  const { steer, persisted } = harness([["late note"], []]);
  await steer.prepareStep({ messages: [u("go")] });
  const retry = (await steer.prepareStep({ messages: [u("go")] })) as { messages: unknown[] };
  assertEquals(retry.messages, [u("go"), u("late note")]);
  assertEquals(persisted.length, 1, "persisted once, not once per attempt");
});

Deno.test("a failed drain does not fail the step", async () => {
  const steer = makeSteer({
    sessionId: "s-1",
    turnId: "t-1",
    store: { takeSteerableFollowUps: () => Promise.reject(new Error("db down")) },
    emit: () => {},
    persist: () => Promise.resolve(),
  });
  const orig = console.error;
  const logged: string[] = [];
  console.error = (...a: unknown[]) => logged.push(a.map(String).join(" "));
  try {
    assertEquals(await steer.prepareStep({ messages: [u("go")] }), {});
  } finally {
    console.error = orig;
  }
  assert(logged.some((l) => l.includes("db down")));
});

// Cancelled from another worker: the row is no longer running, so the drain
// took nothing, and the turn stops at this step instead of stepping on.
Deno.test("a turn that is no longer running takes nothing and is stopped", async () => {
  const stopped: Array<string | null> = [];
  const persisted: unknown[] = [];
  const steer = makeSteer({
    sessionId: "s-1",
    turnId: "t-1",
    store: {
      takeSteerableFollowUps: (_s: string, turnId: string) => {
        assertEquals(turnId, "t-1", "the drain is scoped to this turn");
        return Promise.resolve({ messages: [], turnRunning: false, turnError: "turn cancelled by user" });
      },
    },
    emit: () => {},
    persist: (_k, _n, p) => {
      persisted.push(p);
      return Promise.resolve();
    },
    onTurnStopped: (error) => stopped.push(error),
  });
  await assertRejects(() => steer.prepareStep({ messages: [u("go")] }), Error, "no longer running");
  assertEquals(stopped, ["turn cancelled by user"]);
  assertEquals(persisted, []);
});
