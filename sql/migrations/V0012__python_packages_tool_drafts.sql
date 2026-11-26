-- Python packages for code tools, two ways.
--
-- 1. In the sandbox: an ADMIN lists the packages a tenant's tools may use. Only Pyodide's prebuilt
--    packages can run there; the executor loads them from files fetched beforehand, never from the network.
-- 2. Elsewhere: a tool an agent writes that needs a package not on that list is kept as a draft and sent
--    to an approval. Once approved, a person deploys it (agentsql tool deploy-draft) as an AWS Lambda
--    function, and it becomes the agent's tool.
CREATE TABLE IF NOT EXISTS agentsql.python_packages (
  tenant_id  text NOT NULL DEFAULT agentsql.tenant(),
  name       text NOT NULL,                 -- normalized (PEP 503): lower case, runs of -_. as one -
  allowed_by text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS agentsql.tool_drafts (
  draft_id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         text NOT NULL DEFAULT agentsql.tenant(),
  name              text NOT NULL,
  agent_name        text NOT NULL,          -- the agent that wrote it, and whose tool it becomes
  run_id            uuid NOT NULL,
  description       text NOT NULL,
  language          text NOT NULL DEFAULT 'python',
  code              text NOT NULL,
  params            jsonb NOT NULL DEFAULT '[]',
  packages          text[] NOT NULL,        -- every package it imports, as the agent named them
  not_allowed       text[] NOT NULL,        -- the ones not on the tenant's list when it was written
  status            text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'replaced', 'deployed')),
  approval_id       uuid,
  decided_by        text,
  decided_at        timestamptz,
  deployed_by       text,
  deployed_at       timestamptz,
  deployed_version  int,                    -- the tool's version once deployed
  target            jsonb,                  -- where it runs: {"lambda": "<arn>"}
  resolved_packages jsonb,                  -- the exact versions installed into the function
  created_at        timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS tool_drafts_name ON agentsql.tool_drafts (tenant_id, name, status);
CREATE INDEX IF NOT EXISTS tool_drafts_approval ON agentsql.tool_drafts (approval_id);
