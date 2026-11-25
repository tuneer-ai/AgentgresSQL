import type { Embedder } from '../src/embeddings.js';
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

/**
 * A stand-in for a real model, deterministic and offline: words in the same group (invoices and
 * billing, client and customer, Lisbon and Portugal) land in the same dimensions, so texts with no
 * words in common can still be close, as with a real embedding model.
 */
const GROUPS = [
  ['refund', 'refunds', 'reimburse', 'money', 'back', 'return'],
  ['email', 'mail', 'message', 'notify', 'send', 'write'],
  ['invoice', 'invoices', 'bill', 'bills', 'billing', 'payment', 'payments', 'charge', 'charges'],
  ['customer', 'customers', 'client', 'clients', 'account', 'accounts'],
  ['summarize', 'summary', 'total', 'totals', 'sum', 'add'],
  ['owner', 'owns', 'handles', 'handle', 'responsible', 'team', 'runs', 'maintains'],
  ['lisbon', 'portugal', 'trip', 'travel', 'vacation', 'holiday'],
  ['budget', 'cost', 'costs', 'money', 'euros', 'spend', 'price'],
  ['sales', 'revenue', 'region', 'regions'],
];
export class ConceptEmbedder implements Embedder {
  calls = 0;
  constructor(readonly id = 'test:concepts', private dims = 32) {}
  async embed(texts: string[]) {
    this.calls++;
    return texts.map((t) => {
      const v = new Array(this.dims).fill(0);
      for (const w of t.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
        const g = GROUPS.findIndex((x) => x.includes(w));
        if (g >= 0) v[g] += 1;
        else v[GROUPS.length + ([...w].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7) % (this.dims - GROUPS.length))] += 0.25;
      }
      const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
      return v.map((x) => x / n);
    });
  }
}

