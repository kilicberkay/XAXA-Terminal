//! The folder under a drop on the desktop or an Explorer window, so the items can download straight into it.
//!
//! Two facts have to agree. The window under the cursor must be the view of a shell window (each Explorer tab has its
//! own), which tells the folder it shows. And Explorer's own hint for the drop ("Copy to <name>") must name exactly one
//! thing among that folder and the items in it, and that must be a real, writable folder. Anything else (dialogs,
//! the navigation pane, virtual and zip folders, a folder holding an item of its own name) gives None: Explorer
//! then copies the virtual files as before.

use std::{
    ffi::OsString,
    os::windows::{ffi::OsStringExt, fs::OpenOptionsExt},
    path::PathBuf,
    sync::mpsc,
    time::Duration,
};
use windows::{
    Win32::{
        Foundation::{HWND, POINT},
        Storage::FileSystem::{FILE_ADD_FILE, FILE_ADD_SUBDIRECTORY, FILE_FLAG_BACKUP_SEMANTICS},
        System::{
            Com::{
                CLSCTX_ALL, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
                CoTaskMemFree, CoUninitialize, IDispatch, IServiceProvider,
            },
            Variant::VARIANT,
        },
        UI::{
            Shell::{
                BHID_SFObject, Common::ITEMIDLIST, IEnumIDList, IFolderView, IPersistFolder2,
                IShellBrowser, IShellFolder, IShellItem, IShellView, IShellWindows,
                SHCONTF_FOLDERS, SHCONTF_INCLUDEHIDDEN, SHCONTF_INCLUDESUPERHIDDEN,
                SHCONTF_NONFOLDERS, SHCreateItemFromIDList, SHCreateItemWithParent,
                SID_STopLevelBrowser, SIGDN, SIGDN_FILESYSPATH, SIGDN_NORMALDISPLAY, SWC_DESKTOP,
                SWFO_NEEDDISPATCH, ShellWindows,
            },
            WindowsAndMessaging::{GA_PARENT, GetAncestor, GetClassNameW, WindowFromPoint},
        },
    },
    core::{Interface, PWSTR, Result},
};

/// The UI thread waits for the answer: past this (a hung Explorer, a dead network drive) Explorer handles the drop.
const TIMEOUT: Duration = Duration::from_secs(1);

/// The folder a drop at `at` goes into, if Explorer's hint calls it `name` and that leaves no doubt.
pub fn at(at: POINT, name: String) -> Option<String> {
    let (tx, rx) = mpsc::channel();
    // The calls into Explorer's process run on a thread of their own, which may outlive the timeout. It is an STA:
    // `IShellView::GetWindow` is an input-synchronous call, which COM refuses to make from the MTA.
    std::thread::spawn(move || unsafe {
        if CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok() {
            let _ = tx.send(
                view_at(at)
                    .and_then(|view| shown_folder(view).ok()?)
                    .and_then(|folder| target(&folder, &name)),
            );
            CoUninitialize();
        }
    });
    rx.recv_timeout(TIMEOUT).ok()?
}

/// The shell view window holding the window at `at`.
fn view_at(at: POINT) -> Option<HWND> {
    let mut window = unsafe { WindowFromPoint(at) };
    while !window.is_invalid() {
        let mut class = [0u16; 32];
        let len = unsafe { GetClassNameW(window, &mut class) } as usize;
        if String::from_utf16_lossy(&class[..len]) == "SHELLDLL_DefView" {
            return Some(window);
        }
        window = unsafe { GetAncestor(window, GA_PARENT) };
    }
    None
}

/// The folder shown by the desktop or the Explorer tab whose view is `view`.
fn shown_folder(view: HWND) -> Result<Option<IShellItem>> {
    let windows: IShellWindows = unsafe { CoCreateInstance(&ShellWindows, None, CLSCTX_ALL)? };
    let desktop = unsafe {
        windows.FindWindowSW(
            &VARIANT::from(0),
            &VARIANT::default(),
            SWC_DESKTOP,
            &mut 0,
            SWFO_NEEDDISPATCH,
        )
    };
    let count = unsafe { windows.Count()? };
    // A window that closes meanwhile, or is no folder window, is not the one under the cursor.
    Ok(std::iter::once(desktop)
        .chain((0..count).map(|i| unsafe { windows.Item(&VARIANT::from(i)) }))
        .flatten()
        .filter_map(|window| shell_view(&window).ok())
        .find(|shown| unsafe { shown.GetWindow() }.is_ok_and(|w| w == view))
        .and_then(|shown| folder_of(&shown).ok()))
}

fn shell_view(window: &IDispatch) -> Result<IShellView> {
    unsafe {
        window
            .cast::<IServiceProvider>()?
            .QueryService::<IShellBrowser>(&SID_STopLevelBrowser)?
            .QueryActiveShellView()
    }
}

fn folder_of(view: &IShellView) -> Result<IShellItem> {
    unsafe {
        let folder: IPersistFolder2 = view.cast::<IFolderView>()?.GetFolder()?;
        let id = IdList(folder.GetCurFolder()?);
        SHCreateItemFromIDList(id.0)
    }
}

struct IdList(*mut ITEMIDLIST);

impl Drop for IdList {
    fn drop(&mut self) {
        unsafe { CoTaskMemFree(Some(self.0.cast())) };
    }
}

fn text(item: &IShellItem, form: SIGDN) -> Option<OsString> {
    unsafe {
        let text: PWSTR = item.GetDisplayName(form).ok()?;
        let owned = OsString::from_wide(text.as_wide());
        CoTaskMemFree(Some(text.0.cast()));
        Some(owned)
    }
}

/// `folder` itself or the item in it that Explorer calls `name`, if there is only one and it is a writable folder.
fn target(folder: &IShellItem, name: &str) -> Option<String> {
    let is_named = |item: &IShellItem| text(item, SIGDN_NORMALDISPLAY).is_some_and(|n| n == name);
    let mut found = is_named(folder).then(|| folder.clone());
    unsafe {
        let parent: IShellFolder = folder.BindToHandler(None, &BHID_SFObject).ok()?;
        let mut items: Option<IEnumIDList> = None;
        let all = SHCONTF_FOLDERS.0
            | SHCONTF_NONFOLDERS.0
            | SHCONTF_INCLUDEHIDDEN.0
            | SHCONTF_INCLUDESUPERHIDDEN.0;
        parent
            .EnumObjects(HWND::default(), all as u32, &mut items)
            .ok()
            .ok()?;
        // No enumerator: an empty folder.
        while let Some(items) = &items {
            let mut id = [std::ptr::null_mut()];
            items.Next(&mut id, None).ok().ok()?;
            if id[0].is_null() {
                break;
            }
            let id = IdList(id[0]);
            let item: IShellItem = SHCreateItemWithParent(None, &parent, id.0).ok()?;
            if is_named(&item) && found.replace(item).is_some() {
                return None;
            }
        }
    }
    let path = PathBuf::from(text(&found?, SIGDN_FILESYSPATH)?);
    // Also leaves out zip folders (files on disk), and folders that need Explorer's administrator prompt.
    let writable = path.is_dir()
        && std::fs::OpenOptions::new()
            .access_mode((FILE_ADD_FILE | FILE_ADD_SUBDIRECTORY).0)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0)
            .open(&path)
            .is_ok();
    path.into_os_string()
        .into_string()
        .ok()
        .filter(|_| writable)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{ffi::OsStr, fs, path::Path, process::Command};
    use windows::{
        Win32::UI::Shell::{
            FOLDERID_Desktop, KF_FLAG_DEFAULT, SHCreateItemFromParsingName, SHGetKnownFolderItem,
        },
        core::HSTRING,
    };

    fn com() {
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok().unwrap() };
    }

    fn item(path: &Path) -> IShellItem {
        unsafe { SHCreateItemFromParsingName(&HSTRING::from(path.as_os_str()), None).unwrap() }
    }

    fn named(folder: &Path, name: &str) -> Option<PathBuf> {
        target(&item(folder), name).map(PathBuf::from)
    }

    #[test]
    fn a_drop_goes_only_into_the_one_folder_the_hint_can_mean() {
        com();
        let dir = tempfile::tempdir().unwrap();
        let shown = dir.path().join("shown");
        fs::create_dir_all(shown.join("sub")).unwrap();
        fs::write(shown.join("a.dat"), "x").unwrap();
        // An empty zip: Explorer shows it as a folder
        fs::write(
            shown.join("z.zip"),
            b"PK\x05\x06\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0",
        )
        .unwrap();

        assert_eq!(named(&shown, "shown"), Some(shown.clone()));
        assert_eq!(named(&shown, "sub"), Some(shown.join("sub")));
        assert_eq!(named(&shown.join("sub"), "sub"), Some(shown.join("sub")));
        for other in ["a.dat", "a", "z.zip", "z", "elsewhere", ""] {
            assert_eq!(named(&shown, other), None, "{other}");
        }
        assert_eq!(named(&shown.join("z.zip"), "z.zip"), None);

        // Both the folder and an item in it are called "shown": the hint could mean either
        fs::create_dir(shown.join("shown")).unwrap();
        assert_eq!(named(&shown, "shown"), None);
        assert_eq!(named(&shown, "sub"), Some(shown.join("sub")));
    }

    #[test]
    fn a_folder_without_write_access_is_left_to_explorer() {
        com();
        let dir = tempfile::tempdir().unwrap();
        let shown = dir.path().join("locked");
        fs::create_dir(&shown).unwrap();
        assert!(named(&shown, "locked").is_some());
        let icacls = |args: [&str; 2]| {
            let run = Command::new("icacls").arg(&shown).args(args).output();
            assert!(run.unwrap().status.success());
        };
        icacls(["/deny", "*S-1-1-0:(WD,AD)"]);
        assert_eq!(named(&shown, "locked"), None);
        icacls(["/remove:d", "*S-1-1-0"]);
    }

    #[test]
    fn a_long_path_is_a_folder_too() {
        com();
        let dir = tempfile::tempdir().unwrap();
        let deep = dir.path().join("d".repeat(120)).join("e".repeat(120));
        fs::create_dir_all(deep.join("sub")).unwrap();
        let got = named(&deep, "sub");
        // The shell may hand out the short (8.3) form of a path this long
        let real = |path: &Path| fs::canonicalize(path).unwrap();
        assert_eq!(got.map(|p| real(&p)), Some(real(&deep.join("sub"))));
    }

    /// Reads the running Explorer's desktop view; needs no drag. Without Explorer (a bare session) there is none.
    #[test]
    fn the_desktop_view_shows_the_desktop_folder() {
        com();
        let desktop = unsafe {
            let windows: IShellWindows = CoCreateInstance(&ShellWindows, None, CLSCTX_ALL).unwrap();
            let (at, root) = (VARIANT::from(0), VARIANT::default());
            windows.FindWindowSW(&at, &root, SWC_DESKTOP, &mut 0, SWFO_NEEDDISPATCH)
        };
        let Ok(view) = desktop.and_then(|d| shell_view(&d)) else {
            eprintln!("no Explorer desktop here");
            return;
        };
        let folder = shown_folder(unsafe { view.GetWindow() }.unwrap())
            .unwrap()
            .unwrap();
        let known: IShellItem =
            unsafe { SHGetKnownFolderItem(&FOLDERID_Desktop, KF_FLAG_DEFAULT, None).unwrap() };
        let path = text(&known, SIGDN_FILESYSPATH);
        assert!(path.as_deref().is_some_and(|p| !OsStr::is_empty(p)));
        assert!(text(&folder, SIGDN_FILESYSPATH) == path, "another folder");
        assert!(shown_folder(HWND::default()).unwrap().is_none());
    }
}
