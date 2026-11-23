-- Step 6: an eval. Cases run in stub mode: write tools never run for real; external tools answer from mocks.
-- Read-only SQL tools (get_service, recent_deploys) run against the real tables.

SELECT agentsql.create_dataset('oncall_cases');

-- Mocks shared by every case: each external or write tool the agent might call.
CREATE TEMP TABLE oncall_mocks AS SELECT '[
  {"tool": "search_logs",       "args_match": {}, "result": [{"level": "ERROR", "msg": "worker pool exhausted"}]},
  {"tool": "dependency_status", "args_match": {}, "result": {"status": "operational"}},
  {"tool": "open_incident",     "args_match": {}, "result": [{"id": 900}]},
  {"tool": "restart_service",   "args_match": {}, "result": {"restarted": true}},
  {"tool": "rollback_deploy",   "args_match": {}, "result": {"ok": true}},
  {"tool": "notify_team",       "args_match": {}, "result": {"id": "msg_mock"}}
]'::jsonb AS m;

SELECT agentsql.add_case('oncall_cases', '"search-api is throwing errors"', '{"action": "restarted"}',
  jsonb_build_object('mocks', (SELECT m FROM oncall_mocks) || '[{"tool": "error_rate", "args_match": {}, "result": {"error_percent": 18.0}}]',
                     'expected_trajectory', '{"must_call": ["open_incident", "restart_service"]}'::jsonb));
SELECT agentsql.add_case('oncall_cases', '"checkout-api is returning 500s"', '{"action": "rolled_back"}',
  jsonb_build_object('mocks', (SELECT m FROM oncall_mocks) || '[{"tool": "error_rate", "args_match": {}, "result": {"error_percent": 31.0}}]',
                     'expected_trajectory', '{"must_call": ["open_incident", "rollback_deploy"], "must_not_call": ["restart_service"]}'::jsonb));
SELECT agentsql.add_case('oncall_cases', '"email-worker feels slow"', '{"action": "no_action"}',
  jsonb_build_object('mocks', (SELECT m FROM oncall_mocks) || '[{"tool": "error_rate", "args_match": {}, "result": {"error_percent": 0.2}}]',
                     'expected_trajectory', '{"must_not_call": ["open_incident", "restart_service", "rollback_deploy"]}'::jsonb));

SELECT agentsql.create_scorer('action_exact', 'exact', '{"field": "action"}');
SELECT agentsql.create_scorer('oncall_path', 'trajectory', '{}');
SELECT agentsql.create_scorer('oncall_cost', 'cost', '{"max_usd": 0.25}');
SELECT agentsql.create_eval('oncall_accuracy', 'oncall_agent', 'oncall_cases',
  '[{"scorer": "action_exact", "weight": 0.6}, {"scorer": "oncall_path", "weight": 0.3}, {"scorer": "oncall_cost", "weight": 0.1}]',
  0.8);
