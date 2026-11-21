//! TLS for both sides of the proxy, with rustls.
//!
//! * Clients: Postgres starts every connection in plain text and upgrades after an SSLRequest, so the
//!   proxy answers 'S' and performs the TLS handshake itself (a load balancer can't terminate it).
//! * Upstream: the proxy sends an SSLRequest to Postgres and upgrades before the startup message,
//!   which managed services such as Amazon RDS (rds.force_ssl) require.

use std::io;
use std::sync::Arc;

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{ring, verify_tls12_signature, verify_tls13_signature, CryptoProvider};
use rustls::{ClientConfig, DigitallySignedStruct, RootCertStore, ServerConfig, SignatureScheme};
use rustls_pki_types::pem::PemObject;
use rustls_pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use tokio_rustls::{TlsAcceptor, TlsConnector};

fn provider() -> Arc<CryptoProvider> {
    Arc::new(ring::default_provider())
}
fn bad(msg: String) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, msg)
}

fn load_certs(path: &str) -> io::Result<Vec<CertificateDer<'static>>> {
    let certs: Vec<_> = CertificateDer::pem_file_iter(path)
        .map_err(|e| bad(format!("cannot read certificates from {path}: {e}")))?
        .collect::<Result<_, _>>()
        .map_err(|e| bad(format!("bad certificate in {path}: {e}")))?;
    if certs.is_empty() {
        return Err(bad(format!("no certificates found in {path}")));
    }
    Ok(certs)
}

/// Server side: certificate chain and private key, both PEM files.
pub fn acceptor(cert_path: &str, key_path: &str) -> io::Result<TlsAcceptor> {
    let certs = load_certs(cert_path)?;
    let key = PrivateKeyDer::from_pem_file(key_path).map_err(|e| bad(format!("cannot read private key from {key_path}: {e}")))?;
    let cfg = ServerConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .map_err(|e| bad(e.to_string()))?
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .map_err(|e| bad(format!("certificate and key don't match: {e}")))?;
    Ok(TlsAcceptor::from(Arc::new(cfg)))
}

/// How the proxy connects to Postgres; the same meanings as libpq's sslmode.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum UpstreamTls {
    Disable,
    /// Encrypt, but don't verify the server certificate.
    Require,
    /// Encrypt and verify the certificate chain and host name.
    VerifyFull,
}

impl std::str::FromStr for UpstreamTls {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, String> {
        match s {
            "disable" => Ok(Self::Disable),
            "require" => Ok(Self::Require),
            "verify-full" => Ok(Self::VerifyFull),
            other => Err(format!("unknown upstream TLS mode \"{other}\" (disable, require or verify-full)")),
        }
    }
}

/// Client side. `ca_path` (PEM bundle, e.g. the Amazon RDS global bundle) replaces the system roots.
pub fn connector(mode: UpstreamTls, ca_path: Option<&str>) -> io::Result<TlsConnector> {
    let builder = ClientConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .map_err(|e| bad(e.to_string()))?;
    let cfg = match mode {
        UpstreamTls::Disable => return Err(bad("TLS is disabled".into())),
        UpstreamTls::Require => builder.dangerous().with_custom_certificate_verifier(Arc::new(NoVerify(provider()))).with_no_client_auth(),
        UpstreamTls::VerifyFull => {
            let mut roots = RootCertStore::empty();
            match ca_path {
                Some(p) => {
                    for c in load_certs(p)? {
                        roots.add(c).map_err(|e| bad(format!("bad CA certificate in {p}: {e}")))?;
                    }
                }
                None => {
                    let found = rustls_native_certs::load_native_certs();
                    for c in found.certs {
                        let _ = roots.add(c);
                    }
                    if roots.is_empty() {
                        return Err(bad("no system CA certificates found; pass --upstream-ca".into()));
                    }
                }
            }
            builder.with_root_certificates(roots).with_no_client_auth()
        }
    };
    Ok(TlsConnector::from(Arc::new(cfg)))
}

pub fn server_name(host: &str) -> io::Result<ServerName<'static>> {
    ServerName::try_from(host.to_string()).map_err(|e| bad(format!("invalid TLS server name \"{host}\": {e}")))
}

/// sslmode=require: encrypted, certificate not checked (signatures on the handshake still are).
#[derive(Debug)]
struct NoVerify(Arc<CryptoProvider>);

impl ServerCertVerifier for NoVerify {
    fn verify_server_cert(&self, _: &CertificateDer<'_>, _: &[CertificateDer<'_>], _: &ServerName<'_>, _: &[u8], _: UnixTime) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(&self, m: &[u8], c: &CertificateDer<'_>, d: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(m, c, d, &self.0.signature_verification_algorithms)
    }
    fn verify_tls13_signature(&self, m: &[u8], c: &CertificateDer<'_>, d: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(m, c, d, &self.0.signature_verification_algorithms)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}
