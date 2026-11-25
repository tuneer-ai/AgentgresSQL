/**
 * `agentsql serve`: a small HTTP gateway for conversations, with live events over Server-Sent Events.
 *
 *   POST /v1/threads                      {agent, title?, options?}  → {thread_id}
 *   GET  /v1/threads/:id/messages?after=N                            → {messages}
 *   POST /v1/threads/:id/messages         {text}                     → {message_id, delivered, run_id}
 *   GET  /v1/threads/:id/events?after=N   text/event-stream: messages after N, then live
 *                                          message / step / run / delta events
 *   POST /v1/runs/:id/answer              {text}                     → {answered}
 *   POST /v1/approvals/:id                {decision: approve|deny, reason?}
 *   GET  /health
 *
 * The database does the work: messages go in through agentsql.send_message and events come from
 * the thread's NOTIFY channel, so any executor attached to the database answers. Model text is
 * streamed by the executor as batched 'delta' notifications and relayed here; it is not stored.
 * Auth is a single bearer token (also accepted as ?token= for EventSource). Every request uses the
 * gateway's database session, so one gateway serves one tenant.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { AgentSQL } from './client.js';

export interface GatewayOptions {
  client: AgentSQL;
  /** Require `Authorization: Bearer <token>` (or ?token=). */
  token?: string;
  /** Access-Control-Allow-Origin for browser clients. */
  corsOrigin?: string;
  /** SSE keep-alive comment interval. */
  heartbeatMs?: number;
}

class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }

async function body(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) { n += c.length; if (n > 1_000_000) throw new HttpError(413, 'body too large'); chunks.push(c as Buffer); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'body must be JSON'); }
}

const UUID = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';

export function createGateway(o: GatewayOptions): http.Server {
  return http.createServer(gatewayHandler(o));
}

/** The gateway's request handler, for mounting under another server (agentsql studio serves /v1/* with it). */
export function gatewayHandler(o: GatewayOptions): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> {
  const { client } = o;
  const send = (res: http.ServerResponse, status: number, data: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json', ...cors() });
    res.end(JSON.stringify(data));
  };
  const cors = (): Record<string, string> => (o.corsOrigin
    ? { 'access-control-allow-origin': o.corsOrigin, 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' }
    : {});

  return async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://local');
      const p = url.pathname;
      if (req.method === 'OPTIONS') { res.writeHead(204, cors()); res.end(); return; }
      if (p === '/health') return send(res, 200, { ok: true });
      if (o.token) {
        const got = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '') || url.searchParams.get('token');
        if (!sameToken(got, o.token)) throw new HttpError(401, 'unauthorized');
      }
      let m: RegExpMatchArray | null;

      if (req.method === 'POST' && p === '/v1/threads') {
        const b = await body(req);
        if (!b.agent) throw new HttpError(400, 'agent is required');
        return send(res, 201, { thread_id: await client.startThread(b.agent, b.title, b.options ?? {}) });
      }
      if ((m = p.match(new RegExp(`^/v1/threads/${UUID}/messages$`)))) {
        if (req.method === 'GET') return send(res, 200, { messages: await client.threadMessages(m[1], Number(url.searchParams.get('after') ?? 0)) });
        if (req.method === 'POST') {
          const b = await body(req);
          if (typeof b.text !== 'string' || !b.text.trim()) throw new HttpError(400, 'text is required');
          return send(res, 202, await client.sendMessage(m[1], b.text, b.options ?? {}));
        }
      }
      if (req.method === 'GET' && (m = p.match(new RegExp(`^/v1/threads/${UUID}/events$`)))) {
        const thread = m[1];
        // whoever started it, or VIEW TRACE on its agent (AS101 if it isn't there, AS450 if not allowed)
        const allowed = () => client.sql('SELECT agentsql.require_thread_access($1, $2)', [thread, 'VIEW TRACE']);
        await allowed();
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', ...cors() });
        const emit = (e: any) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
        // subscribe first, then replay, so nothing falls between; replayed seqs are skipped if they arrive live
        let lastSeq = Number(url.searchParams.get('after') ?? req.headers['last-event-id'] ?? 0);
        const buffered: any[] = [];
        let replaying = true;
        const unsubscribe = await client.subscribe(thread, (e) => {
          if (replaying) { buffered.push(e); return; }
          if (e.type === 'message') { if (e.seq <= lastSeq) return; lastSeq = e.seq; res.write(`id: ${e.seq}\n`); }
          emit(e);
        });
        for (const msg of await client.threadMessages(thread, lastSeq)) {
          res.write(`id: ${msg.seq}\n`);
          emit({ type: 'message', thread_id: thread, ...msg, replay: true });
          lastSeq = msg.seq;
        }
        replaying = false;
        for (const e of buffered) {
          if (e.type === 'message') { if (e.seq <= lastSeq) continue; lastSeq = e.seq; res.write(`id: ${e.seq}\n`); }
          emit(e);
        }
        // a revoke ends the stream at the next heartbeat
        const hb = setInterval(() => {
          allowed().then(() => res.write(': ping\n\n'), () => { res.write('event: closed\ndata: {"reason":"access revoked"}\n\n'); res.end(); });
        }, o.heartbeatMs ?? 15000);
        req.on('close', () => { clearInterval(hb); void unsubscribe(); });
        return;
      }
      if (req.method === 'POST' && (m = p.match(new RegExp(`^/v1/runs/${UUID}/answer$`)))) {
        const b = await body(req);
        if (typeof b.text !== 'string') throw new HttpError(400, 'text is required');
        return send(res, 200, { answered: await client.answerQuestion(m[1], b.text) });
      }
      if (req.method === 'POST' && (m = p.match(new RegExp(`^/v1/approvals/${UUID}$`)))) {
        const b = await body(req);
        if (!['approve', 'deny'].includes(b.decision)) throw new HttpError(400, 'decision must be approve or deny');
        await client.decideApproval(m[1], b.decision, b.reason, b.decided_by);
        return send(res, 200, { ok: true });
      }
      throw new HttpError(404, 'not found');
    } catch (e) {
      if (res.headersSent) { res.end(); return; }
      const err = e as Error & { status?: number };
      const code = /AS\d{3}/.exec(err.message)?.[0];
      const status = err instanceof HttpError ? err.status : code === 'AS101' ? 404 : code === 'AS450' ? 403 : code ? 400 : 500;
      // a server-side failure says so, without the database's own message
      send(res, status, { error: status >= 500 ? 'internal error' : err.message, ...(code ? { code } : {}) });
    }
  };
}

/** Compares bearer tokens in constant time (so response timing doesn't reveal how much of a guess was right). */
function sameToken(got: string | null | undefined, want: string): boolean {
  const a = createHash('sha256').update(got ?? '').digest(), b = createHash('sha256').update(want).digest();
  return timingSafeEqual(a, b);
}
