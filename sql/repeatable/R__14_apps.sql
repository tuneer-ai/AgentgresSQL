-- AgentSQL Apps, phase A (docs/design/18-apps.md): entities and entity tools.
--
-- An entity is a table AgentSQL makes from a definition: columns from a small set of types, plus
-- row-level security written as two conditions, which rows a viewer can read (read_using) and which
-- they can write (write_using). Tools bound to an entity run as the agentsql_app role with the run's
-- caller as the viewer, so every call sees and changes only that caller's rows.
--
-- Everything an entity's definition contains ends up in DDL run with its maker's database rights and
-- in conditions evaluated by the executor's session, so nothing in it is free SQL: names are plain
-- identifiers, types come from a list, defaults are literals or one of a few functions, and the
-- conditions may call only the functions agentsql.app_expr_ok() allows (no set_config, no role
-- changes, no AgentSQL internals).

-- ---------------------------------------------------------------- what row-level security can use
-- The tenant and the viewer of the current statement, set by the executor (SET LOCAL) before it runs
-- an entity tool as agentsql_app. Outside agentsql_app there is no viewer, so nothing is visible.
CREATE OR REPLACE FUNCTION agentsql_app.tenant() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT coalesce(nullif(current_setting('agentsql.tenant_id', true), ''), 'default')
$$;
CREATE OR REPLACE FUNCTION agentsql_app.viewer() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN current_user = 'agentsql_app' THEN nullif(current_setting('agentsql_app.viewer', true), '') END
$$;
-- Whether the viewer is in a group (agentsql.principal_groups: none in open source, the directory's in
-- agentsql-managed). SECURITY DEFINER because agentsql_app can't read AgentSQL's own tables.
CREATE OR REPLACE FUNCTION agentsql_app.in_group(p_group text) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE v text := agentsql_app.viewer();
BEGIN
  IF v IS NULL THEN RETURN false; END IF;
  RETURN p_group = v OR p_group = ANY (agentsql.principal_groups(agentsql_app.tenant(), v));
END $$;
REVOKE ALL ON SCHEMA agentsql_app FROM PUBLIC;
GRANT USAGE ON SCHEMA agentsql_app TO agentsql_app;
GRANT EXECUTE ON FUNCTION agentsql_app.tenant(), agentsql_app.viewer(), agentsql_app.in_group(text) TO agentsql_app;

-- ---------------------------------------------------------------- checks on definitions
CREATE OR REPLACE FUNCTION agentsql.app_ident(p text, p_what text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF p IS NULL OR p !~ '^[a-z_][a-z0-9_]{0,62}$' THEN
    PERFORM agentsql.raise('AS110', format('%s must be a lower-case name (letters, digits, _), not %s', p_what, coalesce(quote_literal(p), 'null')));
  END IF;
  RETURN p;
END $$;

-- The column types an entity may use, normalized.
CREATE OR REPLACE FUNCTION agentsql.app_type(p text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE t text := lower(regexp_replace(trim(coalesce(p, '')), '\s+', ' ', 'g'));
BEGIN
  t := CASE t WHEN 'int' THEN 'integer' WHEN 'int4' THEN 'integer' WHEN 'int8' THEN 'bigint' WHEN 'bool' THEN 'boolean'
              WHEN 'float8' THEN 'double precision' WHEN 'float' THEN 'double precision' WHEN 'string' THEN 'text'
              WHEN 'json' THEN 'jsonb' ELSE t END;
  IF t !~ '^(text|uuid|integer|bigint|smallint|boolean|date|timestamptz|timestamp|jsonb|real|double precision|numeric(\(\d{1,3}(, ?\d{1,3})?\))?|varchar\(\d{1,5}\))(\[\])?$' THEN
    PERFORM agentsql.raise('AS111', format('unsupported column type %s: use text, varchar(n), uuid, integer, bigint, smallint, numeric, real, double precision, boolean, date, timestamp, timestamptz or jsonb (or an array of one)', coalesce(quote_literal(p), 'null')));
  END IF;
  RETURN t;
END $$;

-- The JSON-schema type of an entity column (for tool parameters).
CREATE OR REPLACE FUNCTION agentsql.app_json_type(p_type text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN p_type LIKE '%[]' THEN 'array'
    WHEN p_type IN ('integer', 'bigint', 'smallint') THEN 'integer'
    WHEN p_type IN ('real', 'double precision') OR p_type LIKE 'numeric%' THEN 'number'
    WHEN p_type = 'boolean' THEN 'boolean'
    WHEN p_type = 'jsonb' THEN 'object'
    ELSE 'string' END
$$;

-- A condition for row-level security (or an ensures check): one boolean expression that calls only
-- harmless functions. Returns why it is refused, or NULL.
CREATE OR REPLACE FUNCTION agentsql.app_expr_problem(p text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  bare text; depth int := 0; ch text; f text;
  allowed constant text[] := ARRAY[
    -- keywords that may be followed by a parenthesis
    'and', 'or', 'not', 'in', 'any', 'all', 'some', 'exists', 'select', 'from', 'where', 'when', 'then', 'else', 'case', 'end',
    'is', 'between', 'like', 'ilike', 'similar', 'array', 'row', 'values', 'on', 'using', 'as', 'cast', 'distinct', 'filter',
    -- functions
    'coalesce', 'nullif', 'greatest', 'least', 'lower', 'upper', 'trim', 'btrim', 'ltrim', 'rtrim', 'length', 'char_length',
    'substring', 'substr', 'position', 'strpos', 'starts_with', 'concat', 'replace', 'split_part', 'abs', 'round', 'floor',
    'ceil', 'now', 'current_date', 'date_trunc', 'extract', 'age', 'make_interval', 'jsonb_array_length', 'jsonb_typeof',
    'array_length', 'cardinality', 'count', 'sum', 'min', 'max', 'avg',
    'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2', 'radians', 'degrees', 'sqrt', 'power', 'pi', 'ln', 'exp', 'mod', 'sign',
    'trunc', 'ceiling', 'date_part', 'interval', 'numeric', 'to_char',
    'agentsql_app.viewer', 'agentsql_app.in_group', 'agentsql_app.tenant'];
BEGIN
  IF p IS NULL OR trim(p) = '' THEN RETURN 'it is empty'; END IF;
  IF length(p) > 4000 THEN RETURN 'it is longer than 4000 characters'; END IF;
  -- string literals can hold anything; take them out before looking at the rest
  bare := regexp_replace(p, '''([^'']|'''')*''', '''''', 'g');
  IF position(';' IN bare) > 0 THEN RETURN 'it contains ;'; END IF;
  IF position('--' IN bare) > 0 OR position('/*' IN bare) > 0 THEN RETURN 'it contains a comment'; END IF;
  IF position('$' IN bare) > 0 THEN RETURN 'it contains $ (dollar quoting and parameters are not allowed)'; END IF;
  IF position('"' IN bare) > 0 THEN RETURN 'it contains a quoted identifier'; END IF;
  IF position('\' IN bare) > 0 THEN RETURN 'it contains a backslash'; END IF;
  IF position('''' IN regexp_replace(bare, '''''', '', 'g')) > 0 THEN RETURN 'it has an unclosed string'; END IF;
  FOR i IN 1 .. length(bare) LOOP
    ch := substr(bare, i, 1);
    IF ch = '(' THEN depth := depth + 1; ELSIF ch = ')' THEN depth := depth - 1; END IF;
    IF depth < 0 THEN RETURN 'its parentheses don''t match'; END IF;
  END LOOP;
  IF depth <> 0 THEN RETURN 'its parentheses don''t match'; END IF;
  -- every name followed by "(" must be on the list (qualified names included)
  FOR f IN SELECT lower(regexp_replace(m[1], '\s', '', 'g')) FROM regexp_matches(bare, '([A-Za-z_][A-Za-z0-9_]*(\s*\.\s*[A-Za-z_][A-Za-z0-9_]*)*)\s*\(', 'g') m LOOP
    IF NOT f = ANY (allowed) THEN RETURN format('it calls %s, which conditions may not use', f); END IF;
  END LOOP;
  -- and AgentSQL's own schemas stay out of reach, called or not
  IF bare ~* '\m(agentsql|memory|pg_catalog|information_schema)\s*\.' THEN RETURN 'it refers to AgentSQL''s or the system''s tables'; END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION agentsql.check_app_expr(p text, p_what text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE why text := agentsql.app_expr_problem(p);
BEGIN
  IF why IS NOT NULL THEN PERFORM agentsql.raise('AS112', format('%s is not allowed: %s', p_what, why)); END IF;
  RETURN trim(p);
END $$;

-- A column definition → its normalized JSON and its SQL.
CREATE OR REPLACE FUNCTION agentsql.app_column(c jsonb, p_entity text) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE n text; t text; d jsonb; dsql text; chk text; out jsonb;
BEGIN
  IF jsonb_typeof(c) <> 'object' THEN PERFORM agentsql.raise('AS110', format('entity %s: each column is an object {name, type, …}', p_entity)); END IF;
  n := agentsql.app_ident(c->>'name', format('entity %s: a column name', p_entity));
  t := agentsql.app_type(c->>'type');
  out := jsonb_build_object('name', n, 'type', t);
  dsql := format('%I %s', n, t);
  IF coalesce((c->>'primary_key')::boolean, false) THEN out := out || '{"primary_key": true}'; END IF;
  IF coalesce((c->>'not_null')::boolean, false) OR coalesce((c->>'required')::boolean, false) THEN
    out := out || '{"not_null": true}'; dsql := dsql || ' NOT NULL';
  END IF;
  d := c->'default';
  IF d IS NOT NULL AND jsonb_typeof(d) <> 'null' THEN
    -- agentsql_app.viewer(): whoever makes the row (rows owned by their maker)
    IF jsonb_typeof(d) = 'string' AND lower(d #>> '{}') IN ('gen_random_uuid()', 'now()', 'current_date', 'current_timestamp', 'agentsql_app.viewer()') THEN
      dsql := dsql || ' DEFAULT ' || lower(d #>> '{}');
    ELSIF jsonb_typeof(d) IN ('string', 'number', 'boolean') THEN
      dsql := dsql || format(' DEFAULT %L::%s', d #>> '{}', t);
    ELSE
      PERFORM agentsql.raise('AS110', format('entity %s: column %s: a default is a string, number or boolean, or gen_random_uuid(), now(), current_date or agentsql_app.viewer()', p_entity, n));
    END IF;
    out := out || jsonb_build_object('default', d);
  END IF;
  IF c ? 'check_in' THEN
    IF jsonb_typeof(c->'check_in') <> 'array' OR jsonb_array_length(c->'check_in') = 0
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(c->'check_in') e WHERE jsonb_typeof(e) NOT IN ('string', 'number', 'boolean')) THEN
      PERFORM agentsql.raise('AS110', format('entity %s: column %s: check_in is a list of allowed values', p_entity, n));
    END IF;
    SELECT string_agg(format('%L::%s', e #>> '{}', t), ', ') INTO chk FROM jsonb_array_elements(c->'check_in') e;
    dsql := dsql || format(' CHECK (%I IN (%s))', n, chk);
    out := out || jsonb_build_object('check_in', c->'check_in');
  END IF;
  -- min / max: bounds a number may not cross (stock never below 0, a rating from 1 to 5)
  IF c ? 'min' OR c ? 'max' THEN
    IF t !~ '^(integer|bigint|smallint|real|double precision|numeric.*)$' OR (c ? 'min' AND jsonb_typeof(c->'min') <> 'number') OR (c ? 'max' AND jsonb_typeof(c->'max') <> 'number') THEN
      PERFORM agentsql.raise('AS110', format('entity %s: column %s: min and max are numbers, for a number column', p_entity, n));
    END IF;
    IF c ? 'min' THEN dsql := dsql || format(' CHECK (%I >= %s)', n, (c->>'min')::numeric); out := out || jsonb_build_object('min', c->'min'); END IF;
    IF c ? 'max' THEN dsql := dsql || format(' CHECK (%I <= %s)', n, (c->>'max')::numeric); out := out || jsonb_build_object('max', c->'max'); END IF;
  END IF;
  -- a computed column: a value from the row's other columns, kept up to date by Postgres
  IF c->>'computed' IS NOT NULL THEN
    PERFORM agentsql.check_app_expr(c->>'computed', format('entity %s: column %s: the computed value', p_entity, n));
    IF (c->>'computed') ~* '\m(select|now|current_date|current_timestamp|agentsql_app)\M' THEN
      PERFORM agentsql.raise('AS112', format('entity %s: column %s: a computed value uses only the row''s own columns (no now(), viewer or queries)', p_entity, n));
    END IF;
    IF d IS NOT NULL OR c ? 'check_in' OR coalesce((c->>'primary_key')::boolean, false) THEN
      PERFORM agentsql.raise('AS110', format('entity %s: column %s: a computed column has no default, allowed values or key', p_entity, n));
    END IF;
    dsql := format('%I %s GENERATED ALWAYS AS ((%s)::%s) STORED', n, t, trim(c->>'computed'), t);
    out := out || jsonb_build_object('computed', trim(c->>'computed'));
  END IF;
  IF c ? 'description' THEN out := out || jsonb_build_object('description', c->>'description'); END IF;
  RETURN out || jsonb_build_object('sql', dsql);
END $$;

-- ---------------------------------------------------------------- entities
-- Make an entity (version 1) or a new version of one. A new version may add columns and change the
-- conditions; removing a column or changing its type needs a migration, which isn't supported yet.
-- Returns the version.
CREATE OR REPLACE FUNCTION agentsql.create_entity(
  name text, columns jsonb, description text, schema_name text DEFAULT 'apps',
  read_using text DEFAULT NULL, write_using text DEFAULT NULL, options jsonb DEFAULT '{}')
RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  t text := agentsql.tenant();
  nm text := agentsql.app_ident(create_entity.name, 'an entity name');
  sch text := agentsql.app_ident(coalesce(create_entity.schema_name, 'apps'), 'a schema name');
  opts jsonb := coalesce(create_entity.options, '{}');
  tbl text;
  rd text; wr text;
  cols jsonb := '[]';
  c jsonb; cn jsonb;
  pk text[];
  prev agentsql.entities;
  other agentsql.entities;
  v int;
  defs text[] := '{}';
  guard text;
  bad text;
  building text := CASE WHEN agentsql.trusted() AND coalesce(current_setting('agentsql.principal', true), '') = ''
                        THEN nullif(current_setting('agentsql.building_tool_for', true), '') END;
BEGIN
  SELECT string_agg(k, ', ') INTO bad FROM jsonb_object_keys(opts) k WHERE k NOT IN ('table');
  IF bad IS NOT NULL THEN PERFORM agentsql.raise('AS105', format('unknown entity option(s): %s. Valid options: table', bad)); END IF;
  tbl := agentsql.app_ident(coalesce(opts->>'table', nm), 'a table name');
  IF sch IN ('agentsql', 'agentsql_app', 'agentsql_audit', 'memory', 'public', 'information_schema') OR sch LIKE 'pg\_%' THEN
    PERFORM agentsql.raise('AS110', format('entity %s: schema %s is not for entities (use your own, e.g. apps or support)', nm, sch));
  END IF;
  IF coalesce(trim(description), '') = '' THEN PERFORM agentsql.raise('AS110', format('entity %s needs a description', nm)); END IF;
  IF jsonb_typeof(columns) <> 'array' OR jsonb_array_length(columns) = 0 THEN
    PERFORM agentsql.raise('AS110', format('entity %s needs at least one column', nm));
  END IF;
  rd := agentsql.check_app_expr(coalesce(read_using, ''), format('entity %s: the read condition', nm));
  IF write_using IS NOT NULL THEN wr := agentsql.check_app_expr(write_using, format('entity %s: the write condition', nm)); END IF;

  FOR c IN SELECT * FROM jsonb_array_elements(columns) LOOP
    cn := agentsql.app_column(c, nm);
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(cols) x WHERE x->>'name' = cn->>'name') THEN
      PERFORM agentsql.raise('AS110', format('entity %s: column %s is listed twice', nm, cn->>'name'));
    END IF;
    cols := cols || cn;
  END LOOP;
  -- every entity row has a key; without one given, an id column is added
  SELECT array_agg(x->>'name') INTO pk FROM jsonb_array_elements(cols) x WHERE (x->>'primary_key')::boolean;
  IF pk IS NULL THEN
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(cols) x WHERE x->>'name' = 'id') THEN
      PERFORM agentsql.raise('AS110', format('entity %s: mark the key column(s) with primary_key', nm));
    END IF;
    cols := jsonb_build_array(agentsql.app_column('{"name": "id", "type": "uuid", "primary_key": true, "default": "gen_random_uuid()"}', nm)) || cols;
    pk := ARRAY['id'];
  END IF;

  -- the table belongs to this entity only
  SELECT * INTO other FROM agentsql.entities e WHERE e.schema_name = sch AND e.table_name = tbl AND (e.tenant_id <> t OR e.name <> nm) LIMIT 1;
  IF FOUND THEN
    PERFORM agentsql.raise('AS113', format('entity %s: table %I.%I already belongs to another entity', nm, sch, tbl));
  END IF;
  SELECT * INTO prev FROM agentsql.entities e WHERE e.tenant_id = t AND e.name = nm ORDER BY e.is_current DESC, e.version DESC LIMIT 1;
  IF NOT FOUND AND to_regclass(format('%I.%I', sch, tbl)) IS NOT NULL THEN
    PERFORM agentsql.raise('AS113', format('entity %s: table %I.%I already exists and is not an entity', nm, sch, tbl));
  END IF;
  IF FOUND AND (prev.schema_name, prev.table_name) IS DISTINCT FROM (sch, tbl) THEN
    PERFORM agentsql.raise('AS114', format('entity %s lives in %I.%I; moving it to %I.%I needs a migration', nm, prev.schema_name, prev.table_name, sch, tbl));
  END IF;
  IF FOUND THEN
    -- what was there stays as it was
    FOR c IN SELECT * FROM jsonb_array_elements(prev.columns) LOOP
      SELECT x INTO cn FROM jsonb_array_elements(cols) x WHERE x->>'name' = c->>'name';
      IF cn IS NULL THEN
        PERFORM agentsql.raise('AS114', format('entity %s: removing column %s needs a migration (not supported yet)', nm, c->>'name'));
      END IF;
      IF cn - 'description' - 'sql' IS DISTINCT FROM c - 'description' THEN
        PERFORM agentsql.raise('AS114', format('entity %s: changing column %s needs a migration (not supported yet)', nm, c->>'name'));
      END IF;
    END LOOP;
  END IF;

  -- the catalog row first: its trigger checks CREATE ENTITY (or ALTER) before anything is made
  SELECT coalesce(max(e.version), 0) + 1 INTO v FROM agentsql.entities e WHERE e.tenant_id = t AND e.name = nm;
  UPDATE agentsql.entities e SET is_current = false WHERE e.tenant_id = t AND e.name = nm AND e.is_current;
  INSERT INTO agentsql.entities (name, version, schema_name, table_name, description, columns, read_using, write_using, options,
                                 owner, made_by_agent, made_in_run, made_for)
  VALUES (nm, v, sch, tbl, trim(description), (SELECT jsonb_agg(x - 'sql') FROM jsonb_array_elements(cols) x), rd, wr, opts,
          CASE WHEN building IS NOT NULL THEN 'agent:' || building END, building,
          CASE WHEN building IS NOT NULL THEN nullif(current_setting('agentsql.building_tool_run', true), '')::uuid END,
          CASE WHEN building IS NOT NULL THEN nullif(current_setting('agentsql.building_for', true), '') END);

  EXECUTE format('CREATE SCHEMA IF NOT EXISTS %I', sch);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO agentsql_app', sch);
  IF prev.name IS NULL THEN
    SELECT array_agg(x->>'sql') INTO defs FROM jsonb_array_elements(cols) x;
    EXECUTE format('CREATE TABLE %I.%I (%s, PRIMARY KEY (%s))', sch, tbl, array_to_string(defs, ', '),
                   (SELECT string_agg(quote_ident(k), ', ') FROM unnest(pk) k));
  ELSE
    FOR cn IN SELECT x FROM jsonb_array_elements(cols) x
              WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(prev.columns) p WHERE p->>'name' = x->>'name') LOOP
      IF (cn->>'primary_key')::boolean THEN
        PERFORM agentsql.raise('AS114', format('entity %s: a new column can''t be part of the key', nm));
      END IF;
      EXECUTE format('ALTER TABLE %I.%I ADD COLUMN %s', sch, tbl, cn->>'sql');
    END LOOP;
  END IF;
  EXECUTE format('COMMENT ON TABLE %I.%I IS %L', sch, tbl, trim(description));

  -- row-level security for agentsql_app, which every entity tool runs as; rows of this tenant only.
  -- The table's owner (the role that made it: an administrator's) still sees every row, as with any
  -- table it owns, so the SQL console and admin tools keep working.
  EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', sch, tbl);
  FOR guard IN SELECT p.policyname FROM pg_policies p WHERE p.schemaname = sch AND p.tablename = tbl AND p.policyname LIKE 'entity\_%' LOOP
    EXECUTE format('DROP POLICY %I ON %I.%I', guard, sch, tbl);
  END LOOP;
  guard := format('agentsql_app.tenant() = %L', t);
  EXECUTE format('CREATE POLICY entity_read ON %I.%I FOR SELECT TO agentsql_app USING (%s AND (%s))', sch, tbl, guard, rd);
  EXECUTE format('REVOKE ALL ON %I.%I FROM agentsql_app', sch, tbl);
  EXECUTE format('GRANT SELECT ON %I.%I TO agentsql_app', sch, tbl);
  IF wr IS NOT NULL THEN
    EXECUTE format('CREATE POLICY entity_insert ON %I.%I FOR INSERT TO agentsql_app WITH CHECK (%s AND (%s))', sch, tbl, guard, wr);
    EXECUTE format('CREATE POLICY entity_update ON %I.%I FOR UPDATE TO agentsql_app USING (%s AND (%s) AND (%s)) WITH CHECK (%s AND (%s))',
                   sch, tbl, guard, rd, wr, guard, wr);
    EXECUTE format('CREATE POLICY entity_delete ON %I.%I FOR DELETE TO agentsql_app USING (%s AND (%s) AND (%s))', sch, tbl, guard, rd, wr);
    EXECUTE format('GRANT INSERT, UPDATE, DELETE ON %I.%I TO agentsql_app', sch, tbl);
  END IF;
  -- live updates for screens, and automations (R__16)
  PERFORM agentsql.install_entity_trigger(t, nm, sch, tbl);
  RETURN v;
END $$;

-- What a tool needs to know about its entity at run time.
CREATE OR REPLACE FUNCTION agentsql.entity_def(p_tenant text, p_entity text) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('name', e.name, 'version', e.version, 'schema', e.schema_name, 'table', e.table_name, 'columns', e.columns,
                            'writable', e.write_using IS NOT NULL)
  FROM agentsql.entities e WHERE e.tenant_id = p_tenant AND e.name = p_entity AND e.is_current
$$;

-- A value in an entity tool's set, when or filter: ":param", a literal, "$viewer" (whoever calls) or "$now".
-- what = 'compute' only checks the column.
CREATE OR REPLACE FUNCTION agentsql.entity_tool_value(p_name text, p_entity text, e jsonb, cols text[], pnames text[], k text, v jsonb, what text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE col jsonb;
BEGIN
  IF NOT k = ANY (cols) THEN PERFORM agentsql.raise('AS103', format('entity tool %s: entity %s has no column %s', p_name, p_entity, k)); END IF;
  SELECT x INTO col FROM jsonb_array_elements(e->'columns') x WHERE x->>'name' = k;
  IF what IN ('set', 'compute') AND col ? 'computed' THEN
    PERFORM agentsql.raise('AS103', format('entity tool %s: %s is computed from other columns; it can''t be set', p_name, k));
  END IF;
  IF what = 'compute' THEN RETURN; END IF;
  IF jsonb_typeof(v) = 'string' AND left(v #>> '{}', 1) = ':' THEN
    IF NOT substr(v #>> '{}', 2) = ANY (pnames) THEN PERFORM agentsql.raise('AS103', format('entity tool %s: %s is not one of its parameters', p_name, v #>> '{}')); END IF;
  ELSIF jsonb_typeof(v) = 'string' AND left(v #>> '{}', 1) = '$' THEN
    IF NOT (v #>> '{}') IN ('$viewer', '$now') THEN PERFORM agentsql.raise('AS103', format('entity tool %s: %s: the special values are $viewer and $now', p_name, v #>> '{}')); END IF;
  ELSIF jsonb_typeof(v) NOT IN ('string', 'number', 'boolean', 'null') OR (what = 'filter' AND jsonb_typeof(v) = 'null') THEN
    PERFORM agentsql.raise('AS103', CASE what
      WHEN 'filter' THEN format('entity tool %s: filter %s by a parameter or a value', p_name, k)
      ELSE format('entity tool %s: %s %s to a parameter or a string, number, boolean or null', p_name, what, k) END);
  END IF;
END $$;

-- The :params an expression uses must be the tool's.
CREATE OR REPLACE FUNCTION agentsql.entity_expr_params(p_name text, p_expr text, pnames text[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE n text;
BEGIN
  FOR n IN SELECT m[1] FROM regexp_matches(regexp_replace(p_expr, '''([^'']|'''')*''', '''''', 'g'), '(?<!:):([a-zA-Z_][a-zA-Z0-9_]*)', 'g') m LOOP
    IF NOT n = ANY (pnames) THEN PERFORM agentsql.raise('AS103', format('entity tool %s: :%s is not one of its parameters', p_name, n)); END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------- entity tools
-- Checks a tool's entity binding (create_tool calls this). Returns the target to store.
--   kind sql:    any SQL body, run as agentsql_app with the caller as viewer; optional ensures check
--   kind entity: target {op: insert|update|delete|get|list, set?, key?, filter?, limit?}; AgentSQL writes
--                the SQL. Values are parameters (":name") or literals; nothing else.
CREATE OR REPLACE FUNCTION agentsql.check_entity_tool(p_name text, p_kind text, p_entity text, p_params jsonb, p_target jsonb,
                                                     p_side_effect text, p_ensures text)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  e jsonb := agentsql.entity_def(agentsql.tenant(), p_entity);
  op text; cols text[]; pnames text[]; k text; v jsonb; pk text[]; tgt jsonb;
BEGIN
  IF p_entity IS NULL THEN
    IF p_kind = 'entity' THEN PERFORM agentsql.raise('AS103', format('entity tool %s needs entity = <entity name>', p_name)); END IF;
    IF p_ensures IS NOT NULL THEN PERFORM agentsql.raise('AS105', format('tool %s: ensures applies to tools bound to an entity', p_name)); END IF;
    RETURN p_target;
  END IF;
  IF p_kind NOT IN ('sql', 'entity') THEN
    PERFORM agentsql.raise('AS105', format('tool %s: only sql and entity tools can be bound to an entity (this one is kind %s)', p_name, p_kind));
  END IF;
  IF e IS NULL THEN PERFORM agentsql.raise('AS101', format('tool %s: no entity "%s"', p_name, p_entity)); END IF;
  IF p_side_effect = 'write' AND NOT (e->>'writable')::boolean THEN
    PERFORM agentsql.raise('AS115', format('tool %s writes, but entity %s has no write condition (nobody can write its rows)', p_name, p_entity));
  END IF;
  IF p_ensures IS NOT NULL THEN
    IF p_kind <> 'sql' THEN PERFORM agentsql.raise('AS105', format('tool %s: ensures applies to sql tools', p_name)); END IF;
    PERFORM agentsql.check_app_expr(p_ensures, format('tool %s: the ensures condition', p_name));
  END IF;
  IF p_kind = 'sql' THEN RETURN p_target; END IF;

  -- entity tools
  op := lower(coalesce(p_target->>'op', ''));
  -- steps: a workflow of other actions, in one transaction (R__17)
  IF op = 'steps' THEN
    tgt := agentsql.check_workflow(p_name, p_target, p_params);
    IF (tgt->>'writes')::boolean AND p_side_effect <> 'write' THEN
      PERFORM agentsql.raise('AS103', format('workflow %s changes rows: side_effect = write', p_name));
    END IF;
    RETURN tgt - 'writes';
  END IF;
  -- claim: take the first matching row (by order_by, or the nearest with near) that nobody else is taking,
  -- and change it in the same statement: dispatch, queues, booking a slot, picking stock
  IF op NOT IN ('insert', 'update', 'delete', 'get', 'list', 'claim') THEN
    PERFORM agentsql.raise('AS103', format('entity tool %s: op is insert, update, delete, get, list or claim', p_name));
  END IF;
  IF (op IN ('insert', 'update', 'delete', 'claim')) <> (p_side_effect = 'write') THEN
    PERFORM agentsql.raise('AS103', format('entity tool %s: %s is side_effect = %s', p_name, op, CASE WHEN op IN ('get', 'list') THEN 'read' ELSE 'write' END));
  END IF;
  SELECT array_agg(c->>'name') INTO cols FROM jsonb_array_elements(e->'columns') c;
  SELECT array_agg(c->>'name') INTO pk FROM jsonb_array_elements(e->'columns') c WHERE (c->>'primary_key')::boolean;
  SELECT coalesce(array_agg(p->>'name'), '{}') INTO pnames FROM jsonb_array_elements(coalesce(p_params, '[]')) p;
  tgt := jsonb_build_object('op', op);
  -- set: column → ":param", a value, "$viewer" (whoever calls) or "$now"
  IF op IN ('insert', 'update', 'claim') THEN
    IF (jsonb_typeof(p_target->'set') IS DISTINCT FROM 'object' OR p_target->'set' = '{}')
       AND (op = 'insert' OR jsonb_typeof(p_target->'compute') IS DISTINCT FROM 'object' OR p_target->'compute' = '{}') THEN
      PERFORM agentsql.raise('AS103', format('entity tool %s: %s needs set = {column: ":param", a value, "$viewer" or "$now"}', p_name, op));
    END IF;
    FOR k, v IN SELECT * FROM jsonb_each(coalesce(p_target->'set', '{}')) LOOP
      PERFORM agentsql.entity_tool_value(p_name, p_entity, e, cols, pnames, k, v, 'set');
      IF op IN ('update', 'claim') AND k = ANY (pk) THEN PERFORM agentsql.raise('AS103', format('entity tool %s: the key (%s) can''t be changed', p_name, k)); END IF;
    END LOOP;
    IF p_target ? 'set' THEN tgt := tgt || jsonb_build_object('set', p_target->'set'); END IF;
  END IF;
  -- compute (update): column → an expression over the row's columns and parameters
  IF p_target ? 'compute' THEN
    IF op NOT IN ('update', 'claim') OR jsonb_typeof(p_target->'compute') <> 'object' THEN
      PERFORM agentsql.raise('AS103', format('entity tool %s: compute = {column: expression} is for update and claim', p_name));
    END IF;
    FOR k, v IN SELECT * FROM jsonb_each(p_target->'compute') LOOP
      PERFORM agentsql.entity_tool_value(p_name, p_entity, e, cols, pnames, k, '"x"', 'compute');
      IF k = ANY (pk) OR coalesce(p_target->'set', '{}') ? k THEN PERFORM agentsql.raise('AS103', format('entity tool %s: compute %s: not the key, and not also in set', p_name, k)); END IF;
      IF jsonb_typeof(v) <> 'string' THEN PERFORM agentsql.raise('AS103', format('entity tool %s: compute %s is an expression (a string)', p_name, k)); END IF;
      PERFORM agentsql.check_app_expr(v #>> '{}', format('entity tool %s: compute %s', p_name, k));
      PERFORM agentsql.entity_expr_params(p_name, v #>> '{}', pnames);
    END LOOP;
    tgt := tgt || jsonb_build_object('compute', p_target->'compute');
  END IF;
  -- update, delete and get find one row by its key, from parameters of the same names
  IF op IN ('update', 'delete', 'get') THEN
    FOREACH k IN ARRAY pk LOOP
      IF NOT k = ANY (pnames) THEN
        PERFORM agentsql.raise('AS103', format('entity tool %s: %s finds the row by its key, so it needs a parameter %s', p_name, op, k));
      END IF;
    END LOOP;
    tgt := tgt || jsonb_build_object('key', to_jsonb(pk));
  END IF;
  -- when (update, delete, get): only if the row is in this state, checked in the same statement
  IF p_target ? 'when' THEN
    IF op NOT IN ('update', 'delete', 'get', 'claim') OR jsonb_typeof(p_target->'when') <> 'object' THEN
      PERFORM agentsql.raise('AS103', format('entity tool %s: when = {column: value} is for update, delete, get and claim', p_name));
    END IF;
    FOR k, v IN SELECT * FROM jsonb_each(p_target->'when') LOOP
      PERFORM agentsql.entity_tool_value(p_name, p_entity, e, cols, pnames, k, v, 'when');
    END LOOP;
    tgt := tgt || jsonb_build_object('when', p_target->'when');
  END IF;
  -- list: equality filters (an omitted optional parameter doesn't filter), text search, distance
  IF op IN ('list', 'claim') THEN
    IF p_target ? 'filter' THEN
      IF jsonb_typeof(p_target->'filter') <> 'object' THEN PERFORM agentsql.raise('AS103', format('entity tool %s: filter = {column: ":param" or a value}', p_name)); END IF;
      FOR k, v IN SELECT * FROM jsonb_each(p_target->'filter') LOOP
        PERFORM agentsql.entity_tool_value(p_name, p_entity, e, cols, pnames, k, v, 'filter');
      END LOOP;
      tgt := tgt || jsonb_build_object('filter', p_target->'filter');
    END IF;
    IF p_target ? 'search' THEN
      IF jsonb_typeof(p_target->'search'->'columns') IS DISTINCT FROM 'array' OR left(coalesce(p_target->'search'->>'query', ''), 1) <> ':'
         OR NOT substr(p_target->'search'->>'query', 2) = ANY (pnames)
         OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(p_target->'search'->'columns') x WHERE NOT x = ANY (cols)) THEN
        PERFORM agentsql.raise('AS103', format('entity tool %s: search = {columns: [text columns], query: ":param"}', p_name));
      END IF;
      tgt := tgt || jsonb_build_object('search', p_target->'search');
    END IF;
    IF p_target ? 'near' THEN
      IF NOT coalesce(p_target->'near'->>'lat_column', '') = ANY (cols) OR NOT coalesce(p_target->'near'->>'lng_column', '') = ANY (cols) THEN
        PERFORM agentsql.raise('AS103', format('entity tool %s: near = {lat, lng, lat_column, lng_column, within_km?}: lat_column and lng_column are columns of %s', p_name, p_entity));
      END IF;
      FOREACH k IN ARRAY ARRAY['lat', 'lng', 'within_km'] LOOP
        v := p_target->'near'->k;
        IF v IS NULL AND k = 'within_km' THEN CONTINUE; END IF;
        IF NOT (jsonb_typeof(v) = 'number' OR (jsonb_typeof(v) = 'string' AND left(v #>> '{}', 1) = ':' AND substr(v #>> '{}', 2) = ANY (pnames))) THEN
          PERFORM agentsql.raise('AS103', format('entity tool %s: near %s is a number or ":param"', p_name, k));
        END IF;
      END LOOP;
      tgt := tgt || jsonb_build_object('near', p_target->'near');
    END IF;
    IF p_target ? 'order_by' THEN
      IF NOT (p_target->>'order_by') = ANY (cols) THEN PERFORM agentsql.raise('AS103', format('entity tool %s: order_by is a column of %s', p_name, p_entity)); END IF;
      tgt := tgt || jsonb_build_object('order_by', p_target->>'order_by', 'descending', coalesce((p_target->>'descending')::boolean, false));
    END IF;
    IF op = 'list' THEN tgt := tgt || jsonb_build_object('limit', least(greatest(coalesce((p_target->>'limit')::int, 100), 1), 1000));
    ELSIF p_target ? 'search' OR p_target ? 'limit' THEN PERFORM agentsql.raise('AS103', format('entity tool %s: claim takes one row: no search or limit', p_name));
    END IF;
  END IF;
  SELECT string_agg(k2, ', ') INTO k FROM jsonb_object_keys(p_target) k2
    WHERE k2 NOT IN ('op', 'set', 'compute', 'when', 'filter', 'search', 'near', 'order_by', 'descending', 'limit', 'key');
  IF k IS NOT NULL THEN PERFORM agentsql.raise('AS105', format('entity tool %s: unknown target setting(s): %s', p_name, k)); END IF;
  RETURN tgt;
END $$;

-- ---------------------------------------------------------------- actions
-- An action is a tool bound to an entity, plus the policies its definition asks for:
--   requires: a condition checked before every call (a BEFORE CALL policy that denies)
--   approval: {"from": role, "within": '4 hours', "when": condition} (a policy that requires approval)
-- body (kind sql) or target (kind entity) as for create_tool. Returns the tool's version.
CREATE OR REPLACE FUNCTION agentsql.create_action(
  name text, entity text, kind text, params jsonb, description text,
  body text DEFAULT NULL, target jsonb DEFAULT NULL, requires text DEFAULT NULL, ensures text DEFAULT NULL,
  approval jsonb DEFAULT NULL, options jsonb DEFAULT '{}')
RETURNS int LANGUAGE plpgsql AS $$
DECLARE v int; opts jsonb := coalesce(options, '{}') || jsonb_build_object('entity', create_action.entity);
BEGIN
  IF ensures IS NOT NULL THEN opts := opts || jsonb_build_object('ensures', ensures); END IF;
  IF NOT opts ? 'side_effect' AND kind = 'entity' THEN
    opts := opts || jsonb_build_object('side_effect', CASE WHEN lower(target->>'op') IN ('get', 'list') THEN 'read' ELSE 'write' END);
  END IF;
  v := agentsql.create_tool(name, kind, params, description, body, target, opts);
  IF requires IS NOT NULL THEN
    PERFORM agentsql.create_policy(name || '_requires', jsonb_build_object('kind', 'tool', 'name', name), 'before_tool', requires, 'deny',
                                   jsonb_build_object('message', format('%s: its requirement is not met', name)));
  END IF;
  IF approval IS NOT NULL THEN
    IF approval->>'from' IS NULL THEN PERFORM agentsql.raise('AS103', format('action %s: approval needs from = <role>', name)); END IF;
    PERFORM agentsql.create_policy(name || '_approval', jsonb_build_object('kind', 'tool', 'name', name), 'before_tool',
                                   CASE WHEN approval->>'when' IS NULL THEN 'approval_granted()'
                                        ELSE format('NOT (%s) OR approval_granted()', approval->>'when') END,
                                   'require_approval',
                                   jsonb_strip_nulls(jsonb_build_object('approver_role', approval->>'from', 'approval_ttl', approval->>'within',
                                                                        'message', format('%s needs approval from %s', name, approval->>'from'))));
  END IF;
  RETURN v;
END $$;

-- ---------------------------------------------------------------- agents defining apps (agent option build_apps)
-- define_entity and define_action: built-in tools for agents with build_apps. They make entities and
-- entity tools (never SQL tools: an agent's actions are SQL AgentSQL writes), owned by the agent.
-- The gate checks them (define_app_error, and CREATE ENTITY / CREATE TOOL:entity in
-- gate_privilege_error); the executor calls exec_define_entity / exec_define_action.

-- The actions an agent defined: offered to it, as its built tools are.
CREATE OR REPLACE FUNCTION agentsql.defined_actions(p_tenant text, p_agent text) RETURNS text[] LANGUAGE sql STABLE AS $$
  SELECT coalesce(array_agg(t.name ORDER BY t.name), '{}') FROM agentsql.tools t
  WHERE t.tenant_id = p_tenant AND t.built_by_agent = p_agent AND t.is_current AND (t.kind = 'entity' OR t.app)
$$;

-- What the model is told is wrong with a define_* call, or NULL.
CREATE OR REPLACE FUNCTION agentsql.define_app_error(r agentsql.runs, a agentsql.agents, p_tool text, args jsonb) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE nm text := args->>'name'; other_owner text; e jsonb; max_n int := coalesce((a.options->>'max_defined')::int, 50);
BEGIN
  IF coalesce((a.options->>'build_apps')::boolean, false) IS NOT TRUE THEN
    RETURN format('agent %s can''t define apps (agent option build_apps is off)', a.name);
  END IF;
  IF nm IS NULL OR nm !~ '^[a-z][a-z0-9_]{1,62}$' THEN
    RETURN 'name: 2 to 63 lower-case letters, digits and underscores, starting with a letter';
  END IF;
  IF coalesce(btrim(args->>'description'), '') = '' THEN RETURN 'description: say what it is for'; END IF;
  IF p_tool = 'define_entity' THEN
    IF args ? 'view' THEN
      IF jsonb_typeof(args->'view') <> 'object' THEN RETURN 'view: {from, join?, fields, filter?}'; END IF;
      IF args ? 'columns' THEN RETURN 'an entity has columns or is a view, not both'; END IF;
    ELSIF jsonb_typeof(args->'columns') IS DISTINCT FROM 'array' OR jsonb_array_length(args->'columns') = 0 THEN
      RETURN 'columns: a list of {name, type} (or view, for joins and totals over entities)';
    END IF;
    IF args ? 'access' AND args->>'access' NOT IN ('owner', 'shared', 'read_only', 'custom') THEN
      RETURN 'access: owner (each person sees and changes their own rows), shared (everyone sees and changes every row), read_only (everyone sees, nobody changes) or custom (who_can_see, who_can_change)';
    END IF;
    IF (args ? 'who_can_see' OR args ? 'who_can_change') AND args->>'access' IS DISTINCT FROM 'custom' THEN
      RETURN 'who_can_see and who_can_change go with access custom';
    END IF;
    SELECT x.owner INTO other_owner FROM agentsql.entities x WHERE x.tenant_id = r.tenant_id AND x.name = nm ORDER BY x.version DESC LIMIT 1;
    IF FOUND AND other_owner IS DISTINCT FROM 'agent:' || a.name THEN
      RETURN format('an entity named %s already exists and isn''t one you defined; use it, or choose another name', nm);
    END IF;
    IF NOT FOUND AND (SELECT count(*) FROM agentsql.entities x WHERE x.tenant_id = r.tenant_id AND x.is_current AND x.owner = 'agent:' || a.name) >= max_n THEN
      RETURN format('agent %s has defined %s entities, its limit (max_defined)', a.name, max_n);
    END IF;
  ELSE
    e := agentsql.entity_def(r.tenant_id, args->>'entity');
    IF e IS NULL THEN RETURN format('entity: no entity "%s" (define it first with define_entity)', coalesce(args->>'entity', '')); END IF;
    IF lower(coalesce(args->>'op', '')) NOT IN ('insert', 'update', 'delete', 'get', 'list', 'claim', 'steps') THEN
      RETURN 'op: insert, update, delete, get, list, claim or steps';
    END IF;
    IF EXISTS (SELECT 1 FROM agentsql.tools x WHERE x.tenant_id = r.tenant_id AND x.name = nm AND x.built_by_agent IS DISTINCT FROM a.name) THEN
      RETURN format('a tool named %s already exists and isn''t one you defined; choose another name', nm);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM agentsql.tools x WHERE x.tenant_id = r.tenant_id AND x.name = nm)
       AND (SELECT count(*) FROM agentsql.tools x WHERE x.tenant_id = r.tenant_id AND x.is_current AND x.kind = 'entity' AND x.built_by_agent = a.name) >= max_n THEN
      RETURN format('agent %s has defined %s actions, its limit (max_defined)', a.name, max_n);
    END IF;
  END IF;
  IF nm IN ('update_plan', 'ask_user', 'load_skill', 'read_skill_file', 'search_tools', 'search_feed', 'build_tool', 'write_skill',
            'create_agent', 'define_entity', 'define_action', 'define_surface', 'define_automation', 'define_connector', 'final_answer') THEN
    RETURN format('"%s" is the name of a built-in tool', nm);
  END IF;
  RETURN NULL;
END $$;

-- Define (or redefine) an entity as the run's agent. Executor-only.
CREATE OR REPLACE FUNCTION agentsql.make_defined_entity(r agentsql.runs, a agentsql.agents, p_args jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE err text; v int; prev text := current_setting('agentsql.tenant_id', true); nm text := p_args->>'name';
  access text := coalesce(p_args->>'access', 'owner'); cols jsonb := '[]'; c jsonb; rd text; wr text; e agentsql.entities;
BEGIN
  PERFORM agentsql.require_unasserted('make_defined_entity');   -- executor-only
  err := agentsql.define_app_error(r, a, 'define_entity', p_args);
  IF err IS NOT NULL THEN PERFORM agentsql.raise('AS103', err); END IF;
  err := agentsql.gate_privilege_error(r, jsonb_populate_record(NULL::agentsql.steps,
           jsonb_build_object('run_id', r.run_id, 'kind', 'tool', 'tool_name', 'define_entity', 'args', p_args)));
  IF err IS NOT NULL THEN PERFORM agentsql.raise('AS450', 'permission denied: ' || err); END IF;
  IF p_args ? 'view' THEN
    PERFORM agentsql.making_as(r, a, true, prev);
    PERFORM set_config('agentsql.building_for', left(memory.goal_text(r.input), 1000), true);
    BEGIN
      v := agentsql.create_view(nm, p_args->'view', p_args->>'description', coalesce(p_args->>'schema', 'apps'));
    EXCEPTION WHEN OTHERS THEN
      PERFORM agentsql.making_as(r, a, false, prev);
      PERFORM set_config('agentsql.building_for', '', true);
      RAISE;
    END;
    PERFORM agentsql.making_as(r, a, false, prev);
    PERFORM set_config('agentsql.building_for', '', true);
    RETURN jsonb_build_object('name', nm, 'version', v, 'view', true,
      'columns', (SELECT jsonb_agg(cc->>'name') FROM agentsql.entities x, jsonb_array_elements(x.columns) cc WHERE x.tenant_id = r.tenant_id AND x.name = nm AND x.is_current));
  END IF;
  -- the columns as the model gives them: {name, type, required?, default?, allowed?, primary_key?, description?}
  FOR c IN SELECT * FROM jsonb_array_elements(p_args->'columns') LOOP
    cols := cols || jsonb_strip_nulls(jsonb_build_object('name', c->>'name', 'type', c->>'type',
              'not_null', CASE WHEN coalesce((c->>'required')::boolean, false) THEN true END,
              'primary_key', CASE WHEN coalesce((c->>'primary_key')::boolean, false) THEN true END,
              'default', c->'default', 'check_in', coalesce(c->'allowed', c->'check_in'), 'computed', c->>'computed', 'min', c->'min', 'max', c->'max', 'description', c->>'description'));
  END LOOP;
  IF access = 'owner' THEN
    -- each row belongs to whoever made it
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(cols) x WHERE x->>'name' = 'owner') THEN
      cols := cols || '[{"name": "owner", "type": "text", "not_null": true, "default": "agentsql_app.viewer()", "description": "Who made the row"}]';
    END IF;
    rd := 'owner = agentsql_app.viewer()'; wr := rd;
  ELSIF access = 'shared' THEN rd := 'true'; wr := 'true';
  ELSIF access = 'read_only' THEN rd := 'true'; wr := NULL;
  ELSE
    -- custom: conditions over the row and agentsql_app.viewer() (checked like any app condition), e.g.
    -- rider = agentsql_app.viewer() OR driver = agentsql_app.viewer() OR status = 'requested'
    rd := nullif(btrim(coalesce(p_args->>'who_can_see', '')), '');
    wr := nullif(btrim(coalesce(p_args->>'who_can_change', '')), '');
    IF rd IS NULL THEN PERFORM agentsql.raise('AS103', 'access custom needs who_can_see (and who_can_change, unless nobody changes rows)'); END IF;
  END IF;
  -- a redefinition keeps what an earlier version added (the owner column) unless the model lists it
  SELECT * INTO e FROM agentsql.entities x WHERE x.tenant_id = r.tenant_id AND x.name = nm AND x.is_current;
  IF FOUND THEN
    FOR c IN SELECT * FROM jsonb_array_elements(e.columns) LOOP
      IF c->>'name' <> 'id' AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(cols) x WHERE x->>'name' = c->>'name') THEN
        cols := cols || c;
      END IF;
    END LOOP;
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(cols) x WHERE x->>'name' = 'id') AND EXISTS (SELECT 1 FROM jsonb_array_elements(e.columns) x WHERE x->>'name' = 'id') THEN
      cols := jsonb_build_array((SELECT x FROM jsonb_array_elements(e.columns) x WHERE x->>'name' = 'id')) || cols;
    END IF;
  END IF;
  PERFORM agentsql.making_as(r, a, true, prev);
  PERFORM set_config('agentsql.building_for', left(memory.goal_text(r.input), 1000), true);
  BEGIN
    v := agentsql.create_entity(nm, cols, p_args->>'description', coalesce(p_args->>'schema', 'apps'), rd, wr, '{}');
  EXCEPTION WHEN OTHERS THEN
    PERFORM agentsql.making_as(r, a, false, prev);
    PERFORM set_config('agentsql.building_for', '', true);
    RAISE;
  END;
  PERFORM agentsql.making_as(r, a, false, prev);
  PERFORM set_config('agentsql.building_for', '', true);
  SELECT * INTO e FROM agentsql.entities x WHERE x.tenant_id = r.tenant_id AND x.name = nm AND x.is_current;
  RETURN jsonb_build_object('name', nm, 'version', v, 'table', e.schema_name || '.' || e.table_name, 'access', access,
                            'columns', (SELECT jsonb_agg(jsonb_build_object('name', x->>'name', 'type', x->>'type')) FROM jsonb_array_elements(e.columns) x));
END $$;

-- Define (or redefine) an action (an entity tool) as the run's agent. Parameters it needs and doesn't
-- declare are added, typed from the entity's columns: the key for update, delete and get, and every
-- ":param" in set and filter. Executor-only.
-- What define_action makes of its arguments: the target, and the parameters (declared, or found in
-- set, when, filter, compute, search, near and a workflow's steps). make_defined_action and validate_app use it.
CREATE OR REPLACE FUNCTION agentsql.defined_action_parts(p_tenant text, p_args jsonb) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE e jsonb; op text := lower(p_args->>'op'); params jsonb := coalesce(p_args->'params', '[]'); target jsonb; k text; val jsonb; col jsonb;
BEGIN
  e := agentsql.entity_def(p_tenant, p_args->>'entity');
  IF jsonb_typeof(params) <> 'array' THEN PERFORM agentsql.raise('AS103', 'params: a list of {name, type}'); END IF;
  -- (only the top level loses its nulls: set {"claimed_by": null} clears a column)
  SELECT coalesce(jsonb_object_agg(k2, v2), '{}') INTO target FROM jsonb_each(jsonb_build_object('op', op, 'set', p_args->'set', 'compute', p_args->'compute', 'when', p_args->'when',
                                                 'filter', p_args->'filter', 'search', p_args->'search', 'near', p_args->'near',
                                                 'order_by', p_args->'order_by', 'descending', p_args->'descending', 'limit', p_args->'limit',
                                                 'steps', p_args->'steps', 'result', p_args->'result')) x(k2, v2)
  WHERE v2 IS NOT NULL AND jsonb_typeof(v2) <> 'null';
  -- the key, for the operations that find one row
  IF op IN ('update', 'delete', 'get') THEN
    FOR col IN SELECT x FROM jsonb_array_elements(e->'columns') x WHERE (x->>'primary_key')::boolean LOOP
      IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(params) p WHERE p->>'name' = col->>'name') THEN
        params := params || jsonb_build_object('name', col->>'name', 'type', agentsql.app_json_type(col->>'type'), 'description', 'The key of the row');
      END IF;
    END LOOP;
  END IF;
  -- ":param" values in set, when and filter, and in compute, search and near
  -- (each separately: the same column can be in when and set, e.g. when {mark: null}, set {mark: ":mark"})
  FOR k, val IN SELECT * FROM jsonb_each(coalesce(p_args->'set', '{}')) UNION ALL SELECT * FROM jsonb_each(coalesce(p_args->'when', '{}'))
                UNION ALL SELECT * FROM jsonb_each(coalesce(p_args->'filter', '{}')) LOOP
    IF jsonb_typeof(val) = 'string' AND left(val #>> '{}', 1) = ':'
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(params) p WHERE p->>'name' = substr(val #>> '{}', 2)) THEN
      SELECT x INTO col FROM jsonb_array_elements(e->'columns') x WHERE x->>'name' = k;
      params := params || jsonb_strip_nulls(jsonb_build_object('name', substr(val #>> '{}', 2),
                  'type', CASE WHEN col IS NOT NULL THEN agentsql.app_json_type(col->>'type') ELSE 'string' END,
                  'required', CASE WHEN op = 'insert' AND coalesce((col->>'not_null')::boolean, false) AND col->'default' IS NULL THEN NULL ELSE false END,
                  'description', col->>'description'));
    END IF;
  END LOOP;
  FOR k IN SELECT DISTINCT m[1] FROM regexp_matches(coalesce((SELECT string_agg(x, ' ') FROM jsonb_each_text(coalesce(p_args->'compute', '{}')) t(c, x)), '')
                                                     || ' ' || coalesce(p_args->'search'->>'query', '') || ' ' || coalesce(p_args->'near'->>'lat', '')
                                                     || ' ' || coalesce(p_args->'near'->>'lng', '') || ' ' || coalesce(p_args->'near'->>'within_km', ''),
                                                     '(?<!:):([a-zA-Z_][a-zA-Z0-9_]*)', 'g') m LOOP
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(params) p WHERE p->>'name' = k) THEN
      params := params || jsonb_build_object('name', k, 'type', CASE WHEN p_args->'search'->>'query' = ':' || k THEN 'string' ELSE 'number' END,
                                             'required', p_args->'search'->>'query' IS DISTINCT FROM ':' || k);
    END IF;
  END LOOP;
  -- a workflow's ":param" values: typed from the parameter of the step's action they feed; foreach lists are arrays
  IF op = 'steps' THEN
    FOR col IN SELECT x FROM jsonb_array_elements(coalesce(p_args->'steps', '[]')) x LOOP
      IF left(coalesce(col->>'foreach', ''), 1) = ':' AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(params) p WHERE p->>'name' = substr(col->>'foreach', 2)) THEN
        params := params || jsonb_build_object('name', substr(col->>'foreach', 2), 'type', 'array', 'description', 'A list: the step runs once for each item');
      END IF;
      FOR k, val IN SELECT * FROM jsonb_each(coalesce(col->'args', '{}')) LOOP
        IF jsonb_typeof(val) = 'string' AND left(val #>> '{}', 1) = ':'
           AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(params) p WHERE p->>'name' = substr(val #>> '{}', 2)) THEN
          params := params || jsonb_build_object('name', substr(val #>> '{}', 2),
                      'type', coalesce((SELECT t.params_schema->'properties'->k->>'type' FROM agentsql.tools t WHERE t.tenant_id = p_tenant AND t.name = col->>'action' AND t.is_current), 'string'));
        END IF;
      END LOOP;
    END LOOP;
  END IF;
  RETURN jsonb_build_object('target', target, 'params', params);
END $$;

CREATE OR REPLACE FUNCTION agentsql.make_defined_action(r agentsql.runs, a agentsql.agents, p_args jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE err text; v int; prev text := current_setting('agentsql.tenant_id', true); nm text := p_args->>'name';
  op text := lower(p_args->>'op'); params jsonb; target jsonb; parts jsonb;
BEGIN
  PERFORM agentsql.require_unasserted('make_defined_action');   -- executor-only
  err := agentsql.define_app_error(r, a, 'define_action', p_args);
  IF err IS NOT NULL THEN PERFORM agentsql.raise('AS103', err); END IF;
  err := agentsql.gate_privilege_error(r, jsonb_populate_record(NULL::agentsql.steps,
           jsonb_build_object('run_id', r.run_id, 'kind', 'tool', 'tool_name', 'define_action', 'args', p_args)));
  IF err IS NOT NULL THEN PERFORM agentsql.raise('AS450', 'permission denied: ' || err); END IF;
  parts := agentsql.defined_action_parts(r.tenant_id, p_args);
  target := parts->'target'; params := parts->'params';
  PERFORM agentsql.making_as(r, a, true, prev);
  BEGIN
    v := agentsql.create_action(nm, p_args->>'entity', 'entity', params, p_args->>'description', NULL, target);
  EXCEPTION WHEN OTHERS THEN
    PERFORM agentsql.making_as(r, a, false, prev);
    RAISE;
  END;
  PERFORM agentsql.making_as(r, a, false, prev);
  RETURN jsonb_build_object('name', nm, 'version', v, 'entity', p_args->>'entity', 'op', op,
                            'params', (SELECT jsonb_agg(jsonb_build_object('name', p->>'name', 'type', p->>'type')) FROM jsonb_array_elements(params) p));
END $$;

CREATE OR REPLACE FUNCTION agentsql.exec_define_entity(p_run uuid, executor text, p_args jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; a agentsql.agents;
BEGIN
  PERFORM agentsql.require_unasserted('exec_define_entity');   -- executor-only
  r := agentsql.fence(p_run, executor);
  SELECT * INTO a FROM agentsql.agents WHERE tenant_id = r.tenant_id AND name = r.agent_name AND version = r.agent_version;
  RETURN agentsql.make_defined_entity(r, a, p_args);
END $$;

CREATE OR REPLACE FUNCTION agentsql.exec_define_action(p_run uuid, executor text, p_args jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; a agentsql.agents;
BEGIN
  PERFORM agentsql.require_unasserted('exec_define_action');   -- executor-only
  r := agentsql.fence(p_run, executor);
  SELECT * INTO a FROM agentsql.agents WHERE tenant_id = r.tenant_id AND name = r.agent_name AND version = r.agent_version;
  RETURN agentsql.make_defined_action(r, a, p_args);
END $$;
