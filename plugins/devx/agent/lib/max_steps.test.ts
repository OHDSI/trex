// The per-turn step budget devx hands core's resolveMaxSteps hook.
import { assertEquals } from "jsr:@std/assert";
import type { HookCtx } from "../../../../core/server/agents/eve-shim/types.ts";
import agentConfig from "../agent.ts";
import { DEFAULT_MAX_STEPS } from "../../functions/coder_context.ts";

const resolveMaxSteps = agentConfig.resolveMaxSteps!;

function ctx(metadata: unknown, maxSteps?: number | null): HookCtx {
  return {
    sessionId: "s-1",
    userId: "u-1",
    env: () => undefined,
    metadata,
    sql: (query: string) =>
      Promise.resolve({ rows: query.includes("FROM devx.settings") && maxSteps !== undefined ? [{ max_steps: maxSteps }] : [] }),
  };
}

Deno.test("resolveMaxSteps: browser turns use the default without a user setting", async () => {
  assertEquals(await resolveMaxSteps(ctx(undefined)), DEFAULT_MAX_STEPS);
});

Deno.test("resolveMaxSteps: a user's max_steps setting applies, clamped to a sane range", async () => {
  assertEquals(await resolveMaxSteps(ctx(undefined, 40)), 40);
  assertEquals(await resolveMaxSteps(ctx(undefined, 100000)), 500);
  assertEquals(await resolveMaxSteps(ctx(undefined, 0)), DEFAULT_MAX_STEPS);
});

Deno.test("resolveMaxSteps: a channel-driven coder gets at least the channel floor", async () => {
  assertEquals(await resolveMaxSteps(ctx({ profile: "channel" })), 200);
  assertEquals(await resolveMaxSteps(ctx({ profile: "channel" }, 300)), 300);
});
