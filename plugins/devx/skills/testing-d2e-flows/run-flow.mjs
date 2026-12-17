// Run one d2e flow deployment to a terminal state over the Prefect REST API, from
// inside trex, and clean up after it whatever happens.
//
//   node --use-openssl-ca run-flow.mjs <deployment-name> <params.json> [options]
//
//   --token portal     send the signed-in portal's token (signs in via testing-d2e-ui)
//   --token throwaway  send a dummy token: a deliberate failure probe (default)
//   --timeout <s>      give up polling after this many seconds (default 420)
//   --keep-run         keep the flow run in Prefect (default: delete it at the end)
//
// <params.json> is the run's `parameters` object, e.g. {"options": {...}}. Build it
// from the deployment's parameter_openapi_schema; see SKILL.md for cribbing one.
// Exit code: 0 COMPLETED with no error logs, 3 COMPLETED with error logs, 1 otherwise. Nothing secret is printed:
// tokens are redacted from log lines and the parameters are never echoed.

import fs from "node:fs";

const API = "https://d2e-dataflow-gen-1.d2e.local:41120/d2e/api";
const TERMINAL = ["COMPLETED", "FAILED", "CRASHED", "CANCELLED"];
const redact = (s) =>
  String(s).replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[token]").replace(/(bearer\s+)\S+/gi, "$1[token]");

const argv = process.argv.slice(2);
const flag = (name, dflt) => {
  const i = argv.indexOf(name);
  return i < 0 ? dflt : argv.splice(i, 2)[1];
};
const keepRun = argv.includes("--keep-run") && argv.splice(argv.indexOf("--keep-run"), 1);
const tokenMode = flag("--token", "throwaway");
const timeoutS = Number(flag("--timeout", "420"));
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
if (overlayFiles.length) console.log(`NOTE: flows-dev overlay holds ${overlayFiles.length} file(s); they will be applied to this run: ${overlayFiles.join(", ")}`);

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
  const { openSignedIn, portalAuthorization } = await import("/usr/src/plugins-dx/devx/skills/testing-d2e-ui/signed-in.mjs");
  const { browser, page } = await openSignedIn("https://localhost:41100/d2e/portal/");
  try {
    token = await portalAuthorization(page);
  } finally {
    await browser.close();
  }
}

let run, exitCode = 1;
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

  const tail = await must("POST", "/logs/filter", {
    logs: { flow_run_id: { any_: [run.id] } },
    sort: "TIMESTAMP_DESC",
    limit: 25,
  });
  console.log("--- last log lines (redacted, oldest first) ---");
  for (const l of tail.reverse()) {
    const lines = redact(l.message).split("\n");
    console.log(`[${l.level}] ${lines[0].slice(0, 200)}${lines.length > 1 ? `\n        … ${lines.at(-1).slice(0, 200)}` : ""}`);
  }
  if (!done) {
    const c = await api("POST", `/flow_runs/${run.id}/set_state`, { state: { type: "CANCELLED" }, force: true });
    console.log(`cancelled the timed-out run -> HTTP ${c.status}`);
  }
  // Many flows log a failed portal call and carry on, so COMPLETED alone is not proof.
  const errors = await must("POST", "/logs/filter", {
    logs: { flow_run_id: { any_: [run.id] }, level: { ge_: 40 } },
    limit: 200,
  });
  if (state?.type === "COMPLETED" && errors.length) {
    console.log(`COMPLETED BUT ${errors.length} error-level log line(s) — treat as a failure unless they are expected`);
  }
  exitCode = state?.type !== "COMPLETED" ? 1 : errors.length ? 3 : 0;
} finally {
  if (run) {
    const d = await api("DELETE", `/flow_runs/${run.id}/input/authtoken`);
    console.log(`authtoken input removed -> HTTP ${d.status}${d.status === 404 ? " (already gone)" : ""}`);
    if (!keepRun) console.log(`flow run deleted -> HTTP ${(await api("DELETE", `/flow_runs/${run.id}`)).status}`);
  }
}
process.exit(exitCode);
