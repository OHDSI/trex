---
sidebar_position: 10
---

# atlas — OHDSI Cohort SQL

The `atlas` extension renders [OHDSI Atlas](https://www.ohdsi.org/atlas/)
cohort definitions into executable SQL. It wraps the
[Circe-BE](https://github.com/OHDSI/circe-be) Java library and OHDSI
SqlRender (compiled via GraalVM to a native image) and exposes the core
operations as DuckDB functions: render cohort JSON to SQL, render and
translate SqlRender templates, and run the cohort path as one step.

The extension is built from `plugins/atlas` and ships as `circe.trex`
(npm package `@trex/circe`).

Use it when you have OMOP CDM data in Trex and want to evaluate cohort
definitions exported from Atlas. Render the cohort once, translate to your
target dialect, and run the resulting SQL against the CDM tables. The
resulting SQL inserts rows into a results table with each cohort entry's
`subject_id`, `cohort_start_date`, and `cohort_end_date`.

## Concepts

### Cohort definition JSON

OHDSI Atlas cohort definitions are a structured JSON describing inclusion
criteria, observation windows, exit rules, etc. Atlas itself produces this
JSON; the `atlas` extension takes that JSON and emits SQL that, when
executed, populates the standard OMOP `cohort` results table.

### Render options

The options JSON (second argument to `trex_atlas_json_to_sql` and
`trex_atlas_generate_and_translate`) uses camelCase keys:

```json
{
  "cdmSchema": "cdm",
  "vocabularySchema": "cdm",
  "resultSchema": "results",
  "targetTable": "cohort",
  "cohortId": 1,
  "generateStats": false
}
```

`targetTable` is the results table to insert into (the standard OMOP table
is `cohort`). `cohortId` distinguishes multiple cohorts that share one
results table. `generateStats` controls whether Circe emits the optional
inclusion-rule statistics SQL alongside the cohort INSERT.

### Base64-encoded cohort JSON

`trex_atlas_json_to_sql`, `trex_atlas_generate_and_translate` and
`trex_atlas_check_cohort` accept the cohort JSON only in
**base64-encoded** form. Either encode client-side (`base64 -w0
cohort.json`) or encode in SQL with `to_base64(encode(<json>))`. Passing
raw JSON fails with `base64 decode failed`.

```sql
SELECT to_base64(encode(content)) AS cohort_b64
FROM read_text('/data/cohort.json');
```

## Cohort rendering workflow

The one-step path renders the cohort and translates it to the DuckDB
dialect that Trex's engine runs:

```sql
SELECT trex_atlas_generate_and_translate(
  to_base64(encode(content)),
  '{
    "cdmSchema": "cdm",
    "vocabularySchema": "cdm",
    "resultSchema": "results",
    "targetTable": "cohort",
    "cohortId": 1,
    "generateStats": false
  }'
) AS rendered_sql
FROM read_text('/data/cohort.json');
```

For another dialect, compose `json_to_sql` → `sql_translate` yourself:

```sql
SELECT trex_atlas_sql_translate(
  trex_atlas_json_to_sql('<base64-cohort-json>', '{"cdmSchema":"cdm","resultSchema":"results","targetTable":"cohort","cohortId":1}'),
  'postgresql'
);
```

`trex_atlas_sql_render` and `trex_atlas_sql_render_translate` are **not**
cohort functions — they are SqlRender helpers for already-templated SQL
strings (see their entries below).

### SQL dialects

Atlas / OHDSI tools generate SQL in SqlRender's annotated SQL Server
dialect. `trex_atlas_sql_translate` converts it to a target dialect using
SqlRender's dialect names, e.g. `postgresql`, `sql server`, `oracle`,
`redshift`, `bigquery`, `spark`, `snowflake`. `trex_atlas_generate_and_translate`
always targets `duckdb`, which is what Trex's engine understands.

## Functions

All functions take and return VARCHAR. A `NULL` argument gives `NULL`, and
so does a failure inside the native library (including when the native
library cannot be loaded), so check for `NULL` results.

### `trex_atlas_check_cohort(base64_cohort_json)`

Run Circe's checks over a cohort definition without rendering it. The
cohort JSON must be **base64-encoded**. Returns the check results (the
warnings Circe reports) as a JSON string. Run this before rendering to
surface problems early.

```sql
SELECT trex_atlas_check_cohort('<base64-cohort-json>');
```

`circe_check_cohort` is a deprecated alias.

### `trex_atlas_json_to_sql(base64_definition, options)`

Render a cohort JSON to SQL in SqlRender's annotated SQL Server dialect.
The first argument must be **base64-encoded** cohort JSON; `options` is the
[render options](#render-options) JSON. The output is *not* yet translated —
feed it to `trex_atlas_sql_translate`, or use
`trex_atlas_generate_and_translate` instead.

```sql
SELECT trex_atlas_json_to_sql(
  '<base64-cohort-json>',
  '{"cdmSchema":"cdm","resultSchema":"results","targetTable":"cohort","cohortId":42,"generateStats":false}'
);
```

`circe_json_to_sql` is a deprecated alias.

### `trex_atlas_generate_and_translate(base64_definition, options)`

`trex_atlas_json_to_sql` followed by translation to the `duckdb` dialect, in
one call. Takes the same arguments as `trex_atlas_json_to_sql` and returns
SQL ready to run on Trex.

```sql
SELECT trex_atlas_generate_and_translate(
  '<base64-cohort-json>',
  '{"cdmSchema":"cdm","resultSchema":"results","targetTable":"cohort","cohortId":42,"generateStats":false}'
);
```

### `trex_atlas_sql_render(sql_template, parameters_json)`

SqlRender `render`: substitute the `@name` parameters in an annotated SQL
template with the values in `parameters_json`. No dialect translation.

```sql
SELECT trex_atlas_sql_render(
  'SELECT * FROM @schema.patients WHERE age = @age;',
  '{"schema": "cdm", "age": "25"}'
);
-- SELECT * FROM cdm.patients WHERE age = 25;
```

### `trex_atlas_sql_translate(sql, dialect)`

Translate SqlRender-dialect (SQL Server) SQL into a target dialect. Use
after `trex_atlas_json_to_sql` / `trex_atlas_sql_render`, or directly on
hand-written SQL.

```sql
SELECT trex_atlas_sql_translate('SELECT TOP 10 * FROM patients;', 'postgresql');
-- TOP 10 becomes LIMIT 10
```

### `trex_atlas_sql_render_translate(sql_template, target_dialect, parameters_json)`

SqlRender `render(...)` + `translate(...)` as a single function: substitute
the parameters, then translate to `target_dialect`.

It does **not** take a cohort JSON. For cohorts, use
`trex_atlas_generate_and_translate` — see
[Cohort rendering workflow](#cohort-rendering-workflow).

```sql
SELECT trex_atlas_sql_render_translate(
  'SELECT TOP @limit * FROM @schema.patients;',
  'postgresql',
  '{"limit": "5", "schema": "cdm"}'
);
```

`circe_sql_render_translate` is a deprecated alias.

### `trex_atlas_hello(name)` and `trex_atlas_openssl_version(name)`

Diagnostic functions: `trex_atlas_hello('Sam')` returns `Circe Sam` and
confirms the extension loaded; `trex_atlas_openssl_version(name)` returns
`Circe <name>, my linked OpenSSL version is ...`, reporting the linked
OpenSSL build.

```sql
SELECT trex_atlas_hello('world');
SELECT trex_atlas_openssl_version('check');
```

## Operational notes

- **Native image, not JVM.** Circe and SqlRender are compiled to a GraalVM
  native image, loaded on the first call to a rendering function — there is
  no JVM, but you also can't drop in alternative Atlas tools without
  recompiling.
- **The output is SQL, not a result.** These functions don't run the
  rendered SQL against your CDM — that's your job. Run it directly via the
  engine or from a [transform](transform) model.
- **Schema names are substituted verbatim.** Render-options keys
  (`cdmSchema`, `resultSchema`, `vocabularySchema`) are inserted into the
  rendered SQL as-is. Make sure your schema names are valid SQL identifiers.

## Next steps

- [SQL Reference → cql2elm](cql2elm) — Clinical Quality Language → ELM,
  paired with FHIR for measure evaluation.
- [SQL Reference → fhir](fhir) — the FHIR server.
- [SQL Reference → webapi](webapi) — the OHDSI WebAPI, which serves Atlas
  itself.
- The OHDSI [Atlas docs](https://www.ohdsi.org/atlas/) for the cohort
  definition format.
