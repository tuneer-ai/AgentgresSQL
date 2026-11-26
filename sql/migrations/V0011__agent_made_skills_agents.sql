-- Skills and agents that agents make (built-ins write_skill and create_agent), like the tools they
-- build: marked with the agent and run that made them, and posted to the feed.
ALTER TABLE agentsql.skills ADD COLUMN IF NOT EXISTS built_by_agent text;
ALTER TABLE agentsql.skills ADD COLUMN IF NOT EXISTS built_in_run uuid;
ALTER TABLE agentsql.agents ADD COLUMN IF NOT EXISTS built_by_agent text;
ALTER TABLE agentsql.agents ADD COLUMN IF NOT EXISTS built_in_run uuid;
CREATE INDEX IF NOT EXISTS skills_built_by ON agentsql.skills (tenant_id, built_by_agent) WHERE built_by_agent IS NOT NULL;
CREATE INDEX IF NOT EXISTS agents_built_by ON agentsql.agents (tenant_id, built_by_agent) WHERE built_by_agent IS NOT NULL;
