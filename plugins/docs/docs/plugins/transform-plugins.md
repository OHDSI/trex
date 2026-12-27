---
sidebar_position: 7
---

# Transform Plugins

Transform plugins define data transformation projects with SQL models, seeds, and tests. Once deployed, model results are served as HTTP endpoints in JSON, CSV, or Arrow format.

:::note
The `plugins/transform` directory in this repository is the DuckDB extension that
powers this feature — it is not an example transform plugin.
:::

## Configuration

```json
{
  "trex": {
    "transform": {}
  }
}
```

The transform configuration block enables the plugin type; its contents are
not read. The project lives in a `project/` directory inside the plugin
package and is compiled by the [`transform` extension](../sql-reference/transform),
which requires a `project.yml` there.

## Project Structure

```
my-plugin/
├── package.json
└── project/
    ├── project.yml          # required: name, optional models_path / seeds_path / tests_path
    ├── sources.yml          # optional, freshness checks
    ├── models/
    │   ├── staging/
    │   │   ├── stg_orders.sql
    │   │   └── stg_orders.yml   # optional model config (same file stem)
    │   └── marts/
    │       ├── fact_orders.sql
    │       └── fact_orders.yml
    ├── seeds/
    │   └── reference_data.csv
    └── tests/
        └── orders_not_null.sql
```

A model becomes an HTTP endpoint when its YAML declares an `endpoint` block:

```yaml
# models/marts/fact_orders.yml
materialized: table
endpoint:
  path: /orders
  roles: [analyst]
  formats: [json, csv]   # default: json, csv, arrow
```

## Deployment Lifecycle

```mermaid
sequenceDiagram
    participant Admin
    participant GraphQL
    participant Engine as trexsql Engine
    participant PG as PostgreSQL

    Admin->>GraphQL: transformRun(pluginName, destDb, destSchema, sourceDb, sourceSchema)
    GraphQL->>Engine: trex_transform_run(projectPath, "destDb.destSchema", source_schema)
    Engine-->>GraphQL: Run results (name, action, duration)
    GraphQL->>Engine: trex_transform_compile(projectPath)
    Engine-->>GraphQL: Models with endpoint metadata
    GraphQL->>GraphQL: Register HTTP endpoints + scopes
    GraphQL->>PG: Upsert transform_deployment record
    GraphQL-->>Admin: Results

    Note over Engine: Endpoints now serve model data
```

## HTTP Endpoints

After a successful `transformRun`, each model with an `endpoint.path` is mounted at:

```
GET ${PLUGINS_BASE_PATH}/transform/{pluginName}{endpoint_path}?format=json|csv|arrow
```

`PLUGINS_BASE_PATH` defaults to `/plugins`, so with the default config a model with
`endpoint.path: /orders` in plugin `@trex/analytics` is reachable at
`/plugins/transform/analytics/orders`. Endpoints are registered via the parent
Express app — they are not namespaced under `${BASE_PATH}` (`/trex`) — and only
answer `GET`. Each request reads the materialized table with `SELECT *`; the
table lives in a schema literally named `<destDb>.<destSchema>`, which is how
the transform extension names the destination.

### Output Formats

| Format | Content-Type | Description |
|--------|-------------|-------------|
| `json` | `application/json` | JSON array of row objects (default) |
| `csv` | `text/csv` | CSV with header row |
| `arrow` | `application/vnd.apache.arrow.stream` | Apache Arrow IPC stream (empty body when the table has no rows) |

A format not listed in the model's `endpoint.formats` is answered with `400`.
CSV and Arrow responses carry a `Content-Disposition: attachment` header.

## Authorization

Transform endpoints go through `authContext` and `pluginAuthz`, like
trusted-scope function routes. Each model endpoint requires a scope in the
pattern:

```
transform:{pluginName}:{modelName}
```

The roles listed in the model's `endpoint.roles` are granted that scope in the
in-memory role map. Users need one of those roles (assigned through
`trexdb.user_role`) to read the endpoint; admin users bypass all scope checks,
and unauthenticated requests get `401`. A role covers only the endpoints that list
it, not others whose path starts with the same text. Re-running `transformRun` replaces the
plugin's endpoints and scopes.

## GraphQL API

All operations require the admin role. `pluginName` is the package's short
name (e.g. `analytics` for `@trex/analytics`).

### Queries

```graphql
# List registered transform projects
query {
  transformProjects {
    pluginName
    projectPath
  }
}

# Compile models and check status
query {
  transformCompile(pluginName: "my-plugin") {
    name
    materialized
    order
    status
  }
}

# Preview execution plan
query {
  transformPlan(
    pluginName: "my-plugin"
    destDb: "memory"
    destSchema: "analytics"
    sourceDb: "memory"
    sourceSchema: "main"
  ) {
    name
    action
    materialized
    reason
  }
}

# Check data freshness
query {
  transformFreshness(
    pluginName: "my-plugin"
    destDb: "memory"
    destSchema: "analytics"
  ) {
    name
    status
    maxLoadedAt
    ageHours
    warnAfter
    errorAfter
  }
}
```

### Mutations

```graphql
# Run all models
mutation {
  transformRun(
    pluginName: "my-plugin"
    destDb: "memory"
    destSchema: "analytics"
    sourceDb: "memory"
    sourceSchema: "main"
  ) {
    name
    action
    materialized
    durationMs
    message
  }
}

# Load seed data
mutation {
  transformSeed(
    pluginName: "my-plugin"
    destDb: "memory"
    destSchema: "analytics"
  ) {
    name
    action
    rows
    message
  }
}

# Run tests
mutation {
  transformTest(
    pluginName: "my-plugin"
    destDb: "memory"
    destSchema: "analytics"
    sourceDb: "memory"
    sourceSchema: "main"
  ) {
    name
    status
    rowsReturned
  }
}
```

## Endpoint Recovery

Deployments are persisted in the `trexdb.transform_deployment` PostgreSQL table, one row per plugin. On server restart, the system recovers previously registered endpoints by re-compiling the project and restoring routes from the stored `dest_db` and `dest_schema` values. Models are not re-run on restart, so the materialized tables must still exist in the destination; a destination in a non-persistent catalog serves errors until `transformRun` is called again.

## Complete Example

```json
{
  "name": "@trex/analytics",
  "version": "1.0.0",
  "trex": {
    "transform": {}
  }
}
```

```
analytics/
├── package.json
└── project/
    ├── project.yml
    ├── models/
    │   ├── stg_events.sql
    │   ├── fact_daily_metrics.sql
    │   └── fact_daily_metrics.yml
    ├── seeds/
    │   └── dim_event_types.csv
    └── tests/
        └── daily_metrics_positive.sql
```
