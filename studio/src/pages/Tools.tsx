import { useEffect, useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { api } from '../api';
import { nativeSql } from '@lib/native-sql';
import { Badge, Btn, CodeEditor, Code, Empty, ErrorBox, Field, FieldsEditor, KindBox, KIND_LABEL, PageHead, Seg, Spinner, fromParams, go, href, parseJson, toParams, useAction, useQuery, type FieldRow } from '../ui';

const KINDS: { kind: string; title: string; desc: string }[] = [
  { kind: 'sql', title: 'SQL query', desc: 'Read or write your tables. Runs inside Postgres; :name binds an argument.' },
  { kind: 'code', title: 'Sandboxed code', desc: 'Python or JavaScript with no network or files. Fixed code, or code the model writes.' },
  { kind: 'function', title: 'Your function', desc: 'Your code behind an HTTP endpoint (signed requests), an AWS Lambda function, or a local command.' },
  { kind: 'http', title: 'HTTP API', desc: 'Call an existing REST API directly, with secrets in headers.' },
  { kind: 'mcp', title: 'MCP tool', desc: 'A tool on an MCP server that the executor connects to.' },
  { kind: 'agent', title: 'Another agent', desc: 'Delegate to a specialist agent; it runs as a subagent.' },
];

export function Tools() {
  const { data, loading, error } = useQuery<any[]>('tools');
  const [kind, setKind] = useState('all');
  const list = (data ?? []).filter((t) => kind === 'all' || t.kind === kind);
  return <div className="page wide">
    <PageHead title="Tools & integrations" sub="What agents can use. Internal tools run in the database or a sandbox; external ones call your services, APIs and MCP servers."
      actions={<Btn kind="primary" icon={<Plus size={15} />} onClick={() => go('tools/new')}>New tool</Btn>} />
    <ErrorBox error={error} />
    <div className="mb"><Seg value={kind} onChange={setKind} options={[{ value: 'all', label: `All ${data?.length ?? ''}` }, ...KINDS.map((k) => ({ value: k.kind, label: `${KIND_LABEL[k.kind]} ${(data ?? []).filter((t) => t.kind === k.kind).length || ''}` }))]} /></div>
    {loading && !data ? <Spinner /> : !list.length ? <Empty title="No tools here yet"><div className="mt"><Btn kind="primary" onClick={() => go(`tools/new${kind !== 'all' ? `/${kind}` : ''}`)}>New tool</Btn></div></Empty> :
      <div className="grid g3">{list.map((t) => <div key={t.name} className="tile" onClick={() => go(`tools/${t.name}`)}>
        <div className="t-head"><KindBox kind={t.kind} /><span className="mono ellipsis">{t.name}</span><span className="muted small" style={{ marginLeft: 'auto', fontWeight: 400 }}>v{t.version}</span></div>
        <div className="t-desc">{t.description}</div>
        <div className="t-foot"><Badge>{KIND_LABEL[t.kind]}</Badge>{t.side_effect === 'write' && <Badge kind="warn">write</Badge>}{t.idempotency === 'key' && <Badge>idempotent</Badge>}
          {t.built_by_agent && <Badge kind="info">built by {t.built_by_agent}</Badge>}
          <span style={{ marginLeft: 'auto' }}>{t.used_by?.length ? `used by ${t.used_by.join(', ')}` : t.unlocked_by?.length ? `via ${t.unlocked_by.join(', ')}` : t.built_by_agent ? '' : 'unused'}</span></div>
      </div>)}</div>}
  </div>;
}

type Form = { name: string; kind: string; description: string; params: FieldRow[]; body: string; side_effect: string; idempotency: string; timeout_ms: string; retries: string;
  max_result_bytes: string; select: string; language: string; codeMode: string; fnTarget: string; url: string; method: string; signing_secret: string; headers: string; lambda: string;
  command: string; cwd: string; env: string; server: string; mcpTool: string; idempotency_arg: string; agent: string; reqBody: string };
const blank = (kind = 'sql'): Form => ({ name: '', kind, description: '', params: [], body: '', side_effect: 'read', idempotency: 'none', timeout_ms: '', retries: '', max_result_bytes: '', select: '',
  language: 'python', codeMode: 'model', fnTarget: 'http', url: '', method: kind === 'http' ? 'GET' : 'POST', signing_secret: 'env:TOOL_SIGNING_KEY', headers: '', lambda: '', command: '', cwd: '', env: '',
  server: '', mcpTool: '', idempotency_arg: '', agent: '', reqBody: '' });

export function ToolBuilder({ name, kind: kindIn }: { name?: string; kind?: string }) {
  const tools = useQuery<any[]>('tools');
  const agents = useQuery<any[]>('agents').data ?? [];
  const existing = name ? tools.data?.find((t) => t.name === name) : undefined;
  const [f, setF] = useState<Form>(blank(kindIn));
  useEffect(() => {
    if (!existing) return;
    const t = existing.target ?? {};
    setF({ ...blank(existing.kind), name: existing.name, description: existing.description ?? '', params: fromParams(existing.params), body: existing.body ?? '',
      side_effect: existing.side_effect, idempotency: existing.idempotency, timeout_ms: String(existing.timeout_ms ?? ''), retries: String(existing.retry?.max_attempts ?? ''),
      max_result_bytes: String(existing.max_result_bytes ?? ''), select: (t.select ?? []).join(', '), language: existing.sandbox?.language ?? 'javascript', codeMode: existing.body ? 'fixed' : 'model',
      fnTarget: t.lambda ? 'lambda' : t.command ? 'command' : 'http', url: t.http?.url ?? t.url ?? '', method: t.http?.method ?? t.method ?? (existing.kind === 'http' ? 'GET' : 'POST'),
      signing_secret: t.http?.signing_secret ?? '', headers: t.headers || t.http?.headers ? JSON.stringify(t.headers ?? t.http?.headers, null, 2) : '', lambda: t.lambda ?? '',
      command: t.command ?? '', cwd: t.cwd ?? '', env: t.env ? JSON.stringify(t.env, null, 2) : '', server: t.server ?? '', mcpTool: t.tool ?? '', idempotency_arg: t.idempotency_arg ?? '',
      agent: t.agent ?? '', reqBody: t.body ? JSON.stringify(t.body, null, 2) : '' });
  }, [existing?.name, existing?.version]);
  const set = (p: Partial<Form>) => setF((x) => ({ ...x, ...p }));

  const { def, err } = useMemo((): { def: any; err?: string } => {
    try {
      const sel = f.select.split(',').map((s) => s.trim()).filter(Boolean);
      let target: any;
      if (f.kind === 'function') target = f.fnTarget === 'lambda' ? { lambda: f.lambda } : f.fnTarget === 'command'
        ? { command: f.command, ...(f.cwd ? { cwd: f.cwd } : {}), ...(f.env.trim() ? { env: parseJson(f.env, 'env') } : {}) }
        : { http: { url: f.url, method: f.method, ...(f.signing_secret ? { signing_secret: f.signing_secret } : {}), ...(f.headers.trim() ? { headers: parseJson(f.headers, 'headers') } : {}) } };
      if (f.kind === 'http') target = { url: f.url, method: f.method, ...(f.headers.trim() ? { headers: parseJson(f.headers, 'headers') } : {}), ...(f.reqBody.trim() ? { body: parseJson(f.reqBody, 'body') } : {}) };
      if (f.kind === 'mcp') target = { server: f.server, tool: f.mcpTool || f.name, ...(f.idempotency_arg ? { idempotency_arg: f.idempotency_arg } : {}) };
      if (f.kind === 'agent') target = { agent: f.agent };
      if (sel.length && target && ['http', 'function'].includes(f.kind)) target.select = sel;
      if (sel.length && target && f.kind === 'mcp') target.select = sel;
      const d: any = { name: f.name.trim(), kind: f.kind, description: f.description, params: toParams(f.params) };
      if (f.kind === 'sql' || (f.kind === 'code' && f.codeMode === 'fixed')) d.body = f.body;
      if (target) d.target = target;
      if (f.side_effect === 'write') d.side_effect = 'write';
      if (f.idempotency !== 'none') d.idempotency = f.idempotency;
      if (f.timeout_ms) d[f.kind === 'code' ? '_t' : 'timeout_ms'] = Number(f.timeout_ms);
      if (f.kind === 'code') { d.sandbox = { language: f.language, ...(f.timeout_ms ? { timeout_ms: Number(f.timeout_ms) } : {}) }; delete d._t; }
      if (f.retries) d.retry = { max_attempts: Number(f.retries), base_ms: 200 };
      if (f.max_result_bytes !== '') d.max_result_bytes = Number(f.max_result_bytes);
      return { def: d };
    } catch (e: any) { return { def: null, err: e.message }; }
  }, [f]);
  // model-written code: make sure there's a `code` parameter
  useEffect(() => { if (f.kind === 'code' && f.codeMode === 'model' && !f.params.some((p) => p.name === 'code'))
    set({ params: [{ name: 'code', type: 'string', required: true, description: f.language === 'python' ? 'Python; the value of the last expression is the result' : 'JavaScript; the last expression is the result', enum: '' }, ...f.params] }); }, [f.kind, f.codeMode, f.language]);

  const { busy, run } = useAction();
  const save = async () => { if (!def) return; const r = await run(() => api.a('create_tool', def), existing ? 'New version saved' : 'Tool created'); if (r) go(`tools/${def.name}`); };
  if (name && tools.loading && !tools.data) return <Spinner />;
  const k = f.kind;
  return <div className="page wide">
    <PageHead title={existing ? <span className="row"><KindBox kind={existing.kind} />{existing.name}<span className="muted" style={{ fontWeight: 400, fontSize: 15 }}>v{existing.version}</span></span> : 'New tool'}
      sub={existing ? <>{existing.built_by_agent && <>Built by agent <a href={href(`agents/${existing.built_by_agent}`)}>{existing.built_by_agent}</a>{existing.built_in_run && <> in <a href={href(`runs/${existing.built_in_run}`)}>run {String(existing.built_in_run).slice(0, 8)}</a></>}; it's in the feed, where any agent's run can find and use it. </>}
        {existing.used_by?.length ? `Used by ${existing.used_by.join(', ')}. ` : existing.built_by_agent ? '' : 'Not used by any agent yet. '}{existing.unlocked_by?.length ? `Unlocked by skill ${existing.unlocked_by.join(', ')}. ` : ''}Saving makes a new version.</> : 'Pick what kind of tool it is, describe it for the model, and say what it changes.'} />
    {!existing && <div className="grid g3 mb">{KINDS.map((x) => <div key={x.kind} className="tile" style={{ minHeight: 0, borderColor: k === x.kind ? 'var(--accent-ring)' : undefined }} onClick={() => setF({ ...blank(x.kind), name: f.name, description: f.description, params: f.params })}>
      <div className="t-head"><KindBox kind={x.kind} />{x.title}</div><div className="t-desc">{x.desc}</div></div>)}</div>}
    <div className="split">
      <div className="stack">
        <div className="card">
          <div className="grid g2"><Field label="Name"><input className="input mono" value={f.name} disabled={!!existing} onChange={(e) => set({ name: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_') })} placeholder="get_service" /></Field>
            <Field label="Kind"><input className="input" value={KIND_LABEL[k]} disabled /></Field></div>
          <Field label="Description" hint="the model reads this: what it does, when to use it, when not to"><textarea className="textarea" value={f.description} onChange={(e) => set({ description: e.target.value })} /></Field>
          <h3>Parameters</h3><div className="muted small mb">The model fills these in; the gate checks types, required fields and allowed values before anything runs.</div>
          <FieldsEditor rows={f.params} onChange={(params) => set({ params })} />
        </div>

        <div className="card">
          <h2>{k === 'sql' ? 'Query' : k === 'code' ? 'Code' : k === 'agent' ? 'Agent' : k === 'mcp' ? 'MCP server' : 'Endpoint'}</h2>
          {k === 'sql' && <Field label="SQL" hint=":name binds the parameter of that name"><CodeEditor lang="sql" style={{ minHeight: 140 }} value={f.body} onChange={(v) => set({ body: v })} placeholder="SELECT name, tier, runbook FROM services WHERE name = :name" /></Field>}
          {k === 'code' && <>
            <div className="row mb"><Seg value={f.language} onChange={(language) => set({ language })} options={[{ value: 'python', label: 'Python' }, { value: 'javascript', label: 'JavaScript' }]} />
              <Seg value={f.codeMode} onChange={(codeMode) => set({ codeMode })} options={[{ value: 'model', label: 'The model writes the code' }, { value: 'fixed', label: 'Fixed code' }]} /></div>
            {f.codeMode === 'fixed' ? <Field label="Code" hint={f.language === 'python' ? 'arguments in args (and input); the last expression is the result' : 'arguments in input; the last expression is the result'}>
              <CodeEditor lang={f.language === 'python' ? 'python' : 'javascript'} style={{ minHeight: 140 }} value={f.body} onChange={(v) => set({ body: v })} placeholder={f.language === 'python' ? 'import statistics\nstatistics.mean(args["xs"])' : 'input.xs.reduce((a, b) => a + b, 0)'} /></Field>
              : <div className="muted small">The model passes its code in the <span className="mono">code</span> parameter. No network, files or processes; time and memory are limited.</div>}
          </>}
          {k === 'function' && <>
            <div className="mb"><Seg value={f.fnTarget} onChange={(fnTarget) => set({ fnTarget })} options={[{ value: 'http', label: 'HTTP endpoint' }, { value: 'lambda', label: 'AWS Lambda' }, { value: 'command', label: 'Local command (dev)' }]} /></div>
            {f.fnTarget === 'http' && <><div className="grid g2"><Field label="URL"><input className="input mono" value={f.url} onChange={(e) => set({ url: e.target.value })} placeholder="https://ops.internal/restart" /></Field>
              <Field label="Signing secret" hint="env:VAR on the executor; your endpoint verifies the signature"><input className="input mono" value={f.signing_secret} onChange={(e) => set({ signing_secret: e.target.value })} /></Field></div>
              <div className="info-box small">Your endpoint receives <span className="mono">{'{tool, args, run_id, step_id, idempotency_key, sandbox}'}</span> and answers <span className="mono">{'{"result": …}'}</span> or <span className="mono">{'{"error": {"message": …, "retryable": false}}'}</span>. The error message goes to the model, so say what to do next.</div></>}
            {f.fnTarget === 'lambda' && <Field label="Function name or ARN"><input className="input mono" value={f.lambda} onChange={(e) => set({ lambda: e.target.value })} placeholder="arn:aws:lambda:us-east-1:123456789012:function:agentsql-tool-…" /></Field>}
            {f.fnTarget === 'command' && <><div className="grid g2"><Field label="Command"><input className="input mono" value={f.command} onChange={(e) => set({ command: e.target.value })} placeholder="python3 handler.py" /></Field>
              <Field label="Working directory"><input className="input mono" value={f.cwd} onChange={(e) => set({ cwd: e.target.value })} /></Field></div>
              <Field label="Environment" hint='JSON; values may be "env:VAR" references'><CodeEditor lang="json" value={f.env} onChange={(v) => set({ env: v })} placeholder={'{"CRM_TOKEN": "env:CRM_TOKEN"}'} /></Field>
              <div className="info-box small">Development only: the executor must be started with <span className="mono">--allow-local-functions</span>. The process gets PATH, HOME and the variables above, not the executor's keys.</div></>}
          </>}
          {k === 'http' && <>
            <div className="grid" style={{ gridTemplateColumns: '120px 1fr' }}><Field label="Method"><select className="select" value={f.method} onChange={(e) => set({ method: e.target.value })}>{['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => <option key={m}>{m}</option>)}</select></Field>
              <Field label="URL" hint="{{name}} fills in an argument (URL-encoded)"><input className="input mono" value={f.url} onChange={(e) => set({ url: e.target.value })} placeholder="https://api.github.com/repos/{{owner}}/{{repo}}" /></Field></div>
            <Field label="Headers" hint="JSON; {{env:VAR}} fills in a secret from the executor's environment (headers only)"><CodeEditor lang="json" value={f.headers} onChange={(v) => set({ headers: v })} placeholder={'{"authorization": "Bearer {{env:GITHUB_TOKEN}}"}'} /></Field>
            {f.method !== 'GET' && <Field label="Body" hint="JSON template; empty sends the arguments"><CodeEditor lang="json" value={f.reqBody} onChange={(v) => set({ reqBody: v })} /></Field>}
          </>}
          {k === 'mcp' && <><div className="grid g3"><Field label="Server" hint="a name in the executor's MCP config"><input className="input mono" value={f.server} onChange={(e) => set({ server: e.target.value })} placeholder="notify" /></Field>
            <Field label="Tool on the server"><input className="input mono" value={f.mcpTool} onChange={(e) => set({ mcpTool: e.target.value })} placeholder={f.name || 'post_message'} /></Field>
            <Field label="Idempotency argument" hint="optional"><input className="input mono" value={f.idempotency_arg} onChange={(e) => set({ idempotency_arg: e.target.value })} placeholder="idempotency_key" /></Field></div>
            <div className="info-box small">The server is configured where the executor runs (<span className="mono">--mcp mcp.json</span>): a command it starts, or a URL. Parameters should match the MCP tool's input schema.</div></>}
          {k === 'agent' && <Field label="Agent to call"><select className="select" value={f.agent} onChange={(e) => set({ agent: e.target.value })}><option value="">Choose…</option>{agents.map((a) => <option key={a.name}>{a.name}</option>)}</select></Field>}
        </div>

        <div className="card">
          <h2>Safety and limits</h2>
          <div className="grid g2">
            <Field label="Side effect"><Seg value={f.side_effect} onChange={(side_effect) => set({ side_effect })} options={[{ value: 'read', label: 'Reads only' }, { value: 'write', label: 'Changes something' }]} /></Field>
            <Field label="Idempotency" hint={f.idempotency === 'key' ? 'your tool de-duplicates on the idempotency key' : undefined}>
              <Seg value={f.idempotency} onChange={(idempotency) => set({ idempotency })} options={[{ value: 'none', label: 'None' }, { value: 'key', label: 'Key' }, { value: 'natural', label: 'Natural' }]} /></Field>
          </div>
          {f.side_effect === 'write' && f.idempotency === 'none' && <div className="info-box small mb">A write without idempotency isn't retried after a crash: its outcome is reported as uncertain. Use <b>Key</b> if your system can de-duplicate.</div>}
          <div className="grid g4">
            <Field label="Timeout" hint="ms"><input className="input" value={f.timeout_ms} onChange={(e) => set({ timeout_ms: e.target.value })} placeholder={k === 'code' ? '2000' : '60000'} /></Field>
            <Field label="Attempts" hint="for passing errors"><input className="input" value={f.retries} onChange={(e) => set({ retries: e.target.value })} placeholder="3" /></Field>
            <Field label="Max result" hint="bytes; 0 = no cap"><input className="input" value={f.max_result_bytes} onChange={(e) => set({ max_result_bytes: e.target.value })} placeholder="32768" /></Field>
            {['http', 'function', 'mcp'].includes(k) && <Field label="Keep only fields" hint="comma separated"><input className="input mono" value={f.select} onChange={(e) => set({ select: e.target.value })} placeholder="status, author.login" /></Field>}
          </div>
        </div>
      </div>
      <div className="sticky stack">
        <div className="card">
          <div className="card-head"><h3>SQL</h3><span className="muted small">what saving runs</span></div>
          <ErrorBox error={err} />
          {def && <Code sql={nativeSql.tool({ ...def, name: def.name || "my_tool" })} wrap />}
          <div className="row mt"><Btn kind="primary" disabled={busy || !def || !f.name || !f.description} onClick={() => void save()}>{existing ? 'Save new version' : 'Create tool'}</Btn><Btn onClick={() => history.back()}>Cancel</Btn></div>
        </div>
        {existing?.used_by?.length > 0 && <div className="card"><h3>Used by</h3><div className="row wrap">{existing.used_by.map((a: string) => <a key={a} href={href(`agents/${a}`)}><Badge>{a}</Badge></a>)}</div></div>}
      </div>
    </div>
  </div>;
}
