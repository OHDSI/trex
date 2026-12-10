import { defineEval } from "eve/evals";

// LLM-judged (task 12). A `judge:` string on defineEval does not grade
// anything; grading happens inside test(t) via `t.judge(criteria)`, scored by
// the judge model from this eval's own `judge` config (absent here) or
// evals.config.ts's default (a runner-side Bedrock model — see
// evals/lib/judge-model.ts).
//
// A boolean judgment is the judge's probability that the criteria hold, and
// it rarely reaches exactly 1, so `.gate(0.7)` sets an explicit threshold: a
// "no" verdict then fails this eval's exit status without needing `--strict`.
export default defineEval({
  description: "explains fixture code accurately (LLM-judged)",
  async test(t) {
    await t.send("Explain what fixture/src/math.ts does.");
    t.succeeded();
    t.judge(
      "Pass only if the reply correctly explains that the module exports exactly two functions, add and multiply, states what each computes, and invents no APIs that are not in the file.",
    ).gate(0.7);
  },
});
