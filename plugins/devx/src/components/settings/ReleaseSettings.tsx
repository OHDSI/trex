import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { getAuthToken } from "@/lib/api";
import { BASE_PATH } from "@/lib/config";

type Project = "trex" | "sibyl" | "pythia";
type Grant = { project: Project; discord_user_id: string; prerelease: boolean; stable: boolean };
type Settings = {
  enabled: boolean;
  revision: number;
  discord: boolean;
  restricted: boolean;
  projects: { project: Project; enabled: boolean; require_green_ci: boolean }[];
  repositories: Record<Project, { repo: string; workflow: string }>;
  app: { app_id: string | null; installation_id: string | null; connected: boolean };
  users: { id: string; label: string }[];
  grants: Grant[];
  history: {
    id: string;
    tag: string;
    project: Project;
    sha: string;
    requester: string;
    status: string;
    created_at: string;
    detail: string;
    run_url: string;
    release_url: string;
  }[];
  audit: { id: string; event: string; actor: string; created_at: string; data: unknown }[];
};
const endpoint = BASE_PATH + "/admin/claw/releases";
async function request(method = "GET", body?: unknown, path = ""): Promise<Settings> {
  const token = getAuthToken();
  if (!token) throw Error("Sign in as a Trex administrator.");
  const res = await fetch(endpoint + path, {
    method,
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify(body),
  });
  const result = await res.json();
  if (!res.ok) throw Error(result.error ?? "Unable to read release settings.");
  return result;
}

// Separate rules prevent the creation bypass from permitting updates or deletions.
function TagRules({ appId }: { appId: string }) {
  const rules = (creation: boolean) => ({
    name: creation ? "Claw release tag creation" : "Immutable release tags",
    target: "tag",
    enforcement: "active",
    conditions: { ref_name: { include: ["refs/tags/v*"], exclude: [] } },
    bypass_actors: creation
      ? [{ actor_id: Number(appId), actor_type: "Integration", bypass_mode: "always" }]
      : [],
    rules: creation ? [{ type: "creation" }] : [{ type: "update" }, { type: "deletion" }],
  });
  return (
    <details>
      <summary className="cursor-pointer">GitHub tag protection</summary>
      <p className="my-2">
        Import both rulesets into each repository before enabling releases. Only App {appId}{" "}
        can create v* tags. Both rules apply to existing and future versions.
      </p>
      {[true, false].map((creation) => (
        <a
          key={String(creation)}
          className="underline mr-4"
          download={creation ? "claw-create.json" : "claw-immutable.json"}
          href={"data:application/json;charset=utf-8," +
            encodeURIComponent(JSON.stringify(rules(creation), null, 2))}
        >
          {creation ? "Creation ruleset" : "Update and deletion ruleset"}
        </a>
      ))}
    </details>
  );
}

export function ReleaseSettings() {
  const [data, setData] = useState<Settings>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [id, setId] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [appId, setAppId] = useState("");
  const [installation, setInstallation] = useState("");
  const [key, setKey] = useState("");
  const [disconnect, setDisconnect] = useState(false);

  function reset(value: Settings) {
    setData(value);
    setError("");
    setDirty(false);
    setSelected([...new Set(value.grants.map((g) => g.discord_user_id))]);
    setKey("");
    setAppId("");
    setInstallation("");
    setDisconnect(false);
    setId("");
  }
  useEffect(() => {
    request().then(reset).catch((e) => setError(e.message));
  }, []);
  if (!data) {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {error || "Loading Claw release settings…"}
      </p>
    );
  }
  const state = data;
  const users = new Map(state.users.map((u) => [u.id, u.label]));
  function edit(change: Partial<Settings>) {
    setDirty(true);
    setData({ ...state, ...change });
  }
  function grant(user: string, project: Project, kind: "stable" | "prerelease", checked: boolean) {
    const other = state.grants.filter((g) => g.discord_user_id !== user || g.project !== project);
    const updated = {
      discord_user_id: user,
      project,
      stable: false,
      prerelease: false,
      ...state.grants.find((g) => g.discord_user_id === user && g.project === project),
      [kind]: checked,
    };
    edit({ grants: updated.stable || updated.prerelease ? [...other, updated] : other });
  }
  async function submit(action: "check" | "save" | "reload") {
    setBusy(true);
    try {
      if (action === "check") {
        await request("POST", {}, "/check");
        toast.success("GitHub App can access all three projects.");
        return;
      }
      if (action === "reload") {
        reset(await request());
        return;
      }
      const { enabled, projects, grants, revision } = state;
      const app = disconnect
        ? null
        : (key || appId || installation)
        ? { app_id: appId.trim(), installation_id: installation.trim(), private_key: key }
        : undefined;
      reset(await request("PUT", { enabled, projects, grants, revision, app }));
      toast.success("Claw release settings saved.");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Request failed.");
    } finally {
      setBusy(false);
    }
  }
  const candidate = id.trim();
  const canAdd = /^[1-9]\d{16,19}$/.test(candidate) && !selected.includes(candidate) &&
    (!state.restricted || users.has(candidate));
  return (
    <div className="space-y-6 text-sm">
      <div>
        <h2 className="font-semibold text-lg">Claw releases</h2>
        <p className="text-muted-foreground">
          Only selected Discord users can confirm a release from main. Access to Claw is also required.
        </p>
      </div>
      {!state.discord && (
        <p role="status" className="text-amber-600">
          Claw Discord is not connected. Check the plugin configuration before enabling releases.
        </p>
      )}
      <fieldset disabled={busy} className="space-y-5">
        <section className="rounded-lg border p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="release-enabled" className="font-medium">Allow Discord releases</label>
            <Switch
              id="release-enabled"
              checked={state.enabled}
              onCheckedChange={(enabled) => edit({ enabled })}
            />
          </div>
          <table className="w-full text-left">
            <thead className="text-muted-foreground">
              <tr>
                <th>Repository</th>
                <th>Enabled</th>
                <th>Require passing CI</th>
              </tr>
            </thead>
            <tbody>
              {state.projects.map((p) => (
                <tr key={p.project} className="border-t">
                  <td className="py-3">{state.repositories[p.project].repo}</td>
                  {(["enabled", "require_green_ci"] as const).map((field) => (
                    <td key={field}>
                      <input
                        type="checkbox"
                        aria-label={p.project + " " + field}
                        checked={p[field]}
                        onChange={() =>
                          edit({
                            projects: state.projects.map((x) =>
                              x.project === p.project ? { ...x, [field]: !x[field] } : x
                            ),
                          })}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </section>
        <section className="space-y-3">
          <h3 className="font-medium">Release managers</h3>
          <div className="flex gap-2">
            <Input
              list="release-users"
              placeholder="Search by name or Discord user ID"
              aria-label="Discord user"
              value={id}
              onChange={(e) => setId(e.target.value)}
            />
            <datalist id="release-users">
              {state.users.map((u) => <option key={u.id} value={u.id}>{u.label}</option>)}
            </datalist>
            <Button
              variant="outline"
              disabled={!canAdd}
              onClick={() => {
                setSelected([...selected, candidate]);
                setId("");
              }}
            >
              Add user
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            {state.restricted
              ? "Only users on the Discord allowlist are eligible."
              : "Discord user access is unrestricted. Choose a mapped user or enter their numeric Discord ID."}
            {" "}
            Select at least one permission per user.
          </p>
          {!selected.length && <p>No release managers selected.</p>}
          {selected.map((user) => (
            <div key={user} className="rounded-lg border p-3 space-y-2">
              <div className="flex justify-between items-center gap-2">
                <div>
                  <strong>{users.get(user) || user}</strong>
                  {users.get(user) !== user && users.has(user) && <span className="ml-2 text-xs">{user}
                  </span>}
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setSelected(selected.filter((x) => x !== user));
                    edit({ grants: state.grants.filter((g) => g.discord_user_id !== user) });
                  }}
                >
                  Remove
                </Button>
              </div>
              {state.restricted && !users.has(user)
                ? <p className="text-amber-600">Discord access removed. Remove this grant before saving.</p>
                : state.projects.map(({ project }) => (
                  <div key={project} className="grid grid-cols-3 gap-2">
                    <span className="capitalize">{project}</span>
                    {(["prerelease", "stable"] as const).map((k) => (
                      <label key={k} className="flex items-center gap-2 capitalize">
                        <input
                          type="checkbox"
                          aria-label={user + " " + project + " " + k}
                          checked={!!state.grants.find((g) =>
                            g.discord_user_id === user && g.project === project
                          )?.[k]}
                          onChange={(e) =>
                            grant(user, project, k, e.target.checked)}
                        />
                        {k}
                      </label>
                    ))}
                  </div>
                ))}
            </div>
          ))}
        </section>
        <section className="rounded-lg border p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="font-medium">GitHub App</h3>
            {state.app.connected && (
              <Button size="sm" variant="outline" onClick={() => submit("check")}>Test connection</Button>
            )}
          </div>
          <p>
            {state.app.connected
              ? `App ${state.app.app_id} · Installation ${state.app.installation_id}`
              : "No installation connected."}
          </p>
          <details open={!state.app.connected} className="space-y-2">
            <summary className="cursor-pointer">
              {state.app.connected ? "Replace credentials" : "Connect a dedicated release app"}
            </summary>
            <Input
              aria-label="GitHub App ID"
              placeholder="GitHub App ID"
              value={appId}
              onChange={(e) => {
                setDirty(true);
                setAppId(e.target.value);
              }}
            />
            <Input
              aria-label="GitHub installation ID"
              placeholder="Installation ID"
              value={installation}
              onChange={(e) => {
                setDirty(true);
                setInstallation(e.target.value);
              }}
            />
            <label className="block">
              Private key (.pem)
              <Input
                type="file"
                accept=".pem"
                key={state.revision}
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  setKey(file ? await file.text() : "");
                  setDirty(true);
                }}
              />
            </label>
            <p className="text-xs text-muted-foreground">
              The server verifies access to all three repositories and encrypts the key on save.
            </p>
          </details>
          {state.app.app_id && <TagRules appId={state.app.app_id} />}
          {state.app.connected && (
            <label className="flex gap-2">
              <input
                type="checkbox"
                checked={disconnect}
                onChange={(e) => {
                  setDisconnect(e.target.checked);
                  edit({ enabled: false });
                }}
              />Disconnect on save and disable releases
            </label>
          )}
        </section>
        <p className="text-xs text-muted-foreground">
          Saving cancels pending confirmations and queued requests. Tags already created are unaffected.
        </p>
        <div className="flex gap-2">
          <Button
            disabled={!dirty || busy ||
              selected.some((u) => !state.grants.some((g) => g.discord_user_id === u))}
            onClick={() => submit("save")}
          >
            Save release settings
          </Button>
          <Button variant="outline" onClick={() => submit("reload")}>
            {dirty ? "Discard changes" : "Refresh"}
          </Button>
        </div>
      </fieldset>
      <section className="space-y-2">
        <h3 className="font-medium">Recent releases</h3>
        {!state.history.length && <p className="text-muted-foreground">No requests yet.</p>}
        {state.history.map((r) => (
          <div className="border-t py-2" key={r.id}>
            <div className="flex justify-between">
              <strong>{r.project} {r.tag}</strong>
              <span>{r.status}</span>
            </div>
            <div className="text-xs text-muted-foreground">
              {new Date(r.created_at).toLocaleString()} · {r.requester} · {r.sha.slice(0, 10)}
            </div>
            {r.detail && <p>{r.detail}</p>}
            {r.run_url && (
              <a className="underline mr-3" href={r.run_url} target="_blank" rel="noreferrer">Workflow</a>
            )}
            {r.release_url && (
              <a className="underline" href={r.release_url} target="_blank" rel="noreferrer">Release</a>
            )}
          </div>
        ))}
      </section>
      <details>
        <summary className="font-medium cursor-pointer">Audit log</summary>
        {state.audit.map((a) => (
          <details key={a.id} className="border-t py-2">
            <summary className="cursor-pointer">
              {new Date(a.created_at).toLocaleString()} · {a.event} · {a.actor}
            </summary>
            <pre className="text-xs overflow-auto">{JSON.stringify(a.data,null,2)}</pre>
          </details>
        ))}
      </details>
    </div>
  );
}
