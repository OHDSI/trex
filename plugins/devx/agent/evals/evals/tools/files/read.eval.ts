import { defineEval } from "eve/evals";
import { includes } from "eve/evals/expect";

export default defineEval({
  description: "reads a fixture file with the Read tool",
  async test(t) {
    const turn = await t.send("Use the Read tool to read fixture/notes/greeting.txt and tell me the codeword it contains.");
    t.succeeded();
    t.calledTool("Read");
    t.check(turn.reply, includes("PLUM"));
  },
});
