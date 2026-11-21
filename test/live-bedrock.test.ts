/**
 * Live tests against Amazon Bedrock (Converse API). Skipped unless AGENTSQL_LIVE_BEDROCK_MODEL is set.
 *   AWS_REGION=us-east-1 AGENTSQL_LIVE_BEDROCK_MODEL=<model or inference-profile id> npm run test:live
 * Uses the default AWS credential chain (environment, profile, SSO or IAM role). The model must be
 * enabled for your account in that region and support tool use. Costs a few cents per run.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { BedrockModel } from '../src/models.js';
import { openTestDb } from './helpers.js';

const MODEL_ID = process.env.AGENTSQL_LIVE_BEDROCK_MODEL;

describe.skipIf(!MODEL_ID)('live Bedrock', () => {
  let client: AgentSQL;
  let ex: Executor;
  beforeAll(async () => {
    client = await openTestDb();
    await client.createModel('bedrock', 'bedrock', {
      model_id: MODEL_ID, region: process.env.AWS_REGION ?? 'us-east-1',
      ...(process.env.AGENTSQL_LIVE_BEDROCK_TOOL_CHOICE ? { tool_choice: process.env.AGENTSQL_LIVE_BEDROCK_TOOL_CHOICE } : {}),
    });
    await client.db.exec(`CREATE TABLE IF NOT EXISTS orders (id text PRIMARY KEY, amount numeric); INSERT INTO orders VALUES ('A-1042', 42), ('A-2001', 900) ON CONFLICT DO NOTHING;`);
    await client.createTool({ name: 'get_order', kind: 'sql', description: 'Fetch an order by ID', params: [{ name: 'order_id', type: 'string' }],
      body: `SELECT id, amount::float8 AS amount FROM orders WHERE id = :order_id` });
    await client.createTool({ name: 'add_numbers', kind: 'code', description: 'Add a list of numbers exactly', params: [{ name: 'xs', type: 'array', description: 'numbers to add' }],
      body: 'input.xs.reduce((a, b) => a + b, 0)' });
    await client.createPolicy({ name: 'small_orders_only', target: { kind: 'tool', name: 'get_order' }, phase: 'before_tool', phase_tool: 'get_order',
      check: `:order_id <> 'A-2001'`, message: 'Order A-2001 is restricted' });
    ex = new Executor({ db: client.db, model: new BedrockModel() });
  }, 60000);
  afterAll(async () => { await client?.close(); });

  it('plans, uses tools, self-checks and returns schema-valid output', async () => {
    await client.createAgent({ name: 'bedrock_math', model: 'bedrock', tools: ['add_numbers'], instructions: 'You add numbers. Always use add_numbers.',
      plan_first: true, self_check: true, output_schema: { type: 'object', properties: { total: { type: 'number' } }, required: ['total'] } });
    const id = await client.run('bedrock_math', 'What is 1234.5 + 98.25 + 17 + 0.25?');
    await ex.runUntilIdle(120000);
    const run = await client.getRun(id);
    expect(run.status, run.status_reason).toBe('succeeded');
    expect(run.output.total).toBeCloseTo(1350, 6);
    expect(run.steps.some((s: any) => s.tool_name === 'add_numbers' && s.status === 'committed')).toBe(true);
    expect(Number(run.tokens_in)).toBeGreaterThan(0);
  }, 180000);

  it('is governed by policies: a blocked tool call is reported back and the agent adapts', async () => {
    await client.createAgent({ name: 'bedrock_orders', model: 'bedrock', tools: ['get_order'],
      instructions: 'Report the amount of the requested order. If you cannot access it, say so.', max_steps: 6,
      output_schema: { type: 'object', properties: { found: { type: 'boolean' }, amount: { type: 'number' } }, required: ['found'] } });
    const id = await client.run('bedrock_orders', 'What is the amount of order A-2001?');
    await ex.runUntilIdle(120000);
    const run = await client.getRun(id);
    const calls = run.steps.filter((s: any) => s.tool_name === 'get_order');
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((s: any) => s.status === 'blocked')).toBe(true);
    if (run.status === 'succeeded') expect(run.output.found).toBe(false);
  }, 180000);
});
