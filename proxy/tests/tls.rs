//! TLS on both sides of the proxy. Needs AGENTSQL_TEST_PG_ADDR (see tests/proxy.rs).
//!
//! Upstream TLS is tested by chaining two proxies: the inner one accepts TLS (standing in for a
//! Postgres server that requires it, such as Amazon RDS) and the outer one connects to it over TLS.

use std::sync::Arc;

use agentsql_proxy::proxy::{serve, ProxyConfig};
use agentsql_proxy::tls::{self, UpstreamTls};
use rustls::RootCertStore;
use rustls_pki_types::pem::PemObject;
use rustls_pki_types::CertificateDer;
use tokio_postgres::{Client, NoTls};

fn addr() -> Option<String> {
    std::env::var("AGENTSQL_TEST_PG_ADDR").ok()
}
fn pw() -> String {
    std::env::var("AGENTSQL_TEST_PG_PASSWORD").unwrap_or_default()
}

/// A self-signed certificate for "localhost", written to temp files. Returns (cert path, key path, cert PEM).
fn cert(tag: &str) -> (String, String, String) {
    let ck = rcgen::generate_simple_self_signed(vec!["localhost".to_string()]).unwrap();
    let dir = std::env::temp_dir();
    let (c, k) = (dir.join(format!("agentsql-{tag}-{}.crt", std::process::id())), dir.join(format!("agentsql-{tag}-{}.key", std::process::id())));
    let pem = ck.cert.pem();
    std::fs::write(&c, &pem).unwrap();
    std::fs::write(&k, ck.signing_key.serialize_pem()).unwrap();
    (c.to_string_lossy().into(), k.to_string_lossy().into(), pem)
}

async fn start(cfg: ProxyConfig) -> u16 {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(serve(l, cfg));
    port
}

async fn plain_client(port: u16) -> Result<Client, tokio_postgres::Error> {
    let (c, conn) = tokio_postgres::connect(&format!("host=127.0.0.1 port={port} user=postgres password='{}' dbname=postgres sslmode=disable", pw()), NoTls).await?;
    tokio::spawn(conn);
    Ok(c)
}

async fn tls_client(port: u16, ca_pem: &str) -> Result<Client, tokio_postgres::Error> {
    let mut roots = RootCertStore::empty();
    roots.add(CertificateDer::from_pem_slice(ca_pem.as_bytes()).unwrap()).unwrap();
    let cfg = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    let (c, conn) = tokio_postgres::connect(
        &format!("host=localhost hostaddr=127.0.0.1 port={port} user=postgres password='{}' dbname=postgres sslmode=require", pw()),
        tokio_postgres_rustls::MakeRustlsConnect::new(cfg),
    )
    .await?;
    tokio::spawn(conn);
    Ok(c)
}

/// The translation reached Postgres: a native statement comes back as a call to an agentsql function.
async fn reaches_postgres(c: &Client) {
    let v: i32 = c.query_one("SELECT 41 + 1", &[]).await.unwrap().get(0);
    assert_eq!(v, 42);
    let e = c.simple_query("RUN AGENT nobody INPUT 'x'").await.unwrap_err();
    let msg = e.as_db_error().map(|d| d.message().to_string()).unwrap_or_default();
    // with the schema installed: agent not found; without it: the function is missing. Either way it was translated.
    assert!(msg.contains("agent \"nobody\" not found") || msg.contains("agentsql"), "{msg}");
}

#[tokio::test]
async fn clients_over_tls_and_plain_text_refused_when_required() {
    let Some(up) = addr() else { return eprintln!("skipped: set AGENTSQL_TEST_PG_ADDR") };
    let (crt, key, pem) = cert("server");
    let port = start(ProxyConfig { tls: Some(tls::acceptor(&crt, &key).unwrap()), require_tls: true, ..ProxyConfig::plain(up) }).await;

    let c = tls_client(port, &pem).await.expect("TLS connection through the proxy");
    reaches_postgres(&c).await;

    let Err(e) = plain_client(port).await else { panic!("plain text must be refused") };
    let d = e.as_db_error().expect("a FATAL error from the proxy");
    assert_eq!(d.code().code(), "28000");
    assert!(d.message().contains("requires TLS"), "{}", d.message());
}

#[tokio::test]
async fn tls_is_optional_unless_required() {
    let Some(up) = addr() else { return };
    let (crt, key, pem) = cert("optional");
    let port = start(ProxyConfig { tls: Some(tls::acceptor(&crt, &key).unwrap()), ..ProxyConfig::plain(up) }).await;
    reaches_postgres(&tls_client(port, &pem).await.unwrap()).await;
    reaches_postgres(&plain_client(port).await.unwrap()).await;
}

#[tokio::test]
async fn upstream_over_verified_tls() {
    let Some(up) = addr() else { return };
    // inner proxy: a TLS-only "server", like RDS with rds.force_ssl = 1
    let (crt, key, _) = cert("inner");
    let inner = start(ProxyConfig { tls: Some(tls::acceptor(&crt, &key).unwrap()), require_tls: true, ..ProxyConfig::plain(up) }).await;

    // verify-full with the right CA works
    let outer = start(ProxyConfig {
        upstream_tls: Some((tls::connector(UpstreamTls::VerifyFull, Some(&crt)).unwrap(), tls::server_name("localhost").unwrap())),
        ..ProxyConfig::plain(format!("127.0.0.1:{inner}"))
    })
    .await;
    reaches_postgres(&plain_client(outer).await.unwrap()).await;

    // require (encrypted, unverified) works too
    let outer = start(ProxyConfig {
        upstream_tls: Some((tls::connector(UpstreamTls::Require, None).unwrap(), tls::server_name("localhost").unwrap())),
        ..ProxyConfig::plain(format!("127.0.0.1:{inner}"))
    })
    .await;
    reaches_postgres(&plain_client(outer).await.unwrap()).await;

    // verify-full against a different CA is refused, and the client is told why
    let (other_crt, _, _) = cert("other");
    let outer = start(ProxyConfig {
        upstream_tls: Some((tls::connector(UpstreamTls::VerifyFull, Some(&other_crt)).unwrap(), tls::server_name("localhost").unwrap())),
        ..ProxyConfig::plain(format!("127.0.0.1:{inner}"))
    })
    .await;
    let Err(e) = plain_client(outer).await else { panic!("an unverifiable server must be refused") };
    let d = e.as_db_error().expect("FATAL from the proxy");
    assert_eq!(d.code().code(), "08006");
    assert!(d.message().contains("cannot reach Postgres") && d.message().to_lowercase().contains("certificate"), "{}", d.message());

    // without TLS the TLS-only server refuses the proxy, which passes the refusal on
    let outer = start(ProxyConfig::plain(format!("127.0.0.1:{inner}"))).await;
    let Err(e) = plain_client(outer).await else { panic!("refused") };
    assert!(e.as_db_error().map(|d| d.message().contains("requires TLS")).unwrap_or(false), "{e}");
}
