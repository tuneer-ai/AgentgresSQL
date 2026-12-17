/** What the HTTP servers (the Studio server and the conversation gateway) share: errors with a status, request bodies, and tokens. */
import { createHash, timingSafeEqual } from 'node:crypto';
import type http from 'node:http';

/** An error answered with its own HTTP status and message. */
export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** A request's JSON body ({} when empty); 413 past `maxBytes`, 400 when it isn't JSON. */
export async function readJsonBody(req: http.IncomingMessage, maxBytes: number): Promise<any> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) { n += c.length; if (n > maxBytes) throw new HttpError(413, 'body too large'); chunks.push(c as Buffer); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'body must be JSON'); }
}

/** Compares bearer tokens in constant time, so response timing doesn't reveal how much of a guess was right. */
export function sameToken(got: string | null | undefined, want: string): boolean {
  const a = createHash('sha256').update(got ?? '').digest(), b = createHash('sha256').update(want).digest();
  return timingSafeEqual(a, b);
}
