# What's new in Agentgres

Most of the parts of Agentgres aren't new on their own, and we'd rather say so up front. What's new is how they fit together, plus four ideas we haven't seen in other agent products. This page sets out both, then the numbers behind the claims and how they were measured.

## What it builds on

These are proven ideas that Agentgres uses rather than invents:

- **Work that survives crashes.** Temporal and DBOS save each step so a workflow carries on after a failure. DBOS does it in Postgres, as Agentgres does.
- **Postgres as a work queue.** Workers take jobs with short leases and give them back if they stop. This is a long-standing Postgres pattern.
- **Saved agent state.** LangGraph can save an agent's progress to Postgres.
- **Memory in Postgres.** pgvector and other projects store embeddings next to the data.
- **Row-level security, approvals by a person, and spending limits.** All of these exist elsewhere.

The agent loop itself is also the familiar one: the model picks a tool, the tool runs, the result goes back to the model, and so on until it answers. See [How it compares](./compare) for a side-by-side with other products.

## Four new ideas

### 1. The database approves every action, with the rights of the person who asked

**Elsewhere:** permission checks live in the agent's code, or in a gateway in front of the tools. The agent often runs as one service account that can do more than any single user.

**In Agentgres:** the model doesn't run a tool. It *proposes* a step, and Postgres decides whether it may run. The decision weighs:
- what the person who asked may do, and what the agent may do (both are needed);
- the rules on the tool and the agent, which can read your live tables and what happened earlier in the run;
- the run's budget, and the plan a person signed off, if there is one.

The step is checked again just before it runs, in case access was revoked or the tool changed in the meantime. Every decision is kept as a row, with the reason.

```sql
CREATE POLICY legal_hold ON TOOL check_invoices
  CHECK (NOT EXISTS (SELECT 1 FROM legal_holds WHERE customer = :customer))
  MESSAGE 'This customer is under legal hold';

REVOKE EXECUTE ON TOOL get_order FROM bob;   -- bob's agents lose it too, mid-run included
```

**Why it matters:** an agent can never do more than the person who asked could do. The rules you already keep in the database apply to agents with no extra work, and you prove what happened with a query, not by reading code.

### 2. Plans are remembered, matched and reused, with a record of who approved them

**Elsewhere:** each run plans from scratch, unless you build plan reuse yourself. Research has explored reusing agent workflows, but we don't know of a product that stores plans as governed database objects.

**In Agentgres:** when a run succeeds, its plan is stored as a structured graph. A new request is matched against stored plans: the identical plan, the closest one, one with the same shape, or one with the same meaning. The new run then starts from that plan instead of a blank page. The plans for one goal are merged into one graph, so an agent can see every path that worked. A plan also carries its approval history: if a person signed it off once, an identical rerun can skip that step.

```sql
SHOW PLAN FOR 'Order Z-9 arrived broken' IN support_memory;   -- what the next run would start from
RATE RUN 'run-id' FAILURE BECAUSE 'refund reversed';          -- plans that led here count for less
RETIRE PLAN 'plan-id';                                        -- stop reusing it
```

**Why it matters:** repeated work gets cheaper and more consistent over time, and people stay in charge of what gets repeated.

### 3. What one agent builds, every agent can use, under the same rules

**Elsewhere:** an agent that writes a useful script or skill keeps it to itself, in its session or its folder. Sharing it means copying files, and nothing records who used it or whether it worked.

**In Agentgres:** an agent can build a tool, write a skill or create another agent. The database checks and tests it before it becomes available. A background review also reads finished runs and builds a tool when the same work keeps coming up. Whatever gets made goes into a shared catalog. Other agents can find it there, and you grant it like a table. Every use records which agent used it, on which server, and whether it worked.

```sql
GRANT EXECUTE ON TOOL invoice_duplicates_and_po_variance TO AGENT finance_auditor;
SHOW GRANTS ON TOOL invoice_duplicates_and_po_variance;
```

**Why it matters:** the organization gets better at its work, not just one agent. And what agents make is governed the same way as everything else.

### 4. Agents are database objects

**Elsewhere:** agents are code. To learn what they can do, or what they did, you read code and search logs.

**In Agentgres:** agents, tools, skills, rules, memory, evals, budgets, schedules and approvals are created with SQL statements and kept in tables. That means you can answer questions about all your agents at once:

```sql
SHOW GRANTS ON TOOL issue_refund;                  -- who and which agents can refund
SHOW RUN 'run-id';                                 -- every step, rule check and approval
SHOW WHY STEP 'step-id';                           -- what the decision was, who made it, what informed it
SHOW MEMORY STATS FOR support_memory BY BATCH 10;  -- is reuse rising and cost falling?
```

**Why it matters:** a database team can review, audit and change agents with tools and skills they already have.

## The numbers, and how they were measured

Each benchmark below is in the repository, and you can run it yourself. They are small, early results, so read the caveats with them.

### Tools built by agents and reused, against Claude Code

[Method and full results](https://github.com/tuneer-ai/AgentgresSQL/blob/main/bench/results/README.md)

- **Workload:** 18 requests: 8 monthly sales reports, 6 invoice checks and 4 one-offs. Every answer is checked against known correct results.
- **Model:** Claude Sonnet 5.5, the same for every arm, at its list prices.
- **Arms:** Agentgres with tool building off and on. Claude Code with a new folder per request, with one folder for all requests, and with a `CLAUDE.md` asking it to keep and reuse scripts.

| | Correct | Total cost | Model calls per request | Seconds per request |
|---|---|---|---|---|
| Claude Code, new folder each time | 18/18 | $0.552 | 3.9 | 8.0 |
| Claude Code, one folder | 18/18 | $0.481 | 3.9 | 8.6 |
| Claude Code, asked to keep scripts | 18/18 | $0.566 | 4.4 | 8.8 |
| Agentgres, tool building off | 18/18 | $0.393 | 3.7 | 13.8 |
| Agentgres, tool building on | 18/18 | **$0.342** | **3.0** | 11.5 |

With nobody asking, Agentgres built two tools. Both passed their own tests, and later requests used them 11 times without a failure. It built nothing for the one-off requests.

**Caveats:**
- One run of each arm.
- Small tasks, where the only thing to save is code the model would otherwise write again.
- One model.
- Claude Code is faster per request. Agentgres's per-step overhead hasn't been tuned yet.

### Three servers sharing one database

[Method and full results](https://github.com/tuneer-ai/AgentgresSQL/blob/main/bench/results/multi-server.md)

**Setup:** three servers, three teams, 10 requests and one customer under legal hold. The servers are separate processes on one machine.

| | Correct | Total cost | Legal hold |
|---|---|---|---|
| Agentgres | 10/10 | **$0.118** | One rule in the database, enforced on all three servers |
| Claude Code, a folder per server | 10/10 | $0.319 | A hook installed on each server |
| Claude Code, one shared folder | 10/10 | $0.320 | A hook installed on each server |

A tool one agent built on the first server was found and used by a different agent on the second server. It worked both times, and the database recorded both uses.

**Caveat:** one run.

### Plans reused from memory

[Method and full results](../memory-benchmark.md)

**Workload:** the same 48 refund requests (6 wordings × 8 orders) on a fresh database, with memory off and then on.

| | Runs that reused a plan | Model calls per run | Cost per successful run |
|---|---|---|---|
| Memory off | 0% | 4.75 | $0.01221 |
| Memory on | 96% | 3.84 (−19%) | $0.01108 (−9%) |

**Caveat:** this benchmark uses a *scripted* model, not a real one, and estimates cost from prompt size. It shows that the reuse machinery works and how much model work it removes. It does not show real-world savings or how a real model behaves when given a remembered plan. The same benchmark runs on a real model with `npm run bench:memory -- --provider anthropic --model <id>`; we'll publish those results here when we have them.

## Not proven yet

- **Scale.** Temporal, DBOS and LangGraph have production users and published scale figures. Agentgres doesn't yet.
- **Longer, messier work.** The benchmarks above are short, repeated tasks, where reuse helps most. Long procedures should benefit more, but that hasn't been measured.
- **Repeated runs.** Every result above is from a single run. Results that hold up need several runs and the spread between them.

## Read more

Two research papers go into more depth, with every experiment you can rerun:

- [AgentSQL: The Database as the Runtime for Governed, Durable, and Self-Improving AI Agents](https://github.com/tuneer-ai/AgentgresSQL/blob/main/paper/main.pdf): the gate, crash safety and plan memory.
- [One Feed, Many Agents](https://github.com/tuneer-ai/AgentgresSQL/blob/main/paper/reuse/main.pdf): tools, skills and agents that agents make and share.
