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
    assert!(s.contains(r#"{"name":"days","type":"array"}"#), "{s}");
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
