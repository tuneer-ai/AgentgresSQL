-- Semantic search over memory: what executors embed, how they store it, and nearest-neighbour search.
-- With pgvector installed, vectors are also kept as the vector type and compared in C; without it
-- the same search runs in plain SQL. Nothing here needs pgvector.

-- pgvector: create the extension if the server offers it (and we may), then keep a vector copy.
DO $$
DECLARE s text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector')
     AND EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
    BEGIN CREATE EXTENSION IF NOT EXISTS vector;
    EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'pgvector is available but could not be created (%); semantic search runs in plain SQL', SQLERRM;
    END;
  END IF;
  SELECT n.nspname INTO s FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'vector';
  IF s IS NOT NULL AND NOT EXISTS (SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'memory' AND table_name = 'embeddings' AND column_name = 'vec') THEN
    EXECUTE format('ALTER TABLE memory.embeddings ADD COLUMN vec %I.vector GENERATED ALWAYS AS (embedding::%I.vector) STORED', s, s);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION memory.pgvector() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'memory' AND table_name = 'embeddings' AND column_name = 'vec')
$$;

-- What an item is embedded as: a fact as one sentence, a plan by its goal, a message by its text
-- (a feed post by agentsql.feed_text).
CREATE OR REPLACE FUNCTION memory.fact_text(f memory.facts) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT f.subject || ' ' || replace(f.predicate, '_', ' ') || ' ' || (f.object #>> '{}')
$$;

-- Items without a vector from this model, newest first (executors only).
CREATE OR REPLACE FUNCTION memory.embedding_backlog(p_model text, p_limit int DEFAULT 32)
RETURNS TABLE (kind text, ref_id uuid, content text) LANGUAGE plpgsql STABLE AS $$
#variable_conflict use_column
BEGIN
  PERFORM agentsql.require_unasserted('embedding_backlog');
  RETURN QUERY
    (SELECT 'fact'::text, f.fact_id, memory.fact_text(f) FROM memory.facts f
      WHERE f.valid_to IS NULL AND NOT EXISTS (SELECT 1 FROM memory.embeddings e WHERE e.kind = 'fact' AND e.ref_id = f.fact_id AND e.model = p_model)
      ORDER BY f.created_at DESC LIMIT p_limit)
    UNION ALL
    (SELECT 'plan'::text, p.plan_id, coalesce(p.title || ': ', '') || p.goal_text FROM memory.plans p
      WHERE p.status <> 'retired' AND NOT EXISTS (SELECT 1 FROM memory.embeddings e WHERE e.kind = 'plan' AND e.ref_id = p.plan_id AND e.model = p_model)
      ORDER BY p.created_at DESC LIMIT p_limit)
    UNION ALL
    (SELECT 'message'::text, m.message_id, left(m.content, 4000) FROM agentsql.messages m
      WHERE m.role IN ('user', 'agent') AND btrim(m.content) <> ''
        AND NOT EXISTS (SELECT 1 FROM memory.embeddings e WHERE e.kind = 'message' AND e.ref_id = m.message_id AND e.model = p_model)
      ORDER BY m.created_at DESC LIMIT p_limit)
    UNION ALL
    (SELECT 'feed'::text, f.post_id, agentsql.feed_text(f) FROM agentsql.feed_posts f
      WHERE NOT EXISTS (SELECT 1 FROM memory.embeddings e WHERE e.kind = 'feed' AND e.ref_id = f.post_id AND e.model = p_model)
      ORDER BY f.updated_at DESC LIMIT p_limit)
    UNION ALL
    -- the context graph's entities, by name (resolution links two names for one thing: memory.resolve_entity)
    (SELECT 'entity'::text, n.node_id, n.name FROM memory.nodes n
      WHERE n.kind = 'entity' AND NOT EXISTS (SELECT 1 FROM memory.embeddings e WHERE e.kind = 'entity' AND e.ref_id = n.node_id AND e.model = p_model)
      ORDER BY n.created_at DESC LIMIT p_limit);
END $$;

-- Store vectors (executors only). The tenant comes from the item itself, never from the caller.
-- items: [{kind, ref_id, embedding: [..]}]. Items deleted meanwhile are skipped. Returns how many were stored.
CREATE OR REPLACE FUNCTION memory.store_embeddings(p_model text, p_items jsonb) RETURNS int LANGUAGE plpgsql AS $$
DECLARE n int; ents uuid[];
BEGIN
  PERFORM agentsql.require_unasserted('store_embeddings');
  WITH items AS (
    SELECT i->>'kind' AS kind, (i->>'ref_id')::uuid AS ref_id,
           ARRAY(SELECT x::float8 FROM jsonb_array_elements_text(i->'embedding') x) AS v
    FROM jsonb_array_elements(p_items) i),
  owned AS (
    SELECT i.kind, i.ref_id, i.v, coalesce(f.tenant_id, p.tenant_id, m.tenant_id, fp.tenant_id, gn.tenant_id) AS tenant_id
    FROM items i
    LEFT JOIN memory.facts f ON i.kind = 'fact' AND f.fact_id = i.ref_id
    LEFT JOIN memory.plans p ON i.kind = 'plan' AND p.plan_id = i.ref_id
    LEFT JOIN agentsql.messages m ON i.kind = 'message' AND m.message_id = i.ref_id
    LEFT JOIN agentsql.feed_posts fp ON i.kind = 'feed' AND fp.post_id = i.ref_id
    LEFT JOIN memory.nodes gn ON i.kind = 'entity' AND gn.node_id = i.ref_id AND gn.kind = 'entity'),
  ins AS (
    INSERT INTO memory.embeddings (tenant_id, kind, ref_id, model, dims, embedding)
    SELECT o.tenant_id, o.kind, o.ref_id, p_model, cardinality(o.v), o.v FROM owned o
    WHERE o.tenant_id IS NOT NULL AND cardinality(o.v) > 0
    ON CONFLICT (kind, ref_id, model) DO NOTHING RETURNING kind, ref_id)
  SELECT count(*), array_agg(ref_id) FILTER (WHERE kind = 'entity') INTO n, ents FROM ins;
  -- a newly embedded entity is compared with the others right away (memory.resolve_entity, in the context graph)
  IF ents IS NOT NULL AND to_regprocedure('memory.resolve_entity(uuid,text)') IS NOT NULL THEN
    PERFORM memory.resolve_entity(e, p_model) FROM unnest(ents) e;
  END IF;
  RETURN n;
END $$;

-- The k items of a kind most similar in meaning to a query vector from the same model, at least
-- p_min similar (cosine; executors store unit vectors). Another tenant's only for executors.
CREATE OR REPLACE FUNCTION memory.nearest(p_tenant text, p_kind text, p_model text, p_query float8[], p_k int DEFAULT 10, p_min float8 DEFAULT 0)
RETURNS TABLE (ref_id uuid, similarity float8) LANGUAGE plpgsql STABLE AS $$
#variable_conflict use_column
DECLARE vt text;
BEGIN
  IF p_query IS NULL OR p_model IS NULL THEN RETURN; END IF;
  IF p_tenant IS DISTINCT FROM agentsql.tenant() THEN PERFORM agentsql.require_unasserted('nearest in another tenant'); END IF;
  IF memory.pgvector() THEN   -- compared in C by pgvector
    SELECT format('%I.vector', n.nspname) INTO vt FROM pg_extension x JOIN pg_namespace n ON n.oid = x.extnamespace WHERE x.extname = 'vector';
    RETURN QUERY EXECUTE format(
      'SELECT q.ref_id, q.sim FROM (SELECT e.ref_id, 1 - (e.vec <=> $4::%s) AS sim FROM memory.embeddings e
         WHERE e.tenant_id = $1 AND e.kind = $2 AND e.model = $3 AND e.dims = cardinality($4)
         ORDER BY e.vec <=> $4::%s LIMIT $5) q WHERE q.sim >= $6', vt, vt)
      USING p_tenant, p_kind, p_model, p_query, greatest(p_k, 1), p_min;
  ELSE
    RETURN QUERY SELECT q.ref_id, q.sim FROM (SELECT e.ref_id, memory.cosine(e.embedding, p_query) AS sim FROM memory.embeddings e
      WHERE e.tenant_id = p_tenant AND e.kind = p_kind AND e.model = p_model AND e.dims = cardinality(p_query)
      ORDER BY 2 DESC LIMIT greatest(p_k, 1)) q WHERE q.sim >= p_min;
  END IF;
END $$;

-- How similar a plan's goal is to a goal (memory.match_plan, Atlas's recall): by meaning when both have vectors from the same model, else by words.
CREATE OR REPLACE FUNCTION memory.goal_similarity(p memory.plans, p_words float8[], p_meaning float8[], p_model text) RETURNS float8 LANGUAGE sql STABLE AS $$
  SELECT coalesce(
    (SELECT memory.cosine(x.embedding, p_meaning) FROM memory.embeddings x
      WHERE p_meaning IS NOT NULL AND x.kind = 'plan' AND x.ref_id = p.plan_id AND x.model = p_model AND x.dims = cardinality(p_meaning)),
    memory.cosine(p.goal_embedding, p_words))
$$;

-- A deleted fact, plan or message takes its vectors with it.
CREATE OR REPLACE FUNCTION memory.drop_embeddings() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM memory.embeddings e WHERE e.kind = TG_ARGV[0] AND e.ref_id = (to_jsonb(OLD) ->> TG_ARGV[1])::uuid;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS facts_drop_embeddings ON memory.facts;
CREATE TRIGGER facts_drop_embeddings AFTER DELETE ON memory.facts FOR EACH ROW EXECUTE FUNCTION memory.drop_embeddings('fact', 'fact_id');
DROP TRIGGER IF EXISTS plans_drop_embeddings ON memory.plans;
CREATE TRIGGER plans_drop_embeddings AFTER DELETE ON memory.plans FOR EACH ROW EXECUTE FUNCTION memory.drop_embeddings('plan', 'plan_id');
DROP TRIGGER IF EXISTS messages_drop_embeddings ON agentsql.messages;
CREATE TRIGGER messages_drop_embeddings AFTER DELETE ON agentsql.messages FOR EACH ROW EXECUTE FUNCTION memory.drop_embeddings('message', 'message_id');

-- How far embedding has got, per model (for status pages and the CLI).
CREATE OR REPLACE FUNCTION memory.embedding_status() RETURNS TABLE (model text, kind text, items bigint, dims int) LANGUAGE sql STABLE AS $$
  SELECT e.model, e.kind, count(*), max(e.dims) FROM memory.embeddings e WHERE e.tenant_id = agentsql.tenant() GROUP BY 1, 2 ORDER BY 1, 2
$$;
