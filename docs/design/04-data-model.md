# 04 — Data Model

All DDL targets Postgres 15+ and PGlite (features PGlite lacks are noted). IDs are UUIDv7 via `agentsql.uuid7()` (a SQL function is provided where the extension is unavailable).

## 1. Schemas and roles
```sql
CREATE SCHEMA agentsql;        -- catalog + runtime + API functions
CREATE SCHEMA memory;          -- learning memory (API functions + private tables)
CREATE SCHEMA agentsql_audit;  -- append-only views and export outbox

-- Roles (details in 06)
CREATE ROLE agentsql_admin    NOLOGIN;  -- define/alter catalog, policies
CREATE ROLE agentsql_builder  NOLOGIN;  -- define agents/tools within granted scope
CREATE ROLE agentsql_invoker  NOLOGIN;  -- run agents
CREATE ROLE agentsql_approver NOLOGIN;  -- decide approvals
CREATE ROLE agentsql_auditor  NOLOGIN;  -- read-only on runs/steps/audit
CREATE ROLE agentsql_executor NOLOGIN;  -- runtime workers (least privilege)
CREATE ROLE agentsql_memory   NOLOGIN;  -- memory worker
```

## 2. Enumerations (as CHECK-constrained text)
| Domain | Values |
|---|---|
| Run status | `pending`, `runnable`, `running`, `waiting`, `succeeded`, `failed`, `cancelled`, `budget_exceeded`, `timed_out` |
| Step status | `proposed`, `allowed`, `blocked`, `awaiting_approval`, `running`, `executed`, `committed`, `failed`, `compensated`, `cancelled` |
| Step kind | `tool`, `subagent`, `judge`, `output`, `note` (model reasoning without action), `compaction` |
| Wait kind | `approval`, `timer`, `event`, `child_runs` |
| Approval status | `pending`, `approved`, `denied`, `expired` |
| Tool kind | `sql`, `mcp`, `http`, `agent` |
| Side effect | `read`, `write` |
| Policy phase | `on_run_start`, `before_tool`, `before_output`, `before_memory_write` |
| Policy action | `deny`, `require_approval`, `warn` |
| Memory mode | `off`, `read`, `read_write` |
| Priority | `interactive`, `batch` |

## 3. Catalog tables

```sql
CREATE TABLE agentsql.tenants (
  tenant_id     text PRIMARY KEY,
  name          text NOT NULL,
  settings      jsonb NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE agentsql.principals (
  principal_id  uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id     text NOT NULL REFERENCES agentsql.tenants,
  name          text NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('user','service','agent')),
  db_role       text,                       -- mapped Postgres role for RLS pass-through
  attributes    jsonb NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);

CREATE TABLE agentsql.models (
  model_id      uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id     text NOT NULL REFERENCES agentsql.tenants,
  name          text NOT NULL,
  provider      text NOT NULL,              -- anthropic | openai | bedrock | vertex | azure | local | ...
  options       jsonb NOT NULL DEFAULT '{}',-- model name, temperature, max_tokens, pricing overrides
  secret_ref    text,                       -- reference only, never the secret
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);

CREATE TABLE agentsql.tools (
  tool_id        uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id      text NOT NULL REFERENCES agentsql.tenants,
  name           text NOT NULL,
  version        int  NOT NULL DEFAULT 1,
  kind           text NOT NULL CHECK (kind IN ('sql','mcp','http','agent')),
  description    text NOT NULL,
  params_schema  jsonb NOT NULL,            -- JSON Schema generated from typed params
  returns_schema jsonb,
  body           text,                      -- SQL body (kind = sql)
  target         jsonb,                     -- mcp {server, tool} | http {...} | agent {agent, options}
  side_effect    text NOT NULL DEFAULT 'read' CHECK (side_effect IN ('read','write')),
  idempotency    text NOT NULL DEFAULT 'none' CHECK (idempotency IN ('none','key','natural')),
  compensate_tool text,                     -- tool name used for saga compensation
  timeout        interval NOT NULL DEFAULT '60 seconds',
  max_concurrency int,
  retry          jsonb NOT NULL DEFAULT '{"max_attempts":3,"backoff":"exponential","base_ms":500}',
  is_current     boolean NOT NULL DEFAULT true,
  created_by     uuid REFERENCES agentsql.principals,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name, version),
  CHECK (side_effect = 'read' OR kind <> 'sql' OR body IS NOT NULL)
);

CREATE TABLE agentsql.agents (
  agent_id       uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id      text NOT NULL REFERENCES agentsql.tenants,
  name           text NOT NULL,
  version        int  NOT NULL DEFAULT 1,
  model          text NOT NULL,
  planner_model  text,
  instructions   text NOT NULL,
  output_schema  jsonb,                     -- JSON Schema incl. enums/required
  output_checks  text[],                    -- SQL CHECK expressions on output
  memory_scope   text,
  memory_mode    text NOT NULL DEFAULT 'read_write' CHECK (memory_mode IN ('off','read','read_write')),
  max_steps      int  NOT NULL DEFAULT 20,
  max_depth      int  NOT NULL DEFAULT 3,
  max_fanout     int  NOT NULL DEFAULT 10,
  budget_usd     numeric(12,6),
  timeout        interval NOT NULL DEFAULT '1 hour',
  context_opts   jsonb NOT NULL DEFAULT '{}', -- compaction thresholds, history window
  description    text,
  is_current     boolean NOT NULL DEFAULT true,
  required_eval  jsonb,                     -- {"eval":"refund_accuracy","op":">=","threshold":0.92}
  created_by     uuid REFERENCES agentsql.principals,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name, version)
);
CREATE UNIQUE INDEX one_current_agent ON agentsql.agents (tenant_id, name) WHERE is_current;
CREATE UNIQUE INDEX one_current_tool  ON agentsql.tools  (tenant_id, name) WHERE is_current;

CREATE TABLE agentsql.agent_tools (
  agent_id   uuid REFERENCES agentsql.agents ON DELETE CASCADE,
  tool_name  text NOT NULL,
  tool_version int,                         -- NULL = current at run start (pinned on run)
  PRIMARY KEY (agent_id, tool_name)
);

CREATE TABLE agentsql.policies (
  policy_id    uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id    text NOT NULL REFERENCES agentsql.tenants,
  name         text NOT NULL,
  version      int  NOT NULL DEFAULT 1,
  target_kind  text NOT NULL CHECK (target_kind IN ('agent','tool','all_agents','tenant')),
  target_name  text,
  phase        text NOT NULL CHECK (phase IN ('on_run_start','before_tool','before_output','before_memory_write')),
  phase_tool   text,                        -- for before_tool: tool name or '*' (ANY)
  check_sql    text NOT NULL,               -- boolean SQL expression over bound context
  compiled_fn  regprocedure,                -- generated function agentsql_pol.<name>_v<n>(ctx jsonb)
  on_fail      text NOT NULL DEFAULT 'deny' CHECK (on_fail IN ('deny','require_approval','warn')),
  approver_role text,
  approval_ttl interval DEFAULT '24 hours',
  message      text,
  priority     int  NOT NULL DEFAULT 100,   -- lower runs first
  inherit      boolean NOT NULL DEFAULT true,
  enabled      boolean NOT NULL DEFAULT true,
  is_current   boolean NOT NULL DEFAULT true,
  created_by   uuid REFERENCES agentsql.principals,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name, version)
);

CREATE TABLE agentsql.budgets (
  budget_id    uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id    text NOT NULL REFERENCES agentsql.tenants,
  name         text NOT NULL,
  scope_kind   text NOT NULL CHECK (scope_kind IN ('agent','principal','tenant','tag')),
  scope_value  text NOT NULL,               -- agent name | principal name | tenant | 'key=value'
  limit_value  numeric NOT NULL,
  unit         text NOT NULL CHECK (unit IN ('usd','tokens','steps')),
  period       text NOT NULL CHECK (period IN ('run','day','week','month')),
  on_exceed    text NOT NULL DEFAULT 'deny' CHECK (on_exceed IN ('deny','require_approval','warn')),
  UNIQUE (tenant_id, name)
);

CREATE TABLE agentsql.budget_ledger (        -- running totals per budget window
  budget_id    uuid REFERENCES agentsql.budgets ON DELETE CASCADE,
  window_start timestamptz NOT NULL,
  used_value   numeric NOT NULL DEFAULT 0,
  PRIMARY KEY (budget_id, window_start)
);

CREATE TABLE agentsql.grants (
  grant_id     uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id    text NOT NULL REFERENCES agentsql.tenants,
  principal    text NOT NULL,               -- principal name or db role
  privilege    text NOT NULL CHECK (privilege IN ('run','define','approve','audit','replay','memory_read','memory_write')),
  object_kind  text NOT NULL CHECK (object_kind IN ('agent','all_agents','tool','memory_scope')),
  object_name  text,
  where_sql    text,                        -- optional row-condition on run input
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE agentsql.evals (
  eval_id      uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id    text NOT NULL REFERENCES agentsql.tenants,
  name         text NOT NULL,
  agent_name   text NOT NULL,
  query_sql    text NOT NULL,               -- returns one numeric column
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);

-- NOTE: superseded by agentsql.eval_runs / eval_case_results in 14 §3.3 (kept here for SQL-only evals in Phase 1).
-- Datasets, scorers, suites, policy tests and monitors are defined in 14 §3.
-- Sandbox columns on runs/tools and tables sandboxes, tool_mocks, environments are defined in 13 §8.
CREATE TABLE agentsql.eval_results (
  eval_result_id uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  eval_id      uuid REFERENCES agentsql.evals,
  agent_version int NOT NULL,
  score        numeric NOT NULL,
  details      jsonb,
  started_at   timestamptz NOT NULL,
  finished_at  timestamptz NOT NULL
);

CREATE TABLE agentsql.agent_triggers (
  trigger_id   uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id    text NOT NULL REFERENCES agentsql.tenants,
  name         text NOT NULL,
  table_name   regclass NOT NULL,
  event        text NOT NULL CHECK (event IN ('insert','update')),
  when_sql     text,
  agent_name   text NOT NULL,
  input_sql    text NOT NULL,               -- expression over NEW
  async        boolean NOT NULL DEFAULT true,
  UNIQUE (tenant_id, name)
);

CREATE TABLE agentsql.schedules (
  schedule_id  uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id    text NOT NULL REFERENCES agentsql.tenants,
  name         text NOT NULL,
  spec         text NOT NULL,               -- cron or interval
  agent_name   text NOT NULL,
  input        jsonb NOT NULL DEFAULT '{}',
  next_fire_at timestamptz NOT NULL,
  enabled      boolean NOT NULL DEFAULT true,
  UNIQUE (tenant_id, name)
);
```

## 4. Runtime tables

```sql
CREATE TABLE agentsql.runs (
  run_id          uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id       text NOT NULL,
  root_run_id     uuid NOT NULL,            -- = run_id for top-level runs
  parent_run_id   uuid REFERENCES agentsql.runs,
  parent_step_id  uuid,                     -- step in parent that spawned this run
  depth           int  NOT NULL DEFAULT 0,
  agent_name      text NOT NULL,
  agent_version   int  NOT NULL,            -- pinned
  tool_versions   jsonb NOT NULL,           -- pinned {"tool": version}
  policy_versions jsonb NOT NULL,           -- pinned {"policy": version}
  model_name      text NOT NULL,            -- effective (after overrides)
  invoker         text NOT NULL,            -- principal name
  invoker_role    text,                     -- db role for RLS pass-through
  input           jsonb NOT NULL,
  output          jsonb,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN
                   ('pending','runnable','running','waiting','succeeded','failed','cancelled','budget_exceeded','timed_out')),
  status_reason   text,
  priority        text NOT NULL DEFAULT 'interactive' CHECK (priority IN ('interactive','batch')),
  memory_mode     text NOT NULL,
  plan_id         uuid,                     -- memory plan used (if any)
  plan_source     text CHECK (plan_source IN ('identical','closest','structural','generated')),
  replay_of       uuid REFERENCES agentsql.runs,
  idempotency_key text,                     -- caller-supplied, dedupes run creation
  tags            jsonb NOT NULL DEFAULT '{}',
  step_count      int  NOT NULL DEFAULT 0,
  cost_usd        numeric(12,6) NOT NULL DEFAULT 0,
  tokens_in       bigint NOT NULL DEFAULT 0,
  tokens_out      bigint NOT NULL DEFAULT 0,
  budget_usd      numeric(12,6),            -- effective cap for this run
  deadline_at     timestamptz,
  lease_owner     text,                     -- executor id
  lease_expires_at timestamptz,
  attempt         int  NOT NULL DEFAULT 0,  -- claims so far
  summary         text,                     -- latest compaction summary
  created_at      timestamptz NOT NULL DEFAULT now(),
  started_at      timestamptz,
  ended_at        timestamptz,
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX runs_claim     ON agentsql.runs (priority, created_at) WHERE status = 'runnable';
CREATE INDEX runs_lease     ON agentsql.runs (lease_expires_at) WHERE status = 'running';
CREATE INDEX runs_tree      ON agentsql.runs (root_run_id);
CREATE INDEX runs_parent    ON agentsql.runs (parent_run_id);
CREATE INDEX runs_agent_time ON agentsql.runs (tenant_id, agent_name, created_at DESC);

CREATE TABLE agentsql.steps (
  step_id         uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id       text NOT NULL,
  run_id          uuid NOT NULL REFERENCES agentsql.runs,
  seq             int  NOT NULL,
  group_seq       int,                      -- parallel tool calls within one model turn share seq, differ here
  kind            text NOT NULL CHECK (kind IN ('tool','subagent','judge','output','note','compaction')),
  thought         text,                     -- model reasoning (subject to retention policy)
  tool_name       text,
  tool_version    int,
  args            jsonb,
  result          jsonb,                    -- inline if small
  result_ref      text,                     -- opaque payload ref if large
  error           jsonb,
  status          text NOT NULL DEFAULT 'proposed' CHECK (status IN
                   ('proposed','allowed','blocked','awaiting_approval','running','executed','committed','failed','compensated','cancelled')),
  policy_result   jsonb,                    -- [{policy, version, outcome, message}]
  idempotency_key text,                     -- for write tools: hash(run_id, seq, group_seq, args)
  attempt         int  NOT NULL DEFAULT 0,
  model_name      text,
  tokens_in       int,
  tokens_out      int,
  cost_usd        numeric(12,6) NOT NULL DEFAULT 0,
  latency_ms      int,
  created_at      timestamptz NOT NULL DEFAULT now(),
  started_at      timestamptz,
  ended_at        timestamptz,
  UNIQUE (run_id, seq, group_seq)
);
CREATE INDEX steps_run       ON agentsql.steps (run_id, seq);
CREATE INDEX steps_tool_time ON agentsql.steps (tenant_id, tool_name, created_at DESC);
CREATE INDEX steps_status    ON agentsql.steps (status) WHERE status IN ('allowed','running','awaiting_approval');

CREATE TABLE agentsql.waits (
  wait_id      uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id    text NOT NULL,
  run_id       uuid NOT NULL REFERENCES agentsql.runs,
  step_id      uuid REFERENCES agentsql.steps,
  kind         text NOT NULL CHECK (kind IN ('approval','timer','event','child_runs')),
  spec         jsonb NOT NULL,              -- timer {fire_at} | event {topic, match} | child_runs {mode, n, run_ids}
  resolved     boolean NOT NULL DEFAULT false,
  resolution   jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  resolved_at  timestamptz
);
CREATE INDEX waits_open_timer ON agentsql.waits (((spec->>'fire_at')::timestamptz)) WHERE NOT resolved AND kind = 'timer';
CREATE INDEX waits_open_event ON agentsql.waits ((spec->>'topic')) WHERE NOT resolved AND kind = 'event';

CREATE TABLE agentsql.approvals (
  approval_id  uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id    text NOT NULL,
  run_id       uuid NOT NULL REFERENCES agentsql.runs,
  step_id      uuid NOT NULL REFERENCES agentsql.steps,
  policy_name  text NOT NULL,
  policy_version int NOT NULL,
  approver_role text,
  request      jsonb NOT NULL,              -- what is being approved: tool, args, reason, context summary
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied','expired')),
  decided_by   text,
  decision_reason text,
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  decided_at   timestamptz
);
CREATE INDEX approvals_pending ON agentsql.approvals (tenant_id, approver_role, created_at) WHERE status = 'pending';

CREATE TABLE agentsql.events (               -- external events: webhooks, logs, files landing
  event_id     uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id    text NOT NULL,
  topic        text NOT NULL,
  payload      jsonb,
  payload_ref  text,
  source       text,
  received_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX events_topic_time ON agentsql.events (tenant_id, topic, received_at DESC);

CREATE TABLE agentsql.outcomes (
  outcome_id   uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id    text NOT NULL,
  run_id       uuid NOT NULL REFERENCES agentsql.runs,
  success      boolean,
  score        numeric,                     -- 0..1 recommended
  feedback     text,
  labeled_by   text NOT NULL,               -- principal or 'auto:<eval>'
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outcomes_run ON agentsql.outcomes (run_id);

CREATE TABLE agentsql.executors (            -- liveness registry
  executor_id  text PRIMARY KEY,
  host         text,
  version      text,
  capabilities jsonb,                       -- tool kinds, providers, regions
  last_heartbeat timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE agentsql.payloads (             -- small-deployment payload store (PGlite/dev)
  payload_ref  text PRIMARY KEY,
  tenant_id    text NOT NULL,
  content      bytea NOT NULL,
  content_type text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
```

## 5. Memory tables (private to `memory` schema; accessed only through `memory.*` functions)

```sql
CREATE TABLE memory.scopes (
  scope_id      uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id     text NOT NULL,
  name          text NOT NULL,
  owner_kind    text NOT NULL CHECK (owner_kind IN ('agent','tenant','shared')),
  owner_name    text,
  options       jsonb NOT NULL DEFAULT '{}', -- extractor_model, embed_model, min_success, decay_days, promote_after
  UNIQUE (tenant_id, name)
);

CREATE TABLE memory.extraction_queue (       -- events-first: finished runs waiting for structure
  run_id        uuid PRIMARY KEY,
  tenant_id     text NOT NULL,
  scope_id      uuid NOT NULL REFERENCES memory.scopes,
  enqueued_at   timestamptz NOT NULL DEFAULT now(),
  attempts      int NOT NULL DEFAULT 0,
  status        text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','processing','done','failed','skipped'))
);

CREATE TABLE memory.scenarios (               -- normalized Gherkin scenarios (nodes of plan DAGs)
  scenario_id   uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id     text NOT NULL,
  scope_id      uuid NOT NULL REFERENCES memory.scopes,
  gherkin       text NOT NULL,              -- Given/When/Then, placeholders for constants
  canonical_hash bytea NOT NULL,            -- hash of normalized text
  tool_names    text[] NOT NULL DEFAULT '{}',
  embedding     vector(1024),               -- pgvector
  UNIQUE (scope_id, canonical_hash)
);

CREATE TABLE memory.plans (
  plan_id        uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id      text NOT NULL,
  scope_id       uuid NOT NULL REFERENCES memory.scopes,
  goal_text      text NOT NULL,             -- normalized goal
  goal_embedding vector(1024),
  plan_dag       jsonb NOT NULL,            -- {nodes:[{id, scenario_id}], edges:[{from,to,cond}]}
  canonical_hash bytea NOT NULL,            -- identical-match key
  structure_sig  bytea NOT NULL,            -- shape signature (tool sequence + DAG topology)
  status         text NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate','active','promoted','retired')),
  uses           int NOT NULL DEFAULT 0,
  successes      int NOT NULL DEFAULT 0,
  score          numeric NOT NULL DEFAULT 0, -- Bayesian success estimate with decay
  avg_cost_usd   numeric(12,6),
  avg_steps      numeric,
  last_used_at   timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (scope_id, canonical_hash)
);
CREATE INDEX plans_goal_vec ON memory.plans USING hnsw (goal_embedding vector_cosine_ops);
CREATE INDEX plans_struct   ON memory.plans (scope_id, structure_sig);

CREATE TABLE memory.plan_provenance (
  plan_id   uuid REFERENCES memory.plans ON DELETE CASCADE,
  run_id    uuid NOT NULL,                  -- source run (no FK: runs may be archived)
  success   boolean,
  PRIMARY KEY (plan_id, run_id)
);

CREATE TABLE memory.procedures (              -- per-tool "how it was used successfully"
  procedure_id uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id    text NOT NULL,
  scope_id     uuid NOT NULL REFERENCES memory.scopes,
  tool_name    text NOT NULL,
  context_text text NOT NULL,
  context_embedding vector(1024),
  args_template jsonb NOT NULL,
  successes    int NOT NULL DEFAULT 0,
  uses         int NOT NULL DEFAULT 0
);

CREATE TABLE memory.facts (
  fact_id      uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id    text NOT NULL,
  scope_id     uuid NOT NULL REFERENCES memory.scopes,
  subject      text NOT NULL,
  predicate    text NOT NULL,
  object       jsonb NOT NULL,
  confidence   numeric NOT NULL DEFAULT 1,
  source_run_id uuid,
  valid_from   timestamptz NOT NULL DEFAULT now(),
  valid_to     timestamptz,
  embedding    vector(1024)
);

CREATE TABLE memory.match_log (               -- for measuring reuse and memory quality
  match_id     uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id    text NOT NULL,
  run_id       uuid,
  mode         text NOT NULL,
  returned     jsonb NOT NULL,              -- [{plan_id, similarity, score}]
  chosen_plan  uuid,
  created_at   timestamptz NOT NULL DEFAULT now()
);
```

PGlite note: `vector` requires the pgvector PGlite extension; HNSW indexes are supported by pgvector ≥0.5.

## 6. Audit
- `agentsql.runs`, `steps`, `approvals`, `outcomes` are **append/transition-only**: an `immutability` trigger forbids `DELETE` and forbids `UPDATE` of terminal rows except by `agentsql_admin` retention jobs.
- Allowed transitions are enforced by a `status_transition` trigger (see 05 §2–3).
- Catalog changes are versioned (new row per version, `is_current` flag); old versions are never deleted while referenced by runs.
- `agentsql_audit.outbox` (append-only) receives a row per terminal run for CDC export:
```sql
CREATE TABLE agentsql_audit.outbox (
  seq        bigserial PRIMARY KEY,
  tenant_id  text NOT NULL,
  run_id     uuid NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('run_finished','approval_decided','policy_changed','agent_changed')),
  payload    jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
```

## 7. Row-level security
Every runtime and memory table has `tenant_id` and an RLS policy:
```sql
ALTER TABLE agentsql.runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON agentsql.runs
  USING (tenant_id = current_setting('agentsql.tenant_id', true));
-- invokers see only their own runs unless they hold audit privilege
CREATE POLICY invoker_visibility ON agentsql.runs FOR SELECT
  USING (invoker = current_setting('agentsql.principal', true)
         OR agentsql.has_privilege('audit', 'agent', agent_name));
```
The executor sets `agentsql.tenant_id` (and, for SQL tools, the invoker's role and `agentsql.principal`) per transaction with `SET LOCAL`.

## 8. Partitioning and retention (Postgres production)
- `steps`, `events`, `outcomes`, `approvals`: range-partitioned by `created_at` (monthly default) and optionally hash-subpartitioned by `tenant_id`.
- `runs`: partitioned by `created_at`; active runs live in recent partitions.
- Retention jobs move terminal runs older than N days (default 30) to Iceberg via the outbox, then drop partitions. `memory.plan_provenance` keeps `run_id` without an FK for this reason.
- `thought` retention MAY be shorter than other columns (configurable redaction after N days).

## 9. Key views
| View | Purpose |
|---|---|
| `agentsql.v_agents`, `v_tools`, `v_policies`, `v_budgets` | Current catalog (SHOW) |
| `agentsql.v_runs` | Runs with agent, status, cost, duration, plan source |
| `agentsql.v_run_tree` | Recursive tree per root run with rolled-up cost/status |
| `agentsql.v_approvals_pending` | Approver inbox (RLS by approver role) |
| `agentsql.v_failures` | Failed/blocked steps with policy and error reasons |
| `agentsql.v_budget_usage` | Current usage vs limits |
| `memory.v_plan_stats` | Plan reuse, success, cost (via API role only) |

## Addendum (0.2.4): tool kinds

`agentsql.tools.kind` is one of `sql`, `mcp`, `http`, `agent`, `code` or `function`.

- **`function` targets:** `{"lambda": …}`, `{"http": {"url", "method", "signing_secret", "headers"}}` or `{"command", "cwd"}`. Exactly one is allowed (`AS104`).
- **`code` tools:** `sandbox.language` is `javascript` (default) or `python`; `sandbox.timeout_ms` defaults to 2000 for JavaScript and 5000 for Python; `sandbox.memory_mb` applies to JavaScript.
