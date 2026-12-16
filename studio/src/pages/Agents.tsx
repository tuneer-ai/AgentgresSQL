import { useEffect, useMemo, useState } from 'react';
import { Download, MessageSquare, Pencil, Play, Plus, Sparkles } from 'lucide-react';
import { api } from '../api';
import { nativeSql } from '@lib/native-sql';
import { Badge, Btn, InlineSql, Markdown, Check2, Code, Empty, ErrorBox, Field, FieldsEditor, Json, KindBox, KIND_LABEL, Modal, PageHead, Spinner, Status, Tabs, ago, emptyField, fromSchema, go, href, money, pct, toSchema, useAction, useQuery, type FieldRow, AgentAvatar } from '../ui';
import { RunsTable } from './Runs';
import { ExportDialog } from './Transfer';

export function Agents() {
  const { data, loading, error } = useQuery<any[]>('agents');
  const [exporting, setExporting] = useState(false);
  return <div className="page wide">
    <PageHead title="Agents" sub="Every agent in this workspace. Each change makes a new version; runs keep the version they started with."
      actions={<><Btn icon={<Download size={15} />} disabled={!data?.length} onClick={() => setExporting(true)}>Export</Btn><Btn onClick={() => go('templates')}>Start from a template</Btn><Btn kind="primary" icon={<Plus size={15} />} onClick={() => go('agents/new')}>New agent</Btn></>} />
    {exporting && <ExportDialog onClose={() => setExporting(false)} />}
    <ErrorBox error={error} />
    {loading && !data ? <Spinner /> : !data?.length ? <Empty title="No agents yet"><div className="mt"><Btn kind="primary" onClick={() => go('agents/new')}>Create one</Btn></div></Empty> :
      <div className="grid g3">{data.map((a) => <div key={a.name} className="tile" onClick={() => go(`agents/${a.name}`)}>
        <div className="t-head"><AgentAvatar name={a.name} size={34} /><span className="ellipsis">{a.name}</span>{a.status !== 'active' && <Status s={a.status} />}<span className="muted small" style={{ marginLeft: 'auto', fontWeight: 400 }}>v{a.version}</span></div>
        <div className="t-desc">{a.instructions}</div>
        <div className="t-foot"><Badge>{a.model}</Badge><span>{a.tools?.length ?? 0} tools</span>{a.skills?.length ? <span>· {a.skills.length} skills</span> : null}
          {a.memory_scope && <Badge kind="info">memory</Badge>}<span style={{ marginLeft: 'auto' }}>{a.runs} runs{a.success_rate != null ? ` · ${pct(a.success_rate)} ok` : ''}</span></div>
      </div>)}</div>}
  </div>;
}

export function AgentDetail({ name }: { name: string }) {
  const [exporting, setExporting] = useState(false);
  const agents = useQuery<any[]>('agents');
  const a = agents.data?.find((x) => x.name === name);
  const tools = useQuery<any[]>('tools').data ?? [];
  const versions = useQuery<any[]>('agent_versions', { name });
  const policies = useQuery<any[]>('agent_policies', { name });
  const runs = useQuery<any[]>('runs', { agent: name, limit: 30 }, { poll: 10000 });
  const [tab, setTab] = useState<'overview' | 'runs' | 'policies' | 'versions' | 'sql'>('overview');
  const [runOpen, setRunOpen] = useState(false);
  const [budgetOpen, setBudgetOpen] = useState(false);
  const { busy, run } = useAction();
  if (agents.loading && !agents.data) return <Spinner />;
  if (!a) return <div className="page"><Empty title={`No agent called ${name}`} /></div>;
  const chat = async () => { const r = await run(() => api.a('start_thread', { agent: name })); if (r) go(`chat/${r.thread_id}`); };
  const myTools = tools.filter((t) => a.tools?.includes(t.name));
  const opts = a.options ?? {};
  const flags = ['todo', 'plan_first', 'self_check', 'review_on_error', 'plan_approval', 'ask_user', 'build_tools', 'write_skills', 'create_agents'].filter((k) => opts[k]);
  return <div className="page wide">
    {exporting && <ExportDialog agents={[name]} onClose={() => setExporting(false)} />}
    <PageHead title={<span className="row" style={{ gap: 12 }}><AgentAvatar name={a.name} size={32} />{a.name}<span className="muted" style={{ fontWeight: 400, fontSize: 15 }}>v{a.version}</span>{a.status !== 'active' && <Status s={a.status} />}</span>}
      sub={`${a.model} · ${a.runs} runs${a.success_rate != null ? ` · ${pct(a.success_rate)} succeeded` : ''}${a.avg_cost != null ? ` · ${money(a.avg_cost)} per successful run` : ''}`}
      actions={<><Btn icon={<Download size={15} />} onClick={() => setExporting(true)}>Export</Btn><Btn icon={<Pencil size={15} />} onClick={() => go(`agents/${name}/edit`)}>Edit</Btn>
        <Btn icon={<Play size={15} />} onClick={() => setRunOpen(true)}>Run</Btn><Btn kind="primary" icon={<MessageSquare size={15} />} disabled={busy} onClick={() => void chat()}>Chat</Btn></>} />
    <Tabs value={tab} onChange={setTab} tabs={[{ value: 'overview', label: 'Overview' }, { value: 'runs', label: `Runs (${runs.data?.length ?? 0})` }, { value: 'policies', label: `Policies (${policies.data?.length ?? 0})` },
      { value: 'versions', label: `Versions (${versions.data?.length ?? 0})` }, { value: 'sql', label: 'SQL' }]} />
    {tab === 'overview' && <div className="split">
      <div className="stack">
        <div className="card"><h3>Instructions</h3><Markdown className="instructions" text={a.instructions ?? ''} /></div>
        <div className="card"><div className="card-head"><h3>Tools</h3><div className="right"><Btn sm onClick={() => go('tools/new')}>New tool</Btn></div></div>
          {!myTools.length ? <div className="muted">No tools.</div> : <div className="grid g2">{myTools.map((t) => <a key={t.name} className="tile" style={{ minHeight: 0 }} href={href(`tools/${t.name}`)}>
            <div className="t-head" style={{ fontSize: 14 }}><KindBox kind={t.kind} size={15} /><span className="mono ellipsis">{t.name}</span>{t.side_effect === 'write' && <Badge kind="warn">write</Badge>}</div>
            <div className="t-desc">{t.description}</div></a>)}</div>}
          {(a.skills ?? []).length > 0 && <><h3 className="mt">Skills</h3><div className="row wrap">{a.skills.map((s: string) => <a key={s} href={href(`skills/${s}`)}><Badge kind="info"><Sparkles size={11} />{s}</Badge></a>)}</div></>}
        </div>
      </div>
      <div className="stack">
        <div className="card"><h3>Answer</h3>{a.output_schema ? <table className="t"><tbody>{Object.entries<any>(a.output_schema.properties ?? {}).map(([k, p]) => <tr key={k}>
          <td className="mono">{k}{(a.output_schema.required ?? []).includes(k) ? '' : '?'}</td><td className="muted">{p.type}</td><td className="muted small">{p.enum ? p.enum.join(' | ') : p.description}</td></tr>)}</tbody></table> : <div className="muted">Free form (<span className="mono">answer</span>)</div>}</div>
        <div className="card"><h3>Behaviour and limits</h3>
          <div className="row wrap mb">{flags.length ? flags.map((f) => <Badge key={f} kind="info">{f.replace(/_/g, ' ')}</Badge>) : <span className="muted small">Acts directly; no planning or review options.</span>}</div>
          <div className="kv"><span>Max steps</span><span>{a.max_steps}</span><span>Budget per run</span><span>{a.budget_usd ? money(a.budget_usd, 2) : 'none'} <button className="link-btn" style={{ marginLeft: 6 }} onClick={() => setBudgetOpen(true)}>Change</button></span><span>Timeout</span><span>{a.timeout}</span>
            <span>Subagents</span><span>depth {a.max_depth}, {a.max_fanout} per turn</span><span>Memory</span><span>{a.memory_scope ? <a href={href(`memory/${a.memory_scope}`)}>{a.memory_scope}</a> : 'off'} {a.memory_scope && <span className="muted">({a.memory_mode})</span>}</span>
            {opts.reviewer_model && <><span>Reviewer</span><span>{opts.reviewer_model}</span></>}{a.required_eval && <><span>Eval gate</span><span>{a.required_eval.eval} ≥ {a.required_eval.threshold}</span></>}</div>
        </div>
        <div className="card"><h3>Recent runs</h3><RunsTable rows={(runs.data ?? []).slice(0, 6)} compact /></div>
      </div>
    </div>}
    {tab === 'runs' && <div className="card flush"><RunsTable rows={runs.data ?? []} /></div>}
    {tab === 'policies' && <div className="card flush">{!policies.data?.length ? <Empty title="No policies apply to this agent" /> :
      <table className="t"><thead><tr><th>Policy</th><th>Applies to</th><th>When</th><th>Check</th><th>If false</th></tr></thead><tbody>
        {policies.data.map((p) => <tr key={p.name} className="click" onClick={() => go(`policies/${p.name}`)}><td>{p.name}</td><td className="muted">{p.target_kind}{p.target_name ? ` ${p.target_name}` : ''}</td>
          <td className="muted">{p.phase.replace(/_/g, ' ')}{p.phase_tool && p.phase_tool !== '*' ? ` ${p.phase_tool}` : ''}</td><td className="small"><InlineSql sql={p.check_sql ?? ''} /></td><td><Status s={p.on_fail} /></td></tr>)}</tbody></table>}</div>}
    {tab === 'versions' && <Versions name={name} rows={versions.data ?? []} reload={() => { void versions.reload(); void agents.reload(); }} />}
    {tab === 'sql' && <Code sql={nativeSql.agent({ name: a.name, model: a.model, instructions: a.instructions, tools: a.tools, output_schema: a.output_schema, ...opts })} />}
    {runOpen && <RunDialog agent={name} onClose={() => setRunOpen(false)} />}
    {budgetOpen && <BudgetDialog agent={name} current={a.budget_usd ? Number(a.budget_usd) : null} onClose={() => setBudgetOpen(false)} onSaved={() => { void agents.reload(); void versions.reload(); }} />}
  </div>;
}

function Versions({ name, rows, reload }: { name: string; rows: any[]; reload: () => void }) {
  const { busy, run } = useAction();
  return <div className="card flush"><table className="t"><thead><tr><th>Version</th><th>Model</th><th>Tools</th><th>Status</th><th>Created</th><th /></tr></thead><tbody>
    {rows.map((v) => <tr key={v.version}><td>v{v.version} {v.is_current && <Badge kind="info">current</Badge>}</td><td>{v.model}</td><td className="muted small">{(v.tools ?? []).join(', ')}</td><td><Status s={v.status} /></td><td className="muted">{ago(v.created_at)}</td>
      <td>{v.status === 'candidate' && <Btn sm disabled={busy} onClick={() => void run(() => api.a('activate_agent_version', { name, version: v.version }), `v${v.version} is active`).then(reload)}>Activate</Btn>}</td></tr>)}
  </tbody></table></div>;
}

function BudgetDialog({ agent, current, onClose, onSaved }: { agent: string; current: number | null; onClose: () => void; onSaved: () => void }) {
  const [value, setValue] = useState(current ? String(current) : '');
  const { busy, run } = useAction();
  const usd = value.trim() === '' ? null : Number(value);
  const valid = usd === null || (Number.isFinite(usd) && usd > 0);
  const save = async () => { if (await run(() => api.a('set_agent_budget', { name: agent, usd }), 'Budget saved')) { onSaved(); onClose(); } };
  return <Modal title={`Budget per run for ${agent}`} onClose={onClose} foot={<><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" disabled={busy || !valid} onClick={() => void save()}>Save</Btn></>}>
    <Field label="Most one run may spend" hint="USD. Leave empty for no limit. Updating the agent from its template keeps this value.">
      <input className="input" autoFocus inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} placeholder="no limit" /></Field>
    {valid && <Code sql={nativeSql.agentBudget(agent, usd)} />}
  </Modal>;
}

export function RunDialog({ agent, onClose }: { agent: string; onClose: () => void }) {
  const [input, setInput] = useState('');
  const [sandbox, setSandbox] = useState('live');
  const [budget, setBudget] = useState('');
  const { busy, run } = useAction();
  const options = { ...(sandbox !== 'live' ? { sandbox } : {}), ...(budget ? { budget_usd: Number(budget) } : {}) };
  const parsed = (() => { try { const v = JSON.parse(input); return typeof v === 'object' && v ? v : input; } catch { return input; } })();
  const start = async () => { const r = await run(() => api.a('run_agent', { agent, input: parsed, options })); if (r) { onClose(); go(`runs/${r.run_id}`); } };
  return <Modal title={`Run ${agent}`} onClose={onClose} foot={<><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" disabled={busy || !input.trim()} onClick={() => void start()}>Start run</Btn></>}>
    <Field label="Input" hint="text, or JSON"><textarea className="textarea" autoFocus value={input} onChange={(e) => setInput(e.target.value)} placeholder="checkout-api is returning 500s" /></Field>
    <div className="grid g2">
      <Field label="Mode" hint={sandbox === 'shadow' ? 'writes are recorded, not performed' : sandbox === 'stub' ? 'tools answer from mocks and recordings' : 'real tools'}>
        <select className="select" value={sandbox} onChange={(e) => setSandbox(e.target.value)}><option value="live">Live</option><option value="shadow">Shadow</option><option value="stub">Stub</option></select></Field>
      <Field label="Budget for this run" hint="USD, optional"><input className="input" value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="0.25" /></Field>
    </div>
    <Code sql={nativeSql.run(agent, parsed, options)} />
  </Modal>;
}

// ---------------------------------------------------------------- the builder

const DEFAULT_OUT: FieldRow[] = [{ ...emptyField(), name: 'reply', description: 'The answer for the person who asked' }];

export function AgentBuilder({ name: editName }: { name?: string }) {
  const agents = useQuery<any[]>('agents');
  const models = useQuery<any[]>('models').data ?? [];
  const tools = useQuery<any[]>('tools').data ?? [];
  const skills = useQuery<any[]>('skills').data ?? [];
  const scopes = useQuery<any[]>('memory_scopes').data ?? [];
  const existing = editName ? agents.data?.find((a) => a.name === editName) : undefined;
  const [f, setF] = useState<any>({ review_for_reuse: true, name: '', model: '', instructions: '', tools: [] as string[], skills: [] as string[], out: DEFAULT_OUT, outMode: 'fields',
    todo: true, plan_first: false, self_check: false, review_on_error: true, plan_approval: false, max_steps: 20, budget_usd: '0.50', timeout: '', memory_scope: '', max_repeated_failures: '' });
  useEffect(() => {
    if (!existing) return;
    const o = existing.options ?? {};
    setF({ name: existing.name, model: existing.model, instructions: existing.instructions, tools: existing.tools ?? [], skills: existing.skills ?? [],
      out: existing.output_schema ? fromSchema(existing.output_schema) : [], outMode: existing.output_schema ? 'fields' : 'free',
      todo: !!o.todo, plan_first: !!o.plan_first, self_check: !!o.self_check, review_on_error: !!o.review_on_error, plan_approval: !!o.plan_approval, build_tools: !!o.build_tools, write_skills: !!o.write_skills, create_agents: !!o.create_agents, review_for_reuse: o.review_for_reuse !== false,
      max_steps: o.max_steps ?? existing.max_steps, budget_usd: o.budget_usd ?? '', timeout: o.timeout ?? '', memory_scope: o.memory_scope ?? '', max_repeated_failures: o.max_repeated_failures ?? '', _rest: o });
  }, [existing?.name, existing?.version]);
  useEffect(() => { if (!f.model && models.length) setF((x: any) => ({ ...x, model: models[0].name })); }, [models.length]);
  const set = (p: any) => setF((x: any) => ({ ...x, ...p }));
  const toggle = (k: 'tools' | 'skills', v: string) => set({ [k]: f[k].includes(v) ? f[k].filter((x: string) => x !== v) : [...f[k], v] });
  const def = useMemo(() => {
    const rest = { ...(f._rest ?? {}) };
    for (const k of ['todo', 'plan_first', 'self_check', 'review_on_error', 'plan_approval', 'build_tools', 'write_skills', 'create_agents', 'review_for_reuse', 'max_steps', 'budget_usd', 'timeout', 'memory_scope', 'max_repeated_failures', 'skills', 'memory_mode']) delete rest[k];
    return {
      name: f.name.trim(), model: f.model, instructions: f.instructions, tools: f.tools,
      ...(f.outMode === 'fields' && f.out.some((r: FieldRow) => r.name) ? { output_schema: toSchema(f.out) } : {}),
      ...(f.skills.length ? { skills: f.skills } : {}),
      ...(f.todo ? { todo: true } : {}), ...(f.plan_first ? { plan_first: true } : {}), ...(f.self_check ? { self_check: true } : {}),
      ...(f.review_on_error ? { review_on_error: true } : {}), ...(f.plan_approval ? { plan_approval: true } : {}), ...(f.build_tools ? { build_tools: true } : {}), ...(f.write_skills ? { write_skills: true } : {}), ...(f.create_agents ? { create_agents: true } : {}), ...(f.review_for_reuse === false ? { review_for_reuse: false } : {}),
      ...(f.max_steps ? { max_steps: Number(f.max_steps) } : {}), ...(f.budget_usd !== '' ? { budget_usd: Number(f.budget_usd) } : {}),
      ...(f.timeout ? { timeout: f.timeout } : {}), ...(f.memory_scope ? { memory_scope: f.memory_scope } : {}),
      ...(f.max_repeated_failures !== '' ? { max_repeated_failures: Number(f.max_repeated_failures) } : {}), ...rest,
    };
  }, [f]);
  const { busy, run } = useAction();
  const save = async () => {
    const r = await run(async () => {
      if (def.memory_scope && !scopes.find((s) => s.name === def.memory_scope)) await api.a('create_scope', { name: def.memory_scope, options: {} });
      return api.a('create_agent', def);
    }, editName ? 'New version saved' : 'Agent created');
    if (r) go(`agents/${def.name}`);
  };
  const byKind = useMemo(() => { const m: Record<string, any[]> = {}; for (const t of tools) (m[t.kind] ??= []).push(t); return m; }, [tools]);
  const valid = def.name && def.model && def.instructions.trim();
  return <div className="page wide">
    <PageHead title={editName ? `Edit ${editName}` : 'New agent'} sub={editName ? 'Saving makes a new version. Runs in progress keep theirs.' : 'An agent is a model, instructions, the tools it may use, and what its answer must look like.'} />
    <div className="split">
      <div className="stack">
        <div className="card">
          <div className="grid g2">
            <Field label="Name" hint="lower case, no spaces"><input className="input mono" value={f.name} disabled={!!editName} onChange={(e) => set({ name: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_') })} placeholder="oncall_agent" /></Field>
            <Field label="Model" hint={<a href={href('settings')}>manage models</a>}>
              <select className="select" value={f.model} onChange={(e) => set({ model: e.target.value })}>{!models.length && <option value="">No models: add one in Settings</option>}{models.map((m) => <option key={m.name} value={m.name}>{m.name} · {m.provider}{m.options?.name ? ` (${m.options.name})` : ''}</option>)}</select></Field>
          </div>
          <Field label="Instructions" hint="a procedure works best: steps, thresholds, what to do when unsure">
            <textarea className="textarea" style={{ minHeight: 170 }} value={f.instructions} onChange={(e) => set({ instructions: e.target.value })}
              placeholder={'You are the on-call assistant. When someone reports a problem:\n1. Look up the service and its runbook.\n2. …\nIf the runbook does not cover it, escalate.'} /></Field>
        </div>
        <div className="card">
          <div className="card-head"><h2>Tools</h2><div className="right"><span className="muted small">{f.tools.length} selected</span><Btn sm onClick={() => go('tools/new')}>New tool</Btn></div></div>
          {!tools.length && <div className="muted">No tools yet. <a href={href('tools/new')}>Create one</a>.</div>}
          {Object.entries(byKind).map(([k, list]) => <div key={k} className="mb"><div className="row small muted" style={{ marginBottom: 6 }}><KindBox kind={k} size={13} />{KIND_LABEL[k] ?? k}</div>
            <div className="grid g2">{list.map((t) => <label key={t.name} className="check" style={{ background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 8, padding: '7px 10px' }}>
              <input type="checkbox" checked={f.tools.includes(t.name)} onChange={() => toggle('tools', t.name)} />
              <span className="grow"><span className="mono">{t.name}</span> {t.side_effect === 'write' && <Badge kind="warn">write</Badge>}{t.unlocked_by?.length ? <Badge>via skill</Badge> : null}<div className="h ellipsis">{t.description}</div></span></label>)}</div></div>)}
          {skills.length > 0 && <><h3 className="mt">Skills</h3><div className="muted small mb">The agent sees each skill's name and description, and loads it when a task matches. Tools a skill lists become available once it's loaded.</div>
            <div className="grid g2">{skills.map((s) => <label key={s.name} className="check" style={{ background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 8, padding: '7px 10px' }}>
              <input type="checkbox" checked={f.skills.includes(s.name)} onChange={() => toggle('skills', s.name)} /><span className="grow"><Sparkles size={12} /> {s.name}<div className="h ellipsis">{s.description}</div></span></label>)}</div></>}
        </div>
        <div className="card">
          <div className="card-head"><h2>Answer</h2><div className="right"><select className="select" style={{ width: 200 }} value={f.outMode} onChange={(e) => set({ outMode: e.target.value })}><option value="fields">Structured fields</option><option value="free">Free text</option></select></div></div>
          {f.outMode === 'fields' ? <><div className="muted small mb">The final answer must match these fields; the gate sends a mismatch back to the model. Add a <span className="mono">reply</span> field for agents people chat with: it's what the conversation shows and streams.</div>
            <FieldsEditor rows={f.out} onChange={(out) => set({ out })} noun="field" /></> : <div className="muted small">The agent answers with <span className="mono">{'{"answer": "…"}'}</span>.</div>}
        </div>
        <div className="card">
          <h2>Behaviour</h2>
          <div className="grid g2">
            <Check2 checked={f.todo} onChange={(v) => set({ todo: v })} label="Keep a to-do list" hint="update_plan tool; the list is pinned to every turn" />
            <Check2 checked={f.plan_first} onChange={(v) => set({ plan_first: v })} label="Plan before acting" hint="a remembered plan can replace the planning call" />
            <Check2 checked={f.self_check} onChange={(v) => set({ self_check: v })} label="Check the answer before giving it" hint="a review against the task and the tool results" />
            <Check2 checked={f.review_on_error} onChange={(v) => set({ review_on_error: v })} label="Review progress after a failure" hint="catches retrying a broken tool or drifting" />
            <Check2 checked={f.plan_approval} onChange={(v) => set({ plan_approval: v })} label="A person signs off the plan" hint="the run waits before taking any action" />
            <Check2 checked={f.build_tools} onChange={(v) => set({ build_tools: v })} label="Build tools" hint="Python or JavaScript tools in the sandbox (no network, no files), posted to the feed for every agent" />
            <Check2 checked={f.write_skills} onChange={(v) => set({ write_skills: v })} label="Write skills" hint="Instructions for a kind of task, posted to the feed for every agent to load" />
            <Check2 checked={f.create_agents} onChange={(v) => set({ create_agents: v })} label="Create agents" hint="Agents with any tools and skills in the catalog, posted to the feed and called like tools" />
            {(f.build_tools || f.write_skills || f.create_agents) && <Check2 checked={f.review_for_reuse} onChange={(v) => set({ review_for_reuse: v })}
              label="Look back at finished runs" hint="After a run succeeds, decide whether something in it is worth keeping, and make it" />}
          </div>
          <div className="grid g4 mt">
            <Field label="Max steps"><input className="input" value={f.max_steps} onChange={(e) => set({ max_steps: e.target.value })} /></Field>
            <Field label="Budget per run" hint="USD"><input className="input" value={f.budget_usd} onChange={(e) => set({ budget_usd: e.target.value })} /></Field>
            <Field label="Timeout" hint="e.g. 30 minutes"><input className="input" value={f.timeout} onChange={(e) => set({ timeout: e.target.value })} placeholder="1 hour" /></Field>
            <Field label="Stop after failures" hint="same error, in a row"><input className="input" value={f.max_repeated_failures} onChange={(e) => set({ max_repeated_failures: e.target.value })} placeholder="3" /></Field>
          </div>
          <Field label="Memory scope" hint="learn from finished runs and reuse plans; leave empty for none">
            <input className="input mono" list="scopes" value={f.memory_scope} onChange={(e) => set({ memory_scope: e.target.value })} placeholder={`${f.name || 'agent'}_memory`} />
            <datalist id="scopes">{scopes.map((s) => <option key={s.name} value={s.name} />)}</datalist></Field>
        </div>
      </div>
      <div className="sticky stack">
        <div className="card">
          <div className="card-head"><h3>SQL</h3><span className="muted small">what saving runs</span></div>
          <Code sql={nativeSql.agent({ ...def, name: def.name || 'my_agent' } as any) + (def.memory_scope && !scopes.find((s) => s.name === def.memory_scope) ? `\n\n-- the new memory scope\n${nativeSql.memoryScope(def.memory_scope, {})}` : '')} wrap />
          <div className="row mt"><Btn kind="primary" disabled={busy || !valid} onClick={() => void save()}>{editName ? 'Save new version' : 'Create agent'}</Btn><Btn onClick={() => history.back()}>Cancel</Btn></div>
        </div>
        {!!f.tools.length && <div className="card"><h3>Selected tools</h3><Json v={tools.filter((t) => f.tools.includes(t.name)).map((t) => ({ name: t.name, kind: t.kind, side_effect: t.side_effect }))} /></div>}
      </div>
    </div>
  </div>;
}
