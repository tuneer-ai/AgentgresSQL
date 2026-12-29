// What follows from facts (docs/design/21-neurosymbolic-reasoning.md): declared predicates, trust, freshness and names;
// rules, their proofs and what is missing; and that derivation agrees with a plain reference evaluator.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentSQL } from '../src/client.js';
import { openTestDb } from './helpers.js';
import { deployScope, reasoning, type Reasoning } from './reasoning-helpers.js';

let c: AgentSQL; let run: string;
beforeAll(async () => {
  c = await openTestDb();
  await c.createModel('scripted', 'scripted');
  await c.createAgent({ name: 'a', model: 'scripted', instructions: 'x' });
  run = await c.run('a', 'hello');   // a run to attribute an agent's facts to
}, 120000);
afterAll(async () => { await c?.close(); });
const fresh = async (scope: string): Promise<Reasoning> => { await c.sql(`SELECT memory.create_scope($1)`, [scope]); return reasoning(c, scope); };
const verdict = async (r: Reasoning, p: string, s: string, o?: string) => (await r.prove(p, s, o))[0].verdict;

describe('vocabulary', () => {
  it('MANY keeps every value, a single value replaces, and names are normalized', async () => {
    const r = await fresh('v1');
    await r.predicate('depends_on', { subject: 'service', object: 'service', many: true, also_called: ['relies on'] });
    await r.predicate('owner', { subject: 'service', object: 'team' });
    await r.fact('Checkout', 'depends on', 'Payments'); await r.fact('checkout', 'relies on', 'Cart'); await r.fact('checkout', 'depends_on', 'payments');
    expect((await r.prove('depends_on', 'Checkout')).map((x) => x.claim)).toEqual(['depends_on(checkout, cart)', 'depends_on(checkout, payments)']);
    await r.fact('checkout', 'owner', 'Web'); await r.fact('checkout', 'owner', 'Platform');
    expect((await r.prove('owner', 'checkout')).map((x) => x.claim)).toEqual(['owner(checkout, platform)']);
  });
  it('an inverse is stored one way and asked either way', async () => {
    const r = await fresh('v2');
    await r.predicate('owns', { subject: 'team', object: 'service', many: true });
    await r.predicate('owned_by', { inverse_of: 'owns' });
    await r.fact('ledger', 'owned by', 'Payments');
    expect((await r.prove('owns', 'payments'))[0].claim).toBe('owns(payments, ledger)');
    expect((await r.prove('owned_by', 'ledger', 'payments'))[0].verdict).toBe('proven');
  });
  it('values are checked, and undeclared predicates stay as they were', async () => {
    const r = await deployScope(c, 'v3');
    await expect(r.fact('ledger', 'status', 'sideways')).rejects.toThrow(/status is one of up, down, not "sideways"/);
    await r.fact('ledger', 'status', 'DOWN');
    expect((await r.prove('status', 'ledger'))[0].claim).toBe('status(ledger, down)');
    await r.fact('ledger', 'motto', 'balance'); await r.fact('ledger', 'motto', 'in balance');
    expect((await r.rows(`SELECT object #>> '{}' AS v, rule_pred FROM memory.facts WHERE scope = 'v3' AND predicate = 'motto' AND valid_to IS NULL`))).toEqual([{ v: 'in balance', rule_pred: null }]);
    await expect(r.prove('motto', 'ledger')).rejects.toThrow(/motto isn't a declared predicate of v3. It has: at_risk/);
  });
  it('facts from before a declaration become usable, as inferred', async () => {
    const r = await fresh('v4');
    await r.rows(`INSERT INTO memory.facts (scope, subject, predicate, object) VALUES ('v4', 'Ledger', 'located in', '"Oslo"')`);   // as migrated: no trust recorded
    await r.predicate('located_in', { subject: 'service', object: 'city' });
    expect((await r.prove('located_in', 'ledger'))[0]).toMatchObject({ verdict: 'supported', trust: 'inferred' });
  });
  it('refuses declarations that make no sense, or would break a rule', async () => {
    const r = await deployScope(c, 'v5');
    await expect(r.predicate('contradiction', { subject: 'service' })).rejects.toThrow(/reserved/);
    await expect(r.predicate('x', { subject: 'text' })).rejects.toThrow(/kind of thing/);
    await expect(r.predicate('x', { subject: 'service', many: true })).rejects.toThrow(/yes or no/);
    await expect(r.predicate('x', { subject: 'service', also_called: ['needs'] })).rejects.toThrow(/already means needs/);
    await expect(r.predicate('x', { subject: 'service', closed_when: 'status' })).rejects.toThrow(/CLOSED WHEN takes/);
    await expect(r.predicate('at_risk', { subject: 'service' })).rejects.toThrow(/would break rule can_deploy/);
    await expect(r.rows(`SELECT memory.drop_predicate('v5', 'needs')`)).rejects.toThrow(/needs is used by rule/);
  });
});

describe('trust and freshness', () => {
  it("an agent's word is inferred, and can't replace what is verified", async () => {
    const r = await deployScope(c, 't1');
    await r.fact('ledger', 'status', 'down');
    await r.fact('ledger', 'status', 'up', { run });
    expect((await r.prove('status', 'ledger'))[0].claim).toBe('status(ledger, down)');
    expect((await r.problems()).find((p) => p.kind === 'value kept out')?.detail).toBe('inferred "up" was not saved over "down", which is verified');
    await r.fact('ledger', 'status', 'up');   // a person says so: the clash is settled
    expect((await r.problems()).filter((p) => p.kind === 'value kept out')).toEqual([]);
  });
  it('a conclusion is as trusted as its weakest premise, by its best proof', async () => {
    const r = await deployScope(c, 't2');
    await r.fact('a', 'depends_on', 'b', { run }); await r.fact('b', 'status', 'down');
    expect((await r.prove('at_risk', 'a'))[0]).toMatchObject({ verdict: 'supported', trust: 'inferred' });
    await r.fact('a', 'depends_on', 'm'); await r.fact('m', 'depends_on', 'b');   // longer, and all verified
    expect((await r.prove('at_risk', 'a'))[0]).toMatchObject({ verdict: 'proven', trust: 'verified' });
  });
  it('CONFIRM FACT verifies, FORGET FACT ends it', async () => {
    const r = await deployScope(c, 't3');
    const id = await r.fact('a', 'service', true, { run });
    expect(await verdict(r, 'service', 'a')).toBe('supported');
    await r.rows(`SELECT memory.confirm_fact($1)`, [id]);
    expect(await verdict(r, 'service', 'a')).toBe('proven');
    await r.rows(`SELECT memory.retract_fact($1)`, [id]);
    expect(await verdict(r, 'service', 'a')).toBe('unknown');
  });
  it('a fact out of date blocks, and no longer proves; seen again, it is fresh again', async () => {
    const r = await deployScope(c, 't4');
    await r.fact('a', 'service'); await r.fact('a', 'depends_on', 'b'); await r.fact('a', 'health_checked'); await r.fact('b', 'status', 'up');
    expect(await verdict(r, 'deployable', 'a')).toBe('proven');
    const age = (p: string) => r.rows(`UPDATE memory.facts SET observed_at = observed_at - interval '10 minutes' WHERE scope = 't4' AND rule_pred = $1 AND valid_to IS NULL`, [p]);
    await age('health_checked');
    expect((await r.prove('deployable', 'a'))[0]).toMatchObject({ verdict: 'unknown', missing: expect.stringMatching(/^health_checked\(a\) is out of date \(last seen \d{4}/) });
    await r.fact('a', 'health_checked');
    expect(await verdict(r, 'deployable', 'a')).toBe('proven');
    await r.fact('b', 'status', 'down'); await age('status');   // nobody has looked since: still at risk, though no longer proven
    expect(await verdict(r, 'deployable', 'a')).toBe('unknown');
    expect((await r.prove('at_risk', 'a'))[0]).toMatchObject({ verdict: 'unknown', trust: 'expired' });
  });
  it('goes out of date by itself, with nothing written in between', async () => {
    const r = await fresh('t5');
    await r.predicate('seen', { subject: 'service', fresh_for: '300 milliseconds' });
    await r.fact('a', 'seen');
    expect(await verdict(r, 'seen', 'a')).toBe('proven');
    await new Promise((f) => setTimeout(f, 400));
    expect(await verdict(r, 'seen', 'a')).toBe('unknown');
  });
});

describe('names', () => {
  it('keeps apart what search treats as one, until a person says they are one', async () => {
    const r = await fresh('n1');
    await r.predicate('compiler', { subject: 'language', object: 'text' });
    await r.fact('C', 'compiler', 'gcc'); await r.fact('C++', 'compiler', 'g++');
    expect((await r.prove('compiler', 'c'))[0].claim).toBe('compiler(c, gcc)');
    const d = await deployScope(c, 'n2');
    await d.fact('billing-service', 'status', 'down'); await d.fact('a', 'depends_on', 'Billing Service');
    expect(await verdict(d, 'at_risk', 'a')).toBe('unknown');
    expect((await d.problems()).find((p) => p.kind === 'names may be one thing')?.about).toBe('billing service, billing-service');
    await d.rows(`SELECT memory.alias_entity('billing-service', 'Billing Service', 'n2')`);
    expect(await verdict(d, 'at_risk', 'a')).toBe('proven');
    await d.rows(`SELECT memory.unalias_entity('billing-service', 'Billing Service', 'n2')`);
    expect(await verdict(d, 'at_risk', 'a')).toBe('unknown');
  });
  it('an alias made without the scope, or by a model, changes no proof', async () => {
    const d = await deployScope(c, 'n3');
    await d.fact('ledger db', 'status', 'down'); await d.fact('a', 'depends_on', 'ledger');
    await d.rows(`SELECT memory.alias_entity('ledger', 'ledger db')`);
    expect(await verdict(d, 'at_risk', 'a')).toBe('unknown');
  });
});

describe('rules', () => {
  it('says what is wrong with a rule, and what to change', async () => {
    const r = await deployScope(c, 'r1');
    await r.predicate('replicas', { subject: 'service', object: 'numeric' });
    await r.predicate('owner', { subject: 'service', object: 'team' });
    const bad: [string, RegExp][] = [
      ['at_risk(X)', /a rule is written conclusion/],
      ['at_risk(X) :- needs(X, Y', /expected "\)" at the end/],
      ['at_risk(X) :- needs(X, y)', /a variable \(starting with a capital\) or a value/],
      ['at_risk(X) :- needs(X, Y) status(Y, \'down\')', /expected "," at "status/],
      ['at_risk(X) :- broken(X)', /broken isn't a declared predicate/],
      ['at_risk(X) :- status(X)', /status relates two things/],
      ['at_risk(X) :- service(X, Y)', /service is yes or no/],
      ["at_risk(X) :- status(X, 'dwon')", /status is one of up, down/],
      ['at_risk(X) :- service(X), owner(X, Y), needs(Y, Z)', /Y can't be both a team and a service/],
      ['needs(X, Y) :- service(X)', /Y isn't in any premise/],
      ['deployable(X) :- service(Y), not at_risk(X)', /X isn't in any premise/],
      ['at_risk(X) :- service(X), needs(Y, Z)', /share a variable/],
      ['at_risk(X) :- service(X), not service(X)', /CLOSED WHEN/],
      ["at_risk(X) :- replicas(X, N), N < 'two'", /"two" isn't a number/],
      ['at_risk(X) :- owner(X, T), T < 5', /< compares numbers/],
      ['at_risk(X) :- not at_risk(X)', /needs at least one premise/],
      ['contradiction(X) :- service(X), not at_risk(X)', /can't rest on not/],
      ['at_risk(X) :- contradiction(X)', /a conclusion, not a premise/],
      ['at_risk(X) :- service(X), needs(X, A), needs(X, B), needs(X, C), needs(X, D), needs(X, E), needs(X, F)', /at most 6/],
      ["at_risk('a'); DROP TABLE memory.facts :- service('a')", /MEM310/],
    ];
    for (const [text, why] of bad) await expect(r.rule('bad', text), text).rejects.toThrow(why);
  });
  it('refuses not over something that rests on not, however far down', async () => {
    const r = await deployScope(c, 'r2');
    await r.predicate('held', { subject: 'service' });
    await r.predicate('cleared', { subject: 'service', closed_when: 'health_checked' });
    await r.rule('cleared', 'cleared(X) :- deployable(X)');
    await expect(r.rule('held', 'held(X) :- service(X), not cleared(X)')).rejects.toThrow(/cleared already rests on a not/);
    await expect(r.rule('clash', 'contradiction(X) :- cleared(X), status(X, \'down\')')).rejects.toThrow(/can't rest on not/);
  });
  it('compares numbers as numbers and names as names, and joins on shared variables', async () => {
    const r = await deployScope(c, 'r3');
    await r.predicate('replicas', { subject: 'service', object: 'numeric' });
    await r.predicate('sibling', { subject: 'service', object: 'service', many: true });
    await r.rule('few', 'at_risk(X) :- replicas(X, N), N < 10');
    await r.rule('sibling', "sibling(X, Y) :- depends_on(X, Z), depends_on(Y, Z), X <> Y, X <> 'Legacy'");
    await r.fact('a', 'replicas', 9); await r.fact('b', 'replicas', 10.0); await r.fact('b', 'replicas', '10'); await r.fact('c', 'replicas', 100);
    expect(await Promise.all(['a', 'b', 'c'].map((s) => verdict(r, 'at_risk', s)))).toEqual(['proven', 'unknown', 'unknown']);
    for (const s of ['a', 'b', 'legacy']) await r.fact(s, 'depends_on', 'z');
    expect((await r.prove('sibling', 'a')).map((x) => x.claim)).toEqual(['sibling(a, b)', 'sibling(a, legacy)']);
    expect((await r.prove('sibling', 'legacy'))[0].verdict).toBe('unknown');
  });
  it('survives cycles, and follows changes', async () => {
    const r = await deployScope(c, 'r4');
    for (const [a, b] of [['a', 'b'], ['b', 'c'], ['c', 'a']]) await r.fact(a, 'depends_on', b);
    await r.fact('c', 'status', 'down');
    expect(await Promise.all(['a', 'b', 'c'].map((s) => verdict(r, 'at_risk', s)))).toEqual(['proven', 'proven', 'proven']);
    await r.fact('c', 'status', 'up');
    expect(await verdict(r, 'at_risk', 'a')).toBe('unknown');
  });
  it('says which premise is missing, and which tool reports it', async () => {
    const r = await deployScope(c, 'r5');
    await c.createTool({ name: 'check_health', kind: 'sql', description: 'x', params: [{ name: 'name', type: 'string' }], body: 'SELECT 1 AS status' });
    await r.rows(`SELECT memory.map_tool('r5', 'check_health', ':name', '[{"predicate": "health_checked", "value": true}]')`);
    await r.fact('a', 'service');
    expect((await r.prove('deployable', 'a'))[0].missing).toBe('nothing says health_checked(a) (check_health reports it)');
    await r.fact('a', 'health_checked', true, { run });
    expect((await r.prove('deployable', 'a'))[0]).toMatchObject({ verdict: 'supported', missing: 'health_checked(a) is only inferred (check_health reports it)' });
    await r.fact('a', 'health_checked'); await r.fact('a', 'depends_on', 'b'); await r.fact('b', 'status', 'down');
    expect((await r.prove('deployable', 'a'))[0].missing).toBe('rule can_deploy: at_risk(a) holds');
  });
  it('a contradiction stops everything about its subject from being proven, and nothing else', async () => {
    const r = await deployScope(c, 'r6');
    await r.predicate('retired', { subject: 'service' });
    await r.rule('retired_not_live', "contradiction(X) :- retired(X), status(X, 'up')");
    for (const s of ['a', 'b']) { await r.fact(s, 'service'); await r.fact(s, 'health_checked'); await r.fact(s, 'status', 'up'); }
    await r.fact('a', 'retired', true, { run });   // only the agent's word: enough to block
    expect((await r.prove('deployable', 'a'))[0]).toMatchObject({ verdict: 'contradicted', proof: expect.stringContaining('by rule retired_not_live') });
    expect(await verdict(r, 'deployable', 'b')).toBe('proven');
    expect((await r.problems()).filter((p) => p.kind === 'contradiction').map((p) => p.about)).toEqual(['a']);
  });
  it('two values where there can be one are a contradiction, stored or derived', async () => {
    const r = await fresh('r7');
    await r.predicate('tier', { subject: 'service', object: 'text' });
    await r.predicate('pci', { subject: 'service' });
    await r.rule('pci_is_gold', "tier(X, 'gold') :- pci(X)");
    await r.fact('a', 'pci'); await r.fact('a', 'tier', 'silver');
    expect((await r.prove('tier', 'a', 'gold'))[0]).toMatchObject({ verdict: 'contradicted', proof: expect.stringContaining('two values where there can be one') });
    expect(await verdict(r, 'pci', 'a')).toBe('contradicted');
  });
  it("a person's own facts reach only their own conclusions", async () => {
    const r = await deployScope(c, 'r8');
    const me = (await r.rows(`SELECT agentsql.principal() AS p`))[0].p;
    await r.fact('a', 'service'); await r.fact('a', 'health_checked'); await r.fact('a', 'depends_on', 'b');
    await r.fact('b', 'status', 'down', { owner: me });
    expect(await verdict(r, 'at_risk', 'a')).toBe('proven');
    await c.sql(`SET agentsql.principal TO 'bob'`);
    try {
      expect(await verdict(r, 'at_risk', 'a')).toBe('unknown');
      expect(await verdict(r, 'deployable', 'a')).toBe('proven');   // my private fact doesn't show through a not
    } finally { await c.sql(`RESET agentsql.principal`); }
  });
  it('stops rules that conclude too much, and then proves nothing', async () => {
    await c.sql(`SELECT memory.create_scope('r9', '{"max_derived": 20}')`);
    const r = reasoning(c, 'r9');
    await r.predicate('peer', { subject: 'node', object: 'node', many: true });
    await r.predicate('linked', { subject: 'node', object: 'node', many: true });
    await r.rule('peers', 'linked(X, Y) :- peer(X, Z), peer(Y, Z)');
    for (let i = 0; i < 6; i++) await r.fact(`n${i}`, 'peer', 'hub');
    await expect(r.prove('peer', 'n1')).rejects.toThrow(/the rules of r9 can't be run: rule peers concludes too much/);
    expect((await r.problems())[0]).toMatchObject({ kind: "rules can't run" });
    await r.rows(`SELECT memory.create_scope('r9', '{"max_derived": 1000}')`); await r.fact('n9', 'peer', 'hub');
    expect((await r.prove('linked', 'n1')).length).toBe(7);
  });
  it('tests must pass before a new version of a rule is active', async () => {
    const r = await deployScope(c, 'r10');
    await r.rows(`SELECT memory.add_rule_test('r10', 'risk_from_dependency', $1, $2)`, ["depends_on('a', 'b'), status('b', 'down'), service('c')", "at_risk('a'), not at_risk('c')"]);
    expect(await r.rows(`SELECT rule, passed FROM memory.test_rules('r10')`)).toEqual([{ rule: 'risk_from_dependency', passed: true }]);
    await expect(r.rule('risk_from_dependency', "at_risk(X) :- status(X, 'down')")).rejects.toThrow(/fails a test of rule risk_from_dependency .*: at_risk\(a\) doesn't follow/);
    await expect(r.rule('needs_direct', 'needs(X, Y) :- depends_on(Y, X)')).rejects.toThrow(/fails a test of rule risk_from_dependency/);
    expect(await r.rule('risk_from_dependency', "at_risk(X) :- needs(X, Y), status(Y, 'down'), X <> Y")).toBe(2);
    await expect(r.rows(`SELECT memory.add_rule_test('r10', 'can_deploy', 'status(X, ''down'')', 'at_risk(''a'')')`)).rejects.toThrow(/the facts of a test are like/);
    // a test that fails now would block every later change, so it isn't added
    await expect(r.rows(`SELECT memory.add_rule_test('r10', 'can_deploy', 'service(''z'')', 'deployable(''z'')')`)).rejects.toThrow(/MEM313: the test fails with the rules as they are: deployable\(z\) doesn't follow/);
    await r.rows(`SELECT memory.add_rule_test('r10', 'needs_direct', $1, $2)`, ["depends_on('a', 'b')", "needs('a', 'b')"]);
    await r.rows(`SELECT memory.drop_rule_test('r10', 'needs_direct', $1, $2)`, ["depends_on('a', 'b')", "needs('a', 'b')"]);
    await expect(r.rows(`SELECT memory.drop_rule_test('r10', 'needs_direct', $1, $2)`, ["depends_on('a', 'b')", "needs('a', 'b')"])).rejects.toThrow(/MEM302.*no such test/);
    expect(await r.rows(`SELECT rule FROM memory.test_rules('r10')`)).toEqual([{ rule: 'risk_from_dependency' }]);
    await r.rows(`SELECT memory.drop_rule('r10', 'risk_from_dependency')`);
    expect(await r.rows(`SELECT * FROM memory.test_rules('r10')`)).toEqual([]);
  });
});

describe('proofs', () => {
  it('a kept proof stays as it was, and forgetting a run takes its facts out', async () => {
    const r = await deployScope(c, 'p1');
    await r.fact('a', 'depends_on', 'secret-project', { run }); await r.fact('secret-project', 'status', 'down');
    const p = (await r.prove('at_risk', 'a'))[0];
    await r.fact('secret-project', 'status', 'up');
    const show = async () => (await r.rows(`SELECT * FROM memory.show_proof($1)`, [p.proof_id]))[0];
    expect((await show()).proof).toBe(p.proof);
    await c.sql(`SELECT memory.forget_run($1)`, [run]);
    const after = await show();
    expect(after.claim).toBe('at_risk((forgotten), (forgotten))');
    expect(after.proof).not.toMatch(/depends_on|at_risk\(a\)|needs/);
    expect(after.proof).toContain('status(secret-project, down)');   // from someone else's statement: not this run's to forget
    expect(await verdict(r, 'at_risk', 'a')).toBe('unknown');
  });
});

// ---------------------------------------------------------------- against a reference

type Atom = { p: string; s: string; o: string };
type Lit = { p: string; s: string; o: string; not?: boolean } | { op: '<>'; l: string; r: string };
interface RefRule { head: Lit; body: Lit[] }
type Best = [number, string[]];
const key = (a: Atom) => `${a.p}(${a.s},${a.o})`;
const isVar = (t: string) => /^[A-Z]/.test(t);

/** The obvious way: try every combination of facts for every rule until nothing changes. */
function reference(facts: Map<string, { atom: Atom; trust: number }>, rules: RefRule[], witness: Record<string, string>) {
  const known = new Map([...facts].map(([k, v]) => [k, { ...v }]));
  const negs = new Set<string>();
  for (let grew = true; grew;) {
    grew = false;
    for (const r of rules) { const h = (r.head as any).p; if (!negs.has(h) && r.body.some((b: any) => b.not || negs.has(b.p))) { negs.add(h); grew = true; } }
  }
  for (const layer of [rules.filter((r) => !negs.has((r.head as any).p)), rules.filter((r) => negs.has((r.head as any).p))]) {
    for (let changed = true; changed;) {
      changed = false;
      for (const r of layer) {
        const pos = r.body.filter((b: any) => b.p && !b.not) as Atom[];
        for (const n of r.body.filter((b: any) => b.not) as Atom[]) pos.push({ p: witness[n.p], s: n.s, o: 'true' });
        const walk = (i: number, b: Record<string, string>, t: number): void => {
          const val = (x: string) => (isVar(x) ? b[x] : x);
          if (i === pos.length) {
            for (const l of r.body as any[]) {
              if (l.op && val(l.l) === val(l.r)) return;
              if (l.not && known.has(key({ p: l.p, s: val(l.s), o: val(l.o) }))) return;
            }
            const h = r.head as Atom; const a = { p: h.p, s: val(h.s), o: val(h.o) }; const was = known.get(key(a));
            if (!was || was.trust < t) { known.set(key(a), { atom: a, trust: t }); changed = true; }
            return;
          }
          for (const f of [...known.values()]) {
            if (f.atom.p !== pos[i].p) continue;
            const nb = { ...b }; let ok = true;
            for (const [x, v] of [[pos[i].s, f.atom.s], [pos[i].o, f.atom.o]]) {
              if (!isVar(x)) ok &&= x === v; else if (nb[x] === undefined) nb[x] = v; else ok &&= nb[x] === v;
            }
            if (ok) walk(i + 1, nb, Math.min(t, f.trust));
          }
        };
        walk(0, {}, 3);
      }
    }
  }
  return known;
}

describe('against a reference evaluator', () => {
  it('derives the same conclusions with the same trust from random rules and facts, by proofs that end in facts', async () => {
    let seed = 11;
    const rnd = (n: number) => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) % n; };
    const pick = <T,>(xs: T[]) => xs[rnd(xs.length)];
    const r = await fresh('ref');
    for (const p of ['e', 'f', 'g', 'h']) await r.predicate(p, { subject: 'n', object: 'n', many: true });
    for (const p of ['w', 'u']) await r.predicate(p, { subject: 'n' });
    for (const p of ['q', 'k']) await r.predicate(p, { subject: 'n', closed_when: 'w' });
    const binary = ['e', 'f', 'g', 'h']; const unary = ['w', 'u', 'q', 'k'];
    let ran = 0; let conclusions = 0; let withNot = 0;
    for (let trial = 0; trial < 1000; trial++) {
      const rules: RefRule[] = [];
      for (let i = 0, n = 2 + rnd(4); i < n; i++) {
        const vars = ['X', 'Y', 'Z']; const body: Lit[] = [];
        for (let j = 0, m = 1 + rnd(3); j < m; j++) {
          body.push(rnd(5) ? { p: pick(binary), s: pick(vars), o: rnd(15) ? pick(vars) : `n${rnd(5)}` } : { p: pick(unary), s: pick(vars), o: 'true' });
        }
        const bound = body.flatMap((b: any) => [b.s, b.o]).filter(isVar);
        if (!rnd(3)) body.push({ p: pick(['q', 'k']), s: pick(bound), o: 'true', not: true });
        if (!rnd(4)) body.push({ op: '<>', l: pick(bound), r: pick(bound) });
        rules.push({ head: rnd(2) ? { p: pick(['g', 'h']), s: pick(bound), o: pick(bound) } : { p: pick(['q', 'k', 'u']), s: pick(bound), o: 'true' }, body });
      }
      const text = (l: any) => l.op ? `${l.l} <> ${l.r}` : `${l.not ? 'not ' : ''}${l.p}(${isVar(l.s) ? l.s : `'${l.s}'`}${l.o === 'true' ? '' : `, ${isVar(l.o) ? l.o : `'${l.o}'`}`})`;
      await r.rows(`DELETE FROM memory.rules WHERE scope = 'ref'`); await r.rows(`DELETE FROM memory.facts WHERE scope = 'ref'`);
      try { for (const [i, x] of rules.entries()) await r.rule(`r${i}`, `${text(x.head)} :- ${x.body.map(text).join(', ')}`); }
      catch (e: any) { expect(e.message).toMatch(/MEM31[12]/); continue; }   // refused: unconnected, or not over not
      const facts = new Map<string, { atom: Atom; trust: number }>();
      for (let i = 0; i < 40; i++) {
        const atom = rnd(3) ? { p: pick(['e', 'f', 'g']), s: `n${rnd(5)}`, o: `n${rnd(5)}` } : { p: pick(['w', 'w', 'w', 'u']), s: `n${rnd(5)}`, o: 'true' };
        if (!facts.has(key(atom))) facts.set(key(atom), { atom, trust: 1 + rnd(3) });
      }
      const fs = [...facts.values()];
      await r.rows(`INSERT INTO memory.facts (scope, subject, predicate, object, trust, observed_at, rule_pred, rule_subj, rule_obj)
        SELECT 'ref', s, p, to_jsonb(o), t, clock_timestamp(), p, s, o FROM unnest($1::text[], $2::text[], $3::text[], $4::int[]) x(p, s, o, t)`,
        [fs.map((x) => x.atom.p), fs.map((x) => x.atom.s), fs.map((x) => x.atom.o), fs.map((x) => x.trust)]);
      const want = reference(facts, rules, { q: 'w', k: 'w' });
      const set = (await r.rows(`SELECT memory.set_for('default', 'ref') AS s`))[0].s;
      const got = await r.rows(`SELECT id, predicate, subject, object, trust, fact_id, premises FROM memory.derived WHERE set_id = $1 AND predicate <> 'contradiction'`, [set]);
      expect(Object.fromEntries(got.map((x) => [`${x.predicate}(${x.subject},${x.object})`, x.trust]))).toEqual(Object.fromEntries([...want].map(([k, v]) => [k, v.trust])));
      const by = new Map(got.map((x) => [x.id, x])); const done = new Map<string, boolean>();
      const grounded = (id: string): boolean => {   // every branch ends in a fact, and none comes back to itself
        const x = by.get(id); if (!x) return false; if (x.fact_id) return true;
        if (done.has(id)) return done.get(id)!;
        done.set(id, false); const ok = x.premises.length > 0 && x.premises.every(grounded); done.set(id, ok); return ok;
      };
      for (const x of got) expect(grounded(x.id)).toBe(true);
      ran++; conclusions += got.filter((x) => !x.fact_id).length; if (rules.some((x) => x.body.some((b: any) => b.not))) withNot++;
    }
    expect(ran).toBeGreaterThan(250); expect(conclusions).toBeGreaterThan(900); expect(withNot).toBeGreaterThan(100);
  }, 240000);
});
