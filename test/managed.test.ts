/**
 * What a managed deployment (Lambda executors, pooled connections) relies on:
 * - claiming one specific run by ID, and handing a run back before a time limit;
 * - executor connections that carry no tenant setting (RDS Proxy reuses them), so everything the
 *   executor calls must take the tenant from the run, not from the session.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';

let admin: AgentSQL;        // session tenant 'acme': defines and starts things
let execDb: AgentSQL;       // no tenant setting: what an executor on a pooled connection sees
let switching = false;      // PGlite has one connection, so the tenant is switched around executor work

beforeAll(async () => {
  const pg = process.env.AGENTSQL_TEST_PG;
  if (pg) {
    const name = `agentsql_mg_${Date.now()}`;
    const a = await AgentSQL.open(pg, {}, { migrate: false });
    await a.sql(`CREATE DATABASE ${name}`);
    await a.close();
    const u = new URL(pg); u.pathname = `/${name}`;
    admin = await AgentSQL.open(u.toString(), { tenant: 'acme' });
    execDb = await AgentSQL.open(u.toString(), {}, { migrate: false });
  } else {
    admin = await AgentSQL.open('pglite');
    execDb = admin;
    switching = true;
  }
  await asAcme(async () => {
    await admin.createModel('scripted', 'scripted');
    await admin.createTool({ name: 'lookup', kind: 'sql', description: 'Look up', params: [{ name: 'q', type: 'string' }], body: `SELECT :q AS q` });
    await admin.createSkill({ name: 'howto', description: 'How to answer', body: 'Look it up, then answer.', files: { 'notes.md': 'Answer in one word.' } });
    await admin.createAgent({ name: 'skilled', model: 'scripted', tools: ['lookup'], skills: ['howto'], instructions: 'x', memory_scope: 'acme_mem' });
    await admin.createAgent({ name: 'stepper', model: 'scripted', tools: ['lookup'], instructions: 'x', max_steps: 20 });
  });
}, 60000);
afterAll(async () => { await admin.close(); if (execDb !== admin) await execDb.close(); });

async function asAcme<T>(fn: () => Promise<T>): Promise<T> {
  if (switching) await admin.sql(`SELECT set_config('agentsql.tenant_id', 'acme', false)`);
  try { return await fn(); } finally { if (switching) await admin.sql(`SELECT set_config('agentsql.tenant_id', '', false)`); }
}
const start = (agent: string, input: string) => asAcme(() => admin.run(agent, input));
const get = (id: string) => asAcme(() => admin.getRun(id));

const scripts = new ScriptedModel({
  skilled: (c) => {
    if (!c.done('load_skill')) return { toolCalls: [{ name: 'load_skill', args: { name: 'howto' } }] };
    if (!c.done('read_skill_file')) return { toolCalls: [{ name: 'read_skill_file', args: { name: 'howto', path: 'notes.md' } }] };
    if (!c.done('lookup')) return { toolCalls: [{ name: 'lookup', args: { q: 'x' } }] };
    return { final: { answer: c.done('read_skill_file')!.result.content } };
  },
  stepper: (c) => c.steps.filter((s) => s.tool === 'lookup').length < 5
    ? { toolCalls: [{ name: 'lookup', args: { q: 'x' } }] } : { final: { answer: 'done' } },
});
const executor = () => new Executor({ db: execDb.db, model: scripts });

describe('executor connections without a tenant setting', () => {
  it('loads skills and reuses memory plans of the run\'s tenant', async () => {
    const ex = executor();
    const a = await start('skilled', 'Answer question 1');
    expect(await ex.runOne(a)).toMatchObject({ claimed: true, status: 'succeeded' });
    const ra = await get(a);
    expect(ra.output).toEqual({ answer: 'Answer in one word.' });
    expect(ra.tenant_id).toBe('acme');

    const b = await start('skilled', 'Answer question 2');
    await ex.runOne(b);
    expect((await get(b)).plan_source).toBe('identical');   // the plan learned from run a, found under tenant acme
  });
});

describe('claiming by ID and time limits (Lambda executors)', () => {
  it('claims only the run it is given, once', async () => {
    const ex = executor();
    const a = await start('stepper', 'one');
    const b = await start('stepper', 'two');
    expect(await ex.runOne(a)).toMatchObject({ claimed: true, status: 'succeeded' });
    expect(await ex.runOne(a, { claimRetries: 0 })).toEqual({ claimed: false });
    expect((await get(b)).status).toBe('runnable');   // untouched
    await ex.runOne(b);
  });

  it('hands the run back before its time limit and resumes on the next invocation', async () => {
    const ex = executor();
    const id = await start('stepper', 'go');
    const statuses: string[] = [];
    for (let i = 0; i < 20; i++) {
      const r = await ex.runOne(id, { timeBudgetMs: 1 });   // every invocation is out of time after its first turn
      statuses.push(r.status!);
      if (r.status !== 'runnable') break;
    }
    expect(statuses).toEqual(['runnable', 'runnable', 'runnable', 'runnable', 'runnable', 'succeeded']);
    const run = await get(id);
    expect(run.steps.filter((s: any) => s.tool_name === 'lookup')).toHaveLength(5);
    expect(run.attempt).toBe(6);
  });

  it('drains runnable runs within a time budget', async () => {
    const ex = executor();
    const ids = [await start('stepper', 'a'), await start('stepper', 'b'), await start('stepper', 'c')];
    expect(await ex.drain({ timeBudgetMs: 30000 })).toBeGreaterThanOrEqual(3);
    for (const id of ids) expect((await get(id)).status).toBe('succeeded');
  });
});
