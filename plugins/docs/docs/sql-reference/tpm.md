---
sidebar_position: 4
---

# tpm — Plugin Package Manager

The `tpm` extension is Trex's NPM-compatible package manager. It resolves
plugin specifications against an NPM-style registry, fetches tarballs,
extracts them into a plugin directory, and tracks installed packages. The
admin UI's "Plugins" page and the GraphQL `installPlugin` mutation both
delegate here.

Use it when you want to install or manage plugins from SQL or scripts. For
the plugin system as a whole, see [Concepts → Plugin System](../concepts/plugin-system).

## Concepts

### Registry

`tpm` reads from the URL configured in the `TPM_REGISTRY_URL` environment
variable (default `https://registry.npmjs.org`). The registry must speak the standard NPM HTTP API (the same one
`npm install` uses) — `pkgs.dev.azure.com`, GitHub Packages, npm.js,
Verdaccio, and Sonatype Nexus all work.

A separate `PLUGINS_INFORMATION_URL` controls discovery (the package feed
listing): the admin UI lists what's available; `tpm` actually installs.

### Install layout

By convention, plugins install under `PLUGINS_PATH` (default `./plugins`)
with their scoped name preserved on disk:

```
plugins/
└── @trex/
    └── my-plugin/
        ├── package.json
        ├── functions/
        └── dist/
```

The plugin loader (re-)scans `PLUGINS_PATH` at server startup, so installs
take effect after restart. There is no live hot-reload of installed plugins
(only of dev-mounted ones in `PLUGINS_DEV_PATH`).

### Dependency resolution

`trex_plugin_install` installs a single package. `trex_plugin_install_with_deps`
walks the `dependencies` of each resolved version (semver ranges, up to 10
levels deep) and installs every dependency from the same registry into the
same directory. Dev dependencies are ignored and there is no scope filter —
every listed dependency is installed.

## Typical workflow

```sql
-- See what's in the registry
SELECT * FROM trex_plugin_info('@trex/notebook');

-- Inspect resolution + the dep tree before committing
SELECT * FROM trex_plugin_resolve('@trex/notebook@^1.0.0');
SELECT * FROM trex_plugin_tree('@trex/notebook@1.2.0');

-- Install with all dependencies
SELECT * FROM trex_plugin_install_with_deps('@trex/notebook@1.2.0', './plugins');

-- Confirm
SELECT * FROM trex_plugin_list('./plugins');

-- Restart the Trex container to pick up the new plugin

-- Later: remove
SELECT * FROM trex_plugin_delete('@trex/notebook', './plugins');
```

## Functions

Every function is a table function that returns a single `VARCHAR` column
holding one JSON document per row. Errors from the registry are returned as a
JSON row with an `error` key rather than raised.

### `trex_plugin(name)`

Smoke-test function: returns one row with the text `TPM <name> 📦` in a
column named `column0`. It does not contact the registry.

```sql
SELECT * FROM trex_plugin('hello');
```

### `trex_plugin_info(package_name)`

Fetch a package's registry metadata and return a curated summary. Used by
the admin UI's plugin browser.

**Returns:** TABLE(`package_info` VARCHAR) — one row:
`{"name", "description", "latest_version", "versions": [...], "dist_tags": {...}}`.

```sql
SELECT * FROM trex_plugin_info('@trex/notebook');
```

### `trex_plugin_resolve(package_spec)`

Resolve a version or semver range (or dist-tag) to a concrete version
without downloading.

**Returns:** TABLE(`resolve_info` VARCHAR) — one row:
`{"package", "resolved_version", "tarball_url", "dependencies": {...}, "shasum"}`.

```sql
SELECT * FROM trex_plugin_resolve('@trex/notebook@^1.0.0');
-- → {"package":"@trex/notebook","resolved_version":"1.4.2","tarball_url":"https://...","dependencies":{},"shasum":"..."}
```

### `trex_plugin_tree(package_spec)`

Show the dependency tree (up to 5 levels), one row per package. Good for
verifying what `install_with_deps` will pull in before you run it.
Dependencies that fail to resolve are skipped.

**Returns:** TABLE(`tree_info` VARCHAR) — one row per node:
`{"package", "version", "depth", "parent", "tree_line"}`.

```sql
SELECT * FROM trex_plugin_tree('@trex/notebook@1.4.2');
```

### `trex_plugin_install(package_spec, install_dir)`

Install a single package — no dependencies. Downloads the tarball, verifies
its `shasum`, and extracts it to `<install_dir>/<scope>/<name>`. Use only
when you're certain the deps already exist on disk; otherwise prefer
`install_with_deps`.

The archive is extracted next to the target directory and moved into place
once complete, so installing over an existing version replaces the whole
directory, and a failed install leaves the previous version as it was.
Archives may only contain regular files and directories, which is what
`npm pack` produces; archives with symbolic or hard links are rejected.

| Parameter | Type | Description |
|-----------|------|-------------|
| package_spec | VARCHAR | `@scope/name`, `@scope/name@version` or `@scope/name@semver-range`. |
| install_dir | VARCHAR | Target plugin directory (typically `./plugins`). |

**Returns:** TABLE(`install_results` VARCHAR) — one row:
`{"package", "version", "install_path", "success", "error"}`.

```sql
SELECT * FROM trex_plugin_install('@trex/notebook@1.4.2', './plugins');
```

### `trex_plugin_install_with_deps(package_spec, install_dir)`

Install a package and all of its transitive dependencies. A package that
appears several times in the tree is installed once per call; packages
already on disk are downloaded and extracted again.

**Returns:** TABLE(`install_results` VARCHAR) — one row per installed
package, same shape as `trex_plugin_install`.

```sql
SELECT * FROM trex_plugin_install_with_deps('@trex/notebook@1.4.2', './plugins');
```

### `trex_plugin_list(install_dir)`

Enumerate the installed plugins in a directory by reading each package's
`package.json`. Returns no rows if the directory does not exist.

**Returns:** TABLE(`list_info` VARCHAR) — one row per package:
`{"package", "version", "install_path"}`.

```sql
SELECT * FROM trex_plugin_list('./plugins');
```

### `trex_plugin_seed(install_dir)`

Bulk-install the plugins listed in the `PLUGINS_SEED` environment variable (a
JSON array of package names or specs). Used in build pipelines and at boot
to bake a known set of plugins into the runtime image. Names without a
version are resolved at the dist-tag in `PLUGINS_API_VERSION` (default
`latest`). Packages that already have a `package.json` on disk are skipped
unless `PLUGINS_SEED_UPDATE=true`. If `PLUGINS_SEED` is empty or unset, this
returns no rows.

**Returns:** TABLE(`seed_results` VARCHAR) — one row per seed entry:
`{"package", "version", "success", "skipped", "error"}`.

```sql
SELECT * FROM trex_plugin_seed('./plugins');
```

### `trex_plugin_delete(package_name, install_dir)`

Remove an installed plugin's directory (and its scope directory if that is
now empty). Does **not** remove dependencies even if they're now orphaned —
current `tpm` does not refcount.

**Returns:** TABLE(`delete_results` VARCHAR) — one row:
`{"package", "deleted", "error"}`.

```sql
SELECT * FROM trex_plugin_delete('@trex/notebook', './plugins');
```

## Operational notes

- **Restart required.** The plugin loader scans on server startup. Install
  via `tpm`, then restart Trex (the admin UI's "pendingRestart" flag tracks
  this).
- **Registry auth**: embed credentials directly in `TPM_REGISTRY_URL`
  (e.g. `https://user:token@private-registry/...`). This is the only supported
  auth mechanism — there is no separate auth-token environment variable.
- **Disk space**: installs are uncompressed tarballs. Large plugins (the
  notebook bundle, the storage worker) can run to 100+ MB each.
- **Aliases**: `tpm_install` is a deprecated alias for `trex_plugin_install`.
  Prefer the `trex_plugin_*` form in new code.

## Next steps

- [Concepts → Plugin System](../concepts/plugin-system) — what gets loaded
  after a successful install.
- [Plugins → Overview](../plugins/overview) — the per-type config a plugin's
  `package.json` declares.
- [APIs → MCP](../apis/mcp) — the `plugin-install` and `plugin-list` MCP
  tools wrap these SQL functions.
