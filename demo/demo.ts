/**
 * AgentSQL Phase 1–2 demo. Runs entirely in one process on embedded PGlite with a scripted model.
 *   npx tsx demo/demo.ts           (or: npm run demo, or: agentsql demo)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { ExecutorCrash, McpToolAdapter, type McpServerConfig } from '../src/tools.js';
import { runEval, deployAgentVersion } from '../src/evals.js';
import { refundScripts, setupRefund, setupRefundEval, setupSkills, skillScripts } from '../examples/refund.js';
import { setupTriage, triageScripts } from '../examples/triage.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ts = import.meta.url.endsWith('.ts');
const serverFile = path.join(here, '..', 'examples', `payments-mcp-server.${ts ? 'ts' : 'js'}`);

const c = { b: (s: string) => `\x1b[1m${s}\x1b[0m`, g: (s: string) => `\x1b[32m${s}\x1b[0m`, y: (s: string) => `\x1b[33m${s}\x1b[0m`, r: (s: string) => `\x1b[31m${s}\x1b[0m`, d: (s: string) => `\x1b[2m${s}\x1b[0m` };
const h = (n: number, s: string) => console.log(`\n${c.b(`${n}. ${s}`)}`);
const usd = (v: unknown) => `$${Number(v).toFixed(4)}`;

function printSteps(run: any) {
  for (const s of run.steps) {
    if (s.kind === 'note') { console.log(c.d(`   · think   ${s.thought ?? ''}`)); continue; }
    const why = (s.policy_result ?? []).filter((p: any) => p.outcome !== 'pass').map((p: any) => `${p.policy}: ${p.message ?? p.outcome}`).join('; ');
    const color = s.status === 'committed' ? c.g : s.status === 'blocked' ? c.r : c.y;
    console.log(`   ${color(s.status.padEnd(17))} ${String(s.tool_name).padEnd(13)} ${c.d(JSON.stringify(s.args))}${why ? `  ${c.y(why)}` : ''}`);
  }
}
function summary(run: any) {
  return `${run.status === 'succeeded' ? c.g(run.status) : c.y(run.status)}  model calls ${run.model_calls}  cost ${usd(run.cost_usd)}  plan ${run.plan_source ?? '-'}  output ${JSON.stringify(run.output)}`;
}

export async function main() {
  const ledger = path.join(os.tmpdir(), `agentsql-demo-ledger-${Date.now()}.json`);
  const mcp: Record<string, McpServerConfig> = {
    payments: { command: process.execPath, args: ts ? ['--import', 'tsx', serverFile] : [serverFile], env: { PAYMENTS_LEDGER: ledger } },
  };
  const refunds = () => (fs.existsSync(ledger) ? JSON.parse(fs.readFileSync(ledger, 'utf8')) : []);
  const model = new ScriptedModel({ ...refundScripts(), ...triageScripts(), ...skillScripts() });

  console.log(c.b('AgentSQL demo') + c.d('  — embedded PGlite, scripted model (costs are estimates from a stub model)'));
  const client = await AgentSQL.open('pglite');
  await setupRefund(client);
  await setupTriage(client);
  await setupRefundEval(client);
  await setupSkills(client);
  const ex = new Executor({ db: client.db, id: 'executor-1', model, mcpServers: mcp });

  h(1, 'A refund agent defined in SQL runs end to end');
  const r1 = await client.run('refund_agent', 'Order A-1042 arrived broken');
  await ex.runUntilIdle();
  const run1 = await client.getRun(r1);
  printSteps(run1);
  console.log('   ' + summary(run1));
  console.log(c.d(`   fraud_check ran as a subagent run (${run1.children[0].slice(0, 8)}…); the refund went through the payments MCP server`));

  h(2, 'A similar request reuses the plan learned from run 1');
  const r2 = await client.run('refund_agent', 'Order A-1043 arrived broken');
  await ex.runUntilIdle();
  const run2 = await client.getRun(r2);
  printSteps(run2);
  console.log('   ' + summary(run2));
  console.log(`   ${c.b('Plan reuse:')} ${run1.model_calls} → ${run2.model_calls} model calls, ${usd(run1.cost_usd)} → ${usd(run2.cost_usd)}`);

  h(3, 'A refund over $500 pauses for approval (no executor holds the run while it waits)');
  const r3 = await client.run('refund_agent', 'Order A-2001 is damaged, please refund');
  await ex.runUntilIdle();
  console.log(`   status: ${c.y(await client.status(r3))}`);
  const [ap] = await client.pendingApprovals(r3);
  console.log(`   approval requested by ${c.b(ap.policy_name)}: ${ap.request.message} — ${JSON.stringify(ap.request.args)}`);
  await client.decideApproval(ap.approval_id, 'approve', 'Damage photos verified', 'finance-lead');
  console.log(`   ${c.g('approved')} by finance → run resumes`);
  await ex.runUntilIdle();
  console.log('   ' + summary(await client.getRun(r3)));

  h(4, 'An agent that skips the fraud check is blocked by policy, sees why, and recovers');
  const r4 = await client.run('hasty_refund_agent', 'Order A-1044 arrived broken', { memory: 'off' });
  await ex.runUntilIdle();
  const run4 = await client.getRun(r4);
  printSteps(run4);
  console.log('   ' + summary(run4));

  h(5, 'An executor crashes mid-refund; another resumes and the refund happens exactly once');
  await client.sql(`INSERT INTO orders VALUES ('A-3000', 'c1', 33.00, 'delivered')`);
  const real = new McpToolAdapter(mcp);
  let crashed = false;
  const crashy = new Executor({ db: client.db, id: 'executor-crashy', model, mcpServers: mcp,
    adapters: { mcp: { execute: async (t, a, x) => { await real.execute(t, a, x); crashed = true; throw new ExecutorCrash(); } } } });
  const r5 = await client.run('refund_agent', 'Order A-3000 arrived broken', { memory: 'off' });
  for (let i = 0; i < 50 && !crashed; i++) { await crashy.reap(); await crashy.tick(); }
  console.log(`   executor-crashy issued the refund, then ${c.r('died')} before recording it (step left "running")`);
  await client.sql(`UPDATE agentsql.runs SET lease_expires_at = now() - interval '1 second' WHERE run_id = $1`, [r5]);
  await ex.runUntilIdle();
  const run5 = await client.getRun(r5);
  const st = run5.steps.find((s: any) => s.tool_name === 'issue_refund');
  console.log(`   executor-1 reclaimed the run after the lease expired and retried with the same idempotency key (attempt ${st.attempt})`);
  console.log(`   payments ledger refunds for A-3000: ${c.b(String(refunds().filter((r: any) => r.order_id === 'A-3000').length))}  ·  run ${c.g(run5.status)}`);
  await real.close();

  h(6, 'Replay run 1 in stub mode: no side effects, same trajectory');
  const before = refunds().length;
  const rr = await client.replay(r1);
  await ex.runUntilIdle();
  const diff = await client.replayDiff(rr);
  console.log(`   same trajectory: ${diff.same_trajectory ? c.g('yes') : c.r('no')}  ·  new refunds: ${refunds().length - before}`);

  h(7, 'Shadow mode: a triage agent decides, but its write is only recorded');
  await client.sql(`INSERT INTO tickets (account_id, body) VALUES ('tiny', 'Our invoice was charged twice')`);
  const tid = (await client.sql(`SELECT max(id) AS id FROM tickets`)).rows[0].id;
  const r7 = await client.run('triage_agent', `Ticket ${tid}`, { sandbox: 'shadow' });
  await ex.runUntilIdle();
  const run7 = await client.getRun(r7);
  const t7 = (await client.sql(`SELECT status, queue FROM tickets WHERE id = $1`, [tid])).rows[0];
  console.log(`   agent output ${JSON.stringify(run7.output)}  ·  ticket in the database still ${c.b(t7.status)} (queue ${t7.queue})`);

  h(8, 'Policy tests and an eval gate protect changes');
  const pt = await client.testPolicies();
  console.log(`   policy tests: ${pt.tests} run, ${pt.passed ? c.g('all pass') : c.r(`${pt.failed} failed`)}`);
  try {
    await client.createPolicy({ name: 'refund_cap', target: { kind: 'tool', name: 'issue_refund' }, phase: 'before_tool', phase_tool: 'issue_refund', check: ':amount <= 1000 OR approval_granted()', on_fail: 'require_approval' });
  } catch (e: any) { console.log(`   loosening refund_cap to $1000: ${c.r('refused')} — ${String(e.message).split(':').slice(0, 2).join(':')}`); }
  const ev = await runEval(client, ex, 'refund_accuracy');
  console.log(`   eval refund_accuracy on v${ev.agent_version}: score ${ev.score} (threshold ${ev.threshold}) → ${ev.status === 'passed' ? c.g('passed') : c.r(ev.status)}  ${c.d(JSON.stringify(ev.scores_by_scorer))}`);
  const base = { name: 'refund_agent', model: 'scripted', instructions: 'v2', memory_scope: 'refund_memory', max_steps: 10, budget_usd: 0.5,
    output_schema: { type: 'object', properties: { decision: { type: 'string', enum: ['approve', 'deny', 'escalate'] }, reason: { type: 'string' }, amount: { type: 'number' } }, required: ['decision', 'reason'] },
    require_eval: { eval: 'refund_accuracy', threshold: 0.75 } };
  try {
    await deployAgentVersion(client, ex, { ...base, tools: ['get_order', 'fraud_check'] });
  } catch (e: any) { console.log(`   deploying a version without issue_refund: ${c.r('blocked by the eval gate')} (AS210); current version unchanged`); }

  h(9, 'Skills: know-how loaded on demand, unlocking tools and policies');
  await client.sql(`INSERT INTO orders VALUES ('A-4000', 'c1', 58.00, 'delivered')`);
  const r9 = await client.run('skilled_refund_agent', 'Order A-4000 arrived broken [eager]');
  await ex.runUntilIdle();
  const run9 = await client.getRun(r9);
  printSteps(run9);
  console.log('   ' + summary(run9));
  const planId = (await client.sql(`SELECT plan_id FROM memory.plans WHERE scope = 'refund_memory' ORDER BY uses DESC LIMIT 1`)).rows[0].plan_id;
  const dv = await client.draftSkillFromPlan(planId, 'learned-refund');
  const draft = await client.getSkill('learned-refund', dv);
  console.log(`   learned skill drafted from memory plan: ${c.b('learned-refund')} (${draft.status}) — "${draft.description.slice(0, 90)}…"`);

  h(10, 'Everything is queryable');
  const audit = await client.sql(`
    SELECT a.policy_name, a.status, a.decided_by, a.decision_reason, s.args
    FROM agentsql.approvals a JOIN agentsql.steps s USING (step_id) ORDER BY a.created_at`);
  console.log(c.d('   -- who approved what, and what the agent proposed'));
  for (const row of audit.rows) console.log(`   ${row.policy_name}  ${row.status}  by ${row.decided_by ?? '-'}  "${row.decision_reason ?? ''}"  ${JSON.stringify(row.args)}`);
  const ns = await client.sql(`
    SELECT coalesce(plan_source, 'memory off') AS plan_source, count(*) AS runs,
           round(avg(cost_usd) FILTER (WHERE status = 'succeeded'), 4) AS cost_per_success
    FROM agentsql.runs WHERE agent_name = 'refund_agent' AND parent_run_id IS NULL AND sandbox_mode = 'live'
    GROUP BY 1 ORDER BY 1`);
  console.log(c.d('   -- north star: cost per successful run by plan source'));
  for (const row of ns.rows) console.log(`   ${row.plan_source.padEnd(10)} runs ${row.runs}  cost/success $${row.cost_per_success}`);

  await ex.stop(); await crashy.stop();
  await client.close();
  console.log(`\n${c.g('Done.')} Payments ledger: ${ledger}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
}
