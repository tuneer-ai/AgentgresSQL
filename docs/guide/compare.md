# How Agentgres compares

*Last checked: December 2026. These products change quickly; each claim below links to the source it came from. If something here is out of date, please open an issue.*

Durable agents (agents whose progress is saved, so a crash doesn't lose work) are now common. What sets Agentgres apart is a combination: **the agent decides when to split a big job, the pieces run on any machine, and every action of every piece is checked against rules that can read your live data**, all in the Postgres that already holds that data.

## Splitting big jobs across helpers

| | Who decides to split the work | Where the helpers run | Where progress is saved | Rules on each helper's actions |
|---|---|---|---|---|
| **Agentgres** | The agent, at runtime: several sub-agents in one turn, or `map_agent` over a list (up to 1000 items, read from a tool with `inputs_from`) | **Any executor on any machine** | Postgres; any executor carries on after a crash | The gate: SQL rules that can read your tables, the run so far and spend; approvals per action |
| **Claude Code: subagents** | The model, at runtime (Agent tool; 20 at once by default, 3 levels deep) | The one machine running Claude Code | The session | Permission rules, hooks, sandbox, auto mode's classifier |
| **Claude Code: dynamic workflows** | The model writes a script (`agent`, `pipeline`, `parallel`): true map-reduce | The one machine (16 agents at once by default, fewer on fewer CPUs) | The session's files; a run stops if you exit Claude Code (cloud sessions keep results) | As above, per tool call |
| **Claude Code: agent teams** (experimental) | A lead session starts teammates; they share a task list | The one machine (task claims use local file locks) | Local files; one team per session | As above |
| **LangGraph** (`Send`) | The developer, in the graph code: one node per item (map-reduce) | One worker per run: queue workers take whole runs, and `Send` branches run within that run's step | A Postgres checkpointer | Up to your code |
| **Temporal, DBOS** | The developer, in workflow code | Any worker (Temporal task queues; DBOS queues across processes) | Temporal's service / Postgres (DBOS) | Up to your code |

**In short:**

- **Model-started map-reduce exists** (Claude Code's workflows), but on one machine and tied to a session.
- **Spreading work across machines exists** (Temporal, DBOS), but a developer has to write the fan-out in advance, and rules are up to your code.
- **Agentgres combines the two** with `map_agent`: the model starts a map over a list, the items run on any machine, and the gate checks every item, with rules that can look at your data.

## Rules the model can't get around

| | Where rules are checked | What a rule can look at |
|---|---|---|
| **Agentgres** | In the database, before every action (and on the final answer) | The proposed arguments, **your live tables**, **what happened earlier in the run**, spend so far, who's asking; detectors for personal data and secrets; approvals |
| **AWS Bedrock AgentCore Policy** | At the AgentCore Gateway, on every tool call | The tool and its arguments, and who is calling (Cedar policies) |
| **Claude Code** | On each tool call in the session | The tool and its arguments (permission rules), plus anything your hooks check |
| **Most frameworks** (LangGraph, OpenAI Agents SDK, Temporal, DBOS) | In the prompt, or in code you write | Whatever your code checks |

A rule like "refund only if the customer has no open dispute **and** a fraud check ran earlier in this task with risk below 0.3" is one line of SQL in Agentgres. Elsewhere it's code you write and call yourself before the action.

## What others do better (today)

- **Proven at scale.** Temporal, DBOS and LangGraph have production users and published scale figures; Agentgres doesn't yet.
- **Fit with what you already use.** DBOS and Temporal add durability to existing frameworks (OpenAI Agents SDK, Pydantic AI, Vercel AI SDK); Agentgres is its own runtime.
- **Language.** Most agent teams work in Python; the Agentgres runtime is TypeScript (you define agents in SQL either way).
- **Coding work on your machine.** Claude Code is built for a developer's repository and terminal; Agentgres is a shared service for teams and apps.

## Sources

- Claude Code: [subagents](https://code.claude.com/docs/en/sub-agents.md), [dynamic workflows](https://code.claude.com/docs/en/workflows.md), [agent teams](https://code.claude.com/docs/en/agent-teams.md)
- LangGraph: [Send and map-reduce](https://docs.langchain.com/oss/python/langgraph/graph-api-send-command), [Agent Server task queue](https://docs.langchain.com/langsmith/agent-server), [scalability](https://docs.langchain.com/langgraph-platform/scalability-and-resilience)
- Temporal: [OpenAI Agents SDK integration](https://docs.temporal.io/develop/python/integrations/openai-agents)
- DBOS: [why DBOS](https://docs.dbos.dev/why-dbos), [AI quickstart](https://docs.dbos.dev/ai/ai-quickstart)
- AWS: [Policy in Bedrock AgentCore](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/policy.html)

That LangGraph runs a run's `Send` branches on the one worker running that run follows from how its docs describe queue workers and steps; the docs don't say it in so many words.
