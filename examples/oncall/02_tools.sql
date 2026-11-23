-- Step 2: a model and the tools. Run through agentsql-proxy (psql on port 6432).

CREATE MODEL claude PROVIDER anthropic
  WITH (name = 'claude-haiku-5-5', max_tokens = 4096)
  SECRET 'env:ANTHROPIC_API_KEY';                 -- a reference: the key itself is never stored

-- Internal tools: SQL queries over your tables ----------------------------------------------------
CREATE TOOL get_service KIND sql
  PARAMS (name text DESCRIPTION 'Service name, e.g. checkout-api')
  DESCRIPTION 'Look up a service: owning team, team channel, tier (1 = most critical) and runbook'
  AS $$SELECT name, team, channel, tier, runbook FROM services WHERE name = :name$$;

CREATE TOOL recent_deploys KIND sql
  PARAMS (service text)
  DESCRIPTION 'The last 5 deploys of a service, newest first, with minutes since each'
  AS $$SELECT version, deployed_by, round(extract(epoch FROM now() - deployed_at) / 60) AS minutes_ago
       FROM deploys WHERE service = :service ORDER BY deployed_at DESC LIMIT 5$$;

CREATE TOOL open_incident KIND sql
  PARAMS (service text, severity text CHECK IN ('sev1', 'sev2', 'sev3'), summary text)
  DESCRIPTION 'Open an incident record; returns its id'
  AS $$INSERT INTO incidents (service, severity, summary) VALUES (:service, :severity, :summary) RETURNING id$$
  WITH (side_effect = write);

-- Internal tool: sandboxed Python the model writes itself -------------------------------------
CREATE TOOL analyze KIND code
  PARAMS (code text DESCRIPTION 'Python; the value of the last expression is the result', input jsonb OPTIONAL)
  DESCRIPTION 'Run Python (standard library only) for arithmetic or data analysis. `input` holds the data you pass.'
  WITH (language = python, timeout_ms = 5000);

-- External tools: your own code behind an HTTP endpoint (signed requests) ------------------------
CREATE TOOL error_rate KIND function
  PARAMS (service text, minutes int DESCRIPTION 'Window to look at, 5 to 60')
  DESCRIPTION 'Requests, errors and error rate of a service over the last N minutes'
  TARGET HTTP POST 'http://127.0.0.1:8787/error_rate'
  WITH (signing_secret = 'env:OPS_SIGNING_KEY');

CREATE TOOL search_logs KIND function
  PARAMS (service text)
  DESCRIPTION 'The last 30 log lines of a service'
  TARGET HTTP POST 'http://127.0.0.1:8787/logs'
  WITH (signing_secret = 'env:OPS_SIGNING_KEY', select = ('level', 'msg'));

CREATE TOOL restart_service KIND function
  PARAMS (service text, reason text)
  DESCRIPTION 'Rolling restart of every instance of a service. Only when the runbook says a restart is safe.'
  TARGET HTTP POST 'http://127.0.0.1:8787/restart'
  WITH (signing_secret = 'env:OPS_SIGNING_KEY', side_effect = write, idempotency = key);

CREATE TOOL rollback_deploy KIND function
  PARAMS (service text, version text DESCRIPTION 'The version to go back to')
  DESCRIPTION 'Roll a service back to an earlier version'
  TARGET HTTP POST 'http://127.0.0.1:8787/rollback'
  WITH (signing_secret = 'env:OPS_SIGNING_KEY', side_effect = write, idempotency = key);

-- External tool: a plain HTTP API, with a secret in a header -------------------------------------
CREATE TOOL dependency_status KIND http
  PARAMS (dependency text CHECK IN ('payments-gateway', 'identity-provider', 'postgres'))
  DESCRIPTION 'Current status of an upstream dependency'
  TARGET HTTP GET 'http://127.0.0.1:8787/status/{{dependency}}'
  WITH (headers = JSON '{"authorization": "Bearer {{env:OPS_API_TOKEN}}"}');

-- MCP tool: a tool on an MCP server the executor starts (see mcp.json) ---------------------------
CREATE TOOL notify_team KIND mcp
  PARAMS (channel text DESCRIPTION 'Team channel, e.g. #team-payments', message text)
  DESCRIPTION 'Post a message to a team channel'
  TARGET MCP notify.post_message
  WITH (side_effect = write, idempotency = key, idempotency_arg = idempotency_key);
