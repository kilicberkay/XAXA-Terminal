//! Local file system listing (local pane of the file manager).
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use tauri::{AppHandle, Manager, Runtime};

use crate::types::{CmdResult, EntryKind, FileEntry};

#[tauri::command]
pub fn fs_home<R: Runtime>(app: AppHandle<R>) -> CmdResult<String> {
    app.path()
        .home_dir()
        .map(|p| p.display().to_string())
        .map_err(|e| crate::err!("err.fs.home", error = e))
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
            uid: None,
            gid: None,
            target: None,
        })
        .collect()
}

#[cfg(test)]
pub fn fs_list(path: String) -> CmdResult<Vec<FileEntry>> {
    list_directory(path, false)
}

fn list_directory(path: String, strict: bool) -> CmdResult<Vec<FileEntry>> {
    #[cfg(windows)]
    if path.is_empty() || path == "/" {
        return Ok(list_drives());
    }
    let dir = Path::new(&path);
    if !dir.is_absolute() {
        return Err("err.fs.absolute".into());
    }
    let read = std::fs::read_dir(dir).map_err(|e| crate::err!("err.fs.readDir", error = e))?;

    let mut incomplete = false;
    let mut entries: Vec<FileEntry> = read
        .filter_map(|entry| {
            let e = entry.inspect_err(|_| incomplete = true).ok()?;
            // DirEntry::metadata does not follow links; unreadable entries are skipped.
            if strict && e.file_name().to_str().is_none() {
                incomplete = true;
                return None;
            }
            let meta = e.metadata().inspect_err(|_| incomplete = true).ok()?;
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
            #[cfg(unix)]
            let (uid, gid) = {
                use std::os::unix::fs::MetadataExt;
                (Some(meta.uid()), Some(meta.gid()))
            };
            #[cfg(not(unix))]
            let (perms, uid, gid) = (None, None, None);
            let target = ft
                .is_symlink()
                .then(|| std::fs::read_link(e.path()).ok())
                .flatten()
                .map(|t| t.to_string_lossy().into_owned());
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
                uid,
                gid,
                target,
            })
        })
        .collect();
    if strict && incomplete {
        return Err("err.fs.invalidPath".into());
    }
    // Names that differ only in case also sort stably, independent of read_dir order.
    crate::types::sort_entries(&mut entries);
    Ok(entries)
}

fn require_abs(path: &str) -> CmdResult<&Path> {
    let p = Path::new(path);
    if !p.is_absolute() {
        return Err("err.fs.absolute".into());
    }
    Ok(p)
}

/// A root path or one containing `..`: paths like `/tmp/..` can pass the `parent()` check and resolve to the root.
fn is_root(p: &Path) -> bool {
    p.parent().is_none() || p.components().any(|c| c == std::path::Component::ParentDir)
}

pub fn fs_mkdir(path: String) -> CmdResult<()> {
    let p = require_abs(&path)?;
    std::fs::create_dir(p).map_err(|e| crate::err!("err.fs.write", error = e))
}

pub fn fs_rename(from: String, to: String) -> CmdResult<()> {
    let src = require_abs(&from)?;
    let dst = require_abs(&to)?;
    if is_root(src) || is_root(dst) {
        return Err("err.fs.invalidPath".into());
    }
    // std::fs::rename replaces an existing target (on Windows also a file whose name differs only in case).
    // shortcut: check-then-rename is not atomic; a target created in between is still replaced.
    if std::fs::symlink_metadata(dst).is_ok() && !same_entry(src, dst) {
        return Err("err.fs.exists".into());
    }
    match std::fs::rename(src, dst) {
        Err(e) if e.kind() == std::io::ErrorKind::CrossesDevices => move_across(src, dst),
        r => r.map_err(|e| crate::err!("err.fs.write", error = e)),
    }
}

/// A move to another disk: copied in full first, then the original is deleted. If anything cannot be copied, the copy
/// is removed again and the original stays as it is.
fn move_across(src: &Path, dst: &Path) -> CmdResult<()> {
    let meta = std::fs::symlink_metadata(src).map_err(|e| crate::err!("err.fs.read", error = e))?;
    let (mut skipped, mut done) = (Vec::new(), Vec::new());
    let copied = copy_tree(src, dst, &meta, Links::Exact, &mut skipped, &mut done)
        .map_err(|e| crate::err!("err.fs.write", error = e))
        .and_then(|()| match skipped.first() {
            Some((entry, _)) => Err(crate::err!(
                "err.fs.moveSpecial",
                path = src.display(),
                entry = entry
            )),
            None => Ok(()),
        });
    if let Err(e) = copied {
        // `done` holds the folder only if it was created here
        if meta.is_dir() && !done.is_empty() {
            let _ = std::fs::remove_dir_all(dst);
        }
        return Err(e);
    }
    let kept = remove_copied(&done);
    crate::ops::partial("err.fs.moveKept", &kept, &src.to_string_lossy())
}

/// Deletes what `copy_tree` copied (folders before their content). An entry that changed since, or appeared in a copied
/// folder, is not in the copy: it stays and is returned with the reason.
fn remove_copied(done: &[(PathBuf, std::fs::Metadata)]) -> Vec<(String, String)> {
    let mut kept: Vec<(String, String)> = Vec::new();
    let state = |m: &std::fs::Metadata| (m.len(), m.modified().ok());
    for (path, meta) in done.iter().rev() {
        let shown = path.to_string_lossy().into_owned();
        let removed = if meta.is_dir() {
            if kept.iter().any(|(p, _)| Path::new(p).starts_with(path)) {
                continue;
            }
            std::fs::remove_dir(path).map_err(|e| crate::err!("err.fs.write", error = e))
        } else if std::fs::symlink_metadata(path).is_ok_and(|now| state(&now) != state(meta)) {
            Err("err.fs.exists".into())
        } else {
            fs_remove(shown.clone(), false)
        };
        if let Err(e) = removed {
            kept.push((shown, e));
        }
    }
    kept
}

/// `b` is only another spelling of the existing entry `a` (a case-only rename on a case-insensitive file system):
/// same folder, same file (links not followed) and no entry spelled exactly like `b`. Hard links and entries in a
/// case-sensitive folder are separate entries, so renaming onto them would silently do nothing or replace them.
fn same_entry(a: &Path, b: &Path) -> bool {
    let (Some(parent), Some(name)) = (b.parent(), b.file_name()) else {
        return false;
    };
    if a.parent() != Some(parent) || !same_file(a, b) {
        return false;
    }
    a.file_name() == Some(name)
        || std::fs::read_dir(parent)
            // An unreadable entry might be `b` itself: fail closed.
            .is_ok_and(|mut rd| !rd.any(|e| e.map_or(true, |e| e.file_name() == name)))
}

#[cfg(unix)]
fn same_file(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (std::fs::symlink_metadata(a), std::fs::symlink_metadata(b)) {
        (Ok(x), Ok(y)) => x.dev() == y.dev() && x.ino() == y.ino(),
        _ => false,
    }
}

#[cfg(windows)]
fn same_file(a: &Path, b: &Path) -> bool {
    let (Some(x), Some(y)) = (file_id(a), file_id(b)) else {
        return false;
    };
    x == y
}

/// Volume serial and file index of the entry itself (a symlink/junction is not followed, a broken one works too).
#[cfg(windows)]
fn file_id(p: &Path) -> Option<[u32; 3]> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    // kernel32 is always linked on Windows: no extra crate is needed for this one call.
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetFileInformationByHandle(file: *mut std::ffi::c_void, info: *mut [u32; 13]) -> i32;
    }
    // Same open as std's symlink_metadata: no access rights needed, folders need backup semantics.
    let file = std::fs::OpenOptions::new()
        .access_mode(0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
        .open(p)
        .ok()?;
    // BY_HANDLE_FILE_INFORMATION is 13 DWORDs: attributes, 3 FILETIMEs (2 DWORDs each), volume serial,
    // size high/low, link count, file index high/low.
    let mut info = [0u32; 13];
    // SAFETY: the handle is open for the call; `info` is a writable buffer of the struct's size and layout.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return None;
    }
    Some([info[7], info[11], info[12]])
}

pub fn fs_remove(path: String, recursive: bool) -> CmdResult<()> {
    let p = require_abs(&path)?;
    if is_root(p) {
        return Err("err.fs.invalidPath".into());
    }
    let meta = std::fs::symlink_metadata(p).map_err(|e| crate::err!("err.fs.read", error = e))?;
    // On Windows directory junctions and NTFS mount points are removed with remove_dir, not remove_file.
    #[cfg(windows)]
    if std::os::windows::fs::FileTypeExt::is_symlink_dir(&meta.file_type()) {
        return std::fs::remove_dir(p).map_err(|e| crate::err!("err.fs.write", error = e));
    }
    if meta.is_dir() && !meta.file_type().is_symlink() {
        if recursive {
            std::fs::remove_dir_all(p).map_err(|e| crate::err!("err.fs.write", error = e))
        } else {
            std::fs::remove_dir(p).map_err(|e| crate::err!("err.fs.write", error = e))
        }
    } else {
        std::fs::remove_file(p).map_err(|e| crate::err!("err.fs.write", error = e))
    }
}

/// The end of a move: deletes the transferred `files` of the folder `path`, then those of its `dirs` (parents first,
/// `path` among them) that are empty now. What appeared or changed meanwhile is not listed and stays.
/// Returns whether `path` itself is gone.
pub fn fs_remove_moved(path: String, files: Vec<String>, dirs: Vec<String>) -> CmdResult<bool> {
    let root = require_abs(&path)?;
    if is_root(root) {
        return Err("err.fs.invalidPath".into());
    }
    let inside = |p: &String| Ok::<_, String>(require_abs(p)?.starts_with(root));
    for p in files.iter().chain(&dirs) {
        if !inside(p)? {
            return Err("err.fs.invalidPath".into());
        }
    }
    let mut failed = Vec::new();
    for file in files {
        if let Err(e) = fs_remove(file.clone(), false) {
            failed.push((file, e));
        }
    }
    for dir in dirs.iter().rev() {
        let _ = std::fs::remove_dir(dir);
    }
    crate::ops::partial("err.fs.removePartial", &failed, &path)?;
    Ok(std::fs::symlink_metadata(root).is_err())
}

/// Moves to the Recycle Bin / Trash (batched in one process). On failure it does not fall back to permanent deletion:
/// items that cannot be moved stay in place, an error is returned and the UI asks separately about permanent deletion.
pub fn fs_trash(paths: Vec<String>) -> CmdResult<()> {
    let mut list = Vec::with_capacity(paths.len());
    for path in &paths {
        let p = require_abs(path)?;
        if is_root(p) {
            return Err("err.fs.invalidPath".into());
        }
        std::fs::symlink_metadata(p).map_err(|e| crate::err!("err.fs.read", error = e))?;
        list.push(p);
    }
    if list.is_empty() {
        return Ok(());
    }
    let out = trash_command(&list)
        .output()
        .map_err(|e| crate::err!("err.fs.write", error = e))?;
    // The exit code alone is not enough: check whether the item actually left its place.
    if out.status.success() && list.iter().all(|p| std::fs::symlink_metadata(p).is_err()) {
        return Ok(());
    }
    let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
    Err(crate::err!(
        "err.fs.write",
        error = if msg.is_empty() {
            out.status.to_string()
        } else {
            msg
        }
    ))
}

/// Paths are not embedded in the script but passed via an environment variable (PowerShell appends arguments after -Command to the script).
/// On drives without a recycle bin (network, removable) Shell silently deletes permanently: such drives are rejected.
#[cfg(windows)]
fn trash_command(paths: &[&Path]) -> std::process::Command {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const SCRIPT: &str = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName Microsoft.VisualBasic; \
        $u=[Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs; \
        $r=[Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin; $bad=0; \
        foreach ($p in ($env:XAXA_TRASH_PATHS -split [char]10)) { try { \
        $root=[System.IO.Path]::GetPathRoot($p); \
        if ($root.StartsWith('\\\\') -or ([System.IO.DriveInfo]::new($root)).DriveType -ne 'Fixed') { throw 'No Recycle Bin on this drive' } \
        if (Test-Path -LiteralPath $p -PathType Container) { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p,$u,$r) } \
        else { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p,$u,$r) } } \
        catch { [Console]::Error.WriteLine($p + ': ' + $_.Exception.Message); $bad=1 } }; exit $bad";
    let mut joined = std::ffi::OsString::new();
    for (i, p) in paths.iter().enumerate() {
        if i > 0 {
            joined.push("\n");
        }
        joined.push(p.as_os_str());
    }
    let mut cmd = std::process::Command::new("powershell.exe");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", SCRIPT])
        .env("XAXA_TRASH_PATHS", joined)
        .creation_flags(CREATE_NO_WINDOW);
    cmd
}

#[cfg(target_os = "macos")]
fn trash_command(paths: &[&Path]) -> std::process::Command {
    let mut cmd = std::process::Command::new("osascript");
    cmd.args([
        "-e",
        "on run argv",
        "-e",
        "repeat with p in argv",
        "-e",
        "tell application \"Finder\" to delete (POSIX file (contents of p))",
        "-e",
        "end repeat",
        "-e",
        "end run",
    ])
    .args(paths);
    cmd
}

#[cfg(not(any(windows, target_os = "macos")))]
fn trash_command(paths: &[&Path]) -> std::process::Command {
    let mut cmd = std::process::Command::new("gio");
    crate::local::host_env(cmd.args(["trash", "--"]).args(paths));
    cmd
}

/// Copies a file or folder; never overwrites anything existing at the target. Inner symlinks and
/// special files are skipped and reported once the rest is copied.
#[cfg(test)]
pub fn fs_copy(from: String, to: String) -> CmdResult<()> {
    copy_item(from, to, false)
}

/// What a copy does with the symlinks inside.
#[derive(Clone, Copy, PartialEq)]
enum Links {
    Skip,
    /// Only those that stay inside their folder
    Safe,
    /// As they are (a move keeps them)
    Exact,
}

fn copy_item(from: String, to: String, preserve: bool) -> CmdResult<()> {
    let src = require_abs(&from)?;
    let dst = require_abs(&to)?;
    if is_root(src) || is_root(dst) || is_inside(dst, src) {
        return Err("err.fs.invalidPath".into());
    }
    let meta = if preserve {
        std::fs::symlink_metadata(src)
    } else {
        std::fs::metadata(src)
    }
    .map_err(|e| crate::err!("err.fs.read", error = e))?;
    let mut skipped = Vec::new();
    let links = if preserve { Links::Safe } else { Links::Skip };
    copy_tree(src, dst, &meta, links, &mut skipped, &mut Vec::new())
        .map_err(|e| crate::err!("err.fs.write", error = e))?;
    if skipped.is_empty() {
        Ok(())
    } else {
        Err(crate::sftp::skipped_err(
            "err.sftp.skipped",
            &skipped,
            &[&from],
        ))
    }
}

/// `dst` (not created yet) is `src` or lies under it, also through symlinks or another letter case:
/// copying a folder into itself would recurse forever.
fn is_inside(dst: &Path, src: &Path) -> bool {
    let real = |p: &Path| std::fs::canonicalize(p).ok();
    let real_dst = dst
        .parent()
        .and_then(real)
        .zip(dst.file_name())
        .map(|(p, n)| p.join(n));
    match (real(src), real_dst) {
        (Some(s), Some(d)) => d.starts_with(s),
        _ => dst.starts_with(src),
    }
}

pub(crate) fn safe_link(target: &str) -> bool {
    !target.is_empty()
        && !target.contains(['�', ':', '\\'])
        && target
            .split('/')
            .all(|part| part == "." || crate::sftp::safe_name(part))
}

/// Why a link was skipped: an unsafe target counts as "not transferred", like without `preserve`.
pub(crate) fn link_err(e: std::io::Error) -> String {
    if e.kind() == std::io::ErrorKind::InvalidInput {
        crate::sftp::SPECIAL_ENTRY.into()
    } else {
        crate::sftp::io_err(e)
    }
}

/// Creates a symlink that stays inside its folder. One already there with the same target is left as it is.
pub(crate) fn create_link(target: &str, dst: &Path) -> std::io::Result<()> {
    create_link_kind(target, dst, None)
}

/// As `create_link`; `target_is_dir` lets a copy state the source target's type on Windows even
/// when the copied target directory has not been created yet.
pub(crate) fn create_link_kind(
    target: &str,
    dst: &Path,
    target_is_dir: Option<bool>,
) -> std::io::Result<()> {
    #[cfg(not(windows))]
    let _ = target_is_dir;
    if !safe_link(target) {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    let mut resolved = dst
        .parent()
        .ok_or(std::io::ErrorKind::InvalidInput)?
        .to_path_buf();
    for component in target.split('/') {
        resolved.push(component);
        match resolved.symlink_metadata() {
            Ok(meta) if meta.is_symlink() => return Err(std::io::ErrorKind::InvalidInput.into()),
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
            _ => {}
        }
    }
    #[cfg(unix)]
    let native = target;
    #[cfg(windows)]
    let native = target.replace('/', "\\");
    if std::fs::read_link(dst).is_ok_and(|t| t == Path::new(&native)) {
        return Ok(());
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(native, dst)
    }
    #[cfg(windows)]
    {
        let is_dir = target_is_dir.unwrap_or_else(|| resolved.is_dir());
        if is_dir {
            std::os::windows::fs::symlink_dir(&native, dst)
        } else {
            std::os::windows::fs::symlink_file(&native, dst)
        }
    }
}

fn copy_tree(
    src: &Path,
    dst: &Path,
    meta: &std::fs::Metadata,
    links: Links,
    skipped: &mut Vec<(String, String)>,
    done: &mut Vec<(PathBuf, std::fs::Metadata)>,
) -> std::io::Result<()> {
    let name = || src.display().to_string();
    if links == Links::Exact && meta.is_symlink() {
        let target = std::fs::read_link(src)?;
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, dst)?;
        #[cfg(windows)]
        if std::fs::metadata(src).is_ok_and(|m| m.is_dir()) {
            std::os::windows::fs::symlink_dir(target, dst)?;
        } else {
            std::os::windows::fs::symlink_file(target, dst)?;
        }
        done.push((src.to_path_buf(), meta.clone()));
    } else if links == Links::Safe && meta.is_symlink() {
        let link = std::fs::read_link(src)?;
        let raw = link.to_str().ok_or(std::io::ErrorKind::InvalidInput)?;
        let target = if cfg!(windows) {
            raw.replace('\\', "/")
        } else {
            raw.to_string()
        };
        // On Windows, use the source target's type: the copied target folder may come later in copy_tree.
        // Only touch the source after safe_link accepted the target; on Unix the kind is never needed.
        let target_is_dir = cfg!(windows)
            && safe_link(&target)
            && src
                .parent()
                .and_then(|p| std::fs::metadata(p.join(&link)).ok())
                .is_some_and(|m| m.is_dir());
        if let Err(e) = create_link_kind(&target, dst, Some(target_is_dir)) {
            skipped.push((name(), link_err(e)));
        }
    } else if meta.is_dir() {
        // First, so a folder that may not be read leaves no empty one
        let entries = std::fs::read_dir(src)?;
        #[cfg(not(unix))]
        let dir = std::fs::DirBuilder::new();
        #[cfg(unix)]
        let mut dir = std::fs::DirBuilder::new();
        // Never wider than the source, writable until it is filled
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(
            &mut dir,
            std::os::unix::fs::MetadataExt::mode(meta) & 0o777 | 0o700,
        );
        dir.create(dst)?;
        if links == Links::Exact {
            done.push((src.to_path_buf(), meta.clone()));
        }
        for e in entries {
            let e = e?;
            let (from, to) = (e.path(), dst.join(e.file_name()));
            let copied = e
                .metadata()
                .and_then(|m| copy_tree(&from, &to, &m, links, skipped, done));
            match copied {
                // A move deletes the original, so it needs everything
                Err(e) if links != Links::Exact => match crate::sftp::skip_reason(&e) {
                    Some(reason) => skipped.push((from.display().to_string(), reason)),
                    None => return Err(e),
                },
                r => r?,
            }
        }
        #[cfg(unix)]
        let _ = std::fs::set_permissions(dst, meta.permissions());
    } else if meta.is_file() {
        let mut out = std::fs::File::create_new(dst)?;
        let copied = std::fs::File::open(src)
            .and_then(|mut src| std::io::copy(&mut src, &mut out))
            .and_then(|_| out.set_permissions(meta.permissions()))
            // The original of a move is deleted next: its copy must be on the disk
            .and_then(|()| match links {
                Links::Exact => out.sync_all(),
                _ => Ok(()),
            });
        if let Err(e) = copied {
            // Created here: a cut-off copy must not stay under the final name
            drop(out);
            let _ = std::fs::remove_file(dst);
            return Err(e);
        }
        if let Ok(t) = meta.modified() {
            let _ = out.set_modified(t);
        }
        if links == Links::Exact {
            done.push((src.to_path_buf(), meta.clone()));
        }
    } else {
        skipped.push((name(), crate::sftp::SPECIAL_ENTRY.into()));
    }
    Ok(())
}

/// A regular file (links followed) up to the text limit, the same cap as remote reads
fn read_capped(path: &str) -> CmdResult<Vec<u8>> {
    crate::types::read_capped(require_abs(path)?, crate::sftp::TEXT_LIMIT)
}

/// Image preview of a local file: base64, capped like `fs_read_text` (same as `sftp_read_bytes`)
pub fn fs_read_bytes(path: String) -> CmdResult<String> {
    Ok(crate::sftp::encode_base64(&read_capped(&path)?))
}

pub fn fs_read_text(path: String) -> CmdResult<String> {
    let bytes = read_capped(&path)?;
    if bytes.contains(&0) {
        return Err("err.sftp.notText".into());
    }
    String::from_utf8(bytes).map_err(|_| "err.sftp.notText".to_string())
}

pub fn fs_write_text(path: String, content: String) -> CmdResult<()> {
    let p = require_abs(&path)?;
    if is_root(p) {
        return Err("err.fs.invalidPath".into());
    }
    if content.len() as u64 > crate::sftp::TEXT_LIMIT {
        return Err("err.sftp.tooBig".into());
    }
    // If the existing file was opened through a link its target is written; special files such as FIFOs/devices are rejected.
    let (target, perms) = match std::fs::metadata(p) {
        Ok(m) if m.is_file() => {
            // rename checks the folder permission; a read-only file must still be rejected as before
            std::fs::OpenOptions::new()
                .write(true)
                .open(p)
                .map_err(|e| crate::err!("err.fs.write", error = e))?;
            (
                std::fs::canonicalize(p).map_err(|e| crate::err!("err.fs.write", error = e))?,
                Some(m.permissions()),
            )
        }
        Ok(_) => return Err("err.fs.invalidPath".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (p.to_path_buf(), None),
        Err(e) => return Err(crate::err!("err.fs.write", error = e)),
    };
    write_atomic(&target, content.as_bytes(), perms)
        .map_err(|e| crate::err!("err.fs.write", error = e))
}

/// Larger than any screenshot; the image is only staged for an upload
const PASTED_IMAGE_LIMIT: usize = 64 * 1024 * 1024;

/// File extension for the image formats AI agents accept, recognised by the file signature
fn image_ext(data: &[u8]) -> Option<&'static str> {
    if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("png")
    } else if data.starts_with(b"\xff\xd8\xff") {
        Some("jpg")
    } else if data.starts_with(b"GIF8") {
        Some("gif")
    } else if data.len() >= 12 && data.starts_with(b"RIFF") && &data[8..12] == b"WEBP" {
        Some("webp")
    } else {
        None
    }
}

pub(crate) const PASTE_PREFIX: &str = "xaxa-paste-";

/// Deletes pasted images older than a day from the temp folder: their upload was dropped, or the app closed before it
/// ended.
pub fn clean_pasted_images(dir: &Path) {
    let old = |e: &std::fs::DirEntry| {
        e.file_name().to_string_lossy().starts_with(PASTE_PREFIX)
            && e.metadata().is_ok_and(|m| {
                m.is_file()
                    && m.modified()
                        .ok()
                        .and_then(|t| t.elapsed().ok())
                        .is_some_and(|age| age > std::time::Duration::from_secs(24 * 60 * 60))
            })
    };
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        if old(&entry) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// A pasted clipboard image as an owner-only temp file (random name), so it can go through the upload queue
pub fn fs_write_temp_image(data: &[u8]) -> CmdResult<String> {
    use std::io::Write;
    let ext = image_ext(data).ok_or("err.fs.notImage")?;
    if data.len() > PASTED_IMAGE_LIMIT {
        return Err("err.fs.tooBig".into());
    }
    let path = std::env::temp_dir().join(format!("{PASTE_PREFIX}{}.{ext}", uuid::Uuid::new_v4()));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
    if let Err(e) = opts.open(&path).and_then(|mut f| f.write_all(data)) {
        let _ = std::fs::remove_file(&path);
        return Err(crate::err!("err.fs.write", error = e));
    }
    Ok(path.display().to_string())
}

/// Writes to a temp file in the same folder and renames: a crash or full disk never leaves the original file half-written.
fn write_atomic(
    path: &Path,
    bytes: &[u8],
    perms: Option<std::fs::Permissions>,
) -> std::io::Result<()> {
    use std::io::Write;
    let invalid = || std::io::Error::from(std::io::ErrorKind::InvalidInput);
    let dir = path.parent().ok_or_else(invalid)?;
    path.file_name().ok_or_else(invalid)?;
    // Fixed length: the target's name may already be as long as a file name can be
    let tmp = dir.join(format!(".xaxa-{}.tmp", uuid::Uuid::new_v4()));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    // Create the staging file owner-only on Unix before writing bytes so edits to 0600 files (e.g. ~/.ssh/config, .env)
    // are never briefly world-readable in the temp file; existing permissions are restored below before rename.
    // A new file (no perms to restore) gets the usual 0666 minus umask, like any other app creating it.
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(if perms.is_some() { 0o600 } else { 0o666 });
    }
    let result = opts
        .open(&tmp)
        .and_then(|mut f| {
            f.write_all(bytes)?;
            if let Some(perms) = perms {
                f.set_permissions(perms)?;
            }
            f.sync_all()
        })
        .and_then(|_| std::fs::rename(&tmp, path));
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

/// Program and arguments that show `p` in the OS file manager (Windows/macOS select it, others open its folder).
#[cfg(windows)]
fn reveal_command(p: &Path) -> CmdResult<(&'static str, RevealArgs)> {
    let s = p.to_string_lossy();
    // The argument is passed raw (explorer parses its own command line), so a quote must not end it early.
    if s.contains('"') {
        return Err("err.fs.invalidPath".into());
    }
    Ok(("explorer", format!("/select,\"{s}\"")))
}

#[cfg(target_os = "macos")]
fn reveal_command(p: &Path) -> CmdResult<(&'static str, RevealArgs)> {
    Ok(("open", vec!["-R".into(), p.into()]))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn reveal_command(p: &Path) -> CmdResult<(&'static str, RevealArgs)> {
    let dir = if p.is_dir() {
        p
    } else {
        p.parent().unwrap_or(p)
    };
    Ok(("xdg-open", vec![dir.into()]))
}

#[cfg(windows)]
type RevealArgs = String;
#[cfg(not(windows))]
type RevealArgs = Vec<std::ffi::OsString>;

/// Validates `path` and builds the file manager command without launching anything.
fn reveal_args(path: &str) -> CmdResult<(&'static str, RevealArgs)> {
    let p = require_abs(path)?;
    if std::fs::symlink_metadata(p).is_err() {
        return Err("err.fs.notFound".into());
    }
    reveal_command(p)
}

/// The host path of a folder a shell reported (untrusted, OSC 7): a plain absolute local path, a WSL one of a detected
/// distro through `\\wsl.localhost\<distro>\…` (no UNC, device, relative or `..` path; same rules as git_head).
fn reported_folder(path: &str, distro: Option<&str>) -> CmdResult<String> {
    if let Some(d) = distro {
        crate::local::wsl_exe(d).ok_or("err.fs.notFound")?;
    }
    crate::git::host_path(path, distro)
        .map(|p| p.to_string_lossy().into_owned())
        .ok_or_else(|| "err.fs.invalidPath".into())
}

pub fn fs_reveal(path: String) -> CmdResult<()> {
    let (program, args) = reveal_args(&path)?;
    let mut cmd = std::process::Command::new(program);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::raw_arg(&mut cmd, args);
    #[cfg(not(windows))]
    cmd.args(args);
    let mut child = crate::local::host_env(&mut cmd)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| crate::err!("err.fs.error", error = e))?;
    // Not awaited; only reaped so no zombie process remains.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[derive(serde::Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OpenPathOutcome {
    /// "opened" | "revealed" | "editor"
    pub action: String,
    pub resolved: String,
}

#[derive(serde::Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PathStat {
    pub raw: String,
    pub exists: bool,
    pub is_dir: bool,
    pub is_executable: bool,
    pub resolved: Option<String>,
}

const MAX_STAT_BATCH: usize = 32;

/// Rejects UNC paths (`\\host\share`, `//host/share`), device paths (`\\?\`, `\\.\`), and control chars.
fn is_unsafe_raw_path(raw: &str) -> bool {
    let s = raw.trim();
    s.is_empty()
        || s.len() > 4096
        || s.chars().any(|c| c.is_control())
        || s.starts_with(r"\\")
        || s.starts_with("//")
}

fn is_windows_drive_path(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')
}

/// Derives a WSL user's POSIX home (`/home/<user>` or `/root`) from their current POSIX `cwd`.
fn wsl_home_from_cwd(cwd: &str) -> Option<String> {
    if cwd == "/root" || cwd.starts_with("/root/") {
        return Some("/root".into());
    }
    let rest = cwd.strip_prefix("/home/")?;
    let user = rest
        .split('/')
        .next()
        .filter(|u| !u.is_empty() && *u != "." && *u != "..")?;
    Some(format!("/home/{user}"))
}

/// Resolves a terminal-displayed path (absolute, `~/...`, or relative to `cwd`; or WSL path when `distro` is set)
/// into a safe host `PathBuf` without allowing UNC/device paths.
pub(crate) fn resolve_local_target(
    raw: &str,
    cwd: Option<&str>,
    distro: Option<&str>,
    home: Option<&Path>,
) -> CmdResult<PathBuf> {
    let trimmed = raw.trim();
    if is_unsafe_raw_path(trimmed) {
        return Err("err.fs.invalidPath".into());
    }
    if let Some(d) = distro
        && !is_windows_drive_path(trimmed)
    {
        // WSL path: expand `~`/`~/...` from POSIX cwd home, join relative paths against POSIX cwd,
        // then map through verified `\\wsl.localhost\<distro>\...`.
        let posix = if trimmed.starts_with('/') {
            trimmed.to_owned()
        } else if trimmed == "~" {
            cwd.and_then(wsl_home_from_cwd).ok_or("err.fs.absolute")?
        } else if let Some(rest) = trimmed.strip_prefix("~/") {
            let wsl_home = cwd.and_then(wsl_home_from_cwd).ok_or("err.fs.absolute")?;
            format!("{wsl_home}/{rest}")
        } else if let Some(base) = cwd.filter(|c| c.starts_with('/')) {
            format!("{}/{}", base.trim_end_matches('/'), trimmed)
        } else {
            return Err("err.fs.absolute".into());
        };
        let normalized = normalize_posix_path(&posix)?;
        let host = reported_folder(&normalized, Some(d))?;
        return Ok(PathBuf::from(host));
    }

    let expanded: PathBuf = if trimmed == "~" {
        home.ok_or("err.fs.home")?.to_path_buf()
    } else if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        home.ok_or("err.fs.home")?.join(rest)
    } else {
        let p = Path::new(trimmed);
        if p.is_absolute() {
            p.to_path_buf()
        } else if let Some(base) = cwd.map(str::trim).filter(|c| !is_unsafe_raw_path(c)) {
            let b = Path::new(base);
            if !b.is_absolute() {
                return Err("err.fs.absolute".into());
            }
            b.join(p)
        } else {
            return Err("err.fs.absolute".into());
        }
    };

    // Normalize `.` / `..` lexically without requiring the target to exist yet, and reject UNC results.
    let mut clean = PathBuf::new();
    for comp in expanded.components() {
        match comp {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                clean.pop();
            }
            other => clean.push(other),
        }
    }
    let clean_str = clean.to_string_lossy();
    if clean_str.starts_with(r"\\") || clean_str.starts_with("//") || !clean.is_absolute() {
        return Err("err.fs.invalidPath".into());
    }
    Ok(clean)
}

fn normalize_posix_path(path: &str) -> CmdResult<String> {
    if !path.starts_with('/') || path.contains('\0') {
        return Err("err.fs.invalidPath".into());
    }
    let mut parts: Vec<&str> = Vec::new();
    for seg in path.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    Ok(format!("/{}", parts.join("/")))
}

#[inline]
fn is_path_sep_byte(b: u8) -> bool {
    b == b'\\' || b == b'/'
}

/// True when `p` is a UNC (`\\host\share`, `//host/share`, `\\?\UNC\...`) or device (`\\.\...`) path.
/// Allows Windows extended-length local drive paths (`\\?\C:\...`) and verified `\\wsl.localhost\<distro>\...`
/// when `allowed_wsl_distro` is `Some(distro)`.
fn is_unc_or_device_path(p: &Path, allowed_wsl_distro: Option<&str>) -> bool {
    let s = p.to_string_lossy();
    let b = s.as_bytes();
    if b.len() < 2 || !is_path_sep_byte(b[0]) || !is_path_sep_byte(b[1]) {
        return false;
    }
    // Check `\\?\` or `//?/`
    if b.len() >= 4 && b[2] == b'?' && is_path_sep_byte(b[3]) {
        let rest = &s[4..];
        let rb = rest.as_bytes();
        // Allow local drive extended-length paths like `\\?\C:\...`
        if rb.len() >= 3 && rb[0].is_ascii_alphabetic() && rb[1] == b':' && is_path_sep_byte(rb[2])
        {
            return false;
        }
        if rb.len() >= 4 && rb[..3].eq_ignore_ascii_case(b"UNC") && is_path_sep_byte(rb[3]) {
            return !is_allowed_wsl_unc_body(&rest[4..], allowed_wsl_distro);
        }
        return true;
    }
    !is_allowed_wsl_unc_body(&s[2..], allowed_wsl_distro)
}

fn is_allowed_wsl_unc_body(rest: &str, allowed_wsl_distro: Option<&str>) -> bool {
    let Some(distro) = allowed_wsl_distro else {
        return false;
    };
    let Some(sep_idx) = rest.find(['\\', '/']) else {
        return false;
    };
    let server = &rest[..sep_idx];
    let after = &rest[sep_idx + 1..];
    if !server.eq_ignore_ascii_case("wsl.localhost") && !server.eq_ignore_ascii_case("wsl$") {
        return false;
    }
    let target_distro = after.split(['\\', '/']).next().unwrap_or("");
    target_distro.eq_ignore_ascii_case(distro)
}

/// Walks every path prefix component incrementally so the OS never chases an intermediate
/// directory symlink/junction into a remote UNC/device share. Returns `Ok(Some((resolved_path, meta)))`
/// when the final target exists as a non-symlink, avoiding a duplicate `std::fs::metadata` call.
fn check_symlink_chain_safe(
    p: &Path,
    allowed_wsl_distro: Option<&str>,
) -> CmdResult<Option<(PathBuf, std::fs::Metadata)>> {
    let mut cur = p.to_path_buf();
    for _ in 0..16 {
        if is_unc_or_device_path(&cur, allowed_wsl_distro) {
            return Err("err.fs.invalidPath".into());
        }
        let comps: Vec<std::path::Component<'_>> = cur.components().collect();
        let mut prefix = PathBuf::new();
        let mut redirected: Option<PathBuf> = None;
        let mut leaf_meta: Option<std::fs::Metadata> = None;

        for (idx, comp) in comps.iter().enumerate() {
            prefix.push(comp);
            if matches!(
                comp,
                std::path::Component::Prefix(_) | std::path::Component::RootDir
            ) {
                continue;
            }
            let is_last = idx + 1 == comps.len();
            let Ok(meta) = std::fs::symlink_metadata(&prefix) else {
                return Ok(None);
            };
            let link_target: Option<PathBuf> = if meta.file_type().is_symlink() {
                Some(std::fs::read_link(&prefix).map_err(|_| "err.fs.invalidPath".to_string())?)
            } else {
                #[cfg(windows)]
                {
                    use std::os::windows::fs::MetadataExt;
                    // Also catch Windows NTFS directory junctions (`FILE_ATTRIBUTE_REPARSE_POINT`).
                    if (meta.file_attributes() & 0x0400) != 0 {
                        std::fs::read_link(&prefix).ok()
                    } else {
                        None
                    }
                }
                #[cfg(not(windows))]
                {
                    None
                }
            };
            if let Some(link) = link_target {
                if is_unc_or_device_path(&link, allowed_wsl_distro) {
                    return Err("err.fs.invalidPath".into());
                }
                let mut next = if link.is_absolute() {
                    link
                } else {
                    prefix
                        .parent()
                        .ok_or_else(|| "err.fs.invalidPath".to_string())?
                        .join(link)
                };
                for rem in &comps[idx + 1..] {
                    next.push(rem);
                }
                redirected = Some(next);
                break;
            }
            if is_last {
                leaf_meta = Some(meta);
            }
        }

        if let Some(next) = redirected {
            cur = next;
            continue;
        }
        return Ok(leaf_meta.map(|m| (cur, m)));
    }
    Err("err.fs.invalidPath".into())
}

/// True when `p` is an executable script, binary, launcher, or macOS app bundle that must be revealed
/// in its folder instead of launched on Ctrl+Click.
pub(crate) fn is_executable_file(p: &Path, meta: &std::fs::Metadata) -> bool {
    if let Some(ext) = p.extension().and_then(|e| e.to_str()) {
        let low = ext.to_ascii_lowercase();
        if meta.is_dir() {
            // On macOS, `.app` / `.workflow` / `.action` / `.pkg` / `.bundle` directories execute when passed to `open`.
            return cfg!(target_os = "macos")
                && matches!(
                    low.as_str(),
                    "app" | "workflow" | "action" | "pkg" | "bundle"
                );
        }
        if !meta.is_file() {
            return false;
        }
        // Opening a generated report in the browser is a main use of terminal links; `.js`: see below
        if !matches!(low.as_str(), "html" | "htm" | "svg" | "js")
            && let Some(name) = p.file_name()
            && crate::external_edit::runs_when_opened(&name.to_string_lossy())
        {
            return true;
        }
        if matches!(
            low.as_str(),
            "exe"
                | "bat"
                | "cmd"
                | "ps1"
                | "msi"
                | "vbs"
                | "vbe"
                | "js"
                | "jse"
                | "wsf"
                | "wsh"
                | "scr"
                | "com"
                | "pif"
                | "lnk"
                | "reg"
                | "hta"
                | "sh"
                | "bash"
                | "zsh"
                | "fish"
                | "command"
                | "run"
                | "appimage"
                | "bin"
                | "desktop"
                | "url"
                | "msc"
                | "cpl"
                | "chm"
                | "inf"
                | "scf"
                | "jar"
                | "py"
                | "pyw"
                | "appref-ms"
                | "settingcontent-ms"
                | "library-ms"
                | "dmg"
                | "pkg"
                | "scpt"
                | "tool"
        ) {
            // Note: `.js` is often source code on Unix; only treat `.js` as executable on Windows (WSH).
            if low != "js" || cfg!(windows) {
                return true;
            }
        }
    } else if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 != 0 {
            return true;
        }
    }
    false
}

fn open_with_os_default(p: &Path) -> CmdResult<()> {
    #[cfg(target_os = "linux")]
    let mut cmd = {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(p);
        c
    };
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = std::process::Command::new("open");
        c.arg(p);
        c
    };
    #[cfg(windows)]
    let mut cmd = {
        let s = p.to_string_lossy();
        if s.contains('"') {
            return Err("err.fs.invalidPath".into());
        }
        let mut c = std::process::Command::new("explorer");
        c.arg(p);
        c
    };
    let mut child = crate::local::host_env(&mut cmd)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| crate::err!("err.fs.error", error = e))?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn fs_open_path(
    path: String,
    cwd: Option<String>,
    distro: Option<String>,
    home: Option<PathBuf>,
    reveal_only: bool,
    editor: Option<String>,
    line: Option<u32>,
    col: Option<u32>,
) -> CmdResult<OpenPathOutcome> {
    let target = resolve_local_target(&path, cwd.as_deref(), distro.as_deref(), home.as_deref())?;
    let meta = match check_symlink_chain_safe(&target, distro.as_deref())? {
        Some((_, m)) => m,
        None => std::fs::metadata(&target).map_err(|_| "err.fs.notFound".to_string())?,
    };
    // Reject special files (FIFOs, device nodes, sockets).
    if !meta.is_file() && !meta.is_dir() {
        return Err("err.fs.invalidPath".into());
    }
    let canonical = std::fs::canonicalize(&target).map_err(|_| "err.fs.notFound".to_string())?;
    if is_unc_or_device_path(&canonical, distro.as_deref()) {
        return Err("err.fs.invalidPath".into());
    }
    let resolved = target.to_string_lossy().into_owned();

    if reveal_only {
        fs_reveal(resolved.clone())?;
        return Ok(OpenPathOutcome {
            action: "revealed".into(),
            resolved,
        });
    }

    // If a regular file has a `:line[:col]` target and the user configured an external editor,
    // open it directly in the editor (safe even for executable scripts like `run.sh:42`).
    if meta.is_file()
        && line.is_some()
        && let Some(ed) = editor.as_deref().map(str::trim).filter(|e| !e.is_empty())
    {
        match crate::external_edit::open_local_in_editor(ed, &target, line, col) {
            Ok(()) => {
                return Ok(OpenPathOutcome {
                    action: "editor".into(),
                    resolved,
                });
            }
            // Never silently fall through to OS default opener when batch metacharacter validation failed.
            Err(e) if e == "err.fs.invalidPath" => return Err(e),
            Err(_) => {}
        }
    }

    // Check executable status on BOTH the link path and canonical target path so symlinks
    // like `notes.txt -> evil.bat` cannot bypass executable detection.
    if is_executable_file(&target, &meta) || is_executable_file(&canonical, &meta) {
        fs_reveal(resolved.clone())?;
        return Ok(OpenPathOutcome {
            action: "revealed".into(),
            resolved,
        });
    }

    open_with_os_default(&target)?;
    Ok(OpenPathOutcome {
        action: "opened".into(),
        resolved,
    })
}

pub fn fs_stat_paths(
    paths: Vec<String>,
    cwd: Option<String>,
    distro: Option<String>,
    home: Option<PathBuf>,
) -> Vec<PathStat> {
    paths
        .into_iter()
        .take(MAX_STAT_BATCH)
        .map(|raw| {
            let Ok(target) =
                resolve_local_target(&raw, cwd.as_deref(), distro.as_deref(), home.as_deref())
            else {
                return PathStat {
                    raw,
                    exists: false,
                    is_dir: false,
                    is_executable: false,
                    resolved: None,
                };
            };
            let Ok(safe_leaf) = check_symlink_chain_safe(&target, distro.as_deref()) else {
                return PathStat {
                    raw,
                    exists: false,
                    is_dir: false,
                    is_executable: false,
                    resolved: None,
                };
            };
            let resolved_and_meta = match safe_leaf {
                Some(pair) => Some(pair),
                None => std::fs::metadata(&target).ok().map(|m| (target.clone(), m)),
            };
            match resolved_and_meta {
                Some((resolved_leaf, meta)) if meta.is_file() || meta.is_dir() => {
                    // On Unix, `check_symlink_chain_safe` already walked symlinks and returned the resolved leaf;
                    // skip redundant `canonicalize()` in batch stat. Keep `canonicalize()` on Windows for UNC/trailing-dot safety.
                    #[cfg(windows)]
                    let final_path = {
                        let c = std::fs::canonicalize(&target).ok();
                        if c.as_deref()
                            .is_some_and(|p| is_unc_or_device_path(p, distro.as_deref()))
                        {
                            return PathStat {
                                raw,
                                exists: false,
                                is_dir: false,
                                is_executable: false,
                                resolved: None,
                            };
                        }
                        c.unwrap_or(resolved_leaf)
                    };
                    #[cfg(not(windows))]
                    let final_path = resolved_leaf;
                    let is_exec = is_executable_file(&target, &meta)
                        || is_executable_file(&final_path, &meta);
                    PathStat {
                        raw,
                        exists: true,
                        is_dir: meta.is_dir(),
                        is_executable: is_exec,
                        resolved: Some(target.to_string_lossy().into_owned()),
                    }
                }
                _ => PathStat {
                    raw,
                    exists: false,
                    is_dir: false,
                    is_executable: false,
                    resolved: None,
                },
            }
        })
        .collect()
}

/// Tauri commands: file system calls run on a separate thread. A slow or unresponsive
/// (network/USB) disk must not block the tokio worker and stall SSH/SFTP sessions (RUST-05).
pub mod cmd {
    use crate::types::{CmdResult, FileEntry};

    async fn blocking<T: Send + 'static>(
        f: impl FnOnce() -> CmdResult<T> + Send + 'static,
    ) -> CmdResult<T> {
        tokio::task::spawn_blocking(f)
            .await
            .map_err(|e| e.to_string())?
    }

    #[tauri::command]
    pub async fn fs_upload_size(paths: Vec<String>) -> CmdResult<u64> {
        blocking(move || {
            use crate::sftp::{MAX_RECURSIVE_ENTRIES, io_err, too_many};
            let mut stack = Vec::new();
            for path in paths {
                stack.push(super::require_abs(&path)?.to_owned());
            }
            let mut count = stack.len();
            let mut total = 0u64;
            while let Some(path) = stack.pop() {
                if count > MAX_RECURSIVE_ENTRIES {
                    return Err(too_many());
                }
                let meta = std::fs::symlink_metadata(&path).map_err(io_err)?;
                if meta.is_file() {
                    total = total.saturating_add(meta.len());
                } else if meta.is_dir() {
                    for child in std::fs::read_dir(path).map_err(io_err)? {
                        count += 1;
                        if count > MAX_RECURSIVE_ENTRIES {
                            return Err(too_many());
                        }
                        stack.push(child.map_err(io_err)?.path());
                    }
                }
            }
            Ok(total)
        })
        .await
    }

    #[tauri::command]
    pub async fn fs_list(path: String, strict: Option<bool>) -> CmdResult<Vec<FileEntry>> {
        blocking(move || super::list_directory(path, strict.unwrap_or(false))).await
    }

    #[tauri::command]
    pub async fn fs_mkdir(path: String) -> CmdResult<()> {
        blocking(move || super::fs_mkdir(path)).await
    }

    #[tauri::command]
    pub async fn fs_rename(from: String, to: String) -> CmdResult<()> {
        blocking(move || super::fs_rename(from, to)).await
    }

    #[tauri::command]
    pub async fn fs_remove(path: String, recursive: bool) -> CmdResult<()> {
        blocking(move || super::fs_remove(path, recursive)).await
    }

    #[tauri::command]
    pub async fn fs_remove_moved(
        path: String,
        files: Vec<String>,
        dirs: Vec<String>,
    ) -> CmdResult<bool> {
        blocking(move || super::fs_remove_moved(path, files, dirs)).await
    }

    #[tauri::command]
    pub async fn fs_trash(paths: Vec<String>) -> CmdResult<()> {
        blocking(move || super::fs_trash(paths)).await
    }

    #[tauri::command]
    pub async fn fs_copy(from: String, to: String, preserve_links: Option<bool>) -> CmdResult<()> {
        blocking(move || super::copy_item(from, to, preserve_links.unwrap_or(false))).await
    }

    #[tauri::command]
    pub async fn fs_read_text(path: String) -> CmdResult<String> {
        blocking(move || super::fs_read_text(path)).await
    }

    #[tauri::command]
    pub async fn fs_read_bytes(path: String) -> CmdResult<String> {
        blocking(move || super::fs_read_bytes(path)).await
    }

    #[tauri::command]
    pub async fn fs_write_text(path: String, content: String) -> CmdResult<()> {
        blocking(move || super::fs_write_text(path, content)).await
    }

    /// The image bytes come as the raw request body (no JSON number array for megabytes of data)
    #[tauri::command]
    pub async fn fs_write_temp_image(request: tauri::ipc::Request<'_>) -> CmdResult<String> {
        let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
            return Err("err.fs.notImage".into());
        };
        let data = data.clone();
        blocking(move || super::fs_write_temp_image(&data)).await
    }

    #[tauri::command]
    pub async fn fs_reveal(path: String) -> CmdResult<()> {
        blocking(move || super::fs_reveal(path)).await
    }

    /// A project folder (reported by its shell; `distro`: its WSL distro) in the OS file manager
    #[tauri::command]
    pub async fn folder_reveal(path: String, distro: Option<String>) -> CmdResult<()> {
        blocking(move || super::fs_reveal(super::reported_folder(&path, distro.as_deref())?)).await
    }

    /// Opens a terminal-clicked local path/folder with the OS default handler (or configured editor for :line:col);
    /// executables are always revealed in their folder instead of launched.
    #[tauri::command]
    #[allow(clippy::too_many_arguments)]
    pub async fn fs_open_path<R: tauri::Runtime>(
        app: tauri::AppHandle<R>,
        path: String,
        cwd: Option<String>,
        distro: Option<String>,
        reveal_only: Option<bool>,
        editor: Option<String>,
        line: Option<u32>,
        col: Option<u32>,
    ) -> CmdResult<super::OpenPathOutcome> {
        use tauri::Manager;
        let home = app.path().home_dir().ok();
        blocking(move || {
            super::fs_open_path(
                path,
                cwd,
                distro,
                home,
                reveal_only.unwrap_or(false),
                editor,
                line,
                col,
            )
        })
        .await
    }

    /// Batch-validates candidate terminal paths (capped at 32) without launching anything.
    #[tauri::command]
    pub async fn fs_stat_paths<R: tauri::Runtime>(
        app: tauri::AppHandle<R>,
        paths: Vec<String>,
        cwd: Option<String>,
        distro: Option<String>,
    ) -> CmdResult<Vec<super::PathStat>> {
        use tauri::Manager;
        let home = app.path().home_dir().ok();
        blocking(move || Ok(super::fs_stat_paths(paths, cwd, distro, home))).await
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    // On a single-threaded runtime too, commands run in a separate pool and return the result.
    #[tokio::test(flavor = "current_thread")]
    async fn commands_run_on_blocking_pool() {
        let d = tempfile::tempdir().unwrap();
        let sub = d.path().join("sub");
        cmd::fs_mkdir(sub.display().to_string()).await.unwrap();
        let list = cmd::fs_list(d.path().display().to_string(), None)
            .await
            .unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "sub");
        std::fs::write(sub.join("a"), b"abc").unwrap();
        std::fs::write(d.path().join("b"), b"xy").unwrap();
        assert_eq!(
            cmd::fs_upload_size(vec![d.path().display().to_string()])
                .await
                .unwrap(),
            5
        );
        assert_eq!(
            cmd::fs_read_text("relative".into()).await,
            Err("err.fs.absolute".into())
        );
    }

    #[test]
    fn the_end_of_a_move_keeps_what_was_not_transferred() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("logs");
        let at = |rel: &str| root.join(rel).display().to_string();
        std::fs::create_dir_all(root.join("old")).unwrap();
        for rel in ["a", "old/b", "new"] {
            std::fs::write(root.join(rel), rel).unwrap();
        }
        let path = root.display().to_string();
        let dirs = vec![path.clone(), at("old")];
        let gone = fs_remove_moved(path.clone(), vec![at("a"), at("old/b")], dirs.clone());
        assert_eq!(gone, Ok(false));
        assert!(root.join("new").exists() && !root.join("old").exists());
        let outside = tmp.path().join("x").display().to_string();
        std::fs::write(&outside, "x").unwrap();
        assert!(fs_remove_moved(path.clone(), vec![outside.clone()], vec![]).is_err());
        assert!(std::path::Path::new(&outside).exists());
        assert_eq!(fs_remove_moved(path, vec![at("new")], dirs), Ok(true));
        assert!(!root.exists());
    }

    #[test]
    fn pasted_image_is_an_owner_only_temp_file_named_by_its_format() {
        let png = b"\x89PNG\r\n\x1a\nfake-image-data";
        let path = fs_write_temp_image(png).unwrap();
        let p = Path::new(&path);
        let name = p.file_name().unwrap().to_string_lossy();
        assert!(
            name.starts_with("xaxa-paste-") && name.ends_with(".png"),
            "{name}"
        );
        assert_eq!(p.parent().unwrap(), std::env::temp_dir());
        assert_eq!(std::fs::read(p).unwrap(), png);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(p).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        std::fs::remove_file(p).unwrap();
        // Each paste gets its own name
        let a = fs_write_temp_image(b"\xff\xd8\xff\xe0jpeg").unwrap();
        let b = fs_write_temp_image(b"\xff\xd8\xff\xe0jpeg").unwrap();
        assert!(a.ends_with(".jpg") && a != b);
        std::fs::remove_file(a).unwrap();
        std::fs::remove_file(b).unwrap();
        assert_eq!(image_ext(b"GIF89a"), Some("gif"));
        assert_eq!(image_ext(b"RIFF\0\0\0\0WEBPVP8 "), Some("webp"));
        assert_eq!(
            fs_write_temp_image(b"II*\0tiff"),
            Err("err.fs.notImage".into())
        );
        assert_eq!(fs_write_temp_image(b""), Err("err.fs.notImage".into()));
    }

    fn list(dir: &Path) -> Vec<FileEntry> {
        fs_list(dir.display().to_string()).unwrap()
    }

    fn names(entries: &[FileEntry]) -> Vec<&str> {
        entries.iter().map(|e| e.name.as_str()).collect()
    }

    fn entry<'a>(entries: &'a [FileEntry], name: &str) -> &'a FileEntry {
        entries
            .iter()
            .find(|e| e.name == name)
            .unwrap_or_else(|| panic!("{name} missing"))
    }

    #[test]
    fn home_dir() {
        let app = crate::term::testing::mock_app();
        let home = fs_home(app.handle().clone()).unwrap();
        assert!(
            Path::new(&home).is_absolute() && Path::new(&home).is_dir(),
            "{home}"
        );
        #[cfg(unix)]
        if let Ok(env) = std::env::var("HOME") {
            assert_eq!(home, env.trim_end_matches('/'));
        }
    }

    #[test]
    fn lists_sorted_with_metadata() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path();
        std::fs::create_dir(p.join("beta")).unwrap();
        std::fs::create_dir(p.join("Alpha")).unwrap();
        std::fs::create_dir(p.join(".hidden-dir")).unwrap();
        std::fs::write(p.join("c.txt"), "12345").unwrap();
        std::fs::write(p.join(".hidden"), "").unwrap();
        std::fs::write(p.join("Zeta"), vec![0u8; 70_000]).unwrap();
        std::fs::write(p.join("ünï cödé ğ.md"), "x").unwrap();
        std::fs::write(p.join("blank spaces .txt"), "x").unwrap();
        std::fs::write(p.join("ılık"), "x").unwrap();

        let mtime = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        std::fs::File::options()
            .write(true)
            .open(p.join("c.txt"))
            .unwrap()
            .set_modified(mtime)
            .unwrap();

        let e = list(p);
        // Folders first, then the rest; case-insensitive (code point) name order, hidden entries included.
        assert_eq!(
            names(&e),
            [
                ".hidden-dir",
                "Alpha",
                "beta",
                ".hidden",
                "blank spaces .txt",
                "c.txt",
                "Zeta",
                "ünï cödé ğ.md",
                "ılık"
            ]
        );

        let c = entry(&e, "c.txt");
        assert_eq!(
            (c.kind, c.size, c.mtime),
            (EntryKind::File, 5, Some(1_700_000_000))
        );
        assert_eq!(c.path, p.join("c.txt").display().to_string());
        assert_eq!(entry(&e, "Zeta").size, 70_000);
        assert_eq!(entry(&e, "Alpha").kind, EntryKind::Dir);
        assert!(entry(&e, "Alpha").mtime.is_some_and(|t| t > 1_700_000_000));
        #[cfg(unix)]
        assert!(e.iter().all(|x| x.perms.is_some()));
        #[cfg(not(unix))]
        assert!(e.iter().all(|x| x.perms.is_none()));
        assert!(list(&p.join("beta")).is_empty());
    }

    #[test]
    fn rejects_bad_paths() {
        let d = tempfile::tempdir().unwrap();
        for rel in ["", ".", "relative/path", "~"] {
            #[cfg(windows)]
            if rel.is_empty() {
                continue; // On Windows an empty path is the drive list.
            }
            assert_eq!(
                fs_list(rel.into()).unwrap_err(),
                "err.fs.absolute",
                "{rel:?}"
            );
        }
        let missing = fs_list(d.path().join("missing").display().to_string()).unwrap_err();
        assert!(missing.starts_with("err.fs.readDir|"), "{missing}");
        std::fs::write(d.path().join("file"), "").unwrap();
        assert!(fs_list(d.path().join("file").display().to_string()).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn write_text_keeps_read_only_file() {
        use std::os::unix::fs::PermissionsExt;

        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("read-only.txt");
        std::fs::write(&f, "old").unwrap();
        std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o444)).unwrap();
        // root can write to any file; nothing to check in that case
        if std::fs::OpenOptions::new().write(true).open(&f).is_ok() {
            return;
        }
        let e = fs_write_text(f.display().to_string(), "new".into()).unwrap_err();
        assert!(e.starts_with("err.fs.write|"), "{e}");
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "old");
    }

    #[cfg(unix)]
    #[test]
    fn unix_special_entries() {
        use std::os::unix::fs::{PermissionsExt, symlink};

        let d = tempfile::tempdir().unwrap();
        let p = d.path();
        std::fs::create_dir(p.join("target-dir")).unwrap();
        std::fs::write(p.join("target.txt"), "content").unwrap();
        symlink(p.join("target-dir"), p.join("dir-link")).unwrap();
        symlink("target.txt", p.join("file-link")).unwrap();
        symlink(p.join("missing"), p.join("broken-link")).unwrap();
        let _sock = std::os::unix::net::UnixListener::bind(p.join("socket")).unwrap();
        std::fs::write(p.join("line\nbreak"), "").unwrap();
        std::fs::write(p.join("perms"), "").unwrap();
        std::fs::set_permissions(p.join("perms"), std::fs::Permissions::from_mode(0o4751)).unwrap();
        std::fs::set_permissions(p.join("target.txt"), std::fs::Permissions::from_mode(0o640))
            .unwrap();

        let e = list(p);
        assert_eq!(
            names(&e),
            [
                "target-dir",
                "broken-link",
                "dir-link",
                "file-link",
                "line\nbreak",
                "perms",
                "socket",
                "target.txt"
            ]
        );
        // Links are not followed: a link to a folder and a broken link are both Symlink, the size is the link's own.
        for (name, target) in [
            ("dir-link", p.join("target-dir")),
            ("broken-link", p.join("missing")),
        ] {
            let l = entry(&e, name);
            assert_eq!(
                (l.kind, l.size),
                (EntryKind::Symlink, target.as_os_str().len() as u64),
                "{name}"
            );
        }
        assert_eq!(entry(&e, "file-link").size, "target.txt".len() as u64);
        assert_eq!(entry(&e, "file-link").target.as_deref(), Some("target.txt"));
        assert_eq!(
            entry(&e, "broken-link").target,
            Some(p.join("missing").display().to_string())
        );
        assert_eq!(entry(&e, "target.txt").target, None);
        use std::os::unix::fs::MetadataExt;
        let meta = std::fs::metadata(p.join("target.txt")).unwrap();
        assert_eq!(
            (entry(&e, "target.txt").uid, entry(&e, "target.txt").gid),
            (Some(meta.uid()), Some(meta.gid()))
        );
        assert_eq!(entry(&e, "socket").kind, EntryKind::Other);
        assert_eq!(entry(&e, "target.txt").perms, Some(0o640));
        // File type bits are dropped, setuid/setgid/sticky are kept.
        assert_eq!(entry(&e, "perms").perms, Some(0o4751));
        assert_eq!(
            entry(&e, "line\nbreak").path,
            p.join("line\nbreak").display().to_string()
        );
    }

    #[test]
    fn reported_folder_takes_only_plain_local_paths() {
        assert_eq!(
            reported_folder("relative/x", None),
            Err("err.fs.invalidPath".into())
        );
        assert_eq!(
            reported_folder(r"\\host\share", None),
            Err("err.fs.invalidPath".into())
        );
        assert_eq!(
            reported_folder("//host/share", None),
            Err("err.fs.invalidPath".into())
        );
        // A distro that was not detected is never turned into a \\wsl.localhost path
        assert_eq!(
            reported_folder("/home/user", Some("NoSuchDistro")),
            Err("err.fs.notFound".into())
        );
        #[cfg(unix)]
        assert_eq!(
            reported_folder("/home/user/app", None).as_deref(),
            Ok("/home/user/app")
        );
    }

    #[test]
    fn reveal_validates_path() {
        assert_eq!(reveal_args("relative/x"), Err("err.fs.absolute".into()));
        let d = tempfile::tempdir().unwrap();
        let missing = d.path().join("missing");
        assert_eq!(
            reveal_args(&missing.display().to_string()),
            Err("err.fs.notFound".into())
        );
        let f = d.path().join("f.txt");
        std::fs::write(&f, "").unwrap();
        let (program, args) = reveal_args(&f.display().to_string()).unwrap();
        #[cfg(windows)]
        assert_eq!(
            (program, args),
            ("explorer", format!("/select,\"{}\"", f.display()))
        );
        #[cfg(target_os = "macos")]
        assert_eq!(
            (program, args),
            ("open", vec!["-R".into(), f.clone().into_os_string()])
        );
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            // A file opens its folder, a folder opens itself.
            assert_eq!((program, args), ("xdg-open", vec![d.path().into()]));
            let (_, args) = reveal_args(&d.path().display().to_string()).unwrap();
            assert_eq!(args, vec![d.path().as_os_str().to_owned()]);
        }
    }

    /// Names that differ only in case (case-sensitive file system) sort stably.
    #[cfg(target_os = "linux")]
    #[test]
    fn case_only_names_have_stable_order() {
        let d = tempfile::tempdir().unwrap();
        for n in ["b", "a", "B", "A", "ab"] {
            std::fs::write(d.path().join(n), "").unwrap();
        }
        assert_eq!(names(&list(d.path())), ["A", "a", "ab", "B", "b"]);
    }

    /// Non-UTF-8 names are shown lossily (Linux only, since APFS does not allow such names).
    #[cfg(target_os = "linux")]
    #[test]
    fn non_utf8_name_is_lossy() {
        use std::os::unix::ffi::OsStrExt;
        let d = tempfile::tempdir().unwrap();
        std::fs::write(
            d.path().join(std::ffi::OsStr::from_bytes(b"bad\xff.txt")),
            "",
        )
        .unwrap();
        let e = list(d.path());
        assert_eq!(names(&e), ["bad\u{fffd}.txt"]);
        assert!(e[0].path.ends_with("/bad\u{fffd}.txt"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn pre_epoch_mtime_is_none() {
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("old");
        std::fs::write(&f, "").unwrap();
        let t = UNIX_EPOCH - Duration::from_secs(86_400);
        std::fs::File::options()
            .write(true)
            .open(&f)
            .unwrap()
            .set_modified(t)
            .unwrap();
        assert_eq!(list(d.path())[0].mtime, None);
    }

    #[cfg(unix)]
    #[test]
    fn permission_denied() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let locked = d.path().join("locked");
        std::fs::create_dir(&locked).unwrap();
        std::fs::write(locked.join("secret"), "").unwrap();
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
        // root is not stopped by permissions; rejection cannot be tested in that case.
        if std::fs::read_dir(&locked).is_err() {
            let err = fs_list(locked.display().to_string()).unwrap_err();
            assert!(err.starts_with("err.fs.readDir|"), "{err}");
            // The parent folder can be listed, the locked folder shows up with its permissions.
            assert_eq!(entry(&list(d.path()), "locked").perms, Some(0));
        }
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o700)).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn windows_drive_list() {
        for root in ["", "/"] {
            let drives = fs_list(root.into()).unwrap();
            let sys = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into());
            let c = drives
                .iter()
                .find(|d| d.name.eq_ignore_ascii_case(&sys))
                .expect("system drive");
            assert_eq!(
                (c.kind, c.path.clone(), c.mtime, c.perms),
                (EntryKind::Dir, format!("{}\\", c.name), None, None)
            );
        }
    }

    /// "New file" must get the usual mode (0666 minus umask), not the private staging mode of an edit.
    #[cfg(unix)]
    #[test]
    fn write_text_new_file_gets_the_default_mode() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let plain = d.path().join("plain.txt");
        std::fs::File::create(&plain).unwrap();
        let made = d.path().join("made.txt");
        fs_write_text(made.display().to_string(), String::new()).unwrap();
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&made), mode(&plain));
    }

    #[test]
    fn local_crud_and_safety() {
        let d = tempfile::tempdir().unwrap();
        let sub = d.path().join("sub");
        fs_mkdir(sub.display().to_string()).unwrap();
        assert!(sub.is_dir());

        let file = sub.join("not.txt");
        fs_write_text(file.display().to_string(), "hello".into()).unwrap();
        assert_eq!(fs_read_text(file.display().to_string()).unwrap(), "hello");
        assert_eq!(
            fs_read_bytes(file.display().to_string()).unwrap(),
            "aGVsbG8="
        );
        assert_eq!(
            fs_read_bytes("relative".into()).unwrap_err(),
            "err.fs.absolute"
        );

        let renamed = sub.join("new.txt");
        fs_rename(file.display().to_string(), renamed.display().to_string()).unwrap();
        assert!(!file.exists() && renamed.is_file());

        // Rename never replaces another existing item
        let other = sub.join("other.txt");
        fs_write_text(other.display().to_string(), "keep".into()).unwrap();
        assert_eq!(
            fs_rename(renamed.display().to_string(), other.display().to_string()),
            Err("err.fs.exists".into())
        );
        assert_eq!(fs_read_text(other.display().to_string()).unwrap(), "keep");
        assert_eq!(
            fs_read_text(renamed.display().to_string()).unwrap(),
            "hello"
        );
        // Renaming an entry onto itself (what a case-only rename is on a case-insensitive file system) is allowed
        fs_rename(renamed.display().to_string(), renamed.display().to_string()).unwrap();
        assert!(renamed.is_file());

        // A hard link is another entry of the same file: renaming onto it must not be a silent no-op,
        // nor may a differently-cased hard link (case-sensitive file system) count as a case-only rename.
        for name in ["hard.txt", "NEW.txt"] {
            let link = sub.join(name);
            if let Err(e) = std::fs::hard_link(&renamed, &link) {
                // Case-insensitive file system: "NEW.txt" already is `renamed`, a case-only rename is allowed.
                assert_eq!(
                    (name, e.kind()),
                    ("NEW.txt", std::io::ErrorKind::AlreadyExists)
                );
                let s = |p: &Path| p.display().to_string();
                fs_rename(s(&renamed), s(&link)).unwrap();
                assert_eq!(names(&list(&sub)), ["NEW.txt", "other.txt"]);
                fs_rename(s(&link), s(&renamed)).unwrap();
                assert_eq!(names(&list(&sub)), ["new.txt", "other.txt"]);
                continue;
            }
            assert_eq!(
                fs_rename(renamed.display().to_string(), link.display().to_string()),
                Err("err.fs.exists".into())
            );
            assert!(renamed.is_file() && link.is_file());
            std::fs::remove_file(&link).unwrap();
        }

        fs_remove(sub.display().to_string(), true).unwrap();
        assert!(!sub.exists());

        // Relative paths and deleting the root directory are rejected
        assert_eq!(fs_mkdir("relative".into()), Err("err.fs.absolute".into()));
        #[cfg(unix)]
        assert_eq!(
            fs_remove("/".into(), true),
            Err("err.fs.invalidPath".into())
        );
    }

    #[test]
    fn trash_validates_before_running_anything() {
        let d = tempfile::tempdir().unwrap();
        let keep = d.path().join("keep");
        std::fs::write(&keep, "x").unwrap();
        let keep_s = keep.display().to_string();
        assert_eq!(fs_trash(vec![]), Ok(()));
        // If the list has a single invalid path, no item is touched.
        for bad in [
            "relative".to_string(),
            d.path().join("x").join("..").display().to_string(),
        ] {
            assert!(fs_trash(vec![keep_s.clone(), bad]).is_err());
        }
        #[cfg(unix)]
        assert_eq!(fs_trash(vec!["/".into()]), Err("err.fs.invalidPath".into()));
        let missing = fs_trash(vec![keep_s, d.path().join("missing").display().to_string()]);
        assert!(missing.unwrap_err().starts_with("err.fs.read|"));
        assert!(keep.is_file());
    }

    #[test]
    fn a_move_to_another_disk_copies_everything_or_leaves_the_original() {
        let d = tempfile::tempdir().unwrap();
        let (src, dst) = (d.path().join("src"), d.path().join("dst"));
        std::fs::create_dir_all(src.join("sub")).unwrap();
        std::fs::write(src.join("sub/a"), "a").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("../elsewhere", src.join("link")).unwrap();
        move_across(&src, &dst).unwrap();
        assert!(!src.exists());
        assert_eq!(std::fs::read_to_string(dst.join("sub/a")).unwrap(), "a");
        #[cfg(unix)]
        {
            let link = std::fs::read_link(dst.join("link")).unwrap();
            assert_eq!(link, Path::new("../elsewhere"));
            // Something that cannot be copied: nothing is moved
            let _socket = std::os::unix::net::UnixListener::bind(dst.join("sock")).unwrap();
            let e = move_across(&dst, &src).unwrap_err();
            assert!(e.starts_with("err.fs.moveSpecial|"), "{e}");
            assert!(!src.exists() && dst.join("sub/a").exists());
        }
    }

    #[test]
    fn a_move_to_another_disk_keeps_what_changed_after_the_copy() {
        let d = tempfile::tempdir().unwrap();
        let (src, dst) = (d.path().join("src"), d.path().join("dst"));
        for dir in ["logs", "done"] {
            std::fs::create_dir_all(src.join(dir)).unwrap();
            std::fs::write(src.join(dir).join("a"), "a").unwrap();
        }
        let meta = std::fs::symlink_metadata(&src).unwrap();
        let mut done = Vec::new();
        copy_tree(&src, &dst, &meta, Links::Exact, &mut Vec::new(), &mut done).unwrap();
        std::fs::write(src.join("logs/a"), "a and more").unwrap();
        std::fs::write(src.join("new"), "new").unwrap();
        let kept = remove_copied(&done);
        assert_eq!(kept.len(), 1, "{kept:?}");
        assert!(kept[0].0.ends_with('a') && !src.join("done").exists());
        assert_eq!(
            std::fs::read_to_string(src.join("logs/a")).unwrap(),
            "a and more"
        );
        assert!(src.join("new").exists());
    }

    #[test]
    fn copy_tree_never_overwrites() {
        let d = tempfile::tempdir().unwrap();
        let src = d.path().join("source");
        std::fs::create_dir_all(src.join("sub")).unwrap();
        std::fs::write(src.join("a.txt"), "a").unwrap();
        std::fs::write(src.join("sub").join("b.txt"), "b").unwrap();
        let s = |p: &Path| p.display().to_string();

        let dst = d.path().join("copy");
        fs_copy(s(&src), s(&dst)).unwrap();
        assert_eq!(std::fs::read_to_string(dst.join("a.txt")).unwrap(), "a");
        assert_eq!(
            std::fs::read_to_string(dst.join("sub").join("b.txt")).unwrap(),
            "b"
        );
        assert!(src.join("a.txt").is_file());

        // An existing target is kept; a folder cannot be copied into itself.
        std::fs::write(d.path().join("existing.txt"), "old").unwrap();
        assert!(fs_copy(s(&src.join("a.txt")), s(&d.path().join("existing.txt"))).is_err());
        assert_eq!(
            std::fs::read_to_string(d.path().join("existing.txt")).unwrap(),
            "old"
        );
        assert_eq!(
            fs_copy(s(&src), s(&src.join("sub").join("inner"))),
            Err("err.fs.invalidPath".into())
        );
        assert!(!src.join("sub").join("inner").exists());

        // Also through a symlink to the source (it would otherwise recurse until the path is too long).
        #[cfg(unix)]
        {
            let link = d.path().join("link");
            std::os::unix::fs::symlink(&src, &link).unwrap();
            assert_eq!(
                fs_copy(s(&src), s(&link.join("sub").join("inner"))),
                Err("err.fs.invalidPath".into())
            );
            assert_eq!(
                fs_copy(s(&link), s(&src.join("inner"))),
                Err("err.fs.invalidPath".into())
            );
            assert!(!src.join("sub").join("inner").exists() && !src.join("inner").exists());
        }
    }

    #[test]
    fn parent_dir_segments_are_rejected() {
        let d = tempfile::tempdir().unwrap();
        let keep = d.path().join("keep");
        std::fs::create_dir(&keep).unwrap();
        let sneaky = keep.join("..").display().to_string();
        assert_eq!(
            fs_remove(sneaky.clone(), true),
            Err("err.fs.invalidPath".into())
        );
        assert_eq!(
            fs_write_text(sneaky.clone(), "x".into()),
            Err("err.fs.invalidPath".into())
        );
        assert_eq!(
            fs_rename(keep.display().to_string(), sneaky),
            Err("err.fs.invalidPath".into())
        );
        assert!(keep.is_dir());
    }

    #[cfg(unix)]
    #[test]
    fn write_text_is_atomic_keeps_perms_and_follows_symlink() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let d = tempfile::tempdir().unwrap();
        let real = d.path().join("real.txt");
        std::fs::write(&real, "old").unwrap();
        std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o600)).unwrap();
        let link = d.path().join("link.txt");
        symlink(&real, &link).unwrap();
        fs_write_text(link.display().to_string(), "new".into()).unwrap();
        assert!(
            std::fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert_eq!(std::fs::read_to_string(&real).unwrap(), "new");
        assert_eq!(
            std::fs::metadata(&real).unwrap().permissions().mode() & 0o777,
            0o600
        );
        // No temp file is left; writing to a folder is rejected.
        assert_eq!(std::fs::read_dir(d.path()).unwrap().count(), 2);
        assert_eq!(
            fs_write_text(d.path().display().to_string(), "x".into()),
            Err("err.fs.invalidPath".into())
        );
    }
}

#[cfg(unix)]
#[test]
fn preserves_only_safe_links() {
    let d = tempfile::tempdir().unwrap();
    let src = d.path().join("source");
    let dst = d.path().join("dest");
    std::fs::create_dir(&src).unwrap();
    std::fs::write(src.join("a"), "ok").unwrap();
    std::os::unix::fs::symlink("a", src.join("b")).unwrap();
    copy_item(src.display().to_string(), dst.display().to_string(), true).unwrap();
    assert_eq!(std::fs::read_link(dst.join("b")).unwrap(), Path::new("a"));
    for invalid in ["../escape", "/root", "a/../b", "C:/path", "b", "a\\b"] {
        assert!(create_link(invalid, &dst.join("blocked")).is_err());
    }
    assert!(create_link("a", &dst.join("a")).is_err());
}

#[cfg(unix)]
#[test]
fn copy_preserves_safe_links_and_skips_unsafe_or_traversal_ones() {
    use std::fs::read_link;
    use std::os::unix::fs::symlink;
    let d = tempfile::tempdir().unwrap();
    let src = d.path().join("source");
    std::fs::create_dir_all(src.join("sub")).unwrap();
    std::fs::write(src.join("a.txt"), "A").unwrap();
    std::fs::write(src.join("sub/b.txt"), "B").unwrap();
    let safe = [
        ("safe-file", "a.txt"),
        ("safe-sub", "sub"),
        ("safe-dot", "./a.txt"),
        ("safe-nested", "sub/b.txt"),
    ];
    for (name, target) in safe {
        symlink(target, src.join(name)).unwrap();
    }
    let unsafe_links = [
        ("abs", "/etc/hostname"),
        ("up", "../outside"),
        ("dotdot", "sub/../a.txt"),
        ("back", "..\\outside"),
        ("drive", "C:/Windows"),
        ("bad", "bad\u{fffd}name"),
    ];
    for (name, target) in unsafe_links {
        symlink(target, src.join(name)).unwrap();
    }
    let s = |p: &Path| p.display().to_string();

    // preserve_links=true: safe links are kept, unsafe ones skipped and reported once.
    let dst = d.path().join("kept");
    let e = copy_item(s(&src), s(&dst), true).unwrap_err();
    assert!(
        e.starts_with("err.sftp.skipped|") && e.contains(r#""count":"6""#),
        "{e}"
    );
    for (name, target) in safe {
        assert_eq!(
            read_link(dst.join(name)).unwrap(),
            Path::new(target),
            "{name}"
        );
    }
    for (name, _) in unsafe_links {
        assert!(std::fs::symlink_metadata(dst.join(name)).is_err(), "{name}");
    }
    assert_eq!(std::fs::read_to_string(dst.join("sub/b.txt")).unwrap(), "B");

    // Default preserve_links=false: every link is skipped; files and folders are copied.
    let dst_plain = d.path().join("plain");
    let e = copy_item(s(&src), s(&dst_plain), false).unwrap_err();
    assert!(e.contains(r#""count":"10""#), "{e}");
    for (name, _) in safe.iter().chain(unsafe_links.iter()) {
        assert!(
            std::fs::symlink_metadata(dst_plain.join(name)).is_err(),
            "{name}"
        );
    }
    assert_eq!(
        std::fs::read_to_string(dst_plain.join("a.txt")).unwrap(),
        "A"
    );

    // An existing destination symlink is never written through, in either mode.
    let victim = d.path().join("victim.txt");
    std::fs::write(&victim, "keep").unwrap();
    for preserve in [false, true] {
        let target_link = d.path().join(format!("existing-{preserve}"));
        symlink(&victim, &target_link).unwrap();
        assert!(copy_item(s(&src.join("a.txt")), s(&target_link), preserve).is_err());
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), "keep");
        assert!(target_link.symlink_metadata().unwrap().is_symlink());
    }

    // An intermediate symlink in the destination tree is refused for a preserved link.
    let blocked = d.path().join("blocked");
    let outside = d.path().join("outside");
    std::fs::create_dir_all(&blocked).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    symlink(&outside, blocked.join("escape")).unwrap();
    assert!(create_link("escape/pwn", &blocked.join("link")).is_err());
    assert!(std::fs::symlink_metadata(blocked.join("link")).is_err());
    assert!(std::fs::symlink_metadata(outside.join("pwn")).is_err());

    // A selected root symlink is preserved only when its target is safe.
    let root_ok = src.join("safe-file");
    let dst_ok = d.path().join("root-link");
    copy_item(s(&root_ok), s(&dst_ok), true).unwrap();
    assert_eq!(read_link(&dst_ok).unwrap(), Path::new("a.txt"));
    let root_bad = d.path().join("root-escape");
    symlink("/etc/hostname", &root_bad).unwrap();
    let dst_bad = d.path().join("root-bad-copy");
    let e = copy_item(s(&root_bad), s(&dst_bad), true).unwrap_err();
    assert!(
        e.starts_with("err.sftp.skipped|") && e.contains(r#""count":"1""#),
        "{e}"
    );
    assert!(std::fs::symlink_metadata(&dst_bad).is_err());
}

#[cfg(all(test, unix))]
#[test]
fn copy_reports_links_and_special_files_and_keeps_folder_modes() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let d = tempfile::tempdir().unwrap();
    let src = d.path().join("source");
    let s = |p: &Path| p.display().to_string();
    let private = src.join("private");
    std::fs::create_dir_all(&private).unwrap();
    std::fs::write(private.join("z.txt"), "z").unwrap();
    std::fs::set_permissions(&private, std::fs::Permissions::from_mode(0o700)).unwrap();
    symlink("private/z.txt", src.join("inner")).unwrap();
    symlink("/etc/hostname", src.join("outer")).unwrap();
    let _socket = std::os::unix::net::UnixListener::bind(src.join("sock")).unwrap();
    for (preserve, skipped) in [
        (false, &["inner", "outer", "sock"][..]),
        (true, &["outer", "sock"]),
    ] {
        let dst = d.path().join(format!("copy-{preserve}"));
        let e = copy_item(s(&src), s(&dst), preserve).unwrap_err();
        assert!(e.starts_with("err.sftp.skipped|"), "{e}");
        assert!(
            e.contains(&format!(r#""count":"{}""#, skipped.len())),
            "{e}"
        );
        for name in skipped {
            assert!(e.contains(name), "{e}");
        }
        assert_eq!(
            std::fs::read_to_string(dst.join("private/z.txt")).unwrap(),
            "z"
        );
        let mode = std::fs::metadata(dst.join("private"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o700);
        assert_eq!(std::fs::read_link(dst.join("inner")).is_ok(), preserve);
    }
}

#[cfg(all(test, unix))]
#[test]
fn a_copy_skips_and_names_what_it_may_not_read() {
    use std::os::unix::fs::PermissionsExt;
    let d = tempfile::tempdir().unwrap();
    let (src, dst) = (d.path().join("src"), d.path().join("dst"));
    std::fs::create_dir_all(src.join("sub")).unwrap();
    std::fs::create_dir_all(src.join("locked")).unwrap();
    for name in ["a", "secret", "z", "sub/a", "sub/secret", "sub/z"] {
        std::fs::write(src.join(name), name).unwrap();
    }
    let deny = |name: &str| {
        std::fs::set_permissions(src.join(name), std::fs::Permissions::from_mode(0o000)).unwrap();
    };
    deny("secret");
    deny("sub/secret");
    deny("locked");
    // root reads everything
    if std::fs::read(src.join("secret")).is_ok() {
        return;
    }
    let s = |p: &Path| p.display().to_string();
    let e = copy_item(s(&src), s(&dst), false).unwrap_err();
    assert!(e.starts_with("err.sftp.skipped|"), "{e}");
    assert!(e.contains(r#""count":"3""#), "{e}");
    for rel in ["secret", "sub/secret", "locked"] {
        assert!(e.contains(&format!(r#"\"rel\":\"{rel}\""#)), "{e}");
    }
    for name in ["a", "z", "sub/a", "sub/z"] {
        assert_eq!(std::fs::read_to_string(dst.join(name)).unwrap(), name);
    }
    assert!(!dst.join("secret").exists() && !dst.join("locked").exists());
    // The item itself cannot be read: an error, not a copy with something missing
    assert!(copy_item(s(&src.join("secret")), s(&d.path().join("one")), false).is_err());
    // A move to another disk fails as a whole and deletes nothing
    let moved = d.path().join("moved");
    let (mut skipped, mut done) = (Vec::new(), Vec::new());
    let meta = std::fs::symlink_metadata(&src).unwrap();
    copy_tree(&src, &moved, &meta, Links::Exact, &mut skipped, &mut done).unwrap_err();
    assert!(move_across(&src, &moved.with_extension("2")).is_err());
    assert!(src.join("a").exists() && src.join("sub/z").exists());
    std::fs::set_permissions(src.join("locked"), std::fs::Permissions::from_mode(0o700)).unwrap();
}

/// `/proc/self/mem` opens but its first read fails: the copy breaks off after the target was created.
#[cfg(all(test, target_os = "linux"))]
#[test]
fn a_failed_copy_leaves_no_target() {
    let d = tempfile::tempdir().unwrap();
    let dst = d.path().join("copy");
    assert!(copy_item("/proc/self/mem".into(), dst.display().to_string(), false).is_err());
    assert!(dst.symlink_metadata().is_err());
}

#[cfg(all(test, unix))]
#[test]
fn an_existing_link_with_the_same_target_is_kept() {
    let d = tempfile::tempdir().unwrap();
    let link = d.path().join("link");
    for _ in 0..2 {
        create_link("a", &link).unwrap();
    }
    assert!(create_link("b", &link).is_err());
    assert_eq!(std::fs::read_link(&link).unwrap(), Path::new("a"));
}

#[cfg(all(test, unix))]
#[test]
fn a_file_with_the_longest_name_can_be_saved() {
    let d = tempfile::tempdir().unwrap();
    let file = d.path().join("n".repeat(255));
    fs_write_text(file.display().to_string(), "text".into()).unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "text");
    assert_eq!(std::fs::read_dir(d.path()).unwrap().count(), 1);
}

#[cfg(test)]
#[test]
fn only_old_pasted_images_are_removed() {
    let d = tempfile::tempdir().unwrap();
    let day = std::time::Duration::from_secs(24 * 60 * 60);
    for (name, age) in [
        ("xaxa-paste-old.png", day * 2),
        ("xaxa-paste-new.png", day / 2),
        ("other.png", day * 2),
    ] {
        let f = std::fs::File::create(d.path().join(name)).unwrap();
        f.set_modified(std::time::SystemTime::now() - age).unwrap();
    }
    clean_pasted_images(d.path());
    let left = |n: &str| d.path().join(n).exists();
    assert!(!left("xaxa-paste-old.png") && left("xaxa-paste-new.png") && left("other.png"));
}

#[cfg(test)]
#[test]
fn resolve_local_target_blocks_unc_and_expands_relative_and_home() {
    let home = tempfile::tempdir().unwrap();
    let cwd = home.path().join("proj");
    std::fs::create_dir_all(&cwd).unwrap();
    let file = cwd.join("notes.md");
    std::fs::write(&file, "hi").unwrap();
    let script = cwd.join("run.sh");
    std::fs::write(&script, "#!/bin/sh\necho hi\n").unwrap();

    // UNC & device paths are always rejected
    assert!(resolve_local_target(r"\\evil\share\a.txt", None, None, Some(home.path())).is_err());
    assert!(resolve_local_target("//evil/share/a.txt", None, None, Some(home.path())).is_err());

    // Home & relative resolution work
    let resolved_rel = resolve_local_target(
        "./notes.md",
        Some(&cwd.display().to_string()),
        None,
        Some(home.path()),
    )
    .unwrap();
    assert_eq!(resolved_rel, file);
    let resolved_home = resolve_local_target("~/proj", None, None, Some(home.path())).unwrap();
    assert_eq!(resolved_home, cwd);

    // Executable detection marks scripts as executable so Ctrl+Click reveals instead of running
    let stats = fs_stat_paths(
        vec!["./notes.md".into(), "./run.sh".into(), "./missing".into()],
        Some(cwd.display().to_string()),
        None,
        Some(home.path().to_path_buf()),
    );
    assert!(stats[0].exists && !stats[0].is_dir && !stats[0].is_executable);
    assert!(stats[1].exists && stats[1].is_executable);
    assert!(!stats[2].exists);

    // Types the external editor refuses to open by default are revealed too; web documents still open
    #[cfg(target_os = "linux")]
    let risky = ["a.deb", "a.flatpakref", "a.pl"];
    #[cfg(target_os = "macos")]
    let risky = ["a.terminal", "a.inetloc", "a.mpkg"];
    #[cfg(windows)]
    let risky = ["a.application", "a.iso", "a.msp"];
    for (name, expected) in risky
        .map(|n| (n, true))
        .into_iter()
        .chain(["r.html", "r.htm", "r.svg"].map(|n| (n, false)))
        .chain([("r.js", cfg!(windows))])
    {
        std::fs::write(cwd.join(name), "x").unwrap();
        let stat = fs_stat_paths(
            vec![format!("./{name}")],
            Some(cwd.display().to_string()),
            None,
            Some(home.path().to_path_buf()),
        );
        assert_eq!(stat[0].is_executable, expected, "{name}");
    }

    // Symlink with benign extension pointing to an executable script is still detected as executable
    #[cfg(unix)]
    {
        let link = cwd.join("readme.txt");
        std::os::unix::fs::symlink(&script, &link).unwrap();
        let link_stats = fs_stat_paths(
            vec!["./readme.txt".into()],
            Some(cwd.display().to_string()),
            None,
            Some(home.path().to_path_buf()),
        );
        assert!(link_stats[0].exists && link_stats[0].is_executable);
    }
}

#[cfg(test)]
#[test]
fn unc_device_checks_wsl_expansion_batch_cap_and_symlink_safety() {
    // 1. is_unc_or_device_path: local extended-length allowed, UNC/device blocked, WSL UNC only for matching distro
    assert!(!is_unc_or_device_path(
        Path::new(r"\\?\C:\Users\dev\a.txt"),
        None
    ));
    assert!(is_unc_or_device_path(
        Path::new(r"\\?\UNC\evil\share\a.txt"),
        None
    ));
    assert!(is_unc_or_device_path(
        Path::new(r"\\.\PhysicalDrive0"),
        None
    ));
    assert!(is_unc_or_device_path(
        Path::new(r"\\wsl.localhost\Ubuntu\home\u"),
        None
    ));
    assert!(is_unc_or_device_path(
        Path::new(r"\\wsl.localhost\Ubuntu\home\u"),
        Some("Debian")
    ));
    assert!(!is_unc_or_device_path(
        Path::new(r"\\wsl.localhost\Ubuntu\home\u"),
        Some("Ubuntu")
    ));
    assert!(!is_unc_or_device_path(
        Path::new(r"\\?\UNC\wsl.localhost\Ubuntu\home\u"),
        Some("Ubuntu")
    ));

    // 2. resolve_local_target: control chars, >4096 bytes, `..` normalization, missing cwd/home, WSL `~/` & drive
    let home = tempfile::tempdir().unwrap();
    let cwd = home.path().join("a").join("b");
    std::fs::create_dir_all(&cwd).unwrap();
    assert!(
        resolve_local_target(
            "bad\x07path",
            Some(&cwd.display().to_string()),
            None,
            Some(home.path())
        )
        .is_err()
    );
    assert!(
        resolve_local_target(
            &"a".repeat(4097),
            Some(&cwd.display().to_string()),
            None,
            Some(home.path())
        )
        .is_err()
    );
    assert_eq!(
        resolve_local_target(
            "../b/./file.txt",
            Some(&cwd.display().to_string()),
            None,
            Some(home.path())
        )
        .unwrap(),
        cwd.join("file.txt")
    );
    assert_eq!(
        resolve_local_target("~", None, None, None).unwrap_err(),
        "err.fs.home"
    );
    assert_eq!(
        resolve_local_target("rel.txt", None, None, Some(home.path())).unwrap_err(),
        "err.fs.absolute"
    );
    assert_eq!(
        wsl_home_from_cwd("/home/alice/proj"),
        Some("/home/alice".into())
    );
    assert_eq!(wsl_home_from_cwd("/root/work"), Some("/root".into()));
    assert_eq!(wsl_home_from_cwd("/var/log"), None);
    assert!(is_windows_drive_path(r"C:\Users\dev"));
    assert!(is_windows_drive_path("D:/work"));
    assert!(!is_windows_drive_path("/home/dev"));
    // WSL `~/` expands against POSIX home derived from cwd (mapped via reported_folder)
    assert_eq!(
        resolve_local_target("~/notes.md", Some("/var/tmp"), Some("Ubuntu"), None).unwrap_err(),
        "err.fs.absolute"
    );
    #[cfg(windows)]
    {
        // Only a distro found on this machine is mapped; CI runners have none
        let expected = match crate::local::wsl_exe("Ubuntu") {
            Some(_) => Ok(PathBuf::from(r"\\wsl.localhost\Ubuntu\home\alice\notes.md")),
            None => Err("err.fs.notFound".to_string()),
        };
        assert_eq!(
            resolve_local_target("~/notes.md", Some("/home/alice/repo"), Some("Ubuntu"), None),
            expected
        );
        let win_in_wsl =
            resolve_local_target(r"C:\Temp\a.txt", Some("/home/alice"), Some("Ubuntu"), None)
                .unwrap();
        assert_eq!(win_in_wsl, PathBuf::from(r"C:\Temp\a.txt"));
    }

    // 3. fs_stat_paths enforces MAX_STAT_BATCH (32), marks dirs and executable files
    let dir_target = cwd.join("sub");
    std::fs::create_dir(&dir_target).unwrap();
    let plain = cwd.join("plain.txt");
    std::fs::write(&plain, "ok").unwrap();
    let batch: Vec<String> = (0..40)
        .map(|i| {
            if i == 0 {
                "./sub".into()
            } else if i == 1 {
                "./plain.txt".into()
            } else {
                format!("./missing-{i}")
            }
        })
        .collect();
    let stats = fs_stat_paths(
        batch,
        Some(cwd.display().to_string()),
        None,
        Some(home.path().to_path_buf()),
    );
    assert_eq!(stats.len(), MAX_STAT_BATCH);
    assert!(stats[0].exists && stats[0].is_dir && !stats[0].is_executable);
    assert!(stats[1].exists && !stats[1].is_dir && !stats[1].is_executable);
    assert!(!stats[2].exists);

    // 4. check_symlink_chain_safe: intermediate dir symlink, relative chain, symlink loop, executable bit
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let exec_bin = cwd.join("mytool");
        std::fs::write(&exec_bin, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&exec_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let meta = std::fs::metadata(&exec_bin).unwrap();
        assert!(is_executable_file(&exec_bin, &meta));

        // Relative symlink chain through an intermediate directory symlink resolves safely
        let real_dir = cwd.join("real_dir");
        std::fs::create_dir(&real_dir).unwrap();
        let leaf = real_dir.join("leaf.txt");
        std::fs::write(&leaf, "ok").unwrap();
        let dir_link = cwd.join("dir_link");
        std::os::unix::fs::symlink(&real_dir, &dir_link).unwrap();
        let resolved = check_symlink_chain_safe(&dir_link.join("leaf.txt"), None).unwrap();
        assert!(resolved.is_some());

        // Symlink loop (>16 hops) is rejected cleanly
        let loop_a = cwd.join("loop_a");
        let loop_b = cwd.join("loop_b");
        std::os::unix::fs::symlink(&loop_b, &loop_a).unwrap();
        std::os::unix::fs::symlink(&loop_a, &loop_b).unwrap();
        assert_eq!(
            check_symlink_chain_safe(&loop_a, None).unwrap_err(),
            "err.fs.invalidPath"
        );
    }
}
