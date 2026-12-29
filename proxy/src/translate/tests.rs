use super::{translate, Translation};

fn tr(sql: &str) -> String {
    match translate(sql).unwrap() {
        Translation::Rewritten(s) => s,
        Translation::Unchanged => panic!("not translated: {sql}"),
    }
}
fn unchanged(sql: &str) {
    assert_eq!(translate(sql).unwrap(), Translation::Unchanged, "{sql}");
}

#[test]
fn ordinary_postgres_passes_through() {
    unchanged("SELECT 1");
    unchanged("BEGIN; INSERT INTO t VALUES (1); COMMIT;");
    unchanged("SHOW search_path");
    unchanged("CREATE POLICY p ON accounts FOR SELECT USING (owner = current_user)");
    unchanged("CREATE POLICY p ON tool USING (true)");
    unchanged("CREATE POLICY p ON agent.accounts USING (true)");
    unchanged("CREATE TABLE agent (id int)");
    unchanged("SELECT 'RUN AGENT x' AS s");
    unchanged("DO $$ BEGIN RAISE NOTICE 'run agent'; END $$");
    unchanged("SELECT * FROM run WHERE agent = 1");
}

#[test]
fn create_model() {
    assert_eq!(
        tr("CREATE MODEL claude PROVIDER anthropic WITH (name = 'claude-sonnet-5-5', max_tokens = 4096) SECRET 'env:ANTHROPIC_API_KEY'"),
        r#"SELECT agentsql.create_model('claude', 'anthropic', '{"max_tokens":4096,"name":"claude-sonnet-5-5"}'::jsonb, 'env:ANTHROPIC_API_KEY')"#
    );
}

#[test]
fn create_sql_tool_with_dollar_body() {
    let s = tr("CREATE TOOL get_order KIND sql
        PARAMS (order_id text DESCRIPTION 'Order ID like A-1042')
        DESCRIPTION 'Fetch an order'
        AS $$SELECT o.id, o.amount FROM orders o WHERE o.id = :order_id AND o.note <> 'it''s'$$");
    assert_eq!(
        s,
        r#"SELECT agentsql.create_tool('get_order', 'sql', '[{"description":"Order ID like A-1042","name":"order_id","type":"string"}]'::jsonb, 'Fetch an order', 'SELECT o.id, o.amount FROM orders o WHERE o.id = :order_id AND o.note <> ''it''''s''', NULL, '{}'::jsonb) AS version"#
    );
}

#[test]
fn create_mcp_agent_and_code_tools() {
    let s = tr("CREATE TOOL issue_refund KIND mcp PARAMS (order_id text, amount numeric) TARGET MCP payments.refund
                WITH (side_effect = write, idempotency = key, idempotency_arg = idempotency_key)");
    assert!(s.contains(r#"'{"idempotency_arg":"idempotency_key","server":"payments","tool":"refund"}'::jsonb"#), "{s}");
    assert!(s.contains(r#"'{"idempotency":"key","side_effect":"write"}'::jsonb"#), "{s}");
    let s = tr("CREATE TOOL fraud_check KIND agent PARAMS (order_id text) TARGET AGENT fraud_agent");
    assert!(s.contains(r#"'{"agent":"fraud_agent"}'::jsonb"#), "{s}");
    let s = tr("CREATE TOOL run_js KIND code PARAMS (code text, input jsonb OPTIONAL) WITH (timeout_ms = 500, memory_mb = 16)");
    assert!(s.contains(r#"{"name":"input","required":false,"type":"object"}"#), "{s}");
    assert!(s.contains(r#"'{"sandbox":{"memory_mb":16,"timeout_ms":500},"timeout_ms":500}'::jsonb"#), "{s}");
    let s = tr("CREATE TOOL weather KIND http PARAMS (city text, days integer[]) TARGET HTTP get 'https://api.example.com/w/{{city}}'");
    assert!(s.contains(r#"{"items":{"type":"integer"},"name":"days","type":"array"}"#), "{s}");
    assert!(s.contains(r#"'{"method":"GET","url":"https://api.example.com/w/{{city}}"}'::jsonb"#), "{s}");
}

#[test]
fn create_agent() {
    let s = tr("CREATE OR REPLACE AGENT Refund_Agent
        MODEL claude
        TOOLS (get_order, fraud_check, issue_refund)
        INSTRUCTIONS 'You handle refund requests.'
        OUTPUT (decision text CHECK IN ('approve', 'deny', 'escalate'), reason text, amount numeric OPTIONAL)
        WITH (memory_scope = 'refund_memory', max_steps = 10, budget_usd = 0.5, plan_first, self_check,
              checks = JSON '[{\"name\":\"positive\",\"sql\":\"(:output->>''amount'')::numeric >= 0\"}]')");
    assert!(s.starts_with("SELECT agentsql.create_agent('refund_agent', 'claude', 'You handle refund requests.', ARRAY['get_order', 'fraud_check', 'issue_refund']::text[], "), "{s}");
    assert!(s.contains(r#""decision":{"enum":["approve","deny","escalate"],"type":"string"}"#), "{s}");
    assert!(s.contains(r#""required":["decision","reason"]"#), "{s}");
    assert!(s.contains(r#""budget_usd":0.5"#) && s.contains(r#""plan_first":true"#) && s.contains(r#""max_steps":10"#), "{s}");
    assert!(s.contains(r#""checks":[{"name":"positive","sql":"(:output->>''amount'')::numeric >= 0"}]"#), "{s}");
}

#[test]
fn create_policy() {
    assert_eq!(
        tr("CREATE POLICY refund_cap ON TOOL issue_refund BEFORE CALL
              CHECK (:amount <= 500 OR approval_granted())
              ELSE REQUIRE APPROVAL FROM finance WITHIN '4 hours'
              MESSAGE 'Refunds over $500 need finance approval'"),
        r#"SELECT agentsql.create_policy('refund_cap', '{"kind":"tool","name":"issue_refund"}'::jsonb, 'before_tool', ':amount <= 500 OR approval_granted()', 'require_approval', '{"approval_ttl":"4 hours","approver_role":"finance","message":"Refunds over $500 need finance approval","phase_tool":"issue_refund"}'::jsonb) AS version"#
    );
    let s = tr("CREATE POLICY fraud_first ON TOOL issue_refund CHECK (step_exists('fraud_check', $$ (result->>'risk')::numeric < 0.3 $$))");
    assert!(s.contains(r#"'before_tool', 'step_exists(''fraud_check'', $$ (result->>''risk'')::numeric < 0.3 $$)', 'deny'"#), "{s}");
    let s = tr("CREATE POLICY no_pii ON ALL AGENTS BEFORE OUTPUT CHECK (NOT contains_pii(:output::text)) ELSE DENY");
    assert!(s.contains(r#"'{"kind":"all_agents"}'::jsonb, 'before_output', 'NOT contains_pii(:output::text)', 'deny', '{}'::jsonb"#), "{s}");
    let s = tr("CREATE POLICY office_hours ON AGENT refund_agent ON RUN START CHECK (extract(hour FROM now()) BETWEEN 8 AND 18) ELSE WARN PRIORITY 10");
    assert!(s.contains(r#"'on_run_start', 'extract(hour FROM now()) BETWEEN 8 AND 18', 'warn', '{"priority":10}'::jsonb"#), "{s}");
}

#[test]
fn run_and_decide() {
    assert_eq!(
        tr("RUN AGENT refund_agent WITH INPUT 'Order A-1042 arrived broken'"),
        r#"SELECT agentsql.run_agent('refund_agent', agentsql.to_input('Order A-1042 arrived broken'), '{}'::jsonb) AS run_id"#
    );
    assert_eq!(
        tr("RUN AGENT triage INPUT '{\"ticket\": 7}'::jsonb WITH (sandbox = stub, budget_usd = 1)"),
        r#"SELECT agentsql.run_agent('triage', agentsql.to_input('{"ticket": 7}'::jsonb), '{"budget_usd":1,"sandbox":"stub"}'::jsonb) AS run_id"#
    );
    assert_eq!(tr("RUN AGENT x $1"), r#"SELECT agentsql.run_agent('x', agentsql.to_input($1), '{}'::jsonb) AS run_id"#);
    assert_eq!(
        tr("APPROVE APPROVAL '6f1c0c3e-0000-4000-8000-000000000001' BECAUSE 'photos verified' BY 'lead@acme'"),
        "SELECT agentsql.decide_approval('6f1c0c3e-0000-4000-8000-000000000001'::uuid, 'approve', 'photos verified', 'lead@acme')"
    );
    let s = tr("DENY PLAN FOR RUN $1 BECAUSE 'use staging'");
    assert!(s.contains("run_id = $1::uuid AND policy_name = 'plan_approval'") && s.contains("'deny', 'use staging', NULL"), "{s}");
    assert_eq!(tr("CANCEL RUN $1"), "SELECT agentsql.cancel_run($1::uuid, true, NULL) AS cancelled");
    assert!(tr("REPLAY RUN 'x' WITH (agent_version = 3)").contains(r#"'{"agent_version":3}'::jsonb"#));
}

#[test]
fn show_attach_and_tests() {
    assert!(tr("SHOW RUNS LIMIT 5").ends_with("LIMIT 5"));
    assert!(tr("show approvals").contains("v_approvals_pending"));
    assert_eq!(tr("ATTACH SKILL refund_procedure TO AGENT refund_agent"), "SELECT agentsql.attach_skill('refund_agent', 'refund_procedure')");
    assert_eq!(tr("TEST POLICIES"), "SELECT agentsql.test_policies(NULL) AS result");
    assert_eq!(
        tr("ADD TEST TO POLICY refund_cap CONTEXT '{\"args\":{\"amount\":900}}' EXPECT FAIL"),
        r#"SELECT agentsql.create_policy_test('refund_cap', '{"args":{"amount":900}}'::jsonb, 'fail') AS test_id"#
    );
}

#[test]
fn mixed_scripts_keep_ordinary_statements_verbatim() {
    let s = tr("BEGIN;\nINSERT INTO orders VALUES ('A-1', 42);\nRUN AGENT a INPUT 'hi';\nCOMMIT;");
    assert_eq!(
        s,
        "BEGIN;\nINSERT INTO orders VALUES ('A-1', 42);\nSELECT agentsql.run_agent('a', agentsql.to_input('hi'), '{}'::jsonb) AS run_id;\nCOMMIT;"
    );
}

#[test]
fn errors_are_reported_with_position() {
    let e = translate("CREATE AGENT a TOOLS (x) INSTRUCTIONS 'y'").unwrap_err();
    assert!(e.contains("needs MODEL"), "{e}");
    let e = translate("CREATE POLICY p ON TOOL t BEFORE CALL CHECK (:amount < 5) ELSE EXPLODE").unwrap_err();
    assert!(e.contains("expected DENY, WARN or REQUIRE APPROVAL near \"EXPLODE\" (line 1"), "{e}");
    let e = translate("CREATE TOOL t KIND sql PARAMS (x money)").unwrap_err();
    assert!(e.contains("unknown type \"money\""), "{e}");
}

#[test]
fn literals_cannot_break_out() {
    let s = tr("RUN AGENT a INPUT 'x' WITH (tag = 'a''); DROP TABLE t; --')");
    assert!(s.contains(r#"'{"tag":"a''); DROP TABLE t; --"}'::jsonb"#), "{s}");
    let s = tr("CREATE MODEL m PROVIDER 'p'';--' ");
    assert!(s.contains("'p'';--'"), "{s}");
}

#[test]
fn function_tools() {
    let s = tr("CREATE TOOL score_claim KIND function PARAMS (claim_id text) DESCRIPTION 'Score a claim' TARGET LAMBDA 'arn:aws:lambda:us-east-1:123:function:score' WITH (timeout_ms = 30000)");
    assert!(s.contains(r#"'{"lambda":"arn:aws:lambda:us-east-1:123:function:score"}'::jsonb"#), "{s}");
    let s = tr("CREATE TOOL enrich KIND function PARAMS (email text) TARGET HTTP POST 'https://fn.example.com/enrich' WITH (signing_secret = 'env:ENRICH_KEY', side_effect = read)");
    assert!(s.contains(r#"'{"http":{"method":"POST","signing_secret":"env:ENRICH_KEY","url":"https://fn.example.com/enrich"}}'::jsonb"#), "{s}");
    assert!(s.contains(r#"'{"side_effect":"read"}'::jsonb"#), "{s}");
    let s = tr("CREATE TOOL dev_tool KIND function TARGET COMMAND 'python3 handler.py' WITH (cwd = '/tmp/tool')");
    assert!(s.contains(r#"'{"command":"python3 handler.py","cwd":"/tmp/tool"}'::jsonb"#), "{s}");
    let s = tr("CREATE TOOL stats KIND code PARAMS (xs numeric[]) AS $$import statistics\nstatistics.mean(args['xs'])$$ WITH (language = python, timeout_ms = 3000)");
    assert!(s.contains(r#""sandbox":{"language":"python","timeout_ms":3000}"#), "{s}");
}

// ---------------------------------------------------------------- access

#[test]
fn postgres_grants_pass_through() {
    unchanged("GRANT SELECT ON accounts TO bob");
    unchanged("GRANT SELECT ON TABLE agent TO bob");
    unchanged("GRANT SELECT ON tool TO bob");
    unchanged("GRANT USAGE ON SCHEMA agent TO bob");
    unchanged("GRANT SELECT ON agent.accounts TO bob");
    unchanged("GRANT SELECT ON ALL TABLES IN SCHEMA public TO bob");
    unchanged("GRANT EXECUTE ON FUNCTION f() TO bob");
    unchanged("GRANT CREATE ON SCHEMA s TO bob");
    unchanged("GRANT admin TO bob");
    unchanged("REVOKE SELECT ON accounts FROM bob");
    unchanged("CREATE GROUP support");
    unchanged("ALTER GROUP support ADD USER bob");
    unchanged("ALTER POLICY p ON accounts USING (true)");
    unchanged("ALTER TABLE agent OWNER TO bob");
    unchanged("SET search_path TO public");
    unchanged("SHOW search_path");
}

#[test]
fn grant_on_objects() {
    assert_eq!(
        tr("GRANT INVOKE ON AGENT refund_agent TO SERVICE support WITH TOOLS"),
        "SELECT agentsql.grant_privilege(ARRAY['INVOKE']::text[], 'agent', 'refund_agent', 'support', false, true) AS granted"
    );
    assert_eq!(
        tr("GRANT EXECUTE ON TOOL get_order TO agent_builders WITH GRANT OPTION"),
        "SELECT agentsql.grant_privilege(ARRAY['EXECUTE']::text[], 'tool', 'get_order', 'agent_builders', true, false) AS granted"
    );
    assert_eq!(
        tr("GRANT EXECUTE ON TOOL issue_refund TO AGENT refund_agent"),
        "SELECT agentsql.grant_privilege(ARRAY['EXECUTE']::text[], 'tool', 'issue_refund', 'agent:refund_agent', false, false) AS granted"
    );
    assert_eq!(
        tr("GRANT VIEW SUMMARY, VIEW TRACE ON AGENT refund_agent TO \"alice@acme.com\", USER auditors"),
        "SELECT agentsql.grant_privilege(ARRAY['VIEW SUMMARY', 'VIEW TRACE']::text[], 'agent', 'refund_agent', 'alice@acme.com', false, false) + agentsql.grant_privilege(ARRAY['VIEW SUMMARY', 'VIEW TRACE']::text[], 'agent', 'refund_agent', 'auditors', false, false) AS granted"
    );
    assert_eq!(
        tr("GRANT READ ON MEMORY SCOPE refund_memory TO PUBLIC"),
        "SELECT agentsql.grant_privilege(ARRAY['READ']::text[], 'memory_scope', 'refund_memory', 'PUBLIC', false, false) AS granted"
    );
    assert_eq!(
        tr("GRANT APPROVE ON POLICY refund_cap TO finance"),
        "SELECT agentsql.grant_privilege(ARRAY['APPROVE']::text[], 'policy', 'refund_cap', 'finance', false, false) AS granted"
    );
    assert_eq!(
        tr("GRANT RUN AS OWNER ON AGENT bot TO alice"),
        "SELECT agentsql.grant_privilege(ARRAY['RUN AS OWNER']::text[], 'agent', 'bot', 'alice', false, false) AS granted"
    );
    assert_eq!(
        tr("GRANT EXECUTE ON ALL TOOLS TO ops"),
        "SELECT agentsql.grant_privilege(ARRAY['EXECUTE']::text[], 'tool', '*', 'ops', false, false) AS granted"
    );
}

#[test]
fn grant_on_the_tenant() {
    assert_eq!(
        tr("GRANT CREATE AGENT, CREATE TOOL OF KIND mcp, http TO agent_builders"),
        "SELECT agentsql.grant_privilege(ARRAY['CREATE AGENT', 'CREATE TOOL:mcp', 'CREATE TOOL:http']::text[], 'tenant', '*', 'agent_builders', false, false) AS granted"
    );
    assert_eq!(
        tr("GRANT CREATE TOOL OF KIND sql, CREATE MEMORY SCOPE TO bob"),
        "SELECT agentsql.grant_privilege(ARRAY['CREATE TOOL:sql', 'CREATE MEMORY SCOPE']::text[], 'tenant', '*', 'bob', false, false) AS granted"
    );
    assert_eq!(
        tr("GRANT ADMIN ON TENANT TO carol"),
        "SELECT agentsql.grant_privilege(ARRAY['ADMIN']::text[], 'tenant', '*', 'carol', false, false) AS granted"
    );
}

#[test]
fn revoke() {
    assert_eq!(
        tr("REVOKE EXECUTE ON TOOL get_order FROM agent_builders CASCADE"),
        "SELECT agentsql.revoke_privilege(ARRAY['EXECUTE']::text[], 'tool', 'get_order', 'agent_builders', true, false) AS revoked"
    );
    assert_eq!(
        tr("REVOKE INVOKE ON AGENT refund_agent FROM support WITH TOOLS"),
        "SELECT agentsql.revoke_privilege(ARRAY['INVOKE']::text[], 'agent', 'refund_agent', 'support', false, true) AS revoked"
    );
    assert_eq!(
        tr("REVOKE CREATE AGENT FROM bob RESTRICT"),
        "SELECT agentsql.revoke_privilege(ARRAY['CREATE AGENT']::text[], 'tenant', '*', 'bob', false, false) AS revoked"
    );
}

#[test]
fn principals_and_owners() {
    assert_eq!(tr("CREATE PRINCIPAL \"alice@acme.com\""), "SELECT agentsql.create_principal('alice@acme.com', 'user', NULL)");
    assert_eq!(
        tr("CREATE PRINCIPAL support_portal KIND service FOR ROLE portal_svc"),
        "SELECT agentsql.create_principal('support_portal', 'service', 'portal_svc')"
    );
    assert_eq!(tr("ALTER AGENT refund_agent OWNER TO payments"), "SELECT agentsql.alter_owner('agent', 'refund_agent', 'payments')");
    assert_eq!(tr("ALTER POLICY refund_cap OWNER TO bob"), "SELECT agentsql.alter_owner('policy', 'refund_cap', 'bob')");
    assert_eq!(tr("ALTER MEMORY SCOPE m OWNER TO bob"), "SELECT agentsql.alter_owner('memory_scope', 'm', 'bob')");
    assert_eq!(tr("ALTER AGENT support_bot RUN AS OWNER"), "SELECT agentsql.set_run_as('support_bot', 'owner')");
    assert_eq!(tr("ALTER AGENT super_agent SET BUDGET 5"), "SELECT agentsql.set_agent_budget('super_agent', 5) AS version");
    assert_eq!(tr("alter agent super_agent set budget 2.5"), "SELECT agentsql.set_agent_budget('super_agent', 2.5) AS version");
    assert_eq!(tr("ALTER AGENT super_agent SET BUDGET NONE"), "SELECT agentsql.set_agent_budget('super_agent', NULL) AS version");
    assert!(translate("ALTER AGENT super_agent SET BUDGET lots").unwrap_err().contains("an amount in US dollars, or NONE"));
    assert_eq!(tr("ALTER AGENT support_bot RUN AS CALLER"), "SELECT agentsql.set_run_as('support_bot', 'caller')");
    // groups belong to agentsql-managed: these stay Postgres statements
    unchanged("ALTER GROUP support ADD MEMBER bob");
    unchanged("GRANT IMPERSONATE ON GROUP customers TO portal");
    assert!(translate("CREATE PRINCIPAL support KIND group").unwrap_err().contains("user or a service"));
}

#[test]
fn show_grants_and_mode() {
    assert_eq!(tr("SHOW GRANTS FOR \"alice@acme.com\""), "SELECT * FROM agentsql.show_grants_for('alice@acme.com')");
    assert_eq!(tr("SHOW GRANTS ON TOOL issue_refund"), "SELECT * FROM agentsql.show_grants_on('tool', 'issue_refund')");
    assert_eq!(tr("SHOW GRANTS"), "SELECT * FROM agentsql.show_grants_for(agentsql.principal())");
    assert_eq!(tr("SET SECURITY MODE enforced"), "SELECT agentsql.set_security_mode('enforced') AS result");
    assert_eq!(tr("SHOW SECURITY MODE"), "SELECT agentsql.security_mode() AS security_mode");
    assert_eq!(tr("SHOW CURRENT PRINCIPAL"), "SELECT agentsql.principal() AS principal");
}

#[test]
fn access_errors() {
    assert!(translate("GRANT FLY ON AGENT x TO bob").unwrap_err().contains("unknown privilege FLY"));
    assert!(translate("GRANT INVOKE ON TOOL x TO bob WITH TOOLS").unwrap_err().contains("WITH TOOLS applies to an agent"));
    assert!(translate("SET SECURITY MODE strict").unwrap_err().contains("open or enforced"));
}

#[test]
fn create_if_not_exists_memory_scope_and_skill() {
    assert_eq!(
        tr("CREATE MODEL IF NOT EXISTS claude PROVIDER bedrock WITH (region = 'us-east-2')"),
        "SELECT agentsql.create_model('claude', 'bedrock', '{\"region\":\"us-east-2\"}'::jsonb, NULL) WHERE NOT EXISTS (SELECT 1 FROM agentsql.models WHERE tenant_id = agentsql.tenant() AND name = 'claude')"
    );
    assert_eq!(tr("CREATE MEMORY SCOPE support_memory"), "SELECT memory.create_scope('support_memory', '{}'::jsonb)");
    assert_eq!(
        tr("CREATE MEMORY SCOPE IF NOT EXISTS support_memory WITH (min_success = 0.7, extractor_model = haiku)"),
        "SELECT memory.create_scope('support_memory', '{\"extractor_model\":\"haiku\",\"min_success\":0.7}'::jsonb) WHERE NOT EXISTS (SELECT 1 FROM memory.scopes WHERE tenant_id = agentsql.tenant() AND name = 'support_memory')"
    );
    assert_eq!(
        tr("CREATE SKILL \"data-analysis\" DESCRIPTION 'Analyse a CSV' TOOLS (run_python)\n  FILE 'scripts/profile.py' AS $$print('hi')$$\n  FILE 'notes.md' AS 'It''s fine'\n  FRONTMATTER JSON '{\"license\": \"MIT\"}' WITH (status = 'draft')\n  AS $$# Steps\n1. Profile$$"),
        "SELECT agentsql.create_skill('data-analysis', 'Analyse a CSV', '# Steps\n1. Profile', jsonb_build_object('tools', '[\"run_python\"]'::jsonb, 'files', jsonb_build_object('scripts/profile.py', 'print(''hi'')', 'notes.md', 'It''s fine'), 'frontmatter', '{\"license\":\"MIT\"}'::jsonb) || '{\"status\":\"draft\"}'::jsonb) AS version"
    );
    // the smallest skill; a missing part says what is missing
    assert_eq!(tr("CREATE SKILL tidy DESCRIPTION 'Tidy up' AS 'Do it.'"),
        "SELECT agentsql.create_skill('tidy', 'Tidy up', 'Do it.', jsonb_build_object('tools', '[]'::jsonb, 'files', '{}'::jsonb, 'frontmatter', '{}'::jsonb) || '{}'::jsonb) AS version");
    assert!(translate("CREATE SKILL tidy AS 'x'").unwrap_err().contains("needs DESCRIPTION"));
    assert!(translate("CREATE SKILL tidy DESCRIPTION 'x'").unwrap_err().contains("needs AS"));
    // Postgres has no CREATE SKILL or CREATE MEMORY; these stay ours, and Postgres's own CREATE still passes
    unchanged("CREATE TABLE memory (id int)");
    unchanged("CREATE INDEX skill_idx ON skills (name)");
}

#[test]
fn code_tool_keeps_its_own_sandbox_timeout() {
    let sql = tr("CREATE TOOL run_python KIND code PARAMS (code text) AS 'x' WITH (language = python, timeout_ms = 30000, sandbox = JSON '{\"timeout_ms\": 20000}')");
    assert!(sql.contains("\"sandbox\":{\"language\":\"python\",\"timeout_ms\":20000}"), "{sql}");
    assert!(sql.contains("\"timeout_ms\":30000"), "{sql}");
    // one timeout: it is the sandbox's too
    let one = tr("CREATE TOOL t KIND code PARAMS (x text) AS 'x' WITH (timeout_ms = 5000)");
    assert!(one.contains("\"sandbox\":{\"timeout_ms\":5000}"), "{one}");
}

// ---------------------------------------------------------------- AgentSQL Apps: entities and actions

#[test]
fn create_entity() {
    assert_eq!(
        tr("CREATE ENTITY ticket (
              title text NOT NULL DESCRIPTION 'Short summary',
              priority text DEFAULT 'p2' CHECK IN ('p0', 'p1', 'p2'),
              amount numeric(10,2),
              tags text[],
              owner text NOT NULL DEFAULT agentsql_app.viewer(),
              opened_at timestamptz DEFAULT now()
            )
            DESCRIPTION 'A customer support issue'
            IN SCHEMA support
            WITH POLICY (READ USING (owner = agentsql_app.viewer() OR agentsql_app.in_group('leads')), WRITE USING (owner = agentsql_app.viewer()))"),
        r#"SELECT agentsql.create_entity('ticket', '[{"description":"Short summary","name":"title","not_null":true,"type":"text"},{"check_in":["p0","p1","p2"],"default":"p2","name":"priority","type":"text"},{"name":"amount","type":"numeric(10,2)"},{"name":"tags","type":"text[]"},{"default":"agentsql_app.viewer()","name":"owner","not_null":true,"type":"text"},{"default":"now()","name":"opened_at","type":"timestamptz"}]'::jsonb, 'A customer support issue', 'support', 'owner = agentsql_app.viewer() OR agentsql_app.in_group(''leads'')', 'owner = agentsql_app.viewer()', '{}'::jsonb) AS version"#
    );
}

#[test]
fn create_entity_defaults_and_errors() {
    assert_eq!(
        tr("CREATE ENTITY note (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), body text, done boolean DEFAULT false, score double precision) WITH POLICY (READ USING (true)) WITH (table = notes)"),
        r#"SELECT agentsql.create_entity('note', '[{"default":"gen_random_uuid()","name":"id","primary_key":true,"type":"uuid"},{"name":"body","type":"text"},{"default":false,"name":"done","type":"boolean"},{"name":"score","type":"double precision"}]'::jsonb, 'note', 'apps', 'true', NULL, '{"table":"notes"}'::jsonb) AS version"#
    );
    assert!(translate("CREATE ENTITY note (body text)").unwrap_err().contains("needs WITH POLICY (READ USING"));
    assert!(translate("CREATE ENTITY note (body text) WITH POLICY (DELETE USING (true))").unwrap_err().contains("READ USING (…) or WRITE USING (…)"));
}

#[test]
fn create_action_operations() {
    assert_eq!(
        tr("CREATE ACTION escalate ON ticket PARAMS (id uuid, reason text OPTIONAL) DESCRIPTION 'Raise to P0'
            UPDATE SET (priority = 'p0', status = 'escalated', note = :reason)"),
        r#"SELECT agentsql.create_action('escalate', 'ticket', 'entity', '[{"name":"id","type":"string"},{"name":"reason","required":false,"type":"string"}]'::jsonb, 'Raise to P0', NULL, '{"op":"update","set":{"note":":reason","priority":"p0","status":"escalated"}}'::jsonb, NULL, NULL, NULL, '{}'::jsonb) AS version"#
    );
    assert_eq!(
        tr("CREATE ACTION my_tickets ON ticket PARAMS (status text OPTIONAL) LIST WHERE (status = :status) ORDER BY opened_at DESC LIMIT 50"),
        r#"SELECT agentsql.create_action('my_tickets', 'ticket', 'entity', '[{"name":"status","required":false,"type":"string"}]'::jsonb, 'my_tickets', NULL, '{"descending":true,"filter":{"status":":status"},"limit":50,"op":"list","order_by":"opened_at"}'::jsonb, NULL, NULL, NULL, '{}'::jsonb) AS version"#
    );
    assert_eq!(
        tr("CREATE ACTION purge ON ticket PARAMS (id uuid) DELETE APPROVAL FROM support_leads WITHIN '4 hours' WHEN (true)"),
        r#"SELECT agentsql.create_action('purge', 'ticket', 'entity', '[{"name":"id","type":"string"}]'::jsonb, 'purge', NULL, '{"op":"delete"}'::jsonb, NULL, NULL, '{"from":"support_leads","when":"true","within":"4 hours"}'::jsonb, '{}'::jsonb) AS version"#
    );
}

#[test]
fn create_action_with_sql() {
    assert_eq!(
        tr("CREATE ACTION reopen ON ticket PARAMS (id uuid)
            REQUIRES (:id IS NOT NULL)
            AS $$UPDATE support.ticket SET status = 'open' WHERE id = :id RETURNING id, status$$
            ENSURES ((:result->0->>'status') = 'open')
            WITH (side_effect = write)"),
        r#"SELECT agentsql.create_action('reopen', 'ticket', 'sql', '[{"name":"id","type":"string"}]'::jsonb, 'reopen', 'UPDATE support.ticket SET status = ''open'' WHERE id = :id RETURNING id, status', NULL, ':id IS NOT NULL', '(:result->0->>''status'') = ''open''', NULL, '{"side_effect":"write"}'::jsonb) AS version"#
    );
    assert!(translate("CREATE ACTION a ON t AS 'SELECT 1' DELETE").unwrap_err().contains("either AS"));
    assert!(translate("CREATE ACTION a ON t").unwrap_err().contains("needs AS"));
}

#[test]
fn grants_on_entities() {
    assert_eq!(tr("GRANT CREATE ENTITY TO bob"), "SELECT agentsql.grant_privilege(ARRAY['CREATE ENTITY']::text[], 'tenant', '*', 'bob', false, false) AS granted");
    assert_eq!(tr("GRANT READ, WRITE ON ENTITY ticket TO alice"), "SELECT agentsql.grant_privilege(ARRAY['READ', 'WRITE']::text[], 'entity', 'ticket', 'alice', false, false) AS granted");
}

#[test]
fn surfaces() {
    assert_eq!(
        tr(r#"CREATE SURFACE triage_queue DESCRIPTION 'Open tickets' AS $${"title": "Triage", "data": {"t": {"action": "list_tickets"}}, "root": {"type": "table", "rows": "t", "columns": [{"field": "title"}]}}$$ WITH (draft)"#),
        r#"SELECT agentsql.create_surface('triage_queue', '{"data":{"t":{"action":"list_tickets"}},"root":{"columns":[{"field":"title"}],"rows":"t","type":"table"},"title":"Triage"}'::jsonb, 'Open tickets', '{"draft":true}'::jsonb) AS surface"#
    );
    assert_eq!(tr("PIN SURFACE triage_queue"), "SELECT agentsql.pin_surface('triage_queue', NULL) AS version");
    assert_eq!(tr("PIN SURFACE triage_queue VERSION 2"), "SELECT agentsql.pin_surface('triage_queue', 2) AS version");
    assert_eq!(tr("UNPIN SURFACE triage_queue"), "SELECT agentsql.unpin_surface('triage_queue')");
    assert_eq!(tr("ACCEPT SURFACE triage_queue VERSION 3"), "SELECT agentsql.accept_surface('triage_queue', 3)");
    assert!(translate("ACCEPT SURFACE triage_queue").unwrap_err().contains("needs VERSION"));
    assert!(translate("CREATE SURFACE s AS 'not json'").unwrap_err().contains("not valid JSON"));
    assert_eq!(tr("GRANT VIEW ON SURFACE triage_queue TO alice"), "SELECT agentsql.grant_privilege(ARRAY['VIEW']::text[], 'surface', 'triage_queue', 'alice', false, false) AS granted");
}

#[test]
fn apps() {
    assert_eq!(tr("SHOW APPS"), "SELECT * FROM agentsql.show_apps()");
    assert_eq!(tr("show app deal_desk"), "SELECT * FROM agentsql.show_app('deal_desk')");
    assert_eq!(tr("PIN APP deal_desk"), "SELECT agentsql.pin_app('deal_desk', NULL) AS version");
    assert_eq!(tr("PIN APP deal_desk VERSION 2"), "SELECT agentsql.pin_app('deal_desk', 2) AS version");
    assert_eq!(tr("UNPIN APP deal_desk"), "SELECT agentsql.unpin_app('deal_desk')");
    assert_eq!(tr("ACCEPT APP deal_desk VERSION 4"), "SELECT agentsql.accept_app('deal_desk', 4)");
    assert!(translate("ACCEPT APP deal_desk").unwrap_err().contains("ACCEPT APP needs VERSION"));
    assert_eq!(tr("GRANT VIEW ON APP deal_desk TO alice"), "SELECT agentsql.grant_privilege(ARRAY['VIEW']::text[], 'app', 'deal_desk', 'alice', false, false) AS granted");
    assert_eq!(tr("GRANT CREATE APP TO bob"), "SELECT agentsql.grant_privilege(ARRAY['CREATE APP']::text[], 'tenant', '*', 'bob', false, false) AS granted");
    assert_eq!(tr("DROP APP deal_desk"), "SELECT agentsql.drop_app('deal_desk', false) AS dropped");
    assert_eq!(tr("drop app if exists deal_desk"), "SELECT agentsql.drop_app('deal_desk', true) AS dropped");
    assert_eq!(translate("DROP TABLE app").unwrap(), Translation::Unchanged);
}

#[test]
fn connections() {
    assert_eq!(tr("SHOW CONNECTIONS"), "SELECT * FROM agentsql.show_connections()");
    assert_eq!(tr("show connection Notion"), "SELECT * FROM agentsql.show_connection('notion')");
    assert_eq!(tr("CREATE CONNECTION notion FROM CATALOG"), "SELECT * FROM agentsql.create_connection('notion', 'notion', NULL, '{}'::jsonb)");
    assert_eq!(tr("CREATE CONNECTION gh FROM CATALOG github WITH (token = 'env:GITHUB_TOKEN')"),
               r#"SELECT * FROM agentsql.create_connection('gh', 'github', NULL, '{"token":"env:GITHUB_TOKEN"}'::jsonb)"#);
    assert_eq!(tr("CREATE CONNECTION wiki URL 'https://mcp.example.com/mcp' WITH (auth = oauth, title = 'Wiki')"),
               r#"SELECT * FROM agentsql.create_connection('wiki', NULL, 'https://mcp.example.com/mcp', '{"auth":"oauth","title":"Wiki"}'::jsonb)"#);
    assert_eq!(tr("ALTER CONNECTION github SHARE WITH (super_agent, app_builder)"),
               "SELECT agentsql.share_connection('github', ARRAY['super_agent', 'app_builder']::text[]) AS shared_with");
    assert_eq!(tr("ALTER CONNECTION github SHARE WITH ALL AGENTS"), "SELECT agentsql.share_connection('github', NULL) AS shared_with");
    assert_eq!(tr("REFRESH CONNECTION notion"), "SELECT * FROM agentsql.refresh_connection('notion')");
    assert_eq!(tr("DROP CONNECTION github"), "SELECT agentsql.drop_connection('github', false) AS dropped");
    assert_eq!(tr("DROP CONNECTION IF EXISTS github"), "SELECT agentsql.drop_connection('github', true) AS dropped");
    // Postgres statements that share the first word are left alone
    for sql in ["DROP TABLE connection", "ALTER TABLE connection ADD COLUMN x int", "REFRESH MATERIALIZED VIEW v", "SHOW search_path"] {
        assert_eq!(translate(sql).unwrap(), Translation::Unchanged, "{sql}");
    }
    assert!(translate("CREATE CONNECTION x").unwrap_err().contains("FROM CATALOG or URL"));
    assert!(translate("ALTER CONNECTION x SHARE WITH ()").unwrap_err().contains("at least one agent"));
    assert!(translate("CREATE CONNECTION x URL $1").unwrap_err().contains("must be a literal"));
}

// ---------------------------------------------------------------- the rest of Agentgres (translate/more.rs)

#[test]
fn facts_and_the_context_graph() {
    assert_eq!(
        tr("REMEMBER 'Billing Service' owner = 'Platform team' IN super_memory"),
        r#"SELECT memory.upsert_fact('super_memory', 'Billing Service', 'owner', '"Platform team"'::jsonb) AS fact_id"#
    );
    assert_eq!(
        tr("REMEMBER 'Billing Service' 'on call' = 'Arjun' IN super_memory FOR GROUP platform"),
        r#"SELECT memory.upsert_fact('super_memory', 'Billing Service', 'on call', '"Arjun"'::jsonb, p_owner => 'platform') AS fact_id"#
    );
    assert!(tr("REMEMBER 'Project Falcon' deadline = 'March' IN super_memory FOR ME").ends_with("p_owner => agentsql.principal()) AS fact_id"));
    assert!(tr("REMEMBER 'order A-1' amount = 42 IN m").contains("'42'::jsonb"));
    assert_eq!(tr("SHARE FACT 'f1' WITH GROUP platform"), "SELECT memory.share_fact('f1'::uuid, NULL, 'platform') AS fact_id");
    assert_eq!(tr("SHARE FACT 'f1' WITH EVERYONE"), "SELECT memory.share_fact('f1'::uuid, NULL, NULL) AS fact_id");
    assert_eq!(tr("FORGET RUN 'r1'"), "SELECT memory.forget_run('r1'::uuid) AS forgotten");
    assert_eq!(tr("ALIAS ENTITY 'Ledger' AS 'Ledger DB'"), "SELECT memory.alias_entity('Ledger', 'Ledger DB') AS result");
    assert_eq!(tr("UNALIAS ENTITY 'Ledger' FROM 'Ledger DB'"), "SELECT memory.unalias_entity('Ledger', 'Ledger DB') AS result");
    assert_eq!(
        tr("SHOW FACTS ABOUT 'order_id=A-1042' get_order.status IN refund_memory AS OF '2026-11-24'").replace("get_order", "x"),
        tr("SHOW FACTS ABOUT 'order_id=A-1042' 'x.status' IN refund_memory AS OF '2026-11-24'").replace("get_order", "x")
    );
    assert_eq!(
        tr("SHOW FACTS ABOUT 'Billing Service' IN super_memory"),
        "SELECT subject, predicate, object, confidence, source, valid_from, valid_to, trust, fact_id FROM memory.query_facts('super_memory', 'Billing Service', NULL, NULL)"
    );
    assert_eq!(
        tr("SHOW CONTEXT FOR 'who should I ask about a billing outage?'"),
        "SELECT line, entity, hops FROM memory.context('who should I ask about a billing outage?', p_scope => NULL)"
    );
    assert_eq!(
        tr("SHOW NEIGHBORS OF ENTITY 'Billing Service' DEPTH 1 VIA (owner) AS OF '2026-11-24'"),
        "SELECT depth, rel, kind, name, confidence, valid_from FROM memory.neighbors(memory.graph_node('entity', 'Billing Service'), 1, ARRAY['owner']::text[], 'both', '2026-11-24'::timestamptz)"
    );
    assert_eq!(
        tr("SHOW LINEAGE OF FILE 't1:reports/q3.md'"),
        "SELECT depth, rel, kind, name, valid_from FROM memory.lineage(memory.graph_node('file', 't1:reports/q3.md'))"
    );
    assert_eq!(
        tr("SHOW WHY STEP 's1'"),
        "SELECT decision, decided_by, informed_by, detail, proof, made_at FROM memory.why(memory.graph_node('step', 's1'))"
    );
    assert!(translate("SHOW NEIGHBORS OF 'x'").unwrap_err().contains("ENTITY, STEP"));
}

#[test]
fn memory_plans_and_feedback() {
    assert_eq!(tr("SHOW MEMORY STATS FOR support_memory"), "SELECT memory.stats('support_memory') AS stats");
    assert_eq!(tr("SHOW MEMORY STATS FOR support_memory BY BATCH 10"), "SELECT * FROM memory.stats_series('support_memory', 10)");
    assert_eq!(
        tr("SHOW PLAN FOR 'Order Z-9 arrived broken' IN support_memory"),
        "SELECT match_kind, similarity, score, uses, gherkin FROM memory.match_plan('Order Z-9 arrived broken', 'support_memory', 'auto')"
    );
    assert_eq!(
        tr("SHOW PROCEDURES FOR TOOL issue_refund LIKE 'Order B-9 arrived broken' IN refund_memory"),
        "SELECT * FROM memory.match_procedure('issue_refund', 'Order B-9 arrived broken', 'refund_memory')"
    );
    assert_eq!(tr("RATE RUN 'r1' FAILURE BECAUSE 'refund reversed'"), "SELECT agentsql.record_outcome('r1'::uuid, false, NULL, 'refund reversed')");
    assert_eq!(tr("RETIRE PLAN 'p1'"), "SELECT memory.retire_plan('p1'::uuid)");
    assert_eq!(tr("REWORD PLANS IN refund_memory"), "SELECT memory.queue_extraction('refund_memory') AS queued");
    assert_eq!(tr("PROMOTE PLAN 'p1'"), "SELECT memory.promote_plan('p1'::uuid)");
    assert_eq!(tr("RATE RUN 'r1' SUCCESS SCORE 0.9"), "SELECT agentsql.record_outcome('r1'::uuid, true, 0.9, NULL)");
}

#[test]
fn evals_and_versions() {
    assert_eq!(tr("CREATE DATASET refund_cases"), "SELECT agentsql.create_dataset('refund_cases', NULL)");
    assert_eq!(
        tr(r#"ADD CASE TO DATASET refund_cases INPUT 'Order A-1042 arrived broken' EXPECT (decision = 'refunded')
              WITH (mocks = JSON '[{"tool": "issue_refund", "args_match": {}, "result": {"ok": true}}]',
                    expected_trajectory = JSON '{"must_call": ["issue_refund"]}')"#),
        r#"SELECT agentsql.add_case('refund_cases', '"Order A-1042 arrived broken"'::jsonb, '{"decision":"refunded"}'::jsonb, '{"expected_trajectory":{"must_call":["issue_refund"]},"mocks":[{"args_match":{},"result":{"ok":true},"tool":"issue_refund"}]}'::jsonb) AS case_id"#
    );
    assert_eq!(
        tr("ADD CASES TO DATASET refund_cases FROM RUNS WHERE agent_name = 'support' AND status = 'succeeded'"),
        "SELECT agentsql.dataset_from_runs('refund_cases', 'agent_name = ''support'' AND status = ''succeeded''') AS added"
    );
    assert_eq!(
        tr("CREATE SCORER decision_exact KIND exact WITH (field = 'decision')"),
        r#"SELECT agentsql.create_scorer('decision_exact', 'exact', '{"field":"decision"}'::jsonb)"#
    );
    assert_eq!(
        tr("CREATE EVAL refund_accuracy FOR AGENT support ON DATASET refund_cases
              SCORERS (decision_exact WEIGHT 0.6, right_path WEIGHT 0.3, cheap_enough WEIGHT 0.1) THRESHOLD 0.8"),
        r#"SELECT agentsql.create_eval('refund_accuracy', 'support', 'refund_cases', '[{"scorer":"decision_exact","weight":0.6},{"scorer":"right_path","weight":0.3},{"scorer":"cheap_enough","weight":0.1}]'::jsonb, 0.8, 'weighted_mean', '{"memory":"off","repeats":1,"sandbox":"stub"}'::jsonb)"#
    );
    assert!(tr("CREATE EVAL e FOR AGENT a ON DATASET d SCORERS (s) WITH (repeats = 3, aggregate = min)").contains(r#"0.9, 'min', '{"memory":"off","repeats":3,"sandbox":"stub"}'::jsonb"#));
    assert_eq!(tr("ACTIVATE AGENT support VERSION 5"), "SELECT agentsql.activate_agent_version('support', 5)");
}

#[test]
fn budgets_automations_and_mocks() {
    assert_eq!(
        tr("CREATE BUDGET research_daily FOR AGENT researcher LIMIT 25 PER DAY"),
        "SELECT agentsql.create_budget('research_daily', 'agent', 'researcher', 25, 'day', 'deny')"
    );
    assert_eq!(
        tr("CREATE BUDGET tenant_monthly FOR TENANT LIMIT 500 PER MONTH ON EXCEED WARN"),
        "SELECT agentsql.create_budget('tenant_monthly', 'tenant', agentsql.tenant(), 500, 'month', 'warn')"
    );
    assert_eq!(
        tr("CREATE AUTOMATION dispatch ON ride INSERT MATCHING (status = 'requested')
              DO claim_nearest_driver (lat = '$row.pickup_lat', ride_id = '$row.id')
              THEN assign_ride (id = '$row.id', driver = '$result.owner')
              DESCRIPTION 'Send each request to the nearest available driver'"),
        r#"SELECT agentsql.create_automation('dispatch', 'ride', 'insert', '{"status":"requested"}'::jsonb, 0, 'claim_nearest_driver', '{"lat":"$row.pickup_lat","ride_id":"$row.id"}'::jsonb, 'Send each request to the nearest available driver', '{"action":"assign_ride","args":{"driver":"$result.owner","id":"$row.id"}}'::jsonb) AS version"#
    );
    assert!(tr("CREATE AUTOMATION expire ON ride INSERT MATCHING (status = 'requested') AFTER 10 MINUTES DO expire_ride (id = '$row.id')")
        .contains(r#"'{"status":"requested"}'::jsonb, 600, 'expire_ride'"#));
    assert_eq!(tr("DISABLE AUTOMATION dispatch"), "SELECT agentsql.set_automation_enabled('dispatch', false)");
    assert_eq!(
        tr(r#"CREATE MOCK FOR TOOL fraud_check MATCHING (order_id = 'A-1') RETURNS JSON '{"risk": 0.05}'"#),
        r#"SELECT agentsql.create_mock('fraud_check', '{"order_id":"A-1"}'::jsonb, '{"risk":0.05}'::jsonb, NULL, 100) AS mock_id"#
    );
    assert!(tr("CREATE MOCK FOR TOOL issue_refund FAILS WITH 'gateway timeout' PRIORITY 10").contains("NULL, '\"gateway timeout\"'::jsonb, 10)"));
    assert_eq!(tr("SHOW REPLAY 'r2'"), "SELECT agentsql.replay_diff('r2'::uuid) AS diff");
}

#[test]
fn conversations_and_allowlists() {
    assert_eq!(tr("START THREAD WITH AGENT support TITLE 'Refund for Ada'"), "SELECT agentsql.start_thread('support', 'Refund for Ada') AS thread_id");
    assert_eq!(tr("SEND MESSAGE 'My parcel arrived broken' TO THREAD 't1'"), "SELECT agentsql.send_message('t1'::uuid, 'My parcel arrived broken') AS sent");
    assert_eq!(tr("SHOW MESSAGES IN THREAD 't1'"), "SELECT seq, role, content, run_id, created_at FROM agentsql.thread_messages('t1'::uuid, 0)");
    assert_eq!(tr("ANSWER RUN 'r1' WITH 'The West'"), "SELECT agentsql.answer_question('r1'::uuid, 'The West') AS answered");
    assert_eq!(tr("ALLOW PYTHON PACKAGE pandas"), "SELECT agentsql.allow_python_package('pandas') AS package");
    assert_eq!(
        tr("ALLOW HOST 'api.weather.example' WITH SECRETS (WEATHER_KEY) NOTE 'Forecasts'"),
        "SELECT agentsql.allow_connector_host('api.weather.example', ARRAY['WEATHER_KEY']::text[], 'Forecasts')"
    );
    assert_eq!(tr("DISALLOW HOST 'api.weather.example'"), "SELECT agentsql.disallow_connector_host('api.weather.example') AS removed");
    assert_eq!(
        tr("SHOW CONNECTION TOOLS FOR AGENT super_agent"),
        "SELECT unnest(agentsql.connection_tools(agentsql.tenant(), 'super_agent')) AS tool"
    );
    // still a connection's details
    assert!(tr("SHOW CONNECTION github").contains("show_connection('github')"));
    // Postgres statements that start the same way are left alone
    unchanged("START TRANSACTION");
    unchanged("SHOW plan_cache_mode");
}

#[test]
fn skill_lifecycle() {
    assert_eq!(
        tr("CREATE SKILL \"learned-refund\" FROM PLAN '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f'"),
        "SELECT memory.draft_skill_from_plan('6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f'::uuid, 'learned-refund') AS version"
    );
    assert_eq!(tr("SHOW SKILL \"learned-refund\""), "SELECT agentsql.get_skill('learned-refund', NULL) AS skill");
    assert_eq!(tr("SHOW SKILL 'learned-refund' VERSION 1"), "SELECT agentsql.get_skill('learned-refund', 1) AS skill");
    assert_eq!(
        tr("SHOW SKILL \"refund-procedure\" FILE 'references/refund-policy.md'"),
        "SELECT agentsql.skill_file('refund-procedure', 'references/refund-policy.md') AS content"
    );
    assert_eq!(tr("PUBLISH SKILL \"learned-refund\" VERSION 1"), "SELECT agentsql.publish_skill('learned-refund', 1)");
    assert_eq!(tr("RETIRE SKILL \"learned-refund\""), "SELECT agentsql.retire_skill('learned-refund')");
    assert_eq!(tr("EXPORT SKILL \"learned-refund\" VERSION 2"), "SELECT agentsql.export_skill('learned-refund', 2) AS skill");
    // the other statements that start the same way still mean what they did
    assert!(tr("SHOW SKILLS").contains("FROM agentsql.skills"));
    assert_eq!(tr("RETIRE PLAN 'p1'"), "SELECT memory.retire_plan('p1'::uuid)");
    assert!(translate("PUBLISH SKILL \"learned-refund\"").unwrap_err().contains("VERSION"));
    assert!(translate("CREATE SKILL x FROM 'p1'").unwrap_err().contains("PLAN"));
}

#[test]
fn threads_python_packages_drafts_and_eval_runs() {
    assert_eq!(tr("CLOSE THREAD 't1'"), "SELECT agentsql.close_thread('t1'::uuid)");
    assert_eq!(tr("ALTER THREAD 't1' SET MODEL haiku"), "SELECT agentsql.set_thread_model('t1'::uuid, 'haiku')");
    assert_eq!(tr("ALTER THREAD 't1' SET MODEL NONE"), "SELECT agentsql.set_thread_model('t1'::uuid, NULL)");
    assert_eq!(tr("DISALLOW PYTHON PACKAGE pandas"), "SELECT agentsql.disallow_python_package('pandas') AS removed");
    assert_eq!(tr("SHOW PYTHON PACKAGES"), "SELECT unnest(agentsql.python_packages_allowed()) AS package");
    assert_eq!(tr("SHOW TOOL DRAFT fit_curve"), "SELECT * FROM agentsql.tool_draft('fit_curve')");
    assert_eq!(tr("SHOW EVAL RUN 'e1'"), "SELECT agentsql.eval_report('e1'::uuid) AS report");
    assert!(translate("ALTER THREAD 't1' SET haiku").unwrap_err().contains("MODEL"));
    // Postgres statements that start the same way are left alone
    unchanged("CLOSE my_cursor");
    unchanged("CLOSE ALL");
    unchanged("ALTER TABLE threads ADD COLUMN model text");
    unchanged("SHOW TimeZone");
}

#[test]
fn predicates_rules_and_proofs() {
    assert_eq!(
        tr("CREATE PREDICATE status (subject service, object text CHECK IN ('up', 'down')) IN ops FRESH FOR '5 minutes' ALSO CALLED (state, 'health status')"),
        r#"SELECT memory.create_predicate('ops', 'status', '{"also_called":["state","health status"],"check":["up","down"],"fresh_for":"5 minutes","object":"text","subject":"service"}'::jsonb) AS predicate"#
    );
    assert_eq!(
        tr("CREATE PREDICATE at_risk (subject service) IN ops CLOSED WHEN health_checked DESCRIPTION 'Something it needs is down'"),
        r#"SELECT memory.create_predicate('ops', 'at_risk', '{"closed_when":"health_checked","description":"Something it needs is down","subject":"service"}'::jsonb) AS predicate"#
    );
    assert_eq!(tr("CREATE PREDICATE owned_by INVERSE OF owns IN ops"), r#"SELECT memory.create_predicate('ops', 'owned_by', '{"inverse_of":"owns"}'::jsonb) AS predicate"#);
    assert_eq!(
        tr("CREATE OR REPLACE INFERENCE RULE risk IN ops AS $$ at_risk(X) :- needs(X, Y), status(Y, 'down') $$"),
        "SELECT memory.create_rule('ops', 'risk', ' at_risk(X) :- needs(X, Y), status(Y, ''down'') ') AS version"
    );
    assert_eq!(tr("DROP INFERENCE RULE risk IN ops"), "SELECT memory.drop_rule('ops', 'risk')");
    assert_eq!(tr("DROP PREDICATE at_risk IN ops"), "SELECT memory.drop_predicate('ops', 'at_risk')");
    assert_eq!(
        tr("ADD TEST TO INFERENCE RULE risk IN ops GIVEN (needs('a', 'b'), status('b', 'down')) EXPECT (at_risk('a'), not at_risk('b'))"),
        "SELECT memory.add_rule_test('ops', 'risk', 'needs(''a'', ''b''), status(''b'', ''down'')', 'at_risk(''a''), not at_risk(''b'')') AS test_id"
    );
    assert_eq!(
        tr("DROP TEST FROM INFERENCE RULE risk IN ops GIVEN (status('b', 'down')) EXPECT (at_risk('a'))"),
        "SELECT memory.drop_rule_test('ops', 'risk', 'status(''b'', ''down'')', 'at_risk(''a'')')"
    );
    assert_eq!(tr("SHOW OUTDATED MEMORY IN ops"), "SELECT * FROM memory.show_outdated('ops')");
    assert_eq!(tr("CONFIRM FILE 'x:outputs/a.md'"), "SELECT memory.confirm_file('x:outputs/a.md') AS file");
    assert_eq!(tr("TEST INFERENCE RULE risk IN ops"), "SELECT * FROM memory.test_rules('ops', 'risk')");
    assert_eq!(tr("TEST INFERENCE RULES IN ops"), "SELECT * FROM memory.test_rules('ops')");
    assert_eq!(tr("APPROVE INFERENCE RULE risk IN ops"), "SELECT memory.decide_rule('ops', 'risk', true, NULL) AS status");
    assert_eq!(tr("DENY INFERENCE RULE risk IN ops BECAUSE 'too broad'"), "SELECT memory.decide_rule('ops', 'risk', false, 'too broad') AS status");
    assert_eq!(
        tr("MAP TOOL get_service TO FACTS IN ops SUBJECT :name (service = true, tier = 2, depends_on = EACH '$.dependencies[*].name', status = '$.status')"),
        r#"SELECT memory.map_tool('ops', 'get_service', ':name', '[{"predicate":"service","value":true},{"predicate":"tier","value":2},{"each":true,"path":"$.dependencies[*].name","predicate":"depends_on"},{"path":"$.status","predicate":"status"}]'::jsonb)"#
    );
    assert!(tr("MAP TOOL t TO FACTS IN ops SUBJECT '$.id' (service = true)").contains("'t', '$.id',"));
    assert_eq!(tr("UNMAP TOOL get_service FROM FACTS IN ops"), "SELECT memory.unmap_tool('ops', 'get_service')");
    assert_eq!(tr("CONFIRM FACT 'f1'"), "SELECT memory.confirm_fact('f1'::uuid) AS fact_id");
    assert_eq!(tr("FORGET FACT 'f1'"), "SELECT memory.retract_fact('f1'::uuid) AS fact_id");
    assert_eq!(tr("PROVE at_risk('checkout') IN ops"), "SELECT * FROM memory.prove('ops', 'at_risk', 'checkout', NULL)");
    assert_eq!(tr("PROVE needs('checkout', X) IN ops"), "SELECT * FROM memory.prove('ops', 'needs', 'checkout', NULL)");
    assert_eq!(tr("PROVE status('ledger', 'down') IN ops TRUST stated"), "SELECT * FROM memory.prove('ops', 'status', 'ledger', 'down', 'stated')");
    assert_eq!(tr("PROVE replicas('ledger', 3) IN ops"), "SELECT * FROM memory.prove('ops', 'replicas', 'ledger', '3')");
    assert_eq!(tr("SHOW PROOF 'p1'"), "SELECT * FROM memory.show_proof('p1'::uuid)");
    assert_eq!(tr("SHOW PREDICATES IN ops"), "SELECT * FROM memory.show_predicates('ops')");
    assert_eq!(tr("SHOW INFERENCE RULES IN ops"), "SELECT * FROM memory.show_rules('ops')");
    assert_eq!(tr("SHOW FACT MAPPINGS IN ops"), "SELECT * FROM memory.show_mappings('ops')");
    assert_eq!(tr("SHOW RULE PROBLEMS IN ops"), "SELECT * FROM memory.show_problems('ops')");
    assert_eq!(tr("ALIAS ENTITY 'Ledger' AS 'Ledger DB' IN ops"), "SELECT memory.alias_entity('Ledger', 'Ledger DB', 'ops') AS result");
    assert!(tr("CREATE POLICY safe ON TOOL deploy BEFORE CALL USING RULES IN ops CHECK (proven('deployable', :service))")
        .contains(r#""rule_scope":"ops""#));
    // Postgres's own rules are left alone
    unchanged("CREATE RULE r AS ON INSERT TO t DO NOTHING");
    unchanged("DROP RULE r ON t");
    let e = translate("CREATE PREDICATE p (service) IN ops").unwrap_err();
    assert!(e.contains("expected SUBJECT near"), "{e}");
    let e = translate("PROVE at_risk('checkout')").unwrap_err();
    assert!(e.contains("expected IN near end of statement"), "{e}");
}
