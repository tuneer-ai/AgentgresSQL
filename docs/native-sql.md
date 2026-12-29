# Agentgres statements: `CREATE AGENT`, `RUN AGENT` and friends

`agentsql-proxy` lets any Postgres client (psql, DBeaver, JDBC, node-postgres, BI tools) use Agentgres statements directly:

```sql
CREATE AGENT refund_agent MODEL claude TOOLS (get_order, fraud_check, issue_refund)
  INSTRUCTIONS 'You handle refund requests.'
  OUTPUT (decision text CHECK IN ('approve', 'deny', 'escalate'), reason text, amount numeric OPTIONAL)
  WITH (memory_scope = 'refund_memory', max_steps = 10, budget_usd = 0.5, plan_first, self_check);

RUN AGENT refund_agent WITH INPUT 'Order A-1042 arrived broken';
```

## How it works

```
psql / any Postgres client
   │  Postgres wire protocol
agentsql-proxy
   ├─ Agentgres statement → parsed with DataFusion's SQL parser → the Agentgres call it means → Postgres
   └─ anything else       → forwarded byte for byte → Postgres
```

- The proxy rewrites the SQL text of simple queries and of `Parse` messages (extended protocol). Every other message, including authentication, results, errors, `COPY` and notifications, is forwarded unchanged.
- Each client gets its own Postgres connection, so sessions and transactions behave as usual. `BEGIN; CREATE AGENT …; CREATE POLICY …; COMMIT;` is one transaction.
- Statements become calls into the Agentgres schema and run in Postgres, so the policy gate, versioning and validation apply exactly as they do from Studio or TypeScript. The proxy never executes anything on its own.
- Ordinary SQL is never reinterpreted. A statement is only translated when it starts with Agentgres syntax. Postgres statements that share a keyword stay with Postgres: `CREATE POLICY p ON accounts …` (row-level security) and `SHOW search_path` are passed through.
- A malformed Agentgres statement produces a normal Postgres syntax error (SQLSTATE `42601`) with the position, and the session carries on.
- Parsing uses DataFusion's `DFParser` (Apache DataFusion's SQL front end, built on sqlparser-rs) with the PostgreSQL dialect.

## Running it

For a full walkthrough with Postgres, the executor and test scenarios, see [testing-on-mac.md](testing-on-mac.md).

```bash
cd proxy && cargo build --release
./target/release/agentsql-proxy --listen 127.0.0.1:6432 --upstream 127.0.0.1:5432 [--verbose]
psql "postgres://user:pass@127.0.0.1:6432/mydb"
```

| Option | Environment | Default |
|---|---|---|
| `--listen` | `AGENTSQL_PROXY_LISTEN` | `127.0.0.1:6432` |
| `--upstream` | `AGENTSQL_PROXY_UPSTREAM` | `127.0.0.1:5432` |
| `--verbose` | `AGENTSQL_PROXY_VERBOSE=1` | off (logs every rewrite to stderr) |
| `--tls-cert`, `--tls-key` | `AGENTSQL_PROXY_TLS_CERT`, `AGENTSQL_PROXY_TLS_KEY` | off. With both set (PEM files), clients can connect over TLS |
| `--require-tls` | `AGENTSQL_PROXY_REQUIRE_TLS=1` | off. Refuses clients that don't use TLS (error `28000`) |
| `--upstream-tls` | `AGENTSQL_PROXY_UPSTREAM_TLS` | `disable`. Use `require` (encrypt) or `verify-full` (encrypt and verify certificate and host name) |
| `--upstream-ca` | `AGENTSQL_PROXY_UPSTREAM_CA` | system CAs. A PEM bundle for `verify-full`, such as the Amazon RDS global bundle |
| `--upstream-tls-name` | `AGENTSQL_PROXY_UPSTREAM_TLS_NAME` | the upstream host. The certificate name to verify |

Use your normal Postgres user and password: authentication is done by Postgres itself. The database needs the Agentgres schema (`agentsql migrate`; see [migrations](migrations.md)). Migrations can go through the proxy too.

To check a statement without a database (it prints what it's translated to, or the syntax error):

```bash
agentsql-proxy translate "RUN AGENT refund_agent WITH INPUT 'Order A-1042 arrived broken'"
```

### TLS

Postgres clients start in plain text and switch to TLS after asking, so the proxy handles TLS itself. A load balancer in front can't terminate it.

```bash
agentsql-proxy --listen 0.0.0.0:6432 --upstream mydb.xxxx.us-east-1.rds.amazonaws.com:5432 \
  --tls-cert server.crt --tls-key server.key --require-tls \
  --upstream-tls verify-full --upstream-ca global-bundle.pem
psql "postgres://user@proxy.example.com:6432/mydb?sslmode=verify-full&sslrootcert=ca.crt"
```

- **Clients:** with a certificate configured, clients that ask for TLS get it (`sslmode=require` or `verify-full`). With `--require-tls`, everyone must.
- **Postgres:** `--upstream-tls` encrypts the connection to Postgres. Amazon RDS for PostgreSQL 15 and later requires it by default (`rds.force_ssl`). Use `verify-full` with the [RDS CA bundle](https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem).
- **GSSAPI encryption** isn't supported. Clients fall back to TLS or plain text.

**Limits in this version:**
- `PGlite` (embedded mode) can't use the proxy. In Node, use the TypeScript client.

## Grammar

Keywords are case-insensitive. Unquoted names are folded to lower case, as in Postgres. Clauses after the name may come in any order. Strings are `'…'`, `E'…'` or `$$…$$`. Anywhere a string value is expected, a bind parameter (`$1`) also works, except inside `WITH (…)`, `PARAMS` and `OUTPUT`.

### Options: `WITH (…)`

```
WITH ( key [= value] [, …] )
value := number | 'string' | identifier | true | false | null | JSON '…' | ( value, … )
```

A bare key means `true`: `WITH (plan_first, self_check)`. Identifiers are strings: `side_effect = write`. Use `JSON '…'` for nested values: `checks = JSON '[{"name": "positive", "sql": "(:output->>''amount'')::numeric >= 0"}]'`.

### Types in `PARAMS` and `OUTPUT`

| SQL type | JSON-schema type |
|---|---|
| `text`, `varchar(n)`, `uuid`, `date`, `timestamp`, `timestamptz` | string |
| `int`, `integer`, `bigint`, `smallint` | integer |
| `numeric`, `decimal`, `float`, `real`, `double precision` | number |
| `boolean` | boolean |
| `jsonb`, `json`, `object` | object |
| any type with `[]`, or `array` | array |

A field is `name type [OPTIONAL | REQUIRED | NOT NULL] [DESCRIPTION 'text'] [CHECK IN ('a', 'b')]`. Fields are required unless marked `OPTIONAL`.

### Models

```sql
CREATE [OR REPLACE] MODEL [IF NOT EXISTS] name PROVIDER provider [WITH (…)] [SECRET 'env:VAR']
```

```sql
CREATE MODEL claude PROVIDER anthropic WITH (name = 'claude-sonnet-5-5', max_tokens = 4096) SECRET 'env:ANTHROPIC_API_KEY';
CREATE MODEL IF NOT EXISTS claude PROVIDER bedrock WITH (region = 'us-east-2', model_id = 'us.anthropic.claude-sonnet-4-5-v1');
```

**OpenRouter and other Anthropic-compatible services.** The `anthropic` provider speaks the Anthropic Messages API, which OpenRouter also serves at `https://openrouter.ai/api`. Give the model its address and its own key, and name the model the way the service does:

```sql
CREATE MODEL sonnet_or PROVIDER anthropic WITH (name = 'anthropic/claude-sonnet-4.5', base_url = 'https://openrouter.ai/api') SECRET 'env:OPENROUTER_API_KEY';
```

`base_url` is used only with the model's own `SECRET`, so the executor's `ANTHROPIC_API_KEY` is never sent to an address a model names. To send every `anthropic` model somewhere else, set `ANTHROPIC_BASE_URL` where the executor runs (the desktop app has it in **API keys**). In an enforced tenant, list the key with the service's host in `AGENTSQL_SECRET_ENV` (`OPENROUTER_API_KEY@openrouter.ai`).

`SECRET` names an environment variable where the executor runs, as `env:NAME`. The key itself is refused (`AS100`): it would stay in SQL history and logs.

With `IF NOT EXISTS` nothing happens when the tenant already has a model of that name (exports use it, so importing never replaces the target's own model).

### Memory scopes

```sql
CREATE MEMORY SCOPE [IF NOT EXISTS] name [WITH (…)]
```

```sql
CREATE MEMORY SCOPE IF NOT EXISTS refund_memory WITH (min_success = 0.7, extractor_model = haiku);
```

The options are those of [memory](memory.md).

### Tools

```sql
CREATE [OR REPLACE] TOOL name KIND sql | http | mcp | agent | code | function
  [PARAMS (field, …)]
  [DESCRIPTION 'text']
  [AS 'body' | AS $$body$$]
  [TARGET AGENT agent | TARGET MCP server.tool | TARGET HTTP method 'url' | TARGET LAMBDA 'arn'
   | TARGET COMMAND 'cmd' | TARGET [JSON] '{…}']
  [WITH (side_effect = read|write, idempotency = none|key|natural, timeout_ms = n, retry = JSON '{…}',
         max_result_bytes = n, select = ('field', 'nested.field'), …)]
```

```sql
CREATE TOOL get_order KIND sql PARAMS (order_id text DESCRIPTION 'Order ID like A-1042')
  DESCRIPTION 'Fetch an order with its customer tier'
  AS $$SELECT o.id, o.amount, c.tier FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = :order_id$$;

CREATE TOOL issue_refund KIND mcp PARAMS (order_id text, amount numeric)
  DESCRIPTION 'Issue a refund through the payments API'
  TARGET MCP payments.refund
  WITH (side_effect = write, idempotency = key, idempotency_arg = idempotency_key);

CREATE TOOL fraud_check KIND agent PARAMS (order_id text) TARGET AGENT fraud_agent;

CREATE TOOL run_js KIND code PARAMS (code text, input jsonb OPTIONAL)
  DESCRIPTION 'Run JavaScript; the last expression is the result' WITH (timeout_ms = 2000, memory_mb = 32);

CREATE TOOL weather KIND http PARAMS (city text) TARGET HTTP GET 'https://api.example.com/weather/{{city}}';

CREATE TOOL gh_releases KIND http PARAMS (owner text, repo text) DESCRIPTION 'Latest releases of a GitHub repository'
  TARGET HTTP GET 'https://api.github.com/repos/{{owner}}/{{repo}}/releases?per_page=5'
  WITH (headers = JSON '{"authorization": "Bearer {{env:GITHUB_TOKEN}}"}',
        select = ('tag_name', 'published_at', 'author.login'),
        retry = JSON '{"max_attempts": 3, "max_wait_ms": 30000}');

CREATE TOOL stats KIND code PARAMS (xs numeric[]) AS $$import statistics
statistics.mean(args["xs"])$$ WITH (language = python);

CREATE TOOL score_claim KIND function PARAMS (claim_id text) DESCRIPTION 'Score a claim'
  TARGET LAMBDA 'arn:aws:lambda:us-east-1:123456789012:function:agentsql-tool-score-claim';
CREATE TOOL enrich KIND function PARAMS (email text) TARGET HTTP POST 'https://tools.example.com/enrich'
  WITH (signing_secret = 'env:TOOL_SIGNING_KEY');
CREATE TOOL dev_tool KIND function PARAMS (text text) TARGET COMMAND 'python3 handler.py'
  WITH (cwd = '/path/to/folder', env = JSON '{"CRM_TOKEN": "env:CRM_TOKEN"}');
```

For `KIND function`, `TARGET HTTP` is an endpoint that receives the function request; `signing_secret` and `headers` go into it. See [Writing tools](tools.md) for the function protocol and tool folders.

`idempotency_arg`, `headers`, `body`, `select`, `limit` and `as_text` given in `WITH` go into the target, as do `cwd`, `env` and `inherit_env` for a `TARGET COMMAND`. `language` and `memory_mb` (and `timeout_ms` for code tools) go into the sandbox settings. If `DESCRIPTION` is left out, the tool's name is used.

Header values may hold secrets as `{{env:VAR}}`, and a command's `env` values may be `env:VAR` references; see [Writing tools](tools.md#http-tools). `max_result_bytes` caps what the model sees of a result (default 32768, `0` for no limit). An unknown or misplaced option fails with `AS105`, for example `WITH (langauge = python)` or `language` on an `http` tool.


### Agents

```sql
CREATE [OR REPLACE] AGENT name
  MODEL model
  INSTRUCTIONS 'text'
  [TOOLS (tool, …)]
  [SKILLS (skill, …)]
  [OUTPUT (field, …)]
  [WITH (…)]
```

For example:

```sql
CREATE AGENT refund_agent MODEL claude TOOLS (get_order, fraud_check, issue_refund)
  INSTRUCTIONS 'You handle refund requests.'
  OUTPUT (decision text CHECK IN ('approve', 'deny', 'escalate'), reason text, amount numeric OPTIONAL)
  WITH (memory_scope = 'refund_memory', max_steps = 10, budget_usd = 0.5, plan_first, self_check);
CREATE AGENT pingu_helper MODEL claude INSTRUCTIONS 'Answer briefly.'
  WITH (context_graph, graph_extraction, todo, about_user_sql = 'SELECT line FROM workspace.profile_lines(:tenant_id, ''super_memory'', :invoker)');
```

`MODEL` and `INSTRUCTIONS` are required. Options are the [agent options](options-and-errors.md#agent-options), for example: `memory_scope`, `max_steps`, `max_depth`, `max_fanout`, `budget_usd`, `timeout`, `plan_first`, `todo`, `plan_approval`, `self_check`, `review_on_error`, `review_every`, `reviewer_model`, `checks`, `compact_at_tokens`, `require_eval`, `max_repeated_failures` (see [recovery](recovery.md)).

Every `CREATE` makes a new version, so `OR REPLACE` is accepted but changes nothing. If the agent has an eval gate, the new version is a candidate until it passes.


### Policies

```sql
CREATE [OR REPLACE] POLICY name
  ON TOOL tool | ON AGENT agent | ON SKILL skill | ON ALL AGENTS
  [BEFORE CALL [OF tool] | BEFORE OUTPUT | ON RUN START] [USING RULES IN scope]
  CHECK (condition)
  [ELSE DENY | ELSE WARN | ELSE REQUIRE APPROVAL [FROM role] [WITHIN 'interval']]
  [MESSAGE 'text'] [PRIORITY n] [WITH (inherit = false, …)]
```

```sql
CREATE POLICY refund_cap ON TOOL issue_refund BEFORE CALL
  CHECK (:amount <= 500 OR approval_granted())
  ELSE REQUIRE APPROVAL FROM finance WITHIN '4 hours'
  MESSAGE 'Refunds over $500 need finance approval';

CREATE POLICY fraud_first ON TOOL issue_refund
  CHECK (step_exists('fraud_check', $$ (result->>'risk')::numeric < 0.3 $$))
  MESSAGE 'Run fraud_check first; risk must be below 0.3';

CREATE POLICY no_pii_out ON ALL AGENTS BEFORE OUTPUT CHECK (NOT contains_pii(:output::text));

CREATE POLICY deploy_only_when_safe ON TOOL deploy_service USING RULES IN ops
  CHECK (proven('deployable', :service))
  MESSAGE 'Deploy only what is proven safe';
```

The condition is SQL, with the [bind variables and built-in functions](options-and-errors.md#policy-expressions) of a policy expression. On a tool, the phase defaults to `BEFORE CALL` and binds such as `:amount` are typed from that tool's parameters. The default outcome is `ELSE DENY`. A new policy version must pass its policy tests before it takes effect.


### Policy tests

```sql
ADD TEST TO POLICY refund_cap CONTEXT '{"args": {"amount": 900}}' EXPECT FAIL;
ADD TEST TO POLICY deploy_only_when_safe CONTEXT $${"args": {"service": "a"}, "facts": "service('a')"}$$ EXPECT FAIL;
TEST POLICY refund_cap;
TEST POLICIES;
```

For a policy with `USING RULES IN`, `facts` in the context holds the facts its rules reason from.

### Runs

```sql
RUN AGENT name [WITH] [INPUT] expression [WITH (sandbox = live|shadow|stub, budget_usd = n, memory = off, priority = batch, idempotency_key = '…', tags = JSON '{…}')]
CANCEL RUN 'run-id' [BECAUSE 'reason']
REPLAY RUN 'run-id' [WITH (agent_version = n, model = name, sandbox = stub)]
```

The input is any SQL expression. Text becomes a JSON string, and `jsonb` is used as it is:

```sql
RUN AGENT refund_agent WITH INPUT 'Order A-1042 arrived broken';
RUN AGENT triage INPUT '{"ticket": 7, "text": "App crashes on login"}'::jsonb WITH (sandbox = stub);
RUN AGENT triage INPUT (SELECT to_jsonb(t) FROM tickets t WHERE id = 7);
RUN AGENT refund_agent INPUT $1;   -- prepared statement
```

Each returns one row: `run_id`. Runs are executed by Agentgres executors (`agentsql executor --db …`) as usual.

```sql
CANCEL RUN '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f' BECAUSE 'wrong order number';
REPLAY RUN '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f' WITH (agent_version = 3, sandbox = stub);
```

### Approvals

```sql
APPROVE APPROVAL 'approval-id' [BECAUSE 'reason'] [BY 'who'];
DENY APPROVAL 'approval-id' [BECAUSE 'reason'] [BY 'who'];
APPROVE PLAN [FOR] [RUN] 'run-id' [BECAUSE 'reason'] [BY 'who'];
DENY PLAN FOR RUN 'run-id' BECAUSE 'use the staging database';
```

`… PLAN FOR RUN` decides the run's pending plan sign-off. `BY` defaults to the session's principal.

### Skills

```sql
CREATE SKILL name DESCRIPTION '…' [TOOLS (tool, …)] [FILE 'path' AS $$…$$ …] [FRONTMATTER JSON '{…}'] [WITH (status = draft, …)]
  AS $$instructions$$
```

Clauses go in any order. Skill names have hyphens, so quote them as identifiers. `TOOLS` are the tools the skill unlocks once loaded (its `allowed-tools`); each `FILE` is a file in the skill, read with `read_skill_file`.

```sql
CREATE SKILL "data-analysis"
  DESCRIPTION 'How to answer a question from tabular data (CSV)'
  TOOLS (run_python)
  FILE 'scripts/profile.py' AS $$import csv, io
profile = {"rows": len(list(csv.DictReader(io.StringIO(input))))}
profile$$
AS $$# Data analysis

1. Profile the data with scripts/profile.py.
2. Calculate, then check the numbers another way.$$;
```

Every `CREATE SKILL` makes a new version.

```sql
ATTACH SKILL refund_procedure TO AGENT refund_agent;
DETACH SKILL refund_procedure FROM AGENT refund_agent;
```

A skill folder (SKILL.md and its files) can also be imported with `agentsql skill import <dir>`.

**Learned skills.** A plan memory has learned becomes a draft skill for a person to review; agents don't see a draft until it is published:

```sql
CREATE SKILL "learned-refund" FROM PLAN '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f';   -- → its version, as a draft
SHOW SKILL "learned-refund" VERSION 1;                                          -- the instructions written for it
PUBLISH SKILL "learned-refund" VERSION 1;                                       -- active, and attachable
SHOW SKILL "refund-procedure" FILE 'references/refund-policy.md';               -- one of a skill's files
EXPORT SKILL "learned-refund";                                                  -- the skill as a row, for a SKILL.md folder
RETIRE SKILL "learned-refund";                                                  -- no longer offered to agents
```

`SHOW SKILL` and `EXPORT SKILL` take the current version without `VERSION`.

### Entities and actions (Agentgres Apps)

```sql
CREATE ENTITY name (column type [PRIMARY KEY] [NOT NULL] [DEFAULT value] [CHECK IN (…)] [DESCRIPTION 'text'], …)
  [DESCRIPTION 'text'] [IN SCHEMA schema]
  WITH POLICY (READ USING (condition) [, WRITE USING (condition)])
  [WITH (table = name)]

CREATE ACTION name ON entity [PARAMS (field, …)] [DESCRIPTION 'text']
  ( INSERT SET (column = :param | value, …) | UPDATE SET (…) | DELETE | GET
  | LIST [WHERE (column = :param | value, …)] [ORDER BY column [DESC]] [LIMIT n]
  | AS $$sql$$ [ENSURES (condition)] )
  [REQUIRES (condition)] [APPROVAL FROM role [WITHIN 'interval'] [WHEN (condition)]]
  [WITH (…)]
```

```sql
CREATE ENTITY ticket (title text NOT NULL, status text DEFAULT 'open', owner text NOT NULL DEFAULT agentsql_app.viewer())
  DESCRIPTION 'A support ticket' IN SCHEMA support
  WITH POLICY (READ USING (owner = agentsql_app.viewer()), WRITE USING (owner = agentsql_app.viewer()));
CREATE ACTION open_ticket ON ticket PARAMS (title text) INSERT SET (title = :title);
CREATE ACTION close_ticket ON ticket PARAMS (id uuid) UPDATE SET (status = 'closed') APPROVAL FROM leads WITHIN '2 hours';
```

```sql
CREATE SURFACE name [DESCRIPTION 'text'] AS [JSON] '{…}' | $${…}$$ [WITH (draft)]
PIN SURFACE name [VERSION n]
UNPIN SURFACE name
ACCEPT SURFACE name VERSION n
```

```sql
CREATE SURFACE triage_queue DESCRIPTION 'Open tickets' AS $${"title": "Triage", "data": {"t": {"action": "list_tickets"}},
  "root": {"type": "table", "rows": "t", "columns": [{"field": "title"}]}}$$ WITH (draft);
ACCEPT SURFACE triage_queue VERSION 2;   -- take a draft
PIN SURFACE triage_queue VERSION 2;      -- people see version 2 until unpinned
UNPIN SURFACE triage_queue;
```


What the clauses mean, and what conditions may contain: [apps.md](apps.md).

### Connections

Outside services, such as Notion, GitHub and Linear, connected as MCP servers ([connections.md](connections.md)). Their tools become tools your agents can use, and Pingu (`super_agent`) and `app_builder` always have every connection.

```sql
SHOW CONNECTIONS
SHOW CONNECTION name
CREATE CONNECTION name FROM CATALOG [entry] [WITH (token = 'env:NAME', auth = oauth|token|none, title = '…')]
CREATE CONNECTION name URL 'https://…' [WITH (auth = oauth|token|none, token = 'env:NAME', header = '…', transport = auto|http|sse, title = '…')]
ALTER CONNECTION name SHARE WITH (agent, …) | SHARE WITH ALL AGENTS
REFRESH CONNECTION name
DROP CONNECTION [IF EXISTS] name
```

```sql
CREATE CONNECTION notion FROM CATALOG;
CREATE CONNECTION github FROM CATALOG WITH (token = 'env:GITHUB_TOKEN');
CREATE CONNECTION wiki URL 'https://mcp.wiki.example.com/mcp' WITH (auth = oauth, title = 'Wiki');
SHOW CONNECTIONS;
SHOW CONNECTION notion;
ALTER CONNECTION github SHARE WITH (app_builder);
ALTER CONNECTION github SHARE WITH ALL AGENTS;
REFRESH CONNECTION notion;
DROP CONNECTION IF EXISTS wiki;
```

Reaching a service takes the network and the key that encrypts credentials, and the database has neither. So `CREATE` and `REFRESH` record a request on the connection, and Studio or an executor carries it out within a second or two, as the person who asked:

- **A service with sign-in:** `SHOW CONNECTIONS` then shows a `sign_in` link. Open it and approve access. You're sent back to Studio, or to the executor's own page at `127.0.0.1:7701` (or `AGENTSQL_OAUTH_REDIRECT`), and the connection goes live.
- **A service with a token:** give it as `env:NAME`, an environment variable where Studio or the executor runs. A token typed into SQL would be kept in your history and in the server's logs, so it's refused.
- **`SHARE WITH`** always keeps `super_agent`.


### Apps

Interfaces that act only through governed tool calls ([mcp-apps.md](mcp-apps.md)). A connected service's own interface (an MCP Apps view) is added when you connect it. Every call an app makes runs as the person using it, through policies and grants.

```sql
SHOW APPS
SHOW APP name
PIN APP name [VERSION n]
UNPIN APP name
ACCEPT APP name VERSION n
DROP APP [IF EXISTS] name
GRANT VIEW | ALTER | DROP | MANAGE ON APP name TO principal
GRANT CREATE APP TO principal
```

```sql
SHOW APPS;
SHOW APP tracker__tracker_board;          -- versions, the tools it may call, the network it asks for
PIN APP tracker__tracker_board;           -- a new version from the service waits as a draft
ACCEPT APP tracker__tracker_board VERSION 2;
UNPIN APP tracker__tracker_board;
GRANT VIEW ON APP tracker__tracker_board TO alice;
GRANT CREATE APP TO bob;
DROP APP deal_desk;                       -- every version, and what it saved
```

`DROP APP` takes an app made in Igloo. A service's own view comes with its connection and goes with it (`DROP CONNECTION`). The person an agent made an app for can see it and drop it. Changing it takes its owner, or `ALTER`.

### Memory: facts, plans and feedback

```sql
REMEMBER 'Billing Service' owner = 'Platform team' IN super_memory;                  -- everyone's
REMEMBER 'Billing Service' 'on call' = 'Arjun' IN super_memory FOR GROUP platform;   -- a group's
REMEMBER 'Project Falcon' deadline = 'March' IN super_memory FOR ME;                 -- mine
SHARE FACT 'fact-id' WITH GROUP platform;        -- or WITH EVERYONE
SHOW FACTS ABOUT 'Billing Service' [owner] IN super_memory [AS OF '2026-11-24'];

SHOW MEMORY STATS FOR support_memory [BY BATCH 10];                    -- reuse rate, cost per success, plans
SHOW PLAN FOR 'Order Z-9 arrived broken' IN support_memory [MODE m];    -- what the next run would get
SHOW PROCEDURES FOR TOOL issue_refund LIKE 'Order B-9 arrived broken' IN refund_memory;
RATE RUN 'run-id' SUCCESS | FAILURE [SCORE 0.9] [BECAUSE 'refund reversed'];   -- rescores the plans it used
RATE RUN 'run-id' FAILURE BECAUSE 'refund reversed';
FORGET RUN 'run-id';                             -- removes what a run taught: plans, facts, provenance
SHOW OUTDATED MEMORY IN super_memory;            -- facts and files built on something that changed
CONFIRM FILE 'thread-id:outputs/week.md';        -- the file is right as it is (CONFIRM FACT for a fact)
RETIRE PLAN 'plan-id';  PROMOTE PLAN 'plan-id';  -- stop reusing a plan, or prefer it
REWORD PLANS IN refund_memory;                   -- have the extractor model reword older plans
```

A fact's value is text, a number, `true`/`false`, or `JSON '…'`. A predicate with spaces is quoted (`'on call'`). Saying the same subject and predicate again replaces the value; `SHOW FACTS … AS OF` shows what was true then. `MODE` is `auto` (default), `identical`, `closest` or `structural`.

### The context graph

```sql
SHOW CONTEXT FOR 'who should I ask about a billing outage?' [IN super_memory];
SHOW NEIGHBORS OF ENTITY 'Billing Service' [DEPTH 2] [VIA (owner, depends_on)] [AS OF '2026-11-24'];
SHOW LINEAGE OF FILE 'thread-id:outputs/q3.md';     -- what it came from
SHOW WHY STEP 'step-id';                            -- the decision, who made it, what informed it
ALIAS ENTITY 'Ledger' AS 'Ledger DB';               -- one thing, two names
ALIAS ENTITY 'Ledger' AS 'Ledger DB' IN ops;        -- for the rules of ops too
UNALIAS ENTITY 'Ledger' FROM 'Ledger DB';           -- not the same, for good
```

A node is `ENTITY`, `STEP`, `FILE`, `RUN`, `TOOL`, `AGENT`, `FACT` or `DECISION`, then its name or id.

### Predicates, rules and proofs

What can be concluded from a scope's facts, by the database instead of a model. [Rules and proofs](features/reasoning.md) explains the ideas.

```sql
CREATE [OR REPLACE] PREDICATE name (subject type [, object type [CHECK IN ('value', …)]]) | name INVERSE OF other IN scope
  [MANY] [FRESH FOR 'interval'] [CLOSED WHEN predicate] [ALSO CALLED (name, …)] [DESCRIPTION 'text'];
```

```sql
CREATE PREDICATE service (subject service) IN ops;                    -- yes or no
CREATE PREDICATE depends_on (subject service, object service) IN ops MANY ALSO CALLED ('relies on', 'needs to run');
CREATE PREDICATE used_by INVERSE OF depends_on IN ops;              -- said either way, stored one way
CREATE PREDICATE status (subject service, object text CHECK IN ('up', 'down')) IN ops FRESH FOR '5 minutes';
CREATE PREDICATE health_checked (subject service) IN ops FRESH FOR '5 minutes' DESCRIPTION 'Everything it needs was checked too';
CREATE PREDICATE at_risk (subject service) IN ops CLOSED WHEN health_checked;  -- so rules may say "not at_risk"
SHOW PREDICATES IN ops;
DROP PREDICATE used_by IN ops;

CREATE INFERENCE RULE risk IN ops AS $$ at_risk(X) :- depends_on(X, Y), status(Y, 'down') $$;
ADD TEST TO INFERENCE RULE risk IN ops
  GIVEN (depends_on('a', 'b'), status('b', 'down'), status('c', 'up')) EXPECT (at_risk('a'), not at_risk('c'));
TEST INFERENCE RULE risk IN ops;
TEST INFERENCE RULES IN ops;
DROP TEST FROM INFERENCE RULE risk IN ops
  GIVEN (depends_on('a', 'b'), status('b', 'down'), status('c', 'up')) EXPECT (at_risk('a'), not at_risk('c'));
SHOW INFERENCE RULES IN ops;                                          -- and the ones agents suggested
APPROVE INFERENCE RULE down_is_risk IN ops;
DENY INFERENCE RULE all_gold IN ops BECAUSE 'not all of them';
DROP INFERENCE RULE risk IN ops;

MAP TOOL get_service TO FACTS IN ops SUBJECT :name (                  -- what a tool that reads returns, as verified facts
  service = true, depends_on = EACH '$.dependencies[*].name');
SHOW FACT MAPPINGS IN ops;
UNMAP TOOL get_service FROM FACTS IN ops;

PROVE at_risk('checkout') IN ops;                                     -- verdict, trust, proof, or what is missing
PROVE depends_on('checkout', X) IN ops TRUST stated;                  -- every value; stated is trusted enough here
SHOW PROOF '7b0c5a52-3c1f-4a55-9d53-0f6a3c1d2e4b';                    -- one kept with a policy decision, an answer or a PROVE
SHOW RULE PROBLEMS IN ops;                                            -- contradictions, unreadable results, near-miss names
CONFIRM FACT '7b0c5a52-3c1f-4a55-9d53-0f6a3c1d2e4b';                  -- a person vouches for it: verified
FORGET FACT '7b0c5a52-3c1f-4a55-9d53-0f6a3c1d2e4b';
```

A predicate's types are kinds of thing (`service`), or `text`, `numeric` or `boolean` for the object; with no object it is yes or no. In a rule, capitalized names are variables, a premise may be `not p(X)` for a closed predicate or a comparison (`Y <> 'internal'`), and `contradiction(X)` as the conclusion says what can't be. A rule's body is not SQL. A test that fails when it is added is refused, and so is a change that would break a test of the scope or of a policy that rests on it.

### Evals

```sql
CREATE DATASET refund_cases [DESCRIPTION '…'];
ADD CASE TO DATASET refund_cases INPUT 'Order A-1042 arrived broken' [EXPECT (decision = 'refunded')]
  [WITH (mocks = JSON '[…]', expected_trajectory = JSON '{"must_call": ["issue_refund"]}', expected_policy = JSON '{…}', tags = (…), weight = 1)];
ADD CASES TO DATASET refund_cases FROM RUNS WHERE agent_name = 'support' AND status = 'succeeded';
CREATE SCORER decision_exact KIND exact WITH (field = 'decision');
CREATE EVAL refund_accuracy FOR AGENT support ON DATASET refund_cases
  SCORERS (decision_exact WEIGHT 0.6, right_path WEIGHT 0.3, cheap_enough WEIGHT 0.1) [THRESHOLD 0.8]
  [WITH (aggregate = min, repeats = 3)];
ACTIVATE AGENT support VERSION 5;               -- refused until its required eval has passed
SHOW EVAL RUN '9b2d0c1e-7f3a-4e5b-8c6d-1a2b3c4d5e6f';  -- an eval run's scores, case by case
```

`INPUT` is text, or `JSON '…'` for structured input. Scorer kinds: `exact`, `numeric`, `schema`, `trajectory`, `policy`, `cost`, `sql`. Run an eval with `agentsql eval refund_accuracy` or from Studio's **Evals** page.

### Mocks and replays

```sql
CREATE MOCK FOR TOOL fraud_check [MATCHING (order_id = 'A-1')] RETURNS JSON '{"risk": 0.05}' [PRIORITY n];
CREATE MOCK FOR TOOL issue_refund FAILS WITH 'gateway timeout';
REPLAY RUN 'run-id' WITH (agent_version = 5, sandbox = stub);
SHOW REPLAY 'replay-run-id';                    -- same path? cost difference? step by step
```

### Budgets

```sql
CREATE BUDGET research_daily FOR AGENT researcher LIMIT 25 PER DAY;              -- US dollars
CREATE BUDGET tenant_monthly FOR TENANT LIMIT 500 PER MONTH ON EXCEED WARN;     -- DENY is the default
```

### Automations

```sql
CREATE AUTOMATION dispatch ON ride INSERT MATCHING (status = 'requested')
  DO claim_nearest_driver (lat = '$row.pickup_lat', lng = '$row.pickup_lng', ride_id = '$row.id')
  THEN assign_ride (id = '$row.id', driver = '$result.owner')
  DESCRIPTION 'Send each request to the nearest available driver';
CREATE AUTOMATION expire_unaccepted ON ride INSERT MATCHING (status = 'requested') AFTER 10 MINUTES
  DO expire_ride (id = '$row.id');
DISABLE AUTOMATION dispatch;  ENABLE AUTOMATION dispatch;
```

The event is `INSERT`, `UPDATE` or `CHANGE`; `AFTER` takes seconds, minutes, hours or days (up to 7 days). `$row.…` is the changed row, `$result.…` the first action's result. See [Apps](apps.md#automations).

### Conversations

```sql
START THREAD WITH AGENT support [TITLE 'Refund for Ada'];     -- → thread_id
SEND MESSAGE 'My parcel arrived broken' TO THREAD 'thread-id';
SHOW MESSAGES IN THREAD 'thread-id' [AFTER n];
ANSWER RUN 'run-id' WITH 'A-1042';                  -- a run that asked a question outside a thread
ALTER THREAD 'thread-id' SET MODEL haiku;           -- the model its next runs use; SET MODEL NONE goes back to the agent's
CLOSE THREAD 'thread-id';                           -- no more messages
```

### Allowlists

```sql
ALLOW PYTHON PACKAGE pandas;                                        -- ADMIN
DISALLOW PYTHON PACKAGE pandas;                                     -- ADMIN: tools that use it stop working
SHOW PYTHON PACKAGES;                                               -- the packages this tenant allows
SHOW TOOL DRAFT fit_curve;                                          -- ADMIN: a tool an agent built that waits on packages
ALLOW HOST 'api.weather.example' [WITH SECRETS (WEATHER_KEY)] [NOTE 'Forecasts'];   -- ADMIN: for connectors agents build
DISALLOW HOST 'api.weather.example';
SHOW CONNECTION TOOLS FOR AGENT super_agent;        -- the tools an agent gets from connections
```

### Access

Grants on Agentgres objects. The object keyword after `ON` (`AGENT`, `TOOL`, `SKILL`, `POLICY`, `MODEL`, `MEMORY SCOPE`, `EVAL`, `DATASET`, `SCORER`, `ENTITY`, `SURFACE`, `TENANT`) is what makes a statement ours; `GRANT … ON TABLE`, `GRANT role TO user` and the rest of Postgres's own grants pass through unchanged. See [design/16-grants.md](design/16-grants.md).

```sql
SET SECURITY MODE enforced;                      -- SHOW SECURITY MODE; SHOW CURRENT PRINCIPAL
CREATE PRINCIPAL portal KIND service FOR ROLE portal_svc;
CREATE PRINCIPAL "alice@acme.com";

GRANT INVOKE ON AGENT support_bot TO SERVICE portal WITH TOOLS;   -- the agent, its tools, skills and subagents
GRANT CREATE AGENT, CREATE TOOL OF KIND sql, http TO bob;
GRANT EXECUTE ON TOOL get_order TO bob WITH GRANT OPTION;
GRANT EXECUTE ON ALL TOOLS TO ops;
GRANT VIEW TRACE ON AGENT support_bot TO "alice@acme.com";
GRANT READ ON MEMORY SCOPE support_memory TO "alice@acme.com";
GRANT APPROVE ON POLICY refund_cap TO "alice@acme.com";
GRANT ADMIN ON TENANT TO carol;
REVOKE EXECUTE ON TOOL get_order FROM bob CASCADE;
REVOKE INVOKE ON AGENT support_bot FROM portal WITH TOOLS;

ALTER AGENT support_bot OWNER TO bob;            -- an ADMIN's, when checks are on; any kind: ALTER TOOL|SKILL|POLICY|MODEL|MEMORY SCOPE … OWNER TO
ALTER AGENT support_bot RUN AS OWNER;            -- or RUN AS CALLER
ALTER AGENT support_bot SET BUDGET 5;            -- the most one run may spend, in USD; SET BUDGET NONE for no limit (needs ALTER)

SHOW GRANTS;                                     -- your own
SHOW GRANTS FOR "alice@acme.com";                -- ADMIN, or yourself
SHOW GRANTS ON TOOL get_order;                   -- owner, MANAGE or ADMIN
```

Grantees: a name (quoted to keep case), optionally after `USER`, `SERVICE` or `PRINCIPAL`; `AGENT name`; or `PUBLIC`. Groups (`GRANT … TO GROUP`, `ALTER GROUP … ADD MEMBER`) come with agentsql-managed.

### Looking around

```sql
SHOW RUNS [LIMIT n];        -- agentsql.v_runs, newest first
SHOW RUN 'run-id';          -- its steps: plan, tools, checks, output, policy results
SHOW APPROVALS;             -- pending approvals
SHOW AGENTS; SHOW TOOLS; SHOW POLICIES; SHOW MODELS; SHOW SKILLS;
```

Everything else is ordinary SQL over the `agentsql` views (`agentsql.v_runs`, `agentsql.v_failures`, `agentsql.v_approvals_pending`). Options, policy expressions and error codes: [Options, expressions and errors](options-and-errors.md).
