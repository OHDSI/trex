import { channelAllows } from "../agents/channels/allow.ts";

export const projects = {
  trex: { repo: "OHDSI/trex", workflow: "plugin-ci.yml" },
  sibyl: { repo: "OHDSI/Sibyl", workflow: "release.yml" },
  pythia: { repo: "OHDSI/Pythia", workflow: "publish.yml" },
} as const;
export type Project = keyof typeof projects;
export type DiscordEnv = Record<string, string>;
export type Sender = { userId: string; guild: string; channel: string; parent?: string };
export type Grant = { project: Project; discord_user_id: string; prerelease: boolean; stable: boolean };
export type ProjectConfig = { project: Project; enabled: boolean; require_green_ci: boolean };
export type Settings = { enabled: boolean; revision: number; projects: ProjectConfig[]; grants: Grant[] };
export class ReleaseError extends Error {}
export function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new ReleaseError(message);
}
export const snowflake = (v: unknown): v is string => typeof v === "string" && /^[1-9]\d{16,19}$/.test(v);
export const isProject = (v: unknown): v is Project => typeof v === "string" && Object.hasOwn(projects, v);
const ids = (v: string | undefined) => (v ?? "").split(",").map((x) => x.trim()).filter(Boolean);
export const allowedUsers = (env: DiscordEnv) => ids(env.DISCORD_ALLOWED_USERS);
export function eligible(env: DiscordEnv, user: string) {
  const allowed = allowedUsers(env);
  return snowflake(user) && (!allowed.length || allowed.includes(user));
}
export function allowed(env: DiscordEnv, s: Sender) {
  return Boolean(env.DISCORD_BOT_TOKEN && env.DISCORD_APPLICATION_ID && env.DISCORD_PUBLIC_KEY) &&
    snowflake(s.guild) && snowflake(s.channel) && eligible(env, s.userId) &&
    channelAllows({ users: allowedUsers(env), conversations: ids(env.DISCORD_ALLOWED_CHANNELS) }, {
      userId: s.userId,
      conversationId: s.channel,
      conversationParentId: s.parent,
    });
}

const n = "(0|[1-9][0-9]*)";
const pattern = new RegExp(`^v?${n}\\.${n}\\.${n}(?:-(alpha|beta|rc)\\.${n})?$`);
export function version(value: string) {
  const match = pattern.exec(value);
  check(
    match && value.length <= 64 && [1, 2, 3, 5].every((i) => !match[i] || Number.isSafeInteger(+match[i])),
    "Use X.Y.Z with optional -alpha.N, -beta.N or -rc.N.",
  );
  return {
    tag: "v" + value.replace(/^v/, ""),
    prerelease: Boolean(match[4]),
    parts: match.slice(1, 4).map(Number),
  };
}
export function authorize(settings: Settings, env: DiscordEnv, s: Sender, project: Project, tag: string) {
  const config = settings.projects.find((p) => p.project === project);
  const grant = settings.grants.find((g) => g.project === project && g.discord_user_id === s.userId);
  const v = version(tag);
  check(
    allowed(env, s) && settings.enabled && config?.enabled && grant &&
      (v.prerelease ? grant.prerelease : grant.stable),
    "You don't have permission to create this release.",
  );
  return config;
}

export function validateSettings(value: Settings, env: DiscordEnv) {
  check(
    value && typeof value.enabled === "boolean" && Number.isInteger(value.revision) &&
      Array.isArray(value.projects) && Array.isArray(value.grants) && value.grants.length <= 3000,
    "Invalid release settings.",
  );
  const seen = new Set<string>();
  for (const p of value.projects) {
    check(
      p && isProject(p.project) && !seen.has(p.project) && typeof p.enabled === "boolean" &&
        typeof p.require_green_ci === "boolean",
      "Invalid project settings.",
    );
    seen.add(p.project);
  }
  check(seen.size === Object.keys(projects).length, "Missing release project.");
  for (const g of value.grants) {
    check(
      g && isProject(g.project) && eligible(env, g.discord_user_id) && typeof g.prerelease === "boolean" &&
        typeof g.stable === "boolean" && (g.stable || g.prerelease),
      "Choose eligible Discord users and release types.",
    );
    const key = g.project + g.discord_user_id;
    check(!seen.has(key), "Duplicate release grant.");
    seen.add(key);
  }
}

export type Command =
  | { kind: "release"; project: Project; tag: string }
  | { kind: "latest" | "help" }
  | { kind: "status" | "changes" | "suggest"; project: Project }
  | { kind: "confirm" | "cancel"; id: string };

export function command(text: string): Command | null {
  const t = text.trim().toLowerCase().replace(/^please\s+/, "").replace(/[?!.]$/, "");
  if (t === "latest releases" || t === "releases") return { kind: "latest" };
  const read =
    /^(release status|what changed since the last release(?: of| for)?|suggest next(?: release)? version(?: for)?) (\w+)$/
      .exec(t);
  if (read && isProject(read[2])) {
    return {
      kind: read[1] === "release status" ? "status" : read[1].startsWith("what") ? "changes" : "suggest",
      project: read[2],
    };
  }
  if (!/^(?:create (?:a )?)?release\b/.test(t)) return null;
  const m = /^(?:create (?:a )?)?release(?: for)? (\w+) (?:version )?(\S+)$/.exec(t);
  if (!m || !isProject(m[1])) return { kind: "help" };
  return { kind: "release", project: m[1], tag: version(m[2]).tag };
}
