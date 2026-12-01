/**
 * The map component of a surface: rows with coordinates as dots on an OpenStreetMap map. The main layer
 * is {rows, lat?, lng?, label?, color?}; "also" adds more layers the same way. Clicking a dot shows its
 * row below the map with the component's row actions. Positions update in place when the data reloads
 * (live screens), so the map doesn't jump.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { RowActions, cell, label, rowsOf, type Comp, type Ctx } from './surface';

type Layer = { rows: string; lat?: string; lng?: string; label?: string; color?: string };
const PALETTE = ['#2a78d6', '#e2731f', '#1f9e6e', '#c2417a', '#7a5af0', '#b08a1a', '#3a8fa0', '#d24c3c'];
const NAMED: Record<string, string> = { red: '#d24c3c', green: '#1f9e6e', blue: '#2a78d6', orange: '#e2731f', purple: '#7a5af0', gray: '#8a8f98', grey: '#8a8f98', yellow: '#d9a400' };
/** A row's colour: a colour name or #hex as given, else one picked steadily from the value. */
function colorOf(v: unknown, layer: number): string {
  if (v == null || v === '') return PALETTE[layer % PALETTE.length];
  const s = cell(v);
  if (/^#[0-9a-f]{6}$/i.test(s)) return s;
  if (NAMED[s.toLowerCase()]) return NAMED[s.toLowerCase()];
  let h = 0; for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) | 0;
  return PALETTE[Math.abs(h) % PALETTE.length];
}

export default function MapView({ c, ctx }: { c: Comp; ctx: Ctx }) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | undefined>(undefined);
  const group = useRef<L.LayerGroup | undefined>(undefined);
  const fitted = useRef(false);
  const [sel, setSel] = useState<{ layer: number; key: string }>();
  const layers: Layer[] = useMemo(() => [{ rows: c.rows, lat: c.lat, lng: c.lng, label: c.label, color: c.color }, ...((c.also ?? []) as Layer[])], [c]);
  const points = layers.flatMap((ly, li) => rowsOf(ctx.data[ly.rows]).map((r, i) => ({
    li, ly, r, key: `${li}:${r.id ?? i}`, lat: Number(r[ly.lat ?? 'lat']), lng: Number(r[ly.lng ?? 'lng']) })))
    .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng) && !(p.lat === 0 && p.lng === 0));

  useEffect(() => {
    if (!el.current || map.current) return;
    const m = L.map(el.current, { zoomControl: true, attributionControl: true }).setView(Array.isArray(c.center) ? c.center as [number, number] : [20, 0], Number(c.zoom) || 2);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' }).addTo(m);
    group.current = L.layerGroup().addTo(m);
    map.current = m;
    return () => { m.remove(); map.current = undefined; };
  }, []);

  useEffect(() => {
    const m = map.current, g = group.current;
    if (!m || !g) return;
    g.clearLayers();
    for (const p of points) {
      const first = p.li === 0;
      const mk = L.circleMarker([p.lat, p.lng], { radius: first ? 8 : 6, weight: sel?.key === p.key ? 4 : 2, color: '#fff',
        fillColor: colorOf(p.ly.color ? p.r[p.ly.color] : undefined, p.li), fillOpacity: 0.95 });
      const name = p.ly.label ? cell(p.r[p.ly.label]) : '';
      if (name) mk.bindTooltip(name, { direction: 'top', offset: [0, -6] });
      mk.on('click', () => setSel({ layer: p.li, key: p.key }));
      mk.addTo(g);
    }
    if (!fitted.current && points.length && !Array.isArray(c.center)) {
      fitted.current = true;
      m.fitBounds(L.latLngBounds(points.map((p) => [p.lat, p.lng] as [number, number])).pad(0.2), { maxZoom: 15 });
    }
  });

  const picked = points.find((p) => p.key === sel?.key);
  return <div className="sf-mapwrap">
    <div ref={el} className="sf-map" style={c.height ? { height: Math.min(Math.max(Number(c.height), 160), 900) } : undefined} />
    {picked && <div className="sf-map-sel card">
      <div className="sf-c-head"><div className="grow sf-c-title">{cell(picked.ly.label ? picked.r[picked.ly.label] : picked.r.id)}</div>
        <button className="icon-btn" onClick={() => setSel(undefined)} title="Close">×</button></div>
      <dl className="sf-kv">{Object.entries(picked.r).filter(([k, v]) => v != null && v !== '' && !['tenant_id', 'id'].includes(k) && typeof v !== 'object').slice(0, 8)
        .map(([k, v]) => <div key={k}><dt className="muted small">{label(k)}</dt><dd>{cell(v)}</dd></div>)}</dl>
      {picked.li === 0 && <RowActions actions={c.row_actions} row={picked.r} ctx={ctx} />}
    </div>}
  </div>;
}
