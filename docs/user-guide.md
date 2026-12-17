# Building agents with Agentgres: a user guide

This guide walks you through building a real agent from an empty database to production. You define it in SQL, give it internal and external tools (SQL queries, sandboxed Python, HTTP APIs, your own functions, an MCP server, another agent), teach it a procedure with a skill, govern it with policies, run it, talk to it, test it, and operate it.

The running example is an **on-call assistant** for a platform team. When someone reports a problem with a service, it looks the service up, measures its error rate, asks a log-analyst subagent what the logs say, opens an incident, follows the service's runbook (restart, roll back, or escalate), and tells the owning team. Restarting a critical service needs a person's approval.

Everything in this guide was run end to end, through `agentsql-proxy` with a real model (claude-haiku-5-5). The files are in [`examples/oncall/`](../examples/oncall/), so you can follow along by running them.

**Contents**

1. [How Agentgres works](#1-how-agentgres-works)
2. [Set up](#2-set-up)
3. [The example and its files](#3-the-example-and-its-files)
4. [Step 1: Data](#4-step-1-data)
5. [Step 2: A model](#5-step-2-a-model)
6. [Step 3: Tools](#6-step-3-tools)
7. [Step 4: Skills](#7-step-4-skills)
8. [Step 5: Agents](#8-step-5-agents)
9. [Step 6: Policies](#9-step-6-policies)
10. [Step 7: Run it](#10-step-7-run-it)
11. [Step 8: Talk to it](#11-step-8-talk-to-it)
12. [Step 9: Test it](#12-step-9-test-it)
13. [Step 10: Let it learn](#13-step-10-let-it-learn)
14. [Making agents reliable](#14-making-agents-reliable)
15. [Watching and auditing](#15-watching-and-auditing)
16. [Going to production](#16-going-to-production)
17. [The same agent from TypeScript](#17-the-same-agent-from-typescript)
18. [Troubleshooting](#18-troubleshooting)
19. [Where to go next](#19-where-to-go-next)

---

## 1. How Agentgres works

An agent in Agentgres is not a program. It is a set of rows in Postgres: a **model**, some **tools**, an **agent** that uses them, and **policies** that govern what it may do. A **run** is a row too, and every action the agent takes during a run is a **step** row.

```
  you (psql, an app, a chat UI)
     │  RUN AGENT … / CREATE TOOL … / APPROVE …
     ▼
  agentsql-proxy ──► Postgres ◄── executor(s) ──► model API (Claude, Bedrock)
  (native SQL)       catalog         │
                     runs, steps     └──────────► your tools: HTTP APIs, functions,
                     policy gate                  MCP servers, sandboxed code
                     memory
```

- **Postgres holds everything** and decides what may happen. When the model proposes an action, it is inserted as a `proposed` step, and a trigger (the **gate**) decides: `allowed`, `blocked` (with a reason the model sees) or `awaiting_approval`. Nothing reaches a tool without passing the gate.
- **Executors do the slow work.** An executor is a stateless worker: it claims a runnable run, calls the model, records the proposed steps, runs the allowed ones, writes the results back, and repeats. Run one or many; if one dies, another picks up the run from the last committed step.
- **You talk to it in SQL.** With `agentsql-proxy` you write statements like `CREATE AGENT` and `RUN AGENT` in any Postgres client. Without the proxy, the same things are SQL functions (`agentsql.create_agent(…)`) or TypeScript calls.

| What | Where it runs |
|---|---|
| Catalog, runs, steps, approvals, memory | Postgres |
| Policies, argument checks, budgets, output schema | Postgres (the gate trigger) |
| SQL tools | Postgres |
| Model calls | Executor |
| Code tools (JavaScript, Python) | Executor, in a sandbox |
| HTTP, function and MCP tools | Executor, calling out |
| Subagents | A child run, claimed by any executor |

---

## 2. Set up

### Requirements

- Node.js 20 or later
- PostgreSQL 15 or later (16 is what's tested), and `psql`
- Rust (stable), to build the proxy
- A model: an Anthropic API key, or AWS credentials with Amazon Bedrock access

### Install

```bash
git clone https://github.com/tuneer-ai/AgentgresSQL.git
cd AgentgresSQL
npm install
(cd proxy && cargo build --release)
```

In this guide, `agentsql` means the command-line tool. From the repository, run it as `npx tsx src/cli.ts …`, or after `npm run build` as `node dist/src/cli.js …`.

```bash
alias agentsql='npx tsx src/cli.ts'
```

### Create a database and start the proxy

```bash
createdb oncall                       # or: psql -c "CREATE DATABASE oncall"

./proxy/target/release/agentsql-proxy --listen 127.0.0.1:6432 --upstream 127.0.0.1:5432
```

The proxy speaks the Postgres protocol. Connect to it as you would to Postgres (same user, password and database), on port 6432. Ordinary SQL passes through untouched; Agentgres statements are rewritten into calls to the `agentsql.*` functions.

```bash
export PROXY=postgres://postgres:postgres@127.0.0.1:6432/oncall    # through the proxy
export DB=postgres://postgres:postgres@127.0.0.1:5432/oncall       # straight to Postgres (executors use this)
```

### Install the schema

```bash
agentsql migrate --db "$PROXY"        # → 25 file(s) applied
agentsql migrate status --db "$PROXY" # applied / pending / changed, per file
```

Migrations are plain SQL files (see [migrations](migrations.md)). Running `migrate` again does nothing unless a new version adds files, so it's safe on every deploy.

### Pick an interface

| Interface | Looks like | Use it when |
|---|---|---|
| **Native SQL** through the proxy | `CREATE TOOL … KIND http …` | You work in psql, a SQL IDE, dbt or migrations. This guide uses it |
| **SQL functions** | `SELECT agentsql.create_tool('…', 'http', …)` | No proxy available, or embedded PGlite |
| **TypeScript SDK** | `client.createTool({ … })` | Your app is in Node. See [section 17](#17-the-same-agent-from-typescript) |

All three write the same rows. To see what a native statement becomes, without a database:

```bash
./proxy/target/release/agentsql-proxy translate "RUN AGENT oncall_agent WITH INPUT 'auth-api is down'"
# SELECT agentsql.run_agent('oncall_agent', agentsql.to_input('auth-api is down'), '{}'::jsonb) AS run_id
```

---

## 3. The example and its files

| File | What it is |
|---|---|
| `01_data.sql` | Tables the agent works with: services, deploys, incidents |
| `02_tools.sql` | The model and ten tools of five kinds |
| `03_agents.sql` | A log-analyst subagent and the on-call agent |
| `04_policies.sql` | Six policies and their tests |
| `05_evals.sql` | An eval dataset and scorers |
| `ops-api.ts` | A stand-in for your team's internal ops API (function and HTTP tools call it) |
| `notify-mcp-server.ts` | An MCP server that posts to team channels |
| `mcp.json` | How the executor starts that MCP server |
| `skills/rollback-procedure/` | A skill: how to roll a service back safely |

The four services in the data each lead somewhere different, so one agent exercises every path:

| Report | What the agent finds | What happens |
|---|---|---|
| "checkout-api is returning 500s" | A deploy 35 minutes ago; logs show a TypeError in it | Loads the rollback skill and rolls back |
| "auth-api is failing logins" | Tier 1, worker pool exhausted, runbook allows restart | Asks for SRE approval, then restarts |
| "search-api is throwing errors" | Tier 2, runbook allows restart | Restarts, or escalates if the logs point elsewhere |
| "email-worker feels slow" | Error rate 0.2% | Does nothing and says why |

---

## 4. Step 1: Data

An agent works with your data through tools, so start with ordinary tables. Nothing here is Agentgres-specific.

```sql
-- examples/oncall/01_data.sql
CREATE TABLE services (
  name    text PRIMARY KEY,
  team    text NOT NULL,
  channel text NOT NULL,          -- where the owning team talks
  tier    int  NOT NULL,          -- 1 = most critical
  runbook text NOT NULL
);
CREATE TABLE deploys (service text REFERENCES services, version text, deployed_at timestamptz, deployed_by text);
CREATE TABLE incidents (id serial PRIMARY KEY, service text, severity text, summary text, opened_at timestamptz DEFAULT now());

INSERT INTO services VALUES
  ('checkout-api', 'payments',  '#team-payments',  1, 'If the newest deploy is under 2 hours old, roll it back (rollback-procedure skill). Otherwise escalate.'),
  ('auth-api',     'identity',  '#team-identity',  1, 'Restart is safe at any time.'),
  ('search-api',   'discovery', '#team-discovery', 2, 'Restart is safe at any time.'),
  ('email-worker', 'growth',    '#team-growth',    3, 'Restart is safe at any time.');
-- … and a few rows in deploys
```

```bash
psql "$PROXY" -f examples/oncall/01_data.sql
```

---

## 5. Step 2: A model

```sql
CREATE MODEL claude PROVIDER anthropic
  WITH (name = 'claude-haiku-5-5', max_tokens = 4096)
  SECRET 'env:ANTHROPIC_API_KEY';
```

- `SECRET 'env:ANTHROPIC_API_KEY'` is a **reference**: the executor reads the key from its own environment when it calls the model. Keys are never written to the database.
- Model options: `name` (the model ID), `max_tokens`, `temperature`, `context_window`, and `price_in_per_mtok` / `price_out_per_mtok` (used for budgets and cost reports). `max_tokens_cap` (default 32,000) bounds the automatic retry when an answer is cut off.

**Amazon Bedrock** works the same way, through the Converse API, for any Bedrock model that supports tool use:

```sql
CREATE MODEL claude_bedrock PROVIDER bedrock
  WITH (model_id = '<inference profile ID or model ID>', region = 'us-east-1',
        price_in_per_mtok = 3, price_out_per_mtok = 15);
```

The executor uses the normal AWS credential chain and needs `bedrock:InvokeModel` on that model. You can mix providers: one agent on Claude through the Anthropic API, its reviewer on a cheaper Bedrock model.

---

## 6. Step 3: Tools

Tools are how an agent sees and changes the world. Each tool has a name, typed parameters, a description the model reads, and a **kind** that says where it runs.

### 6.1 Choosing a kind

| Kind | Runs | Use it for | Example here |
|---|---|---|---|
| `sql` | Inside Postgres | Reading or writing your tables | `get_service`, `recent_deploys`, `open_incident` |
| `code` | Executor, sandboxed (JavaScript or Python) | Calculation and data shaping, with no network or files | `analyze` |
| `function` | Your code: an HTTP endpoint, an AWS Lambda function, or a local process while developing | Anything that needs your libraries, network access or credentials | `error_rate`, `restart_service`, `rollback_deploy`, `search_logs` |
| `http` | Executor → any HTTP API | Calling an existing REST API directly | `dependency_status` |
| `mcp` | Executor → an MCP server | Tools someone already exposes over the Model Context Protocol | `notify_team` |
| `agent` | A child run of another agent | Delegating a sub-task to a specialist | `ask_log_analyst` |

Two settings matter for any tool that changes something:

- **`side_effect = write`** marks it as an action. Writes are never performed in `shadow` or `stub` runs, and are handled carefully after a crash.
- **`idempotency = key`** says your tool de-duplicates on the idempotency key Agentgres sends. The key stays the same across retries of the same step, so a retried call (after a timeout or an executor crash) acts once. Use it for anything you must not do twice.

### 6.2 Internal tools: SQL

A SQL tool's body is a query. `:name` placeholders are bound from the arguments, as parameters, never pasted into the text.

```sql
CREATE TOOL get_service KIND sql
  PARAMS (name text DESCRIPTION 'Service name, e.g. checkout-api')
  DESCRIPTION 'Look up a service: owning team, team channel, tier (1 = most critical) and runbook'
  AS $$SELECT name, team, channel, tier, runbook FROM services WHERE name = :name$$;

CREATE TOOL recent_deploys KIND sql
  PARAMS (service text)
  DESCRIPTION 'The last 5 deploys of a service, newest first, with minutes since each'
  AS $$SELECT version, deployed_by, round(extract(epoch FROM now() - deployed_at) / 60) AS minutes_ago
       FROM deploys WHERE service = :service ORDER BY deployed_at DESC LIMIT 5$$;

CREATE TOOL open_incident KIND sql
  PARAMS (service text, severity text CHECK IN ('sev1', 'sev2', 'sev3'), summary text)
  DESCRIPTION 'Open an incident record; returns its id'
  AS $$INSERT INTO incidents (service, severity, summary) VALUES (:service, :severity, :summary) RETURNING id$$
  WITH (side_effect = write);
```

- SQL tools are `read` by default and run in a **read-only transaction**: if the body tries to write, the call fails. Declare writers with `side_effect = write`.
- `CHECK IN (…)` becomes an enum in the parameter schema. The model sees it, and the gate rejects any other value before the query runs.
- Parameter types: `text`, `int`, `numeric`, `boolean`, `jsonb`, arrays (`text[]`). Add `OPTIONAL` for optional ones.

### 6.3 Internal tools: sandboxed code

A code tool runs JavaScript (QuickJS) or Python (Pyodide), compiled to WebAssembly, with no network, files or processes, and with time and memory limits. Give it a body for fixed logic, or leave the body out and let the model write the code:

```sql
CREATE TOOL analyze KIND code
  PARAMS (code text DESCRIPTION 'Python; the value of the last expression is the result', input jsonb OPTIONAL)
  DESCRIPTION 'Run Python (standard library only) for arithmetic or data analysis. `input` holds the data you pass.'
  WITH (language = python, timeout_ms = 5000);
```

A fixed-body version, for comparison:

```sql
CREATE TOOL p95 KIND code PARAMS (xs numeric[]) DESCRIPTION '95th percentile of a list'
  AS $$import statistics
statistics.quantiles(args["xs"], n=20)[-1]$$
  WITH (language = python);
```

Results come back as `{"value": …, "logs": [printed lines]}`. A syntax error or exception fails the step with the traceback, which the model reads and fixes. Code that needs packages, the network or secrets belongs in a `function` tool instead.

### 6.4 External tools: your own functions over HTTP

A function tool sends a signed JSON request to an endpoint you run, and you answer with a result or an error. This is how you wrap internal systems: deploy tooling, metrics, ticketing.

```sql
CREATE TOOL error_rate KIND function
  PARAMS (service text, minutes int DESCRIPTION 'Window to look at, 5 to 60')
  DESCRIPTION 'Requests, errors and error rate of a service over the last N minutes'
  TARGET HTTP POST 'http://127.0.0.1:8787/error_rate'
  WITH (signing_secret = 'env:OPS_SIGNING_KEY');

CREATE TOOL restart_service KIND function
  PARAMS (service text, reason text)
  DESCRIPTION 'Rolling restart of every instance of a service. Only when the runbook says a restart is safe.'
  TARGET HTTP POST 'http://127.0.0.1:8787/restart'
  WITH (signing_secret = 'env:OPS_SIGNING_KEY', side_effect = write, idempotency = key);
```

(`search_logs` and `rollback_deploy` in `02_tools.sql` follow the same pattern.)

**What your endpoint receives:**

```json
{"tool": "restart_service", "version": 1, "args": {"service": "auth-api", "reason": "…"},
 "run_id": "…", "step_id": "…", "idempotency_key": "5b0ee16b…", "sandbox": "live"}
```

with the headers `x-agentsql-tool`, `x-agentsql-run-id`, `idempotency-key` and, because of `signing_secret`, `x-agentsql-signature: t=<unix time>,v1=<HMAC-SHA256>`.

**What it answers:** `{"result": …}`, or `{"error": {"message": "…", "retryable": false}}`. The message goes to the model, so make it say what to do ("unknown service \"x\"; use a name from get_service"). Network errors, 429 and 5xx responses are retried with backoff.

The core of `examples/oncall/ops-api.ts`:

```ts
import { verifySignature } from 'agentsql';    // in the repo: '../../src/functions.js'

if (!verifySignature(body, req.headers['x-agentsql-signature'], process.env.OPS_SIGNING_KEY)) {
  return send(401, { error: { message: 'bad signature', retryable: false } });
}
const r = JSON.parse(body);
if (url.pathname === '/restart') {
  // de-duplicate on the idempotency key: a retried request must not restart twice
  if (!done.has(r.idempotency_key)) done.set(r.idempotency_key, restart(r.args.service));
  return send(200, { result: done.get(r.idempotency_key) });
}
```

**Other targets for the same tool:**

```sql
-- AWS Lambda (the executor needs lambda:InvokeFunction on it)
CREATE TOOL score_claim KIND function PARAMS (claim_id text)
  TARGET LAMBDA 'arn:aws:lambda:us-east-1:123456789012:function:agentsql-tool-score-claim';

-- A local process, for development only (start the executor with --allow-local-functions)
CREATE TOOL dev_tool KIND function PARAMS (text text) TARGET COMMAND 'python3 handler.py'
  WITH (cwd = '/path/to/folder', env = JSON '{"CRM_TOKEN": "env:CRM_TOKEN"}');
```

A local command gets only `PATH`, `HOME` and similar basics, plus the `env` you list, not the executor's environment. `agentsql tool init / test / deploy` scaffolds, tests and deploys function tools from a folder; see [Writing tools](tools.md).

### 6.5 External tools: plain HTTP APIs

An `http` tool calls an existing API directly. `{{name}}` fills in arguments (URL-encoded in the URL); `{{env:VAR}}` in a **header** fills in a secret from the executor's environment.

```sql
CREATE TOOL dependency_status KIND http
  PARAMS (dependency text CHECK IN ('payments-gateway', 'identity-provider', 'postgres'))
  DESCRIPTION 'Current status of an upstream dependency'
  TARGET HTTP GET 'http://127.0.0.1:8787/status/{{dependency}}'
  WITH (headers = JSON '{"authorization": "Bearer {{env:OPS_API_TOKEN}}"}');
```

- **Secrets** are allowed in headers only, never in the URL or body. An argument can't name one: `{{env:…}}` typed by the model stays literal text. If the variable isn't set, the request isn't sent and the step fails with a `config` error.
- **Rate limits:** 429s, and 403s that say they are rate limits (as GitHub's do), are retried after the time the service asks for (`Retry-After`, `x-ratelimit-reset`). A limit that lifts later than `retry.max_wait_ms` (30 s) is reported to the model with the reset time.
- **Big responses:** `select = ('tag_name', 'author.login')` keeps only those fields (of each item, for lists). Every result is also capped at `max_result_bytes` (32 KB by default) before the model sees it.

A real API, for reference:

```sql
CREATE TOOL gh_releases KIND http PARAMS (owner text, repo text)
  DESCRIPTION 'Latest releases of a GitHub repository'
  TARGET HTTP GET 'https://api.github.com/repos/{{owner}}/{{repo}}/releases?per_page=5'
  WITH (headers = JSON '{"authorization": "Bearer {{env:GITHUB_TOKEN}}"}',
        select = ('tag_name', 'published_at', 'author.login'));
```

### 6.6 MCP tools

If a system already has an MCP server, register its tools instead of wrapping them. Two parts: the tool in SQL, and the server in the executor's `mcp.json`.

```sql
CREATE TOOL notify_team KIND mcp
  PARAMS (channel text DESCRIPTION 'Team channel, e.g. #team-payments', message text)
  DESCRIPTION 'Post a message to a team channel'
  TARGET MCP notify.post_message
  WITH (side_effect = write, idempotency = key, idempotency_arg = idempotency_key);
```

`TARGET MCP notify.post_message` means server `notify`, tool `post_message`. `idempotency_arg` passes the idempotency key to the MCP tool as that argument (it's also sent in the request's `_meta`).

```json
// examples/oncall/mcp.json
{
  "notify": {
    "command": "npx",
    "args": ["tsx", "examples/oncall/notify-mcp-server.ts"],
    "env": { "NOTIFY_LOG": "/tmp/agentsql-notify.json" }
  }
}
```

- **Stdio servers** (`command`, `args`) are started by the executor. They get `PATH`, `HOME` and similar basics plus their `env`, **not** the executor's environment, so a third-party server never sees your model key or cloud credentials. Pass a secret explicitly with `"env": {"API_KEY": "env:NOTIFY_API_KEY"}`. `"inheritEnv": true` passes everything (avoid it for third-party servers).
- **Remote servers** use `{"url": "https://…/mcp", "headers": {"authorization": "Bearer {{env:CRM_TOKEN}}"}}` (Streamable HTTP).
- The tool's `PARAMS` should match the MCP tool's input schema: the arguments are passed through as they are.

The server itself is ordinary MCP code (`examples/oncall/notify-mcp-server.ts`):

```ts
server.registerTool('post_message', {
  description: 'Post a message to a team channel',
  inputSchema: { channel: z.string(), message: z.string(), idempotency_key: z.string().optional() },
}, async ({ channel, message, idempotency_key }) => {
  // … de-duplicate on idempotency_key, post, return the posted message as text
});
```

### 6.7 Load the tools

```bash
psql "$PROXY" -f examples/oncall/02_tools.sql
psql "$PROXY" -c "SHOW TOOLS"
```

Each `CREATE TOOL` makes a new **version**; runs already in progress keep the version they started with.

### 6.8 Writing tools a model uses well

These came straight out of testing this example with a real model:

- **Put units in field names.** The ops API first returned `"error_rate": 0.18` (a fraction), and the model reported "0.18%". Returning `"error_percent": 18.0` fixed it.
- **Write descriptions as instructions:** what it does, when to use it, when not to ("Only when the runbook says a restart is safe").
- **Use enums** (`CHECK IN (…)`) for any closed set of values. The model follows them, and the gate enforces them.
- **Make errors say what to do next.** "401 session expired. Call refresh_session, then retry" leads the model to refresh and retry on its own; "error 401" doesn't.
- **Keep results small.** Return what the model needs, use `select` and page sizes, and leave `max_result_bytes` on. A large result is re-sent on every later turn of the run.
- **Mark writes and make them idempotent.** `side_effect = write, idempotency = key`, and de-duplicate in the tool.

---

## 7. Step 4: Skills

A skill packages know-how the agent loads only when a task calls for it: instructions, reference files, and tools it unlocks. Skills use the open **Agent Skills** format (a folder with a `SKILL.md`), so they're portable to and from other tools.

```
examples/oncall/skills/rollback-procedure/
├── SKILL.md
└── references/rollback-checklist.md
```

```markdown
---
name: rollback-procedure
description: How to roll a service back to its previous version safely. Use when a recent deploy is the likely cause of errors and the runbook says to roll back.
license: Apache-2.0
allowed-tools: rollback_deploy
---

# Rollback procedure

1. **Confirm the suspect deploy** with `recent_deploys`. Roll back only if the newest deploy is less than 2 hours old.
2. **Pick the target**: the version deployed just before the newest one.
3. **Roll back** with `rollback_deploy` (this tool becomes available once this skill is loaded).
4. **Check** the error rate again with `error_rate` over 5 minutes.
5. **Tell the owning team** in their channel with `notify_team`.

See `references/rollback-checklist.md` for when not to roll back.
```

How it works in a run:

1. The agent's prompt lists each attached skill's **name and description** only.
2. When a task matches, the model calls the built-in `load_skill(name)`. That is a step like any other: gated, recorded, with the skill version.
3. Loading returns the instructions and the list of files; `read_skill_file(name, path)` reads one.
4. Tools in `allowed-tools` become callable **only after** the skill is loaded. `rollback_deploy` is not in the agent's tool list at all; calling it earlier is blocked with `tool "rollback_deploy" is unlocked by skill rollback-procedure; load it first with load_skill`.
5. Policies can target a skill (section 9) and apply only to runs that loaded it.

Import the folder (a CLI step), then attach it to an agent in SQL:

```bash
agentsql skill import examples/oncall/skills/rollback-procedure --db "$PROXY"
# {"name":"rollback-procedure","version":1}
```

```sql
-- either in CREATE AGENT … SKILLS ("rollback-procedure"), as in step 5, or later:
ATTACH SKILL "rollback-procedure" TO AGENT oncall_agent;
SHOW SKILLS;
```

Skill names contain hyphens, so quote them in native SQL. `agentsql skill import … --draft` imports a draft for review; `agentsql skill export <name> <dir>` writes a skill back out as a folder. Memory can also **draft a skill from a learned plan** (`memory.draft_skill_from_plan`) for a person to review and publish.

---

## 8. Step 5: Agents

### 8.1 A specialist as a subagent

The log analyst reads logs and reports. It's an agent like any other; an `agent` tool lets the on-call agent call it.

```sql
CREATE AGENT log_analyst MODEL claude
  TOOLS (search_logs, analyze)
  INSTRUCTIONS 'You read a service''s recent logs and report the most likely cause of its errors in one sentence, quoting the error line.'
  OUTPUT (finding text, evidence text)
  WITH (max_steps = 6);

CREATE TOOL ask_log_analyst KIND agent
  PARAMS (service text, question text)
  DESCRIPTION 'Ask the log analyst what the logs of a service say'
  TARGET AGENT log_analyst;
```

Calling `ask_log_analyst` starts a **child run**. The parent waits without holding a lease (no executor is tied up), and the child's output becomes the tool's result. Children inherit the sandbox mode and the parent's policies, and their cost counts against the parent's budget. If one model turn calls several agent tools, the children run in parallel. `max_depth` (3) and `max_fanout` (10 per turn) bound the tree.

Keeping the log reading in a subagent also keeps the raw logs out of the on-call agent's context: it gets one sentence back, not 30 log lines.

### 8.2 The agent people talk to

```sql
CREATE AGENT oncall_agent MODEL claude
  TOOLS (get_service, recent_deploys, error_rate, dependency_status, ask_log_analyst,
         open_incident, restart_service, notify_team, analyze)
  SKILLS ("rollback-procedure")
  INSTRUCTIONS 'You are the on-call assistant for the platform team. When someone reports a problem with a service:
1. Look up the service and its runbook, measure its error rate and check recent deploys.
2. If it is healthy (error_percent under 1), say so and do nothing else.
3. If it is unhealthy, ask the log analyst what the logs say, then open an incident (sev1 for tier 1, sev2 otherwise) before changing anything.
4. Do what the runbook says. Use a skill when the runbook names one. If the runbook does not cover the situation, escalate.
5. Tell the owning team in its channel what you found and did.
Use analyze only for calculations over many numbers, not for simple arithmetic.
Answer with the action you took and a short reply for the person who asked.'
  OUTPUT (action text CHECK IN ('restarted', 'rolled_back', 'escalated', 'no_action'),
          incident_id int OPTIONAL,
          reply text DESCRIPTION 'What you found and did, in two or three sentences')
  WITH (todo, max_steps = 24, budget_usd = 0.50, memory_scope = 'oncall_memory', review_on_error);
```

```bash
psql "$PROXY" -f examples/oncall/03_agents.sql
```

**Instructions.** Write them as a procedure with explicit thresholds ("error_percent under 1") and an explicit fallback ("If the runbook does not cover the situation, escalate"). In testing, this agent refused a user's request to restart a service whose runbook said to roll back, because the instructions said to follow the runbook.

**The output** (`OUTPUT (…)`) is a schema the final answer must match: the gate checks required fields, types and enums, and sends a mismatch back to the model to fix. Use enums for anything a program will act on (`action`).

**Include a `reply` field for agents people talk to.** In a conversation, the thread shows the `reply` (or `answer`, or `message`) field of the output, and that field is what streams as the model writes it. Without one, the thread shows the whole output as JSON.

### 8.3 Agent options

| Option | Default | What it does |
|---|---|---|
| `max_steps` | 20 | Turn limit. The last turn is kept for an answer, so a run that runs out says what it found |
| `budget_usd` | none | Spend limit for the run and its subagents; then `budget_exceeded` |
| `timeout` | `1 hour` | Wall-clock limit, including time spent waiting |
| `todo` | off | The agent keeps a to-do list with a built-in `update_plan` tool; the list is pinned to every prompt |
| `plan_first` | off | Write a plan before acting (also turns on the to-do list); a remembered plan can replace it |
| `plan_approval` | off | The plan goes to a person for sign-off before any action (`'new_only'`: only for plans not from memory). Requests that need no tools, like greetings, are answered without a plan |
| `self_check` | off | A review of the final answer against the task and the tool results before it's proposed |
| `checks` | none | Test-like checks on every final answer: SQL expressions, or JavaScript in the sandbox |
| `review_on_error`, `review_every` | off | A progress review after a failed or blocked step, or every N turns |
| `reviewer_model` | same model | Another model row for reviews and self-checks |
| `compact_at_tokens`, `history_window` | 60% of context, 4 | Summarize older turns when the prompt gets large |
| `memory_scope`, `memory_mode` | none | Learn from finished runs and reuse plans (section 13) |
| `context_graph`, `context_budget`, `context_hops` | off, 12, 2 | At the start of a run, give the model what's known that bears on the task: facts about the things it names and what they connect to (section 13) |
| `graph_extraction` | off | After a run succeeds, a cheap model (the scope's `extractor_model`, else the agent's) records the things it mentioned and the relations it stated, unconfirmed and as the run's invoker's |
| `about_user_sql` | none | SQL with the run's parameters (`:tenant_id`, `:invoker`) returning `line`s: what the person told the agent about themselves, shown at the start of each of their runs |
| `map_agent` | on with agent tools | `false` leaves out map_agent (run an agent tool over a list) for an agent whose agent tools never run that way |
| `attachments_sql`, `attachments_chars` | none, 60,000 | SQL with the run's parameters and `:input` returning `path` and `text`: the text of the files attached to the message, put in the first message so the agent answers without reading them first. Past `attachments_chars` characters in all, a file is cut and the agent is told to read the rest |
| `plan_output_check` | none | SQL answering whether a plan step's output (`:path`) exists; a step marked done without it stays in progress |
| `max_repeated_failures` | 3 | Stop calling a tool that keeps failing the same way |
| `review_for_reuse` | on | With any of `build_tools`, `write_skills` or `create_agents`: after a run succeeds, the agent's model looks back at it and makes a tool, skill or agent if one is worth keeping (see below) |
| `write_skills` | off | The agent can write skills with a built-in `write_skill`, posted to the feed for any agent to load (see below) |
| `create_agents` | off | The agent can create agents with a built-in `create_agent`, posted to the feed and called like tools (see below) |
| `build_tools` | off | The agent can write sandboxed code tools with a built-in `build_tool`. They're registered in the tools catalog and posted to the feed, where any agent's run finds and uses them (see below) |
| `tool_search` | `auto` | With more tools (or skills) than `tool_search_threshold` (15), the model is sent only some and finds the rest with a built-in `search_tools`; `always` or `off` to choose. `tool_search_core` lists tools always sent |
| `max_depth`, `max_fanout` | 3, 10 | Subagent tree limits |
| `require_eval` | none | New versions stay candidates until an eval passes (section 12) |

**Tools agents build.** With `build_tools`, an agent that needs something none of its tools does (parse a format, compute a metric, reshape data) can write a tool for it with `build_tool(name, description, language, params, code)`. Only code tools: Python or JavaScript in the sandbox, with no network, no files and no database, so a built tool can compute but not reach anything. The arguments are in `input`, and the value of the last expression is the result.

- **Posted to the feed.** A built tool is registered in the tools catalog and posted to the feed (`agentsql.feed_posts`). The post holds the tool's name, what it does and the goal of the run that built it. Every later call adds a use (`agentsql.feed_uses`): which run and agent, for what goal, the arguments, the start of the result, and whether it worked. The post is embedded with the executor's embedding model, like memory.
- **Found by searching the feed.** Once the feed has posts, every run gets a built-in `search_feed(query)`. It ranks posts by meaning (or by words without an embedding model), and puts first what usually works. Each result comes with its last few uses, so the agent sees how to call the tool. The tools found are sent to the model from its next turn. Another agent's built tool isn't sent before the run finds it, so the feed can grow without filling every prompt. A plan the agent learned that uses one sends it from the start. The second agent that needs a CSV parser finds and uses the first one's, whether or not it can build tools itself.
- **Owned by its builder.** Only the agent that built a tool makes new versions of it. Another agent that tries to build one with that name is told to call the one in the feed. A person can attach a built tool to any agent, change it (it stays marked as built by the agent) or delete it, which takes it out of the feed.
- **Visible.** Studio's feed shows the tool on the post of the run that built it, with how often it has been used, how often it worked and which agents reused it. Choose **New tools** to see only those posts. The tool's page says which agent built it and in which run. An export of an agent includes the tools it built.
- **Same rules as any tool.** Every call passes the gate and the policies. With grants enforced, building needs `CREATE TOOL:code` for the agent, and also for the caller when the run acts with the caller's rights. Any agent may call a built tool with no further grant, because it reaches nothing. Python code tools also need the executor to allow Python in enforced tenants. Building and searching the feed aren't part of learned plans; the tool simply exists next time.
- **Only through `build_tool`.** Which agent built a tool can't be set by hand: that would put a tool in every agent's reach.
- **Limits:** `max_built_tools` (20 per agent) and `max_built_tool_bytes` (20000).

**Skills and agents agents make.** Skills and agents work the same way as built tools: registered in the catalog, posted to the feed with what they're for, found by any run with `search_feed`, and every use recorded on the post. Only the agent that made one makes new versions of it; a person can change or delete it, which takes it out of the feed. Studio's feed shows them on the post of the run that made them (**Made by agents** shows only those runs).

**Apps agents make are on the feed too.** An app from `define_app`, and the parts of an app an agent defines (records, actions, screens, automations, connectors), are posted on the run that made them, so **Made by agents** shows them. Calls to a posted action or connector count as uses. They're shown, not offered: `search_feed` returns only tools, skills and agents, because the parts of an app aren't something another run can pick up and use as they are. Deleting one takes it off the feed.

- **`write_skill(name, description, instructions, tools)`** (option `write_skills`) writes down how to do a kind of task, as SKILL.md-style Markdown. Another run finds it in the feed and loads it with `load_skill`, attached or not. A written skill can unlock only tools agents built, which any agent may use anyway, so loading one gives no new rights; other tools are named in its instructions and used by agents that have them. Loading it needs no `USE` grant. Limits: `max_written_skills` (20), `max_written_skill_bytes` (20000). With grants enforced, writing needs `CREATE SKILL`.
- **`create_agent(name, description, instructions, tools, skills, model)`** (option `create_agents`) creates an agent with any tools and skills in the catalog (default model: the creator's), plus an agent tool of the same name that calls it with `{task}` as a subagent. Another run finds it in the feed and calls it. With grants enforced, creating needs `CREATE AGENT`, calling it needs `INVOKE` on it like any agent, and the new agent's own calls need its own grants; it is owned by `agent:<creator>`. An agent can't create a new version of itself. Limits: `max_created_agents` (10), `max_created_agent_bytes` (20000).

**Deciding by itself.** Nobody has to ask for a tool, skill or agent. An agent with `build_tools`, `write_skills` or `create_agents` decides by intent, at two moments:

- **During the run.** Its prompt tells it when to make something: the request will clearly come up again (it says regularly, every month, again, or the run follows a remembered plan), or it is about to write the same code or work out the same procedure a second time. It searches the feed first, keeps what it makes general, makes nothing for a one-off, and mentions in its answer what it made.
- **After the run.** When a top-level live run succeeds having used tools and made nothing itself, a review is queued (`agentsql.reuse_reviews`). The executor's background worker shows the agent's model the request, what the run did (with the code it ran), earlier requests in the last 90 days that share most of its words, whether a learned plan was reused, and what the feed already has. The model decides one thing: nothing (most runs), a tool, a skill or an agent, from what the agent may make, with a reason. A tool must come with a test (`{args, expect}`), and is made only if it passes in the sandbox. What is made goes through the same checks and grants as in a run, is owned by the agent, and is posted to the feed marked as made on looking back at the run. A decision that fails a check is recorded with why; a reply that isn't a decision is tried again, up to three times. Turn reviews off per agent with `review_for_reuse: false` ("Look back at finished runs" in Studio). Runs that reused something from the feed aren't reviewed. Reviews can run on a cheaper model: set the model option `review_model` (for example `claude-haiku-5-5`), with `review_price_in_per_mtok` / `review_price_out_per_mtok` for its cost. Results on a real model are in [bench/results](../bench/results/README.md).

```sql
SELECT run_id, status, decision->>'make' AS make, decision->>'reason' AS reason, made, error, cost_usd
FROM agentsql.reuse_reviews ORDER BY created_at DESC LIMIT 20;
```

**Tool search.** An agent with many tools pays for every tool's description on every model call, and picks worse when similar tools crowd each other. With tool search on, the model is sent the built-ins, any `tool_search_core` tools and the tools it has already used or loaded; the prompt says how many more there are. It calls `search_tools(query)` (or `search_tools(names)`) and the matching tools are sent from its next turn on, for the rest of the run. It searches the built-ins in view too, so a search for what one does ("list the apps") finds it. Matching is by meaning when the executor has an embedding model, and by words otherwise; after a search that found nothing, the next empty one tells the model to stop searching. Skills work the same way when there are many: only loaded ones are listed, and search finds the rest (load one with `load_skill`). A remembered plan's tools are sent from the start.

Search changes what the model is shown, never what it may do: it only returns tools this run may call (attached, unlocked by a loaded skill, and, with grants enforced, granted to the agent and the caller), and every call still passes the gate. `search_tools` steps are recorded like any other, so replays and the audit trail show what was loaded and when; they're left out of learned plans.

Every `CREATE AGENT` makes a new version. Each run pins the version it started with.

---

## 9. Step 6: Policies

A policy is a SQL condition the gate checks on every proposed action, inside Postgres, before anything runs. If the condition is false, the outcome is `DENY` (the step is blocked and the model sees the message), `WARN` (allowed, recorded) or `REQUIRE APPROVAL` (the run waits for a person).

```sql
-- Restarting a tier-1 service needs a person from SRE.
CREATE POLICY tier1_restart_approval ON TOOL restart_service BEFORE CALL
  CHECK ((SELECT tier FROM services WHERE name = :service) > 1 OR approval_granted())
  ELSE REQUIRE APPROVAL FROM sre WITHIN '2 hours'
  MESSAGE 'Restarting a tier-1 service needs SRE approval';

-- Nothing is restarted without an incident for that service on record.
CREATE POLICY incident_before_restart ON TOOL restart_service
  CHECK (step_exists('open_incident', format($$args->>'service' = %L$$, :service)))
  MESSAGE 'Open an incident for this service before restarting it';

-- One restart per run; if it didn't help, a person takes over.
CREATE POLICY one_restart ON TOOL restart_service
  CHECK (step_count('restart_service') = 0)
  MESSAGE 'Only one restart per run; escalate if it did not help';

-- Applies only to runs that loaded the rollback skill.
CREATE POLICY rollback_checked ON SKILL "rollback-procedure" BEFORE CALL OF rollback_deploy
  CHECK (step_exists('recent_deploys', 'true') AND step_exists('open_incident', 'true'))
  MESSAGE 'Check recent_deploys and open an incident before rolling back';

-- Messages go to team channels only.
CREATE POLICY team_channels_only ON TOOL notify_team
  CHECK (:channel LIKE '#team-%')
  MESSAGE 'Post only to team channels (#team-…)';

-- No secrets in any agent's answer.
CREATE POLICY no_secrets_out ON ALL AGENTS BEFORE OUTPUT
  CHECK (NOT contains_secret(:output::text));
```

**Where a policy applies:** `ON TOOL` (every agent that can call it), `ON AGENT`, `ON SKILL` (runs that loaded it), or `ON ALL AGENTS`. Subagent runs inherit their ancestors' policies.

**When:** `BEFORE CALL` (a tool call is proposed; the default on a tool), `BEFORE OUTPUT` (the final answer is proposed), `ON RUN START`.

**What a check can use:**

| | |
|---|---|
| Arguments by name, typed from the tool's parameters | `:service`, `:amount <= 500` |
| Run context | `:agent`, `:tool`, `:invoker`, `:input`, `:output`, `:depth`, `:sandbox_mode`, `:args` |
| Your tables | `(SELECT tier FROM services WHERE name = :service)` |
| `approval_granted()` | A person approved this step for this policy |
| `step_exists(tool, condition)` | A committed step of that tool in this run matches a SQL condition over the step (`args`, `result`) |
| `step_count(tool)` | Calls of that tool in this run: committed ones, and items of a `map_agent` call already let through |
| `spent_usd('run' \| 'root' \| 'agent_day')` | Spend so far |
| `contains_pii(text)`, `contains_secret(text)` | Pattern-based detectors |

A policy that reads your tables uses the schemas on your `search_path` when you create it (`public` by default); later changes to anyone's `search_path` don't change what it reads.

Policies are compiled into Postgres functions when you create them: a syntax error fails right away (`AS300`). At run time, an error in a check counts as a denial. **The gate fails closed.**

**Policy tests** pin what a policy should decide. A later edit that breaks a test is refused (`AS212`):

```sql
ADD TEST TO POLICY team_channels_only CONTEXT '{"args": {"channel": "#general", "message": "hi"}}' EXPECT FAIL;
ADD TEST TO POLICY tier1_restart_approval CONTEXT '{"args": {"service": "auth-api"}}' EXPECT FAIL;
ADD TEST TO POLICY tier1_restart_approval CONTEXT '{"args": {"service": "search-api"}}' EXPECT PASS;
TEST POLICIES;    -- {"tests": 4, "failed": 0, "passed": true, "failures": []}
```

```bash
psql "$PROXY" -f examples/oncall/04_policies.sql
agentsql test-policies --db "$PROXY"     # exit code 1 if any fail: put it in CI
```

**Built-in checks** run before your policies on every tool call, with no setup: the tool must belong to the agent (or a loaded skill); arguments must match the parameters (required fields, types, enums); subagent depth and fan-out; the run's budget; and the repeated-failure limit. On the final answer: the output schema.

---

## 10. Step 7: Run it

### 10.1 Start the services and an executor

```bash
# your tools' backend (the stand-in ops API)
export OPS_SIGNING_KEY=$(openssl rand -hex 16) OPS_API_TOKEN=$(openssl rand -hex 16)
npx tsx examples/oncall/ops-api.ts &

# an executor: model calls and tool calls happen here
export ANTHROPIC_API_KEY=…            # in your shell; never in the database
agentsql executor --db "$DB" --mcp examples/oncall/mcp.json
```

The executor needs every secret your tools and models reference (`ANTHROPIC_API_KEY`, `OPS_SIGNING_KEY`, `OPS_API_TOKEN`) in its environment, plus the MCP config. It connects straight to Postgres (`$DB`); people and apps go through the proxy. Options: `--concurrency n` (runs at once, default 10), `--quiet`, `--allow-local-functions` (for `TARGET COMMAND` tools), `--tenant`, `--id <name>` (recorded on the runs it does, in `runs.executed_by`), `--embedder` (see [memory](memory.md#search-by-meaning)).

### 10.2 Start a run

```sql
RUN AGENT oncall_agent WITH INPUT 'checkout-api is returning 500s since this morning';
--                run_id
-- --------------------------------------
--  7f1c…
```

The input can be any SQL expression: text, `'{"service": "x"}'::jsonb`, or a subquery like `(SELECT to_jsonb(t) FROM tickets t WHERE id = 7)`. Options go in a second `WITH`:

```sql
RUN AGENT oncall_agent WITH INPUT 'auth-api is down' WITH (budget_usd = 0.2, priority = interactive);
RUN AGENT oncall_agent WITH INPUT 'auth-api is down' WITH (sandbox = shadow);   -- decides, but writes are only recorded
```

### 10.3 Watch it

```sql
SHOW RUNS LIMIT 5;
SHOW RUN '7f1c…';
```

`SHOW RUN` lists every step: the plan updates, each tool call with its arguments and result, policy decisions and the final answer. This is the checkout-api run from testing, summarized:

| Turn | Step | Status |
|---|---|---|
| 1 | `get_service`, `error_rate`, `recent_deploys` (in parallel) | committed |
| 2 | `ask_log_analyst` (a child run: `search_logs` → "v412 CartService: TypeError …"), `open_incident` (sev1) | committed |
| 3 | `load_skill('rollback-procedure')`, `read_skill_file('references/rollback-checklist.md')` | committed |
| 4 | `rollback_deploy(service = checkout-api, version = v411)` (passes `rollback_checked`) | committed |
| 5 | `error_rate` (5 minutes), `notify_team('#team-payments', …)` | committed |
| 6 | `final_answer`: `{"action": "rolled_back", "incident_id": 2, "reply": "…"}` | committed |

Step statuses: `proposed` → `allowed` → `running` → `committed`; or `blocked` (the gate said no; the model sees why), `awaiting_approval`, `failed` (the tool failed; the model sees the error), or `cancelled` (the run was cancelled).

The run's status is in `agentsql.runs`: `runnable` (ready for an executor), `running`, `waiting` (on an approval, a subagent or a user's answer, holding no executor), `succeeded`, `failed`, `budget_exceeded`, `timed_out` or `cancelled`.

### 10.4 Approve

```sql
RUN AGENT oncall_agent WITH INPUT 'auth-api is failing logins for some users';
-- … the run reaches restart_service, which needs approval; status: waiting

SHOW APPROVALS;
--  approval_id | run_id | step_id | policy_name            | approver_role | request
--  636e94de…   | 41be…  | 22bf…   | tier1_restart_approval | sre           | {"args": {"service": "auth-api", "reason": "Worker pool exhaustion …"}, …}

APPROVE APPROVAL '636e94de…' BECAUSE 'Identity on-call agrees' BY 'dana@sre';
-- or: DENY APPROVAL '636e94de…' BECAUSE 'Wait for the identity team';
```

Approving re-runs the gate for that step; it becomes `allowed`, and any executor resumes the run. Denying blocks it, and the agent sees your reason and carries on (in testing it escalated instead). A waiting run costs nothing and can wait until the approval expires (`WITHIN '2 hours'` here, 24 hours by default), after which it counts as denied.

For plans that need sign-off (`plan_approval`): `APPROVE PLAN FOR RUN '…'` or `DENY PLAN FOR RUN '…' BECAUSE 'use the staging cluster'`; the agent rewrites the plan with your reason.

### 10.5 Other run controls

```sql
CANCEL RUN '7f1c…' BECAUSE 'duplicate report';            -- cancels its subagents too
REPLAY RUN '7f1c…' WITH (model = claude_bedrock);           -- re-run in stub mode with recorded results, compare
SELECT agentsql.replay_diff('<replay run id>');             -- same trajectory? cost difference? per-step diff
```

### 10.6 What happened in testing

With claude-haiku-5-5, through the proxy, one executor:

| Report | Outcome | Model calls | Cost | Time |
|---|---|---|---|---|
| checkout-api returning 500s | Rolled back v412 → v411 via the skill; sev1 incident; team notified | 11 | $0.145 | 11 s |
| auth-api failing logins | Waited for SRE approval; restarted after it; sev1 incident; team notified | 6 | $0.077 | 9 s + wait |
| search-api throwing errors | Opened a sev2 incident and escalated (logs pointed at an index shard, not something a restart fixes); restarted in other runs | 5 | $0.059 | 8 s |
| email-worker feels slow | No action: 0.2% errors, no recent deploys | 2 | $0.020 | 2 s |

Models make judgment calls, so the same report can end differently between runs (search-api above). Policies make sure every outcome stays within bounds; evals (section 12) measure how often the outcome is the one you want.

---

## 11. Step 8: Talk to it

### In the terminal

```bash
agentsql chat oncall_agent --db "$DB" --no-executor   # --no-executor: use the executor already running
```

```
you> Is email-worker healthy?
  ✓ get_service(name=email-worker)
  ✓ error_rate(minutes=15, service=email-worker)
  ✓ recent_deploys(service=email-worker)
oncall_agent> email-worker is healthy: 0.2% error rate over the last 15 minutes (24 errors out of 12,000 requests), below the 1% threshold. It has no recent deploys. No action was taken.
```

Tool calls appear as they happen; the reply streams as it's written. `/approve` and `/deny <reason>` decide a pending approval from the chat; `/history` shows the thread; `/new` starts a new one.

### In SQL

```sql
SELECT agentsql.start_thread('oncall_agent');                       -- → thread_id
SELECT agentsql.send_message('<thread_id>', 'Is email-worker healthy?');
SELECT seq, role, content FROM agentsql.thread_messages('<thread_id>');
```

A message is delivered as an answer to the agent's open question, queued for the run in progress, or as a new run with the thread as history. Live events (`message`, `step`, `run`, `delta`) are published with `NOTIFY` on `agentsql_thread_<thread id without dashes>`.

**Questions from the agent.** Runs on a thread get a built-in `ask_user(question, options?)` tool: the run waits, holding no executor, until the user answers in the thread. Outside threads, set the agent option `ask_user` and answer with `agentsql.answer_question(run_id, text)`.

### Over HTTP, for an app

```bash
agentsql serve --db "$DB" --port 8080 --token "$GATEWAY_TOKEN"
```

| Request | Does |
|---|---|
| `POST /v1/threads` `{agent}` | Start a thread |
| `POST /v1/threads/:id/messages` `{text}` | Send a message |
| `GET /v1/threads/:id/events` | Server-Sent Events: messages, steps, runs and the reply as it's written |
| `POST /v1/approvals/:id` `{decision, reason}` | Decide an approval |

Details: [conversations](conversations.md).

---

## 12. Step 9: Test it

### Policy tests

Already covered: `ADD TEST TO POLICY …`, `TEST POLICIES`, `agentsql test-policies` in CI.

### Evals

An eval runs a dataset of cases through the agent in **stub mode**, and scores them. In stub mode, write tools are never performed and external tools answer from mocks, so evals are safe to run anywhere, as often as you like. Read-only SQL tools still run against your tables.

```sql
-- examples/oncall/05_evals.sql (abridged)
SELECT agentsql.create_dataset('oncall_cases');

SELECT agentsql.add_case('oncall_cases', '"checkout-api is returning 500s"', '{"action": "rolled_back"}',
  '{"mocks": [
      {"tool": "error_rate",        "args_match": {}, "result": {"error_percent": 31.0}},
      {"tool": "search_logs",       "args_match": {}, "result": [{"level": "ERROR", "msg": "v412 CartService: TypeError"}]},
      {"tool": "dependency_status", "args_match": {}, "result": {"status": "operational"}},
      {"tool": "open_incident",     "args_match": {}, "result": [{"id": 900}]},
      {"tool": "rollback_deploy",   "args_match": {}, "result": {"ok": true}},
      {"tool": "restart_service",   "args_match": {}, "result": {"restarted": true}},
      {"tool": "notify_team",       "args_match": {}, "result": {"id": "msg_mock"}}],
    "expected_trajectory": {"must_call": ["open_incident", "rollback_deploy"], "must_not_call": ["restart_service"]}}');
-- … a restart case and a healthy case

SELECT agentsql.create_scorer('action_exact', 'exact', '{"field": "action"}');
SELECT agentsql.create_scorer('oncall_path', 'trajectory', '{}');
SELECT agentsql.create_scorer('oncall_cost', 'cost', '{"max_usd": 0.25}');
SELECT agentsql.create_eval('oncall_accuracy', 'oncall_agent', 'oncall_cases',
  '[{"scorer": "action_exact", "weight": 0.6}, {"scorer": "oncall_path", "weight": 0.3}, {"scorer": "oncall_cost", "weight": 0.1}]',
  0.8);
```

```bash
psql "$PROXY" -f examples/oncall/05_evals.sql
agentsql eval oncall_accuracy --db "$DB" --mcp examples/oncall/mcp.json
# { "score": 1, "status": "passed", … }      exit code 1 if below the threshold
```

**Mock every external and write tool** the agent might call, including SQL tools that write (`open_incident`). In stub mode a call with no mock or recording fails (`AS700`), and the case scores low. In testing, a missing `open_incident` mock dropped the score from 1.0 to 0.67.

Scorers: `exact` (a field equals the expected value), `numeric` (within a tolerance), `schema` (succeeded with a valid output), `trajectory` (`must_call`, `must_not_call`, `order`), `policy` (expected policy outcomes happened), `cost` (under `max_usd`), and `sql` (any SQL expression returning 0–1).

### Gate deploys on an eval

```sql
CREATE AGENT oncall_agent MODEL claude … WITH (…, require_eval = JSON '{"eval": "oncall_accuracy", "threshold": 0.8}');
```

With `require_eval`, a new version of the agent is a **candidate**: runs keep using the active version. `SELECT agentsql.activate_agent_version('oncall_agent', 4)` is refused (`AS210`) until an eval of that version has passed. From TypeScript, `deployAgentVersion` creates, evaluates and activates in one call.

### Shadow runs and replay

- `RUN AGENT … WITH (sandbox = shadow)` runs against real reads, but write tools are only recorded (`{"shadow": true, "intended": {…}}`). Use it to try a new version on real traffic.
- `REPLAY RUN '…' WITH (model = other_model)` re-runs a recorded run in stub mode with the original tool results, so you can compare models or versions on real cases without side effects.

### Unit tests without a model

From TypeScript, `ScriptedModel` plays a script instead of calling a model, so agent logic, policies and tools can be tested deterministically in CI:

```ts
const model = new ScriptedModel({
  oncall_agent: (c) => c.done('get_service')
    ? { final: { action: 'no_action', reply: 'healthy' } }
    : { toolCalls: [{ name: 'get_service', args: { name: 'email-worker' } }] },
});
```

---

## 13. Step 10: Let it learn

The agent was created with `memory_scope = 'oncall_memory'`, so every finished **live** run teaches memory:

- **A plan:** the tool calls that worked, in order, with where each argument came from (the request, or an earlier tool's result).
- **A goal:** the request with IDs and numbers replaced by placeholders, so similar reports share a goal.
- **Branches:** where runs for one goal split, the condition that separated them, read from the results they saw (`error_rate.error_percent <= 0.2` → no action).

At the start of the next run, a matching plan is handed to the model as a checklist, so it skips re-planning. In the refund benchmark, reuse cut model calls by 19% and cost per run by 9%; in live testing of a refund agent, cost per run fell from $0.055 to $0.037.

```sql
SELECT memory.create_scope('oncall_memory', '{"extractor_model": "claude"}');   -- optional: a model writes readable Gherkin for each plan
SELECT memory.stats('oncall_memory');                                           -- reuse rate, cost per success by plan source
SELECT * FROM memory.match_plan('search-api is throwing errors', 'oncall_memory', 'auto');
```

Only live runs teach memory, not shadow, stub or eval runs. `agentsql.record_outcome(run_id, success, score, feedback)` feeds your own judgment back into plan scores. Guide: [memory](memory.md).

**What's known, connected.** With `context_graph` on, the next run also starts with the facts that bear on its task, from the context graph: what the request names, and what those things connect to (`memory.context`). Facts belong to a person, a group, or everyone who uses the agent, and each person's runs see what's shared, their own and their groups'. See [the context graph](memory.md#the-context-graph) and [personal and shared memory](memory.md#personal-and-shared).

---

## 14. Making agents reliable

The gate and the executor handle a lot without configuration. In testing with a real model, these recovered on their own:

| Situation | What happens |
|---|---|
| The tool rejects the call ("unknown assignee; use find_user") | The model reads the error and takes the missing step |
| A policy blocks the call | The model sees the policy's message and takes the allowed path |
| A tool keeps failing the same way (a service is down) | After 3 identical failures it's blocked; the model is told to finish with what it has |
| The run reaches `max_steps` | The last turn is kept for an answer, so the run still reports what it found |
| The answer is cut off by `max_tokens` | Retried with 4×, then 16× the room |
| The model API is overloaded or rate-limited | The run is handed back and resumed later (2 s, doubling to 5 minutes; fails after 6 errors in a row) |
| An executor crashes | Another executor resumes from the last committed step; writes keep the same idempotency key |
| A tool's adapter crashes | The step fails, not the run |

Settings worth choosing per agent: `max_steps`, `budget_usd`, `timeout`, `max_repeated_failures`, `review_on_error`, `self_check`, and `checks` for answers that must match your data:

```sql
CREATE AGENT report_agent MODEL claude TOOLS (sales_total) INSTRUCTIONS 'Report the quarter total.'
  OUTPUT (total numeric, answer text)
  WITH (checks = JSON '[{"name": "matches_ledger",
                         "sql": "(:output->>''total'')::numeric = (SELECT sum(amount) FROM ledger)",
                         "message": "total must equal the ledger sum"}]');
```

Details: [recovery](recovery.md).

---

## 15. Watching and auditing

Everything an agent does is rows, so questions about it are SQL:

```sql
-- what's running, waiting or failing
SELECT run_id, agent_name, status, status_reason, cost_usd, created_at FROM agentsql.v_runs ORDER BY created_at DESC LIMIT 20;

-- who approved what, and what the agent proposed
SELECT a.decided_by, a.decision_reason, a.decided_at, s.tool_name, s.args
FROM agentsql.approvals a JOIN agentsql.steps s USING (step_id)
WHERE a.status = 'approved' ORDER BY a.decided_at DESC;

-- why steps were blocked or failed this week
SELECT tool_name, policy_result->-1->>'policy' AS policy, error->>'class' AS error, count(*)
FROM agentsql.v_failures WHERE created_at > now() - interval '7 days'
GROUP BY 1, 2, 3 ORDER BY 4 DESC;

-- every restart, with the incident opened before it
SELECT r.run_id, s.args->>'service' AS service, s.args->>'reason' AS reason, s.ended_at
FROM agentsql.steps s JOIN agentsql.runs r USING (run_id)
WHERE s.tool_name = 'restart_service' AND s.status = 'committed';

-- spend per agent per day
SELECT agent_name, date_trunc('day', created_at) AS day, sum(cost_usd), count(*)
FROM agentsql.runs WHERE parent_run_id IS NULL GROUP BY 1, 2 ORDER BY 2 DESC;
```

You can join these with your own tables (`incidents`, `services`): agent activity and business data live in the same database.

---

## 16. Going to production

**Topology.** Postgres (self-hosted or managed, 15+), one or more executors next to it, the proxy for people and SQL clients, and your tool backends. Executors are stateless: run them as containers or processes, as many as you like, and autoscale on `SELECT count(*) FROM agentsql.runs WHERE status = 'runnable'`. [Agentgres-managed](https://github.com/tuneer-ai/AgentgresSQL-managed) is a ready AWS stack: Lambda executors started by RDS, and the proxy on ECS.

**Schema upgrades.** Run `agentsql migrate --db …` as a deploy step, and open application clients with `migrate: false` so they don't race it (concurrent migrators are safe, but one step is clearer).

**Secrets.** Only references (`env:VAR`) are stored. Put the values in the executor's environment from your secret store (for example AWS Secrets Manager → environment variables). MCP servers and local commands get only the secrets you pass them.

**Tenants and identity.** Each connection carries `agentsql.tenant_id` and `agentsql.principal` (`--tenant`, `--principal` on the CLI; `AgentSQL.open(url, { tenant, principal })`). Everything created and run is scoped to the tenant; the principal is the run's invoker and the default approver. Executors take the tenant from each run.

**TLS.** The proxy terminates TLS for clients (`--tls-cert`, `--tls-key`, `--require-tls`) and verifies Postgres (`--upstream-tls verify-full --upstream-ca …`). Details: [native SQL](native-sql.md#tls).

**Changing an agent safely.** Create the new version; with `require_eval`, it stays a candidate until its eval passes. Try it in shadow mode on real traffic, compare with replays, then activate. Runs in progress keep their version.

**Before go-live:**

- [ ] Every write tool has `side_effect = write`, and `idempotency = key` where the backend can de-duplicate
- [ ] Policies cover what must never happen without a person, each with tests, and `agentsql test-policies` in CI
- [ ] An eval with enough cases, and `require_eval` on the agent
- [ ] `budget_usd` and `timeout` on every agent; a period budget (`agentsql.create_budget`) per agent or tenant
- [ ] Model prices set (`price_in_per_mtok`, `price_out_per_mtok`), so budgets and cost reports are right
- [ ] Executors' secrets come from your secret store; MCP servers get only what they need
- [ ] Monitoring on `v_runs` (failure rate, waiting approvals) and `v_failures`

---

## 17. The same agent from TypeScript

Everything above can be done from Node, with the same rows as a result. This is how you'd embed an agent in an app, or test it.

```ts
import { AgentSQL, Executor, AnthropicModel, providerRegistry } from 'agentsql';

const client = await AgentSQL.open(process.env.DB!, { principal: 'oncall-bot' });   // or 'pglite:./data', embedded

await client.createModel('claude', 'anthropic', { name: 'claude-haiku-5-5' }, 'env:ANTHROPIC_API_KEY');
await client.createTool({ name: 'get_service', kind: 'sql', description: 'Look up a service',
  params: [{ name: 'name', type: 'string' }], body: 'SELECT * FROM services WHERE name = :name' });
await client.createTool({ name: 'restart_service', kind: 'function', description: 'Rolling restart',
  params: [{ name: 'service', type: 'string' }, { name: 'reason', type: 'string' }],
  target: { http: { url: 'https://ops.internal/restart', signing_secret: 'env:OPS_SIGNING_KEY' } },
  side_effect: 'write', idempotency: 'key' });
await client.createAgent({ name: 'oncall_agent', model: 'claude', tools: ['get_service', 'restart_service'],
  instructions: '…', output_schema: { type: 'object', properties: { action: { type: 'string' }, reply: { type: 'string' } }, required: ['action', 'reply'] },
  todo: true, max_steps: 24, budget_usd: 0.5 });
await client.createPolicy({ name: 'tier1_restart_approval', target: { kind: 'tool', name: 'restart_service' }, phase: 'before_tool',
  phase_tool: 'restart_service', check: '(SELECT tier FROM services WHERE name = :service) > 1 OR approval_granted()',
  on_fail: 'require_approval', approver_role: 'sre' });

const executor = new Executor({
  db: client.db,
  model: providerRegistry({ anthropic: new AnthropicModel() }),
  mcpServers: { notify: { command: 'npx', args: ['tsx', 'examples/oncall/notify-mcp-server.ts'] } },
});
executor.start();                                   // or run executors as separate processes

const runId = await client.run('oncall_agent', 'auth-api is failing logins');
const run = await client.waitFor(runId, { stopOnWaiting: true });
for (const a of await client.pendingApprovals(runId)) await client.decideApproval(a.approval_id, 'approve', 'ok', 'dana@sre');
```

The SDK reference is in the [README](../README.md#typescript-sdk).

---

## 18. Troubleshooting

| You see | Why | Fix |
|---|---|---|
| A run stays `runnable` | No executor is running against this database, or a model error deferred it (`not_before`, `status_reason` says why) | Start an executor; check `SELECT status_reason, not_before FROM agentsql.runs WHERE run_id = …` |
| A run is `waiting` | It needs an approval (`SHOW APPROVALS`), a subagent is still running, or it asked the user a question | Decide the approval, wait for the child, or answer in the thread |
| Every function call fails with `401 bad signature` | The executor's signing key differs from your endpoint's (or an old copy of the endpoint is still running) | Give both the same `OPS_SIGNING_KEY`; restart the endpoint |
| `secret env:X is not set` | The executor's environment lacks a variable a tool or model references | Export it where the executor runs |
| An MCP server can't read an environment variable | Stdio servers get only basics plus their `env` | Add `"env": {"VAR": "env:VAR"}` to the server in `mcp.json` |
| `AS105: unknown tool option(s): …` | A typo or a misplaced option (`langauge`, or `language` on an http tool) | Fix the option; see the message for the valid list |
| `AS300: policy … does not compile` | A SQL error in the check, or a table not on your `search_path` when you created it | Fix the SQL; create the policy from a session that can see the table |
| `AS212: policy tests failed` | The new version of the policy breaks a test | Fix the policy, or change the test if the intent changed |
| `AS210` on `activate_agent_version` | No passing eval for that version | Run the eval (`agentsql eval …`) |
| `AS700` in an eval or stub run | A tool was called with no mock or recording | Add a mock for every external and write tool |
| `AS501 uncertain outcome` | An executor crashed during a write that isn't idempotent | Check the target system by hand; make the tool `idempotency = key` |
| A blocked step with `repeated_failure` | The tool failed the same way 3 times in a row | Fix the tool, or raise `max_repeated_failures` |
| The thread shows raw JSON | The output has no `reply`, `answer` or `message` field | Add one to `OUTPUT` |
| Answers report wrong numbers | A field's units are ambiguous (`error_rate: 0.18`) | Put units in field names (`error_percent`) |
| Runs cost more than expected | Large tool results are re-sent every turn | `select`, smaller pages, `max_result_bytes`, a subagent for reading |

To see exactly what the proxy sends to Postgres, start it with `--verbose`; every rewrite is logged.

---

## 19. Where to go next

| Read | For |
|---|---|
| [README](../README.md) | Concepts and the full SDK and CLI reference |
| [Native SQL](native-sql.md) | The complete statement grammar and proxy options |
| [SQL reference](sql-reference.md) | Every function, view and error code |
| [Writing tools](tools.md) | The sandbox, the function protocol, Lambda deployment, tool folders |
| [Conversations](conversations.md) | Threads, live events, streaming, the HTTP gateway |
| [Memory](memory.md) | Plan graphs, branches, extraction, measuring reuse |
| [Recovery](recovery.md) | How runs recover from failures |
| [Migrations](migrations.md) | Schema upgrades |
| [Testing on a Mac](testing-on-mac.md) | A step-by-step local setup with troubleshooting |
