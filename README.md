# Trex

A self-hosted backend platform that combines a Supabase-compatible API surface with an embedded analytical column-store.

Trex preserves the Supabase wire contracts for Auth, REST, and Functions, so existing clients and tooling work unchanged. On top of that it embeds an analytical engine you can point at Parquet on S3, BigQuery, ClickHouse, another Postgres, and other sources — queried in the same SQL as your application data.

See the [release guide](scripts/release/README.md) for version tags, images and packages.

## Running Trex

The published image is `ghcr.io/ohdsi/trexsql:latest`. The easiest way to run a full stack (Trex + Postgres, with built-in realtime and a PostgREST-compatible REST API) is via the provided compose file:

```bash
git clone https://github.com/OHDSI/trex.git
cd trex
docker compose up -d
```

Edit the `environment:` blocks in `docker-compose.yml` to set JWT secrets, S3 credentials, and any other configuration before starting in a real deployment.

Once up, Trex listens on:

- `:8001` / `:8000` (TLS): HTTP for the web UI, edge functions, GraphQL, MCP, auth
- `:5433`: Postgres wire protocol (`psql`, JDBC, `pg_dump`)

Realtime (Phoenix-channels websockets + `/realtime/v1/*`) is served natively by
`core/server` — there is no separate Realtime container. If you bring your own
Postgres instead of the bundled one, it must run with `wal_level = logical`
(and `max_replication_slots` / `max_wal_senders` >= 1), and the role in your
`DATABASE_URL` needs the `REPLICATION` attribute so trex can open its logical
replication slot.

### Reload local D2E functions after source edits

Mount the D2E functions source at the registered plugin directory and set this
environment variable on the local trex service, then recreate the service once.

```yaml
environment:
  WATCH: '{"demo":true,"jobplugins":true}'
```

Keys are function directory names under `@data2evidence/d2e-functions`.
Use `WATCH: "true"` for all D2E functions. Leave it unset in production.

The first request builds from source. Later requests check file metadata in the
function and `_shared` directories, the import map and root `deno.json` and
`package.json`. An edit rebuilds the worker on the next request and resets
its in-memory state. Dependencies under `node_modules` and prebuilt eszip
bundles are ignored. Restart trex for changes to route registrations.
DevX workspace overrides still create a fresh worker on every request.

## What you get

- **Auth**: signup, sign-in, magic links, OAuth/OIDC, sessions, API keys.
- **REST**: a built-in PostgREST-compatible API auto-generated over Postgres at `/trex/rest/v1`.
- **GraphQL** auto-generated over Postgres at `/trex/graphql`, with subscriptions over `LISTEN`/`NOTIFY`.
- **Edge functions** with an encrypted secrets store.
- **Analytical engine**: federate across Postgres, MySQL, BigQuery, ClickHouse, S3 and others in one SQL statement; read open table formats (Iceberg, Delta, Parquet); full-text, vector, and spatial search.

## Built on

Trex reuses and extends several open-source projects, including Supabase (Storage, Edge Runtime, CLI), DuckDB, Postgres, PostgREST (reimplemented in-process as the `@trex/postgrest` plugin), PostGraphile, and Apache Arrow / DataFusion. Forks are maintained as submodules and retain their upstream licenses.

## License

Apache-2.0.
