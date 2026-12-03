import { useState } from 'react';
import { Cpu, LogOut, Plus, Trash2 } from 'lucide-react';
import { api, auth } from '../api';
import { nativeSql } from '@lib/native-sql';
import { Badge, Btn, CodeEditor, Code, Empty, Field, Modal, PageHead, parseJson, useAction, useInfo, useQuery } from '../ui';

const PROVIDERS: Record<string, { model: string; secret: string }> = {
  anthropic: { model: 'claude-sonnet-5-5', secret: 'env:ANTHROPIC_API_KEY' },
  bedrock: { model: 'anthropic.claude-sonnet-5-5', secret: '' },
  scripted: { model: 'scripted', secret: '' },
};

export function Settings() {
  const info = useInfo();
  const models = useQuery<any[]>('models');
  const [adding, setAdding] = useState(false);
  const { busy, run } = useAction();
  const del = async (name: string) => { if (confirm(`Delete model ${name}?`)) { await run(() => api.a('delete_model', { name }), 'Model deleted'); void models.reload(); } };
  return <div className="page">
    <PageHead title="Settings" actions={<Btn icon={<LogOut size={15} />} onClick={() => { auth.set(null); location.reload(); }}>Sign out</Btn>} />
    <div className="card mb"><h3>Connection</h3><div className="kv small">
      <span>Tenant</span><span className="mono">{info?.tenant}</span><span>Signed in as</span><span className="mono">{info?.principal}</span>
      <span>Schema version</span><span>{info?.schema_version ?? '—'}</span>
      <span>Executor</span><span>{info?.executor ? <Badge kind="good">running in the studio</Badge> : <Badge>none: start one with agentsql worker, or the studio with --executor</Badge>}</span>
      <span>SQL console</span><span>{info?.native_sql ? <Badge kind="good">SQL and Agentgres statements, through the proxy</Badge> : <Badge>SQL only (start with --proxy for Agentgres statements)</Badge>}</span>
    </div></div>
    <div className="card-head"><h2 style={{ margin: 0 }}>Models</h2><div className="right"><Btn kind="primary" icon={<Plus size={15} />} onClick={() => setAdding(true)}>Add model</Btn></div></div>
    <p className="muted small">A model is a name agents refer to. Keys are never stored: a model points at an environment variable on the machine that runs agents.</p>
    <div className="card flush">{!models.data?.length ? <Empty title="No models">Add one to create agents.</Empty> : <table className="t"><thead><tr><th>Name</th><th>Provider</th><th>Model</th><th>Key</th><th>Used by</th><th /></tr></thead><tbody>
      {models.data.map((m) => <tr key={m.name}><td><Cpu size={14} style={{ verticalAlign: -2, marginRight: 6 }} />{m.name}</td><td>{m.provider}</td><td className="mono small">{m.options?.name ?? m.options?.model_id}</td>
        <td className="mono small">{m.secret_ref ?? <span className="muted">{m.provider === 'anthropic' ? 'ANTHROPIC_API_KEY (default)' : m.provider === 'bedrock' ? 'AWS credentials' : ''}</span>}</td><td className="small">{m.used_by.join(', ') || <span className="muted">nothing</span>}</td>
        <td><button className="icon-btn" disabled={busy || m.used_by.length > 0} title={m.used_by.length ? 'In use: point those agents at another model first' : 'Delete'} onClick={() => void del(m.name)}><Trash2 size={14} /></button></td></tr>)}</tbody></table>}</div>
    {adding && <ModelDialog onClose={() => setAdding(false)} onDone={() => { setAdding(false); void models.reload(); }} />}
  </div>;
}

function ModelDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ name: '', provider: 'anthropic', model: PROVIDERS.anthropic.model, secret: PROVIDERS.anthropic.secret, extra: '{}' });
  const [err, setErr] = useState<string>();
  const { busy, run } = useAction();
  // the provider reads the model id from options.name
  const options = () => ({ name: f.model, ...((parseJson(f.extra, 'Options') as object) ?? {}) });
  let preview = ''; try { preview = nativeSql.model(f.name || '…', f.provider, options(), f.secret || null); } catch { /* invalid JSON */ }
  const save = async () => { try { const o = options(); setErr(undefined); if (await run(() => api.a('create_model', { name: f.name, provider: f.provider, options: o, secret_ref: f.secret || null }), 'Model saved')) onDone(); } catch (e: any) { setErr(e.message); } };
  return <Modal title="Add a model" onClose={onClose} foot={<><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" disabled={busy || !f.name || !f.model} onClick={() => void save()}>Save</Btn></>}>
    {err && <div className="err">{err}</div>}
    <div className="grid g2"><Field label="Name" hint="what agents call it"><input className="input mono" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_') })} placeholder="sonnet" /></Field>
      <Field label="Provider"><select className="select" value={f.provider} onChange={(e) => setF({ ...f, provider: e.target.value, model: PROVIDERS[e.target.value].model, secret: PROVIDERS[e.target.value].secret })}>{Object.keys(PROVIDERS).map((p) => <option key={p}>{p}</option>)}</select></Field></div>
    <Field label="Provider model id"><input className="input mono" value={f.model} onChange={(e) => setF({ ...f, model: e.target.value })} /></Field>
    <Field label="Key" hint="a reference like env:ANTHROPIC_API_KEY, never the key itself"><input className="input mono" value={f.secret} onChange={(e) => setF({ ...f, secret: e.target.value })} /></Field>
    <Field label="More options" hint="JSON: max_tokens, temperature, price_in, price_out, …"><CodeEditor lang="json" value={f.extra} onChange={(v) => setF({ ...f, extra: v })} /></Field>
    {preview && <Code sql={preview} wrap />}
  </Modal>;
}
