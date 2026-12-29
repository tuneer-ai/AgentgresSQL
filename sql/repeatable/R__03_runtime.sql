-- Runtime API: starting runs, executor functions (exec_*), waits, approvals, subagents, reaper, replay.

CREATE OR REPLACE FUNCTION agentsql.is_terminal(s text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT s IN ('succeeded','failed','cancelled','budget_exceeded','timed_out')
$$;

CREATE OR REPLACE FUNCTION agentsql.runs_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF agentsql.is_terminal(OLD.status) AND NEW.status <> OLD.status THEN
    PERFORM agentsql.raise('AS002', format('run %s is %s and cannot become %s', OLD.run_id, OLD.status, NEW.status));
  END IF;
  IF agentsql.is_terminal(NEW.status) AND NOT agentsql.is_terminal(OLD.status) THEN
    NEW.ended_at := coalesce(NEW.ended_at, clock_timestamp());
    NEW.lease_owner := NULL; NEW.lease_expires_at := NULL;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS runs_guard ON agentsql.runs;
CREATE TRIGGER runs_guard BEFORE UPDATE OF status ON agentsql.runs FOR EACH ROW EXECUTE FUNCTION agentsql.runs_guard();

-- ---------------------------------------------------------------- starting runs
-- Start a run. This is the public entry point: it checks every option a caller can set, then
-- agentsql.start_run does the work as the caller. Subagent runs (parent_run_id) are started only by
-- the executor, through exec_spawn_children.
CREATE OR REPLACE FUNCTION agentsql.run_agent(agent text, input jsonb, p_opts jsonb DEFAULT '{}')
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE prev text; rid uuid;
BEGIN
  IF p_opts ? 'parent_run_id' OR p_opts ? 'parent_step_id' THEN
    PERFORM agentsql.raise('AS100', 'parent_run_id and parent_step_id are set by the executor for subagent runs');
  END IF;
  PERFORM agentsql.check_run_options(agentsql.tenant(), agent, coalesce(p_opts, '{}'));
  IF p_opts ? 'thread_id' THEN
    PERFORM agentsql.require_thread_access((p_opts->>'thread_id')::uuid, 'OPERATE');
    PERFORM agentsql.require_thread_access((p_opts->>'thread_id')::uuid, 'VIEW TRACE');   -- the run reads the conversation
  END IF;
  -- start_run is internal (it trusts its options): called, once checked, as AgentSQL's own work
  prev := coalesce(current_setting('agentsql.internal', true), '');
  PERFORM set_config('agentsql.internal', '1', true);
  rid := agentsql.start_run(agent, input, p_opts, agentsql.principal());
  PERFORM set_config('agentsql.internal', prev, true);
  RETURN rid;
END $$;

-- Options that could widen what a run may do or see need more than INVOKE: another model needs USE
-- on it; a bigger budget or more memory access than the agent's needs ALTER on the agent; replaying a
-- run needs VIEW TRACE on it (a stub replay hands its recorded results to the new run).
DROP FUNCTION IF EXISTS agentsql.check_run_options(text, text, jsonb);
-- p_principal: whom the run will act for (default: the caller).
CREATE OR REPLACE FUNCTION agentsql.check_run_options(p_tenant text, p_agent text, p_opts jsonb, p_principal text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
DECLARE a agentsql.agents; rank_of jsonb := '{"off":0,"read":1,"read_write":2}';
BEGIN
  -- options a run can't start with are refused when they are given (a thread's are stored and used later)
  IF p_opts->>'sandbox' IS NOT NULL AND p_opts->>'sandbox' NOT IN ('live','shadow','stub') THEN
    PERFORM agentsql.raise('AS100', format('sandbox mode "%s" is not supported (live, shadow, stub)', p_opts->>'sandbox'));
  END IF;
  IF p_opts->>'priority' IS NOT NULL AND p_opts->>'priority' NOT IN ('interactive','batch') THEN
    PERFORM agentsql.raise('AS100', format('priority "%s" is not supported (interactive, batch)', p_opts->>'priority'));
  END IF;
  -- a replay reads the recorded results of the run it replays: that run must be in this tenant,
  -- open or not (an open tenant can't replay an enforced one's runs)
  IF p_opts->>'replay_of' IS NOT NULL AND NOT EXISTS (SELECT 1 FROM agentsql.runs x WHERE x.run_id = (p_opts->>'replay_of')::uuid AND x.tenant_id = p_tenant) THEN
    PERFORM agentsql.raise('AS101', 'run to replay not found');
  END IF;
  IF NOT agentsql.enforced(p_tenant) THEN RETURN; END IF;
  IF p_principal IS NOT NULL AND p_principal IS DISTINCT FROM agentsql.principal() AND p_opts ? 'replay_of' THEN
    PERFORM agentsql.raise('AS100', 'replay_of can''t be set for someone else (a thread''s options can''t replay runs)');
  END IF;
  SELECT * INTO a FROM agentsql.agents x WHERE x.tenant_id = p_tenant AND x.name = p_agent AND x.is_current;
  IF a.name IS NULL THEN RETURN; END IF;   -- start_run reports a missing agent
  IF p_opts ? 'agent_version' AND (p_opts->>'agent_version')::int IS DISTINCT FROM a.version THEN
    PERFORM agentsql.require('agent', p_agent, 'ALTER', p_principal, p_tenant, false, 'to run a version that isn''t current (a candidate waiting on its eval, or an old one)');
  END IF;
  IF p_opts->>'model' IS NOT NULL AND p_opts->>'model' IS DISTINCT FROM a.model THEN
    PERFORM agentsql.require('model', p_opts->>'model', 'USE', p_principal, p_tenant, false, 'to run an agent on another model');
  END IF;
  IF p_opts ? 'budget_usd' AND (a.budget_usd IS NULL OR (p_opts->>'budget_usd')::numeric > a.budget_usd) THEN
    PERFORM agentsql.require('agent', p_agent, 'ALTER', p_principal, p_tenant, false, 'to raise its budget for a run');
  END IF;
  -- a replay is started with replay_run, which checks the run it replays (and passes replay_of on as
  -- AgentSQL's own work). Made-up tool results (mocks, stub and shadow mode) need no privilege: steps
  -- with them are marked synthetic, and policies count those only when the run's starter may ALTER the
  -- policy being evaluated (V0007, made_up_counts)
  IF p_opts ? 'replay_of' AND NOT agentsql.trusted() THEN
    PERFORM agentsql.raise('AS100', 'replay a run with replay_run');
  END IF;
  IF agentsql.run_memory_option(p_opts) IS NOT NULL AND coalesce((rank_of->>agentsql.run_memory_option(p_opts))::int, 9) > coalesce((rank_of->>a.memory_mode)::int, 0) THEN
    PERFORM agentsql.require('agent', p_agent, 'ALTER', p_principal, p_tenant, false, 'to give a run more memory access than the agent has');
  END IF;
  IF p_opts->>'replay_of' IS NOT NULL THEN
    PERFORM agentsql.require_run_access((p_opts->>'replay_of')::uuid, 'trace');
  END IF;
END $$;

-- The work of starting a run, as p_invoker (the INVOKE check is the runs insert trigger's). Called by
-- run_agent, send_message, continue_thread, replay_run and exec_spawn_children, which have checked
-- what they let callers choose.
CREATE OR REPLACE FUNCTION agentsql.start_run(agent text, input jsonb, p_opts jsonb, p_invoker text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE
  a agentsql.agents; parent agentsql.runs; r agentsql.runs; rid uuid; d jsonb; b record; spent numeric;
BEGIN
  p_opts := coalesce(p_opts, '{}');
  -- start_run trusts its options (thread, version, budget, replay...): callers start runs with run_agent,
  -- send_message or replay_run, which check them first
  PERFORM agentsql.require_trusted('start_run');
  IF p_opts ? 'idempotency_key' THEN
    -- the same key from the same person is the same run; nobody else's run is found this way
    SELECT x.run_id INTO rid FROM agentsql.runs x WHERE x.tenant_id = agentsql.tenant() AND x.idempotency_key = p_opts->>'idempotency_key'
      AND x.invoker IS NOT DISTINCT FROM p_invoker;
    IF rid IS NOT NULL THEN
      -- ... and for the same agent and conversation: an old run doesn't become another thread's run
      IF NOT EXISTS (SELECT 1 FROM agentsql.runs x WHERE x.run_id = rid AND x.agent_name = agent
                     AND x.thread_id IS NOT DISTINCT FROM (p_opts->>'thread_id')::uuid) THEN
        PERFORM agentsql.raise('AS100', 'that idempotency key was used for another run');
      END IF;
      RETURN rid;
    END IF;
  END IF;
  IF p_opts ? 'parent_run_id' THEN
    SELECT * INTO parent FROM agentsql.runs WHERE run_id = (p_opts->>'parent_run_id')::uuid;
  END IF;
  IF p_opts ? 'agent_version' THEN
    SELECT * INTO a FROM agentsql.agents x WHERE x.tenant_id = coalesce(parent.tenant_id, agentsql.tenant()) AND x.name = agent AND x.version = (p_opts->>'agent_version')::int;
  ELSE
    SELECT * INTO a FROM agentsql.agents x WHERE x.tenant_id = coalesce(parent.tenant_id, agentsql.tenant()) AND x.name = agent AND x.is_current;
  END IF;
  IF a.name IS NULL THEN PERFORM agentsql.raise('AS101', format('agent "%s" not found', agent)); END IF;
  IF p_opts->>'sandbox' IS NOT NULL AND p_opts->>'sandbox' NOT IN ('live','shadow','stub') THEN
    PERFORM agentsql.raise('AS100', format('sandbox mode "%s" is not supported (live, shadow, stub)', p_opts->>'sandbox'));
  END IF;

  rid := gen_random_uuid();
  INSERT INTO agentsql.runs (run_id, tenant_id, root_run_id, parent_run_id, parent_step_id, depth, agent_name, agent_version,
      model_name, invoker, input, priority, memory_mode, replay_of, sandbox_mode, mocks, idempotency_key, tags, budget_usd, deadline_at, thread_id)
  VALUES (rid, a.tenant_id, coalesce(parent.root_run_id, rid), parent.run_id, (p_opts->>'parent_step_id')::uuid,
      coalesce(parent.depth + 1, 0), a.name, a.version, coalesce(p_opts->>'model', a.model),
      coalesce(parent.invoker, p_invoker), input,
      coalesce(p_opts->>'priority', parent.priority, 'interactive'),
      coalesce(agentsql.run_memory_option(p_opts), a.memory_mode), (p_opts->>'replay_of')::uuid,
      coalesce(p_opts->>'sandbox', parent.sandbox_mode, 'live'), coalesce(p_opts->'mocks', parent.mocks),
      p_opts->>'idempotency_key', coalesce(p_opts->'tags', '{}'),
      coalesce((p_opts->>'budget_usd')::numeric, a.budget_usd),
      -- a subagent ends at least 2 minutes before its parent (and has at least 1), so the parent gets a turn
      -- to answer with what it has, rather than timing out while it waits
      CASE WHEN parent.deadline_at IS NULL THEN now() + a.timeout
           ELSE least(now() + a.timeout, greatest(now() + interval '1 minute', parent.deadline_at - interval '2 minutes')) END,
      coalesce((p_opts->>'thread_id')::uuid, parent.thread_id))
  RETURNING * INTO r;

  -- period budgets
  FOR b IN SELECT * FROM agentsql.budgets x WHERE x.tenant_id = r.tenant_id
             AND (x.scope_kind = 'tenant' OR (x.scope_kind = 'agent' AND x.scope_value = r.agent_name)) LOOP
    SELECT coalesce(sum(cost_usd), 0) INTO spent FROM agentsql.runs x
    WHERE x.tenant_id = r.tenant_id AND (b.scope_kind = 'tenant' OR x.agent_name = b.scope_value)
      AND x.created_at >= date_trunc(b.period, now());
    IF spent >= b.limit_usd AND b.on_exceed = 'deny' THEN
      UPDATE agentsql.runs SET status = 'budget_exceeded', status_reason = format('budget "%s" exhausted ($%s of $%s this %s)', b.name, round(spent, 4), b.limit_usd, b.period)
      WHERE run_id = rid;
      RETURN rid;
    END IF;
  END LOOP;

  d := agentsql.eval_policies('on_run_start', r, NULL, agentsql.policy_ctx(r, NULL, input, 0), NULL);
  IF d->>'decision' <> 'allow' THEN
    UPDATE agentsql.runs SET status = 'failed', status_reason = 'blocked at run start: ' || coalesce((d->'results'->-1->>'message'), 'policy')
    WHERE run_id = rid;
    RETURN rid;
  END IF;
  UPDATE agentsql.runs SET status = 'runnable', status_reason = NULL WHERE run_id = rid;
  PERFORM pg_notify('agentsql_runnable', rid::text);
  RETURN rid;
END $$;

-- ---------------------------------------------------------------- executor functions
CREATE OR REPLACE FUNCTION agentsql.fence(p_run uuid, executor text) RETURNS agentsql.runs LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs;
BEGIN
  PERFORM agentsql.require_unasserted('fence');   -- executor-only
  SELECT * INTO r FROM agentsql.runs WHERE run_id = p_run;
  IF r.run_id IS NULL OR r.status <> 'running' OR r.lease_owner IS DISTINCT FROM executor OR r.lease_expires_at < now() THEN
    PERFORM agentsql.raise('AS500', format('executor %s does not hold the lease on run %s', executor, p_run));
  END IF;
  RETURN r;
END $$;

CREATE OR REPLACE FUNCTION agentsql.exec_claim_runs(executor text, lim int DEFAULT 10, lease_seconds int DEFAULT 60)
RETURNS SETOF agentsql.runs LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentsql.require_unasserted('exec_claim_runs');   -- executor-only
  INSERT INTO agentsql.executors (executor_id) VALUES (executor)
  ON CONFLICT (executor_id) DO UPDATE SET last_heartbeat = now();
  RETURN QUERY
  WITH c AS (
    SELECT x.run_id FROM agentsql.runs x WHERE x.status = 'runnable' AND (x.not_before IS NULL OR x.not_before <= now())
    ORDER BY (x.priority = 'interactive') DESC, x.created_at
    FOR UPDATE SKIP LOCKED LIMIT lim
  )
  UPDATE agentsql.runs r SET status = 'running', lease_owner = executor, executed_by = executor,
         lease_expires_at = now() + make_interval(secs => lease_seconds), attempt = r.attempt + 1,
         started_at = coalesce(r.started_at, clock_timestamp())
  FROM c WHERE r.run_id = c.run_id
  RETURNING r.*;
END $$;

-- Claim one specific run (for executors started per run, e.g. AWS Lambda invoked by the database).
-- Returns no row if the run is not runnable or another executor holds it.
CREATE OR REPLACE FUNCTION agentsql.exec_claim_run(executor text, p_run uuid, lease_seconds int DEFAULT 60)
RETURNS SETOF agentsql.runs LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentsql.require_unasserted('exec_claim_run');   -- executor-only
  INSERT INTO agentsql.executors (executor_id) VALUES (executor)
  ON CONFLICT (executor_id) DO UPDATE SET last_heartbeat = now();
  RETURN QUERY
  UPDATE agentsql.runs r SET status = 'running', lease_owner = executor, executed_by = executor,
         lease_expires_at = now() + make_interval(secs => lease_seconds), attempt = r.attempt + 1,
         started_at = coalesce(r.started_at, clock_timestamp())
  WHERE r.run_id = (SELECT x.run_id FROM agentsql.runs x WHERE x.run_id = p_run AND x.status = 'runnable'
                       AND (x.not_before IS NULL OR x.not_before <= now()) FOR UPDATE SKIP LOCKED)
  RETURNING r.*;
END $$;

CREATE OR REPLACE FUNCTION agentsql.exec_heartbeat(executor text, run_ids uuid[], lease_seconds int DEFAULT 60)
RETURNS uuid[] LANGUAGE plpgsql AS $$
DECLARE kept uuid[];
BEGIN
  PERFORM agentsql.require_unasserted('exec_heartbeat');   -- executor-only
  UPDATE agentsql.executors SET last_heartbeat = now() WHERE executor_id = executor;
  WITH u AS (
    UPDATE agentsql.runs SET lease_expires_at = now() + make_interval(secs => lease_seconds)
    WHERE run_id = ANY (run_ids) AND status = 'running' AND lease_owner = executor RETURNING run_id
  ) SELECT coalesce(array_agg(run_id), '{}') INTO kept FROM u;
  RETURN ARRAY(SELECT x FROM unnest(run_ids) x WHERE NOT x = ANY (kept));
END $$;

CREATE OR REPLACE FUNCTION agentsql.exec_context(p_run uuid, executor text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; a agentsql.agents; tools jsonb; steps jsonb; plan jsonb;
BEGIN
  PERFORM agentsql.require_unasserted('exec_context');   -- executor-only
  r := agentsql.fence(p_run, executor);
  SELECT * INTO a FROM agentsql.agents WHERE tenant_id = r.tenant_id AND name = r.agent_name AND version = r.agent_version;
  SELECT coalesce(jsonb_agg(jsonb_build_object('name', t.name, 'version', t.version, 'kind', t.kind, 'description', t.description,
           'params_schema', t.params_schema, 'body', t.body, 'target', t.target, 'side_effect', t.side_effect,
           'idempotency', t.idempotency, 'timeout_ms', t.timeout_ms, 'retry', t.retry, 'sandbox', t.sandbox,
           'max_result_bytes', t.max_result_bytes, 'ui', t.ui,
           -- AgentSQL Apps: the entity a tool is bound to, what it must leave true, and the entity's table
           'entity', t.entity, 'ensures', t.ensures, 'entity_def', CASE WHEN t.entity IS NOT NULL THEN agentsql.entity_def(t.tenant_id, t.entity) END,
           -- another agent's built tool: shown to the model once the run finds it in the feed
           'from_feed', t.built_by_agent IS NOT NULL AND t.built_by_agent <> a.name AND NOT (t.name = ANY (a.tools))
                        AND NOT (t.name = ANY (agentsql.skill_tools(r.tenant_id, agentsql.loaded_skills(r.run_id)))))), '[]')
    INTO tools FROM agentsql.tools t WHERE t.tenant_id = r.tenant_id AND t.is_current
      AND (t.name = ANY (a.tools) OR t.name = ANY (agentsql.skill_tools(r.tenant_id, agentsql.loaded_skills(r.run_id)))
           OR t.name = ANY (agentsql.agent_built_tools(r.tenant_id, a))   -- and code tools agents built (the feed's)
           OR t.name = ANY (agentsql.defined_actions(r.tenant_id, a.name))   -- and the actions it defined (define_action)
           OR t.name = ANY (agentsql.connection_tools(r.tenant_id, a.name))   -- and the tools of connected services (R__20)
           -- a direct agent (surfaces R__15, apps R__23) may call actions, connectors and connected services' tools
           OR (coalesce((a.options->>'direct')::boolean, false) AND agentsql.app_callable(t)));
  -- a map_agent call's items aren't the model's own calls: it sees the call and its combined result (R__22)
  SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY s.seq, s.group_seq), '[]') INTO steps FROM agentsql.steps s WHERE s.run_id = r.run_id AND s.map_step_id IS NULL;
  IF r.plan_id IS NOT NULL THEN
    -- the goal's merged graph comes along for identical matches with more than one remembered path
    SELECT jsonb_build_object('plan_id', p.plan_id, 'plan', p.plan, 'gherkin', p.gherkin, 'score', p.score, 'source', r.plan_source,
             'graph', CASE WHEN r.plan_source = 'identical' AND gg.paths > 1 THEN gg.graph END)
      INTO plan FROM memory.plans p
      LEFT JOIN memory.goal_graphs gg ON gg.tenant_id = p.tenant_id AND gg.scope = p.scope AND gg.goal_hash = p.goal_hash
     WHERE p.plan_id = r.plan_id;
  END IF;
  RETURN jsonb_build_object('run', to_jsonb(r), 'agent', to_jsonb(a), 'tools', tools, 'steps', steps, 'plan', plan,
                            -- what it can ask prove about (R__25); none with the agent option prove: false
                            'vocabulary', CASE WHEN coalesce((a.options->>'prove')::boolean, true) THEN memory.vocabulary(r.tenant_id, agentsql.reasoning_scope(r)) END,
                            'thread', CASE WHEN r.thread_id IS NOT NULL THEN jsonb_build_object('thread_id', r.thread_id,
                                                                                 'history', agentsql.thread_history(r.run_id, greatest(coalesce((a.options->>'thread_window')::int, 30), 2)),
                                                                                 'summary', agentsql.thread_summary(r.run_id)->>'summary') END,
                            -- attached skills, and skills agents wrote (another agent's: listed once the run finds it in the feed)
                            'skills', (SELECT coalesce(jsonb_agg(jsonb_build_object('name', k.name, 'description', k.description,
                                         'loaded', k.name = ANY (agentsql.loaded_skills(r.run_id)),
                                         'from_feed', NOT (k.name = ANY (a.skills)) AND k.built_by_agent IS DISTINCT FROM a.name) ORDER BY k.name), '[]')
                                       FROM agentsql.skills k WHERE k.tenant_id = r.tenant_id AND k.is_current AND k.status = 'active'
                                         AND (k.name = ANY (a.skills) OR (k.built_by_agent IS NOT NULL AND agentsql.uses_feed(a)))),
                            'model', (SELECT to_jsonb(m) FROM agentsql.models m WHERE m.tenant_id = r.tenant_id AND m.name = r.model_name),
                            -- only agents that use the feed (agentsql.uses_feed) get search_feed and what other
                            -- agents made; the rest keep to what they were given
                            'feed', agentsql.uses_feed(a)
                                    AND EXISTS (SELECT 1 FROM agentsql.feed_posts f WHERE f.tenant_id = r.tenant_id AND f.kind IN ('tool', 'skill', 'agent')));
END $$;

CREATE OR REPLACE FUNCTION agentsql.exec_set_plan(p_run uuid, executor text, p_plan uuid, source text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentsql.require_unasserted('exec_set_plan');   -- executor-only
  PERFORM agentsql.fence(p_run, executor);
  UPDATE agentsql.runs SET plan_id = p_plan, plan_source = source WHERE run_id = p_run;
  IF p_plan IS NOT NULL THEN UPDATE memory.plans SET last_used_at = now() WHERE plan_id = p_plan; END IF;
END $$;

-- Propose one model turn's actions. Each element: {"kind":"tool"|"note", "tool":..., "args":{...}}.
-- The gate trigger decides each step; the decided rows are returned.
CREATE OR REPLACE FUNCTION agentsql.exec_propose_steps(p_run uuid, executor text, p_steps jsonb, p_thought text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; el jsonb; i int := 0; k text; t agentsql.tools; ids uuid[] := '{}'; sid uuid; nseq int;
BEGIN
  PERFORM agentsql.require_unasserted('exec_propose_steps');   -- executor-only
  r := agentsql.fence(p_run, executor);
  UPDATE agentsql.runs SET step_count = step_count + 1 WHERE run_id = p_run RETURNING step_count INTO nseq;   -- atomic: steps may be noted concurrently
  IF jsonb_array_length(coalesce(p_steps, '[]')) = 0 THEN
    INSERT INTO agentsql.steps (tenant_id, run_id, seq, group_seq, kind, thought) VALUES (r.tenant_id, p_run, nseq, 0, 'note', p_thought)
    RETURNING step_id INTO sid;
    ids := ids || sid;
  END IF;
  FOR el IN SELECT * FROM jsonb_array_elements(coalesce(p_steps, '[]')) LOOP
    SELECT * INTO t FROM agentsql.tools x WHERE x.tenant_id = r.tenant_id AND x.name = el->>'tool' AND x.is_current;
    k := CASE WHEN t.kind = 'agent' THEN 'subagent' ELSE coalesce(el->>'kind', 'tool') END;
    INSERT INTO agentsql.steps (tenant_id, run_id, seq, group_seq, kind, thought, tool_name, tool_version, args)
    VALUES (r.tenant_id, p_run, nseq, i, k, CASE WHEN i = 0 THEN p_thought END, el->>'tool', t.version, coalesce(el->'args', '{}'))
    RETURNING step_id INTO sid;
    ids := ids || sid; i := i + 1;
  END LOOP;
  RETURN (SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY s.group_seq), '[]') FROM agentsql.steps s WHERE s.step_id = ANY (ids));
END $$;

CREATE OR REPLACE FUNCTION agentsql.exec_start_step(p_step uuid, executor text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE s agentsql.steps;
BEGIN
  PERFORM agentsql.require_unasserted('exec_start_step');   -- executor-only
  SELECT * INTO s FROM agentsql.steps WHERE step_id = p_step;
  PERFORM agentsql.fence(s.run_id, executor);
  UPDATE agentsql.steps SET status = 'running', attempt = attempt + 1, started_at = clock_timestamp(),
         idempotency_key = coalesce(idempotency_key, md5(run_id::text || ':' || seq || ':' || group_seq || ':' || coalesce(args::text, '')))
  WHERE step_id = p_step RETURNING * INTO s;
  RETURN jsonb_build_object('idempotency_key', s.idempotency_key, 'attempt', s.attempt);
END $$;

DROP FUNCTION IF EXISTS agentsql.exec_complete_step(uuid, text, jsonb, numeric, int);
CREATE OR REPLACE FUNCTION agentsql.exec_complete_step(p_step uuid, executor text, p_result jsonb, p_cost numeric DEFAULT 0, p_latency int DEFAULT NULL,
                                                       p_synthetic boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE s agentsql.steps;
BEGIN
  PERFORM agentsql.require_unasserted('exec_complete_step');   -- executor-only
  SELECT * INTO s FROM agentsql.steps WHERE step_id = p_step;
  PERFORM agentsql.fence(s.run_id, executor);
  UPDATE agentsql.steps SET status = 'committed', result = p_result, error = NULL, cost_usd = cost_usd + coalesce(p_cost, 0),
         latency_ms = p_latency, ended_at = clock_timestamp(), synthetic = coalesce(p_synthetic, false) WHERE step_id = p_step;
  IF coalesce(p_cost, 0) <> 0 THEN UPDATE agentsql.runs SET cost_usd = cost_usd + p_cost WHERE run_id = s.run_id; END IF;
END $$;

CREATE OR REPLACE FUNCTION agentsql.exec_fail_step(p_step uuid, executor text, p_error jsonb) RETURNS void LANGUAGE plpgsql AS $$
DECLARE s agentsql.steps;
BEGIN
  PERFORM agentsql.require_unasserted('exec_fail_step');   -- executor-only
  SELECT * INTO s FROM agentsql.steps WHERE step_id = p_step;
  PERFORM agentsql.fence(s.run_id, executor);
  UPDATE agentsql.steps SET status = 'failed', error = p_error, ended_at = clock_timestamp() WHERE step_id = p_step;
END $$;

CREATE OR REPLACE FUNCTION agentsql.exec_record_model_call(p_run uuid, executor text, usage jsonb) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentsql.require_unasserted('exec_record_model_call');   -- executor-only
  PERFORM agentsql.fence(p_run, executor);
  UPDATE agentsql.runs SET model_calls = model_calls + 1, model_errors = 0, not_before = NULL,
         cost_usd = cost_usd + coalesce((usage->>'usd')::numeric, 0),
         tokens_in = tokens_in + coalesce((usage->>'tokens_in')::bigint, 0),
         tokens_out = tokens_out + coalesce((usage->>'tokens_out')::bigint, 0)
  WHERE run_id = p_run;
END $$;

-- Record a reasoning-only step: 'note', 'plan', 'check' (self-review) or 'compaction'.
CREATE OR REPLACE FUNCTION agentsql.exec_note(p_run uuid, executor text, p_kind text, p_text text, p_meta jsonb DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; sid uuid; nseq int;
BEGIN
  PERFORM agentsql.require_unasserted('exec_note');   -- executor-only
  r := agentsql.fence(p_run, executor);
  UPDATE agentsql.runs SET step_count = step_count + 1 WHERE run_id = p_run RETURNING step_count INTO nseq;   -- atomic: notes can be written in parallel
  INSERT INTO agentsql.steps (tenant_id, run_id, seq, group_seq, kind, thought, args)
  VALUES (r.tenant_id, p_run, nseq, 0, p_kind, p_text, p_meta) RETURNING step_id INTO sid;
  RETURN sid;
END $$;

-- Agent-defined output check (agent option checks[].kind = 'sql'): a boolean SQL expression over
-- :output and :input (both jsonb). Runs read-only in a subtransaction; errors count as failures.
CREATE OR REPLACE FUNCTION agentsql.exec_output_check(p_run uuid, executor text, p_check text, p_output jsonb)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; ok boolean; q text;
BEGIN
  PERFORM agentsql.require_unasserted('exec_output_check');   -- executor-only
  r := agentsql.fence(p_run, executor);
  q := regexp_replace(regexp_replace(p_check, '(?<!:):output\M', '$1', 'g'), '(?<!:):input\M', '$2', 'g');
  BEGIN
    SET LOCAL transaction_read_only = on;
    EXECUTE format('SELECT (%s)::boolean', q) INTO ok USING p_output, r.input;
    RAISE SQLSTATE 'AS999' USING MESSAGE = coalesce(ok::text, 'null');   -- roll back the read-only setting
  EXCEPTION
    WHEN SQLSTATE 'AS999' THEN RETURN jsonb_build_object('ok', SQLERRM = 'true');
    WHEN OTHERS THEN RETURN jsonb_build_object('ok', false, 'error', SQLERRM);
  END;
END $$;

-- Replace steps up to p_upto_seq with a summary in the model's view. The full history stays in steps.
CREATE OR REPLACE FUNCTION agentsql.exec_compact(p_run uuid, executor text, p_summary text, p_upto_seq int)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE sid uuid;
BEGIN
  PERFORM agentsql.require_unasserted('exec_compact');   -- executor-only
  sid := agentsql.exec_note(p_run, executor, 'compaction', p_summary, jsonb_build_object('upto_seq', p_upto_seq));
  UPDATE agentsql.runs SET summary = p_summary, summary_upto_seq = p_upto_seq WHERE run_id = p_run;
  RETURN sid;
END $$;

DROP FUNCTION IF EXISTS agentsql.exec_spawn_children(uuid, text, jsonb, text);
CREATE OR REPLACE FUNCTION agentsql.exec_spawn_children(p_step uuid, executor text, children jsonb, join_mode text DEFAULT 'all', p_yield boolean DEFAULT true)
RETURNS uuid[] LANGUAGE plpgsql AS $$
DECLARE s agentsql.steps; r agentsql.runs; a agentsql.agents; c jsonb; ids uuid[] := '{}'; cid uuid;
BEGIN
  PERFORM agentsql.require_unasserted('exec_spawn_children');   -- executor-only
  SELECT * INTO s FROM agentsql.steps WHERE step_id = p_step;
  r := agentsql.fence(s.run_id, executor);
  SELECT * INTO a FROM agentsql.agents WHERE tenant_id = r.tenant_id AND name = r.agent_name AND version = r.agent_version;
  IF jsonb_array_length(children) > a.max_fanout THEN
    PERFORM agentsql.raise('AS403', format('fan-out of %s exceeds max_fanout %s', jsonb_array_length(children), a.max_fanout));
  END IF;
  FOR c IN SELECT * FROM jsonb_array_elements(children) LOOP
    cid := agentsql.start_run(c->>'agent', c->'input', coalesce(c->'options', '{}')
                                || jsonb_build_object('parent_run_id', r.run_id, 'parent_step_id', p_step), r.invoker);
    ids := ids || cid;
  END LOOP;
  INSERT INTO agentsql.waits (tenant_id, run_id, step_id, kind, spec)
  VALUES (r.tenant_id, r.run_id, p_step, 'child_runs', jsonb_build_object('mode', join_mode, 'run_ids', to_jsonb(ids)));
  IF p_yield THEN PERFORM agentsql.exec_yield_children(r.run_id, executor); END IF;
  RETURN ids;
END $$;

-- After spawning one or more subagent steps in a turn: park the run until they finish.
CREATE OR REPLACE FUNCTION agentsql.exec_yield_children(p_run uuid, executor text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE w record;
BEGIN
  PERFORM agentsql.require_unasserted('exec_yield_children');   -- executor-only
  PERFORM agentsql.fence(p_run, executor);
  UPDATE agentsql.runs SET status = 'waiting', lease_owner = NULL, lease_expires_at = NULL WHERE run_id = p_run;
  -- children may already be terminal (e.g. blocked at run start)
  FOR w IN SELECT step_id FROM agentsql.waits WHERE run_id = p_run AND kind = 'child_runs' AND NOT resolved LOOP
    PERFORM agentsql.resolve_child_wait(w.step_id);
  END LOOP;
  RETURN (SELECT status FROM agentsql.runs WHERE run_id = p_run);
END $$;

CREATE OR REPLACE FUNCTION agentsql.resolve_child_wait(p_step uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE w agentsql.waits; ids uuid[]; open_n int; ok_n int; outs jsonb; errs jsonb; pr agentsql.runs; mid uuid;
BEGIN
  IF NOT agentsql.trusted() AND NOT EXISTS (SELECT 1 FROM agentsql.steps x JOIN agentsql.runs r ON r.run_id = x.run_id
                                            WHERE x.step_id = p_step AND r.tenant_id = agentsql.tenant()) THEN RETURN; END IF;
  -- lock the parent run before its wait row, the same order the parent's executor uses (avoids deadlocks)
  PERFORM 1 FROM agentsql.runs WHERE run_id = (SELECT x.run_id FROM agentsql.waits x WHERE x.step_id = p_step AND x.kind = 'child_runs' LIMIT 1) FOR UPDATE;
  SELECT * INTO w FROM agentsql.waits WHERE step_id = p_step AND kind = 'child_runs' AND NOT resolved FOR UPDATE;
  IF w.wait_id IS NULL THEN RETURN; END IF;
  ids := ARRAY(SELECT (jsonb_array_elements_text(w.spec->'run_ids'))::uuid);
  SELECT count(*) FILTER (WHERE NOT agentsql.is_terminal(status)), count(*) FILTER (WHERE status = 'succeeded'),
         jsonb_agg(output ORDER BY created_at), jsonb_agg(jsonb_build_object('run_id', run_id, 'status', status, 'reason', status_reason) ORDER BY created_at)
    INTO open_n, ok_n, outs, errs FROM agentsql.runs WHERE run_id = ANY (ids);
  IF w.spec->>'mode' = 'any' AND ok_n > 0 THEN
    open_n := 0;
  END IF;
  IF open_n > 0 THEN RETURN; END IF;
  UPDATE agentsql.waits SET resolved = true, resolved_at = clock_timestamp(), resolution = jsonb_build_object('children', errs) WHERE wait_id = w.wait_id;
  IF ok_n = array_length(ids, 1) OR (w.spec->>'mode' = 'any' AND ok_n > 0) THEN
    UPDATE agentsql.steps st SET status = 'committed', ended_at = clock_timestamp(),
           result = CASE WHEN array_length(ids, 1) = 1 THEN outs->0 ELSE outs END,
           -- a subagent that ran with made-up results answered from them
           synthetic = EXISTS (SELECT 1 FROM agentsql.runs x WHERE x.run_id = ANY (ids) AND x.sandbox_mode <> 'live')
    WHERE st.step_id = p_step AND st.status = 'running';
  ELSE
    UPDATE agentsql.steps SET status = 'failed', ended_at = clock_timestamp(),
           error = jsonb_build_object('class', 'subagent_failed', 'children', errs) WHERE step_id = p_step AND status = 'running';   -- not if the parent was cancelled
  END IF;
  -- an item of a map_agent call: start the next one (R__22), unless that call is already starting items
  SELECT x.map_step_id INTO mid FROM agentsql.steps x WHERE x.step_id = p_step;
  IF mid IS NOT NULL AND coalesce(current_setting('agentsql.map_launching', true), '') <> mid::text THEN
    PERFORM agentsql.map_launch(mid);
  END IF;
  SELECT * INTO pr FROM agentsql.runs WHERE run_id = w.run_id;
  -- with parallel subagents, resume only when every child wait of this run is resolved
  IF pr.status = 'waiting' AND NOT EXISTS (SELECT 1 FROM agentsql.waits WHERE run_id = w.run_id AND kind = 'child_runs' AND NOT resolved) THEN
    UPDATE agentsql.runs SET status = 'runnable' WHERE run_id = w.run_id;
    PERFORM pg_notify('agentsql_runnable', w.run_id::text);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION agentsql.runs_after() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF agentsql.is_terminal(NEW.status) AND NOT agentsql.is_terminal(OLD.status) AND NEW.parent_step_id IS NOT NULL THEN
    PERFORM agentsql.resolve_child_wait(NEW.parent_step_id);
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS runs_after ON agentsql.runs;
CREATE TRIGGER runs_after AFTER UPDATE OF status ON agentsql.runs FOR EACH ROW EXECUTE FUNCTION agentsql.runs_after();

-- Pause a run whose steps await approval. Releases the lease.
CREATE OR REPLACE FUNCTION agentsql.exec_yield_wait(p_run uuid, executor text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; s record;
BEGIN
  PERFORM agentsql.require_unasserted('exec_yield_wait');   -- executor-only
  PERFORM 1 FROM agentsql.runs WHERE run_id = p_run FOR UPDATE;   -- serializes with regate_step (an approval decided while parking)
  r := agentsql.fence(p_run, executor);
  FOR s IN SELECT * FROM agentsql.steps WHERE run_id = p_run AND status = 'awaiting_approval' LOOP
    INSERT INTO agentsql.waits (tenant_id, run_id, step_id, kind, spec)
    SELECT r.tenant_id, p_run, s.step_id, 'approval', jsonb_build_object('approval_ids',
             (SELECT jsonb_agg(approval_id) FROM agentsql.approvals WHERE step_id = s.step_id AND status = 'pending'))
    WHERE NOT EXISTS (SELECT 1 FROM agentsql.waits w WHERE w.step_id = s.step_id AND w.kind = 'approval' AND NOT w.resolved);
  END LOOP;
  IF EXISTS (SELECT 1 FROM agentsql.steps WHERE run_id = p_run AND status = 'awaiting_approval') THEN
    UPDATE agentsql.runs SET status = 'waiting', lease_owner = NULL, lease_expires_at = NULL WHERE run_id = p_run;
    RETURN 'waiting';
  END IF;
  UPDATE agentsql.runs SET status = 'runnable', lease_owner = NULL, lease_expires_at = NULL WHERE run_id = p_run;
  RETURN 'runnable';
END $$;

CREATE OR REPLACE FUNCTION agentsql.exec_sleep(p_run uuid, executor text, seconds numeric) RETURNS void LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs;
BEGIN
  PERFORM agentsql.require_unasserted('exec_sleep');   -- executor-only
  r := agentsql.fence(p_run, executor);
  INSERT INTO agentsql.waits (tenant_id, run_id, kind, spec)
  VALUES (r.tenant_id, p_run, 'timer', jsonb_build_object('fire_at', now() + make_interval(secs => seconds::double precision)));
  UPDATE agentsql.runs SET status = 'waiting', lease_owner = NULL, lease_expires_at = NULL WHERE run_id = p_run;
END $$;

-- Hand a run back after a passing model error, to be picked up again after p_delay_ms. Returns how many
-- model errors in a row the run has had; the executor fails the run past its limit.
CREATE OR REPLACE FUNCTION agentsql.exec_defer(p_run uuid, executor text, p_delay_ms int, p_reason text) RETURNS int LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  PERFORM agentsql.require_unasserted('exec_defer');   -- executor-only
  PERFORM agentsql.fence(p_run, executor);
  UPDATE agentsql.runs SET status = 'runnable', lease_owner = NULL, lease_expires_at = NULL, model_errors = model_errors + 1,
         not_before = clock_timestamp() + make_interval(secs => p_delay_ms / 1000.0), status_reason = p_reason
  WHERE run_id = p_run RETURNING model_errors INTO n;
  RETURN n;
END $$;

CREATE OR REPLACE FUNCTION agentsql.exec_yield(p_run uuid, executor text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentsql.require_unasserted('exec_yield');   -- executor-only
  PERFORM agentsql.fence(p_run, executor);
  UPDATE agentsql.runs SET status = 'runnable', lease_owner = NULL, lease_expires_at = NULL WHERE run_id = p_run;
END $$;

CREATE OR REPLACE FUNCTION agentsql.exec_propose_output(p_run uuid, executor text, p_output jsonb, p_thought text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; s agentsql.steps; nseq int;
BEGIN
  PERFORM agentsql.require_unasserted('exec_propose_output');   -- executor-only
  r := agentsql.fence(p_run, executor);
  UPDATE agentsql.runs SET step_count = step_count + 1 WHERE run_id = p_run RETURNING step_count INTO nseq;
  INSERT INTO agentsql.steps (tenant_id, run_id, seq, group_seq, kind, thought, tool_name, args)
  VALUES (r.tenant_id, p_run, nseq, 0, 'output', p_thought, 'final_answer', p_output) RETURNING * INTO s;
  IF s.status = 'allowed' THEN
    PERFORM agentsql.exec_commit_output(s.step_id, executor);
    RETURN jsonb_build_object('accepted', true, 'step_id', s.step_id);
  END IF;
  RETURN jsonb_build_object('accepted', false, 'status', s.status, 'step_id', s.step_id, 'policy_result', s.policy_result);
END $$;

CREATE OR REPLACE FUNCTION agentsql.exec_commit_output(p_step uuid, executor text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE s agentsql.steps;
BEGIN
  PERFORM agentsql.require_unasserted('exec_commit_output');   -- executor-only
  SELECT * INTO s FROM agentsql.steps WHERE step_id = p_step;
  PERFORM agentsql.fence(s.run_id, executor);
  UPDATE agentsql.steps SET status = 'committed', ended_at = clock_timestamp() WHERE step_id = p_step;
  UPDATE agentsql.runs SET output = s.args, status = 'succeeded', status_reason = NULL WHERE run_id = s.run_id;
END $$;

CREATE OR REPLACE FUNCTION agentsql.exec_finish(p_run uuid, executor text, p_status text, p_reason text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentsql.require_unasserted('exec_finish');   -- executor-only
  PERFORM agentsql.fence(p_run, executor);
  UPDATE agentsql.runs SET status = p_status, status_reason = p_reason WHERE run_id = p_run;
END $$;

-- ---------------------------------------------------------------- approvals, cancel, outcomes
DROP FUNCTION IF EXISTS agentsql.decide_approval(uuid, text, text);
CREATE OR REPLACE FUNCTION agentsql.decide_approval(p_approval uuid, decision text, reason text DEFAULT NULL, decided_by text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE ap agentsql.approvals; pending agentsql.approvals; r agentsql.runs; me text;
BEGIN
  IF decision NOT IN ('approve','deny') THEN PERFORM agentsql.raise('AS100', 'decision must be approve or deny'); END IF;
  SELECT * INTO pending FROM agentsql.approvals WHERE approval_id = p_approval;
  SELECT * INTO r FROM agentsql.runs WHERE run_id = pending.run_id;
  IF pending.approval_id IS NOT NULL AND agentsql.enforced(r.tenant_id) AND r.tenant_id <> agentsql.tenant() THEN
    PERFORM agentsql.raise('AS320', 'approval not found or already decided');   -- another tenant's
  END IF;
  IF pending.approval_id IS NOT NULL THEN
    me := agentsql.principal();
    IF agentsql.enforced(r.tenant_id) THEN
      -- in an enforced tenant the decider is whoever is calling, never a name passed in
      IF decide_approval.decided_by IS NOT NULL AND decide_approval.decided_by <> me THEN
        PERFORM agentsql.raise('AS450', format('permission denied: %s can''t decide as %s', me, decide_approval.decided_by));
      END IF;
      IF pending.policy_name = 'plan_approval' THEN
        -- the plan is the agent's whose run it is (a subagent's plan is its own, not its caller's)
        PERFORM agentsql.require('agent', r.agent_name, 'APPROVE PLAN', me, r.tenant_id);
      ELSIF pending.policy_name = 'tool_draft' THEN
        -- a tool that brings in packages nobody approved for the sandbox: the tenant's call
        IF NOT agentsql.is_admin(r.tenant_id, me) THEN
          PERFORM agentsql.raise('AS450', 'permission denied: only an ADMIN approves a tool that needs new packages');
        END IF;
      ELSE
        -- an approval asked for by an earlier policy of that name isn't for this one's approvers
        IF pending.created_at < coalesce(agentsql.policy_since(r.tenant_id, pending.policy_name), '-infinity') AND NOT agentsql.is_admin(r.tenant_id, me) THEN
          PERFORM agentsql.raise('AS450', format('permission denied: the approval was asked for by an earlier policy %s', pending.policy_name));
        END IF;
        PERFORM agentsql.require('policy', pending.policy_name, 'APPROVE', me, r.tenant_id);
      END IF;
    END IF;
  END IF;
  UPDATE agentsql.approvals a SET status = CASE decision WHEN 'approve' THEN 'approved' ELSE 'denied' END,
         decided_by = coalesce(decide_approval.decided_by, agentsql.principal()), decision_reason = reason, decided_at = clock_timestamp()
  WHERE approval_id = p_approval AND status = 'pending' RETURNING * INTO ap;
  IF ap.approval_id IS NULL THEN PERFORM agentsql.raise('AS320', 'approval not found or already decided'); END IF;
  -- a draft's approval doesn't hold up its run: it decides the draft, nothing in the run
  IF ap.policy_name = 'tool_draft' THEN PERFORM agentsql.decide_tool_draft(ap); RETURN; END IF;
  PERFORM agentsql.credit_person_wait(ap.run_id, ap.created_at);   -- waiting for the decision isn't the run's time
  PERFORM agentsql.regate_step(ap.step_id);
END $$;

CREATE OR REPLACE FUNCTION agentsql.regate_step(p_step uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE s agentsql.steps;
BEGIN
  -- another tenant's steps are not regated from here
  IF NOT agentsql.trusted() AND NOT EXISTS (SELECT 1 FROM agentsql.steps x JOIN agentsql.runs r ON r.run_id = x.run_id
                                            WHERE x.step_id = p_step AND r.tenant_id = agentsql.tenant()) THEN RETURN; END IF;
  -- re-run the gate only when no approval for this step is still pending
  IF EXISTS (SELECT 1 FROM agentsql.approvals WHERE step_id = p_step AND status = 'pending') THEN RETURN; END IF;
  PERFORM 1 FROM agentsql.runs WHERE run_id = (SELECT run_id FROM agentsql.steps WHERE step_id = p_step) FOR UPDATE;   -- see exec_yield_wait
  UPDATE agentsql.steps SET status = 'proposed' WHERE step_id = p_step AND status = 'awaiting_approval' RETURNING * INTO s;
  IF s.step_id IS NULL THEN RETURN; END IF;
  UPDATE agentsql.waits SET resolved = true, resolved_at = clock_timestamp() WHERE step_id = p_step AND kind = 'approval' AND NOT resolved;
  IF NOT EXISTS (SELECT 1 FROM agentsql.steps WHERE run_id = s.run_id AND status = 'awaiting_approval') THEN
    UPDATE agentsql.runs SET status = 'runnable' WHERE run_id = s.run_id AND status = 'waiting';
    PERFORM pg_notify('agentsql_runnable', s.run_id::text);
  END IF;
END $$;

-- Cancel a run (and by default its subagents): the person who started it, or OPERATE on its agent.
CREATE OR REPLACE FUNCTION agentsql.cancel_run(p_run uuid, cascade_children boolean DEFAULT true, reason text DEFAULT NULL)
RETURNS int LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs;
BEGIN
  r := agentsql.require_run_operator(p_run, 'cancel', true);
  IF r.run_id IS NULL THEN RETURN 0; END IF;   -- not here (or another tenant's)
  RETURN agentsql.cancel_run_tree(p_run, cascade_children, reason);
END $$;

-- The same without the check, for the system (deadlines, timeouts).
CREATE OR REPLACE FUNCTION agentsql.cancel_run_tree(p_run uuid, cascade_children boolean DEFAULT true, reason text DEFAULT NULL)
RETURNS int LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  IF NOT agentsql.trusted() THEN PERFORM agentsql.require_run_operator(p_run, 'cancel it'); END IF;
  WITH RECURSIVE tree AS (
    SELECT run_id FROM agentsql.runs WHERE run_id = p_run
    UNION ALL
    SELECT r.run_id FROM agentsql.runs r JOIN tree t ON r.parent_run_id = t.run_id WHERE cascade_children
  )
  UPDATE agentsql.runs SET status = 'cancelled', status_reason = coalesce(reason, 'cancelled')
  WHERE run_id IN (SELECT run_id FROM tree) AND NOT agentsql.is_terminal(status);
  GET DIAGNOSTICS n = ROW_COUNT;
  UPDATE agentsql.steps SET status = 'cancelled'
  WHERE run_id IN (SELECT run_id FROM agentsql.runs WHERE status = 'cancelled')
    AND status IN ('proposed','allowed','running','awaiting_approval');
  UPDATE agentsql.approvals SET status = 'expired', decision_reason = 'run cancelled', decided_at = clock_timestamp()
  WHERE status = 'pending' AND policy_name <> 'tool_draft' AND run_id IN (SELECT run_id FROM agentsql.runs WHERE status = 'cancelled');
  RETURN n;
END $$;

CREATE OR REPLACE FUNCTION agentsql.record_outcome(p_run uuid, success boolean DEFAULT NULL, score numeric DEFAULT NULL, feedback text DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE oid uuid; r agentsql.runs;
BEGIN
  r := agentsql.require_run_operator(p_run, 'record the outcome of', true);
  IF r.run_id IS NULL THEN RETURN NULL; END IF;
  INSERT INTO agentsql.outcomes (tenant_id, run_id, success, score, feedback)
  SELECT tenant_id, run_id, success, score, feedback FROM agentsql.runs WHERE run_id = p_run RETURNING outcome_id INTO oid;
  IF success IS NOT NULL THEN PERFORM memory.record_feedback(p_run, success); END IF;
  -- the feed's counts follow what a person says about the request (feed uses only count when it worked)
  IF success IS NOT NULL THEN
    PERFORM agentsql.settle_feed_uses(root.run_id, success AND root.status = 'succeeded')
      FROM agentsql.runs x JOIN agentsql.runs root ON root.run_id = x.root_run_id WHERE x.run_id = p_run;
  END IF;
  RETURN oid;
END $$;

-- ---------------------------------------------------------------- time spent waiting on a person
-- A run's deadline is for its work. Waiting for someone to answer a question (ask_user) or decide an approval
-- isn't work: while a run, or any subagent under it, waits on a person it isn't timed out, and when the answer
-- or decision comes, the run and every run above it get the time they waited back. Otherwise a question asked
-- near the deadline, or answered after a coffee, ends the run, and the answer starts a new run that knows
-- nothing of the old one. (Approvals still expire on their own: approvals.expires_at.)
CREATE OR REPLACE FUNCTION agentsql.awaiting_person(p_run uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  WITH RECURSIVE tree AS (
    SELECT run_id FROM agentsql.runs WHERE run_id = p_run
    UNION ALL
    SELECT c.run_id FROM agentsql.runs c JOIN tree t ON c.parent_run_id = t.run_id WHERE NOT agentsql.is_terminal(c.status)
  )
  SELECT EXISTS (SELECT 1 FROM agentsql.waits w JOIN tree USING (run_id) WHERE w.kind = 'user_reply' AND NOT w.resolved)
      OR EXISTS (SELECT 1 FROM agentsql.approvals a JOIN tree USING (run_id) WHERE a.status = 'pending' AND a.policy_name <> 'tool_draft')
$$;

-- give a run, and the runs above it, back the time since `since`
CREATE OR REPLACE FUNCTION agentsql.credit_person_wait(p_run uuid, since timestamptz) RETURNS void LANGUAGE sql AS $$
  WITH RECURSIVE up AS (
    SELECT run_id, parent_run_id FROM agentsql.runs WHERE run_id = p_run
    UNION ALL
    SELECT p.run_id, p.parent_run_id FROM agentsql.runs p JOIN up ON p.run_id = up.parent_run_id
  )
  UPDATE agentsql.runs r SET deadline_at = r.deadline_at + greatest(clock_timestamp() - since, interval '0')
  FROM up WHERE r.run_id = up.run_id AND r.deadline_at IS NOT NULL AND NOT agentsql.is_terminal(r.status)
$$;

-- ---------------------------------------------------------------- reaper
CREATE OR REPLACE FUNCTION agentsql.exec_reap() RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE leases int; timers int; expired int := 0; deadlines int := 0; ap agentsql.approvals; w record; t record;
BEGIN
  PERFORM agentsql.require_unasserted('exec_reap');   -- executor-only
  UPDATE agentsql.runs SET status = 'runnable', lease_owner = NULL, lease_expires_at = NULL
  WHERE status = 'running' AND lease_expires_at < now();
  GET DIAGNOSTICS leases = ROW_COUNT;

  timers := 0;
  FOR w IN SELECT * FROM agentsql.waits WHERE kind = 'timer' AND NOT resolved AND (spec->>'fire_at')::timestamptz <= now() FOR UPDATE LOOP
    UPDATE agentsql.waits SET resolved = true, resolved_at = clock_timestamp() WHERE wait_id = w.wait_id;
    UPDATE agentsql.runs SET status = 'runnable' WHERE run_id = w.run_id AND status = 'waiting';
    timers := timers + 1;
  END LOOP;

  FOR ap IN UPDATE agentsql.approvals a SET status = 'expired', decided_at = clock_timestamp()
            WHERE status = 'pending' AND expires_at < now() RETURNING a.* LOOP
    IF ap.policy_name = 'tool_draft' THEN PERFORM agentsql.decide_tool_draft(ap);
    ELSE PERFORM agentsql.regate_step(ap.step_id); END IF;
    expired := expired + 1;
  END LOOP;

  FOR t IN UPDATE agentsql.runs SET status = 'timed_out', status_reason = 'deadline passed'
           WHERE NOT agentsql.is_terminal(status) AND deadline_at < now()
             AND NOT agentsql.awaiting_person(run_id)   -- the time it waits on a person is given back (see above)
           RETURNING run_id LOOP
    deadlines := deadlines + 1;
    -- nothing should keep working, or wait for a decision, on behalf of a run that has ended
    UPDATE agentsql.steps SET status = 'cancelled' WHERE run_id = t.run_id AND status IN ('proposed','allowed','running','awaiting_approval');
    UPDATE agentsql.approvals SET status = 'expired', decision_reason = 'run timed out', decided_at = clock_timestamp()
    WHERE run_id = t.run_id AND status = 'pending' AND policy_name <> 'tool_draft';
    PERFORM agentsql.cancel_run_tree(c.run_id, true, 'parent run timed out') FROM agentsql.runs c
    WHERE c.parent_run_id = t.run_id AND NOT agentsql.is_terminal(c.status);
  END LOOP;
  RETURN jsonb_build_object('leases', leases, 'timers', timers, 'approvals_expired', expired, 'deadlines', deadlines);
END $$;

-- ---------------------------------------------------------------- replay
CREATE OR REPLACE FUNCTION agentsql.replay_run(p_run uuid, overrides jsonb DEFAULT '{}') RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; prev text; rid uuid;
BEGIN
  -- a replay is of a run in this tenant: one from another tenant (even an open one, where anyone may
  -- claim anything) would have its options checked there, not here
  IF NOT EXISTS (SELECT 1 FROM agentsql.runs x WHERE x.run_id = p_run AND x.tenant_id = agentsql.tenant()) THEN
    PERFORM agentsql.raise('AS101', format('run %s not found', p_run));
  END IF;
  r := agentsql.require_run_operator(p_run, 'replay');
  PERFORM agentsql.require_run_access(p_run, 'trace');   -- a replay repeats every step, so it shows them all
  -- checked like run options, with the version and model the replay will really use (replaying an old
  -- version or a candidate needs ALTER, as running one does)
  PERFORM agentsql.check_run_options(r.tenant_id, r.agent_name, coalesce(overrides, '{}')
    || jsonb_build_object('agent_version', coalesce((overrides->>'agent_version')::int, r.agent_version),
                          'model', coalesce(overrides->>'model', r.model_name)));
  prev := coalesce(current_setting('agentsql.internal', true), '');
  PERFORM set_config('agentsql.internal', '1', true);   -- start_run is internal; the replay is checked above
  rid := agentsql.start_run(r.agent_name, r.input, jsonb_build_object(
    'agent_version', coalesce((overrides->>'agent_version')::int, r.agent_version),
    'model', coalesce(overrides->>'model', r.model_name),
    'replay_of', p_run,
    'sandbox', coalesce(overrides->>'sandbox', 'stub'),
    'memory', 'off',
    'mocks', r.mocks,
    'tags', jsonb_build_object('replay_of', p_run)), agentsql.principal());
  PERFORM set_config('agentsql.internal', prev, true);
  RETURN rid;
END $$;

CREATE OR REPLACE FUNCTION agentsql.replay_diff(p_replay uuid) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE r agentsql.runs; out jsonb;
BEGIN
  r := agentsql.require_run_access(p_replay, 'trace');
  IF r.replay_of IS NOT NULL THEN PERFORM agentsql.require_run_access(r.replay_of, 'trace'); END IF;
  WITH orig AS (
    SELECT row_number() OVER (ORDER BY seq, group_seq) AS i, tool_name, args, result, status FROM agentsql.steps
    WHERE run_id = (SELECT replay_of FROM agentsql.runs WHERE run_id = p_replay) AND kind IN ('tool','subagent','output')
  ), rep AS (
    SELECT row_number() OVER (ORDER BY seq, group_seq) AS i, tool_name, args, result, status FROM agentsql.steps
    WHERE run_id = p_replay AND kind IN ('tool','subagent','output')
  )
  SELECT jsonb_build_object(
    'same_trajectory', bool_and(o.tool_name IS NOT DISTINCT FROM p.tool_name AND o.args IS NOT DISTINCT FROM p.args),
    'original_cost', (SELECT cost_usd FROM agentsql.runs WHERE run_id = (SELECT replay_of FROM agentsql.runs WHERE run_id = p_replay)),
    'replay_cost', (SELECT cost_usd FROM agentsql.runs WHERE run_id = p_replay),
    'steps', jsonb_agg(jsonb_build_object('i', coalesce(o.i, p.i),
       'original', CASE WHEN o.i IS NULL THEN NULL ELSE jsonb_build_object('tool', o.tool_name, 'args', o.args, 'status', o.status) END,
       'replay',   CASE WHEN p.i IS NULL THEN NULL ELSE jsonb_build_object('tool', p.tool_name, 'args', p.args, 'status', p.status) END,
       'same', o.tool_name IS NOT DISTINCT FROM p.tool_name AND o.args IS NOT DISTINCT FROM p.args) ORDER BY coalesce(o.i, p.i)))
  INTO out
  FROM orig o FULL OUTER JOIN rep p ON o.i = p.i;
  RETURN out;
END $$;

-- ---------------------------------------------------------------- read API and views
-- A run with its steps, approvals and children. With VIEW SUMMARY only (see agentsql.run_access), steps
-- keep what happened and what decided it, without arguments, results, thoughts or errors.
CREATE OR REPLACE FUNCTION agentsql.get_run(p_run uuid) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE r agentsql.runs; lvl text; out jsonb;
BEGIN
  SELECT * INTO r FROM agentsql.runs x WHERE x.run_id = p_run;
  IF r.run_id IS NULL THEN RETURN NULL; END IF;
  IF agentsql.enforced(r.tenant_id) THEN
    r := agentsql.require_run_access(p_run, 'summary');
    lvl := agentsql.run_access(p_run);
  ELSE
    lvl := 'trace';
  END IF;
  SELECT CASE WHEN lvl = 'trace' THEN to_jsonb(r)
              WHEN r.parent_run_id IS NOT NULL THEN to_jsonb(r) - 'input' - 'mocks' - 'summary' - 'output' - 'status_reason' - 'lease_owner'   -- a subagent's answer is a step result
              ELSE to_jsonb(r) - 'input' - 'mocks' - 'summary' - 'status_reason' - 'lease_owner' END || jsonb_build_object(
    'access', lvl,
    'steps', (SELECT coalesce(jsonb_agg(CASE WHEN lvl = 'trace' THEN to_jsonb(s)
                                             -- which policy decided and how, not its message (which can quote arguments or errors)
                                             -- (the idempotency key is a hash of the arguments: guessable ones could be found from it)
                                             ELSE to_jsonb(s) - 'args' - 'result' - 'thought' - 'error' - 'model_request' - 'model_response' - 'idempotency_key'
                                                  || jsonb_build_object('policy_result', (SELECT jsonb_agg(jsonb_build_object('policy', e->'policy', 'outcome', e->'outcome'))
                                                                                          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.policy_result) = 'array' THEN s.policy_result ELSE '[]' END) e)) END
                                        ORDER BY s.seq, s.group_seq), '[]') FROM agentsql.steps s WHERE s.run_id = r.run_id),
    'approvals', (SELECT coalesce(jsonb_agg(CASE WHEN lvl = 'trace' THEN to_jsonb(a) ELSE to_jsonb(a) - 'request' - 'decision_reason' END ORDER BY a.created_at), '[]')
                  FROM agentsql.approvals a WHERE a.run_id = r.run_id),
    'children', (SELECT coalesce(jsonb_agg(c.run_id ORDER BY c.created_at), '[]') FROM agentsql.runs c WHERE c.parent_run_id = r.run_id))
  INTO out;
  RETURN out;
END $$;

CREATE OR REPLACE VIEW agentsql.v_runs AS
SELECT run_id, agent_name, agent_version, status, status_reason, sandbox_mode, plan_source, depth, parent_run_id,
       step_count, model_calls, round(cost_usd, 6) AS cost_usd, tokens_in, tokens_out, created_at, ended_at,
       extract(epoch FROM (coalesce(ended_at, clock_timestamp()) - created_at)) AS seconds
FROM agentsql.runs;

CREATE OR REPLACE VIEW agentsql.v_approvals_pending AS
SELECT a.approval_id, a.run_id, a.step_id, a.policy_name, a.approver_role, a.request, a.expires_at, a.created_at
FROM agentsql.approvals a WHERE a.status = 'pending';

CREATE OR REPLACE VIEW agentsql.v_failures AS
SELECT s.run_id, r.agent_name, s.seq, s.tool_name, s.status, s.policy_result, s.error, s.created_at
FROM agentsql.steps s JOIN agentsql.runs r USING (run_id)
WHERE s.status IN ('blocked','failed');
