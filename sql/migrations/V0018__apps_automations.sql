-- AgentSQL Apps: automations ("when a row of this entity enters this state, now or after N seconds,
-- call this action") and the jobs they schedule. A job runs its action as the person whose change
-- scheduled it, through the gate, like a click on a surface.

CREATE TABLE IF NOT EXISTS agentsql.automations (
  tenant_id     text NOT NULL DEFAULT agentsql.tenant(),
  name          text NOT NULL,
  version       int  NOT NULL DEFAULT 1,
  entity        text NOT NULL,                 -- whose rows it watches
  event         text NOT NULL CHECK (event IN ('insert', 'update', 'change')),
  match         jsonb NOT NULL DEFAULT '{}',   -- {column: value}: the state a row enters
  after_seconds int  NOT NULL DEFAULT 0 CHECK (after_seconds BETWEEN 0 AND 604800),
  action        text NOT NULL,                 -- a tool bound to an entity
  args          jsonb NOT NULL DEFAULT '{}',   -- {param: "$row.<column>" or a value}
  description   text NOT NULL,
  enabled       boolean NOT NULL DEFAULT true,
  owner         text,
  made_by_agent text,
  made_in_run   uuid,
  is_current    boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, name, version)
);
CREATE INDEX IF NOT EXISTS automations_entity ON agentsql.automations (tenant_id, entity) WHERE is_current AND enabled;

CREATE TABLE IF NOT EXISTS agentsql.automation_jobs (
  job_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  text NOT NULL,
  automation text NOT NULL,
  version    int  NOT NULL,
  action     text NOT NULL,
  args       jsonb NOT NULL,
  principal  text NOT NULL,                    -- whose change scheduled it: the job acts as them
  depth      int  NOT NULL DEFAULT 1,          -- automations started by automations, so loops stop
  due_at     timestamptz NOT NULL,
  status     text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'started', 'skipped')),
  run_id     uuid,
  note       text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS automation_jobs_due ON agentsql.automation_jobs (due_at) WHERE status = 'pending';

-- What happens with a call's result: {action, args} where an arg may be "$result.<path>" (and "$row.<column>"
-- for automations), e.g. geocode an address, then store the coordinates.
ALTER TABLE agentsql.automations     ADD COLUMN IF NOT EXISTS then_call jsonb;
ALTER TABLE agentsql.automation_jobs ADD COLUMN IF NOT EXISTS then_call jsonb;

-- Connectors: tools that reach an external API (http, mcp, function) marked for apps, so screens and
-- automations may call them. A person marks a tool; an agent with build_apps may define http connectors,
-- but only to hosts listed here, with only the secrets listed for that host.
ALTER TABLE agentsql.tools ADD COLUMN IF NOT EXISTS app boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS agentsql.connector_hosts (
  tenant_id  text NOT NULL DEFAULT agentsql.tenant(),
  host       text NOT NULL,                  -- e.g. api.stripe.com
  secret_env text[] NOT NULL DEFAULT '{}',   -- environment variables agent-defined connectors may send to it
  note       text,
  added_by   text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, host)
);

-- Changes to entity rows, recorded by their trigger as whoever made them and turned into automation
-- jobs by the executor. A schema of its own: anyone who can change an entity's rows must be able to
-- record the change (they can't read it back, and who made it is stamped by a trigger, not given).
CREATE SCHEMA IF NOT EXISTS agentsql_events;
CREATE TABLE IF NOT EXISTS agentsql_events.row_changes (
  change_id  bigserial PRIMARY KEY,
  tenant_id  text NOT NULL,
  entity     text NOT NULL,
  op         text NOT NULL,
  new_row    jsonb,
  old_row    jsonb,
  who        text,                 -- stamped: the viewer when the change was made by agentsql_app, else NULL
  depth      int NOT NULL DEFAULT 1,
  at         timestamptz NOT NULL DEFAULT clock_timestamp()
);
GRANT USAGE ON SCHEMA agentsql_events TO PUBLIC;
GRANT INSERT ON agentsql_events.row_changes TO PUBLIC;
GRANT USAGE ON SEQUENCE agentsql_events.row_changes_change_id_seq TO PUBLIC;
