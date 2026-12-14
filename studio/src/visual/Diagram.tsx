// A diagram you can read whatever its size. It fits the width when its text stays readable; a wide diagram keeps a
// readable size instead and scrolls sideways. With no height limit (the chat), a tall diagram runs as long as it is. Zoom with − / + (or Ctrl/⌘ + wheel), drag to pan, click the percentage to fit,
// and open it full screen.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Maximize2, Minimize2, Minus, Plus } from 'lucide-react';
import { svgSize } from './mermaid';

const MIN_READABLE = 0.75;   // below this, Mermaid's 14–16 px labels get too small to read
const clamp = (z: number) => Math.min(4, Math.max(0.1, z));

export function DiagramView({ svg, maxHeight = 560 }: { svg: string; maxHeight?: number | null }) {
  const [full, setFull] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const size = svgSize(svg) ?? { width: 800, height: 400 };
  const [zoom, setZoom] = useState<number | null>(null);   // null: the default (fit, or readable)
  const [avail, setAvail] = useState({ w: 600, h: maxHeight ?? Infinity });

  useLayoutEffect(() => {
    const el = box.current; if (!el) return;
    const o = new ResizeObserver(() => setAvail({ w: el.clientWidth, h: full ? el.clientHeight : maxHeight ?? Infinity }));
    o.observe(el);
    return () => o.disconnect();
  }, [full, maxHeight]);

  const fit = Math.min(1, (avail.w - 16) / size.width, full ? (avail.h - 16) / size.height : Infinity);
  const auto = full ? fit : Math.max(fit, Math.min(1, MIN_READABLE));
  const z = zoom ?? auto;

  // the SVG is Mermaid's (strict mode); it is set as markup to keep its styles, then sized by the zoom
  useEffect(() => {
    const el = host.current; if (!el) return;
    el.innerHTML = svg;
    const s = el.querySelector('svg');
    if (s) { s.removeAttribute('style'); s.setAttribute('width', String(size.width * z)); s.setAttribute('height', String(size.height * z)); s.style.maxWidth = 'none'; s.style.display = 'block'; }
  }, [svg, z, size.width, size.height]);

  // Ctrl/⌘ + wheel zooms around the pointer; drag pans
  const onWheel = useCallback((e: WheelEvent) => {
    if (!(e.ctrlKey || e.metaKey) || !box.current) return;
    e.preventDefault();
    const el = box.current; const r = el.getBoundingClientRect();
    const px = e.clientX - r.left + el.scrollLeft; const py = e.clientY - r.top + el.scrollTop;
    setZoom((cur) => {
      const from = cur ?? auto; const to = clamp(from * (e.deltaY < 0 ? 1.12 : 1 / 1.12));
      requestAnimationFrame(() => { el.scrollLeft = (px * to) / from - (e.clientX - r.left); el.scrollTop = (py * to) / from - (e.clientY - r.top); });
      return to;
    });
  }, [auto]);
  useEffect(() => { const el = box.current; if (!el) return; el.addEventListener('wheel', onWheel, { passive: false }); return () => el.removeEventListener('wheel', onWheel); }, [onWheel]);
  const drag = useRef<{ x: number; y: number; l: number; t: number } | null>(null);
  const scrollable = size.width * z > avail.w || size.height * z > avail.h;

  useEffect(() => {
    if (!full) return;
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setFull(false); };
    addEventListener('keydown', esc);
    return () => removeEventListener('keydown', esc);
  }, [full]);
  useEffect(() => { setZoom(null); }, [full]);

  return <div className={`viz-diagram ${full ? 'full' : ''}`}>
    <div className="viz-zoom">
      <button className="icon-btn" title="Zoom out" onClick={() => setZoom(clamp(z / 1.25))}><Minus size={14} /></button>
      <button className="viz-zoom-pct" title="Fit to the space" onClick={() => setZoom(fit)}>{Math.round(z * 100)}%</button>
      <button className="icon-btn" title="Zoom in" onClick={() => setZoom(clamp(z * 1.25))}><Plus size={14} /></button>
      <button className="icon-btn" title={full ? 'Back to the chat (Esc)' : 'Full screen'} onClick={() => setFull(!full)}>{full ? <Minimize2 size={14} /> : <Maximize2 size={14} />}</button>
    </div>
    <div ref={box} className={`viz-diagram-box ${scrollable ? 'pan' : ''}`} style={full || maxHeight === null ? undefined : { maxHeight }}
      onPointerDown={(e) => { if (!scrollable || e.button !== 0) return; const el = box.current!; drag.current = { x: e.clientX, y: e.clientY, l: el.scrollLeft, t: el.scrollTop }; el.setPointerCapture(e.pointerId); }}
      onPointerMove={(e) => { const d = drag.current; if (!d) return; const el = box.current!; el.scrollLeft = d.l - (e.clientX - d.x); el.scrollTop = d.t - (e.clientY - d.y); }}
      onPointerUp={() => { drag.current = null; }}>
      <div ref={host} className="viz-diagram-host" />
    </div>
    {!full && scrollable && <div className="viz-hint">Drag to move around · Ctrl/⌘ + scroll to zoom · full screen to see it all</div>}
  </div>;
}
