---
name: testing-d2e-ui
description: Use after ANY Data2Evidence (d2e) UI change — drive the feature with Playwright to prove it works, and capture screenshots. The flow is build the app, serve that build to your own browser context only, and exercise the real :41100 route with Playwright, signed in as the stack's provisioned test login. (For the interactive hot-reload preview panel, see d2e-ui-preview instead.)
---

# Testing / screenshotting d2e UI changes

**Every UI change gets exercised in a browser before you call it done.** Rendering a
page is the floor, not the bar: click the thing you changed, assert the resulting state,
and capture a screenshot when it helps a human review it (new/changed visuals, a bug
reproduction, a before/after). A build that compiles and a page that loads prove
nothing about the feature — see "Testing the feature" below.

For what the UI monorepo IS (frameworks, module federation, portal context props,
styling), see the `d2e` skill. **Default flow for verifying a change: build the app,
serve that build to your own browser context (`openSignedIn(url, { serve })`), and drive
the real `:41100` route.** This is faithful (real config, backend data, login, portal
shell, module-federation wiring — byte-for-byte what ships), uniform across every app,
and touches nothing shared: other people using the stack keep seeing the deployed UI.
The only cost is a build per change. Do NOT reach for a standalone dev server to take screenshots — most d2e apps
render blank/404 on their own; the dev server is only for the interactive preview panel
(`d2e-ui-preview`).

## 0. Prerequisites
**`plugins/ui` means `<d2e repo>/plugins/ui`** — the **d2e** repo (Data2Evidence), NOT
the trex repo this skill file lives in — in **your worktree**.

**Check your base before you trust a comparison.** The stack serves the user's checkout
(`/usr/src/bundled-plugins/d2e-ui`, read-only for you), not your worktree. Run `git fetch
origin && git log -1 --format='%h %ad' --date=short` and compare with `origin/develop`; put
the base commit and its date in your first report. If the live UI differs from your
build in anything **other than your change** (a label, a layout you didn't touch), your
base and the served code have drifted: report that and stop — don't adjust the test to
fit. A "pass" across two different codebases is not a pass.

1. **Check the install is current**: a rollup error like `failed to resolve import
   "@fontsource-variable/…"` for a dep that IS declared in the app's `package.json` means
   `node_modules` has drifted — not a code bug.
   Repair with `bun install` in `plugins/ui`. Do **not** reach for `npm install`: this
   workspace fails it on an ERESOLVE peer conflict.

   **If `bun install` fails with `@trex/notebook@workspace:* failed to resolve`**, the
   `libs/react-notebook` **submodule** (`OHDSI/trex-notebook`) is uninitialized. Its dir
   may hold a stub `package.json` naming the package `react-notebook` rather than
   `@trex/notebook`, so bun finds a workspace package under the wrong name and refuses the
   **entire** install — no dependency in the monorepo can be installed until it's fixed.
   ```
   rm plugins/ui/libs/react-notebook/package.json      # only if the stub is present
   git submodule update --init plugins/ui/libs/react-notebook
   ```
   Verified: after this, `bun install --frozen-lockfile` completes (no lock churn) and
   `NODE_ENV=production bunx vite build` in `apps/concept-sets` succeeds in ~4s.

   **`bun install` failing with `bzip2: Cannot exec`** (phantomjs-prebuilt) means the
   image lacks `bzip2` — report it as an environment defect; installing it is a change
   to the shared container, so ask first.

   **`node_modules` is gitignored.** Repairing it is environment maintenance, not a test
   mutation — **keep the fix, don't revert it**. Only revert edits to *tracked* files.
   And do not hand-unpack a tarball into `node_modules` to route around a failing install:
   that hides a real defect. Report the defect instead.
2. **Build the shared libs.** `@portal/components` (`libs/portal-components`) and
   `@portal/plugin` (`libs/portal-plugin`) ship as build output only; apps won't compile
   until they're built. From `plugins/ui`:
```
bunx nx run-many --targets=build --projects=@portal/components,@portal/plugin
```

## 1. Build, then serve the build to your browser only (the default)
**A fresh task worktree has no submodules.** Before the first UI install/build in it, run
`git submodule update --init plugins/ui/libs/react-notebook` (otherwise `@trex/notebook`
is missing and the portal build fails).

Each app's production build outputs to `plugins/ui/resources/<app>/` in your worktree
(see the app's `vite.config` `build.outDir`; portal is CRA and needs
`PUBLIC_URL=/d2e/portal`). The stack serves the deployed copy at
`https://localhost:41100/resources/<app>/…` (portal at `/d2e/portal/`).

1. Edit the app source in your worktree (`plugins/ui/apps/<app>`).
2. Build it with **bun** and **`NODE_ENV=production`** (both matter — see below):
   - Vite apps: `cd apps/<app> && NODE_ENV=production bunx vite build`
   - portal (CRA): `PUBLIC_URL=/d2e/portal bunx nx build portal` (react-scripts sets
     production itself; minutes to build)
   Use `bunx vite build` (not `npm run build`) — some apps' `build` script runs
   `vitest` first (e.g. concept-sets: `vitest run && vite build`) and a failing test
   blocks the build.

   **Why `NODE_ENV=production` is mandatory for the micro-frontends.** `@vitejs/plugin-react`
   keys its dev/prod JSX transform on `process.env.NODE_ENV`, NOT on vite's `mode` — so
   `vite build` / `bunx vite build` / even `--mode production` still emit **`jsxDEV`**
   calls unless `NODE_ENV=production` is set (vite's `mode` only drives `isProduction`
   for outDir/minify). The portal host shares its **production** React, which has no
   `jsxDEV`, so a dev-JSX bundle crashes at mount with `TypeError: …jsxDEV is not a
   function` → blank content pane. Verify with `grep -c jsxDEV resources/<app>/lifecycles*.js`
   (must be 0). The d2e CI sets `NODE_ENV=production` globally; ad-hoc builds must set it.
3. **Serve it to your context only** and drive the route (§2):
   ```js
   const B = "<worktree>/plugins/ui/resources";
   const { browser, page } = await openSignedIn("https://localhost:41100/d2e/portal/", {
     serve: { "/resources/concept-sets/": `${B}/concept-sets` },   // portal: { "/d2e/portal/": `${B}/portal` }
   });
   ```
   Files in your build are served from it; anything else comes from the stack. Nothing on
   disk changes, so there is nothing to restore.
4. **Prove your build is what ran**: watch for a response from a file only your build has
   (a new content hash, or grep your marker in the response body) before believing a
   result either way.
5. **Check `git status`.** Some apps regenerate a **tracked** file during `vite build` —
   e.g. concept-sets' `vite.config.ts` runs `basicSsl({ certDir: "./.devServer/cert" })`
   on build, rewriting the tracked `apps/concept-sets/.devServer/cert/_cert.pem`;
   `git checkout --` it before you finish.

**Never overwrite `/usr/src/bundled-plugins/d2e-ui/resources/`** to test — that is the
user's checkout and the UI everyone on the stack sees. If a test truly cannot work with a
context-local build, say why and ask.

Use a **fresh browser context** (each `openSignedIn` is one) so nothing is cached.

## 2. Screenshot the served route (Playwright + login)
Apps are served under the portal, e.g. portal shell at
`https://localhost:41100/d2e/portal/`, micro-frontends at
`…/d2e/portal/<route>/`. Save shots into `trex/screenshots/` (claw relays them with
`postScreenshots`).

**Open the page with the helper next to this skill — it does the parts that are easy to
get wrong:**
```js
// run with: node my-shot.mjs
import { openSignedIn } from "/usr/src/plugins-dx/devx/skills/testing-d2e-ui/signed-in.mjs";
const { browser, page } = await openSignedIn("https://localhost:41100/d2e/portal/", { serve });
try {
  await page.screenshot({ path: "trex/screenshots/portal.png", fullPage: true });
} finally {
  await browser.close();
}
```
**The helper's API** (`/usr/src/plugins-dx/devx/skills/testing-d2e-ui/signed-in.mjs` — no
need to read its source):

| export | what it does |
|---|---|
| `openSignedIn(url, { serve? })` → `{ browser, page }` | launch, optional `serveLocalBuilds`, sign in, land on `url` |
| `serveLocalBuilds(context, serve)` | serve local build dirs to one context (§1) |
| `launch()` / `newWatchedPage(browser)` | a pinned browser and page, signed out |
| `signIn(browser, page, url)` | sign an existing page in |
| `portalAuthorization(page)` | the portal's `Bearer …` header, in memory only |
| `fetchAsPortal(page, "/same-origin/path", init?)` → `{ status, body, servedFrom }` | call an authenticated route as the portal; `init.serveFrom` runs it on your copy (see testing-d2e-functions) |
| `ORIGIN` | `https://localhost:41100` |

You do not need to set `D2E_*` or `PLAYWRIGHT_BROWSERS_PATH` before running it.
**Do not write your own `chromium.launch()` for the served stack** — it cannot trust the
local CA (Chromium ignores the system store and there is no `certutil`), so it fails with
`ERR_CERT_AUTHORITY_INVALID`, and installing NSS tools or setting `ignoreHTTPSErrors` are
both wrong answers. Use `openSignedIn()` (or `launch()` + `newWatchedPage()` from the same file for a
signed-out check). Its key pinning is not skipping verification: the gateway is verified
first, strictly, against the CA; Chromium is then told to accept that one verified key,
and the certificate it actually holds is checked against it.

It handles:
- **Routing.** `https://localhost:41100` is the real origin, but nothing listens on it
  inside this container — the gateway is `alp-caddy:443`. Chromium resolves the origin to
  the gateway, so SNI, Host and every redirect stay on the real origin. No TCP proxy.
- **TLS, strictly.** The gateway is verified in Node against the local CA bundle (chain
  and hostname), then Chromium is pinned to that verified key. Do **not** use
  `ignoreHTTPSErrors`: it would hand the test credential to whatever answers on that port.
- **Sign-in, without the password ever entering the browser.** The page's own script
  decides where a typed password goes, so the helper doesn't type it. Node exchanges the
  provisioned login for a session itself — one TLS connection checked for chain,
  `localhost` hostname AND the pinned key in the same handshake, `POST
  /trex/auth/v1/token` with the password in the body, then `POST /trex/auth/v1/sync-cookie`
  — following no redirects, and hands the browser only the resulting session cookie
  before continuing the sign-in flow the page was in. Errors report a step and an HTTP
  status, never a body; the password and access token are never returned or logged.
- **Playwright/Chromium location.** Playwright is installed globally
  (`/usr/local/lib/node_modules`); the browsers are in `/usr/lib/playwright-browsers`.
  Your shell may not have `PLAYWRIGHT_BROWSERS_PATH` set — the helper sets it when it is
  missing; set it yourself for any other Playwright use. Don't hard-code a `chromium-<n>`
  path — it changes with every Playwright upgrade.

**The test login comes from the stack, never from chat.** The devx stack provisions
`ui-test@d2e.local` and a password that rotates every start, at
`/run/secrets/d2e-ui-test/username` and `.../password`. **Let the helper read them** — it
does so in-process and never returns or logs the password. Don't read, `cat` or print
those files yourself, and never ask anyone to paste a password. If sign-in fails because
the files are missing, say so — the stack is not provisioning them.

The login has **researcher-level access** by default (datasets, cohorts, concept sets,
dashboards — no system or user administration). If the page you need is an admin page
and you get `/no-access` or `403`, don't look for another credential: report that the
stack needs `D2E_UI_TEST_ACCESS=admin` (the user's setting).

**Use this scripted flow, not MCP/agent browser tools:** those cannot be pinned to the
verified gateway key, so they either fail on the local CA or would need TLS checks off.

**Reaching the changed view.** Navigate the way a user does: after login, click
"Demo dataset" to enter the researcher context, THEN go to the app's route. Deep-linking
before a dataset is selected (or with the app's feature flag off) renders blank.

## 3. Testing the feature (not just rendering it)
A 200 and a screenshot only prove the bundle loaded. For a feature change, drive it:

1. **Reach the exact view you changed** (per-app routes below), logged in, with a
   dataset selected where the app needs one.
2. **Interact like a user** — click the control, type in the field, submit the form,
   switch the tab. Prefer role/text locators (`getByRole("button",{name:/save/i})`,
   `getByText(...)`) over CSS; they survive restyling and fail loudly when the label
   you changed didn't render.
3. **Assert the outcome**, not just absence of errors: the new element appears, the
   text changed, the row count moved, the dialog closed. Read it back from the DOM
   (`innerText`, `locator(...).count()`), and print it so the result is in the log.
4. **Fail loudly.** Collect `page.on("pageerror")` and console errors and report them —
   a feature that renders while throwing is not working. Watch for a `…/module.js`
   response when the change is in a module-federation remote, to prove the *edited*
   bundle actually mounted (see the remotes note below).
5. **Screenshot when it helps a human**: new or changed visuals, an empty/error state,
   before/after for a fix. Skip it for pure logic changes that produce no visual delta —
   an assertion is the better evidence there.

Guard against false positives: verify your edited string is in the served bundle before
believing a negative, and use a **fresh browser context** so nothing is cached. If your
marker doesn't appear, first ask whether you are looking at the right component — flow
and mapping both ship a `ScanDataDialog`, and the portal-hosted copy may not be the one
you edited.

## Per-app render map (where each UI mounts + how to screenshot it)
Verified end-to-end (edit → `NODE_ENV=production bunx vite build` → served →
Playwright, marker rendered): **portal, concept-sets, analysis-ui, notebook-ui,
wizards, jobs, vue-mri-ui-lib, webr-notebook, flow, mapping, concept-mapping** —
i.e. every runnable app (`mri-pa-ui` is a library with no UI).

| app | serves | how to reach for a screenshot | prereq |
|---|---|---|---|
| `portal` | `resources/portal` | `/d2e/portal/` (renders directly after login) | build with `PUBLIC_URL=/d2e/portal` |
| `concept-sets` | `resources/concept-sets` | login → Demo dataset → `/d2e/portal/researcher/concepts` | `conceptSets` flag (on) |
| `analysis-ui` | `resources/analysis-ui` | → `/d2e/portal/researcher/analysis` | `strategus` flag (on) |
| `webr-notebook` = **Notebooks** | `resources/notebook` | → `/d2e/portal/researcher/notebook` | `notebook` flag (on) |
| `notebook-ui` | `resources/notebook-ui` | → `/d2e/portal/researcher/starboard` | **`starboard` flag (enable, off by default)** |
| `wizards` | `resources/wizards` | → `/d2e/portal/researcher/wizards` | **`wizards` flag (enable, off by default)** |
| `jobs` | `resources/jobs` | `/d2e/portal/systemadmin/jobs/runs` (Prefect UI, real job runs) | — |
| `vue-mri-ui-lib` = **Cohorts** | `resources/mri` | Demo dataset → `/d2e/portal/researcher/cohort` | — |
| `flow` = the **ETL dataflow editor** | `resources/flow` | `/d2e/portal/systemadmin/etl` → open a dataflow (toolbar `Add node`/`Create subflow` are flow strings) | — |
| `mapping` | `resources/mapping` (`module.js`) | ETL → dataflow → Show experimental → **Rabbit in a Hat** → `.node__setting` | — |
| `concept-mapping` | `resources/concept-mapping` (`module.js`) | same, pick **Concept mapping**; select "Demo dataset" first | a dataset must exist |
| `mri-pa-ui` | — | a library, no runnable UI | — |

Notes:
- **`webr-notebook` builds to `resources/notebook`** and IS the **Notebooks** tab
  (`/researcher/notebook`). `notebook-ui` (`resources/notebook-ui`) is a DIFFERENT app,
  the `starboard` route.
- `vue-mri-ui-lib` is **Cohorts** (NOT Atlas — Atlas is a separate `/atlas` plugin);
  builds to `resources/mri`, edit strings in `src/lib/i18n.ts`.
- **`mapping` / `concept-mapping`** — verified end-to-end; **no data scan is required**.
  Both mount inside the flow editor's node drawer. Path: `/systemadmin/etl` → create a
  dataflow → the "Select node type" dialog opens → tick **Show experimental** → pick the
  node → click `.node__setting` on the node to open its drawer. Confirm the remote
  actually mounted by watching for a `…/module.js` response.
  - **`mapping` → use the "Rabbit in a Hat" node** (NOT White Rabbit). `rabbit_in_a_hat`
    maps to `DataMappingNode`, whose `DataMappingDrawer` renders
    `<PluginRenderer path="/mapping/module.js">` **directly**. With nothing connected
    upstream it falls through to the remote's own `TableSourceNode`, which renders
    "Please scan data or open mapping to see Source tables" + SCAN DATA / OPEN MAPPING
    (and the CDM-version panel). Edit target: `mapping/src/Nodes/TableSourceNode.tsx`.
    **"White Rabbit" is a trap** — its "Configure White Rabbit" drawer and Scan Data
    wizard are flow's OWN bundled components (`flow/src/components/Dialog/ScanDataDialog`);
    flow ships a duplicate, so editing `apps/mapping` never changes them.
  - **`concept-mapping` → the "Concept mapping" node.** Its drawer renders the remote
    (dataset selector, Save to database, MAPPING / SAVED MAPPINGS tabs, CSV dropzone).
    It needs a **dataset to exist**: `Overview.tsx` early-returns `null` when
    `!selectedDatasetId`, so click "Demo dataset" once before navigating. Edit target:
    `concept-mapping/src/Context/state/translation-state.ts` (capital `Context`).
    Two independent blank-render traps to distinguish from a mount failure: no dataset,
    and empty `pluginMetadata` (logs "Plugin metadata is empty" and returns null).

## Enabling a feature flag (for `starboard` / `wizards` / etc.)
Flags live in Postgres `portal.feature` (`feature`, `is_enabled`, plus NOT-NULL
`created_by`/`modified_by`); an ABSENT flag = off. There's no `psql` in the image —
use deno + `npm:pg` with the superuser (`PG_SUPER_USER`/`PG_SUPER_PASSWORD`, db
`PG__DB_NAME` on `PG__HOST`):
```ts
await c.query(`insert into portal.feature (feature, is_enabled, created_by, modified_by)
  values ($1, true, 'devx', 'devx') on conflict (feature) do update set is_enabled=true`, [flag]);
```
(or `POST /d2e/system-portal/feature` with an admin session). Delete the row again to
restore the instance when done. A flag change takes effect on the next portal load.

## Other
- Unit tests: `npm run test:unit` (vitest) in the app dir — no server/login needed.
- No `ps`/`pkill` in the trex image: scan `/proc/<pid>/cmdline` + `kill` builtin; match
  a vite worker on `.bin/vite` (its cmdline may lack `--port`).
- Interactive hot-reload preview panel (not for screenshots): see **`d2e-ui-preview`**.
