ALTER TABLE devx.agent_model_selection
  DROP CONSTRAINT IF EXISTS agent_model_selection_agent_check;
ALTER TABLE devx.agent_model_selection ADD CONSTRAINT agent_model_selection_agent_check
  CHECK (agent IN ('devx', 'claw', 'd2esupport', 'triage'));
