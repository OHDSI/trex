---
name: testing-d2e-flows
description: Use when running or verifying a Data2Evidence (d2e) Prefect flow locally — trigger a real flow run over the Prefect REST API (no UI) from inside trex with run-flow.mjs, send the authtoken input the flow waits for (the signed-in portal's own token), judge the result from state AND error logs, clean up; iterate on flow code through the flows-dev overlay; plus prefect_test_harness for pure logic.
---

# Testing d2e flows

For what a flow IS (layout, `DBDao`, Pydantic params), see the `d2e` skill. This is how
to actually **run one and prove it worked**, over the **Prefect REST API** — you do not
need the portal UI.

## Where you are
You run **inside the trex container** (`d2e-trex`). There is no `docker` CLI or socket
here: you cannot read a worker's container logs, exec into a worker, or recreate one.
Everything below works from trex through the Prefect API and the shared `flows-dev`
volume; if a step needs a worker container, report it instead.

- **Prefect API**: `https://d2e-dataflow-gen-1.d2e.local:41120/d2e/api`, served with the
  internal CA, which is in trex's system store — `curl` verifies it as is. Never use
  `-k`. Plain `http://` on that port is rejected (`400`); the old `alp-dataflow-gen-1`
  name does not resolve.
- **Node does not read the system trust store**: run Node scripts that call Prefect with
  **`node --use-openssl-ca`**, or every call fails `UNABLE_TO_VERIFY_LEAF_SIGNATURE`.
  Never disable verification instead.
- `curl`, `jq` and `python3` (with Prefect installed) are available. `python`, `pytest`
  and `pixi` are not.

## How a flow run executes
- **Workers**: three pixi process workers (`…-default`, `…-studies`, `…-etl`) on the work
  pool **`process-pool`**. Runs execute as subprocesses in per-plugin pixi environments.
  A `docker-pool`, and an `OFFLINE` legacy worker record, may still be listed — leftovers.
- Most deployments' `job_variables.command` is `/app/run-flow.sh <plugin>`; some have no
  explicit command and use the pool's default. The launcher takes the deployment's
  `plugin_artifact` if it has one (none do here), otherwise the newest ready env in the
  worker's local cache — normally the image's **baked** env at
  `/var/lib/d2e-flows/<plugin>/baked`.
- trex registers deployments at boot (trex source: `core/server/plugin/flow.ts`, not
  shipped readable in this image). Check the result, not the cause: the live
  `POST /deployments/filter`.

## Prerequisites — run-flow.mjs checks these, know what they mean
0. **The flows-dev overlay is empty** (`find /usr/src/flows-dev -type f`). Anything there
   is copied over the deployed code on **every** run of that plugin, for everyone. Stale
   files break unrelated runs — an old `copy.py` against a newer `chunk_utils.py` made
   every `d2e-flows` run crash at load with `ImportError` ("Unexpected exception
   encountered when trying to load flow"). If you find files you did not place, stop
   and report them; don't run on top of them.
1. **The deployment's queue is serviced**: its `work_queue_name` exists in its pool,
   is `READY` and not paused, and the pool has an `ONLINE` worker. Otherwise the run
   sits in `SCHEDULED` forever — report it (the workers are outside your reach).

## Running a flow — use `run-flow.mjs`
```
node --use-openssl-ca /usr/src/plugins-dx/devx/skills/testing-d2e-flows/run-flow.mjs \
     <deployment-name> params.json [--token portal|throwaway] [--timeout 420] [--keep-run]
     [--logs] [--allow-overlay]
```
It does the preflight above, takes the token **before** creating the run, creates the run
(named `devx-…`), sends the `authtoken` input immediately, polls with a deadline (each
request is bounded too, and a timed-out run is cancelled), reports the state and the
number of error-level log lines. Once a run exists it **always attempts** to remove the
`authtoken` input and — unless `--keep-run` — delete the run, checking each step; if
either fails it says so and the exit status is non-zero — report it. It refuses to run while the
overlay holds files unless you pass `--allow-overlay` (only for files you placed).
Log messages are printed only with `--logs`, redacted for tokens but possibly holding
data values — summarise them in your report rather than pasting them.

**Exit code**: `0` COMPLETED with no error-level logs · `3` COMPLETED **with** error logs ·
`1` anything else. **Treat 3 as a failure unless you can explain every error line.** Many
flows log a failed portal call and carry on: with a throwaway token, `omop_cdm_plugin`
logs eight `[401] PortalServerAPI` errors and still finishes `COMPLETED`.

Read the script before relying on it; it is short. For a call it doesn't cover, the REST
endpoints are `/deployments/filter`, `/deployments/{id}/create_flow_run`,
`/flow_runs/{id}/input`, `/flow_runs/{id}`, `/logs/filter` (sort `TIMESTAMP_DESC` with a
limit for the tail — ascending order with a limit can cut off the failure).

### `params.json` — the run's `parameters`
Most flows take one `options` object with many required keys. Don't invent it:
1. Read the deployment's `parameter_openapi_schema` (in `/deployments/filter`).
2. Start from a previous **COMPLETED** run of the **same deployment** if one exists
   (`/flow_runs/filter` by `deployment_id` and state), take its `parameters` — and blank
   any `token` / password-like field (`jq 'walk(if type=="object" and has("token") then .token="" else . end)'`).
   run-flow.mjs refuses non-empty credential-like keys, because parameters are stored on
   the run. Don't print parameters into your report.
3. With no prior run, build the minimum the schema requires and say so in your report.

**Check which branch your params exercise.** Flows switch on an action field
(`flow_action_type` / `flowActionType`), and branches use different fields. Every stored
`create_cachedb_file_plugin` run used `get_version_info`, where `options.schema_name` is
null and the schema is in `options.datasets[].schemaName` — code you added reading
`schema_name` logs `None` and looks as if it never ran. Make sure the branch you edited
is the one you triggered.

**Runs act on real data.** Even "info" actions write: `omop_cdm_plugin`
`get_version_info` updates the dataset's version attributes in the portal. **For a test
task, the local stack's demo dataset — the one the cribbed run already used — IS the
disposable target**: use it without asking. Re-reading version info or writing a log
line against it is routine. Ask only before a create/update/delete action, or before
touching any dataset other than the demo one.

## The authtoken input
Flows that call back into the portal wait for a Prefect **run input** named exactly
`authtoken` — when they first need it (`get_auth_token()`, called lazily from the API
clients), for up to ~300s. `create_flow_run` alone does not supply it (the portal sends it
separately), so a run without it looks hung and dies ~5 minutes later. run-flow.mjs sends
it right after creating the run.

- **`--token portal`** (for a run that must succeed): signs in as the provisioned test user
  with the `testing-d2e-ui` helper and takes the portal's own `Bearer` token — the same
  one the portal sends Prefect. It stays in memory; never ask for a credential or token in
  chat, never print one. Any other token (e.g. HS256 minted in trex) is rejected by the
  portal API with `401`.
- **`--token throwaway`** (default): a deliberate failure probe. It proves the flow loads
  and reaches your code; every portal call then fails `401`. It does **not** guarantee the
  flow does nothing before that — anything the flow does before its first portal call
  still happens.
- The input shape, if you send it yourself: `key: "authtoken"`, `value` a **string**:
  `JSON.stringify({ token, thirdpartytoken: "", thirdpartyrefreshtoken: "" })`. The
  third-party fields matter only for flows that reach a third-party system (e.g. HANA).
  The portal's implementation is `plugins/functions/jobplugins/src/api/PrefectAPI.ts`
  (`createInputAuthToken` / `deleteInputAuthToken`) in the d2e source.

## Pure logic — no infra
For logic that doesn't need the platform, call the `@flow`/`@task` functions under
`prefect_test_harness()` with `python3` (Prefect is installed; the flow's own plugin
dependencies may not be — check its imports):
```
python3 -c "from prefect.testing.utilities import prefect_test_harness
with prefect_test_harness():
    from mymodule import my_flow; print(my_flow(...))"
```

## Iterating on flow code — the flows-dev overlay
You write the overlay from trex at **`/usr/src/flows-dev`**; workers with
`D2E_FLOWS_DEV_DIR` set apply it at `/var/lib/d2e-flows-dev`. You cannot check worker
settings from trex — your edit's own output (step 3) is the proof it is active; if it
doesn't appear, stop and report.

**Read this before placing anything.** The overlay is shared and destructive: `run-flow.sh`
`rsync`s it (no `--delete`) onto the worker's plugin dir before **every** run of that
plugin, from anyone. A file you place **overwrites the baked file on the worker**, and
removing it from the overlay does **not** restore the original; a newly added file stays
on the worker too. You cannot read or snapshot the worker's copy from trex. So:
- Only overlay when the change can't be tested with the harness above.
- After overlaying, the affected workers **must be recreated by the user** before they
  are trusted again (`npm run start:devx -- -s "alp-dataflow-gen-worker
  alp-dataflow-gen-worker-studies alp-dataflow-gen-worker-etl"`). Put that request, and
  the exact list of files you overlaid, in your report. Don't claim a clean revert.

Steps:
1. Place the edited file at `/usr/src/flows-dev/<plugin>/<same relative path>`, e.g.
   `…/d2e-flows/flows/create_cachedb_file_plugin/flow.py`. `<plugin>` is the name in the
   deployment's command (`/app/run-flow.sh d2e-flows`), **not** the flow name.
2. Run it with run-flow.mjs.
3. Prove your edit ran with a `print()` in a `@flow(log_prints=True)` flow — it appears in
   the log tail. (The worker's `DEV OVERRIDE` line goes to its container log, which you
   cannot read.)
4. **Empty the overlay** when done, and report as above.

Overlay is **source-only**: `.pixi/` and `.d2e-env-ready` are excluded and the provisioned
env is reused, so dependency changes need a re-provision.
