<script setup lang="ts">
import { ref } from 'vue';
import { withBase } from 'vitepress';

const REPO = 'https://github.com/tuneer-ai/AgentgresSQL';

// One refund, as the rows it leaves behind: what the agent proposed, what the database's rules said, what happened.
const ledger = [
  { seq: 1, step: 'get_order(A-2001)', gate: 'allowed', state: 'committed', tone: 'ok' },
  { seq: 2, step: 'fraud_check → risk 0.08', gate: 'allowed', state: 'committed', tone: 'ok' },
  { seq: 3, step: 'issue_refund($900)', gate: 'refund_cap: approval', state: 'waiting', tone: 'wait' },
  { seq: 4, step: 'Ana approved it', gate: 'decision', state: 'recorded', tone: 'info' },
  { seq: 5, step: 'issue_refund($900)', gate: 'approved', state: 'committed', tone: 'ok' },
  { seq: 6, step: 'answer: refunded', gate: 'output checked', state: 'done', tone: 'done' },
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
        <p class="eyebrow"><span class="dot" /> Open source · control plane + runtime · in your Postgres</p>
        <h1>Every run, <span class="grad">a head start</span> for the next.</h1>
        <p class="lede">
          Agentgres is an open agent platform that brings agents, data, rules, and memory together in the PostgreSQL
          database customers already use, eliminating the need for separate frameworks, vector stores, workflow engines,
          and rules services—each with its own copy of the data. Agents work on live systems under each organization’s
          rules, and every run compounds: what worked, what was learned, and the tools and skills one agent builds become
          available to every agent and person. With one database, compounding knowledge, and open collaboration,
          Agentgres helps teams build agents that start from everything the organization has already learned—not from zero.
        </p>
        <ul class="pillars">
          <li><b>One database</b><span>agents, data, rules and memory</span></li>
          <li><b>Compounding knowledge</b><span>each run starts ahead of the last</span></li>
          <li><b>Open collaboration</b><span>what one agent builds, all can use</span></li>
        </ul>
        <div class="ctas">
          <a class="btn primary" :href="withBase('/guide/')">Get started</a>
          <a class="btn" :href="withBase('/guide/pingu')">Meet Pingu</a>
          <a class="btn ghost" :href="REPO">GitHub ↗</a>
        </div>
      </div>
      <figure class="ledger" aria-label="An agent run, as rows">
        <div class="ledger-head">
          <span class="lights"><i /><i /><i /></span>
          <code>SELECT * FROM steps WHERE run_id = 'r-7f3a';</code>
        </div>
        <div class="rows">
          <div class="row th"><span>#</span><span>step</span><span class="gate">gate</span><span>status</span></div>
          <div v-for="(r, i) in ledger" :key="r.seq" class="row" :class="r.tone" :style="{ animationDelay: `${0.35 + i * 0.55}s` }">
            <span class="seq">{{ r.seq }}</span><span class="step">{{ r.step }}</span>
            <span class="gate">{{ r.gate }}</span><span class="state">{{ r.state }}</span>
          </div>
        </div>
        <figcaption>A refund over $500 waited for a person. The rule is one line of SQL; the proof is the rows.</figcaption>
      </figure>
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
        <pre><code><span v-for="l in quick" :key="l" class="cmd">{{ l }}</span></code></pre>
      </div>
    </section>

    <!-- proof -->
    <section class="wrap">
      <h2>Measured, and honest about it</h2>
      <p class="sub">From our memory benchmark: the same 48 refund requests, with memory on and off.</p>
      <div class="stats">
        <div class="stat"><b>96%</b><span>of runs reused a learned plan</span></div>
        <div class="stat"><b>−19%</b><span>model calls per run (3.84 vs 4.75)</span></div>
        <div class="stat"><b>−9%</b><span>cost per successful run</span></div>
        <a class="stat link" :href="withBase('/guide/compare')"><b>vs</b><span>LangGraph, Temporal, DBOS and Claude Code, including what they do better</span></a>
      </div>
      <p class="fine">Scripted model, cost estimated from prompt size: these show relative effort, not real spend. <a :href="`${REPO}/blob/main/docs/memory-benchmark.md`">Method and numbers</a>.</p>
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
.ag-home code, .ag-home pre { font-variant-ligatures: none; }
.ag-home { --ok: #22c55e; --wait: #f59e0b; --info: #60a5fa; padding-bottom: 48px; }
.wrap { max-width: 1152px; margin: 0 auto; padding: 0 24px; }
.ag-home > section { margin-top: 104px; }
h2 { font-size: 30px; line-height: 1.2; font-weight: 700; letter-spacing: -0.015em; margin: 0 0 10px; color: var(--vp-c-text-1); }
.sub { color: var(--vp-c-text-2); max-width: 680px; margin: 0 0 28px; line-height: 1.6; }
a { text-decoration: none; }

/* grid items shrink to their column: a long code line scrolls instead of widening the page */
.hero > *, .doors > *, .try > *, .groups > *, .stats > * { min-width: 0; }

/* hero */
.ag-home > .hero { margin-top: 64px; }
.hero { display: grid; grid-template-columns: 1.05fr 1fr; gap: 48px; align-items: center; }
.eyebrow { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; color: var(--vp-c-text-2); border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft); padding: 4px 12px; border-radius: 999px; margin: 0 0 20px; }
.dot { width: 7px; height: 7px; border-radius: 50%; background: var(--ok); box-shadow: 0 0 0 4px rgba(34, 197, 94, 0.15); }
h1 { font-size: 56px; line-height: 1.06; font-weight: 700; letter-spacing: -0.025em; margin: 0; color: var(--vp-c-text-1); }
.grad { background: var(--vp-home-hero-name-background); -webkit-background-clip: text; background-clip: text; color: transparent; }
.lede { font-size: 16px; line-height: 1.65; color: var(--vp-c-text-2); margin: 20px 0 20px; max-width: 540px; }
.pillars { list-style: none; padding: 0; margin: 0 0 28px; display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; max-width: 560px; }
.pillars li { margin: 0; padding: 10px 12px; border-radius: 12px; border: 1px solid var(--vp-c-divider); background: var(--vp-c-bg-soft); }
.pillars b { display: block; font-size: 14px; color: var(--vp-c-text-1); }
.pillars span { display: block; font-size: 12.5px; line-height: 1.4; color: var(--vp-c-text-3); margin-top: 2px; }
.ctas { display: flex; flex-wrap: wrap; gap: 12px; }
.ctas.center { justify-content: center; }
.btn { display: inline-block; padding: 10px 20px; border-radius: 999px; font-weight: 600; font-size: 15px; border: 1px solid var(--vp-c-border);
  color: var(--vp-c-text-1); background: var(--vp-c-bg-soft); transition: border-color .2s, transform .2s; }
.btn:hover { border-color: var(--vp-c-brand-1); transform: translateY(-1px); }
.btn.primary { background: var(--vp-c-brand-3); border-color: transparent; color: #fff; }
.btn.primary:hover { background: var(--vp-c-brand-2); }
.btn.ghost { background: transparent; border-color: transparent; color: var(--vp-c-text-2); }

/* the ledger */
.ledger { margin: 0; border: 1px solid var(--vp-c-divider); border-radius: 16px; background: var(--vp-c-bg-elv); overflow: hidden;
  box-shadow: 0 24px 60px -24px rgba(109, 92, 232, 0.35); }
.ledger-head { display: flex; align-items: center; gap: 12px; padding: 12px 16px; border-bottom: 1px solid var(--vp-c-divider); background: var(--vp-c-bg-soft); }
.ledger-head code { font-family: var(--vp-font-family-mono); font-size: 12px; color: var(--vp-c-text-2); background: none; padding: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.lights { display: inline-flex; gap: 6px; }
.lights i { width: 10px; height: 10px; border-radius: 50%; background: var(--vp-c-default-soft); }
.rows { padding: 8px 0; font-family: var(--vp-font-family-mono); font-size: 12.5px; }
.row { display: grid; grid-template-columns: 28px 1.5fr 1.25fr 84px; gap: 10px; padding: 8px 16px; align-items: center;
  opacity: 0; transform: translateY(6px); animation: rowin .45s ease forwards; border-left: 2px solid transparent; }
.row.th { opacity: 1; transform: none; animation: none; color: var(--vp-c-text-3); font-size: 11px; text-transform: uppercase; letter-spacing: .06em; }
.row .seq { color: var(--vp-c-text-3); }
.row .step { color: var(--vp-c-text-1); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.row .gate { color: var(--vp-c-text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.row .state { justify-self: start; font-size: 11px; padding: 2px 8px; border-radius: 999px; background: var(--vp-c-default-soft); color: var(--vp-c-text-2); }
.row.ok .state { color: var(--ok); background: rgba(34, 197, 94, 0.12); }
.row.wait { border-left-color: var(--wait); background: rgba(245, 158, 11, 0.06); }
.row.wait .state { color: var(--wait); background: rgba(245, 158, 11, 0.14); }
.row.info .state { color: var(--info); background: rgba(96, 165, 250, 0.14); }
.row.done .state { color: #fff; background: var(--vp-c-brand-3); }
.ledger figcaption { padding: 12px 16px 14px; font-size: 13px; color: var(--vp-c-text-3); border-top: 1px solid var(--vp-c-divider); }
@keyframes rowin { to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) { .row { animation: none; opacity: 1; transform: none; } }

/* the loop */
.band h2, .band .sub { text-align: center; margin-left: auto; margin-right: auto; }
.loop { list-style: none; padding: 0; margin: 0; display: grid; grid-template-columns: repeat(5, 1fr); gap: 0; position: relative; counter-reset: none; }
.loop::before { content: ''; position: absolute; top: 19px; left: 10%; right: 10%; height: 2px;
  background: linear-gradient(90deg, var(--vp-c-brand-soft), var(--vp-c-brand-1), var(--vp-c-brand-soft)); }
.loop li { position: relative; text-align: center; padding: 0 12px; margin: 0; }
.loop .n { position: relative; display: inline-grid; place-items: center; width: 40px; height: 40px; border-radius: 50%; font-weight: 700;
  background: var(--vp-c-bg); border: 2px solid var(--vp-c-brand-1); color: var(--vp-c-brand-1); }
.loop li:nth-child(2) .n { background: var(--vp-c-brand-3); color: #fff; border-color: var(--vp-c-brand-3); box-shadow: 0 0 0 6px var(--vp-c-brand-soft); }
.loop strong { display: block; margin: 12px 0 6px; font-size: 16px; color: var(--vp-c-text-1); }
.loop p { margin: 0; font-size: 14px; line-height: 1.55; color: var(--vp-c-text-2); }

/* doors */
.doors { display: grid; grid-template-columns: 1.2fr 1fr; gap: 20px; }
.door { border: 1px solid var(--vp-c-divider); border-radius: 16px; padding: 28px; background: var(--vp-c-bg-soft); display: flex; flex-direction: column; }
.door h3 { margin: 4px 0 10px; font-size: 22px; line-height: 1.3; color: var(--vp-c-text-1); }
.door > p { color: var(--vp-c-text-2); line-height: 1.6; margin: 0 0 16px; }
.tag { font-size: 12px; text-transform: uppercase; letter-spacing: .08em; color: var(--vp-c-brand-1); font-weight: 700; margin: 0; }
.code { margin: 0 0 18px; padding: 16px 18px; border-radius: 12px; background: var(--vp-code-block-bg); border: 1px solid var(--vp-c-divider);
  font-family: var(--vp-font-family-mono); font-size: 12.5px; line-height: 1.7; color: var(--vp-c-text-1); overflow-x: auto; }
.more { margin-top: auto; color: var(--vp-c-brand-1); font-weight: 600; font-size: 15px; }
.more:hover { text-decoration: underline; }
.pingu { position: relative; background: radial-gradient(120% 80% at 100% 0%, var(--vp-c-brand-soft), transparent 60%), var(--vp-c-bg-soft); }
.pingu img { position: absolute; top: 20px; right: 20px; border-radius: 24px; }
.pingu h3 { padding-right: 120px; }
.pingu ul { margin: 18px 0 24px; padding: 0; list-style: none; color: var(--vp-c-text-2); line-height: 1.6; font-size: 15px; }
.pingu li { position: relative; padding-left: 22px; margin: 0 0 10px; }
.pingu li::before { content: ''; position: absolute; left: 4px; top: 8px; width: 7px; height: 7px; border-radius: 50%; background: var(--vp-c-brand-1); }

/* what's inside */
.groups { display: grid; grid-template-columns: repeat(3, 1fr); gap: 20px; margin-top: 24px; }
.gname { margin: 0; font-weight: 700; font-size: 18px; color: var(--vp-c-text-1); }
.gblurb { margin: 2px 0 14px; color: var(--vp-c-text-3); font-size: 14px; }
.card { display: block; padding: 16px 18px; margin-bottom: 12px; border-radius: 12px; border: 1px solid var(--vp-c-divider); background: var(--vp-c-bg-elv);
  transition: border-color .2s, transform .2s; }
.card:hover { border-color: var(--vp-c-brand-1); transform: translateY(-2px); }
.card strong { display: block; color: var(--vp-c-text-1); margin-bottom: 4px; }
.card span { color: var(--vp-c-text-2); font-size: 14px; line-height: 1.55; }
.all { margin: 8px 0 0; }
.try .more { display: inline-block; }
.all a { color: var(--vp-c-brand-1); font-weight: 600; }

/* try it */
.try { display: grid; grid-template-columns: 1fr 1.1fr; gap: 40px; align-items: center; }
.term { position: relative; border-radius: 14px; background: #0d0d10; border: 1px solid rgba(255, 255, 255, .08); padding: 18px 20px; }
.term pre { margin: 0; font-family: var(--vp-font-family-mono); font-size: 13.5px; line-height: 1.9; color: #e4e4e7; overflow-x: auto; }
.cmd { display: block; }
.cmd::before { content: '$ '; color: #8b7cf6; }
.copy { position: absolute; top: 10px; right: 10px; font-size: 12px; padding: 4px 10px; border-radius: 8px; color: #d4d4d8;
  background: rgba(255, 255, 255, .06); border: 1px solid rgba(255, 255, 255, .1); cursor: pointer; }
.copy:hover { background: rgba(255, 255, 255, .12); }

/* proof */
.stats { display: grid; grid-template-columns: repeat(4, 1fr); gap: 16px; }
.stat { border: 1px solid var(--vp-c-divider); border-radius: 14px; padding: 20px; background: var(--vp-c-bg-soft); }
.stat b { display: block; font-size: 36px; line-height: 1.1; font-weight: 700; letter-spacing: -0.02em;
  background: var(--vp-home-hero-name-background); -webkit-background-clip: text; background-clip: text; color: transparent; }
.stat span { display: block; margin-top: 8px; color: var(--vp-c-text-2); font-size: 14px; line-height: 1.5; }
.stat.link { transition: border-color .2s; }
.stat.link:hover { border-color: var(--vp-c-brand-1); }
.fine { margin-top: 14px; font-size: 13px; color: var(--vp-c-text-3); }
.fine a { color: var(--vp-c-brand-1); }

/* close */
.closer { text-align: center; padding: 56px 24px; border-radius: 24px; border: 1px solid var(--vp-c-divider);
  background: radial-gradient(80% 120% at 50% 0%, var(--vp-c-brand-soft), transparent 70%), var(--vp-c-bg-soft); max-width: 1104px; }
.closer img { margin: 0 auto 16px; }
.closer h2 { max-width: 640px; margin: 0 auto 24px; }

@media (max-width: 960px) {
  .hero, .doors, .try { grid-template-columns: 1fr; }
  .groups { grid-template-columns: 1fr; }
  .stats { grid-template-columns: repeat(2, 1fr); }
  .pillars { grid-template-columns: 1fr; }
  .loop { grid-template-columns: 1fr; gap: 20px; }
  .loop::before { display: none; }
  h1 { font-size: 40px; }
}
@media (max-width: 520px) {
  .row { grid-template-columns: 22px 1fr 76px; }
  .row .gate { display: none; }
  .pingu img { position: static; margin-bottom: 8px; }
  .pingu h3 { padding-right: 0; }
}
</style>
