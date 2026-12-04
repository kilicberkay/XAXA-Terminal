//! Yerel dosya sistemi listesi (dosya yöneticisinin yerel paneli).
use std::path::Path;
use std::time::UNIX_EPOCH;

use tauri::{AppHandle, Manager};

use crate::types::{CmdResult, EntryKind, FileEntry};

#[tauri::command]
pub fn fs_home(app: AppHandle) -> CmdResult<String> {
    app.path()
        .home_dir()
        .map(|p| p.display().to_string())
        .map_err(|e| format!("Ev klasörü bulunamadı: {e}"))
}

#[cfg(windows)]
fn list_drives() -> Vec<FileEntry> {
    (b'A'..=b'Z')
        .map(|c| format!("{}:\\", c as char))
        .filter(|p| Path::new(p).exists())
        .map(|path| FileEntry {
            name: path[..2].to_string(),
            path,
            kind: EntryKind::Dir,
            size: 0,
            mtime: None,
            perms: None,
        })
        .collect()
}

// `async`: yavaş/ağ diskleri ana iş parçacığını kilitlemesin.
#[tauri::command(async)]
pub fn fs_list(path: String) -> CmdResult<Vec<FileEntry>> {
    #[cfg(windows)]
    if path.is_empty() || path == "/" {
        return Ok(list_drives());
    }
    let dir = Path::new(&path);
    if !dir.is_absolute() {
        return Err("Mutlak yol gerekli".into());
    }
    let read = std::fs::read_dir(dir).map_err(|e| format!("Klasör okunamadı: {e}"))?;

    let mut entries: Vec<FileEntry> = read
        .filter_map(Result::ok)
        .filter_map(|e| {
            // DirEntry::metadata bağlantıları izlemez; okunamayan girdiler atlanır.
            let meta = e.metadata().ok()?;
            let ft = meta.file_type();
            let kind = if ft.is_symlink() {
                EntryKind::Symlink
            } else if ft.is_dir() {
                EntryKind::Dir
            } else if ft.is_file() {
                EntryKind::File
            } else {
                EntryKind::Other
            };
            #[cfg(unix)]
            let perms = Some(std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) & 0o7777);
            #[cfg(not(unix))]
            let perms = None;
            Some(FileEntry {
                name: e.file_name().to_string_lossy().into_owned(),
                path: e.path().to_string_lossy().into_owned(),
                kind,
                size: meta.len(),
                mtime: meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_secs() as i64),
                perms,
            })
        })
        .collect();
    entries.sort_by_cached_key(|e| (e.kind != EntryKind::Dir, e.name.to_lowercase()));
    Ok(entries)
}
