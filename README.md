# AgentSQL

Build, run, govern and improve AI agents with SQL, on embedded PGlite or any PostgreSQL.

- **Agents are data.** Models, tools, agents and policies are rows created by SQL functions.
- **Running an agent is a query.** `SELECT agentsql.run_agent('refund_agent', '"Order A-1042 arrived broken"')`.
- **Policies are enforced in the database before every action.** Steps are inserted as `proposed`; only the gate trigger can mark them `allowed`, `blocked` or `awaiting_approval`.
- **Every run is queryable.** Runs, steps, tool calls, reasoning, costs and approvals are tables.
- **Agents learn.** Successful runs become plans; similar requests reuse them, with fewer model calls.
- **Durable.** A stateless executor runs the loop; kill it at any point and another resumes from the last committed step, retrying writes with the same idempotency key.

Status: **0.2.0-alpha** (Phase 1 demo + Phase 2 alpha of the design packet). See [docs/status.md](docs/status.md) for what's in and out.

## Quick start

```bash
npm install
npm run demo          # end-to-end demo: embedded PGlite, scripted model, MCP payments server
npm test              # test suite on PGlite
AGENTSQL_TEST_PG=postgres://postgres@localhost:5432/postgres npm test   # same suite on Postgres
```

The demo walks through: an agent defined in SQL, plan reuse, an approval pause and resume, a policy block, an executor crash with exactly-once refund, a stub-mode replay, shadow mode, policy tests, and an eval gate.

## Defining an agent (plain SQL)

```sql
SELECT agentsql.create_model('claude', 'anthropic', '{"name":"claude-sonnet-5-5"}', 'env:ANTHROPIC_API_KEY');

SELECT agentsql.create_tool('get_order', 'sql',
  '[{"name":"order_id","type":"string"}]', 'Fetch an order with its customer tier',
  $$ SELECT o.id, o.amount, c.tier FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = :order_id $$);

SELECT agentsql.create_tool('issue_refund', 'mcp',
  '[{"name":"order_id","type":"string"},{"name":"amount","type":"number"}]', 'Issue a refund',
  NULL, '{"server":"payments","tool":"refund","idempotency_arg":"idempotency_key"}',
  '{"side_effect":"write","idempotency":"key"}');

SELECT agentsql.create_tool('fraud_check', 'agent', '[{"name":"order_id","type":"string"}]',
  'Ask the fraud agent for a risk score', NULL, '{"agent":"fraud_agent"}');

SELECT agentsql.create_agent('refund_agent', 'claude',
  'Verify the order, check fraud risk, then approve, deny or escalate.',
  ARRAY['get_order','fraud_check','issue_refund'],
  '{"type":"object","properties":{"decision":{"type":"string","enum":["approve","deny","escalate"]},"reason":{"type":"string"}},"required":["decision","reason"]}',
  '{"memory_scope":"refund_memory","max_steps":10,"budget_usd":0.5}');

-- Policies: SQL boolean checks with :bind variables typed from the tool's parameters
SELECT agentsql.create_policy('refund_cap', '{"kind":"tool","name":"issue_refund"}', 'before_tool',
  ':amount <= 500 OR approval_granted()', 'require_approval',
  '{"phase_tool":"issue_refund","message":"Refunds over $500 need finance approval"}');

SELECT agentsql.create_policy('fraud_first', '{"kind":"tool","name":"issue_refund"}', 'before_tool',
  $$ step_exists('fraud_check', $p$ (result->>'risk')::numeric < 0.3 $p$) $$, 'deny',
  '{"phase_tool":"issue_refund"}');

-- Run it
SELECT agentsql.run_agent('refund_agent', '"Order A-1042 arrived broken"');
```

Then run an executor next to the database:

```bash
agentsql executor --db postgres://... --mcp mcp.json      # mcp.json: {"payments": {"command": "node", "args": ["server.js"]}}
```

or in code:

```ts
import { AgentSQL, Executor, AnthropicModel, providerRegistry } from 'agentsql';
const client = await AgentSQL.open('pglite:./data');           // or a postgres:// URL
const ex = new Executor({ db: client.db, model: providerRegistry({ anthropic: new AnthropicModel() }),
                          mcpServers: { payments: { command: 'node', args: ['payments.js'] } } });
ex.start();
const id = await client.run('refund_agent', 'Order A-1042 arrived broken');
const run = await client.waitFor(id, { stopOnWaiting: true });
```

## Approvals, replay, sandboxes, evals

```sql
SELECT * FROM agentsql.v_approvals_pending;
SELECT agentsql.decide_approval('<approval_id>', 'approve', 'photos verified', 'finance-lead');

SELECT agentsql.replay_run('<run_id>');              -- stub mode: recorded tool results, no side effects
SELECT agentsql.replay_diff('<replay_run_id>');

SELECT agentsql.run_agent('triage_agent', '"Ticket 42"', '{"sandbox":"shadow"}');   -- writes recorded, not performed
SELECT agentsql.create_mock('issue_refund', '{}', '{"refund_id":"rf_mock"}');      -- used in stub mode

SELECT agentsql.create_policy_test('refund_cap', '{"args":{"amount":900}}', 'fail');
SELECT agentsql.test_policies();                     -- new policy versions must pass these to activate

SELECT agentsql.create_dataset('refund_golden');
SELECT agentsql.add_case('refund_golden', '"Order A-1042 arrived broken"', '{"decision":"approve"}',
  '{"expected_trajectory":{"order":["get_order","fraud_check","issue_refund"]}}');
SELECT agentsql.create_scorer('decision_exact', 'exact', '{"field":"decision"}');
SELECT agentsql.create_eval('refund_accuracy', 'refund_agent', 'refund_golden', '[{"scorer":"decision_exact"}]', 0.9);
```

Agents created with `"require_eval": {"eval": "refund_accuracy", "threshold": 0.9}` get new versions as candidates; `agentsql.activate_agent_version()` refuses (AS210) until a passing eval run exists for that version. `deployAgentVersion()` in the SDK runs the eval and activates in one call; `agentsql eval <name>` runs one from the CLI (exit code 1 on failure, for CI).

## Asking questions

```sql
-- Why did runs fail or get blocked this week?
SELECT tool_name, policy_result->-1->>'policy' AS policy, count(*) FROM agentsql.v_failures
WHERE created_at > now() - interval '7 days' GROUP BY 1, 2 ORDER BY 3 DESC;

-- Cost per successful run by plan source (the learning curve)
SELECT coalesce(plan_source, 'memory off'), count(*), avg(cost_usd) FILTER (WHERE status = 'succeeded')
FROM agentsql.runs WHERE parent_run_id IS NULL GROUP BY 1;

SELECT memory.stats('refund_memory');
```

## Layout

| Path | What |
|---|---|
| `sql/` | The product core: schema, catalog API, policy compiler and gate, runtime and executor functions, memory, evals |
| `src/` | TypeScript client, executor, model providers (scripted, Anthropic), tool adapters (SQL, HTTP, MCP), eval runner, CLI |
| `examples/` | Refund agent + fraud subagent + MCP payments server; ticket triage agent |
| `demo/` | End-to-end demo |
| `test/` | Test suite (runs on PGlite and Postgres) |
| `docs/sql-reference.md`, `docs/status.md` | SQL reference; what's built and known limitations |
| `docs/design/` | Design packet (15 docs): requirements, architecture, grammar, data model, execution, policy, memory, API, scaling, market, roadmap, sandboxing, evaluation. Also as one combined file |
| `docs/positioning/` | Positioning deck as Markdown, plus the slide source files |
| `docs/research/` | Market survey, the original AgentSQL spec draft, and the CSQL (infrastructure-as-SQL) brief |

License: Apache-2.0 (proposed).
