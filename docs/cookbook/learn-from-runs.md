# Let agents learn from what worked

**You want** agents to get faster and cheaper with use: the second time someone asks for something similar, the agent should already know the steps.

Give the agent a **memory scope**:

```sql
CREATE MEMORY SCOPE IF NOT EXISTS support_memory WITH (extractor_model = claude_haiku);   -- optional: a cheaper model you registered
CREATE AGENT support MODEL claude TOOLS (get_order, fraud_check, issue_refund)
  INSTRUCTIONS '…' WITH (memory_scope = 'support_memory', plan_first);
```

That's all. Every successful **live** run now teaches memory:

- **a plan**: the tool calls that worked, in order, and where each argument came from (the request, or an earlier tool's result);
- **a goal**: the request with IDs and numbers turned into placeholders, so "refund A-1042" and "refund B-77" share a goal;
- **branches**: where runs for one goal went different ways, and the condition that separated them ("risk ≥ 0.3 → escalate").

At the start of the next similar run, the matching plan is handed to the model as its checklist, so it skips planning from scratch. In the refund benchmark, reuse cut model calls by 19% and cost by 9%; in live testing, cost per run fell from $0.055 to $0.037.

## See it working

```sql
SELECT memory.stats('support_memory');                                     -- reuse rate, cost per success by plan source
SELECT * FROM memory.match_plan('Order C-12 arrived broken', 'support_memory', 'auto');   -- what the next run would get
```

Studio → **Memory** shows plans, branches, reuse over time, and a box to try a request.

## Good to know

- A remembered plan never skips the rules: every step is still proposed and checked.
- Only live runs teach (not shadow, stub or eval runs).
- 👍/👎 in Studio, or `agentsql.record_outcome(run_id, success, score, feedback)`, scores the plans a run used; poor plans are retired.
- `extractor_model` (optional) has a cheap model write each plan as readable Gherkin, in the background.
- A plan that keeps working can become a [skill](teach-a-procedure.md): Studio → Memory → the plan → **Draft skill**.
- A run can opt out: `RUN AGENT … WITH (memory = off)`.


## Why it works this way

People get faster at a job by remembering what worked. Agents normally don't: every request starts from zero.

- **Plans are kept per *kind* of request** (IDs and numbers replaced by placeholders), so "refund A-1042" and "refund B-77" share what was learned.
- **The plan is a suggestion, not a shortcut around rules:** every step is still checked, so memory can make agents faster without making them less safe.
- **Only real, successful runs teach,** and your thumbs-up or down scores the plans, so bad habits are dropped instead of repeated.

See also: [Memory reference](../memory.md).
