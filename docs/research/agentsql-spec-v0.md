# Agentgres: Build Agents From Just SQL
*Concept spec + grammar sketch (working name)*

---

## 1. Thesis
An agent is **data plus a loop**. If the definition (prompt, tools, policies), the state (plan, steps, memory) and the history (traces, outcomes) are all relations, then:
- you **build** an agent with DDL,
- you **run** it with DML,
- you **govern** it with constraints, grants and triggers,
- you **debug, evaluate and improve** it with queries.

No Python framework, no separate tracing tool, no separate vector store and no separate policy engine.

## 2. How this differs from what exists

| | MindsDB / Snowflake `CREATE AGENT` | LangGraph / CrewAI + LangSmith | **Agentgres** |
|---|---|---|---|
| Agent defined in SQL | ✅ (config only) | ❌ (code) | ✅ |
| Loop / plan visible as data | ❌ opaque | partial (graph in code) | ✅ rows |
| Each step transactional | ❌ | ❌ | ✅ |
| Policy enforced *before* a tool fires | ❌ | custom code | ✅ constraints/triggers |
| Traces queryable with joins | ❌ | separate tool | ✅ native |
| Learns from past runs | ❌ | ❌ | ✅ plan memory |
| Replay / diff runs | ❌ | partial | ✅ |

**In short:** others let you *declare* an agent in SQL. Agentgres makes the agent's **execution** SQL.

---

## 3. Primitives

| Object | What it is |
|---|---|
| `MODEL` | An LLM endpoint + defaults |
| `TOOL` | A callable: SQL query, HTTP/MCP call, or another agent |
| `AGENT` | Model + instructions + tools + policies + memory scope |
| `RUN` | One execution; a row in `runs` |
| `STEP` | One think/act/observe cycle; a row in `steps` |
| `POLICY` | Constraint evaluated before a step commits |
| `MEMORY` | Plans and outcomes indexed for similarity reuse |
| `EVAL` | A query that scores runs |

---

## 4. Worked example: refund-approval agent

### 4.1 Model
```sql
CREATE MODEL claude
  PROVIDER 'anthropic'
  WITH (name = 'claude-sonnet-5-5', temperature = 0.2, max_tokens = 4000);

CREATE MODEL cheap
  PROVIDER 'local'
  WITH (name = 'small-instruct');           -- used for summarizing / Gherkin conversion
```

### 4.2 Tools: three kinds
```sql
-- (a) A SQL tool: the body is just a query. Parameters are typed.
CREATE TOOL get_order(order_id TEXT)
  DESCRIPTION 'Fetch order, customer tier and payment status'
  RETURNS TABLE AS
$$
  SELECT o.id, o.amount, o.status, c.tier, c.lifetime_value
  FROM orders o JOIN customers c ON c.id = o.customer_id
  WHERE o.id = :order_id
$$;

-- (b) An external tool: HTTP or MCP
CREATE TOOL issue_refund(order_id TEXT, amount NUMERIC)
  DESCRIPTION 'Issue a refund through the payments API'
  SIDE_EFFECT WRITE                          -- marks as mutating → policy applies
  CALL MCP 'payments' TOOL 'refund';

-- (c) Another agent as a tool (multi-agent = composition)
CREATE TOOL fraud_check(order_id TEXT)
  DESCRIPTION 'Ask the fraud agent for a risk score'
  CALL AGENT fraud_agent;
```

### 4.3 The agent
```sql
CREATE AGENT refund_agent
  MODEL claude
  INSTRUCTIONS $$
    You handle refund requests. Verify the order, check fraud risk,
    then approve, deny, or escalate. Explain your decision in one sentence.
  $$
  TOOLS (get_order, fraud_check, issue_refund)
  OUTPUT (decision TEXT CHECK (decision IN ('approve','deny','escalate')),
          reason   TEXT,
          amount   NUMERIC)
  MEMORY plan_memory                         -- reuse plans from similar past runs
  MAX_STEPS 8
  BUDGET 0.50 USD PER RUN;
```

### 4.4 Policies: enforced before a step commits
```sql
CREATE POLICY refund_cap ON refund_agent
  BEFORE TOOL issue_refund
  CHECK (:amount <= 500 OR approval_granted());

CREATE POLICY fraud_first ON refund_agent
  BEFORE TOOL issue_refund
  CHECK (EXISTS (SELECT 1 FROM steps
                 WHERE run_id = :run_id AND tool = 'fraud_check'
                   AND (result->>'risk')::numeric < 0.3));

CREATE POLICY no_pii_out ON refund_agent
  BEFORE OUTPUT
  CHECK (NOT contains_pii(:reason));
```

### 4.5 Run it: an agent is callable like a function or a table
```sql
-- Single run
SELECT * FROM RUN refund_agent('Customer says order A-1042 arrived broken');

-- Batch: agents over rows (the place where SQL shines)
INSERT INTO refund_decisions
SELECT t.ticket_id, r.*
FROM support_tickets t
CROSS JOIN LATERAL RUN refund_agent(t.body) AS r
WHERE t.category = 'refund' AND t.status = 'open';

-- Trigger-driven: agent reacts to data
CREATE TRIGGER auto_refund
  AFTER INSERT ON support_tickets
  FOR EACH ROW WHEN (NEW.category = 'refund')
  EXECUTE RUN refund_agent(NEW.body) ASYNC;
```

---

## 5. The loop is data

Every run writes to system tables. Nothing is hidden.

```sql
runs        (run_id, agent, input, output, status, cost_usd, started_at, ended_at, principal)
plans       (plan_id, run_id, goal, plan_dag JSONB, plan_embedding VECTOR, source)  -- source: generated | reused
steps       (step_id, run_id, seq, thought, tool, args JSONB, result JSONB,
             policy_result, tokens, latency_ms, status)
outcomes    (run_id, success BOOLEAN, score NUMERIC, feedback TEXT, labeled_by)
```

Execution semantics:
1. `RUN` inserts a `runs` row and searches `MEMORY` for similar successful plans.
2. The model proposes the next step. It's inserted into `steps` as `pending`.
3. `BEFORE` policies evaluate. On failure the step becomes `blocked` and the model sees why.
4. The tool executes. The result is written and the step is `committed`.
5. Repeat until `OUTPUT` validates against its schema and `BEFORE OUTPUT` policies pass, or `MAX_STEPS` / `BUDGET` is hit.

---

## 6. Debug, evaluate, improve: all queries

```sql
-- Why did runs fail this week?
SELECT s.tool, s.policy_result, count(*)
FROM runs r JOIN steps s USING (run_id)
WHERE r.agent = 'refund_agent' AND r.status = 'failed'
  AND r.started_at > now() - INTERVAL '7 days'
GROUP BY 1, 2 ORDER BY 3 DESC;

-- Which plans actually work? (learn from experience)
SELECT p.plan_dag, avg(o.score) AS avg_score, count(*) AS uses
FROM plans p JOIN outcomes o USING (run_id)
GROUP BY p.plan_dag HAVING count(*) > 10
ORDER BY avg_score DESC LIMIT 5;

-- Closest past plans for a new goal
SELECT plan_dag, o.score
FROM plans p JOIN outcomes o USING (run_id)
WHERE o.success
ORDER BY p.plan_embedding <=> embed('refund for damaged item, gold tier')
LIMIT 3;

-- Replay a run with a different model and compare
SELECT * FROM REPLAY RUN 'run_8f21' WITH (MODEL = cheap) DIFF;

-- Regression eval before shipping a prompt change
CREATE EVAL refund_accuracy ON refund_agent AS
  SELECT avg((r.output->>'decision') = g.expected_decision)::numeric
  FROM golden_refunds g
  CROSS JOIN LATERAL RUN refund_agent(g.input) r;

ALTER AGENT refund_agent SET INSTRUCTIONS $$ …v2… $$
  REQUIRE EVAL refund_accuracy >= 0.92;     -- deploy gate
```

---

## 7. Governance (comes free from SQL)
- **Access:** `GRANT RUN ON AGENT refund_agent TO support_team;`
- **Tool scoping:** an agent only sees data the invoking principal can see (row-level security and masking pass through).
- **Approvals:** `approval_granted()` blocks the step and writes to `approvals`. A human `UPDATE`s it to resume.
- **Audit:** `runs` + `steps` *is* the audit log, immutable and append-only.
- **Cost:** `BUDGET` per run, per agent and per principal, enforced in the loop.

---

## 8. Architecture
1. **SQL front end:** a Postgres extension or Postgres wire protocol, so every client, BI tool and ORM works.
2. **Catalog:** models, tools, agents, policies and evals as catalog objects.
3. **Executor:** an async step runner (outside the DB transaction for long tool calls), using a saga pattern: each step commits independently, with compensation hooks for `SIDE_EFFECT WRITE` tools.
4. **Memory:** plans stored as DAGs + embeddings, closest/identical-match operators, and background extraction from raw traces with the cheap model.
5. **Connectors:** MCP for external tools, so any MCP server becomes a `TOOL`.

---

## 9. Who buys and why
- **Data teams** who can write SQL but not agent frameworks: "Your analysts can ship agents."
- **Platform/security teams:** every agent action is policy-checked, auditable and queryable.
- **AI teams:** evals, replay and plan learning without a separate tracing stack.

**Pitch:** *"Agents your data platform can govern, query and improve, built in the language your team already knows."*

---

## 10. Risks
- **Warehouse vendors** (Snowflake, Databricks) adding loop visibility to their `CREATE AGENT`. Counter: open, works on any Postgres, and goes deeper on plan memory and policy.
- **Complex control flow** (loops, branching) is awkward to *write* in SQL. Keep control flow in the model plus the plan DAG, and use SQL for definition, state and governance.
- **Long-running tools vs DB transactions:** must use sagas, not literal ACID across tool calls.

## 11. MVP (6–8 weeks)
- Postgres extension + external executor.
- `CREATE MODEL / TOOL / AGENT / POLICY`, `RUN` as a function and lateral join.
- SQL tools + MCP tools.
- `runs / steps / plans / outcomes` tables and similarity plan reuse.
- One demo: the refund agent, end to end, with a blocked-step approval flow.
