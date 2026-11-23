-- Principals, groups and grants (docs/design/16-grants.md, phases 1 and 2).
--
-- Every tenant starts in 'open' mode: ownership and grants are recorded, but nothing is refused, so
-- existing installs behave as before. agentsql.set_security_mode('enforced') turns the checks on.

CREATE TABLE IF NOT EXISTS agentsql.security (
  tenant_id  text PRIMARY KEY,
  mode       text NOT NULL DEFAULT 'open' CHECK (mode IN ('open', 'enforced')),
  changed_by text,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Users, services, groups and agents. Agents get a principal named 'agent:<name>', used for the grants
-- an agent holds (the tools it may call, the subagents it may invoke).
CREATE TABLE IF NOT EXISTS agentsql.principals (
  tenant_id       text NOT NULL DEFAULT agentsql.tenant(),
  name            text NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('user', 'service', 'group', 'agent')),
  pg_role         text,                     -- a database role that is this principal
  source          text,                     -- an external directory (okta, scim, …); its groups are read-only here
  attributes      jsonb NOT NULL DEFAULT '{}',
  created_by      text,
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  disabled_at     timestamptz,
  disabled_reason text,
  PRIMARY KEY (tenant_id, name)
);
CREATE UNIQUE INDEX IF NOT EXISTS principals_pg_role ON agentsql.principals (tenant_id, pg_role) WHERE pg_role IS NOT NULL;

CREATE TABLE IF NOT EXISTS agentsql.memberships (
  tenant_id  text NOT NULL DEFAULT agentsql.tenant(),
  member     text NOT NULL,
  group_name text NOT NULL,
  source     text,
  added_by   text,
  added_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, member, group_name)
);
CREATE INDEX IF NOT EXISTS memberships_group ON agentsql.memberships (tenant_id, group_name);

-- One row per privilege held. object_name '*' means every object of that kind; object_kind 'tenant'
-- holds tenant-wide privileges (CREATE AGENT, ADMIN, IMPERSONATE …).
--   via 'grant'      made with GRANT
--   via 'definition' an agent's own grants, from its definition (its tools, skills, subagents)
--   via 'bundle'     made by GRANT … WITH TOOLS; bundle_id ties the set together
-- parent_grant is the grant that allowed this one (the grantor's WITH GRANT OPTION), so revoking it
-- with CASCADE removes everything it allowed.
CREATE TABLE IF NOT EXISTS agentsql.grants (
  grant_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    text NOT NULL DEFAULT agentsql.tenant(),
  object_kind  text NOT NULL,
  object_name  text NOT NULL,
  privilege    text NOT NULL,
  grantee      text NOT NULL,
  grant_option boolean NOT NULL DEFAULT false,
  granted_by   text NOT NULL,
  via          text NOT NULL DEFAULT 'grant' CHECK (via IN ('grant', 'definition', 'bundle')),
  parent_grant uuid REFERENCES agentsql.grants ON DELETE CASCADE,
  bundle_id    uuid,
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX IF NOT EXISTS grants_unique ON agentsql.grants (tenant_id, object_kind, object_name, privilege, grantee, granted_by, via);
CREATE INDEX IF NOT EXISTS grants_lookup ON agentsql.grants (tenant_id, grantee, object_kind, object_name);
CREATE INDEX IF NOT EXISTS grants_object ON agentsql.grants (tenant_id, object_kind, object_name);
CREATE INDEX IF NOT EXISTS grants_parent ON agentsql.grants (parent_grant);

-- Append-only record of every change to who can do what.
CREATE TABLE IF NOT EXISTS agentsql.grant_log (
  log_id    bigserial PRIMARY KEY,
  tenant_id text NOT NULL,
  action    text NOT NULL,
  actor     text NOT NULL,
  detail    jsonb NOT NULL DEFAULT '{}',
  at        timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS grant_log_tenant ON agentsql.grant_log (tenant_id, at);

-- Owners: whoever created the object (kept across versions).
ALTER TABLE agentsql.agents        ADD COLUMN IF NOT EXISTS owner text;
ALTER TABLE agentsql.tools         ADD COLUMN IF NOT EXISTS owner text;
ALTER TABLE agentsql.skills        ADD COLUMN IF NOT EXISTS owner text;
ALTER TABLE agentsql.policies      ADD COLUMN IF NOT EXISTS owner text;
ALTER TABLE agentsql.models        ADD COLUMN IF NOT EXISTS owner text;
ALTER TABLE agentsql.eval_datasets ADD COLUMN IF NOT EXISTS owner text;
ALTER TABLE agentsql.evals         ADD COLUMN IF NOT EXISTS owner text;
ALTER TABLE agentsql.scorers       ADD COLUMN IF NOT EXISTS owner text;
ALTER TABLE memory.scopes          ADD COLUMN IF NOT EXISTS owner text;

-- An approval needs someone other than the person who started the run (decision D3).
ALTER TABLE agentsql.policies ADD COLUMN IF NOT EXISTS separate_approver boolean NOT NULL DEFAULT false;

-- Whose rights a run acts with: its caller (default) or, for RUN AS OWNER agents, the agent's owner.
-- acting_as is that principal; invoked_via is the service that acted for the caller, if any.
ALTER TABLE agentsql.runs ADD COLUMN IF NOT EXISTS rights      text NOT NULL DEFAULT 'caller' CHECK (rights IN ('caller', 'owner'));
ALTER TABLE agentsql.runs ADD COLUMN IF NOT EXISTS acting_as   text;
ALTER TABLE agentsql.runs ADD COLUMN IF NOT EXISTS invoked_via text;
