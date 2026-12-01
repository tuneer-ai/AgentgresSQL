-- AgentSQL Apps, phase A (docs/design/18-apps.md): entities, and tools bound to them (actions).
--
-- An entity is a table that AgentSQL made and keeps the definition of. Its rows are protected by
-- row-level security, written as part of the entity. Tools bound to an entity run as the
-- agentsql_app role, which can reach entity tables and nothing else, with the run's caller as the
-- viewer the row-level security sees.

-- The role entity tools run as. It owns nothing and can log in nowhere; it gets privileges only on
-- entity tables (granted when they are made) and on the small agentsql_app schema below.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentsql_app') THEN
    CREATE ROLE agentsql_app NOLOGIN NOINHERIT;
  END IF;
  -- whoever migrates (normally the role the executor uses too) must be able to switch to it
  BEGIN
    EXECUTE format('GRANT agentsql_app TO %I', current_user);
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'agentsql_app: could not grant the role to %: % (grant it to the executor''s role yourself)', current_user, SQLERRM;
  END;
END $$;

-- Functions that row-level security on entity tables may call. Nothing here reads AgentSQL's tables:
-- the agentsql schema stays out of agentsql_app's reach.
CREATE SCHEMA IF NOT EXISTS agentsql_app;

CREATE TABLE IF NOT EXISTS agentsql.entities (
  tenant_id     text NOT NULL DEFAULT agentsql.tenant(),
  name          text NOT NULL,
  version       int  NOT NULL DEFAULT 1,
  schema_name   text NOT NULL,
  table_name    text NOT NULL,
  description   text NOT NULL,
  columns       jsonb NOT NULL,                -- [{name, type, primary_key?, not_null?, default?, check_in?, description?}]
  read_using    text NOT NULL,                 -- row-level security: which rows the viewer can see
  write_using   text,                          -- which rows the viewer can insert, change or delete (NULL: none)
  options       jsonb NOT NULL DEFAULT '{}',
  owner         text,
  made_by_agent text,                          -- the agent that defined it, when one did (define_entity)
  made_in_run   uuid,
  made_for      text,                          -- the request of that run
  is_current    boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, name, version)
);
-- a table belongs to one entity of one tenant
CREATE UNIQUE INDEX IF NOT EXISTS entities_table ON agentsql.entities (schema_name, table_name, tenant_id, name, version);

-- Tools bound to an entity, and what must hold after they run.
ALTER TABLE agentsql.tools ADD COLUMN IF NOT EXISTS entity  text;
ALTER TABLE agentsql.tools ADD COLUMN IF NOT EXISTS ensures text;

-- Entity tools: create, change, delete or look up rows of one entity. AgentSQL writes their SQL from a
-- short description (target), so agents can define them without being able to write SQL.
ALTER TABLE agentsql.tools DROP CONSTRAINT IF EXISTS tools_kind_check;
ALTER TABLE agentsql.tools ADD CONSTRAINT tools_kind_check CHECK (kind IN ('sql','mcp','http','agent','code','function','entity'));
