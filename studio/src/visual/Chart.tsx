// Charts drawn in the chat, as SVG in React (no innerHTML): bar, stacked, hbar, line, area, scatter, pie, donut.
// Colors are the dataviz reference palette (eight categorical slots in a fixed, CVD-checked order, stepped
// separately for light and dark); text stays in the theme's text colors. Every chart has a hover layer, a legend
// for two or more series (click to hide one), a table view and CSV/SVG downloads.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Download, Table2, BarChart3 } from 'lucide-react';
import { chartCsv, fmt, niceTicks, type Chart, type Dashboard } from '@lib/visual-spec';

const SERIES = {
  light: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'],
  dark: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'],
};
const INK = {
  light: { surface: '#ffffff', text: '#191919', text2: '#666666', grid: 'rgba(9,9,11,.08)', axis: 'rgba(9,9,11,.18)' },
  dark: { surface: '#111114', text: '#efefef', text2: '#9c9c9c', grid: 'rgba(255,255,255,.07)', axis: 'rgba(255,255,255,.16)' },
};
type Mode = keyof typeof SERIES;

/** The Studio theme, following its toggle. */
export function useMode(): Mode {
  const get = (): Mode => (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');
  const [m, setM] = useState<Mode>(get);
  useEffect(() => {
    const o = new MutationObserver(() => setM(get()));
    o.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => o.disconnect();
  }, []);
  return m;
}

function useWidth(): [React.RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(640);
  useEffect(() => {
    if (!ref.current) return;
    const o = new ResizeObserver(([e]) => setW(Math.max(260, Math.round(e.contentRect.width))));
    o.observe(ref.current);
    return () => o.disconnect();
  }, []);
  return [ref, w];
}

export function download(name: string, body: string, type: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([body], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
export const fileName = (title: string | undefined, ext: string) => `${(title ?? 'chart').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'chart'}.${ext}`;

/** A bar whose data end is rounded (4px) and whose baseline end is square. */
function bar(x: number, y: number, w: number, h: number, dir: 'up' | 'down' | 'right' | 'left'): string {
  const r = Math.max(0, Math.min(4, (dir === 'up' || dir === 'down' ? w : h) / 2, (dir === 'up' || dir === 'down' ? h : w)));
  if (w <= 0 || h <= 0) return '';
  if (dir === 'up') return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
  if (dir === 'down') return `M${x},${y}V${y + h - r}Q${x},${y + h} ${x + r},${y + h}H${x + w - r}Q${x + w},${y + h} ${x + w},${y + h - r}V${y}Z`;
  if (dir === 'right') return `M${x},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h - r}Q${x + w},${y + h} ${x + w - r},${y + h}H${x}Z`;
  return `M${x + w},${y}H${x + r}Q${x},${y} ${x},${y + r}V${y + h - r}Q${x},${y + h} ${x + r},${y + h}H${x + w}Z`;
}

interface Tip { x: number; y: number; title: string; rows: { color: string; name: string; value: string }[] }

export function ChartView({ chart, compact }: { chart: Chart; compact?: boolean }) {
  const mode = useMode();
  const [ref, width] = useWidth();
  const [hidden, setHidden] = useState<Set<number>>(new Set());
  const [table, setTable] = useState(false);
  const [tip, setTip] = useState<Tip | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const colors = SERIES[mode]; const ink = INK[mode];
  const pie = chart.type === 'pie' || chart.type === 'donut';
  const multi = chart.series.length > 1;
  const legend = pie ? null : multi ? chart.series.map((s, i) => ({ name: s.name, color: colors[i % 8], i })) : null;

  const saveSvg = () => {
    const s = svgRef.current; if (!s) return;
    const c = s.cloneNode(true) as SVGSVGElement;
    c.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    const bg = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    bg.setAttribute('width', '100%'); bg.setAttribute('height', '100%'); bg.setAttribute('fill', ink.surface);
    c.insertBefore(bg, c.firstChild);
    download(fileName(chart.title, 'svg'), new XMLSerializer().serializeToString(c), 'image/svg+xml');
  };

  return <div className={`viz viz-chart ${compact ? 'compact' : ''}`}>
    {(chart.title || !compact) && <div className="viz-head">
      <div className="viz-titles">{chart.title && <div className="viz-title">{chart.title}</div>}{chart.subtitle && <div className="viz-sub">{chart.subtitle}</div>}</div>
      <div className="viz-tools">
        <button className="icon-btn" title={table ? 'Show the chart' : 'Show as a table'} onClick={() => setTable(!table)}>{table ? <BarChart3 size={14} /> : <Table2 size={14} />}</button>
        <button className="icon-btn" title="Download the data (CSV)" onClick={() => download(fileName(chart.title, 'csv'), chartCsv(chart), 'text/csv')}><Download size={14} /><span className="viz-ext">CSV</span></button>
        {!table && <button className="icon-btn" title="Download the chart (SVG)" onClick={saveSvg}><Download size={14} /><span className="viz-ext">SVG</span></button>}
      </div>
    </div>}
    {legend && !table && <div className="viz-legend">{legend.map((l) => <button key={l.i} className={`viz-key ${hidden.has(l.i) ? 'off' : ''}`}
      title={hidden.has(l.i) ? `Show ${l.name}` : `Hide ${l.name}`}
      onClick={() => setHidden((h) => { const n = new Set(h); if (n.has(l.i)) n.delete(l.i); else if (n.size < chart.series.length - 1) n.add(l.i); return n; })}>
      <span className="viz-swatch" style={{ background: l.color }} />{l.name}</button>)}</div>}
    <div ref={ref} className="viz-plot" onMouseLeave={() => setTip(null)}>
      {table ? <ChartTable chart={chart} /> : pie
        ? <Pie chart={chart} width={width} colors={colors} ink={ink} svgRef={svgRef} onTip={setTip} />
        : <Cartesian chart={chart} width={width} colors={colors} ink={ink} hidden={hidden} svgRef={svgRef} onTip={setTip} />}
      {tip && !table && <div className="viz-tip" style={{ left: Math.min(tip.x + 12, width - 180), top: tip.y + 12 }}>
        <div className="viz-tip-t">{tip.title}</div>
        {tip.rows.map((r) => <div key={r.name} className="viz-tip-r"><span className="viz-swatch" style={{ background: r.color }} /><span className="viz-tip-n">{r.name}</span><b>{r.value}</b></div>)}
      </div>}
    </div>
  </div>;
}

function ChartTable({ chart }: { chart: Chart }) {
  return <div className="md-table viz-table"><table>
    <thead><tr><th>{chart.x_label ?? ''}</th>{chart.series.map((s) => <th key={s.name}>{s.name}</th>)}</tr></thead>
    <tbody>{chart.labels.map((l, i) => <tr key={i}><td>{l}</td>{chart.series.map((s) => <td key={s.name} className="num">{fmt(s.values[i], chart.unit)}</td>)}</tr>)}</tbody>
  </table></div>;
}

type Ink = (typeof INK)['light'];
interface PlotProps { chart: Chart; width: number; colors: string[]; ink: Ink; svgRef: React.RefObject<SVGSVGElement | null>; onTip: (t: Tip | null) => void }

function Cartesian({ chart, width, colors, ink, hidden, svgRef, onTip }: PlotProps & { hidden: Set<number> }) {
  const { type, labels, series } = chart;
  const vis = series.map((s, i) => ({ ...s, i })).filter((s) => !hidden.has(s.i));
  const horiz = type === 'hbar';
  const H = chart.height ?? (horiz ? Math.max(160, labels.length * 28 + 50) : 280);
  const longest = Math.max(...labels.map((l) => l.length), 1);
  const m = { t: 10, r: 16, b: horiz ? 28 : chart.x_label ? 44 : 28, l: horiz ? Math.min(160, 12 + longest * 6.5) : 52 };
  const pw = Math.max(40, width - m.l - m.r); const ph = Math.max(40, H - m.t - m.b);

  const scatter = type === 'scatter';
  const xs = scatter ? labels.map(Number) : [];
  const stackedTotals = type === 'stacked' ? labels.map((_, k) => vis.reduce((a, s) => [a[0] + Math.min(0, s.values[k] ?? 0), a[1] + Math.max(0, s.values[k] ?? 0)], [0, 0])) : null;
  const vals = vis.flatMap((s) => s.values.filter((v): v is number => v !== null));
  let lo = stackedTotals ? Math.min(...stackedTotals.map((t) => t[0])) : Math.min(...vals);
  let hi = stackedTotals ? Math.max(...stackedTotals.map((t) => t[1])) : Math.max(...vals);
  if (type !== 'line' && type !== 'scatter') { lo = Math.min(0, lo); hi = Math.max(0, hi); }   // bars and areas start at zero
  const ticks = niceTicks(lo, hi, horiz ? Math.max(3, Math.floor(pw / 90)) : 5);
  const v0 = ticks[0]; const v1 = ticks[ticks.length - 1];
  const vpos = (v: number) => (horiz ? m.l + ((v - v0) / (v1 - v0)) * pw : m.t + ph - ((v - v0) / (v1 - v0)) * ph);
  const zero = vpos(Math.max(v0, Math.min(v1, 0)));

  const n = labels.length;
  const band = (horiz ? ph : pw) / Math.max(n, 1);
  const cpos = (k: number) => (horiz ? m.t : m.l) + band * k + band / 2;
  const xt = scatter ? niceTicks(Math.min(...xs), Math.max(...xs), Math.max(3, Math.floor(pw / 90))) : [];
  const sx = (x: number) => m.l + ((x - xt[0]) / (xt[xt.length - 1] - xt[0])) * pw;
  const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor((horiz ? ph : pw) / (horiz ? 18 : 64)))));

  const tipAt = (k: number, ex: number, ey: number) => onTip({ x: ex, y: ey, title: labels[k],
    rows: vis.filter((s) => s.values[k] !== null).map((s) => ({ color: colors[s.i % 8], name: s.name, value: fmt(s.values[k], chart.unit) })) });

  const marks: ReactNode[] = [];
  if (type === 'bar' || type === 'stacked' || type === 'hbar') {
    const groups = type === 'stacked' ? 1 : vis.length;
    const inner = band * 0.72; const bw = Math.max(1, inner / groups - (groups > 1 ? 2 : 0));
    labels.forEach((_, k) => {
      let pos = 0; let neg = 0;
      vis.forEach((s, g) => {
        const v = s.values[k]; if (v === null) return;
        const start = type === 'stacked' ? (v >= 0 ? pos : neg) : 0; const end = start + v;
        if (type === 'stacked') { if (v >= 0) pos = end; else neg = end; }
        const a = vpos(start); const b = vpos(end);
        const off = cpos(k) - inner / 2 + (type === 'stacked' ? 0 : g * (bw + 2));
        const top = type === 'stacked' && v >= 0 && vis.slice(g + 1).every((t) => (t.values[k] ?? 0) <= 0);
        const d = horiz
          ? bar(Math.min(a, b), off, Math.abs(b - a), bw, v >= 0 ? 'right' : 'left')
          : type === 'stacked' && !top
            ? `M${off},${Math.min(a, b)}h${bw}v${Math.max(0, Math.abs(b - a) - 2)}h${-bw}Z`   // inner segments: square, 2px gap
            : bar(off, Math.min(a, b), bw, Math.max(0, Math.abs(b - a) - (type === 'stacked' ? 2 : 0)), v >= 0 ? 'up' : 'down');
        marks.push(<path key={`${s.i}-${k}`} d={d} fill={colors[s.i % 8]} />);
      });
    });
  } else if (type === 'line' || type === 'area') {
    vis.forEach((s) => {
      const pts = s.values.map((v, k) => (v === null ? null : [cpos(k), vpos(v)] as const));
      const segs: (readonly [number, number])[][] = []; let cur: (readonly [number, number])[] = [];
      pts.forEach((p) => { if (p) cur.push(p); else if (cur.length) { segs.push(cur); cur = []; } });
      if (cur.length) segs.push(cur);
      segs.forEach((g, j) => {
        const d = g.map((p, i) => `${i ? 'L' : 'M'}${p[0]},${p[1]}`).join('');
        if (type === 'area') marks.push(<path key={`a${s.i}-${j}`} d={`${d}L${g[g.length - 1][0]},${zero}L${g[0][0]},${zero}Z`} fill={colors[s.i % 8]} opacity={vis.length > 1 ? 0.18 : 0.24} />);
        marks.push(<path key={`l${s.i}-${j}`} d={d} fill="none" stroke={colors[s.i % 8]} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />);
        if (n <= 24) g.forEach((p, i) => marks.push(<circle key={`p${s.i}-${j}-${i}`} cx={p[0]} cy={p[1]} r={2.5} fill={colors[s.i % 8]} stroke={ink.surface} strokeWidth={1.5} />));
      });
    });
  } else if (scatter) {
    vis.forEach((s) => s.values.forEach((v, k) => { if (v !== null) marks.push(<circle key={`${s.i}-${k}`} cx={sx(xs[k])} cy={vpos(v)} r={4} fill={colors[s.i % 8]} fillOpacity={0.85} stroke={ink.surface} strokeWidth={2} />); }));
  }

  // hover: a band per category (a crosshair on lines and areas); nearest point on scatter
  const [hov, setHov] = useState<number | null>(null);
  const hover = (e: React.MouseEvent<SVGRectElement>) => {
    const r = (e.currentTarget.ownerSVGElement as SVGSVGElement).getBoundingClientRect();
    const px = e.clientX - r.left; const py = e.clientY - r.top;
    let k: number;
    if (scatter) {
      k = -1; let best = Infinity;
      vis.forEach((s) => s.values.forEach((v, j) => { if (v === null) return; const d = (sx(xs[j]) - px) ** 2 + (vpos(v) - py) ** 2; if (d < best) { best = d; k = j; } }));
      if (k < 0 || best > 30 ** 2) { setHov(null); onTip(null); return; }
    } else k = Math.max(0, Math.min(n - 1, Math.floor(((horiz ? py - m.t : px - m.l)) / band)));
    setHov(k); tipAt(k, px, py);
  };

  return <svg ref={svgRef} width={width} height={H} viewBox={`0 0 ${width} ${H}`} role="img" aria-label={chart.title ?? 'Chart'} fontFamily="inherit" fontSize={11}>
    {/* grid and value axis */}
    {ticks.map((t) => horiz
      ? <g key={t}><line x1={vpos(t)} x2={vpos(t)} y1={m.t} y2={m.t + ph} stroke={ink.grid} /><text x={vpos(t)} y={m.t + ph + 16} textAnchor="middle" fill={ink.text2}>{fmt(t, chart.unit)}</text></g>
      : <g key={t}><line x1={m.l} x2={m.l + pw} y1={vpos(t)} y2={vpos(t)} stroke={ink.grid} /><text x={m.l - 8} y={vpos(t) + 3.5} textAnchor="end" fill={ink.text2}>{fmt(t, chart.unit)}</text></g>)}
    {horiz ? <line x1={zero} x2={zero} y1={m.t} y2={m.t + ph} stroke={ink.axis} /> : <line x1={m.l} x2={m.l + pw} y1={zero} y2={zero} stroke={ink.axis} />}
    {/* category axis */}
    {scatter
      ? xt.map((t) => <text key={t} x={sx(t)} y={m.t + ph + 16} textAnchor="middle" fill={ink.text2}>{fmt(t)}</text>)
      : labels.map((l, k) => (k % every ? null : horiz
        ? <text key={k} x={m.l - 8} y={cpos(k) + 3.5} textAnchor="end" fill={ink.text2}>{l.length > 24 ? `${l.slice(0, 23)}…` : l}</text>
        : <text key={k} x={cpos(k)} y={m.t + ph + 16} textAnchor="middle" fill={ink.text2}>{l.length > 12 ? `${l.slice(0, 11)}…` : l}</text>))}
    {chart.x_label && !horiz && <text x={m.l + pw / 2} y={H - 6} textAnchor="middle" fill={ink.text2}>{chart.x_label}</text>}
    {chart.y_label && <text x={12} y={m.t + 2} fill={ink.text2} fontSize={10.5}>{chart.y_label}</text>}
    {hov !== null && !scatter && (type === 'line' || type === 'area'
      ? <line x1={cpos(hov)} x2={cpos(hov)} y1={m.t} y2={m.t + ph} stroke={ink.axis} />
      : <rect x={horiz ? m.l : m.l + band * hov} y={horiz ? m.t + band * hov : m.t} width={horiz ? pw : band} height={horiz ? band : ph} fill={ink.grid} />)}
    {marks}
    <rect x={m.l} y={m.t} width={pw} height={ph} fill="transparent" onMouseMove={hover} onMouseLeave={() => { setHov(null); onTip(null); }} />
  </svg>;
}

function Pie({ chart, width, colors, ink, svgRef, onTip }: PlotProps) {
  // more than eight slices: the smallest fold into "Other" (a ninth hue would be a generated color)
  const raw = chart.labels.map((l, i) => ({ l, v: Math.max(0, chart.series[0].values[i] ?? 0) })).filter((x) => x.v > 0).sort((a, b) => b.v - a.v);
  const slices = raw.length > 8 ? [...raw.slice(0, 7), { l: 'Other', v: raw.slice(7).reduce((a, x) => a + x.v, 0) }] : raw;
  const total = slices.reduce((a, x) => a + x.v, 0) || 1;
  const H = chart.height ?? 260; const R = Math.min(H / 2 - 12, (width * 0.45) / 2); const cx = Math.min(width * 0.28, R + 16) ; const cy = H / 2;
  const inner = chart.type === 'donut' ? R * 0.6 : 0;
  let a = -Math.PI / 2;
  const arc = (a0: number, a1: number) => {
    const big = a1 - a0 > Math.PI ? 1 : 0; const p = (r: number, t: number) => `${cx + r * Math.cos(t)},${cy + r * Math.sin(t)}`;
    if (a1 - a0 >= Math.PI * 2 - 1e-6) a1 -= 1e-4;
    return inner ? `M${p(R, a0)}A${R},${R} 0 ${big} 1 ${p(R, a1)}L${p(inner, a1)}A${inner},${inner} 0 ${big} 0 ${p(inner, a0)}Z` : `M${cx},${cy}L${p(R, a0)}A${R},${R} 0 ${big} 1 ${p(R, a1)}Z`;
  };
  const lx = cx + R + 28;
  return <svg ref={svgRef} width={width} height={H} viewBox={`0 0 ${width} ${H}`} role="img" aria-label={chart.title ?? 'Chart'} fontFamily="inherit" fontSize={12}>
    {slices.map((s, i) => { const a0 = a; a += (s.v / total) * Math.PI * 2;
      return <path key={s.l} d={arc(a0, a)} fill={colors[i % 8]} stroke={ink.surface} strokeWidth={2}
        onMouseMove={(e) => { const r = (e.currentTarget.ownerSVGElement as SVGSVGElement).getBoundingClientRect();
          onTip({ x: e.clientX - r.left, y: e.clientY - r.top, title: s.l, rows: [{ color: colors[i % 8], name: `${Math.round((s.v / total) * 1000) / 10}%`, value: fmt(s.v, chart.unit) }] }); }}
        onMouseLeave={() => onTip(null)} />; })}
    {inner > 0 && <><text x={cx} y={cy - 2} textAnchor="middle" fill={ink.text} fontSize={18} fontWeight={600}>{fmt(total, chart.unit)}</text>
      <text x={cx} y={cy + 15} textAnchor="middle" fill={ink.text2} fontSize={11}>total</text></>}
    {/* direct labels, in text colors: the swatch carries the identity */}
    {slices.map((s, i) => <g key={s.l} transform={`translate(${lx},${cy - (slices.length * 22) / 2 + i * 22 + 11})`}>
      <rect x={0} y={-5} width={10} height={10} rx={2} fill={colors[i % 8]} />
      <text x={16} y={4} fill={ink.text}>{s.l.length > 28 ? `${s.l.slice(0, 27)}…` : s.l}</text>
      <text x={width - lx - 8} y={4} textAnchor="end" fill={ink.text2}>{fmt(s.v, chart.unit)} · {Math.round((s.v / total) * 100)}%</text>
    </g>)}
  </svg>;
}

export function DashboardView({ d }: { d: Dashboard }) {
  return <div className="viz viz-dash">
    {(d.title || d.subtitle) && <div className="viz-titles" style={{ marginBottom: 12 }}>{d.title && <div className="viz-title big">{d.title}</div>}{d.subtitle && <div className="viz-sub">{d.subtitle}</div>}</div>}
    {d.text && <p className="viz-text">{d.text}</p>}
    {d.cards.length > 0 && <div className="viz-cards">{d.cards.map((c, i) => <div key={i} className="viz-card">
      <div className="viz-card-l">{c.label}</div><div className="viz-card-v">{c.value}</div>
      {c.note && <div className={`viz-card-n ${/^\+/.test(c.note) ? 'up' : /^[-−]/.test(c.note) ? 'down' : ''}`}>{c.note}</div>}
    </div>)}</div>}
    {d.charts.length > 0 && <div className="viz-grid">{d.charts.map((c, i) => <div key={i} className="viz-panel"><ChartView chart={c} compact /></div>)}</div>}
    {d.tables.map((t, i) => <div key={i} className="viz-panel">{t.title && <div className="viz-title">{t.title}</div>}
      <div className="md-table viz-table"><table><thead><tr>{t.columns.map((c) => <th key={c}>{c}</th>)}</tr></thead>
        <tbody>{t.rows.map((r, j) => <tr key={j}>{t.columns.map((c) => <td key={c} className={typeof r[c] === 'number' ? 'num' : ''}>{r[c] === null || r[c] === undefined ? '' : typeof r[c] === 'object' ? JSON.stringify(r[c]) : String(r[c])}</td>)}</tr>)}</tbody></table></div></div>)}
  </div>;
}

