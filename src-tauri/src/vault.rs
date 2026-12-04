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

const LOCKED: &str = "Kasa kilitli";
const WRONG_PASSWORD: &str = "Ana parola yanlış";
const WRONG_FILE_PASSWORD: &str = "Dosya parolası yanlış veya dosya bozuk";
const UNKNOWN_FORMAT: &str = "Dosya biçimi tanınmıyor veya bu sürümle uyumsuz";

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

const KDF_DEFAULT: Kdf = Kdf { m: 65536, t: 3, p: 1 };

impl Kdf {
    /// Dosyadan okunan değerler için üst sınır (bellek/zaman tüketme saldırısına karşı); m ≤ 1 GiB.
    fn sane(self) -> bool {
        (8..=1 << 20).contains(&self.m) && (1..=64).contains(&self.t) && (1..=16).contains(&self.p)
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
    /// OpenSSH known_hosts biçimi
    pub known_hosts: String,
    pub snippets: Vec<Snippet>,
}

impl Payload {
    fn empty() -> Self {
        Payload {
            version: PAYLOAD_VERSION,
            profiles: Vec::new(),
            secrets: HashMap::new(),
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
    <[u8; N]>::try_generate().map_err(|e| format!("Rastgele sayı üretilemedi: {e}"))
}

fn derive(password: &str, salt: &[u8], kdf: Kdf) -> CmdResult<Zeroizing<[u8; 32]>> {
    let params =
        Params::new(kdf.m, kdf.t, kdf.p, Some(32)).map_err(|e| format!("Geçersiz KDF parametreleri: {e}"))?;
    let mut key = Zeroizing::new([0u8; 32]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(password.as_bytes(), salt, &mut *key)
        .map_err(|e| format!("Anahtar türetilemedi: {e}"))?;
    Ok(key)
}

fn cipher(key: &[u8; 32]) -> CmdResult<XChaCha20Poly1305> {
    XChaCha20Poly1305::new_from_slice(key).map_err(|_| "Geçersiz anahtar".to_string())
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
        Ok(Sealer { key: derive(password, &salt, kdf)?, kdf, salt })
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
            .map_err(|_| "Şifreleme başarısız".to_string())?;
        out.extend_from_slice(&buf);
        Ok(out)
    }
}

/// Başlık bozulması ve yanlış parola çağırana aynı `bad` hatasıyla döner.
fn unseal(magic: &[u8; 8], bytes: &[u8], password: &str, bad: &str) -> CmdResult<(Sealer, Payload)> {
    if bytes.len() < 9 || &bytes[..8] != magic || bytes[8] != FORMAT_VERSION {
        return Err(UNKNOWN_FORMAT.into());
    }
    if bytes.len() < HEADER_LEN + TAG_LEN {
        return Err(bad.into());
    }
    let (header, ciphertext) = bytes.split_at(HEADER_LEN);
    let u32_at = |i: usize| u32::from_le_bytes([header[i], header[i + 1], header[i + 2], header[i + 3]]);
    let kdf = Kdf { m: u32_at(9), t: u32_at(13), p: u32_at(17) };
    if !kdf.sane() {
        return Err(bad.into());
    }
    let mut salt = [0u8; SALT_LEN];
    salt.copy_from_slice(&header[21..21 + SALT_LEN]);
    let mut nonce = [0u8; NONCE_LEN];
    nonce.copy_from_slice(&header[21 + SALT_LEN..]);

    let key = derive(password, &salt, kdf).map_err(|_| bad.to_string())?;
    let mut buf = Zeroizing::new(ciphertext.to_vec());
    cipher(&key)?
        .decrypt_in_place(&XNonce::from(nonce), header, &mut *buf)
        .map_err(|_| bad.to_string())?;
    let payload: Payload = serde_json::from_slice(&buf).map_err(|_| "Kasa içeriği okunamadı".to_string())?;
    if payload.version != PAYLOAD_VERSION {
        return Err(UNKNOWN_FORMAT.into());
    }
    Ok((Sealer { key, kdf, salt }, payload))
}

fn check_password(password: &str) -> CmdResult<()> {
    if password.chars().count() < MIN_PASSWORD_CHARS {
        return Err(format!("Parola en az {MIN_PASSWORD_CHARS} karakter olmalı"));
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
    builder.create(dir).map_err(|e| format!("Yapılandırma klasörü oluşturulamadı: {e}"))
}

/// Atomik yazım: aynı klasörde 0600 geçici dosya, fsync, ardından rename.
fn write_atomic(path: &Path, bytes: &[u8]) -> CmdResult<()> {
    let dir = path.parent().ok_or("Geçersiz dosya yolu")?;
    let name = path.file_name().ok_or("Geçersiz dosya yolu")?.to_string_lossy();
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
        return Err(format!("Dosya yazılamadı ({}): {e}", path.display()));
    }
    #[cfg(unix)]
    if let Err(e) = fs::File::open(dir).and_then(|d| d.sync_all()) {
        eprintln!("klasör eşitlenemedi ({}): {e}", dir.display());
    }
    Ok(())
}

fn remove_if_exists(path: &Path) -> CmdResult<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => {
            Err(format!("Dosya silinemedi ({}): {e}", path.display()))
        }
        _ => Ok(()),
    }
}

fn absolute(path: &str) -> CmdResult<&Path> {
    let p = Path::new(path);
    if !p.is_absolute() {
        return Err("Mutlak dosya yolu gerekli".into());
    }
    Ok(p)
}

// ---------- doğrulama ve birleştirme ----------

fn validate_snippet(s: &Snippet) -> CmdResult<()> {
    let chars = |x: &str| x.chars().count();
    if s.id.is_empty() || chars(&s.id) > 64 || s.id.chars().any(char::is_control) {
        return Err("Geçersiz komut kimliği".into());
    }
    if s.name.trim().is_empty() || chars(&s.name) > 60 || s.name.chars().any(char::is_control) {
        return Err("Komut adı 1-60 karakter olmalı".into());
    }
    if s.command.trim().is_empty() || chars(&s.command) > 10000 {
        return Err("Komut 1-10000 karakter olmalı".into());
    }
    Ok(())
}

fn validate_snippets(list: &[Snippet]) -> CmdResult<()> {
    if list.len() > MAX_SNIPPETS {
        return Err(format!("En fazla {MAX_SNIPPETS} komut kaydedilebilir"));
    }
    let mut ids = HashSet::new();
    for s in list {
        validate_snippet(s)?;
        if !ids.insert(s.id.as_str()) {
            return Err("Yinelenen komut kimliği".into());
        }
    }
    Ok(())
}

/// Dışa aktarılmış içeriği birleştirir; var olan kimlikler (profil ve komut) atlanır. Eklenen profil sayısını döner.
fn merge(d: &mut Payload, incoming: &Payload) -> usize {
    let mut seen: HashSet<String> = d.profiles.iter().map(|p| p.id.clone()).collect();
    let start = d.profiles.len();
    for p in &incoming.profiles {
        if seen.contains(&p.id) {
            continue;
        }
        let mut p = p.clone();
        if profiles::validate(&mut p).is_err() || !seen.insert(p.id.clone()) {
            continue;
        }
        if let Some(s) = incoming.secrets.get(&p.id) {
            d.secrets.insert(p.id.clone(), s.clone());
        }
        d.profiles.push(p);
    }
    // Çözülemeyen veya kurala uymayan atlama sunucusu bağlantısı kaldırılır.
    for i in start..d.profiles.len() {
        if profiles::check_jump(&d.profiles, &d.profiles[i]).is_err() {
            d.profiles[i].jump_profile_id = None;
        }
    }

    let mut lines: HashSet<String> = d.known_hosts.lines().map(|l| l.trim().to_string()).collect();
    for line in incoming.known_hosts.lines().map(str::trim) {
        if !line.is_empty() && lines.insert(line.to_string()) {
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
    data_dir: PathBuf,
    /// Yeni anahtarlar için parametreler (açarken dosya başlığındakiler kullanılır)
    kdf: Kdf,
    open: Option<Unlocked>,
    fails: u32,
}

impl Vault {
    fn new(config_dir: PathBuf, data_dir: PathBuf, kdf: Kdf) -> Self {
        Vault { config_dir, data_dir, kdf, open: None, fails: 0 }
    }

    fn path(&self) -> PathBuf {
        self.config_dir.join("vault.xaxa")
    }
    fn backup_path(&self) -> PathBuf {
        self.config_dir.join("vault.xaxa.bak")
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

    fn data(&self) -> CmdResult<&Payload> {
        self.open.as_ref().map(|u| &u.data).ok_or_else(|| LOCKED.into())
    }

    /// Önceki dosyayı `.bak` olarak korur, ardından yenisini atomik olarak yazar.
    fn write(&self, sealer: &Sealer, data: &Payload) -> CmdResult<()> {
        let bytes = sealer.seal(VAULT_MAGIC, data)?;
        ensure_private_dir(&self.config_dir)?;
        let path = self.path();
        match fs::read(&path) {
            Ok(old) => write_atomic(&self.backup_path(), &old)?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("Kasa okunamadı: {e}")),
        }
        write_atomic(&path, &bytes)
    }

    /// Kopya üzerinde değiştirir; diske yazılamazsa bellekteki durum değişmez.
    fn update<T>(&mut self, f: impl FnOnce(&mut Payload) -> CmdResult<T>) -> CmdResult<T> {
        let u = self.open.as_ref().ok_or(LOCKED)?;
        let mut next = u.data.clone();
        let out = f(&mut next)?;
        self.write(&u.sealer, &next)?;
        if let Some(u) = self.open.as_mut() {
            u.data = next;
        }
        Ok(out)
    }

    fn create(&mut self, password: &str) -> CmdResult<()> {
        check_password(password)?;
        if self.path().try_exists().map_err(|e| format!("Kasa denetlenemedi: {e}"))? {
            return Err("Kasa zaten var".into());
        }
        let mut data = Payload::empty();
        for mut p in profiles::load_legacy(&self.legacy_profiles())? {
            p.jump_profile_id = None;
            if profiles::validate(&mut p).is_ok() {
                data.profiles.push(p);
            }
        }
        match fs::read_to_string(self.legacy_known_hosts()) {
            Ok(s) => data.known_hosts = s,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("Eski known_hosts okunamadı: {e}")),
        }
        let sealer = Sealer::new(password, self.kdf)?;
        self.write(&sealer, &data)?;
        self.open = Some(Unlocked { sealer, data });
        self.fails = 0;
        // Kasa yazıldı; eski şifresiz dosyalar artık gereksiz.
        for p in [self.legacy_profiles(), self.legacy_known_hosts()] {
            if let Err(e) = remove_if_exists(&p) {
                eprintln!("{e}");
            }
        }
        Ok(())
    }

    /// Her zaman dosyadan doğrular (açıkken de); yanlış parolada `fails` artar.
    fn unlock(&mut self, password: &str) -> CmdResult<()> {
        let bytes = match fs::read(self.path()) {
            Ok(b) => b,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Err("Kasa bulunamadı".into()),
            Err(e) => return Err(format!("Kasa okunamadı: {e}")),
        };
        match unseal(VAULT_MAGIC, &bytes, password, WRONG_PASSWORD) {
            Ok((sealer, data)) => {
                self.open = Some(Unlocked { sealer, data });
                self.fails = 0;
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

    fn lock(&mut self) {
        self.open = None;
    }

    fn change_password(&mut self, current: &str, next: &str) -> CmdResult<()> {
        let matches = {
            let s = &self.open.as_ref().ok_or(LOCKED)?.sealer;
            let key = derive(current, &s.salt, s.kdf)?;
            key.iter().zip(s.key.iter()).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
        };
        if !matches {
            self.fails = self.fails.saturating_add(1);
            return Err(WRONG_PASSWORD.into());
        }
        check_password(next)?;
        let u = self.open.as_ref().ok_or(LOCKED)?;
        let sealer = Sealer::new(next, self.kdf)?;
        self.write(&sealer, &u.data)?;
        if let Some(u) = self.open.as_mut() {
            u.sealer = sealer;
        }
        self.fails = 0;
        Ok(())
    }

    fn reset(&mut self) -> CmdResult<()> {
        self.open = None;
        self.fails = 0;
        for p in [self.path(), self.backup_path(), self.legacy_profiles(), self.legacy_known_hosts()] {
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
        let size = fs::metadata(path).map_err(|e| format!("Dosya okunamadı: {e}"))?.len();
        if size > MAX_IMPORT_BYTES {
            return Err("Dosya çok büyük".into());
        }
        let bytes = fs::read(path).map_err(|e| format!("Dosya okunamadı: {e}"))?;
        let (_, incoming) = unseal(EXPORT_MAGIC, &bytes, password, WRONG_FILE_PASSWORD)?;
        self.update(|d| Ok(merge(d, &incoming)))
    }
}

// ---------- süreç geneli durum (Tauri komutları ve diğer modüller) ----------

struct Global {
    vault: Mutex<Vault>,
    /// Açma denemelerini sıraya koyar: gecikme paralel denemelerle atlatılamasın.
    gate: Mutex<()>,
    app: AppHandle,
}

static GLOBAL: OnceLock<Global> = OnceLock::new();

/// `setup` içinden bir kez çağrılır.
pub fn init(app: &AppHandle) -> CmdResult<()> {
    let config_dir = app.path().app_config_dir().map_err(|e| format!("Yapılandırma klasörü bulunamadı: {e}"))?;
    let data_dir = app.path().app_data_dir().map_err(|e| format!("Veri klasörü bulunamadı: {e}"))?;
    let global = Global {
        vault: Mutex::new(Vault::new(config_dir, data_dir, KDF_DEFAULT)),
        gate: Mutex::new(()),
        app: app.clone(),
    };
    GLOBAL.set(global).map_err(|_| "Kasa zaten başlatıldı".to_string())
}

fn global() -> CmdResult<&'static Global> {
    GLOBAL.get().ok_or_else(|| "Kasa başlatılmadı".into())
}

fn lock_ignoring_poison<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    // Değişiklikler kopya üzerinde yapılıp tek atamayla uygulandığı için zehirlenmiş durum tutarlıdır.
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn vault() -> CmdResult<MutexGuard<'static, Vault>> {
    Ok(lock_ignoring_poison(&global()?.vault))
}

/// Kilitliyken Err("Kasa kilitli").
pub fn read<T>(f: impl FnOnce(&Payload) -> CmdResult<T>) -> CmdResult<T> {
    f(vault()?.data()?)
}

/// Değiştirir ve diske kaydeder (aynı kilit altında). Kilitliyken Err("Kasa kilitli").
pub fn update<T>(f: impl FnOnce(&mut Payload) -> CmdResult<T>) -> CmdResult<T> {
    vault()?.update(f)
}

/// Kasadaki known_hosts içeriği (OpenSSH biçimi; yoksa boş). Kilitliyken Err("Kasa kilitli").
pub fn known_hosts_get() -> CmdResult<String> {
    read(|d| Ok(d.known_hosts.clone()))
}

/// known_hosts'u kasa kilidi altında oku-değiştir-yaz: `f` yeni içeriği (Some) ya da değişiklik yok (None) döndürür.
/// Aynı kilit known_hosts_remove'u da korur; eşzamanlı ekleme/kaldırma birbirini ezmez. Kilitliyken Err("Kasa kilitli").
pub fn known_hosts_update(f: impl FnOnce(&str) -> CmdResult<Option<String>>) -> CmdResult<()> {
    update(|d| {
        if let Some(content) = f(&d.known_hosts)? {
            if content.len() > MAX_KNOWN_HOSTS_BYTES {
                return Err("known_hosts çok büyük".into());
            }
            d.known_hosts = content;
        }
        Ok(())
    })
}

/// Yanlış parolada gecikme kilit bırakıldıktan sonra uygulanır (durum sorguları beklemesin).
fn with_fail_delay(op: impl FnOnce(&mut Vault) -> CmdResult<()>) -> CmdResult<()> {
    let g = global()?;
    let _gate = lock_ignoring_poison(&g.gate);
    let mut v = lock_ignoring_poison(&g.vault);
    let result = op(&mut v);
    if matches!(&result, Err(e) if e == WRONG_PASSWORD) {
        let delay = fail_delay(v.fails);
        drop(v);
        std::thread::sleep(delay);
    }
    result
}

#[tauri::command(async)]
pub fn vault_status() -> CmdResult<VaultStatus> {
    Ok(vault()?.status())
}

#[tauri::command(async)]
pub fn vault_create(password: String) -> CmdResult<()> {
    let password = Zeroizing::new(password);
    vault()?.create(&password)
}

#[tauri::command(async)]
pub fn vault_unlock(password: String) -> CmdResult<()> {
    let password = Zeroizing::new(password);
    with_fail_delay(|v| v.unlock(&password))
}

#[tauri::command(async)]
pub fn vault_lock() -> CmdResult<()> {
    vault()?.lock();
    global()?.app.emit("vault-locked", ()).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn vault_change_password(current: String, next: String) -> CmdResult<()> {
    let (current, next) = (Zeroizing::new(current), Zeroizing::new(next));
    with_fail_delay(|v| v.change_password(&current, &next))
}

#[tauri::command(async)]
pub fn vault_reset() -> CmdResult<()> {
    vault()?.reset()
}

#[tauri::command(async)]
pub fn vault_export(path: String, password: String) -> CmdResult<()> {
    let password = Zeroizing::new(password);
    vault()?.export(&path, &password)
}

#[tauri::command(async)]
pub fn vault_import(path: String, password: String) -> CmdResult<usize> {
    let password = Zeroizing::new(password);
    vault()?.import(&path, &password)
}

#[tauri::command(async)]
pub fn snippets_get() -> CmdResult<Vec<Snippet>> {
    read(|d| Ok(d.snippets.clone()))
}

#[tauri::command(async)]
pub fn snippets_set(snippets: Vec<Snippet>) -> CmdResult<()> {
    validate_snippets(&snippets)?;
    update(|d| {
        d.snippets = snippets;
        Ok(())
    })
}

#[tauri::command]
pub fn set_content_protection(window: tauri::WebviewWindow, enabled: bool) -> CmdResult<()> {
    window.set_content_protected(enabled).map_err(|e| e.to_string())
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
        }
    }

    fn snippet(id: &str, command: &str) -> Snippet {
        Snippet { id: id.into(), name: "Ad".into(), command: command.into(), execute: false }
    }

    #[test]
    fn create_unlock_roundtrip_and_backup() {
        let t = temp();
        let mut v = vault_in(&t);
        assert_eq!(v.status(), VaultStatus { exists: false, unlocked: false, legacy_profiles: false });
        assert!(v.create("kisa").is_err());
        v.create(PW).unwrap();
        assert!(v.create(PW).unwrap_err().contains("zaten"));
        assert_eq!(v.status(), VaultStatus { exists: true, unlocked: true, legacy_profiles: false });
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
            assert_eq!(fs::metadata(&v.config_dir).unwrap().permissions().mode() & 0o777, 0o700);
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
        for offset in [m_offset, 13, salt_offset, nonce_offset, HEADER_LEN, good.len() - 1] {
            let mut bad = good.clone();
            bad[offset] ^= 1;
            fs::write(v.path(), &bad).unwrap();
            let mut fresh = vault_in(&t);
            assert_eq!(fresh.unlock(PW).unwrap_err(), WRONG_PASSWORD, "bayt {offset}");
            assert_eq!(fs::read(v.path()).unwrap(), bad);
        }
        // Aşırı bellek parametresi KDF çalıştırılmadan reddedilir.
        let mut bad = good.clone();
        bad[m_offset..m_offset + 4].copy_from_slice(&(2u32 << 20).to_le_bytes());
        fs::write(v.path(), &bad).unwrap();
        assert_eq!(vault_in(&t).unlock(PW).unwrap_err(), WRONG_PASSWORD);
        // Kesilmiş dosya
        fs::write(v.path(), &good[..HEADER_LEN]).unwrap();
        assert_eq!(vault_in(&t).unlock(PW).unwrap_err(), WRONG_PASSWORD);
        // Başka magic
        fs::write(v.path(), b"not a vault file at all").unwrap();
        assert_eq!(vault_in(&t).unlock(PW).unwrap_err(), UNKNOWN_FORMAT);
    }

    #[test]
    fn change_password() {
        let t = temp();
        let mut v = vault_in(&t);
        v.create(PW).unwrap();
        assert_eq!(v.change_password("yanlis-parola", "yeni-parola-123").unwrap_err(), WRONG_PASSWORD);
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
            d.profiles.extend([shared.clone(), jumper.clone(), via_shared.clone()]);
            d.secrets.insert(shared.id.clone(), Secret("a-gizli".into()));
            d.secrets.insert(jumper.id.clone(), Secret("j-gizli".into()));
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
        assert!(a.export("disa.xaxa", PW).unwrap_err().contains("Mutlak"));
        assert!(a.export(&file_str, "kisa").is_err());
        a.export(&file_str, PW).unwrap();

        assert_eq!(b.import(&file_str, "yanlis-parola").unwrap_err(), WRONG_FILE_PASSWORD);
        assert_eq!(b.import(&file_str, PW).unwrap(), 2);
        let d = b.data().unwrap();
        assert_eq!(d.profiles.len(), 3);
        let find = |id: &str| d.profiles.iter().find(|p| p.id == id).unwrap();
        assert_eq!(find(&shared.id).name, "B'deki ad");
        assert!(!d.secrets.contains_key(&shared.id)); // var olan profilin parolası alınmaz
        assert_eq!(d.secrets[&jumper.id].0, "j-gizli");
        assert_eq!(find(&jumper.id).jump_profile_id, None);
        assert_eq!(find(&via_shared.id).jump_profile_id.as_deref(), Some(shared.id.as_str()));
        assert_eq!(d.known_hosts, "h2 k2\nh1 k1\n");
        assert_eq!(d.snippets, vec![snippet("s1", "b-komutu"), snippet("s2", "b")]);

        // Tekrar içeri alma hiçbir şey eklemez; kasa dosyası dışa aktarma olarak kabul edilmez.
        assert_eq!(b.import(&file_str, PW).unwrap(), 0);
        assert_eq!(b.data().unwrap().known_hosts, "h2 k2\nh1 k1\n");
        assert_eq!(b.import(&a.path().display().to_string(), PW).unwrap_err(), UNKNOWN_FORMAT);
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
        assert_eq!(v.status(), VaultStatus { exists: false, unlocked: false, legacy_profiles: false });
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
            assert!(validate_snippets(&[s]).is_err(), "durum {i} reddedilmeliydi");
        }
        assert!(validate_snippets(&[snippet("a", "ls"), snippet("a", "pwd")]).is_err());
        let many: Vec<_> = (0..=MAX_SNIPPETS).map(|i| snippet(&i.to_string(), "ls")).collect();
        assert!(validate_snippets(&many).is_err());
        assert!(validate_snippets(&many[..MAX_SNIPPETS]).is_ok());
    }

    #[test]
    fn fail_delay_escalates_and_caps() {
        let ms = |f| fail_delay(f).as_millis();
        assert_eq!([ms(0), ms(1), ms(2), ms(3), ms(5), ms(6), ms(50)], [0, 250, 500, 1000, 4000, 5000, 5000]);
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
    }
}

// ---------- güvenilen sunucu anahtarları ekranı ----------

/// known_hosts'ta hash'lenmiş (`|1|…`) adların gösterimi.
const HASHED_HOST: &str = "(gizlenmiş ad)";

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
    Some((names, algo, key.fingerprint(russh::keys::HashAlg::Sha256).to_string()))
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
            names.split(',').filter(|n| !n.is_empty()).map(move |n| KnownHost {
                host: shown_host(n).into(),
                algorithm: algo.into(),
                fingerprint: fingerprint.clone(),
            })
        })
        .collect();
    out.sort();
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
            let kept: Vec<&str> = all.iter().copied().filter(|n| n.is_empty() || shown_host(n) != host).collect();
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
        Err("Eşleşen sunucu anahtarı bulunamadı".into())
    }
}

/// Kasadaki güvenilen sunucu anahtarları (host'a göre sıralı). Kilitliyken Err("Kasa kilitli").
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

    const ED: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJdD7y3aLq454yWBdwLWbieU1ebz9/cu7/QEXn9OIeZJ";

    fn fp() -> String {
        parse_known_host_line(&format!("h {ED}")).unwrap().2
    }

    fn kh(host: &str) -> KnownHost {
        KnownHost { host: host.into(), algorithm: "ssh-ed25519".into(), fingerprint: fp() }
    }

    #[test]
    fn parse_list() {
        assert!(fp().starts_with("SHA256:"));
        let text = format!(
            "# yorum\n\n@cert-authority *.x {ED}\nzeta,[alfa]:2222 {ED} yorum\n|1|c2FsdA==|aGFzaA== {ED}\nbozuk ssh-ed25519 ???\nzeta {ED}\n"
        );
        assert_eq!(list_known_hosts(&text), vec![kh(HASHED_HOST), kh("[alfa]:2222"), kh("zeta")]);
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
        assert_eq!(remove_known_host(&twice, HASHED_HOST, &fp).unwrap(), "# yorum\n");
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
        assert_eq!(list_known_hosts(&fresh.data().unwrap().known_hosts), vec![kh("b")]);
        v.lock();
        assert_eq!(v.update(|d| remove_known_host(&d.known_hosts, "b", &fp)).unwrap_err(), LOCKED);
        let _ = fs::remove_dir_all(&dir);
    }
}
