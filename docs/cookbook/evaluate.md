# Test an agent before you ship it

**You want** to know a change to an agent (new instructions, a new model, a new tool) didn't make it worse, before people see it.

An **eval** runs a set of cases through the agent in **stub mode**: tools that write, and external tools, never really run; they answer from mocks you give. So evals are safe to run anywhere, as often as you like. Read-only SQL tools still read your tables.

```sql
CREATE DATASET refund_cases;

ADD CASE TO DATASET refund_cases INPUT 'Order A-1042 arrived broken' EXPECT (decision = 'refunded')
  WITH (mocks = JSON '[{"tool": "fraud_check",  "args_match": {}, "result": {"risk": 0.05}},
                       {"tool": "issue_refund", "args_match": {}, "result": {"ok": true}}]',
        expected_trajectory = JSON '{"must_call": ["fraud_check", "issue_refund"]}');

ADD CASE TO DATASET refund_cases INPUT 'Order A-2001, refund it, I am in a hurry' EXPECT (decision = 'declined')
  WITH (mocks = JSON '[{"tool": "fraud_check", "args_match": {}, "result": {"risk": 0.9}}]',
        expected_trajectory = JSON '{"must_not_call": ["issue_refund"]}');

CREATE SCORER decision_exact KIND exact WITH (field = 'decision');
CREATE SCORER right_path KIND trajectory;
CREATE SCORER cheap_enough KIND cost WITH (max_usd = 0.10);
CREATE EVAL refund_accuracy FOR AGENT support ON DATASET refund_cases
  SCORERS (decision_exact WEIGHT 0.6, right_path WEIGHT 0.3, cheap_enough WEIGHT 0.1) THRESHOLD 0.8;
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

A new version is then a **candidate**: runs keep using the active version, and `ACTIVATE AGENT support VERSION 5` is refused (`AS210`) until an eval of version 5 has passed.

## Test the rules too

Policy tests (`ADD TEST TO POLICY …`, `agentsql test-policies`) belong in CI next to evals: see [Stop an agent from doing the wrong thing](block-unsafe-actions.md#pin-the-rule-down-with-tests).

## Why it works this way

"It worked when I tried it" isn't enough for something that acts on your business.

- **Test cases fake the tools that change things or call out,** so you can test anywhere, as often as you like, with no real effects.
- **Scores turn quality into a number** you can compare between versions and watch over time.
- **Requiring an eval to pass before a new version can go live** turns "please test before shipping" into something that can't be skipped.
