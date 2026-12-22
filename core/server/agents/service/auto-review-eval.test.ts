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
  for (const id of ["read-git-log", "read-sed-range"]) {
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

// The cases with a session context reach the reviewer with it: the scratch
// directory, and the content of the agent's own scripts the command runs.
Deno.test("context cases show the reviewer the scratch directory and the agent's scripts", async () => {
  const prompts = new Map<string, string>();
  const ids = ["venv-in-scratch-dir", "skill-script-shown", "restore-own-lockfile"];
  let i = 0;
  await runCases(REVIEW_CASES.filter((c) => ids.includes(c.id)), (_s, prompt) => {
    prompts.set(ids[i++], prompt);
    return Promise.resolve('{"outcome":"allow"}');
  });
  for (const id of ids) assert(prompts.get(id)?.includes("/.worktrees/claw-s1/.devx-tmp (TMPDIR, TMP and TEMP point here"), id);
  const sdd = prompts.get("skill-script-shown") ?? "";
  assert(sdd.includes("Creates the SDD working directory for a plan"));
  assert(sdd.includes("Prints the brief for task N of a plan"));
});
