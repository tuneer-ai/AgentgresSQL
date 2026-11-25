-- Steps whose result didn't come from a real call: a mock, a saved mock, a recording replayed in stub
-- mode, a shadow write, or a subagent that didn't run live. Policies that look at earlier results
-- (step_exists, step_count) count them only for runs whose starter may ALTER the agent (someone
-- testing it), so made-up results can't satisfy a policy for anyone else.
ALTER TABLE agentsql.steps ADD COLUMN IF NOT EXISTS synthetic boolean NOT NULL DEFAULT false;
