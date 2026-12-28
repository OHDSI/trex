# GitHub issue automation

Triage is an optional Trex agent. The host coordinates GitHub and queues work in PostgreSQL. DevX supplies the models, operator UI and coding sessions. Claw can notify Discord. D2E Support and its Slack conversations are independent.

No repositories are connected on install. An administrator manages all policy in **DevX → Settings → Issue automation**. No environment variables enable automation or authorize maintainers.

## Start with preview

1. Install the Triage and DevX plugins and apply their migrations, including DevX V24. Use a dedicated Trex automation administrator with access to the configured repositories. In DevX's agent model assignment, select a classifier for Triage and an API-backed model for DevX. Saving a repository binds it to the saving administrator's model selections. The Claude Code sidecar is unavailable for these jobs.
2. Create a dedicated GitHub App and install it only on the intended repository. Start with webhooks disabled while obtaining the App and installation IDs. Generate a private key and a random signing secret of at least 32 characters. Keep these separate from any release App.
3. Connect the repository using its owner/name, base branch, numeric IDs, PEM key and signing secret. Add component directory paths relative to the repo root, one per line. Set the existing GitHub labels in the JSON mapping. Remove unmapped categories. Select the operators who may make decisions. Administrators must also be listed to approve work. Test the connection and save in **Preview only**.
4. Copy the webhook URL from the saved repository settings into the App, choose JSON delivery and enter the same secret. Subscribe to Issues, Pull requests and Check runs as permissions allow. The webhook URL is specific to a repository. Use a separate App for each webhook destination, or rely on polling for additional repositories. The host reconciles updated issues every five minutes.
5. Review the inbox. Replay up to 50 historical issue numbers per batch. The replay action only imports previously unseen issues. Replay records remain preview-only. Use **Confirm or correct and hold** to compare predictions with maintainer decisions. Review the classification table, false bug reports, duplicates and reasons for holding work before enabling writes.

| Mode | GitHub App repository permissions |
| --- | --- |
| Preview | Metadata, issues, pull requests and contents read |
| Add labels only | Preview plus issues write |
| Approved or automatic drafts | Preview plus checks and commit statuses read, contents and pull requests write |

Label mode only adds mapped labels. Draft modes leave labels unchanged. No mode closes issues, merges, changes draft status, tags or releases. A human must review each draft. Several Trex workflows skip drafts, so review the full checks after a maintainer marks the PR ready.

## Connect a runner

A dedicated Docker host running Python 3.10+ polls Trex over HTTPS. Use a separate runner per repository. The runner is trusted to report test outcomes and receives repository contents. Protect its token and Docker daemon. Never mount the daemon socket or host files in a test container.

1. Prepare a trusted Linux image with Python 3, the project runtime, build dependencies and offline caches. Pin it by digest and pre-pull that exact reference on the runner. Use no credentials, privileged entrypoints or declared writable volumes in the image.
2. In the saved repository settings, generate a runner token. Save it in a file readable only by the runner account. Rotation immediately invalidates the old token. Run the following under a service supervisor, substituting the URL copied from the UI.

```sh
python3 plugins/triage/runner/runner.py https://trex.example.org/trex/triage/runner/REPOSITORY_UUID /run/secrets/triage-runner
```

3. Refresh the inbox and verify the runner is online. Enter the image digest and two argument lists, one argument per line. For example, a Python regression profile can use the three lines `python3`, `-B`, `{test}`. A suite can use `python3`, `-m`, `unittest`, `discover`. The runner substitutes the new regression file path into the literal `{test}` placeholder. Commands run directly without shell expansion.
4. Review all branch push and pull-request workflows, including default token permissions, credentials, caches and runner selection. Protect the base branch, disallow bypass and restrict the App to its intended repositories. GitHub contents write access is broader than the branch operations implemented here.
5. Choose **Approved drafts** and test one low-risk component. Inspect the proposed classification and base before approving. Expiry is one hour. A material change can invalidate the decision. Only enable automatic drafts after reviewing a representative pilot, including at least 50 mixed reports and successful approved drafts.

The runner receives a fresh GitHub tarball and the proposed files for each stage. It runs as an unprivileged user with no network, read-only root, a temporary workspace, two CPUs, 2 GiB RAM and a five-minute limit per command. The archive limits are 250 MB compressed and 750 MB expanded. Submodule contents, symlinks and Git history are absent. Profiles requiring them need manual handling. The baseline must exit 1 with a recognizable assertion failure identifying the new test. Both the same test and the configured suite must then exit zero. The runner returns status and assertion detection only.

## Operations

- Use narrow component directories. The coder selects up to six small source files from the first 1,000 eligible paths and proposes whole-file replacements. It cannot execute commands, access a shell, publish or delegate. Only supported source extensions are considered. Unsupported work goes to a maintainer.
- Daily fix and model-call limits are rolling 24-hour counts. The time limit includes coding and tests. The host permits two concurrent jobs globally. Start with one job per repository. The optional repair runs once in automatic mode when a check passed on the unchanged base, now fails, and the suite reproduces an assertion on the bot branch.
- **Pause all** stops dispatch and invalidates active leases and approvals. Runners check active tasks periodically. A GitHub request already accepted can still finish. Inspect bot branches and draft URLs before retrying interrupted publication. Never force-push an existing human branch.
- Settings changes invalidate pending decisions. Suspected sensitive reports are held for restricted review. Content screening is heuristic. Choose a provider approved to process the repository's issues and code. GitHub events and operator decisions are recorded in the Triage schema. Agent session history follows Trex retention.
- The optional Claw channel receives draft and check links only. Choose a channel whose audience is authorized for the repository. Approvals are made in DevX.

## Verification

Run from the repository root with the existing Trex dependencies. The integration suite requires a **fresh disposable PostgreSQL database** and creates its own schemas. It uses simulated GitHub, runner and model responses. The separate Docker suite uses synthetic source files.

```sh
deno test --no-config --no-check -A --import-map plugins/triage/importmap.json plugins/triage/
(cd core/server && TRIAGE_TEST_DATABASE_URL=postgres://localhost/triage_test deno test --no-config --node-modules-dir=manual --import-map deno.json --allow-all triage/)
docker pull python:3.12-alpine@sha256:3ed2b2d6f92e4b4fce1ae0ea0e6759f05799626387ec288962e947565ab7d3dc
python3 -B plugins/triage/runner/test_runner.py
```
