---
sidebar_position: 1
---

# GraphQL API

Trex exposes a GraphQL API via [PostGraphile 5](https://postgraphile.org/), which
auto-generates a schema from the configured Postgres schemas and extends it with
custom Trex management operations.

## Endpoints

| Endpoint | Description |
|----------|-------------|
| `POST /trex/graphql` | GraphQL query/mutation endpoint. |
| `GET /trex/graphiql` | Interactive GraphiQL IDE. Disabled by default — set `ENABLE_GRAPHIQL=true`. |

PostGraphile is only mounted when `DATABASE_URL` is set.

## Authentication

GraphQL requests share session-based auth with the rest of the server. The
`authContext` middleware reads a user access token from
`Authorization: Bearer <jwt>` or the `sb-access-token` cookie, or an anon /
service-role key from the `apikey` header (legacy JWT or `sb_publishable_` /
`sb_secret_` key). Anon and service-role keys are only honoured in the `apikey`
header, never as a Bearer token. It sets the following on the request, which
propagate into every PostGraphile-issued query:

- a Postgres **role** — `anon` (no/invalid auth), `authenticated` (normal user),
  or `service_role` (admin user or service-role apikey)
- `app.user_id` — current user ID
- `app.user_role` — current user role (`admin` or `user`)
- `request.jwt.claims` — the full JWT claims

PostGraphile connects as the unprivileged `authenticator` role (derived from
`DATABASE_URL`, or set explicitly with `GRAPHQL_DATABASE_URL`) and issues
`SET LOCAL ROLE` to the resolved role for each request (the same model PostgREST
and Supabase use). The `trexdb` RLS policies — keyed on
`current_setting('app.user_id')` / `app.user_role` — are therefore enforced:

- `authenticated` users see only rows their RLS policies allow (e.g. their own
  `user` / `session` / `account` rows).
  Tables without RLS, such as the OIDC provider's, are not granted to them, and a
  new `trexdb` table is granted only to `service_role`: a migration that adds one
  for signed-in users enables RLS and grants it to `authenticated` explicitly.
- `service_role` (admins, service-role apikey) has `BYPASSRLS` and sees all rows.
  If the `DATABASE_URL` role could not grant `BYPASSRLS` (see
  [Docker Deployment](../deployment/docker#managed-postgres)), it sees the rows
  the policies allow: every `trexdb` row for admins, but not the rows of your own
  tables that have row level security and no policy for `service_role`.
- `anon` has schema usage but no table privileges, so unauthenticated requests
  reach the endpoint but read no data.

Custom management operations (below) additionally assert `app.user_role = 'admin'`
at the resolver layer.

## Schema

PostGraphile derives the auto-generated schema from the comma-separated `PG_SCHEMA`
env var (default: `trexdb`). The connection-filter plugin is enabled, so every
Connection field accepts a `condition` / `filter` argument.

The `trexdb` schema includes (among others):

- `user`, `session`, `account`, `verification` — core auth tables
- `role`, `api_key`, `sso_provider` — authorization
- `setting` — server settings (omitted from GraphQL via the omit-sensitive plugin)
- `database`, `database_credential`, `secret`, `transform_deployment`,
  `event_log` — management state

The `trexdb.setting` table is force-omitted from the schema regardless of column
comments — it stores secrets and JWTs.

## Custom Plugin Operations

In addition to the auto-generated schema, Trex registers a custom GraphQL plugin
(`pluginOperationsPlugin`) that exposes management operations. These delegate
to the analytical engine and PostgreSQL pool.

### Queries

| Operation | Returns | Description |
|-----------|---------|-------------|
| `trexClusterStatus` | `TrexClusterStatus` | Aggregate status across cluster nodes. |
| `trexNodes` | `[TrexNode!]!` | Alive cluster members. |
| `trexServices` | `[TrexService!]!` | Running service extensions. |
| `trexDatabases` | `[TrexDatabase!]!` | Attached Trex databases. |
| `trexSchemas` | `[TrexSchema!]!` | Schemas across all databases. |
| `trexTables(database, schema)` | `[TrexTable!]!` | Table inventory with row estimates / column counts. |
| `trexExtensions` | `[TrexExtension!]!` | Loaded extensions and versions. |
| `trexMigrations` | `[PluginMigrationSummary!]!` | Per-plugin migration status. |
| `etlPipelines` | `[EtlPipeline!]!` | CDC pipelines registered via the etl extension. |
| `transformProjects` | `[TransformProject!]!` | Registered transform plugins. |
| `transformCompile(pluginName)` | `[TransformCompileResult!]!` | Compile a project's models without running them. |
| `transformPlan(pluginName, destDb, destSchema, sourceDb, sourceSchema)` | `[TransformPlanResult!]!` | Show what `transformRun` would do. |
| `transformFreshness(pluginName, destDb, destSchema)` | `[TransformFreshnessResult!]!` | Per-model freshness vs `warn_after` / `error_after`. |
| `availablePlugins` | `[PluginInfo!]!` | Installed-vs-registry plugin status. |
| `registeredFunctions` | `[RegisteredFunction!]!` | Function routes registered by plugins. |
| `roleScopeMappings` | `[RoleScopeMapping!]!` | Role → scope mappings declared by plugins. |
| `urlScopeRequirements` | `[UrlScopeRequirement!]!` | Scopes required per URL path. |
| `uiPluginRoutes` | `[UiPluginRoute!]!` | Registered UI plugin routes. |
| `uiPluginsJson` | `JSON` | The merged UI plugin manifest. |
| `registeredFlows` | `[RegisteredFlow!]!` | Flows registered by plugins. |
| `eventLogs(level, limit, before)` | `[EventLogEntry!]!` | Rows from `trexdb.event_log`, newest first (`limit` 1–500, default 100). |
| `agentSessions(limit, offset, agent, status)` | `[AgentSessionRow!]!` | Agent sessions. |
| `agentSession(id)` | `AgentSessionDetail` | One agent session with its turns and steps. |

### Mutations

| Operation | Returns | Description |
|-----------|---------|-------------|
| `installPlugin(packageSpec)` | `PluginResult!` | Install a plugin from the configured npm registry. |
| `uninstallPlugin(packageName)` | `PluginResult!` | Remove an installed plugin. |
| `updatePlugin(packageName, version)` | `PluginResult!` | Reinstall a plugin, optionally at a given version. A failed update returns `success: false` and keeps the installed version. |
| `loadExtension(extensionName)` | `ServiceActionResult!` | `LOAD` an engine extension. |
| `runPluginMigrations(pluginName)` | `RunMigrationResult!` | Run pending migrations for one or all plugins. |
| `startService(extension, config)` | `ServiceActionResult!` | Start a service extension. |
| `stopService(extension)` | `ServiceActionResult!` | Stop a service extension. |
| `restartService(extension, config)` | `ServiceActionResult!` | Restart a service extension. Pass the `config` listed by `trexServices` to keep the current one. |
| `testDatabaseConnection(databaseId)` | `TestConnectionResult!` | Smoke-test a federated database config. |
| `reloadSsoProviders` | `Boolean!` | No-op kept for compatibility (SSO providers are read from the database on each request). |
| `startEtlPipeline(...)` | `EtlActionResult!` | Start an ETL pipeline via the etl extension. |
| `stopEtlPipeline(name)` | `EtlActionResult!` | Stop a pipeline. |
| `transformRun(pluginName, destDb, destSchema, sourceDb, sourceSchema)` | `[TransformRunResult!]!` | Run all models. Persists deployment in `trexdb.transform_deployment` and registers HTTP endpoints. |
| `transformSeed(pluginName, destDb, destSchema)` | `[TransformSeedResult!]!` | Load CSV seeds. |
| `transformTest(pluginName, destDb, destSchema, sourceDb, sourceSchema)` | `[TransformTestResult!]!` | Run model tests. |
| `rotateAnonKey` / `rotateServiceRoleKey` | `String!` | Re-issue the legacy anon / service-role JWT key (see [Secret rotation](../operations/secret-rotation)). |
| `rotatePublishableKey` / `rotateSecretKey` | `String!` | Re-issue the `sb_publishable_` / `sb_secret_` key. |

Every custom query and mutation asserts `app.user_role = 'admin'` and returns
`Forbidden` otherwise.

## Example Queries

```graphql
query {
  allUsers(first: 10) {
    nodes {
      id
      name
      email
      role
      createdAt
    }
  }
}

query {
  trexClusterStatus {
    totalNodes
    activeQueries
    queuedQueries
    memoryUtilizationPct
  }
  trexExtensions {
    extensionName
    loaded
    extensionVersion
  }
}
```

## Subscriptions

The schema includes the v4 simple-subscriptions plugin (a `listen(topic:)`
subscription backed by Postgres `LISTEN`/`NOTIFY`), but the GraphQL WebSocket
transport is not enabled (`grafserv.websockets` is not set in
`core/server/postgraphile.ts`), so subscriptions are not served over
`/trex/graphql`. For live updates use the [Realtime API](realtime).
