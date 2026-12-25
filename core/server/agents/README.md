# `agents` plugin type

A trex plugin can declare one or more agents: [Vercel eve](https://github.com/vercel/eve)-layout
directories (`instructions.md`, `tools/*.ts`, `skills/*`, `subagents/*`, ...) that trex loads and
runs as an edge-runtime worker, with a shared runtime for the model loop, tool dispatch,
durability, and the eve-compatible HTTP surface. You write instructions, tools, skills, and
subagents; trex provides the loop, the session store, and the wire protocol.

Agent directories are meant to stay portable to real eve — see [COMPAT.md](./COMPAT.md) for
exactly where trex's implementation matches eve, where it deliberately diverges, and where it
falls short of eve's documented guarantees. This README is the day-to-day authoring and
operating guide; COMPAT.md is the detailed reconciliation record.

## Declaring an agent

Add a `trex.agents` array to the plugin's `package.json`:

```json
{
  "trex": {
    "agents": [
      { "name": "toy", "dir": "agent" }
    ]
  }
}
```

- `name` — required. First character must be alphanumeric, the rest `[a-zA-Z0-9_-]*`. Becomes the
  mount point: the agent is served at `/<plugin-scope>/<name>/...`.
- `dir` — the agent directory relative to the plugin root. Defaults to `"agent"` if omitted.

Each entry gets its own worker, started with a generated import map that maps `eve` / `eve/tools`
/ `eve/evals` to trex's shim (see "Authoring API" below) and forwards a fixed set of environment
variables (see "Models and credentials"). Registration fails fast at plugin-load time if
`instructions.md` (or `instructions.edn`) is missing — not at first request. Each registration
writes a small per-agent scratch directory (`trex-agents-*` under the system temp dir, holding the
generated import map and worker entry file); these accumulate across server boots and are safe to
clean up whenever the server is stopped.

## Directory layout

| Path | Required | v1 support |
|---|---|---|
| `instructions.md` | yes* | Always-on system prompt. *Or `instructions.edn` — see EDN alternatives below. |
| `agent.ts` | no | `defineAgent({ model, maxSteps })`. Defaults to `maxSteps: 25`, no model (falls back to `TREX_AGENTS_DEFAULT_MODEL`). `agent.js` also accepted. `agent.edn` accepted as a declarative alternative. |
| `tools/*.ts`, `tools/*.js`, `tools/*.mts`, `tools/*.mjs` | no | One tool per file; the filename (minus extension) is the tool name. Each file must default-export a `defineTool(...)` result. |
| `skills/<name>.md` | no | Full support. On-demand procedure; the skill's name + description are listed in the system prompt, content is loaded on demand by the built-in `skill` tool. |
| `skills/<name>/SKILL.md` | no | Full support, same semantics as the flat form (directory form for skills with adjacent assets). |
| `subagents/<name>/` | no | Full support, **one level deep only**. Each is itself an eve-layout directory (own `instructions.md`, `tools/`, `skills/`, model). Invoked via the built-in `agent` tool; a `subagents/` directory nested inside a subagent is logged and ignored. |
| `agent.edn`, `instructions.edn`, `skills/<name>.edn` | no | trex extension for CLJS-authored agents — see below. |
| `channels/*.ts`, `channels/*.js` | no | Supported. One channel per file, the filename (minus extension) is the channel id. Each file default-exports a `defineChannel(...)` result. Top-level only (subagents declare none — eve parity). See "Channels" below. |
| `connections/*.ts`, `connections/*.js` | no | Supported. One connection per file, the filename (minus extension) is the connection name. Each file default-exports a `defineMcpClientConnection(...)` or `defineOpenApiConnection(...)` result. Top-level only. See "Connections" below. |
| `sandbox/` | — | Not implemented in v1. Logged and skipped (not an error), so a real eve project directory still loads without crashing. |

Skills are sorted by name. Subagent names come from the `subagents/` directory entry names.

### EDN alternatives (CLJS authoring)

For ClojureScript-authored agents (build-time compiled to `.js`, e.g. via shadow-cljs), the loader
also accepts EDN files as declarative alternatives to the TypeScript/Markdown forms:

- `agent.edn` — `{:model "provider/model-id" :max-steps 20}`
- `instructions.edn` — either a bare EDN string, or `{:instructions "..."}`
- `skills/<name>.edn` — `{:description "..." :content "..."}`

**The eve-native file always wins when both exist** (`instructions.md` over `instructions.edn`,
`agent.ts`/`agent.js` over `agent.edn`, `skills/<name>.md` or `skills/<name>/SKILL.md` over
`skills/<name>.edn`). This keeps directories portable: on real eve, the EDN files are simply
invisible (not read) and the `.md`/`.ts` files carry the whole agent. EDN parse failures (malformed
syntax) fail loudly at load time; a missing EDN file is fine.

EDN *data resources* consumed by tools (e.g. a RAG corpus file) need no special support from the
loader — tools read and parse arbitrary files themselves.

## Authoring examples

The toy agent under `core/server/agents/testdata/toy-agent/agent/` (also mirrored at
`plugins-dev/toy-agent/agent/` for the real `eve eval` CLI) is a minimal but complete example
covering a tool, a `clientOnly` tool, a skill, and a subagent with its own tool.

`agent.ts`:

```ts
import { defineAgent } from "eve";

export default defineAgent({
  model: "anthropic/claude-sonnet-5",
});
```

`instructions.md`:

```
You are a toy demo agent for trex integration testing.
When asked to echo something, use the echo tool and repeat its output verbatim.
When asked to propose a card, call the propose_card tool.
```

`tools/echo.ts` — an ordinary server-executed tool:

```ts
import { defineTool } from "eve/tools";

export default defineTool({
  description: "Echo the given text back.",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
  },
  execute: (input) => Promise.resolve({ echoed: (input as { text: string }).text }),
});
```

`tools/propose_card.ts` — a `clientOnly` tool (no `execute`; the frontend renders it):

```ts
import { defineTool } from "eve/tools";

export default defineTool({
  description: "Propose a card for the user to accept or reject (rendered client-side).",
  inputSchema: {
    type: "object",
    properties: { title: { type: "string" } },
    required: ["title"],
  },
  clientOnly: true,
});
```

`skills/greeting-style.md` — description comes from frontmatter, content is the rest of the file:

```markdown
---
description: How to greet users in the toy agent's chipper style.
---

# Greeting style

Always greet with "Ahoy" and end greetings with an exclamation mark.
```

`subagents/shouter/instructions.md`:

```
You are the shouter subagent. Use the shout tool on the given text and return its output verbatim.
```

`subagents/shouter/tools/shout.ts`:

```ts
import { defineTool } from "eve/tools";

export default defineTool({
  description: "Uppercase the given text.",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
  },
  execute: (input) => Promise.resolve({ shouted: (input as { text: string }).text.toUpperCase() }),
});
```

`inputSchema` accepts either a raw JSON Schema object (as above — needed for CLJS-compiled tools)
or a zod schema (eve-native). Both work identically at execution time; see COMPAT.md divergence 7
for a `GET /eve/v1/info` introspection caveat with zod schemas specifically.

## Models and credentials

`agent.ts`'s `model` (or the EDN `agent.edn`'s `:model`) is an eve/AI-Gateway-style string,
`"provider/model-id"`, e.g. `"anthropic/claude-sonnet-5"`, `"bedrock/anthropic.claude-3-5-sonnet"`,
`"openai/gpt-4o"`. If an agent declares no model, `TREX_AGENTS_DEFAULT_MODEL` is used as the
fallback; a per-agent `model` always wins over the default.

Supported providers and the environment variables that configure them (forwarded from the host
into the agent worker when set):

| Provider prefix | Env var(s) | Notes |
|---|---|---|
| `anthropic` | `ANTHROPIC_API_KEY` | |
| `openai` (default/fallback prefix) | `OPENAI_API_KEY`, `OPENAI_BASE_URL` | `OPENAI_BASE_URL` is optional, for OpenAI-compatible endpoints. |
| `google` | `GOOGLE_GENERATIVE_AI_API_KEY` | |
| `bedrock` | `AWS_BEARER_TOKEN_BEDROCK`, `AWS_REGION`, or `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` (+ `AWS_SESSION_TOKEN`) | Bearer-token auth path (dummy static credentials bypass SigV4, a custom `fetch` injects the `Authorization` header) if `AWS_BEARER_TOKEN_BEDROCK` is set, else SigV4 with the access keys; `AWS_REGION` defaults to `us-east-1`. Also patches a `"."` text part into tool-use-only assistant messages, which Bedrock otherwise rejects. Anthropic models: `bedrock/us.anthropic.<model>`. |
| `bedrock-openai` | `AWS_BEARER_TOKEN_BEDROCK`, `AWS_REGION`, optional `BEDROCK_OPENAI_BASE_URL` | OpenAI models on AWS (e.g. `bedrock-openai/openai.gpt-5.6-terra`). They are not on bedrock-runtime; this calls the `bedrock-mantle.<region>.api.aws/openai/v1` Responses API with the Bedrock API key. |
| `azure` | `AZURE_RESOURCE_NAME` or `AZURE_BASE_URL`, `AZURE_API_KEY`, optional `AZURE_API_VERSION` | Azure OpenAI. The model id is the deployment name. |
| `azure-anthropic` | `ANTHROPIC_FOUNDRY_RESOURCE` or `ANTHROPIC_FOUNDRY_BASE_URL`, `ANTHROPIC_FOUNDRY_API_KEY` | Anthropic models in Microsoft Foundry (`https://<resource>.services.ai.azure.com/anthropic/v1`). The model id is the deployment name. |
| `vertex` | `GOOGLE_VERTEX_API_KEY` (express mode), or `GOOGLE_VERTEX_PROJECT` + `GOOGLE_VERTEX_LOCATION` with a service account | Gemini on Google Cloud Vertex AI. |
| `vertex-anthropic` | `GOOGLE_VERTEX_PROJECT`, `GOOGLE_VERTEX_LOCATION`, service account | Anthropic models on Vertex AI. |
| `vertex-maas` | `GOOGLE_VERTEX_PROJECT`, `GOOGLE_VERTEX_LOCATION`, service account | Partner/open models Vertex AI serves OpenAI-compatibly, e.g. `vertex-maas/openai/gpt-oss-120b-maas`. |
| — | `TREX_AGENTS_DEFAULT_MODEL` | Fallback model string when `agent.ts`/`agent.edn` declares none. |
| — | `DATABASE_URL` | Also forwarded; used by the agent runtime's own session store, not by tools directly. |

Vertex service accounts: set `GOOGLE_VERTEX_CREDENTIALS` to the service-account JSON, or
`GOOGLE_APPLICATION_CREDENTIALS` to a path readable by the worker; with neither,
google-auth-library's own discovery applies (e.g. the GCE/GKE metadata server).

Any provider prefix not listed above resolves through the OpenAI provider (so OpenAI-compatible
gateways work by setting `OPENAI_BASE_URL`).

Only the variables above are passed from the host environment into the worker — an agent's tools
cannot read arbitrary host env vars.

### Images from tools

A tool's `execute` may return `{ type: "tool-media", text, media: [{ type: "image", data, mediaType, label? }] }`
(`data` is base64; types in `eve-shim/types.ts`) to show the model an image — devx's `Read` on an image
file and `BrowserScreenshot` do. `service/tool-media.ts` resolves it: when the model accepts image input,
the image goes to the model as `image-data` for the rest of that turn; the stored step, the event
stream and every later turn get only `text` plus a short note naming the image (re-`Read` it to look
again), so base64 never lands in `agents.steps`. Models not known to take images get the text and an
explicit "Image not shown" note instead.

Every step of a turn re-sends the turn's messages, so each request keeps image content only for the
newest `AGENTS_IMAGE_MAX_PER_REQUEST` tool images (default 4); older image results go as their text
note ("Image not shown ... Read the file to look at it again"). Providers cap images per request
(Bedrock Converse 20; Anthropic 100, and at most 2000px per side once a request has more than 20), so
an image over 2000px per side is never sent — the tool result says so and how to resize it.

Known image-capable by default: direct/Vertex/Foundry Anthropic, Gemini, Bedrock Anthropic and Nova
(`nova-pro`/`lite`/`premier`, `nova-2-lite`/`pro`/`omni`), OpenAI/Azure Responses models named
`gpt-4o`/`gpt-4.1`/`gpt-5`/`o1`/`o3`/`o4` (not the text-only `o1-mini`, `o1-preview`, `o3-mini`, nor
audio/realtime variants). Everything else (e.g. a self-hosted OpenAI-compatible model) is text-only
unless configured. The model id is all the gate sees, so an **Azure deployment** (whose model id is the
deployment name) or a **Bedrock application inference profile** ARN needs `AGENTS_IMAGE_INPUT_MODELS`
to match it (e.g. `^my-gpt4o-deployment$` or the profile id):

| Env var | Values |
|---|---|
| `AGENTS_IMAGE_INPUT` | `auto` (default), `on`, `off` — force image input on/off for every model |
| `AGENTS_IMAGE_INPUT_MODELS` | regex over the model id (or Azure deployment name / Bedrock profile ARN) that opts more models in, e.g. `llava\|qwen2\.5-vl` |
| `AGENTS_IMAGE_MAX_PER_REQUEST` | how many of the turn's newest tool images one request carries (default `4`, `0` = none) |

All three are forwarded into agent workers; an agent's `env` entry in `trex.agents` can set them per agent.
A provider whose id ends in `.chat` (OpenAI/Azure chat completions, `vertex.maas.chat`,
`@ai-sdk/openai-compatible`'s `<name>.chat`) never gets images, not even when forced on: those
converters send a content tool result as JSON text, base64 included. A provider that rejects an image
anyway fails the turn (an HTTP 400 is not retried); set `AGENTS_IMAGE_INPUT=off` for that model.

## Runtime hooks

All of the hooks below are trex-only `AgentConfig`/`ToolContext` extensions, built and reconciled
across tasks H1-H4 (`.superpowers/sdd/task-h{1,2,3,4}-brief.md`) plus the four tool/turn hooks added
for the devx eve-loop cutover. Every one is called fresh per-request/per-turn — never cached at
agent-load time — and every one is additive: real eve's `defineAgent`/tool-authoring API silently
ignores fields it doesn't know about, so an agent directory that uses these still loads on real eve,
just without the hook's behavior. See COMPAT.md divergences 11-17 for the full reconciliation.

**`resolveModel`** — per-request model/credential resolution (e.g. per-tenant API keys), called
before every turn/chat request in place of the static `model` string:

```ts
export default defineAgent({
  resolveModel: async (ctx) => {
    const r = await ctx.sql(`SELECT model FROM tenant_models WHERE user_id = $1`, [ctx.userId]);
    // ctx.sql rows are `unknown` — narrow before use. Return a string or a ModelSpec.
    return (r.rows[0] as { model?: string } | undefined)?.model ?? "anthropic/claude-sonnet-5";
  },
});
```

*Eve portability*: an unknown `defineAgent` field, so real eve ignores it entirely and falls back
to its own model resolution — keep `model` set too if you want equivalent behavior there.

**`buildInstructions`** — rewrites the system prompt per request; receives the same base
(instructions + skills list + `<context>` metadata block) the default path would have sent verbatim:

```ts
export default defineAgent({
  buildInstructions: async (base, ctx) => {
    // ctx.metadata is client-supplied and typed `unknown` — narrow before use.
    const tenantId = (ctx.metadata as { tenantId?: string } | undefined)?.tenantId;
    const t = await ctx.sql(`SELECT name FROM tenants WHERE id = $1`, [tenantId]);
    return `${base}\n\nYou are assisting ${(t.rows[0] as { name?: string } | undefined)?.name ?? "a guest"}.`;
  },
});
```

*Eve portability*: same as `resolveModel` — an ignored field on real eve, which just uses
`instructions.md` verbatim there.

**`filterTools`** — a synchronous yes/no over the FULLY merged tool set (authored + dynamic-tools.ts
output + the built-in `skill`/`agent` tools); returning `false` drops the tool:

```ts
export default defineAgent({
  filterTools: (name, _def, ctx) =>
    !((ctx.metadata as { mode?: string } | undefined)?.mode === "plan" &&
      ["skill", "agent"].includes(name)),
});
```

*Eve portability*: ignored field on real eve — every tool this would have dropped stays present
there, so don't rely on `filterTools` alone to keep a tool out of a real-eve deployment.

**`onToolCall` / `onToolResult`** — tool-call interception, invoked by `toolset.ts`'s `authoredTool`
INSIDE `execute` and AFTER the `needsApproval` gate (a hook that ran first could approve on the
user's behalf). `onToolCall` may deny the call or rewrite its input; `onToolResult` may rewrite the
return value:

```ts
export default defineAgent({
  onToolCall: async (call, ctx) => {
    if (call.name === "run_command") return { allow: false, reason: "shell disabled for this tenant" };
    return { allow: true };
  },
  onToolResult: async (call, _ctx) => redact(call.result),
});
```

They apply to every tool routed through `authoredTool` (static, `dynamic-tools.ts` output, MCP) but
NOT to the `skill`/`agent`/`connection_search` built-ins, which bypass it entirely — so a hook cannot
police subagent delegation or skill loading. Read from `ctx.agent.config`, so a depth-1 subagent runs
the SUBAGENT's hooks (an `.edn` subagent carries no TS config, hence no hooks). Both fail CLOSED **in
core**: a throwing hook denies that call. That covers the hook function only — a plugin's own hook
implementation may still fail open internally (devx's command hooks deny only on exit code 2; see
COMPAT.md divergence 15).

**`onTurnEnd`** — fires once per turn from `runner.ts`, after `persistText()` and outside the
stream's `try/finally`, immediately before `runTurn` returns. NOT called for a failed turn. Errors
are logged and swallowed: the turn already succeeded, and a Stop-hook bug must not retro-fail
completed work:

```ts
export default defineAgent({
  onTurnEnd: async (turn, ctx) => { await audit(ctx.sessionId, turn.text, turn.finishReason); },
});
```

**`buildUserMessage`** — the per-turn twin of `buildInstructions`, applied to the USER message rather
than the system prompt (which is cache-pointed on the strength of being stable across turns, so
per-turn content folded into it would invalidate the prompt cache every request). Fails the turn on
throw, same posture as `buildInstructions`:

```ts
export default defineAgent({
  buildUserMessage: async (base, ctx) => `${base}${await renderAttachments(ctx)}`,
});
```

*Eve portability (all four)*: ignored fields on real eve — every tool call executes, every result
passes through unmodified, and the turn-lifecycle hooks never run there.

**`dynamic-tools.ts`** — an agent-dir-ROOT file (sibling of `instructions.md`, NOT inside `tools/`)
default-exporting `defineToolProvider(...)`; its output is merged into the static tool set on every
top-level `buildSdkTools` call (never at subagent depth). Authored `tools/*.ts` files win on a name
collision; a throwing/rejecting provider is logged and the turn continues with static tools only:

```ts
// dynamic-tools.ts
import { defineToolProvider } from "eve/tools";

export default defineToolProvider(async (ctx) => ({
  // e.g. built from an MCP server's tool listing, authenticated as the caller
  search: { description: "Search the docs", inputSchema: { type: "object", properties: { q: { type: "string" } } },
    execute: async (input) => ({ results: [], query: input, authed: !!ctx.bearerToken }) },
}));
```

*Eve portability*: real eve has no root-level `dynamic-tools.ts` convention and never imports this
file (it only scans `tools/*.ts`), so it's a harmless, unused file there rather than a broken one.

**`ToolContext.emit`** — fire-and-forget custom events from inside a tool's `execute()`; on the
session API it publishes a `tool.event` stream event and persists an `agents.steps` row
(`kind: 'custom'`), on `/chat` it writes an interleaved `data-${name}` UIMessage part:

```ts
export default defineTool({
  description: "Long-running task", inputSchema: { type: "object", properties: {} },
  execute: async (_input, ctx) => {
    ctx?.emit?.("progress", { pct: 50 });
    return { done: true };
  },
});
```

*Eve portability*: real eve's `ToolContext` has no `emit` field, so `ctx?.emit?.(...)` (always guard
with the optional chain — never assume it's present) is a safe no-op there; the tool runs unchanged,
it just never surfaces the progress events.

**`ToolContext.userId`** — the caller's identity, sourced ONLY from the `x-user-id` header the
control-server's auth middleware injects (never from client-supplied `metadata`, which is untrusted
request payload):

```ts
export default defineTool({
  description: "Whoami", inputSchema: { type: "object", properties: {} },
  execute: (_input, ctx) => Promise.resolve({ user: ctx?.userId ?? "anonymous" }),
});
```

*Eve portability*: real eve's `ToolContext` has no `userId` field either; reading `ctx?.userId`
there is `undefined`, not a crash — but tenant-scoping logic keyed on it has no real-eve-side
equivalent to fall back to.

**Sticky approvals (`always`/`never`)** — resolving a `needsApproval` request with `"always"` or
`"never"` (instead of `"approve"`/`"deny"`) both resolves that one request AND remembers the
decision for every future call to that SAME tool by that SAME authenticated user, in that
plugin/agent — skipping the one-shot approval flow entirely from then on:

```bash
curl -s -X POST https://<trex>/plugins/<scope>/<agent>/eve/v1/session/<id>/approval \
  -H 'content-type: application/json' -H 'x-user-id: u-1' \
  -d '{"requestId": "<request-id>", "decision": "always"}'
# future "guarded"-tool calls by u-1 in this plugin/agent skip approval entirely
```

`always`/`never` require an authenticated caller (`x-user-id`) — a 400 without one, since there's no
identity to key the consent on. Resolving ANY decision (including plain `approve`/`deny`) additionally
requires the caller to own the session: a session created with a known `x-user-id` (`created_by`) can
only have its approvals resolved by that same user (403 otherwise); an anonymous session (no
`created_by`) keeps the old behavior of anyone-with-the-id can resolve.

*Eve portability*: eve's own docs describe a different mechanism for this — per-input approval
*policies* (`always()`/`once()`/`never()` functions configured on the tool itself, see COMPAT.md's
"what we ignore"), which trex doesn't implement. This sticky-decision verb is a trex-only,
session-API-level extension (a `decision` value plus the `agents.tool_consents` table) with no
automatic real-eve equivalent — porting an agent that relies on it to real eve means re-expressing
the policy as an eve approval-policy function instead.

**Auto mode** — a session created with `"approvalMode": "auto"` (or switched by its owner with
`{"approvalMode": "auto" | "ask"}` on a follow-up POST) puts every gate that would wait for a human
to a reviewer model first (`service/auto-review.ts`, modelled on Codex's Guardian). The reviewer sees
the user messages and the agent's tool calls and output, never its reasoning, and answers
allow or deny under a written risk policy. An allow runs the call, and a deny returns the reason to the agent, which is told
not to work around it. The gate still goes to the human when the review fails or times out, when
it is a hard-tier action without explicit authorization, when it is a medium-risk action the user
did not authorize in substance, when it pushes to a default branch, or after 3 consecutive (or 10
total) denials in a turn. A Bash command made only of recognised reads (`git status/log/diff/show`,
`sed -n`, `cat`, `grep`, `find` without actions, ...; see `service/read-only-command.ts`) and in
no escalate tier is allowed by rule without asking the reviewer. Decisions are kept in
`agents.approvals` with `decided_by = 'auto-review'` (a rule's carry `review.rule`) and listed by
`GET /eve/v1/session/<id>/auto-reviews?since=<iso>`.
The reviewer uses `TREX_AUTO_REVIEW_MODEL` (`provider/model-id`) when set, else the agent's own
model; use a capable model, not a small one. A relay can attach the people's own messages to a
turn as `metadata.senderMessages: [{author, content}]`; the reviewer then takes authorization
from those and treats the relayed message itself as untrusted.

## HTTP surface

Routes are mounted under the plugin's scoped path, e.g. `/plugins/<scope>/<agent-name>/`. Auth
goes through the existing plugin authz middleware; the end-user bearer token is exposed to tools
via `ToolContext.bearerToken`.

### Eve-compatible session API

**Create a session** (optionally with a first message):

```bash
curl -s -X POST https://<trex>/plugins/<scope>/<agent>/eve/v1/session \
  -H 'content-type: application/json' \
  -d '{"message": "Use the echo tool to echo the word banana."}'
# -> 200 {"sessionId": "...", "continuationToken": "...", "deliveryId": "delivery_..."},
#    header x-eve-session-id: <id>
```

`continuationToken` is always equal to `sessionId` — trex has no separate channel layer to own a
distinct handle (see COMPAT.md divergence 1).

**Send a follow-up turn, and/or answer a pending approval** — bare `POST` to the session resource,
not a `/message` sub-path:

```bash
curl -s -X POST https://<trex>/plugins/<scope>/<agent>/eve/v1/session/<id> \
  -H 'content-type: application/json' \
  -d '{"message": "Now propose a card titled Ship it."}'
# -> 202 {"accepted": true, "sessionId": "...", "deliveryId": "delivery_..."}
#    (fire-and-forget: the reply streams over /stream, this response does NOT carry
#    a turnId or the reply text)
```

To answer a pending `needsApproval` request instead of (or in addition to) sending a message, pass
structured `inputResponses`:

```bash
curl -s -X POST https://<trex>/plugins/<scope>/<agent>/eve/v1/session/<id> \
  -H 'content-type: application/json' \
  -d '{"inputResponses": [{"requestId": "<request-id>", "optionId": "approve"}]}'
```

`optionId` must be `"approve"`, `"deny"`, `"always"`, or `"never"` (the latter two are sticky — see
"Runtime hooks" above); anything else is a 400. trex only implements approval-style human input, not
eve's `ask_question`. `"always"`/`"never"` additionally require an `x-user-id`-authenticated caller
(400 without one), and resolving any decision requires the caller to own the session, once it has a
known owner (403 otherwise — see "Runtime hooks" above).

**Stream events** (NDJSON, one JSON object per line, resumable). The stream is eve's version 27
by default (what eve 1.x clients require); add `?streamVersion=26` (or the request header
`x-eve-stream-version: 26`) for the v26 vocabulary below, which trex's own clients use. See
COMPAT.md, "eve 1.10 (stream version 27)":

```bash
curl -sN https://<trex>/plugins/<scope>/<agent>/eve/v1/session/<id>/stream
# reconnect from where you left off:
curl -sN "https://<trex>/plugins/<scope>/<agent>/eve/v1/session/<id>/stream?startIndex=12"
# replay only, no live tail: eve's ?follow=false (v27), or trex's own ?replayOnly=1 (v26):
curl -sN "https://<trex>/plugins/<scope>/<agent>/eve/v1/session/<id>/stream?follow=false"
curl -sN "https://<trex>/plugins/<scope>/<agent>/eve/v1/session/<id>/stream?replayOnly=1&streamVersion=26"
```

**Health / info** — the routes a real eve target-check (`eve eval --url`, `eve dev <url>`) polls
before treating a URL as a live target:

```bash
curl -s https://<trex>/plugins/<scope>/<agent>/eve/v1/health   # -> {"status": "ok"}
curl -s https://<trex>/plugins/<scope>/<agent>/eve/v1/info     # -> full AgentInfoResultSchema (see below)
```

`GET /eve/v1/info` reports `model`, `instructions`, `tools` (each entry carries a
`requiresApproval` key for `needsApproval` tools, plus a `clientOnly` key — the latter a trex
addition to eve's info shape), `skills`, and `subagents` faithfully; `channels`, `schedules`,
`connections`, `hooks`, `sandbox`, and `workflow` are always empty/`null` because those authored
slots aren't implemented (see "What we ignore" in COMPAT.md).

**Additive approval convenience route** (not part of eve's documented surface — resolves one
approval directly instead of routing it through `inputResponses`). `decision` takes the same
`"approve"`/`"deny"`/`"always"`/`"never"` values, with the same auth/ownership rules, as
`inputResponses[].optionId` above:

```bash
curl -s -X POST https://<trex>/plugins/<scope>/<agent>/eve/v1/session/<id>/approval \
  -H 'content-type: application/json' \
  -d '{"requestId": "<request-id>", "decision": "approve"}'
```

v26 stream event vocabulary: `turn.started`, `message.appended`, `message.completed`,
`actions.requested`, `action.result`, `input.requested`, `turn.completed`, `turn.failed`,
`session.waiting`, `session.failed`. A client should end its per-turn read on
`session.waiting`/`session.failed` (mirroring eve's own client), not on
`turn.completed`/`turn.failed` — see COMPAT.md for why, and for which of these events are and
aren't replayable after a reconnect.

### Chat endpoint (non-eve, AI SDK convenience)

`POST .../chat` returns an AI-SDK `toUIMessageStreamResponse()` stream, for `useChat`-based
frontends (no eve client involved):

```bash
curl -s -X POST https://<trex>/plugins/<scope>/<agent>/chat \
  -H 'content-type: application/json' \
  -d '{"messages": [{"role": "user", "parts": [{"type": "text", "text": "hello"}]}]}'
```

This is stateless from the caller's point of view (history comes from `messages[]` on each
request, not from a session id), though a session/turn is still persisted for observability. A
`needsApproval` tool called through `/chat` cannot pause a workflow the way it can on the session
API — it answers with `{"error": "approval required — use the session API"}` instead of hanging
a stateless request.

## Channels

A channel is an **inbound platform entry point** that starts (or resumes) an agent
session from an external service — a Discord slash command, a Slack mention, a
GitHub issue comment — and **delivers the reply back** to that platform. Channels
are eve's own concept and trex implements the same `defineChannel` authoring
contract, so **channel files stay portable to real eve** (same factory names,
same `defineChannel`/`POST`/`GET` helpers). Declare them by dropping
`channels/*.ts` files at the agent-dir root; the file stem is the channel id.

```ts
// channels/discord.ts
import { discordChannel } from "eve/channels/discord";
export default discordChannel();
```

Each channel default-exports a `defineChannel(...)` result — usually via one of
the eight built-in adapter factories, which fill in the per-platform signature
verify, prompt extraction, reply formatting, and HITL-widget encode/decode. A
`custom` channel calls `defineChannel({ routes, events })` directly with your own
routes and delivery handlers (the layer, no adapter). See COMPAT.md's "Channels"
section for exactly where each adapter matches eve and where it diverges.

### Supported channels (v1)

`eve` (web), `discord`, `slack`, `telegram`, `twilio` (SMS), `github`, `linear`,
`teams`, plus `custom` (author-defined HTTP routes). All eight built-in adapters
are HTTP webhooks — WebSocket channels (`WS()`) and Twilio *voice* media-streams
are deferred to v1.1 (COMPAT.md).

### Route URLs

Channel routes mount under the agent's scoped path, prefixed by the channel id:

```
<trex-host>/plugins/<scope>/<agent>/eve/v1/<channelId>/<route>
```

Every built-in adapter defaults its `route` to `/` (the channel root), so the
URL you register on the platform is simply
`<trex-host>/plugins/<scope>/<agent>/eve/v1/<channelId>` — e.g. a
`channels/discord.ts` mounts at `…/eve/v1/discord`. Pass `{ route: "/events" }`
to a factory to move it (e.g. `…/eve/v1/slack/events`) if a platform needs
distinct URLs for events vs. interactivity.

Channel webhook routes authenticate by **platform signature** (verified by the
adapter), **not** the trex `pluginAuthz` JWT — the layer exempts
`…/eve/v1/<channelId>/*` from `authContext`/`pluginAuthz` and each adapter must
pass its own `verify` before any session work runs (a bad signature 401s before
`send()`). The one exception is the **`eve` web channel**, which carries no
platform signature and therefore stays behind the trex JWT exactly like the
native session API. Replies are delivered **server-side in the background** (a
`waitUntil`-style primitive keeps the worker alive after the webhook ACK
returns), so the platform gets its answer even though no HTTP client holds the
stream; delivery is best-effort / at-least-once.

### Per-adapter setup

For each adapter, set the env vars (forwarded from the host into the worker, or
via the per-agent manifest `env`; each factory also accepts explicit
`credentials`/`opts` overrides — eve parity) and paste the route URL into the
platform's webhook/interactions config. `<base>` below is
`<trex-host>/plugins/<scope>/<agent>/eve/v1`.

| Channel | Env vars | URL to register (platform config field) |
|---|---|---|
| `discord` | `DISCORD_PUBLIC_KEY`, `DISCORD_APPLICATION_ID`, `DISCORD_BOT_TOKEN` | `<base>/discord` → Developer Portal → your app → "Interactions Endpoint URL" |
| `slack` | `SLACK_SIGNING_SECRET`, `SLACK_BOT_TOKEN` | `<base>/slack` → app config → Event Subscriptions "Request URL" **and** Interactivity "Request URL" **and** each Slash Command URL (one route handles all three by default) |
| `telegram` | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` | `<base>/telegram` → `setWebhook` call: `url=<base>/telegram&secret_token=<TELEGRAM_WEBHOOK_SECRET>` |
| `twilio` (SMS) | `TWILIO_AUTH_TOKEN`, `TWILIO_ACCOUNT_SID` (+ a `from` number via `twilioChannel({ from })`) | `<base>/twilio` → Console → your number → Messaging → "A message comes in" webhook (HTTP POST) |
| `github` | `GITHUB_WEBHOOK_SECRET`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_INSTALLATION_ID` | `<base>/github` → GitHub App settings → "Webhook URL" (subscribe to Issue/Issue comment/PR events) |
| `linear` | `LINEAR_WEBHOOK_SECRET`, `LINEAR_API_KEY` (or `LINEAR_AGENT_ACCESS_TOKEN`), optional `LINEAR_BOT_USER_ID` | `<base>/linear` → Settings → API → Webhooks → "URL" (subscribe to Comments/Issues) |
| `teams` | `MICROSOFT_APP_ID`, `MICROSOFT_APP_PASSWORD`, `MICROSOFT_TENANT_ID` (each falls back to `TEAMS_*`) | `<base>/teams` → Azure Bot resource → "Messaging endpoint" |
| `eve` (web) | — (trex JWT) | native browser traffic; behind the trex JWT, no platform webhook to register |

The GitHub App private key may be downloaded in PKCS1 (`BEGIN RSA PRIVATE KEY`)
form; the adapter converts it to PKCS8 in-process, so paste it as-is (see
COMPAT.md's "Channels" note). `LINEAR_API_KEY` (a `lin_api_…` personal key) and
an OAuth agent token are both accepted; the adapter picks the auth scheme by
prefix.

Every adapter also honors an optional inbound allow-list
(`core/server/agents/channels/allow.ts`): `<PREFIX>_ALLOWED_USERS` /
`<PREFIX>_ALLOWED_CHANNELS` env vars (e.g. `DISCORD_ALLOWED_USERS`,
comma-separated platform ids) restrict who can trigger the agent; neither set
means unrestricted. Allow-listing a conversation covers platform
sub-conversations (e.g. Discord threads) spawned inside it.

### Discord gateway mode (no public URL)

For deployments without a publicly reachable URL, the `discord` channel can
receive interactions over an *outbound* gateway WebSocket instead of the
inbound webhook (`core/server/agents/gateway/discord.ts`). Set
`DISCORD_GATEWAY=1` in the agent's manifest `env` block — the switch is
deliberately **per-agent only**, with no host-env fallback (a host-wide flag
would open a gateway client for every registered agent on the same bot token)
— and leave the app's Interactions Endpoint URL unset in the developer portal
(Discord routes interactions to the gateway exactly when no endpoint URL is
registered). Same bot, token, slash commands, and HITL widgets; only the
transport differs.

The gateway client runs in the main server process (not the worker — a worker
isolate can be reclaimed and can't hold a persistent socket) and forwards each
interaction to the unchanged channel adapter as a loopback POST signed with a
boot-time ephemeral Ed25519 key; the worker's `DISCORD_PUBLIC_KEY` is
overridden to that ephemeral public key at registration, so `DISCORD_PUBLIC_KEY`
does not need to be set in gateway mode. `DISCORD_GATEWAY_CHANNEL` picks the
channel id the interaction is forwarded to (default `discord`);
`DISCORD_GATEWAY_LOOPBACK_URL` overrides the loopback base (default
`http://127.0.0.1:8001`). `DISCORD_BOT_TOKEN` is required — it authenticates
the gateway connection. `plugins/claw/README.md` has the operator-facing
webhook-vs-gateway comparison.

### HITL over channels (v1 limitation — read this)

The adapters render human-in-the-loop approvals as native platform widgets
(Discord buttons, Slack Block Kit, Telegram inline keyboards, Adaptive Cards on
Teams, numbered plain-text lists on Twilio/GitHub/Linear). The **widget renders,
but the button/reply does not yet close the loop end-to-end**: the channel layer
has no token→session RESUME primitive a webhook route can call (`send()` always
starts a *fresh* turn), so every adapter exposes an injectable `opts.resume` seam
and the **default is a loud no-op** — it warns and drops the approval rather than
POSTing to a route that would 404. To wire HITL fully today you must supply
`opts.resume` (e.g. `discordChannel({ resume: myResumeFn })`) that calls the
native approval route yourself. See COMPAT.md's "Channels — known v1 limitations"
and `channels/ACCEPTANCE.md`.

## Connections

A **connection** is a declarative, per-agent integration that exposes an
*external service's* tools to the model with credentials kept **out of the
prompt** — a remote MCP server, or an OpenAPI-described HTTP API. Connections are
eve's own concept; trex implements the same `defineMcpClientConnection` /
`defineOpenApiConnection` authoring contract, so **static-auth + MCP/OpenAPI
connection files stay portable to real eve**. The one intentional break is
`trexConnect` (trex's OAuth broker, replacing Vercel Connect — see "OAuth" below
and COMPAT.md). Declare connections by dropping `connections/*.ts` files at the
agent-dir root; the file stem is the connection name, and its tools are exposed
as `<name>__<tool>`.

Connections plug into the **tool layer** (not the session/channel layer): each is
realized on demand as a dynamic tool provider, so a broken/unreachable connection
logs and continues — its tools are simply absent that turn, never a turn failure.

### `connection_search` and tool naming

When an agent has ≥1 connection, a built-in **`connection_search`** tool is added:
the model calls it with `{ query }` and gets back the best-matching
`<name>__<tool>` names + descriptions, so it can discover the right tool without
the whole connection surface being spelled out in the system prompt. In v1 this is
**discovery only** — the `<name>__<tool>` tools are still realized eagerly and
stay directly callable; `connection_search` just helps the model *name* them.

### MCP connection

```ts
// connections/linear.ts
import { defineMcpClientConnection } from "eve/connections";
import { once } from "eve/tools/approval";

export default defineMcpClientConnection({
  description: "Linear issue tracker (MCP).",
  url: "https://mcp.linear.app/sse",
  // optional: narrow the model-visible tools (exactly one of allow/block)
  tools: { allow: ["create_issue", "search_issues"] },
  // optional: pause for approval before each call
  approval: once(),
});
```

The server's tools become `linear__create_issue`, `linear__search_issues`, ….
The transport tries streamable-HTTP first, then falls back to SSE.

### OpenAPI connection

```ts
// connections/petstore.ts
import { defineOpenApiConnection } from "eve/connections";

export default defineOpenApiConnection({
  description: "Pet Store API.",
  spec: {/* inline OpenAPI 3.x / Swagger 2.0 document object (or a JSON string) */},
  baseUrl: "https://api.example.com", // optional: override the spec's server URL
  tools: { block: ["deletePet"] },    // exactly one of allow/block
});
```

One tool is generated per operation (`petstore__<operationId>`). In v1 the `spec`
must be an **inline document object or a JSON string** — remote-URL, file-path,
and YAML specs are deferred (COMPAT.md).

`tools` accepts **exactly one** of `allow`/`block` (the filter is over the *bare*
remote tool name; specifying both, or neither, is a load-time error).
`approval: once()` (from `eve/tools/approval`) marks every tool of that connection
`needsApproval`, so it rides the same approval park/resume + sticky-consent flow
as a `needsApproval` authored tool (see "Runtime hooks").

### Static auth

Credentials come from env / the per-agent manifest `env` (spec 007) / functions of
session ctx. This path is byte-portable to real eve:

```ts
export default defineMcpClientConnection({
  description: "Internal service.",
  url: "https://mcp.internal/sse",
  // Bearer token — sent as `Authorization: Bearer <token>`:
  auth: { getToken: async (ctx) => ({ token: process.env.INTERNAL_TOKEN! }) },
  // …or arbitrary headers (a literal map, or a function of ctx):
  // headers: { "X-Api-Key": process.env.INTERNAL_KEY! },
});
```

Omit both `auth` and `headers` for a no-auth (public/local) server.

### OAuth (the trex broker — `trexConnect`)

For **user-delegated** OAuth, trex ships its own broker (replacing Vercel
Connect). Reference a registered connector by name:

```ts
import { defineMcpClientConnection, trexConnect } from "eve/connections";

export default defineMcpClientConnection({
  description: "GitHub (user-delegated).",
  url: "https://mcp.github.example/sse",
  auth: trexConnect("github"),               // user-scoped (default)
  // auth: trexConnect("github", { principalType: "app" }),  // app-scoped
});
```

At tool-call time the broker resolves `(principal, connector)` to a live token:
a valid stored token is used as-is, an expiring one is **refreshed** silently, and
when there's **no** token the tool emits a consent URL (as a `tool.event`) and
**parks** the turn until the user authorizes (or a 5-minute timeout). A user-scoped
connection with no principal fails closed with `principal_required` (it never
borrows another principal's token).

**Register a connector** — insert a row into `agents.oauth_connectors` (one small
admin route set, mirroring devx's provider-config routes):

| Column | Meaning |
|---|---|
| `id` | the name you pass to `trexConnect("<id>")` |
| `authorization_url` | the provider's authorize endpoint |
| `token_url` | the provider's token endpoint |
| `client_id` | your OAuth app's client id |
| `client_secret_ref` | the **env var name** holding the client secret (never the secret itself) |
| `scopes` | space-delimited scopes to request |
| `principal_scope` | `user` (per-user tokens) or `app` (one app-wide token) |

The consent round-trip runs through two routes mounted on the agent
(**exempt from the trex JWT** — authenticated only by a signed, expiring
`state`):

```
<base>/eve/v1/oauth/<connector>/start?state=<signed>     # → 302 to the provider
<base>/eve/v1/oauth/<connector>/callback?code=…&state=…  # → exchange + store, resume the parked turn
```

`<base>` is `<trex-host>/plugins/<scope>/<agent>/eve/v1`. Tokens are stored
**encrypted** (AES-GCM via the DEK) in `agents.oauth_tokens`, keyed by
`(principal_type, principal_id, connector)`; app-scoped tokens live under the
`__app__` sentinel principal.

**Env vars for the broker:**

| Env var | Purpose |
|---|---|
| `TREX_ROOT_KEY` | **Gates the whole broker.** Needed to unwrap the DEK (token encryption-at-rest) and derive the HMAC state secret. Unset (or a DEK-init failure) → the `/oauth/*` routes 404 and `trexConnect` connections skip with a "not configured" log; every non-oauth agent still boots. |
| `<client_secret_ref>` | The env var each connector's `client_secret_ref` names — the OAuth client secret, resolved at exchange/refresh time. An unset/empty ref is a hard error (never sends an empty secret). |

**v1 limitations** (see COMPAT.md's "Connections — known v1 limitations"): a
**channel**-initiated session can't complete OAuth yet (the channel principal
isn't threaded into `HookCtx.principal`, so it fails closed — web sessions with an
`x-user-id` work); an oauth-gated **MCP** connection can't enumerate its tools
until after the first authorization (OpenAPI parks cleanly from cold); and the
callback `redirect_uri` is derived from the worker's request origin (behind a
proxy with a different public origin, a `PUBLIC_URL` override — a follow-up — is
needed). `connections/ACCEPTANCE.md` is the manual live-acceptance checklist.

## Linked memories

An agent's manifest entry (`trex.agents[]` in `package.json`, not the agent
directory) can link declared `memory`-plugin brains by name:

```json
{ "name": "librarian", "dir": "agent", "memory": [{ "name": "handbook", "mode": "readwrite" }] }
```

Each link auto-generates namespaced tools (`<name>_search`, `<name>_recall`,
`<name>_get_page`, plus `<name>_capture` for `readwrite`) and a `<name>-memory`
skill, staged into the agent's directory at boot — generation refuses to
overwrite hand-authored files of the same name. The tools forward to the
memory worker's MCP endpoint; captures land in the agent's own `default`
source and never overwrite imported knowledge. This is a trex-only manifest
extension (real eve has no equivalent — the generated files are plain eve
tools/skills, so a staged directory still loads there). See
`plugins/memory/docs/OPERATIONS.md` for declaring memories, env vars, and the
open verification gaps.

## Skill packs (`trex.skills`)

A plugin can declare named packs of skills that get injected into OTHER
plugins' agents — the pack names its targets, so you deploy the agent first
and skills to it afterwards:

```json
{
  "name": "@trex/ohdsi-skills",
  "trex": {
    "skills": [
      { "name": "ohdsi-cohorts", "dir": "pack", "agents": ["claw", "coder"] },
      { "name": "house-style",   "dir": "style", "agents": ["*"] }
    ]
  }
}
```

Pack layout (directory-form skills only, so supporting files travel with the
skill; `connections/` is optional):

```
pack/
  skills/
    cohort-building/
      SKILL.md            # frontmatter `description:` + body
      references/*.md     # supporting files, referenced by relative path
  connections/
    atlas.ts              # defineMcpClientConnection(...) — tools surface as
                          #   <pack>--atlas__<tool>
```

Semantics:

- `agents` lists exact agent names, or `"*"` for every agent on the
  deployment (including agents from plugins installed later — a `"*"` pack
  changes other plugins' prompt surface by design; declare deliberately).
- Trusted scopes only (`@trex/`, `@ohdsi/`) — packs inject prompt content
  and MCP connections.
- Staged skills are namespaced `skills/<pack>--<skill>/` (`--` is reserved;
  don't use it in hand-authored skill names). `/eve/v1/info` reports the
  pack per skill in `skills.static[].pack`.
- A pack colliding with a hand-authored file fails the deployment loudly;
  the agent is left unchanged.
- Deploying a skills plugin after its target agent is running re-stages that
  agent's worker dir and swaps it in atomically; the next request runs with
  the new skills (sessions are DB-backed — nothing is lost). Removing the
  plugin takes effect at next boot.
- A pack targeting an agent that doesn't exist yet simply waits; it attaches
  when that agent appears.

## Tool extensions and eve portability

`defineTool` accepts eve's real fields (`description`, `inputSchema`, `execute`, `needsApproval`)
plus three trex extensions, each meant to be a no-op or trivially strippable on real eve:

- **`clientOnly: true`** — no `execute`. The tool call is emitted on the stream
  (`actions.requested`, carrying a `clientOnly` flag) for a frontend to render (e.g. a proposal
  card) instead of running server-side; the turn ends with `finishReason: "tool-calls"`, and the
  client's response comes back as context on the next message. Not part of eve's documented event
  shape — a strict eve client would still see the tool call, just without knowing it was
  client-rendered.
- **`needsApproval: true`** — eve-native, honored for real. The turn pauses at the tool call, an
  `input.requested` event goes to the stream with an approval request, and the tool's `execute`
  only runs after `POST .../session/:id` (with `inputResponses`) or `POST .../approval` resolves
  it `"approve"`. A `"deny"` or a timeout (default 5 minutes) makes the tool call return an error
  result instead of running. The wait is polled in-process inside the live request — see the
  durability note below for what happens if the worker restarts mid-wait. `"always"`/`"never"`
  sticky decisions (a trex-only extension, not eve-native) can also short-circuit this wait entirely
  for future calls — see "Runtime hooks" above.
- **`idempotent: true`** — an eve-native hint intended for a workflow retry policy. It is accepted
  and typed but currently a no-op: v1 has no Workflow DevKit integration and therefore no retry
  policy that reads it (see "Durability" below).

`inputSchema` also accepts a raw JSON Schema object in addition to eve-native zod — additive, not
a break; needed for the ClojureScript authoring path where tools are compiled ahead of time to
plain JSON Schema.

## Sandboxing

Tools run **in-process** in the agent's Deno worker — there is no microVM or other sandbox
isolation (eve's `sandbox/` directory, and any seeded `/workspace`, is not implemented; it's
detected and ignored the same way `connections/` is). A tool has the same
filesystem/network access as the worker process itself. This is an intentional, documented
out-of-scope decision (spec §1) rather than an oversight: trex's self-hosted trust model assumes
the operator running the stack trusts the plugins they install, the same way a `functions` plugin
already runs arbitrary server-side code. Don't load an agent directory (or its tools) from an
untrusted source.

## Durability

Every step of a turn (`model`, `text`, `tool-call`, `tool-result`, `client-tool-call`, `error`,
`finish`) is persisted to Postgres as it happens, in a dedicated `agents` schema:
`agents.sessions` → `agents.turns` → `agents.steps`, plus `agents.approvals` for pending
`needsApproval` decisions. A client that reconnects to `.../stream` gets replay of everything
already persisted, followed by the live tail.

This is **turn-level durability**, not full workflow durability. The design considered adopting
the open-source Workflow DevKit (one turn = one workflow run, replay-safe steps, park/resume
surviving a process restart) and reserved a nullable `agents.turns.workflow_run_id` column for it,
but a go/no-go spike found architectural blockers in this codebase (no compiler pass available at
runtime for dynamically-loaded agent directories, no persistent worker process in trex's model) —
verdict **NO-GO**. Per the spec's own fallback rule, that integration was skipped for v1. Concrete
consequences:

- If the worker process dies mid-turn (mid model call or mid tool execution), the turn is left in
  `running` status forever — nothing resumes it automatically.
- A `needsApproval` wait lives entirely in-memory inside the one live request handling that turn.
  The `agents.approvals` row itself survives a restart (the decision is durable once made), but if
  the worker restarts while a decision is still pending, nothing is left running to observe it —
  that turn is stranded.
- Not every wire event is replayable: `turn.started`, `input.requested`, `session.waiting`, and
  `session.failed` are published live only (no matching `agents.steps` row), so a client that
  reconnects with `?startIndex=<n>` after missing one of those four will never see it.

See COMPAT.md's "Durability" section for the full detail and the spike writeup at
`specs/006-agents-plugin-type/spike-workflow.md`.

## Evals

Eve's evals convention is adopted unchanged: an `evals/` directory with one `evals.config.ts` at
its root plus `evals/**/*.eval.ts` files (one file per eval, path = eval id), authored with
`defineEval({ description, judge?, async test(t) {...} })`.

`plugins-dev/toy-agent/evals/evals.config.ts`:

```ts
import { defineEvalConfig } from "eve/evals";

export default defineEvalConfig({});
```

`plugins-dev/toy-agent/evals/echo.eval.ts`:

```ts
import { defineEval } from "eve/evals";
import { includes } from "eve/evals/expect";

export default defineEval({
  description: "toy agent echoes via the echo tool",
  async test(t) {
    await t.send("Use the echo tool to echo the word banana, then repeat it.");
    t.succeeded();
    t.calledTool("echo");
    t.check(t.reply, includes("banana"));
  },
});
```

The primary way to run evals is the real `eve` CLI, against a live trex-hosted agent:

```bash
cd plugins-dev/toy-agent
npx eve eval --url https://<trex>/plugins/<scope>/<agent>
```

This has been verified end-to-end: against a live target running trex's actual
`handler.ts`/`store.ts`/`runner.ts`/`loader.ts` code, the real `eve@1.10.0` CLI passes a single
turn (`succeeded`, `calledTool(echo)`, `includes(banana)`), a follow-up on the same session, and a
raw POST read back with `t.target.attach(id).nextTurn()`, with no fallback runner needed. The
`eve` CLI 1.x needs Node.js 24 or newer. `core/server/agents/eve-shim/evals.ts` only exists to make `.eval.ts` files loadable by a
possible trex-side fallback runner in the future; it is not required for the `eve eval --url` path
above to work. See COMPAT.md's "eve-eval verdict" section for the full run log.

## Further reading

[COMPAT.md](./COMPAT.md) has the full reconciliation against real eve: every deliberate divergence
in the HTTP/event surface, the "Channels" section (per-adapter vendoring/reimplementation record,
the eve-model divergences, and the known v1 limitations), the "Connections" section (MCP/OpenAPI,
the trex OAuth broker vs eve's `connect`, and the known v1 limitations), everything the loader
still ignores entirely (`sandbox/`, `schedules/`, `hooks/`, and several stream events eve documents
that we don't emit), the AI SDK version skew between eve's tooling and trex's runtime, and the
verified-vs-provisional breakdown of what was actually exercised end-to-end.
`channels/ACCEPTANCE.md` and `connections/ACCEPTANCE.md` are the manual live-acceptance checklists
(deferred to an environment with real platform/provider credentials).
