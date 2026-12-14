// Visual blocks in answers (drawn by Studio, studio/src/visual; checked by the executor, src/visual-check.ts): a model writes a fenced block (```chart, ```dashboard, ```whiteboard, ```mermaid) and the
// chat draws it in place. This file reads and checks the specs; it has no React, so tests can run it.
//
//   ```chart      {"type": "bar", "title": "…", "labels": ["Q1", "Q2"], "series": {"Revenue": [12, 18]}}
//                 or rows: {"type": "line", "data": [{"month": "Jan", "a": 1, "b": 2}], "x": "month", "y": ["a", "b"]}
//   ```dashboard  {"title": "…", "cards": [{"label", "value", "note"}], "charts": [chart, …], "tables": [{"title", "rows"}]}
//   ```whiteboard {"title": "…", "columns": {"To do": ["note", …]}}  or  {"mermaid": "flowchart LR …"}  or  {"elements": [Excalidraw elements]}
//   ```mermaid    any Mermaid diagram (architecture-beta, flowchart with subgraphs, sequence, C4, ER, …)

export const VISUAL_LANGS = ['chart', 'dashboard', 'whiteboard', 'mermaid'] as const;
export type VisualLang = (typeof VISUAL_LANGS)[number];
export const isVisualLang = (l?: string): l is VisualLang => !!l && (VISUAL_LANGS as readonly string[]).includes(l);

export const CHART_TYPES = ['bar', 'stacked', 'hbar', 'line', 'area', 'scatter', 'pie', 'donut'] as const;
export type ChartType = (typeof CHART_TYPES)[number];

export interface Series { name: string; values: (number | null)[] }
export interface Chart {
  type: ChartType; title?: string; subtitle?: string;
  labels: string[];            // x positions (bar, line, area), slices (pie, donut), or point labels (scatter)
  series: Series[];            // scatter: x values are labels read as numbers
  x_label?: string; y_label?: string;
  unit?: string;               // shown after values: "%", " ms"; a "$" prefix is written "$…"
  height?: number;
}
export interface Card { label: string; value: string; note?: string }
export interface Table { title?: string; columns: string[]; rows: Record<string, unknown>[] }
export interface Dashboard { title?: string; subtitle?: string; text?: string; cards: Card[]; charts: Chart[]; tables: Table[] }
export type Whiteboard =
  | { kind: 'columns'; title?: string; columns: [string, string[]][] }
  | { kind: 'mermaid'; title?: string; mermaid: string }
  | { kind: 'elements'; title?: string; elements: unknown[]; files?: Record<string, unknown> };

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string; incomplete?: boolean };

const MAX_POINTS = 2000;
const MAX_SERIES = 8;   // the categorical palette has eight validated slots; more is a table, not a chart

/** JSON from a block, allowing what models often add: a trailing comma, // comments. Incomplete JSON says so (still streaming). */
export function readJson(src: string): Parsed<any> {
  const t = src.trim();
  if (!t) return { ok: false, error: 'the block is empty', incomplete: true };
  try { return { ok: true, value: JSON.parse(t) }; } catch { /* try the lenient form */ }
  const lenient = t.replace(/^\s*\/\/.*$/gm, '').replace(/,\s*([}\]])/g, '$1');
  try { return { ok: true, value: JSON.parse(lenient) }; } catch (e) {
    return { ok: false, error: `not valid JSON (${String((e as Error).message).split('\n')[0]})`, incomplete: !balanced(t) };
  }
}
function balanced(s: string): boolean {
  let depth = 0; let str = false; let esc = false;
  for (const ch of s) {
    if (str) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') str = false; continue; }
    if (ch === '"') str = true; else if (ch === '{' || ch === '[') depth++; else if (ch === '}' || ch === ']') depth--;
  }
  return depth <= 0 && !str;
}

const num = (v: unknown): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') { const n = Number(v.replace(/[,$%\s]/g, '')); return Number.isFinite(n) ? n : null; }
  return null;
};
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : undefined);

/** A chart spec, from either form (labels + series, or rows + x + y). */
export function toChart(v: any): Parsed<Chart> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: 'a chart is an object {type, labels, series} or {type, data, x, y}' };
  const type = String(v.type ?? 'bar').toLowerCase() as ChartType;
  if (!CHART_TYPES.includes(type)) return { ok: false, error: `type is one of ${CHART_TYPES.join(', ')}, not ${JSON.stringify(v.type)}` };
  let labels: string[] = []; let series: Series[] = [];
  if (Array.isArray(v.data)) {
    const rows = v.data.filter((r: unknown) => r && typeof r === 'object' && !Array.isArray(r)) as Record<string, unknown>[];
    if (!rows.length) return { ok: false, error: 'data has no rows' };
    const keys = Object.keys(rows[0]);
    const x = str(v.x) ?? keys.find((k) => rows.some((r) => num(r[k]) === null)) ?? keys[0];
    const ys: string[] = Array.isArray(v.y) ? v.y.map(String) : typeof v.y === 'string' ? [v.y] : keys.filter((k) => k !== x && rows.some((r) => num(r[k]) !== null));
    if (!ys.length) return { ok: false, error: 'no number columns to plot: give y' };
    labels = rows.map((r) => str(r[x]) ?? '');
    series = ys.map((k) => ({ name: k, values: rows.map((r) => num(r[k])) }));
  } else {
    labels = Array.isArray(v.labels) ? v.labels.map((l: unknown) => str(l) ?? '') : [];
    const s = v.series ?? v.values;
    if (Array.isArray(s) && s.every((x) => typeof x === 'number' || typeof x === 'string' || x === null)) series = [{ name: str(v.name) ?? str(v.y_label) ?? 'value', values: s.map(num) }];
    else if (Array.isArray(s)) series = s.filter((x) => x && typeof x === 'object').map((x: any, i: number) => ({ name: str(x.name) ?? `series ${i + 1}`, values: (Array.isArray(x.values) ? x.values : Array.isArray(x.data) ? x.data : []).map(num) }));
    else if (s && typeof s === 'object') series = Object.entries(s).map(([name, vals]) => ({ name, values: Array.isArray(vals) ? vals.map(num) : [] }));
    if (!series.length) return { ok: false, error: 'series: {"name": [numbers]} (or data rows with x and y)' };
    const n = Math.max(...series.map((x) => x.values.length));
    if (!labels.length) labels = Array.from({ length: n }, (_, i) => String(i + 1));
  }
  if (series.length > MAX_SERIES) return { ok: false, error: `at most ${MAX_SERIES} series` };
  if (labels.length > MAX_POINTS) return { ok: false, error: `at most ${MAX_POINTS} points` };
  series = series.map((x) => ({ ...x, values: labels.map((_, i) => x.values[i] ?? null) }));
  if (series.every((x) => x.values.every((n) => n === null))) return { ok: false, error: 'no numbers to plot' };
  if ((type === 'pie' || type === 'donut') && series.length > 1) series = series.slice(0, 1);
  if (type === 'scatter' && labels.some((l) => num(l) === null)) return { ok: false, error: 'scatter needs numeric x values (labels, or the x column)' };
  const h = num(v.height);
  return { ok: true, value: { type, title: str(v.title), subtitle: str(v.subtitle), labels, series, x_label: str(v.x_label), y_label: str(v.y_label), unit: str(v.unit),
    height: h ? Math.min(Math.max(h, 160), 640) : undefined } };
}

export function toDashboard(v: any): Parsed<Dashboard> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: 'a dashboard is an object {title, cards, charts, tables}' };
  const cards: Card[] = (Array.isArray(v.cards) ? v.cards : []).slice(0, 12).map((c: any) => Array.isArray(c)
    ? { label: str(c[0]) ?? '', value: str(c[1]) ?? '—', note: str(c[2]) }
    : { label: str(c?.label) ?? '', value: str(c?.value) ?? '—', note: str(c?.note) });
  const charts: Chart[] = [];
  for (const [i, c] of (Array.isArray(v.charts) ? v.charts : []).slice(0, 8).entries()) {
    const r = toChart(c);
    if (!r.ok) return { ok: false, error: `chart ${i + 1}: ${r.error}` };
    charts.push(r.value);
  }
  const tables: Table[] = (Array.isArray(v.tables) ? v.tables : []).slice(0, 4).map((t: any) => {
    const rows = (Array.isArray(t?.rows) ? t.rows : []).slice(0, 200).map((r: unknown) => (Array.isArray(r) ? Object.fromEntries(r.map((x, i) => [String(i + 1), x])) : r && typeof r === 'object' ? r : { value: r })) as Record<string, unknown>[];
    const columns = Array.isArray(t?.columns) ? t.columns.map(String) : [...new Set(rows.flatMap((r) => Object.keys(r)))];
    return { title: str(t?.title), columns, rows };
  });
  if (!cards.length && !charts.length && !tables.length && !str(v.text)) return { ok: false, error: 'a dashboard needs cards, charts, tables or text' };
  return { ok: true, value: { title: str(v.title), subtitle: str(v.subtitle), text: str(v.text), cards, charts, tables } };
}

export function toWhiteboard(v: any, raw: string): Parsed<Whiteboard> {
  if (typeof v === 'string' || (v === undefined && raw.trim())) return { ok: true, value: { kind: 'mermaid', mermaid: typeof v === 'string' ? v : raw.trim() } };
  if (!v || typeof v !== 'object') return { ok: false, error: 'a whiteboard is {columns: {…}}, {mermaid: "…"} or {elements: […]}' };
  const title = str(v.title);
  if (Array.isArray(v.elements)) return { ok: true, value: { kind: 'elements', title, elements: v.elements.slice(0, 5000), files: v.files && typeof v.files === 'object' ? v.files : undefined } };
  if (typeof v.mermaid === 'string' && v.mermaid.trim()) return { ok: true, value: { kind: 'mermaid', title, mermaid: v.mermaid.trim() } };
  const cols = v.columns ?? v.board ?? v.notes;
  if (cols && typeof cols === 'object') {
    const columns: [string, string[]][] = Array.isArray(cols)
      ? [['', cols.map((n: unknown) => str(n) ?? '').filter(Boolean)]]
      : Object.entries(cols).map(([k, notes]) => [k, (Array.isArray(notes) ? notes : [notes]).map((n) => str(n) ?? '').filter(Boolean)] as [string, string[]]);
    if (!columns.length) return { ok: false, error: 'columns is empty' };
    return { ok: true, value: { kind: 'columns', title, columns: columns.slice(0, 12).map(([k, n]) => [k, n.slice(0, 60)]) } };
  }
  return { ok: false, error: 'a whiteboard is {columns: {"Column": ["note", …]}}, {mermaid: "flowchart LR …"} or {elements: […]}' };
}

/**
 * A block that points to a spec file instead of holding it: {"src": "work/dashboard.json"} (any other keys, such as a
 * title, override the file's). Agents write the file from the code that computed the numbers, so no number is retyped.
 */
export function srcOf(lang: string, code: string): { src: string; extra: Record<string, unknown> } | null {
  if (lang === 'mermaid' || !/^\s*\{/.test(code)) return null;
  const j = readJson(code);
  if (!j.ok || !j.value || typeof j.value !== 'object' || typeof j.value.src !== 'string' || !j.value.src.trim()) return null;
  const { src, ...extra } = j.value;
  return { src: src.trim().replace(/^\.\//, ''), extra };
}

/** The workspace file a src names: by its path, or under outputs/ or work/, or by its name. */
export function findSrc<T extends { path: string }>(files: T[], src: string): T | undefined {
  return files.find((f) => f.path === src) ?? files.find((f) => f.path === `outputs/${src}` || f.path === `work/${src}`)
    ?? files.find((f) => f.path.endsWith(`/${src}`));
}

/** Read a visual block. Whiteboards may also be plain Mermaid text. */
export function parseVisual(lang: 'chart', src: string): Parsed<Chart>;
export function parseVisual(lang: 'dashboard', src: string): Parsed<Dashboard>;
export function parseVisual(lang: 'whiteboard', src: string): Parsed<Whiteboard>;
export function parseVisual(lang: Exclude<VisualLang, 'mermaid'>, src: string): Parsed<Chart | Dashboard | Whiteboard> {
  if (lang === 'whiteboard' && !/^\s*[{[]/.test(src)) return toWhiteboard(undefined, src);
  const j = readJson(src);
  if (!j.ok) return j;
  return lang === 'chart' ? toChart(j.value) : lang === 'dashboard' ? toDashboard(j.value) : toWhiteboard(j.value, src);
}

// ---------------------------------------------------------------- numbers and scales
/** Tidy axis ticks covering [lo, hi]. */
export function niceTicks(lo: number, hi: number, count = 5): number[] {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [0, 1];
  if (lo === hi) { const d = Math.abs(lo) || 1; lo -= d / 2; hi += d / 2; }
  const raw = (hi - lo) / Math.max(count, 1);
  const p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? 10 * p;
  const start = Math.floor(lo / step) * step; const out: number[] = [];
  for (let v = start; v <= hi + step * 1e-9; v += step) out.push(Math.round(v / step) * step);
  if (out[out.length - 1] < hi) out.push(out[out.length - 1] + step);
  return out.map((v) => Number(v.toPrecision(12)));
}

/** A value as people read it: 1.2K, 3.4M, with the chart's unit. */
export function fmt(v: number | null | undefined, unit?: string): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  const s = a >= 1e9 ? `${trim(v / 1e9)}B` : a >= 1e6 ? `${trim(v / 1e6)}M` : a >= 1e4 ? `${trim(v / 1e3)}K` : trim(v);
  if (!unit) return s;
  return unit.startsWith('$') || unit === '€' || unit === '£' ? `${v < 0 ? '-' : ''}${unit}${s.replace(/^-/, '')}` : `${s}${unit}`;
}
const trim = (n: number) => (Math.abs(n) >= 100 ? String(Math.round(n)) : String(Number(n.toFixed(Math.abs(n) >= 10 ? 1 : 2))));

/** A chart's data as CSV (for download and the table view). */
export function chartCsv(c: Chart): string {
  const q = (s: unknown) => { const t = s === null || s === undefined ? '' : String(s); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  return [[c.x_label ?? 'label', ...c.series.map((s) => s.name)].map(q).join(','),
    ...c.labels.map((l, i) => [l, ...c.series.map((s) => s.values[i])].map(q).join(','))].join('\n');
}

// ---------------------------------------------------------------- Mermaid repairs
const SEQ_ARROW = /(<<-->>|<<->>|-->>|->>|--x|-x|--\)|-\)|-->|->)/;
/**
 * Fix what models often get wrong in Mermaid without changing the diagram: in a sequence diagram a ";" ends a
 * statement, so one inside a message or note ("Persist plan; state = PLANNED") breaks the parse. It is written as
 * Mermaid's code for it (#59;), which shows as ";".
 */
export function repairMermaid(code: string): string {
  const lines = code.split('\n');
  const head = lines.findIndex((l) => l.trim() && !l.trim().startsWith('%%') && !/^\s*---/.test(l) && !/^\s*[a-zA-Z_]+:\s/.test(l));
  if (head < 0 || !/^\s*sequenceDiagram\b/.test(lines[head])) return code;
  return lines.map((l, i) => {
    if (i <= head) return l;
    const isMsg = /^\s*note\b/i.test(l) || SEQ_ARROW.test(l.split(':')[0]);
    const c = l.indexOf(':');
    if (!isMsg || c < 0) return l;
    return l.slice(0, c + 1) + l.slice(c + 1).replace(/;/g, '#59;');
  }).join('\n');
}
