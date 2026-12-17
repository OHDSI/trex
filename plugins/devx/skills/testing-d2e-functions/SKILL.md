---
name: testing-d2e-functions
description: Use when running or testing a Data2Evidence (d2e) function locally — what you can test from inside trex (pure-logic unit tests, live route smoke tests over verified TLS), what you cannot (serving your edited copy), and how to reach the local stack.
---

# Testing d2e functions locally

For what a function IS (location, runtime, routing, auth, data access), see the
`d2e` skill. This covers how to **test** one against the local d2e stack.

## Where you are
You run **inside the trex container** (`d2e-trex`). There is no `docker` CLI or socket
here, so any step that says "restart trex" or "docker exec into X" is not something you
can do — report it instead of trying.

- **trex gateway**: `http://localhost:33001` serves every function by path. Check:
  `curl -s -o /dev/null -w '%{http_code}' http://localhost:33001/` → `302`.
- **Public origin**: `https://localhost:41100`. Nothing listens on it inside this
  container — the gateway is `alp-caddy:443`. Keep the hostname and route the
  connection, and keep TLS verification on (the local CAs are in the system store):
  `curl https://localhost:41100/... --connect-to localhost:41100:alp-caddy:443`.
  Never use `-k`.
- **Postgres**: `PG__HOST:PG__PORT` (`d2e-minerva-postgres-1:5432`, db `alp`). `PG__*` is
  exported to functions, so a function's `_shared` `PostgresConnection` reaches **real
  local data**. These variables are set on trex but are NOT passed into your shell.
- **Sign-in** is trex's own identity provider (Better Auth). There is no Logto.

## What the served code is
trex serves the d2e functions from the d2e checkout bind-mounted at
`/usr/src/bundled-plugins/d2e-functions` (also visible at `/usr/src/plugins/d2ef`).
**That is the user's checkout, not your worktree.** Your isolated worktree
(`/tmp/devx-worktrees/...`) is never what trex serves.

Consequences:
- **Do not edit `/usr/src/bundled-plugins/d2e-functions` or `/usr/src/plugins/d2ef`** to
  test a change — that edits the user's working tree.
- **You cannot currently serve your edited copy** of an existing function. Per the trex
  source (`core/server/plugin/plugin.ts`, `function.ts` — this image ships a bundle, so
  you can't read them here):
  - platform functions are pooled and cached, and you cannot restart trex;
  - `POST /trex/api/plugins/register` only accepts paths under `/tmp/devx-workspaces`
    (not your worktree), needs a trex platform admin, and is a silent no-op for a
    package name that is already active — and a second copy under another name would
    not win the route anyway (routes match in registration order, and a function sees
    its full original URL, so a different prefix breaks its routing).
  So for an edit to an existing function, test the logic (below) and **say plainly in
  your report that the served route was not exercised with your change**, rather than
  claiming it was.

## What you can test

### 1. Pure logic — `deno test`
d2e functions don't run faithfully under plain `deno run` (they need trex's edge runtime:
`EdgeRuntime`, the worker/`envVars` model, decorator metadata, `_shared` resolution), so
use Deno only for **pure-logic unit tests** on `*.test.ts` in your worktree. This is the
primary check for a function change.

### 2. The live route — smoke test what is currently served
Useful to confirm a route, its contract and its data before or after a change lands in
the served checkout.

- **Token-free routes** (`D2E_PUBLIC_URL_PATTERNS`, applied in
  `core/server/middleware/plugin-authz.ts`), e.g.
  `GET /d2e/system-portal/feature/list` and `GET /d2e/system-portal/dataset/public/list`
  → `200` with no token.
- **Authenticated routes**: sign in as the provisioned test user with the
  `testing-d2e-ui` helper — never ask for a credential in chat, never read or print the
  password yourself (the helper reads the provisioned file under `/run/secrets/d2e-ui-test/`
  in-process and never returns it; that is the intended boundary) — and call the route with `fetchAsPortal`. The portal attaches its `Bearer`
  token in JavaScript, so a plain `fetch` from the page gets `401`; `fetchAsPortal`
  takes the portal's own header and calls a **same-origin path** with it:
  ```js
  // save as check.mjs, run: node check.mjs
  import { openSignedIn, fetchAsPortal } from "/usr/src/plugins-dx/devx/skills/testing-d2e-ui/signed-in.mjs";
  const { browser, page } = await openSignedIn("https://localhost:41100/d2e/portal/");
  try {
    const { status, body } = await fetchAsPortal(page, "/d2e/system-portal/dataset/list");
    console.log(status, Object.keys(JSON.parse(body)));
  } finally {
    await browser.close();
  }
  ```
  Report the status and the shape of the response; never print the token or cookies.
  - The helper finds Chromium itself (`/usr/lib/playwright-browsers`) even when your
    shell lacks `PLAYWRIGHT_BROWSERS_PATH`. If launch still fails, stop and report it —
    don't install browsers or write your own launch.
  - **TLS, precisely**: the sign-in request is made from Node with full verification
    (local CA, `localhost` hostname, and a pinned gateway key). Chromium can't use the
    local CA, so it gets a certificate exception for **that one verified key only**
    (`--ignore-certificate-errors-spki-list`); any other certificate is still refused.
    That is the only exception — never add `-k`, `ignoreHTTPSErrors` or a global bypass.

To find a function's route prefix, read the `trex.functions.api` array in the served
manifest **`/usr/src/plugins/d2ef/package.json`** (the user's checkout of
`plugins/functions/package.json`) — it maps URL prefix → function dir for every route.
Your worktree's copy shows your branch, which may differ from what is served.

## Hot-reload — the exact gate (for reference)
`DEVX_HOT_RELOAD=true` is **necessary but not sufficient**. In the trex source,
`core/server/plugin/function.ts` (not readable in this image):
```ts
const _wsDir = Deno.env.get("DEVX_WORKSPACE_DIR") || "/tmp/devx-workspaces";
const _hotReload = Deno.env.get("DEVX_HOT_RELOAD") === "true" &&
  (servicePath.startsWith(_wsDir) || dir.startsWith(_wsDir));
```
It applies to source-served functions under the **workspace dir** only (a devx sub-app's
functions), never to the bind-mounted d2e functions, and an eszip-bundled function needs a
rebuild regardless (`find <dir> -name '*.eszip'`).
