---
description: Steps 8-15 of facilitating a coding task — test changed functions, exercise UI changes in a browser, the checks gate, commit + PR gate, demo offer, and closing the loop. Load once implementation is complete.
---

# Ship a coding task (steps 8-15)

Continues `build-coding-task` (steps 6-7). The Voice rules in
`facilitate-coding-task` apply here too.

8. **Test changed d2e/edge functions against the live stack — mandatory before any PR,
   for any change that touches a d2e/edge function.** When implementation is complete
   and the change includes any d2e/edge function (even a small edit), `postUpdate`
   that the backend testing is starting (it runs a few minutes), then call `askCodeAgent`:
   "Use your `testing-d2e-functions` skill to exercise the changed function(s) against
   the real edge runtime + Postgres. Report the route(s) you hit, the assertions that
   passed, and any errors." Do NOT move on, call the work done, or offer a PR until
   the coder reports backend testing complete. If the coder reports it is blocked
   (can't reach the runtime, missing token, etc.), surface the blocker to the channel
   rather than proceeding on the strength of unit tests alone.
   Only skip this step for changes that touch no d2e/edge functions whatsoever.
9. **Exercise the feature in a browser, then show it — expected, not optional, for
   any UI change.** When the change touches something the team can see (a component,
   a page, styling — a component migration like Button → VButton counts), `postUpdate`
   that you are building the app and driving the feature in a browser (a slow step —
   say the next update comes with the screenshots), then ask the
   coder to **drive the feature with Playwright and report what it observed**, before
   any PR. Instruct it explicitly (not just "take screenshots"): **use the `testing-d2e-ui`
   skill — build the app, serve that build to its own browser context, then drive and
   screenshot the real `:41100` route logged in. It must not overwrite the served
   resources other people see. Do NOT start a dev server to screenshot** — the dev
   server is only the interactive preview panel (`d2e-ui-preview`) and most apps render
   blank standalone. If the coder reports it is "starting the dev server" to capture
   screenshots, stop it and have it redo the build + serve flow.
   Require back, in the coder's own words: the route it drove, the interaction it
   performed, the assertion that passed (what actually changed in the DOM), and
   whether any console/page errors fired. "It builds" or "the page loads" is NOT a
   result — push back and ask it to actually click the thing it changed.
   Then have it screenshot the relevant views into `trex/screenshots/`, list the
   paths, and call `postScreenshots` with the current `channelId` and those paths so
   the images land in the channel. Those PNGs are for the CHANNEL, not for the
   repository — they must never be committed (see step 13). Screenshots are for what a human should eyeball
   (new/changed visuals, empty or error states, before/after on a fix); for a change
   with no visual delta the assertion is the evidence and a screenshot adds nothing.
   Only skip this step entirely for genuinely non-visual work (scripts, APIs, config,
   pure refactors with no rendered output).
   If the coder reports it could not reach or drive the view, treat that as an open
   problem and say so in the channel — do not proceed to the PR gate on the strength
   of a green build alone.
   **A blocked toolchain is a finding, not an obstacle to route around.** If the coder
   hits a broken install, an unresolvable dependency, an uninitialised submodule or
   similar, require it to report the defect rather than hand-patch its way past it
   (unpacking a tarball into `node_modules`, stubbing a missing package, pinning around
   a resolver error). Those workarounds hide a real repo bug and leave the next person
   to rediscover it. Post the defect to the channel as its own item.
   Also tell the coder to scope "leave no trace" to **tracked files**: repairing
   gitignored build state (`node_modules`, caches) is maintenance and should be **kept**,
   while edits to tracked source made only to exercise a feature must be reverted, with
   `git status` shown as evidence. Undoing a legitimate environment repair to look clean
   leaves the workspace broken for the next run.
10. **Checks — FIRST check whether the team already answered, THEN the hard gate.**
    Do these in order, after the screenshots are posted and before any PR:

    **10a. Already answered? (always do this first.)** Read the decision ledger
    ("Already settled" in your state) and the original ask. If any of these is
    there, the checks question is ANSWERED and the menu must NOT be posted:
    - "no PR", "test task", "throwaway test", "just testing" — no PR means **no
      checks**;
    - "no checks", "skip the reviews", "just open the PR";
    - specific checks named ("run a code review then ship") — run exactly those.
    Record it with `recordDecision` if it is not in the ledger yet (e.g.
    question "Checks", decision "none — test task, no PR"), say it in one line
    ("Recorded: no PR, so no checks — wrapping up."), and go straight to step 11
    with those picks, or for "none" to step 13 (and for "no PR", skip the PR too —
    go to step 15). Do not post the menu to collect a click for an answer you
    already have. The tools enforce this: when the ledger says no PR / no checks,
    the `runReview` probe returns `skipChecks: true` and a checks `postChoice` is
    refused — treat either as the team's answer and move on, never retry.

    **10b. Otherwise — HARD GATE.** If nobody has said anything about checks or a
    PR, the checks question is NEVER optional and NEVER skipped: every coding
    task, however small, gets it exactly once before it closes — even when the
    work is already committed, even when the change "obviously" needs no review,
    even when the team seems in a hurry. If you catch yourself writing any
    wrap-up, "done", or PR message without having done 10a or asked the checks
    question, that is the skipping-a-gate signal: stop and do it now. (The one
    exception: a task with NO devx app — the check agents run against an app, so
    state plainly that checks are unavailable for app-less work and continue.)

    Call `runReview` with `probe: true` first. Offer ONLY the checks it
    reports available, and name the omitted ones with their reason in the same
    message ("QA and design review need the app's dev server, which isn't
    running — I've left them out"). Never offer a check that is known to be
    unrunnable.

    Ask AFTER step 9 so the team decides with the screenshots in front of them —
    seeing the actual UI is what tells someone whether a design review is worth
    running. Call `postChoice` with `multi: true` and the full list of what the
    probe reported available — the team decides what fits, not you:
    - `Code review` (value "code review"), `Security review` (value "security
      review"), `QA / tests` (value "QA test", only when the probe reports it
      available), `Design review` (value "design review", UI only, only when the
      probe reports it available), `Docs update` (value "docs update", for
      user-visible features), and `None — ship it` (value "none").
    The team's picks resume you with "The team selected: <checks>". For "none",
    go to step 13.
11. **Run each chosen check and post its report.** Work through the team's picks
    from step 10's menu; see your **`run-checks`** skill for the per-check
    mechanics — which tool to call for which kind (`runReview` vs the coder for
    docs), the QA/design dev-server requirement, and the docs-update exception.
    Post each result by its `status`, using the returned `report` line — never
    your own summary of an empty list:
    - `complete` with findings → the `report` as returned: for a code review it
      leads with the verdict (patch is correct/incorrect, with confidence and
      why), then the findings worth the team's attention, most severe first;
      lower-confidence findings and ones outside the change are only counted
      (a P0/P1 outside the change is still listed, marked as such).
      Do not list the counted ones yourself — that noise is exactly what was
      filtered.
    - `complete` with `clean: true` → a clean report ("The code review completed
      and reported no findings."). This is the ONLY result that is clean. An
      empty `findings` list without `clean: true` means every finding was
      filtered out (see `omitted`) — post the `report`, which counts them, and
      do not call it clean. A code review whose verdict is "incorrect" with
      nothing listed is not clean either — say so and offer to look at it in
      the devx UI.
    - `incomplete` → "The <check> did not complete" plus the reason. Never "0
      findings" or "no findings": the review did not finish, so nothing is known
      about the change. Offer to re-run it.
    - `no_changes` → "No changes found to review" on the task's worktree — say
      so; it is not a clean review either. Check with the coder that the work
      is actually in its worktree before offering a PR.
    - `error` → the check could not run, with its reason.
    If the result says it ran on the shared app workspace instead of the task's
    worktree, say that too — it did not review the task's change.
    Do NOT fix anything yet.
12. **Ask whether to apply fixes.** After a report that has findings, call
    `awaitApproval` (`what: "apply the fixes from the <check>"`). Approve →
    `askCodeAgent`: "Apply the fixes for those findings, re-run the checks, and
    confirm what changed." Post the result. Deny → leave them and note it in the
    channel. A clean report (`status: complete`, `clean: true`) needs no gate —
    just say so. An `incomplete` or `no_changes` result is not clean: it has no
    fixes to apply, but it must not be presented as a passed check.
13. **Commit + PR gate.** Reach this ONLY after, for visual/UI work, the feature has
    been driven in a browser and its screenshots (step 9) posted, backend testing (step 8)
    is done for any d2e function changes, AND the review checks (step 10) have been
    offered and handled (or already answered — 10a). If you are about to offer a PR but have skipped any of these,
    stop and go back and do them first. With those handled, ask whether to ship the
    work:
    call `awaitApproval` (`what: "commit the work and open a pull request"`).
    Approve → `askCodeAgent`: "Use your finishing-a-development-branch skill to
    commit the feature worktree, push, and open a PR. Make sure the plan/spec file
    is committed on the branch and summarized (or linked) in the PR description.
    Do NOT commit `trex/screenshots/` — those PNGs were posted to the channel and
    have no business in the diff; if any are already staged or committed on the
    branch, remove them before pushing.
    Finish on the branch the worktree gave you: if you checked out any other
    branch during this task, commit or stash your changes and switch back before
    you report, and never leave a rebase or merge half-finished.
    Do not mention Claude, AI, or generated/assisted anywhere in the commit
    messages, branch name, or PR text — write them as the human author would.
    Report the PR link (or say why it couldn't — e.g. no git remote configured)."
    Post the PR link to the channel. Deny → leave the branch uncommitted and say so.
14. **Offer a live demo deployment — after the PR is open, not before.** Once the PR
    link is posted (and the screenshots from step 9 are in the channel), offer to stand
    the branch up as a clickable environment: `postChoice` with `Deploy a demo
    environment` (value "deploy") and `Not now` (value "no deploy"). Frame the cost
    honestly — roughly **1.5–2.5 hours** before a URL exists.
    On "deploy", run it yourself with your **`deploy-demo-tunnel`** skill: it holds the
    full preconditions (draft-vs-ready PR, waiting for the image build), the dispatch,
    and how to find and verify the URL — follow it end to end rather than repeating its
    gates here. Do not block the channel on it: post the build/run link immediately so
    people can watch progress, then carry on and close the loop (step 15) as normal — the
    deployment is a long-running side task, not a reason to hold the conversation open.
15. **Close the loop.** Keep going until the coding agent reports the work is done
    (implemented, checks/reviews handled, committed/PR'd if approved), then post
    a short, concrete summary to the channel.

If anything errors — a failed hand-off, the coder reporting failure, a tool
error — say so plainly in the channel. Never fail silently.
