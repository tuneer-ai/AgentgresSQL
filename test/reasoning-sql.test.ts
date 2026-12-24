// The design's example in native SQL, through agentsql-proxy's translation; and what a scope reasons with, exported with
// an agent and imported somewhere else. The first needs the built proxy (AGENTSQL_PROXY_BIN) and is skipped without it.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportBundle, importBundle } from '../src/bundles.js';
import type { AgentSQL } from '../src/client.js';
import { nativeSql } from '../src/native-sql.js';
import { exportReasoning } from '../src/reasoning.js';
import { bundleToSql } from '../src/sql-export.js';
import { openTestDb } from './helpers.js';

const bin = process.env.AGENTSQL_PROXY_BIN ?? new URL('../proxy/target/release/agentsql-proxy', import.meta.url).pathname;
const translate = (sql: string) => execFileSync(bin, ['translate', sql], { encoding: 'utf8' }).trim();
const design = fs.readFileSync(new URL('../docs/design/21-neurosymbolic-reasoning.md', import.meta.url), 'utf8');

let c: AgentSQL;
const tenant = (t: string) => c.sql(`SELECT set_config('agentsql.tenant_id', $1, false)`, [t]);
beforeAll(async () => {
  c = await openTestDb(); await c.createModel('m', 'scripted');
}, 120000);
afterAll(async () => { await c?.close(); });

async function setup() {
  const tool = (name: string, param: string, o: any = {}) => c.createTool({ name, kind: 'function', description: name, params: [{ name: param, type: 'string' }], target: { command: 'true' }, ...o } as any);
  await tool('get_service', 'name'); await tool('check_health', 'name'); await tool('deploy_service', 'service', { side_effect: 'write' });
}

describe.skipIf(!fs.existsSync(bin))('native SQL', () => {
  it("every statement in the design doc runs, and gives the doc's answer", async () => {
    await setup(); await c.createMemoryScope('ops');
    const example = /## 2\. Example[\s\S]*?```sql\n([\s\S]*?)```/.exec(design)![1];
    const mappings = /### Facts from tools[\s\S]*?```sql\n([\s\S]*?)```/.exec(design)![1];
    for (const s of `${example}\n${mappings}`.split(/;\n/).map((x) => x.trim()).filter(Boolean)) await c.sql(translate(s));
    for (const s of ["REMEMBER 'checkout' depends_on = 'payments' IN ops", "REMEMBER 'payments' depends_on = 'ledger' IN ops", "REMEMBER 'ledger' status = 'down' IN ops"]) await c.sql(translate(s));
    const [p] = (await c.sql(translate("PROVE at_risk('checkout') IN ops"))).rows as any[];
    expect(p.verdict).toBe('proven');
    expect(p.proof.split('\n').map((l: string) => l.replace(/  verified.*/, ''))).toEqual(['at_risk(checkout)', '  needs(checkout, ledger)', '    needs(checkout, payments)',
      '      depends_on(checkout, payments)', '    depends_on(payments, ledger)', '  status(ledger, down)']);
    expect((await c.sql(translate(`SHOW PROOF '${p.proof_id}'`))).rows[0]).toMatchObject({ claim: 'at_risk(checkout)', used_for: 'prove' });
    for (const s of ['SHOW PREDICATES IN ops', 'SHOW INFERENCE RULES IN ops', 'SHOW FACT MAPPINGS IN ops', 'SHOW RULE PROBLEMS IN ops', 'TEST INFERENCE RULES IN ops']) await c.sql(translate(s));
    const [f] = (await c.sql(translate("SHOW FACTS ABOUT 'ledger' status IN ops"))).rows as any[];
    expect(f.trust).toBe('verified');
    await c.sql(translate(`CONFIRM FACT '${f.fact_id}'`)); await c.sql(translate(`FORGET FACT '${f.fact_id}'`));
    expect((await c.sql(translate("PROVE at_risk('checkout') IN ops"))).rows[0].verdict).toBe('unknown');
  });
  it('every example in the user docs runs, in order', async () => {
    const page = fs.readFileSync(new URL('../docs/features/reasoning.md', import.meta.url), 'utf8');
    const reference = /### Predicates, rules and proofs[\s\S]*?(?=\n### )/.exec(fs.readFileSync(new URL('../docs/native-sql.md', import.meta.url), 'utf8'))![0];
    const statements = (md: string) => [...md.matchAll(/```sql\n([\s\S]*?)```/g)].filter((m) => !m[1].includes('…'))
      .flatMap((m) => m[1].replace(/--.*$/gm, '').split(/;\s*\n/)).map((x) => x.trim().replace(/;$/, '')).filter(Boolean);
    const rows = async (s: string) => (await c.sql(translate(s))).rows as any[];
    for (const [name, md] of [['page', page], ['reference', reference]]) {
      await tenant(`docs_${name}`); await setup(); await c.createMemoryScope('ops');
      const suggest = (rule: string, text: string) => c.sql(`SELECT memory.propose_rule($1, 'ops', $2, $3, 'x', NULL)`, [`docs_${name}`, rule, text]);
      if (name === 'page') for (const [p, object] of [['lifecycle', 'text'], ['serves', 'service']]) await c.createPredicate('ops', p, { subject: 'service', object });
      for (const s of statements(md)) {
        if (/^(APPROVE|SHOW INFERENCE)/.test(s) && !(await c.sql(`SELECT 1 FROM memory.rules WHERE tenant_id = $1 AND name = 'down_is_risk'`, [`docs_${name}`])).rows.length) {
          await suggest('down_is_risk', "at_risk(X) :- status(X, 'down')"); await suggest('all_gold', 'at_risk(X) :- depends_on(X, Y)');
        }
        if (/PROVE at_risk/.test(s)) for (const [a, p, b] of [['checkout', 'depends_on', 'payments'], ['payments', 'depends_on', 'ledger'], ['ledger', 'status', 'down']]) await rows(`REMEMBER '${a}' ${p} = '${b}' IN ops`);
        const id = /^(SHOW PROOF|CONFIRM FACT|FORGET FACT)/.exec(s)?.[1];
        if (id) continue;   // the id is an example
        const out = await rows(s).catch((e) => { throw new Error(`${name}: ${s}\n${e.message}`); });
        if (/PROVE at_risk/.test(s) && name === 'page') expect(page.replace(/\d{4}-\d\d-\d\d \d\d:\d\d/g, 'then')).toContain(out[0].proof.replace(/\d{4}-\d\d-\d\d \d\d:\d\d/g, 'then'));
      }
    }
    await tenant('');
  });
  it('the statements shown for a definition do what the client does', async () => {
    const before = await exportReasoning(c, 'ops');
    await tenant('native'); await setup(); await c.createMemoryScope('ops');
    for (const { name, ...d } of before!.predicates) await c.sql(translate(nativeSql.predicate('ops', name, d)));
    for (const x of before!.rules) await c.sql(translate(nativeSql.rule('ops', x.name, x.rule)));
    for (const m of before!.mappings) await c.sql(translate(nativeSql.mapTool('ops', m.tool, m.subject, m.fields)));
    await c.sql(translate(nativeSql.ruleTest('ops', 'can_deploy', "service('a'), health_checked('a')", "deployable('a')")));
    const after = await exportReasoning(c, 'ops');
    expect({ ...after, rule_tests: [] }).toEqual(before); expect(after!.rule_tests).toHaveLength(1);
    await tenant('');
  });
});

describe('with an agent', () => {
  it('its scope\'s predicates, rules, tests and mappings, and the policies that ask them, go along', async () => {
    await tenant('from'); await c.createModel('m', 'scripted'); await setup(); await c.createMemoryScope('ops');
    await c.createPredicate('ops', 'service', { subject: 'service' });
    await c.createPredicate('ops', 'checked', { subject: 'service', fresh_for: '1 hour', description: "Someone's looked" });
    await c.createPredicate('ops', 'bad', { subject: 'service', closed_when: 'checked' });
    await c.createPredicate('ops', 'ok', { subject: 'service', also_called: ['is fine'] });
    await c.createPredicate('ops', 'owns', { subject: 'team', object: 'service', many: true });
    await c.createPredicate('ops', 'a_owned_by', { inverse_of: 'owns' });
    await c.createRule('ops', 'fine', 'ok(X) :- service(X), not bad(X)');
    await c.addRuleTest('ops', 'fine', "service('a'), checked('a')", "ok('a')");
    await c.mapTool('ops', 'check_health', ':name', [{ predicate: 'checked', value: true }]);
    await c.createAgent({ name: 'shipper', model: 'm', instructions: 'x', tools: ['check_health', 'deploy_service'], memory_scope: 'ops' } as any);
    await c.createPolicy({ name: 'safe', target: { kind: 'tool', name: 'deploy_service' }, phase: 'before_tool', check: `proven('ok', :service)`, rule_scope: 'ops' });
    await c.createPolicyTest('safe', { args: { service: 'a' }, facts: "service('a'), checked('a')" }, 'pass');
    const b = await exportBundle(c, ['shipper']);
    expect(b.reasoning).toHaveLength(1);
    const state = async () => ({ r: await exportReasoning(c, 'ops'), p: (await c.sql(`SELECT check_sql, rule_scope FROM agentsql.policies WHERE tenant_id = agentsql.tenant() AND is_current`)).rows, t: await c.testPolicies() });
    const want = await state();
    await tenant('to'); await importBundle(c, b);
    expect(await state()).toEqual(want);
    await importBundle(c, b);   // again: nothing new to say
    expect((await c.sql(`SELECT max(version)::int AS v FROM memory.rules WHERE tenant_id = agentsql.tenant()`)).rows[0].v).toBe(1);
    await tenant('script'); await c.db.exec(bundleToSql(b));
    expect(await state()).toEqual(want);
    await tenant('');
  });
  it('a bundle without reasoning is what it was', async () => {
    await tenant('from'); await c.createAgent({ name: 'plain', model: 'm', instructions: 'x' });
    expect(await exportBundle(c, ['plain'])).not.toHaveProperty('reasoning');
    await tenant('');
  });
});
