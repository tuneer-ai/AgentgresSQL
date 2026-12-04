# Memory: agents that learn from what worked

**In one sentence:** when an agent finishes a task successfully, Agentgres remembers the steps that worked, and hands them to the agent the next time a similar request comes in.

## Why it exists

Think of a new employee handling refunds. The first few times, they work it out: look up the order, check whether it's eligible, check for fraud, issue the refund, write to the customer. By the tenth time, they don't think about it; they follow the steps they know work.

AI agents don't get that experience on their own. Every request starts from a blank page: the model reads the instructions, looks at the tools, and plans from scratch. That costs model calls (money and time), and two similar requests can be handled in two different ways.

Memory gives agents that experience. It's not a model being retrained; it's a record of **which steps worked for which kind of request**, kept in your database, that the agent can read.

**What you get:**

- **Cheaper and faster repeat work.** The agent follows a known plan instead of re-planning. In Agentgres's refund benchmark, reuse cut model calls by 19% and cost by 9%; in live testing, cost per request fell from $0.055 to $0.037.
- **More consistent behaviour.** Similar requests are handled the same way.
- **Visibility.** You can see what your agents have learned, how often it's reused, and whether it works.

## How it works, step by step

**1. A run succeeds.** Say the support agent handles "Order A-1077 arrived broken, please refund it": it calls `get_order`, then `issue_refund`, then answers "refunded".

**2. The request is turned into a *goal*.** IDs and numbers become placeholders: `order <id> arrived broken please refund it`. That's what lets "refund A-1077" and "refund B-2203" count as the same kind of request.

**3. The steps become a *plan*.** Not just "call get_order, then issue_refund", but *where each value came from*: the order ID came from the request; the refund amount came from `get_order`'s result. That's what makes the plan reusable for a different order.

**4. Plans for the same goal are merged, with their branches.** If some refund requests ended in a refund and others in "declined", memory looks at what the runs saw at the point they split and records the condition: "if `fraud_check.risk` was 0.05 or less → refunded; if it was 1 → escalated". These conditions describe what happened, not rules; your policies are still the rules.

**5. The next similar request gets the plan.** When "Order E-5021 arrived broken, please refund it" comes in, Agentgres finds the matching goal and gives the plan to the agent as a checklist. The agent still makes every decision, and **every step still goes through the gate**: memory can make an agent faster, never less safe.

**6. Plans earn their place.** Each plan has a score from how often it led to success, with older evidence counting less. A plan becomes *active* once it has worked; a plan that keeps failing is *retired*. Your 👍/👎 on an answer counts too.

### How a match is chosen

| Match | When | What the agent gets |
|---|---|---|
| **Identical** | Same goal, and the plan has worked | The plan with its branches, as a checklist (or as its to-do list, with `plan_first`) |
| **Closest** | A similar goal ("arrived damaged" vs "arrived broken") | The plan as an example to adapt |
| **Structural** | Different wording, but the same steps worked for at least two different goals | The sequence of tools, as a skeleton |
| **None** | Nothing suitable | Nothing: the agent plans from scratch, and this run may teach a new plan |

## Turn it on

In Studio: **Agents → the agent → Edit → Memory scope**, choose or create one. A *scope* is a named memory; agents that do the same job can share one.

In SQL:

```sql
CREATE MEMORY SCOPE IF NOT EXISTS support_memory;
CREATE AGENT support MODEL claude TOOLS (get_order, issue_refund)
  INSTRUCTIONS '…' WITH (memory_scope = 'support_memory', plan_first);
```

`plan_first` is optional but recommended: with it, a remembered plan becomes the agent's to-do list and the planning step is skipped entirely.

That's all. Every successful live request now teaches memory.

## See what it learned

**Memory** in Studio shows each scope: how many runs used memory, the **reuse rate** (how often a run started from a remembered plan), the **cost per successful run**, and whether reuse is rising over time.

![The Memory page: runs that used memory, reuse rate, plans, cost per successful run, and reuse over time](../guide/images/studio-memory.png)

The **Plans** tab lists what was learned, with how often each was used, how often it worked, its score and its average cost:

![Learned plans: each goal with its status, uses, successes, score and average cost](../guide/images/studio-memory-plans.png)

Open a plan to see its steps and where each value came from. From there you can **retire** it (stop using it), **make it active**, or **draft a skill** from it (turn it into a written procedure: see [Skills](skills.md)). **Try a request** shows what a request would be given from memory, without running anything.

In SQL:

```sql
SELECT memory.stats('support_memory');                     -- reuse rate, cost per success, plans by status
SELECT * FROM memory.match_plan('Order Z-9 arrived broken', 'support_memory', 'auto');   -- what the next run would get
SELECT goal_text, status, uses, score FROM memory.plans WHERE scope = 'support_memory';
```

## Settings

Set on the scope (Studio: **Memory → Scope settings**; SQL: `CREATE MEMORY SCOPE … WITH (…)`):

| Setting | Default | What it does |
|---|---|---|
| `extractor_model` | none | A cheaper model that writes each plan as readable steps (Gherkin), in the background. Without it, plans have template wording |
| `min_success` | 0.6 | How good a plan's record must be to be reused as identical |
| `promote_after` | 1 | Successful uses before a new plan becomes active |
| `retire_below` | 0.4 | A plan scoring below this after 10 uses is retired |
| `decay_days` | 90 | How fast old evidence fades, so stale plans drift out |
| `min_similarity` | 0.6 | How similar a goal must be for a *closest* match |
| `facts` | off | Also remember what read tools returned (see [the context graph](context-graph.md)) |

**Matching by meaning.** Out of the box, goals are compared by their words. Executors with an embedding model (`--embedder local`, the default, runs a small model on the executor's machine) also compare them by meaning, so "my parcel never showed up" can match "order never arrived".

## Good practice

- **Give memory a scope per job**, not per agent version: a new version of the support agent keeps using what the old one learned.
- **Use `plan_first`.** Plans then replace the planning step instead of adding to it.
- **Rate answers.** 👍/👎 in Studio (or `agentsql.record_outcome`) keeps bad plans from being reused. If something goes wrong after the fact (a refund later reversed), record it then.
- **Watch the reuse rate.** If it stays low, requests may be too varied for identical matches; an embedding model helps.

## Common questions

**Does memory change the model?** No. Nothing is trained. Memory is rows in your database that the agent is shown.

**Can memory make an agent skip a rule?** No. A plan is a suggestion; every step is still proposed and checked by the gate like any other.

**What do tests and trial runs teach?** Nothing. Only real (live) runs teach memory: shadow runs, stub runs and evals don't.

**Is personal data kept?** Goals are stored with IDs and numbers removed. Values that look like personal data (emails, card numbers, fields named email, phone, address) are never kept as facts.

**How do I forget something?** Retire a plan in Studio, or `memory.forget_run(run_id)` removes everything a run taught; plans with no evidence left are deleted.

**Can I turn it off for one request?** `RUN AGENT … WITH (memory = off)`.

Reference: [Memory and the context graph](../memory.md) · Recipe: [Let agents learn](../cookbook/learn-from-runs.md)
