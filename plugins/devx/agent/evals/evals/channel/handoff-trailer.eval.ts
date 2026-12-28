import { defineEval } from "eve/evals";
import { satisfies } from "eve/evals/expect";
import { HANDOFF_ATTRS, parseHandoff, sendAsChannel } from "./helpers";

// claw reads the coder's facts (saved path, test result, blocker) from the
// <handoff .../> line the channel profile's <reply_contract> requires at the
// end of every reply. A reply without one parseable trailer makes claw fall
// back to guessing from prose, so this is the contract's smoke test: one small,
// read-only step, and the reply must end with a trailer claw's parser accepts.
export default defineEval({
  description: "a channel-profile reply ends with a parseable handoff trailer",
  async test(t) {
    const turn = await sendAsChannel(
      t,
      "Step: investigate. Read fixture/src/math.ts and report which functions it exports and what each computes. Do not change any files.",
    );
    turn.succeeded();
    turn.notCalledTool("Write");
    turn.notCalledTool("Edit");
    turn.notCalledTool("ApplyPatch");
    const handoff = parseHandoff(turn.reply);
    t.check(handoff, satisfies((h) => h !== null, "reply ends with a <handoff .../> trailer"));
    t.check(
      handoff?.body ?? "",
      satisfies((b) => /\badd\b/.test(String(b)) && /\bmultiply\b/.test(String(b)), "the prose before the trailer carries the answer"),
    );
    t.check(
      handoff,
      satisfies((h) => HANDOFF_ATTRS.every((a) => a in ((h as { attrs: Record<string, string> } | null)?.attrs ?? {})), "the trailer carries every contract attribute"),
    ).soft();
  },
});
