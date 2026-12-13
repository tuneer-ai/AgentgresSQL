# Install and run

::: tip Just want to use it?
Download the [desktop app](desktop.md): Studio, Pingu and a database in one installer for macOS, Windows and Linux. No Node, Postgres or terminal.
:::

## Try it in two minutes

You need Node.js 20 or later. No database or API key is needed for the demo: it uses an embedded database (PGlite) and a scripted model.

```bash
git clone https://github.com/tuneer-ai/AgentgresSQL.git
cd AgentgresSQL
npm install
npm run demo
```

The demo builds a refund agent in SQL and runs it through ten scenarios: a refund, a plan reused from memory, a large refund waiting for approval, a policy blocking a shortcut, an executor crashing mid-refund, replay, and more.

To chat with an agent in the terminal, still with no keys:

```bash
npx tsx src/cli.ts chat --demo
```

## Set it up for real

### 1. Build

```bash
npm run build                       # the library, the CLI and Studio
(cd proxy && cargo build --release) # optional: agentsql-proxy, for native SQL in any client (needs Rust)
alias agentsql='node dist/src/cli.js'
```

### 2. A database

Use PostgreSQL 15 or later (16 is what's tested), or skip this step and use an embedded database with `--db pglite:./data`.

```bash
createdb agents
export DB=postgres://postgres:postgres@127.0.0.1:5432/agents
agentsql migrate --db "$DB"         # installs the schema; safe to run on every deploy
```

### 3. Studio, with an executor in the same process

```bash
export ANTHROPIC_API_KEY=…          # stays in your shell: the database only ever stores the name of the variable
agentsql studio --db "$DB" --executor
```

It prints a link with an access token. Open it, then:

1. **Settings → Add model.** Pick a provider and a model, and give the name of the environment variable that holds the key (`ANTHROPIC_API_KEY`). For Amazon Bedrock, the executor uses your normal AWS credentials.
2. **Templates → Pingu → Import**, choosing that model.
3. Go to the **Pingu** page and ask something.

That's a working setup. [Using Studio](studio.md) shows around.

### 4. Native SQL from any client (optional)

```bash
./proxy/target/release/agentsql-proxy --listen 127.0.0.1:6432 --upstream 127.0.0.1:5432
psql postgres://postgres:postgres@127.0.0.1:6432/agents
```

Through the proxy, `CREATE AGENT`, `RUN AGENT`, `SHOW RUNS` and the rest work in psql, DBeaver, DataGrip, JDBC or any Postgres driver. Ordinary SQL passes through untouched. Give Studio the same connection (`--proxy postgres://…:6432/agents`) and its SQL console accepts them too.

The [statement reference](../native-sql.md) lists every statement.

### 5. Executors on their own (production)

Studio's `--executor` is handy on one machine. In production, run executors as their own processes, as many as you need:

```bash
agentsql executor --db "$DB" --concurrency 10
```

They're stateless: start more when `SELECT count(*) FROM agentsql.runs WHERE status = 'runnable'` grows. Each needs the environment variables your models and tools refer to. See [Going to production](production.md).

## Models

```sql
CREATE MODEL claude PROVIDER anthropic WITH (name = 'claude-sonnet-5-5', max_tokens = 4096) SECRET 'env:ANTHROPIC_API_KEY';

CREATE MODEL claude_bedrock PROVIDER bedrock
  WITH (model_id = '<model or inference profile ID>', region = 'us-east-1', price_in_per_mtok = 3, price_out_per_mtok = 15);
```

`SECRET 'env:…'` is a reference: the executor reads the key from its own environment. Set the prices (`price_in_per_mtok`, `price_out_per_mtok`) so budgets and cost reports are right.

## Next

[Choose how to get started](start.md): with Studio (no code), SQL, the REST API or TypeScript.
