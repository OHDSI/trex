---
sidebar_position: 3
---

# MCP Server

Trex ships a [Model Context Protocol](https://modelcontextprotocol.io/) server that
exposes the management surface (users, roles, plugins, databases, the analytical
catalog, transforms, observability, etc.) as 67 typed tools across 15 categories.
AI assistants connect with a Bearer API key.

The MCP surface mirrors the dashboard's admin GraphQL API — anything the admin UI
can do, an agent can do over MCP.

## Endpoint

The server uses the MCP **Streamable HTTP** transport.

| Method | Path | Description |
|--------|------|-------------|
| POST | `/trex/mcp` | Create a session (an `initialize` request without `mcp-session-id`) or send a request on an existing one. |
| GET | `/trex/mcp` | Open the server-to-client stream for an existing session (requires `mcp-session-id`). |
| DELETE | `/trex/mcp` | Close a session. |

Send `Accept: application/json, text/event-stream` on POST and GET. An `Accept`
header that allows neither type (nor a wildcard) is rejected with `415` before it
reaches the transport.

## Authentication

Every request requires a Bearer token API key:

```
Authorization: Bearer trex_<48-hex-characters>
```

A key is accepted only if it is not revoked or expired and belongs to a user who
is an **admin** and not banned. Issue keys via:

- Web UI → Profile → API Keys (admins)
- The `api-key-create` MCP tool (with an existing key)
- `POST ${BASE_PATH}/api/api-keys` with `{ "name", "expiresAt"? }`, authenticated
  with an admin's Bearer access token (`GET` lists the caller's keys,
  `DELETE …/api-keys/:id` revokes one)
- `TREX_INITIAL_API_KEY_NAME`: at boot, if `trexdb.api_key` is empty, a key with
  this name is created for the oldest admin (only its prefix is logged)

The `sbp_…` prefix is also accepted (issued by the CLI login flow and
`POST ${BASE_PATH}/api/cli-token`) and validates against the same `trexdb.api_key`
table.

## Session Management

- Sessions are tracked via the `mcp-session-id` request header.
- A session is bound to the key's user; using it with another user's key returns
  `403`.
- Maximum 100 concurrent sessions; beyond that new sessions get `503`.
- Sessions expire after 30 minutes of inactivity.

## Tools

67 tools. Parameters marked `?` are optional.

### Users (5)

| Tool | Parameters | Description |
|------|------------|-------------|
| `user-list` | `includeDeleted?`, `search?` | List users (soft-deleted excluded unless `includeDeleted`); `search` matches name or email. |
| `user-get` | `userId` | Look up a user by ID, including assigned application roles. |
| `user-create` | `name`, `email`, `password?`, `role?` (`admin`/`user`) | Create a user. Without a password the account is SSO-only. |
| `user-update-role` | `userId`, `role` (`admin`/`user`) | Change a user's system role. |
| `user-ban` | `userId`, `banned`, `reason?`, `expiresAt?` | Ban or unban a user. Banned users cannot log in or use API keys. |

### Sessions (2)

| Tool | Parameters | Description |
|------|------------|-------------|
| `session-list` | `userId?`, `includeExpired?` | List user sessions (`trexdb.session`); expired ones are excluded by default. |
| `session-revoke` | `sessionId` | Delete a session, forcing the user to log in again. |

### Roles (6)

Application roles, separate from the system `admin`/`user` role.

| Tool | Parameters | Description |
|------|------------|-------------|
| `role-list` | `search?` | List application roles. |
| `role-create` | `name`, `description?` | Create a role. |
| `role-update` | `roleId`, `name?`, `description?` | Rename a role or edit its description. |
| `role-delete` | `roleId` | Delete a role; its user assignments are cascade-deleted. |
| `user-role-assign` | `userId`, `roleId` | Assign a role to a user. |
| `user-role-remove` | `userId`, `roleId` | Unassign a role. |

### API Keys (3)

| Tool | Parameters | Description |
|------|------------|-------------|
| `api-key-list` | — | List all API keys (prefix, user, last use, expiry, revocation; never the full key). |
| `api-key-create` | `userId`, `name`, `expiresAt?` | Issue a new `trex_` key for an admin user. The key is shown once. |
| `api-key-revoke` | `keyId` | Revoke a key. |

### SSO (3)

| Tool | Parameters | Description |
|------|------------|-------------|
| `sso-list` | — | List configured SSO providers (secrets omitted). |
| `sso-save` | `id`, `displayName`, `clientId`, `clientSecret`, `enabled?` | Update a provider's display name, client id/secret or enabled flag (empty `clientSecret` keeps the existing one). It does not set an `issuer`, so it cannot create a working provider — use `PUT ${BASE_PATH}/admin/federation/providers/:id` for that. |
| `sso-delete` | `id` | Remove a provider. Linked accounts survive and reattach if the provider is re-added under the same id. |

### Apps (4)

OAuth applications (OIDC clients) of Trex's OIDC provider.

| Tool | Parameters | Description |
|------|------------|-------------|
| `app-list` | — | List registered apps (secrets omitted). |
| `app-create` | `name`, `redirectURLs` (comma-separated), `type?` (`web`/`native`), `icon?`, `metadata?` | Register an app; the generated client secret is shown once. |
| `app-update` | `appId`, `name?`, `redirectURLs?`, `type?`, `disabled?`, `icon?`, `metadata?` | Update an app (not its secret). |
| `app-delete` | `appId` | Remove an app and its tokens, codes and consents. |

### Databases (7)

| Tool | Parameters | Description |
|------|------------|-------------|
| `database-list` | `search?` | List federated database configs. |
| `database-create` | `id`, `host`, `databaseName`, `port?` (5432), `dialect?` (`postgresql`), `description?`, `enabled?` | Add a federated database. |
| `database-update` | `id`, `host?`, `port?`, `databaseName?`, `dialect?`, `description?`, `enabled?` | Change connection metadata. |
| `database-delete` | `id` | Remove a federated database and its credentials. |
| `database-test-connection` | `databaseId` | Test the connection with stored credentials (PostgreSQL only). |
| `database-credential-save` | `databaseId`, `username`, `password`, `userScope?`, `serviceScope?` | Store / rotate credentials, one per `username` and `userScope`. |
| `database-credential-delete` | `credentialId` | Delete stored credentials. |

### Cluster (7)

| Tool | Parameters | Description |
|------|------------|-------------|
| `cluster-list-nodes` | — | List gossip members. |
| `cluster-list-services` | — | List running service extensions. |
| `cluster-get-status` | — | Aggregate cluster health. |
| `cluster-start-service` | `extension`, `config` (JSON string) | Start a service extension. |
| `cluster-stop-service` | `extension` | Stop a service extension. |
| `cluster-restart-service` | `extension`, `config` (JSON string) | Stop then start a service to apply new config. |
| `cluster-load-extension` | `extensionName` | Load a DuckDB/trexsql extension (`LOAD '<name>'`). |

### Trex Catalog (5)

| Tool | Parameters | Description |
|------|------------|-------------|
| `trexdb-list-databases` | — | List attached Trex databases. |
| `trexdb-list-schemas` | — | List schemas across databases. |
| `trexdb-list-tables` | `databaseName?`, `schemaName?` | List tables with size estimates. |
| `trexdb-list-extensions` | — | List loaded and available SQL extensions. |
| `trexdb-execute-sql` | `sql` | Run an arbitrary SQL statement on the engine. |

### ETL (3)

| Tool | Parameters | Description |
|------|------------|-------------|
| `etl-list-pipelines` | — | List CDC pipelines. |
| `etl-start-pipeline` | `name`, `databaseId`, `mode` (`copy_and_cdc`/`cdc_only`/`copy_only`), `publication?`, `schema?`, `batchSize?`, `batchTimeoutMs?`, `retryDelayMs?`, `retryMaxAttempts?` | Start a pipeline. |
| `etl-stop-pipeline` | `name` | Stop a pipeline. |

### Migrations (2)

| Tool | Parameters | Description |
|------|------------|-------------|
| `migration-list` | `pluginName?` (`core` or a plugin) | Migration status for core + every plugin that ships migrations. |
| `migration-run` | `pluginName?` | Run pending migrations for core and/or a named plugin. |

### Plugins (6)

| Tool | Parameters | Description |
|------|------------|-------------|
| `plugin-list` | — | Installed and available plugins. |
| `plugin-install` | `packageSpec` | Install a plugin from the configured npm registry (loads on next restart). |
| `plugin-update` | `packageName`, `version?` | Update an installed plugin to a new (or latest) version. |
| `plugin-uninstall` | `packageName` | Remove an installed plugin. |
| `plugin-get-info` | `pluginName` | Read a plugin's `package.json` / `trex` config and migration status. |
| `plugin-function-invoke` | `path`, `method?` (default `GET`), `headers?` (JSON string), `body?` | Send an HTTP request to a function route on the local server and return status, headers and body. |

### Transforms (7)

dbt-style ELT projects bundled with plugins. `pluginName` comes from
`transform-list-projects`; `destDb`/`destSchema` name the target catalog/schema
and `sourceSchema` the read schema. Prefer `transform-plan` before
`transform-run`.

| Tool | Parameters | Description |
|------|------------|-------------|
| `transform-list-projects` | — | List transform projects provided by installed plugins. |
| `transform-compile` | `pluginName` | Compile models and inspect the DAG (no mutation). |
| `transform-plan` | `pluginName`, `destDb`, `destSchema`, `sourceSchema` | Dry-run: show what each model would do and why. |
| `transform-run` | `pluginName`, `destDb`, `destSchema`, `sourceSchema` | Materialize models into the destination (mutates), then register endpoints. |
| `transform-seed` | `pluginName`, `destDb`, `destSchema` | Load CSV seed data into the destination. |
| `transform-test` | `pluginName`, `destDb`, `destSchema`, `sourceSchema` | Run the project's data tests. |
| `transform-freshness` | `pluginName`, `destDb`, `destSchema` | Report source-data freshness vs warn/error thresholds. |

### Observability (1)

| Tool | Parameters | Description |
|------|------------|-------------|
| `event-log-list` | `level?`, `limit?` (1–500, default 100), `before?` | List `trexdb.event_log` entries newest-first; `before` paginates by id. |

### Introspection (6)

Read-only views into the live plugin/function registries — useful for an agent
to understand what a deployment exposes before acting. None take parameters.

| Tool | Description |
|------|-------------|
| `introspect-functions` | Registered edge/plugin functions and their entry points. |
| `introspect-flows` | Registered workflow flows (name, entrypoint, image, tags). |
| `introspect-ui-routes` | Plugin-provided UI routes (urlPrefix → plugin/fsPath). |
| `introspect-role-scopes` | Role → authorization-scope mapping. |
| `introspect-url-scopes` | Protected path → required-scope mapping. |
| `introspect-plugins-json` | The merged `plugins.json` manifest the frontend consumes. |

## Resources

| URI | Description |
|-----|-------------|
| `trex://plugin-development-guide` | Plugin development guide (Markdown). |

## Client Configuration

### Claude Desktop

```json
{
  "mcpServers": {
    "trexsql": {
      "url": "http://localhost:8001/trex/mcp",
      "headers": {
        "Authorization": "Bearer trex_your_api_key_here"
      }
    }
  }
}
```

### Generic HTTP Client

```bash
curl -N -X POST http://localhost:8001/trex/mcp \
  -H "Authorization: Bearer trex_…" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl","version":"1.0"}}}'
```

The response carries an `mcp-session-id` header; send it on every following
request:

```bash
curl -N -X POST http://localhost:8001/trex/mcp \
  -H "Authorization: Bearer trex_…" \
  -H "mcp-session-id: <id>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
```
