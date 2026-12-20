# hana_scan

Trex extension for SAP HANA: `trex_hana_scan` and `trex_hana_execute` for HANA SQL, `ATTACH '<url>' AS <alias>
(TYPE hana)` for an attached catalog, and the query pushdown rewriter that the pool extension uses. See
[SQL Reference → hana](../docs/docs/sql-reference/hana.md) for the functions and the attach options.

## Query pushdown

The pool extension (`trex_pool`) offers each statement its sessions run (pgwire and the runtime go through it) to
this extension's rewriter. When the statement reads only tables of one attached HANA catalog, the
rewriter translates it to one HANA statement (sqlrender-core, DuckDB → HANA) and the pool runs that statement on
HANA through `trex_hana_scan_attached`, instead of streaming the tables into the engine and joining there. The
result has the DuckDB path's column names and types: the pool takes them from `DESCRIBE` of the original statement
and casts to them.

### `TREX_HANA_PUSHDOWN`

Read once when the process starts.

| Value | Behaviour |
|---|---|
| `on` (default; also when unset or blank) | Push down what can be pushed. A declined statement, or a pushed statement that fails on HANA, runs on the DuckDB path as before. |
| `off` | Never offer a statement to the rewriter. Every statement runs on the DuckDB path. |
| `strict` | **Tests only.** A declined statement or a failed pushed statement returns an error instead of running on the DuckDB path, so a passing query is known to have run on HANA. Do not use it in production. |

Values are matched ignoring case and surrounding blanks. Any other value (a typo, `true`, `1`, …) turns pushdown
**off**, and the pool logs one warning per process naming the accepted values (`off | on | strict`).

Only queries (`SELECT`, `WITH … SELECT`, DuckDB's `FROM`-first form) that may name a table of an attached HANA
catalog are candidates. Any other statement (writes, DDL, `SET`, a query over local tables only) runs unchanged and
uncounted in every mode, `strict` included.

### What is pushed down

A statement is pushed down only when all of these hold:

- It is a single, parameterless `SELECT` or `WITH … SELECT` (one statement, no `$1` / `?` parameters), outside an
  explicit transaction.
- Every table it reads belongs to the same attached HANA catalog and is written with three parts,
  `<alias>.<schema>.<table>`.
- No name in it may refer to a temporary table or view of the session.
- The translator has a verified HANA translation for every construct in it (joins, aggregates, window functions,
  subqueries in `FROM`, `LIMIT`, the supported functions and casts).
- Every name resolves to the HANA object the engine binds it to (see case twins below), and the HANA columns still
  match what the engine bound.

### What declines

Anything else declines and runs on the DuckDB path (`on`) or fails (`strict`). Typical reasons:

- parameters, more than one statement, an explicit transaction;
- tables of two HANA catalogs, or of a HANA catalog and another catalog (a local table, Postgres, …);
- one- or two-part table names, or a name that may refer to a temporary table;
- a construct the translator has no verified translation for (the reason names the construct);
- a schema or table the engine has not listed, an object HANA no longer has, columns that differ from the engine's
  binding, or a table whose column names differ only in case;
- the attached catalog was detached, HANA's catalog could not be read, or `hana_scan` was built without the
  rewriter.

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
| `declined` | Candidates the pool or the rewriter declined. |
| `fell_back` | Pushed statements that failed on HANA and then ran on the DuckDB path (`on`). |
| `failed` | Pushed statements that failed and returned the error (`strict`, or the session could not run the fallback). |
| `mode` | `off`, `on` or `strict`. |
| `rewriter_loaded` | Whether the pool found the rewriter in the loaded `hana_scan`. |

### Logs

A decline is logged at debug level with its reason and a statement hash; a fallback or failure is logged as a
warning with the hash. Logs never carry the statement's SQL text, its literals or parameter values, or the
connection URL.
