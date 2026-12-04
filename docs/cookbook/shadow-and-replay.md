# Try changes safely: shadow runs and replay

**You want** to see what a new agent version, model or prompt would do on real requests, without it changing anything.

## Shadow runs: real reads, recorded writes

```sql
RUN AGENT support WITH INPUT 'Order A-1042 arrived broken' WITH (sandbox = shadow);
```

Read tools run for real. Write tools are **only recorded**, as `{"shadow": true, "intended": {…}}`: you see exactly what it would have done. In Studio, the **+** menu in the chat box runs a request in shadow mode.

## Replay: same inputs, recorded results

```sql
REPLAY RUN '<run_id>' WITH (model = claude_bedrock);          -- or agent_version = 4
SELECT agentsql.replay_diff('<replay run id>');               -- same path? cost difference? step by step
```

A replay runs in stub mode with the original run's tool results, so you compare models or versions on real cases, with no side effects. Studio: a run's page → **Replay**.

## Stub runs: everything mocked

```sql
RUN AGENT support WITH INPUT 'Order A-1042 arrived broken'
  WITH (sandbox = stub);
```

Nothing external or writing runs; tools answer from mocks (`agentsql.create_mock(tool, args_match, result)`) or recordings. This is what evals use.

## A safe rollout

1. Create the new version (with `require_eval`, it waits as a candidate).
2. Run the eval: [Test an agent before you ship it](evaluate.md).
3. Shadow a day of real requests and read what it intended.
4. Replay a few hard past runs on it.
5. Activate it: `SELECT agentsql.activate_agent_version('support', 5)`. Runs in progress keep their version.

## Why it works this way

Tests use made-up cases; real requests are messier. Shadow runs and replay let you try a change on real requests without real consequences, because Agentgres knows which actions change things (they're marked as writes) and can record them instead of doing them.

- **Shadow:** real data in, intended changes recorded.
- **Replay:** a real past request, with the tools' original answers, on the new version, side by side with what happened.
