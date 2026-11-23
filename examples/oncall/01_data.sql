-- Step 1: the data the agent works with. Ordinary tables; the agent reads and writes them through tools.
CREATE TABLE services (
  name    text PRIMARY KEY,
  team    text NOT NULL,
  channel text NOT NULL,          -- where the owning team talks
  tier    int  NOT NULL,          -- 1 = most critical
  runbook text NOT NULL
);
CREATE TABLE deploys (service text REFERENCES services, version text, deployed_at timestamptz, deployed_by text);
CREATE TABLE incidents (id serial PRIMARY KEY, service text, severity text, summary text, opened_at timestamptz DEFAULT now());

INSERT INTO services VALUES
  ('checkout-api', 'payments',  '#team-payments',  1, 'If the newest deploy is under 2 hours old, roll it back (rollback-procedure skill). Otherwise escalate.'),
  ('auth-api',     'identity',  '#team-identity',  1, 'Restart is safe at any time.'),
  ('search-api',   'discovery', '#team-discovery', 2, 'Restart is safe at any time.'),
  ('email-worker', 'growth',    '#team-growth',    3, 'Restart is safe at any time.');

INSERT INTO deploys VALUES
  ('checkout-api', 'v412', now() - interval '35 minutes', 'ci-bot'),
  ('checkout-api', 'v411', now() - interval '2 days',     'ci-bot'),
  ('auth-api',     'v77',  now() - interval '9 days',     'ci-bot'),
  ('search-api',   'v88',  now() - interval '6 days',     'ci-bot');
