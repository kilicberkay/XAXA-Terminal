//! External editor: watches a temporary local copy, uploads it automatically or holds it for review.
use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::sync::Mutex as AsyncMutex;

use crate::sftp::{self, SftpState, io_err, sftp_err};
use crate::ssh::SshState;
use crate::types::CmdResult;

const SIZE_LIMIT: u64 = 100 * 1024 * 1024;
const TOO_BIG: &str = "err.editor.tooBig";
const POLL: Duration = Duration::from_secs(1);
const SETTLE: Duration = Duration::from_millis(500);

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Status {
    Opened,
    Draft,
    Offline,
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
    /// On reconnect a review edit moves to the new connection (`rebind_conn`).
    conn_id: Mutex<String>,
    remote_path: String,
}

impl EditInfo {
    fn conn(&self) -> String {
        self.conn_id.lock().unwrap().clone()
    }

    fn emit<R: Runtime>(&self, app: &AppHandle<R>, status: Status, message: Option<String>) {
        let conn_id = self.conn();
        let ev = ExternalEditEvent {
            edit_id: &self.edit_id,
            conn_id: &conn_id,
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
    review: Option<Arc<AsyncMutex<Review>>>,
}

struct Review {
    local: PathBuf,
    target: String,
    baseline: String,
}

#[derive(Serialize)]
pub struct ReviewPreview {
    baseline: String,
    draft: String,
    remote: Option<String>,
    issue: Option<String>,
}

#[derive(Default)]
pub struct EditState {
    edits: Mutex<HashMap<String, Edit>>,
    /// Prevents the same remote file from being opened twice at once; different files/connections do not wait on each other.
    opening: Mutex<HashSet<(String, String)>>,
}

struct OpeningGuard<'a> {
    set: &'a Mutex<HashSet<(String, String)>>,
    key: (String, String),
}

impl Drop for OpeningGuard<'_> {
    fn drop(&mut self) {
        self.set.lock().unwrap().remove(&self.key);
    }
}

/// The watch task sees the flag within one round at most; an upload in progress (rename steps) is not interrupted.
fn finish<R: Runtime>(app: &AppHandle<R>, edit: Edit, message: Option<String>) {
    edit.stop.store(true, Ordering::Relaxed);
    remove_dir(&edit.dir);
    edit.info.emit(app, Status::Closed, message);
}

fn remove_dir(dir: &Path) {
    if let Err(e) = std::fs::remove_dir_all(dir)
        && e.kind() != std::io::ErrorKind::NotFound
    {
        eprintln!(
            "Failed to remove temporary edit folder ({}): {e}",
            dir.display()
        );
    }
}

/// Stops every edit (quit, vault reset): no watcher keeps uploading once its sessions are gone.
pub fn drop_all<R: Runtime>(app: &AppHandle<R>) {
    let edits: Vec<Edit> = app
        .state::<EditState>()
        .edits
        .lock()
        .unwrap()
        .drain()
        .map(|(_, e)| e)
        .collect();
    for e in edits {
        finish(app, e, None);
    }
}

/// Called by ssh.rs when a connection closes: stops all edits of that connection.
pub fn drop_conn<R: Runtime>(app: &AppHandle<R>, state: &EditState, conn_id: &str) {
    let mut map = state.edits.lock().unwrap();
    let reviews: Vec<_> = map
        .values()
        .filter(|edit| edit.info.conn() == conn_id && edit.review.is_some())
        .map(|edit| edit.info.clone())
        .collect();
    let ids: Vec<String> = map
        .iter()
        .filter(|(_, e)| e.info.conn() == conn_id && e.review.is_none())
        .map(|(id, _)| id.clone())
        .collect();
    let edits: Vec<Edit> = ids.iter().filter_map(|id| map.remove(id)).collect();
    drop(map);
    for info in reviews {
        info.emit(app, Status::Offline, None);
    }
    for e in edits {
        finish(app, e, Some("err.ssh.closed".into()));
    }
}

/// On reconnect pending review edits move to the new connection (so they do not stay offline).
pub fn rebind_conn<R: Runtime>(
    app: &AppHandle<R>,
    state: &EditState,
    old_conn_id: &str,
    new_conn_id: &str,
) {
    let infos: Vec<_> = state
        .edits
        .lock()
        .unwrap()
        .values()
        .filter(|e| e.review.is_some() && e.info.conn() == old_conn_id)
        .map(|e| e.info.clone())
        .collect();
    for info in infos {
        *info.conn_id.lock().unwrap() = new_conn_id.to_string();
        info.emit(app, Status::Draft, None);
    }
}

/// Deletes temporary copies left over from previous sessions at app startup (they may contain secrets).
pub fn cleanup<R: Runtime>(app: &AppHandle<R>) {
    if let Ok(dir) = edits_root(app) {
        remove_dir(&dir);
    }
}

/// Root of the temporary copies: <cache>/edit/<edit id>/<file name>.
fn edits_root<R: Runtime>(app: &AppHandle<R>) -> CmdResult<PathBuf> {
    app.path()
        .app_cache_dir()
        .map(|d| d.join("edit"))
        .map_err(|e| crate::err!("err.editor.cacheDir", error = e))
}

#[tauri::command]
pub async fn external_edit_open(
    app: AppHandle,
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    remote_path: String,
    editor: Option<String>,
    review: Option<bool>,
) -> CmdResult<String> {
    let edits = app.state::<EditState>();
    let review = review.unwrap_or(false);
    let editor = match editor.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(e) => Some(resolve_editor(e, std::env::var_os("PATH").as_deref())?),
    };
    // On Linux xdg-open may open .html/.svg in a browser: known text editors are tried first.
    let editor = editor.or_else(|| default_text_editor(std::env::var_os("PATH").as_deref()));
    // Different spellings of the same file (`/a//b`, symlink) must not open two separate edits.
    let s = sftp::session(&ssh, &st, &conn_id).await?;
    let remote_path = s
        .canonicalize(&remote_path)
        .await
        .map_err(|e| sftp::session_err(&st, &conn_id, &s, e))?;
    let name = remote_path.rsplit('/').next().unwrap_or_default();
    if !sftp::safe_name(name) {
        return Err(crate::err!("err.fs.unsafeName", name = name));
    }
    if editor.is_none() && runs_when_opened(name) {
        return Err("err.editor.executable".into());
    }
    let local_name = sanitize_temp_name(name);

    let open_key = (conn_id.clone(), remote_path.clone());
    {
        let mut opening = edits.opening.lock().unwrap();
        if !opening.insert(open_key.clone()) {
            return Err("err.editor.alreadyOpen".into());
        }
    }
    let _opening_guard = OpeningGuard {
        set: &edits.opening,
        key: open_key,
    };

    {
        let active = edits.edits.lock().unwrap();
        if let Some((id, edit)) = active
            .iter()
            .find(|(_, edit)| edit.info.conn() == conn_id && edit.info.remote_path == remote_path)
        {
            // If already open in the same mode (normal or review), bring the existing copy to front instead of opening a new one.
            if review == edit.review.is_some() {
                launch(editor.as_deref(), &edit.dir.join(&local_name))?;
                return Ok(id.clone());
            }
            return Err("err.editor.alreadyOpen".into());
        }
    }

    let target = review.then(|| remote_path.clone());
    let meta = s
        .metadata(&remote_path)
        .await
        .map_err(|e| sftp::session_err(&st, &conn_id, &s, e))?;
    if meta.is_dir() {
        return Err("err.editor.folder".into());
    }
    if meta.len() > SIZE_LIMIT {
        return Err(TOO_BIG.into());
    }

    let edit_id = uuid::Uuid::new_v4().to_string();
    let dir = edits_root(&app)?.join(&edit_id);
    let local = dir.join(&local_name);
    let prepared = async {
        make_dir(&dir).await?;
        let review = if let Some(target) = target {
            let baseline = sftp::read_text(&s, &target).await?;
            download(baseline.as_bytes(), &local).await?;
            Some(Arc::new(AsyncMutex::new(Review {
                local: local.clone(),
                target,
                baseline,
            })))
        } else {
            download(
                s.open(&remote_path)
                    .await
                    .map_err(|e| sftp::session_err(&st, &conn_id, &s, e))?,
                &local,
            )
            .await?;
            None
        };
        let first = stamp(&local).await;
        launch(editor.as_deref(), &local)?;
        Ok::<_, String>((first, review))
    }
    .await;
    let (first, review_state) = match prepared {
        Ok(f) => f,
        Err(e) => {
            remove_dir(&dir);
            return Err(e);
        }
    };

    let info = Arc::new(EditInfo {
        edit_id: edit_id.clone(),
        conn_id: Mutex::new(conn_id.clone()),
        remote_path,
    });
    let stop = Arc::new(AtomicBool::new(false));
    let edit = Edit {
        info: info.clone(),
        dir,
        stop: stop.clone(),
        review: review_state,
    };
    edits.edits.lock().unwrap().insert(edit_id.clone(), edit);
    let emit = {
        let (app, info) = (app.clone(), info.clone());
        move |status, message| info.emit(&app, status, message)
    };
    let (up_app, up_info, up_local) = (app.clone(), info.clone(), local.clone());
    let reupload = move || {
        let (app, info, local) = (up_app.clone(), up_info.clone(), up_local.clone());
        async move { upload(&app, &info, &local).await }
    };
    tokio::spawn(watch(local, first, stop, emit, reupload, review));
    info.emit(&app, Status::Opened, None);

    // If the connection closed meanwhile, drop_conn has not seen this entry.
    if ssh.handle(&conn_id).is_err() {
        if review {
            info.emit(&app, Status::Offline, None);
            return Ok(edit_id);
        }
        if let Some(e) = edits.edits.lock().unwrap().remove(&edit_id) {
            finish(&app, e, Some("err.ssh.closed".into()));
        }
        return Err("err.ssh.closed".into());
    }
    Ok(edit_id)
}

#[tauri::command]
pub async fn external_edit_stop<R: Runtime>(
    app: AppHandle<R>,
    edits: State<'_, EditState>,
    edit_id: String,
) -> CmdResult<()> {
    let review = edits
        .edits
        .lock()
        .unwrap()
        .get(&edit_id)
        .and_then(|edit| edit.review.clone());
    let _review = match &review {
        Some(review) => Some(review.lock().await),
        None => None,
    };
    let edit = edits.edits.lock().unwrap().remove(&edit_id);
    if let Some(e) = edit {
        finish(&app, e, None);
    }
    Ok(())
}

type ReviewHandle = (Arc<EditInfo>, Arc<AtomicBool>, Arc<AsyncMutex<Review>>);

fn review_edit(edits: &EditState, id: &str) -> CmdResult<ReviewHandle> {
    let active = edits.edits.lock().unwrap();
    let edit = active.get(id).ok_or("err.editor.reviewMissing")?;
    let review = edit.review.clone().ok_or("err.editor.reviewMissing")?;
    Ok((edit.info.clone(), edit.stop.clone(), review))
}

async fn draft_text(path: &Path) -> CmdResult<String> {
    if !tokio::fs::symlink_metadata(path)
        .await
        .map_err(io_err)?
        .is_file()
    {
        return Err("err.fs.invalidPath".into());
    }
    let mut bytes = Vec::new();
    tokio::fs::File::open(path)
        .await
        .map_err(io_err)?
        .take(sftp::TEXT_LIMIT + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(io_err)?;
    if bytes.len() as u64 > sftp::TEXT_LIMIT {
        return Err("err.sftp.tooBig".into());
    }
    String::from_utf8(bytes).map_err(|_| "err.sftp.notText".into())
}

#[tauri::command]
pub async fn external_edit_preview(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    edits: State<'_, EditState>,
    edit_id: String,
) -> CmdResult<ReviewPreview> {
    tokio::task::spawn_blocking(|| crate::vault::read(|_| Ok(())))
        .await
        .map_err(|e| e.to_string())??;
    let (info, stop, review) = review_edit(&edits, &edit_id)?;
    let review = review.lock().await;
    if stop.load(Ordering::Relaxed) {
        return Err("err.editor.reviewMissing".into());
    }
    let draft = draft_text(&review.local).await?;
    let conn_id = info.conn();
    let remote = async {
        let s = sftp::session(&ssh, &st, &conn_id).await?;
        if s.canonicalize(&info.remote_path).await.map_err(sftp_err)? != review.target {
            return Err("err.editor.conflict".into());
        }
        sftp::read_text(&s, &review.target).await
    }
    .await;
    sftp::evict_if_dead(&st, &conn_id, &remote).await;
    let (remote, issue) = match remote {
        Ok(text) => (Some(text), None),
        Err(error) => (None, Some(error)),
    };
    Ok(ReviewPreview {
        baseline: review.baseline.clone(),
        draft,
        remote,
        issue,
    })
}

#[tauri::command]
pub async fn external_edit_save_review(
    app: AppHandle,
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    edits: State<'_, EditState>,
    edit_id: String,
    draft: String,
) -> CmdResult<()> {
    tokio::task::spawn_blocking(|| crate::vault::read(|_| Ok(())))
        .await
        .map_err(|e| e.to_string())??;
    let (info, stop, review) = review_edit(&edits, &edit_id)?;
    let mut review = review.lock().await;
    if stop.load(Ordering::Relaxed) {
        return Err("err.editor.reviewMissing".into());
    }
    if draft_text(&review.local).await? != draft {
        return Err("err.editor.draftChanged".into());
    }
    let conn_id = info.conn();
    let s = sftp::session(&ssh, &st, &conn_id).await?;
    let r = sftp::write_reviewed_text(
        &s,
        &info.remote_path,
        &review.target,
        &review.baseline,
        &draft,
    )
    .await;
    sftp::evict_if_dead(&st, &conn_id, &r).await;
    r?;
    review.baseline = draft;
    info.emit(&app, Status::Uploaded, None);
    Ok(())
}

/// Creates the folder and its parents accessible to the user only (unix: 0700).
async fn make_dir(dir: &Path) -> CmdResult<()> {
    let mut b = tokio::fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)]
    b.mode(0o700);
    b.create(dir).await.map_err(io_err)
}

/// The local copy is newly created (an existing file is not overwritten; unix: 0600), at most SIZE_LIMIT bytes.
async fn download(src: impl AsyncRead + Unpin, local: &Path) -> CmdResult<()> {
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

// shortcut: if someone else changed the remote file meanwhile, saving overwrites it;
// if needed, compare the remote mtime at download time before uploading.
async fn upload(app: &AppHandle, info: &EditInfo, local: &Path) -> CmdResult<()> {
    let mut file = tokio::fs::File::open(local).await.map_err(io_err)?;
    let meta = file.metadata().await.map_err(io_err)?;
    if meta.len() > SIZE_LIMIT {
        return Err(TOO_BIG.into());
    }
    let (ssh, st, conn_id) = (
        app.state::<SshState>(),
        app.state::<SftpState>(),
        info.conn(),
    );
    let s = sftp::session(&ssh, &st, &conn_id).await?;
    // If the stream reaches the size limit before the target changes, check whether there is extra data.
    let r = sftp::write_stream(&s, &info.remote_path, &mut file, SIZE_LIMIT).await;
    sftp::evict_if_dead(&st, &conn_id, &r).await;
    r
}

type Stamp = (SystemTime, u64, u64);

async fn hash_file(p: &Path) -> Option<u64> {
    let mut file = tokio::fs::File::open(p).await.ok()?;
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let mut buf = [0u8; 16 * 1024];
    loop {
        let n = file.read(&mut buf).await.ok()?;
        if n == 0 {
            break;
        }
        for &b in &buf[..n] {
            hash ^= u64::from(b);
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
    }
    Some(hash)
}

/// A file over the limit will never be uploaded, so it is not read in full and hashed.
async fn hash_capped(p: &Path, len: u64) -> Option<u64> {
    if len > SIZE_LIMIT {
        Some(0)
    } else {
        hash_file(p).await
    }
}

async fn stamp(p: &Path) -> Option<Stamp> {
    let m = tokio::fs::metadata(p).await.ok()?;
    let modified = m.modified().ok()?;
    let len = m.len();
    let hash = hash_capped(p, len).await?;
    Some((modified, len, hash))
}

/// To avoid idle file reads: no hash is computed if (mtime, len) is unchanged and mtime is older than 2 s.
async fn check_stamp(p: &Path, last: Option<Stamp>) -> Option<Stamp> {
    let m = tokio::fs::metadata(p).await.ok()?;
    let modified = m.modified().ok()?;
    let len = m.len();
    if let Some((prev_mod, prev_len, prev_hash)) = last
        && prev_mod == modified
        && prev_len == len
        // A future mtime (clock skew) also counts as old; otherwise the file would be reread every round.
        && modified.elapsed().ok().is_none_or(|d| d > Duration::from_secs(2))
    {
        return Some((prev_mod, prev_len, prev_hash));
    }
    let hash = hash_capped(p, len).await?;
    Some((modified, len, hash))
}

/// (mtime, size) is polled every second; once a change stays stable for SETTLE, the file is uploaded back.
async fn watch<F: Future<Output = CmdResult<()>>>(
    local: PathBuf,
    mut last: Option<Stamp>,
    stop: Arc<AtomicBool>,
    emit: impl Fn(Status, Option<String>),
    upload: impl Fn() -> F,
    review: bool,
) {
    'poll: loop {
        tokio::time::sleep(POLL).await;
        if stop.load(Ordering::Relaxed) {
            return;
        }
        let Some(mut cur) = check_stamp(&local, last).await else {
            continue;
        };
        if Some(cur) == last {
            continue;
        }
        // Wait until the editor finishes writing.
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
        // Even on error the same version is not retried; it uploads when the user saves again.
        last = Some(cur);
        if review {
            emit(Status::Draft, None);
            continue;
        }
        emit(Status::Uploading, None);
        let r = upload().await;
        if stop.load(Ordering::Relaxed) {
            return;
        }
        match r {
            Ok(()) => emit(Status::Uploaded, None),
            Err(e) => emit(
                Status::Error,
                Some(crate::err!("err.editor.upload", error = e)),
            ),
        }
    }
}

/// Sends the local file to the selected editor.
#[tauri::command(async)]
pub fn external_edit_local(path: String, editor: Option<String>) -> CmdResult<()> {
    let path = Path::new(&path);
    if !path.is_absolute() {
        return Err("err.fs.invalidPath".into());
    }
    let file = strip_verbatim(path.canonicalize().map_err(io_err)?);
    if !file.is_file() {
        return Err("err.editor.folder".into());
    }
    let path_var = std::env::var_os("PATH");
    if let Some(editor) = editor
        .as_deref()
        .map(str::trim)
        .filter(|editor| !editor.is_empty())
    {
        return launch(Some(&resolve_editor(editor, path_var.as_deref())?), &file);
    }
    #[cfg(target_os = "macos")]
    {
        launch_command(Command::new("/usr/bin/open").arg("-t"), &file)
    }
    #[cfg(windows)]
    {
        let editor = resolve_editor("notepad.exe", path_var.as_deref())
            .map_err(|_| "err.editor.notFound".to_string())?;
        launch(Some(&editor), &file)
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let editor = default_text_editor(path_var.as_deref())
            .ok_or_else(|| "err.editor.notFound".to_string())?;
        launch(Some(&editor), &file)
    }
}

/// Windows `canonicalize()` returns `\\?\C:\…` / `\\?\UNC\server\share\…`, which many editors cannot open.
/// The prefix stays when the plain path is too long or would name another file (trailing dot/space, device name).
fn strip_verbatim(path: PathBuf) -> PathBuf {
    let Some(s) = path.to_str() else {
        return path;
    };
    let plain = if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = s
        .strip_prefix(r"\\?\")
        .filter(|r| r.get(1..3) == Some(r":\"))
    {
        rest.to_string()
    } else {
        return path;
    };
    // The first component is the drive ("C:") or empty (UNC); the rest must be plain Win32 names.
    if plain.len() < 260 && !plain.split('\\').skip(1).any(sftp::is_windows_unsafe_name) {
        PathBuf::from(plain)
    } else {
        path
    }
}

/// Linux/BSD: the first known graphical text editor in PATH (macOS/Windows use their own path).
fn default_text_editor(path_var: Option<&OsStr>) -> Option<PathBuf> {
    if cfg!(any(target_os = "macos", windows)) {
        return None;
    }
    [
        "gnome-text-editor",
        "kate",
        "mousepad",
        "gedit",
        "xed",
        "code",
    ]
    .iter()
    .find_map(|name| resolve_editor(name, path_var).ok())
}

/// Strips Windows `cmd.exe` metacharacters (`&`, `|`, `%`, `^`, `!`, `(`, `)`) from the temporary local file name.
fn sanitize_temp_name(name: &str) -> String {
    name.chars()
        .map(|c| match c {
            '&' | '|' | '%' | '^' | '!' | '(' | ')' => '_',
            _ => c,
        })
        .collect()
}

/// "Opening" these types with the default app runs them (e.g. .bat on Windows); an editor must be chosen for them.
fn runs_when_opened(name: &str) -> bool {
    runs_when_opened_for(name, std::env::consts::OS)
}

fn runs_when_opened_for(name: &str, os: &str) -> bool {
    // Windows strips trailing dots and spaces ("a.bat." → "a.bat").
    let name = name.trim_end_matches(['.', ' ']);
    let ext = Path::new(name)
        .extension()
        .and_then(OsStr::to_str)
        .unwrap_or_default()
        .to_ascii_lowercase();
    let risky: &[&str] = match os {
        "windows" => &[
            "exe",
            "com",
            "bat",
            "cmd",
            "vbs",
            "vbe",
            "js",
            "jse",
            "wsf",
            "wsh",
            "msc",
            "ps1",
            "ps1xml",
            "ps2",
            "ps2xml",
            "psc1",
            "psc2",
            "psd1",
            "psm1",
            "msh",
            "msh1",
            "msh2",
            "mshxml",
            "msh1xml",
            "msh2xml",
            "lnk",
            "url",
            "hta",
            "reg",
            "scr",
            "msi",
            "msp",
            "msu",
            "mst",
            "cpl",
            "pif",
            "scf",
            "sct",
            "shb",
            "shs",
            "jar",
            "gadget",
            "inf",
            "ins",
            "isp",
            "job",
            "paf",
            "rgs",
            "u3p",
            "vb",
            "vbscript",
            "ws",
            "xbap",
            "chm",
            "iso",
            "img",
            "vhd",
            "vhdx",
            "py",
            "pyw",
            "pyc",
            "pyo",
            "rb",
            "pl",
            "application",
            "appref-ms",
            "settingcontent-ms",
            "library-ms",
            "searchconnector-ms",
        ],
        "macos" => &[
            "command",
            "app",
            "terminal",
            "workflow",
            "scpt",
            "scptd",
            "applescript",
            "action",
            "pkg",
            "mpkg",
            "dmg",
            "inetloc",
            "webloc",
        ],
        _ => &[
            "desktop",
            "appimage",
            "exe",
            "msi",
            "jar",
            "sh",
            "bash",
            "zsh",
            "csh",
            "ksh",
            "bat",
            "cmd",
            "com",
            "scr",
            "vbs",
            "ps1",
            "deb",
            "rpm",
            "flatpakref",
            "run",
            // xdg-open may open these in a browser or run them with an interpreter.
            "html",
            "htm",
            "xhtml",
            "svg",
            "js",
            "py",
            "rb",
            "pl",
        ],
    };
    risky.contains(&ext.as_str())
}

/// An absolute path or a bare program name looked up in PATH; never run through a shell.
fn resolve_editor(editor: &str, path_var: Option<&OsStr>) -> CmdResult<PathBuf> {
    let p = Path::new(editor);
    if p.is_absolute() {
        return if is_executable(p) {
            Ok(p.to_path_buf())
        } else {
            Err("err.editor.notFound".into())
        };
    }
    if editor.is_empty()
        || editor.contains(['/', '\\', '"', '\'', ':'])
        || editor.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err("err.editor.invalidName".into());
    }
    // On Windows std::process::Command finds only .exe; .cmd/.bat are searched too.
    let names: Vec<String> = if cfg!(windows) && p.extension().is_none() {
        [".exe", ".cmd", ".bat"]
            .iter()
            .map(|x| format!("{editor}{x}"))
            .collect()
    } else {
        vec![editor.to_string()]
    };
    std::env::split_paths(path_var.unwrap_or_default())
        // Relative PATH entries (".", "") lead to running programs from the working directory.
        .filter(|d| d.is_absolute())
        .flat_map(|d| names.iter().map(move |n| d.join(n)))
        .find(|c| is_executable(c))
        .ok_or_else(|| crate::err!("err.editor.notInPath", editor = editor))
}

fn is_executable(p: &Path) -> bool {
    let Ok(m) = std::fs::metadata(p) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        m.is_file() && m.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    m.is_file()
}

fn is_batch_script(p: &Path) -> bool {
    p.extension()
        .is_some_and(|x| x.eq_ignore_ascii_case("cmd") || x.eq_ignore_ascii_case("bat"))
}

fn has_cmd_metachars(p: &Path) -> bool {
    p.to_string_lossy().chars().any(|c| {
        matches!(
            c,
            '&' | '|' | '%' | '^' | '!' | '(' | ')' | '<' | '>' | '"' | '\r' | '\n'
        )
    })
}

fn check_batch_launch(editor: Option<&Path>, file: &Path, is_windows: bool) -> CmdResult<()> {
    if is_windows
        && let Some(e) = editor
        && is_batch_script(e)
        && (has_cmd_metachars(file) || has_cmd_metachars(e))
    {
        return Err("err.fs.invalidPath".into());
    }
    Ok(())
}

fn launch(editor: Option<&Path>, file: &Path) -> CmdResult<()> {
    check_batch_launch(editor, file, cfg!(windows))?;
    // On Windows `cmd /c start` or `explorer.exe` is not used: the text editor is opened directly.
    let mut cmd = match editor {
        Some(e) => Command::new(e),
        None if cfg!(target_os = "macos") => {
            let mut c = Command::new("/usr/bin/open");
            c.arg("-t");
            c
        }
        None if cfg!(windows) => Command::new("notepad.exe"),
        None => Command::new("xdg-open"),
    };
    #[cfg(windows)]
    if editor
        .and_then(Path::extension)
        .is_some_and(|x| x.eq_ignore_ascii_case("cmd") || x.eq_ignore_ascii_case("bat"))
    {
        // No console window for .cmd/.bat wrappers (e.g. code.cmd): CREATE_NO_WINDOW.
        std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x0800_0000);
    }
    launch_command(&mut cmd, file)
}

fn launch_command(cmd: &mut Command, file: &Path) -> CmdResult<()> {
    let mut child = cmd
        .arg(file)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| crate::err!("err.editor.launch", error = e))?;
    // The editor is not awaited; it is only reaped on exit so no zombie process remains.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A local file opens in the editor: relative path, folder, invalid/non-executable editor are rejected;
    /// an editor in PATH runs with the file (`touch` updates the modification time).
    #[cfg(unix)]
    #[test]
    fn external_edit_local_validates_and_launches() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("not.txt");
        std::fs::write(&file, "x").unwrap();
        let old = std::time::SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        std::fs::File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(old)
            .unwrap();
        let s = |p: &Path| p.to_string_lossy().into_owned();
        let run = |p: String, e: Option<&str>| external_edit_local(p, e.map(Into::into));

        assert_eq!(
            run("not.txt".into(), None),
            Err("err.fs.invalidPath".into())
        );
        assert!(run(s(&dir.path().join("missing.txt")), Some("touch")).is_err());
        assert_eq!(
            run(s(dir.path()), Some("touch")),
            Err("err.editor.folder".into())
        );
        assert_eq!(
            run(s(&file), Some("bad editor")),
            Err("err.editor.invalidName".into())
        );
        // A non-executable absolute path (the file itself) does not count as an editor
        assert_eq!(
            run(s(&file), Some(&s(&file))),
            Err("err.editor.notFound".into())
        );

        // An absolute path containing `..` is accepted; the editor name is trimmed and looked up in PATH
        let dotted = dir.path().join("sub").join("..").join("not.txt");
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        run(s(&dotted), Some(" touch ")).unwrap();
        let start = std::time::Instant::now();
        while std::fs::metadata(&file).unwrap().modified().unwrap() == old {
            assert!(
                start.elapsed() < Duration::from_secs(10),
                "editor did not run"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn event_json() {
        let ev = ExternalEditEvent {
            edit_id: "e",
            conn_id: "c",
            remote_path: "/a",
            status: Status::Uploaded,
            message: None,
        };
        let v = serde_json::to_value(ev).unwrap();
        assert_eq!(
            v,
            serde_json::json!({"editId": "e", "connId": "c", "remotePath": "/a", "status": "uploaded", "message": null})
        );
        crate::types::api_ts::assert_matches("ExternalEditEvent", &v);
        let all = [
            Status::Opened,
            Status::Draft,
            Status::Offline,
            Status::Uploading,
            Status::Uploaded,
            Status::Error,
            Status::Closed,
        ];
        let names: Vec<_> = all
            .iter()
            .map(|s| serde_json::to_value(s).unwrap())
            .collect();
        assert_eq!(names, crate::types::api_ts::union("ExternalEditStatus"));
    }

    // ---------- temporary copy ----------

    #[tokio::test]
    async fn private_dir_and_download() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("edit").join("edit-id");
        make_dir(&dir).await.unwrap();
        // An existing folder is not an error (recursive).
        make_dir(&dir).await.unwrap();
        let local = dir.join("a b ğ.conf");
        download(&b"line1\r\nline2\n\xff"[..], &local)
            .await
            .unwrap();
        // Content is preserved byte for byte (including CRLF and non-UTF-8 bytes).
        assert_eq!(std::fs::read(&local).unwrap(), b"line1\r\nline2\n\xff");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&dir), 0o700);
            assert_eq!(mode(&root.path().join("edit")), 0o700);
            assert_eq!(mode(&local), 0o600);
        }
        // An existing file is not overwritten (e.g. a redirect elsewhere via a link).
        assert!(download(&b"new"[..], &local).await.is_err());
        assert_eq!(std::fs::read(&local).unwrap(), b"line1\r\nline2\n\xff");
        #[cfg(unix)]
        {
            let target = root.path().join("target");
            std::os::unix::fs::symlink(&target, dir.join("link")).unwrap();
            assert!(download(&b"x"[..], &dir.join("link")).await.is_err());
            assert!(!target.exists());
        }
        download(&b""[..], &dir.join("empty")).await.unwrap();
        assert_eq!(std::fs::metadata(dir.join("empty")).unwrap().len(), 0);
    }

    #[tokio::test]
    async fn download_size_limit() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("big");
        let src = tokio::io::repeat(b'a').take(SIZE_LIMIT + 1);
        assert_eq!(download(src, &local).await, Err(TOO_BIG.into()));
    }

    #[test]
    fn edit_dirs_and_cleanup() {
        let root = tempfile::tempdir().unwrap();
        let app = crate::term::testing::mock_app_at(root.path());
        let edits = edits_root(app.handle()).unwrap();
        assert_eq!(edits, root.path().join("caches").join("edit"));
        std::fs::create_dir_all(edits.join("old").join("sub")).unwrap();
        std::fs::write(edits.join("old").join("secret.env"), "test-password").unwrap();
        cleanup(app.handle());
        assert!(!edits.exists() && root.path().join("caches").exists());
        // A missing folder is fine too.
        cleanup(app.handle());
    }

    // ---------- stopping and connection close ----------

    fn add_edit(
        app: &tauri::App<tauri::test::MockRuntime>,
        conn: &str,
    ) -> (String, PathBuf, Arc<AtomicBool>) {
        let id = uuid::Uuid::new_v4().to_string();
        let dir = edits_root(app.handle()).unwrap().join(&id);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("file.txt"), "x").unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let info = Arc::new(EditInfo {
            edit_id: id.clone(),
            conn_id: Mutex::new(conn.into()),
            remote_path: format!("/srv/{id}"),
        });
        let edit = Edit {
            info,
            dir: dir.clone(),
            stop: stop.clone(),
            review: None,
        };
        app.state::<EditState>()
            .edits
            .lock()
            .unwrap()
            .insert(id.clone(), edit);
        (id, dir, stop)
    }

    #[tokio::test]
    async fn stop_and_drop_conn_cleanup() {
        use crate::term::testing::*;
        let root = tempfile::tempdir().unwrap();
        let app = mock_app_at(root.path());
        app.manage(EditState::default());
        let events = collect(&app, "external-edit");

        let (a1, a1_dir, a1_stop) = add_edit(&app, "A");
        let (a2, a2_dir, a2_stop) = add_edit(&app, "A");
        let (b1, b1_dir, b1_stop) = add_edit(&app, "B");

        external_edit_stop(app.handle().clone(), app.state(), a1.clone())
            .await
            .unwrap();
        assert!(a1_stop.load(Ordering::Relaxed) && !a1_dir.exists());
        let ev = wait_event(&app, &events, "editId", &a1);
        assert_eq!(
            (&ev["status"], &ev["message"], &ev["connId"]),
            (&"closed".into(), &serde_json::Value::Null, &"A".into())
        );
        assert_eq!(ev["remotePath"], format!("/srv/{a1}"));
        // Stopping again or with an unknown id is harmless; no event is emitted.
        external_edit_stop(app.handle().clone(), app.state(), a1.clone())
            .await
            .unwrap();
        external_edit_stop(app.handle().clone(), app.state(), "missing".into())
            .await
            .unwrap();

        // When a connection closes, only that connection's edits close.
        drop_conn(app.handle(), &app.state::<EditState>(), "A");
        assert!(a2_stop.load(Ordering::Relaxed) && !a2_dir.exists());
        assert_eq!(
            wait_event(&app, &events, "editId", &a2)["message"],
            "err.ssh.closed"
        );
        assert!(!b1_stop.load(Ordering::Relaxed) && b1_dir.join("file.txt").exists());
        assert_eq!(
            app.state::<EditState>()
                .edits
                .lock()
                .unwrap()
                .keys()
                .collect::<Vec<_>>(),
            [&b1]
        );

        // Closing completes even if the folder is already gone.
        std::fs::remove_dir_all(&b1_dir).unwrap();
        external_edit_stop(app.handle().clone(), app.state(), b1.clone())
            .await
            .unwrap();
        assert!(b1_stop.load(Ordering::Relaxed));
        wait_event(&app, &events, "editId", &b1);
        assert!(app.state::<EditState>().edits.lock().unwrap().is_empty());
        wait_until(&app, "exactly three close events", || {
            events.lock().unwrap().len() == 3
        });
    }

    #[tokio::test]
    async fn rebind_moves_only_review_edits() {
        use crate::term::testing::*;
        let root = tempfile::tempdir().unwrap();
        let app = mock_app_at(root.path());
        app.manage(EditState::default());
        let events = collect(&app, "external-edit");
        let (normal, _, _) = add_edit(&app, "A");
        let (rev, dir, _) = add_edit(&app, "A");
        let review = Review {
            local: dir.join("file.txt"),
            target: "/srv/x".into(),
            baseline: String::new(),
        };
        app.state::<EditState>()
            .edits
            .lock()
            .unwrap()
            .get_mut(&rev)
            .unwrap()
            .review = Some(Arc::new(AsyncMutex::new(review)));

        rebind_conn(app.handle(), &app.state::<EditState>(), "A", "B");
        let ev = wait_event(&app, &events, "editId", &rev);
        assert_eq!(
            (&ev["status"], &ev["connId"]),
            (&"draft".into(), &"B".into())
        );
        let edits = app.state::<EditState>();
        let map = edits.edits.lock().unwrap();
        assert_eq!(
            (map[&rev].info.conn(), map[&normal].info.conn()),
            ("B".into(), "A".into())
        );
    }

    #[tokio::test]
    async fn future_mtime_does_not_rehash_every_poll() {
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("a.txt");
        std::fs::write(&f, "x").unwrap();
        let future = SystemTime::now() + Duration::from_secs(3600);
        std::fs::File::options()
            .write(true)
            .open(&f)
            .unwrap()
            .set_modified(future)
            .unwrap();
        let first = stamp(&f).await.unwrap();
        // If the fake previous hash is kept, the file was not reread.
        let fake = (first.0, first.1, 42);
        assert_eq!(check_stamp(&f, Some(fake)).await, Some(fake));
    }

    // ---------- change watcher (paused clock: POLL/SETTLE in virtual time) ----------

    type Log = Arc<Mutex<Vec<(Status, Option<String>)>>>;

    /// Starts the watcher; the upload records the file's current content and fails if it starts with "fail".
    async fn start_watch(
        local: &Path,
        stop: &Arc<AtomicBool>,
    ) -> (Log, Arc<Mutex<Vec<String>>>, tokio::task::JoinHandle<()>) {
        let log: Log = Arc::default();
        let uploads: Arc<Mutex<Vec<String>>> = Arc::default();
        let first = stamp(local).await;
        let (l, u, path) = (log.clone(), uploads.clone(), local.to_path_buf());
        let task = tokio::spawn(watch(
            local.to_path_buf(),
            first,
            stop.clone(),
            move |s, m| l.lock().unwrap().push((s, m)),
            move || {
                let (u, path) = (u.clone(), path.clone());
                async move {
                    let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
                    u.lock().unwrap().push(text.clone());
                    if text.starts_with("fail") {
                        Err("no connection".to_string())
                    } else {
                        Ok(())
                    }
                }
            },
            false,
        ));
        (log, uploads, task)
    }

    async fn at(ms: u64, start: tokio::time::Instant) {
        tokio::time::sleep_until(start + Duration::from_millis(ms)).await;
    }

    #[tokio::test(start_paused = true)]
    async fn watcher_debounces_uploads_and_stops() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("a.txt");
        std::fs::write(&f, "v1").unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let t0 = tokio::time::Instant::now();
        let (log, uploads, task) = start_watch(&f, &stop).await;
        use Status::*;

        // Polling at 1000, 2000, ... ms; after each change it must stay stable for SETTLE (500 ms).
        at(1200, t0).await;
        assert!(
            uploads.lock().unwrap().is_empty(),
            "an unchanged file is not uploaded"
        );
        std::fs::write(&f, "v22").unwrap();
        at(2300, t0).await;
        std::fs::write(&f, "v333").unwrap();
        at(2800, t0).await;
        std::fs::write(&f, "v4444").unwrap();
        at(3400, t0).await;
        assert!(
            uploads.lock().unwrap().is_empty(),
            "not uploaded while writing is in progress"
        );
        at(3700, t0).await;
        // Back-to-back saves merge into one upload, the last content is sent.
        assert_eq!(*uploads.lock().unwrap(), ["v4444"]);
        assert_eq!(*log.lock().unwrap(), [(Uploading, None), (Uploaded, None)]);

        at(6700, t0).await;
        assert_eq!(
            uploads.lock().unwrap().len(),
            1,
            "the same version is not uploaded again"
        );
        std::fs::write(&f, "fail!!").unwrap();
        at(8200, t0).await;
        assert_eq!(
            log.lock().unwrap()[2..],
            [
                (Uploading, None),
                (
                    Error,
                    Some(r#"err.editor.upload|{"error":"no connection"}"#.into())
                )
            ]
        );
        // A failed version is not retried; it uploads when the user saves again.
        at(11_200, t0).await;
        assert_eq!(uploads.lock().unwrap().len(), 2);
        std::fs::write(&f, "fixed").unwrap();
        at(13_200, t0).await;
        assert_eq!(uploads.lock().unwrap().last().unwrap(), "fixed");
        assert_eq!(log.lock().unwrap().len(), 6);

        stop.store(true, Ordering::Relaxed);
        tokio::time::timeout(POLL * 2, task)
            .await
            .expect("watcher did not stop")
            .unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn watcher_ignores_missing_file_and_stop_during_settle() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("a.txt");
        std::fs::write(&f, "v1").unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let t0 = tokio::time::Instant::now();
        let (log, uploads, task) = start_watch(&f, &stop).await;

        // The editor deletes and rewrites the file (atomic save): no upload while it is missing.
        std::fs::remove_file(&f).unwrap();
        at(3200, t0).await;
        assert!(uploads.lock().unwrap().is_empty() && log.lock().unwrap().is_empty());
        std::fs::write(&f, "new").unwrap();
        at(4700, t0).await;
        assert_eq!(*uploads.lock().unwrap(), ["new"]);

        // If the file disappears during SETTLE, polling resumes (upload at 4500; polls at 5500, 6500, ...).
        at(5600, t0).await;
        std::fs::write(&f, "new2").unwrap();
        at(6700, t0).await; // change seen at 6500, SETTLE ends at 7000.
        std::fs::remove_file(&f).unwrap();
        at(8200, t0).await;
        assert_eq!(uploads.lock().unwrap().len(), 1);

        // If stopped after a change is seen but before uploading, no upload happens.
        std::fs::write(&f, "last-version").unwrap();
        at(9200, t0).await; // seen at 9000
        stop.store(true, Ordering::Relaxed);
        tokio::time::timeout(POLL * 2, task)
            .await
            .expect("watcher did not stop")
            .unwrap();
        assert_eq!(uploads.lock().unwrap().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn watcher_stop_during_upload_suppresses_result() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("a.txt");
        std::fs::write(&f, "v1").unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let log: Log = Arc::default();
        let l = log.clone();
        let first = stamp(&f).await;
        let task = tokio::spawn(watch(
            f.clone(),
            first,
            stop.clone(),
            move |s, m| l.lock().unwrap().push((s, m)),
            || async {
                tokio::time::sleep(Duration::from_secs(10)).await;
                Ok(())
            },
            false,
        ));
        std::fs::write(&f, "v22").unwrap();
        tokio::time::sleep(Duration::from_secs(3)).await;
        assert_eq!(*log.lock().unwrap(), [(Status::Uploading, None)]);
        stop.store(true, Ordering::Relaxed);
        tokio::time::timeout(Duration::from_secs(20), task)
            .await
            .unwrap()
            .unwrap();
        // No "uploaded" is emitted for a closed edit.
        assert_eq!(log.lock().unwrap().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn concurrent_watchers_are_independent() {
        let dir = tempfile::tempdir().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let mut watchers = Vec::new();
        for i in 0..4 {
            let f = dir.path().join(format!("{i}.txt"));
            std::fs::write(&f, "first").unwrap();
            watchers.push((f.clone(), start_watch(&f, &stop).await));
        }
        // Only even-numbered files change.
        for (i, (f, _)) in watchers.iter().enumerate().filter(|(i, _)| i % 2 == 0) {
            std::fs::write(f, format!("file-{i}")).unwrap();
        }
        tokio::time::sleep(Duration::from_millis(2600)).await;
        for (i, (_, (_, uploads, _))) in watchers.iter().enumerate() {
            let want: Vec<String> = if i % 2 == 0 {
                vec![format!("file-{i}")]
            } else {
                vec![]
            };
            assert_eq!(*uploads.lock().unwrap(), want, "{i}");
        }
        stop.store(true, Ordering::Relaxed);
        for (_, (_, _, task)) in watchers {
            tokio::time::timeout(POLL * 2, task).await.unwrap().unwrap();
        }
    }

    /// The editor starts without a shell, with the file path as a single argument (metacharacters are not interpreted).
    #[cfg(unix)]
    #[test]
    fn launch_passes_path_verbatim() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let editor = dir.path().join("editor");
        // A separate process writes the executable; no write handle leaks into parallel PTY forks.
        let mut fixture = Command::new("/bin/sh")
            .args(["-c", "cat > \"$1\" && chmod 755 \"$1\"", "xaxa-test"])
            .arg(&editor)
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        fixture.stdin.take().unwrap().write_all(b"#!/bin/sh\nprintf '%s|%s' \"$#\" \"$1\" > \"$0.out.tmp\" && mv \"$0.out.tmp\" \"$0.out\"\n").unwrap();
        assert!(fixture.wait().unwrap().success());
        let file = dir.path().join("a b;$(touch pwned)`id`.txt");
        launch(Some(&editor), &file).unwrap();
        let out = dir.path().join("editor.out");
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while !out.exists() {
            assert!(std::time::Instant::now() < deadline, "editor did not run");
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(
            std::fs::read_to_string(out).unwrap(),
            format!("1|{}", file.display())
        );
        assert!(!dir.path().join("pwned").exists());
        assert!(
            launch(Some(&dir.path().join("missing")), &file)
                .unwrap_err()
                .starts_with("err.editor.launch|")
        );
    }

    #[test]
    fn editor_names() {
        for bad in [
            "",
            "a/b",
            "a\\b",
            "code --wait",
            "\"code\"",
            "'code'",
            "c:code",
            "./code",
        ] {
            assert!(resolve_editor(bad, None).is_err(), "{bad:?}");
        }
        assert!(resolve_editor("xaxa-missing-editor", None).is_err());
    }

    #[test]
    fn editor_path_lookup() {
        let dir = std::env::temp_dir().join(format!("xaxa-editor-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = if cfg!(windows) {
            "myedit.cmd"
        } else {
            "myedit"
        };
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
        assert!(resolve_editor(dir.join("missing").to_str().unwrap(), None).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn risky_types() {
        assert!(!runs_when_opened("notes.txt"));
        for name in [
            "deploy.BAT",
            "deploy.bat. ",
            "run.ps1xml",
            "script.chm",
            "disk.iso",
            "x.settingcontent-ms",
        ] {
            assert!(runs_when_opened_for(name, "windows"), "{name}");
        }
        for name in [
            "run.command",
            "Tool.app",
            "init.terminal",
            "auto.workflow",
            "a.scpt",
        ] {
            assert!(runs_when_opened_for(name, "macos"), "{name}");
        }
        assert!(runs_when_opened_for("app.desktop", "linux"));
        assert!(!runs_when_opened_for("notes.txt", "macos"));
        assert!(!runs_when_opened_for("notes.txt", "windows"));
    }

    #[test]
    fn temp_name_sanitizes_cmd_metachars() {
        assert_eq!(
            sanitize_temp_name("a&b|c%d^e!f(g)h.txt"),
            "a_b_c_d_e_f_g_h.txt"
        );
        assert_eq!(
            sanitize_temp_name("normal-file_1.conf"),
            "normal-file_1.conf"
        );
    }

    #[test]
    fn check_batch_launch_blocks_cmd_metachars_on_windows() {
        let cmd = Path::new("code.cmd");
        let exe = Path::new("Code.exe");
        let bad = Path::new(r"C:\tmp\a&calc.txt");
        let ok = Path::new(r"C:\tmp\notes.txt");
        assert!(check_batch_launch(Some(cmd), bad, true).is_err());
        assert!(check_batch_launch(Some(cmd), ok, true).is_ok());
        assert!(check_batch_launch(Some(exe), bad, true).is_ok());
        assert!(check_batch_launch(Some(cmd), bad, false).is_ok());
    }

    #[test]
    fn strip_verbatim_only_when_the_plain_path_is_the_same_file() {
        let strip = |p: &str| {
            strip_verbatim(PathBuf::from(p))
                .to_string_lossy()
                .into_owned()
        };
        assert_eq!(
            strip(r"\\?\C:\Users\alice\notes.txt"),
            r"C:\Users\alice\notes.txt"
        );
        assert_eq!(
            strip(r"\\?\UNC\example.com\share\a.txt"),
            r"\\example.com\share\a.txt"
        );
        for keep in [
            r"\\?\C:\dir\trailing.",
            r"\\?\C:\dir\CON.txt",
            r"\\?\Volume{0}\a.txt",
            "/home/alice/notes.txt",
        ] {
            assert_eq!(strip(keep), keep);
        }
        let long = format!(r"\\?\C:\{}", "a".repeat(300));
        assert_eq!(strip(&long), long);
    }
}
