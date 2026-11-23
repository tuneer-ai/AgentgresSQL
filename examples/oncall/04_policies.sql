-- Step 4: policies. They run inside Postgres, on every proposed action, before it happens.

-- Restarting a tier-1 service needs a person from SRE.
CREATE POLICY tier1_restart_approval ON TOOL restart_service BEFORE CALL
  CHECK ((SELECT tier FROM services WHERE name = :service) > 1 OR approval_granted())
  ELSE REQUIRE APPROVAL FROM sre WITHIN '2 hours'
  MESSAGE 'Restarting a tier-1 service needs SRE approval';

-- Nothing is restarted or rolled back without an incident on record.
CREATE POLICY incident_before_restart ON TOOL restart_service
  CHECK (step_exists('open_incident', format($$args->>'service' = %L$$, :service)))
  MESSAGE 'Open an incident for this service before restarting it';

-- One restart per run; if it didn't help, a person takes over.
CREATE POLICY one_restart ON TOOL restart_service
  CHECK (step_count('restart_service') = 0)
  MESSAGE 'Only one restart per run; escalate if it did not help';

-- Applies only to runs that loaded the rollback skill.
CREATE POLICY rollback_checked ON SKILL "rollback-procedure" BEFORE CALL OF rollback_deploy
  CHECK (step_exists('recent_deploys', 'true') AND step_exists('open_incident', 'true'))
  MESSAGE 'Check recent_deploys and open an incident before rolling back';

-- Messages go to team channels only.
CREATE POLICY team_channels_only ON TOOL notify_team
  CHECK (:channel LIKE '#team-%')
  MESSAGE 'Post only to team channels (#team-…)';

-- No secrets in any agent's answer.
CREATE POLICY no_secrets_out ON ALL AGENTS BEFORE OUTPUT
  CHECK (NOT contains_secret(:output::text));

-- Pin the intended behaviour. A future edit that breaks these is refused (AS212).
ADD TEST TO POLICY team_channels_only CONTEXT '{"args": {"channel": "#general", "message": "hi"}}' EXPECT FAIL;
ADD TEST TO POLICY team_channels_only CONTEXT '{"args": {"channel": "#team-payments", "message": "hi"}}' EXPECT PASS;
ADD TEST TO POLICY tier1_restart_approval CONTEXT '{"args": {"service": "auth-api"}}' EXPECT FAIL;
ADD TEST TO POLICY tier1_restart_approval CONTEXT '{"args": {"service": "search-api"}}' EXPECT PASS;
TEST POLICIES;
