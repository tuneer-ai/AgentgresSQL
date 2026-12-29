-- Corrections that reach what was built on a fact (docs/design/22-memory-corrections.md).

-- What an agent was shown, for each piece of work: a conversation, or a task outside one.
CREATE TABLE IF NOT EXISTS memory.fact_reads (
  work_id   uuid NOT NULL,
  fact_id   uuid NOT NULL,
  tenant_id text NOT NULL,
  run_id    uuid NOT NULL,
  step_id   uuid,
  at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (work_id, fact_id)
);
CREATE INDEX IF NOT EXISTS fact_reads_run ON memory.fact_reads (run_id);

-- A fact or a file that was worked out from a fact. The basis may be gone (forgotten): the row then says when.
CREATE TABLE IF NOT EXISTS memory.rests_on (
  kind      text NOT NULL CHECK (kind IN ('fact', 'file')),
  ref       text NOT NULL,                  -- a fact_id, or workspace:path
  fact_id   uuid NOT NULL,                  -- what it rests on
  tenant_id text NOT NULL,
  scope     text NOT NULL,
  declared  boolean NOT NULL,               -- the agent said so; otherwise the text repeats the fact
  run_id    uuid,
  gone_at   timestamptz,
  at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (kind, ref, fact_id)
);
CREATE INDEX IF NOT EXISTS rests_on_basis ON memory.rests_on (fact_id);
CREATE INDEX IF NOT EXISTS rests_on_scope ON memory.rests_on (tenant_id, scope);
