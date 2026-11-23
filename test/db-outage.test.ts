/**
 * An executor keeps running when the database goes away for a while (a restart, a failover): its
 * loop backs off and retries instead of crashing the process, and finishes the run once queries work.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { AgentSQL } from '../src/client.js';
import type { Db } from '../src/db.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import { openTestDb } from './helpers.js';

let client: AgentSQL;
beforeAll(async () => {
  client = await openTestDb();
  await client.createModel('scripted', 'scripted');
  await client.createAgent({ name: 'steady', model: 'scripted', tools: [], instructions: 'x',
    output_schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] } });
}, 60000);
afterAll(async () => { await client.close(); });

it('survives a database outage and carries on', async () => {
  let down = true;
  const outage = new Error('connect ECONNREFUSED 127.0.0.1:5432');
  const flaky: Db = {
    ...client.db,
    query: (sql, p) => (down ? Promise.reject(outage) : client.db.query(sql, p)),
    queryReadOnly: (sql, p) => (down ? Promise.reject(outage) : client.db.queryReadOnly(sql, p)),
    exec: (sql) => (down ? Promise.reject(outage) : client.db.exec(sql)),
    querySystem: (sql, p) => (down ? Promise.reject(outage) : client.db.querySystem!(sql, p)),
  };
  const events: any[] = [];
  const ex = new Executor({ db: flaky, model: new ScriptedModel({ steady: () => ({ final: { answer: 'ok' } }) }), pollMs: 20,
    onEvent: (e) => events.push(e) });
  const id = await client.run('steady', 'hello');
  ex.start();
  await new Promise((r) => setTimeout(r, 600));
  expect(events.filter((e) => e.type === 'db_error').length).toBeGreaterThan(0);
  down = false;
  const t0 = Date.now();
  while ((await client.getRun(id)).status !== 'succeeded' && Date.now() - t0 < 15000) await new Promise((r) => setTimeout(r, 100));
  await ex.stop();
  expect((await client.getRun(id)).status).toBe('succeeded');
  expect(events.some((e) => e.type === 'db_recovered')).toBe(true);
}, 30000);

it('keeps the session (and its settings) after a query fails', async () => {
  // a failed statement must not cost the connection: the principal a caller asserted lives on it
  await client.sql(`SELECT set_config('agentsql.test_marker', 'kept', false)`);
  await expect(client.sql(`SELECT 1/0`)).rejects.toThrow();
  await expect(client.sql(`SELECT $1::int / 0`, [1])).rejects.toThrow();
  const pid = (await client.sql(`SELECT pg_backend_pid() AS p`)).rows[0].p;
  await expect(client.sql(`SELECT no_such_column FROM agentsql.agents`)).rejects.toThrow();
  const after = (await client.sql(`SELECT current_setting('agentsql.test_marker', true) AS m, pg_backend_pid() AS p`)).rows[0];
  if (client.db.kind === 'pglite') expect(after.m).toBe('kept');
  else expect(after.p).toBe(pid);   // the pool may hand out another connection, but not because this one was dropped
});
