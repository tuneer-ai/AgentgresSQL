/**
 * Renders a surface (AgentSQL Apps, docs/apps.md): a screen, or an app of pages, stored as a spec over actions.
 * Data comes from the surface's read actions and buttons call its actions, all through the studio, which runs
 * them as the signed-in principal with no model (each is a run that passes the gate). How it looks comes from
 * the spec's theme and each component's fixed style choices. Everything in a spec is shown as text: no
 * markup, no scripts; images only from https addresses.
 */
import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowLeft, Radio, RefreshCw } from 'lucide-react';
import { api, auth } from './api';
import { Badge, Btn, ErrorBox, Spinner, useToast } from './ui';

export type Call = { action?: string; label?: string; kind?: string; show_if?: Record<string, unknown>; args?: Record<string, unknown>; refresh?: string[];
  confirm?: string; then?: { action: string; args?: Record<string, unknown> }; open?: string; open_args?: Record<string, unknown> };
export type Comp = { type: string; [k: string]: any };
export type Source = { state: string; ok?: boolean; result?: any; error?: string; message?: string };
type DataSpec = Record<string, { action: string; args?: any; every?: number }>;
type Page = { title: string; data?: DataSpec; root: Comp; params?: string[]; icon?: string; nav?: boolean };
type Theme = { accent?: string; background?: string; surface?: string; text?: string; muted?: string; border?: string; mode?: 'light' | 'dark' | 'auto';
  radius?: string; density?: string; font?: string; width?: string; header?: boolean; logo?: string; subtitle?: string };
type Spec = { title?: string; theme?: Theme; data?: DataSpec; root?: Comp; pages?: Record<string, Page>; home?: string; menu?: string[]; nav?: 'tabs' | 'sidebar' | 'bottom' | 'none' };
type Surface = { name: string; version: number; title: string; description: string; spec: Spec; params: Record<string, any>; pinned: boolean; status: string; drafts: number[] };

export const rowsOf = (s?: Source): any[] => (!s?.ok ? [] : Array.isArray(s.result) ? s.result : s.result == null ? [] : [s.result]);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
/** A value as text; a timestamp in the viewer's own time and words. */
export const cell = (v: unknown): string => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v)
  : typeof v === 'string' && ISO.test(v) ? new Date(v).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : String(v));
export const label = (field: string) => field.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

/** A field's value, formatted as the spec asks: currency, number, percent, date, datetime, time, relative, boolean. */
type Field = { field: string; label?: string; format?: string; currency?: string; decimals?: number; badge?: boolean; colors?: Record<string, string> };
export function fmt(v: unknown, f?: Partial<Field>): string {
  if (v === null || v === undefined || v === '') return '';
  const n = Number(v), d = f?.decimals;
  switch (f?.format) {
    case 'currency': return Number.isFinite(n) ? n.toLocaleString(undefined, { style: 'currency', currency: f.currency ?? 'USD', ...(d !== undefined ? { minimumFractionDigits: d, maximumFractionDigits: d } : {}) }) : cell(v);
    case 'number': return Number.isFinite(n) ? n.toLocaleString(undefined, d !== undefined ? { minimumFractionDigits: d, maximumFractionDigits: d } : {}) : cell(v);
    case 'percent': return Number.isFinite(n) ? (n <= 1 && n >= -1 ? n * 100 : n).toLocaleString(undefined, { maximumFractionDigits: d ?? 1 }) + '%' : cell(v);
    case 'date': return new Date(String(v)).toLocaleDateString(undefined, { dateStyle: 'medium' });
    case 'datetime': return new Date(String(v)).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    case 'time': return new Date(String(v)).toLocaleTimeString(undefined, { timeStyle: 'short' });
    case 'relative': { const s = (new Date(String(v)).getTime() - Date.now()) / 1000, a = Math.abs(s);
      const [u, k] = a < 60 ? ['second', 1] : a < 3600 ? ['minute', 60] : a < 86400 ? ['hour', 3600] : ['day', 86400];
      return new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }).format(Math.round(s / (k as number)), u as Intl.RelativeTimeFormatUnit); }
    case 'boolean': return v === true || v === 'true' ? 'Yes' : 'No';
    default: return cell(v);
  }
}
/** A tone for a status word, unless the spec says otherwise. */
const TONES: Record<string, string> = { done: 'good', completed: 'good', complete: 'good', approved: 'good', paid: 'good', active: 'good', available: 'good', shipped: 'good', delivered: 'good', open: 'info',
  pending: 'warn', requested: 'warn', placed: 'warn', submitted: 'warn', waiting: 'warn', draft: 'warn', in_progress: 'info', assigned: 'info', picked_up: 'info', booked: 'info',
  cancelled: 'bad', canceled: 'bad', rejected: 'bad', failed: 'bad', expired: 'bad', overdue: 'bad', blocked: 'bad', offline: '' };
export function Pill({ value, colors }: { value: unknown; colors?: Record<string, string> }) {
  const s = cell(value);
  const c = colors?.[s] ?? TONES[s.toLowerCase()];
  if (c && /^#[0-9a-f]{6}$/i.test(c)) return <span className="badge" style={{ color: c, borderColor: `${c}55`, background: `${c}1a` }}>{label(s)}</span>;
  return <Badge kind={c || undefined}>{label(s)}</Badge>;
}
const showField = (r: any, f: Field) => (f.badge ? <Pill value={r[f.field]} colors={f.colors} /> : fmt(r[f.field], f));

/** "$row.id" → the row's id, "$result.x" → the last call's result; anything else as given ("$here.…" is filled in when the call is made). */
function resolveArgs(args: Record<string, unknown> | undefined, row?: Record<string, unknown>, result?: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args ?? {})) {
    out[k] = typeof v === 'string' && v.startsWith('$row.') ? row?.[v.slice(5)] : typeof v === 'string' && v.startsWith('$result.') ? result?.[v.slice(8)] : v;
  }
  return out;
}
const wantsHere = (args: Record<string, unknown>) => Object.values(args).some((v) => v === '$here.lat' || v === '$here.lng');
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

// ---------------------------------------------------------------- theme
const RADIUS: Record<string, string> = { none: '0px', sm: '5px', md: '9px', lg: '14px', xl: '22px' };
const FONT: Record<string, string> = { system: 'system-ui, -apple-system, sans-serif', sans: '"Inter", "Helvetica Neue", Arial, sans-serif',
  serif: 'Georgia, "Times New Roman", serif', mono: '"JetBrains Mono Variable", ui-monospace, monospace', rounded: 'ui-rounded, "SF Pro Rounded", "Nunito", system-ui, sans-serif' };
function themeStyle(t?: Theme): CSSProperties {
  const v: Record<string, string> = {};
  if (!t) return v;
  if (t.accent) Object.assign(v, { '--accent': t.accent, '--accent-strong': t.accent, '--accent-hover': t.accent, '--accent-text': t.accent,
    '--accent-bg': `${t.accent}22`, '--accent-ring': `${t.accent}80`, '--grad': `linear-gradient(135deg, ${t.accent} 0%, ${t.accent} 100%)` });
  if (t.background) v['--bg'] = t.background;
  if (t.surface) Object.assign(v, { '--panel': t.surface, '--panel-2': t.surface });
  if (t.text) Object.assign(v, { '--text': t.text, '--text-2': t.text });
  if (t.muted) Object.assign(v, { '--muted': t.muted, '--faint': t.muted });
  if (t.border) Object.assign(v, { '--border': t.border, '--border-2': t.border });
  if (t.radius) v['--r'] = RADIUS[t.radius] ?? '9px';
  if (t.font) v.fontFamily = FONT[t.font] ?? FONT.system;
  return v as CSSProperties;
}

// ---------------------------------------------------------------- the app
export type Ctx = { data: Record<string, Source>; loading: Set<string>; busy: string | null; params: Record<string, any>;
  call: (c: Call, args: Record<string, unknown>, row?: Record<string, unknown>) => Promise<boolean>;
  open: (page: string, args?: Record<string, unknown>) => void; inputs: Record<string, unknown>; setInput: (k: string, v: unknown) => void };
const PageCtx = createContext<Ctx | null>(null);

export function SurfaceView({ name, version, compact, fullScreen }: { name: string; version?: number; compact?: boolean; fullScreen?: boolean }) {
  const toast = useToast();
  const [s, setS] = useState<Surface>();
  const [error, setError] = useState<string>();
  const [data, setData] = useState<Record<string, Source>>({});
  const [loading, setLoading] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [stack, setStack] = useState<{ page: string; params: Record<string, unknown> }[]>([]);
  const [inputs, setInputs] = useState<Record<string, unknown>>({});

  useEffect(() => {
    setS(undefined); setError(undefined); setData({}); setStack([]); setInputs({});
    api.q<Surface>('surface', { name, version }).then(setS, (e) => setError(e.message));
  }, [name, version]);

  const pages = s?.spec.pages;
  const home = pages ? (s!.spec.home && pages[s!.spec.home] ? s!.spec.home : s!.spec.menu?.find((k) => pages[k]) ?? Object.keys(pages)[0]) : undefined;
  const cur = stack[stack.length - 1] ?? (home ? { page: home, params: {} } : undefined);
  const page = cur && pages ? pages[cur.page] : undefined;
  const sources: DataSpec = useMemo(() => ({ ...(s?.spec.data ?? {}), ...(page?.data ?? {}) }), [s, page]);
  const pageParams = cur?.params ?? {};
  // which sources read which inputs
  const byInput = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const [k, d] of Object.entries(sources)) for (const v of Object.values(d.args ?? {})) {
      const x = typeof v === 'string' ? /^\$input\.([a-z_][a-z0-9_]*)$/.exec(v) : null;
      if (x) m.set(x[1], [...(m.get(x[1]) ?? []), k]);
    }
    return m;
  }, [sources]);

  const inputsRef = useRef(inputs); inputsRef.current = inputs;
  const load = useCallback(async (names?: string[]) => {
    if (!s) return;
    const want = (names ?? Object.keys(sources)).filter((n) => n in sources);
    if (!want.length) return;
    setLoading((l) => new Set([...l, ...want]));
    try {
      const r = await api.a<{ data: Record<string, Source> }>('surface_data', { name: s.name, version: s.version, page: cur?.page, sources: want,
        params: pageParams, inputs: inputsRef.current });
      setData((d) => ({ ...d, ...r.data }));
    } catch (e: any) { setError(e.message); }
    finally { setLoading((l) => new Set([...l].filter((x) => !want.includes(x)))); }
  }, [s, sources, cur?.page, JSON.stringify(pageParams)]);
  useEffect(() => { void load(); }, [load]);

  // inputs: reload the sources that read them, a moment after typing stops
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const setInput = useCallback((k: string, v: unknown) => {
    setInputs((x) => ({ ...x, [k]: v }));
    inputsRef.current = { ...inputsRef.current, [k]: v };
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void load(byInput.get(k) ?? []), 280);
  }, [load, byInput]);

  // live: the studio says which sources read an entity that just changed; reload those on this page
  const [live, setLive] = useState(false);
  const loadRef = useRef(load); loadRef.current = load;
  useEffect(() => {
    if (!s) return;
    const t = auth.get();
    const es = new EventSource(`/api/live?surface=${encodeURIComponent(s.name)}${t ? `&token=${encodeURIComponent(t)}` : ''}`);
    es.addEventListener('ready', () => setLive(true));
    es.onmessage = (e) => { try { const m = JSON.parse(e.data); if (m.sources?.length) void loadRef.current(m.sources); } catch { /* ignore */ } };
    es.onerror = () => setLive(false);
    return () => { es.close(); setLive(false); };
  }, [s]);
  // sources with "every": reload on a timer (connectors, whose data lives elsewhere)
  useEffect(() => {
    const timers = Object.entries(sources).filter(([, d]) => Number(d.every) >= 2)
      .map(([k, d]) => setInterval(() => { if (!document.hidden) void loadRef.current([k]); }, Number(d.every) * 1000));
    return () => timers.forEach(clearInterval);
  }, [sources]);

  const open = useCallback((p: string, args?: Record<string, unknown>) => {
    if (!pages?.[p]) return;
    setData((d) => Object.fromEntries(Object.entries(d).filter(([k]) => k in (s?.spec.data ?? {}))));   // the page's own sources load fresh
    setStack((st) => (pages[p].params?.length ? [...st, { page: p, params: args ?? {} }] : [{ page: p, params: args ?? {} }]));
    window.scrollTo?.({ top: 0 });
  }, [pages, s]);
  const back = () => { setData((d) => Object.fromEntries(Object.entries(d).filter(([k]) => k in (s?.spec.data ?? {})))); setStack((st) => st.slice(0, -1)); };

  const call = useCallback(async (c: Call, args: Record<string, unknown>, row?: Record<string, unknown>) => {
    if (!s) return false;
    if (!c.action) { if (c.open) open(c.open, resolveArgs(c.open_args ?? c.args, row)); return true; }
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
      if (r.ok && c.open) open(c.open, resolveArgs(c.open_args, row, (Array.isArray(r.result) ? r.result[0] : r.result) ?? {}));
      else await load(c.refresh ?? Object.keys(sources));
      return true;
    } catch (e: any) { toast(e.message, 'bad'); return false; }
    finally { setBusy(null); }
  }, [s, load, toast, open, sources]);

  // full screen: the page around the app takes its background
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!fullScreen || !root.current) return;
    const el = document.documentElement, prev = el.style.background;
    el.style.background = getComputedStyle(root.current).getPropertyValue('--bg');
    return () => { el.style.background = prev; };
  }, [fullScreen, s]);

  if (error) return <ErrorBox error={error} />;
  if (!s) return <Spinner />;
  const t = s.spec.theme ?? {};
  const ctx: Ctx = { data, loading, busy, call, params: s.params ?? {}, open, inputs, setInput };
  const full = !compact && !!fullScreen;
  // the navigation: menu's order, else home first and the rest as stored
  const order = pages ? (s.spec.menu?.length ? s.spec.menu : [home!, ...Object.keys(pages).filter((k) => k !== home)]) : [];
  const navPages = pages ? order.filter((k) => pages[k]).map((k) => [k, pages[k]] as const).filter(([, p]) => p.nav !== false && !p.params?.length) : [];
  const nav = pages ? (s.spec.nav ?? (navPages.length > 1 ? 'tabs' : 'none')) : 'none';
  const navEl = navPages.length > 1 && nav !== 'none' && <nav className={`sf-nav sf-nav-${nav}`}>{navPages.map(([k, p]) =>
    <button key={k} className={`sf-nav-item ${stack.length <= 1 && cur?.page === k ? 'on' : ''}`} onClick={() => open(k)}>{p.icon && <span className="sf-nav-icon">{p.icon}</span>}{p.title}</button>)}</nav>;
  return <div ref={root} className={`surface ${compact ? 'compact' : ''} ${full ? 'full' : ''} sf-d-${t.density ?? 'comfortable'} sf-w-${t.width ?? 'medium'} ${pages ? `sf-app sf-has-${nav}` : ''}`}
    data-theme={t.mode && t.mode !== 'auto' ? t.mode : undefined} style={themeStyle(t)}>
    {t.header !== false && <div className="sf-head">
      {t.logo && <div className="sf-logo">{t.logo}</div>}
      <div className="grow">
        <div className="sf-title">{s.spec.title || s.title}</div>
        {(t.subtitle || !compact) && <div className="muted small">{t.subtitle ?? s.description}</div>}
      </div>
      {live && <span className="sf-live" title="Updates as the data changes"><Radio size={13} /> live</span>}
      {s.pinned && !full && <Badge>pinned</Badge>}
      {s.status === 'draft' && <Badge kind="warn">draft v{s.version}</Badge>}
      <button className="icon-btn" title="Reload" onClick={() => void load()}><RefreshCw size={15} className={loading.size ? 'spin' : ''} /></button>
    </div>}
    {nav === 'tabs' || nav === 'bottom' ? navEl : null}
    <div className={nav === 'sidebar' ? 'sf-with-side' : ''}>
      {nav === 'sidebar' && navEl}
      <PageCtx.Provider value={ctx}>
        <div className="sf-page">
          {pages && (stack.length > 1 || (page?.params?.length ?? 0) > 0) && <div className="sf-page-head">
            {stack.length > 1 && <button className="icon-btn" onClick={back} title="Back"><ArrowLeft size={16} /></button>}
            <div className="sf-page-title">{page?.title}</div>
          </div>}
          {page ? <Render key={cur!.page + JSON.stringify(pageParams)} c={page.root} ctx={ctx} /> : s.spec.root ? <Render c={s.spec.root} ctx={ctx} /> : null}
        </div>
      </PageCtx.Provider>
    </div>
  </div>;
}

// ---------------------------------------------------------------- components
const cls = (c: Comp, base: string) => [base, c.tone && `sf-tone-${c.tone}`, c.size && `sf-size-${c.size}`, c.align && `sf-align-${c.align}`,
  c.variant && `sf-var-${c.variant}`, c.width && `sf-width-${c.width}`, c.gap && `sf-gap-${c.gap}`].filter(Boolean).join(' ');

function Render({ c, ctx }: { c: Comp; ctx: Ctx }): ReactNode {
  const kids = (c.children ?? []) as Comp[];
  const all = (k: Comp[]) => k.map((x, i) => <Render key={i} c={x} ctx={ctx} />);
  switch (c.type) {
    case 'column': return <div className={cls(c, 'sf-col')}>{all(kids)}</div>;
    case 'row': return <div className={cls(c, 'sf-row')}>{all(kids)}</div>;
    case 'grid': return <div className={cls(c, 'sf-grid')} style={{ '--cols': Number(c.columns) || 2 } as CSSProperties}>{all(kids)}</div>;
    case 'card': return <div className={cls(c, 'card sf-card')}>{c.title && <div className="sf-card-title">{cell(c.title)}</div>}<div className="sf-col">{all(kids)}</div></div>;
    case 'tabs': return <Tabs c={c} ctx={ctx} />;
    case 'heading': { const H = (`h${Math.min(Math.max(Number(c.level) || 2, 1), 4) + 1}`) as 'h2'; return <H className={cls(c, 'sf-heading')}>{cell(c.text)}</H>; }
    case 'text': return <p className={cls(c, 'sf-text')}>{cell(c.text)}</p>;
    case 'badge': return <span><Pill value={c.text} colors={c.colors} /></span>;
    case 'divider': return <hr className="sf-divider" />;
    case 'image': { const src = c.src ?? rowsOf(ctx.data[c.rows])[0]?.[c.field];
      return typeof src === 'string' && /^https:\/\//.test(src) ? <img className={cls(c, 'sf-image')} src={src} alt={cell(c.alt ?? '')} loading="lazy" referrerPolicy="no-referrer" /> : null; }
    case 'link': return <span><button className={cls(c, 'sf-link')} onClick={() => ctx.open(c.open, resolveArgs(c.args))}>{cell(c.label)}</button></span>;
    case 'input': return <Input c={c} ctx={ctx} />;
    case 'stat': return <Stat c={c} ctx={ctx} />;
    case 'table': return <Table c={c} ctx={ctx} />;
    case 'list': return <List c={c} ctx={ctx} />;
    case 'cards': return <Cards c={c} ctx={ctx} />;
    case 'kanban': return <Kanban c={c} ctx={ctx} />;
    case 'detail': return <Detail c={c} ctx={ctx} />;
    case 'board': return <Board c={c} ctx={ctx} />;
    case 'chart': return <div><SourceState src={c.rows} ctx={ctx} /><Chart c={c} rows={rowsOf(ctx.data[c.rows])} /></div>;
    case 'steps': { const r = rowsOf(ctx.data[c.rows])[0]; return <div><SourceState src={c.rows} ctx={ctx} />{r && <Steps steps={c.steps} value={r[c.field]} />}</div>; }
    case 'map': return <div><SourceState src={c.rows} ctx={ctx} /><Suspense fallback={<div className="sf-map" />}><MapView c={c} ctx={ctx} /></Suspense></div>;
    case 'form': return <Form c={c} ctx={ctx} />;
    case 'button': return <span className={c.width ? `sf-width-${c.width}` : undefined}><Btn sm={c.size !== 'lg'} className={c.width === 'full' ? 'sf-btn-full' : undefined}
      kind={c.kind === 'danger' ? 'danger' : c.kind === 'secondary' ? undefined : c.kind === 'ghost' ? 'ghost' : 'primary'}
      disabled={!!c.action && ctx.busy === c.action} onClick={() => void ctx.call(c as Call, resolveArgs(c.args))}>{cell(c.label)}</Btn></span>;
    default: return <div className="err small">Unknown component {cell(c.type)}</div>;
  }
}

function Tabs({ c, ctx }: { c: Comp; ctx: Ctx }) {
  const [i, setI] = useState(0);
  const tabs = (c.tabs ?? []) as { label: string; children?: Comp[] }[];
  return <div className={cls(c, 'sf-tabs')}>
    <div className="sf-tabbar">{tabs.map((t, k) => <button key={k} className={k === i ? 'on' : ''} onClick={() => setI(k)}>{cell(t.label)}</button>)}</div>
    <div className="sf-col">{(tabs[i]?.children ?? []).map((x, k) => <Render key={`${i}:${k}`} c={x} ctx={ctx} />)}</div>
  </div>;
}

function Input({ c, ctx }: { c: Comp; ctx: Ctx }) {
  const v = ctx.inputs[c.name] ?? c.default ?? '';
  const set = (x: unknown) => ctx.setInput(c.name, x);
  useEffect(() => { if (c.default !== undefined && ctx.inputs[c.name] === undefined) ctx.setInput(c.name, c.default); }, []);
  return <label className={cls(c, 'sf-input')}>
    {c.label && <span className="small muted">{cell(c.label)}</span>}
    {c.input === 'select' ? <select className="input" value={cell(v)} onChange={(e) => set(e.target.value)}>
        <option value="">{cell(c.placeholder ?? 'All')}</option>{(c.options ?? []).map((o: unknown) => <option key={cell(o)} value={cell(o)}>{label(cell(o))}</option>)}</select>
      : c.input === 'checkbox' ? <input type="checkbox" checked={!!v} onChange={(e) => set(e.target.checked)} />
      : <input className="input" type={c.input === 'number' ? 'number' : c.input === 'date' ? 'date' : c.input === 'search' ? 'search' : 'text'}
          placeholder={cell(c.placeholder ?? '')} value={cell(v)} onChange={(e) => set(c.input === 'number' && e.target.value !== '' ? Number(e.target.value) : e.target.value)} />}
  </label>;
}

function SourceState({ src, ctx }: { src: string; ctx: Ctx }) {
  const d = ctx.data[src];
  if (!d) return ctx.loading.has(src) ? <div className="muted small">Loading…</div> : null;
  if (d.state === 'waiting') return <div className="muted small">Waiting for an approval to read this.</div>;
  if (!d.ok) return <ErrorBox error={d.message ?? d.error ?? 'could not load'} />;
  return null;
}

/** A row's buttons: those whose show_if the row meets. One whose action needs parameters the spec doesn't give asks for them first, inline. */
export function RowActions({ actions, row, ctx }: { actions?: Call[]; row: any; ctx: Ctx }) {
  const [asking, setAsking] = useState<number | null>(null);
  if (!actions?.length) return null;
  const missing = (a: Call) => {
    if (!a.action) return [];
    const p = ctx.params[a.action] ?? {};
    return ((p.required ?? []) as string[]).filter((k) => !(a.args && k in a.args)).map((k) => ({ name: k, ...(p.properties?.[k] ?? {}) }));
  };
  const shown = actions.map((x, i) => [x, i] as const).filter(([x]) => !x.show_if || Object.entries(x.show_if).every(([f, v]) =>
    (Array.isArray(v) ? v : [v]).some((w) => cell(w) === cell(row?.[f]))));
  if (!shown.length) return null;
  const a = asking === null ? undefined : actions[asking];
  return <div className="sf-actions" onClick={(e) => e.stopPropagation()}>
    {a ? <Ask a={a} fields={missing(a)} ctx={ctx} onCancel={() => setAsking(null)}
      onSubmit={async (extra) => { if (await ctx.call(a, { ...resolveArgs(a.args, row), ...extra }, row)) setAsking(null); }} />
      : shown.map(([x, i]) => <Btn key={i} sm kind={x.kind === 'danger' ? 'danger' : x.kind === 'primary' ? 'primary' : undefined} disabled={!!x.action && ctx.busy === x.action}
          onClick={() => missing(x).length ? setAsking(i) : void ctx.call(x, resolveArgs(x.args, row), row)}>{x.label ?? x.action ?? x.open}</Btn>)}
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
    {at < 0 && value != null && <Pill value={value} />}
  </div>;
}

/** A row opens a page when the component says so (row_open: {page, args}). */
const opener = (c: Comp, ctx: Ctx, r: any) => (c.row_open ? () => ctx.open(c.row_open.page ?? c.row_open, resolveArgs(c.row_open.args ?? { id: '$row.id' }, r)) : undefined);
const Empty = ({ c }: { c: Comp }) => <div className="muted small sf-empty">{cell(c.empty ?? 'Nothing here.')}</div>;

function Table({ c, ctx }: { c: Comp; ctx: Ctx }) {
  const rows = rowsOf(ctx.data[c.rows]);
  const cols = (c.columns ?? []) as Field[];
  return <div className="sf-scroll">
    <SourceState src={c.rows} ctx={ctx} />
    {ctx.data[c.rows]?.ok && (rows.length ? <table className={cls(c, 't sf-table')}>
      <thead><tr>{cols.map((k) => <th key={k.field} className={['currency', 'number', 'percent'].includes(k.format ?? '') ? 'num' : ''}>{k.label ?? label(k.field)}</th>)}{c.row_actions?.length ? <th /> : null}</tr></thead>
      <tbody>{rows.map((r, i) => { const go = opener(c, ctx, r);
        return <tr key={r.id ?? i} className={go ? 'click' : undefined} onClick={go}>{cols.map((k) => <td key={k.field} className={['currency', 'number', 'percent'].includes(k.format ?? '') ? 'num' : ''}>{showField(r, k)}</td>)}
          {c.row_actions?.length ? <td style={{ textAlign: 'right' }}><RowActions actions={c.row_actions} row={r} ctx={ctx} /></td> : null}</tr>; })}</tbody>
    </table> : <Empty c={c} />)}
  </div>;
}

function List({ c, ctx }: { c: Comp; ctx: Ctx }) {
  const rows = rowsOf(ctx.data[c.rows]);
  return <div>
    <SourceState src={c.rows} ctx={ctx} />
    {ctx.data[c.rows]?.ok && (rows.length ? <div className={cls(c, 'sf-list')}>{rows.map((r, i) => { const go = opener(c, ctx, r);
      return <div key={r.id ?? i} className={`sf-item ${go ? 'click' : ''}`} onClick={go}>
        {c.image && typeof r[c.image] === 'string' && /^https:\/\//.test(r[c.image]) && <img className="sf-thumb" src={r[c.image]} alt="" loading="lazy" referrerPolicy="no-referrer" />}
        <div className="grow"><div>{fmt(r[c.title], c.title_format ? { format: c.title_format } : undefined)}</div>{c.subtitle && <div className="muted small">{cell(r[c.subtitle])}</div>}</div>
        {c.value && <div className="sf-item-value">{fmt(r[c.value.field ?? c.value], c.value)}</div>}
        {c.badge && r[c.badge] != null && <Pill value={r[c.badge]} colors={c.colors} />}
        <RowActions actions={c.row_actions} row={r} ctx={ctx} />
      </div>; })}</div> : <Empty c={c} />)}
  </div>;
}

function CardBody({ c, r, ctx, fields }: { c: Comp; r: any; ctx: Ctx; fields: Field[] }) {
  return <>
    {c.image && typeof r[c.image] === 'string' && /^https:\/\//.test(r[c.image]) && <img className="sf-c-img" src={r[c.image]} alt="" loading="lazy" referrerPolicy="no-referrer" />}
    <div className="sf-c-head"><div className="grow sf-c-title">{fmt(r[c.title])}</div>{c.badge && r[c.badge] != null && <Pill value={r[c.badge]} colors={c.colors} />}</div>
    {c.subtitle && <div className="muted small">{cell(r[c.subtitle])}</div>}
    {c.value && <div className="sf-c-value">{fmt(r[c.value.field ?? c.value], c.value)}</div>}
    {c.steps && <Steps steps={c.steps.steps} value={r[c.steps.field]} />}
    {fields.length > 0 && <dl className="sf-kv">{fields.map((f) => r[f.field] == null || r[f.field] === '' ? null
      : <div key={f.field}><dt className="muted small">{f.label ?? label(f.field)}</dt><dd>{showField(r, f)}</dd></div>)}</dl>}
    <RowActions actions={c.row_actions} row={r} ctx={ctx} />
  </>;
}

function Cards({ c, ctx }: { c: Comp; ctx: Ctx }) {
  const rows = rowsOf(ctx.data[c.rows]);
  const fields = (c.fields ?? []) as Field[];
  return <div>
    <SourceState src={c.rows} ctx={ctx} />
    {ctx.data[c.rows]?.ok && (rows.length ? <div className={cls(c, 'sf-cards')} style={c.columns ? { '--cols': Number(c.columns) } as CSSProperties : undefined}>{rows.map((r, i) => { const go = opener(c, ctx, r);
      return <div key={r.id ?? i} className={`card sf-c ${go ? 'click' : ''}`} onClick={go}><CardBody c={c} r={r} ctx={ctx} fields={fields} /></div>; })}</div> : <Empty c={c} />)}
  </div>;
}

/** Columns by a field's value; dragging a card to another column calls move with "$to" (the column's value). */
function Kanban({ c, ctx }: { c: Comp; ctx: Ctx }) {
  const rows = rowsOf(ctx.data[c.rows]);
  const fields = (c.fields ?? []) as Field[];
  const [over, setOver] = useState<string | null>(null);
  const drop = async (to: unknown, id: string) => {
    setOver(null);
    const r = rows.find((x) => cell(x.id) === id);
    if (!r || !c.move || cell(r[c.group]) === cell(to)) return;
    const args = Object.fromEntries(Object.entries(resolveArgs(c.move.args, r)).map(([k, v]) => [k, v === '$to' ? to : v]));
    await ctx.call(c.move, args, r);
  };
  return <div>
    <SourceState src={c.rows} ctx={ctx} />
    {ctx.data[c.rows]?.ok && <div className="sf-kanban">{(c.columns as unknown[]).map((col) => {
      const mine = rows.filter((r) => cell(r[c.group]) === cell(col));
      return <div key={cell(col)} className={`sf-kcol ${over === cell(col) ? 'over' : ''}`}
        onDragOver={(e) => { if (c.move) { e.preventDefault(); setOver(cell(col)); } }} onDragLeave={() => setOver(null)}
        onDrop={(e) => { e.preventDefault(); void drop(col, e.dataTransfer.getData('text/plain')); }}>
        <div className="sf-khead"><Pill value={col} colors={c.colors} /><span className="muted small">{mine.length}</span></div>
        {mine.map((r, i) => { const go = opener(c, ctx, r);
          return <div key={r.id ?? i} className={`card sf-c sf-kcard ${go ? 'click' : ''}`} draggable={!!c.move} onDragStart={(e) => e.dataTransfer.setData('text/plain', cell(r.id))} onClick={go}>
            <CardBody c={{ ...c, badge: undefined }} r={r} ctx={ctx} fields={fields} /></div>; })}
      </div>; })}</div>}
  </div>;
}

/**
 * Squares in a grid, clicked to call an action. With cells, the first row's fields are the squares ("$cell" is
 * the field's name, "$value" its value); without, each row is a square (its label field shown).
 */
function Board({ c, ctx }: { c: Comp; ctx: Ctx }) {
  const rows = rowsOf(ctx.data[c.rows]);
  const r0 = rows[0];
  const squares: { key: string; value: unknown; row: any; cell: unknown }[] = c.cells
    ? (r0 ? (c.cells as string[]).map((f) => ({ key: f, value: r0[f], row: r0, cell: f })) : [])
    : rows.map((r, i) => ({ key: cell(r.id ?? i), value: r[c.label ?? 'label'], row: r, cell: r[c.cell ?? 'cell'] ?? i }));
  const cols = Number(c.columns) || Math.round(Math.sqrt(squares.length)) || 3;
  const click = async (q: typeof squares[number]) => {
    if (!c.click) return;
    const args = Object.fromEntries(Object.entries(resolveArgs(c.click.args, q.row)).map(([k, v]) => [k, v === '$cell' ? q.cell : v === '$value' ? q.value : v]));
    await ctx.call(c.click, args, q.row);
  };
  return <div>
    <SourceState src={c.rows} ctx={ctx} />
    {ctx.data[c.rows]?.ok && (!squares.length ? <Empty c={c} /> : <div className={cls(c, 'sf-board')} style={{ '--cols': cols } as CSSProperties}>
      {squares.map((q) => { const v = q.value === null || q.value === undefined || q.value === '' ? (c.empty_label ?? '') : fmt(q.value);
        return <button key={q.key} className={`sf-square ${v ? 'set' : ''}`} disabled={!c.click || (!!c.click.action && ctx.busy === c.click.action)}
          style={c.colors?.[cell(q.value)] ? { color: c.colors[cell(q.value)] } : undefined} onClick={() => void click(q)}>{v}</button>; })}
    </div>)}
  </div>;
}

function Detail({ c, ctx }: { c: Comp; ctx: Ctx }) {
  const r = rowsOf(ctx.data[c.rows])[0];
  const fields: Field[] = c.fields ?? (r ? Object.keys(r).filter((k) => !['tenant_id'].includes(k)).map((k) => ({ field: k })) : []);
  return <div className={cls(c, 'card sf-card sf-detail')}>
    <SourceState src={c.rows} ctx={ctx} />
    {ctx.data[c.rows]?.ok && !r && <Empty c={c} />}
    {r && <>
      {c.image && typeof r[c.image] === 'string' && /^https:\/\//.test(r[c.image]) && <img className="sf-detail-img" src={r[c.image]} alt="" referrerPolicy="no-referrer" />}
      {c.title && <div className="sf-detail-title">{fmt(r[c.title])}</div>}
      <dl className="sf-kv sf-kv-wide">{fields.map((f) => <div key={f.field}><dt className="muted small">{f.label ?? label(f.field)}</dt><dd>{showField(r, f) || '—'}</dd></div>)}</dl>
      <RowActions actions={c.row_actions} row={r} ctx={ctx} />
    </>}
  </div>;
}

function Stat({ c, ctx }: { c: Comp; ctx: Ctx }) {
  const rows = rowsOf(ctx.data[c.rows]);
  const nums = rows.map((r) => Number(r[c.field])).filter((n) => Number.isFinite(n));
  const agg = c.agg ?? 'count';
  const v = agg === 'count' ? rows.length : !nums.length ? null : agg === 'sum' ? nums.reduce((a, b) => a + b, 0)
    : agg === 'avg' ? nums.reduce((a, b) => a + b, 0) / nums.length : agg === 'min' ? Math.min(...nums) : Math.max(...nums);
  return <div className={cls(c, 'card sf-stat')}><div className="muted small">{cell(c.label)}</div>
    <div className="sf-stat-v">{ctx.data[c.rows]?.ok ? (v === null ? '—' : fmt(Math.round(v * 100) / 100, { format: c.format ?? 'number', currency: c.currency, decimals: c.decimals })) : '…'}</div></div>;
}

// ---------------------------------------------------------------- charts (SVG, no library)
const PALETTE = ['var(--accent)', '#e2731f', '#1f9e6e', '#c2417a', '#3a8fa0', '#b08a1a', '#7a5af0', '#8a8f98'];
function Chart({ c, rows }: { c: Comp; rows: any[] }) {
  const ys: string[] = Array.isArray(c.y) ? c.y : [c.y];
  // repeated x values are added up (or counted, with agg count)
  const groups = new Map<string, Record<string, number>>();
  for (const r of rows) {
    const k = fmt(r[c.x], c.x_format ? { format: c.x_format } : undefined);
    const g = groups.get(k) ?? {};
    for (const y of ys) g[y] = (g[y] ?? 0) + (c.agg === 'count' ? 1 : Number(r[y]) || 0);
    groups.set(k, g);
  }
  const xs = [...groups.keys()];
  const max = Math.max(1, ...xs.flatMap((x) => ys.map((y) => groups.get(x)![y])));
  const W = 640, H = Number(c.height) || 220, P = { l: 44, r: 10, t: 10, b: 34 };
  const iw = W - P.l - P.r, ih = H - P.t - P.b;
  const yv = (v: number) => P.t + ih - (v / max) * ih;
  const fy = (v: number) => fmt(v, { format: c.format === 'currency' ? 'currency' : 'number', currency: c.currency, decimals: v < 10 ? 1 : 0 });
  if (!xs.length) return <div className="muted small sf-empty">{cell(c.empty ?? 'Nothing to chart.')}</div>;
  if ((c.kind ?? 'bar') === 'pie') {
    const tot = xs.reduce((a, x) => a + groups.get(x)![ys[0]], 0) || 1;
    let a0 = -Math.PI / 2;
    return <div className="sf-chart"><svg viewBox="0 0 640 220" role="img">{xs.map((x, i) => {
      const v = groups.get(x)![ys[0]], a1 = a0 + (v / tot) * Math.PI * 2, R = 90, cx = 120, cy = 110;
      const d = `M${cx},${cy} L${cx + R * Math.cos(a0)},${cy + R * Math.sin(a0)} A${R},${R} 0 ${a1 - a0 > Math.PI ? 1 : 0} 1 ${cx + R * Math.cos(a1)},${cy + R * Math.sin(a1)} Z`;
      a0 = a1;
      return <g key={x}><path d={d} fill={PALETTE[i % PALETTE.length]} stroke="var(--panel)" strokeWidth={2}><title>{`${x}: ${fy(v)}`}</title></path>
        <rect x={260} y={20 + i * 22} width={12} height={12} rx={3} fill={PALETTE[i % PALETTE.length]} /><text x={280} y={31 + i * 22} className="sf-chart-t">{`${x} · ${fy(v)}`}</text></g>;
    })}</svg></div>;
  }
  const step = iw / xs.length;
  return <div className="sf-chart">
    {c.title && <div className="small muted">{cell(c.title)}</div>}
    <svg viewBox={`0 0 ${W} ${H}`} role="img">
      {[0, 0.5, 1].map((f) => <g key={f}><line x1={P.l} x2={W - P.r} y1={yv(max * f)} y2={yv(max * f)} className="sf-chart-grid" />
        <text x={P.l - 6} y={yv(max * f) + 4} textAnchor="end" className="sf-chart-t">{fy(max * f)}</text></g>)}
      {ys.map((y, yi) => c.kind === 'line' || c.kind === 'area'
        ? <g key={y}>{c.kind === 'area' && <path d={`M${P.l + step / 2},${yv(0)} ${xs.map((x, i) => `L${P.l + step * i + step / 2},${yv(groups.get(x)![y])}`).join(' ')} L${P.l + step * (xs.length - 1) + step / 2},${yv(0)} Z`} fill={PALETTE[yi]} opacity={0.15} />}
            <polyline fill="none" stroke={PALETTE[yi]} strokeWidth={2.2} points={xs.map((x, i) => `${P.l + step * i + step / 2},${yv(groups.get(x)![y])}`).join(' ')} />
            {xs.map((x, i) => <circle key={x} cx={P.l + step * i + step / 2} cy={yv(groups.get(x)![y])} r={3} fill={PALETTE[yi]}><title>{`${x}: ${fy(groups.get(x)![y])}`}</title></circle>)}</g>
        : <g key={y}>{xs.map((x, i) => { const bw = (step * 0.7) / ys.length, v = groups.get(x)![y];
            return <rect key={x} x={P.l + step * i + step * 0.15 + bw * yi} y={yv(v)} width={Math.max(bw - 2, 1)} height={Math.max(yv(0) - yv(v), 0)} rx={3} fill={PALETTE[yi]}><title>{`${x}: ${fy(v)}`}</title></rect>; })}</g>)}
      {xs.map((x, i) => (xs.length <= 12 || i % Math.ceil(xs.length / 12) === 0) && <text key={x} x={P.l + step * i + step / 2} y={H - 12} textAnchor="middle" className="sf-chart-t">{x.length > 12 ? x.slice(0, 11) + '…' : x}</text>)}
    </svg>
    {ys.length > 1 && <div className="sf-legend">{ys.map((y, i) => <span key={y}><i style={{ background: PALETTE[i] }} />{label(y)}</span>)}</div>}
  </div>;
}

function Form({ c, ctx }: { c: Comp; ctx: Ctx }) {
  // fields as listed, or the action's parameters (minus those the spec fills in)
  const fields = useMemo(() => (c.fields as any[] | undefined) ?? Object.entries<any>(ctx.params[c.action]?.properties ?? {})
    .filter(([name]) => !(c.args && name in c.args))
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
  return <form className={cls(c, 'card sf-form')} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
    {c.title && <div className="sf-card-title">{cell(c.title)}</div>}
    <div className={c.layout === 'row' ? 'sf-form-row' : 'sf-col'}>
      {fields.map((f) => <label key={f.name} className="sf-field"><span className="small muted">{cell(f.label ?? label(f.name))}</span>
        {f.input === 'textarea' ? <textarea className="input" value={v[f.name] ?? ''} placeholder={cell(f.placeholder ?? '')} onChange={(e) => setV({ ...v, [f.name]: e.target.value })} />
          : f.input === 'checkbox' ? <input type="checkbox" checked={!!v[f.name]} onChange={(e) => setV({ ...v, [f.name]: e.target.checked })} />
          : f.input === 'select' ? <select className="input" value={v[f.name] ?? ''} onChange={(e) => setV({ ...v, [f.name]: e.target.value })}>
              <option value="" />{(f.options ?? []).map((o: unknown) => <option key={cell(o)} value={cell(o)}>{cell(o)}</option>)}</select>
          : <input className="input" type={f.input === 'number' ? 'number' : f.input === 'date' ? 'date' : 'text'} step="any" placeholder={cell(f.placeholder ?? '')}
              value={v[f.name] ?? ''} onChange={(e) => setV({ ...v, [f.name]: e.target.value })} />}
      </label>)}
    </div>
    <div><Btn kind="primary" sm type="submit" disabled={ctx.busy === c.action}>{cell(c.submit ?? 'Submit')}</Btn></div>
  </form>;
}

const MapView = lazy(() => import('./surface-map'));
export const usePage = () => useContext(PageCtx);
