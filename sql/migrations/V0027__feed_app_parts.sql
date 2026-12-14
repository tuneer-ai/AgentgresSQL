-- The feed shows everything agents make: apps and their parts (records, actions, screens, automations, connectors) as
-- well as tools, skills and agents. Only tools, skills and agents are offered to other runs by search_feed.
ALTER TABLE agentsql.feed_posts DROP CONSTRAINT IF EXISTS feed_posts_kind_check;
ALTER TABLE agentsql.feed_posts ADD CONSTRAINT feed_posts_kind_check
  CHECK (kind IN ('tool', 'skill', 'agent', 'app', 'entity', 'action', 'surface', 'automation', 'connector'));

-- what agents made before now, so the feed shows it without waiting for a new version
INSERT INTO agentsql.feed_posts (tenant_id, kind, name, version, summary, made_by_agent, made_in_run, made_for)
SELECT x.tenant_id, x.kind, x.name, x.version, x.summary, x.made_by_agent, x.made_in_run,
       left(CASE WHEN jsonb_typeof(r.input) = 'string' THEN r.input #>> '{}' ELSE r.input::text END, 1000)
FROM (
  SELECT tenant_id, 'app' AS kind, name, version, coalesce(description, title, name) AS summary, made_by_agent, made_in_run
    FROM agentsql.apps WHERE kind = 'generated' AND is_current AND made_by_agent IS NOT NULL
  UNION ALL SELECT tenant_id, 'entity', name, version, description, made_by_agent, made_in_run
    FROM agentsql.entities WHERE is_current AND made_by_agent IS NOT NULL
  UNION ALL SELECT tenant_id, 'surface', name, version, description, made_by_agent, made_in_run
    FROM agentsql.surfaces WHERE is_current AND made_by_agent IS NOT NULL
  UNION ALL SELECT tenant_id, 'automation', name, version, description, made_by_agent, made_in_run
    FROM agentsql.automations WHERE is_current AND made_by_agent IS NOT NULL
  UNION ALL SELECT tenant_id, CASE kind WHEN 'entity' THEN 'action' ELSE 'connector' END, name, version, coalesce(description, name), built_by_agent, built_in_run
    FROM agentsql.tools WHERE is_current AND built_by_agent IS NOT NULL AND (kind = 'entity' OR app)
) x LEFT JOIN agentsql.runs r ON r.run_id = x.made_in_run
ON CONFLICT (tenant_id, kind, name) DO NOTHING;
