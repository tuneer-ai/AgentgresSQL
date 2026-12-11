<script setup lang="ts">
import { ref } from 'vue';
import { withBase } from 'vitepress';

const REPO = 'https://github.com/tuneer-ai/AgentgresSQL';

// One refund, as a live run: what the agent proposed, what the database's rules said, and what happened. Each line
// is a row in agentsql.steps.
const session = [
  { t: 'cmd', x: "run refund_agent 'Order A-2001 arrived broken, refund $900'" },
  { t: 'muted', x: 'Looking up the order…' },
  { t: 'ok', x: 'get_order(A-2001) · allowed · committed' },
  { t: 'ok', x: 'fraud_check → risk 0.08 · committed' },
  { t: 'sql', x: 'issue_refund($900)' },
  { t: 'sql', x: '  CHECK (:amount <= 500 OR approval_granted())', indent: true },
  { t: 'wait', x: 'Held by refund_cap: waiting for a person' },
  { t: 'ok', x: 'Ana approved: photos verified' },
  { t: 'ok', x: 'issue_refund($900) · committed, never repeated' },
  { t: 'ok', x: 'Plan remembered: the next refund starts here' },
];

const loop = [
  { k: 'Propose', d: 'The model picks the next step: a tool, a sub-agent, an answer.' },
  { k: 'Check', d: 'SQL rules read your live tables, the run so far and the spend, before anything runs.' },
  { k: 'Act', d: 'The tool runs once. A crash never repeats a write.' },
  { k: 'Record', d: 'Every step is a row: query it, audit it, replay it.' },
  { k: 'Learn', d: 'Plans that worked are reused, so the next run takes fewer steps.' },
];

const groups = [
  {
    name: 'Govern', blurb: 'Rules the model can\'t talk its way around.',
    items: [
      { t: 'Policies & approvals', d: 'Allow, deny or ask a person, per action, with rules that query your data.', link: '/features/policies' },
      { t: 'Evals', d: 'Test agents against cases before a change ships, and score live runs.', link: '/features/evals' },
      { t: 'Connections', d: 'Google Workspace, Microsoft 365, GitHub and more, with each person\'s own sign-in.', link: '/features/connections' },
    ],
  },
  {
    name: 'Endure', blurb: 'Work that outlives the process that started it.',
    items: [
      { t: 'Survives crashes', d: 'Progress is saved step by step; any executor carries on.', link: '/guide/why' },
      { t: 'Parallel work', d: 'map_agent fans a list out to sub-agents on any machine.', link: '/features/parallel-work' },
      { t: 'Apps in SQL', d: 'Entities, actions and screens that run as the person using them.', link: '/features/apps' },
    ],
  },
  {
    name: 'Grow', blurb: 'Agents that get better at your work.',
    items: [
      { t: 'Memory', d: 'Facts, people and plans that worked, kept per person, team or everyone.', link: '/features/memory' },
      { t: 'Context graph', d: 'What runs touched and decided, and why, as a graph you can walk.', link: '/features/context-graph' },
      { t: 'Skills', d: 'Procedures agents load when a task calls for them, and share in a feed.', link: '/features/skills' },
    ],
  },
];

const sql = `CREATE AGENT support MODEL claude
  TOOLS (get_order, issue_refund)
  INSTRUCTIONS 'Look the order up before doing anything.'
  OUTPUT (decision text CHECK IN ('refunded', 'declined', 'need_info'));

CREATE POLICY refund_cap ON TOOL issue_refund
  CHECK (:amount <= 500 OR approval_granted())
  ELSE REQUIRE APPROVAL FROM finance;`;

const quick = ['git clone https://github.com/tuneer-ai/AgentgresSQL.git', 'cd AgentgresSQL', 'npm install', 'npm run demo'];
const copied = ref(false);
async function copy() {
  try { await navigator.clipboard.writeText(quick.join('\n')); copied.value = true; setTimeout(() => (copied.value = false), 1600); } catch { /* no clipboard */ }
}
</script>
<template>
  <div class="ag-home">
    <!-- hero -->
    <section class="hero wrap">
      <div class="hero-copy">
        <p class="eyebrow">Open agent control plane + runtime · in Postgres</p>
        <h1>Every run, a <em>head start</em> for the next.</h1>
        <p class="lede">
          Agentgres is an open agent platform that brings agents, data, rules, and memory together in the PostgreSQL
          database customers already use, eliminating the need for separate frameworks, vector stores, workflow engines,
          and rules services—each with its own copy of the data. Agents work on live systems under each organization’s
          rules, and every run compounds: what worked, what was learned, and the tools and skills one agent builds become
          available to every agent and person. With one database, compounding knowledge, and open collaboration,
          <strong>Agentgres helps teams build agents that start from everything the organization has already learned—not from zero.</strong>
        </p>
        <div class="ctas">
          <a class="btn primary" :href="withBase('/guide/')">Get started →</a>
          <a class="btn" :href="withBase('/guide/pingu')">Meet Pingu</a>
          <a class="btn ghost" :href="REPO">GitHub ↗</a>
        </div>
        <div class="stats">
          <div><b>96%</b><span>of runs reused a learned plan</span></div>
          <div><b>−19%</b><span>model calls per run</span></div>
          <div><b>1</b><span>database for agents, data, rules and memory</span></div>
        </div>
      </div>
      <div class="panel-wrap">
        <figure class="panel" aria-label="A refund agent's run, line by line">
          <div class="panel-head"><span class="lights"><i /><i /><i /></span><span>Agentgres — live run</span></div>
          <div class="lines">
            <div v-for="(l, i) in session" :key="i" class="line" :class="l.t" :style="{ animationDelay: `${0.3 + i * 0.42}s` }">
              <template v-if="l.t === 'cmd'">&gt; {{ l.x }}</template>
              <template v-else-if="l.t === 'ok'"><span class="mark">✓</span> {{ l.x }}</template>
              <template v-else-if="l.t === 'wait'"><span class="mark">⏸</span> {{ l.x }}</template>
              <template v-else>{{ l.x }}</template>
            </div>
          </div>
        </figure>
        <p class="panel-note">↑ a sample run: every line is a row you can query</p>
      </div>
    </section>

    <!-- three ideas -->
    <section class="wrap pillars">
      <div><p class="label">One database</p><p>Agents, data, rules and memory in the Postgres you already run. No separate vector store, workflow engine or rules service.</p></div>
      <div><p class="label">Compounding knowledge</p><p>Plans that worked, facts and decisions are kept, so each run starts ahead of the last.</p></div>
      <div><p class="label">Open collaboration</p><p>The tools, skills and agents one agent builds are shared for every agent and person to use.</p></div>
    </section>

    <!-- the loop -->
    <section class="wrap band">
      <h2>One loop, and all of it in the database</h2>
      <p class="sub">Postgres is the control plane: it holds the rules, the state and the memory. Executors on any machine are the runtime: they do the work, but only the steps the database allows.</p>
      <ol class="loop">
        <li v-for="(s, i) in loop" :key="s.k">
          <span class="n">{{ i + 1 }}</span>
          <strong>{{ s.k }}</strong>
          <p>{{ s.d }}</p>
        </li>
      </ol>
    </section>

    <!-- two doors -->
    <section class="wrap doors">
      <div class="door">
        <p class="tag">For builders</p>
        <h3>Agents, tools and rules are SQL statements</h3>
        <p>Define them in SQL, TypeScript or REST. Your data stays where it is; agents reach it only through the tools you give them.</p>
        <pre class="code"><code>{{ sql }}</code></pre>
        <a class="more" :href="withBase('/guide/start-sql')">Build your first agent in ten minutes →</a>
      </div>
      <div class="door pingu">
        <p class="tag">For everyone</p>
        <h3>Pingu, a general agent your team can share</h3>
        <img :src="withBase('/pingu.webp')" alt="Pingu, the Agentgres penguin" width="112" height="112" />
        <ul>
          <li>Documents, decks, spreadsheets and analysis from a chat</li>
          <li>Works in Google Workspace and Microsoft 365 with each person's own sign-in</li>
          <li>Remembers people and how they like things, privately</li>
          <li>Builds live apps when a file isn't enough</li>
        </ul>
        <a class="more" :href="withBase('/guide/pingu')">See what Pingu can do →</a>
      </div>
    </section>

    <!-- what's inside -->
    <section class="wrap">
      <h2>What's inside</h2>
      <div class="groups">
        <div v-for="g in groups" :key="g.name" class="group">
          <p class="gname">{{ g.name }}</p>
          <p class="gblurb">{{ g.blurb }}</p>
          <a v-for="it in g.items" :key="it.t" class="card" :href="withBase(it.link)">
            <strong>{{ it.t }}</strong>
            <span>{{ it.d }}</span>
          </a>
        </div>
      </div>
      <p class="all"><a :href="withBase('/features/all')">Every feature, in one list →</a></p>
    </section>

    <!-- try it -->
    <section class="wrap try">
      <div>
        <h2>Running in a minute</h2>
        <p class="sub">The demo runs a support agent on an embedded Postgres with a scripted model: no database and no API key needed.</p>
        <a class="more" :href="withBase('/guide/install')">Install for real: Postgres, executors, Studio →</a>
      </div>
      <div class="term">
        <button class="copy" type="button" @click="copy">{{ copied ? 'Copied' : 'Copy' }}</button>
        <pre><code><span v-for="l in quick" :key="l" class="shell">{{ l }}</span></code></pre>
      </div>
    </section>

    <!-- proof -->
    <section class="wrap proof">
      <div>
        <h2>Measured, and honest about it</h2>
        <p class="sub">The numbers above come from our memory benchmark: the same 48 refund requests, with memory on and off
          (96% of runs reused a plan; 3.84 model calls per run instead of 4.75; 9% lower cost per success). The model was
          scripted and cost estimated from prompt size, so they show relative effort, not real spend.
          <a :href="`${REPO}/blob/main/docs/memory-benchmark.md`">Method and numbers</a>.</p>
      </div>
      <a class="compare" :href="withBase('/guide/compare')">
        <span class="label">How Agentgres compares</span>
        <strong>LangGraph, Temporal, DBOS and Claude Code, including what they do better →</strong>
      </a>
    </section>

    <!-- close -->
    <section class="wrap closer">
      <img :src="withBase('/logo.svg')" alt="" width="56" height="56" />
      <h2>Your data already lives in Postgres. Now your agents can too.</h2>
      <div class="ctas center">
        <a class="btn primary" :href="withBase('/guide/')">Read the guide</a>
        <a class="btn" :href="withBase('/cookbook/')">Browse the cookbook</a>
        <a class="btn ghost" :href="withBase('/reference')">Reference</a>
      </div>
    </section>
  </div>
</template>

<style scoped>
.ag-home { --ok: var(--ag-mint); --wait: #f5b84b; padding-bottom: 56px; }
.ag-home code, .ag-home pre, .ag-home .lines { font-variant-ligatures: none; font-feature-settings: 'calt' 0, 'liga' 0; }
.wrap { max-width: 1152px; margin: 0 auto; padding: 0 24px; }
.ag-home > section { margin-top: 112px; }
.ag-home > .hero { margin-top: 72px; }
/* grid items shrink to their column: a long code line scrolls instead of widening the page */
.hero > *, .doors > *, .try > *, .groups > *, .proof > *, .pillars > * { min-width: 0; }
h2 { font-family: var(--ag-serif); font-weight: 400; font-size: 38px; line-height: 1.12; letter-spacing: -0.005em; margin: 0 0 12px; color: var(--vp-c-text-1); }
.sub { color: var(--vp-c-text-2); max-width: 700px; margin: 0 0 28px; line-height: 1.65; }
.sub a, .fine a { color: var(--vp-c-brand-1); }
a { text-decoration: none; }
/* the mono, letter-spaced labels of the Tuneer site */
.eyebrow, .label, .tag, .gname, .panel-head, .panel-note, .loop .n {
  font-family: var(--vp-font-family-mono); text-transform: uppercase; letter-spacing: 0.16em; }

/* hero */
.hero { display: grid; grid-template-columns: 1.02fr 1fr; gap: 64px; align-items: start; }
.eyebrow { font-size: 12px; color: var(--ag-mint); margin: 8px 0 28px; }
h1 { font-family: var(--ag-serif); font-weight: 400; font-size: 68px; line-height: 1.02; letter-spacing: -0.01em; margin: 0; color: var(--vp-c-text-1); }
h1 em { font-family: var(--vp-font-family-base); font-style: italic; font-weight: 600; letter-spacing: -0.035em; color: var(--ag-mint); }
.lede { font-size: 16.5px; line-height: 1.75; color: var(--vp-c-text-3); margin: 32px 0 36px; max-width: 560px; }
.lede strong { color: var(--vp-c-text-1); font-weight: 500; }
.ctas { display: flex; flex-wrap: wrap; gap: 14px; }
.ctas.center { justify-content: center; }
.btn { display: inline-block; padding: 11px 24px; border-radius: var(--ag-radius); font-weight: 500; font-size: 15px; border: 1px solid var(--vp-c-border);
  color: var(--vp-c-text-1); background: transparent; transition: border-color .2s, background .2s; }
.btn:hover { border-color: var(--vp-c-text-3); }
.btn.primary { background: var(--vp-c-brand-3); border-color: var(--vp-c-brand-3); color: var(--vp-button-brand-text); }
.btn.primary:hover { background: var(--vp-c-brand-2); }
.btn.ghost { border-color: transparent; color: var(--vp-c-text-3); }
.btn.ghost:hover { color: var(--vp-c-text-1); }
.stats { display: grid; grid-template-columns: repeat(3, auto); justify-content: start; gap: 48px; margin-top: 56px; padding-top: 32px; border-top: 1px solid var(--vp-c-divider); }
.stats b { display: block; font-family: var(--ag-serif); font-weight: 400; font-size: 38px; line-height: 1; color: var(--vp-c-text-1); }
.stats span { display: block; margin-top: 8px; font-size: 13px; line-height: 1.45; color: var(--vp-c-text-3); max-width: 150px; }

/* the live run panel */
.panel-wrap { padding-top: 14px; }
.panel { margin: 0; background: var(--vp-c-bg-elv); border: 1px solid var(--vp-c-divider); border-top: 3px solid var(--ag-mint); border-radius: 0; padding: 0 28px 24px; }
.panel-head { display: flex; align-items: center; gap: 16px; padding: 20px 0 16px; border-bottom: 1px solid var(--vp-c-divider); font-size: 11px; color: var(--vp-c-text-3); }
.lights { display: inline-flex; gap: 7px; }
.lights i { width: 8px; height: 8px; border-radius: 50%; background: var(--vp-c-default-soft); }
.lights i:first-child { background: var(--ag-mint); }
.lines { padding-top: 18px; font-size: 13.5px; line-height: 1.85; }
.line { color: var(--vp-c-text-2); opacity: 0; transform: translateY(4px); animation: linein .4s ease forwards; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.line.cmd { color: var(--ag-mint); }
.line.muted { color: var(--vp-c-text-3); }
.line.ok { color: var(--ag-mint); }
.line.ok .mark, .line.wait .mark { display: inline-block; width: 16px; }
.line.sql { color: var(--ag-sql); font-family: var(--vp-font-family-mono); font-size: 12.5px; white-space: pre; }
.line.wait { color: var(--wait); }
.panel-note { font-size: 10.5px; color: var(--vp-c-text-3); margin: 14px 0 0; letter-spacing: 0.08em; text-transform: none; }
@keyframes linein { to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) { .line { animation: none; opacity: 1; transform: none; } }

/* three ideas */
.pillars { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1px; background: var(--vp-c-divider); border: 1px solid var(--vp-c-divider); padding: 0 !important; max-width: 1104px; }
.pillars > div { background: var(--vp-c-bg); padding: 28px; }
.pillars .label { font-size: 11.5px; color: var(--ag-mint); margin: 0 0 10px; }
.pillars p:not(.label) { margin: 0; color: var(--vp-c-text-2); line-height: 1.65; font-size: 15px; }

/* the loop */
.band h2, .band .sub { text-align: center; margin-left: auto; margin-right: auto; }
.loop { list-style: none; padding: 0; margin: 0; display: grid; grid-template-columns: repeat(5, 1fr); position: relative; }
.loop::before { content: ''; position: absolute; top: 19px; left: 10%; right: 10%; height: 1px; background: var(--vp-c-border); }
.loop li { position: relative; text-align: center; padding: 0 12px; margin: 0; }
.loop .n { position: relative; display: inline-grid; place-items: center; width: 40px; height: 40px; font-size: 13px; letter-spacing: 0;
  background: var(--vp-c-bg); border: 1px solid var(--vp-c-border); color: var(--vp-c-text-2); }
.loop li:nth-child(2) .n { background: var(--ag-mint); color: #0f1116; border-color: var(--ag-mint); }
.loop strong { display: block; margin: 14px 0 6px; font-size: 16px; color: var(--vp-c-text-1); font-weight: 600; }
.loop p { margin: 0; font-size: 14px; line-height: 1.6; color: var(--vp-c-text-3); }

/* doors */
.doors { display: grid; grid-template-columns: 1.2fr 1fr; gap: 20px; }
.door { border: 1px solid var(--vp-c-divider); padding: 32px; background: var(--vp-c-bg-elv); display: flex; flex-direction: column; }
.door h3 { margin: 10px 0 12px; font-family: var(--ag-serif); font-weight: 400; font-size: 28px; line-height: 1.15; color: var(--vp-c-text-1); }
.door > p { color: var(--vp-c-text-2); line-height: 1.65; margin: 0 0 18px; }
.tag { font-size: 11.5px; color: var(--ag-mint); margin: 0; }
.code { margin: 0 0 20px; padding: 18px 20px; background: var(--vp-code-block-bg); border: 1px solid var(--vp-c-divider);
  font-family: var(--vp-font-family-mono); font-size: 12.5px; line-height: 1.75; color: var(--ag-sql); overflow-x: auto; }
.more { margin-top: auto; color: var(--vp-c-brand-1); font-weight: 500; font-size: 15px; }
.more:hover { text-decoration: underline; text-underline-offset: 3px; }
.pingu { position: relative; }
.pingu img { position: absolute; top: 24px; right: 24px; border-radius: 6px; }
.pingu h3 { padding-right: 124px; }
.pingu ul { margin: 18px 0 24px; padding: 0; list-style: none; color: var(--vp-c-text-2); line-height: 1.6; font-size: 15px; }
.pingu li { position: relative; padding-left: 22px; margin: 0 0 10px; }
.pingu li::before { content: '✓'; position: absolute; left: 0; color: var(--ag-mint); }

/* what's inside */
.groups { display: grid; grid-template-columns: repeat(3, 1fr); gap: 24px; margin-top: 28px; }
.gname { margin: 0; font-size: 12px; color: var(--ag-mint); }
.gblurb { margin: 6px 0 16px; color: var(--vp-c-text-3); font-size: 14px; }
.card { display: block; padding: 18px 20px; margin-bottom: 12px; border: 1px solid var(--vp-c-divider); background: var(--vp-c-bg-elv); transition: border-color .2s; }
.card:hover { border-color: var(--ag-mint); }
.card strong { display: block; color: var(--vp-c-text-1); margin-bottom: 4px; font-weight: 600; }
.card span { color: var(--vp-c-text-3); font-size: 14px; line-height: 1.55; }
.all { margin: 10px 0 0; }
.all a { color: var(--vp-c-brand-1); font-weight: 500; }

/* try it */
.try { display: grid; grid-template-columns: 1fr 1.1fr; gap: 48px; align-items: center; }
.try .more { display: inline-block; }
.term { position: relative; background: #0b0d11; border: 1px solid #202226; border-top: 3px solid var(--ag-mint); padding: 20px 22px; }
.term pre { margin: 0; font-family: var(--vp-font-family-mono); font-size: 13.5px; line-height: 1.9; color: #e5eaef; overflow-x: auto; }
.shell { display: block; }
.shell::before { content: '$ '; color: #72f2ce; }
.copy { position: absolute; top: 12px; right: 12px; font-family: var(--vp-font-family-mono); font-size: 11px; text-transform: uppercase; letter-spacing: .12em;
  padding: 4px 10px; color: #a3aab6; background: transparent; border: 1px solid #272b33; cursor: pointer; }
.copy:hover { color: #72f2ce; border-color: #72f2ce; }

/* proof */
.proof { display: grid; grid-template-columns: 1.4fr 1fr; gap: 40px; align-items: center; }
.compare { display: block; padding: 28px; border: 1px solid var(--vp-c-divider); background: var(--vp-c-bg-elv); transition: border-color .2s; }
.compare:hover { border-color: var(--ag-mint); }
.compare .label { display: block; font-size: 11.5px; color: var(--ag-mint); margin-bottom: 10px; }
.compare strong { color: var(--vp-c-text-1); font-weight: 500; line-height: 1.5; }

/* close */
.closer { text-align: center; padding: 64px 24px; border: 1px solid var(--vp-c-divider); border-top: 3px solid var(--ag-mint); background: var(--vp-c-bg-elv); max-width: 1104px; }
.closer img { margin: 0 auto 18px; }
.closer h2 { max-width: 640px; margin: 0 auto 28px; }

@media (max-width: 960px) {
  .hero, .doors, .try, .proof { grid-template-columns: 1fr; gap: 40px; }
  .groups, .pillars { grid-template-columns: 1fr; }
  .loop { grid-template-columns: 1fr; gap: 20px; }
  .loop::before { display: none; }
  h1 { font-size: 48px; }
  h2 { font-size: 32px; }
}
@media (max-width: 520px) {
  .stats { grid-template-columns: 1fr 1fr; gap: 28px; }
  .panel { padding: 0 18px 20px; }
  .pingu img { position: static; margin-bottom: 8px; }
  .pingu h3 { padding-right: 0; }
}
</style>
