/** What the HTTP servers (the Studio server and the conversation gateway) share: errors with a status, request bodies, and tokens. */
import { createHash, timingSafeEqual } from 'node:crypto';
import type http from 'node:http';

/** An error answered with its own HTTP status and message. */
export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** A request's JSON body ({} when empty); 413 past `maxBytes`, 400 when it isn't a JSON object. */
export async function readJsonBody(req: http.IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) { n += c.length; if (n > maxBytes) throw new HttpError(413, 'body too large'); chunks.push(c as Buffer); }
  if (!chunks.length) return {};
  let v: unknown;
  try { v = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'body must be JSON'); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'body must be a JSON object');
  return v as Record<string, unknown>;
}

/** The bytes a `Range: bytes=…` header asks for out of `size`: none when there is no usable header (send it all),
 *  'unsatisfiable' when it starts past the end (answer 416). */
export function byteRange(header: string | string[] | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | undefined {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header ?? ''));
  if (!m || (!m[1] && !m[2])) return undefined;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start >= size || start > end ? 'unsatisfiable' : { start, end };
}

/** Compares bearer tokens in constant time, so response timing doesn't reveal how much of a guess was right. */
export function sameToken(got: string | null | undefined, want: string): boolean {
  const a = createHash('sha256').update(got ?? '').digest(), b = createHash('sha256').update(want).digest();
  return timingSafeEqual(a, b);
}
