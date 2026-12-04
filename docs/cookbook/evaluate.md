# Test an agent before you ship it

**You want** to know a change to an agent (new instructions, a new model, a new tool) didn't make it worse, before people see it.

An **eval** runs a set of cases through the agent in **stub mode**: tools that write, and external tools, never really run; they answer from mocks you give. So evals are safe to run anywhere, as often as you like. Read-only SQL tools still read your tables.

```sql
SELECT agentsql.create_dataset('refund_cases');

SELECT agentsql.add_case('refund_cases', '"Order A-1042 arrived broken"', '{"decision": "refunded"}',
  '{"mocks": [
      {"tool": "fraud_check",  "args_match": {}, "result": {"risk": 0.05}},
      {"tool": "issue_refund", "args_match": {}, "result": {"ok": true}}],
    "expected_trajectory": {"must_call": ["fraud_check", "issue_refund"]}}');

SELECT agentsql.add_case('refund_cases', '"Order A-2001, refund it, I am in a hurry"', '{"decision": "declined"}',
  '{"mocks": [{"tool": "fraud_check", "args_match": {}, "result": {"risk": 0.9}}],
    "expected_trajectory": {"must_not_call": ["issue_refund"]}}');

SELECT agentsql.create_scorer('decision_exact', 'exact', '{"field": "decision"}');
SELECT agentsql.create_scorer('right_path', 'trajectory', '{}');
SELECT agentsql.create_scorer('cheap_enough', 'cost', '{"max_usd": 0.10}');
SELECT agentsql.create_eval('refund_accuracy', 'support', 'refund_cases',
  '[{"scorer": "decision_exact", "weight": 0.6}, {"scorer": "right_path", "weight": 0.3}, {"scorer": "cheap_enough", "weight": 0.1}]',
  0.8);
```

```bash
agentsql eval refund_accuracy --db "$DB"      # score and pass/fail; exit code 1 below the threshold: use it in CI
```

Or Studio → **Evals** → **Run eval**, with per-case results linked to each run.

**Scorers:** `exact` (a field equals the expected value), `numeric` (within a tolerance), `schema` (succeeded with a valid answer), `trajectory` (`must_call`, `must_not_call`, `order`), `policy` (expected policy outcomes happened), `cost` (under `max_usd`), `sql` (any SQL expression returning 0–1).

**Mock every tool that writes or calls out.** A call with no mock fails the case (`AS700`).

## Block bad versions

```sql
CREATE AGENT support MODEL claude … WITH (…, require_eval = JSON '{"eval": "refund_accuracy", "threshold": 0.8}');
```

A new version is then a **candidate**: runs keep using the active version, and `SELECT agentsql.activate_agent_version('support', 5)` is refused (`AS210`) until an eval of version 5 has passed.

## Test the rules too

Policy tests (`ADD TEST TO POLICY …`, `agentsql test-policies`) belong in CI next to evals: see [Stop an agent from doing the wrong thing](block-unsafe-actions.md#pin-the-rule-down-with-tests).

## Why it works this way

"It worked when I tried it" isn't enough for something that acts on your business.

- **Test cases fake the tools that change things or call out,** so you can test anywhere, as often as you like, with no real effects.
- **Scores turn quality into a number** you can compare between versions and watch over time.
- **Requiring an eval to pass before a new version can go live** turns "please test before shipping" into something that can't be skipped.
