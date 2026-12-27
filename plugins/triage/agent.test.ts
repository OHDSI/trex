import { strict as assert } from "node:assert";
import type { HookCtx } from "eve";
import agent, { resolveModel } from "./agent/agent.ts";
Deno.test("triage is tool free and never falls back to host credentials", async () => {
  assert.equal(agent.maxSteps, 1);
  assert.equal(agent.filterTools?.("Bash", {} as never, {} as HookCtx), false);
  await assert.rejects(() => resolveModel({} as HookCtx));
  const real = globalThis.fetch;
  try {
    globalThis.fetch = async (_url, init) => {
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer test");
      return Response.json({
        configured: true,
        provider: "openai-compatible",
        model: "classifier",
        baseUrl: "https://example.org",
      });
    };
    const model = await resolveModel({ userId: "operator", bearerToken: "test" } as HookCtx);
    assert.equal(model.provider, "openai");
    assert.equal(model.modelId, "classifier");
  } finally {
    globalThis.fetch = real;
  }
});

Deno.test("Triage loads independently with instructions and no authored tools", async () => {
  const { loadAgent } = await import("../../core/server/agents/loader.ts");
  const loaded = await loadAgent(new URL("./agent/", import.meta.url).pathname);
  assert(loaded.instructions.includes("duplicateCandidates"));
  assert.equal(Object.keys(loaded.tools).length, 0);
  assert(loaded.config.resolveModel);
});
