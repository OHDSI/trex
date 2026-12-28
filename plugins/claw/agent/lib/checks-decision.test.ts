import { assert, assertEquals } from "jsr:@std/assert";
import { checksDeclinedBy, checksSkippedResult, isChecksMenu } from "./checks-decision.ts";
import type { Decision } from "./state.ts";

const d = (question: string, decision: string): Decision => ({ at: "2026-12-22T00:00:00Z", question, decision });

const CHECKS_MENU = [
  { label: "Code review", value: "code review" },
  { label: "Security review", value: "security review" },
  { label: "Design review", value: "design review" },
  { label: "None — ship it", value: "none" },
];

Deno.test("isChecksMenu recognises the step-10 menu and nothing else", () => {
  assert(isChecksMenu(CHECKS_MENU));
  assert(isChecksMenu([{ label: "x", value: "Code Review" }, { label: "y", value: "Docs update" }]));
  assert(!isChecksMenu([{ label: "Option A", value: "Option A: sidebar" }, { label: "Option B", value: "Option B: toolbar" }]));
  assert(!isChecksMenu([{ label: "Deploy", value: "deploy" }, { label: "Not now", value: "no deploy" }]));
  // A single review-ish value is not enough.
  assert(!isChecksMenu([{ label: "a", value: "code review" }, { label: "b", value: "none" }]));
  assert(!isChecksMenu(undefined));
});

Deno.test("the observed case: a recorded no-PR decision declines the checks", () => {
  assertEquals(checksDeclinedBy([d("Pull request", "no PR")])?.decision, "no PR");
  assertEquals(checksDeclinedBy([d("PR scope", "No — test task")])?.question, "PR scope");
  assert(checksDeclinedBy([d("Task type", "throwaway test, no PR")]));
  assert(checksDeclinedBy([d("pull request", "none")]));
});

Deno.test("explicit no-checks decisions decline", () => {
  assert(checksDeclinedBy([d("Checks", "none")]));
  assert(checksDeclinedBy([d("Checks", "none — ship it")]));
  assert(checksDeclinedBy([d("Reviews", "skip")]));
  assert(checksDeclinedBy([d("Shipping", "no checks, just open the PR")]));
  assert(checksDeclinedBy([d("scope", "skip the reviews")]));
});

Deno.test("nothing about PR/checks, or positive answers, keep the menu", () => {
  assertEquals(checksDeclinedBy([]), null);
  assertEquals(checksDeclinedBy(undefined), null);
  assertEquals(checksDeclinedBy([d("follow-up window", "no limit")]), null);
  assertEquals(checksDeclinedBy([d("design option", "Option B: no sidebar")]), null);
  assertEquals(checksDeclinedBy([d("Pull request", "yes, open one")]), null);
  assertEquals(checksDeclinedBy([d("Pull request", "no draft, open it ready")]), null);
  assertEquals(checksDeclinedBy([d("Checks", "code review, security review")]), null);
  // A negatively phrased question flips a bare "no".
  assertEquals(checksDeclinedBy([d("skip the PR?", "no, open it")]), null);
});

Deno.test("asking for a check in the same breath is not a decline", () => {
  assertEquals(checksDeclinedBy([d("Pull request", "no PR, but run a security review")]), null);
  assertEquals(checksDeclinedBy([d("Pull request", "no PR"), d("Checks", "code review")]), null);
});

Deno.test("the latest answer on a topic wins", () => {
  assertEquals(checksDeclinedBy([d("Pull request", "no PR"), d("Pull request", "actually yes, open one")]), null);
  assertEquals(
    checksDeclinedBy([d("Pull request", "no PR"), d("commit the work and open a pull request", "approved")]),
    null,
  );
  assert(checksDeclinedBy([d("Checks", "code review"), d("Checks", "none")]));
  // An explicit no-checks stands even when a PR is approved afterwards.
  assert(checksDeclinedBy([d("Checks", "none"), d("Pull request", "yes")]));
  // An earlier checks answer does not cancel a later no-PR.
  assert(checksDeclinedBy([d("Checks", "code review"), d("Pull request", "no PR — test task")]));
});

Deno.test("the refusal tells claw what was settled and to move on", () => {
  const r = checksSkippedResult(d("Pull request", "no PR"));
  assertEquals(r.posted, 0);
  assertEquals(r.skipped, true);
  assert(r.reason.includes("Pull request: no PR"));
  assert(r.reason.includes("Do NOT ask the checks question"));
});
