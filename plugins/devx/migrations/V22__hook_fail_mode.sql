-- Per-hook failure mode. 'open' (the existing behaviour) lets a tool call
-- proceed when its PreToolUse hook errors, times out or cannot run; 'closed'
-- blocks it, for hooks an operator relies on as a guard.
ALTER TABLE devx.hooks
    ADD COLUMN IF NOT EXISTS fail VARCHAR(10) NOT NULL DEFAULT 'open'
        CHECK (fail IN ('open', 'closed'));
