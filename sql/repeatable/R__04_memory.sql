-- Learning memory v1.
--
-- Events-first: runs and steps are searchable the moment they are written. When a run finishes,
-- extract_run() turns its trace into a plan graph straight away (deterministic, no model):
--   * nodes are the committed tool calls, grouped by turn (calls in one turn ran in parallel),
--     plus a final answer node carrying the answer's categorical fields (e.g. decision = approve);
--   * every argument records where its value came from: the request, an earlier tool's result
--     (with the path), or a literal;
--   * the plan gets a structure signature (the tool flow without wording) for structural matching.
-- All plans for the same normalized goal are merged into one goal graph, and where paths diverge
-- the branch condition is read off the results the runs actually saw (e.g. fraud_check.risk <= 0.05
-- on the refund branch, >= 1 on the escalate branch).
-- If the scope names an extractor_model, a background job then asks that cheap model to write the
-- Gherkin scenarios for each node; the reply is validated (every node covered, tools named, no
-- personal data, no leaked entity values) before it replaces the template wording.

CREATE OR REPLACE FUNCTION memory.create_scope(name text, options jsonb DEFAULT '{}') RETURNS void LANGUAGE sql AS $$
  INSERT INTO memory.scopes (name, options) VALUES (name, options)
  ON CONFLICT (tenant_id, name) DO UPDATE SET options = EXCLUDED.options
$$;

DROP FUNCTION IF EXISTS memory.scope_opt(text, text, numeric);
CREATE OR REPLACE FUNCTION memory.scope_opt(p_scope text, key text, dflt numeric, p_tenant text DEFAULT NULL) RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN p_tenant IS NOT NULL AND p_tenant IS DISTINCT FROM agentsql.tenant() AND NOT agentsql.trusted() THEN dflt ELSE (SELECT coalesce((SELECT (options->>key)::numeric FROM memory.scopes WHERE tenant_id = coalesce(p_tenant, agentsql.tenant()) AND name = p_scope), dflt)) END
$$;
-- Queue extraction for plans that only have template wording: plans learned before the scope had an
-- extractor_model, or whose job failed. One job per plan, from its most recent successful run.
CREATE OR REPLACE FUNCTION memory.queue_extraction(p_scope text) RETURNS int LANGUAGE plpgsql AS $$
DECLARE extractor text := memory.scope_text(p_scope, 'extractor_model'); n int;
BEGIN
  PERFORM agentsql.require('memory_scope', p_scope, 'ALTER');
  IF extractor IS NULL THEN
    PERFORM agentsql.raise('MEM102', format('memory scope %s has no extractor_model; set one first', p_scope));
  END IF;
  INSERT INTO memory.extraction_jobs (tenant_id, scope, run_id, plan_id, model)
  SELECT p.tenant_id, p.scope, pv.run_id, p.plan_id, extractor
  FROM memory.plans p
  CROSS JOIN LATERAL (SELECT pp.run_id FROM memory.plan_provenance pp JOIN agentsql.runs r USING (run_id)
                      WHERE pp.plan_id = p.plan_id AND pp.success ORDER BY r.created_at DESC LIMIT 1) pv
  WHERE p.tenant_id = agentsql.tenant() AND p.scope = p_scope AND p.status <> 'retired'
    AND coalesce(p.extracted_by, 'template') = 'template'
    AND NOT EXISTS (SELECT 1 FROM memory.extraction_jobs j WHERE j.plan_id = p.plan_id AND j.status IN ('pending', 'running', 'done'))
  ON CONFLICT (plan_id, run_id) DO UPDATE SET status = 'pending', error = NULL, model = EXCLUDED.model, lease_until = NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

CREATE OR REPLACE FUNCTION memory.scope_text(p_scope text, key text, p_tenant text DEFAULT NULL) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN p_tenant IS NOT NULL AND p_tenant IS DISTINCT FROM agentsql.tenant() AND NOT agentsql.trusted() THEN NULL ELSE (SELECT options->>key FROM memory.scopes WHERE tenant_id = coalesce(p_tenant, agentsql.tenant()) AND name = p_scope) END
$$;

-- Entity values become typed placeholders so "order A-1042 for $42" and "order B-77 for $19" share a goal.
CREATE OR REPLACE FUNCTION memory.normalize_goal(t text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT btrim(regexp_replace(
    regexp_replace(
      regexp_replace(
        regexp_replace(
          regexp_replace(lower(coalesce(t, '')), '(?<![a-z0-9._%+-])[a-z0-9_%+-]{1,32}(\.[a-z0-9_%+-]{1,32}){0,2}@[a-z0-9.-]+\.[a-z]{2,}', ' <email> ', 'g'),
        '\m[a-z]{1,4}-\d+\M', ' <id> ', 'g'),
      '\$?\m\d+(\.\d+)?\M', ' <num> ', 'g'),
    -- ASCII punctuation and leftover digits go; letters of every script stay (text in another script, or
    -- full-width letters, is part of the request: stripping it let different requests match one goal)
    '[\x01-\x3b\x3d\x3f-\x40\x5b-\x60\x7b-\x7f]', ' ', 'g'),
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

-- Scalar leaves of a JSON value with dotted paths (first 20 elements of each array). A top-level
-- array also yields 'rows' (its length), so "the lookup found nothing" can be a branch condition.
CREATE OR REPLACE FUNCTION memory.leaves(j jsonb) RETURNS TABLE (path text, val jsonb) LANGUAGE sql IMMUTABLE AS $$
  WITH RECURSIVE w(path, val, depth) AS (
    SELECT ''::text, j, 0
    UNION ALL
    SELECT CASE WHEN w.path = '' THEN e.k ELSE w.path || '.' || e.k END, e.v, w.depth + 1
    FROM w, LATERAL (
      SELECT o.key AS k, o.value AS v FROM jsonb_each(CASE WHEN jsonb_typeof(w.val) = 'object' THEN w.val ELSE '{}'::jsonb END) o
      UNION ALL
      SELECT (a.ord - 1)::text, a.value FROM jsonb_array_elements(CASE WHEN jsonb_typeof(w.val) = 'array' THEN w.val ELSE '[]'::jsonb END)
        WITH ORDINALITY AS a(value, ord) WHERE a.ord <= 20
    ) e
    WHERE w.depth < 6
  )
  SELECT w.path, w.val FROM w WHERE jsonb_typeof(w.val) NOT IN ('object', 'array') AND w.path <> ''
  UNION ALL
  SELECT 'rows', to_jsonb(CASE WHEN jsonb_typeof(j) = 'array' THEN jsonb_array_length(j) END) WHERE jsonb_typeof(j) = 'array'
$$;

-- Where an argument value came from: the request, an earlier turn's result, or a literal.
-- prior is newest-first [{node, tool, group, result}].
CREATE OR REPLACE FUNCTION memory.arg_source(v jsonb, inp text, prior jsonb, cur_group int) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE t text := jsonb_typeof(v); s text := v #>> '{}'; e jsonb; hit text;
BEGIN
  IF t = 'string' AND length(s) >= 2 AND position(lower(s) IN lower(coalesce(inp, ''))) > 0 THEN RETURN '{"from":"input"}'; END IF;
  IF t = 'number' AND coalesce(inp, '') ~ ('(^|[^0-9.])' || replace(s, '.', '\.') || '([^0-9]|$)') THEN RETURN '{"from":"input"}'; END IF;
  IF t IN ('string', 'number') THEN
    FOR e IN SELECT value FROM jsonb_array_elements(prior) LOOP
      IF (e->>'group')::int >= cur_group THEN CONTINUE; END IF;
      SELECT l.path INTO hit FROM memory.leaves(e->'result') l WHERE l.val = v AND l.path <> 'rows' LIMIT 1;
      IF hit IS NOT NULL THEN RETURN jsonb_build_object('from', e->>'node', 'tool', e->>'tool', 'path', hit); END IF;
    END LOOP;
  END IF;
  IF t IN ('boolean', 'null') OR (t = 'string' AND s ~ '^[a-z][a-z_ -]{0,30}$') THEN RETURN jsonb_build_object('value', v); END IF;
  RETURN jsonb_build_object('from', 'unknown', 'type', t);
END $$;

-- The plan graph of one finished run, and the step behind each node (for branch conditions).
-- Whether a remembered plan was signed off for this agent: one of the runs it was learned from was a run
-- of the same agent that succeeded with its plan approved (so under APPROVE PLAN on this agent). Under
-- plan_approval 'new_only' only such a plan is reused without sign-off. Another agent sharing the
-- memory scope, signed off by its own approvers, doesn't count.
DROP FUNCTION IF EXISTS memory.plan_signed_off(uuid, text);
CREATE OR REPLACE FUNCTION memory.plan_signed_off(p_plan uuid, p_tenant text, p_agent text) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF p_tenant IS DISTINCT FROM agentsql.tenant() AND NOT agentsql.trusted() THEN RETURN false; END IF;
  RETURN EXISTS (SELECT 1 FROM memory.plans p JOIN memory.plan_provenance pp ON pp.plan_id = p.plan_id
                 JOIN agentsql.runs r ON r.run_id = pp.run_id
                 JOIN agentsql.steps s ON s.run_id = pp.run_id
                 WHERE p.plan_id = p_plan AND p.tenant_id = p_tenant AND pp.success
                   AND r.tenant_id = p_tenant AND r.agent_name = p_agent AND r.status = 'succeeded'   -- the outcome itself, not a flag set afterwards
                   -- by this incarnation of the agent: a sign-off for a dropped agent of the same name doesn't carry over
                   AND r.created_at >= coalesce(agentsql.agent_since(p_tenant, p_agent), '-infinity')
                   AND s.kind = 'plan' AND s.status = 'committed' AND s.args->>'approval' = 'required');
END $$;

CREATE OR REPLACE FUNCTION memory.build_plan(p_run uuid, OUT plan jsonb, OUT node_steps uuid[]) LANGUAGE plpgsql STABLE AS $$
DECLARE r agentsql.runs; a agentsql.agents; inp text; st record; nodes jsonb := '[]'; edges jsonb := '[]'; prior jsonb := '[]';
  i int := 0; g int := 0; last_seq int := -1; args jsonb; k text; v jsonb; nid text;
  prev_group text[] := '{}'; cur_group text[] := '{}'; fields jsonb := '{}'; props jsonb;
BEGIN
  node_steps := '{}';
  IF NOT agentsql.trusted() THEN PERFORM agentsql.require_run_access(p_run, 'trace'); END IF;
  SELECT * INTO r FROM agentsql.runs WHERE run_id = p_run;
  SELECT * INTO a FROM agentsql.agents WHERE tenant_id = r.tenant_id AND name = r.agent_name AND version = r.agent_version;
  inp := memory.goal_text(r.input);
  FOR st IN SELECT s.* FROM agentsql.steps s
            WHERE s.run_id = p_run AND s.kind IN ('tool','subagent') AND s.status = 'committed'
              AND s.map_step_id IS NULL                          -- a map_agent call is one node, not one per item
              AND s.tool_name IS DISTINCT FROM 'update_plan'      -- to-do bookkeeping is not part of the procedure
              AND s.tool_name IS DISTINCT FROM 'search_tools'     -- nor is finding the tools
              AND s.tool_name IS DISTINCT FROM 'search_feed'
              AND s.tool_name IS DISTINCT FROM 'build_tool'       -- nor building one (it exists next time)
              AND s.tool_name IS DISTINCT FROM 'write_skill' AND s.tool_name IS DISTINCT FROM 'create_agent'
              AND s.tool_name IS DISTINCT FROM 'define_entity' AND s.tool_name IS DISTINCT FROM 'define_action' AND s.tool_name IS DISTINCT FROM 'define_surface' AND s.tool_name IS DISTINCT FROM 'define_automation' AND s.tool_name IS DISTINCT FROM 'define_connector' AND s.tool_name IS DISTINCT FROM 'define_app'
            ORDER BY s.seq, s.group_seq LOOP
    IF st.seq <> last_seq THEN
      g := g + 1; last_seq := st.seq;
      IF cardinality(cur_group) > 0 THEN prev_group := cur_group; END IF;
      cur_group := '{}';
    END IF;
    i := i + 1; nid := 'n' || i;
    args := '{}';
    FOR k, v IN SELECT key, value FROM jsonb_each(CASE WHEN jsonb_typeof(st.args) = 'object' THEN st.args ELSE '{}' END) ORDER BY key LOOP
      args := args || jsonb_build_object(k, memory.arg_source(v, inp, prior, g));
    END LOOP;
    nodes := nodes || jsonb_build_array(jsonb_build_object('id', nid, 'kind', CASE WHEN st.kind = 'subagent' THEN 'subagent' ELSE 'tool' END,
                                                          'tool', st.tool_name, 'group', g, 'args', args));
    FOREACH k IN ARRAY prev_group LOOP edges := edges || jsonb_build_array(jsonb_build_object('from', k, 'to', nid)); END LOOP;
    cur_group := cur_group || nid;
    node_steps := node_steps || st.step_id;
    prior := jsonb_build_array(jsonb_build_object('node', nid, 'tool', st.tool_name, 'group', g, 'result', st.result)) || prior;
  END LOOP;
  IF i = 0 THEN plan := NULL; RETURN; END IF;
  -- The ending: categorical answer fields (enums and booleans in the output schema) identify the branch outcome.
  IF r.output IS NOT NULL AND jsonb_typeof(r.output) = 'object' THEN
    props := coalesce(a.output_schema->'properties', '{}');
    SELECT coalesce(jsonb_object_agg(o.key, o.value), '{}') INTO fields FROM jsonb_each(r.output) o
     WHERE (props->o.key ? 'enum' AND jsonb_typeof(o.value) = 'string') OR jsonb_typeof(o.value) = 'boolean';
    nodes := nodes || jsonb_build_array(jsonb_build_object('id', 'n' || (i + 1), 'kind', 'answer', 'group', g + 1, 'fields', fields));
  ELSE
    nodes := nodes || jsonb_build_array(jsonb_build_object('id', 'n' || (i + 1), 'kind', 'stop', 'group', g + 1, 'fields', jsonb_build_object('status', r.status)));
  END IF;
  FOREACH k IN ARRAY cur_group LOOP edges := edges || jsonb_build_array(jsonb_build_object('from', k, 'to', 'n' || (i + 1))); END LOOP;
  plan := jsonb_build_object('version', 2, 'nodes', nodes, 'edges', edges,
    -- linear view kept for older readers (skills drafting, v1 checklists)
    'steps', (SELECT jsonb_agg(jsonb_build_object('tool', n->>'tool',
                'args', (SELECT coalesce(jsonb_agg(x ORDER BY x), '[]') FROM jsonb_object_keys(n->'args') x)) ORDER BY o)
              FROM jsonb_array_elements(nodes) WITH ORDINALITY q(n, o) WHERE n->>'kind' IN ('tool','subagent')));
END $$;

-- Tool flow without wording or arguments: same signature = same procedure.
CREATE OR REPLACE FUNCTION memory.structure_sig(plan jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT md5(coalesce(string_agg(grp, '>' ORDER BY g), '')) FROM (
    SELECT (n->>'group')::int AS g, string_agg(coalesce(n->>'tool', n->>'kind'), '+' ORDER BY coalesce(n->>'tool', n->>'kind')) AS grp
    FROM jsonb_array_elements(plan->'nodes') n GROUP BY 1) x
$$;

CREATE OR REPLACE FUNCTION memory.describe_args(args jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(string_agg(CASE
      WHEN e.value ? 'value' THEN format('%s %s', e.key, e.value->'value')
      WHEN e.value->>'from' = 'input' THEN format('%s <%s> from the request', e.key, upper(e.key))
      WHEN e.value ? 'path' THEN format('%s <%s> from the %s result (%s)', e.key, upper(e.key), e.value->>'tool', e.value->>'path')
      ELSE format('%s <%s>', e.key, upper(e.key)) END, ', ' ORDER BY e.key), 'no arguments')
  FROM jsonb_each(coalesce(args, '{}')) e
$$;

-- One Gherkin scenario for a node: the model's wording when extracted, the template otherwise.
CREATE OR REPLACE FUNCTION memory.node_gherkin(n jsonb, given text DEFAULT NULL) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN n ? 'scenario' THEN format(E'Scenario: %s\n  Given %s\n  When %s\n  Then %s', n->'scenario'->>'name',
           CASE WHEN given IS NOT NULL THEN given || ' and ' || (n->'scenario'->>'given') ELSE n->'scenario'->>'given' END,
           n->'scenario'->>'when', n->'scenario'->>'then')
    WHEN n->>'kind' IN ('answer','stop') THEN format(E'Scenario: %s\n  Given %s\n  When the agent answers\n  Then %s',
           CASE WHEN n->>'kind' = 'stop' THEN 'Stop' ELSE 'Answer' END, coalesce(given, 'the earlier steps are done'),
           coalesce((SELECT string_agg(format('%s is %s', f.key, f.value), ' and ' ORDER BY f.key) FROM jsonb_each(n->'fields') f), 'the answer is returned'))
    ELSE format(E'Scenario: Call %s\n  Given %s\n  When the agent calls %s with %s\n  Then the %s result is known',
           n->>'tool', coalesce(given, CASE WHEN (n->>'group')::int <= 1 THEN 'the request is received' ELSE 'the earlier steps are done' END),
           n->>'tool', memory.describe_args(n->'args'), n->>'tool')
  END
$$;

CREATE OR REPLACE FUNCTION memory.plan_gherkin(plan jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN plan ? 'title' THEN format(E'Feature: %s\n\n', plan->>'title') ELSE '' END
      || coalesce(string_agg(memory.node_gherkin(n), E'\n\n' ORDER BY o), '')
  FROM jsonb_array_elements(plan->'nodes') WITH ORDINALITY q(n, o)
$$;

-- ---------------------------------------------------------------- goal graphs

-- A condition that separates the observed results of the branches, or NULL when none does.
-- obs: [{child, run, path, val}]. Returns {child: {"when": text, "seen": n}}.
CREATE OR REPLACE FUNCTION memory.branch_conditions(obs jsonb, children text[]) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE nch int := cardinality(children); best_path text; best_kind text; out jsonb := '{}'; c record;
BEGIN
  WITH o AS (SELECT * FROM jsonb_to_recordset(obs) AS x(child text, run text, path text, val jsonb)),
  common AS (SELECT path FROM o WHERE path !~* '(^|\.)(\d+\.)?(id|[a-z_]*_id)$' GROUP BY path HAVING count(DISTINCT child) = nch),
  num AS (
    SELECT path, bool_and(ok) AS sep FROM (
      SELECT path, mx < lead(mn) OVER (PARTITION BY path ORDER BY mn) OR lead(mn) OVER (PARTITION BY path ORDER BY mn) IS NULL AS ok
      FROM (SELECT path, child, min(CASE WHEN jsonb_typeof(val) = 'number' THEN (val #>> '{}')::numeric END) AS mn,
                   max(CASE WHEN jsonb_typeof(val) = 'number' THEN (val #>> '{}')::numeric END) AS mx
            FROM o WHERE path IN (SELECT path FROM common) GROUP BY path, child
            HAVING bool_and(jsonb_typeof(val) = 'number')) s) t
    GROUP BY path HAVING count(*) = nch),
  cat AS (
    SELECT path, max(nv) AS maxv FROM (
      SELECT path, child, count(DISTINCT val) AS nv FROM o WHERE path IN (SELECT path FROM common) GROUP BY path, child) s
    GROUP BY path
    HAVING count(*) = nch
       AND (SELECT count(DISTINCT o3.val) FROM o o3 WHERE o3.path = s.path) = sum(nv)          -- value sets are disjoint
       AND (SELECT bool_and(jsonb_typeof(o4.val) = 'boolean'                                  -- and look categorical:
                OR (jsonb_typeof(o4.val) = 'string' AND o4.val #>> '{}' ~ '^[A-Za-z_][A-Za-z0-9_.-]{0,30}$'   -- no free text,
                    AND o4.val #>> '{}' !~ '^[A-Za-z]{1,4}-\d+$'))                            -- no entity ids
            FROM o o4 WHERE o4.path = s.path)),
  ranked AS (
    SELECT path, 'cat' AS kind, CASE WHEN maxv = 1 THEN 0 ELSE 2 END AS pref FROM cat
    UNION ALL SELECT path, 'num', 1 FROM num WHERE sep)
  SELECT path, kind INTO best_path, best_kind FROM ranked ORDER BY pref, (path = 'rows' OR path LIKE '%.rows') DESC, length(path), path LIMIT 1;
  IF best_path IS NULL THEN RETURN NULL; END IF;
  IF best_kind = 'num' THEN
    FOR c IN SELECT child, mn, mx, seen, row_number() OVER (ORDER BY mn) AS rk, count(*) OVER () AS tot FROM (
               SELECT x.child, min((x.val #>> '{}')::numeric) AS mn, max((x.val #>> '{}')::numeric) AS mx, count(DISTINCT x.run) AS seen
               FROM jsonb_to_recordset(obs) AS x(child text, run text, path text, val jsonb) WHERE x.path = best_path GROUP BY x.child) s LOOP
      out := out || jsonb_build_object(c.child, jsonb_build_object('seen', c.seen, 'path', best_path, 'when',
        CASE WHEN c.rk = 1 THEN format('%s <= %s', best_path, c.mx)
             WHEN c.rk = c.tot THEN format('%s >= %s', best_path, c.mn)
             ELSE format('%s between %s and %s', best_path, c.mn, c.mx) END));
    END LOOP;
  ELSE
    FOR c IN SELECT x.child, array_agg(DISTINCT x.val #>> '{}' ORDER BY x.val #>> '{}') AS vals, count(DISTINCT x.run) AS seen,
                    bool_and(jsonb_typeof(x.val) = 'string') AS str
             FROM jsonb_to_recordset(obs) AS x(child text, run text, path text, val jsonb) WHERE x.path = best_path GROUP BY x.child LOOP
      out := out || jsonb_build_object(c.child, jsonb_build_object('seen', c.seen, 'path', best_path, 'when',
        CASE WHEN cardinality(c.vals) = 1 THEN format('%s = %s', best_path, CASE WHEN c.str THEN quote_literal(c.vals[1]) ELSE c.vals[1] END)
             ELSE format('%s in (%s)', best_path, (SELECT string_agg(CASE WHEN c.str THEN quote_literal(v) ELSE v END, ', ') FROM unnest(c.vals) v)) END));
    END LOOP;
  END IF;
  RETURN out;
END $$;

-- Merge every remembered path for one goal into a graph (a prefix tree over turns) and label the
-- branches with conditions read from the results each path's runs saw at the branch point.
CREATE OR REPLACE FUNCTION memory.refresh_goal_graph(p_tenant text, p_scope text, p_goal_hash text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE p record; grp record; parent text; key text; nodes jsonb := '{}'; edges jsonb := '{}'; ek text; npaths int := 0; goal text;
  pk text; kids text[]; obs jsonb; conds jsonb; e jsonb; occ jsonb; pocc jsonb; gnodes jsonb; gedges jsonb; gherkin text; ch text;
BEGIN
  IF p_tenant IS DISTINCT FROM agentsql.tenant() THEN PERFORM agentsql.require_trusted('refresh_goal_graph in another tenant'); END IF;
  FOR p IN SELECT * FROM memory.plans WHERE tenant_id = p_tenant AND scope = p_scope AND goal_hash = p_goal_hash
             AND status <> 'retired' AND plan->>'version' = '2' ORDER BY created_at, plan_id LOOP
    npaths := npaths + 1; goal := p.goal_text; parent := 'root';
    FOR grp IN SELECT (q.nd->>'group')::int AS g,
                      jsonb_agg(q.nd - 'id' - 'group' - 'scenario' ORDER BY coalesce(q.nd->>'tool', q.nd->>'kind'), (q.nd->'args')::text) AS sig,
                      jsonb_agg(q.nd - 'id' - 'group' ORDER BY coalesce(q.nd->>'tool', q.nd->>'kind'), (q.nd->'args')::text) AS calls,
                      jsonb_agg(q.ord ORDER BY coalesce(q.nd->>'tool', q.nd->>'kind'), (q.nd->'args')::text) AS idx
               FROM jsonb_array_elements(p.plan->'nodes') WITH ORDINALITY q(nd, ord) GROUP BY 1 ORDER BY 1 LOOP
      key := 'g' || left(md5(parent || grp.sig::text), 10);
      IF NOT nodes ? key THEN
        nodes := nodes || jsonb_build_object(key, jsonb_build_object('id', key, 'depth', grp.g, 'calls', grp.calls, 'pos', (SELECT count(*) FROM jsonb_object_keys(nodes)),
                   'plans', 0, 'uses', 0, 'successes', 0, 'occ', '[]'::jsonb, 'model', p.extracted_by = 'model'));
      ELSIF p.extracted_by = 'model' AND NOT (nodes->key->>'model')::boolean THEN
        nodes := jsonb_set(jsonb_set(nodes, ARRAY[key, 'calls'], grp.calls), ARRAY[key, 'model'], 'true');
      END IF;
      nodes := jsonb_set(nodes, ARRAY[key], (nodes->key) || jsonb_build_object(
                 'plans', (nodes->key->>'plans')::int + 1,
                 'uses', (nodes->key->>'uses')::int + p.uses,
                 'successes', (nodes->key->>'successes')::int + p.successes,
                 'occ', (nodes->key->'occ') || jsonb_build_array(jsonb_build_object('plan', p.plan_id, 'idx', grp.idx))));
      ek := parent || '>' || key;
      edges := edges || jsonb_build_object(ek, jsonb_build_object('from', CASE WHEN parent = 'root' THEN NULL ELSE parent END, 'to', key,
                 'plans', coalesce((edges->ek->>'plans')::int, 0) + 1,
                 'uses', coalesce((edges->ek->>'uses')::int, 0) + p.uses,
                 'successes', coalesce((edges->ek->>'successes')::int, 0) + p.successes));
      parent := key;
    END LOOP;
  END LOOP;

  IF npaths = 0 THEN
    DELETE FROM memory.goal_graphs WHERE tenant_id = p_tenant AND scope = p_scope AND goal_hash = p_goal_hash;
    RETURN;
  END IF;

  -- Branch points: a node with more than one next turn.
  FOR pk IN SELECT DISTINCT x.value->>'from' FROM jsonb_each(edges) x WHERE x.value->>'from' IS NOT NULL LOOP
    SELECT array_agg(x.value->>'to' ORDER BY x.value->>'to') INTO kids FROM jsonb_each(edges) x WHERE x.value->>'from' = pk;
    IF cardinality(kids) < 2 THEN CONTINUE; END IF;
    obs := '[]';
    FOREACH ch IN ARRAY kids LOOP
      FOR occ IN SELECT value FROM jsonb_array_elements(nodes->ch->'occ') LOOP
        pocc := NULL;
        SELECT value INTO pocc FROM jsonb_array_elements(nodes->pk->'occ') WHERE value->>'plan' = occ->>'plan' LIMIT 1;
        IF pocc IS NULL THEN CONTINUE; END IF;
        obs := obs || coalesce((
          SELECT jsonb_agg(jsonb_build_object('child', ch, 'run', pv.run_id, 'path', s.tool_name || '.' || l.path, 'val', l.val))
          FROM memory.plan_provenance pv
          CROSS JOIN LATERAL jsonb_array_elements_text(pocc->'idx') ix
          JOIN agentsql.steps s ON s.step_id = pv.node_steps[ix::int]
          CROSS JOIN LATERAL memory.leaves(s.result) l
          WHERE pv.plan_id = (occ->>'plan')::uuid AND pv.node_steps IS NOT NULL AND pv.success IS NOT FALSE), '[]');
      END LOOP;
    END LOOP;
    conds := memory.branch_conditions(obs, kids);
    IF conds IS NULL THEN CONTINUE; END IF;
    FOREACH ch IN ARRAY kids LOOP
      ek := pk || '>' || ch;
      IF conds ? ch THEN edges := jsonb_set(edges, ARRAY[ek], (edges->ek) || jsonb_build_object('when', conds->ch->>'when', 'seen', (conds->ch->>'seen')::int)); END IF;
    END LOOP;
  END LOOP;

  -- nodes in first-seen order: each remembered path is laid out in full before the next branch
  SELECT jsonb_agg(v.value - 'occ' - 'model' - 'pos' ORDER BY (v.value->>'pos')::int) INTO gnodes FROM jsonb_each(nodes) v;
  SELECT jsonb_agg(v.value ORDER BY v.value->>'from' NULLS FIRST, v.value->>'to') INTO gedges FROM jsonb_each(edges) v;
  -- Gherkin for the whole graph: a branch's condition becomes its first scenario's Given.
  SELECT string_agg(memory.node_gherkin(c.call, CASE WHEN c.ord = 1 THEN coalesce(ed->>'when',
           CASE WHEN (n.n->>'depth')::int = 1 THEN 'the request is received' END) END), E'\n\n' ORDER BY n.o, c.ord)
    INTO gherkin
  FROM jsonb_array_elements(gnodes) WITH ORDINALITY n(n, o)
  CROSS JOIN LATERAL jsonb_array_elements(n.n->'calls') WITH ORDINALITY c(call, ord)
  LEFT JOIN LATERAL (SELECT x FROM jsonb_array_elements(gedges) x WHERE x->>'to' = n.n->>'id' AND x ? 'when' LIMIT 1) w(ed) ON true;

  INSERT INTO memory.goal_graphs (tenant_id, scope, goal_hash, graph, gherkin, paths, updated_at)
  VALUES (p_tenant, p_scope, p_goal_hash,
          jsonb_build_object('version', 2, 'goal', goal, 'paths', npaths, 'nodes', gnodes, 'edges', gedges), coalesce(gherkin, ''), npaths, now())
  ON CONFLICT (tenant_id, scope, goal_hash) DO UPDATE SET graph = EXCLUDED.graph, gherkin = EXCLUDED.gherkin, paths = EXCLUDED.paths, updated_at = now();
END $$;

-- ---------------------------------------------------------------- scoring and lifecycle

-- Bayesian success estimate with time decay: score = (Σ w·success + 1) / (Σ w + 2), w = exp(-age / decay_days).
CREATE OR REPLACE FUNCTION memory.recompute_plan(p_plan uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE p memory.plans; u int; s int; uw numeric; sw numeric; sc numeric; promote numeric; min_s numeric; retire numeric; decay numeric; st text;
BEGIN
  SELECT * INTO p FROM memory.plans WHERE plan_id = p_plan;
  IF NOT FOUND THEN RETURN; END IF;
  -- judged by its own scope's settings: another tenant's plan isn't recomputed from here
  IF p.tenant_id IS DISTINCT FROM agentsql.tenant() AND NOT agentsql.trusted() THEN RETURN; END IF;
  decay := memory.scope_opt(p.scope, 'decay_days', 90, p.tenant_id);
  SELECT count(*), count(*) FILTER (WHERE success),
         coalesce(sum(exp(-extract(epoch FROM now() - created_at) / 86400 / decay)), 0),
         coalesce(sum(exp(-extract(epoch FROM now() - created_at) / 86400 / decay)) FILTER (WHERE success), 0)
    INTO u, s, uw, sw FROM memory.plan_provenance WHERE plan_id = p_plan;
  sc := (sw + 1) / (uw + 2);
  promote := memory.scope_opt(p.scope, 'promote_after', 1, p.tenant_id);
  min_s   := memory.scope_opt(p.scope, 'min_success', 0.6, p.tenant_id);
  retire  := memory.scope_opt(p.scope, 'retire_below', 0.4, p.tenant_id);
  st := CASE
          WHEN p.status = 'promoted' THEN 'promoted'
          WHEN p.status = 'retired' AND p.retired_reason = 'manual' THEN 'retired'
          WHEN u >= 10 AND sc < retire THEN 'retired'
          WHEN u >= promote AND sc >= min_s THEN 'active'
          ELSE 'candidate' END;
  UPDATE memory.plans SET uses = u, successes = s, score = round(sc, 4), status = st,
         retired_reason = CASE WHEN st = 'retired' THEN coalesce(retired_reason, 'score') ELSE NULL END,
         avg_cost_usd = (SELECT avg(cost_usd) FROM memory.plan_provenance WHERE plan_id = p_plan),
         avg_steps = (SELECT avg(steps) FROM memory.plan_provenance WHERE plan_id = p_plan)
  WHERE plan_id = p_plan;
END $$;

-- ---------------------------------------------------------------- facts

-- The groups a person is in (agentsql.principal_groups: none here, a directory's with agentsql-managed), looked up
-- once per transaction: every read of memory asks, for each row.
CREATE OR REPLACE FUNCTION memory.viewer_groups(p_tenant text, p_viewer text) RETURNS text[] LANGUAGE plpgsql STABLE AS $$
DECLARE k text := 'agentsql_groups.g' || md5(coalesce(p_tenant, '') || '|' || coalesce(p_viewer, '')); v text; g text[];
BEGIN
  IF p_viewer IS NULL THEN RETURN '{}'; END IF;
  v := current_setting(k, true);
  IF v IS NOT NULL AND v <> '' THEN RETURN v::text[]; END IF;
  g := coalesce(agentsql.principal_groups(p_tenant, p_viewer), '{}');
  PERFORM set_config(k, g::text, true);
  RETURN g;
END $$;

-- Whether a person sees a fact or edge with this owner: shared ones (no owner), their own, and their groups'.
DROP FUNCTION IF EXISTS memory.sees(text, text);
CREATE OR REPLACE FUNCTION memory.sees(p_owner text, p_viewer text, p_tenant text DEFAULT NULL) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT p_owner IS NULL OR p_owner = p_viewer
      OR (p_viewer IS NOT NULL AND p_owner = ANY (memory.viewer_groups(coalesce(p_tenant, agentsql.tenant()), p_viewer)))
$$;

-- Who an owner is to a viewer: 'everyone' (shared), 'you', or the group's name (a group they're in).
CREATE OR REPLACE FUNCTION memory.owner_label(p_owner text, p_viewer text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN p_owner IS NULL THEN 'everyone' WHEN p_owner = p_viewer THEN 'you' ELSE p_owner END
$$;

-- Who is looking: the caller, or (for an executor acting in a run) the person given. Only executors may look as
-- someone else.
CREATE OR REPLACE FUNCTION memory.viewer(p_viewer text DEFAULT NULL) RETURNS text LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF p_viewer IS NULL OR p_viewer = agentsql.principal() THEN RETURN agentsql.principal(); END IF;
  PERFORM agentsql.require_unasserted('memory as another person');
  RETURN p_viewer;
END $$;

-- Who may keep a fact as p_owner's (a person, or a group): that person or a member of the group; an executor for a
-- run started by them (or by a member); or an ADMIN.
CREATE OR REPLACE FUNCTION memory.require_owner(p_owner text, p_run uuid) RETURNS void LANGUAGE plpgsql STABLE AS $$
DECLARE who text; tn text;
BEGIN
  IF p_owner IS NULL THEN RETURN; END IF;
  -- an executor acting in a run: for the person who started it, and only them (not its own database user)
  IF p_run IS NOT NULL AND agentsql.trusted() THEN
    SELECT r.invoker, r.tenant_id INTO who, tn FROM agentsql.runs r WHERE r.run_id = p_run;
    IF who IS NOT NULL AND (who = p_owner OR p_owner = ANY (memory.viewer_groups(tn, who))) THEN RETURN; END IF;
    PERFORM agentsql.raise('MEM202', format('a fact can be kept only for yourself or a group you''re in, not for %s', p_owner));
  END IF;
  IF p_owner = agentsql.principal() OR p_owner = ANY (memory.viewer_groups(agentsql.tenant(), agentsql.principal())) THEN RETURN; END IF;
  IF agentsql.is_admin(agentsql.tenant(), agentsql.principal()) THEN RETURN; END IF;
  PERFORM agentsql.raise('MEM202', format('a fact can be kept only for yourself or a group you''re in, not for %s', p_owner));
END $$;

DROP FUNCTION IF EXISTS memory.upsert_fact(text, text, text, jsonb, numeric, text, uuid, uuid, text);   -- before owners
DROP FUNCTION IF EXISTS memory.upsert_fact(text, text, text, jsonb, numeric, text, uuid, uuid, text, text);   -- before trust
-- p_owner: whose fact it is (theirs alone), or NULL for a fact shared by everyone who uses the scope's agents.
-- p_trust_cap: at most this trusted (sharing a fact doesn't confirm it). How far it is trusted is decided by how it
-- arrives (memory.arrival_trust): source is only a label. A declared predicate has its own rules (memory.put_fact).
CREATE OR REPLACE FUNCTION memory.upsert_fact(p_scope text, subject text, predicate text, object jsonb, confidence numeric DEFAULT 1,
                                              source text DEFAULT 'manual', p_run uuid DEFAULT NULL, p_step uuid DEFAULT NULL,
                                              p_tenant text DEFAULT NULL, p_owner text DEFAULT NULL, p_trust_cap int DEFAULT NULL) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE tn text := coalesce(p_tenant, agentsql.tenant()); cur memory.facts; fid uuid; v_trust int; form jsonb; prev text;
BEGIN
  IF p_tenant IS NOT NULL AND p_tenant IS DISTINCT FROM agentsql.tenant() THEN PERFORM agentsql.require_unasserted('p_tenant'); END IF;
  PERFORM memory.require_scope(p_scope, 'WRITE', p_run);
  PERFORM memory.require_owner(p_owner, p_run);
  IF agentsql.contains_pii(object::text) OR agentsql.contains_secret(object::text) OR agentsql.contains_pii(subject) THEN
    PERFORM agentsql.raise('MEM201', 'facts must not contain personal data or secrets');
  END IF;
  v_trust := least(memory.arrival_trust(tn, p_scope, p_run), p_trust_cap);
  form := memory.rule_form(tn, p_scope, upsert_fact.subject, upsert_fact.predicate, upsert_fact.object);
  IF form IS NOT NULL THEN
    prev := coalesce(current_setting('agentsql.internal', true), '');
    PERFORM set_config('agentsql.internal', '1', true);
    fid := memory.put_fact(tn, p_scope, form, v_trust, upsert_fact.confidence, upsert_fact.source, p_run, p_step, p_owner);
    PERFORM set_config('agentsql.internal', prev, true);
    RETURN fid;
  END IF;
  -- the same subject and predicate however they're written ("Billing Service" and "billing  service")
  SELECT * INTO cur FROM memory.facts f WHERE f.tenant_id = tn AND f.scope = p_scope AND coalesce(f.owner, '') = coalesce(p_owner, '')
    AND memory.entity_key(f.subject) = memory.entity_key(upsert_fact.subject)
    AND memory.entity_key(f.predicate) = memory.entity_key(upsert_fact.predicate) AND f.valid_to IS NULL
    ORDER BY f.valid_from DESC LIMIT 1 FOR UPDATE;
  IF FOUND AND cur.object = upsert_fact.object THEN
    UPDATE memory.facts SET confidence = greatest(memory.facts.confidence, upsert_fact.confidence) WHERE fact_id = cur.fact_id;
    IF v_trust >= 2 THEN DELETE FROM memory.rests_on x WHERE x.kind = 'fact' AND x.ref = cur.fact_id::text; END IF;   -- a person says it on their own word
    RETURN cur.fact_id;
  END IF;
  -- what the extraction model read into a run (which the run's input can steer) doesn't replace a fact a
  -- tool reported or someone set: it's skipped
  IF FOUND AND upsert_fact.source = 'model' AND cur.source <> 'model' THEN RETURN cur.fact_id; END IF;
  IF FOUND THEN UPDATE memory.facts SET valid_to = now() WHERE fact_id = cur.fact_id; END IF;   -- newer value supersedes
  INSERT INTO memory.facts (tenant_id, scope, subject, predicate, object, confidence, source, source_run_id, source_step_id, owner, trust)
  VALUES (tn, p_scope, upsert_fact.subject, upsert_fact.predicate, upsert_fact.object, upsert_fact.confidence, upsert_fact.source, p_run, p_step, p_owner, v_trust)
  RETURNING fact_id INTO fid;
  RETURN fid;
END $$;

DROP FUNCTION IF EXISTS memory.query_facts(text, text, text, timestamptz);
CREATE OR REPLACE FUNCTION memory.query_facts(p_scope text, p_subject text, p_predicate text DEFAULT NULL, as_of timestamptz DEFAULT NULL)
RETURNS TABLE (subject text, predicate text, object jsonb, confidence numeric, source text, valid_from timestamptz, valid_to timestamptz, source_run_id uuid, fact_id uuid, trust text)
LANGUAGE plpgsql STABLE AS $$
BEGIN
  PERFORM memory.require_scope(p_scope, 'READ');
  RETURN QUERY
  SELECT f.subject, f.predicate, f.object, f.confidence, f.source, f.valid_from, f.valid_to, f.source_run_id, f.fact_id, memory.trust_name(f.trust)
  FROM memory.facts f
  WHERE f.tenant_id = agentsql.tenant() AND f.scope = p_scope AND memory.entity_key(f.subject) = memory.entity_key(p_subject)
    AND memory.sees(f.owner, agentsql.principal())
    AND (p_predicate IS NULL OR memory.entity_key(f.predicate) = memory.entity_key(p_predicate))
    AND CASE WHEN as_of IS NULL THEN f.valid_to IS NULL ELSE f.valid_from <= as_of AND (f.valid_to IS NULL OR f.valid_to > as_of) END
    AND (memory.scope_opt(p_scope, 'fact_ttl_days', NULL) IS NULL
         OR f.valid_from > coalesce(as_of, now()) - make_interval(days => memory.scope_opt(p_scope, 'fact_ttl_days', NULL)::int))
  ORDER BY f.predicate;
END $$;

-- Facts from a finished run's read results (scope option facts: true). Subject = the call's arguments,
-- predicate = tool.field; personal data and secrets are skipped (scope option allow_pii lifts the PII check).
CREATE OR REPLACE FUNCTION memory.extract_facts(p_run uuid, p_scope text) RETURNS int LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; s record; subj text; row jsonb; l record; n int := 0; allow_pii boolean;
BEGIN
  IF NOT agentsql.trusted() THEN PERFORM agentsql.require_run_operator(p_run, 'learn from it'); END IF;
  SELECT * INTO r FROM agentsql.runs WHERE run_id = p_run;
  allow_pii := coalesce(memory.scope_text(p_scope, 'allow_pii', r.tenant_id), 'false') = 'true';
  FOR s IN SELECT st.* FROM agentsql.steps st
           JOIN agentsql.tools t ON t.tenant_id = st.tenant_id AND t.name = st.tool_name
                AND (t.version = st.tool_version OR (st.tool_version IS NULL AND t.is_current))
           WHERE st.run_id = p_run AND st.status = 'committed' AND st.kind IN ('tool','subagent') AND t.side_effect = 'read' LOOP
    SELECT string_agg(e.key || '=' || (e.value #>> '{}'), ',' ORDER BY e.key) INTO subj
      FROM jsonb_each(CASE WHEN jsonb_typeof(s.args) = 'object' THEN s.args ELSE '{}' END) e WHERE jsonb_typeof(e.value) IN ('string','number','boolean');
    IF subj IS NULL THEN CONTINUE; END IF;
    row := CASE WHEN jsonb_typeof(s.result) = 'array' AND jsonb_array_length(s.result) = 1 THEN s.result->0
                WHEN jsonb_typeof(s.result) = 'object' THEN s.result END;
    IF row IS NULL OR jsonb_typeof(row) <> 'object' THEN CONTINUE; END IF;
    FOR l IN SELECT key, value FROM jsonb_each(row) WHERE jsonb_typeof(value) IN ('string','number','boolean') LOOP
      IF agentsql.contains_secret(l.value::text) THEN CONTINUE; END IF;
      IF NOT allow_pii AND (agentsql.contains_pii(l.value::text) OR l.key ~* '(email|phone|ssn|address|birth|password|card)') THEN CONTINUE; END IF;
      PERFORM memory.upsert_fact(p_scope, subj, s.tool_name || '.' || l.key, l.value, 1, 'tool', p_run, s.step_id, r.tenant_id);
      n := n + 1;
    END LOOP;
  END LOOP;
  RETURN n;
END $$;

-- ---------------------------------------------------------------- write path

-- Extract a plan from a finished run (events-first: runs/steps are already searchable; this adds structure).
CREATE OR REPLACE FUNCTION memory.extract_run(p_run uuid) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; v_scope text; b record; v_goal text; pid uuid; extractor text;
BEGIN
  IF NOT agentsql.trusted() THEN PERFORM agentsql.require_run_operator(p_run, 'learn from it'); END IF;
  SELECT * INTO r FROM agentsql.runs WHERE run_id = p_run;
  -- in an enforced tenant only what really happened is learned: a stubbed or mocked run's results
  -- were made up, and a shared scope would teach them to everyone
  IF agentsql.enforced(r.tenant_id) AND (r.sandbox_mode <> 'live' OR coalesce(jsonb_array_length(CASE WHEN jsonb_typeof(r.mocks) = 'array' THEN r.mocks END), 0) > 0) THEN
    RETURN NULL;
  END IF;
  SELECT a.memory_scope INTO v_scope FROM agentsql.agents a WHERE a.tenant_id = r.tenant_id AND a.name = r.agent_name AND a.version = r.agent_version;
  IF v_scope IS NULL THEN RETURN NULL; END IF;
  IF agentsql.enforced(r.tenant_id) AND NOT agentsql.has_privilege(r.tenant_id, 'agent:' || r.agent_name, 'memory_scope', v_scope, 'WRITE') THEN
    RETURN NULL;   -- the agent may not write there (any more)
  END IF;
  IF memory.scope_text(v_scope, 'facts', r.tenant_id) = 'true' THEN PERFORM memory.extract_facts(p_run, v_scope); END IF;
  SELECT * INTO b FROM memory.build_plan(p_run);
  IF b.plan IS NULL THEN RETURN NULL; END IF;
  v_goal := memory.normalize_goal(memory.goal_text(r.input));
  INSERT INTO memory.plans (tenant_id, scope, goal_text, goal_hash, goal_embedding, plan, plan_hash, gherkin, structure_sig)
  VALUES (r.tenant_id, v_scope, v_goal, md5(v_goal), memory.embed(v_goal), b.plan, md5(b.plan::text), memory.plan_gherkin(b.plan), memory.structure_sig(b.plan))
  ON CONFLICT ON CONSTRAINT plans_tenant_id_scope_goal_hash_plan_hash_key DO UPDATE SET last_used_at = now()
  RETURNING plans.plan_id INTO pid;
  INSERT INTO memory.plan_provenance (plan_id, run_id, success, cost_usd, steps, node_steps)
  VALUES (pid, p_run, r.status = 'succeeded', r.cost_usd, r.step_count, b.node_steps)
  ON CONFLICT (plan_id, run_id) DO UPDATE SET success = EXCLUDED.success, node_steps = EXCLUDED.node_steps;
  PERFORM memory.recompute_plan(pid);
  PERFORM memory.refresh_goal_graph(r.tenant_id, v_scope, md5(v_goal));
  -- Cheap-model wording in the background, once per plan, for plans that worked.
  extractor := memory.scope_text(v_scope, 'extractor_model', r.tenant_id);
  IF extractor IS NOT NULL AND r.status = 'succeeded'
     AND NOT EXISTS (SELECT 1 FROM memory.extraction_jobs j WHERE j.plan_id = pid AND j.status IN ('pending','running','done')) THEN
    INSERT INTO memory.extraction_jobs (tenant_id, scope, run_id, plan_id, model) VALUES (r.tenant_id, v_scope, p_run, pid, extractor)
    ON CONFLICT (plan_id, run_id) DO NOTHING;
  END IF;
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

CREATE OR REPLACE FUNCTION memory.refresh_plan_graph(p_plan uuid) RETURNS void LANGUAGE sql AS $$
  SELECT memory.refresh_goal_graph(tenant_id, scope, goal_hash) FROM memory.plans WHERE plan_id = p_plan
    AND (tenant_id = agentsql.tenant() OR agentsql.trusted())
$$;

CREATE OR REPLACE FUNCTION memory.record_feedback(p_run uuid, success boolean) RETURNS void LANGUAGE plpgsql AS $$
DECLARE pid uuid;
BEGIN
  IF NOT agentsql.trusted() THEN PERFORM agentsql.require_run_operator(p_run, 'record its outcome'); END IF;
  FOR pid IN UPDATE memory.plan_provenance SET success = record_feedback.success WHERE run_id = p_run RETURNING plan_id LOOP
    PERFORM memory.recompute_plan(pid);
    PERFORM memory.refresh_plan_graph(pid);
  END LOOP;
END $$;

-- Promoting or retiring a plan by hand changes what agents reuse: ALTER on its memory scope.
CREATE OR REPLACE FUNCTION memory.promote_plan(p_plan uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentsql.require('memory_scope', p.scope, 'ALTER', NULL, p.tenant_id) FROM memory.plans p WHERE p.plan_id = p_plan;
  UPDATE memory.plans SET status = 'promoted', retired_reason = NULL WHERE plan_id = p_plan;
  PERFORM memory.refresh_plan_graph(p_plan);
END $$;
CREATE OR REPLACE FUNCTION memory.retire_plan(p_plan uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentsql.require('memory_scope', p.scope, 'ALTER', NULL, p.tenant_id) FROM memory.plans p WHERE p.plan_id = p_plan;
  UPDATE memory.plans SET status = 'retired', retired_reason = 'manual' WHERE plan_id = p_plan;
  PERFORM memory.refresh_plan_graph(p_plan);
END $$;

-- Remove everything learned from one run: its provenance, facts and extraction jobs; plans left
-- with no evidence are deleted and the rest rescored.
CREATE OR REPLACE FUNCTION memory.forget_run(p_run uuid) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE pid uuid; nf int; np int := 0; g record;
BEGIN
  IF (agentsql.require_run_operator(p_run, 'forget', true)).run_id IS NULL AND EXISTS (SELECT 1 FROM agentsql.runs WHERE run_id = p_run) THEN
    RETURN jsonb_build_object('facts', 0, 'plans_deleted', 0);   -- another tenant's run
  END IF;
  PERFORM memory.forget_in_proofs((SELECT r.tenant_id FROM agentsql.runs r WHERE r.run_id = p_run), p_run);
  DELETE FROM memory.facts WHERE source_run_id = p_run;
  GET DIAGNOSTICS nf = ROW_COUNT;
  DELETE FROM memory.fact_reads WHERE run_id = p_run;
  DELETE FROM memory.rests_on WHERE run_id = p_run;
  DELETE FROM memory.extraction_jobs WHERE run_id = p_run;
  FOR pid IN DELETE FROM memory.plan_provenance WHERE run_id = p_run RETURNING plan_id LOOP
    SELECT tenant_id, scope, goal_hash INTO g FROM memory.plans WHERE plan_id = pid;
    IF NOT EXISTS (SELECT 1 FROM memory.plan_provenance WHERE plan_id = pid) THEN
      UPDATE agentsql.runs SET plan_id = NULL WHERE plan_id = pid;
      DELETE FROM memory.plans WHERE plan_id = pid;
      np := np + 1;
    ELSE
      PERFORM memory.recompute_plan(pid);
    END IF;
    PERFORM memory.refresh_goal_graph(g.tenant_id, g.scope, g.goal_hash);
  END LOOP;
  DELETE FROM memory.match_log WHERE run_id = p_run;
  RETURN jsonb_build_object('facts', nf, 'plans_deleted', np);
END $$;

-- ---------------------------------------------------------------- background extraction (cheap model)

-- Claim one extraction job. Returns the job with everything the model needs, or NULL.
CREATE OR REPLACE FUNCTION memory.claim_extraction(p_worker text, lease_seconds int DEFAULT 120) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE j memory.extraction_jobs; p memory.plans; r agentsql.runs; a agentsql.agents; m agentsql.models; pv memory.plan_provenance; trace jsonb; pol jsonb;
BEGIN
  PERFORM agentsql.require_unasserted('claim_extraction');   -- executor-only
  SELECT * INTO j FROM memory.extraction_jobs
   WHERE (status = 'pending' OR (status = 'running' AND lease_until < now())) AND attempts < 3
   ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE memory.extraction_jobs SET status = 'running', worker = p_worker, attempts = attempts + 1,
         lease_until = now() + make_interval(secs => lease_seconds) WHERE job_id = j.job_id;
  SELECT * INTO p FROM memory.plans WHERE plan_id = j.plan_id;
  SELECT * INTO r FROM agentsql.runs WHERE run_id = j.run_id;
  SELECT * INTO a FROM agentsql.agents WHERE tenant_id = r.tenant_id AND name = r.agent_name AND version = r.agent_version;
  SELECT * INTO m FROM agentsql.models WHERE tenant_id = j.tenant_id AND name = j.model;
  SELECT * INTO pv FROM memory.plan_provenance WHERE plan_id = j.plan_id AND run_id = j.run_id;
  SELECT coalesce(jsonb_agg(jsonb_build_object('node', n->>'id', 'tool', n->>'tool', 'args', s.args,
           'result', CASE WHEN length(s.result::text) > 1500 THEN to_jsonb(left(s.result::text, 1500) || '…') ELSE s.result END) ORDER BY o), '[]')
    INTO trace
  FROM jsonb_array_elements(p.plan->'nodes') WITH ORDINALITY q(n, o)
  JOIN agentsql.steps s ON s.step_id = pv.node_steps[o::int]
  WHERE n->>'kind' IN ('tool','subagent');
  SELECT coalesce(jsonb_agg(DISTINCT jsonb_build_object('tool', po.phase_tool, 'rule', po.message)), '[]') INTO pol
  FROM agentsql.policies po
  WHERE po.tenant_id = j.tenant_id AND po.enabled AND po.message IS NOT NULL
    AND po.phase_tool IN (SELECT n->>'tool' FROM jsonb_array_elements(p.plan->'nodes') n);
  RETURN jsonb_build_object('job_id', j.job_id, 'run_id', j.run_id, 'plan_id', j.plan_id, 'scope', j.scope,
    'model', to_jsonb(m), 'agent', jsonb_build_object('name', a.name, 'version', a.version, 'instructions', a.instructions),
    'goal', p.goal_text, 'request', r.input, 'plan', p.plan, 'trace', trace, 'output', r.output, 'policies', pol);
END $$;

-- Apply the model's wording. Rejected (and the template kept) unless every node has a scenario,
-- each tool scenario names its tool, and no text carries personal data, secrets or entity values.
CREATE OR REPLACE FUNCTION memory.apply_extraction(p_job uuid, p_worker text, result jsonb, cost numeric DEFAULT 0) RETURNS text LANGUAGE plpgsql AS $$
DECLARE j memory.extraction_jobs; p memory.plans; nodes jsonb := '[]'; n jsonb; sc jsonb; problem text; texts text; leak text; pv memory.plan_provenance; f jsonb;
BEGIN
  PERFORM agentsql.require_unasserted('apply_extraction');   -- executor-only
  SELECT * INTO j FROM memory.extraction_jobs WHERE job_id = p_job FOR UPDATE;
  IF NOT FOUND OR j.status <> 'running' OR j.worker IS DISTINCT FROM p_worker THEN
    PERFORM agentsql.raise('MEM101', 'extraction job not held by this worker');
  END IF;
  SELECT * INTO p FROM memory.plans WHERE plan_id = j.plan_id;
  SELECT * INTO pv FROM memory.plan_provenance WHERE plan_id = j.plan_id AND run_id = j.run_id;
  FOR n IN SELECT value FROM jsonb_array_elements(p.plan->'nodes') LOOP
    SELECT value INTO sc FROM jsonb_array_elements(coalesce(result->'scenarios', '[]')) WHERE value->>'node' = n->>'id' LIMIT 1;
    IF sc IS NULL OR coalesce(sc->>'name', '') = '' OR coalesce(sc->>'given', '') = '' OR coalesce(sc->>'when', '') = '' OR coalesce(sc->>'then', '') = '' THEN
      problem := format('no complete scenario for node %s', n->>'id'); EXIT;
    END IF;
    IF n->>'kind' IN ('tool','subagent') AND position(lower(n->>'tool') IN lower(sc->>'when')) = 0 THEN
      problem := format('scenario for node %s does not name tool %s in its When', n->>'id', n->>'tool'); EXIT;
    END IF;
    nodes := nodes || jsonb_build_array(n || jsonb_build_object('scenario', jsonb_build_object(
               'name', sc->>'name', 'given', sc->>'given', 'when', sc->>'when', 'then', sc->>'then')));
    sc := NULL;
  END LOOP;
  IF problem IS NULL THEN
    texts := coalesce(result->>'title', '') || ' ' || (SELECT string_agg((x.value->'scenario')::text, ' ') FROM jsonb_array_elements(nodes) x);
    IF agentsql.contains_pii(texts) OR agentsql.contains_secret(texts) THEN problem := 'scenario text contains personal data or a secret'; END IF;
  END IF;
  IF problem IS NULL THEN
    -- Entity values from the run must have become placeholders.
    SELECT v INTO leak FROM (
      SELECT DISTINCT s.args->>k.key AS v
      FROM agentsql.steps s CROSS JOIN LATERAL jsonb_object_keys(CASE WHEN jsonb_typeof(s.args) = 'object' THEN s.args ELSE '{}' END) k(key)
      WHERE s.step_id = ANY (pv.node_steps) AND jsonb_typeof(s.args->k.key) IN ('string','number')
      UNION
      SELECT x[1] FROM regexp_matches(memory.goal_text((SELECT input FROM agentsql.runs WHERE run_id = j.run_id)), '\m([A-Za-z]{1,4}-\d+)\M', 'g') x) vals
    WHERE length(v) >= 3 AND v !~ '^[a-z][a-z_ -]*$' AND position(lower(v) IN lower(texts)) > 0 LIMIT 1;
    IF leak IS NOT NULL THEN problem := format('scenario text contains the run''s value %s instead of a placeholder', leak); END IF;
  END IF;
  IF problem IS NOT NULL THEN
    UPDATE memory.extraction_jobs SET status = 'rejected', error = problem, cost_usd = cost_usd + cost, finished_at = now(), lease_until = NULL WHERE job_id = p_job;
    RETURN 'rejected';
  END IF;
  UPDATE memory.plans SET
    plan = jsonb_set(p.plan, '{nodes}', nodes) || CASE WHEN coalesce(result->>'title', '') <> '' THEN jsonb_build_object('title', result->>'title') ELSE '{}' END,
    title = nullif(result->>'title', ''), extracted_by = 'model', extraction_model = j.model
  WHERE plan_id = p.plan_id;
  UPDATE memory.plans SET gherkin = memory.plan_gherkin(plan) WHERE plan_id = p.plan_id;
  -- Facts the model found (lower confidence than tool facts); bad ones are skipped, not fatal.
  FOR f IN SELECT value FROM jsonb_array_elements(coalesce(result->'facts', '[]')) LOOP
    BEGIN
      IF coalesce(f->>'subject', '') <> '' AND coalesce(f->>'predicate', '') <> '' AND f ? 'object' THEN
        PERFORM memory.upsert_fact(j.scope, f->>'subject', f->>'predicate', f->'object', 0.7, 'model', j.run_id, NULL, j.tenant_id);
      END IF;
    EXCEPTION WHEN OTHERS THEN NULL;
    END;
  END LOOP;
  PERFORM memory.refresh_goal_graph(p.tenant_id, p.scope, p.goal_hash);
  UPDATE memory.extraction_jobs SET status = 'done', error = NULL, cost_usd = cost_usd + cost, finished_at = now(), lease_until = NULL WHERE job_id = p_job;
  RETURN 'done';
END $$;

CREATE OR REPLACE FUNCTION memory.fail_extraction(p_job uuid, p_worker text, err text, cost numeric DEFAULT 0) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentsql.require_unasserted('fail_extraction');   -- executor-only
  UPDATE memory.extraction_jobs SET status = CASE WHEN attempts >= 3 THEN 'failed' ELSE 'pending' END,
         error = err, cost_usd = memory.extraction_jobs.cost_usd + cost, lease_until = NULL, finished_at = CASE WHEN attempts >= 3 THEN now() END
  WHERE job_id = p_job AND worker = p_worker AND status = 'running';
END $$;

-- ---------------------------------------------------------------- read path

-- Plan retrieval. Modes: identical, closest, structural, identical_then_closest, auto (all three in turn).
--   identical  — same normalized goal; active/promoted plans scoring at least min_success.
--   closest    — similar goal (embedding cosine >= min_similarity), ranked by similarity × score.
--   structural — a tool flow that worked across at least two different goals, with pooled evidence,
--                for goals only loosely similar (cosine >= scope option structural_min_similarity, default 0.3).
-- Each row carries the goal's merged graph (all remembered paths with branch conditions).
DROP FUNCTION IF EXISTS memory.match_plan(text, text, text, numeric, int, float8, uuid);
-- Closest and structural matches compare goals by meaning when the caller passes the goal's vector
-- (p_embedding, from the executor's embedding model p_model) and a plan has one from that model;
-- otherwise by words (memory.embed).
DROP FUNCTION IF EXISTS memory.match_plan(text, text, text, numeric, int, float8, uuid);
CREATE OR REPLACE FUNCTION memory.match_plan(goal text, p_scope text, mode text DEFAULT 'identical_then_closest',
                                             min_success numeric DEFAULT 0.6, k int DEFAULT 3, min_similarity float8 DEFAULT 0.6,
                                             p_run uuid DEFAULT NULL, p_embedding float8[] DEFAULT NULL, p_model text DEFAULT NULL)
RETURNS TABLE (plan_id uuid, match_kind text, similarity float8, score numeric, uses int, plan jsonb, gherkin text, graph jsonb, structure_sig text)
LANGUAGE plpgsql AS $$
DECLARE g text := memory.normalize_goal(goal); e float8[] := memory.embed(goal); got int := 0; rec record; ids jsonb := '[]'; kind_used text;
  -- the run's tenant when matching for a run (executor connections carry no tenant setting)
  tn text := coalesce((SELECT r.tenant_id FROM agentsql.runs r WHERE r.run_id = p_run), agentsql.tenant());
  smin float8 := memory.scope_opt(p_scope, 'structural_min_similarity', 0.3, tn);
BEGIN
  PERFORM memory.require_scope(p_scope, 'READ', p_run);
  IF mode IN ('identical','identical_then_closest','auto') THEN
    FOR rec IN SELECT p.plan_id, p.score, p.uses, p.plan, p.gherkin, gg.graph, p.structure_sig
      FROM memory.plans p LEFT JOIN memory.goal_graphs gg ON gg.tenant_id = p.tenant_id AND gg.scope = p.scope AND gg.goal_hash = p.goal_hash
      WHERE p.tenant_id = tn AND p.scope = p_scope AND p.goal_hash = md5(g)
        AND p.status IN ('active','promoted') AND p.score >= min_success
      ORDER BY (p.status = 'promoted') DESC, p.score DESC, p.uses DESC, p.plan_id LIMIT k LOOP
      plan_id := rec.plan_id; match_kind := 'identical'; similarity := 1.0; score := rec.score; uses := rec.uses;
      plan := rec.plan; gherkin := rec.gherkin; graph := rec.graph; structure_sig := rec.structure_sig;
      RETURN NEXT; got := got + 1; ids := ids || to_jsonb(rec.plan_id); kind_used := 'identical';
    END LOOP;
  END IF;
  IF got = 0 AND mode IN ('closest','identical_then_closest','auto') THEN
    FOR rec IN SELECT * FROM (
        SELECT p.plan_id, p.score, p.uses, p.plan, p.gherkin, gg.graph, p.structure_sig, memory.goal_similarity(p, e, p_embedding, p_model) AS sim
        FROM memory.plans p LEFT JOIN memory.goal_graphs gg ON gg.tenant_id = p.tenant_id AND gg.scope = p.scope AND gg.goal_hash = p.goal_hash
        WHERE p.tenant_id = tn AND p.scope = p_scope AND p.status <> 'retired') c
      WHERE c.sim >= min_similarity
      ORDER BY c.sim * c.score DESC, c.plan_id LIMIT k LOOP
      plan_id := rec.plan_id; match_kind := 'closest'; similarity := rec.sim; score := rec.score; uses := rec.uses;
      plan := rec.plan; gherkin := rec.gherkin; graph := rec.graph; structure_sig := rec.structure_sig;
      RETURN NEXT; got := got + 1; ids := ids || to_jsonb(rec.plan_id); kind_used := 'closest';
    END LOOP;
  END IF;
  IF got = 0 AND mode IN ('structural','auto') THEN
    FOR rec IN
      WITH members AS (
        SELECT p.*, memory.goal_similarity(p, e, p_embedding, p_model) AS sim FROM memory.plans p
        WHERE p.tenant_id = tn AND p.scope = p_scope AND p.status <> 'retired' AND p.structure_sig IS NOT NULL),
      flows AS (
        SELECT m.structure_sig AS sig, max(m.sim) AS sim, sum(m.uses) AS u, sum(m.successes) AS s, count(DISTINCT m.goal_hash) AS goals
        FROM members m GROUP BY m.structure_sig)
      SELECT rep.plan_id, round((f.s + 1)::numeric / (f.u + 2), 4) AS pooled, f.u::int AS u, rep.plan, rep.gherkin, f.sig, f.sim
      FROM flows f
      CROSS JOIN LATERAL (SELECT m.* FROM members m WHERE m.structure_sig = f.sig ORDER BY m.score DESC, m.uses DESC, m.plan_id LIMIT 1) rep
      WHERE f.goals >= 2 AND f.sim >= smin AND (f.s + 1)::numeric / (f.u + 2) >= min_success
      ORDER BY f.sim * ((f.s + 1)::numeric / (f.u + 2)) DESC, f.sig LIMIT k LOOP
      plan_id := rec.plan_id; match_kind := 'structural'; similarity := rec.sim; score := rec.pooled; uses := rec.u;
      plan := rec.plan; gherkin := rec.gherkin; graph := NULL; structure_sig := rec.sig;
      RETURN NEXT; got := got + 1; ids := ids || to_jsonb(rec.plan_id); kind_used := 'structural';
    END LOOP;
  END IF;
  INSERT INTO memory.match_log (tenant_id, run_id, scope, mode, goal, returned, match_kind) VALUES (tn, p_run, p_scope, mode, g, ids, kind_used);
END $$;

-- How a tool was used successfully in contexts like this one: argument sources ranked by
-- goal similarity × pooled success.
DROP FUNCTION IF EXISTS memory.match_procedure(text, text, text, int);
CREATE OR REPLACE FUNCTION memory.match_procedure(p_tool text, context text, p_scope text, k int DEFAULT 3)
RETURNS TABLE (args jsonb, after_tool text, uses int, success_rate numeric, similarity float8, example_goal text)
LANGUAGE plpgsql STABLE AS $$
BEGIN
  PERFORM memory.require_scope(p_scope, 'READ');
  RETURN QUERY
  WITH n AS (
    SELECT q.nd->'args' AS a,
           (SELECT string_agg(DISTINCT x->>'tool', '+') FROM jsonb_array_elements(p.plan->'nodes') x
             WHERE (x->>'group')::int = (q.nd->>'group')::int - 1) AS prev,
           p.uses, p.successes, p.goal_text, memory.cosine(p.goal_embedding, memory.embed(context)) AS sim
    FROM memory.plans p CROSS JOIN LATERAL jsonb_array_elements(p.plan->'nodes') q(nd)
    WHERE p.tenant_id = agentsql.tenant() AND p.scope = p_scope AND p.status <> 'retired' AND q.nd->>'tool' = p_tool)
  SELECT n.a, n.prev, sum(n.uses)::int, round((sum(n.successes) + 1)::numeric / (sum(n.uses) + 2), 4), max(n.sim),
         (array_agg(n.goal_text ORDER BY n.sim DESC))[1]
  FROM n GROUP BY n.a, n.prev
  ORDER BY max(n.sim) * (sum(n.successes) + 1)::numeric / (sum(n.uses) + 2) DESC
  LIMIT k;
END $$;

-- A plan as callers see it: no storage details.
-- A remembered plan in full: READ on its scope, as for get_plan.
CREATE OR REPLACE FUNCTION memory.plan_json(p_plan uuid) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE sc text; out jsonb;
BEGIN
  SELECT p.scope INTO sc FROM memory.plans p WHERE p.plan_id = p_plan AND p.tenant_id = agentsql.tenant();
  IF sc IS NULL THEN RETURN NULL; END IF;
  PERFORM memory.require_scope(sc, 'READ');
  SELECT jsonb_build_object('plan_id', p.plan_id, 'scope', p.scope, 'goal', p.goal_text, 'title', p.title, 'status', p.status,
           'score', p.score, 'uses', p.uses, 'successes', p.successes, 'avg_cost_usd', p.avg_cost_usd, 'avg_steps', p.avg_steps,
           'extracted_by', p.extracted_by, 'structure', p.structure_sig, 'plan', p.plan, 'gherkin', p.gherkin,
           'goal_graph', gg.graph, 'goal_gherkin', gg.gherkin)
  INTO out
  FROM memory.plans p LEFT JOIN memory.goal_graphs gg ON gg.tenant_id = p.tenant_id AND gg.scope = p.scope AND gg.goal_hash = p.goal_hash
  WHERE p.plan_id = p_plan AND p.tenant_id = agentsql.tenant();
  RETURN out;
END $$;

CREATE OR REPLACE FUNCTION memory.get_plan(p_plan uuid) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE sc text;
BEGIN
  SELECT p.scope INTO sc FROM memory.plans p WHERE p.plan_id = p_plan AND p.tenant_id = agentsql.tenant();
  IF sc IS NULL THEN RETURN NULL; END IF;
  PERFORM memory.require_scope(sc, 'READ');
  RETURN memory.plan_json(p_plan);
END $$;

-- ---------------------------------------------------------------- measuring memory

CREATE OR REPLACE FUNCTION memory.scope_runs(p_scope text)
RETURNS TABLE (run_id uuid, created_at timestamptz, status text, plan_source text, cost_usd numeric, step_count int, model_calls int)
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM memory.require_scope(p_scope, 'READ');   -- the runs on a scope are for those who may read it
  RETURN QUERY
SELECT r.run_id, r.created_at, r.status, coalesce(r.plan_source, 'none'), r.cost_usd, r.step_count, r.model_calls
  FROM agentsql.runs r JOIN agentsql.agents a ON a.tenant_id = r.tenant_id AND a.name = r.agent_name AND a.version = r.agent_version
  WHERE a.tenant_id = agentsql.tenant() AND a.memory_scope = p_scope AND r.parent_run_id IS NULL
    AND r.status IN ('succeeded','failed','budget_exceeded','timed_out','cancelled');
END $$;

DROP FUNCTION IF EXISTS memory.stats(text);
CREATE OR REPLACE FUNCTION memory.stats(p_scope text) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
BEGIN
  PERFORM memory.require_scope(p_scope, 'READ');
  RETURN memory.stats_json(p_scope);
END $$;
CREATE OR REPLACE FUNCTION memory.stats_json(p_scope text) RETURNS jsonb LANGUAGE sql STABLE AS $$
  WITH r AS (SELECT * FROM memory.scope_runs(p_scope)),
  by_src AS (
    SELECT plan_source AS src, count(*) AS n, count(*) FILTER (WHERE status = 'succeeded') AS ok,
           sum(cost_usd) AS cost, avg(step_count) AS steps, avg(model_calls) AS calls
    FROM r GROUP BY 1)
  SELECT jsonb_build_object(
    'plans', (SELECT count(*) FROM memory.plans WHERE tenant_id = agentsql.tenant() AND scope = p_scope),
    'active', (SELECT count(*) FROM memory.plans WHERE tenant_id = agentsql.tenant() AND scope = p_scope AND status IN ('active','promoted')),
    'plans_by_status', (SELECT coalesce(jsonb_object_agg(status, n), '{}') FROM (
        SELECT status, count(*) AS n FROM memory.plans WHERE tenant_id = agentsql.tenant() AND scope = p_scope GROUP BY 1) s),
    'branching_goals', (SELECT count(*) FROM memory.goal_graphs WHERE tenant_id = agentsql.tenant() AND scope = p_scope AND paths > 1),
    'runs', (SELECT count(*) FROM r),
    'reuse_rate', (SELECT round(count(*) FILTER (WHERE plan_source IN ('identical','closest','structural'))::numeric / nullif(count(*), 0), 4) FROM r),
    'runs_by_plan_source', (SELECT coalesce(jsonb_object_agg(src, n), '{}') FROM by_src),
    'success_rate_by_source', (SELECT coalesce(jsonb_object_agg(src, round(ok::numeric / nullif(n, 0), 4)), '{}') FROM by_src),
    'cost_per_success_by_source', (SELECT coalesce(jsonb_object_agg(src, round(cost / nullif(ok, 0), 6)), '{}') FROM by_src),
    'avg_steps_by_source', (SELECT coalesce(jsonb_object_agg(src, round(steps, 2)), '{}') FROM by_src),
    'avg_model_calls_by_source', (SELECT coalesce(jsonb_object_agg(src, round(calls, 2)), '{}') FROM by_src),
    'cost_per_success', (SELECT round(sum(cost_usd) / nullif(count(*) FILTER (WHERE status = 'succeeded'), 0), 6) FROM r),
    'extraction', (SELECT jsonb_build_object(
        'jobs', coalesce(jsonb_object_agg(status, n), '{}'), 'cost_usd', coalesce(sum(c), 0)) FROM (
        SELECT status, count(*) AS n, sum(cost_usd) AS c FROM memory.extraction_jobs
        WHERE tenant_id = agentsql.tenant() AND scope = p_scope GROUP BY 1) j),
    'facts', (SELECT count(*) FROM memory.facts WHERE tenant_id = agentsql.tenant() AND scope = p_scope AND valid_to IS NULL))
$$;

-- Reuse rate and cost per success over time: finished top-level runs in creation order, in batches.
DROP FUNCTION IF EXISTS memory.stats_series(text, int);
CREATE OR REPLACE FUNCTION memory.stats_series(p_scope text, batch int DEFAULT 10)
RETURNS TABLE (batch_no int, runs int, reuse_rate numeric, success_rate numeric, cost_per_success numeric, avg_model_calls numeric, avg_steps numeric)
LANGUAGE plpgsql STABLE AS $$
BEGIN
  PERFORM memory.require_scope(p_scope, 'READ');
  RETURN QUERY
  SELECT b::int, count(*)::int,
         round(count(*) FILTER (WHERE plan_source IN ('identical','closest','structural'))::numeric / count(*), 4),
         round(count(*) FILTER (WHERE status = 'succeeded')::numeric / count(*), 4),
         round(sum(cost_usd) / nullif(count(*) FILTER (WHERE status = 'succeeded'), 0), 6),
         round(avg(model_calls), 2), round(avg(step_count), 2)
  FROM (SELECT *, (row_number() OVER (ORDER BY created_at, run_id) - 1) / greatest(batch, 1) + 1 AS b FROM memory.scope_runs(p_scope)) x
  GROUP BY b ORDER BY b;
END $$;


-- Share a fact more widely: with everyone who uses the scope's agents (p_to NULL), or with a group (p_to). Whoever
-- may act for its owner (the person, a member of its group, an executor for their run, or an ADMIN) may, to a group
-- they're in or to everyone. It becomes that audience's fact for its subject and predicate (superseding theirs with
-- another value), and the narrower copy ends.
DROP FUNCTION IF EXISTS memory.share_fact(uuid);
DROP FUNCTION IF EXISTS memory.share_fact(uuid, uuid);
CREATE OR REPLACE FUNCTION memory.share_fact(p_fact uuid, p_run uuid DEFAULT NULL, p_to text DEFAULT NULL) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE f memory.facts; fid uuid;
BEGIN
  SELECT * INTO f FROM memory.facts WHERE fact_id = p_fact AND valid_to IS NULL
     AND (tenant_id = agentsql.tenant() OR (p_run IS NOT NULL AND agentsql.trusted()));
  IF f.fact_id IS NULL THEN PERFORM agentsql.raise('MEM203', 'no current fact with that id'); END IF;
  IF f.owner IS NULL OR f.owner IS NOT DISTINCT FROM p_to THEN RETURN f.fact_id; END IF;
  PERFORM memory.require_owner(f.owner, p_run);
  IF p_to IS NOT NULL THEN PERFORM memory.require_owner(p_to, p_run); END IF;   -- a group they're in
  -- as the caller (their run, if any), then with the original's provenance: only an executor may name a run
  fid := memory.upsert_fact(f.scope, f.subject, f.predicate, f.object, f.confidence, f.source, p_run, NULL, f.tenant_id, p_to, f.trust);
  UPDATE memory.facts SET source_run_id = f.source_run_id, source_step_id = f.source_step_id WHERE fact_id = fid AND fid <> f.fact_id;
  UPDATE memory.facts SET valid_to = now() WHERE fact_id = f.fact_id AND fid <> f.fact_id;
  -- what it was worked out from is the same
  UPDATE memory.rests_on x SET ref = fid::text WHERE x.kind = 'fact' AND x.ref = f.fact_id::text AND fid <> f.fact_id
     AND NOT EXISTS (SELECT 1 FROM memory.rests_on y WHERE y.kind = 'fact' AND y.ref = fid::text AND y.fact_id = x.fact_id);
  RETURN fid;
END $$;
