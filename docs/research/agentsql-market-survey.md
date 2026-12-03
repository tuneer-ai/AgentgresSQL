# Market Survey: SQL-Native Agent Runtime + Governance + Learning Memory
*Prepared Nov 20, 2026. Covers Agentgres (runtime and policy) + the plan/trace memory DB.*

---

## 1. Bottom line
- **Every individual piece exists and is well funded.** Durable execution (Temporal, DBOS), agent memory (Mem0, Letta, Zep, AgentCore Memory), policy (AgentCore Policy, Snowflake AI Gateway), observability (Langfuse, LangSmith) and SQL agents (MindsDB, Snowflake, Databricks) are all real categories with real money.
- **Nobody offers the combination**: an open, Postgres-native layer where an agent's execution, policy enforcement and learned plans are the *same governed relational data*.
- **The big data platforms are converging on this exact thesis**, but each locks it to its own cloud: Databricks (Agent Bricks + Lakebase), Snowflake (Cortex Agents + Postgres + AI Gateway), AWS (AgentCore), ClickHouse (Langfuse). That's both validation and the main threat.
- **Your opening:** cloud-neutral, hybrid/on-prem, open source, Postgres-native, with *learning* from past runs as the differentiator nobody ships yet.

---

## 2. Market map

### A. Hyperscaler and data-platform agent stacks (biggest threat; closest in vision)

| Vendor | What they ship | Overlap with Agentgres | Gap |
|---|---|---|---|
| **AWS Bedrock AgentCore** | Runtime, Gateway, Memory, Policy (GA Mar 2026, natural language → Cedar), Evaluations (GA Mar 2026); Memory fine-grained access control (Aug 2026), up to 10-year retention (Nov 2026) | Policy enforced outside agent code, memory, evals | AWS-only; policy is gateway/Cedar, not relational; traces not joinable with business data; memory is conversational/episodic, not plan reuse |
| **Databricks Agent Bricks + Lakebase** | Agent platform (100K+ agents built per DAIS 2026); managed memory on Lakebase (Postgres, Neon lineage); Unity Catalog MCP; DBOS partnership for durable agents on Lakebase | Postgres state, governance via Unity Catalog, durable execution | Databricks-only; runtime not SQL-defined; no plan-memory learning loop |
| **Snowflake Cortex Agents** | `CREATE AGENT`, AISQL operators, Snowflake Postgres (Crunchy), Cortex AI Gateway (routing, cost governance), observability/tracing, sandboxes, abuse detection (Nov 2026); Natoma (MCP governance) acquisition | Agents in SQL, governance, cost control, roles/grants apply to MCP | Snowflake-only; agent loop opaque; no plan memory |
| **ClickHouse + Langfuse** | Acquired Langfuse (Jan 2026); traces, evals, prompt management on ClickHouse | Traces as queryable data | Observes runs; doesn't execute or enforce |

**Pattern:** analysts describe the market converging on one vendor owning storage, app database, agent runtime and monitoring together. That validates "agents as governed data," but each version is a walled garden.

### B. Durable execution (the runtime substrate)

| Player | Notes | Relation |
|---|---|---|
| **Temporal** | $550M Series E at $12.55B (Sep 2026), revenue run rate >$250M; customers running agents for days to months | Strongest proof that durable agent execution is a must-have. Code-first, not SQL; no policy or memory |
| **DBOS** | Open source, Postgres-native durable workflows; integrations with Pydantic AI, OpenAI Agents SDK, LlamaIndex, Vercel AI; Databricks Lakebase partnership; MCP server for workflow troubleshooting; workflows startable from Postgres functions | **Closest technical neighbour.** Use as a building block or compete. Gap: no agent-level policy, plan memory or SQL agent definitions |
| Inngest, Restate, LangGraph Platform | Event/workflow durability for agents | Same category, less Postgres-centric |

### C. Agent memory

| Player | Notes | Relation |
|---|---|---|
| **Mem0** | $24M (Oct 2025); exclusive memory provider for AWS Strands Agent SDK; large developer adoption | Conversational/user memory (facts, preferences), not plans |
| **Letta** | ~$10M seed; full agent runtime built around tiered memory (core/recall/archival) | Closest in "runtime + memory" spirit; not SQL, no policy |
| **Zep, Cognee, Supermemory** | Graph/temporal memory, knowledge graphs | Fact and knowledge memory |
| **AgentCore Memory, Databricks managed memory** | Platform-native memory | Locked to platform |

**Gap:** nearly all memory products store *what the user said* or *what was learned as facts*. Almost none store **executable plans with success scores and closest/identical matching**. That's the memory DB's distinct position.

### D. SQL-native agent / AI-in-SQL

| Player | Notes | Relation |
|---|---|---|
| **MindsDB** | `CREATE AGENT/SKILL/KNOWLEDGE_BASE`, v26 (Feb 2026) repositions as federated data and context engine / MCP server; hosted product renamed MindsHub | Agents defined in SQL; agents read data. No step-level policy, no plan memory |
| **Snowflake AISQL, Databricks ai_query, BigQuery AI** | AI operators inside SQL | Commodity; not agent runtimes |
| **Flock (DuckDB extension)** | LLM functions + `CREATE MODEL/PROMPT` in DuckDB (experimental) | Proves the extension path; not a runtime |
| **StackQL** | SQL over 40+ cloud/SaaS APIs, MCP server | Tool surface, not a runtime |

### E. "Postgres for agents" infrastructure

| Player | Notes | Relation |
|---|---|---|
| **Tiger Data (Agentic Postgres, Ghost)** | Forkable Postgres, MCP server, vector + BM25 search; Ghost as an agent-focused DB service | Database *for* agents to use, not a runtime *of* agents. Possible host or partner |
| **Neon (Databricks), Supabase, Snowflake Postgres** | Serverless/managed Postgres, heavily used by agent builders | Where Agentgres would deploy |
| **PGlite (ElectricSQL)** | Embedded WASM Postgres | Embedded runtime target |

### F. Observability and evals
LangSmith, Langfuse (ClickHouse), Arize, Braintrust, Pydantic Logfire. They record and evaluate runs after the fact; none *execute* runs or block actions. The risk is that they move from "watching" to "running."

### G. Knowledge engineering (adjacent: Tuneer.AI / AuraSpace)
Tuneer.AI's knowledge engineering platform sits next to this stack. It supplies the structured enterprise knowledge and synthetic data agents reason over, while Agentgres + the memory DB supply execution, governance and learned procedures. Together they cover **knowledge (what's true) + procedure (what worked) + control (what's allowed)**, a combination no single vendor above offers.

---

## 3. Capability comparison

| Capability | AgentCore | Databricks | Snowflake | Temporal | DBOS | MindsDB | Mem0/Letta | **Agentgres + memory DB** |
|---|---|---|---|---|---|---|---|---|
| Agents defined in SQL | ❌ | partial | ✅ | ❌ | ❌ | ✅ | ❌ | ✅ |
| Durable / long-running | ✅ | ✅ (DBOS) | partial | ✅ | ✅ | ❌ | partial (Letta) | ✅ |
| Policy enforced before tool call | ✅ (Cedar) | partial | partial (Gateway) | ❌ | ❌ | ❌ | ❌ | ✅ (relational, in-txn) |
| Runs/steps queryable with business data | ❌ | partial | partial | ❌ | ✅ (Postgres) | ❌ | ❌ | ✅ |
| Learns from past plans (closest/identical) | partial (episodic) | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ |
| Replay / eval deploy gate | evals | evals | partial | replay | fork | ❌ | ❌ | ✅ |
| Cloud-neutral / on-prem | ❌ | ❌ | ❌ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Open source | partial | ❌ | ❌ | ✅ | ✅ | ✅ (ELv2) | ✅ | ✅ (planned) |

*Ratings are approximate, based on public announcements; verify specifics before external use.*

---

## 4. Money signals
- **Durable execution is the hottest layer:** Temporal went from $5B (Feb 2026) to $12.55B (Sep 2026).
- **Memory is crowded but early:** Mem0 $24M; Letta ~$10M seed; Cognee ~$7.5M seed. Lots of activity, no clear winner, mostly focused on conversational memory.
- **Platforms are buying the pieces:** ClickHouse ↔ Langfuse; Snowflake ↔ Crunchy Data and Natoma; Databricks ↔ Neon. Expect more consolidation. A strong open-source runtime + memory layer is a plausible acquisition target.

---

## 5. Whitespace
1. **A cloud-neutral, governed agent runtime on Postgres.** Every governed option is tied to one platform. Hybrid/on-prem enterprises (banks, healthcare, government, which is Cloudera's base) have no neutral equivalent.
2. **Procedural memory.** Learning *which plans work* and reusing them via identical or closest match is unaddressed. It's also the strongest economic pitch: agents that get cheaper and more reliable with use.
3. **One data model for execution + policy + memory + audit.** Competitors stitch together 3–5 products (Temporal + Mem0 + LangSmith + OPA/Cedar + a database).

---

## 6. Threats
| Threat | Likelihood | Mitigation |
|---|---|---|
| Databricks/Snowflake/AWS add plan memory | Medium–high (12–18 months) | Be the open, portable standard; integrate with them rather than fight them |
| DBOS adds an agent policy + memory layer | Medium | Partner early (build on DBOS); differentiate on SQL-defined agents and plan learning |
| Letta or Mem0 move into procedural memory | Medium | Emphasize governance + execution, which pure memory vendors lack |
| Observability vendors move into execution | Low–medium | Own the execution path; they only see logs |
| "SQL for agents" seen as niche | Medium | Lead with outcomes (governed, auditable, self-improving agents); SQL is the interface, not the pitch |

---

## 7. Recommended positioning
**"The open, Postgres-native control plane for enterprise agents: every action governed, every run queryable, every success reusable."**

- **Wedge:** regulated or hybrid enterprises that can't standardize on a single cloud's agent stack.
- **Packaging:** open-source core (runtime + schema + policies); a commercial memory/learning service (the plan-trace DB); enterprise governance features.
- **Distribution:** runs on any Postgres (PGlite → Postgres → Lakebase/Snowflake Postgres/Neon/Supabase); MCP in and out; integrates with DBOS/Temporal rather than replacing them.
- **Proof point to build first:** show cost per successful run falling over time as plan reuse rises. No competitor can show that today.

---

## Sources
- AWS: AgentCore Policy GA (Mar 3, 2026) — https://aws.amazon.com/about-aws/whats-new/2026/03/policy-amazon-bedrock-agentcore-generally-available
- AWS: AgentCore Policy & Evaluations blog — https://aws.amazon.com/blogs/aws/amazon-bedrock-agentcore-adds-quality-evaluations-and-policy-controls-for-deploying-trusted-ai-agents
- AWS: AgentCore Memory fine-grained access control (Aug 28, 2026) — https://aws.amazon.com/about-aws/whats-new/2026/08/agentcorememory-fine-grained-access-control
- eWEEK: AgentCore Memory 10-year retention (Nov 17, 2026) — https://www.eweek.com/news/aws-bedrock-agentcore-memory-10-year-retention/
- Databricks: Agent Bricks at DAIS 2026 — https://www.databricks.com/blog/agent-bricks-dais-2026
- Databricks: Custom Agents with Lakebase memory (Feb 2026) — https://www.databricks.com/en/blog/custom-agents-now-available-databricks
- Bain: Databricks DAIS 2026 analysis — https://www.bain.com/es-mx/insights/databricks-data-ai-summit-the-lakehouse-becomes-the-agentic-enterprise-control-plane/
- DBOS: Databricks partnership — https://www.dbos.dev/blog/building-durable-agents-dbos-databricks
- DBOS: home — https://dbos.dev
- DBOS: March 2026 features — https://dbos.dev/blog/dbos-new-features-march-2026
- DBOS: July 2026 release coverage — https://dev.to/mr_manushukla/durable-ai-agents-without-temporal-exactly-once-workflows-on-postgres-with-dbos-2026-5a6n
- Temporal: $550M Series E (Sep 14, 2026) — https://temporal.io/blog/temporal-raises-usd550m-series-e-at-usd12-55b-valuation-ai
- TNW: Temporal run rate — https://thenextweb.com/news/temporal-550m-series-e-12-55bn-valuation-lightspeed
- Temporal: $300M Series D (Feb 2026) — https://temporal.io/news/temporal-raises-300M-to-make-agentic-ai-real-for-companies
- Snowflake: Cortex Agents platform — https://snowflake.com/en/blog/enterprise-ai-agent-platform/
- SiliconANGLE: Snowflake governance tools (Nov 3, 2026) — https://siliconangle.com/?p=852730
- SiliconANGLE: Snowflake Postgres GA (Feb 2026) — https://siliconangle.com/2026/02/03/snowflake-bets-platform-native-ai-enterprises-rethink-custom-development/
- ClickHouse acquires Langfuse — https://clickhouse.com/blog/clickhouse-acquires-langfuse-open-source-llm-observability
- InfoWorld: data platforms race to own the AI feedback loop — https://www.infoworld.com/article/4118621/clickhouse-buys-langfuse-as-data-platforms-race-to-own-the-ai-feedback-loop.html
- Sacra: ClickHouse agent stack / convergence — https://sacra.com/chat/h/a5c45d66-bcae-4d53-9760-ba4909886d7b/
- TechCrunch: Mem0 $24M — https://techcrunch.com/2025/10/28/mem0-raises-24m-from-yc-peak-xv-and-basis-set-to-build-the-memory-layer-for-ai-apps
- Memory primitives (Letta, Cognee, Zep funding) — https://primitivesai.substack.com/p/memory-primitives-the-infrastructure
- Value Add VC: Mem0, Letta, Zep — https://valueaddvc.com/blog/the-ai-memory-problem-how-startups-are-solving-for-persistent-context
- MindsDB v26 — https://mindsdb.com/blog/introducing-mindsdb-v26.0.0-with-improved-agents-and-knowledge-bases
- Tiger Data: Agentic Postgres — https://www.tigerdata.com/blog/postgres-for-agents
- SD Times: Tiger Data Ghost — https://sdtimes.com/?p=60229
- Flock DuckDB extension — https://duckdb.org/community_extensions/extensions/flockmtl.html
- StackQL — https://raw.githubusercontent.com/stackql/stackql/main/README.md
