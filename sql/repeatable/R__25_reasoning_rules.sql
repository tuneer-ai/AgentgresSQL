-- Rules over facts (docs/design/21-neurosymbolic-reasoning.md): the rule language, what follows from the facts, verdicts
-- and proofs, rule tests, and rules that agents propose. The vocabulary and trust are in R__24.

-- ---------------------------------------------------------------- the rule language

CREATE OR REPLACE FUNCTION memory.rule_tokens(p_text text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(array_agg(m[1] ORDER BY n), '{}') FROM regexp_matches(coalesce(p_text, ''),
    '(:-|<>|!=|<=|>=|=|<|>|\(|\)|,|\.(?!\d)|''(?:[^'']|'''')*''|-?\d+(?:\.\d+)?|[A-Za-z_][A-Za-z0-9_]*|\S)', 'g') WITH ORDINALITY AS x(m, n)
$$;

-- What went wrong while reading a rule, with where it was.
CREATE OR REPLACE FUNCTION memory.rule_syntax(p_tokens text[], p_at int, p_what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentsql.raise('MEM310', format('expected %s %s', p_what, CASE WHEN p_at > cardinality(p_tokens) THEN 'at the end'
    ELSE format('at "%s"', array_to_string(p_tokens[p_at:least(p_at + 3, cardinality(p_tokens))], ' ')) END));
END $$;

-- X is a variable; 'text', 5 and true are values.
CREATE OR REPLACE FUNCTION memory.rule_term(p_tokens text[], p_at int) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE k text := coalesce(p_tokens[p_at], '');
BEGIN
  IF k = '_' THEN RETURN jsonb_build_object('v', '_' || p_at); END IF;
  IF k ~ '^[A-Z][A-Za-z0-9_]*$' THEN RETURN jsonb_build_object('v', k); END IF;
  IF k ~ '^''' AND length(k) > 1 THEN RETURN jsonb_build_object('c', replace(substr(k, 2, length(k) - 2), '''''', '''')); END IF;
  IF k ~ '^-?\d' OR k IN ('true', 'false') THEN RETURN jsonb_build_object('c', k); END IF;
  PERFORM memory.rule_syntax(p_tokens, p_at, 'a variable (starting with a capital) or a value (in quotes)');
  RETURN NULL;
END $$;

-- A list of premises, facts or comparisons from p_from to p_to: [{pred, s, o?, not?} | {op, l, r}].
CREATE OR REPLACE FUNCTION memory.rule_literals(p_tokens text[], p_from int, p_to int) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE i int := p_from; out jsonb := '[]'; lit jsonb; neg boolean; op text;
BEGIN
  IF p_from > p_to THEN PERFORM memory.rule_syntax(p_tokens, p_from, 'something like status(X, ''down'')'); END IF;
  LOOP
    neg := i < p_to AND lower(p_tokens[i]) = 'not' AND p_tokens[i + 1] <> '(';
    IF neg THEN i := i + 1; END IF;
    IF i < p_to AND p_tokens[i + 1] = '(' THEN
      IF p_tokens[i] !~ '^[A-Za-z_][A-Za-z0-9_]*$' THEN PERFORM memory.rule_syntax(p_tokens, i, 'a predicate'); END IF;
      lit := jsonb_build_object('pred', lower(p_tokens[i]), 's', memory.rule_term(p_tokens, i + 2));
      i := i + 3;
      IF i <= p_to AND p_tokens[i] = ',' THEN lit := lit || jsonb_build_object('o', memory.rule_term(p_tokens, i + 1)); i := i + 2; END IF;
      IF i > p_to OR p_tokens[i] <> ')' THEN PERFORM memory.rule_syntax(p_tokens, i, '")"'); END IF;
      IF neg THEN lit := lit || '{"not": true}'; END IF;
      i := i + 1;
    ELSE
      IF neg THEN PERFORM memory.rule_syntax(p_tokens, i, 'a predicate after not'); END IF;
      lit := jsonb_build_object('l', memory.rule_term(p_tokens, i)); op := p_tokens[i + 1];
      IF i + 2 > p_to OR op NOT IN ('=', '<>', '!=', '<', '<=', '>', '>=') THEN
        PERFORM memory.rule_syntax(p_tokens, i + 1, 'a comparison, or "(" after a predicate');
      END IF;
      lit := lit || jsonb_build_object('op', replace(op, '!=', '<>'), 'r', memory.rule_term(p_tokens, i + 2));
      i := i + 3;
    END IF;
    out := out || jsonb_build_array(lit);
    EXIT WHEN i > p_to;
    IF p_tokens[i] <> ',' THEN PERFORM memory.rule_syntax(p_tokens, i, '","'); END IF;
    i := i + 1;
    IF i > p_to THEN PERFORM memory.rule_syntax(p_tokens, i, 'another one after ","'); END IF;
  END LOOP;
  RETURN out;
END $$;

-- head(X) :- premise(X, Y), …  →  {head, body}
CREATE OR REPLACE FUNCTION memory.parse_rule(p_text text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE k text[] := memory.rule_tokens(p_text); n int := cardinality(k); a int := array_position(k, ':-'); head jsonb;
BEGIN
  IF n > 0 AND k[n] = '.' THEN n := n - 1; END IF;
  IF a IS NULL THEN PERFORM agentsql.raise('MEM310', 'a rule is written conclusion(X) :- premise(X, Y), other(Y)'); END IF;
  head := memory.rule_literals(k, 1, a - 1);
  IF jsonb_array_length(head) <> 1 OR head->0 ? 'not' OR NOT head->0 ? 'pred' THEN PERFORM agentsql.raise('MEM310', 'a rule has one conclusion, without not'); END IF;
  RETURN jsonb_build_object('head', head->0, 'body', memory.rule_literals(k, a + 1, n));
END $$;

CREATE OR REPLACE FUNCTION memory.rule_preds(p_ir jsonb) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  SELECT array_agg(DISTINCT x->>'pred') FROM (SELECT p_ir->'head' AS x UNION ALL SELECT jsonb_array_elements(p_ir->'body')) q WHERE x ? 'pred'
$$;
CREATE OR REPLACE FUNCTION memory.is_positive(q jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT q ? 'pred' AND NOT q ? 'not' $$;

CREATE OR REPLACE FUNCTION memory.atom_text(p_pred text, p_subject text, p_object text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT p_pred || '(' || p_subject || CASE WHEN p_object = 'true' THEN '' ELSE ', ' || p_object END || ')'
$$;
CREATE OR REPLACE FUNCTION memory.term_text(t jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT regexp_replace(coalesce(t->>'v', t->>'c'), '^_\d+$', '_')
$$;
CREATE OR REPLACE FUNCTION memory.literal_text(q jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN q ? 'op' THEN concat_ws(' ', memory.term_text(q->'l'), q->>'op', memory.term_text(q->'r'))
    ELSE CASE WHEN q ? 'not' THEN 'not ' ELSE '' END || memory.atom_text(q->>'pred', memory.term_text(q->'s'), memory.term_text(q->'o')) END
$$;

-- A premise, conclusion or fact against the vocabulary: names and inverses settled, values in the form rules compare,
-- and the types of its variables. Returns {atom, types: {X: service}}.
CREATE OR REPLACE FUNCTION memory.check_atom(p_tenant text, p_scope text, a jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE p memory.predicates := memory.find_predicate(p_tenant, p_scope, a->>'pred'); types jsonb := '{}'; s jsonb := a->'s'; o jsonb := a->'o'; t jsonb;
BEGIN
  IF p.name IS NULL THEN PERFORM agentsql.raise('MEM302', format('%s isn''t a declared predicate of %s', a->>'pred', p_scope)); END IF;
  IF p.object_type IS NULL AND o IS NOT NULL THEN PERFORM agentsql.raise('MEM311', format('%s is yes or no: write %s(X)', p.name, p.name)); END IF;
  IF p.object_type IS NOT NULL AND o IS NULL THEN PERFORM agentsql.raise('MEM311', format('%s relates two things: write %s(X, Y)', p.name, p.name)); END IF;
  IF p.inverse_of IS NOT NULL THEN p := memory.find_predicate(p_tenant, p_scope, p.inverse_of); t := s; s := o; o := t; END IF;
  IF s ? 'c' THEN s := jsonb_build_object('c', memory.rule_key(s->>'c'), 'name', true); ELSE types := jsonb_build_object(s->>'v', p.subject_type); END IF;
  IF o IS NULL THEN o := '{"c": "true"}';
  ELSIF o ? 'c' THEN o := jsonb_build_object('c', memory.rule_value(p, o->>'c')) || CASE WHEN memory.is_value_type(p.object_type) THEN '{}'::jsonb ELSE '{"name": true}' END;
  ELSE types := memory.merge_types(types, jsonb_build_object(o->>'v', p.object_type));
  END IF;
  RETURN jsonb_build_object('atom', a || jsonb_build_object('pred', p.name, 's', s, 'o', o), 'types', types);
END $$;
CREATE OR REPLACE FUNCTION memory.merge_types(p_a jsonb, p_b jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE k text; ty text;
BEGIN
  FOR k, ty IN SELECT * FROM jsonb_each_text(p_b) LOOP
    IF p_a ? k AND p_a->>k <> ty THEN PERFORM agentsql.raise('MEM311', format('%s can''t be both a %s and a %s', k, p_a->>k, ty)); END IF;
  END LOOP;
  RETURN p_a || p_b;
END $$;

-- Numbers with numbers, names with names, text with text.
CREATE OR REPLACE FUNCTION memory.check_comparison(q jsonb, p_types jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE lt text := p_types->>(q->'l'->>'v'); rt text := p_types->>(q->'r'->>'v'); lc text := q->'l'->>'c'; rc text := q->'r'->>'c'; num boolean; thing boolean;
BEGIN
  IF lt <> rt THEN PERFORM agentsql.raise('MEM311', format('a %s can''t be compared with a %s', lt, rt)); END IF;
  num := coalesce(lt, rt) IS NOT DISTINCT FROM 'numeric';
  IF num AND (memory.rule_num(coalesce(lc, '0')) IS NULL OR memory.rule_num(coalesce(rc, '0')) IS NULL) THEN
    PERFORM agentsql.raise('MEM311', format('"%s" isn''t a number', coalesce(rc, lc)));
  END IF;
  IF NOT num AND q->>'op' NOT IN ('=', '<>') THEN PERFORM agentsql.raise('MEM311', format('%s compares numbers', q->>'op')); END IF;
  thing := NOT num AND NOT memory.is_value_type(coalesce(lt, rt, 'text'));
  IF thing AND lc IS NOT NULL THEN q := q || jsonb_build_object('l', jsonb_build_object('c', memory.rule_key(lc), 'name', true)); END IF;
  IF thing AND rc IS NOT NULL THEN q := q || jsonb_build_object('r', jsonb_build_object('c', memory.rule_key(rc), 'name', true)); END IF;
  RETURN q || jsonb_build_object('num', num);
END $$;

-- A parsed rule against the vocabulary: the form it is stored and run in, or an error that says what to change.
CREATE OR REPLACE FUNCTION memory.check_rule(p_tenant text, p_scope text, p_ir jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE types jsonb := '{}'; body jsonb := '[]'; head jsonb := p_ir->'head'; x jsonb; c jsonb; p memory.predicates; bound text[]; loose text; linked text[]; n int; edges jsonb;
BEGIN
  FOR x IN SELECT * FROM jsonb_array_elements(p_ir->'body') LOOP
    IF x ? 'pred' THEN
      IF x->>'pred' = 'contradiction' THEN PERFORM agentsql.raise('MEM311', 'contradiction is a conclusion, not a premise'); END IF;
      c := memory.check_atom(p_tenant, p_scope, x); types := memory.merge_types(types, c->'types'); x := c->'atom';
      IF x ? 'not' THEN
        p := memory.find_predicate(p_tenant, p_scope, x->>'pred');
        IF p.closed_when IS NULL THEN
          PERFORM agentsql.raise('MEM312', format('not %s(…): nothing being recorded doesn''t mean no. Declare %s CLOSED WHEN a predicate that says it was checked', p.name, p.name));
        END IF;
      END IF;
    END IF;
    body := body || jsonb_build_array(x);
  END LOOP;
  IF (SELECT count(*) FROM jsonb_array_elements(body) q WHERE q ? 'pred') > 6 THEN
    PERFORM agentsql.raise('MEM311', 'a rule has at most 6 premises: split it with a predicate in between');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(body) q WHERE memory.is_positive(q)) THEN
    PERFORM agentsql.raise('MEM311', 'a rule needs at least one premise that says something is so');
  END IF;
  IF head->>'pred' = 'contradiction' THEN
    IF head ? 'o' THEN PERFORM agentsql.raise('MEM311', 'write contradiction(X)'); END IF;
    head := head || jsonb_build_object('o', '{"c": "true"}'::jsonb)
      || CASE WHEN head->'s' ? 'c' THEN jsonb_build_object('s', jsonb_build_object('c', memory.rule_key(head->'s'->>'c'), 'name', true)) ELSE '{}'::jsonb END;
  ELSE
    c := memory.check_atom(p_tenant, p_scope, head); types := memory.merge_types(types, c->'types'); head := c->'atom';
  END IF;
  -- every variable stands for something a premise found
  bound := ARRAY(SELECT v FROM jsonb_array_elements(body) q, unnest(ARRAY[q->'s'->>'v', q->'o'->>'v']) v WHERE memory.is_positive(q) AND v IS NOT NULL);
  SELECT v INTO loose FROM (SELECT unnest(ARRAY[head->'s'->>'v', head->'o'->>'v']) v UNION ALL
    SELECT unnest(ARRAY[q->'s'->>'v', q->'o'->>'v', q->'l'->>'v', q->'r'->>'v']) FROM jsonb_array_elements(body) q WHERE NOT memory.is_positive(q)) z
    WHERE v IS NOT NULL AND NOT v = ANY (bound) LIMIT 1;
  IF loose IS NOT NULL THEN
    PERFORM agentsql.raise('MEM311', format('%s isn''t in any premise that says something is so, so it could be anything', regexp_replace(loose, '^_\d+$', '_')));
  END IF;
  -- premises that share no variable would pair everything with everything
  edges := (SELECT jsonb_agg(jsonb_build_array(coalesce(q->'s'->>'v', q->'o'->>'v'), coalesce(q->'o'->>'v', q->'s'->>'v'))) FROM jsonb_array_elements(body) q
             WHERE memory.is_positive(q) AND (q->'s' ? 'v' OR q->'o' ? 'v'));
  IF edges IS NOT NULL THEN
    WITH RECURSIVE e AS (SELECT el->>0 AS a, el->>1 AS b FROM jsonb_array_elements(edges) el UNION SELECT el->>1, el->>0 FROM jsonb_array_elements(edges) el),
      r AS (SELECT edges->0->>0 AS v UNION SELECT e.b FROM r JOIN e ON e.a = r.v)
    SELECT array_agg(v) INTO linked FROM r;
    IF NOT bound <@ linked THEN PERFORM agentsql.raise('MEM311', 'every premise must share a variable with the others, or it would pair everything with everything'); END IF;
  END IF;
  body := (SELECT jsonb_agg(CASE WHEN q ? 'op' THEN memory.check_comparison(q, types) ELSE q END ORDER BY k) FROM jsonb_array_elements(body) WITH ORDINALITY z(q, k));
  RETURN jsonb_build_object('head', head, 'body', body);
END $$;

-- The predicates whose conclusions rest on not, directly or through others.
CREATE OR REPLACE FUNCTION memory.not_preds(p_rules jsonb) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  WITH RECURSIVE r AS (SELECT x->'ir'->'head'->>'pred' AS h, y->>'pred' AS b, y ? 'not' AS neg FROM jsonb_array_elements(p_rules) x, jsonb_array_elements(x->'ir'->'body') y WHERE y ? 'pred'),
  n AS (SELECT h FROM r WHERE neg UNION SELECT r.h FROM r JOIN n ON n.h = r.b)
  SELECT coalesce(array_agg(DISTINCT h), '{}') FROM n
$$;

-- With one not, what isn't trusted can only block. With two, it would block what blocks, and so enable.
CREATE OR REPLACE FUNCTION memory.check_rule_set(p_rules jsonb) RETURNS void LANGUAGE plpgsql AS $$
DECLARE neg text[] := memory.not_preds(p_rules); bad record;
BEGIN
  SELECT x->>'name' AS rule, y->>'pred' AS pred INTO bad FROM jsonb_array_elements(p_rules) x, jsonb_array_elements(x->'ir'->'body') y
   WHERE y ? 'not' AND y->>'pred' = ANY (neg) LIMIT 1;
  IF FOUND THEN
    PERFORM agentsql.raise('MEM312', format('rule %s uses not %s(…), but %s already rests on a not: something untrusted could then allow instead of block', bad.rule, bad.pred, bad.pred));
  END IF;
  IF 'contradiction' = ANY (neg) THEN PERFORM agentsql.raise('MEM312', 'a contradiction can''t rest on not, directly or through another rule'); END IF;
END $$;

-- The scope's active rules as [{name, version, ir}], with p_add in place of (or besides) the one of its name.
CREATE OR REPLACE FUNCTION memory.active_rules(p_tenant text, p_scope text, p_add jsonb DEFAULT NULL) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('name', r.name, 'version', r.version, 'ir', r.ir) ORDER BY r.name), '[]') || CASE WHEN p_add IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(p_add) END
  FROM memory.rules r WHERE r.tenant_id = p_tenant AND r.scope = p_scope AND r.status = 'active' AND r.name IS DISTINCT FROM p_add->>'name'
$$;

-- ---------------------------------------------------------------- deriving

CREATE OR REPLACE FUNCTION memory.term_sql(p_tenant text, p_scope text, t jsonb, p_vars jsonb) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN t ? 'v' THEN p_vars->>(t->>'v') WHEN t ? 'name' THEN quote_literal(memory.canon_name(p_tenant, p_scope, t->>'c')) ELSE quote_literal(t->>'c') END
$$;

-- The FROM and WHERE of a rule's premises over one set ($1). Only declared names and quoted values go in.
-- p_delta: the premise that must be new in round $2.
CREATE OR REPLACE FUNCTION memory.premises_sql(p_tenant text, p_scope text, p_body jsonb, p_delta int DEFAULT NULL,
                                               OUT froms text, OUT wheres text, OUT vars jsonb, OUT n int, OUT owner text)
LANGUAGE plpgsql STABLE AS $$
DECLARE q jsonb; w text[] := '{}'; f text[] := '{}'; a text; col text; t jsonb; own text[] := '{}'; i int;
BEGIN
  vars := '{}'; n := 0;
  FOR q IN SELECT * FROM jsonb_array_elements(p_body) x WHERE memory.is_positive(x) LOOP
    a := 'a' || n; f := f || ('memory.derived ' || a); own := own || (a || '.owner');
    w := w || format('%s.set_id = $1 AND %s.predicate = %L', a, a, q->>'pred');
    IF n = p_delta THEN w := w || format('%s.round = $2', a); END IF;
    FOREACH col IN ARRAY ARRAY['subject', 'object'] LOOP
      t := CASE col WHEN 'subject' THEN q->'s' ELSE q->'o' END;
      IF t ? 'v' AND NOT vars ? (t->>'v') THEN vars := vars || jsonb_build_object(t->>'v', a || '.' || col);
      ELSE w := w || format('%s.%s = %s', a, col, memory.term_sql(p_tenant, p_scope, t, vars)); END IF;
    END LOOP;
    n := n + 1;
  END LOOP;
  owner := CASE WHEN n = 1 THEN own[1] ELSE format('coalesce(%s)', array_to_string(own, ', ')) END;
  FOR i IN 1..CASE WHEN n > 1 THEN n ELSE 0 END LOOP
    w := w || format('(%s IS NULL OR %s = %s)', own[i], own[i], owner);   -- shared, or one owner's
  END LOOP;
  FOR q IN SELECT * FROM jsonb_array_elements(p_body) x WHERE x ? 'op' LOOP
    w := w || format(CASE WHEN (q->>'num')::boolean THEN 'memory.rule_num(%s) %s memory.rule_num(%s)' ELSE '%s %s %s' END,
      memory.term_sql(p_tenant, p_scope, q->'l', vars), q->>'op', memory.term_sql(p_tenant, p_scope, q->'r', vars));
  END LOOP;
  FOR q IN SELECT * FROM jsonb_array_elements(p_body) x WHERE x ? 'not' LOOP
    w := w || format('NOT EXISTS (SELECT 1 FROM memory.derived x WHERE x.set_id = $1 AND x.predicate = %L AND x.subject = %s AND x.object = %s AND (x.owner IS NULL OR x.owner = %s))',
      q->>'pred', memory.term_sql(p_tenant, p_scope, q->'s', vars), memory.term_sql(p_tenant, p_scope, q->'o', vars), owner);
  END LOOP;
  froms := array_to_string(f, ', '); wheres := array_to_string(w, ' AND ');
END $$;

-- not p(X) also needs what p is CLOSED WHEN: nobody having looked isn't a no.
CREATE OR REPLACE FUNCTION memory.with_witnesses(p_tenant text, p_scope text, p_body jsonb) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT p_body || coalesce((SELECT jsonb_agg(DISTINCT jsonb_build_object('pred', p.closed_when, 's', q->'s', 'o', '{"c": "true"}'::jsonb))
    FROM jsonb_array_elements(p_body) q JOIN memory.predicates p ON p.tenant_id = p_tenant AND p.scope = p_scope AND p.name = q->>'pred' WHERE q ? 'not'), '[]')
$$;

-- One rule as an INSERT of its conclusions: $1 the set, $2 the round whose news premise p_delta must be, $3 this round,
-- $4 the most combinations to look at. The best proof of a conclusion is kept: the most trusted weakest premise, then the
-- most confident. It is replaced only by a strictly better one, so no proof can rest on itself.
CREATE OR REPLACE FUNCTION memory.rule_sql(p_tenant text, p_scope text, p_rule jsonb, p_delta int, p_by_not boolean) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE body jsonb := memory.with_witnesses(p_tenant, p_scope, p_rule->'ir'->'body'); s record; head jsonb := p_rule->'ir'->'head'; absent text;
BEGIN
  SELECT * INTO s FROM memory.premises_sql(p_tenant, p_scope, body, p_delta);
  SELECT coalesce(string_agg(format('memory.atom_text(%L, %s, %s)', q->>'pred', memory.term_sql(p_tenant, p_scope, q->'s', s.vars), memory.term_sql(p_tenant, p_scope, q->'o', s.vars)), ', '), '')
    INTO absent FROM jsonb_array_elements(body) q WHERE q ? 'not';
  RETURN format($q$
    WITH c AS MATERIALIZED (
      SELECT %1$s AS s, %2$s AS o, %3$s AS ow, w.t, w.c, ARRAY[%4$s]::uuid[] AS pr, ARRAY[%5$s]::text[] AS ab
        FROM %6$s CROSS JOIN LATERAL (SELECT q.t, q.c FROM (VALUES %7$s) q(t, c) ORDER BY q.t, q.c LIMIT 1) w
       WHERE $2::int IS NOT NULL AND %8$s LIMIT $4),
    i AS (
      INSERT INTO memory.derived AS d (set_id, predicate, subject, object, trust, confidence, owner, rule, rule_version, premises, absent, by_not, round)
      SELECT DISTINCT ON (s, o, ow) $1, %9$L, s, o, t, c, ow, %10$L, %11$s, pr, ab, %12$L::boolean, $3 FROM c ORDER BY s, o, ow, t DESC, c DESC
      ON CONFLICT (set_id, predicate, subject, object, (coalesce(owner, ''))) DO UPDATE SET trust = EXCLUDED.trust, confidence = EXCLUDED.confidence, fact_id = NULL,
        rule = EXCLUDED.rule, rule_version = EXCLUDED.rule_version, premises = EXCLUDED.premises, absent = EXCLUDED.absent, by_not = EXCLUDED.by_not, round = EXCLUDED.round
      WHERE (d.trust, d.confidence) < (EXCLUDED.trust, EXCLUDED.confidence) RETURNING 1)
    SELECT (SELECT count(*) FROM c), (SELECT count(*) FROM i) $q$,
    memory.term_sql(p_tenant, p_scope, head->'s', s.vars), memory.term_sql(p_tenant, p_scope, head->'o', s.vars), s.owner,
    (SELECT string_agg(format('a%s.id', g), ', ') FROM generate_series(0, s.n - 1) g), absent, s.froms,
    (SELECT string_agg(format('(a%s.trust, a%s.confidence)', g, g), ', ') FROM generate_series(0, s.n - 1) g), s.wheres,
    head->>'pred', p_rule->>'name', coalesce(p_rule->>'version', 'NULL'), p_by_not);
END $$;

-- A scope's limit (memory scope options max_derived, max_rule_rounds, max_rule_seconds) or its default.
CREATE OR REPLACE FUNCTION memory.rule_limit(p_tenant text, p_scope text, p_name text) RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT memory.scope_opt(p_scope, p_name, CASE p_name WHEN 'max_derived' THEN 100000 WHEN 'max_rule_rounds' THEN 200 WHEN 'max_rule_seconds' THEN 5 END, p_tenant)
$$;

-- Everything that follows from a set's facts by these rules: semi-naive, in two layers (what rests on not comes last, and
-- check_rule_set allows no deeper). The planner has no statistics for a set it is still filling and would choose nested
-- loops, 30 times slower at 2,000 services; turning them off makes it expect a huge cost, which sets off JIT compilation.
CREATE OR REPLACE FUNCTION memory.run_rules(p_set uuid, p_tenant text, p_scope text, p_rules jsonb) RETURNS int LANGUAGE plpgsql
SET enable_nestloop = off SET jit = off AS $$
DECLARE neg text[] := memory.not_preds(p_rules); layer int; r jsonb; news bigint; got bigint; seen bigint; rnd int := 0; total bigint := 0; prems text[]; heads text[]; d int; first boolean;
  t0 timestamptz := clock_timestamp(); max_rows numeric := memory.rule_limit(p_tenant, p_scope, 'max_derived');
  max_rounds numeric := memory.rule_limit(p_tenant, p_scope, 'max_rule_rounds'); max_s numeric := memory.rule_limit(p_tenant, p_scope, 'max_rule_seconds');
BEGIN
  FOR layer IN 0..1 LOOP
    heads := ARRAY(SELECT DISTINCT x->'ir'->'head'->>'pred' FROM jsonb_array_elements(p_rules) x WHERE (x->'ir'->'head'->>'pred' = ANY (neg)) = (layer = 1));
    first := true;
    LOOP
      EXIT WHEN cardinality(heads) = 0;
      rnd := rnd + 1; news := 0;
      IF rnd > max_rounds THEN PERFORM agentsql.raise('MEM320', format('the rules needed more than %s rounds', max_rounds)); END IF;
      FOR r IN SELECT x FROM jsonb_array_elements(p_rules) x WHERE x->'ir'->'head'->>'pred' = ANY (heads) LOOP
        prems := ARRAY(SELECT y->>'pred' FROM jsonb_array_elements(memory.with_witnesses(p_tenant, p_scope, r->'ir'->'body')) WITH ORDINALITY z(y, k) WHERE memory.is_positive(y) ORDER BY k);
        FOR d IN 0..CASE WHEN first THEN 0 ELSE cardinality(prems) - 1 END LOOP
          CONTINUE WHEN NOT first AND NOT prems[d + 1] = ANY (heads);
          EXECUTE memory.rule_sql(p_tenant, p_scope, r, CASE WHEN first THEN NULL ELSE d END, layer = 1) INTO seen, got USING p_set, rnd - 1, rnd, (10 * max_rows)::bigint;
          news := news + got; total := total + got;
          IF seen >= 10 * max_rows OR total > max_rows THEN
            PERFORM agentsql.raise('MEM320', format('rule %s concludes too much (more than %s conclusions in %s)', r->>'name', max_rows, p_scope));
          END IF;
          IF extract(epoch FROM clock_timestamp() - t0) > max_s THEN PERFORM agentsql.raise('MEM320', format('the rules took more than %s seconds, at rule %s', max_s, r->>'name')); END IF;
        END LOOP;
      END LOOP;
      first := false;
      EXIT WHEN news = 0;
    END LOOP;
  END LOOP;
  -- Two values where there can be one. A conclusion that rests on not doesn't count: something untrusted could take it away again.
  INSERT INTO memory.derived (set_id, predicate, subject, object, trust, confidence, owner, premises, round)
  SELECT DISTINCT ON (a.subject, coalesce(a.owner, b.owner)) p_set, 'contradiction', a.subject, 'true', least(a.trust, b.trust), least(a.confidence, b.confidence),
         coalesce(a.owner, b.owner), ARRAY[a.id, b.id], rnd + 1
    FROM memory.derived a JOIN memory.derived b ON b.set_id = p_set AND b.predicate = a.predicate AND b.subject = a.subject AND b.object > a.object
    JOIN memory.predicates p ON p.tenant_id = p_tenant AND p.scope = p_scope AND p.name = a.predicate AND NOT p.many
   WHERE a.set_id = p_set AND NOT a.by_not AND NOT b.by_not AND (a.owner IS NULL OR b.owner IS NULL OR a.owner = b.owner)
   ORDER BY a.subject, coalesce(a.owner, b.owner), least(a.trust, b.trust) DESC
  ON CONFLICT DO NOTHING;
  RETURN rnd;
END $$;

-- The scope's current facts into a set, under the names a person said are one. p_at: as they were then (to try a proposed
-- rule on the past), when freshness doesn't apply.
CREATE OR REPLACE FUNCTION memory.load_facts(p_set uuid, p_tenant text, p_scope text, p_at timestamptz DEFAULT NULL) RETURNS void LANGUAGE sql AS $$
  INSERT INTO memory.derived (set_id, id, predicate, subject, object, trust, confidence, owner, fact_id)
  SELECT DISTINCT ON (x.pred, x.s, x.o, x.owner) p_set, x.fact_id, x.pred, x.s, x.o, x.t, x.confidence, x.owner, x.fact_id FROM (
    SELECT f.fact_id, f.rule_pred AS pred, coalesce(ns.canon, f.rule_subj) AS s, f.confidence, f.owner,
           CASE WHEN p.object_type IS NULL OR memory.is_value_type(p.object_type) THEN f.rule_obj ELSE coalesce(no.canon, f.rule_obj) END AS o,
           CASE WHEN p_at IS NOT NULL THEN f.trust
                WHEN f.fact_id::text IN (SELECT l.ref FROM memory.outdated(p_tenant, p_scope) l WHERE l.kind = 'fact') THEN 0   -- worked out from what has changed
                WHEN f.observed_at = '-infinity' OR coalesce(f.observed_at, f.valid_from) + p.fresh_for <= clock_timestamp() THEN 0 ELSE f.trust END AS t
      FROM memory.facts f JOIN memory.predicates p ON p.tenant_id = f.tenant_id AND p.scope = f.scope AND p.name = f.rule_pred
      LEFT JOIN memory.rule_names ns ON ns.tenant_id = f.tenant_id AND ns.scope = f.scope AND ns.key = f.rule_subj
      LEFT JOIN memory.rule_names no ON no.tenant_id = f.tenant_id AND no.scope = f.scope AND no.key = f.rule_obj
     WHERE f.tenant_id = p_tenant AND f.scope = p_scope AND f.rule_pred IS NOT NULL
       AND CASE WHEN p_at IS NULL THEN f.valid_to IS NULL ELSE f.valid_from <= p_at AND (f.valid_to IS NULL OR f.valid_to > p_at) END) x
   ORDER BY x.pred, x.s, x.o, x.owner, x.t DESC, x.confidence DESC
$$;

-- The set of what holds in a scope now, derived again if anything changed or went out of date since. NULL when the rules
-- couldn't be run (rules_state says why).
CREATE OR REPLACE FUNCTION memory.current_set(p_tenant text, p_scope text) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE st memory.rules_state; s uuid; t0 timestamptz; n int; err text; i int;
BEGIN
  PERFORM agentsql.require_trusted('current_set');
  FOR i IN 1..2 LOOP   -- once without the lock, then with it, in case someone else has just done it
    SELECT * INTO st FROM memory.rules_state x WHERE x.tenant_id = p_tenant AND x.scope = p_scope;
    IF FOUND AND coalesce(st.next_expiry > clock_timestamp(), true) AND NOT EXISTS (SELECT 1 FROM memory.rules_dirty x WHERE x.tenant_id = p_tenant AND x.scope = p_scope) THEN
      RETURN st.set_id;
    END IF;
    IF i = 1 THEN PERFORM pg_advisory_xact_lock(hashtext('agentsql.rules'), hashtext(p_tenant || '/' || p_scope)); END IF;
  END LOOP;
  t0 := clock_timestamp(); s := gen_random_uuid();
  DELETE FROM memory.rules_dirty x WHERE x.tenant_id = p_tenant AND x.scope = p_scope;
  BEGIN
    PERFORM memory.load_facts(s, p_tenant, p_scope);
    PERFORM memory.run_rules(s, p_tenant, p_scope, memory.active_rules(p_tenant, p_scope));
  EXCEPTION WHEN OTHERS THEN err := regexp_replace(SQLERRM, '^MEM\d+: ', ''); s := NULL;
  END;
  DELETE FROM memory.derived x WHERE x.set_id = st.set_id;
  SELECT count(*) INTO n FROM memory.derived x WHERE x.set_id = s;
  INSERT INTO memory.rules_state (tenant_id, scope, set_id, status, error, next_expiry, derived_at, ms, rows)
  VALUES (p_tenant, p_scope, s, CASE WHEN err IS NULL THEN 'ok' ELSE 'failed' END, err,
    (SELECT min(coalesce(f.observed_at, f.valid_from) + p.fresh_for) FROM memory.facts f JOIN memory.predicates p ON p.tenant_id = f.tenant_id AND p.scope = f.scope AND p.name = f.rule_pred
      WHERE f.tenant_id = p_tenant AND f.scope = p_scope AND f.valid_to IS NULL AND p.fresh_for IS NOT NULL AND f.observed_at IS DISTINCT FROM '-infinity'
        AND coalesce(f.observed_at, f.valid_from) + p.fresh_for > t0),
    t0, extract(epoch FROM clock_timestamp() - t0) * 1000, n)
  ON CONFLICT (tenant_id, scope) DO UPDATE SET set_id = EXCLUDED.set_id, status = EXCLUDED.status, error = EXCLUDED.error, next_expiry = EXCLUDED.next_expiry,
    derived_at = EXCLUDED.derived_at, ms = EXCLUDED.ms, rows = EXCLUDED.rows;
  RETURN s;
END $$;

-- The current set as AgentSQL's own work, for a caller whose right to ask has been checked.
CREATE OR REPLACE FUNCTION memory.set_for(p_tenant text, p_scope text) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE prev text := coalesce(current_setting('agentsql.internal', true), ''); s uuid;
BEGIN
  PERFORM set_config('agentsql.internal', '1', true);
  s := memory.current_set(p_tenant, p_scope);
  PERFORM set_config('agentsql.internal', prev, true);
  RETURN s;
END $$;

-- Executors derive ahead of need, so that a run seldom waits: one scope with changes, or NULL.
CREATE OR REPLACE FUNCTION memory.derive_next() RETURNS text LANGUAGE plpgsql AS $$
DECLARE d record;
BEGIN
  PERFORM agentsql.require_unasserted('derive_next');
  SELECT x.tenant_id, x.scope INTO d FROM memory.rules_dirty x ORDER BY x.at LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM memory.set_for(d.tenant_id, d.scope);
  RETURN d.scope;
END $$;

-- ---------------------------------------------------------------- verdicts and proofs

-- Whether p(s, o) is proven, supported, contradicted or unknown in a set: {verdict, trust, id}. p_viewer NULL: from shared
-- facts only, as policies see it.
CREATE OR REPLACE FUNCTION memory.verdict(p_set uuid, p_tenant text, p_scope text, p_pred text, p_subject text, p_object text, p_min int, p_viewer text) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE hit memory.derived; rival memory.derived; one boolean;
BEGIN
  SELECT * INTO rival FROM memory.derived d WHERE d.set_id = p_set AND d.predicate = 'contradiction' AND d.subject = p_subject AND memory.sees(d.owner, p_viewer, p_tenant)
   ORDER BY d.trust DESC LIMIT 1;
  IF NOT FOUND THEN
    SELECT NOT p.many INTO one FROM memory.predicates p WHERE p.tenant_id = p_tenant AND p.scope = p_scope AND p.name = p_pred;
    IF one THEN
      SELECT * INTO rival FROM memory.derived d WHERE d.set_id = p_set AND d.predicate = p_pred AND d.subject = p_subject AND d.object <> p_object AND NOT d.by_not
         AND memory.sees(d.owner, p_viewer, p_tenant) ORDER BY d.trust DESC LIMIT 1;
    END IF;
  END IF;
  IF rival.id IS NOT NULL THEN RETURN jsonb_build_object('verdict', 'contradicted', 'trust', rival.trust, 'id', rival.id); END IF;
  SELECT * INTO hit FROM memory.derived d WHERE d.set_id = p_set AND d.predicate = p_pred AND d.subject = p_subject AND d.object = p_object AND memory.sees(d.owner, p_viewer, p_tenant)
   ORDER BY d.trust DESC, d.confidence DESC LIMIT 1;
  RETURN jsonb_build_object('verdict', CASE WHEN hit.trust >= p_min THEN 'proven' WHEN hit.trust >= 1 THEN 'supported' ELSE 'unknown' END, 'trust', hit.trust, 'id', hit.id);
END $$;

CREATE OR REPLACE FUNCTION memory.reported_by(p_tenant text, p_scope text, p_pred text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT coalesce(' (' || string_agg(m.tool, ', ' ORDER BY m.tool) || ' reports it)', '') FROM memory.fact_mappings m
   WHERE m.tenant_id = p_tenant AND m.scope = p_scope AND EXISTS (SELECT 1 FROM jsonb_array_elements(m.fields) f WHERE f->>'predicate' = p_pred)
$$;
CREATE OR REPLACE FUNCTION memory.bind_vars(p_body jsonb, p_bind jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_agg((SELECT jsonb_object_agg(k, CASE WHEN jsonb_typeof(v) = 'object' AND p_bind ? (v->>'v') THEN jsonb_build_object('c', p_bind->>(v->>'v')) ELSE v END) FROM jsonb_each(q) e(k, v)) ORDER BY n)
  FROM jsonb_array_elements(p_body) WITH ORDINALITY x(q, n)
$$;

-- What would have to be so for p(s, o) to be proven, and isn't: of the rule that comes closest, the first premise missing.
CREATE OR REPLACE FUNCTION memory.missing(p_set uuid, p_tenant text, p_scope text, p_pred text, p_subject text, p_object text, p_min int, p_viewer text, p_depth int DEFAULT 3) RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE r record; body jsonb; q jsonb; k int; pr record; hit boolean; best int := 0; out text; d memory.derived; bind jsonb; head jsonb;
  self text := memory.atom_text(p_pred, p_subject, p_object);
BEGIN
  SELECT * INTO d FROM memory.derived x WHERE x.set_id = p_set AND x.predicate = p_pred AND x.subject = p_subject AND x.object = p_object AND memory.sees(x.owner, p_viewer, p_tenant)
   ORDER BY x.trust DESC LIMIT 1;
  IF d.fact_id IS NOT NULL THEN
    RETURN self || CASE WHEN d.trust > 0 THEN ' is only ' || memory.trust_name(d.trust)
      ELSE ' is out of date' || coalesce((SELECT to_char(nullif(coalesce(f.observed_at, f.valid_from), '-infinity'), '" (last seen "YYYY-MM-DD HH24:MI")"') FROM memory.facts f WHERE f.fact_id = d.fact_id), '') END
      || memory.reported_by(p_tenant, p_scope, p_pred);
  END IF;
  FOR r IN SELECT x.name, x.ir FROM memory.rules x WHERE p_depth > 0 AND x.tenant_id = p_tenant AND x.scope = p_scope AND x.status = 'active' AND x.ir->'head'->>'pred' = p_pred ORDER BY x.name LOOP
    head := r.ir->'head';
    CONTINUE WHEN memory.canon_name(p_tenant, p_scope, head->'s'->>'c') <> p_subject OR head->'o'->>'c' <> p_object;
    bind := '{}';
    IF head->'s' ? 'v' THEN bind := bind || jsonb_build_object(head->'s'->>'v', p_subject); END IF;
    IF head->'o' ? 'v' THEN bind := bind || jsonb_build_object(head->'o'->>'v', p_object); END IF;
    -- what must be so first, then comparisons, then what mustn't
    body := (SELECT jsonb_agg(z ORDER BY z ? 'not', z ? 'op', n) FROM jsonb_array_elements(memory.bind_vars(memory.with_witnesses(p_tenant, p_scope, r.ir->'body'), bind)) WITH ORDINALITY y(z, n));
    FOR k IN 1..jsonb_array_length(body) LOOP
      q := body->(k - 1);
      SELECT * INTO pr FROM memory.premises_sql(p_tenant, p_scope, (SELECT jsonb_agg(z ORDER BY n) FROM jsonb_array_elements(body) WITH ORDINALITY y(z, n) WHERE n <= k));
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s WHERE %s AND %s)', pr.froms, pr.wheres,
        (SELECT string_agg(format('a%s.trust >= $2 AND memory.sees(a%s.owner, $3, $4)', g, g), ' AND ') FROM generate_series(0, pr.n - 1) g)) INTO hit USING p_set, p_min, p_viewer, p_tenant;
      CONTINUE WHEN hit;
      IF k > best THEN
        best := k;
        out := CASE WHEN q ? 'op' THEN format('rule %s: %s doesn''t hold', r.name, memory.literal_text(q))
          WHEN q ? 'not' THEN format('rule %s: %s holds', r.name, memory.literal_text(q - 'not'))
          WHEN q->'s' ? 'c' AND q->'o' ? 'c' THEN memory.missing(p_set, p_tenant, p_scope, q->>'pred', memory.canon_name(p_tenant, p_scope, q->'s'->>'c'), q->'o'->>'c', p_min, p_viewer, p_depth - 1)
          ELSE format('nothing %s says %s%s', memory.trust_name(p_min), memory.literal_text(q), memory.reported_by(p_tenant, p_scope, q->>'pred')) END;
      END IF;
      EXIT;
    END LOOP;
  END LOOP;
  RETURN coalesce(out, CASE WHEN d.trust IS NOT NULL THEN self || ' is only ' || memory.trust_name(d.trust) ELSE 'nothing says ' || self END || memory.reported_by(p_tenant, p_scope, p_pred));
END $$;

-- Everything a conclusion rests on: {root, nodes: {id: {claim, trust, rule | fact, premises, absent}}}. Each is there once,
-- however many times it is used.
CREATE OR REPLACE FUNCTION memory.proof_tree(p_set uuid, p_id uuid) RETURNS jsonb LANGUAGE sql STABLE AS $$
  WITH RECURSIVE need AS (SELECT p_id AS id UNION SELECT unnest(d.premises) FROM need n JOIN memory.derived d ON d.set_id = p_set AND d.id = n.id)
  SELECT jsonb_build_object('root', p_id, 'nodes', jsonb_object_agg(d.id, jsonb_strip_nulls(jsonb_build_object(
    'claim', memory.atom_text(d.predicate, d.subject, d.object), 'trust', memory.trust_name(d.trust), 'confidence', d.confidence,
    'rule', d.rule, 'rule_version', d.rule_version, 'premises', CASE WHEN cardinality(d.premises) > 0 THEN to_jsonb(d.premises) END,
    'absent', CASE WHEN cardinality(d.absent) > 0 THEN to_jsonb(d.absent) END,
    'fact', CASE WHEN f.fact_id IS NOT NULL THEN jsonb_build_object('fact_id', f.fact_id, 'source', f.source, 'from', coalesce(s.tool_name, f.confirmed_by),
      'run_id', coalesce(f.observed_run_id, f.source_run_id), 'step_id', coalesce(f.observed_step_id, f.source_step_id),
      'at', nullif(coalesce(f.observed_at, f.valid_from), '-infinity')) END))))
  FROM need n JOIN memory.derived d ON d.set_id = p_set AND d.id = n.id LEFT JOIN memory.facts f ON f.fact_id = d.fact_id
  LEFT JOIN agentsql.steps s ON s.step_id = coalesce(f.observed_step_id, f.source_step_id)
$$;

-- A question in the form derived facts have: {pred, subj, obj}; no obj when every value is asked for.
CREATE OR REPLACE FUNCTION memory.ask_form(p_tenant text, p_scope text, p_pred text, p_subject text, p_object text) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE p memory.predicates := memory.find_predicate(p_tenant, p_scope, p_pred); f jsonb; o text := nullif(btrim(p_object), '');
BEGIN
  IF p.name IS NULL THEN
    PERFORM agentsql.raise('MEM302', format('%s isn''t a declared predicate of %s. It has: %s', p_pred, p_scope,
      coalesce((SELECT string_agg(x.name, ', ' ORDER BY x.name) FROM memory.predicates x WHERE x.tenant_id = p_tenant AND x.scope = p_scope), 'none')));
  END IF;
  IF p.object_type IS NOT NULL AND o IS NULL THEN
    IF p.inverse_of IS NOT NULL THEN PERFORM agentsql.raise('MEM302', format('ask about %s, the other way round', p.inverse_of)); END IF;
    RETURN jsonb_build_object('pred', p.name, 'subj', memory.canon_name(p_tenant, p_scope, memory.rule_key(p_subject)));
  END IF;
  f := memory.rule_form(p_tenant, p_scope, p_subject, p.name, to_jsonb(coalesce(o, 'true')));
  p := memory.find_predicate(p_tenant, p_scope, f->>'pred');
  RETURN jsonb_build_object('pred', p.name, 'subj', memory.canon_name(p_tenant, p_scope, f->>'subj'),
    'obj', CASE WHEN p.object_type IS NULL OR memory.is_value_type(p.object_type) THEN f->>'obj' ELSE memory.canon_name(p_tenant, p_scope, f->>'obj') END);
END $$;

-- Keep a verdict and its proof. p_claim is {pred, subj, obj}.
CREATE OR REPLACE FUNCTION memory.keep_proof(p_set uuid, p_tenant text, p_scope text, p_claim jsonb, p_verdict jsonb, p_missing text, p_used_for text, p_run uuid, p_step uuid, p_policy text DEFAULT NULL)
RETURNS uuid LANGUAGE sql AS $$
  INSERT INTO memory.proofs (tenant_id, scope, owner, run_id, step_id, used_for, policy, claim, verdict, trust, tree, missing)
  VALUES (p_tenant, p_scope, (SELECT d.owner FROM memory.derived d WHERE d.set_id = p_set AND d.id = (p_verdict->>'id')::uuid), p_run, p_step, p_used_for, p_policy,
          jsonb_build_object('predicate', p_claim->'pred', 'subject', p_claim->'subj', 'object', p_claim->'obj'), p_verdict->>'verdict', (p_verdict->>'trust')::int,
          CASE WHEN p_verdict->>'id' IS NOT NULL THEN memory.proof_tree(p_set, (p_verdict->>'id')::uuid) END, p_missing)
  RETURNING proof_id
$$;

-- One question answered, with its proof kept. Who may ask is checked by its callers.
CREATE OR REPLACE FUNCTION memory.answer(p_tenant text, p_scope text, p_pred text, p_subject text, p_object text, p_min int, p_viewer text, p_used_for text, p_run uuid, p_step uuid)
RETURNS TABLE (claim text, verdict text, trust text, proof text, missing text, proof_id uuid) LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE s uuid := memory.set_for(p_tenant, p_scope); q jsonb := memory.ask_form(p_tenant, p_scope, p_pred, p_subject, p_object); v jsonb; o text; m text; found_any boolean := false; pid uuid;
BEGIN
  IF s IS NULL THEN
    PERFORM agentsql.raise('MEM320', format('the rules of %s can''t be run: %s', p_scope, (SELECT x.error FROM memory.rules_state x WHERE x.tenant_id = p_tenant AND x.scope = p_scope)));
  END IF;
  FOR o IN SELECT q->>'obj' WHERE q ? 'obj' UNION ALL
           SELECT x.object FROM (SELECT DISTINCT d.object FROM memory.derived d WHERE NOT q ? 'obj' AND d.set_id = s AND d.predicate = q->>'pred' AND d.subject = q->>'subj'
             AND memory.sees(d.owner, p_viewer, p_tenant) ORDER BY 1 LIMIT 100) x LOOP
    found_any := true;
    v := memory.verdict(s, p_tenant, p_scope, q->>'pred', q->>'subj', o, p_min, p_viewer);
    m := CASE WHEN v->>'verdict' IN ('unknown', 'supported') THEN memory.missing(s, p_tenant, p_scope, q->>'pred', q->>'subj', o, p_min, p_viewer) END;
    pid := memory.keep_proof(s, p_tenant, p_scope, q || jsonb_build_object('obj', o), v, m, p_used_for, p_run, p_step);
    RETURN QUERY SELECT memory.atom_text(q->>'pred', q->>'subj', o), v->>'verdict', memory.trust_name((v->>'trust')::int), memory.proof_text(p.tree), m, pid FROM memory.proofs p WHERE p.proof_id = pid;
  END LOOP;
  IF NOT found_any THEN
    RETURN QUERY SELECT memory.atom_text(q->>'pred', q->>'subj', '?'), 'unknown'::text, NULL::text, NULL::text,
      'nothing says ' || memory.atom_text(q->>'pred', q->>'subj', '?') || memory.reported_by(p_tenant, p_scope, q->>'pred'), NULL::uuid;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION memory.prove(p_scope text, p_pred text, p_subject text, p_object text DEFAULT NULL, p_trust text DEFAULT 'verified')
RETURNS TABLE (claim text, verdict text, trust text, proof text, missing text, proof_id uuid) LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentsql.require('memory_scope', p_scope, 'READ');
  RETURN QUERY SELECT * FROM memory.answer(agentsql.tenant(), p_scope, p_pred, p_subject, p_object, memory.trust_level(p_trust), agentsql.principal(), 'prove', NULL, NULL);
END $$;

CREATE OR REPLACE FUNCTION memory.show_proof(p_proof uuid)
RETURNS TABLE (claim text, verdict text, trust text, proof text, missing text, used_for text, policy text, run_id uuid, at timestamptz) LANGUAGE plpgsql STABLE AS $$
DECLARE p memory.proofs;
BEGIN
  SELECT * INTO p FROM memory.proofs x WHERE x.proof_id = p_proof AND x.tenant_id = agentsql.tenant() AND memory.sees(x.owner, agentsql.principal());
  IF p.proof_id IS NULL THEN PERFORM agentsql.raise('AS101', 'no proof with that id'); END IF;
  PERFORM agentsql.require('memory_scope', p.scope, 'READ');
  RETURN QUERY SELECT memory.atom_text(p.claim->>'predicate', p.claim->>'subject', p.claim->>'object'), p.verdict, memory.trust_name(p.trust), memory.proof_text(p.tree), p.missing, p.used_for, p.policy, p.run_id, p.at;
END $$;

-- ---------------------------------------------------------------- rules: made, tested, dropped

-- A set of made-up facts for a test, all verified ('service(''a''), status(''a'', ''down'')'), with these rules run on it.
CREATE OR REPLACE FUNCTION memory.test_set(p_tenant text, p_scope text, p_given text, p_rules jsonb) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE s uuid := gen_random_uuid(); k text[] := memory.rule_tokens(p_given); a jsonb;
BEGIN
  IF cardinality(k) > 0 THEN
    FOR a IN SELECT * FROM jsonb_array_elements(memory.rule_literals(k, 1, cardinality(k))) LOOP
      IF NOT memory.is_positive(a) OR a->'s' ? 'v' OR a->'o' ? 'v' THEN PERFORM agentsql.raise('MEM310', 'the facts of a test are like status(''billing'', ''down'')'); END IF;
      a := memory.check_atom(p_tenant, p_scope, a)->'atom';
      INSERT INTO memory.derived (set_id, predicate, subject, object, trust, confidence)
      VALUES (s, a->>'pred', memory.canon_name(p_tenant, p_scope, a->'s'->>'c'), CASE WHEN a->'o' ? 'name' THEN memory.canon_name(p_tenant, p_scope, a->'o'->>'c') ELSE a->'o'->>'c' END, 3, 1)
      ON CONFLICT DO NOTHING;
    END LOOP;
  END IF;
  PERFORM memory.run_rules(s, p_tenant, p_scope, p_rules);
  RETURN s;
END $$;

-- One rule test with these rules: NULL when it passes, else what went wrong.
CREATE OR REPLACE FUNCTION memory.run_rule_test(p_tenant text, p_scope text, p_given text, p_expect text, p_rules jsonb) RETURNS text LANGUAGE plpgsql AS $$
DECLARE s uuid; k text[] := memory.rule_tokens(p_expect); a jsonb; c jsonb; holds boolean; bad text;
BEGIN
  s := memory.test_set(p_tenant, p_scope, p_given, p_rules);
  FOR a IN SELECT * FROM jsonb_array_elements(memory.rule_literals(k, 1, cardinality(k))) LOOP
    IF NOT a ? 'pred' OR a->'s' ? 'v' OR a->'o' ? 'v' THEN PERFORM agentsql.raise('MEM310', 'what a test expects is like at_risk(''billing'') or not at_risk(''billing'')'); END IF;
    c := CASE WHEN a->>'pred' = 'contradiction' THEN a || jsonb_build_object('s', jsonb_build_object('c', memory.rule_key(a->'s'->>'c')), 'o', '{"c": "true"}'::jsonb)
              ELSE memory.check_atom(p_tenant, p_scope, a)->'atom' END;
    holds := EXISTS (SELECT 1 FROM memory.derived d WHERE d.set_id = s AND d.predicate = c->>'pred' AND d.subject = memory.canon_name(p_tenant, p_scope, c->'s'->>'c')
                       AND d.object = CASE WHEN c->'o' ? 'name' THEN memory.canon_name(p_tenant, p_scope, c->'o'->>'c') ELSE c->'o'->>'c' END);
    IF holds = (a ? 'not') THEN bad := concat_ws('; ', bad, format(CASE WHEN holds THEN '%s follows, and shouldn''t' ELSE '%s doesn''t follow' END, memory.literal_text(c - 'not'))); END IF;
  END LOOP;
  DELETE FROM memory.derived d WHERE d.set_id = s;
  RETURN bad;
EXCEPTION WHEN SQLSTATE 'P0001' THEN RETURN regexp_replace(SQLERRM, '^MEM\d+: ', '');
END $$;

-- The policies that rest on a predicate of this scope: named in proven('…'), or reached through rules. A policy whose
-- proven(…) names no fixed predicate is taken to rest on them all; a contradiction concerns every policy.
CREATE OR REPLACE FUNCTION memory.policies_using(p_tenant text, p_scope text, p_pred text) RETURNS text[] LANGUAGE sql STABLE AS $$
  WITH RECURSIVE edge AS (
    SELECT unnest(memory.rule_preds(r.ir)) AS a, r.ir->'head'->>'pred' AS b FROM memory.rules r WHERE r.tenant_id = p_tenant AND r.scope = p_scope AND r.status = 'active'
    UNION SELECT p.closed_when, p.name FROM memory.predicates p WHERE p.tenant_id = p_tenant AND p.scope = p_scope AND p.closed_when IS NOT NULL),
  up AS (SELECT p_pred AS pred UNION SELECT e.b FROM up JOIN edge e ON e.a = up.pred)
  SELECT coalesce(array_agg(DISTINCT pol.name), '{}') FROM agentsql.policies pol
   WHERE pol.tenant_id = p_tenant AND pol.is_current AND pol.enabled AND pol.rule_scope = p_scope
     AND ('contradiction' IN (SELECT up.pred FROM up)
          OR (SELECT count(*) FROM regexp_matches(pol.check_sql, '\mproven\s*\(', 'gi')) > (SELECT count(*) FROM regexp_matches(pol.check_sql, '\mproven\s*\(\s*''[^'']*''', 'gi'))
          OR EXISTS (SELECT 1 FROM regexp_matches(pol.check_sql, '\mproven\s*\(\s*''([^'']*)''', 'gi') m, up
                      WHERE up.pred = (SELECT coalesce(fp.inverse_of, fp.name) FROM memory.find_predicate(p_tenant, p_scope, m[1]) fp)))
$$;

-- Every rule still fits the vocabulary, every rule test passes, and so do the tests of the policies that use the rules.
-- p_rules: the rules as they would be; without it, the active ones are read again against the vocabulary first.
CREATE OR REPLACE FUNCTION memory.recheck_scope(p_tenant text, p_scope text, p_what text, p_rules jsonb DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
DECLARE rules jsonb; r memory.rules; t record; bad text; pol record;
BEGIN
  IF p_rules IS NULL THEN
    FOR r IN SELECT * FROM memory.rules x WHERE x.tenant_id = p_tenant AND x.scope = p_scope AND x.status = 'active' LOOP
      BEGIN
        UPDATE memory.rules x SET ir = memory.check_rule(p_tenant, p_scope, memory.parse_rule(r.source_text)) WHERE x.tenant_id = p_tenant AND x.scope = p_scope AND x.name = r.name AND x.version = r.version;
      EXCEPTION WHEN SQLSTATE 'P0001' THEN PERFORM agentsql.raise('MEM305', format('%s would break rule %s: %s', p_what, r.name, regexp_replace(SQLERRM, '^MEM\d+: ', '')));
      END;
    END LOOP;
  END IF;
  rules := coalesce(p_rules, memory.active_rules(p_tenant, p_scope));
  PERFORM memory.check_rule_set(rules);
  FOR t IN SELECT x.* FROM memory.rule_tests x WHERE x.tenant_id = p_tenant AND x.scope = p_scope ORDER BY x.created_at LOOP
    bad := memory.run_rule_test(p_tenant, p_scope, t.given_text, t.expect_text, rules);
    IF bad IS NOT NULL THEN PERFORM agentsql.raise('MEM313', format('%s fails a test of rule %s (given %s): %s', p_what, t.rule, t.given_text, bad)); END IF;
  END LOOP;
  FOR pol IN SELECT p.name, p.fn_name, pt.context, pt.expected FROM agentsql.policies p JOIN agentsql.policy_tests pt ON pt.tenant_id = p.tenant_id AND pt.policy_name = p.name
              WHERE p.tenant_id = p_tenant AND p.is_current AND p.enabled AND p.rule_scope = p_scope LOOP
    IF agentsql.run_policy_test(pol.fn_name, pol.context, p_scope, rules) <> (pol.expected = 'pass') THEN
      PERFORM agentsql.raise('MEM313', format('%s fails a test of policy %s, which rests on these rules (it should %s for %s)', p_what, pol.name, pol.expected, pol.context));
    END IF;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION memory.create_rule(p_scope text, p_name text, p_text text) RETURNS int LANGUAGE plpgsql AS $$
DECLARE t text := agentsql.tenant(); v_ir jsonb; v int;
BEGIN
  PERFORM memory.require_reasoner(p_scope);
  v_ir := memory.check_rule(t, p_scope, memory.parse_rule(p_text));
  SELECT coalesce(max(r.version), 0) + 1 INTO v FROM memory.rules r WHERE r.tenant_id = t AND r.scope = p_scope AND r.name = p_name;
  PERFORM memory.recheck_scope(t, p_scope, format('rule %s', p_name), memory.active_rules(t, p_scope, jsonb_build_object('name', p_name, 'version', v, 'ir', v_ir)));
  UPDATE memory.rules r SET status = 'replaced' WHERE r.tenant_id = t AND r.scope = p_scope AND r.name = p_name AND r.status = 'active';
  INSERT INTO memory.rules (scope, name, version, source_text, ir) VALUES (p_scope, p_name, v, btrim(p_text), v_ir);
  PERFORM memory.rules_changed(t, p_scope);
  RETURN v;
END $$;

CREATE OR REPLACE FUNCTION memory.drop_rule(p_scope text, p_name text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text := agentsql.tenant(); r memory.rules; pols text[];
BEGIN
  PERFORM memory.require_reasoner(p_scope);
  SELECT * INTO r FROM memory.rules x WHERE x.tenant_id = t AND x.scope = p_scope AND x.name = p_name AND x.status = 'active' FOR UPDATE;
  IF r.name IS NULL THEN PERFORM agentsql.raise('MEM302', format('no rule %s in %s', p_name, p_scope)); END IF;
  pols := memory.policies_using(t, p_scope, r.ir->'head'->>'pred');
  IF cardinality(pols) > 0 THEN PERFORM agentsql.raise('MEM305', format('policy %s rests on rule %s: without the rule it could allow more', pols[1], p_name)); END IF;
  UPDATE memory.rules x SET status = 'replaced' WHERE x.tenant_id = t AND x.scope = p_scope AND x.name = p_name AND x.status = 'active';
  DELETE FROM memory.rule_tests x WHERE x.tenant_id = t AND x.scope = p_scope AND x.rule = p_name;
  PERFORM memory.rules_changed(t, p_scope);
END $$;

CREATE OR REPLACE FUNCTION memory.add_rule_test(p_scope text, p_rule text, p_given text, p_expect text) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE id uuid; k text[] := memory.rule_tokens(p_expect); t text := agentsql.tenant(); bad text;
BEGIN
  PERFORM memory.require_reasoner(p_scope);
  IF NOT EXISTS (SELECT 1 FROM memory.rules r WHERE r.tenant_id = agentsql.tenant() AND r.scope = p_scope AND r.name = p_rule AND r.status = 'active') THEN
    PERFORM agentsql.raise('MEM302', format('no rule %s in %s', p_rule, p_scope));
  END IF;
  PERFORM memory.rule_literals(k, 1, cardinality(k));
  -- a test that fails today would refuse every later change to the scope, and blame that change
  bad := memory.run_rule_test(t, p_scope, p_given, p_expect, memory.active_rules(t, p_scope));
  IF bad IS NOT NULL THEN PERFORM agentsql.raise('MEM313', format('the test fails with the rules as they are: %s. Change the rule first, or correct the test', bad)); END IF;
  INSERT INTO memory.rule_tests (scope, rule, given_text, expect_text) VALUES (p_scope, p_rule, p_given, p_expect) RETURNING test_id INTO id;
  RETURN id;
END $$;

CREATE OR REPLACE FUNCTION memory.drop_rule_test(p_scope text, p_rule text, p_given text, p_expect text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM memory.require_reasoner(p_scope);
  DELETE FROM memory.rule_tests x WHERE x.tenant_id = agentsql.tenant() AND x.scope = p_scope AND x.rule = p_rule AND x.given_text = p_given AND x.expect_text = p_expect;
  IF NOT FOUND THEN PERFORM agentsql.raise('MEM302', format('rule %s in %s has no such test: TEST INFERENCE RULE lists them', p_rule, p_scope)); END IF;
END $$;

CREATE OR REPLACE FUNCTION memory.test_rules(p_scope text, p_rule text DEFAULT NULL) RETURNS TABLE (rule text, given text, expected text, passed boolean, problem text) LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentsql.require('memory_scope', p_scope, 'READ');
  RETURN QUERY SELECT x.rule, x.given_text, x.expect_text, x.bad IS NULL, x.bad FROM (
    SELECT rt.*, memory.run_rule_test(rt.tenant_id, rt.scope, rt.given_text, rt.expect_text, memory.active_rules(rt.tenant_id, rt.scope)) AS bad
      FROM memory.rule_tests rt WHERE rt.tenant_id = agentsql.tenant() AND rt.scope = p_scope AND (p_rule IS NULL OR rt.rule = p_rule)) x ORDER BY x.rule, x.created_at;
END $$;

-- ---------------------------------------------------------------- looking

CREATE OR REPLACE FUNCTION memory.predicate_text(p memory.predicates) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT p.name || '(' || p.subject_type || CASE WHEN p.object_type IS NULL THEN ')' ELSE ', ' || coalesce(array_to_string(p.allowed, ' | '), p.object_type) || ')' END
$$;
CREATE OR REPLACE FUNCTION memory.show_predicates(p_scope text)
RETURNS TABLE (name text, form text, many boolean, inverse_of text, also_called text[], fresh_for text, closed_when text, description text, facts bigint, reported_by text[]) LANGUAGE plpgsql STABLE SET intervalstyle = 'postgres_verbose' AS $$
BEGIN
  PERFORM agentsql.require('memory_scope', p_scope, 'READ');
  RETURN QUERY SELECT p.name, memory.predicate_text(p), p.many, p.inverse_of, p.also_called, ltrim(p.fresh_for::text, '@ '), p.closed_when, p.description,
    (SELECT count(*) FROM memory.facts f WHERE f.tenant_id = p.tenant_id AND f.scope = p.scope AND f.rule_pred = p.name AND f.valid_to IS NULL AND memory.sees(f.owner, agentsql.principal())),
    ARRAY(SELECT m.tool FROM memory.fact_mappings m WHERE m.tenant_id = p.tenant_id AND m.scope = p.scope AND EXISTS (SELECT 1 FROM jsonb_array_elements(m.fields) f WHERE f->>'predicate' = p.name) ORDER BY 1)
  FROM memory.predicates p WHERE p.tenant_id = agentsql.tenant() AND p.scope = p_scope ORDER BY p.name;
END $$;

CREATE OR REPLACE FUNCTION memory.show_rules(p_scope text)
RETURNS TABLE (name text, version int, rule text, status text, why text, backtest jsonb, tests bigint, created_by text, created_at timestamptz) LANGUAGE plpgsql STABLE AS $$
BEGIN
  PERFORM agentsql.require('memory_scope', p_scope, 'READ');
  RETURN QUERY SELECT r.name, r.version, r.source_text, r.status, r.why, r.backtest,
    (SELECT count(*) FROM memory.rule_tests t WHERE t.tenant_id = r.tenant_id AND t.scope = r.scope AND t.rule = r.name), r.created_by, r.created_at
  FROM memory.rules r WHERE r.tenant_id = agentsql.tenant() AND r.scope = p_scope AND r.status IN ('active', 'proposed') ORDER BY r.status DESC, r.name;
END $$;

CREATE OR REPLACE FUNCTION memory.show_mappings(p_scope text) RETURNS TABLE (tool text, subject text, facts jsonb, trust text) LANGUAGE plpgsql STABLE AS $$
BEGIN
  PERFORM agentsql.require('memory_scope', p_scope, 'READ');
  RETURN QUERY SELECT m.tool, m.subject_expr, m.fields, CASE WHEN memory.unverifiable_tool(t) IS DISTINCT FROM false THEN 'inferred' ELSE 'verified' END
  FROM memory.fact_mappings m LEFT JOIN agentsql.tools t ON t.tenant_id = m.tenant_id AND t.name = m.tool AND t.is_current
  WHERE m.tenant_id = agentsql.tenant() AND m.scope = p_scope ORDER BY m.tool;
END $$;

-- What needs a person's look: rules that can't run, contradictions, values kept out, results a mapping couldn't read, and
-- names that may be one thing.
CREATE OR REPLACE FUNCTION memory.show_problems(p_scope text) RETURNS TABLE (kind text, about text, detail text, run_id uuid, at timestamptz) LANGUAGE plpgsql AS $$
DECLARE t text := agentsql.tenant(); me text := agentsql.principal(); s uuid;
BEGIN
  PERFORM agentsql.require('memory_scope', p_scope, 'READ');
  s := memory.set_for(t, p_scope);
  RETURN QUERY
  SELECT 'rules can''t run'::text, p_scope, x.error, NULL::uuid, x.derived_at FROM memory.rules_state x WHERE x.tenant_id = t AND x.scope = p_scope AND x.status = 'failed'
  UNION ALL SELECT 'contradiction', d.subject, memory.proof_text(memory.proof_tree(s, d.id)), NULL, NULL FROM memory.derived d WHERE d.set_id = s AND d.predicate = 'contradiction' AND memory.sees(d.owner, me)
  UNION ALL SELECT CASE p.kind WHEN 'kept_out' THEN 'value kept out' ELSE 'result not read' END, p.predicate || CASE WHEN p.subject = '' THEN '' ELSE ' of ' || p.subject END, p.detail, p.run_id, p.at
    FROM memory.rule_problems p WHERE p.tenant_id = t AND p.scope = p_scope AND memory.sees(nullif(p.owner, ''), me)
  UNION ALL SELECT 'names may be one thing', array_to_string(n.names, ', '), 'rules treat these as different things. If they are one, say so with ALIAS ENTITY … IN ' || p_scope, NULL, NULL FROM (
    SELECT array_agg(DISTINCT z.name ORDER BY z.name) AS names FROM (
      SELECT d.subject AS name, p.subject_type AS ty FROM memory.derived d JOIN memory.predicates p ON p.tenant_id = t AND p.scope = p_scope AND p.name = d.predicate
       WHERE d.set_id = s AND d.fact_id IS NOT NULL AND memory.sees(d.owner, me)
      UNION SELECT d.object, p.object_type FROM memory.derived d JOIN memory.predicates p ON p.tenant_id = t AND p.scope = p_scope AND p.name = d.predicate
       WHERE d.set_id = s AND d.fact_id IS NOT NULL AND memory.sees(d.owner, me) AND p.object_type IS NOT NULL AND NOT memory.is_value_type(p.object_type)) z
    GROUP BY z.ty, replace(memory.entity_key(z.name), ' ', '') HAVING count(DISTINCT z.name) > 1) n;
END $$;

-- ---------------------------------------------------------------- in a run

-- The memory scope a run reasons over: its agent's, when the agent may read it. NULL when there is none.
CREATE OR REPLACE FUNCTION agentsql.reasoning_scope(r agentsql.runs) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT a.memory_scope FROM agentsql.agents a WHERE a.tenant_id = r.tenant_id AND a.name = r.agent_name AND a.version = r.agent_version AND a.memory_mode <> 'off' AND r.memory_mode <> 'off'
     AND agentsql.has_privilege(r.tenant_id, 'agent:' || r.agent_name, 'memory_scope', a.memory_scope, 'READ')
$$;
CREATE OR REPLACE FUNCTION agentsql.require_reasoning(r agentsql.runs) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE sc text := agentsql.reasoning_scope(r);
BEGIN
  IF sc IS NULL THEN PERFORM agentsql.raise('AS450', format('agent %s has no memory scope to reason over', r.agent_name)); END IF;
  RETURN sc;
END $$;

-- What an agent is told it can ask about: its scope's predicates, or NULL when there are none.
CREATE OR REPLACE FUNCTION memory.vocabulary(p_tenant text, p_scope text) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('name', p.name, 'form', memory.predicate_text(p), 'description', p.description)) ORDER BY p.name)
  FROM memory.predicates p WHERE p.tenant_id = p_tenant AND p.scope = p_scope
$$;

CREATE OR REPLACE FUNCTION agentsql.exec_prove(p_run uuid, executor text, p_step uuid, p_args jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; out jsonb;
BEGIN
  PERFORM agentsql.require_unasserted('exec_prove');   -- executor-only
  r := agentsql.fence(p_run, executor);
  SELECT jsonb_agg(jsonb_strip_nulls(to_jsonb(a))) INTO out
    FROM memory.answer(r.tenant_id, agentsql.require_reasoning(r), p_args->>'predicate', p_args->>'subject', p_args->>'object', 3, r.invoker, 'prove', p_run, p_step) a;
  RETURN jsonb_build_object('results', out);
END $$;

-- Each claim an answer lists, against what can be proven: [{id, claim, verdict, …}]. One that can't be read is invalid, with why.
CREATE OR REPLACE FUNCTION agentsql.exec_check_claims(p_run uuid, executor text, p_claims jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; sc text; c jsonb; out jsonb := '[]';
BEGIN
  PERFORM agentsql.require_unasserted('exec_check_claims');   -- executor-only
  r := agentsql.fence(p_run, executor);
  sc := agentsql.require_reasoning(r);
  FOR c IN SELECT * FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_claims) = 'array' THEN p_claims ELSE '[]' END) LIMIT 50 LOOP
    BEGIN
      IF NOT memory.ask_form(r.tenant_id, sc, c->>'predicate', c->>'subject', c->>'object') ? 'obj' THEN
        PERFORM agentsql.raise('MEM302', format('%s relates two things: give the claim''s object too', c->>'predicate'));
      END IF;
      out := out || (SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id', c->'id') || to_jsonb(a)))
        FROM memory.answer(r.tenant_id, sc, c->>'predicate', c->>'subject', c->>'object', 3, r.invoker, 'claim', p_run, NULL) a);
    EXCEPTION WHEN SQLSTATE 'P0001' THEN
      out := out || jsonb_build_array(jsonb_build_object('id', c->'id', 'claim', memory.atom_text(coalesce(c->>'predicate', '?'), coalesce(c->>'subject', '?'), coalesce(c->>'object', 'true')),
        'verdict', 'invalid', 'missing', regexp_replace(SQLERRM, '^MEM\d+: ', '')));
    END;
  END LOOP;
  RETURN out;
END $$;

-- ---------------------------------------------------------------- policies

-- In a policy with USING RULES IN: is this proven, from shared facts? The set was derived just before (a check runs
-- read-only). With no set to look in it raises, and so denies.
CREATE OR REPLACE FUNCTION agentsql.proven(p_predicate text, p_subject text, p_object text DEFAULT NULL, p_trust text DEFAULT 'verified') RETURNS boolean LANGUAGE plpgsql STABLE AS $$
DECLARE at jsonb := nullif(current_setting('agentsql.rule_set', true), '')::jsonb; q jsonb; v jsonb; m text; lvl int := memory.trust_level(p_trust); s uuid; t text; sc text;
BEGIN
  IF at IS NULL THEN PERFORM agentsql.raise('MEM321', 'proven() works in a policy that says USING RULES IN a memory scope'); END IF;
  s := (at->>'set')::uuid; t := at->>'tenant'; sc := at->>'scope';
  IF s IS NULL THEN PERFORM agentsql.raise('MEM320', format('the rules of %s can''t be run, so nothing is proven', sc)); END IF;
  IF coalesce(btrim(p_subject), '') = '' THEN RETURN false; END IF;
  q := memory.ask_form(t, sc, p_predicate, p_subject, p_object);
  IF NOT q ? 'obj' THEN PERFORM agentsql.raise('MEM302', format('%s relates two things: proven(''%s'', subject, object)', p_predicate, p_predicate)); END IF;
  v := memory.verdict(s, t, sc, q->>'pred', q->>'subj', q->>'obj', lvl, NULL);
  IF v->>'verdict' = 'contradicted' THEN m := format('what is known about %s contradicts it', q->>'subj');
  ELSIF v->>'verdict' <> 'proven' THEN m := memory.missing(s, t, sc, q->>'pred', q->>'subj', q->>'obj', lvl, NULL); END IF;
  PERFORM set_config('agentsql.proven_log', (coalesce(nullif(current_setting('agentsql.proven_log', true), ''), '[]')::jsonb
    || jsonb_build_array(jsonb_build_object('claim', q, 'verdict', v, 'missing', m)))::text, true);
  RETURN v->>'verdict' = 'proven';
END $$;

-- ---------------------------------------------------------------- forgetting

-- A forgotten run's facts, and what was concluded from them, leave the proofs that were kept.
CREATE OR REPLACE FUNCTION memory.forget_in_proofs(p_tenant text, p_run uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE p memory.proofs; ids text[]; more text[]; nodes jsonb;
BEGIN
  UPDATE memory.facts f SET observed_run_id = NULL, observed_step_id = NULL, observed_at = f.valid_from WHERE f.tenant_id = p_tenant AND f.observed_run_id = p_run;
  DELETE FROM memory.rule_problems x WHERE x.tenant_id = p_tenant AND x.run_id = p_run;
  DELETE FROM memory.proofs x WHERE x.tenant_id = p_tenant AND x.run_id = p_run AND x.used_for <> 'policy';
  FOR p IN SELECT * FROM memory.proofs x WHERE x.tenant_id = p_tenant AND x.tree::text LIKE '%' || p_run || '%' FOR UPDATE LOOP
    nodes := p.tree->'nodes';
    ids := ARRAY(SELECT k FROM jsonb_each(nodes) e(k, v) WHERE v->'fact'->>'run_id' = p_run::text);
    LOOP   -- and what rests on them
      more := ARRAY(SELECT k FROM jsonb_each(nodes) e(k, v) WHERE k = ANY (ids) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(v->'premises') c WHERE c = ANY (ids)));
      EXIT WHEN cardinality(more) = cardinality(ids);
      ids := more;
    END LOOP;
    nodes := (SELECT jsonb_object_agg(k, CASE WHEN k = ANY (ids) THEN jsonb_strip_nulls(jsonb_build_object('claim', '(forgotten)', 'redacted', true, 'trust', v->'trust', 'rule', v->'rule', 'premises', v->'premises'))
                                              ELSE v END) FROM jsonb_each(nodes) e(k, v));
    UPDATE memory.proofs x SET tree = p.tree || jsonb_build_object('nodes', nodes),
      claim = CASE WHEN p.tree->>'root' = ANY (ids) THEN jsonb_build_object('predicate', p.claim->'predicate', 'subject', '(forgotten)', 'object', '(forgotten)') ELSE x.claim END
     WHERE x.proof_id = p.proof_id;
  END LOOP;
END $$;

-- ---------------------------------------------------------------- proposed rules

-- What a rule would have concluded about the past: at up to 50 moments when a fact it reads began, its conclusions against
-- what was recorded about the same thing, then or next. {moments, conclusions, agreed, wrong, unknown, wrong_examples}
CREATE OR REPLACE FUNCTION memory.backtest_rule(p_tenant text, p_scope text, p_rule jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE pred text := p_rule->'ir'->'head'->>'pred'; a timestamptz; s uuid; one boolean; n int := 0; r record; seen jsonb := '{}'; k text; got text; was text; wrong jsonb := '[]';
BEGIN
  SELECT NOT p.many INTO one FROM memory.predicates p WHERE p.tenant_id = p_tenant AND p.scope = p_scope AND p.name = pred;
  FOR a IN SELECT f.valid_from FROM memory.facts f WHERE f.tenant_id = p_tenant AND f.scope = p_scope AND f.rule_pred = ANY (memory.rule_preds(p_rule->'ir')) AND f.rule_pred <> pred GROUP BY 1 ORDER BY 1 DESC LIMIT 50 LOOP
    s := gen_random_uuid(); n := n + 1;
    PERFORM memory.load_facts(s, p_tenant, p_scope, a);
    DELETE FROM memory.derived d WHERE d.set_id = s AND d.predicate = pred;   -- what the rule says, not what was recorded
    PERFORM memory.run_rules(s, p_tenant, p_scope, memory.active_rules(p_tenant, p_scope, p_rule));
    FOR r IN SELECT d.subject, d.object FROM memory.derived d WHERE d.set_id = s AND d.predicate = pred AND d.rule = p_rule->>'name' AND d.owner IS NULL LOOP
      k := memory.atom_text(pred, r.subject, r.object);
      IF one THEN
        SELECT memory.canon_name(p_tenant, p_scope, f.rule_obj) INTO was FROM memory.facts f WHERE f.tenant_id = p_tenant AND f.scope = p_scope AND f.rule_pred = pred AND f.owner IS NULL
           AND memory.canon_name(p_tenant, p_scope, f.rule_subj) = r.subject AND (f.valid_to IS NULL OR f.valid_to > a) ORDER BY f.valid_from LIMIT 1;
      ELSE
        SELECT r.object INTO was FROM memory.facts f WHERE f.tenant_id = p_tenant AND f.scope = p_scope AND f.rule_pred = pred AND f.owner IS NULL
           AND memory.canon_name(p_tenant, p_scope, f.rule_subj) = r.subject AND memory.canon_name(p_tenant, p_scope, f.rule_obj) = r.object AND (f.valid_to IS NULL OR f.valid_to > a) LIMIT 1;
      END IF;
      got := CASE WHEN was IS NULL THEN 'unknown' WHEN was = r.object THEN 'agreed' ELSE 'wrong' END;
      IF got = 'wrong' AND seen->>k IS DISTINCT FROM 'wrong' THEN wrong := wrong || jsonb_build_array(jsonb_build_object('claim', k, 'recorded', was, 'at', a)); END IF;
      -- the worst seen of each conclusion counts
      IF NOT seen ? k OR got = 'wrong' OR (got = 'agreed' AND seen->>k = 'unknown') THEN seen := seen || jsonb_build_object(k, got); END IF;
    END LOOP;
    DELETE FROM memory.derived d WHERE d.set_id = s;
  END LOOP;
  RETURN (SELECT jsonb_build_object('moments', n, 'conclusions', count(*), 'agreed', count(*) FILTER (WHERE v = 'agreed'), 'wrong', count(*) FILTER (WHERE v = 'wrong'),
    'unknown', count(*) FILTER (WHERE v = 'unknown'), 'wrong_examples', (SELECT coalesce(jsonb_agg(x), '[]') FROM (SELECT x FROM jsonb_array_elements(wrong) x LIMIT 10) y)) FROM jsonb_each_text(seen) e(c, v));
END $$;

-- An agent suggests a rule. It changes nothing until a person who may ALTER the scope approves it.
CREATE OR REPLACE FUNCTION memory.propose_rule(p_tenant text, p_scope text, p_name text, p_text text, p_why text, p_run uuid) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE v_ir jsonb; v int; cand jsonb; bt jsonb; n text := memory.pred_key(p_name); was text;
BEGIN
  PERFORM agentsql.require_unasserted('propose_rule');   -- executor-only
  IF n = '' THEN PERFORM agentsql.raise('MEM304', 'give the rule a name'); END IF;
  v_ir := memory.check_rule(p_tenant, p_scope, memory.parse_rule(p_text));
  SELECT r.status INTO was FROM memory.rules r WHERE r.tenant_id = p_tenant AND r.scope = p_scope AND r.status <> 'replaced' AND (r.ir = v_ir OR r.name = n) ORDER BY r.ir = v_ir DESC, r.version DESC LIMIT 1;
  IF was IS NOT NULL THEN
    PERFORM agentsql.raise('MEM314', CASE was WHEN 'denied' THEN 'a person turned this rule down' WHEN 'proposed' THEN 'this rule is already waiting for a person' ELSE 'there is already such a rule' END);
  END IF;
  SELECT coalesce(max(r.version), 0) + 1 INTO v FROM memory.rules r WHERE r.tenant_id = p_tenant AND r.scope = p_scope AND r.name = n;
  cand := jsonb_build_object('name', n, 'version', v, 'ir', v_ir);
  PERFORM memory.recheck_scope(p_tenant, p_scope, format('rule %s', n), memory.active_rules(p_tenant, p_scope, cand));
  bt := memory.backtest_rule(p_tenant, p_scope, cand);
  INSERT INTO memory.rules (tenant_id, scope, name, version, source_text, ir, status, why, backtest, proposed_in_run, created_by)
  VALUES (p_tenant, p_scope, n, v, btrim(p_text), v_ir, 'proposed', p_why, bt, p_run, 'agent:' || coalesce((SELECT r.agent_name FROM agentsql.runs r WHERE r.run_id = p_run), '?'));
  RETURN jsonb_build_object('rule', n, 'status', 'waiting for a person to approve it', 'on_past_facts', bt);
END $$;

CREATE OR REPLACE FUNCTION agentsql.exec_propose_rule(p_run uuid, executor text, p_args jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs;
BEGIN
  PERFORM agentsql.require_unasserted('exec_propose_rule');   -- executor-only
  r := agentsql.fence(p_run, executor);
  RETURN memory.propose_rule(r.tenant_id, agentsql.require_reasoning(r), p_args->>'name', p_args->>'rule', p_args->>'why', p_run);
END $$;

CREATE OR REPLACE FUNCTION memory.decide_rule(p_scope text, p_name text, p_approve boolean, p_reason text DEFAULT NULL) RETURNS text LANGUAGE plpgsql AS $$
DECLARE t text := agentsql.tenant(); r memory.rules; now_is text := CASE WHEN p_approve THEN 'active' ELSE 'denied' END;
BEGIN
  PERFORM memory.require_reasoner(p_scope);
  SELECT * INTO r FROM memory.rules x WHERE x.tenant_id = t AND x.scope = p_scope AND x.name = p_name AND x.status = 'proposed' FOR UPDATE;
  IF r.name IS NULL THEN PERFORM agentsql.raise('MEM302', format('no proposed rule %s in %s', p_name, p_scope)); END IF;
  IF p_approve THEN   -- checked again: the vocabulary, the rules and their tests may have changed since
    r.ir := memory.check_rule(t, p_scope, memory.parse_rule(r.source_text));
    PERFORM memory.recheck_scope(t, p_scope, format('rule %s', p_name), memory.active_rules(t, p_scope, jsonb_build_object('name', r.name, 'version', r.version, 'ir', r.ir)));
  END IF;
  UPDATE memory.rules x SET status = now_is, ir = r.ir, decided_by = agentsql.principal(), decided_at = clock_timestamp(), decision_reason = p_reason
   WHERE x.tenant_id = t AND x.scope = p_scope AND x.name = p_name AND x.version = r.version;
  IF p_approve THEN PERFORM memory.rules_changed(t, p_scope); END IF;
  RETURN now_is;
END $$;

-- A predicate whose claims keep coming up without a proof, in the scope of an agent that proposes rules (option
-- propose_rules), with what a model needs to suggest a rule for it. NULL when there is none. The same claims are asked
-- about once.
CREATE OR REPLACE FUNCTION memory.claim_rule_suggestion(p_enough int DEFAULT 5) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE c record; r agentsql.runs;
BEGIN
  PERFORM agentsql.require_unasserted('claim_rule_suggestion');
  SELECT p.tenant_id, p.scope, p.claim->>'predicate' AS pred, (array_agg(p.run_id ORDER BY p.at DESC))[1] AS run_id INTO c
    FROM memory.proofs p JOIN agentsql.runs x ON x.run_id = p.run_id
    JOIN agentsql.agents a ON a.tenant_id = x.tenant_id AND a.name = x.agent_name AND a.is_current AND coalesce((a.options->>'propose_rules')::boolean, false)
    LEFT JOIN memory.rule_suggestions g ON g.tenant_id = p.tenant_id AND g.scope = p.scope AND g.predicate = p.claim->>'predicate'
   WHERE p.used_for IN ('claim', 'prove') AND p.verdict IN ('unknown', 'supported') AND p.owner IS NULL AND p.at > coalesce(g.asked_at, '-infinity')
     AND NOT EXISTS (SELECT 1 FROM memory.rules q WHERE q.tenant_id = p.tenant_id AND q.scope = p.scope AND q.status = 'proposed' AND q.ir->'head'->>'pred' = p.claim->>'predicate')
   GROUP BY 1, 2, 3 HAVING count(DISTINCT p.claim) >= p_enough ORDER BY min(p.at) LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO memory.rule_suggestions (tenant_id, scope, predicate) VALUES (c.tenant_id, c.scope, c.pred)
  ON CONFLICT (tenant_id, scope, predicate) DO UPDATE SET asked_at = clock_timestamp(), error = NULL;
  SELECT * INTO r FROM agentsql.runs x WHERE x.run_id = c.run_id;
  RETURN jsonb_build_object('tenant_id', c.tenant_id, 'scope', c.scope, 'predicate', c.pred, 'run_id', c.run_id, 'agent', r.agent_name,
    'model', (SELECT to_jsonb(m) FROM agentsql.models m WHERE m.tenant_id = c.tenant_id AND m.name = coalesce(memory.scope_text(c.scope, 'extractor_model', c.tenant_id), r.model_name)),
    'predicates', memory.vocabulary(c.tenant_id, c.scope),
    'rules', (SELECT coalesce(jsonb_agg(q.source_text), '[]') FROM memory.rules q WHERE q.tenant_id = c.tenant_id AND q.scope = c.scope AND q.status IN ('active', 'denied')),
    'claims', (SELECT jsonb_agg(z) FROM (SELECT DISTINCT memory.atom_text(p.claim->>'predicate', p.claim->>'subject', p.claim->>'object') || ' is ' || p.verdict AS z FROM memory.proofs p
       WHERE p.tenant_id = c.tenant_id AND p.scope = c.scope AND p.claim->>'predicate' = c.pred AND p.owner IS NULL AND p.used_for IN ('claim', 'prove') LIMIT 20) y),
    'facts', (SELECT coalesce(jsonb_agg(z), '[]') FROM (SELECT DISTINCT memory.atom_text(f.rule_pred, f.rule_subj, f.rule_obj) AS z FROM memory.facts f
       WHERE f.tenant_id = c.tenant_id AND f.scope = c.scope AND f.rule_pred IS NOT NULL AND f.valid_to IS NULL AND f.owner IS NULL LIMIT 100) y));
END $$;
