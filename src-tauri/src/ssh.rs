//! SSH bağlantıları: host anahtarı doğrulama (kasadaki known_hosts), kimlik doğrulama
//! (parola / anahtar / agent / keyboard-interactive, 2FA), çok seviyeli ProxyJump ve kabuk kanalları.
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::client::{self, AuthResult, DisconnectReason, KeyboardInteractiveAuthResponse, Msg};
use russh::keys::agent::AgentIdentity;
use russh::keys::agent::client::{AgentClient, AgentStream};
use russh::keys::{
    Certificate, HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate,
};
use russh::{ChannelMsg, ChannelReadHalf, ChannelWriteHalf, Disconnect, MethodKind, MethodSet};
use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};
use zeroize::{Zeroize, Zeroizing};

use crate::profiles::{self, AuthMethod, ProxyConfig, ProxyKind};
use crate::term::{self, TermHandle, Terminals};
use crate::types::CmdResult;
use crate::{external_edit, forward, secrets, sftp, stats, vault};

// Testlerde (e2e) zaman aşımı/keepalive/2FA bekleme senaryoları saniyeler içinde biter.
#[cfg(not(test))]
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
#[cfg(test)]
const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
#[cfg(not(test))]
const KEEPALIVE: Duration = Duration::from_secs(30);
#[cfg(test)]
const KEEPALIVE: Duration = Duration::from_secs(1);
/// Etkileşimli girişte (2FA) kullanıcı yanıtı için bekleme süresi; dolunca yarım oturum kapatılır.
#[cfg(not(test))]
const AUTH_TIMEOUT: Duration = Duration::from_secs(180);
#[cfg(test)]
const AUTH_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_KI_ROUNDS: usize = 10;
const MAX_PENDING_KEYS: usize = 64;

const HOP_JUMP: &str = "jump";
const HOP_TARGET: &str = "target";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectRequest {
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
    #[serde(default)]
    jump_secret: Option<String>,
    #[serde(default)]
    forward_agent: bool,
    #[serde(default)]
    keepalive_secs: Option<u16>,
    #[serde(default)]
    compression: bool,
    #[serde(default)]
    cert_path: Option<String>,
    #[serde(default)]
    proxy: Option<ProxyConfig>,
}

impl Drop for ConnectRequest {
    fn drop(&mut self) {
        self.secret.zeroize();
        self.jump_secret.zeroize();
    }
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum ConnectResult {
    #[serde(rename_all = "camelCase")]
    Connected {
        conn_id: String,
    },
    #[serde(rename_all = "camelCase")]
    HostKeyUnknown {
        host: String,
        port: u16,
        algorithm: String,
        fingerprint: String,
    },
    #[serde(rename_all = "camelCase")]
    HostKeyChanged {
        host: String,
        port: u16,
        algorithm: String,
        fingerprint: String,
        previous_fingerprint: String,
    },
    NeedSecret {
        kind: &'static str,
        hop: &'static str,
    },
    AuthFailed {
        message: String,
        hop: &'static str,
    },
    /// Sunucu keyboard-interactive ile soru soruyor (ör. OTP); yanıt `ssh_auth_respond` ile.
    #[serde(rename_all = "camelCase")]
    NeedInteractive {
        pending_id: String,
        hop: &'static str,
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

/// Bağlantı akışının cevabı bekleyen tarafı (ssh_connect ya da ssh_auth_respond çağrısı).
type Reply = oneshot::Sender<CmdResult<ConnectResult>>;
/// Yarım kalmış girişe kullanıcı yanıtlarını ve sonraki sonucun gideceği yeri iletir.
type AuthWaiter = oneshot::Sender<(Zeroizing<Vec<String>>, Reply)>;

pub(crate) type SshHandle = client::Handle<Client>;

/// Kayıtlı bağlantı: diğer modüller yalnızca hedef oturumu kullanır.
struct Conn {
    target: Arc<SshHandle>,
    /// En dıştan en içe atlama sunucuları (kapatılırken tersten kapatılır).
    jumps: Vec<Arc<SshHandle>>,
    forward_agent: bool,
}

impl Conn {
    /// Önce hedef, sonra atlama sunucuları içten dışa kapatılır.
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
    conns: Mutex<HashMap<String, Conn>>,
    /// Son bağlantı denemelerinde görülen, henüz güvenilmemiş anahtarlar: (host, port, parmak izi) → (sıra, anahtar).
    pending: Mutex<PendingMap>,
    pending_seq: AtomicU64,
    /// Kullanıcı yanıtı bekleyen etkileşimli girişler: bekleme kimliği → akışa giden kanal.
    auth_waiters: Mutex<HashMap<String, AuthWaiter>>,
}

impl SshState {
    pub(crate) fn handle(&self, conn_id: &str) -> CmdResult<Arc<SshHandle>> {
        self.conns
            .lock()
            .unwrap()
            .get(conn_id)
            .map(|c| c.target.clone())
            .ok_or_else(|| "err.ssh.notFound".to_string())
    }

    /// Uygulama çıkışında çağrılır (tokio dışında, ana iş parçacığı): sunuculara düzgün kapanış bildirilir;
    /// ağ takılırsa çıkış en çok 1 sn gecikir.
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
            let all = async {
                for c in conns {
                    c.disconnect().await;
                }
            };
            let _ = tokio::time::timeout(Duration::from_secs(1), all).await;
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

/// OpenSSH biçimi: 22 dışındaki portlar `[host]:port` (küçük harf).
fn host_pattern(host: &str, port: u16) -> String {
    let host = host.to_ascii_lowercase();
    if port == 22 {
        host
    } else {
        format!("[{host}]:{port}")
    }
}

/// OpenSSH `|1|base64_salt|base64_hash` hashlenmiş known_hosts girdisini eşler (HMAC-SHA1).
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
    let digest = hmac_sha1(&salt, pattern.as_bytes());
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

fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h = [
        0x6745_2301u32,
        0xEFCD_AB89,
        0x98BA_DCFE,
        0x1032_5476,
        0xC3D2_E1F0,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity(data.len() + 72);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.as_chunks::<64>().0 {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDCu32),
                _ => (b ^ c ^ d, 0xCA62_C1D6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }
    let mut out = [0u8; 20];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

fn hmac_sha1(key: &[u8], data: &[u8]) -> [u8; 20] {
    let mut k = [0u8; 64];
    if key.len() > 64 {
        k[..20].copy_from_slice(&sha1(key));
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= k[i];
        opad[i] ^= k[i];
    }
    let mut inner = Vec::with_capacity(64 + data.len());
    inner.extend_from_slice(&ipad);
    inner.extend_from_slice(data);
    let inner_hash = sha1(&inner);
    let mut outer = [0u8; 84];
    outer[..64].copy_from_slice(&opad);
    outer[64..].copy_from_slice(&inner_hash);
    sha1(&outer)
}

pub(crate) fn host_token_matches(token: &str, pattern: &str) -> bool {
    if token.starts_with('|') {
        matches_hashed_host(token, pattern)
    } else {
        token.eq_ignore_ascii_case(pattern)
    }
}

fn line_matches(line: &str, pattern: &str) -> bool {
    let hosts = line.split_whitespace().next().unwrap_or("");
    !hosts.starts_with('#')
        && !hosts.starts_with('@')
        && hosts.split(',').any(|h| host_token_matches(h, pattern))
}

/// Metindeki bu host:port için kayıtlı anahtarlar; okunamayan satırlar atlanır.
fn stored_keys(text: &str, host: &str, port: u16) -> Vec<PublicKey> {
    let pattern = host_pattern(host, port);
    text.lines()
        .filter(|l| line_matches(l, &pattern))
        .filter_map(|l| {
            let mut f = l.split_whitespace().skip(1);
            let (algo, b64) = (f.next()?, f.next()?);
            PublicKey::from_openssh(&format!("{algo} {b64}")).ok()
        })
        .collect()
}

/// Metindeki bu host:port için `@revoked` ile iptal edilmiş anahtarlar.
fn revoked_keys(text: &str, host: &str, port: u16) -> Vec<PublicKey> {
    let pattern = host_pattern(host, port);
    text.lines()
        .filter_map(|l| {
            let mut f = l.split_whitespace();
            if f.next()? != "@revoked" {
                return None;
            }
            let hosts = f.next()?;
            if !hosts.split(',').any(|h| host_token_matches(h, &pattern)) {
                return None;
            }
            let (algo, b64) = (f.next()?, f.next()?);
            PublicKey::from_openssh(&format!("{algo} {b64}")).ok()
        })
        .collect()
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

/// Bir bağlantı denemesinde kullanılan iki known_hosts metni.
#[derive(Clone)]
struct KnownHosts {
    vault: Arc<str>,
    /// Kullanıcının ~/.ssh/known_hosts dosyası (yalnızca okunur); yoksa boş.
    user: Arc<str>,
}

/// Dosya async okunur: tokio iş parçacığı disk için bloklanmaz.
async fn user_known_hosts(app: &AppHandle) -> Arc<str> {
    // Windows'ta dirs::home_dir() USERPROFILE/HOME yerine SHGetKnownFolderPath kullanır; e2e testi
    // kullanıcının gerçek ~/.ssh/known_hosts dosyasına dokunmasın diye testlerde XAXA_TEST_HOME desteklenir.
    #[cfg(test)]
    let home = std::env::var_os("XAXA_TEST_HOME")
        .map(PathBuf::from)
        .or_else(|| app.path().home_dir().ok());
    #[cfg(not(test))]
    let home = app.path().home_dir().ok();
    let Some(home) = home else {
        return "".into();
    };
    tokio::fs::read_to_string(home.join(".ssh").join("known_hosts"))
        .await
        .unwrap_or_default()
        .into()
}

/// `@revoked` iki dosyada da geçerlidir.
fn is_revoked(vault_text: &str, user_text: &str, host: &str, port: u16, key: &PublicKey) -> bool {
    [vault_text, user_text].iter().any(|t| {
        revoked_keys(t, host, port)
            .iter()
            .any(|k| k.key_data() == key.key_data())
    })
}

/// Kasadaki known_hosts metni; kasada bu host için kayıt yoksa kullanıcının ~/.ssh/known_hosts dosyası.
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

/// Anahtarı ekleyip yeni metni döndürür; replace=true ise bu host:port'un eski kayıtları silinir.
/// Çok hostlu satırlarda (`h1,h2 anahtar`) yalnızca eşleşen host çıkarılır; diğerlerinin kaydı korunur.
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
        if replace && line_matches(line, &pattern) {
            let Some((hosts, rest)) = line.trim_start().split_once(char::is_whitespace) else {
                continue;
            };
            let kept: Vec<&str> = hosts
                .split(',')
                .filter(|h| !host_token_matches(h, &pattern))
                .collect();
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

// ---------- istemci handler ----------

type RejectedKey = (PublicKey, Option<String>);

pub(crate) struct Client {
    app: AppHandle,
    /// Hedef bağlantının kimliği (atlama sunucusu oturumu da aynı kimliği kapatır).
    conn_id: String,
    host: String,
    port: u16,
    /// Bu bağlantı denemesi için bir kez okunan known_hosts metinleri.
    known_hosts: KnownHosts,
    is_jump: bool,
    forward_agent: bool,
    /// Uzak port yönlendirme (-R) için eşzamanlı bağlantı sınırı.
    remote_fwd_sem: Arc<tokio::sync::Semaphore>,
    /// Anahtar reddedilirse ssh_connect'e iletilir: (anahtar, değişmişse önceki parmak izi).
    rejected: Arc<Mutex<Option<RejectedKey>>>,
}

impl client::Handler for Client {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let key = key.public_key();
        let kh = &self.known_hosts;
        let previous = match host_status(&kh.vault, &kh.user, &self.host, self.port, &key) {
            HostStatus::Trusted => return Ok(true),
            HostStatus::Unknown => None,
            HostStatus::Changed(prev) => Some(prev),
        };
        *self.rejected.lock().unwrap() = Some((key, previous));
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
            let Some((dest_host, dest_port, mut cancel)) = target else {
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
                    Duration::from_secs(15),
                    tokio::net::TcpStream::connect((dest_host.as_str(), dest_port)),
                ) => conn,
            };
            match conn {
                Ok(Ok(mut sock)) => {
                    reply.accept().await;
                    let mut ch = channel.into_stream();
                    tokio::select! {
                        biased;
                        _ = cancel.wait_for(|closed| *closed) => {}
                        _ = tokio::io::copy_bidirectional(&mut sock, &mut ch) => {}
                    }
                }
                _ => {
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
        // Güvenlik: atlama sunucularında (jump) ve -A kapalıyken agent yönlendirme kesinlikle reddedilir.
        if self.is_jump || !self.forward_agent {
            reply
                .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        }
        // Kötü niyetli sunucu sınırsız agent kanalı açıp tanıtıcıları tüketemesin (-R ile ortak sınır).
        let Ok(permit) = self.remote_fwd_sem.clone().try_acquire_owned() else {
            reply
                .reject(russh::ChannelOpenFailure::ResourceShortage)
                .await;
            return Ok(());
        };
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
            let _ = tokio::io::copy_bidirectional(&mut agent, &mut ch).await;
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
            // Diğer aşama da kapatılır; kendi oturum döngümüzü beklememek için ayrı görevde.
            tokio::spawn(conn.disconnect());
        }
        result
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

/// Agent başka istemciye hizmet verirken boru meşgul (ERROR_PIPE_BUSY) dönebilir: kısa aralıklarla yeniden denenir
/// (toplam süre çağıranın zaman aşımıyla sınırlı).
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

/// Bağlantıyı kayıttan çıkarır, SFTP/yönlendirme/istatistik/harici düzenlemeleri bırakır ve `ssh-closed` yayar (yalnızca ilk çağrıda).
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
    external_edit::drop_conn(app, &app.state::<external_edit::EditState>(), conn_id);
    let _ = app.emit("ssh-closed", SshClosed { conn_id, reason });
    Some(conn)
}

// ---------- bağlantı ----------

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
    Agent,
}

/// Bağlantı denemesini durduran sonuç: komut hatası ya da kullanıcıya dönen ConnectResult.
enum Stop {
    Fail(String),
    Result(ConnectResult),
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

/// Kasa çağrıları Mutex alır; async yürütücüyü bloklamamak için ayrı iş parçacığında çalıştırılır.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> CmdResult<T> + Send + 'static,
) -> CmdResult<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

/// Hata "kayıtlı gizli bilgi yok" sayılır.
/// Güvenlik: kayıtlı gizli bilgi yalnızca profilin kayıtlı host/port/kullanıcı üçlüsüyle eşleşirse döner
/// (ele geçirilmiş bir frontend başka bir sunucuya kayıtlı parolayı gönderemesin).
async fn stored_secret(
    profile_id: &Option<String>,
    host: &str,
    port: u16,
    username: &str,
) -> Option<Zeroizing<String>> {
    let id = profile_id.clone()?;
    let host = host.to_lowercase();
    let username = username.to_string();
    blocking(move || {
        let p = profiles::get(&id)?;
        if p.host.to_lowercase() != host || p.port != port || p.username != username {
            return Ok(None);
        }
        secrets::get(&id)
    })
    .await
    .ok()
    .flatten()
}

fn looks_encrypted(text: &str, err: &russh::keys::Error) -> bool {
    matches!(err, russh::keys::Error::KeyIsEncrypted)
        || text.contains("ENCRYPTED")
        || (text.trim_start().starts_with("PuTTY-User-Key-File-")
            && !text.contains("Encryption: none"))
}

fn expand_tilde(path: &str, home: Option<&Path>) -> PathBuf {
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

/// Tek aşamanın (atlama sunucusu ya da hedef) bağlantı bilgileri.
struct Hop {
    host: String,
    port: u16,
    username: String,
    auth: AuthMethod,
    key_path: Option<String>,
    cert_path: Option<String>,
    proxy: Option<ProxyConfig>,
    profile_id: Option<String>,
    secret: Option<Zeroizing<String>>,
    /// HOP_JUMP | HOP_TARGET
    label: &'static str,
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = if chunk.len() > 1 {
            u32::from(chunk[1])
        } else {
            0
        };
        let b2 = if chunk.len() > 2 {
            u32::from(chunk[2])
        } else {
            0
        };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

async fn connect_tcp(
    host: &str,
    port: u16,
    proxy: Option<&ProxyConfig>,
) -> Result<TcpStream, String> {
    let fail = |e: std::io::Error| crate::err!("err.ssh.connect", error = e);
    let Some(proxy) = proxy else {
        let stream = TcpStream::connect((host, port)).await.map_err(fail)?;
        let _ = stream.set_nodelay(true);
        return Ok(stream);
    };
    if !valid_host(&proxy.host) || proxy.port == 0 {
        return Err("err.ssh.invalidHost".into());
    }
    let mut stream = TcpStream::connect((proxy.host.as_str(), proxy.port))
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
            let mut req = format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n");
            if let Some(user) = proxy.username.as_deref().filter(|u| !u.is_empty()) {
                if user.chars().any(char::is_control) {
                    return Err("err.ssh.connect".into());
                }
                let encoded = base64_encode(format!("{user}:").as_bytes());
                req.push_str(&format!("Proxy-Authorization: Basic {encoded}\r\n"));
            }
            req.push_str("\r\n");
            stream.write_all(req.as_bytes()).await.map_err(fail)?;
            stream.flush().await.map_err(fail)?;

            // HTTP başlıklarını \r\n\r\n dizisine kadar bayt bayt oku (SSH bayraklarını aşırı okumamak için).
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
            if let Some(u) = user {
                if u.len() > 255 {
                    return Err(crate::err!(
                        "err.ssh.connect",
                        error = "SOCKS5 username too long"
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
                    let mut auth_req = Vec::with_capacity(3 + u.len());
                    auth_req.push(0x01);
                    auth_req.push(u.len() as u8);
                    auth_req.extend_from_slice(u.as_bytes());
                    auth_req.push(0x00); // boş parola
                    stream.write_all(&auth_req).await.map_err(fail)?;
                    stream.flush().await.map_err(fail)?;

                    let mut auth_reply = [0u8; 2];
                    stream.read_exact(&mut auth_reply).await.map_err(fail)?;
                    if auth_reply[0] != 0x01 || auth_reply[1] != 0x00 {
                        return Err(crate::err!(
                            "err.ssh.connect",
                            error = "SOCKS5 authentication failed"
                        ));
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

async fn load_cert(
    cert_path: Option<&str>,
    key_path: &Path,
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

    // Açık sertifika yolu yoksa `<keyPath>-cert.pub` dosyasını otomatik kontrol et;
    // okunamazsa veya geçersizse sessizce düz anahtara düş.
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
        Ok(self)
    }

    /// Gizli bilgi ve anahtar ağ bağlantısından önce hazırlanır. İkinci değer: yalnızca
    /// istekte gelen ve gerçekten kullanılan gizli bilgi (başarılı girişten sonra kaydedilir).
    async fn creds(
        &mut self,
        home: Option<&Path>,
    ) -> Result<(Creds, Option<Zeroizing<String>>), Stop> {
        let secret = self.secret.take();
        let label = self.label;
        let need = move |kind| Stop::Result(ConnectResult::NeedSecret { kind, hop: label });
        match self.auth {
            AuthMethod::Password => match secret {
                Some(s) => Ok((Creds::Password(s.clone()), Some(s))),
                None => {
                    match stored_secret(&self.profile_id, &self.host, self.port, &self.username)
                        .await
                    {
                        Some(s) => Ok((Creds::Password(s), None)),
                        None => Err(need("password")),
                    }
                }
            },
            AuthMethod::Key => {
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
                let text = Zeroizing::new(
                    String::from_utf8(raw_bytes.to_vec())
                        .map_err(|e| crate::err!("err.ssh.keyFileRead", error = e))?,
                );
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
                            None => stored_secret(
                                &self.profile_id,
                                &self.host,
                                self.port,
                                &self.username,
                            )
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
                            return Err(Stop::Result(ConnectResult::AuthFailed {
                                message: "err.ssh.badPassphrase".into(),
                                hop: label,
                            }));
                        };
                        (Arc::new(k), from_req.then_some(pass))
                    }
                };
                let cert = load_cert(self.cert_path.as_deref(), &path, home).await?;
                Ok((Creds::Key(key, cert), to_save))
            }
            AuthMethod::Agent => Ok((Creds::Agent, None)),
        }
    }

    /// Bağlan (doğrudan TCP ya da `via` üzerinden direct-tcpip), host anahtarını doğrula, kimlik doğrula.
    #[allow(clippy::too_many_arguments)]
    async fn connect(
        &self,
        app: &AppHandle,
        conn_id: &str,
        known_hosts: &KnownHosts,
        creds: Creds,
        via: Option<&SshHandle>,
        forward_agent: bool,
        keepalive_secs: Option<u16>,
        compression: bool,
        asker: &mut Asker,
    ) -> Result<SshHandle, Stop> {
        let rejected = Arc::new(Mutex::new(None));
        let handler = Client {
            app: app.clone(),
            conn_id: conn_id.to_string(),
            host: self.host.clone(),
            port: self.port,
            known_hosts: known_hosts.clone(),
            is_jump: self.label == HOP_JUMP,
            forward_agent: self.label != HOP_JUMP && forward_agent,
            remote_fwd_sem: Arc::new(tokio::sync::Semaphore::new(128)),
            rejected: rejected.clone(),
        };
        let keepalive_interval = match keepalive_secs {
            Some(0) => None,
            Some(s) => Some(Duration::from_secs(u64::from(s))),
            None => Some(KEEPALIVE),
        };
        let mut preferred = russh::Preferred::default();
        // OpenSSH uyumlu HostKeyAlgorithms önceliği: known_hosts'ta kayıtlı algoritmaları öne al
        // (ECDSA kayıtlıyken sunucunun Ed25519 sunup sahte MITM uyarısı vermesini önler).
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
            let mut ordered: Vec<russh::keys::Algorithm> = Vec::new();
            for a in known_algos {
                if !ordered.contains(&a) {
                    ordered.push(a);
                }
            }
            for a in preferred.key.iter() {
                if !ordered.contains(a) {
                    ordered.push(a.clone());
                }
            }
            preferred.key = std::borrow::Cow::Owned(ordered);
        }
        if compression {
            preferred.compression = std::borrow::Cow::Borrowed(&[
                russh::compression::ZLIB_LEGACY,
                russh::compression::ZLIB,
                russh::compression::NONE,
            ]);
        }
        let config = Arc::new(client::Config {
            window_size: 16 * 1024 * 1024,
            keepalive_interval,
            keepalive_max: 3,
            nodelay: true,
            preferred,
            ..Default::default()
        });
        let connect = async {
            let fail = |e: russh::Error| crate::err!("err.ssh.connect", error = e);
            match via {
                None => {
                    let stream =
                        connect_tcp(self.host.as_str(), self.port, self.proxy.as_ref()).await?;
                    client::connect_stream(config, stream, handler)
                        .await
                        .map_err(fail)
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
                    client::connect_stream(config, ch.into_stream(), handler)
                        .await
                        .map_err(fail)
                }
            }
        };
        let mut handle = match tokio::time::timeout(CONNECT_TIMEOUT, connect).await {
            Err(_) => return Err("err.ssh.timeout".into()),
            Ok(Ok(h)) => h,
            Ok(Err(e)) => {
                let Some((key, previous)) = rejected.lock().unwrap().take() else {
                    return Err(e.into());
                };
                let (host, port) = (self.host.clone(), self.port);
                let (algorithm, fingerprint) =
                    (key.algorithm().as_str().to_string(), fingerprint(&key));
                app.state::<SshState>()
                    .insert_pending((host.clone(), port, fingerprint.clone()), key);
                return Err(Stop::Result(match previous {
                    None => ConnectResult::HostKeyUnknown {
                        host,
                        port,
                        algorithm,
                        fingerprint,
                    },
                    Some(previous_fingerprint) => ConnectResult::HostKeyChanged {
                        host,
                        port,
                        algorithm,
                        fingerprint,
                        previous_fingerprint,
                    },
                }));
            }
        };

        let outcome = authenticate(&mut handle, &self.username, creds, asker, self.label).await;
        if !matches!(outcome, Ok(None)) {
            let _ = handle.disconnect(Disconnect::ByApplication, "", "en").await;
            return Err(Stop::Result(ConnectResult::AuthFailed {
                message: outcome?.unwrap_or_default(),
                hop: self.label,
            }));
        }
        Ok(handle)
    }
}

/// Kaydetme hatası bağlantıyı bozmaz; gizli bilgi loglanmaz.
async fn save_secret(profile_id: Option<String>, secret: Option<Zeroizing<String>>) {
    let (Some(id), Some(s)) = (profile_id, secret) else {
        return;
    };
    if let Err(e) = blocking(move || secrets::set(&id, &s)).await {
        eprintln!("Gizli bilgi kasaya kaydedilemedi: {e}");
    }
}

fn on_jump(s: Stop) -> Stop {
    match s {
        Stop::Fail(e) => Stop::Fail(crate::err!("err.ssh.jump", error = e)),
        r => r,
    }
}

/// Etkileşimli giriş sorularını bekleyen komuta iletir ve kullanıcının yanıtını bekler.
struct Asker {
    app: AppHandle,
    /// Akışın bir sonraki sonucunu bekleyen çağrı; iptal/zaman aşımında None.
    reply: Option<Reply>,
}

impl Asker {
    /// İptal ya da zaman aşımında Err: yarım oturumu çağıran taraf kapatır.
    async fn ask(
        &mut self,
        hop: &'static str,
        name: String,
        instructions: String,
        prompts: Vec<InteractivePrompt>,
    ) -> Result<Zeroizing<Vec<String>>, Stop> {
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
            name,
            instructions,
            prompts,
        }));
        // Çağıran zaten gitti: yanıt hiç gelmeyecek, yarım oturum AUTH_TIMEOUT beklemeden kapatılır.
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
                Ok(conn_id) => Ok(ConnectResult::Connected { conn_id }),
                Err(Stop::Result(r)) => Ok(r),
                Err(Stop::Fail(e)) => Err(e),
            });
        }
    }
}

#[tauri::command]
pub async fn ssh_connect(app: AppHandle, req: ConnectRequest) -> CmdResult<ConnectResult> {
    let (reply, rx) = oneshot::channel();
    // Etkileşimli giriş birden çok komut çağrısına yayıldığı için akış ayrı görevde sürer;
    // her ara sonuç (needInteractive) o an bekleyen çağrıya döner.
    tokio::spawn(async move {
        let mut asker = Asker {
            app: app.clone(),
            reply: Some(reply),
        };
        let result = connect(&app, req, &mut asker).await;
        asker.finish(result);
    });
    rx.await.map_err(|_| "err.ssh.aborted".to_string())?
}

async fn connect(
    app: &AppHandle,
    mut req: ConnectRequest,
    asker: &mut Asker,
) -> Result<String, Stop> {
    // Kasa kilitliyse "err.vault.locked" hatası döner; metin bu deneme boyunca bir kez okunur.
    let known_hosts = KnownHosts {
        vault: blocking(vault::known_hosts_get).await?.into(),
        user: user_known_hosts(app).await,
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
        profile_id: req.profile_id.take(),
        secret: req.secret.take().map(Zeroizing::new),
        label: HOP_TARGET,
    }
    .validated()?;
    let forward_agent = req.forward_agent;
    let keepalive_secs = req.keepalive_secs;
    let compression = req.compression;
    // Çoklu atlama (Multi-Hop ProxyJump) zincirini çöz: en içten dışa oku, sonra en dıştan içe ters çevir.
    let mut jumps: Vec<Hop> = Vec::new();
    let mut next_jump_id = req.jump_profile_id.take();
    let mut jump_secret = req.jump_secret.take().map(Zeroizing::new);
    let mut visited_jumps = std::collections::HashSet::new();
    if let Some(ref tid) = target.profile_id {
        visited_jumps.insert(tid.clone());
    }
    while let Some(id) = next_jump_id {
        if !visited_jumps.insert(id.clone()) || jumps.len() >= profiles::MAX_JUMP_HOPS {
            return Err("err.ssh.jumpChained".into());
        }
        let get_id = id.clone();
        let p = blocking(move || profiles::get(&get_id))
            .await
            .map_err(Stop::Fail)
            .map_err(on_jump)?;
        next_jump_id = p.jump_profile_id;
        let hop = Hop {
            host: p.host,
            port: p.port,
            username: p.username,
            auth: p.auth,
            key_path: p.key_path,
            cert_path: p.cert_path,
            proxy: p.proxy,
            profile_id: Some(id),
            secret: None,
            label: HOP_JUMP,
        };
        jumps.push(hop.validated().map_err(Stop::Fail).map_err(on_jump)?);
    }
    jumps.reverse(); // en dış atlama sunucusu ilk sırada

    // Tüm aşamaların gizli bilgileri ağa çıkmadan hazırlanır (en dıştan içe, sonra hedef).
    // jump_secret, gizli bilgiye gerçekten ihtiyaç duyan ilk atlama sunucusuna verilir.
    let mut jump_creds = Vec::with_capacity(jumps.len());
    for j in &mut jumps {
        let c = match j.creds(home.as_deref()).await {
            Ok((c, _)) => c,
            Err(Stop::Result(ConnectResult::NeedSecret { .. })) if jump_secret.is_some() => {
                j.secret = jump_secret.take();
                j.creds(home.as_deref()).await.map_err(on_jump)?.0
            }
            Err(e) => return Err(on_jump(e)),
        };
        jump_creds.push(c);
    }
    let (creds, to_save) = target.creds(home.as_deref()).await?;

    let conn_id = uuid::Uuid::new_v4().to_string();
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
                keepalive_secs,
                compression,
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
            keepalive_secs,
            compression,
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

    if save_target_secret {
        save_secret(target.profile_id, to_save).await;
    }

    let (target_check, jumps_check) = (handle.clone(), jump_handles.clone());
    app.state::<SshState>().conns.lock().unwrap().insert(
        conn_id.clone(),
        Conn {
            target: handle,
            jumps: jump_handles,
            forward_agent,
        },
    );
    // Kayıttan önce veya kayıt sırasında kopmuşsa disconnected geri çağrısı kaydı bulamamış olabilir.
    if target_check.is_closed() || jumps_check.iter().any(|j| j.is_closed()) {
        if let Some(conn) = close_conn(app, &conn_id, Some("err.ssh.lost".into())) {
            conn.disconnect().await;
        }
        return Err("err.ssh.lostAfterAuth".into());
    }
    Ok(conn_id)
}

async fn rsa_hash(h: &SshHandle, key: &PublicKey) -> Option<HashAlg> {
    if !key.algorithm().is_rsa() {
        return None;
    }
    h.best_supported_rsa_hash().await.ok().flatten().flatten()
}

/// Ok(None) = başarılı, Ok(Some(mesaj)) = sunucu reddetti. Parola reddedilirse ya da sunucu ek yöntem
/// isterse (ör. `AuthenticationMethods publickey,keyboard-interactive`) keyboard-interactive bir kez denenir.
async fn authenticate(
    h: &mut SshHandle,
    user: &str,
    creds: Creds,
    asker: &mut Asker,
    hop: &'static str,
) -> Result<Option<String>, Stop> {
    let err = |e: russh::Error| Stop::Fail(crate::err!("err.ssh.authError", error = e));
    let (password, mut result, rejected) = match creds {
        Creds::Password(pass) => {
            let r = h
                .authenticate_password(user, pass.as_str())
                .await
                .map_err(err)?;
            (Some(pass), r, "err.ssh.badPassword")
        }
        Creds::Key(key, cert) => {
            let r = if let Some(LoadedCert {
                cert,
                auto_detected,
            }) = cert
            {
                let cert_res = h
                    .authenticate_openssh_cert(user, key.clone(), *cert)
                    .await
                    .map_err(err)?;
                if auto_detected
                    && matches!(
                        cert_res,
                        AuthResult::Failure {
                            partial_success: false,
                            ..
                        }
                    )
                {
                    let hash = rsa_hash(h, key.public_key()).await;
                    let key = PrivateKeyWithHashAlg::new(key, hash);
                    h.authenticate_publickey(user, key).await.map_err(err)?
                } else {
                    cert_res
                }
            } else {
                let hash = rsa_hash(h, key.public_key()).await;
                let key = PrivateKeyWithHashAlg::new(key, hash);
                h.authenticate_publickey(user, key).await.map_err(err)?
            };
            (None, r, "err.ssh.keyRejected")
        }
        Creds::Agent => {
            let mut agent = match connect_agent().await {
                Ok(a) => a,
                Err(e) => return Ok(Some(crate::err!("err.ssh.agentConnect", error = e))),
            };
            if let Some(binding) = h.agent_session_binding() {
                // Desteklemeyen agent'lar için hata önemsizdir.
                let _ = agent.bind_session(binding, false).await;
            }
            let ids = agent
                .request_identities()
                .await
                .map_err(|e| crate::err!("err.ssh.agentError", error = e))?;
            let mut r = AuthResult::Failure {
                remaining_methods: MethodSet::empty(),
                partial_success: false,
            };
            // shortcut: agent'taki sertifikalar atlanır; gerekirse authenticate_certificate_with eklenir.
            for id in ids {
                let AgentIdentity::PublicKey { key, .. } = id else {
                    continue;
                };
                let hash = rsa_hash(h, &key).await;
                match h
                    .authenticate_publickey_with(user, key, hash, &mut agent)
                    .await
                {
                    Ok(next) => {
                        r = next;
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
                    // Bağlantı koptuysa "agent reddetti" yerine gerçek hata gösterilir.
                    Err(e) if h.is_closed() => {
                        return Err(Stop::Fail(crate::err!("err.ssh.authError", error = e)));
                    }
                    // Tek anahtarın imzalama hatası (ör. onay reddedildi) sonraki anahtarı engellemez.
                    Err(_) => {}
                }
            }
            (None, r, "err.ssh.agentRejected")
        }
    };
    let mut tried_ki = false;
    let mut asked = false;
    loop {
        let AuthResult::Failure {
            remaining_methods,
            partial_success,
        } = result
        else {
            return Ok(None);
        };
        // Sunucu parola yöntemini hâlâ sunuyorsa parola gerçekten yanlıştır: aynı parolayı
        // keyboard-interactive ile yeniden göndermek başarısız deneme sayısını ikiye katlar (fail2ban/faillock).
        if !tried_ki
            && (partial_success
                || (password.is_some() && !remaining_methods.contains(&MethodKind::Password)))
            && remaining_methods.contains(&MethodKind::KeyboardInteractive)
        {
            tried_ki = true;
            let pass = password.as_ref().map(|p| p.as_str());
            (result, asked) = keyboard_interactive(h, user, pass, asker, hop).await?;
            continue;
        }
        return Ok(Some(if asked {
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
            rejected.into()
        }));
    }
}

fn looks_like_password(prompt: &str) -> bool {
    let p = prompt.to_lowercase();
    ["password", "parola", "passphrase"]
        .iter()
        .any(|w| p.contains(w))
}

/// İlk dolu turda tek gizli parola istemi varsa parolayla yanıtlanır; diğer her soru (ör. OTP) kullanıcıya
/// sorulur. İkinci değer: kullanıcıya soru soruldu mu.
async fn keyboard_interactive(
    h: &mut SshHandle,
    user: &str,
    pass: Option<&str>,
    asker: &mut Asker,
    hop: &'static str,
) -> Result<(AuthResult, bool), Stop> {
    let err = |e: russh::Error| Stop::Fail(crate::err!("err.ssh.authError", error = e));
    let mut resp = h
        .authenticate_keyboard_interactive_start(user, None)
        .await
        .map_err(err)?;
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
        let mut answers = match (pass, prompts.as_slice()) {
            (_, []) => Zeroizing::new(Vec::new()),
            (Some(pass), [p]) if first && !p.echo && looks_like_password(&p.prompt) => {
                Zeroizing::new(vec![pass.to_string()])
            }
            _ => {
                asked = true;
                let prompts = prompts
                    .into_iter()
                    .map(|p| InteractivePrompt {
                        text: p.prompt,
                        echo: p.echo,
                    })
                    .collect();
                asker.ask(hop, name, instructions, prompts).await?
            }
        };
        first &= answers.is_empty();
        resp = h
            .authenticate_keyboard_interactive_respond(std::mem::take(&mut *answers))
            .await
            .map_err(err)?;
    }
    Ok((
        AuthResult::Failure {
            remaining_methods: MethodSet::empty(),
            partial_success: false,
        },
        asked,
    ))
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
pub async fn ssh_default_keys(app: AppHandle) -> CmdResult<Vec<String>> {
    let Ok(home) = app.path().home_dir() else {
        return Ok(Vec::new());
    };
    blocking(move || {
        let ssh_dir = home.join(".ssh");
        // FIDO2 (_sk) anahtarları dosyadan imzalanamaz; önerilmez (agent ile kullanılabilir).
        let candidates = ["id_ed25519", "id_ecdsa", "id_rsa"];
        let mut found = Vec::new();
        for name in candidates {
            let p = ssh_dir.join(name);
            if p.is_file() {
                found.push(p.display().to_string());
            }
        }
        Ok(found)
    })
    .await
}

#[tauri::command]
pub async fn ssh_trust_host_key(
    app: AppHandle,
    state: State<'_, SshState>,
    host: String,
    port: u16,
    fingerprint: String,
    replace: bool,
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
    let user = user_known_hosts(&app).await;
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

/// 2FA / keyboard-interactive: bekleyen girişe kullanıcının yanıtlarını iletir; sonraki sonucu döndürür.
/// Yanıtlar loglanmaz ve bırakılırken sıfırlanır.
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

/// Bekleyen etkileşimli girişi iptal eder; yarım oturum akış tarafından kapatılır.
#[tauri::command]
pub fn ssh_auth_cancel(state: State<'_, SshState>, pending_id: String) -> CmdResult<()> {
    state.auth_waiters.lock().unwrap().remove(&pending_id);
    Ok(())
}

#[tauri::command]
pub async fn ssh_disconnect(app: AppHandle, conn_id: String) -> CmdResult<()> {
    if let Some(conn) = close_conn(&app, &conn_id, None) {
        conn.disconnect().await;
    }
    Ok(())
}

// ---------- kabuk ----------

/// Yazma/boyutlandırma kanalın yazma yarısını tutan göreve iletilir.
/// Veri kuyruğu sınırlıdır; boyutlandırma ve kapatma verinin arkasında beklemez.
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
                let dims = if res.is_ok() { *resize_rx.borrow_and_update() } else { None };
                if let Some((c, r)) = dims {
                    let _ = w.window_change(c.into(), r.into(), 0, 0).await;
                }
            }
            maybe = data_rx.recv() => {
                let Some(d) = maybe else { break };
                // Uzak taraf okumazsa (pencere dolu) yazma takılır; kapatma yine de beklemez.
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

async fn shell_reader(
    app: AppHandle,
    id: String,
    mut r: ChannelReadHalf,
    mut early: VecDeque<ChannelMsg>,
    on_data: Channel,
    close_tx: tokio::sync::watch::Sender<bool>,
) {
    const FLUSH_INTERVAL: Duration = Duration::from_millis(8);
    const FLUSH_MAX_BYTES: usize = 64 * 1024;

    let mut code = None;
    let mut buf = Vec::with_capacity(FLUSH_MAX_BYTES);
    let mut flush_timer: Option<std::pin::Pin<Box<tokio::time::Sleep>>> = None;

    let flush = |buf: &mut Vec<u8>| -> bool {
        if buf.is_empty() {
            return true;
        }
        crate::session_log::tee(&id, buf);
        let chunk = std::mem::replace(buf, Vec::with_capacity(FLUSH_MAX_BYTES));
        on_data.send(InvokeResponseBody::Raw(chunk)).is_ok()
    };

    loop {
        tokio::select! {
            biased;
            msg = async {
                match early.pop_front() {
                    Some(msg) => Some(msg),
                    None => r.wait().await,
                }
            } => match msg {
                Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
                    buf.extend_from_slice(&data);
                    if buf.len() >= FLUSH_MAX_BYTES {
                        flush_timer = None;
                        if !flush(&mut buf) {
                            let _ = close_tx.send(true);
                            break;
                        }
                    } else if flush_timer.is_none() {
                        flush_timer = Some(Box::pin(tokio::time::sleep(FLUSH_INTERVAL)));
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
                if !flush(&mut buf) {
                    let _ = close_tx.send(true);
                    break;
                }
            }
        }
    }
    let _ = flush(&mut buf);
    term::finished(&app, &id, code);
}

/// Russh isteği sıraya alır. Sunucunun kararı ayrı bir kanal iletisiyle gelir.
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
                if out.len() >= 128 {
                    return Err(russh::Error::Pending);
                }
                out.push_back(msg);
            }
            _ => {}
        }
    }
    Err(russh::Error::HUP)
}

#[tauri::command]
pub async fn ssh_open_shell(
    app: AppHandle,
    state: State<'_, SshState>,
    terms: State<'_, Terminals>,
    conn_id: String,
    cols: u16,
    rows: u16,
    on_data: Channel,
) -> CmdResult<String> {
    let (handle, forward_agent) = {
        let map = state.conns.lock().unwrap();
        let c = map
            .get(&conn_id)
            .ok_or_else(|| "err.ssh.notFound".to_string())?;
        (c.target.clone(), c.forward_agent)
    };
    // Sunucu yanıt vermezse (keepalive kapalıyken sonsuza dek) komut asılı kalmasın.
    let deadline = tokio::time::Instant::now() + CONNECT_TIMEOUT;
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
        wait_channel_reply(&mut channel, Some(&mut early))
            .await
            .map_err(|e| crate::err!("err.ssh.pty", error = e))?;
        if forward_agent {
            // İsteğe bağlı agent yönlendirmesi kabuk açılışını bekletmez.
            let _ = channel.agent_forward(false).await;
        }
        channel
            .request_shell(true)
            .await
            .map_err(|e| crate::err!("err.term.shell", error = e))?;
        wait_channel_reply(&mut channel, Some(&mut early))
            .await
            .map_err(|e| crate::err!("err.term.shell", error = e))
    };
    let result = tokio::time::timeout_at(deadline, setup)
        .await
        .unwrap_or_else(|_| Err("err.ssh.timeout".into()));
    if let Err(e) = result {
        drop(channel.into_stream()); // Russh, akış bırakılınca kanal kapatma isteğini gönderir.
        return Err(e);
    }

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
    tokio::spawn(shell_reader(
        app,
        id.clone(),
        read,
        early,
        on_data,
        close_for_reader,
    ));
    Ok(id)
}

/// sftp.rs bunu kullanır: bağlantı üzerinde yeni bir oturum kanalı açıp "sftp" alt sistemini ister.
pub async fn open_sftp_channel(state: &SshState, conn_id: &str) -> CmdResult<russh::Channel<Msg>> {
    let handle = state.handle(conn_id)?;
    let deadline = tokio::time::Instant::now() + CONNECT_TIMEOUT;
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

/// Gerçek SSH sunucusuna karşı uçtan uca testler (bkz. src-tauri/tests/e2e). macOS'ta Tauri olay döngüsü
/// yalnızca ana iş parçacığında kurulabildiği için derlenmez (bkz. tests/e2e/mod.rs).
#[cfg(all(test, not(target_os = "macos")))]
#[path = "../tests/e2e/mod.rs"]
mod e2e;

#[cfg(test)]
mod tests {
    use super::*;

    const K1: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJdD7y3aLq454yWBdwLWbieU1ebz9/cu7/QEXn9OIeZJ";
    const K2: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILIG2T/B0l0gaqj3puu510tu9N1OkQ4znY3LYuEm5zCF";

    fn key(s: &str) -> PublicKey {
        PublicKey::from_openssh(s).unwrap()
    }

    #[test]
    fn connect_result_json() {
        let v = serde_json::to_value(ConnectResult::HostKeyChanged {
            host: "h".into(),
            port: 22,
            algorithm: "ssh-ed25519".into(),
            fingerprint: "SHA256:a".into(),
            previous_fingerprint: "SHA256:b".into(),
        })
        .unwrap();
        assert_eq!(v["status"], "hostKeyChanged");
        assert_eq!(v["previousFingerprint"], "SHA256:b");
        let v = serde_json::to_value(ConnectResult::Connected {
            conn_id: "c".into(),
        })
        .unwrap();
        assert_eq!(v, serde_json::json!({"status": "connected", "connId": "c"}));
        let v = serde_json::to_value(ConnectResult::NeedSecret {
            kind: "password",
            hop: HOP_JUMP,
        })
        .unwrap();
        assert_eq!(
            v,
            serde_json::json!({"status": "needSecret", "kind": "password", "hop": "jump"})
        );
        let v = serde_json::to_value(ConnectResult::AuthFailed {
            message: "m".into(),
            hop: HOP_TARGET,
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
        assert!(r.jump_profile_id.is_none() && r.jump_secret.is_none());

        let mut with_jump = base.clone();
        with_jump["jumpProfileId"] = "j".into();
        with_jump["jumpSecret"] = "s".into();
        let r: ConnectRequest = serde_json::from_value(with_jump).unwrap();
        assert_eq!(r.jump_profile_id.as_deref(), Some("j"));
        assert_eq!(r.jump_secret.as_deref(), Some("s"));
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

            // Yanıt + hemen ardından gelen SSH banner tek seferde gönderilir; aşırı okuma olmamalı.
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
        let mut stream = connect_tcp("target.example", 22, Some(&proxy))
            .await
            .unwrap();
        let mut banner = [0u8; 14];
        stream.read_exact(&mut banner).await.unwrap();
        assert_eq!(&banner, b"SSH-2.0-test\r\n");
        server.await.unwrap();

        // 407 reddedilmeli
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
            connect_tcp("target.example", 22, Some(&proxy))
                .await
                .is_err()
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn connect_tcp_socks5_proxy() {
        // 1) Kullanıcı adlı (RFC 1929) + alan adı (ATYP=0x03)
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut greet = [0u8; 4];
            sock.read_exact(&mut greet).await.unwrap();
            assert_eq!(greet, [0x05, 0x02, 0x00, 0x02]);
            // RFC 1929 seç
            sock.write_all(&[0x05, 0x02]).await.unwrap();

            let mut auth_head = [0u8; 2];
            sock.read_exact(&mut auth_head).await.unwrap();
            assert_eq!(auth_head, [0x01, 3]);
            let mut rest = [0u8; 4]; // "bob" + plen=0
            sock.read_exact(&mut rest).await.unwrap();
            assert_eq!(&rest, b"bob\x00");
            sock.write_all(&[0x01, 0x00]).await.unwrap();

            // CONNECT isteği
            let mut req_head = [0u8; 5];
            sock.read_exact(&mut req_head).await.unwrap();
            assert_eq!(req_head[0..4], [0x05, 0x01, 0x00, 0x03]);
            let domain_len = usize::from(req_head[4]);
            let mut domain_port = vec![0u8; domain_len + 2];
            sock.read_exact(&mut domain_port).await.unwrap();
            assert_eq!(&domain_port[..domain_len], b"ssh.example");
            assert_eq!(&domain_port[domain_len..], &2222u16.to_be_bytes());

            // Başarılı yanıt + hemen ardından gelen tünel verisi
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
        let mut stream = connect_tcp("ssh.example", 2222, Some(&proxy))
            .await
            .unwrap();
        let mut buf = [0u8; 2];
        stream.read_exact(&mut buf).await.unwrap();
        assert_eq!(&buf, b"OK");
        server.await.unwrap();

        // 2) Kimlik doğrulamasız + hata yanıtı (0x05 Connection refused)
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut greet = [0u8; 3];
            sock.read_exact(&mut greet).await.unwrap();
            assert_eq!(greet, [0x05, 0x01, 0x00]);
            sock.write_all(&[0x05, 0x00]).await.unwrap();

            // IPv4 CONNECT isteği (4 başlık + 4 IP + 2 port)
            let mut req = [0u8; 10];
            sock.read_exact(&mut req).await.unwrap();
            assert_eq!(req[0..4], [0x05, 0x01, 0x00, 0x01]);
            assert_eq!(&req[4..8], &[10, 0, 0, 1]);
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
        assert!(connect_tcp("192.0.2.1", 22, Some(&proxy)).await.is_err());
        server.await.unwrap();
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
            "# yorum\n[h]:2222 {K1}\nh,other {K2} comment\n@revoked h {K1}\nbozuk satır\n[h]:2222 ssh-ed25519 bozuk\n"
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

        // Farklı algoritma (Ed25519 kayıtlıyken ECDSA gelmesi) Unknown'a düşmemeli, Changed olmalı.
        const K_ECDSA: &str = "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT/y6v0mKV0U2w0WZ2YB/++Tpockg=";
        let other_algo = key(K_ECDSA);
        assert_eq!(
            classify(&stored, &other_algo),
            HostStatus::Changed(fingerprint(&key(K1)))
        );

        // Büyük/küçük harf duyarsız eşleşme
        let upper = format!("Example.COM {K1}\n@revoked [EX.COM]:2222 {K2}\n");
        assert_eq!(stored_keys(&upper, "example.com", 22).len(), 1);
        assert_eq!(revoked_keys(&upper, "ex.com", 2222).len(), 1);
    }

    #[test]
    fn add_and_replace() {
        let text = add_known_host("", "h", 2222, &key(K1), false).unwrap();
        let text = add_known_host(&text, "other", 22, &key(K2), false).unwrap();
        assert_eq!(text, format!("[h]:2222 {K1}\nother {K2}\n"));

        // replace=false: eski kayıt kalır, yenisi eklenir.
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
        // @revoked satırı kasa veya ~/.ssh/known_hosts'ta kayıtlı olsa bile anahtarı reddeder.
        let vault_revoked = format!("h {K1}\n@revoked h {K1}\n");
        assert_eq!(
            host_status(&vault_revoked, &user_k1, "h", 22, &k1),
            HostStatus::Changed(fingerprint(&k1))
        );
        // Kullanıcı dosyasındaki @revoked, kasada güvenilir kayıt olsa da geçerlidir.
        let user_revoked = format!("@revoked x,h {K1}\n");
        assert_eq!(
            host_status(&user_k1, &user_revoked, "h", 22, &k1),
            HostStatus::Changed(fingerprint(&k1))
        );
        assert!(is_revoked("", &user_revoked, "h", 22, &k1));
        assert!(!is_revoked("", &user_revoked, "h", 22, &k2));

        // Kasada host için kayıt varsa ~/.ssh/known_hosts'a düşülmez (eski anahtar güvenilmez).
        let vault_replaced = format!("h {K2}\n");
        assert_eq!(
            host_status(&vault_replaced, &user_k1, "h", 22, &k1),
            HostStatus::Changed(fingerprint(&k2))
        );
        assert_eq!(
            host_status(&vault_replaced, &user_k1, "h", 22, &k2),
            HostStatus::Trusted
        );

        // Kasada bu host için kayıt yoksa ~/.ssh/known_hosts kullanılır (büyük/küçük harf ve hash dahil).
        assert_eq!(host_status("", &user_k1, "h", 22, &k1), HostStatus::Trusted);
        assert_eq!(
            host_status("", &format!("# yorum\nH {K1}\n"), "h", 22, &k1),
            HostStatus::Trusted
        );
        assert_eq!(
            host_status("", &user_k1, "h", 22, &k2),
            HostStatus::Changed(fingerprint(&k1))
        );
        assert_eq!(host_status("", "", "h", 22, &k1), HostStatus::Unknown);
    }

    #[test]
    fn replace_keeps_other_hosts_on_shared_line() {
        let text = format!("a,h,b {K1}\n[h]:2222 {K1}\nh {K1}\n");
        let out = add_known_host(&text, "h", 22, &key(K2), true).unwrap();
        // Paylaşılan satırdan yalnızca h çıkar; başka port korunur; tek hostlu satır silinir.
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
}
