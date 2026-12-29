# Rules and proofs: conclusions the database works out

**In one sentence:** you declare what matters and the rules it follows, tools report the facts, and the database, not the model, works out what follows, with a proof you can open.

## Why it exists

Ask a model "can we deploy checkout?" and it reads what it remembers and concludes something. Often that's right. But when the answer depends on a chain (checkout needs payments, payments needs the ledger, the ledger is down), a model can skip a step, and nothing shows that it did.

Rules move that last part out of the model. The model understands the question and explains the answer. The conclusion comes from the database, and it is one of these:

| Verdict | Means |
|---|---|
| **proven** | It follows from facts that a trusted tool or a person verified |
| **supported** | It follows, but from something nobody verified, or something out of date |
| **contradicted** | What is known says otherwise, or disagrees with itself |
| **unknown** | It doesn't follow, and it isn't ruled out. **Not the same as no** |

"Proven" means it follows from the facts, not that the facts are right. That's why a proof always shows them.

## An example

```sql
-- what matters
CREATE PREDICATE service (subject service) IN ops;
CREATE PREDICATE depends_on (subject service, object service) IN ops MANY ALSO CALLED ('relies on');
CREATE PREDICATE status (subject service, object text CHECK IN ('up', 'down')) IN ops FRESH FOR '5 minutes';
CREATE PREDICATE health_checked (subject service) IN ops FRESH FOR '5 minutes';
CREATE PREDICATE needs (subject service, object service) IN ops MANY;
CREATE PREDICATE at_risk (subject service) IN ops CLOSED WHEN health_checked;
CREATE PREDICATE deployable (subject service) IN ops;

-- what follows
CREATE INFERENCE RULE needs_direct  IN ops AS $$ needs(X, Y) :- depends_on(X, Y) $$;
CREATE INFERENCE RULE needs_through IN ops AS $$ needs(X, Z) :- needs(X, Y), depends_on(Y, Z) $$;
CREATE INFERENCE RULE risk          IN ops AS $$ at_risk(X) :- needs(X, Y), status(Y, 'down') $$;
CREATE INFERENCE RULE can_deploy    IN ops AS $$ deployable(X) :- service(X), not at_risk(X) $$;

-- where the facts come from
MAP TOOL check_health TO FACTS IN ops SUBJECT :name (health_checked = true, status = '$.status');

PROVE at_risk('checkout') IN ops;
```

The verdict is `proven`, with this proof:

```
at_risk(checkout)  verified, by rule risk
  needs(checkout, ledger)  verified, by rule needs_through
    needs(checkout, payments)  verified, by rule needs_direct
      depends_on(checkout, payments)  verified fact, 2026-12-24 09:12
    depends_on(payments, ledger)  verified fact, 2026-12-24 09:12
  status(ledger, down)  verified fact, 2026-12-24 09:15
```

Read a rule from left to right as "this holds when all of these hold". Names that start with a capital stand for anything. Two rules with the same conclusion mean "or".

## Where facts come from decides what they can prove

| Trust | From |
|---|---|
| **verified** | A tool you mapped with `MAP TOOL`, or a person who may change the scope (`REMEMBER`, `CONFIRM FACT`) |
| **stated** | Another person's `REMEMBER` |
| **inferred** | What an agent remembers, or notices in a conversation |

A conclusion is only as trusted as its weakest fact. So a web page that talks an agent into remembering "the health check passed" proves nothing. A less trusted fact also can't replace a more trusted one.

`FRESH FOR` makes a fact go out of date. An old "down" still counts against a deployment until something newer replaces it. An old "health check passed" no longer counts for it.

A mapping is a promise. In the example, `at_risk` looks at everything a service needs, so `check_health` must have looked at all of that before it reports `health_checked`.

## Saying "not"

Not knowing that something is wrong isn't knowing that it's fine. `not at_risk(X)` therefore works only because `at_risk` is `CLOSED WHEN health_checked`: a service nobody checked is unknown, not deployable.

## Things that can't be

```sql
CREATE INFERENCE RULE retired_not_live IN ops AS $$ contradiction(X) :- lifecycle(X, 'retired'), serves(X, Y) $$;
SHOW RULE PROBLEMS IN ops;
```

While the facts about something contradict each other, nothing about it counts as proven. `SHOW RULE PROBLEMS` lists each clash, plus tool results that couldn't be read and names that may be one thing written two ways. Rules treat two names as one only when a person says so: `ALIAS ENTITY 'billing svc' AS 'billing-service' IN ops`.

## Requiring a proof before an action

```sql
CREATE POLICY deploy_only_when_safe ON TOOL deploy_service USING RULES IN ops
  CHECK (proven('deployable', :service))
  MESSAGE 'Deploy only what is proven safe';
```

If the check fails, the agent is told what is missing, so it can go and get it. Rules that take too long or can't run deny the action. The proof is kept, so you can see later why an action was allowed, even after the facts change.

## In agents

An agent whose memory scope declares predicates gets a `prove` tool. With `check_claims`, its answers also list the statements they make about those predicates, and each is checked before the answer goes out. A contradicted one goes back to the agent. In Igloo, the others are marked in the answer, and a mark opens the proof. Only listed statements are checked, never the rest of the answer.

Pingu has both, and they start working when its scope has predicates.

## Suggested rules

With `propose_rules` (on for Pingu), an agent can suggest a rule. When the same kind of statement keeps coming up unproven, a model is also asked for a rule that would settle it. A suggestion changes nothing until a person approves it, and it shows what it would have concluded from past facts and how often that was wrong.

```sql
SHOW INFERENCE RULES IN ops;
APPROVE INFERENCE RULE down_is_risk IN ops;
DENY INFERENCE RULE all_gold IN ops BECAUSE 'not all of them';
```

## Tests

A rule's tests, and those of policies that rest on it, must pass before a change is saved.

```sql
ADD TEST TO INFERENCE RULE risk IN ops
  GIVEN (needs('a', 'b'), status('b', 'down'), service('c')) EXPECT (at_risk('a'), not at_risk('c'));
TEST INFERENCE RULES IN ops;
```

## Good to know

- **It needs rules.** Without predicates and rules, nothing changes.
- **Rules are part of your policies.** Changing one takes `ALTER` on the memory scope, and a rule that a policy rests on can't be dropped.
- **Limits:** 100,000 facts and conclusions, 200 rounds and 5 seconds per scope, and 6 premises per rule. [Options](../options-and-errors.md#memory-scope-options-for-rules).
- Conclusions are worked out again only after something changed. On a laptop-sized database, that takes about 0.3 seconds for 1,000 services with 2,000 dependencies.

**Related:** [policies](policies.md) · [facts and the context graph](context-graph.md) · [the statements](../native-sql.md#predicates-rules-and-proofs) · [the design](../design/21-neurosymbolic-reasoning.md)
