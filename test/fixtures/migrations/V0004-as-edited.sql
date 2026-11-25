-- Owners and grants (docs/design/16-grants.md).
--
-- Every tenant starts in 'open' mode: ownership and grants are recorded, but nothing is refused, so
-- existing installs behave as before. agentsql.set_security_mode('enforced') turns the checks on.

CREATE TABLE IF NOT EXISTS agentsql.security (
  tenant_id  text PRIMARY KEY,
  mode       text NOT NULL DEFAULT 'open' CHECK (mode IN ('open', 'enforced')),
  changed_by text,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Users, services and agents. Agents get a principal named 'agent:<name>', used for the grants an
-- agent holds (the tools it may call, the subagents it may invoke). The kind check is left open to
-- more kinds (agentsql-managed adds groups).
CREATE TABLE IF NOT EXISTS agentsql.principals (
  tenant_id  text NOT NULL DEFAULT agentsql.tenant(),
  name       text NOT NULL,
  kind       text NOT NULL,
  pg_role    text,                     -- a database role that is this principal
  created_by text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, name)
);
CREATE UNIQUE INDEX IF NOT EXISTS principals_pg_role ON agentsql.principals (tenant_id, pg_role) WHERE pg_role IS NOT NULL;

-- One row per privilege held. object_name '*' means every object of that kind; object_kind 'tenant'
-- holds tenant-wide privileges (CREATE AGENT, ADMIN …).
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
  bundle_root  boolean NOT NULL DEFAULT false,   -- the INVOKE a WITH TOOLS bundle was granted for
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- one row per grant; a bundle has its own rows, so two agents' bundles can share a tool and each be
-- revoked without taking it from the other
CREATE UNIQUE INDEX IF NOT EXISTS grants_unique ON agentsql.grants
  (tenant_id, object_kind, object_name, privilege, grantee, granted_by, via, (coalesce(bundle_id, '00000000-0000-0000-0000-000000000000'::uuid)));
CREATE INDEX IF NOT EXISTS grants_bundle ON agentsql.grants (bundle_id) WHERE bundle_id IS NOT NULL;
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

-- Whose rights a run acts with: its caller (default) or, for RUN AS OWNER agents, the agent's owner.
-- acting_as is that principal; invoked_via is the session that acted for the caller, if any.
ALTER TABLE agentsql.runs ADD COLUMN IF NOT EXISTS rights      text NOT NULL DEFAULT 'caller' CHECK (rights IN ('caller', 'owner'));
ALTER TABLE agentsql.runs ADD COLUMN IF NOT EXISTS acting_as   text;
ALTER TABLE agentsql.eval_runs ADD COLUMN IF NOT EXISTS started_by text;   -- who ran it: the eval gate counts runs by MANAGE holders
ALTER TABLE agentsql.runs ADD COLUMN IF NOT EXISTS invoked_via text;

-- Who set a budget: changing it takes them, or an ADMIN.
ALTER TABLE agentsql.budgets ADD COLUMN IF NOT EXISTS created_by text;

-- An idempotency key is the caller's own: the same key from someone else is a different run.
ALTER TABLE agentsql.runs DROP CONSTRAINT IF EXISTS runs_tenant_id_idempotency_key_key;
CREATE UNIQUE INDEX IF NOT EXISTS runs_idempotency ON agentsql.runs (tenant_id, invoker, idempotency_key) WHERE idempotency_key IS NOT NULL;
