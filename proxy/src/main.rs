use std::io::Read;

use agentsql_proxy::proxy::{serve, ProxyConfig};
use agentsql_proxy::translate::{translate, Translation};

const HELP: &str = "agentsql-proxy — native AgentSQL syntax over the Postgres wire protocol

Usage:
  agentsql-proxy [--listen 127.0.0.1:6432] [--upstream 127.0.0.1:5432] [--verbose]
  agentsql-proxy translate [\"<sql>\"]      Print the translation (reads stdin if no argument)

Connect any Postgres client to the listen address with your usual Postgres credentials.
Environment: AGENTSQL_PROXY_LISTEN, AGENTSQL_PROXY_UPSTREAM.";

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
    let flag = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned();
    let listen = flag("--listen").or_else(|| std::env::var("AGENTSQL_PROXY_LISTEN").ok()).unwrap_or_else(|| "127.0.0.1:6432".into());
    let upstream = flag("--upstream").or_else(|| std::env::var("AGENTSQL_PROXY_UPSTREAM").ok()).unwrap_or_else(|| "127.0.0.1:5432".into());
    let verbose = args.iter().any(|a| a == "--verbose" || a == "-v");
    let listener = tokio::net::TcpListener::bind(&listen).await.unwrap_or_else(|e| {
        eprintln!("cannot listen on {listen}: {e}");
        std::process::exit(1)
    });
    eprintln!("agentsql-proxy listening on {listen}, forwarding to {upstream}");
    tokio::select! {
        r = serve(listener, ProxyConfig { upstream, verbose }) => if let Err(e) = r { eprintln!("{e}"); std::process::exit(1) },
        _ = tokio::signal::ctrl_c() => {},
    }
}
