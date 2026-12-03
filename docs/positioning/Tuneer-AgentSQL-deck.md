# Tuneer Agentgres: Deck (text version)

*November 2026 · draft for discussion. Every number comes from benchmarks in the Agentgres repository; sources and caveats are on each slide and in the appendix.*

---

## 1. Cover
**Tuneer Agentgres**
# One control plane for every agent
A shared Postgres control plane that governs every action, remembers every run, and turns what one agent learns into something every agent can use.
*Tuneer.AI · Mahesh Mishra · November 2026*

> Notes: The one line to remember: the harness runs anywhere, the brain is shared. Executors are stateless and run on any server. The rules, state, memory, and tools, skills and agents that agents make all live in one Postgres database.

---

## 2. The shift: agents are acting, and multiplying
**Enterprises are moving from one assistant to hundreds of agents, run by many teams on many servers.**
- **They act:** agents issue refunds, update records and change configuration. A mistake is now an action, not a wrong answer.
- **They multiply:** every team builds its own agents, in its own framework, on its own infrastructure.
- **They make things:** agents now write their own tools, skills and helper agents.

> Notes: The third point is new in 2026. When agents write code and procedures, where that work is kept decides who benefits from it.

---

## 3. The problem: every agent is a silo
| Silo | What it looks like today |
|---|---|
| **Rules** | Policies live in prompts and in each team's harness code. A new client, a bug or another framework can skip them. |
| **State** | Runs, memory and traces are spread across checkpoints, vector stores and tracing tools that share nothing with each other. |
| **Learning** | What one agent works out stays in its process, folder or machine. The next agent, team or server solves it again. |
| **Artifacts** | When teams do share, near-identical tools and skills pile up with no record of which ones work: tool and skill sprawl. |
| **Recovery** | A crash after a side effect can repeat it. Recovery tools replay fixed code, not a model's choices. |

> Notes: None of these is a model problem. They are data management problems: where shared state lives, how it is found, how it stays consistent and who may change it. Databases solved them for applications decades ago.

---

## 4. The cost of silos, measured
**Same model, same data, same 18 requests, three Claude Code setups (Claude Sonnet 5.5):**
- **A fresh folder per request:** $0.552. Nothing carries over.
- **One kept folder:** $0.481. It saved nothing on its own.
- **Told to save reusable scripts:** $0.566. It saved good scripts and reused them, but reading the notes and calling the scripts added a turn per request.

**On three servers:** scripts saved on server A were invisible to servers B and C. With a shared folder they could be seen, but phase-2 requests cost **27% more** ($0.0361 vs $0.0284 per request), and nothing recorded who used which script or whether it worked.

*Source: bench/claude-code-workload.ts and bench/multi-server.ts; single runs.*

> Notes: Claude Code is excellent at what it does. The point is structural: file-based reuse is local, unaccountable, and can't overcome a large fixed prompt.

---

## 5. Positioning
- **For** platform, AI and data teams running many agents across teams and servers
- **Who** need every agent governed the same way, and need what one agent learns to benefit all of them
- **Tuneer Agentgres is** a shared control plane for agents, built on Postgres
- **That** checks every action before it runs, records every run as queryable data, and shares the tools, skills and agents that agents make through an evidence-ranked feed
- **Unlike** agent frameworks that keep rules, state and learning inside each harness, or cloud agent stacks that lock all three into one vendor

> Notes: This is not "run your agents inside your business database." The control plane is its own Postgres, managed like any other: Aurora, Neon, Supabase, Lakebase or on-prem. Agents still reach business systems through tools.

---

## 6. Why a shared Postgres control plane
| What agents need | Why Postgres already has it |
|---|---|
| One source of truth for many workers | Transactions, row locks and `SKIP LOCKED` make a durable work queue that any number of stateless executors can share |
| Rules no client can skip | Triggers and constraints run inside the database, on every write, from every client |
| Accountability | Every run, step, decision, cost and use is a row. An audit question is one SQL query. |
| Search by meaning | pgvector stores embeddings beside the data they describe |
| Live updates | `LISTEN`/`NOTIFY` streams events to UIs and executors |
| Operations teams already trust it | Backups, replication, HA, RBAC, managed offerings in every cloud and on-prem |

**The harness becomes cattle; the database is the brain.** Add a server and it joins the pool with no new configuration, and nothing to keep in step.

> Notes: Durable-execution engines such as Temporal and DBOS proved the stateless-worker-plus-durable-state pattern. Tuneer Agentgres applies it to agents and adds the agent-specific parts: model-chosen actions, policies, memory and shared learning.

---

## 7. How it works: agents are data plus a loop
1. **Define:** models, tools, skills, agents and policies are SQL objects (`CREATE AGENT`, `CREATE POLICY`).
2. **Run:** a run is a row. Any executor on any server claims it under a lease.
3. **Gate:** every action the model proposes is inserted as a step. A database trigger allows, blocks or pauses it before it runs.
4. **Record:** results, costs and decisions are written in the same transaction.
5. **Learn and share:** finished runs become reusable plans. Tools, skills and agents that agents make go to the feed for every agent.

```
 server A ─┐                      ┌─ runs, steps, approvals
 server B ─┼── stateless ──►  Postgres ──┼─ policies, grants, budgets
 server C ─┘   executors              ├─ memory: plans, facts, vectors
                                      └─ feed: tools, skills, agents + uses
```

---

## 8. In practice: a governed agent in three statements
```sql
CREATE AGENT refund_agent
  MODEL claude
  INSTRUCTIONS 'Verify the order, check fraud, then refund or escalate.'
  TOOLS (get_order, fraud_check, issue_refund)
  WITH (budget_usd = 0.50, build_tools = true);

CREATE POLICY refund_cap ON TOOL issue_refund BEFORE CALL
  CHECK (:amount <= 500 OR approval_granted())
  ELSE REQUIRE APPROVAL FROM finance;

RUN AGENT refund_agent WITH INPUT 'Order A-1042 is broken';
```
- **One statement per concept:** model, tools, budget and permission to build tools.
- **One rule, everywhere:** every executor on every server enforces it.
- **Native SQL:** a wire-protocol proxy accepts these statements from `psql` or any Postgres client.

---

## 9. Features at a glance
| Area | What you get |
|---|---|
| **Govern** | Policy gate, approvals, budgets, grants and roles, policy tests |
| **Run** | Durable runs, leases, idempotency, retries, subagents, plan sign-off, to-do lists, self-check |
| **Connect** | SQL, HTTP, MCP, function and agent tools; Python and JavaScript sandboxes; skills; lazy tool search |
| **Remember** | Plan memory (identical, closest, structural), facts, semantic search with pgvector and local embeddings, past conversations |
| **Share** | The feed: tools, skills and agents that agents make, ranked by their record, reused by any agent on any server |
| **Learn by itself** | Agents decide, without being asked, what to keep; a review after each run admits tools only if they pass their own test |
| **Operate** | Studio console, live conversations, evals and eval gates, replay, shadow and stub modes, SQL export, any Postgres or embedded PGlite |

*The next slides take each area in turn: how it works, and what it's worth.*

---

## 10. Govern: a gate in front of every action
**How it works:** each action the model proposes is inserted into a `steps` table. A `BEFORE INSERT` trigger checks it against the policies on that tool or agent, the run's budget, the grants of the agent and the caller, and pending approvals. It marks the step allowed, blocked or awaiting approval in the same transaction. Only the database can mark a step allowed.
- **Policies** are SQL predicates over arguments and history (`:amount <= 500`, "fraud_check ran first"). They deny, require approval or warn.
- **Policy tests** must pass before a policy changes, so a loosened rule can't ship by accident.
- **Grants:** principals, roles and `GRANT EXECUTE / INVOKE / USE / CREATE` with grant options. Runs act with the caller's rights or the owner's.

**Benefits:** rules hold for every client, framework and server; every decision is stored with the action; security reviews read SQL, not code.
**Measured:** about **0.5–0.75 ms** per action for the gate itself, plus **35–67 µs per policy**. A few policies cost about 1–1.5 ms, which is negligible next to a model call.

*Source: bench/paper/e1-gate.ts (2 vCPU VM, PostgreSQL 16).*

---

## 11. Run: durable, crash-safe execution
**How it works:** executors are stateless. They claim runs with `SKIP LOCKED`, hold a lease and renew it with heartbeats. The database fences every write by lease owner, so a stalled executor can't write after another takes over. Each side-effecting step carries an idempotency key, which is reused on retry. A non-idempotent call that may or may not have happened ends as an *uncertain outcome*, never a silent second call.
- Subagents, waits, approvals and `ask_user` park a run without holding a process.
- Plan sign-off, to-do lists, self-check and mid-run progress review are agent options.

**Benefits:** add or remove servers at will; no side effect applied twice; long runs survive restarts and deploys.
**Measured:**
- **153 crashes** were injected right after a payment call, and **no payment was applied twice**.
- With 250 ms model calls, throughput went from **7.4 to 46.9 runs/s** with 1 to 8 executors (**6.3×**).

*Source: bench/paper/e3-crash.ts, e2-throughput.ts.*

---

## 12. Connect: tools, sandboxes and skills
**How it works:**
- **Tool kinds:** SQL (parameterized queries), HTTP (with an egress policy), MCP servers, local functions, other agents, and **code tools** in sandboxes (QuickJS for JavaScript, Pyodide for Python; no network or files).
- **Skills** follow the open Agent Skills format. Only their descriptions are shown until a run loads one; loading a skill unlocks its tools and can bring its own policies.
- **Lazy tool search:** when an agent has many tools, the model sees the built-ins plus a search; matching tools load on demand.

**Benefits:**
- One governed path to every system: databases, APIs, MCP and code.
- Smaller prompts: tools and skills are loaded only when needed.
- Skills are portable, in the same format other agent tools use.

---

## 13. Remember: learning memory and semantic search
**How it works:**
- **Plan memory:** finished runs become plan graphs that record where each argument came from, and under which observed conditions runs took different branches.
  - New requests match a plan as **identical** (same goal), **closest** (by meaning) or **structural** (same shape).
  - A cheap model writes each plan up as Gherkin; the database validates it before use.
- **Facts and messages** are embedded (local model or a provider) into pgvector, so agents and SQL tools search by meaning.
- **Past conversations** are searchable, so an agent can recall what was decided earlier.

**Benefits:** similar requests skip re-planning; behaviour becomes consistent; memory is auditable and joinable.
**Measured:** on 48 refund requests, **96%** of runs reused a plan, and model calls per run fell from **4.75 to 3.84 (−19%)**.

*Source: npm run bench:memory (scripted model; relative effort).*

---

## 14. Share: the feed
**How it works:** a tool, skill or agent that an agent makes becomes a catalog row, plus a **post** in a shared feed:
- **What's in a post:** what it does, who made it, and the goal it was made for.
- **Every later use is recorded:** which run and agent, what goal, the arguments, the result, and whether it worked.
- **Search:** any run, on any server, uses `search_feed`, which ranks posts by meaning (pgvector) and by **track record** (success rate). Each result shows its recent uses, so the agent calls it right the first time.
- **Only what's relevant is shown:** another agent's tool reaches the model only once the run finds it, so the feed grows without bloating prompts.

**Benefits:** silos break (one team's tool serves every team), and there's one place to see what agents have made and how it performs.

> Notes: Think of it as a social media feed for agents. Posts are things agents made, engagement is uses with outcomes, and ranking by track record decides what rises. People learn mostly by copying what visibly works for others; the feed gives agents the same mechanism, and keeps it auditable.

---

## 15. Share: less sprawl, by design
**Rules enforced in SQL keep the feed small:**
- **One artifact per name, owned by its maker.** Another agent trying the same name is told to use the existing one.
- **What's already covered isn't made again.** The agent and the review both see the feed first, and runs that reused something aren't reviewed.
- **Caps per agent** on how many tools, skills and agents it may make, and on their size.
- **Evidence decides:** artifacts that work rise in search; ones that fail sink.

**Measured (18 recurring requests):**
- **One artifact per problem family.**
- **0 of 11** later requests rewrote the code once its tool existed.
- **Nothing made for one-offs.**

**The cautionary tale:** the first version reviewed every run, and made a skill that duplicated an existing tool. 4 of 11 requests re-derived the code anyway.

*Source: bench/reuse-workload.ts, runs 1 and 2.*

---

## 16. Learn by itself: agents decide what to keep
**Nobody has to ask.** Agents with `build_tools`, `write_skills` or `create_agents` decide by intent, at two moments:
- **During the run:** when a request will clearly recur, or the agent is about to repeat code or a procedure, it searches the feed and makes something general.
- **After the run:** a background review (on a cheaper model) sees what the run did, similar requests from the last 90 days and what the feed already has. It decides: make nothing (most runs), or a tool, skill or agent.
- **Admission by test:** a proposed tool must pass its own test in the sandbox before it is made.

**Measured:** the review built 2 tools, rejected 1 that failed its test, and made nothing 4 times. All reviews together cost **$0.005** for the whole workload.

---

## 17. Share safely: using an artifact never grants rights
| Artifact | Why sharing it is safe |
|---|---|
| **Tool an agent built** | Runs in a sandbox with no network, files or database. Any agent may call it. |
| **Skill an agent wrote** | May unlock only tools agents built. Other tools are named in its text and usable only by agents that already have them. |
| **Agent an agent created** | Calling it needs `INVOKE`, and its own actions are checked against its own grants. |
| **Who made it** | Only the executor's fenced functions can mark an artifact as agent-made, and only after the gate's checks. |

**Benefits:** teams can share freely without opening a path to privilege escalation; security approves the rules once, not each artifact.

---

## 18. Operate: Studio, evals and replay
- **Studio:**
  - a web console to build agents, chat, approve actions, browse runs, memory, the feed and policies;
  - every form shows the SQL it runs;
  - a feed of finished runs, including what each one made.
- **Conversations:** threads as tables; live streaming over `NOTIFY` (**0.08 ms** delivery); the first reply text reaches the client in **75 ms** at a 20 ms poll.
- **Evals and eval gates:** a new agent version can't deploy unless it passes its eval set.
- **Replay, shadow and stub modes:** re-run any run with another model, or record writes instead of performing them.
- **Export:** any object as plain SQL or as Agentgres statements; bundles move agents between environments.
- **Native SQL proxy:** adds **0.07 ms** per extended-protocol query.

*Source: bench/paper/e5-conversation.ts, e7-proxy.ts.*

---

## 19. Deploy anywhere
| Where | How |
|---|---|
| **Laptop and tests** | Embedded PGlite: no database server at all |
| **Any Postgres 15+** | Plain SQL and PL/pgSQL. No extensions required; pgvector optional. Aurora, Neon, Supabase, Lakebase, Cloud SQL or self-managed. |
| **Executors** | Stateless Node.js processes: containers, VMs, serverless, or on-prem next to private models |
| **Models** | Anthropic and Amazon Bedrock today. Per-model prices, prompt caching and a cheaper model for reviews and summaries. Embeddings run on a local model, Ollama, OpenAI or Bedrock. |

**Benefits:** no proprietary storage; the control plane runs inside the customer's network; one design from a laptop to production.

---

## 20. Benchmark 1: reuse pays (Claude Sonnet 5.5)
**18 recurring requests: 8 monthly reports, 6 invoice checks and 4 one-offs. Every answer checked against ground truth.**

| | Reuse off | Reuse on |
|---|---|---|
| Accuracy | 18/18 | 18/18 |
| Total cost (runs + reviews) | $0.393 | **$0.342 (−13%)** |
| Model calls per request | 3.67 | **3.00** |
| Seconds per request | 13.8 | **11.5 (−17%)** |
| Reports, once the tool exists | $0.0261 | **$0.0218 (−16%)** |
| Invoice checks, once the tool exists | $0.0238 | **$0.0168 (−29%)** |

**Why:** once a tool exists, the model calls it instead of writing and checking code. That's one model call fewer and 30% fewer output tokens.
**Honest note:** one-offs cost 24% more with reuse on, because they pay for the feed search and gain nothing.

*Source: bench/results/run2-after-fixes.md; single run, small tasks.*

---

## 21. Benchmark 2: against Claude Code
**Same model, same data tools (over MCP), same checks. All five setups answered 18/18 correctly.**

| Setup | Total cost | Calls/turns per request | Seconds per request |
|---|---|---|---|
| Claude Code, fresh folder | $0.552 | 3.9 | 8.0 |
| Claude Code, kept folder | $0.481 | 3.9 | 8.6 |
| Claude Code, told to save scripts | $0.566 | 4.4 | 8.8 |
| Tuneer Agentgres, reuse off | $0.393 | 3.7 | 13.8 |
| **Tuneer Agentgres, reuse on** | **$0.342** | **3.0** | 11.5 |

**29–40% cheaper**, in two parts:
- **−29% from a smaller harness:** about 7,300 input tokens per request against about 71,000.
- **A further −13% from reuse.**

**Where Claude Code wins:** speed, at 8–9 s against 11.5 s per request. Latency is on our roadmap.

*Source: bench/results/claude-code-run.json, run2-after-fixes.md.*

---

## 22. Benchmark 3: three servers, one database
**Phase 1:** server A, east team. **Phase 2:** servers B and C at the same time, west and finance teams. **Phase 3:** all three servers, a vendor under legal hold.

| | Correct | Total cost | Phase-2 cost per request | Legal hold |
|---|---|---|---|---|
| **Tuneer Agentgres** (3 executors, 1 Postgres) | 10/10 | **$0.118** | **$0.0139** | **One policy**, enforced on A, B and C |
| Claude Code, disk per server | 10/10 | $0.319 | $0.0284 | A hook installed on each server |
| Claude Code, shared folder | 10/10 | $0.320 | $0.0361 | A hook installed on each server |

- **Cross-server, cross-team reuse:** a tool built from the east team's run on server A was used by finance's agent, which can't build anything, on server B. It worked both times.
- **One query** shows which server ran each run, and who used the tool, where and with what result.

*Source: bench/results/multi-server.md; servers were separate processes on one machine.*

---

## 23. What it took: the overhead of discovery matters
**The first version worked but cost 63% more with reuse on.**
- Input tokens per request were **up 81%**: long tool descriptions, feed results carrying whole data sets, and no prompt caching.
- Reviews on the main model, of every run, were **21% of cost**, and created sprawl (a duplicate skill).

**The fixes:**
- prompt caching;
- shorter tool descriptions;
- feed results trimmed to 300 characters per argument;
- no review for runs already covered by the feed;
- reviews on a cheaper model.

**Result:** from **+63% to −13%**.

**Lesson:** reuse saves output and calls but costs input on every call. The win depends on keeping discovery small and cached, and the platform now does that by default.

---

## 24. Where it fits in Tuneer
- **Tuneer** is a knowledge engineering platform: semantic discovery and planning over enterprise knowledge.
- **Tuneer Agentgres** is the governed execution and sharing layer underneath: where agents run, follow rules, remember and share what they make.
- **Together:** knowledge tells agents what's true and what to do. Agentgres makes sure they do it safely, records it, and turns it into reusable capability.

*Proposed fit; to confirm against the Tuneer roadmap.*

---

## 25. The market: everyone owns a piece
| Capability | Cloud agent stacks (AWS, Databricks, Snowflake) | Durable execution (Temporal, DBOS) | Memory (Mem0, Letta) | Coding agents (Claude Code) | **Tuneer Agentgres** |
|---|---|---|---|---|---|
| Checked before every action | ✓ / partial | — | — | Hooks per machine | **✓ in the database** |
| Durable, crash-safe runs | ✓ | ✓ | Partial | — | **✓** |
| Runs and decisions as queryable data | Partial | Partial | — | — | **✓** |
| Learns which plans work | Partial | — | Partial | — | **✓** |
| Shared, evidence-ranked agent-made artifacts | — | — | — | Files, local | **✓ the feed** |
| Any cloud, on-prem, any Postgres | — | ✓ | ✓ | ✓ | **✓** |

*Approximate, from public information as of November 2026; verify before external use.*

---

## 26. Why we win: advantages that compound
- **One data model:** execution, policy, memory, audit and shared learning in the same tables, not five stitched-together products.
- **Shared brain, stateless harness:** every server and team benefits from every other's work. The more agents run, the more the feed holds and the cheaper the next run is.
- **Evidence, not files:** every artifact carries its own record, so the feed curates itself instead of sprawling.
- **Runs on what operations teams already trust:** Postgres, anywhere, with no lock-in.

> Notes: The moat is the network effect inside one organization. A second team on the control plane immediately benefits from the first team's tools, and adds its own. That only works when the brain is shared.

---

## 27. Who it's for: where to start
| Buyer | What they get |
|---|---|
| **Platform teams** running many agents on many servers | One control plane, stateless executors, no per-server configuration |
| **Security and compliance** | One place for rules, approvals, budgets and grants; a complete audit trail |
| **AI and data teams** | Agents in SQL; tools, skills and agents that compound across teams; replay and evals |
| **Finance and operations** | Cost per run and per team as a query; spend that falls as reuse grows |

**Wedge:** organizations with several teams already building agents on different stacks, where duplicated effort and inconsistent rules are visible today.

---

## 28. Risks, and our answers
| Risk | Our answer |
|---|---|
| The database becomes a bottleneck | Executors are stateless and coordinate only through claims. 6.3× scaling to 8 executors measured; a load test at larger scale is next. |
| Reuse doesn't pay on a given workload | Measured honestly: one-offs pay a small overhead. Reuse is a per-agent switch, and reviews can be turned off. |
| The feed fills with low-quality artifacts | Admission by test; ranking by track record; one owner per name; caps; human approval before cross-team sharing (roadmap) |
| Slower than single-machine harnesses | Known: 11.5 s vs 8–9 s per request. Polling and per-call sandbox start-up are the first targets. |
| Platforms add shared learning | Be the open, portable standard that also runs on their Postgres offerings |

---

## 29. Roadmap: next proof points
| Next | What |
|---|---|
| **Weeks** | Real separate machines on one managed Postgres; a load test of executors per database |
| **Weeks** | Latency: wake executors with `NOTIFY` instead of polling; keep Python sandboxes warm |
| **1–2 months** | Repeated benchmark runs with error bars; longer multi-step workloads; sprawl measured at scale across many teams |
| **1–2 months** | Feed curation: merging near-duplicates by embedding similarity, retiring failing artifacts, approval before cross-team sharing |
| **Quarter** | Design partners; managed offering (executors on serverless, the proxy as a service) |

---

## 30. Close
# The harness runs anywhere. The brain is shared.
**Every action governed. Every run queryable. Every success reusable, by every agent.**

**Next steps**
- Design-partner pilots: three teams, three servers, one control plane
- Publish the benchmarks and the two papers
- Decide the open-source scope and license

---

## Appendix A: Benchmark setup
- **Model:** Claude Sonnet 5.5, priced at $2 / $10 per million input / output tokens, cache reads 0.05× and writes 1.25×. Reviews ran on Claude Haiku 5.5 ($0.10 / $0.50).
- **Infrastructure:** PostgreSQL 16 with pgvector. Executors and Claude Code instances ran on one 2-vCPU VM, so "servers" are separate processes sharing only the database (Agentgres) or a folder (Claude Code).
- **Workload:** 18 requests in a fixed order; data from fixed seeds; answers checked against independently computed ground truth (to 0.01 for statistics, exact sets for invoices).
- **Claude Code:** version 2.1.332 in headless mode (`claude -p`), given the same two data tools over MCP. Its cost was computed from its reported token usage at the same prices, and matches the cost it reports.
- **System benchmarks (slides 10–13 and 18):** scripted model, 2-vCPU VM, PostgreSQL 16.
- **Caveats:** single runs; small tasks (one data call and one calculation); model behaviour varies between runs (in one multi-server attempt a report tool was built, in another it wasn't).
- **Reproduce:** `bench/reuse-workload.ts`, `bench/claude-code-workload.ts`, `bench/multi-server.ts`, `bench/paper/*`. Results are in `bench/results/` and `bench/paper/results/`.

## Appendix B: Papers
- *Agentgres: The Database as the Runtime for Governed, Durable, and Self-Improving AI Agents* (PVLDB submission): the gate, durability, learning memory and conversations.
- *One Feed, Many Agents: Breaking Agent Silos and Tool Sprawl with Shared, Evidence-Ranked Reuse in the Database* (PVLDB draft): the feed, deciding what to keep, rules against sprawl, and benchmarks 1–3.

## Appendix C: Objections
| Objection | Answer |
|---|---|
| "We won't put agents in our business database." | You don't. The control plane is its own Postgres; agents reach business systems through governed tools. |
| "Postgres can't be our agent runtime at scale." | It's the control plane, not the compute. Model calls and tools run in stateless executors; the database holds state and rules. |
| "Isn't this just a tool registry?" | A registry lists tools. The feed records every use with its outcome, ranks by track record, admits tools by test, and enforces who may use what. Agents populate it themselves. |
| "Our framework already has memory." | Each framework's memory is local to it. Here memory, rules and shared artifacts are one data model that every framework and server shares. |
