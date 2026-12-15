-- AgentSQL Apps, phase B (docs/design/18-apps.md): surfaces.
--
-- A surface is a screen stored as a declarative spec (no code): a tree of components from a fixed kit,
-- and data sources that are read actions. Buttons, forms and row actions call actions. Every action a
-- surface names must be a tool bound to an entity, so whatever a screen shows or does runs for its
-- viewer, under row-level security, through the gate (policies, approvals) and grants, and is recorded
-- as a run. A surface adds no rights of its own.
--
-- Spec:
--   { "title": "Triage queue",
--     "data": { "tickets": { "action": "list_tickets", "args": { "status": "open" } } },
--     "root": { "type": "column", "children": [ … ] } }
-- Components: column, row, card (layout); heading, text, badge; table, list, stat (show a source);
-- form, button (call an action). Action calls: {action, label?, args?, refresh?, confirm?}, where an
-- arg may be "$row.<field>" (table and list row actions) and a form's fields are its action's params.

-- ---------------------------------------------------------------- checking a spec
CREATE OR REPLACE FUNCTION agentsql.surface_problem_component(c jsonb, p_sources text[], p_depth int, INOUT p_actions text[], INOUT p_count int, OUT problem text)
LANGUAGE plpgsql AS $$
DECLARE t text := c->>'type'; x jsonb; sub record; kids jsonb; src text;
  known constant text[] := ARRAY['column', 'row', 'card', 'heading', 'text', 'badge', 'table', 'list', 'cards', 'map', 'steps', 'stat', 'form', 'button'];
BEGIN
  problem := NULL;
  p_count := p_count + 1;
  IF p_count > 300 THEN problem := 'more than 300 components'; RETURN; END IF;
  IF p_depth > 12 THEN problem := 'components nested more than 12 deep'; RETURN; END IF;
  IF jsonb_typeof(c) <> 'object' THEN problem := 'a component is an object {type, …}'; RETURN; END IF;
  IF t IS NULL OR NOT t = ANY (known) THEN
    problem := format('unknown component type %s (use %s)', coalesce(quote_literal(t), 'null'), array_to_string(known, ', ')); RETURN;
  END IF;
  -- text props are shown as text, never as markup; only these keys carry behavior
  IF t IN ('heading', 'text', 'badge') AND jsonb_typeof(c->'text') IS DISTINCT FROM 'string' THEN
    problem := format('%s needs text', t); RETURN;
  END IF;
  IF t IN ('table', 'list', 'cards', 'map', 'steps', 'stat') THEN
    src := c->>'rows';
    IF src IS NULL OR NOT src = ANY (p_sources) THEN
      problem := format('%s shows rows from a data source: rows = one of %s, not %s', t, coalesce(nullif(array_to_string(p_sources, ', '), ''), '(no data sources)'), coalesce(quote_literal(src), 'null')); RETURN;
    END IF;
    IF t = 'table' AND (jsonb_typeof(c->'columns') IS DISTINCT FROM 'array' OR jsonb_array_length(c->'columns') = 0
                        OR EXISTS (SELECT 1 FROM jsonb_array_elements(c->'columns') k WHERE jsonb_typeof(k->'field') IS DISTINCT FROM 'string')) THEN
      problem := 'table needs columns: [{field, label?}]'; RETURN;
    END IF;
    IF t = 'list' AND jsonb_typeof(c->'title') IS DISTINCT FROM 'string' THEN problem := 'list needs title (the field to show)'; RETURN; END IF;
    IF t = 'cards' AND jsonb_typeof(c->'title') IS DISTINCT FROM 'string' THEN problem := 'cards needs title (the field to show)'; RETURN; END IF;
    IF t = 'cards' AND c ? 'fields' AND (jsonb_typeof(c->'fields') <> 'array'
         OR EXISTS (SELECT 1 FROM jsonb_array_elements(c->'fields') k WHERE jsonb_typeof(k->'field') IS DISTINCT FROM 'string')) THEN
      problem := 'cards fields: [{field, label?}]'; RETURN;
    END IF;
    -- a status stepper: the row's field moves through the listed values (alone, or on each card)
    IF (t = 'steps' OR (t = 'cards' AND c ? 'steps')) AND (
         jsonb_typeof(CASE WHEN t = 'steps' THEN c ELSE c->'steps' END->'field') IS DISTINCT FROM 'string'
         OR jsonb_typeof(CASE WHEN t = 'steps' THEN c ELSE c->'steps' END->'steps') IS DISTINCT FROM 'array'
         OR jsonb_array_length(CASE WHEN t = 'steps' THEN c ELSE c->'steps' END->'steps') NOT BETWEEN 2 AND 12) THEN
      problem := format('%s: steps is {field, steps: [2 to 12 values in order]}', t); RETURN;
    END IF;
    IF t = 'map' AND EXISTS (SELECT 1 FROM unnest(ARRAY['lat', 'lng', 'label', 'color']) f WHERE c ? f AND jsonb_typeof(c->f) <> 'string') THEN
      problem := 'map: lat, lng, label and color name fields of the rows (lat and lng by default)'; RETURN;
    END IF;
    IF t = 'map' AND c ? 'also' AND (jsonb_typeof(c->'also') <> 'array'
         OR EXISTS (SELECT 1 FROM jsonb_array_elements(c->'also') k WHERE NOT (k->>'rows') = ANY (p_sources))) THEN
      problem := format('map also: more layers [{rows, lat?, lng?, label?, color?}] from data sources (%s)', array_to_string(p_sources, ', ')); RETURN;
    END IF;
    IF t = 'stat' AND coalesce(c->>'agg', 'count') NOT IN ('count', 'sum', 'avg', 'min', 'max') THEN problem := 'stat agg is count, sum, avg, min or max'; RETURN; END IF;
    IF t = 'stat' AND coalesce(c->>'agg', 'count') <> 'count' AND c->>'field' IS NULL THEN problem := format('stat %s needs field', c->>'agg'); RETURN; END IF;
    FOR x IN SELECT * FROM jsonb_array_elements(coalesce(c->'row_actions', '[]')) LOOP
      SELECT * INTO sub FROM agentsql.surface_problem_call(x, p_sources, p_actions);
      p_actions := sub.p_actions;
      IF sub.problem IS NOT NULL THEN problem := sub.problem; RETURN; END IF;
    END LOOP;
  END IF;
  IF t IN ('form', 'button') THEN
    IF t = 'button' AND jsonb_typeof(c->'label') IS DISTINCT FROM 'string' THEN problem := 'button needs label'; RETURN; END IF;
    IF t = 'form' AND c ? 'fields' AND (jsonb_typeof(c->'fields') <> 'array'
         OR EXISTS (SELECT 1 FROM jsonb_array_elements(c->'fields') f WHERE jsonb_typeof(f->'name') IS DISTINCT FROM 'string'
                                                                    OR coalesce(f->>'input', 'text') NOT IN ('text', 'textarea', 'number', 'checkbox', 'date', 'select'))) THEN
      problem := 'form fields: [{name, label?, input?: text|textarea|number|checkbox|date|select, options?}]'; RETURN;
    END IF;
    SELECT * INTO sub FROM agentsql.surface_problem_call(c, p_sources, p_actions);
    p_actions := sub.p_actions;
    IF sub.problem IS NOT NULL THEN problem := sub.problem; RETURN; END IF;
  END IF;
  IF t IN ('column', 'row', 'card') THEN
    kids := coalesce(c->'children', '[]');
    IF jsonb_typeof(kids) <> 'array' THEN problem := format('%s children is a list of components', t); RETURN; END IF;
    FOR x IN SELECT * FROM jsonb_array_elements(kids) LOOP
      SELECT * INTO sub FROM agentsql.surface_problem_component(x, p_sources, p_depth + 1, p_actions, p_count);
      p_actions := sub.p_actions; p_count := sub.p_count;
      IF sub.problem IS NOT NULL THEN problem := sub.problem; RETURN; END IF;
    END LOOP;
  END IF;
END $$;

-- An action call {action, label?, args?, refresh?, confirm?} in a button, form or row action.
CREATE OR REPLACE FUNCTION agentsql.surface_problem_call(c jsonb, p_sources text[], INOUT p_actions text[], OUT problem text)
LANGUAGE plpgsql AS $$
DECLARE a text := c->>'action'; tl agentsql.tools; k text; v jsonb;
BEGIN
  problem := NULL;
  SELECT * INTO tl FROM agentsql.tools x WHERE x.tenant_id = agentsql.tenant() AND x.name = a AND x.is_current;
  IF tl.name IS NULL THEN problem := format('no action %s', coalesce(quote_literal(a), '(none given)')); RETURN; END IF;
  IF tl.entity IS NULL AND NOT tl.app THEN problem := format('%s is not an action (a tool bound to an entity) or a connector (a tool marked app)', a); RETURN; END IF;
  IF c ? 'args' THEN
    IF jsonb_typeof(c->'args') <> 'object' THEN problem := format('%s: args is an object', a); RETURN; END IF;
    FOR k, v IN SELECT * FROM jsonb_each(c->'args') LOOP
      IF NOT (tl.params_schema->'properties') ? k THEN problem := format('%s has no parameter %s', a, k); RETURN; END IF;
      IF jsonb_typeof(v) NOT IN ('string', 'number', 'boolean', 'null') THEN problem := format('%s: %s is a value, "$row.<field>", or "$here.lat" / "$here.lng" (where the viewer is)', a, k); RETURN; END IF;
    END LOOP;
  END IF;
  IF c ? 'refresh' AND (jsonb_typeof(c->'refresh') <> 'array'
       OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(c->'refresh') r WHERE NOT r = ANY (p_sources))) THEN
    problem := format('%s: refresh lists data sources (%s)', a, array_to_string(p_sources, ', ')); RETURN;
  END IF;
  -- show_if (row actions): only on rows in these states, {field: value or [values]}
  IF c ? 'show_if' AND (jsonb_typeof(c->'show_if') <> 'object' OR EXISTS (SELECT 1 FROM jsonb_each(c->'show_if') e
       WHERE NOT (jsonb_typeof(e.value) IN ('string', 'number', 'boolean') OR (jsonb_typeof(e.value) = 'array'
                  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(e.value) x WHERE jsonb_typeof(x) NOT IN ('string', 'number', 'boolean')))))) THEN
    problem := format('%s: show_if is {field: value or [values]}: the rows the action shows on', a); RETURN;
  END IF;
  IF NOT a = ANY (p_actions) THEN p_actions := p_actions || a; END IF;
  -- then: what to call with the result ("$result.<path>" args)
  IF c ? 'then' THEN
    IF jsonb_typeof(c->'then') <> 'object' THEN problem := format('%s: then is {action, args}', a); RETURN; END IF;
    SELECT x.p_actions, x.problem INTO p_actions, problem FROM agentsql.surface_problem_call((c->'then') - 'label' - 'refresh' - 'confirm' - 'then', p_sources, p_actions) x;
  END IF;
END $$;

-- Check a spec. Returns {problem} or {actions, title}.
CREATE OR REPLACE FUNCTION agentsql.check_surface_spec(p_spec jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE src text; d jsonb; sources text[] := '{}'; acts text[] := '{}'; r record; tl agentsql.tools; k text;
BEGIN
  IF jsonb_typeof(p_spec) <> 'object' THEN RETURN jsonb_build_object('problem', 'the spec is an object {title, data, root}'); END IF;
  IF length(p_spec::text) > 65536 THEN RETURN jsonb_build_object('problem', 'the spec is larger than 64 KB'); END IF;
  SELECT string_agg(x, ', ') INTO k FROM jsonb_object_keys(p_spec) x WHERE x NOT IN ('title', 'data', 'root', 'version');
  IF k IS NOT NULL THEN RETURN jsonb_build_object('problem', format('unknown spec key(s): %s (use title, data, root)', k)); END IF;
  IF jsonb_typeof(p_spec->'data') IS NOT NULL AND jsonb_typeof(p_spec->'data') <> 'object' THEN
    RETURN jsonb_build_object('problem', 'data is an object {source: {action, args?}}');
  END IF;
  -- data sources: read actions
  FOR src, d IN SELECT * FROM jsonb_each(coalesce(p_spec->'data', '{}')) LOOP
    IF src !~ '^[a-z_][a-z0-9_]{0,62}$' THEN RETURN jsonb_build_object('problem', format('data source name %s: lower-case letters, digits and _', quote_literal(src))); END IF;
    SELECT * INTO tl FROM agentsql.tools x WHERE x.tenant_id = agentsql.tenant() AND x.name = d->>'action' AND x.is_current;
    IF tl.name IS NULL THEN RETURN jsonb_build_object('problem', format('data source %s: no action %s', src, coalesce(quote_literal(d->>'action'), '(none given)'))); END IF;
    IF (tl.entity IS NULL AND NOT tl.app) OR tl.side_effect <> 'read' THEN
      RETURN jsonb_build_object('problem', format('data source %s: %s must be a read action (a get or list action, a read tool bound to an entity, or a read connector)', src, tl.name));
    END IF;
    IF d ? 'args' AND (jsonb_typeof(d->'args') <> 'object'
         OR EXISTS (SELECT 1 FROM jsonb_each(d->'args') e WHERE NOT (tl.params_schema->'properties') ? e.key OR jsonb_typeof(e.value) NOT IN ('string', 'number', 'boolean', 'null'))) THEN
      RETURN jsonb_build_object('problem', format('data source %s: args are values for %s''s parameters', src, tl.name));
    END IF;
    IF d ? 'every' AND (jsonb_typeof(d->'every') <> 'number' OR (d->>'every')::numeric < 2) THEN
      RETURN jsonb_build_object('problem', format('data source %s: every is how often to reload it, in seconds (2 or more)', src));
    END IF;
    sources := sources || src;
    IF NOT tl.name = ANY (acts) THEN acts := acts || tl.name; END IF;
  END LOOP;
  IF p_spec->'root' IS NULL THEN RETURN jsonb_build_object('problem', 'root: the top component'); END IF;
  SELECT * INTO r FROM agentsql.surface_problem_component(p_spec->'root', sources, 1, acts, 0);
  IF r.problem IS NOT NULL THEN RETURN jsonb_build_object('problem', r.problem); END IF;
  RETURN jsonb_build_object('actions', to_jsonb(r.p_actions), 'title', coalesce(p_spec->>'title', ''));
END $$;

-- ---------------------------------------------------------------- versions
-- Save a new version. It becomes current, unless the surface is pinned or options.draft is true: then
-- it waits as a draft until accepted (accept_surface). Returns {version, status}.
CREATE OR REPLACE FUNCTION agentsql.create_surface(name text, spec jsonb, description text, options jsonb DEFAULT '{}')
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE t text := agentsql.tenant(); nm text := agentsql.app_ident(create_surface.name, 'a surface name');
  chk jsonb := agentsql.check_surface_spec(spec); cur agentsql.surfaces; v int; st text; bad text;
  building text := CASE WHEN agentsql.trusted() AND coalesce(current_setting('agentsql.principal', true), '') = ''
                        THEN nullif(current_setting('agentsql.building_tool_for', true), '') END;
BEGIN
  SELECT string_agg(k, ', ') INTO bad FROM jsonb_object_keys(coalesce(options, '{}')) k WHERE k NOT IN ('draft');
  IF bad IS NOT NULL THEN PERFORM agentsql.raise('AS105', format('unknown surface option(s): %s. Valid options: draft', bad)); END IF;
  IF chk ? 'problem' THEN PERFORM agentsql.raise('AS116', format('surface %s: %s', nm, chk->>'problem')); END IF;
  IF coalesce(btrim(description), '') = '' THEN PERFORM agentsql.raise('AS110', format('surface %s needs a description', nm)); END IF;
  SELECT * INTO cur FROM agentsql.surfaces x WHERE x.tenant_id = t AND x.name = nm AND x.is_current;
  st := CASE WHEN cur.name IS NOT NULL AND (cur.pinned OR coalesce((options->>'draft')::boolean, false)) THEN 'draft' ELSE 'current' END;
  SELECT coalesce(max(x.version), 0) + 1 INTO v FROM agentsql.surfaces x WHERE x.tenant_id = t AND x.name = nm;
  IF st = 'current' THEN
    UPDATE agentsql.surfaces x SET is_current = false, status = 'old' WHERE x.tenant_id = t AND x.name = nm AND x.is_current;
  END IF;
  INSERT INTO agentsql.surfaces (name, version, title, description, spec, actions, status, pinned, intent, is_current, owner, made_by_agent, made_in_run)
  VALUES (nm, v, coalesce(nullif(chk->>'title', ''), nm), btrim(description), spec, ARRAY(SELECT jsonb_array_elements_text(chk->'actions')),
          st, false, CASE WHEN building IS NOT NULL THEN nullif(current_setting('agentsql.building_for', true), '') END, st = 'current',
          CASE WHEN building IS NOT NULL THEN 'agent:' || building END, building,
          CASE WHEN building IS NOT NULL THEN nullif(current_setting('agentsql.building_tool_run', true), '')::uuid END);
  RETURN jsonb_build_object('name', nm, 'version', v, 'status', st, 'pinned', coalesce(cur.pinned, false));
END $$;

-- Make a version current (a draft, or an older one: rolling back). The pin stays as it was.
CREATE OR REPLACE FUNCTION agentsql.accept_surface(name text, version int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text := agentsql.tenant(); pin boolean; chk jsonb; s agentsql.surfaces;
BEGIN
  SELECT * INTO s FROM agentsql.surfaces x WHERE x.tenant_id = t AND x.name = accept_surface.name AND x.version = accept_surface.version;
  IF s.name IS NULL THEN PERFORM agentsql.raise('AS101', format('no surface %s version %s', accept_surface.name, accept_surface.version)); END IF;
  -- what it calls may have changed since it was saved
  chk := agentsql.check_surface_spec(s.spec);
  IF chk ? 'problem' THEN PERFORM agentsql.raise('AS116', format('surface %s version %s no longer works: %s', s.name, s.version, chk->>'problem')); END IF;
  SELECT x.pinned INTO pin FROM agentsql.surfaces x WHERE x.tenant_id = t AND x.name = s.name AND x.is_current;
  UPDATE agentsql.surfaces x SET is_current = false, status = 'old', pinned = false WHERE x.tenant_id = t AND x.name = s.name AND x.is_current AND x.version <> s.version;
  UPDATE agentsql.surfaces x SET is_current = true, status = 'current', pinned = coalesce(pin, false)
  WHERE x.tenant_id = t AND x.name = s.name AND x.version = s.version;
END $$;

-- Pin: the current version (or the given one, made current) stays until someone accepts another.
CREATE OR REPLACE FUNCTION agentsql.pin_surface(name text, version int DEFAULT NULL) RETURNS int LANGUAGE plpgsql AS $$
DECLARE t text := agentsql.tenant(); v int := pin_surface.version;
BEGIN
  IF v IS NOT NULL THEN PERFORM agentsql.accept_surface(pin_surface.name, v); END IF;
  UPDATE agentsql.surfaces x SET pinned = true WHERE x.tenant_id = t AND x.name = pin_surface.name AND x.is_current RETURNING x.version INTO v;
  IF v IS NULL THEN PERFORM agentsql.raise('AS101', format('no surface %s', pin_surface.name)); END IF;
  RETURN v;
END $$;

CREATE OR REPLACE FUNCTION agentsql.unpin_surface(name text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE agentsql.surfaces x SET pinned = false WHERE x.tenant_id = agentsql.tenant() AND x.name = unpin_surface.name AND x.is_current;
  IF NOT FOUND THEN PERFORM agentsql.raise('AS101', format('no surface %s', unpin_surface.name)); END IF;
END $$;

-- A surface for viewing: the current version, or the one asked for. Needs VIEW when grants are enforced.
CREATE OR REPLACE FUNCTION agentsql.get_surface(name text, version int DEFAULT NULL) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE s agentsql.surfaces;
BEGIN
  PERFORM agentsql.require('surface', get_surface.name, 'VIEW');
  SELECT * INTO s FROM agentsql.surfaces x WHERE x.tenant_id = agentsql.tenant() AND x.name = get_surface.name
    AND (CASE WHEN get_surface.version IS NULL THEN x.is_current ELSE x.version = get_surface.version END);
  IF s.name IS NULL THEN PERFORM agentsql.raise('AS101', format('no surface %s', get_surface.name)); END IF;
  RETURN jsonb_build_object('name', s.name, 'version', s.version, 'title', s.title, 'description', s.description, 'spec', s.spec,
    'actions', to_jsonb(s.actions), 'status', s.status, 'pinned', s.pinned, 'intent', s.intent, 'owner', s.owner,
    'made_by_agent', s.made_by_agent, 'created_at', s.created_at,
    -- the parameters of what it calls, so a form can show fields for them
    'params', (SELECT coalesce(jsonb_object_agg(t.name, t.params_schema), '{}') FROM agentsql.tools t
               WHERE t.tenant_id = s.tenant_id AND t.is_current AND t.name = ANY (s.actions)),
    'drafts', (SELECT coalesce(jsonb_agg(x.version ORDER BY x.version), '[]') FROM agentsql.surfaces x
               WHERE x.tenant_id = s.tenant_id AND x.name = s.name AND x.status = 'draft'));
END $$;

-- ---------------------------------------------------------------- calling actions with no model
-- A surface's actions are called through runs of the tenant's "apps" agent, which has agent option
-- direct: its executor runs the one tool its input names ({"call": {"tool", "args"}}) and answers with
-- the result, with no model. The gate lets a direct agent call any tool bound to an entity, and only
-- with its caller's rights: the caller needs EXECUTE on the tool when grants are enforced, as if they
-- had called it themselves.

-- The direct agent for surfaces, made the first time it is needed.
CREATE OR REPLACE FUNCTION agentsql.surface_agent() RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM agentsql.models m WHERE m.tenant_id = agentsql.tenant() AND m.name = 'direct') THEN
    PERFORM agentsql.create_model('direct', 'direct', '{"note": "no model: runs of direct agents call one tool"}');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM agentsql.agents a WHERE a.tenant_id = agentsql.tenant() AND a.name = 'apps') THEN
    PERFORM agentsql.create_agent('apps', 'direct', 'Calls the actions screens and automations ask for. No model.', '{}', NULL,
                                  '{"direct": true, "max_steps": 4, "memory_mode": "off", "review_for_reuse": false}');
  END IF;
  RETURN 'apps';
END $$;

-- Start a direct call of one action from a surface. The action must be one the surface names (data
-- source, button, form or row action). Returns the run id; an executor runs it.
DROP FUNCTION IF EXISTS agentsql.call_surface_action(text, text, jsonb, int);
CREATE OR REPLACE FUNCTION agentsql.call_surface_action(p_surface text, p_action text, p_args jsonb DEFAULT '{}', p_version int DEFAULT NULL, p_then jsonb DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE s jsonb := agentsql.get_surface(p_surface, p_version);
BEGIN
  IF NOT (s->'actions') ? p_action THEN
    PERFORM agentsql.raise('AS117', format('surface %s doesn''t call %s', p_surface, p_action));
  END IF;
  -- what to call with the result: also one of the surface's own actions, so it adds no rights
  IF p_then IS NOT NULL THEN
    PERFORM agentsql.check_then(format('surface %s', p_surface), p_then);
    IF NOT (s->'actions') ? (p_then->>'action') THEN PERFORM agentsql.raise('AS117', format('surface %s doesn''t call %s', p_surface, p_then->>'action')); END IF;
  END IF;
  RETURN agentsql.run_agent(agentsql.surface_agent(), jsonb_build_object('call', jsonb_strip_nulls(jsonb_build_object('tool', p_action, 'args', coalesce(p_args, '{}'), 'then', p_then))),
                            jsonb_build_object('memory', 'off', 'tags', jsonb_build_object('surface', p_surface, 'surface_version', s->'version')));
END $$;

-- ---------------------------------------------------------------- agents defining surfaces (build_apps)
CREATE OR REPLACE FUNCTION agentsql.make_defined_surface(r agentsql.runs, a agentsql.agents, p_args jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE err text; out jsonb; prev text := current_setting('agentsql.tenant_id', true); nm text := p_args->>'name'; other_owner text;
BEGIN
  PERFORM agentsql.require_unasserted('make_defined_surface');   -- executor-only
  IF coalesce((a.options->>'build_apps')::boolean, false) IS NOT TRUE THEN
    PERFORM agentsql.raise('AS103', format('agent %s can''t define apps (agent option build_apps is off)', a.name));
  END IF;
  err := agentsql.gate_privilege_error(r, jsonb_populate_record(NULL::agentsql.steps,
           jsonb_build_object('run_id', r.run_id, 'kind', 'tool', 'tool_name', 'define_surface', 'args', p_args)));
  IF err IS NOT NULL THEN PERFORM agentsql.raise('AS450', 'permission denied: ' || err); END IF;
  SELECT x.owner INTO other_owner FROM agentsql.surfaces x WHERE x.tenant_id = r.tenant_id AND x.name = nm ORDER BY x.version DESC LIMIT 1;
  IF FOUND AND NOT agentsql.may_change_made(other_owner, 'agent:' || a.name, r.run_id) THEN
    PERFORM agentsql.raise('AS103', format('a surface named %s already exists and isn''t one you defined; choose another name', nm));
  END IF;
  PERFORM agentsql.making_as(r, a, true, prev);
  PERFORM set_config('agentsql.building_for', left(memory.goal_text(r.input), 1000), true);
  BEGIN
    out := agentsql.create_surface(nm, p_args->'spec', p_args->>'description', '{}');
  EXCEPTION WHEN OTHERS THEN
    PERFORM agentsql.making_as(r, a, false, prev);
    PERFORM set_config('agentsql.building_for', '', true);
    RAISE;
  END;
  PERFORM agentsql.making_as(r, a, false, prev);
  PERFORM set_config('agentsql.building_for', '', true);
  IF out->>'status' IS DISTINCT FROM 'unchanged' THEN
    PERFORM agentsql.post_to_feed(r, a, 'surface', nm, (out->>'version')::int, p_args->>'description');
  END IF;
  RETURN out;
END $$;

CREATE OR REPLACE FUNCTION agentsql.exec_define_surface(p_run uuid, executor text, p_args jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; a agentsql.agents;
BEGIN
  PERFORM agentsql.require_unasserted('exec_define_surface');   -- executor-only
  r := agentsql.fence(p_run, executor);
  SELECT * INTO a FROM agentsql.agents WHERE tenant_id = r.tenant_id AND name = r.agent_name AND version = r.agent_version;
  RETURN agentsql.make_defined_surface(r, a, p_args);
END $$;
