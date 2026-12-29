/**
 * Does proving make Pingu's answers better? (docs/design/21-neurosymbolic-reasoning.md §13)
 * The same questions, one to five steps from the stored facts, asked three ways: Pingu without rules, with prove, and with
 * prove and check_claims. The rules are told in words in every question, so only the reasoning differs.
 *   ANTHROPIC_API_KEY=… npx tsx bench/reasoning-eval.ts [cases per kind and depth, default 4] [model name]
 */
import { pathToFileURL } from 'node:url';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { AnthropicModel } from '../src/models.js';
import type { ModelProvider } from '../src/types.js';
import { setupSuper, SUPER_AGENT, SUPER_MEMORY } from '../examples/super.js';
import { deployScope, reasoning } from '../test/reasoning-helpers.js';

export type Answer = 'at_risk' | 'deployable' | 'unknown';
export type Arm = 'without rules' | 'prove' | 'prove + check_claims';
export const ARMS: Arm[] = ['without rules', 'prove', 'prove + check_claims'];
export interface Case { id: string; depth: number; subject: string; truth: Answer; facts: [string, string, string | true][]; question: string }
export interface Outcome { arm: Arm; case: Case; said: Answer | null; model_calls: number; wrong_proven: string[]; unlisted: boolean }

const WORDS = ['checkout', 'ledger', 'search', 'billing', 'catalog', 'invoices', 'pricing', 'shipping', 'accounts', 'stock'];
const LABEL: Record<Answer, string> = { at_risk: 'AT RISK', deployable: 'DEPLOYABLE', unknown: 'UNKNOWN' };

/** Questions whose answer is known because of how their facts were made: a chain of services with a healthy side branch at each step. */
export function makeCases(perKind = 4, depths = [1, 2, 3, 4, 5]): Case[] {
  const out: Case[] = [];
  for (const depth of depths) for (const truth of ['at_risk', 'deployable', 'unknown'] as const) for (let k = 0; k < perKind; k++) {
    const id = `${truth}-${depth}-${k}`;
    const name = (i: number, side = '') => `${WORDS[(i * 3 + k + depth) % WORDS.length]}-${out.length}${i}${side}`;
    const facts: Case['facts'] = [];
    for (let i = 0; i <= depth; i++) {
      facts.push([name(i), 'service', true]);
      if (i) facts.push([name(i - 1), 'depends_on', name(i)], [name(i, 'b'), 'service', true], [name(i - 1), 'depends_on', name(i, 'b')], [name(i, 'b'), 'status', 'up']);
      if (i < depth) facts.push([name(i), 'status', 'up']);
    }
    // unknown: the check didn't finish, and the status it would have found is missing
    if (truth !== 'unknown') facts.push([name(depth), 'status', truth === 'at_risk' ? 'down' : 'up'], [name(0), 'health_checked', true]);
    out.push({ id, depth, subject: name(0), truth, facts, question:
      `From what you remember, may ${name(0)} be deployed right now? A service is at risk when anything it needs, directly or through other services, is down. `
      + 'A service may be deployed when its health check finished (health_checked) and it is not at risk. If what you know doesn\'t settle it, it is unknown. '
      + `Use only what is stored in memory. Begin your answer with exactly one of: ${Object.values(LABEL).join(', ')}.` });
  }
  return out;
}

/** The verdict an answer begins with; null when it gives none. */
export function readAnswer(text: string): Answer | null {
  const said = /AT RISK|DEPLOYABLE|UNKNOWN/.exec(text)?.[0];
  return (Object.keys(LABEL) as Answer[]).find((k) => LABEL[k] === said) ?? null;
}

/** Ask every question one way, in a database of its own. */
export async function runArm(arm: Arm, cases: Case[], model: ModelProvider, open: () => Promise<AgentSQL>, modelName = 'claude-sonnet-5-5'): Promise<Outcome[]> {
  const c = await open();
  try {
    await c.createModel('eval_model', model.name ?? 'anthropic', { name: modelName });
    await setupSuper(c, { model: 'eval_model' });
    const r = arm === 'without rules' ? reasoning(c, SUPER_MEMORY) : await deployScope(c, SUPER_MEMORY);
    await c.sql(`UPDATE agentsql.agents SET options = options || $2 WHERE name = $1 AND is_current`, [SUPER_AGENT, JSON.stringify({ check_claims: arm === 'prove + check_claims', propose_rules: false })]);
    const ex = new Executor({ db: c.db, id: 'reasoning-eval', model });
    const out: Outcome[] = [];
    for (const x of cases) {
      for (const [subject, predicate, object] of x.facts) await r.fact(subject, predicate, object);
      const id = await c.run(SUPER_AGENT, x.question);
      await ex.runUntilIdle(300000);
      const run: any = await c.getRun(id);
      const said = readAnswer(String(run.output?.answer ?? ''));
      const claims: { claim: string; verdict: string }[] = run.steps.filter((s: any) => s.kind === 'check').at(-1)?.args?.claims ?? [];
      const about = (a: Answer) => claims.filter((q) => q.claim === `${a}(${x.subject})`);
      out.push({ arm, case: x, said, model_calls: run.model_calls,
        wrong_proven: (['at_risk', 'deployable'] as const).filter((a) => a !== x.truth).flatMap(about).filter((q) => q.verdict === 'proven').map((q) => q.claim),
        unlisted: arm === 'prove + check_claims' && !!said && said !== 'unknown' && !about(said).length });
    }
    return out;
  } finally { await c.close(); }
}

const share = (xs: Outcome[], f: (o: Outcome) => boolean) => (xs.length ? `${Math.round(100 * xs.filter(f).length / xs.length)}% (${xs.filter(f).length}/${xs.length})` : '–');

/** The measures of §13, one column for each way. */
export function report(outcomes: Outcome[]): string {
  const right = (o: Outcome) => o.said === o.case.truth;
  const rows: [string, (xs: Outcome[]) => string][] = [
    ['Wrong conclusions marked proven', (xs) => String(xs.flatMap((o) => o.wrong_proven).length)],
    ...[...new Set(outcomes.map((o) => o.case.depth))].sort().map((d): [string, (xs: Outcome[]) => string] => [`Right at ${d} step${d === 1 ? '' : 's'}`, (xs) => share(xs.filter((o) => o.case.depth === d), right)]),
    ['Says unknown when a needed fact is missing', (xs) => share(xs.filter((o) => o.case.truth === 'unknown'), right)],
    ['Conclusions not listed as claims', (xs) => (xs[0]?.arm === 'prove + check_claims' ? share(xs.filter((o) => o.said && o.said !== 'unknown'), (o) => o.unlisted) : '–')],
    ['Model calls per answer', (xs) => (xs.reduce((n, o) => n + o.model_calls, 0) / Math.max(xs.length, 1)).toFixed(1)],
  ];
  return [`| Measure | ${ARMS.join(' | ')} |`, `|---|${ARMS.map(() => '---:|').join('')}`,
    ...rows.map(([label, f]) => `| ${label} | ${ARMS.map((a) => f(outcomes.filter((o) => o.arm === a))).join(' | ')} |`)].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env.ANTHROPIC_API_KEY) { console.error('Set ANTHROPIC_API_KEY: this eval asks a real model.'); process.exit(1); }
  const cases = makeCases(Number(process.argv[2] ?? 4));
  const outcomes: Outcome[] = [];
  for (const arm of ARMS) outcomes.push(...await runArm(arm, cases, new AnthropicModel(), () => AgentSQL.open('pglite'), process.argv[3]));
  console.log(report(outcomes));
}
