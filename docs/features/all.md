# All features

Everything Agentgres does, in one list. Each section links to the page that explains it in depth.

## Ways to use it

| Way | What it is |
|---|---|
| **Studio** | A web console for everything: chat, agents, tools, policies, approvals, runs, memory, evals, apps, connections and an SQL console. [Studio guide](../guide/studio.md) |
| **Native SQL** | Every feature has a statement: `CREATE AGENT`, `CREATE POLICY`, `RUN AGENT`, `APPROVE`, `REMEMBER`, `CREATE EVAL`, `CREATE AUTOMATION`, `SHOW CONTEXT`, `GRANT` and more, from psql or any Postgres driver, through **agentsql-proxy** (Rust, Postgres wire protocol, TLS). Works on any Postgres 15+ and on embedded PGlite. [Statements](../native-sql.md) |
| **TypeScript SDK** | `AgentSQL.open(…)`, `createAgent`, `run`, `waitFor`, `decideApproval`, `replay`, `runEval`, `deployAgentVersion`, and the `Executor` class. [Start with TypeScript](../guide/start-typescript.md) |
| **HTTP API** | Conversations over REST with live Server-Sent Events (`agentsql serve`), and Studio's own API. [Start with the REST API](../guide/start-rest.md) |
| **CLI** | `agentsql` for migrations, executors, Studio, chat in the terminal, evals, policy tests, skills, tools, export and import, grants and memory. [CLI](https://github.com/tuneer-ai/AgentgresSQL#cli) |
| **Embedded or server** | PGlite in your Node process for development and tests (in memory or in a folder), or PostgreSQL with separate executors for production |

## Models

- **Anthropic** (Claude API): prompt caching on by default, configurable `tool_choice`, `max_tokens`, temperature and prices.
- **Amazon Bedrock** through the Converse API: one provider for every Bedrock model that uses tools (Claude, Nova, Llama, Mistral and others), with the standard AWS credential chain.
- **Scripted** models for deterministic tests and demos, with no API key.
- **Mix providers:** each agent, sub-agent and reviewer can use a different model.
- **Keys are never stored:** models refer to keys as `env:VAR`.
- **Separate reviewer and summary models**, with their own prices, so checks aren't done only by the model that did the work.
- **Cost tracking** per model call, from your prices, including cache reads and writes.

## Tools

- **Six kinds:**
  - `sql`: a query in Postgres; read tools run in a read-only transaction.
  - `http`: any HTTP API, with templating, and an idempotency key on writes.
  - `mcp`: any MCP server, stdio or streamable HTTP.
  - `agent`: another agent, run as a sub-agent.
  - `code`: JavaScript (QuickJS) or Python (Pyodide), sandboxed in WebAssembly.
  - `function`: your code on AWS Lambda, behind an HTTP endpoint, or a local process while developing.
- **Versioned:** every change is a new version; runs record the version they used.
- **Options:** read or write, idempotency (`none` / `key` / `natural`), timeouts, retries (never for a non-idempotent write), result size limits, fields to keep.
- **Sandboxed code:**
  - JavaScript has no file system, network or processes, and has memory and time limits.
  - Python runs in its own locked-down process with the standard library.
  - Approved packages are available to Python: Pyodide's (numpy, pandas, scipy…), plus pinned wheels for Excel, Word, PowerPoint and PDF.
- **Python packages** are allowed per tenant by an admin, checked against SHA-256 hashes, and fetched per executor (also offline). A task can install the pure-Python packages it needs on first use.
- **Tool folders:** `agentsql tool init | test | dev | deploy` scaffolds a tool, runs its tests, and deploys it to the sandbox, Lambda or an HTTP endpoint. [Writing tools](../tools.md)
- **Tool search:** agents with many tools are sent only some, and find the rest by describing the task (`search_tools`).
- **Images:** any tool can return a picture that goes to the model as an image.

## Agents and the agent loop

- **Agents are rows:** model, instructions, tools, skills, an optional output schema (the answer's fields), and options. They're versioned, and each run keeps the version it started with.
- **Structured answers:** the model answers through a `final_answer` tool whose input is the agent's output schema, and the gate checks it.
- **Plan first** (`plan_first`): a short plan before acting, pinned to every turn. A remembered identical plan is reused without a model call.
- **To-do list** (`todo`): the agent keeps its plan current with `update_plan`; every change is kept.
- **Plan sign-off** (`plan_approval`): a person approves the plan before any action; a rejection reason makes the agent re-plan.
- **Self-check** (`self_check`): a separate review of the final answer against the task, plan and results.
- **Progress reviews** (`review_on_error`, `review_every`): a reviewer catches drift, broken tools and contradicted plans mid-run.
- **Output checks** (`checks`): SQL or JavaScript tests every answer must pass, such as "the total equals the ledger sum".
- **Compaction:** older turns are summarized when the prompt gets large; the full history stays in the database.
- **Questions to the user** (`ask_user`): the agent asks, and the run waits for the answer.
- **Repeated failures** (`max_repeated_failures`): a tool that fails the same way 3 times in a row is blocked.
- **Recovery:** sensible handling of running out of steps, cut-off answers and model errors. [Recovery](../recovery.md)

## Policies and the gate

- **Every action is checked in the database** before it happens: a trigger (the gate) decides each proposed step, so the model can't skip it.
- **Built-in checks on every call:**
  - the tool belongs to the agent (or to a skill it loaded);
  - the arguments match the tool's inputs;
  - sub-agent depth and fan-out are within limits;
  - the budget isn't spent.
- **Policies are SQL conditions** compiled into Postgres functions. A syntax error is caught when the policy is created.
- **Where:** one agent, one tool (for every agent that uses it), all agents, or runs that loaded a skill. Sub-agents inherit their callers' policies.
- **When:** at run start, before a tool call, or on the final answer.
- **Outcomes:** deny (the model is told why), require approval, or warn.
- **A condition can read:**
  - the proposed arguments, typed by the tool's inputs;
  - your tables;
  - the run so far (`step_exists`, `step_count`);
  - spend (`spent_usd`), who asked (`:invoker`) and the run's depth;
  - detectors for personal data and secrets (`contains_pii`, `contains_secret`).
- **Fail closed:** an error in a check counts as "no".
- **Audit:** each step records the policies that decided it, with versions and messages.
- **Policy tests:** a new version of a policy that breaks one of its tests is refused. `agentsql test-policies` runs them in CI.

[Policies and approvals](policies.md)

## Approvals

- **A run that needs approval pauses** without holding a worker, for minutes or days.
- **Decide anywhere:** Studio's Inbox, the chat, the HTTP API, the SDK or SQL (`APPROVE` / `DENY`), with a reason the agent sees.
- **Approver roles**, and a deadline after which an approval counts as denied (24 hours by default).
- **The decision is checked again:** an approved step goes back through the gate.
- **Grouped approvals:** the items of one `map_agent` call appear as one card. Approve them together, unticking any you want to deny.
- **Plan approvals** and **tool-draft approvals** (an agent-written tool that needs packages) use the same mechanism.

## Budgets

- **Per run:** `budget_usd`, summed across the run and all its sub-agents. Once spent, further steps are blocked and the run ends `budget_exceeded`.
- **Per period:** a daily, weekly or monthly limit per agent or per tenant, either denying or warning.
- **Policies can use spend:** `spent_usd('run' | 'root' | 'agent_day')`.

## Parallel work and scale

- **Parallel actions:** all tool calls from one model turn run at the same time.
- **Sub-agents on any machine:** each sub-agent is its own run that any executor can pick up; the parent pauses for free.
- **`map_agent`:** one call runs an agent over a whole list (up to 1000 items).
  - Every item is checked by the gate.
  - Up to `concurrency` items run at once, the next starting as each finishes.
  - The list can be read from a tool (`inputs_from`).
  - Stops early after N failures or when the budget runs out.
  - The first item warms the prompt cache for the rest.
- **More executors, more throughput:** executors are stateless, claim work without locking each other out, and autoscale on the number of runnable runs.
- **Per-run executors:** `runOne` and `drain` suit serverless (for example AWS Lambda started by the database).
- **Limits:** `max_fanout`, `max_depth`, `max_steps`, `max_map_items`.

[Parallel work and scale](parallel-work.md)

## Durability and recovery

- **Every step is saved** before and after it runs, so a crash loses nothing.
- **Leases:** a run is held by one executor at a time, renewed by heartbeats; if the executor dies, another takes over.
- **Idempotency keys:** a write retried after a crash uses the same key, so the action happens once. A write that can't be repeated safely and may have half-run is reported as uncertain, not repeated.
- **The reaper** returns abandoned runs, fires timers, expires approvals and times out runs past their deadline.
- **Cancel** a run and its whole tree of sub-agents.

## Memory

- **Learns from every successful live run**, in the database, with no model needed:
  - the steps that worked, as a plan;
  - where each argument came from;
  - branches, with the conditions that decided them (for example `fraud_check.risk <= 0.05` → refund).
- **Normalized goals:** "Order A-1042 arrived broken" and "Order A-1043 arrived broken" share a plan.
- **Four kinds of match** at the start of a run: identical, closest, structural (a tool flow that worked for different goals), or none.
- **Scored by outcome,** with older evidence counting less. Plans are promoted, retired or overridden, and feedback (`record_outcome`) adjusts the scores.
- **Readable plans:** an optional cheap model writes plans in Gherkin; the database rejects wording that leaks personal data or run values.
- **Facts:** what read tools returned, kept as subject–predicate–object. Newer values replace older ones, and personal data and secrets are skipped.
- **Search by meaning:** a local embedding model by default, or Ollama, OpenAI-compatible or Bedrock; pgvector when available. SQL tools can search by meaning too.
- **Stats:** reuse rate and cost per success, overall and per batch. On a 48-request benchmark, a plan is reused in 96% of runs. [Benchmark](../memory-benchmark.md)
- **Forget a run:** removes everything learned from it.

[Memory](memory.md)

## Context graph

- **One graph of everything:** runs, steps, files, facts, the things facts are about, and decisions, each with where it came from and when it held.
- **Context at the start of a task** (`context_graph`): what's known about the things the request names, and what they connect to.
- **Names resolved:** "billing" and "Billing Service" are linked as one thing, by meaning or after a model checks. You can link or separate names yourself.
- **Why:** each action, policy outcome, approval and answer is recorded with what the agent had in view; `SHOW WHY STEP '…'` explains a decision.
- **Extraction** (`graph_extraction`): a cheap model records what a finished run mentioned, marked unconfirmed until a fact confirms it.
- **Personal, group and shared:** each fact belongs to a person, a group or everyone. People see what's shared, their own and their groups'.
- **Studio** shows the graph with a "Why" panel and run activity.

[Facts and the context graph](context-graph.md)

## Rules and proofs

- **A vocabulary:** `CREATE PREDICATE` says what matters, what values it can have, and how long a fact stays fresh.
- **Rules** (`CREATE INFERENCE RULE`): the database works out what follows, over any number of steps, with tests and versions.
- **Verified facts from tools** (`MAP TOOL … TO FACTS`), with no model in between. What an agent remembers never counts as verified.
- **Proofs** (`PROVE`, `SHOW PROOF`): proven, supported, contradicted or unknown, and why, or what is missing.
- **Policies that need a proof:** `USING RULES IN … CHECK (proven(…))`.
- **Checked answers** (`check_claims`): statements about your predicates are checked before an answer goes out, and marked in Igloo.
- **Suggested rules:** an agent can suggest one; a person sees how it would have done on past facts, and decides.

[Rules and proofs](reasoning.md)

## Skills

- **The open Agent Skills format:** a folder with `SKILL.md` and files, imported and exported as is.
- **Loaded when needed:** agents see only each skill's one-line description and load the full procedure (`load_skill`, `read_skill_file`) when a task matches.
- **Tools behind a skill:** tools in `allowed-tools` are unlocked only after the skill is loaded.
- **Policies for a skill** apply only to runs that loaded it.
- **Versioned,** with draft, publish and retire.
- **Learned skills:** a plan that keeps working can become a draft skill for review.

[Skills](skills.md)

## Agents that grow their own toolkit

- **`build_tools`:** an agent writes a sandboxed tool when it needs the same calculation again. The tool is registered and posted to the feed.
- **`write_skills`:** an agent writes down a procedure for other agents to load.
- **`create_agents`:** an agent hands a kind of work to a new specialist agent.
- **The feed:** every finished run and every tool, skill and agent made by agents, searchable by meaning (`search_feed`) and usable by any agent under the same gate.
- **Reuse reviews:** after a run succeeds, a review decides whether something in it is worth keeping, and tests it first.
- **Limits** on how many, and how large, for each kind.

## Conversations

- **Threads:** messages in, the reply streamed as it's written, and tool calls shown as they happen.
- **Message delivery:** a new message answers the agent's open question, joins the run in progress, or starts a new run with the thread as history.
- **Rolling summary:** long threads are summarized; every message is kept.
- **Live events:** Postgres `LISTEN`, and Server-Sent Events over HTTP.
- **Terminal chat:** `agentsql chat <agent>`, or `chat --demo` with no setup.

[Conversations](../conversations.md)

## Connections

- **A catalog of 90 hosted MCP servers:** Google Workspace (Gmail, Drive, Calendar, Docs, Sheets, Slides, Chat, Tasks and Contacts), Microsoft 365 (Outlook, Teams, SharePoint, OneDrive and Word through Work IQ, and Entra & Intune), Google Cloud (BigQuery, Cloud Storage, Cloud SQL, Spanner, Cloud Run, GKE, Logging, Monitoring and more), Slack, HubSpot, Box, Dropbox, Notion, GitHub, GitLab, Linear, Jira and Confluence, Stripe, Supabase, Sentry, PagerDuty, Amplitude, Mixpanel, PostHog, Zapier, Exa, Tavily, Firecrawl and more, plus any MCP address ([the full list](../integrations.md)).
- **Google Workspace** signs in with an OAuth client you create once in Google Cloud, and **Microsoft 365** with an app you register once in Microsoft Entra. Agentgres asks for offline access and renews tokens itself.
- **Sign in, not keys:** OAuth on the service's own page (with your own client where the service requires one), or a token for services without it.
- **Credentials encrypted** with AES-256, using a key that isn't in the database.
- **Tools added automatically,** marked as reading or changing things, and refreshed on demand.
- **Shared with some agents or all;** Pingu always gets every connection.
- **Every call is gated:** connected tools take policies like any other.
- **In SQL:** `CREATE | ALTER … SHARE WITH | REFRESH | DROP CONNECTION`, `SHOW CONNECTIONS`.

[Connections](connections.md)

## Apps

- **Entities:** tables made from a description, with row-level access rules ("people see their own tickets; leads see all").
- **Actions:** insert, update, delete, get, list and claim, with the SQL written by Agentgres. They run as the person they're for, for both screens and agents.
- **Surfaces:** screens over actions, with tables, forms, buttons, cards, lists, steps, maps and stats. They update live and run full screen on a phone.
- **Automations:** when a row enters a state, run an action, now or later.
- **App connectors:** external APIs (geocoding, payments, messages) that screens and automations call, limited to hosts an admin allowed.
- **Versions, pins and drafts:** a pinned version holds; later changes wait as drafts until accepted.
- **Pingu builds apps** from a description, with one screen per kind of user (`build_apps`).

[Apps](apps.md)

## Files

- **Pingu's workspace:**
  - attachments in `uploads/`, never changed;
  - everything agents make in `outputs/`;
  - a new file never overwrites one an earlier message made.
- **Large files:** up to 1 GB a file and 10 GB a conversation, in a folder, a shared volume or S3 (and S3-compatible stores such as MinIO). Content-addressed, so a retried write stores nothing twice.
- **Studio downloads** with byte ranges, so videos play and PDFs open inline.

## Testing and evals

- **Sandbox modes:**
  - `live`: everything real;
  - `shadow`: real reads, writes recorded but not performed;
  - `stub`: mocks or recordings only.
- **Mocks** that match on argument values.
- **Replay** a recorded run with another model or agent version, and compare paths and cost (`replay_diff`).
- **Evals:**
  - datasets of cases (or cases made from past runs);
  - seven scorer kinds: exact, numeric, schema, any SQL expression, trajectory, policy and cost;
  - a weighted score and a threshold.
- **Eval-gated releases** (`require_eval`): a new agent version can't go live until it passes.
- **CI:** `agentsql eval` and `agentsql test-policies` exit with 1 on failure.

[Evals](evals.md)

## Access and security

- **Open or enforced mode:** owners and grants are always recorded; in enforced mode they're checked.
- **Principals:** users and services, mapped from database roles.
- **Grants:** `INVOKE`, `EXECUTE`, `MANAGE`, `APPROVE` and `ADMIN`, with grant option. `GRANT … WITH TOOLS` grants an agent with everything it uses.
- **Runs use the caller's rights:** an agent can't do what the person who started it couldn't.
- **Revokes** take effect at the next step, with cascade.
- **Executor safeguards** for tenants where others define tools:
  - allowed secrets per destination;
  - allowed Lambda functions, HTTP hosts and MCP servers;
  - no local commands.
- **MCP servers started as processes** don't inherit the executor's environment, so keys and cloud credentials stay with the executor.
- **No secrets in the database:** keys are `env:` references, and connection credentials are encrypted.

## Pingu

A general-purpose agent built only from Agentgres tools, policies and options, shipped as a Studio template with in-place updates.

- Reads, writes and edits files.
- Looks at images.
- Runs Python and makes Word, PDF, Excel and PowerPoint files, charts, dashboards and diagrams.
- Searches the web (self-hosted SearXNG) and reads pages.
- Remembers facts (yours, your group's or everyone's) and what you tell it about yourself.
- Finds your earlier conversations.
- Works in your connected tools.
- Uses the context graph.
- Keeps a to-do list and asks questions.
- Builds tools, writes skills, creates agents and builds apps.
- Follows skills for research reports, data analysis and documents.
- Guardrails with tests: only public `https://` addresses, file size caps, no personal data or secrets in memory, and $2 a task.

[Pingu](../guide/pingu.md)

## Studio

| Page | What it's for |
|---|---|
| Pingu (home) | Ask an agent anything, with a model picker |
| Chat | A thread with one agent: streaming, steps, approval cards, questions |
| Inbox | Approvals, open questions and recent failures |
| Feed | Every finished run, and what agents made |
| Apps | Screens and the entities under them |
| Connections | Connect outside services |
| Agents | Every agent with its runs, success rate and cost; versions, export |
| Templates | Ready-made agents (refund, on-call, Pingu) to import with your model |
| Tools & integrations | Every tool, and a form for each kind |
| Skills | Import, read, attach, publish and retire skills |
| Import an agent | Bring agents from a SQL script or bundle |
| Runs | Every run, with a turn-by-turn timeline, sub-agents, approvals, cost and replay |
| Memory | Scopes, learned plans and facts |
| Context graph | What's known and how it connects, with "Why" |
| Evals | Datasets, scorers, evals and results |
| Policies | Every policy, its tests and how often it fired |
| SQL console | Any SQL, or Agentgres statements through the proxy |
| Usage | Spend, runs, model calls and tokens by day and agent |
| Settings | Connection details, executor and proxy status, models |

Light and dark themes with several backgrounds.

## Operations

- **Migrations:** versioned and repeatable SQL migrations, with status, checksums and out-of-order runs. [Migrations](../migrations.md)
- **Export and import** an agent with all it needs (tools, policies, skills, memory scope) as a SQL script, Agentgres statements, or a bundle with SKILL.md folders.
- **Plain SQL and PL/pgSQL,** with no C extension and no superuser, so it suits managed Postgres. Tested on PGlite and PostgreSQL 16.
- **TLS** to Postgres (RDS bundles, `verify-full`) and in the proxy.
- **Multi-tenant:** every object and run belongs to a tenant.
- **Database outages:** executors keep retrying with backoff and carry on when it's back.

## Not yet

- **Tool calls within one turn** run on the executor holding the run. Spread heavy work with sub-agents or `map_agent`.
- **Executor labels:** you can't yet route agents to particular machines, such as GPU ones.
- **Executors poll for work** (every 200 ms when idle) rather than waking on Postgres notifications.
- **Apps outside Studio:** a published app shell and sign-in for end users are planned.
- **Teams and companies** (groups, directory sync, sign-in per person) are in the managed version.
