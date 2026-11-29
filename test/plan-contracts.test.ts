// A plan a weak model can survive: steps are contracts (the file each produces, what it reads), the runtime
// checks "done" instead of taking the model's word, the model is kept on one step at a time, and a step it can't
// finish is dropped instead of taking the run with it. Skills give a tried plan to start from.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel, turnMessages, STEP_TURNS_DROP, STEP_TURNS_WARN } from '../src/models.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';

let c: AgentSQL;
beforeAll(async () => { c = await AgentSQL.open('pglite'); await c.createModel('scripted', 'scripted'); await setupSuper(c, { model: 'scripted' }); }, 120000);
afterAll(async () => { await c?.close(); });

/** Run a conversation turn with a script; returns the last user-text each model call saw, and the run's plan notes. */
async function run(script: (s: any, n: number) => any) {
  const seen: string[] = [];
  const inner = new ScriptedModel({ [SUPER_AGENT]: (s: any) => script(s, seen.length - 1) } as any);
  const model = { call: (ctx: any) => { const m = turnMessages(ctx); const last = m[m.length - 1]; seen.push(JSON.stringify(last.content)); return inner.call(ctx); },
    complete: (...a: any[]) => (inner as any).complete(...a) };
  const ex = new Executor({ db: c.db, id: 'x', model: model as any });
  const th = await c.startThread(SUPER_AGENT); await c.sendMessage(th, 'count companies per city in the attached file');
  await ex.runUntilIdle(); await ex.stop();
  const runId = (await c.sql(`SELECT run_id FROM agentsql.runs WHERE thread_id = $1`, [th])).rows[0].run_id;
  const plans = (await c.sql(`SELECT args FROM agentsql.steps WHERE run_id = $1 AND kind = 'plan' ORDER BY seq`, [runId])).rows.map((r: any) => r.args);
  const steps = (await c.sql(`SELECT tool_name, status, result FROM agentsql.steps WHERE run_id = $1 AND kind = 'tool' ORDER BY seq`, [runId])).rows;
  return { seen, plans, steps };
}

describe('plans as contracts', () => {
  it('loading a skill installs its plan; the current step is said every turn', async () => {
    const r = await run((s) => s.last('load_skill') ? { final: { answer: 'ok' } } : { toolCalls: [{ name: 'load_skill', args: { name: 'data-analysis' } }] });
    expect(r.plans.at(-1)).toMatchObject({ source: 'skill', skill: 'data-analysis' });
    expect(r.plans.at(-1).items.map((i: any) => i.output ?? null)).toEqual([null, 'results/result.csv', null, 'reports/analysis.md', 'answer']);
    expect(r.steps[0].result.plan_installed).toMatch(/is now your to-do list/);
    expect(r.seen[1]).toMatch(/Current step \(1 of 5\): Find the data/);
  }, 120000);

  it('"done" is checked: a step whose output file doesn\'t exist stays in progress, until it does', async () => {
    const items = (status: string) => [{ task: 'Count per city', status, output: 'results/counts.csv' }, { task: 'Answer', status: 'pending', output: 'answer' }];
    const r = await run((s, n) => [
      { toolCalls: [{ name: 'update_plan', args: { items: items('done') } }] },          // claims done, no file
      { toolCalls: [{ name: 'run_python', args: { code: "open('results/counts.csv', 'w').write('city,n\\nDenver,2\\n')" } }] },
      { toolCalls: [{ name: 'update_plan', args: { items: items('done') } }] },          // now it exists
      { final: { answer: 'done' } }][Math.min(n, 3)]);
    const plans = r.steps.filter((x: any) => x.tool_name === 'update_plan');
    expect(plans[0].result.not_done).toEqual(["Count per city: results/counts.csv isn't in the workspace yet, so the step is still in progress. Produce it, then mark the step done."]);
    expect(r.plans.map((p: any) => p.items[0].status)).toEqual(['in_progress', 'done']);
    expect(r.seen[1]).toMatch(/Current step \(1 of 2\): Count per city\. It produces results\/counts\.csv/);
    expect(r.seen[3]).toMatch(/Current step \(2 of 2\): Answer\. It ends with your answer/);
  }, 180000);

  it('a step that takes too long: told to change approach, then dropped so the run goes on', async () => {
    const r = await run((s, n) => n === 0 ? { toolCalls: [{ name: 'update_plan', args: { items: [{ task: 'Find the impossible figure', status: 'in_progress' }, { task: 'Answer', status: 'pending', output: 'answer' }] } }] }
      : s.steps.some((x: any) => x.kind === 'plan' && x.args?.source === 'system') ? { final: { answer: 'Answered without the figure.' } }
      : { toolCalls: [{ name: 'run_python', args: { code: `${n} * 2` } }] });
    expect(r.seen.some((t) => new RegExp(`This step has taken ${STEP_TURNS_WARN} turns: change your approach`).test(t))).toBe(true);
    const dropped = r.plans.at(-1);
    expect(dropped.source).toBe('system');
    expect(dropped.items.map((i: any) => i.status)).toEqual(['dropped', 'pending']);
    expect(dropped.note).toMatch(new RegExp(`took ${STEP_TURNS_DROP} turns without finishing, so it was dropped`));
    expect(r.seen.at(-1)).toMatch(/Current step \(2 of 2\): Answer/);
  }, 240000);
});
