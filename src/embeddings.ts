// Embedding models: turn text into vectors that capture meaning, so memory search (facts, learned
// plans, past conversations) can find "who handles invoices?" from "billing service · owner ·
// payments team". The executor embeds; Postgres stores and compares (pgvector when installed).
//
//   local[:<model>]        a small model run in this process (transformers.js, ONNX): no server, no key.
//                          Default Xenova/all-MiniLM-L6-v2; downloaded once, then offline.
//   ollama:<model>         an Ollama server (OLLAMA_HOST, default http://127.0.0.1:11434), e.g. nomic-embed-text
//   openai:<model>         any OpenAI-compatible /embeddings endpoint (OPENAI_BASE_URL, OPENAI_API_KEY)
//   bedrock:<model id>     Amazon Bedrock: Titan Text Embeddings (amazon.titan-embed-text-v2:0) or Cohere Embed
//   off                    no embedder: search matches words only
import type { Db } from './db.js';
const errMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

export type EmbedPurpose = 'document' | 'query';

export interface Embedder {
  /** Stored with every vector; vectors from different models are never compared. */
  readonly id: string;
  /** Unit-length vectors, one per text. */
  embed(texts: string[], purpose: EmbedPurpose): Promise<number[][]>;
}

export interface EmbedderOptions {
  /** local: a folder of models (Hugging Face layout); with it, nothing is downloaded. Env AGENTSQL_EMBED_MODEL_DIR. */
  modelDir?: string;
  /** local: where downloaded models are cached. Env AGENTSQL_EMBED_CACHE_DIR. */
  cacheDir?: string;
  /** local: weights precision: q8 (default, small) or fp32. */
  dtype?: string;
  fetch?: typeof fetch;
  /** bedrock: a client (tests) and region. */
  bedrockClient?: { send(command: any): Promise<any> };
  region?: string;
}

export const DEFAULT_LOCAL_MODEL = 'Xenova/all-MiniLM-L6-v2';

/** Prefixes some models were trained with, so queries and documents land in the right places. */
function prefixer(model: string): (t: string, p: EmbedPurpose) => string {
  const m = model.toLowerCase();
  if (m.includes('nomic-embed')) return (t, p) => (p === 'query' ? 'search_query: ' : 'search_document: ') + t;
  if (/bge-(small|base|large)-en/.test(m)) return (t, p) => (p === 'query' ? 'Represent this sentence for searching relevant passages: ' + t : t);
  if (m.includes('e5-')) return (t, p) => (p === 'query' ? 'query: ' : 'passage: ') + t;
  return (t) => t;
}

export function unit(v: number[]): number[] {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return n > 0 ? v.map((x) => x / n) : v;
}

/** An embedder from a spec like "local", "ollama:nomic-embed-text" or "off" (null). */
export function createEmbedder(spec: string | undefined, opts: EmbedderOptions = {}): Embedder | null {
  const s = (spec ?? '').trim();
  if (!s || s === 'off' || s === 'none') return null;
  const i = s.indexOf(':');
  const kind = i < 0 ? s : s.slice(0, i);
  const model = i < 0 ? '' : s.slice(i + 1);
  switch (kind) {
    case 'local': return new LocalEmbedder(model || DEFAULT_LOCAL_MODEL, opts);
    case 'ollama': return new OllamaEmbedder(need(model, s), opts);
    case 'openai': return new OpenAIEmbedder(need(model, s), opts);
    case 'bedrock': return new BedrockEmbedder(need(model, s), opts);
    default: throw new Error(`unknown embedder "${s}": use local, local:<model>, ollama:<model>, openai:<model>, bedrock:<model id> or off`);
  }
}
const need = (model: string, spec: string) => { if (!model) throw new Error(`embedder "${spec}" needs a model, e.g. ${spec}:<model>`); return model; };

async function batched(texts: string[], size: number, f: (b: string[]) => Promise<number[][]>): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += size) out.push(...(await f(texts.slice(i, i + size))));
  return out;
}

/** A model run in this process with transformers.js (an optional dependency). */
export class LocalEmbedder implements Embedder {
  readonly id: string;
  private pipe?: Promise<any>;
  private pre: (t: string, p: EmbedPurpose) => string;
  constructor(private model: string, private opts: EmbedderOptions = {}) {
    this.id = `local:${model}`;
    this.pre = prefixer(model);
  }
  private load() {
    this.pipe ??= (async () => {
      let tf: any;
      const pkg = '@huggingface/transformers';   // optional dependency: loaded only when used
      try { tf = await import(pkg); } catch {
        throw new Error('the local embedder needs @huggingface/transformers: run npm install @huggingface/transformers, or choose another embedder (--embedder ollama:<model>, or off)');
      }
      const dir = this.opts.modelDir ?? process.env.AGENTSQL_EMBED_MODEL_DIR;
      if (dir) { tf.env.localModelPath = dir.endsWith('/') ? dir : dir + '/'; tf.env.allowRemoteModels = false; }
      const cache = this.opts.cacheDir ?? process.env.AGENTSQL_EMBED_CACHE_DIR;
      if (cache) tf.env.cacheDir = cache;
      try {
        return await tf.pipeline('feature-extraction', this.model, { dtype: this.opts.dtype ?? process.env.AGENTSQL_EMBED_DTYPE ?? 'q8' });
      } catch (e) {
        throw new Error(dir
          ? `could not load ${this.model} from ${dir}: ${errMessage(e)}`
          : `could not download ${this.model} from huggingface.co (${errMessage(e)}). Check the network, set AGENTSQL_EMBED_MODEL_DIR to a copy on disk, or choose another embedder (--embedder ollama:<model>)`);
      }
    })();
    this.pipe.catch(() => { this.pipe = undefined; });   // try again next time (e.g. after a failed download)
    return this.pipe;
  }
  async embed(texts: string[], purpose: EmbedPurpose) {
    const pipe = await this.load();
    return batched(texts.map((t) => this.pre(t, purpose)), 16, async (b) => {
      const out = await pipe(b, { pooling: 'mean', normalize: true });
      return (out.tolist() as number[][]).map(unit);
    });
  }
}

async function postJson(f: typeof fetch, url: string, body: unknown, headers: Record<string, string> = {}) {
  const r = await f(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(60000) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

/** An Ollama server: POST /api/embed. */
export class OllamaEmbedder implements Embedder {
  readonly id: string;
  private pre: (t: string, p: EmbedPurpose) => string;
  constructor(private model: string, private opts: EmbedderOptions = {}) { this.id = `ollama:${model}`; this.pre = prefixer(model); }
  embed(texts: string[], purpose: EmbedPurpose) {
    const base = (process.env.OLLAMA_HOST ?? 'http://127.0.0.1:11434').replace(/\/$/, '');
    const url = (/^https?:\/\//.test(base) ? base : `http://${base}`) + '/api/embed';
    return batched(texts.map((t) => this.pre(t, purpose)), 64, async (b) => {
      const d = await postJson(this.opts.fetch ?? fetch, url, { model: this.model, input: b, truncate: true });
      if (!Array.isArray(d.embeddings) || d.embeddings.length !== b.length) throw new Error(`Ollama ${this.model}: unexpected response`);
      return (d.embeddings as number[][]).map(unit);
    });
  }
}

/** An OpenAI-compatible endpoint: POST {base}/embeddings. */
export class OpenAIEmbedder implements Embedder {
  readonly id: string;
  private pre: (t: string, p: EmbedPurpose) => string;
  constructor(private model: string, private opts: EmbedderOptions = {}) { this.id = `openai:${model}`; this.pre = prefixer(model); }
  embed(texts: string[], purpose: EmbedPurpose) {
    const base = (process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/$/, '');
    const key = process.env.OPENAI_API_KEY;
    return batched(texts.map((t) => this.pre(t, purpose)), 64, async (b) => {
      const d = await postJson(this.opts.fetch ?? fetch, `${base}/embeddings`, { model: this.model, input: b }, key ? { authorization: `Bearer ${key}` } : {});
      const rows = [...(d.data ?? [])].sort((x: any, y: any) => x.index - y.index);
      if (rows.length !== b.length) throw new Error(`${this.model}: unexpected response`);
      return rows.map((x: any) => unit(x.embedding));
    });
  }
}

/** Amazon Bedrock: Titan Text Embeddings (one text per call) or Cohere Embed (batches). */
export class BedrockEmbedder implements Embedder {
  readonly id: string;
  private client?: Promise<{ send(c: any): Promise<any> }>;
  constructor(private model: string, private opts: EmbedderOptions = {}) { this.id = `bedrock:${model}`; }
  private getClient() {
    if (this.opts.bedrockClient) return Promise.resolve(this.opts.bedrockClient);
    const region = this.opts.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
    if (!region) throw new Error('Bedrock region not set (AWS_REGION)');
    this.client ??= import('@aws-sdk/client-bedrock-runtime').then((m) => new m.BedrockRuntimeClient({ region }));
    return this.client;
  }
  private async invoke(body: unknown) {
    const { InvokeModelCommand } = await import('@aws-sdk/client-bedrock-runtime');
    const r = await (await this.getClient()).send(new InvokeModelCommand({ modelId: this.model, contentType: 'application/json', accept: 'application/json', body: JSON.stringify(body) }));
    return JSON.parse(typeof r.body === 'string' ? r.body : new TextDecoder().decode(r.body));
  }
  async embed(texts: string[], purpose: EmbedPurpose) {
    if (this.model.includes('cohere.embed')) {
      return batched(texts, 96, async (b) => {
        const d = await this.invoke({ texts: b.map((t) => t.slice(0, 2048)), input_type: purpose === 'query' ? 'search_query' : 'search_document', truncate: 'END' });
        const e = Array.isArray(d.embeddings) ? d.embeddings : d.embeddings?.float;
        return (e as number[][]).map(unit);
      });
    }
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += 4) {   // Titan takes one text per call; a few at a time
      out.push(...await Promise.all(texts.slice(i, i + 4).map(async (t) => unit((await this.invoke({ inputText: t.slice(0, 20000), normalize: true })).embedding))));
    }
    return out;
  }
}

/**
 * Embeds what memory holds (facts, learned plans, conversation messages) in the background, newest
 * first, and stores the vectors. After a failure (the model server is down, a download failed) it
 * waits before trying again, so runs are never held up by it.
 */
export class EmbeddingWorker {
  private retryAt = 0;
  private failures = 0;
  constructor(private db: Db, readonly embedder: Embedder, private onEvent?: (e: { type: string; run_id: string; [k: string]: unknown }) => void) {}

  /** Embed up to `batches` batches. Returns the number of items stored. */
  async drain(batches = 1, size = 32): Promise<number> {
    if (Date.now() < this.retryAt) return 0;
    let stored = 0;
    for (let b = 0; b < batches; b++) {
      const rows = (await this.db.query<{ kind: string; ref_id: string; content: string }>(
        'SELECT * FROM memory.embedding_backlog($1, $2)', [this.embedder.id, size])).rows;
      if (!rows.length) break;
      let vectors: number[][];
      try {
        vectors = await this.embedder.embed(rows.map((r) => r.content), 'document');
      } catch (e) {
        this.failures++;
        this.retryAt = Date.now() + Math.min(300000, 5000 * 2 ** Math.min(this.failures, 6));
        this.onEvent?.({ type: 'embedding_error', run_id: '', model: this.embedder.id, error: errMessage(e), failures: this.failures });
        return stored;
      }
      this.failures = 0;
      const items = rows.map((r, i) => ({ kind: r.kind, ref_id: r.ref_id, embedding: vectors[i] }));
      const n = (await this.db.query('SELECT memory.store_embeddings($1, $2) AS n', [this.embedder.id, JSON.stringify(items)])).rows[0].n as number;
      stored += n;
      if (n === 0) break;   // nothing new could be stored (items deleted meanwhile): don't spin
    }
    if (stored) this.onEvent?.({ type: 'embedded', run_id: '', model: this.embedder.id, items: stored });
    return stored;
  }

  /** A query's vector, or null if the embedder can't be reached quickly (search then matches words). */
  async query(text: string, timeoutMs = 5000): Promise<number[] | null> {
    if (!text?.trim() || Date.now() < this.retryAt) return null;
    try {
      const v = await Promise.race([this.embedder.embed([text], 'query'), new Promise<null>((r) => setTimeout(() => r(null), timeoutMs))]);
      return v ? v[0] : null;
    } catch { return null; }
  }
}

/** A vector as a Postgres float8[] literal. */
export const pgArray = (v: number[] | null) => (v ? `{${v.join(',')}}` : null);
