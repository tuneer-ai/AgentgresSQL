import { useEffect, useState } from 'react';
import { Download, Upload } from 'lucide-react';
import { api } from '../api';
import { Badge, Btn, Code, ErrorBox, Field, Modal, Seg, Spinner, go, useAction, useInfo, useQuery, useToast } from '../ui';
import { bundleZip, download } from '../bundle';

type Format = 'sql' | 'native' | 'zip';
const FORMATS: { value: Format; label: string }[] = [
  { value: 'sql', label: 'SQL' },
  { value: 'native', label: 'Agentgres' },
  { value: 'zip', label: 'Bundle (.zip)' },
];
const ABOUT: Record<Format, string> = {
  sql: 'Plain Postgres: calls to the Agentgres functions. Runs on any database with the Agentgres schema: psql -f, the SQL console here, or agentsql import.',
  native: 'Agentgres statements (CREATE MODEL, CREATE SKILL, CREATE TOOL, CREATE AGENT, CREATE POLICY): easiest to read and edit. Run it through agentsql-proxy.',
  zip: 'agentsql.json with each skill as a SKILL.md folder. Import it here with Import an agent, or with agentsql import.',
};

/** Export one or more agents, with everything they need, as SQL or a bundle. */
export function ExportDialog({ agents: initial, onClose }: { agents?: string[]; onClose: () => void }) {
  const all = useQuery<any[]>('agents').data ?? [];
  const toast = useToast();
  const [chosen, setChosen] = useState<string[]>(initial ?? []);
  const [format, setFormat] = useState<Format>('sql');
  const [out, setOut] = useState<any>();
  const [err, setErr] = useState<string>();
  const [loading, setLoading] = useState(false);
  const fileBase = chosen.length === 1 ? chosen[0] : 'agents';

  useEffect(() => {
    if (!chosen.length) { setOut(undefined); return; }
    let live = true;
    setLoading(true); setErr(undefined);
    (format === 'zip' ? api.a('export_bundle', { agents: chosen, name: chosen.join('+') }) : api.a('export_sql', { agents: chosen, format }))
      .then((r) => { if (live) setOut(r); }).catch((e) => { if (live) setErr(e.message); }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [chosen.join(','), format]);

  const save = () => {
    if (!out) return;
    if (format === 'zip') download(bundleZip(out), `${fileBase}.agentsql.zip`);
    else download(new Blob([out.sql], { type: 'application/sql' }), `${fileBase}${format === 'native' ? '.agentsql' : ''}.sql`);
    toast(`Downloaded ${fileBase}${format === 'zip' ? '.agentsql.zip' : format === 'native' ? '.agentsql.sql' : '.sql'}`, 'good');
  };
  const counts = out && (format === 'zip'
    ? { agents: out.agents.length, tools: out.tools.length, policies: out.policies.length, skills: out.skills.length }
    : { agents: out.agents, tools: out.tools, policies: out.policies, skills: out.skills });

  return <Modal wide title={initial?.length === 1 ? `Export ${initial[0]}` : 'Export agents'} onClose={onClose}
    foot={<><Btn onClick={onClose}>Close</Btn><Btn kind="primary" icon={<Download size={15} />} disabled={!out || loading} onClick={save}>Download</Btn></>}>
    {!initial?.length && <Field label="Agents" hint="subagents they call come along automatically">
      <div className="row wrap">{all.map((a) => <label key={a.name} className="check" style={{ marginRight: 14 }}>
        <input type="checkbox" checked={chosen.includes(a.name)} onChange={(e) => setChosen(e.target.checked ? [...chosen, a.name] : chosen.filter((x) => x !== a.name))} />{a.name}</label>)}</div>
    </Field>}
    <div className="row mb"><Seg value={format} onChange={setFormat} options={FORMATS} />
      {counts && <span className="muted small">{counts.agents} agent{counts.agents === 1 ? '' : 's'} · {counts.tools} tools · {counts.policies} policies · {counts.skills} skills, plus models and memory scopes</span>}</div>
    <p className="muted small" style={{ marginTop: 0 }}>{ABOUT[format]} Secrets travel as references (env:VAR), never values.</p>
    <ErrorBox error={err} />
    {!chosen.length ? <div className="info-box">Choose at least one agent.</div>
      : loading && !out ? <Spinner />
      : out && format !== 'zip' ? <div style={{ maxHeight: '46vh', overflow: 'auto' }}><Code sql={out.sql} /></div>
      : out ? <div className="info-box">The bundle has {counts.agents} agents, {counts.tools} tools, {counts.policies} policies and {counts.skills} skills.</div> : null}
  </Modal>;
}

/** Run an exported SQL script on this database. */
export function SqlImport({ sql, file, onClose }: { sql: string; file: string; onClose: () => void }) {
  const info = useInfo();
  const toast = useToast();
  const { busy, run } = useAction();
  const [done, setDone] = useState<any>();
  const native = /^\s*(CREATE\s+(OR\s+REPLACE\s+)?(MODEL|TOOL|AGENT|POLICY|SKILL)|ADD\s+TEST|RUN\s+AGENT|ATTACH\s+SKILL)\b/im.test(sql);
  const agents = /^-- Agents: (.*?)\. Exported/m.exec(sql)?.[1]?.split(', ') ?? [];
  const go2 = async () => { const r = await run(() => api.a('import_sql', { sql })); if (r) { setDone(r); toast('Imported', 'good'); } };
  return <Modal wide title={`Import ${file}`} onClose={onClose} foot={done
    ? <><Btn onClick={onClose}>Close</Btn>{done.agents?.length > 0 && <Btn kind="primary" onClick={() => { onClose(); go(`agents/${done.agents.at(-1)}`); }}>Open {done.agents.at(-1)}</Btn>}</>
    : <><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" icon={<Upload size={15} />} disabled={busy || (native && !info?.native_sql)} onClick={() => void go2()}>{busy ? 'Importing…' : 'Run the script'}</Btn></>}>
    {done ? <div className="ok-box">Imported{done.agents?.length ? `: ${done.agents.join(', ')}` : ''}. Tools, agents, policies and skills that already existed got a new version; existing models and memory scopes were kept.</div> : <>
      <div className="row mb">{agents.map((a) => <Badge key={a}>{a}</Badge>)}{native ? <Badge kind="info">Agentgres statements</Badge> : <Badge>SQL</Badge>}</div>
      {native && !info?.native_sql && <div className="err">This script uses Agentgres statements, which need agentsql-proxy: start the studio with --proxy, or export it again as SQL.</div>}
      <p className="muted small">The script runs as one transaction: if anything fails, nothing is changed. Read it first, it runs with the studio's database role.</p>
      <div style={{ maxHeight: '50vh', overflow: 'auto' }}><Code sql={sql} /></div>
    </>}
  </Modal>;
}
