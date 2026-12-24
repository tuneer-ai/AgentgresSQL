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
import { createHash } from 'node:crypto';
import type { AgentSQL } from './client.js';
import { exportReasoning, importReasoning, type ScopeReasoning } from './reasoning.js';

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
  /** What those scopes (and the ones its policies name) reason with; left out when nothing is declared. */
  reasoning?: ScopeReasoning[];
  /** A hash of what the bundle defines (not its name, description or notes): the same content, the same fingerprint. */
  fingerprint?: string;
  /** When this content was published (a date), for "a new version is available". */
  released?: string;
}

/** The fingerprint of a bundle's content: a SHA-256 over its definitions, in a stable order. */
export function bundleFingerprint(b: Bundle): string {
  // key order, and the order of a schema's `required` list, don't change what a bundle is
  const sorted = (v: any, key = ''): any => Array.isArray(v) ? (key === 'required' && v.every((x) => typeof x === 'string') ? [...v].sort() : v.map((x) => sorted(x)))
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k], k)])) : v;
  const { name: _n, description: _d, notes: _o, fingerprint: _f, released: _r, ...content } = b as any;
  return createHash('sha256').update(JSON.stringify(sorted(content))).digest('hex');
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
    // the code tools it built for itself go with it, as tools of its own: on import they are attached
    const built = await q(`SELECT name FROM agentsql.tools WHERE ${T} AND is_current AND kind = 'code' AND built_by_agent = $1 ORDER BY name`, [name]);
    a.tools = [...new Set([...(a.tools ?? []), ...built.map((b) => b.name)])];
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
  const scopeNames = [...new Set([...[...agents.values()].map((a) => a.memory_scope), ...policies.map((p) => p.rule_scope)].filter(Boolean))];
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

  const bundle: Bundle = {
    format: 'agentsql-bundle', version: 1,
    name: meta.name ?? agentNames.join('+'), description: meta.description, setup_sql: meta.setup_sql, notes: meta.notes,
    models: models.map((m) => ({ name: m.name, provider: m.provider, options: m.options ?? {}, secret_ref: m.secret_ref ?? null })),
    tools: toolRows.map((t) => clean({ name: t.name, kind: t.kind, description: t.description, params: t.params, body: t.body, target: t.target,
      side_effect: t.side_effect, idempotency: t.idempotency, timeout_ms: t.timeout_ms, retry: t.retry,
      sandbox: Object.keys(t.sandbox ?? {}).length ? t.sandbox : undefined, max_result_bytes: t.max_result_bytes })),
    agents: order.map((n) => { const a = agents.get(n); return clean({ name: a.name, model: a.model, instructions: a.instructions, tools: a.tools, output_schema: a.output_schema, ...(a.options ?? {}),
      // skills attached after creation (attach_skill) are in the column, not in the options
      skills: a.skills?.length ? a.skills : undefined }); }),
    policies: policies.map((p) => clean({ name: p.name, target: { kind: p.target_kind, ...(p.target_name ? { name: p.target_name } : {}) }, phase: p.phase,
      phase_tool: p.phase_tool && p.phase_tool !== '*' ? p.phase_tool : undefined, check: p.check_sql, on_fail: p.on_fail, message: p.message,
      approver_role: p.approver_role, approval_ttl: p.on_fail === 'require_approval' && p.approval_ttl && p.approval_ttl !== '24:00:00' ? p.approval_ttl : undefined,
      priority: p.priority, inherit: p.inherit, rule_scope: p.rule_scope })),
    policy_tests: tests.map((t) => ({ policy: t.policy_name, context: t.context, expected: t.expected })),
    skills: skills.map((s) => ({ name: s.name, description: s.description, body: s.body, frontmatter: s.frontmatter ?? {}, files: s.files ?? {}, tools: s.tools ?? [], status: s.status })),
    memory_scopes: scopes.map((s) => ({ name: s.name, options: s.options ?? {} })),
  };
  const reasoning = (await Promise.all(scopeNames.map((s) => exportReasoning(client, s, toolNames)))).filter((r) => r !== undefined);
  if (reasoning.length) bundle.reasoning = reasoning;
  bundle.fingerprint = bundleFingerprint(bundle);
  return bundle;
}

function clean<T extends Record<string, any>>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null)) as T;
}

/**
 * The bundle with every reference to one of its own models (an agent's model, a review or summary
 * model in its options, a memory scope's extractor) pointed at a registered model instead.
 */
export function useModel(b: Bundle, model: string): Bundle {
  const own = new Set((b.models ?? []).map((m) => m.name));
  const fix = (o: any): any => {
    if (Array.isArray(o)) return o.map(fix);
    if (!o || typeof o !== 'object') return o;
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, /(^|_)model$/.test(k) && typeof v === 'string' && own.has(v) ? model : fix(v)]));
  };
  return { ...b, agents: fix(b.agents ?? []), memory_scopes: fix(b.memory_scopes ?? []) };
}

export interface ImportResult { created: { kind: string; name: string; version?: number }[]; skipped: { kind: string; name: string; reason: string }[]; notes?: string }

/**
 * Create everything in a bundle. Existing models and memory scopes are kept unless overwrite is set;
 * tools, agents, policies and skills get new versions. Policy tests are added after the policies,
 * skipping ones already present, so importing twice doesn't duplicate them.
 */
// The per-run budget is the person's to set here (ALTER AGENT … SET BUDGET): an update to the bundle keeps the
// value, or the absence of one, that the agent already has.
async function keepLocalBudget(client: AgentSQL, a: Record<string, any>): Promise<Record<string, any>> {
  const cur = (await client.sql(`SELECT options ? 'budget_usd' AS has, (options->>'budget_usd')::numeric AS usd FROM agentsql.agents
    WHERE tenant_id = agentsql.tenant() AND name = $1 AND is_current`, [a.name])).rows[0];
  if (!cur) return a;
  const { budget_usd: _, ...rest } = a;
  return cur.has ? { ...rest, budget_usd: Number(cur.usd) } : rest;
}

export async function importBundle(client: AgentSQL, b: Bundle, opts: { overwrite?: boolean; runSetup?: boolean; model?: string } = {}): Promise<ImportResult> {
  if (b?.format !== 'agentsql-bundle') throw new Error('not an Agentgres bundle (format must be "agentsql-bundle")');
  const original = b;   // its fingerprint, before the model is swapped
  const out: ImportResult = { created: [], skipped: [], notes: b.notes };
  const exists = async (sql: string, p: unknown[]) => (await client.sql(sql, p)).rows.length > 0;
  if (opts.model) {
    if (!await exists(`SELECT 1 FROM agentsql.models WHERE ${T} AND name = $1`, [opts.model])) throw new Error(`model "${opts.model}" not found`);
    b = useModel(b, opts.model);
    for (const m of b.models ?? []) out.skipped.push({ kind: 'model', name: m.name, reason: `using ${opts.model}` });
    b.models = [];
  }
  // Bundles exported before intervals were read as text carry approval_ttl "[object Object]": drop it.
  for (const p of b.policies ?? []) if (typeof p.approval_ttl !== 'string' || /object/i.test(p.approval_ttl)) delete p.approval_ttl;
  if (b.setup_sql && opts.runSetup !== false) {
    // The setup script runs as one implicit transaction: it applies whole or not at all. If its tables
    // or rows are already there (the bundle was imported before), skip it and import the rest.
    try { await client.db.exec(b.setup_sql); out.created.push({ kind: 'setup', name: 'setup_sql' }); }
    catch (e: any) {
      if (!['42P07', '42710', '23505'].includes(e?.code)) throw new Error(`setup SQL failed, nothing was imported: ${e.message}`);
      out.skipped.push({ kind: 'setup', name: 'setup_sql', reason: `already applied (${e.message})` });
    }
  }
  const step = async <T>(kind: string, name: string, f: () => Promise<T>) => {
    try { return await f(); }
    catch (e: any) {
      const done = out.created.map((c) => `${c.kind} ${c.name}`).join(', ') || 'nothing';
      throw new Error(`import stopped at ${kind} ${name}: ${e.message}. Already imported: ${done}. Fix it and import again; existing definitions get new versions.`);
    }
  };
  for (const m of b.models ?? []) {
    if (!opts.overwrite && await exists(`SELECT 1 FROM agentsql.models WHERE ${T} AND name = $1`, [m.name])) { out.skipped.push({ kind: 'model', name: m.name, reason: 'exists' }); continue; }
    await step('model', m.name, () => client.createModel(m.name, m.provider, m.options ?? {}, m.secret_ref ?? undefined));
    out.created.push({ kind: 'model', name: m.name });
  }
  for (const s of b.memory_scopes ?? []) {
    if (!opts.overwrite && await exists(`SELECT 1 FROM memory.scopes WHERE ${T} AND name = $1`, [s.name])) { out.skipped.push({ kind: 'memory_scope', name: s.name, reason: 'exists' }); continue; }
    await step('memory scope', s.name, () => client.createMemoryScope(s.name, s.options ?? {}));
    out.created.push({ kind: 'memory_scope', name: s.name });
  }
  for (const s of b.skills ?? []) {
    const v = await step('skill', s.name, () => client.createSkill({ name: s.name, description: s.description, body: s.body, frontmatter: s.frontmatter, files: s.files, tools: s.tools,
      status: s.status === 'draft' ? 'draft' : 'active', source: 'imported' }));
    out.created.push({ kind: 'skill', name: s.name, version: v });
  }
  for (const t of (b.tools ?? []).filter((t) => t.kind !== 'agent')) out.created.push({ kind: 'tool', name: t.name, version: await step('tool', t.name, () => client.createTool(t as any)) });
  for (const t of (b.tools ?? []).filter((t) => t.kind === 'agent')) out.created.push({ kind: 'tool', name: t.name, version: await step('tool', t.name, () => client.createTool(t as any)) });
  for (const a of b.agents ?? []) out.created.push({ kind: 'agent', name: a.name, version: await step('agent', a.name, async () => client.createAgent(await keepLocalBudget(client, a) as any)) });
  for (const r of b.reasoning ?? []) await step('reasoning in', r.scope, () => importReasoning(client, r));   // before the policies that ask it
  for (const p of b.policies ?? []) out.created.push({ kind: 'policy', name: p.name, version: await step('policy', p.name, () => client.createPolicy(p as any)) });
  const have = new Set((await client.sql(`SELECT policy_name || ':' || md5(context::text) || ':' || expected AS k FROM agentsql.policy_tests WHERE ${T}`)).rows.map((r: any) => r.k));
  const md5 = async (v: unknown) => (await client.sql('SELECT md5($1::jsonb::text) AS h', [JSON.stringify(v)])).rows[0].h;
  for (const t of b.policy_tests ?? []) {
    if (!have.has(`${t.policy}:${await md5(t.context)}:${t.expected}`)) await client.createPolicyTest(t.policy, t.context, t.expected);
  }
  // which version was installed: Studio says when a newer one ships
  await client.sql(`INSERT INTO agentsql.bundle_installs (name, fingerprint, released, agents, installed_by) VALUES ($1, $2, $3, $4, agentsql.principal())`,
    [b.name, original.fingerprint ?? bundleFingerprint(original), original.released ?? null, (b.agents ?? []).map((a) => a.name)]).catch(() => undefined);
  return out;
}
