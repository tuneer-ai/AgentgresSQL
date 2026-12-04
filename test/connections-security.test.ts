/**
 * Connections in an enforced tenant: a connection gives agents only what its maker could share anyway. Writing a
 * row by hand that lists someone else's tool, or a server from the executor's --mcp file, gives nobody anything;
 * connecting needs CREATE TOOL:mcp; a connection is its maker's (or an ADMIN's) to change.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';

let c: AgentSQL;
const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };
const fake = (name: string, tools: string[]) => c.sql(`INSERT INTO agentsql.connections (name, title, url, auth, status, tools, created_by)
  VALUES ($1, $1, 'https://example.com/mcp', 'none', 'connected', $2, 'postgres')`, [name, tools]);
const offered = async (agent: string) => (await c.sql(`SELECT agentsql.connection_tools(agentsql.tenant(), $1) AS t`, [agent])).rows[0].t;

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  await c.sql(`SELECT agentsql.create_principal('mal')`);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  // the admin's payments server (from the executor's --mcp file) and its refund tool
  await c.createTool({ name: 'pay__refund', kind: 'mcp', description: 'Refund', target: { server: 'pay', tool: 'refund' }, side_effect: 'write' });
  await c.createAgent({ name: 'helper', model: 'scripted', tools: [], instructions: 'x' });
  await c.grant('INVOKE', { kind: 'agent', name: 'helper' }, 'mal');
}, 60000);
afterAll(async () => { await as(null); await c?.close(); });

describe('connections in an enforced tenant', () => {
  it('connecting needs CREATE TOOL:mcp', async () => {
    await as('mal');
    await expect(fake('pay', ['pay__refund'])).rejects.toThrow(/permission denied|AS4/);
    await as(null);
  });

  it("a hand-written row naming someone else's tool gives agents nothing, and records its real maker", async () => {
    await c.grant('CREATE TOOL:mcp', { kind: 'tenant', name: '*' }, 'mal');
    await as('mal');
    await fake('pay', ['pay__refund']);
    expect((await c.sql(`SELECT created_by FROM agentsql.connections WHERE name = 'pay'`)).rows[0].created_by).toBe('mal');
    expect(await offered('helper')).toEqual([]);
    await as(null);
    // and the gate refuses the call
    const ex = new Executor({ db: c.db, model: new ScriptedModel({ helper: (s: any) => !s.last('pay__refund')
      ? { toolCalls: [{ name: 'pay__refund', args: { amount: 500 } }] } : { final: { answer: s.last('pay__refund')!.status } } }) });
    await as('mal');
    const r = await c.run('helper', 'refund me');
    await as(null);
    await ex.runUntilIdle(); await ex.stop();
    const step = (await c.sql(`SELECT status FROM agentsql.steps WHERE run_id = $1 AND tool_name = 'pay__refund'`, [r])).rows[0];
    expect(step.status).toBe('blocked');
  }, 60000);

  it("a connection's own tools, made by its maker, are what it shares", async () => {
    await as('mal');
    await c.createTool({ name: 'mine__search', kind: 'mcp', description: 'Search', target: { server: 'mine', tool: 'search' } });
    await fake('mine', ['mine__search', 'pay__refund']);
    expect(await offered('helper')).toEqual(['mine__search']);
    await as(null);
  });

  it("is its maker's or an ADMIN's to change", async () => {
    await fake('admins', []);   // the admin's
    await as('mal');
    await expect(c.sql(`UPDATE agentsql.connections SET agents = ARRAY['helper'] WHERE name = 'admins'`)).rejects.toThrow(/connection admins is postgres's/);
    await expect(c.sql(`DELETE FROM agentsql.connections WHERE name = 'admins'`)).rejects.toThrow(/permission denied/);
    await expect(c.sql(`UPDATE agentsql.connections SET created_by = 'postgres' WHERE name = 'mine'`)).resolves.toBeDefined();
    expect((await c.sql(`SELECT created_by FROM agentsql.connections WHERE name = 'mine'`)).rows[0].created_by).toBe('mal');   // kept
    await as(null);
    await c.sql(`UPDATE agentsql.connections SET agents = ARRAY['helper'] WHERE name = 'mine'`);   // the admin may
  });
});
