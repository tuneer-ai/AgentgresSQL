-- Catalog API, policy compilation, policy built-ins and the step gate.

-- ---------------------------------------------------------------- helpers
-- Whether this runs in a trusted context: a connection that asserts no principal, or AgentSQL's own
-- trigger code marked agentsql.internal (see R__09_grants.sql). Defined first: SQL functions use it.
-- A run's memory option: 'off', 'read' or 'read_write' (false, as native SQL writes "memory = off", is
-- 'off'), or NULL when it isn't given.
CREATE OR REPLACE FUNCTION agentsql.run_memory_option(p_opts jsonb) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE v jsonb := p_opts->'memory';
BEGIN
  IF v IS NULL OR jsonb_typeof(v) = 'null' THEN RETURN NULL; END IF;
  IF v = 'false'::jsonb THEN RETURN 'off'; END IF;
  IF jsonb_typeof(v) = 'string' AND v #>> '{}' IN ('off', 'read', 'read_write') THEN RETURN v #>> '{}'; END IF;
  PERFORM agentsql.raise('AS100', format('memory: off, read or read_write, not %s', v));
END $$;

CREATE OR REPLACE FUNCTION agentsql.trusted() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT coalesce(current_setting('agentsql.principal', true), '') = ''
      OR coalesce(current_setting('agentsql.internal', true), '') NOT IN ('', '0')
$$;

CREATE OR REPLACE FUNCTION agentsql.params_to_schema(params jsonb) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE p jsonb; props jsonb := '{}'; req jsonb := '[]'; prop jsonb;
BEGIN
  FOR p IN SELECT * FROM jsonb_array_elements(coalesce(params, '[]')) LOOP
    prop := jsonb_build_object('type', coalesce(p->>'type', 'string'));
    IF p ? 'description' THEN prop := prop || jsonb_build_object('description', p->'description'); END IF;
    IF p ? 'enum' THEN prop := prop || jsonb_build_object('enum', p->'enum'); END IF;
    -- arrays say what they hold (some model APIs refuse an array schema without items)
    IF prop->>'type' = 'array' THEN prop := prop || jsonb_build_object('items', coalesce(p->'items', '{"type": "string"}')); END IF;
    props := props || jsonb_build_object(p->>'name', prop);
    IF coalesce((p->>'required')::boolean, true) THEN req := req || to_jsonb(p->>'name'); END IF;
  END LOOP;
  RETURN jsonb_build_object('type', 'object', 'properties', props, 'required', req);
END $$;

CREATE OR REPLACE FUNCTION agentsql.validate_output(schema jsonb, output jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE k text; prop jsonb; v jsonb; t text;
BEGIN
  IF schema IS NULL THEN RETURN NULL; END IF;
  IF jsonb_typeof(output) <> 'object' THEN RETURN 'output must be an object'; END IF;
  FOR k IN SELECT jsonb_array_elements_text(coalesce(schema->'required', '[]')) LOOP
    IF NOT output ? k OR output->k = 'null'::jsonb THEN RETURN format('missing required field "%s"', k); END IF;
  END LOOP;
  FOR k, prop IN SELECT * FROM jsonb_each(coalesce(schema->'properties', '{}')) LOOP
    IF NOT output ? k OR output->k = 'null'::jsonb THEN CONTINUE; END IF;
    v := output->k; t := prop->>'type';
    IF t IN ('number','integer') AND jsonb_typeof(v) <> 'number' THEN RETURN format('field "%s" must be a number', k); END IF;
    IF t = 'string' AND jsonb_typeof(v) <> 'string' THEN RETURN format('field "%s" must be a string', k); END IF;
    IF t = 'boolean' AND jsonb_typeof(v) <> 'boolean' THEN RETURN format('field "%s" must be a boolean', k); END IF;
    -- nested: SQL doesn't promise to stop at the first false operand of AND, and the cast fails on non-numbers
    IF t = 'integer' AND jsonb_typeof(v) = 'number' THEN
      IF (v::text)::numeric <> trunc((v::text)::numeric) THEN RETURN format('field "%s" must be an integer', k); END IF;
    END IF;
    IF t = 'array' AND jsonb_typeof(v) <> 'array' THEN RETURN format('field "%s" must be an array', k); END IF;
    IF t = 'object' AND jsonb_typeof(v) <> 'object' THEN RETURN format('field "%s" must be an object', k); END IF;
    IF prop ? 'enum' AND NOT (prop->'enum') @> jsonb_build_array(v) THEN
      RETURN format('field "%s" must be one of %s', k, prop->'enum');
    END IF;
  END LOOP;
  RETURN NULL;
END $$;

-- ---------------------------------------------------------------- catalog API
-- A secret is named by reference, env:NAME, and read from the environment where it is used: one typed into SQL would
-- sit in the client's history and the server's logs.
CREATE OR REPLACE FUNCTION agentsql.is_env_ref(ref text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT ref ~ '^env:[A-Za-z_][A-Za-z0-9_]*$'
$$;

CREATE OR REPLACE FUNCTION agentsql.create_model(name text, provider text, options jsonb DEFAULT '{}', secret_ref text DEFAULT NULL)
RETURNS void LANGUAGE sql AS $$
  SELECT agentsql.raise('AS100', 'give the model''s key as env:NAME (an environment variable where the executor runs), not the key itself: it would be kept in SQL history and logs')
  WHERE secret_ref IS NOT NULL AND NOT agentsql.is_env_ref(secret_ref);
  INSERT INTO agentsql.models (name, provider, options, secret_ref) VALUES (name, provider, options, secret_ref)
  ON CONFLICT (tenant_id, name) DO UPDATE SET provider = EXCLUDED.provider, options = EXCLUDED.options, secret_ref = EXCLUDED.secret_ref
$$;

CREATE OR REPLACE FUNCTION agentsql.create_tool(
  name text, kind text, params jsonb, description text,
  body text DEFAULT NULL, target jsonb DEFAULT NULL, options jsonb DEFAULT '{}')
RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  v int;
  opts jsonb := coalesce(options, '{}');
  tgt jsonb := target;
  sb jsonb;
  bad text;
  valid constant text[] := ARRAY['side_effect', 'idempotency', 'timeout_ms', 'retry', 'max_result_bytes', 'sandbox',
                                 'language', 'memory_mb', 'shadow_result', 'headers', 'body', 'select', 'limit', 'as_text',
                                 'idempotency_arg', 'cwd', 'env', 'inherit_env', 'entity', 'ensures', 'app', 'input_schema', 'ui'];
BEGIN
  -- Unknown options used to be ignored silently, so a misplaced setting changed nothing without a word.
  SELECT string_agg(k, ', ' ORDER BY k) INTO bad FROM jsonb_object_keys(opts) k WHERE k <> ALL (valid);
  IF bad IS NOT NULL THEN
    PERFORM agentsql.raise('AS105', format('unknown tool option(s): %s. Valid options: %s', bad, array_to_string(valid, ', ')));
  END IF;
  IF kind = 'agent' AND (tgt->>'agent') IS NULL THEN PERFORM agentsql.raise('AS103', 'agent tools need target {"agent": "<name>"}'); END IF;
  -- function tools: your own code, run as a Lambda function, behind an HTTP endpoint, or (development) a local command
  IF kind = 'function' AND (
       tgt IS NULL
       OR (SELECT count(*) FROM jsonb_object_keys(tgt) k WHERE k IN ('lambda', 'http', 'command')) <> 1
       OR (tgt ? 'http' AND (tgt->'http'->>'url') IS NULL)) THEN
    PERFORM agentsql.raise('AS104', 'function tools need one target: {"lambda": "<function ARN>"}, {"http": {"url": "…"}} or {"command": "…"}');
  END IF;

  -- Sandbox settings may be given flat (language = python), as in CREATE TOOL … WITH (…).
  sb := coalesce(opts->'sandbox', '{}') || jsonb_strip_nulls(jsonb_build_object(
          'language', opts->'language', 'memory_mb', opts->'memory_mb', 'shadow_result', opts->'shadow_result'));
  IF sb ? 'language' THEN
    IF kind <> 'code' THEN
      PERFORM agentsql.raise('AS105', format('language applies to code tools only (this tool is kind %s)', kind));
    END IF;
    IF lower(sb->>'language') <> ALL (ARRAY['javascript', 'js', 'python', 'py']) THEN
      PERFORM agentsql.raise('AS105', format('unsupported language %s: use javascript or python', sb->>'language'));
    END IF;
  END IF;

  -- Request settings may be given as options too; they belong in the target.
  IF opts ?| ARRAY['headers', 'body', 'select', 'limit', 'as_text', 'idempotency_arg'] THEN
    tgt := coalesce(tgt, '{}') || jsonb_strip_nulls(jsonb_build_object(
             'headers', opts->'headers', 'body', opts->'body', 'select', opts->'select', 'limit', opts->'limit',
             'as_text', opts->'as_text', 'idempotency_arg', opts->'idempotency_arg'));
  END IF;
  -- settings of a local command target (development) may be given as options too
  IF opts ?| ARRAY['cwd', 'env', 'inherit_env'] THEN
    IF NOT coalesce(tgt ? 'command', false) THEN
      PERFORM agentsql.raise('AS105', 'cwd, env and inherit_env apply to function tools with a command target');
    END IF;
    IF opts ? 'env' AND jsonb_typeof(opts->'env') <> 'object' THEN
      PERFORM agentsql.raise('AS105', 'env must be an object of variable names to values, e.g. {"TOKEN": "env:MY_TOKEN"}');
    END IF;
    tgt := tgt || jsonb_strip_nulls(jsonb_build_object('cwd', opts->'cwd', 'env', opts->'env', 'inherit_env', opts->'inherit_env'));
  END IF;
  IF tgt ? 'select' AND (jsonb_typeof(tgt->'select') <> 'array'
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(tgt->'select') e WHERE jsonb_typeof(e) <> 'string')) THEN
    PERFORM agentsql.raise('AS105', 'select must be a list of field paths, e.g. ["tag_name", "author.login"]');
  END IF;
  IF tgt ? 'select' AND kind NOT IN ('http', 'mcp', 'function') THEN
    PERFORM agentsql.raise('AS105', format('select applies to http, mcp and function tools (this tool is kind %s)', kind));
  END IF;

  -- a tool from an MCP server keeps the server's own JSON Schema for its input (nested objects and all)
  IF opts ? 'input_schema' AND (kind <> 'mcp' OR jsonb_typeof(opts->'input_schema') <> 'object') THEN
    PERFORM agentsql.raise('AS105', 'input_schema applies to mcp tools, as a JSON Schema object');
  END IF;
  -- tools bound to an entity (AgentSQL Apps, R__14): sql tools with an entity, and entity tools
  tgt := agentsql.check_entity_tool(name, kind, opts->>'entity', params, tgt, coalesce(opts->>'side_effect', 'read'), opts->>'ensures');

  SELECT coalesce(max(t.version), 0) + 1 INTO v FROM agentsql.tools t WHERE t.tenant_id = agentsql.tenant() AND t.name = create_tool.name;
  UPDATE agentsql.tools t SET is_current = false WHERE t.tenant_id = agentsql.tenant() AND t.name = create_tool.name;
  INSERT INTO agentsql.tools (name, version, kind, description, params, params_schema, body, target, side_effect, idempotency,
                              timeout_ms, retry, sandbox, max_result_bytes, entity, ensures, app, ui)
  VALUES (name, v, kind, description, coalesce(params, '[]'), coalesce(opts->'input_schema', agentsql.params_to_schema(params)), body, tgt,
          coalesce(opts->>'side_effect', 'read'), coalesce(opts->>'idempotency', 'none'),
          coalesce((opts->>'timeout_ms')::int, 60000),
          coalesce(opts->'retry', '{"max_attempts":3,"base_ms":200}'), sb,
          coalesce((opts->>'max_result_bytes')::int, 32768), opts->>'entity', opts->>'ensures',
          -- a connector: an external API screens and automations may call (R__16)
          CASE WHEN coalesce((opts->>'app')::boolean, false) THEN agentsql.check_connector(name, kind, opts->>'entity') ELSE false END,
          -- an MCP tool's interface (R__23): {resourceUri, visibility}
          CASE WHEN kind = 'mcp' AND jsonb_typeof(opts->'ui') = 'object' THEN opts->'ui' END);
  RETURN v;
END $$;

-- Creates version 1, or a new version. If the agent requires an eval, the new version is a candidate
-- until agentsql.activate_agent_version() finds a passing eval run for it.
CREATE OR REPLACE FUNCTION agentsql.create_agent(
  name text, model text, instructions text, tools text[],
  output_schema jsonb DEFAULT NULL, options jsonb DEFAULT '{}')
RETURNS int LANGUAGE plpgsql AS $$
DECLARE v int; prev agentsql.agents; gated boolean;
BEGIN
  SELECT * INTO prev FROM agentsql.agents a WHERE a.tenant_id = agentsql.tenant() AND a.name = create_agent.name AND a.is_current;
  SELECT coalesce(max(a.version), 0) + 1 INTO v FROM agentsql.agents a WHERE a.tenant_id = agentsql.tenant() AND a.name = create_agent.name;
  gated := prev.name IS NOT NULL AND coalesce(options->'require_eval', prev.required_eval) IS NOT NULL;
  -- a new memory scope first: saving the agent checks the saver may write to it
  IF create_agent.options ? 'memory_scope' AND NOT EXISTS (SELECT 1 FROM memory.scopes s WHERE s.tenant_id = agentsql.tenant() AND s.name = create_agent.options->>'memory_scope') THEN
    INSERT INTO memory.scopes (name) VALUES (create_agent.options->>'memory_scope');
  END IF;
  IF NOT gated THEN
    UPDATE agentsql.agents a SET is_current = false WHERE a.tenant_id = agentsql.tenant() AND a.name = create_agent.name;
  END IF;
  INSERT INTO agentsql.agents (name, version, model, instructions, tools, skills, output_schema, memory_scope, memory_mode,
                               max_steps, max_depth, max_fanout, budget_usd, timeout, options, required_eval, status, is_current)
  VALUES (name, v, model, instructions, coalesce(tools, '{}'),
          coalesce(ARRAY(SELECT jsonb_array_elements_text(options->'skills')), '{}'), output_schema,
          options->>'memory_scope', coalesce(options->>'memory_mode', CASE WHEN options ? 'memory_scope' THEN 'read_write' ELSE 'off' END),
          coalesce((options->>'max_steps')::int, 20), coalesce((options->>'max_depth')::int, 3),
          coalesce((options->>'max_fanout')::int, 10), (options->>'budget_usd')::numeric,
          coalesce((options->>'timeout')::interval, '1 hour'), options,
          coalesce(options->'require_eval', prev.required_eval),
          CASE WHEN gated THEN 'candidate' ELSE 'active' END, NOT gated);
  RETURN v;
END $$;

-- ALTER AGENT name SET BUDGET n | NONE: the most one run may spend, in US dollars. A new version with only that
-- changed (through create_agent, so who may change the agent and its eval gate apply as for any new version).
-- Updating the agent from a template or bundle keeps it (src/bundles.ts).
CREATE OR REPLACE FUNCTION agentsql.set_agent_budget(p_name text, p_usd numeric) RETURNS int LANGUAGE plpgsql AS $$
DECLARE a agentsql.agents;
BEGIN
  SELECT * INTO a FROM agentsql.agents x WHERE x.tenant_id = agentsql.tenant() AND x.name = p_name AND x.is_current;
  IF a.name IS NULL THEN PERFORM agentsql.raise('AS101', format('no agent %s', p_name)); END IF;
  IF p_usd IS NOT NULL AND (p_usd <= 0 OR p_usd > 100000) THEN
    PERFORM agentsql.raise('AS100', 'a budget per run is more than $0 and at most $100,000, or NONE for no limit');
  END IF;
  RETURN agentsql.create_agent(a.name, a.model, a.instructions, a.tools, a.output_schema,
    CASE WHEN p_usd IS NULL THEN a.options - 'budget_usd' ELSE a.options || jsonb_build_object('budget_usd', p_usd) END
      || jsonb_build_object('skills', to_jsonb(a.skills)));   -- skills attached after creation live in the column
END $$;

CREATE OR REPLACE FUNCTION agentsql.activate_agent_version(name text, version int) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE a agentsql.agents; ok boolean;
BEGIN
  SELECT * INTO a FROM agentsql.agents x WHERE x.tenant_id = agentsql.tenant() AND x.name = activate_agent_version.name AND x.version = activate_agent_version.version;
  IF a.name IS NULL THEN PERFORM agentsql.raise('AS101', 'agent version not found'); END IF;
  -- going back to an older version passes today's gate, not the one that version was saved with
  SELECT coalesce(x.required_eval, a.required_eval) INTO a.required_eval FROM agentsql.agents x
  WHERE x.tenant_id = a.tenant_id AND x.name = a.name AND x.is_current;
  IF a.required_eval IS NOT NULL THEN
    -- the eval named is the one the agent was built against (a grant from its definition), not one
    -- someone else created later under the same name
    IF agentsql.enforced(a.tenant_id) AND NOT agentsql.has_privilege(a.tenant_id, 'agent:' || a.name, 'eval', a.required_eval->>'eval', 'RUN') THEN
      PERFORM agentsql.raise('AS210', format('eval gate failed: eval %s is not the one agent %s was built against (save the agent again to bind it)',
        a.required_eval->>'eval', a.name));
    END IF;
    SELECT EXISTS (
      SELECT 1 FROM agentsql.eval_runs e
      WHERE e.tenant_id = a.tenant_id AND e.agent_name = a.name AND e.agent_version = a.version
        AND e.eval_name = a.required_eval->>'eval' AND e.status IN ('passed','failed')
        -- scores are recorded by whoever runs the eval: in an enforced tenant only a run started by
        -- someone who may MANAGE the agent (who sets its gate) counts, so ALTER alone can't pass it
        AND (NOT agentsql.enforced(a.tenant_id) OR agentsql.has_privilege(a.tenant_id, coalesce(e.started_by, ''), 'agent', a.name, 'MANAGE'))
        AND CASE coalesce(a.required_eval->>'op', '>=')
              WHEN '>=' THEN e.score >= (a.required_eval->>'threshold')::numeric
              WHEN '>'  THEN e.score >  (a.required_eval->>'threshold')::numeric
              ELSE e.score >= (a.required_eval->>'threshold')::numeric END
    ) INTO ok;
    IF NOT ok THEN
      PERFORM agentsql.raise('AS210', format('eval gate failed: %s must score %s %s for %s v%s',
        a.required_eval->>'eval', coalesce(a.required_eval->>'op','>='), a.required_eval->>'threshold', a.name, a.version));
    END IF;
  END IF;
  UPDATE agentsql.agents x SET is_current = false WHERE x.tenant_id = a.tenant_id AND x.name = a.name;
  UPDATE agentsql.agents x SET is_current = true, status = 'active' WHERE x.tenant_id = a.tenant_id AND x.name = a.name AND x.version = a.version;
END $$;

-- A budget limits an agent (MANAGE on it) or the whole tenant (ADMIN), like a policy.
CREATE OR REPLACE FUNCTION agentsql.create_budget(name text, scope_kind text, scope_value text, limit_usd numeric, period text, on_exceed text DEFAULT 'deny')
RETURNS void LANGUAGE plpgsql AS $$
DECLARE b record;
BEGIN
  -- changing a budget someone else set takes an ADMIN (an agent's owner can't lift a limit put on it)
  IF agentsql.enforced() AND EXISTS (SELECT 1 FROM agentsql.budgets x WHERE x.tenant_id = agentsql.tenant() AND x.name = create_budget.name
                                     AND x.created_by IS DISTINCT FROM agentsql.principal()) THEN
    PERFORM agentsql.require_admin(format('change budget %s, set by someone else', create_budget.name));
  END IF;
  -- the budget as it is (if it exists) and as it will be: changing one needs the right to both
  FOR b IN SELECT x.scope_kind AS k, x.scope_value AS v FROM agentsql.budgets x WHERE x.tenant_id = agentsql.tenant() AND x.name = create_budget.name
           UNION ALL SELECT create_budget.scope_kind, create_budget.scope_value LOOP
    IF b.k = 'agent' THEN
      PERFORM agentsql.require('agent', b.v, 'MANAGE', NULL, NULL, false, 'a budget limits what it applies to');
    ELSE
      PERFORM agentsql.require_admin('set a budget for the whole tenant');
    END IF;
  END LOOP;
  INSERT INTO agentsql.budgets AS x (name, scope_kind, scope_value, limit_usd, period, on_exceed, created_by)
  VALUES (create_budget.name, create_budget.scope_kind, create_budget.scope_value, create_budget.limit_usd, create_budget.period, create_budget.on_exceed,
          agentsql.principal())
  ON CONFLICT ON CONSTRAINT budgets_pkey DO UPDATE SET scope_kind = EXCLUDED.scope_kind, scope_value = EXCLUDED.scope_value,
    limit_usd = EXCLUDED.limit_usd, period = EXCLUDED.period, on_exceed = EXCLUDED.on_exceed;
END $$;

-- A mock answers for a tool in every stub run (evals included), so it needs ALTER on the tool.
CREATE OR REPLACE FUNCTION agentsql.create_mock(tool text, args_match jsonb, result jsonb DEFAULT NULL, error jsonb DEFAULT NULL, priority int DEFAULT 100)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE id uuid;
BEGIN
  PERFORM agentsql.require('tool', tool, 'ALTER', NULL, NULL, false, 'a mock answers for it in stub runs and evals');
  INSERT INTO agentsql.tool_mocks (tool_name, args_match, result, error, priority) VALUES (tool, args_match, result, error, priority) RETURNING mock_id INTO id;
  RETURN id;
END $$;

-- ---------------------------------------------------------------- skills helpers
CREATE OR REPLACE FUNCTION agentsql.loaded_skills(p_run uuid) RETURNS text[] LANGUAGE sql STABLE AS $$
  SELECT coalesce(array_agg(DISTINCT args->>'name'), '{}') FROM agentsql.steps
  WHERE run_id = p_run AND tool_name = 'load_skill' AND status = 'committed'
$$;
CREATE OR REPLACE FUNCTION agentsql.skill_tools(p_tenant text, p_skills text[]) RETURNS text[] LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN p_tenant IS DISTINCT FROM agentsql.tenant() AND NOT agentsql.trusted() THEN '{}'::text[] ELSE (SELECT coalesce(array_agg(DISTINCT t), '{}') FROM agentsql.skills s, unnest(s.tools) t
  WHERE s.tenant_id = p_tenant AND s.is_current AND s.status = 'active' AND s.name = ANY (p_skills)) END
$$;

-- ---------------------------------------------------------------- policy built-ins
CREATE OR REPLACE FUNCTION agentsql.cur_run() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('agentsql.cur_run', true), '')::uuid $$;
CREATE OR REPLACE FUNCTION agentsql.cur_step() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('agentsql.cur_step', true), '')::uuid $$;
CREATE OR REPLACE FUNCTION agentsql.cur_policy() RETURNS text LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('agentsql.cur_policy', true), '') $$;

CREATE OR REPLACE FUNCTION agentsql.approval_granted() RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  -- test mode is set by eval_policy_fn for this transaction only: a session-wide setting from an earlier
  -- transaction (a tool that called set_config, say) doesn't match the token, so it can't fake approvals
  IF current_setting('agentsql.test_mode', true) = transaction_timestamp()::text THEN
    RETURN coalesce(current_setting('agentsql.test_approval', true), 'false')::boolean;
  END IF;
  -- the latest request counts, and only for the tool version it was asked about
  RETURN coalesce((SELECT a.status = 'approved'
                     AND (a.request->>'tool' IS NULL OR a.request->>'tool_version' IS NOT DISTINCT FROM
                          (SELECT x.version::text FROM agentsql.tools x WHERE x.tenant_id = a.tenant_id AND x.name = a.request->>'tool' AND x.is_current))
                   FROM agentsql.approvals a WHERE a.step_id = agentsql.cur_step() AND a.policy_name = agentsql.cur_policy()
                   ORDER BY a.created_at DESC LIMIT 1), false);
END $$;

-- A committed step in this run for `tool` whose row satisfies `predicate` (SQL over steps columns, e.g. result).
-- The predicate is SQL, run read-only in a subtransaction that is always rolled back: called from a
-- policy or directly, it can read but change nothing (not even a session setting).
-- Whether made-up step results (synthetic: mocks, stubs, shadow writes) count for the policy being
-- evaluated: in an enforced tenant only when the run's starter may ALTER that policy, so could change or
-- drop it anyway (its author testing it). ALTER on an agent isn't enough: an agent's policies, and its
-- subagents' and tools' policies, are often someone else's, and the gated call they open runs live.
CREATE OR REPLACE FUNCTION agentsql.made_up_counts(p_run uuid) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
DECLARE ok boolean;
BEGIN
  SELECT NOT agentsql.enforced(r.tenant_id)
      OR (agentsql.cur_policy() IS NOT NULL AND agentsql.has_privilege(r.tenant_id, r.invoker, 'policy', agentsql.cur_policy(), 'ALTER')) INTO ok
  FROM agentsql.runs r WHERE r.run_id = p_run;
  RETURN coalesce(ok, false);
END $$;

CREATE OR REPLACE FUNCTION agentsql.step_exists(tool text, predicate text DEFAULT 'true') RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE ok boolean;
BEGIN
  -- test mode is set by eval_policy_fn for this transaction only: a session-wide setting from an earlier
  -- transaction (a tool that called set_config, say) doesn't match the token, so it can't fake approvals
  IF current_setting('agentsql.test_mode', true) = transaction_timestamp()::text THEN
    SELECT EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(current_setting('agentsql.test_steps', true), '[]')::jsonb) s
                   WHERE s->>'tool' = tool) INTO ok;
    RETURN ok;
  END IF;
  -- the predicate is one a saved policy uses (policies are where it comes from): called directly with a
  -- predicate of the caller's own, it would read whatever the caller liked
  IF predicate IS DISTINCT FROM 'true' AND NOT agentsql.trusted() AND NOT EXISTS (
       SELECT 1 FROM agentsql.policies p WHERE p.tenant_id = agentsql.tenant() AND p.is_current
         AND (position(quote_literal(predicate) IN p.check_sql) > 0 OR position(predicate IN p.check_sql) > 0)) THEN
    PERFORM agentsql.raise('AS100', 'step_exists takes a predicate from a saved policy');
  END IF;
  BEGIN
    SET LOCAL transaction_read_only = on;
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM agentsql.steps WHERE run_id = $1 AND tool_name = $2 AND status = ''committed''
                      AND (NOT synthetic OR $3) AND (%s))', predicate)
      INTO ok USING agentsql.cur_run(), tool, coalesce(agentsql.made_up_counts(agentsql.cur_run()), false);
    RAISE SQLSTATE 'AS998' USING MESSAGE = coalesce(ok, false)::text;
  EXCEPTION
    WHEN SQLSTATE 'AS998' THEN ok := SQLERRM = 'true';
    WHEN OTHERS THEN ok := false;   -- fail closed, and say nothing about why
  END;
  RETURN ok;
END $$;

-- (plpgsql, so it can be created before the synthetic column exists: V0007 adds it)
-- Whether an agent uses the shared feed (search_feed, and the tools, skills and agents other agents made).
-- Off unless it says so (agent option feed: true) or it contributes to the feed itself (build_tools,
-- write_skills or create_agents): what weaker models made was often junk, and an agent that never asked for
-- it shouldn't be handed it. feed: false turns it off even for a contributor.
CREATE OR REPLACE FUNCTION agentsql.uses_feed(a agentsql.agents) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN a.options ? 'feed' THEN coalesce(a.options->>'feed' = 'true', false)
              ELSE coalesce(a.options->>'build_tools' IN ('true', 'always'), false)
                OR coalesce(a.options->>'write_skills' IN ('true', 'always'), false)
                OR coalesce(a.options->>'create_agents' IN ('true', 'always'), false) END
$$;

CREATE OR REPLACE FUNCTION agentsql.step_count(tool text) RETURNS int LANGUAGE plpgsql STABLE AS $$
DECLARE n int;
BEGIN
  -- calls made, and items of a map_agent call already let through (they're checked all at once, before any has run)
  SELECT count(*)::int INTO n FROM agentsql.steps st WHERE st.run_id = agentsql.cur_run() AND st.tool_name = step_count.tool
    AND (st.status = 'committed' OR (st.map_step_id IS NOT NULL AND st.status IN ('allowed', 'running', 'awaiting_approval')))
    AND (NOT st.synthetic OR coalesce(agentsql.made_up_counts(agentsql.cur_run()), false));
  RETURN n;
END $$;

CREATE OR REPLACE FUNCTION agentsql.spent_usd(scope text DEFAULT 'run') RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT CASE scope
    WHEN 'run'  THEN (SELECT cost_usd FROM agentsql.runs WHERE run_id = agentsql.cur_run())
    WHEN 'root' THEN (SELECT sum(r.cost_usd) FROM agentsql.runs r
                      WHERE r.root_run_id = (SELECT root_run_id FROM agentsql.runs WHERE run_id = agentsql.cur_run()))
    WHEN 'agent_day' THEN (SELECT sum(r.cost_usd) FROM agentsql.runs r, agentsql.runs c
                           WHERE c.run_id = agentsql.cur_run() AND r.agent_name = c.agent_name AND r.tenant_id = c.tenant_id
                             AND r.created_at >= date_trunc('day', now()))
    ELSE 0 END
$$;

CREATE OR REPLACE FUNCTION agentsql.contains_pii(t text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(t, '') ~* '[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}'
      OR coalesce(t, '') ~ '\m\d{3}-\d{2}-\d{4}\M'
      OR coalesce(t, '') ~ '\m(?:\d[ -]?){13,16}\M'
$$;
CREATE OR REPLACE FUNCTION agentsql.contains_secret(t text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(t, '') ~ '(sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16})' OR coalesce(t, '') ~* 'password\s*[=:]'
$$;
CREATE OR REPLACE FUNCTION agentsql.run_depth() RETURNS int LANGUAGE sql STABLE AS $$
  SELECT depth FROM agentsql.runs WHERE run_id = agentsql.cur_run()
$$;
CREATE OR REPLACE FUNCTION agentsql.tool_idempotent(tool text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT idempotency <> 'none' FROM agentsql.tools
  WHERE tenant_id = coalesce((SELECT tenant_id FROM agentsql.runs WHERE run_id = agentsql.cur_run()), agentsql.tenant()) AND name = tool AND is_current
$$;

-- ---------------------------------------------------------------- policy compilation
-- Rewrites :name bind variables in check_sql into lookups on the ctx jsonb, typed from the tool's
-- parameters (before_tool) or the agent's output schema (before_output).
CREATE OR REPLACE FUNCTION agentsql.compile_check(check_sql text, phase text, phase_tool text, target_kind text, target_name text)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  expr text := check_sql; nm text; typ text; repl text; schema jsonb;
BEGIN
  IF phase = 'before_tool' AND phase_tool IS NOT NULL AND phase_tool <> '*' THEN
    SELECT params_schema INTO schema FROM agentsql.tools WHERE tenant_id = agentsql.tenant() AND name = phase_tool AND is_current;
  ELSIF phase = 'before_output' AND target_kind = 'agent' THEN
    SELECT output_schema INTO schema FROM agentsql.agents WHERE tenant_id = agentsql.tenant() AND name = target_name AND is_current;
  END IF;
  FOR nm IN SELECT DISTINCT m[1] FROM regexp_matches(check_sql, '(?<!:):([a-zA-Z_][a-zA-Z0-9_]*)', 'g') AS m LOOP
    IF nm IN ('run_id','root_run_id','parent_run_id','agent','tool','invoker','sandbox_mode','tenant_id') THEN
      repl := format('(ctx->>%L)', nm);
    ELSIF nm IN ('agent_version','step_seq','depth') THEN
      repl := format('((ctx->>%L)::int)', nm);
    ELSIF nm IN ('args','output','input') THEN
      repl := format('(ctx->%L)', nm);
    ELSE
      typ := schema->'properties'->nm->>'type';
      repl := CASE
        WHEN typ IN ('number','integer') THEN format('((ctx->%L->>%L)::numeric)', CASE WHEN phase = 'before_output' THEN 'output' ELSE 'args' END, nm)
        WHEN typ = 'boolean'             THEN format('((ctx->%L->>%L)::boolean)', CASE WHEN phase = 'before_output' THEN 'output' ELSE 'args' END, nm)
        WHEN typ IN ('object','array')   THEN format('(ctx->%L->%L)',  CASE WHEN phase = 'before_output' THEN 'output' ELSE 'args' END, nm)
        ELSE format('(ctx->%L->>%L)', CASE WHEN phase = 'before_output' THEN 'output' ELSE 'args' END, nm) END;
    END IF;
    expr := regexp_replace(expr, '(?<!:):' || nm || '(?![a-zA-Z0-9_])', repl, 'g');
  END LOOP;
  RETURN expr;
END $$;

CREATE OR REPLACE FUNCTION agentsql.create_policy(
  name text, target jsonb, phase text, check_sql text,
  on_fail text DEFAULT 'deny', options jsonb DEFAULT '{}')
RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  v int; fn text; expr text; t record; ok boolean; failures jsonb := '[]'; path text;
  rscope text := options->>'rule_scope'; tk text := target->>'kind'; tn text := target->>'name'; ptool text := coalesce(options->>'phase_tool', CASE WHEN phase = 'before_tool' THEN CASE WHEN target->>'kind' = 'tool' THEN target->>'name' ELSE '*' END END);
  cur agentsql.policies; prev_internal text;
BEGIN
  -- the caller's right to save this policy comes first: compiling the check and running its tests
  -- before that would let anyone probe the database through the outcome
  SELECT * INTO cur FROM agentsql.policies p WHERE p.tenant_id = agentsql.tenant() AND p.name = create_policy.name AND p.is_current;
  IF cur.name IS NOT NULL THEN
    PERFORM agentsql.require('policy', create_policy.name, 'ALTER');
    -- a check is SQL its author writes: new SQL needs CREATE POLICY, every time (ALTER, or owning the
    -- policy, doesn't let someone whose CREATE POLICY was revoked write new SQL into it)
    IF create_policy.check_sql IS DISTINCT FROM cur.check_sql THEN
      PERFORM agentsql.require('tenant', '*', 'CREATE POLICY', NULL, NULL, false, format('policy %s runs SQL you write', create_policy.name));
    END IF;
  ELSE
    PERFORM agentsql.require('tenant', '*', 'CREATE POLICY');
    -- a new policy starts without tests: any left from an earlier policy of that name aren't its author's
    IF NOT EXISTS (SELECT 1 FROM agentsql.policies p WHERE p.tenant_id = agentsql.tenant() AND p.name = create_policy.name) THEN
      DELETE FROM agentsql.policy_tests pt WHERE pt.tenant_id = agentsql.tenant() AND pt.policy_name = create_policy.name;
    END IF;
  END IF;
  PERFORM agentsql.check_definition('policy', jsonb_build_object('tenant_id', agentsql.tenant(), 'name', create_policy.name, 'target_kind', tk, 'target_name', tn),
                                    CASE WHEN cur.name IS NOT NULL THEN to_jsonb(cur) END);
  IF rscope IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM memory.scopes s WHERE s.tenant_id = agentsql.tenant() AND s.name = rscope) THEN PERFORM agentsql.raise('AS101', format('no memory scope "%s" here', rscope)); END IF;
    PERFORM agentsql.require('memory_scope', rscope, 'READ');
  ELSIF check_sql ~* '\mproven\s*\(' THEN PERFORM agentsql.raise('MEM321', 'proven() needs USING RULES IN a memory scope');
  END IF;
  -- not knowing isn't knowing it isn't so: allowing what can't be proven would let missing facts enable
  IF check_sql ~* '\mnot\s*\(?\s*proven\s*\(' OR check_sql ~* '\mproven\s*\([^()]*\)\s*(=\s*false|is\s+(false|not\s+true)|<>\s*true|!=\s*true)' THEN
    PERFORM agentsql.raise('MEM322', 'a policy can''t allow because something isn''t proven: write a rule for what does allow it, and check that');
  END IF;
  SELECT coalesce(max(p.version), 0) + 1 INTO v FROM agentsql.policies p WHERE p.tenant_id = agentsql.tenant() AND p.name = create_policy.name;
  -- the hash keeps tenants' and policies' function names apart however their names normalize
  fn := format('agentsql_pol.%I', left(regexp_replace(lower(agentsql.tenant() || '__' || name), '[^a-z0-9_]', '_', 'g'), 40)
               || '_' || left(md5(agentsql.tenant() || '/' || name), 10) || '_v' || v);
  expr := agentsql.compile_check(check_sql, phase, ptool, tk, tn);
  -- A check may read the author's tables (a service's tier, a customer's limit): the schemas on the
  -- author's search_path when the policy is created are fixed into the function, after agentsql and
  -- pg_catalog so built-in functions can't be shadowed. Later changes to anyone's search_path don't
  -- change what a policy reads.
  SELECT string_agg(quote_ident(s), ', ' ORDER BY ord) INTO path
  FROM unnest(current_schemas(false)) WITH ORDINALITY AS x(s, ord)
  WHERE s NOT IN ('agentsql', 'agentsql_pol', 'memory', 'pg_catalog') AND s NOT LIKE 'pg_temp%';
  BEGIN
    -- the body is a quoted literal, so no check text can end the CREATE FUNCTION and add statements of
    -- its own; inside, a STABLE SQL function can't write, and checks run read-only anyway
    EXECUTE format('CREATE FUNCTION %s(ctx jsonb) RETURNS boolean LANGUAGE sql STABLE SET search_path = %s AS %L',
                   fn, 'agentsql, pg_catalog' || coalesce(', ' || path, ''), format('SELECT (%s)::boolean', expr));
  EXCEPTION WHEN OTHERS THEN
    PERFORM agentsql.raise('AS300', format('policy "%s" does not compile: %s', name, SQLERRM));
  END;
  -- policy tests must pass before the new version becomes current (the version isn't saved yet: its
  -- function is tested as AgentSQL's own work)
  prev_internal := coalesce(current_setting('agentsql.internal', true), '');
  PERFORM set_config('agentsql.internal', '1', true);
  FOR t IN SELECT * FROM agentsql.policy_tests pt WHERE pt.tenant_id = agentsql.tenant() AND pt.policy_name = create_policy.name LOOP
    ok := agentsql.run_policy_test(fn, t.context, rscope);
    IF (ok AND t.expected = 'fail') OR (NOT ok AND t.expected = 'pass') THEN
      failures := failures || jsonb_build_object('test_id', t.test_id, 'expected', t.expected, 'got', CASE WHEN ok THEN 'pass' ELSE 'fail' END);
    END IF;
  END LOOP;
  PERFORM set_config('agentsql.internal', prev_internal, true);
  IF jsonb_array_length(failures) > 0 THEN
    PERFORM agentsql.raise('AS212', format('policy tests failed for "%s": %s', name, failures));
  END IF;
  UPDATE agentsql.policies p SET is_current = false WHERE p.tenant_id = agentsql.tenant() AND p.name = create_policy.name;
  INSERT INTO agentsql.policies (name, version, target_kind, target_name, phase, phase_tool, check_sql, fn_name, on_fail,
                                 approver_role, approval_ttl, message, priority, inherit, rule_scope)
  VALUES (name, v, tk, tn, phase, ptool, check_sql, fn, on_fail, options->>'approver_role',
          coalesce((options->>'approval_ttl')::interval, '24 hours'), options->>'message',
          coalesce((options->>'priority')::int, 100), coalesce((options->>'inherit')::boolean, true), rscope);
  RETURN v;
END $$;

-- Evaluate a compiled policy against a test context (no run needed).
-- fn must name a compiled policy function (looked up, never spliced as text): one of a policy of the
-- caller's tenant, or, in a trusted context, any (create_policy tests a version before saving it).
CREATE OR REPLACE FUNCTION agentsql.eval_policy_fn(fn text, ctx jsonb) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE ok boolean; f regproc;
BEGIN
  BEGIN f := to_regproc(fn); EXCEPTION WHEN OTHERS THEN f := NULL; END;
  IF f IS NULL OR (SELECT n.nspname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = f) <> 'agentsql_pol' THEN
    PERFORM agentsql.raise('AS100', 'not a policy function');
  END IF;
  IF NOT agentsql.trusted() THEN
    IF NOT EXISTS (SELECT 1 FROM agentsql.policies p WHERE p.tenant_id = agentsql.tenant() AND to_regproc(p.fn_name) = f) THEN
      PERFORM agentsql.raise('AS100', 'not a policy function of this tenant');
    END IF;
    -- trying a policy on contexts of one's choosing is testing it: ALTER on it, as for test_policies
    PERFORM agentsql.require('policy', (SELECT p.name FROM agentsql.policies p WHERE p.tenant_id = agentsql.tenant() AND to_regproc(p.fn_name) = f LIMIT 1), 'ALTER');
  END IF;
  fn := f::text;
  PERFORM set_config('agentsql.test_mode', transaction_timestamp()::text, true);
  PERFORM set_config('agentsql.test_approval', coalesce(ctx->>'approval_granted', 'false'), true);
  PERFORM set_config('agentsql.test_steps', coalesce(ctx->'steps', '[]')::text, true);
  BEGIN
    SET LOCAL transaction_read_only = on;   -- as in eval_policies: a check changes nothing
    EXECUTE format('SELECT %s($1)', fn) INTO ok USING ctx;
    RAISE SQLSTATE 'AS998' USING MESSAGE = coalesce(ok, false)::text;
  EXCEPTION WHEN SQLSTATE 'AS998' THEN ok := SQLERRM = 'true';
  END;
  PERFORM set_config('agentsql.test_mode', 'off', true);
  RETURN ok;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('agentsql.test_mode', 'off', true);
  RETURN false;
END $$;

-- One policy test. A policy that rests on rules is tested on made-up facts, in the context's "facts" (e.g.
-- "service('billing'), health_checked('billing')"), with the scope's rules or p_rules run on them.
CREATE OR REPLACE FUNCTION agentsql.run_policy_test(fn text, ctx jsonb, p_scope text, p_rules jsonb DEFAULT NULL) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE s uuid; ok boolean; t text := agentsql.tenant();
BEGIN
  IF p_scope IS NULL THEN RETURN agentsql.eval_policy_fn(fn, ctx); END IF;
  s := memory.test_set(t, p_scope, coalesce(ctx->>'facts', ''), coalesce(p_rules, memory.active_rules(t, p_scope)));
  PERFORM set_config('agentsql.rule_set', jsonb_build_object('set', s, 'tenant', t, 'scope', p_scope)::text, true);
  ok := agentsql.eval_policy_fn(fn, ctx);
  PERFORM set_config('agentsql.rule_set', '', true);
  DELETE FROM memory.derived d WHERE d.set_id = s;
  RETURN ok;
END $$;

-- A policy's tests decide whether its next version may be saved: adding one needs ALTER on it (or
-- CREATE POLICY before it exists).
CREATE OR REPLACE FUNCTION agentsql.create_policy_test(policy text, context jsonb, expected text) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE id uuid;
BEGIN
  -- tests belong to a policy that exists (tests planted for a name not yet taken would bind its author)
  IF NOT EXISTS (SELECT 1 FROM agentsql.policies p WHERE p.tenant_id = agentsql.tenant() AND p.name = create_policy_test.policy) THEN
    PERFORM agentsql.raise('AS101', format('policy "%s" not found', create_policy_test.policy));
  END IF;
  PERFORM agentsql.require('policy', create_policy_test.policy, 'ALTER');
  INSERT INTO agentsql.policy_tests (policy_name, context, expected) VALUES (create_policy_test.policy, create_policy_test.context, create_policy_test.expected)
  RETURNING test_id INTO id;
  RETURN id;
END $$;

CREATE OR REPLACE FUNCTION agentsql.test_policies(policy text DEFAULT NULL) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE t record; ok boolean; total int := 0; failures jsonb := '[]';
BEGIN
  FOR t IN SELECT pt.*, p.fn_name, p.rule_scope FROM agentsql.policy_tests pt
           JOIN agentsql.policies p ON p.tenant_id = pt.tenant_id AND p.name = pt.policy_name AND p.is_current
           WHERE pt.tenant_id = agentsql.tenant() AND (policy IS NULL OR pt.policy_name = policy)
             AND agentsql.has_privilege(pt.tenant_id, agentsql.principal(), 'policy', pt.policy_name, 'ALTER') LOOP
    total := total + 1;
    ok := agentsql.run_policy_test(t.fn_name, t.context, t.rule_scope);
    IF (ok AND t.expected = 'fail') OR (NOT ok AND t.expected = 'pass') THEN
      failures := failures || jsonb_build_object('policy', t.policy_name, 'test_id', t.test_id, 'expected', t.expected,
                                                 'got', CASE WHEN ok THEN 'pass' ELSE 'fail' END, 'context', t.context);
    END IF;
  END LOOP;
  RETURN jsonb_build_object('tests', total, 'failed', jsonb_array_length(failures), 'passed', jsonb_array_length(failures) = 0, 'failures', failures);
END $$;

-- Is a run's answer checked before it is accepted (a before_output policy, or the agent's own checks)?
-- Then, in an enforced tenant, the executor doesn't stream it as it is written: a blocked answer must
-- not reach anyone. (An open tenant streams the draft; whoever reads it also writes the policies.)
CREATE OR REPLACE FUNCTION agentsql.output_is_checked(p_run uuid) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
DECLARE out boolean;
BEGIN
  WITH RECURSIVE chain AS (
    SELECT r.run_id, r.parent_run_id, r.agent_name, r.agent_version, r.tenant_id FROM agentsql.runs r WHERE r.run_id = p_run
    UNION ALL
    SELECT r.run_id, r.parent_run_id, r.agent_name, r.agent_version, r.tenant_id FROM agentsql.runs r JOIN chain c ON r.run_id = c.parent_run_id)
SELECT agentsql.enforced((SELECT r.tenant_id FROM agentsql.runs r WHERE r.run_id = p_run)) AND (
         EXISTS (SELECT 1 FROM agentsql.agents a JOIN chain c ON a.tenant_id = c.tenant_id AND a.name = c.agent_name AND a.version = c.agent_version
                 WHERE (jsonb_array_length(coalesce(a.options->'checks', '[]')) > 0 OR coalesce((a.options->>'self_check')::boolean, false)))
      OR EXISTS (SELECT 1 FROM agentsql.policies pol, chain c
                 WHERE pol.tenant_id = c.tenant_id AND pol.is_current AND pol.enabled AND pol.phase = 'before_output'
                   AND (pol.target_kind IN ('all_agents', 'skill') OR (pol.target_kind = 'agent' AND pol.target_name = c.agent_name)))) INTO out;
  RETURN coalesce(out, false);
END $$;

-- ---------------------------------------------------------------- policy evaluation
-- Runs every applicable policy for a phase. Returns {"decision": allow|deny|approval, "results": [...]}.
-- Policies of ancestor runs' agents apply too when inherit = true.
CREATE OR REPLACE FUNCTION agentsql.eval_policies(p_phase text, p_run agentsql.runs, p_tool text, p_ctx jsonb, p_step uuid)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  p record; ok boolean; msg text; asked text; proofs jsonb; results jsonb := '[]'; need_approval boolean := false; appr record;
  tool_v text := (SELECT x.version::text FROM agentsql.tools x WHERE x.tenant_id = p_run.tenant_id AND x.name = p_tool AND x.is_current);
BEGIN
  -- the gate's: for a run as stored and one of its steps (a row made up by a caller is refused)
  IF NOT agentsql.trusted() AND (NOT EXISTS (SELECT 1 FROM agentsql.runs x WHERE x.run_id = p_run.run_id AND to_jsonb(x) = to_jsonb(p_run))
     OR p_run.tenant_id IS DISTINCT FROM agentsql.tenant()
     OR (p_step IS NOT NULL AND EXISTS (SELECT 1 FROM agentsql.steps x WHERE x.step_id = p_step AND x.run_id <> p_run.run_id))) THEN
    PERFORM agentsql.raise('AS100', 'eval_policies is internal to AgentSQL');
  END IF;
  PERFORM set_config('agentsql.cur_run', p_run.run_id::text, true);
  PERFORM set_config('agentsql.cur_step', coalesce(p_step::text, ''), true);
  FOR p IN
    WITH RECURSIVE chain AS (
      SELECT r.run_id, r.parent_run_id, r.agent_name, 0 AS lvl FROM agentsql.runs r WHERE r.run_id = p_run.run_id
      UNION ALL
      SELECT r.run_id, r.parent_run_id, r.agent_name, c.lvl + 1 FROM agentsql.runs r JOIN chain c ON r.run_id = c.parent_run_id
    )
    SELECT * FROM (SELECT DISTINCT ON (pol.name) pol.* FROM agentsql.policies pol
    WHERE pol.tenant_id = p_run.tenant_id AND pol.is_current AND pol.enabled AND pol.phase = p_phase
      AND (p_phase <> 'before_tool' OR pol.phase_tool IN ('*', p_tool))
      AND ( pol.target_kind = 'all_agents'
         OR (pol.target_kind = 'tool' AND pol.target_name = p_tool)
         OR (pol.target_kind = 'agent' AND pol.target_name = p_run.agent_name)
         OR (pol.target_kind = 'agent' AND pol.inherit AND pol.target_name IN (SELECT agent_name FROM chain WHERE lvl > 0))
         OR (pol.target_kind = 'skill' AND pol.target_name = ANY (agentsql.loaded_skills(p_run.run_id))) )
    ORDER BY pol.name, pol.priority) x
    ORDER BY x.priority, x.name
  LOOP
    PERFORM set_config('agentsql.cur_policy', p.name, true);
    msg := p.message; asked := NULL; proofs := NULL;
    IF p.rule_scope IS NOT NULL THEN   -- before the read-only part: deriving writes
      PERFORM set_config('agentsql.rule_set', jsonb_build_object('set', memory.set_for(p_run.tenant_id, p.rule_scope), 'tenant', p_run.tenant_id, 'scope', p.rule_scope)::text, true);
      PERFORM set_config('agentsql.proven_log', '', true);
    END IF;
    -- A check is the policy author's SQL, run here with whoever's rights are evaluating it (often the
    -- executor's): read-only, so a check can't change anything, and in a subtransaction that the
    -- result is raised out of, which also undoes the read-only setting.
    BEGIN
      SET LOCAL transaction_read_only = on;
      EXECUTE format('SELECT %s($1)', p.fn_name) INTO ok USING p_ctx;
      RAISE SQLSTATE 'AS998' USING MESSAGE = coalesce(ok, false)::text, DETAIL = coalesce(current_setting('agentsql.proven_log', true), '');
    EXCEPTION
      WHEN SQLSTATE 'AS998' THEN
        ok := SQLERRM = 'true';
        GET STACKED DIAGNOSTICS asked = PG_EXCEPTION_DETAIL;
      WHEN OTHERS THEN ok := false; p.on_fail := 'deny'; msg := 'policy_error: ' || SQLERRM;   -- fail closed
    END;
    IF p.rule_scope IS NOT NULL THEN
      SELECT jsonb_agg(memory.keep_proof((current_setting('agentsql.rule_set')::jsonb->>'set')::uuid, p_run.tenant_id, p.rule_scope, q->'claim', q->'verdict', q->>'missing', 'policy', p_run.run_id, p_step, p.name)),
             CASE WHEN ok THEN msg ELSE concat_ws('. ', msg, string_agg(q->>'missing', '; ')) END
        INTO proofs, msg FROM jsonb_array_elements(coalesce(nullif(asked, ''), '[]')::jsonb) q;
      PERFORM set_config('agentsql.rule_set', '', true);
    END IF;
    IF ok THEN
      results := results || jsonb_strip_nulls(jsonb_build_object('policy', p.name, 'version', p.version, 'outcome', 'pass', 'proofs', proofs));
      CONTINUE;
    END IF;
    IF p.on_fail = 'warn' THEN
      results := results || (jsonb_build_object('policy', p.name, 'version', p.version, 'outcome', 'warn', 'message', msg) || jsonb_strip_nulls(jsonb_build_object('proofs', proofs)));
    ELSIF p.on_fail = 'require_approval' AND p_step IS NOT NULL THEN
      SELECT * INTO appr FROM agentsql.approvals a WHERE a.step_id = p_step AND a.policy_name = p.name ORDER BY a.created_at DESC LIMIT 1;
      -- an approval is for the tool as it was when asked: if the tool has changed since, ask again
      IF appr.approval_id IS NOT NULL AND appr.status IN ('approved', 'pending') AND p_tool IS NOT NULL
         AND appr.request->>'tool_version' IS DISTINCT FROM tool_v THEN
        UPDATE agentsql.approvals SET status = 'expired', decision_reason = 'the tool changed after this was requested', decided_at = now()
        WHERE approval_id = appr.approval_id AND status = 'pending';
        SELECT * INTO appr FROM agentsql.approvals a WHERE false;   -- none that counts
      END IF;
      IF appr.approval_id IS NOT NULL AND appr.status IN ('denied','expired') THEN
        results := results || jsonb_build_object('policy', p.name, 'version', p.version, 'outcome', 'deny',
                     'message', format('approval %s: %s', appr.status, coalesce(appr.decision_reason, coalesce(msg, p.name))));
        RETURN jsonb_build_object('decision', 'deny', 'results', results);
      END IF;
      IF appr.approval_id IS NULL THEN
        INSERT INTO agentsql.approvals (tenant_id, run_id, step_id, policy_name, policy_version, approver_role, request, expires_at)
        VALUES (p_run.tenant_id, p_run.run_id, p_step, p.name, p.version, p.approver_role,
                -- the sandbox mode too: in a stub or shadow run, earlier results in the trace may be made up
                jsonb_build_object('agent', p_run.agent_name, 'tool', p_tool, 'tool_version', tool_v, 'args', p_ctx->'args', 'message', msg, 'input', p_run.input,
                                   'sandbox', p_run.sandbox_mode),
                now() + p.approval_ttl);
      END IF;
      need_approval := true;
      results := results || (jsonb_build_object('policy', p.name, 'version', p.version, 'outcome', 'require_approval', 'message', msg) || jsonb_strip_nulls(jsonb_build_object('proofs', proofs)));
    ELSE
      results := results || (jsonb_build_object('policy', p.name, 'version', p.version, 'outcome', 'deny', 'message', coalesce(msg, p.name || ' failed')) || jsonb_strip_nulls(jsonb_build_object('proofs', proofs)));
      RETURN jsonb_build_object('decision', 'deny', 'results', results);
    END IF;
  END LOOP;
  RETURN jsonb_build_object('decision', CASE WHEN need_approval THEN 'approval' ELSE 'allow' END, 'results', results);
END $$;

CREATE OR REPLACE FUNCTION agentsql.policy_ctx(r agentsql.runs, tool text, args jsonb, seq int) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('run_id', r.run_id, 'root_run_id', r.root_run_id, 'parent_run_id', r.parent_run_id,
    'agent', r.agent_name, 'agent_version', r.agent_version, 'tool', tool, 'args', coalesce(args, '{}'),
    'output', coalesce(args, '{}'), 'input', r.input, 'invoker', r.invoker, 'sandbox_mode', r.sandbox_mode,
    'step_seq', seq, 'depth', r.depth, 'tenant_id', r.tenant_id)
$$;

-- ---------------------------------------------------------------- the step gate
-- Steps must be inserted as 'proposed'. Only this trigger moves a step to allowed / blocked /
-- awaiting_approval. Executors move steps through running -> executed -> committed afterwards.
CREATE OR REPLACE FUNCTION agentsql.steps_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r agentsql.runs; a agentsql.agents; d jsonb; err text; phase text; spent numeric; b record;
  lim int; n_fail int; n_msgs int; last_msg text; tv int; tk text; pargs jsonb; prev_call agentsql.steps;
BEGIN
  IF TG_OP = 'UPDATE' AND NOT (OLD.status = 'awaiting_approval' AND NEW.status = 'proposed') THEN
    IF NEW.status = OLD.status THEN RETURN NEW; END IF;
    IF NOT (
         (OLD.status = 'allowed'   AND NEW.status IN ('running','committed','cancelled'))
      OR (OLD.status = 'running'   AND NEW.status IN ('running','executed','committed','failed','cancelled'))
      OR (OLD.status = 'executed'  AND NEW.status IN ('committed','failed'))
      OR (OLD.status = 'failed'    AND NEW.status IN ('running'))
      OR (OLD.status = 'committed' AND NEW.status IN ('compensated'))
      OR (OLD.status = 'awaiting_approval' AND NEW.status IN ('cancelled'))
      OR (OLD.status = 'proposed'  AND NEW.status IN ('cancelled'))
    ) THEN
      PERFORM agentsql.raise('AS002', format('illegal step transition %s -> %s', OLD.status, NEW.status));
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status <> 'proposed' THEN PERFORM agentsql.raise('AS001', 'steps must be inserted as proposed'); END IF;

  SELECT * INTO r FROM agentsql.runs WHERE run_id = NEW.run_id;
  -- serialize spend checks across the run tree
  PERFORM 1 FROM agentsql.runs WHERE run_id = r.root_run_id FOR UPDATE;
  SELECT * INTO a FROM agentsql.agents WHERE tenant_id = r.tenant_id AND name = r.agent_name AND version = r.agent_version;

  -- Every pass through the gate (a re-gate after an approval too) judges the tool as it is now: its
  -- current version and kind. The executor runs only that version.
  IF NEW.kind IN ('tool', 'subagent') AND NEW.tool_name NOT IN ('update_plan', 'ask_user', 'load_skill', 'read_skill_file', 'search_tools', 'search_feed', 'build_tool', 'write_skill', 'create_agent', 'define_entity', 'define_action', 'define_surface', 'define_automation', 'define_connector', 'define_app', 'read_app', 'map_agent', 'prove', 'propose_rule') THEN
    SELECT x.version, CASE WHEN x.kind = 'agent' THEN 'subagent' ELSE 'tool' END INTO tv, tk
    FROM agentsql.tools x WHERE x.tenant_id = r.tenant_id AND x.name = NEW.tool_name AND x.is_current;
    IF tk IS NULL THEN
      -- a name that isn't a tool (made up by the model, or put in its mouth by content it read): the
      -- model is told, and the run goes on
      NEW.status := 'blocked';
      NEW.policy_result := jsonb_build_array(jsonb_build_object('policy', 'unknown_tool', 'outcome', 'deny',
        'message', format('There is no tool named %s. Use one of the tools you were given.', left(NEW.tool_name, 100))));
      RETURN NEW;
    END IF;
    NEW.tool_version := tv; NEW.kind := tk;
    -- an agent tool whose agent was deleted: the model is told, and the run goes on (spawning it would
    -- fail the whole run; a remembered plan or an old feed post can still name it)
    IF tk = 'subagent' AND NOT EXISTS (SELECT 1 FROM agentsql.tools x JOIN agentsql.agents g ON g.tenant_id = x.tenant_id
                                         AND g.name = x.target->>'agent' AND g.is_current
                                       WHERE x.tenant_id = r.tenant_id AND x.name = NEW.tool_name AND x.is_current) THEN
      NEW.status := 'blocked';
      NEW.policy_result := jsonb_build_array(jsonb_build_object('policy', 'unknown_agent', 'outcome', 'deny',
        'message', format('The agent %s calls no longer exists. Do this part yourself with your other tools.', left(NEW.tool_name, 100))));
      RETURN NEW;
    END IF;
    -- an argument that is its parameter's type name or a template slot ("string", "<task>", "{{query}}"):
    -- some models copy the schema instead of filling it in, and the call would run on that word
    SELECT format('%s is %s, the parameter''s type or a placeholder, not a value: call %s again with the real %s',
                  k, to_jsonb(v)::text, NEW.tool_name, k) INTO err
    FROM jsonb_each_text(CASE WHEN jsonb_typeof(NEW.args) = 'object' THEN NEW.args ELSE '{}' END) AS e(k, v0),
         LATERAL (SELECT btrim(v0) AS v) x
    WHERE jsonb_typeof(NEW.args->k) = 'string'
      AND (lower(regexp_replace(v, '\s*\((optional|required)\)$', '', 'i')) IN ('string', 'str', 'number', 'integer', 'int', 'float', 'boolean', 'bool', 'object', 'array', 'any', 'null')
           OR v ~ '^<[^<>]{1,40}>$' OR v ~ '^\{\{[^{}]{1,40}\}\}$')
    LIMIT 1;
    IF err IS NOT NULL THEN
      NEW.status := 'blocked';
      NEW.policy_result := jsonb_build_array(jsonb_build_object('policy', 'placeholder_args', 'outcome', 'deny', 'message', err));
      RETURN NEW;
    END IF;
  END IF;

  -- A plan that needs sign-off waits for a human before the agent acts (agent option plan_approval).
  IF NEW.kind = 'plan' AND NEW.args->>'approval' = 'required' THEN
    SELECT * INTO b FROM agentsql.approvals ap WHERE ap.step_id = NEW.step_id ORDER BY ap.created_at DESC LIMIT 1;
    IF b.approval_id IS NULL THEN
      INSERT INTO agentsql.approvals (tenant_id, run_id, step_id, policy_name, policy_version, approver_role, request, expires_at)
      VALUES (r.tenant_id, r.run_id, NEW.step_id, 'plan_approval', 0, a.options->>'plan_approver_role',
              jsonb_build_object('agent', r.agent_name, 'kind', 'plan', 'plan', NEW.thought, 'items', NEW.args->'items', 'allowed_tools', coalesce(NEW.args->'allowed_tools', '[]'::jsonb), 'input', r.input),
              now() + coalesce((a.options->>'plan_approval_ttl')::interval, interval '7 days'));
      NEW.status := 'awaiting_approval';
      NEW.policy_result := jsonb_build_array(jsonb_build_object('policy', 'plan_approval', 'outcome', 'require_approval', 'message', 'Plan needs sign-off before the agent acts'));
    ELSIF b.status = 'approved' THEN
      NEW.status := 'committed';
      NEW.policy_result := jsonb_build_array(jsonb_build_object('policy', 'plan_approval', 'outcome', 'pass',
                             'message', coalesce('Approved by ' || b.decided_by, 'Approved') || coalesce(': ' || b.decision_reason, '')));
    ELSIF b.status IN ('denied', 'expired') THEN
      NEW.status := 'blocked';
      NEW.policy_result := jsonb_build_array(jsonb_build_object('policy', 'plan_approval', 'outcome', 'deny',
                             'message', 'Plan ' || CASE b.status WHEN 'denied' THEN 'rejected' ELSE 'approval expired' END || coalesce(': ' || b.decision_reason, '')));
    ELSE
      NEW.status := 'awaiting_approval';
    END IF;
    RETURN NEW;
  END IF;

  -- reasoning-only steps (notes, plans, self-checks, compaction summaries) take no action
  IF NEW.kind IN ('note','plan','check','compaction','message') THEN NEW.status := 'committed'; RETURN NEW; END IF;

  -- structural limits
  IF NEW.kind IN ('tool','subagent') THEN
    IF NEW.tool_name = 'update_plan' THEN
      IF NOT coalesce((a.options->>'plan_first')::boolean OR (a.options->>'todo')::boolean OR a.options ? 'plan_approval', false) THEN
        err := format('agent %s does not keep a plan (set plan_first or todo)', a.name);
      END IF;
    ELSIF NEW.tool_name = 'ask_user' THEN
      IF r.thread_id IS NULL AND NOT coalesce((a.options->>'ask_user')::boolean, false) THEN
        err := format('agent %s cannot ask the user questions in this run (no conversation thread; set agent option ask_user)', a.name);
      ELSIF coalesce(NEW.args->>'question', '') = '' THEN
        err := 'ask_user needs a question';
      END IF;
    ELSIF NEW.tool_name = 'build_tool' THEN     -- a code tool of its own (agent option build_tools)
      err := agentsql.build_tool_error(r, a, NEW.args);
    ELSIF NEW.tool_name = 'search_tools' THEN   -- finds and loads the agent's own tools; adds no rights
      IF a.options->>'tool_search' = 'off' THEN
        err := format('agent %s has tool search turned off; use the tools you were given', a.name);
      ELSIF coalesce(NEW.args->>'query', '') = '' AND jsonb_typeof(NEW.args->'names') IS DISTINCT FROM 'array' THEN
        err := 'search_tools needs a query (what you want to do) or names';
      END IF;
    ELSIF NEW.tool_name IN ('define_entity', 'define_action') THEN   -- parts of an app (agent option build_apps, R__14)
      err := agentsql.define_app_error(r, a, NEW.tool_name, NEW.args);
    ELSIF NEW.tool_name IN ('define_surface', 'define_automation', 'define_connector', 'define_app', 'read_app') THEN
      -- a screen, an automation, a connector or an app (agent option build_apps, R__15, R__16, R__23); checked in full when saved.
      -- read_app reads an app's source to change it (R__23)
      IF coalesce((a.options->>'build_apps')::boolean, false) IS NOT TRUE THEN
        err := format('agent %s can''t define apps (agent option build_apps is off)', a.name);
      ELSIF NEW.tool_name = 'read_app' THEN
        NULL;   -- any name, or none: no name lists the apps, and a wrong one gets the list in its error
      ELSIF coalesce(NEW.args->>'name', '') !~ '^[a-z][a-z0-9_]{1,62}$' THEN
        err := 'name: 2 to 63 lower-case letters, digits and underscores, starting with a letter';
      ELSIF coalesce(btrim(NEW.args->>'description'), '') = '' AND NOT (NEW.tool_name = 'define_app' AND NEW.args ? 'edits') THEN
        err := format('%s needs a description', NEW.tool_name);
      ELSIF NEW.tool_name = 'define_surface' AND jsonb_typeof(NEW.args->'spec') IS DISTINCT FROM 'object' THEN
        err := 'define_surface needs a spec {title, data, root}';
      ELSIF NEW.tool_name = 'define_app' AND NEW.args ? 'edits' AND (jsonb_typeof(NEW.args->'edits') IS DISTINCT FROM 'array' OR NEW.args ? 'files') THEN
        err := 'define_app takes either files (a new app, or all of it) or edits [{file, find, replace}] to the saved app, not both';
      ELSIF NEW.tool_name = 'define_app' AND NOT NEW.args ? 'edits' AND (jsonb_typeof(NEW.args->'files') IS DISTINCT FROM 'object' OR jsonb_typeof(NEW.args->'tools') IS DISTINCT FROM 'array') THEN
        err := 'define_app needs files {"App.tsx": "…"} and tools [the tool names it calls], or edits [{file, find, replace}] to change the saved app';
      END IF;
    ELSIF NEW.tool_name = 'write_skill' THEN    -- a skill of its own, posted to the feed (agent option write_skills)
      err := agentsql.write_skill_error(r, a, NEW.args);
    ELSIF NEW.tool_name = 'create_agent' THEN   -- an agent, posted to the feed (agent option create_agents)
      err := agentsql.create_agent_error(r, a, NEW.args);
      -- An agent is for work that recurs. Models told so in words still made one for the request in front of
      -- them and handed it the whole job, then the feed offered that one-off agent to every later run. So a new
      -- agent needs the request (the top of the run tree) to have come up before: a similar request that
      -- succeeded in the last 90 days. Otherwise the agent does the work itself; if it recurs, the after-run
      -- review (or the next run) makes the agent. Agent option create_agents: "always" skips this check.
      IF err IS NULL AND a.options->>'create_agents' IS DISTINCT FROM 'always'
         AND NOT EXISTS (SELECT 1 FROM agentsql.agents x WHERE x.tenant_id = r.tenant_id AND x.name = NEW.args->>'name')
         AND jsonb_array_length(agentsql.similar_requests(r.tenant_id, r.root_run_id,
               (SELECT memory.goal_text(t.input) FROM agentsql.runs t WHERE t.run_id = r.root_run_id), 1)) = 0 THEN
        err := 'nothing like this request has come up before, so an agent for it would be a one-off: do the work '
            || 'yourself, with your tools and skills. If requests like it recur, an agent for them is made after a run '
            || 'that succeeds.';
      END IF;
    ELSIF NEW.tool_name = 'map_agent' THEN      -- one of its agent tools, once per item (R__22); each item is gated too
      err := agentsql.map_agent_error(r, a, NEW.args);
    ELSIF NEW.tool_name IN ('prove', 'propose_rule') THEN   -- reasoning over its memory scope (R__25)
      err := CASE WHEN agentsql.reasoning_scope(r) IS NULL THEN format('agent %s has no memory scope to reason over', a.name)
        WHEN NEW.tool_name = 'propose_rule' AND NOT coalesce((a.options->>'propose_rules')::boolean, false) THEN format('agent %s doesn''t propose rules', a.name)
        WHEN NEW.tool_name = 'prove' AND (coalesce(btrim(NEW.args->>'predicate'), '') = '' OR coalesce(btrim(NEW.args->>'subject'), '') = '') THEN 'prove needs a predicate and a subject'
        WHEN NEW.tool_name = 'propose_rule' AND (coalesce(btrim(NEW.args->>'name'), '') = '' OR coalesce(btrim(NEW.args->>'rule'), '') = '') THEN 'propose_rule needs a name and a rule' END;
    ELSIF NEW.tool_name = 'search_feed' THEN    -- finds what agents made; their tools are usable by any agent
      IF coalesce(btrim(NEW.args->>'query'), '') = '' THEN
        err := 'search_feed needs a query (what you want to do)';
      ELSIF NEW.args ? 'kind' AND NEW.args->>'kind' NOT IN ('tool', 'skill', 'agent') THEN
        err := 'search_feed: kind is tool, skill or agent';
      END IF;
    ELSIF NEW.tool_name IN ('load_skill', 'read_skill_file') THEN
      err := CASE
        -- a skill an agent wrote is in the feed for every agent
        WHEN NEW.tool_name = 'load_skill' AND agentsql.agent_written_skill(r.tenant_id, NEW.args->>'name') THEN NULL
        WHEN NEW.tool_name = 'read_skill_file' AND NEW.args->>'name' = ANY (agentsql.loaded_skills(r.run_id)) THEN NULL
        -- a file of a skill the agent has: reading it needs no load first (refusing that only cost a turn)
        WHEN NEW.tool_name = 'read_skill_file' AND NEW.args->>'name' = ANY (a.skills) THEN NULL
        WHEN NEW.tool_name = 'read_skill_file' AND agentsql.agent_written_skill(r.tenant_id, NEW.args->>'name') THEN NULL
        WHEN cardinality(a.skills) = 0 THEN format('agent %s has no skills', a.name)
        WHEN NEW.tool_name = 'load_skill' AND NOT (NEW.args->>'name' = ANY (a.skills))
          THEN format('skill "%s" is not attached to agent %s (attached: %s)', NEW.args->>'name', a.name, array_to_string(a.skills, ', '))
        WHEN NEW.tool_name = 'read_skill_file'
          THEN format('skill "%s" is not attached to agent %s (attached: %s)', NEW.args->>'name', a.name, array_to_string(a.skills, ', '))
        END;
    ELSIF NOT (NEW.tool_name = ANY (a.tools))
          AND NOT (NEW.tool_name = ANY (agentsql.skill_tools(r.tenant_id, agentsql.loaded_skills(r.run_id))))
          AND NOT (NEW.tool_name = ANY (agentsql.agent_built_tools(r.tenant_id, a)))
          AND NOT (NEW.tool_name = ANY (agentsql.defined_actions(r.tenant_id, a.name)))   -- actions it defined (R__14)
          AND NOT (NEW.tool_name = ANY (agentsql.connection_tools(r.tenant_id, a.name)))   -- connected services (R__20)
          -- a direct agent (surfaces R__15, apps R__23) calls actions, connectors and connected services' tools, with its caller's rights only
          AND NOT (coalesce((a.options->>'direct')::boolean, false)
                   AND EXISTS (SELECT 1 FROM agentsql.tools x WHERE x.tenant_id = r.tenant_id AND x.name = NEW.tool_name AND x.is_current AND agentsql.app_callable(x))) THEN
      SELECT format('tool "%s" is unlocked by skill %s; load it first with load_skill', NEW.tool_name, string_agg(s.name, ' or '))
        INTO err FROM agentsql.skills s
        WHERE s.tenant_id = r.tenant_id AND s.is_current AND s.status = 'active' AND s.name = ANY (a.skills) AND NEW.tool_name = ANY (s.tools)
        HAVING count(*) > 0;   -- no skill unlocks it: not "unlocked by skill <nothing>"
      err := coalesce(err, format('tool "%s" is not available to agent %s', NEW.tool_name, a.name));
    END IF;
    -- An agent with plan sign-off acts only once a plan is committed (approved, or reused from memory
    -- under 'new_only'). Asking the user and reading skills are not actions.
    IF err IS NULL AND a.options->>'plan_approval' IN ('true', 'new_only')
       AND NEW.tool_name NOT IN ('update_plan', 'ask_user', 'load_skill', 'read_skill_file', 'search_tools', 'search_feed', 'prove')
       -- only a plan that went through sign-off counts (a to-do list the agent wrote itself with
       -- update_plan, or a review's adjustment, doesn't), or under 'new_only' one reused from memory
       AND NOT EXISTS (SELECT 1 FROM agentsql.steps p WHERE p.run_id = r.run_id AND p.kind = 'plan' AND p.status = 'committed'
                         AND (p.args->>'approval' = 'required'
                              OR (a.options->>'plan_approval' = 'new_only' AND p.args->>'source' = 'memory'
                                  AND memory.plan_signed_off((p.args->>'plan_id')::uuid, r.tenant_id, r.agent_name)))) THEN
      err := format('agent %s needs a signed-off plan before it uses tools; %s cannot run yet', a.name, NEW.tool_name);
    END IF;
    -- ... and acts within it: the tools the signed-off plan names (or, reused from memory, the remembered
    -- plan's own steps). A tool outside it needs a new plan and a new sign-off.
    IF err IS NULL AND a.options->>'plan_approval' IN ('true', 'new_only')
       AND NEW.tool_name NOT IN ('update_plan', 'ask_user', 'load_skill', 'read_skill_file', 'search_tools', 'search_feed', 'prove') THEN
      SELECT p.args INTO pargs FROM agentsql.steps p WHERE p.run_id = r.run_id AND p.kind = 'plan' AND p.status = 'committed'
        AND (p.args->>'approval' = 'required'
             OR (a.options->>'plan_approval' = 'new_only' AND p.args->>'source' = 'memory'
                 AND memory.plan_signed_off((p.args->>'plan_id')::uuid, r.tenant_id, r.agent_name)))
      ORDER BY p.seq DESC LIMIT 1;
      IF NOT (coalesce(pargs->'allowed_tools', '[]'::jsonb) ? NEW.tool_name) THEN
        err := format('%s is not in the signed-off plan; a plan that includes it needs a new sign-off', NEW.tool_name);
      END IF;
    END IF;
    -- grants: the agent's, and the caller's (runs act with the caller's rights)
    IF err IS NULL AND agentsql.enforced(r.tenant_id) THEN
      err := agentsql.gate_privilege_error(r, NEW);
      IF err IS NOT NULL THEN
        NEW.status := 'blocked';
        NEW.policy_result := jsonb_build_array(jsonb_build_object('policy', 'privilege', 'outcome', 'deny', 'message', err));
        RETURN NEW;
      END IF;
    END IF;
    IF err IS NOT NULL THEN
      NEW.status := 'blocked';
      NEW.policy_result := jsonb_build_array(jsonb_build_object('policy', 'structural', 'outcome', 'deny', 'message', err));
      RETURN NEW;
    END IF;
    -- An agent asking itself, or an agent above it in this task, for the work it was asked to do only passes
    -- the work round in a circle (one agent made agents asked themselves until the depth limit, each level
    -- repeating the same calls).
    IF NEW.kind = 'subagent' AND EXISTS (
         WITH RECURSIVE up AS (SELECT r.run_id, r.parent_run_id, r.agent_name
                               UNION ALL SELECT p.run_id, p.parent_run_id, p.agent_name FROM agentsql.runs p JOIN up ON p.run_id = up.parent_run_id)
         SELECT 1 FROM up JOIN agentsql.tools t ON t.tenant_id = r.tenant_id AND t.name = NEW.tool_name AND t.is_current
         WHERE up.agent_name = t.target->>'agent') THEN
      NEW.status := 'blocked';
      NEW.policy_result := jsonb_build_array(jsonb_build_object('policy', 'structural', 'outcome', 'deny', 'message',
        format('%s is you, or the agent that asked you: do the work yourself with your tools', NEW.tool_name)));
      RETURN NEW;
    END IF;
    -- A sub-agent calls only the agents its own definition gives it, not ones agents made (the feed's): it was
    -- given a piece of work to do, not to hand on again.
    IF NEW.kind = 'subagent' AND r.depth > 0 AND NOT (NEW.tool_name = ANY (a.tools)) THEN
      NEW.status := 'blocked';
      NEW.policy_result := jsonb_build_array(jsonb_build_object('policy', 'structural', 'outcome', 'deny', 'message',
        format('a sub-agent can''t hand its work to %s: do it yourself with your tools', NEW.tool_name)));
      RETURN NEW;
    END IF;
    IF NEW.kind = 'subagent' AND r.depth + 1 > a.max_depth THEN
      NEW.status := 'blocked';
      NEW.policy_result := jsonb_build_array(jsonb_build_object('policy', 'structural', 'outcome', 'deny', 'message', 'max subagent depth reached'));
      RETURN NEW;
    END IF;
    -- subagents started in one turn run in parallel, so fan-out is counted per turn
    -- (a map_agent call's items aren't: it starts them a few at a time)
    IF NEW.kind = 'subagent' AND NEW.map_step_id IS NULL AND (SELECT count(*) FROM agentsql.steps x WHERE x.run_id = NEW.run_id AND x.seq = NEW.seq
                                    AND x.kind = 'subagent' AND x.status <> 'blocked' AND x.step_id <> NEW.step_id) >= a.max_fanout THEN
      NEW.status := 'blocked';
      NEW.policy_result := jsonb_build_array(jsonb_build_object('policy', 'structural', 'outcome', 'deny',
                             'message', format('max_fanout (%s) subagents per turn reached', a.max_fanout)));
      RETURN NEW;
    END IF;
    -- arguments must match the tool's declared parameters (built-ins validate their own)
    IF NEW.tool_name NOT IN ('update_plan', 'load_skill', 'read_skill_file', 'ask_user', 'search_tools', 'search_feed', 'build_tool', 'write_skill', 'create_agent', 'define_entity', 'define_action', 'define_surface', 'define_automation', 'define_connector', 'define_app', 'read_app', 'map_agent', 'prove', 'propose_rule') THEN
      err := agentsql.validate_output((SELECT t.params_schema FROM agentsql.tools t WHERE t.tenant_id = r.tenant_id AND t.name = NEW.tool_name AND t.is_current),
                                      coalesce(NEW.args, '{}'));
      IF err IS NOT NULL THEN
        NEW.status := 'blocked';
        NEW.policy_result := jsonb_build_array(jsonb_build_object('policy', 'tool_args', 'outcome', 'deny', 'message', 'invalid arguments: ' || err));
        RETURN NEW;
      END IF;
      -- a required text argument left empty ({"task": ""}) passes the schema, and the call would run on nothing
      SELECT format('%s is empty: call %s again with the real %s', k, NEW.tool_name, k) INTO err
      FROM agentsql.tools t, jsonb_array_elements_text(coalesce(t.params_schema->'required', '[]')) AS k
      WHERE t.tenant_id = r.tenant_id AND t.name = NEW.tool_name AND t.is_current
        AND jsonb_typeof(NEW.args->k) = 'string' AND btrim(NEW.args->>k) = ''
      LIMIT 1;
      IF err IS NOT NULL THEN
        NEW.status := 'blocked';
        NEW.policy_result := jsonb_build_array(jsonb_build_object('policy', 'tool_args', 'outcome', 'deny', 'message', err));
        RETURN NEW;
      END IF;
    END IF;
    -- The same call (tool and arguments) twice in one turn: parallel copies all run before any fails, so the
    -- repeated-failure limit below can't stop them, and they would only repeat the work. The first one runs.
    IF NEW.group_seq > 0 AND EXISTS (SELECT 1 FROM agentsql.steps x WHERE x.run_id = NEW.run_id AND x.seq = NEW.seq
                                       AND x.group_seq < NEW.group_seq AND x.tool_name = NEW.tool_name
                                       AND coalesce(x.args, '{}') = coalesce(NEW.args, '{}')) THEN
      NEW.status := 'blocked';
      NEW.policy_result := jsonb_build_array(jsonb_build_object('policy', 'duplicate_call', 'outcome', 'deny', 'message',
        format('the same %s call is already in this turn; its result comes once', NEW.tool_name)));
      RETURN NEW;
    END IF;
    -- The same call (tool and arguments) as one that already succeeded in this run, with nothing changed since
    -- (no other call that writes or acts has succeeded): it isn't made again, and the earlier result is handed
    -- back as this call's. Models asked the same sub-agent the same task a dozen times in a row; refusing the
    -- call instead left a model whose history had been compacted (the result summarised away) asking for it
    -- again and again. Reading a file after editing it still runs.
    -- What is proven changes as facts come in, so prove is always asked; so is a tool whose facts are out of date.
    IF NEW.kind IN ('tool', 'subagent') AND NEW.tool_name NOT IN ('update_plan', 'final_answer', 'ask_user', 'prove') THEN
      SELECT x.* INTO prev_call FROM agentsql.steps x
      WHERE x.run_id = NEW.run_id AND x.seq < NEW.seq AND x.status = 'committed' AND x.tool_name = NEW.tool_name
        AND coalesce(x.args, '{}') = coalesce(NEW.args, '{}')
      ORDER BY x.seq DESC, x.group_seq DESC LIMIT 1;
      IF prev_call.step_id IS NOT NULL AND NOT memory.facts_outdated(r.tenant_id, NEW.tool_name, prev_call.ended_at) AND NOT EXISTS (
           SELECT 1 FROM agentsql.steps y LEFT JOIN agentsql.tools t ON t.tenant_id = r.tenant_id AND t.name = y.tool_name AND t.version = y.tool_version
           WHERE y.run_id = NEW.run_id AND y.seq > prev_call.seq AND y.seq < NEW.seq AND y.status = 'committed' AND y.kind IN ('tool', 'subagent')
             AND (y.kind = 'subagent' OR coalesce(t.side_effect, 'read') <> 'read')
             AND NOT (y.tool_name = NEW.tool_name AND coalesce(y.args, '{}') = coalesce(NEW.args, '{}'))) THEN
        -- a model that only repeats calls it has the results of, turn after turn, is going round in circles
        -- (a map_agent call's items aren't the model's calls: repeats among them are only a list with repeats)
        IF NEW.map_step_id IS NULL AND (SELECT count(*) FROM (SELECT z.policy_result FROM agentsql.steps z WHERE z.run_id = NEW.run_id AND z.kind IN ('tool', 'subagent')
                                  AND z.map_step_id IS NULL
                                  ORDER BY z.seq DESC, z.group_seq DESC LIMIT 4) w
            WHERE w.policy_result->0->>'outcome' = 'reuse') >= 4 THEN
          NEW.status := 'blocked';
          NEW.policy_result := jsonb_build_array(jsonb_build_object('policy', 'repeated_call', 'outcome', 'deny', 'message',
            'your last calls only repeated ones you already have the results of. Stop gathering: do the next step of the task, or give your answer now with what you have.'));
          RETURN NEW;
        END IF;
        NEW.status := 'committed';
        NEW.result := prev_call.result;
        NEW.started_at := clock_timestamp(); NEW.ended_at := NEW.started_at; NEW.latency_ms := 0;
        NEW.policy_result := jsonb_build_array(jsonb_build_object('policy', 'repeated_call', 'outcome', 'reuse', 'message',
          format('the same call as at turn %s, with nothing changed since: its result, not run again', prev_call.seq)));
        RETURN NEW;
      END IF;
    END IF;
    -- A tool that keeps failing the same way (an outage, say) is not called again: without this a model
    -- can call it until max_steps. Failures count since the run's last successful tool call, so taking
    -- a fixing step (refreshing a session, looking something up) starts the count again.
    lim := coalesce((a.options->>'max_repeated_failures')::int, 3);
    IF lim > 0 THEN
      SELECT count(*), count(DISTINCT x.error->>'message'), max(x.error->>'message') INTO n_fail, n_msgs, last_msg
      FROM agentsql.steps x
      WHERE x.run_id = NEW.run_id AND x.tool_name = NEW.tool_name AND x.status = 'failed'
        AND x.seq > coalesce((SELECT max(y.seq) FROM agentsql.steps y
                              WHERE y.run_id = NEW.run_id AND y.kind IN ('tool', 'subagent') AND y.status = 'committed'), 0);
      IF n_fail >= lim AND n_msgs = 1 THEN
        NEW.status := 'blocked';
        NEW.policy_result := jsonb_build_array(jsonb_build_object('policy', 'repeated_failure', 'outcome', 'deny', 'message',
          format('%s failed %s times in a row with the same error (%s). Do not call it again in this run: finish with what you have and say that %s is failing.',
                 NEW.tool_name, n_fail, left(last_msg, 200), NEW.tool_name)));
        RETURN NEW;
      END IF;
    END IF;
  END IF;

  -- budgets
  IF r.budget_usd IS NOT NULL THEN
    SELECT sum(cost_usd) INTO spent FROM agentsql.runs WHERE root_run_id = r.root_run_id;
    IF spent >= r.budget_usd THEN
      NEW.status := 'blocked';
      NEW.policy_result := jsonb_build_array(jsonb_build_object('policy', 'budget', 'outcome', 'deny',
                             'message', format('run budget of $%s reached (spent $%s)', r.budget_usd, round(spent, 6))));
      RETURN NEW;
    END IF;
  END IF;

  -- output validation
  IF NEW.kind = 'output' THEN
    err := agentsql.validate_output(a.output_schema, NEW.args);
    IF err IS NOT NULL THEN
      NEW.status := 'blocked';
      NEW.policy_result := jsonb_build_array(jsonb_build_object('policy', 'output_schema', 'outcome', 'deny', 'message', err));
      RETURN NEW;
    END IF;
  END IF;

  phase := CASE WHEN NEW.kind = 'output' THEN 'before_output' ELSE 'before_tool' END;
  d := agentsql.eval_policies(phase, r, NEW.tool_name, agentsql.policy_ctx(r, NEW.tool_name, NEW.args, NEW.seq), NEW.step_id);
  NEW.policy_result := d->'results';
  NEW.status := CASE d->>'decision' WHEN 'allow' THEN 'allowed' WHEN 'deny' THEN 'blocked' ELSE 'awaiting_approval' END;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS steps_gate ON agentsql.steps;
CREATE TRIGGER steps_gate BEFORE INSERT OR UPDATE ON agentsql.steps
FOR EACH ROW EXECUTE FUNCTION agentsql.steps_guard();

