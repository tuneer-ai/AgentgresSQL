-- Tools agents build (agent option build_tools). Only code tools: Python or JavaScript run in the
-- sandbox, with no network and no files, so a tool an agent writes can compute but not reach anything.
-- A built tool is registered in the tools catalog like any other, versioned, and goes through the
-- gate, policies and grants like any other. It is also posted to the feed (agentsql.feed_posts): what
-- it does, what it was made for, and every use since. Any agent's run finds it there by meaning
-- (search_feed) and may use it; only the agent that built it makes new versions of it. A person can
-- attach one to any agent, change it or delete it.

-- The current tools an agent built itself.
CREATE OR REPLACE FUNCTION agentsql.built_tools(p_tenant text, p_agent text) RETURNS text[] LANGUAGE sql STABLE AS $$
  SELECT coalesce(array_agg(t.name ORDER BY t.name), '{}') FROM agentsql.tools t
  WHERE t.tenant_id = p_tenant AND t.built_by_agent = p_agent AND t.is_current AND t.kind IN ('code', 'function')
$$;

-- The tools agents made, which any agent may use without having them attached: sandboxed code that
-- reaches nothing (no network, no files, no database), and the tools that call agents agents created
-- (with grants enforced, calling one still needs INVOKE on its agent). The model is shown another
-- agent's only once the run finds it in the feed (search_feed); the agent that made one always sees it.
-- Whether what agents made is still worth offering, judged by how it has done (feed uses count as worked only
-- when the request succeeded): used three times and worked less than half the time, it isn't; an agent is
-- offered once it has proved itself (helped a request that succeeded, or was made from one by the after-run
-- review), so one made in a run that then failed stays out.
CREATE OR REPLACE FUNCTION agentsql.feed_post_reliable(f agentsql.feed_posts) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT NOT (f.uses >= 3 AND f.successes * 2 < f.uses)
$$;
CREATE OR REPLACE FUNCTION agentsql.feed_post_usable(f agentsql.feed_posts) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT agentsql.feed_post_reliable(f)
     AND (f.kind <> 'agent' OR f.successes > 0
          OR EXISTS (SELECT 1 FROM agentsql.runs m JOIN agentsql.runs root ON root.run_id = m.root_run_id
                     WHERE m.run_id = f.made_in_run AND root.status = 'succeeded'
                       AND NOT EXISTS (SELECT 1 FROM agentsql.outcomes o WHERE o.run_id = root.run_id AND o.success = false)))
$$;

-- The tools agents made that any run may use without having them attached. Only ones with a record that
-- isn't bad (an agent not yet proven can still be used, e.g. in the run that made it; the feed doesn't offer it):
-- a broken built tool (the "string" tool DeepSeek made, failing every call) was attached to every run and
-- called again and again, whatever the feed said of it.
CREATE OR REPLACE FUNCTION agentsql.agent_built_tools(p_tenant text, a agentsql.agents) RETURNS text[] LANGUAGE sql STABLE AS $$
  SELECT coalesce(array_agg(t.name ORDER BY t.name), '{}') FROM agentsql.tools t
  WHERE t.tenant_id = p_tenant AND t.built_by_agent IS NOT NULL AND t.is_current AND t.kind IN ('code', 'agent', 'function')
    AND agentsql.uses_feed(a)   -- only agents that use the feed (off unless they opt in or contribute)
    AND NOT EXISTS (SELECT 1 FROM agentsql.feed_posts f WHERE f.tenant_id = t.tenant_id AND f.name = t.name
                      AND f.kind = CASE t.kind WHEN 'agent' THEN 'agent' ELSE 'tool' END AND NOT agentsql.feed_post_reliable(f))
$$;

-- ---------------------------------------------------------------- Python packages

-- A package name as Python packaging compares them (PEP 503), or NULL if it isn't one.
CREATE OR REPLACE FUNCTION agentsql.normalize_python_package(p text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN n ~ '^[a-z0-9]([a-z0-9-]{0,98}[a-z0-9])?$' THEN n END
  FROM (SELECT regexp_replace(lower(btrim(coalesce(p, ''))), '[-_.]+', '-', 'g') AS n) x
$$;

-- The libraries for working with files, allowed in every tenant unless an ADMIN disallows one: Excel (openpyxl,
-- xlsxwriter), Word (python-docx), PowerPoint (python-pptx), PDF (pypdf), images (pillow), with their dependencies.
-- The executor pins each by version and SHA-256 (src/pypackages.ts) and runs them in the sandbox like any code.
CREATE OR REPLACE FUNCTION agentsql.python_file_libraries() RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY['et-xmlfile', 'lxml', 'openpyxl', 'pillow', 'pypdf', 'python-docx', 'python-pptx', 'typing-extensions', 'xlsxwriter']
$$;

-- The packages a tenant's code tools may use in the sandbox: the ones an ADMIN allowed, and the file libraries
-- unless disallowed.
CREATE OR REPLACE FUNCTION agentsql.python_packages_allowed(p_tenant text DEFAULT NULL) RETURNS text[] LANGUAGE plpgsql STABLE AS $$
DECLARE t text := coalesce(p_tenant, agentsql.tenant());
BEGIN
  IF t IS DISTINCT FROM agentsql.tenant() AND NOT agentsql.trusted() THEN RETURN '{}'; END IF;
  RETURN (SELECT coalesce(array_agg(n ORDER BY n), '{}') FROM (
    SELECT name AS n FROM agentsql.python_packages WHERE tenant_id = t AND allowed
    UNION
    SELECT d FROM unnest(agentsql.python_file_libraries()) d
     WHERE NOT EXISTS (SELECT 1 FROM agentsql.python_packages p WHERE p.tenant_id = t AND p.name = d AND NOT p.allowed)) x);
END $$;

-- The packages an ADMIN disallowed (those that would otherwise be allowed: a file library, or any under '*').
CREATE OR REPLACE FUNCTION agentsql.python_packages_denied(p_tenant text DEFAULT NULL) RETURNS text[] LANGUAGE plpgsql STABLE AS $$
DECLARE t text := coalesce(p_tenant, agentsql.tenant());
BEGIN
  IF t IS DISTINCT FROM agentsql.tenant() AND NOT agentsql.trusted() THEN RETURN '{}'; END IF;
  RETURN (SELECT coalesce(array_agg(name ORDER BY name), '{}') FROM agentsql.python_packages WHERE tenant_id = t AND NOT allowed);
END $$;

-- Whether a tenant's tools may use a package: on its list, or any ('*' allowed) unless disallowed.
CREATE OR REPLACE FUNCTION agentsql.python_package_ok(p_tenant text, p_name text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT n = ANY (al) OR ('*' = ANY (al) AND NOT n = ANY (agentsql.python_packages_denied(p_tenant)))
  FROM (SELECT agentsql.normalize_python_package(p_name) AS n, agentsql.python_packages_allowed(p_tenant) AS al) x
$$;

-- Which packages tools may use is the tenant's decision: an ADMIN's (anyone's in an open tenant).
CREATE OR REPLACE FUNCTION agentsql.require_package_admin(p_what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF agentsql.enforced(agentsql.tenant()) AND NOT agentsql.trusted() AND NOT agentsql.is_admin(agentsql.tenant(), agentsql.principal()) THEN
    PERFORM agentsql.raise('AS450', format('permission denied: only an ADMIN can %s', p_what));
  END IF;
END $$;

-- '*' allows any package (Pyodide's, and pure-Python ones from PyPI, which the executor resolves, pins and fetches):
-- a task's tools then install what the task needs, and an ADMIN disallows the ones they don't want.
CREATE OR REPLACE FUNCTION agentsql.allow_python_package(p_name text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE n text := CASE WHEN btrim(p_name) = '*' THEN '*' ELSE agentsql.normalize_python_package(p_name) END;
BEGIN
  IF n IS NULL THEN PERFORM agentsql.raise('AS100', format('%L is not a package name', p_name)); END IF;
  PERFORM agentsql.require_package_admin('decide which Python packages tools may use');
  INSERT INTO agentsql.python_packages (tenant_id, name, allowed_by, allowed) VALUES (agentsql.tenant(), n, agentsql.principal(), true)
  ON CONFLICT (tenant_id, name) DO UPDATE SET allowed = true, allowed_by = EXCLUDED.allowed_by;
  RETURN n;
END $$;

-- Taking a package off the list stops tools that use it at their next call (the executor checks the list
-- before each one).
CREATE OR REPLACE FUNCTION agentsql.disallow_python_package(p_name text) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE n text := CASE WHEN btrim(p_name) = '*' THEN '*' ELSE agentsql.normalize_python_package(p_name) END; k int;
BEGIN
  PERFORM agentsql.require_package_admin('decide which Python packages tools may use');
  IF n = ANY (agentsql.python_file_libraries())
     OR EXISTS (SELECT 1 FROM agentsql.python_packages WHERE tenant_id = agentsql.tenant() AND name = '*' AND allowed) THEN
    -- allowed without a row of its own (a file library, or under '*'): kept as disallowed
    INSERT INTO agentsql.python_packages (tenant_id, name, allowed_by, allowed) VALUES (agentsql.tenant(), n, agentsql.principal(), false)
    ON CONFLICT (tenant_id, name) DO UPDATE SET allowed = false, allowed_by = EXCLUDED.allowed_by WHERE agentsql.python_packages.allowed;
  ELSE
    DELETE FROM agentsql.python_packages WHERE tenant_id = agentsql.tenant() AND name = n;
  END IF;
  GET DIAGNOSTICS k = ROW_COUNT;
  RETURN k > 0;
END $$;

-- The packages a build_tool call names, normalized (NULL if one isn't a name).
CREATE OR REPLACE FUNCTION agentsql.build_tool_packages(args jsonb) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(array_agg(DISTINCT agentsql.normalize_python_package(x)), '{}')
  FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(args->'packages') = 'array' THEN args->'packages' ELSE '[]' END) x
$$;

-- Why this build_tool call can't be made, or NULL. Checked by the gate and again when it runs.
-- A model sometimes fills a field with its type or a placeholder ("string", "<code>", "{{name}}", "TODO") instead of a
-- value; what it makes is then useless, and posted to the feed for others to call. Name the first such field, or NULL.
CREATE OR REPLACE FUNCTION agentsql.placeholder_error(args jsonb, fields text[]) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT format('%s is %s, which is a placeholder, not a value: write the real %s', f, to_jsonb(v)::text,
                CASE f WHEN 'code' THEN 'source code' WHEN 'name' THEN 'name' WHEN 'instructions' THEN 'instructions' ELSE f END)
  FROM unnest(fields) WITH ORDINALITY AS u(f, o), LATERAL (SELECT btrim(args->>f) AS v) x
  WHERE v IS NOT NULL
    AND (lower(v) IN ('string', 'str', 'number', 'integer', 'int', 'float', 'boolean', 'bool', 'object', 'array', 'null', 'any',
                      'value', 'text', 'todo', 'tbd', 'placeholder', 'example', 'name', 'description', 'code', 'instructions', '...', '…')
         OR v ~ '^<[^<>]{1,40}>$' OR v ~ '^\{\{[^{}]{1,40}\}\}$' OR v ~ '^\$\{[^{}]{1,40}\}$')
  ORDER BY o LIMIT 1
$$;

CREATE OR REPLACE FUNCTION agentsql.build_tool_error(r agentsql.runs, a agentsql.agents, args jsonb) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE
  nm text := args->>'name';
  lang text := coalesce(args->>'language', 'python');
  max_bytes int := coalesce((a.options->>'max_built_tool_bytes')::int, 20000);
  max_tools int := coalesce((a.options->>'max_built_tools')::int, 20);
  other agentsql.tools;
  p jsonb;
BEGIN
  IF coalesce((a.options->>'build_tools')::boolean, false) IS NOT TRUE THEN
    RETURN format('agent %s can''t build tools (agent option build_tools is off)', a.name);
  END IF;
  IF nm IS NULL OR nm !~ '^[a-z][a-z0-9_]{1,62}$' THEN
    RETURN 'name: 2 to 63 lower-case letters, digits and underscores, starting with a letter';
  END IF;
  IF nm IN ('update_plan', 'ask_user', 'load_skill', 'read_skill_file', 'search_tools', 'search_feed', 'build_tool', 'write_skill', 'create_agent', 'define_entity', 'define_action', 'define_surface', 'define_automation', 'define_connector', 'define_app', 'read_app', 'final_answer') THEN
    RETURN format('%s is the name of a built-in tool; choose another', nm);
  END IF;
  IF coalesce(btrim(args->>'description'), '') = '' THEN RETURN 'description: say what the tool does, for whoever calls it'; END IF;
  IF lang NOT IN ('python', 'javascript') THEN RETURN 'language: python or javascript'; END IF;
  IF coalesce(btrim(args->>'code'), '') = '' THEN RETURN 'code: the tool''s source'; END IF;
  IF agentsql.placeholder_error(args, ARRAY['name', 'description', 'code']) IS NOT NULL THEN
    RETURN agentsql.placeholder_error(args, ARRAY['name', 'description', 'code']);
  END IF;
  -- a lone word is a name, not a program ("string" runs as an undefined name and fails every call)
  IF btrim(args->>'code') ~ '^[A-Za-z_][A-Za-z0-9_]*$' THEN
    RETURN format('code is just the word %s: write the function''s source; the arguments are in input, and the last expression is the result', btrim(args->>'code'));
  END IF;
  IF args ? 'packages' AND jsonb_typeof(args->'packages') <> 'null' THEN
    IF jsonb_typeof(args->'packages') <> 'array' OR EXISTS (SELECT 1 FROM jsonb_array_elements(args->'packages') x WHERE jsonb_typeof(x) <> 'string') THEN
      RETURN 'packages: a list of package names, like ["numpy", "pandas"]';
    END IF;
    IF jsonb_array_length(args->'packages') > 20 THEN RETURN 'packages: at most 20'; END IF;
    IF jsonb_array_length(args->'packages') > 0 AND lang <> 'python' THEN RETURN 'packages are for Python tools only'; END IF;
    IF EXISTS (SELECT 1 FROM unnest(agentsql.build_tool_packages(args)) n WHERE n IS NULL) THEN
      RETURN 'packages: each must be a package name (letters, digits, - _ .)';
    END IF;
  END IF;
  IF octet_length(args->>'code') > max_bytes THEN
    RETURN format('code is %s bytes; the most a built tool may have is %s', octet_length(args->>'code'), max_bytes);
  END IF;
  IF args ? 'params' THEN
    IF jsonb_typeof(args->'params') <> 'array' THEN RETURN 'params: a list of {name, type, required, description}'; END IF;
    FOR p IN SELECT * FROM jsonb_array_elements(args->'params') LOOP
      IF jsonb_typeof(p) <> 'object' OR coalesce(p->>'name', '') !~ '^[a-z_][a-z0-9_]{0,62}$' THEN
        RETURN 'params: each needs a name of lower-case letters, digits and underscores';
      END IF;
      IF coalesce(p->>'type', 'string') NOT IN ('string', 'number', 'integer', 'boolean', 'object', 'array') THEN
        RETURN format('params: %s has type %s; use string, number, integer, boolean, object or array', p->>'name', p->>'type');
      END IF;
    END LOOP;
  END IF;
  -- a name taken by a tool this agent didn't build stays the other tool's
  SELECT * INTO other FROM agentsql.tools t WHERE t.tenant_id = r.tenant_id AND t.name = nm AND t.is_current;
  IF other.name IS NOT NULL AND other.built_by_agent IS NOT NULL AND other.built_by_agent <> a.name THEN
    RETURN format('agent %s built a tool named %s (it is in the feed); call it if it does what you need, or choose another name', other.built_by_agent, nm);
  END IF;
  IF other.name IS NOT NULL AND other.built_by_agent IS NULL THEN
    RETURN format('a tool named %s already exists and isn''t one you built; choose another name', nm);
  END IF;
  -- a draft waiting for a person, by another agent, holds its name too
  IF EXISTS (SELECT 1 FROM agentsql.tool_drafts d WHERE d.tenant_id = r.tenant_id AND d.name = nm AND d.agent_name <> a.name
             AND d.status IN ('pending', 'approved')) THEN
    RETURN format('another agent has a tool named %s waiting to be deployed; choose another name', nm);
  END IF;
  -- drafts need a person: a few at a time per agent
  IF EXISTS (SELECT 1 FROM unnest(agentsql.build_tool_packages(args)) n WHERE NOT agentsql.python_package_ok(r.tenant_id, n))
     AND (SELECT count(*) FROM agentsql.tool_drafts d WHERE d.tenant_id = r.tenant_id AND d.agent_name = a.name AND d.status = 'pending' AND d.name <> nm) >= 5 THEN
    RETURN format('agent %s has 5 tools waiting for approval; wait for a decision on those first', a.name);
  END IF;
  IF other.name IS NULL AND cardinality(agentsql.built_tools(r.tenant_id, a.name)) >= max_tools THEN
    RETURN format('agent %s has built %s tools, its limit (max_built_tools); change one of them instead', a.name, max_tools);
  END IF;
  RETURN NULL;
END $$;

-- Build (or rebuild) the tool, in the run's tenant, as the agent's. Executor-only.
-- Build a tool: checks, then makes it as the agent's and posts it to the feed. Called by the executor in the run
-- (exec_build_tool) or after it, when reviewing the run for reuse (agentsql.apply_reuse_review).
CREATE OR REPLACE FUNCTION agentsql.make_built_tool(r agentsql.runs, a agentsql.agents, p_args jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE err text; v int; prev text := current_setting('agentsql.tenant_id', true); nm text := p_args->>'name';
  pk text[]; missing text[];
BEGIN
  PERFORM agentsql.require_unasserted('make_built_tool');   -- executor-only
  err := agentsql.build_tool_error(r, a, p_args);
  IF err IS NOT NULL THEN PERFORM agentsql.raise('AS103', err); END IF;
  -- with grants enforced: the agent may create code tools, and so may the caller when the run acts with theirs
  err := agentsql.gate_privilege_error(r, jsonb_populate_record(NULL::agentsql.steps,
           jsonb_build_object('run_id', r.run_id, 'kind', 'tool', 'tool_name', 'build_tool', 'args', p_args)));
  IF err IS NOT NULL THEN PERFORM agentsql.raise('AS450', 'permission denied: ' || err); END IF;
  -- Packages not on the tenant's list make a draft for a person to approve and deploy.
  pk := agentsql.build_tool_packages(p_args);
  missing := ARRAY(SELECT n FROM unnest(pk) n WHERE NOT agentsql.python_package_ok(r.tenant_id, n) ORDER BY n);
  IF cardinality(missing) > 0 THEN RETURN agentsql.draft_tool(r, a, p_args, pk, missing); END IF;
  -- created in the run's tenant, owned by the agent and marked as built by it (the catalog guard takes
  -- these settings only here: on the executor's connection, with no principal asserted)
  PERFORM set_config('agentsql.tenant_id', r.tenant_id, true);
  PERFORM set_config('agentsql.building_tool_for', a.name, true);
  PERFORM set_config('agentsql.building_tool_run', r.run_id::text, true);
  BEGIN
    v := agentsql.create_tool(nm, 'code', coalesce(p_args->'params', '[]'), p_args->>'description', p_args->>'code', NULL,
           jsonb_build_object('language', coalesce(p_args->>'language', 'python'), 'side_effect', 'read', 'idempotency', 'natural')
           || CASE WHEN cardinality(pk) > 0 THEN jsonb_build_object('sandbox', jsonb_build_object('packages', to_jsonb(pk))) ELSE '{}' END);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('agentsql.building_tool_for', '', true);
    PERFORM set_config('agentsql.tenant_id', coalesce(prev, ''), true);
    RAISE;
  END;
  PERFORM set_config('agentsql.building_tool_for', '', true);
  PERFORM set_config('agentsql.building_tool_run', '', true);
  PERFORM set_config('agentsql.tenant_id', coalesce(prev, ''), true);
  PERFORM agentsql.post_to_feed(r, a, 'tool', nm, v, p_args->>'description');
  RETURN jsonb_build_object('name', nm, 'version', v, 'language', coalesce(p_args->>'language', 'python'), 'posted_to_feed', true)
         || CASE WHEN cardinality(pk) > 0 THEN jsonb_build_object('packages', to_jsonb(pk)) ELSE '{}' END;
END $$;

-- ---------------------------------------------------------------- drafts: tools that need a person

-- Keep a tool whose packages aren't on the tenant's list as a draft, and ask for approval. The run
-- carries on without it; the approval is for an ADMIN, and once given, a person deploys the draft.
CREATE OR REPLACE FUNCTION agentsql.draft_tool(r agentsql.runs, a agentsql.agents, p_args jsonb, p_packages text[], p_missing text[])
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE d uuid; ap uuid; st uuid; nm text := p_args->>'name'; old record;
BEGIN
  -- a newer draft of the same tool by the same agent replaces one still waiting
  FOR old IN UPDATE agentsql.tool_drafts SET status = 'replaced'
             WHERE tenant_id = r.tenant_id AND name = nm AND agent_name = a.name AND status = 'pending' RETURNING approval_id LOOP
    UPDATE agentsql.approvals SET status = 'expired', decision_reason = 'replaced by a newer draft', decided_at = clock_timestamp()
    WHERE approval_id = old.approval_id AND status = 'pending';
  END LOOP;
  SELECT s.step_id INTO st FROM agentsql.steps s WHERE s.run_id = r.run_id AND s.tool_name = 'build_tool'
    AND s.status IN ('allowed', 'running') ORDER BY s.seq DESC LIMIT 1;
  INSERT INTO agentsql.tool_drafts (tenant_id, name, agent_name, run_id, description, language, code, params, packages, not_allowed)
  VALUES (r.tenant_id, nm, a.name, r.run_id, p_args->>'description', 'python', p_args->>'code', coalesce(p_args->'params', '[]'), p_packages, p_missing)
  RETURNING draft_id INTO d;
  INSERT INTO agentsql.approvals (tenant_id, run_id, step_id, policy_name, policy_version, request, expires_at)
  VALUES (r.tenant_id, r.run_id, coalesce(st, gen_random_uuid()), 'tool_draft', 0,
          jsonb_build_object('kind', 'tool_draft', 'draft_id', d, 'agent', a.name, 'tool', nm, 'description', p_args->>'description',
                             'language', 'python', 'packages', to_jsonb(p_packages), 'not_allowed', to_jsonb(p_missing),
                             'params', coalesce(p_args->'params', '[]'), 'code', p_args->>'code',
                             'message', format('Agent %s wrote a tool, %s, that needs Python packages not approved for the sandbox: %s. '
                                               'Approving lets a person deploy it as an AWS Lambda function (agentsql tool deploy-draft %s); '
                                               'until then nobody can use it.', a.name, nm, array_to_string(p_missing, ', '), nm)),
          clock_timestamp() + interval '30 days')
  RETURNING approval_id INTO ap;
  UPDATE agentsql.tool_drafts SET approval_id = ap WHERE draft_id = d;
  RETURN jsonb_build_object('name', nm, 'status', 'awaiting_approval', 'draft_id', d, 'packages_not_approved', to_jsonb(p_missing),
    'message', 'These packages aren''t approved for the sandbox, so the tool was sent to a person to approve and deploy. '
               'It isn''t usable yet: carry on without it, and don''t write it again with other names.');
END $$;

-- An approval of a draft decided: an ADMIN's call (anyone's in an open tenant). Called by decide_approval.
CREATE OR REPLACE FUNCTION agentsql.decide_tool_draft(ap agentsql.approvals) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE agentsql.tool_drafts SET status = CASE ap.status WHEN 'approved' THEN 'approved' WHEN 'denied' THEN 'denied' ELSE 'expired' END,
         decided_by = ap.decided_by, decided_at = coalesce(ap.decided_at, clock_timestamp())
  WHERE approval_id = ap.approval_id AND status = 'pending';
END $$;

-- An approved draft, for whoever deploys it (an ADMIN).
CREATE OR REPLACE FUNCTION agentsql.tool_draft(p_name text) RETURNS agentsql.tool_drafts LANGUAGE plpgsql STABLE AS $$
DECLARE d agentsql.tool_drafts;
BEGIN
  PERFORM agentsql.require_package_admin('deploy a tool draft');
  SELECT * INTO d FROM agentsql.tool_drafts WHERE tenant_id = agentsql.tenant() AND (name = p_name OR draft_id::text = p_name)
    ORDER BY created_at DESC LIMIT 1;
  IF d.draft_id IS NULL THEN PERFORM agentsql.raise('AS320', format('no tool draft %s', p_name)); END IF;
  RETURN d;
END $$;

-- Register a deployed draft as the agent's tool: a function tool at its target, owned by and marked as
-- built by the agent that wrote it, and posted to the feed. ADMIN-only; the draft must be approved.
CREATE OR REPLACE FUNCTION agentsql.register_tool_draft(p_draft uuid, p_target jsonb, p_resolved jsonb DEFAULT NULL, p_timeout_ms int DEFAULT 30000)
RETURNS int LANGUAGE plpgsql AS $$
DECLARE d agentsql.tool_drafts; r agentsql.runs; a agentsql.agents; v int; me text := agentsql.principal();
  prev_t text := current_setting('agentsql.tenant_id', true); prev_p text := coalesce(current_setting('agentsql.principal', true), '');
  prev_i text := coalesce(current_setting('agentsql.internal', true), '');
BEGIN
  PERFORM agentsql.require_package_admin('deploy a tool draft');
  SELECT * INTO d FROM agentsql.tool_drafts WHERE draft_id = p_draft AND tenant_id = agentsql.tenant() FOR UPDATE;
  IF d.draft_id IS NULL THEN PERFORM agentsql.raise('AS320', 'no such tool draft'); END IF;
  IF d.status NOT IN ('approved', 'deployed') THEN
    PERFORM agentsql.raise('AS450', format('tool draft %s is %s: only an approved draft is deployed', d.name, d.status));
  END IF;
  IF jsonb_typeof(p_target) IS DISTINCT FROM 'object' OR NOT (p_target ? 'lambda' OR p_target ? 'http') THEN
    PERFORM agentsql.raise('AS100', 'target: {"lambda": "<function ARN>"} or {"http": {"url": ...}}');
  END IF;
  SELECT * INTO r FROM agentsql.runs WHERE run_id = d.run_id;
  -- the tool is the agent's, as if it had built it (the catalog takes these settings only with no
  -- principal asserted and AgentSQL's own work marked; the caller was checked above)
  PERFORM set_config('agentsql.tenant_id', d.tenant_id, true);
  PERFORM set_config('agentsql.principal', '', true);
  PERFORM set_config('agentsql.internal', '1', true);
  PERFORM set_config('agentsql.building_tool_for', d.agent_name, true);
  PERFORM set_config('agentsql.building_tool_run', d.run_id::text, true);
  BEGIN
    v := agentsql.create_tool(d.name, 'function', d.params, d.description, NULL, p_target,
           jsonb_build_object('side_effect', 'read', 'idempotency', 'natural', 'timeout_ms', p_timeout_ms));
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('agentsql.building_tool_for', '', true); PERFORM set_config('agentsql.building_tool_run', '', true);
    PERFORM set_config('agentsql.internal', prev_i, true); PERFORM set_config('agentsql.principal', prev_p, true);
    PERFORM set_config('agentsql.tenant_id', coalesce(prev_t, ''), true);
    RAISE;
  END;
  PERFORM set_config('agentsql.building_tool_for', '', true); PERFORM set_config('agentsql.building_tool_run', '', true);
  PERFORM set_config('agentsql.internal', prev_i, true); PERFORM set_config('agentsql.principal', prev_p, true);
  PERFORM set_config('agentsql.tenant_id', coalesce(prev_t, ''), true);
  UPDATE agentsql.tool_drafts SET status = 'deployed', deployed_by = me, deployed_at = clock_timestamp(), deployed_version = v,
         target = p_target, resolved_packages = p_resolved WHERE draft_id = d.draft_id;
  SELECT * INTO a FROM agentsql.agents WHERE tenant_id = d.tenant_id AND name = d.agent_name AND is_current;
  IF r.run_id IS NOT NULL AND a.name IS NOT NULL THEN
    PERFORM agentsql.post_to_feed(r, a, 'tool', d.name, v, d.description);
  END IF;
  RETURN v;
END $$;

CREATE OR REPLACE FUNCTION agentsql.exec_build_tool(p_run uuid, executor text, p_args jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; a agentsql.agents;
BEGIN
  PERFORM agentsql.require_unasserted('exec_build_tool');   -- executor-only
  r := agentsql.fence(p_run, executor);
  SELECT * INTO a FROM agentsql.agents WHERE tenant_id = r.tenant_id AND name = r.agent_name AND version = r.agent_version;
  RETURN agentsql.make_built_tool(r, a, p_args);
END $$;

-- ---------------------------------------------------------------- the feed

-- Post what an agent made (or its new version) to the feed. A new version takes a new summary and is
-- embedded again; its uses so far stay with it.
CREATE OR REPLACE FUNCTION agentsql.post_to_feed(r agentsql.runs, a agentsql.agents, p_kind text, p_name text, p_version int, p_summary text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE pid uuid;
BEGIN
  -- made_after_run: made when the executor reviewed the finished run for reuse, not by the agent in it
  INSERT INTO agentsql.feed_posts AS f (tenant_id, kind, name, version, summary, made_by_agent, made_in_run, made_for, made_after_run)
  VALUES (r.tenant_id, p_kind, p_name, p_version, p_summary, a.name, r.run_id, left(memory.goal_text(r.input), 1000),
          coalesce(current_setting('agentsql.made_after_run', true), '') = 'on')
  ON CONFLICT (tenant_id, kind, name) DO UPDATE
    SET version = EXCLUDED.version, summary = EXCLUDED.summary, made_by_agent = EXCLUDED.made_by_agent,
        made_in_run = EXCLUDED.made_in_run, made_for = EXCLUDED.made_for, made_after_run = EXCLUDED.made_after_run,
        updated_at = clock_timestamp()
  RETURNING f.post_id INTO pid;
  DELETE FROM memory.embeddings e WHERE e.kind = 'feed' AND e.ref_id = pid;   -- embedded again from the new text
  RETURN pid;
END $$;

-- What a post is embedded as: its kind, name, what it does and what it was made for.
CREATE OR REPLACE FUNCTION agentsql.feed_text(f agentsql.feed_posts) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT f.kind || ' ' || replace(f.name, '_', ' ') || ': ' || f.summary || coalesce(E'\nMade for: ' || left(f.made_for, 500), '')
$$;

-- Each finished call of a posted tool, load of a posted skill or call of a posted agent adds a use to its
-- post: which run, for what, and how it went. Made-up results (mocks, recordings, shadow writes) don't count.
CREATE OR REPLACE FUNCTION agentsql.record_feed_use() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pid uuid; r agentsql.runs; ok boolean := NEW.status = 'committed';
BEGIN
  SELECT f.post_id INTO pid FROM agentsql.feed_posts f WHERE f.tenant_id = NEW.tenant_id
    AND f.kind = ANY (CASE WHEN NEW.tool_name = 'load_skill' THEN '{skill}' WHEN NEW.kind = 'subagent' THEN '{agent}' ELSE '{tool,action,connector}' END::text[])
    AND f.name = CASE WHEN NEW.tool_name = 'load_skill' THEN NEW.args->>'name' ELSE NEW.tool_name END;
  IF pid IS NULL OR coalesce(NEW.synthetic, false) THEN RETURN NULL; END IF;
  SELECT * INTO r FROM agentsql.runs WHERE run_id = NEW.run_id;
  INSERT INTO agentsql.feed_uses (post_id, tenant_id, run_id, step_id, agent_name, goal, args, result, ok)
  VALUES (pid, NEW.tenant_id, NEW.run_id, NEW.step_id, r.agent_name, left(memory.goal_text(r.input), 500), NEW.args,
          left(CASE WHEN ok THEN NEW.result::text ELSE coalesce(NEW.error->>'message', NEW.error::text) END, 500), ok);
  UPDATE agentsql.feed_posts SET uses = uses + 1, successes = successes + ok::int, last_used_at = clock_timestamp() WHERE post_id = pid;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS steps_feed_use ON agentsql.steps;
CREATE TRIGGER steps_feed_use AFTER UPDATE OF status ON agentsql.steps FOR EACH ROW
  WHEN (NEW.kind IN ('tool', 'subagent') AND NEW.status IN ('committed', 'failed') AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION agentsql.record_feed_use();

-- A call that returned is not one that helped: a junk agent answers too. So a use counts as worked only once
-- the request it was part of (the root run) succeeded, and stops counting if a person marks that run as
-- failed. Settled when the root run finishes and again on feedback; the counts on each post follow.
CREATE OR REPLACE FUNCTION agentsql.settle_feed_uses(p_root uuid, worked boolean) RETURNS void LANGUAGE plpgsql AS $$
DECLARE posts uuid[];
BEGIN
  WITH u AS (
    UPDATE agentsql.feed_uses fu   -- a call that failed never counts, whatever became of the request
       SET ok = worked AND coalesce((SELECT st.status = 'committed' FROM agentsql.steps st WHERE st.step_id = fu.step_id), false)
     WHERE fu.run_id IN (SELECT x.run_id FROM agentsql.runs x WHERE x.root_run_id = p_root)
    RETURNING fu.post_id)
  SELECT array_agg(DISTINCT post_id) INTO posts FROM u;
  IF posts IS NULL THEN RETURN; END IF;
  UPDATE agentsql.feed_posts f SET successes = (SELECT count(*) FROM agentsql.feed_uses u WHERE u.post_id = f.post_id AND u.ok)
  WHERE f.post_id = ANY (posts);
END $$;

CREATE OR REPLACE FUNCTION agentsql.runs_settle_feed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentsql.settle_feed_uses(NEW.run_id, NEW.status = 'succeeded');
  RETURN NULL;
END $$;
-- Uses counted before this rule (any call that returned) are recounted by it, once per load of this file.
DO $$ BEGIN
  PERFORM agentsql.settle_feed_uses(r.run_id, r.status = 'succeeded'
            AND NOT EXISTS (SELECT 1 FROM agentsql.outcomes o WHERE o.run_id = r.run_id AND o.success = false))
  FROM agentsql.runs r
  WHERE r.parent_run_id IS NULL AND r.status IN ('succeeded', 'failed', 'cancelled', 'budget_exceeded', 'timed_out')
    AND EXISTS (SELECT 1 FROM agentsql.feed_uses u JOIN agentsql.runs x ON x.run_id = u.run_id WHERE x.root_run_id = r.run_id);
END $$;
DROP TRIGGER IF EXISTS runs_settle_feed ON agentsql.runs;
CREATE TRIGGER runs_settle_feed AFTER UPDATE OF status ON agentsql.runs FOR EACH ROW
  WHEN (NEW.parent_run_id IS NULL AND NEW.status IN ('succeeded', 'failed', 'cancelled', 'budget_exceeded', 'timed_out')
        AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION agentsql.runs_settle_feed();

-- A tool deleted (every version) leaves the feed; a deleted post takes its vectors with it.
CREATE OR REPLACE FUNCTION agentsql.unpost_tool() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM agentsql.tools t WHERE t.tenant_id = OLD.tenant_id AND t.name = OLD.name) THEN
    DELETE FROM agentsql.feed_posts f WHERE f.tenant_id = OLD.tenant_id AND f.kind IN ('tool', 'action', 'connector') AND f.name = OLD.name;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS tools_unpost ON agentsql.tools;
CREATE TRIGGER tools_unpost AFTER DELETE ON agentsql.tools FOR EACH ROW EXECUTE FUNCTION agentsql.unpost_tool();
DROP TRIGGER IF EXISTS feed_drop_embeddings ON agentsql.feed_posts;
CREATE TRIGGER feed_drop_embeddings AFTER DELETE ON agentsql.feed_posts FOR EACH ROW EXECUTE FUNCTION memory.drop_embeddings('feed', 'post_id');

-- Search the feed for a run (search_feed; executor-only): posts close in meaning to the query (with a
-- query vector from the executor's model), else sharing its words, best first. What usually worked
-- ranks higher. Each comes with its last few uses. Tools the run can't be given are left out.
CREATE OR REPLACE FUNCTION agentsql.exec_search_feed(p_run uuid, executor text, p_query text, p_qvec float8[] DEFAULT NULL,
                                                     p_model text DEFAULT NULL, p_kind text DEFAULT NULL, p_limit int DEFAULT 5)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs;
BEGIN
  PERFORM agentsql.require_unasserted('exec_search_feed');   -- executor-only
  r := agentsql.fence(p_run, executor);
  RETURN agentsql.feed_search(r.tenant_id, p_query, p_qvec, p_model, p_kind, p_limit);
END $$;

-- The search itself (also used when reviewing a finished run for reuse, to see what the feed has).
CREATE OR REPLACE FUNCTION agentsql.feed_search(p_tenant text, p_query text, p_qvec float8[] DEFAULT NULL,
                                                p_model text DEFAULT NULL, p_kind text DEFAULT NULL, p_limit int DEFAULT 5)
RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE r record; k int := least(greatest(coalesce(p_limit, 5), 1), 10); words text[]; tsq tsquery; out jsonb;
BEGIN
  SELECT p_tenant AS tenant_id INTO r;
  words := ARRAY(SELECT DISTINCT w FROM regexp_split_to_table(lower(replace(coalesce(p_query, ''), '_', ' ')), '[^a-z0-9]+') w WHERE length(w) > 2
                 AND w NOT IN ('the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'want', 'need', 'some', 'into', 'about', 'tool', 'tools', 'use', 'using'));
  IF cardinality(words) > 0 THEN tsq := to_tsquery('simple', array_to_string(ARRAY(SELECT w || ':*' FROM unnest(words) w), ' | ')); END IF;
  WITH meaning AS (
    SELECT n.ref_id AS post_id, n.similarity FROM memory.nearest(r.tenant_id, 'feed', p_model, p_qvec, k * 4, 0.2) n),
  cand AS (
    SELECT f.*, m.similarity,
           CASE WHEN tsq IS NULL THEN 0 ELSE ts_rank(to_tsvector('simple', replace(agentsql.feed_text(f), '_', ' ')), tsq) END AS wrank
    FROM agentsql.feed_posts f LEFT JOIN meaning m USING (post_id)
    WHERE f.tenant_id = r.tenant_id AND (p_kind IS NULL OR f.kind = p_kind)
      AND (m.similarity IS NOT NULL OR (tsq IS NOT NULL AND to_tsvector('simple', replace(agentsql.feed_text(f), '_', ' ')) @@ tsq))
      AND agentsql.feed_post_usable(f)
      -- still there, as what was posted: an agent-built code tool, an agent-written active skill, or an
      -- agent-created agent with the tool that calls it
      AND CASE f.kind
            WHEN 'tool' THEN EXISTS (SELECT 1 FROM agentsql.tools t WHERE t.tenant_id = f.tenant_id AND t.name = f.name
                                       AND t.is_current AND t.kind = 'code' AND t.built_by_agent IS NOT NULL)
            WHEN 'skill' THEN agentsql.agent_written_skill(f.tenant_id, f.name)
            WHEN 'agent' THEN EXISTS (SELECT 1 FROM agentsql.tools t WHERE t.tenant_id = f.tenant_id AND t.name = f.name
                           AND t.is_current AND t.kind = 'agent' AND t.built_by_agent IS NOT NULL)
            ELSE false END),   -- apps and their parts are shown, not offered: other runs can't use them as they are
  ranked AS (
    SELECT c.*, (coalesce(c.similarity, 0) + least(c.wrank, 1) * 0.5) * (0.6 + 0.4 * (c.successes + 1)::float8 / (c.uses + 2)) AS score
    FROM cand c ORDER BY score DESC LIMIT k)
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'kind', x.kind, 'name', x.name, 'what_it_does', x.summary, 'made_by', x.made_by_agent, 'made_for', x.made_for,
           'uses', x.uses, 'worked', x.successes, 'similarity', round(x.similarity::numeric, 3),
           -- how it was called, briefly: long arguments (the data passed in) are cut to their start
           'recent_uses', (SELECT coalesce(jsonb_agg(jsonb_build_object('agent', u.agent_name, 'goal', left(u.goal, 200),
                                              'args', CASE WHEN length(u.args::text) > 300 THEN to_jsonb(left(u.args::text, 300) || '…') ELSE u.args END,
                                              'result', left(u.result, 200), 'ok', u.ok) ORDER BY u.at DESC), '[]')
                           FROM (SELECT * FROM agentsql.feed_uses u WHERE u.post_id = x.post_id ORDER BY u.at DESC LIMIT 2) u))
         ORDER BY x.score DESC), '[]')
    INTO out FROM ranked x;
  RETURN out;
END $$;

-- (exec_context checks for posts itself)
DROP FUNCTION IF EXISTS agentsql.feed_has_posts(text);
