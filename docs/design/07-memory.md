# 07 — Learning Memory (Plan/Trace Memory DB)

## 1. Purpose
Make agents **cheaper, faster and more reliable with use** by learning which plans work and reusing them. This is the integration of the self-learning agentic memory database (plans as DAGs of Gherkin scenarios, serialized traces, closest/identical match) into Agentgres.

## 2. Principles (carried from the memory DB design)
1. **Events-first.** Raw events (runs, steps, external events/logs) are searchable immediately; structure is extracted in the background. (Middle ground between synchronous extraction and async-only designs.)
2. **Gherkin conversion happens inside the service with a cheap model.** Callers never need to produce Gherkin.
3. **The public API never exposes storage details** (no table names, object keys, URLs or storage internals). Callers use `memory.*` functions or the equivalent MCP/HTTP endpoints.
4. **Plans are graphs, not text.** A plan is a DAG of normalized scenarios with conditional edges.
5. **Matching is explicit:** identical, closest, structural, or identical-then-closest.
6. **Outcomes drive memory.** Scores come from real results; failing plans decay and retire.

## 3. Memory types
| Type | What it stores | Source | Used for |
|---|---|---|---|
| **Episodic** | Runs, steps, reasoning, tool calls, results | `agentsql.runs/steps` (raw events) | Debugging, replay, raw search, extraction input |
| **Procedural: plans** | Plan DAGs of Gherkin scenarios + stats | Extracted from finished runs | Planning hints / plan reuse |
| **Procedural: tool procedures** | How a tool was used successfully in context | Extracted from committed steps | Argument hints per step |
| **Semantic: facts** | Subject–predicate–object facts with provenance and validity | Extracted from tool results/outputs | Grounding, avoiding repeated lookups |
| **Working** | Current run summary | `runs.summary` (compaction) | Context only; not long-term |
| **External flows** | Flows mined from system logs/events | `agentsql.events` + log-miner agent | Answering repeated operational questions |

## 4. Write path (background)

```
run terminal ──► memory.extraction_queue ──► memory worker
                                              │
   1. load run + steps (+ outcome)            │
   2. segment trace into intents/actions      │  cheap model
   3. convert to Gherkin scenarios            │  cheap model
   4. normalize (names, constants → placeholders, ordering)
   5. build plan DAG (nodes = scenarios, edges = order/conditions)
   6. compute keys: canonical_hash, structure_sig, embeddings
   7. before_memory_write policies (no PII/secrets, provenance)
   8. upsert: merge identical plans (stats add), insert new as 'candidate'
   9. update tool procedures + facts
  10. record provenance (plan_id ↔ run_id)
```

### 4.1 Gherkin form
Each scenario describes one meaningful unit of work:
```gherkin
Scenario: Verify order before refund
  Given a refund request mentions order <ORDER_ID>
  When the agent calls get_order with order_id <ORDER_ID>
  Then the order status, amount and customer tier are known

Scenario: Check fraud risk
  Given order <ORDER_ID> is verified
  When the agent calls fraud_check with order_id <ORDER_ID>
  Then a risk score <RISK> is known

Scenario: Approve low-risk refund under cap
  Given risk <RISK> < 0.3 and amount <AMOUNT> <= 500
  When the agent calls issue_refund with order_id <ORDER_ID> and amount <AMOUNT>
  Then the refund is issued and decision is "approve"
```

### 4.2 Normalization rules
- Entity values (IDs, names, amounts, dates) → typed placeholders (`<ORDER_ID>`, `<AMOUNT>`). Thresholds that come from policies or instructions stay literal.
- Tool names and parameter names are canonical (catalog names).
- Synonymous intents are mapped to a controlled vocabulary per scope (learned clusters; editable).
- Whitespace/casing/ordering canonicalized; `canonical_hash = sha256(normalized_text)`.

### 4.3 Plan DAG format
```json
{
  "version": 1,
  "goal": "refund request for damaged item",
  "nodes": [
    {"id": "n1", "scenario_id": "…", "tool": "get_order"},
    {"id": "n2", "scenario_id": "…", "tool": "fraud_check"},
    {"id": "n3", "scenario_id": "…", "tool": "issue_refund"},
    {"id": "n4", "scenario_id": "…", "tool": null, "kind": "escalate"}
  ],
  "edges": [
    {"from": "n1", "to": "n2"},
    {"from": "n2", "to": "n3", "when": "risk < 0.3 AND amount <= 500"},
    {"from": "n2", "to": "n4", "when": "risk >= 0.3 OR amount > 500"}
  ]
}
```
- `canonical_hash` of a plan = hash of its sorted canonical scenario hashes + edges.
- `structure_sig` = hash of (topological tool sequence, branch structure), ignoring scenario wording. Two plans with the same tool flow but differently worded scenarios share a structure signature.

## 5. Indexes
| Index | Answers | Implementation |
|---|---|---|
| Exact hash | "Have we done exactly this before?" | `UNIQUE (scope_id, canonical_hash)` |
| Goal embedding | "What have we done that's similar?" | pgvector HNSW on `goal_embedding` |
| Structural signature | "Same steps, different wording?" | B-tree on `structure_sig`; optional graph-edit distance re-rank |
| Scenario embedding | "Which scenarios match this sub-goal?" | pgvector on `scenarios.embedding` |
| Procedure context | "How was this tool used in a context like this?" | pgvector on `procedures.context_embedding` |
| Fact lookup | "What do we know about X?" | B-tree on `(subject, predicate)` + vector |

## 6. Read path (executor)
At run start (if `memory_mode` ≠ `off`):
```sql
SELECT * FROM memory.match_plan(
  goal        => :normalized_goal,
  scope       => 'refund_memory',
  mode        => 'identical_then_closest',
  min_success => 0.8,
  k           => 3);
```
| Result | Executor behaviour | `runs.plan_source` |
|---|---|---|
| Identical plan with score ≥ `min_success` and status `active`/`promoted` | Give the plan to the model as a **checklist**; the model follows it, deviating only if a condition fails | `identical` |
| Closest plans (similarity ≥ threshold) | Include up to k plans as **examples**, ranked by `similarity × score` | `closest` |
| Structural match only | Include as a skeleton | `structural` |
| Nothing | Plan from scratch | `generated` |

During the run, before proposing a tool call, the executor MAY call `memory.match_procedure(tool, context, k)` for argument hints.

Every match is logged in `memory.match_log` (used to measure reuse and memory quality).

**Safety:** a reused plan never bypasses policy. Each step is still proposed and gated.

## 7. Scoring, lifecycle and feedback
- **Score:** Bayesian success estimate with time decay: `score = (successes_w + α) / (uses_w + α + β)`, where `_w` are counts weighted by `exp(-age/decay_days)`; defaults α = 1, β = 1, `decay_days` = 90.
- **Lifecycle:**
  - `candidate`: new; used only as a closest example.
  - `active`: ≥ `promote_after` uses (default 5) and score ≥ `min_success`; eligible for identical reuse.
  - `promoted`: manually reviewed/approved; preferred; can be pinned as an agent's default procedure.
  - `retired`: score < `retire_below` (default 0.4) after ≥ 10 uses, or manually retired; never returned.
- **Feedback sources:** run terminal status, `record_outcome` labels (human or eval), downstream signals (e.g., refund reversed later → negative outcome via `record_outcome`).
- **Merging:** identical plans merge stats. Near-duplicates (similarity > 0.97 and same `structure_sig`) are clustered; the best-scoring member becomes the representative.

## 8. Facts
- Extracted with subject/predicate/object, `confidence`, `source_run_id`, `valid_from/valid_to`.
- Newer facts supersede older ones on the same (subject, predicate) by closing `valid_to`.
- Facts are never used to bypass tools for writes; they're hints and grounding.

## 8a. The context graph
Facts, plans and traces are connected into one graph of entities, runs, steps, files and decisions, with provenance and validity on every edge: see [19 — Context Graph](19-context-graph.md).

## 8b. Personal and shared memory

A scope's facts used to be shared by everyone whose runs used it: what one person told an agent about themselves,
or said in a private conversation, could come back in someone else's answer. Facts and graph edges now have an
**owner**: a person (theirs alone) or none (shared, as before).

- **Who sees what.** A person sees what's shared and their own, everywhere memory is read: `recall`,
  `memory.query_facts`, `memory.context` (and the context a run gets at its start), the graph's queries and Studio.
  An executor reads as the person who started the run (`memory.context`'s `p_viewer`; only executors may pass someone
  else).
- **What goes where.** What a person says about themselves (subject `me`) is always theirs. What an agent stores with
  `remember` is theirs unless the agent marks it shared, which it should do only for facts about the work everyone
  using it should know; when unsure, it keeps it theirs and offers to share. What background extraction notices in a
  run is the run invoker's, since it came from their conversation.
- **Supersession is per owner.** Someone's note never replaces the shared fact, and a shared fact never replaces
  their note: they see both.
- **Sharing.** `memory.share_fact(fact)` makes a person's fact shared (superseding a shared one with another value);
  `memory.share_edge(edge)` does the same for a link extraction noticed. Its owner may, an executor for a run they
  started may (Pingu's `share_memory`, once they agree), or an ADMIN. What someone said about themselves isn't
  shared.
- **Keeping a fact as someone's.** `upsert_fact(..., p_owner)`: for yourself, by an executor for the run's invoker, or
  by an ADMIN (`memory.require_owner`).
- **Names.** In the graph, a name (an entity) is visible to those who see something about it, so a name said only in
  one person's conversations stays theirs; two names are linked `same_as` only when the link shows nobody anything
  new (`memory.link_owner`).

**Groups.** An owner can be a group as well as a person: `agentsql.principal_groups()` says who is in which (none in
AgentSQL itself; a directory's, with agentsql-managed). Each person sees what's shared, their own, and their groups'
(`memory.sees`), so the layers are whatever the directory has: me, my team, my department, everyone who uses the
agent.

- **Keeping a fact for a group:** a member, an executor for a run a member started, or an ADMIN
  (`memory.require_owner`). In a run, only the person who started it counts, not the executor's own database user.
- **Sharing widens step by step:** `memory.share_fact(fact, run, to)` and `memory.share_edge(edge, run, to)` share
  with a group the person is in, or with everyone (`to` NULL). A member may share their group's fact with everyone.
- **Clashes aren't settled silently:** supersession is per owner, so a group's fact and everyone's can differ. Both
  are shown, labelled (`memory.context`: "(since …, platform's)"; `recall`: `seen_by`), and the more specific ranks
  first for the person (theirs, then their group's, then everyone's). The same statement held at several levels is
  shown once, as everyone's.
- **Links between names:** two names are linked `same_as` when they're shared, the same owner's, or one is a
  person's and the other a group they're in (then the link is the person's); never across different groups or people
  (`memory.link_owner`).
- **Speed:** a person's groups are looked up once per transaction (`memory.viewer_groups`), so a change in the
  directory shows on the next read.
- **Pingu:** the task's first message lists the person's groups; `remember` takes a `group` (their team's business),
  and `share_memory` takes `with` (a group, or everyone).

Not yet: an organization layer read by every agent of the tenant, across scopes. Owner decides who sees a fact;
scope decides which agent's memory it's in, so that is a separate step.

## 9. External events and log mining
- System logs and other events land in `agentsql.events` (topic, payload/payload_ref) via ingestion connectors.
- A **log-miner agent** (scheduled) reads recent events, groups them into flows (e.g., "deploy → error spike → rollback"), and writes them to memory as plans/facts in a dedicated scope.
- When a user later asks a similar operational question, the answering agent's `match_plan` finds the mined flow and reuses it. This implements "read logs, store mined flows, reuse next time."

## 10. API (summary; full spec in 08)
| Function | Purpose |
|---|---|
| `memory.create_scope(name, owner, options)` | Define a scope |
| `memory.match_plan(goal, scope, mode, min_success, k)` | Plan retrieval |
| `memory.match_scenarios(text, scope, k)` | Sub-goal retrieval |
| `memory.match_procedure(tool, context, scope, k)` | Tool usage hints |
| `memory.search_events(query, filters, k)` | Raw episodic search (events-first) |
| `memory.get_plan(plan_id)` | Plan DAG + stats (no storage details) |
| `memory.record_feedback(plan_id or run_id, signal)` | Outcome signals |
| `memory.promote_plan / retire_plan(plan_id, reason)` | Lifecycle control |
| `memory.upsert_fact / query_facts(...)` | Semantic memory |
| `memory.ingest_event(topic, payload)` | External events/logs |
| `memory.forget_run(run_id)` | Cascade deletion |
| `memory.stats(scope)` | Reuse rate, success, cost trends |

## 11. Governance
- Tenant + scope RLS on all memory tables; API functions are `SECURITY DEFINER` and check `memory_read`/`memory_write` grants.
- `before_memory_write` policies (defaults: no PII, no secrets, provenance required).
- Cross-tenant sharing only via explicitly `shared` scopes containing reviewed/promoted plans with entity placeholders.
- Provenance on every plan, procedure and fact; `forget_run` cascades.

## 12. Deployment modes
| Mode | Where memory lives | When |
|---|---|---|
| **Embedded** | Same Postgres/PGlite as runs (`memory` schema, pgvector) | Prototype, small/medium deployments |
| **Service** | Separate memory engine exposing the same `memory.*` contract over SQL (FDW), MCP or HTTP | Large plan volumes, shared memory across runtimes, specialized graph matching |

Because the executor only depends on the `memory.*` contract (and the `MemoryProvider` interface, 08), switching modes is configuration.

## 13. Measuring memory quality
- **Reuse rate:** % runs with `plan_source` in (identical, closest, structural).
- **Lift:** success rate, cost and steps for reused vs generated runs, controlling for goal cluster.
- **Precision@k of closest matches:** sampled human/eval judgement of whether returned plans were relevant.
- **Extraction fidelity:** % of extracted plans that replay successfully in stub mode.
- **North star:** cost per successful run over time on a fixed workload.

## 14. Open questions
1. Which cheap model and prompt give the most faithful Gherkin extraction? Needs an eval set.
2. Graph matching beyond structure signatures (graph-edit distance, GNN embeddings): worth it for v1?
3. Controlled vocabulary for intents: learned automatically, curated, or both?
4. Should promoted plans be compilable into deterministic workflows (no model) for maximum cost reduction?

## Addendum (0.3.0): what learning memory v1 implements

User guide: [docs/memory.md](../memory.md). Differences from the design above:

- **Plan DAG.** Nodes are committed tool calls grouped by turn (a turn = parallel calls) plus an answer node with the answer's categorical fields. Arguments record their source (request, earlier result path, literal). Scenarios live inline on nodes (`node.scenario`), not in a separate scenarios table.
- **Branches come from merging paths.** One run is one path. `memory.goal_graphs` merges all paths of a goal into a prefix tree over turns; branch conditions are found by separating the results seen at the branch point (categorical values, numeric ranges, empty lookups). Conditions describe observations, not rules.
- **Extraction pipeline.** Steps 1–6 of §4 run synchronously in SQL with templates (events-first). Steps 2–3 with a cheap model run afterwards as `memory.extraction_jobs`, leased by executors; the model only words scenarios for nodes the trace already fixed, so it cannot invent tools. `before_memory_write` is implemented as fixed checks (complete scenarios, tool named, no PII/secrets, no leaked run values) rather than user policies.
- **Structural match** requires the flow to have worked for ≥ 2 distinct goals and scores on pooled evidence; no graph-edit distance yet.
- **Procedures** are derived from plan nodes at query time (`memory.match_procedure`), not a separate table.
- **Facts** are extracted from read-tool results when the scope opts in, plus model-proposed facts at confidence 0.7.
- **Embeddings** (added after 0.3.0): executors embed facts, plans and messages with an embedding model, compared with pgvector when installed; without a model, the hashing embedding remains. See [Search by meaning](../memory.md#search-by-meaning).
- **Not yet:** `match_scenarios`, `search_events`, `ingest_event` and the log-miner agent, RLS and `SECURITY DEFINER` grants, near-duplicate clustering, memory service mode.
- **Open question 1** now has a harness: `evals/extraction/cases.json` and `agentsql memory eval-extraction`.
