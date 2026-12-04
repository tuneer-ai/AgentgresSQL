-- map_agent: run one of the agent's agent tools once per item of a list, a few at a time, as one call.
--
-- The model makes one map_agent call. The executor turns it into one step per item (kind 'subagent', pointing at
-- the map_agent step through map_step_id), and the gate checks each item as if it were its own call: arguments,
-- policies (step_count sees the items before it), approvals, budgets and grants. Allowed items start as sub-agent
-- runs, at most `concurrency` at once; when one finishes, the next starts right here in the database (from the
-- finishing child's resolve_child_wait), so the parent sleeps until every item is done. Then the executor gives
-- the model one result: every item's answer, or why it didn't run. Items never appear in the model's history.

-- At most this many items in one call (agent option max_map_items; never more than 1000).
CREATE OR REPLACE FUNCTION agentsql.max_map_items(a agentsql.agents) RETURNS int LANGUAGE sql IMMUTABLE AS $$
  SELECT least(greatest(coalesce((a.options->>'max_map_items')::int, 100), 1), 1000)
$$;

-- The gate's check of a map_agent call. NULL when the call is well formed.
CREATE OR REPLACE FUNCTION agentsql.map_agent_error(r agentsql.runs, a agentsql.agents, args jsonb) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE tgt text := args->>'agent'; lim int := agentsql.max_map_items(a); n int; src agentsql.tools; mine text;
BEGIN
  IF jsonb_typeof(args) IS DISTINCT FROM 'object' THEN RETURN 'map_agent needs {agent, inputs}'; END IF;
  SELECT string_agg(x.name, ', ' ORDER BY x.name) INTO mine FROM agentsql.tools x
  WHERE x.tenant_id = r.tenant_id AND x.is_current AND x.kind = 'agent' AND x.name = ANY (a.tools);
  IF tgt IS NULL OR NOT (tgt = ANY (a.tools))
     OR NOT EXISTS (SELECT 1 FROM agentsql.tools x WHERE x.tenant_id = r.tenant_id AND x.name = tgt AND x.is_current AND x.kind = 'agent') THEN
    RETURN format('map_agent: agent must be one of your agent tools (%s)', coalesce(mine, 'you have none'));
  END IF;
  IF r.depth + 1 > a.max_depth THEN RETURN 'max subagent depth reached'; END IF;
  IF (args ? 'inputs') = (args ? 'inputs_from') THEN
    RETURN 'map_agent needs inputs (a list) or inputs_from (a tool whose result is the list), one of the two';
  END IF;
  IF args ? 'inputs' THEN
    IF jsonb_typeof(args->'inputs') IS DISTINCT FROM 'array' OR jsonb_array_length(args->'inputs') = 0 THEN
      RETURN 'inputs must be a non-empty list';
    END IF;
    n := jsonb_array_length(args->'inputs');
    IF n > lim THEN
      RETURN format('map_agent takes at most %s items (agent option max_map_items); this call has %s: split the list', lim, n);
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(args->'inputs') e WHERE jsonb_typeof(e) <> 'object') THEN
      RETURN format('each input is an object of %s''s arguments', tgt);
    END IF;
  ELSE
    IF jsonb_typeof(args->'inputs_from') IS DISTINCT FROM 'object' OR coalesce(args->'inputs_from'->>'tool', '') = '' THEN
      RETURN 'inputs_from is {tool, args?, fields?}: a tool of yours that reads the list';
    END IF;
    SELECT * INTO src FROM agentsql.tools x WHERE x.tenant_id = r.tenant_id AND x.name = args->'inputs_from'->>'tool' AND x.is_current;
    IF src.name IS NULL OR src.kind = 'agent' OR src.side_effect <> 'read' THEN
      RETURN 'inputs_from.tool must be a tool of yours that only reads';
    END IF;
    IF args->'inputs_from' ? 'args' AND jsonb_typeof(args->'inputs_from'->'args') <> 'object' THEN
      RETURN 'inputs_from.args is an object of the tool''s arguments';
    END IF;
    IF args->'inputs_from' ? 'fields' AND (jsonb_typeof(args->'inputs_from'->'fields') <> 'object'
       OR EXISTS (SELECT 1 FROM jsonb_each(args->'inputs_from'->'fields') f WHERE jsonb_typeof(f.value) <> 'string')) THEN
      RETURN format('inputs_from.fields maps each of %s''s arguments to a column of the rows, such as {"ticket_id": "id"}', tgt);
    END IF;
  END IF;
  IF args ? 'concurrency' AND (jsonb_typeof(args->'concurrency') <> 'number'
     OR (args->>'concurrency')::numeric <> floor((args->>'concurrency')::numeric)
     OR (args->>'concurrency')::numeric NOT BETWEEN 1 AND a.max_fanout) THEN
    RETURN format('concurrency is a whole number from 1 to %s (the agent''s max_fanout)', a.max_fanout);
  END IF;
  IF args ? 'stop_after_failures' AND (jsonb_typeof(args->'stop_after_failures') <> 'number'
     OR (args->>'stop_after_failures')::numeric <> floor((args->>'stop_after_failures')::numeric)
     OR (args->>'stop_after_failures')::numeric < 1) THEN
    RETURN 'stop_after_failures is a whole number, 1 or more';
  END IF;
  RETURN NULL;
END $$;

-- The step that reads the list for inputs_from: an ordinary call of that tool, checked by the gate like any other.
CREATE OR REPLACE FUNCTION agentsql.exec_map_source(p_step uuid, executor text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE m agentsql.steps; r agentsql.runs; s agentsql.steps;
BEGIN
  PERFORM agentsql.require_unasserted('exec_map_source');   -- executor-only
  SELECT * INTO m FROM agentsql.steps WHERE step_id = p_step;
  r := agentsql.fence(m.run_id, executor);
  SELECT * INTO s FROM agentsql.steps WHERE map_step_id = p_step AND kind = 'tool';
  IF s.step_id IS NULL THEN
    INSERT INTO agentsql.steps (tenant_id, run_id, seq, group_seq, kind, tool_name, args, map_step_id)
    VALUES (r.tenant_id, r.run_id, m.seq, (m.group_seq + 1) * 100000, 'tool', m.args->'inputs_from'->>'tool',
            coalesce(m.args->'inputs_from'->'args', '{}'), p_step)
    RETURNING * INTO s;
  END IF;
  RETURN to_jsonb(s);
END $$;

-- One step per item, each through the gate. Does nothing if the items are already there (a resumed run).
CREATE OR REPLACE FUNCTION agentsql.exec_map_prepare(p_step uuid, executor text, p_inputs jsonb) RETURNS int LANGUAGE plpgsql AS $$
DECLARE m agentsql.steps; r agentsql.runs; a agentsql.agents; lim int; n int; e jsonb; i int := 0;
BEGIN
  PERFORM agentsql.require_unasserted('exec_map_prepare');   -- executor-only
  SELECT * INTO m FROM agentsql.steps WHERE step_id = p_step FOR UPDATE;
  r := agentsql.fence(m.run_id, executor);
  IF EXISTS (SELECT 1 FROM agentsql.steps WHERE map_step_id = p_step AND kind = 'subagent') THEN RETURN 0; END IF;
  SELECT * INTO a FROM agentsql.agents WHERE tenant_id = r.tenant_id AND name = r.agent_name AND version = r.agent_version;
  lim := agentsql.max_map_items(a);
  n := CASE WHEN jsonb_typeof(p_inputs) = 'array' THEN jsonb_array_length(p_inputs) ELSE 0 END;
  IF n = 0 THEN PERFORM agentsql.raise('AS100', 'the list is empty: there is nothing to run the agent on'); END IF;
  IF n > lim THEN
    PERFORM agentsql.raise('AS100', format('the list has %s items; map_agent takes at most %s (agent option max_map_items): narrow it down', n, lim));
  END IF;
  FOR e IN SELECT * FROM jsonb_array_elements(p_inputs) LOOP
    i := i + 1;
    INSERT INTO agentsql.steps (tenant_id, run_id, seq, group_seq, kind, tool_name, args, map_step_id)
    VALUES (r.tenant_id, r.run_id, m.seq, (m.group_seq + 1) * 100000 + i, 'subagent', m.args->>'agent',
            CASE WHEN jsonb_typeof(e) = 'object' THEN e ELSE jsonb_build_object('input', e) END, p_step);
  END LOOP;
  RETURN n;
END $$;

-- Start allowed items until `concurrency` are running. Called by the executor and, as each item's sub-agent
-- finishes, from resolve_child_wait, so the next item starts without waking the parent. Also where a call
-- stops early: after stop_after_failures failed items, or once the run's budget is spent (the rest are
-- skipped). The first item of a call starts alone for a few seconds, so the others can reuse the prompt
-- cache it writes (agent option map_stagger_ms, default 3000; 0 to start them together).
CREATE OR REPLACE FUNCTION agentsql.map_launch(p_map uuid) RETURNS int LANGUAGE plpgsql AS $$
DECLARE m agentsql.steps; r agentsql.runs; a agentsql.agents; it agentsql.steps; win int; stop int; stagger numeric;
        first boolean; started int := 0; spent numeric; cid uuid; why text;
BEGIN
  IF NOT agentsql.trusted() THEN RETURN 0; END IF;   -- a person's own session: the parent starts them when it resumes
  SELECT * INTO m FROM agentsql.steps WHERE step_id = p_map;
  IF m.status IS DISTINCT FROM 'running' THEN RETURN 0; END IF;
  SELECT * INTO r FROM agentsql.runs WHERE run_id = m.run_id;
  IF agentsql.is_terminal(r.status) THEN RETURN 0; END IF;
  SELECT * INTO a FROM agentsql.agents WHERE tenant_id = r.tenant_id AND name = r.agent_name AND version = r.agent_version;
  win := least(coalesce((m.args->>'concurrency')::int, a.max_fanout), a.max_fanout);
  stop := (m.args->>'stop_after_failures')::int;
  stagger := greatest(coalesce((a.options->>'map_stagger_ms')::numeric, 3000), 0);
  first := NOT EXISTS (SELECT 1 FROM agentsql.steps WHERE map_step_id = p_map AND kind = 'subagent' AND started_at IS NOT NULL);
  PERFORM set_config('agentsql.map_launching', p_map::text, true);
  LOOP
    why := NULL;
    IF stop IS NOT NULL AND (SELECT count(*) FROM agentsql.steps WHERE map_step_id = p_map AND kind = 'subagent' AND status = 'failed') >= stop THEN
      why := format('not run: %s items failed (stop_after_failures)', stop);
    ELSIF r.budget_usd IS NOT NULL THEN
      SELECT coalesce(sum(cost_usd), 0) INTO spent FROM agentsql.runs WHERE root_run_id = r.root_run_id;
      IF spent >= r.budget_usd THEN why := format('not run: the run budget of $%s was reached', r.budget_usd); END IF;
    END IF;
    IF why IS NOT NULL THEN
      UPDATE agentsql.steps SET status = 'cancelled', ended_at = clock_timestamp(), error = jsonb_build_object('class', 'skipped', 'message', why)
      WHERE map_step_id = p_map AND kind = 'subagent' AND status = 'allowed';
      EXIT;
    END IF;
    EXIT WHEN (SELECT count(*) FROM agentsql.steps WHERE map_step_id = p_map AND kind = 'subagent' AND status = 'running') >= win;
    SELECT * INTO it FROM agentsql.steps WHERE map_step_id = p_map AND kind = 'subagent' AND status = 'allowed' ORDER BY group_seq LIMIT 1;
    EXIT WHEN it.step_id IS NULL;
    UPDATE agentsql.steps SET status = 'running', attempt = attempt + 1, started_at = clock_timestamp(),
           idempotency_key = coalesce(idempotency_key, md5(run_id::text || ':' || seq || ':' || group_seq || ':' || coalesce(args::text, '')))
    WHERE step_id = it.step_id;
    cid := agentsql.start_run((SELECT x.target->>'agent' FROM agentsql.tools x WHERE x.tenant_id = r.tenant_id AND x.name = it.tool_name
                                 AND x.version = it.tool_version),
                              it.args, jsonb_build_object('parent_run_id', r.run_id, 'parent_step_id', it.step_id), r.invoker);
    INSERT INTO agentsql.waits (tenant_id, run_id, step_id, kind, spec)
    VALUES (r.tenant_id, r.run_id, it.step_id, 'child_runs', jsonb_build_object('mode', 'all', 'run_ids', jsonb_build_array(cid)));
    IF first AND started > 0 AND stagger > 0 THEN
      UPDATE agentsql.runs SET not_before = clock_timestamp() + make_interval(secs => stagger / 1000.0) WHERE run_id = cid AND status = 'runnable';
    END IF;
    started := started + 1;
    -- a sub-agent stopped as it started (a budget, a policy at run start): its item is done now
    IF agentsql.is_terminal((SELECT status FROM agentsql.runs WHERE run_id = cid)) THEN PERFORM agentsql.resolve_child_wait(it.step_id); END IF;
  END LOOP;
  PERFORM set_config('agentsql.map_launching', '', true);
  RETURN started;
END $$;

-- Where a map_agent call stands. 'running' and 'approval' mean the run waits; 'done' comes with the result.
CREATE OR REPLACE FUNCTION agentsql.exec_map_step(p_step uuid, executor text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE m agentsql.steps; r agentsql.runs; c record; res jsonb;
BEGIN
  PERFORM agentsql.require_unasserted('exec_map_step');   -- executor-only
  SELECT * INTO m FROM agentsql.steps WHERE step_id = p_step;
  PERFORM 1 FROM agentsql.runs WHERE run_id = m.run_id FOR UPDATE;   -- the same order as resolve_child_wait
  r := agentsql.fence(m.run_id, executor);
  PERFORM agentsql.map_launch(p_step);
  SELECT count(*) AS total, count(*) FILTER (WHERE status = 'committed') AS succeeded, count(*) FILTER (WHERE status = 'failed') AS failed,
         count(*) FILTER (WHERE status = 'blocked') AS blocked, count(*) FILTER (WHERE status = 'cancelled') AS skipped,
         count(*) FILTER (WHERE status = 'running') AS running, count(*) FILTER (WHERE status = 'awaiting_approval') AS awaiting,
         count(*) FILTER (WHERE status IN ('allowed', 'proposed')) AS queued
    INTO c FROM agentsql.steps WHERE map_step_id = p_step AND kind = 'subagent';
  IF c.running > 0 OR c.queued > 0 THEN
    RETURN jsonb_build_object('state', 'running', 'total', c.total, 'done', c.succeeded + c.failed + c.blocked + c.skipped, 'running', c.running, 'awaiting', c.awaiting);
  END IF;
  IF c.awaiting > 0 THEN RETURN jsonb_build_object('state', 'approval', 'total', c.total, 'awaiting', c.awaiting); END IF;
  SELECT jsonb_agg(jsonb_build_object('item', s.group_seq % 100000, 'input', s.args) || CASE s.status
           WHEN 'committed' THEN jsonb_build_object('ok', true, 'output', s.result)
           WHEN 'blocked' THEN jsonb_build_object('ok', false, 'blocked', (SELECT string_agg(p->>'message', '; ') FROM jsonb_array_elements(s.policy_result) p
                                                                           WHERE p->>'outcome' NOT IN ('pass', 'warn')))
           WHEN 'cancelled' THEN jsonb_build_object('ok', false, 'skipped', coalesce(s.error->>'message', 'cancelled'))
           ELSE jsonb_build_object('ok', false, 'error', coalesce(s.error->>'message', s.error->'children'->0->>'reason', s.error->'children'->0->>'status', 'failed')) END
         ORDER BY s.group_seq) INTO res
  FROM agentsql.steps s WHERE s.map_step_id = p_step AND s.kind = 'subagent';
  RETURN jsonb_build_object('state', 'done', 'result', jsonb_build_object('agent', m.args->>'agent', 'total', c.total, 'succeeded', c.succeeded,
           'failed', c.failed, 'blocked', c.blocked, 'skipped', c.skipped, 'results', coalesce(res, '[]')));
END $$;
