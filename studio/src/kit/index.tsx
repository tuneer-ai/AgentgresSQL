// Igloo's UI kit: what every generated app is built from (docs/design/20-generative-ui-and-mcp-apps.md, C1). It runs in
// the app's sandbox and reaches the world only through the MCP Apps bridge, so every read and change is a tool call that
// Igloo runs as the viewer, through the gate. Designed parts, so an app looks made rather than assembled.
import * as React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { createRoot } from 'react-dom/client';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { App as Bridge, PostMessageTransport, applyHostStyleVariables, type McpUiHostContext } from '@modelcontextprotocol/ext-apps';
import * as Lucide from './icons';
import { ChartView } from '../visual/Chart';
import { toChart } from '@lib/visual-spec';
import './kit.css';

// ---------------------------------------------------------------- the bridge to Igloo
type Host = { bridge: Bridge; theme: 'light' | 'dark'; mode: string };
const HostContext = createContext<Host | null>(null);
const useHostContext = () => { const h = useContext(HostContext); if (!h) throw new Error('Igloo kit: use inside mount()'); return h; };

const textOf = (r: any) => (Array.isArray(r?.content) ? r.content : []).filter((c: any) => c?.type === 'text').map((c: any) => c.text).join('\n');
function dataOf(r: any): unknown {
  if (r?.isError) throw new Error(textOf(r) || 'The call failed');
  if (r?.structuredContent !== undefined) return r.structuredContent;
  const t = textOf(r);
  try { return JSON.parse(t); } catch { return t; }
}
const pickPath = (v: any, path?: string) => (!path ? v : path.split('.').reduce((o, k) => (o == null ? o : o[k]), v));

function mount(App: () => ReactNode) {
  const bridge = new Bridge({ name: 'igloo-app', version: '1.0.0' }, {});
  const root = createRoot(document.getElementById('root')!);
  let host: Host = { bridge, theme: 'dark', mode: 'inline' };
  // the host's theme: light or dark, and its colours and fonts as the standard variables (kit.css reads them)
  const follow = (c: McpUiHostContext | undefined) => {
    host = { ...host, theme: c?.theme === 'light' ? 'light' : c?.theme === 'dark' ? 'dark' : host.theme, mode: c?.displayMode ?? host.mode };
    document.documentElement.dataset.theme = host.theme;
    if (c?.styles?.variables) applyHostStyleVariables(c.styles.variables);
    const extra = c?.['igloo/variables'];
    if (extra && typeof extra === 'object') applyHostStyleVariables(extra as Parameters<typeof applyHostStyleVariables>[0]);
    root.render(<HostContext.Provider value={host}><Toasts><App /></Toasts></HostContext.Provider>);
  };
  bridge.onhostcontextchanged = (c) => follow(c);
  bridge.connect(new PostMessageTransport(window.parent, window.parent)).then(() => {
    bridge.setupSizeChangedNotifications();
    follow(bridge.getHostContext());
  }, (e: Error) => { document.getElementById('root')!.textContent = `This app couldn't reach Igloo: ${e.message}`; });
}

// ---------------------------------------------------------------- hooks
/** A read: the tool's result (structuredContent, or its text as JSON), reloaded on demand or every `every` seconds. */
function useTool<T = any>(name: string, args: Record<string, unknown> = {}, opts: { pick?: string; every?: number; skip?: boolean } = {}) {
  const { bridge } = useHostContext();
  const [data, setData] = useState<T | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [loading, setLoading] = useState(!opts.skip);
  const key = JSON.stringify(args);
  const seq = useRef(0);
  const reload = useCallback(async () => {
    const n = ++seq.current;
    setLoading(true);
    try { const v = pickPath(dataOf(await bridge.callServerTool({ name, arguments: args })), opts.pick) as T; if (n === seq.current) { setData(v); setError(undefined); } }
    catch (e: any) { if (n === seq.current) setError(e.message); }
    finally { if (n === seq.current) setLoading(false); }
  }, [name, key, opts.pick]);
  useEffect(() => { if (!opts.skip) void reload(); }, [reload, opts.skip]);
  useEffect(() => { if (!opts.every || opts.skip) return; const t = setInterval(() => void reload(), Math.max(opts.every, 5) * 1000); return () => clearInterval(t); }, [reload, opts.every, opts.skip]);
  return { data, setData, error, loading, reload };
}

/** A change: run(args) calls the tool. Pass optimistic to update the screen first; it is undone if the call fails. */
function useAction<T = any>(name: string) {
  const { bridge } = useHostContext();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const run = useCallback(async (args: Record<string, unknown> = {}, opts: { optimistic?: () => () => void; success?: string } = {}): Promise<T | undefined> => {
    const undo = opts.optimistic?.();
    setBusy(true); setError(undefined);
    try {
      const v = dataOf(await bridge.callServerTool({ name, arguments: args })) as T;
      if (opts.success) toast(opts.success, { tone: 'good' });
      return v;
    } catch (e: any) {
      undo?.(); setError(e.message); toast(e.message, { tone: 'bad' });
      return undefined;
    } finally { setBusy(false); }
  }, [name]);
  return { run, busy, error };
}

/** State the app keeps (its manifest needs storage): per person, or shared with everyone who uses it. */
function useAppState<T>(key: string, initial: T, opts: { shared?: boolean } = {}): [T, (v: T) => void, boolean] {
  const { bridge } = useHostContext();
  const toast = useToast();
  const [value, setValue] = useState<T>(initial);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    bridge.callServerTool({ name: 'igloo:state.get', arguments: { key, shared: !!opts.shared } })
      .then((r) => { const v = dataOf(r); if (v !== null && v !== undefined) setValue(v as T); })
      .catch((e: Error) => toast(`Couldn't load what this app saved: ${e.message}`, { tone: 'bad' }))
      .finally(() => setLoading(false));
  }, [key, opts.shared]);
  const set = useCallback((v: T) => {
    setValue(v);
    bridge.callServerTool({ name: 'igloo:state.set', arguments: { key, value: v, shared: !!opts.shared } })
      .then(dataOf).catch((e: Error) => toast(`Not saved: ${e.message}`, { tone: 'bad' }));
  }, [key, opts.shared]);
  return [value, set, loading];
}

/** Send the conversation a message, as from the person ("Ask Pingu about this"). */
function useAsk() {
  const { bridge } = useHostContext();
  return useCallback((text: string) => bridge.sendMessage({ role: 'user', content: [{ type: 'text', text }] }), []);
}

/** Tell the agent what the person is looking at; it goes with their next message. */
function useShareContext() {
  const { bridge } = useHostContext();
  return useCallback((v: string | Record<string, unknown>) => bridge.updateModelContext(typeof v === 'string'
    ? { content: [{ type: 'text', text: v }] } : { structuredContent: v }), []);
}

function useHost() {
  const { bridge, theme, mode } = useHostContext();
  return { theme, mode, fullscreen: () => bridge.requestDisplayMode({ mode: 'fullscreen' }), inline: () => bridge.requestDisplayMode({ mode: 'inline' }),
    openLink: (url: string) => bridge.openLink({ url }) };
}

function useShortcut(key: string, fn: () => void, opts: { meta?: boolean } = {}) {
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLTextAreaElement || (e.target instanceof HTMLInputElement && !['checkbox', 'radio', 'button'].includes(e.target.type));
      // ⌘/Ctrl shortcuts work while typing too; plain keys don't steal letters from a field (Escape always works)
      if ((opts.meta ? (e.metaKey || e.ctrlKey) : !(e.metaKey || e.ctrlKey)) && e.key.toLowerCase() === key.toLowerCase()
          && (opts.meta || key === 'Escape' || !typing)) { e.preventDefault(); fn(); }
    };
    addEventListener('keydown', h); return () => removeEventListener('keydown', h);
  }, [key, fn, opts.meta]);
}

// ---------------------------------------------------------------- toasts
type Toast = { id: number; text: string; tone?: 'good' | 'bad' | 'info'; action?: { label: string; run: () => void } };
const ToastContext = createContext<(text: string, o?: Omit<Toast, 'id' | 'text'>) => void>(() => {});
function Toasts({ children }: { children: ReactNode }) {
  const [list, setList] = useState<Toast[]>([]);
  const push = useCallback((text: string, o: Omit<Toast, 'id' | 'text'> = {}) => {
    const id = Date.now() + Math.random();
    setList((l) => [...l.slice(-3), { id, text, ...o }]);
    setTimeout(() => setList((l) => l.filter((t) => t.id !== id)), o.action ? 6000 : 3500);
  }, []);
  return <ToastContext.Provider value={push}>{children}
    <div className="ik-toasts">{list.map((t) => <div key={t.id} className={`ik-toast ${t.tone ?? ''}`}>
      <span>{t.text}</span>{t.action && <button className="ik-toast-act" onClick={() => { t.action!.run(); setList((l) => l.filter((x) => x.id !== t.id)); }}>{t.action.label}</button>}
    </div>)}</div>
  </ToastContext.Provider>;
}
const useToast = () => useContext(ToastContext);

// ---------------------------------------------------------------- icons
type IconName = keyof typeof Lucide;
function Icon({ name, size = 16, className }: { name: IconName | string; size?: number; className?: string }) {
  const I = (Lucide as any)[name] ?? Lucide.Circle;
  return <I size={size} className={className} strokeWidth={1.75} />;
}

// ---------------------------------------------------------------- layout
function Page({ title, subtitle, actions, toolbar, children, wide, live }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; toolbar?: ReactNode;
  children?: ReactNode; wide?: boolean; live?: string }) {
  return <div className={`ik-page ${wide ? 'wide' : ''}`}>
    <header className="ik-page-head">
      <div className="ik-page-titles"><h1>{title}</h1>{subtitle && <p>{subtitle}</p>}</div>
      {(actions || live) && <div className="ik-page-actions">{live && <Live sources={live} />}{actions}</div>}
    </header>
    {toolbar && <div className="ik-toolbar">{toolbar}</div>}
    <main className="ik-page-body">{children}</main>
  </div>;
}
/** "Live from HubSpot and Slack": the data refreshes on its own (useTool's every). */
function Live({ sources }: { sources: string }) { return <span className="ik-live"><span className="ik-pulse" />Live from {sources}</span>; }
function Section({ title, subtitle, actions, count, tone, children }: { title?: ReactNode; subtitle?: ReactNode; actions?: ReactNode; count?: number; tone?: 'risk';
  children?: ReactNode }) {
  return <section className="ik-section">
    {(title || actions) && <div className="ik-section-head"><h2>{title}{count !== undefined && <span className={`ik-count ${tone ?? ''}`}>{count}</span>}</h2>
      {(subtitle || actions) && <div className="ik-row" style={{ gap: 10, alignItems: 'center' }}>{subtitle && <p>{subtitle}</p>}{actions}</div>}</div>}
    {children}
  </section>;
}
/** The main column and a narrow one beside it (what changed, filters); stacks on a phone. */
function Split({ aside, asideWidth = 280, children }: { aside: ReactNode; asideWidth?: number; children?: ReactNode }) {
  return <div className="ik-split" style={{ gridTemplateColumns: `minmax(0, 1fr) ${asideWidth}px` }}><div style={{ minWidth: 0 }}>{children}</div><aside>{aside}</aside></div>;
}
function Grid({ min = 240, gap = 16, children }: { min?: number; gap?: number; children?: ReactNode }) {
  return <div className="ik-grid" style={{ gridTemplateColumns: `repeat(auto-fit, minmax(min(${min}px, 100%), 1fr))`, gap }}>{children}</div>;
}
function Stack({ gap = 12, children }: { gap?: number; children?: ReactNode }) { return <div className="ik-stack" style={{ gap }}>{children}</div>; }
function Row({ gap = 8, align = 'center', justify, wrap, children }: { gap?: number; align?: string; justify?: string; wrap?: boolean; children?: ReactNode }) {
  return <div className="ik-row" style={{ gap, alignItems: align, justifyContent: justify, flexWrap: wrap ? 'wrap' : undefined }}>{children}</div>;
}
function Card({ title, subtitle, actions, children, onClick, footer, flush }: { title?: ReactNode; subtitle?: ReactNode; actions?: ReactNode; children?: ReactNode; onClick?: () => void; footer?: ReactNode; flush?: boolean }) {
  return <div className={`ik-card ${onClick ? 'click' : ''} ${flush ? 'flush' : ''}`} onClick={onClick}>
    {(title || actions) && <div className="ik-card-head"><div className="ik-card-titles"><div className="ik-card-title">{title}</div>{subtitle && <div className="ik-card-sub">{subtitle}</div>}</div>{actions}</div>}
    <div className="ik-card-body">{children}</div>
    {footer && <div className="ik-card-foot">{footer}</div>}
  </div>;
}
function Heading({ children, level = 2 }: { children?: ReactNode; level?: 1 | 2 | 3 }) { const H = `h${level}` as 'h1'; return <H className="ik-heading">{children}</H>; }
function Text({ children, muted, size = 'md', mono }: { children?: ReactNode; muted?: boolean; size?: 'sm' | 'md' | 'lg'; mono?: boolean }) {
  return <span className={`ik-text ${size} ${muted ? 'muted' : ''} ${mono ? 'mono' : ''}`}>{children}</span>;
}

// ---------------------------------------------------------------- data display
const TONES = ['neutral', 'blue', 'green', 'amber', 'red', 'violet', 'pink', 'teal'] as const;
type Tone = (typeof TONES)[number];
// tone="auto": what a state's words mean first (done is green, blocked is red), otherwise a colour kept stable by its text
const MEANT: [RegExp, Tone][] = [
  [/^(done|closed|merged|complete(d)?|resolved|shipped|paid|succeeded|success|passed|active|live|healthy|approved|won)$/i, 'green'],
  [/^(blocked|failed|failure|error|overdue|urgent|critical|declined|rejected|lost|down|cancel(l)?ed|breached)$/i, 'red'],
  [/^(in review|review|pending|waiting|on hold|at risk|warning|high|degraded|draft|needs review)$/i, 'amber'],
  [/^(in progress|doing|started|running|open|in flight|medium|scheduled)$/i, 'blue'],
  [/^(backlog|todo|to do|new|triage|low|none|unassigned|idle|archived|paused)$/i, 'neutral'],
];
const hashTone = (s: string): Tone => MEANT.find(([re]) => re.test(s.trim()))?.[1] ?? TONES[1 + ([...s].reduce((a, c) => a + c.charCodeAt(0), 0) % (TONES.length - 1))];
function Badge({ children, tone = 'neutral', dot }: { children?: ReactNode; tone?: Tone | 'auto'; dot?: boolean }) {
  const t = tone === 'auto' ? hashTone(String(children)) : tone;
  return <span className={`ik-badge ${t}`}>{dot && <span className="ik-dot" />}{children}</span>;
}
function Avatar({ name, size = 24 }: { name: string; size?: number }) {
  const initials = (name || '?').split(/[\s._@-]+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('');
  return <span className={`ik-avatar ${hashTone(name || '?')}`} style={{ width: size, height: size, fontSize: size * 0.42 }} title={name}>{initials}</span>;
}
function Stat({ label, value, delta, hint, icon, trend }: { label: ReactNode; value: ReactNode; delta?: number | string; hint?: ReactNode; icon?: IconName | string; trend?: number[] }) {
  const d = typeof delta === 'number' ? delta : delta ? Number(String(delta).replace(/[^-\d.]/g, '')) : undefined;
  return <div className="ik-stat">
    <div className="ik-stat-label">{icon && <Icon name={icon} size={14} />}{label}</div>
    <div className="ik-stat-row"><div className="ik-stat-value">{value}</div>{trend && trend.length > 1 && <Sparkline values={trend} />}</div>
    {(delta !== undefined || hint) && <div className="ik-stat-foot">
      {delta !== undefined && <span className={`ik-delta ${d! > 0 ? 'up' : d! < 0 ? 'down' : ''}`}>{d! > 0 ? '↑' : d! < 0 ? '↓' : ''} {typeof delta === 'number' ? `${Math.abs(delta)}%` : String(delta).replace(/^[-+]/, '')}</span>}
      {hint && <span className="ik-stat-hint">{hint}</span>}</div>}
  </div>;
}
function Sparkline({ values, width = 84, height = 28 }: { values: number[]; width?: number; height?: number }) {
  const lo = Math.min(...values), hi = Math.max(...values), span = hi - lo || 1;
  const pts = values.map((v, i) => `${(i / (values.length - 1)) * width},${height - 2 - ((v - lo) / span) * (height - 4)}`).join(' ');
  return <svg className="ik-spark" width={width} height={height}><polyline points={pts} fill="none" strokeWidth={1.75} strokeLinejoin="round" strokeLinecap="round" /></svg>;
}
function Progress({ value, max = 100, tone = 'blue', label }: { value: number; max?: number; tone?: Tone; label?: ReactNode }) {
  const pct = Math.max(0, Math.min(100, (value / (max || 1)) * 100));
  return <div className="ik-progress">{label && <div className="ik-progress-label"><span>{label}</span><span>{Math.round(pct)}%</span></div>}
    <div className="ik-progress-track"><div className={`ik-progress-bar ${tone}`} style={{ width: `${pct}%` }} /></div></div>;
}
function Chart(props: any) {
  const r = useMemo(() => toChart(props), [JSON.stringify(props)]);
  if (!r.ok) return <div className="ik-empty-inline">Chart: {r.error}</div>;
  return <div className="ik-chart"><ChartView chart={r.value} compact={!props.title} /></div>;
}
function Skeleton({ lines = 3, height }: { lines?: number; height?: number }) {
  if (height) return <div className="ik-skel" style={{ height }} />;
  return <div className="ik-stack" style={{ gap: 8 }}>{Array.from({ length: lines }, (_, i) => <div key={i} className="ik-skel" style={{ height: 14, width: `${92 - i * 13}%` }} />)}</div>;
}
function EmptyState({ icon = 'Inbox', title, body, action }: { icon?: IconName | string; title: ReactNode; body?: ReactNode; action?: ReactNode }) {
  return <div className="ik-empty"><div className="ik-empty-icon"><Icon name={icon} size={22} /></div><div className="ik-empty-title">{title}</div>{body && <div className="ik-empty-body">{body}</div>}{action && <div className="ik-empty-act">{action}</div>}</div>;
}
function ErrorNote({ error, retry }: { error?: string; retry?: () => void }) {
  if (!error) return null;
  return <div className="ik-error"><Icon name="CircleAlert" size={15} /><span>{error}</span>{retry && <Button variant="ghost" size="sm" onClick={retry}>Try again</Button>}</div>;
}

// ---------------------------------------------------------------- inputs
function Button({ children, variant = 'secondary', size = 'md', icon, loading, kbd, ...rest }: { children?: ReactNode; variant?: 'primary' | 'secondary' | 'ghost' | 'danger'; size?: 'sm' | 'md';
  icon?: IconName | string; loading?: boolean; kbd?: string } & Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'children'>) {
  return <button className={`ik-btn ${variant} ${size}`} disabled={loading || rest.disabled} {...rest}>
    {loading ? <span className="ik-spin" /> : icon ? <Icon name={icon} size={size === 'sm' ? 14 : 15} /> : null}{children}{kbd && <kbd className="ik-kbd">{kbd}</kbd>}
  </button>;
}
function IconButton({ icon, label, ...rest }: { icon: IconName | string; label: string } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button className="ik-iconbtn" title={label} aria-label={label} {...rest}><Icon name={icon} size={16} /></button>;
}
function Field({ label, hint, children }: { label?: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return <label className="ik-field">{label && <span className="ik-field-label">{label}</span>}{children}{hint && <span className="ik-field-hint">{hint}</span>}</label>;
}
const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>((p, ref) => <input ref={ref} className="ik-input" {...p} />);
const Textarea = (p: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea className="ik-input ik-textarea" {...p} />;
function Select({ options, value, onChange, placeholder }: { options: (string | { value: string; label: string })[]; value?: string; onChange: (v: string) => void; placeholder?: string }) {
  return <select className="ik-input ik-select" value={value ?? ''} onChange={(e) => onChange(e.target.value)}>
    {placeholder && <option value="" disabled>{placeholder}</option>}
    {options.map((o) => typeof o === 'string' ? <option key={o} value={o}>{o}</option> : <option key={o.value} value={o.value}>{o.label}</option>)}
  </select>;
}
function SearchInput({ value, onChange, placeholder = 'Search' }: { value: string; onChange: (v: string) => void; placeholder?: string }) {
  return <div className="ik-search"><Icon name="Search" size={15} /><input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} />{value && <button onClick={() => onChange('')} aria-label="Clear"><Icon name="X" size={14} /></button>}</div>;
}
function Switch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label?: ReactNode }) {
  return <label className="ik-switch"><input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} /><span className="ik-switch-track" />{label}</label>;
}
function Tabs({ tabs, value, onChange }: { tabs: (string | { value: string; label: ReactNode; count?: number })[]; value: string; onChange: (v: string) => void }) {
  return <div className="ik-tabs" role="tablist">{tabs.map((t) => { const v = typeof t === 'string' ? t : t.value;
    return <button key={v} role="tab" aria-selected={v === value} className={v === value ? 'on' : ''} onClick={() => onChange(v)}>
      {typeof t === 'string' ? t : t.label}{typeof t !== 'string' && t.count !== undefined && <span className="ik-tab-count">{t.count}</span>}</button>; })}</div>;
}

// ---------------------------------------------------------------- tables, lists, boards
type Col<R> = { key: string; label?: ReactNode; width?: number | string; align?: 'left' | 'right' | 'center'; render?: (row: R) => ReactNode; sortable?: boolean };
const cellText = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
function Table<R extends Record<string, any>>({ columns, rows, rowKey = 'id', onRowClick, search, bulk, empty, loading, dense }: {
  columns: Col<R>[]; rows: R[] | undefined; rowKey?: string; onRowClick?: (r: R) => void; search?: string[] | boolean;
  bulk?: { label: string; icon?: string; variant?: 'primary' | 'danger' | 'secondary'; run: (rows: R[]) => void }[]; empty?: ReactNode; loading?: boolean; dense?: boolean }) {
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 } | null>(null);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const keys = search === true ? columns.map((c) => c.key) : search || [];
  const shown = useMemo(() => {
    let r = rows ?? [];
    if (q && keys.length) { const n = q.toLowerCase(); r = r.filter((x) => keys.some((k) => cellText(x[k]).toLowerCase().includes(n))); }
    if (sort) r = [...r].sort((a, b) => { const x = a[sort.key], y = b[sort.key]; return (typeof x === 'number' && typeof y === 'number' ? x - y : cellText(x).localeCompare(cellText(y), undefined, { numeric: true })) * sort.dir; });
    return r;
  }, [rows, q, sort, keys.join()]);
  const id = (r: R, i: number) => String(r[rowKey] ?? i);
  const picked = shown.filter((r, i) => sel.has(id(r, i)));
  return <div className="ik-table-wrap">
    {(keys.length > 0 || (bulk && picked.length > 0)) && <div className="ik-table-bar">
      {keys.length > 0 && <SearchInput value={q} onChange={setQ} placeholder={`Search ${rows?.length ?? ''}`.trim()} />}
      {bulk && picked.length > 0 && <div className="ik-bulk"><span>{picked.length} selected</span>{bulk.map((b) => <Button key={b.label} size="sm" variant={b.variant ?? 'secondary'} icon={b.icon} onClick={() => { b.run(picked); setSel(new Set()); }}>{b.label}</Button>)}</div>}
    </div>}
    <div className="ik-table-scroll"><table className={`ik-table ${dense ? 'dense' : ''}`}>
      <thead><tr>{bulk && <th className="ik-check"><input type="checkbox" checked={picked.length > 0 && picked.length === shown.length} onChange={(e) => setSel(e.target.checked ? new Set(shown.map(id)) : new Set())} /></th>}
        {columns.map((c) => <th key={c.key} style={{ width: c.width, textAlign: c.align }} className={c.sortable !== false ? 'sortable' : ''}
          onClick={() => c.sortable !== false && setSort((s) => (s?.key === c.key ? (s.dir === 1 ? { key: c.key, dir: -1 } : null) : { key: c.key, dir: 1 }))}>
          {c.label ?? c.key}{sort?.key === c.key && <span className="ik-sort">{sort.dir === 1 ? '↑' : '↓'}</span>}</th>)}</tr></thead>
      <tbody>{loading && !rows ? Array.from({ length: 4 }, (_, i) => <tr key={i}>{bulk && <td />}{columns.map((c) => <td key={c.key}><div className="ik-skel" style={{ height: 12 }} /></td>)}</tr>)
        : shown.map((r, i) => <tr key={id(r, i)} className={`${onRowClick ? 'click' : ''} ${sel.has(id(r, i)) ? 'sel' : ''}`} onClick={() => onRowClick?.(r)}>
          {bulk && <td className="ik-check" onClick={(e) => e.stopPropagation()}><input type="checkbox" checked={sel.has(id(r, i))} onChange={(e) => setSel((s) => { const n = new Set(s); if (e.target.checked) n.add(id(r, i)); else n.delete(id(r, i)); return n; })} /></td>}
          {columns.map((c) => <td key={c.key} style={{ textAlign: c.align }}>{c.render ? c.render(r) : cellText(r[c.key])}</td>)}</tr>)}</tbody>
    </table></div>
    {!loading && !shown.length && <div className="ik-table-empty">{q ? `Nothing matches “${q}”` : empty ?? 'Nothing here yet'}</div>}
  </div>;
}

function List<R>({ items, render, onClick, empty }: { items: R[] | undefined; render: (item: R) => ReactNode; onClick?: (item: R) => void; empty?: ReactNode }) {
  if (items && !items.length) return <div className="ik-table-empty">{empty ?? 'Nothing here yet'}</div>;
  return <div className="ik-list">{(items ?? []).map((it, i) => <div key={i} className={`ik-list-item ${onClick ? 'click' : ''}`} onClick={() => onClick?.(it)}>{render(it)}</div>)}</div>;
}

/** Columns from a field's values; dragging a card calls onMove, with the board updated first and restored if it fails. */
function Kanban<R extends Record<string, any>>({ columns, items, field, itemKey = 'id', renderCard, onMove, onCardClick, loading }: {
  columns: (string | { key: string; label?: ReactNode; tone?: Tone })[]; items: R[] | undefined; field: string; itemKey?: string;
  renderCard: (item: R) => ReactNode; onMove?: (item: R, to: string) => Promise<unknown> | unknown; onCardClick?: (item: R) => void; loading?: boolean }) {
  const cols = columns.map((c) => (typeof c === 'string' ? { key: c, label: c } : c));
  const [local, setLocal] = useState<R[] | undefined>(items);
  const [over, setOver] = useState<string | null>(null);
  const drag = useRef<R | null>(null);
  useEffect(() => setLocal(items), [items]);
  const drop = async (to: string) => {
    const it = drag.current; setOver(null); drag.current = null;
    if (!it || it[field] === to || !onMove) return;
    const before = local;
    setLocal((l) => (l ?? []).map((x) => (x[itemKey] === it[itemKey] ? { ...x, [field]: to } : x)));
    try { const r = await onMove(it, to); if (r === false) setLocal(before); } catch { setLocal(before); }
  };
  return <div className="ik-kanban">{cols.map((c) => { const list = (local ?? []).filter((x) => String(x[field]) === c.key);
    return <div key={c.key} className={`ik-kcol ${over === c.key ? 'over' : ''}`} onDragOver={(e) => { e.preventDefault(); setOver(c.key); }} onDragLeave={() => setOver(null)} onDrop={() => void drop(c.key)}>
      <div className="ik-kcol-head"><Badge tone={c.tone ?? 'auto'} dot>{c.label ?? c.key}</Badge><span className="ik-kcount">{list.length}</span></div>
      <div className="ik-kcards">{loading && !local ? <><div className="ik-skel" style={{ height: 64 }} /><div className="ik-skel" style={{ height: 64 }} /></>
        : list.map((it) => <div key={String(it[itemKey])} className="ik-kcard" draggable={!!onMove} onDragStart={() => { drag.current = it; }} onClick={() => onCardClick?.(it)}>{renderCard(it)}</div>)}
        {!loading && !list.length && <div className="ik-kempty">{onMove ? 'Drop here' : 'Empty'}</div>}</div>
    </div>; })}</div>;
}

function Timeline({ items }: { items: { time?: ReactNode; title: ReactNode; body?: ReactNode; tone?: Tone }[] }) {
  return <ol className="ik-timeline">{items.map((it, i) => <li key={i} className={it.tone ?? 'neutral'}><span className="ik-tl-dot" />
    <div className="ik-tl-main"><div className="ik-tl-title">{it.title}{it.time && <span className="ik-tl-time">{it.time}</span>}</div>{it.body && <div className="ik-tl-body">{it.body}</div>}</div></li>)}</ol>;
}

// ---------------------------------------------------------------- overlays
function Sheet({ open, onClose, title, children, footer, width = 440 }: { open: boolean; onClose: () => void; title?: ReactNode; children?: ReactNode; footer?: ReactNode; width?: number }) {
  useShortcut('Escape', onClose);
  return <div className={`ik-sheet-layer ${open ? 'open' : ''}`} aria-hidden={!open}>
    <div className="ik-scrim" onClick={onClose} />
    <aside className="ik-sheet" style={{ width: `min(${width}px, 100vw)` }}>
      <div className="ik-sheet-head"><div className="ik-sheet-title">{title}</div><IconButton icon="X" label="Close" onClick={onClose} /></div>
      <div className="ik-sheet-body">{open && children}</div>
      {footer && <div className="ik-sheet-foot">{footer}</div>}
    </aside>
  </div>;
}
function Dialog({ open, onClose, title, children, footer }: { open: boolean; onClose: () => void; title?: ReactNode; children?: ReactNode; footer?: ReactNode }) {
  useShortcut('Escape', onClose);
  if (!open) return null;
  return <div className="ik-dialog-layer"><div className="ik-scrim" onClick={onClose} />
    <div className="ik-dialog" role="dialog"><div className="ik-sheet-head"><div className="ik-sheet-title">{title}</div><IconButton icon="X" label="Close" onClick={onClose} /></div>
      <div className="ik-dialog-body">{children}</div>{footer && <div className="ik-sheet-foot">{footer}</div>}</div></div>;
}
/** ⌘K: every action the app offers, filtered as you type. */
function CommandBar({ actions, label = 'Do anything' }: { actions: { label: string; hint?: string; icon?: string; run: () => void }[]; label?: string }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [i, setI] = useState(0);
  useShortcut('k', () => setOpen((o) => !o), { meta: true });
  const list = actions.filter((a) => a.label.toLowerCase().includes(q.toLowerCase()));
  const go = (a?: { run: () => void }) => { if (!a) return; setOpen(false); setQ(''); a.run(); };
  if (!open) return <button className="ik-cmd-hint" onClick={() => setOpen(true)}>{label}<kbd>⌘K</kbd></button>;
  return <div className="ik-dialog-layer"><div className="ik-scrim" onClick={() => setOpen(false)} />
    <div className="ik-cmd"><div className="ik-search big"><Icon name="Search" size={16} /><input autoFocus value={q} placeholder="Type a command" onChange={(e) => { setQ(e.target.value); setI(0); }}
      onKeyDown={(e) => { if (e.key === 'ArrowDown') setI((x) => Math.min(x + 1, list.length - 1)); else if (e.key === 'ArrowUp') setI((x) => Math.max(x - 1, 0)); else if (e.key === 'Enter') go(list[i]); else if (e.key === 'Escape') setOpen(false); }} /></div>
      <div className="ik-cmd-list">{list.map((a, k) => <button key={a.label} className={k === i ? 'on' : ''} onMouseEnter={() => setI(k)} onClick={() => go(a)}>
        {a.icon && <Icon name={a.icon} size={15} />}<span>{a.label}</span>{a.hint && <span className="ik-cmd-sub">{a.hint}</span>}</button>)}
        {!list.length && <div className="ik-table-empty">No command matches</div>}</div></div></div>;
}
/** "Ask Pingu about this view": the question goes to the conversation, with what the app says the person is looking at. */
function Ask({ placeholder = 'Ask Pingu about this…', context }: { placeholder?: string; context?: string | Record<string, unknown> }) {
  const ask = useAsk(); const share = useShareContext();
  const [q, setQ] = useState('');
  const send = async () => { if (!q.trim()) return; if (context) await share(context); await ask(q.trim()); setQ(''); };
  return <div className="ik-ask"><Icon name="Sparkles" size={15} /><input value={q} placeholder={placeholder} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void send()} />
    <Button size="sm" variant="primary" disabled={!q.trim()} onClick={() => void send()}>Ask</Button></div>;
}


// ---------------------------------------------------------------- words written from the data (asks: true)
/** Pingu writes from what the app passes, as the viewer: a recorded run that sees only `data`. Re-asked only when the data changes. */
function useBrief(question: string, data: unknown, opts: { skip?: boolean } = {}) {
  const { bridge } = useHostContext();
  const [text, setText] = useState<string>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const key = JSON.stringify(data ?? null);
  useEffect(() => {
    if (opts.skip || data === undefined) return;
    let live = true;
    setLoading(true); setError(undefined);
    bridge.callServerTool({ name: 'igloo:ask', arguments: { question, data } })
      .then((r) => { if (live) setText(String(dataOf(r) ?? '')); })
      .catch((e: Error) => { if (live) setError(e.message); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [question, key, opts.skip]);
  return { text, error, loading };
}

/** Ask about something on demand (what the person selected): ask(question, data) → the answer appears in `text`. */
function useAnswer() {
  const { bridge } = useHostContext();
  const [state, setState] = useState<{ question?: string; text?: string; error?: string; loading: boolean }>({ loading: false });
  const ask = useCallback(async (question: string, data: unknown) => {
    setState({ question, loading: true });
    try { setState({ question, text: String(dataOf(await bridge.callServerTool({ name: 'igloo:ask', arguments: { question, data } })) ?? ''), loading: false }); }
    catch (e: any) { setState({ question, error: e.message, loading: false }); }
  }, []);
  return { ...state, ask, clear: () => setState({ loading: false }) };
}

/** Written words with their figures picked out and *the thing to act on* marked. */
// amounts, percents and counts with a unit; a day of the month ("December 4") is a date, not a figure
const FIG = /(\$\d[\d,]*(?:\.\d+)?(?:\s?(?:k|K|m|M|bn))?|\d[\d,]*(?:\.\d+)?(?:%|\s?(?:k|K|m|M|bn)\b|\s(?:days?|hours?|weeks?|months?|deals?|items?|issues?|tickets?|orders?)\b))/;
const MONTH = /(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s$/i;
function Prose({ text }: { text: string }) {
  return <>{text.split(/(\*[^*]+\*)/).map((part, i) => part.startsWith('*') && part.endsWith('*') && part.length > 2
    ? <em key={i}>{part.slice(1, -1)}</em>
    : part.split(FIG).map((x, j, all) => (j % 2 && !MONTH.test(all[j - 1] ?? '') ? <span key={`${i}-${j}`} className="ik-fig">{x}</span> : x)))}</>;
}

/** The opening of an app: one or two sentences on what matters now, written by Pingu from `data` (or given as `text`). */
function Brief({ question = 'In two sentences, what matters most here right now and what should I do first?', data, text, by, size = 'lg' }:
  { question?: string; data?: unknown; text?: string; by?: string; size?: 'lg' | 'md' }) {
  const w = useBrief(question, data, { skip: text !== undefined || data === undefined });
  const words = text ?? w.text;
  return <section className="ik-brief">
    {words ? <p className={`ik-lede ${size === 'md' ? 'md' : ''}`}><Prose text={words} /></p>
      : w.error ? <ErrorNote error={w.error} /> : <div className="ik-brief-skel"><div className="ik-skel" style={{ width: '88%' }} /><div className="ik-skel" style={{ width: '64%' }} /></div>}
    {words && text === undefined && <div className="ik-byline"><span className="ik-pingu" />{by ?? 'Pingu, from what this page shows'}{w.loading && ' · updating…'}</div>}
  </section>;
}

// ---------------------------------------------------------------- what needs the person
type NeedTone = 'risk' | 'warn' | 'new' | 'good' | 'neutral';
/** A suggested next step, one click away. */
function Suggest({ children, onClick, on, disabled }: { children: ReactNode; onClick?: () => void; on?: boolean; disabled?: boolean }) {
  return <button className={`ik-suggest ${on ? 'on' : ''}`} onClick={onClick} disabled={disabled}><span className="ik-spark">✦</span>{children}</button>;
}
/** The few things that need the person, each with why and one suggested action; an action can open a preview in place
 *  (a VendorView of the draft it would send, a form) before anything is done. */
function Attention({ items, empty = 'Nothing needs you right now.' }: { empty?: ReactNode; items: { id: string; tone?: NeedTone; text: ReactNode;
  action?: { label: string; run?: () => unknown; preview?: ReactNode }; done?: ReactNode }[] }) {
  const [open, setOpen] = useState<string | null>(null);
  if (!items.length) return <div className="ik-text muted">{empty}</div>;
  return <div>{items.map((it) => <div key={it.id} className={`ik-need ${open === it.id ? 'open' : ''}`}>
    <div className="ik-need-row"><span className={`ik-need-bar ${it.tone ?? 'neutral'}`} /><div className="ik-need-text">{it.text}</div>
      {it.done ? <span className="ik-done">{it.done}</span> : it.action && <Suggest on={open === it.id}
        onClick={() => (it.action!.preview ? setOpen(open === it.id ? null : it.id) : void it.action!.run?.())}>{it.action.label}</Suggest>}</div>
    {open === it.id && !it.done && it.action?.preview && <div className="ik-need-body">{it.action.preview}</div>}
  </div>)}</div>;
}
/** What changed since the person last looked. */
function Changes({ items, empty = 'No changes.' }: { empty?: ReactNode; items: { title: ReactNode; when?: ReactNode; tone?: NeedTone }[] }) {
  if (!items.length) return <div className="ik-text muted sm">{empty}</div>;
  return <ol className="ik-changes">{items.map((c, i) => <li key={i} style={{ animationDelay: `${i * 60}ms` }}><span className={`ik-cdot ${c.tone ?? 'new'}`} />
    <div>{c.title}{c.when && <div className="ik-when">{c.when}</div>}</div></li>)}</ol>;
}

// ---------------------------------------------------------------- rows: a list people work through
/** A letter mark whose colour is fixed by the name (companies, projects). */
function Mark({ name }: { name: string }) {
  const h = [...(name || '?')].reduce((a, c) => a + c.charCodeAt(0), 0) % 360;
  return <span className="ik-mark" style={{ ['--h' as any]: h }}>{(name || '?')[0]!.toUpperCase()}</span>;
}
/** Where something is in a sequence of stages. */
function Stages({ stages, at, done }: { stages: string[]; at: string | number; done?: boolean }) {
  const i = typeof at === 'number' ? at : stages.indexOf(at);
  return <div className={`ik-stages ${done || i === stages.length - 1 ? 'done' : ''}`}>{stages.map((s, k) => <span key={s} className={`ik-seg ${k < i ? 'past' : k === i ? 'now' : ''}`} />)}
    <span className="ik-stages-label">{stages[i] ?? String(at)}</span></div>;
}
/** A value people change where they see it: click, type, Enter saves (through your action, as them), Escape cancels. */
function Editable({ value, onSave, format = (v) => String(v ?? ''), parse = (s) => s, hint = '↵ saves, as you' }: { value: unknown; onSave: (v: any) => unknown;
  format?: (v: any) => ReactNode; parse?: (s: string) => unknown; hint?: string }) {
  const [editing, setEditing] = useState(false);
  if (!editing) return <button className="ik-editable" onClick={(e) => { e.stopPropagation(); setEditing(true); }}>{format(value)}</button>;
  return <span className="ik-edit" onClick={(e) => e.stopPropagation()}><input autoFocus defaultValue={typeof value === 'number' ? value.toLocaleString() : String(value ?? '')}
    onKeyDown={(e) => { if (e.key === 'Enter') { setEditing(false); void onSave(parse((e.target as HTMLInputElement).value)); } if (e.key === 'Escape') setEditing(false); }}
    onBlur={() => setEditing(false)} /><span className="ik-edit-hint">{hint}</span></span>;
}

type RowsProps<R> = { items: R[] | undefined; rowKey?: string; loading?: boolean; empty?: ReactNode; onRowClick?: (r: R) => void;
  lead?: (r: R) => ReactNode; title: (r: R) => ReactNode; sub?: (r: R) => ReactNode | { text: ReactNode; tone?: NeedTone } | null | undefined;
  middle?: (r: R) => ReactNode; value?: (r: R) => ReactNode; aside?: (r: R) => ReactNode;
  select?: { actions?: { label: string; run: (rows: R[]) => unknown }[]; ask?: { placeholder?: string; data?: (rows: R[]) => unknown } } };
/** The main list of an app: no boxes, the row's second line says what matters about it, and selecting rows lets the
 *  person act on them together or ask Pingu about them (the answer appears under the list). */
function Rows<R extends Record<string, any>>({ items, rowKey = 'id', loading, empty = 'Nothing here yet', onRowClick, lead, title, sub, middle, value, aside, select }: RowsProps<R>) {
  const [sel, setSel] = useState<Set<string>>(new Set());
  const answer = useAnswer();
  const [q, setQ] = useState('');
  const id = (r: R, i: number) => String(r[rowKey] ?? i);
  const list = items ?? [];
  const picked = list.filter((r, i) => sel.has(id(r, i)));
  const cols = [select ? '22px' : '', 'minmax(0, 1.6fr)', middle ? 'minmax(150px, 1.1fr)' : '', value ? 'minmax(90px, auto)' : '', aside ? 'minmax(110px, auto)' : ''].filter(Boolean).join(' ');
  const send = () => { if (q.trim()) void answer.ask(q.trim(), select?.ask?.data ? select.ask.data(picked) : picked); };
  return <div>
    <div className={`ik-rows ${sel.size ? 'selecting' : ''}`}>
      {loading && !items ? Array.from({ length: 4 }, (_, i) => <div key={i} className="ik-r" style={{ gridTemplateColumns: '1fr' }}><div className="ik-skel" style={{ height: 34 }} /></div>)
        : list.map((r, i) => { const k = id(r, i); const s = sub?.(r); const st = s && typeof s === 'object' && 'text' in (s as any) ? s as { text: ReactNode; tone?: NeedTone } : { text: s as ReactNode };
          return <div key={k} className={`ik-r ${select ? 'has-check' : ''} ${sel.has(k) ? 'sel' : ''} ${onRowClick ? 'click' : ''}`} style={{ gridTemplateColumns: cols, animationDelay: `${Math.min(i, 12) * 45}ms` }}
            onClick={() => onRowClick?.(r)}>
            {select && <label className="ik-r-check" onClick={(e) => e.stopPropagation()}><input type="checkbox" checked={sel.has(k)}
              onChange={() => setSel((x) => { const n = new Set(x); if (n.has(k)) n.delete(k); else n.add(k); return n; })} /></label>}
            <div className="ik-r-lead">{lead?.(r)}<div style={{ minWidth: 0 }}><div className="ik-r-title">{title(r)}</div>
              {st.text !== undefined && st.text !== null && <div className={`ik-r-sub ${st.tone ?? ''}`}>{st.text}</div>}</div></div>
            {middle && <div className="ik-r-hide">{middle(r)}</div>}
            {value && <div className="ik-r-value">{value(r)}</div>}
            {aside && <div className="ik-r-aside ik-r-hide">{aside(r)}</div>}
          </div>; })}
      {!loading && items && !list.length && <div className="ik-rows-empty">{empty}</div>}
    </div>
    {(answer.loading || answer.text || answer.error) && <div className="ik-answer"><span className="ik-pingu" /><div style={{ flex: 1 }}>
      <div className="ik-answer-q">{answer.question}</div>
      {answer.loading ? <div className="ik-skel" style={{ height: 16, marginTop: 10, width: '80%' }} /> : answer.error ? <p className="ik-text muted">{answer.error}</p> : <p><Prose text={answer.text!} /></p>}
      <div className="ik-answer-acts"><button className="ik-link" onClick={answer.clear}>Dismiss</button></div></div></div>}
    {select && picked.length > 0 && <div className="ik-selbar">
      <span>{picked.length} selected</span><span className="sep" />
      {(select.actions ?? []).map((a) => <button key={a.label} className="ik-selbtn" onClick={() => { void a.run(picked); setSel(new Set()); }}>{a.label}</button>)}
      {select.ask && <div className="ik-selask"><span className="ik-spark">✦</span><input value={q} placeholder={select.ask.placeholder ?? 'Ask about these…'}
        onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && send()} /><kbd>↵</kbd></div>}
      <button className="ik-selbtn" aria-label="Clear selection" onClick={() => setSel(new Set())}>✕</button>
    </div>}
  </div>;
}

/** A number that counts up when it first appears. */
function Num({ value, format = (n: number) => fmt.number(n) }: { value: number; format?: (n: number) => ReactNode }) {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) { setN(value); return; }
    const from = n, t0 = performance.now(); let raf = 0;
    const tick = (t: number) => { const k = Math.min(1, (t - t0) / 800); setN(from + (value - from) * (1 - Math.pow(1 - k, 3))); if (k < 1) raf = requestAnimationFrame(tick); };
    raf = requestAnimationFrame(tick); return () => cancelAnimationFrame(raf);
  }, [value]);
  return <>{format(n)}</>;
}

// ---------------------------------------------------------------- a vendor's view, placed in the app
/** A connected service's own interface (an MCP App), here in this app. Igloo draws it over this spot in its own sandbox
 *  and calls `tool` with `args` as the person using the app; the view must be listed in the app's views. */
let slotSeq = 0;
function VendorView({ app, tool, args, height = 320 }: { app: string; tool?: string; args?: Record<string, unknown>; height?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const id = useMemo(() => `slot-${++slotSeq}`, []);
  const [h, setH] = useState(height);
  const key = JSON.stringify(args ?? {});
  useEffect(() => {
    let raf = 0;
    const report = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => {
      const r = ref.current?.getBoundingClientRect();
      if (r) window.parent.postMessage({ igloo: 'slot', id, app, tool, args: args ?? {}, rect: { x: r.left, y: r.top, w: r.width, h: r.height } }, '*');
    }); };
    const sized = (e: MessageEvent) => { if (e.source === window.parent && e.data?.igloo === 'slot-size' && e.data.id === id && typeof e.data.height === 'number') setH(Math.max(80, e.data.height)); };
    const ro = new ResizeObserver(report);
    if (ref.current) ro.observe(ref.current);
    ro.observe(document.body);
    addEventListener('scroll', report, true); addEventListener('resize', report); addEventListener('message', sized);
    report();
    return () => {
      ro.disconnect(); cancelAnimationFrame(raf);
      removeEventListener('scroll', report, true); removeEventListener('resize', report); removeEventListener('message', sized);
      window.parent.postMessage({ igloo: 'slot', id, app, rect: null }, '*');
    };
  }, [app, tool, key]);
  return <div ref={ref} className="ik-vendor" style={{ height: h }} aria-label={`${app} view`} />;
}

// ---------------------------------------------------------------- formatting
const fmt = {
  number: (n: unknown, d = 0) => (typeof n === 'number' ? n.toLocaleString(undefined, { maximumFractionDigits: d }) : cellText(n)),
  money: (n: unknown, currency = 'USD') => (typeof n === 'number' ? n.toLocaleString(undefined, { style: 'currency', currency, maximumFractionDigits: n >= 1000 ? 0 : 2 }) : cellText(n)),
  /** $126k, $1.2M: for amounts people compare at a glance (fmt.money where the exact figure matters) */
  moneyShort: (n: unknown, currency = 'USD') => (typeof n === 'number' ? Intl.NumberFormat(undefined, { style: 'currency', currency, notation: 'compact', maximumFractionDigits: Math.abs(n) >= 1e6 ? 1 : 0 }).format(n).replace('K', 'k') : cellText(n)),
  percent: (n: unknown, d = 0) => (typeof n === 'number' ? `${(n * (Math.abs(n) <= 1 ? 100 : 1)).toFixed(d)}%` : cellText(n)),
  compact: (n: unknown) => (typeof n === 'number' ? Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(n) : cellText(n)),
  date: (v: unknown) => { const d = new Date(String(v)); return isNaN(+d) ? cellText(v) : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' }); },
  ago: (v: unknown) => { const d = new Date(String(v)); if (isNaN(+d)) return cellText(v); const s = (Date.now() - +d) / 1000;
    return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 86400 ? `${Math.round(s / 3600)}h ago` : s < 604800 ? `${Math.round(s / 86400)}d ago` : fmt.date(v); },
};

// ---------------------------------------------------------------- point to edit
// Igloo turns picking on; the part under the pointer is outlined, and a click names it by its component path (the
// app's own components keep their names when built; the kit's are named here) instead of acting on it.
function componentPath(el: Element): string[] {
  const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
  const names: string[] = [];
  for (let f = key ? (el as any)[key] : null; f; f = f.return) {
    if (typeof f.type !== 'function') continue;
    const n = KIT_NAMES.get(f.type) ?? f.type.displayName ?? f.type.name;
    if (n && /^[A-Z][A-Za-z0-9]{2,}$/.test(n) && names[0] !== n) names.unshift(n);
  }
  return names;
}
function startPicking() {
  const box = document.createElement('div'); box.className = 'ik-pick';
  let on = false, at: Element | null = null;
  const move = (e: MouseEvent) => {
    if (!on) return;
    at = e.target as Element; const r = at.getBoundingClientRect();
    Object.assign(box.style, { display: 'block', left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    box.dataset.name = componentPath(at).slice(-1)[0] ?? at.tagName.toLowerCase();
  };
  const click = (e: MouseEvent) => {
    if (!on) return;
    e.preventDefault(); e.stopPropagation();
    const el = e.target as Element;
    window.parent.postMessage({ igloo: 'picked', path: componentPath(el), text: (el as HTMLElement).innerText?.replace(/\s+/g, ' ').trim().slice(0, 140) ?? '' }, '*');
  };
  addEventListener('message', (e) => {
    if (e.source !== window.parent || e.data?.igloo !== 'pick') return;
    on = !!e.data.on; box.style.display = 'none'; document.documentElement.classList.toggle('ik-picking', on);
    if (on && !box.isConnected) document.body.appendChild(box);
  });
  addEventListener('mousemove', move, true);
  addEventListener('click', click, true);
}

const Kit = {
  React, jsxRuntime, mount,
  useTool, useAction, useAppState, useAsk, useShareContext, useHost, useShortcut, useToast, useBrief, useAnswer,
  useState, useEffect, useMemo, useCallback, useRef,
  Page, Section, Split, Grid, Stack, Row, Card, Heading, Text, Live,
  Brief, Prose, Attention, Suggest, Changes, Rows, Mark, Stages, Editable, Num,
  Badge, Avatar, Stat, Sparkline, Progress, Chart, Skeleton, EmptyState, ErrorNote, Icon,
  Button, IconButton, Field, Input, Textarea, Select, SearchInput, Switch, Tabs,
  Table, List, Kanban, Timeline, Sheet, Dialog, CommandBar, Ask, VendorView, fmt,
};
const KIT_NAMES = new Map<unknown, string>(Object.entries(Kit).filter(([k, v]) => typeof v === 'function' && /^[A-Z]/.test(k)).map(([k, v]) => [v, k]));
(window as any).IglooKit = Kit;
startPicking();
export type IglooKit = typeof Kit;
