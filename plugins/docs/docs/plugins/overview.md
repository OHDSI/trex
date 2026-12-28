---
sidebar_position: 1
---

# Plugin System Overview

trexsql has a plugin system that extends the management application with custom API endpoints, UI pages, and workflow definitions. Plugins are standard NPM packages with a `trex` configuration block in `package.json`. Plugin-owned schema migrations are declared with `trex.migrations` and applied by the [`migration` extension](../sql-reference/migration).

## Plugin Types

| Type | Purpose | Key |
|------|---------|-----|
| **Function** | HTTP API endpoints via Deno workers | `trex.functions` |
| **UI** | Static frontend assets and navigation items | `trex.ui` |
| **Flow** | Prefect workflow deployments | `trex.flow` |
| **Transform** | Data transformation projects with model endpoints | `trex.transform` |
| **Agent** | AI agents running on the eve-compatible agents runtime | `trex.agents` |
| **Memory** | Knowledge brains (schema-isolated knowledge stores) imported from git or in-package content, searchable by linked agents | `trex.memory` |
| **Skills** | Skill packs (markdown skills + supporting files, optional MCP connections) injected into targeted agents, deployable while the agent is running | `trex.skills` |
| **Migrations** | Versioned SQL (`migrations/V<n>__<name>.sql`) applied to a plugin-owned schema at boot | `trex.migrations` |
| **Provision** | A module run with a superuser SQL executor before any other plugin loads, to create roles, schemas and grants | `trex.provision` |

A single plugin can combine multiple types. Agents, skills and memory are only
accepted from the trusted scopes `@trex/` and `@ohdsi/`; provision from those
plus `@data2evidence/`.

## Plugin Lifecycle

```mermaid
flowchart TD
    Startup["Server Startup"] --> Prov["Run trex.provision modules"]
    Prov --> Scan["Scan PLUGINS_DEV_PATH (dev-first), then PLUGINS_PATH"]
    Scan --> ReadPkg["Read package.json"]
    ReadPkg --> RegUI["Register UI routes"]
    ReadPkg --> RegTx["Register transforms (recover endpoints from trexdb.transform_deployment)"]
    ReadPkg --> RegFn["Run init functions, register function routes"]
    ReadPkg --> RegFlow["Register Prefect flows"]
    ReadPkg --> RegSkills["Register skill packs (trusted scopes)"]
    ReadPkg --> RegAgent["Register agent workers (trusted scopes)"]
    ReadPkg --> RegMem["Collect memories (trusted scopes)"]
    RegUI --> Migrate["Apply trex.migrations"]
    RegTx --> Migrate
    RegFn --> Migrate
    RegFlow --> Migrate
    RegSkills --> Migrate
    RegAgent --> Migrate
    RegMem --> Migrate
    Migrate --> MemWorker["Mount shared memory worker"]
    MemWorker --> EnsureRoles["ensureRolesExist — insert into trexdb.role"]
    EnsureRoles --> Ready["Server listening"]
    Ready --> Deferred["Run afterListen init functions"]
```

## Plugin Discovery

Plugins are scanned from two directories at server startup:

- **`PLUGINS_PATH`** (default: `./plugins`) — production plugins
- **`PLUGINS_DEV_PATH`** (default: `./plugins-dev`) — development plugins, always scanned (no `NODE_ENV` check)

Both accept a colon-separated list of directories. The dev path is scanned first (dev-first, higher priority), then the production path; a plugin whose short name is already registered is skipped. The scanner walks each directory, enters scoped packages (those starting with `@`), and reads `package.json` from each subdirectory. The short name is derived from the package name (e.g., `@trex/my-plugin` becomes `my-plugin`). The URL scope segment is derived from the package **scope**, not the short name — `@trex/...` yields a `/trex` segment.

## Plugin Installation

Plugins can be installed via SQL using the [tpm extension](../sql-reference/tpm):

```sql
SELECT * FROM trex_plugin_install_with_deps('@trex/my-plugin@1.0.0', './plugins');
```

Or through the `installPlugin` GraphQL mutation used by the admin UI. Installed plugins are picked up at the next restart.

## Authorization

Plugins can define custom roles and scopes for fine-grained access control:

```json
{
  "trex": {
    "functions": {
      "roles": {
        "my-plugin-admin": ["my-plugin:read", "my-plugin:write"]
      },
      "scopes": [
        { "path": "^/plugins/trex/my-plugin/admin", "scopes": ["my-plugin:write"] }
      ]
    }
  }
}
```

- Roles are auto-created in the `trexdb.role` database table at startup
- Scope `path` values are regular expressions matched against the request path (ignoring case on `@trex/` and `@ohdsi/` routes)
- Admin users bypass all scope checks
- Plugin routes are protected by auth context and authorization middleware; see [Function Plugins → Roles & Scopes](function-plugins#roles--scopes) for the exact rules
