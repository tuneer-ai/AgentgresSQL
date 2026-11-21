//! A Postgres wire-protocol proxy. Messages are forwarded byte for byte, except that the SQL text of
//! simple queries ('Q') and of Parse messages ('P', extended protocol) is passed through the
//! translator. Authentication, types, transactions, COPY, notifications and errors all come from
//! Postgres itself, and each client gets its own upstream connection, so session state and
//! transactions behave exactly as they would against Postgres directly.

use std::io;
use std::sync::Arc;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::{TlsAcceptor, TlsConnector};

use crate::translate::{translate, Translation};

const SSL_REQUEST: i32 = 80877103;
const GSSENC_REQUEST: i32 = 80877104;
const CANCEL_REQUEST: i32 = 80877102;
const MAX_MESSAGE: usize = 1 << 30; // Postgres' own limit

/// Any byte stream the proxy relays: plain TCP or TLS.
pub trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Stream for T {}
type BoxStream = Box<dyn Stream>;

#[derive(Clone)]
pub struct ProxyConfig {
    /// host:port of the Postgres server
    pub upstream: String,
    /// log each rewritten statement to stderr
    pub verbose: bool,
    /// accept TLS from clients (answer SSLRequest with 'S')
    pub tls: Option<TlsAcceptor>,
    /// refuse clients that don't use TLS
    pub require_tls: bool,
    /// connect to Postgres over TLS, verifying against this server name
    pub upstream_tls: Option<(TlsConnector, rustls_pki_types::ServerName<'static>)>,
}

impl ProxyConfig {
    pub fn plain(upstream: impl Into<String>) -> Self {
        Self { upstream: upstream.into(), verbose: false, tls: None, require_tls: false, upstream_tls: None }
    }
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

/// Startup-phase message: Int32 length, Int32 code, body (no type byte).
async fn read_startup<S: AsyncRead + Unpin + ?Sized>(s: &mut S) -> io::Result<(usize, Vec<u8>, i32)> {
    let len = s.read_i32().await? as usize;
    if !(8..=10_000).contains(&len) {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "bad startup packet"));
    }
    let mut body = vec![0u8; len - 4];
    s.read_exact(&mut body).await?;
    let code = i32::from_be_bytes([body[0], body[1], body[2], body[3]]);
    Ok((len, body, code))
}

/// A FATAL ErrorResponse, as Postgres sends before closing a connection it refuses.
async fn refuse<S: AsyncWrite + Unpin + ?Sized>(s: &mut S, code: &str, msg: &str) -> io::Result<()> {
    let mut body = Vec::new();
    for (k, v) in [(b'S', "FATAL"), (b'V', "FATAL"), (b'C', code), (b'M', msg)] {
        body.push(k);
        body.extend_from_slice(v.as_bytes());
        body.push(0);
    }
    body.push(0);
    let mut m = vec![b'E'];
    m.extend_from_slice(&((body.len() + 4) as i32).to_be_bytes());
    m.extend_from_slice(&body);
    s.write_all(&m).await?;
    s.flush().await
}

/// Connect to Postgres, upgrading to TLS first when configured.
async fn connect_upstream(cfg: &ProxyConfig) -> io::Result<BoxStream> {
    let mut tcp = TcpStream::connect(&cfg.upstream).await?;
    tcp.set_nodelay(true)?;
    let Some((connector, name)) = &cfg.upstream_tls else { return Ok(Box::new(tcp)) };
    tcp.write_all(&[0, 0, 0, 8]).await?;
    tcp.write_all(&SSL_REQUEST.to_be_bytes()).await?;
    let mut answer = [0u8; 1];
    tcp.read_exact(&mut answer).await?;
    if answer[0] != b'S' {
        return Err(io::Error::new(io::ErrorKind::ConnectionRefused, "the Postgres server does not accept TLS"));
    }
    Ok(Box::new(connector.connect(name.clone(), tcp).await?))
}

async fn handle(tcp: TcpStream, cfg: &ProxyConfig) -> io::Result<()> {
    tcp.set_nodelay(true)?;
    let mut client: BoxStream = Box::new(tcp);
    let mut encrypted = false;
    loop {
        let (len, body, code) = read_startup(&mut client).await?;
        match code {
            SSL_REQUEST if !encrypted => match &cfg.tls {
                Some(acceptor) => {
                    client.write_all(b"S").await?;
                    client.flush().await?;
                    client = Box::new(acceptor.accept(client).await?);
                    encrypted = true;
                }
                None => client.write_all(b"N").await?,
            },
            // GSSAPI encryption is not supported; the client falls back to TLS or plain text
            GSSENC_REQUEST | SSL_REQUEST => client.write_all(b"N").await?,
            CANCEL_REQUEST => {
                let mut up = connect_upstream(cfg).await?;
                up.write_all(&(len as i32).to_be_bytes()).await?;
                up.write_all(&body).await?;
                up.flush().await?;
                return Ok(());
            }
            _ => {
                if cfg.require_tls && !encrypted {
                    return refuse(&mut client, "28000", "agentsql-proxy requires TLS: connect with sslmode=require").await;
                }
                let mut up = match connect_upstream(cfg).await {
                    Ok(u) => u,
                    Err(e) => return refuse(&mut client, "08006", &format!("agentsql-proxy cannot reach Postgres: {e}")).await,
                };
                up.write_all(&(len as i32).to_be_bytes()).await?;
                up.write_all(&body).await?;
                up.flush().await?;
                return relay(client, up, cfg).await;
            }
        }
    }
}

async fn relay(client: BoxStream, upstream: BoxStream, cfg: &ProxyConfig) -> io::Result<()> {
    let (mut cr, mut cw) = tokio::io::split(client);
    let (mut ur, mut uw) = tokio::io::split(upstream);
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
            uw.flush().await?;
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
