---
sidebar_position: 4
title: devx Coder
---

# devx Coder

`@trex/devx` is Trex's app-building workbench (UI at `/devx`, API at
`/devx-api`). Its coding agent, **`devx-agent`** (it calls itself "Code"), runs
on the [agents runtime](./overview) and is mounted at
`/plugins/trex/devx-agent`. Two callers drive it:

- **The devx UI.** A person chats with the coder about one of their apps.
  Approval requests appear as an allow / deny / always banner.
- **[claw](./claw).** Claw relays a Discord team's task to the coder,
  answering approvals on the team's behalf or putting them to the team as
  buttons.

The coder's tools run through `@trex/devx-ext`, a Rust DuckDB extension that
provides git, npm/tsc, command execution and background-process management
(`trex_devx_*` table functions).

## Access

The devx UI's API, `devx-agent`, claw and d2esupport accept only users with the
**`devx`** application role; trex admins always have access. Anyone else sees a
page saying which role to ask for. Editing the support settings (Slack allowlist,
GitHub-to-Discord map) needs an admin.

**Upgrading:** Trex creates the role at boot and grants it to the accounts in
`CLAW_CODE_USER_ID` and `D2ESUPPORT_USER_ID`. Give it to every other non-admin
devx user yourself: in the admin UI under **Users → (user) → Roles**, with
`POST /trex/admin/roles/assign` (`{"userId": "...", "role": "devx"}`), or for everyone who has
used devx before:

```sql
INSERT INTO trexdb.user_role ("userId", "roleId")
SELECT DISTINCT c.user_id::text, r.id
  FROM devx.chats c
  JOIN trexdb."user" u ON u.id = c.user_id::text
  JOIN trexdb.role r ON r.name = 'devx'
ON CONFLICT DO NOTHING;
```

**App functions.** Trex serves an app's own functions once an admin has
registered the app: by starting its dev server as an admin, or with
`POST /trex/api/plugins/register`. Registered apps are served again after a
restart; apps owned by admins stay registered across the upgrade. App functions
see only a short list of host variables, extended with `DEVX_APP_ENV_ALLOWLIST`
(see [Function Plugins](../plugins/function-plugins#environment-variables)).

## Workspaces and worktrees

Each user has a workspace directory, `<base>/<userId>`, and each app lives in
`<base>/<userId>/<appId>`. `<base>` is `DEVX_WORKSPACE_DIR` (default
`/tmp/devx-workspaces`). File tools are confined to the workspace the turn
runs in.

- **Channel sessions (claw).** A session with `metadata.profile = "channel"`
  and an app gets its own git worktree:
  - Path: `<app>/.worktrees/<root session id>`, on branch
    `claw/<root session id>`.
  - It is created on the first turn from a freshly fetched default branch and
    reused for the rest of the task. Subagents reuse their parent's worktree.
  - If setup fails, the turn falls back to the shared app workspace and the
    prompt tells the coder it is not isolated.
- **UI sessions** run in the app workspace (or the user workspace when no app
  is selected).
- **`EnterWorktree` / `ExitWorktree`.** The coder can also create a worktree
  itself, at `<workspace>/.worktrees/<name>` on a new branch, and remove it.
- **Cleanup.** Nothing removes worktrees automatically. The devx UI's git
  panel can merge a worktree back (`--no-ff`, then remove it and its branch)
  or discard it.

Every workspace has a scratch directory, `.devx-tmp/`, excluded from git
through `info/exclude`. Shell commands get `TMPDIR`, `TMP`, `TEMP` and
`PIP_CACHE_DIR` pointing into it. The auto-reviewer treats writes there as
routine.

## Tools

Tools marked **ask** have `needsApproval` and go through the
[approval gate](./overview#approvals). Whether a person is actually asked
depends on the escalate list, the session's mode and sticky grants.

### Shell

| Tool | Approval | Notes |
|---|---|---|
| `Bash` | ask | Runs a command with `sh`. `timeout` in seconds, default 120, max 600. stdout and stderr are combined and cut from the middle to 30 000 characters (the runtime's 20 000-character result cap applies on top). Reports exit code and wall time. |
| `BashStart` | ask | Starts a long-running program in the background (a dev server, a watcher, a test run, an interactive CLI) and returns its id plus the first output. `wait_seconds` default 10, max 60. |
| `BashOutput` | none | Reads new output of a process, or lists processes when `id` is omitted. `wait_seconds` default 10, max 300. |
| `BashInput` | ask | Writes a line to a process's stdin (`newline` default true). `wait_seconds` default 2, max 60. |
| `BashKill` | none | Stops one process, or `all`. |

Background process limits:

- 8 per session and 64 per server. A finished process counts against the
  limit until its output has been read.
- 1 hour idle timeout and 8 hours maximum lifetime.
- 1 MiB of buffered output per process, oldest output evicted first. One read
  returns at most 20 000 characters.

Processes belong to the session that started it. They survive across turns
and stop on `BashKill`, on exit once their output is read, when the turn is
aborted, on timeout, or when Trex exits. Each runs in its own process group,
without a TTY.

**What `BashStart` refuses, and why.** `BashStart` will not start an
interactive shell or REPL with no script or command (`bash`, `sh`, `python`,
`node`, `psql`, `ssh`, …). It also refuses programs that turn input lines into
commands (a `read` + `eval` loop, `xargs`, `awk` with `system()`).
`BashInput` refuses text that ends in a line-continuation backslash.

The reason is the approval gate. Every `Bash` command is checked as a whole
against the escalate list, the default-branch push rule and the
auto-reviewer. Text typed into a shell through `BashInput` would be a command
too, but one that can be split across several calls so that no single
fragment trips a check. A persistent shell also keeps aliases, functions,
working directory and environment between calls, so no per-call check of its
input could be complete. The coder is told to use `Bash` for shell commands
or to give the program its script (`python3 script.py`, `psql -c "..."`,
`sh -c "..."`).

For the same reason, `BashInput` is keyed on the text typed, and a sticky
`always` grant is never accepted for it.

### Files and search

| Tool | Approval | Notes |
|---|---|---|
| `Read` | none | Reads a text file in pages: `offset` (1-based) and `limit` (default 2000 lines). Lines longer than 2000 characters are cut, and a page stops at about 16 000 characters with a note giving the next offset. **Images:** PNG, JPEG, GIF and WebP are returned to the model as images (up to 3.75 MiB and 2000 px per side, otherwise the result explains how to shrink it). See [Images](./overview#images). |
| `Write`, `Edit`, `ApplyPatch`, `SearchReplace` | ask | Create or change files. `Edit` returns a short diff. `ApplyPatch` applies a multi-file patch atomically. |
| `CopyFile`, `RenameFile`, `DeleteFile` | ask | |
| `Glob`, `Grep`, `CodeSearch` | none | Directory listing, regex search (default 50 results), literal search. `node_modules`, `.git`, build output, virtualenvs, caches and lockfiles are skipped. |

Paths must stay inside the workspace:

- Traversal and home-relative paths are rejected.
- Absolute paths are accepted only inside the workspace.
- Symlinks that resolve outside the workspace are refused.
- Writes inside `.git` are refused.

### Git and GitHub

| Tool | Approval |
|---|---|
| `GitStatus`, `GitLog` (default 20 entries), `GitDiff`, `GitBranchList` | none |
| `GitInit`, `GitCommit` (stages everything), `GitBranchCreate`, `GitBranchSwitch`, `GitRevert` | ask |
| `GitPush`, `GitPull` | ask |
| `EnterWorktree`, `ExitWorktree` | ask |

`GitPush` and `GitPull` use the user's GitHub token, connected in devx
Settings and stored encrypted. The token is only injected for `https`
`github.com` remotes. There is no pull-request tool; branch naming and PR
hygiene are prompt rules. Remote URLs must be `https://`.

### Browser

`BrowserNavigate`, `BrowserClick`, `BrowserFill`, `BrowserGetText`,
`BrowserEvaluate` and `BrowserScreenshot` drive a headless Playwright browser.
They need no approval.

`BrowserScreenshot` (`full_page` default false):

- Saves a PNG under `.devx-tmp/screenshots/`.
- Returns it to the model as an image, with the same limits as `Read`.
- Also returns the page text and computed styles.

### Other tools

| Tool | Approval |
|---|---|
| `WebFetch`, `WebSearch` (max 10 results), `WebCrawl` (max 5 pages) | none |
| `ExecuteSQL` (runs in the app's `devx_app_*` schema) | ask |
| `TableData`, `DatabaseSchema` | none |
| `TypeCheck` (`tsc --noEmit`), `RefreshPreview`, `ReadLogs`, `SetChatSummary` | none |
| `AddDependency`, `RestartApp` | ask |
| `GenerateImage` (needs `OPENAI_API_KEY`), `FigmaPullMockups` | ask |
| `FigmaListFrames` | none |
| `TodoWrite`, `TaskCreate`/`Get`/`List`/`Update`/`Stop`, `WritePlan`, `EnterPlanMode`, `ExitPlanMode`, `AskUserQuestion` | none |
| `CronCreate`, `CronDelete` | ask |
| `CronList` | none |
| `KBListRepos`, `KBRead`, `KBSearch`, `KBListFiles`, `KBOverview`, `KBFindSymbols` | none |
| `KBInit`, `KBUpdate` | ask |
| `ToolSearch` | none |

**Deferred tools.** Sixteen rarely used tools are hidden until the coder finds
them with `ToolSearch`; they become available from the next message:

- the six `Browser*` tools;
- `CronCreate`, `CronDelete`;
- `FigmaListFrames`, `FigmaPullMockups`;
- `ExecuteSQL`, `TableData`, `DatabaseSchema`;
- `GenerateImage`, `WebCrawl`, `AddDependency`.

Keeping them out of the tool list keeps the cached prompt prefix small.

**MCP tools.** The user's enabled MCP servers (devx Settings) add tools named
`mcp_<server>_<tool>`. They always need approval.

**Built-in tools.** The runtime adds `skill`, `agent` and the `agent_*`
subagent tools (see [Built-in tools](./overview#built-in-tools)).

### Subagents and skills

| Subagent | Steps | Reasoning effort | Tools |
|---|---|---|---|
| `code-explorer` | 15 | low | `Read`, `Glob`, `Grep`, `CodeSearch`, `GitDiff`, `GitLog` |
| `code-reviewer` | 15 | high | same |

Neither sets a model; both use the coder's.

The skills ship in `plugins/devx/skills`. Among them:

- process skills: `brainstorming`, `writing-plans`, `executing-plans`,
  `test-driven-development`, `systematic-debugging`,
  `verification-before-completion`, `requesting-code-review`,
  `receiving-code-review`, `finishing-a-development-branch`,
  `using-git-worktrees`, `subagent-driven-development`;
- project-specific testing and documentation skills, for example
  `testing-d2e-functions`, `testing-d2e-ui`, `documenting-d2e-features`,
  `investigate-d2e-issue`.

`using-skills` is always included as a preamble.

## Modes and profiles

The turn's `metadata.mode` narrows the tool set:

| Mode | Tools |
|---|---|
| unset | everything |
| `ask` | no tool that modifies state, and no subagent tools |
| `plan` | read-only tools plus `AskUserQuestion`, `WritePlan`, `ExitPlanMode`, the `KB*` tools, `TaskGet`, `TaskList`, `CronList` and `ToolSearch` |
| `build` | no tools |

The **profile** is chosen by who is calling:

| Profile | Selected by | Differences |
|---|---|---|
| `ui` | default | Blocking questions (`AskUserQuestion`) allowed. |
| `channel` | `metadata.profile = "channel"` (claw) | A channel-specific system prompt. No `RestartApp`, `RefreshPreview`, `GenerateImage` or `AskUserQuestion`. Step budget at least 200. |

The step budget is `max_steps` from the user's devx settings (default 100,
capped at 500), raised to the profile's floor. Context compaction triggers at
200 000 tokens at the latest.

The system prompt is built per turn. `instructions.md` in the agent directory
is a readable mirror and is not sent.

## Project instruction files

On every turn the coder reads, from each directory on the path from the
workspace root down to its working directory (root first):

1. `AGENTS.md`
2. `TREX.md`
3. `AI_RULES.md`

How they combine:

- They are appended after the user's own rules from devx Settings
  (`ai_rules`). Deeper files take precedence over shallower ones and over the
  user's rules.
- The total is capped at 32 KiB. Anything beyond is cut with a marker.
- Files symlinked from outside the workspace are ignored.
- Built-in default rules apply only when there are neither user rules nor
  project files.

**Nested listing.** Instruction files elsewhere in the tree, for example in a
package the coder has not entered yet, are not inlined. They are listed by
path under "Nested instruction files", and the coder is told to read one
before editing files in that directory:

- The listing shows at most 20 paths, plus a count of the rest.
- It comes from git's file list in a repository. Otherwise it comes from a
  directory walk (at most 5000 directories, depth 8) that skips dot
  directories and `node_modules`.
- It is cached for 30 seconds.

## Code review

devx runs reviews as separate, unattended agent runs over an app:
`POST /devx-api/apps/:id/<kind>/review`, with `kind` one of `code`,
`security`, `qa`, `design`, `docs`. Claw's
[`runReview`](./claw#reviews) calls these. Results are stored in devx and shown
in the devx UI.

A code review has read-only tools: `Read`, `Glob`, `Grep`, `CodeSearch`,
`GitDiff`, `GitLog`, `GitStatus`. Its rubric:

- **What counts as a finding.** Only discrete, actionable issues *introduced
  by the change* that the author would fix if told. No pre-existing issues,
  no speculation without the affected code quoted, no trivial style.
  - Every finding must quote the `file:line` it rests on.
  - The location must overlap the changed lines.
- **Priority** per finding:

  | Priority | Level | Meaning |
  |---|---|---|
  | P0 | critical | Drop everything: blocks release, operations or major usage, independent of assumptions about the inputs. |
  | P1 | high | Urgent, fix in the next cycle. |
  | P2 | medium | Normal, fix eventually. |
  | P3 | low | Nice to have. |

- **Confidence** per finding, 0.0 to 1.0: how sure the reviewer is that the
  bug is real and introduced by this change.
- **Verdict.** One overall `correct` or `incorrect` with a confidence and one
  to three sentences. `correct` means existing code and tests will not break
  and the change has no blocking issues; nits do not count.
- **Completeness.** The reviewer must end with a completion marker. A run
  that stops early with no findings is reported as incomplete, not clean.
  Findings are flagged by whether they fall inside the diff.

The `code-reviewer` subagent, which the coder can call during a task, uses a
simpler `CRITICAL`/`HIGH`/`MEDIUM`/`LOW` list and reports only issues it is
confident about.

## Engines

A user picks a model provider in devx Settings: `anthropic`, `openai`,
`google`, `openai-compatible`, `bedrock` or `claude-code`. The active provider
config decides how each turn runs:

- **Model loop** (every provider except `claude-code`). The runtime's own
  loop with the full devx tool set. The provider and key come from the user's
  settings (stored encrypted with `DEVX_ENCRYPTION_KEY`). Bedrock supports a
  bearer token only. A user with no provider configured gets an error: the
  coder never falls back to the operator's API keys.
  A config with a custom base URL needs an API key of its own; without one the
  turn fails with a message saying so. The exception is an `openai-compatible`
  server on a local or private address (`localhost`, a container name such as
  `ollama`, `192.168.x.x`), which may run without a key.
- **`claude-code` engine.** The turn is handed to a sidecar
  (`plugins/devx/fn-claude-code`) that runs its own agent loop with the user's
  subscription token. Only `Read`, `Write`, `Edit`, `Bash`, `Glob`, `Grep`,
  `WebFetch`, `WebSearch`, `TodoWrite` and `Skill` exist on that path. Its
  tool calls still go through the same approval gate and escalate list.
  - In auto mode, this engine has a reviewer only if
    `TREX_AUTO_REVIEW_MODEL` is set and buildable from the worker's
    environment. Otherwise its gates go to a person.

## Approvals and security

- **Escalate list.** devx declares no per-agent `escalate`, so the deployment
  list applies. The default is shown in [Approvals](./overview#approvals):
  - The hard tier covers `GitPush`, `ExecuteSQL`, `CronCreate`, `CronDelete`,
    `RestartApp`, and `Bash` running `sudo`, `dd`, `ssh`, `scp`, `psql`,
    `crontab`, `git push` or `git subtree`. These always reach a person, or
    the auto-reviewer with explicit authorization.
  - The soft tier is `DeleteFile` and `Bash` running `rm`, `curl`, `wget`,
    `chmod` or `chown`.
  - The `Bash` entries also cover `BashStart` and `BashInput`.
- **Unattended runs.** Channel turns run unattended: soft-tier and other
  ungated calls proceed, but hard-tier calls still need an approver. Claw
  creates its coder session with `approverReachable: true`, so those gate to
  the Discord thread instead of being denied. Review runs are unattended with
  no approver, so hard-tier calls are denied there. In the devx UI a person
  answers each gate.
- **Session scope.** The allowed tool list and the workspace are fixed when
  the session is created, stored in `agents.sessions`, and never taken from
  request metadata.
- **Child process environment.** Commands run with a cleared environment
  rebuilt from an allowlist (`PATH`, `HOME`, locale, proxy and toolchain
  variables, `NODE_*`, `npm_config_*`, …):
  - Any name containing `AUTH`, `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD` or
    `CREDENTIAL` is dropped. `SSH_AUTH_SOCK` is not passed.
  - `DEVX_CHILD_ENV_EXTRA` (comma-separated names) allows more.
- **Secrets at rest.** Provider keys, the GitHub token and the Figma token
  are encrypted with `DEVX_ENCRYPTION_KEY`.
- **No sandbox.** The coder runs on the Trex server in the user's workspace.
  The workspace and approval rules are the boundary. `ExecuteSQL` sets
  `search_path` to the app's schema; it does not use a separate database role.

## Settings

**Per user, in devx Settings** (`devx.settings`, `devx.provider_configs`):

- provider, model, API key, base URL;
- `ai_rules`;
- `max_steps` (default 100);
- git author name and email.

**Other settings:**

- MCP servers (`devx.mcp_servers`).
- Hooks (`devx.hooks`): commands run on `PreToolUse`, `PostToolUse` and `Stop`,
  with a timeout (default 10 s) and fail-open or fail-closed behavior. Hook
  commands may only start with `node`, `deno`, `python`, `python3`, `bash`,
  `sh`, `bun`, `npx` or `uvx`.
- The model for each agent (devx, claw, d2esupport) can be chosen in devx
  Settings (`devx.agent_model_selection`).

Environment variables:

| Variable | Default | Description |
|---|---|---|
| `DEVX_ENCRYPTION_KEY` | none | Required. 64 hex characters or base64. Encrypts stored keys and tokens; passed through to the agent worker. |
| `DEVX_WORKSPACE_DIR` | `/tmp/devx-workspaces` | Root of user workspaces. |
| `DEVX_CHILD_ENV_EXTRA` | none | Extra env var names allowed into commands the coder runs. |
| `DEVX_ATTACHMENT_HOST_ALLOWLIST` | none | Hosts the coder may download chat attachments from. |
| `GITHUB_CLIENT_ID` | built-in | GitHub OAuth app used to connect accounts. |
| `CLAUDE_CODE_TOKEN_PATH` | `/home/node/.claude/oauth-token.json` | Where the `claude-code` engine's token is stored. |
| `OPENAI_API_KEY` | none | Used by `GenerateImage` only. |
| `TREX_AUTO_REVIEW_MODEL`, `AGENTS_ESCALATE_TOOLS` | see [Configuration](./configuration) | Read in the agent worker. `devx-agent` declares no `env` block, so these take their defaults unless one is added to its `trex.agents` entry. |

:::note
The `devx-agent` worker only sees the [passthrough
variables](./configuration#host-passthrough-variables) and its manifest `env`,
while devx's API functions inherit the host environment. `DEVX_WORKSPACE_DIR`
is not on the passthrough list, so keep the default (or add it to the agent's
`env`) to make sure the API and the coder use the same workspace root.
:::
