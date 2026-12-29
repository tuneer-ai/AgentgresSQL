// An agent that proves instead of concluding (docs/design/21-neurosymbolic-reasoning.md §9, and phase 4 of §12): the prove
// tool, claims checked before an answer goes out, and rules it suggests for a person to approve. Scripted models.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentSQL } from '../src/client.js';
import { withClaims } from '../src/claims.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, systemPrompt, toolSchemas } from '../src/models.js';
import { parseSuggestion } from '../src/rule-suggestions.js';
import type { RunContext } from '../src/types.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';
import { openTestDb } from './helpers.js';
import { deployScope, type Reasoning } from './reasoning-helpers.js';

let c: AgentSQL; let r: Reasoning; let seen: RunContext[] = []; let before: (() => Promise<unknown>) | undefined;
class Watching extends ScriptedModel {
  async call(ctx: RunContext) { seen.push(ctx); if (seen.length === 2) await before?.(); return super.call(ctx); }
}
beforeAll(async () => {
  c = await openTestDb(); await c.createModel('scripted', 'scripted'); r = await deployScope(c);
  for (const s of ['checkout', 'payments', 'ledger']) await r.fact(s, 'service');
  await r.fact('checkout', 'depends_on', 'payments'); await r.fact('payments', 'depends_on', 'ledger'); await r.fact('ledger', 'status', 'down');
  await c.createAgent({ name: 'advisor', model: 'scripted', instructions: 'x', memory_scope: 'ops', check_claims: true });
  await c.createAgent({ name: 'strict', model: 'scripted', instructions: 'x', memory_scope: 'ops', check_claims: 'strict' });
  await c.createAgent({ name: 'plain', model: 'scripted', instructions: 'x', memory_scope: 'elsewhere', check_claims: true });
  await c.createAgent({ name: 'learner', model: 'scripted', instructions: 'x', memory_scope: 'ops', check_claims: true, propose_rules: true });
}, 120000);
afterAll(async () => { await c?.close(); });

async function run(agent: string, act: (s: any) => any, extra: Record<string, any> = {}) {
  seen = [];
  const ex = new Executor({ db: c.db, id: 'x', model: new Watching({ [agent]: { act, ...extra } } as any) });
  const id = await c.run(agent, `go ${Math.random()}`);
  await ex.runUntilIdle(60000);
  const done = await c.getRun(id);
  return { ex, id, run: done, steps: done.steps as any[] };
}
const claim = (predicate: string, subject: string, object?: string, id = 'c1') => ({ id, predicate, subject, ...(object ? { object } : {}) });

describe('prove', () => {
  it('is offered with the scope\'s predicates, and answers with a proof, or with what is missing', async () => {
    const { steps } = await run('advisor', (s) => {
      const n = s.steps.filter((x: any) => x.tool === 'prove').length;
      return n === 0 ? { toolCalls: [{ name: 'prove', args: { predicate: 'at_risk', subject: 'Checkout' } }, { name: 'prove', args: { predicate: 'deployable', subject: 'checkout' } }, { name: 'prove', args: { predicate: 'needs', subject: 'checkout' } }] } : { final: { answer: 'ok' } };
    });
    const tool = toolSchemas(seen[0]).find((t) => t.name === 'prove')!;
    expect(tool.input_schema.properties.predicate.enum).toContain('at_risk'); expect(tool.description).toContain('status(service, up | down)');
    expect(systemPrompt(seen[0])).toContain('ask prove');
    const res = steps.filter((s) => s.tool_name === 'prove').map((s) => s.result.results);
    expect(res[0][0]).toMatchObject({ claim: 'at_risk(checkout)', verdict: 'proven', proof: expect.stringContaining('status(ledger, down)') });
    expect(res[1][0]).toMatchObject({ verdict: 'unknown', missing: expect.stringContaining('health_checked(checkout)') });
    expect(res[2].map((x: any) => x.claim)).toEqual(['needs(checkout, ledger)', 'needs(checkout, payments)']);
  });
  it('tells the agent what is wrong with a question, and the run goes on', async () => {
    const { run: x, steps } = await run('advisor', (s) => (s.steps.some((y: any) => y.tool === 'prove') ? { final: { answer: 'ok' } } : { toolCalls: [{ name: 'prove', args: { predicate: 'status', subject: 'ledger', object: 'sideways' } }] }));
    expect(steps.find((s) => s.tool_name === 'prove').error.message).toBe('status is one of up, down, not "sideways"'); expect(x.status).toBe('succeeded');
  });
  it('is asked again each time: what holds may have changed within the run', async () => {
    before = () => r.fact('cart', 'status', 'down');   // from elsewhere, between the run's two turns
    const { steps } = await run('advisor', (s) => {
      const n = s.steps.filter((x: any) => x.tool === 'prove').length;
      return n < 2 ? { toolCalls: [{ name: 'prove', args: { predicate: 'status', subject: 'cart' } }] } : { final: { answer: 'ok' } };
    });
    before = undefined;
    expect(steps.filter((s) => s.tool_name === 'prove').map((s) => s.result.results[0].verdict)).toEqual(['unknown', 'proven']);
  });
  it('is not offered without predicates, or with prove: false', async () => {
    await run('plain', () => ({ final: { answer: 'ok' } }));
    expect(toolSchemas(seen[0]).map((t) => t.name)).toEqual(['final_answer']);
    expect(JSON.stringify(toolSchemas(seen[0]))).not.toContain('claims'); expect(systemPrompt(seen[0])).not.toContain('ask prove');
    await c.createAgent({ name: 'off', model: 'scripted', instructions: 'x', memory_scope: 'ops', prove: false });
    await run('off', () => ({ final: { answer: 'ok' } }));
    expect(toolSchemas(seen[0]).map((t) => t.name)).toEqual(['final_answer']);
  });
});

describe('claims', () => {
  it('a true claim goes out marked proven, with its proof kept', async () => {
    const { run: x, steps, id } = await run('advisor', () => ({ final: { answer: 'Checkout is at risk. [c1]', claims: [claim('at_risk', 'checkout')] } }));
    expect(x.status).toBe('succeeded');
    const check = steps.find((s) => s.kind === 'check');
    expect(check.args).toMatchObject({ verdict: 'approve', claims: [{ id: 'c1', claim: 'at_risk(checkout)', verdict: 'proven', trust: 'verified' }] });
    expect((await r.rows(`SELECT used_for, run_id FROM memory.proofs WHERE proof_id = $1`, [check.args.claims[0].proof_id]))[0]).toEqual({ used_for: 'claim', run_id: id });
  });
  it('a contradicted claim goes back with the proof against it, and the agent corrects itself', async () => {
    const { run: x, steps } = await run('advisor', (s) => (s.revision ? { final: { answer: 'Ledger is down. [c1]', claims: [claim('status', 'ledger', 'down')] } } : { final: { answer: 'Ledger is up. [c1]', claims: [claim('status', 'ledger', 'up')] } }));
    const checks = steps.filter((s) => s.kind === 'check');
    expect(checks.map((s) => s.args.verdict)).toEqual(['revise', 'approve']);
    expect(checks[0].args.reason).toContain('status(ledger, up) is contradicted by what is known:\nstatus(ledger, down)');
    expect(x.output.answer).toBe('Ledger is down. [c1]');
  });
  it('an unproven claim goes out marked so, unless claims are strict', async () => {
    const act = (s: any) => ({ final: { answer: 'Payments can ship. [c1]', claims: [claim('deployable', 'payments')] } });
    const a = await run('advisor', act);
    expect(a.run.status).toBe('succeeded');
    expect(a.steps.find((s) => s.kind === 'check').args.claims[0]).toMatchObject({ verdict: 'unknown', missing: expect.stringContaining('health_checked(payments)') });
    const b = await run('strict', act);
    expect(b.run.status).toBe('failed'); expect(b.run.status_reason).toContain("deployable(payments) isn't proven");
  });
  it('a claim that can\'t be read goes back too; an agent that won\'t correct itself is marked, not failed', async () => {
    const { run: x, steps } = await run('advisor', () => ({ final: { answer: 'x [c1] y [c2] z [c3]', claims: [claim('shiny', 'ledger'), claim('status', 'ledger', undefined, 'c2'), claim('status', 'ledger', 'up', 'c3')] } }));
    const checks = steps.filter((s) => s.kind === 'check');
    expect(checks.map((s) => s.args.verdict)).toEqual(['revise', 'revise', 'approve']);
    expect(checks[0].args.reason).toMatch(/\[c1\] can't be checked: shiny isn't a declared predicate[\s\S]*\[c2\] can't be checked: status relates two things/);
    expect(checks[2].args.claims.map((y: any) => y.verdict)).toEqual(['invalid', 'invalid', 'contradicted']); expect(x.status).toBe('succeeded');
  });
  it('an answer with no claims, or none worth the name, is checked for nothing', async () => {
    for (const claims of [undefined, [], 'at_risk']) {
      const { run: x, steps } = await run('advisor', () => ({ final: { answer: 'hi', ...(claims !== undefined ? { claims } : {}) } }));
      expect(x.status).toBe('succeeded'); expect(steps.filter((s) => s.kind === 'check')).toEqual([]);
    }
  });
  it('asks for claims beside the agent\'s own output fields', () => {
    const s = withClaims({ type: 'object', required: ['answer'], properties: { answer: { type: 'string' } } });
    expect(Object.keys(s.properties)).toEqual(['answer', 'claims']); expect(s.required).toEqual(['answer']);
  });
});

describe('rules an agent suggests', () => {
  const rule = "at_risk(X) :- status(X, 'down')";
  it('are tried on past facts, change nothing until a person approves, and are asked for once', async () => {
    const { steps } = await run('learner', (s) => (s.steps.some((x: any) => x.tool === 'propose_rule') ? { final: { answer: 'ok' } } : { toolCalls: [{ name: 'propose_rule', args: { name: 'down_itself', rule, why: 'A service that is down is at risk.' } }] }));
    expect(steps[0].result).toMatchObject({ rule: 'down_itself', status: 'waiting for a person to approve it', on_past_facts: { conclusions: 2, wrong: 0, unknown: 2 } });
    expect((await r.prove('at_risk', 'ledger'))[0].verdict).toBe('unknown');
    const again = await run('learner', (s) => (s.steps.some((x: any) => x.tool === 'propose_rule') ? { final: { answer: 'ok' } } : { toolCalls: [{ name: 'propose_rule', args: { name: 'other_name', rule, why: 'x' } }] }));
    expect(again.steps[0].error.message).toBe('this rule is already waiting for a person');
    await r.rows(`SELECT memory.decide_rule('ops', 'down_itself', true)`);
    expect((await r.prove('at_risk', 'ledger'))[0]).toMatchObject({ verdict: 'proven', proof: expect.stringContaining('by rule down_itself') });
  });
  it('say where the past proves them wrong', async () => {
    await r.predicate('tier', { subject: 'service', object: 'text' });
    await r.fact('checkout', 'tier', 'gold'); await r.fact('payments', 'tier', 'silver');
    const { steps } = await run('learner', (s) => (s.steps.some((x: any) => x.tool === 'propose_rule') ? { final: { answer: 'ok' } } : { toolCalls: [{ name: 'propose_rule', args: { name: 'all_gold', rule: "tier(X, 'gold') :- service(X)", why: 'x' } }] }));
    expect(steps[0].result.on_past_facts).toMatchObject({ conclusions: 3, agreed: 1, wrong: 1, unknown: 1, wrong_examples: [{ claim: 'tier(payments, gold)', recorded: 'silver' }] });
    expect((await r.rows(`SELECT name, status, backtest->>'wrong' AS wrong FROM memory.show_rules('ops') WHERE status = 'proposed'`))).toEqual([{ name: 'all_gold', status: 'proposed', wrong: '1' }]);
    await r.rows(`SELECT memory.decide_rule('ops', 'all_gold', false, 'not all of them')`);
    const again = await run('learner', (s) => (s.steps.some((x: any) => x.tool === 'propose_rule') ? { final: { answer: 'ok' } } : { toolCalls: [{ name: 'propose_rule', args: { name: 'all_gold2', rule: "tier(X, 'gold') :- service(X)", why: 'x' } }] }));
    expect(again.steps[0].error.message).toBe('a person turned this rule down');
  });
  it('only an agent with the option may suggest, and a bad rule comes back with why', async () => {
    const act = (s: any) => (s.steps.some((x: any) => x.tool === 'propose_rule') ? { final: { answer: 'ok' } } : { toolCalls: [{ name: 'propose_rule', args: { name: 'bad', rule: 'at_risk(X) :- service(Y)', why: 'x' } }] });
    const no = await run('advisor', act); expect(no.steps[0].status).toBe('blocked');
    const bad = await run('learner', act); expect(bad.steps[0].error.message).toContain("X isn't in any premise");
  });
  it('are looked for when the same kind of claim keeps going unproven', async () => {
    const names = ['a', 'b', 'c', 'd', 'e'];
    for (const n of names) await r.fact(n, 'service');
    let view: any;
    const { ex } = await run('learner', () => ({ final: { answer: 'x', claims: names.map((n, i) => claim('deployable', n, undefined, `c${i}`)) } }),
      { suggest_rule: (_: any, v: any) => { view = v; return { name: 'ship_it', rule: 'deployable(X) :- service(X), health_checked(X)', why: 'Checked services ship.' }; } });
    expect(await ex.suggestRules()).toBe(1);
    expect(view).toMatchObject({ unproven: 'deployable' }); expect(view.claims).toEqual(expect.arrayContaining(names.map((n) => `deployable(${n}) is unknown`))); expect(view.rules).toContain("tier(X, 'gold') :- service(X)");
    expect((await r.rows(`SELECT status, created_by, why FROM memory.rules WHERE name = 'ship_it'`))[0]).toEqual({ status: 'proposed', created_by: 'agent:learner', why: 'Checked services ship.' });
    expect(await ex.suggestRules()).toBe(0);   // once for these claims
    await ex.stop();
  });
  it('reads a suggestion, or that there is none', () => {
    expect(parseSuggestion('Sure:\n{"name": "n", "rule": "a(X) :- b(X)", "why": "w"}')).toEqual({ name: 'n', rule: 'a(X) :- b(X)', why: 'w' });
    for (const t of ['{}', 'none', '{"name": "n"}', '{bad']) expect(parseSuggestion(t)).toBeNull();
  });
});

describe('Pingu and extraction', () => {
  it('Pingu gets prove once its memory declares predicates; what it remembers or extraction notices is inferred, and it is told what was not saved', async () => {
    await setupSuper(c, { model: 'scripted' });
    await c.createPredicate('super_memory', 'owner', { subject: 'service', object: 'team', also_called: ['owned by team'] });
    await c.upsertFact('super_memory', 'Ledger', 'owner', 'Payments');
    let material = '';
    const act = (s: any) => (s.steps.some((x: any) => x.tool === 'remember') ? { final: { answer: 'ok' } }
      : { toolCalls: [{ name: 'remember', args: { subject: 'ledger', predicate: 'owner', value: 'Web', shared: true } }, { name: 'remember', args: { subject: 'cart', predicate: 'owned by team', value: 'Web', shared: true } }] });
    const { ex, steps } = await run(SUPER_AGENT, act, { extract_graph: (_: any, m: string) => { material = m; return { relations: [{ subject: 'Search', relation: 'owner', object: 'Discovery', source: 'goal' }] }; } });
    const got = toolSchemas(seen[0]).map((t) => t.name);
    expect(got).toContain('prove'); expect(got).toContain('propose_rule');
    const rem = steps.filter((s) => s.tool_name === 'remember').map((s) => s.result[0]);
    expect(rem[0].not_saved).toContain('was not saved over "payments", which is verified'); expect(rem[1].not_saved).toBeNull();
    await ex.extractGraph(5); await ex.stop();
    expect(material).toContain('use these predicates where they fit (the subject comes first): owner(service, team)');
    expect((await c.prove('super_memory', 'owner', 'ledger'))[0]).toMatchObject({ claim: 'owner(ledger, payments)', verdict: 'proven' });
    expect((await c.prove('super_memory', 'owner', 'cart'))[0]).toMatchObject({ claim: 'owner(cart, web)', trust: 'inferred' });
    expect((await c.prove('super_memory', 'owner', 'search'))[0]).toMatchObject({ claim: 'owner(search, discovery)', trust: 'inferred' });
  }, 120000);
  it('executors derive ahead of need', async () => {
    await r.fact('ahead', 'service');
    const ex = new Executor({ db: c.db, id: 'd', model: new ScriptedModel({}) });
    expect(await ex.deriveRules()).toBeGreaterThan(0); expect(await ex.deriveRules()).toBe(0);
    expect((await r.rows(`SELECT count(*)::int AS n FROM memory.rules_dirty`))[0].n).toBe(0);
  });
});
