import { defineEval } from "eve/evals";
import { includes } from "eve/evals/expect";

export default defineEval({
  description: "retains context across two turns in one session",
  async test(t) {
    // Every t.send() starts a new session; the follow-up goes through the
    // first turn's session so it is the same conversation.
    const first = await t.send("Remember this codeword for later: TANGERINE. Just acknowledge.");
    t.succeeded();
    const second = await first.session.send("What codeword did I give you earlier? Reply with just the codeword.");
    t.succeeded();
    t.check(second.reply, includes("TANGERINE"));
  },
});
