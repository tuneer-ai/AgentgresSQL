-- Rules, proofs and checked answers (docs/design/21-neurosymbolic-reasoning.md): declared predicates, how far a fact
-- can be trusted, rules over facts, and what follows from them.

-- How far a fact can be trusted: 3 verified, 2 stated, 1 inferred. Facts from before this can't be told apart (their
-- source was whatever the caller wrote), so they all start as inferred; a person can confirm the ones that matter.
ALTER TABLE memory.facts ADD COLUMN IF NOT EXISTS trust int NOT NULL DEFAULT 1 CHECK (trust BETWEEN 1 AND 3);
-- when, and by which step, the value was last seen to hold (a fact seen again keeps its valid_from)
ALTER TABLE memory.facts ADD COLUMN IF NOT EXISTS observed_at timestamptz;
ALTER TABLE memory.facts ADD COLUMN IF NOT EXISTS observed_run_id uuid;
ALTER TABLE memory.facts ADD COLUMN IF NOT EXISTS observed_step_id uuid;
ALTER TABLE memory.facts ADD COLUMN IF NOT EXISTS confirmed_by text;
-- the form rules use, set when the predicate is declared and the value fits it
ALTER TABLE memory.facts ADD COLUMN IF NOT EXISTS rule_pred text;
ALTER TABLE memory.facts ADD COLUMN IF NOT EXISTS rule_subj text;
ALTER TABLE memory.facts ADD COLUMN IF NOT EXISTS rule_obj  text;
CREATE INDEX IF NOT EXISTS facts_rules ON memory.facts (tenant_id, scope, rule_pred, rule_subj) WHERE valid_to IS NULL AND rule_pred IS NOT NULL;

CREATE TABLE IF NOT EXISTS memory.predicates (
  tenant_id    text NOT NULL DEFAULT agentsql.tenant(),
  scope        text NOT NULL,
  name         text NOT NULL,
  subject_type text NOT NULL,
  object_type  text,                       -- NULL: a yes/no property
  many         boolean NOT NULL DEFAULT false,
  allowed      text[],
  inverse_of   text,
  also_called  text[] NOT NULL DEFAULT '{}',
  fresh_for    interval,
  closed_when  text,
  description  text,
  created_by   text NOT NULL DEFAULT agentsql.principal(),
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, scope, name)
);

CREATE TABLE IF NOT EXISTS memory.rules (
  tenant_id       text NOT NULL DEFAULT agentsql.tenant(),
  scope           text NOT NULL,
  name            text NOT NULL,
  version         int  NOT NULL,
  source_text     text NOT NULL,
  ir              jsonb NOT NULL,
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'replaced', 'proposed', 'denied')),
  why             text,                    -- a proposed rule: why the agent thinks it holds
  backtest        jsonb,                   -- and what it would have concluded about the past
  proposed_in_run uuid,
  created_by      text NOT NULL DEFAULT agentsql.principal(),
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  decided_by      text,
  decided_at      timestamptz,
  decision_reason text,
  PRIMARY KEY (tenant_id, scope, name, version)
);
CREATE UNIQUE INDEX IF NOT EXISTS rules_one_active ON memory.rules (tenant_id, scope, name) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS memory.rule_tests (
  test_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   text NOT NULL DEFAULT agentsql.tenant(),
  scope       text NOT NULL,
  rule        text NOT NULL,
  given_text  text NOT NULL,
  expect_text text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS rule_tests_rule ON memory.rule_tests (tenant_id, scope, rule);

CREATE TABLE IF NOT EXISTS memory.fact_mappings (
  tenant_id    text NOT NULL DEFAULT agentsql.tenant(),
  scope        text NOT NULL,
  tool         text NOT NULL,
  subject_expr text NOT NULL,              -- ':name' (an argument) or a JSON path into the result
  fields       jsonb NOT NULL,             -- [{predicate, value | path, each}]
  created_by   text NOT NULL DEFAULT agentsql.principal(),
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, scope, tool)
);

-- Two names a person said are one, for rules. rule_names is worked out from these pairs.
CREATE TABLE IF NOT EXISTS memory.rule_aliases (
  tenant_id  text NOT NULL DEFAULT agentsql.tenant(),
  scope      text NOT NULL,
  a          text NOT NULL,
  b          text NOT NULL,
  created_by text NOT NULL DEFAULT agentsql.principal(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, scope, a, b)
);
CREATE TABLE IF NOT EXISTS memory.rule_names (
  tenant_id text NOT NULL,
  scope     text NOT NULL,
  key       text NOT NULL,
  canon     text NOT NULL,
  PRIMARY KEY (tenant_id, scope, key)
);

-- What a mapping couldn't read, and values that a more trusted fact kept out.
CREATE TABLE IF NOT EXISTS memory.rule_problems (
  tenant_id text NOT NULL DEFAULT agentsql.tenant(),
  scope     text NOT NULL,
  kind      text NOT NULL CHECK (kind IN ('kept_out', 'mapping')),
  predicate text NOT NULL,                 -- for a mapping: the tool
  subject   text NOT NULL,
  owner     text NOT NULL DEFAULT '',
  detail    text NOT NULL,
  run_id    uuid,
  step_id   uuid,
  at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, scope, kind, predicate, subject, owner)
);

-- The facts rules can use and what follows from them, one set at a time. Rebuilt from facts and rules, so unlogged:
-- after a crash both this and rules_state are empty, and the next question derives again.
CREATE UNLOGGED TABLE IF NOT EXISTS memory.derived (
  set_id       uuid NOT NULL,
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  predicate    text NOT NULL,
  subject      text NOT NULL,
  object       text NOT NULL,
  trust        int NOT NULL,               -- as facts.trust, and 0: out of date
  confidence   numeric NOT NULL,
  owner        text,
  fact_id      uuid,
  rule         text,
  rule_version int,
  premises     uuid[] NOT NULL DEFAULT '{}',
  absent       text[] NOT NULL DEFAULT '{}',
  by_not       boolean NOT NULL DEFAULT false,
  round        int NOT NULL DEFAULT 0,
  PRIMARY KEY (set_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS derived_key ON memory.derived (set_id, predicate, subject, object, (coalesce(owner, '')));
CREATE INDEX IF NOT EXISTS derived_object ON memory.derived (set_id, predicate, object);
CREATE UNLOGGED TABLE IF NOT EXISTS memory.rules_state (
  tenant_id   text NOT NULL,
  scope       text NOT NULL,
  set_id      uuid,
  status      text NOT NULL CHECK (status IN ('ok', 'failed')),
  error       text,
  next_expiry timestamptz,
  derived_at  timestamptz NOT NULL,
  ms          numeric NOT NULL,
  rows        int NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, scope)
);
-- A row per transaction that changed something rules depend on and hasn't been derived from yet. A change committed
-- after a rebuild read the facts brings its own row, so it can't be missed, and writers never wait for each other.
CREATE TABLE IF NOT EXISTS memory.rules_dirty (
  tenant_id text NOT NULL,
  scope     text NOT NULL,
  txid      bigint NOT NULL DEFAULT txid_current(),
  at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, scope, txid)
);

-- Proofs that mattered: behind a policy's result, a checked claim or a prove call. Copies, since derived is rebuilt.
-- step_id has no foreign key: the gate keeps a proof before its step's row exists.
CREATE TABLE IF NOT EXISTS memory.proofs (
  proof_id  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL,
  scope     text NOT NULL,
  owner     text,
  run_id    uuid,
  step_id   uuid,
  used_for  text NOT NULL CHECK (used_for IN ('policy', 'claim', 'prove')),
  policy    text,
  claim     jsonb NOT NULL,
  verdict   text NOT NULL,
  trust     int,
  tree      jsonb,
  missing   text,
  at        timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS proofs_run ON memory.proofs (run_id);
CREATE INDEX IF NOT EXISTS proofs_step ON memory.proofs (step_id) WHERE step_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS proofs_scope ON memory.proofs (tenant_id, scope, at);

-- When a model was last asked for a rule about a predicate whose claims keep going unproven.
CREATE TABLE IF NOT EXISTS memory.rule_suggestions (
  tenant_id text NOT NULL,
  scope     text NOT NULL,
  predicate text NOT NULL,
  asked_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  error     text,
  cost_usd  numeric NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, scope, predicate)
);

ALTER TABLE agentsql.policies ADD COLUMN IF NOT EXISTS rule_scope text;
