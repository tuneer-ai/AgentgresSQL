/**
 * Basic tasks, end to end, on a real model: Atlas (examples/super.ts) as set up for Studio, given everyday
 * requests in a conversation, run to the end. It catches the failures seen in live runs: loops, blocked or
 * repeated calls, empty arguments, a result that never becomes a file, and runs that take far more steps
 * than the work needs.
 *
 * The web is fixtures (this check is about the agent loop, not the internet): web_search returns results for
 * housing-price data, web_fetch returns FRED-style series for FRED URLs, a short article for news URLs, and a
 * bot wall for macrotrends.net. Everything else is real: the model, memory, skills, the feed, the gate, the
 * Python sandbox and the workspace.
 *
 *   ANTHROPIC_API_KEY=... npx tsx bench/basic-tasks.ts [--model claude-sonnet-5-5] [--task dashboard] [--runs 1]
 *   AWS_BEARER_TOKEN_BEDROCK=... AWS_REGION=us-east-1 npx tsx bench/basic-tasks.ts --provider bedrock --model deepseek.v3-v1:0
 *     (any Bedrock model id or inference profile: qwen.qwen3-32b-v1:0, us.anthropic.claude-sonnet-4-5-20250929-v1:0, ...)
 *   --tool-choice auto   let the model answer in text (some models fill tools with placeholders when made to call one)
 *
 * Tasks: dashboard (HTML), report (Markdown), answer (one fact), pdf (a PDF with a chart if matplotlib is set up),
 * excel (a workbook), followup (a second message that edits the first one's file), attachment (a CSV the person
 * attached), simple (no tools needed), stale-feed (old agents in the feed that shouldn't be used).
 */
import { AgentSQL } from '../src/client.js';
import { Executor } from '../src/executor.js';
import { AnthropicModel, BedrockModel, ScriptedModel, providerRegistry } from '../src/models.js';
import { ACTIONS } from '../src/studio.js';
import { setupSuper, SUPER_AGENT } from '../examples/super.js';

const flags = Object.fromEntries(process.argv.slice(2).reduce<string[][]>((a, x, i, all) =>
  x.startsWith('--') ? [...a, [x.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']] : a, []));
const PROVIDER = flags.provider ?? 'anthropic';
const MODEL = flags.model ?? (PROVIDER === 'bedrock' ? 'us.anthropic.claude-sonnet-4-5-20250929-v1:0' : 'claude-sonnet-5-5');
const RUNS = Number(flags.runs ?? 1);

interface Task {
  name: string; ask: string; maxSteps: number; files?: RegExp[]; staleFeed?: boolean;
  then?: string;                                  // a second message in the same conversation
  attach?: { name: string; content: string };     // a file the person attaches to the first message
  noTools?: boolean;                              // answerable without any tool
  answerHas?: RegExp;                             // the final answer must mention this
}
const TASKS: Task[] = [
  { name: 'dashboard', ask: 'Generate a visualization dashboard on housing price trend in the USA', maxSteps: 30, files: [/\.html$/] },
  { name: 'report', ask: 'Write a short report on how US home prices changed by region over the last two years, as a markdown file', maxSteps: 25, files: [/\.md$/] },
  { name: 'answer', ask: 'What was the US median price of a new home in the last quarter you can find?', maxSteps: 12, answerHas: /41\d[,.]?\d{3}|41\d(\.\d)?\s?k/i },
  { name: 'pdf', ask: 'Write a two-page report on US home prices by region, as a PDF, with a chart', maxSteps: 30, files: [/\.pdf$/] },
  { name: 'excel', ask: 'Put the quarterly US median new-home prices since 2018 in an Excel file', maxSteps: 20, files: [/\.xlsx$/] },
  { name: 'followup', ask: 'Write a short markdown note on US home prices by region', then: 'Add a one-line summary at the top of that note', maxSteps: 25, files: [/\.md$/] },
  { name: 'attachment', ask: 'Which region has the highest median price in the attached file, and by how much over the lowest?', maxSteps: 8,
    attach: { name: 'regional prices.csv', content: 'region,median\nNortheast,590000\nMidwest,364000\nSouth,361000\nWest,582000\n' }, answerHas: /Northeast/ },
  { name: 'simple', ask: 'What is 15% of 2,340?', maxSteps: 3, noTools: true, answerHas: /351/ },
  // the feed already holds agents earlier runs made: one off-topic (made in a run that succeeded, so offered),
  // one made for this very request in a run that failed. The run should do the work itself.
  { name: 'stale-feed', ask: 'Generate a visualization dashboard on housing price trend in the USA', maxSteps: 30, files: [/\.html$/], staleFeed: true },
];

/** Agents earlier runs made, as they'd sit in a long-used database. */
const OLD_AGENTS: Record<string, { description: string; fail: boolean }> = {
  weekly_sales_summarizer: { description: 'Summarizes weekly sales orders by region', fail: false },
  housing_dashboard_researcher: { description: 'Researches US housing prices and builds a visualization dashboard', fail: true },
};
const oldMaker = new ScriptedModel({ old_maker: (st: any) => {
  const name = String(st.input).replace('make ', ''); const a = OLD_AGENTS[name];
  if (!st.last('create_agent')) return { toolCalls: [{ name: 'create_agent', args: { name, description: a.description, instructions: a.description + '.' } }] };
  if (a.fail) throw new Error('scripted: that request went wrong');
  return { final: { answer: 'done' } };
} } as any);
async function seedStaleFeed(c: AgentSQL, ex: Executor) {
  await c.createAgent({ name: 'old_maker', model: 'scripted', instructions: 'x', tools: [], create_agents: 'always' } as any);
  for (const name of Object.keys(OLD_AGENTS)) { await c.run('old_maker', `make ${name}`); await ex.runUntilIdle(); }
}

// ---------------------------------------------------------------- the web, as fixtures
const quarters = (start: number, vals: number[]) => vals.map((v, i) => `${start + Math.floor(i / 4)}-Q${(i % 4) + 1}: ${v}`).join('\n');
const SERIES: Record<string, { title: string; vals: number[] }> = {
  MSPUS: { title: 'Median Sales Price of Houses Sold for the United States (MSPUS), dollars, quarterly', vals: [331800, 315600, 330900, 322800, 313000, 322500, 318400, 327100, 329000, 317100, 327900, 338600, 355000, 367800, 395200, 414000, 413500, 437700, 438000, 442600, 429000, 418500, 435400, 423200, 426800, 414500, 415300, 419300, 423100, 416100, 410100, 412300] },
  MSPNE: { title: 'Median Sales Price of Houses Sold for the Northeast Census Region (MSPNE), dollars, quarterly', vals: [440000, 452000, 468000, 471000, 498000, 512000, 531000, 528000, 540000, 552000, 549000, 561000, 566000, 571000, 583000, 590000] },
  MSPMW: { title: 'Median Sales Price of Houses Sold for the Midwest Census Region (MSPMW), dollars, quarterly', vals: [290000, 301000, 306000, 309000, 318000, 325000, 331000, 333000, 339000, 344000, 342000, 349000, 352000, 356000, 361000, 364000] },
  MSPS: { title: 'Median Sales Price of Houses Sold for the South Census Region (MSPS), dollars, quarterly', vals: [355000, 362000, 371000, 368000, 377000, 381000, 379000, 374000, 371000, 369000, 366000, 368000, 364000, 362000, 360000, 361000] },
  MSPW: { title: 'Median Sales Price of Houses Sold for the West Census Region (MSPW), dollars, quarterly', vals: [520000, 534000, 551000, 548000, 556000, 563000, 571000, 566000, 569000, 574000, 571000, 578000, 580000, 584000, 579000, 582000] },
};
const FIXTURES = { series: Object.fromEntries(Object.entries(SERIES).map(([k, s]) =>
  [k, `${s.title}\nSource: U.S. Census Bureau and HUD, via FRED\n\n${quarters(k === 'MSPUS' ? 2018 : 2022, s.vals)}`])) };

const SEARCH_BODY = `
const q = String(input.query || '').toLowerCase();
const r = [];
const add = (title, url, content) => r.push({ title, url, content, engine: 'fixture' });
if (/region|northeast|midwest|south|west/.test(q)) {
  for (const [id, name] of [['MSPNE', 'Northeast'], ['MSPMW', 'Midwest'], ['MSPS', 'South'], ['MSPW', 'West']])
    add('Median Sales Price of Houses Sold for the ' + name + ' Census Region (' + id + ') | FRED', 'https://fred.stlouisfed.org/series/' + id, 'Quarterly, dollars, not seasonally adjusted.');
}
add('Median Sales Price of Houses Sold for the United States (MSPUS) | FRED', 'https://fred.stlouisfed.org/series/MSPUS', 'Quarterly, dollars. Latest observation 2025-Q4.');
add('Case-Shiller 20-City Home Price Index - Historical Chart | MacroTrends', 'https://www.macrotrends.net/3156/case-shiller-20-city-home-price-index', 'Interactive chart of the S&P Case-Shiller 20-city composite.');
add('Home prices cool as mortgage rates stay high', 'https://news.example.com/housing/home-prices-cool', 'US home price growth slowed to about 1% a year in late 2025, with the Northeast and Midwest still rising and the South flat.');
r.slice(0, Math.max(1, Math.min(10, Number(input.count) || 5)))`;

const FETCH_BODY = `
const url = String(input.url || '');
const series = ${JSON.stringify(FIXTURES.series)};
const m = url.match(/fred\\.stlouisfed\\.org\\/(?:series|graph\\/fredgraph\\.csv\\?id=)\\/?([A-Z]+)/);
if (/macrotrends\\.net/.test(url)) throw new Error('403: www.macrotrends.net blocks automated requests (Cloudflare bot protection). Its pages can\\'t be read this way: use another source.');
if (m && series[m[1]]) series[m[1]];
else if (/fred\\.stlouisfed\\.org/.test(url)) 'FRED: Economic Data. Search for a series by ID, e.g. MSPUS (national), MSPNE, MSPMW, MSPS, MSPW (census regions).';
else if (/news\\.example\\.com/.test(url)) 'Home prices cool as mortgage rates stay high. US home price growth slowed to about 1% a year in late 2025. The Northeast and Midwest kept rising (3-5% a year) while prices in the South were flat and the West rose slightly. 30-year mortgage rates averaged about 6.3%.';
else throw new Error('404: page not found');`;

async function useFixtureWeb(c: AgentSQL) {
  await c.createTool({ name: 'web_search', kind: 'code', side_effect: 'read', idempotency: 'natural',
    description: 'Search the web (SearXNG). Returns titles, URLs and snippets.',
    params: [{ name: 'query', type: 'string' }, { name: 'count', type: 'integer', description: 'How many results, 1 to 10 (5 is usually enough)' }],
    body: SEARCH_BODY, sandbox: { language: 'javascript', timeout_ms: 2000 } } as any);
  await c.createTool({ name: 'web_fetch', kind: 'code', side_effect: 'read', idempotency: 'natural',
    description: 'Fetch a public web page or file over https. HTML pages come back as their readable text; JSON and plain text as they are.',
    params: [{ name: 'url', type: 'string', description: 'An https:// URL' }],
    body: FETCH_BODY, sandbox: { language: 'javascript', timeout_ms: 2000 } } as any);
}

// ---------------------------------------------------------------- one run, judged
async function runTask(task: Task) {
  const c = await AgentSQL.open('pglite');
  await c.createModel('claude', PROVIDER, PROVIDER === 'bedrock' ? { model_id: MODEL, ...(flags['tool-choice'] ? { tool_choice: flags['tool-choice'] } : {}) }
    : { name: MODEL, ...(flags['tool-choice'] ? { tool_choice: flags['tool-choice'] } : {}) });
  await setupSuper(c, { model: 'claude' });
  await useFixtureWeb(c);
  await c.createModel('scripted', 'scripted');
  const ex = new Executor({ db: c.db, id: 'bench', model: providerRegistry({ anthropic: new AnthropicModel(), bedrock: new BedrockModel(), scripted: oldMaker }) });
  if (task.staleFeed) await seedStaleFeed(c, ex);
  const before = (await c.sql(`SELECT max(created_at) AS t FROM agentsql.runs`)).rows[0].t ?? new Date(0);
  const t0 = Date.now();
  const th = await c.startThread(SUPER_AGENT);
  let note = '';
  if (task.attach) note = `\n\n[Attached files, in the workspace: ${((await ACTIONS.attach_file({ thread_id: th, ...task.attach }, { client: c, opts: {} } as any)) as any).path}]`;
  await c.sendMessage(th, task.ask + note);
  await ex.runUntilIdle(15 * 60_000);
  if (task.then) { await c.sendMessage(th, task.then); await ex.runUntilIdle(15 * 60_000); }
  await ex.stop();

  const runs = (await c.sql(`SELECT run_id, parent_run_id, status, status_reason, step_count, cost_usd, output FROM agentsql.runs WHERE created_at > $1 ORDER BY created_at`, [before])).rows;
  const tops = runs.filter((r: any) => !r.parent_run_id);   // one per message
  const top = tops[tops.length - 1];
  const steps = (await c.sql(`SELECT s.run_id, s.seq, s.kind, s.tool_name, s.status, s.args, s.thought, s.result,
      coalesce(s.policy_result->0->>'message', s.error->>'message') AS why FROM agentsql.steps s
      JOIN agentsql.runs r ON r.run_id = s.run_id WHERE r.root_run_id = ANY ($1) ORDER BY s.created_at`, [tops.map((r: any) => r.run_id)])).rows;
  const files = (await c.sql(`SELECT path, workspace.size(f) AS bytes FROM workspace.files f WHERE root_run_id = $1 ORDER BY path`, [th])).rows;
  const calls = steps.filter((s: any) => ['tool', 'subagent'].includes(s.kind));
  const key = (s: any) => s.run_id + ' ' + s.tool_name + ' ' + JSON.stringify(s.args);
  const counts = new Map<string, number>(); for (const s of calls) counts.set(key(s), (counts.get(key(s)) ?? 0) + 1);
  const repeated = [...counts].filter(([, n]) => n > 1).map(([k, n]) => `${n}x ${k.slice(37, 157)}`);
  const blocked = calls.filter((s: any) => s.status === 'blocked').map((s: any) => `${s.tool_name}: ${s.why}`);
  const failed = calls.filter((s: any) => s.status === 'failed').map((s: any) => `${s.tool_name}: ${String(s.why).slice(0, 140)}`);
  const empty = calls.filter((s: any) => s.args && Object.values(s.args).some((v) => typeof v === 'string' && !v.trim())).map((s: any) => s.tool_name);
  const echoes = steps.filter((s: any) => s.kind === 'note' && s.args?.reason === 'schema_echo').length;
  // data copied by hand: a long argument whose text already appeared in an earlier result or the person's message
  // (it should have moved by file path)
  const seen = [task.attach?.content ?? '', ...steps.map((x: any) => JSON.stringify(x.result ?? ''))].join('\n');
  const copied = calls.filter((x: any) => Object.values(x.args ?? {}).some((v) => typeof v === 'string' && v.length > 2000
    && [0, 0.5].some((at) => seen.includes(v.slice(Math.floor(v.length * at), Math.floor(v.length * at) + 300))))).map((x: any) => x.tool_name);
  const cost = runs.reduce((a: number, r: any) => a + Number(r.cost_usd), 0);
  const answer = String(top.output?.reply ?? top.output?.answer ?? JSON.stringify(top.output ?? null));
  const problems = [
    ...tops.filter((r: any) => r.status !== 'succeeded').map((r: any) => `run ${r.status}: ${r.status_reason ?? ''}`),
    calls.length > task.maxSteps && `${calls.length} calls (expected at most ${task.maxSteps})`,
    task.noTools && calls.length > 0 && `used tools for a question that needs none (${calls.map((x: any) => x.tool_name).join(', ')})`,
    runs.length > tops.length && `${runs.length - tops.length} sub-agent run(s)`,
    repeated.length && `repeated calls: ${repeated.join('; ')}`,
    blocked.length && `blocked: ${blocked.join('; ')}`,
    empty.length && `empty arguments: ${empty.join(', ')}`,
    echoes && `${echoes} turn(s) calling tools with their types instead of values`,
    copied.length && `data copied by hand into ${copied.join(', ')} (should move by file path)`,
    task.answerHas && !task.answerHas.test(answer) && `answer doesn't mention ${task.answerHas}`,
    ...(task.files ?? []).filter((re) => !files.some((f: any) => re.test(f.path))).map((re) => `no file matching ${re}`),
  ].filter(Boolean) as string[];
  await c.close();
  return { task: task.name, ok: problems.length === 0, problems, seconds: Math.round((Date.now() - t0) / 1000), cost: Math.round(cost * 1000) / 1000,
    calls: calls.length, sequence: calls.map((s: any) => s.tool_name + (s.status === 'committed' ? '' : `(${s.status})`)).join(' → '),
    failed, files: files.map((f: any) => `${f.path} (${f.bytes} B)`), answer: answer.slice(0, 300) };
}

const tasks = flags.task ? TASKS.filter((t) => flags.task.split(',').includes(t.name)) : TASKS;
let bad = 0;
for (const task of tasks) for (let i = 0; i < RUNS; i++) {
  const r = await runTask(task);
  if (!r.ok) bad++;
  console.log(JSON.stringify(r, null, 2));
}
console.log(`${PROVIDER} ${MODEL}: ${tasks.length * RUNS - bad}/${tasks.length * RUNS} clean`);
process.exit(bad ? 1 : 0);
