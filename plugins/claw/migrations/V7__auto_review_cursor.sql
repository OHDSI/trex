-- plugins/claw/migrations/V7__auto_review_cursor.sql
-- The newest coder auto-review the thread has been told about. askCodeAgent
-- and resolveCoderApproval list the reviews after it and advance it, so a
-- review made while a turn was parked on a gate is reported once, after the
-- turn resumes, instead of being lost.
ALTER TABLE claw.orchestrations
  ADD COLUMN IF NOT EXISTS auto_review_since timestamptz;
