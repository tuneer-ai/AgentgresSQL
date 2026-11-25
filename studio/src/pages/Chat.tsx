import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, Bot, Check, ChevronDown, ChevronRight, CircleCheck, CircleX, Cpu, Hand, HelpCircle, LoaderCircle, Plus, Sparkles } from 'lucide-react';
import { api } from '../api';
import { Badge, Btn, Code, Json, KIND_LABEL, Markdown, Value, KindIcon, Status, go, href, money, short, text, useAction, useInfo, useQuery, useToast } from '../ui';
import { nativeSql } from '@lib/native-sql';

const LAST = 'agentsql.studio.agent';
const remember = { get: () => { try { return localStorage.getItem(LAST) ?? undefined; } catch { return undefined; } }, set: (v: string) => { try { localStorage.setItem(LAST, v); } catch { /* */ } } };

/** The model picked last, used for new conversations and template imports. */
const LAST_MODEL = 'agentsql.studio.model';
export const lastModel = {
  get: (models: any[]) => { try { const m = localStorage.getItem(LAST_MODEL); return models.some((x) => x.name === m) ? m! : undefined; } catch { return undefined; } },
  set: (v: string) => { try { localStorage.setItem(LAST_MODEL, v); } catch { /* */ } },
};

/** Picks one of the registered models. Shows the agent's own model until another is picked. */
export function ModelPicker({ models, agentModel, value, onChange }: { models: any[]; agentModel?: string; value?: string; onChange: (v: string | undefined) => void }) {
  const [open, setOpen] = useState(false);
  const current = value ?? agentModel;
  // picking the agent's own model clears the choice
  const pick = (m: string) => { setOpen(false); lastModel.set(m); if (m !== current) onChange(m === agentModel ? undefined : m); };
  return <div style={{ position: 'relative' }}>
    <button className="chip-btn" onClick={() => setOpen(!open)} title="Model"><Cpu size={17} className="muted" />{current ?? 'Model'}<ChevronDown size={15} className="muted" /></button>
    {open && <div className="palette" style={{ position: 'absolute', bottom: 44, left: 0, width: 280, zIndex: 20 }}><div className="list">
      {models.map((m) => <div key={m.name} className={`item ${m.name === current ? 'sel' : ''}`} onClick={() => pick(m.name)}>
        <div className="grow">{m.name}</div>{m.name === current && <Check size={15} />}
      </div>)}
    </div></div>}
  </div>;
}

export function AgentPicker({ agents, value, onChange }: { agents: any[]; value?: string; onChange: (v: string) => void }) {
  const [open, setOpen] = useState(false);
  const cur = agents.find((a) => a.name === value);
  return <div style={{ position: 'relative' }}>
    <button className="chip-btn" onClick={() => setOpen(!open)}><Bot size={18} className="muted" />{cur?.name ?? 'Choose an agent'}<ChevronDown size={15} className="muted" /></button>
    {open && <div className="palette" style={{ position: 'absolute', bottom: 44, left: 0, width: 380, zIndex: 20 }}>
      <div className="list">{agents.map((a) => <div key={a.name} className={`item ${a.name === value ? 'sel' : ''}`} onClick={() => { onChange(a.name); setOpen(false); }}>
        <Bot size={15} /><div className="grow"><div>{a.name}</div><div className="muted small ellipsis">{a.instructions?.split('\n')[0]}</div></div><span className="muted small">{a.model}</span></div>)}
        <div className="item" onClick={() => go('agents/new')}><Plus size={15} />New agent</div>
      </div>
    </div>}
  </div>;
}

export function Home() {
  const agents = useQuery<any[]>('agents').data;
  const toolRows = useQuery<any[]>('tools').data;
  const tools = useMemo(() => toolRows ?? [], [toolRows]);
  const [agent, setAgent] = useState<string | undefined>(remember.get());
  const [msg, setMsg] = useState('');
  const [plus, setPlus] = useState(false);
  const [shadow, setShadow] = useState(false);
  const [model, setModel] = useState<string | undefined>();
  const models = useQuery<any[]>('models').data ?? [];
  const { busy, run } = useAction();
  // new conversations start on the model picked last, if it's still registered
  const [modelsSeen, setModelsSeen] = useState(false);
  useEffect(() => { if (models.length && !modelsSeen) { setModelsSeen(true); setModel(lastModel.get(models)); } }, [models, modelsSeen]);
  useEffect(() => { if (model && models.length && !models.some((m) => m.name === model)) setModel(undefined); }, [models, model]);
  useEffect(() => {
    if (!agents?.length || !toolRows || agents.find((a) => a.name === agent)) return;
    // default to a top-level agent: one no other agent calls as a tool
    const called = new Set(tools.filter((t) => t.kind === 'agent').map((t) => t.target?.agent));
    setAgent((agents.find((x) => !called.has(x.name)) ?? agents[0]).name);
  }, [agents, toolRows]);
  const a = agents?.find((x) => x.name === agent);
  const kinds = useMemo(() => {
    const used = new Set(tools.filter((t) => a?.tools?.includes(t.name)).map((t) => t.kind));
    return ['sql', 'code', 'function', 'http', 'mcp', 'agent'].map((k) => ({ k, on: used.has(k), n: tools.filter((t) => t.kind === k && a?.tools?.includes(t.name)).map((t) => t.name) }));
  }, [a, tools]);
  const send = async () => {
    if (!agent || !msg.trim()) return;
    remember.set(agent);
    if (shadow) {
      const r = await run(() => api.a('run_agent', { agent, input: msg, options: { sandbox: 'shadow', ...(model ? { model } : {}) } }));
      if (r) go(`runs/${r.run_id}`);
      return;
    }
    const t = await run(async () => {
      const { thread_id } = await api.a('start_thread', { agent, title: msg.slice(0, 80), model });
      await api.a('send_message', { thread_id, text: msg });
      return thread_id;
    });
    if (t) go(`chat/${t}`);
  };
  if (agents && !agents.length) return <div className="home">
    <h1>Ask anything</h1>
    <div className="card" style={{ maxWidth: 560, textAlign: 'center' }}>
      <p>There are no agents in this workspace yet.</p>
      <div className="row" style={{ justifyContent: 'center' }}><Btn kind="primary" onClick={() => go('templates')}>Start from a template</Btn><Btn onClick={() => go('agents/new')}>New agent</Btn></div>
    </div>
  </div>;
  return <div className="home">
    <h1>Ask anything</h1>
    <div className="kind-row">
      {kinds.map(({ k, on, n }) => <span key={k} className={`k ${on ? '' : 'dim'}`} title={on ? `${KIND_LABEL[k]} tools: ${n.join(', ')}` : `No ${KIND_LABEL[k]} tools`}><KindIcon kind={k} size={28} /></span>)}
      {(a?.skills ?? []).length > 0 && <span className="k" title={`Skills: ${a.skills.join(', ')}`}><Sparkles size={28} /></span>}
    </div>
    <div className="composer">
      <textarea autoFocus value={msg} placeholder="Write your message…" onChange={(e) => setMsg(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); } }} />
      <div className="composer-bar">
        <div style={{ position: 'relative' }}>
          <button className="icon-btn" onClick={() => setPlus(!plus)} title="Options"><Plus size={20} /></button>
          {plus && <div className="palette" style={{ position: 'absolute', bottom: 40, left: 0, width: 320, zIndex: 20 }}><div className="list">
            <div className="item" onClick={() => { setShadow(!shadow); setPlus(false); }}><input type="checkbox" readOnly checked={shadow} /><div><div>Shadow run</div><div className="muted small">Real reads; writes are only recorded</div></div></div>
            {agent && <div className="item" onClick={() => go(`agents/${agent}`)}><Bot size={15} />Open {agent}</div>}
          </div></div>}
        </div>
        {agents && <AgentPicker agents={agents} value={agent} onChange={setAgent} />}
        {a && <ModelPicker models={models} agentModel={a.model} value={model} onChange={setModel} />}
        {shadow && <Badge kind="warn">shadow</Badge>}
        <button className="send" disabled={!msg.trim() || busy || !agent} onClick={() => void send()}>{busy ? <LoaderCircle size={18} className="spin" /> : <ArrowUp size={20} />}</button>
      </div>
    </div>
    {a && <div className="home-hints">
      <span className="muted small">{model ?? a.model} · {a.tools?.length ?? 0} tool{a.tools?.length === 1 ? '' : 's'}{a.skills?.length ? ` · ${a.skills.length} skill${a.skills.length === 1 ? '' : 's'}` : ''}{a.memory_scope ? ` · memory ${a.memory_scope}` : ''}</span>
    </div>}
  </div>;
}

// ---------------------------------------------------------------- a conversation

type Step = { step_id: string; run_id: string; seq: number; depth?: number; kind: string; tool: string | null; status: string; args?: any; message?: string; error?: string };

export function Thread({ id }: { id: string }) {
  const info = useInfo();
  const toast = useToast();
  const { data, reload } = useQuery<any>('thread', { id });
  const [messages, setMessages] = useState<any[]>([]);
  const [steps, setSteps] = useState<Record<string, Step>>({});
  const [stream, setStream] = useState<Record<string, string>>({});
  const [runs, setRuns] = useState<Record<string, string>>({});
  const [approvals, setApprovals] = useState<any[]>([]);
  const [msg, setMsg] = useState('');
  const end = useRef<HTMLDivElement>(null);
  const { run: act } = useAction();
  const models = useQuery<any[]>('models').data ?? [];
  const agentRow = (useQuery<any[]>('agents').data ?? []).find((x) => x.name === data?.thread?.agent_name);
  const chooseModel = async (m: string | undefined) => {
    if (await act(() => api.a('set_thread_model', { thread_id: id, model: m ?? null }), m ? `Next replies use ${m}` : 'Back to the agent\'s model')) void reload();
  };

  useEffect(() => { if (data) setMessages(data.messages); }, [data]);
  const loadApprovals = async () => setApprovals((await api.q<any[]>('approvals')).filter((x) => runIds.current.has(x.run_id)));
  const runIds = useRef(new Set<string>());
  useEffect(() => { for (const m of messages) if (m.run_id) runIds.current.add(m.run_id); }, [messages]);

  // load the steps of the run in progress, then follow live events
  useEffect(() => {
    if (data?.thread?.active_run_id) {
      runIds.current.add(data.thread.active_run_id);
      void api.q('run', { id: data.thread.active_run_id }).then((r) => {
        setSteps((s) => ({ ...s, ...Object.fromEntries(r.steps.filter((x: any) => x.tool_name).map((x: any) => [x.step_id, { ...x, tool: x.tool_name }])) }));
        setRuns((m) => ({ ...m, [r.run_id]: r.status }));
      });
    }
    void loadApprovals();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data?.thread?.active_run_id]);

  const ready = !!data;
  useEffect(() => {
    if (!data) return;
    const es = api.events(id, Math.max(0, ...data.messages.map((m: any) => m.seq)));   // history came with the query; live events from here
    es.addEventListener('message', (e) => {
      const m = JSON.parse((e as MessageEvent).data);
      if (m.replay) return;
      if (m.run_id) runIds.current.add(m.run_id);
      setMessages((l) => (l.some((x) => x.seq === m.seq) ? l : [...l, m].sort((a, b) => a.seq - b.seq)));
      if (m.run_id && m.role !== 'user') setStream((s) => { const c = { ...s }; delete c[m.run_id]; return c; });
      if (m.meta?.kind === 'question' || m.meta?.kind === 'approval') void reload();
    });
    es.addEventListener('step', (e) => {
      const s = JSON.parse((e as MessageEvent).data);
      runIds.current.add(s.run_id);
      setSteps((m) => ({ ...m, [s.step_id]: s }));
      if (s.status === 'awaiting_approval') void loadApprovals();
    });
    es.addEventListener('run', (e) => { const r = JSON.parse((e as MessageEvent).data); setRuns((m) => ({ ...m, [r.run_id]: r.status })); if (r.status !== 'running') void loadApprovals(); });
    es.addEventListener('delta', (e) => {
      const d = JSON.parse((e as MessageEvent).data);
      if (d.depth > 0 || d.kind === 'text') return;
      setStream((s) => ({ ...s, [d.run_id]: d.kind === 'reset' ? '' : (s[d.run_id] ?? '') + d.text }));
    });
    es.onerror = () => { /* EventSource reconnects by itself */ };
    return () => es.close();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, ready]);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [messages.length, Object.keys(steps).length, JSON.stringify(stream).length, approvals.length]);

  const send = async () => {
    if (!msg.trim()) return;
    const t = msg; setMsg('');
    await act(() => api.a('send_message', { thread_id: id, text: t }));
  };

  // steps grouped under the run they belong to
  const byRun = useMemo(() => {
    const m: Record<string, Step[]> = {};
    for (const s of Object.values(steps)) if (s.tool && !['update_plan'].includes(s.tool)) (m[s.run_id] ??= []).push(s);
    for (const k of Object.keys(m)) m[k].sort((a, b) => a.seq - b.seq);
    return m;
  }, [steps]);
  const answered = new Set(messages.filter((m) => m.role !== 'user' && m.run_id).map((m) => m.run_id));
  const live = [...runIds.current].filter((r) => !answered.has(r) && (byRun[r]?.length || stream[r] !== undefined || ['running', 'runnable', 'waiting'].includes(runs[r] ?? '')));
  const agentName = data?.thread?.agent_name;

  return <div className="chat">
    <div className="chat-scroll">
      <div className="chat-inner">
        <div className="row mb"><Bot size={18} className="muted" /><b>{agentName}</b><a className="small" href={href(`agents/${agentName}`)}>agent</a><span className="muted small">· thread {short(id)}</span></div>
        {messages.map((m, i) => <div key={m.seq}>
          {m.role !== 'user' && m.run_id && !messages.slice(i + 1).some((n) => n.role !== 'user' && n.run_id === m.run_id) && <RunSteps runId={m.run_id} live={byRun[m.run_id]} />}
          {!(data?.open_question && m.role !== 'user' && m.run_id === data.open_question.run_id && m.content?.trim() === data.open_question.question?.trim()) && <Message m={m} />}
        </div>)}
        {live.map((r) => <div key={r}>
          <RunSteps runId={r} live={byRun[r]} open />
          {stream[r] !== undefined && stream[r] !== '' && <div className="msg agent"><div className="who"><Bot size={13} />{agentName}</div><Markdown className="text cursor" text={stream[r]} /></div>}
          {['running', 'runnable'].includes(runs[r] ?? '') && !stream[r] && <div className="muted small row" style={{ margin: '8px 0' }}><LoaderCircle size={14} className="spin" />Working…</div>}
        </div>)}
        {approvals.filter((x) => x.status === 'pending').map((ap) => <ApprovalCard key={ap.approval_id} ap={ap} who={info?.principal} onDone={() => { void loadApprovals(); toast('Decision recorded', 'good'); }} />)}
        {data?.open_question && <QuestionCard q={data.open_question} onAnswer={(t) => { setMsg(''); void act(() => api.a('send_message', { thread_id: id, text: t })); }} />}
        <div ref={end} />
      </div>
    </div>
    <div className="chat-foot">
      <div className="composer small">
        <textarea value={msg} placeholder={data?.open_question ? 'Answer the question…' : 'Reply…'} onChange={(e) => setMsg(e.target.value)} style={{ minHeight: 44, fontSize: 15 }}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); } }} />
        <div className="composer-bar"><ModelPicker models={models} agentModel={agentRow?.model} value={data?.thread?.options?.model} onChange={(m) => void chooseModel(m)} />
          <span className="muted small grow">Messages sent while the agent works are queued for it.</span><button className="send" disabled={!msg.trim()} onClick={() => void send()}><ArrowUp size={20} /></button></div>
      </div>
    </div>
  </div>;
}

function Message({ m }: { m: any }) {
  if (m.role === 'user') return <div className="msg user"><div className="who">You</div><div className="bubble">{m.content}</div></div>;
  if (m.role === 'system') return <div className="msg system"><div className="text">{m.content}</div></div>;
  return <div className="msg agent">
    <div className="who"><Bot size={13} />{m.meta?.kind === 'question' ? <Badge kind="info"><HelpCircle size={11} />question</Badge> : null}
      {m.run_id && <a href={href(`runs/${m.run_id}`)} className="small">run {short(m.run_id)}</a>}</div>
    <Markdown className="text" text={m.content ?? ''} />
    {m.meta?.output && Object.keys(m.meta.output).length > 1 && <details className="small muted" style={{ marginTop: 6 }}><summary>Structured output</summary><Json v={m.meta.output} /></details>}
  </div>;
}

function RunSteps({ runId, live, open: openIn }: { runId: string; live?: Step[]; open?: boolean }) {
  const [open, setOpen] = useState(!!openIn);
  const [loaded, setLoaded] = useState<Step[] | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const list = live?.length ? live : loaded;
  const load = async () => {
    if (!loaded && !live?.length) { const r = await api.q('run', { id: runId }); setLoaded(r.steps.filter((s: any) => s.tool_name && s.kind !== 'output' && s.tool_name !== 'update_plan').map((s: any) => ({ ...s, tool: s.tool_name, message: s.policy_result?.find((p: any) => p.outcome !== 'pass')?.message, error: s.error?.message }))); }
    setOpen(!open);
  };
  if (!open) return <div className="step-line" onClick={() => void load()}><ChevronRight size={14} />{live?.length ? `${live.length} steps` : 'Show steps'}</div>;
  return <div className="steps">
    <div className="step-line" onClick={() => setOpen(false)}><ChevronDown size={14} />Steps · <a href={href(`runs/${runId}`)} onClick={(e) => e.stopPropagation()}>open run</a></div>
    {(list ?? []).filter((s) => s.kind !== 'output').map((s) => <div key={s.step_id}>
      <div className={`step-line ${s.depth ? 'depth1' : ''}`} onClick={() => setDetail(detail === s.step_id ? null : s.step_id)}>
        {s.status === 'committed' ? <CircleCheck size={14} color="var(--good)" /> : s.status === 'blocked' || s.status === 'failed' ? <CircleX size={14} color="var(--bad)" />
          : s.status === 'awaiting_approval' ? <Hand size={14} color="var(--warn)" /> : <LoaderCircle size={14} className="spin" />}
        <span>{s.tool}</span><span className="args">({argText(s.args)})</span>
        {(s.message || s.error) && <span className="muted ellipsis" style={{ maxWidth: 360 }}>— {s.message ?? s.error}</span>}
      </div>
      {detail === s.step_id && <div className="step-detail"><div className="muted small">arguments · {s.status.replace(/_/g, ' ')}</div><Value v={s.args ?? {}} tool={s.tool ?? undefined} />
        {(s.message || s.error) && <div className="small mt" style={{ color: s.error ? 'var(--bad)' : undefined }}>{s.message ?? s.error}</div>}</div>}
    </div>)}
  </div>;
}
const argText = (a: any) => (a && typeof a === 'object' ? Object.entries(a).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join(', ') : '');

export function ApprovalCard({ ap, who, onDone }: { ap: any; who?: string; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const [by, setBy] = useState(who ?? '');
  const [sql, setSql] = useState(false);
  const { busy, run } = useAction();
  const decide = async (d: 'approve' | 'deny') => { if (await run(() => api.a('decide_approval', { approval_id: ap.approval_id, decision: d, reason, decided_by: by }))) onDone(); };
  const req = ap.request ?? {};
  return <div className="action-card approval">
    <div className="title"><Hand size={16} color="var(--warn)" />Approval needed{ap.approver_role && <Badge kind="warn">{ap.approver_role}</Badge>}<span className="muted small" style={{ fontWeight: 400 }}>· {ap.policy_name}</span></div>
    <div className="small" style={{ marginBottom: 8 }}>{req.message ?? (ap.policy_name === 'plan_approval' ? 'The agent wants sign-off on its plan before acting.' : `${ap.agent_name ?? 'The agent'} wants to call ${ap.tool_name ?? req.tool ?? 'a tool'}.`)}</div>
    {req.plan ? <Markdown className="plan-md" text={Array.isArray(req.plan) ? req.plan.map((p: string, i: number) => `${i + 1}. ${p}`).join('\n') : text(req.plan)} /> : <Json v={req.args ?? req} max={1200} />}
    {Array.isArray(req.allowed_tools) && <p className="muted">Approving lets the agent use: {req.allowed_tools.length ? req.allowed_tools.join(', ') : 'no tools'}</p>}
    <div className="row mt wrap">
      <input className="input" style={{ maxWidth: 320 }} placeholder="Reason (the agent sees it)" value={reason} onChange={(e) => setReason(e.target.value)} />
      <input className="input" style={{ maxWidth: 180 }} placeholder="Your name" value={by} onChange={(e) => setBy(e.target.value)} />
      <Btn kind="good" disabled={busy} onClick={() => void decide('approve')}>Approve</Btn>
      <Btn kind="danger" disabled={busy} onClick={() => void decide('deny')}>Deny</Btn>
      <Btn kind="ghost" sm onClick={() => setSql(!sql)}>SQL</Btn>
    </div>
    {sql && <div className="mt"><Code sql={nativeSql.approval(ap.approval_id, 'approve', reason || undefined, by || undefined)} /></div>}
  </div>;
}

function QuestionCard({ q, onAnswer }: { q: any; onAnswer: (t: string) => void }) {
  const opts: string[] = Array.isArray(q.options) ? q.options : [];
  return <div className="action-card question">
    <div className="title"><HelpCircle size={16} color="var(--accent)" />The agent is asking</div>
    <div style={{ marginBottom: opts.length ? 10 : 0 }}><Markdown text={q.question ?? ''} /></div>
    {opts.length > 0 && <div className="row wrap">{opts.map((o) => <Btn key={o} sm onClick={() => onAnswer(o)}>{o}</Btn>)}</div>}
  </div>;
}

export { money };
