/**
 * What an agent can prove (docs/design/21-neurosymbolic-reasoning.md §9): the prove and propose_rule tools, made from its
 * memory scope's vocabulary, and the claims its answer lists, checked before the answer goes out.
 */
import type { RunContext, ToolDef } from './types.js';

export interface Predicate { name: string; form: string; description?: string }
export interface Claim { id: string; predicate: string; subject: string; object?: string }
export interface CheckedClaim { id: string; claim: string; verdict: 'proven' | 'supported' | 'contradicted' | 'unknown' | 'invalid'; trust?: string; proof?: string; missing?: string; proof_id?: string }

const builtin = (name: string, side_effect: 'read' | 'write', description: string, params_schema: ToolDef['params_schema']): ToolDef => ({
  name, version: 0, kind: 'builtin', side_effect, idempotency: 'natural', timeout_ms: 30000, retry: {}, sandbox: {}, body: null, target: null, description, params_schema });

const listed = (vocabulary: Predicate[]) => vocabulary.map((p) => `${p.form}${p.description ? `: ${p.description}` : ''}`).join('; ');

/** Built-in: ask the database whether something follows from what is known (offered when the agent's memory scope declares predicates). */
export function proveTool(vocabulary: Predicate[]): ToolDef {
  return builtin('prove', 'read',
    'Ask whether something follows from the known facts and rules. Use it instead of concluding it yourself, whenever a question is about one of '
      + `these: ${listed(vocabulary)}. proven comes with its proof. unknown is not the same as no: it says what is missing, so get that and ask again.`,
    { type: 'object', required: ['predicate', 'subject'], properties: {
      predicate: { type: 'string', enum: vocabulary.map((p) => p.name) },
      subject: { type: 'string', description: 'What it is about, by name' },
      object: { type: 'string', description: 'The other thing or value; leave it out to get every one' } } });
}

/** Built-in: suggest a rule for people to approve (agent option propose_rules). */
export const PROPOSE_RULE_TOOL = builtin('propose_rule', 'write',
  'Suggest a rule for concluding something you keep having to work out, when it would hold every time. A person decides; until then nothing changes. '
    + 'You get back what it would have concluded about past facts, and where that was wrong.',
  { type: 'object', required: ['name', 'rule', 'why'], properties: {
    name: { type: 'string', description: 'snake_case, e.g. risk_from_dependency' },
    rule: { type: 'string', description: "conclusion(X) :- premise(X, Y), other(Y, 'value'). Capitalized names stand for anything; use only declared predicates; "
      + 'not p(X) works for predicates that are closed' },
    why: { type: 'string', description: 'One or two sentences for the person who decides: why it holds, and when it might not' } } });

export const checksClaims = (ctx: Pick<RunContext, 'agent' | 'vocabulary'>) => !!(ctx.vocabulary?.length && ctx.agent.options?.check_claims);

/** An answer's schema with the list of claims it makes. */
export function withClaims(schema: any): any {
  return { ...schema, properties: { ...schema.properties, claims: { type: 'array',
    description: 'Every statement in your answer that is about one of the predicates prove knows, so it can be checked. Put its id in the answer right after the sentence that makes it, like [c1]',
    items: { type: 'object', required: ['id', 'predicate', 'subject'], properties: {
      id: { type: 'string', description: 'c1, c2, …' }, predicate: { type: 'string' }, subject: { type: 'string' },
      object: { type: 'string', description: 'The other thing or value, for a predicate that relates two' } } } } } };
}

/** What stands in the way of an answer, for the agent to fix; empty when its claims may go out. */
export function claimProblems(checked: CheckedClaim[], strict: boolean): string[] {
  return checked.flatMap((c) => c.verdict === 'invalid' ? [`[${c.id}] can't be checked: ${c.missing}`]
    : c.verdict === 'contradicted' ? [`[${c.id}] ${c.claim} is contradicted by what is known:\n${c.proof ?? c.missing ?? ''}`]
    : strict && c.verdict !== 'proven' ? [`[${c.id}] ${c.claim} isn't proven: ${c.missing}`] : []);
}
