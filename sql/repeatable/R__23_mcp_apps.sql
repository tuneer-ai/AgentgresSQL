-- MCP Apps (V0026, docs/design/20-generative-ui-and-mcp-apps.md). An app adds no rights: everything it shows or does
-- is a tool call made through a direct run of the tenant's "apps" agent as the viewer, so the gate, grants, policies,
-- approvals and budgets apply as if the viewer had called the tool, and the call is recorded as a run.

CREATE OR REPLACE FUNCTION agentsql.vendor_app_name(p_connection text, p_uri text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT left(p_connection || '__' || coalesce(nullif(trim(both '_' from regexp_replace(lower(regexp_replace(p_uri, '^ui://', '')), '[^a-z0-9]+', '_', 'g')), ''), 'view'), 63)
$$;

-- A new version of an app, or 'unchanged' when nothing changed. While the current version is pinned (or a draft is
-- asked for) the new one waits as a draft.
CREATE OR REPLACE FUNCTION agentsql.save_app(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE t text := agentsql.tenant(); nm text := agentsql.app_ident(p->>'name', 'an app name');
  v_html text := p->>'html'; sha text; cur agentsql.apps; same agentsql.apps; v int; st text;
  v_manifest jsonb := coalesce(p->'manifest', '{}'); v_meta jsonb := coalesce(p->'meta', '{}');
  building text := CASE WHEN agentsql.trusted() AND coalesce(current_setting('agentsql.principal', true), '') = ''
                        THEN nullif(current_setting('agentsql.building_tool_for', true), '') END;
BEGIN
  IF p->>'kind' IS NULL OR p->>'kind' NOT IN ('vendor', 'generated') THEN PERFORM agentsql.raise('AS110', 'an app''s kind is vendor or generated'); END IF;
  IF coalesce(v_html, '') = '' THEN PERFORM agentsql.raise('AS110', format('app %s has no page', nm)); END IF;
  IF jsonb_typeof(v_manifest->'tools') IS DISTINCT FROM 'array' THEN PERFORM agentsql.raise('AS110', format('app %s: its manifest lists the tools it calls, {"tools": [...]}', nm)); END IF;
  sha := encode(sha256(convert_to(v_html, 'UTF8')), 'hex');
  SELECT * INTO cur FROM agentsql.apps x WHERE x.tenant_id = t AND x.name = nm AND x.is_current;
  SELECT * INTO same FROM agentsql.apps x WHERE x.tenant_id = t AND x.name = nm AND x.status IN ('current', 'draft')
    AND x.sha256 = sha AND x.manifest = v_manifest AND x.meta = v_meta ORDER BY x.version DESC LIMIT 1;
  IF same.name IS NOT NULL THEN RETURN jsonb_build_object('name', nm, 'version', same.version, 'status', 'unchanged'); END IF;
  st := CASE WHEN cur.name IS NOT NULL AND (cur.pinned OR coalesce((p->>'draft')::boolean, false)) THEN 'draft' ELSE 'current' END;
  SELECT coalesce(max(x.version), 0) + 1 INTO v FROM agentsql.apps x WHERE x.tenant_id = t AND x.name = nm;
  IF st = 'current' THEN
    UPDATE agentsql.apps x SET is_current = false, status = 'old' WHERE x.tenant_id = t AND x.name = nm AND x.is_current;
  END IF;
  INSERT INTO agentsql.apps (name, version, kind, title, description, connection, uri, html, source, manifest, meta, sha256, status, is_current,
                             intent, owner, made_by_agent, made_in_run)
  VALUES (nm, v, p->>'kind', coalesce(nullif(p->>'title', ''), nm), coalesce(p->>'description', ''), p->>'connection', p->>'uri', v_html, p->'source',
          v_manifest, v_meta, sha, st, st = 'current',
          CASE WHEN building IS NOT NULL THEN nullif(current_setting('agentsql.building_for', true), '') END,
          CASE WHEN building IS NOT NULL THEN 'agent:' || building END, building,
          CASE WHEN building IS NOT NULL THEN nullif(current_setting('agentsql.building_tool_run', true), '')::uuid END);
  RETURN jsonb_build_object('name', nm, 'version', v, 'status', st, 'pinned', coalesce(cur.pinned, false));
END $$;

-- An app for viewing: the current version, or the one asked for. Needs VIEW when grants are enforced.
-- The run an agent made an app in, and the person it was made for: they may see it (an agent owns what it makes, so
-- without this the person who asked for an app couldn't open it until someone granted it), and Igloo opens the
-- conversation it came from beside it.
CREATE OR REPLACE FUNCTION agentsql.app_origin(p_name text) RETURNS TABLE (made_for text, thread_id uuid) LANGUAGE sql STABLE AS $$
  SELECT r.invoker, coalesce(r.thread_id, (SELECT x.thread_id FROM agentsql.runs x WHERE x.run_id = r.root_run_id))
    FROM agentsql.apps a JOIN agentsql.runs r ON r.run_id = a.made_in_run AND r.tenant_id = a.tenant_id
   WHERE a.tenant_id = agentsql.tenant() AND a.name = p_name ORDER BY a.version DESC LIMIT 1
$$;

CREATE OR REPLACE FUNCTION agentsql.get_app(p_name text, p_version int DEFAULT NULL) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE a agentsql.apps; o record;
BEGIN
  PERFORM agentsql.require('app', p_name, 'VIEW');
  SELECT * INTO o FROM agentsql.app_origin(p_name);
  SELECT * INTO a FROM agentsql.apps x WHERE x.tenant_id = agentsql.tenant() AND x.name = p_name
    AND (CASE WHEN p_version IS NULL THEN x.is_current ELSE x.version = p_version END);
  IF a.name IS NULL THEN PERFORM agentsql.raise('AS101', format('no app %s', p_name)); END IF;
  RETURN jsonb_build_object('name', a.name, 'version', a.version, 'kind', a.kind, 'title', a.title, 'description', a.description,
    'connection', a.connection, 'uri', a.uri, 'html', a.html, 'source', a.source, 'manifest', a.manifest, 'meta', a.meta, 'sha256', a.sha256,
    'status', a.status, 'pinned', a.pinned, 'owner', a.owner, 'made_by_agent', a.made_by_agent, 'intent', a.intent, 'created_at', a.created_at,
    'made_for', o.made_for, 'thread_id', o.thread_id,
    'versions', (SELECT coalesce(jsonb_agg(jsonb_build_object('version', x.version, 'status', x.status, 'created_at', x.created_at) ORDER BY x.version), '[]')
                 FROM agentsql.apps x WHERE x.tenant_id = a.tenant_id AND x.name = a.name));
END $$;

-- Make a version current (a draft, or an older one: rolling back). The pin stays as it was.
CREATE OR REPLACE FUNCTION agentsql.accept_app(p_name text, p_version int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text := agentsql.tenant(); pin boolean;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM agentsql.apps x WHERE x.tenant_id = t AND x.name = p_name AND x.version = p_version) THEN
    PERFORM agentsql.raise('AS101', format('no app %s version %s', p_name, p_version));
  END IF;
  SELECT x.pinned INTO pin FROM agentsql.apps x WHERE x.tenant_id = t AND x.name = p_name AND x.is_current;
  UPDATE agentsql.apps x SET is_current = false, status = 'old', pinned = false WHERE x.tenant_id = t AND x.name = p_name AND x.is_current AND x.version <> p_version;
  UPDATE agentsql.apps x SET is_current = true, status = 'current', pinned = coalesce(pin, false) WHERE x.tenant_id = t AND x.name = p_name AND x.version = p_version;
END $$;

CREATE OR REPLACE FUNCTION agentsql.pin_app(p_name text, p_version int DEFAULT NULL) RETURNS int LANGUAGE plpgsql AS $$
DECLARE v int := p_version;
BEGIN
  IF v IS NOT NULL THEN PERFORM agentsql.accept_app(p_name, v); END IF;
  UPDATE agentsql.apps x SET pinned = true WHERE x.tenant_id = agentsql.tenant() AND x.name = p_name AND x.is_current RETURNING x.version INTO v;
  IF v IS NULL THEN PERFORM agentsql.raise('AS101', format('no app %s', p_name)); END IF;
  RETURN v;
END $$;

CREATE OR REPLACE FUNCTION agentsql.unpin_app(p_name text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE agentsql.apps x SET pinned = false WHERE x.tenant_id = agentsql.tenant() AND x.name = p_name AND x.is_current;
  IF NOT FOUND THEN PERFORM agentsql.raise('AS101', format('no app %s', p_name)); END IF;
END $$;

-- A tool call from an app: only a tool its manifest lists, through a direct run as the viewer. Returns the run id.
CREATE OR REPLACE FUNCTION agentsql.call_app_tool(p_app text, p_tool text, p_args jsonb DEFAULT '{}', p_version int DEFAULT NULL) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE a jsonb := agentsql.get_app(p_app, p_version); tl agentsql.tools; tool text := p_tool;
BEGIN
  -- a vendor's view calls its server's tools by the server's own names
  IF a->>'kind' = 'vendor' AND NOT (a->'manifest'->'tools') ? tool THEN
    SELECT x.name INTO tool FROM agentsql.tools x WHERE x.tenant_id = agentsql.tenant() AND x.is_current AND x.kind = 'mcp'
      AND x.target->>'server' = a->>'connection' AND x.target->>'tool' = p_tool AND x.name IN (SELECT jsonb_array_elements_text(a->'manifest'->'tools'));
    tool := coalesce(tool, p_tool);
  END IF;
  IF NOT (a->'manifest'->'tools') ? tool THEN
    PERFORM agentsql.raise('AS117', format('app %s doesn''t call %s (its manifest lists: %s)', p_app, p_tool,
      coalesce((SELECT string_agg(x, ', ') FROM jsonb_array_elements_text(a->'manifest'->'tools') x), 'nothing')));
  END IF;
  SELECT * INTO tl FROM agentsql.tools x WHERE x.tenant_id = agentsql.tenant() AND x.name = tool AND x.is_current;
  IF tl.name IS NULL OR NOT agentsql.app_callable(tl) THEN
    PERFORM agentsql.raise('AS117', format('%s is not a tool apps can call: an action, a connector or a connected service''s tool', tool));
  END IF;
  RETURN agentsql.run_agent(agentsql.surface_agent(), jsonb_build_object('call', jsonb_build_object('tool', tool, 'args', coalesce(p_args, '{}'))),
                            jsonb_build_object('memory', 'off', 'tags', jsonb_build_object('app', p_app, 'app_version', a->'version')));
END $$;

-- App storage: per viewer, or shared (writing shared state needs ALTER on the app).
CREATE OR REPLACE FUNCTION agentsql.app_state_get(p_app text, p_key text, p_shared boolean DEFAULT false) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE a jsonb := agentsql.get_app(p_app); v jsonb;
BEGIN
  IF NOT coalesce((a->'manifest'->>'storage')::boolean, false) THEN PERFORM agentsql.raise('AS117', format('app %s keeps no state (its manifest has no storage)', p_app)); END IF;
  SELECT s.value INTO v FROM agentsql.app_state s WHERE s.tenant_id = agentsql.tenant() AND s.app = p_app
    AND s.principal = CASE WHEN p_shared THEN '' ELSE agentsql.principal() END AND s.key = p_key;
  RETURN v;
END $$;

CREATE OR REPLACE FUNCTION agentsql.app_state_set(p_app text, p_key text, p_value jsonb, p_shared boolean DEFAULT false) RETURNS void LANGUAGE plpgsql AS $$
DECLARE a jsonb := agentsql.get_app(p_app);
BEGIN
  IF NOT coalesce((a->'manifest'->>'storage')::boolean, false) THEN PERFORM agentsql.raise('AS117', format('app %s keeps no state (its manifest has no storage)', p_app)); END IF;
  IF p_key IS NULL OR length(p_key) > 200 THEN PERFORM agentsql.raise('AS110', 'a state key is 1 to 200 characters'); END IF;
  IF length(p_value::text) > 262144 THEN PERFORM agentsql.raise('AS110', 'a state value is at most 256 KB'); END IF;
  IF p_shared THEN PERFORM agentsql.require('app', p_app, 'ALTER', NULL, NULL, false, 'to change an app''s shared state'); END IF;
  IF p_value IS NULL THEN
    DELETE FROM agentsql.app_state s WHERE s.tenant_id = agentsql.tenant() AND s.app = p_app
      AND s.principal = CASE WHEN p_shared THEN '' ELSE agentsql.principal() END AND s.key = p_key;
    RETURN;
  END IF;
  INSERT INTO agentsql.app_state (app, principal, key, value) VALUES (p_app, CASE WHEN p_shared THEN '' ELSE agentsql.principal() END, p_key, p_value)
  ON CONFLICT (tenant_id, app, principal, key) DO UPDATE SET value = EXCLUDED.value, updated_at = clock_timestamp();
END $$;

-- The vendor view a tool's results show in (its server's ui:// resource), if it has one.
CREATE OR REPLACE FUNCTION agentsql.app_for_tool(p_tenant text, p_tool text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT a.name FROM agentsql.tools t JOIN agentsql.apps a ON a.tenant_id = t.tenant_id AND a.kind = 'vendor' AND a.is_current
    AND a.connection = t.target->>'server' AND a.uri = t.ui->>'resourceUri'
  WHERE t.tenant_id = p_tenant AND t.name = p_tool AND t.is_current LIMIT 1
$$;

-- A run's apps, for the conversation to show: vendor views of its tool calls, and apps it defined.
DROP FUNCTION IF EXISTS agentsql.run_app_views(uuid);
CREATE OR REPLACE FUNCTION agentsql.run_app_views(p_run uuid)
RETURNS TABLE (step_id uuid, tool_name text, app text, version int, args jsonb, result jsonb, ui jsonb, status text) LANGUAGE plpgsql STABLE AS $$
DECLARE r agentsql.runs := agentsql.require_run_access(p_run, 'trace');
BEGIN
  RETURN QUERY SELECT s.step_id, s.tool_name,
      CASE WHEN s.tool_name = 'define_app' THEN s.result->>'name' ELSE agentsql.app_for_tool(r.tenant_id, s.tool_name) END,
      CASE WHEN s.tool_name = 'define_app' THEN (s.result->>'version')::int END,
      CASE WHEN s.tool_name = 'define_app' THEN NULL ELSE s.args END,
      CASE WHEN s.tool_name = 'define_app' THEN NULL ELSE s.result END,
      s.ui, s.status
    FROM agentsql.steps s
   WHERE s.run_id IN (WITH RECURSIVE t AS (SELECT p_run AS run_id
                        UNION SELECT x.run_id FROM agentsql.runs x JOIN t ON x.parent_run_id = t.run_id)
                      SELECT t.run_id FROM t)   -- and the agents it called (Pingu hands apps to app_builder)
     AND s.kind = 'tool' AND s.status = 'committed'
      AND ((s.tool_name = 'define_app' AND s.result->>'status' IN ('current', 'draft'))
           OR (s.tool_name <> 'define_app' AND agentsql.app_for_tool(r.tenant_id, s.tool_name) IS NOT NULL))
    ORDER BY s.created_at, s.seq, s.group_seq;
END $$;

-- The whole MCP result of a step, for the interface that shows it (executor-only).
CREATE OR REPLACE FUNCTION agentsql.exec_step_ui(p_step uuid, executor text, p_ui jsonb) RETURNS void LANGUAGE plpgsql AS $$
DECLARE run uuid;
BEGIN
  PERFORM agentsql.require_unasserted('exec_step_ui');
  SELECT s.run_id INTO run FROM agentsql.steps s WHERE s.step_id = p_step;
  PERFORM agentsql.fence(run, executor);
  UPDATE agentsql.steps s SET ui = p_ui WHERE s.step_id = p_step;
END $$;

-- ---------------------------------------------------------------- native statements
-- SHOW APPS
CREATE OR REPLACE FUNCTION agentsql.show_apps() RETURNS TABLE (name text, title text, kind text, version int, status text, pinned boolean, connection text, tools int, storage boolean)
LANGUAGE sql STABLE AS $$
  SELECT a.name, a.title, a.kind, a.version, a.status, a.pinned, a.connection, jsonb_array_length(a.manifest->'tools'), coalesce((a.manifest->>'storage')::boolean, false)
  FROM agentsql.apps a WHERE a.tenant_id = agentsql.tenant() AND a.is_current
    AND (NOT agentsql.enforced(a.tenant_id) OR agentsql.has_privilege(a.tenant_id, agentsql.principal(), 'app', a.name, 'VIEW'))
  ORDER BY a.name
$$;

-- SHOW APP name: its versions, what it may call, and (for a vendor view) the network and permissions it asks for
CREATE OR REPLACE FUNCTION agentsql.show_app(p_name text) RETURNS TABLE (version int, status text, pinned boolean, tools text, network text, permissions text, sha256 text, created_at timestamptz)
LANGUAGE plpgsql STABLE AS $$
BEGIN
  PERFORM agentsql.get_app(p_name);
  RETURN QUERY SELECT a.version, a.status, a.pinned,
      (SELECT string_agg(x, ', ') FROM jsonb_array_elements_text(a.manifest->'tools') x),
      coalesce(nullif(concat_ws('; ', (SELECT 'connect ' || string_agg(x, ' ') FROM jsonb_array_elements_text(a.meta->'csp'->'connectDomains') x),
                                      (SELECT 'load ' || string_agg(x, ' ') FROM jsonb_array_elements_text(a.meta->'csp'->'resourceDomains') x),
                                      (SELECT 'frames ' || string_agg(x, ' ') FROM jsonb_array_elements_text(a.meta->'csp'->'frameDomains') x)), ''), 'none'),
      coalesce((SELECT string_agg(k, ', ') FROM jsonb_object_keys(coalesce(a.meta->'permissions', '{}')) k), 'none'),
      a.sha256, a.created_at
    FROM agentsql.apps a WHERE a.tenant_id = agentsql.tenant() AND a.name = p_name ORDER BY a.version DESC;
END $$;

-- ---------------------------------------------------------------- agents defining apps (build_apps)
-- The executor has already built the page (src/app-build.ts); this checks who may, and what the app may call.
CREATE OR REPLACE FUNCTION agentsql.make_defined_app(r agentsql.runs, a agentsql.agents, p_args jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE err text; out jsonb; prev text := current_setting('agentsql.tenant_id', true); nm text := p_args->>'name'; other_owner text; bad text;
BEGIN
  PERFORM agentsql.require_unasserted('make_defined_app');   -- executor-only
  IF coalesce((a.options->>'build_apps')::boolean, false) IS NOT TRUE THEN
    PERFORM agentsql.raise('AS103', format('agent %s can''t define apps (agent option build_apps is off)', a.name));
  END IF;
  err := agentsql.gate_privilege_error(r, jsonb_populate_record(NULL::agentsql.steps,
           jsonb_build_object('run_id', r.run_id, 'kind', 'tool', 'tool_name', 'define_app', 'args', p_args - 'html')));
  IF err IS NOT NULL THEN PERFORM agentsql.raise('AS450', 'permission denied: ' || err); END IF;
  SELECT x.owner INTO other_owner FROM agentsql.apps x WHERE x.tenant_id = r.tenant_id AND x.name = nm ORDER BY x.version DESC LIMIT 1;
  IF FOUND AND NOT agentsql.may_change_made(other_owner, 'agent:' || a.name, r.run_id) THEN
    PERFORM agentsql.raise('AS103', format('an app named %s already exists and isn''t one you defined; choose another name', nm));
  END IF;
  SELECT string_agg(x, ', ') INTO bad FROM jsonb_array_elements_text(p_args->'tools') x
   WHERE NOT EXISTS (SELECT 1 FROM agentsql.tools t WHERE t.tenant_id = r.tenant_id AND t.name = x AND t.is_current AND agentsql.app_callable(t));
  IF bad IS NOT NULL THEN
    PERFORM agentsql.raise('AS103', format('apps call actions, connectors and connected services'' tools; not: %s', bad));
  END IF;
  -- views it places: connected services' own interfaces, which the person building it may see
  SELECT string_agg(x, ', ') INTO bad FROM jsonb_array_elements_text(coalesce(p_args->'views', '[]')) x
   WHERE NOT EXISTS (SELECT 1 FROM agentsql.apps v WHERE v.tenant_id = r.tenant_id AND v.name = x AND v.kind = 'vendor' AND v.is_current
                       AND (NOT agentsql.enforced(r.tenant_id) OR agentsql.has_privilege(r.tenant_id, r.invoker, 'app', v.name, 'VIEW')));
  IF bad IS NOT NULL THEN
    PERFORM agentsql.raise('AS103', format('views are connected services'' own interfaces (vendor apps you can see); not: %s', bad));
  END IF;
  PERFORM agentsql.making_as(r, a, true, prev);
  PERFORM set_config('agentsql.building_for', left(memory.goal_text(r.input), 1000), true);
  BEGIN
    out := agentsql.save_app(jsonb_build_object('name', nm, 'kind', 'generated', 'title', p_args->>'title', 'description', p_args->>'description',
             'html', p_args->>'html', 'source', jsonb_build_object('files', p_args->'files'),
             'manifest', jsonb_build_object('tools', p_args->'tools', 'storage', coalesce((p_args->>'storage')::boolean, false),
                                            'views', coalesce(p_args->'views', '[]'), 'asks', coalesce((p_args->>'asks')::boolean, false))));
  EXCEPTION WHEN OTHERS THEN
    PERFORM agentsql.making_as(r, a, false, prev);
    PERFORM set_config('agentsql.building_for', '', true);
    RAISE;
  END;
  PERFORM agentsql.making_as(r, a, false, prev);
  PERFORM set_config('agentsql.building_for', '', true);
  IF out->>'status' IS DISTINCT FROM 'unchanged' THEN
    PERFORM agentsql.post_to_feed(r, a, 'app', nm, (out->>'version')::int, p_args->>'description');
  END IF;
  RETURN out;
END $$;

CREATE OR REPLACE FUNCTION agentsql.exec_define_app(p_run uuid, executor text, p_args jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; a agentsql.agents;
BEGIN
  PERFORM agentsql.require_unasserted('exec_define_app');   -- executor-only
  r := agentsql.fence(p_run, executor);
  SELECT * INTO a FROM agentsql.agents WHERE tenant_id = r.tenant_id AND name = r.agent_name AND version = r.agent_version;
  RETURN agentsql.make_defined_app(r, a, p_args);
END $$;

-- read_app (agents with build_apps): an app's source and manifest, so a change starts from what's saved rather than from
-- a copy in the agent's workspace. The newest version, a draft included, so changes made one after another build on
-- each other. Generated apps only; the person the run is for must be able to see the app.
-- The apps a run may read (those its person may view, which includes the ones made for them), and the connected
-- services' views its apps may place. An agent has no SHOW APPS, so read_app with no name, or a name that isn't
-- there, answers with these, and a builder agent gets them in its first message. Each app says where it came from:
-- made in this conversation, or in which other one, for whom, and what was asked, so "the Jira board" or "the app
-- from yesterday" finds it. This conversation's apps come first, then the person's own, newest first.
CREATE OR REPLACE FUNCTION agentsql.readable_apps(r agentsql.runs) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'apps', coalesce((SELECT jsonb_agg(x.j ORDER BY x.here DESC, x.mine DESC, x.at DESC) FROM (
      SELECT jsonb_strip_nulls(jsonb_build_object('name', a.name, 'title', a.title, 'description', a.description, 'version', a.version,
               'status', a.status, 'changed', to_char(a.created_at, 'YYYY-MM-DD'),
               'in_this_conversation', CASE WHEN m.thread_id = r.thread_id THEN true END,
               'conversation', CASE WHEN m.thread_id IS DISTINCT FROM r.thread_id THEN t.title END,
               'made_for_you', CASE WHEN m.invoker = r.invoker THEN true END,
               'asked', left(coalesce(m.input->>'task', m.input #>> '{}'), 200))) AS j,
             coalesce(m.thread_id = r.thread_id, false) AS here, coalesce(m.invoker = r.invoker, false) AS mine, a.created_at AS at
        FROM (SELECT DISTINCT ON (x.name) x.* FROM agentsql.apps x WHERE x.tenant_id = r.tenant_id AND x.kind = 'generated' ORDER BY x.name, x.version DESC) a
        LEFT JOIN agentsql.runs m ON m.run_id = a.made_in_run AND m.tenant_id = a.tenant_id
        LEFT JOIN agentsql.threads t ON t.thread_id = m.thread_id AND t.tenant_id = a.tenant_id
       WHERE agentsql.has_privilege(r.tenant_id, r.invoker, 'app', a.name, 'VIEW')
       ORDER BY 2 DESC, 3 DESC, 4 DESC LIMIT 30) x), '[]'),
    'views', coalesce((SELECT jsonb_agg(jsonb_build_object('name', a.name, 'title', a.title, 'connection', a.connection) ORDER BY a.name)
      FROM agentsql.apps a WHERE a.tenant_id = r.tenant_id AND a.is_current AND a.kind = 'vendor'
       AND agentsql.has_privilege(r.tenant_id, r.invoker, 'app', a.name, 'VIEW')), '[]'))
$$;

CREATE OR REPLACE FUNCTION agentsql.exec_read_app(p_run uuid, executor text, p_name text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; x agentsql.apps; known jsonb;
BEGIN
  PERFORM agentsql.require_unasserted('exec_read_app');   -- executor-only
  r := agentsql.fence(p_run, executor);
  IF coalesce(btrim(p_name), '') = '' THEN RETURN agentsql.readable_apps(r); END IF;
  SELECT * INTO x FROM agentsql.apps a WHERE a.tenant_id = r.tenant_id AND a.name = p_name ORDER BY a.version DESC LIMIT 1;
  IF x.name IS NULL OR x.kind <> 'generated' THEN
    known := agentsql.readable_apps(r)->'apps';
    PERFORM agentsql.raise('AS101', format('no app %s made with define_app. %s', p_name,
      CASE WHEN jsonb_array_length(known) = 0 THEN 'There are no apps made with define_app yet: make one with define_app.'
        ELSE 'The apps are: ' || (SELECT string_agg(format('%s (%s)', e->>'name', e->>'title'), ', ') FROM jsonb_array_elements(known) e) || '.' END));
  END IF;
  -- what the person may see, not what the agent made: app_builder made everyone's apps, and anyone who may run it
  -- would otherwise read them all
  IF NOT agentsql.has_privilege(r.tenant_id, r.invoker, 'app', p_name, 'VIEW') THEN
    PERFORM agentsql.raise('AS450', format('permission denied: %s needs VIEW on app %s', r.invoker, p_name));
  END IF;
  RETURN jsonb_build_object('name', x.name, 'version', x.version, 'status', x.status, 'title', x.title, 'description', x.description,
    'files', x.source->'files', 'tools', x.manifest->'tools', 'views', coalesce(x.manifest->'views', '[]'),
    'storage', coalesce((x.manifest->>'storage')::boolean, false), 'asks', coalesce((x.manifest->>'asks')::boolean, false));
END $$;

-- What people did through an app: each call it made is a run of the apps agent tagged with the app. Whoever may change
-- the app (ALTER) sees everyone's calls; anyone else sees their own.
CREATE OR REPLACE FUNCTION agentsql.app_activity(p_name text, p_limit int DEFAULT 50)
RETURNS TABLE (run_id uuid, created_at timestamptz, who text, tool text, args jsonb, status text, outcome text, version int)
LANGUAGE plpgsql STABLE AS $$
DECLARE t text := agentsql.tenant(); me text := agentsql.principal(); everyone boolean;
BEGIN
  PERFORM agentsql.get_app(p_name);
  everyone := NOT agentsql.enforced(t) OR agentsql.has_privilege(t, me, 'app', p_name, 'ALTER');
  RETURN QUERY
    SELECT r.run_id, r.created_at, r.invoker, coalesce(r.input->'call'->>'tool', CASE WHEN r.tags ? 'ask' THEN 'wrote: ' || left(r.input->>'question', 60) END),
           coalesce(r.input->'call'->'args', r.input->'data'), r.status::text,
           coalesce(r.status_reason, ''), nullif(r.tags->>'app_version', '')::int
      FROM agentsql.runs r
     WHERE r.tenant_id = t AND r.tags->>'app' = p_name AND (everyone OR r.invoker = me)
     ORDER BY r.created_at DESC LIMIT least(greatest(p_limit, 1), 200);
END $$;

-- An app's words: its opening sentence (what needs the person, written from the data) and answers to questions about
-- what they selected. Apps have no model of their own, so each is a run of the tenant's app_writer agent, as the
-- viewer: it has no tools and sees only the data the app passes, which the viewer has already read through the app's
-- governed calls. The same question about the same data by the same person reuses the answer for 30 minutes.
CREATE OR REPLACE FUNCTION agentsql.app_writer_agent() RETURNS text LANGUAGE plpgsql AS $$
DECLARE m text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM agentsql.agents a WHERE a.tenant_id = agentsql.tenant() AND a.name = 'app_writer') THEN
    SELECT coalesce((SELECT a.model FROM agentsql.agents a WHERE a.tenant_id = agentsql.tenant() AND a.name = 'super_agent' AND a.is_current),
                    (SELECT x.name FROM agentsql.models x WHERE x.tenant_id = agentsql.tenant() AND x.provider <> 'direct' ORDER BY x.created_at LIMIT 1)) INTO m;
    IF m IS NULL THEN PERFORM agentsql.raise('AS101', 'apps need a model to write with: register one first'); END IF;
    PERFORM agentsql.create_agent('app_writer', m,
      'You write the words on an app''s screen from the data the app gives you: either a brief (what matters now) or an answer to the person''s '
      || 'question about what they selected. Use only the data given. Never invent numbers, names, dates or causes; if the data doesn''t answer it, '
      || 'say what is missing. Plain prose, at most three sentences unless the question asks for more, no headings, lists or preamble. Lead with '
      || 'what needs the person''s attention. Write amounts and counts as they appear in the data. Put the single thing to act on between '
      || '*asterisks*, once.', '{}', NULL,
      '{"memory_mode": "off", "review_for_reuse": false, "plan_first": false, "self_check": false, "feed": false, "max_steps": 2}');
  END IF;
  RETURN 'app_writer';
END $$;

CREATE OR REPLACE FUNCTION agentsql.app_ask(p_app text, p_question text, p_data jsonb DEFAULT '{}', p_version int DEFAULT NULL) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE a jsonb := agentsql.get_app(p_app, p_version); k text; hit uuid;
BEGIN
  IF NOT coalesce((a->'manifest'->>'asks')::boolean, false) THEN
    PERFORM agentsql.raise('AS117', format('app %s doesn''t write with a model (its manifest has no asks)', p_app));
  END IF;
  IF coalesce(btrim(p_question), '') = '' OR length(p_question) > 600 THEN PERFORM agentsql.raise('AS110', 'a question is 1 to 600 characters'); END IF;
  IF length(coalesce(p_data, '{}')::text) > 65536 THEN PERFORM agentsql.raise('AS110', 'the data for a question is at most 64 KB: pass what the screen shows, not everything'); END IF;
  k := encode(sha256(convert_to(p_app || E'\n' || p_question || E'\n' || coalesce(p_data, '{}')::text, 'UTF8')), 'hex');
  SELECT r.run_id INTO hit FROM agentsql.runs r
   WHERE r.tenant_id = agentsql.tenant() AND r.invoker = agentsql.principal() AND r.tags->>'ask' = k AND r.status = 'succeeded'
     AND r.created_at > now() - interval '30 minutes'
   ORDER BY r.created_at DESC LIMIT 1;
  IF hit IS NOT NULL THEN RETURN hit; END IF;
  RETURN agentsql.run_agent(agentsql.app_writer_agent(), jsonb_build_object('question', p_question, 'data', coalesce(p_data, '{}')),
                            jsonb_build_object('memory', 'off', 'tags', jsonb_build_object('app', p_app, 'app_version', a->'version', 'ask', k)));
END $$;

-- DROP APP name: every version and what it kept. Who may: its owner, anyone granted DROP, and the person it was made for
-- (the grants guard checks each row). A service's own view comes and goes with its connection.
CREATE OR REPLACE FUNCTION agentsql.drop_app(p_name text, p_if_exists boolean DEFAULT false) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE k text; conn text;
BEGIN
  SELECT a.kind, a.connection INTO k, conn FROM agentsql.apps a WHERE a.tenant_id = agentsql.tenant() AND a.name = p_name ORDER BY a.version DESC LIMIT 1;
  IF k IS NULL THEN
    IF p_if_exists THEN RETURN false; END IF;
    PERFORM agentsql.raise('AS101', format('no app %s (SHOW APPS lists them)', p_name));
  END IF;
  IF k = 'vendor' THEN
    PERFORM agentsql.raise('AS103', format('%s is the %s connection''s own view: it goes when the connection does (DROP CONNECTION %s)', p_name, conn, conn));
  END IF;
  DELETE FROM agentsql.app_state s WHERE s.tenant_id = agentsql.tenant() AND s.app = p_name;
  DELETE FROM agentsql.apps a WHERE a.tenant_id = agentsql.tenant() AND a.name = p_name;
  RETURN true;
END $$;
