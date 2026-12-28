// Resolves eve/AI-Gateway-style model strings ("provider/model-id") to AI SDK
// models using trex-configured credentials from env. Consolidates the two
// hand-rolled provider setups in devx (functions/agent.ts createModel) and
// Pythia (sdk.cljs).
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { createAzure } from "@ai-sdk/azure";
import { createVertex } from "@ai-sdk/google-vertex";
import { createVertexAnthropic } from "@ai-sdk/google-vertex/anthropic";
import { createVertexMaas } from "@ai-sdk/google-vertex/maas";
import type { AgentConfig, HookCtx, ModelSpec } from "../eve-shim/types.ts";

export function parseModelString(s: string): { provider: string; modelId: string } {
  const i = s.indexOf("/");
  if (i <= 0 || i === s.length - 1) {
    throw new Error(`agents: model must be "provider/model-id", got "${s}"`);
  }
  return { provider: s.slice(0, i), modelId: s.slice(i + 1) };
}

type EnvFn = (k: string) => string | undefined;

const defaultEnv: EnvFn = (k) => Deno.env.get(k);

// deno-lint-ignore no-explicit-any
export function resolveModel(modelString?: string, env: EnvFn = defaultEnv): any {
  const s = modelString || env("TREX_AGENTS_DEFAULT_MODEL");
  if (!s) {
    throw new Error(
      "agents: no model configured — set model in agent.ts (defineAgent) or TREX_AGENTS_DEFAULT_MODEL",
    );
  }
  const { provider, modelId } = parseModelString(s);
  return buildModel(provider, modelId, {}, env);
}

// Same provider constructors as resolveModel, but credentials come from the
// spec when present, env otherwise (a spec with its own baseURL must bring its
// own key, see apiKeyFor). Used by the resolveModel hook's
// ModelSpec-returning path (see resolveModelForTurn below) — kept separate
// from resolveModel because a ModelSpec is already parsed (no "provider/id"
// string to split) and never falls back to TREX_AGENTS_DEFAULT_MODEL.
// deno-lint-ignore no-explicit-any
export function resolveModelSpec(spec: ModelSpec, env: EnvFn = defaultEnv): any {
  return buildModel(spec.provider, spec.modelId, { apiKey: spec.apiKey, baseURL: spec.baseURL }, env);
}

interface Creds {
  apiKey?: string;
  baseURL?: string;
}

// deno-lint-ignore no-explicit-any
function buildModel(provider: string, modelId: string, creds: Creds, env: EnvFn): any {
  switch (provider) {
    case "anthropic":
      return createAnthropic({
        apiKey: apiKeyFor(provider, creds, env, "ANTHROPIC_API_KEY"),
        ...(creds.baseURL ? { baseURL: creds.baseURL } : {}),
      })(modelId);
    case "google":
      return createGoogleGenerativeAI({
        apiKey: apiKeyFor(provider, creds, env, "GOOGLE_GENERATIVE_AI_API_KEY"),
        ...(creds.baseURL ? { baseURL: creds.baseURL } : {}),
      })(modelId);
    case "bedrock":
      // A spec apiKey is used as the bearer token (bedrock has no plain
      // apiKey concept — see bedrockModel's bearer-token auth path).
      return bedrockModel(modelId, env, creds.apiKey);
    case "bedrock-openai": {
      // OpenAI models on AWS are not on bedrock-runtime: they are served from
      // the separate bedrock-mantle endpoint as an OpenAI-compatible Responses
      // API, authenticated with the Bedrock API key. A prefix of its own keeps
      // openai/ free for the direct OpenAI API.
      const region = env("AWS_REGION") || "us-east-1";
      return createOpenAI({
        apiKey: apiKeyFor(provider, creds, env, "AWS_BEARER_TOKEN_BEDROCK"),
        baseURL: creds.baseURL ?? env("BEDROCK_OPENAI_BASE_URL") ??
          `https://bedrock-mantle.${region}.api.aws/openai/v1`,
      })(modelId);
    }
    case "azure": {
      // Azure OpenAI; the model id is the deployment name.
      const baseURL = creds.baseURL ?? env("AZURE_BASE_URL");
      const apiVersion = env("AZURE_API_VERSION");
      return createAzure({
        apiKey: apiKeyFor(provider, creds, env, "AZURE_API_KEY"),
        ...(baseURL ? { baseURL } : { resourceName: env("AZURE_RESOURCE_NAME") }),
        ...(apiVersion ? { apiVersion } : {}),
      })(modelId);
    }
    case "azure-anthropic": {
      // Anthropic models in Microsoft Foundry speak the Anthropic Messages API (x-api-key
      // auth) under {resource}.services.ai.azure.com/anthropic/v1; the model id
      // is the deployment name.
      const resource = env("ANTHROPIC_FOUNDRY_RESOURCE");
      return createAnthropic({
        apiKey: apiKeyFor(provider, creds, env, "ANTHROPIC_FOUNDRY_API_KEY"),
        baseURL: creds.baseURL ?? env("ANTHROPIC_FOUNDRY_BASE_URL") ??
          `https://${resource}.services.ai.azure.com/anthropic/v1`,
      })(modelId);
    }
    case "vertex": {
      // Gemini on Vertex AI: an express-mode API key, or project + location
      // with a service account (see vertexSettings).
      const apiKey = apiKeyFor(provider, creds, env, "GOOGLE_VERTEX_API_KEY");
      return createVertex(apiKey ? { apiKey, ...baseURLOf(creds) } : vertexSettings(env, creds))(modelId);
    }
    // These two authenticate with the environment's service account only, so
    // they take no base URL from a spec.
    case "vertex-anthropic":
      if (creds.baseURL) throw new Error(ownKeyRequired(provider));
      return createVertexAnthropic(vertexSettings(env, creds))(modelId);
    case "vertex-maas":
      // Partner and open models served by Vertex AI as an OpenAI-compatible
      // endpoint, e.g. OpenAI's gpt-oss.
      if (creds.baseURL) throw new Error(ownKeyRequired(provider));
      return createVertexMaas(vertexSettings(env, creds))(modelId);
    case "openai":
    default: {
      // openai and openai-compatible (custom base url)
      const baseURL = creds.baseURL ?? env("OPENAI_BASE_URL");
      const apiKey = !creds.apiKey && isLocalServer(creds.baseURL)
        ? "not-needed"
        : apiKeyFor(provider, creds, env, "OPENAI_API_KEY");
      return createOpenAI({ apiKey, ...(baseURL ? { baseURL } : {}) })(modelId);
    }
  }
}

// The environment's keys belong to the endpoints the environment names. A base
// URL that comes with the spec is only ever sent the spec's own key.
function apiKeyFor(provider: string, creds: Creds, env: EnvFn, envKey: string): string | undefined {
  if (creds.baseURL && !creds.apiKey) throw new Error(ownKeyRequired(provider));
  return creds.apiKey ?? env(envKey);
}

function ownKeyRequired(provider: string): string {
  return `agents: the "${provider}" provider has a custom base URL but no API key of its own — ` +
    "add an API key to that provider config (any value will do for a server that does not check it), or remove its base URL";
}

// Ollama, vLLM and the like usually run without a key on the same machine,
// container network or LAN.
function isLocalServer(baseURL: string | undefined): boolean {
  if (!baseURL || !URL.canParse(baseURL)) return false;
  const host = new URL(baseURL).hostname;
  return host === "[::1]" || host === "host.docker.internal" || /^[^.:[\]]+$/.test(host) ||
    /^(127|10)(\.\d+){3}$|^192\.168(\.\d+){2}$|^172\.(1[6-9]|2\d|3[01])(\.\d+){2}$/.test(host);
}

function baseURLOf(creds: Creds): { baseURL?: string } {
  return creds.baseURL ? { baseURL: creds.baseURL } : {};
}

// Vertex AI project/location plus service-account auth. Agent workers only see
// forwarded env (plugin/agents.ts), so the key is handed to google-auth-library
// explicitly: GOOGLE_VERTEX_CREDENTIALS holds the service-account JSON itself,
// GOOGLE_APPLICATION_CREDENTIALS a path to it. With neither, google-auth-library
// falls back to its own discovery (e.g. a GCE/GKE metadata server).
export function vertexSettings(env: EnvFn, creds: Creds = {}) {
  const json = env("GOOGLE_VERTEX_CREDENTIALS");
  const keyFilename = env("GOOGLE_APPLICATION_CREDENTIALS");
  const googleAuthOptions = json
    ? { credentials: JSON.parse(json) }
    : keyFilename
    ? { keyFilename }
    : undefined;
  return {
    project: env("GOOGLE_VERTEX_PROJECT"),
    location: env("GOOGLE_VERTEX_LOCATION"),
    ...(googleAuthOptions ? { googleAuthOptions } : {}),
    ...baseURLOf(creds),
  };
}

// Resolution order for a single turn/chat request (spec H1): config.resolveModel
// hook wins when present — its rejection propagates (never falls back to
// config.model / env credentials, a wrong-account risk) — else the existing
// config.model → resolveModel(...) path. Called per request, never cached.
export async function resolveModelForTurn(
  config: AgentConfig,
  hookCtx?: HookCtx,
  // deno-lint-ignore no-explicit-any
): Promise<any> {
  if (config.resolveModel) {
    if (!hookCtx) {
      throw new Error("agents: resolveModel hook configured but no request context (hookCtx) available");
    }
    const result = await config.resolveModel(hookCtx);
    return typeof result === "string" ? resolveModel(result, hookCtx.env) : resolveModelSpec(result, hookCtx.env);
  }
  return resolveModel(config.model, hookCtx?.env);
}

// deno-lint-ignore no-explicit-any
function bedrockModel(modelId: string, env: EnvFn, bearerTokenOverride?: string): any {
  // deno-lint-ignore no-explicit-any
  const config: Record<string, any> = { region: env("AWS_REGION") || "us-east-1" };
  const bearerToken = bearerTokenOverride || env("AWS_BEARER_TOKEN_BEDROCK") || "";
  if (bearerToken) {
    // Bearer-token auth: dummy static credentials bypass SigV4, a custom fetch
    // injects the Authorization header. Bedrock also rejects assistant messages
    // whose content is toolUse-only, which happens in multi-step tool calling —
    // patch a "." text part in. Lifted from plugins/devx/functions/agent.ts.
    config.accessKeyId = "bearer-token-auth";
    config.secretAccessKey = "bearer-token-auth";
    const origFetch = globalThis.fetch;
    config.fetch = (url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("Authorization", `Bearer ${bearerToken}`);
      let body = init?.body;
      if (body && typeof body === "string") {
        try {
          const parsed = JSON.parse(body);
          if (parsed.messages) {
            for (const msg of parsed.messages) {
              if (msg.role === "assistant" && Array.isArray(msg.content)) {
                const hasText = msg.content.some((p: { text?: unknown }) => p.text != null);
                const hasToolUse = msg.content.some((p: { toolUse?: unknown }) => p.toolUse != null);
                if (hasToolUse && !hasText) msg.content.unshift({ text: "." });
              }
            }
            body = JSON.stringify(parsed);
          }
        } catch { /* non-JSON body — leave untouched */ }
      }
      return origFetch(url, { ...init, body, headers });
    };
  } else if (env("AWS_ACCESS_KEY_ID") && env("AWS_SECRET_ACCESS_KEY")) {
    // Regular AWS credentials (SigV4), passed explicitly because the env the
    // resolver reads (a worker's forwarded env, or a hook's) need not be
    // process.env.
    config.accessKeyId = env("AWS_ACCESS_KEY_ID");
    config.secretAccessKey = env("AWS_SECRET_ACCESS_KEY");
    const sessionToken = env("AWS_SESSION_TOKEN");
    if (sessionToken) config.sessionToken = sessionToken;
  }
  return createAmazonBedrock(config)(modelId);
}

// Task 15: Bedrock prompt caching for the stable TOOLS+SYSTEM prefix.
// `model.provider` ("amazon-bedrock" — verified against the installed
// @ai-sdk/amazon-bedrock@4.0.133's bedrock-chat-language-model.ts: `readonly
// provider = 'amazon-bedrock'`) is the only signal callers have for which
// wire format streamText will use; there's no separate "is this bedrock"
// flag threaded through resolveModelForTurn/resolveModel. Gate on it here so
// model objects of other providers are left completely untouched by the
// caller — see withSystemCachePoint (anthropic gets its own cacheControl
// branch via isAnthropicModel below; openai/google stay plain strings).
// deno-lint-ignore no-explicit-any
export function isBedrockModel(model: any): boolean {
  return model?.provider === "amazon-bedrock";
}

// Bedrock prompt caching is model-specific, not provider-wide: Anthropic Claude
// on Bedrock supports it, but other Bedrock models (e.g. Z.AI `zai.glm-*`)
// reject ANY request that carries a `cachePoint` with
// `AccessDeniedException: "You invoked an unsupported model or your request did
// not allow prompt caching."` — which, on a streaming turn, kills it silently
// (typing indicator, no reply). So `isBedrockModel` alone is too broad a gate
// for the cachePoint injection below: additionally require an Anthropic model
// id. The tools -> system -> messages ordering this caching relies on (see
// withSystemCachePoint) is Anthropic's Converse layout, which is exactly what
// it was designed and verified against; non-Anthropic Bedrock models are
// invoked plain (no cache point).
// deno-lint-ignore no-explicit-any
export function bedrockSupportsPromptCaching(model: any): boolean {
  return isBedrockModel(model) && /(^|\.)anthropic\./i.test(model?.modelId ?? "");
}

// The direct Anthropic provider. Its language-model objects report
// provider === "anthropic.messages" — NOT "anthropic" — verified against the
// installed @ai-sdk/anthropic@4.0.15: createAnthropic's providerName defaults
// to "anthropic.messages" and is passed through as the model's `provider`
// (and confirmed at runtime via a stub-fetch streamText probe). The
// providerOptions key it reads cacheControl from is still the plain
// "anthropic" (get-cache-control.ts reads providerMetadata.anthropic), so
// only this predicate — not the marker below — uses the dotted name.
// Anthropic models on Vertex AI (vertex-anthropic/) report "vertex.anthropic.messages"
// and read the same "anthropic" cacheControl key; Anthropic models in Microsoft
// Foundry (azure-anthropic/) is the direct provider with another base URL.
// deno-lint-ignore no-explicit-any
export function isAnthropicModel(model: any): boolean {
  return model?.provider === "anthropic.messages" || model?.provider === "vertex.anthropic.messages";
}

// deno-lint-ignore no-explicit-any
export function isOpenAIModel(model: any): boolean {
  // @ai-sdk/openai language models report provider "openai.responses" (default
  // callable) or "openai.chat"; a custom baseURL (e.g. an openai-compatible
  // gateway) keeps the same "openai.*" prefix.
  return typeof model?.provider === "string" && model.provider.startsWith("openai");
}

// OpenAI/Responses does AUTOMATIC prompt caching for prompts over ~1024 tokens
// (verified live: a repeated stable prefix reports ~all input tokens as
// cachedInputTokens on the 2nd call) — there is no cachePoint to place, which
// is why withSystemCachePoint no-ops for openai. A stable `promptCacheKey`
// only affects cache-hit ROUTING: OpenAI routes requests sharing a key to the
// same cache, so the stable TOOLS+SYSTEM prefix reuses its cache reliably
// across a session's turns (and as the deployment scales to multiple backends).
// Returns streamText-level providerOptions; empty ({}) for every non-openai
// provider (their caching is handled by withSystemCachePoint's cache markers).
// deno-lint-ignore no-explicit-any
export function cacheProviderOptions(model: any, cacheKey: string): Record<string, any> {
  if (cacheKey && isOpenAIModel(model)) {
    return { openai: { promptCacheKey: cacheKey } };
  }
  return {};
}

// Task 14: applies a subagent's declared `reasoningEffort` (AgentConfig,
// resolved by loader.ts's resolveAgentRole) to the resolved model's
// providerOptions. openai only for now — it's the one provider in this
// codebase with established precedent for a plain-string `reasoningEffort`
// providerOption (see model.test.ts's withToolCachePoint fixtures); anthropic
// reasoning is a token-budget object, not a "low"/"high"/"medium" string, and
// bolting an incorrect shape onto a live request with no test to catch it is
// worse than leaving it a no-op there until a real caller needs it. OpenAI
// models on bedrock-runtime get the effort too, with a default when unset (see
// isBedrockOpenAIModel below). Empty ({}) otherwise whenever effort is unset or
// the model isn't openai — same "no-op for everything this doesn't explicitly
// support" posture as cacheProviderOptions above.
//
// Fix round 1: silently doing nothing off-openai is exactly the trap an
// agent author falls into — `:reasoning-effort "high"` parses, loads, and
// then vanishes with nothing in the logs, on anthropic/bedrock, the primary
// provider family in this codebase. `warnReasoningEffortOnce` logs it ONCE
// per (agentLabel, provider) pair, not per turn/step — this runs on every
// streamText call (runner.ts), and a warning on every step of every child
// turn would be its own bug.
const warnedReasoningEffort = new Set<string>();
function warnReasoningEffortOnce(agentLabel: string, provider: string, effort: string): void {
  const key = `${agentLabel} ${provider}`;
  if (warnedReasoningEffort.has(key)) return;
  warnedReasoningEffort.add(key);
  console.warn(
    `agents: ${agentLabel} declares reasoningEffort="${effort}" but its resolved model provider is "${provider}", ` +
      `not openai — reasoningEffort is currently a no-op there (see model.ts's reasoningEffortProviderOptions)`,
  );
}

// OpenAI models served by bedrock-runtime (Converse), e.g.
// global.openai.gpt-6-luna, as opposed to the bedrock-openai/ Responses route.
// deno-lint-ignore no-explicit-any
export function isBedrockOpenAIModel(model: any): boolean {
  return isBedrockModel(model) && /(^|\.)openai\./i.test(model?.modelId ?? "");
}

// Converse runs OpenAI models without reasoning unless a request asks for it,
// and without it an agent stops after every tool call ("Next I'll ...") instead
// of finishing a multi-step task. "medium" is OpenAI's own API default.
const BEDROCK_OPENAI_DEFAULT_EFFORT = "medium";

// The field is set directly rather than through providerOptions.bedrock
// .reasoningConfig: @ai-sdk/amazon-bedrock 4.0.136 (the version in the trexsql
// image) only recognises ids that start with "openai." (so not the
// region-prefixed global./us. inference profiles) and maps every OpenAI model to
// `reasoning_effort`, which GPT-6 rejects ("Unknown parameter"). Only gpt-oss
// takes `reasoning_effort`; the GPT models take `reasoning.effort`.
function bedrockOpenAIReasoningFields(modelId: string, effort: string): Record<string, unknown> {
  return /(^|\.)openai\.gpt-oss-/i.test(modelId) ? { reasoning_effort: effort } : { reasoning: { effort } };
}

// `agentLabel` (e.g. a LoadedAgent's `dir`) identifies the agent in the
// warning above; optional only so a caller with no meaningful label (a bare
// unit test) can omit it, at the cost of a less actionable message.
// deno-lint-ignore no-explicit-any
export function reasoningEffortProviderOptions(model: any, effort: string | undefined, agentLabel?: string): Record<string, any> {
  if (isBedrockOpenAIModel(model)) {
    return {
      bedrock: {
        additionalModelRequestFields: bedrockOpenAIReasoningFields(model.modelId, effort || BEDROCK_OPENAI_DEFAULT_EFFORT),
      },
    };
  }
  if (!effort) return {};
  if (isOpenAIModel(model)) return { openai: { reasoningEffort: effort } };
  warnReasoningEffortOnce(agentLabel ?? "an agent", String(model?.provider ?? "unknown"), effort);
  return {};
}

// Merges N streamText-level providerOptions objects, per-provider-key —
// `{...a, ...b}` at the top level would let `b`'s "openai" entirely clobber
// `a`'s (e.g. reasoningEffortProviderOptions' `reasoningEffort` erasing
// cacheProviderOptions' `promptCacheKey`, or vice versa) instead of the two
// coexisting under the same provider key.
// deno-lint-ignore no-explicit-any
export function mergeProviderOptions(...opts: Record<string, any>[]): Record<string, any> {
  const out: Record<string, any> = {};
  for (const o of opts) {
    for (const [k, v] of Object.entries(o)) out[k] = { ...out[k], ...v };
  }
  return out;
}

// A SystemModelMessage carrying a provider cache marker (Bedrock cachePoint
// or Anthropic cacheControl), or the plain-string no-op for every other
// provider.
export type SystemPrompt = string | {
  role: "system";
  content: string;
  providerOptions:
    | { bedrock: { cachePoint: { type: "default" } } }
    | { anthropic: { cacheControl: { type: "ephemeral" } } };
};

// Wraps a plain system-prompt string in the AI SDK's SystemModelMessage
// shape with a provider cache marker covering everything up to and including
// the system block — a Bedrock cachePoint when the resolved model is a
// caching-capable (Anthropic) bedrock model,
// an Anthropic ephemeral cacheControl when it's the direct anthropic
// provider; returns the original string unchanged for every other provider
// (a true no-op: openai/google never see a providerOptions key).
//
// Why a cache point on `system` also covers the TOOLS prefix (the other half
// of the brief's "cache the stable TOOLS+SYSTEM prefix" target): the
// installed @ai-sdk/amazon-bedrock@^4.0.115 (resolves to 4.0.133 in the dx
// image's npm set) has NO mechanism to attach a cache point to the tools
// array — `BedrockCachePoint` is a valid member of
// `BedrockToolConfiguration.tools` per bedrock-api-types.ts, but
// bedrock-prepare-tools.ts's `prepareTools()` never constructs one; tool
// definitions cannot be cache-pointed directly in this SDK version. Bedrock's
// Converse API (for Anthropic models) builds the model context in the fixed
// order tools -> system -> messages — the same ordering Anthropic's own
// Messages API prompt-caching docs describe — so a cache point placed on the
// system block caches the entire prefix up to and including it, tool
// definitions included, as long as both are byte-identical across requests
// (true here: buildSystemPrompt/resolveInstructions and the built tool set
// are both deterministic per agent+metadata+turn). Confirmed against
// convert-to-bedrock-chat-messages.ts: a system message's
// `providerOptions.bedrock.cachePoint` becomes a second `{ cachePoint: {...} }`
// entry appended to the wire `system` array — a field bedrockModel()'s
// bearer-token custom fetch above never touches (it only rewrites
// `parsed.messages`), so the marker survives that rewrite unmodified.
// deno-lint-ignore no-explicit-any
export function withSystemCachePoint(model: any, system: string): SystemPrompt {
  if (bedrockSupportsPromptCaching(model)) {
    return {
      role: "system",
      content: system,
      providerOptions: { bedrock: { cachePoint: { type: "default" } } },
    };
  }
  // Anthropic prompt caching: an ephemeral cache_control on the system block
  // caches the stable TOOLS+SYSTEM prefix (Anthropic composes context in the
  // same tools -> system -> messages order as Bedrock's Converse API), so a
  // multi-turn session only pays to write that prefix once and reads it back
  // cheaply thereafter. Verified against the installed @ai-sdk/anthropic@4:
  // convert-to-anthropic-messages-api reads providerOptions.anthropic
  // .cacheControl on a system message and emits `cache_control` on the wire
  // system text block. openai/google fall through to the plain string below.
  if (isAnthropicModel(model)) {
    return {
      role: "system",
      content: system,
      providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
    };
  }
  return system;
}

// Conversation-tail prompt caching. withSystemCachePoint/withToolCachePoint
// cache the stable TOOLS+SYSTEM prefix, but every step of a tool loop
// re-sends the whole conversation too, and without a marker in `messages`
// anthropic/bedrock bill all of it at the full input price on every step. A
// marker on the last message of each step's request writes the conversation
// so far to the cache; the next step marks the message the previous step
// ended on as well (`previousLength`, that step's message count), so the
// request carries a breakpoint exactly where the previous write ended and
// reads that prefix back regardless of how many blocks the step appended
// (anthropic's automatic lookback only spans ~20 blocks, which a step with
// several parallel tool calls exceeds).
//
// At most two message markers: anthropic allows four cache breakpoints per
// request and the system block plus the last core tool use two. A
// `previousLength` that is not strictly inside the list (step 0, or a
// compaction shrank it) adds no second marker. Same narrow gates as
// withSystemCachePoint: bedrockSupportsPromptCaching (a non-Anthropic
// Bedrock model rejects any request carrying a cachePoint), isAnthropicModel
// for anthropic.messages and vertex-anthropic; openai caches automatically
// and every other provider gets nothing. Both providers honour a
// MESSAGE-level marker (verified in the installed packages: @ai-sdk/anthropic
// applies message providerOptions.anthropic.cacheControl to the message's
// last content part; @ai-sdk/amazon-bedrock appends a `cachePoint` block
// after a user/tool/assistant message whose providerOptions.bedrock.cachePoint
// is set).
//
// Returns undefined when nothing is marked, otherwise a NEW array in which
// only the marked messages are copies — the caller's messages (and the
// stored history they come from) are never mutated.
export const MAX_MESSAGE_CACHE_POINTS = 2;
// deno-lint-ignore no-explicit-any
export function withMessageCachePoints<M extends Record<string, any>>(
  // deno-lint-ignore no-explicit-any
  model: any,
  messages: M[],
  previousLength?: number,
): Array<M & { providerOptions?: Record<string, any> }> | undefined {
  const marker = isAnthropicModel(model)
    ? { anthropic: { cacheControl: { type: "ephemeral" } } }
    : bedrockSupportsPromptCaching(model)
    ? { bedrock: { cachePoint: { type: "default" } } }
    : undefined;
  if (!marker || messages.length === 0) return undefined;
  const last = messages.length - 1;
  const targets = [last];
  if (previousLength !== undefined && previousLength > 0 && previousLength - 1 < last) {
    targets.unshift(previousLength - 1);
  }
  const out: Array<M & { providerOptions?: Record<string, any> }> = [...messages];
  for (const i of targets.slice(-MAX_MESSAGE_CACHE_POINTS)) {
    const m = messages[i];
    out[i] = { ...m, providerOptions: mergeProviderOptions(m.providerOptions ?? {}, marker) };
  }
  return out;
}

// Task 13/14: the deferred-tool-loading cache breakpoint. `core` tools
// (never deferred, or deferred-but-not-yet-activated is impossible by
// construction — see partitionTools in context/toolsplit.ts) come first and
// are byte-identical across a session regardless of what gets activated;
// `activated` tools are appended AFTER the breakpoint. For anthropic/bedrock,
// the cache marker moves from the system message onto the LAST core tool
// instead — placing it on `system` (as withSystemCachePoint does today)
// would hash newly-appended activated tools into the same cached span the
// moment one is activated, forcing a full cache-write on every subsequent
// turn. Marking the last core tool instead means the cached span is exactly
// "tools[0..lastCore]", unaffected by anything appended after it. OpenAI
// gets no marker (automatic prefix caching, see cacheProviderOptions above);
// google and any other provider get no marker either — stable ordering is
// the only requirement for those.
// deno-lint-ignore no-explicit-any
export function withToolCachePoint<T>(model: any, core: [string, T][], activated: [string, T][]): Record<string, T> {
  const out: Record<string, T> = {};
  const lastIdx = core.length - 1;
  for (const [i, [name, def]] of core.entries()) {
    const isLast = i === lastIdx;
    // Merge into any providerOptions the tool already carries (e.g. a
    // connection-backed tool with its own provider hints) rather than
    // clobbering it — no tool in the codebase sets providerOptions today,
    // so this is currently inert, but a silent overwrite would fail a
    // future tool that does.
    const existing = (def as { providerOptions?: Record<string, unknown> }).providerOptions;
    // bedrockSupportsPromptCaching, NOT isBedrockModel. See that predicate's
    // comment: a non-Anthropic Bedrock model rejects ANY request carrying a
    // cachePoint with AccessDeniedException, which on a streaming turn kills
    // the turn silently — typing indicator, no reply. withSystemCachePoint
    // has always used the narrow gate; this function reintroduced the broad
    // one, which is the same defect the narrow gate exists to prevent.
    //
    // The bedrock branch is KEPT despite being inert on the wire today:
    // @ai-sdk/amazon-bedrock@4's prepareTools builds each toolSpec from name,
    // description, strict and inputSchema only — it never reads
    // tool.providerOptions (verified in the installed dist/index.js), so no
    // cachePoint reaches Converse from here. Only the SYSTEM-block marker
    // (withSystemCachePoint) is live on bedrock. It stays because it costs
    // nothing, because it is the correct placement the moment the provider
    // starts honouring it, and because deleting it would leave the bedrock
    // half of the deferred-tool cache design undocumented in code. The
    // anthropic branch above is NOT inert: @ai-sdk/anthropic@4 reads
    // tool.providerOptions for cacheControl and emits cache_control on the
    // wire tool definition.
    out[name] = isLast && isAnthropicModel(model)
      ? { ...def, providerOptions: { ...existing, anthropic: { cacheControl: { type: "ephemeral" } } } }
      : isLast && bedrockSupportsPromptCaching(model)
      ? { ...def, providerOptions: { ...existing, bedrock: { cachePoint: { type: "default" } } } }
      : def;
  }
  for (const [name, def] of activated) out[name] = def;
  return out;
}
