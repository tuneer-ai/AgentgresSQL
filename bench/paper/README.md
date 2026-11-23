# Experiments for the AgentSQL paper

Every number in `paper/main.tex` §8 comes from one of these scripts; their raw output is in `results/`.

**Needs:** Node.js 22, a PostgreSQL 16 server you can create databases on, and (for E7) the proxy built with `cd proxy && cargo build --release`.

```bash
npm ci
export AGENTSQL_BENCH_PG=postgres://postgres@localhost:5432/postgres   # each experiment creates a fresh database

npx tsx bench/paper/e1-gate.ts           # §8.1 gate latency vs number of policies          → results/e1-gate.json
npx tsx bench/paper/e2-throughput.ts     # §8.2 throughput with 1–8 executor processes       → results/e2-throughput.json
npx tsx bench/paper/e2b-queries.ts       # §8.2 statements and database time per run         → results/e2b-queries.json
npx tsx bench/paper/e2c-pglite.ts        # §8.2 the same workload embedded on PGlite         → results/e2c-pglite.json
npx tsx bench/paper/e3-crash.ts          # §8.3 crashes injected after side effects          → results/e3-crash.json
npx tsx bench/paper/e4-memory.ts         # §8.4 branch conditions and matching latency       → results/e4-memory.json
npm run bench:memory                     # §8.4 reuse on the fixed workload                  → docs/memory-benchmark.md
npx tsx src/cli.ts memory eval-extraction --provider scripted   # §8.4 extraction set (template)
npx tsx bench/paper/e5-conversation.ts   # §8.5 conversation latency and NOTIFY delivery     → results/e5-conversation.json
npx tsx bench/paper/e7-proxy.ts          # §8.5 proxy overhead                               → results/e7-proxy.json
```

Knobs (environment variables): `E1_N`, `E2_N`, `E2_EXECUTORS`, `E2_LATENCY`, `E2_CONC`, `E3_N`, `E3_P`, `E3_LEASE`, `E4_RUNS`, `E5_N`, `E7_N`.

The paper's runs used one VM with 2 vCPUs (Intel Xeon 2.1 GHz), 8 GB of memory, PostgreSQL 16 with default settings and Node.js 22, all on one machine. Agents use the scripted model, so the numbers measure the system, not a model provider; E2 adds a fixed delay per model call to stand in for model latency.
