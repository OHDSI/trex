---
sidebar_position: 6
---

# Agent Plugins

Agent plugins register long-running AI agents that run as isolated Deno
EdgeRuntime workers on the core-shipped agents runtime. Each declared agent
exposes an eve-compatible HTTP surface —
session creation, turns, human-in-the-loop approvals, and an SSE event stream —
plus a stateless `POST /chat` endpoint for the Vercel AI SDK UIMessage stream.
Sessions, turns, and steps are persisted so runs can be replayed and audited
from the Agent Runs dashboard.

Agents reuse the [function plugin](./function-plugins) proxy for routing, auth,
and SSE piping. At registration Trex stages the runtime (`core/server/agents`)
and the agent directory into a per-agent temporary directory, which becomes the
worker's `servicePath`.

This page covers authoring. How turns, subagents, approvals, channels and
models behave at runtime is described in the [agents runtime
overview](../agents/overview). Every environment variable is listed in
[Agents Configuration](../agents/configuration).

## Configuration

Declare agents under `trex.agents` in `package.json`:

```json
{
  "name": "@trex/my-plugin",
  "trex": {
    "agents": [
      {
        "name": "my-agent",
        "dir": "agent",
        "env": {
          "TREX_AGENTS_DEFAULT_MODEL": "anthropic/claude-sonnet-5"
        }
      }
    ]
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `name` | string | Agent name: an alphanumeric first character, then `[a-zA-Z0-9_-]`. Mounted at `${PLUGINS_BASE_PATH}/<scope>/<name>`. |
| `dir` | string | Agent directory relative to the plugin, containing `instructions.md` and friends. Default `agent`. Registration fails if neither `instructions.md` nor `instructions.edn` exists. |
| `env` | object | Per-agent env vars (with `${VAR}` substitution, same syntax as function plugins). Overrides passthrough vars; **cannot** override reserved keys. |
| `requiredRole` | string | Application role a caller needs for the session, chat, info and health routes. Admins always pass; channel webhooks are unaffected. Trex creates the role at boot. |
| `serviceUser` | string | User id the agent mints tokens for when it calls other plugins (with `${VAR}` substitution). Trex grants it `requiredRole` at every boot. |
| `memory` | array | Links to declared [memory plugin](./memory-plugins) brains: `[{ "name": "handbook", "mode": "read" \| "readwrite" }]`. Each link generates namespaced `<name>_search` / `<name>_recall` / `<name>_get_page` (and `<name>_capture` for `readwrite`) tools plus a usage skill at boot. A link to an undeclared memory skips this agent. |

`trex.agents` may be a single object or an array of them.

:::warning `@trex` scope required
Agent plugins must be published under the **`@trex/` scope**. The agents worker
does not authenticate callers inside the worker, so the loader relies on the
function proxy's `authContext` + `pluginAuthz` middleware, which only applies to
`@trex/...` plugins. A non-`@trex` agent plugin is **logged and skipped at
boot** rather than mounted as an unauthenticated HTTP surface.
:::

## Agent Directory Layout

The agent directory follows eve's layout (`instructions.md` is the only required
file):

```
agent/
├── instructions.md          # required — the system prompt (or instructions.edn)
├── agent.ts                 # optional — defineAgent({ model, maxSteps, hooks, ... })
├── deno.json                # optional — extra import-map entries for tools
├── dynamic-tools.ts         # optional — defineToolProvider (per-request tools)
├── tools/
│   ├── echo.ts              # one defineTool per file; filename = tool name
│   └── ...
├── skills/
│   ├── greeting-style.md    # skills/<name>.md or skills/<name>/SKILL.md
│   └── ...
├── channels/
│   ├── discord.ts           # one defineChannel per file; filename = channel id
│   └── ...
├── connections/
│   ├── linear.ts            # one MCP/OpenAPI connection per file; filename = connection name
│   └── ...
└── subagents/
    └── shouter/             # each subagent is itself an agent directory
        ├── instructions.md
        └── tools/
```

The loader accepts EDN equivalents (`instructions.edn`, `agent.edn`,
`skills/<name>.edn`) for eve-native authoring; when both an `.md`/`.ts` twin and
an `.edn` file exist, the eve-native form wins.

## Authoring API

The runtime injects an import map exposing:

- the `eve` authoring shim (`eve`, `eve/tools`, `eve/evals`, `eve/connections`,
  `eve/channels`, `eve/channels/<adapter>`), plus `eve/core/` for the runtime's
  own modules;
- the AI SDK: `ai` and `@ai-sdk/anthropic`, `@ai-sdk/openai`, `@ai-sdk/google`,
  `@ai-sdk/amazon-bedrock`, `@ai-sdk/azure`, `@ai-sdk/google-vertex`
  (with `/anthropic` and `/maas`);
- `zod`, `pg` and `edn-data`.

An agent's own `deno.json` imports are merged on top, so tools can pull in
extra npm dependencies. An agent may also import from sibling directories of
its plugin (for example devx's `../functions/...`); those are staged with it.

### Defining the agent

`agent.ts` default-exports `defineAgent(...)`. It's optional — an agent with only
`instructions.md` runs on the default model.

```ts
import { defineAgent } from "eve";

export default defineAgent({
  model: "anthropic/claude-sonnet-5", // eve/AI-Gateway "provider/model-id"
  maxSteps: 25,
});
```

`model` is a `provider/model-id` string. Supported providers are `anthropic`,
`openai`, `google`, `bedrock`, `bedrock-openai`, `azure`, `azure-anthropic`,
`vertex`, `vertex-anthropic` and `vertex-maas`. An unknown prefix goes through
the OpenAI provider, so OpenAI-compatible endpoints work through
`OPENAI_BASE_URL`. Credentials per provider are listed in
[Models and providers](../agents/overview#models-and-providers). If `model` is
omitted, the runtime uses `TREX_AGENTS_DEFAULT_MODEL`.

Other `defineAgent` fields: `maxOutputTokens`, `context` (compaction and
tool-output limits), `escalate` (per-agent escalate list), `reasoningEffort`,
`skills` (on subagents) and `scratchDir`. See
[Agent config](../agents/configuration#agent-config-agentts).

### Defining tools

Each file in `tools/` default-exports one `defineTool(...)`. The filename is the
tool name.

```ts
import { defineTool } from "eve/tools";

export default defineTool({
  description: "Echo the given text back.",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
  },
  execute: (input, ctx) =>
    Promise.resolve({ echoed: (input as { text: string }).text }),
});
```

| Field | Description |
|-------|-------------|
| `description` | Required. Shown to the model. |
| `inputSchema` | Required. A Zod schema or a JSON Schema object. |
| `execute(input, ctx)` | Required unless `clientOnly`. Runs server-side; may use `ctx.sql` / `ctx.emit`. |
| `needsApproval` | `true`: gate the call through the approval policy (see [Approvals](#approvals)). `"human"`: the call is itself a question for a person, so it always gates, never takes a sticky grant or the auto-reviewer's answer, and is denied when nobody can be asked. |
| `clientOnly` | Forward the call to the frontend instead of executing server-side. |
| `idempotent` | Marks the tool safe to retry. |
| `modifiesState` | The tool changes state. Such tools run one at a time and never alongside read-only tools in the same step. |
| `postsToChannel` | The tool talks to the channel itself (its own REST call). The runtime then does not post a "nothing happened" fallback for the turn. |

The `ctx` (`ToolContext`) carries `sessionId`, `userId` (from the proxy-injected
`x-user-id` header, never client `metadata`), `metadata`, a pg query fn `sql`, a
fire-and-forget `emit(name, data)` for custom progress events, the turn's abort
`signal`, and `activateTools(names)` for deferred tools. All are optional —
guard with `ctx?.sql?.(...)` / `ctx?.emit?.(...)`.

A tool can show the model images by returning
`{ type: "tool-media", text, media: [{ type: "image", data, mediaType }] }`
(base64 data). See [Images](../agents/overview#images).

### Per-request hooks

`defineAgent` accepts additive hooks called on **every** turn/chat request (never
cached at load time), each receiving a per-request `HookCtx` (`sessionId`,
`userId`, `bearerToken`, `env`, `sql`):

| Hook | Purpose |
|------|---------|
| `resolveModel(ctx)` | Return a model string or a `{ provider, modelId, apiKey, baseURL }` spec — e.g. per-tenant credentials. A throw fails the turn (no silent fallback to env credentials). |
| `buildInstructions(base, ctx)` | Return the effective system prompt, derived from the loaded `instructions.md`. A throw fails the turn. |
| `filterTools(name, def, ctx)` | Synchronous per-tool yes/no over the merged tool set (authored + dynamic + built-in). Return `false` to drop a tool. |
| `resolveMaxSteps(ctx)` | Return a step budget for this turn, or `undefined` to keep `maxSteps`. |
| `resolveEngine(ctx)` | Return an external engine that runs the whole turn with its own tools, or `undefined` for the normal model loop. |
| `buildUserMessage(base, ctx)` | Rewrite this turn's user message (the per-turn twin of `buildInstructions`, which keeps the system prompt cacheable). A throw fails the turn. |
| `onToolCall(call, ctx)` / `onToolResult(call, ctx)` | Run after the approval gate for authored, dynamic and MCP tools (not the `skill`/`agent`/`connection_search` built-ins). `onToolCall` may deny or rewrite the input, `onToolResult` may rewrite the result. A throwing hook denies that call. |
| `onTurnEnd(turn, ctx)` | After a successful turn. Errors are logged and ignored. |
| `onCompact(phase, info, ctx)` | Before (`pre`, may return text to keep in the summary) and after (`post`) a compaction. |
| `resolveWorkspace(info)` | The git worktree a session's file tools write into. Enables the turn diff route. |

A `dynamic-tools.ts` default-exporting `defineToolProvider((ctx) => ...)` supplies
per-request tools (e.g. from an MCP server). Unlike the hooks above, a rejecting
provider does **not** fail the turn — the runtime logs and continues with the
static tool set.

## Environment Variables

Agent workers do not inherit the host environment. They receive:

1. **Passthrough** host vars, forwarded only when set: `DATABASE_URL`,
   `TREX_AGENTS_DEFAULT_MODEL`, the provider credentials (Anthropic, OpenAI,
   Google, Bedrock, Azure, Microsoft Foundry, Vertex AI), `TREX_ROOT_KEY`,
   `DEVX_ENCRYPTION_KEY` and the `AGENTS_IMAGE_*` settings. The full list is in
   [Agents Configuration](../agents/configuration#host-passthrough-variables).
2. The agent entry's **`env`** block (with `${VAR}` substitution) — may override
   passthrough vars. Everything else, including channel credentials,
   `AGENTS_ESCALATE_TOOLS` and `TREX_AUTO_REVIEW_MODEL`, must come from here.
3. **Reserved** keys, injected last so they can't be overridden:
   `TREX_AGENT_DIR`, `TREX_AGENT_NAME`, `TREX_PLUGIN_NAME`, `TREX_AGENT_BASE`
   (the worker's mount path, used to strip the route prefix).

## HTTP API

Each agent mounts at `${PLUGINS_BASE_PATH}/<scope>/<name>` (default
`/plugins/trex/<name>`). The eve-compatible session protocol:

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/eve/v1/session` | Create a session. Optional `{ message, metadata }` starts the first turn immediately; `unattended`, `approverReachable` and `approvalMode` (`ask`/`auto`) set the approval behavior. Returns `{ sessionId, continuationToken }`. |
| `POST` | `/eve/v1/session/:id` | Follow-up turn. Accepts `message`, `inputResponses` (structured HITL answers) and/or `approvalMode`. A message sent while a turn runs is queued and steered into it. |
| `POST` | `/eve/v1/session/:id/cancel` | Cancel the running turn and its subagents. Owner-only. |
| `POST` | `/eve/v1/session/:id/approval` | Resolve a tool-approval request: `{ requestId, decision }` where `decision` is `approve`, `deny`, `always`, or `never`. Owner-only. |
| `GET` | `/eve/v1/session/:id/pending-approval` | The open approval request, if any. Owner-only. |
| `GET` | `/eve/v1/session/:id/auto-reviews` | Auto-mode review decisions, `?since=<iso>`. Owner-only. |
| `GET` | `/eve/v1/session/:id/stream` | SSE event stream (eve stream version 27; `?streamVersion=26` for the older vocabulary). Reconnect with `?startIndex=<count>`; `?follow=false` (v27) or `?replayOnly=1` (v26) skips the live tail. |
| `GET` | `/eve/v1/session/:id/turn/:turnId/diff` | `git diff` of the paths a turn touched (needs `resolveWorkspace`). |
| `GET` | `/eve/v1/info` | eve `AgentInfoResult` — tools, skills, subagents, instructions. |
| `GET` | `/eve/v1/health`, `/healthz` | Liveness. |
| `POST` | `/chat` | Stateless [AI SDK UIMessage stream](https://sdk.vercel.ai/) — no persistence; per-request turn used by `useChat` frontends. |

### Approvals

A tool with `needsApproval: true` goes through the approval policy. Depending
on the escalate list, the session's mode and any sticky grant, the call runs,
is denied, or pauses the turn with an `input.requested` event. The client
resolves a paused call via the `/approval` route:

- `approve` / `deny` are one-shot.
- `always` / `never` are sticky, stored per user, agent, tool and scope. They
  require an authenticated caller.
- `always` is refused for tools on the escalate list.
- An unanswered request times out after 30 minutes.

Sessions in auto mode ask a reviewer model first. The full policy (escalate
tiers, `AGENTS_ESCALATE_TOOLS`, unattended sessions, auto-review) is described
in [Approvals](../agents/overview#approvals).

## Channels

A channel is an inbound platform entry point — a Discord slash command, a
Slack mention, a GitHub issue comment — that starts or resumes an agent
session and delivers the reply back to the platform. Drop `channels/*.ts`
files at the agent-dir root, each default-exporting a `defineChannel(...)`
result (usually via a built-in adapter factory):

```ts
// channels/discord.ts
import { discordChannel } from "eve/channels/discord";
export default discordChannel();
```

Built-in adapters: `eve` (web), `discord`, `slack`, `telegram`, `twilio`
(SMS), `github`, `linear`, `teams`. Each mounts at
`…/eve/v1/<channelId>` under the agent's base path and authenticates by
**platform signature** (not the Trex JWT); credentials come from per-adapter
env vars (`DISCORD_PUBLIC_KEY`, `SLACK_SIGNING_SECRET`, …), which must be set
in the agent's `env` block because they are not on the passthrough list (see
[Channel credentials](../agents/configuration#channel-credentials)). The
Discord and Slack adapters also honor `DISCORD_ALLOWED_USERS` /
`DISCORD_ALLOWED_CHANNELS` and `SLACK_ALLOWED_USERS` / `SLACK_ALLOWED_CHANNELS`
(comma-separated ids); allow-listing a channel also covers threads spawned
inside it.

**Discord gateway mode**: setting `DISCORD_GATEWAY=1` in the agent's manifest
`env` block (per-agent, deliberately no host-wide fallback) makes the server
open an *outbound* WebSocket to Discord's gateway instead of receiving signed
webhooks — no public URL needed, works behind NAT. Leave the app's
Interactions Endpoint URL unset in the developer portal; `DISCORD_PUBLIC_KEY`
is not used in this mode. `DISCORD_MESSAGES=1` (gateway only) additionally
delivers plain messages, so mentions and replies in task threads drive the
agent. See [Discord](../agents/overview#discord) and the
[claw setup](../agents/claw#discord-setup).

The route URLs to register on each platform and the current
human-in-the-loop limitations per adapter are documented in
`core/server/agents/README.md` in the source tree.

## Connections

A connection exposes an external service's tools to the model with
credentials kept out of the prompt — a remote MCP server or an
OpenAPI-described HTTP API. Drop `connections/*.ts` files at the agent-dir
root; the file stem is the connection name and its tools are exposed as
`<name>__<tool>`:

```ts
// connections/linear.ts
import { defineMcpClientConnection } from "eve/connections";

export default defineMcpClientConnection({
  description: "Linear issue tracker (MCP).",
  url: "https://mcp.linear.app/sse",
  tools: { allow: ["create_issue", "search_issues"] },
});
```

`defineOpenApiConnection({ spec, baseUrl, tools })` generates one tool per
OpenAPI operation. `tools` takes exactly one of `allow` / `block`;
`approval: once()` gates every tool of a connection behind the standard
approval flow. When an agent has at least one connection, a built-in
`connection_search` tool helps the model discover the right `<name>__<tool>`
name. A broken or unreachable connection logs and continues — its tools are
absent that turn, never a turn failure.

Static auth uses env-var tokens or headers. For user-delegated OAuth, the
`trexConnect("<connector>")` broker resolves tokens per user at tool-call
time: registered connectors live in `agents.oauth_connectors`, tokens are
stored AES-GCM-encrypted in `agents.oauth_tokens` (gated by `TREX_ROOT_KEY`),
and a missing token emits a consent URL and parks the turn until the user
authorizes. Full connector registration and broker details:
`core/server/agents/README.md`.

## Linked Memories

The `memory` array on a `trex.agents[]` entry (see
[Configuration](#configuration)) links the agent to declared
[memory plugin](./memory-plugins) brains. The generated tools call the memory
worker's MCP endpoint over the internal inter-service path; captures land in
the agent's own `default` source and never overwrite imported knowledge.

## Skill Packs

Skills can also arrive from *other* plugins: a [skill plugin](./skill-plugins)
declares packs that name their target agents and get staged into the agent's
worker directory as `skills/<pack>--<skill>/` — even after the agent is
already running. The agent's own `skills/` directory always wins on
collision, and `GET /eve/v1/info` reports the injecting pack per skill.

## Persistence & Dashboard

Sessions, turns, and steps are written to the **`agents`** schema in the
`_config` database. The schema is created by the `agents-core` migration target,
registered once when the first agents-type plugin is loaded.

The admin GraphQL surface exposes `agentSessions(limit, offset, agent, status)`
and `agentSession(id)`, which power the **Agent Runs** pages in the web admin —
a session list plus a turn/step timeline with a live tail for running sessions.

Note: `POST /chat` is the stateless exception — it runs a per-request turn and
does **not** persist to the `agents` schema.

## Example

`@trex/devx` ships the `devx-agent` as a full reference: filesystem, shell,
background-process, git, GitHub and browser tools, subagents
(`code-explorer`, `code-reviewer`), skills, dynamic MCP tools, an external
engine, and most of the hooks above. See [devx coder](../agents/devx) and
`plugins/devx/agent/` in the source tree.

`@trex/claw` is a channel-first reference: a Discord facilitator agent that
takes a team's task thread to a reviewed pull request by driving the devx
coder, using the `discord` channel adapter in webhook or gateway mode,
thread-per-task sessions and approval buttons. See [claw](../agents/claw).
