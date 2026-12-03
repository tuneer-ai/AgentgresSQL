-- Personal and shared memory (docs/design/07-memory.md §8b, 19-context-graph.md §11). A fact or a graph edge with an
-- owner is that person's alone (what they said about themselves, what was noticed in their conversations); without
-- one it is shared by everyone who uses the scope's agents, as before.
ALTER TABLE memory.facts ADD COLUMN IF NOT EXISTS owner text;
ALTER TABLE memory.edges ADD COLUMN IF NOT EXISTS owner text;

-- a fact supersedes another only for the same owner: someone's note never replaces the shared fact
DROP INDEX IF EXISTS memory.facts_key;
CREATE INDEX facts_key ON memory.facts (tenant_id, scope, (coalesce(owner, '')), memory.entity_key(subject), memory.entity_key(predicate))
  WHERE valid_to IS NULL;
CREATE INDEX IF NOT EXISTS facts_owner ON memory.facts (tenant_id, owner) WHERE owner IS NOT NULL AND valid_to IS NULL;

-- one current edge per relation and owner
DROP INDEX IF EXISTS memory.edges_current;
CREATE UNIQUE INDEX edges_current ON memory.edges (tenant_id, src, rel, dst, (coalesce(owner, ''))) WHERE valid_to IS NULL;
CREATE INDEX IF NOT EXISTS edges_owner ON memory.edges (tenant_id, owner) WHERE owner IS NOT NULL;

-- What background extraction noticed in someone's run was recorded as shared, so a question from anyone could be
-- answered with what was said in a private conversation. It belongs to the person whose run it read.
UPDATE memory.edges e SET owner = r.invoker
  FROM agentsql.runs r
 WHERE r.run_id = e.source_run_id AND e.owner IS NULL AND e.props->>'method' = 'extraction';
