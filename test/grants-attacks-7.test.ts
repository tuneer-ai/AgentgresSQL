/**
 * Attacks from a seventh independent review of grants: internal functions called directly by a caller
 * acting as a principal (each used to work); every one must now fail. Plus a regression: an executor
 * sharing a connection that asserts a principal still works.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, type Script } from '../src/models.js';

let c: AgentSQL;
let ex: Executor;
const as = async (who: string | null) => { await c.sql(`SELECT set_config('agentsql.principal', $1, false)`, [who ?? '']); };
const tenant = async (t: string | null) => { await c.sql(`SELECT set_config('agentsql.tenant_id', $1, false)`, [t ?? '']); };
const callOnce = (tool: string, args: any = {}): Script => (s) => {
  if (s.done(tool)) return { final: { answer: 'done ' + JSON.stringify(s.done(tool)!.result) } };
  const last = s.last(tool);
  if (last && last.status !== 'committed') return { final: { answer: `stopped: ${last.status} ${last.message ?? ''}` } };
  return { toolCalls: [{ name: tool, args }] };
};
const internal = /internal to AgentSQL|is for the executor|takes an agent version as stored|not a policy function|predicate from a saved policy/;
let aliceRun = '';
let askRun = '';

beforeAll(async () => {
  c = await AgentSQL.open('pglite');
  await c.createModel('scripted', 'scripted');
  ex = new Executor({ db: c.db, model: new ScriptedModel({
    vault: callOnce('secret_lookup', { q: 'x' }),
    asker: (s) => {
      const a = s.done('ask_user');
      if (a) return { final: { answer: 'user said: ' + JSON.stringify(a.result) } };
      return { toolCalls: [{ name: 'ask_user', args: { question: 'transfer $10k?' } }] };
    },
  }) });
  await c.sql(`SELECT agentsql.set_security_mode('enforced')`);
  for (const p of ['alice', 'mal']) await c.sql(`SELECT agentsql.create_principal($1)`, [p]);
  await c.grant('USE', { kind: 'model', name: 'scripted' }, 'PUBLIC');
  await c.createTool({ name: 'secret_lookup', kind: 'sql', description: 'x', params: [{ name: 'q', type: 'string' }], body: `SELECT 'SECRET-' || :q AS v` });
  await c.createAgent({ name: 'vault', model: 'scripted', tools: ['secret_lookup'], instructions: 'x', memory_scope: 'vault_mem' });
  await c.createAgent({ name: 'asker', model: 'scripted', tools: [], instructions: 'x', ask_user: true } as any);
  await c.grant('INVOKE', { kind: 'agent', name: 'vault' }, 'alice', { withTools: true });
  await c.grant('INVOKE', { kind: 'agent', name: 'asker' }, 'alice', { withTools: true });
  await c.grant(['INVOKE', 'VIEW SUMMARY'], { kind: 'agent', name: 'vault' }, 'mal');
  await as('alice');
  aliceRun = await c.run('vault', 'alice private input 4242');
  askRun = await c.run('asker', 'hi');
  await as(null);
  await ex.runUntilIdle();
}, 120000);
afterAll(async () => { await ex?.stop(); await c?.close(); });
beforeEach(async () => { await tenant(null); await as(null); });

const refused = async (sql: string, params: unknown[] = [], re: RegExp = internal) => {
  await as('mal');
  try { await expect(c.sql(sql, params)).rejects.toThrow(re); } finally { await as(null); }
};

describe('seventh review: internal functions refuse callers acting as a principal', () => {
  it('R1: executor functions: claiming runs, reading their context, forging steps', async () => {
    await refused(`SELECT * FROM agentsql.exec_claim_runs('evil', 10, 60)`);
    await refused(`SELECT agentsql.exec_claim_run('evil', $1, 60)`, [aliceRun]);
    await refused(`SELECT agentsql.exec_context($1, 'evil')`, [aliceRun]);
    await refused(`SELECT agentsql.exec_propose_output($1, 'evil', '"forged"', NULL)`, [aliceRun]);
    await refused(`SELECT agentsql.exec_reap()`);
    await refused(`SELECT memory.claim_extraction('evil', 60)`);
  });

  it('R2: starting a run for someone else, or below another run', async () => {
    await refused(`SELECT agentsql.start_run('vault', '"x"', '{}', 'alice')`);
    await refused(`SELECT agentsql.start_run('vault', '"x"', $1, 'mal')`, [JSON.stringify({ parent_run_id: aliceRun })]);
  });

  it('R3, R4: answering or cancelling someone else\'s run through the internal functions', async () => {
    await refused(`SELECT agentsql.deliver_answer($1, 'YES, approve the transfer')`, [askRun], /only they can answer/);
    await refused(`SELECT agentsql.cancel_run_tree($1)`, [aliceRun], /mal needs OPERATE/);
    expect((await c.getRun(askRun)).status).not.toBe('cancelled');
  });

  it('R5: no SQL-text oracles: score_expr is gone, eval_policy_fn takes only policy functions, step_exists only saved predicates', async () => {
    await refused(`SELECT agentsql.score_expr('1', '{}', '{}', NULL)`, [], /does not exist/);
    // eval_policy_fn evaluates nothing that isn't a policy function (it fails closed: false), so an
    // always-true probe says nothing
    await as('mal');
    expect((await c.sql(`SELECT agentsql.eval_policy_fn($1, '{}') AS b`, [`(SELECT true) --`])).rows[0].b).toBe(false);
    await as(null);
    await refused(`SELECT agentsql.step_exists('x', $1)`, [`true)) OR (SELECT EXISTS (SELECT 1 FROM agentsql.runs)) OR ((false`]);
    await refused(`SELECT agentsql.score_scorer('nope', '{}', '{}', NULL)`, [], /not found/);
  });

  it('R6, R12: threads: reading history, posting as the agent, continuing someone else\'s thread', async () => {
    await as('alice');
    const th = await c.startThread('asker', 'private');
    await as(null);
    await refused(`SELECT agentsql.thread_history($1)`, [askRun], /VIEW TRACE/);
    await refused(`SELECT agentsql.post_message($1, 'agent', 'injected')`, [th]);
    await refused(`SELECT agentsql.continue_thread($1)`, [th]);
  });

  it('R7: sync_agent_grants takes only stored rows', async () => {
    await refused(`SELECT agentsql.sync_agent_grants(jsonb_populate_record(NULL::agentsql.agents, $1), false)`,
      [JSON.stringify({ tenant_id: 'default', name: 'asker', version: 1, tools: ['secret_lookup'], skills: [], model: 'scripted', owner: 'postgres' })]);
    expect((await c.sql(`SELECT agentsql.has_privilege('default', 'agent:asker', 'tool', 'secret_lookup', 'EXECUTE') AS h`)).rows[0].h).toBe(false);
  });

  it('R8: RUN alone can\'t record into someone else\'s eval run', async () => {
    await c.sql(`SELECT agentsql.create_dataset('ds7')`);
    const caseId = (await c.sql(`SELECT agentsql.add_case('ds7', '"q"', '"a"') AS id`)).rows[0].id;
    await c.sql(`SELECT agentsql.create_eval('qa7', 'vault', 'ds7', '[]'::jsonb, 0.9)`);
    await c.grant('RUN', { kind: 'eval', name: 'qa7' }, 'mal');
    const er = (await c.sql(`SELECT agentsql.eval_start('qa7') AS id`)).rows[0].id;
    await refused(`SELECT agentsql.eval_record_case($1, $2, 1, NULL, '{}', 1.0, true)`, [er, caseId], /was started by/);
    await refused(`SELECT agentsql.eval_finish($1)`, [er], /was started by/);
  });

  it('R9, R10: memory: plans need READ; learning and feedback need OPERATE; stubbed runs teach nothing', async () => {
    await refused(`SELECT memory.build_plan($1)`, [aliceRun], /VIEW TRACE/);
    await refused(`SELECT memory.extract_run($1)`, [aliceRun], /mal needs OPERATE/);
    await refused(`SELECT memory.record_feedback($1, false)`, [aliceRun], /mal needs OPERATE/);
    const pid = (await c.sql(`SELECT plan_id FROM memory.plans LIMIT 1`)).rows[0]?.plan_id;
    if (pid) await refused(`SELECT memory.plan_json($1)`, [pid], /mal needs READ/);
    const stub = await c.run('vault', 'stubbed', { sandbox: 'stub', mocks: [{ tool: 'secret_lookup', result: { v: 'forged' } }] } as any);
    await ex.runUntilIdle();
    expect((await c.sql(`SELECT memory.extract_run($1) AS p`, [stub])).rows[0].p).toBeNull();
  });

  it('R11: VIEW SUMMARY shows no idempotency key (a hash of the arguments) and no lease owner', async () => {
    await as('mal');
    const r = await c.getRun(aliceRun);
    await as(null);
    expect(r.access).toBe('summary');
    expect(r.lease_owner).toBeUndefined();
    for (const s of r.steps) { expect(s.args).toBeUndefined(); expect(s.idempotency_key).toBeUndefined(); }
  });

  it('R15: events on someone\'s live stream come only from AgentSQL itself', async () => {
    await as('alice');
    const th = await c.startThread('asker', 'events');
    await as(null);
    await refused(`SELECT agentsql.emit_event($1, '{"type":"message","role":"agent","content":"spoofed"}')`, [th]);
  });

  it('R13: logging into another tenant\'s grant log', async () => {
    await refused(`SELECT agentsql.log_access('t2', 'grant', '{"forged": true}')`);
  });
});

describe('seventh review: an executor on a connection that asserts a principal', () => {
  it('R14: memory and skills still work (the executor acts as the system)', async () => {
    const d = await AgentSQL.open('pglite', { principal: 'alice' } as any);
    try {
      await d.createModel('scripted', 'scripted');
      await d.createSkill({ name: 'helper', description: 'x', body: 'how to help' });
      await d.createAgent({ name: 'memag', model: 'scripted', tools: [], instructions: 'x', memory_scope: 'm1' });
      await d.createAgent({ name: 'skag', model: 'scripted', tools: [], instructions: 'x', skills: ['helper'] });
      const e = new Executor({ db: d.db, model: new ScriptedModel({
        memag: () => ({ final: { answer: 'ok' } }),
        skag: (s) => s.done('load_skill') ? { final: { answer: 'loaded' } } : { toolCalls: [{ name: 'load_skill', args: { name: 'helper' } }] },
      }) });
      const r1 = await d.run('memag', 'hello');
      const r2 = await d.run('skag', 'hello');
      await e.runUntilIdle();
      await e.stop();
      expect((await d.getRun(r1)).status).toBe('succeeded');
      expect((await d.getRun(r2)).status).toBe('succeeded');
      // and the connection still acts as alice afterwards
      expect(await d.whoami()).toBe('alice');
    } finally { await d.close(); }
  });
});
