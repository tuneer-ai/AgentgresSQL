import { useMemo, useState } from 'react';
import { FlaskConical, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { api } from '../api';
import { nativeSql } from '@lib/native-sql';
import { Badge, Btn, CodeEditor, Code, Empty, ErrorBox, Field, Json, Modal, PageHead, Spinner, Status, go, href, parseJson, useAction, useQuery } from '../ui';

const PHASE_LABEL: Record<string, string> = { on_run_start: 'When a run starts', before_tool: 'Before a tool call', before_output: 'Before the final answer' };
const CONTEXT_HINT: Record<string, string> = {
  on_run_start: "input, agent, invoker. e.g. length(input->>'request') < 4000",
  before_tool: "args, tool, agent, run. e.g. (args->>'amount')::numeric <= 100",
  before_output: "output, run. e.g. output ? 'reply'",
};

export function Policies({ name }: { name?: string }) {
  const p = useQuery<any[]>('policies');
  const [editing, setEditing] = useState<any | null>(null);
  const { busy, run } = useAction();
  const [results, setResults] = useState<any>();
  const testAll = async () => setResults(await run(() => api.a('test_policies', {})));
  const sel = name ? p.data?.find((x) => x.name === name) : undefined;
  return <div className="page wide">
    <PageHead title="Policies" sub="Rules checked in the database before an agent starts, before each tool call, and before it answers. A rule that fails denies the action, asks a person to approve it, or warns."
      actions={<><Btn icon={<FlaskConical size={15} />} disabled={busy} onClick={() => void testAll()}>Run all tests</Btn><Btn kind="primary" icon={<Plus size={15} />} onClick={() => setEditing({})}>New policy</Btn></>} />
    <ErrorBox error={p.error} />
    {results && <TestResults r={results} />}
    {p.loading && !p.data ? <Spinner /> : !p.data?.length ? <Empty title="No policies yet">Start with a spending limit on a write tool, or an approval step for anything risky.</Empty> :
      <div className="split">
        <div className="card flush"><table className="t"><thead><tr><th>Policy</th><th>Applies to</th><th>When</th><th>If it fails</th><th className="num">Tests</th><th className="num">Checks (7d)</th></tr></thead><tbody>
          {p.data.map((x) => <tr key={x.name} className="click" onClick={() => go(`policies/${x.name}`)} style={{ background: x.name === name ? 'var(--panel-2)' : undefined }}>
            <td style={{ whiteSpace: 'nowrap' }}><ShieldCheck size={14} style={{ verticalAlign: -2, marginRight: 6 }} />{x.name}{!x.enabled && <> <Badge>off</Badge></>}</td>
            <td className="small">{x.target_kind === 'all_agents' ? 'all agents' : `${x.target_kind} ${x.target_name}`}</td>
            <td className="small muted">{PHASE_LABEL[x.phase]}{x.phase_tool && x.phase_tool !== x.target_name ? ` (${x.phase_tool})` : ''}</td>
            <td>{x.on_fail === 'require_approval' ? <Badge kind="warn">approval</Badge> : x.on_fail === 'warn' ? <Badge>warn</Badge> : <Badge kind="bad">deny</Badge>}</td>
            <td className="num">{x.tests}</td><td className="num">{x.decisions_7d}</td></tr>)}</tbody></table></div>
        <div className="sticky">{sel ? <PolicyPanel p={sel} onEdit={() => setEditing(sel)} /> : <div className="card muted small">Select a policy to see its check, its tests and its SQL.</div>}</div>
      </div>}
    {editing && <PolicyBuilder init={editing} onClose={() => setEditing(null)} onDone={(n) => { setEditing(null); void p.reload(); go(`policies/${n}`); }} />}
  </div>;
}

function TestResults({ r }: { r: any }) {
  return <div className={r.passed ? 'info-box mb' : 'err mb'}>{r.tests} test{r.tests === 1 ? '' : 's'}, {r.failed} failed.
    {(r.failures ?? []).map((f: any) => <div key={f.test_id} className="small mono" style={{ marginTop: 4 }}>{f.policy}: expected {f.expected}, got {f.got ?? f.actual ?? '?'}{f.error ? ` (${f.error})` : ''}</div>)}</div>;
}

function defOf(p: any) {
  return { name: p.name, target: { kind: p.target_kind, ...(p.target_name ? { name: p.target_name } : {}) }, phase: p.phase, check: p.check_sql, on_fail: p.on_fail,
    ...(p.phase_tool ? { phase_tool: p.phase_tool } : {}), ...(p.message ? { message: p.message } : {}), ...(p.approver_role ? { approver_role: p.approver_role } : {}),
    ...(p.approval_ttl ? { approval_ttl: p.approval_ttl } : {}), ...(p.priority !== 100 ? { priority: p.priority } : {}), ...(p.inherit === false ? { inherit: false } : {}), ...(p.rule_scope ? { rule_scope: p.rule_scope } : {}) };
}

function PolicyPanel({ p, onEdit }: { p: any; onEdit: () => void }) {
  const tests = useQuery<any[]>('policy_tests', { name: p.name });
  const [adding, setAdding] = useState(false);
  const [res, setRes] = useState<any>();
  const { busy, run } = useAction();
  return <div className="stack">
    <div className="card"><div className="card-head"><h3 style={{ margin: 0 }}>{p.name}</h3><span className="muted small">v{p.version}</span><div className="right"><Btn sm onClick={onEdit}>Edit</Btn></div></div>
      {p.message && <p className="muted small">{p.message}</p>}
      <Code sql={nativeSql.policy(defOf(p))} wrap /></div>
    <div className="card"><div className="card-head"><h3 style={{ margin: 0 }}>Tests</h3><div className="right"><Btn sm disabled={busy} onClick={() => void run(() => api.a('test_policies', { policy: p.name })).then(setRes)}>Run</Btn>
      <Btn sm icon={<Plus size={13} />} onClick={() => setAdding(true)}>Add</Btn></div></div>
      {res && <TestResults r={res} />}
      {!tests.data?.length ? <div className="muted small">No tests. A test is a context and whether the check should pass for it.</div> : tests.data.map((t) => <div key={t.test_id} className="row" style={{ marginBottom: 6, alignItems: 'flex-start' }}>
        <Badge kind={t.expected === 'pass' ? 'good' : 'bad'}>{t.expected}</Badge><div className="grow mono small" style={{ wordBreak: 'break-all' }}>{JSON.stringify(t.context)}</div>
        <button className="icon-btn" disabled={busy} onClick={() => void run(() => api.a('delete_policy_test', { test_id: t.test_id })).then(() => void tests.reload())}><Trash2 size={13} /></button></div>)}</div>
    {adding && <TestDialog policy={p} onClose={() => setAdding(false)} onDone={() => { setAdding(false); void tests.reload(); }} />}
  </div>;
}

function TestDialog({ policy, onClose, onDone }: { policy: any; onClose: () => void; onDone: () => void }) {
  const sample = policy.rule_scope ? '{"args": {}, "facts": ""}' : policy.phase === 'before_tool' ? '{"args": {}}' : policy.phase === 'before_output' ? '{"output": {}}' : '{"input": {}}';
  const [ctx, setCtx] = useState(sample);
  const [expected, setExpected] = useState<'pass' | 'fail'>('pass');
  const [err, setErr] = useState<string>();
  const { busy, run } = useAction();
  const save = async () => { try { const context = parseJson(ctx, 'Context'); setErr(undefined); if (await run(() => api.a('add_policy_test', { policy: policy.name, context, expected }), 'Test added')) onDone(); } catch (e: any) { setErr(e.message); } };
  let preview = ''; try { preview = nativeSql.policyTest(policy.name, JSON.parse(ctx), expected); } catch { /* invalid JSON */ }
  return <Modal title={`Add a test to ${policy.name}`} onClose={onClose} foot={<><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" disabled={busy} onClick={() => void save()}>Add</Btn></>}>
    <ErrorBox error={err} />
    <Field label="Context" hint={policy.rule_scope ? "with the facts to reason from, e.g. \"facts\": \"service('a'), status('a', 'up')\"" : CONTEXT_HINT[policy.phase]}><CodeEditor lang="json" value={ctx} onChange={(v) => setCtx(v)} /></Field>
    <div className="row mb"><Btn kind={expected === 'pass' ? 'good' : undefined} onClick={() => setExpected('pass')}>Should pass</Btn><Btn kind={expected === 'fail' ? 'danger' : undefined} onClick={() => setExpected('fail')}>Should fail</Btn></div>
    {preview && <Code sql={preview} wrap />}
  </Modal>;
}

function PolicyBuilder({ init, onClose, onDone }: { init: any; onClose: () => void; onDone: (n: string) => void }) {
  const agents = useQuery<any[]>('agents').data ?? [];
  const tools = useQuery<any[]>('tools').data ?? [];
  const skills = useQuery<any[]>('skills').data ?? [];
  const scopes = useQuery<any[]>('memory_scopes').data ?? [];
  const [f, setF] = useState({
    name: init.name ?? '', targetKind: init.target_kind ?? 'tool', targetName: init.target_name ?? '', phase: init.phase ?? 'before_tool', phaseTool: init.phase_tool ?? '',
    check: init.check_sql ?? '', onFail: init.on_fail ?? 'deny', message: init.message ?? '', approver: init.approver_role ?? '', ttl: init.approval_ttl ?? '',
    priority: String(init.priority ?? 100), inherit: init.inherit !== false, ruleScope: init.rule_scope ?? '',
  });
  const set = (k: keyof typeof f, v: any) => setF({ ...f, [k]: v });
  const targets = f.targetKind === 'agent' ? agents.map((a) => a.name) : f.targetKind === 'tool' ? tools.map((t) => t.name) : f.targetKind === 'skill' ? skills.map((s) => s.name) : [];
  const def = useMemo(() => ({
    name: f.name, target: { kind: f.targetKind, ...(f.targetKind !== 'all_agents' ? { name: f.targetName } : {}) }, phase: f.phase, check: f.check, on_fail: f.onFail,
    ...(f.phase === 'before_tool' && f.targetKind !== 'tool' && f.phaseTool ? { phase_tool: f.phaseTool } : {}), ...(f.message ? { message: f.message } : {}),
    ...(f.onFail === 'require_approval' && f.approver ? { approver_role: f.approver } : {}), ...(f.onFail === 'require_approval' && f.ttl ? { approval_ttl: f.ttl } : {}),
    ...(Number(f.priority) !== 100 ? { priority: Number(f.priority) } : {}), ...(!f.inherit ? { inherit: false } : {}), ...(f.ruleScope ? { rule_scope: f.ruleScope } : {}),
  }), [f]);
  const { busy, run } = useAction();
  const ok = f.name && f.check.trim() && (f.targetKind === 'all_agents' || f.targetName);
  const save = async () => { if (await run(() => api.a('create_policy', def), init.name ? 'New version saved' : 'Policy created')) onDone(f.name); };
  return <Modal wide title={init.name ? `Edit ${init.name}` : 'New policy'} onClose={onClose} foot={<><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" disabled={busy || !ok} onClick={() => void save()}>{init.name ? 'Save new version' : 'Create'}</Btn></>}>
    <div className="grid g2"><div>
      <Field label="Name"><input className="input mono" disabled={!!init.name} value={f.name} onChange={(e) => set('name', e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_'))} placeholder="refund_limit" /></Field>
      <div className="grid g2"><Field label="Applies to"><select className="select" value={f.targetKind} onChange={(e) => setF({ ...f, targetKind: e.target.value, targetName: '' })}>
        <option value="tool">a tool</option><option value="agent">an agent</option><option value="skill">a skill's tools</option><option value="all_agents">all agents</option></select></Field>
        {f.targetKind !== 'all_agents' && <Field label="Which"><select className="select" value={f.targetName} onChange={(e) => set('targetName', e.target.value)}><option value="">Choose…</option>{targets.map((n) => <option key={n}>{n}</option>)}</select></Field>}</div>
      <Field label="When"><select className="select" value={f.phase} onChange={(e) => set('phase', e.target.value)}>{Object.entries(PHASE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
      {f.phase === 'before_tool' && f.targetKind !== 'tool' && <Field label="Only calls of" hint="optional; otherwise every tool call"><select className="select" value={f.phaseTool} onChange={(e) => set('phaseTool', e.target.value)}><option value="">any tool</option>{tools.map((t) => <option key={t.name}>{t.name}</option>)}</select></Field>}
      <Field label="Check" hint={<>a SQL boolean; it can read your own tables. Context: {CONTEXT_HINT[f.phase]}</>}><CodeEditor lang="sql" style={{ minHeight: 110 }} value={f.check} onChange={(v) => set('check', v)} /></Field>
      <Field label="Rules it asks" hint={<>optional: lets the check use <code>proven('deployable', :service)</code></>}><select className="select" value={f.ruleScope} onChange={(e) => set('ruleScope', e.target.value)}>
        <option value="">none</option>{scopes.map((s) => <option key={s.name} value={s.name}>the rules of {s.name}</option>)}</select></Field>
      <Field label="If it fails"><select className="select" value={f.onFail} onChange={(e) => set('onFail', e.target.value)}><option value="deny">Deny the action</option><option value="require_approval">Ask a person to approve</option><option value="warn">Allow, but record a warning</option></select></Field>
      {f.onFail === 'require_approval' && <div className="grid g2"><Field label="Approver role" hint="optional"><input className="input" value={f.approver} onChange={(e) => set('approver', e.target.value)} placeholder="sre_lead" /></Field>
        <Field label="Expires after" hint="optional"><input className="input" value={f.ttl} onChange={(e) => set('ttl', e.target.value)} placeholder="1 hour" /></Field></div>}
      <Field label="Message" hint="shown to the agent and the approver"><input className="input" value={f.message} onChange={(e) => set('message', e.target.value)} /></Field>
      <div className="grid g2"><Field label="Priority" hint="lower runs first"><input className="input" value={f.priority} onChange={(e) => set('priority', e.target.value)} /></Field>
        {f.targetKind === 'agent' && <label className="check" style={{ marginTop: 22 }}><input type="checkbox" checked={f.inherit} onChange={(e) => set('inherit', e.target.checked)} />Also applies to its subagents</label>}</div>
    </div><div className="sticky">
      <h3>SQL</h3><Code sql={nativeSql.policy(def as any)} wrap />
      <p className="muted small">Saving makes a new version; runs already in flight keep the version they started with.</p>
      {init.name && <a href={href(`policies/${init.name}`)} className="small">Tests stay attached to the policy name.</a>}
    </div></div>
  </Modal>;
}
