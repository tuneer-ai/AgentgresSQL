# Embed agents in a Node app

**You want** agents inside your TypeScript application, on your Postgres or an embedded database, without running separate services.

```ts
import { AgentSQL, Executor, AnthropicModel, providerRegistry } from 'agentsql';

const client = await AgentSQL.open(process.env.DATABASE_URL!);     // or 'pglite:./data' (embedded) or 'pglite' (in memory)

await client.createModel('claude', 'anthropic', { name: 'claude-sonnet-5-5' }, 'env:ANTHROPIC_API_KEY');
await client.createTool({ name: 'get_order', kind: 'sql', description: 'Look up an order',
  params: [{ name: 'order_id', type: 'string' }], body: 'SELECT * FROM orders WHERE id = :order_id' });
await client.createAgent({ name: 'support', model: 'claude', tools: ['get_order'],
  instructions: 'Help customers with their orders.', max_steps: 10, budget_usd: 0.25 });
await client.createPolicy({ name: 'no_pii_out', target: { kind: 'all_agents' }, phase: 'before_output',
  check: 'NOT contains_pii(:output::text)', on_fail: 'deny' });

const executor = new Executor({ db: client.db, model: providerRegistry({ anthropic: new AnthropicModel() }) });
executor.start();

const runId = await client.run('support', 'Where is order A-1042?');
const run = await client.waitFor(runId);
console.log(run.output);
```

## Conversations

```ts
const thread = await client.startThread('support');
const stop = await client.subscribe(thread, (e) => { if (e.type === 'delta') process.stdout.write(e.text); });
await client.sendMessage(thread, 'My parcel arrived broken');
```

## Approvals

```ts
for (const a of await client.pendingApprovals(runId)) await client.decideApproval(a.approval_id, 'approve', 'ok', 'dana');
```

## Tests without a model

`ScriptedModel` plays a script instead of calling a model, so agent logic, tools and policies can be tested deterministically in CI:

```ts
const model = new ScriptedModel({
  support: (c) => c.done('get_order') ? { final: { reply: 'It ships tomorrow.' } }
                                      : { toolCalls: [{ name: 'get_order', args: { order_id: 'A-1042' } }] },
});
```


## Why it works this way

- **The same rows, from code:** the SDK writes exactly what SQL or Studio would, so you can mix them.
- **An embedded database (PGlite)** lets you ship agents inside an app or run tests with no server at all.
- **A scripted model for tests** makes agent logic, tools and rules testable deterministically in CI, without paying for model calls.

See also: [the SDK in the README](https://github.com/tuneer-ai/AgentgresSQL#typescript-sdk).
