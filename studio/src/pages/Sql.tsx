import { useEffect, useRef, useState } from 'react';
import { Play } from 'lucide-react';
import { api } from '../api';
import { Btn, ErrorBox, PageHead, useInfo } from '../ui';

const EXAMPLES: [string, string][] = [
  ['Recent runs', "SELECT run_id, agent_name, status, round(cost_usd, 4) AS cost, created_at\nFROM agentsql.runs ORDER BY created_at DESC LIMIT 20;"],
  ['Steps of the last run', "SELECT seq, kind, tool_name, status, latency_ms, error->>'message' AS error\nFROM agentsql.steps\nWHERE run_id = (SELECT run_id FROM agentsql.runs ORDER BY created_at DESC LIMIT 1)\nORDER BY seq;"],
  ['Run an agent', "SELECT agentsql.run('my_agent', '\"hello\"');"],
  ['Native: create an agent', "CREATE AGENT my_agent\n  MODEL sonnet\n  TOOLS (get_order)\n  INSTRUCTIONS 'Answer questions about orders.'\n  OUTPUT (reply text);"],
  ['Memory plans', "SELECT title, status, uses, successes, round(score, 2) AS score\nFROM memory.plans ORDER BY score DESC LIMIT 20;"],
  ['Pending approvals', "SELECT approval_id, run_id, policy_name, created_at\nFROM agentsql.approvals WHERE status = 'pending';"],
];
const KEY = 'agentsql.studio.sql';
const load = () => { try { return localStorage.getItem(KEY) ?? EXAMPLES[0][1]; } catch { return EXAMPLES[0][1]; } };

export function SqlConsole() {
  const info = useInfo();
  const [sql, setSql] = useState(load);
  const [res, setRes] = useState<{ rows: any[]; ms: number } | null>(null);
  const [err, setErr] = useState<string>();
  const [busy, setBusy] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { try { localStorage.setItem(KEY, sql); } catch { /* private mode */ } }, [sql]);
  const exec = async () => {
    const el = ta.current;
    const text = el && el.selectionEnd > el.selectionStart ? sql.slice(el.selectionStart, el.selectionEnd) : sql;
    setBusy(true); setErr(undefined);
    try { setRes(await api.sql(text)); } catch (e: any) { setErr(e.message); setRes(null); } finally { setBusy(false); }
  };
  const cols = res?.rows.length ? Object.keys(res.rows[0]) : [];
  return <div className="page wide">
    <PageHead title="SQL" sub={info?.native_sql ? 'Through agentsql-proxy: native statements (CREATE AGENT, CREATE TOOL, CREATE POLICY, RUN AGENT …) and plain SQL both work.'
      : 'Plain SQL against the database. Start the studio with --proxy to also use native statements like CREATE AGENT.'}
      actions={<select className="select" style={{ width: 220 }} value="" onChange={(e) => e.target.value && setSql(EXAMPLES[Number(e.target.value)][1])}>
        <option value="">Examples…</option>{EXAMPLES.map(([l], i) => <option key={l} value={i}>{l}</option>)}</select>} />
    <div className="card">
      <textarea ref={ta} className="textarea code" style={{ minHeight: 200 }} spellCheck={false} value={sql} onChange={(e) => setSql(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void exec(); } }} />
      <div className="row mt"><Btn kind="primary" icon={<Play size={14} />} disabled={busy || !sql.trim()} onClick={() => void exec()}>{busy ? 'Running…' : 'Run'}</Btn>
        <span className="muted small">⌘/Ctrl + Enter · runs the selection if there is one</span>
        {res && <span className="right muted small">{res.rows.length} row{res.rows.length === 1 ? '' : 's'} · {res.ms} ms</span>}</div>
    </div>
    <ErrorBox error={err} />
    {res && (cols.length ? <div className="card flush"><div className="table-wrap" style={{ maxHeight: 520 }}><table className="t"><thead><tr>{cols.map((c) => <th key={c}>{c}</th>)}</tr></thead>
      <tbody>{res.rows.slice(0, 1000).map((r, i) => <tr key={i}>{cols.map((c) => <td key={c} className="mono small" style={{ maxWidth: 420, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{cell(r[c])}</td>)}</tr>)}</tbody></table></div>
      {res.rows.length > 1000 && <div className="muted small" style={{ padding: 10 }}>Showing the first 1000 rows.</div>}</div>
      : <div className="info-box">Done. No rows returned.</div>)}
  </div>;
}
const cell = (v: unknown) => (v === null || v === undefined ? <span className="muted">null</span> : typeof v === 'object' ? JSON.stringify(v) : String(v));
