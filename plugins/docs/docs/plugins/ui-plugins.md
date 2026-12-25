---
sidebar_position: 3
---

# UI Plugins

UI plugins serve static frontend assets and can add a top-nav entry to the web
shell. The web shell mounts such entries as
[single-spa](https://single-spa.js.org/) parcels, but plain static apps are
also supported.

## Configuration

```json
{
  "trex": {
    "ui": {
      "routes": [
        { "path": "/my-plugin", "dir": "dist", "spa": true }
      ],
      "nav": { "path": "/my-plugin", "label": "My Plugin" },
      "uiplugins": {
        "sidebar": [
          {
            "route": "/my-plugin",
            "label": "My Plugin",
            "icon": "LayoutDashboard",
            "children": [
              { "route": "/my-plugin/settings", "label": "Settings" }
            ]
          }
        ]
      }
    }
  }
}
```

## Static Routes

Each `routes` entry maps a URL path to a directory of static files inside the
plugin package:

| Field | Description |
|-------|-------------|
| `path` (or `source`) | URL path. For `@trex/` packages it is relative to `${PLUGINS_BASE_PATH}` (default `/plugins`) plus the scope segment, so `path: "/my-plugin"` in `@trex/my-plugin` is reachable at `/plugins/trex/my-plugin`. Packages under **any other scope** (including `@ohdsi/`) mount at the bare path, e.g. `/atlas`. |
| `dir` (or `target`) | Directory containing built assets, relative to the plugin root. |
| `spa` | When `true`, serves `index.html` for sub-paths without a file extension so client-side routers (React Router, Vue Router) work. Root-mounted (non-`@trex/`) routes get this fallback automatically. Paths that look like assets (`.js`, `.css`, …) are never answered with `index.html`. |

Routes register through Deno's native `op_register_static_route` operation. If
the native op is unavailable (e.g. running outside the Trex runtime) the loader
falls back to `express.static`. The SPA fallback re-reads `index.html` on every
request, so a rebuild is picked up without restarting trex.

UI routes are registered before the same plugin's function routes, so a UI and
a function can share a URL prefix: real files are served statically and
everything else falls through to the function.

## Top-Nav Entry

`ui.nav` adds a link to the web shell's top navigation:

| Field | Description |
|-------|-------------|
| `path` | Shell route for the entry, e.g. `/my-plugin`. |
| `label` | Link text. |

The shell fetches the entries from `GET /trex/api/web-config` and, when the
route is opened, loads `/plugins/trex/<plugin>/<plugin>-spa.js` (plus
`<plugin>-spa.css`) and mounts it with single-spa's `mountRootParcel`, passing
`domElement` and `basePath`. `<plugin>` is the package's short name, so the
plugin must build those two files into a directory served by one of its
`routes`. Entries are sorted by plugin name. The `TREX_WEB_NAV_EXTRA`
environment variable (a JSON array of `{ path, label, plugin }`) adds entries
and replaces a declared entry with the same `path`.

## `uiplugins` Navigation JSON

Everything under `uiplugins` is merged across plugins into one JSON document,
served at `GET ${PLUGINS_BASE_PATH}/ui` (and, with `D2E_COMPAT`, at
`/portal/plugin.json`, which the D2E portal renders its navigation from). It
is also returned by the `introspect-plugins-json` MCP tool. The trex web shell
itself does not read it — use `ui.nav` for that. Each key holds an array of
items, for example `sidebar`:

| Field | Description |
|-------|-------------|
| `route` | Navigation route. |
| `label` | Display label. |
| `icon` | Icon name, interpreted by the consuming front end. |
| `children` | Nested navigation items. |

Items are merged by `route` within each key — if the same route already exists,
the existing entry is updated (children are merged by route too); otherwise a
new entry is appended. Items without a `route` are ignored when a key already
exists.

## FQDN Substitution

Use `$$FQDN$$` anywhere in the `uiplugins` JSON and it will be replaced with the
`PUBLIC_FQDN` environment variable when the merged JSON is built. Useful
for plugins that need to inject the public-facing URL of the deployment into
client-side config.

## Building UI Plugins

UI plugins typically use a frontend framework (React, Vue, etc.) that builds to
static HTML/JS/CSS:

```bash
cd my-plugin
npm run build   # outputs to dist/
```

The built `dist/` directory is what gets referenced in the `routes` config.
