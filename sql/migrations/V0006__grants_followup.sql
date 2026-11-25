-- Changes to grants, budgets, evals and run idempotency that were first written into V0004 after
-- V0004 had shipped. They live here so databases that applied the original V0004 get them too.
-- Every statement is safe to run where they already exist.

-- A bundle has its own grant rows, so two agents' bundles can share a tool and each be revoked
-- without taking it from the other.
ALTER TABLE agentsql.grants ADD COLUMN IF NOT EXISTS bundle_root boolean NOT NULL DEFAULT false;   -- the INVOKE a WITH TOOLS bundle was granted for
DROP INDEX IF EXISTS agentsql.grants_unique;
CREATE UNIQUE INDEX grants_unique ON agentsql.grants
  (tenant_id, object_kind, object_name, privilege, grantee, granted_by, via, (coalesce(bundle_id, '00000000-0000-0000-0000-000000000000'::uuid)));
CREATE INDEX IF NOT EXISTS grants_bundle ON agentsql.grants (bundle_id) WHERE bundle_id IS NOT NULL;

-- Who ran an eval: the eval gate counts runs by MANAGE holders.
ALTER TABLE agentsql.eval_runs ADD COLUMN IF NOT EXISTS started_by text;

-- Who set a budget: changing it takes them, or an ADMIN.
ALTER TABLE agentsql.budgets ADD COLUMN IF NOT EXISTS created_by text;

-- An idempotency key is the caller's own: the same key from someone else is a different run.
ALTER TABLE agentsql.runs DROP CONSTRAINT IF EXISTS runs_tenant_id_idempotency_key_key;
CREATE UNIQUE INDEX IF NOT EXISTS runs_idempotency ON agentsql.runs (tenant_id, invoker, idempotency_key) WHERE idempotency_key IS NOT NULL;
