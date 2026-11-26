-- Reviewing finished runs for reuse: after a run succeeds, the executor asks the agent's model whether
-- something in it is worth keeping for next time (a tool, a skill or an agent) and, if so, makes it and
-- posts it to the feed. One review per run.
CREATE TABLE IF NOT EXISTS agentsql.reuse_reviews (
  run_id      uuid PRIMARY KEY REFERENCES agentsql.runs ON DELETE CASCADE,
  tenant_id   text NOT NULL,
  agent_name  text NOT NULL,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'made', 'nothing', 'failed')),
  attempts    int NOT NULL DEFAULT 0,
  worker      text,
  lease_until timestamptz,
  decision    jsonb,                     -- what the model decided, and why
  made        jsonb,                     -- what was made (name, version)
  error       text,                      -- why it couldn't be made, or why the review failed
  cost_usd    numeric NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS reuse_reviews_ready ON agentsql.reuse_reviews (status, created_at);

ALTER TABLE agentsql.feed_posts ADD COLUMN IF NOT EXISTS made_after_run boolean NOT NULL DEFAULT false;
