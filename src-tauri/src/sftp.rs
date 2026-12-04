//! SFTP: bağlantı başına tek oturum (ilk kullanımda açılır), dosya işlemleri ve aktarımlar.
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use russh_sftp::client::SftpSession;
use russh_sftp::client::error::Error as SftpError;
use russh_sftp::protocol::{FileAttributes, FileType, OpenFlags, StatusCode};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::OnceCell;

use crate::ssh::{self, SshState};
use crate::types::{CmdResult, EntryKind, FileEntry};

const TEXT_LIMIT: u64 = 5 * 1024 * 1024;
const CHUNK: usize = 256 * 1024;
const CANCELLED: &str = "err.sftp.cancelled";

#[derive(Default)]
pub struct SftpState {
    sessions: Mutex<HashMap<String, Arc<OnceCell<Arc<SftpSession>>>>>,
    transfers: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

/// ssh.rs bağlantı kapandığında çağırır: bu bağlantıya ait SFTP oturumunu bırakır.
pub fn drop_conn(state: &SftpState, conn_id: &str) {
    state.sessions.lock().unwrap().remove(conn_id);
}

/// Eşzamanlı ilk çağrılar tek oturum oluşturur (OnceCell).
pub(crate) async fn session(ssh: &SshState, st: &SftpState, conn_id: &str) -> CmdResult<Arc<SftpSession>> {
    ssh.handle(conn_id)?;
    let cell = st
        .sessions
        .lock()
        .unwrap()
        .entry(conn_id.to_string())
        .or_default()
        .clone();
    cell.get_or_try_init(|| async {
        let ch = ssh::open_sftp_channel(ssh, conn_id).await?;
        let s = SftpSession::new(ch.into_stream())
            .await
            .map_err(|e| crate::err!("err.sftp.start", error = e))?;
        Ok::<_, String>(Arc::new(s))
    })
    .await
    .cloned()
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

/// Uzak dosya adı tek ve normal bir yol bileşeni olmalı (localPath dışına yazmayı önler).
pub(crate) fn safe_name(name: &str) -> bool {
    let mut c = Path::new(name).components();
    !name.contains(['/', '\\'])
        && !(cfg!(windows) && name.contains(':'))
        && matches!((c.next(), c.next()), (Some(Component::Normal(_)), None))
}

/// readdir'in bildirdiği klasörler lstat ile doğrulanır: sembolik bağlar asla izlenmez.
async fn real_type(s: &SftpSession, path: &str, reported: FileType) -> CmdResult<FileType> {
    if reported.is_dir() {
        Ok(s.symlink_metadata(path).await.map_err(sftp_err)?.file_type())
    } else {
        Ok(reported)
    }
}

#[tauri::command]
pub async fn sftp_home(ssh: State<'_, SshState>, st: State<'_, SftpState>, conn_id: String) -> CmdResult<String> {
    session(&ssh, &st, &conn_id)
        .await?
        .canonicalize(".")
        .await
        .map_err(sftp_err)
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
        .map_err(sftp_err)?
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
    list.sort_by_cached_key(|e| (e.kind != EntryKind::Dir, e.name.to_lowercase()));
    Ok(list)
}

#[tauri::command]
pub async fn sftp_mkdir(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
) -> CmdResult<()> {
    session(&ssh, &st, &conn_id)
        .await?
        .create_dir(path)
        .await
        .map_err(sftp_err)
}

#[tauri::command]
pub async fn sftp_rename(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    from: String,
    to: String,
) -> CmdResult<()> {
    session(&ssh, &st, &conn_id)
        .await?
        .rename(from, to)
        .await
        .map_err(sftp_err)
}

#[tauri::command]
pub async fn sftp_remove(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
    recursive: bool,
) -> CmdResult<()> {
    if matches!(path.trim_end_matches('/'), "" | "." | "..") {
        return Err("err.fs.protected".into());
    }
    let s = session(&ssh, &st, &conn_id).await?;
    if !s.symlink_metadata(&path).await.map_err(sftp_err)?.is_dir() {
        return s.remove_file(path).await.map_err(sftp_err);
    }
    if !recursive {
        if s.read_dir(&path).await.map_err(sftp_err)?.next().is_some() {
            return Err("err.fs.notEmpty".into());
        }
        return s.remove_dir(path).await.map_err(sftp_err);
    }
    // Klasörler genişlik öncelikli toplanır; ters sırada silmek çocukları ebeveynlerden önce siler.
    let mut dirs = vec![path];
    let mut i = 0;
    while let Some(dir) = dirs.get(i).cloned() {
        i += 1;
        for e in s.read_dir(&dir).await.map_err(sftp_err)? {
            let p = join(&dir, &e.file_name());
            if real_type(&s, &p, e.file_type()).await? == FileType::Dir {
                dirs.push(p);
            } else {
                s.remove_file(p).await.map_err(sftp_err)?;
            }
        }
    }
    for d in dirs.iter().rev() {
        s.remove_dir(d.as_str()).await.map_err(sftp_err)?;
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
) -> CmdResult<()> {
    let attrs = FileAttributes {
        permissions: Some(mode & 0o7777),
        ..Default::default()
    };
    session(&ssh, &st, &conn_id)
        .await?
        .set_metadata(path, attrs)
        .await
        .map_err(sftp_err)
}

#[tauri::command]
pub async fn sftp_read_text(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
) -> CmdResult<String> {
    let s = session(&ssh, &st, &conn_id).await?;
    let too_big = || "err.sftp.tooBig".to_string();
    if s.metadata(&path).await.map_err(sftp_err)?.len() > TEXT_LIMIT {
        return Err(too_big());
    }
    let mut buf = Vec::new();
    let file = s.open(path).await.map_err(sftp_err)?;
    file.take(TEXT_LIMIT + 1).read_to_end(&mut buf).await.map_err(io_err)?;
    if buf.len() as u64 > TEXT_LIMIT {
        return Err(too_big());
    }
    String::from_utf8(buf).map_err(|_| "err.sftp.notText".to_string())
}

#[tauri::command]
pub async fn sftp_write_text(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
    content: String,
) -> CmdResult<()> {
    let s = session(&ssh, &st, &conn_id).await?;
    write_file(&s, path, content.as_bytes()).await
}

pub(crate) async fn write_file(s: &SftpSession, path: String, data: &[u8]) -> CmdResult<()> {
    write_via_temp(s, &path, &mut &data[..], None).await
}

/// Dosyayı aynı klasörde geçici adla yazıp hedefin üzerine taşır: yarıda kalan yazma (hata, iptal, kopma)
/// mevcut dosyayı bozmaz. Sembolik bağ ise gösterdiği dosya güncellenir; mevcut izinler korunur.
async fn write_via_temp<R: AsyncRead + Unpin>(
    s: &SftpSession,
    path: &str,
    src: &mut R,
    prog: Option<(&mut Progress<'_>, &str)>,
) -> CmdResult<()> {
    let (target, perms) = match s.metadata(path).await {
        // Klasörün üzerine taşımada yedekleme adımı klasörü gizli bir ada çevirirdi.
        Ok(m) if m.is_dir() => return Err(crate::err!("err.fs.targetIsDir", path = path)),
        Ok(m) => (
            s.canonicalize(path).await.map_err(sftp_err)?,
            m.permissions.map(|p| p & 0o7777),
        ),
        Err(_) => (path.to_string(), None),
    };
    let (dir, name) = target.rsplit_once('/').unwrap_or(("", &target));
    let tmp_name = format!(".{name}.xaxa-{}.tmp", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let tmp = if target.contains('/') {
        join(if dir.is_empty() { "/" } else { dir }, &tmp_name)
    } else {
        tmp_name
    };

    let result = async {
        let attrs = FileAttributes {
            permissions: perms,
            ..Default::default()
        };
        let mut f = s
            .open_with_flags_and_attributes(
                tmp.as_str(),
                OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
                attrs.clone(),
            )
            .await
            .map_err(sftp_err)?;
        match prog {
            Some((prog, current)) => pump(src, &mut f, prog, current).await?,
            None => {
                tokio::io::copy(src, &mut f).await.map_err(io_err)?;
                f.shutdown().await.map_err(io_err)?;
            }
        }
        if perms.is_some() {
            // umask izinleri kısmış olabilir.
            s.set_metadata(tmp.as_str(), attrs).await.map_err(sftp_err)?;
        }
        replace(s, &tmp, &target).await
    }
    .await;
    if result.is_err() {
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

// ---------- aktarımlar ----------

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct TransferProgress<'a> {
    transfer_id: &'a str,
    done: u64,
    total: u64,
    current: &'a str,
}

struct Progress<'a> {
    app: &'a AppHandle,
    id: &'a str,
    cancel: Arc<AtomicBool>,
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

    fn check(&self) -> CmdResult<()> {
        if self.cancel.load(Ordering::Relaxed) {
            Err(CANCELLED.into())
        } else {
            Ok(())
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

async fn pump<R, W>(src: &mut R, dst: &mut W, prog: &mut Progress<'_>, current: &str) -> CmdResult<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut buf = vec![0u8; CHUNK];
    loop {
        prog.check()?;
        let n = src.read(&mut buf).await.map_err(io_err)?;
        if n == 0 {
            break;
        }
        dst.write_all(&buf[..n]).await.map_err(io_err)?;
        prog.add(n, current)?;
    }
    dst.shutdown().await.map_err(io_err)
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

/// Aktarımı iptal bayrağıyla kaydeder, çalıştırır ve kaydı siler.
async fn run_transfer<F, Fut>(st: &SftpState, id: &str, f: F) -> CmdResult<()>
where
    F: FnOnce(Arc<AtomicBool>) -> Fut,
    Fut: Future<Output = CmdResult<()>>,
{
    let cancel = Arc::new(AtomicBool::new(false));
    st.transfers.lock().unwrap().insert(id.to_string(), cancel.clone());
    let r = f(cancel).await;
    st.transfers.lock().unwrap().remove(id);
    r
}

#[tauri::command]
pub async fn sftp_download(
    app: AppHandle,
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    remote_path: String,
    local_path: String,
    transfer_id: String,
) -> CmdResult<()> {
    let local = require_absolute(&local_path)?;
    let s = session(&ssh, &st, &conn_id).await?;

    // İptal bayrağı planlamadan önce kaydedilir: büyük klasör listelenirken verilen iptal kaybolmaz.
    let id = transfer_id.as_str();
    run_transfer(&st, id, |cancel| async move {
        let mut prog = Progress {
            app: &app,
            id,
            cancel,
            total: 0,
            done: 0,
            last: Instant::now(),
        };
        // Seçilen öğe sembolik bağsa izlenir; klasör içindeki bağlar atlanır.
        let mut plan: Plan<String, PathBuf> = Plan::default();
        let meta = s.metadata(&remote_path).await.map_err(sftp_err)?;
        if meta.is_dir() {
            let mut queue = vec![(remote_path.clone(), local.clone())];
            while let Some((rdir, ldir)) = queue.pop() {
                prog.check()?;
                plan.dirs.push(ldir.clone());
                for e in s.read_dir(&rdir).await.map_err(sftp_err)? {
                    let name = e.file_name();
                    if !safe_name(&name) {
                        return Err(crate::err!("err.fs.unsafeName", name = name));
                    }
                    let rp = join(&rdir, &name);
                    match real_type(&s, &rp, e.file_type()).await? {
                        FileType::Dir => queue.push((rp, ldir.join(&name))),
                        FileType::File => plan.files.push((rp, ldir.join(&name), e.metadata().len())),
                        _ => {}
                    }
                }
            }
        } else {
            plan.files.push((remote_path.clone(), local.clone(), meta.len()));
        }
        prog.total = plan.total();

        for d in &plan.dirs {
            tokio::fs::create_dir_all(d).await.map_err(io_err)?;
        }
        for (rp, lp, _) in &plan.files {
            let mut part = lp.clone().into_os_string();
            part.push(".part");
            let part = PathBuf::from(part);
            let r = async {
                let mut src = s.open(rp.as_str()).await.map_err(sftp_err)?;
                let mut dst = tokio::fs::File::create(&part).await.map_err(io_err)?;
                pump(&mut src, &mut dst, &mut prog, rp).await?;
                dst.sync_all().await.map_err(io_err)?;
                drop(dst);
                tokio::fs::rename(&part, lp).await.map_err(io_err)
            }
            .await;
            if r.is_err() {
                let _ = tokio::fs::remove_file(&part).await;
                return r;
            }
        }
        prog.emit(plan.files.last().map_or("", |f| f.0.as_str()));
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn sftp_upload(
    app: AppHandle,
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    local_path: String,
    remote_path: String,
    transfer_id: String,
) -> CmdResult<()> {
    let local = require_absolute(&local_path)?;
    let s = session(&ssh, &st, &conn_id).await?;

    let id = transfer_id.as_str();
    run_transfer(&st, id, |cancel| async move {
        let mut prog = Progress {
            app: &app,
            id,
            cancel,
            total: 0,
            done: 0,
            last: Instant::now(),
        };
        let mut plan: Plan<PathBuf, String> = Plan::default();
        let meta = tokio::fs::metadata(&local).await.map_err(io_err)?;
        if meta.is_dir() {
            let mut stack = vec![(local.clone(), remote_path.clone())];
            while let Some((ldir, rdir)) = stack.pop() {
                prog.check()?;
                plan.dirs.push(rdir.clone());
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
                        let len = e.metadata().await.map_err(io_err)?.len();
                        plan.files.push((e.path(), join(&rdir, &name), len));
                    }
                }
            }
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
        for (lp, rp, _) in &plan.files {
            let current = lp.to_string_lossy();
            let mut src = tokio::fs::File::open(lp).await.map_err(io_err)?;
            // Geçici dosyaya yazılıp taşınır: iptal/hata mevcut uzak dosyayı silmez ya da kırpmaz.
            write_via_temp(&s, rp, &mut src, Some((&mut prog, &current))).await?;
        }
        prog.emit(plan.files.last().map_or("", |f| f.1.as_str()));
        Ok(())
    })
    .await
}

#[tauri::command]
pub fn transfer_cancel(st: State<'_, SftpState>, transfer_id: String) -> CmdResult<()> {
    if let Some(c) = st.transfers.lock().unwrap().get(&transfer_id) {
        c.store(true, Ordering::Relaxed);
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
    use super::*;

    #[test]
    fn names_and_paths() {
        assert!(safe_name("a.txt"));
        for bad in ["", ".", "..", "a/b", "a\\b", "/etc"] {
            assert!(!safe_name(bad), "{bad:?}");
        }
        assert_eq!(join("/", "a"), "/a");
        assert_eq!(join("/home/u", "a"), "/home/u/a");
    }
}
