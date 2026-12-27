---
sidebar_position: 8
---

# FHIR REST API

Trex ships a FHIR R4 REST API as an edge function (the `@trex/aithon`
plugin). It is the HTTP API behind the Aithon clinical-analytics UI:
datasets, resource CRUD, search, history, bundles, and bulk import/export.

:::info Two FHIR servers
This is **not** the same thing as the `fhir` SQL extension. The
[`fhir` extension](../sql-reference/fhir) is a standalone Rust/Axum HTTP server
you start with `trex_fhir_start(...)`. This gateway is an independent
TypeScript/Deno reimplementation of the same handler surface that runs as an
edge function and executes SQL against DuckDB in-process. They share the
on-disk data model and FHIR R4 definitions but are separate servers. Use the
`fhir` extension for a dedicated FHIR endpoint; this gateway is what the
Aithon UI talks to.
:::

## Endpoint

```
${PLUGINS_BASE_PATH}/trex/fhir/*
```

The plugin declares the function source `/fhir`; as a `@trex/*` plugin it is
mounted under `PLUGINS_BASE_PATH` plus its scope, so with the default
configuration (`PLUGINS_BASE_PATH=/plugins`) it resolves to
`/plugins/trex/fhir/*`, which is also what the Aithon UI uses. FHIR
responses carry `application/fhir+json`, and relative `Location` headers and
Bundle `fullUrl`s are rewritten to absolute URLs.

## Authentication

Requests go through the core server's plugin auth (the same session/API-key
check as other `@trex/*` function plugins). Send a session token or an API key
in the `apikey` header; unauthenticated requests get `401`. The FHIR handlers
themselves do no further per-resource authorization, and `$export` status
responses report `requiresAccessToken: false`.

```bash
curl -H "apikey: $SERVICE_ROLE_KEY" \
  http://localhost:8001/plugins/trex/fhir/datasets
```

## Endpoints

Paths are relative to the mount prefix. `{ds}` is a dataset id.

**Operational**

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | Health check. |
| GET | `/metrics` | Metrics stub. |

**Datasets** (a dataset is an isolated FHIR store backed by a DuckDB schema)

| Method | Path | Description |
|--------|------|-------------|
| POST | `/datasets` | Create a dataset. |
| GET | `/datasets` | List datasets. |
| GET | `/datasets/{ds}` | Get a dataset. |
| PUT | `/datasets/{ds}` | Update a dataset. |
| DELETE | `/datasets/{ds}` | Delete a dataset. |

**Resources**

| Method | Path | Description |
|--------|------|-------------|
| GET | `/{ds}/metadata` | CapabilityStatement (`fhirVersion: 4.0.1`). |
| GET | `/{ds}/{resourceType}` | Search. |
| POST | `/{ds}/{resourceType}` | Create. |
| GET | `/{ds}/{resourceType}/{id}` | Read. |
| PUT | `/{ds}/{resourceType}/{id}` | Update (honors `If-Match`). |
| DELETE | `/{ds}/{resourceType}/{id}` | Delete (soft). |
| GET | `/{ds}/{resourceType}/{id}/_history` | Version history. |
| GET | `/{ds}/{resourceType}/{id}/_history/{versionId}` | Read a version. |
| POST | `/{ds}/{resourceType}/{id}/$expunge` | Permanently delete a resource and its history (see below). |
| GET | `/{ds}/StructureDefinition` | List registered resource types. |
| GET | `/{ds}/StructureDefinition/{type}` | Read a StructureDefinition. |

**Operations**

| Method | Path | Description |
|--------|------|-------------|
| POST | `/{ds}` | Process a transaction/batch Bundle. |
| POST | `/{ds}/$import` | Bulk import NDJSON. |
| GET | `/{ds}/$export` | System-level bulk export (runs inline, returns `202`). |
| GET | `/{ds}/{resourceType}/$export` | Type-level export. |
| GET | `/{ds}/$export/status/{jobId}` | Export job status. |
| GET | `/{ds}/$counts` | Per-resource-type row counts. |
| GET | `/{ds}/$global-search?q=` | Cross-resource text search. |

:::warning Not yet implemented
`POST /{ds}/$cql` and the `$evaluate-measure` operations are recognized by the
router but have no handler in this gateway yet — they return `500 handler not
implemented`. For CQL and measure evaluation, use the
[`fhir` SQL extension](../sql-reference/fhir), which implements them.
:::

## Search

Both FHIR servers handle search parameters the same way:

- Different parameters, and repeats of the same one, are combined with AND:
  `?birthdate=ge1980-01-01&birthdate=lt1990-01-01`.
- Besides the parameters listed in the CapabilityStatement, every type supports
  `_id` (a comma-separated list matches any of the ids), `_lastUpdated` (with
  the date prefixes), `_tag`, `_security`, `_profile` and `_source`.
- Supported modifiers are `:exact` and `:contains` on string parameters, `:not`
  on token parameters and `_id`, and a resource type on reference parameters
  (`subject:Patient=p1`).
- `_count` and `_offset` page through the results. `_sort`, `_summary`,
  `_elements`, `_format`, `_pretty`, `_total`, `_include`, `_revinclude`,
  `_contained` and `_containedType` are accepted but have no effect.
- Any other parameter or modifier, including composite and special parameters,
  returns `400`.

## Datasets and schemas

A dataset is stored in the schema named after its id with `-` replaced by `_`,
and DuckDB compares schema names without case. An id that equals a
registered one apart from case or `-`/`_` is therefore refused with `400`, and
an id whose schema exists without a registered dataset is refused with `409`. If
a dataset cannot be created, only the schema made for it is removed. If the
server stops during a create, drop the leftover schema before reusing the id.

## Resource metadata

The server sets `meta.versionId` and `meta.lastUpdated`; other submitted `meta`
elements are stored. An update that omits `meta.security`, `meta.tag` or
`meta.profile` keeps the stored value; send an empty array to clear it.

## Permanent deletion (`$expunge`)

`DELETE` is a soft delete: the row is flagged `_is_deleted` and every earlier
version stays in `_history`. To erase a resource for good, call
`POST /{ds}/{resourceType}/{id}/$expunge`. It removes the current row and all
history versions, then runs `CHECKPOINT` so the rows are flushed out of the WAL.
The response is a `Parameters` resource with `count` (resources removed) and
`historyCount` (history versions removed).

On a Patient, `?_cascade=delete` also expunges the resources whose subject is
that patient (Observation, Condition, Encounter, MedicationRequest, … — the
patient-owned part of the R4 Patient compartment), including older versions
that referenced the patient. Resources that only mention the patient as an
actor or member (Group, Appointment, Patient.link) are left alone.

`$expunge` is disabled unless `FHIR__ALLOW_EXPUNGE=true`; otherwise it returns
`403`. DuckDB does not zero freed storage blocks, so expunged bytes can remain
in the database file until they are overwritten. Backups and earlier `$export`
output are not touched.

## Backend & data model

The gateway leases an in-process DuckDB connection per request (no proxying to
an upstream FHIR server). Each dataset is a DuckDB schema with one lowercase
table per resource type plus `_history` and `_valueset_expansion` tables; rows
carry `_id`, `_resource_type`, `_version_id`, `_last_updated`, `_raw`, and
`_is_deleted`. Updates push the prior version into `_history`, which is keyed by
resource type, id and version. A `_history` table created by an earlier version
without the type in its key is rebuilt, with all its rows, before the first
write to the dataset. The database name comes from `FHIR_DB_NAME` (default `memory`).

## Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `FHIR_DB_NAME` | `memory` | DuckDB catalog the FHIR schemas live in. |
| `FHIR_BASE_PATH` | `/trex/fhir` | Mount prefix to strip from incoming paths. If the request path does not start with it, the prefix is derived from the path (everything up to the first `/fhir` segment). |
| `FHIR__ALLOW_EXPUNGE` | `false` | Enables `$expunge` (mapped to the worker's `FHIR_ALLOW_EXPUNGE`). |

## Next steps

- [SQL Reference → fhir](../sql-reference/fhir) — the standalone FHIR server
  extension (with CQL and measure evaluation).
- [SQL Reference → cql2elm](../sql-reference/cql2elm) — CQL to ELM translation.
- [Tutorial: Clinical analytics](../tutorials/clinical-analytics) — OHDSI
  workflow end to end.
