# 12 — Appendix: Ideas Explored, Evaluations, Glossary

This appendix records the path that led to Agentgres so no reasoning is lost.

## A. CSQL: cloud infrastructure as SQL (explored, deprioritized)
**Idea:** a SQL dialect where cloud resources are typed, constrained relations; changes are transactions with a reviewable plan; governance is enforced by the database engine.

**Grammar sketch highlights:**
```sql
ATTACH PROVIDER aws AS aws WITH (profile = 'prod', regions = ('us-east-1','us-west-2'));
CREATE VPC prod_vpc ON aws WITH (cidr = '10.0.0.0/16', region = 'us-east-1') TAGS (env = 'prod');
CREATE SUBNET prod_private_a IN VPC prod_vpc WITH (cidr = '10.0.1.0/24', az = 'us-east-1a', public = false);
INSERT INTO aws.ec2_instances (name, instance_type, subnet, ami, tags) SELECT 'web-' || g, 't3.medium', 'prod_private_a', 'ami-…', '{"env":"prod"}' FROM generate_series(1,3) g;
BEGIN; …; EXPLAIN; COMMIT;   -- plan with cost delta, policy results, approval requirements
ALTER TABLE aws.security_group_rules ADD CONSTRAINT no_public_ssh CHECK (NOT (port = 22 AND cidr = '0.0.0.0/0'));
CREATE BUDGET team_ml ON (tags->>'team' = 'ml') LIMIT 25000 USD PER MONTH;
CREATE PRINCIPAL agent_provisioner TYPE AGENT;
GRANT INSERT, UPDATE ON aws.ec2_instances TO agent_provisioner WHERE tags->>'env' IN ('dev','staging');
SELECT * FROM csql.drift WHERE provider = 'aws';
```
**Architecture sketch:** Postgres-compatible parser/planner; catalog generated from Terraform/OpenTofu provider schemas and OpenAPI; desired + observed state store; dependency-ordered reconciler with compensation; policy engine at `EXPLAIN` and `COMMIT`; psql wire, MCP server, GitOps mode.

**Prior art:** IaSQL (AWS-only, Postgres two-way sync, beta Feb 2023, development appears stalled), StackQL (multi-cloud SQL provisioning, MCP server), Steampipe/CloudQuery (read-only).

**Assessment:** "Creating cloud resources with SQL" isn't a problem by itself; Terraform creates resources fine. The real problem candidate was **safe infrastructure provisioning for AI agents** (preview, constraints, approvals, audit). That governance insight carried over into Agentgres, where it applies to *all* agent actions, not just infrastructure. Infrastructure provisioning can later become one Agentgres tool domain (e.g., StackQL or Terraform as tools).

**Validation test proposed:** interview ~10 platform/security leads: "Are you being asked to let agents make infra changes? What blocks you?" If the answer is trust/control/audit, the governance problem is real.

## B. SQL apps: build applications using SQL (explored, deprioritized)
**Prior art:** SQLPage (SQL-only web apps, now also APIs), Oracle APEX, Supabase/PostgREST, Evidence, Streamlit in Snowflake. AI app builders are a bigger threat.

**Real problem candidate:** governed apps on enterprise data built by AI or analysts (shadow IT on sensitive data). SQL-only apps can't leave the governed platform, and every screen is an inspectable query.

**Assessment:** weak as a standalone startup; strong as a platform feature (fits Cloudera). Not pursued for Agentgres v1; Agentgres's approval UI and admin views may later use this pattern.

## C. "Agent as SQL": two meanings
1. **AI/agents called from SQL** (Snowflake `CREATE AGENT` and AISQL operators `AI_COMPLETE/AI_FILTER/AI_JOIN/AI_CLASSIFY/AI_AGG`; MindsDB `CREATE AGENT` and `SELECT answer FROM my_agent WHERE question = …`; Databricks, BigQuery). Commoditizing, owned by warehouses. **Not the focus.**
2. **SQL harness: SQL as the agent's runtime.** Plans, steps, tool calls, reasoning, memory and outcomes are rows; the loop runs as transactions. **This is Agentgres.** It's also the natural query layer and execution model for the plan/trace memory DB.

## D. MindsDB comparison (detail)
- Today: federated data and context engine; MCP server; 200+ connectors; knowledge bases; agents mainly answer questions over connected data; Elastic License 2.0; hosted platform renamed MindsHub in 2026.
- Overlap: `CREATE AGENT/SKILL`, knowledge bases, jobs/triggers, query agents as tables.
- Missing vs Agentgres: runs as data, pre-tool policies, plan learning, replay, eval gates, safe multi-step write actions.
- Threat level: medium. Positioning: *MindsDB gives agents access to data; Agentgres makes agents' actions governed, queryable data that improves over time.* MindsDB can be a tool source via MCP.

## E. DuckDB vs PGlite evaluation
| Criterion | DuckDB | PGlite |
|---|---|---|
| Triggers | ❌ | ✅ |
| RLS / GRANT | ❌ | ✅ |
| CHECK with subqueries / PL/pgSQL | Limited / ❌ | ✅ |
| Concurrency | Single writer process | Single connection (v0.4 multiplexing) |
| Vector search | VSS extension | pgvector |
| Reactive queries | ❌ | Live queries extension |
| Analytics speed | Excellent | Moderate |
| Path to production | DuckLake / MotherDuck | Same SQL on any Postgres |
| Custom syntax precedent | Flock (`CREATE MODEL/PROMPT`) | Extensions must be prebuilt for WASM |
| Language | Python/C++/many | JS/TS |

**Decision:** PGlite/Postgres for the control plane (governance needs triggers/RLS; no-rewrite path to production). DuckDB for analytics over exported history.

## F. "Where is the runtime?" (summary)
The runtime is a stateless executor next to the database. The database holds definitions, state, history and enforces policy; the executor calls models and tools. Running the loop inside Postgres (pg_cron, pg_net, PL/pgSQL) was rejected because model calls take seconds to minutes and would hold transactions and connections. To users it still feels like "just SQL": `run_agent()` creates a run that any attached executor picks up.

## G. Earlier spec drafts superseded by this packet
- *CSQL concept brief + grammar sketch* → Appendix A.
- *Agentgres spec v0* (thesis, primitives, refund example, loop as data, debug/eval queries, governance, architecture, MVP) → expanded into 01–08.
- *Market survey* → 10.

## H. Glossary
| Term | Definition |
|---|---|
| **Agent** | Model + instructions + tools + output schema + policies + memory scope, versioned |
| **Run** | One execution of an agent; a row in `runs` |
| **Root run / child run** | Top of a run tree / run spawned by a subagent tool |
| **Step** | One proposed action (tool call, subagent, judge, output, note, compaction) |
| **Executor** | Stateless worker running the agent loop |
| **Lease** | Time-limited ownership of a run by one executor |
| **Reaper** | Periodic job that expires leases, fires timers, expires approvals, enforces deadlines |
| **Policy** | Boolean SQL check at a phase, with deny/require_approval/warn |
| **Gate / step_gate** | The trigger that decides `allowed/blocked/awaiting_approval` |
| **Judge** | Model-evaluated check run as an explicit step |
| **Invoker** | Principal who started a run; data access is evaluated as them |
| **Principal** | User, service or agent identity |
| **Wait** | Paused state for approval, timer, event or child runs |
| **Saga / compensation** | Reverse actions for committed writes on failure |
| **Idempotency key** | Stable key making retried writes safe |
| **Plan** | DAG of normalized Gherkin scenarios learned from runs |
| **Scenario** | Given/When/Then unit of work with placeholders |
| **Identical / closest / structural match** | Same canonical hash / nearest embedding / same tool-flow signature |
| **Procedure** | Learned "how this tool was used successfully in this context" |
| **Fact** | Subject–predicate–object knowledge with provenance and validity |
| **Scope** | Memory partition (agent, tenant or shared) |
| **Events-first** | Raw events searchable immediately; structure extracted later |
| **L1 / L2** | Function surface (MVP) / native statement syntax (later) |
| **Hot/cold split** | Active state in Postgres; finished history in Iceberg |
| **North star** | Cost per successful run over time |
| **Sandbox mode** | `live`, `shadow` (writes suppressed, intent recorded), `stub` (recorded/mocked tools), `fork` (data fork + sandbox endpoints) |
| **Data fork** | Copy-on-write branch of the data a run touches (Neon/Lakebase branch, Tiger fork, Postgres template, PGlite copy, Iceberg branch) |
| **Shadow traffic** | Running a candidate agent version on mirrored live inputs in shadow mode to compare with the live version |
| **Code sandbox** | Isolated runtime (microVM/gVisor/WASM) for `code` tools, no egress by default |
| **Environment** | `dev`/`staging`/`prod` with a default sandbox mode and promotion rules |
| **Dataset / case** | Eval inputs with expected outputs, trajectories and policy outcomes |
| **Scorer** | Function that scores a case result (exact, numeric, schema, SQL, trajectory, policy, judge, human, cost, latency) |
| **Eval suite / gate** | Set of evals with thresholds that must pass before a change activates |
| **Policy test** | Stored context + expected policy outcome, checked before a policy version activates |
| **Monitor** | Online sampler that scores live runs and triggers alerts/actions |
