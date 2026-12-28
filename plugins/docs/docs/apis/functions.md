---
sidebar_position: 4
---

# Edge Functions & Management API

Trex bundles the Supabase Edge Runtime for running Deno-based edge functions and
implements the Supabase management API surface so the standard `supabase` CLI can
deploy / manage them.

## Endpoints

### Invocation

| Pattern | Description |
|---------|-------------|
| `${BASE_PATH}/functions/v1/:slug` | Invoke a built-in function by slug (any HTTP method). |
| `${BASE_PATH}/functions/v1/:slug/*` | Subpath under the same worker. |
| `${PLUGINS_BASE_PATH}${scopePrefix}${source}` (and `…/*`) | Invoke a function registered by a trusted-scope plugin. |

`BASE_PATH` defaults to `/trex`. Plugin-routed functions use the **separate**
`PLUGINS_BASE_PATH` (default `/plugins`), not `BASE_PATH`. `scopePrefix` is the
npm scope without the `@` (e.g. `/trex` for `@trex/foo`), so with defaults a
function that `@trex/foo` declares with `source: "/foo"` lives at
`/plugins/trex/foo`. Only the trusted scopes `@trex/` and `@ohdsi/` mount under
`PLUGINS_BASE_PATH`; plugins from other scopes mount at their bare `source` path.

The `:slug` must match `^[A-Za-z0-9_-]+$`. The invoker looks it up in
`EDGE_FUNCTIONS_MANAGEMENT_FOLDER` first (when set — functions deployed through
the Studio dashboard land there) and then in `FUNCTIONS_DIR` (default
`./functions`); a function directory that resolves (via symlink) outside its base
is rejected. Unknown slugs return `404`.

**Auth.** Trusted-scope plugin functions go through `authContext` plus the plugin's
URL-scope check (`pluginAuthz`); the proxy then strips any client-supplied
`x-user-id` / `x-user-role` and sets them from the verified session. The built-in
`/functions/v1/:slug` invoker checks the token when `verify_jwt` is not `false`
(and also when the function has no `function.json`, i.e. it fails closed): the
token is read from `Authorization: Bearer …` or the `apikey` header and may be a
JWT or a `sb_publishable_…` / `sb_secret_…` key. Missing or invalid tokens get
`401 {"error":"Invalid JWT"}`. This invoker forwards the inbound headers as-is and
does **not** set `x-user-id` / `x-user-role`, so a `/functions/v1` function must
not trust those headers.

### Management API (Supabase CLI compatible)

These mirror Supabase's REST API so `supabase login`, `supabase functions deploy`,
`supabase secrets set`, `supabase gen types`, and `supabase config push` work
against a Trex deployment. Every endpoint requires admin auth in the
`Authorization: Bearer …` header: a JWT whose `role` is `service_role` or whose
`app_metadata.trex_role` is `admin`, or an `sbp_…` personal access token belonging
to an admin. (`trex_…` MCP keys are not accepted here.)

| Method | Path | Description |
|--------|------|-------------|
| GET | `${BASE_PATH}/v1/organizations` | Returns `[{ id: "trex-org", name: "trex" }]`. |
| GET | `${BASE_PATH}/v1/projects` | Returns a single synthetic project (used by `supabase login` to validate tokens). |
| GET | `${BASE_PATH}/v1/projects/:ref` | Project metadata with the resolved DB host (`EXTERNAL_DB_URL` → `POOLER_URL` → `DATABASE_URL`). |
| GET | `${BASE_PATH}/v1/projects/:ref/api-keys?reveal=true` | Legacy `anon` / `service_role` JWTs plus the publishable and secret keys. Without `reveal=true` the legacy keys come back as `null` and the secret key truncated; the publishable key is always returned in full. |
| GET | `${BASE_PATH}/v1/projects/:ref/api-keys/:id?reveal=true` | A single publishable or secret key by id. |
| POST / PATCH / DELETE | `${BASE_PATH}/v1/projects/:ref/api-keys[/:id]` | `501` — Trex keeps one publishable/secret pair; rotate via the GraphQL rotate mutations. |
| POST | `${BASE_PATH}/v1/projects/:ref/cli/login-role` | Allocates a temporary `cli_login_*` Postgres role (member of `postgres`) with login privilege, valid for 1 hour. Falls back to the credentials in `EXTERNAL_DB_URL` / `DATABASE_URL` if role creation fails. |
| GET / PATCH / PUT | `${BASE_PATH}/v1/projects/:ref/config/auth` | GoTrue config. PATCH/PUT updates persist into `trexdb.setting`. |
| GET / PATCH / PUT | `${BASE_PATH}/v1/projects/:ref/config/database/postgres` | Postgres tunables (advisory; `trexdb.setting` only). |
| GET / PATCH / PUT | `${BASE_PATH}/v1/projects/:ref/config/storage` | Storage config. GET returns a fixed 50 MB `fileSizeLimit` and image transformation disabled; PATCH/PUT persists `fileSizeLimit` to `trexdb.setting`. |
| GET | `${BASE_PATH}/v1/projects/:ref/config/database/pooler` | Connection pool / pooler info derived from env DB URLs. |
| GET / PATCH / PUT | `${BASE_PATH}/v1/projects/:ref/postgrest` | PostgREST config. |
| GET | `${BASE_PATH}/v1/projects/:ref/network-restrictions` | Stub (returns `0.0.0.0/0`). |
| GET | `${BASE_PATH}/v1/projects/:ref/ssl-enforcement` | Stub. |
| GET | `${BASE_PATH}/v1/projects/:ref/billing/addons` | Empty addon list (required by `supabase config push`). |

#### Functions

| Method | Path | Description |
|--------|------|-------------|
| GET | `${BASE_PATH}/v1/projects/:ref/functions` | List all functions discovered under `FUNCTIONS_DIR` (default `./functions`). |
| GET | `${BASE_PATH}/v1/projects/:ref/functions/:slug` | Function metadata. `entrypoint_path` is rewritten to a `file:///` URL for CLI compatibility. |
| GET | `${BASE_PATH}/v1/projects/:ref/functions/:slug/body` | Returns the ESZIP bundle from `esbuild.esz` (an `EZBR`-prefixed Brotli bundle is decompressed first) if present, otherwise the entrypoint source as text. |
| POST | `${BASE_PATH}/v1/projects/:ref/functions?slug=…&entrypoint_path=…&verify_jwt=…&name=…` | Deploy. Body is the raw ESZIP bundle. Stored at `FUNCTIONS_DIR/:slug/esbuild.esz`. Bumps `version`; returns `201` with the metadata. `slug` must match `^[A-Za-z][A-Za-z0-9_-]*$`. |
| POST | `${BASE_PATH}/v1/projects/:ref/functions/deploy` | Legacy JSON deploy: `{ slug, name?, body, verify_jwt?, entrypoint_path?, import_map? }`. |
| DELETE | `${BASE_PATH}/v1/projects/:ref/functions/:slug` | Remove the function directory. |

#### Secrets

| Method | Path | Description |
|--------|------|-------------|
| GET | `${BASE_PATH}/v1/projects/:ref/secrets` | List secrets (name + hash, no plaintext). `SUPABASE_*` names are filtered out. |
| POST | `${BASE_PATH}/v1/projects/:ref/secrets` | Body: `[{ name, value }, …]`. Values are stored encrypted in `trexdb.secret`. |
| DELETE | `${BASE_PATH}/v1/projects/:ref/secrets` | Body: `[name, …]`. |

Secrets are decrypted and injected as env vars for every edge-function worker. The
server caches decrypted secrets for 30 seconds; mutations invalidate the cache.

#### Types

| Method | Path | Description |
|--------|------|-------------|
| GET | `${BASE_PATH}/v1/projects/:ref/types/typescript?included_schemas=public,trexdb` | Generate Supabase-style `Database` TypeScript types from `information_schema` (`included_schemas` defaults to `public`). Used by `supabase gen types typescript`. |

## Function Metadata (`function.json`)

Each function directory may contain a `function.json`:

```json
{
  "slug": "hello-world",
  "name": "hello-world",
  "status": "ACTIVE",
  "version": 3,
  "verify_jwt": true,
  "entrypoint_path": "index.ts",
  "import_map_path": null,
  "created_at": 1730000000,
  "updated_at": 1730500000
}
```

If a function directory has only an `index.ts` and no `function.json`, the management
API synthesizes defaults at read time (status `ACTIVE`, version `1`, `verify_jwt: true`).
A `deno.json` in the function directory is used as its import map.

## Writing a Function

Workers use the standard Supabase Edge Runtime Fetch API:

```typescript
Deno.serve(async (req: Request) => {
  if (req.method === "GET") {
    return Response.json({ status: "ok" });
  }
  return new Response("Method not allowed", { status: 405 });
});
```

Responses with `Content-Type: text/event-stream` are streamed through (SSE).

`/functions/v1` passes request and response bodies through byte for byte, so a
function can verify a webhook signature over `await req.text()` and return binary
content.

### Auth Context

Plugin-routed functions (via `PLUGINS_BASE_PATH`) receive the injected user headers;
the built-in `/functions/v1/:slug` invoker forwards the inbound headers unchanged:

| Header | Source |
|--------|--------|
| `x-user-id` | `app.user_id` from the verified session (plugin-routed only; client values are stripped) |
| `x-user-role` | `app.user_role` from the verified session (plugin-routed only; client values are stripped) |
| `Authorization` | Forwarded from the inbound request |

For plugin-routed functions, `accept-encoding`, `content-length` and
`transfer-encoding` are stripped before the worker runs to avoid double-encoded or
truncated responses.

### Environment Injection

`/functions/v1` workers receive:

- From the server's own environment only `NODE_ENV`, `PATH`, `HOME`, `TMPDIR`, `TZ`,
  `LANG`, `LC_ALL`, the `SUPABASE_*` variables listed below, and any variable named
  in `TREX_FUNCTIONS_ENV` (comma-separated, e.g. `MY_API_URL,FEATURE_FLAGS`). Use it
  for container variables your functions need; prefer
  [secrets](#secrets) for confidential values.
- `SUPABASE_URL` (`BETTER_AUTH_URL`, default `http://localhost:8001/trex`),
  `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_PUBLISHABLE_KEY`,
  `SUPABASE_SECRET_KEY` and `SUPABASE_DB_URL` (`DATABASE_URL`), unless already set.
- All decrypted entries from `trexdb.secret` (cached for 30s), unless already set.

Plugin-routed workers receive:

- The plugin's `_shared` env block (with `${VAR}`/`${VAR:-default}` substitution).
- The env block named by the function entry's `env` field, if any.
- `TREX_FUNCTION_PATH` — absolute path to the plugin directory.

### Worker Limits

| Limit | `/functions/v1` workers | Plugin workers |
|-------|-------------------------|----------------|
| Memory | `TREX_WORKER_MEMORY_LIMIT_MB` (default `512`) | `memoryLimitMb` in the function entry (default `4096`) |
| Wall clock | `TREX_WORKER_TIMEOUT_MS` (default `1800000` = 30 min; `0` disables) | `workerTimeoutMs` (default 30 min) |
| CPU soft / hard | 10 s / 20 s | `cpuTimeSoftLimitMs` / `cpuTimeHardLimitMs` |

The runtime retires a worker early once it passes half its memory limit or its
wall-clock limit; the invoker retries up to three times when it hits a retired
worker.

## CLI Login Flow

`POST ${BASE_PATH}/api/cli/sessions` (admin only) and `GET ${BASE_PATH}/platform/cli/login/:session_id`
implement an ECDH-sealed device-code login used by `supabase login` against a Trex
instance.

```
CLI                        Browser / Web UI               Server
 │                             │                             │
 │  generate ECDH P-256 ──────▶│                             │
 │  open browser w/ pubkey     │                             │
 │                             │  POST /api/cli/sessions ───▶│
 │                             │  { session_id, public_key,  │
 │                             │    token_name }             │
 │                             │                             │  generate sbp_ key
 │                             │                             │  ECDH → AES-GCM
 │                             │  ◀────── { device_code } ───│  store encrypted
 │  GET /platform/cli/login/   │                             │
 │     :session_id?device_code=│ ───────────────────────────▶│
 │  ◀───────────────────────── { encrypted_access_token,     │
 │                              public_key, nonce } ─────────│
 │  derive shared key, decrypt │                             │
```

Sessions live in memory for 5 minutes and are deleted after a single successful
retrieval.

## Built-in Functions

Built-in functions live in `FUNCTIONS_DIR` (default `./functions`) outside any
plugin. They are managed through the deployment endpoints above and invoked at
`${BASE_PATH}/functions/v1/:slug`. Functions deployed through Studio live in
`EDGE_FUNCTIONS_MANAGEMENT_FOLDER` instead; the invoker checks that folder first,
but the management API's list/get/deploy/delete endpoints only see `FUNCTIONS_DIR`.

For dev hot-reload (`DEVX_HOT_RELOAD=true`), functions served from
`DEVX_WORKSPACE_DIR` (default `/tmp/devx-workspaces`) get a fresh, uncached worker
on every request.
