---
sidebar_position: 1
---

# Docker Deployment

Trex is published as a single multi-arch Docker image
(`ghcr.io/ohdsi/trexsql:latest`) that bundles the `trex` Rust binary, the
auto-loaded extensions, the Deno-based core management application, and the web
frontend. The default stack runs a two-node cluster plus its supporting
services. The repository ships several compose files for different scenarios.

## Compose Files

| File | Purpose |
|------|---------|
| `docker-compose.yml` | Default stack: a two-node Trex cluster (`trex-data` + `trex-server`) on Postgres 16, plus a Studio sidecar. The REST API and Realtime are served in-process on `trex-server` (`@trex/postgrest` plugin / native Realtime). Uses the published image. |
| `docker-compose.dev.yml` | Standalone development stack (its own `trex-init`, `postgres` and a single-node `trex` service), built from the local `Dockerfile` as `ghcr.io/ohdsi/trexsql:dev`. Runs `core/server` and `core/event` from source rather than the bundled eszips, and live-mounts `core/server`, `core/event`, `functions`, the prebuilt `plugins/web/dist`, `plugins/notebook/dist` and `plugins/aithon/dist`, plus `plugins/storage`, `plugins/postgrest` and `plugins-dev/toy-agent`, so changes take effect without rebuilding. |
| `docker-compose.dx.yml` | Standalone devx stack: a single-node trex (data node running Flight, `trexas` and `pgwire`) with the devx plugin and `devx_ext` extension activated via `TREX_DX_ENABLED=true`. The devx payload is baked into the standard image (`ghcr.io/ohdsi/trexsql:latest`) in gated folders and ignored unless that variable is set. Runs alongside the default stack under the project name `trex-dx`, on host ports `9000`/`9001` (HTTPS/HTTP), `5453` (pgwire) and `65443` (Postgres). |
| `docker-compose.pg-trex.yml` | Standalone single-container stack built from `plugins/pg_trex/Dockerfile`: Postgres with the `pg_trex` extension loading the Trex extensions in-process (`shared_preload_libraries=pg_trex`). Uses gossip port `7946`. |

### pg_trex functions

`pg_trex_query(text)`, `pg_trex_distributed_query(text)` and `pg_trex_status()`
run in the engine with the server's access to files, the network and the
cluster. Superusers can call them; any other role needs a grant:

```sql
GRANT EXECUTE ON FUNCTION pg_trex_query(text) TO analyst;
```

Up to version 0.1.0 every role could call them. An existing database keeps that
until it is upgraded, once per database, after which only explicit grants apply:

```sql
ALTER EXTENSION pg_trex UPDATE;
```

## Secrets

The only secret operators set directly is `POSTGRES_PASSWORD`. All cryptographic
keys are generated on first boot by the one-shot `trex-init` service, which
writes `./secrets/root.env` (the `TREX_ROOT_KEY` root secret) and
`./secrets/derived.env` (all per-service subkeys derived from it). Every other
service consumes those files via `env_file:` (`required: false`) and gates on
`trex-init` completing.

Mount `./secrets` as a secret-grade volume in production and back it up — losing
`root.env` invalidates every encrypted secret in `trexdb.{secret,database_credential}`
and every issued JWT. See [Secret Rotation](../operations/secret-rotation) for
the derivation model.

## Quick Start

```bash
docker compose up -d
```

This starts:

- **trex-init** — one-shot key generator. Writes `./secrets/{root,derived}.env`
  and exits, gating every other service.
- **postgres** (`postgres:16`) — application metadata + the auth schema. Started
  with `wal_level=logical` (and bumped replication-slot / WAL-sender limits) for
  Realtime. Published on `127.0.0.1:65433`.
- **trex-data** — the data node. Holds the analytical pool and serves Arrow
  Flight SQL on `50051` (internal only). Runs the schema migrations.
- **trex-server** — the non-data node. Serves the web/MCP/REST/GraphQL/Realtime
  HTTP surface on `8001`, the TLS variant on `8000`, and the pgwire endpoint on
  `5433` (see the [pgwire password note](#pgwire-needs-a-password)). It skips
  the schema migrations; the data node runs them. Opens remote sessions to `trex-data`. Realtime runs **in-process**
  here (Phoenix-channels at `/trex/realtime/v1/*`) — there is no separate
  Realtime container.
- **studio** — the Supabase Studio sidecar (internal only; Trex proxies
  `/plugins/trex/studio/**` to it).

The PostgREST-compatible REST API at `${BASE_PATH}/rest/v1/*` is served
**in-process** on `trex-server` by the `@trex/postgrest` plugin (configured via
the `PGRST_*` environment variables on the server container).

The two nodes auto-converge: gossip seeds are derived from the `nodes` map in
`SWARM_CONFIG`. `trex-data` advertises Flight under its gossip host so the server
gets a routable endpoint.

`trex-server` sets `TREX_IDP_ENABLED: "true"`, which turns on the native
email/password login (off in the engine by default) so the seeded
`admin@trex.local` account can sign in. See
[Environment → Authentication](environment#authentication).

### pgwire needs a password

pgwire refuses to start without a password, and the `pgwire` entry in the
shipped compose files has none, so out of the box nothing listens on `5433`
(the refusal is reported as the start function's result, so the node still
comes up healthy). Set `PGWIRE_PASSWORD` in `.env` and add a `password` to that
entry in `SWARM_CONFIG`; Compose fills in the variable:

```json
{"name":"pgwire","config":{"host":"0.0.0.0","port":5432,"password":"${PGWIRE_PASSWORD}"}}
```

Clients then authenticate with that password; the user name is not checked.

### The `authenticator` password

GraphQL and REST connect to Postgres as the `authenticator` role. The core schema
creates it with a built-in password; `trex-init` derives one for the installation
into `./secrets/derived.env` as `TREX_AUTHENTICATOR_PASSWORD`, and the server
applies it once per authenticator version. An installation created before this has no
such value yet: the first `docker compose up` with the new image and compose
file writes it and the next one, which recreates the containers, applies it.
Until then the built-in password stays in use. See
[Environment → Core Server](environment#core-server) for clients that connect as
the role themselves, and for going back to an older image.

### Running behind a reverse proxy

The shipped compose files publish the server directly and set
`TREX_TRUST_PROXY=0`, so the rate limiters ignore `X-Forwarded-For`. Direct
clients share one limit, because the engine does not pass their address on. With
a proxy in front, set `TREX_TRUST_PROXY` in the shell or `.env` to the number of proxies
(usually `1`); otherwise all users share the proxy's limit.

## Published Ports

| Host | Container | Service |
|------|-----------|---------|
| `8001` | `8001` | HTTP — Web UI, GraphQL, REST, MCP, edge functions, auth (on `trex-server`). |
| `8000` | `8000` | HTTPS — TLS-terminated variant of the same surface. |
| `5433` | `5432` | pgwire — Postgres-compatible wire protocol into the analytical engine. |
| `127.0.0.1:65433` | `5432` | Postgres metadata DB. Loopback only; set `POSTGRES_BIND_ADDRESS=0.0.0.0` in the shell or `.env` to publish it on every interface. |

Arrow Flight SQL (`50051`) and gossip cluster membership (default `4200`) are
**not** published by the default compose file — they are cluster-internal. The
two nodes reach each other over the compose network.

## Default `docker-compose.yml`

The base file uses a shared `SWARM_CONFIG` YAML anchor (`x-swarm-config`) that
defines both nodes — `data` (Flight on `50051`, `data_node: true`) and `server`
(trexas on `8001`/`8000` + pgwire on `5432`, `data_node: false`). Each service
selects its identity with `SWARM_NODE` and loads its secrets from
`./secrets/{root,derived}.env`. The accurate excerpt:

```yaml
x-swarm-config: &swarm-config
  SWARM_CONFIG: >-
    {"cluster_id":"local","nodes":{
      "data":{
        "gossip_addr":"trex-data:4200","data_node":true,
        "extensions":[
          {"name":"flight","config":{"host":"0.0.0.0","port":50051}}
        ]},
      "server":{
        "gossip_addr":"trex-server:4200","data_node":false,
        "extensions":[
          {"name":"trexas","config":{"host":"0.0.0.0","port":8001,"main_service_path":"/usr/src/core/server/index.eszip","event_worker_path":"/usr/src/core/event/index.eszip","tls_port":8000,"tls_cert_path":"/usr/src/server.crt","tls_key_path":"/usr/src/server.key"}},
          {"name":"pgwire","config":{"host":"0.0.0.0","port":5432}}
        ]}
    }}

services:
  postgres:
    image: postgres:16
    ports:
      - "${POSTGRES_BIND_ADDRESS:-127.0.0.1}:65433:5432"
    command:
      - postgres
      - -c
      - wal_level=logical
      - -c
      - max_replication_slots=10
      - -c
      - max_wal_senders=10
    environment:
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:-mypass}

  trex-server:
    image: ghcr.io/ohdsi/trexsql:latest
    ports:
      - 8000:8000
      - 8001:8001
      - 5433:5432
    env_file:
      - path: ./secrets/root.env
        required: false
      - path: ./secrets/derived.env
        required: false
    environment:
      <<: *swarm-config
      SWARM_NODE: server
      DATABASE_URL: postgres://postgres:${POSTGRES_PASSWORD:-mypass}@postgres:5432/testdb
      # Consumed by the in-process @trex/postgrest plugin;
      # PGRST_JWT_SECRET comes from derived.env, and so does the password the
      # server puts in place of the one below.
      PGRST_DB_URI: postgres://authenticator:authenticator_pass@postgres:5432/testdb
      PGRST_DB_SCHEMAS: public
      PGRST_DB_ANON_ROLE: anon
```

There is **no** standalone `trex` service in the base file — that exists only in
`docker-compose.dev.yml`. `PGRST_JWT_SECRET` is not a literal; it is sourced from
`./secrets/derived.env`. See the real
[`docker-compose.yml`](https://github.com/OHDSI/trex/blob/HEAD/docker-compose.yml)
for the full definition.

## Managed Postgres

`DATABASE_URL` does not have to name a superuser. The role needs `LOGIN`,
`CREATEROLE` and ownership of the database. At boot trex creates the roles its
schema needs (`anon`, `authenticated`, `service_role`, `authenticator`) and grants
its own role membership in the first three.

Only a superuser, or on Postgres 16+ a role that has `BYPASSRLS` itself, can create
`service_role` with `BYPASSRLS`. Otherwise it is created without, and trex logs a
warning at boot. The `trexdb` tables work either way. Other tables with row level
security then need a policy for `service_role`: your own ones, and
`storage.buckets` and `storage.objects` if you use Storage. For example
`CREATE POLICY service_all ON storage.objects TO service_role USING (true) WITH CHECK (true)`.

## Development Stack

For live source mounts during plugin / server development, use the dev file
on its own — it is a complete stack, not an overlay (combining it with
`docker-compose.yml` would bind ports `8000`/`8001`/`5433` twice):

```bash
docker compose -f docker-compose.dev.yml build trex
docker compose -f docker-compose.dev.yml up -d
```

It defines a single-node `trex` service built from the local `Dockerfile` and
bind-mounts `./core/server`, `./core/event`, `./functions`, the prebuilt
`./plugins/web/dist`, `./plugins/notebook/dist` and `./plugins/aithon/dist`,
plus `./plugins/storage`, `./plugins/postgrest` and `./plugins-dev/toy-agent`
into the container so edits on the host take effect without rebuilding. Build
the frontends (`npm run build` in each plugin) first so their `dist/`
directories exist.

## Services Started by Default

The Rust `trex` binary boots the engine and loads every `*.trex` /
`*.duckdb_extension` in `EXTENSION_DIR` (default `/usr/lib/trexsql/extensions`,
`pool.trex` first). While the `db` extension loads, it reads `SWARM_CONFIG`,
starts gossip, and starts each entry in the `extensions` array for its
`SWARM_NODE` (loading the service's own `.trex` first):

- **flight** (on `trex-data`) — the Arrow Flight SQL service on `:50051`. The
  data node holds the analytical pool.
- **trexas** (on `trex-server`) — the core HTTP server (Express + Deno). Mounts
  the web UI, GraphQL, GraphiQL, MCP, edge functions, REST proxy, and auth on
  `:8001` (HTTP) and `:8000` (HTTPS).
- **pgwire** (on `trex-server`) — Postgres wire protocol on `:5432` (published as
  host `:5433`).

### Uploaded files

Files uploaded through the [Storage API](../apis/storage) are kept on the
`storage-data` volume, mounted at `/usr/src/data/storage`. Earlier versions kept
them in `/tmp/storage` inside the container, which is lost when the container is
recreated. To keep those files, copy them out **before** upgrading:

```bash
docker compose cp trex-server:/tmp/storage/. ./storage-backup
```

Then upgrade, and copy them onto the volume:

```bash
docker compose up -d
docker compose cp ./storage-backup/. trex-server:/usr/src/data/storage
docker compose exec -u root trex-server chown -R node:node /usr/src/data/storage
```

The service is called `trex` in `docker-compose.dev.yml`.

## Dockerfile

The image is built in multiple stages:

1. **builder** (`debian:trixie-slim`) — Installs Rust 1.95, downloads the pinned
   `libtrexsql.so` from `github.com/p-hoffmann/trexsql-rs` (and `libchdb.so`),
   then builds the `trex` binary and `libtrexsql_engine` with cached dependency
   layers.
2. **web-builder**, **notebook-builder**, **docs-builder**, **aithon-builder**,
   **pg-meta-builder**, **storage-builder**, **studio-builder**
   (`node:22-trixie-slim`) — Build the admin web UI, the notebook bundle, this
   Docusaurus site, the aithon UI, `postgres-meta`, Supabase Storage, and the
   Studio static export.
3. **assembler** (`node:22-trixie-slim`) — Assembles the runtime file tree:
   installs the npm-published `@trex/*` extensions and copies every `.trex`
   into `/usr/lib/trexsql/extensions`, fetches the official DuckDB extensions,
   writes the workspace-free runtime `deno.json`, and pre-bundles the core Deno
   workers into eszips with `trex bundle`.
4. **prod** (`node:22-trixie-slim`) — Lean runtime: Deno, the `trex` binary and
   native libraries (ONNX Runtime, the ADBC Snowflake driver), the assembled
   tree, `/usr/local/bin/trex-init`, and `/usr/src/entrypoint.sh` as the entry
   point. Not published by CI; build it with `docker build --target prod .`.
5. **devx-ext-builder** (`rust:1.95-bookworm`) and **devx-builder** — Build the
   `devx_ext` extension and the devx plugin.
6. **full** (the default, last stage, and the only image CI publishes) — `prod`
   plus dev tooling (Playwright + Chromium, the Claude Code CLI, `gh`, bun,
   Python/uv/Prefect), the `chdb` extension, the claw, d2esupport, studio,
   pg-meta and aithon plugins under `plugins-dev`, and the devx payload in gated
   folders that only `TREX_DX_ENABLED=true` exposes. Shinylive is opt-in with
   `--build-arg INSTALL_SHINYLIVE=true`.

The entry point (`docker/entrypoint.sh`) generates a self-signed TLS certificate
at `/usr/src/server.crt` / `.key` unless both are mounted (mount real ones in
production), refuses to start without `TREX_ROOT_KEY`, applies the
`TREX_DX_ENABLED` gate, and then `exec`s `trex`.

Build args pin the upstream pieces: `TREXSQL_VERSION` (`v2.0.0-trex.7`),
`CHDB_VERSION` (`v3.6.0`), `DENO_VERSION` (`v2.7.14`), `DUCKDB_VERSION`
(`2.0.0`), and the DuckDB extension lists `DUCKDB_CORE_EXTENSIONS` /
`DUCKDB_COMMUNITY_EXTENSIONS` (`snowflake bigquery`).

## Accessing Services

| Service | URL |
|---------|-----|
| Web UI | http://localhost:8001/plugins/trex/web/ (`/` redirects here) |
| GraphiQL | http://localhost:8001/trex/graphiql (set `ENABLE_GRAPHIQL=true`) |
| Documentation | http://localhost:8001/plugins/trex/docs/ |
| MCP | http://localhost:8001/trex/mcp |
| REST (PostgREST-compatible, served by `@trex/postgrest`) | http://localhost:8001/trex/rest/v1 |
| Postgres metadata | `postgresql://postgres:mypass@localhost:65433/testdb` |
| pgwire (analytical engine) | `postgresql://trex:<password>@localhost:5433/main` (after [adding a password](#pgwire-needs-a-password)) |
| HTTPS (self-signed) | https://localhost:8000/plugins/trex/web/ |

For cloud-managed deployments, see [`deploy/`](https://github.com/OHDSI/trex/tree/HEAD/deploy)
which uses Pulumi to provision Trex on AWS ECS Fargate or Azure Container Apps.
