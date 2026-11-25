-- Tools an agent builds for itself (agent option build_tools). Only code tools: Python or JavaScript
-- run in the sandbox, with no network and no files, so a tool an agent writes can compute but not
-- reach anything. A built tool belongs to the agent that built it: it is available to it in later
-- runs alongside its attached tools, versioned like any tool, and goes through the gate, policies
-- and grants like any other. A person can attach it to other agents, change or delete it.

-- The current tools an agent built.
CREATE OR REPLACE FUNCTION agentsql.built_tools(p_tenant text, p_agent text) RETURNS text[] LANGUAGE sql STABLE AS $$
  SELECT coalesce(array_agg(t.name ORDER BY t.name), '{}') FROM agentsql.tools t
  WHERE t.tenant_id = p_tenant AND t.built_by_agent = p_agent AND t.is_current AND t.kind = 'code'
$$;

-- Why this build_tool call can't be made, or NULL. Checked by the gate and again when it runs.
CREATE OR REPLACE FUNCTION agentsql.build_tool_error(r agentsql.runs, a agentsql.agents, args jsonb) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE
  nm text := args->>'name';
  lang text := coalesce(args->>'language', 'python');
  max_bytes int := coalesce((a.options->>'max_built_tool_bytes')::int, 20000);
  max_tools int := coalesce((a.options->>'max_built_tools')::int, 20);
  other agentsql.tools;
  p jsonb;
BEGIN
  IF coalesce((a.options->>'build_tools')::boolean, false) IS NOT TRUE THEN
    RETURN format('agent %s can''t build tools (agent option build_tools is off)', a.name);
  END IF;
  IF nm IS NULL OR nm !~ '^[a-z][a-z0-9_]{1,62}$' THEN
    RETURN 'name: 2 to 63 lower-case letters, digits and underscores, starting with a letter';
  END IF;
  IF nm IN ('update_plan', 'ask_user', 'load_skill', 'read_skill_file', 'search_tools', 'build_tool', 'final_answer') THEN
    RETURN format('%s is the name of a built-in tool; choose another', nm);
  END IF;
  IF coalesce(btrim(args->>'description'), '') = '' THEN RETURN 'description: say what the tool does, for whoever calls it'; END IF;
  IF lang NOT IN ('python', 'javascript') THEN RETURN 'language: python or javascript'; END IF;
  IF coalesce(btrim(args->>'code'), '') = '' THEN RETURN 'code: the tool''s source'; END IF;
  IF octet_length(args->>'code') > max_bytes THEN
    RETURN format('code is %s bytes; the most a built tool may have is %s', octet_length(args->>'code'), max_bytes);
  END IF;
  IF args ? 'params' THEN
    IF jsonb_typeof(args->'params') <> 'array' THEN RETURN 'params: a list of {name, type, required, description}'; END IF;
    FOR p IN SELECT * FROM jsonb_array_elements(args->'params') LOOP
      IF jsonb_typeof(p) <> 'object' OR coalesce(p->>'name', '') !~ '^[a-z_][a-z0-9_]{0,62}$' THEN
        RETURN 'params: each needs a name of lower-case letters, digits and underscores';
      END IF;
      IF coalesce(p->>'type', 'string') NOT IN ('string', 'number', 'integer', 'boolean', 'object', 'array') THEN
        RETURN format('params: %s has type %s; use string, number, integer, boolean, object or array', p->>'name', p->>'type');
      END IF;
    END LOOP;
  END IF;
  -- a name taken by a tool this agent didn't build stays the other tool's
  SELECT * INTO other FROM agentsql.tools t WHERE t.tenant_id = r.tenant_id AND t.name = nm AND t.is_current;
  IF other.name IS NOT NULL AND other.built_by_agent IS DISTINCT FROM a.name THEN
    RETURN format('a tool named %s already exists and isn''t one you built; choose another name', nm);
  END IF;
  IF other.name IS NULL AND cardinality(agentsql.built_tools(r.tenant_id, a.name)) >= max_tools THEN
    RETURN format('agent %s has built %s tools, its limit (max_built_tools); change one of them instead', a.name, max_tools);
  END IF;
  RETURN NULL;
END $$;

-- Build (or rebuild) the tool, in the run's tenant, as the agent's. Executor-only.
CREATE OR REPLACE FUNCTION agentsql.exec_build_tool(p_run uuid, executor text, p_args jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; a agentsql.agents; err text; v int; prev text := current_setting('agentsql.tenant_id', true); nm text := p_args->>'name';
BEGIN
  PERFORM agentsql.require_unasserted('exec_build_tool');   -- executor-only
  r := agentsql.fence(p_run, executor);
  SELECT * INTO a FROM agentsql.agents WHERE tenant_id = r.tenant_id AND name = r.agent_name AND version = r.agent_version;
  err := agentsql.build_tool_error(r, a, p_args);
  IF err IS NOT NULL THEN PERFORM agentsql.raise('AS103', err); END IF;
  -- with grants enforced: the agent may create code tools, and so may the caller when the run acts with theirs
  err := agentsql.gate_privilege_error(r, jsonb_populate_record(NULL::agentsql.steps,
           jsonb_build_object('run_id', r.run_id, 'kind', 'tool', 'tool_name', 'build_tool', 'args', p_args)));
  IF err IS NOT NULL THEN PERFORM agentsql.raise('AS450', 'permission denied: ' || err); END IF;
  -- created in the run's tenant, owned by the agent and marked as built by it (the catalog guard takes
  -- these settings only here: on the executor's connection, with no principal asserted)
  PERFORM set_config('agentsql.tenant_id', r.tenant_id, true);
  PERFORM set_config('agentsql.building_tool_for', a.name, true);
  PERFORM set_config('agentsql.building_tool_run', r.run_id::text, true);
  BEGIN
    v := agentsql.create_tool(nm, 'code', coalesce(p_args->'params', '[]'), p_args->>'description', p_args->>'code', NULL,
           jsonb_build_object('language', coalesce(p_args->>'language', 'python'), 'side_effect', 'read', 'idempotency', 'natural'));
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('agentsql.building_tool_for', '', true);
    PERFORM set_config('agentsql.tenant_id', coalesce(prev, ''), true);
    RAISE;
  END;
  PERFORM set_config('agentsql.building_tool_for', '', true);
  PERFORM set_config('agentsql.building_tool_run', '', true);
  PERFORM set_config('agentsql.tenant_id', coalesce(prev, ''), true);
  RETURN jsonb_build_object('name', nm, 'version', v, 'language', coalesce(p_args->>'language', 'python'));
END $$;
