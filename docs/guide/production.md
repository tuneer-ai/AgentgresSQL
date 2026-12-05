# Going to production

## What runs where

| Part | Run it as |
|---|---|
| **Postgres** 15+ | Self-hosted or managed (RDS, Aurora, Cloud SQL…) |
| **Executors** | Stateless processes or containers next to the database, as many as you need: `agentsql executor --db …`. Scale on the number of `runnable` runs |
| **agentsql-proxy** | For people and SQL clients that use Agentgres statements. Terminates TLS (`--tls-cert`, `--tls-key`, `--require-tls`) |
| **Studio** | `agentsql studio`, behind your own TLS proxy if it isn't on localhost |
| **HTTP API for apps** | `agentsql serve --db … --token …` (threads, messages, live events, approvals) |
| **Your tools** | Your APIs, functions (HTTP or AWS Lambda) and MCP servers |

[Agentgres-managed](https://github.com/tuneer-ai/AgentgresSQL-managed) is a ready AWS stack: Lambda executors started by RDS, and the proxy on ECS.

## Upgrades

Run `agentsql migrate --db …` as a deploy step. It applies only new migration files and is safe to repeat; concurrent runs are safe too. A new version of an agent doesn't affect runs in progress: each run keeps the version it started with.

## Secrets

The database stores only references (`env:ANTHROPIC_API_KEY`). Put the values in each executor's environment from your secret store. MCP servers started by an executor get only the variables you list for them. Credentials for services connected on the Connections page are encrypted with `AGENTSQL_SECRET_KEY`: set the same value on Studio and every executor. If you connect Google Workspace services, also set `AGENTSQL_GOOGLE_CLIENT_ID` and `AGENTSQL_GOOGLE_CLIENT_SECRET` on Studio and every executor ([how](../connections.md#google-workspace)).

## Tenants and people

Every connection carries a tenant (`--tenant`) and a principal (`--principal`, or the database role mapped to one). Everything created and run belongs to the tenant; the principal is who started a run and who approves. To enforce who may use what, turn on grants: [Control who can use what](../cookbook/control-access.md).

## Checklist

- [ ] Every tool that changes something has `side_effect = write`, and `idempotency = key` where the backend can de-duplicate
- [ ] Policies for what must never happen without a person, each with tests; `agentsql test-policies` in CI
- [ ] An eval with enough cases, and `require_eval` on the agent
- [ ] `budget_usd` and `timeout` on every agent, and a daily or monthly budget per agent or tenant
- [ ] Model prices set, so budgets and cost reports are right
- [ ] Monitoring on `agentsql.v_runs` (failure rate, waiting approvals) and `agentsql.v_failures`
- [ ] Executors on a network that can't reach internal services you don't want agents to reach

## Changing an agent safely

1. Create the new version. With `require_eval`, it stays a candidate until its eval passes.
2. Try it in shadow mode on real requests: reads are real, writes are only recorded.
3. Replay recorded runs on it and compare.
4. Activate it.

See [Test before you ship](../cookbook/evaluate.md) and [Try changes safely](../cookbook/shadow-and-replay.md).
