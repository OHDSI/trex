-- A code review now ends with an overall verdict (Codex's rubric): whether the
-- change is correct, how confident the reviewer is, and why. It is what a team
-- reading the review in a shared thread decides "ship / don't ship" on, so it
-- is stored next to the findings and returned on reload. NULL for review kinds
-- that give no verdict and for every row written before this column existed.
ALTER TABLE devx.agent_results
    ADD COLUMN IF NOT EXISTS overall JSONB;
