# Troubleshooting

| You see | Why | Fix |
|---|---|---|
| A run stays `runnable` | No executor is running against this database, or a model error deferred it | Start an executor. `SELECT status_reason, not_before FROM agentsql.runs WHERE run_id = …` says why |
| A run is `waiting` | It needs an approval, a subagent is still running, or it asked a question | `SHOW APPROVALS`, or answer in the chat |
| `secret env:X is not set` | The executor's environment lacks a variable a model or tool refers to | Export it where the executor runs |
| `AS105: unknown tool option(s)` | A typo or a misplaced option | The message lists the valid ones |
| `AS300: policy … does not compile` | A SQL error in the check, or a table not visible when you created it | Fix the SQL; create it from a session that can see the table |
| `AS212: policy tests failed` | The new version of a policy breaks one of its tests | Fix the policy, or change the test if the intent changed |
| `AS210` when activating an agent version | No passing eval for that version yet | Run the eval |
| `AS700` in an eval or stub run | A tool was called with no mock or recording | Add a mock for every external and write tool |
| `AS501 uncertain outcome` | An executor crashed during a write that isn't idempotent | Check the target system; make the tool `idempotency = key` |
| A step blocked with `repeated_failure` | The tool failed the same way 3 times in a row | Fix the tool, or raise `max_repeated_failures` |
| The chat shows raw JSON | The agent's `OUTPUT` has no `reply`, `answer` or `message` field | Add one |
| An MCP server can't read a variable | Servers the executor starts get only what you list | Add `"env": {"VAR": "env:VAR"}` to the server in `mcp.json` |
| A connection says "not connected" or "no secret key here" | It was never finished, was signed out, or the executor has a different `AGENTSQL_SECRET_KEY` | Connect it again on the Connections page; give executors the same key as Studio |
| Answers cost more than expected | Large tool results are sent again on every turn | Return less (`select`, smaller pages, `max_result_bytes`), or read in a subagent |

To see exactly what the proxy sends to Postgres, start it with `--verbose`.
