# Agentgres Studio

A web console for building and running agents. It covers every Agentgres primitive: models, tools, agents, skills, policies, approvals, runs, memory, evals, conversations and usage.

Every form shows the Agentgres statement it stands for, so anything you click together you can also put in a migration or run from `psql`. A SQL console is included for everything else.

The studio is a thin layer over the database. It shows only what the tables hold, and every action is a statement or client call that you could run yourself.

## Contents

- [Start it](#start-it)
- [Options](#options)
- [A first session](#a-first-session)
- [Pages](#pages)
- [Moving agents between databases](#moving-agents-between-databases)
- [Security](#security)
- [HTTP API](#http-api)
- [Developing the studio](#developing-the-studio)

## Start it

```bash
npm install
npm run build            # compiles the library and builds the studio into dist/studio

export ANTHROPIC_API_KEY=…   # in your shell, for the executor; never typed into the studio
npx agentsql studio --db postgres://localhost/agents --executor
```

It prints a link with the access token in it:

```
AgentSQL Studio on http://127.0.0.1:7700/?token=3f9c…
  executor: running in this process; SQL console: plain SQL (pass --proxy for native statements)
```

Open the link. The browser keeps the token, so later visits to `http://127.0.0.1:7700/` sign straight in.

To let the SQL console run Agentgres statements such as `CREATE AGENT`, `CREATE TOOL` and `RUN AGENT`, start [agentsql-proxy](native-sql.md#running-it) and pass a connection through it:

```bash
agentsql-proxy --listen 127.0.0.1:6432 &
npx agentsql studio --db postgres://localhost/agents \
  --proxy postgres://localhost:6432/agents --executor --mcp mcp.json
```

## Options

| Flag | Default | What it does |
|---|---|---|
| `--db <spec>` | `AGENTSQL_DB`, else `pglite` | The database: a Postgres URL, `pglite` or `pglite:<dir>`. |
| `--tenant <t>`, `--principal <p>` | `default`, the database user | Which tenant the studio manages, and who it acts as. |
| `--port <n>` | `7700` | The port to listen on. |
| `--host <addr>` | `127.0.0.1` | The address to bind to. Keep the default unless you put the studio behind a proxy with TLS. |
| `--token <t>` | random | The access token. `AGENTSQL_STUDIO_TOKEN` also sets it. |
| `--executor` | off | Run an executor inside the studio process. Runs started from the studio then make progress. Without it, run `agentsql executor` separately. Evals run from the Evals page either way: without `--executor`, the studio starts one for the eval. |
| `--mcp <file>` | none | MCP servers for that executor, in the same format as `agentsql executor --mcp`. |
| `--proxy <url>` | none | A connection through agentsql-proxy, used only by the SQL console. |
| `--verbose` | off | Show the in-process executor's log. |

Model keys stay on the machine that runs the executor. A model stores a reference such as `env:ANTHROPIC_API_KEY`, never the key itself.

## A first session

1. **Add a model.** Open Settings → Add model. Choose a provider and the provider's model id; the key is the name of an environment variable. The preview shows the `CREATE MODEL` statement.
2. **Start from a template.** Go to Templates → Refund agent → Import. This creates sample tables, two agents, four tools, a skill, four policies and their tests. Run the setup SQL when asked.
   - The refund template's MCP tool needs the payments server in the executor's MCP config: `{"payments": {"command": "npx", "args": ["tsx", "examples/payments-mcp-server.ts"]}}`.
3. **Chat.** On the home page ("Ask anything"), choose `refund_agent` and ask, for example, *"Please refund order A-1042, the item arrived broken."*
   - Replies stream in as they are written.
   - Each answer has a steps toggle that shows the plan, the tool calls, the subagent run and the policy decisions.
4. **Approve.** Ask for a refund over $500. The `refund_cap` policy pauses the run, and an approval card appears in the chat and in the Inbox. Approve it, and the run continues.
5. **Look at the run.** Click the run link under an answer. You see every turn with its arguments, results, latency, policy decisions and cost. From there you can replay the run in stub mode, optionally with another model, and compare the two.
6. **Watch memory.** Open Memory → `refund_memory`. Each successful live run leaves a plan. *Try a request* shows what the next run would be handed from memory.
7. **Add an eval.** Open Evals.
   - Create a dataset with a few cases. Each case has an input, the expected answer, mocks for the write tools, and the tools the agent must or must not call.
   - Create a scorer, then an eval that ties them to the agent.
   - Click Run eval. Cases run in stub mode, so nothing is written and no MCP tool is called.

## Pages

| Page | What you do there |
|---|---|
| **General agent** (home) | Ask an agent anything. Next to the agent picker, the **model picker** lists your registered models: choose one to run the conversation on it instead of the agent's own model. The **+** menu runs the request in shadow mode instead: reads are real, writes are recorded but not performed. Below the box you see the model, tools, skills and memory scope. |
| **Chat** | A thread with one agent. Live streaming, steps per answer, approval cards, questions the agent asks (with its suggested answers as buttons), and a box for follow-ups. Messages sent while the agent works are queued for it. The model picker in the reply box changes the model for the conversation's next answers. Under each answer: cards for the files the run wrote (click one to open it in a panel beside the conversation, with preview, copy and download), and buttons to copy the answer, mark it good or bad (recorded as the run's outcome), ask again, and open the run. |
| **Connections** | Outside services Pingu can work with ([connections.md](connections.md)): a catalog of hosted MCP servers (Notion, GitHub, Linear, Jira & Confluence, Stripe, Supabase, Sentry, …) and custom MCP URLs. **Connect** signs in with OAuth in a small window, or takes an API token; the service's tools are added for every agent, or the ones you pick. Shows each connection's tools (reads or changes things) and how much it's used; **Refresh tools**, **Disconnect**. |
| **Apps** | Surfaces (screens over actions) and the entities under them ([apps.md](apps.md)). A surface's page shows it working, as you: its data, tables, forms and buttons, each a call that passes the gate. Pin a version so agents' new versions wait as drafts, switch to a draft or an older version, and see the spec. Surfaces an agent makes in a chat also show in that conversation. Screens update live as their data changes; **Open full screen** (`#/app/<name>`) shows just the app, laid out for a phone. Needs an executor (`--executor`) or another one running. |
| **Inbox** | Everything waiting on a person: approvals (approve or deny, with a reason the agent sees), open questions, recent failures, and past decisions. |
| **Feed** | Every run, posted as it finishes, newest first, with new posts collected behind a "Show N new posts" button. Each post shows the answer, what the agent used, any blocked actions, approvals and learned-plan reuse, and the cost. 👍/👎 records the outcome (it scores the learned plans the run used), a reply records a note, and replay reruns it with recorded tool results. Filter by agent or to runs that need a look. |
| **Workspace Agents** | Every agent with its model, tools, runs, success rate and cost, and Export for several agents at once. An agent's page has its instructions, answer schema, limits, policies, versions (switch the active one), runs and SQL, plus Run, Chat, Edit and Export. |
| **New agent / Edit** | Name, model, instructions, tools grouped by kind, skills, the answer fields, behaviour (plan first, self-review, to-do list, plan sign-off), limits, budget and memory scope. The SQL preview updates as you type. Saving an existing agent makes a new version. |
| **Tools & integrations** | Every tool by kind. New tool has a form per kind: SQL query, sandboxed code, your function (HTTP, Lambda or local command), HTTP API, MCP tool, and another agent. It also sets what the tool changes (read or write), the idempotency key, timeout, retries and result size cap. |
| **Templates** | Bundles shipped with the studio (refund agent, on-call agent, Pingu) to import with one of your models, and **Import an agent** for your own files. A template marked **New version** is installed in an older version: see below. |
| **Skills** | Import a skill from a SKILL.md folder (zip or paste), read its files, attach it to agents, publish or retire it. |
| **Runs** | Every run, filtered by agent, status, mode or text. A run page has the turn-by-turn timeline, subagent runs, approvals, input and output, plus Cancel, Replay and Feedback. Feedback records the outcome, which memory uses to score plans. |
| **Memory** | Scope settings (the extractor model that writes readable plan wording, facts, how fast old evidence fades), and a button to write wording for plans that only have the template's. Per scope: runs that used memory, reuse rate over time, cost per successful run, plans (open one to see its steps, where each argument came from and the runs it learned from; retire it, make it active, or draft a skill from it), branches per goal, a lookup playground, facts, extraction jobs and the lookup log. |
| **Context graph** | What your agents know and made, connected: the things they learned about and how those relate, the files they made, the runs and conversations each came from. Starts from the most connected things, recent facts and recent files; dashed lines were noticed in the work, not confirmed; your own and your groups' items are labelled, with Share. **Show activity** draws how a run worked (steps, tools, decisions); **Why** lists the decisions behind a step, file, fact or run and what informed each. From a run, **Show in graph** opens it here. |
| **Evals** | Datasets and cases, scorers (exact, numeric, schema, trajectory, policy, cost, any SQL expression), eval definitions, and runs with per-scorer and per-case results. Each case links to its run. |
| **Policies** | Every policy with what it applies to, when it is checked, what happens if it fails, how many tests it has and how often it ran in the last week. The builder covers all three phases (run start, before a tool call, before the answer) and all three outcomes (deny, require approval, warn). You can add tests and run them per policy or all at once. |
| **Rules** | What agents can prove in a memory scope: predicates, rules and their tests, tools whose results become facts, and what needs a look. Ask for a proof and see what it rests on. Rules an agent suggested wait here, with how they would have done on past facts, for you to approve or turn down. |
| **SQL console** | Any SQL against the database, or Agentgres statements through the proxy. ⌘/Ctrl + Enter runs the query, or only the selection if there is one. Includes examples. |
| **Usage** | Spend, runs, model calls and tokens per day, per agent, and by how runs started (from a remembered plan or from scratch). |
| **Settings** | Connection details, whether an executor and Agentgres statements are available, models (add, or delete if no agent uses one), and sign out. |

Press **⌘K** (Ctrl+K) anywhere to jump to an agent, tool, skill, policy, run or page.

Text from agents and people is rendered as Markdown: answers in chat and the feed, run output, thoughts, questions, replies, agent instructions and skill files (with a Source view). Code is highlighted wherever it appears: code blocks in answers, SQL, JSON, Python, JavaScript and other files in tool arguments and results (by file name, field or content), learned plans (Gherkin), and the code inputs in the SQL console and the tool, policy, eval and model forms.

### Charts, diagrams and whiteboards in answers

An answer can draw what it explains. Four fenced blocks are rendered in place, in the chat, the feed and Markdown files; Pingu's instructions tell it when to use them (only with real numbers, and a file when one is asked for):

| Block | What it shows | Spec |
|---|---|---|
| ` ```chart ` | Bar, stacked, horizontal bar, line, area, scatter, pie or donut, with a hover tooltip, a legend that hides series, a table view and CSV/SVG download | JSON: `{"type", "title", "labels": [...], "series": {"name": [numbers]}, "unit"}`, or `"data": [rows]` with `"x"` and `"y"` |
| ` ```dashboard ` | Headline cards, a grid of charts and tables | JSON: `{"title", "cards": [{"label", "value", "note"}], "charts": [...], "tables": [{"title", "rows"}]}` |
| ` ```mermaid ` | Architectures (`architecture-beta`, flowcharts with subgraphs), flows, sequences, data models, timelines; SVG download, the source, and **Whiteboard** to open it as editable shapes | Mermaid |
| ` ```whiteboard ` | An editable Excalidraw board: drag, draw, add notes, full screen, PNG/SVG export. **Save** attaches it to the conversation as `uploads/<name>.excalidraw`, so the agent reads your edits next turn; `.excalidraw` files open as boards in the file panel | JSON: `{"title", "columns": {"Column": ["note", ...]}}`, `{"mermaid": "..."}` or `{"elements": [Excalidraw elements]}`; or plain Mermaid |

```chart
{"type": "line", "title": "p95 latency", "unit": " ms", "data": [{"day": "Mon", "api": 120, "db": 40}, {"day": "Tue", "api": 135, "db": 42}], "x": "day"}
```

- Charts use one value axis (never two scales), up to eight series in a fixed, colour-blind-checked palette stepped separately for light and dark; a pie or donut with more than eight slices folds the smallest into Other. Text is never coloured by series: each series' identity is its swatch.
- While an answer streams, a block waits ("Drawing…") until it is complete. A finished block that can't be drawn says why and shows its source.
- **Checked before you see it.** The executor reads every block the way the chat will (Mermaid diagrams with Mermaid's own parser) before it accepts an answer: one that can't be drawn goes back to the agent with the error, the line and a hint (agent option `check_visuals`). A `;` inside a sequence-diagram message, which Mermaid reads as the end of a statement, is repaired rather than rejected.
- **Numbers from code, not retyped.** A chart or dashboard block may point to a spec file the run wrote: `{"src": "work/dashboard.json"}` (made by `filekit.save_dashboard` or `save_chart` with a `.json` path). The chat draws the file; other keys in the block (a title) override its own.
- Nothing runs from a block: charts and dashboards are drawn by Studio, Mermaid runs in strict mode (no scripts or HTML labels), and Excalidraw and Mermaid are loaded only when a block needs them. Excalidraw's fonts ship with Studio, so whiteboards work offline and in the desktop app (Chinese, Japanese and Korean text falls back to system fonts).
- The file-making route stays: `filekit.save_chart`, `save_dashboard`, `save_diagram` and `save_board` in `run_python` make files to download or share.

## Moving agents between databases

Export an agent from one Agentgres database and import it into another, such as from development to production. An export takes everything the agent needs:
- the agents it calls (subagents);
- every tool it or its skills use;
- its skills with their files;
- the policies that apply, with their tests;
- the models it names, by reference (`env:VAR`, never a key);
- its memory scope's settings.

It doesn't take your data tables or past runs. The target needs its own tables for the agent's SQL tools.

**Export.** Click **Export** on an agent's page, or on Workspace Agents to pick several. Choose a format, look at the preview, and click Download.

| Format | What it is | How to import it |
|---|---|---|
| **SQL** (`.sql`) | Plain Postgres: calls to the Agentgres functions | Import an agent here, `agentsql import file.sql --db …`, `psql -v ON_ERROR_STOP=1 -o /dev/null -f file.sql`, or paste it in the SQL console |
| **Agentgres** (`.agentsql.sql`) | A statement for every object: `CREATE MODEL IF NOT EXISTS`, `CREATE MEMORY SCOPE IF NOT EXISTS`, `CREATE SKILL`, `CREATE TOOL`, `CREATE AGENT`, `CREATE POLICY` (the template's setup SQL, and policy tests added only if missing, stay plain SQL). Easiest to read, review and keep in git | Through agentsql-proxy: Import an agent here when the studio runs with `--proxy`, or `agentsql import file.agentsql.sql --db … --proxy …` |
| **Bundle** (`.zip`) | `agentsql.json` plus each skill as a SKILL.md folder | Import an agent here, or `agentsql import agentsql.json --db …` |

From the command line: `agentsql export refund_agent --db … [--format sql|agentsql|json] --out refund_agent.sql`.

**Import.** Click **Import an agent** in the sidebar (or on Templates) and choose the file. A SQL script is shown before it runs. It runs as one transaction, so if anything fails, nothing changes.
- Importing again is safe. Tools, agents, policies and skills get a new version, and running agents keep the version they started with.
- **New versions.** Each import records the template's fingerprint (a hash of what it defines) and release date in `agentsql.bundle_installs`. When the Studio you run ships a newer version of a template you've installed (Pingu's, after an upgrade), every page shows **A new version of Pingu is available**, with **Update** (imports it again on the model the agent uses now; conversations, files and memory stay) and **Later** (hidden until the next version). Pingu installed before versions were recorded counts as older.
- Models and memory scopes that already exist on the target are kept, so the target can point a model at its own key.
- Policy tests are added only if they're missing.
- A bundle's setup SQL is skipped if its tables are already there.

When you import a template or bundle, choose one of your registered models: every agent in it runs on that model, and none of the bundle's own models are created. (With no models registered yet, the bundle's models are created as before.) New chats start on the model you picked last.

**Templates** are bundles shipped in `studio/public/templates/`: the refund agent, the on-call agent, and Pingu, a general-purpose agent with files, Python, the web and memory (see the README). Add your own bundle JSON file there and it is listed on the next page load.

From code, `exportBundle(client, ['refund_agent'], { name })`, `bundleToSql(bundle, { format })` and `importBundle(client, bundle, { overwrite, runSetup })` do the same.

## Security

- **One team, one token.** Anyone with the token can do anything the studio's database role can do, including running SQL in the console. Give the studio a role scoped to the tenant it should manage.
- **Local by default.** The studio binds to `127.0.0.1`. To share it, put it behind a reverse proxy that terminates TLS and, ideally, adds your single sign-on in front of the token.
- **No secrets in the database.** Models, HTTP tools and functions store references such as `env:NAME`. The values live in the environment of the process that runs the executor.
- **The SQL console is a real console.** It runs whatever it is given with the studio's role.
- **Model output can't run in the page.** Markdown is rendered without raw HTML, and links open in a new tab; `javascript:` links are dropped.

## HTTP API

The page uses a small JSON API. It is also usable from scripts. Send the token as `Authorization: Bearer <token>`.

| Endpoint | What it does |
|---|---|
| `GET /api/info` | Tenant, principal, schema version, and whether an executor and Agentgres statements are available. |
| `GET /api/q/<name>?…` | A named read, for example `agents`, `runs?agent=refund_agent`, `run?id=…`, `approvals`, `memory_plans?scope=…` or `eval_results?id=…`. The full list is `QUERIES` in [src/studio.ts](../src/studio.ts). |
| `POST /api/a/<name>` | A named action with a JSON body, for example `create_agent`, `run_agent`, `decide_approval`, `send_message`, `create_policy`, `run_eval`, `export_bundle`, `export_sql`, `import_bundle` or `import_sql`. Surfaces: `surface_data {name, sources?}` and `surface_call {name, action, args}` run a surface's actions as the studio's principal; `create_surface`, `pin_surface`, `unpin_surface`, `accept_surface`. `GET /api/live?surface=<name>` is a server-sent event stream of which of a surface's sources changed (live screens). The full list is `ACTIONS` in the same file. |
| `POST /api/sql` | `{"sql": "…"}` returns `{"rows": [...], "ms": 3, "native": true}`. |
| `/v1/*` | The [conversation gateway](conversations.md): threads, live server-sent events, answers and approvals. |

Errors come back as `{"error": "…", "code": "AS105"}`. The status is 400 for a bad request, bad SQL or a rule the database enforces; 401 without the token; 404 for something that doesn't exist; 409 for a conflict such as deleting a model that is in use.

Embedding the studio in another Node process:

```ts
import { AgentSQL, Executor, createStudio } from 'agentsql';

const client = await AgentSQL.open(process.env.DATABASE_URL!);
const executor = new Executor({ db: client.db, model: myProviders });
executor.start();
createStudio({ client, executor, token: process.env.STUDIO_TOKEN }).listen(7700, '127.0.0.1');
```

## Developing the studio

The studio is React and Vite in [studio/](../studio). It imports the SQL preview generator from [src/native-sql.ts](../src/native-sql.ts), so previews and the database stay in step. A test translates every preview through the proxy and compares the stored rows ([test/native-sql-gen.test.ts](../test/native-sql-gen.test.ts)).

```bash
npx agentsql studio --db … --executor --token dev &   # the API on :7700
npm run dev:studio                                     # Vite on :5173, proxying /api and /v1 to :7700
```

Open `http://localhost:5173/?token=dev`. `STUDIO_API=http://host:port` points the dev server at another API.

`npm run typecheck` checks the library and the studio. `npm run build:studio` builds the studio into `dist/studio`, which `agentsql studio` serves. The API is tested in [test/studio.test.ts](../test/studio.test.ts).
