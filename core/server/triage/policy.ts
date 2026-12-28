import { createHash } from "node:crypto";
export class Hold extends Error {}
export function ensure(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Hold(message);
}
export function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
export const kinds = ["bug", "feature", "documentation", "question", "maintenance", "data_issue", "unknown"];
export const modes = ["disabled", "preview", "labels", "approval", "automatic"];
export interface Config {
  repo: string;
  app: string;
  installation: string;
  base: string;
  mode: string;
  operators: string[];
  components: string[];
  labels: Record<string, string>;
  daily: number;
  minutes: number;
  parallel: number;
  calls: number;
  image: string;
  test: string[];
  suite: string[];
  repair: boolean;
  channel: string;
  ciReviewed: boolean;
}
export interface Repo {
  id: string;
  github_id: string;
  owner_id: string;
  config: Config;
  version: number;
  credentials: string;
  paused: boolean;
  cursor_at: Date;
}
export interface Assessment {
  kind: string;
  component: string | null;
  observed: string | null;
  expected: string | null;
  reproduction: string[];
  missing: string[];
  evidence: string[];
  flags: string[];
  duplicateCandidates: { number: number; evidence: string }[];
}
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const list = (v: unknown): v is string[] =>
  Array.isArray(v) && v.length <= 40 && v.every((s) => typeof s === "string" && s.length > 0 && s.length <= 500);
export const pathOK = (s: string) =>
  typeof s === "string" && s.length < 250 && /^[a-zA-Z0-9_-][\w./-]*$/.test(s) &&
  s.split("/").every((p) => p && !p.startsWith("."));
export function validate(c: Config) {
  ensure(
    c && typeof c === "object" && typeof c.repo === "string" && /^[\w-]+\/[\w-][\w.-]*$/.test(c.repo) &&
      pathOK(c.base) && modes.includes(c.mode),
    "Invalid repository, branch or mode",
  );
  ensure(
    [c.app, c.installation].every((v) => typeof v === "string" && /^[1-9]\d{0,18}$/.test(v)),
    "Enter numeric GitHub IDs",
  );
  ensure(
    list(c.operators) && c.operators.every((s) => uuid.test(s)) && list(c.components) &&
      c.components.every(pathOK),
    "Invalid operator or component",
  );
  ensure(
    c.labels && typeof c.labels === "object" && !Array.isArray(c.labels) &&
      Object.entries(c.labels).every(([k, v]) =>
        kinds.includes(k) && typeof v === "string" && /^[\w .:-]{1,50}$/.test(v)
      ),
    "Invalid labels",
  );
  ensure(
    [[c.parallel, 4], [c.daily, 50], [c.minutes, 60], [c.calls, 1000]].every(([v, max]) =>
      Number.isInteger(v) && v > 0 && v <= max
    ),
    "Invalid limits",
  );
  ensure(
    typeof c.repair === "boolean" && typeof c.ciReviewed === "boolean" && typeof c.channel === "string" &&
      (!c.channel || /^\d{15,22}$/.test(c.channel)),
    "Invalid options",
  );
  ensure(typeof c.image === "string" && list(c.test) && list(c.suite), "Invalid test profile");
  if (["approval", "automatic"].includes(c.mode)) {
    ensure(
      c.ciReviewed && c.components.length && c.test.length && c.suite.length &&
        /^[a-z0-9][a-z0-9.:/_-]+@sha256:[a-f0-9]{64}$/.test(c.image),
      "Review CI and configure component paths, pinned image and tests",
    );
  }
}
export function assessment(a: Assessment, c: Config, candidates: number[]) {
  const bad = "Invalid classification";
  ensure(
    a &&
      Object.keys(a).sort().join() ===
        "component,duplicateCandidates,evidence,expected,flags,kind,missing,observed,reproduction",
    bad,
  );
  ensure(
    kinds.includes(a.kind) && (a.component === null || c.components.includes(a.component)) &&
      [a.observed, a.expected].every((s) => s === null || typeof s === "string" && s.length <= 1000),
    bad,
  );
  ensure(
    [a.reproduction, a.missing, a.evidence, a.flags].every(list) &&
      a.flags.every((f) => ["sensitive", "blocked", "needs_info", "possible_duplicate"].includes(f)),
    bad,
  );
  ensure(
    Array.isArray(a.duplicateCandidates) && a.duplicateCandidates.length <= 20 &&
      a.duplicateCandidates.every((d) =>
        d && Object.keys(d).sort().join() === "evidence,number" && candidates.includes(d.number) &&
        list([d.evidence])
      ),
    bad,
  );
  return a;
}
export type Issue = {
  number: number;
  title: string;
  body: string | null;
  state: string;
  pull_request?: unknown;
  assignees: { id: number }[];
  labels: { name: string }[];
  user: { type: string };
};
export function digest(i: Issue, c: Config) {
  return hash(
    JSON.stringify([
      i.title,
      i.body,
      i.state,
      i.assignees.map((x) => x.id).sort(),
      i.labels.map((l) => l.name).filter((n) => !Object.values(c.labels).includes(n)).sort(),
    ]),
  );
}
export const sensitive = (s: string) =>
  /\b(security|vulnerabilit\w*|credential\w*|exploit|CVE-\d+|password|private key|access token|bearer\s+\S+|gh[pousr]_\w+|github_pat_\w+|sk-\w{12,})\b/i
    .test(s);
export function hold(i: Issue, c: Config, a?: Assessment) {
  if (
    sensitive(i.title + " " + i.body) || i.labels.some((l) => sensitive(l.name)) || a?.flags.includes("sensitive")
  ) return "Restricted review";
  if (i.pull_request || i.state !== "open" || i.user.type === "Bot") return "Inactive or bot issue";
  if (i.assignees.length) return "Already assigned";
  const labels = i.labels.map((l) => l.name.toLowerCase());
  if (
    labels.some((l) =>
      ["blocked", "duplicate", "invalid", "wontfix", "in progress", "security", "do not automate"].includes(l)
    )
  ) return "Excluded by label";
  if (!a) return "";
  if (a.flags.length || a.missing.length || a.duplicateCandidates.length) return "Needs maintainer review";
  if (Object.entries(c.labels).some(([k, v]) => k !== a.kind && labels.includes(v.toLowerCase()))) {
    return "Conflicting human label";
  }
  if (a.kind !== "bug") return "Backlog";
  if (c.mode === "labels") return "";
  if (
    !a.observed || !a.expected || !a.reproduction.length || !a.evidence.length || !a.component ||
    !c.components.includes(a.component)
  ) return "Incomplete evidence or component";
  return "";
}
