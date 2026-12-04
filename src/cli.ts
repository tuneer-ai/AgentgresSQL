#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentSQL } from './client.js';
import { openDb } from './db.js';
import { migrationStatus, newMigration, runMigrations } from './migrations.js';
import { Executor } from './executor.js';
import { createEmbedder, EmbeddingWorker } from './embeddings.js';
import { AnthropicModel, BedrockModel, ScriptedModel, providerRegistry } from './models.js';
import { runEval } from './evals.js';
import { runChat } from './chat.js';
import { createGateway } from './gateway.js';
import { createStudio } from './studio.js';
import { exportBundle, importBundle } from './bundles.js';
import { bundleToSql, usesNativeSql, type SqlFormat } from './sql-export.js';
import crypto from 'node:crypto';
import { defaultExtractionCases, runExtractionEval } from './extraction-eval.js';
import { exportSkill, importSkill } from './skills.js';
import type { McpServerConfig } from './tools.js';
import { deployLambda, draftSpec, installedVersions, loadTool, packageLambda, placement, registration, runToolTests, scaffold, type Placement, type ToolDraft } from './toolkit.js';
import { defaultPackageDir, fetchPackages, installedPackages, missingPackages, parseRequirement, resolveFromPyPI, resolvePackages } from './pypackages.js';

const HELP = `agentsql — build, run, govern and improve agents with SQL

Usage:
  agentsql demo                                  Run the end-to-end demo (embedded PGlite, scripted model)
  agentsql migrate  --db <spec> [--out-of-order] Apply pending schema migrations
  agentsql migrate status --db <spec>            List migrations: applied, pending, or changed
  agentsql migrate new <name>                    Create the next sql/migrations/V<n>__<name>.sql
  agentsql executor --db <spec> [--id <name>] [--mcp f.json] [--embedder local|ollama:<m>|openai:<m>|bedrock:<id>|off]
                                                  Run an executor (providers: anthropic, bedrock)
  agentsql embeddings [status|backfill] --db <spec> [--embedder ...]
                                                  Semantic memory: what is embedded; embed everything now
  agentsql eval <name> --db <spec> [--mcp f.json] Run an eval and print the result
  agentsql test-policies --db <spec>             Run policy tests
  agentsql runs --db <spec> [--limit n]          List recent runs
  agentsql sql --db <spec> "<query>"             Run a query and print rows as JSON
  agentsql skill import <dir> --db <spec> [--draft]     Import an Agent Skills folder (SKILL.md)
  agentsql skill export <name> <dir> --db <spec>        Write a skill as an Agent Skills folder
  agentsql skill list --db <spec>                       List skills
  agentsql tool init <dir> [--runtime python|javascript]  Start a tool folder (tool.yaml, handler, tests)
  agentsql tool test <dir> [--target …]                 Run the tool's tests where it would run
  agentsql tool dev <dir> --db <spec>                   Register the tool to run from this folder (development)
  agentsql tool deploy <dir> --db <spec> [--target auto|sandbox|lambda|http] [--role <arn>] [--region <r>] [--skip-tests]
                                                        Test, then register: sandbox if it needs nothing else,
                                                        otherwise a Lambda function (tagged agentsql:tool=true) or HTTP endpoint
  agentsql tool drafts --db <spec>                      Tools agents wrote that need packages not approved for the sandbox
  agentsql tool deploy-draft <name> --db <spec> --role <arn> --subnets <ids> --security-groups <ids> [--region <r>] [--allow-internet]
                                                        Deploy an approved draft as a Lambda function with no route out, and
                                                        make it the agent's tool
  agentsql python-packages fetch <name>... [--dir <d>] [--from <url|folder|pyodide-*.tar.bz2>]
                                                        Fetch Pyodide packages (and what they need) for the sandbox, checked
                                                        against Pyodide's lockfile; run on each executor's machine
  agentsql python-packages list [--dir <d>]             Packages fetched on this machine
  agentsql python-packages allowed|allow <name>|disallow <name> --db <spec>
                                                        The packages this tenant's code tools may use (allow/disallow: ADMIN)

  agentsql chat <agent> --db <spec> [--thread <id>] [--no-executor] [--verbose]
                                                        Talk to an agent in the terminal, with live replies
  agentsql chat --demo                                  The same with a built-in support agent (no setup, no keys)
  agentsql serve --db <spec> [--port 8080] [--host 127.0.0.1] [--token t] [--executor] [--cors <origin>]
                                                        HTTP gateway for conversations with Server-Sent Events
  agentsql studio --db <spec> [--port 7700] [--token t] [--executor] [--mcp f.json] [--proxy <postgres url via agentsql-proxy>]
                                                        Web console: build, run, chat, approve, memory, evals, SQL
  agentsql export <agent>... --db <spec> [--format sql|agentsql|json] [--out file]
                                                        An agent with its subagents, tools, skills, policies, tests, models
                                                        and memory scope, as a SQL script (default) or a JSON bundle
  agentsql import <file.sql|file.json> --db <spec> [--proxy <url>] [--overwrite]
                                                        Recreate exported agents on this database (AgentSQL statements need --proxy)
  agentsql grant <privs> <kind> <name> <grantee> --db <spec> [--grant-option] [--with-tools]
                                                        Grant privileges (comma-separated, e.g. INVOKE or "EXECUTE,USE")
  agentsql revoke <privs> <kind> <name> <grantee> --db <spec> [--cascade] [--with-tools]
  agentsql access mode [open|enforced] --db <spec>      Show or set the security mode
  agentsql access show <principal> | <kind> <name>      What a principal holds, or who holds what on an object
  agentsql access whoami | principal <name> [--kind user|service] [--pg-role r]
                  | owner <kind> <name> <new owner> | run-as <agent> caller|owner
  agentsql memory stats <scope> --db <spec> [--batch n]  Reuse rate and cost per success, overall and per batch of runs
  agentsql memory extract --db <spec>                   Run pending extraction jobs (cheap-model Gherkin) and exit
  agentsql memory eval-extraction --provider anthropic|bedrock|scripted --model <id> [--cases f.json]
                                                        Score an extractor model on the extraction eval set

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
/** The embedding model: --embedder or AGENTSQL_EMBEDDER; local by default (a small model run in-process). */
function embedder(flags: Record<string, string>) {
  return createEmbedder(flags.embedder ?? process.env.AGENTSQL_EMBEDDER ?? 'local');
}

function executor(client: AgentSQL, flags: Record<string, string>) {
  let warned = false;
  return new Executor({
    ...(flags.id ? { id: flags.id } : {}),   // a name for this executor (e.g. the server's), recorded on the runs it does
    embedder: embedder(flags),
    db: client.db,
    connectionWorker: flags.connection_worker !== 'off',   // Studio runs its own (its page is the sign-in callback)
    model: providerRegistry({ anthropic: new AnthropicModel(), bedrock: new BedrockModel(), scripted: new ScriptedModel({}) }),
    mcpServers: mcpConfig(flags),
    functions: { allowLocalCommands: !!flags['allow-local-functions'] || process.env.AGENTSQL_ALLOW_LOCAL_FUNCTIONS === '1' },
    concurrency: flags.concurrency ? Number(flags.concurrency) : 10,
    onEvent: (e) => {
      if (!flags.quiet) { console.log(JSON.stringify({ t: new Date().toISOString(), ...e })); return; }
      // even when quiet, say when the database is unreachable (first failure) and when it is back
      if (e.type === 'db_error' && e.failures === 1) console.error(`executor: database unavailable, retrying: ${e.error}`);
      if (e.type === 'db_recovered') console.error('executor: database reachable again');
      // say once if the embedding model can't be used; search then matches words only
      if (e.type === 'embedding_error' && !warned) { warned = true; console.error(`executor: embedding model ${e.model} unavailable, searching by words until it works: ${e.error}`); }
      if (e.type === 'embedded' && warned) { warned = false; console.error(`executor: embedding model ${e.model} working`); }
    },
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
      if (pos[1] === 'new') {
        if (!pos[2]) throw new Error('usage: agentsql migrate new <name>');
        console.log(`created ${newMigration(pos.slice(2).join(' '))}`);
        return;
      }
      const db = await openDb(flags.db ?? process.env.AGENTSQL_DB ?? 'pglite', { tenant: flags.tenant, principal: flags.principal });
      try {
        if (pos[1] === 'status') {
          for (const m of await migrationStatus(db)) {
            console.log(`${m.state.padEnd(8)} ${m.file}${m.appliedAt ? `  (${m.appliedAt})` : ''}`);
          }
          return;
        }
        if (pos[1]) throw new Error('usage: agentsql migrate [status | new <name>] --db <spec>');
        const ran = await runMigrations(db, { outOfOrder: !!flags['out-of-order'], log: (l) => console.log(l) });
        console.log(ran.length ? `${ran.length} file(s) applied` : 'schema is up to date');
      } finally { await db.close(); }
      return;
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
    case 'embeddings': {   // status, or embed everything now
      const c = await open(flags);
      try {
        if (pos[1] === 'backfill') {
          const e = embedder(flags);
          if (!e) throw new Error('no embedder (--embedder off)');
          const w = new EmbeddingWorker(c.db, e);
          let total = 0; let n: number;
          while ((n = await w.drain(1, 64)) > 0) { total += n; process.stdout.write(`\r${total} embedded with ${e.id}`); }
          console.log(total ? '' : `nothing to embed with ${e.id}`);
        } else {
          const st = (await c.sql('SELECT * FROM memory.embedding_status()')).rows;
          const pgv = (await c.sql('SELECT memory.pgvector() AS v')).rows[0].v;
          console.log(`pgvector: ${pgv ? 'yes' : 'no (searching in plain SQL)'}`);
          if (!st.length) console.log('no vectors yet: run an executor with an embedder, or agentsql embeddings backfill');
          for (const r of st) console.log(`${r.model}\t${r.kind}\t${r.items}\t${r.dims} dims`);
        }
      } finally { await c.close(); }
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
    case 'export': {
      const agents = pos.slice(1);
      if (!agents.length) throw new Error('usage: agentsql export <agent>... --db <spec> [--format sql|agentsql|json] [--out file]');
      const c = await open(flags);
      const b = await exportBundle(c, agents, { name: flags.name ?? agents.join('+') });
      const fmt = flags.format === 'agentsql' ? 'native' : flags.format ?? 'sql';   // native: the earlier name, still accepted
      if (!['sql', 'native', 'json'].includes(fmt)) throw new Error('--format must be sql, agentsql or json');
      const text = fmt === 'json' ? JSON.stringify(b, null, 2) + '\n' : bundleToSql(b, { format: fmt as SqlFormat });
      if (flags.out) { fs.writeFileSync(flags.out, text); console.error(`wrote ${flags.out}: ${b.agents.length} agents, ${b.tools.length} tools, ${b.policies.length} policies, ${b.skills.length} skills`); }
      else process.stdout.write(text);
      await c.close(); return;
    }
    case 'import': {
      const file = pos[1];
      if (!file) throw new Error('usage: agentsql import <file.sql|file.json> --db <spec> [--proxy <url>] [--overwrite]');
      const text = fs.readFileSync(file, 'utf8');
      const c = await open(flags);
      try {
        if (file.endsWith('.json')) {
          const r = await importBundle(c, JSON.parse(text), { overwrite: !!flags.overwrite });
          console.log(JSON.stringify({ created: r.created.length, skipped: r.skipped }, null, 2));
        } else if (usesNativeSql(text)) {
          if (!flags.proxy) throw new Error(`${file} uses native statements (CREATE AGENT …): pass --proxy <postgres url through agentsql-proxy>`);
          const db = await openDb(flags.proxy, { tenant: flags.tenant, principal: flags.principal });
          try { await db.exec(text); } finally { await db.close(); }
          console.log(`imported ${file} through the proxy`);
        } else {
          await c.db.exec(text);
          console.log(`imported ${file}`);
        }
      } finally { await c.close(); }
      return;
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
    case 'chat': {
      const here = path.dirname(fileURLToPath(import.meta.url));
      const ts = import.meta.url.endsWith('.ts');
      if (flags.demo) {
        const c = await AgentSQL.open('pglite');
        const sup = await import(path.join(here, '..', 'examples', `support.${ts ? 'ts' : 'js'}`));
        const ref = await import(path.join(here, '..', 'examples', `refund.${ts ? 'ts' : 'js'}`));
        await sup.setupSupport(c);
        const ledger = path.join(os.tmpdir(), `agentsql-chat-ledger-${process.pid}.json`);
        const server = path.join(here, '..', 'examples', `payments-mcp-server.${ts ? 'ts' : 'js'}`);
        const ex = new Executor({
          db: c.db, id: 'chat-executor', pollMs: 50,
          model: new ScriptedModel({ ...ref.refundScripts(), ...sup.supportScripts() }),
          mcpServers: { payments: { command: process.execPath, args: ts ? ['--import', 'tsx', server] : [server], env: { PAYMENTS_LEDGER: ledger } } },
        });
        console.log('Demo: support_agent on an in-memory database with a scripted model. Try "my order arrived broken", then A-1042 (or A-2001 for one that needs approval).');
        await runChat({ client: c, agent: 'support_agent', executor: ex, verbose: !!flags.verbose });
        await c.close();
        return;
      }
      if (!pos[1] && !flags.thread) throw new Error('usage: agentsql chat <agent> --db <spec>  (or agentsql chat --demo)');
      const c = await open(flags);
      const ex = flags['no-executor'] ? undefined : executor(c, { ...flags, quiet: 'true' });
      await runChat({ client: c, agent: pos[1], threadId: flags.thread, executor: ex, verbose: !!flags.verbose });
      await c.close();
      return;
    }
    case 'serve': {
      const c = await open(flags);
      const ex = flags.executor ? executor(c, flags) : undefined;
      ex?.start();
      const server = createGateway({ client: c, token: flags.token ?? process.env.AGENTSQL_GATEWAY_TOKEN, corsOrigin: flags.cors });
      const port = Number(flags.port ?? 8080);
      const host = flags.host ?? '127.0.0.1';
      server.listen(port, host, () => console.log(`agentsql gateway on http://${host}:${port}${ex ? ` with executor ${ex.id}` : ''}`));
      const shutdown = async () => { server.close(); await ex?.stop(); await c.close(); process.exit(0); };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      return;
    }
    case 'studio': {
      const c = await open(flags);
      const ex = flags.executor ? executor(c, { ...flags, quiet: flags.verbose ? '' : 'true', connection_worker: 'off' }) : undefined;
      ex?.start();
      const consoleDb = flags.proxy ? await openDb(flags.proxy, { tenant: flags.tenant, principal: flags.principal }, { max: 2 }) : undefined;
      const token = flags.token ?? process.env.AGENTSQL_STUDIO_TOKEN ?? crypto.randomBytes(12).toString('hex');
      const server = createStudio({ client: c, token, consoleDb, executor: ex, makeExecutor: () => executor(c, { ...flags, quiet: 'true' }) });
      const port = Number(flags.port ?? 7700);
      const host = flags.host ?? '127.0.0.1';
      server.listen(port, host, () => {
        console.log(`Agentgres Studio on http://${host}:${port}/?token=${token}`);
        console.log(`  executor: ${ex ? 'running in this process' : 'none (start one, or pass --executor)'}; SQL console: ${consoleDb ? 'native SQL through the proxy' : 'plain SQL (pass --proxy for native statements)'}`);
      });
      const shutdown = async () => { server.close(); await ex?.stop(); await consoleDb?.close(); await c.close(); process.exit(0); };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      return;
    }
    case 'memory': {
      if (pos[1] === 'eval-extraction') {
        const providers: Record<string, any> = { anthropic: new AnthropicModel(), bedrock: new BedrockModel(), scripted: new ScriptedModel({}) };
        const prov = flags.provider ?? 'scripted';
        if (!providers[prov]) throw new Error(`unknown provider ${prov}`);
        const cases = flags.cases ? JSON.parse(fs.readFileSync(flags.cases, 'utf8')).cases : defaultExtractionCases();
        const options = flags.region ? { region: flags.region } : {};
        const r = await runExtractionEval(providers[prov], { name: flags.model ?? prov, provider: prov, options }, cases);
        console.table(r.cases.map((x) => ({ case: x.id, score: x.score, accepted: x.accepted, ...x.metrics, error: x.error ?? '' })));
        console.log(JSON.stringify(r.summary, null, 2));
        process.exit(r.summary.accepted === 1 ? 0 : 1);
      }
      const c = await open(flags);
      if (pos[1] === 'extract') {
        const ex = executor(c, flags);
        console.log(JSON.stringify({ processed: await ex.extractMemory() }));
        await ex.stop();
      } else if (pos[1] === 'stats') {
        console.log(JSON.stringify(await c.memoryStats(pos[2]), null, 2));
        console.table(await c.memoryStatsSeries(pos[2], Number(flags.batch ?? 10)));
      } else throw new Error('usage: agentsql memory stats|extract|eval-extraction');
      await c.close(); return;
    }
    case 'grant':
    case 'revoke': {
      const [, privs, kind, name, who] = pos;
      if (!privs || !kind || !name || !who) throw new Error(`usage: agentsql ${cmd} <privs> <kind> <name> <grantee> --db <spec>`);
      const list = privs.split(',').map((x) => x.trim()).filter(Boolean);
      const c = await open(flags);
      try {
        const n = cmd === 'grant'
          ? await c.grant(list, { kind, name }, who, { grantOption: !!flags['grant-option'], withTools: !!flags['with-tools'] })
          : await c.revoke(list, { kind, name }, who, { cascade: !!flags.cascade, withTools: !!flags['with-tools'] });
        console.log(`${cmd === 'grant' ? 'granted' : 'revoked'} ${n}`);
      } finally { await c.close(); }
      return;
    }
    case 'access': {
      const c = await open(flags);
      try { await accessCommand(c, pos.slice(1), flags); } finally { await c.close(); }
      return;
    }
    case 'tool': {
      if (pos[1] === 'drafts' || pos[1] === 'deploy-draft') { await draftCommand(pos, flags); return; }
      await toolCommand(pos, flags);
      return;
    }
    case 'python-packages': {
      await packagesCommand(pos, flags);
      return;
    }
    default:
      console.log(HELP);
  }
}

async function accessCommand(c: AgentSQL, a: string[], flags: Record<string, string>) {
  const usage = () => { throw new Error('usage: agentsql access mode|show|whoami|principal|owner|run-as … (see agentsql --help)'); };
  switch (a[0]) {
    case 'mode':
      if (a[1] === 'open' || a[1] === 'enforced') console.log(JSON.stringify(await c.setSecurityMode(a[1]), null, 2));
      else console.log(await c.securityMode());
      return;
    case 'whoami': console.log(await c.whoami()); return;
    case 'show':
      if (a[2]) console.table(await c.showGrantsOn(a[1], a[2]));
      else if (a[1]) console.table(await c.showGrantsFor(a[1]));
      else usage();
      return;
    case 'principal':
      if (!a[1]) usage();
      await c.createPrincipal(a[1], { kind: (flags.kind as any) ?? 'user', pgRole: flags['pg-role'] });
      console.log(`principal ${a[1]}`); return;
    case 'owner': if (!a[3]) usage(); await c.alterOwner(a[1], a[2], a[3]); console.log(`${a[1]} ${a[2]} is owned by ${a[3]}`); return;
    case 'run-as':
      if (!a[1] || (a[2] !== 'caller' && a[2] !== 'owner')) usage();
      await c.setRunAs(a[1], a[2] as 'caller' | 'owner'); console.log(`${a[1]} runs with the ${a[2]}'s rights`); return;
    default: usage();
  }
}

async function toolCommand(pos: string[], flags: Record<string, string>) {
  const sub = pos[1];
  const dir = path.resolve(pos[2] ?? '.');
  if (sub === 'init') {
    const runtime = flags.runtime === 'javascript' || flags.runtime === 'js' ? 'javascript' : 'python';
    scaffold(dir, flags.name ?? path.basename(dir).replace(/[^a-z0-9_]/gi, '_').toLowerCase(), runtime);
    console.log(`created ${dir}: edit tool.yaml and the handler, then: agentsql tool test ${pos[2] ?? '.'}`);
    return;
  }
  const spec = loadTool(dir);
  const chosen = (flags.target && flags.target !== 'auto' ? flags.target : undefined) as Placement | undefined;
  const where = sub === 'dev' ? { where: 'local' as Placement, reason: 'development: runs from this folder' } : placement(spec, chosen);
  console.log(`${spec.name}: ${where.where} (${where.reason})`);

  const test = async () => {
    if (!spec.tests.length) { console.log('no tests in tool.yaml'); return true; }
    const results = await runToolTests(spec, where.where === 'sandbox' ? 'sandbox' : 'local');
    for (const r of results) console.log(`  ${r.ok ? 'pass' : 'FAIL'}  ${r.name}${r.ok ? '' : ` — ${r.message}`}`);
    const failed = results.filter((r) => !r.ok).length;
    console.log(failed ? `${failed} of ${results.length} tests failed` : `${results.length} tests passed`);
    return failed === 0;
  };

  if (sub === 'test') { process.exitCode = (await test()) ? 0 : 1; return; }
  if (sub !== 'dev' && sub !== 'deploy') { console.log(HELP); return; }
  if (!flags['skip-tests'] && !(await test())) {
    if (where.where === 'sandbox') console.log('hint: if it needs packages or the network, set network: true or add requirements.txt / package.json');
    process.exitCode = 1; return;
  }

  let target: Record<string, unknown> | undefined;
  if (where.where === 'lambda') {
    const zip = packageLambda(spec);
    const arn = await deployLambda(spec, zip, { roleArn: flags.role, region: flags.region, log: (s) => console.log(s) });
    target = { lambda: arn };
  } else if (where.where === 'http') {
    const url = flags['http-url'] ?? spec.http.url;
    if (!url) throw new Error('an HTTP target needs http.url in tool.yaml or --http-url');
    target = { http: { url, method: spec.http.method ?? 'POST', ...(spec.http.signing_secret ? { signing_secret: spec.http.signing_secret } : {}) } };
  }
  const c = await open(flags);
  try {
    const reg = registration(spec, where.where, target);
    const version = await c.createTool(reg as any);
    console.log(`registered ${spec.name} version ${version} as a ${reg.kind} tool${target ? ` → ${JSON.stringify(target)}` : ''}`);
    if (sub === 'dev') console.log('run the executor with --allow-local-functions (or AGENTSQL_ALLOW_LOCAL_FUNCTIONS=1) to let it run local tools');
  } finally {
    await c.close();
  }
}

async function packagesCommand(pos: string[], flags: Record<string, string>) {
  const sub = pos[1];
  const names = pos.slice(2);
  const dir = flags.dir ?? defaultPackageDir();
  if (sub === 'fetch') {
    if (!names.length) throw new Error('usage: agentsql python-packages fetch <name>... [--dir <d>] [--from <source>]');
    // names that aren't Pyodide's or the pinned file libraries: resolved from PyPI (pure-Python wheels) first
    const unknown = names.filter((n) => resolvePackages([parseRequirement(n)?.name ?? n], dir).unknown.length);
    if (unknown.length) {
      const got = await resolveFromPyPI(unknown, dir);
      for (const [n, why] of Object.entries(got.failed)) console.log(`  ${n}: ${why}`);
      if (Object.keys(got.failed).length) throw new Error('some packages could not be resolved');
    }
    const r = await fetchPackages(names.map((n) => parseRequirement(n)?.name ?? n), { dir, from: flags.from, log: (s) => console.log(`  fetched ${s}`) });
    console.log(`${dir}: ${r.fetched.length} fetched, ${r.present.length} already there`);
    console.log(`the executor finds them there${flags.dir ? ' when started with AGENTSQL_PYTHON_PACKAGES=' + dir : ''}; tools may use a package once an ADMIN allows it (agentsql python-packages allow <name>)`);
    return;
  }
  if (sub === 'list') {
    for (const p of installedPackages(dir)) console.log(`${p.name} ${p.version}`);
    return;
  }
  const c = await open(flags);
  try {
    if (sub === 'allowed') {
      const allowed: string[] = (await c.sql('SELECT agentsql.python_packages_allowed() AS p')).rows[0].p;
      const denied: string[] = (await c.sql('SELECT agentsql.python_packages_denied() AS d')).rows[0].d;
      for (const p of allowed) console.log(p === '*' ? '*   (any package; tools install what a task needs)' : `${p}${missingPackages([p], dir).length ? '   (not fetched on this machine)' : ''}`);
      for (const p of denied) console.log(`${p}   (disallowed)`);
    } else if (sub === 'allow' || sub === 'disallow') {
      if (!names.length) throw new Error(`usage: agentsql python-packages ${sub} <name>... --db <spec>`);
      for (const n of names) {
        const r = (await c.sql(`SELECT agentsql.${sub}_python_package($1) AS r`, [n])).rows[0].r;
        console.log(sub === 'allow' ? (r === '*' ? 'allowed any package (tools install what a task needs)' : `allowed ${r}${missingPackages([n], dir).length ? ' (fetched the first time a tool needs it, or now: agentsql python-packages fetch ' + n + ')' : ''}`)
          : `${r ? 'disallowed' : 'was not allowed:'} ${n}`);
      }
    } else {
      console.log(HELP);
    }
  } finally {
    await c.close();
  }
}

async function draftCommand(pos: string[], flags: Record<string, string>) {
  const c = await open(flags);
  try {
    if (pos[1] === 'drafts') {
      const rows = (await c.sql(`SELECT name, agent_name, status, packages, not_allowed, created_at FROM agentsql.tool_drafts
                                 WHERE tenant_id = agentsql.tenant() AND status NOT IN ('replaced') ORDER BY created_at DESC LIMIT 100`)).rows;
      for (const r of rows) console.log(`${r.name}  ${r.status}  by ${r.agent_name}  packages: ${r.packages.join(', ')}${r.status === 'pending' ? `  (not approved: ${r.not_allowed.join(', ')})` : ''}`);
      if (!rows.length) console.log('no tool drafts');
      return;
    }
    const name = pos[2];
    if (!name) throw new Error('usage: agentsql tool deploy-draft <name> --db <spec> --role <arn> --subnets <ids> --security-groups <ids>');
    const d: ToolDraft = (await c.sql('SELECT * FROM agentsql.tool_draft($1)', [name])).rows[0];
    if (d.status !== 'approved' && d.status !== 'deployed') throw new Error(`tool draft ${d.name} is ${d.status}: only an approved draft is deployed (approve it in the studio's inbox)`);
    // no route out: subnets without internet access, unless the person deploying it says otherwise
    const list = (v?: string) => (v ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    const subnetIds = list(flags.subnets ?? process.env.AGENTSQL_TOOL_SUBNETS);
    const securityGroupIds = list(flags['security-groups'] ?? process.env.AGENTSQL_TOOL_SECURITY_GROUPS);
    if (!flags['allow-internet'] && (!subnetIds.length || !securityGroupIds.length)) {
      throw new Error('a draft runs in a VPC with no route out: give --subnets and --security-groups (or AGENTSQL_TOOL_SUBNETS and '
        + 'AGENTSQL_TOOL_SECURITY_GROUPS), private subnets with no NAT gateway; or --allow-internet to deploy it without');
    }
    const spec = draftSpec(d);
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsql-tool-'));
    try {
      console.log(`${d.name}: written by ${d.agent_name}; installing ${d.packages.join(', ')} (binary wheels only)`);
      const zip = packageLambda(spec, out);
      const resolved = installedVersions(path.join(out, 'build'));
      console.log(`  installed: ${Object.entries(resolved).map(([k, v]) => `${k} ${v}`).join(', ') || 'nothing'}`);
      const arn = await deployLambda(spec, zip, { roleArn: flags.role, region: flags.region, log: (s) => console.log(`  ${s}`),
        ...(subnetIds.length ? { vpc: { subnetIds, securityGroupIds } } : {}) });
      const v = (await c.sql('SELECT agentsql.register_tool_draft($1, $2, $3, $4) AS v',
        [d.draft_id, JSON.stringify({ lambda: arn }), JSON.stringify(resolved), spec.timeout_ms])).rows[0].v;
      console.log(`registered ${d.name} version ${v}: agent ${d.agent_name}'s tool, running as ${arn}`);
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
      fs.rmSync(spec.dir, { recursive: true, force: true });
    }
  } finally {
    await c.close();
  }
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
