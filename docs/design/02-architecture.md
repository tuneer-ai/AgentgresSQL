# 02 — Architecture

## 1. Design principles
1. **Agents are data plus a loop.** All durable state lives in the database; the loop is a stateless worker.
2. **The database is the source of truth and the enforcement point.** Policies run as triggers; privileges stop executors from bypassing them.
3. **Every state change is a commit.** That gives crash recovery, replay and audit for free.
4. **Keep long work out of transactions.** Model and tool calls happen outside database transactions; only state transitions are transactional.
5. **Postgres-compatible, cloud-neutral.** No proprietary storage; the same SQL from PGlite to managed Postgres.
6. **Hot path small, history elsewhere.** Active state stays in Postgres; finished runs stream to the lakehouse for analytics and mining.
7. **Memory behind an API.** Executors call `memory.*` functions only; storage can move without changes.
8. **Open interfaces.** SQL, MCP and HTTP in; MCP, HTTP and SQL tools out.

## 2. Component overview

```mermaid
flowchart TB
  subgraph Clients
    C1[SQL clients / BI / apps]
    C2[AI agents via MCP]
    C3[Humans: approvals, review]
  end
  IF[SQL + MCP + HTTP interface]
  subgraph CP[Control plane database: PGlite or Postgres]
    CAT[Catalog: models, tools, agents, policies, budgets, evals]
    RS[Run state: runs, steps, waits, approvals]
    POL[Policy engine: triggers, constraints, RLS]
    MEM[Memory: plans, scenarios, facts, indexes]
  end
  EX[Executor workers: stateless, TypeScript]
  MG[Model gateway: budgets, routing, fallback]
  TL[Tools: SQL, MCP, HTTP, subagents]
  OS[Object storage: large payloads]
  MW[Memory worker: extraction, scoring]
  LH[Run history: Iceberg/Parquet via CDC]
  AN[Analytics: DuckDB / Spark: evals, plan mining]

  C1 & C2 & C3 --> IF --> CP
  CP <--> EX
  EX --> MG
  EX --> TL
  EX --> OS
  CP --> MW --> MEM
  CP --> LH --> AN --> MEM
```

ASCII fallback:
```
 SQL clients    AI agents (MCP)    Humans (approvals)
        \             |                 /
         +---- SQL + MCP + HTTP interface ----+
                         |
   +-------- Control plane DB (PGlite -> Postgres) --------+
   | Catalog | Run state | Policies (triggers) | Memory    |
   +--------------------------------------------------------+
        ^  claim/commit            |  CDC          ^ plans
        |                          v               |
   Executor workers (stateless) ---+--> Run history (Iceberg) --> Analytics (DuckDB/Spark)
     |          |          |                                      |
 Model gateway  Tools   Object storage            Memory worker <-+
```

## 3. Components

### 3.1 Control plane database
- **Engine:** PGlite (embedded/dev/edge/browser) or Postgres 15+ (production; any managed flavour).
- **Schemas:** `agentsql` (catalog + runtime), `memory`, `agentsql_audit`.
- **Responsibilities:** store definitions and state; enforce policies (triggers), constraints, RLS and privileges; provide claim queues (`FOR UPDATE SKIP LOCKED` on Postgres, live queries on PGlite); notify executors (`LISTEN/NOTIFY` on Postgres; live extension on PGlite); expose the SQL function API.
- **Must not:** call models or external APIs inside transactions. Optional `pg_net`/`http` use is out of scope for v1.

### 3.2 Interface layer
- **SQL:** functions in `agentsql.*` and `memory.*` (see 03, 08). Native DDL later through a parser front end.
- **MCP server:** a small service exposing tools (`run_agent`, `get_run`, `list_approvals`, `decide_approval`, `search_memory`, …) mapped to SQL functions with the caller's identity.
- **HTTP API:** REST/JSON for apps and approval UIs; same mapping and auth.

### 3.3 Executor workers (runtime)
- TypeScript (Node/Bun/Deno; browser worker for PGlite demos).
- Stateless: can be killed any time; everything needed is in the database.
- Loop: claim → build context → call model → propose step → (policy trigger) → execute tool or start child run → write result → commit → repeat (see 05).
- Pluggable: `ModelProvider`, `ToolAdapter`, `MemoryProvider`, `PolicyJudge`, `PayloadStore` interfaces (see 08).
- Optional durability substrate: DBOS (Postgres-native durable workflows) for leases, retries and scheduling, if it saves time versus the built-in lease mechanism.

### 3.4 Model gateway
- Library-embedded or a separate service.
- Per-tenant/agent token and request budgets, priority classes (interactive > batch), provider routing and fallback, retries with jitter, response caching for identical prompts (optional), cost accounting written back to steps.

### 3.5 Tools
- **SQL tools** run in the control-plane DB, or a federated data source, *as the invoker* (role switch / RLS context).
- **MCP tools** via MCP client connections (stdio or HTTP).
- **HTTP tools** with declared request templates and auth references.
- **Agent tools** create child runs (subagents).
- Every tool declares side-effect class, idempotency support, timeout and concurrency limit.

### 3.6 Object storage (payload store)
- Large tool results, documents, attachments and full prompts above a size threshold (default 64 KB) go to object storage; rows hold an opaque `payload_ref`.
- Never exposed through public APIs as raw paths/URLs (memory API rule extends here); access goes through `agentsql.get_payload(ref)` with permission checks.

### 3.7 Memory worker
- Consumes finished runs (events-first), runs extraction with a cheap model, normalizes into Gherkin scenarios and plan DAGs, computes indexes, merges identical plans, updates scores (see 07).
- Can run in-process (embedded) or as a separate service.

### 3.8 History and analytics
- CDC/outbox from finished runs → Iceberg/Parquet (Cloudera, Databricks, Snowflake and S3 compatible).
- DuckDB or Spark for evals, failure analysis and large-scale plan mining; results flow back into memory.

## 4. Key flows

### 4.1 Single run
```mermaid
sequenceDiagram
  participant U as Invoker (SQL)
  participant DB as Control plane DB
  participant X as Executor
  participant M as Model gateway
  participant T as Tool
  U->>DB: SELECT agentsql.run_agent('refund_agent', input)
  DB->>DB: insert run (pending), on_run_start policies
  DB-->>X: notify (new runnable run)
  X->>DB: claim run (lease)
  X->>DB: memory.match_plan(goal)
  X->>M: model call (context + plan hints)
  M-->>X: proposed action
  X->>DB: insert step (proposed)
  DB->>DB: trigger: evaluate policies -> allowed / blocked / awaiting_approval
  alt allowed
    X->>T: execute tool (idempotency key)
    T-->>X: result
    X->>DB: write result, commit step
  else blocked
    X->>M: feed back reason, re-plan
  else awaiting_approval
    X->>DB: release lease; run -> waiting
  end
  X->>DB: final output -> before_output policies -> run succeeded
  DB-->>U: result (sync mode) or run_id (async)
```

### 4.2 Approval pause and resume
1. Trigger sets step `awaiting_approval`, inserts `approvals` row, run → `waiting` with a wait of kind `approval`.
2. Executor releases the lease; no compute is used while waiting.
3. Approver calls `agentsql.decide_approval(id, 'approve', reason)`.
4. Trigger re-evaluates the step with approval granted → `allowed`; the run becomes `runnable`; any executor claims and continues.

### 4.3 Subagent fan-out/join
Parent step with tool kind `agent` → creates child runs (`parent_run_id`, `root_run_id`, inherited policies, budget share) → parent waits (`child_runs`, mode `all|any|n`) → children finish → wait resolves → parent resumes with child outputs as the step result.

### 4.4 Learning loop
Run finishes → outcome recorded → memory worker extracts plan → indexes/merges → future runs retrieve via `memory.match_plan` → outcomes update plan scores.

## 5. Deployment modes
| Mode | Database | Executor | Use |
|---|---|---|---|
| **Embedded** | PGlite (file or memory) | Same Node process | Dev, tests, CLIs, per-app agents |
| **Browser** | PGlite in Web Worker (IndexedDB) | Page or same worker | Demos, local-first apps |
| **Server/cluster** | Postgres (+ PgBouncer) | N stateless workers (containers/K8s) | Production |
| **Serverless** | Managed Postgres (Neon, Lakebase, Supabase, Aurora) | Functions woken by queue/timer/webhook; run 1–N steps then exit | Spiky load, long waits |
| **Hybrid/on-prem** | Customer Postgres | Customer K8s; model gateway to private or public models | Regulated enterprises (Cloudera base) |

## 6. Technology choices and rationale
| Decision | Choice | Alternatives considered | Rationale |
|---|---|---|---|
| Control-plane engine | Postgres / PGlite | DuckDB, SQLite, custom | Triggers, constraints, PL/pgSQL, RLS, pgvector, live queries; one schema from embedded to cloud. DuckDB lacks triggers/RLS and has a single writer; it's kept for analytics |
| Analytics engine | DuckDB / Spark on Iceberg | ClickHouse | Lakehouse-native, fits Cloudera/Iceberg; reads Postgres directly |
| Executor language | TypeScript | Python, Go | PGlite is JS/WASM; MCP SDKs mature; runs in browser, Node, edge. Python SDK client later |
| Durability | Built-in leases; optional DBOS | Temporal | Postgres-native, no extra infra; DBOS can replace the custom lease code |
| Vector search | pgvector | Dedicated vector DB | Good to millions of plans; swappable behind memory API |
| Policy language | SQL expressions + PL/pgSQL; optional Cedar import later | OPA/Rego, Cedar only | Policies need joins over run history and budgets; SQL is native |
| Syntax | Functions (MVP) → native DDL via parser front end | DuckDB/PG parser extension | Functions ship now and are portable to managed Postgres where extensions are restricted |

## 7. Trust boundaries
1. **Invoker ↔ interface:** authenticated (OIDC/JWT/DB role); identity propagated to the run.
2. **Executor ↔ database:** executor role is least-privilege; it cannot set `allowed`, alter policies or delete audit.
3. **Executor ↔ model/tools:** secrets fetched by reference from a secret store; never stored in rows.
4. **Tenant ↔ tenant:** RLS on every runtime and memory table keyed by `tenant_id`.
5. **Memory ↔ callers:** only via `memory.*` functions; no table or storage access.

## 7a. Sandboxing and evaluation components (details in 13, 14)
- **Sandbox manager** (in the control plane + executor): resolves a run's sandbox mode, routes tool calls (`skip`/`mock`/`redirect`/`dry_run`/`deny`), creates and destroys data forks through `DataForkProvider` plugins, and produces fork diffs.
- **Code sandbox pool**: isolated runtimes (microVM/gVisor; WASM in embedded mode) for `code` tools, no egress by default.
- **Eval runner**: executes datasets × scorers inside sandboxes, computes aggregates and confidence intervals, enforces gates on agent/model/policy changes.
- **Monitors**: sample live runs, score them, raise alerts and trigger actions (notify, pause, rollback, require approval); scores feed outcomes and memory.

## 8. Failure model (summary; details in 05)
| Failure | Behaviour |
|---|---|
| Executor crash | Lease expires; another executor reclaims; committed steps aren't redone; in-flight write tool is retried with the same idempotency key |
| Model/tool timeout | Step `failed` with retry policy; after max retries, the run fails or the model is told and can re-plan |
| DB failover | Executors reconnect; uncommitted transitions retried; leases re-established |
| Policy evaluation error | Fail closed: step `blocked` with `policy_error` |
| Budget exhaustion | Run `budget_exceeded`; subtree cancelled |

## Addendum (0.2.4): where tool code runs

| Kind | Runs in |
|---|---|
| `sql` | Postgres (read-only transaction when declared `read`) |
| `code` | WebAssembly sandbox: JavaScript in QuickJS inside the executor; Python in Pyodide in a locked-down child process |
| `function` | The author's AWS Lambda function, HTTP endpoint, or (development) a local process |
| `http`, `mcp` | The remote service |
| `agent` | A child run, claimed by any executor |

Uploaded code never runs natively inside the executor.
