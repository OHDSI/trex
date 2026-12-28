---
sidebar_position: 3
---

# hana — SAP HANA Federation

The `hana` extension reads from (and writes to) SAP HANA databases. Two
modes:

- **One-shot scan**: hand it a query + a connection URL, get a table back.
  Good for ad-hoc joins with Trex-resident data.
- **Attach**: register a HANA schema as a Trex catalog so its tables show up
  as virtual tables you can query natively. Better for repeated access — no
  re-handshake per query.

## Why HANA federation matters

In healthcare and OHDSI deployments, OMOP CDM data often lives in SAP HANA.
Pulling those tables across a network on every analytical query is slow.
With `ATTACH ... (TYPE hana)`, HANA schemas and tables become a Trex
catalog you can query and join with local Trex data in plain SQL. A read
of the tables of one attached HANA catalog runs on HANA as one statement
(see [Query pushdown](#query-pushdown)), and for anything else you can still
send HANA SQL yourself with `trex_hana_scan`.

## Connection URLs

`hana` uses the SAP HANA Cloud `hdbsqls://` URL scheme with TLS:

```
hdbsqls://USER:PASS@HOST:39015/HDB
hdbsqls://USER:PASS@HOST:39015/HDB?insecure_omit_server_certificate_check
```

The `insecure_omit_server_certificate_check` query parameter disables TLS
verification (acceptable for local Express containers; not for production).
For real HANA Cloud, configure the trust store via standard SAP HANA client
mechanisms.

:::note Non-TLS scheme
The plain `hdbsql://` scheme (no `s`, no TLS) is also accepted. It connects
without encryption and is convenient for local HANA Express containers. Use
`hdbsqls://` for anything over an untrusted network.

```
hdbsql://USER:PASS@HOST:39015/HDB
```
:::

## Typical workflow

```sql
-- One-off: pull a single result set
SELECT * FROM trex_hana_scan(
  'SELECT person_id, year_of_birth FROM CDM.PERSON WHERE gender_concept_id = 8507',
  'hdbsqls://user:pass@hana:39015/HDB?insecure_omit_server_certificate_check'
);

-- Persistent: attach HANA as a catalog, then query naturally
ATTACH 'hdbsqls://user:pass@hana:39015/HDB?insecure_omit_server_certificate_check'
  AS omop (TYPE hana, SCHEMA 'CDM');

-- Tables appear as omop.CDM.<table>, or omop.<table> for the SCHEMA option
SELECT person_id, COUNT(*) AS observation_count
  FROM omop.OBSERVATION
 GROUP BY person_id
 LIMIT 10;

-- Detach when done
DETACH omop;
```

## Attaching HANA

```sql
ATTACH '<hdbsql(s) url>' AS <name> (TYPE hana [, SCHEMA '<schema>'] [, WRITABLE true] [, SECRET '<secret>']);
ATTACH 'hana:<hdbsql(s) url>' AS <name>;   -- the hana: prefix selects the type too
```

`duckdb_databases()` shows every SQL user the path (and options) of each
attached database, so a URL with a password in it is readable by anyone who
can run SQL. Keep the password in a secret instead:

```sql
SELECT * FROM trex_hana_create_secret('h_secret', url = 'hdbsqls://USER:PASSWORD@hana:39015/HDB');
ATTACH 'hdbsqls://USER@hana:39015/HDB' AS h (TYPE hana, SECRET 'h_secret');
```

The ATTACH path must be the secret's URL without its password, so a secret
only ever connects to the system it was created for.

ATTACH connects once, so a bad URL or bad credentials fail the ATTACH
itself. The attached database is a catalog of HANA's schemas and tables,
read-only unless attached with `WRITABLE true` (see
[Writing to HANA](#writing-to-hana)):

- **Schemas** are the HANA schemas you have privileges on (`SYS.SCHEMAS`).
- **Tables** are the tables and views of each schema (`SYS.TABLES`,
  `SYS.VIEWS`). Names match case-insensitively.
- **`SCHEMA` option**: the schema that `<name>.<table>` and `USE <name>`
  resolve to. Without it, two-part names look for a `main` schema.
- Schemas and tables are listed lazily and cached until `DETACH`; detach and
  attach again to see new HANA tables.
- Each table is read through `trex_hana_scan('SELECT * FROM "S"."T"', url)`.
  The scan selects only the columns the query reads and sends HANA the
  filters it can express exactly. When such a table is joined with a
  smaller input, the scan also sends HANA the join keys the smaller side
  produced (their list, up to 1000 keys, or their range), so HANA returns
  only rows that can match instead of the whole table. Only filters on
  BOOLEAN, integer, DOUBLE and character columns reach HANA; the others
  stay in Trex.
- **Columns** come from HANA's catalog (`SYS.TABLE_COLUMNS`,
  `SYS.VIEW_COLUMNS`), read with one query per schema and reused for 60
  seconds, so listing a whole schema (e.g. `SHOW ALL TABLES`,
  `information_schema.tables`) costs one round trip per schema rather than one
  per table. A table created in HANA after its schema was read is found by
  reading the schema again. A table's columns are fixed when it is first used
  and kept until `DETACH`.
- **Row counts** (`SYS.M_TABLES.RECORD_COUNT`) are read with the columns, one
  query per schema, and given to the optimizer as each table's estimated row
  count (`EXPLAIN` shows `~<n> rows` on the scan), so it can pick the smaller
  side of a join as the hash table. `M_TABLES` shows a user the tables they
  hold a privilege on. Views, tables whose count cannot be read, and a schema
  whose `M_TABLES` query fails get no estimate; reads are not affected. Set
  `TREX_HANA_CARDINALITY=off` to leave the estimates out (see
  [`TREX_HANA_CARDINALITY`](#trex_hana_cardinality)).
- A table whose columns cannot be read from the catalog (no privilege on the
  `SYS` views, a server older than data format version 8) or whose column
  types cannot be mapped with certainty (spatial types, `BINTEXT`, arrays,
  user-defined types) falls back to probing the table with a `LIMIT 0` query
  on first use, as `trex_hana_scan` does; it shows up in listings as that
  probe binds it.
- A table you cannot select from now appears in listings with its catalog
  columns, and fails when queried.
- Without `WRITABLE true`, `INSERT` and `DELETE` fail with
  `Cannot modify HANA database: it was attached read-only (ATTACH ... (TYPE hana, WRITABLE true) to allow INSERT and DELETE)`.
  `UPDATE` and DDL (`CREATE`, `ALTER`, `DROP`) fail either way; use
  `trex_hana_execute` for those.

### Writing to HANA

```sql
ATTACH 'hdbsqls://user:pass@hana:39015/HDB' AS h (TYPE hana, SCHEMA 'APP', WRITABLE true);

INSERT INTO h.ITEMS VALUES (1, 'first', 1.50, '2024-01-15');
INSERT INTO h.ITEMS SELECT * FROM local_items;
DELETE FROM h.ITEMS WHERE ID = 2;                -- returns the number of rows deleted
DELETE FROM h.ITEMS WHERE CREATED < '2024-01-01' AND NOTE IS NULL;
```

`WRITABLE` (`true` or `false`, default `false`) allows `INSERT` and `DELETE`
against the attached tables. It needs an engine whose storage extension API
supports writes; on an older engine, `WRITABLE true` fails the ATTACH and the
catalog stays read-only. `COPY <table> FROM ...` into an attached table is an
`INSERT` and behaves like one.

HANA databases that trex attaches for its data sources are read-only unless
the server runs with
[`TREX_HANA_WRITABLE=true`](../deployment/environment#core-server), which
attaches every one of them with `WRITABLE true`.

- **INSERT** runs on its own HANA connection as one HANA transaction, which
  commits when the statement succeeds and rolls back when it fails, so a
  failed INSERT leaves no rows behind. If the connection is lost before HANA
  confirms the commit, the INSERT fails, although HANA may still have
  committed the rows.
- **Every column is written.** Columns the INSERT does not name are written as
  NULL, not with their HANA default. An INSERT into a table with an identity
  column (`GENERATED ... AS IDENTITY`) or a `NOT NULL` column with a default
  therefore fails unless it names that column with a value, and nullable
  columns with a default (such as `DEFAULT CURRENT_UTCTIMESTAMP`) get NULL.
- **Values** arrive with the types the table is read with:
  - HANA date and time columns take text HANA can parse (`'2024-01-15'`,
    `'2024-01-15 12:34:56.789'`).
  - DECIMAL columns are read and written as DOUBLE, so digits beyond a
    DOUBLE's precision are not kept.
  - TINYINT columns are read as SMALLINT; a value outside 0 to 255 is left to
    HANA, which rejects it.
  - NaN and infinite floating-point values are rejected for every column.
- **DELETE** sends its `WHERE` clause to HANA as SQL and commits right away.
  The clause may use comparisons (`=`, `<>`, `<`, `<=`, `>`, `>=`),
  `BETWEEN`, `IN` lists, `IS [NOT] NULL` and boolean columns, combined with
  `AND`, `OR` and `NOT`. Their operands are columns of the table or
  constants (prepared-statement parameters count as constants). DECIMAL,
  REAL and DOUBLE columns can be compared with whole-number constants only,
  up to 2^53 in magnitude: `AMOUNT = 5`, `AMOUNT = 5.0` and
  `AMOUNT IN (1, 2, 3)` work, `AMOUNT = 1.5` fails before anything is
  deleted. HANA's own numeric semantics decide the comparison. A `WHERE`
  clause with a function call on a column, a subquery, a cast other than a
  numeric widening, a `USING` join or a `RETURNING` clause fails before
  anything is deleted. HANA evaluates the clause, so its collation and type
  conversions decide which rows match. `DELETE` without `WHERE` deletes every
  row.
- **Names that differ only by case are refused.** Trex matches table and
  schema names ignoring case and keeps one spelling of each, so when HANA has
  two schemas, or two tables or views in one schema, whose names differ only
  by case (such as `"cohort_x"` and `"COHORT_X"`), a write could reach the
  wrong one. Before each `INSERT` and `DELETE` the plugin looks the name up on
  HANA and refuses the write when another spelling exists, with an error that
  names the colliding objects. Rename one of them, or write with
  `trex_hana_execute`.
- **Views are not written to.** `INSERT` and `DELETE` against a HANA view
  fail.
- **Not supported**: `UPDATE`, `MERGE`, `RETURNING`, `ON CONFLICT`, and DDL
  (`CREATE TABLE`, `CREATE TABLE AS`, `ALTER`, `DROP`) fail with an error.
- **No transactions across statements**: each statement commits on HANA on
  its own. `ROLLBACK` of a Trex transaction does not undo INSERTs or DELETEs
  that already ran against HANA.

## Functions

### `trex_hana_scan(query, url [, session_id] [, cardinality])`

Run a SQL query against HANA and return the results as a Trex table.
Without `session_id`, connections are one-shot. Supplying one reuses that
session's HANA connection, so session-local state survives between statements:
`#temp` tables and session variables set with `SET '<VAR>' = '<value>'`.

| Parameter | Type | Description |
|-----------|------|-------------|
| query | VARCHAR | SAP HANA SQL. The remote side parses it, so use HANA syntax. |
| url | VARCHAR | `hdbsqls://...` connection URL. |
| session_id | VARCHAR | Optional named parameter identifying a pooled HANA session: a positive integer as text (`'0'`, empty or non-numeric means no session). |
| cardinality | integer | Optional named parameter: the row count the optimizer assumes for the result. An attached catalog sets it to the table's row count. Ignored when `TREX_HANA_CARDINALITY=off`. |

**Returns:** TABLE (dynamic columns from the query schema).

```sql
SELECT * FROM trex_hana_scan(
  'SELECT TOP 10 * FROM PATIENTS',
  'hdbsqls://user:pass@hana:39015/HDB?insecure_omit_server_certificate_check'
);
```

`hana_scan` (deprecated) and `trex_hana_query` are aliases — same function,
three names.

A scan fails once it has read more than `HANA_MAX_ROWS` rows (default
10,000,000); add a `LIMIT` or raise the variable. Rows are fetched in batches
of `HANA_BATCH_SIZE` (default 1024, 1 to 10000) and a failed connection is
retried `HANA_MAX_RETRIES` times (default 3).

### `trex_hana_create_secret(name, url = ...)`

Keep a HANA connection URL, credentials included, under `name` for
`ATTACH ... (TYPE hana, SECRET '<name>')`. Returns one row with the name.
Secrets live in the server process only, are never returned by any function,
match by name case-insensitively, and are replaced by a later call with the
same name (a database already attached keeps the URL it was attached with).

| Parameter | Type | Description |
|-----------|------|-------------|
| name | VARCHAR | The secret's name. |
| url | VARCHAR | Named parameter: the `hdbsql(s)://USER:PASSWORD@host:port/DB[?...]` URL. |

### `trex_hana_catalog_query(catalog, query)`

Run one HANA read statement verbatim on the HANA system an attached catalog
points to, so filters, joins, sorting and limits run on HANA instead of over
full table scans. Like `trex_hana_scan_attached`, the connection URL comes
from the `ATTACH`, so no credentials appear in the SQL text. The catalog name
matches case-insensitively.

| Parameter | Type | Description |
|-----------|------|-------------|
| catalog | VARCHAR | The name of an attached HANA database. |
| query | VARCHAR | One HANA `SELECT` or `WITH` query, in HANA syntax. Anything else (DML, several statements) fails with `... runs a single SELECT or WITH query`. |

**Returns:** TABLE (dynamic columns from the query schema).

```sql
ATTACH 'hdbsqls://user:pass@hana:39015/HDB' AS hq (TYPE hana);
SELECT * FROM trex_hana_catalog_query('hq', 'SELECT TOP 1 ID, NAME FROM "CDM"."T1" ORDER BY ID');
```

### `trex_hana_scan_attached(alias, hana_sql [, session_id] [, params])`

Run one HANA read statement on the HANA database attached as `alias`, without
putting its credentials in the SQL text. The connection URL comes from the
`ATTACH`. Rows are read as `trex_hana_scan` reads them. The pool's query
pushdown runs pushed statements through it.

| Parameter | Type | Description |
|-----------|------|-------------|
| alias | VARCHAR | The name of an attached HANA database (`ATTACH ... AS <alias> (TYPE hana)`). |
| hana_sql | VARCHAR | One HANA `SELECT` or `WITH` query, in HANA syntax. Anything else is an error. |
| session_id | VARCHAR | Optional named parameter, as in `trex_hana_scan`. |
| params | VARCHAR | Optional named parameter, set by the query pushdown: the token of the parameter values it keeps for `hana_sql`'s `?`. |

**Returns:** TABLE (dynamic columns from the query schema).

```sql
ATTACH 'hdbsqls://user:pass@hana:39015/HDB' AS h (TYPE hana);
SELECT * FROM trex_hana_scan_attached('h', 'SELECT COUNT(*) AS N FROM "CDM"."PERSON"');
```

An alias that is not attached, or no longer attached, is an error that names
only the alias.

### `trex_hana_execute(connection_string, sql_statement [, session_id])`

Execute a HANA DDL/DML statement that doesn't return a result set —
`CREATE`, `INSERT`, `UPDATE`, `DELETE`, `CALL`. For `SELECT`, use
`trex_hana_scan` instead. `session_id` is the optional positional third
argument and has the same pooling behavior as in `trex_hana_scan`.

| Parameter | Type | Description |
|-----------|------|-------------|
| connection_string | VARCHAR | HANA connection URL. |
| sql_statement | VARCHAR | HANA statement to run. |
| session_id | VARCHAR | Optional. Pooled session id, as in `trex_hana_scan`. |

**Returns:** VARCHAR — `<n> statement(s) executed`.

```sql
SELECT trex_hana_execute(
  'hdbsqls://user:pass@hana:39015/HDB',
  'CREATE TABLE TEST (id INTEGER, name NVARCHAR(100))'
);
```

### Session variables

HANA session variables are set with HANA's own statement, so any variable works
— there is no fixed list:

```sql
SELECT trex_hana_execute(
  'hdbsqls://user:pass@hana:39015/HDB',
  'SET ''APPLICATION'' = ''d2e-WIZARD_cross-sectional-demographics''',
  '42'
);
```

Read them back with `SESSION_CONTEXT`:

```sql
SELECT * FROM trex_hana_scan(
  'SELECT SESSION_CONTEXT(''APPLICATION'') AS application FROM DUMMY',
  'hdbsqls://user:pass@hana:39015/HDB',
  session_id = '42'
);
```

A variable lives as long as the session's pooled HANA connection, so both
statements must pass the same `session_id`. Over pgwire the session id is
supplied automatically and `SET '<VAR>' = '<value>'` is forwarded to HANA, so a
client can issue it as an ordinary statement. Clear one with `UNSET '<VAR>'`.

A pooled connection is closed when its session ends, and as a backstop once it
has been idle longer than `HANA_SESSION_IDLE_TTL_SECS` (default 600).

### `trex_hana_evict_session(session_id)`

Close every pooled HANA connection of a session now, discarding its `#temp`
tables and session variables. The pgwire layer calls it when a client
disconnects; call it yourself when you drive sessions from SQL.

| Parameter | Type | Description |
|-----------|------|-------------|
| session_id | VARCHAR | The session id passed to `trex_hana_scan` / `trex_hana_execute`. |

**Returns:** VARCHAR — `evicted <n>` (the number of connections closed).

```sql
SELECT trex_hana_evict_session('42');
```

### `trex_hana_materialize_cohort(connection_string, source_sql, source_params_json, results_schema, cohort_definition_id, session_vars_json)`

Materialize an OHDSI cohort directly inside HANA. Runs `source_sql` on HANA,
then batch-inserts the resulting subjects into the `COHORT` table of
`results_schema` on the same HANA server — the data never leaves HANA. Use it
to write cohorts back to a HANA results schema without round-tripping rows
through Trex.

| Parameter | Type | Description |
|-----------|------|-------------|
| connection_string | VARCHAR | HANA connection URL. |
| source_sql | VARCHAR | Query producing the cohort. Must yield `SUBJECT_ID`, `COHORT_START_DATE`, `COHORT_END_DATE` (case-insensitive). |
| source_params_json | VARCHAR | JSON array of bind parameters for `source_sql`. Empty array runs it as a plain query. |
| results_schema | VARCHAR | HANA schema containing the target `COHORT` table. Validated as a safe identifier. |
| cohort_definition_id | BIGINT | Value written to `COHORT_DEFINITION_ID` on every inserted row. |
| session_vars_json | VARCHAR | JSON object of HANA client-info session vars. `APPLICATION` and `APPLICATIONUSER` are recognized. |

**Returns:** BIGINT — the number of rows inserted.

```sql
SELECT trex_hana_materialize_cohort(
  'hdbsqls://user:pass@hana:39015/HDB',
  'SELECT person_id AS subject_id, start_date AS cohort_start_date, end_date AS cohort_end_date FROM CDM.MY_COHORT',
  '[]',
  'RESULTS',
  42,
  '{"APPLICATION": "trex"}'
);
```

Insert batching is tuned by `HANA_MATERIALIZE_BATCH_SIZE` (default 30000) and
`HANA_MATERIALIZE_FETCH_SIZE` (default 100000).

## Query pushdown

When the `pool` extension runs a statement, it offers it to `hana_scan` first.
A `SELECT` (or `WITH … SELECT`) outside an explicit transaction that reads only
tables of one attached HANA catalog, by their three-part names
(`<alias>.<schema>.<table>`), is translated to HANA SQL and runs on HANA as one
statement, through `trex_hana_scan_attached`. The result has the engine's own
column names and types. Anything that cannot be translated with a verified
result, or that fails on HANA, runs in the engine as before.

Parameters `$n` of type VARCHAR or an integer type are bound to the HANA
statement with exact types. Each execution's values are checked against the
translation; an execution whose values are not admitted (for example a
non-ASCII text compared under `upper`) runs in the engine and counts as
declined.

`TREX_HANA_PUSHDOWN` sets the mode, once per process:

| Value | Behaviour |
|---|---|
| `on` (default; also when unset) | Push down what can be pushed; everything else runs in the engine. |
| `off` | Never push down. |
| `strict` | Tests only: a statement that cannot be pushed down fails. |

Any other value turns pushdown off, with one warning.

`SELECT * FROM trex_hana_pushdown_stats()` (registered by the `pool`
extension) returns one row of process-wide
counters: `pushed`, `declined`, `fell_back`, `failed`, plus `mode` and
`rewriter_loaded`.

A pushed statement uses the HANA connection pooled for its pool session. That
connection is closed when the session ends, so pushdown leaves no HANA
connection open after a session. Logs name a decline's reason and a statement
hash, never the statement's text, its literals, parameter values or HANA's
error text.

See `plugins/hana/README.md` for what is pushed and what declines.

### `TREX_HANA_CARDINALITY`

Whether tables of an attached HANA catalog carry a row-count estimate, read
once per process:

| Value | Behaviour |
|---|---|
| `on` (default; also when unset) | Read `SYS.M_TABLES` row counts with each schema's columns and pass them to the scan. |
| `off` | No row-count query; every scan of an attached table is estimated as the engine's default. The `cardinality` argument of `trex_hana_scan` is ignored. |

Any other value turns the estimates off, with one warning.

## Operational notes

- **HANA Express in Docker** requires `vm.max_map_count >= 262144`:
  ```bash
  sudo sysctl -w vm.max_map_count=262144
  ```
- **Logging**: `HANA_LOG_LEVEL` (`ERROR`, `WARN`, `INFO` (default), `DEBUG`,
  `TRACE`) sets the extension's log verbosity.
- **Credentials in URLs are visible** in `duckdb_databases()` (the ATTACH
  path) when attached without `SECRET`; attach with a secret (see
  [Attaching HANA](#attaching-hana)). A URL passed to `trex_hana_scan` is part
  of the statement text.
- **No write replication.** This extension reads/writes to HANA on demand; it
  does not replicate HANA changes into Trex. For continuous data movement,
  build a `transform` pipeline that periodically `INSERT INTO local
  SELECT FROM hana_*`.

## Next steps

- [SQL Reference → etl](etl) — for Postgres CDC; HANA equivalent is on the
  roadmap.
- [Concepts → Query Pipeline](../concepts/query-pipeline) — how the planner
  decides what to push down.
- [Quickstart: Federate a Postgres database](../quickstarts/federate-postgres)
  — same pattern, different source.
