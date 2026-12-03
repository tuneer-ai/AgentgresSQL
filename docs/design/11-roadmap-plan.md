# 11 — Roadmap, Plan, Risks and Decisions

## 1. Phases
| Phase | Duration | Team | Scope | Exit criteria |
|---|---|---|---|---|
| **1. Demo** | 1–2 weeks | Founder + AI coding tools | PGlite + TypeScript executor; L1 functions for models/tools/agents/policies; refund agent; policy trigger; approval pause/resume; fraud subagent; basic plan reuse (identical hash + embedding); stub model swappable for Claude | End-to-end demo; blocked step visible; approval resumes run; second run reuses plan |
| **2. Open-source alpha** | +4–6 weeks | 2 engineers | Postgres support; MCP tool adapter; HTTP/SQL tools; leases/reaper; idempotency; replay (stub mode); `shadow`/`stub` sandboxes + tool mocks (13); datasets, deterministic scorers, eval gates, policy tests (14); budgets; `npm` packages; docs; examples | Public repo; 3 example agents; CI on PGlite + Postgres running eval suites |
| **3. Learning memory v1** | +4–6 weeks (parallel to 2) | 1–2 engineers (ML-leaning) | Gherkin extraction with cheap model; normalization; plan DAG; identical/closest/structural matching; scoring/lifecycle; procedures; facts; `memory.stats`; extraction eval set | Reuse rate and cost-per-success chart on a fixed workload |
| **4. Production beta** | ~3–4 months total | 4–5 engineers | Multi-tenancy + RLS; model gateway; payload store; outbox → Iceberg; MCP server; HTTP API + approvals UI (minimal); OTel; load tests (09 §10); hardening; `fork` sandboxes (Neon/Lakebase/Tiger/Postgres template/PGlite), `code` tools in isolated runtime, environments + shadow traffic (13); judge scorers, red-team suites, online monitors (14); 2–3 design partners | Design partners in production; SLOs met in load tests; release gated by eval suite |
| **5. Enterprise-ready** | 6–9 months total | 6–8 engineers | SSO/SCIM; grant management UI; audit exports/SIEM; hybrid/on-prem packaging (Helm); credential broker; managed-Postgres certification (Lakebase, Snowflake Postgres, Aurora, AlloyDB, Neon, Supabase); L2 syntax front end; memory service mode | First paid enterprise deployments |

### Context graph (19)
| Step | Scope |
|---|---|
| 1. Structural graph | Nodes and edges over runs, steps, threads, tools, files, facts and the feed, written by triggers; traversal (`neighbors`, `path`, `lineage`); Studio Graph view |
| 2. Entities and context | Entity resolution; `memory.context`; context at run start; `explore_context` tool |
| 3. Decisions and extraction | Decision nodes linked to what informed them; background extraction of entities and relations |

## 2. Phase 1 demo spec (detailed)
**Setup:** `npx agentsql demo` starts PGlite (file-backed), creates schema, seeds `orders`, `customers`, `support_tickets`.

**Objects:**
- Models: `claude` (Anthropic) and `stub` (deterministic scripted responses).
- Tools: `get_order` (SQL), `fraud_check` (agent tool → `fraud_agent`), `issue_refund` (mock MCP/HTTP with idempotency counter).
- Agents: `refund_agent`, `fraud_agent`.
- Policies: `refund_cap` (approval > $500), `fraud_first` (deny), `no_pii_out` (deny).
- Memory scope: `refund_memory`.

**Script:**
1. `run_agent` for a $42 refund → succeeds; trace shows 4–5 steps; plan extracted.
2. `run_agent` for a $900 refund → `awaiting_approval`; run waits with no executor lease.
3. `decide_approval(..., 'approve')` → run resumes and succeeds.
4. Model attempts `issue_refund` before `fraud_check` (scripted) → `blocked` with message; model re-plans.
5. Third similar $42 request → `plan_source = 'identical'`; fewer tokens and steps.
6. Kill the executor mid-`issue_refund` → restart → same idempotency key; refund counter shows exactly one refund.
7. Audit queries from 06 §12 and the north-star query from 09 §5.3.

## 3. Team plan
| Role | Phase 2–3 | Phase 4 | Phase 5 |
|---|---|---|---|
| Runtime/DB engineer | 1 | 2 | 2 |
| Memory/ML engineer | 1 | 1–2 | 2 |
| Integrations (MCP/HTTP/SDK) | 0.5 | 1 | 1 |
| Frontend (approvals/admin UI) | – | 0.5 | 1 |
| DevRel/docs | 0.5 | 0.5 | 1 |
| Product (founder) | 1 | 1 | 1 |

## 4. Acceleration choices
- Build on **DBOS** for durability if it fits (saves ~3–4 weeks of lease/retry/scheduling work).
- Reuse **pgvector, MCP SDKs, PGlite, Postgres triggers**; write only the agent layer, policies and memory.
- Ship **L1 functions only**; L2 syntax later or never.
- One narrow demo domain with a visible learning curve.

## 5. Risks and mitigations
| Risk | Impact | Mitigation |
|---|---|---|
| Memory extraction quality is poor | No learning story | Eval set early; human-reviewed promotion; start with identical-hash reuse, which is robust |
| Executor correctness (leases, exactly-once) | Duplicate side effects | DBOS or exhaustive crash tests; idempotency keys; uncertain-outcome handling |
| Postgres write throughput at scale | Ceiling at ~10K active runs per primary | Payload offload, partitioning, hot/cold split, sharding by root run |
| Platform vendors ship equivalent features | Shrinking window | Open source + portability + hybrid; integrate with their Postgres offerings |
| SQL seen as niche | Adoption | SDKs, MCP and HTTP as first-class; pitch outcomes |
| Policy expressiveness vs safety | Bad policies block everything or nothing | Compile-time validation; `warn` mode rollout; `explain_policies`; policy tests |
| Model-judge latency/cost | Slow runs | Judges only where needed; cheap models; caching |
| **IP/employment overlap with Cloudera's agentic platform work** | Legal/ownership risk | Review employment agreement (IP assignment, outside activities) before building; decide early: Cloudera initiative vs Tuneer.AI venture |

## 6. Open questions
1. Cloudera initiative or Tuneer.AI venture? (Determines team, license, go-to-market.)
2. License: Apache-2.0 core vs source-available for the memory service?
3. Build durability in-house or adopt DBOS?
4. Cedar import for AWS interoperability?
5. Should promoted plans compile to deterministic workflows (no model calls)?
6. Name: Agentgres is a working name; check trademarks.
7. Python SDK timing (data teams prefer Python)?
8. First design partners: which 3 accounts (regulated, hybrid, existing Cloudera relationships)?

## 7. Decision log
| # | Decision | Alternatives | Reason |
|---|---|---|---|
| D1 | Focus on agents (Agentgres), not infrastructure-as-SQL (CSQL) | CSQL, SQL apps | Stronger problem (governed agent actions), bigger market, fits memory DB |
| D2 | Runtime outside the DB; DB holds state and enforces policy | Loop inside Postgres (pg_cron/pg_net) | Long model calls would hold transactions/connections |
| D3 | Postgres/PGlite as control plane | DuckDB | Triggers, RLS, constraints, pgvector, embedded-to-cloud path |
| D4 | DuckDB/Spark for analytics on Iceberg | ClickHouse | Lakehouse-native; Cloudera fit |
| D5 | TypeScript executor | Python | PGlite, MCP SDKs, browser/edge |
| D6 | Claim unit = run | Claim per step | Simpler ordering; parallelism via children/groups |
| D7 | Only the trigger sets `allowed` | Executor-side checks | Non-bypassable enforcement |
| D8 | Fail closed on policy errors | Fail open | Safety |
| D9 | Functions first (L1), syntax later (L2) | Parser extension first | Portability to managed Postgres; speed |
| D10 | Events-first memory; background extraction with cheap model | Synchronous extraction; async-only | Immediate searchability + structured learning |
| D11 | Memory API never exposes storage details | Direct table access | Swappable storage; security |
| D12 | Sagas, not distributed transactions | 2PC | External tools can't participate in 2PC |
| D13 | Open-source core; cloud-neutral | Platform-specific | Whitespace vs locked-in platform stacks |
| D14 | Four sandbox modes (live/shadow/stub/fork); sandboxed writes never reach real endpoints by default | Single "test mode" | Different jobs: safe canary on real traffic vs deterministic CI vs realistic end-to-end |
| D15 | Isolated runtime (microVM/gVisor/WASM, no egress) for `code` and risky tools | In-process execution | Generated code is untrusted |
| D16 | Evals and policy tests are activation gates | Reports only | Prevents regressions from prompt, model and policy changes |
| D17 | Evals run with memory off or frozen | Live memory | Avoids leakage and non-reproducible results |
| D18 | Skills in the open Agent Skills format, loaded on demand as governed steps; learned plans can be drafted into skills | Instructions only; proprietary format | Standard adopted across 70+ agent platforms; connects memory (learned) with skills (codified) |

## Addendum (Nov 21, 2026): progress since the plan

| Item | Status |
|---|---|
| Agent loop: planning, self-check, compaction, parallel tools and subagents | ✅ 0.2.1 |
| Living to-do lists, plan sign-off, progress reviews, output checks, reviewer model | ✅ 0.2.2 |
| Native SQL via agentsql-proxy (DataFusion parser, Postgres wire protocol, TLS) | ✅ 0.2.3 |
| Amazon Bedrock provider (Converse API) | ✅ |
| Managed AWS deployment (Agentgres-managed: RDS starts Lambda executors, proxy on ECS, CDK) | ✅ built and tested locally; not yet deployed to a real account |
| Writing tools: Python sandbox, function tools, tool folders and CLI | ✅ 0.2.4 |
| Phase 3 learning memory v1: plan graphs with argument sources, goal graphs with observed branch conditions, cheap-model Gherkin extraction (validated, background), structural matching, time-decayed scores, procedures, facts, extraction eval set, reuse/cost benchmark | ✅ 0.3.0 |
| Conversations: threads, `ask_user`, live events over LISTEN/NOTIFY, streamed replies, `agentsql chat`, HTTP/SSE gateway | ✅ 0.3.1 |
| **Next:** MCP server registry and secret references; skill scripts as tools; draft versions with publish approval and database roles; container-job tools | Planned |
