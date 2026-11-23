-- Evaluation objects. The runner (TypeScript) executes cases in a sandbox and scores them;
-- results live here, and agentsql.activate_agent_version() reads them as a deploy gate.

CREATE OR REPLACE FUNCTION agentsql.create_dataset(name text, description text DEFAULT NULL) RETURNS void LANGUAGE sql AS $$
  INSERT INTO agentsql.eval_datasets (name, description) VALUES (name, description)
  ON CONFLICT (tenant_id, name) DO UPDATE SET description = EXCLUDED.description
$$;

CREATE OR REPLACE FUNCTION agentsql.add_case(dataset text, input jsonb, expected jsonb DEFAULT NULL, options jsonb DEFAULT '{}')
RETURNS uuid LANGUAGE sql AS $$
  INSERT INTO agentsql.eval_cases (dataset, input, expected, expected_trajectory, expected_policy, mocks, tags, weight)
  VALUES (dataset, input, expected, options->'expected_trajectory', options->'expected_policy', options->'mocks',
          coalesce(ARRAY(SELECT jsonb_array_elements_text(options->'tags')), '{}'), coalesce((options->>'weight')::numeric, 1))
  RETURNING case_id
$$;

-- Build cases from real runs (e.g. human-labelled successes): input + output as expected.
-- The filter is SQL the caller writes (CREATE TOOL:sql, as for SQL tools). It only picks runs: it is
-- run read-only, in a subtransaction that is rolled back, and the copy is made afterwards.
CREATE OR REPLACE FUNCTION agentsql.dataset_from_runs(dataset text, filter_sql text) RETURNS int LANGUAGE plpgsql AS $$
DECLARE n int; ids uuid[];
BEGIN
  IF coalesce(btrim(filter_sql), '') NOT IN ('', 'true') THEN   -- "all the runs I may see" needs no SQL privilege
    PERFORM agentsql.require('tenant', '*', 'CREATE TOOL:sql', NULL, NULL, false, 'the filter is SQL you write');
  END IF;
  filter_sql := coalesce(nullif(btrim(filter_sql), ''), 'true');
  PERFORM agentsql.create_dataset(dataset);
  BEGIN
    SET LOCAL transaction_read_only = on;
    EXECUTE format('SELECT coalesce(array_agg(run_id), ''{}'') FROM agentsql.runs WHERE tenant_id = $1 AND (%s)', filter_sql)
      INTO ids USING agentsql.tenant();
    RAISE SQLSTATE 'AS998' USING MESSAGE = ids::text;
  EXCEPTION
    WHEN SQLSTATE 'AS998' THEN ids := SQLERRM::uuid[];
    WHEN OTHERS THEN PERFORM agentsql.raise('AS100', 'the filter did not run');
  END;
  -- only this tenant's succeeded runs, and only those the caller may see in full
  INSERT INTO agentsql.eval_cases (dataset, input, expected, tags)
  SELECT dataset_from_runs.dataset, r.input, r.output, ARRAY['from_run:' || r.run_id] FROM agentsql.runs r
  WHERE r.run_id = ANY (ids) AND r.tenant_id = agentsql.tenant() AND r.status = 'succeeded' AND agentsql.run_access(r.run_id) = 'trace';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

-- A sql scorer runs SQL its author writes (read-only): CREATE TOOL:sql, as for SQL tools.
CREATE OR REPLACE FUNCTION agentsql.create_scorer(name text, kind text, spec jsonb DEFAULT '{}') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF create_scorer.kind = 'sql' THEN
    PERFORM agentsql.require('tenant', '*', 'CREATE TOOL:sql', NULL, NULL, false, format('scorer %s runs SQL you write', create_scorer.name));
  END IF;
  INSERT INTO agentsql.scorers AS x (name, kind, spec) VALUES (create_scorer.name, create_scorer.kind, create_scorer.spec)
  ON CONFLICT ON CONSTRAINT scorers_pkey DO UPDATE SET kind = EXCLUDED.kind, spec = EXCLUDED.spec;
END $$;

CREATE OR REPLACE FUNCTION agentsql.create_eval(name text, agent text, dataset text, scorers jsonb,
                                                threshold numeric DEFAULT 0.9, aggregate text DEFAULT 'weighted_mean',
                                                settings jsonb DEFAULT '{"sandbox":"stub","memory":"off","repeats":1}')
RETURNS void LANGUAGE sql AS $$
  INSERT INTO agentsql.evals (name, agent_name, dataset, scorers, threshold, aggregate, settings)
  VALUES (name, agent, dataset, scorers, threshold, aggregate, settings)
  ON CONFLICT (tenant_id, name) DO UPDATE SET agent_name = EXCLUDED.agent_name, dataset = EXCLUDED.dataset, scorers = EXCLUDED.scorers,
    threshold = EXCLUDED.threshold, aggregate = EXCLUDED.aggregate, settings = EXCLUDED.settings
$$;

CREATE OR REPLACE FUNCTION agentsql.eval_start(p_eval text, p_version int DEFAULT NULL) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE e agentsql.evals; v int; id uuid;
BEGIN
  SELECT * INTO e FROM agentsql.evals WHERE tenant_id = agentsql.tenant() AND name = p_eval;
  IF e.name IS NULL THEN PERFORM agentsql.raise('AS101', format('eval "%s" not found', p_eval)); END IF;
  PERFORM agentsql.require('eval', e.name, 'RUN', NULL, e.tenant_id);
  -- the eval shows its dataset's cases: its owner must still hold VIEW on the dataset (a revoke since it
  -- was saved stops it) and INVOKE on its agent
  IF agentsql.enforced(e.tenant_id) THEN
    PERFORM agentsql.require('dataset', e.dataset, 'VIEW', coalesce(e.owner, agentsql.principal()), e.tenant_id, false, format('eval %s runs its cases', e.name));
    PERFORM agentsql.require('agent', e.agent_name, 'INVOKE', coalesce(e.owner, agentsql.principal()), e.tenant_id, false, format('eval %s runs it', e.name));
  END IF;
  v := coalesce(p_version, (SELECT version FROM agentsql.agents WHERE tenant_id = e.tenant_id AND name = e.agent_name AND is_current));
  INSERT INTO agentsql.eval_runs (eval_name, agent_name, agent_version, status, started_by) VALUES (e.name, e.agent_name, v, 'running', agentsql.principal())
  RETURNING eval_run_id INTO id;
  RETURN id;
END $$;

-- Recording a case and finishing an eval run are the eval runner's: RUN on the eval, in this tenant.
CREATE OR REPLACE FUNCTION agentsql.eval_record_case(p_eval_run uuid, p_case uuid, p_repeat int, p_run uuid, scores jsonb, score numeric, passed boolean, notes jsonb DEFAULT NULL)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE er agentsql.eval_runs; ds text; x agentsql.runs;
BEGIN
  PERFORM agentsql.require_eval_runner(p_eval_run);
  -- a result is for a case of this eval's dataset, from a run of the agent version under test made for it
  SELECT * INTO er FROM agentsql.eval_runs WHERE eval_run_id = p_eval_run;
  SELECT e.dataset INTO ds FROM agentsql.evals e WHERE e.tenant_id = er.tenant_id AND e.name = er.eval_name;
  IF NOT EXISTS (SELECT 1 FROM agentsql.eval_cases c WHERE c.case_id = p_case AND c.tenant_id = er.tenant_id AND c.dataset = ds) THEN
    PERFORM agentsql.raise('AS100', 'that case is not in this eval''s dataset');
  END IF;
  SELECT * INTO x FROM agentsql.runs WHERE run_id = p_run;
  IF p_run IS NULL AND agentsql.enforced(er.tenant_id) THEN PERFORM agentsql.raise('AS100', 'a result needs the run it scores'); END IF;
  IF p_run IS NOT NULL AND (x.tenant_id IS DISTINCT FROM er.tenant_id OR x.agent_name IS DISTINCT FROM er.agent_name
                            OR x.agent_version IS DISTINCT FROM er.agent_version OR x.tags->>'eval_run_id' IS DISTINCT FROM p_eval_run::text
                            OR x.tags->>'case_id' IS DISTINCT FROM p_case::text) THEN
    PERFORM agentsql.raise('AS100', 'that run is not this eval''s run of the case');
  END IF;
  INSERT INTO agentsql.eval_case_results (eval_run_id, case_id, repeat, run_id, scores, score, passed, notes)
  VALUES (p_eval_run, p_case, p_repeat, p_run, scores, score, passed, notes);
END $$;

CREATE OR REPLACE FUNCTION agentsql.require_eval_runner(p_eval_run uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE er agentsql.eval_runs;
BEGIN
  SELECT * INTO er FROM agentsql.eval_runs WHERE eval_run_id = p_eval_run;
  IF er.eval_run_id IS NULL OR (agentsql.enforced(er.tenant_id) AND er.tenant_id <> agentsql.tenant()) THEN
    PERFORM agentsql.raise('AS101', 'eval run not found');
  END IF;
  IF er.status <> 'running' THEN PERFORM agentsql.raise('AS100', 'eval run is already finished'); END IF;
  PERFORM agentsql.require('eval', er.eval_name, 'RUN', NULL, er.tenant_id);
  -- an eval run is recorded by whoever started it (or someone who may MANAGE the agent): RUN alone
  -- doesn't let anyone add results to another person's eval run
  IF agentsql.enforced(er.tenant_id) AND er.started_by IS DISTINCT FROM agentsql.principal()
     AND NOT agentsql.has_privilege(er.tenant_id, agentsql.principal(), 'agent', er.agent_name, 'MANAGE') THEN
    PERFORM agentsql.raise('AS450', format('permission denied: eval run %s was started by %s', p_eval_run, er.started_by));
  END IF;
END $$;

CREATE OR REPLACE FUNCTION agentsql.eval_finish(p_eval_run uuid) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE er agentsql.eval_runs; e agentsql.evals; sc numeric; by_scorer jsonb; cost numeric; st text;
BEGIN
  PERFORM agentsql.require_eval_runner(p_eval_run);
  SELECT * INTO er FROM agentsql.eval_runs WHERE eval_run_id = p_eval_run;
  SELECT * INTO e FROM agentsql.evals WHERE tenant_id = er.tenant_id AND name = er.eval_name;
  SELECT CASE e.aggregate
           WHEN 'min' THEN min(cr.score)
           WHEN 'pass_rate' THEN avg(cr.passed::int)
           ELSE sum(cr.score * c.weight) / nullif(sum(c.weight), 0) END
    INTO sc
  FROM agentsql.eval_case_results cr JOIN agentsql.eval_cases c ON c.case_id = cr.case_id
  WHERE cr.eval_run_id = p_eval_run;
  SELECT coalesce(jsonb_object_agg(k, v), '{}') INTO by_scorer FROM (
    SELECT kv.key AS k, round(avg((kv.value)::numeric), 4) AS v
    FROM agentsql.eval_case_results cr, jsonb_each_text(cr.scores) kv WHERE cr.eval_run_id = p_eval_run GROUP BY kv.key) x;
  SELECT coalesce(sum(r.cost_usd), 0) INTO cost FROM agentsql.eval_case_results cr JOIN agentsql.runs r ON r.root_run_id = cr.run_id
  WHERE cr.eval_run_id = p_eval_run;
  st := CASE WHEN sc IS NULL THEN 'error' WHEN sc >= e.threshold THEN 'passed' ELSE 'failed' END;
  UPDATE agentsql.eval_runs SET status = st, score = round(sc, 4), scores_by_scorer = by_scorer, cost_usd = cost, finished_at = now()
  WHERE eval_run_id = p_eval_run;
  RETURN jsonb_build_object('eval_run_id', p_eval_run, 'eval', e.name, 'agent', er.agent_name, 'agent_version', er.agent_version,
                            'status', st, 'score', round(sc, 4), 'threshold', e.threshold, 'scores_by_scorer', by_scorer, 'cost_usd', cost);
END $$;

-- SQL scorer: evaluates an expression over output, expected and run_id; must return a number 0..1.
-- score_sql runs an expression the caller writes: CREATE TOOL:sql, as for SQL tools. Eval runners
-- score with score_scorer, which runs the expression saved with the scorer (checked when it was saved).
-- Both run it read-only in a subtransaction that is rolled back; a failing expression scores 0, and its
-- error (which could quote data) isn't passed on. There is deliberately no shared helper taking an
-- expression: any function can be called directly.
DROP FUNCTION IF EXISTS agentsql.score_expr(text, jsonb, jsonb, uuid);
CREATE OR REPLACE FUNCTION agentsql.score_sql(expr text, output jsonb, expected jsonb, run_id uuid) RETURNS numeric LANGUAGE plpgsql AS $$
DECLARE v numeric;
BEGIN
  PERFORM agentsql.require('tenant', '*', 'CREATE TOOL:sql', NULL, NULL, false, 'the expression is SQL you write');
  BEGIN
    SET LOCAL transaction_read_only = on;
    EXECUTE format('SELECT (%s)::numeric FROM (SELECT $1::jsonb AS output, $2::jsonb AS expected, $3::uuid AS run_id) x', expr)
      INTO v USING output, expected, run_id;
    RAISE SQLSTATE 'AS998' USING MESSAGE = coalesce(v, 0)::text;
  EXCEPTION
    WHEN SQLSTATE 'AS998' THEN v := SQLERRM::numeric;
    WHEN OTHERS THEN v := 0;
  END;
  RETURN v;
END $$;

-- A saved sql scorer, on a run the caller may see in full (its own eval runs, say).
CREATE OR REPLACE FUNCTION agentsql.score_scorer(p_scorer text, output jsonb, expected jsonb, run_id uuid) RETURNS numeric LANGUAGE plpgsql AS $$
DECLARE sc agentsql.scorers; v numeric;
BEGIN
  SELECT * INTO sc FROM agentsql.scorers x WHERE x.tenant_id = agentsql.tenant() AND x.name = p_scorer;
  IF sc.name IS NULL OR sc.kind <> 'sql' THEN PERFORM agentsql.raise('AS101', format('sql scorer "%s" not found', p_scorer)); END IF;
  -- a saved scorer is run by those who may see it, or who run an eval that scores with it
  IF agentsql.enforced() AND NOT agentsql.trusted() AND NOT agentsql.has_privilege(agentsql.tenant(), agentsql.principal(), 'scorer', p_scorer, 'VIEW')
     AND NOT EXISTS (SELECT 1 FROM agentsql.evals e WHERE e.tenant_id = agentsql.tenant() AND e.scorers @> jsonb_build_array(jsonb_build_object('scorer', p_scorer))
                       AND agentsql.has_privilege(e.tenant_id, agentsql.principal(), 'eval', e.name, 'RUN')
                       AND agentsql.has_privilege(e.tenant_id, coalesce(e.owner, agentsql.principal()), 'scorer', p_scorer, 'VIEW')) THEN
    PERFORM agentsql.raise('AS450', format('permission denied: %s needs VIEW on scorer %s', agentsql.principal(), p_scorer));
  END IF;
  IF score_scorer.run_id IS NOT NULL AND agentsql.enforced() THEN PERFORM agentsql.require_run_access(score_scorer.run_id, 'trace'); END IF;
  BEGIN
    SET LOCAL transaction_read_only = on;
    EXECUTE format('SELECT (%s)::numeric FROM (SELECT $1::jsonb AS output, $2::jsonb AS expected, $3::uuid AS run_id) x', sc.spec->>'expr')
      INTO v USING output, expected, score_scorer.run_id;
    RAISE SQLSTATE 'AS998' USING MESSAGE = coalesce(v, 0)::text;
  EXCEPTION
    WHEN SQLSTATE 'AS998' THEN v := SQLERRM::numeric;
    WHEN OTHERS THEN v := 0;
  END;
  RETURN v;
END $$;

CREATE OR REPLACE FUNCTION agentsql.eval_report(p_eval_run uuid) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE e text; out jsonb;
BEGIN
  SELECT er.eval_name INTO e FROM agentsql.eval_runs er WHERE er.eval_run_id = p_eval_run AND er.tenant_id = agentsql.tenant();
  IF e IS NULL THEN RETURN NULL; END IF;
  PERFORM agentsql.require('eval', e, 'VIEW');
  SELECT to_jsonb(er) || jsonb_build_object('cases', (
    SELECT coalesce(jsonb_agg(jsonb_build_object('case_id', cr.case_id, 'repeat', cr.repeat, 'run_id', cr.run_id,
             'score', cr.score, 'passed', cr.passed, 'scores', cr.scores, 'notes', cr.notes, 'input', c.input) ORDER BY c.created_at), '[]')
    FROM agentsql.eval_case_results cr JOIN agentsql.eval_cases c ON c.case_id = cr.case_id WHERE cr.eval_run_id = er.eval_run_id))
  INTO out FROM agentsql.eval_runs er WHERE er.eval_run_id = p_eval_run;
  RETURN out;
END $$;
