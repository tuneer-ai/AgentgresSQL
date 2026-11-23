-- A run whose model call failed for a passing reason (overloaded, rate limited, network) goes back to
-- runnable with a time before which no executor picks it up, instead of failing.
ALTER TABLE agentsql.runs ADD COLUMN not_before timestamptz;
ALTER TABLE agentsql.runs ADD COLUMN model_errors int NOT NULL DEFAULT 0;
