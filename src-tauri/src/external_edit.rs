//! External editor: watches a temporary local copy, uploads it automatically or holds it for review.
use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, SystemTime};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt, ReadBuf};
use tokio::sync::Mutex as AsyncMutex;

use crate::ftp::FtpState;
use crate::s3::S3Manager;
use crate::sftp::{self, Baseline, FNV_OFFSET, SftpState, fnv, io_err, sftp_err};
use crate::ssh::SshState;
use crate::types::CmdResult;
use crate::vault::versions::VERSIONS_MAX_SIDE_BYTES;
use crate::webdav::WebDavManager;

const SIZE_LIMIT: u64 = 100 * 1024 * 1024;
const TOO_BIG: &str = "err.editor.tooBig";
const POLL: Duration = Duration::from_secs(1);
const SETTLE: Duration = Duration::from_millis(500);
/// Marks the folder of a copy whose last save never reached the server: `cleanup` leaves it alone.
const KEEP_MARKER: &str = ".xaxa-unsaved";

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Status {
    Opened,
    Draft,
    Offline,
    Uploading,
    Uploaded,
    /// Auto mode: the server copy changed since the download/last upload, nothing was uploaded and the edit moved to review.
    Conflict,
    /// Auto mode: like Conflict for a binary or large file (no text to review): uploads stop until the user overwrites
    /// the server copy (`external_edit_overwrite`) or stops editing.
    Blocked,
    Error,
    Closed,
}

/// Where the edited file lives. SFTP streams any file up to SIZE_LIMIT; FTP, WebDAV and S3 go through the built-in
/// editor's text commands (UTF-8 text up to sftp::TEXT_LIMIT, see `write_checked`).
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Protocol {
    Sftp,
    Ftp,
    Webdav,
    S3,
}

impl Protocol {
    /// An unknown connection counts as SFTP: sftp::session then reports it.
    fn of<R: Runtime>(app: &AppHandle<R>, conn_id: &str) -> Self {
        if app.try_state::<FtpState>().is_some_and(|s| s.has(conn_id)) {
            Self::Ftp
        } else if app
            .try_state::<WebDavManager>()
            .is_some_and(|s| s.has(conn_id))
        {
            Self::Webdav
        } else if app.try_state::<S3Manager>().is_some_and(|s| s.has(conn_id)) {
            Self::S3
        } else {
            Self::Sftp
        }
    }

    /// Why an edit stopped when its connection closed
    fn closed(self) -> &'static str {
        match self {
            Self::Sftp => "err.ssh.closed",
            Self::Ftp => "err.ftp.notFound",
            Self::Webdav => "err.webdav.notFound",
            Self::S3 => "err.s3.notFound",
        }
    }
}

/// A save of a text file, kept as a file version: both sides UTF-8 without NUL and within the version size limit.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
struct Capture {
    before: String,
    after: String,
}

impl Capture {
    fn of(before: &str, after: &str) -> Option<Self> {
        let text = |t: &str| t.len() <= VERSIONS_MAX_SIDE_BYTES && !t.contains('\0');
        (text(before) && text(after)).then(|| Capture {
            before: before.to_owned(),
            after: after.to_owned(),
        })
    }
}

/// What an upload leaves for the file versions: the texts, or why there are none (too large; otherwise binary).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Saved {
    capture: Option<Capture>,
    too_large: bool,
}

impl Saved {
    /// The server held `before` and now holds `after`.
    fn of(before: &Content, after: &Content) -> Self {
        let capture = before
            .text
            .as_deref()
            .zip(after.text.as_deref())
            .and_then(|(b, a)| Capture::of(b, a));
        let max = VERSIONS_MAX_SIDE_BYTES as u64;
        Saved {
            too_large: capture.is_none() && (before.len > max || after.len > max),
            capture,
        }
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ExternalEditEvent<'a> {
    edit_id: &'a str,
    conn_id: &'a str,
    remote_path: &'a str,
    protocol: Protocol,
    status: Status,
    message: Option<String>,
    /// Only on `uploaded`, when the save can be kept as a file version
    capture: Option<&'a Capture>,
    /// `uploaded` without a capture because a side is over the version size limit (not binary)
    too_large: bool,
}

struct EditInfo {
    edit_id: String,
    /// On reconnect a review edit moves to the new connection (`rebind_conn`).
    conn_id: Mutex<String>,
    remote_path: String,
    protocol: Protocol,
}

impl EditInfo {
    fn conn(&self) -> String {
        self.conn_id.lock().unwrap().clone()
    }

    fn emit<R: Runtime>(&self, app: &AppHandle<R>, status: Status, message: Option<String>) {
        self.emit_saved(app, status, message, None);
    }

    fn emit_saved<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        status: Status,
        message: Option<String>,
        saved: Option<&Saved>,
    ) {
        let conn_id = self.conn();
        let ev = ExternalEditEvent {
            edit_id: &self.edit_id,
            conn_id: &conn_id,
            remote_path: &self.remote_path,
            protocol: self.protocol,
            status,
            message,
            capture: saved.and_then(|s| s.capture.as_ref()),
            too_large: saved.is_some_and(|s| s.too_large),
        };
        let _ = app.emit("external-edit", ev);
    }
}

struct Edit {
    info: Arc<EditInfo>,
    dir: PathBuf,
    stop: Arc<AtomicBool>,
    review: Option<Arc<AsyncMutex<Review>>>,
    auto: Arc<Auto>,
}

/// Auto upload state. Memory only: the plaintext stays nowhere on disk but the 0600 temp copy.
#[derive(Default)]
struct Auto {
    local: PathBuf,
    /// What the server holds since the download / last upload
    baseline: AsyncMutex<Content>,
    /// The server copy changed and there is no text to review: nothing is uploaded until the user overwrites
    blocked: AtomicBool,
    /// The last upload failed: the user has been told that this save is not on the server
    failed: AtomicBool,
    /// Hash of a newer server copy written to `local` (`refresh`): the watcher must not send it back
    refreshed: Mutex<Option<u64>>,
    /// Server texts `refresh` replaced since the last upload (None: not kept): an editor window may still show one
    superseded: Mutex<Vec<Option<String>>>,
    /// The connection was lost: nothing is uploaded any more and `settle_lost` decides what happens to the edit
    lost: AtomicBool,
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

async fn finish_async<R: Runtime>(app: &AppHandle<R>, edit: Edit, message: Option<String>) {
    edit.stop.store(true, Ordering::Relaxed);
    remove_dir_async(&edit.dir).await;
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

async fn remove_dir_async(dir: &Path) {
    if let Err(e) = tokio::fs::remove_dir_all(dir).await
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

/// The connection was closed on purpose: stops its edits. Review edits stay offline; lost ones are up to `settle_lost`.
pub fn drop_conn<R: Runtime>(app: &AppHandle<R>, state: &EditState, conn_id: &str) {
    let mut map = state.edits.lock().unwrap();
    let reviews: Vec<_> = map
        .values()
        .filter(|edit| edit.info.conn() == conn_id && edit.review.is_some())
        .map(|edit| edit.info.clone())
        .collect();
    let ids: Vec<String> = map
        .iter()
        .filter(|(_, e)| {
            e.info.conn() == conn_id && e.review.is_none() && !e.auto.lost.load(Ordering::Relaxed)
        })
        .map(|(id, _)| id.clone())
        .collect();
    let edits: Vec<Edit> = ids.iter().filter_map(|id| map.remove(id)).collect();
    drop(map);
    for info in reviews {
        info.emit(app, Status::Offline, None);
    }
    for e in edits {
        let closed = e.info.protocol.closed();
        finish(app, e, Some(closed.into()));
    }
}

/// The connection was lost: like `drop_conn`, but an edit with a save the server does not have is kept.
pub fn conn_lost<R: Runtime>(app: &AppHandle<R>, state: &EditState, conn_id: &str) {
    for edit in state.edits.lock().unwrap().values() {
        if edit.info.conn() == conn_id {
            lose(app, edit, conn_id);
        }
    }
    drop_conn(app, state, conn_id);
}

/// Ends the uploads of an auto edit whose connection `conn_id` is gone.
fn lose<R: Runtime>(app: &AppHandle<R>, edit: &Edit, conn_id: &str) {
    if edit.review.is_none() && !edit.auto.lost.swap(true, Ordering::Relaxed) {
        tauri::async_runtime::spawn(settle_lost(
            app.clone(),
            edit.info.clone(),
            edit.auto.clone(),
            edit.dir.clone(),
            conn_id.to_string(),
        ));
    }
}

/// A lost auto edit ends if the server has its last save. Otherwise the text becomes a review edit; a binary or large
/// file cannot be reviewed, so its folder is left to the user.
async fn settle_lost<R: Runtime>(
    app: AppHandle<R>,
    info: Arc<EditInfo>,
    auto: Arc<Auto>,
    dir: PathBuf,
    lost_conn: String,
) {
    // An upload in flight holds the lock until it has failed or finished
    let baseline = auto.baseline.lock().await;
    let saved = match tokio::fs::metadata(&auto.local).await {
        Ok(m) => m.len() == baseline.len && hash_file(&auto.local).await == Some(baseline.hash),
        Err(_) => false,
    };
    let edits = app.state::<EditState>();
    let remove = || edits.edits.lock().unwrap().remove(&info.edit_id);
    if saved {
        if let Some(edit) = remove() {
            finish_async(&app, edit, Some(info.protocol.closed().into())).await;
        }
        return;
    }
    if let Err(e) = tokio::fs::write(dir.join(KEEP_MARKER), "").await {
        eprintln!("Could not mark the unsaved copy in {}: {e}", dir.display());
    }
    let message = Some(crate::err!("err.editor.kept", path = dir.display()));
    if to_review(&edits, &info, &auto.local, baseline.text.clone()) {
        let status = if info.conn() == lost_conn {
            Status::Offline
        } else {
            Status::Draft
        };
        info.emit(&app, status, message);
    } else if let Some(edit) = remove() {
        edit.stop.store(true, Ordering::Relaxed);
        info.emit(&app, Status::Closed, message);
    }
}

/// On reconnect pending review edits move to the new connection (so they do not stay offline). The connection may still
/// be open (a forced reconnect): its auto edits are lost with it.
pub fn rebind_conn<R: Runtime>(
    app: &AppHandle<R>,
    state: &EditState,
    old_conn_id: &str,
    new_conn_id: &str,
) {
    let mut infos = Vec::new();
    for edit in state.edits.lock().unwrap().values() {
        if edit.info.conn() == old_conn_id {
            *edit.info.conn_id.lock().unwrap() = new_conn_id.to_string();
            if edit.review.is_some() {
                infos.push(edit.info.clone());
            }
            lose(app, edit, old_conn_id);
        }
    }
    for info in infos {
        info.emit(app, Status::Draft, None);
    }
}

/// Deletes temporary copies left over from previous sessions at app startup (they may contain secrets), except those the
/// user was told are kept (`settle_lost`).
pub fn cleanup<R: Runtime>(app: &AppHandle<R>) {
    let Ok(root) = edits_root(app) else { return };
    let Ok(entries) = std::fs::read_dir(&root) else {
        return;
    };
    let mut kept = false;
    for entry in entries.flatten() {
        if entry.path().join(KEEP_MARKER).exists() {
            kept = true;
        } else {
            remove_dir(&entry.path());
        }
    }
    if !kept {
        remove_dir(&root);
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
    let editor = tokio::task::spawn_blocking(move || -> CmdResult<Option<PathBuf>> {
        let path_var = std::env::var_os("PATH");
        let resolved = match editor.as_deref().map(str::trim) {
            None | Some("") => None,
            Some(e) => Some(resolve_editor(e, path_var.as_deref())?),
        };
        // On Linux xdg-open may open .html/.svg in a browser: known text editors are tried first.
        Ok(resolved.or_else(|| default_text_editor(path_var.as_deref())))
    })
    .await
    .map_err(|e| e.to_string())??;
    let protocol = Protocol::of(&app, &conn_id);
    let s = match protocol {
        Protocol::Sftp => Some(sftp::session(&ssh, &st, &conn_id).await?),
        _ => None,
    };
    // Different spellings of the same file (`/a//b`, symlink) must not open two separate edits.
    let remote_path = match &s {
        Some(s) => s
            .canonicalize(&remote_path)
            .await
            .map_err(|e| sftp::session_err(&st, &conn_id, s, e))?,
        None => remote_path,
    };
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

    let existing = {
        let active = edits.edits.lock().unwrap();
        if let Some((id, edit)) = active
            .iter()
            .find(|(_, edit)| edit.info.conn() == conn_id && edit.info.remote_path == remote_path)
        {
            // If already open in the same mode (normal or review), bring the existing copy to front instead of opening a new one.
            if review == edit.review.is_some() {
                let auto = (!review).then(|| (edit.info.clone(), edit.auto.clone()));
                Some((id.clone(), edit.dir.join(&local_name), auto))
            } else {
                return Err("err.editor.alreadyOpen".into());
            }
        } else {
            None
        }
    };
    if let Some((id, path, auto)) = existing {
        if let Some((info, auto)) = auto {
            // Without the server the copy that is open is still the one to show
            let _ = refresh(&app, &info, &auto).await;
        }
        launch_async(editor, path).await?;
        return Ok(id);
    }

    let target = review.then(|| remote_path.clone());
    // FTP, WebDAV and S3 text reads refuse a file over sftp::TEXT_LIMIT themselves.
    if let Some(s) = &s {
        let meta = s
            .metadata(&remote_path)
            .await
            .map_err(|e| sftp::session_err(&st, &conn_id, s, e))?;
        if meta.is_dir() {
            return Err("err.editor.folder".into());
        }
        if meta.len() > SIZE_LIMIT {
            return Err(TOO_BIG.into());
        }
    }

    let edit_id = uuid::Uuid::new_v4().to_string();
    let dir = edits_root(&app)?.join(&edit_id);
    let local = dir.join(&local_name);
    let prepared = async {
        make_dir(&dir).await?;
        let (review, baseline) = if let Some(target) = target {
            let baseline = match &s {
                Some(s) => sftp::read_text(s, &target).await?,
                None => read_text(&app, protocol, &conn_id, &target).await?.0,
            };
            download(baseline.as_bytes(), &local).await?;
            let review = Review {
                local: local.clone(),
                target,
                baseline,
            };
            (Some(Arc::new(AsyncMutex::new(review))), Content::default())
        } else if let Some(s) = &s {
            let meta = s
                .metadata(&remote_path)
                .await
                .map_err(|e| sftp::session_err(&st, &conn_id, s, e))?;
            sftp::refuse_special(&meta)?;
            let file = s
                .open(&remote_path)
                .await
                .map_err(|e| sftp::session_err(&st, &conn_id, s, e))?;
            (None, download(file, &local).await?)
        } else {
            let (text, _) = read_text(&app, protocol, &conn_id, &remote_path).await?;
            (None, download(text.as_bytes(), &local).await?)
        };
        let first = stamp(&local).await;
        launch_async(editor, local.clone()).await?;
        Ok::<_, String>((first, review, baseline))
    }
    .await;
    let (first, review_state, baseline) = match prepared {
        Ok(f) => f,
        Err(e) => {
            remove_dir_async(&dir).await;
            return Err(e);
        }
    };

    let info = Arc::new(EditInfo {
        edit_id: edit_id.clone(),
        conn_id: Mutex::new(conn_id.clone()),
        remote_path,
        protocol,
    });
    let stop = Arc::new(AtomicBool::new(false));
    let auto = Arc::new(Auto {
        local: local.clone(),
        baseline: AsyncMutex::new(baseline),
        ..Auto::default()
    });
    let edit = Edit {
        info: info.clone(),
        dir,
        stop: stop.clone(),
        review: review_state,
        auto: auto.clone(),
    };
    edits.edits.lock().unwrap().insert(edit_id.clone(), edit);
    let emit = {
        let (app, info) = (app.clone(), info.clone());
        move |status, message, saved: Option<Saved>| {
            info.emit_saved(&app, status, message, saved.as_ref())
        }
    };
    let (up_app, up_info, up_auto) = (app.clone(), info.clone(), auto.clone());
    let reupload = move || {
        let (app, info, auto) = (up_app.clone(), up_info.clone(), up_auto.clone());
        async move { upload(&app, &info, &auto).await }
    };
    tokio::spawn(watch(local, first, stop, emit, reupload, review, auto));
    info.emit(&app, Status::Opened, None);

    // If the connection closed meanwhile, drop_conn has not seen this entry.
    let closed = match protocol {
        Protocol::Sftp => ssh.handle(&conn_id).is_err(),
        p => Protocol::of(&app, &conn_id) != p,
    };
    if closed {
        if review {
            info.emit(&app, Status::Offline, None);
            return Ok(edit_id);
        }
        let edit = edits.edits.lock().unwrap().remove(&edit_id);
        if let Some(e) = edit {
            finish_async(&app, e, Some(protocol.closed().into())).await;
        }
        return Err(protocol.closed().into());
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
        None => {
            send_last_save(&app, &edits, &edit_id).await?;
            None
        }
    };
    let edit = edits.edits.lock().unwrap().remove(&edit_id);
    if let Some(e) = edit {
        finish_async(&app, e, None).await;
    }
    Ok(())
}

/// The watcher needs a moment to notice a save: one made right before Stop is uploaded here, not deleted with the copy.
/// What the user was told is not on the server (failed, blocked, still uploading) is left to the UI's question.
async fn send_last_save<R: Runtime>(
    app: &AppHandle<R>,
    edits: &EditState,
    edit_id: &str,
) -> CmdResult<()> {
    let edit = edits
        .edits
        .lock()
        .unwrap()
        .get(edit_id)
        .map(|edit| (edit.info.clone(), edit.auto.clone()));
    let Some((info, auto)) = edit else {
        return Ok(());
    };
    let told = [&auto.failed, &auto.blocked, &auto.lost];
    let Some(sent) = auto.baseline.try_lock().ok().map(|b| b.hash) else {
        return Ok(());
    };
    if told.iter().any(|flag| flag.load(Ordering::Relaxed))
        || hash_file(&auto.local).await.is_none_or(|now| now == sent)
    {
        return Ok(());
    }
    let mut last = stamp(&auto.local).await;
    loop {
        tokio::time::sleep(SETTLE).await;
        let now = stamp(&auto.local).await;
        if now == last {
            break;
        }
        last = now;
    }
    info.emit(app, Status::Uploading, None);
    match upload(app, &info, &auto).await {
        Ok(Upload::Done(saved)) => {
            info.emit_saved(app, Status::Uploaded, None, Some(&saved));
            Ok(())
        }
        Ok(Upload::Conflict) => {
            info.emit(app, Status::Conflict, None);
            Err(CONFLICT.into())
        }
        Ok(Upload::Blocked) => {
            info.emit(app, Status::Blocked, None);
            Err(CONFLICT.into())
        }
        Err(e) => {
            let message = crate::err!("err.editor.upload", error = e);
            info.emit(app, Status::Error, Some(message.clone()));
            Err(message)
        }
    }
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
    app: AppHandle,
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
        if info.protocol != Protocol::Sftp {
            return Ok(read_text(&app, info.protocol, &conn_id, &review.target)
                .await?
                .0);
        }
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
    if info.protocol == Protocol::Sftp {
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
    } else {
        write_text(&app, &info, &review.baseline, &draft).await?;
    }
    let saved = Saved {
        capture: Capture::of(&review.baseline, &draft),
        // Both sides are within sftp::TEXT_LIMIT, the version size limit
        too_large: false,
    };
    review.baseline = draft;
    // The server has it now: a leftover copy is cleaned up again at the next start
    let _ = tokio::fs::remove_file(review.local.with_file_name(KEEP_MARKER)).await;
    info.emit_saved(&app, Status::Uploaded, None, Some(&saved));
    Ok(())
}

/// A blocked auto edit (`Status::Blocked`): the user confirmed replacing the changed server copy with the local copy.
/// Auto upload resumes with this upload as the baseline.
#[tauri::command]
pub async fn external_edit_overwrite(
    app: AppHandle,
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    edits: State<'_, EditState>,
    edit_id: String,
) -> CmdResult<()> {
    tokio::task::spawn_blocking(|| crate::vault::read(|_| Ok(())))
        .await
        .map_err(|e| e.to_string())??;
    let (info, stop, auto) = {
        let active = edits.edits.lock().unwrap();
        let edit = active.get(&edit_id).ok_or("err.editor.reviewMissing")?;
        (edit.info.clone(), edit.stop.clone(), edit.auto.clone())
    };
    let mut baseline = auto.baseline.lock().await;
    if stop.load(Ordering::Relaxed) || !auto.blocked.load(Ordering::Relaxed) {
        return Err("err.editor.reviewMissing".into());
    }
    info.emit(&app, Status::Uploading, None);
    let conn_id = info.conn();
    let r = async {
        let s = sftp::session(&ssh, &st, &conn_id).await?;
        let r = forced_upload(&mut baseline, &auto.local, async |src| {
            sftp::write_stream(&s, &info.remote_path, src, SIZE_LIMIT, None).await
        })
        .await;
        sftp::evict_if_dead(&st, &conn_id, &r).await;
        r
    }
    .await;
    match r {
        Ok(saved) => {
            auto.blocked.store(false, Ordering::Relaxed);
            auto.superseded.lock().unwrap().clear();
            info.emit_saved(&app, Status::Uploaded, None, Some(&saved));
            Ok(())
        }
        Err(e) => {
            // Still blocked: the list keeps offering Overwrite / Stop
            info.emit(&app, Status::Blocked, None);
            Err(e)
        }
    }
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
/// Returns what was downloaded: the auto mode's first baseline.
async fn download(src: impl AsyncRead + Unpin, local: &Path) -> CmdResult<Content> {
    let mut opts = tokio::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    opts.mode(0o600);
    let mut dst = opts.open(local).await.map_err(io_err)?;
    let mut src = Hashing::new(src.take(SIZE_LIMIT + 1), true);
    let n = tokio::io::copy(&mut src, &mut dst).await.map_err(io_err)?;
    if n > SIZE_LIMIT {
        return Err(TOO_BIG.into());
    }
    dst.flush().await.map_err(io_err)?;
    dst.sync_all().await.map_err(io_err)?;
    Ok(src.content())
}

/// What a file held: size and FNV-1a hash (the conflict check), plus the text itself when it is UTF-8 within the
/// version size limit (file versions, the review baseline after a conflict). Memory only.
#[derive(Default, Debug, PartialEq, Eq)]
struct Content {
    len: u64,
    hash: u64,
    text: Option<String>,
}

impl Content {
    /// What the write path compares right before replacing the server copy: the text if kept, else size and hash.
    fn baseline(&self) -> Baseline<'_> {
        match &self.text {
            Some(text) => Baseline::Text(text),
            None => Baseline::Hash {
                len: self.len,
                hash: self.hash,
            },
        }
    }
}

/// Hashes what is read through it and, up to the version limit, keeps it: the baseline is exactly the bytes that were
/// downloaded or uploaded, even if the editor rewrites the local file meanwhile.
struct Hashing<R> {
    inner: R,
    len: u64,
    hash: u64,
    kept: Option<Vec<u8>>,
}

impl<R> Hashing<R> {
    fn new(inner: R, keep: bool) -> Self {
        Hashing {
            inner,
            len: 0,
            hash: FNV_OFFSET,
            kept: keep.then(Vec::new),
        }
    }

    fn content(self) -> Content {
        Content {
            len: self.len,
            hash: self.hash,
            text: self.kept.and_then(|b| String::from_utf8(b).ok()),
        }
    }
}

impl<R: AsyncRead + Unpin> AsyncRead for Hashing<R> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        let this = self.get_mut();
        let start = buf.filled().len();
        let poll = Pin::new(&mut this.inner).poll_read(cx, buf);
        if let Poll::Ready(Ok(())) = poll {
            let new = &buf.filled()[start..];
            this.hash = fnv(this.hash, new);
            this.len += new.len() as u64;
            if this.len > VERSIONS_MAX_SIDE_BYTES as u64 {
                this.kept = None;
            } else if let Some(kept) = &mut this.kept {
                kept.extend_from_slice(new);
            }
        }
        poll
    }
}

enum Upload {
    Done(Saved),
    /// The server copy changed; the edit is now a review edit
    Conflict,
    /// The server copy changed and there is no text to review: auto upload stopped (`Auto::blocked`)
    Blocked,
}

const CONFLICT: &str = "err.editor.conflict";

/// Opens the local copy for upload, refusing one over the size limit.
async fn open_local(local: &Path) -> CmdResult<tokio::fs::File> {
    let file = tokio::fs::File::open(local).await.map_err(io_err)?;
    if file.metadata().await.map_err(io_err)?.len() > SIZE_LIMIT {
        return Err(TOO_BIG.into());
    }
    Ok(file)
}

/// Auto mode: uploads `local` only while the server still holds `baseline`, which then becomes what was uploaded. A
/// changed server copy is not touched: before the upload starts its size (`size`) and, up to the version limit, its
/// hash (`remote`) are compared (no wasted upload), and the write path compares again right before the temp file
/// replaces it (`write` gets the baseline for that). A larger file is read in full only by that last check, not twice.
async fn checked_upload(
    baseline: &mut Content,
    local: &Path,
    size: impl AsyncFnOnce() -> CmdResult<u64>,
    remote: impl AsyncFnOnce() -> CmdResult<(u64, u64)>,
    write: impl AsyncFnOnce(&mut Hashing<tokio::fs::File>, Baseline<'_>) -> CmdResult<()>,
) -> CmdResult<Upload> {
    let file = open_local(local).await?;
    if size().await? != baseline.len
        || (baseline.len <= VERSIONS_MAX_SIDE_BYTES as u64
            && remote().await? != (baseline.len, baseline.hash))
    {
        return Ok(Upload::Conflict);
    }
    let mut src = Hashing::new(file, true);
    match write(&mut src, baseline.baseline()).await {
        Err(e) if e == CONFLICT => return Ok(Upload::Conflict),
        r => r?,
    }
    let uploaded = src.content();
    let saved = Saved::of(baseline, &uploaded);
    *baseline = uploaded;
    Ok(Upload::Done(saved))
}

/// Uploads `local` whatever the server holds (the user confirmed); the baseline becomes what was uploaded.
async fn forced_upload(
    baseline: &mut Content,
    local: &Path,
    write: impl AsyncFnOnce(&mut Hashing<tokio::fs::File>) -> CmdResult<()>,
) -> CmdResult<Saved> {
    let mut src = Hashing::new(open_local(local).await?, true);
    write(&mut src).await?;
    let uploaded = src.content();
    // The replaced server text is unknown: no capture
    let saved = Saved::of(&Content::default(), &uploaded);
    *baseline = uploaded;
    Ok(saved)
}

/// The built-in editor's text read, with WebDAV's ETag.
async fn read_text<R: Runtime>(
    app: &AppHandle<R>,
    protocol: Protocol,
    conn_id: &str,
    path: &str,
) -> CmdResult<(String, Option<String>)> {
    let (conn_id, path) = (conn_id.to_owned(), path.to_owned());
    match protocol {
        Protocol::Sftp => Ok((
            sftp::sftp_read_text(app.state(), app.state(), conn_id, path).await?,
            None,
        )),
        Protocol::Ftp => Ok((
            crate::ftp::ftp_read_text(app.state(), conn_id, path).await?,
            None,
        )),
        Protocol::Webdav => crate::webdav::webdav_read_text(app.state(), conn_id, path).await,
        Protocol::S3 => Ok((
            crate::s3::s3_read_text(app.state(), conn_id, path).await?,
            None,
        )),
    }
}

/// The built-in editor's text write; WebDAV sends `etag` as If-Match.
async fn put_text<R: Runtime>(
    app: &AppHandle<R>,
    protocol: Protocol,
    conn_id: &str,
    path: &str,
    text: &str,
    etag: Option<String>,
) -> CmdResult<()> {
    let (conn_id, path, text) = (conn_id.to_owned(), path.to_owned(), text.to_owned());
    match protocol {
        Protocol::Sftp => {
            sftp::sftp_write_text(app.state(), app.state(), conn_id, path, text, None).await
        }
        Protocol::Ftp => crate::ftp::ftp_write_text(app.state(), conn_id, path, text).await,
        Protocol::Webdav => {
            crate::webdav::webdav_write_text(app.state(), conn_id, path, text, etag)
                .await
                .map(drop)
        }
        Protocol::S3 => crate::s3::s3_write_text(app.state(), conn_id, path, text).await,
    }
}

/// The server file became binary or too large to read as text
fn unreadable(e: &str) -> bool {
    e == "err.sftp.notText" || e == "err.sftp.tooBig"
}

/// FTP, WebDAV and S3 have no write that checks the server copy itself (SFTP: sftp::Baseline): it is read and compared
/// with `baseline` right before `write`, which gets the read's ETag (WebDAV then writes only if it is unchanged).
/// shortcut: FTP and S3 overwrite a change made between that read and the write; use a conditional write once they have one.
async fn write_checked(
    read: impl AsyncFnOnce() -> CmdResult<(String, Option<String>)>,
    baseline: &str,
    write: impl AsyncFnOnce(Option<String>) -> CmdResult<()>,
) -> CmdResult<()> {
    let (current, etag) = match read().await {
        Err(e) if unreadable(&e) => return Err(CONFLICT.into()),
        r => r?,
    };
    if current != baseline {
        return Err(CONFLICT.into());
    }
    write(etag).await
}

/// Writes `text` over the edit's server file while it still holds `baseline` (FTP, WebDAV, S3; see `write_checked`).
async fn write_text<R: Runtime>(
    app: &AppHandle<R>,
    info: &EditInfo,
    baseline: &str,
    text: &str,
) -> CmdResult<()> {
    let (conn_id, path) = (info.conn(), info.remote_path.as_str());
    write_checked(
        async || read_text(app, info.protocol, &conn_id, path).await,
        baseline,
        async |etag| put_text(app, info.protocol, &conn_id, path, text, etag).await,
    )
    .await
}

/// Auto mode on FTP, WebDAV and S3: the local copy (UTF-8 within sftp::TEXT_LIMIT) is written while the server still
/// holds the baseline text (`write` gets both), which then becomes what was uploaded.
async fn text_upload(
    baseline: &mut Content,
    local: &Path,
    write: impl AsyncFnOnce(&str, &str) -> CmdResult<()>,
) -> CmdResult<Upload> {
    // Downloaded through a text read: always kept (TEXT_LIMIT is the version limit)
    let Some(before) = baseline.text.as_deref() else {
        return Ok(Upload::Conflict);
    };
    let text = draft_text(local).await?;
    match write(before, &text).await {
        Err(e) if e == CONFLICT => return Ok(Upload::Conflict),
        r => r?,
    }
    let uploaded = Content {
        len: text.len() as u64,
        hash: fnv(FNV_OFFSET, text.as_bytes()),
        text: (text.len() <= VERSIONS_MAX_SIDE_BYTES).then_some(text),
    };
    let saved = Saved::of(baseline, &uploaded);
    *baseline = uploaded;
    Ok(Upload::Done(saved))
}

/// After a conflict the auto edit becomes a review edit: nothing is uploaded until the user saves it from the diff,
/// and like any review edit it survives a reconnect. False if the edit is gone or has no text baseline to diff.
fn to_review(state: &EditState, info: &EditInfo, local: &Path, baseline: Option<String>) -> bool {
    let Some(baseline) = baseline else {
        return false;
    };
    let mut edits = state.edits.lock().unwrap();
    let Some(edit) = edits.get_mut(&info.edit_id) else {
        return false;
    };
    edit.review.get_or_insert_with(|| {
        Arc::new(AsyncMutex::new(Review {
            local: local.to_path_buf(),
            target: info.remote_path.clone(),
            baseline,
        }))
    });
    true
}

/// Before an open edit is shown again: a local copy without changes of its own is replaced by what the server holds now.
async fn refresh(app: &AppHandle, info: &EditInfo, auto: &Auto) -> CmdResult<()> {
    let mut baseline = auto.baseline.lock().await;
    if hash_file(&auto.local).await != Some(baseline.hash) {
        return Ok(());
    }
    let (conn_id, path) = (info.conn(), info.remote_path.as_str());
    let fresh = auto.local.with_file_name(".xaxa-fresh");
    let _ = tokio::fs::remove_file(&fresh).await;
    let content = if info.protocol == Protocol::Sftp {
        let (ssh, st) = (app.state::<SshState>(), app.state::<SftpState>());
        let s = sftp::session(&ssh, &st, &conn_id).await?;
        sftp::refuse_special(&s.metadata(path).await.map_err(sftp_err)?)?;
        let file = s.open(path).await.map_err(sftp_err)?;
        download(file, &fresh).await
    } else {
        let (text, _) = read_text(app, info.protocol, &conn_id, path).await?;
        download(text.as_bytes(), &fresh).await
    };
    // A save made while it was downloaded stays
    let changed = content.as_ref().is_ok_and(|content| *content != *baseline)
        && hash_file(&auto.local).await == Some(baseline.hash);
    if changed {
        *auto.refreshed.lock().unwrap() = content.as_ref().ok().map(|content| content.hash);
        tokio::fs::rename(&fresh, &auto.local)
            .await
            .map_err(io_err)?;
        let old = std::mem::replace(&mut *baseline, content?);
        auto.superseded.lock().unwrap().push(old.text);
    } else {
        let _ = tokio::fs::remove_file(&fresh).await;
        content?;
    }
    Ok(())
}

/// Whether `draft` was made from the text `new` rather than from the older `old`: it has every line `new` added and
/// none that `new` removed. Texts that differ in no line (only in their order) cannot be told apart: false.
fn made_from_newer(draft: &str, old: &str, new: &str) -> bool {
    let mut lines: HashMap<&str, [usize; 3]> = HashMap::new();
    for (i, text) in [draft, old, new].into_iter().enumerate() {
        for line in text.lines() {
            lines.entry(line).or_default()[i] += 1;
        }
    }
    let mut changed = lines.values().filter(|[_, old, new]| old != new).peekable();
    changed.peek().is_some()
        && changed.all(|[draft, old, new]| {
            if new > old {
                draft >= new
            } else {
                draft <= new
            }
        })
}

/// After `refresh` a window that still shows the older text can save it: uploading that would undo the change on the
/// server. Returns the older text to review the save against, or None if the save is based on what the server holds.
async fn outdated(auto: &Auto, baseline: &Content) -> Option<Option<String>> {
    let older = auto.superseded.lock().unwrap().clone();
    let first = older.first()?.clone();
    let draft = draft_text(&auto.local).await.ok();
    let newer = draft
        .zip(baseline.text.as_deref())
        .is_some_and(|(draft, new)| {
            older.iter().all(|old| {
                old.as_ref()
                    .is_some_and(|old| made_from_newer(&draft, old, new))
            })
        });
    (!newer).then_some(first)
}

async fn upload<R: Runtime>(app: &AppHandle<R>, info: &EditInfo, auto: &Auto) -> CmdResult<Upload> {
    let mut baseline = auto.baseline.lock().await;
    let outdated = outdated(auto, &baseline).await;
    let r = if outdated.is_some() {
        Ok(Upload::Conflict)
    } else if info.protocol == Protocol::Sftp {
        let (ssh, st, conn_id) = (
            app.state::<SshState>(),
            app.state::<SftpState>(),
            info.conn(),
        );
        let s = sftp::session(&ssh, &st, &conn_id).await?;
        let path = info.remote_path.as_str();
        let r = checked_upload(
            &mut baseline,
            &auto.local,
            async || Ok(s.metadata(path).await.map_err(sftp_err)?.len()),
            async || sftp::fingerprint(&s, path, SIZE_LIMIT).await,
            // If the stream reaches the size limit before the target changes, check whether there is extra data.
            async |src, base| sftp::write_stream(&s, path, src, SIZE_LIMIT, Some(base)).await,
        )
        .await;
        sftp::evict_if_dead(&st, &conn_id, &r).await;
        r
    } else {
        text_upload(&mut baseline, &auto.local, async |before, text| {
            write_text(app, info, before, text).await
        })
        .await
    };
    auto.failed.store(r.is_err(), Ordering::Relaxed);
    match r? {
        Upload::Conflict
            if !to_review(
                &app.state::<EditState>(),
                info,
                &auto.local,
                outdated.unwrap_or_else(|| baseline.text.clone()),
            ) =>
        {
            // Binary or too large to diff: no more uploads until the user overwrites or stops (not one error per save).
            auto.blocked.store(true, Ordering::Relaxed);
            Ok(Upload::Blocked)
        }
        done => {
            auto.superseded.lock().unwrap().clear();
            Ok(done)
        }
    }
}

type Stamp = (SystemTime, u64, u64);

async fn hash_file(p: &Path) -> Option<u64> {
    let file = tokio::fs::File::open(p).await.ok()?;
    let mut src = Hashing::new(file, false);
    tokio::io::copy(&mut src, &mut tokio::io::sink())
        .await
        .ok()?;
    Some(src.hash)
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
async fn watch<F: Future<Output = CmdResult<Upload>>>(
    local: PathBuf,
    mut last: Option<Stamp>,
    stop: Arc<AtomicBool>,
    emit: impl Fn(Status, Option<String>, Option<Saved>),
    upload: impl Fn() -> F,
    mut review: bool,
    auto: Arc<Auto>,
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
        if auto
            .refreshed
            .lock()
            .unwrap()
            .take_if(|hash| *hash == cur.2)
            .is_some()
        {
            continue;
        }
        review |= auto.lost.load(Ordering::Relaxed);
        if review {
            emit(Status::Draft, None, None);
            continue;
        }
        // Blocked: saves wait for the user's Overwrite (which sends the latest local copy) or Stop
        if auto.blocked.load(Ordering::Relaxed) {
            continue;
        }
        emit(Status::Uploading, None, None);
        let r = upload().await;
        if stop.load(Ordering::Relaxed) {
            return;
        }
        match r {
            Ok(Upload::Done(saved)) => emit(Status::Uploaded, None, Some(saved)),
            Ok(Upload::Conflict) => {
                review = true;
                emit(Status::Conflict, None, None);
            }
            Ok(Upload::Blocked) => emit(Status::Blocked, None, None),
            // The connection went down with the upload: `settle_lost` reports the edit
            Err(_) if auto.lost.load(Ordering::Relaxed) => {}
            Err(e) => emit(
                Status::Error,
                Some(crate::err!("err.editor.upload", error = e)),
                None,
            ),
        }
    }
}

/// Sends the local file to the selected editor.
#[tauri::command(async)]
pub fn external_edit_local(path: String, editor: Option<String>) -> CmdResult<()> {
    let run = || external_edit_local_blocking(path, editor);
    if tokio::runtime::Handle::try_current()
        .is_ok_and(|h| h.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread)
    {
        tokio::task::block_in_place(run)
    } else {
        run()
    }
}

fn external_edit_local_blocking(path: String, editor: Option<String>) -> CmdResult<()> {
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
    if name
        .trim_end_matches(['.', ' '])
        .eq_ignore_ascii_case(KEEP_MARKER)
    {
        return format!("_{name}");
    }
    name.chars()
        .map(|c| match c {
            '&' | '|' | '%' | '^' | '!' | '(' | ')' => '_',
            _ => c,
        })
        .collect()
}

/// "Opening" these types with the default app runs them (e.g. .bat on Windows); an editor must be chosen for them.
pub(crate) fn runs_when_opened(name: &str) -> bool {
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

async fn launch_async(editor: Option<PathBuf>, file: PathBuf) -> CmdResult<()> {
    tokio::task::spawn_blocking(move || launch(editor.as_deref(), &file))
        .await
        .map_err(|e| e.to_string())?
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
    let mut child = crate::local::host_env(cmd)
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

fn editor_goto_args(
    stem: &str,
    file: &Path,
    line: Option<u32>,
    col: Option<u32>,
) -> Vec<std::ffi::OsString> {
    let goto_target = line.map(|l| match col {
        Some(c) if c > 0 => format!("{}:{l}:{c}", file.display()),
        _ => format!("{}:{l}", file.display()),
    });
    if let Some(target) = goto_target {
        if matches!(
            stem,
            "code" | "code-insiders" | "cursor" | "windsurf" | "codium" | "vscodium" | "agy"
        ) {
            vec![
                std::ffi::OsString::from("--goto"),
                std::ffi::OsString::from(target),
            ]
        } else if matches!(stem, "zed" | "subl" | "sublime_text" | "helix" | "hx") {
            vec![std::ffi::OsString::from(target)]
        } else {
            vec![file.as_os_str().to_os_string()]
        }
    } else {
        vec![file.as_os_str().to_os_string()]
    }
}

/// Opens an existing local file in the user's configured external editor, jumping to `line`/`col`
/// for editors that support goto flags (`code`, `cursor`, `windsurf`, `codium`, `zed`, `subl`).
pub(crate) fn open_local_in_editor(
    editor: &str,
    file: &Path,
    line: Option<u32>,
    col: Option<u32>,
) -> CmdResult<()> {
    let path_var = std::env::var_os("PATH");
    let resolved = resolve_editor(editor.trim(), path_var.as_deref())?;
    check_batch_launch(Some(&resolved), file, cfg!(windows))?;
    let stem = resolved
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut cmd = Command::new(&resolved);
    #[cfg(windows)]
    if resolved
        .extension()
        .is_some_and(|x| x.eq_ignore_ascii_case("cmd") || x.eq_ignore_ascii_case("bat"))
    {
        std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x0800_0000);
    }
    cmd.args(editor_goto_args(&stem, file, line, col));
    let mut child = crate::local::host_env(&mut cmd)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| crate::err!("err.editor.launch", error = e))?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn editor_goto_args_formats_flags_by_editor_family() {
        let p = Path::new("/proj/src/main.rs");
        for ed in [
            "code",
            "code-insiders",
            "cursor",
            "windsurf",
            "codium",
            "vscodium",
            "agy",
        ] {
            assert_eq!(
                editor_goto_args(ed, p, Some(42), Some(8)),
                vec![
                    std::ffi::OsString::from("--goto"),
                    std::ffi::OsString::from("/proj/src/main.rs:42:8")
                ],
                "{ed}"
            );
            // col == Some(0) is omitted
            assert_eq!(
                editor_goto_args(ed, p, Some(42), Some(0)),
                vec![
                    std::ffi::OsString::from("--goto"),
                    std::ffi::OsString::from("/proj/src/main.rs:42")
                ],
                "{ed}"
            );
        }
        for ed in ["zed", "subl", "sublime_text", "helix", "hx"] {
            assert_eq!(
                editor_goto_args(ed, p, Some(10), Some(3)),
                vec![std::ffi::OsString::from("/proj/src/main.rs:10:3")],
                "{ed}"
            );
        }
        // Unknown editors receive only the plain file path even when line/col are supplied
        assert_eq!(
            editor_goto_args("gedit", p, Some(10), Some(3)),
            vec![std::ffi::OsString::from("/proj/src/main.rs")]
        );
        // Without a line number, all editors receive only the plain file path
        assert_eq!(
            editor_goto_args("code", p, None, Some(3)),
            vec![std::ffi::OsString::from("/proj/src/main.rs")]
        );
    }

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
            protocol: Protocol::Sftp,
            status: Status::Uploaded,
            message: None,
            capture: None,
            too_large: true,
        };
        let v = serde_json::to_value(ev).unwrap();
        assert_eq!(
            v,
            serde_json::json!({"editId": "e", "connId": "c", "remotePath": "/a", "protocol": "sftp", "status": "uploaded", "message": null, "capture": null, "tooLarge": true})
        );
        crate::types::api_ts::assert_matches("ExternalEditEvent", &v);
        let capture = Capture::of("old\n", "new\n").unwrap();
        let ev = ExternalEditEvent {
            edit_id: "e",
            conn_id: "c",
            remote_path: "/a",
            protocol: Protocol::Sftp,
            status: Status::Uploaded,
            message: None,
            capture: Some(&capture),
            too_large: false,
        };
        let v = serde_json::to_value(ev).unwrap();
        assert_eq!(
            v["capture"],
            serde_json::json!({"before": "old\n", "after": "new\n"})
        );
        crate::types::api_ts::assert_matches("ExternalEditCapture", &v["capture"]);
        let all = [
            Status::Opened,
            Status::Draft,
            Status::Offline,
            Status::Uploading,
            Status::Uploaded,
            Status::Conflict,
            Status::Blocked,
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

    // ---------- auto upload: conflict check and version capture ----------

    async fn content_of(bytes: &[u8], keep: bool) -> Content {
        let mut src = Hashing::new(bytes, keep);
        tokio::io::copy(&mut src, &mut tokio::io::sink())
            .await
            .unwrap();
        src.content()
    }

    /// A fake server file and its write count: `remote` hashes it, `write` replaces it with the uploaded stream.
    type Server = Mutex<(Vec<u8>, usize)>;

    async fn fingerprint_of(data: &[u8]) -> (u64, u64) {
        let c = content_of(data, false).await;
        (c.len, c.hash)
    }

    /// Like sftp::holds: the server copy still matches the baseline the write path got.
    async fn holds(data: &[u8], base: Baseline<'_>) -> bool {
        match base {
            Baseline::Text(text) => data == text.as_bytes(),
            Baseline::Hash { len, hash } => fingerprint_of(data).await == (len, hash),
        }
    }

    async fn upload_to(server: &Server, baseline: &mut Content, local: &Path) -> CmdResult<Upload> {
        upload_racing(server, baseline, local, None).await
    }

    /// `race`: what another client writes to the server while the temp file is uploaded (after the first check).
    async fn upload_racing(
        server: &Server,
        baseline: &mut Content,
        local: &Path,
        race: Option<&[u8]>,
    ) -> CmdResult<Upload> {
        checked_upload(
            baseline,
            local,
            async || Ok(server.lock().unwrap().0.len() as u64),
            async || {
                let data = server.lock().unwrap().0.clone();
                Ok(fingerprint_of(&data).await)
            },
            async |src, base| {
                let mut buf = Vec::new();
                src.read_to_end(&mut buf).await.map_err(io_err)?;
                if let Some(theirs) = race {
                    server.lock().unwrap().0 = theirs.to_vec();
                }
                // The write path's check right before the rename
                let now = server.lock().unwrap().0.clone();
                if !holds(&now, base).await {
                    return Err(CONFLICT.into());
                }
                let mut server = server.lock().unwrap();
                server.0 = buf;
                server.1 += 1;
                Ok(())
            },
        )
        .await
    }

    fn done_saved(r: CmdResult<Upload>) -> Saved {
        match r {
            Ok(Upload::Done(saved)) => saved,
            Ok(Upload::Conflict) => panic!("unexpected conflict"),
            Ok(Upload::Blocked) => panic!("unexpected block"),
            Err(e) => panic!("unexpected error {e}"),
        }
    }

    fn done(r: CmdResult<Upload>) -> Option<Capture> {
        done_saved(r).capture
    }

    fn capture(before: &str, after: &str) -> Option<Capture> {
        Some(Capture {
            before: before.into(),
            after: after.into(),
        })
    }

    #[tokio::test]
    async fn download_returns_the_baseline() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("a.conf");
        let base = download(&b"key = 1\r\n"[..], &local).await.unwrap();
        assert_eq!(base.text.as_deref(), Some("key = 1\r\n"));
        assert_eq!(base.len, 9);
        assert_eq!(Some(base.hash), hash_file(&local).await);
        // Not UTF-8: only the size and hash are kept.
        let bin = download(&b"\x00\xff"[..], &dir.path().join("b"))
            .await
            .unwrap();
        assert_eq!((bin.len, bin.text), (2, None));
    }

    #[tokio::test]
    async fn hashing_keeps_text_up_to_the_version_limit() {
        let exact = vec![b'a'; VERSIONS_MAX_SIDE_BYTES];
        let c = content_of(&exact, true).await;
        assert_eq!(c.text.map(|t| t.len()), Some(VERSIONS_MAX_SIDE_BYTES));
        let over = vec![b'a'; VERSIONS_MAX_SIDE_BYTES + 1];
        let c = content_of(&over, true).await;
        assert_eq!((c.len, c.text), (over.len() as u64, None));
        // Same hash as the watcher's file hash, whether or not the text is kept.
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("f"), &over).unwrap();
        assert_eq!(Some(c.hash), hash_file(&dir.path().join("f")).await);
        assert_eq!(content_of(&over, false).await.hash, c.hash);
        assert_ne!(
            content_of(b"ab", false).await.hash,
            content_of(b"ba", false).await.hash
        );
    }

    #[test]
    fn capture_only_for_text_within_the_limit() {
        let max = "a".repeat(VERSIONS_MAX_SIDE_BYTES);
        let over = "a".repeat(VERSIONS_MAX_SIDE_BYTES + 1);
        assert!(Capture::of(&max, "").is_some() && Capture::of("", &max).is_some());
        assert_eq!(Capture::of(&over, "x"), None);
        assert_eq!(Capture::of("x", &over), None);
        assert_eq!(Capture::of("a\0b", "x"), None);
        assert_eq!(Capture::of("x", "a\0b"), None);
        assert_eq!(Capture::of("", ""), capture("", ""));
    }

    #[tokio::test]
    async fn auto_upload_only_while_the_server_holds_the_baseline() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("a.txt");
        let server: Server = Mutex::new((b"base\n".to_vec(), 0));
        let mut baseline = content_of(b"base\n", true).await;

        // Server unchanged: uploaded, the baseline becomes the uploaded content.
        std::fs::write(&local, "v1\n").unwrap();
        let r = upload_to(&server, &mut baseline, &local).await;
        assert_eq!(done(r), capture("base\n", "v1\n"));
        assert_eq!(*server.lock().unwrap(), (b"v1\n".to_vec(), 1));
        assert_eq!(baseline, content_of(b"v1\n", true).await);

        // Repeated saves of the same session: each capture starts where the previous upload ended.
        std::fs::write(&local, "v2\n").unwrap();
        let r = upload_to(&server, &mut baseline, &local).await;
        assert_eq!(done(r), capture("v1\n", "v2\n"));
        assert_eq!(server.lock().unwrap().1, 2);

        // Someone else changes the server copy: nothing is uploaded, the baseline stays.
        server.lock().unwrap().0 = b"theirs\n".to_vec();
        std::fs::write(&local, "v3\n").unwrap();
        let r = upload_to(&server, &mut baseline, &local).await;
        assert!(matches!(r, Ok(Upload::Conflict)));
        assert_eq!(*server.lock().unwrap(), (b"theirs\n".to_vec(), 2));
        assert_eq!(baseline.text.as_deref(), Some("v2\n"));
        // The next save conflicts again: the check never resets on its own.
        let r = upload_to(&server, &mut baseline, &local).await;
        assert!(matches!(r, Ok(Upload::Conflict)));
        // A server file of the same size with other bytes is a conflict too.
        server.lock().unwrap().0 = b"v9\n".to_vec();
        let r = upload_to(&server, &mut baseline, &local).await;
        assert!(matches!(r, Ok(Upload::Conflict)));
        // Back to the baseline (e.g. reverted): uploads again.
        server.lock().unwrap().0 = b"v2\n".to_vec();
        let r = upload_to(&server, &mut baseline, &local).await;
        assert_eq!(done(r), capture("v2\n", "v3\n"));
    }

    #[tokio::test]
    async fn a_changed_server_copy_is_caught_before_the_upload_starts() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("a.txt");
        std::fs::write(&local, "mine\n").unwrap();
        let mut baseline = content_of(b"base\n", true).await;
        let theirs = fingerprint_of(b"theirs\n").await;
        let mut started = false;
        let r = checked_upload(
            &mut baseline,
            &local,
            async || Ok(theirs.0),
            async || Ok(theirs),
            async |_, _| {
                started = true;
                Ok(())
            },
        )
        .await;
        assert!(matches!(r, Ok(Upload::Conflict)));
        assert!(!started, "nothing may be sent to a changed server copy");
        assert_eq!(baseline.text.as_deref(), Some("base\n"));
    }

    /// Up to the version limit the server copy is hashed before the upload (a conflict sends nothing); a larger one is
    /// only stat'ed before and read once, by the write path's check before the rename. Either way a change is caught.
    #[tokio::test]
    async fn only_files_up_to_the_version_limit_are_read_in_full_before_the_upload() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("a.bin");
        std::fs::write(&local, "mine").unwrap();
        let small = b"base\n".to_vec();
        let big = vec![b'a'; VERSIONS_MAX_SIDE_BYTES + 1];
        for base in [small, big] {
            let pre_read = base.len() <= VERSIONS_MAX_SIDE_BYTES;
            // Another client changed one byte: same size, other content
            let mut theirs = base.clone();
            theirs[0] = b'z';
            for (server, changed) in [(&theirs, true), (&base, false)] {
                let (reads, writes) = (
                    std::sync::atomic::AtomicUsize::new(0),
                    std::sync::atomic::AtomicUsize::new(0),
                );
                let mut baseline = content_of(&base, true).await;
                let r = checked_upload(
                    &mut baseline,
                    &local,
                    async || Ok(server.len() as u64),
                    async || {
                        reads.fetch_add(1, Ordering::Relaxed);
                        Ok(fingerprint_of(server).await)
                    },
                    async |src, b| {
                        writes.fetch_add(1, Ordering::Relaxed);
                        tokio::io::copy(src, &mut tokio::io::sink())
                            .await
                            .map_err(io_err)?;
                        if holds(server, b).await {
                            Ok(())
                        } else {
                            Err(CONFLICT.into())
                        }
                    },
                )
                .await;
                let reads = reads.load(Ordering::Relaxed);
                let writes = writes.load(Ordering::Relaxed);
                assert_eq!(
                    reads,
                    usize::from(pre_read),
                    "pre-read of {} bytes",
                    base.len()
                );
                assert_eq!(matches!(r, Ok(Upload::Conflict)), changed);
                // A small changed file is caught before anything is sent
                assert_eq!(writes, usize::from(!(changed && pre_read)));
            }
            // A different size is a conflict before the server file is read or anything is sent
            let mut baseline = content_of(&base, true).await;
            let r = checked_upload(
                &mut baseline,
                &local,
                async || Ok(base.len() as u64 + 1),
                async || panic!("server read"),
                async |_, _| panic!("server write"),
            )
            .await;
            assert!(matches!(r, Ok(Upload::Conflict)));
        }
    }

    #[tokio::test]
    async fn auto_upload_of_large_and_binary_files_checks_the_hash_without_capture() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("big.log");
        // Over the version limit: only the size and hash are kept, the conflict check still works.
        let big = vec![b'a'; VERSIONS_MAX_SIDE_BYTES + 10];
        let mut edited = big.clone();
        *edited.last_mut().unwrap() = b'b';
        let server: Server = Mutex::new((big.clone(), 0));
        let mut baseline = content_of(&big, true).await;
        assert_eq!(baseline.text, None);
        std::fs::write(&local, &edited).unwrap();
        assert_eq!(done(upload_to(&server, &mut baseline, &local).await), None);
        assert_eq!(server.lock().unwrap().0, edited);
        assert_eq!(
            (baseline.len, baseline.text.is_none()),
            (edited.len() as u64, true)
        );
        // One byte changed on the server, same size: conflict.
        server.lock().unwrap().0[0] = b'z';
        std::fs::write(&local, &big).unwrap();
        let r = upload_to(&server, &mut baseline, &local).await;
        assert!(matches!(r, Ok(Upload::Conflict)));
        assert_eq!(server.lock().unwrap().1, 1);

        // Binary (NUL) or non-UTF-8 content on either side: uploaded, no version.
        let cases: [(&[u8], &[u8]); 4] = [
            (b"a\0b", b"a\0c"),
            (b"text", b"a\0c"),
            (b"\xff\xfe", b"text"),
            (b"text", b"\xff"),
        ];
        for (before, after) in cases {
            let server: Server = Mutex::new((before.to_vec(), 0));
            let mut baseline = content_of(before, true).await;
            std::fs::write(&local, after).unwrap();
            assert_eq!(done(upload_to(&server, &mut baseline, &local).await), None);
            assert_eq!(server.lock().unwrap().0, after);
        }
        // Binary after a binary upload, back to text: before is binary, still no version.
        let server: Server = Mutex::new((b"a\0".to_vec(), 0));
        let mut baseline = content_of(b"a\0", true).await;
        std::fs::write(&local, "plain").unwrap();
        assert_eq!(done(upload_to(&server, &mut baseline, &local).await), None);
        std::fs::write(&local, "plain 2").unwrap();
        let r = upload_to(&server, &mut baseline, &local).await;
        assert_eq!(done(r), capture("plain", "plain 2"));
    }

    #[tokio::test]
    async fn auto_upload_failures_keep_the_baseline() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("a.txt");
        std::fs::write(&local, "draft").unwrap();
        let mut baseline = content_of(b"base", true).await;
        let before = content_of(b"base", true).await;
        let writes = std::sync::atomic::AtomicUsize::new(0);

        // The server copy can't be read (deleted, no permission): no write, error reported.
        let r = checked_upload(
            &mut baseline,
            &local,
            async || Err("err.fs.notFound".to_string()),
            async || panic!("server read"),
            async |_, _| {
                writes.fetch_add(1, Ordering::Relaxed);
                Ok(())
            },
        )
        .await;
        assert_eq!(r.err(), Some("err.fs.notFound".into()));
        assert_eq!(writes.load(Ordering::Relaxed), 0);
        assert_eq!(baseline, before);

        // The write fails (the server keeps its copy): the baseline is unchanged.
        let r = checked_upload(
            &mut baseline,
            &local,
            async || Ok(4),
            async || Ok(fingerprint_of(b"base").await),
            async |_, _| Err("err.sftp.write".to_string()),
        )
        .await;
        assert_eq!(r.err(), Some("err.sftp.write".into()));
        assert_eq!(baseline, before);

        // A local copy over the size limit is refused before the server is read.
        std::fs::File::options()
            .write(true)
            .open(&local)
            .unwrap()
            .set_len(SIZE_LIMIT + 1)
            .unwrap();
        let r = checked_upload(
            &mut baseline,
            &local,
            async || panic!("server stat"),
            async || panic!("server read"),
            async |_, _| panic!("server write"),
        )
        .await;
        assert_eq!(r.err(), Some(TOO_BIG.into()));
        // A missing local copy fails too.
        let r = checked_upload(
            &mut baseline,
            &dir.path().join("missing"),
            async || panic!("server stat"),
            async || panic!("server read"),
            async |_, _| panic!("server write"),
        )
        .await;
        assert!(r.is_err());
        assert_eq!(baseline, before);
    }

    #[tokio::test]
    async fn a_change_during_the_upload_is_caught_right_before_the_rename() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("a.txt");
        std::fs::write(&local, "mine\r\n").unwrap();
        // Text baseline (compared as text) and binary / large baselines (compared by size + hash).
        let big = vec![b'a'; VERSIONS_MAX_SIDE_BYTES + 1];
        let bases: [&[u8]; 3] = [b"base\r\n", b"bin\0ary", &big];
        for base in bases {
            let server: Server = Mutex::new((base.to_vec(), 0));
            let mut baseline = content_of(base, true).await;
            let before = content_of(base, true).await;
            // The first check passes; another client writes while the temp file uploads: the rename never happens.
            let r = upload_racing(&server, &mut baseline, &local, Some(b"theirs")).await;
            assert!(matches!(r, Ok(Upload::Conflict)));
            assert_eq!(*server.lock().unwrap(), (b"theirs".to_vec(), 0));
            assert_eq!(baseline, before, "the baseline stays what the server held");
        }
        // The same race with the original bytes written back is no conflict.
        let server: Server = Mutex::new((b"base".to_vec(), 0));
        let mut baseline = content_of(b"base", true).await;
        let r = upload_racing(&server, &mut baseline, &local, Some(b"base")).await;
        assert_eq!(done(r), capture("base", "mine\r\n"));
    }

    #[test]
    fn the_write_path_compares_text_when_kept_else_size_and_hash() {
        let text = Content {
            len: 3,
            hash: 7,
            text: Some("a\r\n".into()),
        };
        assert!(matches!(text.baseline(), Baseline::Text("a\r\n")));
        let bin = Content {
            len: 3,
            hash: 7,
            text: None,
        };
        assert!(matches!(bin.baseline(), Baseline::Hash { len: 3, hash: 7 }));
    }

    #[tokio::test]
    async fn saved_says_too_large_only_when_a_side_is_over_the_version_limit() {
        let small = content_of(b"a", true).await;
        let bin = content_of(b"\xff\0", true).await;
        let big = content_of(&vec![b'a'; VERSIONS_MAX_SIDE_BYTES + 1], true).await;
        let exact = content_of(&vec![b'a'; VERSIONS_MAX_SIDE_BYTES], true).await;
        assert_eq!(Saved::of(&small, &small).capture, capture("a", "a"));
        assert!(
            !Saved::of(&small, &exact).too_large && Saved::of(&small, &exact).capture.is_some()
        );
        for (b, a) in [(&small, &big), (&big, &small), (&big, &bin), (&bin, &big)] {
            assert_eq!(
                Saved::of(b, a),
                Saved {
                    capture: None,
                    too_large: true
                }
            );
        }
        // Binary within the limit: nothing kept, and not "too large"
        assert_eq!(Saved::of(&small, &bin), Saved::default());
        assert_eq!(Saved::of(&bin, &small), Saved::default());
    }

    // ---------- FTP, WebDAV and S3 (text commands) ----------

    #[tokio::test]
    async fn text_writes_check_the_server_text_first() {
        fn read(
            r: CmdResult<(&'static str, Option<&'static str>)>,
        ) -> impl AsyncFnOnce() -> CmdResult<(String, Option<String>)> {
            async move || r.map(|(t, e)| (t.to_owned(), e.map(str::to_owned)))
        }
        let wrote = Mutex::new(Vec::new());
        let write = async |etag| {
            wrote.lock().unwrap().push(etag);
            Ok(())
        };
        // Unchanged: written with the read's ETag (WebDAV If-Match)
        write_checked(read(Ok(("v1", Some("\"t1\"")))), "v1", write)
            .await
            .unwrap();
        assert_eq!(*wrote.lock().unwrap(), [Some("\"t1\"".to_owned())]);
        // Changed, or now binary / too large: nothing is written
        for r in [
            Ok(("v2", None)),
            // A weak ETag (WebDAV sends no If-Match for it) does not stand in for the comparison
            Ok(("v2", Some("W/\"t1\""))),
            Err("err.sftp.notText".into()),
            Err("err.sftp.tooBig".into()),
        ] {
            assert_eq!(
                write_checked(read(r), "v1", write).await,
                Err(CONFLICT.into())
            );
        }
        // Other read errors are not conflicts
        assert_eq!(
            write_checked(read(Err("err.ftp.notFound".into())), "v1", write).await,
            Err("err.ftp.notFound".into())
        );
        assert_eq!(wrote.lock().unwrap().len(), 1);
        // The write's own conflict (WebDAV 412) comes through
        assert_eq!(
            write_checked(read(Ok(("v1", None))), "v1", async |_| Err(CONFLICT.into())).await,
            Err(CONFLICT.into())
        );
    }

    #[tokio::test]
    async fn text_upload_keeps_the_baseline_until_a_write_succeeds() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("app.conf");
        let mut baseline = content_of(b"port=80\n", true).await;
        let server = Mutex::new(String::from("port=80\n"));
        let upload = async |baseline: &mut Content| {
            text_upload(baseline, &local, async |before, text| {
                write_checked(
                    async || Ok((server.lock().unwrap().clone(), None)),
                    before,
                    async |_| {
                        *server.lock().unwrap() = text.to_owned();
                        Ok(())
                    },
                )
                .await
            })
            .await
        };

        std::fs::write(&local, "port=8080\n").unwrap();
        assert_eq!(
            done(upload(&mut baseline).await),
            capture("port=80\n", "port=8080\n")
        );
        assert_eq!(baseline, content_of(b"port=8080\n", true).await);
        assert_eq!(*server.lock().unwrap(), "port=8080\n");

        // Not text, or over the text limit: an error, the baseline stays
        std::fs::write(&local, b"\xff\xfe").unwrap();
        assert_eq!(
            upload(&mut baseline).await.err(),
            Some("err.sftp.notText".into())
        );
        std::fs::write(&local, vec![b'a'; sftp::TEXT_LIMIT as usize + 1]).unwrap();
        assert_eq!(
            upload(&mut baseline).await.err(),
            Some("err.sftp.tooBig".into())
        );
        assert_eq!(baseline, content_of(b"port=8080\n", true).await);

        // Someone else changed the server copy: a conflict, nothing written
        *server.lock().unwrap() = "port=9090\n".into();
        std::fs::write(&local, "port=443\n").unwrap();
        assert!(matches!(upload(&mut baseline).await, Ok(Upload::Conflict)));
        assert_eq!(*server.lock().unwrap(), "port=9090\n");
        assert_eq!(baseline, content_of(b"port=8080\n", true).await);
    }

    #[tokio::test]
    async fn webdav_edits_go_through_its_text_commands() {
        use crate::term::testing::*;
        crate::s3::install_rustls_provider();
        let file = Arc::new(Mutex::new(String::from("v1\n")));
        let server = file.clone();
        let base = crate::net::http_stub(move |req| {
            let mut file = server.lock().unwrap();
            match req.split_once(' ') {
                Some(("GET", _)) => (200, file.clone()),
                Some(("PUT", _)) => {
                    *file = req.split_once("\r\n\r\n").unwrap().1.into();
                    (201, String::new())
                }
                _ => (405, String::new()),
            }
        })
        .await;
        let root = tempfile::tempdir().unwrap();
        let app = mock_app_at(root.path());
        app.manage(WebDavManager::default());
        app.state::<WebDavManager>().connect_test("w", &base);
        assert_eq!(Protocol::of(app.handle(), "w"), Protocol::Webdav);
        assert_eq!(Protocol::of(app.handle(), "gone"), Protocol::Sftp);

        let info = EditInfo {
            edit_id: "e".into(),
            conn_id: Mutex::new("w".into()),
            remote_path: "/docs/notes.txt".into(),
            protocol: Protocol::Webdav,
        };
        let (text, _) = read_text(app.handle(), info.protocol, "w", &info.remote_path)
            .await
            .unwrap();
        assert_eq!(text, "v1\n");
        write_text(app.handle(), &info, "v1\n", "v2\n")
            .await
            .unwrap();
        assert_eq!(*file.lock().unwrap(), "v2\n");
        // A stale baseline writes nothing
        assert_eq!(
            write_text(app.handle(), &info, "v1\n", "v3\n").await,
            Err(CONFLICT.into())
        );
        assert_eq!(*file.lock().unwrap(), "v2\n");
    }

    #[test]
    fn protocols_match_the_frontend_and_close_with_their_own_message() {
        let all = [
            Protocol::Sftp,
            Protocol::Ftp,
            Protocol::Webdav,
            Protocol::S3,
        ];
        // FileProtocol in src/components/fm/capabilities.ts
        assert_eq!(
            serde_json::to_value(all).unwrap(),
            serde_json::json!(["sftp", "ftp", "webdav", "s3"])
        );
        assert_eq!(
            all.map(Protocol::closed),
            [
                "err.ssh.closed",
                "err.ftp.notFound",
                "err.webdav.notFound",
                "err.s3.notFound"
            ]
        );
    }

    #[tokio::test]
    async fn forced_upload_replaces_whatever_the_server_holds() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("a.bin");
        std::fs::write(&local, b"mine\0").unwrap();
        let mut baseline = content_of(b"old\0", true).await;
        let written = Mutex::new(Vec::new());
        let saved = forced_upload(&mut baseline, &local, async |src| {
            let mut buf = Vec::new();
            src.read_to_end(&mut buf).await.map_err(io_err)?;
            *written.lock().unwrap() = buf;
            Ok(())
        })
        .await
        .unwrap();
        assert_eq!(*written.lock().unwrap(), b"mine\0");
        // The replaced server copy is unknown: no version
        assert_eq!(saved, Saved::default());
        assert_eq!(baseline, content_of(b"mine\0", true).await);
        // A failed write keeps the baseline
        let r = forced_upload(
            &mut baseline,
            &local,
            async |_| Err("err.sftp.write".into()),
        )
        .await;
        assert_eq!(r, Err("err.sftp.write".into()));
        assert_eq!(baseline, content_of(b"mine\0", true).await);
        // Too large locally: refused before writing
        std::fs::File::options()
            .write(true)
            .open(&local)
            .unwrap()
            .set_len(SIZE_LIMIT + 1)
            .unwrap();
        let r = forced_upload(&mut baseline, &local, async |_| panic!("server write")).await;
        assert_eq!(r, Err(TOO_BIG.into()));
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
            protocol: Protocol::Sftp,
        });
        let edit = Edit {
            info,
            dir: dir.clone(),
            stop: stop.clone(),
            review: None,
            auto: Arc::default(),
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

    fn content(text: &str, keep: bool) -> Content {
        Content {
            len: text.len() as u64,
            hash: fnv(FNV_OFFSET, text.as_bytes()),
            text: keep.then(|| text.into()),
        }
    }

    /// An auto edit whose server copy is `server`; the local copy is "x".
    fn add_auto(
        app: &tauri::App<tauri::test::MockRuntime>,
        conn: &str,
        server: Content,
    ) -> (String, PathBuf, Arc<Auto>) {
        let (id, dir, _) = add_edit(app, conn);
        let auto = Arc::new(Auto {
            local: dir.join("file.txt"),
            baseline: AsyncMutex::new(server),
            ..Default::default()
        });
        app.state::<EditState>()
            .edits
            .lock()
            .unwrap()
            .get_mut(&id)
            .unwrap()
            .auto = auto.clone();
        (id, dir, auto)
    }

    /// A window that still shows the text from before a refresh must not undo the server's change.
    #[tokio::test]
    async fn a_save_of_the_text_before_a_refresh_is_outdated() {
        let (old, new) = ("a\nport=1\nz\n", "a\nport=2\nz\n");
        assert!(made_from_newer("a\nport=2\nz\nmine\n", old, new));
        assert!(!made_from_newer("a\nport=1\nz\nmine\n", old, new));
        assert!(!made_from_newer("a\nz\n", old, new));
        assert!(!made_from_newer("a\nb\nmine\n", "a\nb\n", "b\na\n"));

        let dir = tempfile::tempdir().unwrap();
        let auto = Auto {
            local: dir.path().join("f"),
            ..Default::default()
        };
        let server = content(new, true);
        std::fs::write(&auto.local, "a\nport=1\nz\nmine\n").unwrap();
        assert_eq!(outdated(&auto, &server).await, None);
        *auto.superseded.lock().unwrap() = vec![Some(old.into())];
        assert_eq!(outdated(&auto, &server).await, Some(Some(old.into())));
        std::fs::write(&auto.local, "a\nport=2\nz\nmine\n").unwrap();
        assert_eq!(outdated(&auto, &server).await, None);
        // Not kept as text: it cannot be told
        *auto.superseded.lock().unwrap() = vec![None];
        assert_eq!(outdated(&auto, &server).await, Some(None));
    }

    #[tokio::test]
    async fn a_lost_connection_keeps_saves_that_were_not_uploaded() {
        use crate::term::testing::*;
        let root = tempfile::tempdir().unwrap();
        let app = mock_app_at(root.path());
        app.manage(EditState::default());
        let events = collect(&app, "external-edit");
        let state = app.state::<EditState>();

        let (clean, clean_dir, _) = add_auto(&app, "A", content("x", true));
        let (text, text_dir, text_auto) = add_auto(&app, "A", content("old", true));
        let (binary, binary_dir, _) = add_auto(&app, "A", content("old", false));
        let (other, other_dir, _) = add_auto(&app, "B", content("old", true));
        // An upload still hangs on the dead connection: nothing is decided before it ends
        let uploading = text_auto.baseline.lock().await;
        conn_lost(app.handle(), &state, "A");

        // The server has the last save: ends as before
        let ev = wait_event(&app, &events, "editId", &clean);
        assert_eq!(
            (&ev["status"], &ev["message"]),
            (&"closed".into(), &"err.ssh.closed".into())
        );
        assert!(!clean_dir.exists());
        // Nothing to review: the edit ends, its folder stays and is named
        let ev = wait_event(&app, &events, "editId", &binary);
        assert_eq!(ev["status"], "closed");
        let message = ev["message"].as_str().unwrap();
        assert!(message.starts_with("err.editor.kept|"), "{message}");
        assert!(message.contains(&binary), "{message}");
        assert!(binary_dir.join("file.txt").exists());

        assert!(text_dir.join("file.txt").exists());
        assert!(state.edits.lock().unwrap()[&text].review.is_none());
        drop(uploading);
        let ev = wait_event(&app, &events, "editId", &text);
        assert_eq!(ev["status"], "offline");
        assert!(ev["message"].as_str().unwrap().contains(&text));
        let review = state.edits.lock().unwrap()[&text].review.clone().unwrap();
        assert_eq!(review.lock().await.baseline, "old");
        rebind_conn(app.handle(), &state, "A", "C");
        assert_eq!(state.edits.lock().unwrap()[&text].info.conn(), "C");
        assert!(state.edits.lock().unwrap()[&other].review.is_none());

        // The app ended without closing the edit (crash): the next start keeps the copies the user was told about
        cleanup(app.handle());
        assert!(text_dir.join("file.txt").exists() && binary_dir.join("file.txt").exists());
        assert!(!other_dir.exists());

        // Stopping the edit is the user's decision
        external_edit_stop(app.handle().clone(), app.state(), text)
            .await
            .unwrap();
        assert!(!text_dir.exists());
    }

    /// A forced reconnect replaces a connection that still looks alive: the edits move first, then it is closed.
    #[tokio::test]
    async fn a_forced_reconnect_keeps_saves_that_were_not_uploaded() {
        use crate::term::testing::*;
        let root = tempfile::tempdir().unwrap();
        let app = mock_app_at(root.path());
        app.manage(EditState::default());
        let events = collect(&app, "external-edit");
        let state = app.state::<EditState>();
        let (text, dir, _) = add_auto(&app, "A", content("old", true));
        rebind_conn(app.handle(), &state, "A", "B");
        drop_conn(app.handle(), &state, "A");
        let ev = wait_event(&app, &events, "editId", &text);
        assert_eq!(
            (&ev["status"], &ev["connId"]),
            (&"draft".into(), &"B".into())
        );
        assert!(dir.join("file.txt").exists());

        // Closing the tab on purpose still deletes a copy that was not uploaded
        let (gone, gone_dir, _) = add_auto(&app, "C", content("old", true));
        drop_conn(app.handle(), &state, "C");
        assert_eq!(
            wait_event(&app, &events, "editId", &gone)["message"],
            "err.ssh.closed"
        );
        assert!(!gone_dir.exists());
    }

    #[tokio::test]
    async fn rebind_moves_review_edits_and_ends_uploaded_ones() {
        use crate::term::testing::*;
        let root = tempfile::tempdir().unwrap();
        let app = mock_app_at(root.path());
        app.manage(EditState::default());
        let events = collect(&app, "external-edit");
        let (normal, normal_dir, _) = add_auto(&app, "A", content("x", true));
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
        assert_eq!(
            app.state::<EditState>().edits.lock().unwrap()[&rev]
                .info
                .conn(),
            "B"
        );
        let ev = wait_event(&app, &events, "editId", &normal);
        assert_eq!(
            (&ev["status"], &ev["message"]),
            (&"closed".into(), &"err.ssh.closed".into())
        );
        assert!(!normal_dir.exists());
    }

    #[tokio::test]
    async fn conflict_moves_the_edit_to_review_which_survives_a_reconnect() {
        use crate::term::testing::*;
        let root = tempfile::tempdir().unwrap();
        let app = mock_app_at(root.path());
        app.manage(EditState::default());
        let events = collect(&app, "external-edit");
        let (id, dir, stop) = add_edit(&app, "A");
        let state = app.state::<EditState>();
        let info = state.edits.lock().unwrap()[&id].info.clone();
        let local = dir.join("file.txt");

        // No text baseline (binary or too large): stays an auto edit.
        assert!(!to_review(&state, &info, &local, None));
        assert!(state.edits.lock().unwrap()[&id].review.is_none());

        assert!(to_review(&state, &info, &local, Some("base\n".into())));
        let review = state.edits.lock().unwrap()[&id].review.clone().unwrap();
        {
            let review = review.lock().await;
            assert_eq!(
                (
                    review.baseline.as_str(),
                    review.target.as_str(),
                    &review.local
                ),
                ("base\n", info.remote_path.as_str(), &local)
            );
        }
        // A second conflict keeps the first review state.
        assert!(to_review(&state, &info, &local, Some("other".into())));
        let again = state.edits.lock().unwrap()[&id].review.clone().unwrap();
        assert!(Arc::ptr_eq(&review, &again));

        // The connection drops: the review edit and its draft stay (offline), and move to the new connection.
        drop_conn(app.handle(), &state, "A");
        assert!(!stop.load(Ordering::Relaxed) && local.exists());
        assert_eq!(
            wait_event(&app, &events, "editId", &id)["status"],
            "offline"
        );
        rebind_conn(app.handle(), &state, "A", "B");
        wait_until(&app, "draft on the new connection", || {
            events
                .lock()
                .unwrap()
                .iter()
                .any(|e| e["status"] == "draft" && e["connId"] == "B")
        });

        // An edit stopped meanwhile can't become a review edit.
        external_edit_stop(app.handle().clone(), app.state(), id.clone())
            .await
            .unwrap();
        assert!(!to_review(&state, &info, &local, Some("base\n".into())));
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
            move |s, m, _| l.lock().unwrap().push((s, m)),
            move || {
                let (u, path) = (u.clone(), path.clone());
                async move {
                    let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
                    u.lock().unwrap().push(text.clone());
                    if text.starts_with("fail") {
                        Err("no connection".to_string())
                    } else {
                        Ok(Upload::Done(Saved::default()))
                    }
                }
            },
            false,
            Arc::default(),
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
            move |s, m, _| l.lock().unwrap().push((s, m)),
            || async {
                tokio::time::sleep(Duration::from_secs(10)).await;
                Ok(Upload::Done(Saved::default()))
            },
            false,
            Arc::default(),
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
    async fn watcher_reports_captures_and_switches_to_review_on_conflict() {
        type Events = Arc<Mutex<Vec<(Status, Option<Capture>)>>>;
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("a.txt");
        std::fs::write(&f, "v1").unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let log: Events = Arc::default();
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (l, c) = (log.clone(), calls.clone());
        let first = stamp(&f).await;
        let task = tokio::spawn(watch(
            f.clone(),
            first,
            stop.clone(),
            move |s, _, saved: Option<Saved>| {
                l.lock().unwrap().push((s, saved.and_then(|x| x.capture)))
            },
            move || {
                let n = c.fetch_add(1, Ordering::Relaxed);
                async move {
                    Ok(match n {
                        0 => Upload::Done(Saved {
                            capture: capture("v1", "v2"),
                            too_large: false,
                        }),
                        _ => Upload::Conflict,
                    })
                }
            },
            false,
            Arc::default(),
        ));
        let t0 = tokio::time::Instant::now();
        use Status::*;
        std::fs::write(&f, "v2").unwrap();
        at(1700, t0).await;
        assert_eq!(
            *log.lock().unwrap(),
            [(Uploading, None), (Uploaded, capture("v1", "v2"))]
        );
        std::fs::write(&f, "v3").unwrap();
        at(3200, t0).await; // seen at 2500, settled at 3000
        assert_eq!(
            log.lock().unwrap()[2..],
            [(Uploading, None), (Conflict, None)]
        );
        // After the conflict the edit is a review edit: later saves are drafts, never uploads.
        std::fs::write(&f, "v4").unwrap();
        at(4700, t0).await; // seen at 4000, settled at 4500
        assert_eq!(log.lock().unwrap()[4..], [(Draft, None)]);
        assert_eq!(calls.load(Ordering::Relaxed), 2);
        stop.store(true, Ordering::Relaxed);
        tokio::time::timeout(POLL * 2, task).await.unwrap().unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn watcher_leaves_a_lost_edit_alone() {
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("a.txt");
        std::fs::write(&f, "v1").unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let auto = Arc::new(Auto::default());
        let log: Log = Arc::default();
        let uploads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (l, u, a) = (log.clone(), uploads.clone(), auto.clone());
        let task = tokio::spawn(watch(
            f.clone(),
            stamp(&f).await,
            stop.clone(),
            move |s, m, _| l.lock().unwrap().push((s, m)),
            move || {
                u.fetch_add(1, Ordering::Relaxed);
                // The connection goes down while this upload runs
                a.lost.store(true, Ordering::Relaxed);
                async { Err::<Upload, String>("err.ssh.closed".into()) }
            },
            false,
            auto,
        ));
        for text in ["version 2", "version three"] {
            std::fs::write(&f, text).unwrap();
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
        let seen: Vec<Status> = log.lock().unwrap().iter().map(|e| e.0).collect();
        // No "error" for the lost upload (`settle_lost` reports it) and no second upload
        assert_eq!(seen, [Status::Uploading, Status::Draft]);
        assert_eq!(uploads.load(Ordering::Relaxed), 1);
        stop.store(true, Ordering::Relaxed);
        task.await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn watcher_stops_uploading_when_blocked_until_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("a.bin");
        std::fs::write(&f, "v1").unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let log: Log = Arc::default();
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let auto: Arc<Auto> = Arc::default();
        let (l, c, a) = (log.clone(), calls.clone(), auto.clone());
        let first = stamp(&f).await;
        let task = tokio::spawn(watch(
            f.clone(),
            first,
            stop.clone(),
            move |s, m, _| l.lock().unwrap().push((s, m)),
            move || {
                let n = c.fetch_add(1, Ordering::Relaxed);
                let a = a.clone();
                async move {
                    Ok(if n == 0 {
                        // Like upload(): a conflict without a text baseline blocks the edit
                        a.blocked.store(true, Ordering::Relaxed);
                        Upload::Blocked
                    } else {
                        Upload::Done(Saved::default())
                    })
                }
            },
            false,
            auto.clone(),
        ));
        let t0 = tokio::time::Instant::now();
        use Status::*;
        std::fs::write(&f, "v2").unwrap();
        at(1700, t0).await;
        assert_eq!(*log.lock().unwrap(), [(Uploading, None), (Blocked, None)]);
        // Later saves neither upload nor repeat an error.
        std::fs::write(&f, "v3").unwrap();
        at(3200, t0).await;
        std::fs::write(&f, "v44").unwrap();
        at(4700, t0).await;
        assert_eq!(log.lock().unwrap().len(), 2);
        assert_eq!(calls.load(Ordering::Relaxed), 1);
        // Overwrite (external_edit_overwrite) clears the block: the next save uploads again.
        auto.blocked.store(false, Ordering::Relaxed);
        std::fs::write(&f, "v555").unwrap();
        at(6200, t0).await;
        assert_eq!(
            log.lock().unwrap()[2..],
            [(Uploading, None), (Uploaded, None)]
        );
        assert_eq!(calls.load(Ordering::Relaxed), 2);
        stop.store(true, Ordering::Relaxed);
        tokio::time::timeout(POLL * 2, task).await.unwrap().unwrap();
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
    fn temp_name_preserves_unsaved_marker() {
        for name in [KEEP_MARKER, ".XAXA-UNSAVED", ".xaxa-unsaved. "] {
            assert_eq!(sanitize_temp_name(name), format!("_{name}"));
        }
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
