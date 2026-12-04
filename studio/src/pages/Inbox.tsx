import { useEffect, useRef, useState } from 'react';
import { CircleX, HelpCircle } from 'lucide-react';
import { api } from '../api';
import { Badge, Btn, Empty, PageHead, Spinner, Tabs, ago, go, href, short, useAction, useInfo, useQuery } from '../ui';
import { ApprovalList, byCall } from './Chat';

export function Inbox() {
  const info = useInfo();
  const [tab, setTab] = useState<'approvals' | 'questions' | 'failures' | 'decided'>('approvals');
  const approvals = useQuery<any[]>('approvals', {}, { poll: 8000 });
  const decided = useQuery<any[]>(tab === 'decided' ? 'approvals' : null, { status: 'all' });
  const questions = useQuery<any[]>('questions', {}, { poll: 8000 });
  const overview = useQuery<any>('overview', {}, { poll: 15000 });
  // open on the tab that has something waiting, once both lists have loaded
  const picked = useRef(false);
  useEffect(() => {
    if (picked.current || !approvals.data || !questions.data) return;
    picked.current = true;
    if (!approvals.data.length && questions.data.length) setTab('questions');
  }, [approvals.data, questions.data]);
  return <div className="page">
    <PageHead title="Inbox" sub="Everything waiting on a person: actions that need approval, questions agents asked, and what failed recently." />
    <Tabs value={tab} onChange={setTab} tabs={[
      { value: 'approvals', label: <>Approvals {approvals.data?.length ? <Badge kind="warn">{approvals.data.length}</Badge> : null}</> },
      { value: 'questions', label: <>Questions {questions.data?.length ? <Badge kind="info">{questions.data.length}</Badge> : null}</> },
      { value: 'failures', label: 'Recent failures' },
      { value: 'decided', label: 'Decided' },
    ]} />
    {tab === 'approvals' && (approvals.loading && !approvals.data ? <Spinner /> : !approvals.data?.length ? <Empty title="Nothing to approve">When a policy says an action needs a person, it shows up here.</Empty>
      : byCall(approvals.data).map((g) => <div key={g[0].approval_id}>
        <div className="row small muted" style={{ marginTop: 14 }}><b style={{ color: 'var(--text)' }}>{g[0].agent_name}</b><span>·</span><a href={href(`runs/${g[0].run_id}`)}>run {short(g[0].run_id)}</a><span>·</span><span>{ago(g[0].created_at)}</span>
          {g[0].expires_at && <span>· expires {new Date(g[0].expires_at).toLocaleString()}</span>}</div>
        <div className="muted small ellipsis">{g[0].input}</div>
        <ApprovalList approvals={g} who={info?.principal} onDone={() => void approvals.reload()} />
      </div>))}
    {tab === 'questions' && (!questions.data?.length ? <Empty title="No open questions">Agents ask with ask_user when they need something only a person knows.</Empty>
      : questions.data.map((q) => <Question key={q.step_id} q={q} onDone={() => void questions.reload()} />))}
    {tab === 'failures' && <div className="card flush">{!overview.data?.failures?.length ? <Empty title="No failures in the last 24 hours" /> :
      <table className="t"><thead><tr><th>When</th><th>Agent</th><th>Step</th><th>Why</th></tr></thead><tbody>
        {overview.data.failures.map((f: any, i: number) => <tr key={i} className="click" onClick={() => go(`runs/${f.run_id}`)}>
          <td className="muted">{ago(f.created_at)}</td><td>{f.agent_name}</td><td className="mono">{f.tool_name}</td>
          <td><Badge kind="bad"><CircleX size={11} />{f.status}</Badge> <span className="muted">{f.policy ? `${f.policy}: ${f.policy_message ?? ''}` : f.error}</span></td></tr>)}
      </tbody></table>}</div>}
    {tab === 'decided' && <div className="card flush">{!decided.data?.length ? <Empty title="No decisions yet" /> :
      <table className="t"><thead><tr><th>Decided</th><th>Policy</th><th>Agent</th><th>Decision</th><th>By</th><th>Reason</th></tr></thead><tbody>
        {decided.data.filter((d) => d.status !== 'pending').map((d) => <tr key={d.approval_id} className="click" onClick={() => go(`runs/${d.run_id}`)}>
          <td className="muted">{ago(d.decided_at ?? d.created_at)}</td><td>{d.policy_name}</td><td>{d.agent_name}</td>
          <td><Badge kind={d.status === 'approved' ? 'good' : 'bad'}>{d.status}</Badge></td><td>{d.decided_by}</td><td className="muted">{d.decision_reason}</td></tr>)}
      </tbody></table>}</div>}
  </div>;
}

function Question({ q, onDone }: { q: any; onDone: () => void }) {
  const [t, setT] = useState('');
  const { busy, run } = useAction();
  const answer = async (text: string) => { if (await run(() => (q.thread_id ? api.a('send_message', { thread_id: q.thread_id, text }) : api.a('answer_question', { run_id: q.run_id, text })), 'Answer sent')) onDone(); };
  const opts: string[] = Array.isArray(q.options) ? q.options : [];
  return <div className="action-card question">
    <div className="title"><HelpCircle size={16} color="var(--accent)" />{q.agent_name} asks<span className="muted small" style={{ fontWeight: 400 }}>· {ago(q.created_at)} · <a href={href(q.thread_id ? `chat/${q.thread_id}` : `runs/${q.run_id}`)}>{q.thread_id ? 'open chat' : 'open run'}</a></span></div>
    <div style={{ marginBottom: 10 }}>{q.question}</div>
    {opts.length > 0 && <div className="row wrap mb">{opts.map((o) => <Btn key={o} sm disabled={busy} onClick={() => void answer(o)}>{o}</Btn>)}</div>}
    <div className="row"><input className="input" value={t} placeholder="Your answer" onChange={(e) => setT(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && t.trim() && void answer(t)} /><Btn kind="primary" disabled={busy || !t.trim()} onClick={() => void answer(t)}>Send</Btn></div>
  </div>;
}
