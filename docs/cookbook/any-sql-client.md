# Use agents from any SQL client: psql, BI tools, JDBC

**You want** to define and run agents from the tools you already use: psql, DBeaver, DataGrip, a BI tool, dbt, or any Postgres driver.

Start **agentsql-proxy** in front of Postgres and connect to it instead:

```bash
./proxy/target/release/agentsql-proxy --listen 127.0.0.1:6432 --upstream 127.0.0.1:5432
psql postgres://postgres:postgres@127.0.0.1:6432/agents
```

```sql
CREATE AGENT summarizer MODEL claude TOOLS () INSTRUCTIONS 'Summarize the text in one sentence.';
RUN AGENT summarizer WITH INPUT (SELECT body FROM articles WHERE id = 42);
SHOW RUNS LIMIT 5;
SELECT * FROM orders;                      -- ordinary SQL passes through untouched
```

## How it works

- The proxy speaks the Postgres protocol. Agentgres statements (`CREATE AGENT`, `RUN AGENT`, `SHOW RUNS`, `GRANT … ON AGENT`…) are rewritten into calls to the `agentsql.*` functions; everything else is forwarded byte for byte.
- Sessions and transactions behave as usual: `BEGIN; CREATE TOOL …; CREATE AGENT …; COMMIT;` is one transaction.
- A malformed statement is an ordinary Postgres syntax error, with its position.
- See what a statement becomes, without a database:

```bash
agentsql-proxy translate "RUN AGENT summarizer WITH INPUT 'hello'"
# SELECT agentsql.run_agent('summarizer', agentsql.to_input('hello'), '{}'::jsonb) AS run_id
```

## No proxy?

Call the functions directly: `CREATE AGENT …` is `SELECT agentsql.create_agent(…)`, `RUN AGENT …` is `SELECT agentsql.run_agent(…)`. [Every statement and the SQL it becomes](../native-sql-catalog.md) lists them all.

## Results in reports

Runs are rows, so a BI tool can chart them directly: `agentsql.v_runs` (status, cost, agent, time), `agentsql.steps` (every action), `agentsql.approvals`.

## TLS

`--tls-cert` and `--tls-key` for clients (`--require-tls` to refuse plain connections), and `--upstream-tls verify-full --upstream-ca …` to Postgres. See [the proxy reference](../native-sql.md).

## Why it works this way

Many teams already live in SQL tools: psql, a SQL editor, a BI tool, dbt, migrations. The proxy lets agents be defined and run from all of them, with no new tool to learn.

- **It only rewrites Agentgres commands** and passes everything else through untouched, so it's safe to put in front of a database that does other work too.
- **Agents defined in SQL files** can be reviewed, versioned and deployed like any other code.
