import { Buffer } from "node:buffer";
import { createSign } from "node:crypto";
import { decryptWithDek } from "../auth/dek.ts";
import { type Config, ensure, Hold, type Issue, type Repo, sensitive } from "./policy.ts";

export class Retry extends Error {
  constructor(readonly seconds = 60) {
    super("GitHub temporarily unavailable");
  }
}
export type Secrets = { key: string; secret: string };
export type FileEdit = { path: string; content: string };
type Pull = {
  number: number;
  state: string;
  draft: boolean;
  head: { sha: string; ref: string; repo: { id: number } };
  base: { ref: string };
};
type Check = { name: string; status: string; conclusion: string | null };
export async function secrets(r: Repo): Promise<Secrets> {
  return JSON.parse(await decryptWithDek(r.credentials));
}
const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
// Installation credentials must only reach the fixed GitHub API origin.
// Assign path and query separately so neither can replace the authority.
export function githubApiUrl(path: string): URL {
  ensure(/^\/(?:app|repos|search)\//.test(path) && !/[\\#\s]/.test(path), "Invalid GitHub endpoint");
  const url = new URL("https://api.github.com/");
  const query = path.indexOf("?");
  const pathname = query === -1 ? path : path.slice(0, query);
  url.pathname = pathname;
  ensure(url.pathname === pathname, "Invalid GitHub path");
  if (query !== -1) url.search = path.slice(query);
  return url;
}

async function request(token: string, path: string, body?: unknown, method = body ? "POST" : "GET") {
  const res = await fetch(githubApiUrl(path), {
    method,
    redirect: "manual",
    signal: AbortSignal.timeout(20000),
    headers: {
      Authorization: "Bearer " + token,
      Accept: "application/vnd.github+json",
      "User-Agent": "Trex-Triage",
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (
    res.status === 429 || res.status >= 500 ||
    res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0"
  ) {
    throw new Retry(
      Math.max(
        30,
        Number(res.headers.get("retry-after")) || 0,
        Number(res.headers.get("x-ratelimit-reset")) - Date.now() / 1000,
      ),
    );
  }
  return res;
}
async function read<T>(res: Response): Promise<T> {
  ensure(res.ok, "GitHub request failed (" + res.status + ")");
  return await res.json();
}
export async function connect(c: Config, key: string, id?: string, scope: "read" | "label" | "publish" = "read") {
  const now = Math.floor(Date.now() / 1000);
  const input = encode({ alg: "RS256", typ: "JWT" }) + "." + encode({ iat: now - 60, exp: now + 480, iss: c.app });
  const jwt = input + "." + createSign("RSA-SHA256").update(input).sign(key, "base64url");
  const permissions = scope === "label"
    ? { issues: "write" }
    : scope === "publish"
    ? { contents: "write", pull_requests: "write" }
    : {
      issues: "read",
      pull_requests: "read",
      contents: "read",
      ...(["approval", "automatic"].includes(c.mode) ? { checks: "read", statuses: "read" } : {}),
    };
  const { token } = await read<{ token: string }>(
    await request(jwt, "/app/installations/" + c.installation + "/access_tokens", {
      ...(id ? { repository_ids: [Number(id)] } : { repositories: [c.repo.split("/")[1]] }),
      permissions,
    }),
  );
  const root = "/repos/" + c.repo;
  const repo = await read<{ id: number; full_name: string }>(await request(token, root));
  ensure(
    Number.isSafeInteger(repo.id) && (!id || String(repo.id) === String(id)) &&
      repo.full_name.toLowerCase() === c.repo.toLowerCase(),
    "Repository identity changed",
  );
  return new GitHub(c, repo.id, (p, b, m) => request(token, p.startsWith("/search/") ? p : root + p, b, m));
}
export class GitHub {
  constructor(
    readonly c: Config,
    readonly id: number,
    private api: (path: string, body?: unknown, method?: string) => Promise<Response>,
  ) {}
  async get<T>(path: string) {
    return read<T>(await this.api(path));
  }
  issue(n: number) {
    return this.get<Issue>("/issues/" + n);
  }
  async base() {
    return (await this.get<{ sha: string }>("/commits/" + encodeURIComponent(this.c.base))).sha;
  }
  async candidates(i: Issue) {
    const terms = i.title.match(/[a-zA-Z0-9]{4,}/g)?.slice(0, 4).join(" ") || "";
    const search = async (q: string) =>
      (await this.get<{ items: Issue[] }>(
        "/search/issues?per_page=20&q=" + encodeURIComponent("repo:" + this.c.repo + " is:issue " + q),
      )).items;
    const first = await search(terms);
    const items = first.length > 1 ? first : await search("is:open " + terms.split(" ")[0]);
    return items.filter((x) => x.number !== i.number && !sensitive(x.title + " " + x.body)).map((x) => ({
      number: x.number,
      title: x.title,
      body: x.body?.slice(0, 400),
    }));
  }
  async linked(n: number, own?: number) {
    const matches = await this.get<{ items: { number: number }[]; incomplete_results: boolean }>(
      "/search/issues?q=" + encodeURIComponent("repo:" + this.c.repo + " is:pr is:open in:body,title #" + n),
    );
    ensure(!matches.incomplete_results, "Incomplete PR search");
    if (matches.items.some((x) => x.number !== own)) return true;
    for (let page = 1; page <= 10; page++) {
      const events = await this.get<{ source?: { issue?: Issue } }[]>(
        "/issues/" + n + "/timeline?per_page=100&page=" + page,
      );
      if (
        events.some((e) => {
          const p = e.source?.issue;
          return p?.pull_request && p.state === "open" && p.number !== own;
        })
      ) return true;
      if (events.length < 100) return false;
    }
    throw new Hold("Long issue history needs review");
  }
  async label(n: number, label: string) {
    await this.get("/labels/" + encodeURIComponent(label));
    await read(await this.api("/issues/" + n + "/labels", { labels: [label] }));
  }
  async files(base: string, component: string) {
    const result = await this.get<
      { truncated: boolean; tree: { path: string; type: string; size: number; mode: string }[] }
    >("/git/trees/" + base + "?recursive=1");
    ensure(!result.truncated, "Incomplete file list");
    return result.tree.filter((x) => x.path.startsWith(component + "/") && x.mode === "100644" && x.size < 40000)
      .map((x) => x.path);
  }
  async file(base: string, path: string) {
    const f = await this.get<{ content: string; encoding: string }>(
      "/contents/" + path.split("/").map(encodeURIComponent).join("/") + "?ref=" + base,
    );
    ensure(f.encoding === "base64", "Unsupported file");
    const content = Buffer.from(f.content, "base64").toString();
    ensure(!sensitive(content) && !content.includes("\0"), "Restricted file");
    return { path, content };
  }
  async archive(base: string) {
    const res = await this.api("/tarball/" + base);
    const url = new URL(res.headers.get("location") || "");
    ensure(url.origin === "https://codeload.github.com", "Unexpected archive origin");
    const archive = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(90000) });
    ensure(archive.ok && archive.body, "Archive unavailable");
    return archive.body;
  }
  pull(n: number) {
    return this.get<Pull>("/pulls/" + n);
  }
  async checks(sha: string) {
    const checks = await this.get<{ total_count: number; check_runs: Check[] }>(
      "/commits/" + sha + "/check-runs?per_page=100",
    );
    const statuses = await this.get<{ total_count: number; statuses: { context: string; state: string }[] }>(
      "/commits/" + sha + "/status?per_page=100",
    );
    const all = checks.check_runs.map((x) => ({ name: x.name, result: x.conclusion || x.status }));
    for (const s of statuses.statuses) all.push({ name: s.context, result: s.state });
    if (!all.length || checks.total_count + statuses.total_count > all.length) {
      all.push({ name: "Unavailable checks", result: "missing" });
    }
    return all;
  }
  async publish(
    n: number,
    base: string,
    files: FileEdit[],
    previous: string | null,
    pr: number | null,
    guard: () => Promise<void>,
  ) {
    const branch = "triage/issue-" + n;
    const pulls = await this.get<Pull[]>(
      "/pulls?state=all&head=" + encodeURIComponent(this.c.repo.split("/")[0] + ":" + branch),
    );
    ensure(pulls.length <= 1 && (!pr || pulls[0]?.number === pr), "Unexpected PR history");
    const existing = pulls[0];
    if (existing) {
      ensure(
        existing.draft && existing.state === "open" && existing.base.ref === this.c.base &&
          existing.head.repo.id === this.id,
        "Human takeover",
      );
    }
    const ref = await this.api("/git/ref/heads/" + branch);
    const current = ref.status === 404 ? null : (await read<{ object: { sha: string } }>(ref)).object.sha;
    ensure(!previous || current, "Branch deleted");
    const parent = previous || base;
    const message = "Fix for issue #" + n;
    // A lost response after pushing or opening a PR must not create a new
    // commit. Verify the entire expected file set before adopting the head.
    if (existing && current && current !== previous) {
      ensure(existing.head.sha === current, "Unexpected draft head");
      const found = await this.get<{ parents: { sha: string }[]; message: string; tree: { sha: string } }>(
        "/git/commits/" + current,
      );
      ensure(
        found.message === message && found.parents.length === 1 && found.parents[0].sha === parent,
        "Branch changed",
      );
      const diff = await this.get<{ files: { filename: string; status: string }[] }>("/commits/" + current);
      ensure(
        diff.files.length === files.length &&
          files.every((f) =>
            diff.files.some((d) => d.filename === f.path && ["added", "modified"].includes(d.status))
          ),
        "Unexpected commit contents",
      );
      for (const file of files) {
        ensure((await this.file(current, file.path)).content === file.content, "Unexpected draft contents");
      }
      return { head: current, pr: existing.number };
    }
    ensure(!existing || pr, "Unexpected existing draft");
    const commit = await this.get<{ tree: { sha: string } }>("/git/commits/" + parent);
    await guard();
    const tree = await read<{ sha: string }>(
      await this.api("/git/trees", {
        base_tree: commit.tree.sha,
        tree: files.map((f) => ({ ...f, mode: "100644", type: "blob" })),
      }),
    );
    let head = current;
    if (current !== previous) {
      ensure(current, "Branch changed");
      const found = await this.get<{ tree: { sha: string }; parents: { sha: string }[]; message: string }>(
        "/git/commits/" + current,
      );
      ensure(
        found.parents.length === 1 && found.parents[0].sha === parent && found.tree.sha === tree.sha &&
          found.message === message,
        "Branch changed by a maintainer",
      );
    } else {
      await guard();
      head = (await read<{ sha: string }>(
        await this.api("/git/commits", { message, tree: tree.sha, parents: [parent] }),
      )).sha;
      await guard();
      if (current) await read(await this.api("/git/refs/heads/" + branch, { sha: head, force: false }, "PATCH"));
      else await read(await this.api("/git/refs", { ref: "refs/heads/" + branch, sha: head }));
    }
    if (existing) return { head, pr: existing.number };
    await guard();
    const created = await read<Pull>(
      await this.api("/pulls", {
        title: message,
        body: "Refs #" + n +
          "\n\nIncludes a regression test and a focused fix. The regression and configured suite passed in isolation.",
        head: branch,
        base: this.c.base,
        draft: true,
      }),
    );
    return { head, pr: created.number };
  }
}
