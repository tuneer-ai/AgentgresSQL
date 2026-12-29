import { useEffect, useState } from 'react';
import { FlaskConical, Plus, Search, Trash2 } from 'lucide-react';
import { api } from '../api';
import { nativeSql } from '@lib/native-sql';
import type { FactField, PredicateDef } from '@lib/reasoning';
import { ProofView, Verdict } from '../proof';
import { Badge, Btn, Check2, Code, CodeEditor, Empty, ErrorBox, Field, Modal, PageHead, Spinner, Tabs, ago, go, href, useAction, useQuery } from '../ui';

type Tab = 'rules' | 'predicates' | 'tools' | 'problems';
interface Rule { name: string; version: number; rule: string; status: 'active' | 'proposed'; why?: string; backtest?: any; tests: number; created_by: string; created_at: string }
interface Predicate { name: string; form: string; many: boolean; inverse_of?: string; also_called: string[]; fresh_for?: string; closed_when?: string; description?: string; facts: number; reported_by: string[]; binary: boolean }
interface Mapping { tool: string; subject: string; facts: FactField[]; trust: string }
interface Problem { kind: string; about: string; detail: string; run_id?: string; at?: string }
interface Reasoning { predicates: Predicate[]; rules: Rule[]; mappings: Mapping[]; problems: Problem[]; state?: { status: string; ms: number; rows: number; derived_at: string } }
type Act = (name: string, body: Record<string, unknown>, ok?: string) => Promise<boolean>;

/** What agents can prove: a memory scope's predicates and rules, where its facts come from, and what needs a look. */
export function Rules({ scope }: { scope?: string }) {
  const scopes = useQuery<any[]>('memory_scopes');
  const names = scopes.data?.map((s) => s.name) ?? [];
  const at = scope ?? names[0];
  const d = useQuery<Reasoning>(at ? 'reasoning' : null, { scope: at });
  const [tab, setTab] = useState<Tab>('rules');
  const [dialog, setDialog] = useState<{ kind: 'rule' | 'predicate' | 'mapping'; init?: any }>();
  const { busy, run } = useAction();
  const act: Act = async (name, body, ok) => {
    const r = await run(() => api.a(name, { scope: at, ...body }), ok);
    if (r !== undefined) void d.reload();
    return r !== undefined;
  };
  const x = d.data; const proposed = x?.rules.filter((r) => r.status === 'proposed') ?? [];
  const done = () => { setDialog(undefined); void d.reload(); };
  return <div className="page wide">
    <PageHead title="Rules" sub="What follows from the facts, worked out by the database instead of the model, each conclusion with its proof. Agents ask these rules, and policies can require a proof before an action."
      actions={<>{names.length > 1 && <select className="select" aria-label="Memory scope" value={at} onChange={(e) => go(`rules/${e.target.value}`)}>{names.map((n) => <option key={n}>{n}</option>)}</select>}
        {at && <Btn icon={<Plus size={15} />} onClick={() => setDialog({ kind: 'predicate' })}>New predicate</Btn>}
        {at && !!x?.predicates.length && <Btn kind="primary" icon={<Plus size={15} />} onClick={() => setDialog({ kind: 'rule' })}>New rule</Btn>}</>} />
    <ErrorBox error={scopes.error ?? d.error} />
    {scopes.loading || (d.loading && !x) ? <Spinner /> : !at ? <Empty title="No memory yet">Rules reason over an agent's memory. Give an agent a memory scope first.</Empty>
      : !x ? null : !x.predicates.length ? <Empty title="Nothing declared yet">
        Start with a predicate: something you want to be sure about, like which team owns a service. Then map a tool that reports it, or state it, and write rules over it.
        <div style={{ marginTop: 14 }}><Btn kind="primary" icon={<Plus size={15} />} onClick={() => setDialog({ kind: 'predicate' })}>New predicate</Btn></div></Empty> : <>
        <Ask scope={at} predicates={x.predicates} />
        {proposed.map((r) => <Proposed key={r.name} r={r} busy={busy} act={act} />)}
        <Tabs<Tab> value={tab} onChange={setTab} tabs={[{ value: 'rules', label: `Rules (${x.rules.length - proposed.length})` }, { value: 'predicates', label: `Predicates (${x.predicates.length})` },
          { value: 'tools', label: `Facts from tools (${x.mappings.length})` }, { value: 'problems', label: <>Needs a look {x.problems.length > 0 && <Badge kind="warn">{x.problems.length}</Badge>}</> }]} />
        {tab === 'rules' && <RuleList scope={at} rules={x.rules.filter((r) => r.status === 'active')} busy={busy} act={act} onEdit={(r) => setDialog({ kind: 'rule', init: r })} />}
        {tab === 'predicates' && <div className="card flush scroll-x"><table className="t"><thead><tr><th>Predicate</th><th>Notes</th><th>Reported by</th><th className="num">Facts</th><th /></tr></thead><tbody>
          {x.predicates.map((p) => <tr key={p.name}><td><code>{p.form}</code>{p.description && <div className="muted small">{p.description}</div>}</td>
            <td className="small">{[p.many && 'many values', p.inverse_of && `the inverse of ${p.inverse_of}`, p.fresh_for && `fresh for ${p.fresh_for}`, p.closed_when && `no counts as no once ${p.closed_when}`,
              p.also_called.length && `also called ${p.also_called.join(', ')}`].filter(Boolean).join(' · ')}</td>
            <td className="small">{p.reported_by.join(', ')}</td><td className="num">{p.facts}</td>
            <td className="num"><button className="icon-btn" title={`Drop ${p.name}`} disabled={busy} onClick={() => confirm(`Drop the predicate ${p.name}? Its facts stay, but rules can't use them.`) && void act('drop_predicate', { name: p.name }, 'Dropped')}><Trash2 size={14} /></button></td></tr>)}</tbody></table></div>}
        {tab === 'tools' && <div className="stack">{!x.mappings.length ? <Empty title="No tool results become facts yet">Map a tool that reads (a service catalog, a status check), and what it returns is saved as verified facts, with no model in between.</Empty>
          : <div className="card flush scroll-x"><table className="t"><thead><tr><th>Tool</th><th>About</th><th>Facts</th><th>Trust</th><th /></tr></thead><tbody>
            {x.mappings.map((m) => <tr key={m.tool}><td><a href={href(`tools/${m.tool}`)}>{m.tool}</a></td><td><code>{m.subject}</code></td>
              <td className="small">{m.facts.map((f) => <div key={f.predicate}><code>{f.predicate} = {f.path !== undefined ? `${f.each ? 'each ' : ''}${f.path}` : String(f.value)}</code></div>)}</td>
              <td><Badge kind={m.trust === 'verified' ? 'good' : 'warn'}>{m.trust}</Badge></td>
              <td className="num"><button className="icon-btn" title={`Stop mapping ${m.tool}`} disabled={busy} onClick={() => void act('unmap_tool', { tool: m.tool }, 'Its results no longer become facts')}><Trash2 size={14} /></button></td></tr>)}</tbody></table></div>}
          <div><Btn icon={<Plus size={15} />} onClick={() => setDialog({ kind: 'mapping' })}>Map a tool</Btn></div></div>}
        {tab === 'problems' && (!x.problems.length ? <Empty title="Nothing needs a look">Contradictions, results that couldn't be read and names that may be one thing show up here.</Empty>
          : <div className="card flush scroll-x"><table className="t"><thead><tr><th>What</th><th>About</th><th>Detail</th><th /></tr></thead><tbody>
            {x.problems.map((p, i) => <tr key={i}><td style={{ whiteSpace: 'nowrap' }}>{p.kind}</td><td>{p.about}</td><td><pre className="proof-text">{p.detail}</pre></td>
              <td className="small muted" style={{ whiteSpace: 'nowrap' }}>{p.run_id && <a href={href(`runs/${p.run_id}`)}>run</a>} {p.at && ago(p.at)}</td></tr>)}</tbody></table></div>)}
        {x.state && <p className="muted small">{x.state.rows.toLocaleString()} facts and conclusions, worked out {ago(x.state.derived_at)} in {Math.round(x.state.ms)} ms.</p>}
      </>}
    {dialog?.kind === 'rule' && at && <RuleDialog scope={at} init={dialog.init} predicates={x?.predicates ?? []} onClose={() => setDialog(undefined)} onDone={done} />}
    {dialog?.kind === 'predicate' && at && <PredicateDialog scope={at} predicates={x?.predicates ?? []} onClose={() => setDialog(undefined)} onDone={done} />}
    {dialog?.kind === 'mapping' && at && <MappingDialog scope={at} predicates={x?.predicates ?? []} onClose={() => setDialog(undefined)} onDone={done} />}
  </div>;
}

function Ask({ scope, predicates }: { scope: string; predicates: Predicate[] }) {
  const [q, setQ] = useState({ predicate: '', subject: '', object: '' });
  const [res, setRes] = useState<any[]>();
  const { busy, run } = useAction();
  const p = predicates.find((x) => x.name === q.predicate) ?? predicates[0];
  useEffect(() => { setQ({ predicate: '', subject: '', object: '' }); setRes(undefined); }, [scope]);
  const ask = async () => setRes(await run(() => api.a('prove', { scope, predicate: p.name, subject: q.subject, object: p.binary ? q.object : '' })));
  return <div className="card mb"><form className="ask-row" onSubmit={(e) => { e.preventDefault(); if (q.subject.trim()) void ask(); }}>
    <select className="select" aria-label="Predicate" value={p.name} onChange={(e) => { setQ({ ...q, predicate: e.target.value }); setRes(undefined); }}>{predicates.map((x) => <option key={x.name} value={x.name}>{x.form}</option>)}</select>
    <input className="input" aria-label="Subject" placeholder="about, e.g. checkout" value={q.subject} onChange={(e) => setQ({ ...q, subject: e.target.value })} />
    {p.binary && <input className="input" aria-label="Object" placeholder="value (empty: every one)" value={q.object} onChange={(e) => setQ({ ...q, object: e.target.value })} />}
    <Btn kind="primary" type="submit" icon={<Search size={15} />} disabled={busy || !q.subject.trim()}>Prove it</Btn></form>
    {res?.map((r, i) => <div key={i} className="ask-result"><div className="row"><code>{r.claim}</code><Verdict v={r.verdict} /></div><ProofView tree={r.tree} missing={r.missing} /></div>)}
  </div>;
}

function Proposed({ r, busy, act }: { r: Rule; busy: boolean; act: Act }) {
  const b = r.backtest ?? {};
  return <div className="card mb proposed"><div className="card-head"><h3>Suggested rule: {r.name}</h3><Badge kind="warn">waiting for you</Badge>
    <div className="right"><Btn sm disabled={busy} onClick={() => void act('decide_rule', { name: r.name, approve: false }, 'Turned down')}>Turn down</Btn>
      <Btn sm kind="good" disabled={busy} onClick={() => void act('decide_rule', { name: r.name, approve: true }, 'The rule is active')}>Approve</Btn></div></div>
    <Code sql={r.rule} lang="plaintext" wrap copy={false} />
    <p className="small">{r.why} <span className="muted">Suggested by {r.created_by.replace(/^agent:/, '')}, {ago(r.created_at)}.</span></p>
    <p className="small">{b.conclusions ? <>On past facts it concludes {b.conclusions} thing{b.conclusions === 1 ? '' : 's'}: {b.agreed} match what was recorded, <b className={b.wrong ? 'bad-text' : ''}>{b.wrong} {b.wrong === 1 ? 'is' : 'are'} wrong</b>, {b.unknown} can't be told.</>
      : 'It would have concluded nothing from past facts.'}</p>
    {b.wrong_examples?.length > 0 && <ul className="small">{b.wrong_examples.map((w: any, i: number) => <li key={i}><code>{w.claim}</code>, but <code>{w.recorded}</code> was recorded</li>)}</ul>}
  </div>;
}

function RuleList({ scope, rules, busy, act, onEdit }: { scope: string; rules: Rule[]; busy: boolean; act: Act; onEdit: (r: Rule) => void }) {
  const [tests, setTests] = useState<any[]>();
  const [adding, setAdding] = useState<Rule>();
  const { busy: testing, run } = useAction();
  const test = async () => setTests(await run(() => api.a('test_rules', { scope })));
  if (!rules.length) return <Empty title="No rules yet">A rule says what follows: <code>at_risk(X) :- needs(X, Y), status(Y, 'down')</code></Empty>;
  return <div className="stack">
    <div className="card flush scroll-x"><table className="t"><thead><tr><th>Rule</th><th>It says</th><th className="num">Tests</th><th /></tr></thead><tbody>
      {rules.map((r) => <tr key={r.name}><td style={{ whiteSpace: 'nowrap' }}>{r.name} <span className="muted small">v{r.version}</span></td><td><code className="rule-text">{r.rule}</code></td>
        <td className="num">{r.tests}</td><td className="num" style={{ whiteSpace: 'nowrap' }}><Btn sm onClick={() => setAdding(r)}>Add test</Btn> <Btn sm onClick={() => onEdit(r)}>Edit</Btn>
          <button className="icon-btn" title={`Drop ${r.name}`} disabled={busy} onClick={() => confirm(`Drop the rule ${r.name}?`) && void act('drop_rule', { name: r.name }, 'Dropped')}><Trash2 size={14} /></button></td></tr>)}</tbody></table></div>
    <div className="row"><Btn icon={<FlaskConical size={15} />} disabled={testing} onClick={() => void test()}>Run all tests</Btn>
      {tests && (tests.length === 0 ? <span className="muted small">No tests yet.</span> : <span className="small">{tests.filter((t) => t.passed).length} of {tests.length} passed</span>)}</div>
    {!!tests?.length && <div className="card flush scroll-x"><table className="t"><thead><tr><th>Test of</th><th>Given</th><th>Then</th><th /><th /></tr></thead><tbody>
      {tests.map((t, i) => <tr key={i}><td>{t.rule}</td><td><code className="rule-text">{t.given}</code></td><td><code className="rule-text">{t.expected}</code>{t.problem && <div className="bad-text small">{t.problem}</div>}</td>
        <td><Badge kind={t.passed ? 'good' : 'bad'}>{t.passed ? 'passed' : 'failed'}</Badge></td>
        <td className="num"><button className="icon-btn" title={`Remove this test of ${t.rule}`} disabled={busy} onClick={() => void act('drop_rule_test', { rule: t.rule, given: t.given, expected: t.expected }, 'Test removed').then((ok) => { if (ok) void test(); })}><Trash2 size={14} /></button></td></tr>)}</tbody></table></div>}
    {adding && <TestDialog scope={scope} rule={adding} onClose={() => setAdding(undefined)} act={act} />}
  </div>;
}

function Save({ onClose, ok, busy, save, label = 'Save' }: { onClose: () => void; ok: boolean; busy: boolean; save: () => Promise<void>; label?: string }) {
  return <><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" disabled={busy || !ok} onClick={() => void save()}>{label}</Btn></>;
}
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9_]/g, '_');
const Vocabulary = ({ predicates }: { predicates: Predicate[] }) => <p className="small muted">You can use: {predicates.map((p, i) => <span key={p.name}>{i ? ', ' : ''}<code>{p.form}</code></span>)}</p>;

function RuleDialog({ scope, init, predicates, onClose, onDone }: { scope: string; init?: Rule; predicates: Predicate[]; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState(init?.name ?? '');
  const [text, setText] = useState(init?.rule ?? '');
  const { busy, run } = useAction();
  const save = async () => { if (await run(() => api.a('create_rule', { scope, name, rule: text }), init ? 'New version saved' : 'Rule saved')) onDone(); };
  return <Modal title={init ? `Edit ${init.name}` : 'New rule'} onClose={onClose} foot={<Save onClose={onClose} ok={!!name && !!text.trim()} busy={busy} save={save} />}>
    <Field label="Name"><input className="input mono" disabled={!!init} value={name} onChange={(e) => setName(slug(e.target.value))} placeholder="risk_from_dependency" /></Field>
    <Field label="Rule" hint="conclusion(X) :- premise(X, Y), other(Y, 'value')"><CodeEditor lang="plaintext" style={{ minHeight: 84 }} value={text} onChange={setText} /></Field>
    <Vocabulary predicates={predicates} />
    <p className="small muted">Capitalized names stand for anything. <code>not p(X)</code> works for a predicate that is closed. To say what can't be, conclude <code>contradiction(X)</code>. Tests of this rule, and of policies that rest on it, must pass before it is saved.</p>
    {name && text.trim() && <Code sql={nativeSql.rule(scope, name, text)} wrap />}
  </Modal>;
}

function TestDialog({ scope, rule, onClose, act }: { scope: string; rule: Rule; onClose: () => void; act: Act }) {
  const [given, setGiven] = useState(''); const [expect, setExpect] = useState('');
  const { busy } = useAction();
  const save = async () => { if (await act('add_rule_test', { rule: rule.name, given, expect }, 'Test added')) onClose(); };
  return <Modal title={`Add a test to ${rule.name}`} onClose={onClose} foot={<Save onClose={onClose} ok={!!expect.trim()} busy={busy} save={save} label="Add" />}>
    <Code sql={rule.rule} lang="plaintext" wrap copy={false} />
    <Field label="Given these facts" hint="needs('a', 'b'), status('b', 'down')"><CodeEditor lang="plaintext" value={given} onChange={setGiven} /></Field>
    <Field label="Then" hint="at_risk('a'), not at_risk('b')"><CodeEditor lang="plaintext" value={expect} onChange={setExpect} /></Field>
    {expect.trim() && <Code sql={nativeSql.ruleTest(scope, rule.name, given, expect)} wrap />}
  </Modal>;
}

function PredicateDialog({ scope, predicates, onClose, onDone }: { scope: string; predicates: Predicate[]; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ name: '', subject: '', object: '', check: '', many: false, fresh: '', closed: '', also: '', description: '' });
  const set = (patch: Partial<typeof f>) => setF({ ...f, ...patch });
  const list = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);
  const def: PredicateDef = { subject: f.subject.trim(), ...(f.object.trim() ? { object: f.object.trim() } : {}), ...(f.object.trim() === 'text' && list(f.check).length ? { check: list(f.check) } : {}),
    ...(f.many && f.object.trim() ? { many: true } : {}), ...(f.fresh.trim() ? { fresh_for: f.fresh.trim() } : {}), ...(f.closed ? { closed_when: f.closed } : {}),
    ...(list(f.also).length ? { also_called: list(f.also) } : {}), ...(f.description.trim() ? { description: f.description.trim() } : {}) };
  const { busy, run } = useAction();
  const ok = !!f.name && !!def.subject;
  const save = async () => { if (await run(() => api.a('create_predicate', { scope, name: f.name, def }), 'Predicate saved')) onDone(); };
  return <Modal title="New predicate" onClose={onClose} foot={<Save onClose={onClose} ok={ok} busy={busy} save={save} />}>
    <Field label="Name" hint="reads like: checkout depends_on payments"><input className="input mono" value={f.name} onChange={(e) => set({ name: slug(e.target.value) })} placeholder="depends_on" /></Field>
    <div className="grid g2"><Field label="About a" hint="a kind of thing"><input className="input" value={f.subject} onChange={(e) => set({ subject: e.target.value })} placeholder="service" /></Field>
      <Field label="And a" hint="empty: yes or no"><input className="input" list="predicate-types" value={f.object} onChange={(e) => set({ object: e.target.value })} placeholder="service, text, numeric" /></Field></div>
    <datalist id="predicate-types"><option value="text" /><option value="numeric" /><option value="boolean" /></datalist>
    {f.object.trim() === 'text' && <Field label="Allowed values" hint="optional, comma-separated"><input className="input" value={f.check} onChange={(e) => set({ check: e.target.value })} placeholder="up, down" /></Field>}
    {f.object.trim() && <Check2 checked={f.many} onChange={(many) => set({ many })} label="Can have many values" hint="Otherwise a new value replaces the old one" />}
    <div className="grid g2"><Field label="Fresh for" hint="optional"><input className="input" value={f.fresh} onChange={(e) => set({ fresh: e.target.value })} placeholder="5 minutes" /></Field>
      <Field label="Closed when" hint="lets rules use not"><select className="select" value={f.closed} onChange={(e) => set({ closed: e.target.value })}><option value="">not closed</option>
        {predicates.filter((p) => !p.binary).map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}</select></Field></div>
    <Field label="Also called" hint="optional, comma-separated"><input className="input" value={f.also} onChange={(e) => set({ also: e.target.value })} placeholder="relies on, needs" /></Field>
    <Field label="Description" hint="agents read it to know when to ask"><input className="input" value={f.description} onChange={(e) => set({ description: e.target.value })} /></Field>
    {ok && <Code sql={nativeSql.predicate(scope, f.name, def)} wrap />}
  </Modal>;
}

function MappingDialog({ scope, predicates, onClose, onDone }: { scope: string; predicates: Predicate[]; onClose: () => void; onDone: () => void }) {
  const tools = (useQuery<any[]>('tools').data ?? []).filter((t) => t.side_effect === 'read');
  const [tool, setTool] = useState(''); const [subject, setSubject] = useState('');
  const [rows, setRows] = useState([{ predicate: '', from: '' }]);
  const params = Object.keys(tools.find((t) => t.name === tool)?.params_schema?.properties ?? {});
  const usable = predicates.filter((p) => !p.inverse_of);
  const fields: FactField[] = rows.filter((r) => r.predicate && r.from.trim()).map((r) => {
    const v = r.from.trim(); const p = usable.find((x) => x.name === r.predicate);
    return v.startsWith('$') ? { predicate: r.predicate, path: v, ...(p?.many ? { each: true } : {}) } : { predicate: r.predicate, value: v === 'true' ? true : v === 'false' ? false : v };
  });
  const { busy, run } = useAction();
  const ok = !!tool && !!subject && fields.length > 0;
  const save = async () => { if (await run(() => api.a('map_tool', { scope, tool, subject, fields }), 'Its results are saved as facts from now on')) onDone(); };
  const set = (i: number, patch: Partial<{ predicate: string; from: string }>) => setRows(rows.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  return <Modal title="Map a tool's results to facts" onClose={onClose} foot={<Save onClose={onClose} ok={ok} busy={busy} save={save} />}>
    <div className="grid g2"><Field label="Tool" hint="one that only reads"><select className="select" value={tool} onChange={(e) => { setTool(e.target.value); setSubject(''); }}><option value="">Choose…</option>{tools.map((t) => <option key={t.name}>{t.name}</option>)}</select></Field>
      <Field label="The facts are about"><select className="select" value={subject} disabled={!tool} onChange={(e) => setSubject(e.target.value)}><option value="">Choose…</option>{params.map((p) => <option key={p} value={`:${p}`}>its argument {p}</option>)}</select></Field></div>
    {rows.map((r, i) => <div key={i} className="grid g2"><Field label={i ? '' : 'Predicate'}><select className="select" aria-label="Predicate" value={r.predicate} onChange={(e) => set(i, { predicate: e.target.value })}><option value="">Choose…</option>{usable.map((p) => <option key={p.name} value={p.name}>{p.form}</option>)}</select></Field>
      <Field label={i ? '' : 'Value'} hint={i ? undefined : 'a path into the result, or true'}><input className="input mono" aria-label="Value" value={r.from} onChange={(e) => set(i, { from: e.target.value })} placeholder="$.status" /></Field></div>)}
    <Btn sm onClick={() => setRows([...rows, { predicate: '', from: '' }])}>Add another</Btn>
    <p className="small muted">For a predicate with many values, the path's values replace the whole set. Results that can't be read are listed under Needs a look.</p>
    {ok && <Code sql={nativeSql.mapTool(scope, tool, subject, fields)} wrap />}
  </Modal>;
}
