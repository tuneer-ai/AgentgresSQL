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
- **Throttling, 429 and 5xx responses, and network errors** are retried with backoff, up to the tool's `retry.max_attempts`. A `Retry-After` header sets the wait (see rate limits under HTTP tools).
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
- It creates or updates the function `agentsql-tool-<name>` (underscores become hyphens, or `lambda.function_name` in `tool.yaml`): Python 3.13 or Node.js 22 on ARM64, 512 MB unless `lambda.memory_mb` says otherwise.
- It tags the function `agentsql:tool=true` and `agentsql:tool-name=<name>`.

You need:
- AWS credentials;
- an execution role for the function: `--role`, `lambda.role_arn` in `tool.yaml`, or `AGENTSQL_TOOL_ROLE_ARN`. In Agentgres-managed, the stack output `ToolFunctionRoleArn` is ready to use.

The executor must be allowed to invoke the function. Agentgres-managed grants `lambda:InvokeFunction` only on functions tagged `agentsql:tool=true`, so the tag is what makes a function usable as a tool.

## HTTP tools

An `http` tool calls an endpoint directly, filling `{{name}}` placeholders from the arguments (URL-encoded in the URL):

```sql
SELECT agentsql.create_tool('github_releases', 'http',
  '[{"name":"owner","type":"string"},{"name":"repo","type":"string"}]', 'Latest releases of a GitHub repository', NULL,
  '{"url": "https://api.github.com/repos/{{owner}}/{{repo}}/releases?per_page=5",
    "headers": {"authorization": "Bearer {{env:GITHUB_TOKEN}}", "accept": "application/vnd.github+json"},
    "select": ["tag_name", "published_at", "author.login"]}');
```

- **Secrets:** `{{env:VAR}}` in a header value is replaced with the executor's environment variable. Secrets are allowed in headers only, never in the URL or body, and an argument can't name one: `{{env:…}}` inside an argument stays literal text. If the variable isn't set, the call isn't made and the step fails with a `config` error.
- **Rate limits** are retried after the time the service asks for (`Retry-After`, or `x-ratelimit-reset` as GitHub sends it). That includes a 403 that carries a rate-limit signal; a plain 403 is not retried. A limit that lifts later than `retry.max_wait_ms` (default 30 s) is not waited out: the step fails with class `rate_limited` and a message saying when it resets, so the model can tell the user.
- **`select`** keeps only the listed fields of the result, or of each item when the result is a list. Dotted paths reach into nested objects. `list[].field` reaches into a list inside the result: `["results[].title", "results[].url"]` gives `{"results": [{"title": …, "url": …}, …]}`. It also works for `mcp` and `function` tools.
- **`limit`** keeps that many items of a list result, or of each list directly inside an object result, after `select`. Give a number, or `"{{arg}}"` to take it from an argument. Use it for APIs that have no page-size parameter.
- **`as_text: true`** returns an HTML response as its readable text: the title, then the main content (`<main>` or `<article>` when there is one) with headings, paragraphs, list items and table rows on their own lines; scripts, styles, navigation, headers, footers and forms are dropped. JSON and plain-text responses are unchanged. Use it for tools that read web pages: a page's raw HTML is mostly markup, it fills `max_result_bytes` before the content starts, and every later turn re-sends it.
- **Bot walls** (Cloudflare's "Attention Required" or "Just a moment…", Akamai's "Access Denied", captchas) come back as one clear, non-retryable error: "403: www.census.gov blocks automated requests (Cloudflare bot protection). Its pages can't be read this way: use another source, or the site's own API if it has one." Other HTML error pages come back as their text, not their markup. Agentgres doesn't try to get past these walls; the site has chosen not to serve programs.
- **Errors** name the reason a request failed: "fetch failed: connection refused by localhost:8080 (is the service running?)", not just "fetch failed".

### Web search with SearXNG

[SearXNG](https://docs.searxng.org/) is a free, open-source (AGPL-3.0) metasearch engine you run yourself: no API key, no per-query cost. It queries engines such as DuckDuckGo, Brave, Wikipedia and Bing, and returns their results through a JSON API. `deploy/searxng/` starts a private instance with that API switched on (it is off by default in SearXNG, and a request for it then gets a 403):

```bash
SEARXNG_SECRET=$(openssl rand -hex 32) docker compose -f deploy/searxng/docker-compose.yml up -d
curl 'http://localhost:8080/search?q=postgres&format=json' | head -c 300
```

`./run_server.sh` does this for you: if Docker is running it starts SearXNG (keeping a generated secret in `deploy/searxng/.secret`, which git ignores), waits until the JSON API answers, then starts Studio. Without Docker it prints how to turn web search on and starts Studio anyway. `WEB_SEARCH=off` skips it; `SEARXNG_URL=…` uses an instance you already run. SearXNG keeps running after Ctrl+C; stop it with `docker compose -f deploy/searxng/docker-compose.yml down`.

The tool keeps five fields of each result and as many results as the model asked for:

```sql
SELECT agentsql.create_tool('web_search', 'http',
  '[{"name":"query","type":"string"},{"name":"count","type":"integer","description":"How many results, 1 to 10"}]',
  'Search the web (SearXNG). Returns titles, URLs and snippets.', NULL,
  '{"url": "http://localhost:8080/search?q={{query}}&format=json&safesearch=1",
    "select": ["results[].title", "results[].url", "results[].content", "results[].publishedDate", "results[].engine"],
    "limit": "{{count}}"}');
```

The Pingu template (`examples/super.ts`) creates it this way; `SEARXNG_URL` at setup time points it at another instance. Notes:
- **Enforced tenants** keep tools off local and private addresses. Run SearXNG on a host name your executors resolve (for example `searxng` on a Docker network) and list it in `AGENTSQL_HTTP_ALLOW`, rather than allowing `localhost`.
- **Public instances** mostly have the JSON API switched off and rate-limit hard; run your own.
- **No instance running?** The step fails with "connection refused by localhost:8080 (is the service running?)", and the agent says it couldn't search.

## Result size

Every tool result larger than `max_result_bytes` (default 32 KB of JSON) is cut before it is stored and shown to the model. A list keeps as many leading items as fit; anything else becomes a preview. The result says it was truncated and suggests asking for less. Set `max_result_bytes` higher for tools that need it, or `0` for no limit. In live testing, one GitHub releases response cost 10 times a normal turn because all of it went to the model; `select` and the limit prevent that.

## Tool options are checked

`create_tool` rejects options it doesn't know (`AS105`), a `language` other than `javascript` or `python`, `language` on a tool that isn't a code tool, and a `select` that isn't a list of strings. Before, a misplaced option was ignored without a word: a code tool meant to run Python ran as JavaScript.

## Environment of local processes

MCP servers started as processes and `command` function targets get only `PATH`, `HOME` and similar basics, plus what you list:

```json
{"command": "python3 handler.py", "cwd": "/path/to/folder", "env": {"CRM_TOKEN": "env:CRM_TOKEN", "MODE": "dev"}}
```

Values written `env:VAR` come from the executor's environment. Nothing else is passed on, so a third-party server never sees your model keys or cloud credentials. `inherit_env: true` (for a command) or `inheritEnv: true` (for an MCP server) passes the whole environment.

## Side effects and idempotency

- **`side_effect: write`** tools change something outside Agentgres, and they get extra care:
  - In `shadow` runs they don't run at all; the call is recorded as what would have happened.
  - In `stub` runs their results come from recordings or mocks.
  - After an executor crash, a non-idempotent write isn't retried blindly; the step fails with `AS501` (uncertain outcome).
- **`idempotency: key`** means your function de-duplicates on `idempotency_key`, which is stable across retries of the same step. Use it for payments, tickets and emails.

## Where to go next

- **Policies:** policies can check any tool's arguments before it runs. See [the SQL reference](sql-reference.md) and [native SQL](native-sql.md).
- **Planned next:** an MCP server registry (`CREATE MCP SERVER … ; IMPORT TOOLS FROM MCP SERVER …`), secret references in HTTP and MCP tools, and draft tool versions that need approval to publish.
