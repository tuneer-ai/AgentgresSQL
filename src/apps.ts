/**
 * AgentSQL Apps, phase A (docs/design/18-apps.md): running tools bound to an entity.
 *
 * An entity's table has row-level security for the agentsql_app role. Tools bound to it run their
 * statements in one transaction as that role, with the run's caller (or the agent's owner, for RUN AS
 * OWNER agents) as the viewer the row-level security sees, and the run's tenant. So a call sees and
 * changes only the rows its caller could, whoever wrote the tool.
 *
 *   kind sql, entity = …   its own SQL body, plus an optional ensures condition checked afterwards in
 *                          the same transaction (rolled back when it doesn't hold)
 *   kind entity            SQL that AgentSQL writes from the tool's target: insert, update, delete, get
 *                          or list; values come only from parameters or literals in the definition
 */
import type { Db, TxQuery } from './db.js';
import type { ToolDef } from './types.js';
import type { ToolContext, ToolResult } from './tools.js';

export interface EntityColumn { name: string; type: string; primary_key?: boolean; not_null?: boolean; default?: unknown; check_in?: unknown[]; description?: string }
export interface EntityDef { name: string; version: number; schema: string; table: string; columns: EntityColumn[]; writable: boolean }

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** Who a tool call acts for: the identity the run acts with. */
export function viewerOf(run: { acting_as?: string | null; invoker?: string | null }): string | null {
  return run.acting_as ?? run.invoker ?? null;
}

/** Run `fn` in one transaction as agentsql_app, with the run's tenant and viewer. */
export async function asApp<T>(db: Db, run: { tenant_id: string; acting_as?: string | null; invoker?: string | null; input?: unknown },
                               readOnly: boolean, fn: (q: TxQuery) => Promise<T>): Promise<T> {
  if (!db.transaction) throw new EntityError('config', 'this database connection can\'t run entity tools (it has no transactions)');
  return db.transaction(async (q) => {
    // set before the role switch: these are what the entity's row-level security reads
    await q(`SELECT set_config('agentsql.tenant_id', $1, true), set_config('agentsql_app.viewer', $2, true), set_config('agentsql_app.depth', $3, true)`,
            [run.tenant_id, viewerOf(run) ?? '', String(Number((run as any).input?.depth) || 0)]);
    await q('SET LOCAL ROLE agentsql_app');
    return fn(q);
  }, { readOnly });
}

export class EntityError extends Error {
  constructor(public cls: string, message: string) { super(message); }
}

/** :name placeholders → $n, with the values: tool parameters first, then the extras (e.g. result). */
export function bindNamed(sql: string, values: (name: string) => unknown): { sql: string; params: unknown[] } {
  const names: string[] = [];
  const out = sql.replace(/(?<!:):([a-zA-Z_][a-zA-Z0-9_]*)/g, (_m, n) => {
    let i = names.indexOf(n);
    if (i < 0) { names.push(n); i = names.length - 1; }
    return `$${i + 1}`;
  });
  return { sql: out, params: names.map((n) => { const v = values(n); return v !== null && typeof v === 'object' ? JSON.stringify(v) : v ?? null; }) };
}

/** Check a sql tool's ensures condition inside its transaction. Throws when it doesn't hold. */
export async function checkEnsures(q: TxQuery, tool: ToolDef, args: Record<string, unknown>, rows: unknown[]) {
  if (!tool.ensures) return;
  const b = bindNamed(tool.ensures, (n) => (n === 'result' ? rows : args[n]));
  const r = await q(`SELECT (${b.sql})::boolean AS ok`, b.params);
  if (r.rows[0]?.ok !== true) throw new EntityError('ensures', `${tool.name}: its ensures condition does not hold afterwards (${tool.ensures}); nothing was changed`);
}

/** A value for a column, cast to the column's type: $n::type, or built from a JSON array for arrays. */
function placeholder(i: number, type: string): string {
  if (type.endsWith('[]')) return `(SELECT coalesce(array_agg(x), '{}')::${type} FROM jsonb_array_elements_text($${i}::jsonb) x)`;
  return `$${i}::${type}`;
}

/** The SQL an entity tool runs, and its parameters. */
export function entitySql(tool: ToolDef, def: EntityDef, args: Record<string, unknown>): { sql: string; params: unknown[]; op: string } {
  const t = tool.target ?? {};
  const op: string = t.op;
  const cols = new Map(def.columns.map((c) => [c.name, c]));
  const params: unknown[] = [];
  const table = `${ident(def.schema)}.${ident(def.table)}`;
  const SPECIAL: Record<string, string> = { $viewer: 'agentsql_app.viewer()', $now: 'now()' };
  // a value from the definition: ":param" takes the argument (undefined when it wasn't given), "$viewer" and
  // "$now" are SQL of their own, anything else is a literal
  const valueOf = (v: unknown): unknown => (typeof v === 'string' && v.startsWith(':') ? args[v.slice(1)] : v);
  const push = (v: unknown) => { params.push(v !== null && typeof v === 'object' ? JSON.stringify(v) : v ?? null); return params.length; };
  const bind = (col: string, v: unknown) => {
    const c = cols.get(col);
    if (!c) throw new EntityError('definition', `${tool.name}: entity ${def.name} has no column ${col}`);
    if (typeof v === 'string' && v in SPECIAL) return `(${SPECIAL[v]})::${c.type}`;
    return placeholder(push(v), c.type);
  };
  // :param inside an expression (compute): bound as a parameter
  const expr = (e: string) => e.replace(/(?<!:):([a-zA-Z_][a-zA-Z0-9_]*)/g, (_m, n) => `$${push(args[n])}`);
  const eq = (col: string, v: unknown) => (v === null ? `${ident(col)} IS NULL` : `${ident(col)} = ${bind(col, v)}`);
  const keyWhere = () => {
    const key = (t.key as string[]).map((k) => {
      if (args[k] === undefined || args[k] === null) throw new EntityError('invalid_args', `${tool.name} needs ${k} (the key of the row)`);
      return `${ident(k)} = ${bind(k, args[k])}`;
    });
    // when: only if the row is in this state
    const when = Object.entries(t.when ?? {}).map(([c, v]) => eq(c, valueOf(v)));
    return [...key, ...when].join(' AND ');
  };
  // set: an omitted parameter leaves the column alone (its default on insert, its value on update)
  const setPairs = () => Object.entries(t.set ?? {}).map(([c, v]) => [c, valueOf(v)] as const).filter(([, v]) => v !== undefined);

  if (op === 'insert') {
    const pairs = setPairs();
    if (!pairs.length) return { sql: `INSERT INTO ${table} DEFAULT VALUES RETURNING *`, params, op };
    const names = pairs.map(([c]) => ident(c)).join(', ');
    const vals = pairs.map(([c, v]) => bind(c, v)).join(', ');
    return { sql: `INSERT INTO ${table} (${names}) VALUES (${vals}) RETURNING *`, params, op };
  }
  if (op === 'update') {
    const sets = [...setPairs().map(([c, v]) => `${ident(c)} = ${bind(c, v)}`),
      ...Object.entries<string>(t.compute ?? {}).map(([c, e]) => `${ident(c)} = (${expr(e)})::${cols.get(c)?.type ?? 'text'}`)];
    if (!sets.length) throw new EntityError('invalid_args', `${tool.name}: nothing to change (give at least one of ${Object.keys(t.set ?? {}).join(', ')})`);
    return { sql: `UPDATE ${table} SET ${sets.join(', ')} WHERE ${keyWhere()} RETURNING *`, params, op };
  }
  if (op === 'delete') return { sql: `DELETE FROM ${table} WHERE ${keyWhere()} RETURNING *`, params, op };
  if (op === 'get') return { sql: `SELECT * FROM ${table} WHERE ${keyWhere()} LIMIT 1`, params, op };
  if (op === 'list' || op === 'claim') {
    // an omitted (or null) parameter doesn't filter
    const where = Object.entries(t.filter ?? {}).map(([c, v]) => [c, valueOf(v)] as const)
      .filter(([, v]) => v !== undefined && v !== null).map(([c, v]) => eq(c, v));
    const q = t.search ? valueOf(t.search.query) : undefined;
    if (typeof q === 'string' && q.trim()) {
      const p = push(`%${q.trim().replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
      where.push(`(${(t.search.columns as string[]).map((c) => `${ident(c)}::text ILIKE $${p}`).join(' OR ')})`);
    }
    let dist = '';
    if (t.near) {
      const lat = valueOf(t.near.lat), lng = valueOf(t.near.lng), within = t.near.within_km === undefined ? undefined : valueOf(t.near.within_km);
      if (lat === undefined || lat === null || lng === undefined || lng === null) throw new EntityError('invalid_args', `${tool.name} needs a location (${t.near.lat}, ${t.near.lng})`);
      const a = `$${push(Number(lat))}::float8`, b = `$${push(Number(lng))}::float8`;
      const la = `${ident(t.near.lat_column)}::float8`, lo = `${ident(t.near.lng_column)}::float8`;
      // great-circle distance in km (haversine): no extension needed
      dist = `(6371 * 2 * asin(sqrt(power(sin(radians(${la} - ${a}) / 2), 2) + cos(radians(${a})) * cos(radians(${la})) * power(sin(radians(${lo} - ${b}) / 2), 2))))`;
      where.push(`${la} IS NOT NULL AND ${lo} IS NOT NULL`);
      if (within !== undefined && within !== null) where.push(`${dist} <= $${push(Number(within))}::float8`);
    }
    const order = t.order_by ? ` ORDER BY ${ident(t.order_by)}${t.descending ? ' DESC' : ''}` : dist ? ` ORDER BY ${dist}` : '';
    if (op === 'claim') {
      // the row: the first that matches, skipping rows another call is taking at this moment; then change it
      where.push(...Object.entries(t.when ?? {}).map(([c, v]) => eq(c, valueOf(v))));
      const sets = [...setPairs().map(([c, v]) => `${ident(c)} = ${bind(c, v)}`),
        ...Object.entries<string>(t.compute ?? {}).map(([c, e]) => `${ident(c)} = (${expr(e)})::${cols.get(c)?.type ?? 'text'}`)];
      const key = (def.columns.filter((c) => c.primary_key).map((c) => c.name));
      if (!key.length) throw new EntityError('definition', `${tool.name}: entity ${def.name} has no key to claim rows by`);
      // the picked row's columns get names of their own, so compute expressions can't mistake them for the row's
      const on = key.map((k, i) => `x.${ident(k)} = pick._pick_${i}`).join(' AND ');
      return { sql: `WITH pick AS (SELECT ${key.map((k, i) => `${ident(k)} AS _pick_${i}`).join(', ')}${dist ? `, ${dist} AS _pick_d` : ''} FROM ${table}${where.length ? ` WHERE ${where.join(' AND ')}` : ''}${order} LIMIT 1 FOR UPDATE SKIP LOCKED)
        UPDATE ${table} x SET ${sets.join(', ')} FROM pick WHERE ${on} RETURNING x.*${dist ? ', round(pick._pick_d::numeric, 2) AS distance_km' : ''}`, params, op };
    }
    const limit = Math.min(Math.max(Number(t.limit) || 100, 1), 1000);
    const select = dist ? `*, round(${dist}::numeric, 2) AS distance_km` : '*';
    return { sql: `SELECT ${select} FROM ${table}${where.length ? ` WHERE ${where.join(' AND ')}` : ''}${order} LIMIT ${limit}`, params, op };
  }
  throw new EntityError('definition', `${tool.name}: unknown op ${op}`);
}

/** Runs entity tools (kind entity). */
export class EntityToolAdapter {
  async execute(tool: ToolDef, args: Record<string, any>, ctx: ToolContext): Promise<ToolResult> {
    const def = tool.entity_def as EntityDef | undefined;
    if (!def) return { ok: false, error: { class: 'definition', message: `${tool.name}: entity ${tool.entity} no longer exists`, retryable: false } };
    if (tool.target?.op === 'steps') return runWorkflow(tool, args ?? {}, ctx);
    try {
      const { sql, params, op } = entitySql(tool, def, args ?? {});
      const rows = await asApp(ctx.db, ctx.run, tool.side_effect !== 'write', async (q) => (await q(sql, params)).rows);
      if (op === 'claim') {
        if (!rows.length) return { ok: false, error: { class: 'not_found', retryable: false, message: `${tool.name}: no ${def.name} to take right now (none matches, or you may not change those that do)` } };
        return { ok: true, result: rows[0] };
      }
      if (op === 'get' || op === 'update' || op === 'delete') {
        if (!rows.length) {
          return { ok: false, error: { class: 'not_found', retryable: false,
            message: `${tool.name}: no ${def.name} with that key${op === 'get' ? '' : ' that you may change'}${tool.target?.when ? ` in that state (${Object.entries(tool.target.when).map(([k, v]) => `${k} = ${v}`).join(', ')})` : ''}` } };
        }
        return { ok: true, result: rows[0] };
      }
      return { ok: true, result: op === 'insert' ? rows[0] : rows };
    } catch (e) {
      return { ok: false, error: entityError(e) };
    }
  }
}

/**
 * A workflow (target op "steps"): its steps' actions, run one after another in one transaction as the caller,
 * all or nothing. Returns the result step's row(s), or every step's.
 */
async function runWorkflow(tool: ToolDef, args: Record<string, any>, ctx: ToolContext): Promise<ToolResult> {
  const steps = (tool.target.steps ?? []) as { name?: string; action: string; args?: Record<string, unknown>; foreach?: string }[];
  const names = [...new Set(steps.map((x) => x.action))];
  // the steps' actions as they are now (the executor's connection reads the catalog; the steps run as the caller)
  const defs = new Map<string, ToolDef>((await ctx.db.query(`SELECT t.*, agentsql.entity_def(t.tenant_id, t.entity) AS entity_def
      FROM agentsql.tools t WHERE t.tenant_id = $1 AND t.name = ANY ($2) AND t.is_current AND t.kind = 'entity'`, [ctx.run.tenant_id, names])).rows
    .map((r: any) => [r.name, r as ToolDef]));
  for (const n of names) {
    const d = defs.get(n);
    if (!d || !d.entity_def || d.target?.op === 'steps') return { ok: false, error: { class: 'definition', retryable: false, message: `${tool.name}: step action ${n} no longer exists` } };
  }
  const out: Record<string, unknown> = {};
  const pick = (v: unknown, item?: Record<string, unknown>): unknown => {
    if (typeof v !== 'string') return v;
    if (v.startsWith(':')) return args[v.slice(1)];
    if (v.startsWith('$item.')) return item?.[v.slice(6)];
    if (v.startsWith('$steps.')) {
      const [, step, field] = v.split('.');
      const r = out[step];
      return (Array.isArray(r) ? r[0] : r as any)?.[field];   // a list step: its first row
    }
    return v;   // a value, "$viewer" or "$now" (entitySql knows those two)
  };
  try {
    await asApp(ctx.db, ctx.run, tool.side_effect !== 'write', async (q) => {
      for (const [i, st] of steps.entries()) {
        const name = st.name ?? `step${i + 1}`;
        const d = defs.get(st.action)!;
        const items: (Record<string, unknown> | undefined)[] = st.foreach === undefined ? [undefined]
          : (() => { const l = st.foreach.startsWith(':') ? args[st.foreach.slice(1)] : out[st.foreach.split('.')[1]];
                     if (!Array.isArray(l)) throw new EntityError('invalid_args', `${tool.name}: step ${name} runs for each item of ${st.foreach}, which isn't a list`);
                     return l as Record<string, unknown>[]; })();
        const results: unknown[] = [];
        for (const item of items) {
          const a: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(st.args ?? {})) a[k] = pick(v, item);
          const { sql, params, op } = entitySql(d, d.entity_def as EntityDef, a);
          const rows = (await q(sql, params)).rows;
          if (['get', 'update', 'delete', 'claim'].includes(op) && !rows.length) {
            throw new EntityError('not_found', `${tool.name}: step ${name} (${d.name}) found no ${d.entity}${item ? ` for ${JSON.stringify(item).slice(0, 120)}` : ''} that it may ${op === 'get' ? 'read' : 'change'}${d.target?.when ? ' in that state' : ''}; nothing was changed`);
          }
          results.push(op === 'list' ? rows : rows[0]);
        }
        out[name] = st.foreach === undefined ? results[0] : results;
      }
    });
    return { ok: true, result: tool.target.result ? out[tool.target.result] : out };
  } catch (e) {
    return { ok: false, error: entityError(e) };
  }
}

export function entityError(e: unknown): { class: string; message: string; retryable: boolean } {
  if (e instanceof EntityError) return { class: e.cls, message: e.message, retryable: false };
  const msg = e instanceof Error ? e.message : String(e);
  // a deployment that hasn't let the executor's role switch to agentsql_app
  if (/permission denied to set role "agentsql_app"/i.test(msg)) {
    return { class: 'config', retryable: false,
      message: 'entity tools run as the agentsql_app role, and this connection\'s role may not switch to it: GRANT agentsql_app TO <the executor\'s role>' };
  }
  // a column's allowed values or bounds
  const chk = /violates check constraint "([^"]+)"/i.exec(msg);
  if (chk) return { class: 'invalid_args', message: `not allowed: a value would be outside what its column allows (${chk[1].replace(/_check\d*$/, '')}: its allowed values, min or max)`, retryable: false };
  if (/violates not-null constraint/i.test(msg)) return { class: 'invalid_args', message: `missing a value: ${/column "([^"]+)"/.exec(msg)?.[1] ?? ''} is required`, retryable: false };
  // what row-level security refused, said plainly
  if (/row-level security/i.test(msg)) return { class: 'not_allowed', message: `not allowed: ${msg}`, retryable: false };
  return { class: 'sql', message: msg, retryable: false };
}

// ---------------------------------------------------------------- surfaces (phase B)

/** What a surface's action call came to. */
export interface SurfaceCallResult {
  run_id: string;
  /** done: it ran (ok tells how); waiting: it needs an approval first; pending: no executor finished it in time */
  state: 'done' | 'waiting' | 'pending';
  ok?: boolean;
  result?: unknown;
  error?: string;
  message?: string;
}

/**
 * Call one of a surface's actions as the connection's principal: a direct run (no model) that passes the
 * gate like any tool call. With an executor in this process the run is executed right away; otherwise
 * this waits for another executor, up to timeoutMs.
 */
export async function callSurfaceAction(client: { sql: (q: string, p?: unknown[]) => Promise<{ rows: any[] }>; waitFor: (id: string, o: any) => Promise<any>; getRun: (id: string) => Promise<any> },
                                        surface: string, action: string, args: Record<string, unknown>,
                                        opts: { executor?: { runOne(id: string, o?: any): Promise<unknown> }; version?: number; timeoutMs?: number;
                                                then?: { action: string; args?: Record<string, unknown> } } = {}): Promise<SurfaceCallResult> {
  const id = (await client.sql('SELECT agentsql.call_surface_action($1, $2, $3, $4, $5) AS id',
    [surface, action, JSON.stringify(args ?? {}), opts.version ?? null, opts.then ? JSON.stringify(opts.then) : null])).rows[0].id as string;
  if (opts.executor) await opts.executor.runOne(id, { claimRetries: 20, retryDelayMs: 25 });
  const r = opts.executor ? await client.getRun(id) : await client.waitFor(id, { timeoutMs: opts.timeoutMs ?? 15000, stopOnWaiting: true });
  if (r.status === 'waiting') return { run_id: id, state: 'waiting', message: 'waiting for an approval' };
  if (r.status === 'succeeded') {
    const o = r.output ?? {};
    return { run_id: id, state: 'done', ok: o.ok === true, result: o.result, error: o.error, message: o.message };
  }
  if (['failed', 'cancelled', 'budget_exceeded', 'timed_out'].includes(r.status)) return { run_id: id, state: 'done', ok: false, error: r.status, message: r.error ?? r.status };
  return { run_id: id, state: 'pending' };
}
