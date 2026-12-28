# hana_scan

Trex extension for SAP HANA: `trex_hana_scan` and `trex_hana_execute` for HANA SQL, `ATTACH '<url>' AS <alias>
(TYPE hana)` for an attached catalog, and the query pushdown rewriter that the pool extension uses. See
[SQL Reference → hana](../docs/docs/sql-reference/hana.md) for the functions and the attach options.

## Row-count estimates

An attached catalog reads each schema's table row counts (`SYS.M_TABLES.RECORD_COUNT`) together with its columns, one
query per schema, cached with them (60 s), and passes each table's count to its scan
(`trex_hana_scan(…, cardinality => n)`), which reports it to the optimizer as an estimate. Without it every HANA scan
is estimated at the engine's default, and a hash join may build its hash table on a table of millions of rows
instead of on the small side. Views and tables without a count get no estimate; a failed row-count query is logged
and leaves that schema without estimates. Pushed-down statements (`trex_hana_scan_attached`) run as one HANA
statement and carry none.

### `TREX_HANA_CARDINALITY`

Read once per process.

| Value | Behaviour |
|---|---|
| `on` (default; also when unset or blank) | Read the row counts and pass them to the scans. |
| `off` | No row-count query, no estimates; the `cardinality` argument of `trex_hana_scan` is ignored. |

Values are matched ignoring case and surrounding blanks. Any other value turns the estimates **off**, with one warning
per process naming the accepted values (`on | off`).

## Query pushdown

The pool extension (`trex_pool`) offers each statement its sessions run (pgwire and the runtime go through it) to
this extension's rewriter. When the statement reads only tables of one attached HANA catalog, the
rewriter translates it to one HANA statement (sqlrender-core, DuckDB → HANA) and the pool runs that statement on
HANA through `trex_hana_scan_attached`, instead of streaming the tables into the engine and joining there. The
result has the DuckDB path's column names and types: the pool takes them from `DESCRIBE` of the original statement
and casts to them.

### `TREX_HANA_PUSHDOWN`

Read once per process, when the pool runs its first statement; changing it later has no effect until restart.

| Value | Behaviour |
|---|---|
| `on` (default; also when unset or blank) | Push down what can be pushed. A declined statement, or a pushed statement that fails on HANA, runs on the DuckDB path as before. |
| `off` | Never offer a statement to the rewriter. Every statement runs on the DuckDB path. |
| `strict` | **Tests only.** A declined statement or a failed pushed statement returns an error instead of running on the DuckDB path, so a passing query is known to have run on HANA. Do not use it in production. |

Values are matched ignoring case and surrounding blanks. Any other value (a typo, `true`, `1`, …) turns pushdown
**off**, and the pool logs one warning per process naming the accepted values (`off | on | strict`).

A statement is a candidate (offered to the rewriter and counted) only when all of these hold:

- it starts as a query: `SELECT`, `WITH … SELECT` or DuckDB's `FROM`-first form;
- a HANA database is attached in this process (a lock-free check; with none attached nothing is parsed and no
  catalog is queried);
- its table names may reach an attached HANA catalog: a name qualified with an attached HANA alias, or one- or
  two-part names while the session's default database or `search_path` is a HANA catalog.

Any other statement (writes, DDL, `SET`, a query over local tables only) runs unchanged and uncounted in every mode,
`strict` included. Remaining conservative cases: while a HANA database is attached, a statement the translator's
DuckDB parser cannot parse is treated as a candidate (counted as declined under `on`, an error under `strict`).
Under `on`, a `hana_scan` without the rewriter (or not loaded) makes no statement a candidate; under `strict` every
query is then a candidate while a HANA catalog is attached, and fails.

### What is pushed down

A statement is pushed down only when all of these hold:

- It is a single `SELECT` or `WITH … SELECT` (one statement), outside an explicit transaction. Its parameters, if
  any, are `$n` of a type DuckDB binds to VARCHAR or an integer type (see Parameters below).
- Every table it reads belongs to the same attached HANA catalog and is written with three parts,
  `<alias>.<schema>.<table>`.
- No name in it may refer to a temporary table or view of the session.
- The translator has a verified HANA translation for every construct in it (joins, aggregates, window functions,
  subqueries in `FROM`, `LIMIT`, the supported functions and casts).
- Every name resolves to the HANA object the engine binds it to (see case twins below), and the HANA columns still
  match what the engine bound.

### What declines

Anything else declines and runs on the DuckDB path (`on`) or fails (`strict`). Typical reasons:

- a parameter of another type (or one DuckDB cannot type), `?` or named parameters, a parameter where the
  translator has no verified translation for it (text ordering, `LIKE`, `LIMIT`, …), more than one statement, an
  explicit transaction;
- parameter values the translation does not admit (below);
- tables of two HANA catalogs, or of a HANA catalog and another catalog (a local table, Postgres, …);
- one- or two-part table names, or a name that may refer to a temporary table;
- a construct the translator has no verified translation for (the reason names the construct);
- a schema or table the engine has not listed, an object HANA no longer has, columns that differ from the engine's
  binding, or a table whose column names differ only in case;
- the attached catalog was detached, or HANA's catalog could not be read.

### Parameters

For a statement with parameters, the pool reads the type DuckDB binds each `$n` to (VARCHAR, TINYINT, SMALLINT,
INTEGER, BIGINT; anything else declines when used) and the translator writes each as a typed `?`
(`CAST(? AS NVARCHAR(5000))`, `CAST(? AS INTEGER)`, `CAST(? AS BIGINT)`). The statement is translated and its
values checked on every execution (sqlrender-core's `admits`). Values it does not admit decline that execution only,
which then runs on the DuckDB path (`on`, counted as `declined`) or fails (`strict`, "parameter value not admitted"):

- a text longer than 5000 UTF-16 units, a text with a NUL character, or a non-ASCII text under `upper`;
- an integer out of its type's range, or written in any other way than an optional `-` and digits without a
  leading zero (DuckDB also reads `+1`, `01`, ` 1` or `1.0` as 1; those run on DuckDB).

Admitted values stay in `hana_scan` under a random token until the pushed statement has run; the scan
(`trex_hana_scan_attached(…, params => '<token>')`) binds them with exact types, text as NVARCHAR, integers as the
`?`'s declared type, NULL as a typed NULL, a repeated `$n` once per `?`. A token binds only to the HANA statement,
database and pool session it was made for. Values never appear in SQL text, logs, errors or stats; HANA errors of
a statement with parameters keep only their error code.

### Case twins

HANA can hold names that differ only in case (`"PERSON"` and `"person"`). The engine matches names ignoring case and
binds every spelling, quoted or not, to the spelling the attached catalog reported first since `ATTACH`. The rewriter
records the same listings and resolves each name to exactly that object, so a pushed statement reads what the
DuckDB path reads. When two listings of a name disagree (a twin was created or dropped between them), which object
the engine binds is not known, and every statement naming it declines for the life of the attached catalog.

### `trex_hana_pushdown_stats()`

```sql
SELECT * FROM trex_hana_pushdown_stats();
```

One row of process-wide counters since start:

| Column | Meaning |
|---|---|
| `pushed` | Statements that ran on HANA. |
| `declined` | Candidates the pool or the rewriter declined, including executions whose parameter values were not admitted. |
| `fell_back` | Pushed statements that failed on HANA and then ran on the DuckDB path (`on`). |
| `failed` | Pushed statements that failed and returned the error (`strict`, or the session could not run the fallback). |
| `mode` | `off`, `on` or `strict`. |
| `rewriter_loaded` | Whether the pool found the rewriter in the loaded `hana_scan`. The pool uses it only when both speak the same pushdown ABI version; on a mismatch it logs one warning and pushes nothing down. |

### HANA connections

A pushed statement runs on the HANA connection pooled for its pool session, so the statements of one session share
one connection. pgwire and the runtime close it when their session ends (`trex_hana_evict_session`). For every other
pool caller, the pool closes it when the caller destroys the session. A pushed read never leaves a HANA connection
open after its session ends.

### Logs

The pool logs each decline once, at debug level, with its reason and a statement hash (FNV-1a of the statement);
a fallback or failure is logged as a warning with the hash. The scan that runs a pushed statement logs neither its
HANA SQL nor HANA's error text, which can quote it: a failed column probe or connection is logged without the
error, and at debug level a scan logs only the query's length. Logs never carry the statement's SQL text, its
literals or parameter values, or the connection URL.
HANA's own server-side traces (SQL trace, expensive statements trace) may record bound parameter values when they
are enabled on the HANA system; that is a HANA setting outside trex.
