/**
 * Twelfth review of grants: attacks that must fail.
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
  for (const p of ['mal', 'bob']) await c.sql(`SELECT agentsql.create_principal($1)`, [p]);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
}, 120000);
afterAll(async () => { await c?.close(); });
beforeEach(async () => { await as(null); });

describe('review 12 b', () => {
  it('B1: revoking INVOKE leaves the bundle when the agent has a subagent', async () => {
    await c.createTool({ name: 'pay', kind: 'sql', description: 'x', body: `SELECT 1 AS v` });
    await c.createAgent({ name: 's_agent', model: 'scripted', tools: ['pay'], instructions: 'x' });
    await c.createTool({ name: 'call_s', kind: 'agent', description: 'x', target: { agent: 's_agent' } });
    await c.createAgent({ name: 'm_agent', model: 'scripted', tools: ['call_s'], instructions: 'x' });
    await c.grant('INVOKE', { kind: 'agent', name: 'm_agent' }, 'bob', { withTools: true });
    expect(await has('bob', 'tool', 'pay', 'EXECUTE')).toBe(true);
    await c.revoke('INVOKE', { kind: 'agent', name: 'm_agent' }, 'bob', { cascade: true });
    expect(await has('bob', 'agent', 'm_agent', 'INVOKE')).toBe(false);
    const left = (await c.sql(`SELECT object_kind, object_name, privilege FROM agentsql.grants WHERE grantee = 'bob' ORDER BY 1, 2`)).rows;
    expect(left).toEqual([]);   // the bundle should have gone with its INVOKE
  });
});
