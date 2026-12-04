-- map_agent: one call that runs an agent once per item of a list. Each item is a step of the run (kind
-- 'subagent') that points at the map_agent step it belongs to, so the gate checks every item like any other
-- call: policies, approvals, budgets and grants. The model sees only the map_agent step and its combined result.
ALTER TABLE agentsql.steps ADD COLUMN IF NOT EXISTS map_step_id uuid REFERENCES agentsql.steps (step_id);
CREATE INDEX IF NOT EXISTS steps_map ON agentsql.steps (map_step_id) WHERE map_step_id IS NOT NULL;
