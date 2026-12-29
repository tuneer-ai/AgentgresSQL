/**
 * Render AgentSQL definitions as native SQL statements (the agentsql-proxy grammar), for previews in
 * the studio and for exporting definitions as readable SQL. Pure functions: safe in the browser.
 *
 * Each function takes the same object the TypeScript client takes (client.createTool(def), …), so a
 * form can call the client and show the statement that does the same thing. A definition the
 * grammar can't express exactly (a nested output schema, an unusual target) is rendered as the
 * equivalent agentsql.* function call instead.
 */

import type { FactField, PredicateDef } from './reasoning.js';

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export interface ParamLike { name: string; type?: string; required?: boolean; description?: string; enum?: unknown[]; items?: { type?: string } & Record<string, unknown> }

const lit = (s: string) => `'${String(s).replace(/'/g, "''")}'`;
const jsonLit = (v: unknown) => `JSON ${lit(JSON.stringify(v))}`;
/** A name as an identifier: bare if it is a plain lower-case word, otherwise double-quoted. */
export const ident = (s: string) => (/^[a-z_][a-z0-9_]*$/.test(s) && !RESERVED.has(s) ? s : `"${s.replace(/"/g, '""')}"`);
const RESERVED = new Set(['select', 'from', 'where', 'with', 'check', 'order', 'group', 'user', 'table', 'default', 'to', 'on', 'as', 'all', 'and', 'or', 'not', 'null', 'true', 'false', 'in']);

function dollar(body: string) {
  let tag = '';
  for (let i = 0; body.includes(`$${tag}$`); i++) tag = `b${i || ''}`;
  return `$${tag}$${body}$${tag}$`;
}

function value(v: unknown): string {
  if (v === true) return 'true';
  if (v === false) return 'false';
  if (v === null) return 'null';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'string') return lit(v);
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return `(${v.map((x) => lit(x as string)).join(', ')})`;
  return jsonLit(v);
}

/** WITH (key = value, flag, …); true booleans as bare keys. */
function withOpts(o: Record<string, unknown>): string {
  const parts = Object.entries(o).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => (v === true ? k : `${k} = ${value(v)}`));
  return parts.length ? `\n  WITH (${parts.join(', ')})` : '';
}

const SQL_TYPE: Record<string, string> = { string: 'text', number: 'numeric', integer: 'int', boolean: 'boolean', object: 'jsonb', array: 'array' };

/** An array of a plain type is written as that type with [] (text[]); other item schemas can't be written natively. */
const ELEM_SQL: Record<string, string> = { string: 'text', number: 'numeric', integer: 'int', boolean: 'boolean', object: 'jsonb' };
const nativeItems = (p: ParamLike) => !p.items || (p.type === 'array' && Object.keys(p.items).length === 1 && !!ELEM_SQL[p.items.type ?? '']);

function field(p: ParamLike, required: boolean) {
  let s = `${ident(p.name)} ${p.type === 'array' && p.items?.type && ELEM_SQL[p.items.type] ? ELEM_SQL[p.items.type] + '[]' : SQL_TYPE[p.type ?? 'string'] ?? 'text'}`;
  if (!required) s += ' OPTIONAL';
  if (p.description) s += ` DESCRIPTION ${lit(p.description)}`;
  if (p.enum?.length) s += ` CHECK IN (${p.enum.map((e) => lit(String(e))).join(', ')})`;
  return s;
}

function call(fn: string, args: unknown[]) {
  return `SELECT ${fn}(${args.map((a) => (a === undefined || a === null ? 'NULL' : typeof a === 'string' ? lit(a) : `${lit(JSON.stringify(a))}::jsonb`)).join(', ')});`;
}

export const nativeSql = {
  model(name: string, provider: string, options: Record<string, unknown> = {}, secretRef?: string | null, o: { ifNotExists?: boolean } = {}) {
    return `CREATE MODEL ${o.ifNotExists ? 'IF NOT EXISTS ' : ''}${ident(name)} PROVIDER ${ident(provider)}${withOpts(options)}${secretRef ? `\n  SECRET ${lit(secretRef)}` : ''};`;
  },

  memoryScope(name: string, options: Record<string, unknown> = {}, o: { ifNotExists?: boolean } = {}) {
    return `CREATE MEMORY SCOPE ${o.ifNotExists ? 'IF NOT EXISTS ' : ''}${ident(name)}${withOpts(options)};`;
  },

  /** A skill: its instructions, files and tools. Names have hyphens, so they are quoted. */
  skill(def: { name: string; description: string; body: string; tools?: string[]; files?: Record<string, string>; frontmatter?: Record<string, unknown>; [k: string]: any }) {
    const { name, description, body, tools = [], files = {}, frontmatter = {}, ...rest } = def;
    const opts = Object.fromEntries(Object.entries(rest).filter(([k, v]) => v !== undefined && v !== null && !(k === 'status' && v === 'active')));
    const parts = [`CREATE SKILL ${ident(name)}\n  DESCRIPTION ${lit(description)}`];
    if (tools.length) parts.push(`  TOOLS (${tools.map(ident).join(', ')})`);
    if (Object.keys(frontmatter).length) parts.push(`  FRONTMATTER ${jsonLit(frontmatter)}`);
    const w = withOpts(opts);
    if (w) parts.push(w.slice(1));
    for (const [path, content] of Object.entries(files)) parts.push(`  FILE ${lit(path)} AS ${dollar(content)}`);
    parts.push(`AS ${dollar(body)};`);
    return parts.join('\n');
  },

  tool(def: { name: string; kind: string; description?: string; params?: ParamLike[]; body?: string | null; target?: any; [k: string]: any }) {
    const { name, kind, description, params = [], body, target, ...rest } = def;
    const opts: Record<string, unknown> = { ...rest };
    let tgt = '';
    const t = target ? { ...target } : undefined;
    if (t) {
      if (kind === 'agent' && t.agent && Object.keys(t).length === 1) tgt = `TARGET AGENT ${ident(t.agent)}`;
      else if (kind === 'mcp' && t.server && Object.keys(t).every((k) => ['server', 'tool', 'idempotency_arg'].includes(k))) {
        tgt = `TARGET MCP ${ident(t.server)}.${ident(t.tool ?? name)}`;
        if (t.idempotency_arg) opts.idempotency_arg = t.idempotency_arg;
      } else if (kind === 'http' && t.url && Object.keys(t).every((k) => ['url', 'method', 'headers', 'body', 'select'].includes(k))) {
        tgt = `TARGET HTTP ${(t.method ?? 'GET').toUpperCase()} ${lit(t.url)}`;
        if (t.headers) opts.headers = t.headers;
        if (t.body) opts.body = t.body;
        if (t.select) opts.select = t.select;
      } else if (kind === 'function' && t.http?.url && Object.keys(t).every((k) => ['http', 'select'].includes(k))
                 && Object.keys(t.http).every((k) => ['url', 'method', 'signing_secret', 'headers'].includes(k))) {
        tgt = `TARGET HTTP ${(t.http.method ?? 'POST').toUpperCase()} ${lit(t.http.url)}`;
        if (t.http.signing_secret) opts.signing_secret = t.http.signing_secret;
        if (t.http.headers) opts.headers = t.http.headers;
        if (t.select) opts.select = t.select;
      } else if (kind === 'function' && t.lambda && Object.keys(t).every((k) => ['lambda', 'select'].includes(k))) {
        tgt = `TARGET LAMBDA ${lit(t.lambda)}`;
        if (t.select) opts.select = t.select;
      } else if (kind === 'function' && t.command && Object.keys(t).every((k) => ['command', 'cwd', 'env', 'inherit_env', 'select'].includes(k))) {
        tgt = `TARGET COMMAND ${lit(t.command)}`;
        for (const k of ['cwd', 'env', 'inherit_env', 'select']) if (t[k] !== undefined) opts[k] = t[k];
      } else tgt = `TARGET ${jsonLit(t)}`;
    }
    // Sandbox settings can be written flat. For code tools the proxy also uses a top-level timeout_ms
    // as the sandbox's, unless sandbox = JSON '…' gives its own: a different one stays in there.
    if (opts.sandbox && typeof opts.sandbox === 'object') {
      const sb = opts.sandbox as Record<string, unknown>;
      delete opts.sandbox;
      const rest2: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(sb)) {
        if (k === 'language' || k === 'memory_mb' || k === 'shadow_result') opts[k] = v;
        else if (k === 'timeout_ms' && kind === 'code' && opts.timeout_ms === v) { /* the top-level timeout_ms covers it */ }
        else rest2[k] = v;
      }
      if (Object.keys(rest2).length) opts.sandbox = rest2;
    }
    const lines = [`CREATE TOOL ${ident(name)} KIND ${kind}`];
    if (params.length) lines.push(`  PARAMS (${params.map((p) => field(p, p.required !== false)).join(', ')})`);
    if (description) lines.push(`  DESCRIPTION ${lit(description)}`);
    if (body) lines.push(`  AS ${dollar(body)}`);
    if (tgt) lines.push(`  ${tgt}`);
    return lines.join('\n') + withOpts(opts) + ';';
  },

  agent(def: { name: string; model: string; instructions: string; tools?: string[]; skills?: string[]; output_schema?: any; [k: string]: any }) {
    const { name, model, instructions, tools = [], skills = [], output_schema, ...opts } = def;
    const out = outputFields(output_schema);
    if (output_schema && out === null) {   // a schema the OUTPUT clause can't express: the function form
      const arr = `ARRAY[${tools.map(lit).join(', ')}]::text[]`;
      const o = { ...opts, ...(skills.length ? { skills } : {}) };
      return `SELECT agentsql.create_agent(${lit(name)}, ${lit(model)}, ${lit(instructions)}, ${arr},\n  ${lit(JSON.stringify(output_schema))}::jsonb, ${lit(JSON.stringify(o))}::jsonb);`;
    }
    const lines = [`CREATE AGENT ${ident(name)} MODEL ${ident(model)}`];
    if (tools.length) lines.push(`  TOOLS (${tools.map(ident).join(', ')})`);
    if (skills.length) lines.push(`  SKILLS (${skills.map(ident).join(', ')})`);
    lines.push(`  INSTRUCTIONS ${lit(instructions)}`);
    if (out) lines.push(`  OUTPUT (${out.join(', ')})`);
    return lines.join('\n') + withOpts(opts) + ';';
  },

  policy(def: { name: string; target: { kind: string; name?: string }; phase: string; check: string; on_fail?: string; phase_tool?: string;
                message?: string; approver_role?: string; approval_ttl?: string; priority?: number; inherit?: boolean; rule_scope?: string; [k: string]: any }) {
    const { name, target, phase, check, on_fail = 'deny', rule_scope, phase_tool, message, approver_role, approval_ttl, priority, inherit, ...rest } = def;
    const on = target.kind === 'all_agents' ? 'ON ALL AGENTS' : `ON ${target.kind.toUpperCase()} ${ident(target.name ?? '')}`;
    const when = phase === 'before_output' ? 'BEFORE OUTPUT' : phase === 'on_run_start' ? 'ON RUN START'
      : `BEFORE CALL${phase_tool && !(target.kind === 'tool' && target.name === phase_tool) ? ` OF ${ident(phase_tool)}` : ''}`;
    const lines = [`CREATE POLICY ${ident(name)} ${on} ${when}`, ...(rule_scope ? [`  USING RULES IN ${ident(rule_scope)}`] : []), `  CHECK (${check})`];
    if (on_fail === 'require_approval') lines.push(`  ELSE REQUIRE APPROVAL${approver_role ? ` FROM ${ident(approver_role)}` : ''}${approval_ttl ? ` WITHIN ${lit(approval_ttl)}` : ''}`);
    else if (on_fail === 'warn') lines.push('  ELSE WARN');
    if (message) lines.push(`  MESSAGE ${lit(message)}`);
    if (priority !== undefined && priority !== 100) lines.push(`  PRIORITY ${priority}`);
    const w: Record<string, unknown> = { ...rest };
    if (inherit === false) w.inherit = false;
    return lines.join('\n') + withOpts(w) + ';';
  },

  predicate(scope: string, name: string, d: PredicateDef) {
    const form = d.inverse_of ? ` INVERSE OF ${ident(d.inverse_of)}`
      : ` (subject ${ident(d.subject ?? '')}${d.object ? `, object ${ident(d.object)}${d.check ? ` CHECK IN (${d.check.map(lit).join(', ')})` : ''}` : ''})`;
    return `CREATE PREDICATE ${ident(name)}${form} IN ${ident(scope)}${d.many ? ' MANY' : ''}${d.fresh_for ? ` FRESH FOR ${lit(d.fresh_for)}` : ''}`
      + `${d.closed_when ? ` CLOSED WHEN ${ident(d.closed_when)}` : ''}${d.also_called?.length ? ` ALSO CALLED (${d.also_called.map(ident).join(', ')})` : ''}`
      + `${d.description ? ` DESCRIPTION ${lit(d.description)}` : ''};`;
  },
  rule(scope: string, name: string, rule: string) { return `CREATE INFERENCE RULE ${ident(name)} IN ${ident(scope)} AS ${dollar(rule)};`; },
  ruleTest(scope: string, rule: string, given: string, expect: string) {
    return `ADD TEST TO INFERENCE RULE ${ident(rule)} IN ${ident(scope)} GIVEN (${given}) EXPECT (${expect});`;
  },
  mapTool(scope: string, tool: string, subject: string, fields: FactField[]) {
    const f = fields.map((x) => `${ident(x.predicate)} = ${x.path !== undefined ? `${x.each ? 'EACH ' : ''}${lit(x.path)}` : value(x.value)}`);
    return `MAP TOOL ${ident(tool)} TO FACTS IN ${ident(scope)} SUBJECT ${subject.startsWith(':') ? subject : lit(subject)} (${f.join(', ')});`;
  },

  policyTest(policy: string, context: unknown, expected: 'pass' | 'fail') {
    return `ADD TEST TO POLICY ${ident(policy)} CONTEXT ${lit(JSON.stringify(context))} EXPECT ${expected.toUpperCase()};`;
  },

  run(agent: string, input: unknown, options: Record<string, unknown> = {}) {
    const inp = typeof input === 'string' ? lit(input) : `${lit(JSON.stringify(input))}::jsonb`;
    const opts = Object.entries(options).filter(([, v]) => v !== undefined && v !== '');
    return `RUN AGENT ${ident(agent)} WITH INPUT ${inp}${opts.length ? ` WITH (${opts.map(([k, v]) => `${k} = ${typeof v === 'string' && /^[a-z_]+$/.test(v) ? v : value(v)}`).join(', ')})` : ''};`;
  },

  approval(id: string, decision: 'approve' | 'deny', reason?: string, by?: string) {
    return `${decision.toUpperCase()} APPROVAL ${lit(id)}${reason ? ` BECAUSE ${lit(reason)}` : ''}${by ? ` BY ${lit(by)}` : ''};`;
  },

  agentBudget(agent: string, usd: number | null) { return `ALTER AGENT ${ident(agent)} SET BUDGET ${usd ?? 'NONE'};`; },
  attachSkill(skill: string, agent: string) { return `ATTACH SKILL ${ident(skill)} TO AGENT ${ident(agent)};`; },
  detachSkill(skill: string, agent: string) { return `DETACH SKILL ${ident(skill)} FROM AGENT ${ident(agent)};`; },
  cancel(runId: string, reason?: string) { return `CANCEL RUN ${lit(runId)}${reason ? ` BECAUSE ${lit(reason)}` : ''};`; },
  replay(runId: string, options: Record<string, unknown> = {}) {
    const o = Object.entries(options);
    return `REPLAY RUN ${lit(runId)}${o.length ? ` WITH (${o.map(([k, v]) => `${k} = ${typeof v === 'string' ? ident(v) : value(v)}`).join(', ')})` : ''};`;
  },

  // no native statements for these: the SQL functions
  dataset(name: string, description?: string) { return call('agentsql.create_dataset', [name, description ?? null]); },
  evalCase(dataset: string, input: unknown, expected: unknown, options: Record<string, unknown>) { return call('agentsql.add_case', [dataset, input, expected, options]); },
  scorer(name: string, kind: string, spec: unknown) { return call('agentsql.create_scorer', [name, kind, spec]); },
  evalDef(name: string, agent: string, dataset: string, scorers: unknown, threshold: number) {
    return `SELECT agentsql.create_eval(${lit(name)}, ${lit(agent)}, ${lit(dataset)}, ${lit(JSON.stringify(scorers))}::jsonb, ${threshold});`;
  },
};

/** OUTPUT (…) fields for a flat object schema; null when the schema has nesting the grammar can't express. */
function outputFields(schema: any): string[] | null | undefined {
  if (!schema) return undefined;
  if (schema.type !== 'object' || !schema.properties) return null;
  const required = new Set<string>(schema.required ?? []);
  const keys = Object.keys(schema).filter((k) => !['type', 'properties', 'required'].includes(k));
  if (keys.length) return null;
  const out: string[] = [];
  for (const [k, p] of Object.entries<any>(schema.properties)) {
    const extra = Object.keys(p).filter((x) => !['type', 'description', 'enum', 'items'].includes(x));
    if (extra.length || !SQL_TYPE[p.type] || !nativeItems(p)) return null;
    out.push(field({ name: k, type: p.type, description: p.description, enum: p.enum, items: p.items }, required.has(k)));
  }
  return out;
}

export type { Json };
