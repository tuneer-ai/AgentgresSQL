# 19 — Context Graph

## 1. Purpose

Agentgres already records everything an agent does and learns: runs and steps (what was done and on what basis),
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
- `memory.lineage(node, max_depth => 6)`: provenance upward: the steps, runs and threads a node came from; from a
  decision, the step that made it and what informed it.
- `memory.why(node, limit => 20)` (phase 3, built): for a step, a file or fact a step made, a run, or a decision, the
  decisions behind it (what, who, when) and, for each, what informed it: the run's goal and the step results in view,
  with a short excerpt of each.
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

As built (no executor change: triggers on steps and approvals, `memory.graph_decide`):

| Decision (`props.what`) | Made when | Decided by | Informed by |
|---|---|---|---|
| `act` "called issue_refund", "delegated to fraud_check" | a step of a `write` tool, a subagent, or a builder tool (`build_tool`, `define_*`, …) commits or fails | `agent:<name>` | the goal, and the run's committed or failed tool, subagent and message steps after the last compaction and before this step, the latest 8 (what the model had in view; steps of the same turn hadn't happened yet) |
| `plan` "changed its plan" | `update_plan` commits | the agent | as for `act` |
| `answer_given` "gave its answer" | the output step commits | the agent | as for `act` |
| `policy` "refund_cap asked for approval of issue_refund" | a step's `policy_result` has `deny`, `require_approval` or `warn` | `policy:<name>` | (the policy's own check) |
| `approval` "alice approved issue_refund: photos verified" | an approval is approved or denied | the approver | the `policy` decision that asked for it |
| `answer` "the person answered: …" | `ask_user` is answered | the run's invoker | (later decisions are informed by its step) |

Reads are not decisions. Each decision is linked `decided` from its step. `memory.graph_backfill_decisions()` adds
those recorded before phase 3 (run once on upgrade, and by `graph_backfill`). Studio's graph page shows a **Why**
section for steps, files, facts, runs and decisions.

## 9. Background extraction (phase 3)

Reusing the `memory.extraction_jobs` queue (events-first, 07): a cheap model reads new messages, tool results and
files, and proposes entities and relations. Each proposal becomes an edge with `confidence < 1` and provenance to
its source. Personal data rules apply as for facts: extraction skips the categories memory never stores.

As built: a queue of its own, `memory.graph_extractions` (one job per run; `extraction_jobs` is keyed by plan).

- **When.** A run of an agent with the option `graph_extraction` (Pingu has it) succeeds, and its memory isn't off.
- **What the model reads.** `claim_graph_extraction` labels the run's material, about 30k characters at most:
  - `[goal]`: the run's input;
  - `[S<seq>]`: each committed tool, subagent or message step, with the tool's arguments and result;
  - `[answer]`: the run's answer;
  - `[F<n>]`: each text file its steps wrote.

  It leaves out memory and bookkeeping tools (recall, remember, explore_context, update_plan, search_chats,
  read_chat, list_files, skills), whose results restate what's already known.
- **Which model.** The memory scope's `extractor_model`, else the run's model (purpose `extract_graph`, in the
  executor's background loop).
- **What the model returns.** `{entities: [{name, type, sources}], relations: [{subject, relation, object, source,
  confidence}], facts: [{subject, predicate, value, source, confidence}]}`.
- **How it's applied.** `apply_graph_extraction` adds:
  - entity nodes;
  - `mentions` edges, from the passage's node (the run, step or file) to the entity, at confidence 0.7;
  - relation edges between entities, at the model's confidence clamped to 0.3–0.9 (default 0.7).

  All of them carry `props.method = 'extraction'`, the scope, the source label and the job, with the run and step as
  provenance. The job's `found` counts entities, relations, mentions and what was skipped.
- **What's skipped.** Names or relations with personal data or secrets (`contains_pii`, `contains_secret`, as for
  facts), labels the model made up, the graph's own relations, and a relation a current fact already states for the
  subject in the scope.
- **Facts from the conversation (mid-chat memory).** Each message the person sends is a run, so this pass runs after
  every message, not only when a conversation ends. `facts` are what the person said in it: about themselves
  (subject `me`: name, role, team, employer, location, projects, how they like answers) or about their work. Each is
  saved with `upsert_fact` as the person's own fact (owner = the run's invoker, source `said`, confidence 0.5–0.9,
  default 0.8), exactly where `remember_about_user` and `remember` would put it. So the agent doesn't have to call
  those tools for memory to keep up. A newer value replaces an older one. A fact is kept only if all of these hold:
  - its source is the person's own words: `[goal]`, a message step, or their answer to `ask_user`. Never a tool
    result, a file or the agent's answer;
  - it isn't personal data, a secret or a file name;
  - the run didn't already save that subject and predicate, and didn't forget it (`forget_about_user`);
  - for subject `me`, fewer than 50 are saved.

  At most 10 per message. The job's `found` counts `facts`. Agent option `fact_extraction: false` turns this off;
  memory mode `off` (incognito) does too, as for the rest of extraction.
- **Stated beats noticed.** When a fact is stored for a subject and predicate, current extracted edges with that
  relation from that subject (same scope) are closed (`settled_by_fact`): confirmed if the same, replaced if not.
- **Reading it.** `memory.context` walks extracted edges at their confidence and shows them after the facts they
  rank with, as "subject — relation: object (noticed date, unconfirmed)", only in their scope. New entity nodes are
  embedded and resolved like any other (§6).

## 10. Studio

A **Graph** view: search for a node, see its neighborhood drawn as a diagram (mermaid, already in Studio), switch
depth and time, and open any node's source (a run's trace, a file, a fact's step). From a run's trace, "Show in
graph" opens the run's node.

As built:

- **The knowledge view (default)** shows what agents know and made, not how they worked (`memory.graph_view`,
  breadth-first over `memory.view_edges`):
  - between entities: stated facts, relations extraction noticed (drawn dashed, "unconfirmed"), and `same_as`;
  - a run `made` a file, `learned` about an entity (a fact one of its steps stated), and `mentions` one;
  - a run is `in_thread` of a conversation or under another run; a file is attached to a conversation or mentions
    an entity.

  Steps are folded into their run. Tools, skills, agents, decisions and fact nodes aren't drawn: a fact is its edge.
  Runs are labeled by their goal and conversations by their title (`memory.node_label`).
- **Centering.** Opening a step or decision centers the view on its run, and a fact on its subject
  (`memory.view_center`); the page says what it's shown with. A tool, skill or agent has only the activity view.
- **Show activity** draws every step, tool and decision, as `memory.neighbors` sees them, except `informed_by`: what
  informed a decision is read as text in **Why** (`memory.why`), never drawn. Decisions say what they acted on
  ("wrote outputs/docs/billing.md", "edited …", "ran Python, saving …", "remembered Billing Service — owner").
- **Lines.** Lines have arrows (subject to object, maker to made) and their relation as a label, up to 60 lines.
- **Where to start.** With nothing chosen, the page shows the most connected entities, the latest facts (each opens
  its subject) and the latest files (`memory.graph_overview`).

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
| **3. Decisions and extraction** (built) | Decision nodes and `informed_by`, background extraction | "Why" questions answered by `lineage` on the refund demo and the research agent |

## 11a. Personal and shared (built)

Edges have an owner, like facts (07 §8b). Edges from a fact carry the fact's owner (`about`, `asserted`, its
predicate); what extraction noticed is the run invoker's; `same_as` is shared, or the person's when one of the
names is only theirs, and isn't made when the names belong to different people. Uniqueness and supersession are per
owner. Every read follows "shared or mine": `memory.context` (as `p_viewer`), the knowledge view (`memory.edge_at`),
`neighbors`, `path`, `lineage`, `graph_search`, `graph_overview`, and `graph_visible` (a fact node by its fact's
owner, an entity by whether the viewer sees any edge of it). The page marks the viewer's own lines and rows
"Yours", with Share on what extraction noticed. Migration V0022 made what extraction had already noticed the run
invoker's.

## 13. Open questions

- Steps are the largest table; giving every committed tool step a node could be pruned to steps that wrote, asserted
  or decided something, if the graph grows too fast.
- Whether `memory.context` should rank with a personalized PageRank (better relevance) or the simpler hop-and-
  recency score (cheaper, explainable) by default.
- Cross-tenant entities (a shared company directory) are out of scope.
