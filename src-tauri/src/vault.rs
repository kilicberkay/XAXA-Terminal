//! Ana kasa: profiller, parolalar, known_hosts ve komutlar tek şifreli dosyada (`<app_config_dir>/vault.xaxa`).
//!
//! Dosya biçimi (sayılar little-endian; başlığın tamamı AEAD için AAD'dir):
//! `magic(8) | sürüm(1) | argon2 m KiB(4) | t(4) | p(4) | salt(16) | nonce(24) | XChaCha20-Poly1305(JSON)`
//! Anahtar = Argon2id(parola, salt), 32 bayt. Salt ve nonce işletim sistemi RNG'sinden (getrandom);
//! her kayıtta yeni nonce. Dışa aktarma dosyası aynı biçimi farklı magic ile kullanır.
//! Kilitliyken anahtar ve düz metin bellekte tutulmaz (sıfırlanarak bırakılır).
use std::collections::{HashMap, HashSet};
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

/// Kasa açık mı: IPC koruması (lib.rs) her çağrıda Argon2 sırasında tutulan kasa kilidini beklemesin diye ayrı tutulur.
static UNLOCKED: AtomicBool = AtomicBool::new(false);

pub fn is_unlocked() -> bool {
    UNLOCKED.load(Ordering::SeqCst)
}

const VAULT_MAGIC: &[u8; 8] = b"XAXAVLT\0";
const EXPORT_MAGIC: &[u8; 8] = b"XAXAEXP\0";
const FORMAT_VERSION: u8 = 1;
const PAYLOAD_VERSION: u32 = 1;
const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 24;
const TAG_LEN: usize = 16;
const HEADER_LEN: usize = 8 + 1 + 12 + SALT_LEN + NONCE_LEN;
const MIN_PASSWORD_CHARS: usize = 10;
const MAX_IMPORT_BYTES: u64 = 64 << 20;
const MAX_KNOWN_HOSTS_BYTES: usize = 4 << 20;
const MAX_SNIPPETS: usize = 500;

/// Argon2id parametreleri (m: KiB).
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
    /// Dosyadan okunan değerler için üst sınır (bellek/zaman tüketme saldırısına karşı):
    /// m ≤ 1 GiB, t ≤ 32, p ≤ 16 ve toplam m * t ≤ 2 GiB·tur.
    fn sane(self) -> bool {
        (8..=1 << 20).contains(&self.m)
            && (1..=32).contains(&self.t)
            && (1..=16).contains(&self.p)
            && u64::from(self.m) * u64::from(self.t) <= (2 << 20)
    }

    /// Güvenilmeyen dışa aktarma (import) dosyaları için daha sıkı bellek sınırı: m ≤ 256 MiB, m * t ≤ 512 MiB·tur.
    fn sane_import(self) -> bool {
        (8..=256 << 10).contains(&self.m)
            && (1..=32).contains(&self.t)
            && (1..=16).contains(&self.p)
            && u64::from(self.m) * u64::from(self.t) <= (512 << 10)
    }
}

/// Kayıtlı parola/passphrase; bellekten bırakılırken sıfırlanır.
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

/// Şifreli JSON içeriği.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Payload {
    version: u32,
    pub profiles: Vec<ProfileInput>,
    /// profil kimliği → parola/passphrase
    pub secrets: HashMap<String, Secret>,
    /// profil kimliği → Base32 TOTP (2FA) sırrı
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub totp: HashMap<String, Secret>,
    /// OpenSSH known_hosts biçimi
    pub known_hosts: String,
    pub snippets: Vec<Snippet>,
}

impl Payload {
    pub(crate) fn empty() -> Self {
        Payload {
            version: PAYLOAD_VERSION,
            profiles: Vec::new(),
            secrets: HashMap::new(),
            totp: HashMap::new(),
            known_hosts: String::new(),
            snippets: Vec::new(),
        }
    }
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
}

// ---------- kriptografi ----------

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

/// Düz metni yeniden ayırmadan (bellekte kopya bırakmadan) serileştirmek için boyut ölçer.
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

/// Türetilmiş anahtar ve onu üreten parametreler (kayıtta başlığa yazılır).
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

    fn seal(&self, magic: &[u8; 8], payload: &Payload) -> CmdResult<Vec<u8>> {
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

/// Başlık bozulması UNKNOWN_FORMAT, yanlış parola `bad` hatasıyla döner.
fn unseal(
    magic: &[u8; 8],
    bytes: &[u8],
    password: &str,
    bad: &str,
) -> CmdResult<(Sealer, Payload)> {
    unseal_with(magic, bytes, |salt, kdf| derive(password, salt, kdf), bad)
}

/// Anahtar parola yerine hazır verilebilir (OS anahtarlığında hatırlanan kasa anahtarı).
fn unseal_checked(
    magic: &[u8; 8],
    bytes: &[u8],
    key_for: impl FnOnce(&[u8], Kdf) -> CmdResult<Zeroizing<[u8; 32]>>,
    bad: &str,
) -> Result<(Sealer, Payload), (String, bool)> {
    if bytes.len() < 9 || &bytes[..8] != magic {
        return Err((UNKNOWN_FORMAT.into(), true));
    }
    if bytes[8] != FORMAT_VERSION {
        // Daha yeni/farklı sürüm dosyası bozuk değildir; eski .bak yedeğine sessizce dönülmez.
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
    let payload: Payload =
        serde_json::from_slice(&buf).map_err(|_| ("err.vault.payload".to_string(), true))?;
    if payload.version != PAYLOAD_VERSION {
        return Err((UNKNOWN_FORMAT.into(), false));
    }
    Ok((Sealer { key, kdf, salt }, payload))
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

// ---------- dosya işlemleri ----------

fn ensure_private_dir(dir: &Path) -> CmdResult<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder
        .create(dir)
        .map_err(|e| crate::err!("err.vault.mkdir", error = e))?;
    // Mevcut klasör geniş izinlerle oluşmuşsa 0700'e sıkılaştırılır.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

/// Atomik yazım: aynı klasörde 0600 geçici dosya, fsync, ardından rename.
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
        eprintln!("klasör eşitlenemedi ({}): {e}", dir.display());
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
    let p = Path::new(path);
    if !p.is_absolute() {
        return Err("err.fs.absoluteFile".into());
    }
    Ok(p)
}

// ---------- doğrulama ve birleştirme ----------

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

/// Dışa aktarılmış veya senkronize içeriği birleştirir; var olan kimlikler (profil ve komut) atlanır.
/// `sanitize_untrusted` true ise (dışa aktarılmış dosyadan içe aktarma) güvenlik için otomatik çalışan alanlar temizlenir.
/// Eklenen profil sayısını döner.
fn merge(d: &mut Payload, incoming: &Payload, sanitize_untrusted: bool) -> usize {
    let mut seen: HashSet<String> = d.profiles.iter().map(|p| p.id.clone()).collect();
    let start = d.profiles.len();
    for p in &incoming.profiles {
        if seen.contains(&p.id) {
            continue;
        }
        let mut p = p.clone();
        if sanitize_untrusted {
            // İçe aktarılan profillerde otomatik çalışan komut, tüneller ve agent yönlendirme güvenlik için temizlenir.
            p.startup_command = None;
            p.tunnels.clear();
            p.forward_agent = false;
        }
        if profiles::validate(&mut p).is_err() || !seen.insert(p.id.clone()) {
            continue;
        }
        if let Some(s) = incoming.secrets.get(&p.id) {
            d.secrets.insert(p.id.clone(), s.clone());
        }
        if let Some(t) = incoming.totp.get(&p.id) {
            d.totp.insert(p.id.clone(), t.clone());
        }
        d.profiles.push(p);
    }
    // Çözülemeyen veya kurala uymayan atlama sunucusu bağlantısı kaldırılır.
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
    // Mevcut known_hosts'ta zaten kayıtlı olan sunucu adları toplanır (küçük harf + hash'li satırlar):
    // içe aktarma var olan bir sunucu için ikinci/farklı bir anahtar ekleyip MITM uyarısını bastıramasın.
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
                existing_plain.insert(h.to_ascii_lowercase());
            }
        }
    }
    let has_existing_hosts = !existing_plain.is_empty() || !existing_hashed.is_empty();
    for line in incoming.known_hosts.lines().map(str::trim) {
        // Sınırı aşan satırlar alınmaz; aksi halde sonraki known_hosts_update çağrıları hep başarısız olur.
        if d.known_hosts.len() + line.len() + 2 > MAX_KNOWN_HOSTS_BYTES {
            break;
        }
        if line.is_empty() || lines.contains(line) {
            continue;
        }
        let mut f = line.split_whitespace();
        let first = f.next().unwrap_or("");
        if !first.starts_with('#') {
            let host_field = if first.starts_with('@') {
                f.next().unwrap_or("")
            } else {
                first
            };
            if host_field.is_empty() {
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
                    let hl = h.to_ascii_lowercase();
                    let user_known = if let Some(rest) = hl.strip_prefix('[')
                        && let Some((host, port_str)) = rest.split_once("]:")
                        && let Ok(port) = port_str.parse::<u16>()
                    {
                        russh::keys::known_hosts::known_host_keys(host, port)
                            .map(|v| !v.is_empty())
                            .unwrap_or(false)
                    } else if !hl.contains('*') && !hl.contains('?') {
                        russh::keys::known_hosts::known_host_keys(&hl, 22)
                            .map(|v| !v.is_empty())
                            .unwrap_or(false)
                    } else {
                        false
                    };
                    existing_plain.contains(&hl)
                        || user_known
                        || existing_hashed
                            .iter()
                            .any(|eh| crate::ssh::matches_hashed_host(eh, &hl))
                        || ((h.contains('*') || h.contains('?')) && has_existing_hosts)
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

// ---------- kasa durumu ----------

struct Unlocked {
    sealer: Sealer,
    data: Payload,
}

pub struct Vault {
    config_dir: PathBuf,
    /// Kasa dosyasının bulunduğu klasör (varsayılan `config_dir`; BYO senkronizasyon için özel klasör olabilir).
    vault_dir: PathBuf,
    data_dir: PathBuf,
    /// Yeni anahtarlar için parametreler (açarken dosya başlığındakiler kullanılır)
    kdf: Kdf,
    open: Option<Unlocked>,
    /// Elle veya otomatik kilitten sonra bu oturumda ana parola gerekir.
    locked_in_session: bool,
    fails: u32,
    /// Son okunan/yazılan `vault.xaxa` (mtime, boyut) damgası (Syncthing/Nextcloud dış değişiklik birleştirmesi için);
    /// boyut, mtime çözünürlüğü içinde kalan dış değişikliği yakalar.
    last_stamp: Option<(std::time::SystemTime, u64)>,
}

const VAULT_DIR_POINTER: &str = "vault-dir.txt";

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VaultLocation {
    pub dir: String,
    pub is_custom: bool,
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
    fn legacy_profiles(&self) -> PathBuf {
        self.config_dir.join("profiles.json")
    }
    fn legacy_known_hosts(&self) -> PathBuf {
        self.data_dir.join("known_hosts")
    }

    fn status(&self) -> VaultStatus {
        VaultStatus {
            // Okunamıyorsa "var" say: ilk kurulum ekranı mevcut kasanın üzerine yazmaya yönlendirmesin.
            exists: self.path().try_exists().unwrap_or(true),
            unlocked: self.open.is_some(),
            legacy_profiles: self.legacy_profiles().try_exists().unwrap_or(false),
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

    /// Önceki dosyayı `.bak` olarak korur, ardından yenisini atomik olarak yazar.
    fn write(&self, sealer: &Sealer, data: &Payload) -> CmdResult<()> {
        let bytes = sealer.seal(VAULT_MAGIC, data)?;
        // Okuma sınırını (read_vault_file) aşan kasa yazılmaz: yazılsa sonraki açılış kilitli kalır.
        if bytes.len() as u64 > MAX_IMPORT_BYTES {
            return Err("err.fs.tooBig".into());
        }
        ensure_private_dir(&self.config_dir)?;
        let path = self.path();
        match read_vault_file(&path) {
            // Yalnız bu anahtarla açılan önceki dosya yedeklenir: bozuk ana dosya sağlam `.bak`ı ezmesin.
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
            // Yok ya da sınırı aşan (bu anahtarla açılamayacak) dosya yedeklenmez.
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::FileTooLarge
                ) => {}
            Err(e) => return Err(crate::err!("err.vault.read", error = e)),
        }
        write_atomic(&path, &bytes)
    }

    /// Kopya üzerinde değiştirir; diske yazılamazsa bellekteki durum değişmez.
    /// Dış senkronizasyon aracı (Syncthing/Nextcloud vb.) dosyayı güncellediyse yazmadan önce birleştirir.
    fn update<T>(&mut self, f: impl FnOnce(&mut Payload) -> CmdResult<T>) -> CmdResult<T> {
        let u = self.open.as_ref().ok_or(LOCKED)?;
        let mut next = u.data.clone();
        if let Some(cur_stamp) = self.disk_stamp()
            && self.last_stamp.is_some_and(|prev| cur_stamp != prev)
        {
            // Senkron araçları mtime'ı kaynaktaki gibi korur (geriye gidebilir): yalnız farklılığa bakılır.
            // Dış dosya bu anahtarla açılmıyorsa (parola başka cihazda değişti, dosya bozuk) üzerine yazılmaz.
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
        let out = f(&mut next)?;
        self.write(&u.sealer, &next)?;
        self.last_stamp = self.disk_stamp();
        if let Some(u) = self.open.as_mut() {
            u.data = next;
        }
        Ok(out)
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
        let mut ids = HashSet::new();
        for mut p in profiles::load_legacy(&self.legacy_profiles())? {
            p.jump_profile_id = None;
            if profiles::validate(&mut p).is_ok() && ids.insert(p.id.clone()) {
                data.profiles.push(p);
            }
        }
        match fs::read_to_string(self.legacy_known_hosts()) {
            Ok(s) => data.known_hosts = s,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(crate::err!("err.vault.legacyKnownHosts", error = e)),
        }
        let sealer = Sealer::new(password, self.kdf)?;
        self.write(&sealer, &data)?;
        self.set_open(Some(Unlocked { sealer, data }));
        self.fails = 0;
        self.last_stamp = self.disk_stamp();
        // Kasa yazıldı; eski şifresiz dosyalar artık gereksiz.
        for p in [self.legacy_profiles(), self.legacy_known_hosts()] {
            if let Err(e) = remove_if_exists(&p) {
                eprintln!("{e}");
            }
        }
        Ok(())
    }

    /// Her zaman dosyadan doğrular (açıkken de); yanlış parolada `fails` artar.
    /// Ana dosya bozuksa (biçim/JSON hatası) `.bak` yedeğiyle açmayı otomatik dener.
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

    /// Hatırlanan anahtarla açar; anahtar bu kasaya ait değilse (parola değişmiş, kasa sıfırlanmış) REMEMBER_STALE.
    /// Ana dosya bozuksa `.bak` yedeğiyle açmayı dener; bozuk dosyada hatırlanan anahtar silinmez.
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
        Ok(())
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
        let u = self.open.as_ref().ok_or(LOCKED)?;
        let sealer = Sealer::new(next, self.kdf)?;
        let bytes = sealer.seal(VAULT_MAGIC, &u.data)?;
        ensure_private_dir(&self.config_dir)?;
        write_atomic(&self.path(), &bytes)?;
        if let Some(u) = self.open.as_mut() {
            u.sealer = sealer;
        }
        self.fails = 0;
        // Eski parolayla açılan yedek bırakma: parola sızdığı için değiştirilmiş olabilir.
        if let Err(e) = write_atomic(&self.backup_path(), &bytes) {
            let _ = remove_if_exists(&self.backup_path());
            eprintln!("Yedek kasa güncellenemedi: {e}");
        }
        Ok(())
    }

    fn reset(&mut self) -> CmdResult<()> {
        self.set_open(None);
        self.fails = 0;
        // Bozuk/yanlışlıkla sıfırlanan kasanın kurtarılabilmesi için silmek yerine zaman damgalı yedek olarak taşınır.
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
        for p in [self.legacy_profiles(), self.legacy_known_hosts()] {
            remove_if_exists(&p)?;
        }
        Ok(())
    }

    fn export(&self, path: &str, password: &str) -> CmdResult<()> {
        let path = absolute(path)?;
        let data = self.data()?;
        check_password(password)?;
        let bytes = Sealer::new(password, self.kdf)?.seal(EXPORT_MAGIC, data)?;
        write_atomic(path, &bytes)
    }

    fn import(&mut self, path: &str, password: &str) -> CmdResult<usize> {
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
        let (_, incoming) = unseal(EXPORT_MAGIC, &bytes, password, WRONG_FILE_PASSWORD)?;
        self.update(|d| Ok(merge(d, &incoming, true)))
    }
}

// ---------- süreç geneli durum (Tauri komutları ve diğer modüller) ----------

/// Kasa ve yedeğini sınırlı okur: bozuk ya da kasıtlı büyütülmüş dosya belleği tüketmesin (SEC-02).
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
    /// Açma denemelerini sıraya koyar: gecikme paralel denemelerle atlatılamasın.
    gate: tokio::sync::Mutex<()>,
    app: AppHandle,
}

static GLOBAL: OnceLock<Global> = OnceLock::new();

/// Kasanın bulunduğu klasörü döndürür (BYO senkronizasyon: Syncthing / Nextcloud / iCloud / Git).
/// Eşzamanlı komut ana iş parçacığında çalışır; kasa kilidi açma/parola değiştirme (Argon2) sırasında
/// tutulduğundan arayüz donmasın diye ayrı iş parçacığında beklenir.
#[tauri::command]
pub async fn vault_location_get() -> CmdResult<VaultLocation> {
    tokio::task::spawn_blocking(|| Ok(vault()?.location()))
        .await
        .map_err(|e| crate::err!("err.vault.read", error = e))?
}

/// Kasa klasörünü özel bir klasöre taşır veya `None` ile varsayılana döndürür.
/// Hedefte zaten bir `vault.xaxa` varsa kasa kilitlenir (kullanıcı senkronize kasayı parolasıyla açar).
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
    if target_dir == v.vault_dir {
        return Ok(v.location());
    }
    let target_vault = target_dir.join("vault.xaxa");
    let src_vault = v.path();
    let pointer = v.config_dir.join(VAULT_DIR_POINTER);
    // Önce kasa kopyalanır, sonra işaretçi yazılır: kopyalama başarısızsa işaretçi kasasız klasörü göstermesin.
    // Varsayılan klasördeki kopya bizim taşımamızdan kalan bayat kopyadır; açılmasın diye kenara alınır (silinmez).
    if target_dir == v.config_dir && target_vault.exists() && src_vault.exists() {
        let mut stale = target_vault.as_os_str().to_os_string();
        stale.push(format!(".stale-{}", uuid::Uuid::new_v4().simple()));
        fs::rename(&target_vault, &stale).map_err(|e| crate::err!("err.vault.write", error = e))?;
    }
    let target_exists = target_vault.exists();
    if !target_exists && src_vault.exists() {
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
        // Hedefte başka cihazdan gelen senkronize kasa var: kilitle ki kullanıcı o kasayı açsın.
        v.lock();
        drop(v);
        global()?
            .app
            .emit("vault-locked", ())
            .map_err(|e| e.to_string())?;
    }
    Ok(location)
}

/// Uygulama kapanırken bellekteki kasa anahtarını ve verilerini temizler.
pub fn lock_all() {
    if let Some(g) = GLOBAL.get() {
        lock_ignoring_poison(&g.vault).lock();
    }
}

/// `setup` içinden bir kez çağrılır.
pub fn init(app: &AppHandle) -> CmdResult<()> {
    let config_dir = app
        .path()
        .app_config_dir()
        .map_err(|e| crate::err!("err.vault.configDir", error = e))?;
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| crate::err!("err.vault.dataDir", error = e))?;
    let global = Global {
        vault: Mutex::new(Vault::new(config_dir, data_dir, KDF_DEFAULT)),
        gate: tokio::sync::Mutex::new(()),
        app: app.clone(),
    };
    GLOBAL
        .set(global)
        .map_err(|_| "err.vault.alreadyInit".to_string())
}

fn global() -> CmdResult<&'static Global> {
    GLOBAL.get().ok_or_else(|| "err.vault.notInit".into())
}

fn lock_ignoring_poison<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    // Değişiklikler kopya üzerinde yapılıp tek atamayla uygulandığı için zehirlenmiş durum tutarlıdır.
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn vault() -> CmdResult<MutexGuard<'static, Vault>> {
    Ok(lock_ignoring_poison(&global()?.vault))
}

/// Kilitliyken Err("err.vault.locked").
pub fn read<T>(f: impl FnOnce(&Payload) -> CmdResult<T>) -> CmdResult<T> {
    f(vault()?.data()?)
}

/// Değiştirir ve diske kaydeder (aynı kilit altında). Kilitliyken Err("err.vault.locked").
pub fn update<T>(f: impl FnOnce(&mut Payload) -> CmdResult<T>) -> CmdResult<T> {
    vault()?.update(f)
}

/// Kasadaki known_hosts içeriği (OpenSSH biçimi; yoksa boş). Kilitliyken Err("err.vault.locked").
pub fn known_hosts_get() -> CmdResult<String> {
    read(|d| Ok(d.known_hosts.clone()))
}

/// known_hosts'u kasa kilidi altında oku-değiştir-yaz: `f` yeni içeriği (Some) ya da değişiklik yok (None) döndürür.
/// Aynı kilit known_hosts_remove'u da korur; eşzamanlı ekleme/kaldırma birbirini ezmez. Kilitliyken Err("err.vault.locked").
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

/// Yanlış parolada gecikme kilit bırakıldıktan sonra Tokio zamanlayıcısıyla uygulanır (worker bloklamaz).
async fn with_fail_delay(
    op: impl FnOnce(&mut Vault) -> CmdResult<()> + Send + 'static,
) -> CmdResult<()> {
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

/// İşlemi çalıştırır ve yanlış parolada uygulanacak gecikmeyi döner.
fn attempt(
    v: &mut Vault,
    op: impl FnOnce(&mut Vault) -> CmdResult<()>,
) -> (CmdResult<()>, Duration) {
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
        global()?
            .app
            .emit("vault-locked", ())
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn vault_change_password(current: String, next: String) -> CmdResult<()> {
    let (current, next) = (Zeroizing::new(current), Zeroizing::new(next));
    with_fail_delay(move |v| v.change_password(&current, &next)).await?;
    // Hatırlanan eski anahtar artık açmaz: varsa yenisiyle değiştirilir
    tokio::task::spawn_blocking(|| {
        if keychain::load().is_ok_and(|k| k.is_some()) {
            keychain::store(&*vault()?.key()?)?;
        }
        Ok(())
    })
    .await
    .map_err(|e| crate::err!("err.vault.keychain", error = e))?
}

#[tauri::command]
pub async fn vault_reset() -> CmdResult<()> {
    tokio::task::spawn_blocking(|| {
        vault()?.reset()?;
        keychain::delete()
    })
    .await
    .map_err(|e| crate::err!("err.vault.write", error = e))?
}

/// "Bu cihazda hatırla": açık kasanın anahtarı OS anahtarlığına yazılır ya da oradan silinir.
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

/// Hatırlanan anahtarla açar. Anahtar yoksa err.vault.rememberMissing; geçersizse silinir ve err.vault.rememberStale.
#[tauri::command]
pub async fn vault_unlock_remembered() -> CmdResult<()> {
    tokio::task::spawn_blocking(|| {
        vault()?.require_startup_unlock()?;
        let key = keychain::load()?.ok_or("err.vault.rememberMissing")?;
        // Anahtarlık beklenirken kasa kilitlenmiş olabilir. Son kontrol kasa kilidi altında yapılır.
        let res = vault()?.unlock_remembered(&key);
        if res.as_ref().is_err_and(|e| e == REMEMBER_STALE) {
            keychain::delete()?;
        }
        res
    })
    .await
    .map_err(|e| crate::err!("err.vault.keychain", error = e))?
}

/// OS anahtarlığı (macOS Keychain, Windows Credential Manager, Linux Secret Service). Değer: anahtarın hex hâli.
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

/// Bozuk değer None: çağıran "hatırlanan anahtar yok" gibi davranır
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
pub async fn vault_export(path: String, password: String) -> CmdResult<()> {
    tokio::task::spawn_blocking(move || {
        let password = Zeroizing::new(password);
        vault()?.export(&path, &password)
    })
    .await
    .map_err(|e| crate::err!("err.vault.write", error = e))?
}

#[tauri::command]
pub async fn vault_import(path: String, password: String) -> CmdResult<usize> {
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

    const PW: &str = "dogru-parola-123";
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
            keepalive_secs: None,
            protocol: crate::profiles::Protocol::Ssh,
            cert_path: None,
            proxy: None,
            compression: false,
        }
    }

    fn snippet(id: &str, command: &str) -> Snippet {
        Snippet {
            id: id.into(),
            name: "Ad".into(),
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

        v.change_password(PW, "yeni-parola-123").unwrap();
        v.lock();
        assert_eq!(v.unlock_with_key(&key).unwrap_err(), REMEMBER_STALE);
        assert!(!v.status().unlocked);
        assert_eq!(
            v.fails, 0,
            "hatırlanan anahtar denemesi parola deneme sayacını artırmaz"
        );
        v.unlock("yeni-parola-123").unwrap();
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
                legacy_profiles: false
            }
        );
        assert!(v.create("kisa").is_err());
        v.create(PW).unwrap();
        assert_eq!(v.create(PW).unwrap_err(), "err.vault.exists");
        assert_eq!(
            v.status(),
            VaultStatus {
                exists: true,
                unlocked: true,
                legacy_profiles: false
            }
        );
        assert!(!v.backup_path().exists());

        let p = profile("A");
        v.update(|d| {
            d.secrets.insert(p.id.clone(), Secret("gizli".into()));
            d.profiles.push(p.clone());
            Ok(())
        })
        .unwrap();
        // İkinci kayıt: önceki dosya .bak olarak korunur ve hâlâ açılabilir.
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
        assert_eq!(fs::read_dir(&v.config_dir).unwrap().count(), 2); // geçici dosya kalmadı

        v.lock();
        v.lock(); // idempotent
        assert!(!v.status().unlocked);

        let mut fresh = vault_in(&t);
        assert_eq!(fresh.unlock("yanlis-parola-1").unwrap_err(), WRONG_PASSWORD);
        assert_eq!(fresh.unlock("yanlis-parola-2").unwrap_err(), WRONG_PASSWORD);
        assert_eq!(fresh.fails, 2);
        fresh.unlock(PW).unwrap();
        assert_eq!(fresh.fails, 0);
        let d = fresh.data().unwrap();
        assert_eq!(d.profiles[0].id, p.id);
        assert_eq!(d.secrets[&p.id].0, "gizli");
    }

    #[test]
    fn locked_commands_fail() {
        let t = temp();
        let mut v = vault_in(&t);
        assert_eq!(v.data().err().unwrap(), LOCKED);
        assert_eq!(v.update(|_| Ok(())).unwrap_err(), LOCKED);
        assert_eq!(v.change_password(PW, PW).unwrap_err(), LOCKED);
        let out = t.0.join("x.xaxa").display().to_string();
        assert_eq!(v.export(&out, PW).unwrap_err(), LOCKED);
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
                "bayt {offset}: {err}"
            );
            assert_eq!(fs::read(v.path()).unwrap(), bad);
        }
        // Aşırı bellek parametresi KDF çalıştırılmadan UNKNOWN_FORMAT ile reddedilir.
        let mut bad = good.clone();
        bad[m_offset..m_offset + 4].copy_from_slice(&(2u32 << 20).to_le_bytes());
        fs::write(v.path(), &bad).unwrap();
        assert_eq!(vault_in(&t).unlock(PW).unwrap_err(), UNKNOWN_FORMAT);
        // Kesilmiş dosya
        fs::write(v.path(), &good[..HEADER_LEN]).unwrap();
        assert_eq!(vault_in(&t).unlock(PW).unwrap_err(), UNKNOWN_FORMAT);
        // Başka magic
        fs::write(v.path(), b"not a vault file at all").unwrap();
        assert_eq!(vault_in(&t).unlock(PW).unwrap_err(), UNKNOWN_FORMAT);
    }

    #[test]
    fn change_password() {
        let t = temp();
        let mut v = vault_in(&t);
        v.create(PW).unwrap();
        assert_eq!(
            v.change_password("yanlis-parola", "yeni-parola-123")
                .unwrap_err(),
            WRONG_PASSWORD
        );
        assert!(v.change_password(PW, "kisa").is_err());
        v.change_password(PW, "yeni-parola-123").unwrap();
        assert_eq!(vault_in(&t).unlock(PW).unwrap_err(), WRONG_PASSWORD);
        vault_in(&t).unlock("yeni-parola-123").unwrap();
        // Değiştirdikten sonraki kayıtlar yeni anahtarla yapılır.
        v.update(|d| {
            d.known_hosts = "h k\n".into();
            Ok(())
        })
        .unwrap();
        let mut fresh = vault_in(&t);
        fresh.unlock("yeni-parola-123").unwrap();
        assert_eq!(fresh.data().unwrap().known_hosts, "h k\n");
    }

    #[test]
    fn merge_carries_totp_only_for_added_profiles() {
        let existing = profile("Var");
        let added = profile("Yeni");
        let mut d = Payload::empty();
        d.profiles.push(existing.clone());
        d.totp.insert(existing.id.clone(), Secret("YEREL".into()));
        let mut incoming = Payload::empty();
        incoming.profiles.extend([existing.clone(), added.clone()]);
        incoming
            .totp
            .insert(existing.id.clone(), Secret("DISARI".into()));
        incoming
            .totp
            .insert(added.id.clone(), Secret("YENI".into()));
        incoming.totp.insert("sahipsiz".into(), Secret("X".into()));
        assert_eq!(merge(&mut d, &incoming, true), 1);
        // Var olan profilin yerel sırrı dışarıdan gelenle ezilmez; profilsiz sır alınmaz
        assert_eq!(d.totp[&existing.id].0, "YEREL");
        assert_eq!(d.totp[&added.id].0, "YENI");
        assert!(!d.totp.contains_key("sahipsiz"));
    }

    #[test]
    fn export_import_merge() {
        let t = temp();
        let mut a = Vault::new(t.0.join("a"), t.0.join("a"), TINY);
        let mut b = Vault::new(t.0.join("b"), t.0.join("b"), TINY);
        a.create(PW).unwrap();
        b.create(PW).unwrap();

        let shared = profile("Ortak");
        let mut jumper = profile("Atlayan");
        jumper.jump_profile_id = Some(uuid::Uuid::new_v4().to_string()); // çözülemeyen atlama
        let mut via_shared = profile("Ortak üzerinden");
        via_shared.jump_profile_id = Some(shared.id.clone());
        a.update(|d| {
            d.profiles
                .extend([shared.clone(), jumper.clone(), via_shared.clone()]);
            d.secrets
                .insert(shared.id.clone(), Secret("a-gizli".into()));
            d.secrets
                .insert(jumper.id.clone(), Secret("j-gizli".into()));
            d.known_hosts = "h1 k1\nh2 k2\n".into();
            d.snippets = vec![snippet("s1", "a"), snippet("s2", "b")];
            Ok(())
        })
        .unwrap();
        let mut renamed = shared.clone();
        renamed.name = "B'deki ad".into();
        b.update(|d| {
            d.profiles.push(renamed.clone());
            d.known_hosts = "h2 k2".into();
            d.snippets = vec![snippet("s1", "b-komutu")];
            Ok(())
        })
        .unwrap();

        let file = t.0.join("disa.xaxa");
        let file_str = file.display().to_string();
        assert_eq!(
            a.export("disa.xaxa", PW).unwrap_err(),
            "err.fs.absoluteFile"
        );
        assert!(a.export(&file_str, "kisa").is_err());
        a.export(&file_str, PW).unwrap();

        assert_eq!(
            b.import(&file_str, "yanlis-parola").unwrap_err(),
            WRONG_FILE_PASSWORD
        );
        assert_eq!(b.import(&file_str, PW).unwrap(), 2);
        let d = b.data().unwrap();
        assert_eq!(d.profiles.len(), 3);
        let find = |id: &str| d.profiles.iter().find(|p| p.id == id).unwrap();
        assert_eq!(find(&shared.id).name, "B'deki ad");
        assert!(!d.secrets.contains_key(&shared.id)); // var olan profilin parolası alınmaz
        assert_eq!(d.secrets[&jumper.id].0, "j-gizli");
        assert_eq!(find(&jumper.id).jump_profile_id, None);
        assert_eq!(
            find(&via_shared.id).jump_profile_id.as_deref(),
            Some(shared.id.as_str())
        );
        assert_eq!(d.known_hosts, "h2 k2\nh1 k1\n");
        assert_eq!(
            d.snippets,
            vec![snippet("s1", "b-komutu"), snippet("s2", "b")]
        );

        // Tekrar içeri alma hiçbir şey eklemez; kasa dosyası dışa aktarma olarak kabul edilmez.
        assert_eq!(b.import(&file_str, PW).unwrap(), 0);
        assert_eq!(b.data().unwrap().known_hosts, "h2 k2\nh1 k1\n");
        assert_eq!(
            b.import(&a.path().display().to_string(), PW).unwrap_err(),
            UNKNOWN_FORMAT
        );
    }

    #[test]
    fn legacy_migration_and_reset() {
        let t = temp();
        let mut v = vault_in(&t);
        fs::create_dir_all(&v.config_dir).unwrap();
        fs::create_dir_all(&v.data_dir).unwrap();
        let id = uuid::Uuid::new_v4();
        let legacy = format!(
            r#"[{{"id":"{id}","name":"Eski","group":null,"host":"h","port":22,"username":"u","auth":"password","keyPath":null}}]"#
        );
        fs::write(v.legacy_profiles(), legacy).unwrap();
        fs::write(v.legacy_known_hosts(), "eski k\n").unwrap();
        assert!(v.status().legacy_profiles);

        v.create(PW).unwrap();
        let d = v.data().unwrap();
        assert_eq!(d.profiles.len(), 1);
        assert_eq!(d.profiles[0].id, id.to_string());
        assert_eq!(d.known_hosts, "eski k\n");
        assert!(!v.legacy_profiles().exists());
        assert!(!v.legacy_known_hosts().exists());
        assert!(!v.status().legacy_profiles);

        v.update(|_| Ok(())).unwrap(); // .bak oluşsun
        assert!(v.backup_path().exists());
        v.reset().unwrap();
        assert!(!v.path().exists() && !v.backup_path().exists());
        assert_eq!(
            v.status(),
            VaultStatus {
                exists: false,
                unlocked: false,
                legacy_profiles: false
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
                "durum {i} reddedilmeliydi"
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
            serde_json::json!({"id": "i", "name": "Ad", "command": "ls", "execute": false})
        );
        let st = serde_json::to_value(VaultStatus {
            exists: true,
            unlocked: false,
            legacy_profiles: true,
        })
        .unwrap();
        assert_eq!(
            st,
            serde_json::json!({"exists": true, "unlocked": false, "legacyProfiles": true})
        );
    }

    const NEW_PW: &str = "yeni-parola-123";
    const NONCE_AT: usize = 21 + SALT_LEN;

    fn u32_at(b: &[u8], i: usize) -> u32 {
        u32::from_le_bytes(b[i..i + 4].try_into().unwrap())
    }

    fn unseal_err(bytes: &[u8], password: &str) -> Option<String> {
        unseal(VAULT_MAGIC, bytes, password, WRONG_PASSWORD).err()
    }

    /// Geçerli başlık ve doğru anahtarla rastgele düz metin şifreler (bozuk JSON denemeleri için).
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
            "düz metin dosyada görünmemeli"
        );

        // Her kayıtta salt aynı kalır, nonce yenilenir.
        v.update(|_| Ok(())).unwrap();
        let b = fs::read(v.path()).unwrap();
        assert_eq!(a[21..NONCE_AT], b[21..NONCE_AT]);
        assert_ne!(a[NONCE_AT..HEADER_LEN], b[NONCE_AT..HEADER_LEN]);
        // Parola değişince salt da yenilenir.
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
        // Sınırlar içinde ama Argon2'nin reddettiği (m < 8p) değerler panik değil hata verir.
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
        // Başlık (AAD: magic, sürüm, KDF, salt), nonce, şifreli metin ve etiketin her baytı.
        for i in 0..good.len() {
            for bit in [0x01u8, 0x80] {
                let mut bad = good.clone();
                bad[i] ^= bit;
                let err = unseal_err(&bad, PW);
                if i <= 8 {
                    assert_eq!(
                        err.as_deref(),
                        Some(UNKNOWN_FORMAT),
                        "bayt {i} bit {bit:#x}"
                    );
                } else if i < 21 {
                    assert!(
                        matches!(err.as_deref(), Some(UNKNOWN_FORMAT) | Some(WRONG_PASSWORD)),
                        "bayt {i} bit {bit:#x}: {err:?}"
                    );
                } else {
                    assert_eq!(
                        err.as_deref(),
                        Some(WRONG_PASSWORD),
                        "bayt {i} bit {bit:#x}"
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
                "uzunluk {n}"
            );
        }
        let mut longer = good.clone();
        longer.push(0);
        assert_eq!(unseal_err(&longer, PW).as_deref(), Some(WRONG_PASSWORD));
        // Dışa aktarma magic'i kasa olarak, kasa magic'i dışa aktarma olarak tanınmaz.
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
            unseal_err(&seal_bytes(&s, b"{bozuk"), PW).as_deref(),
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
        // Açıkken de dosyadan doğrulanır: yanlış parolada kasa açık kalır, sayaç artar.
        assert_eq!(v.unlock("yanlis-parola-1").unwrap_err(), WRONG_PASSWORD);
        assert!(v.status().unlocked);
        assert_eq!(v.fails, 1);
        v.unlock(PW).unwrap();
        assert_eq!(v.fails, 0);

        // Boş dosya, gelecek sürüm, dışa aktarma dosyası: biçim hatası, sayaç artmaz.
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
        // Okunamayan kasa yolu (klasör) "var" sayılır ama açılamaz.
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
        let (r, d) = attempt(&mut v, |v| v.unlock("yanlis-parola-1"));
        assert_eq!((r.unwrap_err().as_str(), d), (WRONG_PASSWORD, ms(250)));
        let (_, d) = attempt(&mut v, |v| v.unlock("yanlis-parola-2"));
        assert_eq!(d, ms(500));
        let (r, d) = attempt(&mut v, |v| v.unlock(PW));
        assert_eq!((r, d, v.fails), (Ok(()), Duration::ZERO, 0));

        // Parola değiştirmede yanlış mevcut parola aynı sayacı artırır.
        let (r, d) = attempt(&mut v, |v| v.change_password("yanlis-parola-1", NEW_PW));
        assert_eq!((r.unwrap_err().as_str(), d), (WRONG_PASSWORD, ms(250)));
        // Kısa yeni parola ve biçim hataları gecikmesizdir.
        let (r, d) = attempt(&mut v, |v| v.change_password(PW, "kisa"));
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
        // İkinci örnek hatırlanan anahtarla açılır (senkronize başka cihaz gibi)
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
            "anahtarla açılışta da dış değişiklik birleştirilir"
        );

        // Senkron aracı mtime'ı kaynaktaki gibi korur: daha eski zamanlı dış değişiklik de birleştirilir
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
            "geri giden mtime da dış değişikliktir"
        );

        // Parola başka cihazda değişti: eski anahtarla dosyanın üzerine yazılmaz
        std::thread::sleep(Duration::from_millis(20));
        a.change_password(PW, "yeni-parola-456").unwrap();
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
    fn corrupt_primary_does_not_replace_good_backup() {
        let t = temp();
        let mut v = vault_in(&t);
        v.create(PW).unwrap();
        add_snippet(&mut v, "a");
        add_snippet(&mut v, "b");
        // Başlık bozulur: açılış .bak'a düşer ("a")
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
            "bozuk ana dosya yedeğin üzerine yazılmadı"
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
        let out = t.0.join("disa.xaxa").display().to_string();
        for _ in 0..3 {
            v.lock();
            assert_eq!(
                v.status(),
                VaultStatus {
                    exists: true,
                    unlocked: false,
                    legacy_profiles: false
                }
            );
            assert_eq!(v.data().err().unwrap(), LOCKED);
            assert_eq!(v.update(|_| Ok(())).unwrap_err(), LOCKED);
            assert_eq!(v.change_password(PW, NEW_PW).unwrap_err(), LOCKED);
            assert_eq!(v.export(&out, PW).unwrap_err(), LOCKED);
            assert_eq!(v.import(&out, PW).unwrap_err(), LOCKED);
            assert_eq!(v.fails, 0, "kilitliyken parola denemesi sayılmaz");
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
            d.secrets.insert(p.id.clone(), Secret("gizli".into()));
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
            (p.id.as_str(), "gizli")
        );
        assert_eq!(
            (d.known_hosts.as_str(), d.snippets.clone()),
            ("h k\n", vec![snippet("s1", "ls")])
        );

        // Parola değişince .bak da yeni parolayla yazılır; eski parola hiçbir dosyayı açmaz.
        let bak_path = v.backup_path();
        let bak = || fs::read(&bak_path).unwrap();
        assert_eq!(unseal_err(&bak(), PW).as_deref(), Some(WRONG_PASSWORD));
        assert!(unseal_err(&bak(), NEW_PW).is_none());
        v.update(|_| Ok(())).unwrap();
        assert!(unseal_err(&bak(), NEW_PW).is_none());

        // Aynı parolaya geçiş de geçerli.
        v.change_password(NEW_PW, NEW_PW).unwrap();
        vault_in(&t).unlock(NEW_PW).unwrap();
    }

    #[test]
    fn oversized_vault_file_is_rejected_without_reading() {
        let t = temp();
        let mut v = vault_in(&t);
        v.create(PW).unwrap();
        // Seyrek dosya: diskte yer kaplamaz, sınır okumadan önce boyuttan denetlenir.
        fs::File::options()
            .write(true)
            .open(v.path())
            .unwrap()
            .set_len(MAX_IMPORT_BYTES + 1)
            .unwrap();
        let err = vault_in(&t).unlock(PW).unwrap_err();
        assert!(err.starts_with("err.vault.read"), "{err}");
        // Açık kasa, dışarıdan büyütülmüş dosyanın üzerine yazmaz.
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

        // Ana dosya bozulursa otomatik kurtarma yok: açma hata verir, .bak elle geri konabilir.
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

        // Kapanış işlevi hata dönerse hiçbir şey yazılmaz.
        let before = (
            fs::read(v.path()).unwrap(),
            fs::read(v.backup_path()).unwrap(),
        );
        assert_eq!(
            v.update(|_| Err::<(), _>("iptal".into())).unwrap_err(),
            "iptal"
        );
        assert_eq!(
            (
                fs::read(v.path()).unwrap(),
                fs::read(v.backup_path()).unwrap()
            ),
            before
        );

        // Diske yazılamazsa bellekteki durum ve .bak değişmez.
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

        // Hedef klasör olduğu için rename başarısız: geçici dosya temizlenir.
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
        // Daha geniş izinli var olan dosya yerine 0600 dosya konur.
        fs::set_permissions(v.path(), fs::Permissions::from_mode(0o644)).unwrap();
        v.update(|_| Ok(())).unwrap();
        assert_eq!((mode(&v.path()), mode(&v.backup_path())), (0o600, 0o600));
        let out = t.0.join("disa.xaxa");
        fs::write(&out, b"eski").unwrap();
        fs::set_permissions(&out, fs::Permissions::from_mode(0o644)).unwrap();
        v.export(&out.display().to_string(), PW).unwrap();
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

        // Değişiklik sırasında panik kilidi zehirler; durum kopya üzerinde değiştiği için tutarlı kalır.
        let v2 = v.clone();
        let _ = std::thread::spawn(move || {
            lock_ignoring_poison(&v2).update(|d| -> CmdResult<()> {
                d.snippets.clear();
                panic!("test paniği")
            })
        })
        .join();
        assert!(v.is_poisoned());
        assert_eq!(lock_ignoring_poison(&v).data().unwrap().snippets.len(), 40);
        add_snippet(&mut lock_ignoring_poison(&v), "son");
    }

    #[test]
    fn import_rejects_bad_files() {
        let t = temp();
        let mut v = vault_in(&t);
        v.create(PW).unwrap();
        add_snippet(&mut v, "s1");
        let file = t.0.join("disa.xaxa");
        let f = file.display().to_string();
        assert_eq!(
            v.import("goreli.xaxa", PW).unwrap_err(),
            "err.fs.absoluteFile"
        );
        assert!(v.import(&f, PW).unwrap_err().starts_with("err.fs.read|"));
        assert!(v.export(&f, "kisa").is_err());
        assert!(!file.exists());
        assert!(
            v.export(&t.0.join("yok/disa.xaxa").display().to_string(), PW)
                .is_err()
        );

        v.export(&f, PW).unwrap();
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
        // Boyut sınırı (seyrek dosya): sınırın üstü okunmadan reddedilir, sınır kendisi okunur.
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
        // Başarısız içe aktarmalar kasayı ve yanlış parola sayacını değiştirmez.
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
        let good = profile("İyi");
        let mut bad = profile("Kötü");
        bad.port = 0;
        let mut dup = profile("Kopya");
        dup.id = good.id.clone();
        let mut no_id = profile("Kimliksiz");
        no_id.id = String::new();
        let mut self_jump = profile("Kendine");
        self_jump.jump_profile_id = Some(self_jump.id.clone());
        let mut inc = Payload::empty();
        inc.profiles = vec![good.clone(), bad.clone(), dup, no_id, self_jump.clone()];
        inc.secrets.insert(bad.id.clone(), Secret("x".into()));
        inc.known_hosts = "  \nb k\r\na k\n".into();
        inc.snippets = vec![snippet("", "ls"), snippet("y1", "ls"), snippet("y2", "ls")];

        assert_eq!(merge(&mut d, &inc, true), 3);
        let names: Vec<_> = d.profiles.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, ["İyi", "Kimliksiz", "Kendine"]);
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
        // Büyük harf çakışması + OpenSSH hash'li |1|... satırı + joker satırı engellenmeli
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
    fn known_hosts_size_limit() {
        let mut d = Payload::empty();
        d.known_hosts = "eski\n".into();
        apply_known_hosts(&mut d, |_| Ok(None)).unwrap();
        assert_eq!(d.known_hosts, "eski\n");
        assert_eq!(
            apply_known_hosts(&mut d, |_| Err("hata".into())).unwrap_err(),
            "hata"
        );
        let big = "x".repeat(MAX_KNOWN_HOSTS_BYTES + 1);
        assert!(
            apply_known_hosts(&mut d, |_| Ok(Some(big.clone())))
                .unwrap_err()
                .contains("err.knownHosts.tooBig")
        );
        assert_eq!(d.known_hosts, "eski\n");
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
        // Bozuk eski dosya: kasa oluşturulmaz, dosya silinmez (veri kaybı yok); sıfırlama temizler.
        fs::write(v.legacy_profiles(), "{bozuk").unwrap();
        assert!(
            v.create(PW)
                .unwrap_err()
                .starts_with("err.profile.corrupt|")
        );
        assert!(!v.path().exists() && v.legacy_profiles().exists());
        v.reset().unwrap();
        assert!(!v.legacy_profiles().exists());

        // Atlama bağlantısı kaldırılır, geçersiz kayıt atlanır, yinelenen kimlik bir kez alınır.
        let (id, other) = (uuid::Uuid::new_v4(), uuid::Uuid::new_v4());
        let row = |id: &str, name: &str, jump: &str| {
            format!(
                r#"{{"id":"{id}","name":"{name}","group":null,"host":"h","port":22,"username":"u","auth":"password","keyPath":null,"jumpProfileId":{jump}}}"#
            )
        };
        let legacy = format!(
            "[{},{},{},{}]",
            row(&id.to_string(), "A", &format!("\"{other}\"")),
            row(&id.to_string(), "Kopya", "null"),
            row("", "Kimliksiz", "null"),
            row(&other.to_string(), "", "null"),
        );
        fs::write(v.legacy_profiles(), legacy).unwrap();
        v.create(PW).unwrap();
        let d = v.data().unwrap();
        let names: Vec<_> = d.profiles.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, ["A", "Kimliksiz"]);
        assert_eq!(d.profiles[0].jump_profile_id, None);

        // UTF-8 olmayan eski known_hosts: kasa oluşturulmaz, dosya korunur.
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
    }

    #[test]
    fn reset_when_locked_or_empty() {
        let t = temp();
        let mut v = vault_in(&t);
        v.reset().unwrap();
        v.create(PW).unwrap();
        v.lock();
        v.reset().unwrap();
        assert!(!v.path().exists());
        v.create(NEW_PW).unwrap();
        assert!(v.data().unwrap().profiles.is_empty());
    }
}

// ---------- güvenilen sunucu anahtarları ekranı ----------

/// known_hosts'ta hash'lenmiş (`|1|…`) adların gösterimi.
const HASHED_HOST: &str = "err.knownHosts.hashed";

#[derive(Serialize, Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub struct KnownHost {
    /// known_hosts'ta yazıldığı gibi (`host`, `[host]:port`) ya da HASHED_HOST
    host: String,
    algorithm: String,
    /// `SHA256:…` (OpenSSH biçimi)
    fingerprint: String,
}

/// `adlar algoritma base64 [yorum]` → (adlar, algoritma, SHA256 parmak izi).
/// Yorum, boş, @işaretli (@cert-authority/@revoked: uygulama bunları ne yazar ne kullanır) ve anahtarı
/// çözülemeyen satırlar None: listede görünmez, kaldırmada olduğu gibi korunur.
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

/// Her ad + anahtar için bir kayıt; aynı görünen kayıtlar birleştirilir (kaldırma da hepsini siler).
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
    // Gizlenmiş adlar başta (anahtar metni sıralamayı belirlemesin)
    out.sort_by(|a, b| {
        (a.host != HASHED_HOST)
            .cmp(&(b.host != HASHED_HOST))
            .then_with(|| a.cmp(b))
    });
    out.dedup();
    out
}

/// Bu ad + parmak izi eşleşmesini siler: çok adlı satırda yalnızca ad çıkarılır, son ad gidince satır silinir.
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
                    // ad alanı, baştaki boşluk atılmış satırın ilk alanıdır; kalan (anahtar, yorum) aynen korunur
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

/// Kasadaki güvenilen sunucu anahtarları (host'a göre sıralı). Kilitliyken Err("err.vault.locked").
#[tauri::command(async)]
pub fn known_hosts_list() -> CmdResult<Vec<KnownHost>> {
    read(|d| Ok(list_known_hosts(&d.known_hosts)))
}

/// host: listedeki biçim (`host`, `[host]:port` veya gizlenmiş ad); yalnızca bu ad + parmak izi silinir.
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
            "# yorum\n\n@cert-authority *.x {ED}\nzeta,[alfa]:2222 {ED} yorum\n|1|c2FsdA==|aGFzaA== {ED}\nbozuk ssh-ed25519 ???\nzeta {ED}\n"
        );
        assert_eq!(
            list_known_hosts(&text),
            vec![kh(HASHED_HOST), kh("[alfa]:2222"), kh("zeta")]
        );
        assert!(list_known_hosts("").is_empty());
    }

    #[test]
    fn remove_name_line_and_no_match() {
        let text = format!("# yorum\na,b {ED} yorum\n|1|eA==|eQ== {ED}\n");
        let fp = fp();
        let once = remove_known_host(&text, "a", &fp).unwrap();
        assert_eq!(once, format!("# yorum\nb {ED} yorum\n|1|eA==|eQ== {ED}\n"));
        let twice = remove_known_host(&once, "b", &fp).unwrap();
        assert_eq!(twice, format!("# yorum\n|1|eA==|eQ== {ED}\n"));
        assert_eq!(
            remove_known_host(&twice, HASHED_HOST, &fp).unwrap(),
            "# yorum\n"
        );
        assert!(remove_known_host(&text, "a", "SHA256:baska").is_err());
        assert!(remove_known_host(&text, "c", &fp).is_err());
        assert!(remove_known_host(&text, "# yorum", &fp).is_err());
    }

    #[test]
    fn locked_and_persisted() {
        let dir = std::env::temp_dir().join(format!("xaxa-kh-{}", uuid::Uuid::new_v4()));
        let tiny = Kdf { m: 8, t: 1, p: 1 };
        let mut v = Vault::new(dir.clone(), dir.clone(), tiny);
        assert_eq!(v.data().err().unwrap(), LOCKED);
        v.create("dogru-parola-123").unwrap();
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
        fresh.unlock("dogru-parola-123").unwrap();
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
