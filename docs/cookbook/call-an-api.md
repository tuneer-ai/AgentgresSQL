# Call an HTTP API

**You want** an agent to call an existing REST API: a weather service, GitHub, your internal API.

```sql
CREATE TOOL gh_releases KIND http
  PARAMS (owner text, repo text)
  DESCRIPTION 'Latest releases of a GitHub repository'
  TARGET HTTP GET 'https://api.github.com/repos/{{owner}}/{{repo}}/releases?per_page=5'
  WITH (headers = JSON '{"authorization": "Bearer {{env:GITHUB_TOKEN}}"}',
        select = ('tag_name', 'published_at', 'author.login'));

CREATE TOOL create_ticket KIND http
  PARAMS (title text, body text)
  DESCRIPTION 'Open a ticket in the helpdesk'
  TARGET HTTP POST 'https://helpdesk.example.com/api/tickets'
  WITH (headers = JSON '{"x-api-key": "{{env:HELPDESK_KEY}}"}',
        body = JSON '{"title": "{{title}}", "body": "{{body}}"}',
        side_effect = write, idempotency = key);
```

## How it works

- `{{owner}}` fills in an argument (URL-encoded in the URL).
- `{{env:GITHUB_TOKEN}}` fills in a secret **from the executor's environment**, and only in headers. The database never holds the value, and an argument can't name a secret: `{{env:…}}` typed by the model stays literal text.
- `select` keeps only the fields the agent needs (of each item, for a list). Big responses cost money on every later turn.
- Retries: network errors, 5xx and 429 are retried with backoff. Rate limits that say when they reset (`Retry-After`, GitHub's `x-ratelimit-reset`) are waited out up to 30 seconds, then reported to the model.
- `idempotency = key` sends an `Idempotency-Key` header that stays the same across retries of the same step, so a retried POST acts once, if the API honours it.

## Variations

- **A screen or automation should call it too:** add `app = true` to make it a [connector](automate.md).
- **The service has an MCP server:** [connect it](connect-your-apps.md) instead of wrapping its API.
- **Need code, libraries or private network access:** [call your own code](call-your-own-code.md).

See also: [HTTP tools](../tools.md#http-tools).
