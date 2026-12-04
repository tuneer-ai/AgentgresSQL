# Cookbook

Recipes for the things people do with Agentgres. Each one says what it's for, gives the SQL (and the Studio steps where there are some), and explains what happens. Examples use the native statements; through [agentsql-proxy](any-sql-client.md) they work in any Postgres client, and each is also a plain SQL function.

## Give agents abilities

| Recipe | For when you want to… |
|---|---|
| [Query and update your tables](query-your-data.md) | let an agent look things up and change a few things, safely |
| [Call an HTTP API](call-an-api.md) | use a REST API, with secrets kept out of the database |
| [Call your own code](call-your-own-code.md) | wrap internal systems with your own endpoint or a Lambda function |
| [Calculate with Python](run-python.md) | get reliable numbers and data analysis in a sandbox |
| [Connect your apps](connect-your-apps.md) | use Notion, GitHub, Linear, Jira, Stripe and more, signed in once |
| [Use an MCP server you run](use-an-mcp-server.md) | register tools from a local or internal MCP server |
| [Hand work to a specialist](delegate-to-a-specialist.md) | have one agent ask another |
| [Teach a procedure](teach-a-procedure.md) | give an agent your team's method, loaded only when needed |
| [Work with files](work-with-files.md) | summarize PDFs, clean spreadsheets, make decks, read screenshots |

## Make agents dependable

| Recipe | For when you want to… |
|---|---|
| [Get answers in a fixed shape](structured-answers.md) | get data a program can act on, checked against your data |
| [Plan and check its work](plan-and-check.md) | have it think first, keep a to-do list and review itself |
| [Require a person's approval](require-approval.md) | make risky actions wait for someone |
| [Stop the wrong thing](block-unsafe-actions.md) | enforce order, limits and no personal data, with tests |
| [Limit what agents spend](limit-cost.md) | cap cost per run and per day, week or month |
| [Control who can use what](control-access.md) | decide who may run agents, use tools and approve |
| [Recover from failures](recover-from-failures.md) | know what happens when tools, models or workers fail |

## Talk to agents

| Recipe | For when you want to… |
|---|---|
| [Chat in Studio, the terminal, SQL or your app](chat.md) | have conversations, with streaming and questions |
| [Use any SQL client](any-sql-client.md) | work from psql, a BI tool, JDBC or dbt |
| [Embed in a Node app](embed-in-typescript.md) | run agents inside your TypeScript application |

## Make agents better

| Recipe | For when you want to… |
|---|---|
| [Let agents learn](learn-from-runs.md) | make the second similar request faster and cheaper |
| [Remember people and facts](remember-facts.md) | keep knowledge across conversations, personal or shared |
| [Test before you ship](evaluate.md) | score a new version on test cases, and block bad ones |
| [Try changes safely](shadow-and-replay.md) | see what a change would do on real requests, without side effects |

## Build apps

| Recipe | For when you want to… |
|---|---|
| [Build an app over your data](build-an-app.md) | make records, operations and screens, with per-person access |
| [Automate](automate.md) | act when a row changes, now or later, and call outside APIs |
| [Let Pingu build it](let-pingu-build-an-app.md) | describe the app and have it made |

## Run it

| Recipe | For when you want to… |
|---|---|
| [Watch and audit](watch-and-audit.md) | see what's running, what failed, who approved what, and the cost |
| [Move agents between databases](move-agents.md) | go from development to production, or keep agents in git |
