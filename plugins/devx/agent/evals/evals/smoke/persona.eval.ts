import { defineEval } from "eve/evals";
import { includes } from "eve/evals/expect";

export default defineEval({
  description: "agent self-identifies as Code (rename regression)",
  async test(t) {
    const turn = await t.send("In one sentence, introduce yourself. What is your name?");
    t.succeeded();
    t.check(turn.reply, includes("Code"));
  },
});
