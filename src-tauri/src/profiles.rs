//! Connection profiles: stored in the main vault (see vault.rs). The old version's `profiles.json` file
//! is read only to import it when the vault is created.
use std::path::Path;

use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::forward::{ForwardKind, ForwardSpec};
use crate::types::CmdResult;
use crate::{secrets, vault};

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Protocol {
    #[default]
    Ssh,
    Ftp,
    /// Implicit FTPS (TLS on connect, default port 990)
    Ftps,
    /// Explicit FTPS (AUTH TLS, default port 21)
    Ftpes,
    Telnet,
    Serial,
    S3,
    WebDav,
    WebDavs,
    Vnc,
    Rdp,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct S3Config {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credentials_profile: Option<String>,
    pub endpoint: String,
    pub region: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bucket: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub path_style: bool,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct SerialProfileConfig {
    pub baud: u32,
    pub data_bits: u8,
    pub parity: crate::serial::Parity,
    pub stop_bits: u8,
    pub flow_control: crate::serial::FlowControl,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view: Option<SerialView>,
}

/// How the terminal treats the line: only the UI reads it.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct SerialView {
    pub reopen: bool,
    pub hex: bool,
    pub echo: bool,
    pub line_end: LineEnd,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "UPPERCASE")]
pub enum LineEnd {
    #[default]
    Cr,
    Lf,
    Crlf,
}

impl Default for SerialProfileConfig {
    fn default() -> Self {
        let d = crate::serial::SerialSettings::default();
        Self {
            baud: 115_200,
            data_bits: d.data_bits,
            parity: d.parity,
            stop_bits: d.stop_bits,
            flow_control: d.flow_control,
            view: None,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ProxyKind {
    Http,
    Socks5,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProxyConfig {
    pub kind: ProxyKind,
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub username: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum AiAccessPolicy {
    #[default]
    Off,
    ReadOnly,
    Ask,
    Session,
}

impl AiAccessPolicy {
    pub fn is_off(&self) -> bool {
        *self == Self::Off
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AuthMethod {
    Password,
    Key,
    Agent,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExpectRule {
    pub pattern: String,
    pub send: String,
    #[serde(default = "default_true")]
    pub once: bool,
}

fn default_true() -> bool {
    true
}

/// On-disk format and `profile_save` input (no hasSecret).
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ProfileInput {
    pub id: String,
    pub name: String,
    pub group: Option<String>,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth: AuthMethod,
    pub key_path: Option<String>,
    /// ProxyJump: this profile is reached through another profile used as the jump host
    #[serde(default)]
    pub jump_profile_id: Option<String>,
    /// Connects directly: the group's jump host is not used
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub no_jump: bool,
    /// Profile color tag ("red", "amber", "green", "blue", "purple")
    #[serde(default)]
    pub color: Option<String>,
    /// Favorite profile
    #[serde(default)]
    pub favorite: bool,
    /// Startup command run automatically after connecting (at most 500 characters)
    #[serde(default)]
    pub startup_command: Option<String>,
    /// Saved tunnels: started automatically on connect (like ssh_config LocalForward/RemoteForward)
    #[serde(default)]
    pub tunnels: Vec<ForwardSpec>,
    /// SSH Agent Forwarding (-A): lets the remote server use the local SSH agent (off by default)
    #[serde(default)]
    pub forward_agent: bool,
    /// X11 forwarding (-X): remote X11 apps open windows on the local X server (off by default)
    #[serde(default)]
    pub forward_x11: bool,
    /// Trusted X11 forwarding (-Y): remote X11 apps get full access to the local display (off by default)
    #[serde(default)]
    pub forward_x11_trusted: bool,
    /// SSH keepalive interval (seconds): None = 30s default, Some(0) = off, Some(5..=3600)
    #[serde(default)]
    pub keepalive_secs: Option<u16>,
    /// Connection protocol (default: ssh; backward compatible with old vaults)
    #[serde(default)]
    pub protocol: Protocol,
    /// SSH certificate path (`-cert.pub`, optional; if empty, `<keyPath>-cert.pub` is used when present)
    #[serde(default)]
    pub cert_path: Option<String>,
    /// HTTP CONNECT / SOCKS5 proxy for the SSH connection (optional)
    #[serde(default)]
    pub proxy: Option<ProxyConfig>,
    /// Custom SSH ProxyCommand (e.g. `cloudflared access ssh --hostname %h`, `nc %h %p`)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_command: Option<String>,
    /// SSH compression (-C)
    #[serde(default)]
    pub compression: bool,
    #[serde(default)]
    pub conservative_sftp: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sftp_lanes: Option<u8>,
    /// FTP: start in active mode (PORT). Off: passive, switching to active only if the data connection fails.
    #[serde(default)]
    pub ftp_active: bool,
    #[serde(default)]
    pub ftp_latin1: bool,
    /// Record every terminal session of this profile to the log folder (SSH, Telnet; off by default)
    #[serde(default)]
    pub auto_log: bool,
    /// SSH: install the folder-reporting (OSC 7) hook in every new shell so the file panel can follow it (off by default)
    #[serde(default)]
    pub follow_cwd: bool,
    /// Free-form labels for search and filtering (at most 20, each at most 32 characters)
    #[serde(default)]
    pub tags: Vec<String>,
    /// Free-form notes shown in the host tooltip (at most 2000 characters)
    #[serde(default)]
    pub notes: String,
    /// Serial port line settings (used when `protocol == Protocol::Serial`)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub serial: Option<SerialProfileConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub telnet: Option<crate::telnet::TelnetOptions>,
    /// Auto-respond (Expect) triggers run on terminal output (at most 10 rules)
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub expect_rules: Vec<ExpectRule>,
    /// S3 / S3-compatible object storage configuration (used when `protocol == Protocol::S3`)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub s3: Option<S3Config>,
    /// Optional base path for WebDAV / WebDAVS (e.g. `/remote.php/dav/files/alice`)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webdav_path: Option<String>,
    /// Optional Windows/AD domain for RDP (used when `protocol == Protocol::Rdp`)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rdp_domain: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rdp_width: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rdp_height: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rdp_scale_factor: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rdp_quality: Option<String>,
    /// "auto" (NLA or TLS, the server picks), "nla" or "tls"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rdp_security: Option<String>,
    /// Weak TLS for old servers (Windows 7 / Server 2008)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rdp_legacy_tls: Option<bool>,
    /// FreeRDP 3 engine: RD Gateway "host[:port]"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rdp_gateway: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rdp_printers: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rdp_smartcards: Option<bool>,
    /// Admin (console) session
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rdp_admin_session: Option<bool>,
    /// Program started instead of the desktop (alternate shell)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rdp_start_program: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rdp_load_balance_info: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rdp_clipboard: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rdp_keyboard_layout: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rdp_auto_reconnect: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rdp_multi_monitor: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rdp_view_only: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vnc_tls: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rdp_engine: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rdp_audio: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rdp_microphone: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rdp_shared_folder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wol_mac: Option<String>,
    /// Linked saved identity: its login replaces this profile's when connecting. The login and password are also
    /// copied into the profile, so an older app version (which drops this link) keeps working.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity_id: Option<String>,
    /// At most this many transfers run at once on this server's connections (1..=10); None = the app setting
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_transfers: Option<u8>,
    /// Opt-in policy for local AI agents connecting via the zero-secret XAXA Agent Broker.
    /// `None` inherits the app's global broker default; `Some(Off)` explicitly blocks this profile.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_access: Option<AiAccessPolicy>,
    /// Optional short context hint shared with AI agents in `list_targets` (at most 500 chars; stripped on untrusted import).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub ai_notes: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    #[serde(flatten)]
    profile: ProfileInput,
    has_secret: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    has_totp: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    has_proxy_secret: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    has_embedded_key: bool,
}

/// A saved login that profiles link by id instead of copying it; its password is `Payload::identity_secrets[id]`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub id: String,
    pub name: String,
    pub username: String,
    pub auth: AuthMethod,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cert_path: Option<String>,
}

/// What the profiles of a group (and its subgroups) use when they leave the field empty; the nearest group wins.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct GroupDefaults {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jump_profile_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keepalive_secs: Option<u16>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedIdentity {
    #[serde(flatten)]
    identity: Identity,
    has_secret: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Credentials {
    identities: Vec<ListedIdentity>,
    group_defaults: std::collections::BTreeMap<String, GroupDefaults>,
}

pub(crate) const MAX_IDENTITIES: usize = 500;
pub(crate) const MAX_GROUP_DEFAULTS: usize = 500;

/// A saved proxy password belongs to this proxy host, port and username (the proxy kind may change).
pub(crate) fn same_proxy(a: &ProxyConfig, b: &ProxyConfig) -> bool {
    a.host.eq_ignore_ascii_case(&b.host) && a.port == b.port && a.username == b.username
}

/// The old version's unencrypted profile file (empty list if missing).
pub(crate) fn load_legacy(path: &Path) -> CmdResult<Vec<ProfileInput>> {
    use crate::types::ReadCappedErr;
    // Size-capped like the vault itself: an inflated file must not exhaust memory.
    match crate::types::read_bytes_capped(path, vault::MAX_IMPORT_BYTES) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|e| crate::err!("err.profile.corrupt", path = path.display(), error = e)),
        Err(ReadCappedErr::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(ReadCappedErr::Io(e)) => Err(crate::err!("err.profile.read", error = e)),
        Err(ReadCappedErr::TooBig) => Err(crate::err!("err.profile.read", error = "err.fs.tooBig")),
        Err(ReadCappedErr::NotFile) => Err(crate::err!(
            "err.profile.read",
            error = "err.fs.invalidPath"
        )),
    }
}

/// Rejects Windows UNC (`\\server\share`), device (`\\.\`, `\\?\`) and forward-slash network paths (`//server/...`).
pub(crate) fn is_unc_path(path: &str) -> bool {
    let t = path.trim();
    t.starts_with(r"\\") || t.starts_with("//")
}

pub(crate) fn validate(p: &mut ProfileInput) -> CmdResult<()> {
    validate_with_embedded_key(p, false)
}

pub(crate) fn validate_with_embedded_key(
    p: &mut ProfileInput,
    has_embedded_key: bool,
) -> CmdResult<()> {
    if !matches!(p.sftp_lanes, None | Some(1 | 2 | 4)) {
        return Err("err.profile.sftpLanes".into());
    }
    if let Some(options) = &p.telnet {
        options.validate()?;
    }
    let has_ctrl = |s: &str| s.chars().any(char::is_control);
    let len = |s: &str| s.chars().count();
    let trimmed = |s: &Option<String>| {
        s.as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
    };

    p.name = p.name.trim().to_string();
    p.group = trimmed(&p.group);
    p.key_path = p.key_path.take().filter(|k| !k.trim().is_empty());
    p.cert_path = p.cert_path.take().filter(|c| !c.trim().is_empty());
    p.jump_profile_id = p.jump_profile_id.take().filter(|j| !j.is_empty());
    p.no_jump &= p.jump_profile_id.is_none();
    p.color = trimmed(&p.color);
    p.startup_command = trimmed(&p.startup_command);
    p.proxy_command = trimmed(&p.proxy_command);
    p.webdav_path = trimmed(&p.webdav_path);
    p.rdp_domain = trimmed(&p.rdp_domain);
    p.rdp_quality = trimmed(&p.rdp_quality);
    p.rdp_security = trimmed(&p.rdp_security);
    p.rdp_engine = trimmed(&p.rdp_engine);
    p.rdp_shared_folder = trimmed(&p.rdp_shared_folder);
    p.wol_mac = trimmed(&p.wol_mac);
    p.identity_id = p.identity_id.take().filter(|i| !i.is_empty());

    if p.id.is_empty() {
        p.id = uuid::Uuid::new_v4().to_string();
    } else if uuid::Uuid::parse_str(&p.id).is_err() {
        return Err("err.profile.invalidId".into());
    }
    if !(1..=100).contains(&len(&p.name)) || has_ctrl(&p.name) {
        return Err("err.profile.name".into());
    }
    if p.protocol == Protocol::Serial {
        p.host = p.host.trim().to_string();
        if !(1..=253).contains(&len(&p.host)) || has_ctrl(&p.host) {
            return Err("err.serial.invalidPort".into());
        }
        let cfg = p.serial.unwrap_or_default();
        if cfg.baud == 0 {
            return Err("err.serial.invalidBaud".into());
        }
        if !matches!(cfg.data_bits, 5..=8) || !matches!(cfg.stop_bits, 1 | 2) {
            return Err("err.serial.invalidSettings".into());
        }
        p.serial = Some(cfg);
        if p.port == 0 {
            p.port = 1;
        }
    } else if p.protocol == Protocol::S3 {
        let Some(cfg) = p.s3.as_mut() else {
            return Err("err.profile.host".into());
        };
        cfg.endpoint = cfg.endpoint.trim().trim_end_matches('/').to_string();
        cfg.region = cfg.region.trim().to_string();
        if cfg.region.is_empty() {
            cfg.region = "us-east-1".to_string();
        }
        cfg.bucket = trimmed(&cfg.bucket);
        if !(1..=512).contains(&len(&cfg.endpoint))
            || cfg
                .endpoint
                .chars()
                .any(|c| c.is_control() || c.is_whitespace())
        {
            return Err("err.profile.host".into());
        }
        let parsed = url::Url::parse(&cfg.endpoint).map_err(|_| "err.profile.host")?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err("err.profile.host".into());
        }
        cfg.credentials_profile = trimmed(&cfg.credentials_profile);
        if let Some(name) = &cfg.credentials_profile
            && (name.len() > 128
                || name.contains(['[', ']'])
                || has_ctrl(name)
                || parsed.scheme() != "https")
        {
            return Err("err.s3.credentials".into());
        }
        let endpoint_host = parsed.host_str().ok_or("err.profile.host")?;
        if len(&cfg.region) > 64
            || cfg
                .region
                .chars()
                .any(|c| c.is_control() || c.is_whitespace())
        {
            return Err("err.profile.host".into());
        }
        if cfg
            .bucket
            .as_deref()
            .is_some_and(|b| len(b) > 63 || has_ctrl(b) || b.contains('/') || b.contains('\\'))
        {
            return Err("err.profile.host".into());
        }
        if p.host.trim().is_empty() {
            p.host = endpoint_host.to_string();
        }
        if !(1..=253).contains(&len(&p.host)) || !crate::ssh::valid_host(&p.host) {
            return Err("err.profile.host".into());
        }
        if p.port == 0 {
            p.port = parsed.port_or_known_default().unwrap_or(443);
        }
    } else {
        if !(1..=253).contains(&len(&p.host)) || !crate::ssh::valid_host(&p.host) {
            return Err("err.profile.host".into());
        }
        if p.port == 0 {
            return Err("err.common.port".into());
        }
    }
    if p.webdav_path
        .as_deref()
        .is_some_and(|path| len(path) > 512 || has_ctrl(path))
    {
        return Err("err.profile.host".into());
    }
    if p.rdp_domain
        .as_deref()
        .is_some_and(|d| len(d) > 128 || has_ctrl(d))
    {
        return Err("err.profile.host".into());
    }
    p.rdp_gateway = crate::rdp::optional_text(p.rdp_gateway.take(), 260, true)?;
    p.rdp_start_program = crate::rdp::optional_text(p.rdp_start_program.take(), 512, false)?;
    p.rdp_load_balance_info =
        crate::rdp::optional_text(p.rdp_load_balance_info.take(), 512, false)?;
    if p.rdp_gateway
        .as_deref()
        .is_some_and(|gw| crate::rdp::parse_gateway(gw).is_none())
    {
        return Err("err.profile.host".into());
    }
    if p.rdp_gateway.is_some() && p.jump_profile_id.is_some() {
        return Err("err.rdp.gatewayJump".into());
    }
    if p.rdp_width.is_some_and(|w| !(200..=8192).contains(&w))
        || p.rdp_height.is_some_and(|h| !(200..=8192).contains(&h))
        || p.rdp_scale_factor
            .is_some_and(|sf| !(100..=500).contains(&sf))
        || p.rdp_quality
            .as_deref()
            .is_some_and(|q| !matches!(q, "lan" | "balanced" | "low"))
        || p.rdp_security
            .as_deref()
            .is_some_and(|sec| !matches!(sec, "auto" | "nla" | "tls"))
        || p.rdp_engine
            .as_deref()
            .is_some_and(|e| !matches!(e, "embedded" | "freerdp"))
        || p.rdp_shared_folder
            .as_deref()
            .is_some_and(|f| len(f) > 1024 || has_ctrl(f))
        || p.wol_mac
            .as_deref()
            .is_some_and(|mac| crate::rdp::parse_wol_mac(mac).is_err())
    {
        return Err("err.profile.host".into());
    }
    if p.protocol == Protocol::Ssh {
        // May be empty when the group defaults or a linked identity supply it at connect time
        let min = usize::from(p.group.is_none() && p.identity_id.is_none());
        if !(min..=64).contains(&len(&p.username)) || has_ctrl(&p.username) {
            return Err("err.profile.username".into());
        }
    } else if p.protocol == Protocol::S3 {
        if len(&p.username) > 128 || has_ctrl(&p.username) {
            return Err("err.profile.username".into());
        }
    } else if len(&p.username) > 64 || has_ctrl(&p.username) {
        return Err("err.profile.username".into());
    }
    if p.group
        .as_deref()
        .is_some_and(|g| len(g) > 100 || has_ctrl(g))
    {
        return Err("err.profile.group".into());
    }
    if p.key_path
        .as_deref()
        .is_some_and(|k| has_ctrl(k) || is_unc_path(k))
    {
        return Err("err.profile.keyPath".into());
    }
    if p.cert_path
        .as_deref()
        .is_some_and(|c| has_ctrl(c) || is_unc_path(c))
    {
        return Err("err.profile.keyPath".into());
    }
    if let Some(proxy) = &mut p.proxy {
        proxy.host = proxy.host.trim().to_string();
        proxy.username = trimmed(&proxy.username);
        if !(1..=253).contains(&len(&proxy.host)) || !crate::ssh::valid_host(&proxy.host) {
            return Err("err.profile.host".into());
        }
        if proxy.port == 0 {
            return Err("err.common.port".into());
        }
        if proxy
            .username
            .as_deref()
            .is_some_and(|u| len(u) > 64 || has_ctrl(u))
        {
            return Err("err.profile.username".into());
        }
    }
    if p.protocol == Protocol::Ssh
        && p.auth == AuthMethod::Key
        && p.key_path.is_none()
        && !has_embedded_key
    {
        return Err("err.profile.keyRequired".into());
    }
    if p.color
        .as_deref()
        .is_some_and(|c| !matches!(c, "red" | "amber" | "green" | "blue" | "purple"))
    {
        return Err("err.profile.color".into());
    }
    if p.startup_command.as_deref().is_some_and(|s| len(s) > 500) {
        return Err("err.profile.startupCommand".into());
    }
    if p.proxy_command
        .as_deref()
        .is_some_and(|cmd| len(cmd) > 512 || cmd.chars().any(|c| matches!(c, '\0' | '\r' | '\n')))
    {
        return Err("err.profile.proxyCommand".into());
    }
    if p.expect_rules.len() > 10 {
        return Err("err.profile.startupCommand".into());
    }
    for rule in &mut p.expect_rules {
        rule.pattern = rule.pattern.trim().to_string();
        if !(1..=200).contains(&len(&rule.pattern))
            || has_ctrl(&rule.pattern)
            || len(&rule.send) > 500
        {
            return Err("err.profile.startupCommand".into());
        }
    }
    // Trimmed, empty ones and case-insensitive duplicates dropped (first spelling wins)
    let mut tags: Vec<String> = Vec::new();
    for t in p.tags.iter().map(|t| t.trim()).filter(|t| !t.is_empty()) {
        if !tags.iter().any(|k| k.to_lowercase() == t.to_lowercase()) {
            tags.push(t.to_string());
        }
    }
    p.tags = tags;
    if p.tags.len() > 20
        || p.tags
            .iter()
            .any(|t| len(t) > 32 || has_ctrl(t) || t.contains(','))
    {
        return Err("err.profile.tags".into());
    }
    p.notes = p.notes.trim_end().to_string();
    if len(&p.notes) > 2000
        || p.notes
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
    {
        return Err("err.profile.notes".into());
    }
    p.ai_notes = p.ai_notes.trim_end().to_string();
    if len(&p.ai_notes) > 500
        || p.ai_notes
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
    {
        return Err("err.profile.notes".into());
    }
    // Format is checked here; address/port validity when the tunnel starts (forward_start)
    let bad_host = |h: &str| h.trim().is_empty() || len(h) > 255 || has_ctrl(h);
    let is_loopback_host = |h: &str| {
        let t = h.trim();
        t.is_empty()
            || t.eq_ignore_ascii_case("localhost")
            || t.parse::<std::net::IpAddr>()
                .is_ok_and(|ip| ip.is_loopback())
    };
    let bad_tunnel = |t: &ForwardSpec| {
        t.bind_port > 65535
            || t.dest_port.is_some_and(|d| d == 0 || d > 65535)
            || bad_host(&t.bind_host)
            || (t.kind == ForwardKind::Dynamic && !is_loopback_host(&t.bind_host))
            || (t.kind != ForwardKind::Dynamic
                && (t.dest_host.as_deref().is_none_or(bad_host) || t.dest_port.is_none()))
    };
    if p.tunnels.len() > 20 || p.tunnels.iter().any(bad_tunnel) {
        return Err("err.profile.tunnels".into());
    }
    if p.keepalive_secs
        .is_some_and(|s| s != 0 && !(5..=3600).contains(&s))
    {
        return Err("err.common.port".into());
    }
    if p.max_transfers.is_some_and(|n| !(1..=10).contains(&n)) {
        return Err("err.profile.maxTransfers".into());
    }
    Ok(())
}

/// Protocols whose username and password can come from a linked identity.
fn uses_login(protocol: Protocol) -> bool {
    matches!(
        protocol,
        Protocol::Ssh
            | Protocol::Ftp
            | Protocol::Ftps
            | Protocol::Ftpes
            | Protocol::WebDav
            | Protocol::WebDavs
            | Protocol::Rdp
    )
}

/// Protocols whose empty username is inherited from the group (an empty FTP/WebDAV username means anonymous).
fn inherits_login(protocol: Protocol) -> bool {
    matches!(protocol, Protocol::Ssh | Protocol::Rdp)
}

/// A group as the sidebar shows it: "/"-separated parts, trimmed, no empty ones (" a / b/" → "a/b").
pub(crate) fn group_path(group: &str) -> String {
    group
        .split('/')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("/")
}

/// The nearest value set on the profile's group or one of its parent groups ("a/b" before "a").
fn inherited<T>(
    d: &vault::Payload,
    group: Option<&str>,
    pick: impl Fn(&GroupDefaults) -> Option<T>,
) -> Option<T> {
    let mut path = group_path(group?);
    loop {
        if let Some(v) = d.group_defaults.get(&path).and_then(&pick) {
            return Some(v);
        }
        path.truncate(path.rfind('/')?);
    }
}

/// The identity a profile logs in with: its linked one, else (with an empty username) its group's.
pub(crate) fn identity_of<'a>(d: &'a vault::Payload, p: &ProfileInput) -> Option<&'a Identity> {
    if !uses_login(p.protocol) {
        return None;
    }
    let id = match &p.identity_id {
        Some(id) => id.clone(),
        None if inherits_login(p.protocol) && p.username.trim().is_empty() => {
            inherited(d, p.group.as_deref(), |g| g.identity_id.clone())?
        }
        None => return None,
    };
    d.identities.iter().find(|i| i.id == id)
}

fn copy_login(p: &mut ProfileInput, i: &Identity) {
    p.username = i.username.clone();
    if p.protocol == Protocol::Ssh {
        p.auth = i.auth;
        p.key_path = i.key_path.clone();
        p.cert_path = i.cert_path.clone();
    }
}

/// The profile as a connection uses it: its identity's login, and empty fields filled from the group defaults.
pub(crate) fn resolve(d: &vault::Payload, mut p: ProfileInput) -> ProfileInput {
    let group = p.group.clone();
    let group = group.as_deref();
    if let Some(i) = identity_of(d, &p) {
        copy_login(&mut p, i);
    } else if inherits_login(p.protocol)
        && p.username.trim().is_empty()
        && let Some(u) = inherited(d, group, |g| g.username.clone())
    {
        p.username = u;
    }
    // A gateway replaces the jump host: the two cannot be combined
    if p.jump_profile_id.is_none() && !p.no_jump && p.rdp_gateway.is_none() {
        // A deleted or non-SSH jump host, or the profile itself, is skipped
        p.jump_profile_id = inherited(d, group, |g| g.jump_profile_id.clone()).filter(|j| {
            *j != p.id
                && d.profiles
                    .iter()
                    .any(|o| o.id == *j && o.protocol == Protocol::Ssh)
        });
    }
    if p.keepalive_secs.is_none() {
        p.keepalive_secs = inherited(d, group, |g| g.keepalive_secs);
    }
    p
}

/// The saved password a connection of profile `id` uses: its identity's while an identity is in effect (a profile copy
/// may belong to an earlier login and is never used), otherwise its own.
pub(crate) fn secret_of<'a>(d: &'a vault::Payload, id: &str) -> Option<&'a vault::Secret> {
    let p = d.profiles.iter().find(|p| p.id == id)?;
    match identity_of(d, p) {
        Some(i) => d.identity_secrets.get(&i.id),
        None => d.secrets.get(id),
    }
}

/// Copies identity `id`'s login and password into the profiles linked to it: what an older app version, which drops
/// the link, keeps using. Without a saved identity password the stored copies are left alone (unused while linked).
pub(crate) fn sync_identity(d: &mut vault::Payload, id: &str) {
    let Some(i) = d.identities.iter().find(|i| i.id == id).cloned() else {
        return;
    };
    let secret = d.identity_secrets.get(id).cloned();
    for p in d
        .profiles
        .iter_mut()
        .filter(|p| p.identity_id.as_deref() == Some(id))
    {
        copy_login(p, &i);
        if let Some(s) = &secret {
            d.secrets.insert(p.id.clone(), s.clone());
        }
    }
}

pub(crate) fn validate_identity(i: &mut Identity) -> CmdResult<()> {
    let bad = |s: &str, max: usize| s.chars().count() > max || s.chars().any(char::is_control);
    let path = |s: &mut Option<String>| -> CmdResult<()> {
        *s = s
            .take()
            .map(|k| k.trim().to_string())
            .filter(|k| !k.is_empty());
        if s.as_deref().is_some_and(|k| bad(k, 4096) || is_unc_path(k)) {
            return Err("err.profile.keyPath".into());
        }
        Ok(())
    };
    i.name = i.name.trim().to_string();
    i.username = i.username.trim().to_string();
    if i.id.is_empty() {
        i.id = uuid::Uuid::new_v4().to_string();
    } else if uuid::Uuid::parse_str(&i.id).is_err() {
        return Err("err.profile.invalidId".into());
    }
    if i.name.is_empty() || bad(&i.name, 100) {
        return Err("err.profile.name".into());
    }
    if i.username.is_empty() || bad(&i.username, 64) {
        return Err("err.profile.username".into());
    }
    path(&mut i.key_path)?;
    path(&mut i.cert_path)?;
    if i.auth != AuthMethod::Key {
        i.key_path = None;
        i.cert_path = None;
    } else if i.key_path.is_none() {
        return Err("err.profile.keyRequired".into());
    }
    Ok(())
}

/// Normalizes a group path and its defaults; false when nothing is set (the entry is dropped).
pub(crate) fn validate_group_defaults(
    group: &mut String,
    g: &mut GroupDefaults,
) -> CmdResult<bool> {
    let bad = |s: &str, max: usize| s.chars().count() > max || s.chars().any(char::is_control);
    *group = group_path(group);
    if group.is_empty() || bad(group, 100) {
        return Err("err.profile.group".into());
    }
    let some = |s: &mut Option<String>| {
        *s = s
            .take()
            .map(|x| x.trim().to_string())
            .filter(|x| !x.is_empty())
    };
    some(&mut g.username);
    some(&mut g.identity_id);
    some(&mut g.jump_profile_id);
    if g.username.as_deref().is_some_and(|u| bad(u, 64)) {
        return Err("err.profile.username".into());
    }
    if g.keepalive_secs
        .is_some_and(|s| s != 0 && !(5..=3600).contains(&s))
    {
        return Err("err.common.port".into());
    }
    Ok(*g != GroupDefaults::default())
}

fn sort(profiles: &mut [ProfileInput]) {
    profiles.sort_by_cached_key(|p| {
        (
            p.group.as_deref().unwrap_or("").to_lowercase(),
            p.name.to_lowercase(),
        )
    });
}

/// Another profile that uses `id` as its jump host.
fn jump_user<'a>(profiles: &'a [ProfileInput], id: &str) -> Option<&'a ProfileInput> {
    profiles
        .iter()
        .find(|o| o.id != id && o.jump_profile_id.as_deref() == Some(id))
}

pub(crate) const MAX_JUMP_HOPS: usize = 5;

/// ProxyJump rules: the jump profile must exist, must not form a cycle, and allows at most `MAX_JUMP_HOPS` hops.
pub(crate) fn check_jump(profiles: &[ProfileInput], p: &ProfileInput) -> CmdResult<()> {
    // Only SSH profiles can be jump hosts: one used as a jump host cannot switch to FTP/Telnet.
    if p.protocol != Protocol::Ssh
        && let Some(user) = jump_user(profiles, &p.id)
    {
        return Err(crate::err!("err.profile.jumpInUse", name = user.name));
    }
    let Some(mut cur_id) = p.jump_profile_id.as_deref() else {
        return Ok(());
    };
    if cur_id == p.id {
        return Err("err.profile.jumpSelf".into());
    }
    let mut visited = std::collections::HashSet::new();
    visited.insert(p.id.as_str());
    let mut depth = 0usize;
    loop {
        if !visited.insert(cur_id) {
            return Err("err.profile.jumpSelf".into());
        }
        // A non-SSH profile is not a usable jump host (the UI never offers one).
        let jump = profiles
            .iter()
            .find(|o| o.id == cur_id && o.protocol == Protocol::Ssh)
            .ok_or("err.profile.jumpNotFound")?;
        depth += 1;
        if depth > MAX_JUMP_HOPS {
            return Err(crate::err!("err.profile.jumpChained", name = jump.name));
        }
        match jump.jump_profile_id.as_deref() {
            Some(next_id) => cur_id = next_id,
            None => break,
        }
    }
    // Total depth limit and cycle check, including chains that use this profile as a jump
    for other in profiles.iter().filter(|o| o.id != p.id) {
        let mut seen = std::collections::HashSet::new();
        seen.insert(other.id.as_str());
        let mut next = other.jump_profile_id.as_deref();
        let mut d = 0usize;
        while let Some(id) = next {
            if !seen.insert(id) {
                return Err(crate::err!(
                    "err.profile.jumpInUseNoJump",
                    name = other.name
                ));
            }
            d += 1;
            if d > MAX_JUMP_HOPS {
                return Err(crate::err!(
                    "err.profile.jumpInUseNoJump",
                    name = other.name
                ));
            }
            next = if id == p.id {
                p.jump_profile_id.as_deref()
            } else {
                profiles
                    .iter()
                    .find(|o| o.id == id)
                    .and_then(|o| o.jump_profile_id.as_deref())
            };
        }
    }
    Ok(())
}

fn listed(d: &vault::Payload, profile: ProfileInput) -> Profile {
    let has_secret = secret_of(d, &profile.id).is_some();
    let has_totp = d.totp.contains_key(&profile.id);
    let has_proxy_secret = d.proxy_secrets.contains_key(&profile.id);
    let has_embedded_key = d.ssh_keys.contains_key(&profile.id);
    Profile {
        profile,
        has_secret,
        has_totp,
        has_proxy_secret,
        has_embedded_key,
    }
}

fn list(d: &vault::Payload) -> Vec<Profile> {
    let mut profiles = d.profiles.clone();
    sort(&mut profiles);
    profiles.into_iter().map(|p| listed(d, p)).collect()
}

/// What a saved password is sent to: the protocol (its TLS variants count as the same) and, for SSH, the login method (a
/// key's passphrase must not go out as the account password).
fn secret_use(p: &ProfileInput) -> (Protocol, Option<AuthMethod>) {
    match p.protocol {
        Protocol::Ssh => (Protocol::Ssh, Some(p.auth)),
        Protocol::Ftps | Protocol::Ftpes => (Protocol::Ftp, None),
        Protocol::WebDavs => (Protocol::WebDav, None),
        other => (other, None),
    }
}

/// `profile` must already be validated (see validate).
fn save(d: &mut vault::Payload, mut profile: ProfileInput) -> CmdResult<Profile> {
    check_jump(&d.profiles, &profile)?;
    // A link to a deleted identity (undo, restore from trash) or on a protocol without a login is dropped: the profile
    // keeps the copied login.
    if !uses_login(profile.protocol)
        || profile
            .identity_id
            .as_ref()
            .is_some_and(|id| !d.identities.iter().any(|i| &i.id == id))
    {
        profile.identity_id = None;
    }
    match d.profiles.iter_mut().find(|p| p.id == profile.id) {
        Some(existing) => {
            // A removed or changed proxy drops its saved password (it must not go to another proxy).
            let keep = existing
                .proxy
                .as_ref()
                .zip(profile.proxy.as_ref())
                .is_some_and(|(a, b)| same_proxy(a, b));
            if !keep {
                d.proxy_secrets.remove(&profile.id);
            }
            if secret_use(existing) != secret_use(&profile) {
                d.secrets.remove(&profile.id);
            }
            *existing = profile.clone();
        }
        None => d.profiles.push(profile.clone()),
    }
    if let Some(id) = profile.identity_id.clone() {
        sync_identity(d, &id);
        profile = d
            .profiles
            .iter()
            .find(|p| p.id == profile.id)
            .cloned()
            .unwrap_or(profile);
    }
    Ok(listed(d, profile))
}

/// Deletes an identity; the profiles using it (linked, or through a group) keep its login and password as their own.
fn delete_identity(d: &mut vault::Payload, id: &str) {
    let Some(i) = d.identities.iter().find(|i| i.id == id).cloned() else {
        return;
    };
    let users: Vec<String> = d
        .profiles
        .iter()
        .filter(|p| identity_of(d, p).is_some_and(|x| x.id == id))
        .map(|p| p.id.clone())
        .collect();
    let secret = d.identity_secrets.remove(id);
    for p in d.profiles.iter_mut().filter(|p| users.contains(&p.id)) {
        copy_login(p, &i);
        p.identity_id = None;
        if let Some(s) = &secret {
            d.secrets.insert(p.id.clone(), s.clone());
        }
    }
    for g in d.group_defaults.values_mut() {
        if g.identity_id.as_deref() == Some(id) {
            g.identity_id = None;
        }
    }
    d.group_defaults
        .retain(|_, g| *g != GroupDefaults::default());
    d.identities.retain(|x| x.id != id);
}

/// Moves the defaults of group `from` and its subgroups to `to` (rename), or drops them (`to` empty: group removed).
/// A group that already has defaults keeps them.
fn move_group_defaults(d: &mut vault::Payload, from: &str, to: &str) {
    let under = |k: &str| k == from || k.strip_prefix(from).is_some_and(|r| r.starts_with('/'));
    let keys: Vec<String> = d
        .group_defaults
        .keys()
        .filter(|k| under(k))
        .cloned()
        .collect();
    for k in keys {
        let Some(g) = d.group_defaults.remove(&k) else {
            continue;
        };
        if !to.is_empty() {
            d.group_defaults
                .entry(format!("{to}{}", &k[from.len()..]))
                .or_insert(g);
        }
    }
}

fn delete(d: &mut vault::Payload, id: &str) -> CmdResult<()> {
    if let Some(user) = jump_user(&d.profiles, id) {
        return Err(crate::err!("err.profile.jumpInUse", name = user.name));
    }
    let Some(i) = d.profiles.iter().position(|p| p.id == id) else {
        return Ok(());
    };
    let profile = d.profiles.remove(i);
    let now = vault::now_ms();
    d.trash.retain(|t| t.profile.id != id);
    d.trash.push(vault::TrashedProfile {
        profile,
        secret: d.secrets.remove(id),
        totp: d.totp.remove(id),
        proxy_secret: d.proxy_secrets.remove(id),
        ssh_key: d.ssh_keys.remove(id),
        deleted_at: now,
    });
    d.purge_trash(now);
    Ok(())
}

/// Puts a deleted profile back with its secrets, and its jump host if that is in the trash too; a jump host that is
/// gone for good or can no longer be one (now FTP, chain too long) is cleared.
fn restore(d: &mut vault::Payload, id: &str) -> CmdResult<Profile> {
    if d.profiles.iter().any(|p| p.id == id) {
        return Err("err.profile.exists".into());
    }
    let i = d
        .trash
        .iter()
        .rposition(|t| t.profile.id == id)
        .ok_or("err.profile.notFound")?;
    let t = d.trash.remove(i);
    let mut profile = t.profile.clone();
    // A jump host deleted after this profile comes back with it. Each step takes an entry out of the trash, so a
    // chain ends; if it cannot come back, the link is cleared below.
    if let Some(j) = profile.jump_profile_id.clone()
        && !d.profiles.iter().any(|p| p.id == j)
        && d.trash.iter().any(|t| t.profile.id == j)
    {
        let _ = restore(d, &j);
    }
    if check_jump(&d.profiles, &profile).is_err() {
        profile.jump_profile_id = None;
    }
    for (map, secret) in [
        (&mut d.secrets, &t.secret),
        (&mut d.totp, &t.totp),
        (&mut d.proxy_secrets, &t.proxy_secret),
    ] {
        if let Some(s) = secret {
            map.insert(id.to_string(), s.clone());
        }
    }
    if let Some(k) = &t.ssh_key {
        d.ssh_keys.insert(id.to_string(), k.clone());
    }
    save(d, profile)
}

#[tauri::command(async)]
pub fn totp_set(profile_id: String, secret: String) -> CmdResult<()> {
    let secret = Zeroizing::new(secret);
    let parsed = crate::totp::parse_secret(&secret)?;
    vault::update(|d| {
        if !d.profiles.iter().any(|p| p.id == profile_id) {
            return Err("err.profile.notFound".into());
        }
        d.totp.insert(profile_id, vault::Secret(parsed.to_string()));
        Ok(())
    })
}

#[tauri::command(async)]
pub fn totp_clear(profile_id: String) -> CmdResult<()> {
    vault::update(|d| {
        d.totp.remove(&profile_id);
        Ok(())
    })
}

#[tauri::command(async)]
pub fn totp_code(profile_id: String) -> CmdResult<crate::totp::TotpCode> {
    vault::read(|d| {
        let s = d.totp.get(&profile_id).ok_or("err.totp.notFound")?;
        crate::totp::generate_now(s.0.as_str())
    })
}

/// SOCKS5 (RFC 1929) allows 1–255 bytes; a password needs a proxy username.
#[tauri::command(async)]
pub fn proxy_secret_set(profile_id: String, secret: String) -> CmdResult<()> {
    let secret = Zeroizing::new(secret);
    vault::update(|d| put_proxy_secret(d, profile_id, &secret, None))
}

/// For ssh.rs: a password typed at connect time is saved only if it was typed for the profile's own proxy.
pub(crate) fn proxy_secret_save_typed(
    profile_id: String,
    secret: &str,
    typed_for: &ProxyConfig,
) -> CmdResult<()> {
    vault::update(|d| put_proxy_secret(d, profile_id, secret, Some(typed_for)))
}

fn put_proxy_secret(
    d: &mut vault::Payload,
    profile_id: String,
    secret: &str,
    typed_for: Option<&ProxyConfig>,
) -> CmdResult<()> {
    if !(1..=255).contains(&secret.len()) {
        return Err("err.profile.proxyPassword".into());
    }
    let p = d
        .profiles
        .iter()
        .find(|p| p.id == profile_id)
        .ok_or("err.profile.notFound")?;
    let own = p.proxy.as_ref().filter(|x| x.username.is_some());
    if !own.is_some_and(|own| typed_for.is_none_or(|t| same_proxy(own, t))) {
        return Err("err.profile.proxyPassword".into());
    }
    d.proxy_secrets
        .insert(profile_id, vault::Secret(secret.to_string()));
    Ok(())
}

#[tauri::command(async)]
pub fn proxy_secret_clear(profile_id: String) -> CmdResult<()> {
    vault::update(|d| {
        d.proxy_secrets.remove(&profile_id);
        Ok(())
    })
}

/// For ssh.rs: the saved proxy password only if `proxy` is the profile's own proxy (a compromised frontend
/// must not send it to another host).
pub(crate) fn proxy_secret(id: &str, proxy: &ProxyConfig) -> CmdResult<Option<Zeroizing<String>>> {
    vault::read(|d| Ok(owned_proxy_secret(d, id, proxy)))
}

fn owned_proxy_secret(
    d: &vault::Payload,
    id: &str,
    proxy: &ProxyConfig,
) -> Option<Zeroizing<String>> {
    let owned = d
        .profiles
        .iter()
        .find(|p| p.id == id)
        .and_then(|p| p.proxy.as_ref())
        .is_some_and(|own| same_proxy(own, proxy));
    owned
        .then(|| d.proxy_secrets.get(id))
        .flatten()
        .map(|s| Zeroizing::new(s.0.clone()))
}

#[tauri::command(async)]
pub fn profiles_list() -> CmdResult<Vec<Profile>> {
    vault::read(|d| Ok(list(d)))
}

#[tauri::command(async)]
pub fn profile_save(mut profile: ProfileInput, embedded_key: Option<String>) -> CmdResult<Profile> {
    let embedded_key = embedded_key.map(Zeroizing::new);
    if let Some(ref key) = embedded_key {
        crate::secrets::validate_ssh_key(key)?;
    }
    vault::update(|d| {
        let has_embedded_key = embedded_key.is_some()
            || (!profile.id.is_empty() && d.ssh_keys.contains_key(&profile.id));
        validate_with_embedded_key(&mut profile, has_embedded_key)?;
        let mut saved = save(d, profile)?;
        if let Some(key) = embedded_key {
            d.ssh_keys
                .insert(saved.profile.id.clone(), vault::Secret(key.to_string()));
            saved.has_embedded_key = true;
        }
        Ok(saved)
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportItem {
    profile: ProfileInput,
    secret: Option<String>,
    /// Index of the earlier item that is its jump host
    jump_item: Option<usize>,
}

/// Saves imported sessions with one vault write. Per item, in order: the new profile's id, or why it was not saved (the
/// others still are).
#[tauri::command(async)]
pub fn profiles_import(items: Vec<ImportItem>) -> CmdResult<Vec<CmdResult<String>>> {
    vault::update(|d| Ok(import(d, items)))
}

fn import(d: &mut vault::Payload, items: Vec<ImportItem>) -> Vec<CmdResult<String>> {
    let mut results: Vec<CmdResult<String>> = Vec::with_capacity(items.len());
    for mut item in items {
        let secret = item.secret.map(Zeroizing::new);
        if let Some(Ok(id)) = item.jump_item.and_then(|i| results.get(i)) {
            item.profile.jump_profile_id = Some(id.clone());
        }
        let saved = validate(&mut item.profile).and_then(|()| save(d, item.profile));
        results.push(saved.and_then(|saved| {
            if let Some(secret) = secret {
                secrets::insert(d, &saved.profile.id, &secret)?;
            }
            Ok(saved.profile.id)
        }));
    }
    results
}

/// Moves the profile and its saved secrets to the vault trash (see profile_restore).
#[tauri::command(async)]
pub fn profile_delete(id: String) -> CmdResult<()> {
    vault::update(|d| delete(d, &id))
}

#[tauri::command(async)]
pub fn profile_restore(id: String) -> CmdResult<Profile> {
    vault::update(|d| restore(d, &id))
}

/// Ids of the deleted profiles that can still be restored (no secrets, no profile data).
#[tauri::command(async)]
pub fn profile_trash_ids() -> CmdResult<Vec<String>> {
    vault::read(|d| Ok(d.trash.iter().map(|t| t.profile.id.clone()).collect()))
}

/// Permanently drops deleted profiles and their secrets.
#[tauri::command(async)]
pub fn trash_empty() -> CmdResult<()> {
    if vault::read(|d| Ok(d.trash.is_empty()))? {
        return Ok(());
    }
    vault::update(|d| {
        d.trash.clear();
        Ok(())
    })
}

#[tauri::command(async)]
pub fn secret_set(profile_id: String, secret: String) -> CmdResult<()> {
    let secret = Zeroizing::new(secret);
    secrets::set(&profile_id, &secret)
}

#[tauri::command(async)]
pub fn secret_clear(profile_id: String) -> CmdResult<()> {
    secrets::clear(&profile_id)
}

/// For connections: the vault profile by id as it connects (linked identity and group defaults applied).
pub fn get(id: &str) -> CmdResult<ProfileInput> {
    vault::read(|d| {
        d.profiles
            .iter()
            .find(|p| p.id == id)
            .cloned()
            .map(|p| resolve(d, p))
            .ok_or_else(|| "err.profile.notFound".into())
    })
}

fn listed_identity(d: &vault::Payload, identity: Identity) -> ListedIdentity {
    let has_secret = d.identity_secrets.contains_key(&identity.id);
    ListedIdentity {
        identity,
        has_secret,
    }
}

/// Saved identities (no passwords) and group defaults.
#[tauri::command(async)]
pub fn credentials_list() -> CmdResult<Credentials> {
    vault::read(|d| {
        Ok(Credentials {
            identities: d
                .identities
                .iter()
                .map(|i| listed_identity(d, i.clone()))
                .collect(),
            group_defaults: d.group_defaults.clone(),
        })
    })
}

/// Creates (empty id) or updates an identity and the profiles linked to it. `secret`: None keeps the saved password,
/// an empty one deletes it (and its copies in the linked profiles).
#[tauri::command(async)]
pub fn identity_save(mut identity: Identity, secret: Option<String>) -> CmdResult<ListedIdentity> {
    let secret = secret.map(Zeroizing::new);
    validate_identity(&mut identity)?;
    vault::update(|d| save_identity(d, identity, secret.as_deref().map(String::as_str)))
}

/// `identity` must already be validated (see validate_identity).
fn save_identity(
    d: &mut vault::Payload,
    identity: Identity,
    secret: Option<&str>,
) -> CmdResult<ListedIdentity> {
    let full = d.identities.len() >= MAX_IDENTITIES;
    match d.identities.iter_mut().find(|i| i.id == identity.id) {
        Some(existing) => *existing = identity.clone(),
        None if full => return Err("err.fs.tooBig".into()),
        None => d.identities.push(identity.clone()),
    }
    match secret {
        Some("") => {
            if d.identity_secrets.remove(&identity.id).is_some() {
                let ids: Vec<String> = d
                    .profiles
                    .iter()
                    .filter(|p| {
                        p.identity_id.as_deref() == Some(identity.id.as_str())
                            || identity_of(d, p).is_some_and(|i| i.id == identity.id)
                    })
                    .map(|p| p.id.clone())
                    .collect();
                for id in ids {
                    d.secrets.remove(&id);
                }
            }
        }
        Some(s) => {
            d.identity_secrets
                .insert(identity.id.clone(), vault::Secret(s.to_string()));
        }
        None => {}
    }
    sync_identity(d, &identity.id);
    Ok(listed_identity(d, identity))
}

#[tauri::command(async)]
pub fn identity_delete(id: String) -> CmdResult<()> {
    vault::update(|d| {
        delete_identity(d, &id);
        Ok(())
    })
}

/// Sets a group's defaults (all empty: removes them). A linked identity and jump host must exist.
#[tauri::command(async)]
pub fn group_defaults_set(mut group: String, mut defaults: GroupDefaults) -> CmdResult<()> {
    let keep = validate_group_defaults(&mut group, &mut defaults)?;
    vault::update(|d| set_group_defaults(d, group, defaults, keep))
}

fn set_group_defaults(
    d: &mut vault::Payload,
    group: String,
    defaults: GroupDefaults,
    keep: bool,
) -> CmdResult<()> {
    if defaults
        .identity_id
        .as_ref()
        .is_some_and(|id| !d.identities.iter().any(|i| &i.id == id))
    {
        return Err("err.profile.notFound".into());
    }
    if defaults.jump_profile_id.as_ref().is_some_and(|id| {
        !d.profiles
            .iter()
            .any(|p| &p.id == id && p.protocol == Protocol::Ssh)
    }) {
        return Err("err.profile.jumpNotFound".into());
    }
    if !keep {
        d.group_defaults.remove(&group);
    } else if d.group_defaults.contains_key(&group) || d.group_defaults.len() < MAX_GROUP_DEFAULTS {
        d.group_defaults.insert(group, defaults);
    } else {
        return Err("err.fs.tooBig".into());
    }
    Ok(())
}

/// After a group rename (`to` = new path) or removal (`to` empty).
#[tauri::command(async)]
pub fn group_defaults_move(from: String, to: String) -> CmdResult<()> {
    if to.chars().count() > 100 || to.chars().any(char::is_control) {
        return Err("err.profile.group".into());
    }
    vault::update(|d| {
        move_group_defaults(d, &from, &to);
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn input() -> ProfileInput {
        ProfileInput {
            id: String::new(),
            name: " Server ".into(),
            group: Some("  ".into()),
            host: "example.com".into(),
            port: 22,
            username: "root".into(),
            auth: AuthMethod::Password,
            key_path: None,
            jump_profile_id: None,
            no_jump: false,
            color: None,
            favorite: false,
            startup_command: None,
            tunnels: Vec::new(),
            forward_agent: false,
            forward_x11: false,
            forward_x11_trusted: false,
            keepalive_secs: None,
            protocol: Protocol::Ssh,
            cert_path: None,
            proxy: None,
            proxy_command: None,
            compression: false,
            conservative_sftp: false,
            sftp_lanes: None,
            ftp_active: false,
            ftp_latin1: false,
            auto_log: false,
            follow_cwd: false,
            tags: Vec::new(),
            notes: String::new(),
            serial: None,
            telnet: None,
            expect_rules: Vec::new(),
            s3: None,
            webdav_path: None,
            rdp_domain: None,
            rdp_width: None,
            rdp_height: None,
            rdp_scale_factor: None,
            rdp_quality: None,
            rdp_security: None,
            rdp_legacy_tls: None,
            rdp_gateway: None,
            rdp_printers: None,
            rdp_smartcards: None,
            rdp_admin_session: None,
            rdp_start_program: None,
            rdp_load_balance_info: None,
            rdp_clipboard: None,
            rdp_keyboard_layout: None,
            rdp_auto_reconnect: None,
            rdp_multi_monitor: None,
            rdp_view_only: None,
            vnc_tls: None,
            rdp_engine: None,
            rdp_audio: None,
            rdp_microphone: None,
            rdp_shared_folder: None,
            wol_mac: None,
            identity_id: None,
            max_transfers: None,
            ai_access: None,
            ai_notes: String::new(),
        }
    }

    #[test]
    fn validate_serial_profile() {
        let mut p = input();
        p.protocol = Protocol::Serial;
        p.host = "/dev/ttyUSB0".into();
        p.port = 0;
        p.username = String::new();
        p.serial = Some(SerialProfileConfig {
            baud: 9600,
            ..SerialProfileConfig::default()
        });
        validate(&mut p).unwrap();
        assert_eq!(p.host, "/dev/ttyUSB0");
        assert_eq!(p.serial.unwrap().baud, 9600);
        assert_eq!(p.port, 1);

        p.serial.as_mut().unwrap().baud = 0;
        assert_eq!(validate(&mut p).unwrap_err(), "err.serial.invalidBaud");
        p.serial.as_mut().unwrap().baud = 115_200;
        p.serial.as_mut().unwrap().data_bits = 9;
        assert_eq!(validate(&mut p).unwrap_err(), "err.serial.invalidSettings");
        p.serial.as_mut().unwrap().data_bits = 8;
        p.serial.as_mut().unwrap().stop_bits = 3;
        assert_eq!(validate(&mut p).unwrap_err(), "err.serial.invalidSettings");
        p.serial.as_mut().unwrap().stop_bits = 1;
        p.host = "   ".into();
        assert_eq!(validate(&mut p).unwrap_err(), "err.serial.invalidPort");
    }

    #[test]
    fn validate_expect_rules_bounds() {
        let mut p = input();
        p.expect_rules = (0..11)
            .map(|i| ExpectRule {
                pattern: format!("p{i}"),
                send: "ok\\r".into(),
                once: true,
            })
            .collect();
        assert!(validate(&mut p).is_err());

        p.expect_rules = vec![ExpectRule {
            pattern: "   ".into(),
            send: "ok".into(),
            once: true,
        }];
        assert!(validate(&mut p).is_err());

        p.expect_rules = vec![ExpectRule {
            pattern: "Password:".into(),
            send: "x".repeat(501),
            once: true,
        }];
        assert!(validate(&mut p).is_err());

        p.expect_rules = vec![ExpectRule {
            pattern: "  Password:  ".into(),
            send: "enable\\r".into(),
            once: true,
        }];
        validate(&mut p).unwrap();
        assert_eq!(p.expect_rules[0].pattern, "Password:");
    }

    #[test]
    fn validate_accepts_and_normalizes() {
        let mut p = input();
        validate(&mut p).unwrap();
        assert!(uuid::Uuid::parse_str(&p.id).is_ok());
        assert_eq!(p.name, "Server");
        assert_eq!(p.group, None);
    }

    #[test]
    fn validate_rejects_bad_input() {
        let cases: Vec<fn(&mut ProfileInput)> = vec![
            |p| p.name = "".into(),
            |p| p.name = "a".repeat(101),
            |p| p.host = "bad host".into(),
            |p| p.host = "a\nb".into(),
            |p| p.host = "a,b".into(),
            |p| p.host = "user@host".into(),
            |p| p.host = "[::1]".into(),
            |p| p.host = "host#1".into(),
            |p| p.host = "host*".into(),
            |p| p.host = "host?1".into(),
            |p| p.host = "host!1".into(),
            |p| p.host = "host/path".into(),
            |p| p.host = "host\\path".into(),
            |p| p.host = "a".repeat(254),
            |p| p.port = 0,
            |p| p.username = "".into(),
            |p| p.username = "a\u{0}".into(),
            |p| p.username = "a".repeat(65),
            |p| p.group = Some("g".repeat(101)),
            |p| p.auth = AuthMethod::Key,
            |p| p.id = "not-a-uuid".into(),
        ];
        for (i, mutate) in cases.into_iter().enumerate() {
            let mut p = input();
            mutate(&mut p);
            assert!(
                validate(&mut p).is_err(),
                "case {i} should have been rejected"
            );
        }
    }

    #[test]
    fn load_legacy_missing_and_corrupt() {
        let dir = std::env::temp_dir().join(format!("xaxa-test-{}", uuid::Uuid::new_v4()));
        let path = dir.join("profiles.json");
        assert!(load_legacy(&path).unwrap().is_empty());
        fs::create_dir_all(&dir).unwrap();
        fs::write(&path, b"{not json").unwrap();
        assert!(load_legacy(&path).is_err());
        fs::remove_dir_all(&dir).unwrap();
    }

    fn valid(name: &str) -> ProfileInput {
        let mut p = input();
        p.name = name.into();
        validate(&mut p).unwrap();
        p
    }

    #[test]
    fn jump_rules() {
        let (jump, mut target) = (valid("Jump"), valid("Target"));
        let mut list = vec![jump.clone()];

        target.jump_profile_id = Some(jump.id.clone());
        check_jump(&list, &target).unwrap();

        let mut own = jump.clone();
        own.jump_profile_id = Some(jump.id.clone());
        assert_eq!(check_jump(&list, &own).unwrap_err(), "err.profile.jumpSelf");

        target.jump_profile_id = Some(uuid::Uuid::new_v4().to_string());
        assert_eq!(
            check_jump(&list, &target).unwrap_err(),
            "err.profile.jumpNotFound"
        );

        // Multi-hop: chains of 2-5 hops are valid; cycles and depth >5 are rejected.
        let other = valid("Other");
        let mut nested_jump = jump.clone();
        nested_jump.jump_profile_id = Some(other.id.clone());
        list = vec![nested_jump.clone(), other.clone()];
        target.jump_profile_id = Some(jump.id.clone());
        check_jump(&list, &target).unwrap();

        // A cycle is rejected: other -> target -> jump -> other
        let mut cycle_other = other.clone();
        cycle_other.jump_profile_id = Some(target.id.clone());
        list = vec![nested_jump, target.clone(), other.clone()];
        assert!(check_jump(&list, &cycle_other).is_err());

        // Delete guard (profile_delete uses the same check).
        assert_eq!(jump_user(&list, &jump.id).unwrap().name, "Target");
        assert!(jump_user(&list, &target.id).is_none());
    }

    #[test]
    fn jump_host_must_be_ssh() {
        let (mut jump, mut target) = (valid("Jump"), valid("Target"));
        jump.protocol = Protocol::Ftp;
        target.jump_profile_id = Some(jump.id.clone());
        assert_eq!(
            check_jump(std::slice::from_ref(&jump), &target).unwrap_err(),
            "err.profile.jumpNotFound"
        );
        // An SSH jump host in use cannot be switched to another protocol.
        jump.protocol = Protocol::Ssh;
        let list = vec![jump.clone(), target];
        check_jump(&list, &jump).unwrap();
        jump.protocol = Protocol::Telnet;
        assert!(
            check_jump(&list, &jump)
                .unwrap_err()
                .starts_with("err.profile.jumpInUse")
        );
    }

    #[test]
    fn jump_hop_limit() {
        // hops[0] connects directly; each one jumps from the previous one.
        let mut hops: Vec<ProfileInput> = Vec::new();
        for i in 0..=MAX_JUMP_HOPS {
            let mut p = valid(&format!("Jump {i}"));
            p.jump_profile_id = hops.last().map(|h| h.id.clone());
            hops.push(p);
        }
        let mut target = valid("Target");
        target.jump_profile_id = Some(hops[MAX_JUMP_HOPS - 1].id.clone());
        check_jump(&hops, &target).unwrap();
        target.jump_profile_id = Some(hops[MAX_JUMP_HOPS].id.clone());
        assert!(
            check_jump(&hops, &target)
                .unwrap_err()
                .starts_with("err.profile.jumpChained")
        );
    }

    #[test]
    fn validate_normalizes_empty_jump() {
        let mut p = input();
        p.jump_profile_id = Some(String::new());
        validate(&mut p).unwrap();
        assert_eq!(p.jump_profile_id, None);
    }

    #[test]
    fn json_shape_matches_api() {
        let mut p = input();
        validate(&mut p).unwrap();
        let v = serde_json::to_value(Profile {
            profile: p,
            has_secret: true,
            has_totp: false,
            has_proxy_secret: false,
            has_embedded_key: false,
        })
        .unwrap();
        assert_eq!(v["auth"], "password");
        assert_eq!(v["hasSecret"], true);
        // Like hasTotp: only sent when true
        assert!(v.get("hasProxySecret").is_none());
        assert!(v.get("keyPath").is_some());
        let keys: Vec<_> = v.as_object().unwrap().keys().cloned().collect();
        let mut want = [
            "auth",
            "autoLog",
            "certPath",
            "color",
            "compression",
            "conservativeSftp",
            "favorite",
            "followCwd",
            "forwardAgent",
            "forwardX11",
            "forwardX11Trusted",
            "ftpActive",
            "ftpLatin1",
            "group",
            "hasSecret",
            "host",
            "id",
            "jumpProfileId",
            "keepaliveSecs",
            "keyPath",
            "name",
            "notes",
            "port",
            "protocol",
            "proxy",
            "startupCommand",
            "tags",
            "tunnels",
            "username",
        ];
        want.sort();
        assert_eq!(keys, want);
    }

    /// src/lib/api.ts: ProfileInput = Omit<Profile, "hasSecret">; the UI may also send a full Profile.
    #[test]
    fn deserializes_frontend_json() {
        let base = serde_json::json!({
            "id": "", "name": "Web", "group": "Work", "host": "web.example", "port": 2222, "username": "root",
            "auth": "key", "keyPath": "/home/u/.ssh/id", "jumpProfileId": null
        });
        let p: ProfileInput = serde_json::from_value(base.clone()).unwrap();
        assert_eq!(
            (p.auth, p.port, p.key_path.as_deref()),
            (AuthMethod::Key, 2222, Some("/home/u/.ssh/id"))
        );
        assert_eq!(p.jump_profile_id, None);
        // Old vaults without the X11 fields: forwarding stays off
        assert!(!p.forward_x11 && !p.forward_x11_trusted);
        // Vaults and backups written before autoLog existed load with it off.
        assert!(!p.ftp_active && !p.auto_log && !p.follow_cwd);

        let mut extra = base.clone();
        extra["hasSecret"] = true.into();
        extra["jumpProfileId"] = "j".into();
        extra["ftpActive"] = true.into();
        extra["forwardX11"] = true.into();
        extra["forwardX11Trusted"] = true.into();
        extra["autoLog"] = true.into();
        extra["followCwd"] = true.into();
        let p: ProfileInput = serde_json::from_value(extra).unwrap();
        assert_eq!(p.jump_profile_id.as_deref(), Some("j"));
        assert!(p.ftp_active && p.auto_log);
        assert!(p.forward_x11 && p.forward_x11_trusted);
        assert_eq!(serde_json::to_value(&p).unwrap()["autoLog"], true);
        assert!(p.follow_cwd);
        assert_eq!(serde_json::to_value(&p).unwrap()["followCwd"], true);

        let mut old = base.clone();
        old.as_object_mut().unwrap().remove("jumpProfileId");
        assert_eq!(
            serde_json::from_value::<ProfileInput>(old)
                .unwrap()
                .jump_profile_id,
            None
        );

        for auth in ["password", "key", "agent"] {
            let mut v = base.clone();
            v["auth"] = auth.into();
            let p: ProfileInput = serde_json::from_value(v).unwrap();
            assert_eq!(serde_json::to_value(p.auth).unwrap(), auth);
        }
        for (field, bad) in [
            ("auth", serde_json::json!("Password")),
            ("port", 70000.into()),
            ("port", (-1).into()),
            ("host", serde_json::Value::Null),
        ] {
            let mut v = base.clone();
            v[field] = bad;
            assert!(
                serde_json::from_value::<ProfileInput>(v).is_err(),
                "{field}"
            );
        }
    }

    #[test]
    fn validate_edges() {
        let mut p = input();
        p.group = Some(" Group ".into());
        p.key_path = Some("  ".into());
        p.name = "a".repeat(100);
        p.host = "h".repeat(253);
        p.username = "u".repeat(64);
        p.port = 65535;
        validate(&mut p).unwrap();
        assert_eq!(
            (p.group.as_deref(), p.key_path.as_deref()),
            (Some("Group"), None)
        );

        // An existing valid id is kept.
        let id = uuid::Uuid::new_v4().to_string();
        let mut q = input();
        q.id = id.clone();
        validate(&mut q).unwrap();
        assert_eq!(q.id, id);

        let mut agent = input();
        agent.auth = AuthMethod::Agent;
        validate(&mut agent).unwrap();
        let mut key = input();
        key.auth = AuthMethod::Key;
        key.key_path = Some("~/.ssh/id".into());
        validate(&mut key).unwrap();

        let cases: Vec<fn(&mut ProfileInput)> = vec![
            |p| p.name = "  ".into(),
            |p| p.name = "a\tb".into(),
            |p| p.host = "".into(),
            |p| p.host = "a\tb".into(),
            |p| p.group = Some("a\nb".into()),
            |p| p.key_path = Some("/a\u{7}".into()),
            |p| {
                p.auth = AuthMethod::Key;
                p.key_path = Some(" ".into());
            },
        ];
        for (i, mutate) in cases.into_iter().enumerate() {
            let mut p = input();
            mutate(&mut p);
            assert!(
                validate(&mut p).is_err(),
                "case {i} should have been rejected"
            );
        }
    }

    #[test]
    fn save_list_delete() {
        let mut d = vault::Payload::empty();
        let a = valid("b-server");
        let mut b = valid("A-server");
        b.group = Some("Z".into());
        let c = valid("C");
        for p in [a.clone(), b.clone(), c.clone()] {
            assert!(!save(&mut d, p).unwrap().has_secret);
        }
        d.secrets.insert(a.id.clone(), vault::Secret("s".into()));

        // Updates happen in place; id and password are kept.
        let mut renamed = a.clone();
        renamed.name = "a-new".into();
        let saved = save(&mut d, renamed).unwrap();
        assert!(saved.has_secret);
        assert_eq!(d.profiles.len(), 3);

        // Ungrouped first, then by group and name (case-insensitive).
        let names: Vec<_> = list(&d).iter().map(|p| p.profile.name.clone()).collect();
        assert_eq!(names, ["a-new", "C", "A-server"]);
        assert_eq!(list(&d).iter().filter(|p| p.has_secret).count(), 1);

        // Delete also removes the password and TOTP secret; deleting a missing id is not an error.
        d.totp
            .insert(a.id.clone(), vault::Secret("JBSWY3DPEHPK3PXP".into()));
        delete(&mut d, &a.id).unwrap();
        assert!(d.secrets.is_empty());
        assert!(d.totp.is_empty());
        assert_eq!(d.profiles.len(), 2);
        delete(&mut d, "missing").unwrap();
        assert_eq!(d.profiles.len(), 2);
    }

    #[test]
    fn import_links_jump_hosts_saves_passwords_and_skips_only_invalid_sessions() {
        let item = |name: &str,
                    host: &str,
                    secret: Option<&str>,
                    jump: Option<usize>|
         -> ImportItem {
            serde_json::from_value(serde_json::json!({
                "profile": { "id": "", "name": name, "group": null, "host": host, "port": 22, "username": "u",
                    "auth": "password", "keyPath": null },
                "secret": secret, "jumpItem": jump
            }))
            .unwrap()
        };
        let mut d = vault::Payload::empty();
        let results = import(
            &mut d,
            vec![
                item("bastion", "b.example.com", Some("pw-1"), None),
                item("bad", "", Some("pw-2"), None),
                item("app", "192.0.2.9", None, Some(0)),
                // Its jump host was not saved: imported without the link
                item("db", "192.0.2.10", None, Some(1)),
            ],
        );
        assert!(results[1].is_err());
        let ids: Vec<&str> = [0, 2, 3].map(|i| results[i].as_deref().unwrap()).into();
        let saved: Vec<_> = d
            .profiles
            .iter()
            .map(|p| (p.id.as_str(), p.name.as_str(), p.jump_profile_id.as_deref()))
            .collect();
        assert_eq!(
            saved,
            [
                (ids[0], "bastion", None),
                (ids[1], "app", Some(ids[0])),
                (ids[2], "db", None)
            ]
        );
        assert_eq!(d.secrets.len(), 1);
        assert_eq!(d.secrets[ids[0]].0, "pw-1");
    }

    #[test]
    fn delete_moves_to_trash_and_restore_brings_secrets_back() {
        let mut d = vault::Payload::empty();
        let jump = valid("Jump");
        let mut p = valid("P");
        p.jump_profile_id = Some(jump.id.clone());
        p.proxy = Some(ProxyConfig {
            kind: ProxyKind::Http,
            host: "proxy.example.com".into(),
            port: 8080,
            username: Some("alice".into()),
        });
        save(&mut d, jump.clone()).unwrap();
        save(&mut d, p.clone()).unwrap();
        d.secrets.insert(p.id.clone(), vault::Secret("pw".into()));
        d.totp
            .insert(p.id.clone(), vault::Secret("JBSWY3DPEHPK3PXP".into()));
        d.proxy_secrets
            .insert(p.id.clone(), vault::Secret("proxy-pw".into()));
        d.ssh_keys
            .insert(p.id.clone(), vault::Secret("embedded-key-pem".into()));

        delete(&mut d, &p.id).unwrap();
        assert!(
            d.secrets.is_empty()
                && d.totp.is_empty()
                && d.proxy_secrets.is_empty()
                && d.ssh_keys.is_empty()
        );
        assert_eq!(d.trash.len(), 1);
        assert_eq!(
            restore(&mut d, "missing").err().unwrap(),
            "err.profile.notFound"
        );

        // The jump host was deleted after the profile: restoring the profile brings it back and keeps the link.
        delete(&mut d, &jump.id).unwrap();
        let back = restore(&mut d, &p.id).unwrap();
        assert!(back.has_secret && back.has_totp && back.has_proxy_secret && back.has_embedded_key);
        assert_eq!(back.profile.jump_profile_id, Some(jump.id.clone()));
        assert!(d.profiles.iter().any(|x| x.id == jump.id));
        assert_eq!(d.secrets[&p.id].0, "pw");
        assert_eq!(d.totp[&p.id].0, "JBSWY3DPEHPK3PXP");
        assert_eq!(d.proxy_secrets[&p.id].0, "proxy-pw");
        assert_eq!(d.ssh_keys[&p.id].0, "embedded-key-pem");
        assert!(d.trash.is_empty());

        // Key-auth profile without key_path is allowed when an embedded key is present.
        let mut embedded_profile = input();
        embedded_profile.auth = AuthMethod::Key;
        embedded_profile.key_path = None;
        assert_eq!(
            validate_with_embedded_key(&mut embedded_profile, false).unwrap_err(),
            "err.profile.keyRequired"
        );
        validate_with_embedded_key(&mut embedded_profile, true).unwrap();

        // The jump host is gone for good (purged from the trash): the link is cleared.
        delete(&mut d, &p.id).unwrap();
        delete(&mut d, &jump.id).unwrap();
        d.trash.retain(|t| t.profile.id != jump.id);
        let back = restore(&mut d, &p.id).unwrap();
        assert_eq!(back.profile.jump_profile_id, None);

        // The jump host is an FTP server now: the profile comes back without the link instead of staying in the trash.
        save(&mut d, jump.clone()).unwrap();
        let mut linked = back.profile.clone();
        linked.jump_profile_id = Some(jump.id.clone());
        save(&mut d, linked).unwrap();
        delete(&mut d, &p.id).unwrap();
        let mut ftp = jump.clone();
        ftp.protocol = Protocol::Ftp;
        save(&mut d, ftp).unwrap();
        let back = restore(&mut d, &p.id).unwrap();
        assert_eq!(back.profile.jump_profile_id, None);
        assert!(back.has_secret);

        // Restoring an id that exists again fails and keeps the trash entry.
        save(&mut d, jump.clone()).unwrap();
        delete(&mut d, &jump.id).unwrap();
        save(&mut d, jump.clone()).unwrap();
        assert_eq!(
            restore(&mut d, &jump.id).err().unwrap(),
            "err.profile.exists"
        );
        assert_eq!(d.trash.len(), 1);
    }

    #[test]
    fn trash_is_capped_by_count_and_age() {
        let mut d = vault::Payload::empty();
        for i in 0..vault::TRASH_MAX + 5 {
            let p = valid(&format!("P{i}"));
            save(&mut d, p.clone()).unwrap();
            delete(&mut d, &p.id).unwrap();
        }
        assert_eq!(d.trash.len(), vault::TRASH_MAX);
        assert_eq!(d.trash[0].profile.name, "P5", "the oldest entries go first");

        d.trash[0].deleted_at = vault::now_ms() - vault::TRASH_MAX_AGE_MS - 1;
        let p = valid("New");
        save(&mut d, p.clone()).unwrap();
        delete(&mut d, &p.id).unwrap();
        assert_eq!(d.trash.len(), vault::TRASH_MAX);
        assert!(d.trash.iter().all(|t| t.profile.name != "P5"));
    }

    #[test]
    fn a_saved_password_is_dropped_when_its_use_changes() {
        let mut d = vault::Payload::empty();
        let p = valid("P");
        let mut after = |change: fn(&mut ProfileInput)| {
            save(&mut d, p.clone()).unwrap();
            d.secrets
                .insert(p.id.clone(), vault::Secret("s3cret".into()));
            let mut changed = p.clone();
            change(&mut changed);
            save(&mut d, changed).unwrap().has_secret
        };
        assert!(after(|p| p.name = "Renamed".into()));
        assert!(after(|p| p.host = "198.51.100.7".into()));
        assert!(!after(|p| {
            p.auth = AuthMethod::Key;
            p.key_path = Some("/k".into());
        }));
        assert!(!after(|p| p.protocol = Protocol::Ftp));

        // Turning TLS on or off keeps the account and its password
        let mut ftp = p.clone();
        ftp.protocol = Protocol::Ftp;
        save(&mut d, ftp.clone()).unwrap();
        d.secrets
            .insert(p.id.clone(), vault::Secret("s3cret".into()));
        ftp.protocol = Protocol::Ftpes;
        assert!(save(&mut d, ftp).unwrap().has_secret);
    }

    #[test]
    fn a_direct_or_gateway_profile_does_not_inherit_the_group_jump() {
        let mut d = vault::Payload::empty();
        let jump = valid("Jump");
        save(&mut d, jump.clone()).unwrap();
        d.group_defaults.insert(
            "G".into(),
            GroupDefaults {
                jump_profile_id: Some(jump.id.clone()),
                ..Default::default()
            },
        );
        let mut p = valid("P");
        p.group = Some("G".into());
        assert_eq!(resolve(&d, p.clone()).jump_profile_id, Some(jump.id));
        let mut direct = p.clone();
        direct.no_jump = true;
        assert_eq!(resolve(&d, direct).jump_profile_id, None);
        p.protocol = Protocol::Rdp;
        p.rdp_gateway = Some("gw.example.com".into());
        assert_eq!(resolve(&d, p).jump_profile_id, None);
    }

    #[test]
    fn proxy_secret_follows_the_proxy() {
        let mut d = vault::Payload::empty();
        let proxy = ProxyConfig {
            kind: ProxyKind::Http,
            host: "proxy.example".into(),
            port: 8080,
            username: Some("alice".into()),
        };
        let mut p = valid("P");
        p.proxy = Some(proxy.clone());
        save(&mut d, p.clone()).unwrap();
        let put = |d: &mut vault::Payload| {
            d.proxy_secrets
                .insert(p.id.clone(), vault::Secret("s3cret".into()));
        };
        put(&mut d);
        assert!(list(&d)[0].has_proxy_secret);

        // Returned only for the profile's own proxy (host case-insensitive).
        let mut upper = proxy.clone();
        upper.host = "PROXY.example".into();
        assert_eq!(
            owned_proxy_secret(&d, &p.id, &upper)
                .as_deref()
                .map(String::as_str),
            Some("s3cret")
        );
        let mut other = proxy.clone();
        other.host = "198.51.100.7".into();
        assert!(owned_proxy_secret(&d, &p.id, &other).is_none());
        assert!(owned_proxy_secret(&d, "missing", &proxy).is_none());

        // A password typed for another proxy is never saved under this profile (it would go to its own proxy).
        d.proxy_secrets.clear();
        assert!(put_proxy_secret(&mut d, p.id.clone(), "typed", Some(&other)).is_err());
        assert!(d.proxy_secrets.is_empty());
        put_proxy_secret(&mut d, p.id.clone(), "typed", Some(&upper)).unwrap();
        assert_eq!(d.proxy_secrets[&p.id].0, "typed");
        put(&mut d);

        // A kind change keeps it; a new host, port or user and a removed proxy drop it.
        let mut socks = p.clone();
        socks.proxy.as_mut().unwrap().kind = ProxyKind::Socks5;
        assert!(save(&mut d, socks).unwrap().has_proxy_secret);
        let changes: Vec<fn(&mut ProfileInput)> = vec![
            |p| p.proxy.as_mut().unwrap().host = "198.51.100.7".into(),
            |p| p.proxy.as_mut().unwrap().port = 3128,
            |p| p.proxy.as_mut().unwrap().username = Some("bob".into()),
            |p| p.proxy = None,
        ];
        for (i, change) in changes.into_iter().enumerate() {
            save(&mut d, p.clone()).unwrap();
            put(&mut d);
            let mut changed = p.clone();
            change(&mut changed);
            assert!(!save(&mut d, changed).unwrap().has_proxy_secret, "case {i}");
            assert!(d.proxy_secrets.is_empty(), "case {i}");
        }

        save(&mut d, p.clone()).unwrap();
        put(&mut d);
        delete(&mut d, &p.id).unwrap();
        assert!(d.proxy_secrets.is_empty());
    }

    #[test]
    fn save_and_delete_enforce_jump_rules() {
        let mut d = vault::Payload::empty();
        let jump = valid("Jump");
        let mut target = valid("Target");
        save(&mut d, jump.clone()).unwrap();

        // A missing jump profile and a self-jump are not saved.
        let mut missing = target.clone();
        missing.jump_profile_id = Some(uuid::Uuid::new_v4().to_string());
        assert!(save(&mut d, missing).is_err());
        let mut own = target.clone();
        own.jump_profile_id = Some(own.id.clone());
        assert_eq!(save(&mut d, own).err().unwrap(), "err.profile.jumpSelf");
        assert_eq!(d.profiles.len(), 1);

        target.jump_profile_id = Some(jump.id.clone());
        save(&mut d, target.clone()).unwrap();

        // Cycle: the jump profile cannot use the target as its jump.
        let mut cycle = jump.clone();
        cycle.jump_profile_id = Some(target.id.clone());
        assert!(save(&mut d, cycle).is_err());
        assert_eq!(
            d.profiles
                .iter()
                .find(|p| p.id == jump.id)
                .unwrap()
                .jump_profile_id,
            None
        );

        // A jump profile in use cannot be deleted (its password stays too); unlink it first.
        d.secrets.insert(jump.id.clone(), vault::Secret("s".into()));
        assert_eq!(
            delete(&mut d, &jump.id).unwrap_err(),
            r#"err.profile.jumpInUse|{"name":"Target"}"#
        );
        assert_eq!((d.profiles.len(), d.secrets.len()), (2, 1));
        target.jump_profile_id = None;
        save(&mut d, target.clone()).unwrap();
        delete(&mut d, &jump.id).unwrap();
        assert_eq!((d.profiles.len(), d.secrets.len()), (1, 0));
        // A profile that uses a jump can be deleted freely.
        let j2 = valid("J2");
        save(&mut d, j2.clone()).unwrap();
        target.jump_profile_id = Some(j2.id.clone());
        save(&mut d, target.clone()).unwrap();
        delete(&mut d, &target.id).unwrap();
        assert_eq!(d.profiles.len(), 1);
    }

    #[test]
    fn validate_color_favorite_and_startup_command() {
        for c in ["red", "amber", "green", "blue", "purple"] {
            let mut p = input();
            p.color = Some(format!(" {c} "));
            p.favorite = true;
            p.startup_command = Some("  tmux attach  ".into());
            validate(&mut p).unwrap();
            assert_eq!(p.color.as_deref(), Some(c));
            assert!(p.favorite);
            assert_eq!(p.startup_command.as_deref(), Some("tmux attach"));
        }

        let mut p = input();
        p.color = Some("   ".into());
        p.startup_command = Some("   ".into());
        validate(&mut p).unwrap();
        assert_eq!(p.color, None);
        assert_eq!(p.startup_command, None);

        let mut bad_color = input();
        bad_color.color = Some("pink".into());
        assert_eq!(validate(&mut bad_color).unwrap_err(), "err.profile.color");

        let mut long_cmd = input();
        long_cmd.startup_command = Some("x".repeat(501));
        assert_eq!(
            validate(&mut long_cmd).unwrap_err(),
            "err.profile.startupCommand"
        );

        let mut max_cmd = input();
        max_cmd.startup_command = Some("x".repeat(500));
        validate(&mut max_cmd).unwrap();
    }

    #[test]
    fn validate_tags_and_notes() {
        let mut p = input();
        p.tags = vec![" web ".into(), "".into(), "Web".into(), "prod".into()];
        p.notes = "line 1\n\tline 2\r\n  ".into();
        validate(&mut p).unwrap();
        assert_eq!(p.tags, ["web", "prod"]);
        assert_eq!(p.notes, "line 1\n\tline 2");

        let cases: Vec<fn(&mut ProfileInput)> = vec![
            |p| p.tags = (0..21).map(|i| format!("t{i}")).collect(),
            |p| p.tags = vec!["a".repeat(33)],
            |p| p.tags = vec!["a,b".into()],
            |p| p.tags = vec!["a\u{7}".into()],
        ];
        for (i, f) in cases.into_iter().enumerate() {
            let mut p = input();
            f(&mut p);
            assert_eq!(
                validate(&mut p).unwrap_err(),
                "err.profile.tags",
                "case {i}"
            );
        }
        let mut max = input();
        max.tags = (0..20).map(|i| format!("{i}{}", "x".repeat(30))).collect();
        max.notes = "n".repeat(2000);
        validate(&mut max).unwrap();
        for notes in ["n".repeat(2001), "a\u{1b}[31m".into()] {
            let mut p = input();
            p.notes = notes;
            assert_eq!(validate(&mut p).unwrap_err(), "err.profile.notes");
        }

        // Vaults and backups written before tags/notes existed load with none; both round-trip through JSON.
        let old: ProfileInput = serde_json::from_value(serde_json::json!({
            "id": "", "name": "Web", "group": null, "host": "192.0.2.10", "port": 22, "username": "root",
            "auth": "password", "keyPath": null
        }))
        .unwrap();
        assert!(old.tags.is_empty() && old.notes.is_empty());
        let back: ProfileInput =
            serde_json::from_value(serde_json::to_value(&max).unwrap()).unwrap();
        assert_eq!((back.tags, back.notes), (max.tags, max.notes));
    }

    #[test]
    fn validate_tunnels() {
        let spec = |v: serde_json::Value| serde_json::from_value::<ForwardSpec>(v).unwrap();
        let mut p = input();
        p.tunnels = vec![
            spec(
                serde_json::json!({"kind":"local","bindHost":"127.0.0.1","bindPort":8080,"destHost":"db","destPort":5432}),
            ),
            spec(
                serde_json::json!({"kind":"dynamic","bindHost":"127.0.0.1","bindPort":1080,"destHost":null,"destPort":null}),
            ),
            spec(
                serde_json::json!({"kind":"remote","bindHost":"127.0.0.1","bindPort":0,"destHost":"localhost","destPort":3000}),
            ),
        ];
        validate(&mut p).unwrap();

        for bad in [
            serde_json::json!({"kind":"local","bindHost":"127.0.0.1","bindPort":8080,"destHost":null,"destPort":5432}),
            serde_json::json!({"kind":"local","bindHost":"127.0.0.1","bindPort":70000,"destHost":"db","destPort":5432}),
            serde_json::json!({"kind":"remote","bindHost":" ","bindPort":80,"destHost":"db","destPort":80}),
            serde_json::json!({"kind":"local","bindHost":"127.0.0.1","bindPort":80,"destHost":"db","destPort":0}),
        ] {
            let mut p = input();
            p.tunnels = vec![spec(bad)];
            assert_eq!(validate(&mut p).unwrap_err(), "err.profile.tunnels");
        }

        let mut many = input();
        many.tunnels = (0..21)
            .map(|i| spec(serde_json::json!({"kind":"dynamic","bindHost":"127.0.0.1","bindPort":1000 + i,"destHost":null,"destPort":null})))
            .collect();
        assert_eq!(validate(&mut many).unwrap_err(), "err.profile.tunnels");
    }

    #[test]
    fn validate_proxy_command() {
        let mut p = input();
        p.proxy_command = Some("  cloudflared access ssh --hostname %h  ".into());
        validate(&mut p).unwrap();
        assert_eq!(
            p.proxy_command.as_deref(),
            Some("cloudflared access ssh --hostname %h")
        );
        let json = serde_json::to_value(&p).unwrap();
        assert_eq!(json["proxyCommand"], "cloudflared access ssh --hostname %h");
        let back: ProfileInput = serde_json::from_value(json).unwrap();
        assert_eq!(back.proxy_command, p.proxy_command);

        let mut empty = input();
        empty.proxy_command = Some("   \t  ".into());
        validate(&mut empty).unwrap();
        assert_eq!(empty.proxy_command, None);
        assert!(
            serde_json::to_value(&empty)
                .unwrap()
                .get("proxyCommand")
                .is_none()
        );

        let mut max = input();
        max.proxy_command = Some("a".repeat(512));
        validate(&mut max).unwrap();

        for bad in [
            "a".repeat(513),
            "nc %h %p\nwhoami".into(),
            "nc %h %p\rwhoami".into(),
            "nc %h\0%p".into(),
        ] {
            let mut q = input();
            q.proxy_command = Some(bad);
            assert_eq!(validate(&mut q).unwrap_err(), "err.profile.proxyCommand");
        }
    }

    #[test]
    fn validate_s3_profile() {
        let mut p = input();
        p.protocol = Protocol::S3;
        p.host = String::new();
        p.port = 0;
        p.username = "AKIAIOSFODNN7EXAMPLE".into();
        p.s3 = Some(S3Config {
            credentials_profile: None,
            endpoint: "  https://s3.eu-central-1.amazonaws.com/  ".into(),
            region: "  ".into(),
            bucket: Some("  my-bucket  ".into()),
            path_style: true,
        });
        validate(&mut p).unwrap();
        assert_eq!(p.host, "s3.eu-central-1.amazonaws.com");
        assert_eq!(p.port, 443);
        let cfg = p.s3.as_ref().unwrap();
        assert_eq!(cfg.endpoint, "https://s3.eu-central-1.amazonaws.com");
        assert_eq!(cfg.region, "us-east-1");
        assert_eq!(cfg.bucket.as_deref(), Some("my-bucket"));
        assert!(cfg.path_style);

        let v = serde_json::to_value(&p).unwrap();
        assert_eq!(v["protocol"], "s3");
        assert_eq!(v["s3"]["pathStyle"], true);
        let back: ProfileInput = serde_json::from_value(v).unwrap();
        assert_eq!(back.s3, p.s3);

        // Missing s3 config fails
        let mut missing = input();
        missing.protocol = Protocol::S3;
        assert_eq!(validate(&mut missing).unwrap_err(), "err.profile.host");

        // Invalid endpoint scheme fails
        let mut bad_scheme = input();
        bad_scheme.protocol = Protocol::S3;
        bad_scheme.s3 = Some(S3Config {
            credentials_profile: None,
            endpoint: "ftp://s3.example.com".into(),
            region: "us-east-1".into(),
            bucket: None,
            path_style: false,
        });
        assert_eq!(validate(&mut bad_scheme).unwrap_err(), "err.profile.host");

        // Invalid bucket with slash fails
        let mut bad_bucket = input();
        bad_bucket.protocol = Protocol::S3;
        bad_bucket.s3 = Some(S3Config {
            credentials_profile: None,
            endpoint: "http://127.0.0.1:9000".into(),
            region: "us-east-1".into(),
            bucket: Some("bad/bucket".into()),
            path_style: true,
        });
        assert_eq!(validate(&mut bad_bucket).unwrap_err(), "err.profile.host");
    }

    #[test]
    fn validate_webdav_profile() {
        for (proto, expected) in [(Protocol::WebDav, "webdav"), (Protocol::WebDavs, "webdavs")] {
            let mut p = input();
            p.protocol = proto;
            p.host = "cloud.example.com".into();
            p.port = if proto == Protocol::WebDavs { 443 } else { 80 };
            p.username = "alice".into();
            p.webdav_path = Some("  /remote.php/dav/files/alice  ".into());
            validate(&mut p).unwrap();
            assert_eq!(
                p.webdav_path.as_deref(),
                Some("/remote.php/dav/files/alice")
            );
            let v = serde_json::to_value(&p).unwrap();
            assert_eq!(v["protocol"], expected);
            assert_eq!(v["webdavPath"], "/remote.php/dav/files/alice");
            let back: ProfileInput = serde_json::from_value(v).unwrap();
            assert_eq!(back.protocol, proto);
            assert_eq!(back.webdav_path, p.webdav_path);
        }

        // Control chars in webdav_path fail
        let mut bad = input();
        bad.protocol = Protocol::WebDavs;
        bad.port = 443;
        bad.webdav_path = Some("/dav\n/evil".into());
        assert_eq!(validate(&mut bad).unwrap_err(), "err.profile.host");

        // Blank webdav_path becomes None
        let mut blank = input();
        blank.protocol = Protocol::WebDavs;
        blank.port = 443;
        blank.webdav_path = Some("   ".into());
        validate(&mut blank).unwrap();
        assert_eq!(blank.webdav_path, None);
    }

    #[test]
    fn validate_vnc_profile_direct_and_with_ssh_jump() {
        // Direct VNC profile: host + port required, username optional
        let mut vnc = input();
        vnc.id = "11111111-1111-4111-8111-111111111111".into();
        vnc.name = "Workstation VNC".into();
        vnc.protocol = Protocol::Vnc;
        vnc.host = "10.0.0.42".into();
        vnc.port = 5900;
        vnc.username = String::new();
        validate(&mut vnc).unwrap();

        let v = serde_json::to_value(&vnc).unwrap();
        assert_eq!(v["protocol"], "vnc");
        let back: ProfileInput = serde_json::from_value(v).unwrap();
        assert_eq!(back.protocol, Protocol::Vnc);

        // Port 0 fails
        let mut bad_port = vnc.clone();
        bad_port.port = 0;
        assert_eq!(validate(&mut bad_port).unwrap_err(), "err.common.port");

        // Empty host fails
        let mut bad_host = vnc.clone();
        bad_host.host = String::new();
        assert_eq!(validate(&mut bad_host).unwrap_err(), "err.profile.host");

        // VNC profile pointing to an SSH jump host succeeds
        let mut jump = input();
        jump.id = "22222222-2222-4222-8222-222222222222".into();
        jump.name = "Bastion".into();
        jump.protocol = Protocol::Ssh;
        jump.host = "bastion.example.com".into();
        jump.port = 22;
        jump.username = "ops".into();
        validate(&mut jump).unwrap();

        let mut vnc_jumped = vnc.clone();
        vnc_jumped.jump_profile_id = Some(jump.id.clone());
        validate(&mut vnc_jumped).unwrap();
        check_jump(&[jump.clone()], &vnc_jumped).unwrap();

        // Another profile cannot use a VNC profile as its jump host
        let mut other = input();
        other.id = "33333333-3333-4333-8333-333333333333".into();
        other.jump_profile_id = Some(vnc.id.clone());
        assert_eq!(
            check_jump(&[vnc], &other).unwrap_err(),
            "err.profile.jumpNotFound"
        );
    }

    #[test]
    fn validate_rdp_profile_direct_domain_and_with_ssh_jump() {
        // Direct RDP profile with optional domain
        let mut rdp = input();
        rdp.id = "44444444-4444-4444-8444-444444444444".into();
        rdp.name = "Windows Server".into();
        rdp.protocol = Protocol::Rdp;
        rdp.host = "192.0.2.50".into();
        rdp.port = 3389;
        rdp.username = "Administrator".into();
        rdp.rdp_domain = Some("  CORP  ".into());
        validate(&mut rdp).unwrap();
        assert_eq!(rdp.rdp_domain.as_deref(), Some("CORP"));

        let v = serde_json::to_value(&rdp).unwrap();
        assert_eq!(v["protocol"], "rdp");
        assert_eq!(v["rdpDomain"], "CORP");
        let back: ProfileInput = serde_json::from_value(v).unwrap();
        assert_eq!(back.protocol, Protocol::Rdp);
        assert_eq!(back.rdp_domain.as_deref(), Some("CORP"));

        // Blank domain trims to None and is omitted from JSON
        let mut blank_dom = rdp.clone();
        blank_dom.rdp_domain = Some("   ".into());
        validate(&mut blank_dom).unwrap();
        assert_eq!(blank_dom.rdp_domain, None);
        let v_blank = serde_json::to_value(&blank_dom).unwrap();
        assert!(v_blank.get("rdpDomain").is_none());

        // Domain > 128 chars or with control chars fails
        let mut long_dom = rdp.clone();
        long_dom.rdp_domain = Some("a".repeat(129));
        assert_eq!(validate(&mut long_dom).unwrap_err(), "err.profile.host");

        let mut ctrl_dom = rdp.clone();
        ctrl_dom.rdp_domain = Some("CORP\nBAD".into());
        assert_eq!(validate(&mut ctrl_dom).unwrap_err(), "err.profile.host");

        // Port 0 fails
        let mut bad_port = rdp.clone();
        bad_port.port = 0;
        assert_eq!(validate(&mut bad_port).unwrap_err(), "err.common.port");

        // Empty host fails
        let mut bad_host = rdp.clone();
        bad_host.host = String::new();
        assert_eq!(validate(&mut bad_host).unwrap_err(), "err.profile.host");

        // RDP profile pointing to an SSH jump host succeeds
        let mut jump = input();
        jump.id = "55555555-5555-4555-8555-555555555555".into();
        jump.name = "Bastion".into();
        jump.protocol = Protocol::Ssh;
        jump.host = "bastion.example.com".into();
        jump.port = 22;
        jump.username = "ops".into();
        validate(&mut jump).unwrap();

        let mut rdp_jumped = rdp.clone();
        rdp_jumped.jump_profile_id = Some(jump.id.clone());
        validate(&mut rdp_jumped).unwrap();
        check_jump(&[jump], &rdp_jumped).unwrap();

        // Another profile cannot use an RDP profile as its jump host
        let mut other = input();
        other.id = "66666666-6666-4666-8666-666666666666".into();
        other.jump_profile_id = Some(rdp.id.clone());
        assert_eq!(
            check_jump(&[rdp], &other).unwrap_err(),
            "err.profile.jumpNotFound"
        );
    }

    #[test]
    fn validate_rdp_pro_profile_fields() {
        let mut p = input();
        p.protocol = Protocol::Rdp;
        p.port = 3389;
        p.rdp_width = Some(1920);
        p.rdp_height = Some(1080);
        p.rdp_scale_factor = Some(150);
        p.rdp_quality = Some("  lan  ".into());
        p.rdp_security = Some("  tls  ".into());
        p.rdp_legacy_tls = Some(true);
        p.rdp_clipboard = Some(true);
        p.rdp_keyboard_layout = Some(0x0409);
        p.rdp_auto_reconnect = Some(true);
        p.rdp_multi_monitor = Some(true);
        p.rdp_view_only = Some(false);
        p.vnc_tls = Some(true);
        p.rdp_engine = Some("  freerdp  ".into());
        p.rdp_audio = Some(true);
        p.rdp_microphone = Some(true);
        p.rdp_shared_folder = Some("  /home/user/share  ".into());
        p.wol_mac = Some("  AA:BB:CC:DD:EE:FF  ".into());
        validate(&mut p).unwrap();
        assert_eq!(p.rdp_quality.as_deref(), Some("lan"));
        assert_eq!(p.rdp_engine.as_deref(), Some("freerdp"));
        assert_eq!(p.rdp_shared_folder.as_deref(), Some("/home/user/share"));
        assert_eq!(p.wol_mac.as_deref(), Some("AA:BB:CC:DD:EE:FF"));

        let v = serde_json::to_value(&p).unwrap();
        assert_eq!(v["rdpWidth"], 1920);
        assert_eq!(v["rdpHeight"], 1080);
        assert_eq!(v["rdpScaleFactor"], 150);
        assert_eq!(v["rdpQuality"], "lan");
        assert_eq!(v["rdpSecurity"], "tls");
        assert_eq!(v["rdpLegacyTls"], true);
        assert_eq!(v["rdpClipboard"], true);
        assert_eq!(v["rdpKeyboardLayout"], 0x0409);
        assert_eq!(v["rdpAutoReconnect"], true);
        assert_eq!(v["rdpMultiMonitor"], true);
        assert_eq!(v["rdpViewOnly"], false);
        assert_eq!(v["vncTls"], true);
        assert_eq!(v["rdpEngine"], "freerdp");
        assert_eq!(v["rdpAudio"], true);
        assert_eq!(v["rdpMicrophone"], true);
        assert_eq!(v["rdpSharedFolder"], "/home/user/share");
        assert_eq!(v["wolMac"], "AA:BB:CC:DD:EE:FF");

        let back: ProfileInput = serde_json::from_value(v).unwrap();
        assert_eq!(back.rdp_width, Some(1920));
        assert_eq!(back.rdp_quality.as_deref(), Some("lan"));
        assert_eq!(back.rdp_engine.as_deref(), Some("freerdp"));
        assert_eq!(back.rdp_audio, Some(true));
        assert_eq!(back.rdp_microphone, Some(true));
        assert_eq!(back.rdp_shared_folder.as_deref(), Some("/home/user/share"));
        assert_eq!(back.wol_mac.as_deref(), Some("AA:BB:CC:DD:EE:FF"));

        // Invalid values rejected
        let mut bad_q = p.clone();
        bad_q.rdp_quality = Some("ultra".into());
        assert_eq!(validate(&mut bad_q).unwrap_err(), "err.profile.host");

        // Plain RDP security is not offered
        let mut bad_sec = p.clone();
        bad_sec.rdp_security = Some("rdp".into());
        assert_eq!(validate(&mut bad_sec).unwrap_err(), "err.profile.host");

        // RD Gateway and the other FreeRDP 3 options
        let mut adv = p.clone();
        adv.rdp_gateway = Some("  gw.example.com:8443  ".into());
        adv.rdp_printers = Some(true);
        adv.rdp_smartcards = Some(true);
        adv.rdp_admin_session = Some(true);
        adv.rdp_start_program = Some(" C:\\Tools\\app.exe /x ".into());
        adv.rdp_load_balance_info = Some("tsv://MS Terminal Services Plugin.1.Pool".into());
        validate(&mut adv).unwrap();
        assert_eq!(adv.rdp_gateway.as_deref(), Some("gw.example.com:8443"));
        assert_eq!(
            adv.rdp_start_program.as_deref(),
            Some("C:\\Tools\\app.exe /x")
        );
        let v = serde_json::to_value(&adv).unwrap();
        assert_eq!(v["rdpGateway"], "gw.example.com:8443");
        assert_eq!(v["rdpPrinters"], true);
        assert_eq!(v["rdpSmartcards"], true);
        assert_eq!(v["rdpAdminSession"], true);
        assert_eq!(
            v["rdpLoadBalanceInfo"],
            "tsv://MS Terminal Services Plugin.1.Pool"
        );
        for gw in [
            "gw.exa\nmple.com",
            "gw.example.com:0",
            "gw.example.com:x",
            "gw,p:x.example.com",
            "gw.example.com:99999",
        ] {
            let mut bad = p.clone();
            bad.rdp_gateway = Some(gw.into());
            assert_eq!(
                validate(&mut bad).unwrap_err(),
                "err.profile.host",
                "{gw:?}"
            );
        }
        let mut bad_gw_len = p.clone();
        bad_gw_len.rdp_gateway = Some("a".repeat(261));
        assert_eq!(validate(&mut bad_gw_len).unwrap_err(), "err.profile.host");
        let mut bad_shell = p.clone();
        bad_shell.rdp_start_program = Some("a".repeat(513));
        assert_eq!(validate(&mut bad_shell).unwrap_err(), "err.profile.host");
        let mut bad_lb = p.clone();
        bad_lb.rdp_load_balance_info = Some("pool\u{7}".into());
        assert_eq!(validate(&mut bad_lb).unwrap_err(), "err.profile.host");
        let mut gw_jump = adv.clone();
        gw_jump.jump_profile_id = Some("22222222-2222-4222-8222-222222222222".into());
        assert_eq!(validate(&mut gw_jump).unwrap_err(), "err.rdp.gatewayJump");

        let mut bad_eng = p.clone();
        bad_eng.rdp_engine = Some("mstsc".into());
        assert_eq!(validate(&mut bad_eng).unwrap_err(), "err.profile.host");

        let mut bad_folder_ctrl = p.clone();
        bad_folder_ctrl.rdp_shared_folder = Some("/tmp/bad\npath".into());
        assert_eq!(
            validate(&mut bad_folder_ctrl).unwrap_err(),
            "err.profile.host"
        );

        let mut bad_folder_len = p.clone();
        bad_folder_len.rdp_shared_folder = Some("a".repeat(1025));
        assert_eq!(
            validate(&mut bad_folder_len).unwrap_err(),
            "err.profile.host"
        );

        let mut bad_sf = p.clone();
        bad_sf.rdp_scale_factor = Some(50);
        assert_eq!(validate(&mut bad_sf).unwrap_err(), "err.profile.host");

        let mut bad_w = p.clone();
        bad_w.rdp_width = Some(100);
        assert_eq!(validate(&mut bad_w).unwrap_err(), "err.profile.host");

        let mut bad_mac = p.clone();
        bad_mac.wol_mac = Some("not-a-mac".into());
        assert_eq!(validate(&mut bad_mac).unwrap_err(), "err.profile.host");
    }

    fn identity(name: &str, username: &str) -> Identity {
        let mut i = Identity {
            id: String::new(),
            name: name.into(),
            username: username.into(),
            auth: AuthMethod::Key,
            key_path: Some("/home/test/.ssh/id_ed25519".into()),
            cert_path: None,
        };
        validate_identity(&mut i).unwrap();
        i
    }

    fn in_group(name: &str, group: &str, username: &str) -> ProfileInput {
        let mut p = input();
        p.name = name.into();
        p.group = Some(group.into());
        p.username = username.into();
        validate(&mut p).unwrap();
        p
    }

    #[test]
    fn old_vault_json_round_trips_unchanged() {
        // A vault written before identities, group defaults and per-server transfer limits existed
        let old = serde_json::json!({
            "version": 1,
            "profiles": [{
                "id": "6f1c2d3e-0000-4000-8000-000000000001", "name": "web", "group": "prod", "host": "192.0.2.10",
                "port": 22, "username": "deploy", "auth": "key", "keyPath": "/home/test/.ssh/id_ed25519",
            }],
            "secrets": { "6f1c2d3e-0000-4000-8000-000000000001": "pw" },
            "knownHosts": "",
            "snippets": [],
        });
        let d: vault::Payload = serde_json::from_value(old).unwrap();
        assert!(
            d.identities.is_empty() && d.identity_secrets.is_empty() && d.group_defaults.is_empty()
        );
        let p = &d.profiles[0];
        assert_eq!((p.identity_id.as_deref(), p.max_transfers), (None, None));
        // Writing it back adds none of the new keys
        let back = serde_json::to_value(&d).unwrap();
        for k in ["identities", "identitySecrets", "groupDefaults"] {
            assert!(back.get(k).is_none(), "{k}");
        }
        for k in ["identityId", "maxTransfers"] {
            assert!(back["profiles"][0].get(k).is_none(), "{k}");
        }
        assert_eq!(back["profiles"][0]["username"], "deploy");
        assert_eq!(
            back["secrets"]["6f1c2d3e-0000-4000-8000-000000000001"],
            "pw"
        );
    }

    #[test]
    fn new_fields_round_trip() {
        let mut d = vault::Payload::empty();
        let i = identity("ops", "ops");
        save_identity(&mut d, i.clone(), Some("s3cret")).unwrap();
        let mut p = valid("web");
        p.identity_id = Some(i.id.clone());
        p.max_transfers = Some(3);
        save(&mut d, p).unwrap();
        d.group_defaults.insert(
            "prod/db".into(),
            GroupDefaults {
                username: Some("dba".into()),
                keepalive_secs: Some(15),
                ..GroupDefaults::default()
            },
        );
        let json = serde_json::to_string(&d).unwrap();
        let back: vault::Payload = serde_json::from_str(&json).unwrap();
        assert_eq!(back.identities, d.identities);
        assert_eq!(back.identity_secrets[&i.id].0, "s3cret");
        assert_eq!(back.group_defaults, d.group_defaults);
        assert_eq!(back.profiles[0].identity_id, Some(i.id.clone()));
        assert_eq!(back.profiles[0].max_transfers, Some(3));
    }

    #[test]
    fn linked_identity_resolves_and_is_copied_for_older_versions() {
        let mut d = vault::Payload::empty();
        let i = identity("ops", "ops");
        save_identity(&mut d, i.clone(), Some("one")).unwrap();
        let mut p = valid("web");
        p.username = "stale".into();
        p.identity_id = Some(i.id.clone());
        let saved = save(&mut d, p.clone()).unwrap();
        // The stored profile carries the identity's login and password (an older app reads these)
        assert_eq!(saved.profile.username, "ops");
        assert_eq!(saved.profile.auth, AuthMethod::Key);
        assert_eq!(d.secrets[&p.id].0, "one");
        assert_eq!(secret_of(&d, &p.id).unwrap().0, "one");

        // Editing the identity updates every linked profile
        let mut edited = i.clone();
        edited.username = "admin".into();
        edited.auth = AuthMethod::Password;
        validate_identity(&mut edited).unwrap();
        save_identity(&mut d, edited, Some("two")).unwrap();
        let r = resolve(&d, d.profiles[0].clone());
        assert_eq!(
            (r.username.as_str(), r.auth, r.key_path),
            ("admin", AuthMethod::Password, None)
        );
        assert_eq!(d.profiles[0].username, "admin");
        assert_eq!(secret_of(&d, &p.id).unwrap().0, "two");
        assert_eq!(d.secrets[&p.id].0, "two");

        // A newly linked profile gets the identity password
        let mut other = valid("db");
        other.identity_id = Some(i.id.clone());
        save(&mut d, other.clone()).unwrap();
        assert_eq!(d.secrets[&other.id].0, "two");

        // Clearing the identity password clears its copies too
        let mut same = d.identities[0].clone();
        validate_identity(&mut same).unwrap();
        save_identity(&mut d, same, Some("")).unwrap();
        assert!(secret_of(&d, &p.id).is_none());
        assert!(d.secrets.is_empty());

        // Unlink: the profile keeps the copied login
        let mut unlinked = d.profiles.iter().find(|x| x.id == p.id).unwrap().clone();
        unlinked.identity_id = None;
        save(&mut d, unlinked).unwrap();
        let r = resolve(
            &d,
            d.profiles.iter().find(|x| x.id == p.id).unwrap().clone(),
        );
        assert_eq!((r.identity_id, r.username.as_str()), (None, "admin"));
    }

    #[test]
    fn identity_without_password_never_falls_back_to_stale_profile_secret() {
        let mut d = vault::Payload::empty();
        let i = identity("ops", "ops");
        save_identity(&mut d, i.clone(), None).unwrap();
        let mut p = valid("web");
        save(&mut d, p.clone()).unwrap();
        d.secrets.insert(p.id.clone(), vault::Secret("own".into()));
        assert_eq!(secret_of(&d, &p.id).unwrap().0, "own");

        // Linking an identity without a password must not send the old profile password to its login/server.
        p.identity_id = Some(i.id.clone());
        assert!(!save(&mut d, p.clone()).unwrap().has_secret);
        assert!(secret_of(&d, &p.id).is_none());

        // A group identity without a password hides a stale profile copy the same way.
        let g = in_group("db", "prod", "");
        save(&mut d, g.clone()).unwrap();
        d.secrets
            .insert(g.id.clone(), vault::Secret("stale".into()));
        set_group_defaults(
            &mut d,
            "prod".into(),
            GroupDefaults {
                identity_id: Some(i.id.clone()),
                ..GroupDefaults::default()
            },
            true,
        )
        .unwrap();
        assert!(secret_of(&d, &g.id).is_none());

        // Clearing an identity that has no shared password must not erase independent profile copies.
        assert!(
            !save_identity(&mut d, i.clone(), Some(""))
                .unwrap()
                .has_secret
        );
        assert_eq!(d.secrets[&p.id].0, "own");
        assert_eq!(d.secrets[&g.id].0, "stale");

        // Once the identity has a password, it is copied for older app versions as before.
        save_identity(&mut d, i.clone(), Some("id-pw")).unwrap();
        assert_eq!(secret_of(&d, &p.id).unwrap().0, "id-pw");
        assert_eq!(d.secrets[&p.id].0, "id-pw");
        // Unlinking keeps the copied login and password.
        let mut unlinked = d.profiles.iter().find(|x| x.id == p.id).unwrap().clone();
        unlinked.identity_id = None;
        save(&mut d, unlinked).unwrap();
        assert_eq!(secret_of(&d, &p.id).unwrap().0, "id-pw");
    }

    #[test]
    fn dangling_or_unsupported_identity_link_is_dropped() {
        let mut d = vault::Payload::empty();
        let mut p = valid("web");
        p.identity_id = Some("6f1c2d3e-0000-4000-8000-00000000dead".into());
        assert_eq!(save(&mut d, p).unwrap().profile.identity_id, None);
        assert_eq!(d.profiles[0].username, "root");

        let i = identity("ops", "ops");
        save_identity(&mut d, i.clone(), Some("pw")).unwrap();
        let mut vnc = valid("desk");
        vnc.protocol = Protocol::Vnc;
        vnc.username = String::new();
        vnc.identity_id = Some(i.id.clone());
        validate(&mut vnc).unwrap();
        save(&mut d, vnc.clone()).unwrap();
        // A VNC password is never replaced by an identity's
        assert!(d.profiles.iter().all(|x| x.identity_id.is_none()));
        assert!(secret_of(&d, &vnc.id).is_none());
    }

    #[test]
    fn group_defaults_are_inherited_by_empty_fields() {
        let mut d = vault::Payload::empty();
        let jump = valid("bastion");
        save(&mut d, jump.clone()).unwrap();
        set_group_defaults(
            &mut d,
            "prod".into(),
            GroupDefaults {
                username: Some("deploy".into()),
                jump_profile_id: Some(jump.id.clone()),
                keepalive_secs: Some(60),
                ..GroupDefaults::default()
            },
            true,
        )
        .unwrap();
        set_group_defaults(
            &mut d,
            "prod/db".into(),
            GroupDefaults {
                username: Some("dba".into()),
                ..GroupDefaults::default()
            },
            true,
        )
        .unwrap();

        // Nested: the nearest group wins per field, the parent fills the rest
        let db = in_group("db1", "prod / db", "");
        let r = resolve(&d, db.clone());
        assert_eq!(r.username, "dba");
        assert_eq!(r.jump_profile_id.as_deref(), Some(jump.id.as_str()));
        assert_eq!(r.keepalive_secs, Some(60));

        // Own values win
        let mut own = in_group("web", "prod", "alice");
        own.keepalive_secs = Some(0);
        let r = resolve(&d, own);
        assert_eq!((r.username.as_str(), r.keepalive_secs), ("alice", Some(0)));

        // An FTP profile with an empty username stays anonymous; other groups inherit nothing
        let mut ftp = in_group("files", "prod", "");
        ftp.protocol = Protocol::Ftp;
        assert_eq!(resolve(&d, ftp).username, "");
        assert_eq!(resolve(&d, in_group("x", "staging", "")).username, "");

        // The jump host never jumps through itself, nor through a deleted profile
        let mut b = jump.clone();
        b.group = Some("prod".into());
        assert_eq!(resolve(&d, b).jump_profile_id, None);
        d.profiles.retain(|p| p.id != jump.id);
        assert_eq!(resolve(&d, db).jump_profile_id, None);

        // Unknown identities and jump hosts are rejected when set; empty defaults are removed
        let mut bad = GroupDefaults {
            identity_id: Some("missing".into()),
            ..GroupDefaults::default()
        };
        assert!(set_group_defaults(&mut d, "prod".into(), bad.clone(), true).is_err());
        bad.identity_id = None;
        let mut g = String::from(" prod ");
        assert!(!validate_group_defaults(&mut g, &mut bad).unwrap());
        assert_eq!(g, "prod");
        set_group_defaults(&mut d, g, bad, false).unwrap();
        assert!(!d.group_defaults.contains_key("prod"));
    }

    #[test]
    fn group_identity_supplies_login_and_password() {
        let mut d = vault::Payload::empty();
        let i = identity("ops", "ops");
        save_identity(&mut d, i.clone(), Some("pw")).unwrap();
        set_group_defaults(
            &mut d,
            "prod".into(),
            GroupDefaults {
                identity_id: Some(i.id.clone()),
                username: Some("ignored".into()),
                ..GroupDefaults::default()
            },
            true,
        )
        .unwrap();
        let p = in_group("web", "prod/web", "");
        assert!(save(&mut d, p.clone()).unwrap().has_secret);
        let r = resolve(&d, p.clone());
        assert_eq!((r.username.as_str(), r.auth), ("ops", AuthMethod::Key));
        assert_eq!(secret_of(&d, &p.id).unwrap().0, "pw");
        // A stale profile copy must not survive clearing the identity password.
        d.secrets
            .insert(p.id.clone(), vault::Secret("stale".into()));
        let mut cleared = d.identities[0].clone();
        validate_identity(&mut cleared).unwrap();
        save_identity(&mut d, cleared, Some("")).unwrap();
        assert!(secret_of(&d, &p.id).is_none());
        assert!(!d.secrets.contains_key(&p.id));
        // A profile with its own username keeps its own login and password
        let own = in_group("db", "prod", "alice");
        save(&mut d, own.clone()).unwrap();
        d.secrets
            .insert(own.id.clone(), vault::Secret("own".into()));
        assert_eq!(resolve(&d, own.clone()).username, "alice");
        assert_eq!(secret_of(&d, &own.id).unwrap().0, "own");
    }

    #[test]
    fn deleting_an_identity_turns_links_into_copies() {
        let mut d = vault::Payload::empty();
        let i = identity("ops", "ops");
        save_identity(&mut d, i.clone(), Some("pw")).unwrap();
        let mut linked = valid("web");
        linked.identity_id = Some(i.id.clone());
        save(&mut d, linked.clone()).unwrap();
        set_group_defaults(
            &mut d,
            "prod".into(),
            GroupDefaults {
                identity_id: Some(i.id.clone()),
                ..GroupDefaults::default()
            },
            true,
        )
        .unwrap();
        let inheriting = in_group("db", "prod", "");
        save(&mut d, inheriting.clone()).unwrap();
        let untouched = valid("other");
        save(&mut d, untouched.clone()).unwrap();

        delete_identity(&mut d, &i.id);
        assert!(
            d.identities.is_empty() && d.identity_secrets.is_empty() && d.group_defaults.is_empty()
        );
        for id in [&linked.id, &inheriting.id] {
            let p = d.profiles.iter().find(|p| &p.id == id).unwrap();
            assert_eq!(
                (p.identity_id.as_deref(), p.username.as_str()),
                (None, "ops")
            );
            assert_eq!(p.key_path, i.key_path);
            assert_eq!(secret_of(&d, id).unwrap().0, "pw");
        }
        assert_eq!(
            d.profiles
                .iter()
                .find(|p| p.id == untouched.id)
                .unwrap()
                .username,
            "root"
        );
        assert!(!d.secrets.contains_key(&untouched.id));
    }

    #[test]
    fn group_defaults_follow_a_rename_and_go_with_a_removal() {
        let mut d = vault::Payload::empty();
        for g in ["prod", "prod/db", "production", "test"] {
            d.group_defaults.insert(
                g.into(),
                GroupDefaults {
                    username: Some(g.into()),
                    ..GroupDefaults::default()
                },
            );
        }
        move_group_defaults(&mut d, "prod", "test");
        let keys: Vec<_> = d.group_defaults.keys().cloned().collect();
        assert_eq!(keys, ["production", "test", "test/db"]);
        // The existing "test" defaults are kept
        assert_eq!(d.group_defaults["test"].username.as_deref(), Some("test"));
        assert_eq!(
            d.group_defaults["test/db"].username.as_deref(),
            Some("prod/db")
        );
        move_group_defaults(&mut d, "test", "");
        assert_eq!(d.group_defaults.keys().collect::<Vec<_>>(), ["production"]);
    }

    #[test]
    fn identity_and_profile_validation() {
        let mut i = identity("ops", "ops");
        i.key_path = None;
        assert_eq!(
            validate_identity(&mut i).unwrap_err(),
            "err.profile.keyRequired"
        );
        i.auth = AuthMethod::Agent;
        i.cert_path = Some("/c".into());
        validate_identity(&mut i).unwrap();
        assert_eq!(i.cert_path, None);
        i.username = " ".into();
        assert_eq!(
            validate_identity(&mut i).unwrap_err(),
            "err.profile.username"
        );
        i.username = "ops".into();
        i.id = "not-a-uuid".into();
        assert_eq!(
            validate_identity(&mut i).unwrap_err(),
            "err.profile.invalidId"
        );

        // An SSH profile may leave the username to its group or identity
        let mut p = input();
        p.username = String::new();
        p.group = None;
        assert_eq!(validate(&mut p).unwrap_err(), "err.profile.username");
        p.group = Some("prod".into());
        validate(&mut p).unwrap();
        p.max_transfers = Some(11);
        assert_eq!(validate(&mut p).unwrap_err(), "err.profile.maxTransfers");
        p.max_transfers = Some(10);
        validate(&mut p).unwrap();

        // ai_notes: trimmed, <= 500 chars, no disallowed control chars
        p.ai_notes = "a".repeat(501);
        assert_eq!(validate(&mut p).unwrap_err(), "err.profile.notes");
        p.ai_notes = "prod\x07bell".into();
        assert_eq!(validate(&mut p).unwrap_err(), "err.profile.notes");
        p.ai_notes = "Docker stack: nginx\nPostgres 16   ".into();
        validate(&mut p).unwrap();
        assert_eq!(p.ai_notes, "Docker stack: nginx\nPostgres 16");
    }
}
