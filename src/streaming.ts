/**
 * Helpers for live output while a model writes.
 *
 * Agents answer through the final_answer tool, so the user-facing text arrives as partial JSON
 * (`{"reply":"Done — I refun`…). ReplyStreamer pulls the growing value of the reply field out of
 * that JSON so it can be shown word by word. DeltaBatcher groups deltas into a few notifications
 * per second for LISTEN/NOTIFY.
 */
import type { Delta, DeltaHandler } from './types.js';

export const REPLY_FIELDS = ['reply', 'answer', 'message'];

/** Feed partial JSON of a final_answer input; emits the newly generated part of its reply field. */
export class ReplyStreamer {
  private buf = '';
  private sent = 0;
  constructor(private emit: (text: string) => void, private fields = REPLY_FIELDS) {}

  feed(chunk: string) {
    this.buf += chunk;
    const m = new RegExp(`"(${this.fields.join('|')})"\\s*:\\s*"`).exec(this.buf);
    if (!m) return;
    const text = decodePartialString(this.buf, m.index + m[0].length);
    if (text.length > this.sent) {
      this.emit(text.slice(this.sent));
      this.sent = text.length;
    }
  }
}

/** Decode a JSON string body starting at `start`, stopping at its closing quote or at an incomplete escape. */
export function decodePartialString(s: string, start: number): string {
  let out = '';
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (c === '"') break;
    if (c !== '\\') { out += c; continue; }
    if (i + 1 >= s.length) break;
    const e = s[i + 1];
    if (e === 'u') {
      if (i + 5 >= s.length) break;
      out += String.fromCharCode(parseInt(s.slice(i + 2, i + 6), 16));
      i += 5;
      continue;
    }
    out += ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' } as Record<string, string>)[e] ?? e;
    i += 1;
  }
  return out;
}

/** A stream that went quiet for longer than its idle limit. */
export class StreamIdleError extends Error {
  constructor(readonly idleMs: number) { super(`the stream sent nothing for ${Math.round(idleMs / 1000)} s`); this.name = 'StreamIdleError'; }
}

/**
 * Parse a text/event-stream body into {event, data} records. With idleMs, a stream that sends nothing for that
 * long is cancelled and StreamIdleError thrown: a server that keeps the connection open but stops sending would
 * otherwise hold the caller forever.
 */
export async function* sseEvents(body: ReadableStream<Uint8Array>, idleMs?: number): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const read = () => {
    if (!idleMs) return reader.read();
    let t: NodeJS.Timeout | undefined;
    const quiet = new Promise<never>((_, rej) => { // reject first: cancelling ends the pending read as done, which would otherwise win the race as a normal end
    t = setTimeout(() => { rej(new StreamIdleError(idleMs)); void reader.cancel().catch(() => {}); }, idleMs); });
    return Promise.race([reader.read(), quiet]).finally(() => clearTimeout(t));
  };
  for (;;) {
    const { value, done } = await read();
    if (value) buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      let event = 'message';
      const data: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      if (data.length) yield { event, data: data.join('\n') };
    }
    if (done) return;
  }
}

/** Collects deltas and flushes them every `ms` (or when a batch gets large), in order. */
export class DeltaBatcher {
  private pending: Delta[] = [];
  private timer?: NodeJS.Timeout;
  private chain: Promise<void> = Promise.resolve();
  constructor(private flushFn: (batch: Delta) => Promise<void>, private ms = 60, private maxChars = 1500) {}

  readonly push: DeltaHandler = (d) => {
    const last = this.pending.at(-1);
    if (last && last.kind === d.kind) last.text += d.text; else this.pending.push({ ...d });
    if (this.pending.reduce((n, x) => n + x.text.length, 0) >= this.maxChars) this.flush();
    else if (!this.timer) this.timer = setTimeout(() => this.flush(), this.ms);
  };

  flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    const batch = this.pending;
    this.pending = [];
    for (const d of batch) this.chain = this.chain.then(() => this.flushFn(d)).catch(() => {});
    return this.chain;
  }
}
