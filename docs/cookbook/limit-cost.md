# Limit what agents spend

**You want** a ceiling on cost, per run and over time.

## Per run

```sql
CREATE AGENT researcher MODEL claude TOOLS (…) INSTRUCTIONS '…'
  WITH (budget_usd = 0.50, timeout = '20 minutes', max_steps = 30);

RUN AGENT researcher WITH INPUT 'Compare the three vendors' WITH (budget_usd = 2);   -- this run only

ALTER AGENT researcher SET BUDGET 5;      -- change it later: a new version with only the budget changed
ALTER AGENT researcher SET BUDGET NONE;   -- no limit per run
```

Changing the budget needs `ALTER` on the agent, and an agent that requires an eval gets the change as a candidate version, like any other. Updating an agent from a template or bundle (Pingu included) keeps the budget you set here. In Igloo, use **Change** next to *Budget per run* on the agent's page.

Spend is added up across the run and its subagents. When the budget is reached, further steps are blocked and the run ends `budget_exceeded`.

## Per day, week or month

```sql
CREATE BUDGET research_daily FOR AGENT researcher LIMIT 25 PER DAY;
CREATE BUDGET tenant_monthly FOR TENANT LIMIT 500 PER MONTH ON EXCEED WARN;
```

Checked when a run starts: `deny` refuses new runs over the limit; `warn` lets them start and records it.

## Make the numbers right

Set prices on each model, so budgets and reports use real costs:

```sql
CREATE MODEL claude PROVIDER anthropic WITH (name = 'claude-sonnet-5-5', price_in_per_mtok = 3, price_out_per_mtok = 15)
  SECRET 'env:ANTHROPIC_API_KEY';
```

## Spend less

- **Reuse plans.** With memory, similar requests follow a remembered plan with fewer model calls: [Let agents learn](learn-from-runs.md).
- **Return less from tools.** Every result is sent again on later turns. Use `select`, `LIMIT` and `max_result_bytes`.
- **Cheaper models for side work:** `reviewer_model` for reviews, a cheap model for subagents.
- **Tool search** keeps long tool lists out of every prompt (on automatically past 15 tools).

## Watch it

```sql
SELECT agent_name, date_trunc('day', created_at) AS day, sum(cost_usd), count(*)
FROM agentsql.runs WHERE parent_run_id IS NULL GROUP BY 1, 2 ORDER BY 2 DESC;
```

Or Studio → **Usage**.

## Why it works this way

Agents spend money on every model call, and a confused agent can loop. Limits turn a possible surprise bill into a known ceiling.

- **Per-run budgets** stop one runaway task.
- **Daily or monthly budgets** stop a flood of tasks.
- **The budget is checked by the gate,** like any rule, so the agent can't keep going after it's reached.
