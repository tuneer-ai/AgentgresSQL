#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentSQL } from './client.js';
import { Executor } from './executor.js';
import { AnthropicModel, BedrockModel, ScriptedModel, providerRegistry } from './models.js';
import { runEval } from './evals.js';
import { exportSkill, importSkill } from './skills.js';
import type { McpServerConfig } from './tools.js';

const HELP = `agentsql — build, run, govern and improve agents with SQL

Usage:
  agentsql demo                                  Run the end-to-end demo (embedded PGlite, scripted model)
  agentsql migrate  --db <spec>                  Apply the AgentSQL schema
  agentsql executor --db <spec> [--mcp f.json]   Run an executor (providers: anthropic, bedrock)
  agentsql eval <name> --db <spec> [--mcp f.json] Run an eval and print the result
  agentsql test-policies --db <spec>             Run policy tests
  agentsql runs --db <spec> [--limit n]          List recent runs
  agentsql sql --db <spec> "<query>"             Run a query and print rows as JSON
  agentsql skill import <dir> --db <spec> [--draft]     Import an Agent Skills folder (SKILL.md)
  agentsql skill export <name> <dir> --db <spec>        Write a skill as an Agent Skills folder
  agentsql skill list --db <spec>                       List skills

<spec> is "pglite" (in memory), "pglite:./dir" (persisted) or a postgres:// URL.
Options: --tenant <id>  --principal <name>  --concurrency <n>`;

function parse(argv: string[]) {
  const pos: string[] = []; const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
    else pos.push(argv[i]);
  }
  return { pos, flags };
}

async function open(flags: Record<string, string>) {
  return AgentSQL.open(flags.db ?? process.env.AGENTSQL_DB ?? 'pglite', { tenant: flags.tenant, principal: flags.principal });
}
function mcpConfig(flags: Record<string, string>): Record<string, McpServerConfig> | undefined {
  return flags.mcp ? JSON.parse(fs.readFileSync(flags.mcp, 'utf8')) : undefined;
}
function executor(client: AgentSQL, flags: Record<string, string>) {
  return new Executor({
    db: client.db,
    model: providerRegistry({ anthropic: new AnthropicModel(), bedrock: new BedrockModel(), scripted: new ScriptedModel({}) }),
    mcpServers: mcpConfig(flags),
    concurrency: flags.concurrency ? Number(flags.concurrency) : 10,
    onEvent: flags.quiet ? undefined : (e) => console.log(JSON.stringify({ t: new Date().toISOString(), ...e })),
  });
}

async function main() {
  const { pos, flags } = parse(process.argv.slice(2));
  const cmd = pos[0];
  switch (cmd) {
    case 'demo': {
      const here = path.dirname(fileURLToPath(import.meta.url));
      const demo = await import(path.join(here, '..', 'demo', 'demo.js'));
      await demo.main();
      return;
    }
    case 'migrate': {
      const c = await open(flags); await c.close(); console.log('schema applied'); return;
    }
    case 'executor': {
      const c = await open(flags);
      const ex = executor(c, flags);
      ex.start();
      console.log(`executor ${ex.id} running; Ctrl-C to stop`);
      const shutdown = async () => { await ex.stop(); await c.close(); process.exit(0); };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);   // containers stop with SIGTERM
      return;
    }
    case 'eval': {
      const c = await open(flags);
      const ex = executor(c, { ...flags, quiet: 'true' });
      const r = await runEval(c, ex, pos[1]);
      console.log(JSON.stringify(r, null, 2));
      await ex.stop(); await c.close();
      process.exit(r.status === 'passed' ? 0 : 1);
    }
    case 'test-policies': {
      const c = await open(flags);
      const r = await c.testPolicies();
      console.log(JSON.stringify(r, null, 2));
      await c.close();
      process.exit(r.passed ? 0 : 1);
    }
    case 'runs': {
      const c = await open(flags);
      const r = await c.sql('SELECT * FROM agentsql.v_runs ORDER BY created_at DESC LIMIT $1', [Number(flags.limit ?? 20)]);
      console.table(r.rows.map((x: any) => ({ run: String(x.run_id).slice(0, 8), agent: x.agent_name, status: x.status, plan: x.plan_source, steps: x.step_count, cost: x.cost_usd })));
      await c.close(); return;
    }
    case 'sql': {
      const c = await open(flags);
      const r = await c.sql(pos[1]);
      console.log(JSON.stringify(r.rows, null, 2));
      await c.close(); return;
    }
    case 'skill': {
      const c = await open(flags);
      if (pos[1] === 'import') console.log(JSON.stringify(await importSkill(c, pos[2], { status: flags.draft ? 'draft' : 'active' })));
      else if (pos[1] === 'export') console.log(await exportSkill(c, pos[2], pos[3] ?? '.'));
      else {
        const r = await c.sql(`SELECT name, version, status, source, is_current, tools, left(description, 80) AS description FROM agentsql.skills WHERE tenant_id = agentsql.tenant() ORDER BY name, version`);
        console.table(r.rows);
      }
      await c.close(); return;
    }
    default:
      console.log(HELP);
  }
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
