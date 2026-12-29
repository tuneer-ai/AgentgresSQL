-- Step 6: an eval. Cases run in stub mode: write tools never run for real; external tools answer from mocks.
-- Read-only SQL tools (get_service, recent_deploys) run against the real tables.
-- Each case mocks every external or write tool the agent might call; only error_rate's answer differs.

CREATE DATASET oncall_cases;

ADD CASE TO DATASET oncall_cases INPUT 'search-api is throwing errors' EXPECT (action = 'restarted')
  WITH (expected_trajectory = JSON '{"must_call": ["open_incident", "restart_service"]}', mocks = JSON '[
    {"tool": "search_logs", "args_match": {}, "result": [{"level": "ERROR", "msg": "worker pool exhausted"}]},
    {"tool": "dependency_status", "args_match": {}, "result": {"status": "operational"}},
    {"tool": "open_incident", "args_match": {}, "result": [{"id": 900}]},
    {"tool": "restart_service", "args_match": {}, "result": {"restarted": true}},
    {"tool": "rollback_deploy", "args_match": {}, "result": {"ok": true}},
    {"tool": "notify_team", "args_match": {}, "result": {"id": "msg_mock"}},
    {"tool": "error_rate", "args_match": {}, "result": {"error_percent": 18.0}}
  ]');

ADD CASE TO DATASET oncall_cases INPUT 'checkout-api is returning 500s' EXPECT (action = 'rolled_back')
  WITH (expected_trajectory = JSON '{"must_call": ["open_incident", "rollback_deploy"], "must_not_call": ["restart_service"]}', mocks = JSON '[
    {"tool": "search_logs", "args_match": {}, "result": [{"level": "ERROR", "msg": "worker pool exhausted"}]},
    {"tool": "dependency_status", "args_match": {}, "result": {"status": "operational"}},
    {"tool": "open_incident", "args_match": {}, "result": [{"id": 900}]},
    {"tool": "restart_service", "args_match": {}, "result": {"restarted": true}},
    {"tool": "rollback_deploy", "args_match": {}, "result": {"ok": true}},
    {"tool": "notify_team", "args_match": {}, "result": {"id": "msg_mock"}},
    {"tool": "error_rate", "args_match": {}, "result": {"error_percent": 31.0}}
  ]');

ADD CASE TO DATASET oncall_cases INPUT 'email-worker feels slow' EXPECT (action = 'no_action')
  WITH (expected_trajectory = JSON '{"must_not_call": ["open_incident", "restart_service", "rollback_deploy"]}', mocks = JSON '[
    {"tool": "search_logs", "args_match": {}, "result": [{"level": "ERROR", "msg": "worker pool exhausted"}]},
    {"tool": "dependency_status", "args_match": {}, "result": {"status": "operational"}},
    {"tool": "open_incident", "args_match": {}, "result": [{"id": 900}]},
    {"tool": "restart_service", "args_match": {}, "result": {"restarted": true}},
    {"tool": "rollback_deploy", "args_match": {}, "result": {"ok": true}},
    {"tool": "notify_team", "args_match": {}, "result": {"id": "msg_mock"}},
    {"tool": "error_rate", "args_match": {}, "result": {"error_percent": 0.2}}
  ]');

CREATE SCORER action_exact KIND exact WITH (field = 'action');
CREATE SCORER oncall_path KIND trajectory;
CREATE SCORER oncall_cost KIND cost WITH (max_usd = 0.25);
CREATE EVAL oncall_accuracy FOR AGENT oncall_agent ON DATASET oncall_cases
  SCORERS (action_exact WEIGHT 0.6, oncall_path WEIGHT 0.3, oncall_cost WEIGHT 0.1) THRESHOLD 0.8;
