# 19 — Context Graph

## 1. Purpose

AgentSQL already records everything an agent does and learns: runs and steps (what was done and on what basis),
facts (what was learned), plans (how goals were reached), conversations, workspace files, and the feed of tools,
skills and agents. Each sits in its own table. A **context graph** connects them, so that the database can answer
questions that cross those stores:

- *What do we know about X?* The entities and facts around X, each with the step that established it.
- *Why did the agent do Y?* The decision, the inputs it had in front of it, and who allowed it.
- *Where did this come from?* The lineage of a file, a fact or a tool, back to the conversation that caused it.
- *What context does this run need?* A small, relevant subgraph assembled before the first model turn.

This follows the core thesis (01, 02): an agent's inspectability and learning should rest on the database, not on
the model's judgment or on harness code. A context graph makes the *why* of an agent's work as queryable as the
*what* already is.

## 2. Principles

1. **One graph over the existing stores, not a new store.** Nodes refer to rows that already exist (a run, a step, a
   fact, a file); the graph adds identity and edges, never a second copy of the data.
2. **Provenance on every edge.** Each edge records the run and step that created it. Nothing in the graph is
   unexplained.
3. **Exact first, learned later.** Edges the runtime can derive from what it records (a step wrote a file) are
   written by triggers, with no model. Edges a model infers (two names are the same entity; a message mentions a
   customer) come later, in the background, with a confidence.
4. **Time is part of the graph.** Edges have `valid_from` and `valid_to`. A superseded fact closes its edge instead
   of deleting it, so the graph can answer "what did we believe on Tuesday?".
5. **Plain SQL.** Traversal is recursive CTEs, so it runs on Postgres and PGlite alike, with no graph extension.
6. **Governed like everything else.** Tenant isolation, run access checks and scopes apply as they do to runs and
   memory; "forget" closes edges and removes what was derived only from them.

## 3. Data model

```sql
memory.nodes (
  node_id    uuid PRIMARY KEY,
  tenant_id  text NOT NULL,
  kind       text NOT NULL,   -- thread | run | step | tool | skill | agent | file | fact | entity | decision
  ref        text NOT NULL,   -- the row it stands for: a run_id, a step_id, a tool name, a file path, an entity key
  name       text NOT NULL,   -- what to call it
  aliases    text[],          -- other names (entities)
  props      jsonb,           -- small, display-only facts about it
  embedding  vector,          -- entities and decisions, for search (phase 2)
  created_at timestamptz,
  UNIQUE (tenant_id, kind, ref)
)

memory.edges (
  edge_id        uuid PRIMARY KEY,
  tenant_id      text NOT NULL,
  src            uuid NOT NULL REFERENCES memory.nodes,
  dst            uuid NOT NULL REFERENCES memory.nodes,
  rel            text NOT NULL,      -- see §4
  props          jsonb,
  confidence     numeric NOT NULL DEFAULT 1,
  source_run_id  uuid,               -- provenance
  source_step_id uuid,
  valid_from     timestamptz NOT NULL,
  valid_to       timestamptz,        -- NULL while it holds
  UNIQUE (tenant_id, src, rel, dst, valid_from)
)
```

Nodes are keyed by `(kind, ref)`, so the same run, file or entity is always the same node, whichever trigger
reaches it first. A file's `ref` is its workspace and path (`<workspace_id>:<path>`); an entity's `ref` is its
normalized name (§6).

## 4. Relations

| Relation | From → to | Written by | Phase |
|---|---|---|---|
| `in_thread` | run → thread | run insert | 1 |
| `subrun_of` | run → run | run insert (parent_run_id) | 1 |
| `step_of` | step → run | tool and subagent step commit | 1 |
| `called` | step → tool | tool step commit | 1 |
| `delegated_to` | step → agent | subagent step commit | 1 |
| `wrote` | step → file | workspace file write | 1 |
| `asserted` | step → fact | fact insert | 1 |
| `about` | fact → entity | fact insert (subject) | 1 |
| *the fact's predicate* | entity → entity | fact insert, when the object is a name | 1 |
| `made` / `reused` | run → tool, skill or agent | feed post / feed use | 1 |
| `decided` | step → decision | gate decisions, approvals, plan changes, ask_user answers | 3 |
| `informed_by` | decision → step | the step results in the model's context at the decision | 3 |
| `mentions` | message, file or step → entity | background extraction | 3 |
| `same_as` | entity → entity | entity resolution | 2 |

A fact `("billing service", "owner", "payments team")` becomes a `fact` node, an `about` edge to the entity
*billing service*, and an `owner` edge from *billing service* to *payments team*, all with the asserting step as
provenance. When a newer value supersedes the fact, the old `owner` edge gets its `valid_to`.

## 5. Queries

SQL functions, run-access checked like the trace functions:

- `memory.graph_node(kind, ref)`: a node's id.
- `memory.neighbors(node, depth => 1, rels => NULL, direction => 'both', at => now())`: the nodes within `depth`
  hops, with the edges that reach them, only edges valid at `at`.
- `memory.path(from, to, max_depth => 4)`: the shortest path between two nodes.
- `memory.lineage(node, max_depth => 6)`: provenance upward: the steps, runs and threads a node came from.
- `memory.context(question, vector, model, scope, k => 5, hops => 2, budget => 20, tenant)` (phase 2, built): what
  is known that bears on a question. Seeds: entities the question names (by name or alias, score 1); entities sharing
  a distinctive word with it, one found in at most two entity names (0.5 × the share of the name matched); with a
  vector, the `k` entities and the `k` facts nearest in meaning (their similarity, at least 0.5). The walk follows
  current, non-structural edges between entities, up to `hops` (at most 3), each hop × 0.6; `same_as` costs no hop
  and multiplies by its confidence. Each reached entity's current facts in `scope` are scored by reach × the fact's
  confidence × recency (0.8 + 0.2 / (1 + age in months)) and returned best first as lines, "subject — predicate:
  object (since date)", with the fact, entity, hops and source run; at most `budget`.

## 6. Entities and resolution (phase 2)

Phase 1 keys an entity by its normalized name (lower case, collapsed whitespace and punctuation), so "Billing
Service" and "billing  service" are one node. Phase 2 adds:

1. **Aliases**: a `same_as` edge, or a merged node keeping both names in `aliases`.
2. **Embedding match**: a new entity whose name embedding is within a threshold of an existing one in the scope is
   linked `same_as` with that confidence.
3. **Model confirmation**: only for matches in an uncertain band, by the cheap extractor model, in the background.

Resolution never rewrites facts; it adds `same_as` edges, which traversal follows.

As built:

- Entity names are embedded like facts (kind `entity` in `memory.embeddings`, by the embedding worker). When an
  entity's embedding is stored, `memory.resolve_entity` compares it with the 5 nearest entities: similarity at least
  `agentsql.graph_same_as` (default 0.93) links them `same_as` (method `embedding`, confidence = similarity); at
  least `agentsql.graph_ask_from` (default 0.85) queues a check in `memory.entity_checks`. Pairs already linked or
  checked are left alone.
- The executor's background loop decides checks (`EntityWorker`, purpose `same_entity`): the model of the run that
  last said something about either entity is shown both names and their facts and answers `{same, reason}`. Same
  links them (method `model`, confidence 0.9); different is kept, so the pair is never asked again. Unsure means
  different.
- By hand: `memory.alias_entity(a, b)` links two names at once (confidence 1, each in the other's `aliases`);
  `memory.unalias_entity(a, b)` closes the link and records the pair as different for good.

## 7. Using it in runs

- **Context at the start of a run** (phase 2, built): agents with the option `context_graph` (Pingu has it) get
  `memory.context(goal)` in their scope, looked up once before the first model turn (with the goal's embedding when
  an embedder is configured; `context_budget` facts, default 12; `context_hops`, default 2). The lines are kept in
  the run as a note step (source `context`, with the facts and runs they came from), which the first message shows
  under "What's known from earlier work". Runs with `memory_mode` off get nothing; a failed lookup is an event, and
  the run goes on.
- **A tool** (phase 2, built): Pingu's `explore_context(about, depth)` returns everything known around a subject
  or question, best first, with the run each fact came from.
- **remember and recall** keep their interface; they write and read facts, which are now part of the graph.

## 8. Decisions (phase 3)

The gate already records each step's policy outcome, approvals record who allowed what, plans record their changes,
and `ask_user` records the user's answer. Phase 3 turns each into a `decision` node, and links it with
`informed_by` to the step results that were in the model's context when it was made (the executor knows them: they
are the steps rendered into that turn). "Why did the agent refund this order?" is then `memory.lineage` from the
refund step's decision.

## 9. Background extraction (phase 3)

Reusing the `memory.extraction_jobs` queue (events-first, 07): a cheap model reads new messages, tool results and
files, and proposes entities and relations. Each proposal becomes an edge with `confidence < 1` and provenance to
its source. Personal data rules apply as for facts: extraction skips the categories memory never stores.

## 10. Studio

A **Graph** view: search for a node, see its neighborhood drawn as a diagram (mermaid, already in Studio), switch
depth and time, and open any node's source (a run's trace, a file, a fact's step). From a run's trace, "Show in
graph" opens the run's node.

## 11. Governance

- Tenant: every node and edge has `tenant_id`; the query functions read only the caller's tenant unless trusted.
- Access: `neighbors`, `path` and `lineage` check run access (`agentsql.require_run_access`) for run and step nodes
  they return, as the trace functions do.
- Forget: retracting a fact closes its edges; a deleted file's node keeps its history but loses current edges.
- Cost: phase 1 adds a few small inserts per committed tool step, in the same transaction; no model calls.

## 12. Phases

| Phase | Scope | Exit |
|---|---|---|
| **1. Structural graph** (built) | Tables, triggers for §4's phase-1 relations, backfill of existing data, `neighbors`, `path`, `lineage`, Studio Graph view | Any run, file or fact can be traced to its sources and neighbors from SQL and Studio |
| **2. Entities and context** (built) | Resolution (§6), `memory.context`, context at run start, `explore_context` | A run gets relevant prior knowledge it didn't ask for; measured on the memory benchmark |
| **3. Decisions and extraction** | Decision nodes and `informed_by`, background extraction | "Why" questions answered by `lineage` on the refund demo and the research agent |

## 13. Open questions

- Steps are the largest table; giving every committed tool step a node could be pruned to steps that wrote, asserted
  or decided something, if the graph grows too fast.
- Whether `memory.context` should rank with a personalized PageRank (better relevance) or the simpler hop-and-
  recency score (cheaper, explainable) by default.
- Cross-tenant entities (a shared company directory) are out of scope.
