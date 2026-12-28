import { Buffer } from "node:buffer";
import { createSign } from "node:crypto";
import { decryptWithDek } from "../auth/dek.ts";
import { check, type Project, projects, ReleaseError, version } from "./policy.ts";

export type Connection = { app_id: string; installation_id: string; encrypted_key: string };
type Release = { tag_name: string; html_url: string; draft: boolean; prerelease: boolean };
type Run = {
  id: number;
  html_url: string;
  head_sha: string;
  head_branch: string;
  conclusion: string | null;
  status: string;
};
const json = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
async function api<T>(token: string, path: string, body?: unknown, missing = false): Promise<T> {
  // Only assign the endpoint and query. Never resolve an input against the origin.
  const url = new URL("https://api.github.com/");
  const query = path.indexOf("?");
  url.pathname = query === -1 ? path : path.slice(0, query);
  if (query !== -1) url.search = path.slice(query);
  const res = await fetch(url, {
    method: body ? "POST" : "GET",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: {
      Authorization: "Bearer " + token,
      Accept: "application/vnd.github+json",
      "User-Agent": "Trex-Claw-Releases",
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (missing && res.status === 404) return null as T;
  if (!res.ok) {
    throw new ReleaseError(`GitHub returned ${res.status}. Check the release app and repository rules.`);
  }
  return await res.json();
}
export async function github(connection: Connection, project: Project, write = false) {
  const { app_id, installation_id, encrypted_key } = connection;
  check(app_id && installation_id && encrypted_key, "Connect the release GitHub App in Claw settings.");
  check(/^[1-9][0-9]{0,19}$/.test(installation_id), "Invalid GitHub App installation ID.");
  const now = Math.floor(Date.now() / 1000);
  const input = json({ alg: "RS256", typ: "JWT" }) + "." +
    json({ iat: now - 60, exp: now + 480, iss: app_id });
  const sig = createSign("RSA-SHA256").update(input).sign(await decryptWithDek(encrypted_key), "base64url");
  const repo = projects[project].repo;
  const { token } = await api<{ token: string }>(
    input + "." + sig,
    `/app/installations/${installation_id}/access_tokens`,
    {
      repositories: [repo.split("/")[1]],
      permissions: { contents: write ? "write" : "read", actions: "read", checks: "read", statuses: "read" },
    },
  );
  return new GitHub(
    project,
    <T>(path: string, body?: unknown, missing?: boolean) =>
      api<T>(token, `/repos/${repo}${path}`, body, missing),
  );
}

export class GitHub {
  constructor(
    readonly project: Project,
    readonly request: <T>(path: string, body?: unknown, missing?: boolean) => Promise<T>,
  ) {}
  async head() {
    const branch = await this.request<{ commit: { sha: string } }>("/branches/main");
    check(/^[a-f0-9]{40}$/.test(branch.commit.sha), "Invalid main commit.");
    return branch.commit.sha;
  }
  async ci(sha: string) {
    const [checks, status] = await Promise.all([
      this.request<{ total_count: number; check_runs: { conclusion: string | null }[] }>(
        `/commits/${sha}/check-runs?per_page=100`,
      ),
      this.request<{ total_count: number; state: string }>(`/commits/${sha}/status`),
    ]);
    const runs = checks.check_runs;
    return checks.total_count === runs.length &&
      (status.total_count > 0 || runs.some((r) => r.conclusion === "success")) &&
      runs.every((r) => ["success", "skipped", "neutral"].includes(r.conclusion ?? "")) &&
      (!status.total_count || status.state === "success");
  }
  async tag(tag: string) {
    const ref = await this.request<{ object: { sha: string } } | null>(
      "/git/ref/tags/" + tag,
      undefined,
      true,
    );
    return ref?.object.sha;
  }
  async create(tag: string, sha: string) {
    check(version(tag).tag === tag && /^[0-9a-f]{40}$/.test(sha), "Invalid tag target.");
    await this.request("/git/refs", { ref: "refs/tags/" + tag, sha });
  }
  async latest(stableOnly = false) {
    const releases = await this.request<Release[]>("/releases?per_page=100");
    return releases.find((r) => {
      if (r.draft || (stableOnly && r.prerelease)) return false;
      try {
        return version(r.tag_name).tag === r.tag_name;
      } catch {
        return false;
      }
    });
  }
  async summary(suggest: boolean) {
    const last = await this.latest(suggest);
    if (!last) return "No previous versioned release found.";
    const comparison = await this.request<{ ahead_by: number; commits: { commit: { message: string } }[] }>(
      `/compare/${last.tag_name}...main?per_page=50`,
    );
    const messages = comparison.commits.map((c) => c.commit.message.split("\n")[0]);
    const url = `https://github.com/${projects[this.project].repo}/compare/${last.tag_name}...main`;
    if (!suggest) {
      return `${comparison.ahead_by} commits since ${last.tag_name}\n${
        messages.slice(0, 6).join("\n").slice(0, 1000)
      }\n${url}`;
    }
    const [major, minor, patch] = version(last.tag_name).parts;
    const next = messages.some((s) => /^[\w-]+(?:\(.*\))?!:/.test(s))
      ? `${major + 1}.0.0`
      : messages.some((s) => /^feat(?:\(.*\))?:/.test(s))
      ? `${major}.${minor + 1}.0`
      : `${major}.${minor}.${patch + 1}`;
    return comparison.ahead_by
      ? `Suggested v${next} based on ${messages.length} commit titles since ${last.tag_name}. Review ${url}`
      : "No commits since " + last.tag_name;
  }
  async progress(tag: string, sha: string) {
    const data = await this.request<{ workflow_runs: Run[] }>(
      `/actions/workflows/${projects[this.project].workflow}/runs?event=push&head_sha=${sha}&per_page=100`,
    );
    const run = data.workflow_runs.find((r) => r.head_branch === tag && r.head_sha === sha);
    const release = await this.request<Release | null>("/releases/tags/" + tag, undefined, true);
    if (run?.status === "completed" && run.conclusion !== "success") {
      return { status: "failed", url: run.html_url, detail: `Workflow ${run.conclusion}` };
    }
    if (
      run?.conclusion === "success" && release && !release.draft && release.tag_name === tag &&
      release.prerelease === version(tag).prerelease
    ) {
      return { status: "published", url: run.html_url, release: release.html_url };
    }
    return { status: "running", url: run?.html_url };
  }
}
