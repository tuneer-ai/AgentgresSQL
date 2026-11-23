import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Bot, Check, CircleAlert, CircleCheck, CircleX, Clock, Code2, Copy, Database, Globe, Hand, LoaderCircle, Plug, Server, Sparkles, Wrench, X } from 'lucide-react';
import { api } from './api';

// ---------------------------------------------------------------- routing (hash based)
export function useRoute(): string[] {
  const [h, setH] = useState(location.hash);
  useEffect(() => { const f = () => setH(location.hash); addEventListener('hashchange', f); return () => removeEventListener('hashchange', f); }, []);
  return (h.replace(/^#\/?/, '') || 'home').split('/').map(decodeURIComponent);
}
export const go = (path: string) => { location.hash = `#/${path}`; };
export const href = (path: string) => `#/${path}`;

// ---------------------------------------------------------------- data
export function useQuery<T = any>(name: string | null, args: Record<string, unknown> = {}, opts: { poll?: number } = {}) {
  const [data, setData] = useState<T | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [loading, setLoading] = useState(true);
  const key = name ? `${name}?${JSON.stringify(args)}` : null;
  const seq = useRef(0);
  const load = useCallback(async () => {
    if (!name) { setLoading(false); return; }
    const n = ++seq.current;
    try { const d = await api.q<T>(name, args); if (n === seq.current) { setData(d); setError(undefined); } }
    catch (e: any) { if (n === seq.current) setError(e.message); }
    finally { if (n === seq.current) setLoading(false); }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  useEffect(() => { setLoading(true); void load(); }, [load]);
  useEffect(() => { if (!opts.poll) return; const t = setInterval(() => void load(), opts.poll); return () => clearInterval(t); }, [load, opts.poll]);
  return { data, error, loading, reload: load, setData };
}

export const InfoContext = createContext<any>(null);
export const useInfo = () => useContext(InfoContext);

// ---------------------------------------------------------------- toasts
type Toast = { id: number; text: string; kind?: 'good' | 'bad' };
const ToastContext = createContext<(text: string, kind?: 'good' | 'bad') => void>(() => {});
export function ToastProvider({ children }: { children: ReactNode }) {
  const [list, setList] = useState<Toast[]>([]);
  const push = useCallback((text: string, kind?: 'good' | 'bad') => {
    const id = Date.now() + Math.random();
    setList((l) => [...l, { id, text, kind }]);
    setTimeout(() => setList((l) => l.filter((t) => t.id !== id)), kind === 'bad' ? 9000 : 4000);
  }, []);
  return <ToastContext.Provider value={push}>{children}<div className="toasts">{list.map((t) => <div key={t.id} className={`toast ${t.kind ?? ''}`}>{t.text}</div>)}</div></ToastContext.Provider>;
}
export const useToast = () => useContext(ToastContext);

/** Run an action with a busy flag and an error toast. */
export function useAction() {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const run = useCallback(async <T,>(f: () => Promise<T>, ok?: string): Promise<T | undefined> => {
    setBusy(true);
    try { const r = await f(); if (ok) toast(ok, 'good'); return r; }
    catch (e: any) { toast(e.message, 'bad'); return undefined; }
    finally { setBusy(false); }
  }, [toast]);
  return { busy, run };
}

// ---------------------------------------------------------------- formatting
export const money = (v: unknown, digits = 4) => (v === null || v === undefined ? '—' : `$${Number(v).toFixed(digits)}`);
export const pct = (v: unknown) => (v === null || v === undefined ? '—' : `${Math.round(Number(v) * 1000) / 10}%`);
export function ago(t?: string | null) {
  if (!t) return '—';
  const s = (Date.now() - new Date(t).getTime()) / 1000;
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
export function dur(a?: string | null, b?: string | null) {
  if (!a) return '—';
  const s = ((b ? new Date(b) : new Date()).getTime() - new Date(a).getTime()) / 1000;
  return s < 60 ? `${s.toFixed(1)} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`;
}
export const short = (id?: string) => (id ? id.slice(0, 8) : '');
export const text = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));

// ---------------------------------------------------------------- small components
export function Btn({ kind, sm, icon, children, ...p }: { kind?: 'primary' | 'danger' | 'ghost' | 'good'; sm?: boolean; icon?: ReactNode } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button {...p} className={`btn ${kind ?? ''} ${sm ? 'sm' : ''} ${p.className ?? ''}`}>{icon}{children}</button>;
}
export const Badge = ({ kind, children, mono }: { kind?: string; children: ReactNode; mono?: boolean }) => <span className={`badge ${kind ?? ''} ${mono ? 'mono' : ''}`}>{children}</span>;

const STATUS: Record<string, string> = {
  succeeded: 'good', committed: 'good', active: 'good', passed: 'good', approved: 'good', done: 'good', allowed: 'info', pass: 'good',
  running: 'info', runnable: 'info', pending: 'info', proposed: 'info', in_progress: 'info',
  waiting: 'warn', awaiting_approval: 'warn', candidate: 'warn', draft: 'warn', warn: 'warn', require_approval: 'warn', rejected: 'warn',
  failed: 'bad', blocked: 'bad', budget_exceeded: 'bad', timed_out: 'bad', denied: 'bad', deny: 'bad', retired: 'bad', expired: 'bad', fail: 'bad',
  cancelled: '', compensated: '',
};
export function Status({ s }: { s?: string | null }) {
  if (!s) return null;
  const k = STATUS[s] ?? '';
  const icon = k === 'good' ? <CircleCheck size={12} /> : k === 'bad' ? <CircleX size={12} /> : k === 'warn' ? (s === 'awaiting_approval' || s === 'waiting' ? <Hand size={12} /> : <Clock size={12} />)
    : s === 'running' || s === 'runnable' ? <LoaderCircle size={12} className="spin" /> : null;
  return <span className={`badge ${k}`}>{icon}{s.replace(/_/g, ' ')}</span>;
}

export function KindIcon({ kind, size = 16 }: { kind: string; size?: number }) {
  const I = { sql: Database, code: Code2, function: Server, http: Globe, mcp: Plug, agent: Bot, builtin: Wrench, skill: Sparkles }[kind] ?? Wrench;
  return <I size={size} />;
}
export const KindBox = ({ kind, size = 16 }: { kind: string; size?: number }) => <span className={`ic-box ${kind}`}><KindIcon kind={kind} size={size} /></span>;
export const KIND_LABEL: Record<string, string> = { sql: 'SQL', code: 'Code', function: 'Function', http: 'HTTP API', mcp: 'MCP', agent: 'Agent' };

export function Json({ v, max }: { v: unknown; max?: number }) {
  if (v === undefined) return null;
  let s = typeof v === 'string' ? v : JSON.stringify(v, null, 2);
  if (max && s.length > max) s = s.slice(0, max) + '\n…';
  return <pre className="json">{s}</pre>;
}

const SQL_KW = /\b(CREATE|TOOL|AGENT|AGENTS|MODEL|POLICY|PROVIDER|KIND|PARAMS|DESCRIPTION|AS|TARGET|HTTP|MCP|LAMBDA|COMMAND|WITH|TOOLS|SKILLS|SKILL|INSTRUCTIONS|OUTPUT|OPTIONAL|CHECK|IN|ON|ALL|BEFORE|CALL|OF|OUTPUT|RUN|START|ELSE|DENY|WARN|REQUIRE|APPROVAL|FROM|WITHIN|MESSAGE|PRIORITY|SECRET|ADD|TEST|TO|CONTEXT|EXPECT|PASS|FAIL|INPUT|APPROVE|BECAUSE|BY|ATTACH|DETACH|CANCEL|REPLAY|SELECT|JSON|GET|POST|PUT|PATCH|DELETE|NOT|AND|OR|NULL|ARRAY|SHOW|RUNS|APPROVALS|WHERE|ORDER|LIMIT|JOIN|GROUP)\b/g;
function highlight(sql: string) {
  const out: ReactNode[] = [];
  const re = /(--[^\n]*)|('(?:[^']|'')*')|(\$[a-z0-9]*\$[\s\S]*?\$[a-z0-9]*\$)|\b(\d+(?:\.\d+)?)\b/gi;
  let last = 0; let m: RegExpExecArray | null; let i = 0;
  const kw = (s: string) => s.split(SQL_KW).map((part, k) => (k % 2 ? <span key={`${i}-${k}`} className="kw">{part}</span> : part));
  while ((m = re.exec(sql))) {
    out.push(...kw(sql.slice(last, m.index)));
    i++;
    out.push(<span key={`m${i}`} className={m[1] ? 'cm' : m[4] ? 'num' : 'str'}>{m[0]}</span>);
    last = m.index + m[0].length;
  }
  out.push(...kw(sql.slice(last)));
  return out;
}
export function Code({ sql, wrap, copy = true, title }: { sql: string; wrap?: boolean; copy?: boolean; title?: string }) {
  const [done, setDone] = useState(false);
  return <div className="code-box">
    {title && <div className="row small muted" style={{ marginBottom: 6 }}>{title}</div>}
    <pre className={`code ${wrap ? 'wrap' : ''}`}>{highlight(sql)}</pre>
    {copy && <button className="icon-btn copy" style={title ? { top: 30 } : undefined} title="Copy" onClick={() => { void navigator.clipboard?.writeText(sql); setDone(true); setTimeout(() => setDone(false), 1200); }}>{done ? <Check size={14} /> : <Copy size={14} />}</button>}
  </div>;
}

export function Modal({ title, onClose, children, foot, wide }: { title: ReactNode; onClose: () => void; children: ReactNode; foot?: ReactNode; wide?: boolean }) {
  useEffect(() => { const f = (e: KeyboardEvent) => e.key === 'Escape' && onClose(); addEventListener('keydown', f); return () => removeEventListener('keydown', f); }, [onClose]);
  return <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
    <div className={`modal ${wide ? 'wide' : ''}`}>
      <div className="m-head"><div className="grow">{title}</div><button className="icon-btn" onClick={onClose}><X size={16} /></button></div>
      <div className="m-body">{children}</div>
      {foot && <div className="m-foot">{foot}</div>}
    </div>
  </div>;
}
export function Drawer({ title, onClose, children, actions }: { title: ReactNode; onClose: () => void; children: ReactNode; actions?: ReactNode }) {
  useEffect(() => { const f = (e: KeyboardEvent) => e.key === 'Escape' && onClose(); addEventListener('keydown', f); return () => removeEventListener('keydown', f); }, [onClose]);
  return <div className="drawer"><div className="m-head"><div className="grow ellipsis">{title}</div>{actions}<button className="icon-btn" onClick={onClose}><X size={16} /></button></div><div className="m-body">{children}</div></div>;
}

export function Field({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return <label className="f"><div className="l">{label}{hint && <span className="h">{hint}</span>}</div>{children}</label>;
}
export function Check2({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode; hint?: ReactNode }) {
  return <label className="check"><input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} /><span><div>{label}</div>{hint && <div className="h">{hint}</div>}</span></label>;
}
export function Seg<T extends string>({ value, options, onChange }: { value: T; options: { value: T; label: ReactNode }[]; onChange: (v: T) => void }) {
  return <div className="seg">{options.map((o) => <button key={o.value} type="button" className={o.value === value ? 'on' : ''} onClick={() => onChange(o.value)}>{o.label}</button>)}</div>;
}
export function Tabs<T extends string>({ value, tabs, onChange }: { value: T; tabs: { value: T; label: ReactNode }[]; onChange: (v: T) => void }) {
  return <div className="tabs">{tabs.map((t) => <button key={t.value} className={t.value === value ? 'on' : ''} onClick={() => onChange(t.value)}>{t.label}</button>)}</div>;
}
export const Empty = ({ title, children }: { title: ReactNode; children?: ReactNode }) => <div className="empty"><div className="big">{title}</div>{children}</div>;
export const Spinner = () => <div className="empty"><LoaderCircle className="spin" size={20} /></div>;
export const ErrorBox = ({ error }: { error?: string }) => (error ? <div className="err"><CircleAlert size={14} style={{ verticalAlign: -2, marginRight: 6 }} />{error}</div> : null);

export function PageHead({ title, sub, actions }: { title: ReactNode; sub?: ReactNode; actions?: ReactNode }) {
  return <div className="page-head"><div><h1>{title}</h1>{sub && <div className="sub">{sub}</div>}</div>{actions && <div className="actions">{actions}</div>}</div>;
}

/** Parse JSON typed in a textarea; undefined for empty. */
export function parseJson(s: string, what = 'JSON'): unknown {
  if (!s.trim()) return undefined;
  try { return JSON.parse(s); } catch (e: any) { throw new Error(`${what} is not valid JSON: ${e.message}`); }
}

// ---------------------------------------------------------------- charts (single series; colour is never the only carrier)
export function BarChart({ data, x, y, fmt = (v: number) => String(v), height = 160 }: { data: any[]; x: string; y: string; fmt?: (v: number) => string; height?: number }) {
  const W = 720, H = height, P = { l: 44, r: 8, t: 10, b: 24 };
  const max = Math.max(1e-9, ...data.map((d) => Number(d[y]) || 0));
  const bw = (W - P.l - P.r) / Math.max(1, data.length);
  const ticks = [0, max / 2, max];
  return <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img">
    {ticks.map((t, i) => { const yy = P.t + (H - P.t - P.b) * (1 - t / max); return <g key={i}><line className="grid-line" x1={P.l} x2={W - P.r} y1={yy} y2={yy} /><text className="axis" x={P.l - 6} y={yy + 4} textAnchor="end">{fmt(t)}</text></g>; })}
    {data.map((d, i) => {
      const v = Number(d[y]) || 0; const h = (H - P.t - P.b) * (v / max);
      return <g key={i}><rect className="bar" rx={3} x={P.l + i * bw + (bw - Math.min(36, Math.max(2, bw * 0.64))) / 2} width={Math.min(36, Math.max(2, bw * 0.64))} y={H - P.b - h} height={Math.max(0, h)}><title>{`${d[x]}: ${fmt(v)}`}</title></rect>
        {(data.length <= 12 || i % Math.ceil(data.length / 12) === 0) && <text className="axis" x={P.l + i * bw + bw / 2} y={H - 6} textAnchor="middle">{String(d[x]).slice(-5)}</text>}</g>;
    })}
  </svg>;
}
export function LineChart({ data, x, y, fmt = (v: number) => String(v), height = 160, max: maxIn }: { data: any[]; x: string; y: string; fmt?: (v: number) => string; height?: number; max?: number }) {
  const W = 720, H = height, P = { l: 44, r: 12, t: 10, b: 24 };
  const max = maxIn ?? Math.max(1e-9, ...data.map((d) => Number(d[y]) || 0));
  const px = (i: number) => P.l + (data.length <= 1 ? (W - P.l - P.r) / 2 : (i * (W - P.l - P.r)) / (data.length - 1));
  const py = (v: number) => P.t + (H - P.t - P.b) * (1 - v / max);
  return <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img">
    {[0, max / 2, max].map((t, i) => <g key={i}><line className="grid-line" x1={P.l} x2={W - P.r} y1={py(t)} y2={py(t)} /><text className="axis" x={P.l - 6} y={py(t) + 4} textAnchor="end">{fmt(t)}</text></g>)}
    <path className="line" d={data.map((d, i) => `${i ? 'L' : 'M'}${px(i)},${py(Number(d[y]) || 0)}`).join(' ')} />
    {data.map((d, i) => <circle key={i} className="pt" cx={px(i)} cy={py(Number(d[y]) || 0)} r={4}><title>{`${d[x]}: ${fmt(Number(d[y]) || 0)}`}</title></circle>)}
    {data.map((d, i) => (data.length <= 12 || i % Math.ceil(data.length / 12) === 0) && <text key={`l${i}`} className="axis" x={px(i)} y={H - 6} textAnchor="middle">{String(d[x])}</text>)}
  </svg>;
}

// ---------------------------------------------------------------- field-list editor (tool parameters, agent output)
export interface FieldRow { name: string; type: string; required: boolean; description: string; enum: string }
export const emptyField = (): FieldRow => ({ name: '', type: 'string', required: true, description: '', enum: '' });
export const TYPES = ['string', 'number', 'integer', 'boolean', 'object', 'array'];
export function FieldsEditor({ rows, onChange, noun = 'parameter' }: { rows: FieldRow[]; onChange: (r: FieldRow[]) => void; noun?: string }) {
  const set = (i: number, patch: Partial<FieldRow>) => onChange(rows.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  return <div>
    {rows.length > 0 && <table className="t" style={{ marginBottom: 8 }}><thead><tr><th>Name</th><th>Type</th><th>Required</th><th>Description</th><th>Allowed values</th><th /></tr></thead>
      <tbody>{rows.map((r, i) => <tr key={i}>
        <td style={{ width: '18%' }}><input className="input code" value={r.name} placeholder="name" onChange={(e) => set(i, { name: e.target.value.replace(/\s/g, '_') })} /></td>
        <td style={{ width: 110 }}><select className="select" value={r.type} onChange={(e) => set(i, { type: e.target.value })}>{TYPES.map((t) => <option key={t}>{t}</option>)}</select></td>
        <td style={{ width: 70, textAlign: 'center' }}><input type="checkbox" checked={r.required} onChange={(e) => set(i, { required: e.target.checked })} /></td>
        <td><input className="input" value={r.description} placeholder="what it is, units" onChange={(e) => set(i, { description: e.target.value })} /></td>
        <td style={{ width: '20%' }}><input className="input" value={r.enum} placeholder="a, b, c" onChange={(e) => set(i, { enum: e.target.value })} /></td>
        <td style={{ width: 36 }}><button className="icon-btn" onClick={() => onChange(rows.filter((_, k) => k !== i))}><X size={14} /></button></td>
      </tr>)}</tbody></table>}
    <Btn sm onClick={() => onChange([...rows, emptyField()])}>Add {noun}</Btn>
  </div>;
}
export const toParams = (rows: FieldRow[]) => rows.filter((r) => r.name).map((r) => ({ name: r.name, type: r.type as any, ...(r.required ? {} : { required: false }),
  ...(r.description ? { description: r.description } : {}), ...(r.enum.trim() ? { enum: r.enum.split(',').map((s) => s.trim()).filter(Boolean) } : {}) }));
export const toSchema = (rows: FieldRow[]) => {
  const props: Record<string, any> = {};
  for (const r of rows.filter((r) => r.name)) props[r.name] = { type: r.type, ...(r.description ? { description: r.description } : {}), ...(r.enum.trim() ? { enum: r.enum.split(',').map((s) => s.trim()).filter(Boolean) } : {}) };
  const required = rows.filter((r) => r.name && r.required).map((r) => r.name);
  return { type: 'object', properties: props, ...(required.length ? { required } : {}) };
};
export const fromParams = (ps: any[] = []): FieldRow[] => ps.map((p) => ({ name: p.name, type: p.type ?? 'string', required: p.required !== false, description: p.description ?? '', enum: (p.enum ?? []).join(', ') }));
export const fromSchema = (s: any): FieldRow[] => Object.entries<any>(s?.properties ?? {}).map(([name, p]) => ({ name, type: p.type ?? 'string', required: (s.required ?? []).includes(name), description: p.description ?? '', enum: (p.enum ?? []).join(', ') }));
