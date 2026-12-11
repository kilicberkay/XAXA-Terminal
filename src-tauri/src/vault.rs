//! Main vault: profiles, passwords, known_hosts and snippets in one encrypted file (`<app_config_dir>/vault.xaxa`).
//!
//! File format (numbers little-endian; the whole header is the AEAD AAD):
//! `magic(8) | version(1) | argon2 m KiB(4) | t(4) | p(4) | salt(16) | nonce(24) | XChaCha20-Poly1305(JSON)`
//! Key = Argon2id(password, salt), 32 bytes. Salt and nonce come from the OS RNG (getrandom);
//! a new nonce on every save. The export file uses the same format with a different magic.
//! While locked, the key and plaintext are not kept in memory (zeroized on release).
//! The local activity history (`<app_config_dir>/history.xaxa`) uses the same format and the vault key, with its own magic;
//! it stays next to the app config (not in a synced vault folder) and never goes into exports.
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use argon2::{Algorithm, Argon2, Params, Version};
use chacha20poly1305::aead::Generate;
use chacha20poly1305::{AeadInOut, KeyInit, XChaCha20Poly1305, XNonce};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};
use zeroize::{Zeroize, Zeroizing};

use crate::profiles::{self, ProfileInput};
use crate::types::CmdResult;

const LOCKED: &str = "err.vault.locked";
const WRONG_PASSWORD: &str = "err.vault.wrongPassword";
const WRONG_FILE_PASSWORD: &str = "err.vault.wrongFilePassword";
const UNKNOWN_FORMAT: &str = "err.vault.unknownFormat";
const REMEMBER_STALE: &str = "err.vault.rememberStale";
const EXTERNAL_CHANGED: &str = "err.vault.externalChanged";

/// Whether the vault is unlocked: kept separately so the IPC guard (lib.rs) never waits on the vault lock held during Argon2.
static UNLOCKED: AtomicBool = AtomicBool::new(false);

pub fn is_unlocked() -> bool {
    UNLOCKED.load(Ordering::SeqCst)
}

const VAULT_MAGIC: &[u8; 8] = b"XAXAVLT\0";
const EXPORT_MAGIC: &[u8; 8] = b"XAXAEXP\0";
const HISTORY_MAGIC: &[u8; 8] = b"XAXAHST\0";
const HISTORY_BAD: &str = "err.history.invalid";
const HISTORY_MAX_BATCH: usize = 100;
const HISTORY_MAX_EVENT_BYTES: usize = 16 << 10;
const HISTORY_MAX_TYPE_CHARS: usize = 40;
const HISTORY_MAX_EVENTS: usize = 5000;
const HISTORY_MAX_BYTES: usize = 2 << 20;
/// Restore payloads (profile snapshots, settings) older than this are stripped from history events.
const HISTORY_RESTORE_MS: u64 = 90 * 24 * 3600 * 1000;
const MAX_SETTINGS_BYTES: usize = 256 << 10;
pub(crate) const TRASH_MAX: usize = 50;
pub(crate) const TRASH_MAX_AGE_MS: u64 = 30 * 24 * 3600 * 1000;
const FORMAT_VERSION: u8 = 1;
const PAYLOAD_VERSION: u32 = 1;
const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 24;
const TAG_LEN: usize = 16;
const HEADER_LEN: usize = 8 + 1 + 12 + SALT_LEN + NONCE_LEN;
const MIN_PASSWORD_CHARS: usize = 10;
pub(crate) const MAX_IMPORT_BYTES: u64 = 64 << 20;
const MAX_KNOWN_HOSTS_BYTES: usize = 4 << 20;
const MAX_SNIPPETS: usize = 500;

/// Argon2id parameters (m: KiB).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Kdf {
    m: u32,
    t: u32,
    p: u32,
}

const KDF_DEFAULT: Kdf = Kdf {
    m: 65536,
    t: 3,
    p: 1,
};

impl Kdf {
    /// Upper bound for values read from a file (against memory/time exhaustion attacks):
    /// m ≤ 1 GiB, t ≤ 32, p ≤ 16 and total m * t ≤ 2 GiB·passes.
    fn sane(self) -> bool {
        (8..=1 << 20).contains(&self.m)
            && (1..=32).contains(&self.t)
            && (1..=16).contains(&self.p)
            && u64::from(self.m) * u64::from(self.t) <= (2 << 20)
    }

    /// Stricter memory limit for untrusted export (import) files: m ≤ 256 MiB, m * t ≤ 512 MiB·passes.
    fn sane_import(self) -> bool {
        (8..=256 << 10).contains(&self.m)
            && (1..=32).contains(&self.t)
            && (1..=16).contains(&self.p)
            && u64::from(self.m) * u64::from(self.t) <= (512 << 10)
    }
}

/// Saved password/passphrase; zeroized when released from memory.
#[derive(Serialize, Deserialize, Clone)]
#[serde(transparent)]
pub struct Secret(pub String);

impl Drop for Secret {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Snippet {
    pub id: String,
    pub name: String,
    pub command: String,
    pub execute: bool,
}

impl Drop for Snippet {
    fn drop(&mut self) {
        self.command.zeroize();
    }
}

/// A deleted profile with its secrets, kept so the delete can be undone (see profiles::restore).
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TrashedProfile {
    pub profile: ProfileInput,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<Secret>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub totp: Option<Secret>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_secret: Option<Secret>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_key: Option<Secret>,
    /// Unix time in milliseconds
    pub deleted_at: u64,
}

/// Encrypted JSON content.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Payload {
    version: u32,
    /// Random id of this vault (see `VaultStatus::id`); vaults created before it get one at their next unlock.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    id: String,
    pub profiles: Vec<ProfileInput>,
    /// profile id → password/passphrase
    pub secrets: HashMap<String, Secret>,
    /// profile id → Base32 TOTP (2FA) secret
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub totp: HashMap<String, Secret>,
    /// profile id → HTTP CONNECT / SOCKS5 proxy password
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub proxy_secrets: HashMap<String, Secret>,
    /// profile id → vault-embedded SSH private key (PEM / OpenSSH format)
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub ssh_keys: BTreeMap<String, Secret>,
    /// OpenSSH known_hosts format
    pub known_hosts: String,
    /// FTPS/FTPES `host:port` and RDP `rdp:host:port` (lowercase) → SHA-256 fingerprint of the certificate
    /// the user trusted (pinned)
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub ftp_certs: HashMap<String, String>,
    pub snippets: Vec<Snippet>,
    /// Deleted profiles (newest last), restorable until purged
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub trash: Vec<TrashedProfile>,
    /// App settings (frontend JSON); only in export files, never in the vault itself
    #[serde(default, skip_serializing_if = "Option::is_none")]
    settings: Option<serde_json::Value>,
}

impl Payload {
    pub(crate) fn empty() -> Self {
        Payload {
            version: PAYLOAD_VERSION,
            id: String::new(),
            profiles: Vec::new(),
            secrets: HashMap::new(),
            totp: HashMap::new(),
            proxy_secrets: HashMap::new(),
            ssh_keys: BTreeMap::new(),
            known_hosts: String::new(),
            ftp_certs: HashMap::new(),
            snippets: Vec::new(),
            trash: Vec::new(),
            settings: None,
        }
    }
}

fn new_vault_id() -> CmdResult<String> {
    Ok(random::<16>()?.iter().map(|b| format!("{b:02x}")).collect())
}

fn trash_expired(t: &TrashedProfile, now: u64) -> bool {
    now.saturating_sub(t.deleted_at) > TRASH_MAX_AGE_MS
}

impl Payload {
    /// Drops trash entries (and their secrets) older than `TRASH_MAX_AGE_MS`, then the oldest beyond `TRASH_MAX`.
    pub(crate) fn purge_trash(&mut self, now: u64) {
        self.trash.retain(|t| !trash_expired(t, now));
        let over = self.trash.len().saturating_sub(TRASH_MAX);
        self.trash.drain(..over);
    }
}

pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl Drop for Payload {
    fn drop(&mut self) {
        self.known_hosts.zeroize();
    }
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VaultStatus {
    exists: bool,
    unlocked: bool,
    legacy_profiles: bool,
    /// While unlocked: identifies the vault (stable across lock/unlock and password changes, new for a new vault),
    /// so a window can tell whether it is unlocked again into the same vault. Random, not derived from any secret.
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
}

// ---------- cryptography ----------

fn random<const N: usize>() -> CmdResult<[u8; N]> {
    <[u8; N]>::try_generate().map_err(|e| crate::err!("err.vault.random", error = e))
}

fn derive(password: &str, salt: &[u8], kdf: Kdf) -> CmdResult<Zeroizing<[u8; 32]>> {
    let params = Params::new(kdf.m, kdf.t, kdf.p, Some(32))
        .map_err(|e| crate::err!("err.vault.kdfParams", error = e))?;
    let mut key = Zeroizing::new([0u8; 32]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(password.as_bytes(), salt, &mut *key)
        .map_err(|e| crate::err!("err.vault.derive", error = e))?;
    Ok(key)
}

fn cipher(key: &[u8; 32]) -> CmdResult<XChaCha20Poly1305> {
    XChaCha20Poly1305::new_from_slice(key).map_err(|_| "err.vault.invalidKey".to_string())
}

/// Measures size to serialize the plaintext without reallocating (leaving no copy in memory).
struct Counter(usize);

impl Write for Counter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0 += buf.len();
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Derived key and the parameters that produced it (written to the header on save).
struct Sealer {
    key: Zeroizing<[u8; 32]>,
    kdf: Kdf,
    salt: [u8; SALT_LEN],
}

impl Sealer {
    fn new(password: &str, kdf: Kdf) -> CmdResult<Self> {
        let salt = random()?;
        Ok(Sealer {
            key: derive(password, &salt, kdf)?,
            kdf,
            salt,
        })
    }

    fn seal(&self, magic: &[u8; 8], payload: &impl Serialize) -> CmdResult<Vec<u8>> {
        let nonce: [u8; NONCE_LEN] = random()?;
        let mut out = Vec::with_capacity(HEADER_LEN);
        out.extend_from_slice(magic);
        out.push(FORMAT_VERSION);
        for v in [self.kdf.m, self.kdf.t, self.kdf.p] {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out.extend_from_slice(&self.salt);
        out.extend_from_slice(&nonce);

        let mut size = Counter(0);
        serde_json::to_writer(&mut size, payload).map_err(|e| e.to_string())?;
        let mut buf = Zeroizing::new(Vec::with_capacity(size.0 + TAG_LEN));
        serde_json::to_writer(&mut *buf, payload).map_err(|e| e.to_string())?;
        cipher(&self.key)?
            .encrypt_in_place(&XNonce::from(nonce), &out, &mut *buf)
            .map_err(|_| "err.vault.encrypt".to_string())?;
        out.extend_from_slice(&buf);
        Ok(out)
    }
}

/// The bool in the error is true when the file looks corrupt (a `.bak` may be tried).
type Unsealed<T> = Result<(Sealer, T), (String, bool)>;

/// A corrupt header returns UNKNOWN_FORMAT, a wrong password returns the `bad` error.
fn unseal(
    magic: &[u8; 8],
    bytes: &[u8],
    password: &str,
    bad: &str,
) -> CmdResult<(Sealer, Payload)> {
    unseal_with(magic, bytes, |salt, kdf| derive(password, salt, kdf), bad)
}

/// The key may be given directly instead of a password (vault key remembered in the OS keyring).
fn unseal_checked(
    magic: &[u8; 8],
    bytes: &[u8],
    key_for: impl FnOnce(&[u8], Kdf) -> CmdResult<Zeroizing<[u8; 32]>>,
    bad: &str,
) -> Unsealed<Payload> {
    let (sealer, buf) = decrypt(magic, bytes, key_for, bad)?;
    let payload: Payload =
        serde_json::from_slice(&buf).map_err(|_| ("err.vault.payload".to_string(), true))?;
    if payload.version != PAYLOAD_VERSION {
        return Err((UNKNOWN_FORMAT.into(), false));
    }
    Ok((sealer, payload))
}

/// Checks the header and decrypts; the bool in the error is true when the file looks corrupt.
fn decrypt(
    magic: &[u8; 8],
    bytes: &[u8],
    key_for: impl FnOnce(&[u8], Kdf) -> CmdResult<Zeroizing<[u8; 32]>>,
    bad: &str,
) -> Unsealed<Zeroizing<Vec<u8>>> {
    if bytes.len() < 9 || &bytes[..8] != magic {
        return Err((UNKNOWN_FORMAT.into(), true));
    }
    if bytes[8] != FORMAT_VERSION {
        // A newer/different version file is not corrupt; do not silently fall back to the old .bak backup.
        return Err((UNKNOWN_FORMAT.into(), false));
    }
    if bytes.len() < HEADER_LEN + TAG_LEN {
        return Err((UNKNOWN_FORMAT.into(), true));
    }
    let (header, ciphertext) = bytes.split_at(HEADER_LEN);
    let u32_at =
        |i: usize| u32::from_le_bytes([header[i], header[i + 1], header[i + 2], header[i + 3]]);
    let kdf = Kdf {
        m: u32_at(9),
        t: u32_at(13),
        p: u32_at(17),
    };
    let kdf_ok = if magic == EXPORT_MAGIC {
        kdf.sane_import()
    } else {
        kdf.sane()
    };
    if !kdf_ok {
        return Err((UNKNOWN_FORMAT.into(), true));
    }
    let mut salt = [0u8; SALT_LEN];
    salt.copy_from_slice(&header[21..21 + SALT_LEN]);
    let mut nonce = [0u8; NONCE_LEN];
    nonce.copy_from_slice(&header[21 + SALT_LEN..]);

    let key = key_for(&salt, kdf).map_err(|_| (bad.to_string(), false))?;
    let mut buf = Zeroizing::new(ciphertext.to_vec());
    cipher(&key)
        .map_err(|e| (e, false))?
        .decrypt_in_place(&XNonce::from(nonce), header, &mut *buf)
        .map_err(|_| (bad.to_string(), false))?;
    Ok((Sealer { key, kdf, salt }, buf))
}

fn unseal_with(
    magic: &[u8; 8],
    bytes: &[u8],
    key_for: impl FnOnce(&[u8], Kdf) -> CmdResult<Zeroizing<[u8; 32]>>,
    bad: &str,
) -> CmdResult<(Sealer, Payload)> {
    unseal_checked(magic, bytes, key_for, bad).map_err(|(e, _)| e)
}

fn check_password(password: &str) -> CmdResult<()> {
    if password.trim().is_empty() || password.chars().count() < MIN_PASSWORD_CHARS {
        return Err(crate::err!(
            "err.vault.passwordMin",
            min = MIN_PASSWORD_CHARS
        ));
    }
    Ok(())
}

fn fail_delay(fails: u32) -> Duration {
    if fails == 0 {
        return Duration::ZERO;
    }
    Duration::from_millis((250u64 << (fails - 1).min(5)).min(5000))
}

// ---------- file operations ----------

fn ensure_private_dir(dir: &Path) -> CmdResult<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder
        .create(dir)
        .map_err(|e| crate::err!("err.vault.mkdir", error = e))?;
    // If the existing folder was created with broad permissions, tighten it to 0700.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

/// Atomic write: 0600 temp file in the same folder, fsync, then rename.
fn write_atomic(path: &Path, bytes: &[u8]) -> CmdResult<()> {
    let dir = path.parent().ok_or("err.fs.invalidPath")?;
    let name = path
        .file_name()
        .ok_or("err.fs.invalidPath")?
        .to_string_lossy();
    let tmp = dir.join(format!(".{name}.{}.tmp", uuid::Uuid::new_v4()));
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);

    let result = opts
        .open(&tmp)
        .and_then(|mut f| {
            f.write_all(bytes)?;
            f.sync_all()
        })
        .and_then(|_| fs::rename(&tmp, path));
    if let Err(e) = result {
        let _ = fs::remove_file(&tmp);
        return Err(crate::err!(
            "err.fs.writePath",
            path = path.display(),
            error = e
        ));
    }
    #[cfg(unix)]
    if let Err(e) = fs::File::open(dir).and_then(|d| d.sync_all()) {
        eprintln!("could not sync folder ({}): {e}", dir.display());
    }
    Ok(())
}

fn remove_if_exists(path: &Path) -> CmdResult<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(crate::err!(
            "err.fs.deletePath",
            path = path.display(),
            error = e
        )),
        _ => Ok(()),
    }
}

fn absolute(path: &str) -> CmdResult<&Path> {
    // Opening a UNC path makes Windows authenticate to that server (NTLM hash leak).
    if profiles::is_unc_path(path) {
        return Err("err.fs.invalidPath".into());
    }
    let p = Path::new(path);
    if !p.is_absolute() {
        return Err("err.fs.absoluteFile".into());
    }
    Ok(p)
}

// ---------- validation and merging ----------

/// One history event: a JSON object with a string `id`, a short `type` and a numeric `at`, at most
/// `HISTORY_MAX_EVENT_BYTES` as compact JSON (UTF-8 bytes).
fn valid_history_event(e: &Value) -> bool {
    let fields = e.as_object().is_some_and(|o| {
        o.get("id").is_some_and(Value::is_string)
            && o.get("at").is_some_and(Value::is_number)
            && o.get("type")
                .and_then(Value::as_str)
                .is_some_and(|t| !t.is_empty() && t.chars().count() <= HISTORY_MAX_TYPE_CHARS)
    });
    fields && serde_json::to_vec(e).is_ok_and(|b| b.len() <= HISTORY_MAX_EVENT_BYTES)
}

/// Strips old restore payloads, then drops the oldest events over the count or size cap.
fn cap_history(events: &mut Vec<Value>, now: u64) {
    for e in events.iter_mut() {
        let at = e.get("at").and_then(Value::as_f64).unwrap_or(0.0);
        if now as f64 - at > HISTORY_RESTORE_MS as f64
            && let Some(o) = e.as_object_mut()
        {
            o.remove("restore");
        }
    }
    let sizes: Vec<usize> = events
        .iter()
        .map(|e| serde_json::to_vec(e).map_or(0, |b| b.len() + 1))
        .collect();
    let mut cut = events.len().saturating_sub(HISTORY_MAX_EVENTS);
    let mut total: usize = sizes[cut..].iter().sum();
    while total > HISTORY_MAX_BYTES && cut < sizes.len() {
        total -= sizes[cut];
        cut += 1;
    }
    events.drain(..cut);
}

/// Settings travel only as a JSON object of bounded size (the frontend validates every field).
fn settings_ok(v: &Value) -> bool {
    v.is_object() && serde_json::to_vec(v).is_ok_and(|b| b.len() <= MAX_SETTINGS_BYTES)
}

fn validate_snippet(s: &Snippet) -> CmdResult<()> {
    let chars = |x: &str| x.chars().count();
    if s.id.is_empty() || chars(&s.id) > 64 || s.id.chars().any(char::is_control) {
        return Err("err.snippet.invalidId".into());
    }
    if s.name.trim().is_empty() || chars(&s.name) > 60 || s.name.chars().any(char::is_control) {
        return Err("err.snippet.name".into());
    }
    if s.command.trim().is_empty() || chars(&s.command) > 10000 {
        return Err("err.snippet.command".into());
    }
    Ok(())
}

fn validate_snippets(list: &[Snippet]) -> CmdResult<()> {
    if list.len() > MAX_SNIPPETS {
        return Err(crate::err!("err.snippet.max", max = MAX_SNIPPETS));
    }
    let mut ids = HashSet::new();
    for s in list {
        validate_snippet(s)?;
        if !ids.insert(s.id.as_str()) {
            return Err("err.snippet.duplicate".into());
        }
    }
    Ok(())
}

/// Merges exported or synced content; existing ids (profiles and snippets) are skipped.
/// If `sanitize_untrusted` is true (import from an exported file), auto-run fields are cleared for safety.
/// Returns the number of added profiles.
fn merge(d: &mut Payload, incoming: &Payload, sanitize_untrusted: bool) -> usize {
    let mut seen: HashSet<String> = d.profiles.iter().map(|p| p.id.clone()).collect();
    let start = d.profiles.len();
    for p in &incoming.profiles {
        if seen.contains(&p.id) {
            continue;
        }
        let mut p = p.clone();
        if sanitize_untrusted {
            // In imported profiles, the auto-run command, tunnels, agent forwarding and trusted X11 forwarding
            // (full access to the local display) are cleared for safety.
            p.startup_command = None;
            p.tunnels.clear();
            p.forward_agent = false;
            p.forward_x11_trusted = false;
        }
        let valid_ssh_key = incoming
            .ssh_keys
            .get(&p.id)
            .filter(|k| crate::secrets::validate_ssh_key(&k.0).is_ok());
        if profiles::validate_with_embedded_key(&mut p, valid_ssh_key.is_some()).is_err()
            || !seen.insert(p.id.clone())
        {
            continue;
        }
        if let Some(s) = incoming.secrets.get(&p.id) {
            d.secrets.insert(p.id.clone(), s.clone());
        }
        // Same check as totp_set: an invalid secret would only produce wrong codes.
        if let Some(t) = incoming.totp.get(&p.id)
            && let Ok(secret) = crate::totp::parse_secret(&t.0)
        {
            d.totp.insert(p.id.clone(), Secret(secret.to_string()));
        }
        if let Some(s) = incoming.proxy_secrets.get(&p.id)
            && p.proxy.as_ref().is_some_and(|x| x.username.is_some())
        {
            d.proxy_secrets.insert(p.id.clone(), s.clone());
        }
        if let Some(k) = valid_ssh_key {
            d.ssh_keys.insert(p.id.clone(), k.clone());
        }
        d.profiles.push(p);
    }
    // An unresolvable or rule-breaking jump host link is removed.
    for i in start..d.profiles.len() {
        if profiles::check_jump(&d.profiles, &d.profiles[i]).is_err() {
            d.profiles[i].jump_profile_id = None;
        }
    }

    let mut lines: HashSet<String> = d
        .known_hosts
        .lines()
        .map(|l| l.trim().to_string())
        .collect();
    // `[host]:22` names the same entry as `host` (OpenSSH only brackets other ports).
    let normalize = |h: &str| {
        let hl = h.to_ascii_lowercase();
        match hl.strip_prefix('[').and_then(|r| r.strip_suffix("]:22")) {
            Some(host) => host.to_string(),
            None => hl,
        }
    };
    // Collect host names already in the current known_hosts (lowercase + hashed lines):
    // an import must not add a second/different key for an existing host and suppress the MITM warning.
    let mut existing_plain: HashSet<String> = HashSet::new();
    let mut existing_hashed: Vec<String> = Vec::new();
    for l in d
        .known_hosts
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
    {
        let mut f = l.split_whitespace();
        let first = f.next().unwrap_or("");
        let host_field = if first.starts_with('@') {
            f.next().unwrap_or("")
        } else {
            first
        };
        for h in host_field.split(',').filter(|s| !s.is_empty()) {
            if h.starts_with("|1|") {
                existing_hashed.push(h.to_string());
            } else {
                existing_plain.insert(normalize(h));
            }
        }
    }
    for line in incoming.known_hosts.lines().map(str::trim) {
        // Lines over the limit are not taken; otherwise later known_hosts_update calls would always fail.
        if d.known_hosts.len() + line.len() + 2 > MAX_KNOWN_HOSTS_BYTES {
            break;
        }
        if line.is_empty() || lines.contains(line) {
            continue;
        }
        let host_field = line.split_whitespace().next().unwrap_or("");
        if !host_field.starts_with('#') {
            // Marker lines (@cert-authority, @revoked) and wildcard/negated patterns are rejected: the UI does not
            // list them (so they could not be removed) and they would apply to hosts the user never verified.
            if host_field.starts_with('@') || host_field.contains(['*', '?', '!']) {
                continue;
            }
            let conflicts = host_field.split(',').filter(|s| !s.is_empty()).any(|h| {
                if h.starts_with('|') {
                    !h.starts_with("|1|")
                        || !existing_hashed.is_empty()
                        || existing_plain
                            .iter()
                            .any(|p| crate::ssh::matches_hashed_host(h, p))
                } else {
                    let hl = normalize(h);
                    let user_known = if let Some(rest) = hl.strip_prefix('[')
                        && let Some((host, port_str)) = rest.split_once("]:")
                        && let Ok(port) = port_str.parse::<u16>()
                    {
                        russh::keys::known_hosts::known_host_keys(host, port)
                            .map(|v| !v.is_empty())
                            .unwrap_or(false)
                    } else {
                        russh::keys::known_hosts::known_host_keys(&hl, 22)
                            .map(|v| !v.is_empty())
                            .unwrap_or(false)
                    };
                    existing_plain.contains(&hl)
                        || user_known
                        || existing_hashed
                            .iter()
                            .any(|eh| crate::ssh::matches_hashed_host(eh, &hl))
                }
            });
            if conflicts {
                continue;
            }
        }
        if lines.insert(line.to_string()) {
            if !d.known_hosts.is_empty() && !d.known_hosts.ends_with('\n') {
                d.known_hosts.push('\n');
            }
            d.known_hosts.push_str(line);
            d.known_hosts.push('\n');
        }
    }

    let mut ids: HashSet<String> = d.snippets.iter().map(|s| s.id.clone()).collect();
    for s in &incoming.snippets {
        if d.snippets.len() >= MAX_SNIPPETS {
            break;
        }
        if validate_snippet(s).is_ok() && ids.insert(s.id.clone()) {
            d.snippets.push(s.clone());
        }
    }
    d.profiles.len() - start
}

// ---------- vault state ----------

struct Unlocked {
    sealer: Sealer,
    data: Payload,
}

pub struct Vault {
    config_dir: PathBuf,
    /// Folder holding the vault file (default `config_dir`; may be a custom folder for BYO sync).
    vault_dir: PathBuf,
    data_dir: PathBuf,
    /// Parameters for new keys (unlocking uses the ones in the file header)
    kdf: Kdf,
    open: Option<Unlocked>,
    /// After a manual or automatic lock, the master password is required for this session.
    locked_in_session: bool,
    fails: u32,
    /// (mtime, size) stamp of the last read/written `vault.xaxa` (for merging external Syncthing/Nextcloud changes);
    /// size catches external changes within the mtime resolution.
    last_stamp: Option<(std::time::SystemTime, u64)>,
}

const VAULT_DIR_POINTER: &str = "vault-dir.txt";

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VaultLocation {
    pub dir: String,
    pub is_custom: bool,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    /// Number of profiles added
    pub added: usize,
    /// App settings carried in the export file, if any
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<Value>,
}

impl Vault {
    fn new(config_dir: PathBuf, data_dir: PathBuf, kdf: Kdf) -> Self {
        let vault_dir = fs::read_to_string(config_dir.join(VAULT_DIR_POINTER))
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !profiles::is_unc_path(s))
            .map(PathBuf::from)
            .filter(|p| p.is_absolute() && p.is_dir())
            .unwrap_or_else(|| config_dir.clone());
        Vault {
            config_dir,
            vault_dir,
            data_dir,
            kdf,
            open: None,
            locked_in_session: false,
            fails: 0,
            last_stamp: None,
        }
    }

    fn path(&self) -> PathBuf {
        self.vault_dir.join("vault.xaxa")
    }
    fn backup_path(&self) -> PathBuf {
        self.vault_dir.join("vault.xaxa.bak")
    }
    fn disk_stamp(&self) -> Option<(std::time::SystemTime, u64)> {
        let m = fs::metadata(self.path()).ok()?;
        Some((m.modified().ok()?, m.len()))
    }
    fn location(&self) -> VaultLocation {
        VaultLocation {
            dir: self.vault_dir.display().to_string(),
            is_custom: self.vault_dir != self.config_dir,
        }
    }
    fn history_path(&self) -> PathBuf {
        self.config_dir.join("history.xaxa")
    }

    fn history_bak_path(&self) -> PathBuf {
        self.config_dir.join("history.xaxa.bak")
    }
    fn legacy_profiles(&self) -> PathBuf {
        self.config_dir.join("profiles.json")
    }
    fn legacy_known_hosts(&self) -> PathBuf {
        self.data_dir.join("known_hosts")
    }

    fn status(&self) -> VaultStatus {
        VaultStatus {
            // If unreadable, treat it as existing: the first-run screen must not lead to overwriting an existing vault.
            exists: self.path().try_exists().unwrap_or(true),
            unlocked: self.open.is_some(),
            legacy_profiles: self.legacy_profiles().try_exists().unwrap_or(false),
            id: self
                .data()
                .ok()
                .map(|d| d.id.clone())
                .filter(|id| !id.is_empty()),
        }
    }

    fn set_open(&mut self, open: Option<Unlocked>) {
        UNLOCKED.store(open.is_some(), Ordering::SeqCst);
        self.open = open;
    }

    fn data(&self) -> CmdResult<&Payload> {
        self.open
            .as_ref()
            .map(|u| &u.data)
            .ok_or_else(|| LOCKED.into())
    }

    /// Keeps the previous file as `.bak`, then writes the new one atomically.
    fn write(&self, sealer: &Sealer, data: &Payload) -> CmdResult<()> {
        let bytes = sealer.seal(VAULT_MAGIC, data)?;
        // A vault over the read limit (read_vault_file) is not written: otherwise the next unlock would fail.
        if bytes.len() as u64 > MAX_IMPORT_BYTES {
            return Err("err.fs.tooBig".into());
        }
        ensure_private_dir(&self.config_dir)?;
        let path = self.path();
        match read_vault_file(&path) {
            // Only a previous file that opens with this key is backed up: a corrupt main file must not overwrite a good `.bak`.
            Ok(old)
                if unseal_with(
                    VAULT_MAGIC,
                    &old,
                    |_, _| Ok(sealer.key.clone()),
                    UNKNOWN_FORMAT,
                )
                .is_ok() =>
            {
                write_atomic(&self.backup_path(), &old)?
            }
            Ok(_) => {}
            // A missing or oversized file (which this key cannot open) is not backed up.
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::FileTooLarge
                ) => {}
            Err(e) => return Err(crate::err!("err.vault.read", error = e)),
        }
        write_atomic(&path, &bytes)
    }

    /// Modifies a copy; if writing to disk fails, the in-memory state is unchanged.
    /// If an external sync tool (Syncthing/Nextcloud etc.) updated the file, merges before writing.
    fn update<T>(&mut self, f: impl FnOnce(&mut Payload) -> CmdResult<T>) -> CmdResult<T> {
        let u = self.open.as_ref().ok_or(LOCKED)?;
        let mut next = self.with_external_changes()?;
        let out = f(&mut next)?;
        next.purge_trash(now_ms());
        self.write(&u.sealer, &next)?;
        self.last_stamp = self.disk_stamp();
        if let Some(u) = self.open.as_mut() {
            u.data = next;
        }
        Ok(out)
    }

    /// A copy of the open data with changes an external sync tool wrote to the file merged in.
    fn with_external_changes(&self) -> CmdResult<Payload> {
        let u = self.open.as_ref().ok_or(LOCKED)?;
        let mut next = u.data.clone();
        if let Some(cur_stamp) = self.disk_stamp()
            && self.last_stamp.is_some_and(|prev| cur_stamp != prev)
        {
            // Sync tools keep the source mtime (it may go backwards): only a difference is checked.
            // If the external file does not open with this key (password changed on another device, file corrupt), it is not overwritten.
            let bytes = read_vault_file(&self.path())
                .map_err(|e| crate::err!("err.vault.read", error = e))?;
            let (_, external) = unseal_with(
                VAULT_MAGIC,
                &bytes,
                |_, _| Ok(u.sealer.key.clone()),
                EXTERNAL_CHANGED,
            )
            .map_err(|_| EXTERNAL_CHANGED)?;
            merge(&mut next, &external, false);
        }
        Ok(next)
    }

    /// Merges external disk changes (from Syncthing/Nextcloud/iCloud/OneDrive) into the open in-memory vault
    /// without writing back to disk. Returns Ok(true) if new external changes were merged.
    fn sync_from_disk(&mut self) -> CmdResult<bool> {
        if self.open.is_none() {
            return Ok(false);
        }
        let Some(cur_stamp) = self.disk_stamp() else {
            return Ok(false);
        };
        if !self.last_stamp.is_some_and(|prev| cur_stamp != prev) {
            return Ok(false);
        }
        let merged = self.with_external_changes()?;
        self.last_stamp = Some(cur_stamp);
        if let Some(u) = self.open.as_mut() {
            u.data = merged;
        }
        Ok(true)
    }

    fn create(&mut self, password: &str) -> CmdResult<()> {
        check_password(password)?;
        if self
            .path()
            .try_exists()
            .map_err(|e| crate::err!("err.vault.check", error = e))?
        {
            return Err("err.vault.exists".into());
        }
        let mut data = Payload::empty();
        data.id = new_vault_id()?;
        let mut ids = HashSet::new();
        for mut p in profiles::load_legacy(&self.legacy_profiles())? {
            p.jump_profile_id = None;
            if profiles::validate(&mut p).is_ok() && ids.insert(p.id.clone()) {
                data.profiles.push(p);
            }
        }
        // Size-capped: a larger known_hosts would make every later host key save fail.
        match crate::types::read_bytes_capped(
            &self.legacy_known_hosts(),
            MAX_KNOWN_HOSTS_BYTES as u64,
        ) {
            Ok(bytes) => {
                data.known_hosts = String::from_utf8(bytes)
                    .map_err(|e| crate::err!("err.vault.legacyKnownHosts", error = e))?;
            }
            Err(crate::types::ReadCappedErr::Io(e)) if e.kind() == io::ErrorKind::NotFound => {}
            Err(crate::types::ReadCappedErr::Io(e)) => {
                return Err(crate::err!("err.vault.legacyKnownHosts", error = e));
            }
            Err(crate::types::ReadCappedErr::TooBig) => {
                return Err(crate::err!(
                    "err.vault.legacyKnownHosts",
                    error = "err.fs.tooBig"
                ));
            }
            Err(crate::types::ReadCappedErr::NotFile) => {
                return Err(crate::err!(
                    "err.vault.legacyKnownHosts",
                    error = "err.fs.invalidPath"
                ));
            }
        }
        let sealer = Sealer::new(password, self.kdf)?;
        self.write(&sealer, &data)?;
        self.set_open(Some(Unlocked { sealer, data }));
        self.fails = 0;
        self.last_stamp = self.disk_stamp();
        // Vault written; the old unencrypted files are no longer needed.
        for p in [self.legacy_profiles(), self.legacy_known_hosts()] {
            if let Err(e) = remove_if_exists(&p) {
                eprintln!("{e}");
            }
        }
        Ok(())
    }

    /// Always verifies against the file (even when unlocked); a wrong password increments `fails`.
    /// If the main file is corrupt (format/JSON error), automatically tries the `.bak` backup.
    fn unlock(&mut self, password: &str) -> CmdResult<()> {
        let bytes = match read_vault_file(&self.path()) {
            Ok(b) => b,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return Err("err.vault.notFound".into());
            }
            Err(e) => return Err(crate::err!("err.vault.read", error = e)),
        };
        let res = match unseal_checked(
            VAULT_MAGIC,
            &bytes,
            |salt, kdf| derive(password, salt, kdf),
            WRONG_PASSWORD,
        ) {
            Err((e, true)) => {
                if let Ok(bak) = read_vault_file(&self.backup_path()) {
                    unseal(VAULT_MAGIC, &bak, password, WRONG_PASSWORD)
                } else {
                    Err(e)
                }
            }
            Err((e, false)) => Err(e),
            Ok(v) => Ok(v),
        };
        match res {
            Ok((sealer, data)) => {
                self.set_open(Some(Unlocked { sealer, data }));
                self.fails = 0;
                self.last_stamp = self.disk_stamp();
                self.after_unlock();
                Ok(())
            }
            Err(e) => {
                if e == WRONG_PASSWORD {
                    self.fails = self.fails.saturating_add(1);
                }
                Err(e)
            }
        }
    }

    /// Unlocks with the remembered key; REMEMBER_STALE if the key is not for this vault (password changed, vault reset).
    /// If the main file is corrupt, tries the `.bak` backup; a corrupt file does not delete the remembered key.
    fn unlock_with_key(&mut self, key: &[u8; 32]) -> CmdResult<()> {
        let bytes = match read_vault_file(&self.path()) {
            Ok(b) => b,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return Err("err.vault.notFound".into());
            }
            Err(e) => return Err(crate::err!("err.vault.read", error = e)),
        };
        let res = match unseal_checked(
            VAULT_MAGIC,
            &bytes,
            |_, _| Ok(Zeroizing::new(*key)),
            REMEMBER_STALE,
        ) {
            Err((e, true)) => {
                if let Ok(bak) = read_vault_file(&self.backup_path()) {
                    unseal_with(
                        VAULT_MAGIC,
                        &bak,
                        |_, _| Ok(Zeroizing::new(*key)),
                        REMEMBER_STALE,
                    )
                } else {
                    Err(e)
                }
            }
            Err((e, false)) => Err(e),
            Ok(v) => Ok(v),
        };
        let (sealer, data) = res?;
        self.set_open(Some(Unlocked { sealer, data }));
        self.fails = 0;
        self.last_stamp = self.disk_stamp();
        self.after_unlock();
        Ok(())
    }

    /// Right after unlock: trash entries past their age (with their secrets) are removed from the file too, not only
    /// at the next write, and a vault from before ids gets its id. A failed write keeps the vault unlocked; the next
    /// write purges, the next unlock retries the id.
    fn after_unlock(&mut self) {
        let now = now_ms();
        let Ok(d) = self.data() else { return };
        let (expired, no_id) = (
            d.trash.iter().any(|t| trash_expired(t, now)),
            d.id.is_empty(),
        );
        if (expired || no_id)
            && let Err(e) = self.update(|d| {
                if d.id.is_empty() {
                    d.id = new_vault_id()?;
                }
                Ok(())
            })
        {
            eprintln!("Could not update the vault after unlock: {e}");
        }
    }

    fn key(&self) -> CmdResult<Zeroizing<[u8; 32]>> {
        Ok(self.open.as_ref().ok_or(LOCKED)?.sealer.key.clone())
    }

    fn require_startup_unlock(&self) -> CmdResult<()> {
        if self.locked_in_session {
            return Err("err.vault.passwordRequired".into());
        }
        Ok(())
    }

    fn unlock_remembered(&mut self, key: &[u8; 32]) -> CmdResult<()> {
        self.require_startup_unlock()?;
        self.unlock_with_key(key)
    }

    fn lock(&mut self) {
        self.locked_in_session = true;
        self.set_open(None);
    }

    fn change_password(&mut self, current: &str, next: &str) -> CmdResult<()> {
        let matches = {
            let s = &self.open.as_ref().ok_or(LOCKED)?.sealer;
            let key = derive(current, &s.salt, s.kdf)?;
            key.iter()
                .zip(s.key.iter())
                .fold(0u8, |acc, (a, b)| acc | (a ^ b))
                == 0
        };
        if !matches {
            self.fails = self.fails.saturating_add(1);
            return Err(WRONG_PASSWORD.into());
        }
        check_password(next)?;
        // Like update(): changes synced from another device are merged in, not overwritten.
        let data = self.with_external_changes()?;
        let history = self.history_read(&self.open.as_ref().ok_or(LOCKED)?.sealer);
        let sealer = Sealer::new(next, self.kdf)?;
        let bytes = sealer.seal(VAULT_MAGIC, &data)?;
        ensure_private_dir(&self.config_dir)?;
        write_atomic(&self.path(), &bytes)?;
        self.last_stamp = self.disk_stamp();
        // History is re-sealed with the new key; if that fails it is dropped (the old key must not open it).
        let resealed = if history.is_empty() {
            remove_if_exists(&self.history_path())
        } else {
            self.history_write(&sealer, &history)
        };
        if let Err(e) = resealed {
            let _ = remove_if_exists(&self.history_path());
            eprintln!("Could not re-seal the history: {e}");
        }
        if let Some(u) = self.open.as_mut() {
            u.sealer = sealer;
            u.data = data;
        }
        self.fails = 0;
        // Do not leave a backup that opens with the old password: it may have been changed because it leaked.
        if let Err(e) = write_atomic(&self.backup_path(), &bytes) {
            let _ = remove_if_exists(&self.backup_path());
            eprintln!("Could not update the backup vault: {e}");
        }
        Ok(())
    }

    fn reset(&mut self) -> CmdResult<()> {
        self.set_open(None);
        self.fails = 0;
        // Moved to a timestamped backup instead of deleted, so a corrupt or accidentally reset vault can be recovered.
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        for p in [self.path(), self.backup_path()] {
            if p.exists() {
                let mut archived = p.as_os_str().to_os_string();
                archived.push(format!(".reset-{stamp}-{}", uuid::Uuid::new_v4().simple()));
                if let Err(e) = fs::rename(&p, &archived)
                    && e.kind() != io::ErrorKind::NotFound
                {
                    return Err(crate::err!("err.vault.write", error = e));
                }
            }
        }
        for p in [
            self.legacy_profiles(),
            self.legacy_known_hosts(),
            self.history_path(),
        ] {
            remove_if_exists(&p)?;
        }
        Ok(())
    }

    /// Writes an export file: the vault without its trash, plus the app settings (`settings`, optional).
    fn export(&self, path: &str, password: &str, settings: Option<Value>) -> CmdResult<()> {
        let path = absolute(path)?;
        let mut data = self.data()?.clone();
        check_password(password)?;
        if settings.as_ref().is_some_and(|v| !settings_ok(v)) {
            return Err("err.vault.payload".into());
        }
        data.trash.clear();
        data.id.clear();
        data.settings = settings;
        let bytes = Sealer::new(password, self.kdf)?.seal(EXPORT_MAGIC, &data)?;
        write_atomic(path, &bytes)
    }

    fn import(&mut self, path: &str, password: &str) -> CmdResult<ImportResult> {
        let path = absolute(path)?;
        self.data()?;
        let bytes =
            crate::types::read_bytes_capped(path, MAX_IMPORT_BYTES).map_err(|e| match e {
                crate::types::ReadCappedErr::NotFile => {
                    crate::err!("err.fs.read", error = "not a regular file")
                }
                crate::types::ReadCappedErr::TooBig => "err.fs.tooBig".to_string(),
                crate::types::ReadCappedErr::Io(io) => crate::err!("err.fs.read", error = io),
            })?;
        let (_, mut incoming) = unseal(EXPORT_MAGIC, &bytes, password, WRONG_FILE_PASSWORD)?;
        let settings = incoming.settings.take().filter(settings_ok);
        let added = self.update(|d| Ok(merge(d, &incoming, true)))?;
        Ok(ImportResult { added, settings })
    }

    /// Events sealed with the vault key. A missing or unreadable file (another vault, corrupt) is an empty history.
    fn history_read(&self, sealer: &Sealer) -> Vec<Value> {
        let Ok(bytes) = read_vault_file(&self.history_path()) else {
            return Vec::new();
        };
        let events = decrypt(
            HISTORY_MAGIC,
            &bytes,
            |_, _| Ok(sealer.key.clone()),
            UNKNOWN_FORMAT,
        )
        .ok()
        .and_then(|(_, buf)| serde_json::from_slice(&buf).ok());
        events.unwrap_or_else(|| {
            // The next append replaces the file: the first unreadable one is kept aside (never overwritten).
            let bak = self.history_bak_path();
            if !bak.exists()
                && let Err(e) = write_atomic(&bak, &bytes)
            {
                eprintln!("Could not keep the unreadable history: {e}");
            }
            Vec::new()
        })
    }

    fn history_write(&self, sealer: &Sealer, events: &[Value]) -> CmdResult<()> {
        let bytes = sealer.seal(HISTORY_MAGIC, &events)?;
        ensure_private_dir(&self.config_dir)?;
        write_atomic(&self.history_path(), &bytes)
    }

    fn history_get(&self) -> CmdResult<Vec<Value>> {
        Ok(self.history_read(&self.open.as_ref().ok_or(LOCKED)?.sealer))
    }

    fn history_append(&self, events: Vec<Value>) -> CmdResult<()> {
        let u = self.open.as_ref().ok_or(LOCKED)?;
        if events.len() > HISTORY_MAX_BATCH {
            return Err(HISTORY_BAD.into());
        }
        // An invalid or oversized event is dropped alone: it must not cost the rest of the batch.
        let events: Vec<Value> = events.into_iter().filter(valid_history_event).collect();
        if events.is_empty() {
            return Ok(());
        }
        let mut all = self.history_read(&u.sealer);
        all.extend(events);
        cap_history(&mut all, now_ms());
        self.history_write(&u.sealer, &all)
    }

    fn history_clear(&self) -> CmdResult<()> {
        self.open.as_ref().ok_or(LOCKED)?;
        remove_if_exists(&self.history_path())
    }
}

// ---------- process-wide state (Tauri commands and other modules) ----------

/// Reads the vault and its backup with a size cap: a corrupt or deliberately inflated file must not exhaust memory (SEC-02).
fn read_vault_file(path: &Path) -> io::Result<Vec<u8>> {
    use crate::types::ReadCappedErr;
    crate::types::read_bytes_capped(path, MAX_IMPORT_BYTES).map_err(|e| match e {
        ReadCappedErr::Io(e) => e,
        ReadCappedErr::TooBig => io::Error::from(io::ErrorKind::FileTooLarge),
        ReadCappedErr::NotFile => io::Error::from(io::ErrorKind::InvalidInput),
    })
}

struct Global {
    vault: Mutex<Vault>,
    /// Serializes unlock attempts so the delay cannot be bypassed with parallel attempts.
    gate: tokio::sync::Mutex<()>,
    app: AppHandle,
}

static GLOBAL: OnceLock<Global> = OnceLock::new();

/// Returns the folder holding the vault (BYO sync: Syncthing / Nextcloud / iCloud / Git).
/// Sync commands run on the main thread; since the vault lock is held during unlock/password change (Argon2),
/// wait on a separate thread so the UI does not freeze.
#[tauri::command]
pub async fn vault_location_get() -> CmdResult<VaultLocation> {
    tokio::task::spawn_blocking(|| Ok(vault()?.location()))
        .await
        .map_err(|e| crate::err!("err.vault.read", error = e))?
}

/// Moves the vault folder to a custom folder, or back to the default with `None`.
/// If the target already has a `vault.xaxa`, the vault is locked (the user unlocks the synced vault with its password).
#[tauri::command(async)]
pub fn vault_location_set(dir: Option<String>) -> CmdResult<VaultLocation> {
    let mut v = vault()?;
    v.data()?;
    let target_dir = match dir {
        Some(d) if !d.trim().is_empty() => {
            let trimmed = d.trim();
            if profiles::is_unc_path(trimmed) {
                return Err("err.fs.invalidPath".into());
            }
            let p = PathBuf::from(trimmed);
            if !p.is_absolute() || !p.is_dir() {
                return Err("err.fs.invalidPath".into());
            }
            p
        }
        _ => v.config_dir.clone(),
    };
    // Compared canonically: another spelling of the same folder (symlink, letter case) is not a move.
    // The canonical form is not stored: a Windows `\\?\` path would be rejected as UNC on the next start.
    let same_dir = |a: &Path, b: &Path| {
        a == b || matches!((fs::canonicalize(a), fs::canonicalize(b)), (Ok(x), Ok(y)) if x == y)
    };
    if same_dir(&target_dir, &v.vault_dir) {
        return Ok(v.location());
    }
    let target_dir = if same_dir(&target_dir, &v.config_dir) {
        v.config_dir.clone()
    } else {
        target_dir
    };
    let set_aside = |p: &Path| {
        let mut stale = p.as_os_str().to_os_string();
        stale.push(format!(".stale-{}", uuid::Uuid::new_v4().simple()));
        fs::rename(p, &stale).map_err(|e| crate::err!("err.vault.write", error = e))
    };
    let target_vault = target_dir.join("vault.xaxa");
    let src_vault = v.path();
    let pointer = v.config_dir.join(VAULT_DIR_POINTER);
    // Copy the vault first, then write the pointer: if the copy fails, the pointer must not point to a folder without a vault.
    // The copy in the default folder is a stale leftover of our move; it is set aside (not deleted) so it is not opened.
    if target_dir == v.config_dir && target_vault.exists() && src_vault.exists() {
        set_aside(&target_vault)?;
    }
    let target_exists = target_vault.exists();
    if !target_exists && src_vault.exists() {
        // A `.bak` without its vault is stale (it may still open with an old password): unlock must not fall back to it.
        let target_bak = target_dir.join("vault.xaxa.bak");
        if target_bak.exists() {
            set_aside(&target_bak)?;
        }
        let bytes =
            read_vault_file(&src_vault).map_err(|e| crate::err!("err.vault.read", error = e))?;
        write_atomic(&target_vault, &bytes)?;
    }
    if target_dir == v.config_dir {
        remove_if_exists(&pointer)?;
    } else {
        ensure_private_dir(&v.config_dir)?;
        write_atomic(&pointer, target_dir.to_string_lossy().as_bytes())?;
    }
    v.vault_dir = target_dir;
    v.last_stamp = v.disk_stamp();
    let location = v.location();
    if target_exists {
        // The target has a vault synced from another device: lock so the user unlocks that vault.
        v.lock();
        drop(v);
        locked()?;
    }
    Ok(location)
}

/// After a lock: the "Connect once" host trust ends with the vault session, and every window is told.
fn locked() -> CmdResult<()> {
    let app = &global()?.app;
    app.state::<crate::ssh::SshState>().forget_session_keys();
    app.emit("vault-locked", ()).map_err(|e| e.to_string())
}

/// Clears the in-memory vault key and data when the app shuts down.
pub fn lock_all() {
    if let Some(g) = GLOBAL.get() {
        lock_ignoring_poison(&g.vault).lock();
    }
}

/// Called once from `setup`.
/// Portable mode: if a `portable` / `portable.flag` file or a `data/` directory sits next to the
/// executable, store `vault.xaxa` and `history.xaxa` inside `<exe_dir>/data` instead of OS profile dirs.
pub fn portable_data_dir_for(exe_path: &Path) -> Option<PathBuf> {
    let dir = exe_path.parent()?;
    let has_marker = dir.join("portable").exists()
        || dir.join("portable.flag").exists()
        || dir.join("data").is_dir();
    has_marker.then(|| dir.join("data"))
}

pub fn portable_data_dir() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .and_then(|exe| portable_data_dir_for(&exe))
}

pub fn init(app: &AppHandle) -> CmdResult<()> {
    let (config_dir, data_dir) = if let Some(portable) = portable_data_dir() {
        fs::create_dir_all(&portable).map_err(|e| crate::err!("err.vault.configDir", error = e))?;
        (portable.clone(), portable)
    } else {
        let config_dir = app
            .path()
            .app_config_dir()
            .map_err(|e| crate::err!("err.vault.configDir", error = e))?;
        let data_dir = app
            .path()
            .app_data_dir()
            .map_err(|e| crate::err!("err.vault.dataDir", error = e))?;
        (config_dir, data_dir)
    };
    let global = Global {
        vault: Mutex::new(Vault::new(config_dir, data_dir, KDF_DEFAULT)),
        gate: tokio::sync::Mutex::new(()),
        app: app.clone(),
    };
    GLOBAL
        .set(global)
        .map_err(|_| "err.vault.alreadyInit".to_string())?;
    start_sync_watcher(app.clone());
    Ok(())
}

/// Polls `vault.xaxa` metadata every 5 s while unlocked; if an external sync tool updated the file,
/// merges it in memory and notifies the main window to refresh profiles and snippets.
fn start_sync_watcher(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(5));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        interval.tick().await; // skip immediate tick at startup
        loop {
            interval.tick().await;
            if !is_unlocked() {
                continue;
            }
            let synced = tokio::task::spawn_blocking(|| {
                vault().ok().and_then(|mut v| v.sync_from_disk().ok())
            })
            .await
            .ok()
            .flatten()
            .unwrap_or(false);
            if synced {
                let _ = app.emit_to("main", "vault-synced", ());
            }
        }
    });
}

fn global() -> CmdResult<&'static Global> {
    GLOBAL.get().ok_or_else(|| "err.vault.notInit".into())
}

fn lock_ignoring_poison<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    // Changes are made on a copy and applied in one assignment, so a poisoned state is consistent.
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn vault() -> CmdResult<MutexGuard<'static, Vault>> {
    Ok(lock_ignoring_poison(&global()?.vault))
}

/// While locked, Err("err.vault.locked").
pub fn read<T>(f: impl FnOnce(&Payload) -> CmdResult<T>) -> CmdResult<T> {
    f(vault()?.data()?)
}

/// Modifies and saves to disk (under the same lock). While locked, Err("err.vault.locked").
pub fn update<T>(f: impl FnOnce(&mut Payload) -> CmdResult<T>) -> CmdResult<T> {
    vault()?.update(f)
}

/// known_hosts content in the vault (OpenSSH format; empty if none). While locked, Err("err.vault.locked").
pub fn known_hosts_get() -> CmdResult<String> {
    read(|d| Ok(d.known_hosts.clone()))
}

/// Read-modify-write known_hosts under the vault lock: `f` returns the new content (Some) or no change (None).
/// The same lock also guards known_hosts_remove; concurrent add/remove never clobber each other. While locked, Err("err.vault.locked").
pub fn known_hosts_update(f: impl FnOnce(&str) -> CmdResult<Option<String>>) -> CmdResult<()> {
    update(|d| apply_known_hosts(d, f))
}

fn apply_known_hosts(
    d: &mut Payload,
    f: impl FnOnce(&str) -> CmdResult<Option<String>>,
) -> CmdResult<()> {
    if let Some(content) = f(&d.known_hosts)? {
        if content.len() > MAX_KNOWN_HOSTS_BYTES {
            return Err("err.knownHosts.tooBig".into());
        }
        d.known_hosts = content;
    }
    Ok(())
}

/// The wrong-password delay is applied with a Tokio timer after the lock is released (does not block a worker).
async fn with_fail_delay<T: Send + 'static>(
    op: impl FnOnce(&mut Vault) -> CmdResult<T> + Send + 'static,
) -> CmdResult<T> {
    let g = global()?;
    let _gate = g.gate.lock().await;
    let (result, delay) =
        tokio::task::spawn_blocking(move || attempt(&mut lock_ignoring_poison(&g.vault), op))
            .await
            .map_err(|e| crate::err!("err.vault.read", error = e))?;
    if !delay.is_zero() {
        tokio::time::sleep(delay).await;
    }
    result
}

/// Runs the operation and returns the delay to apply on a wrong password.
fn attempt<T>(
    v: &mut Vault,
    op: impl FnOnce(&mut Vault) -> CmdResult<T>,
) -> (CmdResult<T>, Duration) {
    let result = op(v);
    let delay = match &result {
        Err(e) if e == WRONG_PASSWORD => fail_delay(v.fails),
        _ => Duration::ZERO,
    };
    (result, delay)
}

#[tauri::command]
pub async fn vault_status() -> CmdResult<VaultStatus> {
    tokio::task::spawn_blocking(|| Ok(vault()?.status()))
        .await
        .map_err(|e| crate::err!("err.vault.read", error = e))?
}

#[tauri::command]
pub async fn vault_create(password: String) -> CmdResult<()> {
    tokio::task::spawn_blocking(move || {
        let password = Zeroizing::new(password);
        vault()?.create(&password)
    })
    .await
    .map_err(|e| crate::err!("err.vault.write", error = e))?
}

#[tauri::command]
pub async fn vault_unlock(password: String) -> CmdResult<()> {
    let password = Zeroizing::new(password);
    with_fail_delay(move |v| v.unlock(&password)).await
}

#[tauri::command]
pub async fn vault_lock() -> CmdResult<()> {
    tokio::task::spawn_blocking(|| {
        vault()?.lock();
        locked()
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn vault_change_password(current: String, next: String) -> CmdResult<()> {
    let (current, next) = (Zeroizing::new(current), Zeroizing::new(next));
    // The new key is taken under the same vault lock: a lock right after the change must not leave the old key
    // remembered (or fail a change that already succeeded).
    let key = with_fail_delay(move |v| {
        v.change_password(&current, &next)?;
        v.key()
    })
    .await?;
    // The old remembered key no longer unlocks: replace it with the new one if present
    tokio::task::spawn_blocking(move || {
        if keychain::load().is_ok_and(|k| k.is_some()) {
            keychain::store(&key)?;
        }
        Ok(())
    })
    .await
    .map_err(|e| crate::err!("err.vault.keychain", error = e))?
}

#[tauri::command]
pub async fn vault_reset() -> CmdResult<()> {
    tokio::task::spawn_blocking(|| {
        reset_and_close_sessions()?;
        keychain::delete()
    })
    .await
    .map_err(|e| crate::err!("err.vault.write", error = e))?
}

/// Reset is allowed on the lock screen and lets anyone create a new vault: the old owner's live sessions (root shells,
/// tunnels, transfers) must end with it, or the new vault would unlock straight into them. Sessions are closed even if
/// the reset fails halfway (the vault file may already be gone). Blocking: call outside async code.
pub(crate) fn reset_and_close_sessions() -> CmdResult<()> {
    let app = &global()?.app;
    // reset() locks first, so guard_locked keeps new sessions from opening while these close.
    let res = vault()?.reset();
    crate::close_all_sessions(app);
    app.state::<crate::ssh::SshState>().forget_session_keys();
    res
}

/// "Remember on this device": writes the unlocked vault's key to the OS keyring or deletes it from there.
#[tauri::command]
pub async fn vault_remember(enabled: bool) -> CmdResult<()> {
    tokio::task::spawn_blocking(move || {
        if enabled {
            keychain::store(&*vault()?.key()?)
        } else {
            keychain::delete()
        }
    })
    .await
    .map_err(|e| crate::err!("err.vault.keychain", error = e))?
}

/// Unlocks with the remembered key. err.vault.rememberMissing if there is none; if invalid it is deleted and err.vault.rememberStale.
#[tauri::command]
pub async fn vault_unlock_remembered() -> CmdResult<()> {
    tokio::task::spawn_blocking(|| {
        vault()?.require_startup_unlock()?;
        let key = keychain::load()?.ok_or("err.vault.rememberMissing")?;
        // The vault may have been locked while waiting on the keyring. The final check runs under the vault lock.
        let res = vault()?.unlock_remembered(&key);
        if res.as_ref().is_err_and(|e| e == REMEMBER_STALE) {
            keychain::delete()?;
        }
        res
    })
    .await
    .map_err(|e| crate::err!("err.vault.keychain", error = e))?
}

/// OS keyring (macOS Keychain, Windows Credential Manager, Linux Secret Service). Value: the key in hex.
mod keychain {
    use zeroize::Zeroizing;

    use crate::types::CmdResult;

    fn entry() -> CmdResult<keyring::Entry> {
        keyring::Entry::new("xaxa-terminal", "vault-key")
            .map_err(|e| crate::err!("err.vault.keychain", error = e))
    }

    pub fn store(key: &[u8; 32]) -> CmdResult<()> {
        let hex = super::hex_encode(key);
        entry()?
            .set_password(&hex)
            .map_err(|e| crate::err!("err.vault.keychain", error = e))
    }

    pub fn load() -> CmdResult<Option<Zeroizing<[u8; 32]>>> {
        match entry()?.get_password() {
            Ok(s) => Ok(super::hex_decode(&Zeroizing::new(s))),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(crate::err!("err.vault.keychain", error = e)),
        }
    }

    pub fn delete() -> CmdResult<()> {
        match entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(crate::err!("err.vault.keychain", error = e)),
        }
    }
}

fn hex_encode(b: &[u8; 32]) -> Zeroizing<String> {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = Zeroizing::new(String::with_capacity(64));
    for &byte in b {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

/// A corrupt value is None: the caller treats it as "no remembered key"
fn hex_decode(s: &str) -> Option<Zeroizing<[u8; 32]>> {
    let s = s.trim();
    if s.len() != 64 || !s.is_ascii() {
        return None;
    }
    let mut out = Zeroizing::new([0u8; 32]);
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}

#[tauri::command]
pub async fn vault_export(
    path: String,
    password: String,
    settings: Option<Value>,
) -> CmdResult<()> {
    tokio::task::spawn_blocking(move || {
        let password = Zeroizing::new(password);
        vault()?.export(&path, &password, settings)
    })
    .await
    .map_err(|e| crate::err!("err.vault.write", error = e))?
}

#[tauri::command]
pub async fn history_get() -> CmdResult<Vec<Value>> {
    tokio::task::spawn_blocking(|| vault()?.history_get())
        .await
        .map_err(|e| crate::err!("err.vault.read", error = e))?
}

#[tauri::command]
pub async fn history_append(events: Vec<Value>) -> CmdResult<()> {
    tokio::task::spawn_blocking(move || vault()?.history_append(events))
        .await
        .map_err(|e| crate::err!("err.vault.write", error = e))?
}

#[tauri::command]
pub async fn history_clear() -> CmdResult<()> {
    tokio::task::spawn_blocking(|| vault()?.history_clear())
        .await
        .map_err(|e| crate::err!("err.vault.write", error = e))?
}

#[tauri::command]
pub async fn vault_import(path: String, password: String) -> CmdResult<ImportResult> {
    tokio::task::spawn_blocking(move || {
        let password = Zeroizing::new(password);
        vault()?.import(&path, &password)
    })
    .await
    .map_err(|e| crate::err!("err.vault.read", error = e))?
}

#[tauri::command]
pub async fn snippets_get() -> CmdResult<Vec<Snippet>> {
    tokio::task::spawn_blocking(|| read(|d| Ok(d.snippets.clone())))
        .await
        .map_err(|e| crate::err!("err.vault.read", error = e))?
}

#[tauri::command]
pub async fn snippets_set(snippets: Vec<Snippet>) -> CmdResult<()> {
    validate_snippets(&snippets)?;
    tokio::task::spawn_blocking(move || {
        update(|d| {
            d.snippets = snippets;
            Ok(())
        })
    })
    .await
    .map_err(|e| crate::err!("err.vault.write", error = e))?
}

#[tauri::command]
pub fn set_content_protection(window: tauri::WebviewWindow, enabled: bool) -> CmdResult<()> {
    window
        .set_content_protected(enabled)
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profiles::AuthMethod;

    const PW: &str = "test-password-123";
    const TINY: Kdf = Kdf { m: 8, t: 1, p: 1 };

    struct TempDir(PathBuf);
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn temp() -> TempDir {
        TempDir(std::env::temp_dir().join(format!("xaxa-vault-{}", uuid::Uuid::new_v4())))
    }

    fn vault_in(t: &TempDir) -> Vault {
        Vault::new(t.0.join("config"), t.0.join("data"), TINY)
    }

    fn profile(name: &str) -> ProfileInput {
        ProfileInput {
            id: uuid::Uuid::new_v4().to_string(),
            name: name.into(),
            group: None,
            host: "example.com".into(),
            port: 22,
            username: "root".into(),
            auth: AuthMethod::Password,
            key_path: None,
            jump_profile_id: None,
            color: None,
            favorite: false,
            startup_command: None,
            tunnels: Vec::new(),
            forward_agent: false,
            forward_x11: false,
            forward_x11_trusted: false,
            keepalive_secs: None,
            protocol: crate::profiles::Protocol::Ssh,
            cert_path: None,
            proxy: None,
            proxy_command: None,
            compression: false,
            ftp_active: false,
            auto_log: false,
            tags: Vec::new(),
            notes: String::new(),
            serial: None,
            expect_rules: Vec::new(),
            s3: None,
            webdav_path: None,
            rdp_domain: None,
        }
    }

    fn snippet(id: &str, command: &str) -> Snippet {
        Snippet {
            id: id.into(),
            name: "Name".into(),
            command: command.into(),
            execute: false,
        }
    }

    #[test]
    fn remembered_key_unlocks_until_password_changes() {
        let t = temp();
        let mut v = vault_in(&t);
        assert_eq!(v.key().unwrap_err(), LOCKED);
        v.create(PW).unwrap();
        let key = v.key().unwrap();
        assert_eq!(hex_decode(&hex_encode(&key)).as_deref(), Some(&*key));
        assert!(hex_decode("zz").is_none());

        v.lock();
        v.unlock_with_key(&key).unwrap();
        assert!(v.status().unlocked);

        v.change_password(PW, "new-password-123").unwrap();
        v.lock();
        assert_eq!(v.unlock_with_key(&key).unwrap_err(), REMEMBER_STALE);
        assert!(!v.status().unlocked);
        assert_eq!(
            v.fails, 0,
            "a remembered-key attempt does not increment the password attempt counter"
        );
        v.unlock("new-password-123").unwrap();
        let new_key = v.key().unwrap();
        v.lock();
        v.unlock_with_key(&new_key).unwrap();
    }

    #[test]
    fn remembered_unlock_requires_password_after_session_lock() {
        let t = temp();
        let mut original = vault_in(&t);
        original.create(PW).unwrap();
        let key = original.key().unwrap();

        let mut restarted = vault_in(&t);
        restarted.unlock_remembered(&key).unwrap();
        restarted.lock();
        assert_eq!(
            restarted.unlock_remembered(&key).unwrap_err(),
            "err.vault.passwordRequired"
        );
        assert!(!restarted.status().unlocked);
        restarted.unlock(PW).unwrap();
    }

    #[test]
    fn create_unlock_roundtrip_and_backup() {
        let t = temp();
        let mut v = vault_in(&t);
        assert_eq!(
            v.status(),
            VaultStatus {
                exists: false,
                unlocked: false,
                legacy_profiles: false,
                id: None,
            }
        );
        assert!(v.create("short").is_err());
        v.create(PW).unwrap();
        assert_eq!(v.create(PW).unwrap_err(), "err.vault.exists");
        let id = v.status().id;
        assert_eq!(id.as_ref().map(String::len), Some(32));
        assert_eq!(
            v.status(),
            VaultStatus {
                exists: true,
                unlocked: true,
                legacy_profiles: false,
                id,
            }
        );
        assert!(!v.backup_path().exists());

        let mut p = profile("A");
        p.auto_log = true;
        v.update(|d| {
            d.secrets.insert(p.id.clone(), Secret("secret".into()));
            d.profiles.push(p.clone());
            Ok(())
        })
        .unwrap();
        // Second save: the previous file is kept as .bak and still opens.
        let backup = fs::read(v.backup_path()).unwrap();
        let (_, old) = unseal(VAULT_MAGIC, &backup, PW, WRONG_PASSWORD).unwrap();
        assert!(old.profiles.is_empty());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for f in [v.path(), v.backup_path()] {
                assert_eq!(fs::metadata(f).unwrap().permissions().mode() & 0o777, 0o600);
            }
            assert_eq!(
                fs::metadata(&v.config_dir).unwrap().permissions().mode() & 0o777,
                0o700
            );
        }
        assert_eq!(fs::read_dir(&v.config_dir).unwrap().count(), 2); // no temp file left

        v.lock();
        v.lock(); // idempotent
        assert!(!v.status().unlocked);

        let mut fresh = vault_in(&t);
        assert_eq!(
            fresh.unlock("wrong-password-1").unwrap_err(),
            WRONG_PASSWORD
        );
        assert_eq!(
            fresh.unlock("wrong-password-2").unwrap_err(),
            WRONG_PASSWORD
        );
        assert_eq!(fresh.fails, 2);
        fresh.unlock(PW).unwrap();
        assert_eq!(fresh.fails, 0);
        let d = fresh.data().unwrap();
        assert_eq!(d.profiles[0].id, p.id);
        assert!(d.profiles[0].auto_log);
        assert_eq!(d.secrets[&p.id].0, "secret");
    }

    #[test]
    fn locked_commands_fail() {
        let t = temp();
        let mut v = vault_in(&t);
        assert_eq!(v.data().err().unwrap(), LOCKED);
        assert_eq!(v.update(|_| Ok(())).unwrap_err(), LOCKED);
        assert_eq!(v.change_password(PW, PW).unwrap_err(), LOCKED);
        let out = t.0.join("x.xaxa").display().to_string();
        assert_eq!(v.export(&out, PW, None).unwrap_err(), LOCKED);
        assert_eq!(v.import(&out, PW).unwrap_err(), LOCKED);
    }

    #[test]
    fn tampered_file_rejected_and_not_overwritten() {
        let t = temp();
        let mut v = vault_in(&t);
        v.create(PW).unwrap();
        let good = fs::read(v.path()).unwrap();
        let m_offset = 9;
        let salt_offset = 21;
        let nonce_offset = 21 + SALT_LEN;
        for offset in [
            m_offset,
            13,
            salt_offset,
            nonce_offset,
            HEADER_LEN,
            good.len() - 1,
        ] {
            let mut bad = good.clone();
            bad[offset] ^= 1;
            fs::write(v.path(), &bad).unwrap();
            let mut fresh = vault_in(&t);
            let err = fresh.unlock(PW).unwrap_err();
            assert!(
                err == WRONG_PASSWORD || (offset < salt_offset && err == UNKNOWN_FORMAT),
                "byte {offset}: {err}"
            );
            assert_eq!(fs::read(v.path()).unwrap(), bad);
        }
        // An excessive memory parameter is rejected with UNKNOWN_FORMAT before running the KDF.
        let mut bad = good.clone();
        bad[m_offset..m_offset + 4].copy_from_slice(&(2u32 << 20).to_le_bytes());
        fs::write(v.path(), &bad).unwrap();
        assert_eq!(vault_in(&t).unlock(PW).unwrap_err(), UNKNOWN_FORMAT);
        // Truncated file
        fs::write(v.path(), &good[..HEADER_LEN]).unwrap();
        assert_eq!(vault_in(&t).unlock(PW).unwrap_err(), UNKNOWN_FORMAT);
        // Different magic
        fs::write(v.path(), b"not a vault file at all").unwrap();
        assert_eq!(vault_in(&t).unlock(PW).unwrap_err(), UNKNOWN_FORMAT);
    }

    #[test]
    fn change_password() {
        let t = temp();
        let mut v = vault_in(&t);
        v.create(PW).unwrap();
        assert_eq!(
            v.change_password("wrong-password", "new-password-123")
                .unwrap_err(),
            WRONG_PASSWORD
        );
        assert!(v.change_password(PW, "short").is_err());
        v.change_password(PW, "new-password-123").unwrap();
        assert_eq!(vault_in(&t).unlock(PW).unwrap_err(), WRONG_PASSWORD);
        vault_in(&t).unlock("new-password-123").unwrap();
        // Saves after the change use the new key.
        v.update(|d| {
            d.known_hosts = "h k\n".into();
            Ok(())
        })
        .unwrap();
        let mut fresh = vault_in(&t);
        fresh.unlock("new-password-123").unwrap();
        assert_eq!(fresh.data().unwrap().known_hosts, "h k\n");
    }

    #[test]
    fn merge_keeps_x11_but_drops_trusted_x11_from_untrusted_files() {
        let mut p = profile("X");
        p.forward_x11 = true;
        p.forward_x11_trusted = true;
        let mut incoming = Payload::empty();
        incoming.profiles.push(p.clone());
        let mut own = Payload::empty();
        merge(&mut own, &incoming, false);
        assert!(own.profiles[0].forward_x11 && own.profiles[0].forward_x11_trusted);
        let mut d = Payload::empty();
        merge(&mut d, &incoming, true);
        assert!(d.profiles[0].forward_x11 && !d.profiles[0].forward_x11_trusted);
    }

    #[test]
    fn merge_carries_totp_only_for_added_profiles() {
        let existing = profile("Existing");
        let added = profile("New");
        let bad = profile("Bad secret");
        let mut d = Payload::empty();
        d.profiles.push(existing.clone());
        d.totp.insert(existing.id.clone(), Secret("LOCAL".into()));
        let mut incoming = Payload::empty();
        incoming
            .profiles
            .extend([existing.clone(), added.clone(), bad.clone()]);
        incoming
            .totp
            .insert(existing.id.clone(), Secret("INCOMING".into()));
        incoming
            .totp
            .insert(added.id.clone(), Secret("jbsw y3dp ehpk 3pxp".into()));
        incoming
            .totp
            .insert(bad.id.clone(), Secret("NOT-BASE32!".into()));
        incoming.totp.insert("orphan".into(), Secret("X".into()));
        assert_eq!(merge(&mut d, &incoming, true), 2);
        // An existing profile's local secret is not overwritten by the incoming one; an orphan secret is not taken
        assert_eq!(d.totp[&existing.id].0, "LOCAL");
        // Imported secrets are validated and normalized like totp_set; an invalid one is dropped.
        assert_eq!(d.totp[&added.id].0, "JBSWY3DPEHPK3PXP");
        assert!(!d.totp.contains_key(&bad.id));
        assert!(!d.totp.contains_key("orphan"));
    }

    #[test]
    fn merge_carries_proxy_secret_only_with_a_proxy_user() {
        let mut with_user = profile("Proxied");
        with_user.proxy = Some(crate::profiles::ProxyConfig {
            kind: crate::profiles::ProxyKind::Socks5,
            host: "proxy.example".into(),
            port: 1080,
            username: Some("alice".into()),
        });
        let mut no_user = with_user.clone();
        no_user.id = uuid::Uuid::new_v4().to_string();
        no_user.proxy.as_mut().unwrap().username = None;
        let mut incoming = Payload::empty();
        incoming
            .profiles
            .extend([with_user.clone(), no_user.clone()]);
        for id in [&with_user.id, &no_user.id] {
            incoming
                .proxy_secrets
                .insert(id.clone(), Secret("s3cret".into()));
        }
        let mut d = Payload::empty();
        assert_eq!(merge(&mut d, &incoming, true), 2);
        assert_eq!(d.proxy_secrets[&with_user.id].0, "s3cret");
        assert!(!d.proxy_secrets.contains_key(&no_user.id));
        // Serialized only when present (older vault files stay readable both ways)
        let v = serde_json::to_value(&d).unwrap();
        assert_eq!(v["proxySecrets"][&with_user.id], "s3cret");
        assert!(
            serde_json::to_value(Payload::empty())
                .unwrap()
                .get("proxySecrets")
                .is_none()
        );
    }

    fn test_ed25519_pem(seed: u8) -> String {
        use russh::keys::ssh_key::{LineEnding, PrivateKey, private::Ed25519Keypair};
        let kp = Ed25519Keypair::from_seed(&[seed; 32]);
        PrivateKey::from(kp)
            .to_openssh(LineEnding::LF)
            .unwrap()
            .to_string()
    }

    #[test]
    fn ssh_keys_roundtrip_backward_compat_and_delete() {
        // Old vault JSON without `sshKeys` deserializes cleanly with an empty map.
        let legacy_json = serde_json::json!({
            "version": 1,
            "profiles": [],
            "secrets": {},
            "knownHosts": "",
            "snippets": []
        });
        let legacy: Payload = serde_json::from_value(legacy_json).unwrap();
        assert!(legacy.ssh_keys.is_empty());
        assert!(
            serde_json::to_value(Payload::empty())
                .unwrap()
                .get("sshKeys")
                .is_none()
        );

        let t = temp();
        let mut v = vault_in(&t);
        v.create(PW).unwrap();
        let p = profile("KeyHost");
        let pem = test_ed25519_pem(7);
        v.update(|d| {
            d.profiles.push(p.clone());
            d.ssh_keys.insert(p.id.clone(), Secret(pem.clone()));
            Ok(())
        })
        .unwrap();

        // Lock drops Payload (and zeroizes Secret entries); unlock restores from encrypted file.
        v.lock();
        assert!(v.data().is_err());
        v.unlock(PW).unwrap();
        assert_eq!(v.data().unwrap().ssh_keys[&p.id].0, pem);

        // Removing the key persists across lock/unlock.
        v.update(|d| {
            d.ssh_keys.remove(&p.id);
            Ok(())
        })
        .unwrap();
        v.lock();
        v.unlock(PW).unwrap();
        assert!(v.data().unwrap().ssh_keys.is_empty());
    }

    #[test]
    fn merge_carries_ssh_keys_only_for_added_profiles() {
        let existing = profile("Existing");
        let mut added = profile("Added");
        added.auth = crate::profiles::AuthMethod::Key;
        added.key_path = None;
        let bad_key_profile = profile("BadKey");

        let local_pem = test_ed25519_pem(1);
        let incoming_existing_pem = test_ed25519_pem(2);
        let added_pem = test_ed25519_pem(3);
        let orphan_pem = test_ed25519_pem(4);

        let mut d = Payload::empty();
        d.profiles.push(existing.clone());
        d.ssh_keys
            .insert(existing.id.clone(), Secret(local_pem.clone()));

        let mut incoming = Payload::empty();
        incoming
            .profiles
            .extend([existing.clone(), added.clone(), bad_key_profile.clone()]);
        incoming
            .ssh_keys
            .insert(existing.id.clone(), Secret(incoming_existing_pem));
        incoming
            .ssh_keys
            .insert(added.id.clone(), Secret(added_pem.clone()));
        incoming
            .ssh_keys
            .insert(bad_key_profile.id.clone(), Secret("not a valid key".into()));
        incoming
            .ssh_keys
            .insert("orphan".into(), Secret(orphan_pem));

        assert_eq!(merge(&mut d, &incoming, true), 2);
        // Existing profile keeps its local key.
        assert_eq!(d.ssh_keys[&existing.id].0, local_pem);
        // Added Key-auth profile without key_path is accepted when it has a valid embedded key.
        assert_eq!(d.ssh_keys[&added.id].0, added_pem);
        // Invalid key is dropped; orphan key is ignored.
        assert!(!d.ssh_keys.contains_key(&bad_key_profile.id));
        assert!(!d.ssh_keys.contains_key("orphan"));
    }

    #[test]
    fn export_import_and_sync_carry_ssh_keys() {
        let t = temp();
        let mut a = Vault::new(t.0.join("a"), t.0.join("a"), TINY);
        let mut b = Vault::new(t.0.join("b"), t.0.join("b"), TINY);
        a.create(PW).unwrap();
        b.create(PW).unwrap();

        let mut p = profile("Embedded");
        p.auth = crate::profiles::AuthMethod::Key;
        p.key_path = None;
        let pem = test_ed25519_pem(9);
        a.update(|d| {
            d.profiles.push(p.clone());
            d.ssh_keys.insert(p.id.clone(), Secret(pem.clone()));
            Ok(())
        })
        .unwrap();

        let f = t.0.join("export.xaxa").display().to_string();
        a.export(&f, PW, None).unwrap();
        assert_eq!(b.import(&f, PW).unwrap().added, 1);
        assert_eq!(b.data().unwrap().ssh_keys[&p.id].0, pem);

        // Synced-vault reload merges a new profile + embedded key written by another instance.
        let mut peer = Vault::new(t.0.join("a"), t.0.join("a"), TINY);
        peer.unlock(PW).unwrap();
        let mut p2 = profile("Synced");
        p2.auth = crate::profiles::AuthMethod::Key;
        p2.key_path = None;
        let pem2 = test_ed25519_pem(10);
        peer.update(|d| {
            d.profiles.push(p2.clone());
            d.ssh_keys.insert(p2.id.clone(), Secret(pem2.clone()));
            Ok(())
        })
        .unwrap();
        assert!(a.sync_from_disk().unwrap());
        assert_eq!(a.data().unwrap().ssh_keys[&p2.id].0, pem2);
    }

    #[test]
    fn export_import_merge() {
        let t = temp();
        let mut a = Vault::new(t.0.join("a"), t.0.join("a"), TINY);
        let mut b = Vault::new(t.0.join("b"), t.0.join("b"), TINY);
        a.create(PW).unwrap();
        b.create(PW).unwrap();

        let shared = profile("Shared");
        let mut jumper = profile("Jumper");
        jumper.jump_profile_id = Some(uuid::Uuid::new_v4().to_string()); // unresolvable jump
        jumper.auto_log = true;
        jumper.tags = vec!["db".into()];
        jumper.notes = "Backup host".into();
        let mut via_shared = profile("Via shared");
        via_shared.jump_profile_id = Some(shared.id.clone());
        a.update(|d| {
            d.profiles
                .extend([shared.clone(), jumper.clone(), via_shared.clone()]);
            d.secrets
                .insert(shared.id.clone(), Secret("a-secret".into()));
            d.secrets
                .insert(jumper.id.clone(), Secret("j-secret".into()));
            d.known_hosts = "h1 k1\nh2 k2\n".into();
            d.snippets = vec![snippet("s1", "a"), snippet("s2", "b")];
            Ok(())
        })
        .unwrap();
        let mut renamed = shared.clone();
        renamed.name = "Name in B".into();
        b.update(|d| {
            d.profiles.push(renamed.clone());
            d.known_hosts = "h2 k2".into();
            d.snippets = vec![snippet("s1", "b-command")];
            Ok(())
        })
        .unwrap();

        let file = t.0.join("export.xaxa");
        let file_str = file.display().to_string();
        assert_eq!(
            a.export("export.xaxa", PW, None).unwrap_err(),
            "err.fs.absoluteFile"
        );
        assert!(a.export(&file_str, "short", None).is_err());
        a.export(&file_str, PW, None).unwrap();

        assert_eq!(
            b.import(&file_str, "wrong-password").unwrap_err(),
            WRONG_FILE_PASSWORD
        );
        assert_eq!(b.import(&file_str, PW).unwrap().added, 2);
        let d = b.data().unwrap();
        assert_eq!(d.profiles.len(), 3);
        let find = |id: &str| d.profiles.iter().find(|p| p.id == id).unwrap();
        assert_eq!(find(&shared.id).name, "Name in B");
        assert!(!d.secrets.contains_key(&shared.id)); // an existing profile's password is not taken
        assert_eq!(d.secrets[&jumper.id].0, "j-secret");
        assert_eq!(find(&jumper.id).jump_profile_id, None);
        assert!(find(&jumper.id).auto_log && !find(&via_shared.id).auto_log);
        assert_eq!(
            (&find(&jumper.id).tags, find(&jumper.id).notes.as_str()),
            (&jumper.tags, "Backup host")
        );
        assert_eq!(
            find(&via_shared.id).jump_profile_id.as_deref(),
            Some(shared.id.as_str())
        );
        assert_eq!(d.known_hosts, "h2 k2\nh1 k1\n");
        assert_eq!(
            d.snippets,
            vec![snippet("s1", "b-command"), snippet("s2", "b")]
        );

        // Importing again adds nothing; a vault file is not accepted as an export.
        assert_eq!(b.import(&file_str, PW).unwrap().added, 0);
        assert_eq!(b.data().unwrap().known_hosts, "h2 k2\nh1 k1\n");
        assert_eq!(
            b.import(&a.path().display().to_string(), PW).unwrap_err(),
            UNKNOWN_FORMAT
        );
    }

    fn ev(id: &str, at: u64) -> Value {
        serde_json::json!({ "id": id, "type": "conn.open", "at": at, "label": "host-label" })
    }

    fn history_ids(v: &Vault) -> Vec<String> {
        v.history_get()
            .unwrap()
            .iter()
            .map(|e| e["id"].as_str().unwrap().to_string())
            .collect()
    }

    #[test]
    fn history_append_get_clear_and_locked() {
        let t = temp();
        let mut v = vault_in(&t);
        assert_eq!(v.history_get().unwrap_err(), LOCKED);
        assert_eq!(v.history_append(vec![]).unwrap_err(), LOCKED);
        assert_eq!(v.history_clear().unwrap_err(), LOCKED);
        v.create(PW).unwrap();
        assert!(v.history_get().unwrap().is_empty());
        let now = now_ms();
        v.history_append(vec![ev("a", now), ev("b", now)]).unwrap();
        v.history_append(vec![ev("c", now)]).unwrap();
        assert_eq!(history_ids(&v), ["a", "b", "c"]);
        // Sealed with its own magic: no plaintext on disk, and it is not a vault file.
        let bytes = fs::read(v.history_path()).unwrap();
        assert_eq!(&bytes[..8], HISTORY_MAGIC);
        assert!(!bytes.windows(10).any(|w| w == b"host-label"));
        assert!(unseal(VAULT_MAGIC, &bytes, PW, WRONG_PASSWORD).is_err());
        #[cfg(unix)]
        assert_eq!(mode(&v.history_path()), 0o600);

        let mut fresh = vault_in(&t);
        fresh.unlock(PW).unwrap();
        assert_eq!(history_ids(&fresh), ["a", "b", "c"]);
        v.lock();
        assert_eq!(v.history_get().unwrap_err(), LOCKED);
        fresh.history_clear().unwrap();
        assert!(!fresh.history_path().exists());
        assert!(fresh.history_get().unwrap().is_empty());
        fresh.history_clear().unwrap();
    }

    #[test]
    fn history_skips_bad_events_but_keeps_the_batch() {
        let t = temp();
        let mut v = vault_in(&t);
        v.create(PW).unwrap();
        let now = now_ms();
        // The limit is on compact JSON bytes: 2-byte characters count twice.
        let sized = |id: &str, label: String| serde_json::json!({ "id": id, "type": "conn.open", "at": now, "label": label });
        let overhead = serde_json::to_vec(&sized("x", String::new()))
            .unwrap()
            .len();
        let fits = sized("f", "é".repeat((HISTORY_MAX_EVENT_BYTES - overhead) / 2));
        let big = sized(
            "g",
            "é".repeat((HISTORY_MAX_EVENT_BYTES - overhead) / 2 + 1),
        );
        assert_eq!(
            v.history_append(vec![ev("a", now); HISTORY_MAX_BATCH + 1])
                .unwrap_err(),
            HISTORY_BAD,
            "an over-long batch is still rejected"
        );
        v.history_append(vec![
            ev("a", now),
            big,
            serde_json::json!("text"),
            serde_json::json!({ "type": "conn.open", "at": 1 }),
            serde_json::json!({ "id": "e", "type": "", "at": 1 }),
            serde_json::json!({ "id": "t", "type": "t".repeat(HISTORY_MAX_TYPE_CHARS + 1), "at": 1 }),
            serde_json::json!({ "id": "s", "type": "conn.open", "at": "1" }),
            fits,
            ev("b", now),
        ])
        .unwrap();
        assert_eq!(history_ids(&v), ["a", "f", "b"]);
        // A batch of only bad events writes nothing.
        v.history_append(vec![serde_json::json!("text")]).unwrap();
        assert_eq!(history_ids(&v), ["a", "f", "b"]);
        v.history_append(vec![ev("c", now); HISTORY_MAX_BATCH])
            .unwrap();
    }

    #[test]
    fn history_cap_drops_oldest_and_strips_old_restores() {
        let now = now_ms();
        let mut events: Vec<Value> = (0..HISTORY_MAX_EVENTS + 3)
            .map(|i| ev(&i.to_string(), now))
            .collect();
        cap_history(&mut events, now);
        assert_eq!(events.len(), HISTORY_MAX_EVENTS);
        assert_eq!(events[0]["id"], "3");

        let mut events: Vec<Value> = (0..200)
            .map(|i| {
                serde_json::json!({ "id": i.to_string(), "type": "t", "at": now, "label": "x".repeat(15_000) })
            })
            .collect();
        cap_history(&mut events, now);
        let size: usize = events
            .iter()
            .map(|e| serde_json::to_vec(e).unwrap().len() + 1)
            .sum();
        assert!(size <= HISTORY_MAX_BYTES && events.len() > 100);
        assert_eq!(events.last().unwrap()["id"], "199");

        let restore = serde_json::json!({ "kind": "profile", "id": "p" });
        let mut events = vec![
            serde_json::json!({ "id": "old", "type": "t", "at": now - HISTORY_RESTORE_MS - 1, "restore": restore }),
            serde_json::json!({ "id": "new", "type": "t", "at": now, "restore": restore }),
        ];
        cap_history(&mut events, now);
        assert!(events[0].get("restore").is_none());
        assert_eq!(events[1]["restore"], restore);
    }

    #[test]
    fn history_follows_password_change_and_reset() {
        let t = temp();
        let mut v = vault_in(&t);
        v.create(PW).unwrap();
        v.history_append(vec![ev("a", now_ms())]).unwrap();
        let old = fs::read(v.history_path()).unwrap();
        v.change_password(PW, "new-password-123").unwrap();
        assert_eq!(history_ids(&v), ["a"]);
        let mut fresh = vault_in(&t);
        fresh.unlock("new-password-123").unwrap();
        assert_eq!(history_ids(&fresh), ["a"]);

        // A file the key cannot open (another vault, corrupt) is an empty history and gets overwritten; the first
        // such file is kept as `.bak`, a later one does not replace it.
        fs::write(v.history_path(), &old).unwrap();
        assert!(v.history_get().unwrap().is_empty());
        v.history_append(vec![ev("b", now_ms())]).unwrap();
        assert_eq!(history_ids(&v), ["b"]);
        assert_eq!(fs::read(v.history_bak_path()).unwrap(), old);
        fs::write(v.history_path(), b"corrupt").unwrap();
        v.history_append(vec![ev("c", now_ms())]).unwrap();
        assert_eq!(history_ids(&v), ["c"]);
        assert_eq!(fs::read(v.history_bak_path()).unwrap(), old);

        v.reset().unwrap();
        assert!(!v.history_path().exists());
    }

    #[test]
    fn export_carries_settings_but_not_the_trash() {
        let (ta, tb) = (temp(), temp());
        let (mut a, mut b) = (vault_in(&ta), vault_in(&tb));
        a.create(PW).unwrap();
        b.create(PW).unwrap();
        a.update(|d| {
            d.trash.push(TrashedProfile {
                profile: profile("Gone"),
                secret: Some(Secret("trash-secret".into())),
                totp: None,
                proxy_secret: None,
                ssh_key: None,
                deleted_at: now_ms(),
            });
            Ok(())
        })
        .unwrap();
        let f = ta.0.join("export.xaxa").display().to_string();
        let settings = serde_json::json!({ "theme": "dark" });
        assert_eq!(
            a.export(&f, PW, Some(serde_json::json!("text")))
                .unwrap_err(),
            "err.vault.payload"
        );
        a.export(&f, PW, Some(settings.clone())).unwrap();
        let (_, raw) = unseal(
            EXPORT_MAGIC,
            &fs::read(&f).unwrap(),
            PW,
            WRONG_FILE_PASSWORD,
        )
        .unwrap();
        assert!(raw.trash.is_empty());
        assert_eq!(
            a.data().unwrap().trash.len(),
            1,
            "the vault keeps its trash"
        );

        let r = b.import(&f, PW).unwrap();
        assert_eq!(r.settings, Some(settings));
        assert!(b.data().unwrap().settings.is_none());
        assert!(b.data().unwrap().trash.is_empty());
        // An export without settings (older versions) still imports.
        a.export(&f, PW, None).unwrap();
        assert_eq!(b.import(&f, PW).unwrap().settings, None);
    }

    #[test]
    fn expired_trash_is_purged_on_unlock_and_on_any_write() {
        let t = temp();
        let mut v = vault_in(&t);
        v.create(PW).unwrap();
        let trashed = |name: &str, deleted_at: u64| TrashedProfile {
            profile: profile(name),
            secret: Some(Secret("trash-secret".into())),
            totp: None,
            proxy_secret: None,
            ssh_key: None,
            deleted_at,
        };
        let expired = now_ms() - TRASH_MAX_AGE_MS - 1;
        // Written as an older version (or another device) left it: an expired entry next to a fresh one.
        let write_trash = |v: &Vault, names: &[(&str, u64)]| {
            let mut d = v.data().unwrap().clone();
            d.trash = names.iter().map(|&(n, at)| trashed(n, at)).collect();
            v.write(&v.open.as_ref().unwrap().sealer, &d).unwrap();
        };
        write_trash(&v, &[("Old", expired), ("Fresh", now_ms())]);
        v.lock();
        v.unlock(PW).unwrap();
        let names = |v: &Vault| -> Vec<String> {
            v.data()
                .unwrap()
                .trash
                .iter()
                .map(|t| t.profile.name.clone())
                .collect()
        };
        assert_eq!(names(&v), ["Fresh"]);
        let mut fresh = vault_in(&t);
        fresh.unlock(PW).unwrap();
        assert_eq!(names(&fresh), ["Fresh"], "purged on disk too");

        // Any later write purges what expired meanwhile, not only a delete.
        write_trash(&fresh, &[("Old", expired), ("Fresh", now_ms())]);
        fresh.last_stamp = fresh.disk_stamp();
        fresh
            .update(|d| {
                d.known_hosts.push_str("example.test ssh-ed25519 AAAA\n");
                Ok(())
            })
            .unwrap();
        let mut again = vault_in(&t);
        again.unlock(PW).unwrap();
        assert_eq!(names(&again), ["Fresh"]);
    }

    #[test]
    fn vault_id_is_stable_per_vault_and_new_for_another() {
        let (ta, tb) = (temp(), temp());
        let mut a = vault_in(&ta);
        a.create(PW).unwrap();
        let id = a.status().id.unwrap();
        a.lock();
        a.unlock(PW).unwrap();
        assert_eq!(a.status().id.as_ref(), Some(&id));
        a.change_password(PW, "new-password-123").unwrap();
        assert_eq!(a.status().id.as_ref(), Some(&id));
        let mut again = vault_in(&ta);
        again.unlock("new-password-123").unwrap();
        assert_eq!(again.status().id.as_ref(), Some(&id));

        let mut b = vault_in(&tb);
        b.create(PW).unwrap();
        assert_ne!(b.status().id.unwrap(), id);
        again.reset().unwrap();
        again.create(PW).unwrap();
        assert_ne!(
            again.status().id.unwrap(),
            id,
            "a reset vault is another vault"
        );

        // A vault from before ids gets one at unlock and keeps it.
        let mut d = b.data().unwrap().clone();
        d.id.clear();
        b.write(&b.open.as_ref().unwrap().sealer, &d).unwrap();
        b.lock();
        b.unlock(PW).unwrap();
        let late = b.status().id.unwrap();
        let mut b2 = vault_in(&tb);
        b2.unlock(PW).unwrap();
        assert_eq!(b2.status().id, Some(late));
    }

    #[test]
    fn legacy_migration_and_reset() {
        let t = temp();
        let mut v = vault_in(&t);
        fs::create_dir_all(&v.config_dir).unwrap();
        fs::create_dir_all(&v.data_dir).unwrap();
        let id = uuid::Uuid::new_v4();
        let legacy = format!(
            r#"[{{"id":"{id}","name":"Legacy","group":null,"host":"h","port":22,"username":"u","auth":"password","keyPath":null}}]"#
        );
        fs::write(v.legacy_profiles(), legacy).unwrap();
        fs::write(v.legacy_known_hosts(), "old k\n").unwrap();
        assert!(v.status().legacy_profiles);

        v.create(PW).unwrap();
        let d = v.data().unwrap();
        assert_eq!(d.profiles.len(), 1);
        assert_eq!(d.profiles[0].id, id.to_string());
        assert_eq!(d.known_hosts, "old k\n");
        assert!(!v.legacy_profiles().exists());
        assert!(!v.legacy_known_hosts().exists());
        assert!(!v.status().legacy_profiles);

        v.update(|_| Ok(())).unwrap(); // create .bak
        assert!(v.backup_path().exists());
        v.reset().unwrap();
        assert!(!v.path().exists() && !v.backup_path().exists());
        assert_eq!(
            v.status(),
            VaultStatus {
                exists: false,
                unlocked: false,
                legacy_profiles: false,
                id: None,
            }
        );
    }

    #[test]
    fn snippet_validation() {
        assert!(validate_snippets(&[snippet("a", "ls"), snippet("b", "pwd\n")]).is_ok());
        let named = |name: String| {
            let mut s = snippet("x", "ls");
            s.name = name;
            s
        };
        let cases = vec![
            snippet("", "ls"),
            snippet(&"i".repeat(65), "ls"),
            snippet("x", ""),
            snippet("x", "   "),
            snippet("x", &"c".repeat(10001)),
            named(" ".into()),
            named("a\nb".into()),
            named("a".repeat(61)),
        ];
        for (i, s) in cases.into_iter().enumerate() {
            assert!(
                validate_snippets(&[s]).is_err(),
                "case {i} should have been rejected"
            );
        }
        assert!(validate_snippets(&[snippet("a", "ls"), snippet("a", "pwd")]).is_err());
        let many: Vec<_> = (0..=MAX_SNIPPETS)
            .map(|i| snippet(&i.to_string(), "ls"))
            .collect();
        assert!(validate_snippets(&many).is_err());
        assert!(validate_snippets(&many[..MAX_SNIPPETS]).is_ok());
    }

    #[test]
    fn fail_delay_escalates_and_caps() {
        let ms = |f| fail_delay(f).as_millis();
        assert_eq!(
            [ms(0), ms(1), ms(2), ms(3), ms(5), ms(6), ms(50)],
            [0, 250, 500, 1000, 4000, 5000, 5000]
        );
    }

    #[test]
    fn default_kdf_params_valid() {
        assert!(KDF_DEFAULT.sane());
        assert!(Params::new(KDF_DEFAULT.m, KDF_DEFAULT.t, KDF_DEFAULT.p, Some(32)).is_ok());
    }

    #[test]
    fn payload_json_shape() {
        let mut d = Payload::empty();
        d.secrets.insert("id".into(), Secret("s".into()));
        let v = serde_json::to_value(&d).unwrap();
        assert_eq!(v["version"], 1);
        assert_eq!(v["secrets"]["id"], "s");
        assert!(v.get("knownHosts").is_some());
        let s = serde_json::to_value(snippet("i", "ls")).unwrap();
        assert_eq!(
            s,
            serde_json::json!({"id": "i", "name": "Name", "command": "ls", "execute": false})
        );
        let st = serde_json::to_value(VaultStatus {
            exists: true,
            unlocked: false,
            legacy_profiles: true,
            id: None,
        })
        .unwrap();
        assert_eq!(
            st,
            serde_json::json!({"exists": true, "unlocked": false, "legacyProfiles": true})
        );
        let st = serde_json::to_value(VaultStatus {
            exists: true,
            unlocked: true,
            legacy_profiles: false,
            id: Some("ab".into()),
        })
        .unwrap();
        assert_eq!(
            st,
            serde_json::json!({"exists": true, "unlocked": true, "legacyProfiles": false, "id": "ab"})
        );
    }

    const NEW_PW: &str = "new-password-123";
    const NONCE_AT: usize = 21 + SALT_LEN;

    fn u32_at(b: &[u8], i: usize) -> u32 {
        u32::from_le_bytes(b[i..i + 4].try_into().unwrap())
    }

    fn unseal_err(bytes: &[u8], password: &str) -> Option<String> {
        unseal(VAULT_MAGIC, bytes, password, WRONG_PASSWORD).err()
    }

    /// Encrypts arbitrary plaintext with a valid header and the right key (for corrupt JSON tests).
    fn seal_bytes(s: &Sealer, plain: &[u8]) -> Vec<u8> {
        let mut out = s.seal(VAULT_MAGIC, &Payload::empty()).unwrap();
        out.truncate(HEADER_LEN);
        let nonce: [u8; NONCE_LEN] = out[NONCE_AT..].try_into().unwrap();
        let mut buf = plain.to_vec();
        cipher(&s.key)
            .unwrap()
            .encrypt_in_place(&XNonce::from(nonce), &out, &mut buf)
            .unwrap();
        out.extend_from_slice(&buf);
        out
    }

    fn snippet_ids(v: &Vault) -> Vec<String> {
        v.data()
            .unwrap()
            .snippets
            .iter()
            .map(|s| s.id.clone())
            .collect()
    }

    fn add_snippet(v: &mut Vault, id: &str) {
        v.update(|d| {
            d.snippets.push(snippet(id, "ls"));
            Ok(())
        })
        .unwrap();
    }

    #[cfg(unix)]
    fn mode(p: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        fs::metadata(p).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn header_layout() {
        let t = temp();
        let mut v = vault_in(&t);
        v.create(PW).unwrap();
        let a = fs::read(v.path()).unwrap();
        assert_eq!(&a[..8], VAULT_MAGIC);
        assert_eq!(a[8], FORMAT_VERSION);
        assert_eq!(
            (u32_at(&a, 9), u32_at(&a, 13), u32_at(&a, 17)),
            (TINY.m, TINY.t, TINY.p)
        );
        let json = serde_json::to_vec(v.data().unwrap()).unwrap();
        assert_eq!(a.len(), HEADER_LEN + json.len() + TAG_LEN);
        assert!(
            !a.windows(10).any(|w| w == b"knownHosts"),
            "plaintext must not appear in the file"
        );

        // On every save the salt stays the same and the nonce is renewed.
        v.update(|_| Ok(())).unwrap();
        let b = fs::read(v.path()).unwrap();
        assert_eq!(a[21..NONCE_AT], b[21..NONCE_AT]);
        assert_ne!(a[NONCE_AT..HEADER_LEN], b[NONCE_AT..HEADER_LEN]);
        // Changing the password renews the salt too.
        v.change_password(PW, NEW_PW).unwrap();
        let c = fs::read(v.path()).unwrap();
        assert_ne!(b[21..NONCE_AT], c[21..NONCE_AT]);
    }

    #[test]
    fn kdf_bounds() {
        let ok = |m, t, p| Kdf { m, t, p }.sane();
        assert!(KDF_DEFAULT.sane());
        assert!(ok(8, 1, 1) && ok(1 << 20, 2, 16) && ok(65536, 32, 1));
        for (m, t, p) in [
            (7, 1, 1),
            ((1 << 20) + 1, 1, 1),
            (8, 0, 1),
            (8, 33, 1),
            (8, 1, 0),
            (8, 1, 17),
            (1 << 20, 3, 1),
            (1 << 20, 64, 16),
            (512 << 10, 5, 1),
        ] {
            assert!(!ok(m, t, p), "{m} {t} {p}");
        }
        // Values within the limits but rejected by Argon2 (m < 8p) return an error, not a panic.
        let good = Sealer::new(PW, TINY)
            .unwrap()
            .seal(VAULT_MAGIC, &Payload::empty())
            .unwrap();
        let mut bad = good.clone();
        bad[17..21].copy_from_slice(&2u32.to_le_bytes());
        assert_eq!(unseal_err(&bad, PW).as_deref(), Some(WRONG_PASSWORD));
    }

    #[test]
    fn every_bit_flip_and_truncation_rejected() {
        let good = Sealer::new(PW, TINY)
            .unwrap()
            .seal(VAULT_MAGIC, &Payload::empty())
            .unwrap();
        assert!(unseal_err(&good, PW).is_none());
        // Every byte of the header (AAD: magic, version, KDF, salt), nonce, ciphertext and tag.
        for i in 0..good.len() {
            for bit in [0x01u8, 0x80] {
                let mut bad = good.clone();
                bad[i] ^= bit;
                let err = unseal_err(&bad, PW);
                if i <= 8 {
                    assert_eq!(
                        err.as_deref(),
                        Some(UNKNOWN_FORMAT),
                        "byte {i} bit {bit:#x}"
                    );
                } else if i < 21 {
                    assert!(
                        matches!(err.as_deref(), Some(UNKNOWN_FORMAT) | Some(WRONG_PASSWORD)),
                        "byte {i} bit {bit:#x}: {err:?}"
                    );
                } else {
                    assert_eq!(
                        err.as_deref(),
                        Some(WRONG_PASSWORD),
                        "byte {i} bit {bit:#x}"
                    );
                }
            }
        }
        for n in 0..good.len() {
            let want = if n < HEADER_LEN + TAG_LEN {
                UNKNOWN_FORMAT
            } else {
                WRONG_PASSWORD
            };
            assert_eq!(
                unseal_err(&good[..n], PW).as_deref(),
                Some(want),
                "length {n}"
            );
        }
        let mut longer = good.clone();
        longer.push(0);
        assert_eq!(unseal_err(&longer, PW).as_deref(), Some(WRONG_PASSWORD));
        // The export magic is not recognized as a vault, nor the vault magic as an export.
        assert_eq!(
            unseal(EXPORT_MAGIC, &good, PW, WRONG_FILE_PASSWORD)
                .err()
                .as_deref(),
            Some(UNKNOWN_FORMAT)
        );
    }

    #[test]
    fn decrypted_content_checked() {
        let s = Sealer::new(PW, TINY).unwrap();
        assert_eq!(
            unseal_err(&seal_bytes(&s, b"{broken"), PW).as_deref(),
            Some("err.vault.payload")
        );
        assert_eq!(
            unseal_err(&seal_bytes(&s, b"{}"), PW).as_deref(),
            Some("err.vault.payload")
        );
        let mut future = Payload::empty();
        future.version = PAYLOAD_VERSION + 1;
        assert_eq!(
            unseal_err(&s.seal(VAULT_MAGIC, &future).unwrap(), PW).as_deref(),
            Some(UNKNOWN_FORMAT)
        );
    }

    #[test]
    fn unlock_edge_cases() {
        let t = temp();
        let mut v = vault_in(&t);
        assert_eq!(v.unlock(PW).unwrap_err(), "err.vault.notFound");
        assert_eq!(v.fails, 0);
        v.create(PW).unwrap();
        // Verified against the file even when unlocked: on a wrong password the vault stays unlocked and the counter grows.
        assert_eq!(v.unlock("wrong-password-1").unwrap_err(), WRONG_PASSWORD);
        assert!(v.status().unlocked);
        assert_eq!(v.fails, 1);
        v.unlock(PW).unwrap();
        assert_eq!(v.fails, 0);

        // Empty file, future version, export file: format error, counter does not grow.
        let good = fs::read(v.path()).unwrap();
        let mut future = good.clone();
        future[8] = FORMAT_VERSION + 1;
        let export = Sealer::new(PW, TINY)
            .unwrap()
            .seal(EXPORT_MAGIC, &Payload::empty())
            .unwrap();
        for bytes in [Vec::new(), future, export] {
            fs::write(v.path(), &bytes).unwrap();
            let mut fresh = vault_in(&t);
            assert_eq!(fresh.unlock(PW).unwrap_err(), UNKNOWN_FORMAT);
            assert_eq!(fresh.fails, 0);
            assert!(!fresh.status().unlocked);
        }
        // An unreadable vault path (a folder) counts as existing but cannot be opened.
        fs::remove_file(v.path()).unwrap();
        fs::create_dir(v.path()).unwrap();
        let mut fresh = vault_in(&t);
        assert!(fresh.unlock(PW).unwrap_err().starts_with("err.vault.read|"));
        assert!(fresh.status().exists);
        assert_eq!(fresh.create(PW).unwrap_err(), "err.vault.exists");
    }

    #[test]
    fn attempt_delays_only_wrong_password() {
        let t = temp();
        let mut v = vault_in(&t);
        v.create(PW).unwrap();
        v.lock();
        let ms = Duration::from_millis;
        let (r, d) = attempt(&mut v, |v| v.unlock("wrong-password-1"));
        assert_eq!((r.unwrap_err().as_str(), d), (WRONG_PASSWORD, ms(250)));
        let (_, d) = attempt(&mut v, |v| v.unlock("wrong-password-2"));
        assert_eq!(d, ms(500));
        let (r, d) = attempt(&mut v, |v| v.unlock(PW));
        assert_eq!((r, d, v.fails), (Ok(()), Duration::ZERO, 0));

        // A wrong current password during password change increments the same counter.
        let (r, d) = attempt(&mut v, |v| v.change_password("wrong-password-1", NEW_PW));
        assert_eq!((r.unwrap_err().as_str(), d), (WRONG_PASSWORD, ms(250)));
        // A short new password and format errors have no delay.
        let (r, d) = attempt(&mut v, |v| v.change_password(PW, "short"));
        assert!(r.is_err());
        assert_eq!((d, v.fails), (Duration::ZERO, 1));
        fs::write(v.path(), b"").unwrap();
        let (r, d) = attempt(&mut v, |v| v.unlock(PW));
        assert_eq!(
            (r.unwrap_err().as_str(), d),
            (UNKNOWN_FORMAT, Duration::ZERO)
        );
    }

    #[test]
    fn external_changes_merged_or_never_overwritten() {
        let t = temp();
        let mut a = vault_in(&t);
        a.create(PW).unwrap();
        // A second instance unlocks with the remembered key (like another synced device)
        let mut b = vault_in(&t);
        b.unlock_with_key(&a.key().unwrap()).unwrap();
        std::thread::sleep(Duration::from_millis(20));
        add_snippet(&mut a, "a");
        add_snippet(&mut b, "b");
        let mut ids = snippet_ids(&b);
        ids.sort();
        assert_eq!(
            ids,
            ["a", "b"],
            "external changes are merged on key unlock too"
        );

        // A sync tool keeps the source mtime: an external change with an older time is merged too
        add_snippet(&mut a, "c");
        let old = std::time::SystemTime::now() - Duration::from_secs(3600);
        fs::File::options()
            .write(true)
            .open(a.path())
            .unwrap()
            .set_modified(old)
            .unwrap();
        add_snippet(&mut b, "d");
        let mut ids = snippet_ids(&b);
        ids.sort();
        assert_eq!(
            ids,
            ["a", "b", "c", "d"],
            "an mtime that goes backwards is an external change too"
        );

        // Password changed on another device: the file is not overwritten with the old key
        std::thread::sleep(Duration::from_millis(20));
        a.change_password(PW, "new-password-456").unwrap();
        let on_disk = fs::read(a.path()).unwrap();
        let e = b
            .update(|d| {
                d.snippets.clear();
                Ok(())
            })
            .unwrap_err();
        assert_eq!(e, EXTERNAL_CHANGED);
        assert_eq!(fs::read(b.path()).unwrap(), on_disk);
    }

    #[test]
    fn sync_from_disk_merges_external_changes_live() {
        let t = temp();
        let mut a = vault_in(&t);
        a.create(PW).unwrap();
        let mut b = vault_in(&t);
        b.unlock(PW).unwrap();

        // No change yet
        assert!(!b.sync_from_disk().unwrap());

        // Device A writes a new snippet
        std::thread::sleep(Duration::from_millis(20));
        a.update(|d| {
            d.snippets.push(Snippet {
                id: "sync-1".into(),
                name: "From A".into(),
                command: "echo hi".into(),
                execute: false,
            });
            Ok(())
        })
        .unwrap();

        // Device B detects and merges live without writing
        assert!(b.sync_from_disk().unwrap());
        assert_eq!(
            b.data()
                .unwrap()
                .snippets
                .iter()
                .map(|s| s.id.as_str())
                .collect::<Vec<_>>(),
            vec!["sync-1"]
        );
        // Second call sees no new change
        assert!(!b.sync_from_disk().unwrap());

        // Mid-sync truncated/corrupt file: fails safely without losing in-memory data or advancing stamp
        let good_bytes = fs::read(a.path()).unwrap();
        std::thread::sleep(Duration::from_millis(20));
        fs::write(a.path(), &good_bytes[..16]).unwrap();
        assert_eq!(b.sync_from_disk().unwrap_err(), EXTERNAL_CHANGED);
        assert_eq!(b.data().unwrap().snippets.len(), 1);

        // Once the sync finishes writing a valid file, the next poll merges it cleanly
        std::thread::sleep(Duration::from_millis(20));
        fs::write(a.path(), &good_bytes).unwrap();
        a.update(|d| {
            d.snippets.push(Snippet {
                id: "sync-2".into(),
                name: "Recovered".into(),
                command: "echo ok".into(),
                execute: false,
            });
            Ok(())
        })
        .unwrap();
        assert!(b.sync_from_disk().unwrap());
        assert_eq!(b.data().unwrap().snippets.len(), 2);

        // Password changed on another device: sync_from_disk refuses without corrupting memory
        std::thread::sleep(Duration::from_millis(20));
        a.change_password(PW, "other-device-pw-99").unwrap();
        assert_eq!(b.sync_from_disk().unwrap_err(), EXTERNAL_CHANGED);
        assert_eq!(b.data().unwrap().snippets.len(), 2);

        // Locked vault never reads disk
        b.lock();
        assert!(!b.sync_from_disk().unwrap());
    }

    #[test]
    fn portable_data_dir_detects_marker_and_folder() {
        let t = temp();
        fs::create_dir_all(&t.0).unwrap();
        let exe = t.0.join("xaxa-terminal.exe");
        assert_eq!(portable_data_dir_for(&exe), None);

        fs::write(t.0.join("portable"), b"").unwrap();
        assert_eq!(portable_data_dir_for(&exe), Some(t.0.join("data")));
        fs::remove_file(t.0.join("portable")).unwrap();

        fs::create_dir_all(t.0.join("data")).unwrap();
        assert_eq!(portable_data_dir_for(&exe), Some(t.0.join("data")));
    }

    #[test]
    fn corrupt_primary_does_not_replace_good_backup() {
        let t = temp();
        let mut v = vault_in(&t);
        v.create(PW).unwrap();
        add_snippet(&mut v, "a");
        add_snippet(&mut v, "b");
        // Header gets corrupted: unlock falls back to .bak ("a")
        let mut bad = fs::read(v.path()).unwrap();
        bad[0] ^= 0xff;
        fs::write(v.path(), &bad).unwrap();
        let mut w = vault_in(&t);
        w.unlock(PW).unwrap();
        assert_eq!(snippet_ids(&w), ["a"]);
        add_snippet(&mut w, "c");
        let (_, bak) = unseal(
            VAULT_MAGIC,
            &fs::read(w.backup_path()).unwrap(),
            PW,
            WRONG_PASSWORD,
        )
        .unwrap();
        assert_eq!(
            bak.snippets.len(),
            1,
            "the corrupt main file did not overwrite the backup"
        );
        assert!(check_password("          ").is_err());
        assert!(check_password(" a b c d e f ").is_ok());
    }

    #[test]
    fn lock_unlock_cycles_keep_data() {
        let t = temp();
        let mut v = vault_in(&t);
        v.create(PW).unwrap();
        add_snippet(&mut v, "s1");
        let out = t.0.join("export.xaxa").display().to_string();
        for _ in 0..3 {
            v.lock();
            assert_eq!(
                v.status(),
                VaultStatus {
                    exists: true,
                    unlocked: false,
                    legacy_profiles: false,
                    id: None,
                }
            );
            assert_eq!(v.data().err().unwrap(), LOCKED);
            assert_eq!(v.update(|_| Ok(())).unwrap_err(), LOCKED);
            assert_eq!(v.change_password(PW, NEW_PW).unwrap_err(), LOCKED);
            assert_eq!(v.export(&out, PW, None).unwrap_err(), LOCKED);
            assert_eq!(v.import(&out, PW).unwrap_err(), LOCKED);
            assert_eq!(v.fails, 0, "password attempts are not counted while locked");
            v.unlock(PW).unwrap();
            assert_eq!(snippet_ids(&v), ["s1"]);
        }
        assert!(!Path::new(&out).exists());
    }

    #[test]
    fn change_password_preserves_data_and_backup() {
        let t = temp();
        let mut v = vault_in(&t);
        v.create(PW).unwrap();
        let p = profile("A");
        v.update(|d| {
            d.secrets.insert(p.id.clone(), Secret("secret".into()));
            d.profiles.push(p.clone());
            d.known_hosts = "h k\n".into();
            d.snippets = vec![snippet("s1", "ls")];
            Ok(())
        })
        .unwrap();
        v.change_password(PW, NEW_PW).unwrap();
        let mut fresh = vault_in(&t);
        assert_eq!(fresh.unlock(PW).unwrap_err(), WRONG_PASSWORD);
        fresh.unlock(NEW_PW).unwrap();
        let d = fresh.data().unwrap();
        assert_eq!(
            (d.profiles[0].id.as_str(), d.secrets[&p.id].0.as_str()),
            (p.id.as_str(), "secret")
        );
        assert_eq!(
            (d.known_hosts.as_str(), d.snippets.clone()),
            ("h k\n", vec![snippet("s1", "ls")])
        );

        // After a password change .bak is written with the new password too; the old password opens no file.
        let bak_path = v.backup_path();
        let bak = || fs::read(&bak_path).unwrap();
        assert_eq!(unseal_err(&bak(), PW).as_deref(), Some(WRONG_PASSWORD));
        assert!(unseal_err(&bak(), NEW_PW).is_none());
        v.update(|_| Ok(())).unwrap();
        assert!(unseal_err(&bak(), NEW_PW).is_none());

        // Changing to the same password is valid too.
        v.change_password(NEW_PW, NEW_PW).unwrap();
        vault_in(&t).unlock(NEW_PW).unwrap();
    }

    #[test]
    fn change_password_keeps_external_changes() {
        let t = temp();
        let mut a = vault_in(&t);
        a.create(PW).unwrap();
        let mut b = vault_in(&t);
        b.unlock_with_key(&a.key().unwrap()).unwrap();
        std::thread::sleep(Duration::from_millis(20));
        // Written by another device after b read the file.
        add_snippet(&mut a, "synced");
        b.change_password(PW, NEW_PW).unwrap();
        assert_eq!(snippet_ids(&b), ["synced"]);
        assert_eq!(b.last_stamp, b.disk_stamp());
        let mut fresh = vault_in(&t);
        fresh.unlock(NEW_PW).unwrap();
        assert_eq!(snippet_ids(&fresh), ["synced"]);
    }

    #[test]
    fn oversized_vault_file_is_rejected_without_reading() {
        let t = temp();
        let mut v = vault_in(&t);
        v.create(PW).unwrap();
        // Sparse file: takes no disk space; the limit is checked from the size before reading.
        fs::File::options()
            .write(true)
            .open(v.path())
            .unwrap()
            .set_len(MAX_IMPORT_BYTES + 1)
            .unwrap();
        let err = vault_in(&t).unlock(PW).unwrap_err();
        assert!(err.starts_with("err.vault.read"), "{err}");
        // An unlocked vault does not overwrite a file inflated from outside.
        assert!(
            v.update(|_| Ok(()))
                .unwrap_err()
                .starts_with("err.vault.read")
        );
        assert_eq!(fs::metadata(v.path()).unwrap().len(), MAX_IMPORT_BYTES + 1);
    }

    #[test]
    fn backup_recovery_and_failed_writes() {
        let t = temp();
        let mut v = vault_in(&t);
        v.create(PW).unwrap();
        add_snippet(&mut v, "a");
        add_snippet(&mut v, "b");
        let (_, old) = unseal(
            VAULT_MAGIC,
            &fs::read(v.backup_path()).unwrap(),
            PW,
            WRONG_PASSWORD,
        )
        .unwrap();
        assert_eq!(old.snippets, vec![snippet("a", "ls")]);

        // No automatic recovery if the main file is corrupted: unlock fails and .bak can be restored by hand.
        let main = fs::read(v.path()).unwrap();
        let mut bad = main.clone();
        *bad.last_mut().unwrap() ^= 1;
        fs::write(v.path(), &bad).unwrap();
        assert_eq!(vault_in(&t).unlock(PW).unwrap_err(), WRONG_PASSWORD);
        fs::copy(v.backup_path(), v.path()).unwrap();
        let mut restored = vault_in(&t);
        restored.unlock(PW).unwrap();
        assert_eq!(snippet_ids(&restored), ["a"]);
        fs::write(v.path(), &main).unwrap();

        // If the closure returns an error, nothing is written.
        let before = (
            fs::read(v.path()).unwrap(),
            fs::read(v.backup_path()).unwrap(),
        );
        assert_eq!(
            v.update(|_| Err::<(), _>("cancelled".into())).unwrap_err(),
            "cancelled"
        );
        assert_eq!(
            (
                fs::read(v.path()).unwrap(),
                fs::read(v.backup_path()).unwrap()
            ),
            before
        );

        // If writing to disk fails, the in-memory state and .bak are unchanged.
        fs::remove_file(v.path()).unwrap();
        fs::create_dir(v.path()).unwrap();
        let e = v
            .update(|d| {
                d.snippets.push(snippet("c", "ls"));
                Ok(())
            })
            .unwrap_err();
        assert!(e.starts_with("err.vault.read|"), "{e}");
        assert_eq!(snippet_ids(&v), ["a", "b"]);
        assert_eq!(fs::read(v.backup_path()).unwrap(), before.1);

        // Rename fails because the target is a folder: the temp file is cleaned up.
        assert!(
            write_atomic(&v.path(), b"x")
                .unwrap_err()
                .starts_with("err.fs.writePath|")
        );
        let leftovers = fs::read_dir(&v.config_dir)
            .unwrap()
            .filter(|e| {
                e.as_ref()
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .ends_with(".tmp")
            })
            .count();
        assert_eq!(leftovers, 0);
    }

    #[cfg(unix)]
    #[test]
    fn written_files_are_private() {
        use std::os::unix::fs::PermissionsExt;
        let t = temp();
        let mut v = vault_in(&t);
        v.create(PW).unwrap();
        assert_eq!(mode(&v.config_dir), 0o700);
        // An existing file with broader permissions is replaced by a 0600 file.
        fs::set_permissions(v.path(), fs::Permissions::from_mode(0o644)).unwrap();
        v.update(|_| Ok(())).unwrap();
        assert_eq!((mode(&v.path()), mode(&v.backup_path())), (0o600, 0o600));
        let out = t.0.join("export.xaxa");
        fs::write(&out, b"old").unwrap();
        fs::set_permissions(&out, fs::Permissions::from_mode(0o644)).unwrap();
        v.export(&out.display().to_string(), PW, None).unwrap();
        assert_eq!(mode(&out), 0o600);
    }

    #[test]
    fn parallel_updates_lose_nothing() {
        let t = temp();
        let mut v = vault_in(&t);
        v.create(PW).unwrap();
        let v = std::sync::Arc::new(Mutex::new(v));
        let threads: Vec<_> = (0..4)
            .map(|i| {
                let v = v.clone();
                std::thread::spawn(move || {
                    for j in 0..10 {
                        add_snippet(&mut lock_ignoring_poison(&v), &format!("{i}-{j}"));
                    }
                })
            })
            .collect();
        for th in threads {
            th.join().unwrap();
        }
        let mut fresh = vault_in(&t);
        fresh.unlock(PW).unwrap();
        let mut ids = snippet_ids(&fresh);
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), 40);

        // A panic during a change poisons the lock; the state stays consistent because the copy was modified.
        let v2 = v.clone();
        let _ = std::thread::spawn(move || {
            lock_ignoring_poison(&v2).update(|d| -> CmdResult<()> {
                d.snippets.clear();
                panic!("test panic")
            })
        })
        .join();
        assert!(v.is_poisoned());
        assert_eq!(lock_ignoring_poison(&v).data().unwrap().snippets.len(), 40);
        add_snippet(&mut lock_ignoring_poison(&v), "last");
    }

    #[test]
    fn import_rejects_bad_files() {
        let t = temp();
        let mut v = vault_in(&t);
        v.create(PW).unwrap();
        add_snippet(&mut v, "s1");
        let file = t.0.join("export.xaxa");
        let f = file.display().to_string();
        assert_eq!(
            v.import("relative.xaxa", PW).unwrap_err(),
            "err.fs.absoluteFile"
        );
        for unc in [r"\\fileserver\share\v.xaxa", "//fileserver/share/v.xaxa"] {
            assert_eq!(v.import(unc, PW).unwrap_err(), "err.fs.invalidPath");
            assert_eq!(v.export(unc, PW, None).unwrap_err(), "err.fs.invalidPath");
        }
        assert!(v.import(&f, PW).unwrap_err().starts_with("err.fs.read|"));
        assert!(v.export(&f, "short", None).is_err());
        assert!(!file.exists());
        assert!(
            v.export(
                &t.0.join("missing/export.xaxa").display().to_string(),
                PW,
                None
            )
            .is_err()
        );

        v.export(&f, PW, None).unwrap();
        let good = fs::read(&file).unwrap();
        assert_eq!(&good[..8], EXPORT_MAGIC);
        let mut flipped = good.clone();
        flipped[HEADER_LEN] ^= 1;
        let cases = [
            (Vec::new(), UNKNOWN_FORMAT),
            (good[..good.len() - 1].to_vec(), WRONG_FILE_PASSWORD),
            (flipped, WRONG_FILE_PASSWORD),
            (fs::read(v.path()).unwrap(), UNKNOWN_FORMAT),
        ];
        for (bytes, want) in cases {
            fs::write(&file, &bytes).unwrap();
            assert_eq!(v.import(&f, PW).unwrap_err(), want);
        }
        // Size limit (sparse file): above the limit is rejected without reading; the limit itself is read.
        let sparse = fs::File::create(&file).unwrap();
        sparse.set_len(MAX_IMPORT_BYTES + 1).unwrap();
        assert_eq!(v.import(&f, PW).unwrap_err(), "err.fs.tooBig");
        sparse.set_len(MAX_IMPORT_BYTES).unwrap();
        assert_eq!(v.import(&f, PW).unwrap_err(), UNKNOWN_FORMAT);
        assert!(
            v.import(&t.0.display().to_string(), PW)
                .unwrap_err()
                .starts_with("err.fs.read|")
        );
        // Failed imports change neither the vault nor the wrong-password counter.
        assert_eq!(snippet_ids(&v), ["s1"]);
        assert_eq!(v.fails, 0);
    }

    #[test]
    fn merge_caps_known_hosts_size() {
        let mut d = Payload::empty();
        let mut incoming = Payload::empty();
        let line = format!("h{} ssh-ed25519 {}\n", 0, "A".repeat(1000));
        incoming.known_hosts = (0..5000)
            .map(|i| line.replacen("h0", &format!("h{i}"), 1))
            .collect();
        merge(&mut d, &incoming, true);
        assert!(d.known_hosts.len() <= MAX_KNOWN_HOSTS_BYTES);
        assert!(d.known_hosts.len() > MAX_KNOWN_HOSTS_BYTES - 2000);
        assert!(d.known_hosts.ends_with('\n'));
    }

    #[test]
    fn merge_skips_invalid_and_caps_snippets() {
        let mut d = Payload::empty();
        d.known_hosts = "a k".into();
        d.snippets = (0..MAX_SNIPPETS - 1)
            .map(|i| snippet(&format!("v{i}"), "ls"))
            .collect();
        let good = profile("Good");
        let mut bad = profile("Bad");
        bad.port = 0;
        let mut dup = profile("Copy");
        dup.id = good.id.clone();
        let mut no_id = profile("No id");
        no_id.id = String::new();
        let mut self_jump = profile("Self jump");
        self_jump.jump_profile_id = Some(self_jump.id.clone());
        let mut inc = Payload::empty();
        inc.profiles = vec![good.clone(), bad.clone(), dup, no_id, self_jump.clone()];
        inc.secrets.insert(bad.id.clone(), Secret("x".into()));
        inc.known_hosts = "  \nb k\r\na k\n".into();
        inc.snippets = vec![snippet("", "ls"), snippet("y1", "ls"), snippet("y2", "ls")];

        assert_eq!(merge(&mut d, &inc, true), 3);
        let names: Vec<_> = d.profiles.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, ["Good", "No id", "Self jump"]);
        assert!(uuid::Uuid::parse_str(&d.profiles[1].id).is_ok());
        assert_eq!(d.profiles[2].jump_profile_id, None);
        assert!(d.secrets.is_empty());
        assert_eq!(d.known_hosts, "a k\nb k\n");
        assert_eq!(d.snippets.len(), MAX_SNIPPETS);
        assert_eq!(d.snippets.last().unwrap().id, "y1");
    }

    #[test]
    fn merge_blocks_case_and_hashed_host_key_injection() {
        let mut d = Payload::empty();
        d.known_hosts = "prod.example.com ssh-ed25519 AAAA1\n".into();
        let mut inc = Payload::empty();
        // Uppercase clash + OpenSSH hashed |1|... line + wildcard line must be blocked
        inc.known_hosts = concat!(
            "PROD.EXAMPLE.COM ssh-ed25519 AAAA2\n",
            "new.example.com,prod.example.com ssh-ed25519 AAAA3\n",
            "*.example.com ssh-ed25519 AAAA4\n",
            "safe.example.com ssh-ed25519 AAAA5\n",
        )
        .into();
        merge(&mut d, &inc, true);
        assert!(d.known_hosts.contains("prod.example.com ssh-ed25519 AAAA1"));
        assert!(d.known_hosts.contains("safe.example.com ssh-ed25519 AAAA5"));
        assert!(!d.known_hosts.contains("AAAA2"));
        assert!(!d.known_hosts.contains("AAAA3"));
        assert!(!d.known_hosts.contains("AAAA4"));
    }

    #[test]
    fn merge_rejects_wildcards_markers_and_default_port_alias() {
        // Even into an empty vault, wildcard/negated patterns and marker lines are not taken.
        let mut d = Payload::empty();
        let mut inc = Payload::empty();
        inc.known_hosts = concat!(
            "* ssh-ed25519 AAAA1\n",
            "h?.example.com ssh-ed25519 AAAA2\n",
            "!x.example.com,y.example.com ssh-ed25519 AAAA3\n",
            "@cert-authority *.example.com ssh-ed25519 AAAA4\n",
            "@revoked prod.example.com ssh-ed25519 AAAA5\n",
            "# comment\n",
            "prod.example.com ssh-ed25519 AAAA6\n",
        )
        .into();
        merge(&mut d, &inc, true);
        assert_eq!(
            d.known_hosts,
            "# comment\nprod.example.com ssh-ed25519 AAAA6\n"
        );

        // `[host]:22` is the same host as `host`, in either direction.
        inc.known_hosts = "[PROD.example.com]:22 ssh-ed25519 AAAA7\n".into();
        merge(&mut d, &inc, true);
        assert!(!d.known_hosts.contains("AAAA7"));
        let mut d = Payload::empty();
        d.known_hosts = "[web.example.com]:22 ssh-ed25519 AAAA8\n".into();
        inc.known_hosts = "web.example.com ssh-ed25519 AAAA9\n".into();
        merge(&mut d, &inc, true);
        assert!(!d.known_hosts.contains("AAAA9"));
    }

    #[test]
    fn known_hosts_size_limit() {
        let mut d = Payload::empty();
        d.known_hosts = "prev\n".into();
        apply_known_hosts(&mut d, |_| Ok(None)).unwrap();
        assert_eq!(d.known_hosts, "prev\n");
        assert_eq!(
            apply_known_hosts(&mut d, |_| Err("failed".into())).unwrap_err(),
            "failed"
        );
        let big = "x".repeat(MAX_KNOWN_HOSTS_BYTES + 1);
        assert!(
            apply_known_hosts(&mut d, |_| Ok(Some(big.clone())))
                .unwrap_err()
                .contains("err.knownHosts.tooBig")
        );
        assert_eq!(d.known_hosts, "prev\n");
        apply_known_hosts(&mut d, |old| {
            Ok(Some(format!("{old}{}", &big[..MAX_KNOWN_HOSTS_BYTES - 5])))
        })
        .unwrap();
        assert_eq!(d.known_hosts.len(), MAX_KNOWN_HOSTS_BYTES);
    }

    #[test]
    fn legacy_edge_cases() {
        let t = temp();
        let mut v = vault_in(&t);
        fs::create_dir_all(&v.config_dir).unwrap();
        fs::create_dir_all(&v.data_dir).unwrap();
        // Corrupt legacy file: no vault is created and the file is not deleted (no data loss); reset cleans it up.
        fs::write(v.legacy_profiles(), "{broken").unwrap();
        assert!(
            v.create(PW)
                .unwrap_err()
                .starts_with("err.profile.corrupt|")
        );
        assert!(!v.path().exists() && v.legacy_profiles().exists());
        v.reset().unwrap();
        assert!(!v.legacy_profiles().exists());

        // The jump link is removed, invalid entries are skipped, a duplicate id is taken once.
        let (id, other) = (uuid::Uuid::new_v4(), uuid::Uuid::new_v4());
        let row = |id: &str, name: &str, jump: &str| {
            format!(
                r#"{{"id":"{id}","name":"{name}","group":null,"host":"h","port":22,"username":"u","auth":"password","keyPath":null,"jumpProfileId":{jump}}}"#
            )
        };
        let legacy = format!(
            "[{},{},{},{}]",
            row(&id.to_string(), "A", &format!("\"{other}\"")),
            row(&id.to_string(), "Copy", "null"),
            row("", "No id", "null"),
            row(&other.to_string(), "", "null"),
        );
        fs::write(v.legacy_profiles(), legacy).unwrap();
        v.create(PW).unwrap();
        let d = v.data().unwrap();
        let names: Vec<_> = d.profiles.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, ["A", "No id"]);
        assert_eq!(d.profiles[0].jump_profile_id, None);

        // Non-UTF-8 legacy known_hosts: no vault is created and the file is kept.
        let t2 = temp();
        let mut v2 = vault_in(&t2);
        fs::create_dir_all(&v2.data_dir).unwrap();
        fs::write(v2.legacy_known_hosts(), [0xff, 0xfe]).unwrap();
        assert!(
            v2.create(PW)
                .unwrap_err()
                .starts_with("err.vault.legacyKnownHosts|")
        );
        assert!(!v2.path().exists() && v2.legacy_known_hosts().exists());

        // An oversized legacy known_hosts is not loaded (nor deleted).
        fs::write(
            v2.legacy_known_hosts(),
            vec![b'#'; MAX_KNOWN_HOSTS_BYTES + 1],
        )
        .unwrap();
        assert!(
            v2.create(PW)
                .unwrap_err()
                .starts_with("err.vault.legacyKnownHosts|")
        );
        assert!(!v2.path().exists() && v2.legacy_known_hosts().exists());
    }

    #[test]
    fn reset_when_locked_or_empty() {
        let t = temp();
        let mut v = vault_in(&t);
        v.reset().unwrap();
        v.create(PW).unwrap();
        v.lock();
        // Only reset makes a locked vault creatable again (vault_create is allowed on the lock screen)
        assert_eq!(v.create(NEW_PW).unwrap_err(), "err.vault.exists");
        v.reset().unwrap();
        assert!(!v.path().exists());
        v.create(NEW_PW).unwrap();
        assert!(v.data().unwrap().profiles.is_empty());
    }
}

// ---------- trusted host keys screen ----------

/// Display text for hashed (`|1|…`) names in known_hosts.
const HASHED_HOST: &str = "err.knownHosts.hashed";

#[derive(Serialize, Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub struct KnownHost {
    /// as written in known_hosts (`host`, `[host]:port`) or HASHED_HOST
    host: String,
    algorithm: String,
    /// `SHA256:…` (OpenSSH format)
    fingerprint: String,
}

/// `names algorithm base64 [comment]` → (names, algorithm, SHA256 fingerprint).
/// Comment, empty, @-marked (@cert-authority/@revoked: the app neither writes nor uses them) and lines whose key
/// cannot be decoded are None: hidden from the list and kept as is on removal.
fn parse_known_host_line(line: &str) -> Option<(&str, &str, String)> {
    let line = line.trim_start();
    if line.starts_with('#') || line.starts_with('@') {
        return None;
    }
    let mut f = line.split_whitespace();
    let (names, algo, b64) = (f.next()?, f.next()?, f.next()?);
    let key = russh::keys::PublicKey::from_openssh(&format!("{algo} {b64}")).ok()?;
    Some((
        names,
        algo,
        key.fingerprint(russh::keys::HashAlg::Sha256).to_string(),
    ))
}

fn shown_host(name: &str) -> &str {
    if name.starts_with('|') {
        HASHED_HOST
    } else {
        name
    }
}

/// One entry per name + key; identical-looking entries are merged (removal deletes them all).
fn list_known_hosts(text: &str) -> Vec<KnownHost> {
    let mut out: Vec<KnownHost> = text
        .lines()
        .filter_map(parse_known_host_line)
        .flat_map(|(names, algo, fingerprint)| {
            names
                .split(',')
                .filter(|n| !n.is_empty())
                .map(move |n| KnownHost {
                    host: shown_host(n).into(),
                    algorithm: algo.into(),
                    fingerprint: fingerprint.clone(),
                })
        })
        .collect();
    // Hashed names first (so the key text does not decide the order)
    out.sort_by(|a, b| {
        (a.host != HASHED_HOST)
            .cmp(&(b.host != HASHED_HOST))
            .then_with(|| a.cmp(b))
    });
    out.dedup();
    out
}

/// Removes this name + fingerprint match: on a multi-name line only the name is removed; the line goes with its last name.
fn remove_known_host(text: &str, host: &str, fingerprint: &str) -> CmdResult<String> {
    let mut out = String::with_capacity(text.len());
    let mut removed = false;
    for line in text.lines() {
        if let Some((names, _, fp)) = parse_known_host_line(line) {
            let all: Vec<&str> = names.split(',').collect();
            let kept: Vec<&str> = all
                .iter()
                .copied()
                .filter(|n| n.is_empty() || shown_host(n) != host)
                .collect();
            if fp == fingerprint && kept.len() < all.len() {
                removed = true;
                if !kept.is_empty() {
                    // the name field is the first field of the line after leading whitespace; the rest (key, comment) is kept as is
                    out.push_str(&kept.join(","));
                    out.push_str(&line.trim_start()[names.len()..]);
                    out.push('\n');
                }
                continue;
            }
        }
        out.push_str(line);
        out.push('\n');
    }
    if removed {
        Ok(out)
    } else {
        Err("err.vault.hostKeyNotFound".into())
    }
}

/// Trusted host keys in the vault (sorted by host). While locked, Err("err.vault.locked").
#[tauri::command(async)]
pub fn known_hosts_list() -> CmdResult<Vec<KnownHost>> {
    read(|d| Ok(list_known_hosts(&d.known_hosts)))
}

/// host: the listed form (`host`, `[host]:port` or hashed name); only this name + fingerprint is removed.
#[tauri::command(async)]
pub fn known_hosts_remove(host: String, fingerprint: String) -> CmdResult<()> {
    update(|d| {
        d.known_hosts = remove_known_host(&d.known_hosts, &host, &fingerprint)?;
        Ok(())
    })
}

#[cfg(test)]
mod known_hosts_tests {
    use super::*;

    const ED: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJdD7y3aLq454yWBdwLWbieU1ebz9/cu7/QEXn9OIeZJ";

    fn fp() -> String {
        parse_known_host_line(&format!("h {ED}")).unwrap().2
    }

    fn kh(host: &str) -> KnownHost {
        KnownHost {
            host: host.into(),
            algorithm: "ssh-ed25519".into(),
            fingerprint: fp(),
        }
    }

    #[test]
    fn parse_list() {
        assert!(fp().starts_with("SHA256:"));
        let text = format!(
            "# comment\n\n@cert-authority *.x {ED}\nzeta,[alpha]:2222 {ED} comment\n|1|c2FsdA==|aGFzaA== {ED}\nbroken ssh-ed25519 ???\nzeta {ED}\n"
        );
        assert_eq!(
            list_known_hosts(&text),
            vec![kh(HASHED_HOST), kh("[alpha]:2222"), kh("zeta")]
        );
        assert!(list_known_hosts("").is_empty());
    }

    #[test]
    fn remove_name_line_and_no_match() {
        let text = format!("# comment\na,b {ED} comment\n|1|eA==|eQ== {ED}\n");
        let fp = fp();
        let once = remove_known_host(&text, "a", &fp).unwrap();
        assert_eq!(
            once,
            format!("# comment\nb {ED} comment\n|1|eA==|eQ== {ED}\n")
        );
        let twice = remove_known_host(&once, "b", &fp).unwrap();
        assert_eq!(twice, format!("# comment\n|1|eA==|eQ== {ED}\n"));
        assert_eq!(
            remove_known_host(&twice, HASHED_HOST, &fp).unwrap(),
            "# comment\n"
        );
        assert!(remove_known_host(&text, "a", "SHA256:other").is_err());
        assert!(remove_known_host(&text, "c", &fp).is_err());
        assert!(remove_known_host(&text, "# comment", &fp).is_err());
    }

    #[test]
    fn locked_and_persisted() {
        let dir = std::env::temp_dir().join(format!("xaxa-kh-{}", uuid::Uuid::new_v4()));
        let tiny = Kdf { m: 8, t: 1, p: 1 };
        let mut v = Vault::new(dir.clone(), dir.clone(), tiny);
        assert_eq!(v.data().err().unwrap(), LOCKED);
        v.create("test-password-123").unwrap();
        v.update(|d| {
            d.known_hosts = format!("a,b {ED}\n");
            Ok(())
        })
        .unwrap();
        let fp = fp();
        v.update(|d| {
            d.known_hosts = remove_known_host(&d.known_hosts, "a", &fp)?;
            Ok(())
        })
        .unwrap();
        let mut fresh = Vault::new(dir.clone(), dir.clone(), tiny);
        fresh.unlock("test-password-123").unwrap();
        assert_eq!(
            list_known_hosts(&fresh.data().unwrap().known_hosts),
            vec![kh("b")]
        );
        v.lock();
        assert_eq!(
            v.update(|d| remove_known_host(&d.known_hosts, "b", &fp))
                .unwrap_err(),
            LOCKED
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
