//! End-to-end tests: Postgres client → agentsql-proxy → Postgres with the AgentSQL schema.
//! Set AGENTSQL_TEST_PG_ADDR=host:port (user postgres, trust or password via AGENTSQL_TEST_PG_PASSWORD).

use agentsql_proxy::proxy::{serve, ProxyConfig};
use tokio_postgres::{Client, NoTls, SimpleQueryMessage};

fn addr() -> Option<(String, u16)> {
    let a = std::env::var("AGENTSQL_TEST_PG_ADDR").ok()?;
    let (h, p) = a.rsplit_once(':')?;
    Some((h.to_string(), p.parse().ok()?))
}

async fn connect(host: &str, port: u16, db: &str) -> Client {
    let pw = std::env::var("AGENTSQL_TEST_PG_PASSWORD").unwrap_or_default();
    let (c, conn) = tokio_postgres::connect(&format!("host={host} port={port} user=postgres password='{pw}' dbname={db}"), NoTls).await.unwrap();
    tokio::spawn(conn);
    c
}

fn rows(msgs: &[SimpleQueryMessage]) -> Vec<&tokio_postgres::SimpleQueryRow> {
    msgs.iter().filter_map(|m| if let SimpleQueryMessage::Row(r) = m { Some(r) } else { None }).collect()
}

/// The schema files in the order the migration runner applies them: versioned files by number
/// (sql/migrations/V<n>__*.sql), then repeatable files by name (sql/repeatable/R__*.sql).
fn schema_files() -> Vec<std::path::PathBuf> {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../sql");
    let list = |sub: &str| -> Vec<std::path::PathBuf> {
        std::fs::read_dir(root.join(sub)).unwrap().map(|e| e.unwrap().path()).filter(|p| p.extension().is_some_and(|e| e == "sql")).collect()
    };
    let version = |p: &std::path::PathBuf| -> u64 {
        let name = p.file_name().unwrap().to_string_lossy();
        name.trim_start_matches('V').split("__").next().unwrap().parse().unwrap()
    };
    let mut versioned = list("migrations");
    versioned.sort_by_key(version);
    let mut repeatable = list("repeatable");
    repeatable.sort();
    assert!(!versioned.is_empty() && !repeatable.is_empty(), "no schema files under {root:?}");
    versioned.into_iter().chain(repeatable).collect()
}

/// A fresh database with the AgentSQL schema, and a proxy in front of the server.
async fn setup() -> Option<(Client, Client, String, String, u16)> {
    let (host, port) = addr()?;
    // Tests in this file run in parallel in one process, so the process ID alone doesn't tell them apart,
    // and two of them can read the same clock value. A counter does.
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let db = format!("agentsql_proxy_{}_{}_{}", std::process::id(), n, std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().subsec_nanos());
    connect(&host, port, "postgres").await.batch_execute(&format!("CREATE DATABASE {db}")).await.unwrap();
    let direct = connect(&host, port, &db).await;
    // The schema makes a cluster-wide role (agentsql_app) if it is missing: two tests creating it at the
    // same moment would collide, so databases are set up one at a time.
    static SETUP: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one_at_a_time = SETUP.lock().await;
    for f in schema_files() {
        direct.batch_execute(&std::fs::read_to_string(&f).unwrap()).await.unwrap_or_else(|e| panic!("{f:?}: {e}"));
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_port = listener.local_addr().unwrap().port();
    tokio::spawn(serve(listener, ProxyConfig::plain(format!("{host}:{port}"))));
    let via = connect("127.0.0.1", proxy_port, &db).await;
    Some((via, direct, db, host, port))
}

async fn teardown(db: &str, host: &str, port: u16) {
    let admin = connect(host, port, "postgres").await;
    let _ = admin.batch_execute(&format!("DROP DATABASE IF EXISTS {db} WITH (FORCE)")).await;
}

#[tokio::test]
async fn native_statements_end_to_end() {
    let Some((via, direct, db, host, port)) = setup().await else {
        eprintln!("skipped: set AGENTSQL_TEST_PG_ADDR");
        return;
    };

    via.batch_execute(
        "CREATE TABLE orders (id text PRIMARY KEY, amount numeric);
         INSERT INTO orders VALUES ('A-1042', 42), ('A-2001', 900);
         CREATE MODEL claude PROVIDER anthropic WITH (name = 'claude-sonnet-5-5') SECRET 'env:ANTHROPIC_API_KEY';
         CREATE TOOL get_order KIND sql PARAMS (order_id text) DESCRIPTION 'Fetch an order'
           AS $$SELECT id, amount FROM orders WHERE id = :order_id$$;
         CREATE TOOL issue_refund KIND mcp PARAMS (order_id text, amount numeric) TARGET MCP payments.refund
           WITH (side_effect = write, idempotency = key, idempotency_arg = idempotency_key);
         CREATE AGENT refund_agent MODEL claude TOOLS (get_order, issue_refund)
           INSTRUCTIONS 'You handle refund requests.'
           OUTPUT (decision text CHECK IN ('approve', 'deny', 'escalate'), reason text)
           WITH (max_steps = 10, budget_usd = 0.5, plan_first, self_check);
         CREATE POLICY refund_cap ON TOOL issue_refund BEFORE CALL
           CHECK (:amount <= 500 OR approval_granted()) ELSE REQUIRE APPROVAL FROM finance
           MESSAGE 'Refunds over $500 need finance approval';
         ADD TEST TO POLICY refund_cap CONTEXT '{\"args\":{\"amount\":900}}' EXPECT FAIL;
         ADD TEST TO POLICY refund_cap CONTEXT '{\"args\":{\"amount\":42}}' EXPECT PASS;",
    )
    .await
    .unwrap();

    // what landed in the catalog
    let a = direct.query_one("SELECT model, tools, output_schema::text, options->>'plan_first' FROM agentsql.agents WHERE name = 'refund_agent' AND is_current", &[]).await.unwrap();
    assert_eq!(a.get::<_, String>(0), "claude");
    assert_eq!(a.get::<_, Vec<String>>(1), vec!["get_order", "issue_refund"]);
    assert!(a.get::<_, String>(2).contains("\"enum\": [\"approve\", \"deny\", \"escalate\"]"));
    assert_eq!(a.get::<_, String>(3), "true");
    let t = direct.query_one("SELECT target::text, side_effect FROM agentsql.tools WHERE name = 'issue_refund' AND is_current", &[]).await.unwrap();
    assert_eq!(t.get::<_, String>(0), r#"{"tool": "refund", "server": "payments", "idempotency_arg": "idempotency_key"}"#);
    assert_eq!(t.get::<_, String>(1), "write");

    // the policy compiled with :amount typed as a number, and its tests pass
    let r = via.simple_query("TEST POLICIES").await.unwrap();
    let res = rows(&r)[0].get("result").unwrap().to_string();
    assert!(res.contains("\"passed\": true") && res.contains("\"tests\": 2"), "{res}");

    // RUN AGENT (simple protocol) creates a runnable run with the input as a JSON string
    let r = via.simple_query("RUN AGENT refund_agent WITH INPUT 'Order A-1042 arrived broken'").await.unwrap();
    let run_id = rows(&r)[0].get("run_id").unwrap().to_string();
    let run = direct.query_one("SELECT status, input::text FROM agentsql.runs WHERE run_id = $1::text::uuid", &[&run_id]).await.unwrap();
    assert_eq!(run.get::<_, String>(0), "runnable");
    assert_eq!(run.get::<_, String>(1), "\"Order A-1042 arrived broken\"");

    // SHOW RUN / SHOW AGENTS
    let r = via.simple_query("SHOW AGENTS").await.unwrap();
    assert_eq!(rows(&r)[0].get("name"), Some("refund_agent"));

    // cancel through the proxy
    via.simple_query(&format!("CANCEL RUN '{run_id}' BECAUSE 'test'")).await.unwrap();
    let s: String = direct.query_one("SELECT status FROM agentsql.runs WHERE run_id = $1::text::uuid", &[&run_id]).await.unwrap().get(0);
    assert_eq!(s, "cancelled");

    teardown(&db, &host, port).await;
}

#[tokio::test]
async fn extended_protocol_transactions_and_errors() {
    let Some((via, direct, db, host, port)) = setup().await else {
        eprintln!("skipped: set AGENTSQL_TEST_PG_ADDR");
        return;
    };
    via.batch_execute(
        "CREATE MODEL m PROVIDER scripted;
         CREATE AGENT helper MODEL m INSTRUCTIONS 'Help.' WITH (plan_approval);",
    )
    .await
    .unwrap();

    // extended protocol with a bind parameter (what drivers such as node-postgres and JDBC use)
    let row = via.query_one("RUN AGENT helper WITH INPUT $1", &[&"hello from a prepared statement"]).await.unwrap();
    assert_eq!(row.columns()[0].name(), "run_id");
    let n: i64 = direct.query_one("SELECT count(*) FROM agentsql.runs WHERE input = '\"hello from a prepared statement\"'", &[]).await.unwrap().get(0);
    assert_eq!(n, 1);

    // ordinary prepared statements pass through untouched
    let v: i32 = via.query_one("SELECT $1::int + 1", &[&41i32]).await.unwrap().get(0);
    assert_eq!(v, 42);

    // native statements take part in the client's transaction
    let before: i64 = direct.query_one("SELECT count(*) FROM agentsql.runs", &[]).await.unwrap().get(0);
    via.batch_execute("BEGIN; RUN AGENT helper INPUT 'rolled back'; ROLLBACK;").await.unwrap();
    let after: i64 = direct.query_one("SELECT count(*) FROM agentsql.runs", &[]).await.unwrap().get(0);
    assert_eq!(before, after);

    // a malformed AgentSQL statement is an ordinary syntax error, and the session carries on
    let e = via.simple_query("CREATE AGENT broken TOOLS (x) INSTRUCTIONS 'y'").await.unwrap_err();
    let db_err = e.as_db_error().expect("database error");
    assert_eq!(db_err.code().code(), "42601");
    assert!(db_err.message().contains("CREATE AGENT needs MODEL"), "{}", db_err.message());
    let v: i32 = via.query_one("SELECT 7", &[]).await.unwrap().get(0);
    assert_eq!(v, 7);

    // ordinary Postgres errors come straight from Postgres
    let e = via.simple_query("SELECT * FROM no_such_table").await.unwrap_err();
    assert_eq!(e.as_db_error().unwrap().code().code(), "42P01");

    teardown(&db, &host, port).await;
}
