---
sidebar_position: 4
---

# Function Plugins

Function plugins register HTTP API endpoints powered by Deno EdgeRuntime workers.
Each function runs in an isolated worker with configurable permissions, secrets
injection, resource limits, and optional ESZIP bundles.

## Configuration

```json
{
  "trex": {
    "functions": {
      "env": {
        "_shared": {
          "DATABASE_URL": "${DATABASE_URL}",
          "API_KEY": "${MY_API_KEY:-}"
        },
        "production": {
          "FEATURE_FLAG": "on"
        }
      },
      "roles": {
        "my-plugin-admin": ["my-plugin:read", "my-plugin:write"],
        "my-plugin-viewer": ["my-plugin:read"]
      },
      "scopes": [
        { "path": "^/plugins/trex/my-plugin/admin", "scopes": ["my-plugin:write"] },
        { "path": "^/plugins/trex/my-plugin", "scopes": ["my-plugin:read"] }
      ],
      "api": [
        {
          "source": "/my-plugin",
          "function": "/functions",
          "env": "production",
          "imports": "/functions/import_map.json",
          "eszip": "/dist/bundle.eszip",
          "allowHostFsAccess": false,
          "permissions": { "net": ["api.example.com"] }
        }
      ],
      "init": [
        {
          "function": "/functions/setup.ts",
          "waitfor": "http://localhost:5432",
          "delay": 1000
        }
      ]
    }
  }
}
```

## API Routes

Each entry in `api` registers an Express handler for the bare path and every
sub-path (`{source}` and `{source}/*`). For trusted-scope plugins the path is
`${PLUGINS_BASE_PATH}{scopePrefix}{source}` (default
`/plugins/<scope>/<source>`) — see
[Route mounting and scopes](#route-mounting-and-scopes).

| Field | Type | Description |
|-------|------|-------------|
| `source` | string | URL path. For trusted-scope plugins, mounted under `${PLUGINS_BASE_PATH}` plus the plugin's scope prefix. |
| `function` | string | Path to the worker **directory** (containing `index.ts`), relative to the plugin directory. The Deno EdgeRuntime resolves the entrypoint inside the directory. Pointing at a specific `.ts` file fails with `could not find an appropriate entrypoint`. |
| `env` | string | Selects the per-environment env block to merge with `_shared`. Typically `production`, `development`, or omitted. |
| `imports` | string | Path to a Deno import map / `deno.json`. Values containing `:` (URLs, specifiers) are passed through; anything else is resolved against the plugin directory. |
| `eszip` | string | Path to a prebuilt ESZIP bundle, relative to the plugin directory. When set and the file exists, the worker loads from the bundle instead of source; a missing bundle falls back to source. |
| `allowHostFsAccess` | bool | Host filesystem access for the worker. **Default `true`** — set `false` to opt out. |
| `requiredRole` | string | Only users holding this application role, admins and the service role may call this route or anything under it. Trex creates the role at boot. Applies to `@trex` and `@ohdsi` plugins. |
| `adminOnly` | bool | Only admins and the service role may call this route. Applies to `@trex` and `@ohdsi` plugins. Default `false`. |
| `permissions` | object | Deno permissions object passed straight to the worker (e.g. `{ net: [...], read: [...] }`). |
| `memoryLimitMb` | number | Per-worker memory cap. Default `4096`. |
| `workerTimeoutMs` | number | Worker wall-clock lifetime. Default `1800000` (30 minutes). |
| `cpuTimeSoftLimitMs` | number | CPU soft limit. Default `60000000`. |
| `cpuTimeHardLimitMs` | number | CPU hard limit. Default `120000000`. |

All HTTP methods route to the worker under the registered path. Requests pass
through the shared API rate limiter before authentication.

Workers are created with TypeScript decorator metadata enabled
(`typescript_with_metadata`), so NestJS/TypeORM-style functions work unchanged.

Responses with `text/event-stream` or `application/x-ndjson` content types are
streamed to the client as they arrive; when the client disconnects, the worker
request is aborted. Other responses are buffered (binary bodies are passed
through as bytes).

## Route mounting and scopes

How a function route is mounted and authenticated depends on the npm scope of
the plugin's package name (`TRUSTED_PLUGIN_SCOPES` in
`core/server/plugin/function.ts`):

| Package scope | Route | Authentication |
|---------------|-------|----------------|
| `@trex/...`, `@ohdsi/...` (trusted) | `${PLUGINS_BASE_PATH}/<scope>{source}`, e.g. `/plugins/trex/devx-api` | `authContext` + `pluginAuthz` (trex session JWT, `apikey`) |
| any other scope (e.g. `@data2evidence/...`) | the bare `{source}`, e.g. `/analytics-svc` | `d2eAuthn` — verifies the external IdP token and enforces the role/URL-scope table |

Functions are also reachable from other workers without HTTP: each one is
registered under `<package-name><function>` and `<short-name><function>`
(e.g. `@trex/postgrest/functions` and `postgrest/functions`) for the runtime's
in-process request bus. The core server uses the same handlers to serve
`/trex/rest/v1` (postgrest) and `/trex/storage/v1` (storage).

## Init Hooks

`functions.init[]` runs one-shot setup workers at server startup:

| Field | Description |
|-------|-------------|
| `function` | Path to the init script. |
| `env` | Environment block to merge. |
| `imports` | Import map path (same rules as `api[].imports`). |
| `eszip` | Optional ESZIP bundle for the init worker; falls back to source (with a warning) if the file is missing. |
| `waitfor` | URL to poll (every 3 s) until reachable before running. |
| `waitforEnvVar` | Name of an env var whose value to use as `waitfor` URL. |
| `delay` | Milliseconds to wait after the worker exits. |
| `allowHostFsAccess` | Host filesystem access for the init worker. Default `true`. |
| `decoratorType` | Decorator transpilation mode. Default `typescript_with_metadata`. |
| `afterListen` | When `true`, runs the init once the HTTP server is listening instead of during boot. Boot does not wait for it. Use this for an init that has to call trex's own HTTP API — nothing is listening yet during the normal, pre-listen init phase. |

Init workers run sequentially in declaration order, and a plugin's `api`
routes are registered only after its (non-deferred) init workers have run.
`afterListen` inits are a separate queue, also run one at a time in
registration order, after the server starts listening; a plugin registered
after boot (e.g. a devx app registered via `Plugins.registerFromPath`) with an
`afterListen` init runs it immediately rather than waiting for a listen event
that has already happened.

## Roles & Scopes

Plugins ship their own authorization model. The loader merges plugin roles into
the global `ROLE_SCOPES` map and appends `scopes[]` entries to the URL-scope
list (`REQUIRED_URL_SCOPES`).

| `scopes[]` field | Description |
|------------------|-------------|
| `path` | Regular expression tested against the request path, without the query string. Include the full mounted path, e.g. `^/plugins/trex/my-plugin/admin`. A plugin with a `path` that does not compile is logged and its functions are not loaded. |
| `scopes` | Scope strings the pattern requires. |
| `httpMethods` | _(optional)_ Methods the entry applies to. Honoured by `d2eAuthn` only. |
| `datasetId` | _(optional)_ Request key carrying a dataset id. Honoured by `d2eAuthn` only. |

- Roles are auto-created in `trexdb.role` at startup (via `ensureRolesExist`,
  after the plugin scan).
- Callers whose platform role is `admin` (including the `service_role` key)
  bypass every scope check.
- On trusted-scope routes (`pluginAuthz`), a request without an authenticated
  user gets `401`. The scopes of **all** patterns matching the URL are
  collected, ignoring case because routes do too; a URL no pattern matches is
  open to any authenticated user.
  Otherwise the caller must hold **at least one** of the collected scopes
  through a role assigned in `trexdb.user_role`, or gets `403`.
- On other routes (`d2eAuthn`), the **first** entry matching path and method
  governs, **all** of its scopes are required, and a route no entry covers is
  denied.

## Environment Variables

Workers receive a merged env map composed of:

1. `_shared` from the plugin config (with `${VAR}` substitution).
2. The block named by the `api[].env` field, if any.
3. `TREX_FUNCTION_PATH` — absolute path to the plugin directory.
4. `SERVICE_ROUTES`, when set on the server.
5. With `D2E_COMPAT=true` only: `DATABASE_CREDENTIALS` (the live database
   registry) and, for `@data2evidence/` plugins found by the boot-time scan,
   `SUPABASE_SERVICE_ROLE_KEY`.

Plugin workers do **not** receive auto-injected database secrets. The 30s-TTL
decrypted-secrets injection (from `trexdb.secret`) applies to the trex serverless
functions runtime, not to plugin workers — surface any secrets a plugin needs
through `_shared` / the `env` block with `${VAR}` substitution.

A plugin registered at runtime (a devx app, `POST /trex/api/plugins/register`)
can only substitute `BASE_PATH`, `PLUGINS_BASE_PATH`, `BETTER_AUTH_URL`,
`PUBLIC_FQDN`, `NODE_ENV`, `LOG_LEVEL`, `TZ` and the names listed in
`DEVX_APP_ENV_ALLOWLIST`; anything else counts as unset. Installed plugins are
not limited.

Substitution syntax (in the plugin config — not at runtime in the worker):

| Pattern | Behavior |
|---------|----------|
| `${VAR}` | Value of env var (empty string if unset). |
| `${VAR:-default}` | Value or default if unset/empty. |
| `${VAR-default}` | Value or default if unset. |
| `${VAR:?error}` | Throw if unset/empty. |
| `${VAR?error}` | Throw if unset. |
| `${VAR:+alternate}` | Alternate if set and non-empty, else empty. |
| `${VAR+alternate}` | Alternate if set, else empty. |

## Auth Context

The proxy rebuilds the request headers before they reach the worker
(`core/server/plugin/worker-headers.ts`):

| Header | Source |
|--------|--------|
| `x-user-id` | Verified user id — `pgSettings["app.user_id"]` (trusted scopes) or the verified IdP subject (`d2eAuthn`) |
| `x-user-role` | `pgSettings["app.user_role"]` |

Client-supplied `x-user-id` / `x-user-role` headers are always stripped, so a
worker can trust them. The original `Authorization` header is forwarded;
`accept-encoding`, `content-length` and `transfer-encoding` are stripped
because the proxy rebuilds the body.

## Development Hot Reload

With `DEVX_HOT_RELOAD=true`, functions whose files live under
`DEVX_WORKSPACE_DIR` (default `/tmp/devx-workspaces`) get a fresh worker,
built from source without the module cache, on every request. On such stacks
an authenticated request may also send `x-devx-serve-from: <absolute path>` to
run a registered function from a copy of its plugin inside the workspace (same
package name required); the response carries `x-devx-served-from`. Without
`DEVX_HOT_RELOAD=true` the header is ignored and stripped.

## Worker Limits

Each request worker is bounded by (defaults):

- `memoryLimitMb` — 4096 MB.
- `workerTimeoutMs` — 30-minute worker lifetime.
- `cpuTimeSoftLimitMs` — 60 000 000 ms soft / `cpuTimeHardLimitMs` — 120 000 000 ms hard.

All four limits are configurable per-plugin via the `api` entry.

Init workers (see [Init Hooks](#init-hooks)) use a separate, non-configurable set
of limits: 1000 MB memory, a 3-minute timeout, and 100 000 / 200 000 ms CPU
soft/hard limits.
