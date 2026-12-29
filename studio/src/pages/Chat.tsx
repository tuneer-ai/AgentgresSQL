import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, ArrowUp, Brain, Check, ChevronDown, Copy, Cpu, Download, ExternalLink, Hand, HelpCircle, LoaderCircle, Paperclip, Plus, RotateCcw, Sparkles, ThumbsDown, ThumbsUp, X } from 'lucide-react';
import { api } from '../api';
import { WithClaims } from '../proof';
import { withoutClaimMarks } from '../rich';
import { AgentAvatar, Badge, Btn, Code, CodeBlock, Json, KIND_LABEL, Markdown, Seg, Value, KindIcon, Status, go, href, money, short, text, useAction, useInfo, useQuery, useToast } from '../ui';
import { nativeSql } from '@lib/native-sql';
import { RunActivity, RunSurfaces } from './Activity';
import { BIN_LABEL, FileIcon, FilePreview, Source, fileBlob, fileKind, hasPreview, isBinaryKind, resultFiles } from './FileView';
import { MASCOT_NAME, Mascot, type MascotState } from '../mascot';
import { VisualContext } from '../visual/Visual';
import { AppFrame, AppHostContext } from '../apps/AppFrame';
import { RunAppViews } from '../apps/AppViews';

const LAST = 'agentsql.studio.agent';
const remember = { get: () => { try { return localStorage.getItem(LAST) ?? undefined; } catch { return undefined; } }, set: (v: string) => { try { localStorage.setItem(LAST, v); } catch { /* */ } } };

/** The model picked last, used for new conversations and template imports. */
const LAST_MODEL = 'agentsql.studio.model';
export const lastModel = {
  get: (models: any[]) => { try { const m = localStorage.getItem(LAST_MODEL); return models.some((x) => x.name === m) ? m! : undefined; } catch { return undefined; } },
  set: (v: string) => { try { localStorage.setItem(LAST_MODEL, v); } catch { /* */ } },
};

/** Picks one of the registered models. Shows the agent's own model until another is picked. */
export function ModelPicker({ models, agentModel, value, onChange, right }: { models: any[]; agentModel?: string; value?: string; onChange: (v: string | undefined) => void; right?: boolean }) {
  const [open, setOpen] = useState(false);
  const current = value ?? agentModel;
  // picking the agent's own model clears the choice
  const pick = (m: string) => { setOpen(false); lastModel.set(m); if (m !== current) onChange(m === agentModel ? undefined : m); };
  return <div style={{ position: 'relative' }}>
    <button className="chip-btn" onClick={() => setOpen(!open)} title="Model">{!right && <Cpu size={17} className="muted" />}{current ?? 'Model'}<ChevronDown size={15} className="muted" /></button>
    {open && <div className="palette" style={{ position: 'absolute', bottom: 44, ...(right ? { right: 0 } : { left: 0 }), width: 280, zIndex: 20 }}><div className="list">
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
    <button className="chip-btn" onClick={() => setOpen(!open)}>{cur ? <AgentAvatar name={cur.name} size={20} /> : <Plus size={16} />}{cur?.name ?? 'Choose an agent'}<ChevronDown size={15} className="muted" /></button>
    {open && <div className="palette" style={{ position: 'absolute', bottom: 44, left: 0, width: 380, zIndex: 20 }}>
      <div className="list">{agents.map((a) => <div key={a.name} className={`item ${a.name === value ? 'sel' : ''}`} onClick={() => { onChange(a.name); setOpen(false); }}>
        <AgentAvatar name={a.name} size={26} /><div className="grow"><div>{a.name}</div><div className="muted small ellipsis">{a.instructions?.split('\n')[0]}</div></div><span className="muted small">{a.model}</span></div>)}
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
  const [files, setFiles] = useState<Pending[]>([]);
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
  // attaching needs a workspace the agent reads files from (Pingu's write_file/read_file over workspace.files)
  const canAttach = !shadow && !!a?.tools?.includes('read_file');
  const kinds = useMemo(() => {
    const used = new Set(tools.filter((t) => a?.tools?.includes(t.name)).map((t) => t.kind));
    return ['sql', 'code', 'function', 'http', 'mcp', 'agent'].map((k) => ({ k, on: used.has(k), n: tools.filter((t) => t.kind === k && a?.tools?.includes(t.name)).map((t) => t.name) }));
  }, [a, tools]);
  const send = async () => {
    if (!agent || (!msg.trim() && !files.length)) return;
    remember.set(agent);
    if (shadow) {
      const r = await run(() => api.a('run_agent', { agent, input: msg, options: { sandbox: 'shadow', ...(model ? { model } : {}) } }));
      if (r) go(`runs/${r.run_id}`);
      return;
    }
    const t = await run(async () => {
      const { thread_id } = await api.a('start_thread', { agent, title: (msg.trim() || files.map((f) => f.name).join(', ')).slice(0, 80), model });
      const note = await uploadAll(thread_id, files);
      await api.a('send_message', { thread_id, text: (msg.trim() || 'Here are the attached files.') + note });
      return thread_id;
    });
    setFiles([]);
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
    <Mascot state={busy ? 'thinking' : 'idle'} size={112} />
    <h1><span>Ask <span className="grad-text">{MASCOT_NAME}</span> anything</span></h1>
    <div className="composer">
      <PendingFiles files={files} onRemove={(i) => setFiles(files.filter((_, k) => k !== i))} />
      <textarea autoFocus value={msg} placeholder="How can I help you today?" onChange={(e) => setMsg(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); } }} />
      <div className="composer-bar">
        <div style={{ position: 'relative' }}>
          <button className="icon-btn" onClick={() => setPlus(!plus)} title="Options"><Plus size={20} /></button>
          {plus && <div className="palette" style={{ position: 'absolute', bottom: 40, left: 0, width: 320, zIndex: 20 }}><div className="list">
            <div className="item" onClick={() => { setShadow(!shadow); setPlus(false); }}><input type="checkbox" readOnly checked={shadow} /><div><div>Shadow run</div><div className="muted small">Real reads; writes are only recorded</div></div></div>
            {agent && <div className="item" onClick={() => go(`agents/${agent}`)}><AgentAvatar name={agent} size={18} />Open {agent}</div>}
          </div></div>}
        </div>
        {canAttach && <AttachButton onPick={(f) => setFiles([...files, ...f])} />}
        {agents && <AgentPicker agents={agents} value={agent} onChange={setAgent} />}
        {shadow && <Badge kind="warn">shadow</Badge>}
        <span className="grow" />
        {a && <ModelPicker models={models} agentModel={a.model} value={model} onChange={setModel} right />}
        <button className="send" disabled={(!msg.trim() && !files.length) || busy || !agent} onClick={() => void send()} title="Send">{busy ? <LoaderCircle size={18} className="spin" /> : <ArrowUp size={20} />}</button>
      </div>
    </div>
    {a && <div className="home-hints">
      {kinds.filter((x) => x.on).map(({ k, n }) => <span key={k} className="hint-chip" title={n.join(', ')}><KindIcon kind={k} size={15} />{FILE_KIND_LABEL[k]}</span>)}
      {(a.skills ?? []).length > 0 && <span className="hint-chip" title={a.skills.join(', ')}><Sparkles size={15} />{a.skills.length} skill{a.skills.length === 1 ? '' : 's'}</span>}
      {a.memory_scope && <span className="hint-chip" title={`memory scope ${a.memory_scope}`}><Brain size={15} />Memory</span>}
    </div>}
  </div>;
}

// ---------------------------------------------------------------- attachments
/** A file picked in the composer: sent as its raw bytes when the message goes (the server decides text or binary,
 *  and keeps one over 1 MB in the file store). */
type Pending = { name: string; size: number; file: File };
const readForUpload = (f: File): Pending => ({ name: f.name, size: f.size, file: f });
/** Save the files to the conversation's workspace; the line the message carries so the agent knows they're there. */
async function uploadAll(thread_id: string, files: Pending[]): Promise<string> {
  const paths: string[] = [];
  for (const f of files) {
    const r = await api.upload(thread_id, f.file);
    paths.push(r.text_path ? `${r.path} (its text: ${r.text_path})` : r.path);
  }
  return paths.length ? `\n\n[Attached files, in the workspace: ${paths.join(', ')}]` : '';
}
const ATTACHED = /\n*\[Attached files, in the workspace: ([^\]]+)\]\s*$/;
const MAX_ATTACH = 1_000_000_000;

function AttachButton({ onPick }: { onPick: (f: Pending[]) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const toast = useToast();
  return <>
    <button className="icon-btn" title="Attach files" onClick={() => ref.current?.click()}><Paperclip size={18} /></button>
    <input ref={ref} type="file" multiple hidden onChange={async (e) => {
      const picked = [...(e.target.files ?? [])]; e.target.value = '';
      const big = picked.filter((f) => f.size > MAX_ATTACH);
      if (big.length) toast(`${big.map((f) => f.name).join(', ')}: files are limited to 1 GB`, 'bad');
      onPick(picked.filter((f) => f.size <= MAX_ATTACH).map(readForUpload));
    }} />
  </>;
}
function PendingFiles({ files, onRemove }: { files: Pending[]; onRemove: (i: number) => void }) {
  if (!files.length) return null;
  return <div className="attach-row">{files.map((f, i) => <span key={i} className="attach-chip"><Paperclip size={13} />{f.name}
    <span className="muted">{f.size < 1024 ? `${f.size} B` : `${(f.size / 1024).toFixed(0)} KB`}</span>
    <button title="Remove" onClick={() => onRemove(i)}><X size={13} /></button></span>)}</div>;
}

// ---------------------------------------------------------------- a conversation

type Step = { step_id: string; run_id: string; seq: number; depth?: number; parent_step_id?: string | null; kind: string; tool: string | null; status: string; args?: any; message?: string; error?: string; thought?: string };

export function Thread({ id }: { id: string }) {
  const info = useInfo();
  const toast = useToast();
  const { data, reload } = useQuery<any>('thread', { id });
  const [messages, setMessages] = useState<any[]>([]);
  const [justAnswered, setJustAnswered] = useState<string | null>(null);   // run|question answered here, before the reload shows it
  const [steps, setSteps] = useState<Record<string, Step>>({});
  const [stream, setStream] = useState<Record<string, string>>({});
  const [think, setThink] = useState<Record<string, string>>({});   // reasoning streamed since the run's last step
  const thinkRef = useRef<Record<string, string>>({});
  const seenLive = useRef(new Set<string>());
  const childRuns = useRef(new Set<string>()).current;   // subagent runs seen live: their messages get no activity block of their own   // runs that were live here: only they celebrate when done
  useEffect(() => { thinkRef.current = think; }, [think]);
  const [runs, setRuns] = useState<Record<string, string>>({});
  const [approvals, setApprovals] = useState<any[]>([]);
  const [msg, setMsg] = useState('');
  const [file, setFile] = useState<RunFile | null>(null);
  useEffect(() => setFile(null), [id]);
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
      if (m.run_id && m.role !== 'user') { setStream((s) => { const c = { ...s }; delete c[m.run_id]; return c; }); setThink((s) => { const c = { ...s }; delete c[m.run_id]; return c; }); }
      if (m.meta?.kind === 'question' || m.meta?.kind === 'approval') void reload();
    });
    es.addEventListener('step', (e) => {
      const s = JSON.parse((e as MessageEvent).data);
      if (!s.depth) runIds.current.add(s.run_id);   // a subagent's run shows inside its caller's activity, not as a turn
      else childRuns.add(s.run_id);
      // reasoning streamed before a step belongs to that step: keep it with the step and start afresh
      const before = !s.depth ? thinkRef.current[s.run_id] : undefined;
      setSteps((m) => ({ ...m, [s.step_id]: { ...m[s.step_id], ...s, thought: s.thought ?? m[s.step_id]?.thought ?? (before || undefined) } }));
      if (before) { thinkRef.current = { ...thinkRef.current, [s.run_id]: '' }; setThink((t) => ({ ...t, [s.run_id]: '' })); }
      if (s.status === 'awaiting_approval') void loadApprovals();
    });
    es.addEventListener('run', (e) => { const r = JSON.parse((e as MessageEvent).data); if (!r.depth) runIds.current.add(r.run_id); else childRuns.add(r.run_id); setRuns((m) => ({ ...m, [r.run_id]: r.status })); if (r.status !== 'running') void loadApprovals(); });
    es.addEventListener('delta', (e) => {
      const d = JSON.parse((e as MessageEvent).data);
      if (d.depth > 0) return;
      if (d.kind === 'text') { setThink((s) => ({ ...s, [d.run_id]: (s[d.run_id] ?? '') + d.text })); return; }
      if (d.kind === 'reset') setThink((s) => ({ ...s, [d.run_id]: '' }));
      setStream((s) => ({ ...s, [d.run_id]: d.kind === 'reset' ? '' : (s[d.run_id] ?? '') + d.text }));
    });
    es.onerror = () => { /* EventSource reconnects by itself */ };
    return () => es.close();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, ready]);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [messages.length, Object.keys(steps).length, JSON.stringify(stream).length, JSON.stringify(think).length, approvals.length]);

  // what apps in this conversation said the agent should know: it goes with the person's next message
  const [appContext, setAppContext] = useState<{ app: string; text: string }[]>([]);
  const appHost = useMemo(() => ({
    sendMessage: (text: string) => void act(() => api.a('send_message', { thread_id: id, text })),
    addContext: (app: string, text: string) => setAppContext((cur) => [...cur.filter((x) => x.app !== app), { app, text: text.slice(0, 4000) }]),
  }), [id]);
  const withAppContext = (t: string) => (appContext.length ? `${t}\n\n${appContext.map((x) => `[What ${x.app} shows: ${x.text}]`).join('\n')}` : t);

  const send = async () => {
    if (!msg.trim() && !files.length) return;
    const t = withAppContext(msg.trim() || 'Here are the attached files.'); const att = files; setMsg(''); setFiles([]); setAppContext([]);
    if (question) setJustAnswered(`${question.run_id}|${question.question}`);   // a typed answer, the same as a clicked one
    await act(async () => api.a('send_message', { thread_id: id, text: t + await uploadAll(id, att) }));
  };

  // steps grouped under the run they belong to
  const byRun = useMemo(() => {
    const m: Record<string, Step[]> = {};
    for (const s of Object.values(steps)) (m[s.run_id] ??= []).push(s);
    for (const k of Object.keys(m)) m[k].sort((a, b) => a.seq - b.seq);
    return m;
  }, [steps]);
  // a subagent's steps, by the step of its caller that started it (they show nested under that step)
  const nested = useMemo(() => {
    const m: Record<string, Step[]> = {};
    for (const s of Object.values(steps)) if (s.parent_step_id) (m[s.parent_step_id] ??= []).push(s);
    for (const k of Object.keys(m)) m[k].sort((a, b) => (a.run_id === b.run_id ? a.seq - b.seq : a.run_id < b.run_id ? -1 : 1));
    return m;
  }, [steps]);
  // a run has answered once it posts a reply; a question it asked doesn't count (once answered, it carries on)
  const answered = new Set(messages.filter((m) => m.role !== 'user' && m.run_id && m.meta?.kind !== 'question').map((m) => m.run_id));
  // the question on screen, unless it was just answered here (the card goes at once, not at the next reload)
  const question = data?.open_question && `${data.open_question.run_id}|${data.open_question.question}` !== justAnswered ? data.open_question : null;
  const lastAsked = [...messages].reverse().find((m) => m.role === 'user' && m.run_id)?.run_id;
  const live = [...runIds.current].filter((r) => !answered.has(r) && (byRun[r]?.length || stream[r] !== undefined || think[r]
    || ['pending', 'running', 'runnable', 'waiting'].includes(runs[r] ?? '') || (r === lastAsked && !runs[r]))
    && r !== question?.run_id);   // waiting on the person: the question card says so
  // the mascot's face: working while a tool call is in flight or the answer is being written, thinking otherwise
  for (const r of live) seenLive.current.add(r);
  const mascotState = (r: string): MascotState => stream[r] || (byRun[r] ?? []).some((s) => !s.depth && s.tool && !['committed', 'failed', 'blocked', 'cancelled', 'compensated'].includes(s.status)) ? 'working' : 'thinking';
  const agentName = data?.thread?.agent_name;
  const [files, setFiles] = useState<Pending[]>([]);
  const canAttach = !!agentRow?.tools?.includes('read_file');
  const search = useQuery<any>(agentName ? 'web_search_status' : null, { agent: agentName }).data;

  const lastAnswer = [...messages].reverse().find((m) => m.role !== 'user' && m.run_id)?.seq;
  const retry = (m: any) => {   // ask again: the user message that started this answer's run
    const q = [...messages].reverse().find((u) => u.role === 'user' && u.seq < m.seq);
    if (q) void act(() => api.a('send_message', { thread_id: id, text: q.content }));
  };
  return <div className={`chat ${file ? 'with-panel' : ''}`}>
   <div className="chat-col">
    <div className="chat-scroll">
      <AppHostContext.Provider value={appHost}><VisualContext.Provider value={{ threadId: id }}><div className="chat-inner">
        <div className="chat-title"><span className="ellipsis">{data?.thread?.title || 'Conversation'}</span>{agentName && <a className="muted small" href={href(`agents/${agentName}`)}><AgentAvatar name={agentName} size={16} />{agentName}</a>}</div>
        {messages.map((m, i) => <div key={m.seq}>
          {m.role === 'agent' && m.run_id && (i === 0 || messages[i - 1].role === 'user' || messages[i - 1].run_id !== m.run_id) && agentName && <TurnHead agent={agentName} state="done" animate={seenLive.current.has(m.run_id)} />}
          {m.role !== 'user' && m.run_id && !messages.slice(i + 1).some((n) => n.role !== 'user' && n.run_id === m.run_id) && !childRuns.has(m.run_id)
            && !live.includes(m.run_id) && <><RunActivity runId={m.run_id} live={byRun[m.run_id]} nested={nested} /><RunSurfaces runId={m.run_id} /><RunAppViews runId={m.run_id} /></>}
          {!(question && m.role !== 'user' && m.run_id === question.run_id && m.content?.trim() === question.question?.trim())
            && <Message m={m} last={m.seq === lastAnswer} onRetry={() => retry(m)} onOpen={setFile} open={file}
              onNext={(t) => void act(() => api.a('send_message', { thread_id: id, text: t }))} />}
        </div>)}
        {live.map((r) => <div key={r}>
          {agentName && <TurnHead agent={agentName} state={mascotState(r)} />}
          <RunActivity runId={r} live={byRun[r]} thinking={think[r]} running={!stream[r]} nested={nested} />
          {stream[r] !== undefined && stream[r] !== '' && <div className="msg agent"><VisualContext.Provider value={{ threadId: id, runId: r, live: true }}><Markdown className="text answer cursor" text={stream[r]} /></VisualContext.Provider></div>}
        </div>)}
        {!live.length && messages[messages.length - 1]?.role === 'user' && agentName && !question && <div>
          <TurnHead agent={agentName} state="thinking" /><RunActivity runId="" running />
        </div>}
        <ApprovalList approvals={approvals.filter((x) => x.status === 'pending')} who={info?.principal} onDone={() => { void loadApprovals(); toast('Decision recorded', 'good'); }} />
        {question && <QuestionCard q={question} onAnswer={(t) => { setMsg(''); setJustAnswered(`${question.run_id}|${question.question}`);
          void act(() => api.a('send_message', { thread_id: id, text: t })); }} />}
        <div ref={end} />
      </div></VisualContext.Provider></AppHostContext.Provider>
    </div>
    <div className="chat-foot">
      {search?.has_search && !search.reachable && <div className="composer-note" role="status">
        Web search is off: nothing answers at {search.origin ?? 'the search address'}. Start Docker and run run_server.sh again (it starts SearXNG), or set SEARXNG_URL. Until then, the agent works without searching.
      </div>}
      <div className="composer small">
        <PendingFiles files={files} onRemove={(i) => setFiles(files.filter((_, k) => k !== i))} />
        <textarea value={msg} placeholder={question ? 'Answer the question…' : 'Reply…'} onChange={(e) => setMsg(e.target.value)} style={{ minHeight: 44 }}
          title="Messages sent while the agent works are queued for it"
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); } }} />
        <div className="composer-bar">
          {canAttach && <AttachButton onPick={(f) => setFiles([...files, ...f])} />}
          {agentName && <a className="chip-btn" href={href(`agents/${agentName}`)} title={`Open ${agentName}`} style={{ textDecoration: 'none' }}><AgentAvatar name={agentName} size={20} />{agentName}</a>}
          <span className="grow" />
          <ModelPicker models={models} agentModel={agentRow?.model} value={data?.thread?.options?.model} onChange={(m) => void chooseModel(m)} right />
          <button className="send" disabled={!msg.trim()} onClick={() => void send()} title="Send"><ArrowUp size={20} /></button></div>
      </div>
    </div>
   </div>
   {file && <FilePanel file={file} onClose={() => setFile(null)} />}
  </div>;
}

/** truncated: the server sent only the start of the file (it cuts at 400,000 characters; bytes is the whole file's size). */
/** stored: a large file whose bytes are in the file store; content is then only its preview (text) or empty */
type RunFile = { path: string; content: string; bytes: number; truncated?: boolean; encoding?: string; stored?: boolean; workspace?: string };

function Message({ m, last, onRetry, onOpen, open, onNext }: { m: any; last?: boolean; onRetry: () => void; onOpen: (f: RunFile) => void; open: RunFile | null;
  onNext?: (text: string) => void }) {
  const visual = useContext(VisualContext);
  if (m.role === 'user') {
    const att = String(m.content ?? '').match(ATTACHED);
    const text = att ? String(m.content).replace(ATTACHED, '') : m.content;
    return <div className="msg user"><div className="bubble">{text}
      {att && <div className="attach-row in-bubble">{att[1].split(/, (?=uploads\/)/).map((p) => <span key={p} className="attach-chip"><Paperclip size={13} />{p.replace(/ \(its text: [^)]*\)$/, '').replace(/^uploads\//, '')}</span>)}</div>}
    </div></div>;
  }
  if (m.role === 'system' && m.meta?.kind === 'summary') return <div className="msg system"><details className="text">
    <summary>Earlier conversation summarized, for the agent (messages it no longer sees word for word)</summary><Markdown text={m.content} /></details></div>;
  if (m.role === 'system') return <div className="msg system"><div className="text">{m.content}</div></div>;
  const answer = <Markdown className="text answer" text={m.content ?? ''} />;
  return <div className="msg agent">
    {m.meta?.kind === 'question' && <div className="who"><Badge kind="info"><HelpCircle size={11} />question</Badge></div>}
    <VisualContext.Provider value={{ ...visual, runId: m.run_id }}>{m.run_id && m.meta?.output?.claims?.length ? <WithClaims runId={m.run_id}>{answer}</WithClaims> : answer}</VisualContext.Provider>
    {m.meta?.output && Object.keys(m.meta.output).some((k) => !['answer', 'next_steps', 'claims'].includes(k)) && <details className="small muted" style={{ marginTop: 6 }}><summary>Structured output</summary><Json v={m.meta.output} /></details>}
    {m.run_id && <RunFiles runId={m.run_id} answer={m.content ?? ''} onOpen={onOpen} open={open} />}
    {last && onNext && <NextSteps steps={m.meta?.output?.next_steps} onPick={onNext} />}
    {m.run_id && <MsgActions m={m} last={last} onRetry={onRetry} />}
  </div>;
}

/** Copy, 👍/👎 (recorded as the run's outcome), ask again, and open the run. */
/** What the agent suggests doing next: each button sends that request. Shown under the latest answer only. */
function NextSteps({ steps, onPick }: { steps?: unknown; onPick: (text: string) => void }) {
  const list = Array.isArray(steps) ? steps.filter((s): s is string => typeof s === 'string' && s.trim() !== '').slice(0, 3) : [];
  if (!list.length) return null;
  return <div className="next-steps">{list.map((s) => <button key={s} className="next-step" onClick={() => onPick(s)}><ArrowRight size={13} />{s}</button>)}</div>;
}

function MsgActions({ m, last, onRetry }: { m: any; last?: boolean; onRetry: () => void }) {
  const [copied, setCopied] = useState(false);
  const [vote, setVote] = useState<boolean | null>(null);
  const { busy, run } = useAction();
  const rate = (success: boolean) => run(async () => { await api.a('record_outcome', { run_id: m.run_id, success, score: success ? 1 : 0 }); setVote(success); }, success ? 'Marked as a good answer' : 'Marked as a bad answer');
  return <div className={`msg-actions ${last ? 'last' : ''}`}>
    <button className="icon-btn" title="Copy" onClick={() => { void navigator.clipboard?.writeText(withoutClaimMarks(m.content ?? '', m.meta?.output?.claims)); setCopied(true); setTimeout(() => setCopied(false), 1200); }}>{copied ? <Check size={16} /> : <Copy size={16} />}</button>
    <button className={`icon-btn ${vote === true ? 'on' : ''}`} disabled={busy} title="Good answer (scores the learned plans this run used)" onClick={() => void rate(true)}><ThumbsUp size={16} /></button>
    <button className={`icon-btn ${vote === false ? 'on' : ''}`} disabled={busy} title="Bad answer" onClick={() => void rate(false)}><ThumbsDown size={16} /></button>
    <button className="icon-btn" title="Ask again" onClick={onRetry}><RotateCcw size={16} /></button>
    <a className="icon-btn" href={href(`runs/${m.run_id}`)} title={`Open run ${short(m.run_id)}`}><ExternalLink size={15} /></a>
  </div>;
}

/** Cards for the files a run wrote (its results; the rest on request); one opens in the side panel. */
function RunFiles({ runId, answer, onOpen, open }: { runId: string; answer: string; onOpen: (f: RunFile) => void; open: RunFile | null }) {
  const files = useQuery<RunFile[]>('run_files', { id: runId }).data ?? [];
  const [all, setAll] = useState(false);
  if (!files.length) return null;
  const { shown, more } = resultFiles(files, answer);
  const list = all ? [...shown, ...more] : shown;
  return <><div className="file-cards">{list.map((f) => {
    const ext = f.path.split('.').pop()?.toUpperCase() ?? '';
    return <button key={f.path} className={`file-card ${open?.path === f.path && open.content === f.content ? 'on' : ''}`} onClick={() => onOpen(f)}>
      <span className={`fc-icon ${fileKind(f.path, f.content.slice(0, 40), f.encoding)}`}><FileIcon kind={fileKind(f.path, f.content.slice(0, 40), f.encoding)} /></span>
      <span className="fc-text"><span className="fc-name ellipsis">{f.path.split('/').pop()}</span><span className="fc-meta ellipsis">{[f.path.includes('.') ? ext : '', f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '', fmtBytes(f.bytes)].filter(Boolean).join(' · ')}</span></span>
    </button>;
  })}</div>
  {more.length > 0 && <button className="link-btn small muted" onClick={() => setAll(!all)}>
    {all ? 'Show fewer files' : `Show ${more.length} more file${more.length === 1 ? '' : 's'}${more.some((f) => f.path.startsWith('work/')) ? ' (working files too)' : ''}`}</button>}</>;
}
const fmtBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

const FILE_KIND_LABEL: Record<string, string> = { markdown: 'Markdown', html: 'HTML page', svg: 'SVG image', image: 'Image', pdf: 'PDF', binary: 'File', csv: 'CSV table', tsv: 'TSV table',
  json: 'JSON', jsonl: 'JSON lines', mermaid: 'Mermaid diagram', whiteboard: 'Whiteboard', code: 'Code', text: 'Text' };

const VIDEO_EXT = /\.(mp4|webm|mov|m4v|ogv)$/i;
/** A large binary file in the file store: fetched for its preview when it's small enough to show, else a card. */
function StoredPreview({ file, url }: { file: RunFile; url: string }) {
  const [content, setContent] = useState<string | null>(null);
  const big = file.bytes > 50_000_000;
  useEffect(() => {
    if (big) return;
    let live = true;
    fetch(url).then((r) => r.blob()).then((b) => new Promise<string>((ok) => { const fr = new FileReader(); fr.onload = () => ok(String(fr.result).split(',')[1] ?? ''); fr.readAsDataURL(b); }))
      .then((b64) => { if (live) setContent(b64); }, () => {});
    return () => { live = false; };
  }, [url, big]);
  if (big) return <div className="fp-cut muted small">A large file ({fmtBytes(file.bytes)}): download it to open it.</div>;
  if (content === null) return <div className="muted small" style={{ padding: 16 }}>Loading…</div>;
  return <FilePreview path={file.path} content={content} encoding="base64" bytes={file.bytes} />;
}

/** A file the agent wrote, beside the conversation, shown by type: pages, images, tables, JSON, diagrams and Markdown
 *  have a preview (and their source); code and text are highlighted. */
function FilePanel({ file, onClose }: { file: RunFile; onClose: () => void }) {
  const kind = fileKind(file.path, file.content.slice(0, 40), file.encoding);
  const preview = hasPreview(kind);
  const binary = isBinaryKind(kind, file.encoding);
  const [view, setView] = useState<'preview' | 'source'>('preview');
  const [copied, setCopied] = useState(false);
  useEffect(() => { setView('preview'); }, [file.path]);
  useEffect(() => { const f = (e: KeyboardEvent) => e.key === 'Escape' && onClose(); addEventListener('keydown', f); return () => removeEventListener('keydown', f); }, [onClose]);
  const remote = file.stored && file.workspace ? api.fileUrl(file.workspace, file.path) : null;
  const download = () => {
    if (remote) { const a = document.createElement('a'); a.href = remote; a.download = file.path.split('/').pop() || 'file'; a.click(); return; }
    const url = URL.createObjectURL(fileBlob(file.path, file.content, file.encoding, kind));
    const a = document.createElement('a'); a.href = url; a.download = file.path.split('/').pop() || 'file'; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return <aside className="file-panel">
    <div className="fp-head">
      <span className={`fc-icon sm ${kind}`}><FileIcon kind={kind} size={15} /></span>
      <div className="fp-title"><span className="fp-name ellipsis" title={file.path}>{file.path.split('/').pop()}</span>
        <span className="fp-sub ellipsis">{[kind === 'binary' ? BIN_LABEL[file.path.split('.').pop()?.toLowerCase() ?? ''] ?? FILE_KIND_LABEL[kind] : FILE_KIND_LABEL[kind], file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '', fmtBytes(file.bytes)].filter(Boolean).join(' · ')}</span></div>
      {preview && !binary && <Seg value={view} onChange={setView} options={[{ value: 'preview', label: 'Preview' }, { value: 'source', label: 'Source' }]} />}
      {!binary && <button className="icon-btn" title="Copy" onClick={() => { void navigator.clipboard?.writeText(file.content); setCopied(true); setTimeout(() => setCopied(false), 1200); }}>{copied ? <Check size={16} /> : <Copy size={16} />}</button>}
      <button className="icon-btn" title="Download" onClick={download}><Download size={16} /></button>
      <button className="icon-btn" title="Close" onClick={onClose}><X size={17} /></button>
    </div>
    <div className={`fp-body kind-${kind} ${binary || (preview && view === 'preview') ? 'previewing' : ''}`}>
      {VIDEO_EXT.test(file.path) ? <video className="fp-video" controls src={remote ?? URL.createObjectURL(fileBlob(file.path, file.content, file.encoding, kind))} />
        : remote && binary ? <StoredPreview file={file} url={remote} />
        : binary || (preview && view === 'preview') ? <FilePreview path={file.path} content={file.content} encoding={file.encoding} bytes={file.bytes} />
        : <Source path={file.path} content={file.content} />}
      {file.truncated && !binary && <div className="fp-cut muted small">Showing the start of the file ({fmtBytes(file.bytes)} in all). Download it for the rest.</div>}
    </div>
  </aside>;
}

function TurnHead({ agent, state, animate = true }: { agent: string; state: MascotState; animate?: boolean }) {
  const doing = { idle: '', thinking: 'thinking…', working: 'working…', done: '' }[state];
  return <div className="turn-head"><Mascot state={state} size={36} animate={animate} />
    <span>{MASCOT_NAME}</span>{doing && <span className="turn-doing shimmer">{doing}</span>}<span className="turn-via">via {agent}</span></div>;
}

/** Approvals in groups: the items of one map_agent call together, every other approval alone. */
export function byCall(approvals: any[]): any[][] {
  const groups: any[][] = [];
  for (const ap of approvals) {
    const g = ap.map_step_id ? groups.find((x) => x[0].map_step_id === ap.map_step_id) : undefined;
    if (g) g.push(ap); else groups.push([ap]);
  }
  for (const g of groups) g.sort((a, b) => (a.group_seq ?? 0) - (b.group_seq ?? 0));   // a call's items in list order
  return groups;
}

/** Pending approvals, with the items of one map_agent call shown together as one card. */
export function ApprovalList({ approvals, who, onDone }: { approvals: any[]; who?: string; onDone: () => void }) {
  return <>{byCall(approvals).map((g) => (g.length > 1 ? <MapApprovalCard key={g[0].approval_id} aps={g} who={who} onDone={onDone} />
    : <ApprovalCard key={g[0].approval_id} ap={g[0]} who={who} onDone={onDone} />))}</>;
}

/** The items of one map_agent call that need approval: approve them together, leaving out any you deny. */
function MapApprovalCard({ aps, who, onDone }: { aps: any[]; who?: string; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const [by, setBy] = useState(who ?? '');
  const [deny, setDeny] = useState<Set<string>>(new Set());
  const { busy, run } = useAction();
  const toggle = (id: string) => setDeny((d) => { const n = new Set(d); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const decide = async (d: 'approve' | 'deny') => {
    if (await run(() => api.a('decide_approvals', { approval_ids: aps.map((a) => a.approval_id), deny_ids: [...deny], decision: d, reason, decided_by: by }))) onDone();
  };
  const first = aps[0]; const req = first.request ?? {};
  const roles = [...new Set(aps.map((a) => a.approver_role).filter(Boolean))];
  const policies = [...new Set(aps.map((a) => a.policy_name))];
  return <div className="action-card approval">
    <div className="title"><Hand size={16} color="var(--warn)" />Approval needed for {aps.length} items{roles.map((r) => <Badge key={r} kind="warn">{r}</Badge>)}
      <span className="muted small" style={{ fontWeight: 400 }}>· {policies.join(', ')}</span></div>
    <div className="small" style={{ marginBottom: 8 }}>{req.message ?? `${first.agent_name ?? 'The agent'} wants to call ${first.tool_name ?? req.tool ?? 'a tool'} for each of these.`}</div>
    <div className="stack" style={{ gap: 4, marginBottom: 6 }}>{aps.map((a) => <label key={a.approval_id} className="row small" style={{ gap: 8, opacity: deny.has(a.approval_id) ? 0.55 : 1 }}>
      <input type="checkbox" checked={!deny.has(a.approval_id)} onChange={() => toggle(a.approval_id)} />
      <span className="mono ellipsis grow">{JSON.stringify(a.request?.args ?? {})}</span>{deny.has(a.approval_id) && <Badge kind="bad">deny</Badge>}</label>)}</div>
    <p className="muted small">Untick an item to deny it while approving the others.</p>
    <div className="row mt wrap">
      <input className="input" style={{ maxWidth: 320 }} placeholder="Reason (the agent sees it)" value={reason} onChange={(e) => setReason(e.target.value)} />
      <input className="input" style={{ maxWidth: 180 }} placeholder="Your name" value={by} onChange={(e) => setBy(e.target.value)} />
      <Btn kind="good" disabled={busy || deny.size === aps.length} onClick={() => void decide('approve')}>{deny.size ? `Approve ${aps.length - deny.size}, deny ${deny.size}` : `Approve all ${aps.length}`}</Btn>
      <Btn kind="danger" disabled={busy} onClick={() => { setDeny(new Set()); void decide('deny'); }}>Deny all</Btn>
    </div>
  </div>;
}

/** The pending call shown in its service's own view (Slack's draft, an Asana task), so the approver sees what it will do.
 *  It's a preview: nothing the view asks for runs. */
function PendingCallView({ tool, args }: { tool: string; args: Record<string, unknown> }) {
  const view = useQuery<{ name: string } | null>('tool_view', { tool }).data;
  if (!view) return null;
  return <AppFrame name={view.name} input={args} preview="This is a preview of a call waiting for approval: nothing runs from here." />;
}

function ApprovalCard({ ap, who, onDone }: { ap: any; who?: string; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const [by, setBy] = useState(who ?? '');
  const [sql, setSql] = useState(false);
  const { busy, run } = useAction();
  const decide = async (d: 'approve' | 'deny') => { if (await run(() => api.a('decide_approval', { approval_id: ap.approval_id, decision: d, reason, decided_by: by }))) onDone(); };
  const req = ap.request ?? {};
  return <div className="action-card approval">
    <div className="title"><Hand size={16} color="var(--warn)" />Approval needed{ap.approver_role && <Badge kind="warn">{ap.approver_role}</Badge>}<span className="muted small" style={{ fontWeight: 400 }}>· {ap.policy_name}</span></div>
    <div className="small" style={{ marginBottom: 8 }}>{req.message ?? (ap.policy_name === 'plan_approval' ? 'The agent wants sign-off on its plan before acting.' : `${ap.agent_name ?? 'The agent'} wants to call ${ap.tool_name ?? req.tool ?? 'a tool'}.`)}</div>
    {req.kind === 'tool_draft'
      ? <Markdown text={`**${req.tool}**: ${req.description ?? ''}\n\nPackages: ${(req.packages ?? []).join(', ')} (not approved for the sandbox: ${(req.not_allowed ?? []).join(', ')})\n\n\`\`\`python\n${req.code ?? ''}\n\`\`\`\n\nAfter approving, deploy it: \`agentsql tool deploy-draft ${req.tool} --db … --role … --subnets … --security-groups …\``} />
      : req.plan ? <Markdown className="plan-md" text={Array.isArray(req.plan) ? req.plan.map((p: string, i: number) => `${i + 1}. ${p}`).join('\n') : text(req.plan)} /> : <Json v={req.args ?? req} max={1200} />}
    {ap.tool_name && req.args && <PendingCallView tool={ap.tool_name} args={req.args} />}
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
