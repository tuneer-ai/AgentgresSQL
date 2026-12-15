-- AgentSQL Apps: automations, and live updates for surfaces.
--
-- Every entity table gets one row trigger (installed by create_entity). On every change it
--   - notifies channel agentsql_apps with "<tenant>:<entity>" (no row data), so screens showing that
--     entity reload their sources, each through its read action and row-level security;
--   - records the change in agentsql_events.row_changes, stamped with who made it (only a change made by
--     an action, as agentsql_app, has a person). The executor turns changes into jobs for the
--     automations whose state the row has just entered, due now or after their delay, each calling its
--     action as the person who made the change.

-- On an entity table: tell screens, and record the change. Runs as whoever made the change.
CREATE OR REPLACE FUNCTION agentsql_events.entity_row_changed() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM pg_notify('agentsql_apps', TG_ARGV[0] || ':' || TG_ARGV[1]);
  IF TG_OP <> 'DELETE' THEN
    INSERT INTO agentsql_events.row_changes (tenant_id, entity, op, new_row, old_row)
    VALUES (TG_ARGV[0], TG_ARGV[1], lower(TG_OP), to_jsonb(NEW), CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END);
  END IF;
  RETURN NULL;
END $$;
GRANT EXECUTE ON FUNCTION agentsql_events.entity_row_changed() TO PUBLIC;

-- Who made a change, and how deep in automations it is: stamped here, as the inserting role, whatever
-- the insert says. Only a change made as agentsql_app (by an action) has a person to act as.
CREATE OR REPLACE FUNCTION agentsql_events.stamp_change() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.who := CASE WHEN current_user = 'agentsql_app' THEN nullif(current_setting('agentsql_app.viewer', true), '') END;
  NEW.depth := coalesce(nullif(current_setting('agentsql_app.depth', true), '')::int, 0) + 1;
  NEW.at := clock_timestamp();
  RETURN NEW;
END $$;
GRANT EXECUTE ON FUNCTION agentsql_events.stamp_change() TO PUBLIC;
DROP TRIGGER IF EXISTS stamp_change ON agentsql_events.row_changes;
CREATE TRIGGER stamp_change BEFORE INSERT ON agentsql_events.row_changes FOR EACH ROW EXECUTE FUNCTION agentsql_events.stamp_change();
DROP FUNCTION IF EXISTS agentsql.entity_row_changed() CASCADE;

-- Turn recorded changes into automation jobs (executor-only, in exec_start_automation_jobs): for each
-- current automation whose state the row has just entered, a job due now or after its delay.
CREATE OR REPLACE FUNCTION agentsql.schedule_automations(lim int DEFAULT 500) RETURNS int LANGUAGE plpgsql AS $$
DECLARE ch agentsql_events.row_changes; a record; rn jsonb; ro jsonb; k text; v jsonb; args jsonb; matched boolean; was boolean; n int := 0;
BEGIN
  FOR ch IN DELETE FROM agentsql_events.row_changes x WHERE x.change_id IN (
              SELECT y.change_id FROM agentsql_events.row_changes y ORDER BY y.change_id LIMIT lim FOR UPDATE SKIP LOCKED) RETURNING * LOOP
    n := n + 1;
    rn := ch.new_row; ro := ch.old_row;
    FOR a IN SELECT * FROM agentsql.automations x
             WHERE x.tenant_id = ch.tenant_id AND x.entity = ch.entity AND x.is_current AND x.enabled
               AND (x.event = 'change' OR x.event = ch.op) ORDER BY x.name LOOP
      -- the row is in the automation's state now, and (for an update) wasn't before: it entered it
      matched := NOT EXISTS (SELECT 1 FROM jsonb_each(a.match) m WHERE (rn->m.key) IS DISTINCT FROM m.value
                               AND NOT (jsonb_typeof(m.value) <> 'null' AND (rn->>m.key) = (m.value #>> '{}')));
      IF NOT matched THEN CONTINUE; END IF;
      IF ro IS NOT NULL AND a.match <> '{}' THEN
        was := NOT EXISTS (SELECT 1 FROM jsonb_each(a.match) m WHERE (ro->m.key) IS DISTINCT FROM m.value
                             AND NOT (jsonb_typeof(m.value) <> 'null' AND (ro->>m.key) = (m.value #>> '{}')));
        IF was THEN CONTINUE; END IF;
      END IF;
      args := '{}';
      FOR k, v IN SELECT * FROM jsonb_each(a.args) LOOP
        args := args || jsonb_build_object(k, CASE WHEN jsonb_typeof(v) = 'string' AND left(v #>> '{}', 5) = '$row.' THEN rn->substr(v #>> '{}', 6) ELSE v END);
      END LOOP;
      INSERT INTO agentsql.automation_jobs (tenant_id, automation, version, action, args, then_call, principal, depth, due_at, status, note)
      VALUES (ch.tenant_id, a.name, a.version, a.action, args,
              -- "$row.<column>" in what comes after is filled in now; "$result.<path>" when the first call has answered
              CASE WHEN a.then_call IS NOT NULL THEN a.then_call || jsonb_build_object('args', (SELECT coalesce(jsonb_object_agg(tk, CASE WHEN jsonb_typeof(tv) = 'string' AND left(tv #>> '{}', 5) = '$row.' THEN rn->substr(tv #>> '{}', 6) ELSE tv END), '{}')
                                                                                  FROM jsonb_each(coalesce(a.then_call->'args', '{}')) x(tk, tv))) END,
              coalesce(ch.who, '?'), ch.depth, ch.at + make_interval(secs => a.after_seconds),
              CASE WHEN ch.who IS NULL OR ch.depth > 5 THEN 'skipped' ELSE 'pending' END,
              CASE WHEN ch.who IS NULL THEN 'the change was made outside an action (no person to act as)'
                   WHEN ch.depth > 5 THEN 'automations started by automations more than 5 deep' END);
    END LOOP;
  END LOOP;
  RETURN n;
END $$;

-- Install (or refresh) the trigger on an entity's table. create_entity calls it.
CREATE OR REPLACE FUNCTION agentsql.install_entity_trigger(p_tenant text, p_entity text, p_schema text, p_table text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  -- views (joins and totals over entities) have no rows of their own, and can't take row triggers: the entities under them notify
  IF (SELECT c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = p_schema AND c.relname = p_table) IS DISTINCT FROM 'r' THEN RETURN; END IF;
  EXECUTE format('DROP TRIGGER IF EXISTS entity_changed ON %I.%I', p_schema, p_table);
  EXECUTE format('CREATE TRIGGER entity_changed AFTER INSERT OR UPDATE OR DELETE ON %I.%I FOR EACH ROW EXECUTE FUNCTION agentsql_events.entity_row_changed(%L, %L)',
                 p_schema, p_table, p_tenant, p_entity);
END $$;

-- Entities made before automations existed get their trigger now.
DO $$
DECLARE e record;
BEGIN
  FOR e IN SELECT DISTINCT ON (tenant_id, name) * FROM agentsql.entities ORDER BY tenant_id, name, version DESC LOOP
    IF to_regclass(format('%I.%I', e.schema_name, e.table_name)) IS NOT NULL THEN
      PERFORM agentsql.install_entity_trigger(e.tenant_id, e.name, e.schema_name, e.table_name);
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------- defining automations
-- create_automation(name, entity, event, match, after_seconds, action, args, description)
--   event: insert, update or change (either); match: {column: value} the row enters (empty: any change)
--   action: a tool bound to an entity; args: {param: "$row.<column>" or a value}
-- It calls the action as whoever made the change, so it adds no rights. Needs CREATE TOOL:entity.
DROP FUNCTION IF EXISTS agentsql.create_automation(text, text, text, jsonb, int, text, jsonb, text);
CREATE OR REPLACE FUNCTION agentsql.create_automation(name text, entity text, event text, match jsonb, after_seconds int, action text,
                                                     args jsonb, description text, then_call jsonb DEFAULT NULL) RETURNS int LANGUAGE plpgsql AS $$
DECLARE t text := agentsql.tenant(); nm text := agentsql.app_ident(create_automation.name, 'an automation name');
  e jsonb := agentsql.entity_def(t, create_automation.entity); tl agentsql.tools; cols text[]; k text; v jsonb; v_ int; prev_owner text;
  building text := CASE WHEN agentsql.trusted() AND coalesce(current_setting('agentsql.principal', true), '') = ''
                        THEN nullif(current_setting('agentsql.building_tool_for', true), '') END;
BEGIN
  IF building IS NULL THEN PERFORM agentsql.require('tenant', '*', 'CREATE TOOL:entity', NULL, NULL, false, format('automation %s calls an action', nm)); END IF;
  IF e IS NULL THEN PERFORM agentsql.raise('AS101', format('automation %s: no entity "%s"', nm, create_automation.entity)); END IF;
  IF coalesce(event, '') NOT IN ('insert', 'update', 'change') THEN PERFORM agentsql.raise('AS103', format('automation %s: event is insert, update or change', nm)); END IF;
  IF coalesce(after_seconds, 0) NOT BETWEEN 0 AND 604800 THEN PERFORM agentsql.raise('AS103', format('automation %s: after_seconds is 0 to 604800 (a week)', nm)); END IF;
  IF coalesce(btrim(description), '') = '' THEN PERFORM agentsql.raise('AS110', format('automation %s needs a description', nm)); END IF;
  SELECT array_agg(c->>'name') INTO cols FROM jsonb_array_elements(e->'columns') c;
  IF jsonb_typeof(coalesce(match, '{}')) <> 'object' THEN PERFORM agentsql.raise('AS103', format('automation %s: match is {column: value}', nm)); END IF;
  FOR k, v IN SELECT * FROM jsonb_each(coalesce(match, '{}')) LOOP
    IF NOT k = ANY (cols) THEN PERFORM agentsql.raise('AS103', format('automation %s: entity %s has no column %s', nm, create_automation.entity, k)); END IF;
    IF jsonb_typeof(v) NOT IN ('string', 'number', 'boolean', 'null') THEN PERFORM agentsql.raise('AS103', format('automation %s: match %s is a value', nm, k)); END IF;
  END LOOP;
  SELECT * INTO tl FROM agentsql.tools x WHERE x.tenant_id = t AND x.name = create_automation.action AND x.is_current;
  IF tl.name IS NULL OR (tl.entity IS NULL AND NOT tl.app) THEN
    PERFORM agentsql.raise('AS103', format('automation %s: %s is not an action (a tool bound to an entity) or a connector', nm, coalesce(create_automation.action, '(none)')));
  END IF;
  IF jsonb_typeof(coalesce(args, '{}')) <> 'object' THEN PERFORM agentsql.raise('AS103', format('automation %s: args is {param: "$row.<column>" or a value}', nm)); END IF;
  FOR k, v IN SELECT * FROM jsonb_each(coalesce(args, '{}')) LOOP
    IF NOT (tl.params_schema->'properties') ? k THEN PERFORM agentsql.raise('AS103', format('automation %s: %s has no parameter %s', nm, tl.name, k)); END IF;
    IF jsonb_typeof(v) = 'string' AND left(v #>> '{}', 5) = '$row.' AND NOT substr(v #>> '{}', 6) = ANY (cols) THEN
      PERFORM agentsql.raise('AS103', format('automation %s: %s: entity %s has no column %s', nm, k, create_automation.entity, substr(v #>> '{}', 6)));
    END IF;
    IF jsonb_typeof(v) NOT IN ('string', 'number', 'boolean', 'null') THEN PERFORM agentsql.raise('AS103', format('automation %s: %s is a value or "$row.<column>"', nm, k)); END IF;
  END LOOP;
  IF then_call IS NOT NULL THEN
    PERFORM agentsql.check_then(format('automation %s', nm), then_call, cols);
  END IF;
  SELECT x.owner INTO prev_owner FROM agentsql.automations x WHERE x.tenant_id = t AND x.name = nm ORDER BY x.version DESC LIMIT 1;
  IF FOUND AND building IS NOT NULL
     AND NOT agentsql.may_change_made(prev_owner, 'agent:' || building, nullif(current_setting('agentsql.building_tool_run', true), '')::uuid) THEN
    PERFORM agentsql.raise('AS103', format('an automation named %s already exists and isn''t one you defined; choose another name', nm));
  END IF;
  SELECT coalesce(max(x.version), 0) + 1 INTO v_ FROM agentsql.automations x WHERE x.tenant_id = t AND x.name = nm;
  UPDATE agentsql.automations x SET is_current = false WHERE x.tenant_id = t AND x.name = nm;
  INSERT INTO agentsql.automations (name, version, entity, event, match, after_seconds, action, args, then_call, description, owner, made_by_agent, made_in_run)
  VALUES (nm, v_, create_automation.entity, event, coalesce(match, '{}'), coalesce(after_seconds, 0), create_automation.action, coalesce(args, '{}'), then_call,
          btrim(description), coalesce(prev_owner, CASE WHEN building IS NOT NULL THEN 'agent:' || building ELSE agentsql.principal() END), building,
          CASE WHEN building IS NOT NULL THEN nullif(current_setting('agentsql.building_tool_run', true), '')::uuid END);
  RETURN v_;
END $$;

CREATE OR REPLACE FUNCTION agentsql.set_automation_enabled(name text, enabled boolean) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentsql.require('tenant', '*', 'CREATE TOOL:entity', NULL, NULL, false, 'automations call actions');
  UPDATE agentsql.automations x SET enabled = set_automation_enabled.enabled WHERE x.tenant_id = agentsql.tenant() AND x.name = set_automation_enabled.name AND x.is_current;
  IF NOT FOUND THEN PERFORM agentsql.raise('AS101', format('no automation %s', set_automation_enabled.name)); END IF;
END $$;

-- ---------------------------------------------------------------- running jobs (executor-only)
-- Start the due jobs: each becomes a direct run of the tenant's apps agent, as the person whose change
-- scheduled it. Returns how many started; the executor then runs them like any run.
CREATE OR REPLACE FUNCTION agentsql.exec_start_automation_jobs(executor text, lim int DEFAULT 20) RETURNS int LANGUAGE plpgsql AS $$
DECLARE j agentsql.automation_jobs; n int := 0; rid uuid; prev_t text := current_setting('agentsql.tenant_id', true); prev_i text;
BEGIN
  PERFORM agentsql.require_unasserted('exec_start_automation_jobs');   -- executor-only
  PERFORM agentsql.schedule_automations();
  FOR j IN SELECT * FROM agentsql.automation_jobs x WHERE x.status = 'pending' AND x.due_at <= clock_timestamp()
           ORDER BY x.due_at LIMIT lim FOR UPDATE SKIP LOCKED LOOP
    PERFORM set_config('agentsql.tenant_id', j.tenant_id, true);
    BEGIN
      PERFORM agentsql.surface_agent();
      prev_i := coalesce(current_setting('agentsql.internal', true), '');
      PERFORM set_config('agentsql.internal', '1', true);
      rid := agentsql.start_run('apps', jsonb_build_object('call', jsonb_strip_nulls(jsonb_build_object('tool', j.action, 'args', j.args, 'then', j.then_call)), 'depth', j.depth),
                                jsonb_build_object('memory', 'off', 'tags', jsonb_build_object('automation', j.automation, 'automation_version', j.version, 'job_id', j.job_id)),
                                j.principal);
      PERFORM set_config('agentsql.internal', prev_i, true);
      UPDATE agentsql.automation_jobs SET status = 'started', run_id = rid WHERE job_id = j.job_id;
    EXCEPTION WHEN OTHERS THEN
      PERFORM set_config('agentsql.internal', coalesce(prev_i, ''), true);
      UPDATE agentsql.automation_jobs SET status = 'skipped', note = left(SQLERRM, 500) WHERE job_id = j.job_id;
    END;
    n := n + 1;
  END LOOP;
  PERFORM set_config('agentsql.tenant_id', coalesce(prev_t, ''), true);
  RETURN n;
END $$;

-- ---------------------------------------------------------------- agents defining automations (build_apps)
CREATE OR REPLACE FUNCTION agentsql.make_defined_automation(r agentsql.runs, a agentsql.agents, p_args jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE err text; v int; prev text := current_setting('agentsql.tenant_id', true); nm text := p_args->>'name';
BEGIN
  PERFORM agentsql.require_unasserted('make_defined_automation');   -- executor-only
  IF coalesce((a.options->>'build_apps')::boolean, false) IS NOT TRUE THEN
    PERFORM agentsql.raise('AS103', format('agent %s can''t define apps (agent option build_apps is off)', a.name));
  END IF;
  err := agentsql.gate_privilege_error(r, jsonb_populate_record(NULL::agentsql.steps,
           jsonb_build_object('run_id', r.run_id, 'kind', 'tool', 'tool_name', 'define_automation', 'args', p_args)));
  IF err IS NOT NULL THEN PERFORM agentsql.raise('AS450', 'permission denied: ' || err); END IF;
  PERFORM agentsql.making_as(r, a, true, prev);
  BEGIN
    v := agentsql.create_automation(nm, p_args->>'entity', coalesce(p_args->>'event', 'change'), coalesce(p_args->'match', '{}'),
                                    coalesce((p_args->>'after_seconds')::int, 0), p_args->>'action', coalesce(p_args->'args', '{}'), p_args->>'description',
                                    p_args->'then');
  EXCEPTION WHEN OTHERS THEN
    PERFORM agentsql.making_as(r, a, false, prev);
    RAISE;
  END;
  PERFORM agentsql.making_as(r, a, false, prev);
  PERFORM agentsql.post_to_feed(r, a, 'automation', nm, v, p_args->>'description');
  RETURN jsonb_build_object('name', nm, 'version', v, 'entity', p_args->>'entity', 'action', p_args->>'action');
END $$;

CREATE OR REPLACE FUNCTION agentsql.exec_define_automation(p_run uuid, executor text, p_args jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; a agentsql.agents;
BEGIN
  PERFORM agentsql.require_unasserted('exec_define_automation');   -- executor-only
  r := agentsql.fence(p_run, executor);
  SELECT * INTO a FROM agentsql.agents WHERE tenant_id = r.tenant_id AND name = r.agent_name AND version = r.agent_version;
  RETURN agentsql.make_defined_automation(r, a, p_args);
END $$;

-- ---------------------------------------------------------------- then: a second call with the first one's result
-- {action, args}: the action is an action or a connector; an arg is a value, "$result" or "$result.<path>"
-- (into the first call's result), or, for automations, "$row.<column>". One step: a then has no then.
CREATE OR REPLACE FUNCTION agentsql.check_then(p_what text, p_then jsonb, p_cols text[] DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
DECLARE tl agentsql.tools; k text; v jsonb;
BEGIN
  IF jsonb_typeof(p_then) <> 'object' OR p_then ? 'then' THEN PERFORM agentsql.raise('AS103', format('%s: then is {action, args}, one step', p_what)); END IF;
  SELECT * INTO tl FROM agentsql.tools x WHERE x.tenant_id = agentsql.tenant() AND x.name = p_then->>'action' AND x.is_current;
  IF tl.name IS NULL OR (tl.entity IS NULL AND NOT tl.app) THEN
    PERFORM agentsql.raise('AS103', format('%s: then: %s is not an action or a connector', p_what, coalesce(p_then->>'action', '(none)')));
  END IF;
  FOR k, v IN SELECT * FROM jsonb_each(coalesce(p_then->'args', '{}')) LOOP
    IF NOT (tl.params_schema->'properties') ? k THEN PERFORM agentsql.raise('AS103', format('%s: then: %s has no parameter %s', p_what, tl.name, k)); END IF;
    IF jsonb_typeof(v) = 'string' AND left(v #>> '{}', 5) = '$row.' AND (p_cols IS NULL OR NOT substr(v #>> '{}', 6) = ANY (p_cols)) THEN
      PERFORM agentsql.raise('AS103', format('%s: then: %s: "$row.<column>" names a column of the watched entity', p_what, k));
    END IF;
    IF jsonb_typeof(v) NOT IN ('string', 'number', 'boolean', 'null') THEN PERFORM agentsql.raise('AS103', format('%s: then: %s is a value, "$result.<path>" or "$row.<column>"', p_what, k)); END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------- connectors
-- A tool marked app (create_tool option app = true): an external API screens and automations may call.
-- Only http, mcp and function tools; an action is already callable.
CREATE OR REPLACE FUNCTION agentsql.check_connector(p_name text, p_kind text, p_entity text) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  IF p_kind NOT IN ('http', 'mcp', 'function') OR p_entity IS NOT NULL THEN
    PERFORM agentsql.raise('AS105', format('tool %s: app marks a connector: an http, mcp or function tool not bound to an entity', p_name));
  END IF;
  RETURN true;
END $$;

-- Hosts agents may define connectors to, and the secrets they may send there. ADMIN only.
CREATE OR REPLACE FUNCTION agentsql.allow_connector_host(host text, secret_env text[] DEFAULT '{}', note text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE h text := lower(btrim(allow_connector_host.host));
BEGIN
  PERFORM agentsql.require('tenant', '*', 'ADMIN', NULL, NULL, false, 'which hosts agents may reach is an administrator''s decision');
  IF h !~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$' THEN
    PERFORM agentsql.raise('AS110', format('%s is not a host name (like api.example.com)', allow_connector_host.host));
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(coalesce(secret_env, '{}')) e WHERE e !~ '^[A-Za-z_][A-Za-z0-9_]*$') THEN
    PERFORM agentsql.raise('AS110', 'secret_env lists environment variable names');
  END IF;
  INSERT INTO agentsql.connector_hosts (host, secret_env, note, added_by) VALUES (h, coalesce(allow_connector_host.secret_env, '{}'), allow_connector_host.note, agentsql.principal())
  ON CONFLICT (tenant_id, host) DO UPDATE SET secret_env = EXCLUDED.secret_env, note = EXCLUDED.note, added_by = EXCLUDED.added_by;
END $$;
CREATE OR REPLACE FUNCTION agentsql.disallow_connector_host(host text) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentsql.require('tenant', '*', 'ADMIN', NULL, NULL, false, 'which hosts agents may reach is an administrator''s decision');
  DELETE FROM agentsql.connector_hosts x WHERE x.tenant_id = agentsql.tenant() AND x.host = lower(btrim(disallow_connector_host.host));
  RETURN FOUND;
END $$;

-- define_connector (agents with build_apps): an http connector to an allowed host.
-- {name, description, method, url, params?, headers?, body?, select?, side_effect?}
-- url is https://<allowed host>/…, with {{param}} only after the host; headers and body may use
-- {{param}} and {{env:VAR}} only for the variables allowed for that host.
CREATE OR REPLACE FUNCTION agentsql.make_defined_connector(r agentsql.runs, a agentsql.agents, p_args jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE err text; v int; prev text := current_setting('agentsql.tenant_id', true); nm text := p_args->>'name'; url text := p_args->>'url';
  v_host text; ch agentsql.connector_hosts; envs text[]; method text := upper(coalesce(p_args->>'method', 'GET')); se text;
BEGIN
  PERFORM agentsql.require_unasserted('make_defined_connector');   -- executor-only
  IF coalesce((a.options->>'build_apps')::boolean, false) IS NOT TRUE THEN
    PERFORM agentsql.raise('AS103', format('agent %s can''t define apps (agent option build_apps is off)', a.name));
  END IF;
  err := agentsql.gate_privilege_error(r, jsonb_populate_record(NULL::agentsql.steps,
           jsonb_build_object('run_id', r.run_id, 'kind', 'tool', 'tool_name', 'define_connector', 'args', p_args)));
  IF err IS NOT NULL THEN PERFORM agentsql.raise('AS450', 'permission denied: ' || err); END IF;
  IF nm IS NULL OR nm !~ '^[a-z][a-z0-9_]{1,62}$' THEN PERFORM agentsql.raise('AS103', 'name: 2 to 63 lower-case letters, digits and underscores, starting with a letter'); END IF;
  IF EXISTS (SELECT 1 FROM agentsql.tools x WHERE x.tenant_id = r.tenant_id AND x.name = nm
             AND NOT agentsql.may_change_made('agent:' || x.built_by_agent, 'agent:' || a.name, r.run_id)) THEN
    PERFORM agentsql.raise('AS103', format('a tool named %s already exists and isn''t one you defined; choose another name', nm));
  END IF;
  v_host := lower(substring(coalesce(url, '') from '^https://([^/:?#{}@]+)(:[0-9]+)?(/|\?|$)'));
  IF v_host IS NULL THEN PERFORM agentsql.raise('AS103', 'url: https://<host>/<path>, with {{param}} only after the host'); END IF;
  SELECT * INTO ch FROM agentsql.connector_hosts x WHERE x.tenant_id = r.tenant_id AND x.host = v_host;
  IF ch.host IS NULL THEN
    PERFORM agentsql.raise('AS451', format('%s is not a host agents may call here; an administrator can allow it with agentsql.allow_connector_host(''%s'')', v_host, v_host));
  END IF;
  IF method NOT IN ('GET', 'POST', 'PUT', 'PATCH', 'DELETE') THEN PERFORM agentsql.raise('AS103', 'method: GET, POST, PUT, PATCH or DELETE'); END IF;
  SELECT array_agg(DISTINCT m[1]) INTO envs FROM regexp_matches(coalesce(url, '') || ' ' || coalesce(p_args->>'headers', '') || ' ' || coalesce(p_args->>'body', ''),
                                                                 '\{\{\s*env:([A-Za-z_][A-Za-z0-9_]*)\s*\}\}', 'g') m;
  IF EXISTS (SELECT 1 FROM unnest(coalesce(envs, '{}')) e WHERE NOT e = ANY (ch.secret_env)) THEN
    PERFORM agentsql.raise('AS451', format('connector %s uses secrets not allowed for %s (allowed: %s)', nm, v_host, coalesce(nullif(array_to_string(ch.secret_env, ', '), ''), 'none')));
  END IF;
  se := coalesce(p_args->>'side_effect', CASE WHEN method = 'GET' THEN 'read' ELSE 'write' END);
  PERFORM agentsql.making_as(r, a, true, prev);
  BEGIN
    v := agentsql.create_tool(nm, 'http', coalesce(p_args->'params', '[]'), p_args->>'description', NULL,
           jsonb_strip_nulls(jsonb_build_object('method', method, 'url', url, 'headers', p_args->'headers', 'body', p_args->'body', 'select', p_args->'select')),
           jsonb_build_object('app', true, 'side_effect', se, 'idempotency', CASE WHEN se = 'write' THEN 'key' ELSE 'none' END));
  EXCEPTION WHEN OTHERS THEN
    PERFORM agentsql.making_as(r, a, false, prev);
    RAISE;
  END;
  PERFORM agentsql.making_as(r, a, false, prev);
  PERFORM agentsql.post_to_feed(r, a, 'connector', nm, v, p_args->>'description');
  RETURN jsonb_build_object('name', nm, 'version', v, 'host', v_host, 'method', method, 'side_effect', se);
END $$;

CREATE OR REPLACE FUNCTION agentsql.exec_define_connector(p_run uuid, executor text, p_args jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; a agentsql.agents;
BEGIN
  PERFORM agentsql.require_unasserted('exec_define_connector');   -- executor-only
  r := agentsql.fence(p_run, executor);
  SELECT * INTO a FROM agentsql.agents WHERE tenant_id = r.tenant_id AND name = r.agent_name AND version = r.agent_version;
  RETURN agentsql.make_defined_connector(r, a, p_args);
END $$;
