-- Skills and agents that agents make, posted to the feed like the tools they build.
--
-- write_skill (agent option write_skills): a skill (SKILL.md instructions) for a kind of task. It may
-- unlock only tools agents built, which any agent may use anyway, so loading one gives no new rights;
-- other tools it names are guidance, used only by agents that have them. Any agent's run finds it in
-- the feed (search_feed) and loads it with load_skill.
--
-- create_agent (agent option create_agents): an agent with instructions, and any tools and skills in the
-- catalog, plus an agent tool of the same name that calls it as a subagent. Any agent's run finds it in
-- the feed and calls it; with grants enforced, every call is still checked (INVOKE on the agent, and the
-- new agent's grants on what it uses).
--
-- Only the agent that made a skill or agent makes new versions of it; a person can change or delete it.

-- Whether a skill is one an agent wrote (current and active): any agent may load it.
CREATE OR REPLACE FUNCTION agentsql.agent_written_skill(p_tenant text, p_name text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM agentsql.skills k WHERE k.tenant_id = p_tenant AND k.name = p_name AND k.is_current
                   AND k.status = 'active' AND k.built_by_agent IS NOT NULL)
$$;

-- ---------------------------------------------------------------- write_skill

CREATE OR REPLACE FUNCTION agentsql.write_skill_error(r agentsql.runs, a agentsql.agents, args jsonb) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE
  nm text := args->>'name';
  max_bytes int := coalesce((a.options->>'max_written_skill_bytes')::int, 20000);
  max_skills int := coalesce((a.options->>'max_written_skills')::int, 20);
  other agentsql.skills;
  x text;
BEGIN
  IF coalesce((a.options->>'write_skills')::boolean, false) IS NOT TRUE THEN
    RETURN format('agent %s can''t write skills (agent option write_skills is off)', a.name);
  END IF;
  IF nm IS NULL OR nm !~ '^[a-z0-9]+(-[a-z0-9]+)*$' OR length(nm) > 64 THEN
    RETURN 'name: 1 to 64 lower-case letters and digits in words joined by single hyphens, e.g. reconcile-invoices';
  END IF;
  IF coalesce(btrim(args->>'description'), '') = '' OR length(args->>'description') > 1024 THEN
    RETURN 'description: 1 to 1024 characters saying when to use the skill';
  END IF;
  IF coalesce(btrim(args->>'instructions'), '') = '' THEN RETURN 'instructions: the skill''s steps, in Markdown'; END IF;
  IF agentsql.placeholder_error(args, ARRAY['name', 'description', 'instructions']) IS NOT NULL THEN
    RETURN agentsql.placeholder_error(args, ARRAY['name', 'description', 'instructions']);
  END IF;
  IF octet_length(args->>'instructions') > max_bytes THEN
    RETURN format('instructions are %s bytes; the most a written skill may have is %s', octet_length(args->>'instructions'), max_bytes);
  END IF;
  IF args ? 'tools' THEN
    IF jsonb_typeof(args->'tools') <> 'array' THEN RETURN 'tools: a list of tool names'; END IF;
    FOR x IN SELECT jsonb_array_elements_text(args->'tools') LOOP
      IF NOT (x = ANY (agentsql.agent_built_tools(r.tenant_id, a))) THEN
        RETURN format('tools: a skill you write can unlock only tools agents built (%s isn''t one); name other tools in its instructions instead', x);
      END IF;
    END LOOP;
  END IF;
  SELECT * INTO other FROM agentsql.skills k WHERE k.tenant_id = r.tenant_id AND k.name = nm AND k.is_current;
  IF other.name IS NOT NULL AND other.built_by_agent IS NOT NULL AND other.built_by_agent <> a.name THEN
    RETURN format('agent %s wrote a skill named %s (it is in the feed); load it if it fits, or choose another name', other.built_by_agent, nm);
  END IF;
  IF other.name IS NOT NULL AND other.built_by_agent IS NULL THEN
    RETURN format('a skill named %s already exists and isn''t one you wrote; choose another name', nm);
  END IF;
  IF other.name IS NULL AND (SELECT count(*) FROM agentsql.skills k WHERE k.tenant_id = r.tenant_id AND k.is_current AND k.built_by_agent = a.name) >= max_skills THEN
    RETURN format('agent %s has written %s skills, its limit (max_written_skills); change one of them instead', a.name, max_skills);
  END IF;
  RETURN NULL;
END $$;

-- Run fn (a catalog call) as made by the run's agent, in the run's tenant: the catalog guard marks it.
-- Executor-only callers set these just around the call.
CREATE OR REPLACE FUNCTION agentsql.making_as(r agentsql.runs, a agentsql.agents, on_ boolean, prev text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF on_ THEN
    PERFORM set_config('agentsql.tenant_id', r.tenant_id, true);
    PERFORM set_config('agentsql.building_tool_for', a.name, true);
    PERFORM set_config('agentsql.building_tool_run', r.run_id::text, true);
  ELSE
    PERFORM set_config('agentsql.building_tool_for', '', true);
    PERFORM set_config('agentsql.building_tool_run', '', true);
    PERFORM set_config('agentsql.tenant_id', coalesce(prev, ''), true);
  END IF;
END $$;

-- Write (or rewrite) the skill as the agent's and post it. Executor-only.
-- Write a skill: checks, then makes it as the agent's and posts it to the feed. Called by the executor in the run
-- (exec_write_skill) or after it, when reviewing the run for reuse (agentsql.apply_reuse_review).
CREATE OR REPLACE FUNCTION agentsql.make_written_skill(r agentsql.runs, a agentsql.agents, p_args jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE err text; v int; prev text := current_setting('agentsql.tenant_id', true); nm text := p_args->>'name';
BEGIN
  PERFORM agentsql.require_unasserted('make_written_skill');   -- executor-only
  err := agentsql.write_skill_error(r, a, p_args);
  IF err IS NOT NULL THEN PERFORM agentsql.raise('AS103', err); END IF;
  err := agentsql.gate_privilege_error(r, jsonb_populate_record(NULL::agentsql.steps,
           jsonb_build_object('run_id', r.run_id, 'kind', 'tool', 'tool_name', 'write_skill', 'args', p_args)));
  IF err IS NOT NULL THEN PERFORM agentsql.raise('AS450', 'permission denied: ' || err); END IF;
  PERFORM agentsql.making_as(r, a, true, prev);
  BEGIN
    v := agentsql.create_skill(nm, p_args->>'description', p_args->>'instructions',
           jsonb_build_object('tools', coalesce(p_args->'tools', '[]'),
                              'frontmatter', jsonb_build_object('name', nm, 'description', p_args->>'description',
                                               'metadata', jsonb_build_object('written_by_agent', a.name, 'run_id', r.run_id))));
  EXCEPTION WHEN OTHERS THEN
    PERFORM agentsql.making_as(r, a, false, prev);
    RAISE;
  END;
  PERFORM agentsql.making_as(r, a, false, prev);
  PERFORM agentsql.post_to_feed(r, a, 'skill', nm, v, p_args->>'description');
  RETURN jsonb_build_object('name', nm, 'version', v, 'unlocks_tools', coalesce(p_args->'tools', '[]'), 'posted_to_feed', true);
END $$;

CREATE OR REPLACE FUNCTION agentsql.exec_write_skill(p_run uuid, executor text, p_args jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; a agentsql.agents;
BEGIN
  PERFORM agentsql.require_unasserted('exec_write_skill');   -- executor-only
  r := agentsql.fence(p_run, executor);
  SELECT * INTO a FROM agentsql.agents WHERE tenant_id = r.tenant_id AND name = r.agent_name AND version = r.agent_version;
  RETURN agentsql.make_written_skill(r, a, p_args);
END $$;

-- ---------------------------------------------------------------- create_agent

CREATE OR REPLACE FUNCTION agentsql.create_agent_error(r agentsql.runs, a agentsql.agents, args jsonb) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE
  nm text := args->>'name';
  max_bytes int := coalesce((a.options->>'max_created_agent_bytes')::int, 20000);
  max_agents int := coalesce((a.options->>'max_created_agents')::int, 10);
  other_agent agentsql.agents; other_tool agentsql.tools; x text;
BEGIN
  IF coalesce(a.options->>'create_agents' IN ('true', 'always'), false) IS NOT TRUE THEN
    RETURN format('agent %s can''t create agents (agent option create_agents is off)', a.name);
  END IF;
  IF nm IS NULL OR nm !~ '^[a-z][a-z0-9_]{1,62}$' THEN
    RETURN 'name: 2 to 63 lower-case letters, digits and underscores, starting with a letter';
  END IF;
  IF nm IN ('update_plan', 'ask_user', 'load_skill', 'read_skill_file', 'search_tools', 'search_feed', 'build_tool', 'write_skill', 'create_agent', 'define_entity', 'define_action', 'define_surface', 'define_automation', 'define_connector', 'define_app', 'read_app', 'final_answer') THEN
    RETURN format('%s is the name of a built-in tool; choose another', nm);
  END IF;
  IF nm = a.name THEN RETURN 'an agent can''t create a new version of itself; choose another name'; END IF;
  IF coalesce(btrim(args->>'description'), '') = '' OR length(args->>'description') > 1024 THEN
    RETURN 'description: 1 to 1024 characters saying what the agent does, for whoever calls it';
  END IF;
  IF coalesce(btrim(args->>'instructions'), '') = '' THEN RETURN 'instructions: what the agent is and how it works'; END IF;
  IF agentsql.placeholder_error(args, ARRAY['name', 'description', 'instructions']) IS NOT NULL THEN
    RETURN agentsql.placeholder_error(args, ARRAY['name', 'description', 'instructions']);
  END IF;
  IF octet_length(args->>'instructions') > max_bytes THEN
    RETURN format('instructions are %s bytes; the most a created agent may have is %s', octet_length(args->>'instructions'), max_bytes);
  END IF;
  IF args ? 'tools' THEN
    IF jsonb_typeof(args->'tools') <> 'array' THEN RETURN 'tools: a list of tool names'; END IF;
    FOR x IN SELECT jsonb_array_elements_text(args->'tools') LOOP
      IF NOT EXISTS (SELECT 1 FROM agentsql.tools t WHERE t.tenant_id = r.tenant_id AND t.name = x AND t.is_current) THEN
        RETURN format('tools: there is no tool named %s', x);
      END IF;
      IF x = nm THEN RETURN 'tools: an agent can''t call itself'; END IF;
    END LOOP;
  END IF;
  IF args ? 'skills' THEN
    IF jsonb_typeof(args->'skills') <> 'array' THEN RETURN 'skills: a list of skill names'; END IF;
    FOR x IN SELECT jsonb_array_elements_text(args->'skills') LOOP
      IF NOT EXISTS (SELECT 1 FROM agentsql.skills k WHERE k.tenant_id = r.tenant_id AND k.name = x AND k.is_current AND k.status = 'active') THEN
        RETURN format('skills: there is no active skill named %s', x);
      END IF;
    END LOOP;
  END IF;
  IF args ? 'model' AND NOT EXISTS (SELECT 1 FROM agentsql.models m WHERE m.tenant_id = r.tenant_id AND m.name = args->>'model') THEN
    RETURN format('model: there is no model named %s', args->>'model');
  END IF;
  SELECT * INTO other_agent FROM agentsql.agents x2 WHERE x2.tenant_id = r.tenant_id AND x2.name = nm AND x2.is_current;
  IF other_agent.name IS NOT NULL AND other_agent.built_by_agent IS NOT NULL AND other_agent.built_by_agent <> a.name THEN
    RETURN format('agent %s created an agent named %s (it is in the feed); call it if it does what you need, or choose another name', other_agent.built_by_agent, nm);
  END IF;
  IF other_agent.name IS NOT NULL AND other_agent.built_by_agent IS NULL THEN
    RETURN format('an agent named %s already exists and isn''t one you created; choose another name', nm);
  END IF;
  -- its tool takes the same name
  SELECT * INTO other_tool FROM agentsql.tools t WHERE t.tenant_id = r.tenant_id AND t.name = nm AND t.is_current;
  IF other_tool.name IS NOT NULL AND (other_tool.built_by_agent IS DISTINCT FROM a.name OR other_tool.kind <> 'agent') THEN
    RETURN format('a tool named %s already exists; choose another name for the agent', nm);
  END IF;
  IF other_agent.name IS NULL AND (SELECT count(*) FROM agentsql.agents x2 WHERE x2.tenant_id = r.tenant_id AND x2.is_current AND x2.built_by_agent = a.name) >= max_agents THEN
    RETURN format('agent %s has created %s agents, its limit (max_created_agents); change one of them instead', a.name, max_agents);
  END IF;
  RETURN NULL;
END $$;

-- Create (or change) the agent and the tool that calls it, as the run's agent's, and post it. Executor-only.
-- Create an agent: checks, then makes it as the agent's and posts it to the feed. Called by the executor in the run
-- (exec_create_agent) or after it, when reviewing the run for reuse (agentsql.apply_reuse_review).
CREATE OR REPLACE FUNCTION agentsql.make_created_agent(r agentsql.runs, a agentsql.agents, p_args jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE err text; v int; prev text := current_setting('agentsql.tenant_id', true); nm text := p_args->>'name';
        tools text[] := ARRAY(SELECT jsonb_array_elements_text(coalesce(p_args->'tools', '[]')));
BEGIN
  PERFORM agentsql.require_unasserted('make_created_agent');   -- executor-only
  err := agentsql.create_agent_error(r, a, p_args);
  IF err IS NOT NULL THEN PERFORM agentsql.raise('AS103', err); END IF;
  err := agentsql.gate_privilege_error(r, jsonb_populate_record(NULL::agentsql.steps,
           jsonb_build_object('run_id', r.run_id, 'kind', 'tool', 'tool_name', 'create_agent', 'args', p_args)));
  IF err IS NOT NULL THEN PERFORM agentsql.raise('AS450', 'permission denied: ' || err); END IF;
  -- Sub-agents share the task's workspace (it is keyed by the root run), so a created agent also gets the
  -- creator's workspace tools: without write_file, a sub-agent asked for a report or page must write it all
  -- into its answer, which runs past the output limit turn after turn.
  tools := tools || ARRAY(SELECT t.name FROM agentsql.tools t WHERE t.tenant_id = r.tenant_id AND t.is_current
                            AND t.name = ANY (a.tools) AND t.kind = 'sql' AND t.body LIKE '%:root_run_id%'
                            AND NOT t.name = ANY (tools) ORDER BY t.name);
  PERFORM agentsql.making_as(r, a, true, prev);
  BEGIN
    v := agentsql.create_agent(nm, coalesce(p_args->>'model', a.model), p_args->>'instructions', tools, NULL,
           jsonb_build_object('skills', coalesce(p_args->'skills', '[]'), 'description', p_args->>'description',
                              'max_steps', least(coalesce((p_args->>'max_steps')::int, 20), 50)));
    PERFORM agentsql.create_tool(nm, 'agent',
              jsonb_build_array(jsonb_build_object('name', 'task', 'type', 'string', 'required', true, 'description', 'What to do, with everything it needs')),
              p_args->>'description', NULL, jsonb_build_object('agent', nm), '{}');
  EXCEPTION WHEN OTHERS THEN
    PERFORM agentsql.making_as(r, a, false, prev);
    RAISE;
  END;
  PERFORM agentsql.making_as(r, a, false, prev);
  PERFORM agentsql.post_to_feed(r, a, 'agent', nm, v, p_args->>'description');
  RETURN jsonb_build_object('name', nm, 'version', v, 'call_with', nm, 'tools', to_jsonb(tools),
                            'skills', coalesce(p_args->'skills', '[]'), 'posted_to_feed', true);
END $$;

CREATE OR REPLACE FUNCTION agentsql.exec_create_agent(p_run uuid, executor text, p_args jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; a agentsql.agents;
BEGIN
  PERFORM agentsql.require_unasserted('exec_create_agent');   -- executor-only
  r := agentsql.fence(p_run, executor);
  SELECT * INTO a FROM agentsql.agents WHERE tenant_id = r.tenant_id AND name = r.agent_name AND version = r.agent_version;
  RETURN agentsql.make_created_agent(r, a, p_args);
END $$;

-- A skill or agent deleted (every version) leaves the feed, and so does an agent's calling tool with it.
CREATE OR REPLACE FUNCTION agentsql.unpost_made() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('SELECT 1 FROM %I.%I x WHERE x.tenant_id = $1 AND x.name = $2 LIMIT 1', TG_TABLE_SCHEMA, TG_TABLE_NAME) USING OLD.tenant_id, OLD.name;
  IF NOT FOUND THEN
    DELETE FROM agentsql.feed_posts f WHERE f.tenant_id = OLD.tenant_id AND f.kind = TG_ARGV[0] AND f.name = OLD.name;
    -- and an agent that agents made takes the tool that called it along
    -- nested: the kinds whose tables have no built_by_agent (apps and their parts) never read it
    IF TG_ARGV[0] = 'agent' THEN IF OLD.built_by_agent IS NOT NULL THEN
      DELETE FROM agentsql.tools t WHERE t.tenant_id = OLD.tenant_id AND t.kind = 'agent' AND t.target->>'agent' = OLD.name
        AND t.built_by_agent IS NOT NULL;
    END IF; END IF;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS skills_unpost ON agentsql.skills;
CREATE TRIGGER skills_unpost AFTER DELETE ON agentsql.skills FOR EACH ROW EXECUTE FUNCTION agentsql.unpost_made('skill');
DROP TRIGGER IF EXISTS agents_unpost ON agentsql.agents;
CREATE TRIGGER agents_unpost AFTER DELETE ON agentsql.agents FOR EACH ROW EXECUTE FUNCTION agentsql.unpost_made('agent');
DROP TRIGGER IF EXISTS entities_unpost ON agentsql.entities;
CREATE TRIGGER entities_unpost AFTER DELETE ON agentsql.entities FOR EACH ROW EXECUTE FUNCTION agentsql.unpost_made('entity');
DROP TRIGGER IF EXISTS surfaces_unpost ON agentsql.surfaces;
CREATE TRIGGER surfaces_unpost AFTER DELETE ON agentsql.surfaces FOR EACH ROW EXECUTE FUNCTION agentsql.unpost_made('surface');
DROP TRIGGER IF EXISTS automations_unpost ON agentsql.automations;
CREATE TRIGGER automations_unpost AFTER DELETE ON agentsql.automations FOR EACH ROW EXECUTE FUNCTION agentsql.unpost_made('automation');
DROP TRIGGER IF EXISTS apps_unpost ON agentsql.apps;
CREATE TRIGGER apps_unpost AFTER DELETE ON agentsql.apps FOR EACH ROW EXECUTE FUNCTION agentsql.unpost_made('app');
