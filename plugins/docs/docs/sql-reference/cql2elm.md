---
sidebar_position: 12
---

# cql2elm — Clinical Quality Language → ELM

The `cql2elm` extension translates [Clinical Quality Language (CQL)](https://cql.hl7.org/)
into the [Expression Logical Model (ELM)](https://cql.hl7.org/04-logicalspecification.html)
JSON representation. Combined with the [fhir extension](fhir), it lets you author
quality measures in CQL and execute them against FHIR resources stored in Trex.

The extension wraps the HL7 cqframework cql-to-elm translator
(`info.cqframework:cql-to-elm`), compiled to a native image via GraalVM and
loaded as a DuckDB C-API extension.

## Functions

### `trex_fhir_cql_translate(cql)`

Translate a CQL library to ELM JSON.

| Parameter | Type | Description |
|-----------|------|-------------|
| cql | VARCHAR | CQL library source. |

**Returns:** VARCHAR — ELM JSON string (the translator's `{"library": {...}}`
wrapper). `NULL` input returns `NULL`. If the CQL does not compile, the call
fails with an error whose message is a JSON object
`{"error": true, "messages": [...]}` listing the compiler errors.

```sql
SELECT trex_fhir_cql_translate('
  library Test version ''1.0.0''
  using FHIR version ''4.0.1''
  context Patient
  define MalePatients: [Patient] P where P.gender = ''male''
');
```

CQL uses single quotes for versions and strings, so double them inside a SQL
string literal as above.

The function is named `trex_fhir_cql_translate` (not `trex_cql2elm_*`) because
the primary consumer is the FHIR / quality-measure pipeline. The native library
is loaded lazily on the first call.

## Pairing with the FHIR Extension

The [fhir extension](fhir) calls `trex_fhir_cql_translate` itself when the
`cql2elm` extension is loaded in the same engine:

- `POST /{dataset_id}/$cql` with a `cql` field (CQL text) translates it before
  running it. Without `cql2elm` loaded, send pre-compiled ELM in the `library`
  field instead.

You can also translate ahead of time and store the ELM JSON, for example as
base64 `application/elm+json` content on a FHIR `Library` resource that a
`Measure` references, which is what `$evaluate-measure` reads:

```sql
SELECT trex_fhir_cql_translate(cql_source) AS elm_json
FROM cql_libraries WHERE name = 'BreastCancerScreening';
```

The integration tests `integration-tests/test_cql2elm.py` (the function on its
own) and `integration-tests/test_fhir_cql_translation.py` (CQL sent to the FHIR
server's `$cql`) show both paths.

## Why ELM and not direct CQL?

ELM is the post-parse, post-typecheck representation of CQL. By translating
once and storing the ELM JSON, downstream tools (the FHIR runtime, OHDSI
quality-measure pipelines) avoid re-parsing CQL on every evaluation and
catch syntax / type errors at translation time rather than evaluation time.

## Limitations

- The translator is invoked per call — there is no compiled-library cache. For
  bulk evaluations, translate once and reuse the ELM JSON.
- Only the FHIR model is registered (model info for FHIR 1.0.2 through 4.0.1;
  `4.0.1` when no version is given). QDM and other data models are not.
- `FHIRHelpers` is added automatically when the library declares
  `using FHIR version '...'` and is resolved from the bundled sources. Other
  `include`d libraries are not resolved; inline what you need into the input.
