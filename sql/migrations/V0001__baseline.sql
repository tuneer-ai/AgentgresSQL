-- AgentSQL schema (Phase 1 + Phase 2). Runs on PGlite and PostgreSQL 15+.
CREATE SCHEMA IF NOT EXISTS agentsql;
CREATE SCHEMA IF NOT EXISTS agentsql_pol;   -- compiled policy functions
CREATE SCHEMA IF NOT EXISTS memory;

CREATE OR REPLACE FUNCTION agentsql.tenant() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT coalesce(nullif(current_setting('agentsql.tenant_id', true), ''), 'default')
$$;
CREATE OR REPLACE FUNCTION agentsql.principal() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT coalesce(nullif(current_setting('agentsql.principal', true), ''), current_user::text)
$$;
CREATE OR REPLACE FUNCTION agentsql.raise(code text, msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '%: %', code, msg USING ERRCODE = 'P0001', HINT = code;
END $$;

-- ---------------------------------------------------------------- catalog
CREATE TABLE IF NOT EXISTS agentsql.models (
  tenant_id   text NOT NULL DEFAULT agentsql.tenant(),
  name        text NOT NULL,
  provider    text NOT NULL,
  options     jsonb NOT NULL DEFAULT '{}',
  secret_ref  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS agentsql.tools (
  tenant_id     text NOT NULL DEFAULT agentsql.tenant(),
  name          text NOT NULL,
  version       int  NOT NULL DEFAULT 1,
  kind          text NOT NULL CHECK (kind IN ('sql','mcp','http','agent','code','function')),
  description   text NOT NULL,
  params        jsonb NOT NULL DEFAULT '[]',
  params_schema jsonb NOT NULL,
  body          text,
  target        jsonb,
  side_effect   text NOT NULL DEFAULT 'read' CHECK (side_effect IN ('read','write')),
  idempotency   text NOT NULL DEFAULT 'none' CHECK (idempotency IN ('none','key','natural')),
  timeout_ms    int  NOT NULL DEFAULT 60000,
  retry         jsonb NOT NULL DEFAULT '{"max_attempts":3,"base_ms":200}',
  sandbox       jsonb NOT NULL DEFAULT '{}',
  is_current    boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, name, version),
  CHECK (kind <> 'sql' OR body IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS tools_one_current ON agentsql.tools (tenant_id, name) WHERE is_current;
ALTER TABLE agentsql.tools DROP CONSTRAINT IF EXISTS tools_kind_check;
ALTER TABLE agentsql.tools ADD CONSTRAINT tools_kind_check CHECK (kind IN ('sql','mcp','http','agent','code','function'));

CREATE TABLE IF NOT EXISTS agentsql.agents (
  tenant_id     text NOT NULL DEFAULT agentsql.tenant(),
  name          text NOT NULL,
  version       int  NOT NULL DEFAULT 1,
  model         text NOT NULL,
  instructions  text NOT NULL,
  tools         text[] NOT NULL DEFAULT '{}',
  skills        text[] NOT NULL DEFAULT '{}',
  output_schema jsonb,
  memory_scope  text,
  memory_mode   text NOT NULL DEFAULT 'read_write' CHECK (memory_mode IN ('off','read','read_write')),
  max_steps     int NOT NULL DEFAULT 20,
  max_depth     int NOT NULL DEFAULT 3,
  max_fanout    int NOT NULL DEFAULT 10,
  budget_usd    numeric,
  timeout       interval NOT NULL DEFAULT '1 hour',
  options       jsonb NOT NULL DEFAULT '{}',
  required_eval jsonb,              -- {"eval":"refund_accuracy","op":">=","threshold":0.9}
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active','candidate','retired')),
  is_current    boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, name, version)
);
CREATE UNIQUE INDEX IF NOT EXISTS agents_one_current ON agentsql.agents (tenant_id, name) WHERE is_current;
ALTER TABLE agentsql.agents ADD COLUMN IF NOT EXISTS skills text[] NOT NULL DEFAULT '{}';

-- Skills: Agent Skills (SKILL.md) packages stored as governed, versioned objects. See docs/design/15-skills.md
CREATE TABLE IF NOT EXISTS agentsql.skills (
  tenant_id   text NOT NULL DEFAULT agentsql.tenant(),
  name        text NOT NULL CHECK (name ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(name) <= 64),
  version     int  NOT NULL DEFAULT 1,
  description text NOT NULL CHECK (length(description) BETWEEN 1 AND 1024),
  body        text NOT NULL,
  frontmatter jsonb NOT NULL DEFAULT '{}',
  files       jsonb NOT NULL DEFAULT '{}',
  tools       text[] NOT NULL DEFAULT '{}',
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('draft','active','retired')),
  source      text NOT NULL DEFAULT 'authored' CHECK (source IN ('authored','imported','learned')),
  source_plan uuid,
  is_current  boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, name, version)
);
CREATE UNIQUE INDEX IF NOT EXISTS skills_one_current ON agentsql.skills (tenant_id, name) WHERE is_current;

CREATE TABLE IF NOT EXISTS agentsql.policies (
  tenant_id     text NOT NULL DEFAULT agentsql.tenant(),
  name          text NOT NULL,
  version       int  NOT NULL DEFAULT 1,
  target_kind   text NOT NULL CHECK (target_kind IN ('agent','tool','all_agents','skill')),
  target_name   text,
  phase         text NOT NULL CHECK (phase IN ('on_run_start','before_tool','before_output')),
  phase_tool    text,
  check_sql     text NOT NULL,
  fn_name       text NOT NULL,
  on_fail       text NOT NULL DEFAULT 'deny' CHECK (on_fail IN ('deny','require_approval','warn')),
  approver_role text,
  approval_ttl  interval NOT NULL DEFAULT '24 hours',
  message       text,
  priority      int NOT NULL DEFAULT 100,
  inherit       boolean NOT NULL DEFAULT true,
  enabled       boolean NOT NULL DEFAULT true,
  is_current    boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, name, version)
);
CREATE UNIQUE INDEX IF NOT EXISTS policies_one_current ON agentsql.policies (tenant_id, name) WHERE is_current;
ALTER TABLE agentsql.policies DROP CONSTRAINT IF EXISTS policies_target_kind_check;
ALTER TABLE agentsql.policies ADD CONSTRAINT policies_target_kind_check CHECK (target_kind IN ('agent','tool','all_agents','skill'));

CREATE TABLE IF NOT EXISTS agentsql.budgets (
  tenant_id   text NOT NULL DEFAULT agentsql.tenant(),
  name        text NOT NULL,
  scope_kind  text NOT NULL CHECK (scope_kind IN ('agent','tenant')),
  scope_value text,
  limit_usd   numeric NOT NULL,
  period      text NOT NULL CHECK (period IN ('day','week','month')),
  on_exceed   text NOT NULL DEFAULT 'deny' CHECK (on_exceed IN ('deny','warn')),
  PRIMARY KEY (tenant_id, name)
);

-- ---------------------------------------------------------------- runtime
CREATE TABLE IF NOT EXISTS agentsql.runs (
  run_id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        text NOT NULL DEFAULT agentsql.tenant(),
  root_run_id      uuid NOT NULL,
  parent_run_id    uuid REFERENCES agentsql.runs,
  parent_step_id   uuid,
  depth            int  NOT NULL DEFAULT 0,
  agent_name       text NOT NULL,
  agent_version    int  NOT NULL,
  model_name       text NOT NULL,
  invoker          text NOT NULL DEFAULT agentsql.principal(),
  input            jsonb NOT NULL,
  output           jsonb,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN
                    ('pending','runnable','running','waiting','succeeded','failed','cancelled','budget_exceeded','timed_out')),
  status_reason    text,
  priority         text NOT NULL DEFAULT 'interactive' CHECK (priority IN ('interactive','batch')),
  memory_mode      text NOT NULL DEFAULT 'read_write',
  plan_id          uuid,
  plan_source      text CHECK (plan_source IN ('identical','closest','generated')),
  replay_of        uuid REFERENCES agentsql.runs,
  sandbox_mode     text NOT NULL DEFAULT 'live' CHECK (sandbox_mode IN ('live','shadow','stub')),
  mocks            jsonb,
  idempotency_key  text,
  tags             jsonb NOT NULL DEFAULT '{}',
  step_count       int NOT NULL DEFAULT 0,
  model_calls      int NOT NULL DEFAULT 0,
  cost_usd         numeric NOT NULL DEFAULT 0,
  tokens_in        bigint NOT NULL DEFAULT 0,
  tokens_out       bigint NOT NULL DEFAULT 0,
  budget_usd       numeric,
  deadline_at      timestamptz,
  lease_owner      text,
  lease_expires_at timestamptz,
  attempt          int NOT NULL DEFAULT 0,
  summary          text,
  summary_upto_seq int NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  started_at       timestamptz,
  ended_at         timestamptz,
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS runs_claim  ON agentsql.runs (priority, created_at) WHERE status = 'runnable';
ALTER TABLE agentsql.runs ADD COLUMN IF NOT EXISTS summary_upto_seq int NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS runs_lease  ON agentsql.runs (lease_expires_at) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS runs_tree   ON agentsql.runs (root_run_id);
CREATE INDEX IF NOT EXISTS runs_parent ON agentsql.runs (parent_run_id);
CREATE INDEX IF NOT EXISTS runs_agent  ON agentsql.runs (tenant_id, agent_name, created_at DESC);

CREATE TABLE IF NOT EXISTS agentsql.steps (
  step_id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       text NOT NULL DEFAULT agentsql.tenant(),
  run_id          uuid NOT NULL REFERENCES agentsql.runs,
  seq             int  NOT NULL,
  group_seq       int  NOT NULL DEFAULT 0,
  kind            text NOT NULL CHECK (kind IN ('tool','subagent','output','note','plan','check','compaction')),
  thought         text,
  tool_name       text,
  tool_version    int,
  args            jsonb,
  result          jsonb,
  error           jsonb,
  status          text NOT NULL DEFAULT 'proposed' CHECK (status IN
                   ('proposed','allowed','blocked','awaiting_approval','running','executed','committed','failed','compensated','cancelled')),
  policy_result   jsonb NOT NULL DEFAULT '[]',
  idempotency_key text,
  attempt         int NOT NULL DEFAULT 0,
  cost_usd        numeric NOT NULL DEFAULT 0,
  latency_ms      int,
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  started_at      timestamptz,
  ended_at        timestamptz,
  UNIQUE (run_id, seq, group_seq)
);
CREATE INDEX IF NOT EXISTS steps_run  ON agentsql.steps (run_id, seq);
ALTER TABLE agentsql.steps DROP CONSTRAINT IF EXISTS steps_kind_check;
ALTER TABLE agentsql.steps ADD CONSTRAINT steps_kind_check CHECK (kind IN ('tool','subagent','output','note','plan','check','compaction','message'));
CREATE INDEX IF NOT EXISTS steps_tool ON agentsql.steps (run_id, tool_name);

CREATE TABLE IF NOT EXISTS agentsql.waits (
  wait_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   text NOT NULL DEFAULT agentsql.tenant(),
  run_id      uuid NOT NULL REFERENCES agentsql.runs,
  step_id     uuid,
  kind        text NOT NULL CHECK (kind IN ('approval','timer','child_runs')),
  spec        jsonb NOT NULL DEFAULT '{}',
  resolved    boolean NOT NULL DEFAULT false,
  resolution  jsonb,
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_at timestamptz
);
CREATE INDEX IF NOT EXISTS waits_open ON agentsql.waits (run_id) WHERE NOT resolved;
ALTER TABLE agentsql.waits DROP CONSTRAINT IF EXISTS waits_kind_check;
ALTER TABLE agentsql.waits ADD CONSTRAINT waits_kind_check CHECK (kind IN ('approval','timer','child_runs','user_reply'));

CREATE TABLE IF NOT EXISTS agentsql.approvals (
  approval_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       text NOT NULL DEFAULT agentsql.tenant(),
  run_id          uuid NOT NULL,
  step_id         uuid NOT NULL,
  policy_name     text NOT NULL,
  policy_version  int  NOT NULL,
  approver_role   text,
  request         jsonb NOT NULL,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied','expired')),
  decided_by      text,
  decision_reason text,
  expires_at      timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  decided_at      timestamptz
);
CREATE INDEX IF NOT EXISTS approvals_step ON agentsql.approvals (step_id, policy_name);

CREATE TABLE IF NOT EXISTS agentsql.outcomes (
  outcome_id  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   text NOT NULL DEFAULT agentsql.tenant(),
  run_id      uuid NOT NULL REFERENCES agentsql.runs,
  success     boolean,
  score       numeric,
  feedback    text,
  labeled_by  text NOT NULL DEFAULT agentsql.principal(),
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS agentsql.tool_mocks (
  mock_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   text NOT NULL DEFAULT agentsql.tenant(),
  tool_name   text NOT NULL,
  args_match  jsonb NOT NULL DEFAULT '{}',
  result      jsonb,
  error       jsonb,
  priority    int NOT NULL DEFAULT 100
);

CREATE TABLE IF NOT EXISTS agentsql.executors (
  executor_id    text PRIMARY KEY,
  capabilities   jsonb NOT NULL DEFAULT '{}',
  last_heartbeat timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- conversations
-- A thread is a conversation with one agent. Each user message either answers a question the
-- agent asked (ask_user), joins the run already in progress, or starts a new run that sees the
-- thread's history. The agent's final answer is posted back as a message.
CREATE TABLE IF NOT EXISTS agentsql.threads (
  thread_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     text NOT NULL DEFAULT agentsql.tenant(),
  agent_name    text NOT NULL,
  title         text,
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  created_by    text NOT NULL DEFAULT agentsql.principal(),
  options       jsonb NOT NULL DEFAULT '{}',
  active_run_id uuid,
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at    timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS threads_recent ON agentsql.threads (tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS agentsql.messages (
  message_id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    text NOT NULL,
  thread_id    uuid NOT NULL REFERENCES agentsql.threads ON DELETE CASCADE,
  seq          int  NOT NULL,
  role         text NOT NULL CHECK (role IN ('user','agent','system')),
  content      text NOT NULL,
  author       text,
  run_id       uuid,                 -- the agent run that wrote it (agent/system) or took it (user)
  meta         jsonb NOT NULL DEFAULT '{}',
  consumed_at  timestamptz,          -- when a run took a user message
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (thread_id, seq)
);
CREATE INDEX IF NOT EXISTS messages_pending ON agentsql.messages (thread_id) WHERE role = 'user' AND consumed_at IS NULL;

ALTER TABLE agentsql.runs ADD COLUMN IF NOT EXISTS thread_id uuid;
CREATE INDEX IF NOT EXISTS runs_thread ON agentsql.runs (thread_id) WHERE thread_id IS NOT NULL;

-- ---------------------------------------------------------------- memory
CREATE TABLE IF NOT EXISTS memory.scopes (
  tenant_id text NOT NULL DEFAULT agentsql.tenant(),
  name      text NOT NULL,
  options   jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS memory.plans (
  plan_id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      text NOT NULL DEFAULT agentsql.tenant(),
  scope          text NOT NULL,
  goal_text      text NOT NULL,
  goal_hash      text NOT NULL,
  goal_embedding float8[] NOT NULL,
  plan           jsonb NOT NULL,
  plan_hash      text NOT NULL,
  gherkin        text NOT NULL,
  status         text NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate','active','promoted','retired')),
  uses           int NOT NULL DEFAULT 0,
  successes      int NOT NULL DEFAULT 0,
  score          numeric NOT NULL DEFAULT 0,
  avg_cost_usd   numeric,
  avg_steps      numeric,
  last_used_at   timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, scope, goal_hash, plan_hash)
);

CREATE TABLE IF NOT EXISTS memory.plan_provenance (
  plan_id  uuid REFERENCES memory.plans ON DELETE CASCADE,
  run_id   uuid NOT NULL,
  success  boolean,
  cost_usd numeric,
  steps    int,
  PRIMARY KEY (plan_id, run_id)
);

CREATE TABLE IF NOT EXISTS memory.match_log (
  match_id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  text NOT NULL DEFAULT agentsql.tenant(),
  run_id     uuid,
  scope      text,
  mode       text NOT NULL,
  goal       text,
  returned   jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Learning memory v1 (Phase 3): plan graphs, structure, extraction, decay, facts.
ALTER TABLE memory.plans ADD COLUMN IF NOT EXISTS structure_sig text;
ALTER TABLE memory.plans ADD COLUMN IF NOT EXISTS title text;
ALTER TABLE memory.plans ADD COLUMN IF NOT EXISTS extracted_by text NOT NULL DEFAULT 'template';
ALTER TABLE memory.plans ADD COLUMN IF NOT EXISTS extraction_model text;
ALTER TABLE memory.plans ADD COLUMN IF NOT EXISTS retired_reason text;
CREATE INDEX IF NOT EXISTS plans_goal ON memory.plans (tenant_id, scope, goal_hash);
CREATE INDEX IF NOT EXISTS plans_structure ON memory.plans (tenant_id, scope, structure_sig);
ALTER TABLE memory.plan_provenance ADD COLUMN IF NOT EXISTS node_steps uuid[];
ALTER TABLE memory.plan_provenance ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE memory.match_log ADD COLUMN IF NOT EXISTS match_kind text;
ALTER TABLE agentsql.runs DROP CONSTRAINT IF EXISTS runs_plan_source_check;
ALTER TABLE agentsql.runs ADD CONSTRAINT runs_plan_source_check CHECK (plan_source IN ('identical','closest','structural','generated'));

-- One merged graph per goal: every remembered path for the goal, with the observed branch conditions.
CREATE TABLE IF NOT EXISTS memory.goal_graphs (
  tenant_id  text NOT NULL,
  scope      text NOT NULL,
  goal_hash  text NOT NULL,
  graph      jsonb NOT NULL,
  gherkin    text NOT NULL,
  paths      int NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, scope, goal_hash)
);

-- Background extraction with a cheap model (events-first: the template plan exists immediately).
CREATE TABLE IF NOT EXISTS memory.extraction_jobs (
  job_id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   text NOT NULL,
  scope       text NOT NULL,
  run_id      uuid NOT NULL,
  plan_id     uuid NOT NULL REFERENCES memory.plans ON DELETE CASCADE,
  model       text NOT NULL,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','rejected','failed')),
  attempts    int NOT NULL DEFAULT 0,
  worker      text,
  lease_until timestamptz,
  error       text,
  cost_usd    numeric NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (plan_id, run_id)
);
CREATE INDEX IF NOT EXISTS extraction_jobs_ready ON memory.extraction_jobs (status, created_at);

-- Semantic memory: subject–predicate–object facts with provenance and validity.
CREATE TABLE IF NOT EXISTS memory.facts (
  fact_id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      text NOT NULL DEFAULT agentsql.tenant(),
  scope          text NOT NULL,
  subject        text NOT NULL,
  predicate      text NOT NULL,
  object         jsonb NOT NULL,
  confidence     numeric NOT NULL DEFAULT 1,
  source         text NOT NULL DEFAULT 'tool',
  source_run_id  uuid,
  source_step_id uuid,
  valid_from     timestamptz NOT NULL DEFAULT now(),
  valid_to       timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS facts_lookup ON memory.facts (tenant_id, scope, subject, predicate) WHERE valid_to IS NULL;
CREATE INDEX IF NOT EXISTS facts_run ON memory.facts (source_run_id);

-- ---------------------------------------------------------------- evals
CREATE TABLE IF NOT EXISTS agentsql.eval_datasets (
  tenant_id   text NOT NULL DEFAULT agentsql.tenant(),
  name        text NOT NULL,
  description text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, name)
);
CREATE TABLE IF NOT EXISTS agentsql.eval_cases (
  case_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   text NOT NULL DEFAULT agentsql.tenant(),
  dataset     text NOT NULL,
  input       jsonb NOT NULL,
  expected    jsonb,
  expected_trajectory jsonb,
  expected_policy jsonb,
  mocks       jsonb,
  tags        text[] NOT NULL DEFAULT '{}',
  weight      numeric NOT NULL DEFAULT 1,
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS agentsql.scorers (
  tenant_id text NOT NULL DEFAULT agentsql.tenant(),
  name      text NOT NULL,
  kind      text NOT NULL CHECK (kind IN ('exact','numeric','schema','sql','trajectory','policy','cost')),
  spec      jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY (tenant_id, name)
);
CREATE TABLE IF NOT EXISTS agentsql.evals (
  tenant_id  text NOT NULL DEFAULT agentsql.tenant(),
  name       text NOT NULL,
  agent_name text NOT NULL,
  dataset    text NOT NULL,
  scorers    jsonb NOT NULL,          -- [{"scorer":"decision_exact","weight":1}]
  aggregate  text NOT NULL DEFAULT 'weighted_mean' CHECK (aggregate IN ('weighted_mean','min','pass_rate')),
  threshold  numeric NOT NULL DEFAULT 0.9,
  settings   jsonb NOT NULL DEFAULT '{"sandbox":"stub","memory":"off","repeats":1}',
  PRIMARY KEY (tenant_id, name)
);
CREATE TABLE IF NOT EXISTS agentsql.eval_runs (
  eval_run_id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        text NOT NULL DEFAULT agentsql.tenant(),
  eval_name        text NOT NULL,
  agent_name       text NOT NULL,
  agent_version    int  NOT NULL,
  status           text NOT NULL CHECK (status IN ('running','passed','failed','error')),
  score            numeric,
  scores_by_scorer jsonb,
  cost_usd         numeric,
  started_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz
);
CREATE TABLE IF NOT EXISTS agentsql.eval_case_results (
  eval_run_id uuid REFERENCES agentsql.eval_runs ON DELETE CASCADE,
  case_id     uuid NOT NULL,
  repeat      int NOT NULL DEFAULT 1,
  run_id      uuid,
  scores      jsonb NOT NULL,
  score       numeric NOT NULL,
  passed      boolean NOT NULL,
  notes       jsonb,
  PRIMARY KEY (eval_run_id, case_id, repeat)
);
CREATE TABLE IF NOT EXISTS agentsql.policy_tests (
  test_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   text NOT NULL DEFAULT agentsql.tenant(),
  policy_name text NOT NULL,
  context     jsonb NOT NULL,
  expected    text NOT NULL CHECK (expected IN ('pass','fail'))
);
