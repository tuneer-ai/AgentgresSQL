import { useState } from 'react';
import { FlaskConical, Play, Plus, Trash2 } from 'lucide-react';
import { api } from '../api';
import { nativeSql } from '@lib/native-sql';
import { Badge, Btn, Code, Empty, ErrorBox, Field, Json, Modal, PageHead, Spinner, Status, Tabs, ago, go, href, money, parseJson, short, text, useAction, useInfo, useQuery } from '../ui';

const SCORER_KINDS: Record<string, { label: string; spec: string }> = {
  exact: { label: 'A field equals the expected value', spec: '{"field": "action"}' },
  numeric: { label: 'A number within a tolerance', spec: '{"field": "amount", "tolerance": 0.01}' },
  schema: { label: 'Succeeded with a valid answer', spec: '{}' },
  trajectory: { label: 'Called (or avoided) the expected tools', spec: '{}' },
  policy: { label: 'Expected policy outcomes happened', spec: '{}' },
  cost: { label: 'Cost under a limit', spec: '{"max_usd": 0.25}' },
  sql: { label: 'Any SQL expression returning 0–1', spec: '{"expr": "CASE WHEN output->>\'action\' = expected->>\'action\' THEN 1 ELSE 0 END"}' },
};

export function Evals({ view, name }: { view?: string; name?: string }) {
  const [tab, setTab] = useState<'evals' | 'datasets' | 'scorers'>(view === 'datasets' ? 'datasets' : view === 'scorers' ? 'scorers' : 'evals');
  if (view === 'eval' && name) return <EvalDetail name={name} />;
  if (view === 'dataset' && name) return <DatasetDetail name={name} />;
  return <div className="page wide">
    <PageHead title="Evals" sub="Run a set of cases through an agent in stub mode (writes never happen, external tools answer from mocks) and score the results. Gate new agent versions on them." />
    <Tabs value={tab} onChange={setTab} tabs={[{ value: 'evals', label: 'Evals' }, { value: 'datasets', label: 'Datasets' }, { value: 'scorers', label: 'Scorers' }]} />
    {tab === 'evals' && <EvalList />}
    {tab === 'datasets' && <Datasets />}
    {tab === 'scorers' && <Scorers />}
  </div>;
}

function EvalList() {
  const evals = useQuery<any[]>('evals');
  const [creating, setCreating] = useState(false);
  return <div>
    <div className="row mb"><span className="grow" /><Btn kind="primary" icon={<Plus size={15} />} onClick={() => setCreating(true)}>New eval</Btn></div>
    <ErrorBox error={evals.error} />
    {evals.loading && !evals.data ? <Spinner /> : !evals.data?.length ? <Empty title="No evals yet">Create a dataset of cases and a scorer first, then an eval that ties them to an agent.</Empty> :
      <div className="grid g3">{evals.data.map((e) => <div key={e.name} className="tile" onClick={() => go(`evals/eval/${e.name}`)}>
        <div className="t-head"><span className="ic-box code"><FlaskConical size={16} /></span>{e.name}</div>
        <div className="t-desc">{e.agent_name} on {e.dataset} · pass at {e.threshold}</div>
        <div className="t-foot">{e.last_run ? <><Status s={e.last_run.status} /><span>score {e.last_run.score}</span><span>· v{e.last_run.agent_version}</span><span style={{ marginLeft: 'auto' }}>{ago(e.last_run.started_at)}</span></> : <span>never run</span>}</div>
      </div>)}</div>}
    {creating && <EvalDialog onClose={() => setCreating(false)} onDone={(n) => { setCreating(false); go(`evals/eval/${n}`); }} />}
  </div>;
}

function EvalDetail({ name }: { name: string }) {
  const info = useInfo();
  const evals = useQuery<any[]>('evals');
  const runs = useQuery<any[]>('eval_runs', { eval: name });
  const [sel, setSel] = useState<string>();
  const results = useQuery<any[]>(sel ? 'eval_results' : null, { id: sel });
  const e = evals.data?.find((x) => x.name === name);
  const { busy, run } = useAction();
  const start = async () => { const r = await run(() => api.a('run_eval', { eval: name }), 'Eval finished'); if (r) { void runs.reload(); void evals.reload(); setSel(r.eval_run_id); } };
  if (!e) return evals.loading ? <Spinner /> : <div className="page"><Empty title={`No eval called ${name}`} /></div>;
  return <div className="page wide">
    <PageHead title={<span className="row"><FlaskConical size={20} />{name}</span>} sub={<><a href={href(`agents/${e.agent_name}`)}>{e.agent_name}</a> on <a href={href(`evals/dataset/${e.dataset}`)}>{e.dataset}</a> · passes at {e.threshold} · {e.settings?.sandbox ?? 'stub'} mode, {e.settings?.repeats ?? 1}× per case</>}
      actions={<Btn kind="primary" icon={<Play size={15} />} disabled={busy || !info?.evals} title={info?.evals ? '' : 'Start the studio with --executor to run evals here'} onClick={() => void start()}>{busy ? 'Running…' : 'Run eval'}</Btn>} />
    {!info?.evals && <div className="info-box mb">Running evals from here needs an executor in the studio process (<span className="mono">agentsql studio --executor</span>). Or run <span className="mono">agentsql eval {name} --db …</span>.</div>}
    <div className="grid g2 mb"><div className="card"><h3>Scorers</h3>{e.scorers.map((s: any) => <div key={s.scorer} className="row small" style={{ marginBottom: 4 }}><span className="mono grow">{s.scorer}</span><span className="muted">weight {s.weight ?? 1}</span></div>)}</div>
      <div className="card"><h3>Settings</h3><Json v={e.settings} /></div></div>
    <h2>Runs</h2>
    <div className="card flush mb">{!runs.data?.length ? <Empty title="Not run yet" /> : <table className="t"><thead><tr><th>Started</th><th>Version</th><th>Status</th><th className="num">Score</th><th>By scorer</th><th className="num">Cost</th></tr></thead><tbody>
      {runs.data.map((r) => <tr key={r.eval_run_id} className="click" onClick={() => setSel(r.eval_run_id)} style={{ background: sel === r.eval_run_id ? 'var(--panel-2)' : undefined }}>
        <td className="muted">{ago(r.started_at)}</td><td>v{r.agent_version}</td><td><Status s={r.status} /></td><td className="num">{r.score}</td>
        <td className="small muted">{Object.entries<any>(r.scores_by_scorer ?? {}).map(([k, v]) => `${k} ${Number(v).toFixed(2)}`).join(' · ')}</td><td className="num">{money(r.cost_usd)}</td></tr>)}</tbody></table>}</div>
    {sel && <><h2>Cases in this run</h2><div className="card flush">{results.loading && !results.data ? <Spinner /> : <table className="t"><thead><tr><th>Input</th><th>Expected</th><th>Got</th><th>Scores</th><th className="num">Score</th><th /></tr></thead><tbody>
      {(results.data ?? []).map((c, i) => <tr key={i} className="click" onClick={() => go(`runs/${c.run_id}`)}>
        <td className="ellipsis" style={{ maxWidth: 260 }}>{text(c.input)}</td><td className="mono small">{text(c.expected)}</td><td className="mono small ellipsis" style={{ maxWidth: 260 }}>{c.output ? text(c.output) : <Status s={c.run_status} />}</td>
        <td className="small muted">{Object.entries<any>(c.scores ?? {}).map(([k, v]) => `${k} ${Number(v).toFixed(2)}`).join(' · ')}</td><td className="num">{c.score}</td><td>{c.passed ? <Badge kind="good">pass</Badge> : <Badge kind="bad">fail</Badge>}</td></tr>)}</tbody></table>}</div></>}
  </div>;
}

function Datasets() {
  const ds = useQuery<any[]>('eval_datasets');
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');
  const { busy, run } = useAction();
  const save = async () => { if (await run(() => api.a('create_dataset', { name, description: desc }), 'Dataset created')) { setCreating(false); go(`evals/dataset/${name}`); } };
  return <div>
    <div className="row mb"><span className="grow" /><Btn kind="primary" icon={<Plus size={15} />} onClick={() => setCreating(true)}>New dataset</Btn></div>
    <div className="card flush">{!ds.data?.length ? <Empty title="No datasets" /> : <table className="t"><thead><tr><th>Dataset</th><th>Description</th><th className="num">Cases</th><th>Created</th></tr></thead><tbody>
      {ds.data.map((d) => <tr key={d.name} className="click" onClick={() => go(`evals/dataset/${d.name}`)}><td>{d.name}</td><td className="muted">{d.description}</td><td className="num">{d.cases}</td><td className="muted">{ago(d.created_at)}</td></tr>)}</tbody></table>}</div>
    {creating && <Modal title="New dataset" onClose={() => setCreating(false)} foot={<><Btn onClick={() => setCreating(false)}>Cancel</Btn><Btn kind="primary" disabled={busy || !name} onClick={() => void save()}>Create</Btn></>}>
      <Field label="Name"><input className="input mono" value={name} onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_'))} placeholder="oncall_cases" /></Field>
      <Field label="Description"><input className="input" value={desc} onChange={(e) => setDesc(e.target.value)} /></Field>
      <Code sql={nativeSql.dataset(name || '…', desc || undefined)} />
    </Modal>}
  </div>;
}

function DatasetDetail({ name }: { name: string }) {
  const cases = useQuery<any[]>('eval_cases', { dataset: name });
  const tools = useQuery<any[]>('tools').data ?? [];
  const [adding, setAdding] = useState(false);
  const { busy, run } = useAction();
  return <div className="page wide">
    <PageHead title={name} sub="Each case: an input, what the answer should contain, mocks for the tools it may call, and which tools it must or must not call."
      actions={<><Btn onClick={() => go('evals')}>All evals</Btn><Btn kind="primary" icon={<Plus size={15} />} onClick={() => setAdding(true)}>Add case</Btn></>} />
    <div className="card flush">{!cases.data?.length ? <Empty title="No cases yet" /> : <table className="t"><thead><tr><th>Input</th><th>Expected</th><th>Must call / must not</th><th>Mocks</th><th /></tr></thead><tbody>
      {cases.data.map((c) => <tr key={c.case_id}><td style={{ maxWidth: 320 }}>{text(c.input)}</td><td className="mono small">{text(c.expected)}</td>
        <td className="small">{c.expected_trajectory?.must_call?.map((t: string) => <Badge key={t} kind="good">{t}</Badge>)} {c.expected_trajectory?.must_not_call?.map((t: string) => <Badge key={t} kind="bad">{t}</Badge>)}</td>
        <td className="small muted">{(c.mocks ?? []).map((m: any) => m.tool).join(', ')}</td>
        <td><button className="icon-btn" disabled={busy} onClick={() => void run(() => api.a('delete_case', { case_id: c.case_id })).then(() => void cases.reload())}><Trash2 size={14} /></button></td></tr>)}</tbody></table>}</div>
    {adding && <CaseDialog dataset={name} tools={tools} onClose={() => setAdding(false)} onDone={() => { setAdding(false); void cases.reload(); }} />}
  </div>;
}

function CaseDialog({ dataset, tools, onClose, onDone }: { dataset: string; tools: any[]; onClose: () => void; onDone: () => void }) {
  const external = tools.filter((t) => t.kind !== 'sql' || t.side_effect === 'write').filter((t) => t.kind !== 'agent' && t.kind !== 'code');
  const [input, setInput] = useState('');
  const [expected, setExpected] = useState('{"action": ""}');
  const [mocks, setMocks] = useState(JSON.stringify(external.map((t) => ({ tool: t.name, args_match: {}, result: {} })), null, 2));
  const [mustCall, setMustCall] = useState('');
  const [mustNot, setMustNot] = useState('');
  const [err, setErr] = useState<string>();
  const { busy, run } = useAction();
  const body = () => {
    const traj = { ...(mustCall.trim() ? { must_call: mustCall.split(',').map((s) => s.trim()).filter(Boolean) } : {}), ...(mustNot.trim() ? { must_not_call: mustNot.split(',').map((s) => s.trim()).filter(Boolean) } : {}) };
    return { dataset, input, expected: parseJson(expected, 'Expected'), mocks: parseJson(mocks, 'Mocks'), ...(Object.keys(traj).length ? { expected_trajectory: traj } : {}) };
  };
  const save = async () => { try { const b = body(); setErr(undefined); if (await run(() => api.a('add_case', b), 'Case added')) onDone(); } catch (e: any) { setErr(e.message); } };
  let preview = '';
  try { const b = body(); preview = nativeSql.evalCase(dataset, b.input, b.expected ?? {}, { mocks: b.mocks, ...(b.expected_trajectory ? { expected_trajectory: b.expected_trajectory } : {}) }); } catch { /* shown on save */ }
  return <Modal wide title={`Add a case to ${dataset}`} onClose={onClose} foot={<><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" disabled={busy || !input.trim()} onClick={() => void save()}>Add case</Btn></>}>
    <ErrorBox error={err} />
    <div className="grid g2"><div>
      <Field label="Input"><textarea className="textarea" value={input} onChange={(e) => setInput(e.target.value)} placeholder="checkout-api is returning 500s" /></Field>
      <Field label="Expected answer" hint="JSON; scorers compare fields of it"><textarea className="textarea code" value={expected} onChange={(e) => setExpected(e.target.value)} /></Field>
      <Field label="Must call" hint="tools, comma separated"><input className="input mono" value={mustCall} onChange={(e) => setMustCall(e.target.value)} /></Field>
      <Field label="Must not call"><input className="input mono" value={mustNot} onChange={(e) => setMustNot(e.target.value)} /></Field>
    </div><div>
      <Field label="Mocks" hint="every external and write tool the agent might call; a call with no mock fails the case (AS700)"><textarea className="textarea code" style={{ minHeight: 300 }} value={mocks} onChange={(e) => setMocks(e.target.value)} /></Field>
    </div></div>
    {preview && <Code sql={preview} wrap />}
  </Modal>;
}

function Scorers() {
  const s = useQuery<any[]>('scorers');
  const [creating, setCreating] = useState(false);
  const [f, setF] = useState({ name: '', kind: 'exact', spec: SCORER_KINDS.exact.spec });
  const { busy, run } = useAction();
  const save = async () => { try { const spec = parseJson(f.spec, 'Spec') ?? {}; if (await run(() => api.a('create_scorer', { name: f.name, kind: f.kind, spec }), 'Scorer saved')) { setCreating(false); void s.reload(); } } catch (e: any) { alert(e.message); } };
  return <div>
    <div className="row mb"><span className="grow" /><Btn kind="primary" icon={<Plus size={15} />} onClick={() => setCreating(true)}>New scorer</Btn></div>
    <div className="card flush">{!s.data?.length ? <Empty title="No scorers" /> : <table className="t"><thead><tr><th>Scorer</th><th>Kind</th><th>Spec</th></tr></thead><tbody>
      {s.data.map((x) => <tr key={x.name}><td>{x.name}</td><td><Badge>{x.kind}</Badge> <span className="muted small">{SCORER_KINDS[x.kind]?.label}</span></td><td className="mono small">{JSON.stringify(x.spec)}</td></tr>)}</tbody></table>}</div>
    {creating && <Modal title="New scorer" onClose={() => setCreating(false)} foot={<><Btn onClick={() => setCreating(false)}>Cancel</Btn><Btn kind="primary" disabled={busy || !f.name} onClick={() => void save()}>Save</Btn></>}>
      <Field label="Name"><input className="input mono" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_') })} /></Field>
      <Field label="Kind"><select className="select" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value, spec: SCORER_KINDS[e.target.value].spec })}>{Object.entries(SCORER_KINDS).map(([k, v]) => <option key={k} value={k}>{k}: {v.label}</option>)}</select></Field>
      <Field label="Spec" hint="JSON"><textarea className="textarea code" value={f.spec} onChange={(e) => setF({ ...f, spec: e.target.value })} /></Field>
      <Code sql={nativeSql.scorer(f.name || '…', f.kind, (() => { try { return JSON.parse(f.spec); } catch { return {}; } })())} />
    </Modal>}
  </div>;
}

function EvalDialog({ onClose, onDone }: { onClose: () => void; onDone: (n: string) => void }) {
  const agents = useQuery<any[]>('agents').data ?? [];
  const ds = useQuery<any[]>('eval_datasets').data ?? [];
  const scorers = useQuery<any[]>('scorers').data ?? [];
  const [f, setF] = useState({ name: '', agent: '', dataset: '', threshold: '0.8', weights: {} as Record<string, string>, repeats: '1' });
  const chosen = Object.entries(f.weights).filter(([, w]) => w !== '' && Number(w) > 0).map(([scorer, w]) => ({ scorer, weight: Number(w) }));
  const { busy, run } = useAction();
  const save = async () => { if (await run(() => api.a('create_eval', { name: f.name, agent: f.agent, dataset: f.dataset, scorers: chosen, threshold: Number(f.threshold), settings: { sandbox: 'stub', memory: 'off', repeats: Number(f.repeats) || 1 } }), 'Eval created')) onDone(f.name); };
  return <Modal title="New eval" onClose={onClose} foot={<><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" disabled={busy || !f.name || !f.agent || !f.dataset || !chosen.length} onClick={() => void save()}>Create</Btn></>}>
    <div className="grid g2"><Field label="Name"><input className="input mono" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_') })} /></Field>
      <Field label="Pass at" hint="weighted score, 0–1"><input className="input" value={f.threshold} onChange={(e) => setF({ ...f, threshold: e.target.value })} /></Field>
      <Field label="Agent"><select className="select" value={f.agent} onChange={(e) => setF({ ...f, agent: e.target.value })}><option value="">Choose…</option>{agents.map((a) => <option key={a.name}>{a.name}</option>)}</select></Field>
      <Field label="Dataset"><select className="select" value={f.dataset} onChange={(e) => setF({ ...f, dataset: e.target.value })}><option value="">Choose…</option>{ds.map((d) => <option key={d.name}>{d.name}</option>)}</select></Field></div>
    <h3>Scorers and weights</h3>
    {!scorers.length ? <div className="muted small mb">No scorers yet: create one on the Scorers tab.</div> : scorers.map((s) => <div key={s.name} className="row" style={{ marginBottom: 6 }}><span className="grow mono">{s.name} <span className="muted small">({s.kind})</span></span>
      <input className="input" style={{ width: 90 }} placeholder="weight" value={f.weights[s.name] ?? ''} onChange={(e) => setF({ ...f, weights: { ...f.weights, [s.name]: e.target.value } })} /></div>)}
    <Field label="Runs per case" hint="to measure consistency"><input className="input" value={f.repeats} onChange={(e) => setF({ ...f, repeats: e.target.value })} /></Field>
    <Code sql={nativeSql.evalDef(f.name || '…', f.agent || '…', f.dataset || '…', chosen, Number(f.threshold))} />
  </Modal>;
}

export { short };
