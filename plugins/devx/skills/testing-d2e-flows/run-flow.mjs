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
//   --allow-overlay    run even though /usr/src/flows-dev is not empty
//
// <params.json> is the run's `parameters` object, e.g. {"options": {...}}. Build it
// from the deployment's parameter_openapi_schema; see SKILL.md for cribbing one.
// Exit code: 0 COMPLETED with no error logs, 3 COMPLETED with error logs,
// 2 usage error or refused to start, 1 otherwise. Nothing secret is printed:
// tokens are redacted from log lines and the parameters are never echoed.

import fs from "node:fs";

// The local devx stack's Prefect API; D2E_PREFECT_API overrides it for another stack.
const API = process.env.D2E_PREFECT_API || "https://d2e-dataflow-gen-1.d2e.local:41120/d2e/api";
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
const timeoutS = Number(flag("--timeout", "420"));
if (!Number.isFinite(timeoutS) || timeoutS <= 0) {
  console.error("--timeout takes a positive number of seconds");
  process.exit(2);
}
const [deploymentName, paramsFile] = argv;
if (!deploymentName || !paramsFile || !["portal", "throwaway"].includes(tokenMode)) {
  console.error("usage: node --use-openssl-ca run-flow.mjs <deployment> <params.json> [--token portal|throwaway] [--timeout s] [--keep-run]");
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

// Preflight: overlay empty, deployment on a queue a worker is polling.
const overlay = "/usr/src/flows-dev";
const overlayFiles = fs.existsSync(overlay)
  ? fs.readdirSync(overlay, { recursive: true }).filter((f) => fs.statSync(`${overlay}/${f}`).isFile())
  : [];
if (overlayFiles.length && !allowOverlay) {
  console.error(`refusing: the flows-dev overlay is not empty (${overlayFiles.length} file(s)) and would be applied to this run. If you placed them, pass --allow-overlay; otherwise stop and report them.`);
  process.exit(2);
}
if (overlayFiles.length) console.log(`overlay applied to this run: ${overlayFiles.join(", ")}`);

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
  run = await must("POST", `/deployments/${dep.id}/create_flow_run`, { parameters: params, name: `devx-${deploymentName}-${Date.now()}` });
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
