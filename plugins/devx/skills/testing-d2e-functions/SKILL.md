---
name: testing-d2e-functions
description: Use when running or testing a Data2Evidence (d2e) function locally — pure-logic unit tests, and running YOUR edited copy on the live route (serveFrom) signed in over verified TLS, without touching the code everyone else is served.
---

# Testing d2e functions locally

For what a function IS (location, runtime, routing, auth, data access), see the
`d2e` skill. This covers how to **test** one against the local d2e stack.

## Where you are
**The stack under test is always this local one** — `https://localhost:41100` (the
gateway) and `http://localhost:33001` (trex). "The deployed version", "the live route" and
"the baseline" all mean it. Don't ask anyone which deployment or URL to use, and don't look
for an "isolated" stack — there is none, and you don't need one: `serveFrom` (§3) runs your
copy for your requests only, and read-only calls as the provisioned test login are the
sanctioned way to exercise a route. Never run the `trex` binary in this container (not
even `--help`): it starts a second server next to the running one.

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
**That is the user's checkout, not your worktree** — and it is what everyone else using
the stack gets. Your edits live in your task worktree (your current directory, e.g.
`/tmp/devx-workspaces/<user>/<app>/.worktrees/<task>`).

- **Never edit `/usr/src/bundled-plugins/d2e-functions` or `/usr/src/plugins/d2ef`** to
  test a change — that edits the user's working tree and everyone's stack.
- **To run your edit on the live route, use `serveFrom`** (§3): trex runs that one
  request of yours on your worktree copy, starts a fresh worker so your latest save is
  used, and leaves every other request on the deployed code.

## What you can test

### 1. Pure logic — `deno test`
d2e functions don't run faithfully under plain `deno run` (they need trex's edge runtime:
`EdgeRuntime`, the worker/`envVars` model, decorator metadata, `_shared` resolution), so
use Deno only for **pure-logic unit tests** on `*.test.ts` in your worktree. This is the
primary check for a function change.

### 2. The live route — what is currently deployed
Useful to see a route's contract and data, and as the "before" for your change.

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

### 3. Your edit on the live route — `serveFrom`
Pass your copy of the plugin's **root** (the dir holding its `package.json`; for the d2e
functions that is `<worktree>/plugins/functions`) and check `servedFrom`:
```js
const ROOT = `${process.cwd()}/plugins/functions`;   // run from your worktree root
const r = await fetchAsPortal(page, "/d2e/d2e-webapi/conceptset/webapi:42", {
  serveFrom: ROOT,
  headers: { datasetid: "<dataset id>" },
});
if (r.servedFrom !== ROOT) throw new Error(`not served from my copy (${r.servedFrom ?? "deployed code"})`);
console.log(r.status, r.body.slice(0, 200));
```
- **`servedFrom` is the proof.** Only count a result as testing your edit when it equals
  your path. Show it in your report next to the status.
- **A new route works the same way**: if you added an endpoint to an existing function,
  `serveFrom` serves it from your copy — the deployed code simply doesn't have it (404).
- **Pick a route that exercises your change** (one whose input reaches the code you
  edited). A route that merely responds proves nothing about the edit — run it on both
  the deployed code (no `serveFrom`) and your copy, and compare.
- **Refusals are explicit**: `400` (path outside the devx workspace, a different
  package, or the function missing in your copy) or `403` (not signed in). trex never
  silently falls back to the deployed code. If the header is ignored entirely
  (`servedFrom` is `null` on every call), the stack does not have the feature
  (`DEVX_HOT_RELOAD` off or an older trex): say so and report that the live route was
  not exercised with your change.
- Each overridden request starts a fresh worker from your files, so save, call again —
  no restart. Dependencies come from your copy's `deno.json`/import map.

To find a function's route prefix, read the `trex.functions.api` array in the served
manifest **`/usr/src/plugins/d2ef/package.json`** (the user's checkout of
`plugins/functions/package.json`) — it maps URL prefix → function dir for every route.
Your worktree's copy shows your branch, which may differ from what is served.

## Hot-reload — the exact gate (for reference; `serveFrom` builds on it)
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
