-- The Studio feed lists finished runs newest first, by when they ended.
CREATE INDEX IF NOT EXISTS runs_feed ON agentsql.runs (tenant_id, ended_at DESC) WHERE ended_at IS NOT NULL;
