# Get answers in a fixed shape

**You want** an agent's answer as data a program can act on: a decision from a fixed list, numbers, an ID.

```sql
CREATE AGENT triage MODEL claude TOOLS (get_ticket, similar_tickets)
  INSTRUCTIONS 'Triage the support ticket: how urgent it is, which team owns it, and why.'
  OUTPUT (priority text CHECK IN ('p0', 'p1', 'p2', 'p3'),
          team text CHECK IN ('billing', 'auth', 'platform', 'other'),
          duplicate_of int OPTIONAL,
          reason text DESCRIPTION 'One sentence: why this priority and team');

RUN AGENT triage WITH INPUT (SELECT to_jsonb(t) FROM tickets t WHERE id = 7);
SELECT output->>'priority', output->>'team' FROM agentsql.runs WHERE run_id = '<run_id>';
```

## How it works

- The answer is checked in the database: required fields, types and enums. A wrong answer goes back to the model to fix; it never reaches you.
- **Use enums** for anything a program will act on.
- **Add a `reply` (or `answer`, `message`) field** for agents people chat with: that's what the chat shows and streams.

## Check answers against your data

`checks` are test-like conditions on every final answer: SQL expressions over `:output`, or JavaScript in the sandbox.

```sql
CREATE AGENT quarter_report MODEL claude TOOLS (sales_total) INSTRUCTIONS 'Report the quarter''s total sales.'
  OUTPUT (total numeric, summary text)
  WITH (checks = JSON '[{"name": "matches_ledger",
                         "sql": "(:output->>''total'')::numeric = (SELECT sum(amount) FROM ledger WHERE quarter = 4)",
                         "message": "total must equal the ledger sum"}]');
```

A failing check is sent back to the model with its message, so it corrects itself.

Also: `self_check` has the model review its answer against the task and the tool results before proposing it. See [Plan and check its work](plan-and-check.md).

## Why it works this way

An answer in prose is fine for a person, but a program needs to know *for sure* that `priority` is one of four values.

- **The shape is checked in the database,** like the rules, so a wrong answer can't slip through: it goes back to the model to fix.
- **Checks against your data** catch the answer that's well-formed but wrong ("the total is $41,200" when the ledger says $41,800), and let the model correct it before you ever see it.
