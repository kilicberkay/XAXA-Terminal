//! SSH bağlantıları: host anahtarı doğrulama (kasadaki known_hosts), kimlik doğrulama
//! (parola / anahtar / agent), tek seviyeli ProxyJump ve kabuk kanalları.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::client::{self, AuthResult, DisconnectReason, KeyboardInteractiveAuthResponse, Msg};
use russh::keys::agent::AgentIdentity;
use russh::keys::agent::client::{AgentClient, AgentStream};
use russh::keys::{HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate};
use russh::{ChannelMsg, ChannelReadHalf, ChannelWriteHalf, Disconnect, MethodKind};
use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::mpsc;
use zeroize::Zeroizing;

use crate::profiles::{self, AuthMethod};
use crate::term::{self, TermHandle, Terminals};
use crate::types::CmdResult;
use crate::{external_edit, forward, secrets, sftp, stats, vault};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const KEEPALIVE: Duration = Duration::from_secs(30);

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
}

pub(crate) type SshHandle = client::Handle<Client>;

/// Kayıtlı bağlantı: diğer modüller yalnızca hedef oturumu kullanır.
struct Conn {
    target: Arc<SshHandle>,
    jump: Option<Arc<SshHandle>>,
}

impl Conn {
    /// Önce hedef, sonra atlama sunucusu kapatılır.
    async fn disconnect(self) {
        let _ = self.target.disconnect(Disconnect::ByApplication, "", "en").await;
        if let Some(j) = self.jump {
            let _ = j.disconnect(Disconnect::ByApplication, "", "en").await;
        }
    }
}

#[derive(Default)]
pub struct SshState {
    conns: Mutex<HashMap<String, Conn>>,
    /// Son bağlantı denemelerinde görülen, henüz güvenilmemiş anahtarlar: (host, port, parmak izi).
    pending: Mutex<HashMap<(String, u16, String), PublicKey>>,
    /// Kasadaki known_hosts için oku-değiştir-yaz kilidi.
    known_hosts_lock: Mutex<()>,
}

impl SshState {
    pub(crate) fn handle(&self, conn_id: &str) -> CmdResult<Arc<SshHandle>> {
        self.conns
            .lock()
            .unwrap()
            .get(conn_id)
            .map(|c| c.target.clone())
            .ok_or_else(|| "SSH bağlantısı bulunamadı".to_string())
    }
}

// ---------- known_hosts ----------

/// OpenSSH biçimi: 22 dışındaki portlar `[host]:port`.
fn host_pattern(host: &str, port: u16) -> String {
    if port == 22 {
        host.to_string()
    } else {
        format!("[{host}]:{port}")
    }
}

fn line_matches(line: &str, pattern: &str) -> bool {
    let hosts = line.split_whitespace().next().unwrap_or("");
    !hosts.starts_with('#') && !hosts.starts_with('@') && hosts.split(',').any(|h| h == pattern)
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

#[derive(Debug, PartialEq)]
enum HostStatus {
    Trusted,
    Unknown,
    Changed(String),
}

fn classify(stored: &[PublicKey], key: &PublicKey) -> HostStatus {
    if stored.iter().any(|k| k.key_data() == key.key_data()) {
        HostStatus::Trusted
    } else if let Some(prev) = stored.first() {
        HostStatus::Changed(fingerprint(prev))
    } else {
        HostStatus::Unknown
    }
}

/// Kasadaki known_hosts metni + kullanıcının ~/.ssh/known_hosts dosyası (yalnızca okunur).
fn host_status(vault_text: &str, host: &str, port: u16, key: &PublicKey) -> HostStatus {
    let mut stored = stored_keys(vault_text, host, port);
    if let Ok(user) = russh::keys::known_hosts::known_host_keys(host, port) {
        stored.extend(user.into_iter().map(|(_, k)| k));
    }
    classify(&stored, key)
}

/// Anahtarı ekleyip yeni metni döndürür; replace=true ise bu host:port'un eski kayıtları silinir.
fn add_known_host(old: &str, host: &str, port: u16, key: &PublicKey, replace: bool) -> CmdResult<String> {
    let pattern = host_pattern(host, port);
    let mut out = String::new();
    for line in old.lines().filter(|l| !(replace && line_matches(l, &pattern))) {
        out.push_str(line);
        out.push('\n');
    }
    let entry = PublicKey::new(key.key_data().clone(), "")
        .to_openssh()
        .map_err(|e| format!("Anahtar yazılamadı: {e}"))?;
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
    /// Bu bağlantı denemesi için kasadan bir kez okunan known_hosts metni.
    known_hosts: Arc<str>,
    is_jump: bool,
    /// Anahtar reddedilirse ssh_connect'e iletilir: (anahtar, değişmişse önceki parmak izi).
    rejected: Arc<Mutex<Option<RejectedKey>>>,
}

impl client::Handler for Client {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let key = key.public_key();
        let previous = match host_status(&self.known_hosts, &self.host, self.port, &key) {
            HostStatus::Trusted => return Ok(true),
            HostStatus::Unknown => None,
            HostStatus::Changed(prev) => Some(prev),
        };
        *self.rejected.lock().unwrap() = Some((key, previous));
        Ok(false)
    }

    async fn disconnected(&mut self, reason: DisconnectReason<Self::Error>) -> Result<(), Self::Error> {
        let (msg, result) = match reason {
            DisconnectReason::ReceivedDisconnect(info) if !info.message.trim().is_empty() => {
                (format!("Sunucu bağlantıyı kapattı: {}", info.message.trim()), Ok(()))
            }
            DisconnectReason::ReceivedDisconnect(_) => ("Sunucu bağlantıyı kapattı".into(), Ok(())),
            DisconnectReason::Error(e) => (format!("Bağlantı koptu: {e}"), Err(e)),
        };
        let msg = if self.is_jump {
            format!("Atlama sunucusu bağlantısı kesildi: {msg}")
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

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct SshClosed<'a> {
    conn_id: &'a str,
    reason: Option<String>,
}

/// Bağlantıyı kayıttan çıkarır, SFTP/yönlendirme/istatistik/harici düzenlemeleri bırakır ve `ssh-closed` yayar (yalnızca ilk çağrıda).
fn close_conn(app: &AppHandle, conn_id: &str, reason: Option<String>) -> Option<Conn> {
    let conn = app.state::<SshState>().conns.lock().unwrap().remove(conn_id)?;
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

enum Creds {
    Password(Zeroizing<String>),
    Key(Arc<PrivateKey>),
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
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> CmdResult<T> + Send + 'static) -> CmdResult<T> {
    tokio::task::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// Hata "kayıtlı gizli bilgi yok" sayılır.
async fn stored_secret(profile_id: &Option<String>) -> Option<Zeroizing<String>> {
    let id = profile_id.clone()?;
    blocking(move || secrets::get(&id)).await.ok().flatten()
}

fn looks_encrypted(text: &str, err: &russh::keys::Error) -> bool {
    matches!(err, russh::keys::Error::KeyIsEncrypted)
        || text.contains("ENCRYPTED")
        || (text.trim_start().starts_with("PuTTY-User-Key-File-") && !text.contains("Encryption: none"))
}

/// Tek aşamanın (atlama sunucusu ya da hedef) bağlantı bilgileri.
struct Hop {
    host: String,
    port: u16,
    username: String,
    auth: AuthMethod,
    key_path: Option<String>,
    profile_id: Option<String>,
    secret: Option<Zeroizing<String>>,
    /// HOP_JUMP | HOP_TARGET
    label: &'static str,
}

impl Hop {
    fn validated(mut self) -> CmdResult<Self> {
        self.host = self.host.to_lowercase();
        if !valid_host(&self.host) {
            return Err("Geçersiz sunucu adresi".into());
        }
        if self.port == 0 {
            return Err("Port 1-65535 arasında olmalı".into());
        }
        if self.username.is_empty() || self.username.chars().any(char::is_control) {
            return Err("Kullanıcı adı gerekli".into());
        }
        Ok(self)
    }

    /// Gizli bilgi ve anahtar ağ bağlantısından önce hazırlanır. İkinci değer: yalnızca
    /// istekte gelen ve gerçekten kullanılan gizli bilgi (başarılı girişten sonra kaydedilir).
    async fn creds(&mut self) -> Result<(Creds, Option<Zeroizing<String>>), Stop> {
        let secret = self.secret.take();
        let label = self.label;
        let need = move |kind| Stop::Result(ConnectResult::NeedSecret { kind, hop: label });
        match self.auth {
            AuthMethod::Password => match secret {
                Some(s) => Ok((Creds::Password(s.clone()), Some(s))),
                None => match stored_secret(&self.profile_id).await {
                    Some(s) => Ok((Creds::Password(s), None)),
                    None => Err(need("password")),
                },
            },
            AuthMethod::Key => {
                let path = self
                    .key_path
                    .clone()
                    .filter(|p| !p.trim().is_empty())
                    .ok_or("Anahtar dosyası seçilmedi")?;
                let text = Zeroizing::new(
                    tokio::fs::read_to_string(&path)
                        .await
                        .map_err(|e| format!("Anahtar dosyası okunamadı: {e}"))?,
                );
                match russh::keys::decode_secret_key(&text, None) {
                    Ok(k) => Ok((Creds::Key(Arc::new(k)), None)),
                    Err(e) if !looks_encrypted(&text, &e) => Err(format!("Anahtar okunamadı: {e}").into()),
                    Err(_) => {
                        let from_req = secret.is_some();
                        let pass = match secret {
                            Some(s) => s,
                            None => stored_secret(&self.profile_id).await.ok_or_else(|| need("passphrase"))?,
                        };
                        let Ok(k) = russh::keys::decode_secret_key(&text, Some(&pass)) else {
                            return Err(Stop::Result(ConnectResult::AuthFailed {
                                message: "Anahtar parolası (passphrase) hatalı".into(),
                                hop: label,
                            }));
                        };
                        Ok((Creds::Key(Arc::new(k)), from_req.then_some(pass)))
                    }
                }
            }
            AuthMethod::Agent => Ok((Creds::Agent, None)),
        }
    }

    /// Bağlan (doğrudan TCP ya da `via` üzerinden direct-tcpip), host anahtarını doğrula, kimlik doğrula.
    async fn connect(
        &self,
        app: &AppHandle,
        conn_id: &str,
        known_hosts: &Arc<str>,
        creds: Creds,
        via: Option<&SshHandle>,
    ) -> Result<SshHandle, Stop> {
        let rejected = Arc::new(Mutex::new(None));
        let handler = Client {
            app: app.clone(),
            conn_id: conn_id.to_string(),
            host: self.host.clone(),
            port: self.port,
            known_hosts: known_hosts.clone(),
            is_jump: self.label == HOP_JUMP,
            rejected: rejected.clone(),
        };
        let config = Arc::new(client::Config {
            keepalive_interval: Some(KEEPALIVE),
            keepalive_max: 3,
            nodelay: true,
            ..Default::default()
        });
        let connect = async {
            let fail = |e: russh::Error| format!("Bağlantı kurulamadı: {e}");
            match via {
                None => client::connect(config, (self.host.as_str(), self.port), handler)
                    .await
                    .map_err(fail),
                Some(jump) => {
                    let ch = jump
                        .channel_open_direct_tcpip(self.host.as_str(), self.port.into(), "127.0.0.1", 0)
                        .await
                        .map_err(|e| format!("Atlama sunucusu hedefe bağlanamadı: {e}"))?;
                    client::connect_stream(config, ch.into_stream(), handler).await.map_err(fail)
                }
            }
        };
        let mut handle = match tokio::time::timeout(CONNECT_TIMEOUT, connect).await {
            Err(_) => return Err("Bağlantı zaman aşımına uğradı".into()),
            Ok(Ok(h)) => h,
            Ok(Err(e)) => {
                let Some((key, previous)) = rejected.lock().unwrap().take() else {
                    return Err(e.into());
                };
                let (host, port) = (self.host.clone(), self.port);
                let (algorithm, fingerprint) = (key.algorithm().as_str().to_string(), fingerprint(&key));
                app.state::<SshState>()
                    .pending
                    .lock()
                    .unwrap()
                    .insert((host.clone(), port, fingerprint.clone()), key);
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

        let outcome = authenticate(&mut handle, &self.username, creds).await;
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
        Stop::Fail(e) => Stop::Fail(format!("Atlama sunucusu: {e}")),
        r => r,
    }
}

#[tauri::command]
pub async fn ssh_connect(app: AppHandle, req: ConnectRequest) -> CmdResult<ConnectResult> {
    match connect(&app, req).await {
        Ok(conn_id) => Ok(ConnectResult::Connected { conn_id }),
        Err(Stop::Result(r)) => Ok(r),
        Err(Stop::Fail(e)) => Err(e),
    }
}

async fn connect(app: &AppHandle, req: ConnectRequest) -> Result<String, Stop> {
    // Kasa kilitliyse "Kasa kilitli" hatası döner; metin bu deneme boyunca bir kez okunur.
    let known_hosts: Arc<str> = blocking(vault::known_hosts_get).await?.into();
    let mut target = Hop {
        host: req.host,
        port: u16::try_from(req.port).unwrap_or(0),
        username: req.username,
        auth: req.auth,
        key_path: req.key_path,
        profile_id: req.profile_id,
        secret: req.secret.map(Zeroizing::new),
        label: HOP_TARGET,
    }
    .validated()?;
    let mut jump = match req.jump_profile_id {
        None => None,
        Some(id) => {
            let get_id = id.clone();
            let p = blocking(move || profiles::get(&get_id)).await.map_err(Stop::Fail).map_err(on_jump)?;
            if p.jump_profile_id.is_some() {
                return Err("Atlama sunucusu profili başka bir atlama sunucusu kullanamaz".into());
            }
            let hop = Hop {
                host: p.host,
                port: p.port,
                username: p.username,
                auth: p.auth,
                key_path: p.key_path,
                profile_id: Some(id),
                secret: req.jump_secret.map(Zeroizing::new),
                label: HOP_JUMP,
            };
            Some(hop.validated().map_err(Stop::Fail).map_err(on_jump)?)
        }
    };

    // Her iki aşamanın gizli bilgileri ağa çıkmadan hazırlanır (önce atlama sunucusu).
    let jump_creds = match &mut jump {
        Some(j) => Some(j.creds().await.map_err(on_jump)?),
        None => None,
    };
    let (creds, to_save) = target.creds().await?;

    let conn_id = uuid::Uuid::new_v4().to_string();
    let (jump_handle, jump_save) = match (&jump, jump_creds) {
        (Some(j), Some((c, save))) => {
            let h = j.connect(app, &conn_id, &known_hosts, c, None).await.map_err(on_jump)?;
            (Some(Arc::new(h)), save)
        }
        _ => (None, None),
    };
    let handle = match target
        .connect(app, &conn_id, &known_hosts, creds, jump_handle.as_deref())
        .await
    {
        Ok(h) => Arc::new(h),
        Err(e) => {
            if let Some(j) = jump_handle {
                let _ = j.disconnect(Disconnect::ByApplication, "", "en").await;
            }
            return Err(e);
        }
    };

    if req.save_secret {
        save_secret(target.profile_id, to_save).await;
        save_secret(jump.and_then(|j| j.profile_id), jump_save).await;
    }

    let closed = handle.is_closed() || jump_handle.as_ref().is_some_and(|j| j.is_closed());
    let conn = Conn {
        target: handle,
        jump: jump_handle,
    };
    app.state::<SshState>().conns.lock().unwrap().insert(conn_id.clone(), conn);
    // Kayıttan önce kopmuşsa disconnected geri çağrısı kaydı bulamamıştır.
    if closed {
        if let Some(conn) = close_conn(app, &conn_id, Some("Bağlantı koptu".into())) {
            conn.disconnect().await;
        }
        return Err("Bağlantı kimlik doğrulamadan hemen sonra koptu".into());
    }
    Ok(conn_id)
}

async fn rsa_hash(h: &SshHandle, key: &PublicKey) -> Option<HashAlg> {
    if !key.algorithm().is_rsa() {
        return None;
    }
    h.best_supported_rsa_hash().await.ok().flatten().flatten()
}

/// Ok(None) = başarılı, Ok(Some(mesaj)) = sunucu reddetti.
async fn authenticate(h: &mut SshHandle, user: &str, creds: Creds) -> CmdResult<Option<String>> {
    let err = |e: russh::Error| format!("Kimlik doğrulama hatası: {e}");
    match creds {
        Creds::Password(pass) => {
            let r = h.authenticate_password(user, pass.as_str()).await.map_err(err)?;
            if r.success() {
                return Ok(None);
            }
            if let AuthResult::Failure { remaining_methods, .. } = r
                && remaining_methods.contains(&MethodKind::KeyboardInteractive)
                && keyboard_interactive(h, user, &pass).await.map_err(err)?
            {
                return Ok(None);
            }
            Ok(Some("Kullanıcı adı veya parola hatalı".into()))
        }
        Creds::Key(key) => {
            let hash = rsa_hash(h, key.public_key()).await;
            let key = PrivateKeyWithHashAlg::new(key, hash);
            let r = h.authenticate_publickey(user, key).await.map_err(err)?;
            Ok((!r.success()).then(|| "Sunucu anahtarı kabul etmedi".into()))
        }
        Creds::Agent => {
            let mut agent = match connect_agent().await {
                Ok(a) => a,
                Err(e) => return Ok(Some(format!("SSH agent'a bağlanılamadı: {e}"))),
            };
            if let Some(binding) = h.agent_session_binding() {
                // Desteklemeyen agent'lar için hata önemsizdir.
                let _ = agent.bind_session(binding, false).await;
            }
            let ids = agent
                .request_identities()
                .await
                .map_err(|e| format!("SSH agent hatası: {e}"))?;
            // shortcut: agent'taki sertifikalar atlanır; gerekirse authenticate_certificate_with eklenir.
            for id in ids {
                let AgentIdentity::PublicKey { key, .. } = id else {
                    continue;
                };
                let hash = rsa_hash(h, &key).await;
                if let Ok(r) = h.authenticate_publickey_with(user, key, hash, &mut agent).await
                    && r.success()
                {
                    return Ok(None);
                }
            }
            Ok(Some("SSH agent'taki anahtarların hiçbiri kabul edilmedi".into()))
        }
    }
}

/// Parolayı yalnızca ilk turdaki gizli (echo=false) istemlere verir; ek istem (ör. OTP) gelirse başarısız sayılır.
async fn keyboard_interactive(h: &mut SshHandle, user: &str, pass: &str) -> Result<bool, russh::Error> {
    let mut resp = h.authenticate_keyboard_interactive_start(user, None).await?;
    let mut sent = false;
    for _ in 0..10 {
        match resp {
            KeyboardInteractiveAuthResponse::Success => return Ok(true),
            KeyboardInteractiveAuthResponse::Failure { .. } => return Ok(false),
            KeyboardInteractiveAuthResponse::InfoRequest { prompts, .. } => {
                if !prompts.is_empty() && sent {
                    return Ok(false);
                }
                sent |= !prompts.is_empty();
                let answers = prompts
                    .iter()
                    .map(|p| if p.echo { String::new() } else { pass.to_string() })
                    .collect();
                resp = h.authenticate_keyboard_interactive_respond(answers).await?;
            }
        }
    }
    Ok(false)
}

type DynAgent = AgentClient<Box<dyn AgentStream + Send + Unpin + 'static>>;

#[cfg(unix)]
async fn connect_agent() -> Result<DynAgent, russh::keys::Error> {
    Ok(AgentClient::connect_env().await?.dynamic())
}

#[cfg(windows)]
async fn connect_agent() -> Result<DynAgent, russh::keys::Error> {
    let pipe = std::env::var("SSH_AUTH_SOCK").unwrap_or_else(|_| r"\\.\pipe\openssh-ssh-agent".into());
    match AgentClient::connect_named_pipe(pipe).await {
        Ok(a) => Ok(a.dynamic()),
        Err(_) => Ok(AgentClient::connect_pageant().await?.dynamic()),
    }
}

#[tauri::command]
pub fn ssh_trust_host_key(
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
        .cloned()
        .ok_or("Onaylanacak host anahtarı bulunamadı; yeniden bağlanmayı deneyin")?;
    let _guard = state.known_hosts_lock.lock().unwrap();
    let text = vault::known_hosts_get()?;
    match host_status(&text, &host, port, &key) {
        HostStatus::Trusted => {}
        HostStatus::Changed(_) if !replace => {
            return Err("Bu sunucu için farklı bir anahtar kayıtlı; değiştirmek için açık onay gerekli".into());
        }
        _ => vault::known_hosts_set(add_known_host(&text, &host, port, &key, replace)?)?,
    }
    state.pending.lock().unwrap().remove(&pending_key);
    Ok(())
}

/// 2FA / keyboard-interactive: bekleyen girişe kullanıcının yanıtlarını iletir. STUB: SSH ajanı gerçekler.
#[tauri::command]
pub async fn ssh_auth_respond(pending_id: String, responses: Vec<String>) -> CmdResult<ConnectResult> {
    let _ = (pending_id, responses);
    Err("henüz uygulanmadı".into())
}

/// Bekleyen etkileşimli girişi iptal eder. STUB.
#[tauri::command]
pub async fn ssh_auth_cancel(pending_id: String) -> CmdResult<()> {
    let _ = pending_id;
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

enum ShellCmd {
    Data(Vec<u8>),
    Resize(u16, u16),
    Close,
}

/// Yazma/boyutlandırma kanalın yazma yarısını tutan göreve iletilir.
struct SshTerm {
    tx: mpsc::UnboundedSender<ShellCmd>,
}

impl TermHandle for SshTerm {
    fn write(&self, data: &[u8]) -> CmdResult<()> {
        self.tx
            .send(ShellCmd::Data(data.to_vec()))
            .map_err(|_| "Terminal kapalı".to_string())
    }

    fn resize(&self, cols: u16, rows: u16) -> CmdResult<()> {
        self.tx
            .send(ShellCmd::Resize(cols, rows))
            .map_err(|_| "Terminal kapalı".to_string())
    }

    fn close(&self) {
        let _ = self.tx.send(ShellCmd::Close);
    }
}

async fn shell_writer(w: ChannelWriteHalf<Msg>, mut rx: mpsc::UnboundedReceiver<ShellCmd>) {
    while let Some(cmd) = rx.recv().await {
        match cmd {
            ShellCmd::Data(d) => {
                if w.data_bytes(d).await.is_err() {
                    break;
                }
            }
            ShellCmd::Resize(c, r) => {
                let _ = w.window_change(c.into(), r.into(), 0, 0).await;
            }
            ShellCmd::Close => {
                let _ = w.eof().await;
                let _ = w.close().await;
                break;
            }
        }
    }
}

async fn shell_reader(app: AppHandle, id: String, mut r: ChannelReadHalf, on_data: Channel) {
    let mut code = None;
    while let Some(msg) = r.wait().await {
        match msg {
            ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                crate::session_log::tee(&id, &data);
                let _ = on_data.send(InvokeResponseBody::Raw(data.to_vec()));
            }
            ChannelMsg::ExitStatus { exit_status } => code = i32::try_from(exit_status).ok(),
            ChannelMsg::Close => break,
            _ => {}
        }
    }
    term::finished(&app, &id, code);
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
    let handle = state.handle(&conn_id)?;
    let channel = handle
        .channel_open_session()
        .await
        .map_err(|e| format!("Oturum kanalı açılamadı: {e}"))?;
    channel
        .request_pty(
            true,
            "xterm-256color",
            cols.max(1).into(),
            rows.max(1).into(),
            0,
            0,
            &[],
        )
        .await
        .map_err(|e| format!("PTY istenemedi: {e}"))?;
    channel
        .request_shell(true)
        .await
        .map_err(|e| format!("Kabuk başlatılamadı: {e}"))?;

    let (read, write) = channel.split();
    let (tx, rx) = mpsc::unbounded_channel();
    let id = Terminals::new_id();
    terms.insert(id.clone(), Arc::new(SshTerm { tx }));
    tokio::spawn(shell_writer(write, rx));
    tokio::spawn(shell_reader(app, id.clone(), read, on_data));
    Ok(id)
}

/// sftp.rs bunu kullanır: bağlantı üzerinde yeni bir oturum kanalı açıp "sftp" alt sistemini ister.
pub async fn open_sftp_channel(state: &SshState, conn_id: &str) -> CmdResult<russh::Channel<Msg>> {
    let handle = state.handle(conn_id)?;
    let ch = handle
        .channel_open_session()
        .await
        .map_err(|e| format!("SFTP kanalı açılamadı: {e}"))?;
    ch.request_subsystem(true, "sftp")
        .await
        .map_err(|e| format!("SFTP alt sistemi başlatılamadı: {e}"))?;
    Ok(ch)
}

#[cfg(test)]
mod tests {
    use super::*;

    const K1: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJdD7y3aLq454yWBdwLWbieU1ebz9/cu7/QEXn9OIeZJ";
    const K2: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILIG2T/B0l0gaqj3puu510tu9N1OkQ4znY3LYuEm5zCF";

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
        let v = serde_json::to_value(ConnectResult::Connected { conn_id: "c".into() }).unwrap();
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

        let mut with_jump = base;
        with_jump["jumpProfileId"] = "j".into();
        with_jump["jumpSecret"] = "s".into();
        let r: ConnectRequest = serde_json::from_value(with_jump).unwrap();
        assert_eq!(r.jump_profile_id.as_deref(), Some("j"));
        assert_eq!(r.jump_secret.as_deref(), Some("s"));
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
        assert_eq!(classify(&stored, &key(K2)), HostStatus::Changed(fingerprint(&key(K1))));
        assert_eq!(classify(&[], &key(K2)), HostStatus::Unknown);
        assert!(fingerprint(&key(K1)).starts_with("SHA256:"));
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
}
