# What Agentgres is

Agentgres lets you build AI agents in PostgreSQL and run them safely. An agent isn't a program you deploy; it's a set of rows you create with SQL:

- a **model** (Claude through the Anthropic API, or any Bedrock model);
- **tools** it can use: SQL queries, HTTP APIs, your own functions, MCP servers, sandboxed Python, other agents;
- **policies**: conditions every action must pass, checked inside Postgres before anything happens.

When an agent runs, each thing it decides to do becomes a row. A trigger in the database, the **gate**, checks it against your policies and either lets it through, blocks it (the agent is told why), or holds it for a person to approve. Nothing reaches a tool without passing the gate.

```sql
CREATE TOOL get_order KIND sql PARAMS (order_id text)
  AS $$SELECT id, amount, status FROM orders WHERE id = :order_id$$;

CREATE AGENT support MODEL claude TOOLS (get_order, issue_refund)
  INSTRUCTIONS 'You help customers with their orders.';

CREATE POLICY refund_cap ON TOOL issue_refund
  CHECK (:amount <= 500 OR approval_granted())
  ELSE REQUIRE APPROVAL FROM finance;

RUN AGENT support WITH INPUT 'My order A-1042 arrived broken';
```

## Why do it in the database

- **Every action is checked where your data is.** Policies are SQL, so they can look at your tables ("is this customer's account in good standing?").
- **Every action is recorded.** Runs and steps are rows: who asked, what the agent did, what each tool returned, who approved what. Audit and debugging are queries.
- **Runs survive crashes.** Workers (executors) can stop at any time; another one carries on from the last finished step, and writes aren't repeated.
- **It learns.** Plans that worked are remembered and offered to the next run for a similar request.

## The pieces

```
 you (Studio, psql, your app)
     │
     ▼
 Postgres  ◄──────  executors  ──────►  the model, and your tools
 (agents, policies,  (do the slow work:
  runs, memory)       model calls, tool calls)
```

| Piece | What it is |
|---|---|
| **Postgres** (or embedded PGlite) | Holds everything and runs the gate |
| **Executor** | A worker that runs agents: calls the model, calls tools. Run one or many |
| **Studio** | A web app to build agents, chat with them, approve actions and see what happened |
| **Pingu** | A ready-made general-purpose agent: files, Python, the web, memory, your connected services |
| **agentsql-proxy** | Lets any Postgres client use statements like `CREATE AGENT` and `RUN AGENT` |

The package, the command-line tool and the SQL schemas are named `agentsql` (the project's earlier name).

## Where to go next

- [Install and run](install.md): try it in two minutes, then set it up on Postgres.
- [Your first agent](first-agent.md): build one step by step.
- [The cookbook](../cookbook/index.md): a recipe for each thing you might want to do.
