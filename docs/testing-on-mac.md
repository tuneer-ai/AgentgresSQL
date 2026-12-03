# Testing Agentgres on a Mac

This guide sets up Agentgres on macOS and walks through a full test of the native SQL syntax (`CREATE AGENT`, `RUN AGENT`, …) from psql, with Claude via the Anthropic API or via Amazon Bedrock. Every command is meant to be copied as-is.

You will end up with **three terminal windows**:

| Terminal | Folder | Runs | Leave it running? |
|---|---|---|---|
| 1 — proxy | `~/AgentgresSQL/proxy` | `agentsql-proxy`, which understands `CREATE AGENT` and friends | Yes |
| 2 — executor | `~/AgentgresSQL` | the executor, which calls the model and runs tools | Yes |
| 3 — psql | anywhere | your SQL session, connected to the proxy on port **6432** | — |

```
psql ──6432──▶ agentsql-proxy ──5432──▶ Postgres ◀──5432── executor ──▶ Claude / Bedrock
```

The proxy translates Agentgres statements into calls to the `agentsql.*` functions in Postgres. The executor picks up runs from Postgres and does the work. psql must connect to the **proxy (6432)**: connecting to Postgres directly (5432) gives `syntax error at or near "TOOL"`.

> **Paste commands without trailing `# comments`.** zsh, the default shell on macOS, passes them to the command as arguments when you paste. That's why `npm run build # …` fails with `TS5042`.

---

## 1. Install the prerequisites (once)

### Homebrew
Check with `brew --version`. If it's missing:
```bash
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
```

### Node.js 22 (22.12 or newer)
```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
source ~/.zshrc
nvm install 22
nvm use 22
node -p "process.version + ' ' + process.arch"
```
This should print `v22.x.x arm64` on an Apple-silicon Mac, with `x` at 12 or above.

### Postgres 15 or newer
If you already run **Postgres.app**, make sure it's started (the elephant icon in the menu bar) and skip to psql. Otherwise:
```bash
brew install postgresql@16
brew services start postgresql@16
```

### psql
```bash
brew install libpq
echo 'export PATH="/opt/homebrew/opt/libpq/bin:$PATH"' >> ~/.zshrc
source ~/.zshrc
psql --version
```
A warning such as "psql major version 16, server major version 18" is harmless here.

### Rust (for the proxy)
```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
```
Press Enter to accept the defaults, then:
```bash
source "$HOME/.cargo/env"
cargo --version
```
If a build later fails with linker or `cc` errors, run `xcode-select --install`.

### Check that Postgres accepts the login used in this guide
```bash
psql "postgres://postgres:postgres@127.0.0.1:5432/postgres?sslmode=disable" -c "select version();"
```
If your user or password is different (Postgres.app often uses your Mac username with no password), use your own in every connection string below, for example `postgres://maheshdattamishra@127.0.0.1:5432/postgres`.

---

## 2. Get the code and build it (once, and after every `git pull`)

```bash
cd ~
git clone https://github.com/tuneer-ai/AgentgresSQL.git
cd ~/AgentgresSQL
git pull
npm ci
npm run build
```
Run `npm run build` on its own line. It finishes with no output when it works.

Install the Agentgres schema into your database:
```bash
node dist/src/cli.js migrate --db postgres://postgres:postgres@127.0.0.1:5432/postgres
```
This should print `25 file(s) applied` (the count grows with new versions). It's safe to run again: it applies only what changed, prints `schema is up to date` when nothing did, and keeps your data.

---

## 3. Terminal 1: start the proxy

```bash
cd ~/AgentgresSQL/proxy
source "$HOME/.cargo/env"
cargo run --release -- --upstream 127.0.0.1:5432 --verbose
```
The first build compiles DataFusion's SQL parser and takes several minutes. Later starts take seconds. Wait for:
```
agentsql-proxy listening on 127.0.0.1:6432, forwarding to 127.0.0.1:5432
```
Leave this terminal open. With `--verbose`, it prints the SQL each Agentgres statement becomes, which is useful when something goes wrong.

---

## 4. Terminal 2: start the executor

Open a new terminal. Pick the section for your model provider.

### Option A: Claude via the Anthropic API
```bash
cd ~/AgentgresSQL
export ANTHROPIC_API_KEY=sk-ant-...
node dist/src/cli.js executor --db postgres://postgres:postgres@127.0.0.1:5432/postgres
```

### Option B: Claude (or another model) via Amazon Bedrock
1. Sign in to AWS in this terminal:
   ```bash
   cd ~/AgentgresSQL
   export AWS_PROFILE=<your-profile>
   export AWS_REGION=us-east-1
   aws sso login --profile $AWS_PROFILE
   aws sts get-caller-identity
   ```
   Skip `aws sso login` if you use access keys. `get-caller-identity` must print your account.
2. In the Bedrock console, under **Model access**, enable the models you want in that region. Your role needs `bedrock:InvokeModel`.
3. Find the model IDs and check one answers:
   ```bash
   aws bedrock list-inference-profiles --region $AWS_REGION --query "inferenceProfileSummaries[].inferenceProfileId" --output text | tr '\t' '\n' | grep -iE "claude|nova"
   ```
   ```bash
   aws bedrock-runtime converse --region $AWS_REGION --model-id <ID-FROM-THE-LIST> --messages '[{"role":"user","content":[{"text":"Say hi"}]}]'
   ```
   If `converse` answers, Agentgres can use that model. Keep the ID for step 5.
4. Start the executor in the same terminal:
   ```bash
   node dist/src/cli.js executor --db postgres://postgres:postgres@127.0.0.1:5432/postgres
   ```

Either way, you should see:
```
executor ex-<your-mac>-... running; Ctrl-C to stop
```
It then prints one JSON line per event (`model_call`, `tool`, `blocked`, `succeeded`, …). Leave it open.

---

## 5. Terminal 3: connect with psql through the proxy

```bash
psql "postgres://postgres:postgres@127.0.0.1:6432/postgres?sslmode=disable"
```
Note the `@` before `127.0.0.1`, port **6432**, and `sslmode=disable`, because this local setup doesn't give the proxy a certificate. For TLS, see [native-sql.md](native-sql.md#tls).

Check you're going through the proxy:
```sql
SHOW AGENTS;
```
You should get an empty table with columns `name, version, model, …`. If you get `unrecognized configuration parameter "agents"`, you're connected to 5432, not the proxy.

---

## 6. Define the test agent

Paste each block into psql.

### Sample data
```sql
CREATE TABLE IF NOT EXISTS orders (id text PRIMARY KEY, amount numeric);
INSERT INTO orders VALUES ('A-1042', 42), ('A-2001', 900) ON CONFLICT DO NOTHING;
```

### Tools: one SQL tool and one sandboxed JavaScript tool
```sql
CREATE TOOL get_order KIND sql PARAMS (order_id text DESCRIPTION 'Order ID like A-1042')
  DESCRIPTION 'Fetch an order'
  AS $$SELECT id, amount::float8 AS amount FROM orders WHERE id = :order_id$$;
```
```sql
CREATE TOOL refund_calc KIND code PARAMS (amount numeric)
  DESCRIPTION 'Refund amount after a 10% restocking fee'
  AS 'Math.round(input.amount * 0.9 * 100) / 100';
```

### A policy: no automatic refunds over $500
```sql
CREATE POLICY refund_limit ON TOOL refund_calc CHECK (:amount <= 500)
  MESSAGE 'Refunds over $500 are not automatic';
```

### The model
For **Option A** (Anthropic API):
```sql
CREATE MODEL claude PROVIDER anthropic
  WITH (name = 'claude-haiku-5-5') SECRET 'env:ANTHROPIC_API_KEY';
```
For **Option B** (Bedrock), use the ID from step 4:
```sql
CREATE MODEL claude PROVIDER bedrock
  WITH (model_id = '<ID-FROM-THE-LIST>', region = 'us-east-1',
        price_in_per_mtok = 3, price_out_per_mtok = 15);
```
Set the two prices to your Bedrock prices per million tokens so costs and budgets are accurate.

### The agent
```sql
CREATE AGENT refund_agent MODEL claude TOOLS (get_order, refund_calc)
  INSTRUCTIONS 'Look up the order, compute the refund with refund_calc, then answer.'
  OUTPUT (decision text CHECK IN ('approve', 'deny'), amount numeric)
  WITH (plan_approval, self_check, max_steps = 10, budget_usd = 0.25);
```
- `plan_approval`: the agent writes a plan and waits for your sign-off before acting.
- `self_check`: the final answer is reviewed before it's accepted.
- `budget_usd`: the run stops if it costs more than this.

Check what was created:
```sql
SHOW AGENTS;
SHOW TOOLS;
SHOW POLICIES;
```

---

## 7. Test 1: a normal refund

```sql
RUN AGENT refund_agent WITH INPUT 'Order A-1042 arrived broken';
```
This returns a `run_id`. Store it in psql so you don't have to copy it:
```sql
SELECT run_id AS run FROM agentsql.runs ORDER BY created_at DESC LIMIT 1 \gset
```

**The plan waits for sign-off.** Within a few seconds:
```sql
SHOW APPROVALS;
```
You should see one row with `policy_name = plan_approval`. `request->>'plan'` holds the agent's to-do list. Approve it:
```sql
APPROVE PLAN FOR RUN :'run' BECAUSE 'looks right';
```

**Wait about 10 seconds, then check:**
```sql
SHOW RUNS LIMIT 3;
SHOW RUN :'run';
```

What you should see:
- `SHOW RUNS`: `succeeded`, plus model calls, tokens and cost.
- `SHOW RUN`: these steps in order:
  - `plan` (committed, approved by you)
  - `tool get_order` (committed, result has amount 42)
  - `tool refund_calc` (committed, result `{"value": 37.8, …}`)
  - `check` (the self-check, verdict approve)
  - `output` (`{"decision": "approve", "amount": 37.8}`)

The final answer on its own:
```sql
SELECT status, output FROM agentsql.runs WHERE run_id = :'run';
```

---

## 8. Test 2: the policy blocks a large refund

```sql
RUN AGENT refund_agent WITH INPUT 'Order A-2001 arrived broken';
SELECT run_id AS run FROM agentsql.runs ORDER BY created_at DESC LIMIT 1 \gset
```
Wait a few seconds, then:
```sql
APPROVE PLAN FOR RUN :'run';
```
Wait about 10 seconds, then:
```sql
SHOW RUN :'run';
```
- `refund_calc` should be **blocked**, with `policy_result` showing `Refunds over $500 are not automatic`.
- The model is told why. It typically answers with `decision = deny`, or the run ends after trying another way.

Every blocked action across all runs:
```sql
SELECT run_id, tool_name, policy_result->-1->>'message' AS why FROM agentsql.v_failures;
```

---

## 9. Test 3: rejecting a plan

```sql
RUN AGENT refund_agent WITH INPUT 'Order A-1042 arrived broken';
SELECT run_id AS run FROM agentsql.runs ORDER BY created_at DESC LIMIT 1 \gset
```
Wait a few seconds, then:
```sql
DENY PLAN FOR RUN :'run' BECAUSE 'Also confirm the order status before computing the refund';
```
The agent writes a new plan that addresses your reason, and it comes back for sign-off:
```sql
SHOW APPROVALS;
APPROVE PLAN FOR RUN :'run';
```
`SHOW RUN :'run'` now shows two plan steps: the first `blocked` with your reason, the second `committed`.

---

## 10. More checks

**Policy tests.** A policy can't be changed in a way that breaks its tests:
```sql
ADD TEST TO POLICY refund_limit CONTEXT '{"args": {"amount": 900}}' EXPECT FAIL;
ADD TEST TO POLICY refund_limit CONTEXT '{"args": {"amount": 42}}' EXPECT PASS;
TEST POLICIES;
```
This should report `"passed": true, "tests": 2`. Now try to loosen the policy:
```sql
CREATE POLICY refund_limit ON TOOL refund_calc CHECK (:amount <= 1000);
```
It should be refused with `AS212: policy tests failed`, and the old version stays in force.

**Transactions:**
```sql
BEGIN;
RUN AGENT refund_agent WITH INPUT 'Order A-1042 arrived broken';
ROLLBACK;
```
No new run should appear in `SHOW RUNS`.

**Errors in Agentgres statements:**
```sql
CREATE AGENT broken TOOLS (get_order) INSTRUCTIONS 'x';
```
This should give `ERROR: AgentSQL: CREATE AGENT needs MODEL` (SQLSTATE `42601`), and the session keeps working.

**Ordinary SQL is untouched:**
```sql
SELECT now();
SHOW search_path;
```

**Cancelling:**
```sql
RUN AGENT refund_agent WITH INPUT 'Order A-1042 arrived broken';
SELECT run_id AS run FROM agentsql.runs ORDER BY created_at DESC LIMIT 1 \gset
CANCEL RUN :'run' BECAUSE 'testing cancel';
```

**A separate reviewer model.** For Bedrock, add a second model and use it for reviews:
```sql
CREATE MODEL nova PROVIDER bedrock WITH (model_id = '<NOVA-ID>', region = 'us-east-1');
CREATE AGENT refund_agent MODEL claude TOOLS (get_order, refund_calc)
  INSTRUCTIONS 'Look up the order, compute the refund with refund_calc, then answer.'
  OUTPUT (decision text CHECK IN ('approve', 'deny'), amount numeric)
  WITH (plan_approval, self_check, reviewer_model = nova);
```
Every `CREATE AGENT` makes a new version, and new runs use it. In `SHOW RUN`, the final `check` step then has `"reviewer": "nova"` in its arguments; in terminal 2 the review shows as a `self_check` event.

**See what the proxy sends to Postgres, without a database:**
```bash
cd ~/AgentgresSQL/proxy
cargo run --release -- translate "RUN AGENT refund_agent WITH INPUT 'hi'"
```

---

## 10b. Write your own tool (optional)

```bash
cd ~/AgentgresSQL
node dist/src/cli.js tool init ./my_tool --runtime python
node dist/src/cli.js tool test ./my_tool
node dist/src/cli.js tool deploy ./my_tool --db postgres://postgres:postgres@127.0.0.1:5432/postgres
```

`init` creates `tool.yaml`, a handler and two tests. `test` runs them in the sandbox, and `deploy` registers the tool (`my_tool`, in the Python sandbox). Attach it to an agent and call it:
```sql
CREATE AGENT word_agent MODEL claude TOOLS (my_tool) INSTRUCTIONS 'Count words with my_tool.';
RUN AGENT word_agent WITH INPUT 'How many words are in "the quick brown fox"?';
```

If a handler needs packages or the network, it becomes a function tool. `node dist/src/cli.js tool dev ./my_tool --db …` runs it from your folder; start the executor with `--allow-local-functions`. The full guide is in [tools.md](tools.md).

## 11. Run the automated tests (optional)

```bash
cd ~/AgentgresSQL
npm test
```
This runs on embedded PGlite and needs no database. To run against your Postgres:
```bash
AGENTSQL_TEST_PG=postgres://postgres:postgres@127.0.0.1:5432/postgres npm test
```

Proxy tests:
```bash
cd ~/AgentgresSQL/proxy
cargo test
```
For the full set against your Postgres:
```bash
AGENTSQL_TEST_PG_ADDR=127.0.0.1:5432 AGENTSQL_TEST_PG_PASSWORD=postgres cargo test
```

Live model tests (a few cents per run):
```bash
cd ~/AgentgresSQL
ANTHROPIC_API_KEY=sk-ant-... npm run test:live
```
```bash
AWS_PROFILE=<profile> AWS_REGION=us-east-1 AGENTSQL_LIVE_BEDROCK_MODEL=<ID> npm run test:live
```

---

## 12. Troubleshooting

| What you see | Cause | Fix |
|---|---|---|
| `syntax error at or near "TOOL"` (or `"AGENT"`, `"MODEL"`) | psql is connected to Postgres (5432), not the proxy | Reconnect on port **6432** (step 5) |
| `connection to server at "127.0.0.1", port 6432 failed: Connection refused` | The proxy isn't running | Start it in terminal 1 (step 3) and wait for `listening on 127.0.0.1:6432` |
| `invalid integer value "postgres:5432" for connection option "port"` | The `@host` part is missing from the URL | Use `postgres://postgres:postgres@127.0.0.1:6432/postgres?sslmode=disable` |
| `cargo: command not found` | Rust isn't installed or not on PATH | Install Rust (step 1), or run `source "$HOME/.cargo/env"` |
| `Cannot find module '…/proxy/dist/src/cli.js'` | Executor started from the `proxy` folder | `cd ~/AgentgresSQL`, then start it |
| `error TS5042: Option 'project' cannot be mixed with source files` | A `# comment` was pasted after `npm run build` | Run `npm run build` on its own line |
| `function agentsql.to_input(…) does not exist` or `agentsql.… does not exist` | The schema is missing or out of date | `node dist/src/cli.js migrate --db postgres://…@127.0.0.1:5432/postgres` |
| `no model provider registered for "bedrock"` | Executor started from an old build | `git pull`, `npm run build`, then restart the executor |
| Run stays `runnable` | No executor is running, or it's connected to a different database | Check terminal 2; it must use the same database as psql |
| Run stays `waiting` | It's waiting for plan sign-off or an approval | `SHOW APPROVALS;`, then `APPROVE PLAN FOR RUN …` |
| Run `failed` with `Anthropic API key not set` | The executor terminal doesn't have the key | `export ANTHROPIC_API_KEY=…` in terminal 2 and restart it |
| Run `failed` with `Bedrock AccessDeniedException` | Missing permission or model access | Enable the model in Bedrock → Model access, and grant `bedrock:InvokeModel` |
| Run `failed` with `Bedrock ValidationException` | Wrong model ID, or a model that needs an inference profile | Use an ID from `aws bedrock list-inference-profiles` |
| Run `failed` with `Bedrock region not set` | No region on the model or in the executor's environment | Add `region = 'us-east-1'` to `CREATE MODEL`, or `export AWS_REGION` |
| Run `budget_exceeded` | The run cost more than `budget_usd` | Raise `budget_usd`, or check the prices on the model |
| A Bedrock model never calls tools or errors on tool choice | The model can't be forced to use a tool | Add `tool_choice = auto` to its `CREATE MODEL … WITH (…)` |
| `npm test` fails with `Cannot find native binding … @rolldown/binding-wasm32-wasi` | npm skipped the Mac binary for vitest's bundler | `git checkout -- package-lock.json`, `rm -rf node_modules`, `npm ci`, then check that `ls node_modules/@rolldown/` shows `binding-darwin-arm64` |
| `psql major version 16, server major version 18` | Different psql and server versions | Harmless; ignore it |

**Why a run failed:**
```sql
SELECT status, status_reason FROM agentsql.runs WHERE run_id = :'run';
```

**The executor's view.** Terminal 2 prints one JSON line per event for each run.

**What the proxy sent.** With `--verbose`, terminal 1 prints `statement => translation` for each Agentgres statement.

---

## 13. Start again from a clean slate

In psql (either port):
```sql
DROP SCHEMA IF EXISTS agentsql, agentsql_pol, memory CASCADE;
DROP TABLE IF EXISTS orders;
```
Then reinstall the schema:
```bash
cd ~/AgentgresSQL
node dist/src/cli.js migrate --db postgres://postgres:postgres@127.0.0.1:5432/postgres
```

To stop everything, press Ctrl-C in terminals 1 and 2, and type `\q` in psql.
