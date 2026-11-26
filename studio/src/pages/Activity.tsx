import { useMemo, useState } from 'react';
import { BookOpen, Brain, ChevronDown, ChevronRight, CircleAlert, ExternalLink, Hand, ListChecks, LoaderCircle, ShieldAlert } from 'lucide-react';
import { AgentAvatar, KindIcon, Markdown, Value, dur, href, useQuery } from '../ui';

/** A step as it arrives live (thread events) or from the run query. */
export type ActStep = {
  step_id: string; run_id: string; seq: number; depth?: number; kind: string; tool?: string | null; tool_name?: string | null; status: string;
  args?: any; result?: any; error?: any; message?: string; thought?: string | null; policy_result?: any[]; latency_ms?: number | null;
  started_at?: string | null; ended_at?: string | null;
};

type Item =
  | { type: 'thought'; key: string; text: string; streaming?: boolean }
  | { type: 'plan'; key: string; text: string }
  | { type: 'tool'; key: string; step: ActStep; count: number };

const HIDDEN = new Set(['update_plan', 'final_answer']);
const BUILTIN_KIND: Record<string, string> = { load_skill: 'skill', read_skill_file: 'skill', ask_user: 'builtin', search_feed: 'builtin', build_tool: 'code', write_skill: 'skill', create_agent: 'agent' };
const VERB: Record<string, string> = { sql: 'Queried', code: 'Ran', function: 'Called', http: 'Called', mcp: 'Called', agent: 'Asked', skill: 'Read skill', builtin: 'Used' };

const TOOL_VERB: Record<string, string> = { load_skill: 'Loaded', read_skill_file: 'Read', ask_user: 'Asked', search_feed: 'Searched', build_tool: 'Built', write_skill: 'Wrote', create_agent: 'Created' };
const verbOf = (name: string, kind: string) => TOOL_VERB[name] ?? VERB[kind] ?? 'Used';
const nameOf = (s: ActStep) => s.tool ?? s.tool_name ?? '';
const errText = (s: ActStep) => s.message ?? (typeof s.error === 'string' ? s.error : s.error?.message)
  ?? s.policy_result?.find((p: any) => p.outcome && p.outcome !== 'pass')?.message;
const argSummary = (a: any) => {
  if (!a || typeof a !== 'object') return '';
  const parts = Object.entries(a).filter(([, v]) => v !== null && v !== undefined && typeof v !== 'object').map(([k, v]) => `${k}: ${String(v)}`);
  const s = parts.join(' · ');
  return s.length > 80 ? s.slice(0, 78) + '…' : s;
};

function items(steps: ActStep[], streaming?: string): Item[] {
  const out: Item[] = [];
  for (const s of steps) {
    if (s.kind === 'output' || HIDDEN.has(nameOf(s)) && s.kind !== 'plan') { if (s.thought?.trim() && s.kind !== 'output') out.push({ type: 'thought', key: `t${s.step_id}`, text: s.thought }); continue; }
    if (s.kind === 'plan') { if (s.thought?.trim()) out.push({ type: 'plan', key: s.step_id, text: s.thought }); continue; }
    if (s.thought?.trim()) out.push({ type: 'thought', key: `t${s.step_id}`, text: s.thought });
    if (s.kind === 'note' || !nameOf(s)) continue;
    // the same call failing the same way again folds into one row
    const prev = out[out.length - 1];
    if (prev?.type === 'tool' && nameOf(prev.step) === nameOf(s) && prev.step.status === s.status && errText(prev.step) === errText(s)
      && JSON.stringify(prev.step.args) === JSON.stringify(s.args)) { prev.count++; continue; }
    out.push({ type: 'tool', key: s.step_id, step: s, count: 1 });
  }
  if (streaming?.trim()) out.push({ type: 'thought', key: 'live', text: streaming, streaming: true });
  return out;
}

/** What a run did before it answered: reasoning and tool calls, collapsed to one line once it's done. */
export function RunActivity({ runId, live, thinking, running }: { runId: string; live?: ActStep[]; thinking?: string; running?: boolean }) {
  const tools = useQuery<any[]>('tools').data ?? [];
  const full = useQuery<any>(running ? null : 'run', { id: runId, done: running ? 0 : 1 }).data;
  const [open, setOpen] = useState<boolean | null>(null);
  const steps: ActStep[] = useMemo(() => (full?.steps ?? live ?? []).filter((s: ActStep) => !s.depth), [full, live]);
  const list = useMemo(() => items(steps, running ? thinking : undefined), [steps, running, thinking]);
  const kindOf = (s: ActStep) => s.kind === 'subagent' ? 'agent' : tools.find((t) => t.name === nameOf(s))?.kind ?? BUILTIN_KIND[nameOf(s)] ?? 'builtin';
  const agentOf = (s: ActStep) => tools.find((t) => t.name === nameOf(s))?.target?.agent as string | undefined;
  const calls = list.filter((i): i is Extract<Item, { type: 'tool' }> => i.type === 'tool');
  if (!running && !list.length) return null;

  const isOpen = open ?? !!running;
  const bad = calls.filter((c) => ['failed', 'blocked'].includes(c.step.status));
  const names = [...new Set(calls.map((c) => nameOf(c.step)))];
  const last = steps[steps.length - 1];
  const title = running
    ? (thinking?.trim() && (!last || ['committed', 'failed', 'blocked'].includes(last.status)) ? 'Thinking'
      : last && !['committed', 'failed', 'blocked'].includes(last.status) && nameOf(last) ? `${verbOf(nameOf(last), kindOf(last))} ${nameOf(last)}` : 'Working')
    : names.length ? `Used ${names.length <= 3 ? names.join(', ') : `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`}` : 'Thought it through';
  const n = calls.reduce((a, c) => a + c.count, 0);
  const meta = running ? '' : [n ? `${n} call${n === 1 ? '' : 's'}` : '', full?.started_at ? dur(full.started_at, full.ended_at) : ''].filter(Boolean).join(' · ');
  const kinds = [...new Set(calls.map((c) => kindOf(c.step)))].slice(0, 4);

  return <div className={`activity ${isOpen ? 'open' : ''} ${running ? 'running' : ''}`}>
    <button className="act-head" onClick={() => setOpen(!isOpen)}>
      {running ? <span className="act-spark"><LoaderCircle size={14} className="spin" /></span>
        : <span className="act-kinds">{kinds.length ? kinds.map((k) => <span key={k} className={`act-k ${k}`}><KindIcon kind={k} size={11} /></span>) : <span className="act-k"><Brain size={11} /></span>}</span>}
      <span className={`act-title ${running ? 'shimmer' : ''}`}>{title}{running ? '…' : ''}</span>
      {bad.length > 0 && <span className="act-bad"><CircleAlert size={12} />{[['failed', 'failed'], ['blocked', 'blocked']].map(([st, w]) => { const k = bad.filter((b) => b.step.status === st).reduce((a, b) => a + b.count, 0); return k ? `${k} ${w}` : ''; }).filter(Boolean).join(' · ')}</span>}
      {meta && <span className="act-meta">{meta}</span>}
      {isOpen ? <ChevronDown size={14} className="act-chev" /> : <ChevronRight size={14} className="act-chev" />}
    </button>
    {isOpen && <div className="act-body">
      {list.map((it) => it.type === 'tool'
        ? <ToolRow key={it.key} s={it.step} count={it.count} kind={kindOf(it.step)} agent={agentOf(it.step)} />
        : <ThoughtRow key={it.key} text={it.text} plan={it.type === 'plan'} streaming={it.type === 'thought' && it.streaming} />)}
      {running && !list.length && <div className="ai"><span className="ai-icon"><LoaderCircle size={13} className="spin" /></span><div className="ai-main"><div className="ai-head static muted">Starting…</div></div></div>}
      {!running && <a className="act-run" href={href(`runs/${runId}`)}>Open the full run<ExternalLink size={12} /></a>}
    </div>}
  </div>;
}

const ms = (a: string, b: string) => { const d = new Date(b).getTime() - new Date(a).getTime(); return d < 1000 ? `${Math.max(0, d)} ms` : `${(d / 1000).toFixed(1)} s`; };

function ThoughtRow({ text, plan, streaming }: { text: string; plan?: boolean; streaming?: boolean }) {
  const [more, setMore] = useState(false);
  const long = text.length > 280 || text.split('\n').length > 4;
  return <div className="ai thought-row">
    <span className="ai-icon">{plan ? <ListChecks size={13} /> : <Brain size={13} />}</span>
    <div className="ai-main">
      <div className="ai-head static"><span className="ai-verb">{plan ? 'Planned' : streaming ? 'Thinking' : 'Thought'}</span></div>
      <div className={`ai-thought ${long && !more && !streaming ? 'clamp' : ''}`}><Markdown className={`md ${streaming ? 'cursor' : ''}`} text={text} /></div>
      {long && !streaming && <button className="link-btn small" onClick={() => setMore(!more)}>{more ? 'Show less' : 'Show more'}</button>}
    </div>
  </div>;
}

function ToolRow({ s, count, kind, agent }: { s: ActStep; count: number; kind: string; agent?: string }) {
  const [open, setOpen] = useState(false);
  const pending = !['committed', 'failed', 'blocked', 'awaiting_approval', 'cancelled', 'compensated'].includes(s.status);
  const err = errText(s);
  const policies = (s.policy_result ?? []).filter((p: any) => p.outcome && p.outcome !== 'pass');
  const time = s.latency_ms != null ? `${s.latency_ms} ms` : s.started_at && s.ended_at ? ms(s.started_at, s.ended_at) : '';
  return <div className={`ai tool-row ${s.status}`}>
    <span className={`ai-icon ${kind}`}>{kind === 'agent' && agent ? <AgentAvatar name={agent} size={20} /> : pending ? <LoaderCircle size={13} className="spin" /> : <KindIcon kind={kind} size={13} />}</span>
    <div className="ai-main">
      <button className="ai-head" onClick={() => setOpen(!open)}>
        <span className="ai-verb">{verbOf(nameOf(s), kind)}</span>
        <code className="ai-name">{nameOf(s)}</code>
        {count > 1 && <span className="ai-count">×{count}</span>}
        <span className="ai-args">{argSummary(s.args)}</span>
        {s.status === 'failed' && <span className="ai-st bad">failed</span>}
        {s.status === 'blocked' && <span className="ai-st bad"><ShieldAlert size={11} />blocked</span>}
        {s.status === 'awaiting_approval' && <span className="ai-st warn"><Hand size={11} />needs approval</span>}
        {time && <span className="ai-time">{time}</span>}
        {open ? <ChevronDown size={13} className="act-chev" /> : <ChevronRight size={13} className="act-chev" />}
      </button>
      {err && !open && <div className="ai-err">{err}</div>}
      {open && <div className="ai-detail">
        {s.args !== undefined && <div><div className="ai-label">Input</div><Value v={s.args ?? {}} tool={nameOf(s)} /></div>}
        {s.result !== undefined && s.result !== null && <div><div className="ai-label">Output</div><Value v={s.result} tool={nameOf(s)} /></div>}
        {err && <div><div className="ai-label">{s.status === 'blocked' ? 'Why it was blocked' : 'Error'}</div><div className="ai-err">{err}</div></div>}
        {policies.length > 0 && <div><div className="ai-label">Policy decisions</div>{policies.map((p: any, i: number) => <div key={i} className="row small"><ShieldAlert size={12} /><code>{p.policy}</code><span className="muted">{p.outcome}</span></div>)}</div>}
        {kind === 'skill' && s.args?.name && <div className="row small muted"><BookOpen size={12} />skill {String(s.args.name)}</div>}
      </div>}
    </div>
  </div>;
}
