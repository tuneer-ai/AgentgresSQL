# Calculate and analyse with Python

**You want** an agent to do arithmetic, statistics or data reshaping reliably, instead of doing it in its head.

A **code tool** runs Python (Pyodide) or JavaScript (QuickJS) in a sandbox: no network, no files, no processes, with time and memory limits.

```sql
-- the model writes the code
CREATE TOOL analyze KIND code
  PARAMS (code text DESCRIPTION 'Python; the value of the last expression is the result', input jsonb OPTIONAL)
  DESCRIPTION 'Run Python for calculations or data analysis. `input` holds data you pass in.'
  WITH (language = python, timeout_ms = 10000);

-- or fixed code you wrote
CREATE TOOL p95 KIND code PARAMS (xs numeric[]) DESCRIPTION '95th percentile of a list of numbers'
  AS $$import statistics
statistics.quantiles(args["xs"], n=20)[-1]$$
  WITH (language = python);
```

Results come back as `{"value": …, "logs": [printed lines]}`. An exception fails the step with the traceback, which the model reads and fixes.

## Packages

Pyodide's packages (numpy, pandas, scipy and hundreds more) and the file libraries (openpyxl, python-docx, python-pptx, pypdf) can be used once the tenant allows them and the executor has fetched them:

```sql
SELECT agentsql.allow_python_package('pandas');
```

```bash
agentsql python-packages fetch pandas      # on each executor's machine
```

## Let the agent write tools for itself

With `build_tools`, an agent that needs the same calculation again writes a sandboxed tool for it, which every agent can then find and reuse:

```sql
CREATE AGENT analyst MODEL claude TOOLS (analyze) INSTRUCTIONS '…' WITH (build_tools);
```

**Need files** (read a spreadsheet, write a Word document)? Pingu's `run_python` works on the conversation's files: see [Work with files](work-with-files.md).


## Why it works this way

Models are good with language and surprisingly unreliable with arithmetic: they can get a sum or a percentage subtly wrong while sounding confident. Running real code gives exact answers.

- **The sandbox has no network, files or processes** because the code is often written by the model itself. Whatever it writes can compute, but can't reach anything.
- **Packages must be allowed, then fetched by an operator,** so what code can use is a decision someone made, not something a model can download.

See also: [Code tools](../tools.md#code-tools-the-sandbox).
