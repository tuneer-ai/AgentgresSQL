# 08 — API Specification

Three external surfaces map onto one set of SQL functions:

| Surface | For | Auth |
|---|---|---|
| **SQL functions** (`agentsql.*`, `memory.*`) | Builders, analysts, apps with DB access | Postgres role + `agentsql.tenant_id` / `agentsql.principal` session settings |
| **MCP server** | AI agents/assistants | OAuth 2.1 / bearer token → principal |
| **HTTP API** (`/v1`) | Apps, approval UIs, integrations | OIDC/JWT bearer → principal |

Plus internal surfaces: **executor functions** (`agentsql.exec_*`) and the **TypeScript SDK/plugin interfaces**.

API version: `v1`. Breaking changes require a new major version; functions are additive within a major.

---

## 1. SQL function API

Conventions: all functions are `SECURITY DEFINER` with an explicit `search_path`; they check grants, set `tenant_id` from session, and raise errors with codes in §6. `options` arguments are `jsonb` with documented keys; unknown keys raise `AS100`.

### 1.1 Catalog: models
```sql
agentsql.create_model(
  name text, provider text, options jsonb DEFAULT '{}', secret_ref text DEFAULT NULL,
  or_replace boolean DEFAULT false) RETURNS uuid
agentsql.alter_model(name text, options jsonb DEFAULT NULL, secret_ref text DEFAULT NULL) RETURNS void
agentsql.drop_model(name text, if_exists boolean DEFAULT false) RETURNS void
```
`options` keys: `name` (provider model id), `temperature`, `max_tokens`, `top_p`, `price_in_per_mtok`, `price_out_per_mtok`, `context_window`, `region`.

### 1.2 Catalog: tools
```sql
agentsql.create_tool(
  name text,
  kind text,                         -- 'sql' | 'mcp' | 'http' | 'agent'
  params jsonb,                      -- [{"name","type","not_null","default","check","description"}]
  description text,
  body text DEFAULT NULL,            -- kind = sql
  target jsonb DEFAULT NULL,         -- mcp {"server","tool"} | http {...} | agent {"agent","options"}
  options jsonb DEFAULT '{}',        -- side_effect, idempotency, compensate_tool, timeout, max_concurrency, retry, returns
  or_replace boolean DEFAULT false) RETURNS uuid        -- creates a new version if it exists and or_replace
agentsql.alter_tool(name text, changes jsonb) RETURNS int   -- returns new version
agentsql.drop_tool(name text, if_exists boolean DEFAULT false, cascade boolean DEFAULT false) RETURNS void
agentsql.test_tool(name text, args jsonb, as_principal text DEFAULT NULL) RETURNS jsonb   -- dry-run (read tools only)
```

### 1.3 Catalog: agents
```sql
agentsql.create_agent(
  name text, model text, instructions text, tools text[],
  output_schema jsonb DEFAULT NULL,  -- JSON Schema; enums/required supported
  options jsonb DEFAULT '{}',        -- planner_model, output_checks[], memory_scope, memory_mode,
                                     -- max_steps, max_depth, max_fanout, budget_usd, timeout,
                                     -- context_opts{history_window, compact_at_tokens}, description
  or_replace boolean DEFAULT false) RETURNS uuid
agentsql.alter_agent(name text, changes jsonb, require_eval jsonb DEFAULT NULL) RETURNS int
  -- require_eval: {"eval":"refund_accuracy","op":">=","threshold":0.92}
  -- runs the eval against the candidate version; activates only if it passes (else AS210)
agentsql.drop_agent(name text, if_exists boolean DEFAULT false) RETURNS void
agentsql.describe(kind text, name text) RETURNS jsonb
```

### 1.4 Policies, budgets, principals, grants
```sql
agentsql.create_policy(
  name text,
  target jsonb,                      -- {"kind":"agent","name":"refund_agent"} | {"kind":"all_agents"} | ...
  phase text,                        -- on_run_start | before_tool | before_output | before_memory_write
  check_sql text,
  on_fail text DEFAULT 'deny',       -- deny | require_approval | warn
  options jsonb DEFAULT '{}',        -- phase_tool, approver_role, approval_ttl, message, priority, inherit
  or_replace boolean DEFAULT false) RETURNS uuid    -- compiles; AS300 on invalid expression
agentsql.alter_policy(name text, changes jsonb) RETURNS int
agentsql.set_policy_enabled(name text, enabled boolean) RETURNS void
agentsql.drop_policy(name text) RETURNS void
agentsql.explain_policies(run_id uuid, step_id uuid DEFAULT NULL) RETURNS jsonb  -- recompute decisions for audit

agentsql.create_budget(name text, scope jsonb, limit_value numeric, unit text, period text,
                       on_exceed text DEFAULT 'deny') RETURNS uuid
agentsql.budget_usage(name text DEFAULT NULL) RETURNS TABLE(budget text, window_start timestamptz, used numeric, limit_value numeric)

agentsql.create_principal(name text, kind text, options jsonb DEFAULT '{}') RETURNS uuid
agentsql.grant(privilege text, object jsonb, principal text, where_sql text DEFAULT NULL) RETURNS uuid
agentsql.revoke(privilege text, object jsonb, principal text) RETURNS void
```

### 1.5 Evals
```sql
agentsql.create_eval(name text, agent text, query_sql text) RETURNS uuid
agentsql.run_eval(name text, options jsonb DEFAULT '{}') RETURNS jsonb
  -- options: agent_version, sample (n), memory ('off' default), stub_tools
  -- returns {"score": 0.94, "eval_result_id": "...", "runs": n, "cost_usd": ...}
```

### 1.6 Triggers and schedules
```sql
agentsql.create_agent_trigger(name text, table_name regclass, event text, when_sql text,
                              agent text, input_sql text, async boolean DEFAULT true) RETURNS uuid
agentsql.create_schedule(name text, spec text, agent text, input jsonb DEFAULT '{}') RETURNS uuid
agentsql.set_schedule_enabled(name text, enabled boolean) RETURNS void
```

### 1.7 Execution
```sql
agentsql.run_agent(agent text, input jsonb, options jsonb DEFAULT '{}') RETURNS uuid
  -- async: creates the run, returns run_id
  -- options: wait (false), timeout, budget_usd, priority, model, memory, tags, idempotency_key,
  --          agent_version, as_principal (requires grant)

agentsql.run_agent_sync(agent text, input jsonb, options jsonb DEFAULT '{}')
  RETURNS TABLE(run_id uuid, status text, output jsonb, cost_usd numeric, steps int)
  -- blocks until terminal or timeout (AS400 on timeout; run continues). Not allowed inside an
  -- explicit transaction block (AS401). L2 `RUN a(x)` maps here; with output columns expanded
  -- when the agent has an output schema (agentsql.run_<agent>() wrappers are generated).

agentsql.get_run(run_id uuid) RETURNS jsonb             -- run + summary + current status
agentsql.get_run_tree(run_id uuid) RETURNS jsonb        -- recursive tree with rollups
agentsql.list_runs(filters jsonb DEFAULT '{}', lim int DEFAULT 50, cursor text DEFAULT NULL) RETURNS jsonb
agentsql.get_steps(run_id uuid, from_seq int DEFAULT 0) RETURNS SETOF agentsql.steps
agentsql.cancel_run(run_id uuid, cascade boolean DEFAULT true, reason text DEFAULT NULL) RETURNS void
agentsql.replay_run(run_id uuid, overrides jsonb DEFAULT '{}', diff boolean DEFAULT true) RETURNS jsonb
  -- overrides: model, instructions, agent_version, stub_tools, from_step
  -- returns {"replay_run_id": "...", "diff": [...]} (diff available when the replay finishes)
agentsql.get_payload(ref text) RETURNS bytea            -- permission-checked
agentsql.wait_for(run_id uuid, timeout interval DEFAULT '30 seconds') RETURNS text  -- status
```

### 1.8 Approvals, events, outcomes
```sql
agentsql.list_approvals(filters jsonb DEFAULT '{"status":"pending"}') RETURNS jsonb
agentsql.decide_approval(approval_id uuid, decision text, reason text DEFAULT NULL,
                         overrides jsonb DEFAULT NULL) RETURNS void
  -- decision: 'approve' | 'deny'; overrides: {"budget_usd": 2.0} (approver may raise caps for this run)
agentsql.emit_event(topic text, payload jsonb, source text DEFAULT NULL) RETURNS uuid
agentsql.record_outcome(run_id uuid, score numeric DEFAULT NULL, success boolean DEFAULT NULL,
                        comment text DEFAULT NULL, labeled_by text DEFAULT NULL) RETURNS uuid
```

### 1.9 Tools available to agents (built-in)
| Tool | Purpose |
|---|---|
| `agentsql.sleep(duration)` | Timer wait ("check again in 2 hours") |
| `agentsql.wait_for_event(topic, match, timeout)` | Event wait |
| `agentsql.ask_human(question, approver_role)` | Free-form human input (approval-style wait returning text) |
| `memory.search(query)` | Exposed to agents only if granted `memory_read` |

### 1.10 Memory API
```sql
memory.create_scope(name text, owner jsonb, options jsonb DEFAULT '{}') RETURNS uuid
memory.match_plan(goal text, scope text, mode text DEFAULT 'identical_then_closest',
                  min_success numeric DEFAULT 0.8, k int DEFAULT 3)
  RETURNS TABLE(plan_id uuid, match_kind text, similarity numeric, score numeric,
                uses int, plan jsonb, gherkin text)
memory.match_scenarios(text text, scope text, k int DEFAULT 5)
  RETURNS TABLE(scenario_id uuid, similarity numeric, gherkin text)
memory.match_procedure(tool text, context text, scope text, k int DEFAULT 3)
  RETURNS TABLE(procedure_id uuid, similarity numeric, args_template jsonb, success_rate numeric)
memory.search_events(query text, filters jsonb DEFAULT '{}', k int DEFAULT 20)
  RETURNS TABLE(source text, id uuid, snippet text, ts timestamptz, similarity numeric)
memory.get_plan(plan_id uuid) RETURNS jsonb
memory.record_feedback(target jsonb, signal jsonb) RETURNS void   -- {"run_id"|"plan_id"}, {"success":true,"score":0.9}
memory.promote_plan(plan_id uuid, reason text) RETURNS void
memory.retire_plan(plan_id uuid, reason text) RETURNS void
memory.upsert_fact(scope text, subject text, predicate text, object jsonb,
                   confidence numeric DEFAULT 1, source_run_id uuid DEFAULT NULL) RETURNS uuid
memory.query_facts(scope text, subject text DEFAULT NULL, predicate text DEFAULT NULL,
                   query text DEFAULT NULL, k int DEFAULT 10) RETURNS jsonb
memory.ingest_event(topic text, payload jsonb, source text DEFAULT NULL) RETURNS uuid
memory.forget_run(run_id uuid) RETURNS jsonb             -- what was removed/recomputed
memory.stats(scope text, since timestamptz DEFAULT now() - INTERVAL '30 days') RETURNS jsonb
```
None of these return table names, object-storage keys or URLs.

### 1.11 Executor functions (role `agentsql_executor` only)
```sql
agentsql.exec_register(executor_id text, capabilities jsonb) RETURNS void
agentsql.exec_heartbeat(executor_id text, run_ids uuid[]) RETURNS uuid[]      -- returns runs whose lease was lost
agentsql.exec_claim_runs(executor_id text, lim int, lease interval DEFAULT '60 seconds') RETURNS SETOF agentsql.runs
agentsql.exec_context(run_id uuid) RETURNS jsonb          -- agent, pinned tool schemas, history window, summary, feedback
agentsql.exec_propose_steps(run_id uuid, executor_id text, steps jsonb) RETURNS SETOF agentsql.steps  -- decided rows
agentsql.exec_start_step(step_id uuid, executor_id text) RETURNS jsonb      -- {idempotency_key, credentials_ref}
agentsql.exec_complete_step(step_id uuid, executor_id text, result jsonb, result_ref text,
                            usage jsonb) RETURNS void     -- executed → committed (post-checks inside)
agentsql.exec_fail_step(step_id uuid, executor_id text, error jsonb, retryable boolean) RETURNS text
agentsql.exec_record_model_call(run_id uuid, executor_id text, usage jsonb) RETURNS void
agentsql.exec_compact(run_id uuid, executor_id text, summary text) RETURNS void
agentsql.exec_spawn_children(step_id uuid, executor_id text, children jsonb, join_mode text, n int DEFAULT NULL) RETURNS uuid[]
agentsql.exec_wait(run_id uuid, executor_id text, kind text, spec jsonb) RETURNS uuid
agentsql.exec_propose_output(run_id uuid, executor_id text, output jsonb) RETURNS jsonb  -- {accepted, reason}
agentsql.exec_finish(run_id uuid, executor_id text, status text, reason text DEFAULT NULL) RETURNS void
agentsql.exec_yield(run_id uuid, executor_id text) RETURNS void
agentsql.exec_reap() RETURNS jsonb                        -- leases, timers, approvals expiry, deadlines
```
All `exec_*` functions fence on `lease_owner = executor_id AND lease_expires_at > now()` (error `AS500` otherwise).

---

## 2. MCP server

Server name: `agentsql`. Transport: stdio (local) and Streamable HTTP. Identity from the MCP auth token → principal.

| Tool | Input (JSON Schema summary) | Output | Maps to |
|---|---|---|---|
| `list_agents` | `{filter?: string}` | `[{name, description, input_hint, output_schema}]` | `v_agents` (granted only) |
| `run_agent` | `{agent: string, input: any, wait?: boolean, timeout_s?: int, tags?: object}` | `{run_id, status, output?}` | `run_agent` / `run_agent_sync` |
| `get_run` | `{run_id: string, include_steps?: boolean}` | run JSON (+ steps) | `get_run`, `get_steps` |
| `cancel_run` | `{run_id: string, reason?: string}` | `{ok}` | `cancel_run` |
| `list_approvals` | `{status?: string}` | approvals the caller can decide | `list_approvals` |
| `decide_approval` | `{approval_id: string, decision: "approve"|"deny", reason?: string}` | `{ok}` | `decide_approval` |
| `search_memory` | `{scope: string, query: string, k?: int}` | plans/scenarios (no storage details) | `memory.match_plan` / `match_scenarios` |
| `query_runs` | `{filters: object, limit?: int}` | runs | `list_runs` |
| `record_outcome` | `{run_id, success?, score?, comment?}` | `{ok}` | `record_outcome` |

Resources (read-only): `agentsql://agents/{name}`, `agentsql://runs/{run_id}`, `agentsql://runs/{run_id}/steps`.
Prompts: `explain_run` (summarize a run and its policy decisions), `why_blocked` (explain a blocked step).

The MCP server never exposes catalog-writing tools by default; `define_*` tools can be enabled per deployment for builder agents.

---

## 3. HTTP API (`/v1`)

All requests: `Authorization: Bearer <token>`, `X-Tenant-Id` (if not in token). JSON bodies. Cursor pagination (`?cursor=…&limit=…`). Errors: §6.

| Method & path | Body / query | Response | Maps to |
|---|---|---|---|
| `GET /v1/agents` | `?filter=` | `{items:[agent]}` | `v_agents` |
| `GET /v1/agents/{name}` | | agent (current version) | `describe` |
| `POST /v1/agents` | agent definition (as `create_agent` args) | `{agent_id, version}` | `create_agent` |
| `PATCH /v1/agents/{name}` | `{changes, require_eval?}` | `{version}` | `alter_agent` |
| `POST /v1/tools` / `PATCH /v1/tools/{name}` | tool definition | `{tool_id, version}` | `create_tool` / `alter_tool` |
| `POST /v1/policies` / `PATCH /v1/policies/{name}` | policy definition | `{policy_id, version}` | `create_policy` / `alter_policy` |
| `POST /v1/runs` | `{agent, input, options}`; header `Idempotency-Key` | `202 {run_id, status}` or `200 {run_id, status, output}` if `options.wait` | `run_agent(_sync)` |
| `GET /v1/runs` | `?agent=&status=&since=&tag.k=v` | `{items, next_cursor}` | `list_runs` |
| `GET /v1/runs/{id}` | `?include=steps,tree` | run | `get_run`, `get_steps`, `get_run_tree` |
| `GET /v1/runs/{id}/events` | SSE stream | step/status events | LISTEN/NOTIFY bridge |
| `POST /v1/runs/{id}/cancel` | `{reason, cascade}` | `{ok}` | `cancel_run` |
| `POST /v1/runs/{id}/replay` | `{overrides, diff}` | `{replay_run_id}` | `replay_run` |
| `POST /v1/runs/{id}/outcome` | `{success, score, comment}` | `{outcome_id}` | `record_outcome` |
| `GET /v1/approvals` | `?status=pending` | `{items}` | `list_approvals` |
| `POST /v1/approvals/{id}/decision` | `{decision, reason, overrides}` | `{ok}` | `decide_approval` |
| `POST /v1/events` | `{topic, payload, source}` | `{event_id}` | `emit_event` |
| `POST /v1/evals/{name}/run` | `{options}` | eval result | `run_eval` |
| `GET /v1/budgets` | | usage | `budget_usage` |
| `POST /v1/memory/{scope}/match` | `{goal, mode, min_success, k}` | matches | `memory.match_plan` |
| `GET /v1/memory/plans/{id}` | | plan DAG + stats | `memory.get_plan` |
| `POST /v1/memory/plans/{id}/promote` / `/retire` | `{reason}` | `{ok}` | lifecycle |
| `GET /v1/memory/{scope}/stats` | `?since=` | stats | `memory.stats` |
| `DELETE /v1/memory/runs/{run_id}` | | removal report | `memory.forget_run` |

Example:
```http
POST /v1/runs
Idempotency-Key: ticket-88231
{"agent":"refund_agent","input":"Order A-1042 arrived broken","options":{"wait":true,"timeout":"60s"}}

200 OK
{"run_id":"01J…8F21","status":"succeeded",
 "output":{"decision":"approve","reason":"Low fraud risk and verified damage.","amount":42.00},
 "cost_usd":0.031,"steps":5,"plan_source":"identical"}
```

---

## 4. TypeScript SDK

### 4.1 Client
```ts
import { AgentSQL } from '@agentsql/client';
const db = await AgentSQL.connect({ url: process.env.DATABASE_URL, tenant: 'acme', principal: 'mahesh' });
// or embedded: AgentSQL.embedded({ dataDir: './agentsql-data' })   // PGlite

await db.createModel({ name: 'claude', provider: 'anthropic', options: { name: 'claude-sonnet-5-5' }, secretRef: 'env:ANTHROPIC_API_KEY' });
const run = await db.run('refund_agent', 'Order A-1042 arrived broken', { wait: true });
for await (const ev of db.watch(run.runId)) console.log(ev.type, ev.step?.toolName, ev.status);
await db.decideApproval(approvalId, 'approve', 'verified');
```

### 4.2 Executor
```ts
import { Executor } from '@agentsql/executor';
const ex = new Executor({
  db,                                   // Postgres pool or PGlite instance
  executorId: `ex-${hostname()}`,
  concurrency: 50,
  lease: '60s',
  models: { anthropic: new AnthropicProvider(), local: new OpenAICompatProvider({ baseUrl }) },
  tools:  { mcp: new McpToolAdapter({ servers: { payments: { url } } }), http: new HttpToolAdapter(), sql: new SqlToolAdapter() },
  memory: new EmbeddedMemoryProvider(),  // or new RemoteMemoryProvider({ endpoint })
  payloads: new S3PayloadStore({ bucket }),  // or DbPayloadStore() for dev
  judges: {},
});
await ex.start();
```

### 4.3 Plugin interfaces
```ts
export interface ModelProvider {
  id: string;
  call(req: ModelRequest, signal: AbortSignal): Promise<ModelResponse>;
  estimateCost(req: ModelRequest): { usd: number; tokensIn: number; maxTokensOut: number };
}
export interface ModelRequest {
  model: string; system: string; messages: Message[]; tools: ToolSchema[];
  outputSchema?: JSONSchema; maxTokens: number; temperature?: number; metadata: { runId: string; stepSeq: number };
}
export interface ModelResponse {
  text?: string; toolCalls: { name: string; args: unknown; groupSeq: number }[];
  finalOutput?: unknown; usage: { tokensIn: number; tokensOut: number; usd: number }; raw?: unknown;
}

export interface ToolAdapter {
  kind: 'sql' | 'mcp' | 'http';
  execute(call: ToolCall, ctx: ToolContext, signal: AbortSignal): Promise<ToolResult>;
}
export interface ToolCall { tool: ToolDef; args: Record<string, unknown>; idempotencyKey?: string }
export interface ToolContext { runId: string; stepId: string; tenantId: string; invoker: string; invokerRole?: string; credentials?: CredentialRef }
export interface ToolResult { ok: boolean; result?: unknown; error?: { class: 'timeout'|'rate_limited'|'5xx'|'4xx'|'network'|'uncertain'; message: string } }

export interface MemoryProvider {
  matchPlan(q: { goal: string; scope: string; mode: MatchMode; minSuccess: number; k: number }): Promise<PlanMatch[]>;
  matchProcedure(q: { tool: string; context: string; scope: string; k: number }): Promise<ProcedureMatch[]>;
  recordFeedback(target: { runId?: string; planId?: string }, signal: { success?: boolean; score?: number }): Promise<void>;
}
export interface PolicyJudge { name: string; judge(input: unknown, ctx: ToolContext): Promise<{ pass: boolean; reason: string }> }
export interface PayloadStore { put(tenant: string, data: Uint8Array, type: string): Promise<string /* opaque ref */>; get(ref: string): Promise<Uint8Array> }
```

---

## 5. Notifications
| Channel | Payload | Consumers |
|---|---|---|
| `agentsql_runnable` | `{run_id, priority}` | Executors |
| `agentsql_run_status` | `{run_id, status}` | SDK `watch`, SSE bridge |
| `agentsql_step` | `{run_id, step_id, status}` | SDK `watch`, SSE bridge |
| `agentsql_approval` | `{approval_id, approver_role}` | Approval UI, webhooks |
| `agentsql_memory_queue` | `{run_id}` | Memory worker |
PGlite uses live queries instead of `LISTEN/NOTIFY`.

---

## 6. Error codes (SQLSTATE class `AS`)
| Code | Meaning |
|---|---|
| AS001 | Invalid step insert (must be `proposed`) |
| AS002 | Illegal status transition |
| AS100 | Unknown option key |
| AS101 | Object not found |
| AS102 | Object already exists |
| AS103 | Invalid tool parameter schema |
| AS104 | Invalid output schema |
| AS200 | Permission denied (grant missing) |
| AS201 | Tenant mismatch |
| AS210 | Eval gate failed (new agent version not activated) |
| AS300 | Policy compile error |
| AS301 | Policy evaluation error (step blocked, fail closed) |
| AS310 | Budget exceeded |
| AS320 | Approval not found / already decided / expired |
| AS321 | Separation of duties violation |
| AS400 | Sync wait timed out (run continues) |
| AS401 | Sync run inside transaction block not allowed |
| AS402 | Max steps reached |
| AS403 | Max depth / fan-out exceeded |
| AS404 | Run deadline exceeded |
| AS500 | Lease lost / not lease owner |
| AS501 | Uncertain outcome on non-idempotent write |
| AS600 | Memory scope not found / not granted |
| AS601 | Memory write rejected by policy |
| AS700 | Replay stub miss |

HTTP mapping: AS1xx → 400/404/409, AS2xx → 403, AS3xx → 422/402 (budget), AS4xx → 408/409, AS5xx → 409, AS6xx → 403/422, AS7xx → 409. Body: `{"error":{"code":"AS310","message":"…","details":{…}}}`.

## 6a. Extensions defined elsewhere
- **Sandboxing API** (mocks, environments, promotion, shadow traffic, sandbox diffs, `DataForkProvider`, `CodeSandboxProvider`): 13 §10. `run_agent` options and `POST /v1/runs` gain `sandbox` and `environment`.
- **Evaluation API** (datasets, cases, scorers, evals, suites, reports, policy tests, monitors, `memory.evaluate`, `Scorer` interface): 14 §11. Additional error codes AS211–AS214: 14 §12.

## 7. Auth and identity mapping
- SQL: Postgres login role → `agentsql.principals.db_role`; session sets `agentsql.tenant_id`/`agentsql.principal` via `agentsql.set_session(tenant, principal)` (validated against role membership).
- HTTP/MCP: JWT `sub` → principal; `tenant` claim → tenant; scopes map to privileges (`agentsql:run`, `agentsql:approve`, `agentsql:define`, `agentsql:audit`, `agentsql:memory.read`).
- On-behalf-of: runs created through HTTP/MCP carry the caller as `invoker`; SQL tools execute as the mapped `invoker_role`.

## Addendum (0.2.4): writing tools

**SQL.** `agentsql.create_tool(name, 'function', params, description, NULL, target, options)`, where `target` is `{"lambda": …}`, `{"http": {…}}` or `{"command": …}` (`AS104` if not exactly one). Python code tools: `options.sandbox.language = 'python'`.

**Function protocol.**
- Request (JSON): `{tool, version, args, run_id, step_id, idempotency_key, sandbox}`.
- Response: `{"result": …}` or `{"error": {"message", "retryable"}}`; any other JSON value is the result.
- HTTP headers: `x-agentsql-tool`, `x-agentsql-run-id`, `idempotency-key`, and, with a signing secret, `x-agentsql-signature: t=<unix>,v1=<hex HMAC-SHA256("<t>.<body>")>`.

**TypeScript.**
- `new Executor({ …, functions: { lambda?, region?, allowLocalCommands?, fetchImpl? } })`.
- Exports:
  - functions: `FunctionToolAdapter`, `sign`, `verifySignature`, `interpret`;
  - the Python sandbox: `PythonSandbox`, `PyodideSandbox`;
  - tool folders: `loadTool`, `placement`, `runToolTests`, `packageLambda`, `deployLambda`, `registration`, `scaffold`.

**CLI.**

| Command | Effect |
|---|---|
| `agentsql tool init <dir> [--runtime python\|javascript]` | Scaffold `tool.yaml`, a handler and tests |
| `agentsql tool test <dir> [--target …]` | Run `tool.yaml` tests where the tool would run (sandbox or local process); exit 1 on failure |
| `agentsql tool dev <dir> --db <spec>` | Register as a `function` tool with a local `command` target (run the executor with `--allow-local-functions`) |
| `agentsql tool deploy <dir> --db <spec> [--target auto\|sandbox\|lambda\|http] [--role] [--region] [--http-url] [--skip-tests]` | Test, then register: a sandbox `code` tool, or a `function` tool after creating/updating the Lambda function `agentsql-tool-<name>` (ARM64, tagged `agentsql:tool=true`) or pointing at an HTTP endpoint |
| `agentsql executor … --allow-local-functions` | Let the executor run `command` targets |

**`tool.yaml` fields.**
- `name`, `description`, `runtime`, `entry`;
- `params` (name → `{type, description, required, enum}`);
- `side_effect`, `idempotency`, `timeout_ms`;
- `network`, `target`;
- `lambda: {function_name, role_arn, memory_mb, region, environment}`;
- `http: {url, method, signing_secret}`;
- `tests: [{name, args, expect | expect_error}]`.

## Addendum (0.3.1): conversations API

SQL: `start_thread`, `send_message`, `thread_messages`, `answer_question`, `close_thread`, `thread_channel`; NOTIFY channels `agentsql_events` and `agentsql_thread_<id>`. HTTP (`agentsql serve`): `POST /v1/threads`, `POST|GET /v1/threads/:id/messages`, `GET /v1/threads/:id/events` (Server-Sent Events with replay from `after` / `Last-Event-ID`), `POST /v1/runs/:id/answer`, `POST /v1/approvals/:id`. TypeScript: `client.startThread / sendMessage / threadMessages / answerQuestion / subscribe`, `runChat`, `createGateway`. Details: [docs/conversations.md](../conversations.md).
