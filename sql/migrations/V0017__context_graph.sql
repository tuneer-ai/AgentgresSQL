-- The context graph (docs/design/19-context-graph.md): nodes for the things AgentSQL records (threads, runs, steps,
-- tools, skills, agents, files, facts) and the entities facts are about, and edges between them, each with the run
-- and step that made it and the time it held. Nodes refer to existing rows; the graph adds identity and links.
-- An entity's key: its name in lower case, punctuation and spacing collapsed ("Billing  Service" = "billing service").
-- Facts match subjects by it too (a newer value for the same subject supersedes, however it was written).
CREATE OR REPLACE FUNCTION memory.entity_key(p text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT btrim(regexp_replace(lower(coalesce(p, '')), '[^[:alnum:]]+', ' ', 'g'))
$$;
CREATE INDEX IF NOT EXISTS facts_key ON memory.facts (tenant_id, scope, memory.entity_key(subject), memory.entity_key(predicate)) WHERE valid_to IS NULL;

CREATE TABLE IF NOT EXISTS memory.nodes (
  node_id    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  text NOT NULL DEFAULT agentsql.tenant(),
  kind       text NOT NULL CHECK (kind IN ('thread','run','step','tool','skill','agent','file','fact','entity','decision')),
  ref        text NOT NULL,          -- the row it stands for: a run_id, a step_id, a tool name, workspace:path, an entity key
  name       text NOT NULL,
  aliases    text[] NOT NULL DEFAULT '{}',
  props      jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, kind, ref)
);
CREATE INDEX IF NOT EXISTS nodes_name ON memory.nodes (tenant_id, lower(name));

CREATE TABLE IF NOT EXISTS memory.edges (
  edge_id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      text NOT NULL DEFAULT agentsql.tenant(),
  src            uuid NOT NULL REFERENCES memory.nodes ON DELETE CASCADE,
  dst            uuid NOT NULL REFERENCES memory.nodes ON DELETE CASCADE,
  rel            text NOT NULL,
  props          jsonb NOT NULL DEFAULT '{}',
  confidence     numeric NOT NULL DEFAULT 1,
  source_run_id  uuid,
  source_step_id uuid,
  valid_from     timestamptz NOT NULL DEFAULT clock_timestamp(),
  valid_to       timestamptz
);
-- one current edge of a kind between two nodes; closed ones are history
CREATE UNIQUE INDEX IF NOT EXISTS edges_current ON memory.edges (tenant_id, src, rel, dst) WHERE valid_to IS NULL;
CREATE INDEX IF NOT EXISTS edges_src ON memory.edges (src);
CREATE INDEX IF NOT EXISTS edges_dst ON memory.edges (dst);
CREATE INDEX IF NOT EXISTS edges_fact ON memory.edges ((props->>'fact_id')) WHERE props ? 'fact_id';
