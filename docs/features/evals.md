# Evals: testing agents before people rely on them

**In one sentence:** an eval runs a set of example requests through an agent, safely, and gives the result a score, so you know whether a change made the agent better or worse before anyone depends on it.

## Why it exists

You will change your agents: better instructions, a newer or cheaper model, a new tool. Each change can fix one thing and quietly break another. With ordinary software you'd run tests; agents need tests too, but two things make them different:

- **Agents act.** Testing a refund agent shouldn't refund anyone. So tests must run without real effects.
- **Agents aren't exact.** The same request can be worded differently in the answer every time. So you test what matters ("did it decide *refunded*?", "did it check for fraud first?"), not the exact words, and you get a score rather than pass/fail per line.

**What you get:** a number for each version of an agent ("version 4 scores 0.92, version 5 scores 0.77"), the cases it got wrong, and the option to stop a worse version from going live.

## How it works

An eval has three parts:

| Part | What it is | Example |
|---|---|---|
| **Dataset** | Example requests, each with what you expect | "Order A-1042 arrived broken" → `decision` should be `refunded`, and it must call `get_order` and `issue_refund` |
| **Scorers** | How to judge each answer, from 0 to 1 | "the `decision` field equals the expected one"; "it called the tools it should, in order" |
| **Eval** | Which agent, which dataset, which scorers with what weights, and the passing score | `support` on `refund_cases`, 70% decision + 30% path, pass at 0.8 |

When you run it, each case is run **in stub mode**:

- **Tools that change things, and tools that call outside, don't really run.** They answer from **mocks** you give in the case ("`issue_refund` returns `{id: 1}`"). Nothing is refunded, emailed or deployed.
- **Read-only SQL tools still run** against your tables, so the agent sees realistic data.
- **Policies still apply**, so you also test that the rules hold.

Each case gets a score from each scorer; the eval's score is the weighted average; it **passes** if it reaches the threshold.

### Scorers

| Kind | Scores 1 when… |
|---|---|
| `exact` | A field of the answer equals the expected value |
| `numeric` | A number is within a tolerance of the expected one |
| `schema` | The run succeeded with a valid answer |
| `trajectory` | It called the tools it must (`must_call`), not the ones it mustn't (`must_not_call`), in the right `order` |
| `policy` | The expected policy outcomes happened (for example, a big refund asked for approval) |
| `cost` | It cost less than `max_usd` |
| `sql` | Any SQL expression you write returns a score from 0 to 1 |

## In Studio

**Evals** has three tabs: **Evals**, **Datasets** and **Scorers**.

1. **Datasets → New dataset**, then **Add case**: the request, the expected answer fields, mocks for the tools that change things, and the tools it must or must not call.
2. **Scorers → New scorer**: pick a kind and its settings.
3. **Evals → New eval**: the agent, the dataset, the scorers with weights, and the passing score.
4. Open the eval and click **Run eval**.

The eval page shows each run with its version, score, pass or fail, the score by scorer, and the cost. Each case links to its run, so you can see exactly what the agent did on the ones it got wrong:

![An eval run: version 1 scored 0.767 against a threshold of 0.8, so it failed; right_path scored 1.00 and decision_exact 0.67](../guide/images/studio-evals.png)

This screenshot is a real failure, and a typical one: the agent always took the right path (`right_path` 1.00), but got one decision of three wrong (`decision_exact` 0.67), so the weighted score of 0.77 is below 0.8.

## In SQL

```sql
SELECT agentsql.create_dataset('refund_cases');

-- input, expected answer, and options: mocks, expected_trajectory, expected_policy, tags, weight
SELECT agentsql.add_case('refund_cases', '"Order A-1042 arrived broken"', '{"decision": "refunded"}',
  '{"mocks": [{"tool": "issue_refund", "args_match": {}, "result": [{"id": 1}]}],
    "expected_trajectory": {"must_call": ["get_order", "issue_refund"]}}');
SELECT agentsql.add_case('refund_cases', '"Order A-2001 never arrived"', '{"decision": "declined"}',
  '{"mocks": [{"tool": "issue_refund", "args_match": {}, "result": [{"id": 2}]}]}');

SELECT agentsql.create_scorer('decision_exact', 'exact', '{"field": "decision"}');
SELECT agentsql.create_scorer('right_path', 'trajectory', '{}');
SELECT agentsql.create_scorer('cheap_enough', 'cost', '{"max_usd": 0.05}');

SELECT agentsql.create_eval('refund_accuracy', 'support', 'refund_cases',
  '[{"scorer": "decision_exact", "weight": 0.6}, {"scorer": "right_path", "weight": 0.3}, {"scorer": "cheap_enough", "weight": 0.1}]',
  0.8);
```

```bash
agentsql eval refund_accuracy --db "$DB"     # prints the score; exit code 1 below the threshold
```

### Build a dataset from real requests

Instead of inventing cases, turn real runs into cases, with their actual inputs and answers as the expected result, then edit the ones that were wrong:

```sql
SELECT agentsql.dataset_from_runs('refund_cases', $$agent_name = 'support' AND status = 'succeeded' AND created_at > now() - interval '7 days'$$);
```

## Stop a worse version from going live

```sql
CREATE AGENT support MODEL claude … WITH (…, require_eval = JSON '{"eval": "refund_accuracy", "threshold": 0.8}');
```

With `require_eval`, saving a new version of the agent makes it a **candidate**: people keep getting the current version. Activating the candidate (Studio: the agent's **Versions**; SQL: `agentsql.activate_agent_version('support', 5)`) is refused until an eval of that version has passed.

**Why make it a rule?** "Please run the tests before you ship" is easy to forget under pressure. A rule in the database can't be forgotten.

## Put it in CI

```bash
agentsql test-policies --db "$DB"            # the rules still decide what their tests say
agentsql eval refund_accuracy --db "$DB"      # the agent still scores well enough
```

Both exit with code 1 on failure, so they can block a merge or a deploy.

## Good practice

- **Mock every tool that changes something or calls outside.** In stub mode, a call with no mock fails the case (error `AS700`), and the score drops for the wrong reason.
- **Start small:** five to ten cases that cover the main paths (refund, decline, escalate, missing order) beat fifty similar ones.
- **Add a case for every mistake** you see in real use, so it can't come back.
- **Score what matters** with `exact` and `trajectory`; add `cost` so a "better" version isn't twice as expensive.
- **Compare models cheaply:** run the same eval with the agent on a cheaper model and see what you'd lose.

## Common questions

**Does running an eval cost money?** Model calls, yes (each case is a real model call). Tools, no: they're mocked or read-only.

**Does an eval teach memory?** No. Only real (live) runs teach memory.

**How is this different from shadow runs?** Evals use cases you wrote, with expected answers, and give a score. [Shadow runs](../cookbook/shadow-and-replay.md) use real requests, with no expected answer, and show what the agent *would* have changed.

Reference: [Functions: evals](../sql-reference.md#evals) · Recipe: [Test before you ship](../cookbook/evaluate.md)
