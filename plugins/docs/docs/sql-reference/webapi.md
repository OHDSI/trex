---
sidebar_position: 14
---

# webapi — Embedded OHDSI WebAPI

The `webapi` extension runs the OHDSI WebAPI in-process, backed by the Trex
engine. WebAPI is the REST service behind OHDSI ATLAS — cohort definitions,
concept sets, characterizations, and the rest of the ATLAS backend. Running it
embedded means ATLAS talks to Trex directly instead of a separate WebAPI
deployment with its own database.

It ships as a GraalVM native-image shared library (`libwebapi-native.so`)
loaded on demand. The embedded WebAPI shares the host engine's database handle,
so it sees the same catalog and data as your SQL session — no separate
connection or data copy.

## Automatic start

You normally don't call these functions yourself. When the core server boots it
starts the embedded WebAPI (on port 8080) with `trex_webapi_start_nowait()`,
after waiting for the OIDC discovery document if `SECURITY_AUTH_OIDC_ENABLED`
is `true`. A failed start is logged and never blocks boot. Set
`WEBAPI_NATIVE_ENABLED=false` to skip it.

## Functions

The unprefixed `webapi_start` / `webapi_stop` / `webapi_status` names remain
registered as deprecated aliases for existing scripts; new SQL should use the
`trex_webapi_*` primaries.

All functions take no arguments and return a VARCHAR status message. If the
native library cannot be loaded, they return a message starting with `error:`
instead of failing.

### `trex_webapi_start()`

Start the embedded WebAPI and wait until its boot finishes. Hands the current
engine's database handle to WebAPI so it shares the same catalog instance.

**Returns:** VARCHAR — the status message from WebAPI.

```sql
SELECT trex_webapi_start();
```

### `trex_webapi_start_nowait()`

Queue the start and return `starting` immediately, without waiting for WebAPI
to boot. This is what the core server uses: WebAPI fetches the OIDC discovery
document during boot, and when trex itself serves that document a blocking
start would deadlock against it. Check readiness by polling WebAPI's port;
`trex_webapi_status()` queues behind the in-flight start and only answers once
it finishes.

```sql
SELECT trex_webapi_start_nowait();  -- 'starting'
```

### `trex_webapi_stop()`

Stop the embedded WebAPI.

**Returns:** VARCHAR — status message.

```sql
SELECT trex_webapi_stop();
```

### `trex_webapi_status()`

Report whether the embedded WebAPI is running.

**Returns:** VARCHAR — status message.

```sql
SELECT trex_webapi_status();
```

## Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `WEBAPI_NATIVE_LIB` | `libwebapi-native.so` | Path passed to `dlopen` for the native library (a bare name is looked up on the library path; the image installs it in `/usr/lib`). |
| `WEBAPI_NATIVE_ENABLED` | `true` | Core server: start WebAPI at boot. |
| `WEBAPI_OIDC_WAIT_MS` | `180000` | Core server: how long to wait for OIDC discovery before starting anyway. |

## Access to the cache and study endpoints

WebAPI also serves `/WebAPI/trexsql/*`, which ATLAS uses for source caches, live
cohort counts and study runs. Callers sign in to WebAPI, and WebAPI's own source
permissions decide what they may do. A user has access to a source through a
grant on it, or to every source through `read:source` or `write:source`; write
access includes read access.

| Endpoint | Needs |
|----------|-------|
| `GET {source}/cache/status` | Any signed-in user |
| `POST {source}/cache/count`, `/cache/inclusion`, `/cache/table1`, `/circe/render`; `GET {source}/vocab/search`, `/study/status` | Read access to the source |
| `POST` and `DELETE {source}/cache`; `DELETE {source}/cache/job`; `POST {source}/circe/execute`; `DELETE {source}/study/cancel` | Write access to the source |
| `GET cache/jobs`, `cache/files`, `study/jobs` | Any signed-in user; lists only sources they may read |
| `DELETE cache/files/{databaseCode}` | Write access to the source that owns the cache; `write:source` or `admin:source` for a cache no source owns |
| `POST {source}/study/execute`, `POST study/env`, `GET study/envs` | `write:source` or `admin:source` |
| `/WebAPI/trex/pythia/*` and proxies configured in `TREX_ROUTES` | Any signed-in user; with `TREX_WEBAPI_AUTH=true`, Pythia also needs the permission `trex:pythia` |

A request without a login gets `401`, one without the permission `403`. A
`databaseCode` other than the source's own needs the same access to the source
that owns that cache, except on `cache/status`. Cache files are always kept in
the configured cache directory; a `cachePath` in a request is ignored.

If WebAPI runs without security, there are no users to check and these endpoints
are open to every caller. That is the case only when no sign-in method
(`security.auth.*.enabled`, for example `SECURITY_AUTH_DB_ENABLED`) is on and
`security.allowAnonymousAccess` is `true`; WebAPI logs a warning at startup.
Enable a sign-in method on any deployment that others can reach.

## Operational notes

- **One instance per engine process.** The embedded WebAPI runs inside the
  engine and shares its database handle; stopping the engine stops WebAPI.
- **Native library required.** The functions load `libwebapi-native.so` lazily
  on the first call. A dedicated large-stack thread owns the GraalVM isolate and
  marshals start/stop/status calls to it, so calls run one at a time.

## Next steps

- [SQL Reference → atlas](atlas) — build OHDSI cohort definitions and render
  them to SQL directly.
- [SQL Reference → hades](hades) — run OHDSI HADES R analytics against the same
  data.
