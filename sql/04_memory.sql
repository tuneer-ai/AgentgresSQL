-- Learning memory (Phase 1 basic): events-first extraction of plans from finished runs,
-- identical (normalized-goal hash) and closest (embedding cosine) matching, outcome scoring.
-- Phase 3 replaces the template Gherkin and hashing embeddings with model-based extraction.

CREATE OR REPLACE FUNCTION memory.create_scope(name text, options jsonb DEFAULT '{}') RETURNS void LANGUAGE sql AS $$
  INSERT INTO memory.scopes (name, options) VALUES (name, options)
  ON CONFLICT (tenant_id, name) DO UPDATE SET options = EXCLUDED.options
$$;

DROP FUNCTION IF EXISTS memory.scope_opt(text, text, numeric);
CREATE OR REPLACE FUNCTION memory.scope_opt(p_scope text, key text, dflt numeric, p_tenant text DEFAULT NULL) RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT (options->>key)::numeric FROM memory.scopes WHERE tenant_id = coalesce(p_tenant, agentsql.tenant()) AND name = p_scope), dflt)
$$;

-- Entity values become typed placeholders so "order A-1042 for $42" and "order B-77 for $19" share a goal.
CREATE OR REPLACE FUNCTION memory.normalize_goal(t text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT btrim(regexp_replace(
    regexp_replace(
      regexp_replace(
        regexp_replace(
          regexp_replace(lower(coalesce(t, '')), '[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}', ' <email> ', 'g'),
        '\m[a-z]{1,4}-\d+\M', ' <id> ', 'g'),
      '\$?\m\d+(\.\d+)?\M', ' <num> ', 'g'),
    '[^a-z<>\s]', ' ', 'g'),
  '\s+', ' ', 'g'))
$$;

CREATE OR REPLACE FUNCTION memory.goal_text(input jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE jsonb_typeof(input) WHEN 'string' THEN input #>> '{}' ELSE input::text END
$$;

-- Hashing-trick bag-of-words embedding, 128 dims, L2-normalized. Deterministic and dependency-free.
CREATE OR REPLACE FUNCTION memory.embed(t text) RETURNS float8[] LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE v float8[] := array_fill(0::float8, ARRAY[128]); tok text; h int; n float8 := 0; i int;
BEGIN
  FOREACH tok IN ARRAY regexp_split_to_array(memory.normalize_goal(t), '\s+') LOOP
    IF tok = '' THEN CONTINUE; END IF;
    h := abs(hashtext(tok)) % 128 + 1;
    v[h] := v[h] + CASE WHEN hashtext('s' || tok) % 2 = 0 THEN 1 ELSE -1 END;
  END LOOP;
  FOR i IN 1..128 LOOP n := n + v[i] * v[i]; END LOOP;
  IF n = 0 THEN RETURN v; END IF;
  n := sqrt(n);
  FOR i IN 1..128 LOOP v[i] := v[i] / n; END LOOP;
  RETURN v;
END $$;

CREATE OR REPLACE FUNCTION memory.cosine(a float8[], b float8[]) RETURNS float8 LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(sum(x * y), 0) FROM unnest(a, b) AS u(x, y)
$$;

CREATE OR REPLACE FUNCTION memory.recompute_plan(p_plan uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE p memory.plans; u int; s int; sc numeric; promote numeric; min_s numeric; retire numeric; st text;
BEGIN
  SELECT * INTO p FROM memory.plans WHERE plan_id = p_plan;
  SELECT count(*), count(*) FILTER (WHERE success) INTO u, s FROM memory.plan_provenance WHERE plan_id = p_plan;
  sc := (s + 1)::numeric / (u + 2);
  promote := memory.scope_opt(p.scope, 'promote_after', 1, p.tenant_id);
  min_s   := memory.scope_opt(p.scope, 'min_success', 0.6, p.tenant_id);
  retire  := memory.scope_opt(p.scope, 'retire_below', 0.4, p.tenant_id);
  st := CASE
          WHEN p.status = 'promoted' THEN 'promoted'
          WHEN u >= 10 AND sc < retire THEN 'retired'
          WHEN u >= promote AND sc >= min_s THEN 'active'
          ELSE 'candidate' END;
  UPDATE memory.plans SET uses = u, successes = s, score = round(sc, 4), status = st,
         avg_cost_usd = (SELECT avg(cost_usd) FROM memory.plan_provenance WHERE plan_id = p_plan),
         avg_steps = (SELECT avg(steps) FROM memory.plan_provenance WHERE plan_id = p_plan)
  WHERE plan_id = p_plan;
END $$;

-- Extract a plan from a finished run (events-first: runs/steps are already searchable; this adds structure).
CREATE OR REPLACE FUNCTION memory.extract_run(p_run uuid) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; v_scope text; v_plan jsonb; v_gherkin text; v_goal text; pid uuid;
BEGIN
  SELECT * INTO r FROM agentsql.runs WHERE run_id = p_run;
  SELECT a.memory_scope INTO v_scope FROM agentsql.agents a WHERE a.tenant_id = r.tenant_id AND a.name = r.agent_name AND a.version = r.agent_version;
  IF v_scope IS NULL THEN RETURN NULL; END IF;
  SELECT jsonb_build_object('version', 1, 'steps', coalesce(jsonb_agg(jsonb_build_object('tool', s.tool_name,
           'args', (SELECT coalesce(jsonb_agg(k ORDER BY k), '[]') FROM jsonb_object_keys(coalesce(s.args, '{}')) k)) ORDER BY s.seq, s.group_seq), '[]')),
         string_agg(format(E'Scenario: step %s uses %s\n  Given the earlier steps are done\n  When the agent calls %s with %s\n  Then the result of %s is known',
                           s.seq, s.tool_name, s.tool_name,
                           (SELECT coalesce(string_agg('<' || upper(k) || '>', ', ' ORDER BY k), 'no arguments') FROM jsonb_object_keys(coalesce(s.args, '{}')) k),
                           s.tool_name), E'\n\n' ORDER BY s.seq, s.group_seq)
    INTO v_plan, v_gherkin
  FROM agentsql.steps s WHERE s.run_id = p_run AND s.kind IN ('tool','subagent') AND s.status = 'committed'
    AND s.tool_name IS DISTINCT FROM 'update_plan';   -- to-do bookkeeping is not part of the procedure
  IF jsonb_array_length(v_plan->'steps') = 0 THEN RETURN NULL; END IF;
  v_goal := memory.normalize_goal(memory.goal_text(r.input));
  INSERT INTO memory.plans (tenant_id, scope, goal_text, goal_hash, goal_embedding, plan, plan_hash, gherkin)
  VALUES (r.tenant_id, v_scope, v_goal, md5(v_goal), memory.embed(v_goal), v_plan, md5(v_plan::text), v_gherkin)
  ON CONFLICT ON CONSTRAINT plans_tenant_id_scope_goal_hash_plan_hash_key DO UPDATE SET last_used_at = now()
  RETURNING plans.plan_id INTO pid;
  INSERT INTO memory.plan_provenance (plan_id, run_id, success, cost_usd, steps)
  VALUES (pid, p_run, r.status = 'succeeded', r.cost_usd, r.step_count)
  ON CONFLICT (plan_id, run_id) DO UPDATE SET success = EXCLUDED.success;
  PERFORM memory.recompute_plan(pid);
  RETURN pid;
END $$;

CREATE OR REPLACE FUNCTION memory.runs_extract() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IN ('succeeded','failed') AND OLD.status NOT IN ('succeeded','failed')
     AND NEW.memory_mode = 'read_write' AND NEW.sandbox_mode = 'live' THEN
    BEGIN
      PERFORM memory.extract_run(NEW.run_id);
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'memory extraction failed for run %: %', NEW.run_id, SQLERRM;   -- never fail the run
    END;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS runs_extract ON agentsql.runs;
CREATE TRIGGER runs_extract AFTER UPDATE OF status ON agentsql.runs FOR EACH ROW EXECUTE FUNCTION memory.runs_extract();

CREATE OR REPLACE FUNCTION memory.record_feedback(p_run uuid, success boolean) RETURNS void LANGUAGE plpgsql AS $$
DECLARE pid uuid;
BEGIN
  FOR pid IN UPDATE memory.plan_provenance SET success = record_feedback.success WHERE run_id = p_run RETURNING plan_id LOOP
    PERFORM memory.recompute_plan(pid);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION memory.match_plan(goal text, p_scope text, mode text DEFAULT 'identical_then_closest',
                                             min_success numeric DEFAULT 0.6, k int DEFAULT 3, min_similarity float8 DEFAULT 0.6,
                                             p_run uuid DEFAULT NULL)
RETURNS TABLE (plan_id uuid, match_kind text, similarity float8, score numeric, uses int, plan jsonb, gherkin text)
LANGUAGE plpgsql AS $$
DECLARE g text := memory.normalize_goal(goal); e float8[] := memory.embed(goal); got int := 0; ret jsonb;
  -- the run's tenant when matching for a run (executor connections carry no tenant setting)
  tn text := coalesce((SELECT r.tenant_id FROM agentsql.runs r WHERE r.run_id = p_run), agentsql.tenant());
BEGIN
  IF mode IN ('identical','identical_then_closest') THEN
    RETURN QUERY SELECT p.plan_id, 'identical'::text, 1.0::float8, p.score, p.uses, p.plan, p.gherkin
      FROM memory.plans p WHERE p.tenant_id = tn AND p.scope = p_scope AND p.goal_hash = md5(g)
        AND p.status IN ('active','promoted') AND p.score >= min_success
      ORDER BY (p.status = 'promoted') DESC, p.score DESC, p.uses DESC LIMIT k;
    GET DIAGNOSTICS got = ROW_COUNT;
  END IF;
  IF got = 0 AND mode IN ('closest','identical_then_closest') THEN
    RETURN QUERY SELECT p.plan_id, 'closest'::text, memory.cosine(p.goal_embedding, e), p.score, p.uses, p.plan, p.gherkin
      FROM memory.plans p WHERE p.tenant_id = tn AND p.scope = p_scope AND p.status <> 'retired'
        AND memory.cosine(p.goal_embedding, e) >= min_similarity
      ORDER BY memory.cosine(p.goal_embedding, e) * p.score DESC LIMIT k;
  END IF;
  INSERT INTO memory.match_log (run_id, scope, mode, goal, returned) VALUES (p_run, p_scope, mode, g, '[]');
END $$;

CREATE OR REPLACE FUNCTION memory.promote_plan(p_plan uuid) RETURNS void LANGUAGE sql AS $$
  UPDATE memory.plans SET status = 'promoted' WHERE plan_id = p_plan
$$;
CREATE OR REPLACE FUNCTION memory.retire_plan(p_plan uuid) RETURNS void LANGUAGE sql AS $$
  UPDATE memory.plans SET status = 'retired' WHERE plan_id = p_plan
$$;

CREATE OR REPLACE FUNCTION memory.stats(p_scope text) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'plans', (SELECT count(*) FROM memory.plans WHERE tenant_id = agentsql.tenant() AND scope = p_scope),
    'active', (SELECT count(*) FROM memory.plans WHERE tenant_id = agentsql.tenant() AND scope = p_scope AND status IN ('active','promoted')),
    'runs_by_plan_source', (SELECT coalesce(jsonb_object_agg(src, n), '{}') FROM (
        SELECT coalesce(r.plan_source, 'none') AS src, count(*) AS n FROM agentsql.runs r
        JOIN agentsql.agents a ON a.tenant_id = r.tenant_id AND a.name = r.agent_name AND a.version = r.agent_version
        WHERE a.memory_scope = p_scope AND r.parent_run_id IS NULL GROUP BY 1) x),
    'cost_per_success_by_source', (SELECT coalesce(jsonb_object_agg(src, c), '{}') FROM (
        SELECT coalesce(r.plan_source, 'none') AS src,
               round(sum(r.cost_usd) FILTER (WHERE r.status = 'succeeded') / nullif(count(*) FILTER (WHERE r.status = 'succeeded'), 0), 6) AS c
        FROM agentsql.runs r JOIN agentsql.agents a ON a.tenant_id = r.tenant_id AND a.name = r.agent_name AND a.version = r.agent_version
        WHERE a.memory_scope = p_scope AND r.parent_run_id IS NULL GROUP BY 1) y))
$$;
