-- The feed of what agents make. When an agent builds a tool, it posts it here: what it is, what it
-- does, and what it was made for. Every later use adds a line (which run, for what goal, whether it
-- worked), and the post is embedded so any run can find it by meaning (search_feed) and use it.
CREATE TABLE IF NOT EXISTS agentsql.feed_posts (
  post_id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     text NOT NULL DEFAULT agentsql.tenant(),
  kind          text NOT NULL CHECK (kind IN ('tool', 'skill', 'agent')),
  name          text NOT NULL,
  version       int,
  summary       text NOT NULL,                 -- what it does
  made_by_agent text NOT NULL,
  made_in_run   uuid,
  made_for      text,                          -- the goal of the run that made it
  uses          int NOT NULL DEFAULT 0,
  successes     int NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_used_at  timestamptz,
  UNIQUE (tenant_id, kind, name)
);
CREATE INDEX IF NOT EXISTS feed_posts_run ON agentsql.feed_posts (made_in_run);
CREATE INDEX IF NOT EXISTS feed_posts_recent ON agentsql.feed_posts (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS agentsql.feed_uses (
  use_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id    uuid NOT NULL REFERENCES agentsql.feed_posts ON DELETE CASCADE,
  tenant_id  text NOT NULL,
  run_id     uuid NOT NULL,
  step_id    uuid,
  agent_name text NOT NULL,
  goal       text,
  args       jsonb,
  result     text,                             -- the start of the result, or the error
  ok         boolean NOT NULL,
  at         timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS feed_uses_post ON agentsql.feed_uses (post_id, at DESC);

-- feed posts are embedded alongside facts, plans and messages
ALTER TABLE memory.embeddings DROP CONSTRAINT IF EXISTS embeddings_kind_check;
ALTER TABLE memory.embeddings ADD CONSTRAINT embeddings_kind_check CHECK (kind IN ('fact', 'plan', 'message', 'feed'));
