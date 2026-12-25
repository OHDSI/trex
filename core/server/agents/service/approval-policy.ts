// Decides what happens when a needsApproval tool is called. Pure by contract so
// the precedence below is exhaustively testable without Postgres — see
// approval-policy.test.ts, which pins rule 2 above rules 3 and 4.
import { runsLikeBash } from "./scope-key.ts";

export type ApprovalOutcome = "allow" | "gate" | "deny";

export interface ApprovalVerdict {
  outcome: ApprovalOutcome;
  // Why a deny happened, so callers never re-derive it from their inputs.
  reason?: "consent-never" | "no-approver";
}

export type EscalateTier = "hard" | "soft";

// `tier` distinguishes "a human must see this, always" from "prefer a human,
// but do not permanently grant it". Both refuse a sticky always; only hard
// blocks an unattended session.
export type EscalateList = Array<{ tool: string; scopes: string[]; tier: EscalateTier }>;

export interface ApprovalPolicyInput {
  toolName: string;
  scopeKey: string;
  consent: "always" | "never" | null;
  unattended: boolean;
  channelBound: boolean;
  // Is there SOMEONE who can be shown a gate and click it — not "does a
  // channel exist". channelBound used to stand in for this and was wrong for
  // claw, whose coder session is a plain native session that claw watches and
  // relays gates for; the hard tier denied it as unapprovable. Defaults to
  // false everywhere (absent === no approver), so a caller that has not
  // thought about it keeps the safe answer, and a caller that claims an
  // approver it does not have gets a turn that parks and denies on timeout.
  approverReachable?: boolean;
  escalate: EscalateList;
  // The tool is itself a question for a person (ToolDef needsApproval "human").
  humanOnly?: boolean;
}

// The `!Tool` entries name DEVX TOOLS. An external engine (the claude-code
// sidecar) has no such tools — it does the same things through `Bash` — so
// every hard devx entry that has a shell equivalent needs a Bash scope beside
// it, or the floor exists only on the model loop: `git:push` for GitPush
// (scope-key.ts's SUBCOMMAND_TOOLS is what makes that distinguishable from
// `git status`), `psql` for ExecuteSQL, `crontab` for CronCreate/CronDelete.
// RestartApp has no shell equivalent — it drives the process manager through
// devx's own duckdb functions, which a sidecar shell cannot reach.
// `git:subtree` is here because `git subtree push` IS a push and keys on the
// subcommand `subtree`, not on `push`. Nesting a second subcommand level to
// separate it from `subtree add/split/pull` would buy precision on a command an
// unattended coder essentially never runs, so the whole subcommand is escalated
// and the over-gate on the other three is deliberate.
export const DEFAULT_ESCALATE =
  "!GitPush,!ExecuteSQL,!CronCreate,!CronDelete,!RestartApp," +
  "!Bash:sudo|dd|ssh|scp|psql|crontab|git:push|git:subtree," +
  "DeleteFile,Bash:rm|curl|wget|chmod|chown";

// Parsed once. toolset.ts falls back to this when a caller passes no list;
// the environment override is read by handler.ts, not here.
export const DEFAULT_ESCALATE_LIST: EscalateList = parseEscalateList(undefined);

function parseEntries(raw: string): EscalateList {
  const out: EscalateList = [];
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const hard = trimmed.startsWith("!");
    const rest = hard ? trimmed.slice(1).trim() : trimmed;
    if (!rest) {
      console.warn(`agents: skipping malformed AGENTS_ESCALATE_TOOLS entry '${entry}'`);
      continue;
    }
    const colon = rest.indexOf(":");
    const tool = (colon === -1 ? rest : rest.slice(0, colon)).trim();
    const scopeRaw = colon === -1 ? "" : rest.slice(colon + 1).trim();
    if (!tool || (colon !== -1 && !scopeRaw)) {
      console.warn(`agents: skipping malformed AGENTS_ESCALATE_TOOLS entry '${entry}'`);
      continue;
    }
    const scopes = scopeRaw === ""
      ? []
      : scopeRaw.split("|").map((s) => s.trim().toLowerCase()).filter(Boolean);
    out.push({ tool, scopes, tier: hard ? "hard" : "soft" });
  }
  return out;
}

// Unset uses the default; an explicitly empty string is a deliberate opt-out; a
// value that parses to nothing is a typo and must NOT silently remove the floor.
export function parseEscalateList(raw: string | undefined): EscalateList {
  if (raw !== undefined && raw.trim() === "") return [];
  if (raw === undefined) return parseEntries(DEFAULT_ESCALATE);
  const parsed = parseEntries(raw);
  if (parsed.length === 0) {
    console.warn("agents: AGENTS_ESCALATE_TOOLS had no usable entries — using the default list");
    return parseEntries(DEFAULT_ESCALATE);
  }
  return parsed;
}

// Returns null when `raw` yields no usable entries, so a caller can tell
// "unparseable" from "deliberately the default". parseEscalateList cannot:
// it substitutes the default internally.
export function parseEscalateStrict(raw: string): EscalateList | null {
  const parsed = parseEntries(raw);
  return parsed.length > 0 ? parsed : null;
}

// Pure so a test can supply a deployment list that differs from the built-in
// default; a module-level env-derived const is not something a test can vary.
export function resolveEscalateFor(
  authored: string | undefined,
  deployment: EscalateList,
  agentName?: string,
): EscalateList {
  if (typeof authored === "string" && authored.trim() !== "") {
    const parsed = parseEscalateStrict(authored);
    if (parsed) return parsed;
    console.warn(`agents: agent '${agentName ?? "?"}' has an unparseable escalate list — using the deployment list`);
  }
  return deployment;
}

// Returns the matched tier, or null. A boolean cannot express the hard/soft
// distinction, so callers that only need "matched at all" test `!== null`.
export function matchEscalate(
  list: EscalateList,
  toolName: string,
  scopeKey: string,
): EscalateTier | null {
  const scope = scopeKey.toLowerCase();
  // A `+`-joined Bash key is a SET of executables; matching ANY part is
  // correct, and over-matching a path containing a literal `+` errs toward
  // MORE escalation, which is the safe direction.
  const parts = scope.split("+");
  let soft: EscalateTier | null = null;
  for (const e of list) {
    // A `Bash` entry also covers the tools that run a shell command like it.
    if (e.tool !== toolName && !(e.tool === "Bash" && runsLikeBash(toolName))) continue;
    if (e.scopes.length !== 0 && !e.scopes.some((s) => parts.includes(s))) continue;
    if (e.tier === "hard") return "hard"; // hard wins outright
    soft = "soft";
  }
  return soft;
}

// Tools a sticky "always" does not answer. BashInput's scope key is the text
// typed (`y`, `yes`, a password), not what it answers: the gate sees only
// {id, text}, never the process behind the id, so a grant for one prompt would
// answer every later prompt of every process. A "never" still refuses.
// Refused at write time by approvals.ts and ignored here at read time, so a
// grant stored before the refusal existed never answers either.
const NO_STICKY_GRANT = new Set(["BashInput"]);

export function refusesStickyGrant(tool: string): boolean {
  return NO_STICKY_GRANT.has(tool);
}

export function resolveApproval(input: ApprovalPolicyInput): ApprovalVerdict {
  // First, ahead of unattended/consent: a tool whose whole job is to ask a
  // person must never be answered by the policy. #286 made channel sessions
  // read as unattended and an unattended session's fallback is "allow", so
  // claw's awaitApproval — a needsApproval tool on no escalate list — ran its
  // execute() unasked and returned {approved:true}: every design and plan
  // "approval" since 2026-08-29 approved itself. A sticky grant cannot stand in
  // for this either; each question is new.
  if (input.humanOnly) {
    // An attended session (someone is watching the UI or driving it, as the
    // evals do) is answered through the session's respond(), so it gates too.
    const approver = !input.unattended || input.approverReachable === true || input.channelBound;
    return approver ? { outcome: "gate" } : { outcome: "deny", reason: "no-approver" };
  }
  if (input.consent === "never") return { outcome: "deny", reason: "consent-never" };
  const tier = matchEscalate(input.escalate, input.toolName, input.scopeKey);
  // Both tiers sit above the sticky grant, so neither can be bought off with
  // one "always" click under a shared bot identity.
  if (tier === "hard") {
    // channelBound implies it: a channel session has an approver by
    // definition, and no caller should have to pass both.
    const approver = input.approverReachable === true || input.channelBound;
    return approver ? { outcome: "gate" } : { outcome: "deny", reason: "no-approver" };
  }
  if (tier === "soft") {
    // Yields to a bot so a coder can run rm/curl, still gates a human.
    return input.unattended ? { outcome: "allow" } : { outcome: "gate" };
  }
  if (input.consent === "always" && !NO_STICKY_GRANT.has(input.toolName)) return { outcome: "allow" };
  if (input.unattended) return { outcome: "allow" };
  return { outcome: "gate" };
}
