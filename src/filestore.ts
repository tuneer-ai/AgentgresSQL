/**
 * Where a workspace's large files keep their bytes. The database stays in charge of files (workspace.files has
 * every file's path, size, checksum and owner, and its content when it's small); a file over INLINE_MAX keeps
 * only a preview there and its bytes here, under a key the row names. The executor and Studio read and write the
 * store; SQL never does, and agents never see it.
 *
 * AGENTSQL_FILE_STORE chooses it:
 *   (unset)                 a folder: ~/.agentsql/files
 *   /some/dir or file:///…  a folder
 *   s3://bucket/prefix      S3, or an S3-compatible store (MinIO: AGENTSQL_S3_ENDPOINT=http://host:9000).
 *                           Credentials and region as the AWS SDK finds them (env, profile, instance role).
 *   off                     none: files stay in the database, with its limits (1 MB text, 10 MB binary)
 *
 * A folder serves one machine (or a shared volume): with several executors on several machines, use S3.
 * Keys are content-addressed (tenant/workspace/sha256), so a retried write stores nothing twice.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';

/** Files larger than this (bytes) go to the store when there is one. */
export const INLINE_MAX = Number(process.env.AGENTSQL_FILE_INLINE_MAX) || 1_000_000;
/** The largest file the store takes. */
export const FILE_MAX = 1_000_000_000;

export interface FileStore {
  readonly kind: 'dir' | 's3';
  readonly where: string;
  put(key: string, data: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
  /** The bytes as a stream, all of them or a range (for video playback and resumable downloads). */
  open(key: string, range?: { start: number; end: number }): Promise<Readable>;
}

export function fileKey(tenant: string, workspace: string, data: Buffer): { key: string; sha256: string } {
  const sha256 = createHash('sha256').update(data).digest('hex');
  return { key: `${encodeURIComponent(tenant)}/${workspace}/${sha256}`, sha256 };
}

class DirStore implements FileStore {
  readonly kind = 'dir' as const;
  constructor(readonly where: string) {}
  private file(key: string) {
    const f = path.resolve(this.where, key);
    if (!f.startsWith(path.resolve(this.where) + path.sep)) throw new Error(`bad file key ${key}`);
    return f;
  }
  async put(key: string, data: Buffer) {
    const f = this.file(key);
    if (fs.existsSync(f) && fs.statSync(f).size === data.length) return;   // content-addressed: already there
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.${Date.now()}.part`;
    fs.writeFileSync(tmp, data); fs.renameSync(tmp, f);
  }
  async get(key: string) { return fs.readFileSync(this.file(key)); }
  async open(key: string, range?: { start: number; end: number }) {
    return fs.createReadStream(this.file(key), range ? { start: range.start, end: range.end } : {});
  }
}

class S3Store implements FileStore {
  readonly kind = 's3' as const;
  private client: any;
  constructor(readonly where: string, private bucket: string, private prefix: string) {}
  private async s3() {
    if (this.client) return this.client;
    let m: any;
    try { m = await import('@aws-sdk/client-s3'); }
    catch { throw new Error('AGENTSQL_FILE_STORE is S3, but @aws-sdk/client-s3 is not installed: npm install @aws-sdk/client-s3'); }
    const endpoint = process.env.AGENTSQL_S3_ENDPOINT;
    // checksums only where S3 requires them: S3-compatible stores (MinIO and others) don't all take the SDK's newer
    // chunked uploads with trailing checksums. Each file's SHA-256 is in its row and its key anyway.
    this.client = { m, c: new m.S3Client({ ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
      region: process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1',
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' }) };
    return this.client;
  }
  private k(key: string) { return this.prefix ? `${this.prefix}/${key}` : key; }
  async put(key: string, data: Buffer) {
    const { m, c } = await this.s3();
    await c.send(new m.PutObjectCommand({ Bucket: this.bucket, Key: this.k(key), Body: data, ContentLength: data.length }));
  }
  async get(key: string) {
    const { m, c } = await this.s3();
    const r = await c.send(new m.GetObjectCommand({ Bucket: this.bucket, Key: this.k(key) }));
    return Buffer.from(await r.Body.transformToByteArray());
  }
  async open(key: string, range?: { start: number; end: number }) {
    const { m, c } = await this.s3();
    const r = await c.send(new m.GetObjectCommand({ Bucket: this.bucket, Key: this.k(key), ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}) }));
    return r.Body instanceof Readable ? r.Body : Readable.fromWeb(r.Body.transformToWebStream());
  }
}

let cached: { spec: string; store: FileStore | null } | undefined;
/** The file store AGENTSQL_FILE_STORE names (see above), or null when it's off. */
export function fileStore(): FileStore | null {
  const spec = (process.env.AGENTSQL_FILE_STORE ?? '').trim();
  if (cached?.spec === spec) return cached.store;
  let store: FileStore | null;
  if (spec === 'off') store = null;
  else if (spec.startsWith('s3://')) {
    const [bucket, ...rest] = spec.slice(5).split('/');
    if (!bucket) throw new Error(`AGENTSQL_FILE_STORE=${spec}: give a bucket, as s3://bucket/prefix`);
    store = new S3Store(spec, bucket, rest.join('/').replace(/\/$/, ''));
  } else {
    const dir = spec ? (spec.startsWith('file://') ? new URL(spec).pathname : spec) : path.join(os.homedir(), '.agentsql', 'files');
    store = new DirStore(path.resolve(dir));
  }
  cached = { spec, store };
  return store;
}

/** A large file's preview for the database row: the start of a text file (what read_file shows), none for binary. */
export function previewOf(data: Buffer, encoding: 'utf8' | 'base64'): string {
  return encoding === 'utf8' ? data.subarray(0, 60_000).toString('utf8').slice(0, 20_000).replace(/�+$/, '') : '';
}
