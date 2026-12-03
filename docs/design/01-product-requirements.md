# 01 — Product Requirements

## 1. Summary
Agentgres lets teams **build, run, govern and improve AI agents using SQL**, on any Postgres. An agent's definition (model, instructions, tools, policies), its execution (plans, steps, tool calls, waits), its history (traces, outcomes) and its learned memory (successful plans) are all relational data. The result: agents that are **governed before they act, auditable after, and cheaper and more reliable the more they run.**

## 2. Problem

### 2.1 The core problem
Enterprises want agents to take real actions (refunds, provisioning, ticket triage, data fixes), but production agents today are:
1. **Ungoverned at the moment of action.** Tool calls go straight to APIs. Guardrails live in ad-hoc framework code, if at all. No guaranteed pre-check, spend cap, or approval gate.
2. **Opaque.** State is scattered across framework memory, logs, vector stores and tracing tools. Questions like "which runs touched customer X, used tool Y and failed?" need several tools and custom glue.
3. **Not durable.** Long-running agents (hours to weeks) lose their place on crashes or deploys, or duplicate side effects on retry.
4. **Amnesiac about procedure.** Agents re-plan from scratch every time. Nothing records *which plans worked* and reuses them, so cost and variance never fall.
5. **Platform-locked.** The governed options (AWS AgentCore, Databricks Agent Bricks, Snowflake Cortex Agents) each only work inside one vendor's cloud. Hybrid and regulated enterprises can't standardize on them.

### 2.2 Who feels it
- **Platform/infra teams** pushed to "let agents do ops," who need control, audit and cost limits.
- **Security/compliance** who must prove what an agent did, why, and who approved it.
- **Data teams** fluent in SQL but not agent frameworks.
- **AI/ML teams** who want evals, replay and continuous improvement without a separate tracing stack.

### 2.3 Why now
- Agents with tool access are moving from pilots to production; durable execution demand is exploding (Temporal valued at $12.55B in Sep 2026).
- Every major data platform is converging on "agents as governed data" but keeps it proprietary.
- Agents write SQL well; SQL is the most widely known declarative language in enterprises.

## 3. Personas
| Persona | Goal | Key needs |
|---|---|---|
| **Data engineer / analyst (builder)** | Ship a useful agent without learning a framework | Define agents and tools in SQL; run over tables; test with evals |
| **Platform engineer (operator)** | Run agents reliably at scale | Durable execution, scaling, rate limits, observability |
| **Security / compliance (governor)** | Prevent harm; prove control | Pre-action policies, approvals, RLS pass-through, immutable audit |
| **AI engineer (improver)** | Raise quality, lower cost | Replay, eval gates, plan memory, model swaps |
| **Business approver (human-in-the-loop)** | Approve risky actions quickly | Clear approval requests with context; one-click approve/deny |
| **External AI agent (MCP client)** | Use governed agents and data as tools | MCP server exposing runs, agents, memory with the same policies |

## 4. Goals and non-goals

### Goals
- G1. Define models, tools, agents, policies, budgets, evals and memory scopes **entirely in SQL**.
- G2. Run agents as **SQL calls**: single run, set-based (per row), trigger/event-driven, scheduled.
- G3. **Enforce policy before every side effect**, inside the database, non-bypassable by executors.
- G4. **Durable execution:** survive crashes, resume from the last committed step, support waits of days or more.
- G5. **Subagents** as first-class child runs with inherited, narrowing policy and rolled-up budgets.
- G6. **Everything queryable:** runs, steps, tool calls, reasoning, costs, approvals, outcomes.
- G7. **Learning memory:** extract plans from successful runs; reuse via identical/closest/structural match.
- G8. **Replay, diff and eval gates** for safe change management.
- G9. **Runs on any Postgres**, from embedded PGlite to managed services, plus on-prem/hybrid.
- G10. **MCP in and out:** consume MCP tools; expose Agentgres as an MCP server.

### Non-goals (v1)
- Writing complex control flow in SQL (loops/branches are left to the model plus the plan DAG).
- A visual agent builder UI (later; SQL clients and notebooks first).
- Training or fine-tuning models.
- Replacing general workflow engines for non-agent workloads.
- Infrastructure provisioning (the earlier CSQL idea; see 12).
- True ACID across external tool calls (impossible; sagas are used instead).

## 5. Functional requirements

### 5.1 Definition (catalog)
- FR-1 Create/alter/drop **models** (provider, model name, parameters, secret reference).
- FR-2 Create/alter/drop **tools** of kinds: `sql`, `mcp`, `http`, `agent` (subagent), with typed parameters, description, side-effect class (`read`/`write`), idempotency support, timeout, concurrency limit.
- FR-3 Create/alter/drop **agents**: model, instructions, tools, output schema with checks, memory scope, max steps, per-run budget, version.
- FR-4 Create/alter/drop **policies** at phases `on_run_start`, `before_tool`, `before_output`, `before_memory_write`, with actions `deny`, `require_approval`, `warn`.
- FR-5 Create **budgets** at run, agent, principal, tenant scope (USD, tokens, steps).
- FR-6 Create **evals** (SQL queries returning a score) and attach deploy gates to agent changes.
- FR-7 Agent and tool **versioning**; every run pins the versions it used.

### 5.2 Execution
- FR-8 `run_agent(agent, input, options)` returns a run handle; sync (wait) and async modes.
- FR-9 Set-based execution via `LATERAL` over tables.
- FR-10 Trigger-based and scheduled runs.
- FR-11 Step lifecycle with states and transitions per 05; claims via leases.
- FR-12 Waits: `approval`, `timer`, `event`, `child_runs`.
- FR-13 Subagents: fan-out, join (all/any/n-of), depth and fan-out limits.
- FR-14 Cancellation of runs and subtrees.
- FR-15 Output validation against the agent's output schema.
- FR-16 Context compaction for long runs with stored summaries.
- FR-17 Idempotency keys for write tools; compensation hooks.

### 5.3 Governance
- FR-18 Policies evaluated by DB trigger; only the trigger can set `allowed`.
- FR-19 Approvals queue with approve/deny/expire, approver identity, reason.
- FR-20 Run executes with the invoker's data permissions (RLS pass-through) for SQL tools.
- FR-21 Budget enforcement with row locking across subagents.
- FR-22 Judge steps (LLM-evaluated policies) as explicit prerequisite steps.
- FR-23 Immutable audit of runs, steps, decisions, approvals, policy versions.

### 5.4 Observability and improvement
- FR-24 Every step records thought, tool, args, result (or reference), tokens, latency, cost, policy result.
- FR-25 Replay a run with overrides (model, instructions, tool stubs) and diff results.
- FR-26 Outcomes/feedback API (human labels, automated scores).
- FR-27 Export finished runs to Iceberg/Parquet.

### 5.5 Memory
- FR-28 Background extraction of plans (Gherkin scenarios → DAG) from finished runs using a cheap model.
- FR-29 Match API: `identical`, `closest`, `structural`, `identical_then_closest`.
- FR-30 Plan scoring, merging of identical plans, decay, promotion, retirement.
- FR-31 Procedural lookups per tool/step; semantic facts with provenance.
- FR-32 Ingest external events (e.g., system logs) and mine flows into memory.
- FR-33 Memory scoping per tenant/agent with RLS; deletion cascades to derived memory.

### 5.6 Sandboxing (detail in 13)
- FR-38 Per-run sandbox modes: `live`, `shadow` (writes suppressed, intent recorded), `stub` (recorded/mocked tools), `fork` (data fork + sandbox endpoints).
- FR-39 Tool sandbox declarations (`skip`, `mock`, `redirect`, `dry_run`, `deny`); sandboxed runs never reach real write endpoints by default.
- FR-40 Isolated runtime for `code` tools and other risky tools (microVM/gVisor/WASM, no egress by default, resource limits).
- FR-41 Environments (`dev`/`staging`/`prod`) with default sandbox modes; promotion via eval and shadow gates; instant rollback.
- FR-42 Shadow traffic mirroring and shadow-vs-live agreement reports; fork data diffs.

### 5.7 Evaluation (detail in 14)
- FR-43 Eval datasets and cases (from runs, manual, synthetic, imported) with expected outputs, trajectories and policy outcomes.
- FR-44 Scorers: exact, numeric, schema, SQL, trajectory, policy, LLM judge, human, cost, latency.
- FR-45 Eval suites as deploy gates for agent, model and policy changes; paired comparison vs baseline with confidence intervals.
- FR-46 Policy tests required before a policy version activates.
- FR-47 Red-team/safety suites (prompt injection, bypass attempts, exfiltration).
- FR-48 Memory evaluation (extraction fidelity, retrieval precision, reuse lift, learning curve).
- FR-49 Online monitors with sampling, alerts and actions (notify, pause, rollback, require approval).

### 5.8 Interfaces
- FR-34 SQL function API (all features).
- FR-35 MCP server exposing agents, runs, approvals, memory search.
- FR-36 HTTP API for apps and approvers.
- FR-37 TypeScript SDK for executors and clients; plugin interfaces for models, tools, memory, judges.

## 6. Non-functional requirements
| ID | Requirement | Target (v1 production) |
|---|---|---|
| NFR-1 | Step overhead (excluding model/tool time) | p95 < 50 ms on Postgres |
| NFR-2 | Policy evaluation latency | p95 < 10 ms for SQL-only policies |
| NFR-3 | Durability | No lost committed step; resume after executor crash within lease timeout (default 60 s) |
| NFR-4 | Exactly-once side effects | For tools that honour idempotency keys |
| NFR-5 | Throughput per Postgres primary | ≥ 1,000 step writes/s (roughly 10K active runs) |
| NFR-6 | Embedded footprint | PGlite + executor runs in a single Node process |
| NFR-7 | Portability | Same schema on PGlite, Postgres 15+, Neon, Supabase, Lakebase, Snowflake Postgres, RDS/Aurora, AlloyDB |
| NFR-8 | Security | No secrets in tables (references only); least-privilege roles; audit append-only |
| NFR-9 | Isolation | Tenant isolation via RLS; memory never crosses tenants |
| NFR-10 | Openness | Open-source core (Apache-2.0 proposed); no proprietary storage format |

## 7. Success metrics
- **North star:** cost per successful run falls over time on a fixed workload as plan reuse rises.
- Plan reuse rate (% of runs using an identical or closest plan).
- Success rate and variance (p90 steps/run) before vs after memory.
- Policy coverage: % of write-tool calls preceded by policy evaluation (target 100%).
- Mean time to answer an audit question (target: one SQL query).
- Time to first agent for a SQL-fluent user (target < 30 min).
- Adoption: design partners in production (target 3 by beta).

## 8. Reference use cases
1. **Refund approval agent** (demo): verify order → fraud subagent → approve/deny/escalate; refunds over $500 need approval; fraud check required first; no PII in output.
2. **IT ticket triage:** classify, enrich from CMDB (SQL tool), route or auto-resolve; learned plans per ticket type.
3. **Log-mining agent:** reads system logs, mines recurring flows into memory, reuses them next time a similar question is asked (from the memory DB design).
4. **Data quality fixer:** detects anomalies, proposes fixes as steps, requires approval for writes, records outcomes.
5. **Batch enrichment:** run an agent over every open ticket/row with `LATERAL`, with budgets and rate limits.
