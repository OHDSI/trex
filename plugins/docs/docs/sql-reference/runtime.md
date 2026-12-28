---
sidebar_position: 16
---

# runtime — Edge Runtime & Server Management

The `runtime` extension (extension name `trexas`) hosts the Deno-based edge
runtime that serves the Trex core management application — the web UI, GraphQL,
auth, MCP, and edge functions. It starts as a service extension from
`SWARM_CONFIG` at boot, but you can also start, stop, and inspect runtime
servers directly from SQL.

Each server runs a **main service** (the core server bundle) and an optional
**event worker**, both as compiled `.eszip` bundles.

## Functions

Every function below has a short alias without the `runtime_` segment
(e.g. `trex_start_server` for `trex_runtime_start`); both names call the same
implementation.

### `trex_runtime_start(host, port, main_service_path, event_worker_path)`

Start an edge runtime server. Alias: `trex_start_server`.

| Parameter | Type | Description |
|-----------|------|-------------|
| host | VARCHAR | Bind address. |
| port | INTEGER | Listen port. |
| main_service_path | VARCHAR | Path to the main service bundle (`.eszip`). |
| event_worker_path | VARCHAR | Path to the event worker bundle (`.eszip`). Pass `''` to run without an event worker. |

If `host:port` does not parse as a socket address the server falls back to
`127.0.0.1:8000`.

**Returns:** VARCHAR — `Trex server started: <server_id>`, or `Error: ...`.

```sql
SELECT trex_runtime_start(
  '0.0.0.0', 8001,
  '/usr/src/core/server/index.eszip',
  '/usr/src/core/event/index.eszip'
);
```

### `trex_runtime_start_with_config(config_json)`

Start a server from a JSON configuration (for options beyond the four
positional arguments). Alias: `trex_start_server_with_config`.

| Parameter | Type | Description |
|-----------|------|-------------|
| config_json | VARCHAR | JSON server configuration. |

Commonly used keys (all optional):

| Key | Default | Description |
|-----|---------|-------------|
| `host` | `0.0.0.0` | Bind address. |
| `port` | `8080` | Listen port. |
| `main_service_path` | `main.ts` | Main service entrypoint or bundle. |
| `event_worker_path` | none | Event worker entrypoint or bundle. |
| `tls_cert_path` / `tls_key_path` / `tls_port` | none | Serve TLS on an extra port. |
| `static_patterns` | `[]` | Glob patterns of static files to embed. |
| `user_worker_policy` | default | Worker pool policy. |
| `max_parallelism` / `global_max_parallelism` | none | Worker parallelism limits. |
| `worker_memory_limit_mb` | none | Memory cap per user worker. |
| `graceful_exit_deadline_sec` | `30` | Shutdown grace period. |
| `event_worker_exit_deadline_sec` | `30` | Event worker shutdown grace period. |
| `request_wait_timeout_ms` / `request_idle_timeout_ms` / `request_read_timeout_ms` | none | Request timeouts. |
| `import_map_path` | none | Import map for the workers. |
| `inspector` / `allow_main_inspector` | none / `false` | V8 inspector address and whether it may attach to the main worker. |
| `no_module_cache` | `false` | Disable the module cache. |
| `restrict_host_fs` | `false` | Restrict worker access to the host filesystem. |
| `enable_otel` | none | OpenTelemetry for `main`, `event` or `both` workers. |
| `otel_console` | none | Console log capture for OpenTelemetry: `ignore`, `capture` or `replace`. |

The full list lives in `TrexServerConfig` in
`plugins/runtime/src/trex_server.rs`.

**Returns:** VARCHAR — `Trex server started: <server_id>`, or an error message.

```sql
SELECT trex_runtime_start_with_config('{"host":"0.0.0.0","port":8001,"main_service_path":"/usr/src/core/server/index.eszip"}');
```

### `trex_runtime_stop(server_id)`

Stop a single running server by id. Alias: `trex_stop_server`.

| Parameter | Type | Description |
|-----------|------|-------------|
| server_id | VARCHAR | Server id (from `trex_runtime_list`). |

**Returns:** VARCHAR — status message.

```sql
SELECT trex_runtime_stop('srv-1');
```

### `trex_runtime_stop_all()`

Stop every running runtime server on this node. Alias: `trex_stop_all_servers`.

**Returns:** VARCHAR — status message.

```sql
SELECT trex_runtime_stop_all();
```

### `trex_runtime_create_bundle(entrypoint, output_path [, options])`

Compile a TypeScript/JavaScript entrypoint into an `.eszip` bundle that the
runtime can serve. Alias: `trex_create_bundle`.

| Parameter | Type | Description |
|-----------|------|-------------|
| entrypoint | VARCHAR | Path to the entry `.ts` / `.js` file. |
| output_path | VARCHAR | Path to write the `.eszip` bundle. |
| options | VARCHAR | Optional. JSON build options: `checksum` (`none`, `sha256` or `xxhash3`), `static_patterns` (array of globs), `no_module_cache` (boolean), `timeout_sec` (integer). |

**Returns:** VARCHAR — status message, or `Error: ...`.

```sql
SELECT trex_runtime_create_bundle('./functions/hello/index.ts', './functions/hello/index.eszip');
```

### `trex_runtime_list()`

List running runtime servers on this node. Alias: `trex_list_servers`.

**Returns:** TABLE

All columns are VARCHAR.

| Column | Description |
|--------|-------------|
| server_id | Server identifier. |
| ip | Bind address. |
| port | Listen port. |
| main_service_path | Main service bundle path. |
| event_worker_path | Event worker bundle path, or `none`. |
| started_at | Start timestamp (`YYYY-MM-DD HH:MM:SS UTC`). |
| policy | `default` or `user-defined`. |
| status | Always `running` (stopped servers are not listed). |

```sql
SELECT * FROM trex_runtime_list();
```

### `trex_runtime_version()`

Return the runtime extension version. Alias: `trex_version`.

**Returns:** VARCHAR — `trex extension v<version>`.

```sql
SELECT trex_runtime_version();
```

## Operational notes

- **Usually started via `SWARM_CONFIG`.** In the default deployment the
  `trexas` service is launched from the node's `extensions` list, not by hand.
  These functions are for scripted control and inspection.
- **Bundles are `.eszip`.** Edge functions and the core server ship as
  precompiled `.eszip` bundles; use `trex_runtime_create_bundle` (or the
  `trex`/`tbuild` CLI) to build them.
- **`TREX_CONNECTION_POOL_SIZE`.** When set to a positive integer at load
  time, the extension creates a query executor and streaming pool of that
  size on the shared connection. Unset or `0` disables them.

## Next steps

- [APIs → Functions](../apis/functions) — writing and invoking edge functions.
- [Deployment → Docker](../deployment/docker) — how `trexas` is wired into the
  default stack.
