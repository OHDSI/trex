---
sidebar_position: 8
---

# Publish a Plugin

This tutorial extends [Tutorial: Build a Plugin](build-a-plugin)
into a real, redistributable plugin: a complete package combining UI,
function, migration, and transform pieces; published to an npm registry;
installed on a fresh Trex deployment via `tpm`; and maintained through
versioned releases.

By the end you'll have:

- A scaffolded multi-type plugin with UI + functions + migrations + a
  transform model.
- A scope-based authorization model so non-admins can use it safely.
- A published npm package on a private (or public) registry.
- A repeatable install path on any Trex deployment.
- A versioning + deprecation strategy.

```mermaid
flowchart LR
    Source["plugins-dev/@trex/notes/<br/>UI + functions + migrations + transforms"]
    Source -->|npm publish| Registry["npm registry<br/>(verdaccio / Azure Artifacts /<br/>GitHub Packages / npmjs.com)"]
    Registry -->|trex_plugin_install_with_deps| Target["Trex deployment<br/>plugins-tpm/@trex/notes/"]
    Target -->|server restart| Loaded["Plugin loaded:<br/>routes mounted, migrations applied"]
```

Prerequisites: [Tutorial: Build a Plugin](build-a-plugin)
completed (you've made one tiny plugin work). An npm registry you can
publish to — for development, a local
[Verdaccio](https://verdaccio.org/) instance is fine.

## 1. Scaffold the plugin (5 min)

```bash
mkdir -p plugins-dev/@trex/notes/{functions,dist,migrations,project/models,src}
cd plugins-dev/@trex/notes
```

:::note Use a trusted scope
Only packages in the `@trex/` and `@ohdsi/` scopes are mounted under
`/plugins/<scope>/…` and authenticated with Trex's own sessions. Packages
in any other scope are treated as D2E/legacy plugins: their functions and
UI mount at bare paths (`/notes`) and authenticate against the D2E identity
provider, so a Trex login token won't work on them. A private registry
such as Verdaccio lets you publish under `@trex/`; this tutorial uses
`@trex/notes`.
:::

No `deno.json` is needed in the plugin root — the runtime image's
`/usr/src/deno.json` has no `workspace` key, so function workers boot
without one. The function below declares its own import map instead.

`package.json`:

```json
{
  "name": "@trex/notes",
  "version": "0.1.0",
  "description": "Trex plugin: notes with categorisation",
  "license": "MIT",
  "files": ["functions", "dist", "migrations", "project", "package.json"],
  "scripts": {
    "build": "vite build",
    "dev": "vite"
  },
  "trex": {
    "functions": {
      "env": {
        "_shared": {
          "DATABASE_URL": "${DATABASE_URL}"
        }
      },
      "roles": {
        "notes-admin":  ["notes:read", "notes:write", "notes:admin"],
        "notes-author": ["notes:read", "notes:write"],
        "notes-reader": ["notes:read"]
      },
      "scopes": [
        { "path": "^/plugins/trex/notes-api/admin/", "scopes": ["notes:admin"] },
        { "path": "^/plugins/trex/notes-api/create", "scopes": ["notes:write"] },
        { "path": "^/plugins/trex/notes-api/list",   "scopes": ["notes:read"] }
      ],
      "api": [{
        "source": "/notes-api",
        "function": "/functions",
        "imports": "/functions/import_map.json"
      }]
    },
    "ui": {
      "routes": [
        { "path": "/notes", "dir": "dist", "spa": true }
      ]
    },
    "migrations": { "schema": "notes" },
    "transform": {}
  },
  "devDependencies": {
    "vite": "^5",
    "react": "^18",
    "react-dom": "^18",
    "@vitejs/plugin-react": "^4"
  }
}
```

The `files` field controls what npm publishes — keep build artifacts
(`dist/`) in there, exclude source + node_modules (npm does the latter
automatically).

A few things this layout relies on:

- **Separate prefixes for UI and API.** The UI is served at
  `/plugins/trex/notes` with `spa: true`, which answers every extension-less
  path below it with `index.html`. The function therefore gets its own
  prefix, `/plugins/trex/notes-api`; under `/plugins/trex/notes` its routes
  would never be reached.
- **Scope paths are anchored regular expressions**, tested against the
  request URL. A request needs *one* of the scopes of *every* entry that
  matches it, so keep the patterns disjoint. Platform admins bypass the
  checks; everyone else needs one of the roles, which Trex auto-creates in
  `trexdb.role` at startup.
- **`migrations`** makes Trex apply `migrations/V*.sql` to the `notes`
  schema of the metadata Postgres (`database` defaults to `_config`) at
  every startup.

## 2. Migration (3 min)

`migrations/V1__create_notes.sql`:

```sql
CREATE SCHEMA IF NOT EXISTS notes;

CREATE TABLE IF NOT EXISTS notes.note (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    TEXT NOT NULL,   -- Trex user ids are text
  title      TEXT NOT NULL,
  body       TEXT NOT NULL DEFAULT '',
  category   TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS note_user_idx
  ON notes.note(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS note_category_idx
  ON notes.note(category) WHERE category IS NOT NULL;
```

You don't run it yourself: because of `"migrations": { "schema": "notes" }`,
Trex calls the `migration` extension at startup for every plugin that
declares one — the equivalent of

```sql
SELECT * FROM trex_migration_run_schema(
  '<plugin dir>/migrations',
  'notes',
  '_config'
);
```

— and logs `Plugin notes: 1 migration(s) applied to schema "notes" (1 total)`.
Applied versions are tracked, so later boots apply only new files; versions
and integrity checksums land in `notes.refinery_schema_history`.

## 3. Function (5 min)

`functions/index.ts`:

```typescript
import { Pool } from "https://deno.land/x/postgres@v0.17.0/mod.ts";

const DATABASE_URL = Deno.env.get("DATABASE_URL")!;
const pool = new Pool(DATABASE_URL, 5, true);

Deno.serve(async (req: Request) => {
  const url = new URL(req.url);
  const userId = req.headers.get("x-user-id");
  if (!userId) {
    return new Response("Unauthenticated", { status: 401 });
  }

  // Routes:
  //   GET  /plugins/trex/notes-api/list             — list current user's notes
  //   POST /plugins/trex/notes-api/create           — create a note
  //   POST /plugins/trex/notes-api/admin/categorise — assign categories
  const path = url.pathname.replace(/^\/plugins\/trex\/notes-api/, "");

  const conn = await pool.connect();
  try {
    if (req.method === "GET" && path === "/list") {
      const r = await conn.queryObject`
        SELECT id, title, body, category, created_at
          FROM notes.note WHERE user_id = ${userId}
         ORDER BY created_at DESC LIMIT 50`;
      return Response.json(r.rows);
    }

    if (req.method === "POST" && path === "/create") {
      const { title, body } = await req.json();
      const r = await conn.queryObject`
        INSERT INTO notes.note (user_id, title, body)
        VALUES (${userId}, ${title}, ${body ?? ""})
        RETURNING id, title, body, created_at`;
      return Response.json(r.rows[0], { status: 201 });
    }

    if (req.method === "POST" && path === "/admin/categorise") {
      // The scope rule above gates this on notes:admin
      const { rules } = await req.json();
      let updated = 0;
      for (const { match, category } of rules) {
        const r = await conn.queryObject`
          UPDATE notes.note SET category = ${category}, updated_at = NOW()
           WHERE body ILIKE ${`%${match}%`} AND category IS NULL`;
        updated += r.rowCount ?? 0;
      }
      return Response.json({ updated });
    }

    return new Response("Not found", { status: 404 });
  } finally {
    conn.release();
  }
});
```

`functions/import_map.json`:

```json
{
  "imports": {
    "postgres": "https://deno.land/x/postgres@v0.17.0/mod.ts"
  }
}
```

## 4. UI (10 min)

A minimal React + Vite SPA that calls the function endpoints. For
simplicity it reads an access token from `localStorage` (`trex_token`);
paste one there while testing.

`src/main.tsx`:

```tsx
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

const BASE = "/plugins/trex/notes-api";
function token() { return localStorage.getItem("trex_token") ?? ""; }
async function api(path: string, init?: RequestInit) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      ...(init?.headers ?? {}),
      "Authorization": `Bearer ${token()}`,
      "Content-Type": "application/json",
    },
  });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

function App() {
  const [notes, setNotes] = useState<any[]>([]);
  const [draft, setDraft] = useState({ title: "", body: "" });

  async function load() { setNotes(await api("/list")); }
  useEffect(() => { load(); }, []);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    await api("/create", { method: "POST", body: JSON.stringify(draft) });
    setDraft({ title: "", body: "" });
    load();
  }

  return (
    <div style={{ maxWidth: 720, margin: "2rem auto", fontFamily: "system-ui" }}>
      <h1>Notes</h1>
      <form onSubmit={create} style={{ display: "grid", gap: 8, marginBottom: 24 }}>
        <input
          placeholder="Title"
          value={draft.title}
          onChange={e => setDraft({ ...draft, title: e.target.value })}
        />
        <textarea
          placeholder="Body"
          rows={4}
          value={draft.body}
          onChange={e => setDraft({ ...draft, body: e.target.value })}
        />
        <button type="submit">Add</button>
      </form>
      <ul>
        {notes.map(n => (
          <li key={n.id}>
            <strong>{n.title}</strong>
            {n.category && <em> · {n.category}</em>}
            <p>{n.body}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
```

`index.html`:

```html
<!doctype html>
<html><head><title>Notes</title></head>
<body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body>
</html>
```

`vite.config.ts`:

```typescript
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  base: "/plugins/trex/notes/",
  plugins: [react()],
  build: { outDir: "dist" },
});
```

Build:

```bash
npm install
npm run build
```

`dist/` is what the plugin's `ui.routes[0].dir` references.

## 5. Transform model (5 min)

For aggregate views — say "notes per category, last 30 days":

`project/models/notes_by_category.sql`:

```sql
SELECT
  category,
  COUNT(*)               AS notes,
  COUNT(DISTINCT user_id) AS users
FROM _config.notes.note
WHERE created_at >= NOW() - INTERVAL '30 days'
  AND category IS NOT NULL
GROUP BY category
ORDER BY notes DESC
```

The transform engine does **not** process Jinja templates like
`{{ source(...) }}` or `{{ config(...) }}`; use a raw cross-database
reference (`<database>.<schema>.<table>`) instead. Since the migration
in §2 writes into the metadata Postgres (attached in the engine as
`_config`, schema `notes`), the model reads from `_config.notes.note`.

Configuration goes in a sibling YAML file — SQL comments at the top of
the model are ignored:

```yaml
# project/models/notes_by_category.yml
materialized: view
endpoint:
  path: /by-category
```

The transform engine also requires a project-level manifest. `name` is
mandatory; `source_tables` lists bare table names to resolve against the
run's source schema (empty here, since the only source is cross-DB):

```yaml
# project/project.yml
name: notes
source_tables: []
```

Once deployed, this is reachable at
`GET /plugins/transform/notes/by-category?format=json`.

## 6. Local install + test (3 min)

While developing, the plugin lives in `plugins-dev/`, which the default
compose doesn't mount. Bind-mount it into **both** Trex services:
`trex-server` loads the plugin (UI, functions, transform registration),
while `trex-data` — where engine SQL runs in the two-node compose — reads
the migration and transform project files. Add this line under `volumes:`
of `trex-data` and `trex-server` in `docker-compose.yml`:

```yaml
      - ./plugins-dev/@trex/notes:/usr/src/plugins-dev/@trex/notes
```

Then recreate both services so the loader picks the plugin up:

```bash
docker compose up -d trex-data trex-server
docker compose logs trex-server --since=2m | grep -i notes
```

You should see lines like:

```
Found plugin notes (v0.1.0) [dev] in /usr/src/plugins-dev/@trex/notes
Registering static route: /plugins/trex/notes -> /usr/src/plugins-dev/@trex/notes/dist
Registered SPA fallback: /plugins/trex/notes/* -> /usr/src/plugins-dev/@trex/notes/dist/index.html
Registered transform plugin notes (project: /usr/src/plugins-dev/@trex/notes/project)
add fn /notes-api @ /usr/src/plugins-dev/@trex/notes/functions
Registered plugin notes [dev]
Plugin notes: 1 migration(s) applied to schema "notes" (1 total)
```

Run the transform once so the endpoint is registered. The transform
resolvers are admin-only and take a login JWT (not a `trex_…` API key):

```bash
TOKEN=$(curl -s -X POST 'http://localhost:8001/trex/auth/v1/token?grant_type=password' \
  -H "Content-Type: application/json" \
  -d '{"email":"admin@trex.local","password":"password"}' | jq -r .access_token)

curl -X POST http://localhost:8001/trex/graphql \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"query":"mutation { transformRun(pluginName: \"notes\", destDb: \"memory\", destSchema: \"notes_marts\", sourceDb: \"_config\", sourceSchema: \"notes\") { name action } }"}'

curl "http://localhost:8001/plugins/transform/notes/by-category?format=json" \
  -H "Authorization: Bearer $TOKEN"
```

Test the function as a regular user. Create one under **Admin → Users**,
assign it the `notes-author` role, and log in as that user (the same
`/trex/auth/v1/token?grant_type=password` call) to get `USER_TOKEN`:

```bash
curl -X POST http://localhost:8001/plugins/trex/notes-api/create \
  -H "Authorization: Bearer $USER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"title":"Hello","body":"My first note"}'

curl http://localhost:8001/plugins/trex/notes-api/list \
  -H "Authorization: Bearer $USER_TOKEN"
```

Without the role, the same calls return
`403 {"error":"Forbidden: insufficient scopes"}`; `admin/categorise` is
reserved for `notes-admin` and platform admins.

Open the UI in a browser at `http://localhost:8001/plugins/trex/notes/`.

## 7. Set up a registry (5 min)

For a publishable workflow, you need somewhere to push. Options:

- **Verdaccio** (local / dev): `npx verdaccio` → runs on `:4873`.
- **Azure Artifacts** / **GitHub Packages** / **AWS CodeArtifact** /
  **Nexus** / **Cloudsmith** for production private registries.
- **npmjs.com** if the plugin is open source.

For this tutorial, run Verdaccio as a service in the same
`docker-compose.yml`, so the Trex containers reach it as `verdaccio`:

```yaml
# docker-compose.yml, under services:
  verdaccio:
    image: verdaccio/verdaccio
    ports:
      - 4873:4873
```

```bash
docker compose up -d verdaccio
npm adduser --registry http://localhost:4873   # creates a local user
```

Configure Trex to install from it. The `tpm` extension reads
`TPM_REGISTRY_URL` in the process that executes the install SQL — that's
`trex-data` in the two-node compose — so set it on **both** Trex services
(replacing the value `trex-server` ships with):

```yaml
# docker-compose.yml: environment of trex-data and trex-server
TPM_REGISTRY_URL: "http://verdaccio:4873"
```

`PLUGINS_INFORMATION_URL` (set on `trex-server` in the default compose) is
optional: it only annotates the admin UI's plugin list with registry
versions and descriptions, and must return a JSON array (or an
Azure-Artifacts-style `{"value": [...]}`) of packages with `name` and
`versions: [{version, packageDescription}]`. Verdaccio has no such
endpoint, so remove it here.

## 8. Publish (2 min)

From `plugins-dev/@trex/notes/`:

```bash
npm run build               # rebuild dist/
npm publish --registry http://localhost:4873
```

You'll see:

```
+ @trex/notes@0.1.0
```

Verify it's there:

```bash
curl http://localhost:4873/@trex%2Fnotes
```

## 9. Install on a fresh Trex (3 min)

This is the deployment flow — what you'd do on a different host.

In the two-node compose, the install SQL runs on `trex-data` but plugins
are loaded by `trex-server`, so give both a shared install directory and
add it to the server's `PLUGINS_PATH` (which accepts a colon-separated
list). On the host, `mkdir plugins-tpm && sudo chown 1000:1000 plugins-tpm`
(the container user is uid 1000), then in `docker-compose.yml`:

```yaml
# under volumes: of both trex-data and trex-server
      - ./plugins-tpm:/usr/src/plugins-tpm
# under environment: of trex-server
      PLUGINS_PATH: /usr/src/plugins:/usr/src/plugins-tpm
```

and run `docker compose up -d trex-data trex-server`. Then, from a Trex
`psql` session (pgwire on host port `5433`; it needs a `password` in its
`SWARM_CONFIG` entry — see [SQL Reference → pgwire](../sql-reference/pgwire)):

```sql
-- See what's available
SELECT * FROM trex_plugin_info('@trex/notes');

-- Install it (with deps, if any) — lands in /usr/src/plugins-tpm/@trex/notes
SELECT * FROM trex_plugin_install_with_deps(
  '@trex/notes@0.1.0',
  '/usr/src/plugins-tpm'
);

-- Confirm
SELECT * FROM trex_plugin_list('/usr/src/plugins-tpm');
```

Restart the server (`docker compose restart trex-server`). The plugin
loads, the migration runs, the routes mount, the transform model
registers — same lifecycle as the dev install, except the log line reads
`[npm]` instead of `[dev]`.

The MCP tool `plugin-install` and the GraphQL `installPlugin` mutation
wrap the single-package `trex_plugin_install` and pass `PLUGINS_PATH` to it
as-is, so they only work when `PLUGINS_PATH` names a single directory that
the node executing the SQL can write.

## 10. Versioning + releases (5 min)

Treat the plugin like any other npm package:

- Use semver: bump patch (`0.1.1`) for bug fixes, minor (`0.2.0`) for
  features, major (`1.0.0`) for breaking changes.
- Tag releases in git.
- For migrations, **never edit applied migrations** — add a new
  `V2__…sql` file. Existing deployments apply it on the next
  install + restart.
- For function / UI changes, the new version replaces the old on
  install — there is no in-place hot upgrade. Restart is required.

A standard release flow:

```bash
# Edit, build, test locally
npm version patch     # bumps version, creates git tag
git push --tags

# Publish
npm run build
npm publish

# In production:
psql -h prod-trex -p 5433 -U trex -c \
  "SELECT * FROM trex_plugin_install_with_deps('@trex/notes@0.1.1', '/usr/src/plugins-tpm')"
# then restart the HTTP node(s)
```

For a CI flow, automate the build and `npm publish` steps on git tags.

## 11. Deprecation + removal

Plugins should announce deprecations before removing functionality. Mark
versions as deprecated in the registry with the standard npm command:

```bash
npm deprecate "@trex/notes@<0.3.0" "Replaced by @trex/notes-pro. Migrate via the import script." \
  --registry http://localhost:4873
```

Existing installs keep working; npm clients installing a deprecated version
get a warning.

To remove a plugin from a deployment:

```sql
SELECT * FROM trex_plugin_delete('@trex/notes', '/usr/src/plugins-tpm');
```

…then restart `trex-server`. This removes the directory but does **not**
drop the plugin's database schema (`notes` in the metadata Postgres) —
that's a separate, intentional operation:

```bash
psql -h localhost -p 65433 -U postgres -d testdb -c 'DROP SCHEMA notes CASCADE'
```

## 12. Distribution checklist

Before publishing v1.0:

- [ ] `package.json/files` array is correct — no source maps, no
      `node_modules`, no `.env`.
- [ ] Migrations are idempotent (`CREATE … IF NOT EXISTS`, `DROP … IF
      EXISTS`).
- [ ] Function code reads only env vars declared in `trex.functions.env`.
- [ ] Roles and scopes are namespaced (`notes:read`, not `read`).
- [ ] UI assets are built with the correct `base` URL
      (`/plugins/trex/notes/`), and UI and function routes use separate
      prefixes.
- [ ] Transform models declare freshness thresholds if the plugin is
      latency-sensitive.
- [ ] README with: install command, env vars consumed, scopes contributed,
      tables created, migration history.
- [ ] LICENSE file.
- [ ] CI publishing pipeline (npm publish on git tag).

## What you built

A real, distributable Trex plugin that:

- Combines several plugin types in one package.
- Authors its own authorization model with scoped roles.
- Carries its own schema migrations, owned by the plugin.
- Exposes a UI, three HTTP routes, and a transform endpoint.
- Publishes to an npm registry and installs cleanly on any Trex
  deployment.
- Has a versioning + deprecation story that scales to many releases.

This is the shape every published plugin should take. The plugins bundled
in the runtime image (for example `@trex/postgrest`, `@trex/storage`,
`@trex/pg-meta`) are npm packages with a `trex` block in the same way.

## Next steps

- [Concepts → Plugin System](../concepts/plugin-system) for the discovery
  + lifecycle + authorization model in depth.
- [Plugins](../plugins/overview) for per-type configuration references
  (UI, function, flow, migration, transform).
- [SQL Reference → tpm](../sql-reference/tpm) for the install / list /
  delete SQL surface.
- [APIs → MCP](../apis/mcp) — `plugin-install` and `plugin-list` MCP
  tools wrap the same flow for agents.
