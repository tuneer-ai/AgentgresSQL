-- AgentSQL Apps: views (joins and totals over entities) and workflows (several actions in one
-- transaction). docs/apps.md.

-- ---------------------------------------------------------------- views
-- A view is a read-only entity: a Postgres view (security_invoker, so each entity's row-level security
-- applies to whoever reads it) over entities of the tenant, with joins and totals. Its spec:
--   from:     "ride" or {entity, as}
--   join:     [{entity, as?, on: {"<alias>.<column>": "<alias>.<column>"}, type?: left|inner}]
--   fields:   [{name, column: "<alias>.<column>"} | {name, agg: count|sum|avg|min|max, of?: "<alias>.<column>"}
--              | {name, expr: "<condition-style expression>", type}]
--   filter?:  an expression rows must meet; group_by is every field without agg when any field has one
-- List and get actions work on it like on any entity; rows are keyed by the from entity's key (as id)
-- or, with totals, by the grouping fields.
CREATE OR REPLACE FUNCTION agentsql.app_view_ref(p_ref text, p_aliases jsonb, p_what text) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE al text; col text; e jsonb; c jsonb;
BEGIN
  IF p_ref IS NULL OR p_ref !~ '^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$' THEN
    PERFORM agentsql.raise('AS103', format('%s: %s is <alias>.<column>', p_what, coalesce(quote_literal(p_ref), 'null')));
  END IF;
  al := split_part(p_ref, '.', 1); col := split_part(p_ref, '.', 2);
  e := p_aliases->al;
  IF e IS NULL THEN PERFORM agentsql.raise('AS103', format('%s: no entity is called %s here (%s)', p_what, al, (SELECT string_agg(k, ', ') FROM jsonb_object_keys(p_aliases) k))); END IF;
  SELECT x INTO c FROM jsonb_array_elements(e->'columns') x WHERE x->>'name' = col;
  IF c IS NULL THEN PERFORM agentsql.raise('AS103', format('%s: entity %s has no column %s', p_what, e->>'name', col)); END IF;
  RETURN jsonb_build_object('sql', format('%I.%I', al, col), 'type', c->>'type');
END $$;

CREATE OR REPLACE FUNCTION agentsql.create_view(name text, spec jsonb, description text, schema_name text DEFAULT 'apps')
RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  t text := agentsql.tenant();
  nm text := agentsql.app_ident(create_view.name, 'a view name');
  sch text := agentsql.app_ident(coalesce(create_view.schema_name, 'apps'), 'a schema name');
  aliases jsonb := '{}'; reads text[] := '{}';
  f jsonb; j jsonb; e jsonb; r jsonb; r2 jsonb; k text; v jsonb; al text; ent text;
  sel text[] := '{}'; grp text[] := '{}'; ons text[]; cols jsonb := '[]'; pk text[] := '{}';
  src text; has_agg boolean; ftype text; prev agentsql.entities; vv int; bad text;
  building text := CASE WHEN agentsql.trusted() AND coalesce(current_setting('agentsql.principal', true), '') = ''
                        THEN nullif(current_setting('agentsql.building_tool_for', true), '') END;
BEGIN
  IF jsonb_typeof(spec) <> 'object' THEN PERFORM agentsql.raise('AS103', format('view %s: the spec is {from, join?, fields, filter?}', nm)); END IF;
  SELECT string_agg(x, ', ') INTO bad FROM jsonb_object_keys(spec) x WHERE x NOT IN ('from', 'join', 'fields', 'filter');
  IF bad IS NOT NULL THEN PERFORM agentsql.raise('AS103', format('view %s: unknown setting(s) %s (use from, join, fields, filter)', nm, bad)); END IF;
  IF coalesce(trim(description), '') = '' THEN PERFORM agentsql.raise('AS110', format('view %s needs a description', nm)); END IF;
  IF sch IN ('agentsql', 'agentsql_app', 'agentsql_audit', 'agentsql_events', 'memory', 'public', 'information_schema') OR sch LIKE 'pg\_%' THEN
    PERFORM agentsql.raise('AS110', format('view %s: schema %s is not for apps', nm, sch));
  END IF;
  -- the entities it reads, each under an alias
  FOR j IN SELECT * FROM jsonb_array_elements(jsonb_build_array(CASE WHEN jsonb_typeof(spec->'from') = 'string' THEN jsonb_build_object('entity', spec->>'from') ELSE spec->'from' END)
                                              || coalesce(spec->'join', '[]')) LOOP
    ent := j->>'entity';
    e := agentsql.entity_def(t, ent);
    IF e IS NULL THEN PERFORM agentsql.raise('AS101', format('view %s: no entity %s', nm, coalesce(quote_literal(ent), '(none given)'))); END IF;
    IF (SELECT x.options ? 'view' FROM agentsql.entities x WHERE x.tenant_id = t AND x.name = ent AND x.is_current) THEN
      PERFORM agentsql.raise('AS103', format('view %s: %s is a view; build on entities', nm, ent));
    END IF;
    al := agentsql.app_ident(coalesce(j->>'as', ent), format('view %s: an alias', nm));
    IF aliases ? al THEN PERFORM agentsql.raise('AS103', format('view %s: %s is used twice; give one an alias (as)', nm, al)); END IF;
    PERFORM agentsql.require('entity', ent, 'READ', NULL, NULL, false, format('view %s reads entity %s', nm, ent));
    aliases := aliases || jsonb_build_object(al, e || jsonb_build_object('alias', al, 'join', j));
    IF NOT ent = ANY (reads) THEN reads := reads || ent; END IF;
  END LOOP;
  -- FROM … JOIN …, in the order given
  src := NULL;
  FOR j IN SELECT * FROM jsonb_array_elements(jsonb_build_array(CASE WHEN jsonb_typeof(spec->'from') = 'string' THEN jsonb_build_object('entity', spec->>'from') ELSE spec->'from' END)
                                              || coalesce(spec->'join', '[]')) LOOP
    k := coalesce(j->>'as', j->>'entity');
    v := aliases->k;
    IF src IS NULL THEN
      src := format('%I.%I %I', v->>'schema', v->>'table', k);
      -- the key of a row without totals: the from entity's key
      SELECT array_agg(c->>'name') INTO pk FROM jsonb_array_elements(v->'columns') c WHERE (c->>'primary_key')::boolean;
      r := jsonb_build_object('alias', k, 'columns', v->'columns');
      CONTINUE;
    END IF;
    IF jsonb_typeof(j->'on') IS DISTINCT FROM 'object' OR j->'on' = '{}' THEN PERFORM agentsql.raise('AS103', format('view %s: join %s needs on = {"a.column": "b.column"}', nm, k)); END IF;
    IF lower(coalesce(j->>'type', 'left')) NOT IN ('left', 'inner') THEN PERFORM agentsql.raise('AS103', format('view %s: join type is left or inner', nm)); END IF;
    ons := '{}';
    FOR al, f IN SELECT * FROM jsonb_each(j->'on') LOOP
      ons := ons || format('%s = %s', agentsql.app_view_ref(al, aliases, format('view %s: join %s', nm, k))->>'sql',
                                      agentsql.app_view_ref(f #>> '{}', aliases, format('view %s: join %s', nm, k))->>'sql');
    END LOOP;
    src := src || format(' %s JOIN %I.%I %I ON %s', upper(coalesce(j->>'type', 'left')), v->>'schema', v->>'table', k, array_to_string(ons, ' AND '));
  END LOOP;
  -- fields
  IF jsonb_typeof(spec->'fields') IS DISTINCT FROM 'array' OR jsonb_array_length(spec->'fields') = 0 THEN
    PERFORM agentsql.raise('AS103', format('view %s: fields = [{name, column} | {name, agg, of} | {name, expr, type}]', nm));
  END IF;
  has_agg := EXISTS (SELECT 1 FROM jsonb_array_elements(spec->'fields') x WHERE x ? 'agg');
  FOR f IN SELECT * FROM jsonb_array_elements(spec->'fields') LOOP
    k := agentsql.app_ident(f->>'name', format('view %s: a field name', nm));
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(cols) x WHERE x->>'name' = k) THEN PERFORM agentsql.raise('AS103', format('view %s: field %s is listed twice', nm, k)); END IF;
    IF f ? 'column' THEN
      r2 := agentsql.app_view_ref(f->>'column', aliases, format('view %s: field %s', nm, k));
      sel := sel || format('%s AS %I', r2->>'sql', k); ftype := r2->>'type';
      IF has_agg THEN grp := grp || (r2->>'sql'); END IF;
    ELSIF f ? 'agg' THEN
      IF lower(f->>'agg') NOT IN ('count', 'sum', 'avg', 'min', 'max') THEN PERFORM agentsql.raise('AS103', format('view %s: field %s: agg is count, sum, avg, min or max', nm, k)); END IF;
      IF f ? 'of' THEN r2 := agentsql.app_view_ref(f->>'of', aliases, format('view %s: field %s', nm, k));
      ELSIF lower(f->>'agg') <> 'count' THEN PERFORM agentsql.raise('AS103', format('view %s: field %s: %s of what (of: "<alias>.<column>")', nm, k, f->>'agg'));
      ELSE r2 := NULL; END IF;
      ftype := CASE lower(f->>'agg') WHEN 'count' THEN 'bigint' WHEN 'sum' THEN 'numeric' WHEN 'avg' THEN 'numeric' ELSE r2->>'type' END;
      sel := sel || format('%s(%s)%s AS %I', lower(f->>'agg'), coalesce(r2->>'sql', '*'),
                           CASE WHEN lower(f->>'agg') IN ('sum', 'avg') THEN '::numeric' ELSE '' END, k);
    ELSIF f ? 'expr' THEN
      PERFORM agentsql.check_app_expr(f->>'expr', format('view %s: field %s', nm, k));
      ftype := agentsql.app_type(coalesce(f->>'type', 'text'));
      sel := sel || format('(%s)::%s AS %I', f->>'expr', ftype, k);
      IF has_agg AND (f->>'expr') !~* '\m(count|sum|avg|min|max)\s*\(' THEN grp := grp || format('(%s)', f->>'expr'); END IF;
    ELSE
      PERFORM agentsql.raise('AS103', format('view %s: field %s is {column} or {agg, of} or {expr, type}', nm, k));
    END IF;
    cols := cols || jsonb_build_object('name', k, 'type', ftype) || CASE WHEN f ? 'label' THEN jsonb_build_object('description', f->>'label') ELSE '{}' END;
  END LOOP;
  -- the key
  IF has_agg THEN
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(spec->'fields') x WHERE NOT x ? 'agg') THEN
      -- one row of totals
      sel := ARRAY['''all''::text AS id'] || sel; cols := jsonb_build_array(jsonb_build_object('name', 'id', 'type', 'text', 'primary_key', true)) || cols;
    ELSE
      SELECT jsonb_agg(CASE WHEN NOT (SELECT x ? 'agg' FROM jsonb_array_elements(spec->'fields') x WHERE x->>'name' = c->>'name') THEN c || '{"primary_key": true}' ELSE c END)
        INTO cols FROM jsonb_array_elements(cols) c;
    END IF;
  ELSIF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(cols) c WHERE c->>'name' = 'id') AND array_length(pk, 1) = 1 THEN
    sel := ARRAY[format('%I.%I AS id', r->>'alias', pk[1])] || sel;
    cols := jsonb_build_array(jsonb_build_object('name', 'id', 'type', (SELECT c->>'type' FROM jsonb_array_elements(r->'columns') c WHERE c->>'name' = pk[1]), 'primary_key', true)) || cols;
  ELSE
    SELECT jsonb_agg(CASE WHEN c->>'name' = 'id' THEN c || '{"primary_key": true}' ELSE c END) INTO cols FROM jsonb_array_elements(cols) c;
  END IF;
  IF spec ? 'filter' THEN PERFORM agentsql.check_app_expr(spec->>'filter', format('view %s: the filter', nm)); END IF;

  -- a view's name is its own: not another entity, not a table that exists
  SELECT * INTO prev FROM agentsql.entities x WHERE x.tenant_id = t AND x.name = nm AND x.is_current;
  IF FOUND AND NOT prev.options ? 'view' THEN PERFORM agentsql.raise('AS113', format('%s is an entity, not a view', nm)); END IF;
  IF NOT FOUND AND to_regclass(format('%I.%I', sch, nm)) IS NOT NULL THEN
    PERFORM agentsql.raise('AS113', format('view %s: %I.%I already exists', nm, sch, nm));
  END IF;
  IF FOUND AND (prev.schema_name, prev.table_name) IS DISTINCT FROM (sch, nm) THEN
    PERFORM agentsql.raise('AS114', format('view %s lives in %I.%I', nm, prev.schema_name, prev.table_name));
  END IF;
  SELECT coalesce(max(x.version), 0) + 1 INTO vv FROM agentsql.entities x WHERE x.tenant_id = t AND x.name = nm;
  UPDATE agentsql.entities x SET is_current = false WHERE x.tenant_id = t AND x.name = nm AND x.is_current;
  INSERT INTO agentsql.entities (name, version, schema_name, table_name, description, columns, read_using, write_using, options,
                                 owner, made_by_agent, made_in_run, made_for)
  VALUES (nm, vv, sch, nm, trim(description), cols, 'true', NULL, jsonb_build_object('view', spec, 'reads', to_jsonb(reads)),
          CASE WHEN building IS NOT NULL THEN 'agent:' || building END, building,
          CASE WHEN building IS NOT NULL THEN nullif(current_setting('agentsql.building_tool_run', true), '')::uuid END,
          CASE WHEN building IS NOT NULL THEN nullif(current_setting('agentsql.building_for', true), '') END);
  EXECUTE format('CREATE SCHEMA IF NOT EXISTS %I', sch);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO agentsql_app', sch);
  EXECUTE format('DROP VIEW IF EXISTS %I.%I', sch, nm);
  EXECUTE format('CREATE VIEW %I.%I WITH (security_invoker = true) AS SELECT %s FROM %s%s%s', sch, nm, array_to_string(sel, ', '), src,
                 CASE WHEN spec ? 'filter' THEN format(' WHERE (%s)', spec->>'filter') ELSE '' END,
                 CASE WHEN array_length(grp, 1) > 0 THEN ' GROUP BY ' || array_to_string(grp, ', ') ELSE '' END);
  EXECUTE format('COMMENT ON VIEW %I.%I IS %L', sch, nm, trim(description));
  EXECUTE format('REVOKE ALL ON %I.%I FROM agentsql_app', sch, nm);
  EXECUTE format('GRANT SELECT ON %I.%I TO agentsql_app', sch, nm);
  RETURN vv;
END $$;

-- The entities whose changes change what an entity or view shows (live screens).
CREATE OR REPLACE FUNCTION agentsql.entity_reads(p_tenant text, p_entity text) RETURNS text[] LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT array_agg(x) FROM jsonb_array_elements_text(e.options->'reads') x), ARRAY[e.name])
  FROM agentsql.entities e WHERE e.tenant_id = p_tenant AND e.name = p_entity AND e.is_current
$$;

-- ---------------------------------------------------------------- workflows
-- An entity tool with target {op: "steps", steps: [...], result?}: several actions in one transaction,
-- all as the caller, all or nothing (checkout: make the order, take each item's stock, add its line,
-- empty the cart). Each step is {name?, action, args?, foreach?}:
--   action   an operation action (insert, update, delete, get, list, claim) of this tenant, without
--            policies of its own (its requires or approval would be skipped inside the workflow)
--   args     {param: value}: ":param" (the workflow's), "$steps.<name>.<field>" (an earlier step's
--            row), "$item.<field>" (with foreach), "$viewer", "$now", or a value
--   foreach  ":param" (a list argument) or "$steps.<name>" (an earlier list): run once per item
-- A step that finds no row (get, update, delete, claim) fails the workflow, and nothing is kept.
CREATE OR REPLACE FUNCTION agentsql.check_workflow(p_name text, p_target jsonb, p_params jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE st jsonb; tl agentsql.tools; names text[] := '{}'; nm text; k text; v jsonb; s text; pnames text[]; writes boolean := false; i int := 0; fe text;
BEGIN
  SELECT coalesce(array_agg(p->>'name'), '{}') INTO pnames FROM jsonb_array_elements(coalesce(p_params, '[]')) p;
  IF jsonb_typeof(p_target->'steps') IS DISTINCT FROM 'array' OR jsonb_array_length(p_target->'steps') NOT BETWEEN 1 AND 20 THEN
    PERFORM agentsql.raise('AS103', format('workflow %s: steps = [1 to 20 {name?, action, args?, foreach?}]', p_name));
  END IF;
  FOR st IN SELECT * FROM jsonb_array_elements(p_target->'steps') LOOP
    i := i + 1;
    nm := coalesce(st->>'name', 'step' || i);
    IF nm !~ '^[a-z_][a-z0-9_]{0,62}$' OR nm = ANY (names) THEN PERFORM agentsql.raise('AS103', format('workflow %s: step name %s: lower-case, unique', p_name, nm)); END IF;
    SELECT * INTO tl FROM agentsql.tools x WHERE x.tenant_id = agentsql.tenant() AND x.name = st->>'action' AND x.is_current;
    IF tl.name IS NULL OR tl.kind <> 'entity' OR coalesce(tl.target->>'op', '') = 'steps' THEN
      PERFORM agentsql.raise('AS103', format('workflow %s: step %s: %s is not an operation action (a workflow can''t call another workflow)', p_name, nm, coalesce(st->>'action', '(none)')));
    END IF;
    IF EXISTS (SELECT 1 FROM agentsql.policies p WHERE p.tenant_id = agentsql.tenant() AND p.is_current AND p.enabled AND p.target_kind = 'tool' AND p.target_name = tl.name) THEN
      PERFORM agentsql.raise('AS103', format('workflow %s: step %s: %s has policies of its own (requires or approval), which a workflow would skip; put them on the workflow', p_name, nm, tl.name));
    END IF;
    writes := writes OR tl.side_effect = 'write';
    fe := st->>'foreach';
    IF fe IS NOT NULL AND NOT ((left(fe, 1) = ':' AND substr(fe, 2) = ANY (pnames)) OR (fe ~ '^\$steps\.[a-z_][a-z0-9_]*$' AND split_part(fe, '.', 2) = ANY (names))) THEN
      PERFORM agentsql.raise('AS103', format('workflow %s: step %s: foreach is ":<list parameter>" or "$steps.<earlier step>"', p_name, nm));
    END IF;
    FOR k, v IN SELECT * FROM jsonb_each(coalesce(st->'args', '{}')) LOOP
      IF NOT (tl.params_schema->'properties') ? k THEN PERFORM agentsql.raise('AS103', format('workflow %s: step %s: %s has no parameter %s', p_name, nm, tl.name, k)); END IF;
      IF jsonb_typeof(v) = 'string' THEN
        s := v #>> '{}';
        IF left(s, 1) = ':' AND NOT substr(s, 2) = ANY (pnames) THEN PERFORM agentsql.raise('AS103', format('workflow %s: step %s: %s is not a parameter', p_name, nm, s)); END IF;
        IF left(s, 7) = '$steps.' AND NOT split_part(s, '.', 2) = ANY (names) THEN PERFORM agentsql.raise('AS103', format('workflow %s: step %s: %s is not an earlier step', p_name, nm, s)); END IF;
        IF left(s, 6) = '$item.' AND fe IS NULL THEN PERFORM agentsql.raise('AS103', format('workflow %s: step %s: $item is for a step with foreach', p_name, nm)); END IF;
        IF left(s, 1) = '$' AND s !~ '^\$(viewer|now|item\.[a-z_][a-z0-9_]*|steps\.[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*)$' THEN
          PERFORM agentsql.raise('AS103', format('workflow %s: step %s: %s: use $viewer, $now, $item.<field> or $steps.<step>.<field>', p_name, nm, s));
        END IF;
      END IF;
    END LOOP;
    names := names || nm;
  END LOOP;
  IF p_target ? 'result' AND NOT (p_target->>'result') = ANY (names) THEN PERFORM agentsql.raise('AS103', format('workflow %s: result names a step (%s)', p_name, array_to_string(names, ', '))); END IF;
  RETURN jsonb_build_object('op', 'steps', 'steps', p_target->'steps', 'writes', writes) || CASE WHEN p_target ? 'result' THEN jsonb_build_object('result', p_target->'result') ELSE '{}' END;
END $$;
