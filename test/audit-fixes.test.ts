// Two places where the code didn't do what the docs said (found by a docs audit).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';

let c: AgentSQL;
beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  await c.createTool({ name: 'refund', kind: 'sql', description: 'Refund', params: [{ name: 'amount', type: 'number' }], body: 'SELECT :amount::numeric AS a' });
  await c.createAgent({ name: 'helper', model: 'scripted', instructions: 'x', tools: ['refund'], memory_scope: 'm', memory_mode: 'read_write' });
}, 60000);
afterAll(async () => { await c?.close(); });

describe('run memory option', () => {
  it('memory = off (false, as native SQL writes it) turns memory off', async () => {
    const id = (await c.sql(`SELECT agentsql.run_agent('helper', '"hi"', '{"memory": false}') AS id`)).rows[0].id;
    expect((await c.sql(`SELECT memory_mode FROM agentsql.runs WHERE run_id = $1`, [id])).rows[0].memory_mode).toBe('off');
    const id2 = (await c.sql(`SELECT agentsql.run_agent('helper', '"hi"', '{"memory": "read"}') AS id`)).rows[0].id;
    expect((await c.sql(`SELECT memory_mode FROM agentsql.runs WHERE run_id = $1`, [id2])).rows[0].memory_mode).toBe('read');
  });
  it('anything else is refused', async () => {
    await expect(c.sql(`SELECT agentsql.run_agent('helper', '"hi"', '{"memory": true}')`)).rejects.toThrow(/memory: off, read or read_write/);
    await expect(c.sql(`SELECT agentsql.run_agent('helper', '"hi"', '{"memory": "everything"}')`)).rejects.toThrow(/memory: off, read or read_write/);
  });
});

describe('a tool policy without phase_tool', () => {
  it('types its binds from the tool it targets', async () => {
    await c.createPolicy({ name: 'small_refunds', target: { kind: 'tool', name: 'refund' }, phase: 'before_tool', check: ':amount <= 500' });
    const p = (await c.sql(`SELECT phase_tool FROM agentsql.policies WHERE name = 'small_refunds' AND is_current`)).rows[0];
    expect(p.phase_tool).toBe('refund');
  });
});
