-- plugins/claw/migrations/V8__coder_turn_id.sql
-- The coder turn the thread last waited on (the id the session route returned
-- for claw's message). A re-attach after an approval decision filters the
-- stream by it, so a replayed earlier turn's end is not taken for the parked
-- turn's. NULL (older rows, older servers) keeps the unfiltered read.
ALTER TABLE claw.orchestrations
  ADD COLUMN IF NOT EXISTS code_turn_id text;
