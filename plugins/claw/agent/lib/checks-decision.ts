// Has the team already declined the checks for this task?
//
// ship-coding-task.md step 10 posts an "Optional checks" menu after the UI work,
// and the skill says to skip it when the team already answered — including "this
// is a throwaway test, no PR", which means no checks. In practice claw recorded
// "Pull request: no PR" in the ledger and still posted the menu, because the
// hard-gate wording around it dominated. So the menu tools (postChoice, and
// runReview's probe that precedes it) consult the ledger themselves.
//
// Deliberately conservative: this reads only claw's own recorded decisions
// (explicit question/answer pairs from recordDecision/awaitApproval), never the
// chat, and only recognises a small set of unambiguous phrasings. Anything it
// does not recognise falls through to the normal hard gate, so a miss costs at
// worst the old behaviour (one extra menu), never a skipped check the team
// asked for.
import type { Decision } from "./state.ts";

// The check values ship-coding-task.md step 10 puts in the menu. Two or more of
// these in one postChoice is the checks menu; a design-options or deploy menu
// never carries them.
const CHECK_VALUES = ["code review", "security review", "qa test", "design review", "docs update"];

export function isChecksMenu(options: Array<{ value?: string; label?: string }> | undefined): boolean {
  if (!Array.isArray(options)) return false;
  const values = new Set(options.map((o) => String(o?.value ?? "").trim().toLowerCase()));
  return CHECK_VALUES.filter((v) => values.has(v)).length >= 2;
}

const PR_TOPIC = /\b(pr|prs|pull[ -]?requests?)\b/i;
const CHECKS_TOPIC = /\b(checks?|reviews?|qa)\b/i;

// An explicit "no PR"/"no checks" phrase, wherever it appears in the decision
// (e.g. "Task type: throwaway test, no PR").
const EXPLICIT_NO_PR = /\b(no|skip(?:ped)?|without)\s+(?:the\s+|a\s+|any\s+)?(pr|prs|pull[ -]?requests?)\b/i;
const EXPLICIT_NO_CHECKS = /\b(no|skip(?:ped)?|without)\s+(?:the\s+|any\s+)?(checks?|reviews?)\b/i;

// A bare refusal as the whole answer, or its lead-in: "no", "none", "No — test
// task", "skip.". Followed by end or punctuation only, so "no draft, open it
// ready" is NOT read as a refusal of the topic.
const BARE_REFUSAL = /^\s*(no|none|nope|skip|skipped|not needed|n\/a)\s*($|[—–\-,.;:(!])/i;

// A question that is itself phrased negatively ("skip the PR?") flips the
// meaning of a bare "no", so bare refusals only count on neutral questions.
const NEGATIVE_QUESTION = /\b(no|not|skip|without|don'?t)\b/i;

// The team asking FOR a check in the same breath ("no PR, but run a security
// review") is not a decline.
const WANTS_A_CHECK = /\b(run|do|want|wants|plus|but|then)\b[^.;]*\b(code|security|qa|design|docs)\s+(reviews?|tests?|updates?|checks?)\b/i;

type Topic = "pr" | "checks";

function classify(d: Decision): Array<{ topic: Topic; declines: boolean }> {
  const q = String(d.question ?? "");
  const a = String(d.decision ?? "");
  const bare = BARE_REFUSAL.test(a) && !NEGATIVE_QUESTION.test(q);
  const out: Array<{ topic: Topic; declines: boolean }> = [];
  if (WANTS_A_CHECK.test(a) && !EXPLICIT_NO_CHECKS.test(a)) {
    out.push({ topic: "checks", declines: false });
  } else if (EXPLICIT_NO_CHECKS.test(a) || (CHECKS_TOPIC.test(q) && bare)) {
    out.push({ topic: "checks", declines: true });
  } else if (CHECKS_TOPIC.test(q)) {
    out.push({ topic: "checks", declines: false });
  }
  if (EXPLICIT_NO_PR.test(a) || (PR_TOPIC.test(q) && bare)) {
    out.push({ topic: "pr", declines: true });
  } else if (PR_TOPIC.test(q)) {
    out.push({ topic: "pr", declines: false });
  }
  return out;
}

// Returns the decision that settles "no checks", or null when the menu should
// still be posted. The ledger is append-only and chronological, so a later
// answer on the same topic overrides an earlier one ("no PR" then "actually,
// open the PR" → menu again). A "no PR" means no checks unless a LATER
// decision asks for checks.
export function checksDeclinedBy(decisions: Decision[] | undefined): Decision | null {
  let lastPr: { i: number; declines: boolean; d: Decision } | undefined;
  let lastChecks: { i: number; declines: boolean; d: Decision } | undefined;
  (decisions ?? []).forEach((d, i) => {
    for (const c of classify(d)) {
      if (c.topic === "pr") lastPr = { i, declines: c.declines, d };
      else lastChecks = { i, declines: c.declines, d };
    }
  });
  if (lastChecks?.declines) return lastChecks.d;
  // A checks answer in the same decision or later (necessarily positive here)
  // outranks the implied "no PR → no checks".
  if (lastPr?.declines && !(lastChecks && lastChecks.i >= lastPr.i)) return lastPr.d;
  return null;
}

export function checksSkippedResult(d: Decision) {
  return {
    posted: 0,
    skipped: true,
    reason:
      `Not posted: the team already settled this — "${d.question}: ${d.decision}" is in the decision ledger, ` +
      "and no PR / no checks means no checks. Do NOT ask the checks question and do not re-post this menu. " +
      "Say in one line what you recorded (e.g. \"Recorded: no PR, so no checks — wrapping up.\") and proceed " +
      "past the checks step (skip any PR the team declined) to closing the loop.",
  };
}
