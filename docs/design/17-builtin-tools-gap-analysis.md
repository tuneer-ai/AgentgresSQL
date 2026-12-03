# Built-in tools and skills: gap analysis

*Nov 23, 2026. Compares what an Agentgres agent can use out of the box with the tool set of a general-purpose assistant (Claude in claude.ai, Nov 2026). Based on the code at `ec6c66f`.*

## How to read this

The reference list mixes three layers. They don't map onto Agentgres the same way:

1. **Tools the agent calls itself** (shell, files, web, memory, subagents, questions). Comparable.
2. **The host app's display surfaces** (artifacts, widgets, charts, file cards, the task-list panel). In Agentgres these belong to whoever builds the app on top, or to Agentgres Studio. Mostly not applicable.
3. **Skills** (packaged instructions). Comparable. Agentgres supports the same Agent Skills format.

Status key:
- **Have**: built in and works without setup.
- **Partial**: part of it is built in.
- **Bring your own**: no built-in, but a tool you register (SQL, HTTP, MCP, code, Lambda/HTTP function, another agent) can provide it.
- **Missing**: no reasonable way today.
- **N/A**: belongs to the host app, not the runtime.

## What Agentgres ships today

**Built-in tools (4):**
- `ask_user`: a question with optional suggested answers. The run waits without using compute.
- `update_plan`: a to-do list.
- `load_skill` and `read_skill_file`: offered only when an agent has skills.

**Tools you can register:** SQL queries, HTTP APIs, MCP servers, code (JavaScript, or Python with the standard library only, no network or packages), your own functions (AWS Lambda, an HTTP endpoint, or a local process in development), and other agents (subagents).

**Things that happen without a tool call:**
- recall of learned plans
- plan-first and self-checks
- condensing long context
- live streaming of replies
- conversations
- approvals

**Skills bundled with the product:** none. The two in `examples/` (refund procedure, rollback procedure) are demos.

## Gap table

| Reference capability | Agentgres status | What exists / what's missing | Priority |
|---|---|---|---|
| **Shell with Python, Node, data/document tools, package installs** | Partial | Code tools run JavaScript or Python in a locked sandbox: standard library only, no packages, no network, no shell, nothing kept between calls. Missing: data libraries (pandas, numpy, openpyxl, pypdf), a file workspace that lasts through the run, and an optional heavier sandbox (container or microVM) for real shell work. | **High** |
| **Read / write / edit files** (incl. images, PDFs) | Missing | No file store for a run. Agents can't take in an uploaded file, read a PDF or image, or edit a document. Needs a per-run file workspace and readers for PDF, image and Office files. | **High** |
| **Send files to the user** | Missing | A run ends in text or JSON. There's no way to attach a built file (report, CSV, chart) to the run or the conversation. | Medium |
| **Web search / web fetch** | Bring your own | Possible as an HTTP or MCP tool, but nothing built in. A built-in `web_fetch` / `web_search` would fit the product well: domain allowlists and fetch budgets become ordinary rules checked before each call. | Medium–High |
| **Image search** | N/A / bring your own | Low value for back-office agents. | Low |
| **Search past conversations** | Partial | Conversations are stored and queryable in SQL, but agents have no built-in tool to search them. You'd write a SQL tool yourself. A built-in limited to what the invoker may see is small to add. | Medium |
| **Memory: read, write, edit** | Partial, and a different model | Plans are learned and recalled **automatically**. Facts are extracted and stored, but **agents never see them**: they aren't put into prompts and there's no tool to look them up. Agents also can't save something deliberately ("remember that this customer prefers email"). Needs `recall` and `remember` built-ins, with the same personal-data and secrets checks that stored facts already go through. | **High** |
| **Artifacts / typed documents / dashboards** | N/A | The host app's job. Agentgres checks outputs against a schema. Studio shows runs, not deliverables. | Low |
| **Inline charts, diagrams, widgets** | N/A | Host app's job. | Low |
| **Connected apps (e.g. Google Drive)** | Bring your own | Any MCP server can be registered, but there's no catalog of ready connectors and no way to act **as the user** with their own sign-in (per-user OAuth). Every connector runs with one shared credential. Same root cause as the identity gap in the differentiation doc. | **High** (enterprise) |
| **Browser control** | Bring your own | Possible with a browser MCP server (e.g. Playwright). No built-in. | Low–Medium |
| **Computer use** | Missing | Out of scope for a back-office runtime. | Low |
| **Finding tools and connectors on demand** | Missing | Every tool an agent has is sent to the model on every turn. With dozens of MCP tools that bloats prompts and confuses the model. Needs a built-in tool search so the agent loads tool definitions only when needed. Skills already work this way. | Medium |
| **Subagents** | **Have, stronger** | Agents call other agents as tools, with depth limits, rules inherited down the chain, and spending limits shared across the whole tree. Missing: running agents in parallel on separate copies of the work. Subagents run in parallel but share nothing beyond their inputs. | — |
| **Task list** | **Have, stronger** | `update_plan`, plan-first, and optional sign-off by a person before the agent acts. | — |
| **Scheduled and recurring tasks** | Partial | Deadlines and timed waits exist. Recurring or scheduled runs ("every weekday at 8:00, run the reconciliation agent") don't. A `CREATE SCHEDULE` statement is a natural fit for the SQL surface. It must work on embedded Postgres too, so it can't depend on the pg_cron extension. | **High** |
| **Ask the user; send messages while working** | Partial | `ask_user` with suggested answers is built in and waits without using compute. Missing: a non-blocking progress message ("found 3 duplicates, now checking refunds"). Only the final reply streams. | Low–Medium |
| **Skills: Excel, PowerPoint, Word, PDF** | Missing | The skills format is supported, but no skills ship. They also couldn't run today: the Python sandbox lacks the libraries and there's no file workspace (rows 1–3). | Medium (after files + packages) |
| **Skills: data visualization, frontend design, video** | Missing | Mostly host-app concerns. Data visualization matters for analytics agents once files exist. | Low–Medium |
| **Skill: deep research** | Missing | Could ship as a skill once web search and fetch exist, using subagents for parallel searches. | Medium |
| **Skill: skill creation** | Partial, **ahead in one way** | Skills can be drafted from learned plans (memory → skill). That's something the reference list doesn't do. There's no guided skill-writing skill for authors. | Low |
| **Skills: plugin authoring, Google Workspace editing** | Missing | Depends on connectors with per-user sign-in. | Low |

## What Agentgres has that the reference list doesn't

None of these show up as tools in the reference list, because a chat assistant isn't held to them:
- a decision before every tool call
- approvals
- spending limits
- crash recovery without repeated actions
- learned plans with branch conditions
- replay and comparison of past runs
- test modes
- tests that gate new agent versions

Every gap below should be closed **as a declared tool**, so it goes through those same checks. A built-in that skips them would weaken the main differentiator.

## Recommended order

1. **Memory tools for agents** (`recall`, `remember`). Facts are already extracted but never used, so this finishes the memory story with little new machinery.
2. **Scheduled runs** (`CREATE SCHEDULE`). Most back-office agents run on a timer, not on a chat message.
3. **Web fetch and search built-ins** with domain allowlists as rules. They show the gate on the most common risky tool.
4. **A file workspace for each run, plus file outputs.** Takes in PDFs, images and spreadsheets, and returns reports. Unblocks rows 1–3 and the document skills.
5. **A Python sandbox with data libraries** (pandas, numpy, openpyxl, pypdf, matplotlib), still without network access. Then ship starter skills: data analysis, spreadsheet, PDF.
6. **A connector catalog with per-user sign-in.** This is the same work as passing the user's identity to the data the agent touches.
7. **Tool search** for agents with large tool sets.
8. **Non-blocking progress messages.**

Leave out: image search, widgets, artifacts, charts, computer use. Those belong to the app built on Agentgres, not to the runtime.
