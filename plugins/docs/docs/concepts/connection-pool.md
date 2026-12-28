---
sidebar_position: 4
---

# Connection Pool & Runtime

Two "infrastructure" extensions are loaded transparently every time Trex
starts: `pool` and `runtime` (which loads under the core name `as`). Neither
is something you call directly in day-to-day SQL. They're worth understanding
because they shape what you observe when running heavy workloads, debugging
session-local state, or tuning concurrency.

## The two layers

| Extension | What it is |
|-----------|------------|
| **pool** | A loadable DuckDB/C-API extension exposing a shared connection pool — a fixed set of cloned engine connections handed out one per session. There is no SQL routing, classification or write queue: a session runs its statements directly on its leased connection. Other extensions (`pgwire`, `runtime`/`as`, `db`, `etl`, `migration`, `transform`, `fhir`, `cache`) lease connections from the pool instead of opening direct engine connections. The consumer-side bindings live in a separate `pool-client` (`trex-pool-client`) Rust crate. |
| **runtime** (`as`) | A Deno-based runtime hosted inside the engine process. Powers the edge-function workers and acts as the bridge between Express HTTP handlers and engine queries. Sits on top of `pool`. |

```mermaid
flowchart TD
    subgraph Engine["Trex Engine Process"]
        Catalog["Catalog (memory or DB file)"]
        Pool["pool — connection pool"]
        Runtime["runtime (as) — Deno host"]

        subgraph Consumers["Pool consumers"]
            Pgwire["pgwire"]
            EtlExt["etl"]
            DbExt["db (distributed)"]
            FunctionWorkers["Function workers"]
        end
    end

    Pool --> Catalog
    Pgwire --> Pool
    EtlExt --> Pool
    DbExt --> Pool
    Runtime --> Pool
    FunctionWorkers --> Runtime
```

The pool is initialized when `pool.trex` loads — the `trex` binary always
loads it first — with a fixed number of connections cloned from the engine's
base connection. The size defaults to 1024 but is configurable via the
`TREX_POOL_SIZE` environment variable (`plugins/pool/src/lib.rs`). Every incoming pgwire connection, every
transform query, and every CDC pipeline leases a connection from the pool,
executes, and returns it. Leases that aren't returned within a timeout
(`TREX_POOL_LEASE_TIMEOUT_MS`, default 30s) surface an error pointing you at
`TREX_POOL_SIZE` or a leaked session.

## Sessions and session-local state

A pool *session* leases one cloned engine connection for the lifetime of the
caller (a pgwire connection, an edge-function invocation, a CDC pipeline). For
the duration of that session the same underlying connection serves every
statement, so connection-local state — temp tables, `PREPARE`/`DECLARE`,
`ATTACH`, `SET`, `USE`, loaded extensions — behaves exactly as it would on a
plain Postgres connection.

When the session ends, its connection is reset before another session gets it:
the current database and search path, session settings, variables, prepared
statements and temporary objects. Attached databases, global settings and
loaded extensions belong to the engine and stay.

To keep this cheap, the pool tracks a per-session **dirty** flag. A coarse
keyword check (`sql_may_dirty_session` in `plugins/pool/src/session_reset.rs`)
marks a session dirty whenever a statement *might* leave state behind
(`TEMP`, `PREPARE`, `DECLARE`, `ATTACH`, `SET`, `USE`, `PRAGMA`, `LOAD`, …).
Only dirty sessions pay for the reset; a clean session only gets a `ROLLBACK`,
so the common read/`BEGIN`/`INSERT`/`COMMIT` hot path skips it. A connection
whose reset fails is set aside and retried when the pool runs out of
connections. Concurrency between
sessions is whatever the engine itself provides for separate connections to
one database — the pool adds no write serialization of its own.

This is invisible to the client. `psql` and JDBC see a normal Postgres session
with normal session semantics. The reason it's worth knowing: if you're
benchmarking pool sizing or debugging "why does my temp table disappear?", the
answer is in this session/dirty-cleanup model — and a session that is never
released (a leaked lease) permanently removes one connection from the pool.

### Data nodes and server nodes

Which backend a session uses depends on the node's entry in `SWARM_CONFIG`
(selected by `SWARM_NODE`). On a data node (`data_node: true`, the default,
and also when `SWARM_CONFIG` is unset) sessions lease local connections as
described above. On a node with `data_node: false` — the `trex-server` node of
the default compose stack — the pool has no local connections to hand out:
each session is opened on a data node through the `db` extension's remote
sessions over Arrow Flight, and statements and parameters are shipped there.
Opening a remote session retries for about five seconds while gossip
converges; until a data node has advertised its `flight` service, sessions
fail with an error saying so.

### HANA pushdown

The pool also offers each session statement to the `hana_scan` extension's
rewriter. When every table a read touches lives in one attached HANA catalog,
the statement runs on HANA as a single query instead of being scanned table by
table. `TREX_HANA_PUSHDOWN` controls this: `on` (default; falls back to normal
execution when the rewriter declines or the pushed query fails), `off`, or
`strict` (tests only — surfaces the decline or error). The
`trex_hana_pushdown_stats()` table function reports the counters.

### Default catalog

When the pool initializes, every connection in the pool inherits the engine's
default catalog. With the default compose stack that's `memory` (in-RAM); set
`DATABASE_PATH=/data/trex.db` to use a persistent file. Clients can switch
catalogs with `USE <db>` or `SET search_path` mid-session — those are
stateful, so they mark the session dirty (see above) and persist for the rest
of that session.

## Why `runtime` exists

The Trex Deno runtime is more than a stock Deno — it hosts the core server
itself plus the edge-function and plugin workers, and gives them engine access
and an in-process request bus:

- **Engine access**: every `new Trex.TrexDB(database)` in worker or core-server
  code opens its own pool session, and `execute()` runs on that session until
  `close()` returns the connection. Session-local state (an `ATTACH`, a temp
  table) therefore lives exactly as long as that `TrexDB` object's session — and
  a `TrexDB` that is never closed keeps its connection leased.
- **Inter-worker calls**: a worker can call another plugin function through
  the runtime's request bus (the `Trex` global's `tokioChannel` / `req`),
  addressed as `<plugin>/<function>` (e.g. `postgrest/functions`), without an
  HTTP round-trip. The
  core server listens on the bus (`Trex.createRequestListener`) and dispatches
  the message to the registered function handler, which runs the target
  worker. HTTP requests from clients take the ordinary Express route to the same
  handlers.

## What you might tune

- **`TREX_POOL_SIZE`** — number of connections in the pool (default 1024). Raise
  it if many concurrent sessions hold long leases.
- **`TREX_PG_CONNECTION_LIMIT`** — cap on real Postgres connections the DuckDB
  postgres extension opens per attached catalog (default 1024, extension default
  64). Must be `>=` `TREX_POOL_SIZE` and `<=` the Postgres server's `max_connections`,
  or sessions touching `_config.*` fail with "PostgresConnectionPool maximum
  connection count exceeded".
- **`TREX_POOL_LEASE_TIMEOUT_MS`** — how long a caller waits for a free
  connection before erroring out (default 30000). The error message points back
  at `TREX_POOL_SIZE` or a leaked/long-held session.

If you hit a wall on concurrency, check `trex_db_query_status()` for the
queued/running breakdown — admission control bites before pool exhaustion in
most realistic workloads.

## Next steps

- [SQL Reference → pgwire](../sql-reference/pgwire) covers the pool story
  from the client side, plus the supported wire types.
- [SQL Reference → etl](../sql-reference/etl) is a primary pool consumer for
  CDC pipelines.
- [Concepts → Query Pipeline](query-pipeline) shows where the pool sits in the
  end-to-end request path.
