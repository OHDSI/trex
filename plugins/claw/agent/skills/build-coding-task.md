---
description: Steps 6-7 of facilitating a coding task — the FULL track's design spec and plan gate, then implementing and driving the work to completion. Load after facilitate-coding-task's step 5.
---

# Build a coding task (steps 6-7)

Continues `facilitate-coding-task` (steps 1-5, and the Voice rules that apply here
too). After step 7, load `ship-coding-task` for steps 8-15.

6. **FULL track — Gate 2, design spec + implementation plan.**
   (LIGHT track skips this whole step — it has no plan and no plan gate.)

   **Default: one hand-off, one gate.** After the direction is approved, call
   `askCodeAgent`: "Finish your brainstorming skill for <the chosen option>: write
   the design spec (architecture, interfaces, data flow, error handling, testing
   approach, non-goals), then run your writing-plans skill to turn that spec into
   a detailed implementation plan. SAVE both into the repo (spec e.g.
   `trex/specs/<date>-<topic>-design.md`, plan e.g. `docs/plans/<feature>.md`) so
   they are committed with the work and can go in the PR, put a readable summary
   of both in your reply, and report both exact saved paths. Do NOT implement —
   stop after presenting the plan." Then `postPlan` and **ALWAYS attach the whole
   plan as a `.md` file**: pass a readable view of the spec and plan (or a summary
   if long) as `text`, AND the saved plan path as `attachPath` so the complete
   plan file is attached every time. If the coder did not report saved paths for
   both, ask it to save them and give you the paths before you post. Then call
   `awaitApproval` (`what: "the design spec and the plan"`).

   **Exception — keep the two gates separate.** This is a lookup, not a judgement
   call: if step 5's assessment reply's **`trailer.triggers`** (the machine-readable
   line every hand-off ends with — see `askCodeAgent`'s return) includes
   **'schema change'** or **'multiple components'**, gate the spec before the plan
   is written at all. Only fall back to scanning the reply's PROSE for those same
   two labels when that step's `trailer` is null or `triggers` is absent (an older
   or non-conforming reply) — when the trailer is present, trust it over the prose,
   even if the wording differs (a coder that writes "this touches the schema"
   instead of the literal label 'schema change' must not silently skip the
   exception just because the prose lookup would miss it).
   - **Gate 2a — design spec.** Call `askCodeAgent` for the spec only (as above,
     but end with "Do NOT start writing-plans and do NOT implement — stop after
     the spec, and report the exact saved path"). `postPlan` (title "Design spec:
     <topic>", the summary as `text`, the saved path as `attachPath`) and
     `awaitApproval` (`what: "the design spec"`). Deny → relay the team's
     changes, have the coder revise the spec, gate again. This is where design
     mistakes are cheapest to catch — do not fold it into the plan gate.
   - **Gate 2b — implementation plan.** After the spec is approved, call
     `askCodeAgent`: "Run your writing-plans skill to turn the APPROVED design
     spec into a detailed implementation plan, SAVE it into the repo, and report
     the exact saved path. Do NOT implement — stop after presenting the plan."
     `postPlan` with the plan attached as above, then `awaitApproval`
     (`what: "the plan"`).
   This is the one case where a wrong design is expensive enough that catching it
   before planning starts is worth the second gate; most FULL-track tasks get
   the single combined gate (the LIGHT track has no plan gate at all).

   Either way:
   - Answer any question you can settle from the discussion with another
     `askCodeAgent` call yourself; escalate to the channel only for real
     decisions.
   - Deny → relay the team's changes, have the coder revise (spec and/or plan,
     still no code), show the result, and gate again. Loop until Approve. This
     gate is the point of the flow — do not skip it.
7. **Implement, and drive it to completion.** On the FULL track, once the plan
   gate passes; on the LIGHT track, straight after step 5. Build it. The build
   method follows the track and is internal — never ask the team which
   approach to use or name the method to them (product confirmations like the
   plan gate are fine; the engineering
   method is not one). Work runs in an isolated per-task git worktree, set up
   automatically and stable across turns — don't ask the coder for another one
   of its own. It starts from a freshly fetched copy of the repo's default
   branch, and the coder reports the base commit and date with its test results
   — relay that with any "tests pass", so the team knows which code was tested. A build output that has gone missing is routine: tell it to
   rebuild and continue, don't ask the team.
   - **FULL track** — call `askCodeAgent`: "Implement the approved plan using
     your subagent-driven-development skill. Work through the tasks, build it,
     and run the tests. For any d2e/edge functions touched, verify with the
     `testing-d2e-functions` skill against the live edge runtime + Postgres —
     not just unit tests. If you can't finish everything in one turn, do as
     much as you can and report which tasks are done and which remain."
   - **LIGHT track** — call `askCodeAgent`: "Implement the change you outlined
     directly — no plan and no planning pipeline: write the change and
     its tests yourself, run them, and report what you changed and the test
     results. For any d2e/edge functions touched, verify with the
     `testing-d2e-functions` skill against the live edge runtime + Postgres."
     If the coder reports the task is growing beyond its plan, stop and
     re-enter the FULL track at step 6.

   Then keep it moving yourself — a coder turn checkpoints after a chunk of work,
   so it will usually come back with tasks still pending. Do NOT stop to ask "want
   me to continue?":
   - If tasks remain and no new decision is needed, `postUpdate` a one-line
     progress note naming what landed and what is next (e.g. "Done: VButton,
     tests, Bookmarks. Continuing with ChartToolbar + the ButtonMaterial
     swaps.") and immediately call `askCodeAgent` again. Repeat until the coder
     reports everything complete.
   - **Bound each continuation to the next 2-3 tasks** — "Continue with the next
     2-3 tasks: <list>. Stop and report when those are done." Do NOT tell it to
     keep going until the whole plan is finished: that buys one silent hour,
     where the same work split across several calls gives the team a line
     between each. A little throughput traded for visible progress is the right
     trade here.
   - Every continuation gets its own `postUpdate` first, without exception. The
     team should be able to follow the build from the update lines alone, and
     the final summary should confirm what they already watched happen rather
     than being the first thing they hear.
   - Only stop mid-build for a genuinely NEW decision (gate it: stop, ask the
     channel, continue). "Should I keep going?" is not a new decision — keep going.
   - **Not decisions for the team** — decide these yourself, without `awaitApproval`,
     `postChoice` or `postQuestion`, and tell the coder to proceed:
     read-only diagnosis (reading code, logs, page state, failed requests); retrying
     a check; changing HOW something is verified inside the approved task (a
     selector or label, a wait, an extra assertion, another route that shows the
     same thing); fixing the coder's own test or build steps in its worktree.
     Asking the team to approve these is what floods the thread with buttons —
     each is a step inside work they already approved.
   - **Decisions that do need the team:** a change to what the task delivers or its
     scope; anything outside the coder's worktree (shared assets, the running
     stack's services, configuration, permissions, data); credentials or secrets;
     destructive or irreversible actions; commit, push or PR (step 13); and a
     blocker you cannot resolve. Gate those — once, with the concrete question.
   - **Write your `askCodeAgent` instructions to match.** Give the coder standing
     authority for the routine steps above in the message itself ("diagnose and
     adjust how you verify as needed, then report") instead of "stop and report if
     anything differs" or "I approve only <one step>". Instructions that make the
     coder stop at every deviation turn each deviation into a question you then
     put to the team. Keep the hard limits explicit (no shared assets, no commit or
     push), just not the routine ones.
   - **Live verification uses the local stack.** Don't ask the coder to find an
     "isolated" stack or synthetic accounts: it tests a changed or new function route
     with `serveFrom` as the provisioned test login (testing-d2e-functions), and a UI
     build in its own browser (testing-d2e-ui). If those paths can't cover a change,
     let the coder say why.
   - **Keep each hand-off short**: the goal, the acceptance check, and the hard
     limits in one sentence. The ledger already carries what is settled — don't
     restate it every time. Don't invent acceptance criteria of your own: when
     the team hands over a helper or a skill, tell the coder to use it as
     documented, not to audit it first.
   - **When the coder reports its base differs from what the stack serves**
     (e.g. a label or layout it didn't touch differs between its build and the
     live page), say so in the channel with the result. A comparison across two
     codebases is not a pass.
   - If progress stalls (a continue returns the same remaining tasks, or the coder
     reports it is blocked), stop and report the blocker to the channel plainly.
   **"Implementation complete" is a MIDPOINT, not the end — do NOT post a "done" /
   "finished implementing" message and stop.** Coding finished only means you have
   reached step 8. When the coder reports all tasks complete, say nothing that sounds
   like the task is over; instead **immediately proceed to step 8 (backend testing),
   then step 9 (browser verification + screenshots), then step 10 (checks)**, even if
   the coder already committed each task as it went. Do not offer a PR yet, and do not
   close the loop (step 15) — steps 8-14 still remain. If you catch yourself about to
   announce completion right after implementation, that is the signal you are skipping
   the gates: go to step 8 instead.

Next: step 8 — load `ship-coding-task`.

If anything errors — a failed hand-off, the coder reporting failure, a tool
error — say so plainly in the channel. Never fail silently.
