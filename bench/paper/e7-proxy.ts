/**
 * E7: overhead of the native-SQL proxy. Round-trip latency of the same statements sent directly
 * to Postgres and through agentsql-proxy: a pass-through SELECT 1 (simple and extended protocol),
 * and SHOW TOOLS (rewritten by the proxy) against the SELECT it rewrites to.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import pg from 'pg';
import { freshDb, here, now, save, stats } from './common.js';

const N = Number(process.env.E7_N ?? 2000);
const { client, url } = await freshDb('e7');
await client.createModel('scripted', 'scripted', {});
for (let i = 0; i < 10; i++) await client.createTool({ name: `t${i}`, kind: 'sql', description: 'x', params: [], body: 'SELECT 1' } as any);
const u = new URL(url);
const bin = path.join(here, '..', '..', 'proxy', 'target', 'release', 'agentsql-proxy');
const proxy = spawn(bin, ['--listen', '127.0.0.1:16432', '--upstream', `${u.hostname}:${u.port}`], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 500));

const viaProxy = new URL(url); viaProxy.port = '16432';
const direct = new pg.Client({ connectionString: url });
const proxied = new pg.Client({ connectionString: viaProxy.toString() });
await direct.connect(); await proxied.connect();

const SHOW = 'SELECT name, version, kind, side_effect, idempotency, description FROM agentsql.tools WHERE tenant_id = agentsql.tenant() AND is_current ORDER BY name';
async function time(c: pg.Client, q: string | { text: string; values: unknown[] }) {
  const xs: number[] = [];
  for (let i = 0; i < N + 100; i++) { const t0 = now(); await c.query(q as any); if (i >= 100) xs.push(now() - t0); }
  return stats(xs);
}
const out: any = { n: N, cases: {} };
out.cases.select1_simple = { direct: await time(direct, 'SELECT 1'), proxy: await time(proxied, 'SELECT 1') };
out.cases.select1_extended = { direct: await time(direct, { text: 'SELECT $1::int', values: [1] }), proxy: await time(proxied, { text: 'SELECT $1::int', values: [1] }) };
out.cases.show_tools = { direct_equivalent_select: await time(direct, SHOW), proxy_show_tools: await time(proxied, 'SHOW TOOLS') };
const a = (await direct.query(SHOW)).rows, b = (await proxied.query('SHOW TOOLS')).rows;
out.show_tools_same_rows = JSON.stringify(a) === JSON.stringify(b);
await direct.end(); await proxied.end();
proxy.kill();
save('e7-proxy', out);
await client.close();
