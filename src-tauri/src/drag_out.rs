//! Dragging remote items to Explorer or the desktop on Windows: the drag starts at once and nothing downloads
//! until the drop target asks for the items (see `win`). The file manager then lists them (`drag_out_ready`), which
//! is all the target needs to start, and downloads them through the normal transfer queue into the drag cache. The
//! target reads each file while it downloads (`Contents`), so the copy dialog the user sees is the download itself.
//! Dropped on a plain folder in Explorer or on the desktop, they download straight into it instead (`win_folder`).
//! On KDE the drop target names the folder and the items download straight into it (`drag_out_direct`, see `linux`).
//! Other Linux desktops and macOS keep the "hold until downloaded" drag in `sftp.rs`.

use crate::sftp::{
    MAX_RECURSIVE_ENTRIES, drag_root, io_err, safe_name, too_many, validate_drag_names,
};
use crate::types::CmdResult;
use serde::Deserialize;
use std::{
    collections::HashMap,
    fs::File,
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard, PoisonError, mpsc},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter};
use uuid::Uuid;

#[cfg(target_os = "linux")]
pub(crate) mod linux;
#[cfg(windows)]
mod win;
#[cfg(windows)]
mod win_folder;

/// Windows paths (FILEDESCRIPTORW names, shell item paths) hold at most 259 characters plus the terminator.
const MAX_PATH: usize = 260;

/// A dropped item as the drop target sees it.
#[cfg_attr(not(windows), allow(dead_code))]
pub struct Item {
    /// Relative path with `\` separators; the target creates it below the drop folder.
    pub rel: String,
    /// Where the download puts it in the drag cache.
    pub path: PathBuf,
    pub dir: bool,
    /// `None` when the listing did not tell (a selected link): the descriptor then leaves it out.
    pub size: Option<u64>,
    pub modified: Option<SystemTime>,
}

/// The listed items of a drop, with the downloads they are read from.
pub struct Listing {
    pub items: Vec<Item>,
    batch: Arc<Batch>,
}

impl Listing {
    /// The contents of file `index`, read while it downloads.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn contents(&self, index: usize) -> Option<Contents> {
        let item = self.items.get(index).filter(|item| !item.dir)?;
        Some(Contents {
            batch: self.batch.clone(),
            target: item.path.clone(),
            open: None,
            pos: 0,
        })
    }
}

/// The downloads of one drop.
struct Batch {
    dir: PathBuf,
    state: Mutex<State>,
    changed: Condvar,
}

#[derive(Default)]
struct State {
    /// The temp file each download writes before renaming it to its target, by target.
    parts: HashMap<PathBuf, PathBuf>,
    /// `Some(true)` once every download is done, `Some(false)` once one failed or the drop ended.
    ended: Option<bool>,
    /// Bumped on every change, so a reader that checked the files does not sleep through one.
    version: u64,
}

impl Batch {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn update(&self, f: impl FnOnce(&mut State)) {
        let mut state = self.lock();
        f(&mut state);
        state.version += 1;
        self.changed.notify_all();
    }
}

/// Drops not answered yet, by drag id: None until the target asks for the data, then the reply for the file manager's
/// listing. Removing an entry (dropping its sender) fails the drop.
static WAITING: LazyLock<Mutex<HashMap<Uuid, Option<mpsc::Sender<Listing>>>>> =
    LazyLock::new(Default::default);

/// Drops whose files are being downloaded, by drag id.
static BATCHES: LazyLock<Mutex<HashMap<Uuid, Arc<Batch>>>> = LazyLock::new(Default::default);

fn batches() -> MutexGuard<'static, HashMap<Uuid, Arc<Batch>>> {
    BATCHES.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Every download calls this when it creates the temp file it renames to `target` once complete.
pub(crate) fn writing(target: &Path, part: &Path) {
    for batch in batches().values() {
        if target.starts_with(&batch.dir) {
            batch.update(|s| {
                s.parts.insert(target.to_path_buf(), part.to_path_buf());
            });
        }
    }
}

/// Every transfer progress event calls this: a file being dropped may have grown.
pub(crate) fn progressed() {
    for batch in batches().values() {
        batch.update(|_| {});
    }
}

/// One dropped file as the target reads it: the bytes its download has written so far.
pub struct Contents {
    batch: Arc<Batch>,
    target: PathBuf,
    /// The file being read (the part, or the finished target) and its path.
    open: Option<(PathBuf, File)>,
    pos: u64,
}

impl Contents {
    /// Without a notification (a rename between progress events) a reader looks again after this long.
    const RECHECK: Duration = Duration::from_millis(50);

    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn pos(&self) -> u64 {
        self.pos
    }
}

impl Read for Contents {
    /// Waits until the download has bytes past the read position; `Ok(0)` at the end of the finished file, an
    /// error once the download failed or was cancelled.
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        loop {
            if let Some((_, file)) = &mut self.open {
                let n = file.read(buf)?;
                if n > 0 {
                    self.pos += n as u64;
                    return Ok(n);
                }
            }
            // Taken before looking at the files: a change after this point wakes the wait below.
            let (version, ended, part) = {
                let s = self.batch.lock();
                (s.version, s.ended, s.parts.get(&self.target).cloned())
            };
            // The download renames its part to the target only when complete; a retry writes a new part.
            let source = if self.target.is_file() {
                Some(self.target.clone())
            } else {
                part
            };
            if let Some(path) = source {
                if self.open.as_ref().is_some_and(|(open, _)| *open == path) {
                    if path == self.target {
                        return Ok(0);
                    }
                } else {
                    match File::open(&path) {
                        Ok(mut file) => {
                            file.seek(SeekFrom::Start(self.pos))?;
                            self.open = Some((path, file));
                            continue;
                        }
                        // Renamed or removed in between: the state says which.
                        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                        Err(e) => return Err(e),
                    }
                }
            }
            match ended {
                Some(true) => return Err(io::ErrorKind::NotFound.into()),
                Some(false) => return Err(io::Error::other("download failed or cancelled")),
                None => {}
            }
            let state = self.batch.lock();
            if state.version == version {
                drop(self.batch.changed.wait_timeout(state, Self::RECHECK));
            }
        }
    }
}

fn parse_id(id: &str) -> CmdResult<Uuid> {
    Uuid::parse_str(id).map_err(|_| "err.fs.invalidPath".to_string())
}

/// drag-rs panics (and `panic = "abort"` ends the app) on a path the shell cannot parse: too long or on a network share.
#[cfg(any(windows, test))]
pub(crate) fn shell_path_ok(path: &Path) -> bool {
    let s = path.to_string_lossy();
    let plain = s.strip_prefix(r"\\?\").unwrap_or(&s);
    !plain.starts_with(r"\\")
        && !plain.starts_with(r"UNC\")
        && plain.encode_utf16().count() < MAX_PATH
}

/// One dropped item as the file manager listed it.
#[derive(Deserialize)]
pub struct Entry {
    /// Names from the selection down to the item.
    path: Vec<String>,
    dir: bool,
    size: Option<u64>,
    /// Unix seconds.
    mtime: Option<f64>,
}

/// The drop's items below `dir`, in the listing's order (each folder before its contents).
fn items(dir: &Path, entries: Vec<Entry>) -> CmdResult<Vec<Item>> {
    if entries.len() > MAX_RECURSIVE_ENTRIES {
        return Err(too_many());
    }
    let mut items = Vec::with_capacity(entries.len());
    let mut seen = std::collections::HashSet::new();
    for entry in entries {
        // The download skips names the local file system cannot hold, and so does the drop.
        if entry.path.is_empty() || !entry.path.iter().all(|name| safe_name(name)) {
            continue;
        }
        let rel = entry.path.join(r"\");
        // Windows names ignore case: a second `A.txt`/`a.txt` would read the first one's file (the download skips it)
        if !seen.insert(rel.to_lowercase()) {
            continue;
        }
        if rel.encode_utf16().count() >= MAX_PATH {
            return Err(crate::err!("err.drag.longPath", path = rel));
        }
        items.push(Item {
            rel,
            path: entry
                .path
                .iter()
                .fold(dir.to_path_buf(), |p, name| p.join(name)),
            dir: entry.dir,
            size: entry.size.filter(|_| !entry.dir),
            modified: entry
                .mtime
                .and_then(|t| Duration::try_from_secs_f64(t).ok())
                .and_then(|t| UNIX_EPOCH.checked_add(t)),
        });
    }
    Ok(items)
}

/// Ends the drop's downloads for its readers: `ok` once all are done; otherwise the reads still waiting fail.
fn finish(id: Uuid, ok: bool) {
    if let Some(batch) = batches().get(&id) {
        batch.update(|s| {
            s.ended.get_or_insert(ok);
        });
    }
}

/// Starts the drag; `Fetching` once the target has taken the drop and will ask for the data (`drag-out-fetch`).
#[tauri::command]
pub async fn drag_out_start(
    app: AppHandle,
    id: String,
    names: Vec<String>,
) -> CmdResult<DirectDrag> {
    validate_drag_names(&names)?;
    let id = parse_id(&id)?;
    let dir = drag_root(&app)?.join(id.to_string());
    let events = app.clone();
    let fetch = move || ask(id, || events.emit("drag-out-fetch", id.to_string()).is_ok());
    let ended = app.clone();
    let end = move || {
        end_drop(id, &dir);
        // The file manager stops the downloads still running (Explorer cancelled): their folder is gone
        let _ = ended.emit("drag-out-end", id.to_string());
    };
    WAITING.lock().unwrap().insert(id, None);
    let r = run_drag(&app, fetch, end).await;
    if r.is_err() {
        WAITING.lock().unwrap().remove(&id);
    }
    r
}

/// Asks the file manager for the drop's listing (`emit`) and waits for it. None at once if the file manager gave the
/// drop up before the target asked (closed with it): nobody would ever answer.
fn ask(id: Uuid, emit: impl FnOnce() -> bool) -> Option<Listing> {
    let (tx, rx) = mpsc::channel();
    *WAITING.lock().unwrap().get_mut(&id)? = Some(tx);
    if !emit() {
        WAITING.lock().unwrap().remove(&id);
        return None;
    }
    rx.recv().ok()
}

/// The drop target released the data: reads still waiting fail and the drop's cache folder goes.
fn end_drop(id: Uuid, dir: &Path) {
    WAITING.lock().unwrap().remove(&id);
    finish(id, false);
    batches().remove(&id);
    let _ = std::fs::remove_dir_all(dir);
}

#[cfg(windows)]
async fn run_drag(
    app: &AppHandle,
    fetch: impl Fn() -> Option<Listing> + Send + Sync + 'static,
    end: impl FnOnce() + Send + 'static,
) -> CmdResult<DirectDrag> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(win::drag(Box::new(fetch), Box::new(end)));
    })
    .map_err(|e| crate::err!("err.drag.start", error = e))?;
    match rx
        .await
        .map_err(|e| crate::err!("err.drag.start", error = e))?
        .map_err(|e| crate::err!("err.drag.start", error = e))?
    {
        win::Outcome::Started => Ok(DirectDrag::Fetching),
        win::Outcome::Cancelled => Ok(DirectDrag::Cancelled),
        win::Outcome::Dropped(dir) => Ok(DirectDrag::Dropped { dir }),
        win::Outcome::Unsupported => Err("err.drag.target".into()),
    }
}

#[cfg(not(windows))]
async fn run_drag(
    _: &AppHandle,
    _: impl Fn() -> Option<Listing>,
    _: impl FnOnce(),
) -> CmdResult<DirectDrag> {
    Err(crate::err!("err.drag.start", error = "Windows only"))
}

/// How a drag out of the window ended.
#[derive(serde::Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum DirectDrag {
    /// This desktop does not report the drop folder: drag downloaded copies instead.
    #[cfg_attr(windows, allow(dead_code))]
    Unsupported,
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    Cancelled,
    /// Windows: the target will ask for the data (`drag-out-fetch`).
    #[cfg_attr(not(windows), allow(dead_code))]
    Fetching,
    /// Dropped on this folder: the items can download into it.
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    Dropped { dir: String },
}

/// Starts a drag that carries no files and returns the local folder it was dropped on (KDE only).
#[cfg(target_os = "linux")]
#[tauri::command]
pub async fn drag_out_direct(app: AppHandle, window: tauri::Window) -> CmdResult<DirectDrag> {
    use tauri::Manager;
    if !linux::supported(&std::env::var("XDG_CURRENT_DESKTOP").unwrap_or_default()) {
        return Ok(DirectDrag::Unsupported);
    }
    let desktop = app.path().desktop_dir().ok();
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(linux::drag(&window, desktop));
    })
    .map_err(|e| crate::err!("err.drag.start", error = e))?;
    let dropped = rx
        .await
        .map_err(|e| crate::err!("err.drag.start", error = e))??;
    match dropped
        .await
        .map_err(|e| crate::err!("err.drag.start", error = e))??
    {
        Some(dir) => Ok(DirectDrag::Dropped {
            dir: dir
                .into_os_string()
                .into_string()
                .map_err(|_| "err.fs.notUtf8".to_string())?,
        }),
        None => Ok(DirectDrag::Cancelled),
    }
}

#[cfg(not(target_os = "linux"))]
#[tauri::command]
pub async fn drag_out_direct() -> CmdResult<DirectDrag> {
    Ok(DirectDrag::Unsupported)
}

/// The file manager's answer to `drag-out-fetch`: the dropped items, listed before they download into the drag cache
/// (`sftp_drag_prepare`). `false` if the drop has ended: nothing should download.
#[tauri::command]
pub async fn drag_out_ready(app: AppHandle, id: String, entries: Vec<Entry>) -> CmdResult<bool> {
    let id = parse_id(&id)?;
    // The same form the downloads get from sftp_drag_prepare, so their targets match the items.
    let dir = tokio::fs::canonicalize(drag_root(&app)?.join(id.to_string()))
        .await
        .map_err(io_err)?;
    let items = items(&dir, entries)?;
    let Some(Some(reply)) = WAITING.lock().unwrap().remove(&id) else {
        return Ok(false);
    };
    let batch = Arc::new(Batch {
        dir,
        state: Default::default(),
        changed: Condvar::new(),
    });
    batches().insert(id, batch.clone());
    Ok(reply.send(Listing { items, batch }).is_ok())
}

/// Every download of the drop has ended: all done (`ok`), or one failed or was cancelled, which also fails a drop
/// still waiting for its listing.
#[tauri::command]
pub async fn drag_out_done(id: String, ok: bool) -> CmdResult<()> {
    let id = parse_id(&id)?;
    if !ok {
        WAITING.lock().unwrap().remove(&id);
    }
    finish(id, ok);
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::{io::Write, thread, time::Instant};

    /// A drop of `entries` below a fresh folder, registered as the real command does.
    pub(crate) fn listing(entries: Vec<Entry>) -> (tempfile::TempDir, Uuid, Listing) {
        let dir = tempfile::tempdir().unwrap();
        let id = Uuid::new_v4();
        let batch = Arc::new(Batch {
            dir: dir.path().to_path_buf(),
            state: Default::default(),
            changed: Condvar::new(),
        });
        batches().insert(id, batch.clone());
        let items = items(dir.path(), entries).unwrap();
        (dir, id, Listing { items, batch })
    }

    pub(crate) fn file(path: &[&str], size: u64) -> Entry {
        Entry {
            path: path.iter().map(|s| s.to_string()).collect(),
            dir: false,
            size: Some(size),
            mtime: Some(1_700_000_000.0),
        }
    }

    pub(crate) fn folder(path: &[&str]) -> Entry {
        Entry {
            dir: true,
            ..file(path, 0)
        }
    }

    /// Writes `chunks` into a part file the way a download does, then renames it to `target`.
    pub(crate) fn download(target: &Path, chunks: &[&[u8]], pause: Duration) {
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        let part = target.with_file_name(".xaxa-test.part");
        let mut out = File::create(&part).unwrap();
        writing(target, &part);
        for chunk in chunks {
            thread::sleep(pause);
            out.write_all(chunk).unwrap();
            progressed();
        }
        drop(out);
        std::fs::rename(&part, target).unwrap();
    }

    #[test]
    fn items_keep_the_listing_order_with_windows_separators() {
        let (dir, _, listing) = listing(vec![
            folder(&["docs"]),
            file(&["docs", "a.txt"], 3),
            file(&["b.txt"], 1),
        ]);
        let got: Vec<_> = listing
            .items
            .iter()
            .map(|i| (i.rel.as_str(), i.dir, i.size))
            .collect();
        assert_eq!(
            got,
            [
                ("docs", true, None),
                (r"docs\a.txt", false, Some(3)),
                ("b.txt", false, Some(1)),
            ]
        );
        assert_eq!(listing.items[1].path, dir.path().join("docs").join("a.txt"));
        assert!(listing.contents(0).is_none(), "a folder has no contents");
    }

    #[test]
    fn items_skip_unsafe_names_and_reject_paths_windows_cannot_hold() {
        let dir = Path::new("/drag");
        let got = items(
            dir,
            vec![file(&["..", "x"], 1), file(&["a/b"], 1), file(&[], 1)],
        )
        .unwrap();
        assert!(got.is_empty());
        let got = items(dir, vec![file(&["Read.me"], 1), file(&["READ.ME"], 2)]).unwrap();
        assert_eq!(got.iter().map(|i| i.size).collect::<Vec<_>>(), [Some(1)]);
        let long = "a".repeat(200);
        let Err(err) = items(dir, vec![file(&[&long, &"b".repeat(70)], 1)]) else {
            panic!("a 271-character path was accepted");
        };
        assert!(err.starts_with("err.drag.longPath"), "{err}");
    }

    #[test]
    fn contents_follow_the_download_until_it_completes() {
        let (dir, id, listing) = listing(vec![file(&["sub", "a.bin"], 6)]);
        let target = dir.path().join("sub").join("a.bin");
        let mut contents = listing.contents(0).unwrap();
        let writer = {
            let target = target.clone();
            thread::spawn(move || download(&target, &[b"abc", b"def"], Duration::from_millis(100)))
        };
        let started = Instant::now();
        let mut got = Vec::new();
        contents.read_to_end(&mut got).unwrap();
        writer.join().unwrap();
        assert_eq!(got, b"abcdef");
        assert!(
            started.elapsed() >= Duration::from_millis(200),
            "read before the bytes were written"
        );
        finish(id, true);
        batches().remove(&id);
    }

    #[test]
    fn contents_fail_once_the_downloads_fail_or_skip_the_file() {
        for ok in [false, true] {
            let (dir, id, listing) = listing(vec![file(&["a.bin"], 6)]);
            let target = dir.path().join("a.bin");
            let part = dir.path().join(".xaxa-test.part");
            std::fs::write(&part, b"abc").unwrap();
            writing(&target, &part);
            let mut contents = listing.contents(0).unwrap();
            let mut buf = [0; 16];
            assert_eq!(contents.read(&mut buf).unwrap(), 3);
            let reader = thread::spawn(move || contents.read(&mut buf));
            thread::sleep(Duration::from_millis(100));
            assert!(!reader.is_finished(), "returned before the download moved");
            std::fs::remove_file(&part).unwrap();
            finish(id, ok);
            assert!(reader.join().unwrap().is_err());
            batches().remove(&id);
        }
    }

    #[test]
    fn ending_a_drop_fails_waiting_reads_and_removes_its_cache() {
        let (dir, id, listing) = listing(vec![file(&["sub", "a.bin"], 6)]);
        let target = dir.path().join("sub").join("a.bin");
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        let part = target.with_file_name(".xaxa-test.part");
        std::fs::write(&part, b"abc").unwrap();
        writing(&target, &part);
        let mut contents = listing.contents(0).unwrap();
        let mut buf = [0; 16];
        assert_eq!(contents.read(&mut buf).unwrap(), 3);
        let reader = thread::spawn(move || contents.read(&mut buf));
        thread::sleep(Duration::from_millis(100));
        assert!(!reader.is_finished(), "returned before the drop ended");
        end_drop(id, dir.path());
        assert!(
            reader.join().unwrap().is_err(),
            "a cut-off file must not read as complete"
        );
        assert!(!batches().contains_key(&id));
        assert!(!dir.path().exists());
    }

    #[test]
    fn contents_resume_from_a_retried_part() {
        let (dir, id, listing) = listing(vec![file(&["a.bin"], 6)]);
        let target = dir.path().join("a.bin");
        let first = dir.path().join(".xaxa-1.part");
        std::fs::write(&first, b"abc").unwrap();
        writing(&target, &first);
        let mut contents = listing.contents(0).unwrap();
        let mut buf = [0; 16];
        assert_eq!(contents.read(&mut buf).unwrap(), 3);
        std::fs::remove_file(&first).unwrap();
        let second = dir.path().join(".xaxa-2.part");
        std::fs::write(&second, b"abcdef").unwrap();
        std::fs::rename(&second, &target).unwrap();
        progressed();
        let mut rest = Vec::new();
        contents.read_to_end(&mut rest).unwrap();
        assert_eq!(rest, b"def");
        assert_eq!(contents.pos(), 6);
        batches().remove(&id);
    }

    #[test]
    fn shell_path_ok_rejects_long_and_network_paths() {
        assert!(shell_path_ok(Path::new(r"\\?\C:\Users\u\cache\a.txt")));
        assert!(shell_path_ok(Path::new(r"C:\Users\u\cache\a.txt")));
        assert!(!shell_path_ok(Path::new(&format!(
            r"\\?\C:\{}",
            "a".repeat(257)
        ))));
        assert!(shell_path_ok(Path::new(&format!(
            r"\\?\C:\{}",
            "a".repeat(256)
        ))));
        assert!(!shell_path_ok(Path::new(r"\\?\UNC\server\share\a.txt")));
        assert!(!shell_path_ok(Path::new(r"\\server\share\a.txt")));
    }

    #[test]
    fn a_drop_given_up_before_the_target_asks_fails_at_once() {
        // The file manager closed between the drop and the target's request: its drag_out_done(false) came first
        let id = Uuid::new_v4();
        WAITING.lock().unwrap().insert(id, None);
        tauri::async_runtime::block_on(drag_out_done(id.to_string(), false)).unwrap();
        assert!(ask(id, || panic!("nobody would answer")).is_none());

        // No listener: the request fails and the drop is forgotten
        WAITING.lock().unwrap().insert(id, None);
        assert!(ask(id, || false).is_none());
        assert!(!WAITING.lock().unwrap().contains_key(&id));

        // Asked, then given up: the waiting request ends
        WAITING.lock().unwrap().insert(id, None);
        let waiting = thread::spawn(move || ask(id, || true));
        while !matches!(WAITING.lock().unwrap().get(&id), Some(Some(_))) {
            thread::yield_now();
        }
        tauri::async_runtime::block_on(drag_out_done(id.to_string(), false)).unwrap();
        assert!(waiting.join().unwrap().is_none());
    }
}
