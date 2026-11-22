import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { ScriptedModel } from '../src/models.js';
import type { ToolAdapter } from '../src/tools.js';
import { refundScripts, setupRefund, setupRefundEval, setupSkills, skillScripts } from '../examples/refund.js';
import { setupTriage, triageScripts } from '../examples/triage.js';
import { addSupportAgent, supportScripts } from '../examples/support.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const paymentsServer = path.join(here, '..', 'examples', 'payments-mcp-server.ts');

/** Fresh database per test file: PGlite by default, Postgres when AGENTSQL_TEST_PG is set. */
export async function openTestDb(): Promise<AgentSQL> {
  const admin = process.env.AGENTSQL_TEST_PG;
  if (!admin) return AgentSQL.open('pglite');
  const name = `agentsql_t_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const a = await AgentSQL.open(admin, {}, { migrate: false });
  await a.sql(`CREATE DATABASE ${name}`);
  await a.close();
  const u = new URL(admin);
  u.pathname = `/${name}`;
  return AgentSQL.open(u.toString());
}

export async function makeEnv(opts: { mcpAdapter?: ToolAdapter } = {}) {
  const client = await openTestDb();
  await setupRefund(client);
  await setupTriage(client);
  await setupRefundEval(client);
  await setupSkills(client);
  await addSupportAgent(client);
  const ledger = path.join(os.tmpdir(), `agentsql-ledger-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  const mk = (id: string, adapter?: ToolAdapter) => new Executor({
    db: client.db, id,
    model: new ScriptedModel({ ...refundScripts(), ...triageScripts(), ...skillScripts(), ...supportScripts() }),
    mcpServers: { payments: { command: process.execPath, args: ['--import', 'tsx', paymentsServer], env: { PAYMENTS_LEDGER: ledger } } },
    adapters: adapter ? { mcp: adapter } : undefined,
    leaseSeconds: 30,
  });
  const executor = mk('ex-main', opts.mcpAdapter);
  return {
    client, executor, ledger, mk,
    refunds: (): any[] => (fs.existsSync(ledger) ? JSON.parse(fs.readFileSync(ledger, 'utf8')) : []),
    close: async () => { await executor.stop(); await client.close(); },
  };
}
