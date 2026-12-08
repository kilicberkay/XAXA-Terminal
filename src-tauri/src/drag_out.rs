//! Dragging remote items to Explorer or the desktop on Windows, like WinSCP/FileZilla: the drag starts at once
//! and the items download only after the drop, when the target asks for them (see `win`).
//! The file manager downloads them through the normal transfer queue into the drag cache and reports back
//! with `drag_out_done`. Linux and macOS keep the "hold until downloaded" drag in `sftp.rs`.

use crate::sftp::{drag_root, io_err, validate_drag_names};
use crate::types::CmdResult;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex, mpsc},
    time::SystemTime,
};
use tauri::{AppHandle, Emitter};
use uuid::Uuid;

#[cfg(windows)]
mod win;

/// Windows paths (FILEDESCRIPTORW names, shell item paths) hold at most 259 characters plus the terminator.
const MAX_PATH: usize = 260;

/// A downloaded item as the drop target sees it.
#[cfg_attr(not(windows), allow(dead_code))]
pub struct Item {
    /// Relative path with `\` separators; the target creates it below the drop folder.
    pub rel: String,
    pub path: PathBuf,
    pub dir: bool,
    pub size: u64,
    pub modified: Option<SystemTime>,
}

/// Drops that wait for the file manager's download, by drag id.
/// Dropping the sender fails the drop.
static WAITING: LazyLock<Mutex<HashMap<Uuid, mpsc::Sender<Vec<Item>>>>> =
    LazyLock::new(Default::default);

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

/// Everything below `dir`, each folder before its contents.
fn collect(dir: &Path) -> CmdResult<Vec<Item>> {
    let mut items = Vec::new();
    walk(dir, None, &mut items)?;
    Ok(items)
}

fn walk(dir: &Path, rel: Option<&str>, items: &mut Vec<Item>) -> CmdResult<()> {
    let mut entries = std::fs::read_dir(dir)
        .and_then(|list| list.collect::<Result<Vec<_>, _>>())
        .map_err(io_err)?;
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        // Downloads only write valid names; anything else is not ours to hand out.
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let meta = std::fs::symlink_metadata(entry.path()).map_err(io_err)?;
        if !meta.is_dir() && !meta.is_file() {
            continue;
        }
        let rel = rel.map_or(name.clone(), |parent| format!(r"{parent}\{name}"));
        if rel.encode_utf16().count() >= MAX_PATH {
            return Err(crate::err!("err.drag.longPath", path = rel));
        }
        items.push(Item {
            rel: rel.clone(),
            path: entry.path(),
            dir: meta.is_dir(),
            size: if meta.is_dir() { 0 } else { meta.len() },
            modified: meta.modified().ok(),
        });
        if meta.is_dir() {
            walk(&entry.path(), Some(&rel), items)?;
        }
    }
    Ok(())
}

/// Starts the drag; `true` once the target has taken the drop and will ask for the data (`drag-out-fetch`).
#[tauri::command]
pub async fn drag_out_start(app: AppHandle, id: String, names: Vec<String>) -> CmdResult<bool> {
    validate_drag_names(&names)?;
    let id = parse_id(&id)?;
    let dir = drag_root(&app)?.join(id.to_string());
    let events = app.clone();
    let fetch = move || {
        let (tx, rx) = mpsc::channel();
        WAITING.lock().unwrap().insert(id, tx);
        if events.emit("drag-out-fetch", id.to_string()).is_err() {
            WAITING.lock().unwrap().remove(&id);
            return None;
        }
        rx.recv().ok()
    };
    let end = move || {
        WAITING.lock().unwrap().remove(&id);
        let _ = std::fs::remove_dir_all(&dir);
    };
    run_drag(&app, fetch, end).await
}

#[cfg(windows)]
async fn run_drag(
    app: &AppHandle,
    fetch: impl Fn() -> Option<Vec<Item>> + Send + Sync + 'static,
    end: impl FnOnce() + Send + 'static,
) -> CmdResult<bool> {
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
        win::Outcome::Started => Ok(true),
        win::Outcome::Cancelled => Ok(false),
        win::Outcome::Unsupported => Err("err.drag.target".into()),
    }
}

#[cfg(not(windows))]
async fn run_drag(
    _: &AppHandle,
    _: impl Fn() -> Option<Vec<Item>>,
    _: impl FnOnce(),
) -> CmdResult<bool> {
    Err(crate::err!("err.drag.start", error = "Windows only"))
}

/// The file manager's answer to `drag-out-fetch`: the items are in the drag cache (`ok`) or the download failed.
#[tauri::command]
pub async fn drag_out_done(app: AppHandle, id: String, ok: bool) -> CmdResult<()> {
    let id = parse_id(&id)?;
    let Some(reply) = WAITING.lock().unwrap().remove(&id) else {
        return Ok(());
    };
    if !ok {
        return Ok(());
    }
    let dir = drag_root(&app)?.join(id.to_string());
    let items = tokio::task::spawn_blocking(move || collect(&dir))
        .await
        .map_err(|e| e.to_string())??;
    let _ = reply.send(items);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collect_lists_folders_before_their_contents_with_windows_separators() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("docs/sub")).unwrap();
        std::fs::write(dir.path().join("docs/sub/a.txt"), "abc").unwrap();
        std::fs::write(dir.path().join("b.txt"), "b").unwrap();
        let items = collect(dir.path()).unwrap();
        let got: Vec<_> = items
            .iter()
            .map(|i| (i.rel.as_str(), i.dir, i.size))
            .collect();
        assert_eq!(
            got,
            [
                ("b.txt", false, 1),
                ("docs", true, 0),
                (r"docs\sub", true, 0),
                (r"docs\sub\a.txt", false, 3),
            ]
        );
        assert_eq!(items[3].path, dir.path().join("docs/sub/a.txt"));
    }

    #[test]
    fn collect_rejects_relative_paths_windows_cannot_hold() {
        let dir = tempfile::tempdir().unwrap();
        let deep = dir.path().join("a".repeat(200)).join("b".repeat(70));
        std::fs::create_dir_all(&deep).unwrap();
        let Err(err) = collect(dir.path()) else {
            panic!("a 271-character path was accepted");
        };
        assert!(err.starts_with("err.drag.longPath"), "{err}");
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
}
