-- The context graph, phase 3 (docs/design/19-context-graph.md §8–9): background extraction. After a run of an agent
-- with the option graph_extraction succeeds, a cheap model reads what the run saw and made (its goal, tool results,
-- answers, files) and proposes the entities they mention and the relations between them. One job per run.
CREATE TABLE IF NOT EXISTS memory.graph_extractions (
  extraction_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     text NOT NULL,
  run_id        uuid NOT NULL UNIQUE,
  scope         text,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed')),
  attempts      int NOT NULL DEFAULT 0,
  worker        text,
  lease_until   timestamptz,
  sources       jsonb NOT NULL DEFAULT '{}',   -- the labels the model was shown (S3, F1, goal) and the nodes they stand for
  found         jsonb,                          -- what was added: entities, mentions, relations, skipped
  error         text,
  cost_usd      numeric NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);
CREATE INDEX IF NOT EXISTS graph_extractions_open ON memory.graph_extractions (status, created_at) WHERE status IN ('pending', 'running');
CREATE INDEX IF NOT EXISTS edges_method ON memory.edges ((props->>'method')) WHERE props ? 'method';
