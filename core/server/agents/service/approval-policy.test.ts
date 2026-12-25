import { assertEquals } from "jsr:@std/assert";
import {
  DEFAULT_ESCALATE_LIST,
  type EscalateList,
  matchEscalate,
  parseEscalateList,
  resolveApproval,
  resolveEscalateFor,
} from "./approval-policy.ts";
import { deriveScopeKey } from "./scope-key.ts";

const NONE: EscalateList = [];
const ESC: EscalateList = [
  { tool: "GitPush", scopes: [], tier: "hard" },
  { tool: "Bash", scopes: ["rm"], tier: "hard" },
];

function outcome(over: Partial<Parameters<typeof resolveApproval>[0]>) {
  return resolveApproval({
    toolName: "Write", scopeKey: "a.ts", consent: null,
    unattended: false, channelBound: false, escalate: NONE, ...over,
  }).outcome;
}

Deno.test("a plain gated tool still gates", () => {
  assertEquals(outcome({}), "gate");
});

Deno.test("sticky never denies, and outranks everything", () => {
  assertEquals(outcome({ consent: "never" }), "deny");
  assertEquals(outcome({ consent: "never", unattended: true }), "deny");
  assertEquals(outcome({ consent: "never", toolName: "GitPush", escalate: ESC, channelBound: true }), "deny");
});

Deno.test("sticky always allows", () => {
  assertEquals(outcome({ consent: "always" }), "allow");
});

Deno.test("a sticky always never answers a BashInput: a grant for `y` must not answer every later prompt", () => {
  assertEquals(outcome({ toolName: "BashInput", scopeKey: "/ws+y", consent: "always" }), "gate");
  // A standing refusal still refuses.
  assertEquals(outcome({ toolName: "BashInput", scopeKey: "/ws+y", consent: "never" }), "deny");
  // Other tools keep their grants.
  assertEquals(outcome({ toolName: "BashStart", scopeKey: "/ws+npm", consent: "always" }), "allow");
});

Deno.test("an unattended session allows an ordinary gated tool", () => {
  assertEquals(outcome({ unattended: true }), "allow");
});

// The security property of this whole change: the deployment floor outranks
// both a user's sticky grant and the unattended flag.
Deno.test("escalate outranks sticky always and unattended", () => {
  assertEquals(outcome({ toolName: "GitPush", escalate: ESC, consent: "always", channelBound: true }), "gate");
  assertEquals(outcome({ toolName: "GitPush", escalate: ESC, unattended: true, channelBound: true }), "gate");
});

// Parking would move the 30-minute hang rather than fix it.
Deno.test("escalate with no channel to ask denies rather than gating", () => {
  assertEquals(outcome({ toolName: "GitPush", escalate: ESC, unattended: true, channelBound: false }), "deny");
  assertEquals(outcome({ toolName: "GitPush", escalate: ESC, consent: "always", channelBound: false }), "deny");
});

Deno.test("a scoped escalate entry matches only its scopes", () => {
  assertEquals(outcome({ toolName: "Bash", scopeKey: "rm", escalate: ESC, unattended: true, channelBound: true }), "gate");
  assertEquals(outcome({ toolName: "Bash", scopeKey: "npm", escalate: ESC, unattended: true, channelBound: true }), "allow");
});

Deno.test("matchEscalate is case-insensitive on the scope, exact on the tool", () => {
  assertEquals(matchEscalate(ESC, "Bash", "RM") !== null, true);
  assertEquals(matchEscalate(ESC, "bash", "rm") !== null, false);
});

Deno.test("parseEscalateList reads the grammar", () => {
  const list = parseEscalateList("GitPush,Bash:rm|sudo");
  assertEquals(list, [
    { tool: "GitPush", scopes: [], tier: "soft" },
    { tool: "Bash", scopes: ["rm", "sudo"], tier: "soft" },
  ]);
});

Deno.test("an unset value uses the built-in default", () => {
  const list = parseEscalateList(undefined);
  assertEquals(matchEscalate(list, "GitPush", "") !== null, true);
  assertEquals(matchEscalate(list, "Bash", "rm") !== null, true);
  assertEquals(matchEscalate(list, "Bash", "npm") !== null, false);
});

Deno.test("an explicitly empty value disables escalation", () => {
  assertEquals(parseEscalateList(""), []);
});

// An env typo must not silently remove the floor.
Deno.test("an unparseable value falls back to the default, not to empty", () => {
  const list = parseEscalateList(",,:,");
  assertEquals(matchEscalate(list, "GitPush", "") !== null, true);
});

Deno.test("malformed entries are skipped without dropping good ones", () => {
  assertEquals(parseEscalateList("GitPush,:,Bash:"), [{ tool: "GitPush", scopes: [], tier: "soft" }]);
});

Deno.test("a deny reports which rule produced it", () => {
  assertEquals(resolveApproval({ toolName: "Write", scopeKey: "a.ts", consent: "never",
    unattended: false, channelBound: false, escalate: NONE }).reason, "consent-never");
  assertEquals(resolveApproval({ toolName: "GitPush", scopeKey: "", consent: null,
    unattended: true, channelBound: false, escalate: ESC }).reason, "no-approver");
});

// The floor's whole purpose: a compound command that hides `rm` behind a
// harmless first token must still reach a human, or be denied when there is none.
Deno.test("a compound Bash scope key escalates on ANY of its parts", () => {
  assertEquals(matchEscalate(ESC, "Bash", "cd+rm") !== null, true);
  assertEquals(matchEscalate(ESC, "Bash", "cat+ls") !== null, false);
  assertEquals(
    outcome({ toolName: "Bash", scopeKey: "cd+rm", escalate: ESC, unattended: true }),
    "deny",
  );
  assertEquals(
    outcome({ toolName: "Bash", scopeKey: "cd+rm", escalate: ESC, unattended: true, channelBound: true }),
    "gate",
  );
});

const HARD: EscalateList = [
  { tool: "GitPush", scopes: [], tier: "hard" },
  { tool: "Bash", scopes: ["sudo"], tier: "hard" },
];
const SOFT: EscalateList = [
  { tool: "DeleteFile", scopes: [], tier: "soft" },
  { tool: "Bash", scopes: ["rm"], tier: "soft" },
];

// THE sub-project in one assertion: on the same unattended session a hard
// match denies and a soft match runs.
Deno.test("soft yields to unattended, hard does not", () => {
  assertEquals(outcome({ toolName: "GitPush", escalate: HARD, unattended: true, channelBound: false }), "deny");
  assertEquals(outcome({ toolName: "DeleteFile", escalate: SOFT, unattended: true, channelBound: false }), "allow");
  assertEquals(outcome({ toolName: "Bash", scopeKey: "sudo", escalate: HARD, unattended: true, channelBound: false }), "deny");
  assertEquals(outcome({ toolName: "Bash", scopeKey: "rm", escalate: SOFT, unattended: true, channelBound: false }), "allow");
});

// Soft still gates a human, so an interactive user is unaffected.
Deno.test("soft gates an attended session", () => {
  assertEquals(outcome({ toolName: "DeleteFile", escalate: SOFT, unattended: false }), "gate");
});

// Neither tier may be bypassed by a sticky grant.
Deno.test("neither tier yields to a sticky always", () => {
  assertEquals(outcome({ toolName: "GitPush", escalate: HARD, consent: "always", channelBound: true }), "gate");
  assertEquals(outcome({ toolName: "DeleteFile", escalate: SOFT, consent: "always" }), "gate");
});

Deno.test("sticky never still outranks both tiers", () => {
  assertEquals(outcome({ toolName: "GitPush", escalate: HARD, consent: "never", channelBound: true }), "deny");
  assertEquals(outcome({ toolName: "DeleteFile", escalate: SOFT, consent: "never", unattended: true }), "deny");
});

Deno.test("hard on a channel-bound session gates rather than denying", () => {
  assertEquals(outcome({ toolName: "GitPush", escalate: HARD, unattended: true, channelBound: true }), "gate");
});

Deno.test("matchEscalate reports the tier, or null", () => {
  assertEquals(matchEscalate(HARD, "GitPush", ""), "hard");
  assertEquals(matchEscalate(SOFT, "Bash", "rm"), "soft");
  assertEquals(matchEscalate(SOFT, "Bash", "npm"), null);
  assertEquals(matchEscalate(HARD, "Write", "a.ts"), null);
});

Deno.test("the ! prefix marks hard, its absence marks soft", () => {
  const list = parseEscalateList("!GitPush,DeleteFile,!Bash:sudo,Bash:rm");
  assertEquals(list, [
    { tool: "GitPush", scopes: [], tier: "hard" },
    { tool: "DeleteFile", scopes: [], tier: "soft" },
    { tool: "Bash", scopes: ["sudo"], tier: "hard" },
    { tool: "Bash", scopes: ["rm"], tier: "soft" },
  ]);
});

// A bare `!` has no tool name and must be skipped like any malformed entry.
Deno.test("a lone ! is malformed, not a hard match on the empty tool", () => {
  assertEquals(parseEscalateList("!,GitPush"), [{ tool: "GitPush", scopes: [], tier: "soft" }]);
});

Deno.test("the default list keeps sudo hard and rm soft", () => {
  const list = parseEscalateList(undefined);
  assertEquals(matchEscalate(list, "Bash", "sudo"), "hard");
  assertEquals(matchEscalate(list, "Bash", "rm"), "soft");
  assertEquals(matchEscalate(list, "GitPush", ""), "hard");
  assertEquals(matchEscalate(list, "DeleteFile", ""), "soft");
  assertEquals(matchEscalate(list, "Bash", "npm"), null);
});

// A list unequal to DEFAULT_ESCALATE_LIST, so a test can tell "fell back to
// the deployment list" apart from "fell back to the built-in default" —
// parseEscalateList's internal substitution makes those indistinguishable
// with any list that happens to equal the default.
const DISTINCTIVE_LIST: EscalateList = [{ tool: "OnlyThis", scopes: [], tier: "hard" }];

Deno.test("resolveEscalateFor: a valid agent override wins over the deployment list", () => {
  assertEquals(resolveEscalateFor("!GitPush", DISTINCTIVE_LIST), [
    { tool: "GitPush", scopes: [], tier: "hard" },
  ]);
});

Deno.test("resolveEscalateFor: an unparseable agent override falls back to the DEPLOYMENT list, not the built-in default", () => {
  assertEquals(resolveEscalateFor(",,:,", DISTINCTIVE_LIST), DISTINCTIVE_LIST);
});

Deno.test("resolveEscalateFor: undefined, empty, and whitespace-only all defer to the deployment list", () => {
  assertEquals(resolveEscalateFor(undefined, DISTINCTIVE_LIST), DISTINCTIVE_LIST);
  assertEquals(resolveEscalateFor("", DISTINCTIVE_LIST), DISTINCTIVE_LIST);
  assertEquals(resolveEscalateFor("   ", DISTINCTIVE_LIST), DISTINCTIVE_LIST);
});

// Sanity check that DISTINCTIVE_LIST earns its name: if it ever collided with
// the built-in default, the tests above would pass for the wrong reason.
Deno.test("DISTINCTIVE_LIST is not the built-in default", () => {
  assertEquals(DEFAULT_ESCALATE_LIST.some((e) => e.tool === "OnlyThis"), false);
});

// ---------------------------------------------------------------------------
// approverReachable. The hard tier used to ask "is this session channel-bound",
// which is not the same question as "can anyone be shown this gate". claw's
// coder session is a plain native session that claw WATCHES and relays gates
// for, so it was denied as unapprovable and the ship step's push became
// impossible. These pin the new question and the safe default.
// ---------------------------------------------------------------------------

Deno.test("hard tier: a reachable approver gates instead of denying", () => {
  // Claw's coder session exactly: attended, not channel-bound, watched.
  assertEquals(
    outcome({ toolName: "GitPush", escalate: ESC, channelBound: false, approverReachable: true }),
    "gate",
  );
});

Deno.test("hard tier: the SAME session without the flag still denies (the regression guard)", () => {
  assertEquals(
    outcome({ toolName: "GitPush", escalate: ESC, channelBound: false }),
    "deny",
  );
  // Explicit false is the same as absent — no third state.
  assertEquals(
    outcome({ toolName: "GitPush", escalate: ESC, channelBound: false, approverReachable: false }),
    "deny",
  );
});

Deno.test("hard tier: channelBound implies a reachable approver without passing both", () => {
  assertEquals(outcome({ toolName: "GitPush", escalate: ESC, channelBound: true }), "gate");
});

// Invariant A, at the policy line itself: unattended + nobody to ask = deny,
// whatever else is true.
Deno.test("hard tier: an unattended session with no approver still denies", () => {
  assertEquals(
    outcome({ toolName: "GitPush", escalate: ESC, unattended: true, channelBound: false }),
    "deny",
  );
  assertEquals(
    outcome({ toolName: "Bash", scopeKey: "/w+rm", escalate: ESC, unattended: true, channelBound: false }),
    "deny",
  );
});

// An unattended session that DOES declare an approver is asked rather than
// refused — the flag never turns a hard-tier call into an allow.
Deno.test("hard tier: a reachable approver never yields allow, only gate", () => {
  assertEquals(
    outcome({ toolName: "GitPush", escalate: ESC, unattended: true, approverReachable: true }),
    "gate",
  );
  assertEquals(
    outcome({ toolName: "GitPush", escalate: ESC, consent: "always", approverReachable: true }),
    "gate",
  );
});

// The soft tier and the plain path are untouched by the new signal.
Deno.test("approverReachable does not disturb the soft tier or the unattended yield", () => {
  const SOFT: EscalateList = [{ tool: "Bash", scopes: ["rm"], tier: "soft" }];
  assertEquals(outcome({ toolName: "Bash", scopeKey: "/w+rm", escalate: SOFT, unattended: true }), "allow");
  assertEquals(
    outcome({ toolName: "Bash", scopeKey: "/w+rm", escalate: SOFT, unattended: true, approverReachable: true }),
    "allow",
  );
  assertEquals(outcome({ toolName: "Bash", scopeKey: "/w+rm", escalate: SOFT, unattended: false }), "gate");
  assertEquals(outcome({ unattended: true, approverReachable: true }), "allow");
});

// ---------------------------------------------------------------------------
// The two standing invariants, re-confirmed through the REAL default escalate
// list and the REAL scope keys, because this change edits the line they both
// run through.
// ---------------------------------------------------------------------------

const bash = (command: string, over: Record<string, unknown> = {}) =>
  resolveApproval({
    toolName: "Bash",
    scopeKey: deriveScopeKey("Bash", { command }, "/w"),
    consent: null,
    unattended: true,
    channelBound: false,
    escalate: DEFAULT_ESCALATE_LIST,
    ...over,
  }).outcome;

Deno.test("invariant A: an unattended session with no approver cannot push, psql, crontab or sudo", () => {
  for (
    const command of [
      "git push --force origin main",
      "git subtree push --prefix=d origin gh-pages",
      "psql -c 'drop table users'",
      "crontab -r",
      "sudo id",
    ]
  ) {
    assertEquals(bash(command), "deny", command);
  }
});

Deno.test("invariant B: read-only and build commands stay ungated for an unattended session", () => {
  for (const command of ["git status", "git diff HEAD~1", "git log --oneline -5", "cargo build", "npm test"]) {
    assertEquals(bash(command), "allow", command);
  }
});

Deno.test("claw's ship step is asked, not refused, and everything else is unchanged", () => {
  // Claw's coder session: attended, not channel-bound, gates relayed to the
  // channel by postApprovalGates/resolveCoderApproval.
  const claw = { unattended: false, channelBound: false, approverReachable: true };
  // THE regression: this was `gate` before the escalate floor grew a Bash
  // scope for push, `deny` after it, and `gate` again now.
  assertEquals(bash("git push origin main", claw), "gate");
  assertEquals(bash("git subtree push --prefix=d origin gh-pages", claw), "gate");
  // Ordinary commands are untouched — an attended session gates them exactly
  // as it did before this signal existed, and claw answers them the same way.
  assertEquals(bash("cargo build", claw), "gate");
  assertEquals(bash("cargo build", { ...claw, approverReachable: false }), "gate");
});

Deno.test("humanOnly: gates whenever a person can be asked, ignoring unattended, consent and escalate", () => {
  const base = { toolName: "awaitApproval", scopeKey: "", escalate: parseEscalateList(""), humanOnly: true };
  // claw's channel session: unattended (forced by the binding) yet must ask.
  assertEquals(resolveApproval({ ...base, consent: null, unattended: true, channelBound: true }).outcome, "gate");
  assertEquals(resolveApproval({ ...base, consent: "always", unattended: true, channelBound: true }).outcome, "gate");
  assertEquals(
    resolveApproval({ ...base, consent: null, unattended: true, channelBound: false, approverReachable: true }).outcome,
    "gate",
  );
  // An attended session (UI or eval driver, no channel) asks through respond().
  assertEquals(resolveApproval({ ...base, consent: null, unattended: false, channelBound: false }).outcome, "gate");
  assertEquals(resolveApproval({ ...base, consent: "always", unattended: false, channelBound: false }).outcome, "gate");
  // Nobody to ask: refuse rather than pretend it was approved.
  assertEquals(resolveApproval({ ...base, consent: null, unattended: true, channelBound: false }).outcome, "deny");
  // Without the flag the same channel call is allowed — the regression this guards.
  assertEquals(resolveApproval({ ...base, humanOnly: false, consent: null, unattended: true, channelBound: true }).outcome, "allow");
});
