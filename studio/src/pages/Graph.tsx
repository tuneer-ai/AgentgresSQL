import { useMemo, useState } from 'react';
import { Brain, Database, FileText, GitBranch, History, Lightbulb, MessageCircle, Search, Sparkles, Workflow, Wrench, Zap } from 'lucide-react';
import { api } from '../api';
import { Badge, Btn, Empty, ErrorBox, PageHead, Seg, Spinner, ago, go, useAction, useQuery } from '../ui';

/**
 * The context graph (docs/design/19-context-graph.md): what agents did and learned, connected. Search for anything
 * (an entity, a file, a tool, an agent's run), then explore it: its neighborhood drawn around it, every connection
 * with when it held and which run made it, and where it came from. Click a node to move to it.
 */
type Node = { node_id: string; kind: string; ref: string; name: string; props?: Record<string, any>; degree?: number };
type Edge = Node & { depth: number; edge_id: string; src: string; rel: string; dst: string; confidence: number; source_run_id?: string;
  valid_from: string; valid_to?: string | null; noticed?: boolean; owner?: string | null };

const KIND: Record<string, { label: string; color: string; Icon: typeof Brain }> = {
  entity: { label: 'Entity', color: '#7c6cf2', Icon: Lightbulb }, fact: { label: 'Fact', color: '#a78bfa', Icon: Brain },
  thread: { label: 'Conversation', color: '#3b82f6', Icon: MessageCircle }, run: { label: 'Run', color: '#0ea5e9', Icon: History },
  step: { label: 'Step', color: '#64748b', Icon: Zap }, tool: { label: 'Tool', color: '#f59e0b', Icon: Wrench },
  skill: { label: 'Skill', color: '#ec4899', Icon: Sparkles }, agent: { label: 'Agent', color: '#10b981', Icon: Workflow },
  file: { label: 'File', color: '#14b8a6', Icon: FileText }, decision: { label: 'Decision', color: '#ef4444', Icon: GitBranch },
};
const kindOf = (k: string) => KIND[k] ?? { label: k, color: '#94a3b8', Icon: Database };
const REL: Record<string, string> = { in_thread: 'in conversation', subrun_of: 'sub-run of', step_of: 'step of', called: 'called', delegated_to: 'delegated to',
  wrote: 'wrote', asserted: 'asserted', about: 'about', made: 'made', reused: 'reused', attached_to: 'attached to',
  decided: 'decided', informed_by: 'informed by', mentions: 'mentions', same_as: 'same as', learned: 'learned about' };
type Why = { decision_id: string; decision: string; what: string; decided_by: string | null; made_at: string; proof?: string | null;
  informed_by: string | null; informed_kind: string | null; seq: number | null; detail: string | null };
const relText = (r: string) => REL[r] ?? r.replace(/_/g, ' ');

/** Where a node's own page is, if it has one. */
function source(n: Node): string | null {
  if (n.kind === 'run') return `runs/${n.ref}`;
  if (n.kind === 'thread') return `chat/${n.ref}`;
  if (n.kind === 'step' && n.props?.run_id) return `runs/${n.props.run_id}`;
  if (n.kind === 'tool') return `tools`;
  if (n.kind === 'skill') return `skills`;
  if (n.kind === 'agent') return `agents/${n.ref}`;
  if (n.kind === 'file' && n.props?.workspace) return `chat/${n.props.workspace}`;
  return null;
}

export function Graph({ id, depth }: { id?: string; depth?: string }) {
  const [q, setQ] = useState('');
  const found = useQuery<Node[]>(q.trim().length >= 2 ? 'graph_search' : null, { q: q.trim() });
  return <div className="page graph-page">
    <PageHead title="Context graph" sub="What your agents know and what they made, connected: the things they learned about and how those relate, the files they made, and the runs and conversations each came from. Dashed lines were noticed in their work but not confirmed. Show activity to see how a run worked, step by step." />
    <div className="graph-search">
      <Search size={16} />
      <input autoFocus={!id} placeholder="Search for an entity, a file, a tool, an agent…" value={q} onChange={(e) => setQ(e.target.value)} />
    </div>
    {q.trim().length >= 2 && <div className="graph-results">
      {found.loading ? <Spinner /> : found.error ? <ErrorBox error={found.error} />
        : !found.data?.length ? <div className="muted small">Nothing by that name.</div>
        : found.data.map((n) => <NodeChip key={n.node_id} n={n} onClick={() => { setQ(''); go(`graph/${n.node_id}`); }} extra={n.degree ? `${n.degree}` : undefined} />)}
    </div>}
    {id ? <Explore id={id} depth={depth === '2' || depth === '3' ? depth : '1'} /> : !q && <Overview />}
  </div>;
}

/** Where to start: the things your agents know most about, what they learned lately, what they made lately. */
function Overview() {
  const o = useQuery<{ entities: Node[]; facts: { fact_id: string; line: string; valid_from: string; node_id: string | null }[]; files: Node[] }>('graph_overview', {});
  if (o.loading && !o.data) return <Spinner />;
  if (o.error) return <ErrorBox error={o.error} />;
  const { entities, facts, files } = o.data!;
  if (!entities.length && !facts.length && !files.length) return <Empty title="Nothing here yet">
    When your agents remember facts, notice things in their work, or make files, they show up here, connected. Open a run and choose Show in graph to see what it made and learned.</Empty>;
  return <div className="graph-overview">
    <section><h3>Most connected</h3><div className="muted small">The things your agents know most about.</div>
      <div className="graph-chips">{entities.map((n) => <NodeChip key={n.node_id} n={n} onClick={() => go(`graph/${n.node_id}/2`)} extra={n.degree ? `${n.degree}` : undefined} />)}</div>
      {!entities.length && <div className="muted small">None yet.</div>}</section>
    <section><h3>Learned lately</h3>
      <ul className="graph-facts">{facts.map((f) => <li key={f.fact_id}>
        {f.node_id ? <button className="link-btn" onClick={() => go(`graph/${f.node_id}/2`)}>{f.line}</button> : f.line}
        <span className="muted small"> · {ago(f.valid_from)}</span></li>)}</ul>
      {!facts.length && <div className="muted small">No facts yet.</div>}</section>
    <section><h3>Made lately</h3>
      <div className="graph-chips">{files.map((n) => <NodeChip key={n.node_id} n={n} onClick={() => go(`graph/${n.node_id}`)} />)}</div>
      {!files.length && <div className="muted small">No files yet.</div>}</section>
  </div>;
}

function NodeChip({ n, onClick, extra }: { n: Node; onClick?: () => void; extra?: string }) {
  const k = kindOf(n.kind);
  return <button className="graph-chip" onClick={onClick} title={`${k.label}: ${n.name}`}>
    <k.Icon size={14} color={k.color} /><span className="graph-chip-kind" style={{ color: k.color }}>{k.label}</span>
    <span className="graph-chip-name">{n.name}</span>{extra && <span className="muted small">{extra}</span>}
  </button>;
}

function Explore({ id, depth }: { id: string; depth: '1' | '2' | '3' }) {
  // the depth is in the address (graph/<node>/2), so a view can be shared
  const setDepth = (d: '1' | '2' | '3') => go(`graph/${id}${d === '1' ? '' : `/${d}`}`);
  const [at, setAt] = useState('');
  const [activity, setActivity] = useState(false);   // the knowledge view by default; activity shows every step
  const { run: act } = useAction();
  // a node by its id, or by kind:ref (graph/run:<run_id>, from a run's page)
  const m = /^(thread|run|step|tool|skill|agent|file|fact|entity|decision):(.+)$/.exec(id);
  const g = useQuery<{ node: Node & { label?: string }; center: Node; view: 'knowledge' | 'activity'; neighbors: Edge[];
    lineage: (Node & { depth: number; rel: string | null })[]; why?: Why[]; viewer?: string }>('graph_node',
    { ...(m ? { kind: m[1], ref: m[2] } : { id }), depth, at: at ? new Date(at).toISOString() : undefined, view: activity ? 'activity' : 'knowledge' });
  if (g.loading && !g.data) return <Spinner />;
  if (g.error) return <ErrorBox error={g.error} />;
  const shareEdge = async (edge: string) => { if (await act(() => api.a('share_edge', { edge_id: edge }), 'Shared: everyone who uses these agents sees it now')) void g.reload(); };
  const { node, center, view, neighbors, lineage, why = [], viewer } = g.data!;
  const elsewhere = center && center.node_id !== node.node_id;
  // one entry per decision, with what informed it
  const decisions = [...why.reduce((m, w) => {
    const d = m.get(w.decision_id) ?? { ...w, inputs: [] as Why[] };
    if (w.informed_by) d.inputs.push(w);
    return m.set(w.decision_id, d);
  }, new Map<string, Why & { inputs: Why[] }>()).values()];
  const k = kindOf(node.kind); const src = source(node);
  return <div className="graph-explore">
    <div className="graph-head">
      <k.Icon size={20} color={k.color} />
      <div><div className="graph-head-kind" style={{ color: k.color }}>{k.label}</div><h2>{node.label ?? node.name}</h2>
        {elsewhere && view === 'knowledge' && <div className="muted small">Shown with what it belongs to: <NodeChip n={center} onClick={() => go(`graph/${center.node_id}`)} /></div>}</div>
      <div className="spacer" />
      {src && <button className="btn" onClick={() => go(src)}>Open</button>}
    </div>
    <div className="graph-controls">
      <span className="muted small">Depth</span>
      <Seg value={depth} onChange={setDepth} options={[{ value: '1', label: '1' }, { value: '2', label: '2' }, { value: '3', label: '3' }]} />
      <span className="muted small" style={{ marginLeft: 12 }}>As of</span>
      <input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} />
      {at && <button className="btn ghost small" onClick={() => setAt('')}>Now</button>}
      <div className="spacer" />
      <label className="graph-toggle" title="Every step, tool and decision of the runs, not only what they knew and made">
        <input type="checkbox" checked={activity || view === 'activity'} disabled={view === 'activity' && !activity} onChange={(e) => setActivity(e.target.checked)} /> Show activity
      </label>
    </div>
    {neighbors.length ? <Radial center={view === 'knowledge' ? center : node} edges={neighbors} />
      : <div className="muted" style={{ padding: 24 }}>{view === 'knowledge' && !at
          ? <>Nothing known or made around it yet. <button className="link-btn" onClick={() => setActivity(true)}>Show activity</button> to see how its run worked.</>
          : `No connections${at ? ' at that time' : ''}.`}</div>}
    <div className="graph-cols">
      <section>
        <h3>Connections</h3>
        <table className="graph-table"><tbody>
          {neighbors.map((e) => {
            const out = e.src !== e.node_id;   // this node is the edge's target
            return <tr key={e.edge_id}>
              <td className="muted small">{e.depth > 1 ? `${e.depth} hops` : ''}</td>
              <td className="graph-rel">{out ? '→' : '←'} {relText(e.rel)}</td>
              <td><NodeChip n={e} onClick={() => go(`graph/${e.node_id}`)} /></td>
              <td className="muted small" title={e.valid_from}>{e.valid_to ? `until ${ago(e.valid_to)}` : `since ${ago(e.valid_from)}`}</td>
              <td>{e.source_run_id && <a className="small" href={`#/runs/${e.source_run_id}`}>run</a>}</td>
              <td>{e.owner && <span className="row" style={{ gap: 6 }}><Badge kind="info">{e.owner === viewer ? 'Yours' : e.owner}</Badge>
                {e.noticed && !e.valid_to && <Btn sm title="Everyone who uses these agents will see it" onClick={() => void shareEdge(e.edge_id)}>Share</Btn>}</span>}</td>
            </tr>;
          })}
        </tbody></table>
      </section>
      {decisions.length > 0 && <section className="graph-why">
        <h3>Why</h3>
        {decisions.map((d) => <div key={d.decision_id} className="graph-decision">
          <div><button className="link-btn" onClick={() => go(`graph/${d.decision_id}`)}><b>{d.decision}</b></button>
            <span className="muted small"> · {d.decided_by?.replace(/^agent:/, 'agent ').replace(/^policy:/, 'policy ') ?? 'unknown'} · {ago(d.made_at)}</span></div>
          {d.proof && <pre className="proof-text">{d.proof}</pre>}
          {d.inputs.length > 0 && <ul>{d.inputs.map((i, n) => <li key={n} className="small">
            <span className="muted">{i.informed_kind === 'run' ? 'the goal' : i.informed_by}</span>
            {i.detail && i.informed_kind !== 'run' && <span className="graph-why-detail"> {i.detail}</span>}
            {i.informed_kind === 'run' && i.detail && <span className="graph-why-detail"> {i.detail.replace(/^the goal: /, '')}</span>}
          </li>)}</ul>}
        </div>)}
      </section>}
      <section>
        <h3>Where it came from</h3>
        {lineage.length <= 1 ? <div className="muted small">Nothing recorded before it.</div>
          : <ol className="graph-lineage">{lineage.slice(1).map((l) => <li key={l.node_id}>
            <span className="muted small">{l.rel ? relText(l.rel) : ''}</span> <NodeChip n={l} onClick={() => go(`graph/${l.node_id}`)} />
          </li>)}</ol>}
      </section>
    </div>
  </div>;
}

/** The neighborhood around a node: rings by distance, each node near the one that reached it; click to move. */
function Radial({ center, edges }: { center: Node; edges: Edge[] }) {
  const W = 860, H = 520, cx = W / 2, cy = H / 2;
  const layout = useMemo(() => {
    const pos = new Map<string, { x: number; y: number; a: number }>([[center.node_id, { x: cx, y: cy, a: 0 }]]);
    const byDepth = [1, 2, 3].map((d) => edges.filter((e) => e.depth === d));
    byDepth.forEach((list, i) => {
      const r = [150, 245, 320][i];
      // children sit around their parent's angle: order by the parent's angle, then spread evenly
      const parentAngle = (e: Edge) => pos.get(e.src === e.node_id ? e.dst : e.src)?.a ?? 0;
      const sorted = [...list].sort((a, b) => parentAngle(a) - parentAngle(b));
      sorted.forEach((e, k) => {
        const a = -Math.PI / 2 + (2 * Math.PI * k) / Math.max(sorted.length, 1) + (i * 0.18);
        pos.set(e.node_id, { x: cx + r * Math.cos(a) * 1.25, y: cy + r * Math.sin(a) * 0.8, a });
      });
    });
    return pos;
  }, [center.node_id, edges]);
  const label = (s: string) => s.length > 26 ? s.slice(0, 25) + '…' : s;
  return <svg className="graph-radial" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`The neighborhood of ${center.name}`}>
    <defs><marker id="graph-arrow" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0,0 L10,5 L0,10 z" className="graph-arrow" /></marker></defs>
    {edges.map((e) => {
      const a = layout.get(e.src), b = layout.get(e.dst);
      if (!a || !b) return null;
      // stop the line at the node's edge, so the arrow shows which way it points
      const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1, rb = (e.dst === center.node_id ? 13 : 8) + 3;
      const ex = b.x - (dx / len) * rb, ey = b.y - (dy / len) * rb;
      return <g key={e.edge_id}>
        <line x1={a.x} y1={a.y} x2={ex} y2={ey} className={`graph-edge ${e.valid_to ? 'closed' : ''} ${e.noticed ? 'unsure' : ''} ${e.owner ? 'mine' : ''}`} markerEnd="url(#graph-arrow)" />
        {edges.length <= 60 && <text x={(a.x + b.x) / 2} y={(a.y + b.y) / 2 - 3} className="graph-edge-label" textAnchor="middle">{relText(e.rel)}</text>}
        <title>{`${relText(e.rel)}${e.noticed ? ` (noticed in the work, unconfirmed: ${Math.round(e.confidence * 100)}% sure)` : ''}`}</title>
      </g>;
    })}
    {[center as Node, ...edges].map((n) => {
      const p = layout.get(n.node_id); if (!p) return null;
      const k = kindOf(n.kind); const main = n.node_id === center.node_id;
      return <g key={n.node_id} className="graph-node" onClick={() => !main && go(`graph/${n.node_id}`)} style={{ cursor: main ? 'default' : 'pointer' }}>
        <circle cx={p.x} cy={p.y} r={main ? 13 : 8} fill={k.color} stroke="var(--bg)" strokeWidth={2} />
        <text x={p.x} y={p.y + (main ? 30 : 22)} textAnchor="middle" className={main ? 'graph-node-label main' : 'graph-node-label'}>{label(n.name)}</text>
        <title>{`${k.label}: ${n.name}`}</title>
      </g>;
    })}
  </svg>;
}
