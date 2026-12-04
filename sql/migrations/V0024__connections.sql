-- Connections: outside services (MCP servers) people connect from Studio's Connections page. Each one's tools are
-- registered as MCP tools (target {"server": <name>, "tool": …}) that agents can use. Credentials (an API token, or
-- OAuth client and tokens) are kept encrypted with a key the database doesn't have (AGENTSQL_SECRET_KEY, or a key
-- file next to Studio): reading this table gives no one a usable token.
CREATE TABLE IF NOT EXISTS agentsql.connections (
  tenant_id    text NOT NULL DEFAULT agentsql.tenant(),
  name         text NOT NULL CHECK (name ~ '^[a-z][a-z0-9_]{0,31}$'),   -- also the MCP server name in tool targets
  connector    text,                          -- the catalog entry it came from; NULL for a custom one
  title        text NOT NULL,
  url          text NOT NULL CHECK (url ~ '^https?://'),
  transport    text NOT NULL DEFAULT 'auto' CHECK (transport IN ('auto', 'http', 'sse')),
  auth         text NOT NULL CHECK (auth IN ('none', 'token', 'oauth')),
  header       text,                          -- for a token: the header it goes in (default Authorization: Bearer)
  secret       text,                          -- encrypted: {"token"} or {"client", "tokens", "verifier"}
  oauth_state  text,                          -- while signing in: the state the provider sends back
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'connected', 'error')),
  error        text,
  tools        text[] NOT NULL DEFAULT '{}',  -- the agentsql tool names made for its tools
  agents       text[],                        -- the agents that may use it; NULL: every agent
  created_by   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, name)
);
CREATE UNIQUE INDEX IF NOT EXISTS connections_oauth_state ON agentsql.connections (oauth_state) WHERE oauth_state IS NOT NULL;
