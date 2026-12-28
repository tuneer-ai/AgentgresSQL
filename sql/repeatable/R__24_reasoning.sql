-- What rules reason over (docs/design/21-neurosymbolic-reasoning.md): the vocabulary, how far a fact can be trusted, the
-- names a person said are one, and tool results as facts. The rules themselves are in R__25.
--
-- Doubt blocks and never enables: what is untrusted, out of date, missing or failed can stop a conclusion from being
-- proven, and can't make one proven.

-- ---------------------------------------------------------------- names and values

-- The name rules join on: stricter than memory.entity_key, which gives C, C++ and C# the same key.
CREATE OR REPLACE FUNCTION memory.rule_key(p text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT lower(regexp_replace(btrim(coalesce(p, '')), '\s+', ' ', 'g'))
$$;
CREATE OR REPLACE FUNCTION memory.pred_key(p text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT replace(memory.entity_key(p), ' ', '_')
$$;
-- NULL instead of an error: a join may look at other predicates' values before it filters them out
CREATE OR REPLACE FUNCTION memory.rule_num(p text) RETURNS numeric LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN RETURN p::numeric; EXCEPTION WHEN OTHERS THEN RETURN NULL; END $$;
CREATE OR REPLACE FUNCTION memory.is_value_type(p text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT p IN ('text', 'numeric', 'boolean')
$$;
CREATE OR REPLACE FUNCTION memory.trust_name(p int) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT (ARRAY['expired', 'inferred', 'stated', 'verified'])[p + 1]
$$;
CREATE OR REPLACE FUNCTION memory.trust_level(p text) RETURNS int LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE n int := array_position(ARRAY['inferred', 'stated', 'verified'], lower(p));
BEGIN
  IF n IS NULL THEN PERFORM agentsql.raise('MEM302', format('trust is verified, stated or inferred, not "%s"', p)); END IF;
  RETURN n;
END $$;

CREATE OR REPLACE FUNCTION memory.canon_name(p_tenant text, p_scope text, p_key text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT n.canon FROM memory.rule_names n WHERE n.tenant_id = p_tenant AND n.scope = p_scope AND n.key = p_key), p_key)
$$;

-- The declared predicate a name stands for (its own name, or one of its other names), or NULL.
CREATE OR REPLACE FUNCTION memory.find_predicate(p_tenant text, p_scope text, p_name text) RETURNS memory.predicates LANGUAGE sql STABLE AS $$
  SELECT p FROM memory.predicates p
   WHERE p.tenant_id = p_tenant AND p.scope = p_scope AND (p.name = memory.pred_key(p_name) OR memory.pred_key(p_name) = ANY (p.also_called))
   ORDER BY p.name = memory.pred_key(p_name) DESC LIMIT 1
$$;

-- A value in the form rules compare, or an error that says what the predicate takes.
CREATE OR REPLACE FUNCTION memory.rule_value(p memory.predicates, p_value text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE v text := btrim(coalesce(p_value, ''));
BEGIN
  IF p.object_type IS NULL OR p.object_type = 'boolean' THEN
    IF lower(v) IN ('true', 'yes', 't') THEN RETURN 'true'; ELSIF lower(v) IN ('false', 'no', 'f') THEN RETURN 'false'; END IF;
    PERFORM agentsql.raise('MEM301', format('%s is a yes/no predicate: its value is true or false, not "%s"', p.name, left(v, 80)));
  ELSIF p.object_type = 'numeric' THEN
    IF memory.rule_num(v) IS NULL THEN PERFORM agentsql.raise('MEM301', format('%s takes a number, not "%s"', p.name, left(v, 80))); END IF;
    v := trim_scale(memory.rule_num(v))::text;
  ELSIF p.object_type <> 'text' THEN
    v := memory.rule_key(v);
  END IF;
  IF v = '' THEN PERFORM agentsql.raise('MEM301', format('%s needs a value', p.name)); END IF;
  IF p.allowed IS NOT NULL THEN
    RETURN coalesce((SELECT a FROM unnest(p.allowed) a WHERE lower(a) = lower(v) LIMIT 1),
                    memory.refuse('MEM301', format('%s is one of %s, not "%s"', p.name, array_to_string(p.allowed, ', '), left(v, 80))));
  END IF;
  RETURN v;
END $$;
CREATE OR REPLACE FUNCTION memory.refuse(p_code text, p_message text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN PERFORM agentsql.raise(p_code, p_message); RETURN NULL; END $$;

-- ---------------------------------------------------------------- facts rules can use

-- A fact as rules see it: {pred, subj, obj, subject, object, many}, with an inverse turned round. NULL when the
-- predicate isn't declared; an error when the value doesn't fit it.
CREATE OR REPLACE FUNCTION memory.rule_form(p_tenant text, p_scope text, p_subject text, p_predicate text, p_object jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE p memory.predicates := memory.find_predicate(p_tenant, p_scope, p_predicate); s text := btrim(p_subject);
  o text := CASE WHEN jsonb_typeof(p_object) = 'string' THEN p_object #>> '{}' ELSE p_object::text END; t text;
BEGIN
  IF p.name IS NULL THEN RETURN NULL; END IF;
  IF p.inverse_of IS NOT NULL THEN
    p := memory.find_predicate(p_tenant, p_scope, p.inverse_of);
    t := s; s := btrim(o); o := t; p_object := to_jsonb(o);
  END IF;
  IF memory.rule_key(s) = '' THEN PERFORM agentsql.raise('MEM301', format('%s needs a subject', p.name)); END IF;
  RETURN jsonb_build_object('pred', p.name, 'subj', memory.rule_key(s), 'obj', memory.rule_value(p, o), 'subject', s, 'object', p_object, 'many', p.many);
END $$;

-- How far to trust what is arriving now. Decided from how it arrives, never from an argument: anything written in a run,
-- or by a tool (agentsql.tool_run, set by the executor around a tool's SQL), is the agent's word.
CREATE OR REPLACE FUNCTION memory.arrival_trust(p_tenant text, p_scope text, p_run uuid) RETURNS int LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF p_run IS NOT NULL OR coalesce(current_setting('agentsql.tool_run', true), '') <> '' THEN RETURN 1; END IF;
  RETURN CASE WHEN agentsql.has_privilege(p_tenant, agentsql.principal(), 'memory_scope', p_scope, 'ALTER') THEN 3 ELSE 2 END;
END $$;

CREATE OR REPLACE FUNCTION memory.note_problem(p_tenant text, p_scope text, p_kind text, p_predicate text, p_subject text, p_owner text, p_detail text,
                                               p_run uuid, p_step uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO memory.rule_problems (tenant_id, scope, kind, predicate, subject, owner, detail, run_id, step_id)
  VALUES (p_tenant, p_scope, p_kind, p_predicate, p_subject, coalesce(p_owner, ''), p_detail, p_run, p_step)
  ON CONFLICT (tenant_id, scope, kind, predicate, subject, owner)
  DO UPDATE SET detail = EXCLUDED.detail, run_id = EXCLUDED.run_id, step_id = EXCLUDED.step_id, at = clock_timestamp()
$$;

-- Save a fact of a declared predicate. Seen again, it is fresh again; a value less trusted than the one it would
-- replace is kept out and noted. For memory.upsert_fact and the mappings, which have checked who is writing.
CREATE OR REPLACE FUNCTION memory.put_fact(p_tenant text, p_scope text, p_form jsonb, p_trust int, p_confidence numeric, p_source text,
                                           p_run uuid, p_step uuid, p_owner text) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE cur memory.facts; fid uuid; v_trust int := p_trust;
BEGIN
  PERFORM agentsql.require_trusted('put_fact');
  IF coalesce(current_setting('agentsql.tool_run', true), '') <> '' THEN v_trust := 1; END IF;
  SELECT * INTO cur FROM memory.facts f
   WHERE f.tenant_id = p_tenant AND f.scope = p_scope AND f.owner IS NOT DISTINCT FROM p_owner AND f.rule_pred = p_form->>'pred' AND f.rule_subj = p_form->>'subj'
     AND f.valid_to IS NULL AND (NOT (p_form->>'many')::boolean OR f.rule_obj = p_form->>'obj')
   ORDER BY f.trust DESC, f.valid_from DESC LIMIT 1 FOR UPDATE;
  IF FOUND AND cur.rule_obj = p_form->>'obj' THEN
    IF v_trust >= cur.trust THEN
      UPDATE memory.facts SET trust = v_trust, confidence = greatest(confidence, p_confidence), observed_at = clock_timestamp(),
             observed_run_id = p_run, observed_step_id = p_step WHERE fact_id = cur.fact_id;
    END IF;
    IF v_trust >= 2 THEN DELETE FROM memory.rests_on x WHERE x.kind = 'fact' AND x.ref = cur.fact_id::text; END IF;
    RETURN cur.fact_id;
  END IF;
  IF FOUND AND (v_trust < cur.trust OR (p_source = 'model' AND cur.source <> 'model')) THEN
    PERFORM memory.note_problem(p_tenant, p_scope, 'kept_out', p_form->>'pred', p_form->>'subj', p_owner,
      format('%s "%s" was not saved over "%s", which is %s', memory.trust_name(v_trust), p_form->>'obj', cur.rule_obj, memory.trust_name(cur.trust)), p_run, p_step);
    RETURN cur.fact_id;
  END IF;
  IF FOUND THEN UPDATE memory.facts SET valid_to = now() WHERE fact_id = cur.fact_id; END IF;
  DELETE FROM memory.rule_problems x WHERE x.tenant_id = p_tenant AND x.scope = p_scope AND x.kind = 'kept_out' AND x.predicate = p_form->>'pred'
     AND x.subject = p_form->>'subj' AND x.owner = coalesce(p_owner, '');
  INSERT INTO memory.facts (tenant_id, scope, subject, predicate, object, confidence, source, source_run_id, source_step_id, owner,
                            trust, observed_at, observed_run_id, observed_step_id, rule_pred, rule_subj, rule_obj)
  VALUES (p_tenant, p_scope, p_form->>'subject', p_form->>'pred', p_form->'object', p_confidence, p_source, p_run, p_step, p_owner,
          v_trust, clock_timestamp(), p_run, p_step, p_form->>'pred', p_form->>'subj', p_form->>'obj')
  RETURNING fact_id INTO fid;
  RETURN fid;
END $$;

-- What this run just tried to say and a more trusted fact kept out, for the agent to be told. NULL when it was saved.
-- Volatile, to see what the same statement's upsert_fact just wrote.
CREATE OR REPLACE FUNCTION memory.kept_instead(p_scope text, p_subject text, p_predicate text, p_run uuid, p_tenant text) RETURNS text LANGUAGE sql VOLATILE AS $$
  SELECT x.detail FROM memory.rule_problems x WHERE x.tenant_id = p_tenant AND x.scope = p_scope AND x.kind = 'kept_out' AND x.run_id = p_run
     AND x.subject = memory.rule_key(p_subject) AND x.predicate = (memory.find_predicate(p_tenant, p_scope, p_predicate)).name
$$;

CREATE OR REPLACE FUNCTION memory.rules_changed(p_tenant text, p_scope text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO memory.rules_dirty (tenant_id, scope) VALUES (p_tenant, p_scope) ON CONFLICT DO NOTHING
$$;
CREATE OR REPLACE FUNCTION memory.rules_on_fact() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.rule_pred IS NOT NULL THEN PERFORM memory.rules_changed(OLD.tenant_id, OLD.scope); END IF;
  IF TG_OP <> 'DELETE' AND NEW.rule_pred IS NOT NULL THEN PERFORM memory.rules_changed(NEW.tenant_id, NEW.scope); END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS rules_fact ON memory.facts;
CREATE TRIGGER rules_fact AFTER INSERT OR UPDATE OR DELETE ON memory.facts FOR EACH ROW EXECUTE FUNCTION memory.rules_on_fact();

-- A current fact the caller may change, or an error.
CREATE OR REPLACE FUNCTION memory.fact_to_change(p_fact uuid, p_priv text) RETURNS memory.facts LANGUAGE plpgsql AS $$
DECLARE f memory.facts;
BEGIN
  SELECT * INTO f FROM memory.facts x WHERE x.fact_id = p_fact AND x.tenant_id = agentsql.tenant() AND x.valid_to IS NULL
     AND memory.sees(x.owner, agentsql.principal()) FOR UPDATE;
  IF f.fact_id IS NULL THEN PERFORM agentsql.raise('MEM203', 'no current fact with that id'); END IF;
  PERFORM agentsql.require('memory_scope', f.scope, p_priv);
  RETURN f;
END $$;

-- A person says a fact is true, now: it becomes verified.
CREATE OR REPLACE FUNCTION memory.confirm_fact(p_fact uuid) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE f memory.facts := memory.fact_to_change(p_fact, 'ALTER');
BEGIN
  IF memory.arrival_trust(f.tenant_id, f.scope, NULL) < 3 THEN PERFORM agentsql.raise('MEM303', 'only a person can confirm a fact, not an agent or a tool'); END IF;
  UPDATE memory.facts SET trust = 3, observed_at = clock_timestamp(), observed_run_id = NULL, observed_step_id = NULL, confirmed_by = agentsql.principal()
   WHERE fact_id = f.fact_id;
  DELETE FROM memory.rests_on x WHERE x.kind = 'fact' AND x.ref = f.fact_id::text;   -- on their word now, whatever it came from
  RETURN f.fact_id;
END $$;

-- A fact stops holding. Taking one back needs as much trust as saying it.
CREATE OR REPLACE FUNCTION memory.retract_fact(p_fact uuid) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE f memory.facts := memory.fact_to_change(p_fact, 'WRITE');
BEGIN
  IF memory.arrival_trust(f.tenant_id, f.scope, NULL) < f.trust THEN
    PERFORM agentsql.raise('MEM303', format('this fact is %s: taking it back needs ALTER on memory scope %s', memory.trust_name(f.trust), f.scope));
  END IF;
  UPDATE memory.facts SET valid_to = now() WHERE fact_id = f.fact_id;
  RETURN f.fact_id;
END $$;

-- ---------------------------------------------------------------- predicates

-- Bring the scope's current facts into the form of its declarations (or out of it, when they no longer fit).
CREATE OR REPLACE FUNCTION memory.link_facts(p_tenant text, p_scope text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE f memory.facts; j jsonb;
BEGIN
  FOR f IN SELECT * FROM memory.facts x WHERE x.tenant_id = p_tenant AND x.scope = p_scope AND x.valid_to IS NULL FOR UPDATE LOOP
    BEGIN
      j := memory.rule_form(p_tenant, p_scope, f.subject, f.predicate, f.object);
    EXCEPTION WHEN SQLSTATE 'P0001' THEN j := NULL;
    END;
    IF (f.rule_pred, f.rule_subj, f.rule_obj) IS DISTINCT FROM (j->>'pred', j->>'subj', j->>'obj') THEN
      UPDATE memory.facts SET rule_pred = j->>'pred', rule_subj = j->>'subj', rule_obj = j->>'obj', observed_at = coalesce(observed_at, valid_from) WHERE fact_id = f.fact_id;
    END IF;
  END LOOP;
END $$;

-- Declare a predicate: {subject, object, many, check, inverse_of, also_called, fresh_for, closed_when, description}.
CREATE OR REPLACE FUNCTION memory.create_predicate(p_scope text, p_name text, p_def jsonb) RETURNS text LANGUAGE plpgsql AS $$
DECLARE t text := agentsql.tenant(); n text := memory.pred_key(p_name); st text := memory.pred_key(p_def->>'subject'); ot text := nullif(memory.pred_key(p_def->>'object'), '');
  others text[] := ARRAY(SELECT memory.pred_key(x) FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(p_def->'also_called') = 'array' THEN p_def->'also_called' ELSE '[]' END) x);
  inv memory.predicates; w memory.predicates; clash text; r record; fresh interval; allowed text[];
BEGIN
  PERFORM memory.require_reasoner(p_scope);
  p_def := jsonb_strip_nulls(p_def);
  IF n !~ '^[a-z_][a-z0-9_]*$' THEN PERFORM agentsql.raise('MEM304', format('"%s" can''t name a predicate: use letters, digits and _', p_name)); END IF;
  IF n = 'contradiction' OR 'contradiction' = ANY (others) THEN PERFORM agentsql.raise('MEM304', 'contradiction is reserved: rules use it to say what can''t be'); END IF;
  IF n IN ('not', 'true', 'false') THEN PERFORM agentsql.raise('MEM304', format('%s is a word of the rule language', n)); END IF;
  SELECT p.name INTO clash FROM memory.predicates p WHERE p.tenant_id = t AND p.scope = p_scope AND p.name <> n AND (p.name = ANY (others) OR n = ANY (p.also_called) OR p.also_called && others) LIMIT 1;
  IF clash IS NOT NULL THEN PERFORM agentsql.raise('MEM304', format('that name already means %s', clash)); END IF;
  IF p_def->>'inverse_of' IS NOT NULL THEN
    inv := memory.find_predicate(t, p_scope, p_def->>'inverse_of');
    IF inv.name IS NULL OR inv.name = n OR inv.inverse_of IS NOT NULL OR inv.object_type IS NULL OR memory.is_value_type(inv.object_type) THEN
      PERFORM agentsql.raise('MEM304', format('%s can only be the inverse of a declared predicate between two things', n));
    END IF;
    st := inv.object_type; ot := inv.subject_type;
    IF p_def ?| ARRAY['check', 'fresh_for', 'closed_when'] OR coalesce((p_def->>'many')::boolean, false) THEN
      PERFORM agentsql.raise('MEM304', format('%s takes its values, freshness and the rest from %s', n, inv.name));
    END IF;
  END IF;
  IF coalesce(st, '') = '' OR memory.is_value_type(st) THEN
    PERFORM agentsql.raise('MEM304', format('the subject of %s is a kind of thing (service, team), not a value', n));
  END IF;
  fresh := (p_def->>'fresh_for')::interval;
  IF fresh <= interval '0' THEN PERFORM agentsql.raise('MEM304', 'FRESH FOR takes a positive interval, like ''5 minutes'''); END IF;
  allowed := CASE WHEN jsonb_typeof(p_def->'check') = 'array' THEN ARRAY(SELECT jsonb_array_elements_text(p_def->'check')) END;
  IF allowed IS NOT NULL AND ot IS DISTINCT FROM 'text' THEN PERFORM agentsql.raise('MEM304', 'CHECK IN is for text values'); END IF;
  IF ot IS NULL AND coalesce((p_def->>'many')::boolean, false) THEN PERFORM agentsql.raise('MEM304', format('%s is yes or no, so it can''t have MANY values', n)); END IF;
  IF p_def->>'closed_when' IS NOT NULL THEN
    w := memory.find_predicate(t, p_scope, p_def->>'closed_when');
    IF w.name IS NULL OR w.name = n OR w.object_type IS NOT NULL OR w.subject_type <> st THEN
      PERFORM agentsql.raise('MEM304', format('CLOSED WHEN takes a declared yes/no predicate about a %s', st));
    END IF;
  END IF;
  INSERT INTO memory.predicates (scope, name, subject_type, object_type, many, allowed, inverse_of, also_called, fresh_for, closed_when, description)
  VALUES (p_scope, n, st, ot, coalesce((p_def->>'many')::boolean, false), allowed, inv.name, others, fresh, w.name, p_def->>'description')
  ON CONFLICT (tenant_id, scope, name) DO UPDATE SET subject_type = EXCLUDED.subject_type, object_type = EXCLUDED.object_type, many = EXCLUDED.many,
    allowed = EXCLUDED.allowed, inverse_of = EXCLUDED.inverse_of, also_called = EXCLUDED.also_called, fresh_for = EXCLUDED.fresh_for,
    closed_when = EXCLUDED.closed_when, description = EXCLUDED.description, created_by = agentsql.principal(), created_at = clock_timestamp();
  PERFORM memory.recheck_scope(t, p_scope, format('changing %s', n));
  PERFORM memory.link_facts(t, p_scope);
  PERFORM memory.rules_changed(t, p_scope);
  RETURN n;
END $$;

CREATE OR REPLACE FUNCTION memory.drop_predicate(p_scope text, p_name text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text := agentsql.tenant(); n text := memory.pred_key(p_name); used text;
BEGIN
  PERFORM memory.require_reasoner(p_scope);
  IF NOT EXISTS (SELECT 1 FROM memory.predicates p WHERE p.tenant_id = t AND p.scope = p_scope AND p.name = n) THEN
    PERFORM agentsql.raise('MEM302', format('no predicate %s in %s', n, p_scope));
  END IF;
  SELECT x INTO used FROM (
    SELECT 'rule ' || r.name AS x FROM memory.rules r WHERE r.tenant_id = t AND r.scope = p_scope AND r.status = 'active' AND n = ANY (memory.rule_preds(r.ir))
    UNION ALL SELECT 'predicate ' || p.name FROM memory.predicates p WHERE p.tenant_id = t AND p.scope = p_scope AND n IN (p.closed_when, p.inverse_of)
    UNION ALL SELECT 'the mapping of tool ' || m.tool FROM memory.fact_mappings m, jsonb_array_elements(m.fields) f
      WHERE m.tenant_id = t AND m.scope = p_scope AND f->>'predicate' = n
    UNION ALL SELECT 'policy ' || pol FROM unnest(memory.policies_using(t, p_scope, n)) pol) u LIMIT 1;
  IF used IS NOT NULL THEN PERFORM agentsql.raise('MEM305', format('%s is used by %s', n, used)); END IF;
  DELETE FROM memory.predicates p WHERE p.tenant_id = t AND p.scope = p_scope AND p.name = n;
  PERFORM memory.link_facts(t, p_scope);
  PERFORM memory.rules_changed(t, p_scope);
END $$;

-- What rules are made of (predicates, rules, mappings, names) decides what is proven: ALTER on the scope, and never an
-- agent's own tool call.
CREATE OR REPLACE FUNCTION memory.require_reasoner(p_scope text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM memory.scopes s WHERE s.tenant_id = agentsql.tenant() AND s.name = p_scope) THEN
    PERFORM agentsql.raise('AS101', format('no memory scope "%s" here', p_scope));
  END IF;
  PERFORM agentsql.require('memory_scope', p_scope, 'ALTER');
  IF coalesce(current_setting('agentsql.tool_run', true), '') <> '' THEN
    PERFORM agentsql.raise('MEM303', 'an agent can propose a rule, but only a person changes predicates, rules, mappings and names');
  END IF;
END $$;

-- ---------------------------------------------------------------- names a person said are one

CREATE OR REPLACE FUNCTION memory.rebuild_names(p_tenant text, p_scope text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM memory.rule_names n WHERE n.tenant_id = p_tenant AND n.scope = p_scope;
  INSERT INTO memory.rule_names (tenant_id, scope, key, canon)
  WITH RECURSIVE pair AS (
    SELECT a, b FROM memory.rule_aliases WHERE tenant_id = p_tenant AND scope = p_scope
    UNION SELECT b, a FROM memory.rule_aliases WHERE tenant_id = p_tenant AND scope = p_scope),
  reach AS (SELECT a AS key, a AS other FROM pair UNION SELECT r.key, p.b FROM reach r JOIN pair p ON p.a = r.other)
  SELECT p_tenant, p_scope, key, min(other) FROM reach GROUP BY key;
  PERFORM memory.rules_changed(p_tenant, p_scope);
END $$;
CREATE OR REPLACE FUNCTION memory.alias_for_rules(p_scope text, p_a text, p_b text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE k1 text := memory.rule_key(p_a); k2 text := memory.rule_key(p_b);
BEGIN
  PERFORM memory.require_reasoner(p_scope);
  IF k1 = '' OR k2 = '' OR k1 = k2 THEN PERFORM agentsql.raise('MEM304', 'give two different names'); END IF;
  INSERT INTO memory.rule_aliases (scope, a, b) VALUES (p_scope, least(k1, k2), greatest(k1, k2)) ON CONFLICT DO NOTHING;
  PERFORM memory.rebuild_names(agentsql.tenant(), p_scope);
END $$;
CREATE OR REPLACE FUNCTION memory.unalias_for_rules(p_scope text, p_a text, p_b text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE k1 text := memory.rule_key(p_a); k2 text := memory.rule_key(p_b);
BEGIN
  PERFORM memory.require_reasoner(p_scope);
  DELETE FROM memory.rule_aliases x WHERE x.tenant_id = agentsql.tenant() AND x.scope = p_scope AND x.a = least(k1, k2) AND x.b = greatest(k1, k2);
  PERFORM memory.rebuild_names(agentsql.tenant(), p_scope);
END $$;

-- A memory scope is gone: whoever makes one of that name starts with an empty vocabulary.
CREATE OR REPLACE FUNCTION memory.drop_reasoning(p_tenant text, p_scope text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text;
BEGIN
  DELETE FROM memory.derived d USING memory.rules_state s WHERE s.tenant_id = p_tenant AND s.scope = p_scope AND d.set_id = s.set_id;
  FOREACH t IN ARRAY ARRAY['predicates', 'rules', 'rule_tests', 'fact_mappings', 'rule_aliases', 'rule_names', 'rule_problems', 'rules_state', 'rules_dirty', 'proofs', 'rule_suggestions', 'rests_on'] LOOP
    EXECUTE format('DELETE FROM memory.%I x WHERE x.tenant_id = $1 AND x.scope = $2', t) USING p_tenant, p_scope;
  END LOOP;
END $$;

-- ---------------------------------------------------------------- facts from tools

-- Whether what a tool said at a time is out of date by now: one of the facts it reports doesn't stay fresh that long.
CREATE OR REPLACE FUNCTION memory.facts_outdated(p_tenant text, p_tool text, p_at timestamptz) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM memory.fact_mappings m CROSS JOIN LATERAL jsonb_array_elements(m.fields) f
    JOIN memory.predicates p ON p.tenant_id = m.tenant_id AND p.scope = m.scope AND p.name = f->>'predicate'
    WHERE m.tenant_id = p_tenant AND m.tool = p_tool AND p_at + p.fresh_for <= clock_timestamp())
$$;

-- A tool whose result is whatever an agent or the open web wrote: its facts are never verified. An agent tool's answer is
-- a model's; code with no fixed body is the model's own; a tool that fetches the address it is given reads the web.
-- web_search and web_fetch are Pingu's; the option open_web (in the tool's sandbox settings) says so for others.
CREATE OR REPLACE FUNCTION memory.unverifiable_tool(t agentsql.tools) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT t.built_by_agent IS NOT NULL OR t.kind = 'agent' OR (t.kind = 'code' AND coalesce(btrim(t.body), '') = '')
      OR t.name IN ('web_fetch', 'web_search') OR coalesce(t.sandbox->>'open_web', '') = 'true'
      OR coalesce(t.target->>'url', t.target->'http'->>'url', '') ~ '^\s*(https?://)?[^/]*\{\{(?!env:)'
$$;

CREATE OR REPLACE FUNCTION memory.map_tool(p_scope text, p_tool text, p_subject text, p_fields jsonb) RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text := agentsql.tenant(); tl agentsql.tools; f jsonb; p memory.predicates; out jsonb := '[]'; arg text;
BEGIN
  PERFORM memory.require_reasoner(p_scope);
  SELECT * INTO tl FROM agentsql.tools x WHERE x.tenant_id = t AND x.name = p_tool AND x.is_current;
  IF tl.name IS NULL THEN PERFORM agentsql.raise('AS101', format('no tool "%s" here', p_tool)); END IF;
  PERFORM agentsql.require('tool', p_tool, 'ALTER');
  IF tl.side_effect <> 'read' THEN PERFORM agentsql.raise('MEM306', format('%s changes things: only a tool that reads can be mapped to facts', p_tool)); END IF;
  arg := substring(p_subject from '^:([a-zA-Z_][a-zA-Z0-9_]*)$');
  IF arg IS NOT NULL AND NOT coalesce(tl.params_schema->'properties' ? arg, false) THEN PERFORM agentsql.raise('MEM306', format('%s has no parameter %s', p_tool, arg)); END IF;
  IF arg IS NULL THEN PERFORM memory.check_path(p_subject); END IF;
  IF jsonb_array_length(p_fields) = 0 THEN PERFORM agentsql.raise('MEM306', 'map at least one predicate'); END IF;
  FOR f IN SELECT * FROM jsonb_array_elements(p_fields) LOOP
    p := memory.find_predicate(t, p_scope, f->>'predicate');
    IF p.name IS NULL THEN PERFORM agentsql.raise('MEM302', format('%s isn''t a declared predicate of %s', f->>'predicate', p_scope)); END IF;
    IF p.inverse_of IS NOT NULL THEN PERFORM agentsql.raise('MEM306', format('map %s instead of its inverse %s', p.inverse_of, p.name)); END IF;
    IF coalesce((f->>'each')::boolean, false) AND NOT p.many THEN PERFORM agentsql.raise('MEM306', format('EACH is for a MANY predicate, and %s has one value', p.name)); END IF;
    IF f ? 'path' THEN PERFORM memory.check_path(f->>'path'); ELSE PERFORM memory.rule_value(p, f->>'value'); END IF;
    out := out || jsonb_build_array(f || jsonb_build_object('predicate', p.name));
  END LOOP;
  INSERT INTO memory.fact_mappings (scope, tool, subject_expr, fields) VALUES (p_scope, p_tool, p_subject, out)
  ON CONFLICT (tenant_id, scope, tool) DO UPDATE SET subject_expr = EXCLUDED.subject_expr, fields = EXCLUDED.fields,
    created_by = agentsql.principal(), created_at = clock_timestamp();
END $$;
CREATE OR REPLACE FUNCTION memory.check_path(p text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM p::jsonpath;
EXCEPTION WHEN OTHERS THEN PERFORM agentsql.raise('MEM306', format('"%s" isn''t a JSON path like $.status', p));
END $$;
CREATE OR REPLACE FUNCTION memory.unmap_tool(p_scope text, p_tool text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM memory.require_reasoner(p_scope);
  DELETE FROM memory.fact_mappings m WHERE m.tenant_id = agentsql.tenant() AND m.scope = p_scope AND m.tool = p_tool;
  IF NOT FOUND THEN PERFORM agentsql.raise('MEM302', format('%s isn''t mapped to facts in %s', p_tool, p_scope)); END IF;
  DELETE FROM memory.rule_problems x WHERE x.tenant_id = agentsql.tenant() AND x.scope = p_scope AND x.kind = 'mapping' AND x.predicate = p_tool;
END $$;

-- One result into facts, all or nothing. An array of one-valued paths unwraps, so $.status reads a SQL tool's row.
CREATE OR REPLACE FUNCTION memory.map_result(m memory.fact_mappings, s agentsql.steps, p_trust int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_subject text; f jsonb; v jsonb; vals jsonb; form jsonb; objs text[]; p memory.predicates;
BEGIN
  v_subject := CASE WHEN m.subject_expr LIKE ':%' THEN s.args->>substr(m.subject_expr, 2) ELSE jsonb_path_query_first(s.result, m.subject_expr::jsonpath) #>> '{}' END;
  IF coalesce(btrim(v_subject), '') = '' THEN PERFORM agentsql.raise('MEM306', format('%s names no subject', m.subject_expr)); END IF;
  IF agentsql.contains_pii(v_subject) THEN PERFORM agentsql.raise('MEM201', 'facts must not contain personal data or secrets'); END IF;
  FOR f IN SELECT * FROM jsonb_array_elements(m.fields) LOOP
    IF f ? 'value' THEN vals := jsonb_build_array(f->'value');
    ELSE
      vals := jsonb_path_query_array(s.result, (f->>'path')::jsonpath);
      vals := (SELECT coalesce(jsonb_agg(x), '[]') FROM jsonb_array_elements(vals) x WHERE x <> 'null');
      IF NOT coalesce((f->>'each')::boolean, false) AND jsonb_array_length(vals) <> 1 THEN
        PERFORM agentsql.raise('MEM306', format('%s gave %s values for %s', f->>'path', jsonb_array_length(vals), f->>'predicate'));
      END IF;
    END IF;
    objs := '{}';
    FOR v IN SELECT * FROM jsonb_array_elements(vals) LOOP
      IF agentsql.contains_pii(v::text) OR agentsql.contains_secret(v::text) THEN PERFORM agentsql.raise('MEM201', 'facts must not contain personal data or secrets'); END IF;
      form := memory.rule_form(m.tenant_id, m.scope, v_subject, f->>'predicate', v);
      IF form IS NULL THEN PERFORM agentsql.raise('MEM302', format('%s isn''t declared any more', f->>'predicate')); END IF;
      objs := objs || (form->>'obj');
      PERFORM memory.put_fact(m.tenant_id, m.scope, form, p_trust, 1, 'tool', s.run_id, s.step_id, NULL);
    END LOOP;
    IF (f->>'each')::boolean THEN   -- the whole set: what isn't in it any more ends
      UPDATE memory.facts x SET valid_to = now() WHERE x.tenant_id = m.tenant_id AND x.scope = m.scope AND x.owner IS NULL AND x.valid_to IS NULL
         AND x.rule_pred = f->>'predicate' AND x.rule_subj = memory.rule_key(v_subject) AND x.trust <= p_trust AND NOT x.rule_obj = ANY (objs);
    END IF;
  END LOOP;
  DELETE FROM memory.rule_problems x WHERE x.tenant_id = m.tenant_id AND x.scope = m.scope AND x.kind = 'mapping' AND x.predicate = m.tool
     AND x.subject = memory.rule_key(v_subject);
END $$;

-- When a tool step commits, its result becomes facts. A result that can't be read never fails the step, but what the tool
-- said about that subject before is out of date from then on: it can still block, and no longer prove.
CREATE OR REPLACE FUNCTION memory.map_on_step() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE m memory.fact_mappings; tl agentsql.tools; prev text; err text; v_subject text;
BEGIN
  IF NEW.kind <> 'tool' OR NEW.status <> 'committed' OR OLD.status = 'committed' OR NEW.synthetic
     OR NEW.result IS NULL OR NEW.result IN ('null', '[]', '{}') THEN RETURN NULL; END IF;
  FOR m IN SELECT * FROM memory.fact_mappings x WHERE x.tenant_id = NEW.tenant_id AND x.tool = NEW.tool_name LOOP
    IF tl.name IS NULL THEN
      IF (SELECT r.sandbox_mode FROM agentsql.runs r WHERE r.run_id = NEW.run_id) <> 'live' THEN RETURN NULL; END IF;
      SELECT * INTO tl FROM agentsql.tools x WHERE x.tenant_id = NEW.tenant_id AND x.name = NEW.tool_name AND (x.version = NEW.tool_version OR (NEW.tool_version IS NULL AND x.is_current));
      IF tl.name IS NULL OR tl.side_effect <> 'read' THEN RETURN NULL; END IF;
    END IF;
    prev := coalesce(current_setting('agentsql.internal', true), '');
    PERFORM set_config('agentsql.internal', '1', true);
    BEGIN
      PERFORM memory.map_result(m, NEW, CASE WHEN memory.unverifiable_tool(tl) THEN 1 ELSE 3 END);
    EXCEPTION WHEN OTHERS THEN
      err := SQLERRM;
      v_subject := memory.rule_key(coalesce(CASE WHEN m.subject_expr LIKE ':%' THEN NEW.args->>substr(m.subject_expr, 2) ELSE jsonb_path_query_first(NEW.result, m.subject_expr::jsonpath) #>> '{}' END, ''));
      UPDATE memory.facts x SET observed_at = '-infinity' WHERE x.tenant_id = m.tenant_id AND x.scope = m.scope AND x.owner IS NULL AND x.valid_to IS NULL
         AND x.rule_subj = v_subject AND x.rule_pred IN (SELECT f->>'predicate' FROM jsonb_array_elements(m.fields) f) AND x.source = 'tool';
      PERFORM memory.note_problem(m.tenant_id, m.scope, 'mapping', m.tool, v_subject, NULL, err, NEW.run_id, NEW.step_id);
    END;
    PERFORM set_config('agentsql.internal', prev, true);
  END LOOP;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS map_step ON agentsql.steps;
CREATE TRIGGER map_step AFTER UPDATE OF status ON agentsql.steps FOR EACH ROW EXECUTE FUNCTION memory.map_on_step();
