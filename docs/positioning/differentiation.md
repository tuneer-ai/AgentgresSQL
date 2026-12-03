# Agentgres — Differentiation

*As of Nov 22, 2026. Competitor statements come from their public docs and repos (sources at the end). Where a source doesn't say, this doc says "not documented" rather than "doesn't have." Agentgres statements describe what is built and tested today, not what is planned.*

## 1. The one-line difference

**The model proposes each action; the database decides whether it runs.**

*Action* here means a call to a tool or to another agent. Reasoning, notes and plans aren't actions.

### Why that matters

In most agent stacks, whether an agent follows a rule depends on the model obeying its instructions and on application code that each team writes. A different client, or a bug, can skip that code. In Agentgres the check sits in the database that every client and executor has to go through. It runs before the action, and its decision is stored with the action.

Three more things follow from the database holding every run:
- **Recovery:** after a crash, a run continues from its last recorded step without sending an action twice that can't safely be received twice.
- **Record:** runs, decisions, approvals and costs can be queried with SQL.
- **Learning:** plans from successful runs are kept and reused by later runs, and those later runs are still checked.

Many products cover one or two of these, and many store their state in Postgres. We haven't found one that covers all of them in a single database.

## 2. What doesn't set Agentgres apart

Others already ship these. Don't lead with them.

| Claim | Who already has it |
|---|---|
| Agents defined in SQL | Snowflake Cortex Agents, MindsDB, EDB Agent Factory, pg_synapse |
| Agent controls enforced inside Postgres | EDB (preview: an agent's declared purpose is checked before its queries run), pg_agent_policy (a policy language for agents inside Postgres) |
| Agents that survive crashes, with state in Postgres | DBOS (integrated with Pydantic AI, OpenAI Agents SDK, Vercel AI SDK, LlamaIndex), Microsoft pg_durable (workflows, not agents) |
| Agent memory stored in Postgres | Databricks Agent Memory (Beta), EDB Agent Factory |
| Agents as code (declarative, versioned, deployed from Git) | Terraform/Pulumi/CloudFormation for AWS AgentCore and Snowflake Cortex agents, kagent on Kubernetes, Microsoft Agent Framework, Agyn |
| "Procedural memory" | Mem0, LangMem, Letta Skill Learning, AWS AgentCore episodic memory |

Putting agents in a database isn't the point. What matters is what the database decides and guarantees.

## 3. What sets Agentgres apart

### D1. A decision before every action, stored with the action
- Every tool or agent call an agent proposes is allowed, blocked or held for a person to approve **before** it runs.
- This covers all kinds of tools: database queries, web APIs, MCP servers, cloud functions, code run in a sandbox, and other agents. It isn't limited to queries against the database.
- Each decision is stored with the action, along with the version of every rule that decided it.
- If a rule fails to evaluate, the action is blocked.
- **Agents and the people who run them hold grants**, like users of a database. With security turned on, an action needs both: the agent's grant on the tool, and a grant held by the person who started the run. So an agent can't do more than its caller is allowed to, unless its owner has explicitly set it to run with the owner's rights. Revoking a grant takes effect on the next action. Security is off until you turn it on.
- **Approvers need the right to approve** for that rule. Recording an outcome on someone else's run, or cancelling it, needs the right to operate the agent.
- Compared with others:
  - **EDB's public docs** describe controls on what an agent's database queries can do. They don't mention approvals, spending limits, or controls on calls to outside services.
  - **pg_agent_policy** decides on tool calls only when the calling application asks it to. It doesn't run agents.
  - **AWS AgentCore Policy, Cedar and OPA** decide outside the system that records what the agent did.

### D2. Rules that look at the whole run
- A rule can depend on what already happened in the run, e.g. "refund only if a fraud check in this run scored risk below 0.3."
- Rules can also use spending so far, approvals already granted, and checks for personal data or secrets.
- **Spending limits** apply across an agent and every agent it calls, and concurrent agents can't overspend between them.
- **Approvals:** a held action waits without using compute. The run continues once a person approves, and stops if they deny or let the request expire. A person can also be required to sign off on the agent's plan before it acts.
- **Rule changes are tested before they take effect:** a new version of a rule must pass its tests first.

### D3. Recovery that doesn't send an action twice
- Tools for durable execution recover work whose steps are fixed in code. An agent's steps are chosen by a model as it runs, so Agentgres records each choice and resumes from the last one recorded. Any executor can pick up a run that another executor dropped.
- After a crash, an action that may already have gone out is resent only if the tool can safely receive it twice, and with the same identifier, so a well-behaved service applies it once. If the tool can't safely receive it twice, it isn't resent. The agent is told the outcome is unknown.
- DBOS also records model calls for agents built with its framework integrations. Neither its docs nor any other source we checked mention the rule for outcomes that can't be known.

### D4. Learned plans that record why a run went one way or another
The least-matched difference. Other systems keep experience as text: routines (Mem0), rewritten instructions (LangMem), skill files (Letta), episode summaries and reflections (AWS AgentCore), distilled sessions (Databricks), or plan templates matched by keyword (Agentic Plan Caching). Agentgres keeps structure:
- **Where each input came from:** the user's request, an earlier result, or a fixed value.
- **What decided the branch:** for each goal, the observed values that led runs down different paths, e.g. refunds happened at risk ≤ 0.25 and escalations at risk ≥ 0.3. Values between the observed ranges are left undecided, not guessed.
- **Matching:** a new request is matched to a stored plan when it's the same goal, a similar goal, or a goal that used the same sequence of tools.
- **Scoring:** plans are scored by how runs that used them turned out. Scores fade with time. Plans can be retired by hand or as they stop working.
- **Checks on what's stored:** plans written by a lower-cost model are checked before use. Personal data and secrets are refused when facts are stored.
- **Still checked:** a reused plan guides the model, and every action it leads to still goes through D1.
- **Visible and removable:** plans, reuse rates and cost per successful run can be queried with SQL. Forgetting a run removes what was learned only from it.

### D5. One record for runs, rules, approvals, plans and conversations
- All of it lives in one database the agent platform owns, so an audit or cost question is a single query rather than a search across a tracing tool, a memory service and a policy log.
- That database will normally be separate from the business's own data. Joining the two is possible but isn't the pitch.
- Others split this across products: e.g. Temporal or DBOS + Mem0 or Letta + LangSmith or Langfuse + Cedar or OPA, or one vendor's separate services (AWS AgentCore; Databricks Agent Bricks; EDB AIDB plus a separate governance app).

### D6. Plain Postgres, or embedded in an application
- No database extensions or special server settings are needed, which matters on managed Postgres services that restrict both.
- Tested on PostgreSQL 16 and on embedded Postgres (PGlite) running inside a Node.js process, with no server.
- Compared with others: pg_agent_policy needs a server setting many managed services don't allow for full enforcement. pg_synapse and pg_durable are extensions. EDB, AWS AgentCore, Databricks and Snowflake are tied to their own platforms.

### D7. Checks before an agent change goes live
- Replay a past run with a different model or agent version and compare the results.
- Run an agent in a test mode with real tools that change nothing, or with simulated tool results.
- Test sets with automatic scoring. A new agent version activates only if it passes them.
- Skills (the Agent Skills format) can carry their own rules. Skills can be drafted from learned plans.

### D8. Conversations kept with the runs
- Messages are stored with the runs they started.
- An agent can ask the user a question and wait without using compute.
- People can watch steps and replies as they happen.

### D9. Usable from any Postgres client
- Agents, tools and rules can be created and run with SQL statements from standard Postgres tools, through a small proxy.
- Minor on its own, since Snowflake also has `CREATE AGENT`. It matters only because those statements lead to D1–D8.

## 4. Comparison

✓ = documented · — = documented as absent, or clearly out of scope · ? = not documented in the sources we checked

| | AWS AgentCore | Databricks Agent Bricks | Snowflake Cortex Agents | EDB Agent Factory | DBOS | pg_agent_policy | pg_synapse | Mem0 / Letta / LangMem | **Agentgres** |
|---|---|---|---|---|---|---|---|---|---|
| Decision before each tool call, incl. outside services | ✓ (at its gateway) | ? | ? | ? | — | only when the app asks | spending caps only | — | ✓ |
| Rules that use run history, spending, approvals | ? | ? | ? | — | — | session limits, spending limits | — | — | ✓ |
| Crash recovery for model-chosen steps | ? | via DBOS | ? | ? | ✓ | — | ? | — | ✓ |
| Rule for outcomes that can't be known | ? | ? | ? | ? | ? | — | ? | — | ✓ |
| Learns plans with input sources and branch conditions | text episodes | distilled sessions | — | — | — | — | — | text routines, prompts, skills | ✓ |
| Reused plans still checked | ? | ? | — | — | — | — | — | — | ✓ |
| Plain Postgres, no extension | — | — | — | — | ✓ | — | — | n/a | ✓ |
| Not tied to one cloud; open source | — | — | — | ? | ✓ | ✓ | ✓ | ✓ | license not yet chosen |

## 5. Closest threats (not in `10-market-competition.md`)

1. **EDB Agent Factory.** Its own materials describe turning Postgres into an agent runtime, with models, agents and tools governed in Postgres. It has a runtime, purpose-based access control, memory of past conversations, and an audit app. Its docs don't mention approvals, spending limits or learned plans. **Most direct overlap in positioning.** Our answer: D1, D3, D4, D6.
2. **pg_agent_policy** (v0.2, open source). Shows that "agent rules inside Postgres" is an idea others are pursuing. Its decision log is tamper-evident, which Agentgres's isn't. A rules engine, not a runtime. Could be a partner.
3. **DBOS.** The closest building block, with broad framework support. Our answer: D1 and D4 on top of recovery. Consider using DBOS for recovery.
4. **Databricks Agent Memory** (Beta). Keeps facts, preferences and workflows learned from sessions. Its public description doesn't mention input sources or branch conditions. Our answer: D4.
5. **pg_synapse** (early, one star on GitHub). An agent loop started from SQL inside Postgres. Docs mention spending caps but no rules engine, approvals or crash recovery. Watch it.

## 6. Proof gaps (close before external use)

- **Learning is measured only with a scripted test model.** With it, 96% of runs reused a plan and model calls fell 19%. A run with a real model is the first proof point.
- **Someone with direct access to the database tables can still get around the checks.** Grants are enforced for everything that goes through Agentgres, but locking the tables down so the checks are the only way in isn't built yet (planned for the managed version).
- **For tools outside the database, the check happens in Agentgres, not at the tool.** A compromised executor could call an outside service directly. Signed authorizations that the tool side verifies are planned for the managed version.
- **One person can approve their own run's action.** Requiring a different approver is planned for the managed version.
- **Actions are checked only if they go through a declared tool.** A tool that does more than its inputs show, or an executor holding broad credentials, can act outside the checks.
- **Agents don't yet see data as the person who started them would.** Grants decide which tools a run may use, but the data a tool returns isn't filtered by who asked, and connectors run with one shared credential.
- **Goal matching is by shared words, not meaning,** so synonyms don't match.
- **The paper and doc 10 overclaim** that runs can be joined with business data in one transaction. Reword both.
- **No license has been chosen,** so "open source" isn't a claim yet.

## 7. Positioning line

Current: "Every action governed. Every run queryable. Every success reusable."

Each phrase should claim no more than §3 supports. "Every action" holds only for actions taken through declared tools. "Reusable" claims less than "reused" and more than "remembered." A tighter version: **"Every tool call checked. Every run on record. Every success learned from."**

Lead with D1 + D3 for security and compliance buyers, D4 for cost-focused and platform buyers, and D6 for anyone who can't adopt a single cloud's agent stack. Adjacent layer: Tuneer.AI / AuraSpace supplies knowledge (what's true). Agentgres supplies procedure (what worked) and control (what's allowed).

## Sources
- pg_synapse — https://github.com/yonk-labs/pg-synapse
- pg_agent_policy — https://github.com/rahiakil/pg-policy ; https://pgxn.org/dist/pg_policy/0.1.0/
- EDB Agent Factory — https://www.enterprisedb.com/docs/edb-postgres-ai/agentic-ai/ ; https://www.enterprisedb.com/docs/edb-postgres-ai/agent-factory/governance/ ; https://www.enterprisedb.com/docs/edb-postgres-ai/agent-factory/context/ ; https://enterprisedb.com/blog/edb-postgres-ai-q2-2026-release ; https://www.enterprisedb.com/sites/default/files/2026-08/EDB_Summer_Academy_AI_Session.pdf
- Microsoft pg_durable — https://techcommunity.microsoft.com/blog/adforpostgresql/introducing-durable-functions-in-postgresql/4526821
- DBOS — https://dbos.dev ; https://dbos.dev/blog/new-in-dbos-july-2026 ; https://pydantic.dev/docs/ai/integrations/durable_execution/dbos/
- Databricks Agent Memory — https://databricks.com/blog/introducing-agent-memory-databricks
- Snowflake — https://docs.snowflake.com/en/sql-reference/sql/create-agent ; https://www.pulumi.com/registry/packages/snowflake/api-docs/cortexagent/
- AWS AgentCore — https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/episodic-memory-strategy.html ; https://www.pulumi.com/registry/packages/aws/api-docs/bedrock/agentcoreagentruntime
- kagent — https://raw.githubusercontent.com/kagent-dev/kagent/HEAD/README.md
- Microsoft Agent Framework — https://learn.microsoft.com/agent-framework/agents/declarative
- Agyn — https://arxiv.org/pdf/2605.27575
- Mem0 — https://mem0.ai/blog/procedural-memory-explained-teaching-ai-agents-how-to-perform-tasks
- LangMem — https://langchain-ai.github.io/langmem/concepts/conceptual_guide
- Letta — https://www.letta.com/blog/skill-learning/
- Agentic Plan Caching — https://arxiv.org/abs/2506.14852
- MindsDB — https://mindsdb.com/blog/introducing-mindsdb-v26.0.0-with-improved-agents-and-knowledge-bases
