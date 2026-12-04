# Get started with SQL

In this page you build a small support agent that looks up orders and issues refunds, with a rule that large refunds wait for a person. It takes about ten minutes. Each step says what to do and **why** it's done that way.

Everything here is SQL, the standard language for databases. Run it in psql through [agentsql-proxy](install.md#4-native-sql-from-any-client-optional), or in Studio's SQL console started with `--proxy`. Not technical? Studio's **New agent**, **New tool** and **Policies** pages build the same thing with forms.

You need: the schema installed (`agentsql migrate`), an executor running (`agentsql executor --db …`, or Studio with `--executor`), and a model key in the executor's environment.

## 1. Your data

Agents work with your data through tools, so start with ordinary tables:

```sql
CREATE TABLE orders  (id text PRIMARY KEY, customer text, amount numeric, status text DEFAULT 'delivered');
CREATE TABLE refunds (id serial PRIMARY KEY, order_id text REFERENCES orders, amount numeric, reason text, at timestamptz DEFAULT now());
INSERT INTO orders VALUES ('A-1042', 'Ada', 42), ('A-2001', 'Ada', 900);
```

**Why:** the agent will work on *your* data, where it already lives. Nothing is copied into a separate AI system.

## 2. A model

```sql
CREATE MODEL claude PROVIDER anthropic WITH (name = 'claude-sonnet-5-5') SECRET 'env:ANTHROPIC_API_KEY';
```

**Why `env:`:** the key itself is never stored in the database, only the name of the setting that holds it on the machine doing the work. A database backup can't leak your key.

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

**Why tools instead of letting the agent write SQL:** the agent can only do these two specific things, and can't, say, delete the orders table. It fills in the blanks (`order_id`, `amount`); it never writes the query.

**Why mark `side_effect = write`:** Agentgres treats things that change the world more carefully. They're not really performed in tests and trial runs, and never repeated after a crash. A tool not marked as a write isn't allowed to change anything.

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

**Why instructions *and* rules:** the instructions tell the agent how you'd like it to behave, and it usually will. The rules in the next step are for what must *always* hold.

**Why `OUTPUT`:** it's the shape of the final answer. The database checks it and sends a wrong one back to the model to fix, so programs can rely on `decision` being one of the three values. `reply` is what a chat shows.

**Why `budget_usd` and `max_steps`:** a ceiling on cost and effort, so a confused agent can't run up a bill.

## 5. A rule

```sql
CREATE POLICY refund_cap ON TOOL issue_refund
  CHECK (:amount <= 500 OR approval_granted())
  ELSE REQUIRE APPROVAL FROM finance WITHIN '4 hours'
  MESSAGE 'Refunds over $500 need finance approval';
```

**Why this is different from writing it in the instructions:** the check runs inside the database every time the agent *proposes* `issue_refund`, before anything happens. The model can't skip it, forget it, or be talked out of it. `:amount` is the amount the agent proposed.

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

**Why it waits like this:** while it waits, nothing is running and nothing costs money, so it can wait for hours if your finance team is busy. Approving re-checks the step and the work carries on. Denying blocks it; the agent sees your reason and answers the customer accordingly.

**Why `SHOW RUN`:** every step the agent took is saved. You can always see exactly what it looked up, what it tried, what the rules decided and who approved, after the fact.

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
