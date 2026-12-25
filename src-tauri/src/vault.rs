//! Main vault: profiles, passwords, known_hosts and snippets in one encrypted file (`<app_config_dir>/vault.xaxa`).
//!
//! File format (numbers little-endian; the whole header is the AEAD AAD):
//! `magic(8) | version(1) | argon2 m KiB(4) | t(4) | p(4) | salt(16) | nonce(24) | XChaCha20-Poly1305(JSON)`
//! Key = Argon2id(password, salt), 32 bytes. Salt and nonce come from the OS RNG (getrandom);
//! a new nonce on every save. The export file uses the same format with a different magic.
//! While locked, the key and plaintext are not kept in memory (zeroized on release).
//! The local activity history (`<app_config_dir>/history.xaxa`) uses the same format and the vault key, with its own magic;
//! it stays next to the app config (not in a synced vault folder) and never goes into exports.
//! File versions (`versions/`, see versions.rs) and the clipboard history (`clipboard.xaxa`) follow the same rules.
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
const CONFLICT_KEY: &str = "err.vault.conflictKey";

/// Whether the vault is unlocked: kept separately so the IPC guard (lib.rs) never waits on the vault lock held during Argon2.
static UNLOCKED: AtomicBool = AtomicBool::new(false);
/// The vault was changed here since the sync watcher last told the windows
static CHANGED: AtomicBool = AtomicBool::new(false);

pub fn is_unlocked() -> bool {
    UNLOCKED.load(Ordering::SeqCst)
}

pub(crate) fn desktop_visible() -> bool {
    is_unlocked() || (cfg!(test) && GLOBAL.get().is_none())
}

const VAULT_MAGIC: &[u8; 8] = b"XAXAVLT\0";
const EXPORT_MAGIC: &[u8; 8] = b"XAXAEXP\0";
const SCROLLBACK_MAGIC: &[u8; 8] = b"XAXASCR\0";
const HISTORY_MAGIC: &[u8; 8] = b"XAXAHST\0";
const HISTORY_BAD: &str = "err.history.invalid";
const HISTORY_MAX_BATCH: usize = 100;
const HISTORY_MAX_EVENT_BYTES: usize = 16 << 10;
const HISTORY_MAX_TYPE_CHARS: usize = 40;
const HISTORY_MAX_EVENTS: usize = 5000;
const HISTORY_MAX_BYTES: usize = 2 << 20;
/// Restore payloads (profile snapshots, settings) older than this are stripped from history events.
const HISTORY_RESTORE_MS: u64 = 90 * 24 * 3600 * 1000;
const CLIPBOARD_MAGIC: &[u8; 8] = b"XAXACLP\0";
const CLIPBOARD_BAD: &str = "err.clipboard.invalid";
const CLIPBOARD_PIN_LIMIT: &str = "err.clipboard.pinLimit";
const CLIPBOARD_MAX_BATCH: usize = 100;
const CLIPBOARD_MAX_UNPINNED: usize = 200;
const CLIPBOARD_MAX_PINNED: usize = 50;
const CLIPBOARD_MAX_AGE_MS: u64 = 30 * 24 * 3600 * 1000;
const CLIPBOARD_MAX_TEXT_BYTES: usize = 64 << 10;
const CLIPBOARD_MAX_BYTES: usize = 2 << 20;
const CLIPBOARD_MAX_TARGET_CHARS: usize = 300;
const CLIPBOARD_SOURCES: [&str; 6] = ["app", "terminal", "osc52", "paste", "editor", "desktop"];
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
pub(crate) struct Kdf {
    pub(crate) m: u32,
    pub(crate) t: u32,
    pub(crate) p: u32,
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
    /// Saved logins that profiles link by id (see profiles::Identity)
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub identities: Vec<profiles::Identity>,
    /// identity id → password/passphrase
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub identity_secrets: HashMap<String, Secret>,
    /// group path ("a/b") → values its profiles inherit
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub group_defaults: BTreeMap<String, profiles::GroupDefaults>,
    /// Deleted profiles (newest last), restorable until purged
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub trash: Vec<TrashedProfile>,
    /// App settings (frontend JSON); only in export files, never in the vault itself
    #[serde(default, skip_serializing_if = "Option::is_none")]
    settings: Option<serde_json::Value>,
    /// When each entry was last changed or removed, for sync between devices (see sync.rs); never in export files
    #[serde(default, skip_serializing_if = "sync::SyncMeta::is_empty")]
    sync: sync::SyncMeta,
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
            identities: Vec::new(),
            identity_secrets: HashMap::new(),
            group_defaults: BTreeMap::new(),
            trash: Vec::new(),
            settings: None,
            sync: sync::SyncMeta::default(),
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
    /// After a master password did not open the vault: when the `.bak` that can be opened instead was written (ms)
    #[serde(skip_serializing_if = "Option::is_none")]
    backup_at: Option<u64>,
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
pub(crate) struct Sealer {
    key: Zeroizing<[u8; 32]>,
    kdf: Kdf,
    salt: [u8; SALT_LEN],
}

impl Sealer {
    pub(crate) fn new(password: &str, kdf: Kdf) -> CmdResult<Self> {
        let salt = random()?;
        Ok(Sealer {
            key: derive(password, &salt, kdf)?,
            kdf,
            salt,
        })
    }

    pub(crate) fn seal(&self, magic: &[u8; 8], payload: &impl Serialize) -> CmdResult<Vec<u8>> {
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
pub(crate) fn unseal(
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
    // It decrypted, so it is not corrupt: a newer version wrote something this one does not know. The older `.bak` must
    // not be opened instead, the next write would replace the newer vault.
    let payload: Payload =
        serde_json::from_slice(&buf).map_err(|_| ("err.vault.payload".to_string(), false))?;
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

#[cfg(test)]
thread_local! {
    /// Tests: how many more atomic writes succeed before one fails (None: all succeed).
    static WRITES_LEFT: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
    /// Tests: runs once, before the next atomic write (what another device does at that moment).
    static BEFORE_WRITE: std::cell::Cell<Option<Box<dyn FnOnce()>>> = const { std::cell::Cell::new(None) };
}

/// Atomic write: 0600 temp file in the same folder, fsync, then rename.
pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> CmdResult<()> {
    replace_file(path, bytes)?;
    sync_folder(path.parent().ok_or("err.fs.invalidPath")?);
    Ok(())
}

/// Makes the renames in a folder survive a power cut (Windows has no such call).
fn sync_folder(dir: &Path) {
    #[cfg(unix)]
    if let Err(e) = fs::File::open(dir).and_then(|d| d.sync_all()) {
        eprintln!("could not sync folder ({}): {e}", dir.display());
    }
    #[cfg(not(unix))]
    let _ = dir;
}

/// `write_atomic` without the folder sync, for many files in a row: the caller calls `sync_folder` once.
fn replace_file(path: &Path, bytes: &[u8]) -> CmdResult<()> {
    #[cfg(test)]
    if let Some(f) = BEFORE_WRITE.take() {
        f();
    }
    #[cfg(test)]
    if let Some(left) = WRITES_LEFT.get() {
        if left == 0 {
            return Err("err.fs.writePath|injected".into());
        }
        WRITES_LEFT.set(Some(left - 1));
    }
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

/// One clipboard history entry. Its Debug output leaves the text out: it must never end up in a log.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ClipEntry {
    id: String,
    text: String,
    /// Unix time in milliseconds
    at: u64,
    source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    target: Option<String>,
    #[serde(default)]
    pinned: bool,
}

impl std::fmt::Debug for ClipEntry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClipEntry")
            .field("id", &self.id)
            .field("source", &self.source)
            .field("pinned", &self.pinned)
            .finish_non_exhaustive()
    }
}

#[derive(Deserialize)]
pub struct ClipPin {
    id: String,
    pinned: bool,
}

/// `clear` removes the unpinned entries, with `clear_pinned` the pinned ones too.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ClipEdit {
    remove: Vec<String>,
    pin: Option<ClipPin>,
    clear: bool,
    clear_pinned: bool,
}

/// Larger or malformed entries are skipped silently (the frontend checks the same limits).
fn valid_clip(e: &ClipEntry) -> bool {
    !e.id.is_empty()
        && e.id.len() <= 64
        && !e.text.is_empty()
        && e.text.len() <= CLIPBOARD_MAX_TEXT_BYTES
        && CLIPBOARD_SOURCES.contains(&e.source.as_str())
        && e.target
            .as_ref()
            .is_none_or(|t| t.chars().count() <= CLIPBOARD_MAX_TARGET_CHARS)
}

/// Newest first. Unpinned entries expire after 30 days and only the newest 200 stay; the oldest unpinned go first
/// while the text is over 2 MiB in total (pinning keeps the pinned ones under that, see `clipboard_edit`).
fn cap_clipboard(entries: &mut Vec<ClipEntry>, now: u64) {
    let mut unpinned = 0;
    entries.retain(|e| {
        e.pinned
            || (now.saturating_sub(e.at) <= CLIPBOARD_MAX_AGE_MS && {
                unpinned += 1;
                unpinned <= CLIPBOARD_MAX_UNPINNED
            })
    });
    let mut total: usize = entries.iter().map(|e| e.text.len()).sum();
    while total > CLIPBOARD_MAX_BYTES {
        let Some(i) = entries.iter().rposition(|e| !e.pinned) else {
            break;
        };
        total -= entries.remove(i).text.len();
    }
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

/// Applies one window's change (`base` → `next`) to the vault's list: what another window or a synced device added,
/// edited or removed since that window loaded `base` is kept.
fn merge_snippets(cur: &[Snippet], base: &[Snippet], next: Vec<Snippet>) -> Vec<Snippet> {
    if cur == base {
        return next;
    }
    let base: HashMap<&str, &Snippet> = base.iter().map(|s| (s.id.as_str(), s)).collect();
    let kept: HashSet<&str> = next.iter().map(|s| s.id.as_str()).collect();
    let mut out: Vec<Snippet> = cur
        .iter()
        .filter(|s| kept.contains(s.id.as_str()) || !base.contains_key(s.id.as_str()))
        .cloned()
        .collect();
    for s in next {
        if base.get(s.id.as_str()) == Some(&&s) {
            continue;
        }
        match out.iter_mut().find(|x| x.id == s.id) {
            Some(x) => *x = s,
            None => out.push(s),
        }
    }
    out
}

/// The user's ~/.ssh/known_hosts (empty if there is none); None if it exists but cannot be read.
fn user_known_hosts() -> Option<String> {
    let Some(home) = std::env::home_dir() else {
        return Some(String::new());
    };
    match fs::read(home.join(".ssh").join("known_hosts")) {
        Ok(bytes) => Some(String::from_utf8_lossy(&bytes).into_owned()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Some(String::new()),
        Err(_) => None,
    }
}

/// Merges exported or synced content; existing ids (profiles and snippets) are skipped.
/// If `sanitize_untrusted` is true (import from an exported file), auto-run fields are cleared for safety.
/// `user_known_hosts` is the user's ~/.ssh/known_hosts (None: it exists but could not be read).
/// Returns the number of added profiles.
fn merge(
    d: &mut Payload,
    incoming: &Payload,
    sanitize_untrusted: bool,
    user_known_hosts: Option<&str>,
) -> usize {
    // Identities and group defaults are added, never overwritten (like profiles below).
    let mut added = HashSet::new();
    for i in &incoming.identities {
        let mut i = i.clone();
        if d.identities.len() >= profiles::MAX_IDENTITIES
            || d.identities.iter().any(|x| x.id == i.id)
            || profiles::validate_identity(&mut i).is_err()
        {
            continue;
        }
        if let Some(s) = incoming.identity_secrets.get(&i.id) {
            d.identity_secrets.insert(i.id.clone(), s.clone());
        }
        added.insert(i.id.clone());
        d.identities.push(i);
    }
    // An imported file must not change how this vault's own sessions connect (jump host, login): no defaults for a
    // group (or a parent of one) they are in.
    let local_groups: Vec<String> = d
        .profiles
        .iter()
        .filter_map(|p| p.group.as_deref().map(profiles::group_path))
        .collect();
    let local_defaults: Vec<String> = d.group_defaults.keys().cloned().collect();
    for (group, g) in &incoming.group_defaults {
        let (mut group, mut g) = (group.clone(), g.clone());
        // Like a profile's link: a group default may only name an identity from the same file, or the file's
        // profiles in that group would inherit this vault's login and password.
        if sanitize_untrusted && g.identity_id.as_ref().is_some_and(|id| !added.contains(id)) {
            g.identity_id = None;
        }
        if d.group_defaults.len() < profiles::MAX_GROUP_DEFAULTS
            && profiles::validate_group_defaults(&mut group, &mut g) == Ok(true)
            && !(sanitize_untrusted
                && local_groups.iter().any(|l| {
                    l == &group || l.strip_prefix(&group).is_some_and(|r| r.starts_with('/'))
                }))
        {
            d.group_defaults.entry(group).or_insert(g);
        }
    }
    let mut seen: HashSet<String> = d.profiles.iter().map(|p| p.id.clone()).collect();
    let start = d.profiles.len();
    for p in &incoming.profiles {
        if seen.contains(&p.id) {
            continue;
        }
        let mut p = p.clone();
        if sanitize_untrusted {
            // In imported profiles, what runs on its own (startup command, expect replies, RDP start program, a
            // ProxyCommand: a local program) and what hands local resources to the server (tunnels, agent forwarding,
            // trusted X11, RDP shared folder, printers, microphone and smart cards) are cleared for safety.
            p.startup_command = None;
            p.expect_rules.clear();
            p.rdp_start_program = None;
            p.proxy_command = None;
            p.tunnels.clear();
            p.forward_agent = false;
            p.forward_x11_trusted = false;
            p.rdp_shared_folder = None;
            p.rdp_microphone = None;
            p.rdp_smartcards = None;
            p.rdp_printers = None;
            p.ai_access = Some(profiles::AiAccessPolicy::Off);
            p.ai_notes.clear();
            // A session in a group (or under one) with this vault's defaults would inherit its identity, login and
            // jump host: it is imported ungrouped, with what the file's own group gave it.
            if let Some(g) = p.group.as_deref().map(profiles::group_path)
                && local_defaults.iter().any(|l| {
                    *l == g
                        || g.strip_prefix(l.as_str())
                            .is_some_and(|r| r.starts_with('/'))
                })
            {
                let file_identity = profiles::identity_of(incoming, &p).map(|i| i.id.clone());
                p = profiles::resolve(incoming, p);
                p.identity_id = p.identity_id.or(file_identity);
                p.group = None;
            }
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
    // A link to an unknown identity is removed (the profile keeps its copied login); kept ones take this vault's login.
    // An imported profile may only link an identity from the same file: one already here would hand its password to
    // the imported profile's server.
    let mut linked = Vec::new();
    for p in &mut d.profiles[start..] {
        match p.identity_id.clone() {
            Some(id)
                if (!sanitize_untrusted || added.contains(&id))
                    && d.identities.iter().any(|i| i.id == id) =>
            {
                linked.push(id)
            }
            Some(_) => p.identity_id = None,
            None => {}
        }
    }
    for id in linked {
        profiles::sync_identity(d, &id);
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
    // Collect host names already in the vault's and the user's known_hosts (lowercase + hashed lines): an import must
    // not add a second/different key for a known host and suppress the MITM warning (a vault entry hides ~/.ssh's).
    // Fields with a pattern, a negation or a hash are matched one by one; the names of all others are looked up.
    let mut existing_patterns: Vec<String> = Vec::new();
    let mut existing_names: HashSet<String> = HashSet::new();
    let is_pattern = |field: &str| field.contains(['*', '?', '!', '|']);
    let mut existing_plain: HashSet<String> = HashSet::new();
    let mut existing_hashed: Vec<String> = Vec::new();
    let mut existing_wildcard = false;
    let mut collect_existing = |l: &str| {
        let mut f = l.split_whitespace();
        let first = f.next().unwrap_or("");
        let host_field = if first.starts_with('@') {
            f.next().unwrap_or("")
        } else {
            first
        };
        if host_field.is_empty() {
            return;
        }
        if is_pattern(host_field) {
            existing_patterns.push(host_field.to_string());
        } else {
            existing_names.extend(host_field.split(',').map(normalize));
        }
        for h in host_field.split(',').filter(|s| !s.is_empty()) {
            if h.strip_prefix('!').unwrap_or(h).contains(['*', '?']) {
                existing_wildcard = true;
            }
            if h.starts_with("|1|") {
                existing_hashed.push(h.to_string());
            } else {
                existing_plain.insert(normalize(h));
            }
        }
    };
    for l in [d.known_hosts.as_str(), user_known_hosts.unwrap_or("")]
        .into_iter()
        .flat_map(str::lines)
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
    {
        collect_existing(l);
    }
    drop(collect_existing);
    // Like ssh.rs: an existing host list may contain glob patterns (`*`, `?`) and `!` negations.
    let host_list_matches = |hosts: &str, pattern: &str| {
        let pattern = normalize(pattern);
        let mut matched = false;
        for entry in hosts.split(',') {
            let (negated, token) = match entry.strip_prefix('!') {
                Some(token) => (true, token),
                None => (false, entry),
            };
            if token.is_empty() {
                continue;
            }
            let hit = if token.starts_with('|') {
                crate::ssh::matches_hashed_host(token, &pattern)
            } else {
                crate::sshconfig::glob(&normalize(token), &pattern)
            };
            if hit {
                if negated {
                    return false;
                }
                matched = true;
            }
        }
        matched
    };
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
            // Two hashed names cannot be compared: a hashed line is taken only if no hashed entry exists. An unreadable
            // ~/.ssh/known_hosts may know any host. A hashed host cannot be checked against an existing wildcard/negation
            // pattern, so any existing wildcard is treated as a conflict.
            let conflicts = user_known_hosts.is_none()
                || host_field.split(',').filter(|s| !s.is_empty()).any(|h| {
                    if h.starts_with('|') {
                        !h.starts_with("|1|")
                            || !existing_hashed.is_empty()
                            || existing_wildcard
                            || existing_plain
                                .iter()
                                .any(|p| crate::ssh::matches_hashed_host(h, p))
                    } else {
                        let hl = normalize(h);
                        existing_names.contains(&hl)
                            || existing_patterns
                                .iter()
                                .any(|hosts| host_list_matches(hosts, &hl))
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
            // Names from lines already taken in this file must block a second key for the same host.
            if !host_field.starts_with('#') && !host_field.is_empty() {
                if is_pattern(host_field) {
                    existing_patterns.push(host_field.to_string());
                } else {
                    existing_names.extend(host_field.split(',').map(normalize));
                }
                for h in host_field.split(',').filter(|s| !s.is_empty()) {
                    if h.starts_with('|') {
                        existing_hashed.push(h.to_string());
                    } else {
                        existing_plain.insert(normalize(h));
                    }
                }
            }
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
    /// Stamp of a changed `vault.xaxa` this key does not open: the watcher reports it once and skips it until it changes
    foreign_stamp: Option<(std::time::SystemTime, u64)>,
    /// A write merged external changes the windows were not told about yet (see `sync_from_disk`)
    merged_by_write: std::cell::Cell<bool>,
    /// Stamp of the `vault.xaxa` a master password did not open, until a password or a write makes it known again.
    /// Allows `unlock_backup`; a write keeps that file first (see `previous`).
    unreadable: std::cell::Cell<Option<(std::time::SystemTime, u64)>>,
}

const FOLDER_HAS_VAULT: &str = "err.vault.folderHasVault";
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

/// Moves a vault file to a timestamped backup instead of deleting it, so a corrupt, vanished or accidentally reset
/// vault can be recovered.
fn archive(p: &Path) -> CmdResult<()> {
    let mut archived = p.as_os_str().to_os_string();
    archived.push(format!(
        ".reset-{}-{}",
        now_ms() / 1000,
        uuid::Uuid::new_v4().simple()
    ));
    match fs::rename(p, &archived) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => {
            Err(crate::err!("err.vault.write", error = e))
        }
        _ => Ok(()),
    }
}

impl Vault {
    fn new(config_dir: PathBuf, data_dir: PathBuf, kdf: Kdf) -> Self {
        let vault_dir = fs::read_to_string(config_dir.join(VAULT_DIR_POINTER))
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !profiles::is_unc_path(s))
            .map(PathBuf::from)
            // Kept when the folder is not there (see `require_folder`): falling back would look like a first run.
            .filter(|p| p.is_absolute())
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
            foreign_stamp: None,
            merged_by_write: false.into(),
            unreadable: None.into(),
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
    fn scrollback_path(&self) -> PathBuf {
        self.config_dir.join("scrollback.xaxa")
    }

    fn scrollback_read(&self) -> CmdResult<Option<String>> {
        let sealer = &self.open.as_ref().ok_or(LOCKED)?.sealer;
        let bytes = match read_vault_file(&self.scrollback_path()) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(crate::err!("err.fs.read", error = e)),
        };
        let (_, buf) = decrypt(
            SCROLLBACK_MAGIC,
            &bytes,
            |_, _| Ok(sealer.key.clone()),
            UNKNOWN_FORMAT,
        )
        .map_err(|(err, _)| err)?;
        serde_json::from_slice(&buf)
            .map(Some)
            .map_err(|_| UNKNOWN_FORMAT.into())
    }

    fn scrollback_write(&self, text: Option<String>) -> CmdResult<()> {
        let sealer = &self.open.as_ref().ok_or(LOCKED)?.sealer;
        let Some(text) = text else {
            return remove_if_exists(&self.scrollback_path());
        };
        if text.len() > 8 * 1024 * 1024 {
            return Err("err.fs.tooBig".into());
        }
        let bytes = sealer.seal(SCROLLBACK_MAGIC, &text)?;
        ensure_private_dir(&self.config_dir)?;
        write_atomic(&self.scrollback_path(), &bytes)
    }

    fn history_path(&self) -> PathBuf {
        self.config_dir.join("history.xaxa")
    }

    fn history_bak_path(&self) -> PathBuf {
        self.config_dir.join("history.xaxa.bak")
    }

    fn clipboard_path(&self) -> PathBuf {
        self.config_dir.join("clipboard.xaxa")
    }

    /// The history and the clipboard with their names while another vault is open (None: a vault without a usable id).
    fn parked_lists(&self) -> Option<[(PathBuf, PathBuf); 2]> {
        let id = &self.data().ok()?.id;
        // The id comes from a synced file and becomes part of a file name
        if id.is_empty() || id.len() > 64 || !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return None;
        }
        Some([self.history_path(), self.clipboard_path()].map(|p| {
            let parked = p.with_extension(format!("{id}.xaxa"));
            (p, parked)
        }))
    }

    /// Another vault is about to be opened: its first write would replace this one's lists.
    fn park_lists(&self) {
        for (p, parked) in self.parked_lists().into_iter().flatten() {
            if p.exists()
                && let Err(e) = fs::rename(&p, &parked)
            {
                eprintln!("Could not set the lists of this vault aside: {e}");
            }
        }
    }

    fn unpark_lists(&self) {
        for (p, parked) in self.parked_lists().into_iter().flatten() {
            if parked.exists()
                && !p.exists()
                && let Err(e) = fs::rename(&parked, &p)
            {
                eprintln!("Could not bring the lists of this vault back: {e}");
            }
        }
    }

    fn legacy_profiles(&self) -> PathBuf {
        self.config_dir.join("profiles.json")
    }
    fn legacy_known_hosts(&self) -> PathBuf {
        self.data_dir.join("known_hosts")
    }

    /// Whether the chosen vault folder is not there (drive not mounted, share offline). An unmounted mount point can be
    /// an empty folder; the real one has the vault, its `.bak` or a file a reset set aside.
    fn folder_missing(&self) -> bool {
        self.vault_dir != self.config_dir
            && !fs::read_dir(&self.vault_dir).is_ok_and(|dir| {
                dir.flatten()
                    .any(|e| e.file_name().to_string_lossy().starts_with("vault.xaxa"))
            })
    }

    fn require_folder(&self) -> CmdResult<()> {
        if self.folder_missing() {
            return Err(crate::err!(
                "err.vault.folderMissing",
                path = self.vault_dir.display()
            ));
        }
        Ok(())
    }

    /// Gives up a missing vault folder for the default one; nothing happens if it came back. Only before the first
    /// unlock: after a lock a new vault here would open into the live sessions of the missing one's owner.
    fn use_default_folder(&mut self) -> CmdResult<()> {
        self.require_startup_unlock()?;
        if self.open.is_none() && self.folder_missing() {
            remove_if_exists(&self.config_dir.join(VAULT_DIR_POINTER))?;
            self.vault_dir = self.config_dir.clone();
        }
        Ok(())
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
            backup_at: self
                .unreadable
                .get()
                .filter(|_| self.open.is_none())
                .and_then(|_| fs::metadata(self.backup_path()).ok()?.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64),
        }
    }

    fn set_open(&mut self, open: Option<Unlocked>) {
        UNLOCKED.store(open.is_some(), Ordering::SeqCst);
        self.foreign_stamp = None;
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
        if let Some(old) = self.previous(sealer)? {
            write_atomic(&self.backup_path(), &old)?;
        }
        write_atomic(&self.path(), &bytes)?;
        self.unreadable.set(None);
        Ok(())
    }

    /// The file about to be replaced, if it opens with this key: a corrupt main file must not overwrite a good `.bak`.
    /// Opened from the `.bak` instead, the file that did not open is first kept under a new name.
    fn previous(&self, sealer: &Sealer) -> CmdResult<Option<Vec<u8>>> {
        let path = self.path();
        let old = match read_vault_file(&path) {
            Ok(old) => old,
            // A missing or oversized file (which this key cannot open) is not backed up.
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::FileTooLarge
                ) =>
            {
                return Ok(None);
            }
            Err(e) => return Err(crate::err!("err.vault.read", error = e)),
        };
        let key_for = |_: &[u8], _| Ok(sealer.key.clone());
        if unseal_with(VAULT_MAGIC, &old, key_for, UNKNOWN_FORMAT).is_ok() {
            return Ok(Some(old));
        }
        if self.unreadable.get().is_some() {
            // A copy, not a rename: a crash before the new file is written must not leave the folder without a vault.
            let mut kept = path.into_os_string();
            kept.push(format!(
                ".unreadable-{}-{}",
                now_ms() / 1000,
                uuid::Uuid::new_v4().simple()
            ));
            write_atomic(Path::new(&kept), &old)?;
        }
        Ok(None)
    }

    /// Modifies a copy; if writing to disk fails, the in-memory state is unchanged.
    /// If an external sync tool (Syncthing/Nextcloud etc.) updated the file, merges before writing.
    fn update<T>(&mut self, f: impl FnOnce(&mut Payload) -> CmdResult<T>) -> CmdResult<T> {
        let u = self.open.as_ref().ok_or(LOCKED)?;
        let mut next = self.with_external_changes()?;
        let before = next.clone();
        let out = f(&mut next)?;
        let now = now_ms();
        next.purge_trash(now);
        sync::stamp_changes(&before, &mut next, now);
        self.write(&u.sealer, &next)?;
        self.last_stamp = self.disk_stamp();
        if let Some(u) = self.open.as_mut() {
            u.data = next;
        }
        CHANGED.store(true, Ordering::SeqCst);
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
            sync::sync_merge(&mut next, &external, user_known_hosts().as_deref());
            self.merged_by_write.set(true);
        }
        Ok(next)
    }

    /// Merges external disk changes (from Syncthing/Nextcloud/iCloud/OneDrive) into the open in-memory vault.
    /// Writes back to disk only when the merge kept local state differing from the external file.
    /// Returns Ok(true) if external changes were merged, now or by a write since the last call.
    fn sync_from_disk(&mut self) -> CmdResult<bool> {
        let Some(u) = self.open.as_ref() else {
            return Ok(false);
        };
        let Some(cur_stamp) = self.disk_stamp() else {
            return Ok(false);
        };
        if !self.last_stamp.is_some_and(|prev| cur_stamp != prev) {
            return Ok(self.merged_by_write.take());
        }
        let bytes =
            read_vault_file(&self.path()).map_err(|e| crate::err!("err.vault.read", error = e))?;
        let (_, external) = unseal_with(
            VAULT_MAGIC,
            &bytes,
            |_, _| Ok(u.sealer.key.clone()),
            EXTERNAL_CHANGED,
        )
        .map_err(|_| EXTERNAL_CHANGED)?;
        let mut merged = u.data.clone();
        sync::sync_merge(&mut merged, &external, user_known_hosts().as_deref());
        if sync::needs_write(&merged, &external) {
            self.write(&u.sealer, &merged)?;
            self.last_stamp = self.disk_stamp();
        } else {
            self.last_stamp = Some(cur_stamp);
        }
        if let Some(u) = self.open.as_mut() {
            u.data = merged;
        }
        self.merged_by_write.set(false);
        Ok(true)
    }

    /// `sync_from_disk` for the watcher: a file this key does not open is read once, not at every poll.
    fn poll_disk(&mut self) -> CmdResult<bool> {
        let stamp = self.disk_stamp();
        if stamp.is_some() && stamp == self.foreign_stamp {
            return Ok(false);
        }
        let res = self.sync_from_disk();
        self.foreign_stamp = match &res {
            Err(e) if e == EXTERNAL_CHANGED => stamp,
            _ => None,
        };
        res
    }

    /// Copies a sync tool put next to the vault when two devices changed it at once, e.g.
    /// `vault.sync-conflict-20260101-120000-ABCDEFG.xaxa`, `vault (conflicted copy).xaxa` or `vault-LAPTOP.xaxa`.
    fn conflict_copies(dir: &Path) -> Vec<PathBuf> {
        let is_vault = |path: &Path| {
            use io::Read;
            let mut magic = [0u8; VAULT_MAGIC.len()];
            fs::File::open(path).is_ok_and(|mut f| f.read_exact(&mut magic).is_ok())
                && magic == *VAULT_MAGIC
        };
        let mut found: Vec<PathBuf> = fs::read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| {
                let name = e.file_name();
                let name = name.to_string_lossy();
                name != "vault.xaxa"
                    && name.starts_with("vault")
                    && name.ends_with(".xaxa")
                    && e.file_type().is_ok_and(|t| t.is_file())
            })
            .map(|e| e.path())
            .filter(|p| is_vault(p))
            .collect();
        found.sort();
        found
    }

    /// Merges the conflict copies into the vault. A merged copy is kept under a `.merged` name, never deleted.
    /// Returns how many were merged and how many this vault's key does not open.
    fn merge_conflicts(&mut self) -> CmdResult<(usize, usize)> {
        let (mut count, mut unreadable) = (0, 0);
        for path in Self::conflict_copies(&self.vault_dir) {
            let bytes =
                read_vault_file(&path).map_err(|e| crate::err!("err.vault.read", error = e))?;
            let mut merged = self.with_external_changes()?;
            let u = self.open.as_mut().ok_or(LOCKED)?;
            let Ok((_, copy)) = unseal_with(
                VAULT_MAGIC,
                &bytes,
                |_, _| Ok(u.sealer.key.clone()),
                CONFLICT_KEY,
            ) else {
                unreadable += 1;
                continue;
            };
            sync::sync_merge(&mut merged, &copy, user_known_hosts().as_deref());
            let u = self.open.as_ref().ok_or(LOCKED)?;
            self.write(&u.sealer, &merged)?;
            self.last_stamp = self.disk_stamp();
            if let Some(u) = self.open.as_mut() {
                u.data = merged;
            }
            CHANGED.store(true, Ordering::SeqCst);
            let mut kept = path.clone().into_os_string();
            kept.push(".merged");
            fs::rename(&path, kept).map_err(|e| crate::err!("err.vault.write", error = e))?;
            count += 1;
        }
        Ok((count, unreadable))
    }

    fn create(&mut self, password: &str) -> CmdResult<()> {
        check_password(password)?;
        self.require_folder()?;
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
        let legacy = profiles::load_legacy(&self.legacy_profiles())?;
        let mut lossy = false;
        for mut p in legacy {
            if profiles::validate(&mut p).is_ok() && ids.insert(p.id.clone()) {
                data.profiles.push(p);
            } else {
                lossy = true;
            }
        }
        // A jump host link is kept if its target came over too.
        for i in 0..data.profiles.len() {
            if profiles::check_jump(&data.profiles, &data.profiles[i]).is_err() {
                data.profiles[i].jump_profile_id = None;
                lossy = true;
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
        // The `.bak` of a vault that vanished may be its last copy: the new vault's second write must not replace it.
        archive(&self.backup_path())?;
        self.write(&sealer, &data)?;
        self.set_open(Some(Unlocked { sealer, data }));
        self.fails = 0;
        self.last_stamp = self.disk_stamp();
        // Vault written; the old unencrypted files are no longer needed, unless something in them did not come over:
        // then profiles.json is kept as profiles.json.migrated.
        let legacy = self.legacy_profiles();
        let kept = if lossy {
            fs::rename(&legacy, legacy.with_extension("json.migrated"))
                .map_err(|e| crate::err!("err.vault.write", error = e))
        } else {
            remove_if_exists(&legacy)
        };
        for r in [kept, remove_if_exists(&self.legacy_known_hosts())] {
            if let Err(e) = r {
                eprintln!("{e}");
            }
        }
        Ok(())
    }

    /// Always verifies against the file (even when unlocked); a wrong password increments `fails`.
    fn unlock(&mut self, password: &str) -> CmdResult<()> {
        let stamp = self.disk_stamp();
        let res = self.open_with(|salt, kdf| derive(password, salt, kdf), WRONG_PASSWORD);
        if res.as_ref().is_err_and(|e| e == WRONG_PASSWORD) {
            self.fails = self.fails.saturating_add(1);
            self.unreadable.set(stamp);
        }
        res
    }

    /// Opens the `.bak` after a failed `unlock`, when the user asks for it. True if the backup was opened, false if the
    /// password opened the vault itself (mistyped before, or a good file was synced in since).
    fn unlock_backup(&mut self, password: &str) -> CmdResult<bool> {
        let Some(stamp) = self.unreadable.get().filter(|_| self.open.is_none()) else {
            return self.unlock(password).map(|()| false);
        };
        let bak = read_vault_file(&self.backup_path())
            .map_err(|e| crate::err!("err.vault.read", error = e))?;
        let key_for = |salt: &[u8], kdf| derive(password, salt, kdf);
        match self.open_with(key_for, WRONG_PASSWORD) {
            Err(e) if e == WRONG_PASSWORD => {}
            res => return res.map(|()| false),
        }
        // Counted for any error: the password was tried on the vault above. A success does not reset the count, or an old
        // password that opens the backup would give free guesses at the current one.
        let (sealer, data) = unseal_with(VAULT_MAGIC, &bak, key_for, WRONG_PASSWORD)
            .inspect_err(|_| self.fails = self.fails.saturating_add(1))?;
        self.set_open(Some(Unlocked { sealer, data }));
        // Of the file that failed, not of the one there now: one synced in since is an external change, never overwritten.
        self.last_stamp = Some(stamp);
        self.after_unlock();
        Ok(true)
    }

    /// Unlocks with the remembered key; REMEMBER_STALE if the key is not for this vault (password changed, vault reset).
    /// A corrupt file does not delete the remembered key.
    fn unlock_with_key(&mut self, key: &[u8; 32]) -> CmdResult<()> {
        self.open_with(|_, _| Ok(Zeroizing::new(*key)), REMEMBER_STALE)
    }

    /// If the main file is corrupt (format/JSON error), automatically tries the `.bak` backup.
    fn open_with(
        &mut self,
        key_for: impl Fn(&[u8], Kdf) -> CmdResult<Zeroizing<[u8; 32]>>,
        bad: &str,
    ) -> CmdResult<()> {
        // Taken before the read: a file synced in while the key is derived must count as an external change.
        let stamp = self.disk_stamp();
        let bytes = match read_vault_file(&self.path()) {
            Ok(b) => b,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                self.require_folder()?;
                return Err("err.vault.notFound".into());
            }
            Err(e) => return Err(crate::err!("err.vault.read", error = e)),
        };
        let (sealer, data) = match unseal_checked(VAULT_MAGIC, &bytes, &key_for, bad) {
            Err((e, true)) => match read_vault_file(&self.backup_path()) {
                Ok(bak) => unseal_with(VAULT_MAGIC, &bak, &key_for, bad)?,
                Err(_) => return Err(e),
            },
            res => res.map_err(|(e, _)| e)?,
        };
        self.set_open(Some(Unlocked { sealer, data }));
        self.fails = 0;
        self.last_stamp = stamp;
        self.unreadable.set(None);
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
        self.unpark_lists();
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
        self.unreadable.set(None);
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
        // Read before anything is written: a history that cannot be read now fails the change instead of being dropped.
        let history = self.history_read(&self.open.as_ref().ok_or(LOCKED)?.sealer)?;
        // An unreadable scrollback is dropped below rather than failing the change.
        let scrollback = self.scrollback_read().ok().flatten();
        // An unreadable clipboard history is dropped below rather than failing the change.
        let clipboard = self
            .clipboard_read(&self.open.as_ref().ok_or(LOCKED)?.sealer)
            .unwrap_or_default();
        let sealer = Sealer::new(next, self.kdf)?;
        // File versions are re-sealed into a staging folder before the vault changes key (see versions.rs).
        self.versions_stage_reseal(&self.open.as_ref().ok_or(LOCKED)?.sealer, &sealer)?;
        // Like update(): changes synced from another device are merged in, not overwritten. Last, because the key and the
        // versions above take seconds in which a sync tool may replace the file.
        let written = self.with_external_changes().and_then(|data| {
            let bytes = sealer.seal(VAULT_MAGIC, &data)?;
            ensure_private_dir(&self.config_dir)?;
            if self.unreadable.get().is_some() {
                self.previous(&self.open.as_ref().ok_or(LOCKED)?.sealer)?;
            }
            write_atomic(&self.path(), &bytes)?;
            self.unreadable.set(None);
            Ok((data, bytes))
        });
        let (data, bytes) = match written {
            Ok(written) => written,
            Err(e) => {
                self.versions_discard_reseal();
                return Err(e);
            }
        };
        self.last_stamp = self.disk_stamp();
        self.versions_commit_reseal(&sealer);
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
        if let Err(e) = self.clipboard_write(&sealer, &clipboard) {
            let _ = remove_if_exists(&self.clipboard_path());
            eprintln!("Could not re-seal the clipboard history: {e}");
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
        match scrollback {
            Some(text) => {
                if let Err(e) = self.scrollback_write(Some(text)) {
                    eprintln!("Could not re-seal the scrollback: {e}");
                    if let Err(rm_err) = remove_if_exists(&self.scrollback_path()) {
                        eprintln!("Could not remove stale scrollback: {rm_err}");
                    }
                }
            }
            None => {
                let _ = remove_if_exists(&self.scrollback_path());
            }
        }
        Ok(())
    }

    fn reset(&mut self) -> CmdResult<()> {
        self.set_open(None);
        self.fails = 0;
        for p in [self.path(), self.backup_path()] {
            archive(&p)?;
        }
        for p in [
            self.legacy_profiles(),
            self.legacy_known_hosts(),
            self.history_path(),
            self.history_bak_path(),
            self.scrollback_path(),
            self.clipboard_path(),
        ] {
            remove_if_exists(&p)?;
        }
        self.versions_remove_all()
    }

    /// What an export file holds: the vault without its trash, plus the app settings (`settings`, optional).
    fn export_data(&self, password: &str, settings: Option<Value>) -> CmdResult<(Payload, Kdf)> {
        let mut data = self.data()?.clone();
        check_password(password)?;
        if settings.as_ref().is_some_and(|v| !settings_ok(v)) {
            return Err("err.vault.payload".into());
        }
        data.trash.clear();
        data.id.clear();
        data.sync = sync::SyncMeta::default();
        data.settings = settings;
        Ok((data, self.kdf))
    }

    fn import_data(&mut self, mut incoming: Payload) -> CmdResult<ImportResult> {
        let settings = incoming.settings.take().filter(settings_ok);
        let user = user_known_hosts();
        let added = self.update(|d| Ok(merge(d, &incoming, true, user.as_deref())))?;
        Ok(ImportResult { added, settings })
    }

    /// Events sealed with the vault key. A missing file or one the key cannot open (another vault, corrupt) is an
    /// empty history; any other read error (locked by a sync tool, no permission) is returned, so an append never
    /// replaces a history it could not read.
    fn history_read(&self, sealer: &Sealer) -> CmdResult<Vec<Value>> {
        let bytes = match read_vault_file(&self.history_path()) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(crate::err!("err.fs.read", error = e)),
        };
        let events = decrypt(
            HISTORY_MAGIC,
            &bytes,
            |_, _| Ok(sealer.key.clone()),
            UNKNOWN_FORMAT,
        )
        .ok()
        .and_then(|(_, buf)| serde_json::from_slice(&buf).ok());
        Ok(events.unwrap_or_else(|| {
            // The next append replaces the file: the first unreadable one is kept aside (never overwritten).
            let bak = self.history_bak_path();
            if !bak.exists()
                && let Err(e) = write_atomic(&bak, &bytes)
            {
                eprintln!("Could not keep the unreadable history: {e}");
            }
            Vec::new()
        }))
    }

    fn history_write(&self, sealer: &Sealer, events: &[Value]) -> CmdResult<()> {
        let bytes = sealer.seal(HISTORY_MAGIC, &events)?;
        ensure_private_dir(&self.config_dir)?;
        write_atomic(&self.history_path(), &bytes)
    }

    fn history_get(&self) -> CmdResult<Vec<Value>> {
        self.history_read(&self.open.as_ref().ok_or(LOCKED)?.sealer)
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
        let mut all = self.history_read(&u.sealer)?;
        all.extend(events);
        cap_history(&mut all, now_ms());
        self.history_write(&u.sealer, &all)
    }

    /// File versions go with the history (they are the history of file edits).
    fn history_clear(&self) -> CmdResult<()> {
        self.open.as_ref().ok_or(LOCKED)?;
        remove_if_exists(&self.history_path())?;
        self.versions_remove_all()
    }

    /// Entries sealed with the vault key, newest first, expired ones left out. A missing file or one the key cannot
    /// open (another vault, corrupt) is an empty list, replaced on the next write; other read errors are returned.
    fn clipboard_read(&self, sealer: &Sealer) -> CmdResult<Vec<ClipEntry>> {
        let bytes = match read_vault_file(&self.clipboard_path()) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(crate::err!("err.fs.read", error = e)),
        };
        let mut entries: Vec<ClipEntry> = decrypt(
            CLIPBOARD_MAGIC,
            &bytes,
            |_, _| Ok(sealer.key.clone()),
            UNKNOWN_FORMAT,
        )
        .ok()
        .and_then(|(_, buf)| serde_json::from_slice(&buf).ok())
        .unwrap_or_default();
        cap_clipboard(&mut entries, now_ms());
        Ok(entries)
    }

    /// An empty list deletes the file.
    fn clipboard_write(&self, sealer: &Sealer, entries: &[ClipEntry]) -> CmdResult<()> {
        if entries.is_empty() {
            return remove_if_exists(&self.clipboard_path());
        }
        let bytes = sealer.seal(CLIPBOARD_MAGIC, &entries)?;
        ensure_private_dir(&self.config_dir)?;
        write_atomic(&self.clipboard_path(), &bytes)
    }

    fn clipboard_get(&self) -> CmdResult<Vec<ClipEntry>> {
        self.clipboard_read(&self.open.as_ref().ok_or(LOCKED)?.sealer)
    }

    /// Entries oldest first; one whose text is already there moves to the top with its id and pin.
    fn clipboard_add(&self, entries: Vec<ClipEntry>) -> CmdResult<Vec<ClipEntry>> {
        let u = self.open.as_ref().ok_or(LOCKED)?;
        if entries.len() > CLIPBOARD_MAX_BATCH {
            return Err(CLIPBOARD_BAD.into());
        }
        let mut all = self.clipboard_read(&u.sealer)?;
        for e in entries.into_iter().filter(valid_clip) {
            let entry = match all.iter().position(|x| x.text == e.text) {
                Some(i) => {
                    let old = all.remove(i);
                    ClipEntry {
                        id: old.id,
                        pinned: old.pinned,
                        ..e
                    }
                }
                None => ClipEntry { pinned: false, ..e },
            };
            all.insert(0, entry);
        }
        cap_clipboard(&mut all, now_ms());
        self.clipboard_write(&u.sealer, &all)?;
        Ok(all)
    }

    fn clipboard_edit(&self, edit: ClipEdit) -> CmdResult<Vec<ClipEntry>> {
        let u = self.open.as_ref().ok_or(LOCKED)?;
        let mut all = self.clipboard_read(&u.sealer)?;
        if edit.clear {
            all.retain(|e| e.pinned && !edit.clear_pinned);
        }
        all.retain(|e| !edit.remove.contains(&e.id));
        if let Some(pin) = edit.pin
            && let Some(i) = all.iter().position(|e| e.id == pin.id)
        {
            if pin.pinned && !all[i].pinned {
                let (count, bytes) = all
                    .iter()
                    .filter(|e| e.pinned)
                    .fold((0, all[i].text.len()), |(n, b), e| {
                        (n + 1, b + e.text.len())
                    });
                if count >= CLIPBOARD_MAX_PINNED || bytes > CLIPBOARD_MAX_BYTES {
                    return Err(CLIPBOARD_PIN_LIMIT.into());
                }
            }
            all[i].pinned = pin.pinned;
        }
        self.clipboard_write(&u.sealer, &all)?;
        Ok(all)
    }
}

fn write_export(path: &Path, password: &str, kdf: Kdf, data: &Payload) -> CmdResult<()> {
    write_atomic(path, &Sealer::new(password, kdf)?.seal(EXPORT_MAGIC, data)?)
}

fn read_export(path: &Path, password: &str) -> CmdResult<Payload> {
    let bytes = crate::types::read_bytes_capped(path, MAX_IMPORT_BYTES).map_err(|e| match e {
        crate::types::ReadCappedErr::NotFile => "err.fs.invalidPath".to_string(),
        crate::types::ReadCappedErr::TooBig => "err.fs.tooBig".to_string(),
        crate::types::ReadCappedErr::Io(io) => crate::err!("err.fs.read", error = io),
    })?;
    Ok(unseal(EXPORT_MAGIC, &bytes, password, WRONG_FILE_PASSWORD)?.1)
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

impl Vault {
    /// See `vault_location_set`; returns whether the target folder already had a vault (FOLDER_HAS_VAULT without `switch`).
    fn set_location(&mut self, dir: Option<String>, switch: bool) -> CmdResult<bool> {
        let key = self.key()?;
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
            _ => self.config_dir.clone(),
        };
        // Compared canonically: another spelling of the same folder (symlink, letter case) is not a move.
        // The canonical form is not stored: a Windows `\\?\` path would be rejected as UNC on the next start.
        let same_dir = |a: &Path, b: &Path| {
            a == b || matches!((fs::canonicalize(a), fs::canonicalize(b)), (Ok(x), Ok(y)) if x == y)
        };
        if same_dir(&target_dir, &self.vault_dir) {
            return Ok(false);
        }
        let target_dir = if same_dir(&target_dir, &self.config_dir) {
            self.config_dir.clone()
        } else {
            target_dir
        };
        let set_aside = |p: &Path| {
            let mut stale = p.as_os_str().to_os_string();
            stale.push(format!(".stale-{}", uuid::Uuid::new_v4().simple()));
            fs::rename(p, &stale).map_err(|e| crate::err!("err.vault.write", error = e))
        };
        let target_vault = target_dir.join("vault.xaxa");
        let src_vault = self.path();
        let pointer = self.config_dir.join(VAULT_DIR_POINTER);
        // Copy the vault first, then write the pointer: if the copy fails, the pointer must not point to a folder without a vault.
        // A copy of this vault in the default folder (it opens with the same key) is a stale leftover of our move; it is
        // set aside (not deleted) so it is not opened. Any other vault there is the user's own and stays.
        let is_leftover = || {
            read_vault_file(&target_vault).is_ok_and(|b| {
                unseal_with(VAULT_MAGIC, &b, |_, _| Ok(key.clone()), UNKNOWN_FORMAT).is_ok()
            })
        };
        if target_dir == self.config_dir && src_vault.exists() && is_leftover() {
            set_aside(&target_vault)?;
        }
        let target_exists = target_vault.exists();
        if target_exists && !switch {
            return Err(FOLDER_HAS_VAULT.into());
        }
        let copied = if !target_exists && src_vault.exists() {
            // Opened from the backup: the file that did not open is kept and replaced here first, not moved as the vault
            if self.unreadable.get().is_some() {
                self.update(|_| Ok(()))?;
            }
            // What another device wrote since the last poll is copied too, so it must be in memory: the new file counts
            // as known below, and the next change here would drop it.
            if self.sync_from_disk()? {
                self.merged_by_write.set(true);
            }
            // A `.bak` without its vault is stale (it may still open with an old password): unlock must not fall back to it.
            let target_bak = target_dir.join("vault.xaxa.bak");
            if target_bak.exists() {
                set_aside(&target_bak)?;
            }
            let bytes = read_vault_file(&src_vault)
                .map_err(|e| crate::err!("err.vault.read", error = e))?;
            write_atomic(&target_vault, &bytes)?;
            Some(bytes)
        } else {
            None
        };
        if target_dir == self.config_dir {
            remove_if_exists(&pointer)?;
        } else {
            ensure_private_dir(&self.config_dir)?;
            write_atomic(&pointer, target_dir.to_string_lossy().as_bytes())?;
        }
        // Moved out of the default folder: its copy (and .bak) would still open with the current password after a later
        // change, so they are removed once the new copy reads back the same. A custom source folder may be shared by a
        // sync tool with other devices, so it is left alone.
        if self.vault_dir == self.config_dir
            && let Some(bytes) = copied
            && read_vault_file(&target_vault).is_ok_and(|b| b == bytes)
        {
            for p in [src_vault, self.backup_path()] {
                if let Err(e) = remove_if_exists(&p) {
                    eprintln!("{e}");
                }
            }
        }
        if target_exists {
            self.park_lists();
        }
        self.vault_dir = target_dir;
        self.last_stamp = self.disk_stamp();
        Ok(target_exists)
    }
}

/// Moves the vault folder to a custom folder, or back to the default with `None`.
/// If the target already has a `vault.xaxa`: err.vault.folderHasVault, or with `switch_vault` the vault is locked (the
/// user unlocks the synced vault with its password).
#[tauri::command(async)]
pub fn vault_location_set(dir: Option<String>, switch_vault: bool) -> CmdResult<VaultLocation> {
    let mut v = vault()?;
    let target_exists = v.set_location(dir, switch_vault)?;
    let location = v.location();
    if target_exists {
        // The target has a vault synced from another device: lock so the user unlocks that vault.
        v.lock();
        drop(v);
        locked()?;
    }
    Ok(location)
}

/// From the lock screen, while the chosen vault folder is missing: goes back to the default folder.
#[tauri::command]
pub async fn vault_use_default_folder() -> CmdResult<()> {
    tokio::task::spawn_blocking(|| vault()?.use_default_folder())
        .await
        .map_err(|e| crate::err!("err.vault.write", error = e))?
}

/// After a lock: the "Connect once" host trust ends with the vault session, and every window is told.
fn locked() -> CmdResult<()> {
    let app = &global()?.app;
    app.state::<crate::ssh::SshState>().forget_session_keys();
    if let Some(terms) = app.try_state::<crate::term::Terminals>() {
        terms.cancel_transfers();
    }
    crate::rdp::RdpManager::lock_desktops(app);
    if let Some(vnc) = app.try_state::<crate::vnc::VncManager>() {
        vnc.lock_desktops();
    }
    if let Some(broker) = app.try_state::<crate::agent_broker::AgentBroker>() {
        broker.on_vault_locked(app);
    }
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
    let _ = keychain::SERVICE.set(keychain::service_for(&app.config().identifier));
    start_sync_watcher(app.clone());
    Ok(())
}

/// Polls `vault.xaxa` metadata every 5 s while unlocked; if an external sync tool updated the file,
/// merges it in memory and notifies the windows to refresh profiles and snippets. With tab windows open, changes made
/// here are announced too: each window has its own copy of the lists.
fn start_sync_watcher(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(5));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        interval.tick().await; // skip immediate tick at startup
        let mut announced = Vec::new();
        loop {
            interval.tick().await;
            if !is_unlocked() {
                announced.clear();
                continue;
            }
            let copies = tokio::task::spawn_blocking(|| {
                // Listed without the vault lock: a stalled synced folder must not hold up everything else
                let dir = vault().map(|v| v.vault_dir.clone());
                dir.map(|d| Vault::conflict_copies(&d)).unwrap_or_default()
            })
            .await
            .unwrap_or_default();
            if copies != announced {
                if copies.iter().any(|c| !announced.contains(c)) {
                    let _ = app.emit_to("main", "vault-conflict", ());
                }
                announced = copies;
            }
            let synced = tokio::task::spawn_blocking(|| vault()?.poll_disk()).await;
            if matches!(&synced, Ok(Err(e)) if e == EXTERNAL_CHANGED) {
                let _ = app.emit_to("main", "vault-foreign", EXTERNAL_CHANGED);
            }
            let synced = matches!(synced, Ok(Ok(true)));
            let changed = CHANGED.swap(false, Ordering::SeqCst) && app.webview_windows().len() > 1;
            if synced || changed {
                let _ = app.emit("vault-synced", ());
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
    let before = v.fails;
    let result = op(v);
    let delay = if v.fails > before {
        fail_delay(v.fails)
    } else {
        Duration::ZERO
    };
    (result, delay)
}

/// Merges the conflict copies a sync tool left in the vault folder; returns how many.
#[tauri::command]
pub async fn vault_merge_conflicts() -> CmdResult<(usize, usize)> {
    tokio::task::spawn_blocking(|| vault()?.merge_conflicts())
        .await
        .map_err(|e| crate::err!("err.vault.read", error = e))?
}

#[tauri::command]
pub async fn vault_status() -> CmdResult<VaultStatus> {
    tokio::task::spawn_blocking(|| {
        let v = vault()?;
        if v.open.is_none() {
            v.require_folder()?;
        }
        Ok(v.status())
    })
    .await
    .map_err(|e| crate::err!("err.vault.read", error = e))?
}

#[tauri::command]
pub async fn vault_create(password: String) -> CmdResult<()> {
    let _gate = global()?.gate.lock().await;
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

/// Only after a failed `vault_unlock`; same wrong-password count and delay. True if the backup was opened, false if the
/// password opened the vault itself.
#[tauri::command]
pub async fn vault_unlock_backup(password: String) -> CmdResult<bool> {
    let password = Zeroizing::new(password);
    with_fail_delay(move |v| v.unlock_backup(&password)).await
}

#[tauri::command]
pub async fn vault_lock() -> CmdResult<()> {
    // First, without the vault lock: a stalled vault folder can hold that for minutes. From here on vault commands are
    // refused and the windows show the lock screen.
    UNLOCKED.store(false, Ordering::SeqCst);
    let told = locked();
    // An unlock that starts now waits until the key is gone
    let _gate = global()?.gate.lock().await;
    tokio::task::spawn_blocking(|| vault().map(|mut v| v.lock()))
        .await
        .map_err(|e| e.to_string())??;
    told
}

/// Ok(Some(error)): the password was changed, but this device could not remember the new key.
#[tauri::command]
pub async fn vault_change_password(current: String, next: String) -> CmdResult<Option<String>> {
    let (current, next) = (Zeroizing::new(current), Zeroizing::new(next));
    // The new key is taken under the same vault lock: a lock right after the change must not leave the old key
    // remembered (or fail a change that already succeeded).
    let key = with_fail_delay(move |v| {
        v.change_password(&current, &next)?;
        v.key()
    })
    .await?;
    // From here on the change is done: nothing below may report it as failed
    Ok(tokio::task::spawn_blocking(move || {
        replace_remembered(keychain::load, || keychain::store(&key), keychain::delete)
    })
    .await
    .unwrap_or_else(|e| Some(crate::err!("err.vault.keychain", error = e))))
}

/// The old remembered key no longer unlocks: replaced with the new one if present. If that fails it is deleted, and the
/// error is returned.
fn replace_remembered(
    load: impl FnOnce() -> CmdResult<Option<Zeroizing<[u8; 32]>>>,
    store: impl FnOnce() -> CmdResult<()>,
    delete: impl FnOnce() -> CmdResult<()>,
) -> Option<String> {
    let error = match load() {
        Ok(None) => return None,
        Ok(Some(_)) => store().err()?,
        Err(e) => e,
    };
    let _ = delete();
    Some(error)
}

#[tauri::command]
pub async fn vault_reset() -> CmdResult<()> {
    tokio::task::spawn_blocking(|| {
        reset_and_close_sessions()?;
        // The vault is already archived and all live sessions are closed: a missing OS keyring daemon
        // (e.g. headless Linux without org.freedesktop.secrets) must not abort the reset or block frontend cleanup.
        let _ = keychain::delete();
        Ok(())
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
    let res = {
        let mut v = vault()?;
        // The vault in a missing folder cannot be archived: only its history here would be lost.
        v.require_folder()?;
        v.reset()
    };
    crate::close_all_sessions(app);
    // The other windows still show the old owner's profiles, snippets and tabs
    let _ = locked();
    if res.is_ok() {
        let _ = app.emit("vault-reset", ());
    }
    res
}

/// "Remember on this device": writes the unlocked vault's key to the OS keyring or deletes it from there.
#[tauri::command]
pub async fn vault_remember(enabled: bool) -> CmdResult<()> {
    tokio::task::spawn_blocking(move || {
        if enabled {
            // Own statement: the vault lock is released before the keyring call, which can wait on an OS unlock prompt.
            let key = vault()?.key()?;
            keychain::store(&key)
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
    let _gate = global()?.gate.lock().await;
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

    pub(super) static SERVICE: std::sync::OnceLock<String> = std::sync::OnceLock::new();

    /// The installed app keeps its original entry; another identifier (e.g. `npm run dev:isolated`)
    /// gets its own, so it never overwrites the installed app's remembered key.
    pub(super) fn service_for(identifier: &str) -> String {
        if identifier == "com.xaxa.terminal" {
            "xaxa-terminal".into()
        } else {
            format!("xaxa-terminal ({identifier})")
        }
    }

    fn entry() -> CmdResult<keyring::Entry> {
        let service = SERVICE.get().map_or("xaxa-terminal", String::as_str);
        keyring::Entry::new(service, "vault-key")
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
        let path = absolute(&path)?;
        // Own statement: the vault lock is released before the write, which can stall on the chosen drive.
        let (data, kdf) = vault()?.export_data(&password, settings)?;
        write_export(path, &password, kdf, &data)
    })
    .await
    .map_err(|e| crate::err!("err.vault.write", error = e))?
}

#[tauri::command]
pub async fn scrollback_read() -> CmdResult<Option<String>> {
    tokio::task::spawn_blocking(|| vault()?.scrollback_read())
        .await
        .map_err(|e| crate::err!("err.vault.read", error = e))?
}

#[tauri::command]
pub async fn scrollback_write(text: Option<String>) -> CmdResult<()> {
    tokio::task::spawn_blocking(move || vault()?.scrollback_write(text))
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
pub async fn clipboard_get() -> CmdResult<Vec<ClipEntry>> {
    tokio::task::spawn_blocking(|| vault()?.clipboard_get())
        .await
        .map_err(|e| crate::err!("err.vault.read", error = e))?
}

#[tauri::command]
pub async fn clipboard_add(entries: Vec<ClipEntry>) -> CmdResult<Vec<ClipEntry>> {
    tokio::task::spawn_blocking(move || vault()?.clipboard_add(entries))
        .await
        .map_err(|e| crate::err!("err.vault.write", error = e))?
}

#[tauri::command]
pub async fn clipboard_edit(edit: ClipEdit) -> CmdResult<Vec<ClipEntry>> {
    tokio::task::spawn_blocking(move || vault()?.clipboard_edit(edit))
        .await
        .map_err(|e| crate::err!("err.vault.write", error = e))?
}

#[tauri::command]
pub async fn vault_import(path: String, password: String) -> CmdResult<ImportResult> {
    tokio::task::spawn_blocking(move || {
        let password = Zeroizing::new(password);
        read(|_| Ok(()))?;
        // Read and opened without the vault lock, which a slow drive would hold.
        let incoming = read_export(absolute(&path)?, &password)?;
        vault()?.import_data(incoming)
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

/// Saves the change from `base` (the list the window edited) to `snippets`; returns the resulting list.
#[tauri::command]
pub async fn snippets_set(snippets: Vec<Snippet>, base: Vec<Snippet>) -> CmdResult<Vec<Snippet>> {
    validate_snippets(&snippets)?;
    tokio::task::spawn_blocking(move || {
        update(|d| {
            let merged = merge_snippets(&d.snippets, &base, snippets);
            validate_snippets(&merged)?;
            d.snippets = merged;
            Ok(d.snippets.clone())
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

mod sync;
pub(crate) mod versions;

#[cfg(test)]
mod tests;
