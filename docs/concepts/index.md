# How Agentgres works

Agentgres has two halves: **Postgres is the control plane**, and **executors are the runtime**. Everything that decides,
governs and remembers lives in the database. Everything that does slow work (calling a model, running a tool) happens
in executors, which hold no state of their own.

```
  Studio  ·  SQL (psql, any client)  ·  REST  ·  TypeScript
                          │
                          ▼
┌───────────────── Postgres: the control plane ─────────────────┐
│  catalog   agents, tools, models, skills, connections         │
│  rules     policies, approvals, budgets, roles, tenants       │
│  state     runs, steps, conversations, files                  │
│  memory    learned plans, facts, the context graph            │
└───────────────▲────────────────────────────────┬──────────────┘
                │ propose a step, record it      │ claim work
┌───────────────┴────────────────────────────────▼──────────────┐
│  executors: the runtime (any number, on any machine)          │
│  call the model · run tools · run Python in a sandbox         │
└───────────────────────────────────────────────────────────────┘
```

## The life of a step

Every action an agent takes is a row in `agentsql.steps`, and it moves through the same states:

1. **Proposed.** The executor asks the model what to do next. The model picks a tool call (or a sub-agent, or the
   answer), and the executor inserts it as a `proposed` step.
2. **Checked.** A trigger in the database, the *gate*, judges it before the insert completes. The gate looks at:
   - the agent's policies, which are SQL that can read your live tables and the run so far;
   - the budget and the step limit;
   - who is asking.

   The step becomes `allowed`, `blocked`, or `awaiting_approval`. Only the gate can make that change, so no executor
   bug or prompt can skip it.
3. **Run.** The executor runs an allowed step: `running`, then `executed`.
4. **Recorded.** The result is saved and the step is `committed`. A write tool's step is never run twice: after a
   crash, an executor picks up where the last one stopped and doesn't repeat it.
5. **Learned from.** When the run finishes, its steps become a plan in memory. The next similar request can follow it
   instead of working it out again.

A step that needs a person waits as `awaiting_approval` for as long as it takes, at no cost: no executor is busy
while it waits. When someone approves it, it goes through the gate again, now with the approval on record.

## What each part is for

| Part | Lives in | Read more |
|---|---|---|
| Agents, tools, models | the catalog: versioned rows | [Get started with SQL](../guide/start-sql.md), [Tools](../tools.md) |
| Policies and approvals | the gate: a trigger on `steps` | [Policies and approvals](../features/policies.md) |
| Runs that survive crashes | `runs` and `steps` | [How runs recover](../recovery.md) |
| Conversations | threads, messages, one run per message | [Conversations](../conversations.md) |
| Memory | plans, facts, the context graph | [Memory](../features/memory.md), [The context graph](../features/context-graph.md) |
| Working in parallel | sub-agents and `map_agent` | [Parallel work and scale](../features/parallel-work.md) |
| Testing | evals, shadow runs, replay | [Evals](../features/evals.md) |
| Your apps and tools | connections, skills, apps | [Connections](../features/connections.md), [Skills](../features/skills.md), [Apps](../features/apps.md) |

## Why it's built this way

- **One place to trust.** The rules, the record and the state are in the same database as your data, in the same
  transactions, so they can't drift apart.
- **Executors are disposable.** They hold nothing, so you can run one on a laptop or fifty on a cluster, and stop
  any of them at any time.
- **What's learned is shared.** Memory is rows in the database, so what one agent learns, the others can use, under
  the same access rules as everything else.

[The ideas behind Agentgres](../guide/why.md) goes into each of these in plain words.
