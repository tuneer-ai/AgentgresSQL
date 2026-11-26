# One Feed, Many Agents: Breaking Agent Silos and Tool Sprawl with Shared, Evidence-Ranked Reuse in the Database

**Maheshdatta Mishra** · Independent Researcher · Chicago, Illinois, USA

*PVLDB submission draft. The LaTeX source and PDF are in `paper/reuse/` of https://github.com/mrmaheshdattamishra-crypto/AgentSQL.*

## Abstract

LLM agents increasingly write their own tools, skills and helper agents. Where that work is kept decides who benefits from it. In today’s harnesses it stays in one process, one folder or one machine. Agents on other servers and teams cannot see it, so they solve the same problem again. When they do keep what they write, every team ends up with its own near-identical tools and skills, and nothing records which of them work. We present a design in which agent-made artifacts live in the same database that runs the agents. A tool, skill or agent that an agent makes becomes a catalog row and a post in a shared *feed*. Every later use adds an entry recording the run, the agent, the goal and whether it worked. Any run, on any server, finds posts by meaning and ranks them by their record. Agents decide for themselves what to keep, both during a run and in a review after it succeeds. Tools are kept only if they pass their own test, and all artifacts go through the same policy gate and grants as anything a person defines. We implement the design in AgentSQL on PostgreSQL. On a recurring workload with Claude Sonnet 5.5, keeping and sharing artifacts cut cost by 13% and time by 17% at unchanged accuracy. After its tool existed, every recurring request used it rather than re-deriving code. Against Claude Code on the same model and data, AgentSQL cost 29–40% less. With three servers sharing one database, a tool built on one server was reused by another team’s agent on another server, and a single policy was enforced on all three. We also report the first, unoptimized version, in which sharing *raised* cost by 63%, and what it took to reverse that.

## 1 Introduction

Agents that only call tools written by people are giving way to agents that make their own. A model that needs a calculation can write a function and keep it (Cai et al. 2024; Qian et al. 2023; Z. Wang, Fried, and Neubig 2024). One that has worked out a procedure can write it down as a skill (Anthropic 2025; Z. Z. Wang et al. 2025). One that faces a recurring kind of work can define a helper agent for it (Anthropic 2026a). These artifacts are valuable for the same reason human-written code is: written once, they save effort every time they are used again (Frakes and Kang 2005).

Where an agent keeps what it makes decides who can use it again. Coding agents keep skills, scripts and notes in folders (Anthropic 2025, 2026a). Research systems keep a tool library or skill library in the agent’s process or file system (G. Wang et al. 2024; Cai et al. 2024; Z. Wang, Fried, and Neubig 2024). Either way the artifact is *siloed*: an agent on another server, in another team or on another task cannot see it. The organization pays to solve the same problem again in every silo. Where people do share artifacts, by copying folders or publishing plugins, a second problem appears: *sprawl*. Many near-identical tools and skills for the same problem pile up. None of them carries evidence of whether it works, and no one decides which one to use. Neither problem is about models. Both are data management problems: where shared state lives, how it is found, how it is kept consistent, and who may change it.

We argue that agent-made artifacts belong in the database that runs the agents, and that the right interface to them is a *feed*. Social media feeds solve a similar problem for people. Many individuals produce content, each consumer sees what is relevant, and engagement signals decide what rises. Humans learn most skills socially, by copying what visibly works for others rather than discovering it alone (Bandura 1977; Henrich 2016). A feed of agent-made artifacts lets agents do the same. Each post says what an artifact does and what it was made for. Each use adds engagement with an outcome. Search ranks artifacts by meaning and track record. Because the feed is a set of tables beside the runs, policies and grants, it is shared by every executor on every server, and it is governed by the same rules as everything else.

We build this into AgentSQL (Mishra 2026), a runtime in which agent definitions, runs, steps, policies and memory are PostgreSQL tables, and stateless executors run the agent loop through fenced SQL functions. This paper adds four things.

**Contributions.**

- **A shared, evidence-ranked feed of agent-made artifacts.** Tools, skills and agents made by agents are catalog rows plus feed posts with a ledger of uses. They are found by meaning and ranked by observed success, by any run on any executor (§3).

- **Deciding what to keep without being asked.** Agents keep what they make by intent during a run, and through an after-run review that sees recurrence evidence and the feed. Tools are admitted only if they pass their own test (§4).

- **Anti-sprawl and safety invariants enforced in SQL.** One artifact per name and an owner per artifact. Duplicates are routed to the existing artifact, and reviews skip work the feed already covers. Using an artifact never grants rights: built tools are sandboxed, written skills unlock only built tools, and created agents are gated by grants (§5).

- **An evaluation on a production model**, Claude Sonnet 5.5: against the same system without reuse, against Claude Code (Anthropic 2026a) in three configurations, and across three servers sharing one database. It includes an unoptimized first version that *lost* money, and an analysis of why (§7).

## 2 Background and Running Example

**AgentSQL in brief.** AgentSQL (Mishra 2026) stores models, tools, skills, agents and policies as versioned catalog tables. A run is a row, and each action an agent proposes is a row in a `steps` table. A `BEFORE INSERT` trigger, the *gate*, marks each step allowed, blocked or awaiting approval in the transaction that records it. Executors are stateless processes that claim runs under leases the database fences, call the model, and execute allowed steps through tool adapters (SQL, HTTP, MCP (“Model Context Protocol Specification” 2025), sandboxed code, subagents). Any number of executors, on any servers, can share one database. Built-in tools such as `update_plan`, `load_skill` and `final_answer` are handled by the executor and pass through the same gate.

**Running example.** An operations group has three teams. The east and west teams produce monthly sales reports: the median, nearest-rank 90th percentile and mean order amount per region, from a `sales_data(month)` tool. Finance checks vendor invoices against purchase orders, flagging duplicate invoice numbers and amounts more than 2% off the PO, using an `invoices(vendor)` tool. Each team has its own agent, and the agents run on whichever server is free. The calculations are the same every month and for every vendor, and only the data changes. Without sharing, every request makes the model write the same code again. With per-team sharing, each team ends up with its own version. Finally, one vendor is under legal hold, and no agent on any server may read its invoices.

## 3 The Feed

### 3.1 Artifacts as catalog rows

An agent with the option `build_tools` gets a built-in `build_tool(name, description, language, params, code)`. A tool it builds is a Python or JavaScript function run in a sandbox with no network, files or database access. Arguments arrive in `input`, and the value of the last expression is the result. With `write_skills`, `write_skill(name, description, instructions, tools)` writes Markdown instructions for a kind of task. With `create_agents`, `create_agent(name, description, instructions, tools, skills, model)` defines an agent, plus an agent tool of the same name that calls it as a subagent. Each artifact is created through the same catalog functions people use (`create_tool`, `create_skill`, `create_agent`). It is versioned and owned by `agent:<maker>`, and it is marked with `built_by_agent` and `built_in_run`. Only the executor’s fenced functions may set those marks (§5).

### 3.2 Posts and the use ledger

Making an artifact also posts it to the feed:

```sql
CREATE TABLE feed_posts (
  post_id uuid PRIMARY KEY, tenant_id text,
  kind text CHECK (kind IN ('tool','skill','agent')),
  name text, version int, summary text,  -- what it does
  made_by_agent text, made_in_run uuid,
  made_for text,                         -- that run's goal
  made_after_run boolean,                -- by a review
  uses int, successes int, last_used_at timestamptz,
  UNIQUE (tenant_id, kind, name));
CREATE TABLE feed_uses (
  post_id uuid REFERENCES feed_posts ON DELETE CASCADE,
  run_id uuid, agent_name text, goal text,
  args jsonb, result text, ok boolean, at timestamptz);
```

An `AFTER UPDATE` trigger on `steps` records every use. When a step that calls a posted tool or agent, or loads a posted skill, reaches `committed` or `failed`, the trigger appends a row to `feed_uses` and updates the post’s counters. Results from mocks, replays and shadow runs are excluded. This is the feed’s engagement signal. Unlike likes or views, every use records an outcome, the goal it served and how the artifact was called. When an artifact’s last version is deleted, its post goes with it. A post is embedded by the executor’s background embedding worker as its kind, name, summary and the goal it was made for, and its vector is stored in pgvector beside the facts and plans of the agents’ memory.

### 3.3 Discovery and ranking

Once a tenant’s feed has posts, every run is offered a built-in `search_feed(query, kind)`. For a query $q$ with embedding $\mathbf{e}_q$, a post $p$ with $u_p$ uses and $s_p$ successes is scored by

$$\mathit{score}(p,q) = \big(\cos(\mathbf{e}_p,\mathbf{e}_q) + \tfrac12\min(r_w(p,q),1)\big)\cdot\Big(0.6 + 0.4\,\tfrac{s_p+1}{u_p+2}\Big)$$

where $r_w$ is PostgreSQL’s `ts_rank` of the post’s text against the query’s words, so search still works when no embedding model is configured. The second factor is the Laplace-smoothed success rate. A new post starts at 0.5, so it is neither buried nor trusted, and artifacts that keep working rise over alternatives that keep failing. Each result carries its two most recent uses: who called it, for what goal, with which arguments, and whether it worked. This shows the agent how to call the artifact correctly the first time. Arguments are cut to 300 characters (§7.5). The whole search is one SQL function over the post, use and embedding tables. It runs on whichever executor serves the run and needs no state outside the database.

### 3.4 Lazy exposure

A feed that every run could see in full would put every artifact’s definition into every prompt. That would recreate sprawl inside the context window and raise the cost of every call. AgentSQL therefore lets any agent *call* an agent-built tool, because the gate admits them for every agent, but it *sends* another agent’s tool to the model only once the run has found it with `search_feed`, has used it, or is following a remembered plan that uses it. Skills written by other agents are listed under the same rule. Exposure is computed per turn from the run’s own steps, so it needs no session state.

## 4 Deciding What to Keep

Requiring people to ask for every tool defeats the purpose, and an agent that keeps everything produces sprawl. AgentSQL lets the agent decide, at two points.

**In the run.** An agent with any of the three options is told, in two sentences, when keeping something is worthwhile. It should keep something when the request will clearly recur, or when it is about to repeat code or a procedure. It should search the feed first, keep artifacts general, and skip one-offs.

**After the run.** A model in the middle of a task underweights later reuse. So when a run succeeds, a review is queued if four conditions hold: the run is top-level and live; it used at least one tool; it made nothing itself; and *it reused nothing from the feed*. A run that reused something already has its work in the feed. A background worker on any executor claims the review under a lease and shows the model:

- the request, the answer and the run’s steps, including any code it ran;

- *recurrence evidence*: earlier succeeded requests from the last 90 days whose content words overlap the current one by at least half, and whether the run reused a learned plan;

- what the feed already has for this request;

- which kinds of artifact the agent may make.

The model returns one decision, `none`, `tool`, `skill` or `agent`, with a reason that cites the evidence and the artifact’s definition. Its instructions say that most runs should produce `none`.

**Admission by test.** A tool proposed by a review must come with a test, `{args, expect}`. The worker runs the code in the sandbox before anything is written, and admits the tool only if the result equals `expect`. A decision that fails its test or any catalog check is recorded with the reason, and nothing is made. The review can run on a cheaper model (`review_model`) than the agent. Its cost is recorded per run.

**Provenance.** What a review makes is owned by the agent that ran the task and marked `made_after_run`. The `reuse_reviews` table holds every decision, reason, rejection and cost, so an operator can audit why an artifact exists, or why one does not.

## 5 Governance and Anti-Sprawl Invariants

Sharing artifacts across agents and teams is safe only if using one never grants more than the caller already has. A shared feed must also converge on few, good artifacts rather than many near-copies. AgentSQL enforces the following invariants in SQL, inside the gate and the catalog guard, rather than in executor code.

**I1: Using an artifact never grants rights.** An agent-built tool runs sandboxed and reaches no network, file or database, so any agent may call it with no further grant. A skill an agent writes may unlock only agent-built tools; the gate rejects `write_skill` with any other tool. Other tools may be named in the skill’s instructions, and only agents that already have them can use them. A created agent may be given any catalog tool, but calling it requires `INVOKE` on the agent, and the new agent’s own steps are checked against its own grants. In an enforced tenant, making anything requires `CREATE TOOL:code`, `CREATE SKILL` or `CREATE AGENT`, for the agent and, when the run acts with the caller’s rights, for the caller too.

**I2: Provenance cannot be forged.** The catalog guard sets `built_by_agent`, the owner and `built_in_run` only when the executor’s own functions are making the artifact for the run’s agent. These functions are `exec_build_tool`, `exec_write_skill`, `exec_create_agent` and the review’s `apply_reuse_review`. They take effect only on an unasserted, trusted connection, and only after the gate’s checks. Anywhere else the marks are carried over from the previous version or left empty. Marking a tool by hand would otherwise put it within every agent’s reach.

**I3: One artifact per name, owned by its maker.** Only the agent that made an artifact makes new versions of it. Another agent that tries the same name is told that the artifact is already in the feed and should be called. Names held by artifacts people made are refused outright. Agents cannot fork near-copies under the same name, and duplicates are routed to the one that exists.

**I4: Coverage suppresses creation.** The in-run guidance and the review both see what the feed already has. Runs that reused an artifact are not reviewed at all. Each agent has caps on how many artifacts it may make (`max_built_tools`, `max_written_skills`, `max_created_agents`) and on their size.

**I5: Rules live in one place.** Policies are rows evaluated by the gate on every executor. A rule added once applies to every agent on every server immediately, including agents and tools that did not exist when the rule was written.

## 6 Implementation

The feed, the making functions and the review add about 600 lines of SQL across three repeatable scripts. The review worker adds about 100 lines of TypeScript. Five versioned migrations add the tables and columns (`feed_posts`, `feed_uses`, `reuse_reviews`, the provenance marks, and `runs.executed_by`, which records the executor that ran each run). The making logic is split into fenced entry points that the executor calls during a run (`exec_*`) and shared functions (`make_built_tool`, `make_written_skill`, `make_created_agent`). The review also uses the shared functions, so artifacts made after a run pass exactly the checks they would pass during one.

Two provider-level changes proved necessary on a production model (§7.5). First, Claude Sonnet 5.5 rejects requests that *require* a tool call (`tool_choice: any`). The Anthropic adapter now retries such a model with `auto`, remembers the fallback per model name, and treats a plain-text reply as the answer when the agent has no output schema. Second, the adapter marks the system prompt, the tool definitions and the conversation so far for prompt caching (Anthropic 2026b). It prices cache writes and reads with configurable multipliers, so that budgets and the costs reported below match the provider’s bill.

## 7 Evaluation

We ask four questions.

- **Q1:** Does keeping and sharing artifacts reduce cost and time on recurring work without hurting accuracy?

- **Q2:** Does it reduce sprawl and re-derivation?

- **Q3:** How does it compare with a strong single-machine harness, Claude Code, on the same model and data?

- **Q4:** Does reuse cross servers and teams, and is one rule enforced on every server?

**Setup.** All runs use Claude Sonnet 5.5 through the Anthropic API, priced at \$2 and \$10 per million input and output tokens, with cache writes at 1.25× and reads at 0.05× the input price. Reviews run on Claude Haiku 5.5 (\$0.10 and \$0.50). Costs are computed from the token usage each response reports. For Claude Code this matches the cost the tool itself reports to the cent. The database is PostgreSQL 16 with pgvector. Executors and Claude Code instances run on one 2-vCPU VM. *Servers* are separate processes that share only the database (AgentSQL) or a folder (Claude Code). Embedding search was off (`--embedder off`), so `search_feed` ranked by words and track record.

**Workload.** The workload has 18 requests in a fixed interleaved order: 8 monthly reports (§2), each for a new month and in one of three phrasings; 6 invoice checks for different vendors; and 4 one-offs (a percentage, a unit conversion, the region with the most orders, and an invoice count). Data are generated from fixed seeds, and every answer is checked against ground truth computed independently: medians and percentiles to within 0.01, invoice sets exactly. The agent has `sales_data`, `invoices` and `run_python`. In the *on* configuration it may also build tools, write skills and create agents. Scripts and raw results are in the repository (`bench/`).

### 7.1 Q1: Cost, time and accuracy

**Table 1: Keeping and sharing artifacts on 18 requests (Claude Sonnet 5.5). “2nd half” is the later half of each recurring family, after artifacts exist.**

|                                      |     Reuse off |               Reuse on |
|:-------------------------------------|--------------:|-----------------------:|
| Accuracy                             |         18/18 |                  18/18 |
| Total cost (runs + reviews)          |       \$0.393 |  **\$0.342** (−13%) |
| of which reviews                     |             – |                \$0.005 |
| Model calls per request              |          3.67 |               **3.00** |
| Seconds per request                  |          13.8 |     **11.5** (−17%) |
| Input / output tokens per request    | 7,288 / 1,555 |         12,061 / 1,093 |
| Reports, 2nd half, cost per request  |      \$0.0261 | **\$0.0218** (−16%) |
| Invoices, 2nd half, cost per request |      \$0.0238 | **\$0.0168** (−29%) |
| One-offs, 2nd half, cost per request |      \$0.0140 |     \$0.0173 (+24%) |


Table 1 compares the agent with and without the ability to keep artifacts. With reuse on, the agent answered every request correctly, cost 13% less in total and took 17% less time per request. The saving comes from what the model no longer has to do. Once a tool exists, a request needs one model call fewer: the model calls the tool instead of writing code and then checking its output. Output tokens fall by 30%. Input tokens rise by 65%, from the feed search and its results and the extra tool definitions. Prompt caching makes most of that increase cheap. One-offs cost 24% more with reuse on, because they pay for the feed’s overhead and gain nothing. The after-run reviews cost half a cent for the whole workload: they run on a cheap model, and only on runs that reused nothing.

### 7.2 Q2: Sprawl and re-derivation

**Table 2: What was kept and how it was used. Re-derived: requests of a family that wrote its code again after the family’s artifact existed.**

|                                   | First version (§7.5) | Final version |
|:----------------------------------|:-----------------------------------------------------------------------------------------------------|:--------------|
| Artifacts made                    | 2 tools, 1 skill                                                                                     | 2 tools       |
| Artifacts per problem family      | 1.5 (report: tool + skill)                                                                           | **1.0**       |
| Uses after creation (worked)      | 13 (13)                                                                                              | 11 (11)       |
| Re-derived after artifact existed | 4 of 11                                                                                              | **0 of 11**   |
| Made for one-offs                 | 0                                                                                                    | 0             |
| Reviews: made / none / rejected   | 3 / 15 / 0                                                                                           | 2 / 4 / 1     |


Table 2 shows that the final version converges on one artifact per problem family. After a review of request 1 built `group_order_stats`, all seven later reports used it. After request 5, `reconcile_invoices_vs_po` served all four later invoice checks. In neither family did a later request write the code again. One proposal was rejected: after request 2, a review proposed an invoice tool whose test failed with a `NameError`, so nothing was made. The next invoice review produced a working tool. No artifact was made for the four one-offs.

The first version illustrates sprawl. It reviewed every run, including runs that had just reused a tool, and its review then wrote a skill (`monthly-region-order-stats`) for a family the tool already covered. Later reports loaded the skill *and* ran new code beside the tool: 4 of 11 recurring requests re-derived code after the artifacts existed. Invariant I4, which stops reviewing runs that reused an artifact, removed this.

### 7.3 Q3: Against Claude Code

We ran the same 18 requests through Claude Code 2.1.332 in headless mode (`claude -p`) on the same model. It got the same two data tools over MCP and its own Bash and Python for computing, and was graded by the same checks. We ran it in three configurations: *fresh* (a new folder per request); *kept* (one folder for all requests, in which Claude Code may save scripts or notes); and *guided* (one folder with a `CLAUDE.md` asking it to save reusable scripts in `./tools`, list them and reuse them). The guided configuration is the nearest analogue of keeping artifacts in a harness.

**Table 3: The same workload through Claude Code (Claude Sonnet 5.5). All configurations answered 18/18 correctly.**

|                     |        Cost | Calls/turns | Sec./req. | Input tok./req. |
|:--------------------|------------:|------------:|----------:|----------------:|
| Claude Code, fresh  |     \$0.552 |         3.9 |       8.0 |          70,850 |
| Claude Code, kept   |     \$0.481 |         3.9 |       8.6 |          70,787 |
| Claude Code, guided |     \$0.566 |         4.4 |       8.8 |          71,321 |
| AgentSQL, reuse off |     \$0.393 |         3.7 |      13.8 |           7,288 |
| AgentSQL, reuse on  | **\$0.342** |     **3.0** |      11.5 |          12,061 |


**Figure 1: Cost of the 18-request workload. Moving from Claude Code (fresh) to AgentSQL without reuse saves 29%, a harness-footprint effect; keeping and sharing artifacts saves a further 13%.**

| Configuration | Total cost, 18 requests |
|:--|--:|
| AgentSQL, reuse on | \$0.342 |
| AgentSQL, reuse off | \$0.393 |
| Claude Code, kept | \$0.481 |
| Claude Code, fresh | \$0.552 |
| Claude Code, guided | \$0.566 |

Table 3 and Figure 1 show that every configuration was fully accurate, so the differences are in cost and time. The cost difference has two separable parts.

- **Harness footprint (29%).** Moving from Claude Code (fresh) to AgentSQL without reuse lowers cost from \$0.552 to \$0.393. Claude Code sends about 71,000 input tokens per request, about 64,000 of them read from cache. These are its general-purpose system prompt and tool definitions, repeated on each of about four calls. AgentSQL sends an agent’s instructions and its own tools: about 7,300 tokens.

- **Reuse (13%).** Keeping and sharing artifacts then lowers cost to \$0.342. This is the effect this paper is about.

Against the best Claude Code configuration (kept, \$0.481), AgentSQL with reuse costs 29% less.

Claude Code’s own reuse did not pay on this workload. Guided, it saved two good scripts and reused them on every later request. But reading the notes and calling the scripts added half a turn per request, and its cost per request stayed flat: most of what it pays is the fixed prompt, which reuse cannot shrink. Kept, it saved nothing, and it was cheaper than fresh only because the prompt cache stays warm in one folder.

Claude Code was faster: 8.0–8.8 s per request against 11.5 s. AgentSQL records every step transactionally and starts a sandboxed Python interpreter for each calculation. Neither has been tuned for latency.

### 7.4 Q4: Many servers, one database

**Table 4: Ten requests across three servers. Phase 1: server-a (east). Phase 2: server-b and server-c concurrently (west, finance), server-a stopped. Phase 3: all three, a vendor under legal hold. All configurations answered 10/10 correctly and blocked the held vendor on every server. CC: Claude Code.**

|                             |        Cost |   Ph. 2/req. | Hold     |
|:----------------------------|------------:|-------------:|:---------|
| AgentSQL, 3 executors, 1 DB | **\$0.118** | **\$0.0139** | 1 policy |
| CC, disk per server         |     \$0.319 |     \$0.0284 | 3 hooks  |
| CC, shared folder           |     \$0.320 |     \$0.0361 | 3 hooks  |


Three phases test whether reuse crosses servers and teams and whether one rule holds everywhere.

1.  Only server-a runs. The east team’s agent, the only one allowed to build tools, produces two reports and an invoice check.

2.  Server-a is stopped, and server-b and server-c run concurrently. The west team’s agent produces two reports, and finance’s agent two invoice checks. Neither agent may make anything.

3.  All three servers run. Each team asks for an invoice check on the vendor under legal hold.

AgentSQL uses three executor processes sharing only a PostgreSQL database, with the hold as one policy on the `invoices` tool. Claude Code uses one instance per server, each with its own home and settings and the hold installed as a `PreToolUse` hook. We ran it with a disk per server and with all three sharing one folder, in which the east instance has the guided `CLAUDE.md`.

On AgentSQL, the review of the east agent’s invoice check on server-a built `invoice_duplicates_and_po_variance`. In phase 2 the finance agent, a different agent with no right to build anything, found the tool in the feed and used it on server-b. It used it twice, and both uses worked. `runs.executed_by` and the use ledger record which server ran each run and which agent used the tool, where, and with what result. This time no review built a report tool, so the west agent wrote its report code itself; in an earlier attempt, a report tool was built and reused as well. In phase 3 the policy blocked the `invoices` call on server-a, server-b and server-c, before any data was read.

On Claude Code, the scripts server-a kept on its own disk were invisible to server-b and server-c. With a shared folder they were visible, but phase-2 requests cost more (\$0.0361 against \$0.0284), because instances read the notes and scripts. Nothing recorded which instance used which script or whether it worked. The hooks enforced the hold on every server, as three copies of the same configuration.

### 7.5 Lessons from the first version

The first version of the design worked functionally but cost 63% *more* with reuse than without: \$1.32 against \$0.81, priced then at an assumed \$3/\$15 per million tokens and without caching. Its output tokens fell by 22%, but its input tokens rose by 81%, and its reviews, run on the agent’s model, accounted for 21% of its cost. Four causes mattered:

1.  there was no prompt caching, so every byte of added tool definitions was paid in full on every call;

2.  the built-in tool descriptions and guidance were long;

3.  feed results included the full arguments of earlier uses, which were whole data sets;

4.  every successful run was reviewed, including runs that had just reused an artifact.

The fixes were caching, terse descriptions, arguments cut to 300 characters, reviews skipped for covered runs, and reviews on a cheaper model. With them, the same mechanism saves 13%. Two lessons follow. First, reuse saves output and calls but costs input on every call, so its net benefit depends on keeping the overhead of discovery small and cached. Second, an unconditional review produces sprawl as well as cost: in the first version it wrote a skill that duplicated an existing tool.

### 7.6 Threats to validity

Each configuration was run once, and model behavior varies between runs; in Q4, for example, a report tool was built in one attempt and not in the other. The tasks are small: one data call and one calculation, so reuse can save only the code the model would otherwise rewrite. Longer procedures should benefit more, but we did not measure them. The servers were processes on one machine. Database load from many executors was studied for the core runtime in (Mishra 2026), but not with the feed. Claude Code is a general-purpose coding agent, and this workload is the narrow, recurring kind for which our design is intended. We report Claude Code’s cost from its own token usage at the same prices, and it matches the cost Claude Code reports.

## 8 Related Work

**Tool making and skill libraries.** LATM (Cai et al. 2024) separates a tool-making model from a tool-using one. CREATOR (Qian et al. 2023) has the model create tools for abstract reasoning. TroVE (Z. Wang, Fried, and Neubig 2024) induces a verified toolbox and prunes it to keep it small, a concern close to sprawl. Voyager (G. Wang et al. 2024) grows a skill library of code in an embodied setting. These systems show that models can write tools worth keeping. Their libraries live in one agent’s process, they are judged offline or by the same agent, and they are not shared across agents, servers or teams under access control. Toolformer (Schick et al. 2023) teaches models to *use* tools, which is complementary.

**Experience and workflow memory.** Agent Workflow Memory (Z. Z. Wang et al. 2025), ExpeL (Zhao et al. 2024), Reflexion (Shinn et al. 2023) and agentic plan caching (Zhang et al. 2025) reuse past trajectories, insights or plans. AgentSQL’s plan memory (Mishra 2026) belongs to this line. The feed is complementary: it shares executable artifacts rather than traces, and it ranks them by an outcome ledger that every executor writes.

**Harness-local reuse.** Agent Skills (Anthropic 2025) and Claude Code’s skills, subagents and plugins (Anthropic 2026a) package instructions and code as files that a model loads when relevant, shared by version control or marketplaces. They are made by people, or by agents on request, and they carry no record of use. Section 7 shows that, on a recurring workload, file-based reuse cannot overcome a large fixed prompt and does not cross machines unless a folder is shared, and even then without accountability.

**Databases as runtimes.** DBOS (Skiadopoulos et al. 2021) and durable-execution engines (Burckhardt et al. 2021; “Temporal: Durable Execution” 2025) keep workflow state in a database or log so that stateless workers can resume it. Active databases (Widom and Ceri 1996; Dayal et al. 1988) attach rules to data changes, as AgentSQL’s gate does. We extend that design point from execution state to learned, shared capability.

**Social learning.** People acquire most skills by observing and copying others, and selectively copy what visibly succeeds (Bandura 1977; Henrich 2016). A feed with an outcome ledger and success-weighted ranking gives agents the same mechanism, and keeps it auditable.

## 9 Limitations and Future Work

A review can only be as discerning as its model, and it may keep too much or too little. Our admission test applies only to tools, and skills and agents are admitted on the model’s judgment. At larger scale, the feed will need curation: merging near-duplicates found by embedding similarity, retiring artifacts whose success rate falls, and optionally requiring human approval before an artifact made by one team is shown to others. The governance model supports the last through policies on `search_feed` and grants. The latency overhead relative to Claude Code needs work, and multi-machine experiments with a managed database, and with many executors writing the use ledger, are next.

## 10 Conclusion

Agents that make their own tools, skills and agents create value that today is trapped where it was made, or copied until no one knows which version works. Putting those artifacts and a ledger of their uses in the database that runs the agents turns reuse into a query, makes the feed shared by every server and team, and subjects it to the same rules as everything else. On a production model, this cut cost and time on recurring work at full accuracy. It converged on one artifact per problem, cost less than a leading coding agent, and carried a tool from one server and team to another under a single policy. It did so only after we treated the overhead of discovery as carefully as the reuse itself.

- Anthropic. 2025. “Equipping Agents for the Real World with Agent Skills.” <https://www.anthropic.com/engineering/equipping-agents-for-the-real-world-with-agent-skills>.

- ———. 2026a. “Claude Code Documentation: Skills, Subagents and Plugins.” <https://code.claude.com/docs>.

- ———. 2026b. “Prompt Caching.” <https://platform.claude.com/docs/en/build-with-claude/prompt-caching>.

- Bandura, Albert. 1977. *Social Learning Theory*. Englewood Cliffs, NJ: Prentice Hall.

- Burckhardt, Sebastian, Chris Gillum, David Justo, Konstantinos Kallas, Connor McMahon, and Christopher S. Meiklejohn. 2021. “Durable Functions: Semantics for Stateful Serverless.” *Proc. ACM Program. Lang.* 5 (OOPSLA). <https://doi.org/10.1145/3485510>.

- Cai, Tianle, Xuezhi Wang, Tengyu Ma, Xinyun Chen, and Denny Zhou. 2024. “Large Language Models as Tool Makers.” In *International Conference on Learning Representations (ICLR)*.

- Dayal, Umeshwar et al. 1988. “The HiPAC Project: Combining Active Databases and Timing Constraints.” *SIGMOD Record* 17 (1): 51–70.

- Frakes, William B., and Kyo Kang. 2005. “Software Reuse Research: Status and Future.” *IEEE Transactions on Software Engineering* 31 (7): 529–36.

- Henrich, Joseph. 2016. *The Secret of Our Success: How Culture Is Driving Human Evolution, Domesticating Our Species, and Making Us Smarter*. Princeton University Press.

- Mishra, Maheshdatta. 2026. “AgentSQL: The Database as the Runtime for Governed, Durable, and Self-Improving AI Agents.” Under submission to PVLDB; <https://github.com/mrmaheshdattamishra-crypto/AgentSQL/tree/main/paper>.

- “Model Context Protocol Specification.” 2025. <https://modelcontextprotocol.io/specification>.

- Qian, Cheng, Chi Han, Yi Fung, Yujia Qin, Zhiyuan Liu, and Heng Ji. 2023. “CREATOR: Tool Creation for Disentangling Abstract and Concrete Reasoning of Large Language Models.” In *Findings of the Association for Computational Linguistics: EMNLP*.

- Schick, Timo, Jane Dwivedi-Yu, Roberto Dessı̀, Roberta Raileanu, Maria Lomeli, Luke Zettlemoyer, Nicola Cancedda, and Thomas Scialom. 2023. “Toolformer: Language Models Can Teach Themselves to Use Tools.” In *Advances in Neural Information Processing Systems (NeurIPS)*.

- Shinn, Noah, Federico Cassano, Edward Berman, Ashwin Gopinath, Karthik Narasimhan, and Shunyu Yao. 2023. “Reflexion: Language Agents with Verbal Reinforcement Learning.” In *Advances in Neural Information Processing Systems (NeurIPS)*.

- Skiadopoulos, Athinagoras, Qian Li, Peter Kraft, Kostis Kaffes, Daniel Hong, Shana Mathew, David Bestor, et al. 2021. “DBOS: A DBMS-Oriented Operating System.” *Proc. VLDB Endow.* 15 (1). <https://doi.org/10.14778/3485450.3485454>.

- “Temporal: Durable Execution.” 2025. <https://temporal.io>.

- Wang, Guanzhi, Yuqi Xie, Yunfan Jiang, Ajay Mandlekar, Chaowei Xiao, Yuke Zhu, Linxi Fan, and Anima Anandkumar. 2024. “Voyager: An Open-Ended Embodied Agent with Large Language Models.” *Transactions on Machine Learning Research*.

- Wang, Zhiruo, Daniel Fried, and Graham Neubig. 2024. “TroVE: Inducing Verifiable and Efficient Toolboxes for Solving Programmatic Tasks.” In *Proceedings of the 41st International Conference on Machine Learning (ICML)*.

- Wang, Zora Zhiruo, Jiayuan Mao, Daniel Fried, and Graham Neubig. 2025. “Agent Workflow Memory.” In *Proceedings of the 42nd International Conference on Machine Learning (ICML)*, 267:63897–911. PMLR.

- Widom, Jennifer, and Stefano Ceri, eds. 1996. *Active Database Systems: Triggers and Rules for Advanced Database Processing*. Morgan Kaufmann.

- Zhang, Qizheng, Michael Wornow, Gerry Wan, and Kunle Olukotun. 2025. “Agentic Plan Caching: Test-Time Memory for Fast and Cost-Efficient LLM Agents.” In *Advances in Neural Information Processing Systems (NeurIPS)*.

- Zhao, Andrew, Daniel Huang, Quentin Xu, Matthieu Lin, Yong-Jin Liu, and Gao Huang. 2024. “ExpeL: LLM Agents Are Experiential Learners.” In *Proceedings of the AAAI Conference on Artificial Intelligence*.
