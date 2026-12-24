# 21 — Neurosymbolic reasoning: rules, proofs and checked answers

Status: phases 1–4 are built (Dec 2026), and this document describes them as built. Phase 5 is a separate design. The
evals of §13 exist but haven't been run with a real model, so whether proofs make Pingu's answers better isn't known yet.
For use, see [Rules and proofs](../features/reasoning.md). Builds on memory ([07-memory.md](07-memory.md)), the context graph
([19-context-graph.md](19-context-graph.md)), policies ([06-policy-governance.md](06-policy-governance.md)) and grants
([16-grants.md](16-grants.md)).

## 1. Summary

Pingu has symbols (typed facts, a graph, plans, policies) but no symbolic reasoning. The model draws every conclusion
from them, and nothing can check whether a conclusion follows.

This design adds an **inference engine inside the database**:

1. People declare the **predicates** that matter and write **rules** over them.
2. The database **derives** what follows from the stored facts, and keeps the **proof**.
3. Pingu **asks** the database instead of guessing, and its claims are **checked** against what can be proven.
4. **Policies** can require a proof before a tool runs.

The model still understands the request, picks what to ask, and explains the answer. It no longer decides whether a
conclusion follows from the rules.

This is the core thesis (01, 02) applied to conclusions. Today the database guarantees what an agent may *do*. After
this, it also guarantees what an agent may call *proven*.

The **decisions** made on the way are in §15.

## 2. Example

A team wants Pingu to deploy services, but never one that depends on something that is down.

```sql
CREATE PREDICATE service (subject service) IN ops;
CREATE PREDICATE depends_on (subject service, object service) IN ops MANY;
CREATE PREDICATE status (subject service, object text CHECK IN ('up', 'down')) IN ops FRESH FOR '5 minutes';
CREATE PREDICATE health_checked (subject service) IN ops FRESH FOR '5 minutes';
CREATE PREDICATE needs (subject service, object service) IN ops MANY;
CREATE PREDICATE at_risk (subject service) IN ops CLOSED WHEN health_checked;
CREATE PREDICATE deployable (subject service) IN ops;

CREATE INFERENCE RULE needs_direct IN ops AS $$ needs(X, Y) :- depends_on(X, Y) $$;
CREATE INFERENCE RULE needs_through IN ops AS $$ needs(X, Z) :- needs(X, Y), depends_on(Y, Z) $$;
CREATE INFERENCE RULE risk_from_dependency IN ops AS $$ at_risk(X) :- needs(X, Y), status(Y, 'down') $$;
CREATE INFERENCE RULE can_deploy IN ops AS $$ deployable(X) :- service(X), not at_risk(X) $$;

CREATE POLICY deploy_only_when_safe ON TOOL deploy_service BEFORE CALL
  USING RULES IN ops
  CHECK (proven('deployable', :service))
  MESSAGE 'Run check_health for this service first, and deploy only when nothing it depends on is down';
```

A person asks: *"Can we ship checkout?"*

| Step | Who | What happens |
|---|---|---|
| 1 | Pingu | Calls `check_health` for checkout. Its result becomes facts through a mapping (§6) |
| 2 | Pingu | Calls `prove('at_risk', 'checkout')` |
| 3 | Database | Answers *proven*, with the proof below |
| 4 | Pingu | "No. Checkout depends on payments, which depends on ledger, and ledger is down." The claim is marked proven |
| 5 | Pingu | If it calls `deploy_service` anyway, the policy blocks the call |

```
at_risk(checkout)  verified, by rule risk_from_dependency
  needs(checkout, ledger)  verified, by rule needs_through
    needs(checkout, payments)  verified, by rule needs_direct
      depends_on(checkout, payments)  verified fact from get_service, run 4f1c…, 2026-12-24 09:12
    depends_on(payments, ledger)  verified fact from get_service, run 4f1c…, 2026-12-24 09:12
  status(ledger, down)  verified fact from check_health, run 9a20…, 2026-12-24 09:15
```

## 3. Goals and non-goals

**Goals**

- G1. Conclusions that follow from facts and rules are computed by the database, not the model.
- G2. Every such conclusion has a proof that ends in facts, each with its source run and step.
- G3. Agents can ask for a verdict, and their claims are checked against it before an answer goes out.
- G4. Policies can depend on a proof, and fail closed when there isn't one.
- G5. Missing, stale or untrusted information can block a conclusion but never enable one.
- G6. Same SQL on PGlite and Postgres, with no extension.

**Non-goals for this design**

- Proving that free text is true. Only the claims an answer lists are checked (§9).
- Probabilistic inference. Confidence is carried along (§7) but isn't a probability.
- Reasoning about existence ("there is some owner we don't know"), or functions inside rules. Leaving both out is what
  guarantees that derivation finishes.
- Training a model on the rules. The model and the rules meet through tools and data only.

## 4. What exists, and what is missing

This was the starting point, checked against `main` at `d28f9c7` before anything was built.

| Need | Today | Gap |
|---|---|---|
| Hard rules on actions | Policies run in the `steps_gate` trigger, in a read-only subtransaction, and fail closed | They see the call and the run's steps, not conclusions from memory |
| Symbolic store | `memory.facts`, with provenance, validity, owner and confidence | **One value per subject and predicate.** A second `depends_on` replaces the first |
| Facts from tools | `memory.extract_facts` | Subjects are `order_id=A-1` and predicates `get_order.status`, so they can't be joined with other facts |
| Vocabulary | Extracted relation names are free text | `owns`, `owner of` and `owned by` are unrelated |
| Trust | `facts.source` is text passed by the caller of `upsert_fact` | Anyone with `WRITE` on the scope can write `source = 'tool'`; an agent's `remember` can replace what a tool reported |
| Same thing, two names | `same_as` from embeddings; keys drop punctuation | Fine for search, unsafe for proof: `C`, `C++` and `C#` all have the key `c` |
| Multi-step conclusions | `memory.context` walks edges and ranks them by score | The model reads lines of text and concludes by itself |
| Checked answers | The agent options `checks` and `self_check` | Pingu uses neither; it has only the built-in check that charts and diagrams draw |
| Why | `memory.why` shows what a decision had in view | What was in view isn't what entails it |

The first five had to be fixed for rules to be useful at all. They were most of Phase 1.

## 5. Architecture

```
          neural                                        symbolic (in the database)
┌───────────────────────────┐        ┌──────────────────────────────────────────────────────┐
│ request ─► Pingu          │        │  predicates (vocabulary)      inference rules        │
│   picks predicate         │ prove  │        │                            │ compiled to SQL│
│   and subject  ───────────┼───────►│        ▼                            ▼                │
│                           │        │  facts ──────────► derivation ─► derived facts       │
│   explains verdict  ◄─────┼────────┤    ▲   (trust, freshness,           + proofs         │
│   lists its claims  ──────┼───────►│    │    owner)                         │             │
│                           │ claims │    │                                   ▼             │
│ background extraction ────┼───────►│  mappings from tools        policies: proven(...)    │
│   proposes, never verifies│        │  (no model involved)        gate: steps_gate         │
└───────────────────────────┘        └──────────────────────────────────────────────────────┘
```

Three principles:

1. **The model proposes, the database concludes.** Whatever a model writes enters at the lowest usable trust.
2. **Doubt blocks, it never enables.** Every choice below about trust, freshness, negation and failure follows this.
3. **Rules are governed objects**, like policies: versioned, owned, tested before they are active, and granted.

## 6. Vocabulary and facts

### Predicates

A predicate is declared in a memory scope. Facts with undeclared predicates keep working exactly as today (stored,
searched, shown), but rules can't use them. So the vocabulary is open for remembering and closed for reasoning.

| Clause | Meaning |
|---|---|
| `(subject type, object type)` | Entity types; the object can also be `text`, `numeric` or `boolean`. With no object, it is a yes/no property. Allowed values match regardless of case |
| `MANY` | A subject can have several values. Without it, a new value replaces the old one, as today |
| `CHECK IN (…)` | The allowed values |
| `INVERSE OF p` | Stated either way, stored one way |
| `ALSO CALLED (…)` | Other names, which extraction and `REMEMBER` map to this one |
| `FRESH FOR 'interval'` | How long a fact stays usable as evidence (§7) |
| `CLOSED WHEN p` | `not` may be used on it, for subjects where `p` holds (§8) |

`memory.upsert_fact` consults the declaration: the name and direction are normalized, the value is checked, and a
`MANY` predicate adds a value instead of replacing one. The extraction prompt is given the scope's predicates, so the
model uses them; a relation that matches none is stored undeclared, as now.

### Facts from tools

The verified facts that rules need come from tool results, with no model in between. A mapping says how:

```sql
MAP TOOL get_service TO FACTS IN ops SUBJECT :name (
  service        = true,
  depends_on     = EACH '$.dependencies[*].name'
);
MAP TOOL check_health TO FACTS IN ops SUBJECT :name (
  health_checked = true,
  status         = '$.status'
);
```

- The mapping runs when the tool step commits, in the same transaction. It is all or nothing: a result that can't be read
  saves no facts, is listed in `SHOW RULE PROBLEMS`, and makes what the tool reported about that subject before `expired`.
- While a mapped tool's facts are out of date, its earlier result in the run isn't reused: calling it again really calls it.
- `EACH` replaces the subject's whole set of values, so a dependency that was removed disappears.
- Only `read` tools can be mapped. Creating a mapping takes `ALTER` on the scope and ownership of the tool.
- A tool that an agent built, or one that returns open web content (`web_fetch`, `web_search`, or any marked
  `sandbox = {open_web: true}`), can be mapped, but its facts are never `verified`.

In the example, `at_risk` looks at everything a service needs, so `check_health` must report on the whole dependency
tree before it reports `health_checked`. That is a promise made by the mapping's author, and the docs must say so.

### Identity

Rules join on a stricter key than search does: lower case and collapsed spaces, with punctuation kept. Two names are the
same for rules only when a person who may change the scope said so (`ALIAS ENTITY a AS b IN ops`). Without `IN scope`, an
alias is for search only. A `same_as` link from embeddings or a model is still used
for context, never in a proof.

A mismatch ("billing-service" and "billing service") therefore means a rule finds nothing. `SHOW RULE PROBLEMS IN ops`
lists near-miss names, so that a person can alias them.

## 7. Trust, freshness and ownership

### Trust

Each fact has a trust level, set by the database from how the fact arrived. It is never read from an argument.

| Level | Name | Where it comes from |
|---|---|---|
| 3 | `verified` | A mapped, trusted tool; or a person with `ALTER` on the scope, by `REMEMBER` or `CONFIRM FACT` |
| 2 | `stated` | A person said it, by `REMEMBER` with `WRITE` |
| 1 | `inferred` | The agent's `remember`, or model extraction, also from a person's own message: a model read it |
| 0 | `expired` | Any fact past its predicate's `FRESH FOR` |

- **A conclusion is as trusted as its weakest premise.** Among several proofs, the best one is kept: highest trust,
  then highest confidence.
- **Lower trust can't replace higher.** If Pingu remembers `status = up` where a tool reported `down`, both are kept,
  the tool's is current, and the clash is listed in `SHOW RULE PROBLEMS`.
- **Confidence is the minimum over the premises**, not the product. A product treats related premises as independent and
  punishes long but solid proofs. The minimum is only "the weakest link", and is shown that way.

Existing facts have no recorded trust, and their `source` can't be relied on, so the migration makes them all
`inferred`. A person can confirm the ones that matter, and mapped tools replace the rest as they run.

### Freshness

An expired fact isn't deleted, and it doesn't vanish from derivation. It stays with trust 0. It can't support a verified
conclusion, but an expired `down` still makes a service at risk, until something newer replaces it. Dropping it instead
would let a deployment through just because nobody had looked lately.

### Ownership

Facts can be shared, or belong to a person or group (V0022). A derived fact inherits this:

- shared premises give a shared conclusion;
- shared premises and one owner's give that owner's conclusion;
- premises of two different owners aren't combined.

The last rule means some conclusions are missed, but none reaches someone who couldn't see its premises. `not` looks
only at shared facts and the same owner's, so a private fact can't be noticed through a shared conclusion.
**Policies use shared conclusions only.**

## 8. Rules

### Language

Rules are Datalog in a dollar-quoted body:

```
head(X, Y) :- premise(X, Z), other(Z, Y), not excluded(X), Y <> 'internal'
```

- Capitalized names are variables; quoted text and numbers are constants.
- A premise is a declared predicate, a `not` premise, or a comparison (`=`, `<>`, `<`, `<=`, `>`, `>=`).
- Two rules with the same head mean "or". Rules can be recursive.

A rule is refused, with a message that says what to change, when:

| Problem | Why |
|---|---|
| It uses an undeclared predicate, or the wrong type | It would silently never match |
| A variable in the head, in `not` or in a comparison isn't in a positive premise | It would stand for anything at all |
| It uses `not` on a predicate that isn't `CLOSED` | Not knowing isn't the same as false |
| It uses `not` on something that itself depends on `not` | See below |
| A premise shares no variable with the others | It would pair everything with everything |
| It has more than 6 premises | Split it with a predicate in between |

### Negation

`not at_risk(X)` is where rule systems usually become unsafe, so it has two restrictions.

**It needs a witness.** `CLOSED WHEN health_checked` adds `health_checked(X)` as a premise wherever `not at_risk(X)` is
used. A service nobody checked isn't deployable; it is unknown. The witness has its own trust and freshness, so an old
check, or one Pingu only claims to have made, doesn't give a verified result.

**It can't be nested.** With one `not`, an untrusted fact can only block. With two, an untrusted fact blocks something
that was blocking, and so enables. Refusing the nesting keeps principle 2 true. It also rules out negation inside
recursion, which has no clear meaning.

### Contradictions

The reserved head `contradiction(X)` states what can't be:

```sql
CREATE INFERENCE RULE retired_not_live IN ops AS $$ contradiction(X) :- lifecycle(X, 'retired'), serving_traffic(X, 'yes') $$;
```

While `contradiction(X)` holds at any trust, `proven(…, X)` is false for every predicate, and the clash appears in
`SHOW RULE PROBLEMS`. The body can't use `not`. Contradictions about one subject don't affect others.

Two different values for a predicate that isn't `MANY`, such as one stored and one derived, count as a contradiction
about that subject without a rule. Conclusions that rest on `not` don't count here.

### Life of a rule

Rules follow policies: `CREATE OR REPLACE` makes a new version, tests must pass before it becomes active, and older
versions are kept.

```sql
ADD TEST TO INFERENCE RULE risk_from_dependency IN ops
  GIVEN (needs('a', 'b'), status('b', 'down')) EXPECT (at_risk('a'));
TEST INFERENCE RULE risk_from_dependency IN ops;
DROP TEST FROM INFERENCE RULE risk_from_dependency IN ops
  GIVEN (needs('a', 'b'), status('b', 'down')) EXPECT (at_risk('a'));
```

A test that fails when it is added is refused. Otherwise it would block every later change to the scope, and blame that
change. To change what a rule means, drop the tests that no longer hold, change the rule, and add new ones.

## 9. Asking, and checked answers

### Verdicts

| Verdict | Meaning |
|---|---|
| `proven` | Derived or stored at the trust asked for (default `verified`), and not contested |
| `supported` | Derived or stored, but at lower trust |
| `contradicted` | A single-valued predicate has another value, or a contradiction holds for the subject |
| `unknown` | None of these, or the only support is out of date. **Not** the same as false |

```sql
PROVE at_risk('checkout') IN ops;               -- verdict, trust and proof
PROVE needs('checkout', X) IN ops;              -- every value
SHOW PROOF 'proof-id';                          -- one kept earlier (§10)
```

### Pingu

Pingu gets one tool, `prove(predicate, subject, object?)`. Its description lists the scope's predicates with their
meanings, so choosing one is a selection, not free-form query writing. When a verdict is `unknown`, the tool says which
premise is missing ("no fresh `health_checked` for checkout"), so Pingu can go and get it. This follows the rule that
failures go back to the agent with how to fix them.

### Claims in answers

The agent option `check_claims` adds a `claims` list to the agent's output:

```json
{ "answer": "Don't ship checkout yet: ledger, which it needs, is down. [c1]",
  "claims": [{ "id": "c1", "predicate": "at_risk", "subject": "checkout" }] }
```

Before the answer goes out, the database gives each claim a verdict, kept on the `check` step (`args.claims`):

- `contradicted`, or a claim that can't be read: back to the agent as a `check` step, with the proof against it. This uses
  the existing `runChecks` path and `max_revisions`. When the tries run out, the answer goes out with the claim marked.
- `unknown` or `supported`: the answer goes out with the claim marked that way. With `check_claims = 'strict'`, it goes
  back to the agent instead, and the run fails if the tries run out.
- `proven`: marked proven. Igloo shows a mark beside the sentence that opens the proof.

**What this doesn't do:** it checks the claims that are listed, not the prose. A model can leave a claim out, or word a
sentence more strongly than its claim. So Igloo marks what is proven and never implies that the rest of an answer was
checked. The evals (§13) measure how often a claim that should be listed isn't.

## 10. Data model and derivation

### Data model

```sql
memory.predicates      (tenant_id, scope, name, subject_type, object_type, many, allowed, inverse_of,
                        also_called, fresh_for, closed_when, description)
memory.rules           (tenant_id, scope, name, version, source_text, ir jsonb,
                        status,                    -- active, replaced, proposed or denied
                        why, backtest jsonb, proposed_in_run, decided_by, …)
memory.rule_tests      (test_id, tenant_id, scope, rule, given_text, expect_text)
memory.fact_mappings   (tenant_id, scope, tool, subject_expr, fields jsonb)
memory.rule_aliases    (tenant_id, scope, a, b)    -- what people said is one thing
memory.rule_names      (tenant_id, scope, key, canon)                    -- worked out from the aliases
memory.rule_problems   (tenant_id, scope, kind, predicate, subject, …)   -- unreadable results, values kept out
memory.derived         (set_id, id, predicate, subject, object, trust, confidence, owner, fact_id,
                        rule, premises, …)         -- unlogged; one set per rebuild, facts included
memory.rules_state     (tenant_id, scope, set_id, status, error, next_expiry, derived_at, ms, rows)   -- unlogged
memory.rules_dirty     (tenant_id, scope, txid)    -- a row per transaction not yet derived
memory.proofs          (proof_id, tenant_id, scope, run_id, step_id, used_for, claim jsonb, verdict, trust, tree jsonb, at)
memory.rule_suggestions (tenant_id, scope, predicate, asked_at, error, cost_usd)

memory.facts           + trust, observed_at, observed_run_id, observed_step_id, confirmed_by,
                         rule_pred, rule_subj, rule_obj                  -- the form rules join on
agentsql.policies      + rule_scope
```

The SQL is in `V0028__reasoning.sql`, `R__24_reasoning.sql` (vocabulary, facts, mappings) and
`R__25_reasoning_rules.sql` (rules, derivation, proofs). Rule text is parsed once, into `ir`. The parser is a
SQL function, because PGlite and the desktop app run without the Rust proxy; the proxy
passes the body through
unparsed. The database compiles `ir`, never text from the caller, and every constant is quoted as a literal.

### Algorithm

Semi-naive evaluation, in PL/pgSQL:

1. Order the predicates so that anything under `not` is complete before it is used. The restrictions in §8 mean two
   layers are enough.
2. In each layer, run each rule once. Then repeat, joining only what was new in the last round, until nothing changes.
3. For each conclusion, keep the best proof. Replace it only when the new one is strictly better.

It always ends: rules can't invent values, and trust and confidence only take values that already exist in the facts.
Proofs can't be circular, because a conclusion is replaced only by a strictly better one, and that one can't have been
built on the worse one.

A recursive CTE was considered and rejected. Postgres allows neither mutual recursion nor keeping the best proof inside
the recursive part.

### When it runs

Derived facts are rebuilt in full, on demand:

- A change to a fact, alias, predicate or rule inserts a row into `rules_dirty`, in the same transaction.
- `prove`, a claim check, or a policy that has `USING RULES` first calls `memory.set_for`. If no dirty row is
  visible and `next_expiry` hasn't passed, that is one cheap lookup.
- Otherwise it takes a lock for the scope, deletes the dirty rows it can see, and rebuilds. A change committed
  afterwards brings its own dirty row, so it is never missed.
- Executors also rebuild in the background, so that a run seldom waits.

One row per change, rather than one counter per scope, means that writers don't wait for each other. A full rebuild,
rather than incremental upkeep, makes retraction, expiry and `FORGET RUN` correct with no extra logic.

### Policies

A policy check runs read-only, so it can't derive anything. `eval_policies` therefore calls `memory.set_for` for the
scope in `USING RULES IN` *before* it enters the read-only part. `proven()` then only looks up a row.

`proven()` raises an error when the scope is stale, derivation failed, or the policy has no `USING RULES` clause. A
policy error already means deny, so all of these fail closed. `NOT proven(…)` is refused when the policy is created: not
proven isn't the same as false. A policy test gives the facts to reason from in its context:
`{"args": {"service": "a"}, "facts": "service('a'), status('a', 'up')"}`. When a check fails, the agent is told what the
proof was missing.

### Kept proofs

`memory.derived` is rebuilt, so a proof that mattered is copied to `memory.proofs`: those behind a policy result, a
checked claim or a `prove` call. An auditor can see why a deployment was allowed in March even if the facts have
changed. `FORGET RUN` removes the forgotten run's facts from kept proofs and marks them as redacted.

`SHOW WHY` gains the proof, next to what informed the decision.

### Measured

`npx tsx bench/reasoning.ts [postgres://…]` runs the five kinds of rule in §2 on made-up dependency graphs: twice as many
dependencies as services, at most eight levels deep. Three rebuilds each, on a shared two-core machine.

| Services | Facts | Conclusions | PGlite 0.5 | Postgres 16 |
|---:|---:|---:|---:|---:|
| 200 | 804 | 1,320 | 62–73 ms | 36–40 ms |
| 1,000 | 4,020 | 7,405 | 259–267 ms | 147–150 ms |
| 5,000 | 20,100 | 39,393 | 1.4 s | 0.8 s |
| 10,000 | 40,200 | 79,688 | 2.7–2.8 s | 1.7 s |

When nothing has changed, `PROVE` takes 2–4 ms including keeping the proof, and the lookup that `proven()` adds at the
gate takes 0.3–0.5 ms.

- **Planner settings matter more than the algorithm.** A freshly filled table has no statistics, so the planner chose
  nested loops: 11.2 s instead of 0.4 s for 2,000 services in a first prototype on PGlite. On Postgres 16, JIT compilation
  then added about 6 s at every size. `run_rules` is created with `SET enable_nestloop = off SET jit = off`.
- **Not measured:** real data, several writers at once, and dense graphs (where `needs` grows with the square of the
  number of services).

### Limits

Per scope: 100,000 facts and conclusions (`max_derived`), 200 rounds (`max_rule_rounds`) and 5 seconds
(`max_rule_seconds`), all adjustable; and 6 premises per rule. The time is checked between rules, and a single rule can't
produce more than the size limit allows. Going over any of them marks the scope `failed` with the rule responsible.
The previous conclusions aren't used, and `proven()` denies.

## 11. Security

| Attack | Defense |
|---|---|
| A web page tells Pingu to remember `health_checked(checkout)` | `remember` writes `inferred`. The policy needs `verified` |
| A user with `WRITE` calls `upsert_fact` with `source = 'tool'` | Trust is set from how the call arrived. `source` becomes display text |
| Pingu overwrites a tool's `down` with `up` | Lower trust can't replace higher |
| Pingu builds a read tool that returns the wanted facts | Facts from tools that agents made are never `verified` |
| A rule body carries SQL | Rules are parsed to `ir`; names must be declared, and constants are quoted |
| A rule is written to exhaust the server | Limits (§10). No functions, so the work is bounded |
| Someone learns another person's fact from a conclusion or a `not` | Ownership rules (§7). `PROVE` and `SHOW PROOF` check what the caller may see |
| Low-trust facts are added to block work | **Possible, and accepted.** Doubt blocks. `SHOW RULE PROBLEMS` names the fact and its run, and `FORGET RUN` removes it |
| An agent writes a rule that allows its own action | Creating a rule takes `ALTER` on the scope, which agents aren't given. Proposed rules wait for a person (§12, Phase 4) |

The attack tests are `test/grants-attacks-19.test.ts`. `PROVE` takes `READ` on the scope;
predicates, rules, mappings and `CONFIRM FACT` take `ALTER`, and never work for a run, whatever its agent was granted.
`FORGET FACT` takes as much trust as the fact has: a verified one needs `ALTER`. No new privilege is needed.

**Rules are now part of the policy.** Changing `at_risk` changes what `deploy_only_when_safe` allows. A rule that a
policy depends on therefore re-runs that policy's tests before its new version becomes active, and `DROP` is refused
while a policy uses it.

## 12. Phases

| Phase | What it covers | State |
|---|---|---|
| **1. Vocabulary and trust** | `CREATE PREDICATE`, `MANY`, trust levels, freshness, `MAP TOOL`, `CONFIRM FACT`, strict identity | Built. Tool results become joinable, verified facts, and the attack tests on trust pass. Useful even without rules |
| **2. Rules and proofs** | Parser, compiler, derivation, tests, `PROVE`, `SHOW PROOF`, `SHOW RULE PROBLEMS`, `USING RULES` in policies | Built. The deploy example runs end to end, and results match a reference evaluator on random rule sets |
| **3. Pingu** | The `prove` tool, `check_claims`, marks and proof view in Igloo, a Rules page | Built. Its exit is that the evals in §13 beat Pingu without rules. **They haven't been run with a real model, so "neurosymbolic" describes how it works, not yet a measured gain** |
| **4. Learned rules** | An agent proposes rules; each is tried on past facts, then waits for a person | Built, below |
| **5. Constraints and planning** (separate design) | A solver tool for scheduling and allocation; tools that declare preconditions and effects, so plans can be checked before they run | Not started. Decided from questions that rules couldn't answer |

**How a rule is suggested.** With `propose_rules`, an agent has a `propose_rule` tool. An executor with nothing else to do
also looks for predicates with five or more different claims that came up unproven, and asks a model for a rule that would
settle them (`src/rule-suggestions.ts`). Either way, the rule is parsed and checked like any other, then tried on the
scope's facts: how many conclusions match what was recorded, how many are wrong, with examples, and how many can't be told.
It stays `proposed`, and derives nothing, until a person with `ALTER` approves it in Igloo or with
`APPROVE INFERENCE RULE`. A rule that was turned down isn't suggested again.

Every statement here is in the proxy's grammar and in [the statement
reference](../native-sql.md#predicates-rules-and-proofs).
`SHOW PREDICATES`, `SHOW INFERENCE RULES` and `SHOW FACT MAPPINGS` list what a scope has. `CREATE RULE` is a Postgres
statement, which is why this one is `CREATE INFERENCE RULE`.

## 13. How we'll know it works

**Correctness** (every build): generated rule sets and facts, compared with a simple reference evaluator in
`test/reasoning.test.ts`. Every premise in every proof must exist, and every proof must end in facts.

**Usefulness** (evals, real model): one set of questions whose answers need one to five steps over stored facts, run
three ways: Pingu without rules, with `prove`, and with `prove` and `check_claims`. The rules are told in words in every
question, so only the reasoning differs.

```
ANTHROPIC_API_KEY=… npx tsx bench/reasoning-eval.ts [cases per kind and depth] [model]
```

The cases and the scoring are tested with a scripted model (`test/reasoning-eval.test.ts`). **No real model has been run
yet**, so only the last row below has a result.

| Measure | Target |
|---|---|
| Wrong conclusions marked proven, when the facts are right | 0. Anything else is a bug |
| Multi-step accuracy, against Pingu today | Clearly higher at three steps or more; about the same at one |
| Says "unknown" when a needed fact was removed | At least 95% |
| Claims that should have been listed but weren't | Measured first, then a target is set |
| Extra model calls per answer | At most one on average |
| Added time at the gate when nothing changed | Under 5 ms. **Measured: 0.3–0.5 ms** |

The targets are proposals. If the second row shows no gain, turn `check_claims` off for Pingu: proofs in policies are worth
having even if they don't make its answers better.

## 14. Risks

- **Right logic, wrong facts.** A proof is only as good as its facts, and "proven" sounds absolute. Igloo says
  "Follows from 3 verified facts" and shows them.
- **Too few rules.** Someone has to write them, and an empty scope gives no benefit. Phase 4 helps, and so would
  packaged rule sets for common domains. This is the main adoption risk.
- **Too much blocking.** Doubt blocks by design, and people will be tempted to loosen it. `unknown` must always name
  what is missing.
- **Names that don't match.** Strict identity can miss a real dependency, and a missed `down` weakens the check. The
  witness doesn't catch this, because the check did run. Mapped tools should return stable ids, and near misses must
be visible.
- **Wrong `CLOSED` or mapping declarations.** The engine trusts a person's promise that a check is complete.
- **Full rebuilds.** A scope with constant writes and a large graph could rebuild all the time. Incremental upkeep is
  the next step if the measurements call for it.

## 15. Decisions

Built as recommended here; each can still be changed.

| # | Question | Decision |
|---|---|---|
| 1 | Datalog in `$$`, or an SQL-like `IF … THEN`? | Datalog. It is short, well defined, and models already write it. The cost is that it looks foreign in SQL |
| 2 | May an agent's own `remember` ever count as verified? | No. A person confirms it |
| 3 | Rebuild on demand, or on every write? | On demand. Writers never pay for rules they don't use |
| 4 | Should `check_claims` be on for Pingu by default? | Only in scopes that have rules, and not `strict`, until the evals are in |
| 5 | Open source or managed? | Open source: this is runtime, not people-facing access |
| 6 | Can this be published? | Yes. Decided Dec 24, 2026: the provisional application is filed |

## 16. Alternatives considered

| Alternative | Why not |
|---|---|
| Ask a second model to check the first (`self_check`) | Useful, but still judgment. It gives no proof, and both models can share a mistake |
| Put the rules in Pingu's prompt | Nothing enforces them, and they don't apply to other agents |
| Write each rule as an SQL view | No recursion across views, no proofs, no trust, and people would have to handle ownership by hand |
| An outside Datalog or graph engine | A second store to sync and govern, and it wouldn't run in PGlite |
| Start with a solver (SMT) | Strong for constraints, but most questions here are "what follows from what we know". It also can't run inside the gate |
| Use Python in the sandbox | Fine for one-off calculation. The model writes the logic each time, so nothing is guaranteed |
