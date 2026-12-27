import { withAuthenticatorPassword } from "../lib/db-url.ts";
import { STATUS_CODE } from "jsr:@std/http@^1.0/status";
import { Buffer } from "node:buffer";
import type { Express, NextFunction, Request, Response } from "express";
import { requestActor } from "../d2e-compat/lib/actor.ts";
import { authContext } from "../middleware/auth-context.ts";
import { pluginAuthz, d2eAuthn } from "../middleware/plugin-authz.ts";
import { requireAdmin } from "../middleware/canonical-url.ts";
import { requireRole } from "../middleware/require-role.ts";
import { scopeUrlPrefix, waitfor } from "./utils.ts";
import { buildWorkerHeaders } from "./worker-headers.ts";
import { PLUGINS_BASE_PATH } from "../config.ts";
import { apiLimiter } from "../middleware/rate-limit.ts";
import { buildDatabaseCredentials, getRegistrationEpoch } from "../d2e-compat/dbm-sync.ts";
import { d2eWorkerEnv } from "./d2e-worker-env.ts";
import { ensureAuthKeys } from "../auth/api-keys.ts";
import { serializeHotReload, watchEnabled, WatchedWorkers } from "./function-watch.ts";
import { deferInit } from "./deferred-init.ts";
import {
  devxWorkspaceDir,
  resolveServeFrom,
  SERVE_FROM_HEADER,
  SERVED_FROM_HEADER,
  serveFromEnabled,
} from "./serve-from.ts";

// eszip bundles are immutable on disk for the life of the process, so read each
// one once and cache the bytes in memory — re-reading the (brotli-compressed)
// bundle from disk on every worker create is pure overhead on the hot path.
const _eszipCache = new Map<string, Uint8Array>();
async function readEszipCached(eszipPath: string): Promise<Uint8Array> {
  const cached = _eszipCache.get(eszipPath);
  if (cached) return cached;
  const bytes = await Deno.readFile(eszipPath);
  _eszipCache.set(eszipPath, bytes);
  return bytes;
}

// buildDatabaseCredentials() marshals the whole credential registry across the
// Trex.DatabaseManager FFI boundary and JSON-serializes it. Doing that on every
// _callWorker — once per request, and again for each cross-worker fan-out hop —
// was the dominant per-request cost under D2E_COMPAT. The registry only changes
// on a deliberate sync (getRegistrationEpoch advances on boot and /trex/db
// writes), so memoize the serialized value and rebuild only when the epoch moves.
let _dbCredsJson: string | null = null;
let _dbCredsEpoch = -1;
function cachedDatabaseCredentialsJson(): string {
  const epoch = getRegistrationEpoch();
  if (_dbCredsJson === null || _dbCredsEpoch !== epoch) {
    _dbCredsJson = JSON.stringify(buildDatabaseCredentials());
    _dbCredsEpoch = epoch;
  }
  return _dbCredsJson;
}
export const ROLE_SCOPES: Record<string, string[]> = {};
export const REQUIRED_URL_SCOPES: Array<{
  path: string;
  scopes: string[];
  httpMethods?: string[];
  /** Request key carrying the dataset id; its presence makes the id mandatory for researchers. */
  datasetId?: string;
}> = [];

// Service-account client id -> the plugin role name granting its scopes. A
// client-credentials token carries no role claim, so authz resolves its grants from
// the token `sub` (== the Logto client id), while plugin manifests declare those
// grants under the NAME of the env var holding that id (IDP_ALP_DATA_CLIENT_ID).
export const SERVICE_CLIENT_ROLES: Record<string, string> = {};

// A role name ending in _CLIENT_ID is an env reference, not a literal role. d2e
// exports these ids with a doubled underscore after the prefix
// (IDP_ALP_DATA_CLIENT_ID -> IDP__ALP_DATA_CLIENT_ID), so try that spelling too.
function resolveServiceClientId(roleName: string, get: EnvGet): string | null {
  if (roleName.includes("${")) return substituteEnvVars(roleName, get) || null;
  if (!roleName.endsWith("_CLIENT_ID")) return null;
  for (const name of [roleName, roleName.replace(/^([A-Z0-9]+)_/, "$1__")]) {
    const value = get(name);
    if (value) return value;
  }
  return null;
}

export function registerPluginRoles(roles: Record<string, string[]>, get: EnvGet = hostEnv) {
  for (const [roleName, scopes] of Object.entries(roles)) {
    if (ROLE_SCOPES[roleName]) {
      ROLE_SCOPES[roleName] = ROLE_SCOPES[roleName]
        .concat(scopes)
        .filter((v: string, i: number, self: string[]) => self.indexOf(v) === i);
    } else {
      ROLE_SCOPES[roleName] = scopes;
    }
    const clientId = resolveServiceClientId(roleName, get);
    if (clientId) SERVICE_CLIENT_ROLES[clientId] = roleName;
  }
}

// Accounts that call role-gated plugins on their own behalf (the user an agent
// mints tokens for). ensureRolesExist grants them the role at boot.
export const SERVICE_USER_ROLES: Array<{ userId: string; role: string }> = [];

export const REGISTERED_FUNCTIONS: Array<{
  name: string;
  source: string;
  function: string;
}> = [];

// Inter-service request map (function name -> handler)
export const fnmap: Record<string, (req: globalThis.Request) => Promise<globalThis.Response>> = {};

// deno-lint-ignore no-explicit-any
const Trex = (globalThis as any).Trex;
if (Trex?.createRequestListener) {
  Trex.createRequestListener(
    async (
      message: any,
      respond: (data: any) => void
    ) => {
      try {
        if (!message?.request) {
          respond({
            ok: false,
            status: 400,
            statusText: "Bad Request",
            headers: { "Content-Type": "application/json" },
            body: { error: "Invalid message structure" },
          });
          return;
        }

        const handler = fnmap[message.service];
        if (handler === undefined) {
          respond({
            ok: false,
            status: 404,
            statusText: "Not Found",
            headers: { "Content-Type": "application/json" },
            body: { error: `Unknown service: ${message.service}` },
          });
          return;
        }

        const httpResponse = await handler(message.request);
        if (httpResponse instanceof Response) {
          const responseBody = await httpResponse.text();
          respond({
            body: responseBody,
            status: httpResponse.status,
            statusText: httpResponse.statusText,
            ok: httpResponse.ok,
            headers: Object.fromEntries(httpResponse.headers.entries()),
            url: httpResponse.url,
          });
        } else {
          respond(httpResponse);
        }
      } catch (error: any) {
        respond({
          ok: false,
          status: 500,
          statusText: "Internal Server Error",
          headers: { "Content-Type": "application/json" },
          body: { error: error.message },
        });
      }
    }
  );
}

type EnvGet = (name: string) => string | undefined;
const hostEnv: EnvGet = (name) => Deno.env.get(name);

// The host variables a plugin registered at runtime (a devx app) may read. Its
// manifest is written by the app's author, not by whoever runs the server.
// DEVX_APP_ENV_ALLOWLIST adds names (comma-separated).
const RUNTIME_PLUGIN_ENV = [
  "BASE_PATH", "PLUGINS_BASE_PATH", "BETTER_AUTH_URL", "PUBLIC_FQDN",
  "NODE_ENV", "LOG_LEVEL", "TZ",
];

export function pluginEnv(runtimeRegistered: boolean): EnvGet {
  if (!runtimeRegistered) return hostEnv;
  const allowed = new Set([
    ...RUNTIME_PLUGIN_ENV,
    ...(hostEnv("DEVX_APP_ENV_ALLOWLIST") ?? "").split(",").map((n) => n.trim()).filter(Boolean),
  ]);
  return (name) => {
    if (allowed.has(name)) return hostEnv(name);
    if (hostEnv(name) !== undefined) {
      console.warn(`plugin env: ${name} is not available to runtime-registered plugins (see DEVX_APP_ENV_ALLOWLIST)`);
    }
    return undefined;
  };
}

function substituteEnvVars(input: string, get: EnvGet = hostEnv): string {
  let result = input;
  const maxIterations = 10;
  let iteration = 0;
  while (iteration < maxIterations) {
    const before = result;
    result = processVariables(result, get);
    if (result === before) break;
    iteration++;
  }
  // Only rewrite a value that the plugin has actually resolved from its
  // environment. Never substitute a password into a caller-provided URI.
  if (input.includes("${PGRST_DB_URI") && result && result === Deno.env.get("PGRST_DB_URI")) {
    return withAuthenticatorPassword(result);
  }
  return result;
}

function processVariables(input: string, get: EnvGet): string {
  let result = "";
  let i = 0;
  while (i < input.length) {
    if (input[i] === "$" && input[i + 1] === "{") {
      const varContentStart = i + 2;
      let braceCount = 1;
      let j = varContentStart;
      while (j < input.length && braceCount > 0) {
        if (input[j] === "{") braceCount++;
        else if (input[j] === "}") braceCount--;
        j++;
      }
      if (braceCount === 0) {
        const varExpression = input.substring(varContentStart, j - 1);
        result += substituteVariable(varExpression, get);
        i = j;
      } else {
        result += input[i];
        i++;
      }
    } else {
      result += input[i];
      i++;
    }
  }
  return result;
}

function substituteVariable(varExpression: string, get: EnvGet): string {
  const operatorMatch = varExpression.match(/^([^:?+-]+)([:+-]?[?+-])(.*)$/);
  if (operatorMatch) {
    const [, varName, operator, operand] = operatorMatch;
    const envValue = get(varName);
    const isSet = envValue !== undefined;
    const isNonEmpty = isSet && envValue !== "";
    switch (operator) {
      case ":-":
        return isNonEmpty ? envValue! : operand;
      case "-":
        return isSet ? envValue! : operand;
      case ":?":
        if (!isNonEmpty)
          throw new Error(operand || `${varName}: parameter null or not set`);
        return envValue!;
      case "?":
        if (!isSet)
          throw new Error(operand || `${varName}: parameter not set`);
        return envValue!;
      case ":+":
        return isNonEmpty ? operand : "";
      case "+":
        return isSet ? operand : "";
      default:
        return "${" + varExpression + "}";
    }
  }
  const envValue = get(varExpression);
  return envValue !== undefined ? envValue : "";
}

export function substituteEnvVarsInObject(obj: any, get: EnvGet = hostEnv): any {
  if (typeof obj === "string") return substituteEnvVars(obj, get);
  if (Array.isArray(obj)) return obj.map((v) => substituteEnvVarsInObject(v, get));
  if (obj !== null && typeof obj === "object") {
    const result: any = {};
    for (const [key, value] of Object.entries(obj)) {
      result[key] = substituteEnvVarsInObject(value, get);
    }
    return result;
  }
  return obj;
}

// Under D2E_COMPAT, function workers bake the DB registry (DATABASE_CREDENTIALS,
// built from Trex.DatabaseManager) into their startup env. The runtime reuses
// workers by servicePath, so a worker created before a database was registered at
// runtime keeps a stale credential set — analytics-svc then 404s /alpdb/schema/exists
// for the just-added DB ("not found in analyticsCredentials"), failing demo setup.
// We record the registration epoch each path's worker was created at; when a later
// deliberate registry sync bumps the epoch (getRegistrationEpoch in dbm-sync), the
// next call to that path forceCreates a fresh worker so it re-reads the registry.
//
// The trigger is the sync epoch, NOT a content hash of getCredentials(): runtime
// cache attaches (POST /trex/attach, e.g. a dataset's source DB and cache) mutate
// the credential view mid-flow, so a content signature would churn workers during
// long operations like DQD and crash them. Only syncTrexDatabaseManager — boot and
// /trex/db writes — bumps the epoch, so cache attaches leave warm workers untouched.
const _workerEpoch = new Map<string, number>();

// Only credential-caching services need a fresh worker when the registry changes —
// they read Trex.databaseManager() at worker startup and cache the result, so a warm
// one misses a runtime-registered DB. Other workers MUST NOT be recreated mid-flight:
// the d2e demo orchestrator, for one, holds async setup progress in an in-memory Map,
// and recreating it loses that state (its /demo/progress then 500s). Scope forceCreate
// to an allowlist (override via D2E_COMPAT_CRED_REFRESH_SERVICES) matched against the
// service path/dir.
const _CRED_REFRESH_SERVICES = (Deno.env.get("D2E_COMPAT_CRED_REFRESH_SERVICES") ??
  "analytics-svc,cdw-svc,terminology-svc,parquet-export,portal")
  .split(",").map((s) => s.trim()).filter(Boolean);
function _needsCredentialRefresh(servicePath: string, dir: string): boolean {
  const hay = `${servicePath} ${dir}`;
  return _CRED_REFRESH_SERVICES.some((s) => hay.includes(s));
}

// SSE (text/event-stream) and eve's NDJSON session stream
// (application/x-ndjson) must both be piped to the client as they arrive
// rather than buffered — buffering waits for the worker stream to close,
// which for a live tail never happens until the client disconnects.
function isStreamingContentType(contentType: string): boolean {
  return contentType.includes("text/event-stream") || contentType.includes("application/x-ndjson");
}

type FunctionWorker = {
  fetch(req: globalThis.Request, options: { signal: AbortSignal }): Promise<globalThis.Response>;
};
const watchedWorkers = new WatchedWorkers<FunctionWorker>();

async function _callWorker(
  req: globalThis.Request,
  servicePath: string,
  imports: string | null,
  fncfg: any,
  dir: string,
  xenv: any,
  pluginName?: string,
  runtimeRegistered?: boolean,
  signal?: AbortSignal,
  // Set for a per-request x-devx-serve-from override (see serve-from.ts):
  // servicePath/imports/dir already point into the devx workspace copy. Such a
  // request always gets a fresh, uncached, source-built worker keyed by the
  // copy's path, so it never reuses or replaces the pooled worker of the
  // registered servicePath.
  devxOverride = false
): Promise<globalThis.Response> {
  const myenv = Object.assign(
    {},
    xenv["_shared"],
    fncfg.env in xenv ? xenv[fncfg.env] : {},
    {
      TREX_FUNCTION_PATH: dir,
      ...(await d2eWorkerEnv({
        get: (k) => Deno.env.get(k),
        databaseCredentialsJson: cachedDatabaseCredentialsJson,
        serviceRoleKey: async () => (await ensureAuthKeys()).serviceRoleKey,
        pluginName,
        runtimeRegistered,
      })),
    },
  );
  const _myenv = Object.keys(myenv).map((k) => [
    k,
    typeof myenv[k] === "string" ? myenv[k] : JSON.stringify(myenv[k]),
  ]);

  // Force a fresh worker when a deliberate registry sync has bumped the epoch since
  // the last worker was created for this path (see _workerEpoch above). First call
  // records the epoch without forcing; only a subsequent bump triggers a recreate.
  let forceCreate = false;
  if (!devxOverride && Deno.env.get("D2E_COMPAT") === "true" && _needsCredentialRefresh(servicePath, dir)) {
    const epoch = getRegistrationEpoch();
    const prev = _workerEpoch.get(servicePath);
    if (prev !== undefined && prev !== epoch) forceCreate = true;
    _workerEpoch.set(servicePath, epoch);
  }

  // Dev hot-reload: with DEVX_HOT_RELOAD on, spin a fresh edge worker on every
  // request for functions served from the devx workspace, so source edits are
  // picked up live without a restart or rebuild. Scoped to the workspace dir so
  // the baked platform functions (pooled, cached) are untouched. A fresh worker
  // loads source from servicePath; an eszip bundle still overrides source, so
  // hot-reload applies to unbundled (source) dev functions only.
  // A serve-from override is always hot-reloaded: its paths are already
  // validated to lie in the workspace, but as realpaths, which need not share
  // the configured DEVX_WORKSPACE_DIR spelling (e.g. /tmp behind a symlink), so
  // it does not depend on the prefix test below.
  const _wsDir = devxWorkspaceDir();
  const _hotReload = devxOverride || (Deno.env.get("DEVX_HOT_RELOAD") === "true" &&
    (servicePath.startsWith(_wsDir) || dir.startsWith(_wsDir)));
  // Local WATCH reuses DevX source builds, without enabling serve-from
  // or changing DevX's own fresh-worker-per-request contract.
  const watched = !_hotReload && watchEnabled(Deno.env.get("WATCH"), pluginName, fncfg.function);
  const fromSource = _hotReload || watched;

  const options: any = {
    servicePath,
    memoryLimitMb: fncfg.memoryLimitMb ?? 4096,
    // Per-config like memoryLimitMb/cpuTimeSoftLimitMs above, because 30 minutes
    // is right for a request/response function but far too short for an agent
    // turn. A claw coding turn makes several askCodeAgent hand-offs at 5-12
    // minutes each; observed turns died at 29m01s and 23m25s with the runtime
    // logging `reason: "EarlyDrop"`, while every turn that COMPLETED was under
    // 12 minutes. A dropped worker never runs finishTurn, so the turn sat
    // `running` and silently queued every later message behind it until the
    // 2-hour stale sweep. The agents plugin raises this (see plugin/agents.ts);
    // everything else keeps the previous 30-minute lifetime.
    workerTimeoutMs: fncfg.workerTimeoutMs ?? 30 * 60 * 1000,
    // Hot-reload needs BOTH a fresh worker (forceCreate) AND a source re-read:
    // with the module cache on, a fresh worker still loads the cached module, so
    // the file edit is invisible. Bypass the cache only for hot-reloaded workers.
    noModuleCache: fromSource,
    importMapPath: imports,
    envVars: _myenv,
    forceCreate: fromSource || forceCreate,
    netAccessDisabled: false,
    cpuTimeSoftLimitMs: fncfg.cpuTimeSoftLimitMs ?? 60_000_000,
    cpuTimeHardLimitMs: fncfg.cpuTimeHardLimitMs ?? 120_000_000,
    // d2e function plugins are NestJS/typedi/TypeORM apps that rely on
    // emitDecoratorMetadata for dependency injection and routing. Without this
    // the metadata is never emitted and controllers/services fail to instantiate
    // ("No url is set ...", 404s, hangs). The d2e fork set this for all workers;
    // harmless for non-decorator (@trex) functions.
    decoratorType: "typescript_with_metadata",
    // The d2e fork granted host fs access to every worker. typeorm/npm:pg and the
    // NestJS module loader touch the filesystem during init; denying it can make
    // dataSource.initialize() hang silently. Default ON, allow explicit opt-out.
    allowHostFsAccess: fncfg.allowHostFsAccess !== false,
    ...(fncfg.permissions ? { permissions: fncfg.permissions } : {}),
    context: {
      // The JS bootstrap gates the Deno fs API blocklist on context, not on the
      // top-level option, which only unblocks the module loader.
      allowHostFsAccess: fncfg.allowHostFsAccess !== false,
      useReadSyncFileAPI: true,
      unstableSloppyImports: true,
      sourceMap: true,
    },
  };

  if (fncfg.eszip && !fromSource) {
    // Prebuilt eszip; fall back to source if absent (e.g. unbundled dev plugin).
    // Skipped under hot-reload so edits to source are always what runs.
    try {
      options.maybeEszip = await readEszipCached(`${dir}${fncfg.eszip}`);
    } catch {
      /* no bundle on disk — use servicePath source */
    }
  }

  // Callers that don't care about cancellation (e.g. the inter-service
  // fnmap handler, which has no client response to tie an abort to) pass no
  // signal — fall back to a controller that's never aborted, matching prior
  // behavior.
  const fetchSignal = signal ?? new AbortController().signal;

  // deno-lint-ignore no-explicit-any
  const spawn = (): Promise<FunctionWorker> => (globalThis as any).EdgeRuntime.userWorkers.create(options);
  const makeWorker = () => {
    if (watched) return watchedWorkers.acquire(servicePath, dir, imports, forceCreate, spawn);
    return _hotReload ? serializeHotReload(servicePath, spawn) : spawn();
  };
  let current: FunctionWorker | undefined;
  // A watched handle may have expired between calls. Keep the request body
  // available for the existing single retry if the pool rejects that handle.
  const retryReq = watched && req.body ? req.clone() : req;
  try {
    current = await makeWorker();
    return await current.fetch(req, { signal: fetchSignal });
  } catch (e: any) {
    const expired = watched && current && (e?.message === "user worker not available" ||
      e?.message === "request cannot be handled because the worker has already retired");
    const Cancelled = (Deno.errors as any).WorkerRequestCancelled;
    const cancelled = Cancelled && e instanceof Cancelled;
    if (expired || cancelled) {
      if (watched && current) watchedWorkers.invalidate(servicePath, current);
      if (!fetchSignal.aborted) {
        const worker = await makeWorker();
        return await worker.fetch(retryReq, { signal: fetchSignal });
      }
    }
    console.error("Worker call error:", e);
    return new globalThis.Response(JSON.stringify({ msg: e.toString() }), {
      status: STATUS_CODE.InternalServerError,
      headers: { "Content-Type": "application/json" },
    });
  }
}

async function _callInit(
  servicePath: string,
  imports: string | null,
  fnEnv: string,
  xenv: any,
  eszip: string | null,
  dir: string,
  fncfg: any = {},
  pluginName?: string,
  runtimeRegistered?: boolean
) {
  const myenv = Object.assign(
    {},
    xenv["_shared"],
    fnEnv in xenv ? xenv[fnEnv] : {},
    {
      TREX_FUNCTION_PATH: dir,
      ...(await d2eWorkerEnv({
        get: (k) => Deno.env.get(k),
        databaseCredentialsJson: cachedDatabaseCredentialsJson,
        serviceRoleKey: async () => (await ensureAuthKeys()).serviceRoleKey,
        pluginName,
        runtimeRegistered,
      })),
    },
  );
  const _myenv = Object.keys(myenv).map((k) => [
    k,
    typeof myenv[k] === "string" ? myenv[k] : JSON.stringify(myenv[k]),
  ]);

  const options: any = {
    servicePath,
    memoryLimitMb: 1000,
    workerTimeoutMs: 3 * 60 * 1000,
    noModuleCache: false,
    importMapPath: imports,
    envVars: _myenv,
    forceCreate: false,
    netAccessDisabled: false,
    cpuTimeSoftLimitMs: 100000,
    cpuTimeHardLimitMs: 200000,
    // Init functions run DB migrations whose knex MigrationSource enumerates a
    // migrations/ directory via Deno.readDir; without host fs access that throws
    // `NotSupported` and the migration never runs (e.g. the usermgmt schema is
    // missing, so getMe 500s and DQD flow runs fail). _callWorker already grants
    // this to every regular worker, matching the d2e fork which granted host fs
    // access to ALL workers. Read it from the init config like _callWorker reads
    // fncfg — default ON, so an init entry can opt out via package.json
    // ("allowHostFsAccess": false) without changing the core.
    allowHostFsAccess: fncfg.allowHostFsAccess !== false,
    // Match _callWorker: emit decorator metadata so NestJS-style init functions
    // instantiate. Harmless for non-decorator functions.
    decoratorType: fncfg.decoratorType ?? "typescript_with_metadata",
    context: {
      allowHostFsAccess: fncfg.allowHostFsAccess !== false,
      useReadSyncFileAPI: true,
      unstableSloppyImports: true,
    },
  };

  let bundled = false;
  if (eszip) {
    // Prebuilt eszip; fall back to source if absent.
    try {
      options.maybeEszip = await readEszipCached(`${dir}${eszip}`);
      bundled = true;
    } catch {
      // Said out loud, because the fallback is invisible otherwise: a function
      // configured to run from a bundle that quietly runs from source instead
      // behaves differently, and if the source then fails to boot the bundle is
      // the first thing worth knowing about.
      console.warn(
        `init fn ${servicePath}: no eszip at ${dir}${eszip}; falling back to source`,
      );
    }
  }

  try {
    // deno-lint-ignore no-explicit-any
    await (globalThis as any).EdgeRuntime.userWorkers.create(options);
  } catch (e) {
    // The runtime reports a failed bootstrap as a bare errno with no path, which
    // says nothing about which function failed or why. What it almost always
    // means is that the function's dependencies are not in the runtime's module
    // cache: a bundled function carries its own, a source one does not.
    const detail = e instanceof Error ? e.message : String(e);
    console.error(
      `Init worker error for ${servicePath} (${bundled ? "eszip" : "source"}` +
        `${imports ? `, import map ${imports}` : ""}): ${detail}`,
    );
    if (!bundled && /bootstrap|No such file or directory/i.test(detail)) {
      console.error(
        `  ${servicePath} runs from source, so its dependencies must already be in the ` +
          `runtime's module cache. Cache them at build time, or ship the function ` +
          `as an eszip bundle.`,
      );
    }
  }
}


// Scopes whose plugins are first-party trusted: their function routes mount
// scoped under PLUGINS_BASE_PATH/<scope>/ and are guarded by trex's own auth
// (authContext + pluginAuthz) instead of the d2e/legacy Logto path, and their
// agents plugins are allowed to mount (see agents.ts). @ohdsi is OHDSI's own
// publishing scope — GitHub Packages only accepts owner-scoped names, so
// first-party plugins built in OHDSI repos (e.g. the Pythia agent) publish as
// @ohdsi/* and must be trusted like @trex/*. UI plugins are NOT affected:
// ui.ts keeps non-@trex UI plugins root-mounted so @ohdsi/atlas3 stays at
// /atlas.
export const TRUSTED_PLUGIN_SCOPES = ["@trex/", "@ohdsi/"];
export function isTrustedPluginScope(name: string): boolean {
  return TRUSTED_PLUGIN_SCOPES.some((s) => name.startsWith(s));
}

// Live-config indirection (skills plugin type, re-stage-and-swap): an agents
// mount passes fncfg.liveConfig, a MUTABLE ref whose fields are re-read on
// every request. Swapping servicePath/importMapPath/xenv on the ref
// atomically repoints the mount at a freshly staged dir — the worker pool
// keys workers by servicePath, so the next request lazily creates a worker
// from the new dir; no restart API needed. Absent liveConfig (every other
// plugin type), behavior is unchanged.
export interface LiveWorkerConfig {
  servicePath: string;
  importMapPath: string | null;
  xenv: unknown;
}

export function _addFunction(
  app: Express,
  url: string,
  path: string,
  imports: string | null,
  fncfg: any,
  dir: string,
  name: string,
  xenv: any,
  runtimeRegistered: boolean
) {
  REGISTERED_FUNCTIONS.push({ name, source: url, function: fncfg.function });

  const live = fncfg?.liveConfig as LiveWorkerConfig | undefined;
  const cur = () => live ?? { servicePath: path, importMapPath: imports, xenv };

  // Worker-to-worker calls (Trex.tokioChannel) address functions by the
  // UNSCOPED plugin name + function path, e.g. `d2e-functions/portal` or
  // `fhir/fhir-gateway` — never the npm scope (`@data2evidence/...`). The plugin
  // loader passes the scoped fullName here, so register the fnmap handler under
  // both the scoped key and the unscoped short key; otherwise every inter-service
  // call (usermgmt→portal getDatasets, etc.) hits "Unknown service" → 404 and the
  // caller silently gets undefined.
  const shortName = name.startsWith("@") && name.includes("/")
    ? name.slice(name.indexOf("/") + 1)
    : name;
  const handler = (req: globalThis.Request) => {
    const c = cur();
    return _callWorker(req, c.servicePath, c.importMapPath, fncfg, dir, c.xenv, name, runtimeRegistered);
  };
  fnmap[`${name}${fncfg.function}`] = handler;
  fnmap[`${shortName}${fncfg.function}`] = handler;

  const scopePrefix = scopeUrlPrefix(name);
  // Trusted-scope plugins mount scoped under PLUGINS_BASE_PATH/<scope>/;
  // d2e/legacy plugins (@data2evidence, ...) mount their function routes at the
  // bare source path (/analytics-svc, /system-portal, ...) as the d2e fork did,
  // so the d2e UI's API calls keep resolving.
  // Match both the bare source (`/list`) and any sub-path (`/list/...`).
  // Express 4's `/list/*` pattern requires content after `/list/`, so we
  // register two routes to cover both shapes.
  const isTrustedPlugin = isTrustedPluginScope(name);
  const fullSource = isTrustedPlugin
    ? PLUGINS_BASE_PATH + scopePrefix + url
    : url;
  // Trusted-scope plugins go through trex's auth (authContext + pluginAuthz, keyed
  // on the trex HS256 session). d2e/legacy plugins carry a Logto RS256 JWT that
  // authContext can't validate, so they use d2eAuthn: it verifies the Logto token
  // against the Logto JWKS and enforces the role/URL scope check before forwarding
  // to the worker (which only decodes the token). This restores the authn+authz the
  // d2e fork did itself; without it a forged JWT would be trusted. Public paths are
  // allowlisted inside d2eAuthn.
  //
  // authExemptPattern (agents channel routes, task-4): a trusted-scope plugin may
  // mark a subset of its paths as auth-exempt at the proxy — for agents, the channel
  // subpaths ({basePath}/eve/v1/<channelId>/*), which are authenticated by the
  // adapter's own platform-signature verify() inside the worker, NOT by a trex
  // JWT. Those paths skip authContext+pluginAuthz (which would otherwise 401 an
  // unauthenticated platform webhook). Everything else — session/chat/health/
  // info — keeps full proxy auth, unchanged. Non-agent plugins never set this,
  // so their auth behavior is byte-for-byte identical to before.
  const authExemptPattern = fncfg.authExemptPattern as RegExp | undefined;
  // adminOnly: for workers that act with the server's own database or service
  // credentials and leave checking the caller to the proxy (pg-meta, studio).
  const authz = fncfg.adminOnly ? requireAdmin(`${url} is admin-only`) : pluginAuthz;
  // requiredRole: only users holding this application role (and admins) get in,
  // on every path of the mount. Checked per mount, so URL spelling is irrelevant.
  const role = fncfg.requiredRole as string | undefined;
  if (role && !isTrustedPlugin) console.warn(`${name}: requiredRole on ${url} is ignored outside a trusted scope`);
  if (role && isTrustedPlugin) registerPluginRoles({ [role]: [] });
  const roleGate = role ? requireRole(role) : undefined;
  const trexAuth = (req: Request, res: Response, next: NextFunction) => {
    if (!fncfg.adminOnly && authExemptPattern && authExemptPattern.test(req.path)) return next();
    authContext(req, res, (err?: unknown) => {
      if (err) return next(err as Error);
      authz(req, res, (authzErr?: unknown) => {
        if (authzErr) return next(authzErr as Error);
        return roleGate ? roleGate(req, res, next) : next();
      });
    });
  };
  const authMw = isTrustedPlugin ? [trexAuth] : [d2eAuthn];
  app.all([fullSource, fullSource + "/*"], apiLimiter, ...authMw, async (req: Request, res: Response) => {
    // Propagate a client disconnect (browser tab closed, live tail dropped,
    // etc.) into the worker fetch so a long-lived stream (session tail,
    // SSE) doesn't run forever unread. "close" also fires on a normal,
    // fully-written response — only abort when the response hasn't
    // finished, i.e. this is a genuine premature disconnect.
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    try {
      const host = req.get("host") || "localhost";
      const protocol = req.protocol || "http";
      const requestUrl = `${protocol}://${host}${req.originalUrl}`;

      // Build the worker header set. buildWorkerHeaders strips the transport
      // headers the proxy recomputes (accept-encoding/content-length/
      // transfer-encoding — the body below is rebuilt) AND the injected identity
      // headers (x-user-id/x-user-role), then sets identity ONLY from verified
      // auth context. A client-supplied x-user-id is therefore never forwarded
      // to a worker that trusts it. See worker-headers.ts.
      //
      // Identity source by path: trusted-scope plugins (authContext) carry it in
      // pgSettings["app.user_id"] (= the native token subject); d2e-scope plugins
      // (d2eAuthn) carry the verified IdP subject on the request. Both are
      // trex-verified — a value the client set itself is never used.
      const pgSettings = (req as any).pgSettings;
      const verifiedUserId = pgSettings?.["app.user_id"] ??
        requestActor(req)?.subject;

      // Dev-only per-request code override (x-devx-serve-from; serve-from.ts).
      // Disabled unless DEVX_HOT_RELOAD=true, in which case the header is just
      // dropped (buildWorkerHeaders strips it either way). "Authenticated" means
      // a verified identity from authContext/d2eAuthn, or the service role;
      // anonymous, public-path and auth-exempt requests are refused.
      const overrideActor: string | undefined = verifiedUserId ??
        (pgSettings?.role === "service_role" ? "service_role" : undefined);
      const c0 = cur();
      const override = await resolveServeFrom({
        header: req.headers[SERVE_FROM_HEADER] as string | string[] | undefined,
        enabled: serveFromEnabled(),
        authenticated: !!overrideActor,
        workspaceDir: devxWorkspaceDir(),
        pluginRoot: dir,
        pluginName: name,
        servicePath: c0.servicePath,
        importMapPath: c0.importMapPath,
      });
      if (override.kind === "error") {
        res.status(override.status).json({ error: override.error });
        return;
      }
      const headers = buildWorkerHeaders(
        req.headers as Record<string, unknown>,
        {
          userId: verifiedUserId,
          userRole: pgSettings?.["app.user_role"],
        },
      );

      let body: Blob | string | undefined;
      if (req.method !== "GET" && req.method !== "HEAD") {
        // A Buffer body was drained by an upstream gate (d2eAuthn) and is sent
        // as-is. A body already parsed by middleware (e.g. express.json()) is
        // re-serialized. Otherwise read the raw stream.
        if (Buffer.isBuffer((req as any).body) && (req as any).body.length > 0) {
          body = new Blob([new Uint8Array((req as any).body)]);
        } else if ((req as any).body && typeof (req as any).body === "object" && Object.keys((req as any).body).length > 0) {
          body = JSON.stringify((req as any).body);
        } else {
          const chunks: Uint8Array[] = [];
          try {
            for await (const chunk of req as any) {
              chunks.push(
                typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk
              );
            }
          } catch {
            // Stream may not be async iterable in some environments
          }
          if (chunks.length > 0) body = new Blob(chunks as BlobPart[]);
        }
      }

      const webReq = new globalThis.Request(requestUrl, {
        method: req.method,
        headers,
        body,
        signal: controller.signal,
      });

      const c = cur();
      let workerResponse: globalThis.Response;
      if (override.kind === "override") {
        console.info(
          `[devx] serve-from: ${req.method} ${req.originalUrl} (${name}) user=${overrideActor} ` +
            `from ${override.serveFrom}`,
        );
        workerResponse = await _callWorker(webReq, override.servicePath, override.importMapPath, fncfg, override.serveFrom, c.xenv, name, runtimeRegistered, controller.signal, true);
      } else {
        workerResponse = await _callWorker(webReq, c.servicePath, c.importMapPath, fncfg, dir, c.xenv, name, runtimeRegistered, controller.signal);
      }

      res.status(workerResponse.status);
      workerResponse.headers.forEach((value: string, key: string) => {
        // Skip transfer/encoding headers — .text() decodes the body,
        // so forwarding these would cause ERR_CONTENT_DECODING_FAILED
        const lower = key.toLowerCase();
        if (lower === "content-encoding" || lower === "content-length" || lower === "transfer-encoding") return;
        // Only the gateway may claim which code answered.
        if (lower === SERVED_FROM_HEADER) return;
        res.setHeader(key, value);
      });
      if (override.kind === "override") res.setHeader(SERVED_FROM_HEADER, override.serveFrom);
      const contentType = workerResponse.headers.get("content-type") || "";

      if (isStreamingContentType(contentType) && workerResponse.body) {
        // SSE / NDJSON: pipe the stream directly — don't buffer. Buffering
        // (the arrayBuffer/text branches below) waits for the worker stream
        // to close, which for a live tail (eve's session stream) never
        // happens until the client disconnects — the request would hang
        // forever instead of delivering events as they're produced.
        res.flushHeaders();
        const reader = workerResponse.body.getReader();
        const pump = async () => {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            res.write(value);
          }
          res.end();
        };
        pump().catch(() => res.end());
      } else if (contentType && !contentType.includes("text/") && !contentType.includes("application/json") && !contentType.includes("application/javascript")) {
        // Binary responses (fonts, images, etc.): use arrayBuffer to preserve data
        const responseBody = await workerResponse.arrayBuffer();
        res.end(Buffer.from(responseBody));
      } else {
        // Text responses: buffer as before
        const responseBody = await workerResponse.text();
        res.send(responseBody);
      }
    } catch (err) {
      console.error("Plugin route error:", err);
      res.status(500).json({ msg: String(err) });
    }
  });
}

export async function addPlugin(
  app: Express,
  value: any,
  dir: string,
  name: string,
  runtimeRegistered: boolean
) {
  const env = pluginEnv(runtimeRegistered);
  const xenv = substituteEnvVarsInObject(value.env || {}, env);

  // The gates check every registered pattern, so one that does
  // not compile would fail all plugin routes. Skip the plugin that declares it.
  for (const { path } of value.scopes ?? []) {
    try {
      new RegExp(path);
    } catch (e) {
      console.error(`plugins: functions of ${name} skipped, invalid scope path: ${(e as Error).message}`);
      return;
    }
  }

  if (value.init) {
    for (const r of value.init) {
      if (r.function) {
        const runInit = async () => {
          console.log(`add init fn @ ${dir}${r.function}`);
          const waitforUrl = r.waitfor ??
            (r.waitforEnvVar ? env(r.waitforEnvVar) ?? "" : "");
          if (waitforUrl) await waitfor(waitforUrl);

          await _callInit(
            `${dir}${r.function}`,
            r.imports
              ? r.imports.indexOf(":") < 0
                ? `${dir}${r.imports}`
                : r.imports
              : null,
            r.env,
            xenv,
            r.eszip || null,
            dir,
            r,
            name,
            runtimeRegistered
          );

          if (r.delay) {
            await new Promise((resolve) => setTimeout(resolve, r.delay));
          }
          console.log(`add init fn done @ ${dir}${r.function}`);
        };
        if (r.afterListen === true) {
          console.log(`deferred init fn until listening @ ${dir}${r.function}`);
          deferInit(`${dir}${r.function}`, runInit);
        } else {
          await runInit();
        }
      }
    }
  }

  if (value.roles) {
    registerPluginRoles(value.roles as Record<string, string[]>, env);
  }

  if (value.scopes) {
    REQUIRED_URL_SCOPES.push(...value.scopes);
  }

  if (value.api) {
    for (const r of value.api) {
      // The core route owns this exchange during cutover. Do not start the
      // old worker or inject its signing material.
      if (r.source === "/trex-token" && Deno.env.get("D2E_COMPAT") === "true" &&
          Deno.env.get("D2E_NATIVE_EXCHANGE") === "true") continue;
      if (r.function) {
        console.log(`add fn ${r.source} @ ${dir}${r.function}`);
        _addFunction(
          app,
          r.source,
          `${dir}${r.function}`,
          r.imports
            ? r.imports.indexOf(":") < 0
              ? `${dir}${r.imports}`
              : r.imports
            : null,
          r,
          dir,
          name,
          xenv,
          runtimeRegistered
        );
      }
    }
  }
}

export async function ensureRolesExist() {
  const roleNames = Object.keys(ROLE_SCOPES);
  if (roleNames.length === 0) return;

  try {
    const pg = (await import("pg")).default;
    const pool = new pg.Pool({ connectionString: Deno.env.get("DATABASE_URL") });
    try {
      const existing = await pool.query("SELECT name FROM trexdb.role");
      const existingNames = new Set(existing.rows.map((r: any) => r.name));
      for (const name of roleNames) {
        if (existingNames.has(name)) continue;
        const id = crypto.randomUUID();
        await pool.query(
          'INSERT INTO trexdb.role (id, name, description) VALUES ($1, $2, $3) ON CONFLICT (name) DO NOTHING',
          [id, name, "Auto-created from plugin registration"]
        );
        console.log(`Auto-created role: ${name}`);
      }
      for (const { userId, role } of SERVICE_USER_ROLES) {
        const user = await pool.query('SELECT 1 FROM trexdb."user" WHERE id = $1', [userId]);
        if (!user.rows.length) {
          console.warn(`Service user ${userId} does not exist; role ${role} not granted`);
          continue;
        }
        await pool.query(
          `INSERT INTO trexdb.user_role ("userId", "roleId")
           SELECT $1, id FROM trexdb.role WHERE name = $2
           ON CONFLICT ("userId", "roleId") DO NOTHING`,
          [userId, role],
        );
      }
    } finally {
      await pool.end();
    }
  } catch (err) {
    console.error("ensureRolesExist error:", err);
  }
}
