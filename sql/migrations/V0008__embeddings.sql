-- Vectors from an embedding model for memory facts, learned plans and conversation messages, so
-- search can match by meaning, not only by words. Executors with an embedder fill it in the
-- background; one row per item and model, so changing models embeds again without losing the old.
CREATE TABLE IF NOT EXISTS memory.embeddings (
  tenant_id  text NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('fact', 'plan', 'message')),
  ref_id     uuid NOT NULL,
  model      text NOT NULL,
  dims       int NOT NULL,
  embedding  float8[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, ref_id, model)
);
CREATE INDEX IF NOT EXISTS embeddings_lookup ON memory.embeddings (tenant_id, kind, model);
