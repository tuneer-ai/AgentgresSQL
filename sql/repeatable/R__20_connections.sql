-- Connections (V0024): the tools of a connected service, for the agents it's shared with (all, unless it names some).
-- Connecting registers each of the service's tools as an MCP tool; they are offered to those agents and the gate
-- lets them through like the agent's own tools. Who may connect a service: whoever may create tools.

-- Defined here because connection_tools (below) uses model_visible; apps (R__23) use both.
-- What an app's direct run may call: tools bound to an entity, connectors, and a connected service's tools that
-- connecting created (not tools that only name the connection's server).
CREATE OR REPLACE FUNCTION agentsql.app_callable(t agentsql.tools) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT t.entity IS NOT NULL OR coalesce(t.app, false) OR (t.kind = 'mcp' AND EXISTS (
    SELECT 1 FROM agentsql.connections c WHERE c.tenant_id = t.tenant_id AND c.name = t.target->>'server'
      AND t.name = ANY (c.tools) AND t.owner IS NOT DISTINCT FROM c.created_by))
$$;

-- Tools a server marks for its interface only (visibility ["app"]) are never offered to models.
CREATE OR REPLACE FUNCTION agentsql.model_visible(t agentsql.tools) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT NOT (coalesce(t.ui ? 'visibility', false) AND jsonb_typeof(t.ui->'visibility') = 'array' AND NOT (t.ui->'visibility') ? 'model')
$$;

-- Only what its maker could share anyway: a connection gives agents the MCP tools that target it and are owned by
-- whoever made the connection (connecting created them). A row can't name someone else's tool, or a server from
-- the executor's --mcp file whose tools others defined.
-- The agents that ship with Agentgres and work for whoever asks: Pingu, and app_builder, which builds apps over
-- connections for it. Sharing a connection with chosen agents never leaves them out.
CREATE OR REPLACE FUNCTION agentsql.keeps_every_connection(p_agent text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT p_agent IN ('super_agent', 'app_builder')
$$;

CREATE OR REPLACE FUNCTION agentsql.connection_tools(p_tenant text, p_agent text) RETURNS text[] LANGUAGE sql STABLE AS $$
  SELECT coalesce(array_agg(DISTINCT t.name ORDER BY t.name), '{}')
  FROM agentsql.connections c JOIN agentsql.tools t ON t.tenant_id = c.tenant_id AND t.name = ANY (c.tools) AND t.is_current
       AND t.kind = 'mcp' AND t.target->>'server' = c.name AND t.owner IS NOT DISTINCT FROM c.created_by
       AND agentsql.model_visible(t)   -- a tool for the server's interface only is not offered to models (R__23)
  WHERE c.tenant_id = p_tenant AND c.status = 'connected' AND (c.agents IS NULL OR p_agent = ANY (c.agents) OR agentsql.keeps_every_connection(p_agent))
$$;

-- Who may connect, change or remove a service (in an enforced tenant): connecting needs CREATE TOOL, and the row
-- records who did it, whatever it says; changing or removing it is for that person or an ADMIN. The executor
-- (not acting as anyone) saves refreshed tokens.
CREATE OR REPLACE FUNCTION agentsql.guard_connection() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t text := coalesce(NEW.tenant_id, OLD.tenant_id); me text;
BEGIN
  -- Pingu (super_agent) and app_builder have every connection: sharing with chosen agents adds to them, never leaves them out
  IF TG_OP <> 'DELETE' AND NEW.agents IS NOT NULL AND NOT (NEW.agents @> ARRAY['super_agent', 'app_builder']) THEN
    NEW.agents := ARRAY['super_agent', 'app_builder'] || array(SELECT x FROM unnest(NEW.agents) x WHERE NOT agentsql.keeps_every_connection(x));
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.created_by := agentsql.principal();
    PERFORM agentsql.require('tenant', '*', 'CREATE TOOL:mcp', NULL, t, false, format('to connect %s', NEW.name));
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN NEW.created_by := OLD.created_by; END IF;
  IF agentsql.enforced(t) AND coalesce(current_setting('agentsql.principal', true), '') <> '' THEN
    me := agentsql.principal();
    IF me IS DISTINCT FROM OLD.created_by AND NOT agentsql.is_admin(t, me) THEN
      PERFORM agentsql.raise('AS450', format('permission denied: connection %s is %s''s (or an ADMIN''s) to change', OLD.name, OLD.created_by));
    END IF;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
DROP TRIGGER IF EXISTS guard_connection ON agentsql.connections;
CREATE TRIGGER guard_connection BEFORE INSERT OR UPDATE OR DELETE ON agentsql.connections FOR EACH ROW EXECUTE FUNCTION agentsql.guard_connection();

-- ---------------------------------------------------------------- native statements (CREATE CONNECTION …)
-- Reaching a service needs the network and the key that encrypts its credentials, neither of which the
-- database has: CREATE and REFRESH CONNECTION record a request on the connection, and Studio or an executor
-- does it (src/connections.ts ConnectionWorker), as the person who asked. A sign-in link appears on the
-- connection (SHOW CONNECTIONS) a moment later.

-- CREATE CONNECTION name FROM CATALOG [entry] | URL '…' [WITH (token = 'env:NAME', auth = oauth|token|none, header, transport, title)]
CREATE OR REPLACE FUNCTION agentsql.create_connection(p_name text, p_connector text, p_url text, p_options jsonb DEFAULT '{}')
RETURNS TABLE (name text, status text, note text) LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE o jsonb := coalesce(p_options, '{}'); cat agentsql.connector_catalog; bad text; v_auth text; v_url text; v_title text;
BEGIN
  IF p_name IS NULL OR p_name !~ '^[a-z][a-z0-9_]{0,31}$' THEN
    PERFORM agentsql.raise('AS105', format('"%s" is not a connection name: lowercase letters, digits and _, starting with a letter, up to 32', coalesce(p_name, '')));
  END IF;
  SELECT string_agg(k, ', ' ORDER BY k) INTO bad FROM jsonb_object_keys(o) k WHERE k <> ALL (ARRAY['token', 'auth', 'header', 'transport', 'title']);
  IF bad IS NOT NULL THEN PERFORM agentsql.raise('AS105', format('unknown connection option(s): %s. Valid: token, auth, header, transport, title', bad)); END IF;
  IF p_connector IS NOT NULL THEN
    SELECT * INTO cat FROM agentsql.connector_catalog c WHERE c.id = p_connector;
    IF cat.id IS NULL THEN
      PERFORM agentsql.raise('AS101', format('no "%s" in the connector catalog (SELECT id, title FROM agentsql.connector_catalog), or give its URL: CREATE CONNECTION %s URL ''https://…''', p_connector, p_name));
    END IF;
  END IF;
  v_url := coalesce(p_url, cat.url);
  IF v_url IS NULL OR NOT (v_url ~ '^https://' OR v_url ~ '^http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?/') THEN
    PERFORM agentsql.raise('AS105', 'an MCP server URL is required: https://… (plain http only on this machine)');
  END IF;
  -- a token comes from the environment of whatever makes the connection: a token typed into SQL would sit in
  -- the client's history and the server's logs
  IF o ? 'token' AND o->>'token' !~ '^env:[A-Za-z_][A-Za-z0-9_]*$' THEN
    PERFORM agentsql.raise('AS105', 'give the token as env:NAME (an environment variable where Studio or the executor runs), not the token itself: it would be kept in SQL history and logs');
  END IF;
  v_auth := coalesce(o->>'auth', CASE WHEN cat.auth = 'oauth_or_token' THEN CASE WHEN o ? 'token' THEN 'token' ELSE 'oauth' END ELSE cat.auth END,
                     CASE WHEN o ? 'token' THEN 'token' ELSE 'oauth' END);
  IF v_auth NOT IN ('oauth', 'token', 'none') THEN PERFORM agentsql.raise('AS105', format('auth is oauth, token or none (not %s)', v_auth)); END IF;
  IF v_auth = 'token' AND NOT o ? 'token' THEN
    PERFORM agentsql.raise('AS105', format('%s needs a token: WITH (token = ''env:NAME'')', coalesce(cat.title, p_name)));
  END IF;
  v_title := coalesce(o->>'title', cat.title, p_name);
  INSERT INTO agentsql.connections AS c (name, connector, title, url, transport, auth, header, status, error, request, sign_in, oauth_state)
  VALUES (p_name, cat.id, v_title, v_url, coalesce(o->>'transport', 'auto'), v_auth, coalesce(o->>'header', cat.header), 'pending', NULL,
          jsonb_strip_nulls(jsonb_build_object('op', 'connect', 'token_ref', o->>'token')), NULL, NULL)
  ON CONFLICT (tenant_id, name) DO UPDATE SET title = EXCLUDED.title, url = EXCLUDED.url, transport = EXCLUDED.transport, auth = EXCLUDED.auth,
    header = EXCLUDED.header, status = 'pending', error = NULL, request = EXCLUDED.request, sign_in = NULL, oauth_state = NULL, updated_at = now()
  WHERE c.connector IS NOT DISTINCT FROM EXCLUDED.connector;
  IF NOT FOUND THEN PERFORM agentsql.raise('AS105', format('a connection named %s already exists for something else: choose another name', p_name)); END IF;
  RETURN QUERY SELECT p_name, 'pending'::text, CASE WHEN v_auth = 'oauth'
    THEN 'Studio or an executor prepares the sign-in: SHOW CONNECTIONS shows the link in a moment. Open it, approve, and the connection goes live.'
    ELSE 'Studio or an executor connects it in a moment: SHOW CONNECTIONS shows it connected, with its tools.' END;
END $$;

-- REFRESH CONNECTION name: list the service's tools again (new ones added, removed ones no longer offered)
CREATE OR REPLACE FUNCTION agentsql.refresh_connection(p_name text) RETURNS TABLE (name text, status text, note text) LANGUAGE plpgsql AS $$
#variable_conflict use_column
BEGIN
  UPDATE agentsql.connections c SET request = '{"op": "refresh"}', updated_at = now() WHERE c.tenant_id = agentsql.tenant() AND c.name = p_name;
  IF NOT FOUND THEN PERFORM agentsql.raise('AS101', format('no connection %s', p_name)); END IF;
  RETURN QUERY SELECT p_name, 'refreshing'::text, 'Studio or an executor lists its tools again in a moment: SHOW CONNECTION ' || p_name || ' shows them.'::text;
END $$;

-- ALTER CONNECTION name SHARE WITH (agents) | ALL AGENTS: NULL is every agent; Pingu (super_agent) is always included
CREATE OR REPLACE FUNCTION agentsql.share_connection(p_name text, p_agents text[]) RETURNS text[] LANGUAGE plpgsql AS $$
DECLARE r text[];
BEGIN
  UPDATE agentsql.connections c SET agents = nullif(p_agents, '{}'), updated_at = now() WHERE c.tenant_id = agentsql.tenant() AND c.name = p_name
  RETURNING c.agents INTO r;
  IF NOT FOUND THEN PERFORM agentsql.raise('AS101', format('no connection %s', p_name)); END IF;
  RETURN r;
END $$;

-- DROP CONNECTION [IF EXISTS] name: its tools stop being offered, its credentials are deleted
CREATE OR REPLACE FUNCTION agentsql.drop_connection(p_name text, p_if_exists boolean DEFAULT false) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE c agentsql.connections;
BEGIN
  SELECT * INTO c FROM agentsql.connections x WHERE x.tenant_id = agentsql.tenant() AND x.name = p_name;
  IF c.name IS NULL THEN
    IF p_if_exists THEN RETURN false; END IF;
    PERFORM agentsql.raise('AS101', format('no connection %s', p_name));
  END IF;
  DELETE FROM agentsql.connections x WHERE x.tenant_id = c.tenant_id AND x.name = p_name;   -- the guard checks who may
  -- its own views go with it
  DELETE FROM agentsql.app_state s WHERE s.tenant_id = c.tenant_id
     AND s.app IN (SELECT a.name FROM agentsql.apps a WHERE a.tenant_id = c.tenant_id AND a.kind = 'vendor' AND a.connection = p_name);
  DELETE FROM agentsql.apps a WHERE a.tenant_id = c.tenant_id AND a.kind = 'vendor' AND a.connection = p_name;
  UPDATE agentsql.tools t SET is_current = false WHERE t.tenant_id = c.tenant_id AND t.name = ANY (c.tools) AND t.kind = 'mcp' AND t.is_current;
  RETURN true;
END $$;

-- SHOW CONNECTIONS
CREATE OR REPLACE FUNCTION agentsql.show_connections() RETURNS TABLE (name text, title text, status text, auth text, tools int, shared_with text, sign_in text, error text)
LANGUAGE sql STABLE AS $$
  SELECT c.name, c.title, CASE WHEN c.request IS NOT NULL AND c.status <> 'error' THEN c.request->>'op' || 'ing' ELSE c.status END, c.auth,
         cardinality(c.tools), coalesce(array_to_string(c.agents, ', '), 'all agents'), c.sign_in, c.error
  FROM agentsql.connections c WHERE c.tenant_id = agentsql.tenant() ORDER BY c.name
$$;

-- SHOW CONNECTION name: its tools
CREATE OR REPLACE FUNCTION agentsql.show_connection(p_name text) RETURNS TABLE (tool text, does text, description text) LANGUAGE plpgsql STABLE AS $$
#variable_conflict use_column
BEGIN
  IF NOT EXISTS (SELECT 1 FROM agentsql.connections c WHERE c.tenant_id = agentsql.tenant() AND c.name = p_name) THEN
    PERFORM agentsql.raise('AS101', format('no connection %s', p_name));
  END IF;
  RETURN QUERY SELECT t.name, CASE WHEN t.side_effect = 'read' THEN 'reads' ELSE 'changes things' END, t.description
    FROM agentsql.connections c JOIN agentsql.tools t ON t.tenant_id = c.tenant_id AND t.name = ANY (c.tools) AND t.is_current
    WHERE c.tenant_id = agentsql.tenant() AND c.name = p_name ORDER BY t.name;
END $$;
