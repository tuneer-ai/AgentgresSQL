-- Connections (V0024): the tools of a connected service, for the agents it's shared with (all, unless it names some).
-- Connecting registers each of the service's tools as an MCP tool; they are offered to those agents and the gate
-- lets them through like the agent's own tools. Who may connect a service: whoever may create tools.

-- Only what its maker could share anyway: a connection gives agents the MCP tools that target it and are owned by
-- whoever made the connection (connecting created them). A row can't name someone else's tool, or a server from
-- the executor's --mcp file whose tools others defined.
CREATE OR REPLACE FUNCTION agentsql.connection_tools(p_tenant text, p_agent text) RETURNS text[] LANGUAGE sql STABLE AS $$
  SELECT coalesce(array_agg(DISTINCT t.name ORDER BY t.name), '{}')
  FROM agentsql.connections c JOIN agentsql.tools t ON t.tenant_id = c.tenant_id AND t.name = ANY (c.tools) AND t.is_current
       AND t.kind = 'mcp' AND t.target->>'server' = c.name AND t.owner IS NOT DISTINCT FROM c.created_by
  WHERE c.tenant_id = p_tenant AND c.status = 'connected' AND (c.agents IS NULL OR p_agent = ANY (c.agents))
$$;

-- Who may connect, change or remove a service (in an enforced tenant): connecting needs CREATE TOOL, and the row
-- records who did it, whatever it says; changing or removing it is for that person or an ADMIN. The executor
-- (not acting as anyone) saves refreshed tokens.
CREATE OR REPLACE FUNCTION agentsql.guard_connection() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t text := coalesce(NEW.tenant_id, OLD.tenant_id); me text;
BEGIN
  -- Pingu (super_agent) has every connection: sharing with chosen agents adds to it, never leaves it out
  IF TG_OP <> 'DELETE' AND NEW.agents IS NOT NULL AND NOT ('super_agent' = ANY (NEW.agents)) THEN
    NEW.agents := array_prepend('super_agent', NEW.agents);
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
