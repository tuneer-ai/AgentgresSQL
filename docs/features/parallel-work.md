# Parallel work and scale: many actions, many helpers, many machines

**In one sentence:** Agentgres runs an agent's independent actions at the same time, lets an agent hand pieces of a job to sub-agents that run on any machine, and checks every one of those actions against your rules.

## Why it exists

Real jobs are often big: review 200 support tickets, research ten competitors, check every service in an incident. Done one step after another, by one agent, on one machine, they're slow.

The usual ways to speed this up each give something away:

- **Run more copies of the agent by hand.** Then someone has to split the work, collect the results, and keep track of what failed.
- **Write a workflow that fans out.** Fast, but a developer must decide the shape of the work in advance; the agent can't decide "this needs splitting" on its own.
- **Parallel work inside one process.** Easy, but limited to one machine, and if that machine dies the whole job is lost.

And in most setups, the more the work is spread out, the harder it is to be sure every piece followed the rules.

Agentgres keeps every task, step and result in the database, which makes three things possible together: the **agent decides** when to split work, the pieces **run on any machine**, and **every piece is checked** by the gate.

## How it works

### 1. Several actions in one turn run together

When the model asks for several tools in the same response, each one is recorded and checked by the gate, in the order the model gave them. The allowed ones then run at the same time, and the model sees all the results in its next turn.

```
model:  get_order(A-2001)  +  customer_history(C-17)  +  recent_tickets(C-17)
gate:   allowed               allowed                    allowed
run:    ───────── all three at once ─────────
model:  (next turn, with all three results)
```

Turns themselves are in order: the model only takes its next turn once every action from the previous one has finished. So an action that needs another's result simply asks for it in a later turn.

- The same action asked for twice in one turn (same tool, same inputs) is done once.
- If one action needs approval and the others are allowed, the allowed ones run first; then the work pauses for the approval.

### 2. Sub-agents run as their own tasks, on any machine

An agent can call other agents as if they were tools. Each call starts a **separate task (a run) saved in the database**:

```
                    parent agent (paused: holds no machine)
          ┌──────────────┬──────────────┬──────────────┐
     researcher      researcher      researcher      researcher
     "pricing"       "competitors"   "regulation"    "hiring"
     machine A       machine B       machine A       machine C
          └──────────────┴──────┬───────┴──────────────┘
                     all finished → parent carries on
                     (on whichever machine is free)
```

- **Any executor can take any waiting task.** Executors take work from the database in a way that means two can never take the same task.
- **The parent waits for free.** While its sub-agents work it's paused in the database, using no machine and no money.
- **Every sub-agent is checked.** Its actions go through the gate with its own rules and its callers' rules; budgets and approvals work as usual.
- **Crashes don't lose work.** Each task holds a short lease on the executor running it. If a machine dies, the lease runs out and another executor carries on from the last finished step. An action that changes something, can't safely be repeated, and may have been half-done is not repeated; it's reported instead.

### 3. More machines means more throughput

Each executor works on several tasks at once (10 by default). Add executors, on as many machines as you like, against the same database:

```bash
# on each machine
agentsql executor --db "$DATABASE_URL" --concurrency 20
```

No change to your agents is needed. Total capacity is roughly *executors × concurrency*.

## In Studio

A run's page shows each turn's actions together. A sub-agent call links to the sub-agent's own run (with its own steps, cost and approvals), the **Subagent runs** card lists them all, and a sub-agent's run has a **Parent run** button back. A run's cost shows what it spent including its sub-agents.

## In SQL

```sql
-- a specialist, and a tool that calls it
CREATE AGENT researcher MODEL claude TOOLS (search_docs)
  INSTRUCTIONS 'Research one topic and summarise it, citing the documents you used.';
CREATE TOOL research KIND agent PARAMS (topic text) TARGET AGENT researcher
  DESCRIPTION 'Research one topic; call several at once for several topics';

-- a coordinator that hands topics out in parallel
CREATE AGENT coordinator MODEL claude TOOLS (research)
  INSTRUCTIONS 'Split the question into topics and call research for all of them in one turn, then combine the answers.'
  WITH (max_fanout = 10, max_depth = 2, budget_usd = 5);

-- every piece is still checked: cap the research per question
CREATE POLICY research_cap ON AGENT coordinator BEFORE CALL
  CHECK (step_count('research') < 20)
  MESSAGE 'At most 20 research tasks per question';
```

`search_docs` stands for whatever tools your researcher needs.

## Limits and settings

| Setting | Default | What it does |
|---|---|---|
| `max_fanout` | 10 | Most sub-agents one turn can start; more are blocked |
| `max_depth` | 3 | How deeply sub-agents can start their own sub-agents |
| `budget_usd`, `max_steps` | per agent | How much one task may spend, and how many steps it may take |
| `--concurrency` | 10 | Tasks each executor works on at once |

## Running on several machines

| You need | Why |
|---|---|
| **Postgres**, not the built-in database | The built-in one (PGlite) lives inside one process, so other machines can't reach it |
| **The same `AGENTSQL_SECRET_KEY` on every executor** | Each executor uses connection credentials itself |
| **S3 (or an S3-compatible store) for files** | A local folder is only visible on one machine; with several, a file a sub-agent wrote on one machine must be readable by the parent on another |
| **The same model settings on every executor** | Any executor may run any task |

## What it doesn't do (yet)

- **Actions in one turn run on one machine.** They run at the same time, but on the executor running that task. For most tools that doesn't matter: SQL runs in the database, and HTTP and connected services run on the service, so the executor only waits. Heavy **code tools** (Python) are the exception: they use that one machine's CPU. To spread heavy work today, wrap it in a small agent and call that agent several times; each call is its own task.
- **No automatic splitting.** The agent decides when to fan out, up to `max_fanout` per turn; a list of 200 items takes several turns.
- **The parent waits for all its sub-agents** before carrying on.
- **Any executor takes any task.** There's no way yet to send some agents only to certain machines (for example, ones with a GPU).

## Good practice

- **Tell coordinators to start helpers all at once,** in their instructions. Models otherwise sometimes call them one by one.
- **Keep sub-agents narrow:** a clear input, a few tools, a structured answer. They're easier to test and cheaper to run.
- **Set a budget on the coordinator,** and a `step_count` policy if the number of pieces could grow.
- **Make write actions safe to repeat** (`WITH (idempotency = key)` on tools whose service accepts an idempotency key), so recovery after a crash can retry them.

## Common questions

**Do sub-agents see the parent's conversation?** No: each gets the input it was called with. That keeps them focused and their cost down.

**Can a sub-agent ask for approval?** Yes. It pauses on its own; the parent keeps waiting until it's done.

**What does a sub-agent cost?** Its own model calls and tools, counted in its run and visible in Studio.

How it compares: [Agentgres vs Claude Code, LangGraph, Temporal and DBOS](../guide/compare.md) · Reference: [Native SQL](../native-sql.md) · Related: [Policies and approvals](policies.md), [Running in production](../guide/production.md)
