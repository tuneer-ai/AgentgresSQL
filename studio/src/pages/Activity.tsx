import { useMemo, useState } from 'react';
import { SurfaceView } from '../surface';
import { BookOpen, Brain, ChevronDown, ChevronRight, CircleAlert, ExternalLink, Hand, ListChecks, LoaderCircle, ShieldAlert } from 'lucide-react';
import { AgentAvatar, KindIcon, Markdown, Value, dur, href, useQuery } from '../ui';
import { describe, summarize, failureTones, type FailureTone } from '../activity-words';

/** A step as it arrives live (thread events) or from the run query. */
export type ActStep = {
  step_id: string; run_id: string; seq: number; depth?: number; kind: string; tool?: string | null; tool_name?: string | null; status: string;
  args?: any; result?: any; error?: any; message?: string; thought?: string | null; policy_result?: any[]; latency_ms?: number | null;
  started_at?: string | null; ended_at?: string | null; parent_step_id?: string | null;
};
/** Subagents' steps seen live, by the step of the caller that started them. */
export type Nested = Record<string, ActStep[]>;

type Item =
  | { type: 'thought'; key: string; text: string; streaming?: boolean }
  | { type: 'plan'; key: string; text: string }
  | { type: 'tool'; key: string; step: ActStep; count: number };

const HIDDEN = new Set(['update_plan', 'final_answer']);
const BUILTIN_KIND: Record<string, string> = { load_skill: 'skill', read_skill_file: 'skill', ask_user: 'builtin', search_feed: 'builtin', build_tool: 'code', write_skill: 'skill', create_agent: 'agent' };

const nameOf = (s: ActStep) => s.tool ?? s.tool_name ?? '';
const errText = (s: ActStep) => s.message ?? (typeof s.error === 'string' ? s.error : s.error?.message)
  ?? s.policy_result?.find((p: any) => p.outcome && p.outcome !== 'pass')?.message;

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
export function RunActivity({ runId, live, thinking, running, nested }: { runId: string; live?: ActStep[]; thinking?: string; running?: boolean; nested?: Nested }) {
  const tools = useQuery<any[]>('tools').data ?? [];
  const full = useQuery<any>(running ? null : 'run', { id: runId, done: running ? 0 : 1 }).data;
  const [open, setOpen] = useState<boolean | null>(null);
  const steps: ActStep[] = useMemo(() => (full?.steps ?? live ?? []).filter((s: ActStep) => !s.depth), [full, live]);
  const list = useMemo(() => items(steps, running ? thinking : undefined), [steps, running, thinking]);
  const kindOf = (s: ActStep) => s.kind === 'subagent' ? 'agent' : tools.find((t) => t.name === nameOf(s))?.kind ?? BUILTIN_KIND[nameOf(s)] ?? 'builtin';
  const agentOf = (s: ActStep) => tools.find((t) => t.name === nameOf(s))?.target?.agent as string | undefined;
  const calls = list.filter((i): i is Extract<Item, { type: 'tool' }> => i.type === 'tool');
  if (!running && !list.length) return null;
  if (full?.parent_run_id) return null;   // a subagent's run shows nested under its caller's step, not on its own
  // a finished run's subagents, by the step that started them (their steps are loaded when that row opens)
  const childOf: Record<string, string> = Object.fromEntries((full?.children ?? []).filter((c: any) => c.parent_step_id).map((c: any) => [c.parent_step_id, c.run_id]));

  const isOpen = open ?? !!running;
  // failures the agent recovered from (or is recovering from) are told quietly; only a run that didn't succeed is red
  const tones = failureTones(steps, { running, status: full?.status });
  const bad = calls.filter((c) => ['failed', 'blocked'].includes(c.step.status));
  const alarming = bad.some((c) => tones[c.step.step_id] === 'bad');
  // plain words, not tool names: "Reading the PRD…" while it works, "Read files and ran Python" when it's done
  const words = (x: ActStep) => describe(nameOf(x), x.args, kindOf(x), tools.find((t) => t.name === nameOf(x)), agentOf(x));
  const last = steps[steps.length - 1];
  const title = running
    ? (thinking?.trim() && (!last || ['committed', 'failed', 'blocked'].includes(last.status)) ? 'Thinking'
      : last && !['committed', 'failed', 'blocked'].includes(last.status) && nameOf(last) && !HIDDEN.has(nameOf(last)) ? words(last).doing : 'Working')
    : summarize(calls.map((c) => words(c.step).gist)) || 'Thought it through';
  const n = calls.reduce((a, c) => a + c.count, 0);
  const meta = running ? '' : [n ? `${n} call${n === 1 ? '' : 's'}` : '', full?.started_at ? dur(full.started_at, full.ended_at) : ''].filter(Boolean).join(' · ');
  const kinds = [...new Set(calls.map((c) => kindOf(c.step)))].slice(0, 4);

  return <div className={`activity ${isOpen ? 'open' : ''} ${running ? 'running' : ''}`}>
    <button className="act-head" onClick={() => setOpen(!isOpen)}>
      {running ? <span className="act-spark"><LoaderCircle size={14} className="spin" /></span>
        : <span className="act-kinds">{kinds.length ? kinds.map((k) => <span key={k} className={`act-k ${k}`}><KindIcon kind={k} size={11} /></span>) : <span className="act-k"><Brain size={11} /></span>}</span>}
      <span className={`act-title ${running ? 'shimmer' : ''}`}>{title}{running ? '…' : ''}</span>
      {/* calls that failed or were refused: alarming only if the run didn't succeed. Most are recoveries (Python
          raised and the agent fixed its code, a site refused a fetch and another source was used): while the run
          works nothing is counted, and a run that succeeded says it quietly */}
      {bad.length > 0 && !running && <span className={`act-bad ${alarming ? '' : 'recovered'}`}
        title={alarming ? undefined : 'Some calls didn\'t work at first; the agent fixed or worked around them'}><CircleAlert size={12} />{alarming
          ? [['failed', 'failed'], ['blocked', 'blocked']].map(([st, w]) => { const k = bad.filter((b) => b.step.status === st && tones[b.step.step_id] === 'bad').reduce((a, b) => a + b.count, 0); return k ? `${k} ${w}` : ''; }).filter(Boolean).join(' · ')
          : `${bad.reduce((a, b) => a + b.count, 0)} retried`}</span>}
      {meta && <span className="act-meta">{meta}</span>}
      {isOpen ? <ChevronDown size={14} className="act-chev" /> : <ChevronRight size={14} className="act-chev" />}
    </button>
    {isOpen && <div className="act-body">
      {list.map((it) => it.type === 'tool'
        ? <ToolRow key={it.key} s={it.step} count={it.count} kind={kindOf(it.step)} agent={agentOf(it.step)} nested={nested} childRun={childOf[it.step.step_id]} tools={tools} tone={tones[it.step.step_id]} />
        : <ThoughtRow key={it.key} text={it.text} plan={it.type === 'plan'} streaming={it.type === 'thought' && it.streaming} />)}
      {running && !list.length && <div className="ai"><span className="ai-icon"><LoaderCircle size={13} className="spin" /></span><div className="ai-main"><div className="ai-head static muted">Starting…</div></div></div>}
      {!running && <a className="act-run" href={href(`runs/${runId}`)}>Open the full run<ExternalLink size={12} /></a>}
    </div>}
  </div>;
}


function ThoughtRow({ text, plan, streaming }: { text: string; plan?: boolean; streaming?: boolean }) {
  const [more, setMore] = useState(false);
  const long = text.length > 280 || text.split('\n').length > 4;
  // a short line between calls is the agent saying what it's doing: shown as a plain line, like a narrator
  if (!plan && !long) return <div className={`narration ${streaming ? 'live' : ''}`}><Markdown className={`md ${streaming ? 'cursor' : ''}`} text={text} /></div>;
  return <div className="ai thought-row">
    <span className="ai-icon">{plan ? <ListChecks size={13} /> : <Brain size={13} />}</span>
    <div className="ai-main">
      <div className="ai-head static"><span className="ai-verb">{plan ? 'Planned' : streaming ? 'Thinking' : 'Thought'}</span></div>
      <div className={`ai-thought ${long && !more && !streaming ? 'clamp' : ''}`}><Markdown className={`md ${streaming ? 'cursor' : ''}`} text={text} /></div>
      {long && !streaming && <button className="link-btn small" onClick={() => setMore(!more)}>{more ? 'Show less' : 'Show more'}</button>}
    </div>
  </div>;
}

function ToolRow({ s, count, kind, agent, nested, childRun, tools, tone = 'bad' }: { s: ActStep; count: number; kind: string; agent?: string; nested?: Nested; childRun?: string; tools?: any[]; tone?: FailureTone }) {
  const [open, setOpen] = useState(false);
  const words = describe(nameOf(s), s.args, kind, tools?.find((t) => t.name === nameOf(s)), agent);
  const sub = kind === 'agent' ? (nested?.[s.step_id] ?? []) : [];
  const working = s.status === 'running';
  const pending = !['committed', 'failed', 'blocked', 'awaiting_approval', 'cancelled', 'compensated'].includes(s.status);
  const err = errText(s);
  const quiet = (s.status === 'failed' || s.status === 'blocked') && tone !== 'bad';
  // a repeat handed the earlier result (not an error: nothing went wrong, and nothing ran twice)
  const reused = s.status === 'committed' && (s.policy_result ?? []).some((p: any) => p.outcome === 'reuse');
  const policies = (s.policy_result ?? []).filter((p: any) => p.outcome && p.outcome !== 'pass');
  // how long it took, when that's worth saying (a second or more); the details have the rest
  const took = s.latency_ms ?? (s.started_at && s.ended_at ? new Date(s.ended_at).getTime() - new Date(s.started_at).getTime() : null);
  const time = took != null && took >= 1000 ? `${(took / 1000).toFixed(took < 10000 ? 1 : 0)} s` : '';
  return <div className={`ai tool-row ${s.status} ${quiet ? 'quiet' : ''}`}>
    <span className={`ai-icon ${kind}`}>{kind === 'agent' && agent ? <AgentAvatar name={agent} size={20} /> : pending ? <LoaderCircle size={13} className="spin" /> : <KindIcon kind={kind} size={13} />}</span>
    <div className="ai-main">
      <button className="ai-head" onClick={() => setOpen(!open)}>
        <span className="ai-what">{pending ? words.doing : words.done}</span>
        {count > 1 && <span className="ai-count">×{count}</span>}
        {s.status === 'failed' && (tone === 'bad' ? <span className="ai-st bad">failed</span> : tone === 'recovered' ? <span className="ai-st quiet">retried</span> : null)}
        {s.status === 'blocked' && <span className={`ai-st ${tone === 'bad' ? 'bad' : 'quiet'}`}><ShieldAlert size={11} />blocked</span>}
        {s.status === 'awaiting_approval' && <span className="ai-st warn"><Hand size={11} />needs approval</span>}
        {time && <span className="ai-time">{time}</span>}
        {open ? <ChevronDown size={13} className="act-chev" /> : <ChevronRight size={13} className="act-chev" />}
      </button>
      {/* the error itself only when it matters; a recovered one is in the details */}
      {err && !open && (reused ? <div className="ai-err reused">Same result as before, not run again</div>
        : quiet ? (tone !== 'recovered' && <div className="ai-err reused">{tone === 'retrying' ? 'Didn\'t work, trying another way' : 'Didn\'t work, worked around it'}</div>)
        : <div className="ai-err">{err}</div>)}
      {/* a subagent at work: its steps as they happen, so a long wait shows what it is doing */}
      {kind === 'agent' && working && !open && <SubSteps live={sub} tools={tools ?? []} nested={nested} working />}
      {open && <div className="ai-detail">
        <div className="row small muted">Tool <code>{nameOf(s)}</code></div>
        {s.args !== undefined && <div><div className="ai-label">Input</div><Value v={s.args ?? {}} tool={nameOf(s)} /></div>}
        {s.result !== undefined && s.result !== null && <div><div className="ai-label">Output</div><Value v={s.result} tool={nameOf(s)} /></div>}
        {err && <div><div className="ai-label">{s.status === 'blocked' ? 'Why it was blocked' : reused ? 'Not run again' : tone === 'recovered' ? 'What went wrong (fixed on a later try)' : 'Error'}</div><div className={`ai-err ${reused || quiet ? 'reused' : ''}`}>{err}</div></div>}
        {policies.length > 0 && <div><div className="ai-label">Policy decisions</div>{policies.map((p: any, i: number) => <div key={i} className="row small"><ShieldAlert size={12} /><code>{p.policy}</code><span className="muted">{p.outcome}</span></div>)}</div>}
        {kind === 'skill' && s.args?.name && <div className="row small muted"><BookOpen size={12} />skill {String(s.args.name)}</div>}
        {kind === 'agent' && (sub.length > 0 || childRun) && <div><div className="ai-label">What {agent ?? nameOf(s)} did</div>
          {childRun && !working ? <ChildRunSteps runId={childRun} tools={tools ?? []} /> : <SubSteps live={sub} tools={tools ?? []} nested={nested} working={working} />}</div>}
      </div>}
    </div>
  </div>;
}

/** A subagent's own steps, compact: reasoning, calls (nested further for its own subagents) and failures. */
function SubSteps({ live, tools, working, nested }: { live: ActStep[]; tools: any[]; working?: boolean; nested?: Nested }) {
  const list = items(live);
  const tones = failureTones(live, { running: working, status: working ? undefined : 'succeeded' });
  const kindOf = (x: ActStep) => x.kind === 'subagent' ? 'agent' : tools.find((t) => t.name === nameOf(x))?.kind ?? BUILTIN_KIND[nameOf(x)] ?? 'builtin';
  const agentOf = (x: ActStep) => tools.find((t) => t.name === nameOf(x))?.target?.agent as string | undefined;
  return <div className="sub-steps">
    {list.map((it) => it.type === 'tool'
      ? <ToolRow key={it.key} s={it.step} count={it.count} kind={kindOf(it.step)} agent={agentOf(it.step)} nested={nested} tools={tools} tone={tones[it.step.step_id]} />
      : <ThoughtRow key={it.key} text={it.text} plan={it.type === 'plan'} />)}
    {working && <div className="sub-wait"><LoaderCircle size={12} className="spin" />{list.length ? 'still working…' : 'starting…'}</div>}
  </div>;
}

/** A finished subagent's steps, loaded from its run. */
function ChildRunSteps({ runId, tools }: { runId: string; tools: any[] }) {
  const r = useQuery<any>('run', { id: runId }).data;
  if (!r) return <div className="sub-wait"><LoaderCircle size={12} className="spin" />loading…</div>;
  const childOf: Record<string, string> = Object.fromEntries((r.children ?? []).filter((c: any) => c.parent_step_id).map((c: any) => [c.parent_step_id, c.run_id]));
  const list = items((r.steps ?? []) as ActStep[]);
  const tones = failureTones((r.steps ?? []) as ActStep[], { status: r.status });
  const kindOf = (x: ActStep) => x.kind === 'subagent' ? 'agent' : tools.find((t) => t.name === nameOf(x))?.kind ?? BUILTIN_KIND[nameOf(x)] ?? 'builtin';
  const agentOf = (x: ActStep) => tools.find((t) => t.name === nameOf(x))?.target?.agent as string | undefined;
  return <div className="sub-steps">
    {list.map((it) => it.type === 'tool'
      ? <ToolRow key={it.key} s={it.step} count={it.count} kind={kindOf(it.step)} agent={agentOf(it.step)} childRun={childOf[it.step.step_id]} tools={tools} tone={tones[it.step.step_id]} />
      : <ThoughtRow key={it.key} text={it.text} plan={it.type === 'plan'} />)}
    {!list.length && <div className="sub-wait">No steps.</div>}
    <div className="sub-wait">{r.agent_name} {r.status === 'succeeded' ? 'finished' : `ended: ${r.status}${r.status_reason ? ` (${r.status_reason})` : ''}`}</div>
  </div>;
}

/** Surfaces a finished run made (define_surface), shown in the conversation where they were asked for. */
export function RunSurfaces({ runId }: { runId: string }) {
  const full = useQuery<any>(runId ? 'run' : null, { id: runId, done: 1 }).data;
  const made = (full?.steps ?? []).filter((s: any) => !s.depth && s.tool_name === 'define_surface' && s.status === 'committed' && s.result?.name);
  // the last version made of each, once
  const last = new Map<string, any>();
  for (const s of made) last.set(s.result.name, s.result);
  if (!last.size) return null;
  return <>{[...last.values()].map((r) => <div key={r.name}>
    <SurfaceView name={r.name} version={r.status === 'draft' ? r.version : undefined} compact />
    <div className="small muted" style={{ margin: '-2px 0 8px' }}>
      {r.status === 'draft' ? 'A new draft of a pinned surface: ' : ''}<a href={`#/apps/${r.name}${r.status === 'draft' ? `/${r.version}` : ''}`}>open in Apps</a>{r.status !== 'draft' ? ' to pin it' : ' to use it'}
    </div>
  </div>)}</>;
}
