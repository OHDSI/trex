// Run one d2e flow deployment to a terminal state over the Prefect REST API, from
// inside trex, and clean up after it whatever happens.
//
//   node --use-openssl-ca run-flow.mjs <deployment-name> <params.json> [options]
//
//   --token portal     send the signed-in portal's token (signs in via testing-d2e-ui)
//   --token throwaway  send a dummy token: a deliberate failure probe (default)
//   --timeout <s>      give up polling after this many seconds (default 420)
//   --keep-run         keep the flow run in Prefect (default: delete it at the end)
//   --logs             also print a redacted tail of the run's log messages
//                      (default: states, HTTP statuses and error counts only)
//   --allow-overlay    run even though the global flows-dev overlay is not empty
//   --serve-from <dir> run THIS run from your git worktree's changed flow source:
//                      the plugin's changed files (vs the merge base with origin's
//                      default branch, plus untracked) are staged as a per-run
//                      overlay under /usr/src/flows-dev/runs/<id>/ and the worker
//                      runs a private copy with them applied. Shared code is never
//                      touched; the staged files are removed at the end. Source
//                      only (no dependency/manifest changes); dev stacks only.
//
// <params.json> is the run's `parameters` object, e.g. {"options": {...}}. Build it
// from the deployment's parameter_openapi_schema; see SKILL.md for cribbing one.
// Exit code: 0 COMPLETED with no error logs, 3 COMPLETED with error logs,
// 2 usage error or refused to start, 1 otherwise. Nothing secret is printed:
// tokens are redacted from log lines and the parameters are never echoed.

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";

// The local devx stack's Prefect API; D2E_PREFECT_API overrides it for another stack.
const API = process.env.D2E_PREFECT_API || "https://d2e-dataflow-gen-1.d2e.local:41120/d2e/api";
// The flows-dev volume as trex sees it (the workers see it at D2E_FLOWS_DEV_DIR).
const FLOWS_DEV = process.env.D2E_FLOWS_DEV || "/usr/src/flows-dev";
const TERMINAL = ["COMPLETED", "FAILED", "CRASHED", "CANCELLED"];
const redact = (s) =>
  String(s).replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[token]").replace(/(bearer\s+)\S+/gi, "$1[token]");

const argv = process.argv.slice(2);
const flag = (name, dflt) => {
  const i = argv.indexOf(name);
  return i < 0 ? dflt : argv.splice(i, 2)[1];
};
const bool = (name) => argv.includes(name) && Boolean(argv.splice(argv.indexOf(name), 1));
const keepRun = bool("--keep-run");
const showLogs = bool("--logs");
const allowOverlay = bool("--allow-overlay");
const tokenMode = flag("--token", "throwaway");
const serveFrom = flag("--serve-from", null);
const timeoutS = Number(flag("--timeout", "420"));
if (!Number.isFinite(timeoutS) || timeoutS <= 0) {
  console.error("--timeout takes a positive number of seconds");
  process.exit(2);
}
const [deploymentName, paramsFile] = argv;
if (!deploymentName || !paramsFile || !["portal", "throwaway"].includes(tokenMode)) {
  console.error("usage: node --use-openssl-ca run-flow.mjs <deployment> <params.json> [--token portal|throwaway] [--timeout s] [--keep-run] [--logs] [--serve-from <worktree>] [--allow-overlay]");
  process.exit(2);
}

async function api(method, path, body) {
  const r = await fetch(API + path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error", // never forward a token-bearing body to another origin
    signal: AbortSignal.timeout(20000), // one stalled request must not outlast the deadline
  });
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : null };
}
async function must(method, path, body) {
  const r = await api(method, path, body);
  if (r.status >= 300) throw new Error(`${method} ${path} -> HTTP ${r.status}`);
  return r.json;
}

function sensitiveParams(obj, at = "parameters") {
  const hits = [];
  if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      const p = `${at}.${k}`;
      if (/^(token|password|secret|apikey|api_key|authorization)$/i.test(k) && typeof v === "string" && v) hits.push(p);
      hits.push(...sensitiveParams(v, p));
    }
  }
  return hits;
}

const params = JSON.parse(fs.readFileSync(paramsFile, "utf8"));
const risky = sensitiveParams(params);
if (risky.length) {
  console.error(`refusing: non-empty credential-like parameters would be stored on the run: ${risky.join(", ")} — blank them`);
  process.exit(2);
}

// Preflight: global overlay empty, deployment on a queue a worker is polling.
// runs/ holds per-run overlays (--serve-from): each applies only to the run that
// names it, so it is not part of the global overlay.
const RUNS = "runs";
const overlayFiles = fs.existsSync(FLOWS_DEV)
  ? fs.readdirSync(FLOWS_DEV, { recursive: true }).filter((f) =>
    f !== RUNS && !f.startsWith(`${RUNS}/`) && fs.statSync(`${FLOWS_DEV}/${f}`).isFile()
  )
  : [];
if (overlayFiles.length && !allowOverlay) {
  console.error(`refusing: the global flows-dev overlay is not empty (${overlayFiles.length} file(s)) and would be applied to this run. If you placed them, pass --allow-overlay; otherwise stop and report them.`);
  process.exit(2);
}
if (overlayFiles.length) console.log(`global overlay applied to this run: ${overlayFiles.join(", ")}`);

const [dep] = await must("POST", "/deployments/filter", { deployments: { name: { any_: [deploymentName] } } });
if (!dep) throw new Error(`no deployment named ${deploymentName}`);
const pool = dep.work_pool_name, queue = dep.work_queue_name;
const [q] = await must("POST", `/work_pools/${pool}/queues/filter`, { work_queues: { name: { any_: [queue] } } });
const workers = await must("POST", `/work_pools/${pool}/workers/filter`, {});
const online = workers.filter((w) => w.status === "ONLINE");
console.log(`deployment ${dep.name}: pool ${pool}, queue ${queue} (${q?.status ?? "missing"}${q?.is_paused ? ", PAUSED" : ""}), online workers in pool: ${online.length}`);
if (!q || q.is_paused || q.status !== "READY" || online.length === 0) {
  throw new Error("nothing will pick this run up (queue not READY/paused or no online worker) — report it, don't wait");
}

// --serve-from: work out what to serve BEFORE anything is created; refuse early.
let serve = null;
if (serveFrom) {
  try {
    serve = await planServeFrom(serveFrom, dep, pool);
  } catch (e) {
    console.error(`refusing --serve-from: ${e.message}`);
    process.exit(2);
  }
  console.log(`serving ${serve.files.length} changed file(s) of plugin ${serve.plugin} from ${serve.root} (vs ${serve.baseLabel}):`);
  for (const f of serve.files) console.log(`  ${f.repoPath} -> ${f.staged}`);
  for (const f of serve.skipped) console.log(`  NOT served: ${f.repoPath} (${f.reason})`);
}

// Take the token BEFORE creating the run so the input can follow immediately.
let token = "devx-throwaway";
if (tokenMode === "portal") {
  const { openSignedIn, portalAuthorization } = await import(new URL("../testing-d2e-ui/signed-in.mjs", import.meta.url).href);
  const { browser, page } = await openSignedIn("https://localhost:41100/d2e/portal/");
  try {
    token = await portalAuthorization(page);
  } finally {
    await browser.close();
  }
}

let run, exitCode = 1, keepRunAfterTimeout = false;
try {
  const runBody = { parameters: params, name: `devx-${deploymentName}-${Date.now()}` };
  if (serve) {
    stageRunOverlay(serve);
    runBody.job_variables = { env: { ...serve.env, D2E_FLOWS_RUN_OVERLAY: `${RUNS}/${serve.id}` } };
  }
  run = await must("POST", `/deployments/${dep.id}/create_flow_run`, runBody);
  await must("POST", `/flow_runs/${run.id}/input`, {
    key: "authtoken",
    value: JSON.stringify({ token, thirdpartytoken: "", thirdpartyrefreshtoken: "" }),
  });
  token = null;
  console.log(`run ${run.name} (${run.id}) created; authtoken (${tokenMode}) sent`);

  const deadline = Date.now() + timeoutS * 1000;
  let state;
  for (;;) {
    state = (await must("GET", `/flow_runs/${run.id}`)).state;
    if (TERMINAL.includes(state?.type) || Date.now() > deadline) break;
    await new Promise((r) => setTimeout(r, 5000));
  }
  const done = TERMINAL.includes(state?.type);
  console.log(done ? `terminal state: ${state.type}` : `TIMED OUT after ${timeoutS}s, last state: ${state?.type} / ${state?.name}`);
  if (!done) {
    // CANCELLING (not CANCELLED) is what makes the worker stop the process; wait for it.
    const c = await api("POST", `/flow_runs/${run.id}/set_state`, { state: { type: "CANCELLING" }, force: true }).catch((e) => ({ status: e.name }));
    let after = state;
    const stopBy = Date.now() + 90000;
    while (Date.now() < stopBy) {
      after = (await api("GET", `/flow_runs/${run.id}`).catch(() => ({ json: {} }))).json?.state ?? after;
      if (TERMINAL.includes(after?.type)) break;
      await new Promise((r) => setTimeout(r, 3000));
    }
    if (TERMINAL.includes(after?.type)) {
      console.log(`cancel requested (HTTP ${c.status}); run is now ${after.type}`);
    } else {
      console.log(`cancel requested (HTTP ${c.status}) but the run is still ${after?.type} — it may still be executing on the worker; keeping it so it can be checked, report this`);
      keepRunAfterTimeout = true;
    }
  }

  // Many flows log a failed portal call and carry on, so COMPLETED alone is not proof.
  const errors = await must("POST", "/logs/filter", {
    logs: { flow_run_id: { any_: [run.id] }, level: { ge_: 40 } },
    limit: 200,
  });
  console.log(`error-level log lines: ${errors.length}${showLogs ? "" : " (rerun with --logs to see a redacted tail)"}`);
  if (state?.type === "COMPLETED" && errors.length) {
    console.log("COMPLETED BUT with error logs — treat as a failure unless they are expected");
  }
  if (showLogs) {
    const tail = await must("POST", "/logs/filter", {
      logs: { flow_run_id: { any_: [run.id] } },
      sort: "TIMESTAMP_DESC",
      limit: 25,
    });
    console.log("--- last log lines (redacted, oldest first; may still contain data values) ---");
    for (const l of tail.reverse()) {
      const lines = redact(l.message).split("\n");
      console.log(`[${l.level}] ${lines[0].slice(0, 200)}${lines.length > 1 ? `\n        … ${lines.at(-1).slice(0, 200)}` : ""}`);
    }
  }
  exitCode = state?.type !== "COMPLETED" ? 1 : errors.length ? 3 : 0;
} finally {
  if (serve && !removeRunOverlay(serve)) exitCode = exitCode || 1;
  if (run) {
    // Each cleanup step runs and is checked on its own; a failure is reported, not skipped.
    try {
      const d = await api("DELETE", `/flow_runs/${run.id}/input/authtoken`);
      const gone = d.status === 204 || d.status === 404;
      console.log(`authtoken input removed -> HTTP ${d.status}${gone ? "" : " — NOT REMOVED, report this"}`);
      if (!gone) exitCode = exitCode || 1;
    } catch (e) {
      console.log(`authtoken input removal FAILED (${e.name}) — report this`);
      exitCode = exitCode || 1;
    }
    if (!keepRun && !keepRunAfterTimeout) {
      try {
        const d = await api("DELETE", `/flow_runs/${run.id}`);
        const gone = d.status === 204 || d.status === 404;
        console.log(`flow run deleted -> HTTP ${d.status}${gone ? "" : " — NOT DELETED, report this"}`);
        if (!gone) exitCode = exitCode || 1;
      } catch (e) {
        console.log(`flow run deletion FAILED (${e.name}) — report this`);
        exitCode = exitCode || 1;
      }
    }
  }
}
process.exit(exitCode);

// ---------------------------------------------------------------------------
// --serve-from helpers

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`));
}

// The deployment's plugin: `/app/run-flow.sh <plugin> [env]` in its command, or
// in the work pool's default command when the deployment sets none.
async function deploymentPlugin(dep, poolInfo) {
  const cmd = dep.job_variables?.command ??
    poolInfo?.base_job_template?.variables?.properties?.command?.default ?? "";
  const m = /(?:^|\s)\S*run-flow\.sh\s+([A-Za-z0-9._-]+)/.exec(String(cmd));
  if (!m) throw new Error(`deployment ${dep.name} has no "/app/run-flow.sh <plugin>" command (got ${JSON.stringify(cmd)})`);
  return m[1];
}

// Map a d2e repo path to its path in the plugin's staged (npm/baked) layout, the
// layout run-flow.sh runs from (plugins/flows/build/stage_package.sh):
//   plugins/flows/<group>/<p>/…           -> flows/<p>/…  (p named in an entrypoint)
//   plugins/flows/_shared_flow_utils/…    -> _shared_flow_utils/…
//   plugins/flows/__init__.py             -> __init__.py
function stagedPath(repoPath, group, pluginDirs) {
  const parts = repoPath.split("/");
  if (parts[0] !== "plugins" || parts[1] !== "flows") return null;
  if (parts[2] === "_shared_flow_utils" && parts.length > 3) return parts.slice(2).join("/");
  if (parts[2] === "__init__.py" && parts.length === 3) return "__init__.py";
  if (parts[2] === group && parts.length > 4 && pluginDirs.has(parts[3])) return ["flows", ...parts.slice(3)].join("/");
  return undefined; // in plugins/flows but not served
}

async function planServeFrom(dir, dep, pool) {
  const workspace = fs.realpathSync(process.env.DEVX_WORKSPACE_DIR || "/tmp/devx-workspaces");
  let given;
  try {
    given = fs.realpathSync(path.resolve(dir));
  } catch {
    throw new Error(`${dir} does not exist`);
  }
  if (!isInside(workspace, given)) throw new Error(`${given} is outside the devx workspace ${workspace}`);
  let root;
  try {
    root = fs.realpathSync(git(given, "rev-parse", "--show-toplevel").trim());
  } catch {
    throw new Error(`${given} is not inside a git worktree`);
  }
  if (!isInside(workspace, root)) throw new Error(`git worktree ${root} is outside the devx workspace ${workspace}`);
  const flowsDir = path.join(root, "plugins", "flows");
  if (!fs.existsSync(flowsDir)) throw new Error(`${root} has no plugins/flows (is it a d2e checkout?)`);

  const poolInfo = await must("GET", `/work_pools/${encodeURIComponent(pool)}`);
  const plugin = await deploymentPlugin(dep, poolInfo);

  // The plugin's group dir: the plugins/flows/<group>/package.json whose npm name
  // ends in /<plugin> (e.g. @data2evidence/d2e-flows -> plugins/flows/base).
  let group = null, pluginDirs = null;
  for (const g of fs.readdirSync(flowsDir)) {
    const pj = path.join(flowsDir, g, "package.json");
    if (!fs.existsSync(pj)) continue;
    const pkg = JSON.parse(fs.readFileSync(pj, "utf8"));
    if (String(pkg.name).split("/").pop() !== plugin) continue;
    group = g;
    pluginDirs = new Set(
      (pkg.trex?.flow?.flows ?? []).map((f) => String(f.entrypoint).split(".")).filter((p) => p[0] === "flows" && p.length > 2).map((p) => p[1]),
    );
  }
  if (!group) throw new Error(`no plugins/flows/*/package.json named */${plugin} in ${root}`);

  // Compare with the merge base on origin's default branch (committed, staged,
  // unstaged and untracked changes all count).
  let baseRef = null;
  try {
    baseRef = git(root, "rev-parse", "--abbrev-ref", "origin/HEAD").trim();
  } catch { /* no origin/HEAD */ }
  for (const r of [baseRef, "origin/develop", "origin/main", "origin/master"]) {
    if (!r || r === "origin/HEAD") continue;
    try {
      git(root, "rev-parse", "--verify", "--quiet", `${r}^{commit}`);
      baseRef = r;
      break;
    } catch {
      baseRef = null;
    }
  }
  if (!baseRef) throw new Error(`${root} has no origin/<default branch> to compare with (fetch it first)`);
  const base = git(root, "merge-base", "HEAD", baseRef).trim();
  const split = (out) => out.split("\0").filter(Boolean);
  const changed = new Set([
    ...split(git(root, "diff", "--name-only", "--no-renames", "-z", base, "--", "plugins/flows")),
    ...split(git(root, "ls-files", "--others", "--exclude-standard", "-z", "--", "plugins/flows")),
  ]);

  const files = [], skipped = [];
  for (const repoPath of [...changed].sort()) {
    const staged = stagedPath(repoPath, group, pluginDirs);
    if (staged === null) continue;
    const inGroup = repoPath.startsWith(`plugins/flows/${group}/`);
    if (staged === undefined) {
      // Other plugin groups' changes are not this run's business.
      if (inGroup) skipped.push({ repoPath, reason: "not deployed plugin source (manifest, lockfile, packaging or docs) — dependency/manifest changes need a re-provision or redeploy" });
      continue;
    }
    if (/(^|\/)__pycache__\/|\.pyc$/.test(staged)) continue;
    const abs = path.join(root, repoPath);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      skipped.push({ repoPath, reason: "deleted — an overlay cannot delete a deployed file" });
      continue;
    }
    if (!st.isFile()) {
      skipped.push({ repoPath, reason: st.isSymbolicLink() ? "symlink — not served" : "not a regular file" });
      continue;
    }
    files.push({ repoPath, abs, staged });
  }
  if (!files.length) {
    const why = skipped.length ? ` (${skipped.length} changed file(s) cannot be served: ${skipped.map((f) => f.repoPath).join(", ")})` : "";
    throw new Error(`no changed source files of plugin ${plugin} (plugins/flows/${group}, _shared_flow_utils) in ${root} vs ${baseRef}${why} — nothing to serve; the run would only exercise the deployed code`);
  }

  // A run's job_variables.env replaces the env variable as a whole unless the
  // deployment has its own env (then Prefect merges them), so carry the pool's
  // default and the deployment's env along.
  const env = {
    ...(poolInfo?.base_job_template?.variables?.properties?.env?.default ?? {}),
    ...(dep.job_variables?.env ?? {}),
  };
  const id = `devx-${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
  return { root, plugin, group, files, skipped, env, id, baseLabel: `merge base with ${baseRef}`, dir: path.join(FLOWS_DEV, RUNS, id) };
}

function stageRunOverlay(serve) {
  // Drop per-run overlays left by a killed run-flow.mjs: a worker reads one only
  // when its run starts, so anything hours old is dead.
  const runsDir = path.join(FLOWS_DEV, RUNS);
  for (const d of fs.existsSync(runsDir) ? fs.readdirSync(runsDir) : []) {
    const p = path.join(runsDir, d);
    try {
      if (Date.now() - fs.statSync(p).mtimeMs > 6 * 3600 * 1000) fs.rmSync(p, { recursive: true, force: true });
    } catch { /* another run's cleanup won */ }
  }
  // Also clean up when interrupted (finally blocks do not run on a signal).
  process.on("exit", () => removeRunOverlay(serve, true));
  for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, () => process.exit(sig === "SIGINT" ? 130 : 143));
  const into = path.join(serve.dir, serve.plugin);
  for (const f of serve.files) {
    const dest = path.join(into, f.staged);
    if (!isInside(into, dest)) throw new Error(`refusing to stage ${f.repoPath} outside ${into}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(f.abs, dest);
  }
  console.log(`run overlay staged at ${serve.dir} (D2E_FLOWS_RUN_OVERLAY=${RUNS}/${serve.id})`);
}

function removeRunOverlay(serve, quiet = false) {
  if (serve.removed) return true;
  try {
    fs.rmSync(serve.dir, { recursive: true, force: true });
    serve.removed = true;
    if (!quiet) console.log(`run overlay ${RUNS}/${serve.id} removed`);
    return true;
  } catch (e) {
    if (!quiet) console.log(`run overlay ${serve.dir} removal FAILED (${e.code ?? e.name}) — report this`);
    return false;
  }
}
