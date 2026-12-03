# Learning memory

Memory makes agents cheaper and more reliable with use: it learns which procedures worked for which requests and hands them to the next similar run. Everything lives in the `memory` schema of the same database, and you use it through `memory.*` functions.

## Turn it on

Give an agent a memory scope. Runs read and write memory by default (`memory_mode` `read_write`); a run can opt out with `{"memory":"off"}`.

```sql
SELECT agentsql.create_agent('refund_agent', 'claude', 'Handle refund requests…', ARRAY['get_order','fraud_check','issue_refund'], NULL,
  '{"memory_scope":"refund_memory","plan_first":true}');

-- optional: tune the scope
SELECT memory.create_scope('refund_memory', '{
  "extractor_model": "haiku",      -- a cheap model writes the Gherkin in the background
  "facts": true,                   -- remember what read tools returned
  "decay_days": 90,                -- older evidence counts less
  "promote_after": 1, "min_success": 0.6, "retire_below": 0.4,
  "min_similarity": 0.6, "structural_min_similarity": 0.3
}');
```

Only **live** runs teach memory (not `shadow` or `stub` runs, and not evals).

## What a finished run teaches

### 1. A plan graph (straight away, no model)

```sql
SELECT plan FROM memory.plans WHERE scope = 'refund_memory' LIMIT 1;
```

```json
{"version": 2,
 "nodes": [
  {"id": "n1", "kind": "tool",     "tool": "get_order",    "group": 1, "args": {"order_id": {"from": "input"}}},
  {"id": "n2", "kind": "subagent", "tool": "fraud_check",  "group": 2, "args": {"order_id": {"from": "input"}}},
  {"id": "n3", "kind": "tool",     "tool": "issue_refund", "group": 3,
   "args": {"order_id": {"from": "input"}, "amount": {"from": "n1", "tool": "get_order", "path": "0.amount"}}},
  {"id": "n4", "kind": "answer", "group": 4, "fields": {"decision": "approve"}}],
 "edges": [{"from": "n1", "to": "n2"}, {"from": "n2", "to": "n3"}, {"from": "n3", "to": "n4"}]}
```

- **group** is the turn; calls in the same turn ran in parallel.
- **args** record where each value came from: `{"from":"input"}` (it appears in the request), `{"from":"n1","path":"0.amount"}` (an earlier result), `{"value":…}` (a literal such as a queue name), or `{"from":"unknown"}`.
- **The answer node** keeps the answer's categorical fields (enums and booleans in the output schema), so paths that end differently stay distinct.
- **structure_sig** hashes the tool flow without wording or arguments; plans with the same signature are the same procedure.

The goal is normalized ("Order A-1042 arrived broken" → `order <id> arrived broken`), and identical plans for the same goal merge their evidence.

### 2. A goal graph with branches

All remembered paths for one goal are merged into a graph. Where they diverge, Agentgres looks at the results the runs got at the branch point and finds a value that separates them:

```sql
SELECT graph, gherkin FROM memory.goal_graphs WHERE scope = 'refund_memory';
```

```
1. get_order(order_id ← request)
2. fraud_check(order_id ← request)
- If fraud_check.risk <= 0.05 (seen in 2 runs):
   3. issue_refund(amount ← get_order 0.amount, order_id ← request)
   4. answer with decision = "approve"
- If fraud_check.risk >= 1 (seen in 1 run):
   3. answer with decision = "escalate"
```

Separators, in order of preference: one categorical value per branch (`tier = 'gold'`), non-overlapping numeric ranges (`risk <= 0.05` / `risk >= 1`), several categorical values per branch. Empty lookups count too: `get_order.rows <= 0` → deny. Free text and ID fields are never used. A condition is **what the runs saw**, not the rule; it narrows as more runs arrive, and the extractor model can state the real rule (for example the 0.3 threshold from a policy) in the scenario wording.

### 3. Gherkin, written by a cheap model (optional, in the background)

Every plan gets template Gherkin immediately. With `extractor_model` set, a job is queued, and an executor runs it when idle (or `agentsql memory extract --db …`). Without `extractor_model` no jobs are queued and plans keep the template wording. Plans learned before you set it are not reworded automatically: run `SELECT memory.queue_extraction('scope')`, or in the studio use Memory → Scope settings, then *Write wording*. The model sees the plan nodes, the trace (args and results), the answer and the policies on those tools, and writes one scenario per node plus a title.

Before the wording is used, values from the run are replaced with placeholders named after their argument (`A-1042` → `<ORDER_ID>`, `42` → `<AMOUNT>`, emails → `<EMAIL>`), and the database checks that:

- every node has a complete scenario (name, given, when, then);
- each tool scenario names its tool in its When;
- no text contains personal data or secrets;
- no value from the run's arguments or request survived.

A reply that fails is **rejected** and the template stays; the reason is in `memory.extraction_jobs.error`. Model cost goes on the job (`cost_usd`), not on the run.

```sql
SELECT status, error, cost_usd FROM memory.extraction_jobs ORDER BY created_at DESC;
```

### 4. Facts (optional)

With `facts: true`, results of **read** tools become facts. The subject is the call's arguments, the predicate is `tool.field`:

```sql
SELECT * FROM memory.query_facts('refund_memory', 'order_id=A-1042');
--  order_id=A-1042 | get_order.amount | 42     | tool
--  order_id=A-1042 | get_order.tier   | "gold" | tool
--  order_id=A-1042 | fraud_check.risk | 0.05   | tool

SELECT memory.upsert_fact('refund_memory', 'order_id=A-1042', 'get_order.status', '"returned"');   -- supersedes "delivered"
SELECT * FROM memory.query_facts('refund_memory', 'order_id=A-1042', 'get_order.status', now() - interval '1 day');  -- as of yesterday
```

Values that look like personal data (emails, card or social-security numbers, fields named email, phone, address…) and secrets are skipped; writing one directly fails with `MEM201`. `allow_pii: true` lifts the personal-data check (never the secrets check). `fact_ttl_days` hides older facts.

## What the next run gets

At run start the executor calls `memory.match_plan` with the agent's `memory_match` option (default `auto`, which tries each kind in turn):

| `runs.plan_source` | When | What the model sees |
|---|---|---|
| `identical` | Same normalized goal; plan `active`/`promoted` with score ≥ `min_success` | The goal's branching checklist (or the single plan). With `plan_first`, it **becomes the to-do list** and the planning call is skipped |
| `closest` | Goal cosine ≥ `min_similarity` | The plan's Gherkin as an example |
| `structural` | Goal cosine ≥ `structural_min_similarity`, and the same tool flow worked for **at least two different goals** | The flow as a skeleton, scored on the pooled evidence |
| `generated` | Nothing suitable | Nothing |

A remembered plan never bypasses policy: every step is still proposed and gated.

**Procedures** answer "how was this tool used in situations like this?":

```sql
SELECT * FROM memory.match_procedure('issue_refund', 'Order B-9 arrived broken', 'refund_memory');
-- args: {"amount":{"from":"n1","tool":"get_order","path":"0.amount"},"order_id":{"from":"input"}}
-- after_tool: fraud_check · uses: 12 · success_rate: 0.93
```

## Search by meaning

Out of the box, goals and facts are compared by their words (a hashing embedding: "who owns billing?" finds "billing service owner", but "who handles invoices?" doesn't). With an **embedding model**, executors also compare them by meaning:

- **In the background,** each executor embeds what memory holds and has no vector yet from its model: current facts, learned plans' goals, and conversation messages from users and agents, newest first. Vectors live in `memory.embeddings`, one row per item and model.
- **Learned plans** are matched by meaning at run start (`closest` and `structural`), for plans that have a vector from the executor's model; others still match by words.
- **SQL tools** can search by meaning: in a tool's body, `:embed_<param>` is the vector of argument `<param>` (a `float8[]`) and `:embed_model` the model's name; both are null without an embedder, so the SQL can fall back to words. `memory.nearest(tenant, kind, model, vector, k, min_similarity)` returns the closest items. Pingu's `recall` and `search_chats` use both meaning and words, so names and codes still match exactly.

Choose the model with `--embedder` (or `AGENTSQL_EMBEDDER`) on `agentsql executor` and `agentsql studio --executor`:

| `--embedder` | What runs | Needs |
|---|---|---|
| `local` (default) | `Xenova/all-MiniLM-L6-v2` in the executor's process (ONNX, CPU) | Nothing: downloaded once (about 25 MB), then offline |
| `local:<model>` | Another model in Hugging Face layout, e.g. `local:Xenova/bge-small-en-v1.5` | As above |
| `ollama:<model>` | An Ollama server, e.g. `ollama:nomic-embed-text` | `OLLAMA_HOST` (default `http://127.0.0.1:11434`) |
| `openai:<model>` | Any OpenAI-compatible `/embeddings` endpoint | `OPENAI_BASE_URL`, `OPENAI_API_KEY` |
| `bedrock:<model id>` | Amazon Titan Text Embeddings (`amazon.titan-embed-text-v2:0`) or Cohere Embed | AWS credentials, `AWS_REGION` |
| `off` | Nothing: words only | |

The local model needs the optional dependency `@huggingface/transformers` (installed by `npm install`; `--omit=optional` leaves it out). `AGENTSQL_EMBED_MODEL_DIR` points at models already on disk (no download); `AGENTSQL_EMBED_CACHE_DIR` sets where downloads go, and `AGENTSQL_EMBED_DTYPE` the local model's precision (default `q8`).

**pgvector** is used when the database has it: Agentgres creates the extension if the server offers it, keeps a `vector` copy of each embedding and compares in C. Without it the same search runs in plain SQL, which is fine for thousands of items. PGlite always uses plain SQL.

**Changing model** embeds everything again in the background; vectors from different models (or of different sizes) are never compared. Delete the old ones when you're done: `DELETE FROM memory.embeddings WHERE model = '<old model>'`. A deleted fact, plan or message takes its vectors with it.

If the model fails (the server is down, the download failed), the executor says so once, keeps working, and searches by words until it's back.

```bash
agentsql embeddings status --db <spec>     # models, items embedded, whether pgvector is used
agentsql embeddings backfill --db <spec>   # embed everything now instead of in the background
```

## Scoring and lifecycle

- **Score** = (Σ w·success + 1) / (Σ w + 2), where w = exp(−age in days / `decay_days`). Evidence from long ago counts less, so a plan that stopped being used drifts back to 0.5.
- **candidate → active** after `promote_after` uses with score ≥ `min_success`; only active and promoted plans are reused as identical.
- **retired** when the score is below `retire_below` after 10 uses, or by `memory.retire_plan` (a manual retirement sticks).
- **promoted** by `memory.promote_plan`; preferred over other identical plans.
- **Feedback:** `agentsql.record_outcome(run_id, success, …)` or `memory.record_feedback(run_id, success)` rescores the plans built from a run (for example when a refund is later reversed).
- **Forgetting:** `memory.forget_run(run_id)` removes the run's provenance, facts and extraction jobs; plans left with no evidence are deleted.

## Measuring it

```sql
SELECT memory.stats('refund_memory');
-- reuse_rate, runs_by_plan_source, success_rate_by_source, cost_per_success_by_source,
-- avg_model_calls_by_source, plans_by_status, branching_goals, extraction {jobs, cost_usd}, facts

SELECT * FROM memory.stats_series('refund_memory', 10);   -- per batch of 10 finished runs
```

`npm run bench:memory` runs a fixed workload of 48 refund requests with memory off and on and writes [memory-benchmark.md](memory-benchmark.md) with this chart:

![Reuse rate and cost per successful run, memory on vs off](memory-benchmark.svg)

With the scripted model the cost is estimated from prompt size; pass `-- --provider anthropic --model <id>` for real numbers.

## Choosing an extractor model

`evals/extraction/cases.json` holds six finished runs (refund approve, escalate and not-found, ticket triage, parallel lookups, an incident rollback) with what a faithful extraction must contain and must not leak. Score a model before pointing a scope at it:

```bash
agentsql memory eval-extraction --provider anthropic --model claude-haiku-5-5
agentsql memory eval-extraction --provider bedrock --model <model-id> --region us-east-1
```

Each case reports `coverage`, `tool_named`, `no_leaks`, `placeholders` and `rules` (does the wording carry the rule behind a step, like the 0.3 risk threshold). A case is **accepted** when it would pass the database's checks. The template wording scores about 0.94 with rules at 0.67; a good model should reach 1 on everything.

## The context graph

Everything agents do and learn is connected in one graph: conversations, runs, steps, the tools they called, the files
they wrote, the facts they established, and the entities those facts are about. Each connection records the run and
step that made it and when it held, so a superseded fact stays as history.

```sql
-- what is known about the billing service, and what it's connected to two hops out
SELECT depth, rel, kind, name FROM memory.neighbors(memory.graph_node('entity', 'billing service'), 2);
-- where a file came from: the step that wrote it, its run, the conversation
SELECT depth, rel, kind, name FROM memory.lineage(memory.graph_node('file', '<thread_id>:reports/q3.md'));
-- what the graph said last Tuesday
SELECT name FROM memory.neighbors(memory.graph_node('entity', 'billing service'), 1, ARRAY['owner'], 'both', '2026-11-24');
```

Two names for one thing are linked `same_as`: automatically when their embeddings are nearly identical, after a
model's check when they're close, or by hand. And an agent can be given what's known about its task before it starts:

```sql
-- what bears on a question: the entities it names, out along what connects them, best first
SELECT line FROM memory.context('who should I ask about a billing outage?');
--  billing service — owner: platform team (since 2026-12-02)
--  Billing Service — depends on: Ledger DB (since 2026-12-02)
--  Ledger DB — hosted on: Aurora us-east-1 (since 2026-12-02)
SELECT memory.alias_entity('Ledger', 'Ledger DB');      -- one thing, two names
SELECT memory.unalias_entity('Ledger', 'Ledger DB');    -- not the same, for good
```

Decisions are recorded too: each action an agent takes (a tool that changes something, a delegation, its answer, a
plan change), each policy outcome, approval and answer from a person, with what informed it:

```sql
-- why was this refund issued? the decisions on the step, who made them, and what the agent had in view
SELECT decision, decided_by, informed_by, detail FROM memory.why(memory.graph_node('step', '<step_id>'));
--  refund_cap asked for approval of issue_refund | policy:refund_cap |                      |
--  alice approved issue_refund: photos verified   | alice             | refund_cap asked …   |
--  called issue_refund                            | agent:refund_agent| refund_agent run     | the goal: Order A-2001 is damaged…
--  called issue_refund                            | agent:refund_agent| fraud_check (step 3) | {"risk": "low", …}
```

With the agent option `graph_extraction: true`, a cheap model also reads each finished run (its goal, results,
answer and files) and records the things it mentions and the relations it states, below full confidence, never
personal data; facts stated later replace what it noticed.

With the agent option `context_graph: true`, a run's first turn includes those lines for its goal (and the trace
keeps them as a note); Pingu also has an `explore_context` tool to look further.

In Studio, **Context graph** (under Operate) searches the graph and draws a node's neighborhood; **Show in graph** on a
run opens it there. Design and the next phases (context for runs, decisions, extraction):
[19 — Context Graph](design/19-context-graph.md).

## Personal and shared

What an agent remembers is either shared by everyone who uses it or one person's own. Each person sees what's shared
and their own, in every lookup and in Studio:

```sql
SELECT memory.upsert_fact('super_memory', 'Project Falcon', 'deadline', '"March"', p_owner => agentsql.principal());   -- mine
SELECT memory.upsert_fact('super_memory', 'Billing Service', 'owner', '"Platform team"');                             -- everyone's
SELECT memory.upsert_fact('super_memory', 'Billing Service', 'on call', '"Arjun"', p_owner => 'platform');            -- my team's
SELECT memory.share_fact('<fact_id>', NULL, 'platform');   -- one of mine, with my team
SELECT memory.share_fact('<fact_id>');                     -- with everyone
```

Groups come from your directory (`agentsql.principal_groups()`; agentsql-managed fills it). Each person sees what's
shared, their own and their groups'. When their group's fact differs from everyone's, they see both, labelled, theirs
first.

Pingu keeps what you say about yourself as yours, and stores facts with `remember` as yours unless they're clearly
about the work (then shared). What it notices in your conversations is yours. In Studio, your own facts are marked
"Yours" with a Share button.

## Limits in v1

- Without an embedding model, goal similarity uses a 128-dimension hashing embedding: word overlap, no synonyms (see [Search by meaning](#search-by-meaning)).
- pgvector search is exact (no approximate index yet): fast enough for agent memory up to hundreds of thousands of items.
- Branch conditions are only looked for in the branch point's own results.
- Facts are a SQL API. There is no built-in recall step: agents read and write them through SQL tools you give them, as Pingu's `recall` and `remember` do.
- The log-mining agent and memory as a separate service are later phases.
