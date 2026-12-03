use std::io::Read;

use agentsql_proxy::proxy::{serve, ProxyConfig};
use agentsql_proxy::tls::{self, UpstreamTls};
use agentsql_proxy::translate::{translate, Translation};

const HELP: &str = "agentsql-proxy — native Agentgres syntax over the Postgres wire protocol

Usage:
  agentsql-proxy [options]
  agentsql-proxy translate [\"<sql>\"]      Print the translation (reads stdin if no argument)

Options (each also settable through the environment variable shown):
  --listen <addr>            AGENTSQL_PROXY_LISTEN          default 127.0.0.1:6432
  --upstream <host:port>     AGENTSQL_PROXY_UPSTREAM        default 127.0.0.1:5432
  --tls-cert <pem>           AGENTSQL_PROXY_TLS_CERT        accept TLS from clients with this certificate chain
  --tls-key <pem>            AGENTSQL_PROXY_TLS_KEY         ... and this private key
  --require-tls              AGENTSQL_PROXY_REQUIRE_TLS=1   refuse clients that don't use TLS
  --upstream-tls <mode>      AGENTSQL_PROXY_UPSTREAM_TLS    disable (default), require or verify-full
  --upstream-ca <pem>        AGENTSQL_PROXY_UPSTREAM_CA     CA bundle for verify-full (e.g. the Amazon RDS bundle)
  --upstream-tls-name <name> AGENTSQL_PROXY_UPSTREAM_TLS_NAME  server name to verify (default: the upstream host)
  --verbose                  AGENTSQL_PROXY_VERBOSE=1       log every rewrite

Connect any Postgres client to the listen address with your usual Postgres credentials.";

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("translate") {
        let sql = match args.get(1) {
            Some(s) => s.clone(),
            None => {
                let mut s = String::new();
                std::io::stdin().read_to_string(&mut s).expect("read stdin");
                s
            }
        };
        match translate(&sql) {
            Ok(Translation::Rewritten(s)) => println!("{s}"),
            Ok(Translation::Unchanged) => println!("{sql}"),
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(1);
            }
        }
        return;
    }
    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!("{HELP}");
        return;
    }
    let flag = |name: &str, env: &str| {
        args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned().or_else(|| std::env::var(env).ok().filter(|v| !v.is_empty()))
    };
    let switch = |name: &str, env: &str| args.iter().any(|a| a == name) || matches!(std::env::var(env).as_deref(), Ok("1" | "true"));
    let fail = |e: String| -> ! {
        eprintln!("agentsql-proxy: {e}");
        std::process::exit(2)
    };
    let listen = flag("--listen", "AGENTSQL_PROXY_LISTEN").unwrap_or_else(|| "127.0.0.1:6432".into());
    let upstream = flag("--upstream", "AGENTSQL_PROXY_UPSTREAM").unwrap_or_else(|| "127.0.0.1:5432".into());
    let verbose = switch("--verbose", "AGENTSQL_PROXY_VERBOSE") || args.iter().any(|a| a == "-v");
    let tls = match (flag("--tls-cert", "AGENTSQL_PROXY_TLS_CERT"), flag("--tls-key", "AGENTSQL_PROXY_TLS_KEY")) {
        (Some(c), Some(k)) => Some(tls::acceptor(&c, &k).unwrap_or_else(|e| fail(e.to_string()))),
        (None, None) => None,
        _ => fail("--tls-cert and --tls-key go together".into()),
    };
    let require_tls = switch("--require-tls", "AGENTSQL_PROXY_REQUIRE_TLS");
    if require_tls && tls.is_none() {
        fail("--require-tls needs --tls-cert and --tls-key".into());
    }
    let mode: UpstreamTls = flag("--upstream-tls", "AGENTSQL_PROXY_UPSTREAM_TLS").map(|m| m.parse().unwrap_or_else(|e: String| fail(e))).unwrap_or(UpstreamTls::Disable);
    let upstream_tls = if mode == UpstreamTls::Disable {
        None
    } else {
        let ca = flag("--upstream-ca", "AGENTSQL_PROXY_UPSTREAM_CA");
        let host = upstream.rsplit_once(':').map(|(h, _)| h.trim_matches(['[', ']'])).unwrap_or(&upstream).to_string();
        let name = flag("--upstream-tls-name", "AGENTSQL_PROXY_UPSTREAM_TLS_NAME").unwrap_or(host);
        let connector = tls::connector(mode, ca.as_deref()).unwrap_or_else(|e| fail(e.to_string()));
        Some((connector, tls::server_name(&name).unwrap_or_else(|e| fail(e.to_string()))))
    };
    let listener = tokio::net::TcpListener::bind(&listen).await.unwrap_or_else(|e| {
        eprintln!("cannot listen on {listen}: {e}");
        std::process::exit(1)
    });
    eprintln!(
        "agentsql-proxy listening on {listen}{}, forwarding to {upstream}{}",
        if tls.is_some() { if require_tls { " (TLS required)" } else { " (TLS available)" } } else { "" },
        match mode { UpstreamTls::Disable => "", UpstreamTls::Require => " over TLS", UpstreamTls::VerifyFull => " over verified TLS" }
    );
    let cfg = ProxyConfig { upstream, verbose, tls, require_tls, upstream_tls };
    tokio::select! {
        r = serve(listener, cfg) => if let Err(e) = r { eprintln!("{e}"); std::process::exit(1) },
        _ = tokio::signal::ctrl_c() => {},
    }
}
