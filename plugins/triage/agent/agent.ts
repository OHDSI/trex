import { defineAgent } from "eve";
import type { HookCtx, ModelSpec } from "eve";

const TRIAGE_MODEL_PROVIDERS = new Set(["anthropic", "openai", "google", "bedrock", "openai-compatible"]);

export async function resolveModel(ctx: HookCtx): Promise<ModelSpec> {
  if (!ctx.userId || !ctx.bearerToken) throw Error("Authenticated Triage identity required");
  const response = await fetch("http://127.0.0.1:33001/plugins/trex/devx-api/agent-model/triage", {
    headers: { Authorization: "Bearer " + ctx.bearerToken.replace(/^Bearer /i, "") },
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw Error("Triage model unavailable");
  const row = await response.json();
  if (
    !row.configured || !TRIAGE_MODEL_PROVIDERS.has(row.provider) ||
    (row.provider === "openai-compatible" && !row.baseUrl)
  ) throw Error("Configure a Triage model in DevX");
  return {
    provider: row.provider === "openai-compatible" ? "openai" : row.provider,
    modelId: row.model,
    apiKey: row.apiKey ?? undefined,
    baseURL: row.baseUrl ?? undefined,
  };
}

export default defineAgent({ maxSteps: 1, resolveModel, filterTools: () => false });
