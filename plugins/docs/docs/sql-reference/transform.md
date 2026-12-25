---
sidebar_position: 11
---

# transform — SQL Transformation Models

The `transform` extension implements a dbt-style workflow for SQL models,
seeds, tests, and freshness checks against Trex catalogs. If you've used dbt
or SQLMesh, the mental model is the same: SQL files declare derived datasets,
the runner figures out the dependency graph, and `run` materializes them in
topological order.

Use it when you want repeatable, version-controlled data transformations
inside Trex — without the overhead of running a separate dbt process. Pair
with the `transform` *plugin type* (see [Plugins → Transform
Plugins](../plugins/transform-plugins)) to expose model results as HTTP
endpoints automatically.

## How it works

```mermaid
flowchart LR
    Files["project/<br/>├── project.yml<br/>├── models/*.sql + *.yml<br/>├── seeds/*.csv<br/>└── tests/*.sql"]
    Files -->|trex_transform_compile| Plan["Compiled DAG<br/>(model name, deps, order)"]
    Plan -->|trex_transform_run| Materialized["Materialized tables<br/>in dest_schema"]
    Plan -->|trex_transform_test| TestResults["Test results"]
    Materialized -->|trex_transform_freshness| Freshness["Freshness report"]
```

A model is a plain SQL `SELECT` in `models/` (subdirectories are scanned too);
the file name without `.sql` is the model name. There is no templating:
dependencies are found by parsing the SQL, so a model refers to another model
or a seed simply by its name, and the runner rewrites those references to
`dest_schema`. Tables listed under `source_tables` in `project.yml` are
rewritten to the `source_schema` you pass to `run` / `plan` / `test`.

Model settings live in an optional YAML file with the same name next to the
SQL file (`fct_orders.sql` + `fct_orders.yml`):

```sql
-- models/fct_orders.sql
SELECT
    o.id,
    o.order_number,
    o.amount,
    c.country_name
FROM stg_orders o
LEFT JOIN stg_countries c ON o.country_code = c.code
```

```yaml
# models/fct_orders.yml
materialized: table
endpoint:
  path: /orders
  roles: [analyst]
  formats: [json, csv]
columns:
  - name: id
    tests: [not_null, unique]
```

## Project layout

The functions take a `project_path` pointing at a directory laid out like:

```
project/
├── project.yml          # required
├── sources.yml          # optional, freshness checks
├── models/
│   ├── staging/
│   │   ├── stg_orders.sql
│   │   └── stg_orders.yml
│   └── marts/
│       └── fct_orders.sql
├── seeds/
│   └── countries.csv
└── tests/
    └── orders_not_empty.sql
```

`project.yml`:

```yaml
name: analytics          # required
models_path: models      # default
seeds_path: seeds        # default
tests_path: tests        # default
source_tables:           # names rewritten to source_schema
  - raw_orders
```

These functions also back the [transform plugin
type](../plugins/transform-plugins) — a plugin's `project/` directory is
discovered automatically and its models are exposed as HTTP endpoints.

## Typical workflow

```sql
-- 1. Inspect the DAG without running anything
SELECT name, materialized, dependencies, "order"
  FROM trex_transform_compile('/path/to/project')
 ORDER BY "order";

-- 2. Preview the next run
--    dest schema is positional; source_schema is an optional NAMED parameter
SELECT name, action, reason
  FROM trex_transform_plan(
    '/path/to/project',
    'analytics',                  -- dest schema (where models materialize)
    source_schema := 'main'       -- where source_tables resolve (optional)
  );

-- 3. Load seeds first (CSV → tables); run does not load them
SELECT name, action, rows
  FROM trex_transform_seed('/path/to/project', 'analytics');

-- 4. Materialize models
SELECT name, action, duration_ms
  FROM trex_transform_run(
    '/path/to/project', 'analytics', source_schema := 'main'
  );

-- 5. Run tests
SELECT name, status, rows_returned
  FROM trex_transform_test(
    '/path/to/project', 'analytics', source_schema := 'main'
  );

-- 6. Watch freshness in production
SELECT name, status, age_hours
  FROM trex_transform_freshness('/path/to/project', 'analytics')
 WHERE status != 'pass';
```

The same six operations are exposed via GraphQL queries and mutations (see
[APIs → GraphQL](../apis/graphql)) so admin UIs and schedulers can drive
transforms without going through SQL directly.

## State and change detection

`run` and `seed` record what they deployed in a `_transform_state` table in
`dest_schema` (a checksum of each model's SQL and YAML, plus the incremental
watermark). On the next run a model is rebuilt only if it is new, its
checksum changed, or something upstream changed; otherwise it reports
`no_change`. Models that disappeared from the project are dropped. Append,
microbatch and snapshot models run every time, since they process new data.
Each model runs in its own transaction with its hooks; if one fails, the call
fails and that model is rolled back.

## Materializations

Set with `materialized:` in the model's YAML. The default is `view`.

| Materialization | What happens on run |
|-----------------|---------------------|
| `view` | `CREATE OR REPLACE VIEW dest.<name>` — query is executed on every read. |
| `table` | Drop and `CREATE TABLE dest.<name> AS …` — full rebuild. |
| `incremental` | First run creates the table; later runs apply `incremental_strategy` (below). |
| `snapshot` | Slowly-changing-dimension history: rows get `_snapshot_valid_from`, `_snapshot_valid_to` and `_snapshot_hash`; changed rows are closed and new versions inserted. Requires `unique_key`, plus `updated_at` (`strategy: timestamp`, the default) or `check_cols` (`strategy: check`). |
| `ephemeral` | Inlined into downstream models; never materialized. |

### Incremental strategies

| `incremental_strategy` | Behaviour | Required keys |
|------------------------|-----------|---------------|
| `delete_insert` (default) | Delete rows whose `unique_key` matches the new rows, then insert. Without `unique_key`, rebuilds the table. | — |
| `append` | Insert the query result. | — |
| `merge` | Upsert on `unique_key`; limit updated columns with `merge_update_columns` or `merge_exclude_columns`. | `unique_key` |
| `microbatch` | Process time batches of `batch_size` (`hour`, `day`, `month`) on the `updated_at` column, re-processing `lookback` batches. | `updated_at`, `batch_size` |

`unique_key` may be a column name or a list of columns. To filter only on
incremental runs, wrap a block in markers; `__this__` becomes the model's
own table:

```sql
SELECT * FROM raw_events
-- __is_incremental__
WHERE id > (SELECT MAX(id) FROM __this__)
-- __end_incremental__
```

The block is dropped on the first run (when the table is created).

### Hooks

`pre_hooks` and `post_hooks` are lists of SQL statements run before and after
the model, inside its transaction. `{{this}}` in a hook is replaced by the
model's table.

## Functions

### `trex_transform_compile(project_path)`

Parse and resolve every model and seed in a project. Returns the
dependency-ordered list without executing any SQL.

| Parameter | Type | Description |
|-----------|------|-------------|
| project_path | VARCHAR | Filesystem path to the project root. |

**Returns:** TABLE

| Column | Type | Description |
|--------|------|-------------|
| name | VARCHAR | Model or seed name. |
| materialized | VARCHAR | `view`, `table`, `incremental`, `snapshot`, `ephemeral`, or `seed`. |
| dependencies | VARCHAR | Comma-separated upstream model / seed names. |
| order | INTEGER | Topological execution order. |
| status | VARCHAR | `ok` or `error`. |
| message | VARCHAR | Error string, if any. |
| endpoint_path | VARCHAR | `endpoint.path` from the model YAML — the relative HTTP path under `${PLUGINS_BASE_PATH}/transform/<plugin>`. |
| endpoint_roles | VARCHAR | Comma-separated `endpoint.roles`. |
| endpoint_formats | VARCHAR | Comma-separated `endpoint.formats` (default `json,csv,arrow`). |

```sql
SELECT * FROM trex_transform_compile('/usr/src/plugins/@trex/analytics/project');
```

### `trex_transform_plan(project_path, dest_schema [, source_schema := ...])`

Compare the project against the deployed state in `dest_schema` and report
what `trex_transform_run` would change. Useful as a dry-run (it only creates
the schema and state table if missing).

| Parameter | Type | Description |
|-----------|------|-------------|
| project_path | VARCHAR | Project root. |
| dest_schema | VARCHAR | Schema where models are materialized. |
| source_schema | VARCHAR | Optional **named** parameter. Schema for `source_tables`. Pass as `source_schema := 'main'`. |

**Returns:** TABLE

| Column | Type | Description |
|--------|------|-------------|
| name | VARCHAR | Model name. |
| action | VARCHAR | `create`, `update`, `no_change`, or `drop`. |
| materialized | VARCHAR | Materialization strategy. |
| reason | VARCHAR | `new model`, `model changed`, `dependency changed`, `model removed from project`, or empty. |

```sql
SELECT * FROM trex_transform_plan(
  '/usr/src/plugins/@trex/analytics/project',
  'analytics',
  source_schema := 'main'
);
```

### `trex_transform_run(project_path, dest_schema [, source_schema := ...])`

Execute every changed model in topological order against `dest_schema`.

| Parameter | Type | Description |
|-----------|------|-------------|
| project_path | VARCHAR | Project root. |
| dest_schema | VARCHAR | Destination schema (created if missing). |
| source_schema | VARCHAR | Optional **named** parameter. Schema for `source_tables`. Pass as `source_schema := 'main'`. |

**Returns:** TABLE

| Column | Type | Description |
|--------|------|-------------|
| name | VARCHAR | Model name. |
| action | VARCHAR | `create`, `update`, `no_change`, or `drop`. |
| materialized | VARCHAR | Materialization strategy. |
| duration_ms | BIGINT | Wall-clock execution time. |
| message | VARCHAR | Status / error string. |

```sql
SELECT * FROM trex_transform_run(
  '/usr/src/plugins/@trex/analytics/project',
  'analytics',
  source_schema := 'main'
);
```

### `trex_transform_seed(project_path, dest_schema)`

Load every CSV in the seeds directory into `dest_schema` as a table
(`CREATE OR REPLACE TABLE … AS SELECT * FROM read_csv_auto(...)`). Seeds whose
file is unchanged since the last load are skipped.

| Parameter | Type | Description |
|-----------|------|-------------|
| project_path | VARCHAR | Project root. |
| dest_schema | VARCHAR | Destination schema (created if missing). |

**Returns:** TABLE

| Column | Type | Description |
|--------|------|-------------|
| name | VARCHAR | Seed name (filename without `.csv`). |
| action | VARCHAR | `create`, `update`, `no_change`, or `error`. |
| rows | VARCHAR | Rows loaded. |
| message | VARCHAR | Status / error string. |

### `trex_transform_test(project_path, dest_schema [, source_schema := ...])`

Run the tests. Two kinds are supported:

- every `.sql` file in the tests directory — a query that should return zero
  rows; any returned rows are failures;
- column tests declared in model YAML (`columns: [{name, tests}]`), where the
  test is `not_null` or `unique`. They are named
  `<model>_<column>_<test>`.

`source_schema` is an optional **named** parameter (`source_schema := 'main'`).

**Returns:** TABLE

| Column | Type | Description |
|--------|------|-------------|
| name | VARCHAR | Test name. |
| status | VARCHAR | `pass`, `fail`, or `error`. |
| rows_returned | VARCHAR | Rows returned by the test query (0 = pass). |
| message | VARCHAR | Status / error string. |

### `trex_transform_freshness(project_path, dest_schema)`

Check the sources declared in `sources.yml`: for each, take
`MAX(loaded_at_field)` from the table of that name in `dest_schema` and compare
its age to `warn_after` / `error_after` (`period` is `minute`, `hour` or
`day`).

```yaml
# sources.yml
sources:
  - name: raw_users
    loaded_at_field: updated_at
    warn_after: { count: 1, period: hour }
    error_after: { count: 24, period: hour }
```

**Returns:** TABLE

| Column | Type | Description |
|--------|------|-------------|
| name | VARCHAR | Source name. |
| status | VARCHAR | `pass`, `warn`, or `error` (also `error` when the table is empty or cannot be queried). |
| max_loaded_at | VARCHAR | Most recent `loaded_at_field` value. |
| age_hours | DOUBLE | Hours since `max_loaded_at`. |
| warn_after | VARCHAR | Configured warning threshold. |
| error_after | VARCHAR | Configured error threshold. |
