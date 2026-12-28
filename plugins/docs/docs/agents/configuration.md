---
sidebar_position: 2
title: Agents Configuration
---

# Agents Configuration

Reference for the agents runtime's manifest fields, agent config and
environment variables. For what they do, see the [overview](./overview). For
the settings of the two first-party agents, see [claw](./claw#settings) and
[devx](./devx#settings).

## How a worker gets its environment

An agent worker does **not** inherit the host environment. Its environment is
built in this order, each layer overriding the previous one:

1. **Passthrough:** the host variables in the next table, copied only when set.
2. **The agent's `env` block** from `trex.agents[]`, with `${VAR}`,
   `${VAR:-default}` substitution against the host environment.
3. **Reserved keys**, which cannot be overridden: `TREX_AGENT_DIR`,
   `TREX_AGENT_NAME`, `TREX_PLUGIN_NAME`, and `TREX_AGENT_BASE`. Agents with
   linked memories also get `GBRAIN_MEMORY_TOKEN`, `MEMORY_MCP_URL` and
   `TREX_AGENT_MEMORIES`.

Any other variable, including channel credentials, `AGENTS_ESCALATE_TOOLS`
and `TREX_AUTO_REVIEW_MODEL`, reaches the worker only through the agent's
`env` block. For example:

```json
"env": {
  "DISCORD_BOT_TOKEN": "${DISCORD_BOT_TOKEN}",
  "AGENTS_ESCALATE_TOOLS": "${AGENTS_ESCALATE_TOOLS:-!GitPush,DeleteFile}",
  "TREX_AUTO_REVIEW_MODEL": "${TREX_AUTO_REVIEW_MODEL:-}"
}
```

The environment is fixed when the worker is created, so changing a value needs
a server restart.

## Manifest fields (`trex.agents[]`)

`trex.agents` is one object or an array. Only `@trex/` and `@ohdsi/` plugins
are honored.

| Field | Type | Default | Description |
|---|---|---|---|
| `name` | string | required | `^[a-z0-9][a-z0-9_-]*$` (case-insensitive). The mount path is `${PLUGINS_BASE_PATH}/<scope>/<name>`. |
| `dir` | string | `agent` | Agent directory, relative to the plugin. It must contain `instructions.md` or `instructions.edn`, or registration fails. |
| `env` | object | `{}` | Extra worker env vars with `${VAR}` substitution. Overrides passthrough values, not reserved keys. |
| `memory` | array | none | Linked [memories](../plugins/memory-plugins#linking-a-memory-to-an-agent): `[{ "name": "<memory>", "mode": "read" \| "readwrite" }]`, mode defaults to `read`. A link to an undeclared memory skips the agent. |

Skill packs are attached from the other side: see
[Skill Plugins](../plugins/skill-plugins).

## Agent config (`agent.ts`)

`agent.ts` (or `agent.js`) default-exports `defineAgent({...})`. `agent.edn`
is the declarative alternative for `model`, `max-steps`, `max-output-tokens`,
`context`, `reasoning-effort` and `skills`.

| Field | Default | Description |
|---|---|---|
| `model` | `TREX_AGENTS_DEFAULT_MODEL` | `provider/model-id`, see [providers](./overview#models-and-providers). |
| `maxSteps` | `25` | Model steps per turn. |
| `maxOutputTokens` | provider default | Output-token cap per model call. |
| `context` | see below | Context management settings. |
| `escalate` | deployment list | Replaces `AGENTS_ESCALATE_TOOLS` for this agent (same grammar). |
| `reasoningEffort` | unset | Applied to OpenAI models (and OpenAI models on Bedrock, default `medium`). |
| `skills` | all | On a subagent, narrows which of the parent's skills it advertises. |
| `scratchDir` | unset | Workspace-relative directory for temporary files. The auto-reviewer treats writes there as routine. |

Hooks are optional and called on every request: `resolveModel`, `resolveEngine`,
`resolveMaxSteps`, `buildInstructions`, `buildUserMessage`, `filterTools`,
`onToolCall`, `onToolResult`, `onTurnEnd`, `onCompact`, `resolveWorkspace`.
See [Agent Plugins](../plugins/agent-plugins#per-request-hooks).

### `context`

| Key | Default | Meaning |
|---|---|---|
| `freshToolOutputChars` | `20000` | Per-result cap for tool output in recent turns. |
| `staleToolOutputChars` | `2000` | Per-result cap for tool output in older turns. |
| `freshTurns` | `3` | How many recent turns count as fresh. |
| `compactAtFraction` | `0.75` | Compact when the prompt passes this share of the context window. |
| `compactAtTokens` | unset | Absolute ceiling for the compaction trigger, in tokens. |
| `verbatimTurnsAfterCompaction` | `3` | Turns kept word for word after a compaction. |
| `contextWindow` | per model, else `128000` | Context window override. |
| `summarizationPrompt` | built-in | Prompt for the compaction summary. |
| `deferredTools` | `[]` | Tools left out of the tool set until activated. |

## Host passthrough variables

These are forwarded from the host into every agent worker when set.

| Variable | Used for |
|---|---|
| `DATABASE_URL` | The session store (`agents` schema). |
| `TREX_AGENTS_DEFAULT_MODEL` | Model when the agent declares none, for example `anthropic/claude-sonnet-5`. |
| `ANTHROPIC_API_KEY` | `anthropic/` models. |
| `OPENAI_API_KEY`, `OPENAI_BASE_URL` | `openai/` models and unknown prefixes; the base URL selects an OpenAI-compatible endpoint. |
| `GOOGLE_GENERATIVE_AI_API_KEY` | `google/` models. |
| `AWS_BEARER_TOKEN_BEDROCK` | `bedrock/` and `bedrock-openai/` (Bedrock API key). |
| `AWS_REGION` | Bedrock region, default `us-east-1`. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` | `bedrock/` with SigV4 credentials, used when no bearer token is set. |
| `BEDROCK_OPENAI_BASE_URL` | Override for the `bedrock-openai/` endpoint. |
| `AZURE_RESOURCE_NAME`, `AZURE_API_KEY`, `AZURE_BASE_URL`, `AZURE_API_VERSION` | `azure/` (Azure OpenAI). |
| `ANTHROPIC_FOUNDRY_RESOURCE`, `ANTHROPIC_FOUNDRY_API_KEY`, `ANTHROPIC_FOUNDRY_BASE_URL` | `azure-anthropic/` (Microsoft Foundry). |
| `GOOGLE_VERTEX_PROJECT`, `GOOGLE_VERTEX_LOCATION`, `GOOGLE_VERTEX_API_KEY` | `vertex/`, `vertex-anthropic/`, `vertex-maas/`. |
| `GOOGLE_VERTEX_CREDENTIALS`, `GOOGLE_APPLICATION_CREDENTIALS` | Vertex service account: the JSON itself, or a path to it. |
| `TREX_ROOT_KEY` | OAuth connection broker (token encryption). Without it, OAuth connections are skipped. |
| `DEVX_ENCRYPTION_KEY` | Opens provider API keys that devx stores encrypted. |
| `AGENTS_IMAGE_INPUT` | `auto` (default), `on`, `off`: whether tool images go to the model. |
| `AGENTS_IMAGE_INPUT_MODELS` | Regex over model ids that opts more models into image input. |
| `AGENTS_IMAGE_MAX_PER_REQUEST` | Newest tool images per request, default `4`, `0` = none. |

## Worker variables set through `env`

Read inside the worker, so they must be set in the agent's `env` block.

| Variable | Default | Description |
|---|---|---|
| `AGENTS_ESCALATE_TOOLS` | see [overview](./overview#approvals) | Escalate list: comma-separated `Tool` or `Tool:scope\|scope`; prefix `!` for the hard tier. Empty string disables it. Unparseable keeps the default. |
| `TREX_AUTO_REVIEW_MODEL` | the agent's model | `provider/model-id` of the auto-mode reviewer. |

### Channel credentials

| Channel | Variables |
|---|---|
| `discord` | `DISCORD_PUBLIC_KEY` (webhook mode), `DISCORD_APPLICATION_ID`, `DISCORD_BOT_TOKEN`; optional `DISCORD_ALLOWED_USERS`, `DISCORD_ALLOWED_CHANNELS` |
| `slack` | `SLACK_SIGNING_SECRET`, `SLACK_BOT_TOKEN`; optional `SLACK_ALLOWED_USERS`, `SLACK_ALLOWED_CHANNELS` |
| `telegram` | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` |
| `twilio` | `TWILIO_AUTH_TOKEN`, `TWILIO_ACCOUNT_SID` |
| `github` | `GITHUB_WEBHOOK_SECRET`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_INSTALLATION_ID` |
| `linear` | `LINEAR_WEBHOOK_SECRET`, one of `LINEAR_API_KEY` / `LINEAR_AGENT_ACCESS_TOKEN` / `LINEAR_ACCESS_TOKEN` / `LINEAR_API_TOKEN`; optional `LINEAR_BOT_USER_ID` |
| `teams` | `MICROSOFT_APP_ID`, `MICROSOFT_APP_PASSWORD`, `MICROSOFT_TENANT_ID` (each falls back to `TEAMS_APP_ID`, `TEAMS_APP_PASSWORD`, `TEAMS_TENANT_ID`) |

### Gateway transports

These are read by the server when it registers the agent, from the agent's
`env` block. There is deliberately no host-wide switch.

| Variable | Default | Description |
|---|---|---|
| `DISCORD_GATEWAY` | off | `1`, `true`, `gateway`, `yes` or `on`: receive Discord interactions over an outbound gateway WebSocket instead of webhooks. Needs `DISCORD_BOT_TOKEN`; `DISCORD_PUBLIC_KEY` is then unused. |
| `DISCORD_MESSAGES` | off | Gateway only: also receive messages (mentions, task-thread replies). Needs the Message Content intent. |
| `DISCORD_GATEWAY_CHANNEL` | `discord` | Channel id that gateway events are forwarded to. |
| `SLACK_GATEWAY` | off | Same switch for Slack Socket Mode. Needs `SLACK_APP_TOKEN`. |
| `SLACK_GATEWAY_CHANNEL` | `slack` | Channel id for Slack Socket Mode events. |

## Server-side variables

Read by the main server process, from the host environment.

| Variable | Default | Description |
|---|---|---|
| `DISCORD_BOT_TOKEN` | none | Fallback bot token for gateway mode when the agent's `env` has none. |
| `SLACK_APP_TOKEN` | none | Fallback app token for Slack Socket Mode. |
| `DISCORD_GATEWAY_LOOPBACK_URL` | `http://127.0.0.1:8001` | Base URL the gateway client forwards events to. |
| `SLACK_GATEWAY_LOOPBACK_URL` | `DISCORD_GATEWAY_LOOPBACK_URL`, else `http://127.0.0.1:8001` | Same for Slack. |
| `GBRAIN_MEMORY_TOKEN` | empty | Bearer token for linked-memory tools, passed to agents with memory links. |
| `GBRAIN_MEMORY_INTERNAL_URL` | `http://127.0.0.1:8001/plugins/trex/memory` | Memory worker base URL for linked-memory tools. |

## Reserved worker variables

Set by Trex. A plugin's `env` block cannot override them.

| Variable | Value |
|---|---|
| `TREX_AGENT_DIR` | The staged copy of the agent directory. |
| `TREX_AGENT_NAME` | The manifest `name`. |
| `TREX_PLUGIN_NAME` | The plugin's package name. |
| `TREX_AGENT_BASE` | The agent's mount path, for example `/plugins/trex/claw`. |
| `GBRAIN_MEMORY_TOKEN`, `MEMORY_MCP_URL`, `TREX_AGENT_MEMORIES` | Only for agents with `memory` links. |

## Fixed limits

Not configurable. Listed so operators know what to expect.

| Limit | Value |
|---|---|
| Worker lifetime / stale-turn reap | 2 hours |
| Approval wait before timeout | 30 minutes (reminder every 5 minutes) |
| Auto-review timeout | 90 s, 3 attempts |
| Auto-review circuit breaker | 3 consecutive or 10 total denials per turn |
| Model-call retries | 5 attempts, backoff 5 s doubling to 60 s |
| Subagents per parent | 8 running, 50 in total |
| `agent_wait` timeout | default 60 s, max 600 s |
