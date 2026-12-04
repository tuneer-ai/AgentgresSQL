/**
 * Credentials kept in the database, encrypted (AES-256-GCM) with a key the database doesn't hold: the
 * Connections page's API tokens and OAuth tokens. Reading agentsql.connections gives no one a usable token.
 *
 * The key: AGENTSQL_SECRET_KEY (any string; its SHA-256 is the key), or else a key file made on first use,
 * AGENTSQL_SECRET_KEY_FILE or ~/.agentgres/secret.key (mode 0600). Studio and the executors that use the
 * connections need the same key: set AGENTSQL_SECRET_KEY on each, or run them on one machine. Losing the key
 * means connecting again; nothing else is lost.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PREFIX = 'v1:';
let cached: { source: string; key: Buffer } | undefined;

export function secretKeyFile(): string {
  return process.env.AGENTSQL_SECRET_KEY_FILE || path.join(os.homedir(), '.agentgres', 'secret.key');
}

/** The key, from AGENTSQL_SECRET_KEY or the key file (made if there is none and `create`). */
export function secretKey(create = true): Buffer | undefined {
  const env = process.env.AGENTSQL_SECRET_KEY;
  const source = env ? `env:${env}` : `file:${secretKeyFile()}`;
  if (cached?.source === source) return cached.key;
  let material: string | undefined = env;
  if (!material) {
    const f = secretKeyFile();
    if (fs.existsSync(f)) material = fs.readFileSync(f, 'utf8').trim();
    else if (create) {
      material = crypto.randomBytes(32).toString('base64');
      fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
      fs.writeFileSync(f, material + '\n', { mode: 0o600, flag: 'wx' });
    }
  }
  if (!material) return undefined;
  const key = crypto.createHash('sha256').update(material).digest();
  cached = { source, key };
  return key;
}

export function encryptSecret(value: unknown): string {
  const key = secretKey(true)!;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
  return PREFIX + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

export class SecretKeyError extends Error {}

export function decryptSecret<T = any>(sealed: string | null | undefined): T | undefined {
  if (!sealed) return undefined;
  if (!sealed.startsWith(PREFIX)) throw new SecretKeyError('unknown secret format');
  const key = secretKey(false);
  if (!key) throw new SecretKeyError(`no secret key here: set AGENTSQL_SECRET_KEY (the one Studio uses), or put its key file at ${secretKeyFile()}`);
  const b = Buffer.from(sealed.slice(PREFIX.length), 'base64');
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
  } catch {
    throw new SecretKeyError('this credential was saved with a different secret key: set AGENTSQL_SECRET_KEY to the one Studio uses, or connect again');
  }
}
