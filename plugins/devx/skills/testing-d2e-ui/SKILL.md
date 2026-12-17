---
name: testing-d2e-ui
description: Use after ANY Data2Evidence (d2e) UI change — drive the feature with Playwright to prove it works, and capture screenshots. The flow is build the app + overwrite the served resources at :41100, then exercise the real route with Playwright, signed in as the stack's provisioned test login. (For the interactive hot-reload preview panel, see d2e-ui-preview instead.)
---

# Testing / screenshotting d2e UI changes

**Every UI change gets exercised in a browser before you call it done.** Rendering a
page is the floor, not the bar: click the thing you changed, assert the resulting state,
and capture a screenshot when it helps a human review it (new/changed visuals, a bug
reproduction, a before/after). A build that compiles and a page that loads prove
nothing about the feature — see "Testing the feature" below.

For what the UI monorepo IS (frameworks, module federation, portal context props,
styling), see the `d2e` skill. **Default flow for verifying a change: build the app
and overwrite the served resources, then screenshot the real `:41100` route.** This is
faithful (real config, backend data, login, portal shell, module-federation wiring —
byte-for-byte what ships) and uniform across every app. The only cost is a build per
change. Do NOT reach for a standalone dev server to take screenshots — most d2e apps
render blank/404 on their own; the dev server is only for the interactive preview panel
(`d2e-ui-preview`).

## 0. Prerequisites
**`plugins/ui` means `<d2e repo>/plugins/ui`** — the **d2e** repo (Data2Evidence), NOT
the trex repo this skill file lives in. Several d2e checkouts/worktrees may exist on the
machine; use the one the stack is actually running (`docker inspect alp-trex` and read the
bind-mount sources) — otherwise you edit one tree and screenshot another.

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

## 1. Build + overwrite the served resources (the default)
trex serves each app's built assets from
`/usr/src/bundled-plugins/d2e-ui/resources/<app>/` (writable). Each app's production
build outputs to the workspace `plugins/ui/resources/<app>/` (see the app's
`vite.config` `build.outDir`; portal is CRA and needs `PUBLIC_URL=/d2e/portal`).

1. Edit the app source in the workspace (`plugins/ui/apps/<app>`).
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
3. **Back up + overwrite** the served dir. Use these commands literally — the naive
   forms are wrong (see below):
   ```
   D=/usr/src/bundled-plugins/d2e-ui/resources/<app>
   cp -r "$D" "$D.bak"
   rm -rf "$D" && cp -r plugins/ui/resources/<app> "$D"   # replace, don't merge
   ```
   Copying *over* the existing dir is a **merge**, so stale content-hashed chunks from
   the previous build survive alongside the new ones.
4. Screenshot the served route (§2).
5. **Restore**: `rm -rf "$D" && mv "$D.bak" "$D"`. A bare `mv "$D.bak" "$D"` while `$D`
   still exists **nests** the backup inside it instead of replacing it. Verify: your
   marker is gone and no `.bak` is left behind.
6. **Check `git status`.** Some apps regenerate a **tracked** file during `vite build` —
   e.g. concept-sets' `vite.config.ts` runs `basicSsl({ certDir: "./.devServer/cert" })`
   on build, rewriting the tracked `apps/concept-sets/.devServer/cert/_cert.pem`. Simply
   following this recipe dirties the tree; `git checkout --` the cert before you finish.

Verify the overwrite took by grepping the served bundle for a unique string from your
change before screenshotting.

**New code, not stale (verified).** trex serves these bundles from
`https://localhost:41100/resources/<app>/…` (portal at `/d2e/portal/`, jobs at
`/d2e/jobs/`) with `Cache-Control: public, max-age=0` + ETag, so browsers revalidate
every load and get the fresh file after an overwrite — confirmed end-to-end that the
overwritten bytes are served (not a stale server cache) for the fixed-name bundles
`wizards`/`analysis-ui`/`notebook-ui` `lifecycles.js` and `concept-mapping/module.js`.
Several apps additionally emit **content-hashed chunks** next to the fixed-name entry
(concept-sets' `lifecycles.js` is only a ~250 kB shim; the app itself is in
`lifecycles-<hash>.js`), and portal/jobs are fully hashed. Hashed names can't go stale by
construction — and they make a **stronger** freshness proof: a new build yields a
filename that did not exist before, so seeing the browser fetch it `200` rules out any
cached artifact. Use a **fresh Playwright context** (no persistent profile) so
there's no client-side cache either. If you ever DO see old code, hard-reload / clear
the context — don't assume the overwrite failed.

## 2. Screenshot the served route (Playwright + login)
Apps are served under the portal, e.g. portal shell at
`https://localhost:41100/d2e/portal/`, micro-frontends at
`…/d2e/portal/<route>/`. Save shots into `trex/screenshots/` (claw relays them with
`postScreenshots`); `docker cp` them out if you owe someone a host path.

**Open the page with the helper next to this skill — it does the parts that are easy to
get wrong:**
```js
// run with: node my-shot.mjs
import { openSignedIn } from "/usr/src/plugins-dx/devx/skills/testing-d2e-ui/signed-in.mjs";
const { browser, page } = await openSignedIn("https://localhost:41100/d2e/portal/");
await page.screenshot({ path: "trex/screenshots/portal.png", fullPage: true });
await browser.close();
```
**Do not write your own `chromium.launch()` for the served stack** — it cannot trust the
local CA (Chromium ignores the system store and there is no `certutil`), so it fails with
`ERR_CERT_AUTHORITY_INVALID`, and installing NSS tools or setting `ignoreHTTPSErrors` are
both wrong answers. Use `openSignedIn()` (or `launch()` from the same file for a
signed-out check). Its key pinning is not skipping verification: the gateway is verified
first, strictly, against the CA; Chromium is then told to accept that one verified key.

It handles:
- **Routing.** `https://localhost:41100` is the real origin, but nothing listens on it
  inside this container — the gateway is `alp-caddy:443`. Chromium resolves the origin to
  the gateway, so SNI, Host and every redirect stay on the real origin. No TCP proxy.
- **TLS, strictly.** The gateway is verified in Node against the local CA bundle (chain
  and hostname), then Chromium is pinned to that verified key. Do **not** use
  `ignoreHTTPSErrors`: it would hand the test credential to whatever answers on that port.
- **Sign-in.** The portal redirects to trex's sign-in page (`/d2e-login`, Better Auth);
  the helper fills `input[name="identifier"]` and `input[name="password"]` from the
  provisioned test login and submits.
- **Where the password goes.** Verifying the server does not control where the page's
  script posts the form, so while signing in the helper inspects every request hop
  (Chrome's own interception, so redirects too): one carrying the password is allowed only
  as `POST https://localhost:41100/trex/auth/v1/token` (the sign-in call), and that call is
  held at the response stage so any 3xx is refused before Chromium follows it — a 307/308
  would re-send the body. Any other destination or method, or the password in a URL, is
  failed before it leaves the browser and the run fails; messages name the destination
  with the password redacted and never the query string. It also fails if sign-in
  succeeds without that call. `guardSecret()` in the same file is the guard on its own.
- **Playwright/Chromium location.** Playwright is installed globally
  (`/usr/local/lib/node_modules`); Chromium is found through `PLAYWRIGHT_BROWSERS_PATH`.
  Don't hard-code a `chromium-<n>` path — it changes with every Playwright upgrade.

**The test login comes from the stack, never from chat.** The devx stack provisions
`ui-test@d2e.local` with the admin's D2E roles and a password that rotates every start,
readable only by root at `/run/secrets/d2e-ui-test/username` and `.../password`. Use those
paths: `D2E_UI_TEST_USERNAME_FILE` / `D2E_UI_TEST_PASSWORD_FILE` / `D2E_LOCAL_CA_BUNDLE` are
set on trex but are NOT passed into your shell, so an empty variable does not mean the file
is missing — the helper already falls back to the fixed paths and the system CA store. Read them in the test; never
print them, never ask anyone to paste a password. If the files are missing, say so — the
stack is not provisioning them — rather than asking for a credential.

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
Verified end-to-end (edit → `NODE_ENV=production bunx vite build` → overwrite →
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
