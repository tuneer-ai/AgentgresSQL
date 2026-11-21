//! A Postgres wire-protocol proxy. Messages are forwarded byte for byte, except that the SQL text of
//! simple queries ('Q') and of Parse messages ('P', extended protocol) is passed through the
//! translator. Authentication, types, transactions, COPY, notifications and errors all come from
//! Postgres itself, and each client gets its own upstream connection, so session state and
//! transactions behave exactly as they would against Postgres directly.

use std::io;
use std::sync::Arc;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use crate::translate::{translate, Translation};

const SSL_REQUEST: i32 = 80877103;
const GSSENC_REQUEST: i32 = 80877104;
const CANCEL_REQUEST: i32 = 80877102;
const MAX_MESSAGE: usize = 1 << 30; // Postgres' own limit

#[derive(Clone, Debug)]
pub struct ProxyConfig {
    /// host:port of the Postgres server
    pub upstream: String,
    /// log each rewritten statement to stderr
    pub verbose: bool,
}

/// Accept clients forever.
pub async fn serve(listener: TcpListener, cfg: ProxyConfig) -> io::Result<()> {
    let cfg = Arc::new(cfg);
    loop {
        let (sock, peer) = listener.accept().await?;
        let cfg = cfg.clone();
        tokio::spawn(async move {
            if let Err(e) = handle(sock, &cfg).await {
                if e.kind() != io::ErrorKind::UnexpectedEof && cfg.verbose {
                    eprintln!("agentsql-proxy: connection from {peer}: {e}");
                }
            }
        });
    }
}

async fn handle(mut client: TcpStream, cfg: &ProxyConfig) -> io::Result<()> {
    client.set_nodelay(true)?;
    loop {
        // startup-phase messages have no type byte: Int32 length, Int32 code, body
        let len = client.read_i32().await? as usize;
        if !(8..=10_000).contains(&len) {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "bad startup packet"));
        }
        let mut body = vec![0u8; len - 4];
        client.read_exact(&mut body).await?;
        let code = i32::from_be_bytes([body[0], body[1], body[2], body[3]]);
        match code {
            // TLS and GSS encryption between client and proxy are not supported: say no, and the
            // client continues in plain text (or gives up if it requires encryption)
            SSL_REQUEST | GSSENC_REQUEST => {
                client.write_all(b"N").await?;
            }
            CANCEL_REQUEST => {
                let mut up = TcpStream::connect(&cfg.upstream).await?;
                up.write_i32(len as i32).await?;
                up.write_all(&body).await?;
                return Ok(());
            }
            _ => {
                let mut up = TcpStream::connect(&cfg.upstream).await?;
                up.set_nodelay(true)?;
                up.write_i32(len as i32).await?;
                up.write_all(&body).await?;
                return relay(client, up, cfg).await;
            }
        }
    }
}

async fn relay(client: TcpStream, upstream: TcpStream, cfg: &ProxyConfig) -> io::Result<()> {
    let (mut cr, mut cw) = client.into_split();
    let (mut ur, mut uw) = upstream.into_split();
    let to_client = tokio::spawn(async move {
        let r = tokio::io::copy(&mut ur, &mut cw).await;
        let _ = cw.shutdown().await;
        r
    });
    let res: io::Result<()> = async {
        let mut tag = [0u8; 1];
        loop {
            match cr.read_exact(&mut tag).await {
                Ok(_) => {}
                Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(()),
                Err(e) => return Err(e),
            }
            let len = cr.read_i32().await? as usize;
            if !(4..=MAX_MESSAGE).contains(&len) {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "bad message length"));
            }
            let mut body = vec![0u8; len - 4];
            cr.read_exact(&mut body).await?;
            let body = match tag[0] {
                b'Q' => rewrite_query(body, cfg),
                b'P' => rewrite_parse(body, cfg),
                _ => body,
            };
            let mut msg = Vec::with_capacity(body.len() + 5);
            msg.push(tag[0]);
            msg.extend_from_slice(&((body.len() + 4) as i32).to_be_bytes());
            msg.extend_from_slice(&body);
            uw.write_all(&msg).await?;
            if tag[0] == b'X' {
                return Ok(());
            }
        }
    }
    .await;
    let _ = uw.shutdown().await;
    let _ = to_client.await;
    res
}

/// Translate SQL text. On an AgentSQL syntax error, the statement becomes a call that makes Postgres
/// raise a syntax error (SQLSTATE 42601), so the client gets a normal error response and the
/// connection's transaction state stays correct.
pub fn rewrite_sql(sql: &str, verbose: bool) -> Option<String> {
    match translate(sql) {
        Ok(Translation::Unchanged) => None,
        Ok(Translation::Rewritten(s)) => {
            if verbose {
                eprintln!("agentsql-proxy: {} => {}", sql.trim(), s);
            }
            Some(s)
        }
        Err(msg) => Some(format!("SELECT agentsql.native_sql_error('{}')", msg.replace('\'', "''"))),
    }
}

fn cstr(body: &[u8], from: usize) -> Option<(&str, usize)> {
    let end = from + body[from..].iter().position(|&b| b == 0)?;
    Some((std::str::from_utf8(&body[from..end]).ok()?, end + 1))
}

fn rewrite_query(body: Vec<u8>, cfg: &ProxyConfig) -> Vec<u8> {
    let Some((sql, _)) = cstr(&body, 0) else { return body };
    match rewrite_sql(sql, cfg.verbose) {
        Some(new) => {
            let mut b = new.into_bytes();
            b.push(0);
            b
        }
        None => body,
    }
}

/// Parse: name\0 query\0 Int16 nparams, Int32 oids…
fn rewrite_parse(body: Vec<u8>, cfg: &ProxyConfig) -> Vec<u8> {
    let Some((_, q_start)) = cstr(&body, 0) else { return body };
    let Some((sql, rest)) = cstr(&body, q_start) else { return body };
    match rewrite_sql(sql, cfg.verbose) {
        Some(new) => {
            let mut b = Vec::with_capacity(body.len() + new.len());
            b.extend_from_slice(&body[..q_start]);
            b.extend_from_slice(new.as_bytes());
            b.push(0);
            b.extend_from_slice(&body[rest..]);
            b
        }
        None => body,
    }
}
