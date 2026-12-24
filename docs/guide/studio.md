# Using Studio

Studio is the web app for Agentgres: build agents, talk to them, approve what they want to do, and see what happened. Every form shows the SQL it runs, so anything you do here you can also script.

```bash
agentsql studio --db "$DB" --executor          # add --proxy <url> for Agentgres statements in the SQL console
```

Open the link it prints (it carries the access token; the browser remembers it).

## Everyday pages

![A conversation with its steps opened](images/studio-chat-refund.png)


| Page | Use it to |
|---|---|
| **Pingu** (home) | Ask anything. Pick the agent and the model for the conversation, attach files with **+**, or run the request in shadow mode (reads are real, writes are only recorded) |
| **Chat** | Carry on a conversation. Replies stream in; each answer has its steps (tool calls, policy decisions), cards for files it made, and buttons to copy, rate, retry or open the run |
| **Inbox** | Everything waiting on you: approvals (approve or deny, with a reason the agent sees), questions agents asked, recent failures |
| **Feed** | Every finished run, newest first: the answer, what was used, what was blocked, the cost. 👍/👎 scores it |
| **Connections** | Connect Notion, GitHub, Linear, Jira, Stripe and other services, or any MCP server, so agents can use them. See [Connect your apps](../cookbook/connect-your-apps.md) |
| **Apps** | Screens that agents or you built over your data. See [Build an app](../cookbook/build-an-app.md) |

## Building

![The agent form, with the SQL it saves](images/studio-new-agent.png)


| Page | Use it to |
|---|---|
| **Agents** | See every agent with its runs, success rate and cost. **New agent** is a form for model, instructions, tools, skills, answer fields, limits and memory |
| **Templates** | Import a ready agent (Pingu, a refund agent, an on-call agent) on one of your models, or **Import an agent** from a file. A template marked **New version** can be updated |
| **Tools & integrations** | Every tool, and **New tool** with a form for each kind: SQL, code, HTTP API, your function, MCP, another agent |
| **Skills** | Import a skill (a SKILL.md folder), read it, attach it to agents |

## Watching and improving

![A run: every turn, tool call, result and its cost](images/studio-run.png)


| Page | Use it to |
|---|---|
| **Runs** | Find any run; open it for the turn-by-turn timeline, subagents, approvals and cost. **Replay** re-runs it with recorded results, optionally on another model |
| **Memory** | See what agents learned: plans reused, reuse rate, cost per success, facts |
| **Context graph** | Explore what agents know and made, how it connects, and **Why** a step or fact came about |
| **Evals** | Datasets of test cases, scorers, and eval runs with per-case results |
| **Policies** | Every policy, how often it fired, its tests; a builder for new ones |
| **Rules** | What follows from the facts: predicates, rules, proofs, and rules agents suggested |
| **SQL console** | Any SQL, or Agentgres statements through the proxy. ⌘/Ctrl + Enter runs it |
| **Usage** | Spend, runs and tokens per day and per agent |
| **Settings** | Models, and whether an executor and native SQL are available |

Press **⌘K** (Ctrl+K) to jump to any agent, tool, run or page.

## Updates

When a newer Pingu ships with the Studio you run, every page shows **A new version of Pingu is available** with **Update**. Updating imports it again on the model Pingu uses now; your conversations, files and memory stay.

More detail, including Studio's HTTP API and security: [Studio reference](../studio.md).

## More screens

| | |
|---|---|
| ![Inbox](images/studio-inbox.png) | ![Connections](images/studio-connections.png) |
| **Inbox**: approvals waiting on you | **Connections**: services agents can use |
| ![Templates](images/studio-templates.png) | ![Feed](images/studio-feed.png) |
| **Templates**: ready-made agents | **Feed**: every finished run |
| ![SQL console](images/studio-sql.png) | ![Policies](images/studio-policies.png) |
| **SQL console** | **Policies** |
