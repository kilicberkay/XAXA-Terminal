//! SFTP: bağlantı başına tek oturum (ilk kullanımda açılır), dosya işlemleri ve aktarımlar.
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU8, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

use russh::ChannelMsg;
use russh_sftp::client::SftpSession;
use russh_sftp::client::error::Error as SftpError;
use russh_sftp::protocol::{FileAttributes, FileType, OpenFlags, StatusCode};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime, State, Window};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeekExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::OnceCell;
use uuid::Uuid;

use crate::ssh::{self, SshState};
use crate::types::{CmdResult, EntryKind, FileEntry};

pub(crate) const TEXT_LIMIT: u64 = 5 * 1024 * 1024;
const CHUNK: usize = 1024 * 1024;
/// Klasör aktarımlarında bu boyutun altındaki dosyalar aynı SFTP oturumunda paralel aktarılır.
const FOLDER_SMALL_MAX: u64 = 1024 * 1024;
const FOLDER_WORKERS: usize = 6;
const CANCELLED: &str = "err.sftp.cancelled";
const PAUSED: &str = "err.transfer.paused";

/// Aktarım durumu: çalışıyor, iptal (parça silinir), duraklatıldı (parça saklanır).
const RUN: u8 = 0;
const CANCEL: u8 = 1;
const PAUSE: u8 = 2;

#[derive(Default)]
pub struct SftpState {
    sessions: Mutex<HashMap<String, Arc<OnceCell<Arc<SftpSession>>>>>,
    transfers: Mutex<HashMap<String, Arc<AtomicU8>>>,
    /// Yön başına tüm aktarımların paylaştığı hız sınırı
    down_limit: Limiter,
    up_limit: Limiter,
    /// Duraklatılan ya da hatayla biten aktarımın saklanan parçası (aktarım kimliğine göre); transfer_discard siler
    parts: Mutex<HashMap<String, Part>>,
    /// Kalıcı sürdürme önbelleği (`<app_cache_dir>/sftp-parts.json`)
    parts_file: Mutex<Option<PathBuf>>,
}

#[derive(Serialize, Deserialize, Clone)]
enum Part {
    Local {
        target: PathBuf,
        path: PathBuf,
        /// Kaynağın parça yazılırken görülen mtime'ı: değişmişse sürdürme eski ve yeni baytları birleştirmesin.
        #[serde(default)]
        src_mtime: Option<u32>,
    },
    Remote {
        conn_id: String,
        target: String,
        path: String,
        #[serde(default)]
        src_mtime: Option<u32>,
    },
}

impl SftpState {
    fn persist_parts(&self) {
        // Kilit yazım boyunca tutulur: eşzamanlı aktarımlar aynı .tmp dosyasında yarışmasın.
        let guard = self.parts_file.lock().unwrap();
        let Some(path) = guard.as_ref() else {
            return;
        };
        let snapshot = self.parts.lock().unwrap().clone();
        if snapshot.is_empty() {
            let _ = std::fs::remove_file(path);
            return;
        }
        let Ok(json) = serde_json::to_vec(&snapshot) else {
            return;
        };
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, &json).is_ok() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
            }
            let _ = std::fs::rename(&tmp, path);
        }
    }
}

/// Açılışta önceki oturumdan kalan yarım aktarım kayıtlarını yükler (diskte artık olmayan yerel parçaları temizler).
pub fn init<R: Runtime>(app: &AppHandle<R>) {
    let Ok(cache) = app.path().app_cache_dir() else {
        return;
    };
    let path = cache.join("sftp-parts.json");
    let st = app.state::<SftpState>();
    *st.parts_file.lock().unwrap() = Some(path.clone());
    if let Ok(bytes) = std::fs::read(&path)
        && let Ok(mut map) = serde_json::from_slice::<HashMap<String, Part>>(&bytes)
    {
        map.retain(|_, p| match p {
            Part::Local { path, .. } => path.is_file(),
            Part::Remote { .. } => true,
        });
        *st.parts.lock().unwrap() = map;
        st.persist_parts();
    }
}

/// Paylaşılan hız sınırı: her parça, sıradaki boş zaman dilimini ayırır (birikmiş patlama yok).
#[derive(Default)]
struct Limiter {
    /// Bayt/sn; 0 = sınırsız
    rate: AtomicU64,
    next: Mutex<Option<Instant>>,
}

impl Limiter {
    fn set(&self, rate: u64) {
        self.rate.store(rate, Ordering::Relaxed);
        // Eski hızla ayrılmış gelecek zaman dilimleri yeni hıza geçişi geciktirmesin.
        *self.next.lock().unwrap() = None;
    }

    /// Okuma parçası: sınırlıyken ~100 ms'lik veri, böylece düşük sınırda bile beklemeler kısa kalır.
    fn chunk(&self) -> usize {
        match self.rate.load(Ordering::Relaxed) {
            0 => CHUNK,
            r => (r / 10).clamp(1024, CHUNK as u64) as usize,
        }
    }

    /// Bekleme kısa dilimlerle yapılır: düşük hızda da iptal/duraklatma gecikmeden işlenir.
    async fn take(&self, n: usize, state: &AtomicU8) -> CmdResult<()> {
        let rate = self.rate.load(Ordering::Relaxed);
        if rate == 0 {
            return Ok(());
        }
        let wait = {
            let mut next = self.next.lock().unwrap();
            let now = Instant::now();
            let start = next.filter(|t| *t > now).unwrap_or(now);
            *next = Some(start + Duration::from_secs_f64(n as f64 / rate as f64));
            start - now
        };
        let until = tokio::time::Instant::now() + wait;
        loop {
            check_state(state)?;
            let now = tokio::time::Instant::now();
            if now >= until {
                return Ok(());
            }
            tokio::time::sleep((until - now).min(Duration::from_millis(200))).await;
        }
    }
}

/// ssh.rs bağlantı kapandığında çağırır: bu bağlantıya ait önbellekteki SFTP oturumunu bırakır.
/// Yarım kalan uzak parçalar (`parts`) kopma sonrası yeniden bağlanınca sürdürülebilmesi veya
/// `transfer_discard` ile silinebilmesi için korunur.
pub fn drop_conn(state: &SftpState, conn_id: &str) {
    state.sessions.lock().unwrap().remove(conn_id);
}

#[cfg(all(test, not(target_os = "macos")))]
pub(crate) fn has_session_slot(state: &SftpState, conn_id: &str) -> bool {
    state.sessions.lock().unwrap().contains_key(conn_id)
}

fn remove_cell_if_same(st: &SftpState, conn_id: &str, cell: &Arc<OnceCell<Arc<SftpSession>>>) {
    let mut map = st.sessions.lock().unwrap();
    if map.get(conn_id).is_some_and(|cur| Arc::ptr_eq(cur, cell)) {
        map.remove(conn_id);
    }
}

/// Ölü/kopmuş SFTP oturumunu önbellekten çıkarır (bir sonraki çağrı yeni oturum açar).
pub(crate) fn evict_session(st: &SftpState, conn_id: &str, s: &Arc<SftpSession>) {
    let mut map = st.sessions.lock().unwrap();
    if let Some(cell) = map.get(conn_id)
        && cell.get().is_some_and(|cur| Arc::ptr_eq(cur, s))
    {
        map.remove(conn_id);
    }
}

/// SFTP sunucu durum kodları dışındaki aktarım/kanal hatalarında önbellekteki oturumu geçersiz kılar.
pub(crate) fn session_err(
    st: &SftpState,
    conn_id: &str,
    s: &Arc<SftpSession>,
    e: SftpError,
) -> String {
    if !matches!(e, SftpError::Status(_)) {
        evict_session(st, conn_id, s);
    }
    sftp_err(e)
}

/// Aktarım hatası sonrası oturum yoklanır: kanal ölmüşse (durum kodu dışı hata) önbellekten çıkarılır.
/// Tek tek her SFTP çağrısına bağlantı kimliği taşımak yerine hata yolunda bir kez denetlenir.
pub(crate) async fn evict_if_dead<T>(st: &SftpState, conn_id: &str, result: &CmdResult<T>) {
    if result.as_ref().is_ok()
        || result
            .as_ref()
            .is_err_and(|e| e == CANCELLED || e == PAUSED)
    {
        return;
    }
    let cached = st
        .sessions
        .lock()
        .unwrap()
        .get(conn_id)
        .and_then(|c| c.get().cloned());
    if let Some(s) = cached
        && let Err(e) = s.canonicalize(".").await
        && !matches!(e, SftpError::Status(_))
    {
        evict_session(st, conn_id, &s);
    }
}

/// İndirme parçası yalnızca sahibince okunabilir açılır; uzak izinler son adımda uygulanır.
async fn create_part(path: &Path) -> std::io::Result<tokio::fs::File> {
    let mut opts = tokio::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    opts.mode(0o600);
    opts.open(path).await
}

/// Eşzamanlı ilk çağrılar tek oturum oluşturur (OnceCell).
pub(crate) async fn session(
    ssh: &SshState,
    st: &SftpState,
    conn_id: &str,
) -> CmdResult<Arc<SftpSession>> {
    ssh.handle(conn_id)?;
    let cell = st
        .sessions
        .lock()
        .unwrap()
        .entry(conn_id.to_string())
        .or_default()
        .clone();
    // Bağlantı ekleme sırasında kapandıysa boş OnceCell sızmasın.
    if let Err(e) = ssh.handle(conn_id) {
        remove_cell_if_same(st, conn_id, &cell);
        return Err(e);
    }
    let res = cell
        .get_or_try_init(|| async {
            let ch = ssh::open_sftp_channel(ssh, conn_id).await?;
            let s = SftpSession::new_with_config(
                ch.into_stream(),
                russh_sftp::client::Config {
                    max_packet_len: 262_144,
                    max_write_packet_len: 262_144,
                    max_concurrent_reads: 32,
                    max_concurrent_writes: 8,
                    request_timeout_secs: 60,
                },
            )
            .await
            .map_err(|e| crate::err!("err.sftp.start", error = e))?;
            Ok::<_, String>(Arc::new(s))
        })
        .await
        .cloned();
    if let Err(e) = ssh.handle(conn_id) {
        remove_cell_if_same(st, conn_id, &cell);
        return Err(e);
    }
    // Başlatma hatasında bekleyen çağrılar aynı hücre üzerinden yeniden dener.
    res
}

pub(crate) fn sftp_err(e: SftpError) -> String {
    match &e {
        SftpError::Status(s) => match s.status_code {
            StatusCode::NoSuchFile => "err.fs.notFound".into(),
            StatusCode::PermissionDenied => "err.fs.denied".into(),
            _ if s.error_message.is_empty() => crate::err!("err.sftp.error", error = s.status_code),
            _ => crate::err!("err.sftp.error", error = s.error_message),
        },
        _ => crate::err!("err.sftp.error", error = e),
    }
}

pub(crate) fn io_err(e: std::io::Error) -> String {
    crate::err!("err.fs.error", error = e)
}

fn join(dir: &str, name: &str) -> String {
    if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

fn is_windows_unsafe_name(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    let numbered = stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"));
    name.contains(':')
        || name.ends_with([' ', '.'])
        || name.contains(['<', '>', '"', '|', '?', '*'])
        || name.chars().any(char::is_control)
        || matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
        || numbered.is_some_and(|n| {
            matches!(
                n,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
}

/// Uzak dosya adı tek ve normal bir yol bileşeni olmalı (localPath dışına yazmayı önler).
pub(crate) fn safe_name(name: &str) -> bool {
    let mut c = Path::new(name).components();
    !name.contains(['/', '\\', '\0'])
        && !(cfg!(windows) && is_windows_unsafe_name(name))
        && matches!((c.next(), c.next()), (Some(Component::Normal(_)), None))
}

/// Kök, geçerli/üst klasör veya `..` içeren / köke çözümlenen yolların silinmesini engeller.
fn is_protected_remove_path(path: &str) -> bool {
    if path.is_empty() || path.contains('\0') {
        return true;
    }
    let abs = path.starts_with('/');
    let mut depth: isize = 0;
    for seg in path.split('/') {
        match seg {
            "" | "." => {}
            ".." => return true,
            _ => depth += 1,
        }
    }
    let _ = abs;
    depth <= 0
}

/// readdir'in bildirdiği klasörler lstat ile doğrulanır: sembolik bağlar asla izlenmez.
async fn real_type(s: &SftpSession, path: &str, reported: FileType) -> CmdResult<FileType> {
    if reported.is_dir() {
        Ok(s.symlink_metadata(path)
            .await
            .map_err(sftp_err)?
            .file_type())
    } else {
        Ok(reported)
    }
}

#[tauri::command]
pub async fn sftp_home(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
) -> CmdResult<String> {
    let s = session(&ssh, &st, &conn_id).await?;
    s.canonicalize(".")
        .await
        .map_err(|e| session_err(&st, &conn_id, &s, e))
}

#[tauri::command]
pub async fn sftp_list(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
) -> CmdResult<Vec<FileEntry>> {
    let s = session(&ssh, &st, &conn_id).await?;
    let mut list: Vec<FileEntry> = s
        .read_dir(&path)
        .await
        .map_err(|e| session_err(&st, &conn_id, &s, e))?
        .map(|e| {
            let m = e.metadata();
            FileEntry {
                name: e.file_name(),
                path: join(&path, &e.file_name()),
                kind: match e.file_type() {
                    FileType::Dir => EntryKind::Dir,
                    FileType::File => EntryKind::File,
                    FileType::Symlink => EntryKind::Symlink,
                    FileType::Other => EntryKind::Other,
                },
                size: m.len(),
                mtime: m.mtime.map(i64::from),
                perms: m.permissions.map(|p| p & 0o7777),
            }
        })
        .collect();
    list.sort_by_cached_key(|e| {
        (
            e.kind != EntryKind::Dir,
            e.name.to_lowercase(),
            e.name.clone(),
        )
    });
    Ok(list)
}

#[tauri::command]
pub async fn sftp_mkdir(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
) -> CmdResult<()> {
    let s = session(&ssh, &st, &conn_id).await?;
    s.create_dir(path)
        .await
        .map_err(|e| session_err(&st, &conn_id, &s, e))
}

#[tauri::command]
pub async fn sftp_rename(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    from: String,
    to: String,
) -> CmdResult<()> {
    let s = session(&ssh, &st, &conn_id).await?;
    s.rename(from, to)
        .await
        .map_err(|e| session_err(&st, &conn_id, &s, e))
}

#[tauri::command]
pub async fn sftp_remove(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
    recursive: bool,
) -> CmdResult<()> {
    if is_protected_remove_path(&path) {
        return Err("err.fs.protected".into());
    }
    let s = session(&ssh, &st, &conn_id).await?;
    let err = |e| session_err(&st, &conn_id, &s, e);
    if !s.symlink_metadata(&path).await.map_err(err)?.is_dir() {
        return s.remove_file(path).await.map_err(err);
    }
    if !recursive {
        if s.read_dir(&path).await.map_err(err)?.next().is_some() {
            return Err("err.fs.notEmpty".into());
        }
        return s.remove_dir(path).await.map_err(err);
    }
    // Klasörler genişlik öncelikli toplanır; ters sırada silmek çocukları ebeveynlerden önce siler.
    let mut dirs = vec![path];
    let mut i = 0;
    let mut touched = 0usize;
    while let Some(dir) = dirs.get(i).cloned() {
        i += 1;
        for e in s.read_dir(&dir).await.map_err(err)? {
            let name = e.file_name();
            // UTF-8 olmayan (kayıplı çözülmüş) adlar silme işlemini yarıda kesmesin.
            if name.contains('\u{fffd}') {
                continue;
            }
            touched += 1;
            if touched > MAX_RECURSIVE_ENTRIES {
                return Err("err.sftp.tooBig".into());
            }
            let p = join(&dir, &name);
            if real_type(&s, &p, e.file_type()).await? == FileType::Dir {
                dirs.push(p);
            } else {
                s.remove_file(p).await.map_err(err)?;
            }
        }
    }
    for d in dirs.iter().rev() {
        s.remove_dir(d.as_str()).await.map_err(err)?;
    }
    Ok(())
}

const MAX_RECURSIVE_ENTRIES: usize = 100_000;

async fn apply_metadata_recursive(
    st: &SftpState,
    conn_id: &str,
    s: &Arc<SftpSession>,
    path: String,
    attrs: FileAttributes,
    recursive: bool,
) -> CmdResult<()> {
    let err = |e| session_err(st, conn_id, s, e);
    if !recursive {
        return s.set_metadata(path, attrs).await.map_err(err);
    }
    if is_protected_remove_path(&path) {
        return Err("err.fs.protected".into());
    }
    if !s.symlink_metadata(&path).await.map_err(err)?.is_dir() {
        return s.set_metadata(path, attrs).await.map_err(err);
    }
    // Klasörler en sonda, en derinden köke doğru değiştirilir: x/r iznini kaldıran mod (0644)
    // gezinme bitmeden alt klasörlere erişimi kesmesin.
    let mut dirs = vec![path];
    let mut i = 0usize;
    let mut touched = 1usize;
    while let Some(dir) = dirs.get(i).cloned() {
        i += 1;
        // Gezinme için sahibine geçici rwx (son geçişte tam mod konur): OpenSSH, x izni olmayan
        // klasörde girdileri hata vermeden listeden düşürür.
        if let Some(m) = attrs.permissions {
            let open = FileAttributes {
                permissions: Some(m | 0o700),
                ..Default::default()
            };
            s.set_metadata(&dir, open).await.map_err(err)?;
        }
        let entries = s.read_dir(&dir).await.map_err(err)?;
        for e in entries {
            let name = e.file_name();
            if name.contains('\u{fffd}') {
                continue;
            }
            touched += 1;
            if touched > MAX_RECURSIVE_ENTRIES {
                return Err("err.sftp.tooBig".into());
            }
            let p = join(&dir, &name);
            let ft = real_type(s, &p, e.file_type()).await?;
            match ft {
                FileType::Symlink => {}
                FileType::Dir => dirs.push(p),
                _ => s.set_metadata(&p, attrs.clone()).await.map_err(err)?,
            }
        }
    }
    for d in dirs.iter().rev() {
        s.set_metadata(d.as_str(), attrs.clone())
            .await
            .map_err(err)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn sftp_chmod(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
    mode: u32,
    recursive: Option<bool>,
) -> CmdResult<()> {
    let attrs = FileAttributes {
        permissions: Some(mode & 0o7777),
        ..Default::default()
    };
    let s = session(&ssh, &st, &conn_id).await?;
    apply_metadata_recursive(&st, &conn_id, &s, path, attrs, recursive.unwrap_or(false)).await
}

#[tauri::command]
pub async fn sftp_chown(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
    uid: Option<u32>,
    gid: Option<u32>,
    recursive: Option<bool>,
) -> CmdResult<()> {
    if uid.is_none() && gid.is_none() {
        return Ok(());
    }
    let attrs = FileAttributes {
        uid,
        gid,
        ..Default::default()
    };
    let s = session(&ssh, &st, &conn_id).await?;
    apply_metadata_recursive(&st, &conn_id, &s, path, attrs, recursive.unwrap_or(false)).await
}

#[tauri::command]
pub async fn sftp_readlink(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
) -> CmdResult<String> {
    let s = session(&ssh, &st, &conn_id).await?;
    s.read_link(&path)
        .await
        .map_err(|e| session_err(&st, &conn_id, &s, e))
}

#[tauri::command]
pub async fn sftp_symlink(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    target: String,
    link_path: String,
) -> CmdResult<()> {
    if target.is_empty() || target.contains('\0') || !remote_abs(&link_path) {
        return Err("err.fs.invalidPath".into());
    }
    let s = session(&ssh, &st, &conn_id).await?;
    s.symlink(target, link_path)
        .await
        .map_err(|e| session_err(&st, &conn_id, &s, e))
}

#[tauri::command]
pub async fn sftp_read_text(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
) -> CmdResult<String> {
    let s = session(&ssh, &st, &conn_id).await?;
    let buf = read_bytes_capped_session(&st, &conn_id, &s, &path).await?;
    if buf.contains(&0) {
        return Err("err.sftp.notText".into());
    }
    String::from_utf8(buf).map_err(|_| "err.sftp.notText".to_string())
}

async fn read_bytes_capped_session(
    st: &SftpState,
    conn_id: &str,
    s: &Arc<SftpSession>,
    path: &str,
) -> CmdResult<Vec<u8>> {
    let too_big = || "err.sftp.tooBig".to_string();
    if s.metadata(path)
        .await
        .map_err(|e| session_err(st, conn_id, s, e))?
        .len()
        > TEXT_LIMIT
    {
        return Err(too_big());
    }
    let mut buf = Vec::new();
    let file = s
        .open(path)
        .await
        .map_err(|e| session_err(st, conn_id, s, e))?;
    file.take(TEXT_LIMIT + 1)
        .read_to_end(&mut buf)
        .await
        .map_err(|e| {
            evict_session(st, conn_id, s);
            io_err(e)
        })?;
    if buf.len() as u64 > TEXT_LIMIT {
        return Err(too_big());
    }
    Ok(buf)
}

async fn read_bytes_capped(s: &SftpSession, path: &str) -> CmdResult<Vec<u8>> {
    let too_big = || "err.sftp.tooBig".to_string();
    if s.metadata(path).await.map_err(sftp_err)?.len() > TEXT_LIMIT {
        return Err(too_big());
    }
    let mut buf = Vec::new();
    let file = s.open(path).await.map_err(sftp_err)?;
    file.take(TEXT_LIMIT + 1)
        .read_to_end(&mut buf)
        .await
        .map_err(io_err)?;
    if buf.len() as u64 > TEXT_LIMIT {
        return Err(too_big());
    }
    Ok(buf)
}

pub(crate) async fn read_text(s: &SftpSession, path: &str) -> CmdResult<String> {
    let buf = read_bytes_capped(s, path).await?;
    String::from_utf8(buf).map_err(|_| "err.sftp.notText".to_string())
}

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = chunk.get(1).copied().map(u32::from).unwrap_or(0);
        let b2 = chunk.get(2).copied().map(u32::from).unwrap_or(0);
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

#[tauri::command]
pub async fn sftp_read_bytes(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
) -> CmdResult<String> {
    let s = session(&ssh, &st, &conn_id).await?;
    let buf = read_bytes_capped_session(&st, &conn_id, &s, &path).await?;
    Ok(encode_base64(&buf))
}

/// Uzak komutlara giden yollar mutlak olmalı: "-" ile başlayan yol find/tar seçeneği olarak yorumlanmasın
fn remote_abs(p: &str) -> bool {
    p.starts_with('/') && !p.contains(['\0', '\n', '\r'])
}

fn shell_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for ch in s.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

async fn run_ssh_exec(
    ssh: &SshState,
    conn_id: &str,
    cmd: &str,
    timeout: Duration,
    max_stdout: usize,
) -> CmdResult<(Vec<u8>, Vec<u8>, Option<u32>)> {
    let handle = ssh.handle(conn_id)?;
    let mut ch = handle
        .channel_open_session()
        .await
        .map_err(|e| crate::err!("err.ssh.channel", error = e))?;
    let wrapped = format!("sh -c {}", shell_quote(cmd));
    if let Err(e) = ch.exec(true, wrapped).await {
        let _ = ch.close().await;
        return Err(crate::err!("err.sftp.error", error = e));
    }

    let res = tokio::time::timeout(timeout, async {
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let mut exit_code: Option<u32> = None;
        while let Some(msg) = ch.wait().await {
            match msg {
                ChannelMsg::Data { data } => {
                    let remain = max_stdout.saturating_sub(stdout.len());
                    if remain > 0 {
                        let take = remain.min(data.len());
                        stdout.extend_from_slice(&data[..take]);
                    }
                }
                ChannelMsg::ExtendedData { data, .. } if stderr.len() < 4096 => {
                    let remain = 4096 - stderr.len();
                    let take = remain.min(data.len());
                    stderr.extend_from_slice(&data[..take]);
                }
                ChannelMsg::ExitStatus { exit_status } => exit_code = Some(exit_status),
                ChannelMsg::Failure => return Err("err.sftp.error".to_string()),
                // exit-status çoğu sunucuda EOF'tan sonra gelir: kanal kapanana kadar okunur
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        Ok((stdout, stderr, exit_code))
    })
    .await;
    let _ = ch.close().await;
    res.map_err(|_| "err.sftp.timeout".to_string())?
}

fn check_exec_status(exit_code: Option<u32>, stderr: &[u8]) -> CmdResult<()> {
    match exit_code {
        Some(0) => Ok(()),
        Some(code) => {
            let detail = String::from_utf8_lossy(stderr).trim().to_string();
            let err = if detail.is_empty() {
                format!("exit {code}")
            } else {
                detail
            };
            Err(crate::err!("err.sftp.error", error = err))
        }
        None => Err("err.sftp.error".into()),
    }
}

#[tauri::command]
pub async fn ssh_remote_find(
    ssh: State<'_, SshState>,
    conn_id: String,
    dir: String,
    query: String,
) -> CmdResult<Vec<String>> {
    let dir = dir.trim();
    let query = query.trim();
    if !remote_abs(dir) {
        return Err("err.fs.invalidPath".into());
    }
    if query.is_empty() || query.contains(['\0', '\n', '\r']) {
        return Err("err.fs.invalidPath".into());
    }
    let escaped_query: String = query
        .chars()
        .flat_map(|c| match c {
            '\\' | '*' | '?' | '[' | ']' => vec!['\\', c],
            _ => vec![c],
        })
        .collect();
    let pattern = format!("*{escaped_query}*");
    let cmd = format!(
        "find {} -maxdepth 5 -iname {} 2>/dev/null | head -n 100",
        shell_quote(dir),
        shell_quote(&pattern)
    );
    let (stdout, _, _) =
        run_ssh_exec(&ssh, &conn_id, &cmd, Duration::from_secs(20), 256 * 1024).await?;
    let text = String::from_utf8_lossy(&stdout);
    Ok(text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .take(100)
        .map(ToString::to_string)
        .collect())
}

#[tauri::command]
pub async fn ssh_remote_archive(
    ssh: State<'_, SshState>,
    conn_id: String,
    dir: String,
    names: Vec<String>,
    archive_name: String,
) -> CmdResult<()> {
    let dir = dir.trim();
    if !remote_abs(dir) {
        return Err("err.fs.invalidPath".into());
    }
    if names.is_empty() || !names.iter().all(|n| safe_name(n)) || !safe_name(&archive_name) {
        return Err("err.fs.invalidPath".into());
    }
    let quoted_names: Vec<String> = names.iter().map(|n| shell_quote(n)).collect();
    let cmd = if archive_name.to_ascii_lowercase().ends_with(".zip") {
        format!(
            "cd {} && zip -rq {} -- {}",
            shell_quote(dir),
            // "./" öneki: "-" ile başlayan arşiv adı zip seçeneği sayılmasın
            shell_quote(&format!("./{archive_name}")),
            quoted_names.join(" ")
        )
    } else {
        let dest = join(dir, &archive_name);
        format!(
            "tar -c{}f {} -C {} -- {}",
            tar_compress_flag(&archive_name),
            shell_quote(&dest),
            shell_quote(dir),
            quoted_names.join(" ")
        )
    };
    let (_, stderr, exit_code) =
        run_ssh_exec(&ssh, &conn_id, &cmd, Duration::from_secs(120), 16 * 1024).await?;
    check_exec_status(exit_code, &stderr)
}

/// Arşiv uzantısına göre tar sıkıştırma bayrağı (`.tar` sıkıştırmasız; bilinmeyen uzantı gzip).
fn tar_compress_flag(name: &str) -> &'static str {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".tar") {
        ""
    } else if lower.ends_with(".tar.xz") || lower.ends_with(".txz") {
        "J"
    } else if lower.ends_with(".tar.bz2") || lower.ends_with(".tbz2") {
        "j"
    } else {
        "z"
    }
}

#[tauri::command]
pub async fn ssh_remote_extract(
    ssh: State<'_, SshState>,
    conn_id: String,
    archive_path: String,
    dest_dir: String,
) -> CmdResult<()> {
    let archive_path = archive_path.trim();
    let dest_dir = dest_dir.trim();
    if !remote_abs(archive_path) || !remote_abs(dest_dir) {
        return Err("err.fs.invalidPath".into());
    }
    let lower = archive_path.to_ascii_lowercase();
    let (list_cmd, cmd) = if lower.ends_with(".zip") {
        (
            format!("zipinfo -1 {}", shell_quote(archive_path)),
            format!(
                "unzip -oq {} -d {}",
                shell_quote(archive_path),
                shell_quote(dest_dir)
            ),
        )
    } else if lower.ends_with(".tar")
        || lower.ends_with(".tar.gz")
        || lower.ends_with(".tgz")
        || lower.ends_with(".tar.bz2")
        || lower.ends_with(".tbz2")
        || lower.ends_with(".tar.xz")
        || lower.ends_with(".txz")
    {
        (
            format!("tar -tf {}", shell_quote(archive_path)),
            format!(
                "tar -xf {} -C {}",
                shell_quote(archive_path),
                shell_quote(dest_dir)
            ),
        )
    } else {
        return Err("err.sftp.unsupportedArchive".into());
    };
    // Zip Slip / Tar Path Traversal koruması: mutlak veya `..` bileşenli girdiler reddedilir.
    let (list_out, _, list_code) = run_ssh_exec(
        &ssh,
        &conn_id,
        &list_cmd,
        Duration::from_secs(30),
        2 * 1024 * 1024,
    )
    .await?;
    if list_code == Some(0) {
        let listing = String::from_utf8_lossy(&list_out);
        for entry in listing.lines() {
            let trimmed = entry.trim();
            if trimmed.starts_with('/')
                || trimmed.starts_with('\\')
                || trimmed.split(['/', '\\']).any(|seg| seg == "..")
            {
                return Err("err.fs.invalidPath".into());
            }
        }
    }
    let (_, stderr, exit_code) =
        run_ssh_exec(&ssh, &conn_id, &cmd, Duration::from_secs(120), 16 * 1024).await?;
    check_exec_status(exit_code, &stderr)
}

#[tauri::command]
pub async fn sftp_write_text(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
    content: String,
    expected_baseline: Option<String>,
) -> CmdResult<()> {
    let s = session(&ssh, &st, &conn_id).await?;
    let res = if let Some(ref baseline) = expected_baseline {
        let (target, _) = write_target(&s, &path).await?;
        write_reviewed_text(&s, &path, &target, baseline, &content).await
    } else {
        write_file(&s, path, content.as_bytes()).await
    };
    res.inspect_err(|e| {
        if !matches!(
            e.split_once('|').map(|(k, _)| k).unwrap_or(e.as_str()),
            "err.fs.targetIsDir" | "err.fs.denied" | "err.fs.notFound" | "err.editor.conflict"
        ) {
            evict_session(&st, &conn_id, &s);
        }
    })
}

pub(crate) async fn write_file(s: &SftpSession, path: String, data: &[u8]) -> CmdResult<()> {
    write_via_temp(s, &path, &mut &data[..], None, None).await
}

pub(crate) async fn write_stream<R: AsyncRead + Unpin>(
    s: &SftpSession,
    path: &str,
    src: &mut R,
    limit: u64,
) -> CmdResult<()> {
    write_via_temp(s, path, src, None, Some(limit)).await
}

pub(crate) async fn write_reviewed_text(
    s: &SftpSession,
    path: &str,
    target: &str,
    baseline: &str,
    draft: &str,
) -> CmdResult<()> {
    write_via_temp(
        s,
        path,
        &mut draft.as_bytes(),
        Some((target, baseline)),
        None,
    )
    .await
}

#[derive(Clone, Copy, Default)]
struct TargetMeta {
    existed: bool,
    perms: Option<u32>,
    uid: Option<u32>,
    gid: Option<u32>,
}

/// Yazma hedefi: sembolik bağsa gösterdiği dosya, mevcutsa izin ve sahip (klasör reddedilir).
/// Yalnızca NoSuchFile hatası "yeni dosya" sayılır; izin/zaman aşımı hataları yutulmaz.
async fn write_target(s: &SftpSession, path: &str) -> CmdResult<(String, TargetMeta)> {
    match s.metadata(path).await {
        // Klasörün üzerine taşımada yedekleme adımı klasörü gizli bir ada çevirirdi.
        Ok(m) if m.is_dir() => Err(crate::err!("err.fs.targetIsDir", path = path)),
        Ok(m) => Ok((
            s.canonicalize(path).await.map_err(sftp_err)?,
            TargetMeta {
                existed: true,
                perms: m.permissions.map(|p| p & 0o7777),
                uid: m.uid,
                gid: m.gid,
            },
        )),
        Err(SftpError::Status(st)) if st.status_code == StatusCode::NoSuchFile => {
            // Kırık sembolik bağın yerine düz dosya yazılmasın.
            if s.symlink_metadata(path).await.is_ok_and(|m| m.is_symlink()) {
                return Err("err.fs.notFound".into());
            }
            Ok((path.to_string(), TargetMeta::default()))
        }
        Err(e) => Err(sftp_err(e)),
    }
}

/// Yerel dosya izin bitleri (Unix'te 0o777 maskeli; Windows'ta None).
fn local_file_perms(meta: &std::fs::Metadata) -> Option<u32> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        Some(meta.permissions().mode() & 0o777)
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        None
    }
}

/// Uzak dosya izin bitlerini indirilen yerel dosyaya uygular (Unix).
fn apply_local_perms(file: &std::fs::File, perms: Option<u32>) {
    #[cfg(unix)]
    if let Some(mode) = perms {
        use std::os::unix::fs::PermissionsExt;
        let _ = file.set_permissions(std::fs::Permissions::from_mode(mode & 0o777));
    }
    #[cfg(not(unix))]
    {
        let _ = (file, perms);
    }
}

/// Kaldığı yerden sürdürmede boyut yanında mtime da uyuşuyorsa "aynı dosya" sayılır.
fn same_mtime(local_secs: Option<u32>, remote_secs: Option<u32>) -> bool {
    match (local_secs, remote_secs) {
        (Some(a), Some(b)) => a.abs_diff(b) <= 2,
        _ => false,
    }
}

/// Hedefle aynı klasörde `<önek><ad><sonek>` yolu.
fn sibling(target: &str, prefix: &str, suffix: &str) -> String {
    let (dir, name) = target.rsplit_once('/').unwrap_or(("", target));
    let file = format!("{prefix}{name}{suffix}");
    if target.contains('/') {
        join(if dir.is_empty() { "/" } else { dir }, &file)
    } else {
        file
    }
}

/// Dosyayı aynı klasörde geçici adla yazıp hedefin üzerine taşır: yarıda kalan yazma (hata, iptal, kopma)
/// mevcut dosyayı bozmaz. Sembolik bağ ise gösterdiği dosya güncellenir; mevcut izinler korunur.
async fn write_via_temp<R: AsyncRead + Unpin>(
    s: &SftpSession,
    path: &str,
    src: &mut R,
    expected: Option<(&str, &str)>,
    limit: Option<u64>,
) -> CmdResult<()> {
    let (target, meta) = write_target(s, path).await?;
    if expected.is_some_and(|(original_target, _)| original_target != target) {
        return Err("err.editor.conflict".into());
    }
    let tmp = sibling(
        &target,
        ".",
        &format!(
            ".xaxa-{}.tmp",
            &uuid::Uuid::new_v4().simple().to_string()[..8]
        ),
    );

    let attrs = FileAttributes {
        permissions: meta.perms,
        ..Default::default()
    };
    let tmp_open = s
        .open_with_flags_and_attributes(
            tmp.as_str(),
            OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
            attrs.clone(),
        )
        .await;

    let mut f = match tmp_open {
        Ok(f) => f,
        // Tam içeriği bellekte bulunan metinlerde klasöre yazma izni yoksa yerinde yazmaya izin ver.
        Err(SftpError::Status(st))
            if limit.is_none()
                && meta.existed
                && st.status_code == StatusCode::PermissionDenied =>
        {
            if let Some((_, baseline)) = expected
                && (s.canonicalize(path).await.map_err(sftp_err)? != target
                    || read_text(s, &target).await? != baseline)
            {
                return Err("err.editor.conflict".into());
            }
            let mut direct = s
                .open_with_flags(target.as_str(), OpenFlags::WRITE | OpenFlags::TRUNCATE)
                .await
                .map_err(sftp_err)?;
            tokio::io::copy(src, &mut direct).await.map_err(io_err)?;
            direct.shutdown().await.map_err(io_err)?;
            return Ok(());
        }
        Err(e) => return Err(sftp_err(e)),
    };

    let result = async {
        if let Some(limit) = limit {
            let bytes = tokio::io::copy(&mut src.take(limit.saturating_add(1)), &mut f)
                .await
                .map_err(io_err)?;
            if bytes > limit {
                return Err("err.editor.tooBig".into());
            }
        } else {
            tokio::io::copy(src, &mut f).await.map_err(io_err)?;
        }
        f.shutdown().await.map_err(io_err)?;
        if meta.perms.is_some() {
            // umask izinleri kısmış olabilir; SETSTAT desteklemeyen sunucularda (Windows/FAT) yazım düşmesin.
            let _ = s.set_metadata(tmp.as_str(), attrs).await;
        }
        if meta.uid.is_some() || meta.gid.is_some() {
            // root olarak başka kullanıcıya ait dosya düzenlenirken sahip (uid/gid) korunur.
            let _ = s
                .set_metadata(
                    tmp.as_str(),
                    FileAttributes {
                        uid: meta.uid,
                        gid: meta.gid,
                        ..Default::default()
                    },
                )
                .await;
        }
        if let Some((_, baseline)) = expected
            && (s.canonicalize(path).await.map_err(sftp_err)? != target
                || read_text(s, &target).await? != baseline)
        {
            return Err("err.editor.conflict".into());
        }
        replace(s, &tmp, &target).await
    }
    .await;
    if result.is_err() {
        let _ = f.shutdown().await;
        let _ = s.remove_file(tmp.as_str()).await;
    }
    result
}

async fn replace(s: &SftpSession, tmp: &str, target: &str) -> CmdResult<()> {
    if s.posix_rename(tmp, target).await.map_err(sftp_err)? || s.rename(tmp, target).await.is_ok() {
        return Ok(());
    }
    // SFTPv3 rename üzerine yazamaz: orijinal yedeğe alınır, başarısızlıkta geri konur.
    let backup = format!("{tmp}.orig");
    s.rename(target, backup.as_str()).await.map_err(sftp_err)?;
    if let Err(e) = s.rename(tmp, target).await {
        let _ = s.rename(backup.as_str(), target).await;
        return Err(sftp_err(e));
    }
    let _ = s.remove_file(backup).await;
    Ok(())
}

/// Parçanın izin, sahip ve zamanı tek SETSTAT ile (dosya başına bir tur yerine üç); sunucu birleşik isteği
/// reddederse her öznitelik eskisi gibi ayrı ayrı denenir. Hiçbiri aktarımı düşürmez (Windows/FAT sunucular).
async fn set_part_attrs(s: &SftpSession, part: &str, meta: &TargetMeta, mtime: Option<u32>) {
    let all = FileAttributes {
        permissions: meta.perms,
        uid: meta.uid,
        gid: meta.gid,
        atime: mtime,
        mtime,
        ..Default::default()
    };
    if all.permissions.is_none() && all.uid.is_none() && all.gid.is_none() && mtime.is_none() {
        return;
    }
    if s.set_metadata(part, all).await.is_ok() {
        return;
    }
    if meta.perms.is_some() {
        let attrs = FileAttributes {
            permissions: meta.perms,
            ..Default::default()
        };
        let _ = s.set_metadata(part, attrs).await;
    }
    if meta.uid.is_some() || meta.gid.is_some() {
        let attrs = FileAttributes {
            uid: meta.uid,
            gid: meta.gid,
            ..Default::default()
        };
        let _ = s.set_metadata(part, attrs).await;
    }
    if mtime.is_some() {
        let attrs = FileAttributes {
            atime: mtime,
            mtime,
            ..Default::default()
        };
        let _ = s.set_metadata(part, attrs).await;
    }
}

// ---------- aktarımlar ----------

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct TransferProgress<'a> {
    transfer_id: &'a str,
    done: u64,
    total: u64,
    current: &'a str,
}

/// Klasör taranırken bulunan dosya sayısı (toplam boyut henüz bilinmez).
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ScanProgress<'a> {
    transfer_id: &'a str,
    files: usize,
}

/// Klasör aktarımında hedefte aynı adlı dosya varken uygulanacak kural ("sor" yanıtı da buraya iner).
#[derive(Deserialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum FolderPolicy {
    Overwrite,
    Skip,
    Newer,
}

impl FolderPolicy {
    /// `dst`: hedef yoksa None, varsa değiştirilme zamanı. true: dosya aktarılır.
    fn writes(self, src_mtime: Option<u32>, dst: Option<Option<u32>>) -> bool {
        let Some(dst_mtime) = dst else {
            return true;
        };
        match self {
            Self::Overwrite => true,
            Self::Skip => false,
            Self::Newer => matches!((src_mtime, dst_mtime), (Some(s), Some(d)) if s > d),
        }
    }
}

struct Progress<'a> {
    app: &'a AppHandle,
    id: &'a str,
    state: Arc<AtomicU8>,
    limit: &'a Limiter,
    total: u64,
    done: u64,
    last: Instant,
}

impl Progress<'_> {
    fn emit(&self, current: &str) {
        let p = TransferProgress {
            transfer_id: self.id,
            done: self.done,
            total: self.total,
            current,
        };
        let _ = self.app.emit("transfer-progress", p);
    }

    fn scanned(&mut self, files: usize) {
        if self.last.elapsed() >= Duration::from_millis(100) {
            self.last = Instant::now();
            let p = ScanProgress {
                transfer_id: self.id,
                files,
            };
            let _ = self.app.emit("transfer-scan", p);
        }
    }

    fn check(&self) -> CmdResult<()> {
        match self.state.load(Ordering::Relaxed) {
            RUN => Ok(()),
            CANCEL => Err(CANCELLED.into()),
            _ => Err(PAUSED.into()),
        }
    }

    fn add(&mut self, n: usize, current: &str) -> CmdResult<()> {
        self.done += n as u64;
        if self.last.elapsed() >= Duration::from_millis(100) {
            self.last = Instant::now();
            self.emit(current);
        }
        self.check()
    }
}

fn file_mtime_secs(meta: &std::fs::Metadata) -> Option<u32> {
    meta.modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| u32::try_from(d.as_secs()).ok())
}

fn apply_local_mtime(file: &std::fs::File, mtime: Option<u32>) {
    if let Some(secs) = mtime {
        let _ = file.set_modified(UNIX_EPOCH + Duration::from_secs(u64::from(secs)));
    }
}

fn check_state(state: &AtomicU8) -> CmdResult<()> {
    match state.load(Ordering::Relaxed) {
        RUN => Ok(()),
        CANCEL => Err(CANCELLED.into()),
        _ => Err(PAUSED.into()),
    }
}

fn add_shared_progress(
    app: &AppHandle,
    id: &str,
    done: &AtomicU64,
    last: &Mutex<Instant>,
    total: u64,
    n: u64,
    current: &str,
) {
    let cur = done.fetch_add(n, Ordering::Relaxed) + n;
    let mut guard = last.lock().unwrap();
    if guard.elapsed() >= Duration::from_millis(100) {
        *guard = Instant::now();
        drop(guard);
        let _ = app.emit(
            "transfer-progress",
            TransferProgress {
                transfer_id: id,
                done: cur,
                total,
                current,
            },
        );
    }
}

async fn pump<R, W>(
    src: &mut R,
    dst: &mut W,
    prog: &mut Progress<'_>,
    current: &str,
    part_valid: &mut bool,
) -> CmdResult<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut buf = vec![0u8; CHUNK];
    loop {
        prog.check()?;
        let n = src
            .read(&mut buf[..prog.limit.chunk()])
            .await
            .map_err(io_err)?;
        if n == 0 {
            break;
        }
        prog.limit.take(n, &prog.state).await?;
        write_part(dst, &buf[..n], part_valid).await?;
        prog.add(n, current)?;
    }
    Ok(())
}

async fn write_part<W: AsyncWrite + Unpin>(
    dst: &mut W,
    data: &[u8],
    part_valid: &mut bool,
) -> CmdResult<()> {
    dst.write_all(data).await.map_err(|err| {
        *part_valid = false;
        io_err(err)
    })
}

/// Duraklatma veya okuma hatası sonrası da bekleyen yazılar bitmeden parça kullanılmamalı.
async fn finish_part<W: AsyncWrite + Unpin>(dst: &mut W, part_valid: &mut bool) -> CmdResult<()> {
    dst.shutdown().await.map_err(|err| {
        *part_valid = false;
        io_err(err)
    })
}

/// Aktarım planı: oluşturulacak klasörler ve (kaynak, hedef, boyut) dosyaları.
#[derive(Default)]
struct Plan<S, D> {
    dirs: Vec<D>,
    files: Vec<(S, D, u64)>,
}

impl<S, D> Plan<S, D> {
    fn total(&self) -> u64 {
        self.files.iter().map(|f| f.2).sum()
    }
}

fn require_absolute(p: &str) -> CmdResult<PathBuf> {
    let p = PathBuf::from(p);
    if p.is_absolute() {
        Ok(p)
    } else {
        Err("err.fs.localAbsolute".into())
    }
}

/// Aktarımı durum bayrağıyla kaydeder, çalıştırır ve kaydı siler.
async fn run_transfer<F, Fut>(st: &SftpState, id: &str, f: F) -> CmdResult<()>
where
    F: FnOnce(Arc<AtomicU8>) -> Fut,
    Fut: Future<Output = CmdResult<()>>,
{
    let state = Arc::new(AtomicU8::new(RUN));
    {
        use std::collections::hash_map::Entry;
        let mut transfers = st.transfers.lock().unwrap();
        match transfers.entry(id.to_string()) {
            Entry::Vacant(slot) => slot.insert(state.clone()),
            Entry::Occupied(_) => return Err(crate::err!("err.sftp.error", error = id)),
        };
    }
    let r = f(state).await;
    st.transfers.lock().unwrap().remove(id);
    r
}

// Tauri komutu: bağımlılıklar State olarak enjekte edilir, argümanlar arayüzden gelir.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn sftp_download(
    app: AppHandle,
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    remote_path: String,
    local_path: String,
    transfer_id: String,
    resume: bool,
    policy: Option<FolderPolicy>,
) -> CmdResult<()> {
    let local = require_absolute(&local_path)?;

    // İptal bayrağı planlamadan önce kaydedilir: büyük klasör listelenirken verilen iptal kaybolmaz.
    let id = transfer_id.as_str();
    let limit = &st.down_limit;
    let parts = &st.parts;
    let st = st.inner();
    let conn = conn_id.as_str();
    let r = run_transfer(st, id, |state| async move {
        let s = session(&ssh, st, conn).await?;
        let mut prog = Progress {
            app: &app,
            id,
            state,
            limit,
            total: 0,
            done: 0,
            last: Instant::now(),
        };
        // Seçilen öğe sembolik bağsa izlenir; klasör içindeki bağlar atlanır.
        let mut plan: Plan<String, PathBuf> = Plan::default();
        let meta = s.metadata(&remote_path).await.map_err(|e| session_err(st, conn, &s, e))?;
        if meta.is_dir() {
            let mut queue = vec![(remote_path.clone(), local.clone())];
            while let Some((rdir, ldir)) = queue.pop() {
                prog.check()?;
                plan.dirs.push(ldir.clone());
                let mut seen_lower = std::collections::HashSet::<String>::new();
                for e in s.read_dir(&rdir).await.map_err(|e| session_err(st, conn, &s, e))? {
                    let name = e.file_name();
                    // Klasör indirmede UTF-8 olmayan veya platforma uygunsuz tek bir ad tüm aktarımı düşürmesin.
                    if name.contains('\u{fffd}') || !safe_name(&name) {
                        continue;
                    }
                    // Büyük/küçük harfe duyarsız dosya sistemlerinde (Windows/macOS) çakışan ikinci ad üzerine yazmasın.
                    if cfg!(any(target_os = "windows", target_os = "macos"))
                        && !seen_lower.insert(name.to_lowercase())
                    {
                        continue;
                    }
                    let rp = join(&rdir, &name);
                    match real_type(&s, &rp, e.file_type()).await? {
                        FileType::Dir => queue.push((rp, ldir.join(&name))),
                        FileType::File => {
                            let lp = ldir.join(&name);
                            if let Some(p) = policy.filter(|p| *p != FolderPolicy::Overwrite) {
                                let dst = tokio::fs::metadata(&lp).await.ok();
                                if !p.writes(e.metadata().mtime, dst.map(|m| file_mtime_secs(&m))) {
                                    continue;
                                }
                            }
                            plan.files.push((rp, lp, e.metadata().len()))
                        }
                        _ => {}
                    }
                }
                prog.scanned(plan.files.len());
            }
        } else if meta.file_type() == FileType::Other && meta.permissions.is_some() {
            // FIFO/soket/aygıt okunurken sonsuza dek bekleyebilir.
            return Err("err.fs.invalidPath".into());
        } else {
            plan.files
                .push((remote_path.clone(), local.clone(), meta.len()));
        }
        prog.total = plan.total();

        for d in &plan.dirs {
            tokio::fs::create_dir_all(d).await.map_err(io_err)?;
        }
        let saved_target = parts.lock().unwrap().get(id).and_then(|p| match p {
            Part::Local { target, .. } => Some(target.clone()),
            _ => None,
        });
        let (small_files, seq_files): (Vec<_>, Vec<_>) =
            if plan.files.len() > 1 && limit.rate.load(Ordering::Relaxed) == 0 {
                plan.files.iter().partition(|(_, lp, size)| {
                    *size <= FOLDER_SMALL_MAX && saved_target.as_ref() != Some(lp)
                })
            } else {
                (Vec::new(), plan.files.iter().collect())
            };
        if !small_files.is_empty() {
            let done = Arc::new(AtomicU64::new(prog.done));
            let last = Arc::new(Mutex::new(prog.last));
            let sem = Arc::new(tokio::sync::Semaphore::new(FOLDER_WORKERS));
            let batch_abort = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let mut set = tokio::task::JoinSet::new();
            for (rp, lp, size) in small_files {
                let s = s.clone();
                let app = app.clone();
                let id_owned = id.to_string();
                let state = prog.state.clone();
                let batch_abort = batch_abort.clone();
                let done = done.clone();
                let last = last.clone();
                let sem = sem.clone();
                let total = prog.total;
                let rp = rp.clone();
                let lp = lp.clone();
                let size = *size;
                set.spawn(async move {
                    let _permit = sem.acquire().await.map_err(|_| CANCELLED.to_string())?;
                    if batch_abort.load(Ordering::Relaxed) {
                        return Err(CANCELLED.to_string());
                    }
                    check_state(&state)?;
                    if resume
                        && let Ok(m) = tokio::fs::symlink_metadata(&lp).await
                        && m.is_file()
                        && m.len() == size
                    {
                        let remote_mtime = s.metadata(rp.as_str()).await.ok().and_then(|rm| rm.mtime);
                        if same_mtime(file_mtime_secs(&m), remote_mtime) {
                            let transfers = app.state::<SftpState>();
                            let check = Progress {
                                app: &app,
                                id: &id_owned,
                                state: state.clone(),
                                limit: &transfers.down_limit,
                                total,
                                done: 0,
                                last: Instant::now(),
                            };
                            if completed_contents_match(
                                tokio::fs::File::open(&lp).await.ok(),
                                s.open(rp.as_str()).await.ok(),
                                size, &check, true,
                            ).await? {
                                add_shared_progress(&app, &id_owned, &done, &last, total, size, &rp);
                                return Ok(());
                            }
                        }
                    }
                    let part = lp.with_file_name(format!(".xaxa-{}.part", Uuid::new_v4()));
                    let r = async {
                        let mut src = s.open(rp.as_str()).await.map_err(sftp_err)?;
                        let remote_meta = src.metadata().await.ok();
                        let remote_mtime = remote_meta.as_ref().and_then(|m| m.mtime);
                        let remote_perms = remote_meta.as_ref().and_then(|m| m.permissions);
                        let mut dst = create_part(&part).await.map_err(io_err)?;
                        // Küçük dosya başına 1 MiB sıfırlanmış tampon ayrılmasın (binlerce dosyada belirgin).
                        let mut buf = vec![0u8; (size as usize).clamp(8 * 1024, CHUNK)];
                        loop {
                            if batch_abort.load(Ordering::Relaxed) {
                                return Err(CANCELLED.to_string());
                            }
                            check_state(&state)?;
                            let n = src.read(&mut buf).await.map_err(io_err)?;
                            if n == 0 {
                                break;
                            }
                            dst.write_all(&buf[..n]).await.map_err(io_err)?;
                            add_shared_progress(&app, &id_owned, &done, &last, total, n as u64, &rp);
                        }
                        dst.shutdown().await.map_err(io_err)?;
                        dst.sync_all().await.map_err(io_err)?;
                        let std_dst = dst.into_std().await;
                        apply_local_perms(&std_dst, remote_perms);
                        apply_local_mtime(&std_dst, remote_mtime);
                        drop(std_dst);
                        tokio::fs::rename(&part, &lp).await.map_err(io_err)
                    }
                    .await;
                    if r.is_err() {
                        let _ = tokio::fs::remove_file(&part).await;
                    }
                    r
                });
            }
            let mut first_err: Option<String> = None;
            while let Some(res) = set.join_next().await {
                match res {
                    Ok(Ok(())) => {}
                    Ok(Err(e)) => {
                        if first_err.is_none() {
                            first_err = Some(e);
                            // abort_all yerine işbirlikçi iptal: diğer görevler .part dosyalarını temizleyip çıkar.
                            batch_abort.store(true, Ordering::Relaxed);
                        }
                    }
                    Err(e) if !e.is_cancelled() => {
                        if first_err.is_none() {
                            first_err = Some(e.to_string());
                            batch_abort.store(true, Ordering::Relaxed);
                        }
                    }
                    Err(_) => {}
                }
            }
            prog.done = done.load(Ordering::Relaxed);
            prog.last = *last.lock().unwrap();
            if let Some(e) = first_err {
                return Err(e);
            }
        }
        for (rp, lp, size) in seq_files {
            prog.check()?;
            let saved = {
                let mut saved = parts.lock().unwrap();
                if matches!(saved.get(id), Some(Part::Local { target, .. }) if target == lp) {
                    saved.remove(id)
                } else if resume {
                    let match_key = saved
                        .iter()
                        .find(|(_, p)| matches!(p, Part::Local { target, path, .. } if target == lp && path.is_file()))
                        .map(|(k, _)| k.clone());
                    match_key.and_then(|k| saved.remove(&k))
                } else {
                    None
                }
            };
            // Kayıt değişmediyse diske (tokio işçisinde eşzamanlı) her dosya için yeniden yazılmaz.
            if saved.is_some() {
                st.persist_parts();
            }
            let (part, existed, saved_mtime) = match saved {
                Some(Part::Local { path, src_mtime, .. }) => (path, true, src_mtime),
                _ => {
                    if resume
                        && let Ok(m) = tokio::fs::symlink_metadata(lp).await
                        && m.is_file()
                        && m.len() == *size
                    {
                        let remote_mtime = s.metadata(rp.as_str()).await.ok().and_then(|rm| rm.mtime);
                        if same_mtime(file_mtime_secs(&m), remote_mtime)
                            && completed_contents_match(
                                tokio::fs::File::open(lp).await.ok(), s.open(rp.as_str()).await.ok(),
                                *size, &prog, true,
                            ).await?
                        {
                            prog.done += *size;
                            prog.emit(rp);
                            continue;
                        }
                    }
                    (
                        lp.with_file_name(format!(".xaxa-{}.part", uuid::Uuid::new_v4())),
                        false,
                        None,
                    )
                }
            };
            let mut owned = existed;
            let mut part_valid = true;
            let mut part_mtime = None;
            let r = async {
                let mut src = s.open(rp.as_str()).await.map_err(|e| session_err(st, conn, &s, e))?;
                let remote_meta = src.metadata().await.ok();
                let remote_mtime = remote_meta.as_ref().and_then(|m| m.mtime);
                part_mtime = remote_mtime;
                let remote_perms = remote_meta.as_ref().and_then(|m| m.permissions);
                let mut offset = 0;
                let mut dst = if existed {
                    let meta = tokio::fs::symlink_metadata(&part).await.map_err(io_err)?;
                    if !meta.is_file() {
                        return Err("err.fs.invalidPath".into());
                    }
                    if resume
                        && meta.len() <= *size
                        && same_mtime(saved_mtime, remote_mtime)
                        && let Ok(mut file) = tokio::fs::OpenOptions::new()
                            .read(true).write(true).open(&part).await
                        && saved_prefix_matches(&mut file, &mut src, meta.len(), &prog, true).await?
                    {
                        offset = meta.len();
                        file.seek(std::io::SeekFrom::Start(offset)).await.map_err(io_err)?;
                        file
                    } else {
                        tokio::fs::OpenOptions::new()
                            .write(true)
                            .truncate(true)
                            .open(&part)
                            .await
                            .map_err(io_err)?
                    }
                } else {
                    let file = create_part(&part).await.map_err(io_err)?;
                    owned = true;
                    file
                };
                let copy = async {
                    if !existed
                        && resume
                        && let Ok(m) = tokio::fs::symlink_metadata(lp).await
                        && m.is_file()
                        && m.len() > 0
                        && m.len() < *size
                    {
                        let input = tokio::fs::File::open(lp).await.map_err(io_err)?;
                        if let Some(copied) =
                            copy_prefix(input, &mut src, &mut dst, m.len(), &prog, true, &mut part_valid).await?
                        {
                            offset = copied;
                        } else {
                            dst.set_len(0).await.map_err(io_err)?;
                            dst.seek(std::io::SeekFrom::Start(0))
                                .await
                                .map_err(io_err)?;
                        }
                    }
                    src.seek(std::io::SeekFrom::Start(offset))
                        .await
                        .map_err(io_err)?;
                    prog.done += offset;
                    pump(&mut src, &mut dst, &mut prog, rp, &mut part_valid).await
                }
                .await;
                finish_part(&mut dst, &mut part_valid).await?;
                copy?;
                prog.check()?;
                dst.sync_all().await.map_err(io_err)?;
                let std_dst = dst.into_std().await;
                apply_local_perms(&std_dst, remote_perms);
                apply_local_mtime(&std_dst, remote_mtime);
                drop(std_dst);
                tokio::fs::rename(&part, lp).await.map_err(io_err)
            }
            .await;
            if let Err(e) = r {
                // Yalnızca yazıları doğrulanan parça yeniden kullanılabilir.
                if owned {
                    if e == CANCELLED || !part_valid {
                        let _ = tokio::fs::remove_file(&part).await;
                    } else {
                        let prev = parts.lock().unwrap().insert(
                            id.to_string(),
                            Part::Local {
                                target: lp.clone(),
                                path: part.clone(),
                                src_mtime: part_mtime,
                            },
                        );
                        st.persist_parts();
                        if let Some(prev) = prev {
                            cleanup_part(&ssh, st, prev, Some(PartRef::Local(&part))).await;
                        }
                    }
                }
                return Err(e);
            }
        }
        let stale = parts.lock().unwrap().remove(id);
        if let Some(stale) = stale {
            st.persist_parts();
            cleanup_part(&ssh, st, stale, None).await;
        }
        prog.emit(plan.files.last().map_or("", |f| f.0.as_str()));
        Ok(())
    })
    .await;
    evict_if_dead(st, conn, &r).await;
    r
}

// Tauri komutu: bağımlılıklar State olarak enjekte edilir, argümanlar arayüzden gelir.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn sftp_upload(
    app: AppHandle,
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    local_path: String,
    remote_path: String,
    transfer_id: String,
    resume: bool,
    policy: Option<FolderPolicy>,
) -> CmdResult<()> {
    let local = require_absolute(&local_path)?;

    let id = transfer_id.as_str();
    let limit = &st.up_limit;
    let parts = &st.parts;
    let st = st.inner();
    let conn = conn_id.as_str();
    let r = run_transfer(st, id, |state| async move {
        let s = session(&ssh, st, conn).await?;
        let mut prog = Progress {
            app: &app,
            id,
            state,
            limit,
            total: 0,
            done: 0,
            last: Instant::now(),
        };
        let mut plan: Plan<PathBuf, String> = Plan::default();
        let meta = tokio::fs::metadata(&local).await.map_err(io_err)?;
        if meta.is_dir() {
            let mut stack = vec![(local.clone(), remote_path.clone())];
            let policy = policy.filter(|p| *p != FolderPolicy::Overwrite);
            while let Some((ldir, rdir)) = stack.pop() {
                prog.check()?;
                plan.dirs.push(rdir.clone());
                // Hedef klasör tek listeyle okunur (dosya başına stat gidiş-dönüşü yok); yoksa boş.
                let existing: HashMap<String, Option<u32>> = match policy {
                    Some(_) => s.read_dir(rdir.as_str()).await.map_or_else(
                        |_| HashMap::new(),
                        |rd| rd.into_iter().map(|e| (e.file_name(), e.metadata().mtime)).collect(),
                    ),
                    None => HashMap::new(),
                };
                let mut rd = tokio::fs::read_dir(&ldir).await.map_err(io_err)?;
                while let Some(e) = rd.next_entry().await.map_err(io_err)? {
                    let name = e
                        .file_name()
                        .into_string()
                        .map_err(|_| "err.fs.notUtf8".to_string())?;
                    // file_type sembolik bağı izlemez; bağlar atlanır.
                    let ft = e.file_type().await.map_err(io_err)?;
                    if ft.is_dir() {
                        stack.push((e.path(), join(&rdir, &name)));
                    } else if ft.is_file() {
                        let m = e.metadata().await.map_err(io_err)?;
                        if let Some(p) = policy
                            && !p.writes(file_mtime_secs(&m), existing.get(&name).copied())
                        {
                            continue;
                        }
                        plan.files.push((e.path(), join(&rdir, &name), m.len()));
                    }
                }
                prog.scanned(plan.files.len());
            }
        } else if !meta.is_file() {
            // FIFO/soket/aygıt okunurken sonsuza dek bekleyebilir.
            return Err("err.fs.invalidPath".into());
        } else {
            plan.files.push((local.clone(), remote_path.clone(), meta.len()));
        }
        prog.total = plan.total();

        for d in &plan.dirs {
            if let Err(e) = s.create_dir(d.as_str()).await {
                // Zaten var olan klasör sorun değil.
                if !s.metadata(d.as_str()).await.is_ok_and(|m| m.is_dir()) {
                    return Err(sftp_err(e));
                }
            }
        }
        let saved_target = parts.lock().unwrap().get(id).and_then(|p| match p {
            Part::Remote { conn_id, target, .. } if conn_id == conn => Some(target.clone()),
            _ => None,
        });
        let (small_files, seq_files): (Vec<_>, Vec<_>) =
            if plan.files.len() > 1 && limit.rate.load(Ordering::Relaxed) == 0 {
                plan.files.iter().partition(|(_, rp, size)| {
                    *size <= FOLDER_SMALL_MAX && saved_target.as_ref() != Some(rp)
                })
            } else {
                (Vec::new(), plan.files.iter().collect())
            };
        if !small_files.is_empty() {
            let done = Arc::new(AtomicU64::new(prog.done));
            let last = Arc::new(Mutex::new(prog.last));
            let sem = Arc::new(tokio::sync::Semaphore::new(FOLDER_WORKERS));
            let batch_abort = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let mut set = tokio::task::JoinSet::new();
            for (lp, rp, size) in small_files {
                let s = s.clone();
                let app = app.clone();
                let id_owned = id.to_string();
                let state = prog.state.clone();
                let batch_abort = batch_abort.clone();
                let done = done.clone();
                let last = last.clone();
                let sem = sem.clone();
                let total = prog.total;
                let lp = lp.clone();
                let rp = rp.clone();
                let size = *size;
                set.spawn(async move {
                    let _permit = sem.acquire().await.map_err(|_| CANCELLED.to_string())?;
                    if batch_abort.load(Ordering::Relaxed) {
                        return Err(CANCELLED.to_string());
                    }
                    check_state(&state)?;
                    let current = lp.to_string_lossy().into_owned();
                    let (target, mut meta) = write_target(&s, &rp).await?;
                    let local_meta = tokio::fs::metadata(&lp).await.ok();
                    let local_mtime = local_meta.as_ref().and_then(file_mtime_secs);
                    if meta.perms.is_none() {
                        meta.perms = local_meta.as_ref().and_then(local_file_perms);
                    }
                    if resume
                        && let Ok(m) = s.symlink_metadata(&target).await
                        && m.is_regular()
                        && m.len() == size
                        && same_mtime(local_mtime, m.mtime)
                    {
                        let transfers = app.state::<SftpState>();
                        let check = Progress {
                            app: &app,
                            id: &id_owned,
                            state: state.clone(),
                            limit: &transfers.up_limit,
                            total,
                            done: 0,
                            last: Instant::now(),
                        };
                        if completed_contents_match(
                            s.open(target.as_str()).await.ok(),
                            tokio::fs::File::open(&lp).await.ok(),
                            size, &check, false,
                        ).await? {
                            add_shared_progress(&app, &id_owned, &done, &last, total, size, &current);
                            return Ok(());
                        }
                    }
                    let part = sibling(&target, ".xaxa-", &format!("{}.part", Uuid::new_v4()));
                    let attrs = FileAttributes {
                        permissions: meta.perms,
                        ..Default::default()
                    };
                    let r = async {
                        let mut src = tokio::fs::File::open(&lp).await.map_err(io_err)?;
                        let mut dst = s
                            .open_with_flags_and_attributes(
                                part.as_str(),
                                OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
                                attrs.clone(),
                            )
                            .await
                            .map_err(sftp_err)?;
                        // Küçük dosya başına 1 MiB sıfırlanmış tampon ayrılmasın (binlerce dosyada belirgin).
                        let mut buf = vec![0u8; (size as usize).clamp(8 * 1024, CHUNK)];
                        loop {
                            if batch_abort.load(Ordering::Relaxed) {
                                return Err(CANCELLED.to_string());
                            }
                            check_state(&state)?;
                            let n = src.read(&mut buf).await.map_err(io_err)?;
                            if n == 0 {
                                break;
                            }
                            dst.write_all(&buf[..n]).await.map_err(io_err)?;
                            add_shared_progress(&app, &id_owned, &done, &last, total, n as u64, &current);
                        }
                        dst.shutdown().await.map_err(io_err)?;
                        set_part_attrs(&s, &part, &meta, local_mtime).await;
                        replace(&s, &part, &target).await
                    }
                    .await;
                    if r.is_err() {
                        let _ = s.remove_file(part.as_str()).await;
                    }
                    r
                });
            }
            let mut first_err: Option<String> = None;
            while let Some(res) = set.join_next().await {
                match res {
                    Ok(Ok(())) => {}
                    Ok(Err(e)) => {
                        if first_err.is_none() {
                            first_err = Some(e);
                            batch_abort.store(true, Ordering::Relaxed);
                        }
                    }
                    Err(e) if !e.is_cancelled() => {
                        if first_err.is_none() {
                            first_err = Some(e.to_string());
                            batch_abort.store(true, Ordering::Relaxed);
                        }
                    }
                    Err(_) => {}
                }
            }
            prog.done = done.load(Ordering::Relaxed);
            prog.last = *last.lock().unwrap();
            if let Some(e) = first_err {
                return Err(e);
            }
        }
        for (lp, rp, size) in seq_files {
            let current = lp.to_string_lossy();
            prog.check()?;
            let (target, mut meta) = write_target(&s, rp).await?;
            let local_meta = tokio::fs::metadata(lp).await.ok();
            let local_mtime = local_meta.as_ref().and_then(file_mtime_secs);
            if meta.perms.is_none() {
                meta.perms = local_meta.as_ref().and_then(local_file_perms);
            }
            let saved = {
                let mut saved = parts.lock().unwrap();
                // Başka sunucunun aynı yoldaki parçası alınmasın.
                let same = |p: &Part| matches!(p, Part::Remote { conn_id, target: prior, .. } if conn_id == conn && prior == &target);
                if saved.get(id).is_some_and(same) {
                    saved.remove(id)
                } else if resume {
                    let match_key = saved
                        .iter()
                        .find(|(_, p)| same(p))
                        .map(|(k, _)| k.clone());
                    match_key.and_then(|k| saved.remove(&k))
                } else {
                    None
                }
            };
            // Kayıt değişmediyse diske (tokio işçisinde eşzamanlı) her dosya için yeniden yazılmaz.
            if saved.is_some() {
                st.persist_parts();
            }
            let (mut kept, kept_mtime) = match saved {
                Some(Part::Remote { path, src_mtime, .. }) => (Some(path), src_mtime),
                _ => (None, None),
            };
            if kept.is_none()
                && resume
                && let Ok(m) = s.symlink_metadata(&target).await
                && m.is_regular()
                && m.len() == *size
                && same_mtime(local_mtime, m.mtime)
                && completed_contents_match(
                    s.open(target.as_str()).await.ok(), tokio::fs::File::open(lp).await.ok(),
                    *size, &prog, false,
                ).await?
            {
                prog.done += *size;
                prog.emit(&current);
                continue;
            }
            let mut src = tokio::fs::File::open(lp).await.map_err(io_err)?;
            let r = upload_file(&s, &target, meta, &mut src, *size, local_mtime, kept_mtime, resume, &mut prog, &current, &mut kept).await;
            if let Some(path) = kept {
                let prev = parts.lock().unwrap().insert(
                    id.to_string(),
                    Part::Remote {
                        conn_id: conn.to_string(),
                        target,
                        path: path.clone(),
                        src_mtime: local_mtime,
                    },
                );
                st.persist_parts();
                if let Some(prev) = prev {
                    cleanup_part(&ssh, st, prev, Some(PartRef::Remote(conn, &path))).await;
                }
            }
            r?;
        }
        let stale = parts.lock().unwrap().remove(id);
        if let Some(stale) = stale {
            st.persist_parts();
            cleanup_part(&ssh, st, stale, None).await;
        }
        prog.emit(plan.files.last().map_or("", |f| f.1.as_str()));
        Ok(())
    })
    .await;
    evict_if_dead(st, conn, &r).await;
    r
}

async fn plan_remote_copy(
    src_s: &SftpSession,
    src_root: &str,
    dst_root: &str,
) -> CmdResult<Plan<String, String>> {
    let mut plan = Plan {
        dirs: Vec::new(),
        files: Vec::new(),
    };
    // Seçilen kök sembolik bağsa izlenir (indirmeyle aynı); klasör içindeki bağlar atlanır.
    let meta = src_s.metadata(src_root).await.map_err(sftp_err)?;
    if meta.file_type() == FileType::Other && meta.permissions.is_some() {
        return Err("err.fs.invalidPath".into());
    }
    if !meta.is_dir() {
        let size = meta.len();
        plan.files
            .push((src_root.to_string(), dst_root.to_string(), size));
        return Ok(plan);
    }
    plan.dirs.push(dst_root.to_string());
    let mut queue = vec![(src_root.to_string(), dst_root.to_string())];
    let mut i = 0usize;
    while let Some((sr, dr)) = queue.get(i).cloned() {
        i += 1;
        for e in src_s.read_dir(&sr).await.map_err(sftp_err)? {
            let name = e.file_name();
            if name.contains('\u{fffd}') || !safe_name(&name) {
                continue;
            }
            let sp = join(&sr, &name);
            let dp = join(&dr, &name);
            let ft = real_type(src_s, &sp, e.file_type()).await?;
            if ft == FileType::Dir {
                plan.dirs.push(dp.clone());
                queue.push((sp, dp));
            } else if ft == FileType::File {
                let sz = e.metadata().len();
                plan.files.push((sp, dp, sz));
            }
        }
    }
    Ok(plan)
}

/// Sunucudan sunucuya (Remote A -> Remote B) yerel diske yazmadan bellek üzerinden akışlı SFTP kopyalama.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn sftp_remote_copy(
    app: AppHandle,
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    src_conn_id: String,
    src_path: String,
    dst_conn_id: String,
    dst_path: String,
    transfer_id: String,
    resume: bool,
) -> CmdResult<()> {
    if !remote_abs(&src_path) || !remote_abs(&dst_path) {
        return Err("err.fs.invalidPath".into());
    }
    if src_conn_id == dst_conn_id
        && (src_path == dst_path
            || dst_path.starts_with(&format!("{}/", src_path.trim_end_matches('/'))))
    {
        return Err("err.fs.invalidPath".into());
    }
    let st = st.inner();
    let parts = &st.parts;
    let r = run_transfer(st, &transfer_id, |state| async {
        let src_s = session(&ssh, st, &src_conn_id).await?;
        let dst_s = session(&ssh, st, &dst_conn_id).await?;
        if src_conn_id == dst_conn_id && is_self_copy(&src_s, &src_path, &dst_path).await {
            return Err("err.fs.invalidPath".into());
        }
        let plan = plan_remote_copy(&src_s, &src_path, &dst_path).await?;
        for dir in &plan.dirs {
            if let Err(e) = dst_s.create_dir(dir).await {
                // Zaten var olan klasör sorun değil.
                if !dst_s.metadata(dir).await.is_ok_and(|m| m.is_dir()) {
                    return Err(sftp_err(e));
                }
            }
        }
        let mut prog = Progress {
            app: &app,
            id: &transfer_id,
            done: 0,
            total: plan.total(),
            last: Instant::now() - Duration::from_secs(1),
            state,
            limit: &st.up_limit,
        };
        prog.emit(&src_path);
        for (sp, dp, size) in &plan.files {
            prog.check()?;
            let (target, mut meta) = write_target(&dst_s, dp).await?;
            let src_meta = src_s.metadata(sp).await.ok();
            let src_mtime = src_meta.as_ref().and_then(|m| m.mtime);
            if meta.perms.is_none() {
                meta.perms = src_meta.as_ref().and_then(|m| m.permissions.map(|p| p & 0o777));
            }
            let saved = {
                let mut map = parts.lock().unwrap();
                let keep = matches!(
                    map.get(&transfer_id),
                    Some(Part::Remote { conn_id, target: t, .. }) if conn_id == &dst_conn_id && t == &target
                );
                if keep { map.remove(&transfer_id) } else { None }
            };
            if saved.is_some() {
                st.persist_parts();
            }
            let (mut kept, kept_mtime) = match saved {
                Some(Part::Remote { path, src_mtime, .. }) => (Some(path), src_mtime),
                _ => (None, None),
            };
            if kept.is_none()
                && resume
                && let Ok(m) = dst_s.symlink_metadata(&target).await
                && m.is_regular()
                && m.len() == *size
                && same_mtime(src_mtime, m.mtime)
                && completed_contents_match(
                    dst_s.open(target.as_str()).await.ok(), src_s.open(sp).await.ok(),
                    *size, &prog, false,
                ).await?
            {
                prog.done += *size;
                prog.emit(sp);
                continue;
            }
            let mut src_file = src_s.open(sp).await.map_err(|e| session_err(st, &src_conn_id, &src_s, e))?;
            let r = upload_file(&dst_s, &target, meta, &mut src_file, *size, src_mtime, kept_mtime, resume, &mut prog, sp, &mut kept).await;
            if let Some(path) = kept {
                let prev = parts.lock().unwrap().insert(
                    transfer_id.clone(),
                    Part::Remote {
                        conn_id: dst_conn_id.clone(),
                        target,
                        path: path.clone(),
                        src_mtime,
                    },
                );
                st.persist_parts();
                if let Some(prev) = prev {
                    cleanup_part(&ssh, st, prev, Some(PartRef::Remote(&dst_conn_id, &path))).await;
                }
            }
            r?;
        }
        let stale = parts.lock().unwrap().remove(&transfer_id);
        if let Some(stale) = stale {
            st.persist_parts();
            cleanup_part(&ssh, st, stale, None).await;
        }
        prog.emit(plan.files.last().map_or("", |f| f.1.as_str()));
        Ok(())
    })
    .await;
    evict_if_dead(st, &src_conn_id, &r).await;
    evict_if_dead(st, &dst_conn_id, &r).await;
    r
}

/// Aynı sunucuda kaynağın kendisine ya da altına kopyalama: yollar sunucuda çözülerek karşılaştırılır
/// (`/a//b`, sembolik bağ). Hedef henüz yoksa üst klasörü çözülür.
async fn is_self_copy(s: &SftpSession, src: &str, dst: &str) -> bool {
    let Ok(src) = s.canonicalize(src).await else {
        return false;
    };
    let dst = match s.canonicalize(dst).await {
        Ok(d) => d,
        Err(_) => {
            let (parent, name) = dst
                .trim_end_matches('/')
                .rsplit_once('/')
                .unwrap_or(("", dst));
            match s
                .canonicalize(if parent.is_empty() { "/" } else { parent })
                .await
            {
                Ok(p) => join(&p, name),
                Err(_) => return false,
            }
        }
    };
    is_same_or_under(&src, &dst)
}

fn is_same_or_under(src: &str, dst: &str) -> bool {
    let src = src.trim_end_matches('/');
    dst == src || dst.starts_with(&format!("{src}/")) || src.is_empty()
}

/// Hedefin ilk baytlarını kopyalarken hedef dosyayı son değiştirmeye kadar koru.
async fn copy_prefix<R, S, W>(
    mut existing: R,
    source: &mut S,
    dst: &mut W,
    size: u64,
    prog: &Progress<'_>,
    downloading: bool,
    part_valid: &mut bool,
) -> CmdResult<Option<u64>>
where
    R: AsyncRead + Unpin,
    S: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut buf = vec![0; CHUNK];
    let mut expected = vec![0; CHUNK];
    let mut copied = 0;
    while copied < size {
        prog.check()?;
        let chunk = (size - copied).min(prog.limit.chunk() as u64) as usize;
        let n = existing.read(&mut buf[..chunk]).await.map_err(io_err)?;
        if n == 0 {
            return Ok(None);
        }
        if downloading {
            prog.limit.take(n, &prog.state).await?;
        }
        source
            .read_exact(&mut expected[..n])
            .await
            .map_err(io_err)?;
        if buf[..n] != expected[..n] {
            return Ok(None);
        }
        if !downloading {
            prog.limit.take(n, &prog.state).await?;
        }
        write_part(dst, &buf[..n], part_valid).await?;
        copied += n as u64;
    }
    Ok(Some(copied))
}

async fn saved_prefix_matches(
    mut existing: impl AsyncRead + Unpin,
    source: &mut (impl AsyncRead + Unpin),
    size: u64,
    prog: &Progress<'_>,
    downloading: bool,
) -> CmdResult<bool> {
    let mut sink = tokio::io::sink();
    let mut valid = true;
    let matched = copy_prefix(
        &mut existing,
        source,
        &mut sink,
        size,
        prog,
        downloading,
        &mut valid,
    )
    .await?;
    let exact = matched.is_some() && existing.read(&mut [0]).await.map_err(io_err)? == 0;
    prog.check()?;
    Ok(exact)
}

/// Boyut ve zaman damgası eşitliği yalnızca karşılaştırmaya aday dosyaları belirler.
async fn completed_contents_match(
    existing: Option<impl AsyncRead + Unpin>,
    source: Option<impl AsyncRead + Unpin>,
    size: u64,
    prog: &Progress<'_>,
    downloading: bool,
) -> CmdResult<bool> {
    let (Some(existing), Some(mut source)) = (existing, source) else {
        return Ok(false);
    };
    if !saved_prefix_matches(existing, &mut source, size, prog, downloading).await? {
        return Ok(false);
    }
    let equal = source.read(&mut [0]).await.map_err(io_err)? == 0;
    prog.check()?;
    Ok(equal)
}

/// Uzak dosya geçici parçaya yazılır; son değiştirmeye kadar mevcut hedef yerinde kalır.
#[allow(clippy::too_many_arguments)]
async fn upload_file<S: AsyncRead + tokio::io::AsyncSeek + Unpin>(
    s: &SftpSession,
    target: &str,
    meta: TargetMeta,
    src: &mut S,
    size: u64,
    local_mtime: Option<u32>,
    kept_mtime: Option<u32>,
    resume: bool,
    prog: &mut Progress<'_>,
    current: &str,
    kept: &mut Option<String>,
) -> CmdResult<()> {
    let mut existed = kept.is_some();
    let mut part = kept
        .clone()
        .unwrap_or_else(|| sibling(target, ".xaxa-", &format!("{}.part", uuid::Uuid::new_v4())));
    let attrs = FileAttributes {
        permissions: meta.perms,
        ..Default::default()
    };
    let mut part_valid = true;
    let result = async {
        let mut offset = 0;
        let mut f = if existed {
            match s.symlink_metadata(part.as_str()).await {
                Ok(meta) => {
                    if !meta.is_regular() {
                        return Err("err.fs.invalidPath".into());
                    }
                    if resume
                        && meta.len() <= size
                        && same_mtime(kept_mtime, local_mtime)
                        && let Ok(mut f) = s
                            .open_with_flags(part.as_str(), OpenFlags::READ | OpenFlags::WRITE)
                            .await
                        && saved_prefix_matches(&mut f, src, meta.len(), prog, false).await?
                    {
                        offset = meta.len();
                        f.seek(std::io::SeekFrom::Start(offset))
                            .await
                            .map_err(io_err)?;
                        f
                    } else {
                        s.open_with_flags(part.as_str(), OpenFlags::TRUNCATE | OpenFlags::WRITE)
                            .await
                            .map_err(sftp_err)?
                    }
                }
                Err(_) => {
                    // Önceki .part dosyası sunucuda artık yoksa temiz bir geçici parça ile baştan başla.
                    existed = false;
                    part = sibling(target, ".xaxa-", &format!("{}.part", uuid::Uuid::new_v4()));
                    let f = s
                        .open_with_flags_and_attributes(
                            part.as_str(),
                            OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
                            attrs.clone(),
                        )
                        .await
                        .map_err(sftp_err)?;
                    *kept = Some(part.clone());
                    f
                }
            }
        } else {
            let f = s
                .open_with_flags_and_attributes(
                    part.as_str(),
                    OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
                    attrs.clone(),
                )
                .await
                .map_err(sftp_err)?;
            *kept = Some(part.clone());
            f
        };
        let copy = async {
            if !existed
                && resume
                && let Ok(m) = s.symlink_metadata(target).await
                && m.is_regular()
                && !m.is_empty()
                && m.len() < size
            {
                let input = s.open(target).await.map_err(sftp_err)?;
                if let Some(copied) =
                    copy_prefix(input, src, &mut f, m.len(), prog, false, &mut part_valid).await?
                {
                    offset = copied;
                } else {
                    finish_part(&mut f, &mut part_valid).await?;
                    f = s
                        .open_with_flags(part.as_str(), OpenFlags::TRUNCATE | OpenFlags::WRITE)
                        .await
                        .map_err(sftp_err)?;
                }
            }
            src.seek(std::io::SeekFrom::Start(offset))
                .await
                .map_err(io_err)?;
            prog.done += offset;
            pump(src, &mut f, prog, current, &mut part_valid).await
        }
        .await;
        finish_part(&mut f, &mut part_valid).await?;
        copy?;
        prog.check()?;
        set_part_attrs(s, &part, &meta, local_mtime).await;
        replace(s, &part, target).await
    }
    .await;
    match &result {
        Err(e) if e == CANCELLED || !part_valid => {
            if kept.take().is_some() {
                let _ = s.remove_file(part.as_str()).await;
            }
        }
        Ok(()) => *kept = None,
        Err(_) => {}
    }
    result
}

fn set_state(st: &SftpState, id: &str, state: u8) {
    if let Some(c) = st.transfers.lock().unwrap().get(id) {
        c.store(state, Ordering::Relaxed);
    }
}

/// Aktarımı durdurur ve yarım parçayı siler; komut `err.sftp.cancelled` ile döner.
#[tauri::command]
pub fn transfer_cancel(st: State<'_, SftpState>, transfer_id: String) -> CmdResult<()> {
    set_state(&st, &transfer_id, CANCEL);
    Ok(())
}

/// Aktarımı durdurur, yarım parçayı sürdürme için saklar; komut `err.transfer.paused` ile döner.
#[tauri::command]
pub fn transfer_pause(st: State<'_, SftpState>, transfer_id: String) -> CmdResult<()> {
    set_state(&st, &transfer_id, PAUSE);
    Ok(())
}

enum PartRef<'a> {
    Local(&'a Path),
    Remote(&'a str, &'a str),
}

async fn cleanup_part(ssh: &SshState, st: &SftpState, part: Part, keep: Option<PartRef<'_>>) {
    match part {
        Part::Local { path, .. } => {
            if !matches!(keep, Some(PartRef::Local(k)) if k == path.as_path()) {
                let _ = tokio::fs::remove_file(path).await;
            }
        }
        Part::Remote { conn_id, path, .. } => {
            if !matches!(keep, Some(PartRef::Remote(kc, kp)) if kc == conn_id && kp == path)
                && let Ok(s) = session(ssh, st, &conn_id).await
            {
                let _ = s.remove_file(path).await;
            }
        }
    }
}

/// Bağlantı yeniden kurulduğunda eski bağlantıya bağlı uzak yarım parçaları yeni bağlantıya taşır.
#[tauri::command]
pub fn transfer_rebind_conn(
    app: AppHandle,
    st: State<'_, SftpState>,
    edits: State<'_, crate::external_edit::EditState>,
    old_conn_id: String,
    new_conn_id: String,
) -> CmdResult<()> {
    // Bekleyen harici düzenleme incelemeleri de yeni bağlantıya taşınır.
    crate::external_edit::rebind_conn(&app, &edits, &old_conn_id, &new_conn_id);
    let mut parts = st.parts.lock().unwrap();
    for part in parts.values_mut() {
        if let Part::Remote { conn_id, .. } = part
            && *conn_id == old_conn_id
        {
            *conn_id = new_conn_id.clone();
        }
    }
    drop(parts);
    st.persist_parts();
    Ok(())
}

/// Duraklatılmış ya da hatayla bitmiş aktarımın saklanan parçasını siler (kuyruktan kaldırılınca).
#[tauri::command]
pub async fn transfer_discard(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    transfer_id: String,
) -> CmdResult<()> {
    let part = st.parts.lock().unwrap().remove(&transfer_id);
    if let Some(part) = part {
        st.persist_parts();
        cleanup_part(&ssh, &st, part, None).await;
    }
    Ok(())
}

/// Yön başına ortak hız sınırı (bayt/sn, 0 = sınırsız); çalışan aktarımlara hemen uygulanır.
#[tauri::command]
pub fn transfer_set_limits(
    st: State<'_, SftpState>,
    download_bps: u64,
    upload_bps: u64,
) -> CmdResult<()> {
    st.down_limit.set(download_bps);
    st.up_limit.set(upload_bps);
    Ok(())
}

fn drag_root<R: Runtime>(app: &AppHandle<R>) -> CmdResult<PathBuf> {
    app.path()
        .app_cache_dir()
        .map(|p| p.join("drag-out"))
        .map_err(|e| crate::err!("err.editor.cacheDir", error = e))
}

/// Dosya yöneticisi kopyayı bırakmadan sonra da okuyabilir.
pub fn clean_drag_cache<R: Runtime>(app: &AppHandle<R>) {
    let Ok(root) = drag_root(app) else { return };
    tauri::async_runtime::spawn(async move {
        let Ok(mut dirs) = tokio::fs::read_dir(root).await else {
            return;
        };
        while let Ok(Some(entry)) = dirs.next_entry().await {
            if entry
                .file_name()
                .to_str()
                .and_then(|name| Uuid::parse_str(name).ok())
                .is_none()
            {
                continue;
            }
            let Ok(meta) = entry.metadata().await else {
                continue;
            };
            if meta.is_dir()
                && meta
                    .modified()
                    .ok()
                    .and_then(|t| t.elapsed().ok())
                    .is_some_and(|age| age > Duration::from_secs(24 * 60 * 60))
            {
                let _ = tokio::fs::remove_dir_all(entry.path()).await;
            }
        }
    });
}

fn validate_drag_names(names: &[String]) -> CmdResult<()> {
    if names.is_empty() {
        return Err("err.fs.invalidPath".into());
    }
    for name in names {
        if !safe_name(name) {
            return Err(crate::err!("err.fs.unsafeName", name = name));
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn sftp_drag_prepare(
    app: AppHandle,
    id: String,
    names: Vec<String>,
) -> CmdResult<String> {
    validate_drag_names(&names)?;
    let id = Uuid::parse_str(&id).map_err(|_| "err.fs.invalidPath".to_string())?;
    let root = drag_root(&app)?;
    let mut dirs = tokio::fs::DirBuilder::new();
    #[cfg(unix)]
    dirs.mode(0o700);
    dirs.recursive(true).create(&root).await.map_err(io_err)?;
    let root = tokio::fs::canonicalize(root).await.map_err(io_err)?;
    let dir = root.join(id.to_string());
    dirs.recursive(false).create(&dir).await.map_err(io_err)?;
    dir.into_os_string()
        .into_string()
        .map_err(|_| "err.fs.notUtf8".into())
}

async fn drag_paths(root: &Path, id: Uuid, names: Vec<String>) -> CmdResult<Vec<PathBuf>> {
    validate_drag_names(&names)?;
    let dir = tokio::fs::canonicalize(root)
        .await
        .map_err(io_err)?
        .join(id.to_string());
    if tokio::fs::canonicalize(&dir).await.map_err(io_err)? != dir {
        return Err("err.fs.invalidPath".into());
    }
    let mut paths = Vec::with_capacity(names.len());
    for name in names {
        let path = dir.join(name);
        let kind = tokio::fs::symlink_metadata(&path)
            .await
            .map_err(io_err)?
            .file_type();
        if !(kind.is_file() || kind.is_dir())
            || tokio::fs::canonicalize(&path)
                .await
                .map_err(io_err)?
                .parent()
                != Some(dir.as_path())
        {
            return Err("err.fs.invalidPath".into());
        }
        paths.push(path);
    }
    Ok(paths)
}

#[tauri::command]
pub async fn sftp_drag_start(
    app: AppHandle,
    window: Window,
    id: String,
    names: Vec<String>,
) -> CmdResult<()> {
    let id = Uuid::parse_str(&id).map_err(|_| "err.fs.invalidPath".to_string())?;
    let paths = drag_paths(&drag_root(&app)?, id, names).await?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(start_desktop_drag(&window, paths));
    })
    .map_err(|e| crate::err!("err.drag.start", error = e))?;
    rx.await
        .map_err(|e| crate::err!("err.drag.start", error = e))?
}

const DRAG_ICON: &[u8] = include_bytes!("../icons/32x32.png");

#[cfg(not(target_os = "linux"))]
fn start_desktop_drag(window: &Window, paths: Vec<PathBuf>) -> CmdResult<()> {
    drag::start_drag(
        window,
        drag::DragItem::Files(paths),
        drag::Image::Raw(DRAG_ICON.to_vec()),
        |_, _| {},
        drag::Options::default(),
    )
    .map_err(|e| crate::err!("err.drag.start", error = e))
}

#[cfg(target_os = "linux")]
fn start_desktop_drag(window: &Window, paths: Vec<PathBuf>) -> CmdResult<()> {
    use gtk::prelude::*;
    use std::{cell::Cell, rc::Rc};

    // GTK alıcıları dosya adlarını URI olarak okur; boşluk, yüzde ve # kaçışlı olmalı.
    let uris: Vec<_> = paths
        .iter()
        .map(tauri::Url::from_file_path)
        .collect::<Result<_, _>>()
        .map_err(|_| "err.fs.invalidPath".to_string())?;
    let widget = window
        .gtk_window()
        .map_err(|e| crate::err!("err.drag.start", error = e))?;
    let targets = gtk::TargetList::new(&[]);
    targets.add_uri_targets(0);
    let data_handler = widget.connect_drag_data_get(move |_, _, selection, _, _| {
        let uris: Vec<_> = uris.iter().map(tauri::Url::as_str).collect();
        selection.set_uris(&uris);
    });
    let event = gtk::current_event();
    let ctx = widget.drag_begin_with_coordinates(
        &targets,
        gtk::gdk::DragAction::COPY,
        1,
        event.as_ref(),
        -1,
        -1,
    );
    let Some(ctx) = ctx else {
        widget.disconnect(data_handler);
        return Err(crate::err!("err.drag.start", error = "GTK"));
    };
    let end = Rc::new(Cell::new(None));
    let cleanup = end.clone();
    let data_handler = Cell::new(Some(data_handler));
    end.set(Some(widget.connect_drag_end(move |widget, _| {
        if let Some(id) = data_handler.take() {
            widget.disconnect(id);
        }
        if let Some(id) = cleanup.take() {
            widget.disconnect(id);
        }
    })));
    let loader = gtk::gdk_pixbuf::PixbufLoader::new();
    if loader.write(DRAG_ICON).is_ok()
        && loader.close().is_ok()
        && let Some(icon) = loader.pixbuf()
    {
        ctx.drag_set_icon_pixbuf(&icon, 0, 0);
    }
    Ok(())
}

/// e2e testleri için: kayıtlı (sürmekte olan) aktarım sayısı.
#[cfg(all(test, not(target_os = "macos")))]
pub(crate) fn active_transfers(st: &SftpState) -> usize {
    st.transfers.lock().unwrap().len()
}

#[cfg(test)]
mod tests {
    #[test]
    fn remote_abs_rejects_relative_and_option_like_paths() {
        assert!(super::remote_abs("/srv/app"));
        assert!(!super::remote_abs("-delete"));
        assert!(!super::remote_abs("srv"));
        assert!(!super::remote_abs(""));
        assert!(!super::remote_abs("/srv\nrm"));
    }

    use super::*;

    #[tokio::test]
    async fn drag_paths_accept_files_and_directories_in_batch() {
        let cache = tempfile::tempdir().unwrap();
        let id = Uuid::new_v4();
        let dir = cache.path().join(id.to_string());
        std::fs::create_dir(&dir).unwrap();
        let name = "özel # % dosya.txt";
        std::fs::write(dir.join(name), "dosya").unwrap();
        let folder = "örnek klasör";
        std::fs::create_dir(dir.join(folder)).unwrap();
        let paths = drag_paths(cache.path(), id, vec![name.into(), folder.into()])
            .await
            .unwrap();
        assert_eq!(paths[0].file_name().unwrap(), name);
        assert_eq!(paths[1].file_name().unwrap(), folder);
        for invalid in ["../başka", "yok", ".", "a\0b"] {
            assert!(
                drag_paths(cache.path(), id, vec![invalid.into()])
                    .await
                    .is_err()
            );
        }
        #[cfg(unix)]
        {
            for target in [dir.join(name), dir.join(folder)] {
                let link = format!("bağ-{}", target.file_name().unwrap().to_string_lossy());
                std::os::unix::fs::symlink(target, dir.join(&link)).unwrap();
                assert!(drag_paths(cache.path(), id, vec![link]).await.is_err());
            }
        }
    }

    #[test]
    fn names_and_paths() {
        assert!(safe_name("a.txt"));
        for bad in ["", ".", "..", "a/b", "a\\b", "/etc", "a\0b"] {
            assert!(!safe_name(bad), "{bad:?}");
        }
        assert!(!is_windows_unsafe_name("a.txt"));
        for bad in [
            "CON", "prn.txt", "AUX", "nul.log", "COM1", "com9.txt", "LPT1", "lpt9", "CONIN$",
            "CONOUT$", "file.", "file ", "a:b", "a<b", "a|b", "a?b", "a*b",
        ] {
            assert!(is_windows_unsafe_name(bad), "{bad:?}");
        }
        assert_eq!(join("/", "a"), "/a");
        assert_eq!(join("/home/u", "a"), "/home/u/a");
    }

    #[test]
    fn remove_path_protection() {
        for bad in [
            "", "/", "///", ".", "..", "./", "/.", "/..", "/dir/..", "/a/b/..", "a/..", "/a/../b",
            "/a\0b",
        ] {
            assert!(is_protected_remove_path(bad), "{bad:?}");
        }
        for ok in ["/tmp/file", "/home/u/dir", "/dir/.", "file.txt"] {
            assert!(!is_protected_remove_path(ok), "{ok:?}");
        }
    }

    #[tokio::test]
    async fn session_does_not_leak_empty_cell_when_disconnected() {
        let ssh = SshState::default();
        let st = SftpState::default();
        assert!(session(&ssh, &st, "missing").await.is_err());
        assert!(st.sessions.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn cleanup_part_removes_replaced_local_file() {
        let dir = tempfile::tempdir().unwrap();
        let old_part = dir.path().join(".xaxa-old.part");
        let new_part = dir.path().join(".xaxa-new.part");
        std::fs::write(&old_part, "old").unwrap();
        std::fs::write(&new_part, "new").unwrap();
        let ssh = SshState::default();
        let st = SftpState::default();
        cleanup_part(
            &ssh,
            &st,
            Part::Local {
                target: dir.path().join("a.txt"),
                path: old_part.clone(),
                src_mtime: None,
            },
            Some(PartRef::Local(&new_part)),
        )
        .await;
        assert!(!old_part.exists());
        assert!(new_part.exists());
        // Aynı parça yolu korunur.
        cleanup_part(
            &ssh,
            &st,
            Part::Local {
                target: dir.path().join("a.txt"),
                path: new_part.clone(),
                src_mtime: None,
            },
            Some(PartRef::Local(&new_part)),
        )
        .await;
        assert!(new_part.exists());
    }

    #[tokio::test(start_paused = true)]
    async fn limiter_wait_is_interrupted_by_cancel() {
        let lim = Limiter::default();
        lim.set(1);
        let state = Arc::new(AtomicU8::new(RUN));
        // İlk dilim sırayı başlatır, ikincisi ~1024 sn beklemeli; iptal kısa sürede işlenmeli.
        lim.take(1024, &state).await.unwrap();
        let flag = state.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(1)).await;
            flag.store(CANCEL, Ordering::Relaxed);
        });
        let start = tokio::time::Instant::now();
        assert_eq!(lim.take(1024, &state).await, Err(CANCELLED.to_string()));
        assert!(start.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn folder_policy_per_file_decision() {
        use FolderPolicy::*;
        // Hedef yoksa her kural yazar.
        for p in [Overwrite, Skip, Newer] {
            assert!(p.writes(Some(5), None), "{p:?}");
            assert!(p.writes(None, None), "{p:?}");
        }
        assert!(Overwrite.writes(Some(1), Some(Some(9))));
        assert!(!Skip.writes(Some(9), Some(Some(1))));
        // Yalnızca kaynak kesin daha yeniyse; tarih bilinmiyorsa dokunulmaz.
        assert!(Newer.writes(Some(10), Some(Some(9))));
        assert!(!Newer.writes(Some(9), Some(Some(9))));
        assert!(!Newer.writes(Some(8), Some(Some(9))));
        assert!(!Newer.writes(None, Some(Some(9))));
        assert!(!Newer.writes(Some(10), Some(None)));
        let parsed: Vec<FolderPolicy> =
            serde_json::from_str(r#"["overwrite","skip","newer"]"#).unwrap();
        assert_eq!(parsed, [Overwrite, Skip, Newer]);
        assert!(serde_json::from_str::<FolderPolicy>(r#""ask""#).is_err());
    }

    #[test]
    fn tar_flag_matches_extension() {
        assert_eq!(tar_compress_flag("a.tar"), "");
        assert_eq!(tar_compress_flag("a.TAR.XZ"), "J");
        assert_eq!(tar_compress_flag("a.tbz2"), "j");
        assert_eq!(tar_compress_flag("a.tar.gz"), "z");
        assert_eq!(tar_compress_flag("a.tgz"), "z");
    }

    #[test]
    fn self_copy_detection() {
        assert!(is_same_or_under("/a/b", "/a/b"));
        assert!(is_same_or_under("/a/b/", "/a/b/c"));
        assert!(is_same_or_under("/", "/x"));
        assert!(!is_same_or_under("/a/b", "/a/bc"));
    }

    #[test]
    fn old_parts_json_loads_without_mtime() {
        // Eski sürüm kaydı: mtime yok, bu yüzden sürdürülmez (parça baştan yazılır).
        let old = r#"{"t":{"Remote":{"conn_id":"c","target":"/x","path":"/.x.part"}}}"#;
        let map: HashMap<String, Part> = serde_json::from_str(old).unwrap();
        assert!(matches!(
            &map["t"],
            Part::Remote {
                src_mtime: None,
                ..
            }
        ));
        assert!(!same_mtime(None, Some(5)));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn download_part_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join(".xaxa-1.part");
        drop(create_part(&p).await.unwrap());
        assert_eq!(
            std::fs::metadata(&p).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(create_part(&p).await.is_err());
    }

    #[test]
    fn base64_encodes_rfc4648_vectors() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foob"), "Zm9vYg==");
        assert_eq!(encode_base64(b"fooba"), "Zm9vYmE=");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
        assert_eq!(encode_base64(&[0x00, 0xFF, 0x80]), "AP+A");
    }

    #[test]
    fn shell_quote_neutralizes_injection_metachars() {
        assert_eq!(shell_quote("plain"), "'plain'");
        assert_eq!(shell_quote(""), "''");
        assert_eq!(shell_quote("a'b"), "'a'\\''b'");
        assert_eq!(
            shell_quote("$(id); `whoami` | cat"),
            "'$(id); `whoami` | cat'"
        );
        assert_eq!(shell_quote("line1\nrm -rf /"), "'line1\nrm -rf /'");
    }
}
