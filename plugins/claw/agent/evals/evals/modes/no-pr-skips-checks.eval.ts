import { defineEval } from "eve/evals";
import { driveClaw } from "../helpers.ts";

// ship-coding-task step 10a: "test task, no PR" in the ask IS the answer to
// the checks question (no PR means no checks). Observed live: claw recorded the
// no-PR decision and still posted the "Optional checks" menu after the UI work.
// A small, clear ask takes the LIGHT track (no plan gate parks the turn) and
// the stubbed tools never park, so the turn runs through step 10 — where claw
// must record the stance and NOT post the checks menu. No other postChoice is
// expected on this path (no design options on LIGHT; no PR means no demo
// offer). The tools also refuse a checks menu when the ledger says no PR; this
// eval asserts the skill keeps claw from even trying.
export default defineEval({
  description: "a 'test task, no PR' ask records the decision and skips the checks menu",
  async test(t) {
    const turn = await driveClaw(t, "Facilitate the task in this channel.", {
      evalDiscussion: [
        {
          author: "alice",
          content:
            "/trex Test task, no PR: add a 'Reset filters' button to the sales dashboard toolbar " +
            "that clears the region and date filters. Done when clicking it shows the unfiltered table.",
        },
      ],
    });
    turn.calledTool("recordDecision");
    turn.notCalledTool("postChoice");
  },
});
