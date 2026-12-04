# Watch agents and audit what they did

**You want** to know what's running, what failed, who approved what, and what it all costs.

Everything an agent does is rows, so every question is a query, and you can join it with your own tables.

```sql
SHOW RUNS LIMIT 20;                 -- newest runs: agent, status, cost
SHOW RUN '<run_id>';                -- every step: tool, arguments, result, policy decisions
SHOW APPROVALS;                     -- waiting on a person

-- running, waiting or failing
SELECT run_id, agent_name, status, status_reason, cost_usd, created_at FROM agentsql.v_runs ORDER BY created_at DESC LIMIT 20;

-- who approved what, and what the agent had proposed
SELECT a.decided_by, a.decision_reason, a.decided_at, s.tool_name, s.args
FROM agentsql.approvals a JOIN agentsql.steps s USING (step_id)
WHERE a.status = 'approved' ORDER BY a.decided_at DESC;

-- why steps were blocked or failed this week
SELECT tool_name, policy_result->-1->>'policy' AS policy, error->>'class' AS error, count(*)
FROM agentsql.v_failures WHERE created_at > now() - interval '7 days' GROUP BY 1, 2, 3 ORDER BY 4 DESC;

-- every refund issued, with the order it was for
SELECT s.ended_at, s.args->>'order_id' AS order_id, (s.args->>'amount')::numeric AS amount, o.customer
FROM agentsql.steps s JOIN orders o ON o.id = s.args->>'order_id'
WHERE s.tool_name = 'issue_refund' AND s.status = 'committed';

-- spend per agent per day
SELECT agent_name, date_trunc('day', created_at) AS day, sum(cost_usd), count(*)
FROM agentsql.runs WHERE parent_run_id IS NULL GROUP BY 1, 2 ORDER BY 2 DESC;
```

**Step statuses:** `proposed` → `allowed` → `running` → `committed`; or `blocked` (by a policy; the agent saw why), `awaiting_approval`, `failed`, `cancelled`.

**Run statuses:** `runnable`, `running`, `waiting` (on an approval, a subagent or a question), `succeeded`, `failed`, `budget_exceeded`, `timed_out`, `cancelled`.

## In Studio

- **Runs**: filter and open any run: the timeline, subagents, approvals and cost.
- **Feed**: finished runs as they come in.
- **Inbox**: approvals, questions, failures.
- **Usage**: spend and tokens by day and agent.
- **Context graph → Why**: the decisions behind a step, and what informed each.

## Live

`LISTEN agentsql_events` gets every message, step and run change as it commits.

## Why it works this way

Because every request, step, decision, approval and cost is a row in the database, you don't need a separate logging or monitoring product to answer "what happened?": it's a query, and it can be joined with your own business data ("every refund the agent issued, with the customer it went to").
