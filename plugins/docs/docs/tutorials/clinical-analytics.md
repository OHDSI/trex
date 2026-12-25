---
sidebar_position: 6
---

# Clinical Analytics — OMOP, Atlas, FHIR, CQL

This tutorial runs an end-to-end clinical-analytics workflow on Trex:
load OMOP CDM data, define a cohort in OHDSI Atlas, render it to SQL,
then evaluate a Clinical Quality Language (CQL) measure against
FHIR-converted patient resources.

By the end you'll have:

- An OMOP CDM populated with a sample dataset (Synthea or SynPUF).
- A cohort definition rendered to SQL via the `atlas` extension.
- The cohort materialised in the OMOP `cohort` results table.
- FHIR resources served by the `fhir` extension.
- A CQL library translated to ELM with `cql2elm`.
- A `MeasureReport` produced by the FHIR server's `$evaluate-measure`.

Run the SQL in this tutorial over pgwire
(`PGPASSWORD=trexpass psql -h localhost -p 5433 -U trex -d main`). pgwire
refuses to start without a password and the default `docker-compose.yml`
sets none: add `"password":"trexpass"` to the `pgwire` entry's `config` in
the `x-swarm-config` block and run `docker compose up -d`. In the default
two-node compose, `trex-server` forwards every pgwire session to the
`trex-data` node, so files read by SQL and the FHIR server started from SQL
live in the **`trex-data`** container.

```mermaid
flowchart TD
    OMOP[("OMOP CDM<br/>person, observation,<br/>condition_occurrence...")]
    AtlasJSON["Atlas cohort JSON"]
    FHIR[("FHIR resources<br/>Patient, Observation, ...")]
    CQL["CQL library"]

    AtlasJSON -->|trex_atlas_generate_and_translate| AtlasSQL["Cohort SQL"]
    AtlasSQL --> CohortTable[("OMOP cohort table")]

    CQL -->|trex_fhir_cql_translate| ELM["ELM JSON"]
    FHIR --> FhirServer["fhir extension HTTP server"]
    ELM --> FhirServer
    FhirServer -->|"Library + Measure, then $evaluate-measure"| Report["MeasureReport"]
```

Prerequisites: [Quickstart: Deploy](../quickstarts/deploy) running and
basic familiarity with OMOP and FHIR. If you've never touched OHDSI tools,
read the [Atlas overview](https://www.ohdsi.org/atlas/) and [SQL-on-FHIR
intro](https://sql-on-fhir.org/) first.

## 1. Set up an OMOP CDM (10 min)

The OHDSI ecosystem ships sample datasets. The two common choices:

- **[SynPUF](https://www.ohdsi.org/2018/02/26/cms-synpuf-data-sets/)**:
  CMS-generated synthetic Medicare claims. ~2.3M people. Free.
- **[Synthea](https://synthetichealth.github.io/synthea/)**: synthetic EHR data. Generate
  any size. Free.

For this tutorial, use Synthea (it's small and the FHIR side comes for
free):

```bash
# In a working directory
git clone https://github.com/synthetichealth/synthea
cd synthea
./run_synthea -p 1000 \
  --exporter.csv.export true \
  --exporter.fhir.export true \
  --exporter.fhir.use_us_core_ig true
# Outputs to ./output/csv/ and ./output/fhir/
```

Convert the CSVs to OMOP CDM via the
[ETL-Synthea](https://github.com/OHDSI/ETL-Synthea) tool, or use a
pre-converted dataset. The CDM tables you'll need are `person`,
`observation_period`, `condition_occurrence`, `drug_exposure`,
`measurement`, `visit_occurrence`, `concept`.

The cohort SQL also expands concept sets through the vocabulary, so include
`concept_ancestor` too.

Make the files visible to `trex-data`: put the CDM CSVs (and, later, the
cohort JSON and CQL file) under `./data` next to `docker-compose.yml`, add
`- ./data:/data` under the `trex-data` service's `volumes:`, and run
`docker compose up -d trex-data`.

Load into Trex — `read_csv` infers the column types, so no DDL is needed:

```sql
CREATE SCHEMA cdm;

-- One CREATE TABLE ... AS per CDM table
CREATE TABLE cdm.person               AS FROM read_csv('/data/synthea/cdm/person.csv');
CREATE TABLE cdm.observation_period   AS FROM read_csv('/data/synthea/cdm/observation_period.csv');
CREATE TABLE cdm.condition_occurrence AS FROM read_csv('/data/synthea/cdm/condition_occurrence.csv');
-- ...etc
CREATE TABLE cdm.concept              AS FROM read_csv('/data/synthea/cdm/concept.csv');
CREATE TABLE cdm.concept_ancestor     AS FROM read_csv('/data/synthea/cdm/concept_ancestor.csv');

-- Sanity-check
SELECT COUNT(*) AS people FROM cdm.person;
SELECT COUNT(*) AS conditions FROM cdm.condition_occurrence;
```

Also create the OHDSI results schema where cohort rows will land:

```sql
CREATE SCHEMA results;

CREATE TABLE results.cohort (
  cohort_definition_id INT,
  subject_id           BIGINT,
  cohort_start_date    DATE,
  cohort_end_date      DATE
);
```

## 2. Define a cohort in Atlas (5 min)

In Atlas, create a cohort — for example: *"Patients aged 50-75 with type 2
diabetes diagnosis."* When you save it, Atlas exposes the JSON definition
under the cohort's *Export → Cohort definition* tab. Copy that JSON.

If you don't have an Atlas instance, use this minimal example
(simplified — substitute real concept IDs for production):

```json
{
  "ConceptSets": [
    {
      "id": 0,
      "name": "Type 2 diabetes",
      "expression": {
        "items": [{
          "concept": { "CONCEPT_ID": 201826, "CONCEPT_NAME": "Type 2 diabetes mellitus" },
          "isExcluded": false,
          "includeDescendants": true,
          "includeMapped": false
        }]
      }
    }
  ],
  "PrimaryCriteria": {
    "CriteriaList": [{
      "ConditionOccurrence": {
        "CodesetId": 0
      }
    }],
    "ObservationWindow": { "PriorDays": 0, "PostDays": 0 },
    "PrimaryCriteriaLimit": { "Type": "First" }
  },
  "QualifiedLimit": { "Type": "First" },
  "ExpressionLimit": { "Type": "First" },
  "InclusionRules": [{
    "name": "Aged 50-75",
    "expression": {
      "Type": "ALL",
      "CriteriaList": [],
      "DemographicCriteriaList": [{
        "Age": { "Value": 50, "Op": "gte" }
      }, {
        "Age": { "Value": 75, "Op": "lte" }
      }],
      "Groups": []
    }
  }],
  "EndStrategy": { "DateOffset": { "DateField": "StartDate", "Offset": 0 } },
  "CensoringCriteria": [],
  "CollapseSettings": { "CollapseType": "ERA", "EraPad": 0 },
  "CensorWindow": {}
}
```

Save it as `data/cohort.json` on the host — `trex-data` sees it at
`/data/cohort.json`.

## 3. Render and execute the cohort (5 min)

The `atlas` extension converts the JSON to SQL annotated for SqlRender,
then translates it to a target dialect. There are two important things to
know up front:

1. The cohort functions require the cohort JSON to be **base64-encoded**
   before it crosses the function boundary. Encode it client-side, or in
   SQL with `to_base64(encode(<json text>))`.
2. The render-options object uses **camelCase** keys: `cdmSchema`,
   `vocabularySchema`, `resultSchema`, `targetTable`, `cohortId`,
   `generateStats`. (Don't be misled by the snake_case form some Atlas
   exports use internally.)

`trex_atlas_generate_and_translate(base64_json, options)` does both steps —
`trex_atlas_json_to_sql` (cohort JSON → annotated SqlRender SQL) followed by
`trex_atlas_sql_translate(sql, 'duckdb')` — and targets the `duckdb`
dialect, which is what Trex's engine executes. (Call the two functions
separately when you need another dialect, e.g. to run the cohort on an
external Postgres.) `trex_atlas_sql_render_translate` is a separate
SqlRender helper for already-annotated templates and does *not* take a
cohort JSON.

```sql
-- Read the JSON, base64-encode it, render and translate in one call.
CREATE TEMP TABLE _cohort AS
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
  ) AS sql_text
  FROM read_text('/data/cohort.json');

-- Execute the rendered SQL (psql sends the value of each result cell as a
-- statement).
SELECT sql_text FROM _cohort \gexec
```

If you'd rather pre-encode the cohort JSON outside the database
(`base64 -w0 data/cohort.json`), pass that base64 string straight in as the
first argument and skip `read_text`/`to_base64`.

If your psql doesn't support `\gexec` (e.g. via JDBC), pull the SQL out
and submit it as a separate batch. The result: rows in `results.cohort`
with `cohort_definition_id = 1` and one entry per matching person.

Verify:

```sql
SELECT COUNT(DISTINCT subject_id) AS cohort_size
  FROM results.cohort
 WHERE cohort_definition_id = 1;

SELECT subject_id, cohort_start_date, cohort_end_date
  FROM results.cohort
 WHERE cohort_definition_id = 1
 LIMIT 10;
```

## 4. Bring in FHIR resources (5 min)

Synthea exported FHIR R4 bundles to `./output/fhir/`. Start the FHIR
server and load the bundles. The third argument names the catalog that
holds the FHIR tables; it must already exist, so pass `memory` (the
default compose's engine catalog — the server's own default, `fhir`, isn't
attached):

```sql
SELECT trex_fhir_start('0.0.0.0', 8080, 'memory');
SELECT * FROM trex_fhir_status();
```

> **Port 8080 is not published by the default `docker-compose.yml`.** The
> server listens inside the `trex-data` container (where the SQL ran), so
> add a `- "8080:8080"` entry under `ports:` of the **`trex-data`** service
> and run `docker compose up -d trex-data`, then repeat the
> `trex_fhir_start` call — recreating the container stops the server. The
> rest of this section assumes the port is published.

FHIR routes are scoped under a **dataset id** — `/{dataset_id}/...` —
not flat at `/`. Before posting bundles, create a dataset:

```bash
curl -X POST http://localhost:8080/datasets \
  -H 'Content-Type: application/json' \
  -d '{"id":"synthea","name":"Synthea Test"}'
# → 201 Created

# List datasets
curl http://localhost:8080/datasets

# CapabilityStatement for the dataset
curl http://localhost:8080/synthea/metadata
```

Then post each bundle into the `synthea` dataset:

```bash
for f in output/fhir/*.json; do
  curl -X POST http://localhost:8080/synthea/ \
    -H "Content-Type: application/fhir+json" \
    -d @"$f"
done
```

The server parses each bundle and inserts the contained resources into the
backing FHIR resource tables. Verify:

```bash
curl -s 'http://localhost:8080/synthea/Patient?_count=1' | jq '.total'
curl -s 'http://localhost:8080/synthea/Observation?_count=1' | jq '.total'
```

## 5. Define a CQL measure (5 min)

A simple measure population: *"Patients with a type 2 diabetes
diagnosis."* The FHIR server's measure evaluator counts the Measure's
initial population, so the library defines one boolean
`"InInitialPopulation"` expression. It uses direct codes — Synthea codes
type 2 diabetes as SNOMED `44054006` and HbA1c as LOINC `4548-4`. Save as
`data/diabetes_a1c.cql`:

```cql
library DiabetesA1c version '1.0.0'

using FHIR version '4.0.1'

include FHIRHelpers version '4.0.1' called FHIRHelpers

codesystem "SNOMED": 'http://snomed.info/sct'
codesystem "LOINC": 'http://loinc.org'

code "Diabetes mellitus type 2": '44054006' from "SNOMED"
code "HbA1c": '4548-4' from "LOINC"

context Patient

define "InInitialPopulation":
  exists [Condition: "Diabetes mellitus type 2"]

define "HasHbA1c":
  exists [Observation: "HbA1c"]
```

(Real measures pull from VSAC value sets; for a tutorial we keep to two
codes. Declarations — `codesystem`, `code`, `valueset` — must come before
`context`.)

## 6. Translate CQL to ELM (2 min)

```sql
SELECT trex_fhir_cql_translate(content) AS elm_json
  FROM read_text('/data/diabetes_a1c.cql');
```

The translator resolves `FHIRHelpers` itself. Invalid CQL raises an error
carrying the translator's message instead of returning a value.

In a real pipeline you'd persist the ELM next to its source:

```sql
CREATE TABLE measures (
  measure_id   TEXT PRIMARY KEY,
  cql_source   TEXT,
  elm_json     TEXT,
  updated_at   TIMESTAMPTZ
);

INSERT INTO measures
SELECT
  'DiabetesA1c',
  content,
  trex_fhir_cql_translate(content),
  NOW()
FROM read_text('/data/diabetes_a1c.cql');
```

## 7. Evaluate the measure (3 min)

`$evaluate-measure` works the standard FHIR way: it loads a **Measure**
resource from the dataset, follows its `library` reference to a
**Library** resource, takes the ELM from the Library's
`application/elm+json` content (base64), and counts the patients for whom
the Measure's `group[0].population[0].criteria.expression` is true.

The evaluator compiles a subset of ELM to SQL. A retrieve's code filter
must be a bare `CodeRef` (matched against the resource's first
`code.coding` entry); a `ToList` wrapper around it — which cql-to-elm emits
for `[Condition: "<code>"]` — is not in that subset and fails with
`400 CQL compilation error: Unsupported ELM expression type`. The `jq`
filter below unwraps it (and changes nothing if it isn't there) before the
ELM is base64-encoded.

Upload the Library with the ELM from Section 6, then a Measure pointing at
it:

```bash
ELM_B64=$(PGPASSWORD=trexpass psql -h localhost -p 5433 -U trex -d main -t -A \
  -c "SELECT elm_json FROM measures WHERE measure_id = 'DiabetesA1c'" \
  | jq -c 'walk(if type == "object" and .type == "ToList" and .operand.type == "CodeRef" then .operand else . end)' \
  | base64 -w0)

curl -X POST http://localhost:8080/synthea/Library \
  -H "Content-Type: application/fhir+json" \
  -d "$(jq -n --arg elm "$ELM_B64" '{
    resourceType: "Library",
    url: "http://example.org/Library/DiabetesA1c",
    version: "1.0.0",
    status: "active",
    type: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/library-type", code: "logic-library" }] },
    content: [{ contentType: "application/elm+json", data: $elm }]
  }')"

curl -X POST http://localhost:8080/synthea/Measure \
  -H "Content-Type: application/fhir+json" \
  -d '{
    "resourceType": "Measure",
    "url": "http://example.org/Measure/DiabetesA1c",
    "version": "1.0.0",
    "status": "active",
    "scoring": { "coding": [{ "system": "http://terminology.hl7.org/CodeSystem/measure-scoring", "code": "cohort" }] },
    "library": ["http://example.org/Library/DiabetesA1c"],
    "group": [{
      "population": [{
        "code": { "coding": [{ "system": "http://terminology.hl7.org/CodeSystem/measure-population", "code": "initial-population" }] },
        "criteria": { "language": "text/cql-identifier", "expression": "InInitialPopulation" }
      }]
    }]
  }'
```

Evaluate it by canonical URL (or `POST /synthea/Measure/<id>/$evaluate-measure`
with the server-assigned id from the response above):

```bash
curl -s 'http://localhost:8080/synthea/Measure/$evaluate-measure?measure=http://example.org/Measure/DiabetesA1c&periodStart=2025-01-01&periodEnd=2025-12-31'
```

The response is a `MeasureReport` resource:

```json
{
  "resourceType": "MeasureReport",
  "status": "complete",
  "type": "summary",
  "measure": "http://example.org/Measure/DiabetesA1c",
  "period": {
    "start": "2025-01-01",
    "end": "2025-12-31"
  },
  "group": [{
    "population": [{
      "code": {
        "coding": [{
          "system": "http://terminology.hl7.org/CodeSystem/measure-population",
          "code": "initial-population"
        }]
      },
      "count": 1234
    }]
  }]
}
```

That count is the number of patients with a type 2 diabetes condition.
The evaluator compiles only the initial-population expression to SQL: it
reports no numerator, denominator or `measureScore`, and the
`periodStart`/`periodEnd` parameters are echoed into the report rather
than applied as a filter. For other expressions — such as `"HasHbA1c"` —
point another Measure's criteria at them, or run the CQL ad hoc with
`POST /synthea/$cql` (body `{"cql": "<library text>"}`), which returns a
FHIR `Parameters` resource with each `define`'s result.

## 8. Bringing it together

You now have two complementary layers:

- **OMOP / Atlas / SQL** for analytical cohort definitions — where you
  want to count people, compute incidence rates, run characterisations.
- **FHIR / CQL / ELM** for clinical-quality measure execution — where the
  spec lives in healthcare interop terms (HEDIS, CMS, eCQI).

Both run inside the same Trex container. The OMOP side speaks SQL; the
FHIR side speaks REST. Same engine, same auth, same deployment.

A practical pipeline:

1. Define cohort in Atlas → render via `atlas` → materialise in OMOP
   results.
2. Pull the cohort's patients out as FHIR resources via the dataset's
   search API (e.g. `GET /{dataset_id}/Patient/{id}`, or
   `GET /{dataset_id}/Observation?subject=Patient/{id}`), or bulk-export
   with `$export`.
3. Run measure evaluation on those patients with `cql2elm` + FHIR.
4. Persist `MeasureReport`s back into OMOP for longitudinal analysis.

## Operational notes

- **Version pinning matters.** Atlas cohort JSON encodes vocabulary
  concept IDs; CQL libraries reference value-set OIDs. Pin both to a
  stable vocabulary release; record the pinning in the measure metadata.
- **Concept set drift.** When OHDSI publishes a new vocabulary, your
  rendered cohort SQL may pick up new descendants of a parent concept.
  Re-render and diff before re-running.
- **Memory.** A full Synthea / SynPUF load can be 10s-100s of GB. Set
  `DATABASE_PATH` on `trex-data` (e.g. `/data/trex.db`, a persistent
  on-disk catalog) instead of the default `:memory:`, and pass that
  catalog's name (`trex`) to `trex_fhir_start` instead of `memory`.
- **Authorization.** The FHIR server doesn't enforce per-resource
  authorization out of the box. Front it with the auth proxy
  (`apis/auth`) or restrict it to a private network.
- **Reproducibility.** Save the cohort JSON, the CQL source, the ELM JSON,
  and the vocabulary version together. That tuple is your reproducible
  measure run; missing any one of them, you can't reconstruct the result.
- **Failure modes.** Malformed (non-base64) cohort input makes the atlas
  functions raise `base64 decode failed`; `trex_fhir_start` on a
  `host:port` that is already registered fails, and a bind failure shows
  up in the engine log and as a missing row in `trex_fhir_status()` rather
  than in the return value. Check `docker compose logs trex-data` when a
  call goes quiet.

## What you built

A complete clinical-analytics pipeline:

- An OMOP CDM populated with synthetic patient data.
- A cohort defined in Atlas, rendered to SQL, and materialised.
- A FHIR server backed by the same data, ingesting bundles.
- A CQL library translated to ELM and evaluated against the FHIR
  resources.
- A `MeasureReport` summarising the result.

There is no separate Atlas WebAPI server, no separate FHIR backend, no
separate CQL engine. Three OHDSI / HL7 standards, one Trex container.

## Next steps

- [SQL Reference → atlas](../sql-reference/atlas) for cohort-rendering
  options across SQL dialects.
- [SQL Reference → fhir](../sql-reference/fhir) for the FHIR server's
  HTTP surface.
- [SQL Reference → cql2elm](../sql-reference/cql2elm) for translation
  details.
- The `integration-tests/test_fhir_cql*.py` files in the repo are working
  reference flows.
