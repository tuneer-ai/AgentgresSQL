/**
 * Attacks from a tenth independent review of grants (each used to work); every one must now fail.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';

let c: AgentSQL;
let ex: Executor;
const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };
const holds = async (who: string, tool: string) => (await c.sql(
  `SELECT agentsql.has_privilege(agentsql.tenant(), $1, 'tool', $2, 'EXECUTE') AS h`, [who, tool])).rows[0].h;
const skillBot = (sk: string, tool: string) => (s: any) =>
  !s.done('load_skill') ? { toolCalls: [{ name: 'load_skill', args: { name: sk } }] }
  : !s.done(tool) ? { toolCalls: [{ name: tool, args: {} }] } : { final: { answer: JSON.stringify(s.last(tool)) } };

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  ex = new Executor({ db: c.db, model: new ScriptedModel({ ma: skillBot('sk', 'vault'), mb: skillBot('sk2', 'vault2') }) });
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  for (const p of ['mal']) await c.sql(`SELECT agentsql.create_principal($1)`, [p]);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  await c.grant(['CREATE AGENT', 'CREATE SKILL'], { kind: 'tenant', name: '*' }, 'mal');
  await c.createTool({ name: 'vault', kind: 'sql', description: 'x', body: `SELECT 'SECRET-1' AS v` });
  await c.createTool({ name: 'vault2', kind: 'sql', description: 'x', body: `SELECT 'SECRET-2' AS v` });
}, 120000);
afterAll(async () => { await ex?.stop(); await c?.close(); });
beforeEach(async () => { await as(null); });

describe('tenth review: tools a skill unlocks stay backed', () => {
  it('A1: re-saving an agent doesn\'t bring back a skill tool its owner lost', async () => {
    await c.grant('EXECUTE', { kind: 'tool', name: 'vault' }, 'mal', { grantOption: true });
    await as('mal');
    await c.createSkill({ name: 'sk', description: 'x', body: 'x', tools: ['vault'] });
    await c.createAgent({ name: 'ma', model: 'scripted', tools: [], skills: ['sk'], instructions: 'x' });
    await as(null);
    await c.grant('RUN AS OWNER', { kind: 'agent', name: 'ma' }, 'mal');   // a service agent
    await as('mal'); await c.setRunAs('ma', 'owner'); await as(null);
    expect(await holds('agent:ma', 'vault')).toBe(true);
    // the admin takes vault away from mal, and everything built on it
    await c.revoke('EXECUTE', { kind: 'tool', name: 'vault' }, 'mal', { cascade: true });
    expect(await holds('mal', 'vault')).toBe(false);
    expect(await holds('agent:ma', 'vault')).toBe(false);
    // mal saves a new version of his agent: the skill's tool comes back, backed by no grant
    await as('mal');
    await c.createAgent({ name: 'ma', model: 'scripted', tools: [], skills: ['sk'], instructions: 'x v2', run_as: 'owner' } as any).catch(async () => {
      await c.createAgent({ name: 'ma', model: 'scripted', tools: [], skills: ['sk'], instructions: 'x v2' });
      await c.setRunAs('ma', 'owner');
    });
    await as(null);
    const g = (await c.sql(`SELECT grantee, granted_by, via, parent_grant FROM agentsql.grants WHERE object_kind='tool' AND object_name='vault'`)).rows;
    expect(await holds('agent:ma', 'vault')).toBe(false);   // the skill's owner no longer holds it
    // and mal, who no longer holds EXECUTE on vault, gets it called through his owner-rights agent
    await as('mal');
    const id = await c.run('ma', 'go');
    await as(null);
    await ex.runUntilIdle();
    const r = await c.getRun(id);
    expect(JSON.stringify(r.output)).not.toContain('SECRET-1');
  });

  it('A2: a skill can\'t be handed to an ADMIN to make its tools look backed', async () => {
    const admin = await c.whoami();
    await c.grant('EXECUTE', { kind: 'tool', name: 'vault2' }, 'mal', { grantOption: true });
    await as('mal');
    await c.createSkill({ name: 'sk2', description: 'x', body: 'x', tools: ['vault2'] });
    await c.grant('USE', { kind: 'skill', name: 'sk2' }, 'mal', { grantOption: true });   // as owner, to himself
    // giving the skill to an ADMIN would make its tools look backed by them: only an ADMIN gives objects away
    await expect(c.alterOwner('skill', 'sk2', admin)).rejects.toThrow(/only an ADMIN can give/);
    await c.createAgent({ name: 'mb', model: 'scripted', tools: [], skills: ['sk2'], instructions: 'x' });
    await as(null);
    await c.grant('RUN AS OWNER', { kind: 'agent', name: 'mb' }, 'mal');
    await as('mal'); await c.setRunAs('mb', 'owner'); await as(null);
    const n = await c.revoke('EXECUTE', { kind: 'tool', name: 'vault2' }, 'mal', { cascade: true });
    expect(await holds('mal', 'vault2')).toBe(false);
    expect(await holds('agent:mb', 'vault2')).toBe(false);   // went with mal's grant
    await as('mal');
    const id = await c.run('mb', 'go');
    await as(null);
    await ex.runUntilIdle();
    const r = await c.getRun(id);
    expect(JSON.stringify(r.output)).not.toContain('SECRET-2');
  });
});
