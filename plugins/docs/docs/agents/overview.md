---
sidebar_position: 1
title: Agents Runtime
---

# Agents Runtime

Trex ships an agents runtime in `core/server/agents`. A plugin declares one or
more agents in its `package.json`; Trex runs each one as an isolated Deno
worker and provides everything around the model loop: tool dispatch,
subagents, approvals, context management, a Postgres-backed session store,
an eve-compatible HTTP API and chat-platform channels.

Two first-party agents are built on it:

- [claw](./claw), a facilitator that takes a coding task from a Discord
  thread with several people to a reviewed pull request.
- [the devx coder](./devx) (`devx-agent`), the coding agent that claw drives
  and that the devx web UI talks to.

How to author an agent (directory layout, `defineAgent`, `defineTool`,
channels, connections) is covered in [Agent Plugins](../plugins/agent-plugins).
This page explains how the runtime behaves once an agent is running. Every
environment variable it reads is listed in [Configuration](./configuration).

## What an agent plugin is

An agent is a directory (by default `agent/` inside the plugin) with at least
an `instructions.md`. The plugin names it under `trex.agents`:

```json
{
  "name": "@trex/my-plugin",
  "trex": {
    "agents": [{ "name": "my-agent", "dir": "agent", "env": { "TREX_AGENTS_DEFAULT_MODEL": "anthropic/claude-sonnet-5" } }]
  }
}
```

At boot Trex copies the runtime and the agent directory into a temporary
directory (`trex-agents-*`), generates an import map (`eve`, `eve/tools`,
`eve/channels/*`, `eve/connections`, `ai`, the `@ai-sdk/*` providers, `zod`,
`pg`), and starts a worker whose environment contains only a fixed passthrough
list plus the agent's own `env` block. The agent is mounted at
`${PLUGINS_BASE_PATH}/<scope>/<name>` (for example `/plugins/trex/claw`).

Only `@trex/` and `@ohdsi/` plugins may declare agents: the worker does not
authenticate callers itself, it relies on the plugin proxy's auth middleware,
which only runs for those scopes. Other plugins are logged and skipped.

## How a turn runs

A **session** is a conversation; each user message starts a **turn**; a turn
is a loop of model **steps**, each of which may call tools. Sessions, turns,
steps, approvals and follow-ups are stored in the `agents` schema of the
`_config` database (migrations in `core/server/agents/migrations`).

```mermaid
sequenceDiagram
    participant C as Client / channel
    participant H as Session API
    participant R as Runner
    participant M as Model
    participant T as Tools
    C->>H: POST /eve/v1/session/:id { message }
    H->>H: queue if a turn is already running
    H->>R: start turn (compact history first if needed)
    loop up to maxSteps
        R->>M: system prompt + tools + history
        M-->>R: text and tool calls
        R->>T: run tool calls (approval gate first)
        T-->>R: results
    end
    R-->>C: turn.completed (usage) over /stream
```

- **Step budget.** `maxSteps` defaults to 25 (`defineAgent({ maxSteps })`, or a
  per-turn value from the `resolveMaxSteps` hook). `maxOutputTokens` caps each
  model call.
- **Tool execution order.** Tools marked `modifiesState` run one at a time and
  never alongside read-only tools in the same step.
- **Retries.** A model call refused with a 429, a 5xx or a connection error is
  retried up to 5 attempts in total, with backoff starting at 5 s, doubling,
  capped at 60 s. Each retry emits `model.retrying`.
- **Busy sessions.** A message sent while a turn runs is not a second
  concurrent turn. It goes into a follow-up queue (`message.queued` event).
- **Steering.** A queued message reaches the running top-level turn at the next
  step boundary instead of waiting for the turn to end. It is stored as a
  `user-message` step and announced as `message.steered`. Messages still queued
  when the turn completes or fails run as the next turn. After a cancel they
  wait for the next message.
- **Cancel.** `POST /eve/v1/session/:id/cancel` (session owner only) aborts the
  running turn, denies its pending approvals and stops its live subagents.
- **Stale turns.** A worker lives at most 2 hours, and a periodic sweep reaps
  turns still `running` after 2 hours (`turn.reaped`).
- **Engines.** An agent can hand a whole turn to an external agent loop
  through the `resolveEngine` hook instead of running the model loop. devx uses
  this for its `claude-code` engine (see [devx](./devx#engines)). Such turns
  still pass through the same approval gate. `POST /chat` refuses an engine
  turn with 501.

### Built-in tools

On top of the agent's own tools, top-level turns get:

| Tool | When | What it does |
|---|---|---|
| `skill` | the agent has skills | Loads a skill's full text on demand. Only names and descriptions are in the system prompt. |
| `agent` | always | Runs a subagent on a subtask and waits for its result. Omit `agent` to delegate to a copy of yourself. |
| `agent_spawn`, `agent_list`, `agent_wait`, `agent_result`, `agent_stop`, `agent_send` | session API turns (not `/chat`) | Start subagents in the background, list them, wait for them (`timeout_ms` default 60 000, max 600 000), read their result, stop them, send them a message while they run. |
| `connection_search` | the agent has connections | Finds `<connection>__<tool>` names by keyword. |

An authored tool with the same name replaces the built-in.

### Subagents

Subagents live in `subagents/<name>/` (one level deep). Each is a full agent
directory with its own instructions, tools and model. A child runs as its own
session and turn, linked to the parent, so its steps are stored and visible
like any other turn.

- `fork_turns` controls how much of the parent's history the child gets:
  `"none"` (default), `"all"`, or a number of recent turns.
- Limits per parent session: 8 children running at once, 50 children in total,
  and about 10 turns in a row started by children finishing rather than by a
  person (the guard trips on the tenth).
- When a background child finishes, its result is delivered to the parent,
  waking it if it is idle.
- A subagent's `reasoningEffort` applies to OpenAI models (and to OpenAI models
  on Bedrock, which default to `medium`). On other providers it is a no-op and
  is logged once.

### Context management

Long sessions are kept inside the model's context window automatically:

- **Tool output tiers.** Output from the last 3 turns is kept up to 20 000
  characters per result. Older output is cut to 2 000.
- **Compaction.** Before a turn, when the estimated prompt passes 75 % of the
  context window (or `compactAtTokens`, if set lower), older turns are
  replaced by a model-written summary. The last 3 turns stay verbatim. If
  summarizing fails, the oldest turns are dropped instead and the
  `context.compacted` event carries a warning.
- **Mid-turn compaction.** A turn that grows too large while it runs is
  summarized in place, keeping its 3 most recent steps.
- **Context window.** Known for some model ids. Otherwise 128 000 tokens is
  assumed, or whatever `context.contextWindow` says.

All of these are configurable per agent through `defineAgent({ context: {...} })`
(`freshToolOutputChars`, `staleToolOutputChars`, `freshTurns`,
`compactAtFraction`, `compactAtTokens`, `verbatimTurnsAfterCompaction`,
`contextWindow`, `summarizationPrompt`, `deferredTools`).

### Prompt caching

The runtime places cache markers so that multi-step turns do not pay full
price for the same prefix on every request:

- **Anthropic** (direct, Vertex AI, Microsoft Foundry): an ephemeral
  `cacheControl` on the system prompt or the last core tool, plus up to two
  markers on recent messages.
- **Bedrock**: a `cachePoint`, only for Anthropic models. Other Bedrock models
  reject requests that carry one.
- **OpenAI**: caching is automatic. The runtime sets a stable
  `promptCacheKey` so requests from one session hit the same cache.
- **Other providers**: no markers.

Cache reads and writes are reported in the turn's usage (see
[Events and usage](#events-and-usage)).

## Models and providers

The runtime is provider-agnostic and uses the AI SDK. A model is a
`provider/model-id` string in `agent.ts`, or the result of the
`resolveModel` hook (a string or `{ provider, modelId, apiKey?, baseURL? }`). A
`baseURL` returned by the hook needs an `apiKey` with it: the keys below are only
sent to the endpoints the environment names.
With neither, `TREX_AGENTS_DEFAULT_MODEL` is used.

| Prefix | Credentials (env) | Notes |
|---|---|---|
| `anthropic` | `ANTHROPIC_API_KEY` | |
| `openai` | `OPENAI_API_KEY`, optional `OPENAI_BASE_URL` | Also the fallback for any unknown prefix, so OpenAI-compatible gateways work through `OPENAI_BASE_URL`. |
| `google` | `GOOGLE_GENERATIVE_AI_API_KEY` | Gemini API. |
| `bedrock` | `AWS_BEARER_TOKEN_BEDROCK`, or `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` (+ `AWS_SESSION_TOKEN`); `AWS_REGION` (default `us-east-1`) | The bearer token wins when set. |
| `bedrock-openai` | `AWS_BEARER_TOKEN_BEDROCK`, `AWS_REGION`, optional `BEDROCK_OPENAI_BASE_URL` | OpenAI models on AWS via the `bedrock-mantle.<region>.api.aws/openai/v1` endpoint. |
| `azure` | `AZURE_API_KEY`; `AZURE_RESOURCE_NAME` or `AZURE_BASE_URL`; optional `AZURE_API_VERSION` | Azure OpenAI. The model id is the deployment name. |
| `azure-anthropic` | `ANTHROPIC_FOUNDRY_API_KEY`; `ANTHROPIC_FOUNDRY_RESOURCE` or `ANTHROPIC_FOUNDRY_BASE_URL` | Anthropic models in Microsoft Foundry. The model id is the deployment name. |
| `vertex` | `GOOGLE_VERTEX_API_KEY` (express mode), or `GOOGLE_VERTEX_PROJECT` + `GOOGLE_VERTEX_LOCATION` with a service account | Gemini on Vertex AI. |
| `vertex-anthropic` | `GOOGLE_VERTEX_PROJECT`, `GOOGLE_VERTEX_LOCATION`, service account | Anthropic models on Vertex AI. |
| `vertex-maas` | `GOOGLE_VERTEX_PROJECT`, `GOOGLE_VERTEX_LOCATION`, service account | Partner and open models that Vertex AI serves OpenAI-compatibly. |

For Vertex service accounts, set `GOOGLE_VERTEX_CREDENTIALS` to the JSON key or
`GOOGLE_APPLICATION_CREDENTIALS` to a path. With neither, Google's default
credential discovery applies.

A throwing `resolveModel` hook fails the turn. It never falls back to the
environment credentials, which could bill the wrong account.

## Images

A tool can return images to the model (`{ type: "tool-media", text, media }`).
devx's `Read` on an image file and `BrowserScreenshot` do this. When the
model accepts images, the image is sent for the rest of that turn. Stored
steps, the event stream and later turns get only the text and a short note,
so base64 never lands in the database.

- Image-capable by default: Anthropic (direct, Vertex, Foundry), Gemini,
  Bedrock Anthropic and Nova (`pro`, `lite`, `premier`, `nova-2` `lite`/`pro`/`omni`),
  and OpenAI/Azure Responses models whose id starts with `gpt-4o`, `gpt-4.1`,
  `gpt-4.5`, `gpt-4-turbo`, `gpt-5`, `chatgpt-4o`, `o1`, `o3` or `o4`
  (except `o1-mini`, `o1-preview`, `o3-mini` and audio/realtime variants).
  Everything else is treated as text-only.
- Providers whose id ends in `.chat` (chat-completions style) never get
  images, even when forced on.
- Only the newest `AGENTS_IMAGE_MAX_PER_REQUEST` images (default 4) are carried
  in one request. An image larger than 2000 px on a side is not sent; the
  tool result says so.

| Variable | Values |
|---|---|
| `AGENTS_IMAGE_INPUT` | `auto` (default); `on`/`1`/`true`/`yes`; `off`/`0`/`false`/`no` |
| `AGENTS_IMAGE_INPUT_MODELS` | Case-insensitive regex over the model id that opts more models in, for example an Azure deployment name or a Bedrock inference-profile ARN. |
| `AGENTS_IMAGE_MAX_PER_REQUEST` | Integer, default `4`, `0` = no images. |

All three are forwarded from the host and can also be set in an agent's `env`.

## Approvals

A tool declares `needsApproval: true` (or `"human"`). Every call to such a tool
goes through the approval gate before it runs. The gate's outcome is
**allow**, **gate** (wait for a decision) or **deny**.

```mermaid
flowchart TD
    A[needsApproval tool call] --> H{needsApproval = human?}
    H -- yes --> HA{someone can approve?}
    HA -- yes --> G[gate]
    HA -- no --> D[deny]
    H -- no --> N{sticky never?}
    N -- yes --> D
    N -- no --> E{escalate tier}
    E -- hard --> EA{approver reachable or channel session?}
    EA -- yes --> G
    EA -- no --> D
    E -- soft --> U1{unattended?}
    U1 -- yes --> AL[allow]
    U1 -- no --> G
    E -- none --> S{sticky always?}
    S -- yes --> AL
    S -- no --> U2{unattended?}
    U2 -- yes --> AL
    U2 -- no --> G
    G --> M{auto mode?}
    M -- yes --> R[auto-review]
    M -- no --> P[ask a person]
    R -- allow / deny --> X[done]
    R -- undecided --> P
```

**Gating.** A gated call creates a row in `agents.approvals` and emits
`input.requested`. The turn waits for a decision:

- An unanswered gate is announced again every 5 minutes.
- It times out after 30 minutes, which counts as a denial.
- Channels render the request as buttons (Discord, Slack, Telegram, Teams).
- API clients answer through `POST /eve/v1/session/:id/approval` with
  `{ requestId, decision }`. Only the session owner may resolve it.

**Decisions.**

| Decision | Effect |
|---|---|
| `approve` / `deny` | Applies to this call only. |
| `always` | Allows this call and stores a grant in `agents.tool_consents` for this user, agent, tool and scope, so later matching calls run unasked. Requires an authenticated user. |
| `never` | Denies this call and every later matching call. Requires an authenticated user. |

**Scopes.** A sticky grant is scoped, not tool-wide:

- `Bash` and the tools that run like it (`BashStart`, `BashInput`) are keyed
  on the executables in the command. `git` also includes the subcommand, for
  example `git:push`. Commands inside `$(...)`, backticks, subshells, `env` and
  background jobs count too, so a grant for `ls` does not cover
  `ls $(git push)`.
- File tools are keyed on the path.
- `always` is refused for any tool on the escalate list and for `BashInput`.

**Escalate list.** `AGENTS_ESCALATE_TOOLS` names tools (optionally with a
`:scope|scope` list) that need more scrutiny. Entries prefixed with `!` are
the **hard** tier; others are **soft**.

- **Hard:** a person (or the auto-reviewer, given explicit authorization)
  must approve every call. If no approver can be reached, the call is denied.
- **Soft:** gates an attended session but runs in an unattended one.
- Neither tier accepts a sticky `always`.

The default list is:

```text
!GitPush,!ExecuteSQL,!CronCreate,!CronDelete,!RestartApp,!Bash:sudo|dd|ssh|scp|psql|crontab|git:push|git:subtree,DeleteFile,Bash:rm|curl|wget|chmod|chown
```

Parsing rules for the variable:

- Unset uses this default.
- An explicitly empty value disables the list.
- A value with no usable entries is treated as a typo: the default is kept
  and a warning is logged.
- An agent can replace the list for itself with `defineAgent({ escalate })`
  (same grammar).

**Unattended sessions.** A session created with `"unattended": true`, and
every channel-bound session, has no one watching the UI. Ungated calls run
there, except hard-tier and `"human"` tools. A caller that relays gates to
people, as claw does for its coder session, creates the session with
`"approverReachable": true` so hard-tier calls gate instead of being denied.

### Auto mode

A session created with `"approvalMode": "auto"` (or switched later by its owner
with `{ "approvalMode": "auto" | "ask" }` on a follow-up POST) sends every gate
to a reviewer model before a person is asked:

- The reviewer sees the user messages, the agent's tool calls and output, and
  the action. It never sees the agent's reasoning.
- It scores the action's risk (`low`, `medium`, `high`, `critical`) and the
  user's authorization (`unknown`, `low`, `medium`, `high`), then answers
  allow or deny.
- Critical actions are always denied.
- High-risk actions are denied unless authorized at least `medium`.
- Medium-risk actions without that authorization go to a person.
- Hard-tier actions without `high` authorization go to a person.
- A push to a default branch (`main`, `master`, `develop`, `trunk`,
  `production`, `prod`, `release`) goes to a person.
- A denial returns the reason to the agent, which is told not to work around
  it.
- If the review fails or takes longer than 90 s (3 attempts), the gate goes
  to a person.
- After 3 consecutive or 10 total denials in a turn, every further gate goes
  to a person.
- A `Bash` command made only of recognized read-only commands (for example
  `git status`, `git log`, `cat`, `grep`, `sed -n`, `find` without actions) and
  on no escalate tier is allowed by rule, without asking the model. `git` runs
  there without programs the repository configures (fsmonitor, hooks, diff
  drivers, content filters). `git -C`, and `git` after a `cd`, go to the model.
- `needsApproval: "human"` tools never go to the reviewer.

The reviewer model is `TREX_AUTO_REVIEW_MODEL` (`provider/model-id`) when set,
otherwise the agent's own model. Pick a capable model: small models misjudge
authorization. `TREX_AUTO_REVIEW_MODEL` is not on the host passthrough list,
so set it in the agent's `env` block.

Decisions are stored in `agents.approvals` with `decided_by = 'auto-review'`
and listed by `GET /eve/v1/session/:id/auto-reviews?since=<iso>`. A relay can
attach the people's own messages to a turn as
`metadata.senderMessages: [{ author, content }]`. The reviewer then takes
authorization from those and treats the relayed message as untrusted.

## Channels

A channel connects a chat platform to the agent: an inbound message starts or
continues a session, and the agent's replies and approval requests are
delivered back. Channels are `channels/*.ts` files in the agent directory
(see [Agent Plugins](../plugins/agent-plugins#channels)). Built-in adapters:
`eve` (web), `discord`, `slack`, `telegram`, `twilio`, `github`, `linear`,
`teams`.

Channel routes (`…/eve/v1/<channel>`) skip the Trex JWT and are authenticated
by the platform's signature instead. Credentials are read from the worker
environment. They are **not** on the passthrough list, so put them in the
agent's `env` block. The Discord and Slack adapters also honor allow-lists
(`DISCORD_ALLOWED_USERS` / `DISCORD_ALLOWED_CHANNELS`, `SLACK_ALLOWED_USERS` /
`SLACK_ALLOWED_CHANNELS`, comma-separated ids; unset means everyone).
Allow-listing a channel covers the threads inside it.

### Discord

The Discord adapter is the reference adapter.

**Transport.**

- **Webhook mode** (default): Discord POSTs signed interactions to
  `…/eve/v1/discord`. Needs `DISCORD_PUBLIC_KEY` and a public URL.
- **Gateway mode** (`DISCORD_GATEWAY=1`, also `true`, `gateway`, `yes`, `on`,
  in the agent's own `env`, with no host-wide fallback): the server opens an
  outbound WebSocket instead. No public URL is needed. It requires
  `DISCORD_BOT_TOKEN`.
- **Messages mode** (`DISCORD_MESSAGES=1`, gateway only) adds plain messages:
  - An @mention in a channel opens a task thread.
  - Every human message in a thread the bot owns drives that thread's
    session.
  - In other threads, only a mention triggers.
  - It needs the privileged Message Content intent.

**Threads.** With the adapter's `threads` option, each task gets its own
public thread and the session is keyed to the thread, so parallel threads are
parallel sessions. If the thread cannot be created, no session is started.
Direct messages are refused unless `directMessages` is enabled.

**Replies.**

- Long replies are split at Discord's 2000-character limit.
- Markdown tables are converted to code blocks.
- Literal `<@id>` mentions ping only the users named.
- A typing indicator is kept alive for about 10 minutes while a turn runs.

**Attachments.** Files posted with a message reach the agent as an
`<attachments>` block of JSON metadata (`name`, `url`, `contentType`,
`author`). The runtime does not download or describe them; an agent decides
what to do with the URLs. claw, for example, hands them to the coder, which
downloads them into its workspace. A post that is only an attachment still
counts as a message. Thread history included in a turn lists attachments as
`[attachment: {...}]` entries.

**Approvals** are rendered as Approve/Deny buttons. Clicks are subject to the
same allow-list.

## Events and usage

`GET /eve/v1/session/:id/stream` is a server-sent event stream. It uses eve
stream version 27 by default; `streamVersion=26` selects the older
vocabulary. Reconnect with `?startIndex=<n>`, and use `?follow=false` (v27)
or `?replayOnly=1` (v26) to replay without the live tail.

| Event | Meaning |
|---|---|
| `turn.started`, `turn.completed`, `turn.failed` | Turn lifecycle. `turn.failed` has `cancelled: true` for a cancelled turn. |
| `message.appended`, `message.completed` | Streamed assistant text. |
| `actions.requested`, `action.result` | Tool calls and results. |
| `input.requested` | An approval gate (`reminder: true` on the 5-minute repeat). |
| `message.queued`, `message.steered` | A message arrived during a turn and was queued, then delivered at a step boundary. |
| `tool.event` | A tool's custom `ctx.emit(name, data)`, also stored as a `custom` step. |
| `context.compacted` | History was summarized (`via: "summary"`) or dropped (`via: "drop"`, with a warning). |
| `model.retrying` | A model call is being retried after a 429/5xx. |
| `turn.reaped` | A stale turn was reaped by the sweep. |
| `session.waiting`, `session.failed` | Session state. |

`turn.completed` carries the turn's usage: `inputTokens`, `outputTokens`,
`cacheReadInputTokens`, `cacheWriteInputTokens`, `reasoningTokens` (where the
provider reports them) and `lastStepInputTokens`. Per-step usage is stored in
`agents.steps.usage`. The web admin's **Agent Runs** pages (GraphQL
`agentSessions` / `agentSession`) show sessions and a turn/step timeline. A
`POST /chat` turn returns usage in the finish part's message metadata.

## HTTP API

All routes are relative to the agent's mount path:

| Method | Path | Description |
|---|---|---|
| `POST` | `/eve/v1/session` | Create a session. Optional `message`, `metadata`, `unattended`, `approverReachable`, `approvalMode` (`ask` or `auto`). |
| `POST` | `/eve/v1/session/:id` | Send a message, answer gates (`inputResponses`), or switch `approvalMode`. |
| `POST` | `/eve/v1/session/:id/cancel` | Cancel the running turn. |
| `POST` | `/eve/v1/session/:id/approval` | `{ requestId, decision }`, decision one of `approve`, `deny`, `always`, `never`. |
| `GET` | `/eve/v1/session/:id/pending-approval` | The session's open gate, if any. |
| `GET` | `/eve/v1/session/:id/auto-reviews` | Auto-mode decisions (`?since=<iso>`). |
| `GET` | `/eve/v1/session/:id/stream` | Event stream (see above). |
| `GET` | `/eve/v1/session/:id/turn/:turnId/diff` | `git diff` of the files a turn touched, when the agent defines `resolveWorkspace`. |
| `GET` | `/eve/v1/info` | Tools, skills, subagents, instructions. |
| `GET` | `/eve/v1/health`, `/healthz` | Liveness. |
| `POST` | `/chat` | Stateless AI SDK UIMessage stream, not persisted. |

Session routes require the Trex session (the proxy injects `x-user-id`).
For a session created by a known user, only that user can:

- cancel its turns;
- resolve or read its approvals and auto-reviews;
- switch its approval mode;
- message it while it is in auto mode.
