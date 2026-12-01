/**
 * Renders a surface (AgentSQL Apps, docs/apps.md): a screen stored as a spec over actions. Data comes from
 * the surface's read actions and buttons call its actions, all through the studio, which runs them as the
 * signed-in principal with no model (each is a run that passes the gate). Everything in a spec is shown as
 * text: no markup, no links, no scripts.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';
import { api } from './api';
import { Badge, Btn, ErrorBox, Spinner, useToast } from './ui';

type Call = { action: string; label?: string; args?: Record<string, unknown>; refresh?: string[]; confirm?: string; then?: { action: string; args?: Record<string, unknown> } };
type Comp = { type: string; [k: string]: any };
type Source = { state: string; ok?: boolean; result?: any; error?: string; message?: string };
type Surface = { name: string; version: number; title: string; description: string; spec: { title?: string; data?: Record<string, { action: string; args?: any }>; root: Comp };
  params: Record<string, any>; pinned: boolean; status: string; drafts: number[] };

const rowsOf = (s?: Source): any[] => (!s?.ok ? [] : Array.isArray(s.result) ? s.result : s.result == null ? [] : [s.result]);
const cell = (v: unknown): string => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
const label = (field: string) => field.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

/** "$row.id" → the row's id; anything else as given. */
function resolveArgs(args: Record<string, unknown> | undefined, row?: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args ?? {})) out[k] = typeof v === 'string' && v.startsWith('$row.') ? row?.[v.slice(5)] : v;
  return out;
}

export function SurfaceView({ name, version, compact }: { name: string; version?: number; compact?: boolean }) {
  const toast = useToast();
  const [s, setS] = useState<Surface>();
  const [error, setError] = useState<string>();
  const [data, setData] = useState<Record<string, Source>>({});
  const [loading, setLoading] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    setS(undefined); setError(undefined); setData({});
    api.q<Surface>('surface', { name, version }).then(setS, (e) => setError(e.message));
  }, [name, version]);

  const load = useCallback(async (sources?: string[]) => {
    if (!s) return;
    const names = sources ?? Object.keys(s.spec.data ?? {});
    if (!names.length) return;
    setLoading((l) => new Set([...l, ...names]));
    try {
      const r = await api.a<{ data: Record<string, Source> }>('surface_data', { name: s.name, version: s.version, sources: names });
      setData((d) => ({ ...d, ...r.data }));
    } catch (e: any) { setError(e.message); }
    finally { setLoading((l) => new Set([...l].filter((x) => !names.includes(x)))); }
  }, [s]);
  useEffect(() => { void load(); }, [load]);

  const call = useCallback(async (c: Call, args: Record<string, unknown>, row?: Record<string, unknown>) => {
    if (!s) return false;
    if (c.confirm && !confirm(c.confirm)) return false;
    setBusy(c.action);
    try {
      const r = await api.a<Source & { run_id: string }>('surface_call', { name: s.name, version: s.version, action: c.action, args,
        then: c.then ? { action: c.then.action, args: resolveArgs(c.then.args, row) } : undefined });
      if (r.state === 'waiting') toast(`${c.label ?? c.action}: waiting for an approval`);
      else if (r.state === 'pending') toast(`${c.label ?? c.action}: started; no executor has finished it yet`);
      else if (!r.ok) { toast(`${c.label ?? c.action}: ${r.message ?? r.error ?? 'failed'}`, 'bad'); return false; }
      else toast(`${c.label ?? c.action}: done`, 'good');
      await load(c.refresh ?? Object.keys(s.spec.data ?? {}));
      return true;
    } catch (e: any) { toast(e.message, 'bad'); return false; }
    finally { setBusy(null); }
  }, [s, load, toast]);

  if (error) return <ErrorBox error={error} />;
  if (!s) return <Spinner />;
  const ctx: Ctx = { data, loading, busy, call, params: s.params ?? {} };
  return <div className={`surface ${compact ? 'compact' : ''}`}>
    <div className="sf-head">
      <div className="grow">
        <div className="sf-title">{s.spec.title || s.title}</div>
        {!compact && <div className="muted small">{s.description}</div>}
      </div>
      {s.pinned && <Badge>pinned</Badge>}
      {s.status === 'draft' && <Badge kind="warn">draft v{s.version}</Badge>}
      <button className="icon-btn" title="Reload" onClick={() => void load()}><RefreshCw size={15} className={loading.size ? 'spin' : ''} /></button>
    </div>
    <Render c={s.spec.root} ctx={ctx} />
  </div>;
}

type Ctx = { data: Record<string, Source>; loading: Set<string>; busy: string | null; call: (c: Call, args: Record<string, unknown>, row?: Record<string, unknown>) => Promise<boolean>; params: Record<string, any> };

function Render({ c, ctx }: { c: Comp; ctx: Ctx }): ReactNode {
  const kids = (c.children ?? []) as Comp[];
  switch (c.type) {
    case 'column': return <div className="sf-col">{kids.map((k, i) => <Render key={i} c={k} ctx={ctx} />)}</div>;
    case 'row': return <div className="sf-row">{kids.map((k, i) => <Render key={i} c={k} ctx={ctx} />)}</div>;
    case 'card': return <div className="card sf-card">{c.title && <div className="sf-card-title">{cell(c.title)}</div>}<div className="sf-col">{kids.map((k, i) => <Render key={i} c={k} ctx={ctx} />)}</div></div>;
    case 'heading': { const H = (`h${Math.min(Math.max(Number(c.level) || 2, 1), 4) + 1}`) as 'h2'; return <H className="sf-heading">{cell(c.text)}</H>; }
    case 'text': return <p className="sf-text">{cell(c.text)}</p>;
    case 'badge': return <span><Badge>{cell(c.text)}</Badge></span>;
    case 'stat': return <Stat c={c} ctx={ctx} />;
    case 'table': return <Table c={c} ctx={ctx} />;
    case 'list': return <List c={c} ctx={ctx} />;
    case 'form': return <Form c={c} ctx={ctx} />;
    case 'button': return <span><Btn sm kind={c.kind === 'danger' ? 'danger' : 'primary'} disabled={ctx.busy === c.action} onClick={() => void ctx.call(c as unknown as Call, resolveArgs(c.args))}>{cell(c.label)}</Btn></span>;
    default: return <div className="err small">Unknown component {cell(c.type)}</div>;
  }
}

function SourceState({ src, ctx }: { src: string; ctx: Ctx }) {
  const d = ctx.data[src];
  if (!d) return ctx.loading.has(src) ? <div className="muted small">Loading…</div> : null;
  if (d.state === 'waiting') return <div className="muted small">Waiting for an approval to read this.</div>;
  if (!d.ok) return <ErrorBox error={d.message ?? d.error ?? 'could not load'} />;
  return null;
}

function RowActions({ actions, row, ctx }: { actions?: Call[]; row: any; ctx: Ctx }) {
  if (!actions?.length) return null;
  return <div className="sf-actions">{actions.map((a, i) =>
    <Btn key={i} sm disabled={ctx.busy === a.action} onClick={() => void ctx.call(a, resolveArgs(a.args, row), row)}>{a.label ?? a.action}</Btn>)}</div>;
}

function Table({ c, ctx }: { c: Comp; ctx: Ctx }) {
  const rows = rowsOf(ctx.data[c.rows]);
  const cols = (c.columns ?? []) as { field: string; label?: string }[];
  return <div>
    <SourceState src={c.rows} ctx={ctx} />
    {ctx.data[c.rows]?.ok && (rows.length ? <table className="t">
      <thead><tr>{cols.map((k) => <th key={k.field}>{k.label ?? label(k.field)}</th>)}{c.row_actions?.length ? <th /> : null}</tr></thead>
      <tbody>{rows.map((r, i) => <tr key={r.id ?? i}>{cols.map((k) => <td key={k.field}>{cell(r[k.field])}</td>)}
        {c.row_actions?.length ? <td style={{ textAlign: 'right' }}><RowActions actions={c.row_actions} row={r} ctx={ctx} /></td> : null}</tr>)}</tbody>
    </table> : <div className="muted small sf-empty">{cell(c.empty ?? 'Nothing here.')}</div>)}
  </div>;
}

function List({ c, ctx }: { c: Comp; ctx: Ctx }) {
  const rows = rowsOf(ctx.data[c.rows]);
  return <div>
    <SourceState src={c.rows} ctx={ctx} />
    {ctx.data[c.rows]?.ok && (rows.length ? <div className="sf-list">{rows.map((r, i) => <div key={r.id ?? i} className="sf-item">
      <div className="grow"><div>{cell(r[c.title])}</div>{c.subtitle && <div className="muted small">{cell(r[c.subtitle])}</div>}</div>
      {c.badge && r[c.badge] != null && <Badge>{cell(r[c.badge])}</Badge>}
      <RowActions actions={c.row_actions} row={r} ctx={ctx} />
    </div>)}</div> : <div className="muted small sf-empty">{cell(c.empty ?? 'Nothing here.')}</div>)}
  </div>;
}

function Stat({ c, ctx }: { c: Comp; ctx: Ctx }) {
  const rows = rowsOf(ctx.data[c.rows]);
  const nums = rows.map((r) => Number(r[c.field])).filter((n) => Number.isFinite(n));
  const agg = c.agg ?? 'count';
  const v = agg === 'count' ? rows.length : !nums.length ? null : agg === 'sum' ? nums.reduce((a, b) => a + b, 0)
    : agg === 'avg' ? nums.reduce((a, b) => a + b, 0) / nums.length : agg === 'min' ? Math.min(...nums) : Math.max(...nums);
  return <div className="card sf-stat"><div className="muted small">{cell(c.label)}</div>
    <div className="sf-stat-v">{ctx.data[c.rows]?.ok ? (v === null ? '—' : Math.round(v * 100) / 100) : '…'}</div></div>;
}

function Form({ c, ctx }: { c: Comp; ctx: Ctx }) {
  // fields as listed, or the action's parameters
  const fields = useMemo(() => (c.fields as any[] | undefined) ?? Object.entries<any>(ctx.params[c.action]?.properties ?? {})
    .map(([name, p]) => ({ name, label: p.description ? `${label(name)} (${p.description})` : label(name),
      input: p.type === 'boolean' ? 'checkbox' : p.type === 'number' || p.type === 'integer' ? 'number' : p.enum ? 'select' : 'text', options: p.enum })), [c, ctx.params]);
  const types = ctx.params[c.action]?.properties ?? {};
  const [v, setV] = useState<Record<string, any>>({});
  const submit = async () => {
    const args: Record<string, unknown> = { ...resolveArgs(c.args) };
    for (const f of fields) {
      const x = v[f.name];
      if (x === undefined || x === '') continue;
      args[f.name] = f.input === 'checkbox' ? !!x : f.input === 'number' || ['number', 'integer'].includes(types[f.name]?.type) ? Number(x) : x;
    }
    if (await ctx.call(c as unknown as Call, args)) setV({});
  };
  return <form className="card sf-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
    {c.title && <div className="sf-card-title">{cell(c.title)}</div>}
    {fields.map((f) => <label key={f.name} className="sf-field"><span className="small muted">{cell(f.label ?? label(f.name))}</span>
      {f.input === 'textarea' ? <textarea className="input" value={v[f.name] ?? ''} onChange={(e) => setV({ ...v, [f.name]: e.target.value })} />
        : f.input === 'checkbox' ? <input type="checkbox" checked={!!v[f.name]} onChange={(e) => setV({ ...v, [f.name]: e.target.checked })} />
        : f.input === 'select' ? <select className="input" value={v[f.name] ?? ''} onChange={(e) => setV({ ...v, [f.name]: e.target.value })}>
            <option value="" />{(f.options ?? []).map((o: unknown) => <option key={cell(o)} value={cell(o)}>{cell(o)}</option>)}</select>
        : <input className="input" type={f.input === 'number' ? 'number' : f.input === 'date' ? 'date' : 'text'} value={v[f.name] ?? ''} onChange={(e) => setV({ ...v, [f.name]: e.target.value })} />}
    </label>)}
    <div><Btn kind="primary" sm type="submit" disabled={ctx.busy === c.action}>{cell(c.submit ?? 'Submit')}</Btn></div>
  </form>;
}
