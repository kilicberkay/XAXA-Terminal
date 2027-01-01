// Module ownership: term.rs and types.rs are the shared contract; commands are registered only in this file.
pub mod agent_broker;
pub mod desktop_ws;
mod drag_out;
mod external_edit;
mod forward;
mod fs_local;
mod ftp;
mod git;
mod importers;
mod keygen;
mod known_hosts;
mod launch;
mod local;
mod net;
mod ops;
mod ports;
mod profiles;
mod rdp;
mod rdp_audio;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod rdp_freerdp;
mod rdp_guard;
mod rdp_native;
mod s3;
mod scp;
mod secrets;
mod serial;
mod session_log;
mod sftp;
mod show;
mod ssh;
mod sshconfig;
mod stats;
mod telnet;
mod term;
mod tls;
mod totp;
mod types;
mod vault;
mod vnc;
mod vnc_codec;
mod webdav;
mod x11;

#[cfg(test)]
mod adversarial_protocol_tests;
#[cfg(test)]
mod chaos_concurrency_tests;
#[cfg(test)]
mod git_torture_tests;
#[cfg(test)]
mod secret_hygiene_tests;

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::menu::{Menu, MenuItem, MenuItemKind};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WindowEvent};

const MAIN_TRAY: &str = "xaxa-main";
const START_MINIMIZED_MARKER: &str = "start-minimized";
const APP_QUIT_MENU_ID: &str = "app-quit";

#[derive(Default)]
struct CloseToTray(AtomicBool);

/// Set by the frontend once it listens for `quit-requested`: closing the window / tray Quit then ask it first.
#[derive(Default)]
struct QuitConfirm(AtomicBool);

#[tauri::command]
fn set_quit_confirm(app: AppHandle, enabled: bool) {
    #[cfg(windows)]
    startup_trace::log(format_args!("frontend ready (set_quit_confirm {enabled})"));
    app.state::<QuitConfirm>()
        .0
        .store(enabled, Ordering::Relaxed);
}

/// Quits after the frontend confirmed (RunEvent::Exit closes sessions and cleans up).
#[tauri::command]
fn app_quit(app: AppHandle) {
    app.exit(0);
}

/// Windows that hold tabs moved out of another window are `tab-1`, `tab-2`, …; the capability
/// `tab-window.json` grants them exactly this label pattern.
const TAB_WINDOW_PREFIX: &str = "tab-";

/// Lowest free `tab-N` label: labels are reused, so the window-state file does not grow with every move.
fn free_tab_label(taken: impl Fn(&str) -> bool) -> String {
    (1u32..)
        .map(|n| format!("{TAB_WINDOW_PREFIX}{n}"))
        .find(|l| !taken(l))
        .expect("a free label")
}

/// Opens an empty window running the same frontend; it asks for its tab with the `tab-window-ready` event.
/// Async: creating a window from a sync command deadlocks on Windows.
#[tauri::command]
async fn tab_window_open(app: AppHandle, protected: bool) -> types::CmdResult<String> {
    let label = free_tab_label(|l| app.get_webview_window(l).is_some());
    let builder =
        tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::App("index.html".into()))
            .title("XAXA Terminal")
            .inner_size(960.0, 640.0)
            .min_inner_size(480.0, 320.0)
            .content_protected(protected);
    #[cfg(windows)]
    let builder = builder.background_color(show::background());
    // WebView2 refuses a second webview whose browser arguments differ from the main window's.
    #[cfg(windows)]
    let builder = match app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .and_then(|w| w.additional_browser_args.clone())
    {
        Some(args) => builder.additional_browser_args(&args),
        None => builder,
    };
    builder.build().map_err(|e| e.to_string())?;
    Ok(label)
}

/// Closes a tab window. Tab windows get no window-destroy permission: one closes only itself (`label` None or its
/// own); the main window may close a tab window by label (one whose page never loaded cannot close itself).
#[tauri::command]
fn tab_window_close(window: tauri::WebviewWindow, label: Option<String>) -> types::CmdResult<()> {
    let target = tab_close_target(window.label(), label.as_deref()).ok_or("err.window.notTab")?;
    match window.app_handle().get_webview_window(target) {
        Some(w) => w.destroy().map_err(|e| e.to_string()),
        None => Ok(()),
    }
}

/// Unminimizes, shows and focuses one of this app's own windows (`main` or `tab-<n>`).
/// Only the app's own main/tab windows can be targeted — never arbitrary or external windows.
#[tauri::command(async)]
fn tab_window_focus(window: tauri::WebviewWindow, label: String) -> types::CmdResult<()> {
    let target = tab_focus_target(window.label(), &label).ok_or("err.window.notTab")?;
    show::show_now(window.app_handle(), target).map_err(|e| e.to_string())
}

fn is_tab_window(label: &str) -> bool {
    label
        .strip_prefix(TAB_WINDOW_PREFIX)
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// The window `tab_window_close` may destroy for `caller`, if any (see there).
fn tab_close_target<'a>(caller: &'a str, label: Option<&'a str>) -> Option<&'a str> {
    match label {
        None if is_tab_window(caller) => Some(caller),
        Some(l) if l == caller && is_tab_window(l) => Some(l),
        Some(l) if caller == "main" && is_tab_window(l) => Some(l),
        _ => None,
    }
}

/// The window `tab_window_focus` may focus for `caller`, if any: only `main` or `tab-<n>` windows.
fn tab_focus_target<'a>(caller: &'a str, label: &'a str) -> Option<&'a str> {
    let caller_ok = caller == "main" || is_tab_window(caller);
    let target_ok = label == "main" || is_tab_window(label);
    (caller_ok && target_ok).then_some(label)
}

/// Shows the main window (it may be hidden in the tray) before the frontend asks to confirm quitting.
#[tauri::command(async)]
fn app_show(app: AppHandle) {
    let _ = show::show_now(&app, "main");
}

/// Hands a quit request to the frontend (it asks about running transfers and live sessions); false: quit right away.
fn ask_frontend_to_quit(app: &AppHandle) -> bool {
    app.state::<QuitConfirm>().0.load(Ordering::Relaxed) && app.emit("quit-requested", ()).is_ok()
}

/// Result is not cached: at login (--autostart) the panel may start after the app, and it may also
/// close later (XPL-02). Hiding the window with no tray makes the app unreachable; the call takes at most 250 ms.
#[cfg(target_os = "linux")]
fn tray_host_available() -> bool {
    use glib::variant::ToVariant;
    use gtk::{gio, glib};

    let Ok(bus) = gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE) else {
        return false;
    };
    let watcher = "org.kde.StatusNotifierWatcher";
    bus.call_sync(
        Some(watcher),
        "/StatusNotifierWatcher",
        "org.freedesktop.DBus.Properties",
        "Get",
        Some(&(watcher, "IsStatusNotifierHostRegistered").to_variant()),
        None,
        gio::DBusCallFlags::NO_AUTO_START,
        250,
        gio::Cancellable::NONE,
    )
    .ok()
    .and_then(|reply| reply.get::<(glib::Variant,)>())
    .and_then(|(property,)| property.get::<bool>())
    .unwrap_or(false)
}

#[cfg(not(target_os = "linux"))]
fn tray_host_available() -> bool {
    true
}

#[tauri::command]
fn desktop_session() -> &'static str {
    #[cfg(target_os = "linux")]
    {
        match std::env::var("XDG_SESSION_TYPE").as_deref() {
            Ok("wayland") => "Wayland",
            Ok("x11") => "X11",
            _ if std::env::var_os("WAYLAND_DISPLAY").is_some() => "Wayland",
            _ if std::env::var_os("DISPLAY").is_some() => "X11",
            _ => "Linux",
        }
    }
    #[cfg(not(target_os = "linux"))]
    if cfg!(windows) { "Windows" } else { "macOS" }
}

fn start_minimized_marker(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|d| d.join(START_MINIMIZED_MARKER))
}

/// Set while a login start is hidden because of the marker: the setting itself is not known yet.
static HIDDEN_BY_MARKER: AtomicBool = AtomicBool::new(false);

/// The page reports the setting at start and whenever it changes.
#[tauri::command]
fn set_start_minimized(app: AppHandle, enabled: bool) -> types::CmdResult<()> {
    if HIDDEN_BY_MARKER.swap(false, Ordering::Relaxed) && !enabled {
        show::show(&app, "main");
    }
    let path = app
        .path()
        .app_config_dir()
        .map_err(|e| e.to_string())?
        .join(START_MINIMIZED_MARKER);
    if enabled {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::write(&path, env!("CARGO_PKG_VERSION")).map_err(|e| e.to_string())?;
    } else if let Err(e) = std::fs::remove_file(&path)
        && e.kind() != std::io::ErrorKind::NotFound
    {
        return Err(e.to_string());
    }
    Ok(())
}

#[derive(Debug, PartialEq)]
enum HiddenStart {
    No,
    Flag,
    Marker,
}

/// The marker counts only if this version wrote it: the updater of 0.9.38 and older passes the old process's
/// `--autostart` on, and a start after an update always opens the window.
fn hidden_start(args: impl Iterator<Item = String>, marker: Option<&str>) -> HiddenStart {
    let mut autostart = false;
    for arg in args {
        match arg.as_str() {
            "--minimized" | "--tray" => return HiddenStart::Flag,
            "--autostart" => autostart = true,
            _ => {}
        }
    }
    if autostart && marker == Some(env!("CARGO_PKG_VERSION")) {
        HiddenStart::Marker
    } else {
        HiddenStart::No
    }
}

/// Without the arguments of this start: `relaunch()` and the updater pass them on to the next one, which would then
/// start hidden like a login start or open the same connection again. The program name stays, both skip it.
fn relaunch_env() -> tauri::Env {
    let mut env = tauri::Env::default();
    env.args_os.resize(1, env!("CARGO_PKG_NAME").into());
    env
}

#[tauri::command]
fn set_close_to_tray(
    app: AppHandle,
    enabled: bool,
    show_label: String,
    quit_label: String,
) -> types::CmdResult<bool> {
    let state = app.state::<CloseToTray>();
    let available = tray_host_available();
    if !enabled || !available {
        if state.0.swap(false, Ordering::Relaxed) {
            // A window started hidden must not stay unreachable once the tray icon is gone.
            if app
                .get_webview_window("main")
                .is_some_and(|w| matches!(w.is_visible(), Ok(false)))
            {
                show::show(&app, "main");
            }
        }
        if let Some(tray) = app.tray_by_id(MAIN_TRAY) {
            tray.set_visible(false).map_err(|e| e.to_string())?;
        }
        return Ok(available);
    }

    let show = MenuItem::with_id(&app, "tray-show", show_label, true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let quit = MenuItem::with_id(&app, "tray-quit", quit_label, true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let menu = Menu::with_items(&app, &[&show, &quit]).map_err(|e| e.to_string())?;
    if let Some(tray) = app.tray_by_id(MAIN_TRAY) {
        tray.set_menu(Some(menu)).map_err(|e| e.to_string())?;
        tray.set_visible(true).map_err(|e| e.to_string())?;
    } else {
        let icon = app
            .default_window_icon()
            .cloned()
            .ok_or("err.tray.noIcon")?;
        TrayIconBuilder::with_id(MAIN_TRAY)
            .icon(icon)
            .tooltip("XAXA Terminal")
            .menu(&menu)
            .show_menu_on_left_click(false)
            .build(&app)
            .map_err(|e| e.to_string())?;
    }
    state.0.store(true, Ordering::Relaxed);
    Ok(true)
}

fn enqueue_launch_requests(app: &AppHandle, reqs: Vec<launch::LaunchRequest>) {
    if app.state::<launch::LaunchQueue>().push(reqs) {
        let _ = app.emit_to("main", "launch-request", ());
    }
}

/// Windows: timestamps of the start and of every show in logs/startup.log (setup, page load, show, first frame, webview
/// resync, frontend ready, focus in the first two minutes). Local file only, never sent anywhere.
#[cfg(windows)]
mod startup_trace {
    use std::io::Write;
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
    use tauri::Manager;

    const MAX_LEN: u64 = 256 * 1024;
    const FOCUS_WINDOW: Duration = Duration::from_secs(120);
    static START: OnceLock<Instant> = OnceLock::new();
    static FILE: Mutex<Option<std::fs::File>> = Mutex::new(None);

    pub fn start() {
        START.get_or_init(Instant::now);
    }

    pub fn open(app: &tauri::AppHandle) {
        let Ok(dir) = app.path().app_log_dir() else {
            return;
        };
        let path = dir.join("startup.log");
        let discard = std::fs::metadata(&path).is_ok_and(|m| m.len() > MAX_LEN)
            || std::fs::read(&path).is_ok_and(|log| super::logs_raw_args(&log));
        let file = std::fs::create_dir_all(&dir).and_then(|_| {
            std::fs::OpenOptions::new()
                .create(true)
                .append(!discard)
                .write(true)
                .truncate(discard)
                .open(&path)
        });
        if let Ok(file) = file {
            *FILE.lock().unwrap_or_else(|e| e.into_inner()) = Some(file);
            let unix = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs();
            log(format_args!(
                "start unix={unix} v{} {}",
                app.package_info().version,
                super::startup_args(std::env::args().skip(1))
            ));
        }
    }

    pub fn log_focus(focused: bool) {
        if START.get().is_some_and(|s| s.elapsed() < FOCUS_WINDOW) {
            log(format_args!("main focused={focused}"));
        }
    }

    pub fn log(msg: std::fmt::Arguments) {
        let elapsed = START.get().map(Instant::elapsed).unwrap_or_default();
        if let Some(file) = FILE.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            let _ = writeln!(file, "+{}ms {msg}", elapsed.as_millis());
        }
    }
}

/// The startup log gets attached to bug reports, so only known flags are named: anything else can be a host, a path or
/// an ssh:// link with a password.
#[cfg(any(windows, test))]
fn startup_args(args: impl Iterator<Item = String>) -> String {
    let (flags, others): (Vec<_>, Vec<_>) =
        args.partition(|a| matches!(a.as_str(), "--minimized" | "--tray" | "--autostart"));
    format!("flags={flags:?} others={}", others.len())
}

/// A log of 0.9.30 or older lists the raw arguments, possibly with a password: it is started over.
#[cfg(any(windows, test))]
fn logs_raw_args(log: &[u8]) -> bool {
    const OLD: &[u8] = b" args=[";
    log.windows(OLD.len()).any(|w| w == OLD)
}

/// macOS: the default menu's Quit (Cmd+Q) sends `terminate:`, which tao turns straight into RunEvent::Exit
/// (no applicationShouldTerminate, so there is no ExitRequested to prevent). A plain item runs the quit
/// confirmation instead. Dock -> Quit still sends `terminate:` and is not covered.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn app_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::default(app)?;
    // On macOS the first submenu is the app menu and Quit is its last item.
    if let Some(MenuItemKind::Submenu(app_menu)) = menu.items()?.first() {
        app_menu.remove_at(app_menu.items()?.len().saturating_sub(1))?;
        app_menu.append(&MenuItem::with_id(
            app,
            APP_QUIT_MENU_ID,
            format!("Quit {}", app.package_info().name),
            true,
            Some("CmdOrCtrl+Q"),
        )?)?;
    }
    Ok(menu)
}

/// Tray / app menu Quit (RunEvent::Exit closes sessions and cleans up). The window is not shown here: the
/// frontend shows it (app_show) only when it has something to ask, a window hidden in the tray stays hidden otherwise.
fn quit_with_confirmation(app: &AppHandle) {
    if !ask_frontend_to_quit(app) {
        app.exit(0);
    }
}

fn updates_managed_externally_at(marker: &std::path::Path) -> bool {
    cfg!(target_os = "linux") && marker.exists()
}

/// Files that add the project's apt, dnf and zypper repositories (packaging/linux/repo).
const LINUX_REPO_FILES: &[&str] = &[
    "/etc/apt/sources.list.d/xaxa-terminal.sources",
    "/etc/yum.repos.d/xaxa-terminal.repo",
    "/etc/zypp/repos.d/xaxa-terminal.repo",
];

/// Whether a .sources/.repo file is switched on: a distribution upgrade turns off third-party repositories, and
/// then nobody would mention new versions.
fn linux_repo_enabled(text: &str) -> bool {
    !text.lines().any(|line| {
        line.split_once([':', '=']).is_some_and(|(key, value)| {
            key.trim().eq_ignore_ascii_case("enabled")
                && matches!(
                    value.trim().to_ascii_lowercase().as_str(),
                    "no" | "false" | "off" | "0"
                )
        })
    })
}

/// Running from an MSIX package (Microsoft Store).
#[cfg(windows)]
pub(crate) fn store_package() -> bool {
    use windows::Win32::Foundation::APPMODEL_ERROR_NO_PACKAGE;
    use windows::Win32::Storage::Packaging::Appx::GetCurrentPackageFullName;
    let mut len = 0;
    // Only asks for the length: any answer but "no package" means that there is one.
    unsafe { GetCurrentPackageFullName(&mut len, None) != APPMODEL_ERROR_NO_PACKAGE }
}

#[cfg(not(windows))]
pub(crate) fn store_package() -> bool {
    false
}

/// None: the in-app updater installs updates. "store": the Microsoft Store does. "external": portable mode or a
/// package manager updates the app (Arch PKGBUILD marker file, or a .deb/.rpm with its repository set up).
/// "package": a non-AppImage Linux package (.deb/.rpm) with no repository behind it, so the app still checks for
/// updates but only points at the release page.
fn update_management(
    store: bool,
    portable: bool,
    pacman_marker: bool,
    linux_package: bool,
    linux_repo: bool,
) -> Option<&'static str> {
    if store {
        Some("store")
    } else if portable || pacman_marker || (linux_package && linux_repo) {
        Some("external")
    } else if linux_package {
        Some("package")
    } else {
        None
    }
}

#[tauri::command]
fn updates_managed_externally() -> Option<&'static str> {
    update_management(
        store_package(),
        vault::portable_data_dir().is_some(),
        updates_managed_externally_at(std::path::Path::new(
            "/usr/share/xaxa-terminal/package-manager",
        )),
        cfg!(target_os = "linux")
            && !cfg!(debug_assertions)
            && std::env::var_os("APPIMAGE").is_none(),
        LINUX_REPO_FILES
            .iter()
            .any(|f| std::fs::read_to_string(f).is_ok_and(|text| linux_repo_enabled(&text))),
    )
}

fn validate_external_url(url: &str) -> types::CmdResult<&str> {
    let url = url.trim();
    // Characters that cannot appear unescaped in a URL (" < > \ ^ `) are rejected: on Windows rundll32 parses
    // the command line itself and may misinterpret them.
    if !(url.starts_with("http://") || url.starts_with("https://"))
        || url
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || "\"<>\\^`".contains(c))
    {
        return Err("err.url.invalid".into());
    }
    Ok(url)
}

#[tauri::command]
fn open_external_url(url: String) -> types::CmdResult<()> {
    let url = validate_external_url(&url)?;
    #[cfg(target_os = "linux")]
    let res = local::host_env(std::process::Command::new("xdg-open").arg(url)).spawn();
    #[cfg(target_os = "macos")]
    let res = std::process::Command::new("open").arg(url).spawn();
    #[cfg(target_os = "windows")]
    let res = std::process::Command::new("rundll32")
        .args(["url.dll,FileProtocolHandler", url])
        .spawn();
    let mut child = res.map_err(|e| e.to_string())?;
    // Reap the child when it exits: avoid zombie processes piling up on Linux/macOS.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

/// Commands callable while the vault is locked: lock screen, window/update settings and operations
/// that only close, limit or read existing sessions (for a UI running in the background).
/// Plugin (`plugin:...`) commands do not pass through this handler.
const ALLOWED_WHILE_LOCKED: &[&str] = &[
    "vault_status",
    "vault_create",
    "vault_unlock",
    "vault_unlock_remembered",
    "vault_unlock_backup",
    "vault_lock",
    "vault_reset",
    // Only while the vault folder is missing, before the first unlock.
    "vault_use_default_folder",
    "set_content_protection",
    "desktop_session",
    "set_close_to_tray",
    "set_start_minimized",
    "set_quit_confirm",
    "app_quit",
    "app_show",
    "window_painted",
    "set_window_background",
    "tab_window_close",
    "updates_managed_externally",
    "local_shells",
    "term_resize",
    "term_close",
    "term_ack",
    "vnc_ack",
    // Only re-routes the output of an already open terminal (a tab moving between windows).
    "term_attach",
    "ssh_disconnect",
    "ssh_probe",
    "ftp_disconnect",
    "s3_disconnect",
    "webdav_disconnect",
    "vnc_disconnect",
    "rdp_disconnect",
    "desktop_close_monitor_windows",
    "desktop_set_keyboard_grab",
    "ssh_auth_cancel",
    "ssh_cancel_auto_reconnects",
    "session_log_stop",
    // Finish a recording that the lock ended: only files opened before it, for a few seconds.
    "rdp_record_stop",
    "desktop_record_write",
    "desktop_record_close",
    "forward_stop",
    "forward_list",
    "transfer_cancel",
    "ftp_transfer_cancel",
    "ftp_transfer_pause",
    "transfer_pause",
    "transfer_discard",
    "transfer_set_limits",
    "external_edit_stop",
];

/// Ends every live session: terminals (local, SSH, serial, telnet), SSH connections with their SFTP, forwards, X11
/// and remote edits, FTP, session logs and the remaining external edits. Used on quit and on vault reset.
pub(crate) fn close_all_sessions(app: &tauri::AppHandle) {
    if let Some(broker) = app.try_state::<agent_broker::AgentBroker>() {
        broker.stop(Some(app));
    }
    app.state::<term::Terminals>().close_all();
    // VNC & RDP sessions may tunnel over SSH: stop them before SSH connections are closed.
    vnc::VncManager::drop_all(app);
    rdp::RdpManager::drop_all(app);
    // SSH connections are closed cleanly first (readers can pass final output to the log), logs last.
    ssh::SshState::drop_all(app);
    ftp::FtpState::drop_all(app);
    s3::S3Manager::drop_all(app);
    webdav::WebDavManager::drop_all(app);
    session_log::stop_all();
    external_edit::drop_all(app);
}

fn allowed_while_locked(command: &str) -> bool {
    ALLOWED_WHILE_LOCKED.contains(&command)
}

/// While the vault is locked, rejects every app command outside the allow list in one place
/// (even a compromised WebView cannot reach file, shell, SSH/SFTP or import commands while locked).
fn guard_locked(
    handler: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool,
) -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static {
    move |invoke| {
        if !vault::is_unlocked() && !allowed_while_locked(invoke.message.command()) {
            invoke.resolver.reject("err.vault.locked");
            return true;
        }
        handler(invoke)
    }
}

/// Apps started from the Dock or Finder get only the system folders in PATH, so ProxyCommand tools, editors and ffmpeg
/// from Homebrew are not found. Appended: the system's own tools keep priority.
#[cfg(any(target_os = "macos", all(test, unix)))]
fn with_homebrew_dirs(path: &std::ffi::OsStr) -> std::ffi::OsString {
    let mut dirs: Vec<std::path::PathBuf> = std::env::split_paths(path).collect();
    for dir in ["/opt/homebrew/bin", "/usr/local/bin"] {
        if !dirs.iter().any(|d| d == std::path::Path::new(dir)) {
            dirs.push(dir.into());
        }
    }
    std::env::join_paths(dirs).unwrap_or_else(|_| path.into())
}

/// `malloc_trim` skips the free top of every arena but the main one, and glibc makes up to eight arenas per CPU:
/// each closed RDP session left megabytes in the arenas its threads happened to use. Two arenas bound that
/// without giving up buffer reuse, which lower mmap/trim thresholds would (a page fault per frame page).
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn limit_heap_arenas() {
    // SAFETY: mallopt only sets an allocator parameter.
    unsafe {
        libc::mallopt(libc::M_ARENA_MAX, 2);
    }
}

/// Returns free glibc heap pages to the OS after a session's buffers are freed. FreeRDP/FFmpeg and
/// frame buffers leave pages in arenas, and glibc keeps them mapped until trimmed. Called on session close.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
pub(crate) fn trim_heap() {
    // SAFETY: malloc_trim is thread-safe and only releases unused heap pages.
    unsafe {
        libc::malloc_trim(0);
    }
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
pub(crate) fn trim_heap() {}

/// WebKitGTK runs the timers of a hidden page once a second. In the tray or minimized, terminal output would then be
/// drawn at under 1 MB/s, and the programs that print it would wait. The switch exists since WebKitGTK 2.42, so it is
/// looked up at run time; an older library keeps the slow timers.
#[cfg(target_os = "linux")]
fn keep_hidden_timers(webview: &impl gtk::glib::prelude::IsA<gtk::glib::Object>) {
    use gtk::glib::prelude::*;
    use std::ffi::{CStr, c_char, c_int, c_void};
    type Ptr = *mut c_void;
    let lib = libloading::os::unix::Library::this();
    // SAFETY: the signatures are those of WebKitWebView.h, WebKitFeature.h and WebKitSettings.h; the web view owns its
    // settings, the caller the list, and the list its features.
    unsafe {
        let (Ok(settings), Ok(all), Ok(length), Ok(get), Ok(name), Ok(enable), Ok(unref)) = (
            lib.get::<unsafe extern "C" fn(Ptr) -> Ptr>(b"webkit_web_view_get_settings"),
            lib.get::<unsafe extern "C" fn() -> Ptr>(b"webkit_settings_get_all_features"),
            lib.get::<unsafe extern "C" fn(Ptr) -> usize>(b"webkit_feature_list_get_length"),
            lib.get::<unsafe extern "C" fn(Ptr, usize) -> Ptr>(b"webkit_feature_list_get"),
            lib.get::<unsafe extern "C" fn(Ptr) -> *const c_char>(b"webkit_feature_get_identifier"),
            lib.get::<unsafe extern "C" fn(Ptr, Ptr, c_int)>(
                b"webkit_settings_set_feature_enabled",
            ),
            lib.get::<unsafe extern "C" fn(Ptr)>(b"webkit_feature_list_unref"),
        ) else {
            return;
        };
        let settings = settings(webview.as_ref().as_ptr().cast());
        let features = all();
        for i in 0..length(features) {
            let feature = get(features, i);
            if CStr::from_ptr(name(feature)) == c"HiddenPageDOMTimerThrottling" {
                enable(settings, feature, 0);
            }
        }
        unref(features);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    limit_heap_arenas();
    #[cfg(target_os = "macos")]
    if let Some(path) = std::env::var_os("PATH").filter(|p| !p.is_empty()) {
        // SAFETY: first statement of the program, no other thread exists yet.
        unsafe { std::env::set_var("PATH", with_homebrew_dirs(&path)) };
    }
    #[cfg(windows)]
    startup_trace::start();
    let builder = tauri::Builder::default();
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            show::show(app, "main");
            enqueue_launch_requests(app, launch::parse_args(args.iter().skip(1)));
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--autostart"]),
        ))
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::all()
                        - tauri_plugin_window_state::StateFlags::VISIBLE,
                )
                .build(),
        );
    #[cfg(target_os = "macos")]
    let builder = builder.menu(app_menu);
    #[cfg(windows)]
    let builder = builder.on_page_load(|webview, payload| {
        startup_trace::log(format_args!(
            "page-load {:?} {}",
            payload.event(),
            show::log_name(webview.label())
        ));
        show::page_load(webview, payload.event());
    });
    #[cfg(target_os = "linux")]
    let builder = builder.on_page_load(|webview, payload| {
        if payload.event() == tauri::webview::PageLoadEvent::Started {
            let _ = webview.with_webview(|w| keep_hidden_timers(&w.inner()));
        }
    });
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .manage(relaunch_env())
        .manage(term::Terminals::default())
        .manage(ssh::SshState::default())
        .manage(sftp::SftpState::default())
        .manage(forward::ForwardState::default())
        .manage(stats::StatsState::default())
        .manage(ftp::FtpState::default())
        .manage(s3::S3Manager::default())
        .manage(webdav::WebDavManager::default())
        .manage(vnc::VncManager::default())
        .manage(rdp::RdpManager::default())
        .manage(external_edit::EditState::default())
        .manage(CloseToTray::default())
        .manage(QuitConfirm::default())
        .manage(launch::LaunchQueue::default())
        .manage(git::GitWatcher::default())
        .manage(agent_broker::AgentBroker::default())
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray-show" => show::show(app, "main"),
            "tray-quit" | APP_QUIT_MENU_ID => quit_with_confirmation(app),
            _ => {}
        })
        .on_tray_icon_event(|app, event| {
            if let TrayIconEvent::Click {
                id,
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
                && id.as_ref() == MAIN_TRAY
            {
                show::show(app, "main");
            }
        })
        .on_window_event(|window, event| {
            #[cfg(windows)]
            if let WindowEvent::Focused(focused) = event
                && window.label() == "main"
            {
                startup_trace::log_focus(*focused);
            }
            #[cfg(windows)]
            match event {
                WindowEvent::Resized(size) => show::resized(window, size.width),
                WindowEvent::Destroyed => show::closed(window.label()),
                _ => {}
            }
            // Drop any per-window watched git repos when a window closes.
            if let WindowEvent::Destroyed = event {
                window
                    .state::<git::GitWatcher>()
                    .drop_window(window.label());
            }
            // A closed monitor window cannot remove its frame mirror itself.
            if let WindowEvent::Destroyed = event
                && window.label().starts_with("rdp-mon-")
            {
                window
                    .state::<rdp::RdpManager>()
                    .drop_window_mirrors(window.label());
            }
            // Told even when the tab window's page crashed and could not say goodbye itself.
            if let WindowEvent::Destroyed = event
                && is_tab_window(window.label())
            {
                let _ = window
                    .app_handle()
                    .emit_to("main", "tab-window-destroyed", window.label());
            }
            if let WindowEvent::CloseRequested { api, .. } = event
                && window.label() == "main"
                && ((window.state::<CloseToTray>().0.load(Ordering::Relaxed)
                    && tray_host_available()
                    && window.hide().is_ok())
                    || ask_frontend_to_quit(window.app_handle()))
            {
                api.prevent_close();
            }
        })
        .setup(|app| {
            #[cfg(windows)]
            startup_trace::open(app.handle());
            // Not created by Tauri ("create": false): only here the background is known.
            let config = app.config().app.windows[0].clone();
            let window = tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?;
            #[cfg(windows)]
            let window = window.background_color(show::init_background(app.handle()));
            window.build()?;
            #[cfg(windows)]
            startup_trace::log(format_args!("webview created"));
            vault::init(app.handle())?;
            session_log::init(app.handle().clone());
            sftp::init(app.handle());
            external_edit::cleanup(app.handle());
            sftp::clean_drag_cache(app.handle());
            std::thread::spawn(|| fs_local::clean_pasted_images(&std::env::temp_dir()));
            let initial_launch = launch::parse_args(std::env::args().skip(1));
            let has_launch = !initial_launch.is_empty();
            app.state::<launch::LaunchQueue>().push(initial_launch);
            // If the tray cannot be set up the window does not stay hidden: otherwise the app is unreachable (XPL-01).
            let marker = start_minimized_marker(app.handle())
                .and_then(|path| std::fs::read_to_string(path).ok());
            let hidden = hidden_start(std::env::args().skip(1), marker.as_deref());
            let in_tray = !has_launch
                && hidden != HiddenStart::No
                && set_close_to_tray(
                    app.handle().clone(),
                    true,
                    "Show XAXA Terminal".into(),
                    "Quit".into(),
                )
                .unwrap_or(false)
                && app.tray_by_id(MAIN_TRAY).is_some();
            #[cfg(windows)]
            startup_trace::log(format_args!("setup in_tray={in_tray}"));
            HIDDEN_BY_MARKER.store(in_tray && hidden == HiddenStart::Marker, Ordering::Relaxed);
            if !in_tray {
                show::show(app.handle(), "main");
            }
            Ok(())
        })
        .invoke_handler(guard_locked(tauri::generate_handler![
            updates_managed_externally,
            open_external_url,
            desktop_session,
            x11::test_x11_display,
            set_close_to_tray,
            set_start_minimized,
            set_quit_confirm,
            app_quit,
            app_show,
            show::window_painted,
            show::set_window_background,
            tab_window_open,
            tab_window_close,
            tab_window_focus,
            launch::launch_take,
            term::term_control,
            term::term_write,
            term::term_write_raw,
            term::zmodem::term_zmodem,
            term::zmodem::term_zmodem_cancel,
            term::term_ack,
            term::term_resize,
            term::term_attach,
            term::term_close,
            local::local_shells,
            local::local_open,
            local::local_hostname,
            local::local_folder_target,
            local::local_term_cwd,
            local::local_detect_agents,
            local::local_term_fg_proc,
            ports::local_ports_supported,
            ports::local_listening_ports,
            git::git_head,
            git::git_change_summary,
            git::git_changed_files,
            git::git_file_diff,
            git::git_worktrees,
            git::git_worktree_add,
            git::git_worktree_remove,
            git::git_worktree_prune,
            git::git_snapshot,
            git::git_diff_stat,
            git::git_branches,
            git::git_checkout,
            git::git_stage,
            git::git_unstage,
            git::git_discard,
            git::git_commit,
            git::git_sync,
            git::git_watch_repos,
            serial::serial_ports,
            serial::serial_open,
            telnet::telnet_open,
            keygen::ssh_keygen,
            keygen::ssh_copy_id,
            vault::vault_status,
            vault::vault_create,
            vault::vault_unlock,
            vault::vault_unlock_remembered,
            vault::vault_unlock_backup,
            vault::vault_remember,
            vault::vault_lock,
            vault::vault_change_password,
            vault::vault_reset,
            vault::vault_export,
            vault::vault_import,
            vault::vault_merge_conflicts,
            vault::vault_location_get,
            vault::vault_location_set,
            vault::vault_use_default_folder,
            vault::snippets_get,
            vault::snippets_set,
            vault::set_content_protection,
            profiles::profiles_list,
            profiles::profile_save,
            profiles::profiles_import,
            profiles::credentials_list,
            profiles::identity_save,
            profiles::identity_delete,
            profiles::group_defaults_set,
            profiles::group_defaults_move,
            profiles::profile_delete,
            profiles::profile_restore,
            profiles::trash_empty,
            profiles::profile_trash_ids,
            vault::scrollback_read,
            vault::scrollback_write,
            vault::history_get,
            vault::history_append,
            vault::history_clear,
            vault::clipboard_get,
            vault::clipboard_add,
            vault::clipboard_edit,
            vault::versions::versions_put,
            vault::versions::versions_get,
            vault::versions::versions_list,
            vault::versions::versions_clear,
            profiles::secret_set,
            profiles::secret_clear,
            secrets::secret_import_ssh_key_file,
            secrets::secret_delete_ssh_key,
            profiles::totp_set,
            profiles::totp_clear,
            profiles::proxy_secret_set,
            profiles::proxy_secret_clear,
            profiles::totp_code,
            fs_local::fs_home,
            fs_local::cmd::fs_list,
            fs_local::cmd::fs_upload_size,
            fs_local::cmd::fs_mkdir,
            fs_local::cmd::fs_rename,
            fs_local::cmd::fs_remove,
            fs_local::cmd::fs_remove_moved,
            fs_local::cmd::fs_trash,
            fs_local::cmd::fs_copy,
            fs_local::cmd::fs_read_text,
            fs_local::cmd::fs_read_bytes,
            fs_local::cmd::fs_write_text,
            fs_local::cmd::fs_write_temp_image,
            fs_local::cmd::fs_reveal,
            fs_local::cmd::folder_reveal,
            fs_local::cmd::fs_open_path,
            fs_local::cmd::fs_stat_paths,
            ssh::ssh_connect,
            ssh::ssh_cancel_auto_reconnects,
            ssh::ssh_trust_host_key,
            ssh::ssh_disconnect,
            ssh::ssh_probe,
            ssh::ssh_auth_respond,
            ssh::ssh_auth_cancel,
            ssh::ssh_sign_reply,
            session_log::session_log_start,
            session_log::session_log_stop,
            session_log::session_log_path,
            session_log::session_log_default_dir,
            known_hosts::known_hosts_list,
            known_hosts::known_hosts_remove,
            ssh::ssh_open_shell,
            sftp::sftp_home,
            sftp::sftp_list,
            sftp::sftp_available,
            sftp::sftp_stat,
            sftp::sftp_mkdir,
            sftp::sftp_rename,
            ops::op_cancel,
            sftp::sftp_remove,
            sftp::sftp_remove_moved,
            sftp::sftp_chmod,
            sftp::sftp_chown,
            sftp::sftp_readlink,
            sftp::sftp_read_text,
            sftp::sftp_read_bytes,
            sftp::sftp_write_text,
            sftp::sftp_write_text_sudo,
            sftp::sftp_download,
            sftp::sftp_drag_prepare,
            sftp::sftp_drag_start,
            drag_out::drag_out_start,
            drag_out::drag_out_direct,
            drag_out::drag_out_ready,
            drag_out::drag_out_done,
            sftp::sftp_upload,
            sftp::sftp_remote_copy,
            sftp::ssh_remote_find,
            sftp::ssh_shell_list,
            sftp::transfer_adopt,
            sftp::ssh_checksum,
            sftp::ssh_remote_archive,
            sftp::ssh_remote_extract,
            sftp::transfer_cancel,
            sftp::transfer_pause,
            sftp::transfer_discard,
            sftp::transfer_rebind_conn,
            sftp::transfer_set_limits,
            ftp::ftp_connect,
            ftp::ftp_trust_cert,
            ftp::ftp_disconnect,
            ftp::ftp_home,
            ftp::ftp_list,
            ftp::ftp_checksum,
            ftp::ftp_mkdir,
            ftp::ftp_rename,
            ftp::ftp_remove,
            ftp::ftp_remove_moved,
            ftp::ftp_read_text,
            ftp::ftp_read_bytes,
            ftp::ftp_write_text,
            ftp::ftp_download,
            ftp::ftp_upload,
            ftp::ftp_transfer_cancel,
            ftp::ftp_transfer_pause,
            ftp::ftp_chmod,
            s3::s3_connect,
            s3::s3_disconnect,
            s3::s3_home,
            s3::s3_list,
            s3::s3_mkdir,
            s3::s3_delete,
            s3::s3_rename,
            s3::s3_read_text,
            s3::s3_read_bytes,
            s3::s3_write_text,
            s3::s3_download,
            s3::s3_upload,
            webdav::webdav_connect,
            webdav::webdav_disconnect,
            webdav::webdav_home,
            webdav::webdav_list,
            webdav::webdav_quota,
            webdav::webdav_mkdir,
            webdav::webdav_delete,
            webdav::webdav_rename,
            webdav::webdav_read_text,
            webdav::webdav_read_bytes,
            webdav::webdav_write_text,
            webdav::webdav_download,
            webdav::webdav_upload,
            webdav::webdav_upload_left,
            vnc::vnc_connect,
            vnc::vnc_trust_cert,
            vnc::vnc_disconnect,
            vnc::vnc_pointer,
            vnc::vnc_key,
            vnc::vnc_type_keys,
            vnc::vnc_clipboard,
            vnc::vnc_resize,
            vnc::vnc_request_refresh,
            vnc::vnc_set_clipboard,
            vnc::vnc_sync_os_clipboard,
            vnc::vnc_set_output_visible,
            vnc::vnc_set_view_only,
            vnc::vnc_set_quality,
            vnc::vnc_attach,
            vnc::vnc_ack,
            rdp::rdp_connect,
            rdp::rdp_trust_cert,
            rdp::rdp_disconnect,
            rdp::rdp_pointer,
            rdp::rdp_key,
            rdp::rdp_unicode_key,
            rdp::rdp_type_text,
            rdp::rdp_sync_locks,
            rdp::rdp_release_all,
            rdp::rdp_set_view_only,
            rdp::rdp_resize,
            rdp::rdp_set_monitors,
            rdp::rdp_clipboard_send,
            rdp::rdp_set_clipboard,
            rdp::rdp_set_audio_muted,
            rdp::rdp_attach,
            rdp::rdp_ws_attach,
            rdp::rdp_repaint,
            rdp::rdp_set_output_visible,
            rdp::rdp_embedded_engine,
            rdp::rdp_add_mirror,
            rdp::rdp_remove_mirror,
            rdp::rdp_repaint_mirror,
            rdp::rdp_ack,
            rdp::rdp_set_main_region,
            rdp::desktop_record_open,
            rdp::desktop_record_write,
            rdp::desktop_record_close,
            rdp::desktop_list_monitors,
            rdp::desktop_fullscreen_monitor,
            rdp::desktop_open_monitor_window,
            rdp::desktop_close_monitor_windows,
            rdp::desktop_set_keyboard_grab,
            rdp::rdp_type_stored_secret,
            rdp::rdp_lock_and_disconnect,
            rdp::desktop_clipboard_read,
            rdp::desktop_clipboard_read_image,
            rdp::clipboard_concealed,
            rdp::desktop_clipboard_write,
            rdp::desktop_clipboard_write_png,
            rdp::desktop_resolve_capture_path,
            rdp::desktop_save_bytes,
            rdp::rdp_sync_os_clipboard,
            rdp::rdp_record_start,
            rdp::rdp_record_stop,
            rdp::wol_wake,
            rdp_native::rdp_native_available,
            rdp_native::rdp_native_launch,
            forward::forward_start,
            forward::forward_stop,
            forward::forward_list,
            sshconfig::ssh_config_hosts,
            importers::import_filezilla,
            importers::import_mobaxterm,
            importers::import_putty,
            importers::import_winscp,
            stats::local_stats,
            stats::ssh_stats,
            stats::ssh_list_containers,
            stats::ssh_list_services,
            external_edit::external_edit_open,
            external_edit::external_edit_local,
            external_edit::external_edit_stop,
            external_edit::external_edit_preview,
            external_edit::external_edit_save_review,
            external_edit::external_edit_overwrite,
            agent_broker::broker_status,
            agent_broker::broker_set_enabled,
            agent_broker::broker_set_policy,
            agent_broker::broker_approve,
            agent_broker::broker_kill_all,
            agent_broker::broker_revoke_lease,
            agent_broker::broker_mcp_config,
        ]))
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|app, event| match event {
            tauri::RunEvent::Exit => {
                app.state::<agent_broker::AgentBroker>().stop(Some(app));
                ftp::FtpState::quit(app);
                close_all_sessions(app);
                external_edit::cleanup(app);
                vault::lock_all();
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } => {
                show::show(app, "main");
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Opened { urls } => {
                show::show(app, "main");
                let reqs: Vec<_> = urls
                    .iter()
                    .filter_map(|u| launch::parse_uri(u.as_str()))
                    .collect();
                enqueue_launch_requests(app, reqs);
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Corrupts the head, middle or tail of a valid sample; yields the same inputs on every run.
    pub(crate) fn random_inputs(sample: &[u8]) -> impl Iterator<Item = Vec<u8>> + '_ {
        use rand::{Rng, RngExt, SeedableRng, rngs::StdRng};
        let mut rng = StdRng::seed_from_u64(0x5841_5841);
        (0..512).map(move |i| {
            let start = rng.random_range(0..=sample.len());
            let mut input = sample[..start].to_vec();
            if i % 3 != 0 {
                let len = rng.random_range(1..=128);
                input.resize(start + len, 0);
                rng.fill_bytes(&mut input[start..]);
                let end = rng.random_range(start..=sample.len());
                input.extend_from_slice(&sample[end..]);
            }
            input
        })
    }

    #[test]
    fn tab_windows_close_only_themselves_and_main_closes_tab_windows() {
        for tab in ["tab-1", "tab-12"] {
            assert!(is_tab_window(tab), "{tab}");
        }
        for other in ["main", "tab-", "tab-x", "tabs-1", "main-tab-1", ""] {
            assert!(!is_tab_window(other), "{other}");
        }
        assert_eq!(tab_close_target("tab-1", None), Some("tab-1"));
        assert_eq!(tab_close_target("tab-1", Some("tab-1")), Some("tab-1"));
        assert_eq!(tab_close_target("main", Some("tab-2")), Some("tab-2"));
        for (caller, label) in [
            ("tab-1", Some("tab-2")),
            ("tab-1", Some("main")),
            ("main", None),
            ("main", Some("main")),
            ("main", Some("tab-x")),
            ("other", Some("tab-1")),
            ("other", None),
        ] {
            assert_eq!(tab_close_target(caller, label), None, "{caller} {label:?}");
        }
    }

    #[test]
    fn tab_focus_only_targets_own_main_or_tab_windows() {
        for (caller, label) in [
            ("main", "tab-1"),
            ("main", "tab-42"),
            ("main", "main"),
            ("tab-1", "main"),
            ("tab-1", "tab-2"),
        ] {
            assert_eq!(
                tab_focus_target(caller, label),
                Some(label),
                "{caller} -> {label}"
            );
        }
        for (caller, label) in [
            ("main", ""),
            ("main", "tab-"),
            ("main", "tab-abc"),
            ("main", "rdp-1"),
            ("main", "../main"),
            ("rdp-1", "main"),
            ("rdp-1", "tab-1"),
            ("unknown", "tab-1"),
        ] {
            assert_eq!(tab_focus_target(caller, label), None, "{caller} -> {label}");
        }
    }

    #[test]
    fn tab_window_labels_reuse_the_lowest_free_number() {
        assert_eq!(free_tab_label(|_| false), "tab-1");
        let taken = ["tab-1", "tab-2", "tab-4"];
        assert_eq!(free_tab_label(|l| taken.contains(&l)), "tab-3");
    }

    #[test]
    fn external_url_validation() {
        assert_eq!(
            validate_external_url("  https://example.com/a?b=1#c  ").unwrap(),
            "https://example.com/a?b=1#c"
        );
        assert_eq!(
            validate_external_url("http://127.0.0.1:8080").unwrap(),
            "http://127.0.0.1:8080"
        );
        for bad in [
            "",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "ssh://host",
            "https://example.com/a b",
            "https://example.com/a\r\nb",
            "https://example.com/\0",
            "https://example.com/\"&calc",
            "https://example.com/<x>",
            "https://example.com/a\\b",
            "https://example.com/^",
        ] {
            assert_eq!(
                validate_external_url(bad).unwrap_err(),
                "err.url.invalid",
                "{bad}"
            );
        }
    }

    #[test]
    fn locked_vault_allowlist() {
        for ok in [
            "vault_status",
            "vault_unlock",
            "vault_unlock_remembered",
            "vault_unlock_backup",
            "rdp_record_stop",
            "desktop_record_write",
            "desktop_record_close",
            "term_close",
            "local_shells",
            "ssh_probe",
            "ftp_disconnect",
            "vnc_disconnect",
            "rdp_disconnect",
            "desktop_set_keyboard_grab",
            "set_quit_confirm",
            "app_quit",
            "app_show",
        ] {
            assert!(allowed_while_locked(ok), "{ok}");
        }
        for bad in [
            "fs_read_text",
            "fs_read_bytes",
            "fs_write_text",
            "fs_remove",
            "local_open",
            "term_write",
            "term_write_raw",
            "term_zmodem",
            "ssh_connect",
            "ssh_keygen",
            "ssh_copy_id",
            "local_stats",
            "ssh_stats",
            "ssh_list_containers",
            "ssh_list_services",
            "ftp_connect",
            "ftp_list",
            "telnet_open",
            "vault_location_set",
            "import_filezilla",
            "import_mobaxterm",
            "import_winscp",
            "sftp_download",
            "forward_start",
            "external_edit_open",
            "open_external_url",
            "history_get",
            "history_append",
            "history_clear",
            "clipboard_get",
            "clipboard_add",
            "clipboard_edit",
            "clipboard_concealed",
            "versions_put",
            "versions_get",
            "versions_list",
            "versions_clear",
            "profile_restore",
            "trash_empty",
            "launch_take",
            "rdp_record_start",
            "desktop_record_open",
            "rdp_connect",
            "rdp_trust_cert",
            "rdp_pointer",
            "rdp_key",
            "rdp_type_stored_secret",
            "rdp_lock_and_disconnect",
            "rdp_set_view_only",
            "vnc_trust_cert",
            "vnc_set_clipboard",
            "vnc_set_view_only",
            "unknown",
        ] {
            assert!(!allowed_while_locked(bad), "{bad}");
        }
    }

    #[test]
    fn startup_log_names_only_known_flags() {
        let args = ["--autostart", "ssh://deploy:example-pw@192.0.2.10"].map(String::from);
        let old = format!("+0ms start unix=1 v0.9.30 args={args:?}\n");
        let new = format!(
            "+0ms start unix=1 v0.9.31 {}\n",
            startup_args(args.into_iter())
        );
        assert!(new.contains("--autostart") && new.contains("others=1"));
        assert!(!new.contains("example-pw") && !new.contains("192.0.2.10"));
        assert!(logs_raw_args(old.as_bytes()));
        assert!(!logs_raw_args(new.as_bytes()));
    }

    #[cfg(unix)]
    #[test]
    fn homebrew_dirs_are_appended_once() {
        let path = |p: &str| with_homebrew_dirs(p.as_ref());
        let full = "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin";
        assert_eq!(path("/usr/bin:/bin"), full);
        assert_eq!(path(full), full);
        assert_eq!(
            path("/usr/local/bin:/usr/bin"),
            "/usr/local/bin:/usr/bin:/opt/homebrew/bin"
        );
    }

    #[test]
    fn only_a_login_start_with_the_marker_of_this_version_is_hidden() {
        let start =
            |args: &[&str], marker| hidden_start(args.iter().map(|a| a.to_string()), marker);
        let current = Some(env!("CARGO_PKG_VERSION"));
        assert_eq!(start(&["--autostart"], current), HiddenStart::Marker);
        assert_eq!(start(&["--autostart"], None), HiddenStart::No);
        assert_eq!(start(&[], current), HiddenStart::No);
        // The updater of an older version relaunches with that version's `--autostart` and marker ("1" up to 0.9.38).
        assert_eq!(start(&["--autostart"], Some("1")), HiddenStart::No);
        assert_eq!(start(&["--autostart"], Some("0.9.0")), HiddenStart::No);
        assert_eq!(start(&["--minimized"], None), HiddenStart::Flag);
        assert_eq!(start(&["--autostart", "--tray"], None), HiddenStart::Flag);
    }

    #[test]
    fn a_relaunch_gets_the_program_name_but_no_arguments() {
        // The updater slices `args_os[1..]` and panics on an empty list.
        let env = relaunch_env();
        assert_eq!(env.args_os.len(), 1);
        assert_eq!(env.args_os[0], std::env::args_os().next().unwrap());
        // Tauri registers its own Env later and must keep this one.
        let app = tauri::test::mock_builder()
            .manage(env)
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        assert_eq!(app.env().args_os.len(), 1);
    }

    #[test]
    fn external_update_marker_detection() {
        let dir = std::env::temp_dir().join(format!("xaxa-marker-{}", uuid::Uuid::new_v4()));
        let marker = dir.join("package-manager");
        assert!(!updates_managed_externally_at(&marker));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&marker, "pacman\n").unwrap();
        assert_eq!(
            updates_managed_externally_at(&marker),
            cfg!(target_os = "linux")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    fn rss_anon_kb() -> u64 {
        let status = std::fs::read_to_string("/proc/self/status").unwrap();
        status
            .lines()
            .find_map(|line| line.strip_prefix("RssAnon:"))
            .and_then(|value| value.trim().trim_end_matches("kB").trim().parse().ok())
            .unwrap()
    }

    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    #[test]
    #[ignore = "measures /proc/self/status RssAnon; run alone with --ignored --test-threads=1"]
    fn trim_heap_returns_freed_arena_pages() {
        // Interleave live pins with 64 KiB holes: freeing the holes leaves them in the heap
        // (not at the top), so only an explicit trim returns the pages to the OS.
        let mut live = Vec::with_capacity(512);
        let mut holes = Vec::with_capacity(512);
        for i in 0..512 {
            live.push(vec![1u8; 1024]);
            holes.push(vec![(i % 251) as u8; 64 * 1024]);
        }
        drop(holes);
        let before = rss_anon_kb();
        crate::trim_heap();
        let after = rss_anon_kb();
        assert!(
            before.saturating_sub(after) >= 8 * 1024,
            "trim_heap released {} KiB of RssAnon",
            before.saturating_sub(after)
        );
        std::hint::black_box(live);
    }

    /// What session threads free must not stay resident once per thread.
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    #[test]
    #[ignore = "measures /proc/self/status RssAnon; run alone with --ignored --test-threads=1"]
    fn trim_heap_leaves_no_frame_buffer_per_thread() {
        const FRAME: usize = 1280 * 720 * 4;
        crate::limit_heap_arenas();
        // The first freed frame moves later ones from mmap into the arenas
        drop(std::hint::black_box(vec![1u8; FRAME]));
        let before = rss_anon_kb();
        let step = std::sync::Barrier::new(9);
        let kept = std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    drop(std::hint::black_box(vec![1u8; FRAME]));
                    step.wait();
                    step.wait();
                });
            }
            step.wait();
            crate::trim_heap();
            let kept = rss_anon_kb().saturating_sub(before);
            step.wait();
            kept
        });
        assert!(kept < 16 * 1024, "{kept} KiB kept");
    }

    #[test]
    fn update_management_kinds() {
        assert_eq!(update_management(false, false, false, false, false), None);
        assert_eq!(
            update_management(false, false, false, true, false),
            Some("package")
        );
        // Portable mode and the pacman marker win over the generic Linux package guess
        assert_eq!(
            update_management(false, true, false, true, false),
            Some("external")
        );
        assert_eq!(
            update_management(false, false, true, true, false),
            Some("external")
        );
        assert_eq!(
            update_management(false, true, false, false, false),
            Some("external")
        );
        assert_eq!(
            update_management(true, false, false, false, false),
            Some("store")
        );
        // With its repository set up, apt/dnf/zypper update the package; an AppImage next to it still updates itself
        assert_eq!(
            update_management(false, false, false, true, true),
            Some("external")
        );
        assert_eq!(update_management(false, false, false, false, true), None);
    }

    #[test]
    fn disabled_linux_repositories_do_not_count() {
        assert!(linux_repo_enabled("Types: deb\nSuites: stable\n"));
        assert!(linux_repo_enabled(
            "[xaxa-terminal]\nenabled=1\ngpgcheck=1\n"
        ));
        // Written by Ubuntu's release upgrader, and by dnf/zypper when a repository is turned off
        assert!(!linux_repo_enabled("Enabled: no\nTypes: deb\n"));
        assert!(!linux_repo_enabled("[xaxa-terminal]\nenabled = 0\n"));
    }
}
