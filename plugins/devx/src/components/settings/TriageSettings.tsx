import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getAuthToken } from "@/lib/api";
import { BASE_PATH } from "@/lib/config";

const api = BASE_PATH + "/triage";
const defaults = {
  repo: "",
  app: "",
  installation: "",
  base: "main",
  mode: "disabled",
  channel: "",
  components: [] as string[],
  operators: [] as string[],
  image: "",
  test: [] as string[],
  suite: [] as string[],
  daily: 2,
  minutes: 30,
  parallel: 1,
  calls: 100,
  repair: false,
  ciReviewed: false,
  labels: { bug: "bug", feature: "enhancement", documentation: "documentation", question: "question" } as Record<
    string,
    string
  >,
};
type Config = typeof defaults;
type Repository = {
  id: string;
  config: Config;
  version: number;
  owner_id: string;
  online: boolean;
  paused: boolean;
};
type Job = {
  id: string;
  repo_id: string;
  number: number;
  revision: number;
  state: string;
  reason: string;
  assessment?: { kind: string };
  human_kind?: string;
  pr?: number;
  replay: boolean;
};
type Overview = {
  members: { id: string; email: string }[];
  scores: { repo_id: string; predicted: string; actual: string; total: string }[];
  usage: { repo_id: string; calls: string; attempts: string; classified: string }[];
  admin: boolean;
  user: string;
  repos: Repository[];
  jobs: Job[];
  history: { job_id: string; event: string; created: string }[];
  paused: boolean;
};
async function request(path: string, body?: unknown) {
  const response = await fetch(api + path, {
    method: body ? "POST" : "GET",
    headers: { Authorization: "Bearer " + getAuthToken(), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error || "Unable to access issue automation");
  return result;
}
const input = "rounded-md border bg-background p-2 text-sm w-full";
export function TriageSettings() {
  const [data, setData] = useState<Overview>(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [config, setConfig] = useState(defaults), [selected, setSelected] = useState<Repository>();
  const [key, setKey] = useState(""), [secret, setSecret] = useState(""), [token, setToken] = useState("");
  const [numbers, setNumbers] = useState(""),
    [filter, setFilter] = useState(""),
    [offset, setOffset] = useState(0);
  const [labels, setLabels] = useState(JSON.stringify(defaults.labels, null, 2));
  function select(r?: Repository) {
    setSelected(r);
    setConfig(r?.config || defaults);
    setLabels(JSON.stringify(r?.config.labels || defaults.labels, null, 2));
    setKey("");
    setSecret("");
    setToken("");
    setNumbers("");
  }
  async function load(skip = 0) {
    const result: Overview = await request("?offset=" + skip);
    setData(result);
    setOffset(skip);
    setError("");
    return result;
  }
  useEffect(() => {
    load().then((d) => select(d.repos[0])).catch((e) => setError(e.message));
  }, []);
  async function act(command: string, params: object = {}) {
    setBusy(true);
    try {
      const settings = command === "check" || command === "save"
        ? { config: { ...config, labels: JSON.parse(labels) }, key, secret }
        : {};
      const result = await request("/" + command, {
        id: selected?.id,
        version: selected?.version,
        ...settings,
        ...params,
      });
      const d = await load(offset);
      if (command === "save" || command === "disable") {
        select(d.repos.find((r) => r.id === (result.id || selected?.id)));
      }
      if (result.token) setToken(result.token);
      toast.success(result.sha ? "Connected at " + result.sha.slice(0, 10) : "Updated issue automation");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }
  if (!data) return <p className="text-sm">{error || "Loading issue automation…"}</p>;
  const update = (patch: Partial<Config>) => setConfig({ ...config, ...patch });
  const url = window.location.origin + api;
  const scores = data.scores.filter((x) => x.repo_id === selected?.id);
  const usage = data.usage.find((x) => x.repo_id === selected?.id);
  const reload = (skip: number) => load(skip).catch((e) => toast.error(e.message));
  const field = (k: keyof Config, label: string, hint = "") => (
    <label className="space-y-1" key={k}>
      {label}
      <Input
        type={typeof config[k] === "number" ? "number" : "text"}
        value={String(config[k])}
        placeholder={hint}
        onChange={(e) => update({ [k]: typeof config[k] === "number" ? Number(e.target.value) : e.target.value })}
      />
    </label>
  );
  return (
    <main className="space-y-6 text-sm">
      <header className="flex justify-between items-center gap-3">
        <div>
          <h2 className="font-semibold text-lg">Issue automation</h2>
          <p>{data.paused ? "All repositories paused" : "GitHub issues and draft fixes"}</p>
        </div>
        {data.admin && (
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => act("pause", { paused: !data.paused })}
          >
            {data.paused ? "Resume all" : "Pause all"}
          </Button>
        )}
      </header>
      <label className="block">
        Repository<select
          className={input}
          value={selected?.id || ""}
          onChange={(e) => select(data.repos.find((r) => r.id === e.target.value))}
        >
          {data.repos.map((r) => (
            <option key={r.id} value={r.id}>{r.config.repo} · {r.paused ? "suspended" : r.config.mode}</option>
          ))}
          {data.admin && <option value="">Connect repository…</option>}
        </select>
      </label>
      {data.admin && (
        <details open={!selected} className="border p-4 rounded-lg">
          <summary className="cursor-pointer font-medium">Repository settings</summary>
          <fieldset className="space-y-4 pt-4" disabled={busy}>
            <p>
              Saving binds automation to your DevX model selections. Assign Triage in AI settings first. Use a
              dedicated GitHub App.
            </p>
            <div className="grid sm:grid-cols-2 gap-3">
              {field("repo", "Owner / repository", "OHDSI/trex")}
              {field("base", "Base branch")}
              {field("app", "GitHub App ID")}
              {field("installation", "Installation ID")}
              <label>
                Private key (PEM)<textarea
                  className={input}
                  value={key}
                  autoComplete="off"
                  placeholder={selected ? "Leave blank to keep" : ""}
                  onChange={(e) => setKey(e.target.value)}
                />
              </label>
              <label>
                Webhook secret<Input
                  type="password"
                  autoComplete="new-password"
                  value={secret}
                  placeholder={selected ? "Leave blank to keep" : "32+ characters"}
                  onChange={(e) => setSecret(e.target.value)}
                />
              </label>
              <label>
                Mode<select
                  className={input}
                  value={config.mode}
                  onChange={(e) => update({ mode: e.target.value })}
                >
                  {Object.entries({
                    disabled: "Disabled",
                    preview: "Preview only",
                    labels: "Add labels only",
                    approval: "Approved drafts",
                    automatic: "Automatic eligible drafts",
                  }).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                </select>
              </label>
              {field("channel", "Claw notification channel ID (optional)")}
              {field("parallel", "Concurrent jobs (1–4)")}
              {field("daily", "Daily fix attempts (1–50)")}
              {field("minutes", "Minutes per job (1–60)")}
              {field("calls", "Daily model calls (1–1000)")}
            </div>
            <p>
              Your Trex ID is <code>{data.user}</code>. Only listed operators can approve or retry fixes.
            </p>
            <label className="block">
              Add an operator<select
                className={input}
                value=""
                onChange={(e) => update({ operators: [...config.operators, e.target.value] })}
              >
                <option value="" disabled>Choose a Trex user…</option>
                {data.members.filter((m) => !config.operators.includes(m.id)).map((m) => (
                  <option value={m.id} key={m.id}>{m.email || m.id}</option>
                ))}
              </select>
            </label>
            {(["operators", "components", "test", "suite"] as const).map((k) => (
              <label className="block" key={k}>
                {{
                  operators: "Operator UUIDs",
                  components: "Allowed component directories",
                  test: "Regression command arguments including {test}",
                  suite: "Full suite command arguments",
                }[k]} · one per line
                <textarea
                  className={input}
                  value={config[k].join("\n")}
                  onChange={(e) => update({ [k]: e.target.value ? e.target.value.split("\n") : [] })}
                />
              </label>
            ))}
            <label className="block">
              GitHub label mapping (JSON)<textarea
                rows={5}
                className={input}
                value={labels}
                onChange={(e) => setLabels(e.target.value)}
              />
            </label>
            {field("image", "Test image pinned by digest", "registry/image@sha256:…")}
            <label className="block">
              <input
                type="checkbox"
                checked={config.ciReviewed}
                onChange={(e) => update({ ciReviewed: e.target.checked })}
              />{" "}
              I reviewed branch protection and CI permissions for bot pushes.
            </label>
            <label className="block">
              <input
                type="checkbox"
                checked={config.repair}
                onChange={(e) => update({ repair: e.target.checked })}
              />{" "}
              Allow one repair of a newly failing check in automatic mode
            </label>
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => act("check")} variant="outline">Test connection</Button>
              <Button onClick={() => act("save")}>Save settings</Button>
              {selected && <Button variant="outline" onClick={() => act("disable")}>Suspend repository</Button>}
            </div>
            {selected && (
              <div className="space-y-2 break-all">
                <p>Webhook · {url}/github/{selected.id}</p>
                <p>Runner · {url}/runner/{selected.id}</p>
                <Button
                  variant="outline"
                  onClick={() => {
                    if (confirm("Replace the current runner token?")) act("runner-token");
                  }}
                >
                  Generate runner token
                </Button>
                {token && (
                  <label className="block">
                    Copy once to your runner token file<Input
                      readOnly
                      value={token}
                      onFocus={(e) => e.target.select()}
                    />
                  </label>
                )}
                <label className="block">
                  Historical preview only · comma-separated issue numbers<Input
                    value={numbers}
                    onChange={(e) => setNumbers(e.target.value)}
                  />
                </label>
                <Button
                  variant="outline"
                  onClick={() => act("replay", { numbers: numbers.split(",").map(Number) })}
                >
                  Preview issues
                </Button>
              </div>
            )}
          </fieldset>
        </details>
      )}
      <div className="flex items-center gap-2">
        <h3 className="font-semibold whitespace-nowrap">Triage inbox</h3>
        <Input
          placeholder="Filter this page by kind, number or state"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <Button variant="outline" onClick={() => reload(offset)}>Refresh</Button>
      </div>
      {scores.length > 0 && (
        <details>
          <summary className="cursor-pointer">
            Classification results · {scores.reduce((s, x) => s + Number(x.total), 0)} reviewed
          </summary>
          <table className="w-full text-left">
            <thead>
              <tr>
                <th>Suggested</th>
                <th>Maintainer decision</th>
                <th>Reports</th>
              </tr>
            </thead>
            <tbody>
              {scores.map((s) => (
                <tr key={s.predicted + "-" + s.actual}>
                  <td>{s.predicted}</td>
                  <td>{s.actual}</td>
                  <td>{s.total}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
      {usage && (
        <p>
          Last 24 hours · {usage.classified} classified · {usage.calls} model calls · {usage.attempts} fix attempts
        </p>
      )}
      {selected && (
        <p>
          Runner {data.repos.find((r) => r.id === selected.id)?.online ? "online" : "offline"}{" "}
          · draft PRs may skip required checks
        </p>
      )}
      {!data.jobs.length && <p>No reports on this page.</p>}
      {data.jobs.map((j) => {
        const r = data.repos.find((x) => x.id === j.repo_id);
        if (
          !r || selected && r.id !== selected.id ||
          !JSON.stringify([j.number, j.state, j.assessment?.kind]).toLowerCase().includes(filter.toLowerCase())
        ) return null;
        const link = "https://github.com/" + r.config.repo;
        return (
          <section key={j.id} className="border rounded-lg p-4 space-y-2">
            <p>
              <a className="underline" href={link + "/issues/" + j.number}>{r.config.repo} #{j.number}</a> ·{" "}
              {j.human_kind || j.assessment?.kind} · {j.state} {j.replay && "· historical preview"}
            </p>
            <p>{j.reason} {j.pr && <a className="underline" href={link + "/pull/" + j.pr}>PR #{j.pr}</a>}</p>
            <details>
              <summary className="cursor-pointer">Evidence, checks and history</summary>
              <pre className="text-xs whitespace-pre-wrap break-all">{JSON.stringify({...j,history:data.history.filter(h=>h.job_id===j.id)},null,2)}</pre>
            </details>
            {r.config.operators.includes(data.user) && j.state !== "restricted" && (
              <div className="flex flex-wrap gap-2">
                {j.assessment && !j.pr && (
                  <select
                    aria-label="Correct classification"
                    className="border rounded bg-background"
                    value=""
                    disabled={busy || r.paused || data.paused}
                    onChange={(e) =>
                      act("action", {
                        id: r.id,
                        job: j.id,
                        revision: j.revision,
                        action: "classify:" + e.target.value,
                      })}
                  >
                    <option value="" disabled>Confirm or correct and hold…</option>
                    {["bug", "feature", "question", "documentation", "data_issue", "maintenance", "unknown"].map(
                      (k) => <option key={k}>{k}</option>,
                    )}
                  </select>
                )}
                {(j.state === "awaiting_approval"
                  ? ["approve", "reject"]
                  : j.pr
                  ? ["cancel"]
                  : ["reclassify", "retry", "cancel"]).map((action) => (
                    <Button
                      key={action}
                      size="sm"
                      disabled={busy || data.paused || r.paused}
                      variant="outline"
                      onClick={() => act("action", { id: r.id, job: j.id, revision: j.revision, action })}
                    >
                      {action}
                    </Button>
                  ))}
              </div>
            )}
          </section>
        );
      })}
      <div className="flex gap-2">
        <Button disabled={!offset} variant="outline" onClick={() => reload(offset - 50)}>Previous</Button>
        <Button disabled={data.jobs.length < 50} variant="outline" onClick={() => reload(offset + 50)}>
          Next
        </Button>
      </div>
    </main>
  );
}
