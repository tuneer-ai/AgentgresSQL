-- AgentSQL Apps: checking a definition without saving it (Pingu's check_app tool). docs/apps.md.
--
-- validate_app(kind, definition, options) → {ok, problems: [...], kind, normalized?, actions?}
--   kind: surface (a screen or an app of pages), entity (columns, or a view), action, automation
--   definition: what define_surface / define_entity / define_action / define_automation take
--   options: {"shape_only": true} checks a surface's structure before its actions exist
-- Entities, views, actions and automations are made for real inside a subtransaction that is then rolled
-- back, so the check is exactly the one saving would do; nothing stays.
CREATE OR REPLACE FUNCTION agentsql.validate_app(kind text, definition jsonb, options jsonb DEFAULT '{}')
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE d jsonb := definition; spec jsonb; chk jsonb; problems text[] := '{}'; msg text; parts jsonb; cols jsonb; rd text; wr text; out jsonb := '{}';
BEGIN
  IF jsonb_typeof(d) = 'string' AND left(btrim(d #>> '{}'), 1) = '{' THEN d := (d #>> '{}')::jsonb; END IF;
  IF jsonb_typeof(d) IS DISTINCT FROM 'object' THEN
    RETURN jsonb_build_object('ok', false, 'kind', kind, 'problems', jsonb_build_array('the definition is an object, as the define_ tool takes it'));
  END IF;
  CASE lower(coalesce(kind, ''))
  WHEN 'surface' THEN
    -- {name, description, spec} as define_surface takes it, or just the spec
    spec := CASE WHEN d ? 'spec' THEN d->'spec' ELSE d END;
    IF jsonb_typeof(spec) = 'string' AND left(btrim(spec #>> '{}'), 1) = '{' THEN spec := (spec #>> '{}')::jsonb; END IF;
    spec := agentsql.normalize_surface_spec(spec);
    PERFORM set_config('agentsql.surface_shape_only', CASE WHEN coalesce((options->>'shape_only')::boolean, false) THEN 'on' ELSE 'off' END, true);
    chk := agentsql.check_surface_spec(spec);
    PERFORM set_config('agentsql.surface_shape_only', 'off', true);
    IF chk ? 'problem' THEN
      problems := regexp_split_to_array(regexp_replace(chk->>'problem', ' \(\d+ problems\)$', ''), '; (?=page )');
    END IF;
    out := jsonb_build_object('normalized', spec, 'actions', chk->'actions');
    IF d ? 'spec' AND coalesce(btrim(d->>'description'), '') = '' THEN problems := problems || 'description: say what the app is for'::text; END IF;
  WHEN 'entity' THEN
    BEGIN
      IF d ? 'view' THEN
        PERFORM agentsql.create_view(coalesce(d->>'name', 'checked_view'), d->'view', coalesce(nullif(d->>'description', ''), 'checking'), coalesce(d->>'schema', 'apps'));
      ELSE
        cols := '[]';
        SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('name', c->>'name', 'type', c->>'type',
                 'not_null', CASE WHEN coalesce((c->>'required')::boolean, false) THEN true END, 'primary_key', CASE WHEN coalesce((c->>'primary_key')::boolean, false) THEN true END,
                 'default', c->'default', 'check_in', coalesce(c->'allowed', c->'check_in'), 'computed', c->>'computed', 'min', c->'min', 'max', c->'max'))), '[]')
          INTO cols FROM jsonb_array_elements(CASE WHEN jsonb_typeof(d->'columns') = 'array' THEN d->'columns' ELSE '[]' END) c;
        IF coalesce(d->>'access', 'owner') = 'owner' AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(cols) x WHERE x->>'name' = 'owner') THEN
          cols := cols || '[{"name": "owner", "type": "text", "not_null": true, "default": "agentsql_app.viewer()"}]';
        END IF;
        rd := CASE coalesce(d->>'access', 'owner') WHEN 'owner' THEN 'owner = agentsql_app.viewer()' WHEN 'custom' THEN d->>'who_can_see' ELSE 'true' END;
        wr := CASE coalesce(d->>'access', 'owner') WHEN 'owner' THEN 'owner = agentsql_app.viewer()' WHEN 'shared' THEN 'true' WHEN 'custom' THEN d->>'who_can_change' END;
        IF d->>'access' = 'custom' AND coalesce(d->>'who_can_see', '') = '' THEN RAISE EXCEPTION 'access custom needs who_can_see'; END IF;
        -- a new name, so an entity that exists is checked as if made afresh
        PERFORM agentsql.create_entity('checked_' || left(coalesce(d->>'name', 'entity'), 40), cols, coalesce(nullif(d->>'description', ''), 'checking'), 'agentsql_check', rd, wr, '{}');
      END IF;
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = '__checked__';
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM <> '__checked__' THEN problems := problems || regexp_replace(SQLERRM, '^AS\d{3}: ', ''); END IF;
    END;
  WHEN 'action' THEN
    BEGIN
      IF agentsql.entity_def(agentsql.tenant(), d->>'entity') IS NULL THEN RAISE EXCEPTION 'entity: no entity "%" (define it first)', coalesce(d->>'entity', ''); END IF;
      IF lower(coalesce(d->>'op', '')) NOT IN ('insert', 'update', 'delete', 'get', 'list', 'claim', 'steps') THEN RAISE EXCEPTION 'op: insert, update, delete, get, list, claim or steps'; END IF;
      parts := agentsql.defined_action_parts(agentsql.tenant(), d);
      out := jsonb_build_object('params', (SELECT jsonb_agg(jsonb_build_object('name', p->>'name', 'type', p->>'type')) FROM jsonb_array_elements(parts->'params') p));
      PERFORM agentsql.create_action('checked_' || left(coalesce(d->>'name', 'action'), 40), d->>'entity', 'entity', parts->'params', coalesce(nullif(d->>'description', ''), 'checking'), NULL, parts->'target');
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = '__checked__';
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM <> '__checked__' THEN problems := problems || regexp_replace(replace(SQLERRM, 'checked_', ''), '^AS\d{3}: ', ''); END IF;
    END;
  WHEN 'automation' THEN
    BEGIN
      PERFORM agentsql.create_automation('checked_' || left(coalesce(d->>'name', 'automation'), 40), d->>'entity', coalesce(d->>'event', 'change'), coalesce(d->'match', '{}'),
                                         coalesce((d->>'after_seconds')::int, 0), d->>'action', coalesce(d->'args', '{}'), coalesce(nullif(d->>'description', ''), 'checking'), d->'then');
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = '__checked__';
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM <> '__checked__' THEN problems := problems || regexp_replace(replace(SQLERRM, 'checked_', ''), '^AS\d{3}: ', ''); END IF;
    END;
  ELSE
    problems := problems || 'kind: surface, entity, action or automation'::text;
  END CASE;
  RETURN jsonb_build_object('ok', coalesce(array_length(problems, 1), 0) = 0, 'kind', lower(kind), 'problems', to_jsonb(problems)) || out;
END $$;
