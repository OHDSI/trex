---
sidebar_position: 3
title: claw Facilitator
---

# claw Facilitator

`@trex/claw` is a Discord agent that takes a team's coding request from a
conversation to a reviewed pull request. It owns the task end to end:

1. clarify what is wanted;
2. agree a plan;
3. have it implemented;
4. run the checks;
5. ship.

It does none of the coding itself. All of that is done by the
[devx coder](./devx), which claw drives through its own coder session. Humans
decide product direction; claw asks when something is unclear instead of
guessing.

claw runs on the [agents runtime](./overview), mounted at
`/plugins/trex/claw`.

## In a task thread

```mermaid
sequenceDiagram
    participant T as Team (Discord thread)
    participant C as claw
    participant X as devx coder
    T->>C: /trex or @trex mention with the task
    C->>T: clarifying questions (buttons / form)
    T->>C: answers
    C->>X: askCodeAgent (plan)
    X-->>C: plan
    C->>T: plan + Approve / Deny
    T->>C: Approve
    C->>X: askCodeAgent (implement)
    X-->>C: needs approval for GitPush
    C->>T: Coder needs approval + buttons
    T->>C: Approve
    C->>X: resolveCoderApproval
    C->>C: runReview (code, security, ...)
    C->>T: review reports, PR link
```

**Starting a task.**

- `/trex <message>` in a server channel creates a public thread for the task.
  The command's reply becomes a pointer to that thread.
- With messages mode on, an `@trex <message>` mention does the same, and the
  thread gets the previous 20 channel messages as context.
- Each thread is its own session with its own coder session, so tasks in
  different threads run in parallel.
- `/trex` inside an existing thread continues that thread's task.
- If the thread cannot be created (missing permission), no task is started
  and the error is reported.
- Direct messages are refused.

**Who claw listens to.** With messages mode on:

- In a thread claw owns, every human message is a turn, including a post
  that is only an attachment. No mention is needed.
- In a thread claw does not own, only a mention triggers it, and it then sees
  the previous 50 messages of that thread.
- Bots and system messages are ignored.
- A mention of the bot's managed role counts as a mention.
- Without messages mode, only `/trex` and button or form interactions reach
  claw.

**Several people in one thread.**

- **Reading the room.** claw is told that not every message is addressed to
  it. When people are talking to each other, it stays silent or adds a 👍/👀
  reaction.
- **Holding.** "hold", "wait" or "no" parks the task, with one line of
  acknowledgement and no further posts.
- **Answering gates.** A typed "approve", "go ahead" or "no checks" resolves
  a pending question exactly like a button click.
- **Decision ledger.** Decisions, whether answered by buttons or by text, are
  kept in a per-thread ledger and never asked again.
- **Mentions.** claw pings people only with real `<@id>` mentions, looking
  GitHub logins up first with `lookupDiscordIds`.
- **Secrets.** A pasted secret gets one reply saying it will not be used and
  should be rotated. The team messages passed to the coder's reviewer are
  masked.
- **One voice to the coder.** The coder sees claw as a single person writing
  its own summary. It is never told that a team, channel or Discord is behind
  it.

**Never waiting in silence.** Before every hand-off to the coder, claw posts a
one-line status. While the coder works, a "Still on it" line appears every 5
minutes, and the typing indicator stays on for up to about 10 minutes.

## Workflow and skills

The workflow is split into skills that claw loads as it goes:

| Skill | Covers |
|---|---|
| `facilitate-coding-task` | Read the discussion and summarize the ask. Ask at most one batch of up to 3 clarifying questions. Pick the app with `listApps` (a repository must be registered in devx first). Check the coder with `codeHealth`. Hand off; the coder chooses a light or full track. |
| `build-coding-task` | Full track: spec and plan gate, then implementation in bounded chunks of 2 to 3 tasks. Lists which decisions need the team. |
| `ship-coding-task` | Backend tests, a browser check with screenshots, the checks question, running the checks, an "apply the fixes" gate, then commit and pull request behind an explicit approval, an optional demo, and closing the loop. |
| `run-checks` | How each check runs: `runReview` for code, security, QA and design, posted with `postPlan`. A docs update is written by the coder on the feature branch. |
| `present-mockups` | The coder builds HTML prototypes and screenshots them; claw posts them and lets the team choose. |
| `deploy-demo-tunnel` | Deploys a temporary demo of the pull request through a GitHub workflow dispatch. |
| `handle-support-task` | Support reports handed over from `@trex/d2esupport` (see [Support tasks](#support-tasks)). |

**Checks question.** Unless the team already said "no PR", "no checks" or
named specific checks, claw asks once with a multi-select: Code review,
Security review, QA, Design review, Docs update, None.

## Tools

claw has 22 tools and no subagents. Only `awaitApproval` needs approval.
Tools that post to Discord always target the session's own thread, whatever
channel id the model passes.

### Driving the coder

| Tool | Parameters | What it does |
|---|---|---|
| `askCodeAgent` | `message`, `app` (first call only), `attachments` | Sends a message to the thread's coder session (created on first use) and returns its reply. The app is fixed by the first call. Turn timeout 90 minutes. If the coder pauses on an approval, the gates are posted to the thread and the reply says the coder is paused. Auto-review results are appended (`Auto review approved N action(s)…`, `Blocked <tool>: <reason>`). |
| `resolveCoderApproval` | `requestId`, `decision` (`approve`/`deny`) | Passes the team's decision to the paused coder and collects the rest of its turn. An approval is accepted only when a teammate pressed Approve for that request or typed it after the gate was posted. A second click reports that the decision was already recorded. |
| `setCoderAutoMode` | `enabled` | Turns the coder's auto mode on or off for this thread. Only works when the message that started the current turn is a teammate's own `/trex auto on` or `/trex auto off`. |
| `stopCoder` | none | Cancels the coder's running turn and denies its pending gate. Queued messages stay queued. |
| `runReview` | `app`, `kind`, `probe` | Runs a devx review, see [Reviews](#reviews). |
| `codeHealth` | none | Checks that the devx API answers (10 s timeout). |
| `listApps` | `component` | Lists the user's devx apps (newest 50). With `component`, searches each app's file tree for a matching path. |

### Talking to the team

| Tool | What it does |
|---|---|
| `postUpdate` | One status line (max 2000 characters; Markdown tables become code blocks). |
| `postPlan` | A plan or report as an embed, optionally attaching the `.md` file from the coder's worktree. |
| `postChoice` | A select menu with 2 to 25 options, single or multi-select. A pick resumes claw with "The team selected: …". It will not offer the checks menu once the team said no PR or no checks. |
| `postQuestion` | An open question with an Answer button that opens a text form. |
| `awaitApproval` | Approve/Deny buttons for a plan, a commit, a deploy (`needsApproval: "human"`: always a person, never auto-approved or remembered). Approval is recorded in the decision ledger. |
| `postScreenshots` | Up to 10 PNGs from the coder's worktree. |
| `addReaction`, `readReactions`, `fetchChannelHistory` (default 50, max 100) | Reactions and history. |
| `recordDecision` | Adds a decision to the ledger. |
| `lookupDiscordIds` | Maps GitHub logins to Discord ids (devx user map). |

The support-only tools are `getSupportTask`, `updateSupportTask`,
`replyToSupport` and `postDevSummary`.

## How claw drives the coder

- **Session.** claw talks to `devx-agent` over the session API. Each thread
  has one coder session, stored in `claw.orchestrations`.
- **Session flags.** The session is created with `approverReachable: true`.
  Every turn carries:
  - `metadata.profile = "channel"`, which selects the coder's channel
    profile and a task worktree on branch `claw/<session id>`;
  - the app id and any attachments;
  - the current approval mode;
  - `senderMessages`, the team's last few messages.
- **Coder identity.** Requests run as `CLAW_CODE_USER_ID`, so the devx apps,
  provider settings and GitHub connection of that user are what the coder
  uses.
- **Coder model.** If `CLAW_CODER_PROVIDER` is set, claw pins that provider
  (and `CLAW_CODER_MODEL`) in the coder user's devx settings before each turn.
  Any devx provider works, including the `claude-code` engine.
- **Approvals.** When the coder hits a gate, claw posts an amber `Coder needs
  approval: <tool>` embed per request:
  - It shows the full arguments and Approve/Deny buttons. Arguments too long
    for the card are attached as a file, with a preview on the card.
  - A click resumes claw, which calls `resolveCoderApproval`.
  - Typing `approve` or `deny` in the thread works too when only one gate is
    waiting. With several, add the request id.
  - Unanswered gates time out after 30 minutes and count as denied.
  - Missed gates are recovered from `/pending-approval`.
  - Button clicks are subject to the same Discord allow-list.
- **Auto mode.** Auto mode is on by default for every thread and is switched
  with `/trex auto on|off`:
  - The coder's gates first go to the runtime's
    [auto-reviewer](./overview#auto-mode), which takes authorization from the
    team's own messages (`senderMessages`), not from claw's summary.
  - Only actions the reviewer cannot decide reach the thread as buttons.
  - Hard-tier actions without explicit authorization and pushes to a default
    branch always reach the thread.
- **Mirror in devx.** Each coder turn is mirrored into a devx chat titled
  "Discord (claw)" for the app, so the work can be followed in the devx UI.

### Attachments

Files posted in the thread reach claw as metadata (`name`, `url`,
`contentType`, `author`). claw never downloads or describes them. It copies
the entries unchanged into `askCodeAgent`'s `attachments`, and the coder
downloads them into its workspace. An app must be selected first. Discord
URLs expire, so claw relays them promptly.

## Reviews

`runReview` calls devx's review route for one check:

- `kind` is one of `code`, `security`, `qa`, `design`, `docs`.
- `code` and `security` reviews target the task's worktree.
- With `probe: true` it only reports which checks are available:
  - `code` and `security` are always available.
  - `qa` and `design` need the app's dev server running.
  - If the team said no PR or no checks, the probe says to skip.

The result has:

- a status: `complete`, `incomplete`, `no_changes` or `error`;
- `clean: true` only for a complete review with zero findings;
- for code reviews, the verdict, the patch's correctness (`correct` or
  `incorrect`) with a confidence.

Findings follow the devx [code review rubric](./devx#code-review): priorities
P0 to P3, each with a confidence.

- Findings below `CLAW_REVIEW_MIN_CONFIDENCE` (default 0.5) are counted but
  not listed.
- Findings outside the diff are left out unless they are P0 or P1.

The report posted to the thread is at most 1800 characters and 8 findings.
It says plainly when a review did not complete ("this is NOT a clean
result"), found no changes, or could not run. Full results stay in the devx
UI. When a review has findings, claw asks the team before applying fixes.

## Support tasks

Support reports from `@trex/d2esupport` (Slack) arrive as a session whose
first message starts with `SUPPORT_TASK`:

1. claw has the coder investigate.
2. It posts a summary with real mentions and a proposed reply into the
   `CLAW_DEV_CHANNEL_ID` channel, opening a review thread there.
3. Once someone approves in that thread, it sends the reply back to
   d2esupport for the original Slack thread.

## Settings

### Environment

claw's `package.json` passes these through its agent `env` block (defaults
after `:-`):

| Variable | Default | Description |
|---|---|---|
| `CLAW_API_KEY` | none | Required: API key for claw's own model. |
| `CLAW_MODEL_PROVIDER` | `anthropic` | `anthropic`, `openai`, `google` or `bedrock`. Other values fall back to `anthropic`. |
| `CLAW_MODEL_ID` | `claude-sonnet-5` | claw's model id. |
| `CLAW_MODEL_BASE_URL` | empty | Optional base URL for the model API. |
| `CLAW_CODE_USER_ID` | empty | devx user the coder runs as. Required unless the request carries a user. |
| `CLAW_CODER_PROVIDER`, `CLAW_CODER_MODEL` | empty | Pin the coder's provider and model. |
| `CLAW_DEV_CHANNEL_ID` | empty | Discord channel for support summaries (`postDevSummary` fails without it). |
| `DISCORD_BOT_TOKEN` | none | Bot token (REST calls, typing, gateway). |
| `DISCORD_PUBLIC_KEY` | none | Webhook mode only. |
| `DISCORD_APPLICATION_ID` | none | The Discord application. |
| `DISCORD_ALLOWED_USERS`, `DISCORD_ALLOWED_CHANNELS` | empty (everyone) | Comma-separated ids. A channel also covers its threads. Others get "You are not authorized to use this bot here." on interactions; their messages are ignored. |
| `DISCORD_GATEWAY` | empty | `1` for gateway mode. |
| `DISCORD_MESSAGES` | empty | `1` for messages mode (gateway only). |

A model chosen for claw in devx Settings (agent model selection) overrides
the environment.

`CLAW_REVIEW_MIN_CONFIDENCE` is read by `runReview` but is not in claw's
`env` block, so it stays at 0.5 unless you add it there. The same applies to
`DEVX_WORKSPACE_DIR`, which claw uses to find the coder's worktree: keep the
default (see the [devx note](./devx#settings)). The worker environment is
fixed at boot; rotating a token needs a restart.

### Discord setup

1. Create a Discord application and bot. Give the bot these permissions:
   View Channels, Send Messages, Read Message History, Create Public Threads
   and Send Messages in Threads.
2. Register a `/trex` slash command with a free-text `message` option.
3. Choose a transport:
   - **Webhook mode** (default). Set the application's Interactions Endpoint
     URL to `https://<host>/plugins/trex/claw/eve/v1/discord` and set
     `DISCORD_PUBLIC_KEY`. Needs a public URL.
   - **Gateway mode**. Set `DISCORD_GATEWAY=1` and leave the Interactions
     Endpoint URL empty. The server connects out to Discord; no public URL is
     needed.
4. For mentions and free conversation in task threads, also set
   `DISCORD_MESSAGES=1` (gateway mode only) and enable the **Message Content**
   privileged intent in the developer portal. Without it Discord refuses the
   connection (close code 4014).

### Database

claw keeps its state in the `claw` schema of `_config`:

- `claw.orchestrations`, one row per thread: coder session, stream cursor,
  app, decision ledger, devx chat id, auto mode (default on), auto-review
  cursor.
- `claw.support_tasks` for support review threads.

## Discord releases

Claw can start the tag-based release workflows for Trex, Sibyl and Pythia.
Releases start disabled and nobody has publishing permission by default.
A Trex administrator manages access in **DevX → Settings → Claw releases**.
All release settings live in the UI. The existing Discord user and channel
restrictions also apply, including the parent channel of a thread.

### Set up publishing

1. Deploy the updated Trex server, Claw (including migration V9) and DevX.
   Check that the bot can post messages in the intended Discord channels and threads.
2. Install a dedicated GitHub App on OHDSI/trex, OHDSI/Sibyl and OHDSI/Pythia
   in the same installation. Grant repository Contents read and write, and
   read access to Actions, Checks and Commit statuses. Keep the App separate
   from coding agents, developer accounts and CI credentials.
3. Leave publishing disabled. Enter the App ID and installation ID in **GitHub App**,
   upload the PEM key and save. The server verifies repository access and
   stores the encrypted key. The connection test reads each project's main
   branch. It never creates a tag.
4. Download both JSON files under **GitHub tag protection**. In each repository,
   review existing rules and import both files under **Settings → Rules →
   Rulesets → New ruleset → Import a ruleset**. Verify the creation bypass
   names the release App. The second ruleset prevents anyone from moving or
   deleting a matching tag. These rules affect all `v*` tags, including manual
   releases. Protect main and workflow changes through the usual review process.
   Repeat this step if the App ID changes.
5. Enable each desired project. Keep **Require passing CI** checked to block
   releases on missing, pending or unsuccessful checks. Add a Discord user
   by ID or mapped name. Select **Prerelease**, **Stable**, or both separately
   for each project. Verify the numeric ID before saving. Enable **Allow
   Discord releases** and save.

Saving changes invalidates open previews and queued requests. To revoke a
manager, remove the user and save. To pause publishing, turn off **Allow
Discord releases**. Existing tags and running GitHub workflows are unaffected.
Keep the App connected while workflows are running so Claw can report results.

### Use the Discord commands

In a server channel, enter one of these messages in the `/trex` command.
An explicit bot mention also works when Discord gateway messages are enabled.
The bot posts previews and results in that channel.

| Message | Result |
| --- | --- |
| `latest releases` | Latest releases for all three projects |
| `release status sibyl` | Most recent confirmed Claw request and available links |
| `what changed since the last release for pythia` | Commit count, sample titles and comparison link |
| `suggest next version for trex` | Estimate based on commit titles since the last stable release |
| `release trex 0.5.0-beta.2` | Preview a prerelease |
| `release sibyl 1.2.3` | Preview a stable release |

Any allowed Claw user can ask for release information. Publishing requires an
explicit grant for the project and release type. Versions use `X.Y.Z` with
optional `-alpha.N`, `-beta.N` or `-rc.N`. Claw adds the leading `v`.

Check the repository, version, distribution channel, main commit and CI in the
preview. Only the requester can click **Confirm release** or **Cancel** in
that channel within ten minutes. Text replies and ordinary task approvals
cannot confirm. If main changes, start again with a new preview.

Claw creates one tag on the reviewed commit. GitHub Actions publishes the
artifacts. Only one release per project can run at a time. Claw reports
completion once the matching workflow succeeds and the expected GitHub
release is visible. If a workflow fails or times out, inspect the existing
tag and workflow before retrying. Claw never moves or deletes a tag.
Administrators can refresh **Recent releases** and expand **Audit log** to
review requests, outcomes and settings changes.
