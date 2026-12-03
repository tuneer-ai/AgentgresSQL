/**
 * Renders a surface (Agentgres Apps, docs/apps.md): a screen stored as a spec over actions. Data comes from
 * the surface's read actions and buttons call its actions, all through the studio, which runs them as the
 * signed-in principal with no model (each is a run that passes the gate). Everything in a spec is shown as
 * text: no markup, no links, no scripts.
 */
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Radio, RefreshCw } from 'lucide-react';
import { api, auth } from './api';
import { Badge, Btn, ErrorBox, Spinner, useToast } from './ui';

export type Call = { action: string; label?: string; kind?: string; show_if?: Record<string, unknown>; args?: Record<string, unknown>; refresh?: string[]; confirm?: string; then?: { action: string; args?: Record<string, unknown> } };
export type Comp = { type: string; [k: string]: any };
export type Source = { state: string; ok?: boolean; result?: any; error?: string; message?: string };
type Surface = { name: string; version: number; title: string; description: string; spec: { title?: string; data?: Record<string, { action: string; args?: any; every?: number }>; root: Comp };
  params: Record<string, any>; pinned: boolean; status: string; drafts: number[] };

export const rowsOf = (s?: Source): any[] => (!s?.ok ? [] : Array.isArray(s.result) ? s.result : s.result == null ? [] : [s.result]);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
/** A value as text; a timestamp in the viewer's own time and words. */
export const cell = (v: unknown): string => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v)
  : typeof v === 'string' && ISO.test(v) ? new Date(v).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : String(v));
export const label = (field: string) => field.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

/** "$row.id" → the row's id; anything else as given ("$here.…" is filled in when the call is made). */
function resolveArgs(args: Record<string, unknown> | undefined, row?: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args ?? {})) out[k] = typeof v === 'string' && v.startsWith('$row.') ? row?.[v.slice(5)] : v;
  return out;
}
const wantsHere = (args: Record<string, unknown>) => Object.values(args).some((v) => v === '$here.lat' || v === '$here.lng');
/** "$here.lat" / "$here.lng" → where the viewer is (the browser asks them first). */
function here(): Promise<{ lat: number; lng: number }> {
  return new Promise((ok, no) => {
    if (!navigator.geolocation) return no(new Error('this browser cannot tell where you are'));
    navigator.geolocation.getCurrentPosition((p) => ok({ lat: p.coords.latitude, lng: p.coords.longitude }),
      (e) => no(new Error(`could not tell where you are: ${e.message}`)), { enableHighAccuracy: true, timeout: 10000, maximumAge: 30000 });
  });
}
async function fillHere(args: Record<string, unknown>) {
  if (!wantsHere(args)) return args;
  const h = await here();
  return Object.fromEntries(Object.entries(args).map(([k, v]) => [k, v === '$here.lat' ? h.lat : v === '$here.lng' ? h.lng : v]));
}

export function SurfaceView({ name, version, compact, fullScreen }: { name: string; version?: number; compact?: boolean; fullScreen?: boolean }) {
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

  // live: the studio says which sources read an entity that just changed; reload just those
  const [live, setLive] = useState(false);
  useEffect(() => {
    if (!s || !Object.keys(s.spec.data ?? {}).length) return;
    const t = auth.get();
    const es = new EventSource(`/api/live?surface=${encodeURIComponent(s.name)}${t ? `&token=${encodeURIComponent(t)}` : ''}`);
    es.addEventListener('ready', () => setLive(true));
    es.onmessage = (e) => { try { const m = JSON.parse(e.data); if (m.sources?.length) void load(m.sources); } catch { /* ignore */ } };
    es.onerror = () => setLive(false);
    return () => { es.close(); setLive(false); };
  }, [s, load]);
  // sources with "every": reload on a timer (connectors, whose data lives elsewhere)
  useEffect(() => {
    if (!s) return;
    const timers = Object.entries(s.spec.data ?? {}).filter(([, d]) => Number(d.every) >= 2)
      .map(([k, d]) => setInterval(() => { if (!document.hidden) void load([k]); }, Number(d.every) * 1000));
    return () => timers.forEach(clearInterval);
  }, [s, load]);

  const call = useCallback(async (c: Call, args: Record<string, unknown>, row?: Record<string, unknown>) => {
    if (!s) return false;
    if (c.confirm && !confirm(c.confirm)) return false;
    setBusy(c.action);
    try {
      args = await fillHere(args);
      const r = await api.a<Source & { run_id: string }>('surface_call', { name: s.name, version: s.version, action: c.action, args,
        then: c.then ? { action: c.then.action, args: await fillHere(resolveArgs(c.then.args, row)) } : undefined });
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
  const full = !compact && !!fullScreen;
  return <div className={`surface ${compact ? 'compact' : ''} ${full ? 'full' : ''}`}>
    <div className="sf-head">
      <div className="grow">
        <div className="sf-title">{s.spec.title || s.title}</div>
        {!compact && <div className="muted small">{s.description}</div>}
      </div>
      {live && <span className="sf-live" title="Updates as the data changes"><Radio size={13} /> live</span>}
      {s.pinned && !full && <Badge>pinned</Badge>}
      {s.status === 'draft' && <Badge kind="warn">draft v{s.version}</Badge>}
      <button className="icon-btn" title="Reload" onClick={() => void load()}><RefreshCw size={15} className={loading.size ? 'spin' : ''} /></button>
    </div>
    <Render c={s.spec.root} ctx={ctx} />
  </div>;
}

export type Ctx = { data: Record<string, Source>; loading: Set<string>; busy: string | null; call: (c: Call, args: Record<string, unknown>, row?: Record<string, unknown>) => Promise<boolean>; params: Record<string, any> };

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
    case 'cards': return <Cards c={c} ctx={ctx} />;
    case 'steps': { const r = rowsOf(ctx.data[c.rows])[0]; return <div><SourceState src={c.rows} ctx={ctx} />{r && <Steps steps={c.steps} value={r[c.field]} />}</div>; }
    case 'map': return <div><SourceState src={c.rows} ctx={ctx} /><Suspense fallback={<div className="sf-map" />}><MapView c={c} ctx={ctx} /></Suspense></div>;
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

/** A row's buttons. One whose action needs parameters the spec doesn't give asks for them first, inline. */
export function RowActions({ actions, row, ctx }: { actions?: Call[]; row: any; ctx: Ctx }) {
  const [asking, setAsking] = useState<number | null>(null);
  if (!actions?.length) return null;
  const missing = (a: Call) => {
    const p = ctx.params[a.action] ?? {};
    return ((p.required ?? []) as string[]).filter((k) => !(a.args && k in a.args)).map((k) => ({ name: k, ...(p.properties?.[k] ?? {}) }));
  };
  // show_if: only on rows in those states (an accept button on requested rides, complete on picked-up ones)
  const shown = actions.map((x, i) => [x, i] as const).filter(([x]) => !x.show_if || Object.entries(x.show_if).every(([f, v]) =>
    (Array.isArray(v) ? v : [v]).some((w) => cell(w) === cell(row?.[f]))));
  if (!shown.length) return null;
  const a = asking === null ? undefined : actions[asking];
  return <div className="sf-actions">
    {a ? <Ask a={a} fields={missing(a)} ctx={ctx} onCancel={() => setAsking(null)}
      onSubmit={async (extra) => { if (await ctx.call(a, { ...resolveArgs(a.args, row), ...extra }, row)) setAsking(null); }} />
      : shown.map(([x, i]) => <Btn key={i} sm kind={x.kind === 'danger' ? 'danger' : undefined} disabled={ctx.busy === x.action}
          onClick={() => missing(x).length ? setAsking(i) : void ctx.call(x, resolveArgs(x.args, row), row)}>{x.label ?? x.action}</Btn>)}
  </div>;
}

function Ask({ a, fields, ctx, onSubmit, onCancel }: { a: Call; fields: any[]; ctx: Ctx; onSubmit: (v: Record<string, unknown>) => void; onCancel: () => void }) {
  const [v, setV] = useState<Record<string, any>>({});
  const num = (f: any) => f.type === 'number' || f.type === 'integer';
  return <form className="sf-ask" onSubmit={(e) => { e.preventDefault();
    onSubmit(Object.fromEntries(fields.filter((f) => v[f.name] !== undefined && v[f.name] !== '').map((f) => [f.name, f.type === 'boolean' ? !!v[f.name] : num(f) ? Number(v[f.name]) : v[f.name]]))); }}>
    {fields.map((f, i) => f.enum
      ? <select key={f.name} className="input sm" autoFocus={i === 0} value={v[f.name] ?? ''} onChange={(e) => setV({ ...v, [f.name]: e.target.value })}>
          <option value="">{label(f.name)}…</option>{f.enum.map((o: unknown) => <option key={cell(o)} value={cell(o)}>{cell(o)}</option>)}</select>
      : f.type === 'boolean' ? <label key={f.name} className="small"><input type="checkbox" checked={!!v[f.name]} onChange={(e) => setV({ ...v, [f.name]: e.target.checked })} /> {label(f.name)}</label>
      : <input key={f.name} className="input sm" autoFocus={i === 0} type={num(f) ? 'number' : 'text'} step="any" placeholder={f.description ?? label(f.name)}
          value={v[f.name] ?? ''} onChange={(e) => setV({ ...v, [f.name]: e.target.value })} />)}
    <Btn sm kind="primary" type="submit" disabled={ctx.busy === a.action}>{a.label ?? a.action}</Btn>
    <Btn sm kind="ghost" type="button" onClick={onCancel}>Cancel</Btn>
  </form>;
}

/** A status stepper: the steps in order, those before the value done, the value current. */
export function Steps({ steps, value }: { steps: unknown[]; value: unknown }) {
  const at = steps.findIndex((x) => cell(x) === cell(value));
  return <div className={`sf-steps ${at < 0 ? 'off' : ''}`}>{steps.map((x, i) =>
    <div key={i} className={`sf-step ${at >= 0 && i < at ? 'done' : i === at ? 'now' : ''}`}><span className="dot" /><span className="small">{label(cell(x))}</span></div>)}
    {at < 0 && value != null && <Badge>{cell(value)}</Badge>}
  </div>;
}

function Cards({ c, ctx }: { c: Comp; ctx: Ctx }) {
  const rows = rowsOf(ctx.data[c.rows]);
  const fields = (c.fields ?? []) as { field: string; label?: string }[];
  return <div>
    <SourceState src={c.rows} ctx={ctx} />
    {ctx.data[c.rows]?.ok && (rows.length ? <div className="sf-cards">{rows.map((r, i) => <div key={r.id ?? i} className="card sf-c">
      <div className="sf-c-head"><div className="grow sf-c-title">{cell(r[c.title])}</div>{c.badge && r[c.badge] != null && <Badge>{label(cell(r[c.badge]))}</Badge>}</div>
      {c.subtitle && <div className="muted small">{cell(r[c.subtitle])}</div>}
      {c.steps && <Steps steps={c.steps.steps} value={r[c.steps.field]} />}
      {fields.length > 0 && <dl className="sf-kv">{fields.map((f) => r[f.field] == null || r[f.field] === '' ? null
        : <div key={f.field}><dt className="muted small">{f.label ?? label(f.field)}</dt><dd>{cell(r[f.field])}</dd></div>)}</dl>}
      <RowActions actions={c.row_actions} row={r} ctx={ctx} />
    </div>)}</div> : <div className="muted small sf-empty">{cell(c.empty ?? 'Nothing here.')}</div>)}
  </div>;
}

const MapView = lazy(() => import('./surface-map'));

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
