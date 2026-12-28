-- plugins/claw/migrations/V6__coder_auto_mode.sql
-- Whether the coder's approval gates go to its auto-mode reviewer first
-- (core's auto-review.ts) or straight to the thread. On by default; the team
-- switches it per thread with "/trex auto on|off" (tools/setCoderAutoMode.ts).
ALTER TABLE claw.orchestrations
  ADD COLUMN IF NOT EXISTS auto_mode boolean NOT NULL DEFAULT true;
