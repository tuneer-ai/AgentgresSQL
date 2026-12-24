import type { AgentSQL } from '../src/client.js';
import type { PredicateDef } from '../src/reasoning.js';

/** Shorthands for one memory scope. */
export function reasoning(c: AgentSQL, scope: string) {
  const rows = async <T = any>(sql: string, params: unknown[] = []): Promise<T[]> => (await c.sql(sql, params)).rows;
  return {
    rows,
    predicate: (name: string, def: PredicateDef) => c.createPredicate(scope, name, def),
    rule: (name: string, text: string) => c.createRule(scope, name, text),
    fact: async (subject: string, predicate: string, object: unknown = true, o: { run?: string; owner?: string } = {}): Promise<string> =>
      (await rows(`SELECT memory.upsert_fact($1, $2, $3, $4, 1, 'manual', $5, NULL, NULL, $6) AS id`, [scope, subject, predicate, JSON.stringify(object), o.run ?? null, o.owner ?? null]))[0].id,
    prove: (predicate: string, subject: string, object?: string) => c.prove(scope, predicate, subject, object),
    problems: () => rows<{ kind: string; about: string; detail: string }>(`SELECT * FROM memory.show_problems($1)`, [scope]),
  };
}
export type Reasoning = ReturnType<typeof reasoning>;

/** The design's example: services, what they need, and which may be deployed. */
export async function deployScope(c: AgentSQL, scope = 'ops'): Promise<Reasoning> {
  await c.sql(`SELECT memory.create_scope($1)`, [scope]);
  const r = reasoning(c, scope);
  await r.predicate('service', { subject: 'service' });
  await r.predicate('depends_on', { subject: 'service', object: 'service', many: true });
  await r.predicate('status', { subject: 'service', object: 'text', check: ['up', 'down'], fresh_for: '5 minutes' });
  await r.predicate('health_checked', { subject: 'service', fresh_for: '5 minutes' });
  await r.predicate('needs', { subject: 'service', object: 'service', many: true });
  await r.predicate('at_risk', { subject: 'service', closed_when: 'health_checked' });
  await r.predicate('deployable', { subject: 'service' });
  await r.rule('needs_direct', 'needs(X, Y) :- depends_on(X, Y)');
  await r.rule('needs_through', 'needs(X, Z) :- needs(X, Y), depends_on(Y, Z)');
  await r.rule('risk_from_dependency', "at_risk(X) :- needs(X, Y), status(Y, 'down')");
  await r.rule('can_deploy', 'deployable(X) :- service(X), not at_risk(X)');
  return r;
}
