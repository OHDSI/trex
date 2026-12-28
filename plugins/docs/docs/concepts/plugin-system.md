---
sidebar_position: 3
---

# Plugin System

Trex plugins are NPM packages that contribute to a running deployment without
forking the core. Each plugin can ship some mix of UI assets, HTTP function
workers, Prefect flows, schema migrations, dbt-like transformation projects,
AI agents, skill packs, knowledge memories, and boot-time database
provisioning. This page explains *how* the plugin loader works; for per-type
configuration syntax, see [Plugins](../plugins/overview).

## Why NPM packages

A plugin is a regular `package.json` package with a `trex` block:

```json
{
  "name": "@trex/my-plugin",
  "version": "1.0.0",
  "trex": {
    "functions": { ... },
    "ui": { ... },
    "migrations": { ... }
  }
}
```

Three things follow from "it's an NPM package":

1. **Versioning and distribution** are inherited from the npm registry — no
   custom plugin format, no custom registry.
2. **Dependencies** are resolved by `tpm` (Trex's package manager) the same way
   `npm install` resolves them, so plugins can depend on each other.
3. **Discovery** is a directory scan: any `package.json` with a `trex` block
   inside `PLUGINS_DEV_PATH` (default `./plugins-dev`) or `PLUGINS_PATH`
   (default `./plugins`) is a plugin. Both variables accept a colon-separated
   list of directories.

The same `trex` block also carries non-server-plugin entries. A `trex.core`
entry (with a `name`) marks a loadable SQL/native engine extension — `pool`,
`db`, `runtime` (core name `as`), `atlas` (`circe`), `hana` (`hana_scan`),
`webapi`, and friends carry one. Those are loaded by the `trex` binary from
`EXTENSION_DIR`, not by the plugin loader (which logs `core` as an unknown
plugin type and moves on); see [Concepts → Architecture](architecture) for
the extension catalog.

## Discovery and loading

```mermaid
flowchart TD
    Boot["Server boot"] --> Prov["Provision pre-pass<br/>run trex.provision modules"]
    Prov --> Pre["Pre-pass: collect trex.memory names<br/>and trex.skills packs"]
    Pre --> Scan["Scan PLUGINS_DEV_PATH, then PLUGINS_PATH"]
    Scan --> ReadPkg["Read each package.json"]
    ReadPkg --> Decide{Has trex block?}
    Decide -->|No| Ignore[Skip]
    Decide -->|Yes| Loaders["Dispatch trex keys in order:<br/>ui, transform, functions, flow,<br/>skills, agents, memory"]
    Loaders --> UI["ui.ts<br/>static routes + nav"]
    Loaders --> Tx["transform.ts<br/>recover endpoints"]
    Loaders --> Fns["function.ts<br/>init workers, then routes"]
    Loaders --> Flow["flow.ts<br/>Prefect deployments"]
    Loaders --> Skills["skills.ts<br/>stage skill packs"]
    Loaders --> Agent["agents.ts<br/>agent workers"]
    Loaders --> Mem["memory.ts<br/>collect memories"]
    Loaders --> Mig["migrations<br/>collect target"]
    UI --> Apply
    Tx --> Apply
    Fns --> Apply
    Flow --> Apply
    Skills --> Apply
    Agent --> Apply
    Mem --> Apply
    Mig --> Apply["Apply plugin migrations<br/>trex_migration_run_schema"]
    Apply --> MemMount["Mount the shared memory worker"]
    MemMount --> Roles["ensureRolesExist<br/>insert into trexdb.role"]
    Roles --> Listen["server.listen"]
    Listen --> Deferred["Run afterListen init functions"]
```

`Plugins.initPlugins` (`core/server/plugin/plugin.ts`) drives the scan. Dev
directories are scanned first, and a plugin whose short name (the package name
without its scope) is already registered is skipped, so a copy in
`PLUGINS_DEV_PATH` shadows the same package in `PLUGINS_PATH`. Within one
plugin, `trex` keys are dispatched in a fixed order — UI before functions, so a
UI's static handler gets the first chance at a shared URL prefix and falls
through to the function for paths that aren't files on disk.

Each loader lives in `core/server/plugin/<type>.ts` and is responsible for one
plugin type's lifecycle. The plugin's package directory becomes the working
directory for path resolution — `trex.functions.api[0].function = "/foo"`
means `<plugin-dir>/foo`.

## Plugin types

| Type | Key | Loader | What it adds |
|------|-----|--------|--------------|
| **Function** | `functions` | `plugin/function.ts` | HTTP endpoints powered by Deno EdgeRuntime workers. Each worker runs in isolation with configurable env vars, Deno permissions, resource limits, and an optional ESZIP bundle. |
| **UI** | `ui` | `plugin/ui.ts` | Static frontend assets with optional SPA fallback, a top-nav entry in the web shell (`ui.nav`, mounted as a single-spa parcel), and `uiplugins` navigation JSON. |
| **Flow** | `flow` | `plugin/flow.ts` | Prefect deployments registered against `PREFECT_API_URL`. The image, work pool and queue, concurrency limits, and image-tag overrides are read from the plugin config and environment. |
| **Transform** | `transform` | `plugin/transform.ts` | dbt-like SQL projects whose models compile, materialize, and serve as JSON / CSV / Arrow HTTP endpoints. Endpoints persist across restarts via `trexdb.transform_deployment`. |
| **Skills** | `skills` | `plugin/skills.ts` | Skill packs (markdown skills plus supporting files, optional MCP connections) injected into targeted agents. Trusted scopes only. See [Plugins → Skill Plugins](../plugins/skill-plugins). |
| **Agent** | `agents` | `plugin/agents.ts` | AI agents running as Deno workers on the eve-compatible agents runtime, reached through the function proxy. Sessions/turns/steps persist to the `agents` schema. Trusted scopes only. See [Plugins → Agent Plugins](../plugins/agent-plugins). |
| **Memory** | `memory` | `plugin/memory.ts` | Knowledge brains — each declared memory is a schema-isolated knowledge store (`memory_<name>`) served by one shared in-runtime worker. Sources (git repos or in-package directories) import at boot; agents link to a memory by name for search/recall/capture tools. Trusted scopes only. See [Plugins → Memory Plugins](../plugins/memory-plugins). |
| **Migrations** | `migrations` | `plugin/plugin.ts` | `{ "schema": "...", "database": "_config" }` — the `V<n>__<name>.sql` files in the plugin's `migrations/` directory are applied to that schema with [`trex_migration_run_schema`](../sql-reference/migration) after the scan, on every boot (applied versions are tracked, so it is idempotent). `database` defaults to `_config`. The admin `runPluginMigrations` GraphQL mutation re-runs them. |
| **Provision** | `provision` | `plugin/provision.ts` | `{ "module": "./index.ts" }` — a module whose default export receives a superuser SQL executor and runs **before** the plugin scan, so the roles, schemas and grants it creates exist before init functions and migrations connect. A failure aborts boot. Limited to `@trex/`, `@ohdsi/` and `@data2evidence/` packages. |

"Trusted scopes" are the packages named `@trex/...` or `@ohdsi/...`
(`TRUSTED_PLUGIN_SCOPES` in `plugin/function.ts`). The scope also decides how
function routes are mounted and authenticated — see
[Plugins → Function Plugins](../plugins/function-plugins#route-mounting-and-scopes).

A single plugin can contribute multiple types — most non-trivial plugins
combine UI + functions, and agent plugins usually add `migrations`.

## Authorization model

Plugins shape Trex's authorization in two ways:

1. **`trex.functions.roles`** declares named scope bundles. The loader merges
   these into a global `ROLE_SCOPES` map; after the scan, `ensureRolesExist`
   inserts any role name missing from `trexdb.role`, so roles are assignable
   from the admin UI / MCP.
2. **`trex.functions.scopes`** declares URL-pattern → required-scope entries
   (`{ path, scopes, httpMethods?, datasetId? }`). `path` is a regular
   expression tested against the request URL. The loader appends entries to a
   global list (`REQUIRED_URL_SCOPES`).

For routes of trusted-scope plugins, the `pluginAuthz` middleware
(`core/server/middleware/plugin-authz.ts`) applies the list:

- callers whose `app.user_role` is `admin` (admins, and the `service_role`
  key) bypass every scope check;
- a request with no authenticated user gets `401`;
- the scopes of **every** matching pattern are collected; if no pattern
  matches, the request is allowed;
- otherwise the caller must hold at least one of those scopes through a role
  assigned in `trexdb.user_role`, or gets `403`.

Routes of other scopes (e.g. `@data2evidence/...`) use `d2eAuthn` instead,
which verifies the external IdP token and picks the *first* entry matching
both path and `httpMethods`, requires all of its scopes, and denies routes no
entry covers.

See [Concepts → Auth Model](auth-model) for the broader auth narrative.

## What runs where

```mermaid
flowchart LR
    subgraph Express["Express HTTP server"]
        FunctionRoutes["Function routes"]
        UIStatic["UI static routes"]
        TransformEP["Transform endpoints"]
        AgentRoutes["Agent routes (via function proxy)"]
        MemoryRoutes["Memory routes (via function proxy)"]
    end

    subgraph DenoRuntime["Deno EdgeRuntime"]
        FnWorker1["Function worker"]
        FnWorker2["Function worker"]
        InitWorker["Init worker"]
        AgentWorker["Agent runtime worker"]
        MemoryWorker["Memory worker"]
    end

    subgraph TrexEngine["Trex Engine"]
        TrexQuery["trex_transform_run / SQL"]
    end

    subgraph PG["PostgreSQL"]
        Migrations["Plugin migrations"]
        Roles["trexdb.role / trexdb.user_role"]
        AgentState["agents schema<br/>sessions / turns / steps"]
        MemorySchemas["memory_&lt;name&gt; schemas<br/>one per declared memory"]
    end

    subgraph Prefect["Prefect API"]
        FlowDeploy["Flow deployments"]
    end

    FunctionRoutes --> FnWorker1
    FunctionRoutes --> FnWorker2
    TransformEP --> TrexQuery
    AgentRoutes --> AgentWorker
    AgentWorker --> AgentState
    MemoryRoutes --> MemoryWorker
    MemoryWorker --> MemorySchemas
    AgentWorker -.->|linked memory tools| MemoryWorker
    UIStatic -.->|served from disk| UIStatic
```

Every layer is independent — a plugin that registers only UI routes never
touches Deno workers, and a migration-only plugin never appears in the HTTP
surface. The loaders fail open: if one plugin's loader throws, the others
still run.

## Plugin installation

Three install paths, all converging on directories the scanner reads:

- **Bundled** in the runtime image during `docker build` — the `@trex/*` npm
  packages are linked into `PLUGINS_PATH` (`/usr/src/plugins/@trex`), and the
  plugins built from this repository (web, notebook, docs, storage, postgrest,
  aithon, studio, …) are copied into `PLUGINS_DEV_PATH` (`/usr/src/plugins-dev`).
- **Installed at runtime** via the `installPlugin` GraphQL mutation or the
  `trex_plugin_install_with_deps()` SQL function (the `tpm` extension), which
  resolves dependencies against `TPM_REGISTRY_URL` and installs into
  `PLUGINS_PATH`.
- **Mounted from disk** via a bind mount in `docker-compose.dev.yml` for
  development.

After install, the server picks the plugin up on the next restart; there is no
live re-scan. The one exception is `POST /trex/api/plugins/register` (admin
only), which registers a single plugin directory immediately through
`Plugins.registerFromPath`. The directory must lie under `DEVX_WORKSPACE_DIR`
(default `/tmp/devx-workspaces`) or `/var/devx-workspaces`; devx uses this for
its apps, and re-registers the ones an admin registered at every boot.

## Next steps

- [Plugins → Overview](../plugins/overview) for per-type configuration syntax.
- [Tutorial: Build a plugin](../tutorials/build-a-plugin) for a working
  example you can copy.
- [SQL Reference → tpm](../sql-reference/tpm) for the package-manager
  extension's SQL surface.
