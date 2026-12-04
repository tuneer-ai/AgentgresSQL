# Get started with TypeScript

Use this when you're building a Node.js app and want agents inside it: no separate server needed. The library is the same one the command-line tool and Studio use, so agents you create here show up in Studio and vice versa.

## 1. Set up

```bash
npm install agentsql          # in the repository: it's already there
export ANTHROPIC_API_KEY=…
```

```ts
import { AgentSQL, Executor, AnthropicModel, providerRegistry } from 'agentsql';

// a Postgres URL, or 'pglite:./data' for an embedded database in a folder, or 'pglite' for one in memory
const client = await AgentSQL.open(process.env.DATABASE_URL ?? 'pglite:./data');
```

**Why an embedded option?** PGlite is Postgres compiled to run inside Node. You can try things, ship agents inside a desktop app, or run tests with no database server at all, and move to a real Postgres later by changing the URL.

`open` installs or upgrades the Agentgres schema the first time.

## 2. Data, tools, agent, rule

```ts
await client.sql(`CREATE TABLE IF NOT EXISTS orders (id text PRIMARY KEY, customer text, amount numeric, status text DEFAULT 'delivered')`);
await client.sql(`CREATE TABLE IF NOT EXISTS refunds (id serial PRIMARY KEY, order_id text, amount numeric, reason text)`);
await client.sql(`INSERT INTO orders VALUES ('A-1042', 'Ada', 42), ('A-2001', 'Ada', 900) ON CONFLICT DO NOTHING`);

await client.createModel('claude', 'anthropic', { name: 'claude-sonnet-5-5' }, 'env:ANTHROPIC_API_KEY');

await client.createTool({ name: 'get_order', kind: 'sql', description: 'Look up an order: customer, amount, status',
  params: [{ name: 'order_id', type: 'string' }],
  body: 'SELECT id, customer, amount, status FROM orders WHERE id = :order_id' });

await client.createTool({ name: 'issue_refund', kind: 'sql', description: 'Refund an order', side_effect: 'write',
  params: [{ name: 'order_id', type: 'string' }, { name: 'amount', type: 'number' }, { name: 'reason', type: 'string' }],
  body: 'INSERT INTO refunds (order_id, amount, reason) VALUES (:order_id, :amount, :reason) RETURNING id' });

await client.createAgent({ name: 'support', model: 'claude', tools: ['get_order', 'issue_refund'],
  instructions: 'You help customers with their orders. Look the order up first. Refund damaged or missing orders in full.',
  output_schema: { type: 'object', required: ['decision', 'reply'], properties: {
    decision: { type: 'string', enum: ['refunded', 'declined', 'need_info'] }, reply: { type: 'string' } } },
  max_steps: 10, budget_usd: 0.25 });

await client.createPolicy({ name: 'refund_cap', target: { kind: 'tool', name: 'issue_refund' },
  phase: 'before_tool', phase_tool: 'issue_refund',
  check: ':amount <= 500 OR approval_granted()', on_fail: 'require_approval', approver_role: 'finance',
  message: 'Refunds over $500 need finance approval' });
```

Each call writes rows; running it again makes new versions, so it's safe at every app start.

- **Why tools?** The agent can only do these two things, and only fills in values; it never writes queries.
- **Why `side_effect: 'write'`?** Changes are handled with extra care: not really done in tests, never repeated after a crash.
- **Why a policy?** The database checks it every time the agent tries to refund, before anything happens. It always holds, unlike an instruction.

## 3. Start an executor

```ts
const executor = new Executor({ db: client.db, model: providerRegistry({ anthropic: new AnthropicModel() }) });
executor.start();
```

The executor is the worker that calls the model and the tools. **Why separate?** Defining agents and running them are different jobs: in production you'll often run executors as their own processes, as many as you need. In a small app, one in the same process is fine.

## 4. Run it

```ts
const runId = await client.run('support', 'Order A-1042 arrived broken, can I get a refund?');
const run = await client.waitFor(runId);
console.log(run.status, run.output);   // succeeded { decision: 'refunded', reply: "I've refunded $42…" }
```

## 5. A big refund, and an approval

```ts
const big = await client.run('support', 'Order A-2001 never arrived.');
await client.waitFor(big, { stopOnWaiting: true });          // the rule holds the $900 refund: status 'waiting'

for (const a of await client.pendingApprovals(big)) {
  console.log(a.policy_name, a.request);                    // refund_cap, with the proposed arguments
  await client.decideApproval(a.approval_id, 'approve', 'Carrier confirmed the loss', 'dana');
}
console.log((await client.waitFor(big)).output);
```

**Why it waits this way:** a waiting run holds nothing, so your app can show the approval to a person and decide minutes or hours later.

## 6. A conversation, with the reply as it's written

```ts
const thread = await client.startThread('support');
const stop = await client.subscribe(thread, (e) => {
  if (e.type === 'delta') process.stdout.write(e.text);        // the reply, as it's written
  if (e.type === 'step') console.log(`\n  ${e.tool}: ${e.status}`);
});
await client.sendMessage(thread, 'Hi, my order A-1042 arrived broken');
```

## 7. See what happened

```ts
const detail = await client.getRun(runId);          // every step, approvals, child runs
const recent = (await client.sql(`SELECT run_id, status, cost_usd FROM agentsql.v_runs ORDER BY created_at DESC LIMIT 5`)).rows;
```

Or open Studio on the same database: `agentsql studio --db <the same URL>`.

## Test without a model

```ts
import { ScriptedModel } from 'agentsql';
const model = new ScriptedModel({
  support: (c) => c.done('get_order')
    ? { final: { decision: 'refunded', reply: 'Done' } }
    : { toolCalls: [{ name: 'get_order', args: { order_id: 'A-1042' } }] },
});
```

**Why:** a scripted model makes your agent's tools and rules testable in CI, deterministically and for free.

More recipes: [Embed in a Node app](../cookbook/embed-in-typescript.md), and the [SDK in the README](https://github.com/tuneer-ai/AgentgresSQL#typescript-sdk).
