-- Tools an agent built for itself (agent option build_tools): which agent, and in which run. Such a
-- tool belongs to that agent: it is available to it alongside its attached tools.
ALTER TABLE agentsql.tools ADD COLUMN IF NOT EXISTS built_by_agent text;
ALTER TABLE agentsql.tools ADD COLUMN IF NOT EXISTS built_in_run uuid;
CREATE INDEX IF NOT EXISTS tools_built_by ON agentsql.tools (tenant_id, built_by_agent) WHERE built_by_agent IS NOT NULL AND is_current;
