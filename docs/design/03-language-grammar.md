# 03 — Language and Grammar

Agentgres has **two surfaces over one semantics**:

| Level | Surface | Ships | Works on |
|---|---|---|---|
| **L1** | SQL functions in `agentsql.*` / `memory.*` (plain Postgres) | MVP | PGlite, any Postgres, managed services that restrict extensions |
| **L2** | Native statements (`CREATE AGENT`, `RUN`, …) | Later | Agentgres front end (proxy/CLI that rewrites L2 to L1), optional parser extension |

**Rule:** every L2 statement MUST have an exact L1 equivalent. L2 is syntax sugar; behaviour is defined by L1.

---

## 1. Lexical conventions
- Identifiers: Postgres rules; optionally schema-qualified (`sales.refund_agent`).
- Strings: `'…'`; long text uses dollar quoting `$$ … $$`.
- Durations: Postgres `INTERVAL` literals (`INTERVAL '2 hours'`).
- Money: `<number> USD`.
- JSON: Postgres `jsonb` literals or `jsonb_build_object(...)`.
- Comments: `--` and `/* */`. Hints use `/*+ … */` (reserved for future use).

## 2. Type system for tool parameters and outputs
Tool parameters and agent outputs use a small type set that maps to both Postgres types and JSON Schema (sent to the model):

| Agentgres type | Postgres | JSON Schema |
|---|---|---|
| `TEXT` | `text` | `string` |
| `INT` / `BIGINT` | `integer` / `bigint` | `integer` |
| `NUMERIC[(p,s)]` | `numeric` | `number` |
| `BOOLEAN` | `boolean` | `boolean` |
| `DATE`, `TIMESTAMPTZ` | same | `string` + `format` |
| `JSONB` | `jsonb` | `object` |
| `TEXT[]`, etc. | arrays | `array` |
| `ENUM('a','b')` | `text` + `CHECK` | `enum` |

Columns MAY carry `NOT NULL`, `DEFAULT`, `CHECK (expr)` and `DESCRIPTION '…'` (passed to the model).

---

## 3. L2 grammar (EBNF)

```ebnf
statement        = create_model | alter_model | drop_object
                 | create_tool | alter_tool
                 | create_agent | alter_agent
                 | create_policy | alter_policy
                 | create_budget
                 | create_principal | grant_stmt | revoke_stmt
                 | create_eval | run_eval
                 | create_memory_scope
                 | create_agent_trigger | create_schedule
                 | run_stmt | replay_stmt | cancel_stmt
                 | approval_stmt | feedback_stmt
                 | match_stmt
                 | show_stmt | describe_stmt
                 | set_stmt ;

(* ---------- Models ---------- *)
create_model     = "CREATE" ["OR REPLACE"] "MODEL" name
                   "PROVIDER" string
                   ["WITH" "(" option_list ")"]
                   ["SECRET" string] ;
alter_model      = "ALTER" "MODEL" name ("SET" "(" option_list ")" | "SECRET" string) ;

(* ---------- Tools ---------- *)
create_tool      = "CREATE" ["OR REPLACE"] "TOOL" name "(" [param_list] ")"
                   "DESCRIPTION" string
                   ["RETURNS" return_spec]
                   ["SIDE_EFFECT" ("READ" | "WRITE")]
                   ["IDEMPOTENT" ("BY" "KEY" | "NATURALLY") ]
                   ["COMPENSATE" "WITH" name]
                   ["TIMEOUT" interval]
                   ["MAX_CONCURRENCY" integer]
                   ["RETRY" "(" option_list ")"]
                   tool_body ;
tool_body        = "AS" dollar_string                         (* SQL tool *)
                 | "CALL" "MCP" string "TOOL" string          (* MCP tool *)
                 | "CALL" "HTTP" http_spec                    (* HTTP tool *)
                 | "CALL" "AGENT" name ["WITH" "(" option_list ")"] ; (* subagent *)
http_spec        = ("GET" | "POST" | "PUT" | "PATCH" | "DELETE") string
                   ["HEADERS" json] ["BODY" json] ["SECRET" string] ;
param_list       = param {"," param} ;
param            = ident type {param_constraint} ;
param_constraint = "NOT NULL" | "DEFAULT" expr | "CHECK" "(" expr ")" | "DESCRIPTION" string ;
return_spec      = "TABLE" ["(" column_list ")"] | type | "JSONB" ;
alter_tool       = "ALTER" "TOOL" name ("SET" tool_attr | "RENAME" "TO" name) ;

(* ---------- Agents ---------- *)
create_agent     = "CREATE" ["OR REPLACE"] "AGENT" name
                   "MODEL" name
                   ["PLANNER" "MODEL" name]
                   "INSTRUCTIONS" dollar_string
                   "TOOLS" "(" name {"," name} ")"
                   ["OUTPUT" "(" output_col {"," output_col} ")"]
                   ["MEMORY" name ["MODE" memory_mode]]
                   ["MAX_STEPS" integer]
                   ["MAX_DEPTH" integer]
                   ["MAX_FANOUT" integer]
                   ["BUDGET" money "PER" "RUN"]
                   ["TIMEOUT" interval]
                   ["CONTEXT" "(" option_list ")"]
                   ["DESCRIPTION" string] ;
output_col       = ident type {param_constraint} ;
memory_mode      = "OFF" | "READ" | "READ_WRITE" ;
alter_agent      = "ALTER" "AGENT" name
                   ( "SET" agent_attr
                   | "ADD" "TOOL" name | "DROP" "TOOL" name
                   ) ["REQUIRE" "EVAL" name comparator number] ;

(* ---------- Policies ---------- *)
create_policy    = "CREATE" ["OR REPLACE"] "POLICY" name
                   "ON" policy_target
                   policy_phase
                   "CHECK" "(" sql_expr ")"
                   ["ON" "FAIL" policy_action]
                   ["MESSAGE" string]
                   ["PRIORITY" integer]
                   ["INHERIT" ("TRUE" | "FALSE")] ;
policy_target    = "AGENT" name | "TOOL" name | "ALL" "AGENTS" | "TENANT" string ;
policy_phase     = "ON" "RUN" "START"
                 | "BEFORE" "TOOL" (name | "ANY")
                 | "BEFORE" "OUTPUT"
                 | "BEFORE" "MEMORY" "WRITE" ;
policy_action    = "DENY" | "REQUIRE" "APPROVAL" ["FROM" role_name] ["EXPIRES" interval] | "WARN" ;
alter_policy     = "ALTER" "POLICY" name ("ENABLE" | "DISABLE" | "SET" policy_attr) ;

(* ---------- Budgets ---------- *)
create_budget    = "CREATE" "BUDGET" name "ON" budget_scope
                   "LIMIT" (money | integer "TOKENS" | integer "STEPS")
                   "PER" ("RUN" | "DAY" | "WEEK" | "MONTH")
                   ["ON" "EXCEED" ("DENY" | "REQUIRE" "APPROVAL" | "WARN")] ;
budget_scope     = "AGENT" name | "PRINCIPAL" name | "TENANT" string | "TAG" string "=" string ;

(* ---------- Principals and grants ---------- *)
create_principal = "CREATE" "PRINCIPAL" name "TYPE" ("USER" | "SERVICE" | "AGENT")
                   ["WITH" "(" option_list ")"] ;
grant_stmt       = "GRANT" privilege {"," privilege} "ON" grant_object "TO" name
                   ["WHERE" sql_expr] ;
privilege        = "RUN" | "DEFINE" | "APPROVE" | "AUDIT" | "REPLAY" | "MEMORY" "READ" | "MEMORY" "WRITE" ;
grant_object     = "AGENT" name | "ALL" "AGENTS" | "TOOL" name | "MEMORY" "SCOPE" name ;
revoke_stmt      = "REVOKE" privilege {"," privilege} "ON" grant_object "FROM" name ;

(* ---------- Evals ---------- *)
create_eval      = "CREATE" ["OR REPLACE"] "EVAL" name "ON" "AGENT" name
                   "AS" select_stmt ;                 (* must return one numeric column *)
run_eval         = "RUN" "EVAL" name ["WITH" "(" option_list ")"] ;

(* ---------- Memory ---------- *)
create_memory_scope = "CREATE" "MEMORY" "SCOPE" name
                   ["FOR" ("AGENT" name | "TENANT" string | "SHARED")]
                   ["WITH" "(" option_list ")"] ;     (* embed_model, extractor_model, min_success, decay *)
match_stmt       = "MATCH" "PLAN" "FOR" string
                   ["IN" "SCOPE" name]
                   ["MODE" ("IDENTICAL" | "CLOSEST" | "STRUCTURAL" | "IDENTICAL_THEN_CLOSEST")]
                   ["MIN_SUCCESS" number] ["LIMIT" integer] ;

(* ---------- Triggers and schedules ---------- *)
create_agent_trigger = "CREATE" "AGENT" "TRIGGER" name
                   "AFTER" ("INSERT" | "UPDATE") "ON" table_name
                   ["FOR" "EACH" "ROW"] ["WHEN" "(" sql_expr ")"]
                   "EXECUTE" "RUN" name "(" expr ")" ["ASYNC"] ;
create_schedule  = "CREATE" "SCHEDULE" name "EVERY" (interval | cron_string)
                   "EXECUTE" "RUN" name "(" expr ")" ;

(* ---------- Execution ---------- *)
run_stmt         = "RUN" name "(" expr ")" ["WITH" "(" run_option_list ")"] ;
                   (* usable as a table expression: SELECT * FROM RUN a(...);
                      and with LATERAL: CROSS JOIN LATERAL RUN a(t.col) AS r *)
run_option_list  = run_option {"," run_option} ;
run_option       = "WAIT" "=" ("TRUE" | "FALSE")
                 | "TIMEOUT" "=" interval
                 | "BUDGET" "=" money
                 | "PRIORITY" "=" ("INTERACTIVE" | "BATCH")
                 | "MODEL" "=" name
                 | "MEMORY" "=" memory_mode
                 | "TAGS" "=" json
                 | "IDEMPOTENCY_KEY" "=" string ;
replay_stmt      = "REPLAY" "RUN" string ["WITH" "(" replay_option_list ")"] ["DIFF"] ;
replay_option_list = replay_option {"," replay_option} ;
replay_option    = "MODEL" "=" name | "INSTRUCTIONS" "=" dollar_string
                 | "AGENT_VERSION" "=" integer | "STUB_TOOLS" "=" ("TRUE" | "FALSE")
                 | "FROM_STEP" "=" integer ;
cancel_stmt      = "CANCEL" "RUN" string ["CASCADE"] ["REASON" string] ;

(* ---------- Approvals and feedback ---------- *)
approval_stmt    = ("APPROVE" | "DENY") "STEP" string ["REASON" string] ;
feedback_stmt    = "RATE" "RUN" string "SCORE" number ["SUCCESS" ("TRUE"|"FALSE")] ["COMMENT" string] ;

(* ---------- Introspection ---------- *)
show_stmt        = "SHOW" ("MODELS" | "TOOLS" | "AGENTS" | "POLICIES" | "BUDGETS" | "EVALS"
                          | "RUNS" | "APPROVALS" | "MEMORY" "SCOPES")
                   ["WHERE" sql_expr] ;
describe_stmt    = "DESCRIBE" ("MODEL" | "TOOL" | "AGENT" | "POLICY" | "RUN") (name | string) ;
set_stmt         = "SET" "AGENTSQL." ident "=" literal ;   (* session settings, e.g. tenant *)

(* ---------- Shared ---------- *)
drop_object      = "DROP" ("MODEL"|"TOOL"|"AGENT"|"POLICY"|"BUDGET"|"EVAL"|"MEMORY" "SCOPE"|"SCHEDULE"|"AGENT" "TRIGGER")
                   ["IF" "EXISTS"] name ["CASCADE"] ;
option_list      = option {"," option} ;
option           = ident "=" literal ;
money            = number "USD" ;
comparator       = ">=" | ">" | "<=" | "<" | "=" ;
```

### 3.1 Policy expression context
Inside `CHECK (...)`, these bind variables are available (L1 passes them as a `jsonb` context):

| Variable | Type | Meaning |
|---|---|---|
| `:run_id`, `:root_run_id`, `:parent_run_id` | uuid | Run identity |
| `:agent`, `:agent_version` | text, int | Agent |
| `:tool` | text | Tool being called (`before_tool`) |
| `:args` / `:<param>` | jsonb / typed | Tool arguments; each parameter also by name, e.g. `:amount` |
| `:output` / `:<col>` | jsonb / typed | Proposed final output (`before_output`), e.g. `:reason` |
| `:invoker`, `:tenant_id` | text | Principal and tenant |
| `:step_seq` | int | Step number |
| `:memory_item` | jsonb | Item being written (`before_memory_write`) |

Built-in functions (see 06 §4): `approval_granted()`, `spent_usd(scope)`, `tokens_used(scope)`, `step_exists(tool, predicate)`, `contains_pii(text)`, `contains_secret(text)`, `run_depth()`, `fanout_count()`, `invoker_has_role(role)`, `judge_passed(judge_name)`.

---

## 4. L1 function surface (MVP)

All functions live in schema `agentsql` unless noted. Full signatures, returns and errors are in 08.

| L2 statement | L1 function |
|---|---|
| `CREATE MODEL` | `agentsql.create_model(name, provider, options jsonb, secret_ref text)` |
| `CREATE TOOL … AS $$sql$$` | `agentsql.create_tool(name, kind => 'sql', params jsonb, description, body text, options jsonb)` |
| `CREATE TOOL … CALL MCP` | `agentsql.create_tool(name, kind => 'mcp', params, description, target => jsonb {server, tool}, options)` |
| `CREATE TOOL … CALL HTTP` | `agentsql.create_tool(name, kind => 'http', …, target => jsonb {method, url, headers, body, secret_ref})` |
| `CREATE TOOL … CALL AGENT` | `agentsql.create_tool(name, kind => 'agent', …, target => jsonb {agent, options})` |
| `CREATE AGENT` | `agentsql.create_agent(name, model, instructions, tools text[], output_schema jsonb, options jsonb)` |
| `ALTER AGENT … REQUIRE EVAL` | `agentsql.alter_agent(name, changes jsonb, require_eval => jsonb {eval, op, threshold})` |
| `CREATE POLICY` | `agentsql.create_policy(name, target jsonb, phase, check_sql text, on_fail, options jsonb)` |
| `CREATE BUDGET` | `agentsql.create_budget(name, scope jsonb, limit_value numeric, unit, period, on_exceed)` |
| `CREATE PRINCIPAL` | `agentsql.create_principal(name, kind, options)` |
| `GRANT` / `REVOKE` | `agentsql.grant(privilege, object jsonb, principal, where_sql)` / `agentsql.revoke(...)` |
| `CREATE EVAL` / `RUN EVAL` | `agentsql.create_eval(name, agent, query_sql)` / `agentsql.run_eval(name, options)` |
| `CREATE MEMORY SCOPE` | `memory.create_scope(name, owner jsonb, options jsonb)` |
| `MATCH PLAN` | `memory.match_plan(goal, scope, mode, min_success, k)` |
| `CREATE AGENT TRIGGER` | `agentsql.create_agent_trigger(name, table, event, when_sql, agent, input_sql, async)` |
| `CREATE SCHEDULE` | `agentsql.create_schedule(name, cron_or_interval, agent, input jsonb)` |
| `RUN a(x) WITH (...)` | `agentsql.run_agent(agent, input jsonb, options jsonb)` (set-returning when `wait = true`) |
| `REPLAY RUN … DIFF` | `agentsql.replay_run(run_id, overrides jsonb, diff boolean)` |
| `CANCEL RUN` | `agentsql.cancel_run(run_id, cascade, reason)` |
| `APPROVE / DENY STEP` | `agentsql.decide_approval(approval_id or step_id, decision, reason)` |
| `RATE RUN` | `agentsql.record_outcome(run_id, score, success, comment, labeled_by)` |
| `SHOW … / DESCRIBE …` | Views: `agentsql.v_agents`, `v_tools`, `v_policies`, `v_runs`, `v_approvals`, …; `agentsql.describe(kind, name)` |

---

## 5. Worked examples (both surfaces)

### 5.1 Models
```sql
-- L2
CREATE MODEL claude PROVIDER 'anthropic'
  WITH (name = 'claude-sonnet-5-5', temperature = 0.2, max_tokens = 4000)
  SECRET 'vault://llm/anthropic';
CREATE MODEL cheap PROVIDER 'local' WITH (name = 'small-instruct');

-- L1
SELECT agentsql.create_model('claude', 'anthropic',
  '{"name":"claude-sonnet-5-5","temperature":0.2,"max_tokens":4000}', 'vault://llm/anthropic');
```

### 5.2 Tools
```sql
CREATE TOOL get_order(order_id TEXT NOT NULL DESCRIPTION 'Order ID like A-1042')
  DESCRIPTION 'Fetch order, customer tier and payment status'
  RETURNS TABLE (id TEXT, amount NUMERIC, status TEXT, tier TEXT, lifetime_value NUMERIC)
  SIDE_EFFECT READ
  AS $$
    SELECT o.id, o.amount, o.status, c.tier, c.lifetime_value
    FROM orders o JOIN customers c ON c.id = o.customer_id
    WHERE o.id = :order_id
  $$;

CREATE TOOL issue_refund(order_id TEXT NOT NULL, amount NUMERIC NOT NULL CHECK (amount > 0))
  DESCRIPTION 'Issue a refund through the payments API'
  SIDE_EFFECT WRITE
  IDEMPOTENT BY KEY
  COMPENSATE WITH reverse_refund
  TIMEOUT INTERVAL '30 seconds'
  MAX_CONCURRENCY 20
  CALL MCP 'payments' TOOL 'refund';

CREATE TOOL fraud_check(order_id TEXT NOT NULL)
  DESCRIPTION 'Ask the fraud agent for a risk score between 0 and 1'
  RETURNS JSONB
  CALL AGENT fraud_agent;
```

### 5.3 Agent
```sql
CREATE AGENT refund_agent
  MODEL claude
  INSTRUCTIONS $$
    You handle refund requests. Verify the order, check fraud risk,
    then approve, deny, or escalate. Explain your decision in one sentence.
  $$
  TOOLS (get_order, fraud_check, issue_refund)
  OUTPUT (decision ENUM('approve','deny','escalate') NOT NULL,
          reason   TEXT NOT NULL,
          amount   NUMERIC)
  MEMORY refund_memory MODE READ_WRITE
  MAX_STEPS 8
  MAX_DEPTH 2
  BUDGET 0.50 USD PER RUN
  TIMEOUT INTERVAL '2 days';
```

### 5.4 Policies
```sql
CREATE POLICY refund_cap ON AGENT refund_agent
  BEFORE TOOL issue_refund
  CHECK (:amount <= 500 OR approval_granted())
  ON FAIL REQUIRE APPROVAL FROM finance_approver EXPIRES INTERVAL '24 hours'
  MESSAGE 'Refunds over $500 need finance approval';

CREATE POLICY fraud_first ON AGENT refund_agent
  BEFORE TOOL issue_refund
  CHECK (step_exists('fraud_check', $$ (result->>'risk')::numeric < 0.3 $$))
  ON FAIL DENY
  MESSAGE 'Run fraud_check first; risk must be below 0.3';

CREATE POLICY no_pii_out ON AGENT refund_agent
  BEFORE OUTPUT
  CHECK (NOT contains_pii(:reason))
  ON FAIL DENY;

CREATE POLICY no_secrets_in_memory ON ALL AGENTS
  BEFORE MEMORY WRITE
  CHECK (NOT contains_secret(:memory_item::text) AND NOT contains_pii(:memory_item::text))
  ON FAIL DENY;
```

### 5.5 Budgets, principals, grants
```sql
CREATE BUDGET team_support ON TAG 'team' = 'support' LIMIT 2000 USD PER MONTH ON EXCEED REQUIRE APPROVAL;
CREATE PRINCIPAL provisioner_bot TYPE AGENT;
GRANT RUN ON AGENT refund_agent TO support_team;
GRANT APPROVE ON AGENT refund_agent TO finance_approver;
GRANT RUN ON AGENT refund_agent TO provisioner_bot WHERE (:input->>'region') = 'us';
```

### 5.6 Running
```sql
-- single, synchronous
SELECT * FROM RUN refund_agent('Customer says order A-1042 arrived broken');

-- set-based
INSERT INTO refund_decisions
SELECT t.ticket_id, r.decision, r.reason, r.amount
FROM support_tickets t
CROSS JOIN LATERAL RUN refund_agent(t.body) WITH (PRIORITY = BATCH) AS r
WHERE t.category = 'refund' AND t.status = 'open';

-- event-driven
CREATE AGENT TRIGGER auto_refund
  AFTER INSERT ON support_tickets FOR EACH ROW
  WHEN (NEW.category = 'refund')
  EXECUTE RUN refund_agent(NEW.body) ASYNC;

-- scheduled
CREATE SCHEDULE nightly_log_mining EVERY '0 2 * * *'
  EXECUTE RUN log_miner('{"window":"24h"}');

-- L1 equivalent of async run
SELECT agentsql.run_agent('refund_agent', '"Order A-1042 arrived broken"', '{"wait": false}');
```

### 5.7 Evals, replay, approvals, feedback
```sql
CREATE EVAL refund_accuracy ON AGENT refund_agent AS
  SELECT avg(((r.output->>'decision') = g.expected_decision)::int)::numeric
  FROM golden_refunds g
  CROSS JOIN LATERAL RUN refund_agent(g.input) WITH (MEMORY = OFF) AS r;

ALTER AGENT refund_agent SET INSTRUCTIONS $$ …v2… $$
  REQUIRE EVAL refund_accuracy >= 0.92;

REPLAY RUN '01J…8F21' WITH (MODEL = cheap, STUB_TOOLS = TRUE) DIFF;
APPROVE STEP '01J…AB12' REASON 'Verified damage photos';
RATE RUN '01J…8F21' SCORE 1.0 SUCCESS TRUE;
```

### 5.8 Memory
```sql
CREATE MEMORY SCOPE refund_memory FOR AGENT refund_agent
  WITH (extractor_model = 'cheap', embed_model = 'embed-small', min_success = 0.8, decay_days = 90);

MATCH PLAN FOR 'refund for damaged item, gold tier'
  IN SCOPE refund_memory MODE IDENTICAL_THEN_CLOSEST MIN_SUCCESS 0.8 LIMIT 3;
```

## 5a. Extensions defined elsewhere
- **Sandboxing grammar** (`SANDBOX =` run option, `RUN CODE` tools, `SANDBOX (...)`, `CREATE MOCK`, `CREATE ENVIRONMENT`, `REQUIRE SHADOW`, `PROMOTE AGENT`, `SHOW SANDBOX DIFF`): see 13 §9.
- **Evaluation grammar** (`CREATE EVAL DATASET`, `ADD CASE`, `CREATE SCORER`, `CREATE EVAL … USING DATASET`, `CREATE EVAL SUITE`, `RUN EVAL … COMPARE TO`, `CREATE POLICY TEST`, `TEST POLICIES`, `CREATE MONITOR`): see 14 §4.
- Policy context gains `:sandbox_mode` and `:environment`; built-ins gain `agent_version_promoted()`, `tool_kind(tool)`, `tool_sandbox(tool)`.

## 6. Reserved words
`AGENT, AGENTS, APPROVAL, APPROVE, ASYNC, BUDGET, CANCEL, CASE, CLOSEST, CODE, COMPENSATE, DATASET, DENY, ENVIRONMENT, EVAL, FORK, IDEMPOTENT, IDENTICAL, INSTRUCTIONS, MATCH, MAX_CONCURRENCY, MAX_DEPTH, MAX_FANOUT, MAX_STEPS, MEMORY, MOCK, MODEL, MONITOR, PLAN, PLANNER, POLICY, PRINCIPAL, PROMOTE, PROVIDER, RATE, REPLAY, RUN, SANDBOX, SCHEDULE, SCOPE, SCORER, SCORERS, SHADOW, SIDE_EFFECT, STRUCTURAL, STUB, STUB_TOOLS, SUITE, TOOL, TOOLS`. In L1 none are reserved (plain function calls).

## 7. Open grammar questions
1. Should `OUTPUT` support nested objects/arrays directly or via `JSONB` + JSON Schema option?
2. Cedar import (`CREATE POLICY … USING CEDAR $$…$$`) for AWS interoperability?
3. A `PLAN` hint to force a specific stored plan (`RUN a(x) WITH (PLAN = '<plan_id>')`)?
4. Should `RUN` inside a transaction block be allowed with `WAIT = TRUE` (risk of long-held locks)? Proposed: error unless `WAIT = FALSE`.

## Addendum (0.2.4): function tools and Python code tools

```sql
CREATE TOOL name KIND function [PARAMS (…)] [DESCRIPTION '…']
  TARGET LAMBDA 'function name or ARN'
       | TARGET HTTP [method] 'url'          -- with WITH (signing_secret = 'env:VAR', headers = JSON '{…}')
       | TARGET COMMAND 'shell command'      -- development; WITH (cwd = '/path')
  [WITH (side_effect = read|write, idempotency = none|key|natural, timeout_ms = n, retry = JSON '{…}')];

CREATE TOOL name KIND code [PARAMS (…)] [AS $$python or javascript$$] WITH (language = python|javascript, timeout_ms = n);
```

For `KIND function`, `TARGET HTTP` produces `{"http": {"method", "url", …}}`, and `signing_secret` and `headers` move into it. For `KIND http` it keeps its existing meaning: a URL template called directly. The full reference is in [docs/tools.md](../tools.md) and [docs/native-sql.md](../native-sql.md).
