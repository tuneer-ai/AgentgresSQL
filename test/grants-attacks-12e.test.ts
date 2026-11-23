/**
 * Twelfth review: '*' is not an object name.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';

let c: AgentSQL;
const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };
const has = async (who: string, kind: string, name: string, priv: string) => (await c.sql(
  `SELECT agentsql.has_privilege(agentsql.tenant(), $1, $2, $3, $4) AS h`, [who, kind, name, priv])).rows[0].h;

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  for (const p of ['mal']) await c.sql(`SELECT agentsql.create_principal($1)`, [p]);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  await c.grant(['CREATE AGENT', 'CREATE TOOL'], { kind: 'tenant', name: '*' }, 'mal');
}, 120000);
afterAll(async () => { await c?.close(); });
beforeEach(async () => { await as(null); });

describe('review 12 e', () => {
  it('E1: a tool named * gives an agent that uses it a wildcard EXECUTE grant', async () => {
    await c.createTool({ name: 'admin_only', kind: 'sql', description: 'x', body: `SELECT 1 AS v` });
    await as('mal');
    await expect(c.createTool({ name: '*', kind: 'code', description: 'x', body: 'return 1' })).rejects.toThrow(/not a name an object can have/);
    await as(null);
    expect(await has('agent:wild', 'tool', 'admin_only', 'EXECUTE')).toBe(false);
  });
});
