-- MCP Apps (docs/design/20-generative-ui-and-mcp-apps.md): interfaces that run in a sandbox and act only through
-- tool calls, each one a governed run as the viewer. A vendor's view comes with its MCP server; a generated app is
-- written by an agent. Both are catalog objects with versions, so a pinned one is never replaced unseen.

CREATE TABLE IF NOT EXISTS agentsql.apps (
  tenant_id     text NOT NULL DEFAULT agentsql.tenant(),
  name          text NOT NULL,
  version       int  NOT NULL DEFAULT 1,
  kind          text NOT NULL CHECK (kind IN ('vendor', 'generated')),
  title         text NOT NULL,
  description   text NOT NULL DEFAULT '',
  connection    text,                          -- vendor: the connection whose server serves it
  uri           text,                          -- vendor: its ui:// resource
  html          text NOT NULL,
  source        jsonb,                         -- generated: the files it was built from
  manifest      jsonb NOT NULL DEFAULT '{}',   -- {tools: [...], storage: bool}: all it may call
  meta          jsonb NOT NULL DEFAULT '{}',   -- vendor: the resource's _meta.ui (csp, permissions, domain, prefersBorder)
  sha256        text NOT NULL,
  status        text NOT NULL DEFAULT 'current' CHECK (status IN ('draft', 'current', 'old')),
  pinned        boolean NOT NULL DEFAULT false,
  intent        text,
  owner         text,
  made_by_agent text,
  made_in_run   uuid,
  is_current    boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, name, version)
);
CREATE INDEX IF NOT EXISTS apps_current ON agentsql.apps (tenant_id, name) WHERE is_current;
CREATE INDEX IF NOT EXISTS apps_vendor ON agentsql.apps (tenant_id, connection, uri) WHERE is_current;

-- What an app keeps that no service holds (layouts, saved views, notes): per viewer, or shared (principal '')
CREATE TABLE IF NOT EXISTS agentsql.app_state (
  tenant_id  text NOT NULL DEFAULT agentsql.tenant(),
  app        text NOT NULL,
  principal  text NOT NULL DEFAULT '',
  key        text NOT NULL,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, app, principal, key)
);

-- A tool's interface, from its MCP server's _meta.ui: {resourceUri, visibility}
ALTER TABLE agentsql.tools ADD COLUMN IF NOT EXISTS ui jsonb;
-- A step's whole MCP result (content blocks, structuredContent, _meta) for the interface showing it; agents see `result`
ALTER TABLE agentsql.steps ADD COLUMN IF NOT EXISTS ui jsonb;
