---
sidebar_position: 7
---

# fhir — FHIR Server

The `fhir` extension starts a FHIR R4–compliant HTTP server (built on Axum)
that serves healthcare resources from Trex storage. Clients see a standard
FHIR REST API; behind the scenes, every request resolves to SQL against
FHIR resource tables in the engine, run through the shared connection pool of
the `pool` extension.

Use it when you have FHIR-shaped data (Patient / Observation / Encounter /
MedicationRequest etc.) ingested into Trex and want to expose it through the
spec-compliant FHIR HTTP surface — for clinical apps, SMART-on-FHIR
integrations, or quality measure execution.

## How it works

```mermaid
flowchart LR
    Client["FHIR Client<br/>(SMART app, EHR, ...)"]
    Client -->|HTTP GET / POST| FhirServer["fhir extension<br/>(Axum HTTP server)"]
    FhirServer -->|SQL| Engine["Trex Engine"]
    Engine --> Tables["FHIR resource tables<br/>(Patient, Observation, ...)"]
```

The FHIR server is an in-process HTTP server hosted by the engine, not a
separate container. Starting it is a SQL call:

```sql
SELECT trex_fhir_start('0.0.0.0', 8080);
```

After that, the server accepts standard FHIR R4 REST traffic at the configured
host/port. Routes are **dataset-scoped** — every resource path is prefixed with a
dataset id: `GET /{dataset_id}/Patient/123`, `POST /{dataset_id}/Patient`,
`GET /{dataset_id}/Observation?subject=Patient/123`, search bundles, transaction
bundles, and the FHIR operations `$evaluate-measure`, `$cql`, `$import`, `$export`.

Create a dataset first with `POST /datasets`; the returned id is what you use as
`{dataset_id}` in subsequent resource calls.

## HTTP routes

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health`, `/metrics` | Health check and a plain-text metrics stub. |
| POST, GET | `/datasets` | Create / list datasets. |
| GET, PUT, DELETE | `/datasets/{dataset_id}` | Read / update / delete a dataset. |
| GET | `/{dataset_id}/metadata` | CapabilityStatement (FHIR 4.0.1). |
| GET, POST | `/{dataset_id}/{type}` | Search / create. |
| GET, PUT, DELETE | `/{dataset_id}/{type}/{id}` | Read / update / soft delete. |
| GET | `/{dataset_id}/{type}/{id}/_history[/{version_id}]` | History bundle / read a version. |
| POST | `/{dataset_id}/{type}/{id}/$expunge` | Permanent delete (opt-in, see below). |
| POST | `/{dataset_id}` | Transaction or batch Bundle. |
| GET, POST | `/{dataset_id}/Measure/$evaluate-measure` | Evaluate the measure named by the `measure` parameter. |
| GET, POST | `/{dataset_id}/Measure/{measure_id}/$evaluate-measure` | Evaluate a stored Measure. |
| POST | `/{dataset_id}/$cql` | Run a CQL library (see below). |
| POST | `/{dataset_id}/$import` | Bulk import NDJSON. |
| GET | `/{dataset_id}/$export`, `/{dataset_id}/{type}/$export` | Bulk export; poll `/{dataset_id}/$export/status/{job_id}`. |

Request bodies are limited to 100 MB. JSON responses on resource paths carry
`application/fhir+json`; `/health`, `/metrics` and `/datasets` stay
`application/json`.

## Shared API key

Set `FHIR__API_KEY` in the engine environment to require a shared key on every
route except `/health`. Clients send it in the `X-FHIR-API-Key` header;
`Authorization` is neither read nor required, so a gateway can keep forwarding
its user's token there. A missing or wrong key returns `401` with an
`OperationOutcome`.

```bash
curl -H "X-FHIR-API-Key: $FHIR__API_KEY" http://localhost:8080/datasets
```

The key is read when `trex_fhir_start` runs and applies to servers started from
then on; restart the server to change it. Use a long random ASCII value without
spaces. If the variable is unset or blank, the server accepts requests without a
key and logs a warning at start.

## Resource storage

Everything lives in the catalog named by `trex_fhir_start`'s `db_name`
argument. Dataset metadata and export jobs are kept in a `_fhir_meta` schema;
each dataset is its own schema (the dataset id with `-` replaced by `_`) with
one lowercase table per resource type plus `_history` and
`_valueset_expansion` tables. Rows carry `_id`, `_resource_type`,
`_version_id`, `_last_updated`, `_raw` (the resource JSON) and `_is_deleted`;
updates push the prior version into `_history`. Load data with a transaction
Bundle (`POST /{dataset_id}`), NDJSON via `$import`, or individual `POST`
requests. `_history` is keyed by resource type, id and version; a table created
by an earlier version without the type in its key is rebuilt, with all its
rows, when the server starts. See `integration-tests/test_fhir_standalone.py` for the end-to-end
flows.

Search parameters, dataset ids and `meta` handling are described in
[FHIR REST API → Search](../apis/fhir#search) and the sections after it.

## Deleting resources

`DELETE /{dataset_id}/{type}/{id}` is a soft delete; the resource and its
earlier versions remain in storage and in `_history`. For permanent removal,
set `FHIR__ALLOW_EXPUNGE=true` in the engine environment and call
`POST /{dataset_id}/{type}/{id}/$expunge`; add `?_cascade=delete` on a Patient
to also remove the resources whose subject is that patient. See
[FHIR REST API → Permanent deletion](../apis/fhir#permanent-deletion-expunge)
for the exact semantics.

## Pairing with quality measures

The FHIR server compiles CQL (as ELM) to SQL and runs it against the dataset:

- `POST /{dataset_id}/$cql` takes a JSON body with one of `library` (ELM
  JSON), `cql` (CQL text, translated with `trex_fhir_cql_translate` from the
  [cql2elm extension](cql2elm), which must be loaded), or `libraryUrl` (the
  URL of a stored `Library` resource). It returns a `Parameters` resource with
  the results of the library's definitions. A library that calls a function
  other than the CQL conversions and common string and math functions is
  rejected.
- `$evaluate-measure` loads the `Measure` (by id in the path, or by the
  `measure` query/body parameter), follows its first `library` reference to a
  stored `Library`, takes the ELM from its `application/elm+json` content and
  evaluates the expression in `group[0].population[0].criteria`. The result is
  a summary `MeasureReport` with the `initial-population` count;
  `periodStart` / `periodEnd` query parameters are echoed into its `period`.

## Functions

### `trex_fhir_start(host, port [, db_name [, db_path]])`

Start the FHIR server bound to `host:port`. Multiple servers on different
ports can run concurrently (e.g. one for production, one for testing).
Starting a second server on a `host:port` that is already registered fails.

| Parameter | Type | Description |
|-----------|------|-------------|
| host | VARCHAR | Bind address. `0.0.0.0` to expose externally; `127.0.0.1` for local only. |
| port | INTEGER | TCP port. |
| db_name | VARCHAR | Optional. Catalog that holds the FHIR schemas. It must already exist in the engine (the main database or an attached one). Defaults to the file stem of `db_path`, i.e. `fhir`. |
| db_path | VARCHAR | Optional. Accepted for compatibility but currently unused: the server always works through the engine's shared connection pool. Defaults to `./fhir.db`. |

**Returns:** VARCHAR — `Started FHIR R4 server on host:port`, or a message
starting with `Error:`. The listener binds in a background thread, so a bind
failure shows up in the engine log and in `trex_fhir_status()` (the entry is
removed) rather than in the return value.

```sql
SELECT trex_fhir_start('0.0.0.0', 8080);

-- First create a dataset, then talk to it (routes are dataset-scoped):
--   curl -X POST http://localhost:8080/datasets -d '{"name":"demo"}'
--   curl http://localhost:8080/{dataset_id}/metadata        -- CapabilityStatement
--   curl http://localhost:8080/{dataset_id}/Patient         -- Search all patients
--   curl http://localhost:8080/{dataset_id}/Patient/123     -- Read one patient
```

Loading the extension also installs and loads the JSON and ICU extensions, which
the server needs to parse FHIR JSON and handle locale-aware queries.

### `trex_fhir_stop(host, port)`

Stop a running server. Identifies the server by bind address; you can stop a
specific port without disturbing others.

```sql
SELECT trex_fhir_stop('0.0.0.0', 8080);
```

### `trex_fhir_version()`

Return the extension's version string, e.g.
`fhir extension v0.1.0 (FHIR R4 4.0.1)`.

```sql
SELECT trex_fhir_version();
```

### `trex_fhir_status()`

List every running FHIR server on this node.

**Returns:** TABLE

| Column | Description |
|--------|-------------|
| hostname | Bind address (VARCHAR). |
| port | Listen port (VARCHAR). |
| uptime_seconds | Seconds since start (VARCHAR). |

```sql
SELECT * FROM trex_fhir_status();
```

## Operational notes

- **The server runs in the engine process.** Stopping the engine stops every
  FHIR server. Use the `db` extension's service-management functions
  (`trex_db_start_service`) when you want the FHIR server to be part of the
  cluster's managed service set.
- **TLS termination is upstream.** The extension does not currently terminate
  TLS — front it with a reverse proxy (nginx, Traefik, the `trexas` server's
  TLS port) for HTTPS.
- **There is no per-user authentication.** The FHIR HTTP server only checks the
  optional [shared API key](#shared-api-key) and no user token. Place it behind
  an auth proxy if exposing externally, or restrict it to a private network. (The [FHIR REST API](../apis/fhir) gateway served by
  the core server does sit behind the platform auth.)
- **Requires the `pool` extension.** Every request leases a session from the
  shared `trex_pool`, so `pool.trex` must be loaded.

## Next steps

- [SQL Reference → cql2elm](cql2elm) — translate Clinical Quality Language to
  ELM JSON for `$evaluate-measure`.
- [SQL Reference → atlas](atlas) — convert OHDSI cohort definitions to SQL
  (an alternative cohort-building path).
- The integration tests under `integration-tests/test_fhir_*.py` show
  end-to-end flows: bundle ingestion, search, measure evaluation.

### Rolling a server key

Set `FHIR__API_KEY_REQUIRED=true` for deployments that require authentication.
Keep `FHIR__API_KEY` set and stage a different `FHIR__API_KEY_NEXT` with
`FHIR__API_KEY_CUTOVER` in Unix seconds, at most 24 hours ahead. Use the same
absolute deadline on every replica and keep clocks synchronized. After all
replicas accept both keys, switch the gateway to the next key and verify
a protected request. At the deadline only the next key works, including
after restart. Promote it to `FHIR__API_KEY` and clear both staging variables.
Keep the promoted secret when rolling back application code. For immediate
revocation replace the current key directly without staging.
