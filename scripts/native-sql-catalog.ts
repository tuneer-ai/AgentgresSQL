/**
 * Build docs/native-sql-catalog.md: every native statement in docs/native-sql.md's examples, with the SQL
 * agentsql-proxy turns it into, from the proxy itself (so the page can't drift from the parser):
 *   cd proxy && cargo build --release && cd .. && npm run docs:catalog
 * Fails if an example doesn't translate, or if a statement family the proxy accepts has no example.
 */
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const proxy = process.env.AGENTSQL_PROXY_BIN ?? `${root}proxy/target/release/agentsql-proxy`;
if (!fs.existsSync(proxy)) { console.error(`no proxy at ${proxy}: cd proxy && cargo build --release`); process.exit(1); }
const doc = fs.readFileSync(`${root}docs/native-sql.md`, 'utf8');

/** Split SQL into statements at top-level semicolons (not in quotes, dollar quotes or comments). */
function split(sql: string): string[] {
  const out: string[] = []; let cur = ''; let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (c === '-' && sql[i + 1] === '-') { const e = sql.indexOf('\n', i); i = e < 0 ? sql.length : e; continue; }
    if (c === "'") { const e = sql.indexOf("'", i + 1); cur += sql.slice(i, e + 1); i = e + 1; continue; }
    if (c === '$') {
      const m = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i));
      if (m) { const e = sql.indexOf(m[0], i + m[0].length); cur += sql.slice(i, e + m[0].length); i = e + m[0].length; continue; }
    }
    if (c === ';') { if (cur.trim()) out.push(cur.trim()); cur = ''; i++; continue; }
    cur += c; i++;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const FAMILIES: [string, RegExp][] = [
  ['CREATE PREDICATE', /^CREATE (OR REPLACE )?PREDICATE\b/i],
  ['CREATE INFERENCE RULE', /^CREATE (OR REPLACE )?INFERENCE RULE\b/i],
  ['ADD / DROP TEST … INFERENCE RULE', /^(ADD TEST TO|DROP TEST FROM) INFERENCE RULE\b/i],
  ['TEST INFERENCE RULE / RULES', /^TEST INFERENCE RULES?\b/i],
  ['APPROVE / DENY INFERENCE RULE', /^(APPROVE|DENY) INFERENCE RULE\b/i],
  ['DROP PREDICATE / INFERENCE RULE', /^DROP (PREDICATE|INFERENCE RULE)\b/i],
  ['MAP / UNMAP TOOL', /^(MAP|UNMAP) TOOL\b/i],
  ['PROVE', /^PROVE\b/i],
  ['CONFIRM / FORGET FACT', /^(CONFIRM|FORGET) FACT\b/i],
  ['SHOW OUTDATED MEMORY / CONFIRM FILE', /^(SHOW OUTDATED MEMORY|CONFIRM FILE)\b/i],
  ['CREATE MODEL', /^CREATE (OR REPLACE )?MODEL\b/i], ['CREATE TOOL', /^CREATE (OR REPLACE )?TOOL\b/i],
  ['CREATE AGENT', /^CREATE (OR REPLACE )?AGENT\b/i], ['CREATE SKILL', /^CREATE (OR REPLACE )?SKILL\b/i],
  ['CREATE MEMORY SCOPE', /^CREATE (OR REPLACE )?MEMORY SCOPE\b/i], ['CREATE POLICY', /^CREATE (OR REPLACE )?POLICY\b/i],
  ['CREATE PRINCIPAL', /^CREATE PRINCIPAL\b/i], ['CREATE ENTITY', /^CREATE (OR REPLACE )?ENTITY\b/i],
  ['CREATE ACTION', /^CREATE (OR REPLACE )?ACTION\b/i], ['CREATE SURFACE', /^CREATE (OR REPLACE )?SURFACE\b/i],
  ['GRANT', /^GRANT\b/i], ['REVOKE', /^REVOKE\b/i], ['ALTER … OWNER', /^ALTER\b/i], ['SET SECURITY MODE', /^SET SECURITY MODE\b/i],
  ['RUN AGENT', /^RUN AGENT\b/i], ['APPROVE / DENY', /^(APPROVE|DENY)\b/i], ['CANCEL RUN', /^CANCEL RUN\b/i], ['REPLAY RUN', /^REPLAY RUN\b/i],
  ['SHOW', /^SHOW\b/i], ['ATTACH / DETACH SKILL', /^(ATTACH|DETACH) SKILL\b/i], ['TEST POLICY / POLICIES', /^TEST POLICI?(Y|ES)\b/i],
  ['ADD TEST TO POLICY', /^ADD TEST TO POLICY\b/i], ['PIN / UNPIN / ACCEPT SURFACE', /^(PIN|UNPIN|ACCEPT) SURFACE\b/i],
  ['CREATE CONNECTION', /^CREATE CONNECTION\b/i], ['ALTER CONNECTION … SHARE WITH', /^ALTER CONNECTION\b/i],
  ['REFRESH / DROP CONNECTION', /^(REFRESH|DROP) CONNECTION\b/i],
  ['REMEMBER / SHARE FACT', /^(REMEMBER|SHARE FACT)\b/i], ['FORGET RUN', /^FORGET RUN\b/i],
  ['RETIRE / PROMOTE PLAN, REWORD PLANS', /^((RETIRE|PROMOTE) PLAN|REWORD PLANS)\b/i], ['ALIAS / UNALIAS ENTITY', /^(ALIAS|UNALIAS) ENTITY\b/i],
  ['CREATE DATASET / SCORER / EVAL', /^CREATE (DATASET|SCORER|EVAL)\b/i], ['ADD CASE TO DATASET', /^ADD CASES? TO DATASET\b/i],
  ['ACTIVATE AGENT', /^ACTIVATE AGENT\b/i], ['RATE RUN', /^RATE RUN\b/i], ['CREATE BUDGET', /^CREATE BUDGET\b/i],
  ['CREATE AUTOMATION', /^CREATE AUTOMATION\b/i], ['ENABLE / DISABLE AUTOMATION', /^(ENABLE|DISABLE) AUTOMATION\b/i],
  ['START THREAD / SEND MESSAGE / ANSWER RUN', /^(START THREAD|SEND MESSAGE|ANSWER RUN)\b/i], ['ALTER / CLOSE THREAD', /^(ALTER|CLOSE) THREAD\b/i],
  ['ALLOW / DISALLOW', /^(ALLOW|DISALLOW) (HOST|PYTHON PACKAGE)\b/i], ['CREATE MOCK', /^CREATE MOCK\b/i],
  ['PUBLISH / RETIRE / EXPORT SKILL', /^(PUBLISH|RETIRE|EXPORT) SKILL\b/i],
];
// ALTER CONNECTION and ALTER THREAD are their own; other ALTERs are access (ALTER … OWNER)
const family = (s: string) => (/^ALTER CONNECTION\b/i.test(s) ? 'ALTER CONNECTION … SHARE WITH' : /^ALTER THREAD\b/i.test(s) ? 'ALTER / CLOSE THREAD'
  : FAMILIES.find(([, re]) => re.test(s))?.[0]);

// the examples, by the doc's ### sections under ## Grammar
const sections: { title: string; items: { native: string; sql: string }[] }[] = [];
let title = ''; let inGrammar = false;
const blocks = doc.split('\n');
for (let i = 0; i < blocks.length; i++) {
  const line = blocks[i];
  if (/^## /.test(line)) inGrammar = /^## Grammar/.test(line);
  if (/^### /.test(line)) title = line.replace(/^### /, '');
  if (!inGrammar || !/^```sql/.test(line)) continue;
  let j = i + 1; const body: string[] = [];
  while (j < blocks.length && !/^```/.test(blocks[j])) body.push(blocks[j++]);
  i = j;
  for (const st of split(body.join('\n'))) {
    if (!family(st)) continue;   // plain SQL in an example (SELECT …) isn't native
    let sec = sections.find((s) => s.title === title);
    if (!sec) sections.push(sec = { title, items: [] });
    // a syntax outline ([optional] parts, … , a | b, <placeholders>) is shown as syntax, not translated
    if (/\[[^\]]*\]|…|\s\|\s|<[a-z_ ]+>/i.test(st.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '$$$$').replace(/'[^']*'/g, "''"))) { sec.items.push({ native: st, sql: '' }); continue; }
    let sql: string;
    try { sql = execFileSync(proxy, ['translate', st], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
    catch (e: any) { console.error(`does not translate (${title}):\n${st}\n${e.stderr || e.message}`); process.exit(1); }
    sec.items.push({ native: st, sql });
  }
}
const covered = new Set(sections.flatMap((s) => s.items.filter((x) => x.sql).map((x) => family(x.native))));
const missing = FAMILIES.map(([f]) => f).filter((f) => !covered.has(f));
if (missing.length) { console.error(`no example in docs/native-sql.md for: ${missing.join(', ')}`); process.exit(1); }

const n = sections.reduce((a, s) => a + s.items.filter((x) => x.sql).length, 0);
const md = [`# Every native statement, and the SQL it becomes`, '',
  `<!-- generated by scripts/native-sql-catalog.ts from docs/native-sql.md and agentsql-proxy: don't edit by hand -->`, '',
  `Agentgres adds ${FAMILIES.length} kinds of statement to SQL. Through [agentsql-proxy](native-sql.md), any Postgres client can send them; the proxy turns each one into a call to the \`agentsql.*\` functions, which run in Postgres with the same checks as when you call them yourself. This page shows all ${n} examples from the [statement reference](native-sql.md), each with exactly what the proxy sends to Postgres. It is generated by running the proxy on them, so it always matches the parser.`, '',
  '| Statement | What it does |', '|---|---|',
  ...FAMILIES.map(([f]) => `| \`${f}\` | ${({
    'CREATE MODEL': 'Register a model (provider, options, secret reference)', 'CREATE TOOL': 'Define a tool: SQL, HTTP, code, function, MCP or agent',
    'CREATE AGENT': 'Define an agent: model, tools, instructions, output fields, options', 'CREATE SKILL': 'Write a skill (instructions, files, tools)',
    'CREATE MEMORY SCOPE': 'Create a learning-memory scope', 'CREATE POLICY': 'A check every step must pass: deny, warn or require approval',
    'CREATE PRINCIPAL': 'A user or service that grants and ownership name', 'CREATE ENTITY': 'A table for an app, with row-level security',
    'CREATE ACTION': 'An operation on an entity, with REQUIRES and APPROVAL', 'CREATE SURFACE': 'A screen over actions',
    GRANT: 'Give a privilege (USE, EXECUTE, INVOKE, …), optionally WITH GRANT OPTION or WITH TOOLS', REVOKE: 'Take a privilege back (CASCADE)',
    'ALTER … OWNER': 'Change an object’s owner', 'SET SECURITY MODE': 'Open or enforced, per tenant', 'RUN AGENT': 'Start a run',
    'APPROVE / DENY': 'Decide an approval, or a plan waiting for sign-off', 'CANCEL RUN': 'Cancel a run, with a reason', 'REPLAY RUN': 'Replay a run (shadow, stub)',
    SHOW: 'Look at runs, approvals, agents, tools, policies, models, skills, grants, connections, memory, messages, replays, packages and eval runs', 'ATTACH / DETACH SKILL': 'Give an agent a skill, or take it away',
    'TEST POLICY / POLICIES': 'Run policy tests', 'ADD TEST TO POLICY': 'A test case for a policy: a context and PASS or FAIL',
    'PIN / UNPIN / ACCEPT SURFACE': 'Pin a surface version, unpin it, accept a draft',
    'CREATE CONNECTION': 'Connect an outside service (MCP server) from the catalog or by URL: sign-in or a token from env',
    'ALTER CONNECTION … SHARE WITH': 'Choose which agents may use a connection (Pingu always can)',
    'CREATE PREDICATE': 'Declare what rules can use: types, allowed values, how long it stays fresh',
    'CREATE INFERENCE RULE': 'Say what follows from the facts',
    'ADD / DROP TEST … INFERENCE RULE': 'A test case for a rule: the facts given, and what must follow',
    'TEST INFERENCE RULE / RULES': 'Run rule tests',
    'APPROVE / DENY INFERENCE RULE': 'Decide a rule that an agent suggested',
    'DROP PREDICATE / INFERENCE RULE': 'Remove a predicate or a rule',
    'MAP / UNMAP TOOL': 'Save what a tool returns as verified facts, or stop',
    'PROVE': 'Ask whether something follows, with its proof or what is missing',
    'SHOW OUTDATED MEMORY / CONFIRM FILE': 'What was built on a fact that changed, and keeping a file as it is',
    'CONFIRM / FORGET FACT': 'Vouch for a fact, or remove it',
    'REFRESH / DROP CONNECTION': 'List a connection\u2019s tools again, or disconnect it',
    'REMEMBER / SHARE FACT': 'Keep a fact in memory, for you, a group or everyone; share one more widely', 'FORGET RUN': 'Remove what a run taught memory',
    'RETIRE / PROMOTE PLAN, REWORD PLANS': 'Stop reusing a learned plan, prefer it, or have it reworded',
    'ALIAS / UNALIAS ENTITY': 'Say two names in the context graph are one thing, or not',
    'CREATE DATASET / SCORER / EVAL': 'An eval: its cases, how answers are scored, and the threshold to pass',
    'ADD CASE TO DATASET': 'A case for an eval, written out or taken from past runs', 'ACTIVATE AGENT': 'Make an agent version the one runs use',
    'RATE RUN': 'Feed your judgment of a run back into learned plans', 'CREATE BUDGET': 'A spending limit per day, week or month',
    'CREATE AUTOMATION': 'Run an action when an app\u2019s rows change', 'ENABLE / DISABLE AUTOMATION': 'Turn an automation on or off',
    'START THREAD / SEND MESSAGE / ANSWER RUN': 'Talk to an agent, and answer its questions',
    'ALTER / CLOSE THREAD': 'Change the model a conversation uses, or end it',
    'ALLOW / DISALLOW': 'Which Python packages code tools may use, and which hosts built connectors may reach',
    'CREATE MOCK': 'A canned tool result for stub runs and evals',
    'PUBLISH / RETIRE / EXPORT SKILL': 'Publish a draft skill, retire a skill, or export one' } as Record<string, string>)[f]} |`), ''];
for (const s of sections) {
  md.push(`## ${s.title}`, '');
  for (const it of s.items) {
    if (!it.sql) { md.push('Syntax:', '', '```sql', it.native, '```', ''); continue; }
    md.push('```sql', it.native + ';', '```', '', 'becomes', '', '```sql', it.sql.replace(/;?\s*$/, ';'), '```', '');
  }
}
fs.writeFileSync(`${root}docs/native-sql-catalog.md`, md.join('\n'));
console.log(`docs/native-sql-catalog.md: ${n} statements in ${sections.length} sections, all ${FAMILIES.length} kinds covered`);
