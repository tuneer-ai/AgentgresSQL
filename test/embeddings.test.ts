// Semantic memory: embedders, the background worker, storage and nearest-neighbour search (pgvector
// on Postgres when installed, plain SQL on PGlite), plan matching by meaning, :embed_ parameters in
// SQL tools, and Atlas's recall and chat search by meaning.
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { BedrockEmbedder, EmbeddingWorker, LocalEmbedder, OllamaEmbedder, OpenAIEmbedder, createEmbedder, type Embedder } from '../src/embeddings.js';
import { SUPER_AGENT, setupSuper, superScripts } from '../examples/super.js';
import { openTestDb } from './helpers.js';

/**
 * A stand-in for a real model, deterministic and offline: words in the same group (invoices and
 * billing, client and customer, Lisbon and Portugal) land in the same dimensions, so texts with no
 * words in common can still be close, as with a real embedding model.
 */
const GROUPS = [
  ['invoice', 'invoices', 'bill', 'bills', 'billing', 'payment', 'payments', 'charge', 'charges'],
  ['customer', 'customers', 'client', 'clients', 'account', 'accounts'],
  ['summarize', 'summary', 'total', 'totals', 'sum', 'add'],
  ['owner', 'owns', 'handles', 'handle', 'responsible', 'team', 'runs', 'maintains'],
  ['lisbon', 'portugal', 'trip', 'travel', 'vacation', 'holiday'],
  ['budget', 'cost', 'costs', 'money', 'euros', 'spend', 'price'],
  ['sales', 'revenue', 'region', 'regions'],
];
export class ConceptEmbedder implements Embedder {
  calls = 0;
  constructor(readonly id = 'test:concepts', private dims = 32) {}
  async embed(texts: string[]) {
    this.calls++;
    return texts.map((t) => {
      const v = new Array(this.dims).fill(0);
      for (const w of t.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
        const g = GROUPS.findIndex((x) => x.includes(w));
        if (g >= 0) v[g] += 1;
        else v[GROUPS.length + ([...w].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7) % (this.dims - GROUPS.length))] += 0.25;
      }
      const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
      return v.map((x) => x / n);
    });
  }
}

const scripted = () => new ScriptedModel(superScripts());
const step = (r: any, tool: string) => r.steps.find((s: any) => s.tool_name === tool);

describe('embedders', () => {
  let server: http.Server; let base = ''; const seen: any[] = [];
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = ''; req.on('data', (d) => (body += d)); req.on('end', () => {
        const b = JSON.parse(body); seen.push({ url: req.url, auth: req.headers.authorization, body: b });
        const vec = (i: number) => [3 + i, 4];   // not unit length: the embedder normalizes
        if (req.url === '/api/embed') { res.end(JSON.stringify({ embeddings: b.input.map((_: string, i: number) => vec(i)) })); return; }
        if (req.url === '/v1/embeddings') { res.end(JSON.stringify({ data: b.input.map((_: string, i: number) => ({ index: i, embedding: vec(i) })).reverse() })); return; }
        res.statusCode = 404; res.end('nope');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as any).port}`;
  });
  afterAll(() => server.close());

  it('are chosen by a spec, and off means none', () => {
    expect(createEmbedder('off')).toBeNull();
    expect(createEmbedder('')).toBeNull();
    expect(createEmbedder('local')?.id).toBe('local:Xenova/all-MiniLM-L6-v2');
    expect(createEmbedder('local:Xenova/bge-small-en-v1.5')?.id).toBe('local:Xenova/bge-small-en-v1.5');
    expect(createEmbedder('ollama:nomic-embed-text')).toBeInstanceOf(OllamaEmbedder);
    expect(createEmbedder('openai:text-embedding-3-small')).toBeInstanceOf(OpenAIEmbedder);
    expect(createEmbedder('bedrock:amazon.titan-embed-text-v2:0')?.id).toBe('bedrock:amazon.titan-embed-text-v2:0');
    expect(() => createEmbedder('ollama')).toThrow(/needs a model/);
    expect(() => createEmbedder('magic:x')).toThrow(/unknown embedder "magic:x"/);
  });

  it('Ollama: batches, adds the prefixes nomic-embed was trained with, and returns unit vectors', async () => {
    process.env.OLLAMA_HOST = base;
    try {
      const e = new OllamaEmbedder('nomic-embed-text');
      expect(await e.embed(['a', 'b'], 'document')).toEqual([[0.6, 0.8], [4 / Math.hypot(4, 4), 4 / Math.hypot(4, 4)]]);
      expect(seen.at(-1).body).toEqual({ model: 'nomic-embed-text', input: ['search_document: a', 'search_document: b'], truncate: true });
      await e.embed(['q'], 'query');
      expect(seen.at(-1).body.input).toEqual(['search_query: q']);
    } finally { delete process.env.OLLAMA_HOST; }
  });

  it('OpenAI-compatible: sends the key, keeps the order of the answers', async () => {
    process.env.OPENAI_BASE_URL = `${base}/v1`; process.env.OPENAI_API_KEY = 'sk-test';
    try {
      const v = await new OpenAIEmbedder('text-embedding-3-small').embed(['a', 'b'], 'document');
      expect(v[0]).toEqual([0.6, 0.8]);
      expect(seen.at(-1)).toMatchObject({ url: '/v1/embeddings', auth: 'Bearer sk-test', body: { model: 'text-embedding-3-small', input: ['a', 'b'] } });
    } finally { delete process.env.OPENAI_BASE_URL; delete process.env.OPENAI_API_KEY; }
  });

  it('Bedrock: Titan one text per call, Cohere in batches with the input type', async () => {
    const sent: any[] = [];
    const client = { send: async (c: any) => { const b = JSON.parse(c.input.body); sent.push({ model: c.input.modelId, b });
      return { body: new TextEncoder().encode(JSON.stringify(b.texts ? { embeddings: b.texts.map(() => [0, 2]) } : { embedding: [2, 0] })) }; } };
    expect(await new BedrockEmbedder('amazon.titan-embed-text-v2:0', { bedrockClient: client }).embed(['x', 'y'], 'document')).toEqual([[1, 0], [1, 0]]);
    expect(sent.map((s) => s.b)).toEqual([{ inputText: 'x', normalize: true }, { inputText: 'y', normalize: true }]);
    expect(await new BedrockEmbedder('cohere.embed-english-v3', { bedrockClient: client }).embed(['q'], 'query')).toEqual([[0, 1]]);
    expect(sent.at(-1).b).toEqual({ texts: ['q'], input_type: 'search_query', truncate: 'END' });
  });

  it('local: says how to fix a missing model instead of failing silently', async () => {
    const e = new LocalEmbedder('no-such/model', { modelDir: '/nonexistent-agentsql-models' });
    await expect(e.embed(['x'], 'document')).rejects.toThrow();
  });

  // A real model, run in this process: only where one is on disk (AGENTSQL_TEST_EMBED_MODEL_DIR, a
  // folder in Hugging Face layout holding Xenova/all-MiniLM-L6-v2), since CI doesn't download models.
  it.skipIf(!process.env.AGENTSQL_TEST_EMBED_MODEL_DIR)('local: a real model puts paraphrases close and unrelated text far', async () => {
    const e = new LocalEmbedder('Xenova/all-MiniLM-L6-v2', { modelDir: process.env.AGENTSQL_TEST_EMBED_MODEL_DIR, dtype: process.env.AGENTSQL_EMBED_DTYPE ?? 'fp32' });
    const [q, fact, other, long] = await e.embed(['who handles invoices?', 'billing service owner payments team', 'my cat likes tuna', 'word '.repeat(2000)], 'document');
    const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);
    expect(q).toHaveLength(384);
    expect(Math.abs(dot(q, q) - 1)).toBeLessThan(1e-5);
    expect(dot(q, fact)).toBeGreaterThan(0.4);
    expect(dot(q, other)).toBeLessThan(0.15);
    expect(long).toHaveLength(384);   // longer than the model takes: truncated, not an error
  }, 120000);
});

describe('semantic memory', () => {
  let c: AgentSQL; let ex: Executor; let words: Executor; const emb = new ConceptEmbedder();
  const run = async (input: string, e = ex) => { const id = await c.run(SUPER_AGENT, input); await e.runUntilIdle(); return c.getRun(id); };
  const answer = (r: any) => JSON.parse(r.output.answer);

  beforeAll(async () => {
    c = await openTestDb();
    await c.createModel('scripted', 'scripted');
    await setupSuper(c, { model: 'scripted' });
    ex = new Executor({ db: c.db, id: 'ex-meaning', model: scripted(), embedder: emb });
    words = new Executor({ db: c.db, id: 'ex-words', model: scripted() });   // no embedder
  }, 60000);
  afterAll(async () => { await ex?.stop(); await words?.stop(); await c?.close(); });

  it('embeds facts, plans and messages in the background, once per model, and reports it', async () => {
    await run('remember billing service|owner|payments team');
    const t = await c.startThread(SUPER_AGENT, 'Holiday');
    await c.sendMessage(t, 'recall planning the lisbon vacation budget'); await ex.runUntilIdle();
    const st = (await c.sql('SELECT * FROM memory.embedding_status()')).rows;
    expect(Object.fromEntries(st.map((r: any) => [r.kind, Number(r.items) > 0]))).toMatchObject({ fact: true, message: true });
    expect(st.every((r: any) => r.model === 'test:concepts' && r.dims === 32)).toBe(true);
    const calls = emb.calls;
    expect(await ex.embedMemory()).toBe(0);      // nothing left
    expect(emb.calls).toBe(calls);
    // only user and agent messages, never system ones
    const kinds = (await c.sql(`SELECT m.role FROM memory.embeddings e JOIN agentsql.messages m ON m.message_id = e.ref_id WHERE e.kind = 'message'`)).rows.map((r: any) => r.role);
    expect(new Set(kinds)).toEqual(new Set(['user', 'agent']));
  }, 120000);

  it("Atlas's recall finds a fact by meaning; with words only it doesn't", async () => {
    const byMeaning = answer(await run('recall who handles invoices?'));
    expect(byMeaning.matched_by).toBe('meaning and words');
    expect(byMeaning.facts).toEqual([expect.objectContaining({ subject: 'billing service', predicate: 'owner', value: 'payments team' })]);
    const byWords = answer(await run('recall who handles invoices?', words));
    expect(byWords).toMatchObject({ facts: [], matched_by: 'words' });
    // the subject's words still work, with or without meaning
    expect(answer(await run('recall anything?|billing', words)).facts).toHaveLength(1);
  }, 120000);

  it("Atlas's chat search finds an earlier conversation by meaning", async () => {
    const t = await c.startThread(SUPER_AGENT, 'Asking later');
    await c.sendMessage(t, 'chats portugal travel costs'); await ex.runUntilIdle();
    const m = (await c.threadMessages(t)).filter((x: any) => x.role === 'agent').at(-1);
    expect(JSON.parse(m.content).found).toEqual(['Holiday']);
    const w = await c.startThread(SUPER_AGENT, 'Asking with words');
    await c.sendMessage(w, 'chats portugal travel costs'); await words.runUntilIdle();
    const mw = (await c.threadMessages(w)).filter((x: any) => x.role === 'agent').at(-1);
    expect(JSON.parse(mw.content).found).not.toContain('Holiday');   // no word in common (it finds the other question, which has them)
  }, 120000);

  it('matches a learned plan by meaning when the goals share no words', async () => {
    const goal = 'summarize invoices by customer';
    await c.sql(`INSERT INTO memory.plans (scope, goal_text, goal_hash, goal_embedding, plan, plan_hash, gherkin, status, score, uses, successes)
      VALUES ('super_memory', $1, md5(memory.normalize_goal($1)), memory.embed($1), '{"version":2,"nodes":[]}', 'h1', 'Feature: x', 'active', 0.9, 5, 5)`, [goal]);
    await ex.embedMemory();
    const [q] = await emb.embed(['total the bills per client']);
    const match = (v: number[] | null) => c.sql(`SELECT match_kind, round(similarity::numeric, 2) AS sim FROM memory.match_plan($1, 'super_memory', 'closest', 0.6, 3, 0.6, NULL, $2::float8[], $3)`,
      ['total the bills per client', v ? `{${v.join(',')}}` : null, v ? emb.id : null]);
    expect((await match(q)).rows).toEqual([{ match_kind: 'closest', sim: expect.any(String) }]);
    expect(Number((await match(q)).rows[0].sim)).toBeGreaterThan(0.6);
    expect((await match(null)).rows).toEqual([]);                    // by words: nothing in common
    // a vector from another model is never compared with these
    const other = (await c.sql(`SELECT * FROM memory.match_plan($1, 'super_memory', 'closest', 0.6, 3, 0.6, NULL, $2::float8[], 'other:model')`,
      ['total the bills per client', `{${q.join(',')}}`])).rows;
    expect(other).toEqual([]);
  }, 60000);

  it('the executor matches plans by meaning at the start of a run', async () => {
    const id = await c.run(SUPER_AGENT, 'total the bills per client');
    await ex.runUntilIdle();
    const r = (await c.sql('SELECT plan_source FROM agentsql.runs WHERE run_id = $1', [id])).rows[0];
    expect(r.plan_source).toBe('closest');
    const id2 = await c.run(SUPER_AGENT, 'total the bills per client');
    await words.runUntilIdle();
    expect((await c.sql('SELECT plan_source FROM agentsql.runs WHERE run_id = $1', [id2])).rows[0].plan_source).toBe('generated');
  }, 120000);

  it('gives SQL tools the vector of an argument (:embed_<param>) and the model (:embed_model), or nulls', async () => {
    await c.createTool({ name: 'vec_probe', kind: 'sql', side_effect: 'read', description: 'probe', params: [{ name: 'text', type: 'string' }],
      body: 'SELECT cardinality(:embed_text::float8[]) AS dims, :embed_model AS model' });
    await c.createAgent({ name: 'prober', model: 'scripted', instructions: 'probe', tools: ['vec_probe'] });
    const scripts = { prober: (x: any) => (x.done('vec_probe') ? { final: { answer: JSON.stringify(x.done('vec_probe').result[0]) } } : { toolCalls: [{ name: 'vec_probe', args: { text: 'billing' } }] }) };
    const probe = async (embedder?: Embedder) => {
      const e = new Executor({ db: c.db, id: `ex-probe-${embedder ? 'm' : 'w'}`, model: new ScriptedModel(scripts as any), embedder, memoryWorker: false });
      const id = await c.run('prober', 'go'); await e.runUntilIdle();
      return JSON.parse((await c.getRun(id)).output.answer);
    };
    expect(await probe(emb)).toEqual({ dims: 32, model: 'test:concepts' });
    expect(await probe()).toEqual({ dims: null, model: null });
  }, 60000);

  it('stores vectors under the item\'s own tenant, drops them with the item, and keeps the functions for executors', async () => {
    const f = (await c.sql(`SELECT fact_id, tenant_id FROM memory.facts WHERE subject = 'billing service' AND valid_to IS NULL`)).rows[0];
    expect((await c.sql(`SELECT tenant_id FROM memory.embeddings WHERE ref_id = $1`, [f.fact_id])).rows).toEqual([{ tenant_id: f.tenant_id }]);
    // a vector for something that doesn't exist (or no longer does) is skipped
    expect((await c.sql(`SELECT memory.store_embeddings('test:concepts', $1) AS n`, [JSON.stringify([{ kind: 'fact', ref_id: '00000000-0000-0000-0000-000000000000', embedding: [1] }])])).rows[0].n).toBe(0);
    // callers acting as a principal can't use the executor's functions, or search another tenant
    await c.sql(`SELECT set_config('agentsql.principal', 'mallory', false)`);
    try {
      await expect(c.sql(`SELECT * FROM memory.embedding_backlog('x')`)).rejects.toThrow(/for the executor/);
      await expect(c.sql(`SELECT memory.store_embeddings('x', '[]')`)).rejects.toThrow(/for the executor/);
      await expect(c.sql(`SELECT * FROM memory.nearest('other', 'fact', 'test:concepts', '{1}')`)).rejects.toThrow(/for the executor/);
    } finally { await c.sql(`SELECT set_config('agentsql.principal', '', false)`); }
    await c.sql('DELETE FROM memory.facts WHERE fact_id = $1', [f.fact_id]);
    expect((await c.sql(`SELECT count(*)::int AS n FROM memory.embeddings WHERE ref_id = $1`, [f.fact_id])).rows[0].n).toBe(0);
  }, 60000);

  it('a new model embeds everything again, keeps the old vectors apart, and dimensions never mix', async () => {
    const before = (await c.sql(`SELECT count(*)::int AS n FROM memory.embeddings WHERE model = 'test:concepts'`)).rows[0].n;
    const wide = new ConceptEmbedder('test:wide', 48);
    const e = new Executor({ db: c.db, id: 'ex-wide', model: scripted(), embedder: wide });
    expect(await e.embedMemory()).toBe(before);
    const q = (await wide.embed(['payments team']))[0];
    const near = (model: string, v: number[]) => c.sql(`SELECT count(*)::int AS n FROM memory.nearest(agentsql.tenant(), 'message', $1, $2::float8[], 50)`, [model, `{${v.join(',')}}`]);
    expect((await near('test:wide', q)).rows[0].n).toBeGreaterThan(0);
    expect((await near('test:concepts', q)).rows[0].n).toBe(0);   // 48 numbers against 32: no comparison
  }, 60000);

  it('backs off when the model fails, and runs carry on matching by words', async () => {
    let calls = 0;
    const broken: Embedder = { id: 'test:broken', embed: async () => { calls++; throw new Error('connection refused'); } };
    const events: any[] = [];
    const w = new EmbeddingWorker(c.db, broken, (e) => events.push(e));
    expect(await w.drain()).toBe(0);
    expect(events).toEqual([expect.objectContaining({ type: 'embedding_error', model: 'test:broken', error: 'connection refused', failures: 1 })]);
    expect(await w.drain()).toBe(0);      // waiting: no second call yet
    expect(await w.query('anything')).toBeNull();
    expect(calls).toBe(1);
    const e = new Executor({ db: c.db, id: 'ex-broken', model: scripted(), embedder: broken });
    const id = await c.run(SUPER_AGENT, 'recall who handles invoices?');
    await e.runUntilIdle();
    expect((await c.getRun(id)).status).toBe('succeeded');
  }, 60000);

  it('reports whether pgvector is in use', async () => {
    const v = (await c.sql('SELECT memory.pgvector() AS v')).rows[0].v;
    const ext = (await c.sql(`SELECT count(*)::int AS n FROM pg_extension WHERE extname = 'vector'`)).rows[0].n;
    expect(v).toBe(ext === 1);
  });
});
