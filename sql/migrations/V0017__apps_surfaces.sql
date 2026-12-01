-- AgentSQL Apps, phase B (docs/design/18-apps.md): surfaces, screens stored as declarative specs.
-- A surface reads its data through read actions and changes it through actions, so everything a screen
-- shows or does goes through the gate, grants, row-level security and audit like any tool call.

CREATE TABLE IF NOT EXISTS agentsql.surfaces (
  tenant_id     text NOT NULL DEFAULT agentsql.tenant(),
  name          text NOT NULL,
  version       int  NOT NULL DEFAULT 1,
  title         text NOT NULL,
  description   text NOT NULL,
  spec          jsonb NOT NULL,                -- {title, data: {source: {action, args}}, root: component}
  actions       text[] NOT NULL DEFAULT '{}',  -- every action it reads or calls
  status        text NOT NULL DEFAULT 'current' CHECK (status IN ('draft', 'current', 'old')),
  pinned        boolean NOT NULL DEFAULT false, -- current version locked: new versions wait as drafts
  intent        text,                          -- the request it was made for, when an agent made it
  owner         text,
  made_by_agent text,
  made_in_run   uuid,
  is_current    boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, name, version)
);
CREATE INDEX IF NOT EXISTS surfaces_current ON agentsql.surfaces (tenant_id, name) WHERE is_current;
