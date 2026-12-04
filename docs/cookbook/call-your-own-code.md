# Call your own code

**You want** an agent to use something that needs your code: your deploy tooling, an internal SDK, credentials, private network access.

A **function tool** sends a signed JSON request to an endpoint you run (or invokes an AWS Lambda function), and you answer with a result.

```sql
CREATE TOOL restart_service KIND function
  PARAMS (service text, reason text)
  DESCRIPTION 'Rolling restart of a service. Only when its runbook says a restart is safe.'
  TARGET HTTP POST 'https://ops.internal/agent-tools/restart'
  WITH (signing_secret = 'env:OPS_SIGNING_KEY', side_effect = write, idempotency = key);

CREATE TOOL score_claim KIND function PARAMS (claim_id text)
  DESCRIPTION 'Fraud score for an insurance claim, 0 to 1'
  TARGET LAMBDA 'arn:aws:lambda:us-east-1:123456789012:function:score-claim';
```

## Your endpoint

It receives:

```json
{"tool": "restart_service", "args": {"service": "auth-api", "reason": "…"},
 "run_id": "…", "step_id": "…", "idempotency_key": "5b0ee16b…", "sandbox": "live"}
```

with an `x-agentsql-signature` header. It answers `{"result": …}` or `{"error": {"message": "…", "retryable": false}}`. The message goes to the model, so make it say what to do next.

```ts
import { verifySignature } from 'agentsql';
if (!verifySignature(body, req.headers['x-agentsql-signature'], process.env.OPS_SIGNING_KEY)) return send(401, …);
const r = JSON.parse(body);
if (!done.has(r.idempotency_key)) done.set(r.idempotency_key, await restart(r.args.service));   // act once per key
return send(200, { result: done.get(r.idempotency_key) });
```

## Tool folders

Scaffold, test and deploy a function tool from a folder:

```bash
agentsql tool init tools/score_claim --runtime python
agentsql tool test tools/score_claim
agentsql tool deploy tools/score_claim --db "$DB" --target lambda --role arn:aws:iam::…:role/tool-role
```

For local development, `TARGET COMMAND 'python3 handler.py'` runs a process on the executor's machine (start the executor with `--allow-local-functions`). It gets only basic variables plus the `env` you list.


## Why it works this way

Some abilities need things the database shouldn't have: your internal network, your libraries, credentials to other systems. A function tool keeps those in your own code, behind an endpoint you control.

- **The signature** proves a request really came from your executor, so nobody else can call your tool's endpoint.
- **The idempotency key** is how a retry after a crash stays safe: your endpoint sees the same key twice and knows not to restart the service twice.
- **Error messages go to the model**, so a message that says what to do next ("unknown service; use one from get_service") lets the agent fix its own mistake.

See also: [Writing tools](../tools.md).
