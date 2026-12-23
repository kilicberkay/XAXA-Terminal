//! TLS server certificate verification with user-pinned fingerprints, shared by FTPS/FTPES, S3, WebDAVS and RDP.
use std::sync::{Arc, Mutex as StdMutex, OnceLock};

use rustls::client::WebPkiServerVerifier;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, Error as TlsError, RootCertStore, SignatureScheme};

use crate::types::CmdResult;

/// The server certificate the verifier refused; the trust prompt shows it and can pin it for this host:port.
#[derive(Debug, PartialEq)]
pub(crate) struct RejectedCert {
    pub(crate) fingerprint: String,
    /// unknownCa (also self-signed), expired, hostname or invalid
    pub(crate) reason: &'static str,
}

pub(crate) type RejectedSlot = Arc<StdMutex<Option<RejectedCert>>>;

/// Normal webpki verification against the system roots; a certificate that fails it is accepted only if its
/// SHA-256 fingerprint is the one the user pinned for this host:port (like an SSH known_hosts entry).
#[derive(Debug)]
struct PinnedCertVerifier {
    provider: Arc<CryptoProvider>,
    /// None when the system has no root certificates: every certificate then needs a pin.
    webpki: Option<Arc<WebPkiServerVerifier>>,
    pin: Option<String>,
    rejected: RejectedSlot,
}

/// SHA-256 of the DER certificate as colon-separated uppercase hex (the form browsers and openssl show).
pub(crate) fn cert_fingerprint(cert: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(cert)
        .iter()
        .map(|b| format!("{b:02X}"))
        .collect::<Vec<_>>()
        .join(":")
}

pub(crate) fn is_cert_fingerprint(s: &str) -> bool {
    s.len() == 95
        && s.split(':').all(|b| {
            b.len() == 2
                && b.bytes()
                    .all(|c| c.is_ascii_digit() || (b'A'..=b'F').contains(&c))
        })
}

fn cert_reason(e: &TlsError) -> &'static str {
    use rustls::CertificateError as C;
    match e {
        TlsError::InvalidCertificate(C::UnknownIssuer) => "unknownCa",
        TlsError::InvalidCertificate(
            C::Expired | C::ExpiredContext { .. } | C::NotValidYet | C::NotValidYetContext { .. },
        ) => "expired",
        TlsError::InvalidCertificate(C::NotValidForName | C::NotValidForNameContext { .. }) => {
            "hostname"
        }
        _ => "invalid",
    }
}

impl ServerCertVerifier for PinnedCertVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, TlsError> {
        let err = match &self.webpki {
            Some(v) => {
                match v.verify_server_cert(
                    end_entity,
                    intermediates,
                    server_name,
                    ocsp_response,
                    now,
                ) {
                    Ok(ok) => return Ok(ok),
                    Err(e) => e,
                }
            }
            None => TlsError::InvalidCertificate(rustls::CertificateError::UnknownIssuer),
        };
        let fingerprint = cert_fingerprint(end_entity);
        if self.pin.as_deref() == Some(fingerprint.as_str()) {
            return Ok(ServerCertVerified::assertion());
        }
        *self.rejected.lock().unwrap() = Some(RejectedCert {
            fingerprint,
            reason: cert_reason(&err),
        });
        Err(err)
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

fn pinned_verifier(pin: Option<String>) -> PinnedCertVerifier {
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    // The system store is read from disk or the OS keychain: once per app run, not on every login.
    static WEBPKI: OnceLock<Option<Arc<WebPkiServerVerifier>>> = OnceLock::new();
    let webpki = WEBPKI.get_or_init(|| {
        let mut roots = RootCertStore::empty();
        for cert in rustls_native_certs::load_native_certs().certs {
            let _ = roots.add(cert);
        }
        WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider.clone())
            .build()
            .ok()
    });
    PinnedCertVerifier {
        provider,
        webpki: webpki.clone(),
        pin,
        rejected: RejectedSlot::default(),
    }
}

/// Builds the rustls `ClientConfig` (handling both system-roots and TOFU-pinned certificate paths)
/// with an explicit per-connection in-memory TLS session cache so FTPS/FTPES data channels resume
/// the control channel's TLS session (required by strict servers such as vsftpd `require_ssl_reuse=YES`
/// and ProFTPD).
pub(crate) fn build_tls_config(
    pin: Option<String>,
) -> CmdResult<(rustls::ClientConfig, RejectedSlot)> {
    build_tls_config_for(pin, rustls::DEFAULT_VERSIONS)
}

/// `build_tls_config` offering only the given TLS versions.
pub(crate) fn build_tls_config_for(
    pin: Option<String>,
    versions: &[&'static rustls::SupportedProtocolVersion],
) -> CmdResult<(rustls::ClientConfig, RejectedSlot)> {
    let verifier = pinned_verifier(pin);
    let rejected = verifier.rejected.clone();
    let mut config = rustls::ClientConfig::builder_with_provider(verifier.provider.clone())
        .with_protocol_versions(versions)
        .map_err(|e| crate::err!("err.ftp.tls", error = e))?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier))
        .with_no_client_auth();
    config.resumption = rustls::client::Resumption::in_memory_sessions(32);
    Ok((config, rejected))
}

/// HTTPS trust of one server (S3, WebDAV): the system's own verification, or the certificate the user pinned for it.
#[derive(Default)]
pub(crate) struct HttpTrust {
    /// Host and port of an HTTPS server
    server: Option<(String, u16)>,
    pin: Option<String>,
}

impl HttpTrust {
    pub(crate) async fn load(url: &url::Url) -> Self {
        let server = (url.scheme() == "https")
            .then(|| Some((url.host_str()?.to_string(), url.port_or_known_default()?)))
            .flatten();
        let pin = match &server {
            Some((host, port)) => cert_pin(cert_pin_key(host, *port)).await,
            None => None,
        };
        HttpTrust { server, pin }
    }

    pub(crate) fn client_builder(&self) -> CmdResult<reqwest::ClientBuilder> {
        let builder = reqwest::Client::builder();
        Ok(match &self.pin {
            Some(pin) => builder.tls_backend_preconfigured(build_tls_config(Some(pin.clone()))?.0),
            None => builder,
        })
    }

    /// Turns a connection error caused by the server's certificate into the trust prompt's error. The certificate is
    /// read with a second handshake that sends nothing.
    pub(crate) async fn explain(&self, error: String) -> String {
        let Some((host, port)) = &self.server else {
            return error;
        };
        if !error.to_ascii_lowercase().contains("certificate") {
            return error;
        }
        let Ok((config, rejected)) = build_tls_config(self.pin.clone()) else {
            return error;
        };
        let probe = reqwest::Client::builder()
            .tls_backend_preconfigured(config)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(crate::net::CONNECT_TIMEOUT)
            .timeout(crate::net::CONNECT_TIMEOUT)
            .build();
        if let Ok(client) = probe {
            let _ = client
                .head(format!("https://{}/", crate::ftp::format_addr(host, *port)))
                .send()
                .await;
        }
        let cert = rejected.lock().unwrap().take();
        match cert {
            Some(cert) => untrusted_err(host, *port, &cert, self.pin.as_deref()),
            None => error,
        }
    }
}

/// `err.ftp.certUntrusted` with what the trust prompt shows; a `previous` pin means the certificate changed.
pub(crate) fn untrusted_err(
    host: &str,
    port: u16,
    cert: &RejectedCert,
    previous: Option<&str>,
) -> String {
    crate::err!(
        "err.ftp.certUntrusted",
        host = host.trim_matches(['[', ']']),
        port = port,
        fingerprint = cert.fingerprint,
        reason = cert.reason,
        previous = previous.unwrap_or(""),
    )
}

/// Vault key of a pinned certificate: `host:port` / `[v6]:port`, lowercase.
pub(crate) fn cert_pin_key(host: &str, port: u16) -> String {
    crate::ftp::format_addr(&host.trim_matches(['[', ']']).to_ascii_lowercase(), port)
}

/// The fingerprint pinned under a vault key; a locked vault has no pins (only CA-valid certificates pass).
pub(crate) async fn cert_pin(key: String) -> Option<String> {
    tokio::task::spawn_blocking(move || crate::vault::read(|d| Ok(d.ftp_certs.get(&key).cloned())))
        .await
        .ok()?
        .ok()?
}

/// Stores a trusted certificate fingerprint under a vault key (replaces an older pin).
pub(crate) async fn pin_cert(key: String, fingerprint: String) -> CmdResult<()> {
    tokio::task::spawn_blocking(move || {
        crate::vault::update(|d| {
            d.ftp_certs.insert(key, fingerprint);
            Ok(())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    // Test certificates (P-256, valid until 2126): a CA, a `localhost` server certificate it issued and a
    // self-signed `localhost` certificate (what a MITM or a home server presents).
    const TEST_CA: &str = "-----BEGIN CERTIFICATE-----
MIIBlDCCATugAwIBAgIUBK4HXd9SSEiKuorIRhwKJka4fegwCgYIKoZIzj0EAwIw
FzEVMBMGA1UEAwwMWEFYQSBUZXN0IENBMCAXDTI2MTIxMTA2NTMzNFoYDzIxMjYx
MTE3MDY1MzM0WjAXMRUwEwYDVQQDDAxYQVhBIFRlc3QgQ0EwWTATBgcqhkjOPQIB
BggqhkjOPQMBBwNCAASq+QKeSuhaqkNgxx+iU+h/hgPCJpeVU4llQByObWkJbhkh
afbYccI7R5NQXy8wYHHbqziXef8tmfakCw4BSd88o2MwYTAdBgNVHQ4EFgQUp4r6
duM5BDsRBMb5G8vUfaJqnRcwHwYDVR0jBBgwFoAUp4r6duM5BDsRBMb5G8vUfaJq
nRcwDwYDVR0TAQH/BAUwAwEB/zAOBgNVHQ8BAf8EBAMCAgQwCgYIKoZIzj0EAwID
RwAwRAIgfI4uQEpK+yRzSsyKGyeVqH8xRK+VfrAZbY6yDuQHk4ICIBlLmFmUJ1kc
R79yipf8A6kg18AhuomSXaZ+oE4UDGzq
-----END CERTIFICATE-----";
    const TEST_CA_LEAF: &str = "-----BEGIN CERTIFICATE-----
MIIBpzCCAU2gAwIBAgIUaeoipAKBlXYnaXK+r7CbQXVM0wswCgYIKoZIzj0EAwIw
FzEVMBMGA1UEAwwMWEFYQSBUZXN0IENBMCAXDTI2MTIxMTA2NTMzNFoYDzIxMjYx
MTE3MDY1MzM0WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggq
hkjOPQMBBwNCAATEj8MdZQzA+7QCn0fSx/jK/TF+1JT2MHPwkXn/Ji3Ow6tAskFW
RWgnTPXyuq6I0djxT7H0u1B1Zw8SNA0h2rd4o3gwdjAUBgNVHREEDTALgglsb2Nh
bGhvc3QwCQYDVR0TBAIwADATBgNVHSUEDDAKBggrBgEFBQcDATAdBgNVHQ4EFgQU
nowdshGZUigKgQSoO5XXa5WsJ84wHwYDVR0jBBgwFoAUp4r6duM5BDsRBMb5G8vU
faJqnRcwCgYIKoZIzj0EAwIDSAAwRQIgGFTqBdyaiuousGR68BgyxA+vlohD6Hpk
Cx7c5Ab8aoMCIQDGb/AmNdunLJnqicGYT46LQxQHnlRfQZLJlpPSXKJqKg==
-----END CERTIFICATE-----";
    const TEST_SELF_SIGNED: &str = "-----BEGIN CERTIFICATE-----
MIIBlDCCATugAwIBAgIUSVzSLyd/FQKUn5Ly9Em8amySXYIwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTIxMTA2NTMzNFoYDzIxMjYxMTE3
MDY1MzM0WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAAT8Y5g4DVLZ528kFx+osRAkuXr7U4TuR48oI8RDF82+LjY8ZAbx+i3O
j7Mb34qyWaVH8ix2DNlF/YnubjI/qswLo2kwZzAdBgNVHQ4EFgQUb0mMARJgl+Rk
nhYohwm/qgV0I/MwHwYDVR0jBBgwFoAUb0mMARJgl+RknhYohwm/qgV0I/MwDwYD
VR0TAQH/BAUwAwEB/zAUBgNVHREEDTALgglsb2NhbGhvc3QwCgYIKoZIzj0EAwID
RwAwRAIgdN2jPClbOPfXulsPO2gxCwVKdX9L/xVuiB9fFLAGJqsCIFoWnOZuSiHc
y5AYhbbMqggzYhaK4n2wMGYVIS7OQ5dB
-----END CERTIFICATE-----";

    /// Against a real server: `openssl s_server -www` with a self-signed certificate, its port in XAXA_TLS_PORT.
    #[tokio::test]
    #[ignore = "needs a TLS server"]
    async fn a_refused_https_certificate_asks_for_trust_and_a_pinned_one_connects() {
        let port = std::env::var("XAXA_TLS_PORT").unwrap().parse().unwrap();
        let get = async |pin: Option<String>| {
            let trust = HttpTrust {
                server: Some(("localhost".into(), port)),
                pin,
            };
            let client = trust.client_builder().unwrap().build().unwrap();
            let sent = client
                .get(format!("https://localhost:{port}/"))
                .send()
                .await;
            match sent {
                Ok(_) => Ok(()),
                Err(e) => Err(trust.explain(crate::s3::net_err(e)).await),
            }
        };
        let error = get(None).await.unwrap_err();
        let json = error.strip_prefix("err.ftp.certUntrusted|").unwrap();
        let v: serde_json::Value = serde_json::from_str(json).unwrap();
        assert_eq!(v["previous"], "");
        get(Some(v["fingerprint"].as_str().unwrap().into()))
            .await
            .unwrap();
        let changed = get(Some("AB".into())).await.unwrap_err();
        assert!(changed.contains("\"previous\":\"AB\""), "{changed}");
    }

    fn pem(s: &str) -> CertificateDer<'static> {
        use rustls::pki_types::pem::PemObject;
        CertificateDer::from_pem_slice(s.as_bytes()).unwrap()
    }

    /// The verifier with the test CA as the only root (or no roots at all).
    fn test_verifier(with_ca: bool, pin: Option<String>) -> PinnedCertVerifier {
        let mut v = pinned_verifier(pin);
        v.webpki = with_ca.then(|| {
            let mut roots = RootCertStore::empty();
            roots.add(pem(TEST_CA)).unwrap();
            WebPkiServerVerifier::builder_with_provider(Arc::new(roots), v.provider.clone())
                .build()
                .unwrap()
        });
        v
    }

    fn verify(v: &PinnedCertVerifier, cert: &str, name: &'static str) -> bool {
        let name = ServerName::try_from(name).unwrap();
        v.verify_server_cert(&pem(cert), &[], &name, &[], UnixTime::now())
            .is_ok()
    }

    #[test]
    fn pinned_verifier_accepts_ca_certs_and_only_the_pinned_one_otherwise() {
        let self_fp = cert_fingerprint(&pem(TEST_SELF_SIGNED));
        let leaf_fp = cert_fingerprint(&pem(TEST_CA_LEAF));
        assert!(is_cert_fingerprint(&self_fp) && is_cert_fingerprint(&leaf_fp));
        assert_ne!(self_fp, leaf_fp);

        // A CA-issued certificate passes webpki: no pin needed, nothing reported.
        let v = test_verifier(true, None);
        assert!(verify(&v, TEST_CA_LEAF, "localhost"));
        assert_eq!(*v.rejected.lock().unwrap(), None);

        // Self-signed without a pin: refused, its fingerprint reported for the trust prompt.
        assert!(!verify(&v, TEST_SELF_SIGNED, "localhost"));
        let rejected = v.rejected.lock().unwrap().take().unwrap();
        assert_eq!(rejected.fingerprint, self_fp);

        // Pinned: exactly that certificate is accepted.
        let v = test_verifier(true, Some(self_fp.clone()));
        assert!(verify(&v, TEST_SELF_SIGNED, "localhost"));
        // Another certificate (here a valid one for a different name) is refused despite the pin.
        assert!(!verify(&v, TEST_CA_LEAF, "ftp.example.com"));
        assert_eq!(
            v.rejected.lock().unwrap().take(),
            Some(RejectedCert {
                fingerprint: leaf_fp.clone(),
                reason: "hostname"
            })
        );

        // No system roots: every certificate needs its pin.
        let v = test_verifier(false, Some(leaf_fp.clone()));
        assert!(verify(&v, TEST_CA_LEAF, "ftp.example.com"));
        assert!(!verify(&v, TEST_SELF_SIGNED, "localhost"));
        assert_eq!(
            v.rejected.lock().unwrap().take().map(|r| r.reason),
            Some("unknownCa")
        );
    }

    #[test]
    fn cert_pin_key_and_fingerprint_format() {
        assert_eq!(cert_pin_key("FTP.Example.com", 990), "ftp.example.com:990");
        assert_eq!(cert_pin_key("[::1]", 21), "[::1]:21");
        assert_eq!(cert_pin_key("::1", 21), "[::1]:21");
        let fp = cert_fingerprint(b"x");
        assert_eq!(fp.len(), 95);
        assert!(is_cert_fingerprint(&fp));
        assert!(!is_cert_fingerprint(&fp.to_lowercase()));
        assert!(!is_cert_fingerprint(&fp[3..]));
        assert!(!is_cert_fingerprint(&fp.replace(':', "-")));
    }

    #[test]
    fn tls_config_enables_session_resumption_for_system_and_pinned_paths() {
        let self_fp = cert_fingerprint(&pem(TEST_SELF_SIGNED));
        let disabled = format!("{:?}", rustls::client::Resumption::disabled());
        for pin in [None, Some(self_fp)] {
            let (config, _rejected) = build_tls_config(pin.clone()).expect("TLS config builds");
            let resumption_dbg = format!("{:?}", config.resumption);
            assert_ne!(resumption_dbg, disabled);
            assert!(
                resumption_dbg.contains("SessionIdOrTickets"),
                "expected TLS 1.2 session resumption enabled, got {resumption_dbg}"
            );
            let server_name = ServerName::try_from("localhost").unwrap();
            assert!(rustls::ClientConnection::new(Arc::new(config), server_name).is_ok());
        }
    }
}
