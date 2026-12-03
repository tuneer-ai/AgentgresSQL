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
  known constant text[] := ARRAY['column', 'row', 'card', 'grid', 'tabs', 'heading', 'text', 'badge', 'divider', 'image', 'link', 'input',
                                 'table', 'list', 'cards', 'kanban', 'detail', 'chart', 'map', 'steps', 'stat', 'form', 'button', 'board'];
  pages text[] := coalesce(string_to_array(nullif(current_setting('agentsql.surface_pages', true), ''), ','), '{}');
BEGIN
  problem := NULL;
  p_count := p_count + 1;
  IF p_count > 300 THEN problem := 'more than 300 components'; RETURN; END IF;
  IF p_depth > 12 THEN problem := 'components nested more than 12 deep'; RETURN; END IF;
  IF jsonb_typeof(c) <> 'object' THEN
    problem := format('%s is not a component: a component is an object {type, …}%s', left(c::text, 60),
                      CASE WHEN jsonb_typeof(c) = 'string' THEN ' (to show a record''s fields as squares you can click, use a board: {type: "board", rows, cells: ["b1", "b2", …], click})' ELSE '' END);
    RETURN;
  END IF;
  IF t IS NULL OR NOT t = ANY (known) THEN
    problem := format('unknown component type %s (use %s)', coalesce(quote_literal(t), 'null'), array_to_string(known, ', ')); RETURN;
  END IF;
  -- text props are shown as text, never as markup; only these keys carry behavior
  IF t IN ('heading', 'text', 'badge') AND jsonb_typeof(c->'text') IS DISTINCT FROM 'string' THEN
    problem := format('%s needs text', t); RETURN;
  END IF;
  -- props every component may have: how it looks, from fixed choices (no CSS, no markup)
  IF c ? 'tone' AND c->>'tone' NOT IN ('default', 'muted', 'accent', 'good', 'warn', 'bad', 'info') THEN problem := format('%s: tone is default, muted, accent, good, warn, bad or info', t); RETURN; END IF;
  IF c ? 'size' AND c->>'size' NOT IN ('sm', 'md', 'lg', 'xl') THEN problem := format('%s: size is sm, md, lg or xl', t); RETURN; END IF;
  IF c ? 'align' AND c->>'align' NOT IN ('start', 'center', 'end', 'stretch', 'between') THEN problem := format('%s: align is start, center, end, stretch or between', t); RETURN; END IF;
  IF c ? 'variant' AND c->>'variant' NOT IN ('plain', 'outline', 'filled', 'elevated') THEN problem := format('%s: variant is plain, outline, filled or elevated', t); RETURN; END IF;
  IF c ? 'width' AND c->>'width' NOT IN ('auto', 'full', 'half', 'third', 'quarter', 'narrow') THEN problem := format('%s: width is auto, full, half, third, quarter or narrow', t); RETURN; END IF;
  IF c ? 'gap' AND c->>'gap' NOT IN ('none', 'sm', 'md', 'lg') THEN problem := format('%s: gap is none, sm, md or lg', t); RETURN; END IF;
  IF c ? 'row_open' AND NOT coalesce(c->'row_open'->>'page', c->>'row_open', '') = ANY (pages) THEN
    problem := format('%s: row_open is a page (or {page, args}) of this app (%s)', t, coalesce(nullif(array_to_string(pages, ', '), ''), 'it has no pages')); RETURN;
  END IF;
  IF t = 'link' THEN
    IF jsonb_typeof(c->'label') IS DISTINCT FROM 'string' THEN problem := 'link needs label'; RETURN; END IF;
    IF NOT coalesce(c->>'open', '') = ANY (pages) THEN problem := format('link: open is a page (%s)', coalesce(nullif(array_to_string(pages, ', '), ''), 'this app has no pages')); RETURN; END IF;
  END IF;
  IF t = 'image' AND NOT (coalesce(c->>'src', '') ~ '^https://[^\s"<>]+$' OR (c ? 'rows' AND jsonb_typeof(c->'field') = 'string')) THEN
    problem := 'image: src is an https:// address, or rows + field (a field holding one)'; RETURN;
  END IF;
  IF t = 'input' THEN
    IF coalesce(c->>'name', '') !~ '^[a-z_][a-z0-9_]{0,62}$' THEN problem := 'input needs name (lower-case): screens use it as "$input.<name>" in data source args'; RETURN; END IF;
    IF coalesce(c->>'input', 'text') NOT IN ('text', 'search', 'number', 'date', 'select', 'checkbox') THEN problem := 'input: input is text, search, number, date, select or checkbox'; RETURN; END IF;
    IF c->>'input' = 'select' AND jsonb_typeof(c->'options') IS DISTINCT FROM 'array' THEN problem := 'input select needs options'; RETURN; END IF;
  END IF;
  IF t = 'grid' AND (c ? 'columns') AND (jsonb_typeof(c->'columns') <> 'number' OR (c->>'columns')::numeric NOT BETWEEN 1 AND 6) THEN problem := 'grid: columns is 1 to 6'; RETURN; END IF;
  IF t = 'tabs' AND (jsonb_typeof(c->'tabs') IS DISTINCT FROM 'array' OR jsonb_array_length(c->'tabs') = 0
                     OR EXISTS (SELECT 1 FROM jsonb_array_elements(c->'tabs') k WHERE jsonb_typeof(k->'label') IS DISTINCT FROM 'string')) THEN
    problem := 'tabs: tabs = [{label, children}]'; RETURN;
  END IF;
  IF t IN ('table', 'list', 'cards', 'kanban', 'detail', 'chart', 'map', 'steps', 'stat', 'board') OR (t = 'image' AND c ? 'rows') THEN
    src := c->>'rows';
    IF src IS NULL OR NOT src = ANY (p_sources) THEN
      problem := format('%s shows rows from a data source: rows = one of %s, not %s', t, coalesce(nullif(array_to_string(p_sources, ', '), ''), '(no data sources)'), coalesce(quote_literal(src), 'null')); RETURN;
    END IF;
    IF t = 'table' AND (jsonb_typeof(c->'columns') IS DISTINCT FROM 'array' OR jsonb_array_length(c->'columns') = 0
                        OR EXISTS (SELECT 1 FROM jsonb_array_elements(c->'columns') k WHERE jsonb_typeof(k->'field') IS DISTINCT FROM 'string')) THEN
      problem := 'table needs columns: [{field, label?}]'; RETURN;
    END IF;
    IF t = 'list' AND jsonb_typeof(c->'title') IS DISTINCT FROM 'string' THEN problem := 'list needs title (the field to show)'; RETURN; END IF;
    IF t IN ('cards', 'kanban') AND jsonb_typeof(c->'title') IS DISTINCT FROM 'string' THEN problem := format('%s needs title (the field to show)', t); RETURN; END IF;
    IF t = 'kanban' AND (jsonb_typeof(c->'group') IS DISTINCT FROM 'string' OR jsonb_typeof(c->'columns') IS DISTINCT FROM 'array' OR jsonb_array_length(c->'columns') NOT BETWEEN 1 AND 12) THEN
      problem := 'kanban: group (the field) and columns (1 to 12 of its values, in order)'; RETURN;
    END IF;
    IF t = 'kanban' AND c ? 'move' THEN
      SELECT * INTO sub FROM agentsql.surface_problem_call(c->'move', p_sources, p_actions);
      p_actions := sub.p_actions;
      IF sub.problem IS NOT NULL THEN problem := 'kanban move: ' || sub.problem; RETURN; END IF;
    END IF;
    IF t = 'chart' AND (jsonb_typeof(c->'x') IS DISTINCT FROM 'string' OR jsonb_typeof(c->'y') NOT IN ('string', 'array')
                        OR coalesce(c->>'kind', 'bar') NOT IN ('bar', 'line', 'area', 'pie')) THEN
      problem := 'chart: x (a field), y (a field or fields), kind: bar, line, area or pie'; RETURN;
    END IF;
    IF t IN ('detail', 'cards', 'kanban') AND c ? 'fields' AND (jsonb_typeof(c->'fields') <> 'array'
         OR EXISTS (SELECT 1 FROM jsonb_array_elements(c->'fields') k WHERE jsonb_typeof(k->'field') IS DISTINCT FROM 'string')) THEN
      problem := format('%s fields: [{field, label?, format?}]', t); RETURN;
    END IF;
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
    -- a board: squares in a grid, either a record's fields (cells) or one square per row; clicking calls click
    IF t = 'board' THEN
      IF c ? 'columns' AND (jsonb_typeof(c->'columns') <> 'number' OR (c->>'columns')::numeric NOT BETWEEN 1 AND 24) THEN problem := 'board: columns is 1 to 24'; RETURN; END IF;
      IF c ? 'cells' AND (jsonb_typeof(c->'cells') <> 'array' OR jsonb_array_length(c->'cells') NOT BETWEEN 1 AND 400
                          OR EXISTS (SELECT 1 FROM jsonb_array_elements(c->'cells') k WHERE jsonb_typeof(k) <> 'string')) THEN
        problem := 'board: cells lists the fields of the row to show as squares, e.g. ["b1", "b2", …]'; RETURN;
      END IF;
      IF c ? 'click' THEN
        SELECT * INTO sub FROM agentsql.surface_problem_call(c->'click', p_sources, p_actions);
        p_actions := sub.p_actions;
        IF sub.problem IS NOT NULL THEN problem := 'board click: ' || sub.problem; RETURN; END IF;
      END IF;
    END IF;
    IF t = 'stat' AND coalesce(c->>'agg', 'count') NOT IN ('count', 'sum', 'avg', 'min', 'max') THEN problem := 'stat agg is count, sum, avg, min or max'; RETURN; END IF;
    IF t = 'stat' AND coalesce(c->>'agg', 'count') <> 'count' AND c->>'field' IS NULL THEN problem := format('stat %s needs field', c->>'agg'); RETURN; END IF;
    FOR x IN SELECT * FROM jsonb_array_elements(coalesce(c->'row_actions', '[]')) LOOP
      SELECT * INTO sub FROM agentsql.surface_problem_call(x, p_sources, p_actions);
      p_actions := sub.p_actions;
      IF sub.problem IS NOT NULL THEN problem := format('%s (rows %s) row action %s: %s', t, coalesce(c->>'rows', '?'), coalesce(quote_literal(x->>'label'), '(no label)'), sub.problem); RETURN; END IF;
    END LOOP;
  END IF;
  IF t IN ('form', 'button') THEN
    IF t = 'button' AND jsonb_typeof(c->'label') IS DISTINCT FROM 'string' THEN problem := 'button needs label'; RETURN; END IF;
    IF t = 'form' AND c ? 'fields' AND (jsonb_typeof(c->'fields') <> 'array'
         OR EXISTS (SELECT 1 FROM jsonb_array_elements(c->'fields') f WHERE jsonb_typeof(f->'name') IS DISTINCT FROM 'string'
                                                                    OR coalesce(f->>'input', 'text') NOT IN ('text', 'textarea', 'number', 'checkbox', 'date', 'select'))) THEN
      problem := 'form fields: [{name, label?, input?: text|textarea|number|checkbox|date|select, options?}]'; RETURN;
    END IF;
    IF NOT (t = 'button' AND NOT c ? 'action' AND c ? 'open') THEN
      SELECT * INTO sub FROM agentsql.surface_problem_call(c, p_sources, p_actions);
      p_actions := sub.p_actions;
      IF sub.problem IS NOT NULL THEN problem := format('%s %s: %s', t, coalesce(quote_literal(coalesce(c->>'label', c->>'title', c->>'submit')), ''), sub.problem); RETURN; END IF;
    END IF;
    IF c ? 'open' AND NOT (c->>'open') = ANY (pages) THEN problem := format('%s: open is a page (%s)', t, coalesce(nullif(array_to_string(pages, ', '), ''), 'this app has no pages')); RETURN; END IF;
  END IF;
  IF t = 'tabs' THEN
    kids := (SELECT coalesce(jsonb_agg(k), '[]') FROM jsonb_array_elements(c->'tabs') tb, jsonb_array_elements(coalesce(tb->'children', '[]')) k);
    FOR x IN SELECT * FROM jsonb_array_elements(kids) LOOP
      SELECT * INTO sub FROM agentsql.surface_problem_component(x, p_sources, p_depth + 1, p_actions, p_count);
      p_actions := sub.p_actions; p_count := sub.p_count;
      IF sub.problem IS NOT NULL THEN problem := sub.problem; RETURN; END IF;
    END LOOP;
  END IF;
  IF t IN ('column', 'row', 'card', 'grid') THEN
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
  pages text[] := coalesce(string_to_array(nullif(current_setting('agentsql.surface_pages', true), ''), ','), '{}');
BEGIN
  problem := NULL;
  -- open: go to a page of the app (alone, or after the action succeeds, with "$result.<field>" args)
  IF c ? 'open' AND NOT (c->>'open') = ANY (pages) THEN
    problem := format('open is a page (%s)', coalesce(nullif(array_to_string(pages, ', '), ''), 'this app has no pages')); RETURN;
  END IF;
  IF a IS NULL AND c ? 'open' THEN RETURN; END IF;
  SELECT * INTO tl FROM agentsql.tools x WHERE x.tenant_id = agentsql.tenant() AND x.name = a AND x.is_current;
  IF a IS NULL THEN problem := 'no action given: a call is {action: "<an action''s name>", args?} (or {open: "<page>"} to go to a page)'; RETURN; END IF;
  -- checking only the shape (validate_app with actions not defined yet): any name will do
  IF tl.name IS NULL AND current_setting('agentsql.surface_shape_only', true) = 'on' THEN
    IF NOT a = ANY (p_actions) THEN p_actions := p_actions || a; END IF;
    IF c ? 'args' AND jsonb_typeof(c->'args') <> 'object' THEN problem := format('%s: args is an object', a); END IF;
    RETURN;
  END IF;
  IF tl.name IS NULL THEN problem := format('no action %s (define it with define_action first)', quote_literal(a)); RETURN; END IF;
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

-- What models (and people) commonly write that means something clear, rewritten before the spec is checked:
-- a list of components where one is expected (a column of them); pages as a list ([{key, title, …}]);
-- a page's theme (the app's, when it has none); a description on the spec or a page (dropped: the surface
-- has its own); a component's "children" given as a single component.
CREATE OR REPLACE FUNCTION agentsql.normalize_surface_call(c jsonb) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE out jsonb := c; nested jsonb;
BEGIN
  IF jsonb_typeof(c) <> 'object' THEN RETURN c; END IF;
  nested := coalesce(c->'call', c->'on_click', c->'onClick', c->'do', c->'on_press');
  IF NOT c ? 'action' AND jsonb_typeof(nested) = 'object' THEN out := (out - 'call' - 'on_click' - 'onClick' - 'do' - 'on_press') || nested; END IF;
  IF jsonb_typeof(out->'action') = 'object' THEN
    nested := out->'action';
    out := (out - 'action') || (nested - 'name' - 'action' - 'tool') || jsonb_strip_nulls(jsonb_build_object('action', coalesce(nested->>'name', nested->>'action', nested->>'tool')));
  END IF;
  IF NOT out ? 'action' AND (out ? 'tool' OR out ? 'name') AND NOT out ? 'type' THEN out := (out - 'tool') || jsonb_build_object('action', coalesce(out->>'tool', out->>'name')); END IF;
  IF jsonb_typeof(out->'arguments') = 'object' AND NOT out ? 'args' THEN out := (out - 'arguments') || jsonb_build_object('args', out->'arguments'); END IF;
  IF jsonb_typeof(out->'params') = 'object' AND NOT out ? 'args' THEN out := (out - 'params') || jsonb_build_object('args', out->'params'); END IF;
  RETURN out;
END $$;

CREATE OR REPLACE FUNCTION agentsql.normalize_surface_component(c jsonb) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE out jsonb;
BEGIN
  IF jsonb_typeof(c) = 'array' THEN RETURN jsonb_build_object('type', 'column', 'children', (SELECT coalesce(jsonb_agg(agentsql.normalize_surface_component(x)), '[]') FROM jsonb_array_elements(c) x)); END IF;
  IF jsonb_typeof(c) <> 'object' THEN RETURN c; END IF;
  out := c;
  IF c ? 'children' THEN
    out := out || jsonb_build_object('children', (SELECT coalesce(jsonb_agg(agentsql.normalize_surface_component(x)), '[]')
      FROM jsonb_array_elements(CASE jsonb_typeof(c->'children') WHEN 'array' THEN c->'children' WHEN 'object' THEN jsonb_build_array(c->'children') ELSE '[]' END) x));
  END IF;
  -- a call written as {call|on_click|onClick|do: {...}}, or with action as an object {name|action, args}
  IF NOT out ? 'action' THEN
    out := (out - 'call' - 'on_click' - 'onClick' - 'do' - 'on_press') || CASE WHEN jsonb_typeof(coalesce(c->'call', c->'on_click', c->'onClick', c->'do', c->'on_press')) = 'object'
                                                                          THEN agentsql.normalize_surface_call(coalesce(c->'call', c->'on_click', c->'onClick', c->'do', c->'on_press')) ELSE '{}' END;
  END IF;
  IF jsonb_typeof(out->'action') = 'object' THEN out := (out - 'action') || agentsql.normalize_surface_call(out->'action'); END IF;
  IF jsonb_typeof(out->'row_actions') = 'array' THEN
    out := out || jsonb_build_object('row_actions', (SELECT jsonb_agg(agentsql.normalize_surface_call(x)) FROM jsonb_array_elements(out->'row_actions') x));
  END IF;
  IF jsonb_typeof(out->'move') = 'object' THEN out := out || jsonb_build_object('move', agentsql.normalize_surface_call(out->'move')); END IF;
  IF jsonb_typeof(out->'click') = 'object' THEN out := out || jsonb_build_object('click', agentsql.normalize_surface_call(out->'click')); END IF;
  IF jsonb_typeof(c->'tabs') = 'array' THEN
    out := out || jsonb_build_object('tabs', (SELECT coalesce(jsonb_agg(CASE WHEN t ? 'children' THEN t || jsonb_build_object('children',
      (SELECT coalesce(jsonb_agg(agentsql.normalize_surface_component(x)), '[]') FROM jsonb_array_elements(CASE jsonb_typeof(t->'children') WHEN 'array' THEN t->'children' ELSE jsonb_build_array(t->'children') END) x))
      ELSE t END), '[]') FROM jsonb_array_elements(c->'tabs') t));
  END IF;
  RETURN out;
END $$;

CREATE OR REPLACE FUNCTION agentsql.normalize_surface_spec(p jsonb) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE out jsonb := p; pages jsonb := '{}'; pg jsonb; k text; th jsonb; menu jsonb; e jsonb;
BEGIN
  IF jsonb_typeof(p) <> 'object' THEN RETURN p; END IF;
  out := out - 'description';
  IF out ? 'root' THEN out := out || jsonb_build_object('root', agentsql.normalize_surface_component(out->'root')); END IF;
  IF jsonb_typeof(out->'pages') = 'array' THEN
    FOR pg IN SELECT * FROM jsonb_array_elements(out->'pages') LOOP
      k := coalesce(pg->>'key', pg->>'name', pg->>'id', lower(regexp_replace(coalesce(pg->>'title', 'page'), '[^A-Za-z0-9]+', '_', 'g')));
      pages := pages || jsonb_build_object(k, pg - 'key' - 'name' - 'id');
    END LOOP;
    IF NOT out ? 'menu' THEN out := out || jsonb_build_object('menu', (SELECT jsonb_agg(x) FROM jsonb_object_keys(pages) x)); END IF;
    out := out || jsonb_build_object('pages', pages);
  END IF;
  IF jsonb_typeof(out->'pages') = 'object' THEN
    pages := '{}';
    FOR k, pg IN SELECT * FROM jsonb_each(out->'pages') LOOP
      IF jsonb_typeof(pg) = 'object' THEN
        IF pg ? 'theme' THEN th := coalesce(th, '{}') || CASE WHEN jsonb_typeof(pg->'theme') = 'object' THEN pg->'theme' ELSE '{}' END; END IF;
        pg := pg - 'theme' - 'description';
        IF pg ? 'root' THEN pg := pg || jsonb_build_object('root', agentsql.normalize_surface_component(pg->'root'));
        ELSIF pg ? 'children' OR pg ? 'components' THEN pg := (pg - 'children' - 'components') || jsonb_build_object('root', agentsql.normalize_surface_component(coalesce(pg->'children', pg->'components')));
        END IF;
      END IF;
      pages := pages || jsonb_build_object(k, pg);
    END LOOP;
    out := out || jsonb_build_object('pages', pages);
    IF th IS NOT NULL THEN out := out || jsonb_build_object('theme', th || coalesce(out->'theme', '{}')); END IF;
    -- a "menu" put among the pages is the app's menu, not a page
    IF jsonb_typeof(pages->'menu') = 'array' THEN
      out := jsonb_set(out, '{pages}', pages - 'menu');
      IF NOT out ? 'menu' THEN out := out || jsonb_build_object('menu', pages->'menu'); END IF;
      pages := pages - 'menu';
    END IF;
    -- the navigation is how the app looks, not what it does: entries name pages ("key", or {page|key|id|name}),
    -- and anything that isn't a page is left out rather than refused
    IF out ? 'menu' THEN
      menu := '[]';
      FOR e IN SELECT * FROM jsonb_array_elements(CASE WHEN jsonb_typeof(out->'menu') = 'array' THEN out->'menu' ELSE '[]' END) LOOP
        k := CASE jsonb_typeof(e) WHEN 'string' THEN e #>> '{}' WHEN 'object' THEN coalesce(e->>'page', e->>'key', e->>'id', e->>'name') END;
        IF k IS NOT NULL AND pages ? k AND NOT menu ? k THEN menu := menu || to_jsonb(k); END IF;
      END LOOP;
      out := out || jsonb_build_object('menu', menu);
      IF out->'menu' = '[]' THEN out := out - 'menu'; END IF;
    END IF;
    IF out ? 'home' AND NOT pages ? (out->>'home') THEN out := out - 'home'; END IF;
    IF out ? 'nav' AND coalesce(out->>'nav', '') NOT IN ('tabs', 'sidebar', 'bottom', 'none') THEN out := out - 'nav'; END IF;
  END IF;
  RETURN out;
END $$;

-- Data sources: {name: {action, args?, every?}}, each a read action. Adds them to p_sources and their
-- actions to p_actions; returns a problem or NULL.
CREATE OR REPLACE FUNCTION agentsql.surface_problem_data(p_data jsonb, p_where text, INOUT p_sources text[], INOUT p_actions text[], OUT problem text)
LANGUAGE plpgsql AS $$
DECLARE src text; d jsonb; tl agentsql.tools;
BEGIN
  problem := NULL;
  IF p_data IS NULL THEN RETURN; END IF;
  IF jsonb_typeof(p_data) <> 'object' THEN problem := p_where || 'data is an object {source: {action, args?}}'; RETURN; END IF;
  FOR src, d IN SELECT * FROM jsonb_each(p_data) LOOP
    IF src !~ '^[a-z_][a-z0-9_]{0,62}$' THEN problem := format('%sdata source name %s: lower-case letters, digits and _', p_where, quote_literal(src)); RETURN; END IF;
    IF src = ANY (p_sources) THEN problem := format('%sdata source %s is defined twice (the app''s data and a page''s)', p_where, src); RETURN; END IF;
    SELECT * INTO tl FROM agentsql.tools x WHERE x.tenant_id = agentsql.tenant() AND x.name = d->>'action' AND x.is_current;
    IF tl.name IS NULL AND d ? 'action' AND current_setting('agentsql.surface_shape_only', true) = 'on' THEN
      p_sources := p_sources || src;
      IF NOT (d->>'action') = ANY (p_actions) THEN p_actions := p_actions || (d->>'action'); END IF;
      CONTINUE;
    END IF;
    IF tl.name IS NULL THEN problem := format('%sdata source %s: no action %s', p_where, src, coalesce(quote_literal(d->>'action'), '(none given)')); RETURN; END IF;
    IF (tl.entity IS NULL AND NOT tl.app) OR tl.side_effect <> 'read' THEN
      problem := format('%sdata source %s: %s must be a read action (a get or list action, a read tool bound to an entity, or a read connector)', p_where, src, tl.name); RETURN;
    END IF;
    -- args: values, or "$param.<name>" (the page's) and "$input.<name>" (an input on the screen)
    IF d ? 'args' AND (jsonb_typeof(d->'args') <> 'object'
         OR EXISTS (SELECT 1 FROM jsonb_each(d->'args') e WHERE NOT (tl.params_schema->'properties') ? e.key OR jsonb_typeof(e.value) NOT IN ('string', 'number', 'boolean', 'null'))) THEN
      problem := format('%sdata source %s: args are values for %s''s parameters', p_where, src, tl.name); RETURN;
    END IF;
    IF d ? 'every' AND (jsonb_typeof(d->'every') <> 'number' OR (d->>'every')::numeric < 2) THEN
      problem := format('%sdata source %s: every is how often to reload it, in seconds (2 or more)', p_where, src); RETURN;
    END IF;
    p_sources := p_sources || src;
    IF NOT tl.name = ANY (p_actions) THEN p_actions := p_actions || tl.name; END IF;
  END LOOP;
END $$;

-- A theme: how the app looks, from fixed choices.
CREATE OR REPLACE FUNCTION agentsql.surface_problem_theme(p jsonb) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE k text; v jsonb;
BEGIN
  IF p IS NULL THEN RETURN NULL; END IF;
  IF jsonb_typeof(p) <> 'object' THEN RETURN 'theme is an object'; END IF;
  FOR k, v IN SELECT * FROM jsonb_each(p) LOOP
    IF k IN ('accent', 'background', 'surface', 'text', 'muted', 'border') THEN
      IF jsonb_typeof(v) <> 'string' OR v #>> '{}' !~ '^#[0-9a-fA-F]{6}$' THEN RETURN format('theme %s is a colour like #2a78d6', k); END IF;
    ELSIF k = 'mode' THEN IF v #>> '{}' NOT IN ('light', 'dark', 'auto') THEN RETURN 'theme mode is light, dark or auto'; END IF;
    ELSIF k = 'radius' THEN IF v #>> '{}' NOT IN ('none', 'sm', 'md', 'lg', 'xl') THEN RETURN 'theme radius is none, sm, md, lg or xl'; END IF;
    ELSIF k = 'density' THEN IF v #>> '{}' NOT IN ('compact', 'comfortable', 'spacious') THEN RETURN 'theme density is compact, comfortable or spacious'; END IF;
    ELSIF k = 'font' THEN IF v #>> '{}' NOT IN ('system', 'sans', 'serif', 'mono', 'rounded') THEN RETURN 'theme font is system, sans, serif, mono or rounded'; END IF;
    ELSIF k = 'width' THEN IF v #>> '{}' NOT IN ('narrow', 'medium', 'wide', 'full') THEN RETURN 'theme width is narrow, medium, wide or full'; END IF;
    ELSIF k = 'header' THEN IF jsonb_typeof(v) <> 'boolean' THEN RETURN 'theme header is true or false (show the title bar)'; END IF;
    ELSIF k = 'logo' THEN IF jsonb_typeof(v) <> 'string' OR length(v #>> '{}') > 4 THEN RETURN 'theme logo is up to 4 characters (an emoji or initials)'; END IF;
    ELSIF k = 'subtitle' THEN IF jsonb_typeof(v) <> 'string' THEN RETURN 'theme subtitle is text'; END IF;
    ELSE RETURN format('theme %s: use accent, background, surface, text, muted, border, mode, radius, density, font, width, header, logo or subtitle', k);
    END IF;
  END LOOP;
  RETURN NULL;
END $$;

-- Check a spec. Returns {problem} or {actions, title}. A spec is one screen {title, theme?, data, root}
-- or an app of pages {title, theme?, nav?, home?, data?, pages: {key: {title, data?, root, params?, icon?, nav?}}}.
CREATE OR REPLACE FUNCTION agentsql.check_surface_spec(p_spec jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE sources text[] := '{}'; acts text[] := '{}'; r record; k text; pg jsonb; psrc text[]; pacts text[]; problem text; problems text[] := '{}';
BEGIN
  IF jsonb_typeof(p_spec) <> 'object' THEN RETURN jsonb_build_object('problem', 'the spec is an object {title, data, root} or {title, pages}'); END IF;
  IF length(p_spec::text) > 262144 THEN RETURN jsonb_build_object('problem', 'the spec is larger than 256 KB'); END IF;
  SELECT string_agg(x, ', ') INTO k FROM jsonb_object_keys(p_spec) x WHERE x NOT IN ('title', 'data', 'root', 'version', 'theme', 'pages', 'home', 'nav', 'menu');
  IF k IS NOT NULL THEN RETURN jsonb_build_object('problem', format('unknown spec key(s): %s (use title, theme, data, root, or pages, home, nav)', k)); END IF;
  problem := agentsql.surface_problem_theme(p_spec->'theme');
  IF problem IS NOT NULL THEN RETURN jsonb_build_object('problem', problem); END IF;
  IF p_spec ? 'pages' AND p_spec ? 'root' THEN RETURN jsonb_build_object('problem', 'a spec has root (one screen) or pages, not both'); END IF;
  SELECT * INTO r FROM agentsql.surface_problem_data(p_spec->'data', '', sources, acts);
  IF r.problem IS NOT NULL THEN RETURN jsonb_build_object('problem', r.problem); END IF;
  sources := r.p_sources; acts := r.p_actions;
  IF NOT p_spec ? 'pages' THEN
    PERFORM set_config('agentsql.surface_pages', '', true);
    IF p_spec->'root' IS NULL THEN RETURN jsonb_build_object('problem', 'root: the top component (or pages)'); END IF;
    SELECT * INTO r FROM agentsql.surface_problem_component(p_spec->'root', sources, 1, acts, 0);
    IF r.problem IS NOT NULL THEN RETURN jsonb_build_object('problem', r.problem); END IF;
    RETURN jsonb_build_object('actions', to_jsonb(r.p_actions), 'title', coalesce(p_spec->>'title', ''));
  END IF;
  -- pages
  IF jsonb_typeof(p_spec->'pages') <> 'object' OR p_spec->'pages' = '{}' THEN RETURN jsonb_build_object('problem', 'pages is {key: {title, data?, root, params?}}'); END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(p_spec->'pages')) > 30 THEN RETURN jsonb_build_object('problem', 'more than 30 pages'); END IF;
  IF EXISTS (SELECT 1 FROM jsonb_object_keys(p_spec->'pages') x WHERE x !~ '^[a-z_][a-z0-9_]{0,40}$') THEN RETURN jsonb_build_object('problem', 'page keys: lower-case letters, digits and _'); END IF;
  IF p_spec ? 'home' AND NOT (p_spec->'pages') ? (p_spec->>'home') THEN RETURN jsonb_build_object('problem', 'home is one of the pages'); END IF;
  -- menu: the pages in the navigation, in order (a spec's keys don't keep their order)
  IF p_spec ? 'menu' AND (jsonb_typeof(p_spec->'menu') <> 'array' OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(p_spec->'menu') x WHERE NOT (p_spec->'pages') ? x)) THEN
    RETURN jsonb_build_object('problem', 'menu lists pages, in the order the navigation shows them');
  END IF;
  IF p_spec ? 'nav' AND p_spec->>'nav' NOT IN ('tabs', 'sidebar', 'bottom', 'none') THEN RETURN jsonb_build_object('problem', 'nav is tabs, sidebar, bottom or none'); END IF;
  PERFORM set_config('agentsql.surface_pages', (SELECT string_agg(x, ',') FROM jsonb_object_keys(p_spec->'pages') x), true);
  -- every page is checked, and every page's problem reported at once, so they can all be fixed in one go
  FOR k, pg IN SELECT * FROM jsonb_each(p_spec->'pages') LOOP
    IF jsonb_typeof(pg) <> 'object' OR jsonb_typeof(pg->'title') IS DISTINCT FROM 'string' OR pg->'root' IS NULL THEN
      problems := problems || format('page %s: {title, root, data?, params?}', k); CONTINUE;
    END IF;
    IF (SELECT string_agg(x, ', ') FROM jsonb_object_keys(pg) x WHERE x NOT IN ('title', 'data', 'root', 'params', 'icon', 'nav')) IS NOT NULL THEN
      problems := problems || format('page %s: unknown key(s) %s (a page has title, data, root, params, icon, nav; the theme goes at the top of the spec)', k,
        (SELECT string_agg(x, ', ') FROM jsonb_object_keys(pg) x WHERE x NOT IN ('title', 'data', 'root', 'params', 'icon', 'nav'))); CONTINUE;
    END IF;
    IF pg ? 'params' AND (jsonb_typeof(pg->'params') <> 'array' OR EXISTS (SELECT 1 FROM jsonb_array_elements(pg->'params') x WHERE jsonb_typeof(x) <> 'string')) THEN
      problems := problems || format('page %s: params is a list of names (what "$param.<name>" reads; set by open)', k); CONTINUE;
    END IF;
    SELECT * INTO r FROM agentsql.surface_problem_data(pg->'data', format('page %s: ', k), sources, acts);
    IF r.problem IS NOT NULL THEN problems := problems || r.problem; CONTINUE; END IF;
    psrc := r.p_sources; pacts := r.p_actions;
    SELECT * INTO r FROM agentsql.surface_problem_component(pg->'root', psrc, 1, pacts, 0);
    IF r.problem IS NOT NULL THEN problems := problems || format('page %s: %s', k, r.problem); CONTINUE; END IF;
    acts := (SELECT array_agg(DISTINCT x) FROM unnest(acts || r.p_actions) x);
  END LOOP;
  IF array_length(problems, 1) > 0 THEN
    PERFORM set_config('agentsql.surface_pages', '', true);
    RETURN jsonb_build_object('problem', array_to_string(problems, '; ') || CASE WHEN array_length(problems, 1) > 1 THEN format(' (%s problems)', array_length(problems, 1)) ELSE '' END);
  END IF;
  PERFORM set_config('agentsql.surface_pages', '', true);
  RETURN jsonb_build_object('actions', to_jsonb(coalesce(acts, '{}')), 'title', coalesce(p_spec->>'title', ''));
END $$;

-- ---------------------------------------------------------------- versions
-- Save a new version. It becomes current, unless the surface is pinned or options.draft is true: then
-- it waits as a draft until accepted (accept_surface). Returns {version, status}.
CREATE OR REPLACE FUNCTION agentsql.create_surface(name text, spec jsonb, description text, options jsonb DEFAULT '{}')
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE t text := agentsql.tenant(); nm text := agentsql.app_ident(create_surface.name, 'a surface name');
  sp jsonb := agentsql.normalize_surface_spec(spec);
  chk jsonb := agentsql.check_surface_spec(sp); cur agentsql.surfaces; v int; st text; bad text;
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
  VALUES (nm, v, coalesce(nullif(chk->>'title', ''), nm), btrim(description), sp, ARRAY(SELECT jsonb_array_elements_text(chk->'actions')),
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

-- Discard a draft: it stays in the history, as old, and is no longer offered.
CREATE OR REPLACE FUNCTION agentsql.discard_surface(name text, version int) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentsql.require('surface', discard_surface.name, 'ALTER');
  UPDATE agentsql.surfaces x SET status = 'old' WHERE x.tenant_id = agentsql.tenant() AND x.name = discard_surface.name AND x.version = discard_surface.version AND x.status = 'draft';
  IF NOT FOUND THEN PERFORM agentsql.raise('AS101', format('surface %s has no draft version %s', discard_surface.name, discard_surface.version)); END IF;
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
  -- the current version's owner: an agent changes a screen someone else made only as a draft, which waits
  -- for a person to accept it (asked to customize it, say)
  SELECT x.owner INTO other_owner FROM agentsql.surfaces x WHERE x.tenant_id = r.tenant_id AND x.name = nm ORDER BY x.is_current DESC, x.version DESC LIMIT 1;
  IF FOUND AND other_owner IS DISTINCT FROM 'agent:' || a.name AND coalesce((p_args->>'draft')::boolean, false) IS NOT TRUE THEN
    PERFORM agentsql.raise('AS103', format('surface %s isn''t one you defined: save your version as a draft (draft: true) for its owner to accept, or choose another name', nm));
  END IF;
  PERFORM agentsql.making_as(r, a, true, prev);
  PERFORM set_config('agentsql.building_for', left(memory.goal_text(r.input), 1000), true);
  BEGIN
    -- a spec sent as a JSON string (models do) is the spec it encodes
    out := agentsql.create_surface(nm, CASE WHEN jsonb_typeof(p_args->'spec') = 'string' AND left(btrim(p_args->>'spec'), 1) = '{' THEN (p_args->>'spec')::jsonb ELSE p_args->'spec' END, p_args->>'description',
                                   CASE WHEN coalesce((p_args->>'draft')::boolean, false) THEN '{"draft": true}'::jsonb ELSE '{}'::jsonb END);
  EXCEPTION WHEN OTHERS THEN
    PERFORM agentsql.making_as(r, a, false, prev);
    PERFORM set_config('agentsql.building_for', '', true);
    RAISE;
  END;
  PERFORM agentsql.making_as(r, a, false, prev);
  PERFORM set_config('agentsql.building_for', '', true);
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
