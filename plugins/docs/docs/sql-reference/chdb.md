---
sidebar_position: 5
---

# chdb — Embedded ClickHouse

The `chdb` extension embeds [chDB](https://github.com/chdb-io/chdb)
(ClickHouse-as-a-library) inside the Trex process. It runs ClickHouse SQL
against a ClickHouse-format catalog and surfaces results back as Trex tables
— so you can mix ClickHouse-native features (Materialized Views,
`ReplacingMergeTree`, ClickHouse-flavored windowing, the very deep
analytics function library) into Trex queries without standing up a separate
ClickHouse server.

`chdb` ships in the full image (`ghcr.io/ohdsi/trexsql:latest`) only; the lean
`:prod` image leaves it and its ~700MB `libchdb.so` out.

## When to use it

- You have ClickHouse skills / queries / SQL snippets and want to keep them
  on a Trex deployment.
- You need a ClickHouse-specific feature DuckDB doesn't have — `Distributed`
  tables, `ReplicatedMergeTree`, ClickHouse JSON ops, etc.
- You're migrating from ClickHouse to Trex incrementally and want to keep
  read-only queries working during the transition.

If you only need to *query* an existing ClickHouse cluster, you don't need
this extension — use a ClickHouse JDBC client against the upstream cluster
directly. `chdb` is for embedding ClickHouse *into* Trex.

## How it works

```mermaid
flowchart LR
    Caller["SQL caller"]
    Caller -->|trex_chdb_execute| Exec["chDB session"]
    Caller -->|SELECT * FROM trex_chdb_scan| Scan["chDB session"]
    Exec --> ChStorage["/tmp/chdb_dml"]
    Scan --> ChStorage
```

Each call opens its own chDB session on the on-disk directory
`/tmp/chdb_dml` and runs the ClickHouse SQL it was given:

- `trex_chdb_execute(sql)` is a scalar for DDL/DML (and anything else). It
  returns chDB's text output, or `DML executed` when there is none.
- `trex_chdb_scan(sql)` (alias `trex_chdb_query`) is a table function that
  runs a ClickHouse query and returns its rows as a Trex table, so it can be
  joined, filtered or stored with `CREATE TABLE … AS SELECT * FROM
  trex_chdb_scan('…')`.

There is no result buffer shared between the two: pass the query you want
rows from to `trex_chdb_scan` itself.

:::warning Fixed working directory
In the current implementation, `trex_chdb_execute` and `trex_chdb_scan`
always operate against a fixed on-disk working directory, `/tmp/chdb_dml`,
regardless of any path you pass to `trex_chdb_start`. See
[Persistence](#persistence) below for the details.
:::

## Typical workflow

```sql
-- 1. Start chdb (optional for execute/scan, which open their own sessions
--    on /tmp/chdb_dml regardless of the path given here).
SELECT trex_chdb_start();

-- 2. Define a ClickHouse table
SELECT trex_chdb_execute(
  'CREATE TABLE events (
     ts DateTime,
     user_id UInt64,
     event String
   ) ENGINE = MergeTree ORDER BY (user_id, ts)'
);

-- 3. Bulk-load (e.g. from a Trex query)
COPY (SELECT * FROM memory.main.events_source)
  TO '/tmp/events.parquet' (FORMAT PARQUET);

SELECT trex_chdb_execute(
  'INSERT INTO events SELECT * FROM file(''/tmp/events.parquet'', ''Parquet'')'
);

-- 4. Run a ClickHouse-flavored aggregation and pull the rows into Trex
SELECT * FROM trex_chdb_scan(
  'SELECT user_id, count() AS n, anyLast(event) AS last_event
     FROM events
    GROUP BY user_id
    ORDER BY n DESC LIMIT 10'
);
```

## Functions

### `trex_chdb_start([path])`

Create the extension's global chDB session, optionally with `path` as its
data directory. An empty string is treated like no argument. Only the first
call creates the session; later calls keep the existing one.

| Parameter | Type | Description |
|-----------|------|-------------|
| path | VARCHAR | Optional. Data directory for the global session. |

**Returns:** VARCHAR — `Database started`, or `Error: ...`.

```sql
SELECT trex_chdb_start();
SELECT trex_chdb_start('/data/chdb');
```

:::caution Path not yet honored by execute/scan
The `path` you pass here is stored on the global session, but
`trex_chdb_execute` and `trex_chdb_scan` do **not** use it — they always
open their own session at the fixed directory `/tmp/chdb_dml`. As a result,
data written by `execute` and read by `scan` lives under `/tmp/chdb_dml`
irrespective of the start path. See [Persistence](#persistence).
:::

### `trex_chdb_stop()`

Returns the status string `Database stopped`. In the current
implementation this is effectively a no-op: it does **not** tear down the
global session, close anything, or delete on-disk data. Data under
`/tmp/chdb_dml` persists across `stop`/`start` cycles and process restarts
until you remove the directory yourself.

**Returns:** VARCHAR

```sql
SELECT trex_chdb_stop();
```

### `trex_chdb_execute(query)`

Execute ClickHouse SQL — DDL, DML, or any other statement (several
statements may be separated by `;`).

| Parameter | Type | Description |
|-----------|------|-------------|
| query | VARCHAR | ClickHouse SQL. |

**Returns:** VARCHAR — chDB's raw text output, `DML executed` when the
statement produced no output, or `Error: DML execution failed: ...`.

```sql
SELECT trex_chdb_execute('CREATE TABLE t (id UInt32) ENGINE = MergeTree ORDER BY id');
SELECT trex_chdb_execute('INSERT INTO t VALUES (1), (2), (3)');
```

### `trex_chdb_scan(query)` / `trex_chdb_query(query)`

Run a ClickHouse query and return its rows as a Trex table. The two names
are aliases.

| Parameter | Type | Description |
|-----------|------|-------------|
| query | VARCHAR | ClickHouse `SELECT` query. Must not be empty. |

**Returns:** TABLE — columns named after the query's result columns. Types
come from the ClickHouse result schema, mapped to BOOLEAN, INTEGER, DOUBLE,
DATE, TIMESTAMP or VARCHAR (every other type is returned as VARCHAR). Rows
are emitted in batches of `CHDB_BATCH_SIZE` (default 1024).

```sql
SELECT * FROM trex_chdb_scan('SELECT 1 AS a, 2 AS b');
SELECT * FROM trex_chdb_scan('SELECT version()');
SELECT * FROM trex_chdb_scan('SELECT * FROM t ORDER BY id');   -- → 1, 2, 3
```

## Persistence

The persistence model is simpler — and more fixed — than the `start(path)`
signature suggests:

- **`execute` and `scan` always use `/tmp/chdb_dml`.** Both
  `trex_chdb_execute` and `trex_chdb_scan` open their own chDB session
  against the hardcoded on-disk directory `/tmp/chdb_dml`. They do this
  regardless of whether you called `trex_chdb_start` at all, and regardless
  of the path you passed to it. There is no in-memory / ephemeral mode for
  these functions — they always hit disk.
- **The start path is recorded but unused by execute/scan.** A path passed
  to `trex_chdb_start(path)` is stored on the global session object, but the
  execute/scan code paths do not read it. This is the current behavior; the
  start path is not yet honored.
- **`stop` does not free data.** `trex_chdb_stop()` returns a status string
  without tearing down the session or deleting `/tmp/chdb_dml`. To reclaim
  the space, remove the directory at the OS level.

If you need a clean slate between runs, delete `/tmp/chdb_dml` yourself
before starting.

## Operational notes

- **Memory pressure.** chDB allocates separately from the Trex engine; large
  MergeTree tables count against process RSS, not Trex's normal
  memory accounting.
- **No CDC into chdb.** The `etl` extension replicates Postgres → Trex
  catalog. If you want continuous data into chDB tables, write a transform
  plugin or use ClickHouse's own table functions (e.g. `postgresql()`).
- **x86_64 builds only (packaging constraint).** The bundled chDB native
  library is fetched per-platform by `install_chdb.sh`, which has packages
  for linux x86_64 / linux aarch64 / macOS x86_64. There is no `target_arch`
  guard in the extension source; availability is a function of which
  `libchdb` package the build pulls in for your platform.

## Next steps

- [SQL Reference → etl](etl) — replicate Postgres into Trex (and from there
  optionally pivot into chDB tables).
- [Concepts → Query Pipeline](../concepts/query-pipeline) — how `chdb`
  scans interact with the rest of a query plan.
