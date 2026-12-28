---
sidebar_position: 6
---

# Postgres Metadata API

The `@trex/pg-meta` plugin is a fork of [postgres-meta](https://github.com/supabase/postgres-meta)
that exposes Postgres catalog introspection as a REST API. The core server
proxies `${BASE_PATH}/pg/v1/*` to the worker, rewriting paths to
`/pg-meta-api/*` before the worker sees them.

This API powers the Studio table editor and schema browser.

## Endpoint

```
${BASE_PATH}/pg/v1/*
```

With the default `BASE_PATH=/trex`, that's `/trex/pg/v1/*`.

## Authentication

Every request requires admin auth. The core server checks it before proxying
(postgres-meta itself does not authenticate callers): the request must carry
either an access token whose `app_metadata.trex_role` is `admin` (as
`Authorization: Bearer` or the `sb-access-token` cookie), or the service-role
key in the `apikey` header. Unauthenticated requests get `401`, non-admins
`403`. `trex_` API keys are not accepted here.

```
Authorization: Bearer <admin-access-token>
```

If the plugin isn't loaded the route returns `503`. JSON request bodies are
capped at 5 MB.

## Resources

Each resource is a thin REST surface over a Postgres catalog concept. Most
resources support the same five-method shape (`list`, `retrieve`, `create`,
`update`, `delete`); some are read-only.

| Resource | Path prefix | Methods |
|----------|-------------|---------|
| Schemas | `/schemas` | list, retrieve, create, update, delete |
| Tables | `/tables` | list, retrieve, create, update, delete |
| Columns | `/columns` | list, retrieve, create, update, delete |
| Functions | `/functions` | list, retrieve, create, update, delete |
| Triggers | `/triggers` | list, retrieve, create, update, delete |
| Roles | `/roles` | list, retrieve, create, update, delete |
| Policies | `/policies` | list, retrieve, create, update, delete (RLS) |
| Publications | `/publications` | list, retrieve, create, update, delete |
| Extensions | `/extensions` | list, retrieve, create, update, delete |
| Views | `/views` | list, retrieve |
| Materialized views | `/materialized-views` | list, retrieve |
| Foreign tables | `/foreign-tables` | list, retrieve |
| Indexes | `/indexes` | list, retrieve |
| Types | `/types` | list |
| Table privileges | `/table-privileges` | list, grant (`POST`), revoke (`DELETE`) |
| Column privileges | `/column-privileges` | list, grant (`POST`), revoke (`DELETE`) |
| Config | `/config`, `/config/version` | read-only (settings, server version) |

### Common patterns

**List**: `GET /<resource>?included_schemas=public,trexdb&excluded_schemas=…&limit=…`

```bash
curl -H "Authorization: Bearer <admin-access-token>" \
  'http://localhost:8001/trex/pg/v1/tables?included_schemas=public&limit=20'
```

**Retrieve**: `GET /<resource>/:id`

**Create**: `POST /<resource>` with a JSON body shaped like the catalog row.

**Update**: `PATCH /<resource>/:id` with the fields to change.

**Delete**: `DELETE /<resource>/:id?cascade=true`

## Direct query

```
POST /query
```

Body: `{ "query": "SELECT ..." }`. Runs an arbitrary SQL statement against
the Postgres database in `DATABASE_URL` (the worker's `PG_META_DB_URL`) and
returns the rows. **Admin-only**, intended for the Studio SQL editor.
`POST /query/format`, `/query/parse` and `/query/deparse` format, parse and
deparse SQL without running it.

A caller may target another database by sending an `x-connection-encrypted`
header holding a connection string AES-encrypted with `PG_META_CRYPTO_KEY`.

```bash
curl -X POST -H "Authorization: Bearer <admin-access-token>" \
  -H "Content-Type: application/json" \
  -d '{"query":"SELECT current_database()"}' \
  http://localhost:8001/trex/pg/v1/query
```

## Type generation

The CLI's `gen types typescript` command does *not* hit `/pg/v1` — it uses
the management API at `/v1/projects/:ref/types/typescript` (see
[APIs → Edge Functions](functions)). That endpoint reads `information_schema`
directly and emits a Supabase-style `Database` type.

postgres-meta's own generators are also reachable here:
`GET /generators/typescript`, `/generators/go`, `/generators/swift` and
`/generators/python`.

## Schema scope

By default, every list endpoint accepts `included_schemas` /
`excluded_schemas` query parameters. Without them, postgres-meta uses its
internal default (excludes Postgres system schemas).

Trex's own schema (`trexdb`), the `storage` and `realtime` schemas are
visible through these endpoints to admin users — be careful when sharing
admin tokens or the service-role key; the catalog browser surface is broad.

## Compatibility

The wire surface is upstream-compatible with `postgres-meta`; Trex only adds
the admin gate and the `/pg/v1` → `/pg-meta-api` path rewrite in front of it.

## Source

The fork lives at `plugins/pg-meta/postgres-meta` (a git submodule of
[`p-hoffmann/postgres-meta`](https://github.com/p-hoffmann/postgres-meta)).

## Next steps

- [APIs → GraphQL](graphql) — typed access to the `trexdb` schema and the
  management operations via PostGraphile.
- [APIs → Management API](functions#management-api-supabase-cli-compatible) —
  the Supabase-CLI-compatible management surface.
- [Concepts → Auth Model](../concepts/auth-model) — the auth model these
  endpoints sit behind.
