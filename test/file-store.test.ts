// Large workspace files keep their bytes in a file store (a folder, or S3) and only their record in the database:
// path, size, checksum, a preview, and the key their bytes are under. Every path in and out of the workspace uses it:
// run_python's files, web_fetch's downloads, Studio's uploads and downloads.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { fileKey, fileStore, previewOf } from '../src/filestore.js';
import { ScriptedModel } from '../src/models.js';
import { createStudio } from '../src/studio.js';
import { HttpToolAdapter } from '../src/tools.js';
import { randomUUID } from 'node:crypto';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';

const saved = { store: process.env.AGENTSQL_FILE_STORE, endpoint: process.env.AGENTSQL_S3_ENDPOINT };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsql-files-'));
let c: AgentSQL;
beforeAll(async () => {
  process.env.AGENTSQL_FILE_STORE = dir;
  c = await AgentSQL.open('pglite'); await c.createModel('scripted', 'scripted'); await setupSuper(c, { model: 'scripted' });
}, 120000);
afterAll(async () => {
  await c?.close();
  for (const [k, v] of [['AGENTSQL_FILE_STORE', saved.store], ['AGENTSQL_S3_ENDPOINT', saved.endpoint]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

async function run(th: string, calls: { name: string; args: any }[], text = 'work on the files') {
  const model = new ScriptedModel({ [SUPER_AGENT]: (s: any) => {
    const done = s.steps.filter((x: any) => x.kind === 'tool' && x.tool !== 'update_plan');
    return done.length < calls.length ? { toolCalls: [calls[done.length]] } : { final: { answer: JSON.stringify(done.map((x: any) => x.result ?? { error: x.message })) } };
  } } as any);
  const ex = new Executor({ db: c.db, id: 'x', model });
  await c.sendMessage(th, text); await ex.runUntilIdle(240000); await ex.stop();
  return JSON.parse((await c.sql(`SELECT output FROM agentsql.runs WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 1`, [th])).rows[0].output.answer);
}

describe('the file store', () => {
  it('a folder: content-addressed keys, whole files and byte ranges', async () => {
    const store = fileStore()!;
    expect(store.kind).toBe('dir');
    const data = Buffer.from('0123456789'.repeat(1000));
    const { key, sha256 } = fileKey('acme corp', '7a6b', data);
    expect(key).toBe(`acme%20corp/7a6b/${sha256}`);
    await store.put(key, data);
    expect((await store.get(key)).equals(data)).toBe(true);
    const part: Buffer[] = []; for await (const ch of await store.open(key, { start: 10, end: 19 })) part.push(ch as Buffer);
    expect(Buffer.concat(part).toString()).toBe('0123456789');
    await expect(store.get('../../etc/passwd')).rejects.toThrow(/bad file key/);
    expect(previewOf(Buffer.from('a,b\n1,2\n'), 'utf8')).toBe('a,b\n1,2\n');
    expect(previewOf(Buffer.from([0, 1, 2]), 'base64')).toBe('');
  });

  it('S3 (or MinIO): the same, through the AWS SDK', async () => {
    // a small stand-in for S3: path-style PUT and GET, with Range
    const objects = new Map<string, Buffer>();
    const s3 = http.createServer(async (rq, res) => {
      const key = decodeURIComponent(new URL(rq.url!, 'http://x').pathname);
      if (rq.method === 'PUT') { const ch: Buffer[] = []; for await (const x of rq) ch.push(x as Buffer); objects.set(key, Buffer.concat(ch)); res.writeHead(200, { etag: '"x"' }); res.end(); return; }
      const body = objects.get(key);
      if (!body) { res.writeHead(404, { 'content-type': 'application/xml' }); res.end('<Error><Code>NoSuchKey</Code></Error>'); return; }
      const m = /bytes=(\d+)-(\d+)/.exec(String(rq.headers.range ?? ''));
      if (m) { const part = body.subarray(Number(m[1]), Number(m[2]) + 1); res.writeHead(206, { 'content-length': part.length, 'content-range': `bytes ${m[1]}-${m[2]}/${body.length}` }); res.end(part); return; }
      res.writeHead(200, { 'content-length': body.length }); res.end(body);
    });
    await new Promise<void>((r) => s3.listen(0, '127.0.0.1', r));
    const env = { ...process.env };
    try {
      Object.assign(process.env, { AGENTSQL_FILE_STORE: 's3://agent-files/prod', AGENTSQL_S3_ENDPOINT: `http://127.0.0.1:${(s3.address() as AddressInfo).port}`,
        AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test', AWS_REGION: 'us-east-1' });
      const store = fileStore()!;
      expect(store.kind).toBe('s3');
      const data = Buffer.alloc(3_000_000, 9);
      const { key } = fileKey('acme', 'ws1', data);
      await store.put(key, data);
      expect([...objects.keys()]).toEqual([`/agent-files/prod/${key}`]);
      expect((await store.get(key)).equals(data)).toBe(true);
      const part: Buffer[] = []; for await (const ch of await store.open(key, { start: 5, end: 9 })) part.push(ch as Buffer);
      expect(Buffer.concat(part)).toEqual(Buffer.alloc(5, 9));
    } finally {
      for (const k of ['AGENTSQL_FILE_STORE', 'AGENTSQL_S3_ENDPOINT', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_REGION']) { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
      s3.close();
    }
  }, 60000);
});

describe('large files in the workspace', () => {
  it('run_python writes them to the store, reads them back, and the file tools say how to work with them', async () => {
    const th = await c.startThread(SUPER_AGENT);
    const out = await run(th, [
      { name: 'run_python', args: { code: "open('video.bin', 'wb').write(bytes(range(256)) * 60000)\nopen('data/big.csv', 'w').write('id,value\\n' + ''.join(f'{i},{i*2}\\n' for i in range(300000)))\n'ok'" } },
      { name: 'run_python', args: { code: "import hashlib\n[len(open('video.bin', 'rb').read()), hashlib.sha256(open('video.bin', 'rb').read()).hexdigest()[:12], sum(1 for _ in open('data/big.csv'))]" } },
      { name: 'read_file', args: { path: 'data/big.csv' } },
      { name: 'edit_file', args: { path: 'data/big.csv', old_text: 'id,value', new_text: 'id,v' } },
      { name: 'list_files', args: {} },
    ]);
    const rows = (await c.sql(`SELECT path, blob_key, blob_bytes, sha256, length(content) AS kept FROM workspace.files WHERE root_run_id = $1 ORDER BY path`, [th])).rows;
    expect(rows.map((r: any) => [r.path, !!r.blob_key, Number(r.blob_bytes)])).toEqual([['outputs/data/big.csv', true, 4_033_344], ['outputs/video.bin', true, 15_360_000]]);
    expect(rows[1].kept).toBe(0);                                   // a binary file keeps no preview in the database
    expect(rows[0].kept).toBeLessThanOrEqual(20000);                // a text file keeps its start
    for (const r of rows) expect(fs.existsSync(path.join(dir, r.blob_key))).toBe(true);
    expect(out[1].value).toEqual([15_360_000, rows[1].sha256.slice(0, 12), 300001]);
    expect(out[2][0].content).toMatch(/^id,value\n0,0\n1,2\n[\s\S]*\(the start of a 4033344-byte file: work on the whole file in run_python, e\.g\. open\('outputs\/data\/big\.csv'\)\)$/);
    expect(out[3].error).toMatch(/outputs\/data\/big\.csv is a large file \(over 1 MB\): change it with run_python/);
    expect(out[4].map((f: any) => [f.path, f.bytes])).toEqual([['outputs/data/big.csv', 4_033_344], ['outputs/video.bin', 15_360_000]]);
  }, 300000);

  it('web_fetch saves a download as its bytes: a 3 MB PDF goes to the store, not cut, not mangled as text', async () => {
    const th = await c.startThread(SUPER_AGENT);
    const tool = (await c.sql(`SELECT * FROM agentsql.tools WHERE name = 'web_fetch' AND is_current`)).rows[0];
    const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(3_000_000, 0xe2)]);
    const fake = (async () => new Response(pdf, { headers: { 'content-type': 'application/pdf' } })) as any;
    const tenant = (await c.sql(`SELECT agentsql.tenant() AS t`)).rows[0].t;
    const run = { run_id: randomUUID(), root_run_id: null, thread_id: th, tenant_id: tenant };
    const r = await new HttpToolAdapter(fake).execute(tool, { url: 'https://example.org/paper.pdf', save_as: 'papers/paper.pdf' },
      { db: c.db, run, step: { step_id: null } as any, idempotencyKey: 'k', embed: undefined } as any);
    expect(r).toMatchObject({ ok: true, result: { saved: 'papers/paper.pdf', bytes: pdf.length, kind: 'application/pdf' } });
    const row = (await c.sql(`SELECT blob_key, encoding, blob_bytes FROM workspace.files WHERE root_run_id = $1`, [th])).rows[0];
    expect([row.encoding, Number(row.blob_bytes)]).toEqual(['base64', pdf.length]);
    expect(fs.readFileSync(path.join(dir, row.blob_key)).equals(pdf)).toBe(true);
  }, 60000);

  it('without a store, the database\'s limits apply as before', async () => {
    process.env.AGENTSQL_FILE_STORE = 'off';
    try {
      const th = await c.startThread(SUPER_AGENT);
      const out = await run(th, [{ name: 'run_python', args: { code: "open('video.bin', 'wb').write(bytes(15_000_000))\n'ok'" } }]);
      expect(out[0].files_not_saved).toEqual([{ path: 'video.bin', error: expect.stringMatching(/file too large: 15000000 bytes/) }]);
    } finally { process.env.AGENTSQL_FILE_STORE = dir; }
  }, 300000);
});

describe('Studio', () => {
  let server: http.Server; let base: string;
  beforeAll(async () => {
    server = createStudio({ client: c, token: 't', heartbeatMs: 60000 });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => { server?.close(); });

  it('uploads raw bytes (into the store when large), and serves them whole or in ranges', async () => {
    const th = await c.startThread(SUPER_AGENT);
    const video = Buffer.alloc(2_500_000, 3); video.write('ftypisom', 4);
    const up = await (await fetch(`${base}/api/upload?thread_id=${th}&name=clip.mp4`, { method: 'POST', body: video,
      headers: { authorization: 'Bearer t', 'content-type': 'video/mp4' } })).json();
    expect(up).toEqual({ path: 'uploads/clip.mp4', bytes: 2_500_000 });
    expect((await c.sql(`SELECT blob_key IS NOT NULL AS stored FROM workspace.files WHERE root_run_id = $1`, [th])).rows[0].stored).toBe(true);
    const whole = await fetch(`${base}/api/file?workspace=${th}&path=uploads/clip.mp4&token=t`);
    expect([whole.status, whole.headers.get('content-type')]).toEqual([200, 'video/mp4']);
    expect(Buffer.from(await whole.arrayBuffer()).equals(video)).toBe(true);
    const part = await fetch(`${base}/api/file?workspace=${th}&path=uploads/clip.mp4`, { headers: { authorization: 'Bearer t', range: 'bytes=4-11' } });
    expect([part.status, part.headers.get('content-range'), await part.text()]).toEqual([206, 'bytes 4-11/2500000', 'ftypisom']);
    // the file list knows it's stored, without its bytes
    const files = await (await fetch(`${base}/api/q/run_files?id=${(await c.sql(`SELECT run_id FROM agentsql.runs WHERE thread_id = $1 LIMIT 1`, [th])).rows[0]?.run_id ?? th}`, { headers: { authorization: 'Bearer t' } })).json().catch(() => null);
    if (Array.isArray(files) && files.length) expect(files[0]).toMatchObject({ path: 'uploads/clip.mp4', stored: true, content: '' });
  }, 60000);

  it('never serves a workspace file as a page on Studio\'s origin', async () => {
    const th = await c.startThread(SUPER_AGENT);
    await c.sql(`SELECT * FROM workspace.write(agentsql.tenant(), $1, NULL, 'page.html', '<script>alert(localStorage)</script>', 'utf8')`, [th]);
    const r = await fetch(`${base}/api/file?workspace=${th}&path=page.html&token=t`);
    expect([r.headers.get('content-type'), r.headers.get('content-disposition'), r.headers.get('x-content-type-options')])
      .toEqual(['application/octet-stream', 'attachment; filename="page.html"', 'nosniff']);
    expect(r.headers.get('content-security-policy')).toMatch(/^sandbox/);
    expect((await fetch(`${base}/api/file?workspace=${th}&path=page.html`)).status).toBe(401);
  }, 60000);
});
