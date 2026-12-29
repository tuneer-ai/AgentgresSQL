-- Owners, grants and their enforcement (docs/design/16-grants.md).
--
-- Who is calling: agentsql.principal(). Whether they may: agentsql.has_privilege(). Checks happen in
-- triggers on the catalog and run tables (so direct INSERTs are checked too), in a few functions
-- (approvals, cancel, replay, outcomes, memory plans, evals) and in the step gate (tool calls,
-- subagents, skills: both the agent's grant and the caller's).
--
-- A tenant in 'open' mode records owners and grants but refuses nothing. 'enforced' turns it all on.
--
-- Two hooks are kept deliberately small here: agentsql.principal_groups() (no groups: a principal
-- holds only its own grants and PUBLIC's) and agentsql.can_act_as() (only an ADMIN may act for
-- someone else). agentsql-managed replaces both with groups, directory sync and IMPERSONATE.

-- ---------------------------------------------------------------- mode and identity
-- 'open' also while the grants tables don't exist yet (a database part-way through an upgrade).
CREATE OR REPLACE FUNCTION agentsql.security_mode(p_tenant text DEFAULT NULL) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE m text;
BEGIN
  IF to_regclass('agentsql.security') IS NULL THEN RETURN 'open'; END IF;
  SELECT s.mode INTO m FROM agentsql.security s WHERE s.tenant_id = coalesce(p_tenant, agentsql.tenant());
  RETURN coalesce(m, 'open');
END $$;
CREATE OR REPLACE FUNCTION agentsql.enforced(p_tenant text DEFAULT NULL) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT agentsql.security_mode(p_tenant) = 'enforced'
$$;

-- The principal of the database role itself: the one mapped to it (pg_role), or a principal of that name.
CREATE OR REPLACE FUNCTION agentsql.session_principal(p_tenant text DEFAULT NULL) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE n text;
BEGIN
  IF to_regclass('agentsql.principals') IS NULL THEN RETURN current_user::text; END IF;
  SELECT p.name INTO n FROM agentsql.principals p
  WHERE p.tenant_id = coalesce(p_tenant, agentsql.tenant()) AND p.pg_role = current_user::text LIMIT 1;
  RETURN coalesce(n, current_user::text);
END $$;

-- Who is calling. A session may name another principal (agentsql.principal setting) only in an open
-- tenant, or if agentsql.can_act_as() allows it (here: an ADMIN, such as a gateway's own role).
-- Anything else is an error, not silently ignored.
CREATE OR REPLACE FUNCTION agentsql.principal() RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE asserted text := nullif(current_setting('agentsql.principal', true), ''); t text; base text;
BEGIN
  t := agentsql.tenant();
  base := agentsql.session_principal(t);
  IF asserted IS NULL OR asserted = base THEN RETURN base; END IF;
  IF NOT agentsql.enforced(t) THEN RETURN asserted; END IF;
  IF asserted = 'PUBLIC' OR asserted LIKE 'agent:%' THEN
    PERFORM agentsql.raise('AS450', format('permission denied: nobody can act as %s', asserted));
  END IF;
  IF agentsql.can_act_as(t, base, asserted) THEN RETURN asserted; END IF;
  PERFORM agentsql.raise('AS450', format('permission denied: %s may not act as %s (only an ADMIN can act for someone else)', base, asserted));
  RETURN NULL;
END $$;

-- ---------------------------------------------------------------- lookups
-- The groups a principal belongs to. None here; agentsql-managed provides groups.
CREATE OR REPLACE FUNCTION agentsql.principal_groups(p_tenant text, p_principal text) RETURNS text[] LANGUAGE sql STABLE AS $$
  SELECT '{}'::text[]
$$;

CREATE OR REPLACE FUNCTION agentsql.object_owner(p_tenant text, p_kind text, p_name text) RETURNS text LANGUAGE sql STABLE AS $$
  -- another tenant's catalog is not visible from here, outside AgentSQL's own work
  SELECT CASE WHEN p_tenant IS DISTINCT FROM agentsql.tenant() AND NOT agentsql.trusted() THEN NULL ELSE (SELECT CASE p_kind
    WHEN 'agent'        THEN (SELECT x.owner FROM agentsql.agents x   WHERE x.tenant_id = p_tenant AND x.name = p_name ORDER BY x.is_current DESC, x.version DESC LIMIT 1)
    WHEN 'tool'         THEN (SELECT x.owner FROM agentsql.tools x    WHERE x.tenant_id = p_tenant AND x.name = p_name ORDER BY x.is_current DESC, x.version DESC LIMIT 1)
    WHEN 'skill'        THEN (SELECT x.owner FROM agentsql.skills x   WHERE x.tenant_id = p_tenant AND x.name = p_name ORDER BY x.is_current DESC, x.version DESC LIMIT 1)
    WHEN 'policy'       THEN (SELECT x.owner FROM agentsql.policies x WHERE x.tenant_id = p_tenant AND x.name = p_name ORDER BY x.is_current DESC, x.version DESC LIMIT 1)
    WHEN 'model'        THEN (SELECT x.owner FROM agentsql.models x        WHERE x.tenant_id = p_tenant AND x.name = p_name)
    WHEN 'memory_scope' THEN (SELECT x.owner FROM memory.scopes x          WHERE x.tenant_id = p_tenant AND x.name = p_name)
    WHEN 'eval'         THEN (SELECT x.owner FROM agentsql.evals x         WHERE x.tenant_id = p_tenant AND x.name = p_name)
    WHEN 'dataset'      THEN (SELECT x.owner FROM agentsql.eval_datasets x WHERE x.tenant_id = p_tenant AND x.name = p_name)
    WHEN 'scorer'       THEN (SELECT x.owner FROM agentsql.scorers x       WHERE x.tenant_id = p_tenant AND x.name = p_name)
    WHEN 'entity'       THEN (SELECT x.owner FROM agentsql.entities x WHERE x.tenant_id = p_tenant AND x.name = p_name ORDER BY x.is_current DESC, x.version DESC LIMIT 1)
    WHEN 'surface'      THEN (SELECT x.owner FROM agentsql.surfaces x WHERE x.tenant_id = p_tenant AND x.name = p_name ORDER BY x.is_current DESC, x.version DESC LIMIT 1)
    WHEN 'app'          THEN (SELECT x.owner FROM agentsql.apps x     WHERE x.tenant_id = p_tenant AND x.name = p_name ORDER BY x.is_current DESC, x.version DESC LIMIT 1)
  END) END
$$;

CREATE OR REPLACE FUNCTION agentsql.object_exists(p_tenant text, p_kind text, p_name text) RETURNS boolean LANGUAGE sql STABLE AS $$
  -- another tenant's catalog is not visible from here, outside AgentSQL's own work
  SELECT CASE WHEN p_tenant IS DISTINCT FROM agentsql.tenant() AND NOT agentsql.trusted() THEN false ELSE (SELECT CASE p_kind
    WHEN 'agent'        THEN EXISTS (SELECT 1 FROM agentsql.agents x   WHERE x.tenant_id = p_tenant AND x.name = p_name)
    WHEN 'tool'         THEN EXISTS (SELECT 1 FROM agentsql.tools x    WHERE x.tenant_id = p_tenant AND x.name = p_name)
    WHEN 'skill'        THEN EXISTS (SELECT 1 FROM agentsql.skills x   WHERE x.tenant_id = p_tenant AND x.name = p_name)
    WHEN 'policy'       THEN EXISTS (SELECT 1 FROM agentsql.policies x WHERE x.tenant_id = p_tenant AND x.name = p_name)
    WHEN 'model'        THEN EXISTS (SELECT 1 FROM agentsql.models x        WHERE x.tenant_id = p_tenant AND x.name = p_name)
    WHEN 'memory_scope' THEN EXISTS (SELECT 1 FROM memory.scopes x          WHERE x.tenant_id = p_tenant AND x.name = p_name)
    WHEN 'eval'         THEN EXISTS (SELECT 1 FROM agentsql.evals x         WHERE x.tenant_id = p_tenant AND x.name = p_name)
    WHEN 'dataset'      THEN EXISTS (SELECT 1 FROM agentsql.eval_datasets x WHERE x.tenant_id = p_tenant AND x.name = p_name)
    WHEN 'scorer'       THEN EXISTS (SELECT 1 FROM agentsql.scorers x       WHERE x.tenant_id = p_tenant AND x.name = p_name)
    WHEN 'entity'       THEN EXISTS (SELECT 1 FROM agentsql.entities x WHERE x.tenant_id = p_tenant AND x.name = p_name)
    WHEN 'surface'      THEN EXISTS (SELECT 1 FROM agentsql.surfaces x WHERE x.tenant_id = p_tenant AND x.name = p_name)
    WHEN 'app'          THEN EXISTS (SELECT 1 FROM agentsql.apps x     WHERE x.tenant_id = p_tenant AND x.name = p_name)
    WHEN 'tenant'       THEN p_name = '*'
    ELSE false
  END) END
$$;

CREATE OR REPLACE FUNCTION agentsql.valid_privileges(p_kind text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_kind
    WHEN 'tenant'       THEN ARRAY['ADMIN', 'CREATE AGENT', 'CREATE TOOL', 'CREATE TOOL:sql', 'CREATE TOOL:code',
                               'CREATE TOOL:function', 'CREATE TOOL:http', 'CREATE TOOL:mcp', 'CREATE TOOL:agent', 'CREATE TOOL:entity', 'CREATE SKILL',
                               'CREATE POLICY', 'CREATE MODEL', 'CREATE MEMORY SCOPE', 'CREATE EVAL', 'CREATE ENTITY', 'CREATE SURFACE', 'CREATE APP']
    WHEN 'agent'        THEN ARRAY['INVOKE', 'VIEW SUMMARY', 'VIEW TRACE', 'OPERATE', 'ALTER', 'DROP', 'MANAGE', 'APPROVE PLAN', 'RUN AS OWNER']
    WHEN 'tool'         THEN ARRAY['EXECUTE', 'ALTER', 'DROP', 'MANAGE']
    WHEN 'skill'        THEN ARRAY['USE', 'ALTER', 'DROP', 'MANAGE']
    WHEN 'policy'       THEN ARRAY['APPROVE', 'ALTER', 'DROP', 'MANAGE']
    WHEN 'model'        THEN ARRAY['USE', 'ALTER', 'DROP', 'MANAGE']
    WHEN 'memory_scope' THEN ARRAY['READ', 'WRITE', 'ALTER', 'DROP', 'MANAGE']
    WHEN 'eval'         THEN ARRAY['RUN', 'VIEW', 'ALTER', 'DROP', 'MANAGE']
    WHEN 'dataset'      THEN ARRAY['VIEW', 'ALTER', 'DROP', 'MANAGE']
    WHEN 'scorer'       THEN ARRAY['VIEW', 'ALTER', 'DROP', 'MANAGE']
    WHEN 'entity'       THEN ARRAY['READ', 'WRITE', 'ALTER', 'DROP', 'MANAGE']
    WHEN 'surface'      THEN ARRAY['VIEW', 'ALTER', 'DROP', 'MANAGE']
    WHEN 'app'          THEN ARRAY['VIEW', 'ALTER', 'DROP', 'MANAGE']
  END
$$;

-- Does p_principal hold p_priv on the object (directly, through PUBLIC or a group, as its owner, or as
-- tenant ADMIN)? With p_grant_option, it must also be allowed to pass the privilege on.
CREATE OR REPLACE FUNCTION agentsql.has_privilege(p_tenant text, p_principal text, p_kind text, p_name text, p_priv text,
                                                  p_grant_option boolean DEFAULT false)
RETURNS boolean LANGUAGE plpgsql STABLE AS $$
DECLARE who text[]; own text;
BEGIN
  IF p_tenant IS DISTINCT FROM agentsql.tenant() AND NOT agentsql.trusted() THEN RETURN false; END IF;   -- another tenant's, outside AgentSQL's own work
  IF NOT agentsql.enforced(p_tenant) THEN RETURN true; END IF;
  IF p_principal IS NULL THEN RETURN false; END IF;
  who := ARRAY[p_principal, 'PUBLIC'] || agentsql.principal_groups(p_tenant, p_principal);
  IF EXISTS (SELECT 1 FROM agentsql.grants g WHERE g.tenant_id = p_tenant AND g.object_kind = 'tenant' AND g.privilege = 'ADMIN'
             AND g.grantee = ANY (who)) THEN
    RETURN true;
  END IF;
  -- owners hold every privilege on what they own, except RUN AS OWNER: making an agent act with its
  -- owner's rights takes an ADMIN, or a grant from one
  IF p_kind <> 'tenant' AND p_priv <> 'RUN AS OWNER' THEN
    own := agentsql.object_owner(p_tenant, p_kind, p_name);
    IF own IS NOT NULL AND own <> 'PUBLIC' AND own = ANY (who) THEN RETURN true; END IF;
  END IF;
  -- an agent owns the app it made, and the person it was made for may see it and delete it; changing it (ALTER) stays
  -- with its owner, since a shared app's code decides what other people's clicks do
  IF p_kind = 'app' AND p_priv IN ('VIEW', 'DROP') AND agentsql.app_made_for(p_tenant, p_name) = p_principal THEN RETURN true; END IF;
  RETURN EXISTS (
    SELECT 1 FROM agentsql.grants g
    WHERE g.tenant_id = p_tenant AND g.grantee = ANY (who) AND g.object_kind = p_kind AND g.object_name IN (p_name, '*')
      AND (g.privilege = p_priv OR (g.privilege = 'ALL' AND p_kind <> 'tenant' AND p_priv <> 'RUN AS OWNER')
           -- CREATE TOOL covers the kinds that act through the executor's own controls; SQL tools (the
           -- executor's database rights) and function tools (Lambda, endpoints) need their own grant
           OR (p_priv LIKE 'CREATE TOOL:%' AND p_priv NOT IN ('CREATE TOOL:sql', 'CREATE TOOL:function') AND g.privilege = 'CREATE TOOL'))
      AND (NOT p_grant_option OR g.grant_option));
END $$;

-- May an agent change something already made (an app, a screen, records, an action, an automation, a connector)?
-- What it made itself, and what the agent that called it made: Pingu hands app work to app_builder, which then
-- changes the apps Pingu made before. made_by and me are owners ('agent:<name>'); NULL never matches.
CREATE OR REPLACE FUNCTION agentsql.may_change_made(made_by text, me text, p_run uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT coalesce(made_by = me OR made_by = (SELECT 'agent:' || p.agent_name FROM agentsql.runs c JOIN agentsql.runs p ON p.run_id = c.parent_run_id
                                              WHERE c.run_id = p_run), false)
$$;

-- Who an app was made for: the person whose run made its newest version (NULL for a vendor app or one a person made).
CREATE OR REPLACE FUNCTION agentsql.app_made_for(p_tenant text, p_name text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT r.invoker FROM agentsql.apps a JOIN agentsql.runs r ON r.run_id = a.made_in_run AND r.tenant_id = a.tenant_id
   WHERE a.tenant_id = p_tenant AND a.name = p_name ORDER BY a.version DESC LIMIT 1
$$;

CREATE OR REPLACE FUNCTION agentsql.is_admin(p_tenant text, p_principal text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT agentsql.has_privilege(p_tenant, p_principal, 'tenant', '*', 'ADMIN')
$$;

-- The grant (with grant option) that lets p_principal pass p_priv on; NULL when it needs none
-- (owner, ADMIN, MANAGE) or the tenant is open.
DROP FUNCTION IF EXISTS agentsql.backing_grant(text, text, text, text, text);
CREATE OR REPLACE FUNCTION agentsql.backing_grant(p_tenant text, p_principal text, p_kind text, p_name text, p_priv text,
                                                  p_need_option boolean DEFAULT true)
RETURNS uuid LANGUAGE plpgsql STABLE AS $$
DECLARE who text[]; own text;
BEGIN
  IF p_tenant IS DISTINCT FROM agentsql.tenant() AND NOT agentsql.trusted() THEN RETURN NULL; END IF;   -- another tenant's, outside AgentSQL's own work
  IF NOT agentsql.enforced(p_tenant) OR agentsql.is_admin(p_tenant, p_principal) THEN RETURN NULL; END IF;
  who := ARRAY[p_principal, 'PUBLIC'] || agentsql.principal_groups(p_tenant, p_principal);
  own := agentsql.object_owner(p_tenant, p_kind, p_name);
  IF own IS NOT NULL AND own = ANY (who) THEN RETURN NULL; END IF;
  RETURN (SELECT g.grant_id FROM agentsql.grants g
          WHERE g.tenant_id = p_tenant AND g.grantee = ANY (who) AND g.object_kind = p_kind AND g.object_name IN (p_name, '*')
            AND (g.privilege = p_priv OR g.privilege = 'ALL') AND (g.grant_option OR NOT p_need_option)
          ORDER BY (g.grantee = p_principal) DESC, g.created_at LIMIT 1);
END $$;

-- May p_base act as p_target (the agentsql.principal setting) in an enforced tenant? Here: ADMINs only.
-- agentsql-managed replaces this with IMPERSONATE grants on groups.
CREATE OR REPLACE FUNCTION agentsql.can_act_as(p_tenant text, p_base text, p_target text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT agentsql.is_admin(p_tenant, p_base)
$$;

-- Raise AS450 unless p_principal (default: the caller) holds the privilege.
CREATE OR REPLACE FUNCTION agentsql.require(p_kind text, p_name text, p_priv text, p_principal text DEFAULT NULL,
                                            p_tenant text DEFAULT NULL, p_grant_option boolean DEFAULT false, p_why text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text := coalesce(p_tenant, agentsql.tenant()); who text;
BEGIN
  IF NOT agentsql.enforced(t) THEN RETURN; END IF;
  -- the caller is who they are in their own tenant: an object of another enforced tenant isn't theirs
  -- to touch, whoever they say they are there (an open tenant lets anyone say anything)
  IF p_principal IS NULL AND t <> agentsql.tenant() THEN
    PERFORM agentsql.raise('AS101', format('no %s "%s" here', replace(p_kind, '_', ' '), p_name));
  END IF;
  who := coalesce(p_principal, agentsql.principal());
  IF NOT agentsql.has_privilege(t, who, p_kind, p_name, p_priv, p_grant_option) THEN
    PERFORM agentsql.raise('AS450', format('permission denied: %s needs %s%s on %s %s%s', who, p_priv,
      CASE WHEN p_grant_option THEN ' WITH GRANT OPTION' ELSE '' END, replace(p_kind, '_', ' '), p_name, coalesce(' (' || p_why || ')', '')));
  END IF;
END $$;

-- The log of the caller's own tenant, under the caller's own name; another tenant's only in a trusted context.
-- The grant log is written by the functions that grant, revoke and so on, as they do it (an INSERT in
-- each): this function is for AgentSQL's own use only, so nobody can add entries of their choosing.
CREATE OR REPLACE FUNCTION agentsql.log_access(p_tenant text, p_action text, p_detail jsonb) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentsql.require_trusted('writing the grant log');
  INSERT INTO agentsql.grant_log (tenant_id, action, actor, detail) VALUES (p_tenant, p_action, agentsql.principal(), p_detail);
END $$;

-- Parameters that name a run or tenant other than the caller's own (p_run, p_tenant) are for the
-- executor, whose pooled connections carry no tenant and act for whichever run they hold. They are
-- honoured only on a connection that hasn't asserted a principal: a caller acting as someone gets AS100.
CREATE OR REPLACE FUNCTION agentsql.require_unasserted(p_what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce(current_setting('agentsql.principal', true), '') <> '' THEN
    PERFORM agentsql.raise('AS100', format('%s is for the executor, not for callers acting as a principal', p_what));
  END IF;
END $$;

-- Internal functions that public ones and triggers also call (start_run for someone else, posting an
-- agent's reply, answering a question...) check that they are called in a trusted context: by a
-- connection that asserts no principal (the executor, a trusted login), or from inside AgentSQL's own
-- trigger code, which marks itself with agentsql.internal for its duration. Callers can't set that
-- marker, just as they can't set agentsql.principal, so calling such a function directly is refused.
-- agentsql.trusted() is defined in R__02_catalog_policy.sql (SQL functions in earlier files use it).
CREATE OR REPLACE FUNCTION agentsql.require_trusted(p_what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF NOT agentsql.trusted() THEN
    PERFORM agentsql.raise('AS100', format('%s is internal to AgentSQL', p_what));
  END IF;
END $$;

-- ---------------------------------------------------------------- principals
CREATE OR REPLACE FUNCTION agentsql.require_admin(p_what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF agentsql.enforced() AND NOT agentsql.is_admin(agentsql.tenant(), agentsql.principal()) THEN
    PERFORM agentsql.raise('AS450', format('permission denied: %s needs ADMIN to %s', agentsql.principal(), p_what));
  END IF;
END $$;

-- A principal is a user or service that grants and ownership name. One with pg_role is what connections
-- with that database role act as. Grants can name anyone; a principal row is needed only for the mapping.
CREATE OR REPLACE FUNCTION agentsql.create_principal(name text, kind text DEFAULT 'user', pg_role text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentsql.require_admin('create principals');
  IF kind NOT IN ('user', 'service') THEN PERFORM agentsql.raise('AS100', 'kind must be user or service'); END IF;
  IF name = 'PUBLIC' OR name LIKE 'agent:%' THEN PERFORM agentsql.raise('AS100', format('"%s" is reserved', name)); END IF;
  INSERT INTO agentsql.principals (name, kind, pg_role, created_by)
  VALUES (name, kind, pg_role, agentsql.principal())
  ON CONFLICT ON CONSTRAINT principals_pkey DO UPDATE SET pg_role = coalesce(EXCLUDED.pg_role, principals.pg_role), kind = EXCLUDED.kind;
  INSERT INTO agentsql.grant_log (tenant_id, action, actor, detail) VALUES (agentsql.tenant(), 'create_principal', agentsql.principal(), jsonb_build_object('name', name, 'kind', kind, 'pg_role', pg_role));
END $$;

-- ---------------------------------------------------------------- GRANT and REVOKE
CREATE OR REPLACE FUNCTION agentsql.ensure_agent_principal(p_tenant text, p_agent text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  IF p_tenant IS DISTINCT FROM agentsql.tenant() THEN PERFORM agentsql.require_trusted('ensure_agent_principal in another tenant'); END IF;
  -- dated from the agent's oldest version (agent_since): an agent saved before it had a principal keeps
  -- its history reachable by those granted access to it
  INSERT INTO agentsql.principals (tenant_id, name, kind, created_by, created_at)
  VALUES (p_tenant, 'agent:' || p_agent, 'agent', 'system',
          coalesce((SELECT min(x.created_at) FROM agentsql.agents x WHERE x.tenant_id = p_tenant AND x.name = p_agent), clock_timestamp()))
  ON CONFLICT DO NOTHING;
  RETURN 'agent:' || p_agent;
END $$;

-- Everything an agent needs, through its agent tools: its tools, the skills it may load (and the tools
-- they unlock), the agents behind its agent tools, recursively.
CREATE OR REPLACE FUNCTION agentsql.agent_needs(p_tenant text, p_agent text)
RETURNS TABLE (object_kind text, object_name text, privilege text) LANGUAGE sql STABLE AS $$
  SELECT n.* FROM (
WITH RECURSIVE ag(name, depth) AS (
    SELECT p_agent, 0
    UNION
    SELECT t.target->>'agent', ag.depth + 1
    FROM ag JOIN agentsql.agents a ON a.tenant_id = p_tenant AND a.name = ag.name AND a.is_current
    JOIN agentsql.tools t ON t.tenant_id = p_tenant AND t.is_current AND t.name = ANY (a.tools) AND t.kind = 'agent'
    WHERE ag.depth < 8
  )
  SELECT DISTINCT 'tool', tn, 'EXECUTE' FROM ag JOIN agentsql.agents a ON a.tenant_id = p_tenant AND a.name = ag.name AND a.is_current, unnest(a.tools) tn
  UNION SELECT DISTINCT 'skill', sk, 'USE' FROM ag JOIN agentsql.agents a ON a.tenant_id = p_tenant AND a.name = ag.name AND a.is_current, unnest(a.skills) sk
  UNION SELECT DISTINCT 'tool', st, 'EXECUTE' FROM ag JOIN agentsql.agents a ON a.tenant_id = p_tenant AND a.name = ag.name AND a.is_current, unnest(a.skills) sk
        JOIN agentsql.skills s ON s.tenant_id = p_tenant AND s.name = sk AND s.is_current, unnest(s.tools) st
  UNION SELECT DISTINCT 'agent', ag.name, 'INVOKE' FROM ag WHERE ag.depth > 0
  ) n WHERE NOT (p_tenant IS DISTINCT FROM agentsql.tenant() AND NOT agentsql.trusted())
$$;

CREATE OR REPLACE FUNCTION agentsql.grant_one(p_tenant text, p_kind text, p_name text, p_priv text, p_grantee text,
                                              p_grant_option boolean, p_via text, p_bundle uuid) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE me text := agentsql.principal(); parent uuid; gid uuid;
BEGIN
  IF p_tenant IS DISTINCT FROM agentsql.tenant() THEN PERFORM agentsql.require_trusted('granting in another tenant'); END IF;
  -- a grant is a plain grant or part of the caller's own bundle to that grantee (a bundle someone else
  -- made isn't theirs to add to: revoking it WITH TOOLS would take the other grants with it)
  IF NOT agentsql.trusted() THEN
    IF p_via IS DISTINCT FROM 'grant' AND p_via IS DISTINCT FROM 'bundle' THEN PERFORM agentsql.raise('AS100', 'a grant is made via grant or bundle'); END IF;
    IF (p_via = 'bundle') <> (p_bundle IS NOT NULL) THEN PERFORM agentsql.raise('AS100', 'a bundle grant needs its bundle'); END IF;
    IF p_bundle IS NOT NULL AND EXISTS (SELECT 1 FROM agentsql.grants g WHERE g.bundle_id = p_bundle
                                          AND (g.tenant_id <> p_tenant OR g.granted_by <> me OR g.grantee <> p_grantee)) THEN
      PERFORM agentsql.raise('AS100', 'that bundle is not yours to add to');
    END IF;
  END IF;
  IF p_kind = 'tenant' OR p_name = '*' OR p_priv = 'RUN AS OWNER' THEN
    IF agentsql.enforced(p_tenant) AND NOT agentsql.is_admin(p_tenant, me) THEN
      PERFORM agentsql.raise('AS450', format('permission denied: %s needs ADMIN to grant %s on %s', me, p_priv, CASE WHEN p_name = '*' THEN 'all ' || p_kind || 's' ELSE p_kind || ' ' || p_name END));
    END IF;
  ELSIF agentsql.enforced(p_tenant) AND NOT agentsql.has_privilege(p_tenant, me, p_kind, p_name, 'MANAGE') THEN
    IF NOT agentsql.has_privilege(p_tenant, me, p_kind, p_name, p_priv, true) THEN
      PERFORM agentsql.raise('AS450', format('permission denied: %s can''t grant %s on %s %s (needs it WITH GRANT OPTION, MANAGE, or ownership)',
        me, p_priv, replace(p_kind, '_', ' '), p_name));
    END IF;
    parent := agentsql.backing_grant(p_tenant, me, p_kind, p_name, p_priv);
  ELSIF agentsql.enforced(p_tenant) THEN
    -- granted through a MANAGE grant (not ownership or ADMIN): revoking that MANAGE with CASCADE takes this too
    parent := agentsql.backing_grant(p_tenant, me, p_kind, p_name, 'MANAGE', false);
  END IF;
  INSERT INTO agentsql.grants (tenant_id, object_kind, object_name, privilege, grantee, grant_option, granted_by, via, parent_grant, bundle_id)
  VALUES (p_tenant, p_kind, p_name, p_priv, p_grantee, p_grant_option, me, p_via, parent, p_bundle)
  ON CONFLICT (tenant_id, object_kind, object_name, privilege, grantee, granted_by, via,
               (coalesce(bundle_id, '00000000-0000-0000-0000-000000000000'::uuid)))
  DO UPDATE SET grant_option = grants.grant_option OR EXCLUDED.grant_option,
                parent_grant = coalesce(grants.parent_grant, EXCLUDED.parent_grant)
  RETURNING grant_id INTO gid;
  RETURN gid;
END $$;

-- GRANT privileges ON object TO grantee [WITH GRANT OPTION] [WITH TOOLS].
-- grantee: a principal name, 'PUBLIC', or 'agent:<name>'. WITH TOOLS (for INVOKE on an agent)
-- also grants everything the agent needs (agentsql.agent_needs) as one bundle.
CREATE OR REPLACE FUNCTION agentsql.grant_privilege(privileges text[], object_kind text, object_name text, grantee text,
                                                    grant_option boolean DEFAULT false, with_tools boolean DEFAULT false)
RETURNS int LANGUAGE plpgsql AS $$
DECLARE t text := agentsql.tenant(); p text; n int := 0; bundle uuid; need record; privs text[]; gid uuid;
BEGIN
  IF agentsql.valid_privileges(object_kind) IS NULL THEN
    PERFORM agentsql.raise('AS100', format('unknown object kind "%s" (agent, tool, skill, policy, model, memory_scope, eval, dataset, scorer, tenant)', object_kind));
  END IF;
  privs := CASE WHEN privileges = ARRAY['ALL'] AND object_kind <> 'tenant' THEN ARRAY['ALL'] ELSE privileges END;
  FOREACH p IN ARRAY privs LOOP
    IF p <> 'ALL' AND NOT (p = ANY (agentsql.valid_privileges(object_kind))) THEN
      PERFORM agentsql.raise('AS100', format('%s is not a privilege on %s (valid: %s)', p, replace(object_kind, '_', ' '), array_to_string(agentsql.valid_privileges(object_kind), ', ')));
    END IF;
  END LOOP;
  IF object_name <> '*' AND NOT agentsql.object_exists(t, object_kind, object_name) THEN
    PERFORM agentsql.raise('AS101', format('no %s "%s"', replace(object_kind, '_', ' '), object_name));
  END IF;
  IF grantee LIKE 'agent:%' THEN
    IF NOT agentsql.object_exists(t, 'agent', substr(grantee, 7)) THEN PERFORM agentsql.raise('AS101', format('no agent "%s"', substr(grantee, 7))); END IF;
    PERFORM agentsql.ensure_agent_principal(t, substr(grantee, 7));
  ELSIF grantee <> 'PUBLIC' AND NOT EXISTS (SELECT 1 FROM agentsql.principals x WHERE x.tenant_id = t AND x.name = grantee) THEN
    PERFORM agentsql.raise('AS101', format('no principal "%s" (create it with agentsql.create_principal)', grantee));
  END IF;
  IF with_tools AND NOT (object_kind = 'agent' AND 'INVOKE' = ANY (privs)) THEN
    PERFORM agentsql.raise('AS100', 'WITH TOOLS goes with GRANT INVOKE ON AGENT');
  END IF;
  IF with_tools THEN
    -- granting an agent with its tools again refreshes the same bundle: it gains what the agent now
    -- uses and drops what it no longer does
    SELECT g.bundle_id INTO bundle FROM agentsql.grants g
    WHERE g.tenant_id = t AND g.object_kind = 'agent' AND g.object_name = grant_privilege.object_name AND g.privilege = 'INVOKE'
      AND g.grantee = grant_privilege.grantee AND g.granted_by = agentsql.principal() AND g.via = 'bundle' AND g.bundle_id IS NOT NULL
      AND g.bundle_root   -- the bundle granted for this agent, not one it is a subagent in
    ORDER BY g.created_at LIMIT 1;
    bundle := coalesce(bundle, gen_random_uuid());
  END IF;
  FOREACH p IN ARRAY privs LOOP
    -- the INVOKE is the bundle's root (other privileges granted alongside are plain grants)
    gid := agentsql.grant_one(t, object_kind, object_name, p, grantee, grant_option,
                              CASE WHEN with_tools AND p = 'INVOKE' THEN 'bundle' ELSE 'grant' END, CASE WHEN with_tools AND p = 'INVOKE' THEN bundle END);
    IF with_tools AND p = 'INVOKE' THEN UPDATE agentsql.grants SET bundle_root = true WHERE grant_id = gid; END IF;
    n := n + 1;
  END LOOP;
  IF with_tools THEN
    FOR need IN SELECT * FROM agentsql.agent_needs(t, object_name) LOOP
      PERFORM agentsql.grant_one(t, need.object_kind, need.object_name, need.privilege, grantee, false, 'bundle', bundle);
      n := n + 1;
    END LOOP;
    DELETE FROM agentsql.grants g WHERE g.tenant_id = t AND g.bundle_id = bundle
      AND NOT (g.object_kind = 'agent' AND g.object_name = grant_privilege.object_name AND g.privilege = 'INVOKE')
      AND NOT EXISTS (SELECT 1 FROM agentsql.agent_needs(t, grant_privilege.object_name) x
                      WHERE x.object_kind = g.object_kind AND x.object_name = g.object_name AND x.privilege = g.privilege);
  END IF;
  INSERT INTO agentsql.grant_log (tenant_id, action, actor, detail) VALUES (t, 'grant', agentsql.principal(), jsonb_build_object('privileges', privs, 'object_kind', object_kind, 'object_name', object_name,
    'grantee', grantee, 'grant_option', grant_option, 'with_tools', with_tools, 'bundle_id', bundle, 'grants', n));
  RETURN n;
END $$;

-- REVOKE privileges ON object FROM grantee [CASCADE] [WITH TOOLS]. You can revoke what you granted;
-- the object's owner, a holder of MANAGE, or ADMIN can revoke anyone's. Without CASCADE, a grant that
-- other grants depend on (grants made with the grant option it gave, agents built on it) can't go.
CREATE OR REPLACE FUNCTION agentsql.revoke_privilege(privileges text[], object_kind text, object_name text, grantee text,
                                                     cascade boolean DEFAULT false, with_tools boolean DEFAULT false)
RETURNS int LANGUAGE plpgsql AS $$
DECLARE t text := agentsql.tenant(); me text := agentsql.principal(); ids uuid[]; bundles uuid[]; deps text; n int; everyone boolean;
BEGIN
  everyone := NOT agentsql.enforced(t) OR agentsql.is_admin(t, me)
              OR (object_kind <> 'tenant' AND object_name <> '*' AND agentsql.has_privilege(t, me, object_kind, object_name, 'MANAGE'));
  SELECT array_agg(g.grant_id), array_agg(DISTINCT g.bundle_id) FILTER (WHERE g.bundle_id IS NOT NULL) INTO ids, bundles
  FROM agentsql.grants g
  WHERE g.tenant_id = t AND g.object_kind = revoke_privilege.object_kind AND g.object_name = revoke_privilege.object_name
    AND g.grantee = revoke_privilege.grantee AND (privileges = ARRAY['ALL'] OR g.privilege = ANY (privileges))
    AND (everyone OR g.granted_by = me);
  IF ids IS NULL THEN
    PERFORM agentsql.raise('AS101', format('%s holds no %s on %s %s granted by %s', grantee, array_to_string(privileges, ', '),
      replace(object_kind, '_', ' '), object_name, CASE WHEN everyone THEN 'anyone' ELSE me END));
  END IF;
  IF with_tools AND bundles IS NOT NULL THEN
    -- a whole bundle goes only with a revoke its root could be revoked by: its grantor, an ADMIN, or
    -- MANAGE on the agent it was granted for (MANAGE on one of its tools isn't enough)
    ids := ids || ARRAY(SELECT g.grant_id FROM agentsql.grants g
                        WHERE g.tenant_id = t AND g.bundle_id = ANY (bundles) AND NOT (g.grant_id = ANY (ids))
                          AND EXISTS (SELECT 1 FROM agentsql.grants rt WHERE rt.tenant_id = t AND rt.bundle_id = g.bundle_id AND rt.bundle_root
                                        AND (rt.granted_by = me OR NOT agentsql.enforced(t) OR agentsql.is_admin(t, me)
                                             OR agentsql.has_privilege(t, me, 'agent', rt.object_name, 'MANAGE'))));
  END IF;
  SELECT string_agg(DISTINCT format('%s on %s %s to %s', d.privilege, replace(d.object_kind, '_', ' '), d.object_name, d.grantee), '; ') INTO deps
  FROM agentsql.grants d WHERE d.parent_grant = ANY (ids) AND NOT (d.grant_id = ANY (ids));
  IF deps IS NOT NULL AND NOT cascade THEN
    PERFORM agentsql.raise('AS451', format('other grants depend on it: %s. Use CASCADE to revoke them too', deps));
  END IF;
  DELETE FROM agentsql.grants g WHERE g.grant_id = ANY (ids);   -- dependent grants go with them (ON DELETE CASCADE)
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM agentsql.drop_orphan_bundles(t);   -- a bundle whose INVOKE was revoked goes with it
  INSERT INTO agentsql.grant_log (tenant_id, action, actor, detail) VALUES (t, 'revoke', agentsql.principal(), jsonb_build_object('privileges', privileges, 'object_kind', object_kind, 'object_name', object_name,
    'grantee', grantee, 'cascade', cascade, 'with_tools', with_tools, 'revoked', n, 'dependents', deps));
  RETURN n;
END $$;

CREATE OR REPLACE FUNCTION agentsql.alter_owner(object_kind text, object_name text, new_owner text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text := agentsql.tenant(); me text := agentsql.principal(); tbl text;
BEGIN
  -- as in Postgres, giving an object to someone else is acting for them: an ADMIN's (in agentsql-managed,
  -- whoever may act as the new owner). An owner who could give an object to an ADMIN would make whatever
  -- it is built on look backed by them, which nobody asked them to do.
  IF agentsql.enforced(t) AND NOT agentsql.can_act_as(t, me, new_owner) THEN
    PERFORM agentsql.raise('AS450', format('permission denied: only an ADMIN can give %s %s to %s', replace(object_kind, '_', ' '), object_name, new_owner));
  END IF;
  IF new_owner IS NULL OR new_owner = 'PUBLIC' OR new_owner LIKE 'agent:%' THEN
    PERFORM agentsql.raise('AS100', format('"%s" can''t own objects', new_owner));
  END IF;
  tbl := CASE object_kind WHEN 'agent' THEN 'agentsql.agents' WHEN 'tool' THEN 'agentsql.tools' WHEN 'skill' THEN 'agentsql.skills'
           WHEN 'policy' THEN 'agentsql.policies' WHEN 'model' THEN 'agentsql.models' WHEN 'memory_scope' THEN 'memory.scopes'
           WHEN 'eval' THEN 'agentsql.evals' WHEN 'dataset' THEN 'agentsql.eval_datasets' WHEN 'scorer' THEN 'agentsql.scorers' END;
  IF tbl IS NULL THEN PERFORM agentsql.raise('AS100', format('unknown object kind "%s"', object_kind)); END IF;
  -- a RUN AS OWNER agent would act with the new owner's rights, which nobody granted it: back to caller
  -- rights until an ADMIN (or a holder of RUN AS OWNER) sets it again
  IF object_kind = 'agent' THEN
    UPDATE agentsql.agents a SET options = a.options - 'run_as'
    WHERE a.tenant_id = t AND a.name = alter_owner.object_name AND a.options->>'run_as' = 'owner';
  END IF;
  PERFORM set_config('agentsql.owner_change', 'on', true);
  EXECUTE format('UPDATE %s SET owner = $1 WHERE tenant_id = $2 AND name = $3', tbl) USING new_owner, t, object_name;
  PERFORM set_config('agentsql.owner_change', '', true);
  INSERT INTO agentsql.grant_log (tenant_id, action, actor, detail) VALUES (t, 'alter_owner', agentsql.principal(), jsonb_build_object('object_kind', object_kind, 'object_name', object_name, 'owner', new_owner));
END $$;

-- RUN AS OWNER (an agent checks only its own grants) or back to the caller's rights.
CREATE OR REPLACE FUNCTION agentsql.set_run_as(agent text, mode text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text := agentsql.tenant();
BEGIN
  IF mode NOT IN ('caller', 'owner') THEN PERFORM agentsql.raise('AS100', 'mode must be caller or owner'); END IF;
  -- checked here as well as by the catalog guard: an UPDATE that changes nothing isn't checked there,
  -- and the log entry below must only come from someone allowed to make it
  IF EXISTS (SELECT 1 FROM agentsql.agents a WHERE a.tenant_id = t AND a.name = set_run_as.agent AND a.is_current) THEN
    PERFORM agentsql.require('agent', set_run_as.agent, 'ALTER');
    IF mode = 'owner' THEN PERFORM agentsql.require('agent', set_run_as.agent, 'RUN AS OWNER'); END IF;
  END IF;
  UPDATE agentsql.agents a SET options = a.options || jsonb_build_object('run_as', mode)
  WHERE a.tenant_id = t AND a.name = set_run_as.agent AND a.is_current;
  IF NOT FOUND THEN PERFORM agentsql.raise('AS101', format('agent "%s" not found', agent)); END IF;
  INSERT INTO agentsql.grant_log (tenant_id, action, actor, detail) VALUES (t, 'set_run_as', agentsql.principal(), jsonb_build_object('agent', agent, 'mode', mode));
END $$;

-- ---------------------------------------------------------------- an agent's own grants
-- The agent's principal holds EXECUTE on its tools and USE on its skills, granted by whoever saved
-- the definition. Saving needs those privileges WITH GRANT OPTION (no building around what you can't
-- use), USE on the model, and READ or WRITE on the memory scope. A tool that left the definition
-- loses its grant.
CREATE OR REPLACE FUNCTION agentsql.sync_agent_grants(a agentsql.agents, p_check boolean) RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text := a.tenant_id; me text := agentsql.principal(); ap text; x text; tgt text; keep text[] := '{}';
BEGIN
  -- called for an agent version as it is stored (by the save trigger, or set_security_mode); a row
  -- made up by a caller, or skipping the checks, is refused
  IF NOT agentsql.trusted() THEN
    IF NOT EXISTS (SELECT 1 FROM agentsql.agents sv WHERE sv.tenant_id = a.tenant_id AND sv.name = a.name AND sv.version = a.version
                   AND to_jsonb(sv) = to_jsonb(a)) OR t IS DISTINCT FROM agentsql.tenant() THEN
      PERFORM agentsql.raise('AS100', 'sync_agent_grants takes an agent version as stored');
    END IF;
    IF NOT p_check AND agentsql.enforced(t) AND NOT agentsql.is_admin(t, me) THEN
      PERFORM agentsql.raise('AS450', format('permission denied: %s needs ADMIN to sync an agent''s grants unchecked', me));
    END IF;
  END IF;
  ap := agentsql.ensure_agent_principal(t, a.name);
  IF p_check AND agentsql.enforced(t) THEN
    FOREACH x IN ARRAY a.tools LOOP
      PERFORM agentsql.require('tool', x, 'EXECUTE', me, t, true, format('to give it to agent %s', a.name));
      SELECT tt.target->>'agent' INTO tgt FROM agentsql.tools tt WHERE tt.tenant_id = t AND tt.name = x AND tt.is_current AND tt.kind = 'agent';
      IF tgt IS NOT NULL THEN PERFORM agentsql.require('agent', tgt, 'INVOKE', me, t, true, format('agent %s calls it through %s', a.name, x)); END IF;
    END LOOP;
    FOREACH x IN ARRAY a.skills LOOP
      PERFORM agentsql.require('skill', x, 'USE', me, t, true, format('to attach it to agent %s', a.name));
    END LOOP;
    PERFORM agentsql.require('model', a.model, 'USE', me, t, false, format('agent %s uses it', a.name));
    IF a.options->>'reviewer_model' IS NOT NULL THEN
      PERFORM agentsql.require('model', a.options->>'reviewer_model', 'USE', me, t, false, format('agent %s uses it to review', a.name));
    END IF;
    IF a.memory_scope IS NOT NULL AND a.memory_mode <> 'off' THEN
      -- an agent that remembers there also reads what is remembered: READ always, WRITE for read_write
      PERFORM agentsql.require('memory_scope', a.memory_scope, 'READ', me, t, false, format('agent %s remembers there', a.name));
      IF a.memory_mode = 'read_write' THEN
        PERFORM agentsql.require('memory_scope', a.memory_scope, 'WRITE', me, t, false, format('agent %s remembers there', a.name));
      END IF;
    END IF;
    IF a.options->>'run_as' = 'owner' THEN
      PERFORM agentsql.require('agent', a.name, 'RUN AS OWNER', me, t, false, 'only an ADMIN, or a holder of RUN AS OWNER, can make an agent run with its owner''s rights');
    END IF;
    -- SQL checks in the definition are SQL its author writes, run with the executor's rights (read-only)
    IF jsonb_typeof(a.options->'checks') = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements(a.options->'checks') k
                                                               WHERE k->>'kind' = 'sql' OR k ? 'sql') THEN
      PERFORM agentsql.require('tenant', '*', 'CREATE TOOL:sql', me, t, false, format('agent %s has SQL checks, which run SQL you write', a.name));
    END IF;
  END IF;
  -- the eval gate: a new version keeps the one before it unless someone who may MANAGE the agent changes it
  IF p_check AND agentsql.enforced(t) AND a.version > 1 AND a.required_eval IS DISTINCT FROM
     (SELECT x.required_eval FROM agentsql.agents x WHERE x.tenant_id = t AND x.name = a.name AND x.version = a.version - 1) THEN
    PERFORM agentsql.require('agent', a.name, 'MANAGE', me, t, false, 'to change the eval a new version must pass');
  END IF;
  IF NOT a.is_current THEN
    -- a candidate version is checked; its grants are made when it becomes current. The eval it must
    -- pass is bound now (RUN on it only lets the agent be gated by it), so activation can tell it's
    -- the eval the candidate was saved against
    IF a.required_eval->>'eval' IS NOT NULL AND agentsql.object_exists(t, 'eval', a.required_eval->>'eval') THEN
      INSERT INTO agentsql.grants (tenant_id, object_kind, object_name, privilege, grantee, granted_by, via)
      VALUES (t, 'eval', a.required_eval->>'eval', 'RUN', ap, coalesce(a.owner, me), 'definition')
      ON CONFLICT DO NOTHING;
    END IF;
    RETURN;
  END IF;
  FOREACH x IN ARRAY a.tools LOOP
    keep := keep || ('tool:' || x);
    INSERT INTO agentsql.grants (tenant_id, object_kind, object_name, privilege, grantee, granted_by, via, parent_grant)
    VALUES (t, 'tool', x, 'EXECUTE', ap, coalesce(a.owner, me), 'definition', agentsql.backing_grant(t, me, 'tool', x, 'EXECUTE'))
    ON CONFLICT DO NOTHING;
  END LOOP;
  -- what it refers to by name (model, memory scope, the eval its versions must pass): granted to it too,
  -- so that if the object is deleted and someone else creates that name, the agent holds nothing on it
  FOR x, tgt IN SELECT k, p FROM (VALUES
        ('model:' || a.model, 'USE'),
        ('model:' || (a.options->>'reviewer_model'), 'USE'),
        ('memory_scope:' || a.memory_scope, CASE WHEN a.memory_mode <> 'off' THEN 'READ' END),
        ('memory_scope:' || a.memory_scope, CASE WHEN a.memory_mode = 'read_write' THEN 'WRITE' END),
        ('eval:' || (a.required_eval->>'eval'), 'RUN')) v(k, p)
      WHERE k IS NOT NULL AND p IS NOT NULL LOOP
    IF agentsql.object_exists(t, split_part(x, ':', 1), substr(x, length(split_part(x, ':', 1)) + 2)) THEN
      keep := keep || x;
      INSERT INTO agentsql.grants (tenant_id, object_kind, object_name, privilege, grantee, granted_by, via, parent_grant)
      VALUES (t, split_part(x, ':', 1), substr(x, length(split_part(x, ':', 1)) + 2), tgt, ap, coalesce(a.owner, me), 'definition',
              agentsql.backing_grant(t, me, split_part(x, ':', 1), substr(x, length(split_part(x, ':', 1)) + 2), tgt, false))
      ON CONFLICT DO NOTHING;
    END IF;
  END LOOP;
  -- the agents behind its agent tools: the gate checks the agent holds INVOKE on them
  FOR tgt IN SELECT DISTINCT tt.target->>'agent' FROM agentsql.tools tt
             WHERE tt.tenant_id = t AND tt.name = ANY (a.tools) AND tt.is_current AND tt.kind = 'agent' AND tt.target ? 'agent' LOOP
    keep := keep || ('agent:' || tgt);
    INSERT INTO agentsql.grants (tenant_id, object_kind, object_name, privilege, grantee, granted_by, via, parent_grant)
    VALUES (t, 'agent', tgt, 'INVOKE', ap, coalesce(a.owner, me), 'definition', agentsql.backing_grant(t, me, 'agent', tgt, 'INVOKE'))
    ON CONFLICT DO NOTHING;
  END LOOP;
  -- the tools its skills unlock: granted to the agent like its own, backed by the skill owner's grant (so
  -- a revoke from them, or the tool's deletion, takes them away)
  -- Only while the skill's owner holds EXECUTE WITH GRANT OPTION on the tool: a NULL backing grant
  -- would otherwise stand for "needs none" when it means "holds nothing", and the agent would keep the
  -- tool after a revoke from them (or get a tool of that name someone else made later).
  FOR x, tgt IN SELECT DISTINCT st, sk.owner FROM agentsql.skills sk, unnest(sk.tools) st
                WHERE sk.tenant_id = t AND sk.name = ANY (a.skills) AND sk.is_current LOOP
    IF NOT ('tool:' || x) = ANY (keep) AND EXISTS (SELECT 1 FROM agentsql.tools tt WHERE tt.tenant_id = t AND tt.name = x)
       AND (NOT agentsql.enforced(t) OR agentsql.has_privilege(t, coalesce(tgt, me), 'tool', x, 'EXECUTE', true)) THEN
      keep := keep || ('tool:' || x);
      INSERT INTO agentsql.grants (tenant_id, object_kind, object_name, privilege, grantee, granted_by, via, parent_grant)
      VALUES (t, 'tool', x, 'EXECUTE', ap, coalesce(tgt, a.owner, me), 'definition', agentsql.backing_grant(t, coalesce(tgt, me), 'tool', x, 'EXECUTE'))
      ON CONFLICT DO NOTHING;
    END IF;
  END LOOP;
  FOREACH x IN ARRAY a.skills LOOP
    keep := keep || ('skill:' || x);
    INSERT INTO agentsql.grants (tenant_id, object_kind, object_name, privilege, grantee, granted_by, via, parent_grant)
    VALUES (t, 'skill', x, 'USE', ap, coalesce(a.owner, me), 'definition', agentsql.backing_grant(t, me, 'skill', x, 'USE'))
    ON CONFLICT DO NOTHING;
  END LOOP;
  DELETE FROM agentsql.grants g WHERE g.tenant_id = t AND g.grantee = ap AND g.via = 'definition'
    AND NOT ((g.object_kind || ':' || g.object_name) = ANY (keep));
END $$;

-- ---------------------------------------------------------------- triggers on the catalog
CREATE OR REPLACE FUNCTION agentsql.create_privilege(p_kind text, p_row jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_kind
    WHEN 'agent' THEN 'CREATE AGENT' WHEN 'tool' THEN 'CREATE TOOL:' || (p_row->>'kind') WHEN 'skill' THEN 'CREATE SKILL'
    WHEN 'policy' THEN 'CREATE POLICY' WHEN 'model' THEN 'CREATE MODEL' WHEN 'memory_scope' THEN 'CREATE MEMORY SCOPE'
    WHEN 'entity' THEN 'CREATE ENTITY' WHEN 'surface' THEN 'CREATE SURFACE'
    -- a vendor's view comes with connecting its service
    WHEN 'app' THEN CASE WHEN p_row->>'kind' = 'vendor' THEN 'CREATE TOOL:mcp' ELSE 'CREATE APP' END ELSE 'CREATE EVAL' END
$$;

-- What a definition may contain, checked for every version and every change (p_prev: the version or
-- row before, NULL for a new object):
--   policy — MANAGE on its target, or ADMIN for all agents (a policy restricts what it applies to);
--   tool   — CREATE TOOL:<kind> when the kind changes; INVOKE WITH GRANT OPTION on the agent behind an
--            agent tool (calling through it is invoking that agent);
--   skill  — EXECUTE WITH GRANT OPTION on each tool it unlocks.
CREATE OR REPLACE FUNCTION agentsql.check_definition(p_kind text, p_row jsonb, p_prev jsonb) RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text := p_row->>'tenant_id'; nm text := p_row->>'name'; x text;
BEGIN
  IF NOT agentsql.enforced(t) THEN RETURN; END IF;
  IF p_kind = 'policy' AND (p_prev IS NULL OR p_row->>'target_kind' IS DISTINCT FROM p_prev->>'target_kind'
                            OR p_row->>'target_name' IS DISTINCT FROM p_prev->>'target_name') THEN
    IF p_row->>'target_kind' = 'all_agents' THEN
      PERFORM agentsql.require('tenant', '*', 'ADMIN', NULL, t, false, 'a policy on all agents');
    ELSE
      PERFORM agentsql.require(p_row->>'target_kind', p_row->>'target_name', 'MANAGE', NULL, t, false, 'a policy restricts what it applies to');
    END IF;
  ELSIF p_kind = 'eval' AND (p_prev IS NULL OR p_row->>'dataset' IS DISTINCT FROM p_prev->>'dataset' OR p_row->>'agent_name' IS DISTINCT FROM p_prev->>'agent_name') THEN
    -- an eval shows its dataset's cases to whoever runs it, and runs its agent
    PERFORM agentsql.require('dataset', p_row->>'dataset', 'VIEW', NULL, t, false, format('eval %s runs its cases', nm));
    PERFORM agentsql.require('agent', p_row->>'agent_name', 'INVOKE', NULL, t, false, format('eval %s runs it', nm));
  END IF;
  IF p_kind = 'eval' AND (p_prev IS NULL OR p_row->'scorers' IS DISTINCT FROM p_prev->'scorers') AND jsonb_typeof(p_row->'scorers') = 'array' THEN
    -- its scorers run on its cases for whoever runs it
    FOR x IN SELECT DISTINCT k->>'scorer' FROM jsonb_array_elements(p_row->'scorers') k WHERE k->>'scorer' IS NOT NULL LOOP
      IF NOT agentsql.object_exists(t, 'scorer', x) THEN   -- named in advance, it would be someone else's to make
        PERFORM agentsql.raise('AS101', format('eval %s: no scorer "%s"', nm, x));
      END IF;
      PERFORM agentsql.require('scorer', x, 'VIEW', NULL, t, false, format('eval %s scores with it', nm));
    END LOOP;
  END IF;
  IF false THEN NULL;
  ELSIF p_kind = 'memory_scope' AND p_row->'options'->>'extractor_model' IS NOT NULL
        AND p_row->'options'->>'extractor_model' IS DISTINCT FROM p_prev->'options'->>'extractor_model' THEN
    -- the scope's extractor runs on that model, at the model's cost
    PERFORM agentsql.require('model', p_row->'options'->>'extractor_model', 'USE', NULL, t, false, format('memory scope %s extracts with it', nm));
  ELSIF p_kind = 'tool' THEN
    -- a SQL tool that writes runs its author's statements with the executor's database rights: that is
    -- write access to the whole database, AgentSQL's own tables included, so only an ADMIN makes one
    -- a tool bound to an entity reads (or changes) that entity's rows, for whoever calls it: its maker
    -- needs READ (or WRITE) on the entity
    IF p_row->>'entity' IS NOT NULL AND (p_prev IS NULL OR p_row->>'entity' IS DISTINCT FROM p_prev->>'entity'
                                         OR p_row->>'side_effect' IS DISTINCT FROM p_prev->>'side_effect') THEN
      PERFORM agentsql.require('entity', p_row->>'entity', CASE WHEN p_row->>'side_effect' = 'write' THEN 'WRITE' ELSE 'READ' END,
                               NULL, t, false, format('tool %s works on its rows', nm));
    END IF;
    IF p_row->>'kind' = 'sql' AND p_row->>'side_effect' = 'write'
       AND (p_prev IS NULL OR p_prev->>'kind' IS DISTINCT FROM 'sql' OR p_prev->>'side_effect' IS DISTINCT FROM 'write'
            OR p_row->>'body' IS DISTINCT FROM p_prev->>'body') THEN
      PERFORM agentsql.require('tenant', '*', 'ADMIN', NULL, t, false, format('SQL tool %s writes, with the executor''s database rights', nm));
    END IF;
    IF p_prev IS NOT NULL AND p_row->>'kind' IS DISTINCT FROM p_prev->>'kind' THEN
      PERFORM agentsql.require('tenant', '*', 'CREATE TOOL:' || (p_row->>'kind'), NULL, t, false, format('to make tool %s a %s tool', nm, p_row->>'kind'));
    END IF;
    -- the code of a SQL or function tool is written with CREATE TOOL:sql / :function, every time: ALTER,
    -- or owning the tool, doesn't let someone whose CREATE TOOL:sql was revoked write new SQL into it
    IF p_prev IS NOT NULL AND p_row->>'kind' IN ('sql', 'function')
       AND (p_row->>'body' IS DISTINCT FROM p_prev->>'body' OR p_row->'target' IS DISTINCT FROM p_prev->'target') THEN
      PERFORM agentsql.require('tenant', '*', 'CREATE TOOL:' || (p_row->>'kind'), NULL, t, false, format('tool %s runs code you write', nm));
    END IF;
    IF p_row->>'kind' = 'agent' AND p_row->'target' ? 'agent'
       AND (p_prev IS NULL OR p_row->'target' IS DISTINCT FROM p_prev->'target' OR p_prev->>'kind' <> 'agent') THEN
      PERFORM agentsql.require('agent', p_row->'target'->>'agent', 'INVOKE', NULL, t, true, format('tool %s calls it', nm));
    END IF;
  ELSIF p_kind = 'skill' AND jsonb_typeof(p_row->'tools') = 'array'
        AND (p_prev IS NULL OR p_row->'tools' IS DISTINCT FROM p_prev->'tools'
             -- publishing an older version makes its tools the skill's again
             OR (coalesce((p_row->>'is_current')::boolean, false) AND NOT coalesce((p_prev->>'is_current')::boolean, false))) THEN
    FOR x IN SELECT jsonb_array_elements_text(p_row->'tools') LOOP
      PERFORM agentsql.require('tool', x, 'EXECUTE', NULL, t, true, format('skill %s unlocks it', nm));
    END LOOP;
  END IF;
END $$;

-- Creating needs CREATE on the tenant; a new version, or any change, needs ALTER; deleting needs DROP.
-- The owner is set here and kept across versions.
CREATE OR REPLACE FUNCTION agentsql.guard_catalog() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE kind text := TG_ARGV[0]; t text; nm text; prev_owner text; existed boolean; r jsonb; prev jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM agentsql.require(kind, OLD.name, 'DROP', NULL, OLD.tenant_id);
    RETURN OLD;
  END IF;
  t := NEW.tenant_id; nm := NEW.name;
  IF TG_OP = 'INSERT' AND (nm = '*' OR nm = '' OR nm IS NULL) THEN   -- '*' means "all of them" in grants
    PERFORM agentsql.raise('AS100', format('"%s" is not a name an object can have', coalesce(nm, '')));
  END IF;
  -- RUN AS OWNER remembers who turned it on (that grant is checked at every run, so revoking it turns
  -- owner rights off); a value written in by the definition itself is ignored
  IF kind = 'agent' THEN
    IF NEW.options->>'run_as' = 'owner' THEN
      NEW.options := NEW.options || jsonb_build_object('run_as_by',
        CASE WHEN TG_OP = 'UPDATE' AND OLD.options->>'run_as' = 'owner' THEN OLD.options->'run_as_by' ELSE to_jsonb(agentsql.principal()) END);
    ELSE
      NEW.options := NEW.options - 'run_as_by';
    END IF;
  END IF;
  -- the built-in tools' names are the runtime's: a tool of that name would be taken for the built-in
  -- by the gate (no grant checks) while the executor ran the tool
  IF kind = 'tool' AND nm IN ('update_plan', 'ask_user', 'load_skill', 'read_skill_file', 'search_tools', 'search_feed', 'build_tool', 'write_skill', 'create_agent', 'define_entity', 'define_action', 'define_surface', 'define_automation', 'define_connector', 'define_app', 'read_app', 'final_answer') THEN
    PERFORM agentsql.raise('AS103', format('"%s" is the name of a built-in tool', nm));
  END IF;
  -- An entity an agent defined (define_entity, R__14) is the agent's; only on the executor's connection.
  IF kind IN ('entity', 'surface') AND coalesce(current_setting('agentsql.building_tool_for', true), '') <> '' AND agentsql.trusted()
     AND coalesce(current_setting('agentsql.principal', true), '') = '' THEN
    EXECUTE format('SELECT x.owner FROM %I.%I x WHERE x.tenant_id = $1 AND x.name = $2 ORDER BY x.version DESC LIMIT 1', TG_TABLE_SCHEMA, TG_TABLE_NAME)
      INTO prev_owner USING NEW.tenant_id, NEW.name;
    NEW.owner := coalesce(prev_owner, 'agent:' || current_setting('agentsql.building_tool_for', true));
    RETURN NEW;
  END IF;
  -- Which agent made a tool, skill or agent puts it in the feed for every agent, so only the executor's
  -- exec_build_tool, exec_write_skill and exec_create_agent may say so (for the run's agent, after checking
  -- the agent may create it). Anywhere else it is kept from the version before (a person may change what
  -- an agent made and it stays the agent's) or empty.
  IF kind IN ('tool', 'skill', 'agent') THEN
    IF coalesce(current_setting('agentsql.building_tool_for', true), '') <> '' AND agentsql.trusted()
       AND coalesce(current_setting('agentsql.principal', true), '') = '' THEN
      NEW.owner := 'agent:' || current_setting('agentsql.building_tool_for', true);
      NEW.built_by_agent := current_setting('agentsql.building_tool_for', true);
      NEW.built_in_run := nullif(current_setting('agentsql.building_tool_run', true), '')::uuid;
      RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' THEN
      NEW.built_by_agent := OLD.built_by_agent; NEW.built_in_run := OLD.built_in_run;
    ELSE
      EXECUTE format('SELECT x.built_by_agent, x.built_in_run FROM %I.%I x WHERE x.tenant_id = $1 AND x.name = $2
                      ORDER BY x.is_current DESC, x.version DESC LIMIT 1', TG_TABLE_SCHEMA, TG_TABLE_NAME)
        INTO NEW.built_by_agent, NEW.built_in_run USING NEW.tenant_id, NEW.name;
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF coalesce(current_setting('agentsql.owner_change', true), '') <> 'on' THEN NEW.owner := OLD.owner; END IF;
    IF to_jsonb(NEW) - 'owner' IS DISTINCT FROM to_jsonb(OLD) - 'owner' THEN
      PERFORM agentsql.require(kind, nm, 'ALTER', NULL, t);
      PERFORM agentsql.check_definition(kind, to_jsonb(NEW), to_jsonb(OLD));
    END IF;
    RETURN NEW;
  END IF;
  EXECUTE format('SELECT x.owner, true FROM %I.%I x WHERE x.tenant_id = $1 AND x.name = $2 LIMIT 1', TG_TABLE_SCHEMA, TG_TABLE_NAME)
    INTO prev_owner, existed USING t, nm;
  r := to_jsonb(NEW);
  IF coalesce(existed, false) THEN
    PERFORM agentsql.require(kind, nm, 'ALTER', NULL, t);
    -- what a new version may be is checked as for the first: compare with the current version
    EXECUTE format('SELECT to_jsonb(x) FROM %I.%I x WHERE x.tenant_id = $1 AND x.name = $2 ORDER BY %s LIMIT 1', TG_TABLE_SCHEMA, TG_TABLE_NAME,
                   CASE WHEN kind IN ('agent', 'tool', 'skill', 'policy', 'entity', 'surface', 'app') THEN 'x.is_current DESC, x.version DESC' ELSE '1' END)
      INTO prev USING t, nm;
    PERFORM agentsql.check_definition(kind, r, prev);
  ELSE
    PERFORM agentsql.require('tenant', '*', agentsql.create_privilege(kind, r), NULL, t, false, format('to create %s %s', replace(kind, '_', ' '), nm));
    PERFORM agentsql.check_definition(kind, r, NULL);
  END IF;
  NEW.owner := coalesce(prev_owner, NEW.owner, agentsql.principal());
  RETURN NEW;
END $$;

DO $$
DECLARE x record;
BEGIN
  FOR x IN SELECT * FROM (VALUES ('agentsql', 'agents', 'agent'), ('agentsql', 'tools', 'tool'), ('agentsql', 'skills', 'skill'),
                                 ('agentsql', 'policies', 'policy'), ('agentsql', 'models', 'model'), ('memory', 'scopes', 'memory_scope'),
                                 ('agentsql', 'evals', 'eval'), ('agentsql', 'eval_datasets', 'dataset'), ('agentsql', 'scorers', 'scorer'),
                                 ('agentsql', 'entities', 'entity'), ('agentsql', 'surfaces', 'surface'), ('agentsql', 'apps', 'app')) v(s, tb, k) LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS guard_catalog ON %I.%I', x.s, x.tb);
    EXECUTE format('CREATE TRIGGER guard_catalog BEFORE INSERT OR UPDATE OR DELETE ON %I.%I FOR EACH ROW EXECUTE FUNCTION agentsql.guard_catalog(%L)', x.s, x.tb, x.k);
  END LOOP;
END $$;

-- Grants made WITH TOOLS that no longer match what their agent uses: a new version added a tool, skill
-- or subagent (missing) or dropped one (extra). GRANT … WITH TOOLS again, by the same grantor, refreshes.
CREATE OR REPLACE FUNCTION agentsql.bundle_drift(p_agent text DEFAULT NULL)
RETURNS TABLE (agent text, grantee text, granted_by text, bundle_id uuid, missing text[], extra text[]) LANGUAGE sql STABLE AS $$
  WITH b AS (
    SELECT DISTINCT g.object_name AS agent, g.grantee, g.granted_by, g.bundle_id FROM agentsql.grants g
    WHERE g.tenant_id = agentsql.tenant() AND g.object_kind = 'agent' AND g.privilege = 'INVOKE' AND g.via = 'bundle'
      AND g.bundle_id IS NOT NULL AND (p_agent IS NULL OR g.object_name = p_agent)),
  x AS (
    SELECT b.*,
      ARRAY(SELECT n.privilege || ' on ' || n.object_kind || ' ' || n.object_name FROM agentsql.agent_needs(agentsql.tenant(), b.agent) n
            WHERE NOT EXISTS (SELECT 1 FROM agentsql.grants g WHERE g.bundle_id = b.bundle_id AND g.object_kind = n.object_kind
                              AND g.object_name = n.object_name AND g.privilege = n.privilege) ORDER BY 1) AS missing,
      ARRAY(SELECT g.privilege || ' on ' || g.object_kind || ' ' || g.object_name FROM agentsql.grants g
            WHERE g.bundle_id = b.bundle_id AND NOT (g.object_kind = 'agent' AND g.object_name = b.agent AND g.privilege = 'INVOKE')
              AND NOT EXISTS (SELECT 1 FROM agentsql.agent_needs(agentsql.tenant(), b.agent) n
                              WHERE n.object_kind = g.object_kind AND n.object_name = g.object_name AND n.privilege = g.privilege) ORDER BY 1) AS extra
    FROM b)
  SELECT agent, grantee, granted_by, bundle_id, missing, extra FROM x WHERE (cardinality(missing) > 0 OR cardinality(extra) > 0)
    -- who holds what is for those who may manage the agent
    AND (agentsql.trusted() OR NOT agentsql.enforced() OR agentsql.has_privilege(agentsql.tenant(), agentsql.principal(), 'agent', x.agent, 'MANAGE'))
  ORDER BY agent, grantee
$$;

-- The same, for those who may see the grants: MANAGE on the agent, or ADMIN for every agent.
CREATE OR REPLACE FUNCTION agentsql.stale_bundles(p_agent text DEFAULT NULL)
RETURNS TABLE (agent text, grantee text, granted_by text, bundle_id uuid, missing text[], extra text[]) LANGUAGE plpgsql STABLE AS $$
BEGIN
  PERFORM agentsql.require_grants_view(CASE WHEN p_agent IS NULL THEN 'tenant' ELSE 'agent' END, coalesce(p_agent, '*'), NULL);
  RETURN QUERY SELECT * FROM agentsql.bundle_drift(p_agent);
END $$;

-- When the last version of an object is deleted, so are the grants on it (and an agent's own grants):
-- otherwise whoever creates something of the same name later would inherit them.
-- A WITH TOOLS bundle exists for its INVOKE grant: once that grant is gone (revoked, or the agent
-- deleted), the bundle's other grants go too.
CREATE OR REPLACE FUNCTION agentsql.drop_orphan_bundles(p_tenant text) RETURNS void LANGUAGE sql AS $$
  DELETE FROM agentsql.grants g WHERE g.tenant_id = p_tenant AND g.bundle_id IS NOT NULL
    AND (p_tenant = agentsql.tenant() OR agentsql.trusted())
    AND NOT EXISTS (SELECT 1 FROM agentsql.grants i WHERE i.tenant_id = p_tenant AND i.bundle_id = g.bundle_id AND i.bundle_root)
$$;

CREATE OR REPLACE FUNCTION agentsql.catalog_after_delete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE kind text := TG_ARGV[0]; still boolean;
BEGIN
  EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I.%I x WHERE x.tenant_id = $1 AND x.name = $2)', TG_TABLE_SCHEMA, TG_TABLE_NAME)
    INTO still USING OLD.tenant_id, OLD.name;
  IF NOT still THEN
    IF kind = 'agent' THEN   -- WITH TOOLS bundles of INVOKE on it go with it (they were granted for it)
      DELETE FROM agentsql.grants g WHERE g.tenant_id = OLD.tenant_id AND g.bundle_id IN (
        SELECT b.bundle_id FROM agentsql.grants b WHERE b.tenant_id = OLD.tenant_id AND b.object_kind = 'agent' AND b.object_name = OLD.name AND b.bundle_id IS NOT NULL);
    END IF;
    DELETE FROM agentsql.grants g WHERE g.tenant_id = OLD.tenant_id AND g.object_kind = kind AND g.object_name = OLD.name;
    -- names are reused safely: whoever creates the name again gets an empty object, not the old contents
    IF kind = 'memory_scope' THEN
      DELETE FROM memory.facts x WHERE x.tenant_id = OLD.tenant_id AND x.scope = OLD.name;
      PERFORM memory.drop_reasoning(OLD.tenant_id, OLD.name);
      DELETE FROM memory.plans x WHERE x.tenant_id = OLD.tenant_id AND x.scope = OLD.name;
      DELETE FROM memory.goal_graphs x WHERE x.tenant_id = OLD.tenant_id AND x.scope = OLD.name;
      DELETE FROM memory.extraction_jobs x WHERE x.tenant_id = OLD.tenant_id AND x.scope = OLD.name;
      DELETE FROM memory.match_log x WHERE x.tenant_id = OLD.tenant_id AND x.scope = OLD.name;
    ELSIF kind = 'dataset' THEN
      DELETE FROM agentsql.eval_cases x WHERE x.tenant_id = OLD.tenant_id AND x.dataset = OLD.name;
    END IF;
    PERFORM agentsql.drop_orphan_bundles(OLD.tenant_id);
    IF kind = 'agent' THEN
      DELETE FROM agentsql.grants g WHERE g.tenant_id = OLD.tenant_id AND g.grantee = 'agent:' || OLD.name;
      DELETE FROM agentsql.principals p WHERE p.tenant_id = OLD.tenant_id AND p.name = 'agent:' || OLD.name;
    END IF;
    INSERT INTO agentsql.grant_log (tenant_id, action, actor, detail) VALUES (OLD.tenant_id, 'drop', agentsql.principal(), jsonb_build_object('object_kind', kind, 'object_name', OLD.name));
  END IF;
  RETURN NULL;
END $$;
DO $$
DECLARE x record;
BEGIN
  FOR x IN SELECT * FROM (VALUES ('agentsql', 'agents', 'agent'), ('agentsql', 'tools', 'tool'), ('agentsql', 'skills', 'skill'),
                                 ('agentsql', 'policies', 'policy'), ('agentsql', 'models', 'model'), ('memory', 'scopes', 'memory_scope'),
                                 ('agentsql', 'evals', 'eval'), ('agentsql', 'eval_datasets', 'dataset'), ('agentsql', 'scorers', 'scorer'),
                                 ('agentsql', 'entities', 'entity'), ('agentsql', 'surfaces', 'surface'), ('agentsql', 'apps', 'app')) v(s, tb, k) LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS catalog_after_delete ON %I.%I', x.s, x.tb);
    EXECUTE format('CREATE TRIGGER catalog_after_delete AFTER DELETE ON %I.%I FOR EACH ROW EXECUTE FUNCTION agentsql.catalog_after_delete(%L)', x.s, x.tb, x.k);
  END LOOP;
END $$;

-- an agent's own grants follow its current definition; grants made WITH TOOLS that it outgrew are reported
CREATE OR REPLACE FUNCTION agentsql.agents_after_save() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE st record;
BEGIN
  -- every version saved is checked (a candidate waiting on its eval too, since it can be run); grants
  -- are made for the current one
  IF TG_OP = 'INSERT' OR (NEW.is_current AND NOT OLD.is_current) OR OLD.tools IS DISTINCT FROM NEW.tools
     OR OLD.skills IS DISTINCT FROM NEW.skills OR OLD.options IS DISTINCT FROM NEW.options OR OLD.model IS DISTINCT FROM NEW.model
     OR OLD.memory_scope IS DISTINCT FROM NEW.memory_scope OR OLD.memory_mode IS DISTINCT FROM NEW.memory_mode THEN
    PERFORM agentsql.sync_agent_grants(NEW, true);
    IF NEW.is_current THEN
      FOR st IN SELECT * FROM agentsql.bundle_drift(NEW.name) LOOP
        RAISE NOTICE 'grant WITH TOOLS of agent % to % no longer matches it (missing: %; extra: %). Run GRANT INVOKE ON AGENT % TO % WITH TOOLS again to refresh it.',
          NEW.name, st.grantee, coalesce(nullif(array_to_string(st.missing, ', '), ''), 'none'), coalesce(nullif(array_to_string(st.extra, ', '), ''), 'none'),
          NEW.name, st.grantee;
      END LOOP;
    END IF;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS agents_after_save ON agentsql.agents;
CREATE TRIGGER agents_after_save AFTER INSERT OR UPDATE ON agentsql.agents FOR EACH ROW EXECUTE FUNCTION agentsql.agents_after_save();

-- policy tests belong to their policy; eval cases to their dataset
CREATE OR REPLACE FUNCTION agentsql.guard_child() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE kind text := TG_ARGV[0]; col text := TG_ARGV[1]; row_ jsonb;
BEGIN
  row_ := to_jsonb(CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END);
  PERFORM agentsql.require(kind, row_->>col, 'ALTER', NULL, row_->>'tenant_id');
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guard_child ON agentsql.policy_tests;
CREATE TRIGGER guard_child BEFORE INSERT OR UPDATE OR DELETE ON agentsql.policy_tests FOR EACH ROW EXECUTE FUNCTION agentsql.guard_child('policy', 'policy_name');
DROP TRIGGER IF EXISTS guard_child ON agentsql.eval_cases;
CREATE TRIGGER guard_child BEFORE INSERT OR UPDATE OR DELETE ON agentsql.eval_cases FOR EACH ROW EXECUTE FUNCTION agentsql.guard_child('dataset', 'dataset');

-- ---------------------------------------------------------------- runs and conversations
-- Whose rights a run of an agent acts with when the agent runs as its owner: the owner, if the agent's
-- current version says RUN AS OWNER and whoever turned that on still holds RUN AS OWNER (an ADMIN does).
-- NULL otherwise. Only a run of the current version gets them: an older version or a candidate, run
-- with agent_version, acts with its caller's rights (its instructions and tools aren't what the
-- RUN AS OWNER decision was made for).
DROP FUNCTION IF EXISTS agentsql.owner_rights(text, text);
CREATE OR REPLACE FUNCTION agentsql.owner_rights(p_tenant text, p_agent text, p_version int) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE o jsonb; own text;
BEGIN
  IF p_tenant IS DISTINCT FROM agentsql.tenant() AND NOT agentsql.trusted() THEN RETURN NULL; END IF;   -- another tenant's, outside AgentSQL's own work
  SELECT a.options INTO o FROM agentsql.agents a WHERE a.tenant_id = p_tenant AND a.name = p_agent AND a.is_current AND a.version = p_version;
  IF o->>'run_as' IS DISTINCT FROM 'owner' THEN RETURN NULL; END IF;
  own := agentsql.object_owner(p_tenant, 'agent', p_agent);
  IF agentsql.enforced(p_tenant)
     AND NOT agentsql.has_privilege(p_tenant, coalesce(o->>'run_as_by', own), 'agent', p_agent, 'RUN AS OWNER') THEN
    RETURN NULL;
  END IF;
  RETURN own;
END $$;

-- A top-level run needs INVOKE on its agent. It acts with its caller's rights, or its agent owner's
-- for RUN AS OWNER agents; a subagent run carries that on, unless its own agent runs as its owner.
CREATE OR REPLACE FUNCTION agentsql.runs_before_insert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE owner_as text; parent agentsql.runs; sess text; own_model text;
BEGIN
  owner_as := agentsql.owner_rights(NEW.tenant_id, NEW.agent_name, NEW.agent_version);
  SELECT a.model INTO own_model FROM agentsql.agents a WHERE a.tenant_id = NEW.tenant_id AND a.name = NEW.agent_name AND a.version = NEW.agent_version;
  IF NEW.model_name IS DISTINCT FROM own_model THEN
    -- a run on another model than its agent's (chosen in chat, or a replay on a new model): the model must
    -- exist, and with security on, whoever starts the run needs USE on it
    PERFORM agentsql.check_model_choice(NEW.model_name, format('to run agent %s on it', NEW.agent_name), NEW.invoker, NEW.tenant_id);
  ELSIF agentsql.enforced(NEW.tenant_id) AND NEW.model_name IS NOT NULL
     AND NOT agentsql.has_privilege(NEW.tenant_id, 'agent:' || NEW.agent_name, 'model', NEW.model_name, 'USE')
     AND NOT agentsql.has_privilege(NEW.tenant_id, coalesce(NEW.invoker, agentsql.principal()), 'model', NEW.model_name, 'USE') THEN
    -- its own model: the agent holds USE on it (granted when it was saved), or its caller does
    PERFORM agentsql.raise('AS450', format('permission denied: neither agent %s nor %s holds USE on model %s', NEW.agent_name, NEW.invoker, NEW.model_name));
  END IF;
  IF NEW.parent_run_id IS NULL THEN
    PERFORM agentsql.require('agent', NEW.agent_name, 'INVOKE', NEW.invoker, NEW.tenant_id);
    sess := agentsql.session_principal(NEW.tenant_id);
    IF sess IS DISTINCT FROM NEW.invoker THEN NEW.invoked_via := sess; END IF;
    IF owner_as IS NOT NULL THEN
      NEW.rights := 'owner'; NEW.acting_as := owner_as;
    ELSE
      NEW.rights := 'caller'; NEW.acting_as := NEW.invoker;
    END IF;
  ELSE
    SELECT * INTO parent FROM agentsql.runs WHERE run_id = NEW.parent_run_id;
    NEW.invoked_via := parent.invoked_via;
    IF owner_as IS NOT NULL THEN
      NEW.rights := 'owner'; NEW.acting_as := owner_as;
    ELSE
      -- below a RUN AS OWNER agent, its owner's grants stand in for the caller's: the subagent's tool
      -- calls need the owner's grants (caller rights, acting as the owner), not just its own
      NEW.rights := 'caller'; NEW.acting_as := coalesce(parent.acting_as, parent.invoker);
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS runs_before_insert ON agentsql.runs;
CREATE TRIGGER runs_before_insert BEFORE INSERT ON agentsql.runs FOR EACH ROW EXECUTE FUNCTION agentsql.runs_before_insert();

CREATE OR REPLACE FUNCTION agentsql.threads_before_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentsql.require('agent', NEW.agent_name, 'INVOKE', NEW.created_by, NEW.tenant_id);
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS threads_before_insert ON agentsql.threads;
CREATE TRIGGER threads_before_insert BEFORE INSERT ON agentsql.threads FOR EACH ROW EXECUTE FUNCTION agentsql.threads_before_insert();

-- Only the person who started a conversation (or someone who may operate the agent) writes in it.
CREATE OR REPLACE FUNCTION agentsql.messages_before_insert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE th agentsql.threads; me text;
BEGIN
  SELECT * INTO th FROM agentsql.threads WHERE thread_id = NEW.thread_id;
  -- a message is in its thread's tenant, and outside AgentSQL's own work it is the caller's, as is
  -- (who wrote it decides whom the run it starts acts for)
  NEW.tenant_id := th.tenant_id;
  IF NOT agentsql.trusted() THEN
    NEW.author := agentsql.principal(); NEW.run_id := NULL; NEW.meta := '{}';
  END IF;
  IF NEW.role <> 'user' OR NOT agentsql.enforced(NEW.tenant_id) THEN RETURN NEW; END IF;
  me := agentsql.principal();
  IF me IS DISTINCT FROM th.created_by THEN
    -- writing in someone else's conversation starts a run that reads it: OPERATE and VIEW TRACE
    PERFORM agentsql.require('agent', th.agent_name, 'OPERATE', me, NEW.tenant_id, false, format('the conversation was started by %s', th.created_by));
    PERFORM agentsql.require('agent', th.agent_name, 'VIEW TRACE', me, NEW.tenant_id, false, format('the conversation was started by %s', th.created_by));
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS messages_before_insert ON agentsql.messages;
CREATE TRIGGER messages_before_insert BEFORE INSERT ON agentsql.messages FOR EACH ROW EXECUTE FUNCTION agentsql.messages_before_insert();

-- Cancelling, replaying or giving feedback on a run: the person who started it, or OPERATE on its agent.
-- p_missing_ok: a run that doesn't exist is not an error (cancel and outcome have always returned nothing then).
CREATE OR REPLACE FUNCTION agentsql.require_run_operator(p_run uuid, p_what text, p_missing_ok boolean DEFAULT false) RETURNS agentsql.runs LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; root agentsql.runs; me text;
BEGIN
  SELECT * INTO r FROM agentsql.runs WHERE run_id = p_run;
  IF r.run_id IS NOT NULL AND agentsql.enforced(r.tenant_id) AND r.tenant_id <> agentsql.tenant() THEN
    r := NULL;   -- another tenant's run is not found from here
  END IF;
  IF r.run_id IS NULL THEN
    IF p_missing_ok THEN RETURN r; END IF;
    PERFORM agentsql.raise('AS101', 'run not found');
  END IF;
  IF NOT agentsql.enforced(r.tenant_id) THEN RETURN r; END IF;
  SELECT * INTO root FROM agentsql.runs WHERE run_id = r.root_run_id;
  me := agentsql.principal();
  IF me IS DISTINCT FROM r.invoker THEN
    PERFORM agentsql.require('agent', root.agent_name, 'OPERATE', me, r.tenant_id, false, format('to %s a run started by %s', p_what, r.invoker));
  END IF;
  RETURN r;
END $$;

-- ---------------------------------------------------------------- reading runs, conversations, memory
-- How much of a run the caller may see: 'trace' (every step, arguments and results), 'summary' (status,
-- cost, timings, the answer and the decisions) or NULL. Subagent runs follow their root run: whoever
-- started the root sees it all; otherwise VIEW TRACE, or VIEW SUMMARY / OPERATE, on the root's agent.
-- Since when an agent (as it now exists) has existed: its principal is made at its first save and
-- removed with its last version. Grants on the agent reach runs and conversations from then on only,
-- not those of an earlier agent of the same name, deleted since (NULL: no record, no limit).
CREATE OR REPLACE FUNCTION agentsql.agent_since(p_tenant text, p_agent text) RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT p.created_at FROM agentsql.principals p WHERE p.tenant_id = p_tenant AND p.name = 'agent:' || p_agent
$$;
-- The same for a policy's approvals (a policy has no principal: its oldest version).
CREATE OR REPLACE FUNCTION agentsql.policy_since(p_tenant text, p_policy text) RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT min(p.created_at) FROM agentsql.policies p WHERE p.tenant_id = p_tenant AND p.name = p_policy
$$;

CREATE OR REPLACE FUNCTION agentsql.run_access(p_run uuid, p_principal text DEFAULT NULL) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE r agentsql.runs; root agentsql.runs; me text;
BEGIN
  SELECT * INTO r FROM agentsql.runs WHERE run_id = p_run;
  IF r.run_id IS NULL THEN RETURN NULL; END IF;
  IF NOT agentsql.enforced(r.tenant_id) THEN RETURN 'trace'; END IF;
  me := agentsql.principal();
  IF p_principal IS NOT NULL AND p_principal IS DISTINCT FROM me THEN
    PERFORM agentsql.require_admin('ask what someone else may see');
    me := p_principal;
  END IF;
  SELECT * INTO root FROM agentsql.runs WHERE run_id = coalesce(r.root_run_id, r.run_id);
  IF me = root.invoker OR agentsql.is_admin(r.tenant_id, me) THEN RETURN 'trace'; END IF;
  IF root.created_at < coalesce(agentsql.agent_since(r.tenant_id, root.agent_name), '-infinity') THEN RETURN NULL; END IF;   -- an earlier agent's
  IF agentsql.has_privilege(r.tenant_id, me, 'agent', root.agent_name, 'VIEW TRACE') THEN RETURN 'trace'; END IF;
  IF agentsql.has_privilege(r.tenant_id, me, 'agent', root.agent_name, 'VIEW SUMMARY')
     OR agentsql.has_privilege(r.tenant_id, me, 'agent', root.agent_name, 'OPERATE') THEN RETURN 'summary'; END IF;
  RETURN NULL;
END $$;

-- Raise AS450 unless the caller may see the run at this level; AS101 for a run that doesn't exist (or
-- belongs to another tenant).
CREATE OR REPLACE FUNCTION agentsql.require_run_access(p_run uuid, p_level text DEFAULT 'summary') RETURNS agentsql.runs LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; root_agent text; got text;
BEGIN
  SELECT * INTO r FROM agentsql.runs WHERE run_id = p_run;
  IF r.run_id IS NULL OR (agentsql.enforced(r.tenant_id) AND r.tenant_id <> agentsql.tenant()) THEN
    PERFORM agentsql.raise('AS101', 'run not found');
  END IF;
  got := agentsql.run_access(p_run);
  IF got IS NULL OR (p_level = 'trace' AND got <> 'trace') THEN
    SELECT x.agent_name INTO root_agent FROM agentsql.runs x WHERE x.run_id = coalesce(r.root_run_id, r.run_id);
    PERFORM agentsql.raise('AS450', format('permission denied: %s needs %s on agent %s to see this run', agentsql.principal(),
      CASE WHEN p_level = 'trace' THEN 'VIEW TRACE' ELSE 'VIEW SUMMARY' END, root_agent));
  END IF;
  RETURN r;
END $$;

-- A conversation: whoever started it, or VIEW TRACE (to read) / OPERATE (to act) on its agent.
CREATE OR REPLACE FUNCTION agentsql.require_thread_access(p_thread uuid, p_priv text DEFAULT 'VIEW TRACE') RETURNS agentsql.threads LANGUAGE plpgsql AS $$
DECLARE th agentsql.threads; me text;
BEGIN
  SELECT * INTO th FROM agentsql.threads WHERE thread_id = p_thread AND tenant_id = agentsql.tenant();
  IF th.thread_id IS NULL THEN PERFORM agentsql.raise('AS101', format('thread %s not found', p_thread)); END IF;
  IF NOT agentsql.enforced(th.tenant_id) THEN RETURN th; END IF;
  me := agentsql.principal();
  IF me IS DISTINCT FROM th.created_by THEN
    -- grants on the agent don't reach a conversation an earlier agent of that name had
    IF th.created_at < coalesce(agentsql.agent_since(th.tenant_id, th.agent_name), '-infinity') AND NOT agentsql.is_admin(th.tenant_id, me) THEN
      PERFORM agentsql.raise('AS450', format('permission denied: the conversation was started by %s, with an earlier agent %s', th.created_by, th.agent_name));
    END IF;
    PERFORM agentsql.require('agent', th.agent_name, p_priv, me, th.tenant_id, false, format('the conversation was started by %s', th.created_by));
  END IF;
  RETURN th;
END $$;

-- A run's status, for whoever may see it (summary level).
CREATE OR REPLACE FUNCTION agentsql.run_status(p_run uuid) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE r agentsql.runs;
BEGIN
  SELECT * INTO r FROM agentsql.runs WHERE run_id = p_run;
  IF r.run_id IS NULL THEN RETURN NULL; END IF;
  IF agentsql.enforced(r.tenant_id) THEN r := agentsql.require_run_access(p_run, 'summary'); END IF;
  RETURN r.status;
END $$;

-- Listening for events: one thread's (as for reading it), or every event in the tenant (ADMIN).
CREATE OR REPLACE FUNCTION agentsql.require_events_access(p_thread uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_thread IS NULL THEN PERFORM agentsql.require_admin('watch every event');
  ELSE PERFORM agentsql.require_thread_access(p_thread, 'VIEW TRACE'); END IF;
END $$;

-- Memory: READ or WRITE on the scope; a run's own agent may use its scope (checked when it was saved).
CREATE OR REPLACE FUNCTION memory.require_scope(p_scope text, p_priv text, p_run uuid DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs;
BEGIN
  IF p_run IS NOT NULL THEN
    PERFORM agentsql.require_unasserted('p_run');
    SELECT * INTO r FROM agentsql.runs WHERE run_id = p_run;
    IF r.run_id IS NOT NULL AND EXISTS (SELECT 1 FROM agentsql.agents a WHERE a.tenant_id = r.tenant_id AND a.name = r.agent_name
                                        AND a.version = r.agent_version AND a.memory_scope = p_scope)
       AND (NOT agentsql.enforced(r.tenant_id) OR agentsql.has_privilege(r.tenant_id, 'agent:' || r.agent_name, 'memory_scope', p_scope, p_priv)) THEN
      RETURN;   -- the run's own agent, which holds the privilege (from its definition)
    END IF;
    IF r.run_id IS NOT NULL AND agentsql.enforced(r.tenant_id) THEN
      PERFORM agentsql.raise('AS450', format('permission denied: agent %s holds no %s on memory scope %s', r.agent_name, p_priv, p_scope));
    END IF;
  END IF;
  PERFORM agentsql.require('memory_scope', p_scope, p_priv, NULL, coalesce(r.tenant_id, agentsql.tenant()));
END $$;

-- Who may see the grants: on an object, its owner, MANAGE or an ADMIN; of a principal, itself or an ADMIN.
CREATE OR REPLACE FUNCTION agentsql.require_grants_view(p_kind text, p_name text, p_principal text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE me text;
BEGIN
  IF NOT agentsql.enforced() THEN RETURN; END IF;
  me := agentsql.principal();
  IF p_principal IS NOT NULL THEN
    IF p_principal <> me AND NOT agentsql.is_admin(agentsql.tenant(), me) THEN
      PERFORM agentsql.raise('AS450', format('permission denied: %s can see only their own grants (an ADMIN sees everyone''s)', me));
    END IF;
  ELSIF p_kind = 'tenant' OR p_name = '*' THEN
    PERFORM agentsql.require_admin('see grants on the whole tenant');
  ELSE
    PERFORM agentsql.require(p_kind, p_name, 'MANAGE', me, NULL, false, 'to see who holds what on it');
  END IF;
END $$;

-- Pending approvals the caller may decide or follow: APPROVE on the policy (APPROVE PLAN for plan
-- sign-off), or sight of the run.
CREATE OR REPLACE FUNCTION agentsql.my_approvals(p_run uuid DEFAULT NULL)
RETURNS TABLE (approval_id uuid, run_id uuid, step_id uuid, policy_name text, approver_role text, request jsonb, expires_at timestamptz,
               created_at timestamptz, can_decide boolean) LANGUAGE plpgsql STABLE AS $$
DECLARE me text := agentsql.principal(); t text := agentsql.tenant();
BEGIN
  RETURN QUERY
  SELECT a.approval_id, a.run_id, a.step_id, a.policy_name, a.approver_role,
         -- the request in full with sight of the run's trace; otherwise what a decider needs (the tool,
         -- the policy's message), plus the call's arguments to someone who may see the run at all. A
         -- policy on one's own tool or skill doesn't open other people's runs to its author.
         CASE WHEN agentsql.run_access(a.run_id, me) = 'trace' THEN a.request
              WHEN x.decide AND agentsql.run_access(a.run_id, me) IS NOT NULL THEN a.request - 'input' - 'output' - 'answer'
              WHEN x.decide THEN a.request - 'input' - 'output' - 'answer' - 'args' END,
         a.expires_at, a.created_at, x.decide
  FROM agentsql.approvals a JOIN agentsql.runs r ON r.run_id = a.run_id
  CROSS JOIN LATERAL (SELECT CASE WHEN a.policy_name = 'plan_approval'
                                  THEN agentsql.has_privilege(t, me, 'agent', r.agent_name, 'APPROVE PLAN')
                                  WHEN a.policy_name = 'tool_draft' THEN agentsql.is_admin(t, me)
                                  ELSE agentsql.has_privilege(t, me, 'policy', a.policy_name, 'APPROVE')
                                       AND a.created_at >= coalesce(agentsql.policy_since(t, a.policy_name), '-infinity') END AS decide) x
  WHERE a.status = 'pending' AND r.tenant_id = t AND (p_run IS NULL OR a.run_id = p_run)
    AND (x.decide OR agentsql.run_access(a.run_id, me) IS NOT NULL)
  ORDER BY a.created_at;
END $$;

-- Steering a run that acts with someone's rights (answering its questions, adding to it while it runs):
-- only that someone, the root run's starter, or an ADMIN.
CREATE OR REPLACE FUNCTION agentsql.require_run_starter(p_run uuid, p_what text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE r agentsql.runs; root agentsql.runs; me text;
BEGIN
  SELECT * INTO r FROM agentsql.runs WHERE run_id = p_run;
  IF r.run_id IS NULL OR NOT agentsql.enforced(r.tenant_id) THEN RETURN; END IF;
  IF r.tenant_id <> agentsql.tenant() THEN PERFORM agentsql.raise('AS101', 'run not found'); END IF;
  SELECT * INTO root FROM agentsql.runs WHERE run_id = coalesce(r.root_run_id, r.run_id);
  me := agentsql.principal();
  IF me IS DISTINCT FROM root.invoker AND NOT agentsql.is_admin(r.tenant_id, me) THEN
    PERFORM agentsql.raise('AS450', format('permission denied: the run was started by %s, and acts with their rights; only they can %s', root.invoker, p_what));
  END IF;
END $$;

-- ---------------------------------------------------------------- the step gate
-- Tool calls, subagents and skills need the agent's grant and, unless it runs as its owner, the
-- caller's too. NULL when allowed; otherwise why not, for the step's policy_result.
CREATE OR REPLACE FUNCTION agentsql.gate_privilege_error(r agentsql.runs, s agentsql.steps) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE t text := r.tenant_id; ag text := 'agent:' || r.agent_name; caller text := coalesce(r.acting_as, r.invoker);
        target text; skill text; via_skill boolean;
BEGIN
  IF NOT agentsql.enforced(t) OR s.kind NOT IN ('tool', 'subagent') THEN RETURN NULL; END IF;
  -- map_agent adds no rights: each of its items is a call of the agent tool, checked on its own
  IF s.tool_name IN ('update_plan', 'ask_user', 'read_skill_file', 'search_tools', 'search_feed', 'map_agent', 'prove', 'propose_rule') THEN RETURN NULL; END IF;
  -- owner rights hold only while they would still be given: if RUN AS OWNER was turned off or its
  -- grant revoked since the run (or the owner run above it) started, the run falls back to its caller's
  IF caller IS DISTINCT FROM r.invoker AND NOT EXISTS (
       WITH RECURSIVE up AS (SELECT x.run_id, x.parent_run_id, x.agent_name, x.agent_version, x.rights, x.acting_as FROM agentsql.runs x WHERE x.run_id = r.run_id
                             UNION ALL
                             SELECT x.run_id, x.parent_run_id, x.agent_name, x.agent_version, x.rights, x.acting_as FROM agentsql.runs x JOIN up ON x.run_id = up.parent_run_id)
       SELECT 1 FROM up WHERE up.rights = 'owner' AND up.acting_as = caller AND agentsql.owner_rights(t, up.agent_name, up.agent_version) = caller) THEN
    r.rights := 'caller'; caller := r.invoker;
  END IF;
  IF s.tool_name = 'build_tool' THEN   -- creating a code tool: the agent may, and the caller when the run acts with theirs
    IF NOT agentsql.has_privilege(t, ag, 'tenant', '*', 'CREATE TOOL:code') THEN
      RETURN format('agent %s lacks CREATE TOOL:code, which building a tool needs', r.agent_name);
    END IF;
    IF r.rights = 'caller' AND NOT agentsql.has_privilege(t, caller, 'tenant', '*', 'CREATE TOOL:code') THEN
      RETURN format('%s, who started this run, lacks CREATE TOOL:code (runs act with the caller''s rights)', caller);
    END IF;
    RETURN NULL;
  END IF;
  IF s.tool_name IN ('write_skill', 'create_agent') THEN   -- making a skill or an agent, as for build_tool
    IF NOT agentsql.has_privilege(t, ag, 'tenant', '*', CASE s.tool_name WHEN 'write_skill' THEN 'CREATE SKILL' ELSE 'CREATE AGENT' END) THEN
      RETURN format('agent %s lacks %s, which %s needs', r.agent_name, CASE s.tool_name WHEN 'write_skill' THEN 'CREATE SKILL' ELSE 'CREATE AGENT' END, s.tool_name);
    END IF;
    IF r.rights = 'caller' AND NOT agentsql.has_privilege(t, caller, 'tenant', '*', CASE s.tool_name WHEN 'write_skill' THEN 'CREATE SKILL' ELSE 'CREATE AGENT' END) THEN
      RETURN format('%s, who started this run, lacks %s (runs act with the caller''s rights)', caller, CASE s.tool_name WHEN 'write_skill' THEN 'CREATE SKILL' ELSE 'CREATE AGENT' END);
    END IF;
    RETURN NULL;
  END IF;
  IF s.tool_name IN ('define_entity', 'define_action', 'define_surface', 'define_automation', 'define_connector', 'define_app') THEN   -- parts of an app: as for build_tool
    target := CASE s.tool_name WHEN 'define_entity' THEN 'CREATE ENTITY' WHEN 'define_surface' THEN 'CREATE SURFACE' WHEN 'define_app' THEN 'CREATE APP'
                               WHEN 'define_connector' THEN 'CREATE TOOL:http' ELSE 'CREATE TOOL:entity' END;
    IF NOT agentsql.has_privilege(t, ag, 'tenant', '*', target) THEN
      RETURN format('agent %s lacks %s, which %s needs', r.agent_name, target, s.tool_name);
    END IF;
    IF r.rights = 'caller' AND NOT agentsql.has_privilege(t, caller, 'tenant', '*', target) THEN
      RETURN format('%s, who started this run, lacks %s (runs act with the caller''s rights)', caller, target);
    END IF;
    -- an action works on its entity's rows: the agent needs READ or WRITE on the entity
    IF s.tool_name = 'define_action' AND s.args->>'entity' IS NOT NULL
       AND NOT agentsql.has_privilege(t, ag, 'entity', s.args->>'entity', CASE WHEN lower(s.args->>'op') IN ('get', 'list') THEN 'READ' ELSE 'WRITE' END) THEN
      RETURN format('agent %s lacks %s on entity %s', r.agent_name, CASE WHEN lower(s.args->>'op') IN ('get', 'list') THEN 'READ' ELSE 'WRITE' END, s.args->>'entity');
    END IF;
    RETURN NULL;
  END IF;
  -- reading an app's source to change it: exec_read_app checks the person may see the app
  IF s.tool_name = 'read_app' THEN RETURN NULL; END IF;
  IF s.tool_name = 'load_skill' THEN
    skill := s.args->>'name';
    -- a skill an agent wrote unlocks only tools agents built, which any agent may use: in the feed for all
    IF agentsql.agent_written_skill(t, skill) THEN RETURN NULL; END IF;
    IF NOT agentsql.has_privilege(t, ag, 'skill', skill, 'USE') THEN
      RETURN format('agent %s lacks USE on skill %s', r.agent_name, skill);
    END IF;
    IF r.rights = 'caller' AND NOT agentsql.has_privilege(t, caller, 'skill', skill, 'USE') THEN
      RETURN format('%s, who started this run, lacks USE on skill %s (runs act with the caller''s rights)', caller, skill);
    END IF;
    RETURN NULL;
  END IF;
  -- a direct agent (surfaces, R__15) holds nothing of its own: the call is its caller's, who needs EXECUTE
  -- on the tool as if they had called it themselves; never with owner rights
  IF EXISTS (SELECT 1 FROM agentsql.agents x WHERE x.tenant_id = t AND x.name = r.agent_name AND x.version = r.agent_version
             AND coalesce((x.options->>'direct')::boolean, false)) THEN
    IF r.rights <> 'caller' THEN RETURN format('agent %s is direct: it runs only with its caller''s rights', r.agent_name); END IF;
    IF NOT agentsql.has_privilege(t, caller, 'tool', s.tool_name, 'EXECUTE') THEN
      RETURN format('%s lacks EXECUTE on tool %s', caller, s.tool_name);
    END IF;
    RETURN NULL;
  END IF;
  -- the agent's own grant: from its definition, its skills' tools included (backed by grants, so
  -- revokes and deletions reach them). A sandboxed code tool an agent built is in the feed for every
  -- agent (building took CREATE TOOL:code; it reaches nothing).
  IF NOT agentsql.has_privilege(t, ag, 'tool', s.tool_name, 'EXECUTE')
     AND NOT (s.tool_name = ANY (agentsql.agent_built_tools(t, (SELECT x FROM agentsql.agents x WHERE x.tenant_id = t
                                   AND x.name = r.agent_name AND x.version = r.agent_version))))
     -- a connected service's tools: whoever connected it (and could create tools) shared it with the agent (R__20)
     AND NOT (s.tool_name = ANY (agentsql.connection_tools(t, r.agent_name))) THEN
    RETURN format('agent %s lacks EXECUTE on tool %s', r.agent_name, s.tool_name);
  END IF;
  -- a sandboxed code tool an agent built reaches nothing the caller could be kept from (no network,
  -- no files, no database)
  IF r.rights = 'caller' AND NOT agentsql.has_privilege(t, caller, 'tool', s.tool_name, 'EXECUTE')
     AND NOT EXISTS (SELECT 1 FROM agentsql.tools x WHERE x.tenant_id = t AND x.name = s.tool_name AND x.is_current
                       AND x.kind IN ('code', 'agent') AND x.built_by_agent IS NOT NULL) THEN   -- an agent's: INVOKE below
    RETURN format('%s, who started this run, lacks EXECUTE on tool %s (runs act with the caller''s rights)', caller, s.tool_name);
  END IF;
  IF s.kind = 'subagent' THEN
    SELECT x.target->>'agent' INTO target FROM agentsql.tools x WHERE x.tenant_id = t AND x.name = s.tool_name AND x.is_current;
    IF target IS NOT NULL AND NOT agentsql.has_privilege(t, ag, 'agent', target, 'INVOKE') THEN
      RETURN format('agent %s lacks INVOKE on agent %s', r.agent_name, target);
    END IF;
    IF target IS NOT NULL AND r.rights = 'caller' AND NOT agentsql.has_privilege(t, caller, 'agent', target, 'INVOKE') THEN
      RETURN format('%s, who started this run, lacks INVOKE on agent %s', caller, target);
    END IF;
  END IF;
  RETURN NULL;
END $$;

-- Just before the executor runs an allowed step (and before each retry): is it still allowed? A revoke
-- between the gate and the call, or a new version of the tool, stops it. NULL when it may run.
CREATE OR REPLACE FUNCTION agentsql.exec_recheck_step(p_step uuid, executor text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE s agentsql.steps; r agentsql.runs; cur int;
BEGIN
  PERFORM agentsql.require_unasserted('exec_recheck_step');   -- executor-only
  SELECT * INTO s FROM agentsql.steps WHERE step_id = p_step;
  r := agentsql.fence(s.run_id, executor);
  IF s.kind IN ('tool', 'subagent') AND s.tool_name NOT IN ('update_plan', 'ask_user', 'load_skill', 'read_skill_file', 'search_tools', 'search_feed', 'build_tool', 'write_skill', 'create_agent', 'define_entity', 'define_action', 'define_surface', 'define_automation', 'define_connector', 'define_app', 'read_app', 'map_agent', 'prove', 'propose_rule') THEN
    SELECT x.version INTO cur FROM agentsql.tools x WHERE x.tenant_id = r.tenant_id AND x.name = s.tool_name AND x.is_current;
    IF cur IS DISTINCT FROM s.tool_version THEN
      RETURN format('tool %s changed since this call was checked (version %s, now %s)', s.tool_name, s.tool_version, coalesce(cur::text, 'none'));
    END IF;
  END IF;
  RETURN agentsql.gate_privilege_error(r, s);
END $$;

-- ---------------------------------------------------------------- turning enforcement on
-- 'enforced': the caller becomes the tenant's ADMIN; objects without an owner get the caller; every
-- current agent gets its own grants from its definition. 'open': only an ADMIN can switch back.
CREATE OR REPLACE FUNCTION agentsql.set_security_mode(mode text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE t text := agentsql.tenant(); me text; a agentsql.agents; n int := 0;
BEGIN
  IF mode NOT IN ('open', 'enforced') THEN PERFORM agentsql.raise('AS100', 'mode must be open or enforced'); END IF;
  me := agentsql.principal();
  IF agentsql.enforced(t) AND NOT agentsql.is_admin(t, me) THEN
    PERFORM agentsql.raise('AS450', format('permission denied: %s needs ADMIN to change the security mode', me));
  END IF;
  IF mode = 'enforced' AND NOT agentsql.enforced(t) THEN
    INSERT INTO agentsql.principals (tenant_id, name, kind, pg_role, created_by)
    VALUES (t, me, 'user', CASE WHEN me = current_user::text THEN current_user::text END, me)
    ON CONFLICT DO NOTHING;
    INSERT INTO agentsql.grants (tenant_id, object_kind, object_name, privilege, grantee, grant_option, granted_by)
    VALUES (t, 'tenant', '*', 'ADMIN', me, true, me) ON CONFLICT DO NOTHING;
    PERFORM set_config('agentsql.owner_change', 'on', true);
    UPDATE agentsql.agents SET owner = me WHERE tenant_id = t AND owner IS NULL;
    UPDATE agentsql.tools SET owner = me WHERE tenant_id = t AND owner IS NULL;
    UPDATE agentsql.skills SET owner = me WHERE tenant_id = t AND owner IS NULL;
    UPDATE agentsql.policies SET owner = me WHERE tenant_id = t AND owner IS NULL;
    UPDATE agentsql.models SET owner = me WHERE tenant_id = t AND owner IS NULL;
    UPDATE memory.scopes SET owner = me WHERE tenant_id = t AND owner IS NULL;
    UPDATE agentsql.evals SET owner = me WHERE tenant_id = t AND owner IS NULL;
    UPDATE agentsql.eval_datasets SET owner = me WHERE tenant_id = t AND owner IS NULL;
    UPDATE agentsql.scorers SET owner = me WHERE tenant_id = t AND owner IS NULL;
    PERFORM set_config('agentsql.owner_change', '', true);
    FOR a IN SELECT * FROM agentsql.agents WHERE tenant_id = t AND is_current LOOP
      PERFORM agentsql.sync_agent_grants(a, false);
      n := n + 1;
    END LOOP;
  END IF;
  INSERT INTO agentsql.security (tenant_id, mode, changed_by) VALUES (t, mode, me)
  ON CONFLICT (tenant_id) DO UPDATE SET mode = EXCLUDED.mode, changed_by = EXCLUDED.changed_by, changed_at = clock_timestamp();
  INSERT INTO agentsql.grant_log (tenant_id, action, actor, detail) VALUES (t, 'set_security_mode', agentsql.principal(), jsonb_build_object('mode', mode, 'agents_synced', n));
  RETURN jsonb_build_object('tenant', t, 'mode', mode, 'admin', me, 'agents_synced', n);
END $$;

-- ---------------------------------------------------------------- looking
-- What a principal can do: its own grants, PUBLIC's and its groups'; plus what it owns.
CREATE OR REPLACE FUNCTION agentsql.show_grants_for(p_principal text)
RETURNS TABLE (object_kind text, object_name text, privilege text, grant_option boolean, through text, granted_by text, via text)
LANGUAGE plpgsql STABLE AS $$
BEGIN
  PERFORM agentsql.require_grants_view(NULL, NULL, p_principal);
  RETURN QUERY
  SELECT g.object_kind, g.object_name, g.privilege, g.grant_option,
         CASE WHEN g.grantee = p_principal THEN 'directly' WHEN g.grantee = 'PUBLIC' THEN 'PUBLIC' ELSE 'group ' || g.grantee END,
         g.granted_by, g.via
  FROM agentsql.grants g
  WHERE g.tenant_id = agentsql.tenant()
    AND g.grantee = ANY (ARRAY[p_principal, 'PUBLIC'] || agentsql.principal_groups(agentsql.tenant(), p_principal))
  UNION ALL
  SELECT o.kind, o.name, 'OWNER', true, 'owner', NULL, 'owner' FROM (
    SELECT 'agent' kind, name, owner FROM agentsql.agents WHERE tenant_id = agentsql.tenant() AND is_current
    UNION SELECT 'tool', name, owner FROM agentsql.tools WHERE tenant_id = agentsql.tenant() AND is_current
    UNION SELECT 'skill', name, owner FROM agentsql.skills WHERE tenant_id = agentsql.tenant() AND is_current
    UNION SELECT 'policy', name, owner FROM agentsql.policies WHERE tenant_id = agentsql.tenant() AND is_current
    UNION SELECT 'model', name, owner FROM agentsql.models WHERE tenant_id = agentsql.tenant()
    UNION SELECT 'memory_scope', name, owner FROM memory.scopes WHERE tenant_id = agentsql.tenant()
  ) o WHERE o.owner = ANY (ARRAY[p_principal] || agentsql.principal_groups(agentsql.tenant(), p_principal))
  ORDER BY 1, 2, 3;
END $$;

-- Who holds privileges on an object.

-- Who holds privileges on an object (owner, MANAGE or ADMIN may look).
CREATE OR REPLACE FUNCTION agentsql.show_grants_on(p_kind text, p_name text)
RETURNS TABLE (grantee text, privilege text, grant_option boolean, granted_by text, via text, bundle_id uuid, created_at timestamptz)
LANGUAGE plpgsql STABLE AS $$
BEGIN
  PERFORM agentsql.require_grants_view(p_kind, p_name, NULL);
  RETURN QUERY
  SELECT g.grantee, g.privilege, g.grant_option, g.granted_by, g.via, g.bundle_id, g.created_at
  FROM agentsql.grants g
  WHERE g.tenant_id = agentsql.tenant() AND g.object_kind = p_kind AND g.object_name IN (p_name, '*')
  UNION ALL
  SELECT agentsql.object_owner(agentsql.tenant(), p_kind, p_name), 'OWNER', true, NULL::text, 'owner', NULL::uuid, NULL::timestamptz
  WHERE agentsql.object_owner(agentsql.tenant(), p_kind, p_name) IS NOT NULL
  ORDER BY 2, 1;
END $$;

-- Of these tools, the ones this run may call, by the same privilege check the gate makes (the agent's
-- grants and, for runs with the caller's rights, the caller's). Tool search uses it, so it never
-- shows the model a tool the gate would refuse. Executor-only.
CREATE OR REPLACE FUNCTION agentsql.exec_usable_tools(p_run uuid, executor text, p_names text[]) RETURNS text[] LANGUAGE plpgsql STABLE AS $$
DECLARE r agentsql.runs;
BEGIN
  PERFORM agentsql.require_unasserted('exec_usable_tools');
  SELECT * INTO r FROM agentsql.runs WHERE run_id = p_run;
  IF r.run_id IS NULL OR NOT agentsql.enforced(r.tenant_id) THEN RETURN p_names; END IF;
  RETURN ARRAY(
    SELECT n FROM unnest(p_names) n
    WHERE agentsql.gate_privilege_error(r, jsonb_populate_record(NULL::agentsql.steps,
            jsonb_build_object('run_id', r.run_id, 'kind', CASE WHEN EXISTS (SELECT 1 FROM agentsql.tools t WHERE t.tenant_id = r.tenant_id
                                 AND t.name = n AND t.is_current AND t.kind = 'agent') THEN 'subagent' ELSE 'tool' END,
                               'tool_name', n, 'args', '{}'::jsonb))) IS NULL);
END $$;
