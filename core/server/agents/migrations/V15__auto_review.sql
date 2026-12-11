-- Auto mode: an approval gate that would wait for a human is first put to a
-- reviewer model (service/auto-review.ts). 'ask' (the default, so every
-- existing session keeps waiting for a human) or 'auto'.
ALTER TABLE agents.sessions
    ADD COLUMN IF NOT EXISTS approval_mode VARCHAR(10) NOT NULL DEFAULT 'ask'
        CHECK (approval_mode IN ('ask', 'auto'));

-- Who decided an approval: 'human' (the gate was answered) or 'auto-review'
-- (the reviewer allowed or blocked it without asking). `review` keeps the
-- reviewer's risk, authorization and reason for the audit trail.
ALTER TABLE agents.approvals
    ADD COLUMN IF NOT EXISTS decided_by VARCHAR(20) NOT NULL DEFAULT 'human'
        CHECK (decided_by IN ('human', 'auto-review'));
ALTER TABLE agents.approvals
    ADD COLUMN IF NOT EXISTS review JSONB;
