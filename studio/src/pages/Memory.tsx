import { useEffect, useState } from 'react';
import { Brain, GitBranch, Search, Sparkles } from 'lucide-react';
import { api } from '../api';
import { nativeSql } from '@lib/native-sql';
import { Badge, Btn, CodeBlock, Code, Drawer, Empty, ErrorBox, Field, Json, LineChart, Modal, PageHead, Spinner, Status, Tabs, ago, go, href, money, pct, short, useAction, useInfo, useQuery } from '../ui';

export function Memory({ scope: scopeIn }: { scope?: string }) {
  const scopes = useQuery<any[]>('memory_scopes');
  const [creating, setCreating] = useState(false);
  const scope = scopeIn ?? scopes.data?.[0]?.name;
  useEffect(() => { if (!scopeIn && scope) history.replaceState(null, '', `#/memory/${encodeURIComponent(scope)}`); }, [scope, scopeIn]);
  return <div className="page wide">
    <PageHead title="Memory" sub="What agents have learned from finished runs: plans that worked, where they branched, and facts they saw. Each agent with a memory scope reuses what fits the next request."
      actions={<Btn onClick={() => setCreating(true)}>New scope</Btn>} />
    <ErrorBox error={scopes.error} />
    {scopes.loading && !scopes.data ? <Spinner /> : !scopes.data?.length ? <Empty title="No memory yet">Give an agent a memory scope (in its settings) and run it live; each finished run teaches memory.</Empty> : <>
      <SearchStatus />
      <div className="row wrap mb">{scopes.data.map((s) => <a key={s.name} href={href(`memory/${s.name}`)}><span className={`badge ${s.name === scope ? 'info' : ''}`} style={{ padding: '4px 10px', fontSize: 13 }}><Brain size={13} />{s.name}<span className="muted">· {s.plans} plans</span></span></a>)}</div>
      {scope && <Scope key={scope} name={scope} meta={scopes.data.find((s) => s.name === scope)} onChanged={() => void scopes.reload()} />}
    </>}
    {creating && <ScopeDialog onClose={() => setCreating(false)} onDone={(n) => { setCreating(false); void scopes.reload(); go(`memory/${n}`); }} />}
  </div>;
}

function Scope({ name, meta, onChanged }: { name: string; meta: any; onChanged: () => void }) {
  const stats = useQuery<any>('memory_stats', { scope: name }, { poll: 15000 });
  const [editing, setEditing] = useState(false);
  const extractor = meta?.options?.extractor_model as string | undefined;
  const series = useQuery<any[]>('memory_series', { scope: name, batch: 5 });
  const [tab, setTab] = useState<'plans' | 'branches' | 'match' | 'facts' | 'jobs' | 'log'>('plans');
  const s = stats.data ?? {};
  const bySource = s.runs_by_plan_source ?? {};
  return <div>
    <div className="row mb small">
      <span className="muted">Plan wording:</span>
      {extractor ? <Badge kind="good">written by {extractor}</Badge> : <Badge>template only (no extractor model)</Badge>}
      {meta?.options?.facts && <Badge kind="info">facts on</Badge>}
      {meta?.pending_jobs > 0 && <span className="muted">{meta.pending_jobs} extraction job{meta.pending_jobs === 1 ? '' : 's'} waiting for an idle executor</span>}
      <span className="grow" /><Btn sm onClick={() => setEditing(true)}>Scope settings</Btn>
    </div>
    {!extractor && meta?.plans > 0 && <div className="info-box mb">Plans in this scope have template wording only. Set an extractor model in <a href="#" onClick={(e) => { e.preventDefault(); setEditing(true); }}>scope settings</a> and a cheap model will write a readable title and steps for each plan, in the background.</div>}
    {extractor && meta?.template_plans > 0 && <QueueExtraction scope={name} n={meta.template_plans} onDone={onChanged} />}
    {editing && <ScopeDialog init={{ name, options: meta?.options ?? {} }} onClose={() => setEditing(false)} onDone={() => { setEditing(false); onChanged(); }} />}
    <div className="grid g4 mb">
      <div className="stat"><div className="label">Runs that used memory</div><div className="value">{s.runs ?? '—'}</div><div className="note">agents: {(meta?.agents ?? []).join(', ') || 'none'}</div></div>
      <div className="stat"><div className="label">Reuse rate</div><div className="value">{pct(s.reuse_rate)}</div><div className="note">runs that started from a remembered plan</div></div>
      <div className="stat"><div className="label">Plans</div><div className="value">{s.plans ?? 0}</div><div className="note">{s.plans_by_status ? Object.entries<any>(s.plans_by_status).map(([k, v]) => `${v} ${k}`).join(', ') : ''}</div></div>
      <div className="stat"><div className="label">Cost per successful run</div><div className="value">{money(s.cost_per_success)}</div>
        <div className="note">runs by plan source: {Object.entries<any>(bySource).map(([k, v]) => `${k} ${v}`).join(' · ')}</div></div>
    </div>
    {(series.data?.length ?? 0) > 1 && <div className="card mb"><div className="card-head"><h3>Reuse rate per batch of 5 runs</h3><span className="right muted small">is it learning?</span></div>
      <LineChart data={series.data!.map((r: any) => ({ ...r, label: `#${r.batch_no}`, reuse_rate: Number(r.reuse_rate) }))} x="label" y="reuse_rate" max={1} fmt={(v) => `${Math.round(v * 100)}%`} /></div>}
    <Tabs value={tab} onChange={setTab} tabs={[{ value: 'plans', label: 'Plans' }, { value: 'branches', label: 'Branches' }, { value: 'match', label: 'Try a request' },
      { value: 'facts', label: `Facts${meta?.facts ? ` (${meta.facts})` : ''}` }, { value: 'jobs', label: 'Extraction' }, { value: 'log', label: 'Lookups' }]} />
    {tab === 'plans' && <Plans scope={name} />}
    {tab === 'branches' && <Branches scope={name} />}
    {tab === 'match' && <Match scope={name} />}
    {tab === 'facts' && <Facts scope={name} />}
    {tab === 'jobs' && <Jobs scope={name} />}
    {tab === 'log' && <Lookups scope={name} />}
  </div>;
}

function QueueExtraction({ scope, n, onDone }: { scope: string; n: number; onDone: () => void }) {
  const info = useInfo();
  const { busy, run } = useAction();
  const go2 = async () => { const r = await run(() => api.a('queue_extraction', { scope })); if (r) { onDone(); } };
  return <div className="info-box mb row">
    <span className="grow">{n} plan{n === 1 ? ' has' : 's have'} template wording only (learned before the extractor was set, or the job failed).
      {!info?.executor && ' Jobs run in an executor when it is idle, or with agentsql memory extract.'}</span>
    <Btn sm kind="primary" disabled={busy} onClick={() => void go2()}>Write wording for {n === 1 ? 'it' : `all ${n}`}</Btn>
  </div>;
}

function Plans({ scope }: { scope: string }) {
  const plans = useQuery<any[]>('memory_plans', { scope });
  const [open, setOpen] = useState<string>();
  return <div className="card flush">{plans.loading && !plans.data ? <Spinner /> : !plans.data?.length ? <Empty title="No plans yet">Plans appear after live runs that used at least one tool.</Empty> :
    <div className="table-wrap"><table className="t"><thead><tr><th>Plan</th><th>Status</th><th className="num">Uses</th><th className="num">Success</th><th className="num">Score</th><th className="num">Avg cost</th><th>Last used</th></tr></thead><tbody>
      {plans.data.map((p) => <tr key={p.plan_id} className="click" onClick={() => setOpen(p.plan_id)}>
        <td><div>{p.title ?? p.goal_text}</div>{p.title && <div className="muted small ellipsis" style={{ maxWidth: 520 }}>{p.goal_text}</div>}</td><td><Status s={p.status} /></td>
        <td className="num">{p.uses}</td><td className="num">{p.successes}</td><td className="num">{p.score}</td><td className="num">{money(p.avg_cost_usd)}</td><td className="muted">{ago(p.last_used_at ?? p.created_at)}</td></tr>)}
    </tbody></table></div>}
    {open && <PlanDrawer id={open} onClose={() => setOpen(undefined)} onChanged={() => void plans.reload()} />}
  </div>;
}

function PlanDrawer({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const { data: p, reload } = useQuery<any>('memory_plan', { id });
  const [skill, setSkill] = useState(false);
  const { busy, run } = useAction();
  const act = (a: string, ok: string) => void run(() => api.a(a, { plan_id: id }), ok).then(() => { void reload(); onChanged(); });
  return <Drawer title={p?.title ?? 'Plan'} onClose={onClose} actions={p && <div className="row">
    {p.status !== 'active' && <Btn sm disabled={busy} onClick={() => act('promote_plan', 'Plan is active')}>Make active</Btn>}
    {p.status !== 'retired' && <Btn sm kind="danger" disabled={busy} onClick={() => act('retire_plan', 'Plan retired')}>Retire</Btn>}
    <Btn sm icon={<Sparkles size={13} />} onClick={() => setSkill(true)}>Draft a skill</Btn></div>}>
    {!p ? <Spinner /> : <div className="stack">
      <div className="row wrap"><Status s={p.status} /><Badge>{p.uses} uses</Badge><Badge>score {Number(p.score).toFixed(2)}</Badge>{p.extracted_by && <Badge kind="info">wording by {p.extracted_by}</Badge>}</div>
      <div><h3>Goal</h3><div className="mono small">{p.goal}</div></div>
      {p.goal_gherkin && p.goal_gherkin !== p.gherkin && <div><h3>All paths for this goal</h3><CodeBlock code={p.goal_gherkin} lang="gherkin" wrap /></div>}
      <div><h3>Gherkin</h3><CodeBlock code={p.gherkin} lang="gherkin" wrap /></div>
      <div><h3>Steps and where arguments came from</h3><Json v={p.plan} max={8000} /></div>
      {p.provenance?.length > 0 && <div><h3>Learned from</h3>{p.provenance.map((r: any) => <a key={r.run_id} className="row small" href={href(`runs/${r.run_id}`)} style={{ marginBottom: 4 }}>
        <span className="mono">{short(r.run_id)}</span>{r.success ? <Badge kind="good">ok</Badge> : <Badge kind="bad">failed</Badge>}<span className="muted">{money(r.cost_usd)} · {r.steps} steps</span></a>)}</div>}
    </div>}
    {skill && <DraftSkill planId={id} onClose={() => setSkill(false)} />}
  </Drawer>;
}

function DraftSkill({ planId, onClose }: { planId: string; onClose: () => void }) {
  const [name, setName] = useState('learned-procedure');
  const { busy, run } = useAction();
  const save = async () => { const r = await run(() => api.a('draft_skill_from_plan', { plan_id: planId, skill_name: name }), 'Draft skill created'); if (r) { onClose(); go(`skills/${name}`); } };
  return <Modal title="Draft a skill from this plan" onClose={onClose} foot={<><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" disabled={busy} onClick={() => void save()}>Create draft</Btn></>}>
    <p className="muted small">The plan becomes a skill in draft: review its instructions, then publish it so agents can load it, or export it as a SKILL.md folder.</p>
    <Field label="Skill name"><input className="input mono" value={name} onChange={(e) => setName(e.target.value)} /></Field>
  </Modal>;
}

function Branches({ scope }: { scope: string }) {
  const g = useQuery<any[]>('memory_graphs', { scope });
  if (g.loading && !g.data) return <Spinner />;
  if (!g.data?.length) return <Empty title="No goals yet" />;
  return <div className="stack">{g.data.map((x) => <div key={x.goal_hash} className="card">
    <div className="card-head"><GitBranch size={16} /><h3 style={{ margin: 0 }}>{x.goal_text}</h3><div className="right">{x.paths > 1 ? <Badge kind="info">{x.paths} paths</Badge> : <Badge>1 path</Badge>}<span className="muted small">{ago(x.updated_at)}</span></div></div>
    <CodeBlock code={x.gherkin} lang="gherkin" wrap /></div>)}</div>;
}

function Match({ scope }: { scope: string }) {
  const [goal, setGoal] = useState('');
  const [mode, setMode] = useState('auto');
  const [res, setRes] = useState<any[]>();
  const { busy, run } = useAction();
  const go2 = async () => setRes(await run(() => api.q('memory_match', { goal, scope, mode })) ?? []);
  return <div className="card">
    <p className="muted small" style={{ marginTop: 0 }}>Type a request to see what an agent would be handed from memory before it starts.</p>
    <div className="row mb"><input className="input" value={goal} placeholder="search-api is throwing errors" onChange={(e) => setGoal(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void go2()} />
      <select className="select" style={{ width: 200 }} value={mode} onChange={(e) => setMode(e.target.value)}>{['auto', 'identical', 'closest', 'structural', 'identical_then_closest'].map((m) => <option key={m}>{m}</option>)}</select>
      <Btn kind="primary" icon={<Search size={15} />} disabled={busy || !goal.trim()} onClick={() => void go2()}>Look up</Btn></div>
    {res && (!res.length ? <div className="info-box">Nothing would be handed over: the agent plans from scratch.</div> : res.map((m) => <div key={m.plan_id} className="card">
      <div className="row mb"><Badge kind="info">{m.match_kind}</Badge><span className="muted small">similarity {m.similarity} · score {Number(m.score).toFixed(2)} · {m.uses} uses</span></div>
      <CodeBlock code={m.gherkin} lang="gherkin" wrap /></div>))}
    <div className="mt"><Code sql={`SELECT plan_id, match_kind, similarity, score, gherkin\nFROM memory.match_plan('${goal.replace(/'/g, "''") || '…'}', '${scope}', '${mode}');`} /></div>
  </div>;
}

function Facts({ scope }: { scope: string }) {
  const [subject, setSubject] = useState('');
  const [history, setHistory] = useState(false);
  const f = useQuery<any[]>('memory_facts', { scope, subject, history: history ? 'true' : undefined });
  const { run } = useAction();
  const share = async (id: string) => { if (await run(() => api.a('share_fact', { fact_id: id }), 'Shared with everyone who uses this memory')) void f.reload(); };
  return <div>
    <div className="row mb"><input className="input" style={{ maxWidth: 320 }} placeholder="Subject, e.g. service=auth-api" value={subject} onChange={(e) => setSubject(e.target.value)} />
      <label className="check"><input type="checkbox" checked={history} onChange={(e) => setHistory(e.target.checked)} />Include superseded values</label></div>
    <Outdated scope={scope} />
    <div className="card flush">{!f.data?.length ? <Empty title="No facts">Turn on facts for this scope (option facts: true) to remember what read tools returned.</Empty> :
      <table className="t"><thead><tr><th>Subject</th><th>Predicate</th><th>Value</th><th>Who sees it</th><th>From</th><th>Since</th></tr></thead><tbody>
        {f.data.map((x) => <tr key={x.fact_id}><td className="mono small">{x.subject}</td><td className="mono small">{x.predicate}</td><td className="mono small">{JSON.stringify(x.object)}</td>
          <td>{x.personal ? <span className="row" style={{ gap: 6 }}><Badge kind="info">{x.seen_by === 'you' ? 'Yours' : x.seen_by}</Badge>
              {!x.valid_to && x.subject !== 'me' && <Btn sm onClick={() => void share(x.fact_id)}>Share</Btn>}</span> : <span className="muted small">Everyone</span>}</td>
          <td>{x.source_run_id && <a href={href(`runs/${x.source_run_id}`)}>{short(x.source_run_id)}</a>}</td><td className="muted">{ago(x.valid_from)}{x.valid_to && ' (superseded)'}</td></tr>)}</tbody></table>}</div>
  </div>;
}

/** Facts and files worked out from something that has changed: check them, then say they still hold or correct them. */
function Outdated({ scope }: { scope: string }) {
  const o = useQuery<{ kind: string; id: string; what: string; because: string; since: string; node_id?: string }[]>('memory_outdated', { scope });
  const { busy, run } = useAction();
  const confirm = async (kind: string, id: string) => { if (await run(() => api.a('confirm_memory', { kind, id }), 'Kept as it is')) void o.reload(); };
  if (o.error || !o.data?.length) return <ErrorBox error={o.error} />;
  return <div className="card flush mb scroll-x"><table className="t"><thead><tr><th>May be out of date</th><th>What changed</th><th>When</th><th /></tr></thead><tbody>
    {o.data.map((x) => <tr key={x.id}><td>{x.node_id ? <a href={href(`graph/${x.node_id}`)}>{x.what}</a> : x.what}</td><td className="small">{x.because}</td><td className="muted small" style={{ whiteSpace: 'nowrap' }}>{ago(x.since)}</td>
      <td className="num"><Btn sm disabled={busy} onClick={() => void confirm(x.kind, x.id)}>Still right</Btn></td></tr>)}</tbody></table></div>;
}

function Jobs({ scope }: { scope: string }) {
  const j = useQuery<any[]>('memory_jobs', { scope });
  return <div className="card flush">{!j.data?.length ? <Empty title="No extraction jobs">With an extractor model on the scope, a cheap model writes readable wording for each new plan in the background.</Empty> :
    <table className="t"><thead><tr><th>When</th><th>Status</th><th>Model</th><th>Run</th><th className="num">Cost</th><th>Error</th></tr></thead><tbody>
      {j.data.map((x) => <tr key={x.job_id}><td className="muted">{ago(x.created_at)}</td><td><Status s={x.status} /></td><td>{x.model}</td><td><a href={href(`runs/${x.run_id}`)}>{short(x.run_id)}</a></td><td className="num">{money(x.cost_usd, 5)}</td><td className="muted small">{x.error}</td></tr>)}</tbody></table>}</div>;
}

function Lookups({ scope }: { scope: string }) {
  const l = useQuery<any[]>('memory_matches', { scope });
  return <div className="card flush">{!l.data?.length ? <Empty title="No lookups yet" /> :
    <table className="t"><thead><tr><th>When</th><th>Request</th><th>Mode</th><th>Result</th><th>Run</th></tr></thead><tbody>
      {l.data.map((x) => <tr key={x.match_id}><td className="muted">{ago(x.created_at)}</td><td className="ellipsis" style={{ maxWidth: 460 }}>{x.goal}</td><td>{x.mode}</td>
        <td>{x.match_kind ? <Badge kind="info">{x.match_kind}</Badge> : <span className="muted">nothing</span>}</td><td>{x.run_id && <a href={href(`runs/${x.run_id}`)}>{short(x.run_id)}</a>}</td></tr>)}</tbody></table>}</div>;
}

function ScopeDialog({ init, onClose, onDone }: { init?: { name: string; options: Record<string, any> }; onClose: () => void; onDone: (name: string) => void }) {
  const models = useQuery<any[]>('models').data ?? [];
  const o0 = init?.options ?? {};
  const [name, setName] = useState(init?.name ?? '');
  const [extractor, setExtractor] = useState<string>(o0.extractor_model ?? '');
  const [facts, setFacts] = useState(!!o0.facts);
  const [decay, setDecay] = useState(String(o0.decay_days ?? 90));
  // keep options this dialog doesn't show (thresholds, allow_pii, ...)
  const { extractor_model: _e, facts: _f, decay_days: _d, ...rest } = o0;
  const options = { ...rest, ...(extractor ? { extractor_model: extractor } : {}), ...(facts ? { facts: true } : {}), ...(decay && decay !== '90' ? { decay_days: Number(decay) } : {}) };
  const { busy, run } = useAction();
  const save = async () => { if (await run(() => api.a('create_scope', { name, options }), init ? 'Scope settings saved' : 'Scope created')) onDone(name); };
  return <Modal title={init ? `Settings for ${init.name}` : 'New memory scope'} onClose={onClose} foot={<><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" disabled={busy || !name} onClick={() => void save()}>{init ? 'Save' : 'Create'}</Btn></>}>
    {!init && <Field label="Name"><input className="input mono" value={name} onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_'))} placeholder="oncall_memory" /></Field>}
    <Field label="Extractor model" hint="optional: a cheap model writes readable wording for each plan"><select className="select" value={extractor} onChange={(e) => setExtractor(e.target.value)}><option value="">None (template wording)</option>{models.map((m) => <option key={m.name}>{m.name}</option>)}</select></Field>
    <label className="check"><input type="checkbox" checked={facts} onChange={(e) => setFacts(e.target.checked)} /><span>Remember facts<div className="h">What read tools returned, as subject–predicate–value; newer values supersede older ones.</div></span></label>
    <Field label="Evidence half-life" hint="days; older runs count less"><input className="input" value={decay} onChange={(e) => setDecay(e.target.value)} /></Field>
    <Code sql={nativeSql.memoryScope(name || '…', options)} />
  </Modal>;
}

/** Whether memory search matches by meaning: the embedding model with vectors here, and pgvector. */
function SearchStatus() {
  const { data } = useQuery<{ pgvector: boolean; models: { model: string; kind: string; items: number; dims: number }[] }>('memory_embeddings', {}, { poll: 30000 });
  if (!data) return null;
  const by = new Map<string, Record<string, number>>();
  for (const r of data.models) by.set(r.model, { ...(by.get(r.model) ?? {}), [r.kind]: r.items });
  return <div className="info-box mb small">
    {by.size === 0
      ? <>Search matches <b>words</b>: no embedding model has run here yet. Executors embed memory in the background (<code>--embedder</code>, local by default).</>
      : <>Search matches <b>meaning and words</b>. {[...by].map(([m, k]) => <span key={m} className="mono">{m} ({Object.entries(k).map(([kind, n]) => `${n} ${kind}${n === 1 ? '' : 's'}`).join(', ')}) </span>)}
        · {data.pgvector ? 'compared by pgvector' : 'compared in plain SQL (install pgvector for speed)'}</>}
  </div>;
}
