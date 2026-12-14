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
CREATE OR REPLACE FUNCTION agentsql.get_app(p_name text, p_version int DEFAULT NULL) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE a agentsql.apps;
BEGIN
  PERFORM agentsql.require('app', p_name, 'VIEW');
  SELECT * INTO a FROM agentsql.apps x WHERE x.tenant_id = agentsql.tenant() AND x.name = p_name
    AND (CASE WHEN p_version IS NULL THEN x.is_current ELSE x.version = p_version END);
  IF a.name IS NULL THEN PERFORM agentsql.raise('AS101', format('no app %s', p_name)); END IF;
  RETURN jsonb_build_object('name', a.name, 'version', a.version, 'kind', a.kind, 'title', a.title, 'description', a.description,
    'connection', a.connection, 'uri', a.uri, 'html', a.html, 'source', a.source, 'manifest', a.manifest, 'meta', a.meta, 'sha256', a.sha256,
    'status', a.status, 'pinned', a.pinned, 'owner', a.owner, 'made_by_agent', a.made_by_agent, 'intent', a.intent, 'created_at', a.created_at,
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

-- A run's steps that have a vendor view, for the conversation to show them in.
CREATE OR REPLACE FUNCTION agentsql.run_app_views(p_run uuid)
RETURNS TABLE (step_id uuid, tool_name text, app text, args jsonb, result jsonb, ui jsonb, status text) LANGUAGE plpgsql STABLE AS $$
DECLARE r agentsql.runs := agentsql.require_run_access(p_run, 'trace');
BEGIN
  RETURN QUERY SELECT s.step_id, s.tool_name, agentsql.app_for_tool(r.tenant_id, s.tool_name), s.args, s.result, s.ui, s.status
    FROM agentsql.steps s WHERE s.run_id = p_run AND s.kind = 'tool' AND s.status = 'committed' AND agentsql.app_for_tool(r.tenant_id, s.tool_name) IS NOT NULL
    ORDER BY s.seq, s.group_seq;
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
