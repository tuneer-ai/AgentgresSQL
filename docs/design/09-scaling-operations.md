# 09 — Scaling and Operations

## 1. Where the bottlenecks are
In practice, in order of appearance:
1. **Model rate limits and cost:** usually the first limit.
2. **Tool/API rate limits:** especially under subagent fan-out.
3. **Database step-write path:** inserts/updates on `runs`/`steps` plus policy evaluation.
4. **Memory retrieval at large plan counts:** vector index size and recall.

Executors are stateless and scale horizontally; they're rarely the bottleneck.

## 2. Capacity model (rough; validate by load test)
- Active runs `R`, average step interval `I` seconds (dominated by model latency) → step write rate ≈ `R / I`.
- Example: 10,000 active runs, one step every ~10 s → ~1,000 steps/s, each ~2–3 short transactions (propose + decide, start, complete) → ~3,000 small writes/s. One well-tuned Postgres primary handles this comfortably.
- Example: 100,000 active runs → ~10,000 steps/s → partitioning, payload offload and possibly sharding.

## 3. Scaling stages
| Stage | Setup | Rough scale |
|---|---|---|
| Develop / embed | PGlite + executor in one process | 1 user, dozens of runs |
| Team / production | Postgres + PgBouncer + N executors + model gateway | ~10K active runs |
| Enterprise | + partitioning, payload store, outbox → Iceberg, analytics on DuckDB/Spark, read replicas for audit/BI | ~100K active runs |
| Multi-tenant SaaS | + sharding (Citus or cell-based per-tenant clusters), separate memory service | Millions of runs/day |

## 4. Techniques

### 4.1 Executors
- Autoscale on `count(*) WHERE status = 'runnable'` and claim latency.
- Each executor handles many runs concurrently (async I/O); default `concurrency = 50`.
- Capability-aware claiming (`executors.capabilities`): e.g., only executors in a private network claim runs needing on-prem tools.

### 4.2 Database hot path
- **Keep rows small:** payloads > 64 KB to object storage; `thought` truncated/redacted per retention.
- **Partition** `steps`, `events`, `approvals`, `outcomes` by month (optionally hash by tenant).
- **Indexes only for hot predicates:** claim index (partial on `runnable`), lease index, run tree, approvals pending.
- **Connection pooling:** PgBouncer in transaction mode; `exec_*` functions are single-statement friendly.
- **Wakeups:** `LISTEN/NOTIFY` (`agentsql_runnable`) plus a slow poll fallback (e.g., every 2 s).
- **Fast policies:** compiled functions, `STABLE` built-ins, indexes supporting `step_exists` (`steps(run_id, tool_name)`).
- **Lock scope:** only the root run row + relevant budget ledger rows are locked during policy evaluation.

### 4.3 Hot/cold split
- Terminal runs older than N days (default 30) are exported via `agentsql_audit.outbox` → CDC (Debezium/logical replication) → Iceberg tables (`runs`, `steps`, `approvals`, `outcomes`, `policy_decisions`).
- Analytics, evals at scale and plan mining run on DuckDB or Spark against Iceberg; results (plan stats, new plans) flow back via `memory.*` functions.
- Partitions are then dropped from Postgres.

### 4.4 Sharding
- Runs are independent; **shard key = `root_run_id`** (keeps a whole agent tree on one shard), or `tenant_id` for tenant isolation.
- Catalog tables are replicated (reference tables in Citus) or per-tenant.
- Memory: per-tenant scope partitions, or the separate memory service.

### 4.5 Model gateway
- Token-bucket limits per provider, model, tenant and agent; priority queues (interactive ahead of batch).
- **Backpressure:** when near limits, executors defer model calls (run stays `running` with backoff, or yields to `runnable`) rather than failing.
- Fallback routing (provider/model alternates) declared per model; recorded on the step.
- Cheap models for compaction, extraction and judges; expensive models only for reasoning.
- Optional prompt-hash cache for identical calls (useful in replay and evals).

### 4.6 Tools and fan-out
- Per-tool `max_concurrency` (semaphore table/advisory locks).
- `max_fanout` and `max_depth` per agent; tenant-level caps on running children.
- Retries with jitter; circuit breaker per tool endpoint (open after N consecutive failures; model told "tool unavailable").

### 4.7 Memory at scale
- pgvector HNSW to ~millions of plans per tenant; tune `ef_search`; partition by scope.
- Beyond that: separate memory service with a dedicated ANN index and graph matching, behind the same API.
- Extraction is asynchronous and throttled; queue depth is a key metric.

## 5. Observability
### 5.1 Metrics (OpenMetrics / OTel)
| Metric | Type | Labels |
|---|---|---|
| `agentsql_runs_total` | counter | tenant, agent, status |
| `agentsql_runs_active` | gauge | tenant, status |
| `agentsql_run_duration_seconds` | histogram | agent, status |
| `agentsql_steps_total` | counter | agent, kind, tool, status |
| `agentsql_step_overhead_seconds` | histogram | phase (propose/decide/start/complete) |
| `agentsql_policy_eval_seconds` | histogram | policy |
| `agentsql_policy_decisions_total` | counter | policy, outcome |
| `agentsql_approvals_pending` | gauge | approver_role |
| `agentsql_approval_latency_seconds` | histogram | policy |
| `agentsql_model_tokens_total` | counter | provider, model, direction |
| `agentsql_cost_usd_total` | counter | tenant, agent, model |
| `agentsql_claim_latency_seconds` | histogram | priority |
| `agentsql_lease_expirations_total` | counter | executor |
| `agentsql_tool_errors_total` | counter | tool, class |
| `agentsql_memory_queue_depth` | gauge | scope |
| `agentsql_memory_reuse_ratio` | gauge | scope, plan_source |
| `agentsql_cost_per_success_usd` | gauge | agent (north star) |

### 5.2 Tracing
- OpenTelemetry spans: run → model call → step → tool call; `run_id`/`step_id` as attributes. Compatible with Langfuse, Datadog, Grafana, Logfire.
- The database remains the source of truth; traces are for latency analysis.

### 5.3 Built-in operational queries
```sql
-- Stuck runs
SELECT run_id, agent_name, status, lease_owner, lease_expires_at
FROM agentsql.runs WHERE status = 'running' AND lease_expires_at < now() - INTERVAL '5 minutes';

-- Top failure reasons this week
SELECT tool_name, policy_result->-1->>'policy' AS policy, error->>'class' AS err, count(*)
FROM agentsql.steps WHERE status IN ('blocked','failed') AND created_at > now() - INTERVAL '7 days'
GROUP BY 1,2,3 ORDER BY 4 DESC LIMIT 20;

-- Cost per successful run trend (north star)
SELECT date_trunc('day', ended_at) d, agent_name,
       sum(cost_usd) FILTER (WHERE status='succeeded') / nullif(count(*) FILTER (WHERE status='succeeded'),0) AS cost_per_success,
       avg((plan_source IN ('identical','closest','structural'))::int) AS reuse_rate
FROM agentsql.runs WHERE ended_at > now() - INTERVAL '30 days' GROUP BY 1,2 ORDER BY 1;
```

## 6. SLOs (initial targets)
| SLO | Target |
|---|---|
| Step overhead p95 (excl. model/tool) | < 50 ms |
| Policy evaluation p95 | < 10 ms |
| Claim latency p95 (interactive) | < 500 ms |
| Recovery after executor crash | < lease (60 s) + 10 s |
| Approval notification delivery | < 5 s |
| Control plane availability | 99.9% (inherits Postgres HA) |

## 7. Reliability and DR
- Postgres HA (managed service or Patroni); synchronous replica recommended for audit durability.
- PITR backups; outbox/Iceberg as secondary long-term record.
- Executors tolerate failover: reconnect, re-claim; fencing via lease checks prevents double work.
- Chaos tests: kill executors mid-tool, fail over the DB mid-transition, partition the model gateway.

## 8. Security operations
- Secrets via references (`vault://`, `aws-sm://`, `env:`); a credential broker issues short-lived, step-scoped credentials in hardened mode.
- Encryption at rest (DB, object store), TLS everywhere.
- PII controls: `contains_pii` policies on outputs and memory; `thought` redaction/retention; per-tenant retention settings.
- Least privilege roles (06 §7); regular grant reviews via `agentsql_audit` queries.
- Supply chain: signed executor images; MCP server allowlists per tenant.
- Hybrid/on-prem: executors and the model gateway run inside the customer network; only model calls leave, if public models are used.

## 9. Configuration (selected keys)
| Key | Default | Scope |
|---|---|---|
| `lease` | 60 s | executor |
| `heartbeat` | 20 s | executor |
| `concurrency` | 50 | executor |
| `max_steps_per_claim` | 20 | executor |
| `payload_inline_max_bytes` | 65536 | tenant |
| `history_window` | 12 steps | agent |
| `compact_at_tokens` | 60% of model window | agent |
| `retention_days_hot` | 30 | tenant |
| `thought_retention_days` | 30 | tenant |
| `max_running_runs` | 1000 | tenant |
| `approval_ttl` | 24 h | policy |
| `memory.decay_days` | 90 | scope |
| `memory.promote_after` | 5 uses | scope |
| `memory.retire_below` | 0.4 | scope |

## 10. Load-test plan (before beta)
1. Synthetic agent with a stub model (fixed latency 2–10 s) and stub tools.
2. Ramp to 1K, 10K, 50K active runs; measure step overhead, claim latency, policy p95, lock waits.
3. Fan-out test: 100 roots × 20 children; verify budget races are prevented.
4. Crash test: kill 30% of executors every 60 s; verify no lost/duplicated write steps (idempotency counters at the stub tool).
5. Approval storm: 10K simultaneous approvals; verify notification and resume throughput.
