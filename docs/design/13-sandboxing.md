# 13 — Sandboxing

## 1. Purpose
Let teams **build, test, evaluate and roll out agents without real-world side effects**, and **isolate untrusted execution** (generated code, risky tools) when agents do run live. Sandboxing works alongside policy (06): policies decide *whether* an action may happen; sandboxes decide *where and how* it happens.

## 2. Sandbox modes (per run)

| Mode | Read tools | Write tools | SQL data | External APIs | Memory | Typical use |
|---|---|---|---|---|---|---|
| `live` | Real | Real | Real (as invoker) | Real | Real scope | Production |
| `shadow` | Real | **Not executed**; recorded as *intended effect* with a predicted result | Real, read-only | Reads real; writes suppressed | Writes to shadow scope | Trying a new agent version on real traffic |
| `stub` | Recorded/mocked results | Recorded/mocked results | None (stubbed) | None | Frozen snapshot, read-only | Replay, deterministic regression evals, CI |
| `fork` | Real against a **data fork** | Real against the fork and **sandbox endpoints** | Branch/fork of the database | Redirected to sandbox targets (e.g., payments sandbox) or mocked | Sandbox scope | Realistic end-to-end tests, evals with writes, training |

Set per run (`RUN a(x) WITH (SANDBOX = 'fork')`), per environment default (§5) or forced by policy (§6).

### 2.1 Shadow mode semantics
- Write steps go through the full policy gate, then stop at `executed` with `result = {"shadow": true, "intended": {...}, "predicted": ...}` instead of calling the tool.
- The model sees a synthetic "success (shadow)" result so the run continues realistically. Tools MAY declare a `shadow_result` template or a `dry_run` endpoint (many APIs support `validate_only`), which is preferred when available.
- Shadow runs can **mirror live traffic**: for a sample of live inputs, run the candidate agent version in shadow alongside the live version and compare decisions (canary without risk).

### 2.2 Stub mode semantics
- Every tool call is resolved from recordings (`steps` of a source run, keyed by tool + canonical args) or from a **mock table** (`agentsql.tool_mocks`: tool, args matcher, result, latency, error injection).
- Missing stub → `AS700 stub miss`, unless `stub_fallback = 'mock_default'`.
- Fully deterministic tool layer; only the model varies, and it can be pinned with a recorded/cached response for exact replays.

### 2.3 Fork mode semantics
- At run start, the control plane creates a **data fork** for the tool data the run may touch:
  - Neon / Lakebase branches, Tiger Data forks (copy-on-write, seconds);
  - Postgres `CREATE DATABASE … TEMPLATE` or schema clone for small data;
  - PGlite: file copy / in-memory clone;
  - Iceberg: branch/tag (snapshot isolation) for lakehouse tables.
- SQL tools run against the fork (connection routing by `sandbox_id`). External write tools use their declared `sandbox_target` (e.g., the payments sandbox) or a mock.
- After the run, the sandbox offers a **diff** (rows changed in the fork vs base) and is destroyed after `sandbox_ttl` (default 24 h) or kept for inspection.
- Forks are never merged back automatically. A promotion path exists only for data-fix agents: an approver reviews the diff, and a separate live run applies it under policy.

## 3. Execution isolation (code and risky tools)
A new tool kind **`code`** runs model-generated or user-supplied code (Python, JS, SQL scripts, shell) in an isolated runtime:

| Control | Default |
|---|---|
| Runtime | microVM (Firecracker) or gVisor container; WASM (Pyodide/QuickJS) for embedded/PGlite mode |
| Network | **No egress**; optional allowlist per tool (`egress_allow = ['api.internal:443']`) |
| Filesystem | Ephemeral, per step or per run (`workspace = 'run'`); size quota |
| Resources | CPU, memory, wall-clock, process count limits |
| Secrets | None by default; sandbox-scoped credentials only via broker |
| Data in/out | Inputs passed as files/args; outputs size-capped; large outputs go to the payload store |
| Kill | On timeout, budget hit or run cancel |

Tool definition:
```sql
CREATE TOOL analyze_csv(file_ref TEXT NOT NULL, question TEXT NOT NULL)
  DESCRIPTION 'Run Python analysis on an uploaded CSV'
  SIDE_EFFECT READ
  RUN CODE LANGUAGE 'python'
  SANDBOX (runtime = 'microvm', egress = 'none', cpu = 1, memory_mb = 1024, timeout = '120s', workspace = 'run');
```
Other high-risk tools (shell, browser automation, MCP servers from untrusted sources) SHOULD be declared with `SANDBOX (...)` so the executor launches them inside the isolated runtime rather than in-process.

Executors themselves can run in a hardened mode: tool adapters in a separate process; credentials fetched per step from a broker that verifies the step is `allowed` (06 §13).

## 4. Tool sandbox declarations
| Attribute | Meaning |
|---|---|
| `sandbox_behavior` | What to do in `shadow`/`fork`: `skip` (record intent), `mock` (use mock table/template), `redirect` (call `sandbox_target`), `dry_run` (call the tool's validate-only mode), `deny` (tool unavailable in sandbox) |
| `sandbox_target` | Alternate endpoint/MCP server/credentials for sandbox calls |
| `shadow_result` | Template for the synthetic result in shadow mode |
| `dry_run` | How to invoke validate-only (e.g., HTTP header, MCP arg) |
| `SANDBOX (...)` | Isolated runtime settings (code/risky tools) |

Undeclared write tools default to `skip` in `shadow`, and to `mock` (or `AS700`) in `stub`/`fork`, so **a sandboxed run can never reach a real write endpoint by default**.

## 5. Environments and promotion
- **Environments:** `dev`, `staging`, `prod` (configurable), each with a default sandbox mode (`dev = stub|fork`, `staging = fork|shadow`, `prod = live`).
- Agent versions move through environments: `alter_agent` creates a candidate → evals in stub/fork (14) → shadow on mirrored prod traffic → canary in live for x% of runs → full rollout.
- Promotion is gated: `REQUIRE EVAL …` (14) and optional `REQUIRE SHADOW (runs >= 200, agreement >= 0.95)`.
- Rollback: re-point `is_current` to the previous version (instant); in-flight runs keep their pinned version.

## 6. Policy integration
- Policies can read `:sandbox_mode` and require sandboxes, for example:
```sql
-- New or unreviewed agent versions may only run in shadow/fork
CREATE POLICY new_versions_sandboxed ON ALL AGENTS ON RUN START
  CHECK (:sandbox_mode IN ('shadow','fork','stub') OR agent_version_promoted())
  ON FAIL DENY;

-- Code tools must be isolated with no egress
CREATE POLICY code_isolated ON ALL AGENTS BEFORE TOOL ANY
  CHECK (tool_kind(:tool) <> 'code' OR tool_sandbox(:tool)->>'egress' = 'none')
  ON FAIL DENY;
```
- Budgets apply in sandboxes too (model calls cost money), with separate sandbox budgets per team.

## 7. Memory in sandboxes
- `stub`: memory is a **frozen snapshot** (read-only) so eval results are reproducible and cannot learn from test answers.
- `shadow`/`fork`: reads from the real scope (configurable), writes to a **sandbox scope** (`<scope>__sandbox`). Sandbox plans never become `active` in the live scope unless explicitly promoted.
- Evals default to `memory = off` or a frozen snapshot to avoid leakage (14 §7).

## 8. Data model additions
```sql
ALTER TABLE agentsql.runs ADD COLUMN sandbox_mode text NOT NULL DEFAULT 'live'
  CHECK (sandbox_mode IN ('live','shadow','stub','fork'));
ALTER TABLE agentsql.runs ADD COLUMN sandbox_id uuid;
ALTER TABLE agentsql.runs ADD COLUMN environment text NOT NULL DEFAULT 'prod';

ALTER TABLE agentsql.tools DROP CONSTRAINT tools_kind_check,
  ADD CONSTRAINT tools_kind_check CHECK (kind IN ('sql','mcp','http','agent','code','function'));
ALTER TABLE agentsql.tools ADD COLUMN sandbox jsonb NOT NULL DEFAULT '{}';
  -- {"behavior":"redirect","target":{...},"shadow_result":{...},"dry_run":{...},
  --  "runtime":"microvm","egress":"none","cpu":1,"memory_mb":1024,"timeout":"120s","workspace":"run"}

CREATE TABLE agentsql.sandboxes (
  sandbox_id   uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id    text NOT NULL,
  run_id       uuid,                         -- or eval_run_id for shared eval sandboxes
  eval_run_id  uuid,
  mode         text NOT NULL CHECK (mode IN ('shadow','stub','fork')),
  data_fork    jsonb,                        -- provider, branch/fork id, connection ref (opaque)
  status       text NOT NULL DEFAULT 'creating' CHECK (status IN ('creating','ready','destroying','destroyed','failed')),
  ttl          interval NOT NULL DEFAULT '24 hours',
  created_at   timestamptz NOT NULL DEFAULT now(),
  destroyed_at timestamptz
);

CREATE TABLE agentsql.tool_mocks (
  mock_id      uuid PRIMARY KEY DEFAULT agentsql.uuid7(),
  tenant_id    text NOT NULL,
  tool_name    text NOT NULL,
  args_match   jsonb NOT NULL DEFAULT '{}',  -- JSON containment match; {} = any
  result       jsonb,
  error        jsonb,                        -- inject failures
  latency_ms   int NOT NULL DEFAULT 0,
  priority     int NOT NULL DEFAULT 100
);

CREATE TABLE agentsql.environments (
  tenant_id    text NOT NULL,
  name         text NOT NULL,
  default_sandbox text NOT NULL CHECK (default_sandbox IN ('live','shadow','stub','fork')),
  settings     jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY (tenant_id, name)
);
```

## 9. Grammar additions (extends 03)
```ebnf
run_option       = ... | "SANDBOX" "=" sandbox_mode | "ENVIRONMENT" "=" ident ;
sandbox_mode     = "LIVE" | "SHADOW" | "STUB" | "FORK" ;
tool_body        = ... | "RUN" "CODE" "LANGUAGE" string ;
create_tool      = ... ["SANDBOX" "(" option_list ")"]
                       ["SANDBOX_BEHAVIOR" ("SKIP"|"MOCK"|"REDIRECT"|"DRY_RUN"|"DENY")]
                       ["SANDBOX_TARGET" (string | json)] ;
create_mock      = "CREATE" "MOCK" "FOR" "TOOL" name ["WHEN" json] ("RETURNS" json | "FAILS" json)
                   ["LATENCY" interval] ;
create_environment = "CREATE" "ENVIRONMENT" name "DEFAULT" "SANDBOX" sandbox_mode ["WITH" "(" option_list ")"] ;
alter_agent      = ... ["REQUIRE" "SHADOW" "(" option_list ")"] ;
promote_stmt     = "PROMOTE" "AGENT" name ["VERSION" integer] "TO" ident ;
sandbox_stmt     = "SHOW" "SANDBOX" "DIFF" "FOR" "RUN" string | "DESTROY" "SANDBOX" string ;
```
Examples:
```sql
SELECT * FROM RUN refund_agent('Order A-1042 arrived broken') WITH (SANDBOX = FORK);
CREATE MOCK FOR TOOL issue_refund WHEN '{"amount": {"$gt": 1000}}' FAILS '{"class":"4xx","message":"limit"}';
CREATE ENVIRONMENT staging DEFAULT SANDBOX FORK;
ALTER AGENT refund_agent SET INSTRUCTIONS $$…v3…$$
  REQUIRE EVAL refund_accuracy >= 0.92
  REQUIRE SHADOW (min_runs = 200, min_agreement = 0.95);
PROMOTE AGENT refund_agent VERSION 3 TO prod;
SHOW SANDBOX DIFF FOR RUN '01J…';
```

## 10. API additions (extends 08)
SQL:
```sql
agentsql.create_mock(tool text, args_match jsonb, result jsonb DEFAULT NULL, error jsonb DEFAULT NULL, latency_ms int DEFAULT 0) RETURNS uuid
agentsql.create_environment(name text, default_sandbox text, settings jsonb DEFAULT '{}') RETURNS void
agentsql.promote_agent(name text, version int, environment text) RETURNS void
agentsql.start_shadow(agent text, version int, sample_rate numeric, until jsonb) RETURNS uuid  -- mirror live traffic
agentsql.shadow_report(agent text, version int) RETURNS jsonb   -- agreement, diffs, cost
agentsql.sandbox_diff(run_id uuid) RETURNS jsonb                 -- fork data diff (row-level summary)
agentsql.destroy_sandbox(sandbox_id uuid) RETURNS void
```
Executor:
```sql
agentsql.exec_sandbox_for(run_id uuid, executor_id text) RETURNS jsonb  -- mode, fork connection ref, tool routing
```
HTTP: `POST /v1/mocks`, `POST /v1/environments`, `POST /v1/agents/{name}/promote`, `POST /v1/agents/{name}/shadow`, `GET /v1/agents/{name}/shadow-report`, `GET /v1/runs/{id}/sandbox-diff`, `DELETE /v1/sandboxes/{id}`.
MCP: `run_agent` gains `sandbox`; new tool `sandbox_diff`.
TypeScript plugin interfaces:
```ts
export interface DataForkProvider {          // Neon, Lakebase, Tiger, Postgres template, PGlite, Iceberg
  create(base: DataSourceRef, ttl: string): Promise<ForkRef>;
  connection(fork: ForkRef): Promise<ConnectionRef>;
  diff(fork: ForkRef, tables?: string[]): Promise<ForkDiff>;
  destroy(fork: ForkRef): Promise<void>;
}
export interface CodeSandboxProvider {      // Firecracker, gVisor, E2B-like services, WASM
  run(req: { language: string; code: string; files: FileRef[]; limits: Limits; egress: string[] }, signal: AbortSignal): Promise<CodeResult>;
}
```

## 11. Risks
- Shadow predictions can diverge from real tool behaviour → prefer tool `dry_run` endpoints; measure shadow-vs-live agreement during canary.
- Fork cost/latency on large datasets → copy-on-write providers; scope forks to needed tables; reuse an eval fork across cases (reset between cases).
- Sandbox escape in code runtimes → microVM isolation, no egress, no secrets, patched images, per-tenant pools.

## Addendum (0.2.1): code tools implemented

`code` tools now run in QuickJS compiled to WebAssembly (`quickjs-emscripten`), one fresh runtime per call: no fs, network, process or module loader; memory limit (`sandbox.memory_mb`, default 32), stack limit, and an interrupt deadline (`sandbox.timeout_ms`, default 2000) that fails the step with class `timeout`. Model-written code is supported by declaring a `code` parameter and no body. Other languages plug in through `CodeSandboxProvider`.

## Addendum (0.2.4): Python code tools and function tools

**Python sandbox.** `code` tools with `sandbox.language = 'python'` run in Pyodide (CPython compiled to WebAssembly). Pyodide runs in a separate Node process, one per run (reused for that run's calls; a few are kept and the least recently used idle one is closed), isolated in layers:

1. **Node's permission model** (`--permission`): the process may read only the Pyodide package and its runner script. It can't write files, start child processes or worker threads, load native addons, use WASI or open the inspector.
2. **No network:** before Python loads, the runner disables `fetch`, `WebSocket`, `net`/`tls`/`dgram` connections, DNS and `http`/`https` requests. Node 22's permission model doesn't cover the network. `process.binding` is replaced by a stub that returns only the file-flag constants Pyodide needs.
3. **No signals:** `process.kill` and `process._kill` are disabled, so the sandbox can't signal the executor.
4. **No JavaScript bridge:** Pyodide is loaded with an empty `jsglobals`. The `js`, `pyodide`, `_pyodide`, `pyodide_js` and `micropip` modules are removed from `sys.modules`, and a meta-path finder refuses to import them again.
5. **Per call:** fresh globals; `input` and `args` hold the arguments; the last expression's value is returned as JSON (non-JSON values as strings); printed output is returned as `logs`. The time limit is `sandbox.timeout_ms` (default 5000 for Python). A call past it kills the process (`SIGKILL`), and the next call starts a new one.
6. **Environment:** the process gets only the Pyodide paths, so it holds no secrets.

Tests (`test/functions.test.ts`, plus manual probes recorded in the PR) cover:
- socket, HTTP, file and `js` access from Python;
- Python reaching Pyodide internals through the garbage collector;
- arbitrary JavaScript inside the sandbox process: child processes, file reads and writes, workers, `net`/`tls`/`http`/`http2`/`dgram`/DNS, `fetch`, `process.binding`, the inspector, native addons, WASI and signals were all denied.

**Known gap:** there is no memory limit for the Python process; the time limit applies.

**Function tools** (`kind = 'function'`) run the author's code outside the executor. The target is exactly one of:
- `{"lambda": "<name or ARN>"}`: a synchronous Lambda invoke;
- `{"http": {"url", "method", "signing_secret", "headers"}}`: HMAC-SHA256 over `"<t>.<body>"` in `x-agentsql-signature`;
- `{"command": "…", "cwd": "…"}`: a local process, development only, opt-in with `allowLocalCommands` / `AGENTSQL_ALLOW_LOCAL_FUNCTIONS=1`.

`create_tool` raises `AS104` otherwise.

All targets use one protocol:
- **Request:** `{tool, version, args, run_id, step_id, idempotency_key, sandbox}`.
- **Response:** `{result}` or `{error: {message, retryable}}`; any other JSON value is the result.
- **Error classes:**
  - `tool_error`: reported by the function, or an HTTP 4xx. Visible to the model; retried only if `retryable`.
  - `function_error`: an unhandled crash. Not retried.
  - `network`: throttling, 429, 5xx or a connection error. Retried with backoff.
  - `config`: not found, access denied, a missing secret, or local commands disabled. Not retried.

Function tools follow the same sandbox-mode rules as other external tools: shadow writes are simulated, stub runs need recordings, and a non-idempotent write that may have run before a crash fails with `AS501`.

**Where code runs.** The rule is that uploaded code never runs natively inside the executor. It runs in a WebAssembly sandbox (QuickJS in-process, Pyodide in a locked-down child process) or in its own function (Lambda, an HTTP service, a local process during development). In Agentgres-managed, the executor role may invoke only Lambda functions tagged `agentsql:tool=true`.

## Python packages

Two paths, depending on whether a package is on the tenant's list.

**On the list: in the sandbox.**
- Only Pyodide's prebuilt packages qualify (compiled to WebAssembly).
- An operator fetches them onto each executor beforehand (`agentsql python-packages fetch`). Each wheel is checked against the SHA-256 in the lockfile of the bundled Pyodide release, so a wheel is exactly the one Pyodide built.
- The sandbox process loads a tool's packages at start-up, before its lockdown, from a folder it may only read. Package loading uses the Pyodide modules that the lockdown then blocks, which is why loading comes first.
- After that, the process is the same as for standard-library code: no network, no JavaScript bridge, no writes. A missing package fails instead of being downloaded.
- Each set of packages gets its own process, kept per run as before.
- The list is checked again at every call.

What this doesn't change: the boundary is still WebAssembly plus a locked-down process on the executor's machine, not an OS or hardware boundary. Packages add code that runs inside that boundary, and C extensions compiled to WebAssembly stay inside it. Python in an enforced tenant is still off unless the operator sets `AGENTSQL_PYTHON_IN_ENFORCED=1`.

**Not on the list: a draft, approved, then deployed by a person.**
- `build_tool` with an unlisted package keeps the tool as a draft and asks an ADMIN for approval (`tool_draft`). The run doesn't wait for it, and cancelling or timing out the run doesn't expire it.
- After approval, a person runs `agentsql tool deploy-draft` with their own AWS credentials. The executor never gets permission to create functions.
- The deploy installs binary wheels only, records the versions installed, and creates a Lambda function in the given subnets.
- Lambda runs each function in its own Firecracker microVM. With subnets that have no route out and a role limited to Lambda's network-interface permissions, the code has nowhere to send data and nothing to use.
- Two limits remain. A warm execution environment is reused between calls of the same function, so a tool must not rely on, or leave behind, state between calls. And whoever deploys can choose `--allow-internet`.
