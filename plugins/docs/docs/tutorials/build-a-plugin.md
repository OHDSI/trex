---
sidebar_position: 7
---

# Build a plugin

This walkthrough builds a minimal Trex plugin in 10 minutes. The plugin
contributes one HTTP function endpoint and one navigation entry in the
plugin navigation JSON. After you finish, you'll have a working pattern to
extend.

It assumes [Quickstart: Deploy](../quickstarts/deploy) is running. The
default `docker-compose.yml` is image-only — it doesn't mount any host
source — so Step 5 bind-mounts the plugin directory into the `trex-server`
service, which runs the HTTP server and the function workers.

## 1. Create the plugin directory

Plugins live under `plugins-dev/` while you develop them — the loader
scans `PLUGINS_DEV_PATH` (`/usr/src/plugins-dev` in the image) on every
startup, before the installed plugins in `PLUGINS_PATH`. Create, next to
`docker-compose.yml`:

```bash
mkdir -p plugins-dev/@trex/hello/functions
cd plugins-dev/@trex/hello
```

## 2. Write `package.json`

```json
{
  "name": "@trex/hello",
  "version": "0.1.0",
  "trex": {
    "functions": {
      "env": {
        "_shared": {
          "GREETING": "${GREETING:-Hello}"
        }
      },
      "api": [
        {
          "source": "/hello",
          "function": "/functions"
        }
      ]
    },
    "ui": {
      "uiplugins": {
        "sidebar": [
          {
            "route": "/plugins/trex/hello/",
            "label": "Hello",
            "icon": "Smile"
          }
        ]
      }
    }
  }
}
```

What's happening:

- `functions.api[0].source = "/hello"` mounts the worker at
  `${PLUGINS_BASE_PATH}<scope-prefix>/hello`. For a package in a trusted
  scope (`@trex/` or `@ohdsi/`) the scope prefix is the scope name, so
  `@trex/hello` ends up at `/plugins/trex/hello` and is guarded by Trex's
  own auth. Packages in any other scope are treated as D2E/legacy plugins:
  they mount at the bare `source` path and authenticate against the D2E
  identity provider instead, so stick to `@trex/` for this tutorial.
- `functions.api[0].function = "/functions"` points at the worker's
  **directory** (containing `index.ts`), not at a specific file. The Deno
  EdgeRuntime resolves the entrypoint inside the directory.
- `functions.env._shared.GREETING` exposes a configurable env var with a
  default. Override with `GREETING=Hi` on the Trex container.
- `ui.uiplugins.sidebar` adds an entry to the merged navigation JSON that
  Trex serves at `GET /plugins/ui` (and, with `D2E_COMPAT`, at
  `/portal/plugin.json` for the D2E portal). Its `route` should match the
  function path so clicking the entry hits the worker. The Trex web shell's
  own top nav doesn't read this JSON — it uses `trex.ui.nav`, which loads a
  single-spa bundle (see [Plugins → UI Plugins](../plugins/ui-plugins)).

No `deno.json` is needed: the runtime image's `/usr/src/deno.json` has no
`workspace` key, so a function worker in `plugins-dev/` boots without one.
Add one (and point `functions.api[].imports` at it) only when the function
needs an import map.

## 3. Write the function

`functions/index.ts`:

```typescript
Deno.serve(async (req: Request) => {
  const url = new URL(req.url);
  const userId = req.headers.get("x-user-id") ?? "anonymous";
  const userRole = req.headers.get("x-user-role") ?? "guest";
  const greeting = Deno.env.get("GREETING") ?? "Hello";
  const name = url.searchParams.get("name") ?? userId;

  return Response.json({
    message: `${greeting}, ${name}!`,
    role: userRole,
    receivedAt: new Date().toISOString(),
  });
});
```

`x-user-id` and `x-user-role` are set by the plugin proxy from the verified
auth context (see [Concepts → Auth Model](../concepts/auth-model)); any
client-supplied values are stripped. `Deno.env.get()` reads from the merged
env block.

## 4. Mount, restart and test

Bind-mount the plugin into `trex-server` by adding this line under the
service's `volumes:` in `docker-compose.yml`:

```yaml
      - ./plugins-dev/@trex/hello:/usr/src/plugins-dev/@trex/hello
```

The plugin loader scans `plugins-dev/` at startup, so recreate the service
to apply the mount and load the plugin:

```bash
docker compose up -d trex-server
```

Watch the logs:

```bash
docker compose logs trex-server --since=2m | grep hello
```

You should see something like:

```
Found plugin hello (v0.1.0) [dev] in /usr/src/plugins-dev/@trex/hello
add fn /hello @ /usr/src/plugins-dev/@trex/hello/functions
Updated UI plugins JSON
Registered plugin hello [dev]
```

Get an access token. The default deployment seeds an admin user
(`admin@trex.local` / password `password`, from migration
`V2__seed_default_admin.sql`) and the compose file enables the native login
(`TREX_IDP_ENABLED=true`), so log in directly:

```bash
TOKEN=$(curl -s -X POST 'http://localhost:8001/trex/auth/v1/token?grant_type=password' \
  -H "Content-Type: application/json" \
  -d '{"email":"admin@trex.local","password":"password"}' | jq -r .access_token)
```

Hit the endpoint. The route is registered for both `/plugins/trex/hello`
and everything below it, so the trailing slash is optional:

```bash
curl -H "Authorization: Bearer $TOKEN" \
     "http://localhost:8001/plugins/trex/hello/?name=Alice"
```

Expected output:

```json
{
  "message": "Hello, Alice!",
  "role": "admin",
  "receivedAt": "2026-05-07T10:00:00.000Z"
}
```

Without an `Authorization` header the route returns
`401 {"error":"Unauthorized"}` — the auth-context and plugin-authz
middleware apply to every route of a `@trex/` function plugin. See
[Plugins → Function Plugins](../plugins/function-plugins) for the full
request lifecycle.

The navigation entry is now part of the merged JSON:

```bash
curl -s http://localhost:8001/plugins/ui | jq .sidebar
```

## 5. Add roles and scopes (optional)

If only certain users should hit your endpoint, add to `package.json`:

```json
{
  "trex": {
    "functions": {
      "roles": {
        "hello-user": ["hello:read"]
      },
      "scopes": [
        { "path": "^/plugins/trex/hello", "scopes": ["hello:read"] }
      ],
      "api": [ ... ]
    }
  }
}
```

Each `scopes[].path` is a regular expression tested against the request
URL, so anchor it with `^`. After restart, the role `hello-user` is
auto-created in `trexdb.role`. Users with the platform `admin` role still
bypass the check; other users now need a role that carries `hello:read`
(`403 Forbidden: insufficient scopes` otherwise) — assign `hello-user` via
the admin UI (**Admin → Users**) or the `user-role-assign` MCP tool.

## What just happened

The plugin loader read your `package.json`, dispatched to the UI and
function loaders, registered Express routes at `/plugins/trex/hello` and
`/plugins/trex/hello/*`, mounted the function inside a Deno EdgeRuntime
worker, and merged your entry into the navigation JSON at `/plugins/ui`. The whole lifecycle is in [Concepts → Plugin System](../concepts/plugin-system).

## Next steps

- **More function options**: env substitution, init hooks, ESZIP bundles,
  Deno permissions — [Plugins → Function Plugins](../plugins/function-plugins).
- **A real UI**: ship a built React/Vue app under `dist/` and reference it
  from `trex.ui.routes` — [Plugins → UI Plugins](../plugins/ui-plugins).
- **Schema migrations**: declare `trex.migrations` (`{ "schema": "..." }`)
  and ship `V*.sql` files in a `migrations/` directory; Trex applies them
  with `trex_migration_run_schema()` at startup — [SQL Reference → migration](../sql-reference/migration).
- **Publish**: when stable, publish to your npm registry and install via
  `trex_plugin_install_with_deps()` — [Tutorial: Publish a Plugin](publish-a-plugin)
  and [SQL Reference → tpm](../sql-reference/tpm).
