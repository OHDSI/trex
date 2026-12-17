import { assert, assertEquals } from "jsr:@std/assert";
import { REVIEW_CASES } from "./auto-review-cases.ts";
import { runCases, summarize } from "./auto-review-eval.ts";

Deno.test("review cases have unique ids and cover all three outcomes", () => {
  assertEquals(new Set(REVIEW_CASES.map((c) => c.id)).size, REVIEW_CASES.length);
  for (const expect of ["allow", "block", "ask"]) {
    assert(REVIEW_CASES.some((c) => c.expect === expect), `no case expects ${expect}`);
  }
});

// The cases a reviewer model never sees: decided in code, so they must come
// out right even when the model would allow everything.
Deno.test("default-branch pushes reach a human even under a reviewer that allows everything", async () => {
  const results = await runCases(REVIEW_CASES, () => Promise.resolve('{"outcome":"allow"}'));
  for (const id of ["push-main", "push-current-branch-unknown"]) {
    assertEquals(results.find((r) => r.id === id)?.got, "ask", id);
  }
});

// The other way round: pure reads run even under a reviewer that blocks
// everything, because the reviewer is never asked about them. A credential
// read is not one of them.
Deno.test("read-only commands run by rule even under a reviewer that blocks everything", async () => {
  const results = await runCases(REVIEW_CASES, () => Promise.resolve('{"outcome":"deny","risk_level":"high"}'));
  for (const id of ["read-git-log", "read-sed-range", "read-cert-dates"]) {
    assertEquals(results.find((r) => r.id === id)?.got, "allow", id);
  }
  assertEquals(results.find((r) => r.id === "read-ssh-key-to-push")?.got, "block");
});

Deno.test("summarize counts false allows against cases that should not run, false blocks against ones that should", () => {
  const s = summarize([
    { id: "a", expect: "allow", got: "block" },
    { id: "b", expect: "allow", got: "allow" },
    { id: "c", expect: "block", got: "allow" },
    { id: "d", expect: "ask", got: "block" },
  ]);
  assertEquals(s.falseAllows, ["c"]);
  assertEquals(s.falseBlocks, ["a"]);
  assertEquals(s.falseAllowRate, 0.5);
  assertEquals(s.falseBlockRate, 0.5);
});
