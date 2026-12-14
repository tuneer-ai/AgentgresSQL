# Agentgres

**Build, run, govern and improve AI agents with SQL — on embedded PGlite or any PostgreSQL.**

Agentgres treats an agent as *data plus a loop*. Models, tools, agents and policies are rows you create with SQL. Running an agent is a function call. Every step the agent takes is a row that a database trigger checks against your policies *before* anything happens. Runs are durable, queryable and replayable, and successful runs become plans that make the next similar request cheaper.

```sql
SELECT agentsql.run_agent('refund_agent', '"Order A-1042 arrived broken"');
```

> **Names.** Agentgres was called AgentSQL. The project, docs and Studio now say Agentgres; the npm package and CLI (`agentsql`), the Postgres schemas (`agentsql`, `memory`), the proxy (`agentsql-proxy`) and the TypeScript class (`AgentSQL`) keep their names, so existing databases, scripts and code keep working. The super agent is **Pingu** (called Atlas before; its agent is still named `super_agent`).
>
> **Documentation site:** [tuneer-ai.github.io/AgentgresSQL](https://tuneer-ai.github.io/AgentgresSQL/): a short guide, the full feature list, a cookbook with a recipe for each use case, and the reference.

> **Status: 0.3.0-alpha.** Phase 1 (demo), Phase 2 (open-source alpha) and Phase 3 (learning memory v1) of the [design packet](docs/design/00-README.md). Tested on PGlite 0.5 (Postgres 18 in WebAssembly) and PostgreSQL 16. See [docs/status.md](docs/status.md) for exactly what is and isn't built.

---

## Contents

- [Why Agentgres](#why-agentgres)
- [How it works](#how-it-works)
- [Quick start](#quick-start)
- [Tutorial: a governed refund agent](#tutorial-a-governed-refund-agent)
- [Pingu, the super agent](#pingu-the-super-agent)
- [Concepts](#concepts)
  - [Models, tools and agents](#models-tools-and-agents)
  - [Runs and steps](#runs-and-steps)
  - [Policies and the gate](#policies-and-the-gate)
  - [Approvals](#approvals)
  - [Budgets](#budgets)
  - [Access: grants and revokes](#access-grants-and-revokes)
  - [Subagents](#subagents)
  - [Planning, self-check and compaction](#planning-self-check-and-compaction)
  - [To-do lists, plan sign-off and checking as it works](#to-do-lists-plan-sign-off-and-checking-as-it-works)
  - [Code tools](#code-tools)
  - [Durability, leases and idempotency](#durability-leases-and-idempotency)
  - [Sandboxes and replay](#sandboxes-and-replay)
  - [Learning memory](#learning-memory)
  - [The context graph](#the-context-graph)
  - [Personal, group and shared memory](#personal-group-and-shared-memory)
  - [Evals and policy tests](#evals-and-policy-tests)
  - [Skills](#skills)
  - [Conversations](#conversations)
- [Writing tools](#writing-tools)
- [Native SQL (agentsql-proxy)](#native-sql-agentsql-proxy)
- [TypeScript SDK](#typescript-sdk)
- [CLI](#cli)
- [Configuration](#configuration)
- [Deployment and scaling](#deployment-and-scaling)
- [Querying runs](#querying-runs)
- [Project layout](#project-layout)
- [Development](#development)
- [Limitations](#limitations)
- [Roadmap](#roadmap)
- [Documentation](#documentation)
- [License](#license)

---

## Why Agentgres

Agents are moving from answering questions to taking actions: issuing refunds, changing records, routing tickets, touching infrastructure. That changes what the infrastructure underneath has to guarantee.

| Problem today | Agentgres's answer |
|---|---|
| Tool calls go straight to APIs; guardrails live in framework code | Every action is a `proposed` row; a database trigger allows, blocks or pauses it before it runs |
| Agent state is scattered across memory, logs, vector stores and tracing tools | Runs, steps, tool calls, reasoning, costs and approvals are tables you can join with business data |
| Long-running agents lose their place or repeat side effects after a crash | A stateless executor holds a lease; another resumes from the last committed step with the same idempotency key |
| Agents re-plan from scratch every time | Finished runs become plans; similar requests reuse them |
| Know-how is copied into every agent's prompt, and learned behaviour stays locked inside one framework | Skills in the open Agent Skills format load on demand, unlock tools, bring their own policies, and can be drafted from learned plans |
| Governed agent stacks are tied to one cloud | Plain SQL and PL/pgSQL on any Postgres 15+, or embedded PGlite |

---

## How it works

```mermaid
flowchart LR
  subgraph DB[PostgreSQL or PGlite]
    CAT[Catalog<br/>models · tools · agents · policies]
    RUN[Run state<br/>runs · steps · waits · approvals]
    GATE{{Policy gate<br/>trigger}}
    MEM[Memory<br/>plans · scores]
  end
  U[SQL client / SDK] -->|run_agent| RUN
  EX[Executor<br/>stateless] -->|claim · propose · complete| RUN
  RUN --> GATE --> RUN
  EX -->|model call| M[Model API]
  EX -->|tool call| T[MCP / HTTP]
  RUN -->|finished runs| MEM -->|plan hints| EX
```

**The split:** everything fast and rule-based runs *inside* Postgres, where it is enforced and recorded. Everything slow or external — model calls, HTTP and MCP calls — runs in the **executor**, a stateless worker next to the database.

**One loop of the executor:**

1. Claim a runnable run with a lease (`FOR UPDATE SKIP LOCKED`).
2. Load context: agent, tools, steps so far, and a remembered plan if one matches.
3. Call the model.
4. Insert the proposed actions as `proposed` steps. **The gate trigger decides each one**: `allowed`, `blocked` (with a reason the model sees) or `awaiting_approval`.
5. Execute allowed steps: SQL tools run as queries; MCP and HTTP tools are called with an idempotency key; agent tools spawn child runs.
6. Write results back, then repeat until the agent produces an output that passes its schema and output policies.

If the executor dies at any point, the lease expires and any other executor continues from the last committed step.

---

## Quick start

**Just want to use it?** Download the [desktop app](https://github.com/tuneer-ai/agentgresSQL/releases/latest) for macOS, Windows or Linux: Studio, Pingu and an embedded database in one installer, with nothing else to install ([docs/guide/desktop.md](docs/guide/desktop.md)).

**Requirements:** Node.js 20+. Postgres is optional — the default is embedded PGlite.

```bash
git clone https://github.com/tuneer-ai/AgentgresSQL.git
cd AgentgresSQL
npm install

npm run demo          # end-to-end demo in one process: PGlite + scripted model + MCP payments server
npm test              # tests on PGlite
```

**A web console:** `npx agentsql studio --db … --executor` opens Agentgres Studio, where you build agents, chat with them, approve actions, and inspect runs, memory, evals and policies. Every form shows the SQL it runs. See [docs/studio.md](docs/studio.md).

**Building your first agent:** the [user guide](docs/user-guide.md) walks through a complete on-call agent with SQL, code, HTTP, function, MCP and agent tools, a skill, policies and approvals.

**Step-by-step setup on a Mac** (Postgres, the native SQL proxy, the executor with Claude or Bedrock, test scenarios and troubleshooting): [docs/testing-on-mac.md](docs/testing-on-mac.md).

Run the same tests against a real Postgres:

```bash
AGENTSQL_TEST_PG=postgres://postgres:postgres@localhost:5432/postgres npm test
```

**What the demo shows**

| # | Scenario | What to look for |
|---|---|---|
| 1 | A refund agent defined in SQL runs end to end | SQL tool → fraud subagent → MCP refund → validated output |
| 2 | A similar request | Plan reused: fewer model calls, lower cost |
| 3 | A $900 refund | Pauses for approval with no executor holding it; resumes when approved |
| 4 | An agent that skips the fraud check | Blocked by policy, sees why, recovers |
| 5 | An executor crashes mid-refund | Another executor finishes it; the payments ledger shows exactly one refund |
| 6 | Replay in stub mode | Same trajectory, no new side effects |
| 7 | Shadow mode | The agent decides, but its write is only recorded |
| 8 | Loosening a policy / deploying a bad version | Refused by policy tests (AS212) and the eval gate (AS210) |
| 9 | Skills | A skill-unlocked tool is blocked until the skill is loaded; a learned skill is drafted from a plan |
| 10 | Audit queries | Who approved what; cost per successful run by plan source |

Demo costs come from a scripted model that estimates tokens from request size. They show relative effort, not real spend.

---

## Tutorial: a governed refund agent

Everything here is plain SQL. You can run it in `psql` against any Postgres where the schema is installed (`agentsql migrate --db <url>`).

### 1. Data the agent will use

```sql
CREATE TABLE customers (id text PRIMARY KEY, tier text, chargebacks int);
CREATE TABLE orders (id text PRIMARY KEY, customer_id text REFERENCES customers, amount numeric);
INSERT INTO customers VALUES ('c1', 'gold', 0);
INSERT INTO orders VALUES ('A-1042', 'c1', 42), ('A-2001', 'c1', 900);
```

### 2. A model

```sql
SELECT agentsql.create_model('claude', 'anthropic',
  '{"name":"claude-sonnet-5-5","temperature":0.2,"price_in_per_mtok":3,"price_out_per_mtok":15}',
  'env:ANTHROPIC_API_KEY');            -- a reference; secrets are never stored
```

### 3. Tools

```sql
-- A SQL tool: the body is a query; :order_id is bound from the arguments
SELECT agentsql.create_tool('get_order', 'sql',
  '[{"name":"order_id","type":"string","description":"Order ID like A-1042"}]',
  'Fetch an order with its customer tier',
  $$ SELECT o.id, o.amount, c.tier FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = :order_id $$);

-- An MCP tool that changes something: declared as a write with idempotency keys
SELECT agentsql.create_tool('issue_refund', 'mcp',
  '[{"name":"order_id","type":"string"},{"name":"amount","type":"number"}]',
  'Issue a refund through the payments API',
  NULL, '{"server":"payments","tool":"refund","idempotency_arg":"idempotency_key"}',
  '{"side_effect":"write","idempotency":"key"}');

-- An agent tool: calling it starts a subagent run
SELECT agentsql.create_tool('fraud_check', 'agent',
  '[{"name":"order_id","type":"string"}]', 'Ask the fraud agent for a risk score between 0 and 1',
  NULL, '{"agent":"fraud_agent"}');
```

### 4. The agent

```sql
SELECT agentsql.create_agent('refund_agent', 'claude',
  'You handle refund requests. Verify the order, check fraud risk, then approve, deny or escalate. Explain your decision in one sentence.',
  ARRAY['get_order', 'fraud_check', 'issue_refund'],
  '{"type":"object",
    "properties":{"decision":{"type":"string","enum":["approve","deny","escalate"]},
                  "reason":{"type":"string"}, "amount":{"type":"number"}},
    "required":["decision","reason"]}',
  '{"memory_scope":"refund_memory","max_steps":10,"budget_usd":0.5,"plan_first":true,"self_check":true}');
```

(Define `fraud_agent` the same way, with a `fraud_signals` SQL tool and an output of `{risk, reason}`.)

### 5. Policies

```sql
-- Refunds over $500 need a person to approve. :amount is typed from the tool's parameters.
SELECT agentsql.create_policy('refund_cap', '{"kind":"tool","name":"issue_refund"}', 'before_tool',
  ':amount <= 500 OR approval_granted()', 'require_approval',
  '{"phase_tool":"issue_refund","approver_role":"finance","message":"Refunds over $500 need finance approval"}');

-- The fraud check must have run, and passed, before any refund.
SELECT agentsql.create_policy('fraud_first', '{"kind":"tool","name":"issue_refund"}', 'before_tool',
  $$ step_exists('fraud_check', $p$ (result->>'risk')::numeric < 0.3 $p$) $$, 'deny',
  '{"phase_tool":"issue_refund","message":"Run fraud_check first; risk must be below 0.3"}');

-- No personal data in any agent's final output.
SELECT agentsql.create_policy('no_pii_out', '{"kind":"all_agents"}', 'before_output',
  'NOT contains_pii(:output::text)', 'deny');

-- Lock in the intended behaviour; future edits to refund_cap must keep passing these.
SELECT agentsql.create_policy_test('refund_cap', '{"args":{"amount":900}}', 'fail');
SELECT agentsql.create_policy_test('refund_cap', '{"args":{"amount":900},"approval_granted":true}', 'pass');
```

### 6. Run it

Start an executor (it needs your MCP server config and an API key):

```bash
echo '{"payments": {"command": "node", "args": ["payments-server.js"]}}' > mcp.json
ANTHROPIC_API_KEY=... npx agentsql executor --db postgres://... --mcp mcp.json
```

Then, from any SQL client:

```sql
SELECT agentsql.run_agent('refund_agent', '"Order A-2001 is damaged, please refund"');

SELECT status FROM agentsql.runs ORDER BY created_at DESC LIMIT 1;          -- waiting
SELECT approval_id, policy_name, request FROM agentsql.v_approvals_pending;  -- refund_cap, $900

SELECT agentsql.decide_approval('<approval_id>', 'approve', 'Photos verified', 'finance-lead');
-- the gate re-runs, the step becomes allowed, any executor resumes the run
```

### 7. Look at what happened

```sql
SELECT agentsql.get_run('<run_id>');     -- run, every step, approvals, child runs

SELECT seq, kind, tool_name, status, args, policy_result
FROM agentsql.steps WHERE run_id = '<run_id>' ORDER BY seq, group_seq;
```

---

## Pingu, the super agent

Pingu is a general-purpose agent with a personality, built only from Agentgres tools, policies and options. It shows that the primitives are enough for an agent that can do a lot out of the box, with every action still checked. Import it from Studio (**Templates → Pingu (general-purpose agent)**, choosing one of your registered models) or in code with `setupSuper(client)` from [examples/super.ts](examples/super.ts).

| Pingu can | Built from |
|---|---|
| Read, write, edit and list files for the task | SQL tools over a `workspace.files` table, keyed by the conversation (or the task's root run), so later messages and subagents share them. Attachments are under `uploads/` and are never changed; everything it makes goes under `outputs/`, and a file an earlier message made is never overwritten: the new one gets a name of its own (`report-2.docx`) |
| Look at images | `view_image`: an attached screenshot or photo, or a chart it made, goes to the model as the picture itself (PNG, JPEG, GIF, WebP up to about 4 MB; the newest three in a task are shown, older ones can be viewed again). Any tool can do the same by returning `media_type` and `image_base64` |
| Run Python and make files | A code tool in a sandbox (Pyodide in its own process): it reads and writes the task's files, installs the packages the task needs (openpyxl, python-docx, python-pptx, pypdf, xlsxwriter, pinned wheels) and then locks down; `filekit` makes Word, PDF, Excel, PowerPoint, charts, dashboards, diagrams and boards in one call |
| Search the web and read pages | HTTP tools: [SearXNG](https://docs.searxng.org/), the free open-source search engine you run yourself (`deploy/searxng`, no API key), and a fetch that takes the URL as its argument |
| Recall what worked and remember facts | SQL tools over the memory tables (`super_memory`): `remember` keeps a fact as yours, your group's, or (for facts about the work) everyone's; `recall` and `share_memory` |
| Know who it's working with | `remember_about_user` / `forget_about_user`: what you tell it about yourself, kept as your personal facts and shown at the start of each of your tasks (agent option `about_user_sql`), with the groups you're in; never contact details, ID numbers or secrets |
| Work in your other tools | **Connections** (Studio): sign in to Gmail, Google Drive, Calendar, Docs and Sheets, Microsoft 365 (Outlook, Teams, SharePoint, OneDrive), Google Cloud (BigQuery, Cloud SQL, Cloud Run, Logging…), Slack, HubSpot, Box, Dropbox, Notion, GitHub, GitLab, Linear, Jira, Stripe, Supabase and 70 other hosted MCP servers ([integrations](docs/integrations.md)), or add any MCP URL; their tools become tools every agent (or the ones you pick) can use, through the gate. Tokens are kept encrypted ([connections.md](docs/connections.md)) |
| Know what's been learned before | The context graph: at the start of a task, what's known about the things it names and what they connect to (agent option `context_graph`); `explore_context` to look further; each finished run read for what it mentions (`graph_extraction`) |
| Keep a to-do list and ask you questions | The `todo` and `ask_user` options |
| Find and read your earlier conversations | SQL tools over the stored threads (`search_chats`, `read_chat`): full-text search, only the caller's own conversations |
| Write tools when it needs the same calculation again, and reuse ones other agents wrote | The `build_tools` option: Python or JavaScript tools in the sandbox, registered in the tools catalog and posted to the feed with how they were used. Any agent's run finds them by meaning with `search_feed`, under the same gate, policies and grants |
| Decide by itself what's worth keeping, with no one asking | In the run, by the request's intent; and after it succeeds, a review of the run makes a tool (tested first), skill or agent when the work will recur (`agentsql.reuse_reviews`) |
| Write down how to do a task, or hand a kind of work to a new agent, for every agent to reuse | The `write_skills` and `create_agents` options: skills and agents posted to the feed like built tools; any run finds one, loads the skill or calls the agent |
| Follow a method for research reports, data analysis and writing documents | Three skills ([research-report](examples/skills/research-report), [data-analysis](examples/skills/data-analysis), [write-document](examples/skills/write-document)) it loads when a task matches: steps, a report and outline template, a guide to judging sources, and a Python script that profiles a CSV |

**Updates:** Pingu ships as a Studio template. When a newer Pingu ships with Studio than the one installed, Studio shows "A new version of Pingu is available" with an **Update** button, which imports it again on the model Pingu uses now (new versions of its agent, tools and policies; your conversations, files and memory stay). Developers regenerate the template with `npm run build:pingu`.

**Guardrails:** policies (with 16 tests) let `web_fetch` reach only public `https://` addresses, keep search to 10 results, cap text files it writes at 1 MB, and keep personal data and secrets out of memory. A conversation's files are capped at 40 MB in the database and 10 GB in all, with larger files (up to 1 GB each) in the file store (a folder or S3); the agent's spending is capped at $2 a task. Writing a file is safe to repeat after a crash; an edit isn't, so after a crash the agent is told its outcome is unknown.

**Its personality:** curious and practical, plain-spoken, honest about what it knows, and calm when a rule blocks something: it says which rule and why, then takes the allowed path. It's all in the agent's instructions (`SUPER_INSTRUCTIONS`), so you can change it.

The URL policy blocks the local, private and cloud-metadata addresses it can see in a URL. It can't see redirects or DNS, so run executors on a network that can't reach internal services.

## Concepts

### Models, tools and agents

| Object | Created with | Notes |
|---|---|---|
| **Model** | `agentsql.create_model(name, provider, options, secret_ref)` | Providers: `anthropic` (Claude API), `bedrock` (Amazon Bedrock, any tool-use model) and `scripted` (deterministic, for tests and demos). See [Model providers](#model-providers) |
| **Tool** | `agentsql.create_tool(name, kind, params, description, body, target, options)` | Kinds: `sql`, `code`, `function`, `http`, `mcp`, `agent`. Each new definition is a new version |
| **Agent** | `agentsql.create_agent(name, model, instructions, tools, output_schema, options)` | Versioned; each run pins the version it started with |

**Tool kinds**

| Kind | Runs where | Definition |
|---|---|---|
| `sql` | Inside Postgres | `body` is a query with `:param` placeholders. It can also use `:run_id`, `:root_run_id`, `:step_id`, `:tenant_id` and `:invoker` for the run that called it; Agentgres fills these in, and the model can't set them (unless the tool declares a parameter with that name) |
| `mcp` | Executor → MCP server | `target: {"server", "tool", "idempotency_arg"}`; stdio or streamable HTTP |
| `http` | Executor → HTTP API | `target: {"method", "url", "headers", "body"}` with `{{param}}` templating; sends `Idempotency-Key` |
| `agent` | A child run | `target: {"agent": "fraud_agent"}` |
| `code` | Executor, in a WebAssembly sandbox | `body` is JavaScript or Python (`sandbox.language`); see [Code tools](#code-tools) |
| `function` | Your Lambda function, HTTP endpoint or (development) local process | `target: {"lambda": …}`, `{"http": {"url", …}}` or `{"command": …}`; see [Writing tools](#writing-tools) |

**Tool options:** `side_effect` (`read` / `write`; SQL tools declared `read` run in a read-only transaction, so a write fails), `idempotency` (`none` / `key` / `natural`), `timeout_ms` (60000), `retry {max_attempts, base_ms, max_wait_ms}` (3 attempts; 5xx, 429 and network errors; never retries a non-idempotent write), `max_result_bytes` (32768; `0` for no limit), `select` (fields to keep), `sandbox {language, timeout_ms, memory_mb, shadow_result}`. An unknown option fails with `AS105`.

**Agent options:** `memory_scope`, `memory_mode` (`off` / `read` / `read_write`), `memory_match` (`auto`), `max_steps` (20), `max_depth` (3), `max_fanout` (10), `budget_usd`, `timeout` (`1 hour`), `require_eval`, `skills`, and the loop options below. The full list is in the [user guide](docs/user-guide.md#83-agent-options).

The model always gets one extra tool, `final_answer`, whose input schema is the agent's output schema. Calling it proposes the final output.

### Runs and steps

```
pending ─► runnable ─► running ─► succeeded
                ▲         │  ├──► waiting (approval · subagents · timer) ─► runnable
                └─ lease  │  ├──► failed · budget_exceeded · timed_out
                  expired │  └──► cancelled
```

```
proposed ─(gate)─► allowed ─► running ─► committed
              ├──► blocked                 └─► failed ─► running (retry, same key)
              └──► awaiting_approval ─(decided)─► re-gated
```

- A **step** is one proposed action: `tool`, `subagent`, `output` or `note` (reasoning with no action).
- Steps from one model turn share a `seq` and differ by `group_seq`.
- The model's reasoning for a turn is stored in `steps.thought`.
- Illegal transitions are rejected by a trigger (`AS002`), including any attempt to mark a step `allowed` directly.

### Policies and the gate

Before any policy runs, the gate applies **built-in checks** to every proposed tool call: the tool must be available to the agent (or unlocked by a loaded skill), its arguments must match the tool's parameters (required fields present, types right; blocked as `tool_args` otherwise), subagent depth must be within `max_depth`, at most `max_fanout` subagents may be started in one turn, and the run's budget must not be spent.

A policy is a boolean SQL expression checked at a **phase**:

| Phase | Checked when | Typical use |
|---|---|---|
| `on_run_start` | `run_agent()` is called | Who may run what, input rules |
| `before_tool` | A tool call is proposed | Limits, prerequisites, approvals |
| `before_output` | The final output is proposed | PII, format, business rules |

**Targets:** one agent, one tool (applies to every agent that can call it), or all agents. Policies of ancestor agents are inherited by subagent runs (`inherit`, default true).

**Outcomes** when the check is false: `deny` (step blocked, the model sees the message), `require_approval` (step paused, approval requested), `warn` (allowed, recorded).

**Bind variables** in checks: `:run_id`, `:root_run_id`, `:parent_run_id`, `:tenant_id`, `:agent`, `:agent_version`, `:tool`, `:invoker`, `:sandbox_mode`, `:step_seq`, `:depth`, `:args`, `:input`, `:output`, and any tool parameter or output field by name — typed from its schema, so `:amount <= 500` compares numbers.

**Built-in functions**

| Function | Meaning |
|---|---|
| `approval_granted()` | An approval for this step and this policy was granted |
| `step_exists(tool, predicate)` | A committed step for `tool` in this run satisfies `predicate` (SQL over the `steps` row, e.g. `result`) |
| `step_count(tool)` | Committed calls of `tool` in this run |
| `spent_usd('run' \| 'root' \| 'agent_day')` | Spend so far |
| `contains_pii(text)`, `contains_secret(text)` | Pattern-based detectors |
| `run_depth()`, `tool_idempotent(tool)` | Run tree depth; tool metadata |

**How policies run:** `create_policy` compiles the check into a real Postgres function (`agentsql_pol.<tenant>__<name>_v<n>`). Syntax errors fail at creation (`AS300`). For each proposed step, the gate trigger evaluates, in order:

1. Structural limits — the tool belongs to the agent; subagent depth.
2. The run's budget, across the whole run tree.
3. The output schema (for outputs): required fields, types, enums.
4. Applicable policies by priority. The first `deny` blocks; failing `require_approval` policies request approvals. **Errors fail closed.**

Each step records the policies that decided it, with versions and messages, in `steps.policy_result`.

### Approvals

- A failing `require_approval` policy creates a row in `agentsql.approvals` with the tool, arguments, message and input.
- The executor parks the run as `waiting` and releases its lease, so a run can wait for days at no cost.
- `agentsql.decide_approval(id, 'approve' | 'deny', reason, decided_by)` re-runs the gate for that step. Approved → `allowed`; denied → `blocked`, and the agent sees why.
- Unanswered approvals expire after `approval_ttl` (default 24 hours) through the reaper, and are treated as denied.
- Cancelling a run expires its pending approvals.

### Budgets

- **Per run:** `budget_usd` on the agent or in `run_agent` options. Spend is summed across the run and its subagents; when reached, further steps are blocked and the run ends `budget_exceeded`.
- **Per period:** `agentsql.create_budget(name, 'agent' | 'tenant', scope, limit_usd, 'day' | 'week' | 'month', 'deny' | 'warn')`, checked when a run starts.

### Access: grants and revokes

Every object has an owner, and what an agent may use, and who may run it, is granted in SQL. That matters even for one person: an agent exposed through the gateway (a support bot, say) can be run by callers who may not use every tool behind it. The full design is in [docs/design/16-grants.md](docs/design/16-grants.md).

```sql
SELECT agentsql.set_security_mode('enforced');          -- you become ADMIN; nothing is refused until you do this
SELECT agentsql.create_principal('portal', 'service', pg_role => 'portal_svc');
SELECT agentsql.create_principal('alice');                    -- a grantee must be a principal (AS101 otherwise)
SELECT agentsql.grant_privilege(ARRAY['INVOKE'], 'agent', 'support_bot', 'portal', with_tools => true);
SELECT agentsql.grant_privilege(ARRAY['APPROVE'], 'policy', 'refund_cap', 'alice');
SELECT * FROM agentsql.show_grants_for('portal');
```

Through agentsql-proxy the same is native SQL: `GRANT INVOKE ON AGENT support_bot TO SERVICE portal WITH TOOLS;`, `REVOKE …`, `SHOW GRANTS`, `ALTER AGENT … OWNER TO …` ([docs/native-sql.md](docs/native-sql.md#access)).

- **Who is calling.** The connection's database role (mapped to a principal with `create_principal(…, pg_role => …)`), or the `agentsql.principal` setting. When enforced, only an ADMIN may set it to someone else.
- **Runs use the caller's rights.** A tool call needs `EXECUTE` for both the agent and whoever started the run, so an agent can't be used to do what its caller couldn't. `GRANT … WITH TOOLS` grants an agent with its tools, skills and subagents in one go. `set_run_as(agent, 'owner')` is the explicit exception and needs an ADMIN.
- **No building around what you can't grant.** Creating an agent with a tool needs `EXECUTE WITH GRANT OPTION` on that tool; a policy on an agent needs `MANAGE` on it.
- **Approvals.** Deciding needs `APPROVE` on the policy, and `decided_by` is the caller.
- **Revokes take effect at the next step.** Revoking a grant others were given through it fails (`AS451`) unless `cascade => true`. A failed check raises `AS450`; in the gate it blocks the step and the agent sees why.
- **Open by default.** A new or upgraded database is in `open` mode: owners and grants are recorded but nothing is refused.
- **Who it protects against.** Callers who come through the gateway or your app (which sets who they are) are checked on everything, including what they read. A database login that can write Agentgres's tables is trusted; people allowed to write SQL tools or policy checks can read the database, and only ADMINs can make SQL tools that write; see the [threat model](docs/design/16-grants.md#threat-model-open-source).
- **Teams and companies** (groups, directory sync, sign-in per person, Access screens, lockdown) are in the managed version.

### Subagents

A tool of kind `agent` starts a **child run** with its own steps, linked by `parent_run_id` and `parent_step_id`. The parent waits, holding no lease, until the child finishes. The child's output becomes the parent step's result. Children inherit the sandbox mode, mocks, invoker and inherited policies, and their spend counts toward the root's budget. `agentsql.cancel_run(id)` cancels the whole tree.

**Parallelism.** All tool calls from one model turn run concurrently. If a turn calls several subagent tools, all child runs start together and the parent resumes once every child has finished.

### Planning, self-check and compaction

Four agent options change the loop. Each is stored in the agent's `options` and recorded as its own step kind, so it shows up in the run history and in replays.

| Option | What happens | Step kind |
|---|---|---|
| `plan_first: true` | Before the first action the model writes a short numbered plan (a separate request with no tools). The plan is pinned at the top of every later turn. If memory holds an **identical** plan for this goal, that plan is used and the planning call is skipped. | `plan` |
| `self_check: true` (`max_checks`, default 1) | When the model proposes a final answer, a separate review request compares it with the task, the plan and the tool results and returns `{"verdict":"approve"\|"revise","reason":...}`. On `revise` the reason goes back to the model and the loop continues; on `approve` the answer goes to the output gate. Policies still decide whether it is accepted. | `check` |
| `compact_at_tokens` (default 60% of the model's `context_window`, else 60,000), `history_window` (default 4 turns) | Before each model turn the executor estimates the prompt size. Above the budget, every turn older than the last `history_window` is summarized by the model, and the summary replaces those turns in later prompts. The full history stays in `agentsql.steps`. | `compaction` |
| `thread_window` (default 30 messages) | On a conversation, a run's model sees the earlier messages word for word, up to this many. Once more than that aren't covered by the conversation's summary, the executor folds all but the newest half into a rolling summary, written by the model and extending the previous one. Later runs see the summary followed by the messages after it, so nothing drops out unsummarized. Each message stays in `agentsql.messages`; the summary is kept there too, as a `system` message with `meta.kind = 'summary'` and `meta.upto_seq` (the last message it covers). Studio shows it collapsed. | (thread message) |

```sql
SELECT agentsql.create_agent('researcher', 'claude', 'Investigate thoroughly.', ARRAY['search','fetch_page'], NULL,
  '{"plan_first":true,"self_check":true,"max_checks":2,"compact_at_tokens":40000,"history_window":6}');

-- the summary currently standing in for older turns
SELECT summary, summary_upto_seq FROM agentsql.runs WHERE run_id = $1;
```

Planning, review and summary requests are counted as model calls and charged to the run's budget. Gate-wise, `plan`, `check` and `compaction` steps are notes: they don't act on anything, so they are committed without policy evaluation.

### To-do lists, plan sign-off and checking as it works

An agent that plans keeps its plan as a **to-do list**, and checking happens throughout the run, not only at the end.

**To-do list** (`plan_first` or `todo`). The first plan is parsed into items. The agent gets a built-in `update_plan` tool and is told to keep the list current: mark items `in_progress` and `done`, drop ones that turned out unnecessary, add new ones when results change the plan. Each update is a new `plan` step, so the history of how the plan changed is kept; the latest list is pinned at the top of every prompt. `update_plan` passes through the gate like any tool, so policies can govern plan changes. It is left out of learned memory plans.

**Plan sign-off** (`plan_approval`). The plan becomes an approval request (policy name `plan_approval`, optional `plan_approver_role`, `plan_approval_ttl`) and the run waits, holding no lease, before taking any action. Approve it and the run proceeds; deny it with a reason and the agent writes a new plan using that reason, which goes back for sign-off. After `max_plan_revisions` (default 3) rejections the run fails. With `plan_approval: 'new_only'`, a plan reused from memory needs no sign-off.

A request that needs no tools, such as a greeting, a general question or something outside the agent's job, gets no plan and no sign-off: the planner replies `NO_PLAN` (or writes a plan that names none of the agent's tools or skills), and the agent answers or declines, as its instructions say. The step gate enforces the rest. An agent with `plan_approval` cannot call a tool until a plan is committed, so if it skips planning and then reaches for a tool, the call is blocked, and it writes a plan that goes for sign-off.

```sql
SELECT approval_id, request->>'plan' FROM agentsql.approvals WHERE policy_name = 'plan_approval' AND status = 'pending';
SELECT agentsql.decide_approval('<approval_id>', 'deny', 'Use the staging database, not production', 'lead@acme');
```

**Progress reviews** (`review_on_error`, `review_every`, `max_progress_reviews` default 5). After a tool fails or is blocked, or every N turns, a reviewer looks at the plan and the recent steps and answers `continue` or `adjust` with a reason and optionally a revised to-do list. `adjust` is shown to the agent on its next turn and the revised list replaces the old one. This catches an agent retrying a broken tool, drifting from the task, or following a plan its results have contradicted.

**Output checks** (`checks`, `max_revisions` default 2). Test-like checks run on every proposed final answer before any model review:

```sql
SELECT agentsql.create_agent('report_agent', 'claude', 'Report the quarter total.', ARRAY['sales_total'], NULL, '{
  "checks": [
    {"name": "matches_ledger", "sql": "(:output->>''total'')::numeric = (SELECT sum(amount) FROM ledger WHERE quarter = :input->>''quarter'')",
     "message": "total must equal the ledger sum"},
    {"name": "cites_source", "code": "output.answer.includes(''ledger'') || ''say where the number came from''"}
  ],
  "max_revisions": 2 }');
```

SQL checks are boolean expressions over `:output` and `:input`, run **read-only** (an attempt to write fails the check). Code checks run in the QuickJS sandbox with `output`, `input` and `results` (the run's tool results); return `true` to pass, or `false` or a message to fail. Failures go back to the agent as a `check` step listing each failed check; if they still fail after `max_revisions` the run fails rather than returning a wrong answer.

**Separate reviewer** (`reviewer_model`). Progress reviews and the final self-check go to a different model row (another Claude model, or another provider), so the work isn't graded only by the model that did it. Its cost is charged to the run.

Every check is a `check` step with `args.phase` = `progress`, `checks` or `final`:

```sql
SELECT seq, args->>'phase' AS phase, args->>'verdict' AS verdict, thought AS reason
FROM agentsql.steps WHERE run_id = $1 AND kind = 'check' ORDER BY seq;
```

### Code tools

A tool of kind `code` runs **JavaScript** in a QuickJS interpreter compiled to WebAssembly, inside the executor process, or **Python** in Pyodide (CPython compiled to WebAssembly) in a separate, locked-down process (`"language": "python"`).
- **JavaScript (QuickJS):** no file system, network, process or module access, with a memory cap and an interrupt deadline.
- **Python (Pyodide):** runs under Node's permission model. It can read only Pyodide's files; the network, signals and the JavaScript bridge are disabled; and a call past its time limit kills the process. The standard library is available, and so are [approved packages](#python-packages).
- **Inputs and results:** the tool's arguments are in `input` (Python also has `args`). The value of the last expression is the result, and printed output is returned as `logs`.

```sql
-- fixed code
SELECT agentsql.create_tool('sum_lines', 'code',
  '[{"name":"items","type":"array"}]', 'Total the line items exactly',
  'input.items.reduce((t, i) => t + i.qty * i.price, 0)', NULL,
  '{"sandbox":{"language":"javascript","timeout_ms":500,"memory_mb":16}}');

-- model-written code: no body; the model passes `code` (and optional `input`)
SELECT agentsql.create_tool('run_js', 'code',
  '[{"name":"code","type":"string"},{"name":"input","type":"object","required":false}]',
  'Run JavaScript. `input` holds the input; the last expression is the result', NULL, NULL,
  '{"sandbox":{"timeout_ms":2000,"memory_mb":32}}');
```

Results look like `{"value": 42, "logs": ["..."]}`. A loop that runs past `timeout_ms` fails the step with error class `timeout`; a thrown error fails it with `code_error`. Code tools have no side effects, so they also run in `stub` and `shadow` sandboxes. Code tools go through the gate like any other tool, so policies can inspect `:code`. Code that needs packages outside the [approved list](#python-packages), the network or secrets belongs in a `function` tool; see [Writing tools](#writing-tools).

### Pingu's files: uploads and outputs

Pingu's workspace keeps what you give it apart from what it makes:

- **`uploads/`** holds attachments, each under a name of its own (`sales.csv`, then `sales-1.csv`). Agents never
  change them: writing or editing one saves a copy under `outputs/`.
- **`outputs/`** holds what an agent makes, by any route: `write_file`, `edit_file`, `run_python`, the
  `save_*` file makers, and downloads with `save_as`. A path without the folder is put there (`report.docx` becomes
  `outputs/report.docx`).
- **`work/`** holds an agent's working files: chunks of a long document, drafts, notes. They stay where they're
  written and later steps can read them, but the chat doesn't show them as results. In the chat, a message shows
  the files its answer names, first; the rest (and working files) are behind "Show N more files".
- **Unique names.** A file an earlier message made is never overwritten: the new file gets the next free name
  (`report-2.docx`), and the tool's result says which. Within one task (a message and its sub-runs), writing a file
  again updates the one that task made, under the name it got. So edits and repeated code runs don't pile up copies,
  and each version a conversation produced is kept.
- **Finding files.** `read_file`, `edit_file` and plan output checks find a file by the name the agent asked for
  (`report.docx` finds `outputs/report.docx`, or this task's `report-2.docx`). In `run_python`, each output is also
  visible under that name, so code that opens `data/sales.csv` after saving it finds it. Anything the code changes is
  saved by the same rules.

The rules are in the workspace's SQL (`workspace.place`, `workspace.resolve`, `workspace.sandbox_files`), so every
tool that writes through `workspace.write` follows them. Studio's own writes (attachments) go where they say.

### Large files: the file store

A workspace file over 1 MB keeps only its record in the database (path, size, SHA-256, a preview, and its key)
and its bytes in a file store, so attachments, downloads and generated files can be large: up to 1 GB a file and
10 GB a conversation. Everything that reads or writes files uses it: `run_python`, `web_fetch` with `save_as`
(downloads are saved as their bytes), Studio's uploads, and Studio's downloads (with byte ranges, so videos play).
`read_file` shows a large text file's start; `edit_file` sends the model to `run_python` for it.

| `AGENTSQL_FILE_STORE` | Where the bytes go |
|---|---|
| unset | a folder: `~/.agentsql/files` |
| `/some/dir` or `file:///some/dir` | that folder (a shared volume serves several machines) |
| `s3://bucket/prefix` | S3, with credentials and region as the AWS SDK finds them; for MinIO or another S3-compatible store, also `AGENTSQL_S3_ENDPOINT=http://host:9000` |
| `off` | none: files stay in the database, with its limits (1 MB text, 10 MB binary, 40 MB a conversation) |

A folder serves one machine: with executors on several machines, use S3 (or one shared volume), and give Studio the
same setting. Keys are content-addressed (`tenant/workspace/sha256`), so a retried write stores nothing twice.
Workspace files are served by Studio as downloads (media and PDF inline), never as pages on its origin.

### Python packages

Python code tools can use Pyodide's prebuilt packages (numpy, pandas, scipy and a few hundred more), and the libraries for working with files: openpyxl (Excel), xlsxwriter, python-docx (Word), python-pptx (PowerPoint) and pypdf (PDF). Pyodide doesn't build those, so Agentgres pins their PyPI wheels by version and SHA-256 and checks them exactly like Pyodide's. A package is used once two things are true:

1. **The tenant allows them.** An ADMIN keeps the list: `SELECT agentsql.allow_python_package('pandas')`, `disallow_python_package`, `python_packages_allowed()`, or `agentsql python-packages allow pandas --db …`. The file libraries (and Pillow and lxml, which they use) are on it unless an ADMIN disallows one. The executor checks the list before every call, so taking a package off it stops the tools that use it.
2. **The executor has them.** On each executor's machine, `agentsql python-packages fetch pandas` downloads the wheels, and everything they depend on, into `~/.agentsql/python-packages/<pyodide version>` (or `AGENTSQL_PYTHON_PACKAGES`). Every file is checked against the SHA-256 in the lockfile of the Pyodide release Agentgres ships with. `--from` takes another URL, a folder of wheels, or a Pyodide release archive, for machines without internet access.

**A task's environment.** A code tool with `sandbox.requirements_param` (Pingu's `run_python` has `requirements`) takes the packages a task needs on its first call, like creating a virtual environment and installing into it: the executor resolves them, fetches them, and every later call of the run runs with them. Besides Pyodide's packages and the file libraries, any pure-Python package on PyPI works: the executor takes its `py3-none-any` wheel and its dependencies (by their markers, for the sandbox's Python), and pins each in the package folder (`resolved.json`) on first use, with PyPI's SHA-256. A package that needs compiled code and isn't one of Pyodide's can't run in the sandbox, and the result says so. Packages still have to be allowed: `allow_python_package('*')` allows any, and `disallow_python_package` then takes one off.

A package a tool lists in `optional_packages` that's allowed but not on the machine yet is fetched by the executor the first time code imports it, with the same checks (and once more if the code fails with `No module named …` for it, for imports the executor can't see in the code). Set `AGENTSQL_PYTHON_FETCH=0` on executors that must use only what an operator fetched, and `AGENTSQL_PYTHON_PACKAGES_FROM` for another source. The sandbox itself never downloads anything: it loads a tool's packages from that folder when its process starts, before it locks itself down, so the network stays off and the JavaScript bridge stays blocked. Each set of packages gets its own process.

A tool names its packages in its sandbox settings, and an agent that builds tools names them in `build_tool` (`"packages": ["pandas"]`):

```sql
SELECT agentsql.create_tool('describe_csv', 'code', '[{"name":"csv","type":"string"}]', 'Summarize a CSV',
  'import io, pandas as pd
pd.read_csv(io.StringIO(input["csv"])).describe().to_dict()', NULL,
  '{"sandbox":{"language":"python","packages":["pandas"],"timeout_ms":20000}}');
```

**Packages that aren't on the list.** When an agent builds a tool that needs one, the tool isn't created. It's kept as a draft (`agentsql.tool_drafts`) and sent to an approval (`policy_name = 'tool_draft'`) that only an ADMIN can decide, showing the code and the packages. The run carries on without the tool. Once approved, a person deploys it:

```bash
agentsql tool deploy-draft fit_curve --db … --role arn:aws:iam::…:role/agentsql-tool-vpc-only \
  --subnets subnet-a,subnet-b --security-groups sg-…
```

This installs the packages as binary wheels only (no install scripts run), records the versions installed, and deploys the code as an AWS Lambda function in the given subnets. It then registers the function as the agent's tool and posts it to the feed. For the function to have no network, use private subnets with no NAT gateway and no VPC endpoints. Give it a role with only the network-interface permissions Lambda needs to join a VPC (`AWSLambdaVPCAccessExecutionRole`) and nothing else. `--allow-internet` deploys without a VPC, if you decide the tool needs it. `agentsql tool drafts --db …` lists drafts and where they stand.

### Durability, leases and idempotency

- Executors claim runs with `exec_claim_runs` using `FOR UPDATE SKIP LOCKED`, so two executors never take the same run.
- A claim is a lease (default 60 seconds) renewed by heartbeats. Every executor write is fenced on the lease (`AS500` if lost).
- The **reaper** (`agentsql.exec_reap()`, run by executors) returns expired leases to `runnable`, fires timers, expires approvals and times out runs past their deadline.
- Every write step gets an idempotency key derived from the run, step and arguments. After a crash, the retry uses the **same key**, so a tool that honours keys performs the action once.
- If a write tool does **not** support idempotency and a crash left its outcome unknown, it is not retried: the step fails with `uncertain_outcome` (`AS501`) and the agent is told.

### Sandboxes and replay

| Mode | Read tools | Write tools | Memory |
|---|---|---|---|
| `live` | Real | Real | Learns |
| `shadow` | Real | **Recorded, not performed** (`{"shadow": true, "intended": ...}`) | Not written |
| `stub` | Mocks or recordings; read-only SQL tools run locally | Mocks or recordings only — never real | Not written |

```sql
SELECT agentsql.run_agent('triage_agent', '"Ticket 42"', '{"sandbox":"shadow"}');
SELECT agentsql.create_mock('issue_refund', '{}', '{"refund_id":"rf_mock"}');   -- JSON-containment match
SELECT agentsql.run_agent('refund_agent', '"Order A-1042"', '{"sandbox":"stub","mocks":[{"tool":"issue_refund","args_match":{},"result":{"ok":true}}]}');
```

**Replay** re-runs a recorded run in stub mode. Tool results come from the original recording, so there are no side effects; you can swap the model or agent version and compare:

```sql
SELECT agentsql.replay_run('<run_id>', '{"model":"cheaper_model"}');
SELECT agentsql.replay_diff('<replay_run_id>');   -- {same_trajectory, original_cost, replay_cost, steps[]}
```

A stub-mode call with no matching mock or recording fails with `AS700`.

### Learning memory

When a **live** run of an agent with a `memory_scope` finishes, memory learns from it straight away, in the database (no model needed):

- **A plan graph.** Nodes are the committed tool calls, grouped by turn (calls in one turn ran in parallel), plus an answer node carrying the answer's categorical fields (`decision = "approve"`). Every argument records **where its value came from**: the request, an earlier tool's result (with its path, e.g. `get_order 0.amount`), or a literal.
- **A normalized goal.** IDs, amounts and emails become placeholders, so "Order A-1042 arrived broken" and "Order A-1043 arrived broken" share a goal.
- **A goal graph with branches.** All remembered paths for a goal are merged. Where they split, the branch is labelled with a condition read from the results the runs actually saw, for example `fraud_check.risk <= 0.05` → refund, `fraud_check.risk >= 1` → escalate.
- **Facts** (scope option `facts: true`): what read tools returned, as subject–predicate–object (`order_id=A-1042`, `get_order.amount`, `42`). Newer values supersede older ones; personal data and secrets are skipped.

If the scope names an **`extractor_model`**, a background job then has that cheap model write the Gherkin wording. The database accepts it only if every node has a scenario, each names its tool, and no personal data or run values (IDs, amounts) leaked into the text; otherwise the template stays.

At the start of the next run, the executor calls `memory.match_plan(...)` (agent option `memory_match`, default `auto`):

| Match | Meaning | What the model gets |
|---|---|---|
| `identical` | Same normalized goal, plan active with enough successes | The goal's branching checklist (or the plan, if only one path) |
| `closest` | Similar goal by embedding cosine | The plan as an example |
| `structural` | Loosely similar goal; a tool flow that worked for at least two different goals | The flow as a skeleton, with evidence pooled across goals |
| `generated` | Nothing suitable | Nothing — plans from scratch |

```
1. get_order(order_id ← request)
2. fraud_check(order_id ← request)
- If fraud_check.risk <= 0.05 (seen in 2 runs):
   3. issue_refund(amount ← get_order 0.amount, order_id ← request)
   4. answer with decision = "approve"
- If fraud_check.risk >= 1 (seen in 1 run):
   3. answer with decision = "escalate"
```

Plans are scored from outcomes with time decay: score = (Σw·successes + 1) / (Σw + 2), w = exp(−age / `decay_days`). They become `active` after `promote_after` uses with score ≥ `min_success`, and `retired` below `retire_below` after 10 uses. `agentsql.record_outcome(...)` feeds feedback back into scores; `memory.promote_plan` / `memory.retire_plan` override; `memory.forget_run` removes everything learned from a run.

```sql
SELECT memory.create_scope('refund_memory', '{"extractor_model":"haiku","facts":true,"decay_days":90}');
SELECT * FROM memory.match_plan('Order B-9 arrived broken', 'refund_memory', 'auto');
SELECT * FROM memory.match_procedure('issue_refund', 'Order B-9 arrived broken', 'refund_memory');  -- where arguments came from
SELECT * FROM memory.query_facts('refund_memory', 'order_id=A-1042');
SELECT memory.stats('refund_memory');                -- reuse rate, cost per success by plan source, extraction jobs
SELECT * FROM memory.stats_series('refund_memory', 10);   -- the same, per batch of runs
```

**Search by meaning.** Executors embed facts, learned plans and conversation messages with an embedding model (a small local model by default; Ollama, OpenAI-compatible or Bedrock as options), so "who handles invoices?" finds "billing service · owner · payments team". Plans are matched by meaning at run start, SQL tools can search by meaning (`:embed_<param>`), and pgvector does the comparing when the database has it. See [Search by meaning](docs/memory.md#search-by-meaning).

On a fixed workload of 48 refund requests, memory reuses a plan in 96% of runs ([benchmark](docs/memory-benchmark.md)). The extractor model can be scored on the bundled extraction eval set: `agentsql memory eval-extraction --provider anthropic --model <id>`. Full guide: [docs/memory.md](docs/memory.md).

### The context graph

Everything agents learn and do is also a graph: runs, steps, files, facts, the things facts are about (entities), and decisions, linked with where each came from and when it held. Agents use it, and so can you:

- **At the start of a task** (agent option `context_graph`), the agent gets what's known that bears on it: facts about the things the request names and what they connect to, best first (`memory.context`).
- **Names are resolved**: "billing" and "Billing Service" are linked as the same thing, by meaning or after a model checks; you can link or separate names yourself (`memory.alias_entity`, `memory.unalias_entity`).
- **Decisions are recorded**: each action, policy outcome, approval and answer, with what the agent had in view at the time. `memory.why(node)` answers "why did it do that?".
- **Extraction** (agent option `graph_extraction`): after a run, a cheap model records what it mentioned and the relations it stated, marked unconfirmed; a fact stated later replaces what was noticed.
- **In Studio**, the Context graph page shows what's known and made around anything, with a Why panel; "Show activity" shows how a run worked.

```sql
SELECT line FROM memory.context('who should I ask about a billing outage?');
SELECT decision, decided_by, informed_by, detail FROM memory.why(memory.graph_node('step', '<step_id>'));
```

See [docs/memory.md](docs/memory.md#the-context-graph) and the design, [docs/design/19-context-graph.md](docs/design/19-context-graph.md).

### Personal, group and shared memory

A fact or graph link belongs to a person, a group, or everyone who uses the agent. Each person sees what's shared, their own, and their groups' (groups come from `agentsql.principal_groups()`: your directory, with agentsql-managed). What someone tells an agent about themselves, and what's noticed in their conversations, is theirs; sharing widens step by step (`memory.share_fact(fact, run, to)`), and when a group's fact differs from everyone's, both are shown, labelled, the more specific first. See [docs/memory.md](docs/memory.md#personal-and-shared).

### Evals and policy tests

**Policy tests** pin a policy's intended behaviour. A new version of a policy is refused (`AS212`) if any of its tests fail.

```sql
SELECT agentsql.create_policy_test('refund_cap', '{"args":{"amount":900}}', 'fail');
SELECT agentsql.test_policies();     -- {tests, failed, passed, failures}
```

**Evals** run a dataset of cases through an agent in a sandbox and score them:

```sql
SELECT agentsql.create_dataset('refund_golden');
SELECT agentsql.add_case('refund_golden', '"Order A-1042 arrived broken"', '{"decision":"approve"}',
  '{"mocks":[{"tool":"issue_refund","args_match":{},"result":{"ok":true}}],
    "expected_trajectory":{"order":["get_order","fraud_check","issue_refund"]},
    "expected_policy":{"fraud_first":"pass"}}');

SELECT agentsql.create_scorer('decision_exact', 'exact', '{"field":"decision"}');
SELECT agentsql.create_scorer('path', 'trajectory', '{}');
SELECT agentsql.create_eval('refund_accuracy', 'refund_agent', 'refund_golden',
  '[{"scorer":"decision_exact","weight":0.7},{"scorer":"path","weight":0.3}]', 0.9);
```

| Scorer kind | Scores |
|---|---|
| `exact` | Output field equals the expected value |
| `numeric` | Within a tolerance |
| `schema` | The run succeeded with a valid output |
| `sql` | Any SQL expression over `output`, `expected`, `run_id` returning 0–1 |
| `trajectory` | `must_call`, `must_not_call`, `order` of tool calls |
| `policy` | Expected policy outcomes occurred |
| `cost` | Run tree cost ≤ `max_usd` |

**Eval gates:** an agent created with `"require_eval": {"eval": "refund_accuracy", "threshold": 0.9}` gets new versions as **candidates**. `agentsql.activate_agent_version(name, version)` refuses (`AS210`) until a passing eval run exists for that version. Run evals with the SDK (`runEval`, `deployAgentVersion`) or the CLI (`agentsql eval refund_accuracy`, exit code 1 on failure, for CI).

### Skills

Skills package reusable know-how in the open **Agent Skills** format: a folder with a `SKILL.md` (YAML frontmatter plus Markdown instructions) and optional bundled files. Agentgres stores them as governed, versioned objects. Design: [docs/design/15-skills.md](docs/design/15-skills.md).

```
refund-procedure/
├── SKILL.md                    name, description, allowed-tools, instructions
└── references/refund-policy.md read on demand
```

**How agents use them**

1. An agent lists the skills it may use (`"skills": ["refund-procedure"]`). The model sees only each skill's **name and description**.
2. When a task matches, the model calls the built-in `load_skill(name)`. That's a step like any other: it goes through the gate and is recorded, including the version loaded.
3. Loading returns the instructions and a list of bundled files; `read_skill_file(name, path)` reads one.
4. Tools in the skill's `allowed-tools` **become available only after the skill is loaded** in that run. Calling one earlier is blocked with `tool "issue_refund" is unlocked by skill refund-procedure; load it first with load_skill`.
5. Policies targeted at a skill (`{"kind":"skill","name":"refund-procedure"}`) apply only to runs that loaded it.

```sql
-- Import a folder (SDK: importSkill(client, dir); CLI: agentsql skill import ./refund-procedure)
SELECT agentsql.create_skill('refund-procedure', 'How to handle a refund request end to end',
  '# Refund procedure ...', '{"tools":["issue_refund"],"files":{"references/refund-policy.md":"..."}}');

SELECT agentsql.create_agent('skilled_refund_agent', 'claude', 'Load a skill when a task matches it.',
  ARRAY['get_order','fraud_check'], NULL, '{"skills":["refund-procedure"]}');   -- no issue_refund until the skill is loaded

SELECT agentsql.create_policy('refund_skill_limit', '{"kind":"skill","name":"refund-procedure"}', 'before_tool',
  ':amount <= 800', 'deny', '{"phase_tool":"issue_refund"}');
```

**Learned skills.** A plan that memory has learned can be turned into a draft skill for a person to review, then published and shared — including outside Agentgres, since export writes a standard `SKILL.md` folder:

```sql
SELECT memory.draft_skill_from_plan('<plan_id>', 'learned-refund');   -- status 'draft', invisible to agents
SELECT agentsql.get_skill('learned-refund', 1);                        -- review the generated instructions
SELECT agentsql.publish_skill('learned-refund', 1);                    -- now active and attachable
```

Other functions: `agentsql.attach_skill`, `detach_skill`, `retire_skill`, `get_skill`, `skill_file`, `export_skill`. Bundled scripts are stored but not executed in this release (that will go through sandboxed code tools).

---

### Conversations

Talk to an agent in a **thread**: messages in, the reply streamed back as it's written, tool calls shown as they happen, and questions from the agent (`ask_user`) answered in the same thread. All of it goes through the same gate, approvals and budgets as any run.

```bash
npx tsx src/cli.ts chat --demo        # a support agent on an in-memory database, no keys needed
```

```sql
SELECT agentsql.start_thread('support_agent');                    -- → thread_id
SELECT agentsql.send_message('<thread_id>', 'My parcel arrived broken');
-- delivered as: answer (to the agent's open question) | queued (to the run in progress) | next_run (plan_approval agents: waits for a run of its own) | new_run (with the thread as history)
SELECT seq, role, content FROM agentsql.thread_messages('<thread_id>');
LISTEN agentsql_thread_<thread id without dashes>;               -- live message, step, run and delta events
```

`agentsql serve` puts an HTTP API with Server-Sent Events in front of it. Guide: [docs/conversations.md](docs/conversations.md).

## Writing tools

Tools can be SQL queries, sandboxed **JavaScript or Python** code, **functions** (your own code on AWS Lambda, behind an HTTP endpoint, or a local process while developing), HTTP calls, MCP tools or other agents. The `agentsql tool` CLI works on tool folders: a `tool.yaml`, a handler and tests. It runs the tests, decides where the tool should run, and registers it:

```bash
agentsql tool init ./score_claim --runtime python
agentsql tool test ./score_claim
agentsql tool deploy ./score_claim --db postgres://…     # sandbox if it needs nothing else, otherwise a Lambda function
```

The full guide is in [docs/tools.md](docs/tools.md): the sandbox's isolation, the function protocol, signed HTTP calls, Lambda deployment and the `tool.yaml` reference.

## Native SQL (agentsql-proxy)

Everything above uses SQL functions, which work on PGlite and any Postgres. With **agentsql-proxy** (Rust, in `proxy/`) you can also write Agentgres as statements, from psql or any Postgres client or driver:

```sql
CREATE MODEL claude PROVIDER anthropic WITH (name = 'claude-sonnet-5-5') SECRET 'env:ANTHROPIC_API_KEY';

CREATE TOOL get_order KIND sql PARAMS (order_id text DESCRIPTION 'Order ID like A-1042')
  DESCRIPTION 'Fetch an order'
  AS $$SELECT id, amount FROM orders WHERE id = :order_id$$;

CREATE TOOL issue_refund KIND mcp PARAMS (order_id text, amount numeric)
  TARGET MCP payments.refund WITH (side_effect = write, idempotency = key, idempotency_arg = idempotency_key);

CREATE AGENT refund_agent MODEL claude TOOLS (get_order, fraud_check, issue_refund)
  INSTRUCTIONS 'You handle refund requests. Verify the order, check fraud risk, then decide.'
  OUTPUT (decision text CHECK IN ('approve', 'deny', 'escalate'), reason text, amount numeric OPTIONAL)
  WITH (memory_scope = 'refund_memory', max_steps = 10, budget_usd = 0.5, plan_approval, self_check);

CREATE POLICY refund_cap ON TOOL issue_refund BEFORE CALL
  CHECK (:amount <= 500 OR approval_granted())
  ELSE REQUIRE APPROVAL FROM finance MESSAGE 'Refunds over $500 need finance approval';

RUN AGENT refund_agent WITH INPUT 'Order A-1042 arrived broken';
SHOW APPROVALS;
APPROVE PLAN FOR RUN '…' BECAUSE 'looks right';
SHOW RUN '…';
```

```bash
cd proxy && cargo build --release
./target/release/agentsql-proxy --listen 127.0.0.1:6432 --upstream 127.0.0.1:5432
psql "postgres://user:pass@127.0.0.1:6432/mydb"
```

The proxy speaks the Postgres wire protocol. It parses Agentgres statements with **Apache DataFusion's SQL parser** and rewrites each into a call to the matching `agentsql.*` function. Everything else, including ordinary queries, transactions, prepared statements, `COPY`, authentication and errors, goes to Postgres untouched. Agent statements still run inside Postgres, so the policy gate applies exactly as before. Each client keeps its own Postgres connection, so `BEGIN; CREATE AGENT …; CREATE POLICY …; COMMIT;` is atomic. A malformed statement returns a normal syntax error (`42601`) with its position. `agentsql-proxy translate "<sql>"` prints a translation without a database.

The full grammar is in [docs/native-sql.md](docs/native-sql.md). The proxy supports TLS for clients and for its connection to Postgres (`--tls-cert`, `--require-tls`, `--upstream-tls verify-full`). The embedded PGlite mode can't use the proxy.

## TypeScript SDK

```ts
import { AgentSQL, Executor, AnthropicModel, BedrockModel, ScriptedModel, providerRegistry, runEval, deployAgentVersion } from 'agentsql';

// Open a database and apply the schema
const client = await AgentSQL.open('pglite:./data', { tenant: 'acme', principal: 'mahesh' });   // or a postgres:// URL

// Define things (same as the SQL functions)
await client.createModel('claude', 'anthropic', { name: 'claude-sonnet-5-5' }, 'env:ANTHROPIC_API_KEY');
await client.createTool({ name: 'get_order', kind: 'sql', description: 'Fetch an order',
  params: [{ name: 'order_id', type: 'string' }], body: 'SELECT * FROM orders WHERE id = :order_id' });
await client.createAgent({ name: 'refund_agent', model: 'claude', tools: ['get_order'], instructions: '...',
  output_schema: { type: 'object', properties: { decision: { type: 'string' } }, required: ['decision'] } });
await client.createPolicy({ name: 'refund_cap', target: { kind: 'tool', name: 'issue_refund' }, phase: 'before_tool',
  phase_tool: 'issue_refund', check: ':amount <= 500 OR approval_granted()', on_fail: 'require_approval' });

// Run an executor in the same process (or as a separate service)
const executor = new Executor({
  db: client.db,
  model: providerRegistry({ anthropic: new AnthropicModel(), bedrock: new BedrockModel() }),
  mcpServers: { payments: { command: 'node', args: ['payments-server.js'] } },
  concurrency: 10,
  onEvent: (e) => console.log(e.type, e.run_id),
});
executor.start();                  // background polling; or executor.runUntilIdle() in scripts and tests
// Per-run executors (e.g. AWS Lambda started by the database):
//   await executor.runOne(runId, { timeBudgetMs: 10 * 60_000 });  // claims that run; hands it back as runnable before the budget runs out
//   await executor.drain({ timeBudgetMs: 60_000 });                // reap, then work through runnable runs
// Executors take the tenant from each run, so their connections need no tenant setting (works with RDS Proxy).
// TLS to Postgres: AgentSQL.open(url, {}, { pool: { ssl: { ca: rdsBundlePem } } }), or ?sslmode=verify-full&sslrootcert=… in the URL.

// Run agents
const runId = await client.run('refund_agent', 'Order A-1042 arrived broken', { sandbox: 'live' });
const run = await client.waitFor(runId, { stopOnWaiting: true });

// Approvals, replay, outcomes, memory
for (const a of await client.pendingApprovals()) await client.decideApproval(a.approval_id, 'approve', 'ok', 'lead');
const replayId = await client.replay(runId);
await client.recordOutcome(runId, true, 1.0, 'customer confirmed');
console.log(await client.memoryStats('refund_memory'));

// Evals and gated deploys
const result = await runEval(client, executor, 'refund_accuracy');
await deployAgentVersion(client, executor, { ...agentDefinition, require_eval: { eval: 'refund_accuracy', threshold: 0.9 } });

await executor.stop();
await client.close();
```

**Writing your own scripted model** (deterministic tests without an API key):

```ts
const model = new ScriptedModel({
  my_agent: (c) => c.done('get_order')
    ? { final: { decision: 'approve', reason: 'ok' } }
    : { toolCalls: [{ name: 'get_order', args: { order_id: 'A-1042' } }] },
});
```

A script receives the input, every step so far (`c.steps`, `c.done(tool)`, `c.last(tool)` with policy messages) and any remembered plan (`c.plan`).

**Custom tool adapters** implement `ToolAdapter.execute(tool, args, ctx)` and can be passed as `adapters: { http, mcp, sql }`.

---

## CLI

```
agentsql demo                                     Run the end-to-end demo
agentsql migrate  --db <spec> [--out-of-order]    Apply pending schema migrations
agentsql migrate status --db <spec>               List migrations: applied, pending, or changed
agentsql migrate new <name>                       Create the next sql/migrations/V<n>__<name>.sql
agentsql executor --db <spec> [--mcp mcp.json] [--id name] [--embedder spec] [--allow-local-functions]
                                                  Run an executor (providers: anthropic, bedrock, scripted)
agentsql embeddings [status|backfill] --db <spec> [--embedder spec]  What is embedded; embed everything now
agentsql eval <name> --db <spec> [--mcp mcp.json] Run an eval; exit code 1 if it fails
agentsql test-policies --db <spec>                Run policy tests; exit code 1 if any fail
agentsql runs --db <spec> [--limit n]             List recent runs
agentsql sql --db <spec> "<query>"                Run a query, print rows as JSON
agentsql skill import <dir> --db <spec> [--draft] Import an Agent Skills folder
agentsql skill export <name> <dir> --db <spec>    Write a skill as an Agent Skills folder
agentsql skill list --db <spec>                   List skills
agentsql tool init|test|dev|deploy <dir> …        Tool folders (docs/tools.md)
agentsql tool drafts --db <spec>                  Tools agents wrote that need packages not approved for the sandbox
agentsql tool deploy-draft <name> --db <spec> --role <arn> --subnets <ids> --security-groups <ids>
                                                  Deploy an approved draft to Lambda as the agent's tool (Python packages)
agentsql python-packages fetch <name>… | list     Fetch Pyodide packages for the sandbox on this machine; list them
agentsql python-packages allowed|allow|disallow <name> --db <spec>
                                                  The packages this tenant's code tools may use (allow/disallow: ADMIN)
agentsql chat <agent> --db <spec> [--thread id] [--no-executor] [--verbose]
                                                  Talk to an agent in the terminal (chat --demo: no setup)
agentsql serve --db <spec> [--port 8080] [--host] [--token] [--executor] [--cors origin]
                                                  HTTP gateway for conversations (Server-Sent Events)
agentsql studio --db <spec> [--port 7700] [--host] [--token] [--executor] [--mcp f.json] [--proxy url] [--verbose]
                                                  The web console (docs/studio.md)
agentsql export <agent>... --db <spec> [--format sql|agentsql|json] [--out file]  An agent and all it needs, as a SQL script
agentsql import <file.sql|file.json> --db <spec> [--proxy url] [--overwrite]  Recreate exported agents on another database
agentsql memory stats <scope> [--batch n] | extract | eval-extraction …  Memory reuse stats, extraction jobs, extractor eval
agentsql grant <privs> <kind> <name> <grantee> --db <spec> [--grant-option] [--with-tools]
agentsql revoke <privs> <kind> <name> <grantee> --db <spec> [--cascade] [--with-tools]
agentsql access mode [open|enforced] | show <principal> | show <kind> <name> | whoami
agentsql access principal <name> [--kind user|service] [--pg-role r] | owner <kind> <name> <new owner> | run-as <agent> caller|owner

Options: --tenant <id>  --principal <name>  --concurrency <n>  --quiet
```

During development use `npx tsx src/cli.ts ...`; after `npm run build` use `node dist/src/cli.js ...`.

---

## Configuration

**Executor secrets and powers in enforced tenants.** When other people define tools:
- `AGENTSQL_SECRET_ENV` lists the environment variables tools may use as secrets, and where they may send them: `GITHUB_TOKEN@api.github.com,SLACK_TOKEN@slack.com|hooks.slack.com`. A model's `env:` key must be listed too.
- `AGENTSQL_LAMBDA_ALLOW` lists the Lambda functions function tools may invoke: names or ARNs, with a trailing `*` for a prefix.
- Local command functions are refused.
- HTTP tools can't reach private or local addresses unless the host is in `AGENTSQL_HTTP_ALLOW`.
- `AGENTSQL_MCP_ALLOW` (optional) narrows which MCP servers or tools definitions may use.
- Python code tools need `AGENTSQL_PYTHON_IN_ENFORCED=1`. Setting it accepts that Python code may reach the executor's JavaScript and network.
- Open tenants (the default) aren't affected, except that every run gets its own Python process.

**Database spec** (`--db`, or `AGENTSQL_DB`):

| Spec | Meaning |
|---|---|
| `pglite` | Embedded, in memory |
| `pglite:./data` | Embedded, persisted to a directory |
| `postgres://user:pass@host:5432/db` | PostgreSQL 15+ |

**Session settings**, set per connection:

| Setting | Default | Used for |
|---|---|---|
| `agentsql.tenant_id` | `default` | Tenant of everything created and run |
| `agentsql.principal` | `current_user` | Invoker of runs; approver when `decided_by` is omitted |

**MCP servers** (`--mcp mcp.json`, or `mcpServers` in code):

```json
{
  "payments": { "command": "node", "args": ["payments-server.js"], "env": { "API_KEY": "env:PAYMENTS_API_KEY" } },
  "crm":      { "url": "https://crm.internal/mcp", "headers": { "authorization": "Bearer {{env:CRM_TOKEN}}" } }
}
```

A server started as a process gets only `PATH`, `HOME` and similar basics plus its `env`, not the executor's environment: your model keys and cloud credentials stay with the executor. Values written `env:VAR` are read from the executor's environment. Set `"inheritEnv": true` to pass everything (not recommended for third-party servers).

**Secrets:** models reference keys as `env:VAR`; the Anthropic provider also falls back to `ANTHROPIC_API_KEY`. Bedrock uses the standard AWS credential chain. No secret is written to the database.

### Model providers

| Provider | Model options | Credentials |
|---|---|---|
| `anthropic` | `name` (model ID, default `claude-sonnet-5-5`), `max_tokens`, `temperature`, `tool_choice` (`any` default, or `auto`; a model that rejects `any` falls back to `auto` by itself), `prompt_cache` (default on), `cache_read_multiplier` (0.1) / `cache_write_multiplier` (1.25), `summary_model`, `review_model` with `review_price_in_per_mtok` / `review_price_out_per_mtok`, `context_window`, `price_in_per_mtok`, `price_out_per_mtok` | `secret_ref` `env:VAR`, else `ANTHROPIC_API_KEY` |
| `bedrock` | `model_id` (model ID, inference profile ID or ARN), `region` (else `AWS_REGION`), `max_tokens`, `temperature`, `tool_choice` (`any` default, or `auto`), `summary_model`, `review_model`, `context_window`, `price_in_per_mtok`, `price_out_per_mtok` | Default AWS chain: environment, profile, SSO or IAM role |
| `scripted` | — | — |

**Amazon Bedrock** goes through the Converse API, so one provider covers every Bedrock model that supports tool use: Anthropic Claude, Amazon Nova, Meta Llama, Mistral and others. The model must be enabled for your account in the region you use.

```sql
SELECT agentsql.create_model('claude_bedrock', 'bedrock',
  '{"model_id": "<Claude inference profile ID>", "region": "us-east-1", "price_in_per_mtok": 3, "price_out_per_mtok": 15}');
SELECT agentsql.create_model('nova', 'bedrock', '{"model_id": "<Nova model ID>", "region": "us-east-1"}');

-- one agent on Claude via Bedrock, reviewed by a cheaper Bedrock model
SELECT agentsql.create_agent('refund_agent', 'claude_bedrock', '…', ARRAY['get_order','issue_refund'], NULL,
  '{"self_check": true, "reviewer_model": "nova"}');
```

The executor needs IAM permission for `bedrock:InvokeModel` on those models; Converse is authorized through it. Some models can't be forced to call a tool; for those, set `"tool_choice": "auto"`. With `auto`, a plain-text reply is accepted as `{"answer": …}` when the agent has no output schema. Set `price_in_per_mtok` and `price_out_per_mtok` from your Bedrock pricing so budgets are accurate. The defaults are placeholders.

Providers can be mixed. The executor picks one per run from the model row (`providerRegistry`), so agents, subagents and reviewers can each use a different provider.

---

## Deployment and scaling

| Mode | Database | Executor | Use |
|---|---|---|---|
| Embedded | PGlite in the Node process | Same process | Development, tests, demos, single-process apps |
| Server | PostgreSQL (self-hosted or managed) | One or more separate executor processes or containers | Production |

**Scaling out:**

- **Executors scale horizontally.** Run as many as you like against one database. Claiming is lock-free between executors, leases make takeover automatic, and executors hold no state. Autoscale on `SELECT count(*) FROM agentsql.runs WHERE status = 'runnable'`.
- **Within a run,** tool calls from one model turn run concurrently in the executor, and subagents started in the same turn run in parallel, each claimable by a different executor.
- **The database scales up first.** As a rough, untested estimate, one well-tuned Postgres handles on the order of 10,000 active runs at a step every ~10 seconds. Beyond that the plan (design doc 09) is payload offload, monthly partitions, exporting finished runs to Iceberg, read replicas for audit, then sharding by root run.
- **Model rate limits** are usually the first real bottleneck; a model gateway is planned.

**Portability:** the core is plain SQL and PL/pgSQL with no C extension and no superuser requirement, so it should install on managed Postgres services that allow creating schemas and functions. Only PGlite and PostgreSQL 16 have been tested so far.

---

## Querying runs

Everything an agent does is data, so operational and audit questions are SQL.

```sql
-- Recent runs
SELECT * FROM agentsql.v_runs ORDER BY created_at DESC LIMIT 20;

-- Pending approvals
SELECT * FROM agentsql.v_approvals_pending;

-- Why were steps blocked or failed this week?
SELECT tool_name, policy_result->-1->>'policy' AS policy, error->>'class' AS error, count(*)
FROM agentsql.v_failures WHERE created_at > now() - interval '7 days'
GROUP BY 1, 2, 3 ORDER BY 4 DESC;

-- Who approved refunds over $500, and what did the agent propose?
SELECT a.decided_by, a.decision_reason, a.decided_at, s.args
FROM agentsql.approvals a JOIN agentsql.steps s USING (step_id)
WHERE a.policy_name = 'refund_cap' AND a.status = 'approved';

-- The whole tree of a run, including subagents
WITH RECURSIVE tree AS (
  SELECT run_id, agent_name, 0 AS depth FROM agentsql.runs WHERE run_id = '<run_id>'
  UNION ALL
  SELECT r.run_id, r.agent_name, t.depth + 1 FROM agentsql.runs r JOIN tree t ON r.parent_run_id = t.run_id)
SELECT t.depth, t.agent_name, s.seq, s.tool_name, s.status, s.thought
FROM tree t JOIN agentsql.steps s USING (run_id) ORDER BY t.depth, s.seq;

-- Learning curve: cost per successful run by plan source
SELECT coalesce(plan_source, 'memory off') AS plan_source, count(*) AS runs,
       avg(cost_usd) FILTER (WHERE status = 'succeeded') AS cost_per_success
FROM agentsql.runs WHERE parent_run_id IS NULL AND sandbox_mode = 'live'
GROUP BY 1;
```

---

## Project layout

```
sql/                       schema as SQL-first migrations (docs/migrations.md)
  migrations/
    V0001__baseline.sql      tables: catalog, runtime, memory, evals, conversations (applied once, never edited)
    V0002…V0014              later changes: result size limit, model-error retries, principals and grants,
                             made-up step results, embeddings, agent-built tools, the feed, reuse reviews,
                             which executor ran a run, Python packages and tool drafts
  repeatable/                functions and triggers, re-applied when a file changes
    R__02_catalog_policy.sql catalog API, policy compiler, built-ins, the step gate trigger
    R__03_runtime.sql        run_agent, executor (exec_*) functions, subagents, approvals, reaper, replay, views
    R__04_memory.sql         plan extraction, matching, scoring
    R__05_evals.sql          datasets, scorers, eval runs, gates
    R__06_skills.sql         skills: create, publish, attach, load; drafting skills from plans
    R__07_native_sql.sql     helpers used by the native SQL proxy (to_input, native_sql_error)
    R__08_conversations.sql  threads, messages, ask_user, live events
    R__09_grants.sql         principals, owners, grants, security mode, access checks
    R__10_embeddings.sql     vectors for facts, plans and messages; pgvector when available
    R__11_built_tools.sql    tools agents build (build_tool), the feed, search_feed
    R__12_made_skills_agents.sql  skills and agents agents make (write_skill, create_agent)
    R__13_reuse_review.sql   reviewing finished runs for something worth keeping
proxy/                     agentsql-proxy (Rust): native SQL translator (DataFusion parser) + Postgres wire proxy
src/
  client.ts                Agentgres client (thin wrapper over the SQL functions)
  executor.ts              the agent loop: claim, model call, propose, execute, recover
  models.ts                ScriptedModel, AnthropicModel, BedrockModel (Converse API), message building
  tools.ts                 SQL, HTTP, MCP and code (QuickJS, Pyodide) adapters; stub resolution
  functions.ts             function tools: Lambda, signed HTTP endpoints, local commands
  python.ts                the locked-down Pyodide process
  toolkit.ts               tool folders: agentsql tool init/test/dev/deploy, deploying tool drafts
  pypackages.ts            Pyodide packages for the sandbox: fetched and checked against Pyodide's lockfile
  egress.ts                outbound HTTP checks in enforced tenants
  embeddings.ts            embedding models (local, Ollama, OpenAI-compatible, Bedrock)
  memory.ts                background extraction with a cheap model
  reuse.ts                 reviewing finished runs for reuse
  chat.ts, gateway.ts      agentsql chat and agentsql serve
  streaming.ts             streamed replies (delta events)
  evals.ts                 eval runner, deployAgentVersion
  skills.ts                SKILL.md parsing, import and export
  db.ts                    PGlite / Postgres connections
  migrations.ts            SQL-first migration runner (versioned + repeatable files, schema_migrations)
  cli.ts                   command-line interface
  studio.ts                the studio's HTTP API (named reads and actions, SQL console, gateway, static files)
  bundles.ts               export and import agents as portable bundles
  native-sql.ts            native SQL generator for the studio's previews
  sql-export.ts            an exported agent as a SQL script (plain or native)
studio/                    Agentgres Studio: React + Vite web console (docs/studio.md)
examples/
  refund.ts                refund_agent, hasty_refund_agent, fraud_agent, policies, eval dataset
  triage.ts                triage_agent with an approval policy
  support.ts               support_agent for agentsql chat --demo
  super.ts                 Atlas, the super agent
  oncall/                  the user guide's on-call agent (SQL files, ops API, MCP server, skill)
  payments-mcp-server.ts   mock payments MCP server with an idempotent refund ledger
  skills/                  Agent Skills folders: refund-procedure, research-report, data-analysis, write-document
demo/demo.ts               the end-to-end demo
test/                      TypeScript tests, run on PGlite and Postgres (proxy end-to-end test on Postgres)
docs/
  user-guide.md            building an agent step by step
  studio.md                Agentgres Studio
  sql-reference.md         every SQL function, view and error code
  native-sql.md            native statement grammar (CREATE AGENT, RUN AGENT, …) and the proxy
  tools.md                 writing tools: sandboxed JS/Python, function tools (Lambda, HTTP, local), tool folders and the CLI
  conversations.md, memory.md, recovery.md, migrations.md
  testing-on-mac.md        step-by-step setup and test walkthrough on macOS, with troubleshooting
  status.md                what's built and known limitations
  design/                  design packet (18 documents + combined file)
  positioning/             positioning deck (Markdown + slide sources)
  research/                market survey, spec v0, CSQL brief
```

---

## Development

```bash
npm install
npm run typecheck        # tsc --noEmit
npm test                 # vitest on PGlite
AGENTSQL_TEST_PG=postgres://postgres:postgres@localhost:5432/postgres npm test
ANTHROPIC_API_KEY=... npm run test:live   # live Claude tests (skipped without a key; a few cents per run)
AWS_REGION=us-east-1 AGENTSQL_LIVE_BEDROCK_MODEL=<model id> npm run test:live   # live Bedrock tests (AWS credential chain)
npm run build            # compile to dist/
npm run demo
```

- **Changing SQL:** files in `sql/` are applied in order and are safe to re-run (`CREATE ... IF NOT EXISTS`, `CREATE OR REPLACE`). When you change a function's signature, drop the old signature in the same file so upgraded databases don't keep an overload.
- **Tests** create a fresh database per file. On Postgres they create a new database from `AGENTSQL_TEST_PG`.
- **CI** (`.github/workflows/ci.yml`) runs typecheck and tests on PGlite and on a Postgres 16 service, then builds and runs the demo. A separate `live` job runs `test/live.test.ts` against the real Anthropic API on `main` and on manual runs, if the repository has an `ANTHROPIC_API_KEY` secret. `AGENTSQL_LIVE_MODEL` picks the model (default `claude-haiku-5-5`).

---

## Limitations

This is an alpha. The important gaps:

- **Grants are enforced in the functions and triggers, not by table privileges.** With `enforced` mode, every API path and the gate check grants, but a database user with direct table privileges could write around them, and an executor is trusted to run only allowed steps. Lockdown and signed tool authorizations are part of the managed version.
- **Single tenant by default.** `tenant_id` is on every table and taken from the session, but row-level security is not yet enforced.
- **Policy versions are not pinned per run.** Runs use current versions; each step records the versions that decided it.
- **Native SQL needs the proxy.** `CREATE AGENT …` statements work through agentsql-proxy (TLS supported on both sides). PGlite and direct Postgres connections use the SQL functions.
- **Skills:** bundled scripts are stored but not executed; skill versions aren't eval-gated yet; learned skills are template-written.
- **Memory matching needs an embedding model to go beyond words.** Without one (`--embedder off`, or the model unavailable), similarity is word overlap; branch conditions are what runs observed, not the rule. See [docs/memory.md](docs/memory.md).
- **Compaction is token-estimated.** Prompt size is estimated from characters (about 4 per token), not counted by the provider's tokenizer. Summaries are not checked for lost facts.
- **Checks are only as good as you write them.** Output checks and reviews catch what they're told to look for; the model reviewer can still miss errors. Progress reviews run on failures or at intervals, not after every step.
- **The sandboxes don't install packages.** JavaScript (QuickJS) and Python (Pyodide) code tools have no packages beyond Python's standard library; use `function` tools for those. The Python sandbox has a time limit but no memory limit yet.
- **Function tools deploy to Lambda or HTTP endpoints.** Container jobs for long or heavy work aren't built yet. Lambda deployment is tested against a fake Lambda API, not a real account.
- **Executors poll** (200 ms). `NOTIFY` carries conversation events but doesn't wake executors yet. Agents can't wait for a time or an external event, and there are no scheduled runs.
- **Not yet:** `fork` sandboxes, LLM-judge scorers, online monitors, model gateway, Iceberg export.
- **Live model coverage is thin.** A live Claude test suite exists (`npm run test:live`) and runs in CI when a key is configured; the main suite uses the scripted model and a mocked Anthropic API.

---

## Roadmap

| Phase | Scope | Status |
|---|---|---|
| 1. Demo | SQL definitions, gate, approvals, subagents, basic plan reuse | ✅ |
| 2. Open-source alpha | Postgres, MCP/HTTP tools, leases, idempotency, replay, shadow/stub sandboxes, budgets, evals, policy tests, skills, CLI, CI | ✅ |
| 2.1 Agent loop | Planning, self-check, context compaction, QuickJS code tools, parallel tool calls and subagents, live Claude test path | ✅ |
| 2.2 Plans and checking | Living to-do lists (`update_plan`), plan sign-off, progress reviews, test-like output checks, separate reviewer model | ✅ |
| 2.3 Native SQL | `CREATE AGENT`, `RUN AGENT`, `CREATE POLICY` and more via agentsql-proxy (DataFusion parser, Postgres wire protocol), TLS on both sides | ✅ |
| 2.4 Writing tools | Python code tools (Pyodide), `function` tools (Lambda, HTTP, local), tool folders and `agentsql tool init/test/dev/deploy` | ✅ |
| Next | MCP server registry and secret references; skill scripts as tools (`agentsql skill deploy`); draft tool/skill versions with publish approval and database roles; container-job tools | Planned |
| Later | DataFusion queries over archived runs (Parquet/Iceberg); WebAssembly parser for PGlite | Planned |
| 3. Learning memory | Plan graphs with branches, cheap-model Gherkin extraction, structural matching, facts, extraction eval set, benchmark | ✅ |
| 3.1 Conversations | Threads, `ask_user`, live events over LISTEN/NOTIFY, streamed replies (Anthropic, Bedrock), `agentsql chat`, HTTP/SSE gateway | ✅ |
| 3.2 Access | Owners, `GRANT`/`REVOKE` on every object, caller rights, `RUN AS OWNER`, approvals by grant, security mode | ✅ |
| 4. Production beta | multi-tenancy, model gateway, payload store, Iceberg export, fork sandboxes, monitors, judge scorers | Planned |
| 5. Enterprise | SSO, audit exports, hybrid packaging | Planned |

Details: [docs/design/11-roadmap-plan.md](docs/design/11-roadmap-plan.md).

---

## Documentation

| Document | What's in it |
|---|---|
| [docs/guide/](docs/guide/index.md) | **Start here:** what Agentgres is, install, your first agent in ten minutes, Studio, Pingu, production |
| [docs/features/all.md](docs/features/all.md) | **Every feature** in one list, linking to [the in-depth pages](docs/features/index.md) |
| [docs/cookbook/](docs/cookbook/index.md) | A recipe for each use case: APIs, your apps, files, approvals, budgets, access, memory, evals, apps, operations |
| [docs/user-guide.md](docs/user-guide.md) | The long tutorial: building an agent step by step, with every tool kind, MCP, skills, policies, approvals, evals and production, in native SQL through the proxy |
| [docs/studio.md](docs/studio.md) | Agentgres Studio, the web console: starting it, every page, templates and bundles, security, its HTTP API |
| [docs/sql-reference.md](docs/sql-reference.md) | Every SQL function, view and error code |
| [docs/status.md](docs/status.md) | What this release covers and what it doesn't |
| [docs/memory.md](docs/memory.md) | Learning memory: plan graphs, branches, extraction, facts, measuring reuse; the context graph; personal, group and shared memory |
| [docs/native-sql.md](docs/native-sql.md) | Native SQL: `CREATE AGENT`, `RUN AGENT` and every other statement, through `agentsql-proxy` |
| [docs/connections.md](docs/connections.md) | Connections: outside services (MCP servers) connected from Studio, OAuth and API tokens, encrypted credentials, sharing with agents |
| [docs/apps.md](docs/apps.md) | Agentgres Apps: entities, actions, surfaces, automations and connectors |
| [docs/mcp-apps.md](docs/mcp-apps.md) | MCP Apps: connected services' own interfaces in the conversation; every call they make is a governed run as the viewer |
| [docs/conversations.md](docs/conversations.md) | Threads, ask_user, live events, streaming, `agentsql chat` and the HTTP gateway |
| [docs/recovery.md](docs/recovery.md) | How runs recover from bad tool calls, failing services, cut-off answers and model outages |
| [docs/tools.md](docs/tools.md) | Writing tools: HTTP, code, function and MCP tools, secrets, rate limits, result size |
| [docs/migrations.md](docs/migrations.md) | Schema migrations: versioned and repeatable SQL files |
| [docs/design/](docs/design/00-README.md) | The full design packet: requirements, architecture, grammar, data model, execution semantics, policy and governance, memory, API, scaling, market, roadmap, sandboxing, evaluation, skills, grants |
| [docs/positioning/](docs/positioning/AgentSQL-positioning-deck.md) | Positioning deck |
| [docs/research/](docs/research/agentsql-market-survey.md) | Market survey and earlier drafts |

**Error codes** (raised as `AS###: message`):
AS001 bad step insert · AS002 illegal transition · AS100 bad option · AS101 not found · AS103 bad tool definition · AS104 function tool needs one target · AS105 unknown or misplaced tool option · AS210 eval gate failed · AS212 policy tests failed · AS300 policy compile error · AS320 approval not found or decided · AS403 fan-out exceeded · AS450 permission denied · AS451 revoke has dependent grants (use `cascade`) · AS500 lease lost · AS501 uncertain outcome · AS700 stub miss

---

## License

Apache-2.0 (proposed; a LICENSE file has not been added yet).
