# Let an agent query and update your tables

**You want** an agent to look things up in your database, and maybe change a few things, without giving it free rein over SQL.

Give it **SQL tools**: each is one query you write, with typed parameters. The agent fills in the parameters; it never writes SQL.

```sql
CREATE TOOL find_customer KIND sql
  PARAMS (email text DESCRIPTION 'The customer''s email address')
  DESCRIPTION 'Find a customer by email: id, name, plan, signup date'
  AS $$SELECT id, name, plan, created_at FROM customers WHERE lower(email) = lower(:email)$$;

CREATE TOOL open_invoices KIND sql
  PARAMS (customer_id int, limit_rows int OPTIONAL)
  DESCRIPTION 'Unpaid invoices of a customer, oldest first'
  AS $$SELECT id, amount, due_on FROM invoices WHERE customer_id = :customer_id AND paid_at IS NULL
       ORDER BY due_on LIMIT coalesce(:limit_rows, 20)$$;

CREATE TOOL change_plan KIND sql
  PARAMS (customer_id int, plan text CHECK IN ('free', 'pro', 'team'))
  DESCRIPTION 'Move a customer to another plan'
  AS $$UPDATE customers SET plan = :plan WHERE id = :customer_id RETURNING id, plan$$
  WITH (side_effect = write);

CREATE AGENT account_helper MODEL claude TOOLS (find_customer, open_invoices, change_plan)
  INSTRUCTIONS 'You answer questions about customer accounts. Always find the customer first.';
```

## How it works

- `:email`, `:customer_id` are bound as **parameters**, never pasted into the query, so there's no SQL injection.
- A tool is **read-only** unless it says `side_effect = write`: a read tool that tries to write fails, because it runs in a read-only transaction.
- `CHECK IN (…)` is an enum: the model sees the allowed values, and anything else is rejected before the query runs.
- `OPTIONAL` parameters may be left out (they're NULL).
- Types: `text`, `int`, `numeric`, `boolean`, `jsonb`, and arrays like `text[]`.
- Results are capped at 32 KB before the model sees them (`max_result_bytes`). Return the columns the agent needs and use `LIMIT`.

## Variations

- **Guard the write with a policy**, e.g. only downgrades without approval: see [Require approval](require-approval.md).
- **Several statements, or logic:** write a SQL function and call it from the tool's body.
- **Rows each person may see:** use an [app entity](build-an-app.md), whose actions run with row-level security for the person who asked.


## Why it works this way

Letting a model write its own SQL against your database is tempting and dangerous: one bad query can read what it shouldn't or change what it mustn't. So instead you write each query once, and the agent only chooses *which* one to use and fills in the values.

- **The values are passed separately from the query** (as parameters), so nothing the agent types can change what the query does. That's what rules out "SQL injection".
- **Read and write are kept apart** because they carry different risks. A read can be retried, tried out and tested freely; a write changes your business. Making writes opt-in means a forgotten label fails safe.
- **Enums (`CHECK IN`)** turn "please use one of these values" into "only these values are possible".

See also: [Writing tools](../tools.md).
