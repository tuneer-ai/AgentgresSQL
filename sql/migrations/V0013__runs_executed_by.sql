-- Which executor last ran a run (its lease is cleared when the run ends): with many executors sharing
-- one database, the server each run was done on.
ALTER TABLE agentsql.runs ADD COLUMN IF NOT EXISTS executed_by text;
