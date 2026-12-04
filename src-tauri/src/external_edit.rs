//! Harici editör: uzak dosya geçici klasöre indirilir, yerel editörde açılır ve her kayıtta geri yüklenir.
use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use russh_sftp::client::SftpSession;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::sftp::{self, SftpState, io_err, sftp_err};
use crate::ssh::SshState;
use crate::types::CmdResult;

const SIZE_LIMIT: u64 = 100 * 1024 * 1024;
const TOO_BIG: &str = "Dosya 100 MiB'tan büyük";
const POLL: Duration = Duration::from_secs(1);
const SETTLE: Duration = Duration::from_millis(500);

#[derive(Serialize, Clone, Copy, Debug)]
#[serde(rename_all = "lowercase")]
enum Status {
    Opened,
    Uploading,
    Uploaded,
    Error,
    Closed,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ExternalEditEvent<'a> {
    edit_id: &'a str,
    conn_id: &'a str,
    remote_path: &'a str,
    status: Status,
    message: Option<String>,
}

struct EditInfo {
    edit_id: String,
    conn_id: String,
    remote_path: String,
}

impl EditInfo {
    fn emit(&self, app: &AppHandle, status: Status, message: Option<String>) {
        let ev = ExternalEditEvent {
            edit_id: &self.edit_id,
            conn_id: &self.conn_id,
            remote_path: &self.remote_path,
            status,
            message,
        };
        let _ = app.emit("external-edit", ev);
    }
}

struct Edit {
    info: Arc<EditInfo>,
    dir: PathBuf,
    stop: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct EditState {
    edits: Mutex<HashMap<String, Edit>>,
}

/// İzleme görevi bayrağı en geç bir turda görür; süren bir yükleme (rename adımları) yarıda kesilmez.
fn finish(app: &AppHandle, edit: Edit, message: Option<String>) {
    edit.stop.store(true, Ordering::Relaxed);
    remove_dir(&edit.dir);
    edit.info.emit(app, Status::Closed, message);
}

fn remove_dir(dir: &Path) {
    if let Err(e) = std::fs::remove_dir_all(dir)
        && e.kind() != std::io::ErrorKind::NotFound
    {
        eprintln!("Geçici düzenleme klasörü silinemedi ({}): {e}", dir.display());
    }
}

/// ssh.rs bağlantı kapandığında çağırır: bu bağlantının tüm düzenlemelerini durdurur.
pub fn drop_conn(app: &AppHandle, state: &EditState, conn_id: &str) {
    let mut map = state.edits.lock().unwrap();
    let ids: Vec<String> = map
        .iter()
        .filter(|(_, e)| e.info.conn_id == conn_id)
        .map(|(id, _)| id.clone())
        .collect();
    let edits: Vec<Edit> = ids.iter().filter_map(|id| map.remove(id)).collect();
    drop(map);
    for e in edits {
        finish(app, e, Some("SSH bağlantısı kapandı".into()));
    }
}

/// Uygulama açılışında önceki oturumlardan kalan geçici kopyaları siler (gizli veri içerebilir).
pub fn cleanup(app: &AppHandle) {
    if let Ok(dir) = app.path().app_cache_dir() {
        remove_dir(&dir.join("edit"));
    }
}

#[tauri::command]
pub async fn external_edit_open(
    app: AppHandle,
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    edits: State<'_, EditState>,
    conn_id: String,
    remote_path: String,
    editor: Option<String>,
) -> CmdResult<String> {
    let editor = match editor.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(e) => Some(resolve_editor(e, std::env::var_os("PATH").as_deref())?),
    };
    let name = remote_path.rsplit('/').next().unwrap_or_default();
    if !sftp::safe_name(name) {
        return Err(format!("Güvensiz dosya adı: {name}"));
    }
    if editor.is_none() && runs_when_opened(name) {
        return Err("Bu dosya türü varsayılan uygulamayla açılırsa çalıştırılır; bir editör seçin".into());
    }

    let s = sftp::session(&ssh, &st, &conn_id).await?;
    let meta = s.metadata(&remote_path).await.map_err(sftp_err)?;
    if meta.is_dir() {
        return Err("Klasörler harici editörde açılamaz".into());
    }
    if meta.len() > SIZE_LIMIT {
        return Err(TOO_BIG.into());
    }

    let edit_id = uuid::Uuid::new_v4().to_string();
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Önbellek klasörü bulunamadı: {e}"))?
        .join("edit")
        .join(&edit_id);
    let local = dir.join(name);
    let prepared = async {
        let mut b = tokio::fs::DirBuilder::new();
        b.recursive(true);
        #[cfg(unix)]
        b.mode(0o700);
        b.create(&dir).await.map_err(io_err)?;
        download(&s, &remote_path, &local).await?;
        let first = stamp(&local).await;
        launch(editor.as_deref(), &local)?;
        Ok::<_, String>(first)
    }
    .await;
    let first = match prepared {
        Ok(f) => f,
        Err(e) => {
            remove_dir(&dir);
            return Err(e);
        }
    };

    let info = Arc::new(EditInfo {
        edit_id: edit_id.clone(),
        conn_id: conn_id.clone(),
        remote_path,
    });
    let stop = Arc::new(AtomicBool::new(false));
    let edit = Edit {
        info: info.clone(),
        dir,
        stop: stop.clone(),
    };
    edits.edits.lock().unwrap().insert(edit_id.clone(), edit);
    tokio::spawn(watch(app.clone(), info.clone(), local, first, stop));
    info.emit(&app, Status::Opened, None);

    // Bağlantı bu arada kapandıysa drop_conn bu kaydı görmemiştir.
    if ssh.handle(&conn_id).is_err() {
        if let Some(e) = edits.edits.lock().unwrap().remove(&edit_id) {
            finish(&app, e, Some("SSH bağlantısı kapandı".into()));
        }
        return Err("SSH bağlantısı kapandı".into());
    }
    Ok(edit_id)
}

#[tauri::command]
pub async fn external_edit_stop(app: AppHandle, edits: State<'_, EditState>, edit_id: String) -> CmdResult<()> {
    let edit = edits.edits.lock().unwrap().remove(&edit_id);
    if let Some(e) = edit {
        finish(&app, e, None);
    }
    Ok(())
}

async fn download(s: &SftpSession, remote: &str, local: &Path) -> CmdResult<()> {
    let src = s.open(remote).await.map_err(sftp_err)?;
    let mut opts = tokio::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    opts.mode(0o600);
    let mut dst = opts.open(local).await.map_err(io_err)?;
    let n = tokio::io::copy(&mut src.take(SIZE_LIMIT + 1), &mut dst)
        .await
        .map_err(io_err)?;
    if n > SIZE_LIMIT {
        return Err(TOO_BIG.into());
    }
    dst.flush().await.map_err(io_err)?;
    dst.sync_all().await.map_err(io_err)
}

// shortcut: uzak dosya bu arada başkası tarafından değiştirildiyse kayıtta üzerine yazılır;
// gerekirse indirme anındaki uzak mtime yüklemeden önce karşılaştırılır.
async fn upload(app: &AppHandle, info: &EditInfo, local: &Path) -> CmdResult<()> {
    let mut data = Vec::new();
    let file = tokio::fs::File::open(local).await.map_err(io_err)?;
    file.take(SIZE_LIMIT + 1).read_to_end(&mut data).await.map_err(io_err)?;
    if data.len() as u64 > SIZE_LIMIT {
        return Err(TOO_BIG.into());
    }
    let s = sftp::session(&app.state::<SshState>(), &app.state::<SftpState>(), &info.conn_id).await?;
    sftp::write_file(&s, info.remote_path.clone(), &data).await
}

type Stamp = (SystemTime, u64);

async fn stamp(p: &Path) -> Option<Stamp> {
    let m = tokio::fs::metadata(p).await.ok()?;
    Some((m.modified().ok()?, m.len()))
}

/// (mtime, boyut) her saniye yoklanır; değişiklik SETTLE süresince sabit kalınca dosya geri yüklenir.
async fn watch(app: AppHandle, info: Arc<EditInfo>, local: PathBuf, mut last: Option<Stamp>, stop: Arc<AtomicBool>) {
    'poll: loop {
        tokio::time::sleep(POLL).await;
        if stop.load(Ordering::Relaxed) {
            return;
        }
        let Some(mut cur) = stamp(&local).await else { continue };
        if Some(cur) == last {
            continue;
        }
        // Editör yazmayı bitirene kadar beklenir.
        loop {
            tokio::time::sleep(SETTLE).await;
            match stamp(&local).await {
                Some(next) if next == cur => break,
                Some(next) => cur = next,
                None => continue 'poll,
            }
        }
        if stop.load(Ordering::Relaxed) {
            return;
        }
        // Hata olsa da aynı sürüm tekrar denenmez; kullanıcı yeniden kaydedince yüklenir.
        last = Some(cur);
        info.emit(&app, Status::Uploading, None);
        let r = upload(&app, &info, &local).await;
        if stop.load(Ordering::Relaxed) {
            return;
        }
        match r {
            Ok(()) => info.emit(&app, Status::Uploaded, None),
            Err(e) => info.emit(&app, Status::Error, Some(format!("Dosya sunucuya yüklenemedi: {e}"))),
        }
    }
}

/// Varsayılan uygulamayla "açmak" bu türleri çalıştırır (ör. Windows'ta .bat); bunlar için editör seçilmeli.
fn runs_when_opened(name: &str) -> bool {
    // Windows sondaki nokta ve boşlukları atar ("a.bat." → "a.bat").
    let name = name.trim_end_matches(['.', ' ']);
    let ext = Path::new(name)
        .extension()
        .and_then(OsStr::to_str)
        .unwrap_or_default()
        .to_ascii_lowercase();
    let risky: &[&str] = if cfg!(windows) {
        &[
            "exe", "com", "bat", "cmd", "vbs", "vbe", "js", "jse", "wsf", "wsh", "msc", "ps1", "lnk", "url",
            "hta", "reg", "scr", "msi", "msp", "cpl", "pif", "scf", "jar", "application", "appref-ms",
        ]
    } else {
        &["desktop"]
    };
    risky.contains(&ext.as_str())
}

/// Mutlak yol ya da PATH'te aranan yalın program adı; asla kabuk üzerinden çalıştırılmaz.
fn resolve_editor(editor: &str, path_var: Option<&OsStr>) -> CmdResult<PathBuf> {
    let p = Path::new(editor);
    if p.is_absolute() {
        return if is_executable(p) {
            Ok(p.to_path_buf())
        } else {
            Err("Editör bulunamadı".into())
        };
    }
    if editor.is_empty()
        || editor.contains(['/', '\\', '"', '\'', ':'])
        || editor.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err("Geçersiz editör adı: mutlak yol ya da yalın program adı girin".into());
    }
    // std::process::Command Windows'ta yalnızca .exe bulur; .cmd/.bat de aranır.
    let names: Vec<String> = if cfg!(windows) && p.extension().is_none() {
        [".exe", ".cmd", ".bat"].iter().map(|x| format!("{editor}{x}")).collect()
    } else {
        vec![editor.to_string()]
    };
    std::env::split_paths(path_var.unwrap_or_default())
        // Göreli PATH girdileri (".", "") çalışma klasöründen program çalıştırmaya yol açar.
        .filter(|d| d.is_absolute())
        .flat_map(|d| names.iter().map(move |n| d.join(n)))
        .find(|c| is_executable(c))
        .ok_or_else(|| format!("Editör PATH içinde bulunamadı: {editor}"))
}

fn is_executable(p: &Path) -> bool {
    let Ok(m) = std::fs::metadata(p) else { return false };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        m.is_file() && m.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    m.is_file()
}

fn launch(editor: Option<&Path>, file: &Path) -> CmdResult<()> {
    // Windows'ta `cmd /c start` kullanılmaz: dosya adındaki cmd meta karakterleri komut çalıştırabilir.
    let mut cmd = match editor {
        Some(e) => Command::new(e),
        None if cfg!(windows) => Command::new("explorer.exe"),
        None => Command::new("xdg-open"),
    };
    #[cfg(windows)]
    if editor
        .and_then(Path::extension)
        .is_some_and(|x| x.eq_ignore_ascii_case("cmd") || x.eq_ignore_ascii_case("bat"))
    {
        // .cmd/.bat sarmalayıcıları (ör. code.cmd) için konsol penceresi açılmasın: CREATE_NO_WINDOW.
        std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x0800_0000);
    }
    let mut child = cmd
        .arg(file)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Editör başlatılamadı: {e}"))?;
    // Editör beklenmez; yalnızca çıkınca zombi süreç kalmasın diye toplanır.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn event_json() {
        let ev = ExternalEditEvent {
            edit_id: "e",
            conn_id: "c",
            remote_path: "/a",
            status: Status::Uploaded,
            message: None,
        };
        assert_eq!(
            serde_json::to_value(ev).unwrap(),
            serde_json::json!({"editId": "e", "connId": "c", "remotePath": "/a", "status": "uploaded", "message": null})
        );
    }

    #[test]
    fn editor_names() {
        for bad in ["", "a/b", "a\\b", "code --wait", "\"code\"", "'code'", "c:code", "./code"] {
            assert!(resolve_editor(bad, None).is_err(), "{bad:?}");
        }
        assert!(resolve_editor("xaxa-olmayan-editor", None).is_err());
    }

    #[test]
    fn editor_path_lookup() {
        let dir = std::env::temp_dir().join(format!("xaxa-editor-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = if cfg!(windows) { "myedit.cmd" } else { "myedit" };
        let exe = dir.join(file);
        std::fs::write(&exe, "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
            std::fs::write(dir.join("noexec"), "").unwrap();
            assert!(resolve_editor("noexec", Some(dir.as_os_str())).is_err());
        }
        let path = std::env::join_paths([Path::new("relative"), &dir]).unwrap();
        assert_eq!(resolve_editor("myedit", Some(&path)).unwrap(), exe);
        assert_eq!(resolve_editor(exe.to_str().unwrap(), None).unwrap(), exe);
        assert!(resolve_editor(dir.join("yok").to_str().unwrap(), None).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn risky_types() {
        assert!(!runs_when_opened("notes.txt"));
        if cfg!(windows) {
            assert!(runs_when_opened("deploy.BAT"));
            assert!(runs_when_opened("deploy.bat. "));
        } else {
            assert!(runs_when_opened("app.desktop"));
        }
    }
}
