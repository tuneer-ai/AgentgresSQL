# Your first agent

In this page you build a small support agent that looks up orders and issues refunds, with a rule that large refunds wait for a person. It takes about ten minutes. Everything is SQL; run it in psql through [agentsql-proxy](install.md#4-native-sql-from-any-client-optional), or in Studio's SQL console started with `--proxy`.

You need: the schema installed (`agentsql migrate`), an executor running (`agentsql executor --db …`, or Studio with `--executor`), and a model key in the executor's environment.

## 1. Your data

Agents work with your data through tools, so start with ordinary tables:

```sql
CREATE TABLE orders  (id text PRIMARY KEY, customer text, amount numeric, status text DEFAULT 'delivered');
CREATE TABLE refunds (id serial PRIMARY KEY, order_id text REFERENCES orders, amount numeric, reason text, at timestamptz DEFAULT now());
INSERT INTO orders VALUES ('A-1042', 'Ada', 42), ('A-2001', 'Ada', 900);
```

## 2. A model

```sql
CREATE MODEL claude PROVIDER anthropic WITH (name = 'claude-sonnet-5-5') SECRET 'env:ANTHROPIC_API_KEY';
```

## 3. Tools

A SQL tool's body is a query. `:order_id` is bound from the agent's arguments as a parameter, never pasted into the text.

```sql
CREATE TOOL get_order KIND sql
  PARAMS (order_id text DESCRIPTION 'Order ID, like A-1042')
  DESCRIPTION 'Look up an order: customer, amount, status'
  AS $$SELECT id, customer, amount, status FROM orders WHERE id = :order_id$$;

CREATE TOOL issue_refund KIND sql
  PARAMS (order_id text, amount numeric, reason text)
  DESCRIPTION 'Refund an order (all or part of its amount)'
  AS $$INSERT INTO refunds (order_id, amount, reason) VALUES (:order_id, :amount, :reason) RETURNING id$$
  WITH (side_effect = write);
```

SQL tools are read-only unless you say `side_effect = write`: a read tool that tries to write fails.

## 4. The agent

```sql
CREATE AGENT support MODEL claude
  TOOLS (get_order, issue_refund)
  INSTRUCTIONS 'You help customers with their orders. Look the order up before doing anything.
Refund a damaged or missing order in full. Never refund more than the order amount.'
  OUTPUT (decision text CHECK IN ('refunded', 'declined', 'need_info'),
          reply text DESCRIPTION 'What you tell the customer')
  WITH (max_steps = 10, budget_usd = 0.25);
```

`OUTPUT` is the shape of the final answer: the database checks it and sends a wrong one back to the model to fix. A `reply` field is what a chat shows.

## 5. A rule

```sql
CREATE POLICY refund_cap ON TOOL issue_refund
  CHECK (:amount <= 500 OR approval_granted())
  ELSE REQUIRE APPROVAL FROM finance WITHIN '4 hours'
  MESSAGE 'Refunds over $500 need finance approval';
```

The check runs inside Postgres every time the agent proposes `issue_refund`, before anything happens.

## 6. Run it

```sql
RUN AGENT support WITH INPUT 'Order A-1042 arrived broken, can I get a refund?';
SHOW RUNS LIMIT 1;           -- status: running, then succeeded
SHOW RUN '<run_id>';         -- every step: what it called, with what, and what came back
```

Now a large one:

```sql
RUN AGENT support WITH INPUT 'Order A-2001 never arrived';
SHOW APPROVALS;              -- refund_cap is waiting, with the arguments the agent proposed
APPROVE APPROVAL '<approval_id>' BECAUSE 'Carrier confirmed the loss';
```

While it waits, the run holds no executor and costs nothing. Approving re-checks the step and the run carries on. Denying blocks the step; the agent sees your reason and answers accordingly.

## 7. Chat with it

```bash
agentsql chat support --db "$DB" --no-executor
```

Or open Studio, choose **support** on the home page, and ask. Approvals show up in the chat and in the **Inbox**.

## What you have

- Every action the agent took is a row in `agentsql.steps`, with the policy decisions on it.
- The refund over $500 can't happen without someone in `finance` approving, whatever the model is told.
- The answer always has the shape you asked for.

Next, the [cookbook](../cookbook/index.md) shows how to call APIs, use MCP servers and your connected apps, add memory, test with evals, build apps, and more.
