# SQLRender

The Linux Trex image loads `sqlrender.trex` from its extension directory. It exposes
the same translator to SQL clients and Deno workers. Neither entry point executes
the supplied SQL or acquires a connection. The HANA extension keeps its separate
catalog-dependent DuckDB pushdown path. Atlas and Circe callers are unchanged.

## SQL

All arguments and results are VARCHAR. Pass SQL and JSON as bound parameters.
NULL input produces NULL. Invalid input fails the statement.

```sql
SELECT trex_sqlrender_translate(
    'SELECT * FROM $$SCHEMA$$.person WHERE person_id = ?', 'hana', 'duckdb',
    '{"schemaPlaceholders":{"SCHEMA":"cdm"},"paramStyle":"dollar","paramTypes":["number"]}'
);
SELECT trex_sqlrender_render('SELECT @id', '{"id":"42"}');
SELECT trex_sqlrender_split('SELECT 1; SELECT 2;');
SELECT trex_sqlrender_dialects();
SELECT trex_sqlrender_capabilities('hana', 'postgresql');
SELECT trex_sqlrender_version();
```

Split and dialects return JSON arrays. Dialects lists SqlRender targets.
Capabilities returns a JSON object with `compatible`, `preserving` and `exact`.
Version returns the pinned sqlrender-core Git revision. Keep the SQLRender and
Polyglot pins in step with `../hana/Cargo.toml` when upgrading.

SQL Server input uses SqlRender compatibility rules. HANA uses verified mappings
to DuckDB, TrexDB and PostgreSQL. Other engine pairs use preserving mode when
available. A supported pair can still decline individual statements. Pass a unique
`sessionId` per session for emulated temporary tables and optionally set
`tempEmulationSchema`. Rendering takes a JSON object of string substitutions.

## Deno workers

```ts
const translator = Trex.databaseManager().sqlrender;
const sql = translator.translateFrom(input, "hana", "postgresql", {
  schemaPlaceholders: { SCHEMA: "cdm" },
  paramStyle: "dollar",
  paramTypes: ["number"],
});
```

The synchronous methods are `translateFrom`, `render`, `split`, `dialects`,
`capabilities` and `version`. JSON arguments and results are ordinary JS values.
Failures expose `kind`, `message` and optional `construct`. The runtime resolves
the versioned C entry points from the loaded extension with RTLD_NOLOAD.
Do not log requests, SQL, parameter values or unredacted error details.

## Testing

Run `make configure && make test`. The runtime test exercises late
loading and concurrent workers. The integration workflow also builds
`tests/smoke.c` against libtrexsql and loads the actual extension. Run it locally with
`make smoke TREXSQL_DIR=/path/to/libtrexsql` (the directory containing both the
shared library and duckdb.h).

For downstream Deno tests only, `--preload /path/to/plugins/sqlrender/tests/preload.ts --allow-ffi`
exposes the debug build via the runtime JS adapter. Use a trusted local build.
Production workers require no FFI permission.
