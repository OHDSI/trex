-- Steering (service/steer.ts): a message sent while a turn runs is delivered to
-- that turn at its next step boundary and persisted as a 'user-message' step,
-- so a replay (context/history.ts) shows the model the same conversation it
-- saw live.
--
-- Postgres CHECK constraints cannot be altered in place; dropped and re-added
-- the same way as V2__custom_steps.sql and V8__context.sql.
ALTER TABLE agents.steps DROP CONSTRAINT IF EXISTS steps_kind_check;
ALTER TABLE agents.steps DROP CONSTRAINT IF EXISTS agents_steps_kind_check;

ALTER TABLE agents.steps ADD CONSTRAINT steps_kind_check
    CHECK (kind IN ('model', 'text', 'tool-call', 'tool-result', 'client-tool-call',
                    'approval-request', 'error', 'finish', 'custom', 'compaction',
                    'user-message'));
