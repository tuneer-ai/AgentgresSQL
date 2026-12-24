-- Reviewing finished runs for reuse. The agent decides by itself, with no one asking, whether what it
-- just did is worth keeping: in the run (it may call build_tool, write_skill or create_agent when it
-- sees the need) and, once the run has succeeded, in a review. The review shows the agent's model the
-- request, what the run did, earlier requests that look alike, and what the feed already has, and asks
-- for one decision: make nothing (most runs), a tool, a skill or an agent. What it makes goes through
-- the same checks and grants as in a run, and is posted to the feed as made after the run.
--
-- Runs are reviewed when they are top-level, live, succeeded, used at least one tool, made nothing
-- themselves and reused nothing from the feed (what they did is covered already), and their agent may
-- make something (build_tools, write_skills or create_agents) with review_for_reuse not turned off.
-- The review uses the model option review_model when set (a cheaper model), else the run's model.

CREATE OR REPLACE FUNCTION agentsql.queue_reuse_review() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE a agentsql.agents;
BEGIN
  IF NEW.parent_run_id IS NOT NULL OR NEW.sandbox_mode <> 'live' OR NEW.replay_of IS NOT NULL THEN RETURN NULL; END IF;
  SELECT * INTO a FROM agentsql.agents WHERE tenant_id = NEW.tenant_id AND name = NEW.agent_name AND version = NEW.agent_version;
  IF NOT (coalesce((a.options->>'build_tools')::boolean, false) OR coalesce((a.options->>'write_skills')::boolean, false)
          OR coalesce(a.options->>'create_agents' IN ('true', 'always'), false))
     OR NOT coalesce((a.options->>'review_for_reuse')::boolean, true) THEN
    RETURN NULL;
  END IF;
  -- nothing to learn from a run that used no tools; and one that made something has decided already
  IF NOT EXISTS (SELECT 1 FROM agentsql.steps s WHERE s.run_id = NEW.run_id AND s.kind IN ('tool', 'subagent') AND s.status = 'committed'
                   AND s.tool_name NOT IN ('update_plan', 'ask_user', 'search_tools', 'search_feed', 'final_answer', 'prove', 'propose_rule'))
     OR EXISTS (SELECT 1 FROM agentsql.steps s WHERE s.run_id = NEW.run_id AND s.status = 'committed'
                  AND s.tool_name IN ('build_tool', 'write_skill', 'create_agent', 'define_entity', 'define_action', 'define_surface', 'define_automation', 'define_connector', 'define_app'))
     -- it reused a tool, skill or agent from the feed
     OR EXISTS (SELECT 1 FROM agentsql.feed_uses u WHERE u.run_id = NEW.run_id) THEN
    RETURN NULL;
  END IF;
  INSERT INTO agentsql.reuse_reviews (run_id, tenant_id, agent_name) VALUES (NEW.run_id, NEW.tenant_id, NEW.agent_name)
  ON CONFLICT (run_id) DO NOTHING;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS runs_reuse_review ON agentsql.runs;
CREATE TRIGGER runs_reuse_review AFTER UPDATE OF status ON agentsql.runs FOR EACH ROW
  WHEN (NEW.status = 'succeeded' AND OLD.status IS DISTINCT FROM 'succeeded')
  EXECUTE FUNCTION agentsql.queue_reuse_review();

-- Earlier requests in the tenant that share most of this one's words (last 90 days, succeeded): what
-- tells the reviewer a kind of request comes up again.
CREATE OR REPLACE FUNCTION agentsql.similar_requests(p_tenant text, p_run uuid, p_goal text, k int DEFAULT 5) RETURNS jsonb LANGUAGE sql STABLE AS $$
  WITH words AS (
    SELECT DISTINCT w FROM regexp_split_to_table(lower(p_goal), '[^a-z0-9]+') w
    WHERE length(w) > 3 AND w NOT IN ('that', 'this', 'with', 'from', 'what', 'want', 'need', 'please', 'have', 'there', 'their', 'about', 'which', 'would', 'could', 'should', 'every', 'these', 'those', 'them', 'they', 'will', 'into', 'your', 'some')),
  n AS (SELECT count(*) AS total FROM words),
  recent AS (
    SELECT r.run_id, r.agent_name, r.created_at, lower(memory.goal_text(r.input)) AS goal FROM agentsql.runs r
    WHERE r.tenant_id = p_tenant AND r.run_id <> p_run AND r.parent_run_id IS NULL AND r.status = 'succeeded'
      AND r.created_at > now() - interval '90 days'
    ORDER BY r.created_at DESC LIMIT 500),
  scored AS (
    SELECT x.*, (SELECT count(*) FROM words WHERE strpos(x.goal, words.w) > 0)::float8 / greatest((SELECT total FROM n), 1) AS overlap
    FROM recent x)
  SELECT coalesce(jsonb_agg(jsonb_build_object('agent', s.agent_name, 'when', s.created_at::date, 'request', left(s.goal, 300),
                                               'overlap', round(s.overlap::numeric, 2)) ORDER BY s.overlap DESC, s.created_at DESC), '[]')
  FROM (SELECT * FROM scored WHERE overlap >= 0.5 AND (SELECT total FROM n) >= 2 ORDER BY overlap DESC, created_at DESC LIMIT k) s
$$;

-- Claim one review (executor-only), with what the reviewer needs to decide.
CREATE OR REPLACE FUNCTION agentsql.claim_reuse_review(p_worker text, lease_seconds int DEFAULT 120) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE j agentsql.reuse_reviews; r agentsql.runs; a agentsql.agents; m agentsql.models; trace jsonb; goal text; p memory.plans; allowed text[];
BEGIN
  PERFORM agentsql.require_unasserted('claim_reuse_review');   -- executor-only
  SELECT * INTO j FROM agentsql.reuse_reviews
   WHERE (status = 'pending' OR (status = 'running' AND lease_until < now())) AND attempts < 3
   ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE agentsql.reuse_reviews SET status = 'running', worker = p_worker, attempts = attempts + 1,
         lease_until = now() + make_interval(secs => lease_seconds) WHERE run_id = j.run_id;
  SELECT * INTO r FROM agentsql.runs WHERE run_id = j.run_id;
  SELECT * INTO a FROM agentsql.agents WHERE tenant_id = r.tenant_id AND name = r.agent_name AND version = r.agent_version;
  SELECT * INTO m FROM agentsql.models WHERE tenant_id = r.tenant_id AND name = r.model_name;
  SELECT * INTO p FROM memory.plans WHERE plan_id = r.plan_id;
  goal := memory.goal_text(r.input);
  allowed := ARRAY(SELECT x FROM unnest(ARRAY['tool', 'skill', 'agent']) x
                   WHERE coalesce(a.options->>CASE x WHEN 'tool' THEN 'build_tools' WHEN 'skill' THEN 'write_skills' ELSE 'create_agents' END IN ('true', 'always'), false));
  SELECT coalesce(jsonb_agg(jsonb_build_object('tool', s.tool_name, 'status', s.status,
           'args', CASE WHEN length(s.args::text) > 2500 THEN to_jsonb(left(s.args::text, 2500) || '…') ELSE s.args END,
           'result', CASE WHEN length(coalesce(s.result, s.error)::text) > 800 THEN to_jsonb(left(coalesce(s.result, s.error)::text, 800) || '…')
                          ELSE coalesce(s.result, s.error) END) ORDER BY s.seq), '[]')
    INTO trace
  FROM (SELECT * FROM agentsql.steps s WHERE s.run_id = r.run_id AND s.kind IN ('tool', 'subagent')
          AND s.tool_name NOT IN ('update_plan', 'final_answer') ORDER BY s.seq LIMIT 40) s;
  RETURN jsonb_build_object('run_id', r.run_id, 'tenant_id', r.tenant_id, 'model', to_jsonb(m),
    'agent', jsonb_build_object('name', a.name, 'version', a.version, 'instructions', a.instructions, 'tools', a.tools, 'skills', a.skills),
    'may_make', to_jsonb(allowed),
    'request', r.input, 'output', CASE WHEN length(r.output::text) > 2000 THEN to_jsonb(left(r.output::text, 2000) || '…') ELSE r.output END,
    'trace', trace,
    -- signs that this kind of request comes up again
    'plan_reused', CASE WHEN r.plan_source IN ('identical', 'closest', 'structural') THEN jsonb_build_object('source', r.plan_source, 'plan_uses', p.uses) END,
    'similar_requests', agentsql.similar_requests(r.tenant_id, r.run_id, goal),
    'feed', agentsql.feed_search(r.tenant_id, goal, NULL, NULL, NULL, 8));
END $$;

-- Apply the reviewer's decision (executor-only): {make: none|tool|skill|agent, reason, args}. What it asks
-- for is checked and made as in a run (make_built_tool, make_written_skill, make_created_agent), as the
-- run's agent's, and posted to the feed as made after the run; a decision that fails a check is recorded.
CREATE OR REPLACE FUNCTION agentsql.apply_reuse_review(p_run uuid, p_worker text, p_decision jsonb, p_cost numeric DEFAULT 0)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE j agentsql.reuse_reviews; r agentsql.runs; a agentsql.agents; what text := coalesce(p_decision->>'make', 'none'); res jsonb; msg text;
BEGIN
  PERFORM agentsql.require_unasserted('apply_reuse_review');   -- executor-only
  SELECT * INTO j FROM agentsql.reuse_reviews WHERE run_id = p_run FOR UPDATE;
  IF NOT FOUND OR j.status <> 'running' OR j.worker IS DISTINCT FROM p_worker THEN
    PERFORM agentsql.raise('AS500', 'reuse review not held by this worker');
  END IF;
  SELECT * INTO r FROM agentsql.runs WHERE run_id = p_run;
  SELECT * INTO a FROM agentsql.agents WHERE tenant_id = r.tenant_id AND name = r.agent_name AND version = r.agent_version;
  IF what NOT IN ('tool', 'skill', 'agent') THEN
    UPDATE agentsql.reuse_reviews SET status = 'nothing', decision = p_decision, cost_usd = cost_usd + p_cost, finished_at = clock_timestamp()
     WHERE run_id = p_run;
    RETURN jsonb_build_object('status', 'nothing');
  END IF;
  PERFORM set_config('agentsql.made_after_run', 'on', true);
  BEGIN
    res := CASE what WHEN 'tool' THEN agentsql.make_built_tool(r, a, coalesce(p_decision->'args', '{}'))
                     WHEN 'skill' THEN agentsql.make_written_skill(r, a, coalesce(p_decision->'args', '{}'))
                     ELSE agentsql.make_created_agent(r, a, coalesce(p_decision->'args', '{}')) END;
  EXCEPTION WHEN OTHERS THEN
    msg := regexp_replace(SQLERRM, '^[A-Z]+[0-9]+: ', '');
  END;
  PERFORM set_config('agentsql.made_after_run', '', true);
  UPDATE agentsql.reuse_reviews SET status = CASE WHEN msg IS NULL THEN 'made' ELSE 'nothing' END, decision = p_decision, made = res,
         error = msg, cost_usd = cost_usd + p_cost, finished_at = clock_timestamp()
   WHERE run_id = p_run;
  RETURN jsonb_build_object('status', CASE WHEN msg IS NULL THEN 'made' ELSE 'nothing' END, 'made', res, 'error', msg);
END $$;

-- A review that couldn't be done (the model failed): tried again up to three times.
CREATE OR REPLACE FUNCTION agentsql.fail_reuse_review(p_run uuid, p_worker text, p_error text, p_cost numeric DEFAULT 0) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM agentsql.require_unasserted('fail_reuse_review');   -- executor-only
  UPDATE agentsql.reuse_reviews SET status = CASE WHEN attempts >= 3 THEN 'failed' ELSE 'pending' END, error = left(p_error, 1000),
         cost_usd = cost_usd + p_cost, worker = NULL, lease_until = NULL,
         finished_at = CASE WHEN attempts >= 3 THEN clock_timestamp() END
   WHERE run_id = p_run AND worker = p_worker;
END $$;
