import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, CircleCheck, CircleX, GitBranch, ListChecks, MessageSquare, NotebookPen, RotateCcw, ShieldAlert, Square, ThumbsDown, ThumbsUp } from 'lucide-react';
import { api } from '../api';
import { nativeSql } from '@lib/native-sql';
import { Answer, Badge, Btn, Code, Empty, ErrorBox, Json, Markdown, Value, KindIcon, Modal, PageHead, Spinner, Status, ago, dur, go, href, money, short, text, useAction, useInfo, useQuery, AgentAvatar } from '../ui';
import { ApprovalList } from './Chat';

export function RunsTable({ rows, compact }: { rows: any[]; compact?: boolean }) {
  if (!rows.length) return <Empty title="No runs" />;
  return <div className="table-wrap"><table className="t"><thead><tr><th>Started</th>{!compact && <th>Agent</th>}<th>Input</th><th>Status</th>{!compact && <th>Plan</th>}<th className="num">Calls</th><th className="num">Cost</th>{!compact && <th className="num">Time</th>}</tr></thead>
    <tbody>{rows.map((r) => <tr key={r.run_id} className="click" onClick={() => go(`runs/${r.run_id}`)}>
      <td className="muted" style={{ whiteSpace: 'nowrap' }}>{ago(r.created_at)}</td>{!compact && <td>{r.agent_name}{r.sandbox_mode !== 'live' && <> <Badge kind="warn">{r.sandbox_mode}</Badge></>}</td>}
      <td><div className="ellipsis" style={{ maxWidth: compact ? 220 : 420 }}>{trimJson(r.input)}</div></td><td><Status s={r.status} /></td>
      {!compact && <td className="muted small">{r.plan_source ?? ''}</td>}<td className="num">{r.model_calls}</td><td className="num">{money(r.cost_usd)}</td>{!compact && <td className="num muted">{dur(r.created_at, r.ended_at)}</td>}</tr>)}</tbody></table></div>;
}
const trimJson = (s?: string) => (s ?? '').replace(/^"|"$/g, '');

export function Runs() {
  const agents = useQuery<any[]>('agents').data ?? [];
  const [filter, setFilter] = useState({ agent: '', status: '', sandbox: '', q: '' });
  const runs = useQuery<any[]>('runs', { ...filter, limit: 100 }, { poll: 8000 });
  return <div className="page wide">
    <PageHead title="Runs" sub="Every run, newest first. A run is a row; each action it took is a step you can open." />
    <div className="row wrap mb">
      <input className="input" style={{ maxWidth: 280 }} placeholder="Search input and output" value={filter.q} onChange={(e) => setFilter({ ...filter, q: e.target.value })} />
      <select className="select" style={{ maxWidth: 200 }} value={filter.agent} onChange={(e) => setFilter({ ...filter, agent: e.target.value })}><option value="">All agents</option>{agents.map((a) => <option key={a.name}>{a.name}</option>)}</select>
      <select className="select" style={{ maxWidth: 180 }} value={filter.status} onChange={(e) => setFilter({ ...filter, status: e.target.value })}><option value="">Any status</option>
        {['running', 'runnable', 'waiting', 'succeeded', 'failed', 'budget_exceeded', 'timed_out', 'cancelled'].map((s) => <option key={s}>{s}</option>)}</select>
      <select className="select" style={{ maxWidth: 160 }} value={filter.sandbox} onChange={(e) => setFilter({ ...filter, sandbox: e.target.value })}><option value="">Any mode</option><option>live</option><option>shadow</option><option>stub</option></select>
    </div>
    <ErrorBox error={runs.error} />
    <div className="card flush">{runs.loading && !runs.data ? <Spinner /> : <RunsTable rows={runs.data ?? []} />}</div>
  </div>;
}

export function RunDetail({ id }: { id: string }) {
  const info = useInfo();
  const { data: r, loading, error, reload } = useQuery<any>('run', { id }, { poll: 3000 });
  const tools = useQuery<any[]>('tools').data ?? [];
  const [replayOpen, setReplayOpen] = useState(false);
  const [outcome, setOutcome] = useState(false);
  const { busy, run } = useAction();
  // a map_agent call's items show under the call, not as calls of their own
  const [turns, items] = useMemo(() => {
    const m = new Map<number, any[]>(); const it = new Map<string, any[]>();
    for (const s of r?.steps ?? []) {
      if (s.map_step_id) (it.get(s.map_step_id) ?? it.set(s.map_step_id, []).get(s.map_step_id)!).push(s);
      else (m.get(s.seq) ?? m.set(s.seq, []).get(s.seq)!).push(s);
    }
    return [[...m.entries()].sort((a, b) => a[0] - b[0]), it] as const;
  }, [r]);
  if (loading && !r) return <Spinner />;
  if (error) return <div className="page"><ErrorBox error={error} /></div>;
  if (!r) return null;
  const active = ['running', 'runnable', 'waiting', 'pending'].includes(r.status);
  const kindOf = (name: string) => tools.find((t) => t.name === name)?.kind ?? (['update_plan', 'ask_user', 'load_skill', 'read_skill_file', 'map_agent', 'prove', 'propose_rule'].includes(name) ? 'builtin' : 'agent');
  const pending = (r.approvals ?? []).filter((a: any) => a.status === 'pending');
  return <div className="page wide">
    <PageHead title={<span className="row" style={{ gap: 12 }}><AgentAvatar name={r.agent_name} size={30} /><a href={href(`agents/${r.agent_name}`)} style={{ color: 'inherit' }}>{r.agent_name}</a><span className="muted mono" style={{ fontSize: 14, fontWeight: 400 }}>{short(r.run_id)}</span><Status s={r.status} />
      {r.sandbox_mode !== 'live' && <Badge kind="warn">{r.sandbox_mode}</Badge>}</span>}
      sub={<>{r.status_reason && <span style={{ color: r.status === 'failed' ? 'var(--bad)' : undefined }}>{r.status_reason} · </span>}v{r.agent_version} · {r.model_calls} model calls · {r.step_count} turns · {money(r.cost_usd)}{r.tree_cost_usd > Number(r.cost_usd) ? ` (${money(r.tree_cost_usd)} with subagents)` : ''} · {dur(r.created_at, r.ended_at)}{r.plan_source ? ` · plan: ${r.plan_source}` : ''}</>}
      actions={<>{r.thread_id && <Btn icon={<MessageSquare size={15} />} onClick={() => go(`chat/${r.thread_id}`)}>Chat</Btn>}
        {r.parent_run_id && <Btn onClick={() => go(`runs/${r.parent_run_id}`)}>Parent run</Btn>}
        <Btn icon={<GitBranch size={15} />} onClick={() => go(`graph/run:${r.run_id}`)}>Show in graph</Btn>
        {!active && <Btn icon={<RotateCcw size={15} />} onClick={() => setReplayOpen(true)}>Replay</Btn>}
        {!active && r.sandbox_mode === 'live' && <Btn icon={<ThumbsUp size={15} />} onClick={() => setOutcome(true)}>Feedback</Btn>}
        {active && <Btn kind="danger" icon={<Square size={14} />} disabled={busy} onClick={() => void run(() => api.a('cancel_run', { run_id: id }), 'Cancelled').then(reload)}>Cancel</Btn>}</>} />
    <ApprovalList approvals={pending.map((ap: any) => { const st = r.steps.find((s: any) => s.step_id === ap.step_id);
      return { ...ap, agent_name: r.agent_name, tool_name: st?.tool_name, map_step_id: st?.map_step_id, group_seq: st?.group_seq }; })} who={info?.principal} onDone={() => void reload()} />
    <div className="split">
      <div>
        <h2>Timeline</h2>
        <div className="tl">{turns.map(([seq, steps]) => <div key={seq} className="tl-turn"><div className="marker">{seq}</div>
          <div className="tl-head">turn {seq}{steps.length > 1 && <span>· {steps.length} calls in parallel</span>}<span>· {ago(steps[0].created_at)}</span></div>
          {steps[0].thought && !['plan', 'check', 'note', 'compaction', 'message'].includes(steps[0].kind) && <Markdown className="thought" text={steps[0].thought} />}
          {steps.map((s: any) => <StepCard key={s.step_id} s={s} kind={kindOf(s.tool_name)} children_={r.children} items={items.get(s.step_id)} />)}
        </div>)}
          {active && <div className="tl-turn"><div className="marker">…</div><div className="muted small">{r.status === 'waiting' ? (pending.length ? 'Waiting for approval' : 'Waiting (subagents, or a question for the user)') : 'Working…'}</div></div>}
        </div>
      </div>
      <div className="sticky stack">
        <div className="card"><h3>Input</h3>{typeof r.input === 'string' ? <Markdown text={r.input} /> : <Json v={r.input} />}</div>
        {r.output && <div className="card"><h3>Output</h3><Answer v={r.output} /><details className="small muted mt"><summary>JSON</summary><Json v={r.output} /></details></div>}
        {r.children?.length > 0 && <div className="card"><h3>Subagent runs</h3>{r.children.map((c: any) => <a key={c.run_id} className="row" href={href(`runs/${c.run_id}`)} style={{ marginBottom: 6 }}>
          <GitBranch size={14} /><span className="grow">{c.agent_name} <span className="muted mono">{short(c.run_id)}</span></span><Status s={c.status} /><span className="muted small">{money(c.cost_usd)}</span></a>)}</div>}
        {(r.approvals ?? []).length > 0 && <div className="card"><h3>Approvals</h3>{r.approvals.map((a: any) => <div key={a.approval_id} className="row small" style={{ marginBottom: 6 }}>
          <span className="grow">{a.policy_name}</span><Status s={a.status} /><span className="muted">{a.decided_by}</span></div>)}</div>}
        <div className="card"><h3>Details</h3><div className="kv small"><span>Run</span><span className="mono">{r.run_id}</span><span>Invoker</span><span>{r.invoker}</span><span>Memory</span><span>{r.memory_mode}</span>
          <span>Tokens</span><span>{r.tokens_in} in · {r.tokens_out} out</span><span>Started</span><span>{new Date(r.created_at).toLocaleString()}</span>{r.budget_usd && <><span>Budget</span><span>{money(r.budget_usd, 2)}</span></>}</div></div>
      </div>
    </div>
    {replayOpen && <ReplayDialog id={id} onClose={() => setReplayOpen(false)} />}
    {outcome && <OutcomeDialog id={id} onClose={() => setOutcome(false)} />}
  </div>;
}

function StepCard({ s, kind, children_, items }: { s: any; kind: string; children_: any[]; items?: any[] }) {
  const [open, setOpen] = useState(['blocked', 'failed', 'awaiting_approval'].includes(s.status));
  const deny = (s.policy_result ?? []).filter((p: any) => p.outcome !== 'pass');
  if (s.kind === 'plan') {
    const items = s.args?.items ?? [];
    return <div className="tl-step"><div className="head" onClick={() => setOpen(!open)}><ListChecks size={15} /><span className="name">plan</span><span className="muted small">{s.args?.source ?? ''}</span>{s.status !== 'committed' && <Status s={s.status} />}</div>
      {items.length ? <div className="body">{items.map((i: any, k: number) => <div key={k} className="todo-item"><span className="mono muted">{i.status === 'done' ? '[x]' : i.status === 'in_progress' ? '[~]' : i.status === 'dropped' ? '[-]' : '[ ]'}</span><span style={{ textDecoration: i.status === 'dropped' ? 'line-through' : undefined }}>{i.task}</span></div>)}</div>
        : <Markdown className="thought" text={s.thought ?? ''} />}</div>;
  }
  if (s.kind === 'check') return <div className="tl-step"><div className="head"><ShieldAlert size={15} /><span className="name">{s.args?.phase ?? 'check'} review</span><Status s={s.args?.verdict === 'approve' || s.args?.verdict === 'continue' ? 'pass' : 'warn'} /><span className="muted small">{s.args?.verdict}</span></div><Markdown className="thought" text={s.thought ?? ''} /></div>;
  if (s.kind === 'note' || s.kind === 'compaction' || s.kind === 'message') return <div className="tl-step"><div className="head"><NotebookPen size={15} /><span className="name">{s.kind === 'message' ? 'user message' : s.kind}</span></div><Markdown className="thought" text={s.thought ?? ''} /></div>;
  const child = s.kind === 'subagent' ? children_?.find((c: any) => c.parent_step_id === s.step_id) : undefined;
  return <div className={`tl-step ${s.status}`}>
    <div className="head" onClick={() => setOpen(!open)}>{open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      {s.kind === 'output' ? <CircleCheck size={15} color="var(--good)" /> : <KindIcon kind={kind} size={15} />}
      <span className="name">{s.kind === 'output' ? 'final answer' : s.tool_name}</span><Status s={s.status} />
      {s.attempt > 1 && <Badge>{s.attempt} attempts</Badge>}{s.latency_ms != null && <span className="muted small">{s.latency_ms} ms</span>}
      {deny.length > 0 && <span className="muted small ellipsis">{deny[0].policy}: {deny[0].message}</span>}
      {s.error && <span className="small ellipsis" style={{ color: 'var(--bad)' }}>{s.error.message}</span>}
      {items && <MapProgress items={items} />}
    </div>
    {open && <div className="body">
      <div><div className="muted small">{s.kind === 'output' ? 'answer' : 'arguments'}</div>{s.kind === 'output' ? <Answer v={s.args} /> : <Value v={s.args} tool={s.tool_name} />}</div>
      {s.result !== null && s.result !== undefined && <div><div className="muted small">result</div><Value v={s.result} tool={s.tool_name} /></div>}
      {s.error && <div><div className="muted small">error</div><Json v={s.error} /></div>}
      {(s.policy_result ?? []).length > 0 && <div><div className="muted small">policy decisions</div>{s.policy_result.map((p: any, i: number) => <div key={i} className="row small" style={{ marginBottom: 3 }}>
        {p.outcome === 'pass' ? <CircleCheck size={13} color="var(--good)" /> : <CircleX size={13} color={p.outcome === 'warn' ? 'var(--warn)' : 'var(--bad)'} />}<span className="mono">{p.policy}</span><span className="muted">{p.outcome}{p.message ? ` · ${p.message}` : ''}</span></div>)}</div>}
      {items && <MapItems items={items} children_={children_} />}
      {child && <a href={href(`runs/${child.run_id}`)} className="small"><GitBranch size={13} style={{ verticalAlign: -2 }} /> subagent run {short(child.run_id)} ({child.status})</a>}
      {s.idempotency_key && <div className="muted small mono">idempotency key {s.idempotency_key}</div>}
    </div>}
  </div>;
}

const ITEM_DONE = ['committed', 'failed', 'blocked', 'cancelled'];
/** How far a map_agent call has got: items done of all, with how many failed or didn't run. */
function MapProgress({ items: all }: { items: any[] }) {
  const its = all.filter((x) => x.kind === 'subagent');
  const done = its.filter((x) => ITEM_DONE.includes(x.status)).length;
  const bad = its.filter((x) => x.status !== 'committed' && ITEM_DONE.includes(x.status)).length;
  return <span className="muted small row" style={{ gap: 6 }}>
    <span style={{ display: 'inline-block', width: 80, height: 6, borderRadius: 3, background: 'var(--border-2)', overflow: 'hidden' }}>
      <span style={{ display: 'block', height: '100%', width: `${its.length ? (100 * done) / its.length : 0}%`, background: 'var(--accent)' }} /></span>
    <span style={{ whiteSpace: 'nowrap' }}>{done} of {its.length} items{bad ? ` · ${bad} not done` : ''}</span></span>;
}

/** A map_agent call's items: what each was given, how it went, and its sub-agent run. */
function MapItems({ items, children_ }: { items: any[]; children_: any[] }) {
  return <div><div className="muted small">items</div>{items.map((it) => {
    const kid = children_?.find((c: any) => c.parent_step_id === it.step_id);
    const why = it.status === 'blocked' ? (it.policy_result ?? []).find((p: any) => p.outcome !== 'pass')?.message : it.error?.message;
    return <div key={it.step_id} className="small" style={{ marginBottom: 5 }}>
      <div className="row" style={{ gap: 8, minWidth: 0 }}>
        <span className="mono muted">{it.kind === 'tool' ? 'list' : it.group_seq % 100000}</span>
        <span className="mono ellipsis grow" style={{ minWidth: 0 }}>{it.kind === 'tool' ? `${it.tool_name} ` : ''}{JSON.stringify(it.args)}</span>
        {kid && <a href={href(`runs/${kid.run_id}`)} style={{ whiteSpace: 'nowrap' }}><GitBranch size={12} style={{ verticalAlign: -2 }} /> {short(kid.run_id)}</a>}
        <Status s={it.status} /></div>
      {why && <div className="muted ellipsis" style={{ paddingLeft: 18 }}>{why}</div>}</div>;
  })}</div>;
}

function ReplayDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const models = useQuery<any[]>('models').data ?? [];
  const [model, setModel] = useState('');
  const [replay, setReplay] = useState<string>();
  const diff = useQuery<any>(null);
  const [d, setD] = useState<any>();
  const { busy, run } = useAction();
  const start = async () => { const r = await run(() => api.a('replay_run', { run_id: id, overrides: model ? { model } : {} })); if (r) setReplay(r.run_id); };
  const compare = async () => { if (replay) setD(await run(() => api.a('replay_diff', { run_id: replay }))); };
  void diff;
  return <Modal title="Replay this run" onClose={onClose} foot={replay ? <><Btn onClick={() => go(`runs/${replay}`)}>Open replay</Btn><Btn kind="primary" disabled={busy} onClick={() => void compare()}>Compare</Btn></>
    : <><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" disabled={busy} onClick={() => void start()}>Replay</Btn></>}>
    <p className="muted">Runs the same input again in stub mode: tool results come from this run's recording, so nothing is changed. Swap the model to compare.</p>
    <select className="select" value={model} onChange={(e) => setModel(e.target.value)}><option value="">Same model</option>{models.map((m) => <option key={m.name}>{m.name}</option>)}</select>
    <div className="mt"><Code sql={nativeSql.replay(id, model ? { model } : {})} /></div>
    {replay && <div className="info-box mt">Replay started: {short(replay)}. Compare once it has finished.</div>}
    {d && <div className="mt"><div className="row mb"><Badge kind={d.same_trajectory ? 'good' : 'warn'}>{d.same_trajectory ? 'same trajectory' : 'different trajectory'}</Badge>
      <span className="muted small">cost {money(d.original_cost)} → {money(d.replay_cost)}</span></div><Json v={d.steps} max={4000} /></div>}
  </Modal>;
}

function OutcomeDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const [success, setSuccess] = useState(true);
  const [feedback, setFeedback] = useState('');
  const { busy, run } = useAction();
  const save = async () => { if (await run(() => api.a('record_outcome', { run_id: id, success, score: success ? 1 : 0, feedback }), 'Feedback recorded')) onClose(); };
  return <Modal title="How did this run do?" onClose={onClose} foot={<><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" disabled={busy} onClick={() => void save()}>Save</Btn></>}>
    <p className="muted small">Outcomes feed memory: plans that keep working score higher and get reused; ones that don't are retired.</p>
    <div className="row mb"><Btn kind={success ? 'good' : undefined} icon={<ThumbsUp size={15} />} onClick={() => setSuccess(true)}>It was right</Btn><Btn kind={!success ? 'danger' : undefined} icon={<ThumbsDown size={15} />} onClick={() => setSuccess(false)}>It was wrong</Btn></div>
    <textarea className="textarea" placeholder="What happened (optional)" value={feedback} onChange={(e) => setFeedback(e.target.value)} />
  </Modal>;
}
