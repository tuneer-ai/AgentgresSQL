/**
 * An exported agent as a SQL script: run it on another AgentSQL database (psql, the studio's SQL
 * console, or any Postgres client) to recreate the agent with its subagents, tools, skills, policies
 * and their tests, models and memory scope.
 *
 * - format 'sql' (default): calls to the AgentSQL SQL functions. Runs on plain Postgres.
 * - format 'native': AgentSQL statements (CREATE MODEL / MEMORY SCOPE / SKILL / TOOL / AGENT / POLICY), easier to read and edit.
 *   Needs agentsql-proxy. Skills, models, memory scopes and tests stay as function calls, which the
 *   proxy passes through.
 *
 * The script is one transaction. Running it again is safe: tools, agents, policies and skills get a
 * new version, existing models and memory scopes are kept (the target may point its model at another
 * key), and tests are added only if missing. Secrets are references (env:VAR), never values.
 */
import type { Bundle } from './bundles.js';
import { nativeSql } from './native-sql.js';

export type SqlFormat = 'sql' | 'native';

/** A string literal; multi-line or quote-heavy text is dollar-quoted so it stays readable. */
export function sqlText(s: string | null | undefined): string {
  if (s === null || s === undefined) return 'NULL';
  const t = String(s);
  if (!/['\n\\]/.test(t)) return `'${t}'`;
  let tag = '$$';
  for (let i = 0; t.includes(tag); i++) tag = `$${i ? `q${i}` : 'q'}$`;
  return `${tag}${t}${tag}`;
}
const json = (v: unknown) => (v === undefined || v === null ? 'NULL' : `${sqlText(JSON.stringify(v))}::jsonb`);
const textArray = (a: string[] = []) => (a.length ? `ARRAY[${a.map((x) => sqlText(x)).join(', ')}]::text[]` : `'{}'::text[]`);
const T = 'tenant_id = agentsql.tenant()';

export function bundleToSql(b: Bundle, opts: { format?: SqlFormat; exportedAt?: Date } = {}): string {
  const native = opts.format === 'native';
  const out: string[] = [];
  const section = (title: string) => out.push('', `-- ${'-'.repeat(4)} ${title}`);
  const names = (b.agents ?? []).map((a: any) => a.name).join(', ');
  out.push(
    `-- Agentgres export: ${b.name}${b.description ? ` (${b.description.replace(/\s+/g, ' ').slice(0, 200)})` : ''}`,
    `-- Agents: ${names}. Exported ${(opts.exportedAt ?? new Date()).toISOString()}.`,
    native
      ? '-- AgentSQL statements (CREATE AGENT, CREATE SKILL, …): run it through agentsql-proxy: agentsql import this.sql --db … --proxy postgres://…@proxy-host:6432/db,\n--   or psql "postgres://…@proxy-host:6432/db" -v ON_ERROR_STOP=1 -o /dev/null -f this.sql'
      : '-- Run it on a database with the AgentSQL schema (agentsql migrate): agentsql import this.sql --db …,\n--   or psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -o /dev/null -f this.sql, or paste it in the studio\'s SQL console',
    '-- One transaction. Running it again adds new versions of tools, agents, policies and skills; existing models and',
    '-- memory scopes are kept. Secrets are references (env:VAR): set them where the executor runs.',
  );
  if (b.notes) out.push(`-- Notes: ${b.notes.replace(/\s+/g, ' ')}`);
  out.push('', 'BEGIN;');

  if (b.setup_sql) {
    section('setup: tables and sample data the tools use (remove this part if the target already has them)');
    out.push(b.setup_sql.trim());
  }
  if (b.models?.length) {
    section('models (kept if the target already has one with the same name)');
    for (const m of b.models) {
      if (native) { out.push(nativeSql.model(m.name, m.provider, m.options ?? {}, m.secret_ref ?? null, { ifNotExists: true })); continue; }
      out.push(`SELECT agentsql.create_model(${sqlText(m.name)}, ${sqlText(m.provider)}, ${json(m.options ?? {})}, ${sqlText(m.secret_ref ?? null)})`
        + `\n  WHERE NOT EXISTS (SELECT 1 FROM agentsql.models WHERE ${T} AND name = ${sqlText(m.name)});`);
    }
  }
  if (b.memory_scopes?.length) {
    section('memory scopes (kept if they exist)');
    for (const s of b.memory_scopes) {
      if (native) { out.push(nativeSql.memoryScope(s.name, s.options ?? {}, { ifNotExists: true })); continue; }
      out.push(`SELECT memory.create_scope(${sqlText(s.name)}, ${json(s.options ?? {})})`
        + `\n  WHERE NOT EXISTS (SELECT 1 FROM memory.scopes WHERE ${T} AND name = ${sqlText(s.name)});`);
    }
  }
  if (b.skills?.length) {
    section('skills');
    for (const s of b.skills) {
      const o: Record<string, unknown> = { tools: s.tools ?? [], files: s.files ?? {}, frontmatter: s.frontmatter ?? {}, status: s.status === 'draft' ? 'draft' : 'active', source: 'imported' };
      if (native) { out.push(nativeSql.skill({ name: s.name, description: s.description, body: s.body, tools: s.tools ?? [], files: s.files ?? {}, frontmatter: s.frontmatter ?? {}, status: o.status, source: 'imported' })); continue; }
      out.push(`SELECT agentsql.create_skill(${sqlText(s.name)}, ${sqlText(s.description)},\n${sqlText(s.body)},\n${json(o)});`);
    }
  }
  const tools = [...(b.tools ?? []).filter((t: any) => t.kind !== 'agent'), ...(b.tools ?? []).filter((t: any) => t.kind === 'agent')];
  if (tools.length) {
    section('tools (agent tools last: they call agents defined below, so those come first)');
    for (const t of tools) {
      if (native) { out.push(nativeSql.tool(t as any)); continue; }
      const { name, kind, description, params, body, target, ...options } = t as any;
      out.push(`SELECT agentsql.create_tool(${sqlText(name)}, ${sqlText(kind)}, ${json(params ?? [])}, ${sqlText(description ?? '')},\n  ${sqlText(body ?? null)}, ${json(target)}, ${json(options)});`);
    }
  }
  if (b.agents?.length) {
    section('agents (subagents first)');
    // an agent tool may be created before its agent exists (create_tool doesn't check), so the
    // order above is safe; agents come after every tool they use
    for (const a of b.agents) {
      if (native) { out.push(nativeSql.agent(a as any)); continue; }
      const { name, model, instructions, tools: ts, output_schema, ...options } = a as any;
      out.push(`SELECT agentsql.create_agent(${sqlText(name)}, ${sqlText(model)},\n${sqlText(instructions)},\n  ${textArray(ts)}, ${json(output_schema)}, ${json(options)});`);
    }
  }
  for (const r of b.reasoning ?? []) {
    section(`what ${r.scope} reasons with: predicates, rules and their tests, tools whose results are facts`);
    const fn = (name: string, ...args: string[]) => out.push(`SELECT memory.${name}(${[sqlText(r.scope), ...args].join(', ')});`);
    for (const { name, ...def } of r.predicates) { if (native) out.push(nativeSql.predicate(r.scope, name, def)); else fn('create_predicate', sqlText(name), json(def)); }
    for (const x of r.rules) { if (native) out.push(nativeSql.rule(r.scope, x.name, x.rule)); else fn('create_rule', sqlText(x.name), sqlText(x.rule)); }
    for (const t of r.rule_tests) {
      out.push(`SELECT memory.add_rule_test(${[r.scope, t.rule, t.given, t.expect].map(sqlText).join(', ')})\n  WHERE NOT EXISTS (SELECT 1 FROM memory.rule_tests WHERE ${T}`
        + ` AND scope = ${sqlText(r.scope)} AND rule = ${sqlText(t.rule)} AND given_text = ${sqlText(t.given)} AND expect_text = ${sqlText(t.expect)});`);
    }
    for (const m of r.mappings) { if (native) out.push(nativeSql.mapTool(r.scope, m.tool, m.subject, m.fields)); else fn('map_tool', sqlText(m.tool), sqlText(m.subject), json(m.fields)); }
  }
  if (b.policies?.length) {
    section('policies');
    for (const p of b.policies) {
      if (native) { out.push(nativeSql.policy(p as any)); continue; }
      const { name, target, phase, check, on_fail, ...options } = p as any;
      out.push(`SELECT agentsql.create_policy(${sqlText(name)}, ${json(target)}, ${sqlText(phase)},\n  ${sqlText(check)}, ${sqlText(on_fail ?? 'deny')}, ${json(options)});`);
    }
  }
  if (b.policy_tests?.length) {
    section('policy tests (added only if missing)');
    for (const t of b.policy_tests) {
      out.push(`SELECT agentsql.create_policy_test(${sqlText(t.policy)}, ${json(t.context)}, ${sqlText(t.expected)})`
        + `\n  WHERE NOT EXISTS (SELECT 1 FROM agentsql.policy_tests WHERE ${T} AND policy_name = ${sqlText(t.policy)}`
        + ` AND context = ${json(t.context)} AND expected = ${sqlText(t.expected)});`);
    }
  }
  out.push('', 'COMMIT;', '');
  return out.join('\n');
}

/** Whether a script uses native statements (and so must run through agentsql-proxy). */
export const usesNativeSql = (sql: string) => /^\s*(CREATE\s+(OR\s+REPLACE\s+)?(MODEL|TOOL|AGENT|POLICY|SKILL|MEMORY\s+SCOPE|PREDICATE|INFERENCE\s+RULE)|MAP\s+TOOL|ADD\s+TEST|RUN\s+AGENT|ATTACH\s+SKILL)\b/im.test(sql);
