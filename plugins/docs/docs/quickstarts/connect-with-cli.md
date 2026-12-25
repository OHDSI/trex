---
sidebar_position: 4
---

# Connect with the CLI

This walkthrough installs the `trex` CLI, authenticates against a running Trex
deployment, and deploys a function. It assumes [Quickstart: Deploy](deploy) is
running.

## 1. Install the CLI

```bash
npm install -g trex
trex --version
```

The postinstall script downloads a platform-specific binary from the matching
GitHub release. Alternatively, build from source. The CLI lives in a git
submodule, so initialize it first:

```bash
git submodule update --init plugins/cli
cd plugins/cli
go build -o trex
./trex --version
```

The Trex CLI is a fork of the Supabase CLI, so the upstream `supabase` binary
also works against a Trex server. See [CLI](../cli) for the compatibility
matrix.

## 2. Point the CLI at Trex

The CLI's built-in profiles all target Supabase's hosted platform. Create a
profile file for your Trex server:

```toml
# trex-profile.toml
name = "trex-local"
api_url = "http://localhost:8001/trex"
dashboard_url = "http://localhost:8001/plugins/trex/web"
project_host = "localhost"
```

`api_url` is the management API (it includes `BASE_PATH`); `dashboard_url` is
the web UI, which hosts the login approval page.

## 3. Login

The CLI authenticates with a personal access token issued through an
ECDH-sealed device-code flow:

```bash
trex login --profile ./trex-profile.toml
```

This opens your browser at `<dashboard_url>/cli/login`. Log in as an admin and
approve the request — the page POSTs to `/trex/api/cli/sessions`, the server
seals an `sbp_…` token with the CLI's public key, and the CLI fetches and
decrypts it from `/trex/platform/cli/login/:session_id`. Because you passed
`--profile`, the CLI remembers it in `~/.supabase/profile` for the following
commands.

The token is stored in the OS keyring, or in `~/.supabase/access-token` where
no keyring is available.

For non-interactive setups, mint a token as an admin and hand it over:

```bash
curl -X POST http://localhost:8001/trex/api/cli-token \
  -H "Authorization: Bearer <admin access token>"
# {"access_token":"sbp_..."}

export SUPABASE_ACCESS_TOKEN=sbp_...
```

## 4. Link a project

Trex exposes a synthetic project (`ref = trexsqldefaultlocall`):

```bash
trex link --project-ref trexsqldefaultlocall
```

This links the local `supabase/` directory to the Trex project and pulls down
the current auth / database / storage / PostgREST configuration.

The directory is named `supabase/` (not `trex/`) so the upstream Supabase CLI
can operate on the same project without re-running `init` — see [CLI →
Compatibility Notes](../cli#compatibility-notes).

## 5. Deploy a function

Create a function locally:

```bash
trex functions new hello-world
# Creates supabase/functions/hello-world/index.ts
```

Edit `supabase/functions/hello-world/index.ts`:

```typescript
Deno.serve(async (_req) => {
  return Response.json({ message: "Hello from the CLI!" });
});
```

Deploy it:

```bash
trex functions deploy hello-world
```

The CLI bundles the function into an ESZIP (in Docker, as the upstream CLI
does by default), streams the bundle to
`POST /trex/v1/projects/.../functions?slug=hello-world`, and the server stores
it at `FUNCTIONS_DIR/hello-world/esbuild.esz`. See
[APIs → Edge Functions](../apis/functions) for the management API surface.

Invoke it over HTTP (the CLI has no `invoke` command):

```bash
curl http://localhost:8001/trex/functions/v1/hello-world
# {"message":"Hello from the CLI!"}
```

## 6. Manage secrets

Function workers receive every entry in `trexdb.secret` as an env var. Set
them with the CLI:

```bash
trex secrets set SLACK_TOKEN=xoxb-… STRIPE_KEY=sk_test_…
trex secrets list   # name + hash, no plaintext
```

Update the function to read the secret:

```typescript
Deno.serve((_req) => {
  const slack = Deno.env.get("SLACK_TOKEN");
  return Response.json({ hasSlackToken: Boolean(slack) });
});
```

Re-deploy:

```bash
trex functions deploy hello-world
```

The secret cache invalidates on every `secrets set` / `secrets unset`, so the
new value is picked up within ~30 seconds.

## 7. Generate TypeScript types

The CLI can introspect Postgres and emit a typed `Database` for use in
clients:

```bash
trex gen types typescript --linked --schema public > database.types.ts
```

This calls `GET /trex/v1/projects/.../types/typescript`, which inspects
`information_schema` and builds a Supabase-style type definition.

## What just happened

The CLI hit the Supabase-CLI-compatible management API surface that Trex
implements. Every command you ran maps to one of the routes documented under
[APIs → Edge Functions & Management API](../apis/functions). Internally the
server pulled metadata from the Postgres metadata DB, dispatched function
deployments to disk, and routed type-generation through `information_schema`
queries.

## Next steps

- **All commands**: [CLI](../cli).
- **Edge function reference**: [APIs → Edge Functions](../apis/functions).
- **Auth context inside a function**: [Concepts → Auth Model](../concepts/auth-model).
- **Skip JWT checks**: `trex functions deploy --no-verify-jwt` deploys the
  function with `verify_jwt` off, for development.
