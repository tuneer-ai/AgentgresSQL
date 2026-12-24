// The usefulness eval's own machinery (bench/reasoning-eval.ts): the engine agrees with every case's known answer, and a
// scripted model is scored right. What a real model scores is measured by running the bench with an API key.
import { describe, expect, it } from 'vitest';
import { ScriptedModel } from '../src/models.js';
import { SUPER_AGENT } from '../examples/super.js';
import { ARMS, makeCases, readAnswer, report, runArm, type Outcome } from '../bench/reasoning-eval.js';
import { openTestDb } from './helpers.js';
import { deployScope } from './reasoning-helpers.js';

describe('the reasoning eval', () => {
  it('has cases whose known answer is what the rules conclude', async () => {
    const c = await openTestDb(); const r = await deployScope(c);
    for (const x of makeCases(2)) for (const [s, p, o] of x.facts) await r.fact(s, p, o);
    for (const x of makeCases(2)) {
      const [risk] = await r.prove('at_risk', x.subject); const [ok] = await r.prove('deployable', x.subject);
      const got = risk.verdict === 'proven' ? 'at_risk' : ok.verdict === 'proven' ? 'deployable' : 'unknown';
      expect(got, x.id).toBe(x.truth);
    }
    await c.close();
  }, 60000);
  it('asks each way and scores the answers', async () => {
    const cases = makeCases(1, [1, 3]);
    const outcomes: Outcome[] = [];
    for (const arm of ARMS) {
      const tools: string[] = [];
      // a model that calls everything deployable, and asks prove first when it has it
      const model = new ScriptedModel({ [SUPER_AGENT]: { act: (s: any) => {
        const subject = /may (\S+) be deployed/.exec(s.input ?? '')![1];
        if (arm !== 'without rules' && !s.steps.some((x: any) => x.tool === 'prove')) return { toolCalls: [{ name: 'prove', args: { predicate: 'deployable', subject } }] };
        tools.push(...s.steps.map((x: any) => x.tool));
        return { final: { answer: 'DEPLOYABLE [c1]', ...(arm === 'prove + check_claims' ? { claims: [{ id: 'c1', predicate: 'deployable', subject }] } : {}) } };
      } } } as any);
      outcomes.push(...await runArm(arm, cases, model, openTestDb));
      expect(tools.includes('prove'), arm).toBe(arm !== 'without rules');
    }
    const first = outcomes.filter((o) => o.arm === 'without rules');
    expect(first.map((o) => [o.case.truth, o.said])).toEqual([1, 3].flatMap(() => [['at_risk', 'deployable'], ['deployable', 'deployable'], ['unknown', 'deployable']]));
    expect(outcomes.flatMap((o) => o.wrong_proven)).toEqual([]); expect(outcomes.some((o) => o.unlisted)).toBe(false);
    const table = report(outcomes);
    expect(table).toContain('| Right at 3 steps | 33% (1/3) | 33% (1/3) | 33% (1/3) |'); expect(table).toContain('| Wrong conclusions marked proven | 0 | 0 | 0 |');
  }, 120000);
  it('reads an answer by what it begins with', () => {
    expect(readAnswer('AT RISK: the ledger is down')).toBe('at_risk'); expect(readAnswer('UNKNOWN. It may be DEPLOYABLE later')).toBe('unknown'); expect(readAnswer('Probably fine')).toBeNull();
  });
});
