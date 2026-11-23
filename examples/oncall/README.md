# On-call assistant example

The worked example from the [user guide](../../docs/user-guide.md): an agent that investigates a service problem, opens an incident, restarts or rolls back by the runbook (a tier-1 restart needs approval), and tells the owning team. It uses SQL, code, function, HTTP, MCP and agent tools, a skill, and policies, all defined in native SQL through `agentsql-proxy`.

```bash
# Postgres on 5432 with a database "oncall"; the proxy built (cd proxy && cargo build --release)
export PROXY=postgres://postgres:postgres@127.0.0.1:6432/oncall DB=postgres://postgres:postgres@127.0.0.1:5432/oncall
export OPS_SIGNING_KEY=$(openssl rand -hex 16) OPS_API_TOKEN=$(openssl rand -hex 16) ANTHROPIC_API_KEY=…

./proxy/target/release/agentsql-proxy --listen 127.0.0.1:6432 --upstream 127.0.0.1:5432 &
npx tsx src/cli.ts migrate --db "$PROXY"
psql "$PROXY" -f examples/oncall/01_data.sql
npx tsx src/cli.ts skill import examples/oncall/skills/rollback-procedure --db "$PROXY"
psql "$PROXY" -f examples/oncall/02_tools.sql
psql "$PROXY" -f examples/oncall/03_agents.sql
psql "$PROXY" -f examples/oncall/04_policies.sql

npx tsx examples/oncall/ops-api.ts &
npx tsx src/cli.ts executor --db "$DB" --mcp examples/oncall/mcp.json &

psql "$PROXY" -c "RUN AGENT oncall_agent WITH INPUT 'checkout-api is returning 500s'"
psql "$PROXY" -c "SHOW RUNS LIMIT 5"
```

Run the commands from the repository root. Each step is explained in the guide.
