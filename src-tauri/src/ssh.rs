//! SSH connections: host key verification (known_hosts in the vault), authentication
//! (password / key / agent / keyboard-interactive, 2FA), multi-level ProxyJump and shell channels.
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use russh::client::{
    self, AuthResult, DisconnectReason, KeyboardInteractiveAuthResponse, Msg, Prompt,
};
use russh::keys::agent::AgentIdentity;
use russh::keys::agent::client::{AgentClient, AgentStream};
use russh::keys::{
    Certificate, HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate,
};
use russh::{ChannelMsg, ChannelReadHalf, ChannelWriteHalf, Disconnect, MethodKind, MethodSet};
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};
use zeroize::{Zeroize, Zeroizing};

use crate::profiles::{self, AuthMethod, Protocol, ProxyConfig, ProxyKind};
use crate::term::{self, TermHandle, Terminals};
use crate::types::CmdResult;
use crate::{external_edit, forward, secrets, sftp, stats, vault, x11};

// In (e2e) tests, timeout/keepalive/2FA wait scenarios finish within seconds.
#[cfg(not(test))]
const CONNECT_TIMEOUT: Duration = crate::net::CONNECT_TIMEOUT;
#[cfg(test)]
const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
/// For a shell or SFTP channel once signed in: the first login of a new Windows user took OpenSSH's own client 18 s.
#[cfg(not(test))]
const CHANNEL_TIMEOUT: Duration = Duration::from_secs(60);
#[cfg(test)]
const CHANNEL_TIMEOUT: Duration = Duration::from_secs(6);
#[cfg(not(test))]
const KEEPALIVE: Duration = Duration::from_secs(30);
#[cfg(test)]
const KEEPALIVE: Duration = Duration::from_secs(1);
/// A ping unanswered this long after sleep/network change means the connection is dead (keepalive alone takes minutes).
#[cfg(not(test))]
const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
#[cfg(test)]
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
/// Time for a login a ProxyCommand asks for in the browser.
#[cfg(not(test))]
const PROXY_COMMAND_TIMEOUT: Duration = Duration::from_secs(120);
#[cfg(test)]
const PROXY_COMMAND_TIMEOUT: Duration = Duration::from_secs(5);
/// Disconnect only queues a message, but the queue may be full when the network hangs.
const DISCONNECT_TIMEOUT: Duration = Duration::from_secs(1);
/// russh's default key exchange order plus ECDH-NIST, which OpenSSH also offers by default and network gear (Cisco,
/// HP/Aruba) often needs; placed after curve25519 as in OpenSSH. DH groups 15-18, which russh 0.67 stopped offering
/// because they cost a server much CPU, stay for hardened servers without elliptic curves. SHA-1 key exchanges stay
/// disabled.
const KEX_ORDER: &[russh::kex::Name] = &[
    russh::kex::MLKEM768X25519_SHA256,
    russh::kex::CURVE25519,
    russh::kex::CURVE25519_PRE_RFC_8731,
    russh::kex::ECDH_SHA2_NISTP256,
    russh::kex::ECDH_SHA2_NISTP384,
    russh::kex::ECDH_SHA2_NISTP521,
    russh::kex::DH_GEX_SHA256,
    russh::kex::DH_G18_SHA512,
    russh::kex::DH_G17_SHA512,
    russh::kex::DH_G16_SHA512,
    russh::kex::DH_G15_SHA512,
    russh::kex::DH_G14_SHA256,
    russh::kex::EXTENSION_SUPPORT_AS_CLIENT,
    russh::kex::EXTENSION_SUPPORT_AS_SERVER,
    russh::kex::EXTENSION_OPENSSH_STRICT_KEX_AS_CLIENT,
    russh::kex::EXTENSION_OPENSSH_STRICT_KEX_AS_SERVER,
];
/// russh's default cipher set with AES-256-GCM ahead of ChaCha20-Poly1305: with hardware AES it measured
/// 2090 vs 682 MB/s (benchmarks/findings/03-ssh.md). Other targets keep russh's ChaCha-first default.
#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
const CIPHER_ORDER: &[russh::cipher::Name] = &[
    russh::cipher::AES_256_GCM,
    russh::cipher::CHACHA20_POLY1305,
    russh::cipher::AES_256_CTR,
    russh::cipher::AES_192_CTR,
    russh::cipher::AES_128_CTR,
];
/// How long interactive login (2FA) waits for the user's answer; when it expires, the half-open session is closed.
#[cfg(not(test))]
const AUTH_TIMEOUT: Duration = Duration::from_secs(180);
#[cfg(test)]
const AUTH_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_KI_ROUNDS: usize = 10;
const MAX_PENDING_KEYS: usize = 64;

const HOP_JUMP: &str = "jump";
const HOP_TARGET: &str = "target";
/// HTTP 407 or a rejected SOCKS5 username/password
const PROXY_AUTH: &str = "err.ssh.proxyAuth";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectRequest {
    #[serde(default)]
    automatic_reconnect: bool,
    host: String,
    port: u32,
    username: String,
    auth: AuthMethod,
    key_path: Option<String>,
    profile_id: Option<String>,
    secret: Option<String>,
    save_secret: bool,
    #[serde(default)]
    jump_profile_id: Option<String>,
    /// Secrets of jump hosts by profile id (each hop of a multi-hop chain may need its own)
    #[serde(default)]
    jump_secrets: std::collections::HashMap<String, String>,
    #[serde(default)]
    forward_agent: bool,
    /// X11 forwarding (-X), trusted (-Y) only together with it
    #[serde(default)]
    forward_x11: bool,
    #[serde(default)]
    forward_x11_trusted: bool,
    /// X display from the app settings, used when DISPLAY is not set
    #[serde(default)]
    x11_display: Option<String>,
    #[serde(default)]
    keepalive_secs: Option<u16>,
    #[serde(default)]
    compression: bool,
    #[serde(default)]
    conservative_sftp: bool,
    #[serde(default)]
    sftp_lanes: Option<u8>,
    #[serde(default)]
    cert_path: Option<String>,
    #[serde(default)]
    proxy: Option<ProxyConfig>,
    /// Custom SSH ProxyCommand (e.g. `cloudflared access ssh --hostname %h`, `nc %h %p`)
    #[serde(default)]
    proxy_command: Option<String>,
    /// Proxy password for the hop that connects directly (the outermost jump host, else the target)
    #[serde(default)]
    proxy_secret: Option<String>,
    /// Save `proxy_secret` to the target profile after a successful login (only without jump hosts)
    #[serde(default)]
    save_proxy_secret: bool,
    /// Never set by the frontend, see `Conn::broker_owned`.
    #[serde(skip)]
    broker_owned: bool,
}

impl Drop for ConnectRequest {
    fn drop(&mut self) {
        self.secret.zeroize();
        self.proxy_secret.zeroize();
        self.jump_secrets.values_mut().for_each(Zeroize::zeroize);
    }
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum ConnectResult {
    #[serde(rename_all = "camelCase")]
    Connected {
        conn_id: String,
        /// Problems that did not stop the login (error keys, e.g. a bad X display); shown once per connect.
        #[serde(skip_serializing_if = "Vec::is_empty")]
        warnings: Vec<String>,
        /// Negotiated key exchange of the target, e.g. `mlkem768x25519-sha256`.
        #[serde(skip_serializing_if = "Option::is_none")]
        kex: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    HostKeyUnknown {
        host: String,
        port: u16,
        algorithm: String,
        fingerprint: String,
        /// Which hop presented the key: "jump" or "target"
        hop: &'static str,
        /// Profile id of the jump host (hop == "jump")
        #[serde(skip_serializing_if = "Option::is_none")]
        jump_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    HostKeyChanged {
        host: String,
        port: u16,
        algorithm: String,
        fingerprint: String,
        previous_fingerprint: String,
        hop: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        jump_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    NeedSecret {
        kind: &'static str,
        hop: &'static str,
        /// Profile id of the jump host that asks (hop == "jump")
        #[serde(skip_serializing_if = "Option::is_none")]
        jump_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    AuthFailed {
        message: String,
        hop: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        jump_id: Option<String>,
    },
    /// The server asks questions via keyboard-interactive (e.g. OTP); answer with `ssh_auth_respond`.
    #[serde(rename_all = "camelCase")]
    NeedInteractive {
        pending_id: String,
        hop: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        jump_id: Option<String>,
        name: String,
        instructions: String,
        prompts: Vec<InteractivePrompt>,
    },
}

#[derive(Serialize)]
pub struct InteractivePrompt {
    text: String,
    echo: bool,
}

/// The side of the connection flow waiting for the result (an ssh_connect or ssh_auth_respond call).
type Reply = oneshot::Sender<CmdResult<ConnectResult>>;
/// Passes the user's answers and where to send the next result to a pending login.
type AuthWaiter = oneshot::Sender<(Zeroizing<Vec<String>>, Reply)>;

pub(crate) type SshHandle = client::Handle<Client>;

/// Registered connection: other modules only use the target session.
struct Conn {
    profile_id: Option<String>,
    /// Hops it was opened through, outermost first, the target last.
    route: Vec<HopAddr>,
    /// Opened by the agent broker: it can be closed at any time and never counts as a user's tab.
    broker_owned: bool,
    conservative_sftp: bool,
    sftp_lanes: usize,
    target: Arc<SshHandle>,
    /// Jump hosts from outermost to innermost (closed in reverse order).
    jumps: Vec<Arc<SshHandle>>,
    forward_agent: bool,
    x11: Option<Arc<x11::X11>>,
    /// Large downloads running now (`WideWindow`), read by the connection's `Socket`
    downloads: Arc<AtomicUsize>,
    /// Bytes read from the target's connection (`Link`)
    received: Arc<AtomicU64>,
}

/// About what Windows uses on its own (256 KiB); a set size does not grow again.
#[cfg(windows)]
const NARROW_WINDOW: usize = 256 * 1024;

/// Widens the receive window of the connection while a large download holds it.
pub(crate) struct WideWindow(Arc<AtomicUsize>);

impl WideWindow {
    pub(crate) fn new(downloads: &Arc<AtomicUsize>) -> Self {
        downloads.fetch_add(1, Ordering::Relaxed);
        Self(downloads.clone())
    }
}

impl Drop for WideWindow {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

/// The TCP stream of a connection. On Windows its receive window is wide only while large downloads run: terminal output
/// that fills a wide window is still shown after Ctrl+C. The size changes on the next read, so russh stays the only
/// owner of the socket and closes it as before.
struct Socket {
    stream: TcpStream,
    downloads: Arc<AtomicUsize>,
    wide: bool,
}

impl Socket {
    fn fit_window(&mut self) {
        let wide = self.downloads.load(Ordering::Relaxed) > 0;
        if wide == self.wide {
            return;
        }
        self.wide = wide;
        if wide {
            crate::net::widen_receive_window(&self.stream);
        } else {
            #[cfg(windows)]
            let _ = socket2::SockRef::from(&self.stream).set_recv_buffer_size(NARROW_WINDOW);
        }
    }
}

impl AsyncRead for Socket {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        self.fit_window();
        Pin::new(&mut self.stream).poll_read(cx, buf)
    }
}

impl AsyncWrite for Socket {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.stream).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.stream).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.stream).poll_shutdown(cx)
    }
}

/// What russh reads a connection from: counts the bytes for `ssh_probe`, and fails once the connect was given up,
/// because during the key exchange russh does not notice that nobody waits for it any more.
struct Link<S> {
    stream: S,
    received: Arc<AtomicU64>,
    /// Until the connect is done; closed without a value if it was given up.
    connecting: Option<oneshot::Receiver<()>>,
}

impl<S: AsyncRead + Unpin> AsyncRead for Link<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        if let Some(done) = &mut self.connecting
            && let Poll::Ready(done) = Pin::new(done).poll(cx)
        {
            self.connecting = None;
            if done.is_err() {
                return Poll::Ready(Err(std::io::ErrorKind::TimedOut.into()));
            }
        }
        let before = buf.filled().len();
        let read = Pin::new(&mut self.stream).poll_read(cx, buf);
        let count = buf.filled().len() - before;
        self.received.fetch_add(count as u64, Ordering::Relaxed);
        read
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Link<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.stream).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.stream).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.stream).poll_shutdown(cx)
    }
}

impl Conn {
    /// The target is closed first, then the jump hosts from inner to outer.
    async fn disconnect(self) {
        let _ = self
            .target
            .disconnect(Disconnect::ByApplication, "", "en")
            .await;
        for j in self.jumps.into_iter().rev() {
            let _ = j.disconnect(Disconnect::ByApplication, "", "en").await;
        }
    }
}

type PendingKey = (String, u16, String);
type PendingMap = HashMap<PendingKey, (u64, PublicKey)>;

#[derive(Default)]
pub struct SshState {
    cancel_reconnects: tokio::sync::Notify,
    conns: Mutex<HashMap<String, Conn>>,
    /// Not-yet-trusted keys seen in recent connection attempts: (host, port, fingerprint) → (sequence, key).
    pending: Mutex<PendingMap>,
    /// Keys trusted only until the app quits ("Connect once"), in known_hosts format; never written to the vault.
    session_keys: Mutex<String>,
    pending_seq: AtomicU64,
    /// Interactive logins waiting for the user's answer: wait id → channel to the flow.
    auth_waiters: Mutex<HashMap<String, AuthWaiter>>,
    sign_request: Mutex<Option<(String, oneshot::Sender<bool>)>>,
    /// Signature requests are shown one at a time; parallel ones (several `git` calls on the server) wait here.
    sign_turn: tokio::sync::Mutex<()>,
}

impl SshState {
    pub(crate) fn sftp_lanes(&self, id: &str) -> usize {
        self.conns
            .lock()
            .unwrap()
            .get(id)
            .map_or(1, |c| c.sftp_lanes)
    }

    pub(crate) fn conservative_sftp(&self, id: &str) -> bool {
        self.conns
            .lock()
            .unwrap()
            .get(id)
            .is_some_and(|c| c.conservative_sftp)
    }

    /// Hold the result for as long as a large download runs on the connection.
    pub(crate) fn wide_window(&self, id: &str) -> Option<WideWindow> {
        self.downloads(id).as_ref().map(WideWindow::new)
    }

    pub(crate) fn downloads(&self, id: &str) -> Option<Arc<AtomicUsize>> {
        Some(self.conns.lock().unwrap().get(id)?.downloads.clone())
    }

    fn received(&self, id: &str) -> u64 {
        let conns = self.conns.lock().unwrap();
        conns
            .get(id)
            .map_or(0, |c| c.received.load(Ordering::Relaxed))
    }

    pub(crate) fn handle(&self, conn_id: &str) -> CmdResult<Arc<SshHandle>> {
        self.conns
            .lock()
            .unwrap()
            .get(conn_id)
            .map(|c| c.target.clone())
            .ok_or_else(|| "err.ssh.notFound".to_string())
    }

    /// A live connection of a user's tab for `profile_id` that still leads where the profile points (`route`).
    pub(crate) fn find_live_tab_by_profile(
        &self,
        profile_id: &str,
        route: &[HopAddr],
    ) -> Option<(String, Arc<SshHandle>)> {
        let map = self.conns.lock().unwrap();
        map.iter()
            .find(|(_, c)| {
                !c.broker_owned
                    && c.profile_id.as_deref() == Some(profile_id)
                    && !c.target.is_closed()
                    && same_route(route, &c.route)
            })
            .map(|(id, c)| (id.clone(), c.target.clone()))
    }

    /// Returns all profile IDs that currently have at least one non-closed SSH connection.
    pub(crate) fn live_profile_ids(&self) -> std::collections::HashSet<String> {
        let map = self.conns.lock().unwrap();
        map.values()
            .filter(|c| !c.target.is_closed())
            .filter_map(|c| c.profile_id.clone())
            .collect()
    }

    /// Forgets the "Connect once" trust: it belongs to the unlocked vault's session, not to whoever unlocks next.
    pub(crate) fn forget_session_keys(&self) {
        self.session_keys.lock().unwrap().clear();
    }

    /// Called on app exit (outside tokio, main thread): servers are notified of a clean disconnect;
    /// if the network hangs, exit is delayed by at most 1 s.
    pub fn drop_all(app: &AppHandle) {
        let ids: Vec<String> = app
            .state::<SshState>()
            .conns
            .lock()
            .unwrap()
            .keys()
            .cloned()
            .collect();
        let conns: Vec<Conn> = ids
            .iter()
            .filter_map(|id| close_conn(app, id, None))
            .collect();
        if conns.is_empty() {
            return;
        }
        tauri::async_runtime::block_on(async {
            // In parallel: one hung connection must not use up the others' time.
            let mut all = tokio::task::JoinSet::new();
            for c in conns {
                all.spawn(c.disconnect());
            }
            let _ = tokio::time::timeout(DISCONNECT_TIMEOUT, all.join_all()).await;
        });
    }

    fn insert_pending(&self, key_id: PendingKey, key: PublicKey) {
        let seq = self.pending_seq.fetch_add(1, Ordering::Relaxed);
        let mut pending = self.pending.lock().unwrap();
        if !pending.contains_key(&key_id)
            && pending.len() >= MAX_PENDING_KEYS
            && let Some(oldest) = pending
                .iter()
                .min_by_key(|(_, (s, _))| *s)
                .map(|(k, _)| k.clone())
        {
            pending.remove(&oldest);
        }
        pending.insert(key_id, (seq, key));
    }
}

// ---------- known_hosts ----------

/// OpenSSH format: ports other than 22 as `[host]:port` (lowercase).
fn host_pattern(host: &str, port: u16) -> String {
    let host = host.to_ascii_lowercase();
    if port == 22 {
        host
    } else {
        format!("[{host}]:{port}")
    }
}

/// Matches an OpenSSH `|1|base64_salt|base64_hash` hashed known_hosts entry (HMAC-SHA1).
pub(crate) fn matches_hashed_host(entry: &str, pattern: &str) -> bool {
    let Some(rest) = entry.strip_prefix("|1|") else {
        return false;
    };
    let Some((salt_b64, hash_b64)) = rest.split_once('|') else {
        return false;
    };
    let (Some(salt), Some(expected)) = (b64_decode(salt_b64), b64_decode(hash_b64)) else {
        return false;
    };
    if expected.len() != 20 {
        return false;
    }
    let digest = crate::totp::hmac_sha1(&salt, pattern.as_bytes());
    digest
        .iter()
        .zip(expected.iter())
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

fn b64_decode(s: &str) -> Option<Vec<u8>> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() * 3 / 4);
    let mut buf = 0u32;
    let mut bits = 0u32;
    for &b in bytes {
        if b == b'=' {
            break;
        }
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        buf = (buf << 6) | u32::from(val);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
        }
    }
    Some(out)
}

pub(crate) fn host_token_matches(token: &str, pattern: &str) -> bool {
    if token.starts_with('|') {
        matches_hashed_host(token, pattern)
    } else {
        token.eq_ignore_ascii_case(pattern)
    }
}

fn line_hosts(line: &str) -> Option<&str> {
    let hosts = line.split_whitespace().next()?;
    (!hosts.starts_with('#') && !hosts.starts_with('@')).then_some(hosts)
}

/// OpenSSH host list matching: comma-separated glob patterns (`*`, `?`), `!` negation, hashed tokens.
fn host_list_matches(hosts: &str, pattern: &str) -> bool {
    let mut matched = false;
    for entry in hosts.split(',') {
        let (negated, token) = match entry.strip_prefix('!') {
            Some(token) => (true, token),
            None => (false, entry),
        };
        let hit = if token.starts_with('|') {
            matches_hashed_host(token, pattern)
        } else {
            crate::sshconfig::glob(&token.to_ascii_lowercase(), pattern)
        };
        if hit {
            if negated {
                return false;
            }
            matched = true;
        }
    }
    matched
}

#[cfg(all(test, not(target_os = "macos")))]
fn line_matches(line: &str, pattern: &str) -> bool {
    line_hosts(line).is_some_and(|hosts| hosts.split(',').any(|h| host_token_matches(h, pattern)))
}

/// Whether a known_hosts line's host list (glob/negation included) currently covers `pattern`.
fn line_covers_host(line: &str, pattern: &str) -> bool {
    line_hosts(line).is_some_and(|hosts| host_list_matches(hosts, pattern))
}

/// Keys stored in the text for this host:port; unreadable lines are skipped.
fn stored_keys(text: &str, host: &str, port: u16) -> Vec<PublicKey> {
    let pattern = host_pattern(host, port);
    text.lines()
        .filter(|l| line_hosts(l).is_some_and(|h| host_list_matches(h, &pattern)))
        .filter_map(|l| {
            let mut f = l.split_whitespace().skip(1);
            let (algo, b64) = (f.next()?, f.next()?);
            PublicKey::from_openssh(&format!("{algo} {b64}")).ok()
        })
        .collect()
}

fn marked_keys(text: &str, marker: &str, host: &str, port: u16) -> Vec<PublicKey> {
    let pattern = host_pattern(host, port);
    text.lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            if fields.next()? != marker || !host_list_matches(fields.next()?, &pattern) {
                return None;
            }
            PublicKey::from_openssh(&format!("{} {}", fields.next()?, fields.next()?)).ok()
        })
        .collect()
}

fn revoked_keys(text: &str, host: &str, port: u16) -> Vec<PublicKey> {
    marked_keys(text, "@revoked", host, port)
}

impl KnownHosts {
    fn authorities(&self, host: &str, port: u16) -> Vec<PublicKey> {
        [&self.vault, &self.user]
            .into_iter()
            .flat_map(|text| marked_keys(text, "@cert-authority", host, port))
            .collect()
    }

    fn trusts_certificate(&self, host: &str, port: u16, cert: &Certificate) -> bool {
        if !cert.cert_type().is_host()
            || !cert.critical_options().is_empty()
            || !cert
                .valid_principals()
                .iter()
                .any(|name| name.eq_ignore_ascii_case(host))
        {
            return false;
        }
        for text in [&self.vault, &self.user] {
            if revoked_keys(text, host, port).iter().any(|key| {
                key.key_data() == cert.public_key() || key.key_data() == cert.signature_key()
            }) {
                return false;
            }
        }
        let fingerprints: Vec<_> = self
            .authorities(host, port)
            .iter()
            .map(|key| key.fingerprint(HashAlg::Sha256))
            .collect();
        cert.validate(&fingerprints).is_ok()
    }
}

#[derive(Debug, PartialEq)]
enum HostStatus {
    Trusted,
    Unknown,
    Changed(String),
}

fn classify(stored: &[PublicKey], key: &PublicKey) -> HostStatus {
    if stored.iter().any(|k| k.key_data() == key.key_data()) {
        HostStatus::Trusted
    } else if let Some(prev) = stored
        .iter()
        .find(|k| k.algorithm() == key.algorithm())
        .or_else(|| stored.first())
    {
        HostStatus::Changed(fingerprint(prev))
    } else {
        HostStatus::Unknown
    }
}

/// The known_hosts texts used in one connection attempt.
#[derive(Clone)]
struct KnownHosts {
    vault: Arc<str>,
    /// The user's ~/.ssh/known_hosts file (read-only); empty if missing.
    user: Arc<str>,
    /// Keys trusted for this app session only (SshState::session_keys).
    session: Arc<str>,
}

/// The file is read async: the tokio thread does not block on disk.
/// Err: the file exists but cannot be read; the message is shown to the user.
async fn user_known_hosts(app: &AppHandle) -> Result<Arc<str>, String> {
    // On Windows dirs::home_dir() uses SHGetKnownFolderPath instead of USERPROFILE/HOME; tests support
    // XAXA_TEST_HOME so the e2e test does not touch the user's real ~/.ssh/known_hosts.
    #[cfg(test)]
    let home = std::env::var_os("XAXA_TEST_HOME")
        .map(PathBuf::from)
        .or_else(|| app.path().home_dir().ok());
    #[cfg(not(test))]
    let home = app.path().home_dir().ok();
    let Some(home) = home else {
        return Ok("".into());
    };
    read_known_hosts(&home.join(".ssh").join("known_hosts")).await
}

async fn read_known_hosts(path: &Path) -> Result<Arc<str>, String> {
    match tokio::fs::read(path).await {
        // Lossy: one stray byte (e.g. a Latin-1 comment) must not hide the other lines.
        Ok(bytes) => Ok(String::from_utf8_lossy(&bytes).into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok("".into()),
        Err(e) => Err(crate::err!("err.knownHosts.unreadable", error = e)),
    }
}

/// `@revoked` applies in both files.
fn is_revoked(vault_text: &str, user_text: &str, host: &str, port: u16, key: &PublicKey) -> bool {
    [vault_text, user_text].iter().any(|t| {
        revoked_keys(t, host, port)
            .iter()
            .any(|k| k.key_data() == key.key_data())
    })
}

/// The vault's known_hosts text; the user's ~/.ssh/known_hosts if the vault has no entry for this host.
fn host_status(
    vault_text: &str,
    user_text: &str,
    host: &str,
    port: u16,
    key: &PublicKey,
) -> HostStatus {
    if is_revoked(vault_text, user_text, host, port, key) {
        return HostStatus::Changed(fingerprint(key));
    }
    let stored = stored_keys(vault_text, host, port);
    if !stored.is_empty() {
        return classify(&stored, key);
    }
    classify(&stored_keys(user_text, host, port), key)
}

/// host_status, plus keys trusted for this app session; those count only when neither the vault nor
/// ~/.ssh/known_hosts knows the host, so they can never hide a changed or revoked key.
fn session_host_status(
    vault_text: &str,
    user_text: &str,
    session_text: &str,
    host: &str,
    port: u16,
    key: &PublicKey,
) -> HostStatus {
    match host_status(vault_text, user_text, host, port, key) {
        HostStatus::Unknown => classify(&stored_keys(session_text, host, port), key),
        status => status,
    }
}

/// Adds the key and returns the new text; with replace=true, old entries for this host:port are removed.
/// On multi-host lines (`h1,h2 key`) only the matching host is removed; the others' entries are kept.
fn add_known_host(
    old: &str,
    host: &str,
    port: u16,
    key: &PublicKey,
    replace: bool,
) -> CmdResult<String> {
    let pattern = host_pattern(host, port);
    let mut out = String::new();
    for line in old.lines() {
        if replace && line_covers_host(line, &pattern) {
            let Some((hosts, rest)) = line.trim_start().split_once(char::is_whitespace) else {
                continue;
            };
            let mut kept: Vec<String> = Vec::new();
            let mut wildcard = false;
            for entry in hosts.split(',') {
                if entry.starts_with('!') {
                    kept.push(entry.to_owned());
                } else if host_token_matches(entry, &pattern) {
                    // Exact/hashed entry for this host: remove it (a shared line keeps the other hosts).
                } else {
                    if !entry.starts_with('|')
                        && crate::sshconfig::glob(&entry.to_ascii_lowercase(), &pattern)
                    {
                        wildcard = true;
                    }
                    kept.push(entry.to_owned());
                }
            }
            // A wildcard covering this host cannot be narrowed: exclude it for this host only, so other
            // hosts keep matching while the old key is no longer trusted here.
            if wildcard {
                kept.push(format!("!{pattern}"));
            }
            if !kept.is_empty() {
                out.push_str(&format!("{} {rest}\n", kept.join(",")));
            }
            continue;
        }
        out.push_str(line);
        out.push('\n');
    }
    let entry = PublicKey::new(key.key_data().clone(), "")
        .to_openssh()
        .map_err(|e| crate::err!("err.knownHosts.write", error = e))?;
    out.push_str(&format!("{pattern} {entry}\n"));
    Ok(out)
}

fn fingerprint(key: &PublicKey) -> String {
    key.fingerprint(HashAlg::Sha256).to_string()
}

// ---------- client handler ----------

enum RejectedKey {
    Plain(PublicKey, Option<String>),
    Certificate,
}

pub(crate) struct Client {
    app: AppHandle,
    /// Id of the target connection (a jump host session closes the same id).
    conn_id: String,
    host: String,
    port: u16,
    /// known_hosts texts read once for this connection attempt.
    known_hosts: KnownHosts,
    is_jump: bool,
    forward_agent: bool,
    /// Set only on the target when X11 forwarding is on.
    x11: Option<Arc<x11::X11>>,
    /// Concurrent connection limit for remote port forwarding (-R).
    remote_fwd_sem: Arc<tokio::sync::Semaphore>,
    /// Signatures of the forwarded agent that may wait for the user at a time: a server must not queue up dialogs.
    sign_sem: Arc<tokio::sync::Semaphore>,
    /// Passed to ssh_connect if the key is rejected: (key, previous fingerprint if changed).
    rejected: Arc<Mutex<Option<RejectedKey>>>,
    /// Name of the negotiated key exchange (shown in the UI with a post-quantum marker).
    kex: Arc<Mutex<Option<String>>>,
}

impl client::Handler for Client {
    type Error = russh::Error;

    async fn kex_done(
        &mut self,
        _shared_secret: Option<&[u8]>,
        names: &russh::Names,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        *self.kex.lock().unwrap() = Some(names.kex.as_ref().to_string());
        Ok(())
    }

    async fn check_server_key(
        &mut self,
        key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let kh = &self.known_hosts;
        if let Some(cert) = key.certificate() {
            let trusted = kh.trusts_certificate(&self.host, self.port, cert);
            if !trusted {
                *self.rejected.lock().unwrap() = Some(RejectedKey::Certificate);
            }
            return Ok(trusted);
        }
        let key = key.public_key();
        let status = session_host_status(
            &kh.vault,
            &kh.user,
            &kh.session,
            &self.host,
            self.port,
            &key,
        );
        let previous = match status {
            HostStatus::Trusted => return Ok(true),
            HostStatus::Unknown => None,
            HostStatus::Changed(prev) => Some(prev),
        };
        *self.rejected.lock().unwrap() = Some(RejectedKey::Plain(key, previous));
        Ok(false)
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: russh::Channel<Msg>,
        connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: client::ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        if self.is_jump {
            reply
                .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        }
        let Ok(permit) = self.remote_fwd_sem.clone().try_acquire_owned() else {
            reply
                .reject(russh::ChannelOpenFailure::ResourceShortage)
                .await;
            return Ok(());
        };
        let app = self.app.clone();
        let conn_id = self.conn_id.clone();
        let connected_address = connected_address.to_string();
        tokio::spawn(async move {
            let _permit = permit;
            let target = app
                .state::<forward::ForwardState>()
                .lookup_remote_wait(&conn_id, &connected_address, connected_port)
                .await;
            let Some((dest_host, dest_port, mut cancel, traffic)) = target else {
                reply
                    .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
                    .await;
                return;
            };
            let conn = tokio::select! {
                biased;
                _ = async { let _ = cancel.wait_for(|closed| *closed).await; } => {
                    reply.reject(russh::ChannelOpenFailure::AdministrativelyProhibited).await;
                    return;
                }
                conn = tokio::time::timeout(
                    crate::net::CONNECT_TIMEOUT,
                    crate::net::connect(&dest_host, dest_port),
                ) => conn,
            };
            match conn {
                Ok(Ok(mut sock)) => {
                    let _ = sock.set_nodelay(true);
                    traffic.worked();
                    reply.accept().await;
                    let mut ch = channel.into_stream();
                    tokio::select! {
                        biased;
                        _ = cancel.wait_for(|closed| *closed) => {}
                        _ = forward::relay(&mut sock, &mut ch, &traffic) => {}
                    }
                }
                failed => {
                    match failed {
                        Ok(Err(e)) => traffic.failed(&dest_host, dest_port, e),
                        _ => traffic.failed(&dest_host, dest_port, "err.ssh.timeout"),
                    }
                    reply.reject(russh::ChannelOpenFailure::ConnectFailed).await;
                }
            }
        });
        Ok(())
    }

    async fn server_channel_open_agent_forward(
        &mut self,
        channel: russh::Channel<Msg>,
        reply: client::ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        // Security: agent forwarding is always rejected on jump hosts and when -A is off.
        if self.is_jump || !self.forward_agent {
            reply
                .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        }
        // A malicious server must not exhaust handles by opening unlimited agent channels (limit shared with -R).
        let Ok(permit) = self.remote_fwd_sem.clone().try_acquire_owned() else {
            reply
                .reject(russh::ChannelOpenFailure::ResourceShortage)
                .await;
            return Ok(());
        };
        let app = self.app.clone();
        let conn_id = self.conn_id.clone();
        let host = format!("{}:{}", self.host, self.port);
        let sign = self.sign_sem.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let agent_stream = tokio::time::timeout(Duration::from_secs(5), open_agent_stream())
                .await
                .ok()
                .flatten();
            let Some(mut agent) = agent_stream else {
                reply.reject(russh::ChannelOpenFailure::ConnectFailed).await;
                return;
            };
            reply.accept().await;
            let mut ch = channel.into_stream();
            let _ = forward_agent_frames(&app, &conn_id, &host, &sign, &mut agent, &mut ch).await;
        });
        Ok(())
    }

    async fn server_channel_open_x11(
        &mut self,
        channel: russh::Channel<Msg>,
        _originator_address: &str,
        _originator_port: u32,
        reply: client::ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        // Security: X11 channels are rejected unless this connection asked for X11 forwarding (never on jump hosts).
        let Some(x11) = self.x11.clone() else {
            reply
                .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        };
        let Ok(permit) = x11.channels.clone().try_acquire_owned() else {
            reply
                .reject(russh::ChannelOpenFailure::ResourceShortage)
                .await;
            return Ok(());
        };
        let (app, conn_id) = (self.app.clone(), self.conn_id.clone());
        tokio::spawn(async move {
            let _permit = permit;
            x11.serve(app, conn_id, channel, reply).await;
        });
        Ok(())
    }

    async fn disconnected(
        &mut self,
        reason: DisconnectReason<Self::Error>,
    ) -> Result<(), Self::Error> {
        let (msg, result) = match reason {
            DisconnectReason::ReceivedDisconnect(info) if !info.message.trim().is_empty() => (
                crate::err!("err.ssh.serverClosedMessage", message = info.message.trim()),
                Ok(()),
            ),
            DisconnectReason::ReceivedDisconnect(_) => ("err.ssh.serverClosed".into(), Ok(())),
            DisconnectReason::Error(e) => (crate::err!("err.ssh.lostError", error = e), Err(e)),
        };
        let msg = if self.is_jump {
            crate::err!("err.ssh.jumpLost", error = msg)
        } else {
            msg
        };
        if let Some(conn) = close_conn(&self.app, &self.conn_id, Some(msg)) {
            // The other hop is closed too; in a separate task so we do not wait on our own session loop.
            tokio::spawn(conn.disconnect());
        }
        result
    }
}

#[tauri::command]
pub fn ssh_sign_reply(state: State<'_, SshState>, id: String, allow: bool) {
    let mut pending = state.sign_request.lock().unwrap();
    if pending.as_ref().is_some_and(|(key, _)| *key == id)
        && let Some((_, sender)) = pending.take()
    {
        let _ = sender.send(allow);
    }
}

async fn approve_signature(app: &AppHandle, conn: &str, host: &str, fingerprint: &str) -> bool {
    let state = app.state::<SshState>();
    let _turn = state.sign_turn.lock().await;
    // The connection may have closed while this request waited for its turn.
    if state.handle(conn).is_err() {
        return false;
    }
    let id = uuid::Uuid::new_v4().to_string();
    let (tx, rx) = oneshot::channel();
    *state.sign_request.lock().unwrap() = Some((id.clone(), tx));
    let event = serde_json::json!({"id":id, "connId":conn, "host":host, "fingerprint":fingerprint});
    let approved = app.emit("ssh-sign", event).is_ok()
        && matches!(
            tokio::time::timeout(Duration::from_secs(60), rx).await,
            Ok(Ok(true))
        );
    ssh_sign_reply(app.state(), id, false);
    approved
}

async fn agent_frame(stream: &mut (impl tokio::io::AsyncRead + Unpin)) -> std::io::Result<Vec<u8>> {
    let size = stream.read_u32().await?;
    if !(1..=262144).contains(&size) {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    let mut data = vec![0; size as usize];
    stream.read_exact(&mut data).await?;
    Ok(data)
}

fn agent_string(data: &mut &[u8]) -> Option<Vec<u8>> {
    let size = u32::from_be_bytes(data.get(..4)?.try_into().ok()?) as usize;
    let (field, rest) = data.get(4..)?.split_at_checked(size)?;
    *data = rest;
    Some(field.to_vec())
}

fn signing_key(mut body: &[u8]) -> Option<String> {
    use sha2::{Digest, Sha256};
    let key = agent_string(&mut body)?;
    if key.is_empty() || agent_string(&mut body)?.is_empty() || body.len() != 4 {
        return None;
    }
    Some(format!(
        "SHA256:{}",
        base64::engine::general_purpose::STANDARD_NO_PAD.encode(Sha256::digest(key))
    ))
}

async fn forward_agent_frames(
    app: &AppHandle,
    conn: &str,
    host: &str,
    sign: &tokio::sync::Semaphore,
    agent: &mut (impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin),
    channel: &mut (impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin),
) -> std::io::Result<()> {
    loop {
        let request = agent_frame(channel).await?;
        let mut body = &request[1..];
        let allowed = match request[0] {
            11 => body.is_empty(),
            13 => match (signing_key(body), sign.try_acquire()) {
                (Some(key), Ok(_turn)) => tokio::select! {
                    allowed = approve_signature(app, conn, host, &key) => allowed,
                    // Clients wait for the answer before they send more: this is the end of the channel
                    _ = channel.read_u8() => return Err(std::io::ErrorKind::BrokenPipe.into()),
                },
                _ => false,
            },
            27 => agent_string(&mut body).as_deref() == Some(b"session-bind@openssh.com"),
            _ => false,
        };
        if !allowed || !crate::vault::is_unlocked() || app.state::<SshState>().handle(conn).is_err()
        {
            channel.write_all(&[0, 0, 0, 1, 5]).await?;
            continue;
        }
        agent.write_u32(request.len() as u32).await?;
        agent.write_all(&request).await?;
        agent.flush().await?;
        let response = agent_frame(agent).await?;
        channel.write_u32(response.len() as u32).await?;
        channel.write_all(&response).await?;
        channel.flush().await?;
    }
}

#[tokio::test]
async fn agent_rejects_invalid_lengths_and_truncated_signatures() {
    for n in [0_u32, 262145, u32::MAX] {
        assert!(agent_frame(&mut &n.to_be_bytes()[..]).await.is_err());
    }
    let body = b"\0\0\0\x01k\0\0\0\x01d\0\0\0\0";
    assert!(signing_key(body).unwrap().starts_with("SHA256:"));
    for n in 0..body.len() {
        assert!(signing_key(&body[..n]).is_none());
    }
}

#[cfg(unix)]
async fn open_agent_stream() -> Option<tokio::net::UnixStream> {
    match std::env::var("SSH_AUTH_SOCK") {
        Ok(sock) if !sock.is_empty() => tokio::net::UnixStream::connect(sock).await.ok(),
        _ => None,
    }
}

#[cfg(windows)]
fn windows_agent_pipe() -> String {
    match std::env::var("SSH_AUTH_SOCK") {
        Ok(p) if p.starts_with(r"\\.\pipe\") => p,
        _ => r"\\.\pipe\openssh-ssh-agent".into(),
    }
}

/// The agent may return pipe busy (ERROR_PIPE_BUSY) while serving another client: retried at short intervals
/// (total time bounded by the caller's timeout).
#[cfg(windows)]
async fn open_agent_stream() -> Option<tokio::net::windows::named_pipe::NamedPipeClient> {
    const ERROR_PIPE_BUSY: i32 = 231;
    let pipe = windows_agent_pipe();
    loop {
        match tokio::net::windows::named_pipe::ClientOptions::new().open(&pipe) {
            Ok(c) => return Some(c),
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(_) => return None,
        }
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct SshClosed<'a> {
    conn_id: &'a str,
    reason: Option<String>,
}

/// Unregisters the connection, releases SFTP/forwarding/stats/external edits and emits `ssh-closed` (on the first call only).
fn close_conn(app: &AppHandle, conn_id: &str, reason: Option<String>) -> Option<Conn> {
    let conn = app
        .state::<SshState>()
        .conns
        .lock()
        .unwrap()
        .remove(conn_id)?;
    sftp::drop_conn(&app.state::<sftp::SftpState>(), conn_id);
    forward::drop_conn(app, &app.state::<forward::ForwardState>(), conn_id);
    stats::drop_conn(&app.state::<stats::StatsState>(), conn_id);
    let edits = app.state::<external_edit::EditState>();
    match reason {
        Some(_) => external_edit::conn_lost(app, &edits, conn_id),
        None => external_edit::drop_conn(app, &edits, conn_id),
    }
    let _ = app.emit("ssh-closed", SshClosed { conn_id, reason });
    Some(conn)
}

// ---------- connection ----------

pub(crate) fn valid_host(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 255
        && !host
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || ",#*?![]@/\\".contains(c))
}

struct LoadedCert {
    cert: Box<Certificate>,
    auto_detected: bool,
}

enum Creds {
    Password(Zeroizing<String>),
    Key(Arc<PrivateKey>, Option<LoadedCert>),
    /// Home folder: its default key files are tried when the agent cannot log in.
    Agent(Option<PathBuf>),
}

/// Result that stops a connection attempt: a command error or a ConnectResult returned to the user.
enum Stop {
    Fail(String),
    /// Boxed: keeps every Result<_, Stop> small (clippy::result_large_err)
    Result(Box<ConnectResult>),
}

impl From<ConnectResult> for Stop {
    fn from(r: ConnectResult) -> Self {
        Stop::Result(Box::new(r))
    }
}

impl From<String> for Stop {
    fn from(e: String) -> Self {
        Stop::Fail(e)
    }
}

impl From<&str> for Stop {
    fn from(e: &str) -> Self {
        Stop::Fail(e.into())
    }
}

/// Vault calls take a Mutex; they run on a separate thread so the async executor is not blocked.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> CmdResult<T> + Send + 'static,
) -> CmdResult<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

/// An error counts as "no saved secret".
/// Security: a saved secret is returned only if it matches the profile's saved host/port/user triple and protocol
/// (a compromised frontend must not send a saved password to another server or over another protocol).
pub(crate) async fn stored_secret(
    profile_id: &Option<String>,
    protocol: Protocol,
    host: &str,
    port: u16,
    username: &str,
) -> Option<Zeroizing<String>> {
    let id = profile_id.clone()?;
    let host = host.to_string();
    let username = username.to_string();
    blocking(move || {
        let p = profiles::get(&id)?;
        if !secret_allowed(&p, protocol, &host, port, &username) {
            return Ok(None);
        }
        secrets::get(&id)
    })
    .await
    .ok()
    .flatten()
}

fn secret_allowed(
    p: &profiles::ProfileInput,
    protocol: Protocol,
    host: &str,
    port: u16,
    username: &str,
) -> bool {
    p.protocol == protocol
        && p.host.to_lowercase() == host.to_lowercase()
        && p.port == port
        && (protocol == Protocol::Vnc || p.username == username)
}

fn looks_encrypted(text: &str, err: &russh::keys::Error) -> bool {
    matches!(err, russh::keys::Error::KeyIsEncrypted)
        || text.contains("ENCRYPTED")
        || (text.trim_start().starts_with("PuTTY-User-Key-File-")
            && !text.contains("Encryption: none"))
}

pub(crate) fn expand_tilde(path: &str, home: Option<&Path>) -> PathBuf {
    if let Some(home) = home {
        if path == "~" {
            return home.to_path_buf();
        }
        if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
            return home.join(rest);
        }
    }
    PathBuf::from(path)
}

/// Where a hop leads and through what. Compared before a profile's open connection is reused: the profile may have been
/// edited after it was opened.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct HopAddr {
    host: String,
    port: u16,
    username: String,
    proxy: Option<ProxyConfig>,
    proxy_command: Option<String>,
}

impl HopAddr {
    fn new(
        host: &str,
        port: u16,
        username: &str,
        proxy: Option<&ProxyConfig>,
        proxy_command: Option<&str>,
    ) -> Self {
        Self {
            host: host.to_lowercase(),
            port,
            username: username.into(),
            proxy: proxy.cloned(),
            proxy_command: proxy_command
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from),
        }
    }

    fn of_profile(p: &profiles::ProfileInput) -> Self {
        Self::new(
            &p.host,
            p.port,
            &p.username,
            p.proxy.as_ref(),
            p.proxy_command.as_deref(),
        )
    }
}

/// A profile without a user name leaves it to the login, so any name fits.
pub(crate) fn same_route(wanted: &[HopAddr], open: &[HopAddr]) -> bool {
    wanted.len() == open.len()
        && wanted.iter().zip(open).all(|(w, o)| {
            let any_user = w.username.is_empty();
            *w == HopAddr {
                username: if any_user {
                    String::new()
                } else {
                    o.username.clone()
                },
                ..o.clone()
            }
        })
}

/// The jump hosts from the one next to the target outwards.
async fn jump_chain(
    target_id: Option<&str>,
    mut next: Option<String>,
) -> CmdResult<Vec<profiles::ProfileInput>> {
    let mut chain = Vec::new();
    let mut visited: std::collections::HashSet<String> =
        target_id.map(String::from).into_iter().collect();
    while let Some(id) = next {
        if !visited.insert(id.clone()) || chain.len() >= profiles::MAX_JUMP_HOPS {
            return Err("err.ssh.jumpChained".into());
        }
        let p = blocking(move || profiles::get(&id))
            .await
            .map_err(|e| crate::err!("err.ssh.jump", error = e))?;
        next = p.jump_profile_id.clone();
        chain.push(p);
    }
    Ok(chain)
}

/// The route a new connection of the (resolved) profile would take.
pub(crate) async fn profile_route(p: &profiles::ProfileInput) -> CmdResult<Vec<HopAddr>> {
    let first = p.jump_profile_id.clone().filter(|_| !p.no_jump);
    let mut route = vec![HopAddr::of_profile(p)];
    route.extend(
        jump_chain(Some(&p.id), first)
            .await?
            .iter()
            .map(HopAddr::of_profile),
    );
    route.reverse();
    Ok(route)
}

/// Connection details of a single hop (jump host or target).
struct Hop {
    host: String,
    port: u16,
    username: String,
    auth: AuthMethod,
    key_path: Option<String>,
    cert_path: Option<String>,
    proxy: Option<ProxyConfig>,
    proxy_command: Option<String>,
    profile_id: Option<String>,
    secret: Option<Zeroizing<String>>,
    /// Typed proxy password (only the hop that connects directly uses its proxy)
    proxy_secret: Option<Zeroizing<String>>,
    /// HOP_JUMP | HOP_TARGET
    label: &'static str,
}

/// `password` is sent only with a proxy username (empty if None). Rejected proxy credentials: `PROXY_AUTH`.
async fn connect_tcp(
    host: &str,
    port: u16,
    proxy: Option<&ProxyConfig>,
    password: Option<&str>,
) -> Result<TcpStream, String> {
    let fail = |e: std::io::Error| crate::err!("err.ssh.connect", error = e);
    let Some(proxy) = proxy else {
        let stream = crate::net::connect(host, port).await.map_err(fail)?;
        let _ = stream.set_nodelay(true);
        return Ok(stream);
    };
    if !valid_host(&proxy.host) || proxy.port == 0 {
        return Err("err.ssh.invalidHost".into());
    }
    let mut stream = crate::net::connect(&proxy.host, proxy.port)
        .await
        .map_err(fail)?;
    let _ = stream.set_nodelay(true);

    match proxy.kind {
        ProxyKind::Http => {
            let target = if host.contains(':') {
                format!("[{host}]:{port}")
            } else {
                format!("{host}:{port}")
            };
            let mut req =
                Zeroizing::new(format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n"));
            if let Some(user) = proxy.username.as_deref().filter(|u| !u.is_empty()) {
                if user.chars().any(char::is_control) {
                    return Err("err.ssh.connect".into());
                }
                let creds = Zeroizing::new(format!("{user}:{}", password.unwrap_or("")));
                let encoded = Zeroizing::new(BASE64_STANDARD.encode(creds.as_bytes()));
                req.push_str("Proxy-Authorization: Basic ");
                req.push_str(&encoded);
                req.push_str("\r\n");
            }
            req.push_str("\r\n");
            stream.write_all(req.as_bytes()).await.map_err(fail)?;
            stream.flush().await.map_err(fail)?;

            // Read the HTTP headers byte by byte up to \r\n\r\n (to avoid over-reading SSH bytes).
            const MAX_PROXY_HEADER_BYTES: usize = 8192;
            let mut resp = Vec::with_capacity(256);
            while !resp.ends_with(b"\r\n\r\n") {
                if resp.len() >= MAX_PROXY_HEADER_BYTES {
                    return Err(crate::err!(
                        "err.ssh.connect",
                        error = "HTTP proxy response headers too large"
                    ));
                }
                let b = stream.read_u8().await.map_err(fail)?;
                resp.push(b);
            }
            let header_text = String::from_utf8_lossy(&resp);
            let status_line = header_text.lines().next().unwrap_or("");
            let mut parts = status_line.split_whitespace();
            let http_ver = parts.next().unwrap_or("");
            let status_code = parts.next().unwrap_or("");
            if http_ver.starts_with("HTTP/") && status_code == "407" {
                return Err(PROXY_AUTH.into());
            }
            if !http_ver.starts_with("HTTP/") || status_code != "200" {
                return Err(crate::err!(
                    "err.ssh.connect",
                    error = format!("HTTP proxy CONNECT failed: {status_line}")
                ));
            }
            Ok(stream)
        }
        ProxyKind::Socks5 => {
            let user = proxy.username.as_deref().filter(|u| !u.is_empty());
            let pass = password.unwrap_or("");
            if let Some(u) = user {
                // RFC 1929: one length byte each
                if u.len() > 255 || pass.len() > 255 {
                    return Err(crate::err!(
                        "err.ssh.connect",
                        error = "SOCKS5 username or password too long"
                    ));
                }
                stream
                    .write_all(&[0x05, 0x02, 0x00, 0x02])
                    .await
                    .map_err(fail)?;
            } else {
                stream.write_all(&[0x05, 0x01, 0x00]).await.map_err(fail)?;
            }
            stream.flush().await.map_err(fail)?;

            let mut greeting_reply = [0u8; 2];
            stream.read_exact(&mut greeting_reply).await.map_err(fail)?;
            if greeting_reply[0] != 0x05 {
                return Err(crate::err!(
                    "err.ssh.connect",
                    error = "invalid SOCKS5 version"
                ));
            }
            match greeting_reply[1] {
                0x00 => {}
                0x02 => {
                    let Some(u) = user else {
                        return Err(crate::err!(
                            "err.ssh.connect",
                            error = "SOCKS5 proxy requires authentication"
                        ));
                    };
                    let mut auth_req = Zeroizing::new(Vec::with_capacity(3 + u.len() + pass.len()));
                    auth_req.push(0x01);
                    auth_req.push(u.len() as u8);
                    auth_req.extend_from_slice(u.as_bytes());
                    auth_req.push(pass.len() as u8);
                    auth_req.extend_from_slice(pass.as_bytes());
                    stream.write_all(&auth_req).await.map_err(fail)?;
                    stream.flush().await.map_err(fail)?;

                    let mut auth_reply = [0u8; 2];
                    stream.read_exact(&mut auth_reply).await.map_err(fail)?;
                    if auth_reply[0] != 0x01 || auth_reply[1] != 0x00 {
                        return Err(PROXY_AUTH.into());
                    }
                }
                _ => {
                    return Err(crate::err!(
                        "err.ssh.connect",
                        error = "SOCKS5 proxy has no acceptable authentication method"
                    ));
                }
            }

            let mut req = Vec::with_capacity(7 + host.len());
            req.extend_from_slice(&[0x05, 0x01, 0x00]); // VER=5, CMD=CONNECT, RSV=0
            match host.parse::<std::net::IpAddr>() {
                Ok(std::net::IpAddr::V4(v4)) => {
                    req.push(0x01);
                    req.extend_from_slice(&v4.octets());
                }
                Ok(std::net::IpAddr::V6(v6)) => {
                    req.push(0x04);
                    req.extend_from_slice(&v6.octets());
                }
                Err(_) => {
                    if host.len() > 255 {
                        return Err("err.ssh.invalidHost".into());
                    }
                    req.push(0x03);
                    req.push(host.len() as u8);
                    req.extend_from_slice(host.as_bytes());
                }
            }
            req.extend_from_slice(&port.to_be_bytes());
            stream.write_all(&req).await.map_err(fail)?;
            stream.flush().await.map_err(fail)?;

            let mut reply_head = [0u8; 4];
            stream.read_exact(&mut reply_head).await.map_err(fail)?;
            if reply_head[0] != 0x05 {
                return Err(crate::err!(
                    "err.ssh.connect",
                    error = "invalid SOCKS5 reply version"
                ));
            }
            if reply_head[1] != 0x00 {
                return Err(crate::err!(
                    "err.ssh.connect",
                    error = format!("SOCKS5 CONNECT failed with code 0x{:02x}", reply_head[1])
                ));
            }
            let tail_len = match reply_head[3] {
                0x01 => 4 + 2,
                0x04 => 16 + 2,
                0x03 => usize::from(stream.read_u8().await.map_err(fail)?) + 2,
                _ => {
                    return Err(crate::err!(
                        "err.ssh.connect",
                        error = "invalid SOCKS5 address type"
                    ));
                }
            };
            let mut discard = vec![0u8; tail_len];
            stream.read_exact(&mut discard).await.map_err(fail)?;
            Ok(stream)
        }
    }
}

/// Splits a `ProxyCommand` string into executable + arguments, respecting single and double quotes.
/// Backslashes inside double quotes escape `"` and `\`; outside quotes they escape whitespace and quotes,
/// preserving Windows paths like `C:\Windows\System32\OpenSSH\ssh.exe`.
fn split_proxy_command(cmd: &str) -> Result<Vec<String>, String> {
    let mut tokens = Vec::new();
    let mut cur = String::new();
    let mut in_tok = false;
    let mut quote: Option<char> = None;
    let mut chars = cmd.chars().peekable();

    while let Some(c) = chars.next() {
        match quote {
            Some('\'') => {
                if c == '\'' {
                    quote = None;
                } else {
                    cur.push(c);
                }
            }
            Some('"') => {
                if c == '"' {
                    quote = None;
                } else if c == '\\' {
                    match chars.peek().copied() {
                        Some('"' | '\\') => {
                            cur.push(chars.next().unwrap());
                        }
                        _ => cur.push('\\'),
                    }
                } else {
                    cur.push(c);
                }
            }
            None => match c {
                '\'' | '"' => {
                    quote = Some(c);
                    in_tok = true;
                }
                '\\' => match chars.peek().copied() {
                    Some(next) if next.is_whitespace() || matches!(next, '"' | '\'') => {
                        cur.push(chars.next().unwrap());
                        in_tok = true;
                    }
                    _ => {
                        cur.push('\\');
                        in_tok = true;
                    }
                },
                c if c.is_whitespace() => {
                    if in_tok {
                        tokens.push(std::mem::take(&mut cur));
                        in_tok = false;
                    }
                }
                c => {
                    cur.push(c);
                    in_tok = true;
                }
            },
            Some(_) => unreachable!(),
        }
    }
    if quote.is_some() {
        return Err(crate::err!(
            "err.ssh.connect",
            error = "ProxyCommand has an unclosed quote"
        ));
    }
    if in_tok {
        tokens.push(cur);
    }
    if tokens.is_empty() || tokens[0].is_empty() {
        return Err(crate::err!(
            "err.ssh.connect",
            error = "ProxyCommand is empty"
        ));
    }
    Ok(tokens)
}

/// Expands OpenSSH ProxyCommand tokens (`%%`, `%h`, `%p`, `%r`) inside a single already-split argument.
fn expand_proxy_token(
    token: &str,
    host: &str,
    port: u16,
    username: &str,
) -> Result<String, String> {
    let mut out = String::with_capacity(token.len());
    let mut chars = token.chars();
    while let Some(c) = chars.next() {
        if c != '%' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('%') => out.push('%'),
            // A leading '-' would reach the program as an option (`nc -e…`), as OpenSSH's valid_hostname/valid_ruser refuse.
            Some('h') => {
                if !valid_host(host) || host.starts_with('-') {
                    return Err("err.ssh.invalidHost".into());
                }
                out.push_str(host);
            }
            Some('p') => {
                if port == 0 {
                    return Err("err.common.port".into());
                }
                out.push_str(&port.to_string());
            }
            Some('r') => {
                if username.is_empty()
                    || username.starts_with('-')
                    || username
                        .chars()
                        .any(|ch| ch.is_whitespace() || ch.is_control())
                {
                    return Err("err.ssh.usernameRequired".into());
                }
                out.push_str(username);
            }
            Some(other) => {
                return Err(crate::err!(
                    "err.ssh.connect",
                    error = format!("unsupported ProxyCommand token: %{other}")
                ));
            }
            None => {
                return Err(crate::err!(
                    "err.ssh.connect",
                    error = "trailing '%' in ProxyCommand"
                ));
            }
        }
    }
    Ok(out)
}

/// Parses and expands a `ProxyCommand` into `(program, args)` with no shell invocation.
pub(crate) fn parse_proxy_command(
    cmd: &str,
    host: &str,
    port: u16,
    username: &str,
) -> Result<(String, Vec<String>), String> {
    let cmd = cmd.trim();
    if cmd.is_empty()
        || cmd.chars().count() > 512
        || cmd.chars().any(|c| matches!(c, '\0' | '\r' | '\n'))
    {
        return Err("err.profile.proxyCommand".into());
    }
    let raw = split_proxy_command(cmd)?;
    let mut expanded = Vec::with_capacity(raw.len());
    for tok in raw {
        expanded.push(expand_proxy_token(&tok, host, port, username)?);
    }
    let mut it = expanded.into_iter();
    let prog = it
        .next()
        .ok_or_else(|| "err.profile.proxyCommand".to_string())?;
    if prog.is_empty() {
        return Err("err.profile.proxyCommand".into());
    }
    Ok((prog, it.collect()))
}

/// Bidirectional async byte stream backed by a spawned `ProxyCommand` child's stdin/stdout.
/// Holds the `Child` with `kill_on_drop(true)` so the process terminates when the SSH session closes.
struct ChildStream {
    _child: tokio::process::Child,
    stdin: tokio::process::ChildStdin,
    stdout: tokio::process::ChildStdout,
}

impl tokio::io::AsyncRead for ChildStream {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.stdout).poll_read(cx, buf)
    }
}

impl tokio::io::AsyncWrite for ChildStream {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut self.stdin).poll_write(cx, buf)
    }

    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.stdin).poll_flush(cx)
    }

    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.stdin).poll_shutdown(cx)
    }
}

struct ProxyCommandProcess {
    stream: ChildStream,
    stderr_task: tokio::task::JoinHandle<()>,
}

fn spawn_proxy_command(
    cmd_str: &str,
    host: &str,
    port: u16,
    username: &str,
    stderr_buf: Arc<Mutex<Vec<u8>>>,
) -> Result<ProxyCommandProcess, String> {
    let (prog, args) = parse_proxy_command(cmd_str, host, port, username)?;
    let mut cmd = tokio::process::Command::new(&prog);
    cmd.args(&args)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    for (k, v) in crate::local::appimage_env_fixes() {
        match v {
            Some(v) => cmd.env(k, v),
            None => cmd.env_remove(k),
        };
    }
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().map_err(|e| {
        crate::err!(
            "err.ssh.connect",
            error = format!("ProxyCommand '{prog}' failed to start: {e}")
        )
    })?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| crate::err!("err.ssh.connect", error = "ProxyCommand stdin unavailable"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| crate::err!("err.ssh.connect", error = "ProxyCommand stdout unavailable"))?;
    let stderr = child.stderr.take();
    // Drain stderr continuously so a chatty ProxyCommand cannot block on a full pipe buffer.
    let stderr_task = tokio::spawn(async move {
        const MAX_STDERR_BYTES: usize = 4096;
        let Some(mut err) = stderr else {
            return;
        };
        let mut chunk = [0u8; 512];
        loop {
            match err.read(&mut chunk).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let mut guard = stderr_buf.lock().unwrap();
                    if guard.len() < MAX_STDERR_BYTES {
                        let take = n.min(MAX_STDERR_BYTES - guard.len());
                        guard.extend_from_slice(&chunk[..take]);
                    }
                }
            }
        }
    });
    Ok(ProxyCommandProcess {
        stream: ChildStream {
            _child: child,
            stdin,
            stdout,
        },
        stderr_task,
    })
}

async fn load_cert(
    cert_path: Option<&str>,
    key_path: Option<&Path>,
    home: Option<&Path>,
) -> Result<Option<LoadedCert>, Stop> {
    const MAX_CERT_FILE_BYTES: u64 = 1 << 20;
    if let Some(raw_cert) = cert_path.map(str::trim).filter(|p| !p.is_empty()) {
        if crate::profiles::is_unc_path(raw_cert) {
            return Err("err.profile.keyPath".into());
        }
        let path = expand_tilde(raw_cert, home);
        let raw_bytes = tokio::task::spawn_blocking(move || {
            crate::types::read_bytes_capped(&path, MAX_CERT_FILE_BYTES)
        })
        .await
        .map_err(|e| crate::err!("err.ssh.keyFileRead", error = e))?
        .map_err(|e| match e {
            crate::types::ReadCappedErr::NotFile => "err.fs.invalidPath".to_string(),
            crate::types::ReadCappedErr::TooBig => "err.sftp.tooBig".to_string(),
            crate::types::ReadCappedErr::Io(io) => {
                crate::err!("err.ssh.keyFileRead", error = io)
            }
        })?;
        let text = String::from_utf8(raw_bytes)
            .map_err(|e| crate::err!("err.ssh.keyFileRead", error = e))?;
        let cert = Certificate::from_openssh(&text)
            .map_err(|e| crate::err!("err.ssh.keyParse", error = e))?;
        return Ok(Some(LoadedCert {
            cert: Box::new(cert),
            auto_detected: false,
        }));
    }

    // Without an explicit certificate path, check `<keyPath>-cert.pub` automatically;
    // if unreadable or invalid (or when using a vault-embedded key without a disk path),
    // silently fall back to the plain key.
    let Some(key_path) = key_path else {
        return Ok(None);
    };
    let mut auto_os = key_path.as_os_str().to_os_string();
    auto_os.push("-cert.pub");
    let auto_path = PathBuf::from(auto_os);
    let cert = tokio::task::spawn_blocking(move || {
        let bytes = crate::types::read_bytes_capped(&auto_path, MAX_CERT_FILE_BYTES).ok()?;
        let text = String::from_utf8(bytes).ok()?;
        Certificate::from_openssh(&text).ok()
    })
    .await
    .ok()
    .flatten();
    Ok(cert.map(|c| LoadedCert {
        cert: Box::new(c),
        auto_detected: true,
    }))
}

impl Hop {
    fn validated(mut self) -> CmdResult<Self> {
        self.host = self.host.to_lowercase();
        if !valid_host(&self.host) {
            return Err("err.ssh.invalidHost".into());
        }
        if self.port == 0 {
            return Err("err.common.port".into());
        }
        if self.username.is_empty() || self.username.chars().any(char::is_control) {
            return Err("err.ssh.usernameRequired".into());
        }
        self.proxy_command = self
            .proxy_command
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        if self.proxy_command.as_deref().is_some_and(|cmd| {
            cmd.chars().count() > 512 || cmd.chars().any(|c| matches!(c, '\0' | '\r' | '\n'))
        }) {
            return Err("err.profile.proxyCommand".into());
        }
        Ok(self)
    }

    fn addr(&self) -> HopAddr {
        HopAddr::new(
            &self.host,
            self.port,
            &self.username,
            self.proxy.as_ref(),
            self.proxy_command.as_deref(),
        )
    }

    fn jump_id(&self) -> Option<String> {
        (self.label == HOP_JUMP)
            .then(|| self.profile_id.clone())
            .flatten()
    }

    async fn stored_secret(&self) -> Option<Zeroizing<String>> {
        let (id, host, user) = (&self.profile_id, &self.host, &self.username);
        stored_secret(id, Protocol::Ssh, host, self.port, user).await
    }

    /// The profile's TOTP secret for keyboard-interactive autofill; bound to host/port/user like the saved password.
    async fn stored_totp(&self) -> Option<Zeroizing<String>> {
        let id = self.profile_id.clone()?;
        let (host, port, user) = (self.host.clone(), self.port, self.username.clone());
        blocking(move || {
            let p = profiles::get(&id)?;
            if !secret_allowed(&p, Protocol::Ssh, &host, port, &user) {
                return Ok(None);
            }
            vault::read(|d| Ok(d.totp.get(&id).map(|s| Zeroizing::new(s.0.clone()))))
        })
        .await
        .ok()
        .flatten()
    }

    /// The profile's vault-embedded SSH private key; bound to host/port/user like the saved password.
    async fn stored_ssh_key(&self) -> Option<Zeroizing<String>> {
        let id = self.profile_id.clone()?;
        let (host, port, user) = (self.host.clone(), self.port, self.username.clone());
        blocking(move || {
            let p = profiles::get(&id)?;
            if !secret_allowed(&p, Protocol::Ssh, &host, port, &user) {
                return Ok(None);
            }
            secrets::get_ssh_key(&id)
        })
        .await
        .ok()
        .flatten()
    }

    /// The typed proxy password wins over the saved one (an error counts as "none saved").
    async fn proxy_password(&self) -> Option<Zeroizing<String>> {
        if let Some(s) = &self.proxy_secret {
            return Some(s.clone());
        }
        let (id, proxy) = (self.profile_id.clone()?, self.proxy.clone()?);
        blocking(move || profiles::proxy_secret(&id, &proxy))
            .await
            .ok()
            .flatten()
    }

    /// Rejected proxy credentials ask for the proxy password like an SSH password: a prompt if none was sent,
    /// otherwise "wrong password". Without a proxy username there is nothing to ask.
    fn proxy_failure(&self, e: String, sent_password: bool) -> Stop {
        let has_user = self
            .proxy
            .as_ref()
            .and_then(|p| p.username.as_deref())
            .is_some_and(|u| !u.is_empty());
        if e != PROXY_AUTH || !has_user {
            return e.into();
        }
        let (hop, jump_id) = (self.label, self.jump_id());
        Stop::from(if sent_password {
            ConnectResult::AuthFailed {
                message: e,
                hop,
                jump_id,
            }
        } else {
            ConnectResult::NeedSecret {
                kind: "proxyPassword",
                hop,
                jump_id,
            }
        })
    }

    /// The secret and key are prepared before the network connection. Second value: only
    /// a secret that came with the request and was actually used (saved after a successful login).
    async fn creds(
        &mut self,
        home: Option<&Path>,
    ) -> Result<(Creds, Option<Zeroizing<String>>), Stop> {
        let secret = self.secret.take();
        let label = self.label;
        let jump_id = self.jump_id();
        let need = |kind| {
            Stop::from(ConnectResult::NeedSecret {
                kind,
                hop: label,
                jump_id: jump_id.clone(),
            })
        };
        match self.auth {
            AuthMethod::Password => match secret {
                Some(s) => Ok((Creds::Password(s.clone()), Some(s))),
                None => match self.stored_secret().await {
                    Some(s) => Ok((Creds::Password(s), None)),
                    None => Err(need("password")),
                },
            },
            AuthMethod::Key => {
                let (text, disk_path) = if let Some(embedded) = self.stored_ssh_key().await {
                    (embedded, None)
                } else {
                    let raw_path = self
                        .key_path
                        .clone()
                        .filter(|p| !p.trim().is_empty())
                        .ok_or("err.ssh.noKeyFile")?;
                    if crate::profiles::is_unc_path(&raw_path) {
                        return Err("err.profile.keyPath".into());
                    }
                    let path = expand_tilde(raw_path.trim(), home);
                    const MAX_KEY_FILE_BYTES: u64 = 1 << 20;
                    let key_path = path.clone();
                    let raw_bytes = tokio::task::spawn_blocking(move || {
                        crate::types::read_bytes_capped(&key_path, MAX_KEY_FILE_BYTES)
                    })
                    .await
                    .map_err(|e| crate::err!("err.ssh.keyFileRead", error = e))?
                    .map_err(|e| match e {
                        crate::types::ReadCappedErr::NotFile => "err.fs.invalidPath".to_string(),
                        crate::types::ReadCappedErr::TooBig => "err.sftp.tooBig".to_string(),
                        crate::types::ReadCappedErr::Io(io) => {
                            crate::err!("err.ssh.keyFileRead", error = io)
                        }
                    })?;
                    let raw_bytes = Zeroizing::new(raw_bytes);
                    // Validate the borrowed bytes: a FromUtf8Error would carry an unzeroed copy of the key.
                    let text = Zeroizing::new(
                        std::str::from_utf8(&raw_bytes)
                            .map_err(|e| crate::err!("err.ssh.keyFileRead", error = e))?
                            .to_owned(),
                    );
                    (text, Some(path))
                };
                let text_for_decode = text.clone();
                let first_decode = tokio::task::spawn_blocking(move || {
                    russh::keys::decode_secret_key(&text_for_decode, None)
                })
                .await
                .map_err(|e| crate::err!("err.ssh.keyParse", error = e))?;
                let (key, to_save) = match first_decode {
                    Ok(k) => (Arc::new(k), None),
                    Err(e) if !looks_encrypted(&text, &e) => {
                        return Err(crate::err!("err.ssh.keyParse", error = e).into());
                    }
                    Err(_) => {
                        let from_req = secret.is_some();
                        let pass = match secret {
                            Some(s) => s,
                            None => self
                                .stored_secret()
                                .await
                                .ok_or_else(|| need("passphrase"))?,
                        };
                        let text_for_pass = text.clone();
                        let pass_for_decode = pass.clone();
                        let decoded = tokio::task::spawn_blocking(move || {
                            russh::keys::decode_secret_key(&text_for_pass, Some(&pass_for_decode))
                        })
                        .await
                        .map_err(|e| crate::err!("err.ssh.keyParse", error = e))?;
                        let Ok(k) = decoded else {
                            return Err(Stop::from(ConnectResult::AuthFailed {
                                message: "err.ssh.badPassphrase".into(),
                                hop: label,
                                jump_id: jump_id.clone(),
                            }));
                        };
                        (Arc::new(k), from_req.then_some(pass))
                    }
                };
                let cert = load_cert(self.cert_path.as_deref(), disk_path.as_deref(), home).await?;
                Ok((Creds::Key(key, cert), to_save))
            }
            AuthMethod::Agent => Ok((Creds::Agent(home.map(Path::to_path_buf)), None)),
        }
    }

    /// Connect (direct TCP or direct-tcpip via `via`), verify the host key, authenticate.
    #[allow(clippy::too_many_arguments)]
    async fn connect(
        &self,
        app: &AppHandle,
        conn_id: &str,
        known_hosts: &KnownHosts,
        creds: Creds,
        via: Option<&SshHandle>,
        forward_agent: bool,
        x11: Option<Arc<x11::X11>>,
        keepalive_secs: Option<u16>,
        compression: bool,
        conservative_sftp: bool,
        downloads: &Arc<AtomicUsize>,
        asker: &mut Asker,
    ) -> Result<SshHandle, Stop> {
        let rejected = Arc::new(Mutex::new(None));
        let kex = Arc::new(Mutex::new(None));
        let handler = Client {
            app: app.clone(),
            conn_id: conn_id.to_string(),
            host: self.host.clone(),
            port: self.port,
            known_hosts: known_hosts.clone(),
            is_jump: self.label == HOP_JUMP,
            forward_agent: self.label != HOP_JUMP && forward_agent,
            x11: x11.filter(|_| self.label != HOP_JUMP),
            remote_fwd_sem: Arc::new(tokio::sync::Semaphore::new(128)),
            sign_sem: Arc::new(tokio::sync::Semaphore::new(4)),
            rejected: rejected.clone(),
            kex: kex.clone(),
        };
        let keepalive_interval = match keepalive_secs {
            Some(0) => None,
            Some(s) => Some(Duration::from_secs(u64::from(s))),
            None => Some(KEEPALIVE),
        };
        let mut preferred = russh::Preferred {
            kex: std::borrow::Cow::Borrowed(KEX_ORDER),
            ..Default::default()
        };
        #[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
        {
            preferred.cipher = std::borrow::Cow::Borrowed(CIPHER_ORDER);
        }
        // OpenSSH-compatible HostKeyAlgorithms priority: put algorithms stored in known_hosts first
        // (prevents a false MITM warning when ECDSA is stored but the server offers Ed25519).
        let mut known_algos: Vec<russh::keys::Algorithm> =
            stored_keys(&known_hosts.vault, &self.host, self.port)
                .into_iter()
                .map(|k| k.algorithm())
                .collect();
        if known_algos.is_empty() {
            known_algos = stored_keys(&known_hosts.user, &self.host, self.port)
                .into_iter()
                .map(|k| k.algorithm())
                .collect();
        }
        if !known_algos.is_empty() {
            preferred.key = std::borrow::Cow::Owned(host_key_order(known_algos, &preferred.key));
        }
        if !known_hosts.authorities(&self.host, self.port).is_empty() {
            preferred.host_key_certificates = preferred.key.clone();
        }
        if compression {
            preferred.compression = std::borrow::Cow::Borrowed(&[
                russh::compression::ZLIB_LEGACY,
                russh::compression::ZLIB,
                russh::compression::NONE,
            ]);
        }
        let mut config = client::Config::default();
        // Room for 64 SFTP reads on long links (sftp::read_depth). Smaller windows were slower (100 MiB down from OpenSSH
        // at 1 Gbit and 80 ms RTT: 6 MiB 3.07 s, 16 MiB 1.49 s, 32 MiB 1.33 s), and with 6 and 12 MiB the russh test
        // server lost connections in folder downloads. At 20 ms RTT sshd was sometimes slower with 32 MiB (0.97-2.53 s).
        config.window_size = if conservative_sftp { 2 } else { 32 } * 1024 * 1024;
        // The jump session carries the inner session's packets; they are split at the default 32 KiB limit. Measured,
        // 256 KiB sped up ProxyJump transfers by ~55%, 64 KiB made no difference (benchmarks/findings/03-ssh.md).
        // russh only writes a log line above 65535; the app has no logger.
        config.maximum_packet_size = if self.label == HOP_JUMP {
            256 * 1024
        } else {
            32 * 1024
        };
        // While one channel's queue is full russh reads nothing more from the connection. Unread data takes one place, but
        // each window notice behind it takes another: a tunnel whose program sends without reading fills the default of
        // 100 soon.
        // shortcut: past 1024 places it still freezes, until russh keeps those notices out of the queue.
        config.channel_buffer_size = 1024;
        config.keepalive_interval = keepalive_interval;
        config.keepalive_max = 3;
        config.nodelay = true;
        config.preferred = preferred;
        let config = Arc::new(config);
        // Only the hop that connects directly goes through its proxy (skipped if ProxyCommand is set).
        let proxy_password = match (via, &self.proxy_command, &self.proxy) {
            (None, None, Some(_)) => self.proxy_password().await,
            _ => None,
        };
        // What a ProxyCommand wrote to stderr: it explains a failure, also one by timeout.
        let proxy_stderr: Arc<Mutex<Vec<u8>>> = Arc::default();
        let proxy_said = || {
            let raw = proxy_stderr.lock().unwrap();
            let text: String = String::from_utf8_lossy(&raw)
                .trim()
                .chars()
                .take(256)
                .collect();
            (!text.is_empty()).then_some(text)
        };
        let received = Arc::new(AtomicU64::new(0));
        let (connected, connecting) = oneshot::channel();
        let link = (received.clone(), Some(connecting));
        let connect = async {
            let (received, connecting) = link;
            let fail = |e: russh::Error| crate::err!("err.ssh.connect", error = e);
            match via {
                None => {
                    if let Some(cmd) = self.proxy_command.as_deref() {
                        let proc = spawn_proxy_command(
                            cmd,
                            &self.host,
                            self.port,
                            &self.username,
                            proxy_stderr.clone(),
                        )?;
                        let stderr_task = proc.stderr_task;
                        let link = Link {
                            stream: proc.stream,
                            received,
                            connecting,
                        };
                        match client::connect_stream(config, link, handler).await {
                            Ok(h) => Ok(h),
                            Err(e) => {
                                let _ =
                                    tokio::time::timeout(Duration::from_millis(150), stderr_task)
                                        .await;
                                Err(match proxy_said() {
                                    Some(err_out) => crate::err!(
                                        "err.ssh.connect",
                                        error = format!("ProxyCommand failed: {e} ({err_out})")
                                    ),
                                    None => fail(e),
                                })
                            }
                        }
                    } else {
                        let stream = connect_tcp(
                            self.host.as_str(),
                            self.port,
                            self.proxy.as_ref(),
                            proxy_password.as_deref().map(String::as_str),
                        )
                        .await?;
                        let socket = Socket {
                            stream,
                            downloads: downloads.clone(),
                            wide: false,
                        };
                        let link = Link {
                            stream: socket,
                            received,
                            connecting,
                        };
                        client::connect_stream(config, link, handler)
                            .await
                            .map_err(fail)
                    }
                }
                Some(jump) => {
                    let ch = jump
                        .channel_open_direct_tcpip(
                            self.host.as_str(),
                            self.port.into(),
                            "127.0.0.1",
                            0,
                        )
                        .await
                        .map_err(|e| crate::err!("err.ssh.jumpConnect", error = e))?;
                    let link = Link {
                        stream: ch.into_stream(),
                        received,
                        connecting,
                    };
                    client::connect_stream(config, link, handler)
                        .await
                        .map_err(fail)
                }
            }
        };
        // A ProxyCommand may open the browser for a login (`cloudflared access ssh`); only a person can answer that.
        let limit = if via.is_none() && self.proxy_command.is_some() && !asker.automatic_reconnect {
            PROXY_COMMAND_TIMEOUT
        } else {
            CONNECT_TIMEOUT
        };
        let mut handle = match tokio::time::timeout(limit, connect).await {
            Err(_) => {
                return Err(match proxy_said() {
                    Some(said) => crate::err!(
                        "err.ssh.connect",
                        error = format!("ProxyCommand timed out ({said})")
                    )
                    .into(),
                    None => "err.ssh.timeout".into(),
                });
            }
            Ok(Ok(h)) => h,
            Ok(Err(e)) => {
                let (key, previous) = match rejected.lock().unwrap().take() {
                    Some(RejectedKey::Plain(key, previous)) => (key, previous),
                    Some(RejectedKey::Certificate) => return Err("err.ssh.hostCertificate".into()),
                    None => return Err(self.proxy_failure(e, proxy_password.is_some())),
                };
                let (host, port) = (self.host.clone(), self.port);
                let (algorithm, fingerprint) =
                    (key.algorithm().as_str().to_string(), fingerprint(&key));
                app.state::<SshState>()
                    .insert_pending((host.clone(), port, fingerprint.clone()), key);
                let (hop, jump_id) = (self.label, self.jump_id());
                return Err(Stop::from(match previous {
                    None => ConnectResult::HostKeyUnknown {
                        host,
                        port,
                        algorithm,
                        fingerprint,
                        hop,
                        jump_id,
                    },
                    Some(previous_fingerprint) => ConnectResult::HostKeyChanged {
                        host,
                        port,
                        algorithm,
                        fingerprint,
                        previous_fingerprint,
                        hop,
                        jump_id,
                    },
                }));
            }
        };

        let _ = connected.send(());

        let totp = self.stored_totp().await;
        asker.jump_id = self.jump_id();
        let outcome = authenticate(&mut handle, &self.username, creds, totp, asker).await;
        if !matches!(outcome, Ok(None)) {
            let _ = handle.disconnect(Disconnect::ByApplication, "", "en").await;
            return Err(Stop::from(ConnectResult::AuthFailed {
                message: outcome?.unwrap_or_default(),
                hop: self.label,
                jump_id: self.jump_id(),
            }));
        }
        if self.label != HOP_JUMP {
            asker.kex = kex.lock().unwrap().take();
            asker.received = received;
        }
        Ok(handle)
    }
}

/// A save error does not break the connection; the secret is not logged.
/// Returns whether it was saved.
pub(crate) async fn save_secret(
    profile_id: Option<String>,
    secret: Option<Zeroizing<String>>,
) -> bool {
    let (Some(id), Some(s)) = (profile_id, secret) else {
        return false;
    };
    let saved = blocking(move || secrets::set(&id, &s)).await;
    if let Err(e) = &saved {
        eprintln!("Could not save the secret to the vault: {e}");
    }
    saved.is_ok()
}

fn on_jump(s: Stop) -> Stop {
    match s {
        Stop::Fail(e) => Stop::Fail(crate::err!("err.ssh.jump", error = e)),
        r => r,
    }
}

/// Forwards interactive login prompts to the waiting command and waits for the user's answer.
struct Asker {
    automatic_reconnect: bool,
    app: AppHandle,
    /// The call waiting for the flow's next result; None on cancel/timeout.
    reply: Option<Reply>,
    /// Sent with the final `connected` result only, so a retried attempt (host key, 2FA) shows them once.
    warnings: Vec<String>,
    /// Key exchange of the target hop, set once it authenticated.
    kex: Option<String>,
    /// Bytes read from the target hop, set with `kex`.
    received: Arc<AtomicU64>,
    /// Profile of the jump host being connected; None while the target is.
    jump_id: Option<String>,
}

impl Asker {
    /// Err on cancel or timeout: the caller closes the half-open session.
    async fn ask(
        &mut self,
        name: String,
        instructions: String,
        prompts: Vec<InteractivePrompt>,
    ) -> Result<Zeroizing<Vec<String>>, Stop> {
        let hop = if self.jump_id.is_some() {
            HOP_JUMP
        } else {
            HOP_TARGET
        };
        // An automatic attempt does not wait for the user and leaves no open question behind when it is cancelled.
        if self.automatic_reconnect {
            return Err(ConnectResult::AuthFailed {
                message: "err.ssh.authCancelled".into(),
                hop,
                jump_id: self.jump_id.clone(),
            }
            .into());
        }
        let reply = self.reply.take().ok_or("err.ssh.unexpectedReply")?;
        let pending_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        let state = self.app.state::<SshState>();
        state
            .auth_waiters
            .lock()
            .unwrap()
            .insert(pending_id.clone(), tx);
        let count = prompts.len();
        let sent = reply.send(Ok(ConnectResult::NeedInteractive {
            pending_id: pending_id.clone(),
            hop,
            jump_id: self.jump_id.clone(),
            name,
            instructions,
            prompts,
        }));
        // The caller is already gone: no answer will come, so the half-open session closes without waiting for AUTH_TIMEOUT.
        if sent.is_err() {
            state.auth_waiters.lock().unwrap().remove(&pending_id);
            return Err("err.ssh.authCancelled".into());
        }
        let (responses, reply) = match tokio::time::timeout(AUTH_TIMEOUT, rx).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => return Err("err.ssh.authCancelled".into()),
            Err(_) => {
                state.auth_waiters.lock().unwrap().remove(&pending_id);
                return Err("err.ssh.authTimeout".into());
            }
        };
        self.reply = Some(reply);
        if responses.len() != count {
            return Err("err.ssh.answerCount".into());
        }
        Ok(responses)
    }

    fn finish(self, result: Result<String, Stop>) {
        if let Some(reply) = self.reply {
            let _ = reply.send(match result {
                Ok(conn_id) => Ok(ConnectResult::Connected {
                    conn_id,
                    warnings: self.warnings,
                    kex: self.kex,
                }),
                Err(Stop::Result(r)) => Ok(*r),
                Err(Stop::Fail(e)) => Err(e),
            });
        }
    }
}

#[tauri::command]
pub fn ssh_cancel_auto_reconnects(app: AppHandle) {
    app.state::<SshState>().cancel_reconnects.notify_waiters();
}

/// Non-interactive SSH connection for the agent broker: uses vault secrets and strict `known_hosts`
/// (fails immediately on unknown host keys or interactive 2FA prompts instead of hanging).
pub(crate) async fn connect_profile_headless(
    app: &AppHandle,
    profile: profiles::ProfileInput,
) -> CmdResult<String> {
    let req = ConnectRequest {
        automatic_reconnect: true,
        host: profile.host,
        port: u32::from(profile.port),
        username: profile.username,
        auth: profile.auth,
        key_path: profile.key_path,
        profile_id: Some(profile.id),
        secret: None,
        save_secret: false,
        jump_profile_id: if profile.no_jump {
            None
        } else {
            profile.jump_profile_id
        },
        jump_secrets: std::collections::HashMap::new(),
        forward_agent: false,
        forward_x11: false,
        forward_x11_trusted: false,
        x11_display: None,
        keepalive_secs: profile.keepalive_secs,
        compression: profile.compression,
        conservative_sftp: profile.conservative_sftp,
        sftp_lanes: profile.sftp_lanes,
        cert_path: profile.cert_path,
        proxy: profile.proxy,
        proxy_command: profile.proxy_command,
        proxy_secret: None,
        save_proxy_secret: false,
        broker_owned: true,
    };
    match ssh_connect(app.clone(), req).await? {
        ConnectResult::Connected { conn_id, .. } => Ok(conn_id),
        ConnectResult::HostKeyUnknown { .. } | ConnectResult::HostKeyChanged { .. } => {
            Err("err.ssh.hostKeyUntrusted".into())
        }
        ConnectResult::AuthFailed { message, .. } if message == "err.ssh.authCancelled" => {
            Err("err.ssh.interactiveAuthRequired".into())
        }
        ConnectResult::AuthFailed { message, .. } => Err(message),
        _ => Err("err.ssh.interactiveAuthRequired".into()),
    }
}

#[tauri::command]
pub async fn ssh_connect(app: AppHandle, req: ConnectRequest) -> CmdResult<ConnectResult> {
    let (reply, rx) = oneshot::channel();
    let mut asker = Asker {
        automatic_reconnect: req.automatic_reconnect,
        app: app.clone(),
        reply: Some(reply),
        warnings: Vec::new(),
        kex: None,
        received: Arc::default(),
        jump_id: None,
    };
    if req.automatic_reconnect {
        let state = app.state::<SshState>();
        let result = tokio::select! {
            biased;
            _ = state.cancel_reconnects.notified() => return Err("err.ssh.aborted".into()),
            result = connect(&app, req, &mut asker) => result,
        };
        asker.finish(result);
    } else {
        // An interactive login goes on over several commands.
        tokio::spawn(async move {
            let result = connect(&app, req, &mut asker).await;
            asker.finish(result);
        });
    }
    rx.await.map_err(|_| "err.ssh.aborted".to_string())?
}

async fn connect(
    app: &AppHandle,
    mut req: ConnectRequest,
    asker: &mut Asker,
) -> Result<String, Stop> {
    // If the vault is locked, returns "err.vault.locked"; the text is read once per attempt.
    let known_hosts = KnownHosts {
        vault: blocking(vault::known_hosts_get).await?.into(),
        user: user_known_hosts(app).await.unwrap_or_else(|warning| {
            asker.warnings.push(warning);
            "".into()
        }),
        session: app
            .state::<SshState>()
            .session_keys
            .lock()
            .unwrap()
            .as_str()
            .into(),
    };
    let home = app.path().home_dir().ok();
    let save_target_secret = req.save_secret;
    let mut target = Hop {
        host: std::mem::take(&mut req.host),
        port: u16::try_from(req.port).unwrap_or(0),
        username: std::mem::take(&mut req.username),
        auth: req.auth,
        key_path: req.key_path.take(),
        cert_path: req.cert_path.take(),
        proxy: req.proxy.take(),
        proxy_command: req.proxy_command.take(),
        profile_id: req.profile_id.take(),
        secret: req.secret.take().map(Zeroizing::new),
        proxy_secret: None,
        label: HOP_TARGET,
    }
    .validated()?;
    let forward_agent = req.forward_agent;
    let keepalive_secs = req.keepalive_secs;
    let compression = req.compression;
    // Resolve the multi-hop ProxyJump chain: read from innermost to outermost, then reverse to outermost first.
    let mut jumps: Vec<Hop> = Vec::new();
    let mut jump_secrets: std::collections::HashMap<String, Zeroizing<String>> =
        std::mem::take(&mut req.jump_secrets)
            .into_iter()
            .map(|(id, s)| (id, Zeroizing::new(s)))
            .collect();
    for p in jump_chain(target.profile_id.as_deref(), req.jump_profile_id.take()).await? {
        let hop = Hop {
            host: p.host,
            port: p.port,
            username: p.username,
            auth: p.auth,
            key_path: p.key_path,
            cert_path: p.cert_path,
            proxy: p.proxy,
            proxy_command: p.proxy_command,
            // A typed secret wins over the saved one (which may be the wrong one that was just rejected)
            secret: jump_secrets.remove(&p.id),
            proxy_secret: None,
            profile_id: Some(p.id),
            label: HOP_JUMP,
        };
        jumps.push(hop.validated().map_err(Stop::Fail).map_err(on_jump)?);
    }
    jumps.reverse(); // outermost jump host first
    let save_proxy_secret = req.save_proxy_secret && jumps.is_empty();
    jumps.first_mut().unwrap_or(&mut target).proxy_secret =
        req.proxy_secret.take().map(Zeroizing::new);

    // Secrets for all hops are prepared before touching the network (outermost to innermost, then the target).
    let mut jump_creds = Vec::with_capacity(jumps.len());
    for j in &mut jumps {
        jump_creds.push(j.creds(home.as_deref()).await.map_err(on_jump)?.0);
    }
    let (creds, to_save) = target.creds(home.as_deref()).await?;

    let conn_id = uuid::Uuid::new_v4().to_string();
    // A display problem does not block the login: the session opens without X11 and says why.
    let x11 = if req.forward_x11 {
        match x11::X11::new(req.forward_x11_trusted, req.x11_display.as_deref()) {
            Ok(x) => Some(Arc::new(x)),
            Err(e) => {
                eprintln!("X11 forwarding: {e}");
                asker.warnings.push(e);
                None
            }
        }
    } else {
        None
    };
    let downloads = Arc::new(AtomicUsize::new(0));
    let mut jump_handles: Vec<Arc<SshHandle>> = Vec::with_capacity(jumps.len());
    for (j, c) in jumps.iter().zip(jump_creds) {
        let via = jump_handles.last().map(Arc::as_ref);
        match j
            .connect(
                app,
                &conn_id,
                &known_hosts,
                c,
                via,
                false,
                None,
                keepalive_secs,
                // It carries the next hop's packets: they are encrypted and do not compress.
                false,
                false,
                &downloads,
                asker,
            )
            .await
            .map_err(on_jump)
        {
            Ok(h) => jump_handles.push(Arc::new(h)),
            Err(e) => {
                for prev in jump_handles.into_iter().rev() {
                    let _ = prev.disconnect(Disconnect::ByApplication, "", "en").await;
                }
                return Err(e);
            }
        }
    }
    let via_target = jump_handles.last().map(Arc::as_ref);
    let handle = match target
        .connect(
            app,
            &conn_id,
            &known_hosts,
            creds,
            via_target,
            forward_agent,
            x11.clone(),
            keepalive_secs,
            compression,
            req.conservative_sftp,
            &downloads,
            asker,
        )
        .await
    {
        Ok(h) => Arc::new(h),
        Err(e) => {
            for j in jump_handles.into_iter().rev() {
                let _ = j.disconnect(Disconnect::ByApplication, "", "en").await;
            }
            return Err(e);
        }
    };

    if save_proxy_secret
        && let (Some(id), Some(proxy), Some(s)) = (
            target.profile_id.clone(),
            target.proxy.clone(),
            target.proxy_secret.take(),
        )
    {
        let saved = blocking(move || profiles::proxy_secret_save_typed(id, &s, &proxy)).await;
        if let Err(e) = saved {
            eprintln!("Could not save the proxy password to the vault: {e}");
        }
    }
    let conn_profile_id = target.profile_id.clone();
    let route = jumps.iter().chain([&target]).map(Hop::addr).collect();
    if save_target_secret {
        save_secret(target.profile_id, to_save).await;
    }

    let (target_check, jumps_check) = (handle.clone(), jump_handles.clone());
    app.state::<SshState>().conns.lock().unwrap().insert(
        conn_id.clone(),
        Conn {
            profile_id: conn_profile_id,
            route,
            broker_owned: req.broker_owned,
            conservative_sftp: req.conservative_sftp,
            sftp_lanes: match req.sftp_lanes {
                Some(n @ (2 | 4)) if !req.conservative_sftp => usize::from(n),
                _ => 1,
            },
            target: handle,
            jumps: jump_handles,
            forward_agent,
            x11,
            downloads,
            received: asker.received.clone(),
        },
    );
    // If it dropped before or during registration, the disconnected callback may not have found the entry.
    if target_check.is_closed() || jumps_check.iter().any(|j| j.is_closed()) {
        if let Some(conn) = close_conn(app, &conn_id, Some("err.ssh.lost".into())) {
            conn.disconnect().await;
        }
        return Err("err.ssh.lostAfterAuth".into());
    }
    Ok(conn_id)
}

/// Known algorithms first, then the defaults. A stored RSA key parses as `ssh-rsa` (SHA-1); like OpenSSH, its
/// SHA-2 signature variants go first (servers since OpenSSH 8.8 do not offer `ssh-rsa` at all).
fn host_key_order(
    known: Vec<russh::keys::Algorithm>,
    defaults: &[russh::keys::Algorithm],
) -> Vec<russh::keys::Algorithm> {
    use russh::keys::Algorithm;
    let mut ordered: Vec<Algorithm> = Vec::new();
    let expanded = known.into_iter().flat_map(|a| {
        if matches!(a, Algorithm::Rsa { .. }) {
            vec![
                Algorithm::Rsa {
                    hash: Some(HashAlg::Sha512),
                },
                Algorithm::Rsa {
                    hash: Some(HashAlg::Sha256),
                },
                Algorithm::Rsa { hash: None },
            ]
        } else {
            vec![a]
        }
    });
    for a in expanded.chain(defaults.iter().cloned()) {
        if !ordered.contains(&a) {
            ordered.push(a);
        }
    }
    ordered
}

/// Asked once per login (`known`): a server that does not say which hashes it takes costs a second each time.
async fn rsa_hash<H: client::Handler>(
    h: &client::Handle<H>,
    key: &PublicKey,
    known: &mut Option<Option<HashAlg>>,
) -> Option<HashAlg> {
    if !key.algorithm().is_rsa() {
        return None;
    }
    if known.is_none() {
        *known = Some(h.best_supported_rsa_hash().await.ok().flatten().flatten());
    }
    known.flatten()
}

/// Nothing was accepted (or could be tried) yet.
fn not_accepted() -> AuthResult {
    AuthResult::Failure {
        remaining_methods: MethodSet::empty(),
        partial_success: false,
    }
}

/// How often the account password is asked after an accepted key (OpenSSH's NumberOfPasswordPrompts).
const MAX_PASSWORD_PROMPTS: u32 = 3;

/// Tries each agent identity in order; certificates use `authenticate_certificate_with`, plain keys
/// `authenticate_publickey_with`. Returns the last auth result (a non-partial failure lets the caller try
/// keyboard-interactive/password).
async fn authenticate_agent<H, S>(
    h: &mut client::Handle<H>,
    user: &str,
    agent: &mut S,
    ids: Vec<AgentIdentity>,
    known_hash: &mut Option<Option<HashAlg>>,
) -> Result<AuthResult, Stop>
where
    H: client::Handler,
    S: russh::Signer,
    S::Error: std::fmt::Display,
{
    let mut r = not_accepted();
    for id in ids {
        let (key, cert) = match id {
            AgentIdentity::PublicKey { key, .. } => (key, None),
            AgentIdentity::Certificate { certificate, .. } => (
                PublicKey::new(certificate.public_key().clone(), ""),
                Some(certificate),
            ),
        };
        let hash = rsa_hash(h, &key, known_hash).await;
        // Agent signing may wait for user confirmation/a hardware key touch: timeout is AUTH_TIMEOUT.
        let signed = match cert {
            Some(cert) => {
                tokio::time::timeout(
                    AUTH_TIMEOUT,
                    h.authenticate_certificate_with(user, cert, hash, agent),
                )
                .await
            }
            None => {
                tokio::time::timeout(
                    AUTH_TIMEOUT,
                    h.authenticate_publickey_with(user, key, hash, agent),
                )
                .await
            }
        };
        let signed = match signed {
            Err(_) => return Err(Stop::from("err.ssh.timeout")),
            Ok(Ok(next)) => next,
            // If the connection dropped, show the real error instead of "agent rejected".
            Ok(Err(e)) if h.is_closed() => {
                return Err(Stop::Fail(crate::err!("err.ssh.authError", error = e)));
            }
            // A signing error on one key (e.g. confirmation denied) does not block the next key.
            Ok(Err(_)) => continue,
        };
        r = signed;
        if !matches!(
            r,
            AuthResult::Failure {
                partial_success: false,
                ..
            }
        ) {
            break;
        }
    }
    Ok(r)
}

/// The server's auth reply is awaited for at most CONNECT_TIMEOUT: an unresponsive server must not
/// hang the connection attempt forever (SSH-04).
async fn auth_reply<T>(
    req: impl std::future::Future<Output = Result<T, russh::Error>>,
) -> Result<T, Stop> {
    match tokio::time::timeout(CONNECT_TIMEOUT, req).await {
        Err(_) => Err("err.ssh.timeout".into()),
        Ok(r) => r.map_err(|e| Stop::Fail(crate::err!("err.ssh.authError", error = e))),
    }
}

/// Ok(None) = success, Ok(Some(message)) = server rejected. If the password is rejected or the server
/// requires another method (e.g. `AuthenticationMethods publickey,keyboard-interactive`), keyboard-interactive is tried once.
async fn authenticate(
    h: &mut SshHandle,
    user: &str,
    creds: Creds,
    totp: Option<Zeroizing<String>>,
    asker: &mut Asker,
) -> Result<Option<String>, Stop> {
    let mut known_hash = None;
    let (password, mut result, rejected) = match creds {
        Creds::Password(pass) => {
            let r = auth_reply(h.authenticate_password(user, pass.as_str())).await?;
            (Some(pass), r, "err.ssh.badPassword".to_string())
        }
        Creds::Key(key, cert) => {
            let r = if let Some(LoadedCert {
                cert,
                auto_detected,
            }) = cert
            {
                // For RSA the hash picks both the certificate algorithm name and the signature.
                let hash = rsa_hash(h, key.public_key(), &mut known_hash).await;
                let cert_key = PrivateKeyWithHashAlg::new(key.clone(), hash);
                let cert_res =
                    auth_reply(h.authenticate_openssh_cert(user, cert_key, *cert)).await?;
                if auto_detected
                    && matches!(
                        cert_res,
                        AuthResult::Failure {
                            partial_success: false,
                            ..
                        }
                    )
                {
                    let key = PrivateKeyWithHashAlg::new(key, hash);
                    auth_reply(h.authenticate_publickey_direct(user, key)).await?
                } else {
                    cert_res
                }
            } else {
                let hash = rsa_hash(h, key.public_key(), &mut known_hash).await;
                let key = PrivateKeyWithHashAlg::new(key, hash);
                // The key is chosen and unlocked: signing at once saves asking whether the server would take it.
                auth_reply(h.authenticate_publickey_direct(user, key)).await?
            };
            (None, r, "err.ssh.keyRejected".to_string())
        }
        Creds::Agent(home) => {
            let binding = h.agent_session_binding();
            // A hung agent (e.g. gpg-agent stuck in scdaemon) must not hang the connection attempt forever.
            let setup = tokio::time::timeout(AUTH_TIMEOUT, async {
                let mut agent = match connect_agent().await {
                    Ok(a) => a,
                    Err(e) => return Err(crate::err!("err.ssh.agentConnect", error = e)),
                };
                if let Some(binding) = binding {
                    // The error does not matter for agents that do not support it.
                    let _ = agent.bind_session(binding, false).await;
                }
                // It fails only if the agent's connection breaks (a relay whose other end is gone): like no agent.
                let ids = agent
                    .request_identities()
                    .await
                    .map_err(|e| crate::err!("err.ssh.agentError", error = e))?;
                Ok((agent, ids))
            });
            let (offered, r, rejected) = match setup.await {
                Err(_) => return Err("err.ssh.timeout".into()),
                Ok(Err(e)) => (Vec::new(), not_accepted(), e),
                Ok(Ok((mut agent, ids))) => {
                    let offered = ids.iter().map(|id| id.public_key().into_owned()).collect();
                    let r = authenticate_agent(h, user, &mut agent, ids, &mut known_hash).await?;
                    (offered, r, "err.ssh.agentRejected".to_string())
                }
            };
            let r = match r {
                AuthResult::Failure {
                    partial_success: false,
                    ..
                } => authenticate_default_keys(h, user, home.as_deref(), &offered, &mut known_hash)
                    .await?
                    .unwrap_or(r),
                r => r,
            };
            (None, r, rejected)
        }
    };
    let mut tried_ki = false;
    let mut passwords_asked = 0;
    let mut asked = false;
    loop {
        let AuthResult::Failure {
            remaining_methods,
            partial_success,
        } = result
        else {
            return Ok(None);
        };
        // If the server still offers password, the password really is wrong: resending it
        // via keyboard-interactive would double the failed attempt count (fail2ban/faillock).
        if !tried_ki
            && (partial_success
                || (password.is_some() && !remaining_methods.contains(&MethodKind::Password)))
            && remaining_methods.contains(&MethodKind::KeyboardInteractive)
        {
            tried_ki = true;
            let pass = password.as_ref().map(|p| p.as_str());
            let totp = totp.as_ref().map(|t| t.as_str());
            (result, asked) = keyboard_interactive(h, user, pass, totp, asker).await?;
            continue;
        }
        // `AuthenticationMethods publickey,password`: the key was accepted, the account password comes next. A wrong
        // one is asked again in the same session, like OpenSSH does.
        if password.is_none()
            && (partial_success || passwords_asked > 0)
            && passwords_asked < MAX_PASSWORD_PROMPTS
            && remaining_methods.contains(&MethodKind::Password)
        {
            let instructions = if passwords_asked > 0 {
                "err.ssh.badPassword"
            } else {
                ""
            };
            passwords_asked += 1;
            // A locale key: the dialog shows its own label, as the question is not the server's.
            let prompt = InteractivePrompt {
                text: "connect.password".into(),
                echo: false,
            };
            let answers = asker
                .ask(String::new(), instructions.into(), vec![prompt])
                .await?;
            result = auth_reply(h.authenticate_password(user, answers[0].as_str())).await?;
            continue;
        }
        return Ok(Some(if passwords_asked > 0 {
            "err.ssh.badPassword".into()
        } else if asked {
            "err.ssh.kiRejected".into()
        } else if partial_success
            || (password.is_some()
                && !remaining_methods.is_empty()
                && !remaining_methods.contains(&MethodKind::Password)
                && !remaining_methods.contains(&MethodKind::KeyboardInteractive))
        {
            let names: Vec<&str> = remaining_methods.iter().map(<&str>::from).collect();
            crate::err!("err.ssh.unsupportedAuth", methods = names.join(", "))
        } else {
            rejected
        }));
    }
}

/// The key files `ssh` tries on its own, for when the agent is not running or does not hold the key. None: there is
/// no usable one.
/// shortcut: files with a passphrase are skipped, ask for it here if users keep only encrypted default keys.
async fn authenticate_default_keys(
    h: &mut SshHandle,
    user: &str,
    home: Option<&Path>,
    offered: &[PublicKey],
    known_hash: &mut Option<Option<HashAlg>>,
) -> Result<Option<AuthResult>, Stop> {
    let Some(dir) = home.map(|home| home.join(".ssh")) else {
        return Ok(None);
    };
    let keys = tokio::task::spawn_blocking(move || {
        ["id_ed25519", "id_ecdsa", "id_rsa"]
            .iter()
            .filter_map(|name| {
                let path = dir.join(name);
                let raw = Zeroizing::new(crate::types::read_bytes_capped(&path, 1 << 20).ok()?);
                russh::keys::decode_secret_key(std::str::from_utf8(&raw).ok()?, None).ok()
            })
            .collect::<Vec<_>>()
    })
    .await
    .unwrap_or_default();
    let mut result = None;
    for key in keys {
        if offered
            .iter()
            .any(|k| k.key_data() == key.public_key().key_data())
        {
            continue;
        }
        let hash = rsa_hash(h, key.public_key(), known_hash).await;
        let key = PrivateKeyWithHashAlg::new(Arc::new(key), hash);
        // The server may hang up at its limit of tries: what it said before counts, so a password can still be asked for
        let Ok(r) = auth_reply(h.authenticate_publickey(user, key)).await else {
            break;
        };
        let rejected = matches!(
            r,
            AuthResult::Failure {
                partial_success: false,
                ..
            }
        );
        result = Some(r);
        if !rejected {
            break;
        }
    }
    Ok(result)
}

fn looks_like_password(prompt: &str) -> bool {
    let p = prompt.to_lowercase();
    ["password", "parola", "passphrase"]
        .iter()
        .any(|w| p.contains(w))
}

fn looks_like_otp(prompt: &str) -> bool {
    let p = prompt.to_lowercase();
    [
        "verification code",
        "one-time",
        "one time",
        "otp",
        "token",
        "authenticator",
        "2fa",
        "passcode",
        "two-factor",
        "two factor",
    ]
    .iter()
    .any(|w| p.contains(w))
}

#[derive(Debug, PartialEq)]
enum KiAnswer {
    Empty,
    Password,
    Totp,
    Ask,
}

/// How one keyboard-interactive round is answered. Only single-prompt rounds are filled automatically;
/// `password` / `totp`: that value is still available for this round.
fn ki_answer(prompts: &[Prompt], password: bool, totp: bool) -> KiAnswer {
    match prompts {
        [] => KiAnswer::Empty,
        // Checked first: "One-time password:" is a code prompt, not the account password.
        [p] if totp && looks_like_otp(&p.prompt) => KiAnswer::Totp,
        [p] if password && !p.echo && looks_like_password(&p.prompt) => KiAnswer::Password,
        _ => KiAnswer::Ask,
    }
}

/// If the first non-empty round has a single hidden password prompt, it is answered with the password; a code prompt is filled
/// once with the profile's TOTP code (a repeated prompt means it was rejected, so the user is asked); every other question goes
/// to the user. Second value: whether anything other than the password was answered.
async fn keyboard_interactive(
    h: &mut SshHandle,
    user: &str,
    pass: Option<&str>,
    mut totp: Option<&str>,
    asker: &mut Asker,
) -> Result<(AuthResult, bool), Stop> {
    let mut resp = auth_reply(h.authenticate_keyboard_interactive_start(user, None)).await?;
    let (mut first, mut asked) = (true, false);
    for _ in 0..MAX_KI_ROUNDS {
        let (name, instructions, prompts) = match resp {
            KeyboardInteractiveAuthResponse::Success => return Ok((AuthResult::Success, asked)),
            KeyboardInteractiveAuthResponse::Failure {
                remaining_methods,
                partial_success,
            } => {
                let r = AuthResult::Failure {
                    remaining_methods,
                    partial_success,
                };
                return Ok((r, asked));
            }
            KeyboardInteractiveAuthResponse::InfoRequest {
                name,
                instructions,
                prompts,
            } => (name, instructions, prompts),
        };
        let how = ki_answer(&prompts, first && pass.is_some(), totp.is_some());
        // A TOTP round before the password prompt (code-first PAM stacks) keeps the password autofill.
        first &= matches!(how, KiAnswer::Empty | KiAnswer::Totp);
        // ki_answer only picks Password / Totp while that value is Some.
        let mut answers = match how {
            KiAnswer::Empty => Zeroizing::new(Vec::new()),
            KiAnswer::Password => Zeroizing::new(vec![pass.unwrap_or_default().to_string()]),
            KiAnswer::Totp => {
                asked = true;
                let secret = totp.take().unwrap_or_default();
                Zeroizing::new(vec![crate::totp::generate_now(secret)?.code])
            }
            // The saved code was rejected and the server asks again: "rejected", so the reconnect waits for the next code.
            KiAnswer::Ask if asker.automatic_reconnect && asked => {
                return Ok((not_accepted(), true));
            }
            KiAnswer::Ask => {
                asked = true;
                let prompts = prompts
                    .into_iter()
                    .map(|p| InteractivePrompt {
                        text: p.prompt,
                        echo: p.echo,
                    })
                    .collect();
                asker.ask(name, instructions, prompts).await?
            }
        };
        resp =
            auth_reply(h.authenticate_keyboard_interactive_respond(std::mem::take(&mut *answers)))
                .await?;
    }
    Ok((not_accepted(), asked))
}

type DynAgent = AgentClient<Box<dyn AgentStream + Send + Unpin + 'static>>;

#[cfg(unix)]
async fn connect_agent() -> Result<DynAgent, russh::keys::Error> {
    Ok(AgentClient::connect_env().await?.dynamic())
}

#[cfg(windows)]
async fn connect_agent() -> Result<DynAgent, russh::keys::Error> {
    if let Ok(Some(stream)) =
        tokio::time::timeout(Duration::from_secs(2), open_agent_stream()).await
    {
        return Ok(AgentClient::connect(stream).dynamic());
    }
    Ok(AgentClient::connect_pageant().await?.dynamic())
}

#[tauri::command]
pub async fn ssh_trust_host_key(
    app: AppHandle,
    state: State<'_, SshState>,
    host: String,
    port: u16,
    fingerprint: String,
    replace: bool,
    once: bool,
) -> CmdResult<()> {
    let host = host.to_lowercase();
    let pending_key = (host.clone(), port, fingerprint);
    let key = state
        .pending
        .lock()
        .unwrap()
        .get(&pending_key)
        .map(|(_, k)| k.clone())
        .ok_or("err.ssh.noPendingKey")?;
    // Unreadable: the connection itself warns about it.
    let user = user_known_hosts(&app).await.unwrap_or_default();
    if once {
        // Only an unknown host can be trusted for the session: a changed or revoked key still needs the
        // explicit replace confirmation and is saved to the vault.
        let vault_text = blocking(vault::known_hosts_get).await?;
        let mut session = state.session_keys.lock().unwrap();
        match session_host_status(&vault_text, &user, &session, &host, port, &key) {
            HostStatus::Trusted => {}
            HostStatus::Changed(_) => return Err("err.ssh.keyMismatch".into()),
            HostStatus::Unknown => *session = add_known_host(&session, &host, port, &key, false)?,
        }
        drop(session);
        state.pending.lock().unwrap().remove(&pending_key);
        return Ok(());
    }
    blocking(move || {
        vault::known_hosts_update(|text| {
            if is_revoked(text, &user, &host, port, &key) {
                return Err("err.ssh.keyMismatch".into());
            }
            match host_status(text, &user, &host, port, &key) {
                HostStatus::Trusted => Ok(None),
                HostStatus::Changed(_) if !replace => Err("err.ssh.keyMismatch".into()),
                _ => add_known_host(text, &host, port, &key, replace).map(Some),
            }
        })
    })
    .await?;
    state.pending.lock().unwrap().remove(&pending_key);
    Ok(())
}

/// 2FA / keyboard-interactive: passes the user's answers to the pending login; returns the next result.
/// Answers are not logged and are zeroized on release.
#[tauri::command]
pub async fn ssh_auth_respond(
    state: State<'_, SshState>,
    pending_id: String,
    responses: Vec<String>,
) -> CmdResult<ConnectResult> {
    let responses = Zeroizing::new(responses);
    let expired = "err.ssh.authExpired";
    let waiter = state
        .auth_waiters
        .lock()
        .unwrap()
        .remove(&pending_id)
        .ok_or(expired)?;
    let (reply, rx) = oneshot::channel();
    waiter.send((responses, reply)).map_err(|_| expired)?;
    rx.await.map_err(|_| "err.ssh.aborted".to_string())?
}

/// Cancels the pending interactive login; the flow closes the half-open session.
#[tauri::command]
pub fn ssh_auth_cancel(state: State<'_, SshState>, pending_id: String) -> CmdResult<()> {
    state.auth_waiters.lock().unwrap().remove(&pending_id);
    Ok(())
}

#[tauri::command]
pub async fn ssh_disconnect(app: AppHandle, conn_id: String) -> CmdResult<()> {
    sftp::settle_transfers(&app.state::<sftp::SftpState>(), &conn_id).await;
    if let Some(conn) = close_conn(&app, &conn_id, None) {
        let _ = tokio::time::timeout(DISCONNECT_TIMEOUT, conn.disconnect()).await;
    }
    Ok(())
}

/// Connects a saved SSH profile without any questions, for a jump host whose connection was lost.
async fn connect_jump_profile(app: &AppHandle, jump_id: &str) -> CmdResult<String> {
    let id = jump_id.to_string();
    let profile = blocking(move || profiles::get(&id)).await?;
    if profile.protocol != Protocol::Ssh {
        return Err("err.profile.jumpNotFound".into());
    }
    let req = ConnectRequest {
        automatic_reconnect: false,
        host: profile.host,
        port: u32::from(profile.port),
        username: profile.username,
        auth: profile.auth,
        key_path: profile.key_path,
        profile_id: Some(profile.id),
        secret: None,
        save_secret: false,
        jump_profile_id: profile.jump_profile_id,
        jump_secrets: HashMap::new(),
        forward_agent: false,
        forward_x11: false,
        forward_x11_trusted: false,
        x11_display: None,
        keepalive_secs: profile.keepalive_secs,
        compression: profile.compression,
        conservative_sftp: profile.conservative_sftp,
        sftp_lanes: profile.sftp_lanes,
        cert_path: profile.cert_path,
        proxy: profile.proxy,
        proxy_command: profile.proxy_command,
        proxy_secret: None,
        save_proxy_secret: false,
        broker_owned: false,
    };
    match ssh_connect(app.clone(), req).await? {
        ConnectResult::Connected { conn_id, .. } => Ok(conn_id),
        ConnectResult::AuthFailed { message, .. } => {
            Err(crate::err!("err.ssh.jump", error = message))
        }
        ConnectResult::NeedInteractive { pending_id, .. } => {
            app.state::<SshState>()
                .auth_waiters
                .lock()
                .unwrap()
                .remove(&pending_id);
            Err("err.ssh.jumpLogin".into())
        }
        ConnectResult::HostKeyUnknown { .. }
        | ConnectResult::HostKeyChanged { .. }
        | ConnectResult::NeedSecret { .. } => Err("err.ssh.jumpLogin".into()),
    }
}

/// Opens an in-memory SSH `direct-tcpip` stream to `target_host:target_port` via a jump host.
/// `signed_in` is the connection the user signed in to for this; without a live one the SSH profile `jump_id` is
/// connected (including any chained jump hops). The returned `conn_id` belongs to the caller, which disconnects it
/// when the tunneled session ends.
pub(crate) async fn open_direct_tcpip_via_jump(
    app: &AppHandle,
    ssh_state: &SshState,
    jump_id: &str,
    signed_in: Option<&str>,
    target_host: &str,
    target_port: u16,
) -> CmdResult<(russh::ChannelStream<Msg>, String)> {
    let signed_in = signed_in.filter(|id| ssh_state.handle(id).is_ok());
    let conn_id = match signed_in {
        Some(id) => id.to_string(),
        None => connect_jump_profile(app, jump_id).await?,
    };
    let handle = ssh_state.handle(&conn_id)?;

    let open = tokio::time::timeout(
        CONNECT_TIMEOUT,
        handle.channel_open_direct_tcpip(target_host, u32::from(target_port), "127.0.0.1", 0),
    )
    .await;
    let error = match open {
        Ok(Ok(ch)) => {
            // The connection carries nothing but this desktop: its window stays wide until it closes.
            if let Some(downloads) = ssh_state.downloads(&conn_id) {
                downloads.fetch_add(1, Ordering::Relaxed);
            }
            return Ok((ch.into_stream(), conn_id));
        }
        Ok(Err(e)) => crate::err!("err.ssh.jumpConnect", error = e),
        Err(_) => "err.ssh.timeout".into(),
    };
    if signed_in.is_none() {
        let _ = ssh_disconnect(app.clone(), conn_id).await;
    }
    Err(error)
}

/// Pings the server; if neither the reply nor other data arrives within PROBE_TIMEOUT the connection is closed as lost
/// (ssh-closed, auto reconnect).
#[tauri::command]
pub async fn ssh_probe(app: AppHandle, conn_id: String) -> CmdResult<()> {
    let state = app.state::<SshState>();
    let handle = state.handle(&conn_id)?;
    let ping = handle.send_ping();
    tokio::pin!(ping);
    let mut answer = tokio::time::timeout(PROBE_TIMEOUT / 2, &mut ping).await;
    // Counted from here: what had arrived before the link died is read by now.
    let before = state.received(&conn_id);
    if answer.is_err() {
        answer = tokio::time::timeout(PROBE_TIMEOUT / 2, &mut ping).await;
    }
    // russh's send_ping also returns Ok when the session loop ended without answering (dropped reply channel).
    if matches!(answer, Ok(Ok(()))) && !handle.is_closed() {
        return Ok(());
    }
    // On a slow link the answer waits behind other data. A stalled tunnel holds it back too: if that link is dead, TCP
    // finds out (net::keepalive).
    let stalled = app
        .state::<crate::forward::ForwardState>()
        .stalled(&conn_id);
    if answer.is_err() && (stalled || state.received(&conn_id) > before) && !handle.is_closed() {
        return Ok(());
    }
    if let Some(conn) = close_conn(&app, &conn_id, Some("err.ssh.lost".into())) {
        // Disconnecting over a dead network may hang: not awaited.
        tokio::spawn(conn.disconnect());
    }
    Ok(())
}

// ---------- shell ----------

/// Writes/resizes go to the task that holds the channel's write half.
/// The data queue is bounded; resize and close do not wait behind data.
struct SshTerm {
    data_tx: mpsc::Sender<Vec<u8>>,
    resize_tx: tokio::sync::watch::Sender<Option<(u16, u16)>>,
    close_tx: tokio::sync::watch::Sender<bool>,
}

impl TermHandle for SshTerm {
    fn write(&self, data: &[u8]) -> CmdResult<()> {
        match self.data_tx.try_send(data.to_vec()) {
            Ok(()) => Ok(()),
            Err(mpsc::error::TrySendError::Closed(_)) => Err("err.term.closed".to_string()),
            Err(mpsc::error::TrySendError::Full(_)) => Err("err.term.busy".to_string()),
        }
    }

    fn resize(&self, cols: u16, rows: u16) -> CmdResult<()> {
        if *self.close_tx.borrow() || self.data_tx.is_closed() {
            return Err("err.term.closed".to_string());
        }
        let _ = self.resize_tx.send(Some((cols, rows)));
        Ok(())
    }

    fn close(&self) {
        let _ = self.close_tx.send(true);
    }
}

async fn shell_writer(
    w: ChannelWriteHalf<Msg>,
    mut data_rx: mpsc::Receiver<Vec<u8>>,
    mut resize_rx: tokio::sync::watch::Receiver<Option<(u16, u16)>>,
    mut close_rx: tokio::sync::watch::Receiver<bool>,
) {
    loop {
        tokio::select! {
            biased;
            res = close_rx.changed() => {
                if res.is_err() || *close_rx.borrow() {
                    let _ = w.eof().await;
                    let _ = w.close().await;
                    break;
                }
            }
            res = resize_rx.changed() => {
                // Sender gone: the terminal entry was dropped (term::finished); an Err here would be ready on every poll.
                if res.is_err() {
                    break;
                }
                let dims = *resize_rx.borrow_and_update();
                if let Some((c, r)) = dims {
                    let _ = w.window_change(c.into(), r.into(), 0, 0).await;
                }
            }
            maybe = data_rx.recv() => {
                let Some(d) = maybe else { break };
                // If the remote side does not read (window full) the write stalls; close still does not wait.
                let closing = tokio::select! {
                    res = w.data_bytes(d) => {
                        if res.is_err() {
                            break;
                        }
                        false
                    }
                    _ = close_rx.wait_for(|c| *c) => true,
                };
                if closing {
                    let _ = w.close().await;
                    break;
                }
            }
        }
    }
}

/// Shell output waiting for xterm beyond this is dropped oldest-first: ~4 s of drain at xterm's measured flood speed
/// (benchmarks/findings/05-terminal.md), below its own 50 MB write-discard limit.
pub(crate) const SHELL_QUEUE_MAX: usize = 16 * 1024 * 1024;

/// Shell output xterm has not taken yet. The cap is enforced on push, so memory stays bounded while the sender
/// waits for xterm's ack; the oldest chunks go first (the newest one is always kept).
#[derive(Default)]
struct ShellQueue {
    /// (chunks, queued bytes, closed)
    inner: Mutex<(VecDeque<Vec<u8>>, usize, bool)>,
    ready: tokio::sync::Notify,
}

impl ShellQueue {
    fn push(&self, chunk: Vec<u8>) {
        let mut q = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        q.1 += chunk.len();
        q.0.push_back(chunk);
        while q.1 > SHELL_QUEUE_MAX && q.0.len() > 1 {
            let old = q.0.pop_front().unwrap_or_default();
            q.1 -= old.len();
        }
        drop(q);
        self.ready.notify_one();
    }

    /// While `lossless` holds, waits until there is room, so that nothing has to be dropped.
    async fn room(&self, lossless: impl Fn() -> bool) {
        while lossless()
            && self.inner.lock().unwrap_or_else(|e| e.into_inner()).1 > SHELL_QUEUE_MAX / 2
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// No more pushes: `pop` returns None once the queue is drained.
    fn close(&self) {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).2 = true;
        self.ready.notify_one();
    }

    async fn pop(&self) -> Option<Vec<u8>> {
        loop {
            {
                let mut q = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(chunk) = q.0.pop_front() {
                    q.1 -= chunk.len();
                    return Some(chunk);
                }
                if q.2 {
                    return None;
                }
            }
            // notify_one stores a permit when nobody waits, so a push between the check and here is not lost.
            self.ready.notified().await;
        }
    }
}

async fn shell_reader(
    app: AppHandle,
    id: String,
    mut r: ChannelReadHalf,
    mut early: VecDeque<ChannelMsg>,
    out: Arc<term::Output>,
    flow: Arc<term::Flow>,
    close_tx: tokio::sync::watch::Sender<bool>,
) {
    use term::{FLUSH_INTERVAL, FLUSH_MAX_BYTES};

    // Flow control lives in a separate task: the reader keeps draining the russh channel, because a waiting reader
    // would stop the program on the server once the receive window is full. The queue holds what xterm has not taken
    // yet; above SHELL_QUEUE_MAX the oldest chunks are dropped (the session log already has them), so after Ctrl+C on a
    // flood the latest output and the prompt show within seconds.
    let queue = Arc::new(ShellQueue::default());
    let sender_queue = queue.clone();
    let log_output = out.clone();
    let sender = tokio::spawn(async move {
        while let Some(chunk) = sender_queue.pop().await {
            flow.wait().await;
            flow.sent(chunk.len());
            if !out.send(chunk) {
                break;
            }
        }
    });

    let mut code = None;
    let mut buf = Vec::with_capacity(FLUSH_MAX_BYTES);
    let mut flush_timer: Option<std::pin::Pin<Box<tokio::time::Sleep>>> = None;
    // The first chunk while idle (key echo) goes out immediately; chunks are batched only while streaming.
    let mut last_flush: Option<tokio::time::Instant> = None;

    let flush = |buf: &mut Vec<u8>| -> bool {
        if buf.is_empty() {
            return true;
        }
        log_output.log(&id, buf);
        // A finished sender means xterm is gone.
        if sender.is_finished() {
            return false;
        }
        queue.push(std::mem::replace(buf, Vec::with_capacity(FLUSH_MAX_BYTES)));
        true
    };

    'read: loop {
        tokio::select! {
            biased;
            msg = async {
                match early.pop_front() {
                    Some(msg) => Some(msg),
                    None => r.wait().await,
                }
            } => match msg {
                Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
                    // russh joins packets that wait to be read, up to the whole receive window: xterm and the queue
                    // limit need them in pieces.
                    for part in data.chunks(32 * 1024) {
                        // A file transfer must not lose data: while its disk is behind, the channel waits
                        queue
                            .room(|| log_output.capturing() && !sender.is_finished())
                            .await;
                        buf.extend_from_slice(part);
                        let recent = last_flush.is_some_and(|t| t.elapsed() < FLUSH_INTERVAL);
                        if buf.len() >= FLUSH_MAX_BYTES || (!recent && flush_timer.is_none()) {
                            flush_timer = None;
                            last_flush = Some(tokio::time::Instant::now());
                            if !flush(&mut buf) {
                                let _ = close_tx.send(true);
                                break 'read;
                            }
                        } else if flush_timer.is_none() {
                            let at = last_flush.map_or_else(tokio::time::Instant::now, |t| t + FLUSH_INTERVAL);
                            flush_timer = Some(Box::pin(tokio::time::sleep_until(at)));
                        }
                    }
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => {
                    code = i32::try_from(exit_status).ok();
                }
                Some(ChannelMsg::ExitSignal { .. }) => {
                    if code.is_none() {
                        code = Some(128);
                    }
                }
                Some(ChannelMsg::Close) | None => break,
                Some(_) => {}
            },
            _ = async {
                if let Some(t) = flush_timer.as_mut() {
                    t.await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {
                flush_timer = None;
                last_flush = Some(tokio::time::Instant::now());
                if !flush(&mut buf) {
                    let _ = close_tx.send(true);
                    break;
                }
            }
        }
    }
    let _ = flush(&mut buf);
    // The exit notice must follow the last chunk.
    queue.close();
    let _ = sender.await;
    term::finished(&app, &id, code);
}

/// Most output kept while a shell is being set up.
const EARLY_MAX: usize = 4 * 1024 * 1024;

/// Keeps what arrived before the shell was ready; false if it is too much. Counted in bytes too, because russh joins
/// unread packets into one message.
fn keep_early(early: &mut VecDeque<ChannelMsg>, msg: ChannelMsg) -> bool {
    let size = |msg: &ChannelMsg| match msg {
        ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => data.len(),
        _ => 0,
    };
    let kept: usize = early.iter().map(size).sum();
    if early.len() >= 128 || kept + size(&msg) > EARLY_MAX {
        return false;
    }
    early.push_back(msg);
    true
}

/// Russh queues the request. The server's decision arrives as a separate channel message.
async fn wait_channel_reply(
    channel: &mut russh::Channel<Msg>,
    mut early: Option<&mut VecDeque<ChannelMsg>>,
) -> Result<(), russh::Error> {
    while let Some(msg) = channel.wait().await {
        match msg {
            ChannelMsg::Success => return Ok(()),
            ChannelMsg::Failure => return Err(russh::Error::RequestDenied),
            ChannelMsg::Close => break,
            ChannelMsg::Data { .. }
            | ChannelMsg::ExtendedData { .. }
            | ChannelMsg::ExitStatus { .. }
            | ChannelMsg::ExitSignal { .. } => {
                let out = early.as_deref_mut().ok_or(russh::Error::WrongChannel)?;
                if !keep_early(out, msg) {
                    return Err(russh::Error::Pending);
                }
            }
            _ => {}
        }
    }
    Err(russh::Error::HUP)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn ssh_open_shell(
    app: AppHandle,
    state: State<'_, SshState>,
    terms: State<'_, Terminals>,
    conn_id: String,
    cols: u16,
    rows: u16,
    on_data: Channel,
    log: Option<crate::session_log::AutoLog>,
) -> CmdResult<String> {
    let (handle, forward_agent, x11) = {
        let map = state.conns.lock().unwrap();
        let c = map
            .get(&conn_id)
            .ok_or_else(|| "err.ssh.notFound".to_string())?;
        (c.target.clone(), c.forward_agent, c.x11.clone())
    };
    // If the server does not answer (forever with keepalive off), the command must not hang.
    let deadline = tokio::time::Instant::now() + CHANNEL_TIMEOUT;
    let mut channel = tokio::time::timeout_at(deadline, handle.channel_open_session())
        .await
        .map_err(|_| "err.ssh.timeout".to_string())?
        .map_err(|e| crate::err!("err.ssh.channel", error = e))?;
    let mut early = VecDeque::new();
    let setup = async {
        channel
            .request_pty(
                true,
                "xterm-256color",
                cols.max(1).into(),
                rows.max(1).into(),
                0,
                0,
                &[(russh::Pty::IUTF8, 1)],
            )
            .await
            .map_err(|e| crate::err!("err.ssh.pty", error = e))?;
        let x11_asked = match &x11 {
            Some(x) => channel
                .request_x11(true, false, x11::PROTO, x.fake_hex(), x.screen)
                .await
                .is_ok(),
            None => false,
        };
        if forward_agent {
            // Optional agent forwarding does not delay opening the shell.
            let _ = channel.agent_forward(false).await;
        }
        channel
            .request_shell(true)
            .await
            .map_err(|e| crate::err!("err.term.shell", error = e))?;
        // Sent together, as `ssh` does, and answered in order: waiting for each would add a round trip per request.
        wait_channel_reply(&mut channel, Some(&mut early))
            .await
            .map_err(|e| crate::err!("err.ssh.pty", error = e))?;
        if let Some(x) = &x11 {
            // Like `ssh -X`: a refusal (X11Forwarding no, no xauth on the server) is shown once; the shell still opens.
            let ok = x11_asked
                && wait_channel_reply(&mut channel, Some(&mut early))
                    .await
                    .is_ok();
            if !ok {
                x.warn(&app, &conn_id, "err.x11.refused".into());
            }
        }
        wait_channel_reply(&mut channel, Some(&mut early))
            .await
            .map_err(|e| crate::err!("err.term.shell", error = e))
    };
    let result = tokio::time::timeout_at(deadline, setup)
        .await
        .unwrap_or_else(|_| Err("err.ssh.timeout".into()));
    // Opened after the shell is up (no empty log for a failed open), started before the reader (the MOTD is logged too)
    let log = match result {
        Ok(()) => crate::session_log::open_auto(&app, log).await,
        Err(e) => Err(e),
    };
    let log = match log {
        Ok(log) => log,
        Err(e) => {
            drop(channel.into_stream()); // Russh sends the channel close request when the stream is dropped.
            return Err(e);
        }
    };

    let (read, write) = channel.split();
    let (data_tx, data_rx) = mpsc::channel(1024);
    let (resize_tx, resize_rx) = tokio::sync::watch::channel(None);
    let (close_tx, close_rx) = tokio::sync::watch::channel(false);
    let id = Terminals::new_id();
    let close_for_reader = close_tx.clone();
    terms.insert(
        id.clone(),
        Arc::new(SshTerm {
            data_tx,
            resize_tx,
            close_tx,
        }),
    );
    tokio::spawn(shell_writer(write, data_rx, resize_rx, close_rx));
    if let Some(log) = log {
        log.start(id.clone());
    }
    let flow = terms.flow(&id);
    let out = terms.output(&id, on_data);
    tokio::spawn(shell_reader(
        app,
        id.clone(),
        read,
        early,
        out,
        flow,
        close_for_reader,
    ));
    Ok(id)
}

/// Used by sftp.rs: opens a new session channel on the connection and requests the "sftp" subsystem.
pub async fn open_sftp_channel(state: &SshState, conn_id: &str) -> CmdResult<russh::Channel<Msg>> {
    let handle = state.handle(conn_id)?;
    let deadline = tokio::time::Instant::now() + CHANNEL_TIMEOUT;
    let mut ch = tokio::time::timeout_at(deadline, handle.channel_open_session())
        .await
        .map_err(|_| "err.ssh.timeout".to_string())?
        .map_err(|e| crate::err!("err.sftp.channel", error = e))?;
    let setup = async {
        ch.request_subsystem(true, "sftp")
            .await
            .map_err(|e| crate::err!("err.sftp.subsystem", error = e))?;
        wait_channel_reply(&mut ch, None)
            .await
            .map_err(|e| crate::err!("err.sftp.subsystem", error = e))
    };
    let result = tokio::time::timeout_at(deadline, setup)
        .await
        .unwrap_or_else(|_| Err("err.ssh.timeout".into()));
    if let Err(e) = result {
        drop(ch.into_stream());
        return Err(e);
    }
    Ok(ch)
}

/// End-to-end tests against a real SSH server (see src-tauri/tests/e2e). Not compiled on macOS because the Tauri
/// event loop can only be created on the main thread (see tests/e2e/mod.rs).
#[cfg(all(test, not(target_os = "macos")))]
#[path = "../tests/e2e/mod.rs"]
mod e2e;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_route_matches_only_the_same_hops() {
        let hop = |host, user| HopAddr::new(host, 22, user, None, None);
        let open = [hop("jump", "ops"), hop("web", "root")];
        assert!(same_route(&[hop("JUMP", "ops"), hop("web", "root")], &open));
        // No user in the profile: the one typed at login
        assert!(same_route(&[hop("jump", "ops"), hop("web", "")], &open));
        assert!(!same_route(
            &[hop("jump", "ops"), hop("web", "deploy")],
            &open
        ));
        assert!(!same_route(
            &[hop("jump", "ops"), hop("web2", "root")],
            &open
        ));
        assert!(!same_route(&[hop("web", "root")], &open));
    }

    #[tokio::test(start_paused = true)]
    async fn shell_queue_makes_a_file_transfer_wait_for_room() {
        let q = ShellQueue::default();
        q.push(vec![0; SHELL_QUEUE_MAX / 2 + 1]);
        let wait =
            |lossless| tokio::time::timeout(Duration::from_secs(1), q.room(move || lossless));
        assert!(wait(false).await.is_ok(), "the shell itself never waits");
        assert!(wait(true).await.is_err());
        q.pop().await;
        assert!(wait(true).await.is_ok());
    }

    #[tokio::test]
    async fn shell_queue_caps_memory_on_push_and_keeps_the_newest_output() {
        let q = ShellQueue::default();
        let chunk = 1024 * 1024;
        // A stalled sender (no pops) while 4x the cap arrives: memory must stay at the cap.
        for i in 0..(4 * SHELL_QUEUE_MAX / chunk) {
            q.push(vec![(i % 251) as u8; chunk]);
            let bytes = q.inner.lock().unwrap().1;
            assert!(bytes <= SHELL_QUEUE_MAX, "{bytes} queued");
        }
        // The prompt after Ctrl+C still gets through and comes last.
        q.push(b"$ ".to_vec());
        q.close();
        let mut got = Vec::new();
        while let Some(c) = q.pop().await {
            got.push(c);
        }
        assert_eq!(got.last().unwrap(), b"$ ");
        assert!(got.iter().map(Vec::len).sum::<usize>() <= SHELL_QUEUE_MAX);
        // The newest chunk before the prompt is the last one pushed.
        assert_eq!(
            got[got.len() - 2][0],
            ((4 * SHELL_QUEUE_MAX / chunk - 1) % 251) as u8
        );
        assert!(q.pop().await.is_none());
    }

    #[test]
    fn ki_answer_fills_password_and_totp_code() {
        let p = |text: &str, echo| Prompt {
            prompt: text.into(),
            echo,
        };
        for t in [
            "Verification code: ",
            "One-time password:",
            "Enter OTP",
            "RSA TOKEN:",
            "Authenticator code: ",
            "2FA code",
            "Passcode or option (1-3): ",
            "Two-factor code:",
        ] {
            assert!(looks_like_otp(t), "{t}");
        }
        for t in ["Password: ", "Enter passphrase for key:", "Username:"] {
            assert!(!looks_like_otp(t), "{t}");
        }
        let code = [p("Verification code: ", false)];
        assert_eq!(ki_answer(&code, true, true), KiAnswer::Totp);
        assert_eq!(ki_answer(&[p("Token:", true)], false, true), KiAnswer::Totp);
        // Once the code was sent (or without a secret) the prompt goes to the user.
        assert_eq!(ki_answer(&code, true, false), KiAnswer::Ask);
        // With a secret, a one-time password prompt gets the code, not the account password.
        let otp_pw = [p("One-time password:", false)];
        assert_eq!(ki_answer(&otp_pw, true, true), KiAnswer::Totp);
        assert_eq!(ki_answer(&otp_pw, true, false), KiAnswer::Password);
        let pw = [p("Password: ", false)];
        assert_eq!(ki_answer(&pw, true, true), KiAnswer::Password);
        assert_eq!(ki_answer(&pw, false, true), KiAnswer::Ask);
        assert_eq!(
            ki_answer(&[p("Password: ", true)], true, true),
            KiAnswer::Ask
        );
        // Multi-prompt rounds are never filled automatically.
        let both = [p("Password: ", false), p("Verification code: ", false)];
        assert_eq!(ki_answer(&both, true, true), KiAnswer::Ask);
        assert_eq!(ki_answer(&[], true, true), KiAnswer::Empty);
    }

    #[test]
    fn host_key_order_prefers_sha2_for_known_rsa() {
        use russh::keys::{Algorithm, EcdsaCurve};
        let defaults = russh::Preferred::default().key;
        let rsa = |hash| Algorithm::Rsa { hash };
        let ordered = host_key_order(vec![rsa(None), rsa(None)], &defaults);
        assert_eq!(
            ordered[..4],
            [
                rsa(Some(HashAlg::Sha512)),
                rsa(Some(HashAlg::Sha256)),
                rsa(None),
                Algorithm::Ed25519
            ]
        );
        assert_eq!(ordered.len(), defaults.len());
        let ecdsa = Algorithm::Ecdsa {
            curve: EcdsaCurve::NistP256,
        };
        let ordered = host_key_order(vec![ecdsa.clone()], &defaults);
        assert_eq!(ordered[..2], [ecdsa, Algorithm::Ed25519]);
        assert_eq!(ordered.len(), defaults.len());
    }

    #[test]
    fn saved_secret_needs_matching_protocol_and_endpoint() {
        let p: profiles::ProfileInput = serde_json::from_value(serde_json::json!({
            "id": "6f1c5b0e-4a7d-4d1e-9a51-0c2b8f2c9a10", "name": "A", "group": null,
            "host": "Example.com", "port": 22, "username": "alice", "auth": "password", "keyPath": null
        }))
        .unwrap();
        let (ssh, ftp_p, ftps) = (Protocol::Ssh, Protocol::Ftp, Protocol::Ftps);
        assert!(secret_allowed(&p, ssh, "example.com", 22, "alice"));
        assert!(!secret_allowed(&p, ftp_p, "example.com", 22, "alice"));
        assert!(!secret_allowed(&p, ssh, "192.0.2.10", 22, "alice"));
        assert!(!secret_allowed(&p, ssh, "example.com", 2222, "alice"));
        assert!(!secret_allowed(&p, ssh, "example.com", 22, "bob"));
        let ftp = profiles::ProfileInput {
            protocol: Protocol::Ftp,
            ..p
        };
        assert!(secret_allowed(&ftp, ftp_p, "example.com", 22, "alice"));
        assert!(!secret_allowed(&ftp, ssh, "example.com", 22, "alice"));
        // An FTPS profile's secret never goes out over plain FTP
        let ftps_profile = profiles::ProfileInput {
            protocol: ftps,
            ..ftp
        };
        assert!(!secret_allowed(
            &ftps_profile,
            ftp_p,
            "example.com",
            22,
            "alice"
        ));
        let rdp_profile = profiles::ProfileInput {
            protocol: Protocol::Rdp,
            port: 3389,
            ..ftps_profile
        };
        assert!(secret_allowed(
            &rdp_profile,
            Protocol::Rdp,
            "example.com",
            3389,
            "alice"
        ));
        assert!(!secret_allowed(
            &rdp_profile,
            Protocol::Rdp,
            "example.com",
            3389,
            "bob"
        ));
        assert!(!secret_allowed(
            &rdp_profile,
            ssh,
            "example.com",
            3389,
            "alice"
        ));
    }

    #[test]
    fn early_output_is_limited_in_bytes_over_all_messages() {
        let data = |len: usize| ChannelMsg::Data {
            data: vec![0; len].into(),
        };
        let mut early = VecDeque::new();
        assert!(keep_early(&mut early, data(EARLY_MAX - 1)));
        assert!(!keep_early(&mut early, data(2)));
        assert!(keep_early(&mut early, data(1)));
        assert!(!keep_early(&mut early, data(1)));
        assert!(keep_early(
            &mut early,
            ChannelMsg::ExitStatus { exit_status: 0 }
        ));
        assert_eq!(early.len(), 3);
    }

    #[test]
    fn kex_order_adds_ecdh_nist_after_curve25519_without_sha1() {
        let default = russh::Preferred::default();
        // Everything russh offers by default stays, in the same relative order.
        let kept: Vec<_> = KEX_ORDER
            .iter()
            .filter(|k| default.kex.contains(k))
            .collect();
        assert_eq!(kept, default.kex.iter().collect::<Vec<_>>());
        let pos = |name| KEX_ORDER.iter().position(|k| *k == name).unwrap();
        assert!(pos(russh::kex::CURVE25519) < pos(russh::kex::ECDH_SHA2_NISTP256));
        assert!(pos(russh::kex::MLKEM768X25519_SHA256) < pos(russh::kex::ECDH_SHA2_NISTP256));
        assert!(pos(russh::kex::ECDH_SHA2_NISTP521) < pos(russh::kex::DH_GEX_SHA256));
        // The three ECDH-NIST curves and DH groups 15-18.
        assert_eq!(KEX_ORDER.len(), default.kex.len() + 7);
        assert!(KEX_ORDER.contains(&russh::kex::DH_G16_SHA512));
        assert!(!KEX_ORDER.iter().any(|k| k.as_ref().contains("sha1")));
    }

    #[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
    #[test]
    fn cipher_order_puts_aes_gcm_first_and_keeps_russh_defaults() {
        let default = russh::Preferred::default();
        let set =
            |c: &[russh::cipher::Name]| c.iter().copied().collect::<std::collections::HashSet<_>>();
        assert_eq!(CIPHER_ORDER.len(), default.cipher.len());
        assert_eq!(set(CIPHER_ORDER), set(&default.cipher));
        assert_eq!(CIPHER_ORDER[0], russh::cipher::AES_256_GCM);
    }

    #[test]
    fn hashed_known_hosts_entry_matches_openssh_hmac_sha1() {
        // python3: hmac.new(bytes(range(20)), b"[example.com]:2222", hashlib.sha1)
        let entry = "|1|AAECAwQFBgcICQoLDA0ODxAREhM=|Wgcx+Fm+LmaWwC7rQ80eIf2uHe0=";
        assert!(matches_hashed_host(entry, "[example.com]:2222"));
        assert!(!matches_hashed_host(entry, "example.com"));
    }

    const K1: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJdD7y3aLq454yWBdwLWbieU1ebz9/cu7/QEXn9OIeZJ";
    const K2: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILIG2T/B0l0gaqj3puu510tu9N1OkQ4znY3LYuEm5zCF";

    fn key(s: &str) -> PublicKey {
        PublicKey::from_openssh(s).unwrap()
    }

    #[tokio::test]
    async fn user_known_hosts_survives_invalid_utf8_and_reports_read_errors() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known_hosts");
        assert_eq!(read_known_hosts(&path).await.as_deref(), Ok(""));

        let mut text = b"# fran\xe7ais\n192.0.2.10 ".to_vec();
        text.extend_from_slice(K1.as_bytes());
        text.extend_from_slice(b"\n@revoked * ");
        text.extend_from_slice(K2.as_bytes());
        std::fs::write(&path, text).unwrap();
        let user = read_known_hosts(&path).await.unwrap();
        let status = host_status("", &user, "192.0.2.10", 22, &key(K1));
        assert!(matches!(status, HostStatus::Trusted));
        for host in ["192.0.2.10", "192.0.2.11"] {
            let status = host_status("", &user, host, 22, &key(K2));
            assert!(matches!(status, HostStatus::Changed(_)), "{host}");
        }

        // A folder in its place stands for any other read error (root ignores file modes).
        let err = read_known_hosts(dir.path()).await.unwrap_err();
        assert!(err.starts_with("err.knownHosts.unreadable|"), "{err}");
    }

    #[test]
    fn connect_result_json() {
        let v = serde_json::to_value(ConnectResult::HostKeyChanged {
            host: "h".into(),
            port: 22,
            algorithm: "ssh-ed25519".into(),
            fingerprint: "SHA256:a".into(),
            previous_fingerprint: "SHA256:b".into(),
            hop: HOP_TARGET,
            jump_id: None,
        })
        .unwrap();
        assert_eq!(v["status"], "hostKeyChanged");
        assert_eq!(v["previousFingerprint"], "SHA256:b");
        assert_eq!(v["hop"], "target");
        assert!(v.get("jumpId").is_none());
        let v = serde_json::to_value(ConnectResult::HostKeyUnknown {
            host: "h".into(),
            port: 22,
            algorithm: "ssh-ed25519".into(),
            fingerprint: "SHA256:a".into(),
            hop: HOP_JUMP,
            jump_id: Some("j1".into()),
        })
        .unwrap();
        assert_eq!(v["hop"], "jump");
        assert_eq!(v["jumpId"], "j1");
        let v = serde_json::to_value(ConnectResult::Connected {
            conn_id: "c".into(),
            warnings: Vec::new(),
            kex: None,
        })
        .unwrap();
        assert_eq!(v, serde_json::json!({"status": "connected", "connId": "c"}));
        let v = serde_json::to_value(ConnectResult::Connected {
            conn_id: "c".into(),
            warnings: vec!["err.x11.badDisplay".into()],
            kex: Some("mlkem768x25519-sha256".into()),
        })
        .unwrap();
        assert_eq!(v["warnings"], serde_json::json!(["err.x11.badDisplay"]));
        assert_eq!(v["kex"], "mlkem768x25519-sha256");
        let v = serde_json::to_value(ConnectResult::NeedSecret {
            kind: "password",
            hop: HOP_JUMP,
            jump_id: Some("j".into()),
        })
        .unwrap();
        assert_eq!(
            v,
            serde_json::json!({"status": "needSecret", "kind": "password", "hop": "jump", "jumpId": "j"})
        );
        let v = serde_json::to_value(ConnectResult::AuthFailed {
            message: "m".into(),
            hop: HOP_TARGET,
            jump_id: None,
        })
        .unwrap();
        assert_eq!(
            v,
            serde_json::json!({"status": "authFailed", "message": "m", "hop": "target"})
        );
    }

    #[test]
    fn connect_request_json() {
        let base = serde_json::json!({
            "host": "h", "port": 22, "username": "u", "auth": "key", "keyPath": "/k",
            "profileId": "p", "secret": null, "saveSecret": true,
        });
        let r: ConnectRequest = serde_json::from_value(base.clone()).unwrap();
        assert!(r.auth == AuthMethod::Key && r.save_secret && r.profile_id.as_deref() == Some("p"));
        assert!(r.jump_profile_id.is_none() && r.jump_secrets.is_empty());

        let mut with_jump = base.clone();
        with_jump["jumpProfileId"] = "j".into();
        with_jump["jumpSecrets"] = serde_json::json!({"j": "s"});
        let r: ConnectRequest = serde_json::from_value(with_jump).unwrap();
        assert_eq!(r.jump_profile_id.as_deref(), Some("j"));
        assert_eq!(r.jump_secrets.get("j").map(String::as_str), Some("s"));
        assert!(r.cert_path.is_none() && r.proxy.is_none());

        let mut with_proxy_and_cert = base;
        with_proxy_and_cert["certPath"] = "/k-cert.pub".into();
        with_proxy_and_cert["proxy"] = serde_json::json!({
            "kind": "socks5",
            "host": "127.0.0.1",
            "port": 1080,
            "username": "alice",
        });
        let r: ConnectRequest = serde_json::from_value(with_proxy_and_cert).unwrap();
        assert_eq!(r.cert_path.as_deref(), Some("/k-cert.pub"));
        let p = r.proxy.as_ref().expect("proxy");
        assert_eq!(p.kind, ProxyKind::Socks5);
        assert_eq!(p.host, "127.0.0.1");
        assert_eq!(p.port, 1080);
        assert_eq!(p.username.as_deref(), Some("alice"));
    }

    #[tokio::test]
    async fn receive_window_is_wide_only_during_large_downloads() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let stream = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (mut server, _) = listener.accept().await.unwrap();
        let downloads = Arc::new(AtomicUsize::new(0));
        let mut socket = Socket {
            stream,
            downloads: downloads.clone(),
            wide: false,
        };
        let size = |s: &Socket| {
            socket2::SockRef::from(&s.stream)
                .recv_buffer_size()
                .unwrap()
        };
        let own = size(&socket);
        let (wide, narrow) = if cfg!(windows) {
            (4 * 1024 * 1024, 256 * 1024)
        } else {
            (own, own)
        };
        let mut running = vec![WideWindow::new(&downloads), WideWindow::new(&downloads)];
        for expected in [wide, wide, narrow] {
            server.write_all(b"x").await.unwrap();
            assert_eq!(socket.read_u8().await.unwrap(), b'x');
            assert_eq!(size(&socket), expected);
            running.pop();
        }

        // Nothing else holds the socket open: the server sees the close at once, also during a download.
        let _running = WideWindow::new(&downloads);
        drop(socket);
        let end = tokio::time::timeout(Duration::from_secs(1), server.read(&mut [0; 1])).await;
        assert!(matches!(end, Ok(Ok(0))), "{end:?}");
    }

    #[tokio::test]
    async fn connect_tcp_http_proxy() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req = Vec::new();
            while !req.ends_with(b"\r\n\r\n") {
                req.push(sock.read_u8().await.unwrap());
            }
            let text = String::from_utf8(req).unwrap();
            assert!(text.starts_with("CONNECT target.example:22 HTTP/1.1\r\n"));
            assert!(text.contains("Host: target.example:22\r\n"));
            assert!(text.contains("Proxy-Authorization: Basic YWxpY2U6\r\n"));

            // The reply and the SSH banner right after it are sent at once; there must be no over-read.
            sock.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\nSSH-2.0-test\r\n")
                .await
                .unwrap();
            sock.flush().await.unwrap();
        });

        let proxy = ProxyConfig {
            kind: ProxyKind::Http,
            host: "127.0.0.1".into(),
            port: addr.port(),
            username: Some("alice".into()),
        };
        let mut stream = connect_tcp("target.example", 22, Some(&proxy), None)
            .await
            .unwrap();
        let mut banner = [0u8; 14];
        stream.read_exact(&mut banner).await.unwrap();
        assert_eq!(&banner, b"SSH-2.0-test\r\n");
        server.await.unwrap();

        // 407 must be rejected
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req = Vec::new();
            while !req.ends_with(b"\r\n\r\n") {
                req.push(sock.read_u8().await.unwrap());
            }
            sock.write_all(b"HTTP/1.1 407 Proxy Auth Required\r\n\r\n")
                .await
                .unwrap();
        });
        let proxy = ProxyConfig {
            kind: ProxyKind::Http,
            host: "127.0.0.1".into(),
            port: addr.port(),
            username: None,
        };
        assert!(
            connect_tcp("target.example", 22, Some(&proxy), None)
                .await
                .is_err()
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn connect_tcp_socks5_proxy() {
        // 1) With user name (RFC 1929) + domain name (ATYP=0x03)
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut greet = [0u8; 4];
            sock.read_exact(&mut greet).await.unwrap();
            assert_eq!(greet, [0x05, 0x02, 0x00, 0x02]);
            // select RFC 1929
            sock.write_all(&[0x05, 0x02]).await.unwrap();

            let mut auth_head = [0u8; 2];
            sock.read_exact(&mut auth_head).await.unwrap();
            assert_eq!(auth_head, [0x01, 3]);
            let mut rest = [0u8; 4]; // "bob" + plen=0
            sock.read_exact(&mut rest).await.unwrap();
            assert_eq!(&rest, b"bob\x00");
            sock.write_all(&[0x01, 0x00]).await.unwrap();

            // CONNECT request
            let mut req_head = [0u8; 5];
            sock.read_exact(&mut req_head).await.unwrap();
            assert_eq!(req_head[0..4], [0x05, 0x01, 0x00, 0x03]);
            let domain_len = usize::from(req_head[4]);
            let mut domain_port = vec![0u8; domain_len + 2];
            sock.read_exact(&mut domain_port).await.unwrap();
            assert_eq!(&domain_port[..domain_len], b"ssh.example");
            assert_eq!(&domain_port[domain_len..], &2222u16.to_be_bytes());

            // Success reply + tunnel data right after it
            sock.write_all(&[0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0])
                .await
                .unwrap();
            sock.write_all(b"OK").await.unwrap();
            sock.flush().await.unwrap();
        });

        let proxy = ProxyConfig {
            kind: ProxyKind::Socks5,
            host: "127.0.0.1".into(),
            port: addr.port(),
            username: Some("bob".into()),
        };
        let mut stream = connect_tcp("ssh.example", 2222, Some(&proxy), None)
            .await
            .unwrap();
        let mut buf = [0u8; 2];
        stream.read_exact(&mut buf).await.unwrap();
        assert_eq!(&buf, b"OK");
        server.await.unwrap();

        // 2) No authentication + error reply (0x05 Connection refused)
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut greet = [0u8; 3];
            sock.read_exact(&mut greet).await.unwrap();
            assert_eq!(greet, [0x05, 0x01, 0x00]);
            sock.write_all(&[0x05, 0x00]).await.unwrap();

            // IPv4 CONNECT request (4 header + 4 IP + 2 port)
            let mut req = [0u8; 10];
            sock.read_exact(&mut req).await.unwrap();
            assert_eq!(req[0..4], [0x05, 0x01, 0x00, 0x01]);
            assert_eq!(&req[4..8], &[192, 0, 2, 1]);
            assert_eq!(&req[8..10], &22u16.to_be_bytes());

            sock.write_all(&[0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await
                .unwrap();
        });
        let proxy = ProxyConfig {
            kind: ProxyKind::Socks5,
            host: "127.0.0.1".into(),
            port: addr.port(),
            username: None,
        };
        assert!(
            connect_tcp("192.0.2.1", 22, Some(&proxy), None)
                .await
                .is_err()
        );
        server.await.unwrap();
    }

    /// Reads one CONNECT request (headers only) and answers with `reply`.
    async fn http_proxy_once(listener: &tokio::net::TcpListener, reply: &[u8]) -> String {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut req = Vec::new();
        while !req.ends_with(b"\r\n\r\n") {
            req.push(sock.read_u8().await.unwrap());
        }
        sock.write_all(reply).await.unwrap();
        sock.flush().await.unwrap();
        String::from_utf8(req).unwrap()
    }

    #[tokio::test]
    async fn connect_tcp_http_proxy_password() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy = ProxyConfig {
            kind: ProxyKind::Http,
            host: "127.0.0.1".into(),
            port: listener.local_addr().unwrap().port(),
            username: Some("alice".into()),
        };
        let server = tokio::spawn(async move {
            let ok = http_proxy_once(&listener, b"HTTP/1.1 200 OK\r\n\r\n").await;
            let denied =
                http_proxy_once(&listener, b"HTTP/1.1 407 Proxy Auth Required\r\n\r\n").await;
            (ok, denied)
        });
        connect_tcp("target.example", 22, Some(&proxy), Some("s3cret"))
            .await
            .unwrap();
        let err = connect_tcp("target.example", 22, Some(&proxy), Some("wrong"))
            .await
            .unwrap_err();
        assert_eq!(err, "err.ssh.proxyAuth");
        let (ok, denied) = server.await.unwrap();
        assert_eq!(
            ok,
            "CONNECT target.example:22 HTTP/1.1\r\nHost: target.example:22\r\n\
             Proxy-Authorization: Basic YWxpY2U6czNjcmV0\r\n\r\n" // alice:s3cret
        );
        assert!(denied.contains("Proxy-Authorization: Basic YWxpY2U6d3Jvbmc=\r\n")); // alice:wrong
    }

    #[tokio::test]
    async fn connect_tcp_socks5_proxy_password() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy = ProxyConfig {
            kind: ProxyKind::Socks5,
            host: "127.0.0.1".into(),
            port: listener.local_addr().unwrap().port(),
            username: Some("alice".into()),
        };
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut greet = [0u8; 4];
            sock.read_exact(&mut greet).await.unwrap();
            assert_eq!(greet, [0x05, 0x02, 0x00, 0x02]);
            sock.write_all(&[0x05, 0x02]).await.unwrap();
            // RFC 1929: VER, ULEN, UNAME, PLEN, PASSWD
            let mut auth = [0u8; 14];
            sock.read_exact(&mut auth).await.unwrap();
            assert_eq!(&auth, b"\x01\x05alice\x06s3cret");
            sock.write_all(&[0x01, 0x01]).await.unwrap(); // failure
            sock.flush().await.unwrap();
            listener
        });
        let err = connect_tcp("ssh.example", 22, Some(&proxy), Some("s3cret"))
            .await
            .unwrap_err();
        assert_eq!(err, "err.ssh.proxyAuth");
        let _listener = server.await.unwrap();

        // RFC 1929 length limit: rejected before anything is sent
        let long = "x".repeat(256);
        let err = connect_tcp("ssh.example", 22, Some(&proxy), Some(&long))
            .await
            .unwrap_err();
        assert!(err.starts_with("err.ssh.connect"), "{err}");
    }

    #[test]
    fn proxy_auth_failure_asks_for_the_proxy_password() {
        let hop = |username: Option<&str>| Hop {
            host: "ssh.example".into(),
            port: 22,
            username: "alice".into(),
            auth: AuthMethod::Password,
            key_path: None,
            cert_path: None,
            proxy: Some(ProxyConfig {
                kind: ProxyKind::Http,
                host: "proxy.example".into(),
                port: 8080,
                username: username.map(String::from),
            }),
            proxy_command: None,
            profile_id: Some("jump-id".into()),
            secret: None,
            proxy_secret: None,
            label: HOP_JUMP,
        };
        let json = |s: Stop| match s {
            Stop::Result(r) => serde_json::to_value(r).unwrap(),
            Stop::Fail(e) => serde_json::Value::String(e),
        };
        let with_user = hop(Some("bob"));
        assert_eq!(
            json(with_user.proxy_failure(PROXY_AUTH.into(), false)),
            serde_json::json!({"status": "needSecret", "kind": "proxyPassword", "hop": "jump", "jumpId": "jump-id"})
        );
        assert_eq!(
            json(with_user.proxy_failure(PROXY_AUTH.into(), true)),
            serde_json::json!({"status": "authFailed", "message": "err.ssh.proxyAuth", "hop": "jump", "jumpId": "jump-id"})
        );
        // Other errors and a proxy without a username stay plain errors
        assert_eq!(
            json(with_user.proxy_failure("err.ssh.timeout".into(), false)),
            "err.ssh.timeout"
        );
        assert_eq!(
            json(hop(None).proxy_failure(PROXY_AUTH.into(), false)),
            "err.ssh.proxyAuth"
        );
    }

    #[test]
    fn host_certificate_validation() {
        use russh::keys::{
            Algorithm,
            ssh_key::certificate::{Builder, CertType},
        };
        let generate = || PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
        let ca = generate();
        let key = generate();
        let signed = |issuer: &PrivateKey, kind, end| {
            let mut builder =
                Builder::new(vec![1; 32], key.public_key().key_data().clone(), 0, end).unwrap();
            builder.cert_type(kind).unwrap();
            builder.valid_principal("srv.example").unwrap();
            builder.sign(issuer).unwrap()
        };
        let authority = ca.public_key().to_openssh().unwrap();
        let mut kh = KnownHosts {
            vault: "".into(),
            session: "".into(),
            user: format!("@cert-authority *.example,!excluded.example {authority}\n").into(),
        };
        let cert = signed(&ca, CertType::Host, u64::MAX);
        assert!(kh.trusts_certificate("SRV.example", 22, &cert));
        assert!(kh.authorities("excluded.example", 22).is_empty());
        assert!(!kh.trusts_certificate("other.example", 22, &cert));
        assert!(!kh.trusts_certificate("srv.example", 2222, &cert));
        for invalid in [
            signed(&ca, CertType::User, u64::MAX),
            signed(&ca, CertType::Host, 1),
            signed(&generate(), CertType::Host, u64::MAX),
        ] {
            assert!(!kh.trusts_certificate("srv.example", 22, &invalid));
        }
        for revoked in [authority, key.public_key().to_openssh().unwrap()] {
            kh.vault = format!("@revoked *.example {revoked}").into();
            assert!(!kh.trusts_certificate("srv.example", 22, &cert));
        }
    }

    #[test]
    fn known_hosts_wildcards_and_negation() {
        let text = format!("*.example.com,!bad.example.com {K1}\n");
        assert_eq!(stored_keys(&text, "a.example.com", 22).len(), 1);
        assert!(stored_keys(&text, "bad.example.com", 22).is_empty());
        assert!(stored_keys(&text, "example.com", 22).is_empty());
        assert_eq!(
            host_status("", &text, "a.example.com", 22, &key(K1)),
            HostStatus::Trusted
        );
        assert_eq!(
            host_status("", &text, "bad.example.com", 22, &key(K1)),
            HostStatus::Unknown
        );
        let port = format!("[*.example.com]:2222 {K1}\n");
        assert_eq!(stored_keys(&port, "A.EXAMPLE.COM", 2222).len(), 1);
        // Replacing a single host keeps the wildcard for other hosts but excludes this host from it.
        let out = add_known_host(&text, "a.example.com", 22, &key(K2), true).unwrap();
        assert!(
            out.starts_with(&format!(
                "*.example.com,!bad.example.com,!a.example.com {K1}\n"
            )),
            "{out}"
        );
        assert_eq!(
            host_status(&out, "", "a.example.com", 22, &key(K2)),
            HostStatus::Trusted
        );
        assert_ne!(
            host_status(&out, "", "a.example.com", 22, &key(K1)),
            HostStatus::Trusted
        );
        assert_eq!(
            host_status(&out, "", "b.example.com", 22, &key(K1)),
            HostStatus::Trusted
        );
        assert_eq!(
            host_status(&out, "", "bad.example.com", 22, &key(K1)),
            HostStatus::Unknown
        );

        let out = add_known_host(&port, "a.example.com", 2222, &key(K2), true).unwrap();
        assert!(
            out.starts_with(&format!(
                "[*.example.com]:2222,![a.example.com]:2222 {K1}\n"
            )),
            "{out}"
        );
        assert_eq!(
            host_status(&out, "", "a.example.com", 2222, &key(K2)),
            HostStatus::Trusted
        );
        assert_ne!(
            host_status(&out, "", "a.example.com", 2222, &key(K1)),
            HostStatus::Trusted
        );
        assert_eq!(
            host_status(&out, "", "b.example.com", 2222, &key(K1)),
            HostStatus::Trusted
        );
    }

    #[tokio::test]
    async fn agent_certificate_identity_authenticates() {
        use russh::keys::Algorithm;
        use russh::keys::signature::{SignatureEncoding as _, Signer as _};
        use russh::keys::ssh_key::certificate::{Builder, CertType};

        let mut rng = rand::rng();
        let ca = PrivateKey::random(&mut rng, Algorithm::Ed25519).unwrap();
        let key = PrivateKey::random(&mut rng, Algorithm::Ed25519).unwrap();
        let mut builder = Builder::new(
            vec![7; 32],
            key.public_key().key_data().clone(),
            0,
            u64::MAX,
        )
        .unwrap();
        builder.cert_type(CertType::User).unwrap();
        builder.key_id("agent-cert").unwrap();
        builder.valid_principal("tester").unwrap();
        let cert = builder.sign(&ca).unwrap();

        #[derive(Debug)]
        struct SignErr;
        impl From<russh::SendError> for SignErr {
            fn from(_: russh::SendError) -> Self {
                SignErr
            }
        }
        impl std::fmt::Display for SignErr {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("sign failed")
            }
        }
        struct TestSigner {
            key: PrivateKey,
            signed_cert: Arc<std::sync::atomic::AtomicBool>,
        }
        impl russh::Signer for TestSigner {
            type Error = SignErr;
            async fn auth_sign(
                &mut self,
                identity: &AgentIdentity,
                _hash_alg: Option<HashAlg>,
                to_sign: Vec<u8>,
            ) -> Result<Vec<u8>, Self::Error> {
                if !matches!(identity, AgentIdentity::Certificate { .. }) {
                    return Err(SignErr);
                }
                self.signed_cert
                    .store(true, std::sync::atomic::Ordering::SeqCst);
                let sig = self.key.try_sign(&to_sign).map_err(|_| SignErr)?;
                // Like the agent client: the signed message with the length-prefixed signature appended.
                let encoded = sig.to_bytes();
                let mut out = to_sign;
                out.extend_from_slice(&(encoded.len() as u32).to_be_bytes());
                out.extend_from_slice(&encoded);
                Ok(out)
            }
        }

        struct Server;
        impl russh::server::Handler for Server {
            type Error = russh::Error;
            async fn auth_publickey_offered(
                &mut self,
                _user: &str,
                _offer: russh::server::PublicKeyOffer<'_>,
            ) -> Result<russh::server::Auth, Self::Error> {
                Ok(russh::server::Auth::Accept)
            }
            async fn auth_openssh_certificate(
                &mut self,
                _user: &str,
                cert: &Certificate,
            ) -> Result<russh::server::Auth, Self::Error> {
                Ok(if cert.key_id() == "agent-cert" {
                    russh::server::Auth::Accept
                } else {
                    russh::server::Auth::Reject {
                        proceed_with_methods: None,
                        partial_success: false,
                    }
                })
            }
        }

        struct Client;
        impl russh::client::Handler for Client {
            type Error = russh::Error;
            async fn check_server_key(
                &mut self,
                _key: &PublicKeyOrCertificate,
            ) -> Result<bool, Self::Error> {
                Ok(true)
            }
        }

        let (client_io, server_io) = tokio::io::duplex(64 * 1024);
        let mut server_config = russh::server::Config::default();
        server_config
            .keys
            .push(PrivateKey::random(&mut rng, Algorithm::Ed25519).unwrap());
        server_config.inactivity_timeout = None;
        server_config.auth_rejection_time = std::time::Duration::ZERO;
        server_config.auth_rejection_time_initial = Some(std::time::Duration::ZERO);
        let server = tokio::spawn(async move {
            russh::server::run_stream(Arc::new(server_config), server_io, Server).await
        });
        let mut handle =
            client::connect_stream(Arc::new(client::Config::default()), client_io, Client)
                .await
                .unwrap();
        let signed_cert = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut signer = TestSigner {
            key,
            signed_cert: signed_cert.clone(),
        };
        let ids = vec![AgentIdentity::Certificate {
            certificate: cert,
            comment: String::new(),
        }];
        let r = match authenticate_agent(&mut handle, "tester", &mut signer, ids, &mut None).await {
            Ok(r) => r,
            Err(Stop::Fail(e)) => panic!("agent certificate authentication failed: {e}"),
            Err(Stop::Result(_)) => panic!("agent certificate authentication returned a result"),
        };
        assert!(matches!(r, AuthResult::Success), "{r:?}");
        assert!(signed_cert.load(std::sync::atomic::Ordering::SeqCst));
        server.abort();
    }

    #[test]
    fn host_pattern_format() {
        assert_eq!(host_pattern("example.com", 22), "example.com");
        assert_eq!(host_pattern("example.com", 2222), "[example.com]:2222");
        assert_eq!(host_pattern("::1", 2222), "[::1]:2222");
    }

    #[test]
    fn host_validation() {
        assert!(valid_host("example.com"));
        assert!(valid_host("192.0.2.1"));
        assert!(valid_host("fe80::1"));
        for bad in ["", "a b", "a,b", "a\nb", "*", "user@host", "[::1]"] {
            assert!(!valid_host(bad), "{bad:?}");
        }
    }

    #[test]
    fn parse_and_classify() {
        let text = format!(
            "# comment\n[h]:2222 {K1}\nh,other {K2} comment\n@revoked h {K1}\nbroken line\n[h]:2222 ssh-ed25519 broken\n"
        );
        assert_eq!(stored_keys(&text, "h", 2222).len(), 1);
        assert_eq!(stored_keys(&text, "h", 22).len(), 1);
        assert!(stored_keys(&text, "x", 22).is_empty());
        assert!(stored_keys("", "h", 22).is_empty());

        let stored = stored_keys(&text, "h", 2222);
        assert_eq!(classify(&stored, &key(K1)), HostStatus::Trusted);
        assert_eq!(
            classify(&stored, &key(K2)),
            HostStatus::Changed(fingerprint(&key(K1)))
        );
        assert_eq!(classify(&[], &key(K2)), HostStatus::Unknown);
        assert!(fingerprint(&key(K1)).starts_with("SHA256:"));

        // A different algorithm (ECDSA arriving while Ed25519 is stored) must be Changed, not Unknown.
        const K_ECDSA: &str = "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT/y6v0mKV0U2w0WZ2YB/++Tpockg=";
        let other_algo = key(K_ECDSA);
        assert_eq!(
            classify(&stored, &other_algo),
            HostStatus::Changed(fingerprint(&key(K1)))
        );

        // Case-insensitive match
        let upper = format!("Example.COM {K1}\n@revoked [EX.COM]:2222 {K2}\n");
        assert_eq!(stored_keys(&upper, "example.com", 22).len(), 1);
        assert_eq!(revoked_keys(&upper, "ex.com", 2222).len(), 1);
    }

    #[test]
    fn add_and_replace() {
        let text = add_known_host("", "h", 2222, &key(K1), false).unwrap();
        let text = add_known_host(&text, "other", 22, &key(K2), false).unwrap();
        assert_eq!(text, format!("[h]:2222 {K1}\nother {K2}\n"));

        // replace=false: the old entry stays and the new one is added.
        let kept = add_known_host(&text, "h", 2222, &key(K2), false).unwrap();
        assert_eq!(stored_keys(&kept, "h", 2222).len(), 2);

        let text = add_known_host(&text, "h", 2222, &key(K2), true).unwrap();
        let h = stored_keys(&text, "h", 2222);
        assert_eq!(h.len(), 1);
        assert_eq!(classify(&h, &key(K2)), HostStatus::Trusted);
        assert_eq!(stored_keys(&text, "other", 22).len(), 1);
    }

    #[test]
    fn revoked_and_user_fallback() {
        let k1 = key(K1);
        let k2 = key(K2);
        let user_k1 = format!("h {K1}\n");
        // An @revoked line rejects the key even if it is stored in the vault or ~/.ssh/known_hosts.
        let vault_revoked = format!("h {K1}\n@revoked h {K1}\n");
        assert_eq!(
            host_status(&vault_revoked, &user_k1, "h", 22, &k1),
            HostStatus::Changed(fingerprint(&k1))
        );
        // @revoked in the user file applies even if the vault has a trusted entry.
        let user_revoked = format!("@revoked x,h {K1}\n");
        assert_eq!(
            host_status(&user_k1, &user_revoked, "h", 22, &k1),
            HostStatus::Changed(fingerprint(&k1))
        );
        assert!(is_revoked("", &user_revoked, "h", 22, &k1));
        assert!(!is_revoked("", &user_revoked, "h", 22, &k2));

        // If the vault has an entry for the host, do not fall back to ~/.ssh/known_hosts (the old key is not trusted).
        let vault_replaced = format!("h {K2}\n");
        assert_eq!(
            host_status(&vault_replaced, &user_k1, "h", 22, &k1),
            HostStatus::Changed(fingerprint(&k2))
        );
        assert_eq!(
            host_status(&vault_replaced, &user_k1, "h", 22, &k2),
            HostStatus::Trusted
        );

        // If the vault has no entry for this host, ~/.ssh/known_hosts is used (including case and hashing).
        assert_eq!(host_status("", &user_k1, "h", 22, &k1), HostStatus::Trusted);
        assert_eq!(
            host_status("", &format!("# comment\nH {K1}\n"), "h", 22, &k1),
            HostStatus::Trusted
        );
        assert_eq!(
            host_status("", &user_k1, "h", 22, &k2),
            HostStatus::Changed(fingerprint(&k1))
        );
        assert_eq!(host_status("", "", "h", 22, &k1), HostStatus::Unknown);
    }

    #[test]
    fn forgetting_session_keys_ends_connect_once_trust() {
        let st = SshState::default();
        *st.session_keys.lock().unwrap() = add_known_host("", "h", 22, &key(K1), false).unwrap();
        st.forget_session_keys();
        let session = st.session_keys.lock().unwrap().clone();
        assert_eq!(
            session_host_status("", "", &session, "h", 22, &key(K1)),
            HostStatus::Unknown
        );
    }

    #[test]
    fn session_keys_only_apply_to_hosts_nobody_knows() {
        let (k1, k2) = (key(K1), key(K2));
        let session = add_known_host("", "h", 22, &k1, false).unwrap();
        // Unknown in the vault and ~/.ssh: the session key is trusted, another key is reported as changed.
        assert_eq!(
            session_host_status("", "", &session, "h", 22, &k1),
            HostStatus::Trusted
        );
        assert_eq!(
            session_host_status("", "", &session, "h", 22, &k2),
            HostStatus::Changed(fingerprint(&k1))
        );
        assert_eq!(
            session_host_status("", "", &session, "other", 22, &k1),
            HostStatus::Unknown
        );
        // A session entry never hides a changed key known to the vault or ~/.ssh/known_hosts (MITM warning).
        let vault_k2 = format!("h {K2}\n");
        assert_eq!(
            session_host_status(&vault_k2, "", &session, "h", 22, &k1),
            HostStatus::Changed(fingerprint(&k2))
        );
        assert_eq!(
            session_host_status("", &vault_k2, &session, "h", 22, &k1),
            HostStatus::Changed(fingerprint(&k2))
        );
        // Nor a revoked key.
        let revoked = format!("@revoked h {K1}\n");
        assert_eq!(
            session_host_status("", &revoked, &session, "h", 22, &k1),
            HostStatus::Changed(fingerprint(&k1))
        );
    }

    #[test]
    fn replace_keeps_other_hosts_on_shared_line() {
        let text = format!("a,h,b {K1}\n[h]:2222 {K1}\nh {K1}\n");
        let out = add_known_host(&text, "h", 22, &key(K2), true).unwrap();
        // Only h is removed from the shared line; the other port is kept; a single-host line is deleted.
        assert_eq!(stored_keys(&out, "a", 22).len(), 1);
        assert_eq!(stored_keys(&out, "b", 22).len(), 1);
        assert_eq!(stored_keys(&out, "h", 2222).len(), 1);
        let h = stored_keys(&out, "h", 22);
        assert_eq!(h.len(), 1);
        assert_eq!(h[0].key_data(), key(K2).key_data());
        assert!(out.starts_with(&format!("a,b {K1}\n")));
    }

    #[test]
    fn tilde_expansion() {
        let home = Path::new("/home/alice");
        assert_eq!(expand_tilde("~", Some(home)), PathBuf::from("/home/alice"));
        assert_eq!(
            expand_tilde("~/.ssh/id_ed25519", Some(home)),
            PathBuf::from("/home/alice/.ssh/id_ed25519")
        );
        assert_eq!(
            expand_tilde("~\\.ssh\\id", Some(home)),
            PathBuf::from("/home/alice/.ssh\\id")
        );
        assert_eq!(
            expand_tilde("/etc/key", Some(home)),
            PathBuf::from("/etc/key")
        );
        assert_eq!(
            expand_tilde("~bob/key", Some(home)),
            PathBuf::from("~bob/key")
        );
        assert_eq!(expand_tilde("~/.ssh/id", None), PathBuf::from("~/.ssh/id"));
    }

    #[test]
    fn pending_keys_bounded() {
        let st = SshState::default();
        let k1 = key(K1);
        for i in 0..(MAX_PENDING_KEYS + 10) {
            st.insert_pending((format!("h{i}"), 22, format!("fp{i}")), k1.clone());
        }
        let map = st.pending.lock().unwrap();
        assert_eq!(map.len(), MAX_PENDING_KEYS);
        assert!(!map.contains_key(&("h0".into(), 22, "fp0".into())));
        assert!(map.contains_key(&(
            format!("h{}", MAX_PENDING_KEYS + 9),
            22,
            format!("fp{}", MAX_PENDING_KEYS + 9),
        )));
    }

    #[test]
    fn proxy_command_parsing_and_expansion() {
        let (prog, args) = parse_proxy_command(
            "cloudflared access ssh --hostname %h --port %p --user %r --pct %%h",
            "app.example.com",
            2222,
            "alice",
        )
        .unwrap();
        assert_eq!(prog, "cloudflared");
        assert_eq!(
            args,
            [
                "access",
                "ssh",
                "--hostname",
                "app.example.com",
                "--port",
                "2222",
                "--user",
                "alice",
                "--pct",
                "%h",
            ]
        );

        // Single and double quotes, AWS SSM style, and Windows paths.
        let (prog, args) = parse_proxy_command(
            "aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters 'portNumber=%p'",
            "i-0123456789abcdef0",
            22,
            "ec2-user",
        )
        .unwrap();
        assert_eq!(prog, "aws");
        assert_eq!(
            args,
            [
                "ssm",
                "start-session",
                "--target",
                "i-0123456789abcdef0",
                "--document-name",
                "AWS-StartSSHSession",
                "--parameters",
                "portNumber=22",
            ]
        );

        let (prog, args) = parse_proxy_command(
            r#""C:\Program Files\cloudflared\cloudflared.exe" access ssh --hostname "%h""#,
            "app.example.com",
            22,
            "root",
        )
        .unwrap();
        assert_eq!(prog, r"C:\Program Files\cloudflared\cloudflared.exe");
        assert_eq!(args, ["access", "ssh", "--hostname", "app.example.com"]);

        let (prog, args) = parse_proxy_command(
            r"C:\Windows\System32\OpenSSH\ssh.exe -W %h:%p bastion",
            "db.internal",
            2200,
            "root",
        )
        .unwrap();
        assert_eq!(prog, r"C:\Windows\System32\OpenSSH\ssh.exe");
        assert_eq!(args, ["-W", "db.internal:2200", "bastion"]);

        // Escaped quotes/spaces outside and inside double quotes.
        let (prog, args) = parse_proxy_command(
            r#"/usr/local/my\ proxy --arg "a \"b\" \\c" %h"#,
            "host.local",
            22,
            "root",
        )
        .unwrap();
        assert_eq!(prog, "/usr/local/my proxy");
        assert_eq!(args, ["--arg", "a \"b\" \\c", "host.local"]);

        // Invalid commands, quotes, tokens, and characters.
        for bad in [
            "",
            "   ",
            "\"\"",
            "nc %h %p\nwhoami",
            "nc %h %p\rwhoami",
            "nc %h\0%p",
            "nc \"unclosed %h",
            "nc 'unclosed %h",
            "nc %z %h",
            "nc %h %",
        ] {
            assert!(
                parse_proxy_command(bad, "example.com", 22, "root").is_err(),
                "expected error for {bad:?}"
            );
        }
        assert!(parse_proxy_command(&"a".repeat(513), "example.com", 22, "root").is_err());

        // Expanded host/port/user validation.
        assert_eq!(
            parse_proxy_command("nc %h %p", "bad host", 22, "root").unwrap_err(),
            "err.ssh.invalidHost"
        );
        assert_eq!(
            parse_proxy_command("nc %h %p", "host\n", 22, "root").unwrap_err(),
            "err.ssh.invalidHost"
        );
        assert_eq!(
            parse_proxy_command("nc %h %p", "example.com", 0, "root").unwrap_err(),
            "err.common.port"
        );
        assert_eq!(
            parse_proxy_command("nc %r@%h %p", "example.com", 22, "bad user").unwrap_err(),
            "err.ssh.usernameRequired"
        );
        assert_eq!(
            parse_proxy_command("nc %r@%h %p", "example.com", 22, "bad\x07user").unwrap_err(),
            "err.ssh.usernameRequired"
        );
        // Option injection into the proxy program.
        assert_eq!(
            parse_proxy_command("nc %h %p", "-ecalc", 22, "root").unwrap_err(),
            "err.ssh.invalidHost"
        );
        assert_eq!(
            parse_proxy_command("ssh -l %r -W %h:%p bastion", "example.com", 22, "-oX=y")
                .unwrap_err(),
            "err.ssh.usernameRequired"
        );
    }

    #[tokio::test]
    async fn proxy_command_spawn_missing_binary_errors() {
        let err = spawn_proxy_command(
            "xaxa-nonexistent-proxy-binary-9f8e7d6c %h %p",
            "example.com",
            22,
            "root",
            Arc::default(),
        )
        .err()
        .unwrap();
        assert!(err.starts_with("err.ssh.connect|"), "got {err}");
        assert!(err.contains("xaxa-nonexistent-proxy-binary-9f8e7d6c"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn proxy_command_child_stream_roundtrip_and_stderr() {
        let mut proc =
            spawn_proxy_command("cat", "example.com", 22, "root", Arc::default()).unwrap();
        proc.stream.write_all(b"hello proxy").await.unwrap();
        proc.stream.flush().await.unwrap();
        let mut buf = [0u8; 11];
        proc.stream.read_exact(&mut buf).await.unwrap();
        assert_eq!(&buf, b"hello proxy");
        drop(proc.stream);
        let _ = tokio::time::timeout(Duration::from_secs(1), proc.stderr_task).await;

        let said = Arc::new(Mutex::new(Vec::new()));
        let proc = spawn_proxy_command(
            "sh -c 'echo proxy_stderr_marker >&2; exit 1'",
            "example.com",
            22,
            "root",
            said.clone(),
        )
        .unwrap();
        let _ = tokio::time::timeout(Duration::from_secs(1), proc.stderr_task).await;
        let stderr = String::from_utf8_lossy(&said.lock().unwrap()).into_owned();
        assert!(
            stderr.contains("proxy_stderr_marker"),
            "expected stderr snippet, got {stderr:?}"
        );
    }

    #[tokio::test]
    async fn embedded_key_decode_unencrypted_and_encrypted_in_memory() {
        use russh::keys::ssh_key::{LineEnding, PrivateKey, private::Ed25519Keypair};

        let kp = Ed25519Keypair::from_seed(&[42u8; 32]);
        let plain_key = PrivateKey::from(kp);
        let plain_pem = plain_key.to_openssh(LineEnding::LF).unwrap().to_string();
        let decoded_plain = russh::keys::decode_secret_key(&plain_pem, None).unwrap();
        assert_eq!(
            decoded_plain.public_key().to_bytes().unwrap(),
            plain_key.public_key().to_bytes().unwrap()
        );

        let mut rng: rand::rngs::StdRng = rand::SeedableRng::from_seed([43u8; 32]);
        let enc_key = plain_key.encrypt(&mut rng, "vault-passphrase").unwrap();
        let enc_pem = enc_key.to_openssh(LineEnding::LF).unwrap().to_string();

        let err = russh::keys::decode_secret_key(&enc_pem, None).unwrap_err();
        assert!(looks_encrypted(&enc_pem, &err));
        assert!(russh::keys::decode_secret_key(&enc_pem, Some("wrong-pass")).is_err());

        let decoded_enc =
            russh::keys::decode_secret_key(&enc_pem, Some("vault-passphrase")).unwrap();
        assert_eq!(
            decoded_enc.public_key().to_bytes().unwrap(),
            plain_key.public_key().to_bytes().unwrap()
        );

        // Embedded key without disk path or explicit cert_path produces no cert.
        assert!(matches!(load_cert(None, None, None).await, Ok(None)));
    }
}
