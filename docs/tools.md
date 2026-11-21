# Writing tools

A tool is something an agent can call. Every call goes through the policy gate first, is recorded as a step, and is retried or not according to the tool's settings. Tools come in six kinds, which differ only in where the work happens:

| Kind | You write | Runs | Use it for |
|---|---|---|---|
| `sql` | A query with `:params` | In Postgres (tools declared `read` run read-only) | Data already in the database |
| `code` | JavaScript or Python | In a WebAssembly sandbox inside the executor: no network, no files, no packages | Small pure logic: parsing, calculation, validation, formatting |
| `function` | A handler in any language | Your AWS Lambda function, your HTTP endpoint, or (development) a local process | Code that needs packages, network access, secrets or an IAM role |
| `http` | A URL template | The executor calls the URL | Simple REST calls |
| `mcp` | An MCP server and tool name | The MCP server | Existing systems that speak MCP |
| `agent` | Another agent | A child run | Delegating to a subagent |

The quickest way to write `code` and `function` tools is a **tool folder** and the `agentsql tool` CLI. It decides where the tool should run, tests it there, and registers it.

## Tool folders

```bash
agentsql tool init ./word_count --runtime python      # or --runtime javascript
agentsql tool test ./word_count                       # runs the tests where the tool will run
agentsql tool deploy ./word_count --db postgres://…   # tests, then registers
```

```
word_count/
  tool.yaml          name, description, parameters, settings, tests
  handler.py         def handler(args): …            (JavaScript: handler.mjs with export function handler(args))
  requirements.txt   optional: Python packages       (JavaScript: package.json dependencies)
```

`handler.py`:
```python
class ToolError(Exception):
    """Raise this for errors the model should see and handle (anything else is a crash)."""

def handler(args):
    text = args.get("text", "")
    if not text.strip():
        raise ToolError("text is empty")
    return {"words": len(text.split())}
```

`tool.yaml`:
```yaml
name: word_count
description: Count the words in a text. Use it when the user asks how long something is.
runtime: python            # python | javascript
params:
  text:
    type: string           # string | number | integer | boolean | object | array
    description: The text to count
    # required: false
    # enum: [a, b]
side_effect: read          # read | write  (write tools need care: see "Side effects")
idempotency: natural       # none | key | natural
timeout_ms: 5000
network: false             # true if the handler calls other services
target: auto               # auto | sandbox | lambda | http | local
lambda: { role_arn: arn:aws:iam::123456789012:role/agentsql-tools, memory_mb: 512 }
http:   { url: https://tools.example.com/word_count, signing_secret: env:TOOL_SIGNING_KEY }
tests:
  - name: counts words
    args: { text: "hello agent world" }
    expect: { words: 3 }   # the result must contain this (extra keys are fine)
  - name: rejects empty text
    args: { text: "" }
    expect_error: empty    # true, or text the error message must contain
```

### Where a tool runs (`target: auto`)

| The tool… | Runs as |
|---|---|
| has no packages, no network, and a synchronous handler | a `code` tool in the sandbox. Nothing to deploy |
| needs packages (`requirements.txt` / `package.json` dependencies), network (`network: true`), or is `async` | a `function` tool: on **AWS Lambda**, or at **your HTTP endpoint** if `http.url` is set |
| `agentsql tool dev` | a `function` tool that runs from your folder on your machine |

You can override the choice with `--target` or `target:` in `tool.yaml`.

### Commands

| Command | What it does |
|---|---|
| `agentsql tool init <dir> [--runtime python\|javascript]` | Creates `tool.yaml`, a handler and two tests |
| `agentsql tool test <dir> [--target …]` | Runs the tests where the tool would run: in the sandbox, or as a local process speaking the function protocol. Exits 1 if any test fails |
| `agentsql tool dev <dir> --db <spec>` | Registers the tool to run from this folder. Start the executor with `--allow-local-functions` (or `AGENTSQL_ALLOW_LOCAL_FUNCTIONS=1`) to let it run local tools |
| `agentsql tool deploy <dir> --db <spec> [--target …] [--role <arn>] [--region <r>] [--http-url <url>] [--skip-tests]` | Runs the tests, then registers the tool, deploying a Lambda function first if that's where it goes. Each deploy makes a new tool version |

## Code tools: the sandbox

- **JavaScript** runs in [QuickJS](https://bellard.org/quickjs/) compiled to WebAssembly.
  - It has no modules, file system or network.
  - It runs with memory and time limits.
  - The handler must be synchronous.
- **Python** runs in [Pyodide](https://pyodide.org) (CPython compiled to WebAssembly) in a separate process that is locked down in layers:
  1. **Node's permission model:** the process can read only Pyodide's own files. It can't write files, start processes or workers, load native addons, use WASI or open the debugger.
  2. **No network:** Node's network APIs and `fetch` are disabled in that process before Python loads. Node 22's permission model doesn't cover the network, so this is done in-process.
  3. **No JavaScript access:** Python gets an empty `js` module, and the modules that bridge to JavaScript are removed and blocked from being imported.
  4. **No signals:** the process can't signal other processes, including the executor.
  5. **Fresh state and a hard time limit:** each call runs with fresh globals, and a call past its time limit kills the process. The next call starts a new one.

  The standard library is available (`json`, `re`, `math`, `statistics`, `datetime`, `decimal`, `itertools`, …). Other packages aren't, so use a `function` tool for those. The first Python call in an executor takes about 2 seconds while Pyodide loads; later calls take milliseconds. The time limit applies, but there is no memory limit yet.

You can also write code tools directly, with the code as the body. The arguments are in `input` (in Python, also in `args`), and the value of the last expression is the result:

```sql
CREATE TOOL stats KIND code PARAMS (xs numeric[]) DESCRIPTION 'Mean of a list'
  AS $$import statistics
statistics.mean(args["xs"])$$
  WITH (language = python, timeout_ms = 3000);
```

With no body, the model writes the code. Declare a `code` parameter (and optionally `input`):
```sql
CREATE TOOL run_python KIND code PARAMS (code text, input jsonb OPTIONAL)
  DESCRIPTION 'Run Python. `input` holds the input; the last expression is the result.' WITH (language = python);
```

Results are `{"value": …, "logs": [printed lines]}`. Values that aren't JSON, such as dates, are returned as strings.

## Function tools

```sql
CREATE TOOL score_claim KIND function PARAMS (claim_id text) DESCRIPTION 'Score a claim with the fraud model'
  TARGET LAMBDA 'arn:aws:lambda:us-east-1:123456789012:function:agentsql-tool-score-claim'
  WITH (timeout_ms = 30000);

CREATE TOOL enrich_contact KIND function PARAMS (email text) DESCRIPTION 'Look up a contact'
  TARGET HTTP POST 'https://tools.example.com/enrich' WITH (signing_secret = 'env:TOOL_SIGNING_KEY');

CREATE TOOL dev_tool KIND function TARGET COMMAND 'python3 handler.py' WITH (cwd = '/path/to/folder');   -- development only
```

In SQL functions, the target is `{"lambda": "…"}`, `{"http": {"url": "…", "method": "POST", "signing_secret": "env:…", "headers": {…}}}` or `{"command": "…", "cwd": "…"}`. There must be exactly one; otherwise you get error `AS104`.

### The protocol

Every target receives the same request:
```json
{"tool": "score_claim", "version": 3, "args": {"claim_id": "C-1042"},
 "run_id": "…", "step_id": "…", "idempotency_key": "9f2c…", "sandbox": "live"}
```
It replies in one of two ways:
```json
{"result": {"score": 0.12}}
{"error": {"message": "claim C-1042 is closed", "retryable": false}}
```
Any other JSON value is taken as the result itself. The tool folder wrappers do this for you: the return value becomes `result`, and raising or throwing a `ToolError` becomes `error`.

- **Errors the model should see** (`{"error": …}`, or HTTP 4xx) fail the step with class `tool_error`. The model sees the message, and they're retried only if `retryable` is true.
- **Crashes** (an unhandled exception in Lambda) fail the step with class `function_error`.
- **Throttling, 429 and 5xx responses, and network errors** are retried with backoff, up to the tool's `retry.max_attempts`.
- **Configuration problems** (function not found, access denied, a signing secret that isn't set) fail without retrying.

### HTTP endpoints

The executor adds these headers: `x-agentsql-tool`, `x-agentsql-run-id`, `idempotency-key`, and, with `signing_secret`, `x-agentsql-signature: t=<unix time>,v1=<hex HMAC-SHA256 of "<t>.<body>">`. Verify the signature in your endpoint. In Node: `import { verifySignature } from 'agentsql'`. In Python:

```python
import hmac, hashlib, time
def verify(body: bytes, header: str, secret: str, max_age=300) -> bool:
    parts = dict(p.split("=", 1) for p in header.split(","))
    if abs(time.time() - int(parts["t"])) > max_age:
        return False
    expected = hmac.new(secret.encode(), f'{parts["t"]}.'.encode() + body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, parts["v1"])
```

### AWS Lambda

`agentsql tool deploy` packages the handler with a small entry wrapper:
- It installs packages for ARM64: `pip install --platform manylinux2014_aarch64` for Python, `npm install --omit=dev` for JavaScript.
- It creates or updates the function `agentsql-tool-<name>`: Python 3.13 or Node.js 22 on ARM64.
- It tags the function `agentsql:tool=true` and `agentsql:tool-name=<name>`.

You need:
- AWS credentials;
- an execution role for the function: `--role`, `lambda.role_arn` in `tool.yaml`, or `AGENTSQL_TOOL_ROLE_ARN`. In AgentSQL-managed, the stack output `ToolFunctionRoleArn` is ready to use.

The executor must be allowed to invoke the function. AgentSQL-managed grants `lambda:InvokeFunction` only on functions tagged `agentsql:tool=true`, so the tag is what makes a function usable as a tool.

## Side effects and idempotency

- **`side_effect: write`** tools change something outside AgentSQL, and they get extra care:
  - In `shadow` runs they don't run at all; the call is recorded as what would have happened.
  - In `stub` runs their results come from recordings or mocks.
  - After an executor crash, a non-idempotent write isn't retried blindly; the step fails with `AS501` (uncertain outcome).
- **`idempotency: key`** means your function de-duplicates on `idempotency_key`, which is stable across retries of the same step. Use it for payments, tickets and emails.

## Where to go next

- **Policies:** policies can check any tool's arguments before it runs. See [the SQL reference](sql-reference.md) and [native SQL](native-sql.md).
- **Planned next:** an MCP server registry (`CREATE MCP SERVER … ; IMPORT TOOLS FROM MCP SERVER …`), secret references in HTTP and MCP tools, and draft tool versions that need approval to publish.
