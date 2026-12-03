-- The context graph, phase 2 (docs/design/19-context-graph.md §6–7): entities are embedded by name, so that two
-- names for the same thing can be linked (same_as), and so that a question can find the entities it is about.
ALTER TABLE memory.embeddings DROP CONSTRAINT IF EXISTS embeddings_kind_check;
ALTER TABLE memory.embeddings ADD CONSTRAINT embeddings_kind_check CHECK (kind IN ('fact', 'plan', 'message', 'feed', 'entity'));

-- Two entities whose names are close in meaning, but not close enough to link on that alone: a model is asked
-- whether they are the same thing (the executor's background work), and the answer links them or not.
CREATE TABLE IF NOT EXISTS memory.entity_checks (
  check_id    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   text NOT NULL,
  a           uuid NOT NULL REFERENCES memory.nodes ON DELETE CASCADE,   -- the newer entity
  b           uuid NOT NULL REFERENCES memory.nodes ON DELETE CASCADE,   -- the one it may be
  similarity  float8 NOT NULL,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'same', 'different', 'failed')),
  reason      text,
  worker      text,
  attempts    int NOT NULL DEFAULT 0,
  lease_until timestamptz,
  cost_usd    numeric NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  decided_at  timestamptz,
  UNIQUE (a, b)
);
CREATE INDEX IF NOT EXISTS entity_checks_open ON memory.entity_checks (created_at) WHERE status IN ('pending', 'running');
