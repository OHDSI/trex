---
sidebar_position: 6
---

# etl — PostgreSQL CDC Replication

The `etl` extension continuously replicates a Postgres database into the Trex
analytical engine. It reads Postgres' logical replication stream, converts each
INSERT/UPDATE/DELETE into Arrow batches, and applies them to mirrored Trex
tables in real time.

Use it when you want analytical queries over operational data **without** going
back to the OLTP Postgres on every read. A federated `ATTACH` (see
[hana](hana) / Postgres scanner) hits the source on each query; a CDC pipeline
maintains a local materialized copy that can serve queries from columnar
storage at sub-second latency.

## How it works

```mermaid
flowchart LR
    PG["Source PostgreSQL"]
    PG -->|pgoutput logical replication| Pipeline["etl pipeline<br/>(dedicated OS thread)"]
    Pipeline -->|Arrow batches| Engine["Trex Engine<br/>(mirrored tables)"]
    Engine --> Query["SELECT, JOIN, AGG..."]
```

Each pipeline runs on a dedicated OS thread with its own single-threaded
tokio runtime. That thread drives the replication state machine and writes
into the engine through `trex_pool_client` sessions — there is no external
scheduler or task queue involved. It uses Postgres' built-in logical
replication, so the source needs:

- `wal_level = logical` in `postgresql.conf`.
- A `REPLICATION` privilege for the connection user.
- A publication declaring which tables to replicate (`CREATE PUBLICATION
  trex_pub FOR TABLE …`). You name this publication in the connection string
  (`publication=trex_pub`); the pipeline does not create it for you.
- A primary key on every table you want replicated. A table without one is left
  out and named in the `error` column of `trex_etl_status()`; the other tables
  replicate normally. After adding a primary key, restart the pipeline.

Updates and deletes find their row by the primary key, or by the index named in
`REPLICA IDENTITY USING INDEX`. `REPLICA IDENTITY FULL` works too but is not
needed: with the default identity Postgres does not send large (TOASTed) column
values that an update left unchanged, and the pipeline keeps the target's value
for them.

## Replication modes

| Mode | What it does | When to use |
|------|--------------|-------------|
| `copy_and_cdc` | Bulk-copy current table contents, then switch to CDC streaming with no gap. **Default.** | Standing replication / initial bootstrap of a long-lived pipeline. |
| `cdc_only` | Skip the initial copy; tail the logical replication stream for INSERT/UPDATE/DELETE only. On the first start this begins with changes made from then on. | Attaching to an already-loaded target. |
| `copy_only` | Bulk-copy current table contents once. Running it again replaces the tables it created. | One-shot loads, dev/test. |

`copy_and_cdc` is the mode used when you call `trex_etl_start` without an
explicit mode argument.

The mode decides how a table *starts*. A pipeline that is started again continues
every table from its stored progress in both CDC modes.

## Stopping and restarting

Progress is stored in the Trex database, in the tables `_etl_pipelines`,
`_etl_table_states` and `_etl_target_tables`, in the same transaction as the
replicated rows. Starting a pipeline again under the same name therefore applies
the changes made in the meantime once, without copying again, also after a crash.

- **While a pipeline is stopped, its replication slot keeps WAL on the source.**
  To retire a pipeline, drop its slot: `SELECT
  pg_drop_replication_slot('supabase_etl_apply_<pipeline_id>')`, with the id from
  `_etl_pipelines`.
- **Names must be unique per source server.** The slot name is derived from the
  pipeline name, so two Trex instances that replicate from the same server need
  different pipeline names.
- **An interrupted copy starts again** and replaces the partial one.
- **In-memory databases lose their progress.** The next start under the same name
  drops the old slot and copies everything again.
- **Existing tables are not overwritten.** A copy only replaces tables the same
  pipeline created. If a target table exists otherwise, the pipeline goes to
  `error` and changes nothing.
- **Lost changes are reported.** If the slot was dropped, or the source removed WAL
  it still needed, the pipeline goes to `error` instead of leaving a gap. Restoring
  an older copy of the Trex database file is not detected; start over after that.

To start over, add `resync=true` to the connection string for one start. It drops
the stored progress and the slot, and in `copy_and_cdc` replaces the target tables,
including ones the pipeline did not create. Remove it afterwards, or every start
copies again. In `cdc_only` it keeps the target rows and continues with changes
made from then on.

### Upgrading from earlier versions

Earlier versions did not store progress, and all pipelines shared the slot
`supabase_etl_apply_1`.

- **Copy the tables again.** Their copies can contain duplicate or stale rows after
  a restart, and emptied values in large columns. The first start reports that the
  tables exist; start it once with `resync=true`.
- **The shared slot is dropped** by the first start of a pipeline if this database
  was used by an earlier version and the slot is inactive. Otherwise, for example
  with an in-memory database, the log names the slot. Check with `SELECT slot_name,
  active FROM pg_replication_slots` and drop it if nothing else uses it.

## Typical workflow

```sql
-- 1. On the source Postgres (one-time setup):
--      ALTER SYSTEM SET wal_level = logical;       -- requires restart
--      CREATE PUBLICATION trex_pub FOR ALL TABLES;
--      CREATE ROLE trex_repl WITH REPLICATION LOGIN PASSWORD '...';

-- 2. In Trex, start the pipeline. The connection string is a libpq
--    keyword string and must include publication= for cdc modes:
SELECT trex_etl_start(
  'orders_pipeline',
  'host=source-db port=5432 dbname=app user=trex_repl password=pass publication=trex_pub schema=public',
  'copy_and_cdc',
  1000,    -- batch size
  5000,    -- batch timeout (ms)
  10000,   -- retry delay (ms)
  5        -- max retries
);

-- 3. Verify it's running:
SELECT * FROM trex_etl_status();

-- 4. Query mirrored data:
SELECT customer_id, COUNT(*)
  FROM orders
 GROUP BY customer_id;

-- 5. Stop when done (e.g. before draining the source):
SELECT trex_etl_stop('orders_pipeline');
```

## Functions

### Connection string format

The `connection_string` is a **libpq keyword/value string**, not a
`postgres://` URL. Supported keys:

| Key | Required | Default | Description |
|-----|----------|---------|-------------|
| `host` | no | `localhost` | Source Postgres host. |
| `port` | no | `5432` | Source Postgres port. |
| `dbname` | no | `postgres` | Source database name. |
| `user` | no | `postgres` | Connection user (needs `REPLICATION`). |
| `password` | no | — | Connection password. |
| `publication` | **yes for `copy_and_cdc` / `cdc_only`** | — | Name of the Postgres publication to read. Optional for `copy_only`. |
| `schema` | no | `public` | Source schema to copy in `copy_only` mode. The CDC modes replicate the tables in the publication. |
| `resync` | no | `false` | `true` starts over; see [Stopping and restarting](#stopping-and-restarting). |

The CDC modes connect over TLS and verify the server certificate. Put the PEM bundle
of a private CA at `/etc/trexsql/etl_pg_ca.pem`, or set `TREX_ETL_PG_CA_FILE` to its
path.

```
host=source-db port=5432 dbname=app user=trex_repl password=pass publication=trex_pub schema=public
```

Omitting `publication=` in a cdc mode fails with
`connection string must include 'publication=<name>'`.

### `trex_etl_start(name, connection_string, ...)`

Start a replication pipeline. Picked by argument count:

**Minimal** (2 args) — defaults to `copy_and_cdc` mode and default params
(batch size 1000, 5s timeout, 10s retry, 5 retries):

```sql
SELECT trex_etl_start(
  'my_pipeline',
  'host=host port=5432 dbname=db user=u password=p publication=trex_pub'
);
```

**With mode** (3 args):

```sql
SELECT trex_etl_start('my_pipeline', 'host=… publication=trex_pub', 'cdc_only');
```

**Legacy params, no mode** (6 args) — defaults to `copy_and_cdc` mode,
params from the four trailing integers:

```sql
SELECT trex_etl_start('my_pipeline', 'host=… publication=trex_pub', 1000, 5000, 10000, 5);
```

**Full configuration** (7 args) — mode plus params:

```sql
SELECT trex_etl_start(
  'my_pipeline',
  'host=host port=5432 dbname=db user=u password=p publication=trex_pub',
  'copy_and_cdc',
  1000, 5000, 10000, 5
);
```

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| name | VARCHAR | — | Pipeline name. Registry key; also the `__etl_<name>` ATTACH alias used internally (dashes become underscores). |
| connection_string | VARCHAR | — | libpq keyword string (see above). |
| mode | VARCHAR | `copy_and_cdc` | `copy_and_cdc`, `cdc_only`, or `copy_only`. |
| batch_size | INTEGER | 1000 | Rows per Arrow batch flushed to the engine. |
| batch_timeout | INTEGER | 5000 | Maximum ms to wait before flushing a partial batch. |
| retry_delay | INTEGER | 10000 | Delay (ms) between retry attempts on connection failure. |
| retry_max | INTEGER | 5 | Maximum retry attempts before the pipeline goes to `error` state. |

**Returns:** VARCHAR — `Pipeline '<name>' started` (`... started (copy_only)`
for `copy_only`). An unknown mode, a non-positive `batch_size` /
`batch_timeout`, a negative retry value, or a name already in use raises an
error.

Tuning: bigger `batch_size` improves throughput but increases peak memory and
end-to-end latency. `batch_timeout` is the *maximum* a row sits in the buffer
before being applied — set it to your latency target.

### `trex_etl_stop(name)`

Stop a running pipeline, identified by its registry `name`.

**Returns:** VARCHAR — `Pipeline '<name>' stopped`; an unknown name raises
`Pipeline '<name>' not found`.

```sql
SELECT trex_etl_stop('my_pipeline');
```

### `trex_etl_status()`

Show every pipeline known to this node.

**Returns:** TABLE (all columns VARCHAR)

| Column | Description |
|--------|-------------|
| name | Pipeline name. |
| state | One of `starting`, `snapshotting`, `streaming`, `stopping`, `stopped`, `error`. |
| mode | The mode the pipeline was started with. |
| connection | Connection string (password redacted). |
| publication | The Postgres publication being read. |
| snapshot | The boolean `snapshot_enabled`, rendered as `"true"`/`"false"` — i.e. whether this mode performs the initial copy (`true` for `copy_and_cdc` / `copy_only`). Not an LSN. |
| rows_replicated | Rows inserted, updated or deleted in Trex since the pipeline was started. |
| last_activity | Last time a batch was flushed (epoch seconds). |
| error | Last error if state is `error`. In other states, a table that is not being replicated and why. |

```sql
SELECT name, state, rows_replicated, last_activity, error
  FROM trex_etl_status();
```

## Operational notes

- **Replication slots accumulate WAL on the source** until the pipeline reads
  them. A stopped or stuck pipeline can fill the source's disk — set up
  alerting on `pg_replication_slots.confirmed_flush_lsn` lag.
- **Schema changes are not replicated.** The pipeline reads data, not DDL. After
  an `ALTER TABLE` that changes columns, the table stops replicating and is named
  in the `error` column. Restart the pipeline in `copy_and_cdc` mode to copy that
  table again with its new structure.
- **Each pipeline name is unique.** The name is the key in the in-memory
  pipeline registry; starting a second pipeline with a name already in use is
  rejected.
- **Dedicated thread, not a shared scheduler.** Each pipeline runs on its own
  OS thread with a private tokio runtime, writing into the engine via
  `trex_pool_client` sessions. A single Trex node can host many pipelines this
  way; there is no external orchestrator. (The separate `plugins/bao` is a
  Clojure datamart application, unrelated to ETL scheduling.)

## Next steps

- [SQL Reference → db](db) — distributing replicated tables across cluster
  nodes via `trex_db_partition_table`.
- [Quickstart: Federate a Postgres database](../quickstarts/federate-postgres)
  — when you don't need replication and a live federated query suffices.
