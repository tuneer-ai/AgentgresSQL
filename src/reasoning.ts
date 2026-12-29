/**
 * What a memory scope reasons with (docs/design/21-neurosymbolic-reasoning.md): its predicates, rules and their tests,
 * and the tools whose results become facts. Read from one database and created in another, for agent bundles.
 */
import type { AgentSQL } from './client.js';

export interface PredicateDef {
  subject?: string; object?: string; many?: boolean; check?: string[]; inverse_of?: string; also_called?: string[];
  fresh_for?: string; closed_when?: string; description?: string;
}
export interface FactField { predicate: string; value?: unknown; path?: string; each?: boolean }
export interface ScopeReasoning {
  scope: string;
  predicates: ({ name: string } & PredicateDef)[];
  rules: { name: string; rule: string }[];
  rule_tests: { rule: string; given: string; expect: string }[];
  mappings: { tool: string; subject: string; fields: FactField[] }[];
}

/** Predicates so that each comes after the ones it names. */
function inOrder(ps: ScopeReasoning['predicates']): ScopeReasoning['predicates'] {
  const out: ScopeReasoning['predicates'] = [];
  const visit = (p: ScopeReasoning['predicates'][number]) => {
    if (out.includes(p)) return;
    for (const n of [p.inverse_of, p.closed_when]) { const q = n && ps.find((x) => x.name === n); if (q) visit(q); }
    out.push(p);
  };
  ps.forEach(visit);
  return out;
}

/** What a scope reasons with, or undefined when nothing is declared. Mappings are kept for `tools` only, when given. */
export async function exportReasoning(client: AgentSQL, scope: string, tools?: string[]): Promise<ScopeReasoning | undefined> {
  const q = async (sql: string, p: unknown[] = [scope]) => (await client.sql(sql, p)).rows as any[];
  const T = 'tenant_id = agentsql.tenant() AND scope = $1';
  const predicates = (await q(`SELECT name, subject_type, object_type, many, allowed, inverse_of, also_called, fresh_for::text AS fresh_for, closed_when, description
    FROM memory.predicates WHERE ${T} ORDER BY name`)).map((p) => ({
    name: p.name as string, ...(p.inverse_of ? { inverse_of: p.inverse_of } : { subject: p.subject_type, ...(p.object_type ? { object: p.object_type } : {}) }),
    ...(p.many ? { many: true } : {}), ...(p.allowed ? { check: p.allowed } : {}), ...(p.also_called?.length ? { also_called: p.also_called } : {}),
    ...(p.fresh_for ? { fresh_for: p.fresh_for } : {}), ...(p.closed_when ? { closed_when: p.closed_when } : {}), ...(p.description ? { description: p.description } : {}),
  }));
  if (!predicates.length) return undefined;
  return {
    scope, predicates: inOrder(predicates),
    rules: await q(`SELECT name, source_text AS rule FROM memory.rules WHERE ${T} AND status = 'active' ORDER BY name`),
    rule_tests: await q(`SELECT rule, given_text AS given, expect_text AS expect FROM memory.rule_tests WHERE ${T} ORDER BY rule, created_at`),
    mappings: await q(`SELECT tool, subject_expr AS subject, fields FROM memory.fact_mappings WHERE ${T} AND ($2::text[] IS NULL OR tool = ANY ($2)) ORDER BY tool`, [scope, tools ?? null]),
  };
}

/** Create what a scope reasons with. What is there already and the same is left as it is, so importing twice changes nothing. */
export async function importReasoning(client: AgentSQL, r: ScopeReasoning): Promise<void> {
  const have = await exportReasoning(client, r.scope);
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  for (const p of inOrder(r.predicates)) {
    const { name, ...def } = p;
    if (!have?.predicates.some((x) => same(Object.entries(x).sort(), Object.entries(p).sort()))) await client.createPredicate(r.scope, name, def);
  }
  for (const x of r.rules) if (!have?.rules.some((y) => same(x, y))) await client.createRule(r.scope, x.name, x.rule);
  for (const t of r.rule_tests) if (!have?.rule_tests.some((y) => same(t, y))) await client.addRuleTest(r.scope, t.rule, t.given, t.expect);
  for (const m of r.mappings) await client.mapTool(r.scope, m.tool, m.subject, m.fields);
}
