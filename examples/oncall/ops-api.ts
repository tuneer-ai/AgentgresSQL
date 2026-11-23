/**
 * A stand-in for your team's internal ops API, used by the on-call example in docs/user-guide.md.
 *
 *   POST /error_rate   function tool: error rate of a service       (signed requests only)
 *   POST /restart      function tool: rolling restart               (signed; de-duplicated by idempotency key)
 *   POST /rollback     function tool: roll back to a version        (signed; de-duplicated by idempotency key)
 *   POST /logs         function tool: recent log lines of a service (signed)
 *   GET  /status/:svc  plain HTTP: status of an upstream dependency (bearer token)
 *
 * Run: OPS_SIGNING_KEY=… OPS_API_TOKEN=… npx tsx examples/oncall/ops-api.ts   (listens on :8787, or PORT)
 */
import http from 'node:http';
import { verifySignature } from '../../src/functions.js';

const signingKey = process.env.OPS_SIGNING_KEY ?? '';
const apiToken = process.env.OPS_API_TOKEN ?? '';
if (!signingKey || !apiToken) throw new Error('set OPS_SIGNING_KEY and OPS_API_TOKEN');

const errorRates: Record<string, number> = { 'checkout-api': 0.31, 'search-api': 0.18, 'auth-api': 0.22, 'email-worker': 0.002 };
const done = new Map<string, unknown>();   // idempotency key → result, so a retried write happens once
const actions: unknown[] = [];

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const send = (code: number, v: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    const url = new URL(req.url ?? '/', 'http://x');

    // Plain HTTP endpoint (an `http` tool): bearer token, path parameter.
    if (req.method === 'GET' && url.pathname.startsWith('/status/')) {
      if (req.headers.authorization !== `Bearer ${apiToken}`) return send(401, { message: 'missing or wrong token' });
      const dep = decodeURIComponent(url.pathname.slice('/status/'.length));
      const status: Record<string, string> = { 'payments-gateway': 'operational', 'identity-provider': 'operational', postgres: 'operational' };
      return status[dep] ? send(200, { dependency: dep, status: status[dep] }) : send(404, { message: `unknown dependency ${dep}` });
    }
    if (req.method === 'GET' && url.pathname === '/actions') return send(200, actions);

    // Function endpoints (`function` tools): signed AgentSQL requests.
    if (!verifySignature(body, req.headers['x-agentsql-signature'] as string | undefined, signingKey)) {
      return send(401, { error: { message: 'bad signature', retryable: false } });
    }
    const r = JSON.parse(body);
    const a = r.args ?? {};
    const once = (make: () => unknown) => {
      if (!done.has(r.idempotency_key)) { const v = make(); done.set(r.idempotency_key, v); actions.push({ route: url.pathname, ...a }); }
      return send(200, { result: done.get(r.idempotency_key) });
    };
    switch (url.pathname) {
      case '/error_rate': {
        const rate = errorRates[a.service];
        if (rate === undefined) return send(200, { error: { message: `unknown service "${a.service}"`, retryable: false } });
        const requests = 12000;
        return send(200, { result: { service: a.service, minutes: a.minutes ?? 15, requests, errors: Math.round(requests * rate), error_percent: Math.round(rate * 1000) / 10 } });
      }
      case '/logs': {
        const errors: Record<string, string> = {
          'checkout-api': 'v412 CartService: TypeError: cannot read properties of undefined (reading "currency")',
          'auth-api': 'worker pool exhausted: 64/64 workers busy, request queued > 5s',
          'search-api': 'index shard 3 unavailable, retrying',
        };
        return send(200, { result: Array.from({ length: 30 }, (_, i) => ({
          at: new Date(Date.now() - i * 20000).toISOString(),
          level: i % 4 === 0 && errors[a.service] ? 'ERROR' : 'INFO',
          msg: i % 4 === 0 && errors[a.service] ? errors[a.service] : 'request ok',
        })) });
      }
      case '/restart':
        return once(() => ({ service: a.service, restarted: true, instances: 6 }));
      case '/rollback':
        return once(() => ({ service: a.service, rolled_back_to: a.version, ok: true }));
    }
    send(404, { error: { message: 'no such route' } });
  });
});
const port = Number(process.env.PORT ?? 8787);
server.listen(port, '127.0.0.1', () => console.log(`ops API on http://127.0.0.1:${port}`));
