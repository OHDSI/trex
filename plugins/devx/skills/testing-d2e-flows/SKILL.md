---
name: testing-d2e-flows
description: Use when running or verifying a Data2Evidence (d2e) Prefect flow locally — trigger a real flow run over the Prefect REST API (no UI) from inside trex, send the authtoken input the flow blocks on (the signed-in portal's own token), poll to a terminal state and read its logs; iterate on flow code through the flows-dev overlay; plus prefect_test_harness for pure logic.
---

# Testing d2e flows

For what a flow IS (layout, `DBDao`, Pydantic params), see the `d2e` skill. This is how
to actually **run one and prove it worked**. Drive it over the **Prefect REST API** —
you do not need the portal UI.

## Where you are
You run **inside the trex container** (`d2e-trex`). There is no `docker` CLI or socket
here: you cannot read a worker's container logs, exec into a worker, or recreate one.
Everything below works from trex through the Prefect API and the shared `flows-dev`
volume; if a step seems to need the worker container, report it instead.

## How a flow run executes
- **Prefect API**: `https://d2e-dataflow-gen-1.d2e.local:41120/d2e/api` — HTTPS, served
  with the internal CA, which is in trex's system store, so plain `curl` verifies it.
  Never use `-k`. (`http://…` and the old `alp-dataflow-gen-1` name do not connect.)
- **Workers**: three pixi process workers — `d2e-dataflow-gen-worker`, `…-studies` and
  `…-etl` — all on the work pool **`process-pool`**. Flow runs execute as subprocesses in
  per-plugin pixi environments, not containers. (A `docker-pool` may still be listed as
  `NOT_READY`; it is a leftover, ignore it.)
- The worker runs `/app/run-flow.sh <plugin> [env]`, which resolves the code:
  1. deployment's `job_variables.plugin_artifact` → provision that tarball into
     `$D2E_FLOWS_CACHE/<plugin>/<sha>` (default `/var/lib/d2e-flows`), else
  2. the newest provisioned dir in the local cache (the image's **baked** envs).
  Then `cd <plugin_dir> && pixi run -e <env> prefect flow-run execute`.
- trex registers deployments at **boot** (`core/server/plugin/flow.ts` → `addFlowPlugin`),
  and skips deploying entirely if the work pool doesn't exist yet.

`curl` and `jq` are available in trex. **From Node, run with `node --use-openssl-ca`**:
Node's `fetch` does not read the system trust store, so without the flag every Prefect
call fails `UNABLE_TO_VERIFY_LEAF_SIGNATURE`. Never work around it by disabling
verification.

## Prerequisites — check these first, they fail silently
0. **The flows-dev overlay is empty** (`find /usr/src/flows-dev -type f`). Anything in
   it is copied over the deployed flow code on EVERY run of that plugin, for everyone.
   Stale files from an earlier session break unrelated runs — e.g. an old `copy.py`
   against a newer `chunk_utils.py` makes every `d2e-flows` run crash at load with an
   `ImportError` ("Unexpected exception encountered when trying to load flow"). If you
   find files you did not place, stop and report them; don't run on top of them.
1. **Pool READY with an online worker.** `POST /work_pools/filter` → `process-pool`
   `type=process` `status=READY`; `POST /work_pools/process-pool/workers/filter` → at
   least one `ONLINE`. If none, a triggered run sits in `SCHEDULED` forever — report it
   (the worker containers are outside your reach).
2. **Deployments on `process-pool`.** `POST /deployments/filter` → check
   `work_pool_name`. Deployments on a stale `docker-pool` are never picked up; the fix
   (worker up → pool READY → restart trex) is the user's to run.

## Running a flow (the verified recipe)
```
POST /deployments/filter                     -> find the deployment by name
POST /flow_runs/filter                       -> crib `parameters` from a previous run
POST /deployments/{id}/create_flow_run       -> {"parameters": {...}, "name": "devx-..."}
POST /flow_runs/{run_id}/input               -> the authtoken (see below) — IMMEDIATELY
GET  /flow_runs/{run_id}                     -> poll state.type until terminal
POST /logs/filter                            -> {"logs":{"flow_run_id":{"any_":[id]}}}
```
Terminal states: `COMPLETED | FAILED | CRASHED | CANCELLED`. Assert `COMPLETED`; on
anything else dump the logs — the real error is in the last few lines.

**Don't invent `parameters`.** Most flows take one required `options` object with many
required keys. Copy it from a previous successful run of the same deployment
(`/flow_runs/filter`, take `parameters`) and edit what you need.

**But check which branch the cribbed params exercise** — this produces false negatives.
Flows commonly switch on an action field (`options.flowActionType`), and different
branches populate different fields. Example: every stored run of
`create_cachedb_file_plugin` used `get_version_info`, where `options.schema_name` is
**null** and the schema lives in `options.datasets[].schemaName`. Code you added reading
`schema_name` logs `None`, and you conclude your edit never ran when it ran fine. Compare
the cribbed params against the deployment's `parameter_openapi_schema`, and make sure the
branch you edited is the branch you triggered.

## The authtoken input
Flows wait for a Prefect **run input** named exactly `authtoken` and use it to call back
into the portal. `create_flow_run` alone does NOT supply it (the portal sends it
separately), so without it the run sits in `RUNNING`, logs stop after a line like
`Checking if schema '<x>' exists in cache`, and it dies ~300s later — it looks like a
hang; it is not. Send it **immediately after** creating the run.

**If you only need to prove your code ran, you do not need a real token.** Send a
throwaway value: the wait resolves at once and the run fails fast at
`[401] PortalServerAPI`. `get_auth_token()` is called lazily (inside `daobase.py` /
`BaseAPI.py`), so flow entry, imports and any logging you added there all run first.

**For a run that must reach the portal**, use the signed-in portal's own token — the
same one the portal sends Prefect. Get it with the `testing-d2e-ui` helper; never ask
for a credential or token in chat, and never print it:
```js
// run with: node --use-openssl-ca my-flow-check.mjs
import { openSignedIn, portalAuthorization } from "/usr/src/plugins-dx/devx/skills/testing-d2e-ui/signed-in.mjs";
const { browser, page } = await openSignedIn("https://localhost:41100/d2e/portal/");
const bearer = await portalAuthorization(page);   // "Bearer ...", in memory only
await browser.close();
const input = { key: "authtoken",
  value: JSON.stringify({ token: bearer, thirdpartytoken: "", thirdpartyrefreshtoken: "" }) };
// POST it to /flow_runs/{run_id}/input from this same script (fetch), then forget it.
```
- `key` must be exactly `authtoken`; `value` must be a **string** (JSON-encode the
  object, don't nest it).
- A token minted any other way (e.g. HS256 from trex) passes Prefect but the flow then
  fails `[401] PortalServerAPI` — use the portal's.
- `thirdpartytoken` / `thirdpartyrefreshtoken` come from the user token's
  `thirdPartyToken` / `thirdPartyRefreshToken` claims; empty strings suffice unless the
  flow reaches a third-party system (e.g. HANA-backed runs).
- Tokens expire (~1h): take one per test session, don't cache it.
- The portal's own implementation is
  `plugins/functions/jobplugins/src/api/PrefectAPI.ts` (`createInputAuthToken` /
  `deleteInputAuthToken`) — read it if the shape ever changes.

## Pure logic — no infra
For flow logic that doesn't need the platform, use `prefect_test_harness()` against an
ephemeral backend and call the `@flow`/`@task` functions directly. That is the fast
loop; the REST path above is the integration check.

## Iterating on flow code — the flows-dev overlay
Deployments carry **no** `plugin_artifact`, so the worker runs the **baked** env at
`/var/lib/d2e-flows/<plugin>/baked`. The overlay lets you run edited source without a
rebuild. It is **enabled** on all three workers in this stack (`D2E_FLOWS_DEV_DIR` is
set); you write to it from trex at **`/usr/src/flows-dev`** (the same volume is
`/var/lib/d2e-flows-dev` on the workers).

1. Put the edited file at `/usr/src/flows-dev/<plugin>/<same relative path>`, e.g.
   `…/d2e-flows/flows/create_cachedb_file_plugin/flow.py`. `<plugin>` is the short name
   from the deployment's command (`/app/run-flow.sh d2e-flows`), **not** the flow name.
2. Trigger a run. `run-flow.sh` rsyncs the overlay onto the resolved plugin dir just
   before `exec`. Prove your edit is the code that ran with a `print()` in a
   `@flow(log_prints=True)` flow — it shows up in `/logs/filter`. (The worker's own
   `DEV OVERRIDE` line goes to its container log, which you cannot read.)

Know before you start:
- **Source-only.** The overlay excludes `.pixi/` and `.d2e-env-ready` and reuses the
  provisioned env, so dependency changes still need a re-provision.
- **It overwrites the baked file on the worker, and you cannot snapshot or read that
  file from trex.** It is `rsync -a` without `--delete`: only the files you place are
  overwritten, and they stay overwritten after you remove them from the overlay. So:
  only overlay files you can restore — the deployed version is the d2e source at the
  commit the worker image was built from — and to revert, place that original at the
  same overlay path, run once, then remove it from the overlay. If you cannot establish
  the original, say so in your report: the worker then needs recreating by the user.
- **Leave the overlay empty when you finish**, and say in your report which files you
  overlaid: removing a file stops it being re-applied but does not restore what it
  already overwrote, so the worker may need recreating by the user.
- To check that a flow reaches your code without a portal token, send a throwaway
  `authtoken` (see above).

## Cleanup
Runs and their inputs persist in Prefect. Name test runs `devx-…` so they're
identifiable, and delete the `authtoken` input when done the way the portal does
(`DELETE /flow_runs/{id}/input/authtoken`) rather than leaving tokens in Prefect. The
cribbed `options` usually carries a `token` field and tenant/dataset identifiers too,
and those persist on the run — delete the whole run if that matters. Remove anything
you placed in `/usr/src/flows-dev`.
