/**
 * Agent bundles: everything an agent needs, as one JSON document, to copy it to another database or
 * tenant, keep it in git, or ship it as a template.
 *
 *   { format: 'agentsql-bundle', version: 1, name, description, setup_sql?, notes?,
 *     models, tools, agents, policies, policy_tests, skills, memory_scopes }
 *
 * Exporting an agent takes the agents it calls (agent tools), every tool it or its skills use, its
 * skills, the policies that apply to any of those, their tests, the models and memory scopes.
 * Secrets are never included: models and tools hold only references (env:VAR).
 */
import type { AgentSQL } from './client.js';

export interface Bundle {
  format: 'agentsql-bundle';
  version: 1;
  name: string;
  description?: string;
  /** Plain SQL run before anything else on import (tables and data the tools use). */
  setup_sql?: string;
  /** Shown to the person importing: what else to set up (secrets, MCP servers, endpoints). */
  notes?: string;
  models: { name: string; provider: string; options: any; secret_ref: string | null }[];
  tools: Record<string, any>[];
  agents: Record<string, any>[];
  policies: Record<string, any>[];
  policy_tests: { policy: string; context: any; expected: 'pass' | 'fail' }[];
  skills: { name: string; description: string; body: string; frontmatter: any; files: Record<string, string>; tools: string[]; status: string }[];
  memory_scopes: { name: string; options: any }[];
}

const T = 'tenant_id = agentsql.tenant()';

export async function exportBundle(client: AgentSQL, agentNames: string[], meta: { name?: string; description?: string; setup_sql?: string; notes?: string } = {}): Promise<Bundle> {
  const q = async (sql: string, p: unknown[] = []) => (await client.sql(sql, p)).rows as any[];
  // agents, following agent tools to the agents they call
  const agents = new Map<string, any>();
  const queue = [...agentNames];
  while (queue.length) {
    const name = queue.shift()!;
    if (agents.has(name)) continue;
    const a = (await q(`SELECT *, timeout::text AS timeout FROM agentsql.agents WHERE ${T} AND name = $1 AND is_current`, [name]))[0];
    if (!a) throw new Error(`agent ${name} not found`);
    agents.set(name, a);
    const calls = await q(`SELECT target->>'agent' AS agent FROM agentsql.tools WHERE ${T} AND is_current AND kind = 'agent' AND name = ANY ($1)`, [a.tools]);
    queue.push(...calls.map((c) => c.agent).filter(Boolean));
  }
  const skillNames = [...new Set([...agents.values()].flatMap((a) => a.skills ?? []))];
  const skills = skillNames.length ? await q(`SELECT name, description, body, frontmatter, files, tools, status FROM agentsql.skills WHERE ${T} AND is_current AND name = ANY ($1)`, [skillNames]) : [];
  const toolNames = [...new Set([...[...agents.values()].flatMap((a) => a.tools ?? []), ...skills.flatMap((s) => s.tools ?? [])])];
  const toolRows = toolNames.length ? await q(`SELECT * FROM agentsql.tools WHERE ${T} AND is_current AND name = ANY ($1) ORDER BY name`, [toolNames]) : [];
  const agentNamesAll = [...agents.keys()];
  const policies = await q(`SELECT *, approval_ttl::text AS approval_ttl FROM agentsql.policies WHERE ${T} AND is_current AND (target_kind = 'all_agents'
      OR (target_kind = 'agent' AND target_name = ANY ($1)) OR (target_kind = 'tool' AND target_name = ANY ($2))
      OR (target_kind = 'skill' AND target_name = ANY ($3))) ORDER BY priority, name`, [agentNamesAll, toolNames, skillNames]);
  const tests = policies.length ? await q(`SELECT policy_name, context, expected FROM agentsql.policy_tests WHERE ${T} AND policy_name = ANY ($1)`, [policies.map((p) => p.name)]) : [];
  const modelNames = [...new Set([...agents.values()].flatMap((a) => [a.model, a.options?.reviewer_model].filter(Boolean)))];
  const scopeNames = [...new Set([...agents.values()].map((a) => a.memory_scope).filter(Boolean))];
  const scopes = scopeNames.length ? await q(`SELECT name, options FROM memory.scopes WHERE ${T} AND name = ANY ($1)`, [scopeNames]) : [];
  for (const s of scopes) if (s.options?.extractor_model) modelNames.push(s.options.extractor_model);
  const models = modelNames.length ? await q(`SELECT name, provider, options, secret_ref FROM agentsql.models WHERE ${T} AND name = ANY ($1) ORDER BY name`, [[...new Set(modelNames)]]) : [];

  // agents a tool calls must exist before agents that call them: order callees first
  const order: string[] = [];
  const visit = (n: string, seen = new Set<string>()) => {
    if (order.includes(n) || seen.has(n)) return;
    seen.add(n);
    const a = agents.get(n);
    for (const t of toolRows.filter((t) => t.kind === 'agent' && (a?.tools ?? []).includes(t.name))) if (agents.has(t.target?.agent)) visit(t.target.agent, seen);
    order.push(n);
  };
  for (const n of agents.keys()) visit(n);

  return {
    format: 'agentsql-bundle', version: 1,
    name: meta.name ?? agentNames.join('+'), description: meta.description, setup_sql: meta.setup_sql, notes: meta.notes,
    models: models.map((m) => ({ name: m.name, provider: m.provider, options: m.options ?? {}, secret_ref: m.secret_ref ?? null })),
    tools: toolRows.map((t) => clean({ name: t.name, kind: t.kind, description: t.description, params: t.params, body: t.body, target: t.target,
      side_effect: t.side_effect, idempotency: t.idempotency, timeout_ms: t.timeout_ms, retry: t.retry,
      sandbox: Object.keys(t.sandbox ?? {}).length ? t.sandbox : undefined, max_result_bytes: t.max_result_bytes })),
    agents: order.map((n) => { const a = agents.get(n); return clean({ name: a.name, model: a.model, instructions: a.instructions, tools: a.tools, output_schema: a.output_schema, ...(a.options ?? {}) }); }),
    policies: policies.map((p) => clean({ name: p.name, target: { kind: p.target_kind, ...(p.target_name ? { name: p.target_name } : {}) }, phase: p.phase,
      phase_tool: p.phase_tool && p.phase_tool !== '*' ? p.phase_tool : undefined, check: p.check_sql, on_fail: p.on_fail, message: p.message,
      approver_role: p.approver_role, approval_ttl: p.approval_ttl ? String(p.approval_ttl) : undefined, priority: p.priority, inherit: p.inherit })),
    policy_tests: tests.map((t) => ({ policy: t.policy_name, context: t.context, expected: t.expected })),
    skills: skills.map((s) => ({ name: s.name, description: s.description, body: s.body, frontmatter: s.frontmatter ?? {}, files: s.files ?? {}, tools: s.tools ?? [], status: s.status })),
    memory_scopes: scopes.map((s) => ({ name: s.name, options: s.options ?? {} })),
  };
}

function clean<T extends Record<string, any>>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null)) as T;
}

export interface ImportResult { created: { kind: string; name: string; version?: number }[]; skipped: { kind: string; name: string; reason: string }[]; notes?: string }

/**
 * Create everything in a bundle. Existing models and memory scopes are kept unless overwrite is set;
 * tools, agents, policies and skills get new versions. Policy tests are added after the policies,
 * skipping ones already present, so importing twice doesn't duplicate them.
 */
export async function importBundle(client: AgentSQL, b: Bundle, opts: { overwrite?: boolean; runSetup?: boolean } = {}): Promise<ImportResult> {
  if (b?.format !== 'agentsql-bundle') throw new Error('not an AgentSQL bundle (format must be "agentsql-bundle")');
  const out: ImportResult = { created: [], skipped: [], notes: b.notes };
  const exists = async (sql: string, p: unknown[]) => (await client.sql(sql, p)).rows.length > 0;
  if (b.setup_sql && opts.runSetup !== false) { await client.db.exec(b.setup_sql); out.created.push({ kind: 'setup', name: 'setup_sql' }); }
  for (const m of b.models ?? []) {
    if (!opts.overwrite && await exists(`SELECT 1 FROM agentsql.models WHERE ${T} AND name = $1`, [m.name])) { out.skipped.push({ kind: 'model', name: m.name, reason: 'exists' }); continue; }
    await client.createModel(m.name, m.provider, m.options ?? {}, m.secret_ref ?? undefined);
    out.created.push({ kind: 'model', name: m.name });
  }
  for (const s of b.memory_scopes ?? []) {
    if (!opts.overwrite && await exists(`SELECT 1 FROM memory.scopes WHERE ${T} AND name = $1`, [s.name])) { out.skipped.push({ kind: 'memory_scope', name: s.name, reason: 'exists' }); continue; }
    await client.createMemoryScope(s.name, s.options ?? {});
    out.created.push({ kind: 'memory_scope', name: s.name });
  }
  for (const s of b.skills ?? []) {
    const v = await client.createSkill({ name: s.name, description: s.description, body: s.body, frontmatter: s.frontmatter, files: s.files, tools: s.tools,
      status: s.status === 'draft' ? 'draft' : 'active', source: 'imported' });
    out.created.push({ kind: 'skill', name: s.name, version: v });
  }
  for (const t of (b.tools ?? []).filter((t) => t.kind !== 'agent')) out.created.push({ kind: 'tool', name: t.name, version: await client.createTool(t as any) });
  for (const t of (b.tools ?? []).filter((t) => t.kind === 'agent')) out.created.push({ kind: 'tool', name: t.name, version: await client.createTool(t as any) });
  for (const a of b.agents ?? []) out.created.push({ kind: 'agent', name: a.name, version: await client.createAgent(a as any) });
  for (const p of b.policies ?? []) out.created.push({ kind: 'policy', name: p.name, version: await client.createPolicy(p as any) });
  const have = new Set((await client.sql(`SELECT policy_name || ':' || md5(context::text) || ':' || expected AS k FROM agentsql.policy_tests WHERE ${T}`)).rows.map((r: any) => r.k));
  const md5 = async (v: unknown) => (await client.sql('SELECT md5($1::jsonb::text) AS h', [JSON.stringify(v)])).rows[0].h;
  for (const t of b.policy_tests ?? []) {
    if (!have.has(`${t.policy}:${await md5(t.context)}:${t.expected}`)) await client.createPolicyTest(t.policy, t.context, t.expected);
  }
  return out;
}
