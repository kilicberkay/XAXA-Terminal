//! Yerel dosya sistemi listesi (dosya yöneticisinin yerel paneli).
use std::path::Path;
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
        })
        .collect()
}

pub fn fs_list(path: String) -> CmdResult<Vec<FileEntry>> {
    #[cfg(windows)]
    if path.is_empty() || path == "/" {
        return Ok(list_drives());
    }
    let dir = Path::new(&path);
    if !dir.is_absolute() {
        return Err("err.fs.absolute".into());
    }
    let read = std::fs::read_dir(dir).map_err(|e| crate::err!("err.fs.readDir", error = e))?;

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
    // Yalnızca büyük/küçük harfle ayrışan adlar da read_dir sırasından bağımsız, kararlı sıralansın.
    entries.sort_by_cached_key(|e| {
        (
            e.kind != EntryKind::Dir,
            e.name.to_lowercase(),
            e.name.clone(),
        )
    });
    Ok(entries)
}

fn require_abs(path: &str) -> CmdResult<&Path> {
    let p = Path::new(path);
    if !p.is_absolute() {
        return Err("err.fs.absolute".into());
    }
    Ok(p)
}

/// Kök ya da `..` içeren yol: `/tmp/..` gibi yollar `parent()` denetimini geçip köke çözülebilir.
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
    std::fs::rename(src, dst).map_err(|e| crate::err!("err.fs.write", error = e))
}

pub fn fs_remove(path: String, recursive: bool) -> CmdResult<()> {
    let p = require_abs(&path)?;
    if is_root(p) {
        return Err("err.fs.invalidPath".into());
    }
    let meta = std::fs::symlink_metadata(p).map_err(|e| crate::err!("err.fs.read", error = e))?;
    // Windows'ta klasör bağlantıları ve NTFS bağlantı noktaları remove_file ile değil remove_dir ile silinir.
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

pub fn fs_read_text(path: String) -> CmdResult<String> {
    let p = require_abs(&path)?;
    let bytes =
        crate::types::read_bytes_capped(p, crate::sftp::TEXT_LIMIT).map_err(|e| match e {
            crate::types::ReadCappedErr::NotFile => "err.fs.invalidPath".to_string(),
            crate::types::ReadCappedErr::TooBig => "err.sftp.tooBig".to_string(),
            crate::types::ReadCappedErr::Io(io) => crate::err!("err.fs.read", error = io),
        })?;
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
    // Var olan dosya bağlantı üzerinden açıldıysa hedefi yazılır; FIFO/aygıt gibi özel dosyalar reddedilir.
    let (target, perms) = match std::fs::metadata(p) {
        Ok(m) if m.is_file() => {
            // rename klasör iznine bakar; salt okunur dosya eskisi gibi reddedilsin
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

/// Aynı klasörde geçici dosyaya yazıp rename: çökme ya da dolu diskte özgün dosya yarım kalmaz.
fn write_atomic(
    path: &Path,
    bytes: &[u8],
    perms: Option<std::fs::Permissions>,
) -> std::io::Result<()> {
    use std::io::Write;
    let invalid = || std::io::Error::from(std::io::ErrorKind::InvalidInput);
    let dir = path.parent().ok_or_else(invalid)?;
    let name = path.file_name().ok_or_else(invalid)?.to_string_lossy();
    let tmp = dir.join(format!(".{name}.{}.tmp", uuid::Uuid::new_v4()));
    let result = std::fs::File::create_new(&tmp)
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

/// Tauri komutları: dosya sistemi çağrıları ayrı iş parçacığında çalışır. Yavaş ya da yanıt vermeyen
/// (ağ/USB) disk tokio işçisini bloklayıp SSH/SFTP oturumlarını durdurmasın (RUST-05).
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
    pub async fn fs_list(path: String) -> CmdResult<Vec<FileEntry>> {
        blocking(move || super::fs_list(path)).await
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
    pub async fn fs_read_text(path: String) -> CmdResult<String> {
        blocking(move || super::fs_read_text(path)).await
    }

    #[tauri::command]
    pub async fn fs_write_text(path: String, content: String) -> CmdResult<()> {
        blocking(move || super::fs_write_text(path, content)).await
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    // Tek iş parçacıklı çalışma zamanında da komutlar ayrı havuzda çalışıp sonucu döndürür.
    #[tokio::test(flavor = "current_thread")]
    async fn commands_run_on_blocking_pool() {
        let d = tempfile::tempdir().unwrap();
        let sub = d.path().join("alt");
        cmd::fs_mkdir(sub.display().to_string()).await.unwrap();
        let list = cmd::fs_list(d.path().display().to_string()).await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "alt");
        assert_eq!(
            cmd::fs_read_text("goreli".into()).await,
            Err("err.fs.absolute".into())
        );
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
            .unwrap_or_else(|| panic!("{name} yok"))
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
        std::fs::create_dir(p.join("Alfa")).unwrap();
        std::fs::create_dir(p.join(".gizli-klasör")).unwrap();
        std::fs::write(p.join("c.txt"), "12345").unwrap();
        std::fs::write(p.join(".hidden"), "").unwrap();
        std::fs::write(p.join("Zeta"), vec![0u8; 70_000]).unwrap();
        std::fs::write(p.join("ünï cödé ğ.md"), "x").unwrap();
        std::fs::write(p.join("boşluklu ad .txt"), "x").unwrap();
        std::fs::write(p.join("ılık"), "x").unwrap();

        let mtime = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        std::fs::File::options()
            .write(true)
            .open(p.join("c.txt"))
            .unwrap()
            .set_modified(mtime)
            .unwrap();

        let e = list(p);
        // Önce klasörler, sonra diğerleri; harf büyüklüğünden bağımsız (kod noktası) ad sırası, gizli girdiler dahil.
        assert_eq!(
            names(&e),
            [
                ".gizli-klasör",
                "Alfa",
                "beta",
                ".hidden",
                "boşluklu ad .txt",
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
        assert_eq!(entry(&e, "Alfa").kind, EntryKind::Dir);
        assert!(entry(&e, "Alfa").mtime.is_some_and(|t| t > 1_700_000_000));
        #[cfg(unix)]
        assert!(e.iter().all(|x| x.perms.is_some()));
        #[cfg(not(unix))]
        assert!(e.iter().all(|x| x.perms.is_none()));
        assert!(list(&p.join("beta")).is_empty());
    }

    #[test]
    fn rejects_bad_paths() {
        let d = tempfile::tempdir().unwrap();
        for rel in ["", ".", "göreli/yol", "~"] {
            #[cfg(windows)]
            if rel.is_empty() {
                continue; // Windows'ta boş yol sürücü listesidir.
            }
            assert_eq!(
                fs_list(rel.into()).unwrap_err(),
                "err.fs.absolute",
                "{rel:?}"
            );
        }
        let missing = fs_list(d.path().join("yok").display().to_string()).unwrap_err();
        assert!(missing.starts_with("err.fs.readDir|"), "{missing}");
        std::fs::write(d.path().join("dosya"), "").unwrap();
        assert!(fs_list(d.path().join("dosya").display().to_string()).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn write_text_keeps_read_only_file() {
        use std::os::unix::fs::PermissionsExt;

        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("salt-okunur.txt");
        std::fs::write(&f, "eski").unwrap();
        std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o444)).unwrap();
        // root her dosyaya yazabilir; bu durumda denetlenecek bir şey yok
        if std::fs::OpenOptions::new().write(true).open(&f).is_ok() {
            return;
        }
        let e = fs_write_text(f.display().to_string(), "yeni".into()).unwrap_err();
        assert!(e.starts_with("err.fs.write|"), "{e}");
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "eski");
    }

    #[cfg(unix)]
    #[test]
    fn unix_special_entries() {
        use std::os::unix::fs::{PermissionsExt, symlink};

        let d = tempfile::tempdir().unwrap();
        let p = d.path();
        std::fs::create_dir(p.join("hedef-klasör")).unwrap();
        std::fs::write(p.join("hedef.txt"), "içerik").unwrap();
        symlink(p.join("hedef-klasör"), p.join("klasöre-bağ")).unwrap();
        symlink("hedef.txt", p.join("dosyaya-bağ")).unwrap();
        symlink(p.join("yok"), p.join("kırık-bağ")).unwrap();
        let _sock = std::os::unix::net::UnixListener::bind(p.join("soket")).unwrap();
        std::fs::write(p.join("satır\nsonu"), "").unwrap();
        std::fs::write(p.join("izin"), "").unwrap();
        std::fs::set_permissions(p.join("izin"), std::fs::Permissions::from_mode(0o4751)).unwrap();
        std::fs::set_permissions(p.join("hedef.txt"), std::fs::Permissions::from_mode(0o640))
            .unwrap();

        let e = list(p);
        assert_eq!(
            names(&e),
            [
                "hedef-klasör",
                "dosyaya-bağ",
                "hedef.txt",
                "izin",
                "klasöre-bağ",
                "kırık-bağ",
                "satır\nsonu",
                "soket"
            ]
        );
        // Bağlantılar izlenmez: klasöre bağlantı da kırık bağlantı da Symlink, boyut bağlantının kendisi.
        for (name, target) in [
            ("klasöre-bağ", p.join("hedef-klasör")),
            ("kırık-bağ", p.join("yok")),
        ] {
            let l = entry(&e, name);
            assert_eq!(
                (l.kind, l.size),
                (EntryKind::Symlink, target.as_os_str().len() as u64),
                "{name}"
            );
        }
        assert_eq!(entry(&e, "dosyaya-bağ").size, "hedef.txt".len() as u64);
        assert_eq!(entry(&e, "soket").kind, EntryKind::Other);
        assert_eq!(entry(&e, "hedef.txt").perms, Some(0o640));
        // Dosya türü bitleri atılır, setuid/setgid/sticky korunur.
        assert_eq!(entry(&e, "izin").perms, Some(0o4751));
        assert_eq!(
            entry(&e, "satır\nsonu").path,
            p.join("satır\nsonu").display().to_string()
        );
    }

    /// Yalnızca harf büyüklüğüyle ayrışan adlar (büyük/küçük harf duyarlı dosya sistemi) kararlı sıralanır.
    #[cfg(target_os = "linux")]
    #[test]
    fn case_only_names_have_stable_order() {
        let d = tempfile::tempdir().unwrap();
        for n in ["b", "a", "B", "A", "ab"] {
            std::fs::write(d.path().join(n), "").unwrap();
        }
        assert_eq!(names(&list(d.path())), ["A", "a", "ab", "B", "b"]);
    }

    /// UTF-8 olmayan adlar kayıplı gösterilir (APFS bu adlara izin vermediği için yalnızca Linux).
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
        let f = d.path().join("eski");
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
        let locked = d.path().join("kilitli");
        std::fs::create_dir(&locked).unwrap();
        std::fs::write(locked.join("gizli"), "").unwrap();
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
        // root izinlere takılmaz; bu durumda reddetme sınanamaz.
        if std::fs::read_dir(&locked).is_err() {
            let err = fs_list(locked.display().to_string()).unwrap_err();
            assert!(err.starts_with("err.fs.readDir|"), "{err}");
            // Üst klasör listelenebilir, kilitli klasör izinleriyle görünür.
            assert_eq!(entry(&list(d.path()), "kilitli").perms, Some(0));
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
                .expect("sistem sürücüsü");
            assert_eq!(
                (c.kind, c.path.clone(), c.mtime, c.perms),
                (EntryKind::Dir, format!("{}\\", c.name), None, None)
            );
        }
    }

    #[test]
    fn local_crud_and_safety() {
        let d = tempfile::tempdir().unwrap();
        let sub = d.path().join("alt");
        fs_mkdir(sub.display().to_string()).unwrap();
        assert!(sub.is_dir());

        let file = sub.join("not.txt");
        fs_write_text(file.display().to_string(), "merhaba".into()).unwrap();
        assert_eq!(fs_read_text(file.display().to_string()).unwrap(), "merhaba");

        let renamed = sub.join("yeni.txt");
        fs_rename(file.display().to_string(), renamed.display().to_string()).unwrap();
        assert!(!file.exists() && renamed.is_file());

        fs_remove(sub.display().to_string(), true).unwrap();
        assert!(!sub.exists());

        // Göreli yollar ve kök dizin silme reddedilir
        assert_eq!(fs_mkdir("goreli".into()), Err("err.fs.absolute".into()));
        #[cfg(unix)]
        assert_eq!(
            fs_remove("/".into(), true),
            Err("err.fs.invalidPath".into())
        );
    }

    #[test]
    fn parent_dir_segments_are_rejected() {
        let d = tempfile::tempdir().unwrap();
        let keep = d.path().join("kalsın");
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
        let real = d.path().join("gerçek.txt");
        std::fs::write(&real, "eski").unwrap();
        std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o600)).unwrap();
        let link = d.path().join("bağ.txt");
        symlink(&real, &link).unwrap();
        fs_write_text(link.display().to_string(), "yeni".into()).unwrap();
        assert!(
            std::fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert_eq!(std::fs::read_to_string(&real).unwrap(), "yeni");
        assert_eq!(
            std::fs::metadata(&real).unwrap().permissions().mode() & 0o777,
            0o600
        );
        // Geçici dosya kalmaz; klasöre yazmak reddedilir.
        assert_eq!(std::fs::read_dir(d.path()).unwrap().count(), 2);
        assert_eq!(
            fs_write_text(d.path().display().to_string(), "x".into()),
            Err("err.fs.invalidPath".into())
        );
    }
}
