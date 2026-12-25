//! Local shell terminals (portable-pty: Linux pty / Windows ConPTY).
use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime};

use crate::term::{self, TermHandle, Terminals};
use crate::types::CmdResult;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ShellInfo {
    /// The webview selects the shell by this; for most shells it is the path itself (old session records match by path)
    pub id: String,
    pub name: String,
    pub path: String,
    /// Comes only from detection; the webview cannot send arguments (e.g. WSL: -d <distro>)
    pub args: Vec<String>,
}

fn shell_info(path: &Path) -> ShellInfo {
    let name = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.display().to_string());
    let path = path.display().to_string();
    ShellInfo {
        id: path.clone(),
        name,
        path,
        args: Vec::new(),
    }
}

/// Detection is not repeated on every terminal open (on Windows it runs wsl.exe); the list is refreshed by local_shells.
static SHELLS: Mutex<Option<Vec<ShellInfo>>> = Mutex::new(None);

/// The shell list (detected now if `fresh` or not cached yet) and whether this call detected it.
/// The lock is held during detection: concurrent callers (local_shells, local_open) run one detection at a time,
/// so a slow earlier run cannot overwrite a newer result.
fn shells(fresh: bool) -> (Vec<ShellInfo>, bool) {
    let mut cache = SHELLS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if !fresh && let Some(cached) = cache.as_ref() {
        return (cached.clone(), false);
    }
    let detected = detect_shells();
    *cache = Some(detected.clone());
    (detected, true)
}

/// The wsl.exe of a detected WSL distro `name`, or None (matched case-insensitively; refreshes once on miss
/// so a startup `wsl -l` timeout does not break WSL git commands for the rest of the session).
pub(crate) fn wsl_exe(name: &str) -> Option<String> {
    let find = |list: Vec<ShellInfo>| {
        list.into_iter()
            .find(|s| {
                s.id.strip_prefix("wsl:")
                    .is_some_and(|n| n.eq_ignore_ascii_case(name))
            })
            .map(|s| s.path)
    };
    let (list, detected) = shells(false);
    find(list).or_else(|| if detected { None } else { find(shells(true).0) })
}

/// The name of a detected WSL distro, matched without case (refreshes once on cache miss).
fn detected_distro(name: &str) -> Option<String> {
    let find = |list: Vec<ShellInfo>| {
        list.into_iter().find_map(|s| {
            s.id.strip_prefix("wsl:")
                .filter(|n| n.eq_ignore_ascii_case(name))
                .map(str::to_owned)
        })
    };
    let (list, detected) = shells(false);
    find(list).or_else(|| if detected { None } else { find(shells(true).0) })
}

/// A shell missing from the cache (e.g. WSL distros whose `wsl -l` timed out at login) gets one fresh detection
/// before it is rejected, so a restored WSL tab does not fail for the whole run.
fn find_shell(
    id: &str,
    cached: Vec<ShellInfo>,
    refresh: impl FnOnce() -> Vec<ShellInfo>,
) -> Option<ShellInfo> {
    let find = |shells: Vec<ShellInfo>| shells.into_iter().find(|i| i.id == id);
    find(cached).or_else(|| find(refresh()))
}

/// /etc/shells may also contain entries that are not shells (tmux, screen, git-shell...).
#[cfg(unix)]
fn is_login_shell(path: &Path) -> bool {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    !matches!(
        name,
        "" | "tmux" | "screen" | "git-shell" | "nologin" | "false"
    )
}

#[cfg(unix)]
fn detect_shells() -> Vec<ShellInfo> {
    let etc = std::fs::read_to_string("/etc/shells").unwrap_or_default();
    unix_shells(std::env::var("SHELL").ok(), &etc)
}

/// $SHELL first, then /etc/shells order; only existing shells with absolute paths.
#[cfg(unix)]
fn unix_shells(env_shell: Option<String>, etc_shells: &str) -> Vec<ShellInfo> {
    let candidates = env_shell
        .into_iter()
        .chain(etc_shells.lines().map(|l| l.trim().to_string()))
        .filter(|l| l.starts_with('/') && is_login_shell(Path::new(l)));

    // Links such as /bin → /usr/bin must not show the same shell twice.
    let mut seen = Vec::new();
    let mut shells = Vec::new();
    for c in candidates {
        let Ok(real) = std::fs::canonicalize(&c) else {
            continue;
        };
        if real.is_file() && !seen.contains(&real) {
            seen.push(real);
            shells.push(shell_info(Path::new(&c)));
        }
    }
    // /etc/shells missing/empty and $SHELL unset (minimal systems, containers): a POSIX shell always exists.
    if shells.is_empty() && Path::new("/bin/sh").is_file() {
        shells.push(shell_info(Path::new("/bin/sh")));
    }
    shells
}

#[cfg(windows)]
fn detect_shells() -> Vec<ShellInfo> {
    let var = |k: &str| std::env::var_os(k).map(PathBuf::from);
    let system_root = var("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    let path_var = std::env::var_os("PATH");
    let program_files: Vec<PathBuf> = ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"]
        .iter()
        .filter_map(|k| var(k))
        .collect();
    let wsl = system_root.join("System32").join("wsl.exe");
    let wsl_distros = if wsl.is_file() {
        wsl_distros(&wsl)
    } else {
        Vec::new()
    };
    windows_shells(&WinEnv {
        system_root: &system_root,
        path_var: path_var.as_deref(),
        program_files: &program_files,
        local_app_data: var("LOCALAPPDATA").as_deref(),
        user_profile: var("USERPROFILE").as_deref(),
        wsl_distros: &wsl_distros,
    })
}

/// Inputs for Windows detection: environment variables and the WSL distro list come from outside, so tests run on every platform.
#[cfg(any(windows, test))]
struct WinEnv<'a> {
    system_root: &'a Path,
    path_var: Option<&'a std::ffi::OsStr>,
    program_files: &'a [PathBuf],
    local_app_data: Option<&'a Path>,
    user_profile: Option<&'a Path>,
    wsl_distros: &'a [String],
}

/// Order: PowerShell 7, Windows PowerShell, cmd, Git Bash, WSL distros; only those that exist.
#[cfg(any(windows, test))]
fn windows_shells(env: &WinEnv) -> Vec<ShellInfo> {
    let sys32 = env.system_root.join("System32");
    let mut shells: Vec<ShellInfo> = find_pwsh(env)
        .into_iter()
        .chain([
            sys32
                .join("WindowsPowerShell")
                .join("v1.0")
                .join("powershell.exe"),
            sys32.join("cmd.exe"),
        ])
        .filter(|p| p.is_file())
        .map(|p| shell_info(&p))
        .collect();

    // Git for Windows: bin\bash.exe sets up the environment (PATH, HOME) and starts MSYS bash
    let git_roots = env
        .program_files
        .iter()
        .cloned()
        .chain(env.local_app_data.map(|d| d.join("Programs")));
    if let Some(bash) = git_roots
        .map(|r| r.join("Git").join("bin").join("bash.exe"))
        .find(|p| p.is_file())
    {
        let path = bash.display().to_string();
        shells.push(ShellInfo {
            id: path.clone(),
            name: "Git Bash".into(),
            path,
            args: vec!["--login".into(), "-i".into()],
        });
    }

    let wsl = sys32.join("wsl.exe");
    if wsl.is_file() {
        if env.wsl_distros.is_empty() {
            shells.push(shell_info(&wsl));
        }
        let path = wsl.display().to_string();
        for name in env.wsl_distros {
            shells.push(ShellInfo {
                id: format!("wsl:{name}"),
                name: name.clone(),
                path: path.clone(),
                args: wsl_args(name, "~"),
            });
        }
    }
    shells
}

/// Distro name and folder as separate arguments: names with spaces or special characters do not break the command line.
fn wsl_args(distro: &str, cwd: &str) -> Vec<String> {
    vec!["-d".into(), distro.into(), "--cd".into(), cwd.into()]
}

/// The first pwsh.exe in PATH; otherwise the install locations Windows Terminal also checks (highest version in Program Files, scoop, dotnet tool).
#[cfg(any(windows, test))]
fn find_pwsh(env: &WinEnv) -> Option<PathBuf> {
    let on_path = std::env::split_paths(env.path_var.unwrap_or_default())
        // Relative PATH entries ("", ".") would accept a pwsh.exe in the working folder as a shell.
        .filter(|d| d.is_absolute())
        .map(|d| d.join("pwsh.exe"))
        .find(|p| p.is_file());
    if on_path.is_some() {
        return on_path;
    }
    let mut installed: Vec<(u32, PathBuf)> = env
        .program_files
        .iter()
        .filter_map(|pf| std::fs::read_dir(pf.join("PowerShell")).ok())
        .flatten()
        .flatten()
        // Stable versions only ("7"); "7-preview" is skipped
        .filter_map(|e| {
            Some((
                e.file_name().to_str()?.parse::<u32>().ok()?,
                e.path().join("pwsh.exe"),
            ))
        })
        .filter(|(_, p)| p.is_file())
        .collect();
    installed.sort_by_key(|(v, _)| std::cmp::Reverse(*v));
    let user = env.user_profile.into_iter().flat_map(|u| {
        [
            u.join("scoop").join("shims").join("pwsh.exe"),
            u.join(".dotnet").join("tools").join("pwsh.exe"),
        ]
    });
    installed
        .into_iter()
        .map(|(_, p)| p)
        .chain(user)
        .find(|p| p.is_file())
}

/// wsl.exe's own output as text when it is UTF-16LE (some high byte is zero); None for anything else.
pub(crate) fn utf16_text(out: &[u8]) -> Option<String> {
    (out.len().is_multiple_of(2) && out.iter().skip(1).step_by(2).any(|&b| b == 0)).then(|| {
        let units: Vec<u16> = out
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes(*c))
            .collect();
        String::from_utf16_lossy(&units)
    })
}

/// `wsl -l -q` output: UTF-16LE (usually without BOM); UTF-8 if WSL_UTF8 is set. Docker/Rancher internal distros are hidden.
#[cfg(any(windows, test))]
fn parse_wsl_list(out: &[u8]) -> Vec<String> {
    let text = utf16_text(out).unwrap_or_else(|| String::from_utf8_lossy(out).into_owned());
    text.lines()
        .map(|l| l.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}' || c == '\0'))
        .filter(|l| {
            !l.is_empty() && !l.starts_with("docker-desktop") && !l.starts_with("rancher-desktop")
        })
        .map(str::to_owned)
        .collect()
}

/// Without WSL installed, wsl.exe prints help text and exits with an error code: empty list. If it hangs, it is abandoned
/// after 10 s (runs off the main thread; at Windows login the WSL service can take several seconds to answer).
#[cfg(windows)]
fn wsl_distros(wsl: &Path) -> Vec<String> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let Ok(mut child) = Command::new(wsl)
        .args(["-l", "-q"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
    else {
        return Vec::new();
    };
    let Some(mut out) = child.stdout.take() else {
        return Vec::new();
    };
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = out.read_to_end(&mut buf);
        buf
    });
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(50))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Vec::new();
            }
        }
    };
    let out = reader.join().unwrap_or_default();
    if status.success() {
        parse_wsl_list(&out)
    } else {
        Vec::new()
    }
}

#[tauri::command]
pub async fn local_shells() -> CmdResult<Vec<ShellInfo>> {
    tokio::task::spawn_blocking(|| shells(true).0)
        .await
        .map_err(|e| e.to_string())
}

/// This machine's name, to tell a local shell's OSC 7 report from one sent by ssh run inside the pane ("" if unknown).
/// Windows: COMPUTERNAME, the NetBIOS name (the DNS host name cut to 15 characters).
#[tauri::command]
pub async fn local_hostname() -> CmdResult<String> {
    tokio::task::spawn_blocking(|| {
        let name = if cfg!(windows) {
            std::env::var("COMPUTERNAME").ok()
        } else if cfg!(target_os = "linux") {
            std::fs::read_to_string("/proc/sys/kernel/hostname").ok()
        } else {
            std::process::Command::new("hostname")
                .output()
                .ok()
                .and_then(|o| String::from_utf8(o.stdout).ok())
        };
        name.unwrap_or_default().trim().to_owned()
    })
    .await
    .map_err(|e| e.to_string())
}

/// A folder picked or dropped in the OS, as a shell opens it: a WSL distro's folder becomes that distro and its
/// Linux path, anything else stays a host path.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FolderTarget {
    pub distro: Option<String>,
    pub path: String,
    /// On a fixed local drive, which WSL mounts under /mnt (a network or removable drive is not mounted there)
    pub fixed_drive: bool,
}

/// `\\wsl.localhost\<distro>\rest`, `\\wsl$\<distro>\rest` (also as `\\?\UNC\…`) → the distro and `/rest`.
fn wsl_unc(path: &str) -> Option<(String, String)> {
    let p = path.replace('/', "\\");
    let p = match p.get(..8) {
        Some(head) if head.eq_ignore_ascii_case(r"\\?\UNC\") => format!(r"\\{}", &p[8..]),
        _ => p,
    };
    let rest = p.strip_prefix(r"\\")?;
    let (server, rest) = rest.split_once('\\')?;
    if !server.eq_ignore_ascii_case("wsl.localhost") && !server.eq_ignore_ascii_case("wsl$") {
        return None;
    }
    let (distro, rest) = rest.split_once('\\').unwrap_or((rest, ""));
    if matches!(distro, "" | "." | "..") || distro.chars().any(char::is_control) {
        return None;
    }
    let parts: Vec<&str> = rest.split('\\').filter(|s| !s.is_empty()).collect();
    Some((distro.to_owned(), format!("/{}", parts.join("/"))))
}

/// The drive of a drive path (`L:` of `L:`, `L:\x` or `L:/x`); None for a drive-relative `L:x` or any other path.
#[cfg_attr(not(windows), allow(dead_code))]
fn drive_prefix(path: &str) -> Option<&str> {
    let b = path.as_bytes();
    (b.len() >= 2
        && b[0].is_ascii_alphabetic()
        && b[1] == b':'
        && b.get(2).is_none_or(|c| matches!(c, b'\\' | b'/')))
    .then(|| &path[..2])
}

/// A mapped network drive (`L:\x` with L: → `\\server\share`) as its UNC path; only the mapping is read, the share
/// itself is not touched. None for a local drive or any other path.
#[cfg(windows)]
fn mapped_drive(path: &str) -> Option<String> {
    use windows::Win32::Foundation::NO_ERROR;
    use windows::Win32::NetworkManagement::WNet::WNetGetConnectionW;
    use windows::core::{PCWSTR, PWSTR};

    let drive = drive_prefix(path)?;
    let local: Vec<u16> = drive.encode_utf16().chain([0]).collect();
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    // SAFETY: both buffers are NUL-terminated / sized as passed; the call writes at most `len` units.
    let err = unsafe {
        WNetGetConnectionW(
            PCWSTR(local.as_ptr()),
            Some(PWSTR(buf.as_mut_ptr())),
            &mut len,
        )
    };
    // ERROR_NOT_CONNECTED: a local drive. Any other failure keeps the drive path, which a Windows shell still opens.
    if err != NO_ERROR {
        return None;
    }
    let n = buf.iter().position(|&c| c == 0)?;
    Some(format!(
        "{}{}",
        String::from_utf16(&buf[..n]).ok()?,
        &path[2..]
    ))
}

#[cfg(not(windows))]
fn mapped_drive(_: &str) -> Option<String> {
    None
}

/// Whether a drive path is on a fixed local drive (only the drive type is read, not the folder).
#[cfg(windows)]
fn fixed_drive(path: &str) -> bool {
    use windows::Win32::Storage::FileSystem::GetDriveTypeW;
    use windows::core::PCWSTR;
    /// DRIVE_FIXED (Win32_System_WindowsProgramming, a feature not enabled for this one constant)
    const DRIVE_FIXED: u32 = 3;

    let Some(drive) = drive_prefix(path) else {
        return false;
    };
    let root: Vec<u16> = drive
        .encode_utf16()
        .chain("\\".encode_utf16())
        .chain([0])
        .collect();
    // SAFETY: `root` is a NUL-terminated UTF-16 string that outlives the call.
    unsafe { GetDriveTypeW(PCWSTR(root.as_ptr())) == DRIVE_FIXED }
}

#[cfg(not(windows))]
fn fixed_drive(_: &str) -> bool {
    false
}

/// The target of a folder picked or dropped in the OS. It must be an existing folder. A UNC path that is not WSL is
/// rejected before any file access (it would leak NTLM credentials), the same check as a terminal's start folder; a
/// mapped network drive keeps its drive path, so checking the folder reaches the share, as a Windows shell started
/// there would. A WSL folder of a distro that is not detected is not touched: it is returned as is, and the webview
/// says the distro is unknown.
fn folder_target(path: String) -> CmdResult<FolderTarget> {
    let (distro, path) = match mapped_drive(&path)
        .and_then(|unc| wsl_unc(&unc))
        .or_else(|| wsl_unc(&path))
    {
        Some((d, p)) => (Some(d), p),
        None => (None, path),
    };
    let dir = crate::git::host_path(&path, distro.as_deref()).ok_or("err.local.cwd")?;
    let distro = match distro {
        // The detected name: a UNC path may spell it in another case
        Some(d) => match detected_distro(&d) {
            Some(name) => Some(name),
            None => {
                return Ok(FolderTarget {
                    distro: Some(d),
                    path,
                    fixed_drive: false,
                });
            }
        },
        None => None,
    };
    if !dir.is_dir() {
        return Err("err.local.cwd".into());
    }
    let fixed_drive = distro.is_none() && fixed_drive(&path);
    Ok(FolderTarget {
        distro,
        path,
        fixed_drive,
    })
}

#[tauri::command]
pub async fn local_folder_target(path: String) -> CmdResult<FolderTarget> {
    tokio::task::spawn_blocking(move || folder_target(path))
        .await
        .map_err(|e| e.to_string())?
}

struct LocalTerm {
    /// Released when the child process exits (on Windows this closes ConPTY and gives the reader EOF).
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    /// Bounded channel to a dedicated writer thread: never blocks the tokio worker.
    write_tx: Mutex<Option<std::sync::mpsc::SyncSender<Vec<u8>>>>,
    /// None once the process has exited and been reaped (so no signal goes to a reused PID).
    killer: Arc<Mutex<Option<Box<dyn ChildKiller + Send + Sync>>>>,
    /// Unix only: for SIGKILL to a shell that ignores SIGHUP (on Windows kill is already TerminateProcess).
    #[cfg_attr(not(unix), allow(dead_code))]
    pid: Option<u32>,
    /// Windows WSL shells: (wsl.exe path, distro name; empty = default distro); used for resource accounting.
    wsl: Option<(String, String)>,
    #[cfg(windows)]
    job: Option<Arc<crate::stats::TermJob>>,
    /// Dropping it ends the reader, which holds the PTY open too (on Windows closing ConPTY ends it).
    #[cfg(unix)]
    reading: Mutex<Option<std::io::PipeWriter>>,
}

impl LocalTerm {
    /// Closing ConPTY waits for its programs to exit (before Windows 11 24H2) and needs its output read meanwhile:
    /// never done while holding the lock, on the main thread or on the thread that takes the output.
    fn release_master(&self) {
        let master = self.master.lock().ok().and_then(|mut m| m.take());
        #[cfg(windows)]
        std::thread::spawn(move || drop(master));
        #[cfg(not(windows))]
        drop(master);
    }

    /// The PTY hangs up for programs that outlived the shell, as in any other terminal, instead of being read forever.
    #[cfg(unix)]
    fn stop_reading(&self) {
        if let Ok(mut reading) = self.reading.lock() {
            reading.take();
        }
    }
}

/// Reads the PTY until it closes or the other end of `stop` is dropped.
#[cfg(unix)]
struct PtyReader {
    pty: std::fs::File,
    stop: std::io::PipeReader,
}

#[cfg(unix)]
impl Read for PtyReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        use std::os::fd::AsRawFd;
        let wait = |fd, events| libc::pollfd {
            fd,
            events,
            revents: 0,
        };
        let mut fds = [
            wait(self.pty.as_raw_fd(), libc::POLLIN),
            wait(self.stop.as_raw_fd(), libc::POLLIN),
        ];
        // SAFETY: both descriptors are open and `fds` holds two entries.
        if unsafe { libc::poll(fds.as_mut_ptr(), 2, -1) } < 0 {
            return Err(std::io::Error::last_os_error());
        }
        if fds[1].revents != 0 {
            return Ok(0);
        }
        self.pty.read(buf)
    }
}

#[cfg(unix)]
type PtyEnds = (Box<dyn Read + Send>, Box<dyn Write + Send>);

/// Plain descriptors: portable-pty's own writer types a newline and an end-of-file character when it is dropped, so
/// closing a tab would run a half-typed command or answer a waiting prompt.
#[cfg(unix)]
fn pty_ends(master: &dyn MasterPty, stop: std::io::PipeReader) -> std::io::Result<PtyEnds> {
    use std::os::fd::BorrowedFd;
    let fd = master.as_raw_fd().ok_or(std::io::ErrorKind::Unsupported)?;
    // SAFETY: `master` keeps the descriptor open for the whole call.
    let fd = unsafe { BorrowedFd::borrow_raw(fd) };
    let pty = std::fs::File::from(fd.try_clone_to_owned()?);
    let writer = std::fs::File::from(fd.try_clone_to_owned()?);
    Ok((Box::new(PtyReader { pty, stop }), Box::new(writer)))
}

impl TermHandle for LocalTerm {
    fn pid(&self) -> Option<u32> {
        // Only return the PID while the child has not been reaped (prevents inspecting a reused PID).
        let alive = self.killer.lock().ok().is_some_and(|k| k.is_some());
        if alive { self.pid } else { None }
    }

    #[cfg(windows)]
    fn job(&self) -> Option<Arc<crate::stats::TermJob>> {
        self.job.clone()
    }

    fn wsl(&self) -> Option<(String, String)> {
        self.wsl.clone()
    }

    fn write(&self, data: &[u8]) -> CmdResult<()> {
        let tx = self.write_tx.lock().map_err(|_| "err.term.lock")?;
        let Some(tx) = tx.as_ref() else {
            return Err("err.term.closed".into());
        };
        match tx.try_send(data.to_vec()) {
            Ok(()) => Ok(()),
            Err(std::sync::mpsc::TrySendError::Full(_)) => Err("err.term.busy".into()),
            Err(std::sync::mpsc::TrySendError::Disconnected(_)) => Err("err.term.closed".into()),
        }
    }

    fn resize(&self, cols: u16, rows: u16) -> CmdResult<()> {
        let master = self.master.lock().map_err(|_| "err.term.lock")?;
        match master.as_ref() {
            Some(m) => m
                .resize(PtySize {
                    rows,
                    cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|e| crate::err!("err.term.resize", error = e)),
            None => Ok(()),
        }
    }

    fn close(&self) {
        if let Ok(mut tx) = self.write_tx.lock() {
            tx.take();
        }
        // The PTY is released immediately: the kernel sends SIGHUP to the foreground process group (on Windows ConPTY closes).
        self.release_master();
        #[cfg(unix)]
        self.stop_reading();
        if let Ok(mut killer) = self.killer.lock()
            && let Some(k) = killer.as_mut()
        {
            // An error is expected if the process already exited; the result comes from the waiter thread.
            let _ = k.kill();
        }
        // A shell that ignores SIGHUP (trap '' HUP) or background child processes must not be left orphaned.
        // shortcut: on app exit the 2 s SIGKILL thread dies with the process; only SIGHUP is sent.
        #[cfg(unix)]
        if let Some(pid) = self.pid {
            let killer = self.killer.clone();
            std::thread::spawn(move || {
                let pgrp = format!("-{pid}");
                // While the lock is held the waiter cannot release the killer; if Some, the PID is still ours (not reused).
                let signal = |args: &[&str]| {
                    if let Ok(k) = killer.lock()
                        && k.is_some()
                    {
                        let _ = std::process::Command::new(kill_program())
                            .args(args)
                            .stdout(std::process::Stdio::null())
                            .stderr(std::process::Stdio::null())
                            .status();
                    }
                };
                signal(&["-HUP", "--", &pgrp]);
                std::thread::sleep(std::time::Duration::from_secs(2));
                signal(&["-KILL", "--", &pgrp, &pid.to_string()]);
            });
        }
    }
}

/// Systems like NixOS/Guix have no /bin/kill; then the kill in PATH is used.
#[cfg(unix)]
fn kill_program() -> &'static str {
    ["/bin/kill", "/usr/bin/kill"]
        .into_iter()
        .find(|p| Path::new(p).is_file())
        .unwrap_or("kill")
}

/// Shell arguments and process folder (None: home). The folder comes from terminal output (a restored OSC 7 report),
/// so it must be a plain absolute local path (no UNC or device path: opening one leaks NTLM credentials) and an
/// existing folder. A WSL folder is a Linux path: wsl.exe gets it with --cd (a missing one would leave the shell in `/`
/// with exit code 0, so it is checked here through the Windows path) and the Windows process starts in the home folder.
fn start_args(
    shell: &ShellInfo,
    cwd: Option<String>,
    is_dir: impl Fn(&Path) -> bool,
) -> CmdResult<(Vec<String>, Option<PathBuf>)> {
    let Some(c) = cwd else {
        return Ok((shell.args.clone(), None));
    };
    let distro = shell.id.strip_prefix("wsl:");
    let dir = crate::git::host_path(&c, distro)
        .filter(|d| is_dir(d))
        .ok_or("err.local.cwd")?;
    Ok(match distro {
        Some(d) => (wsl_args(d, &c), None),
        None => (shell.args.clone(), Some(dir)),
    })
}

/// bash: report the folder as OSC 7 (file://host/path) and prompt start as OSC 133;A before every prompt,
/// in the same format as the opt-in hook in src/lib/shell.ts (`%`, space and control characters percent-encoded,
/// other bytes raw UTF-8). Safe under `set -u` (`nounset`). The exit status is saved before the function is
/// (re)defined and returned from it, so later PROMPT_COMMAND parts and PS1 still see the user's `$?`.
const BASH_OSC7: &str = r#"__xaxa_s=$?; __xaxa_osc7(){ local r=${__xaxa_s-$?} p=$PWD o= c; unset __xaxa_s; while [ -n "$p" ]; do c=${p:0:1}; p=${p:1}; case $c in %|' '|[[:cntrl:]]) printf -v c '%%%02X' "'$c";; esac; o=$o$c; done; printf '\033]7;file://%s%s\007\033]133;A\007' "${HOSTNAME:-}" "$o"; return $r; }; __xaxa_osc7"#;

/// cmd.exe: OSC 9;9 (Windows Terminal's folder report) + OSC 133;A with the current folder, then `$P$G`.
const CMD_PROMPT: &str = r"$e]9;9;$P$e\$e]133;A$e\$P$G";

/// Fedora/RHEL /etc/bashrc adds this window title hook only when PROMPT_COMMAND is empty, so the injected hook
/// would switch it off; Linux bash then gets it from here. Safe under `set -u` even when HOSTNAME is unset.
const BASH_TITLE: &str = r#"__xaxa_h="${HOSTNAME:-}"; printf "\033]0;%s@%s:%s\007" "${USER:-}" "${__xaxa_h%%.*}" "${PWD/#${HOME:-}/\~}"; unset __xaxa_h"#;

/// Distro name for a WSL shell (`wsl:<distro>`), or an empty name for a plain wsl.exe (default distro).
fn wsl_distro(shell: &ShellInfo) -> Option<String> {
    if let Some(distro) = shell.id.strip_prefix("wsl:") {
        return Some(distro.to_owned());
    }
    let plain = shell.name.eq_ignore_ascii_case("wsl")
        || Path::new(&shell.path)
            .file_name()
            .is_some_and(|n| n.eq_ignore_ascii_case("wsl.exe"));
    plain.then(String::new)
}

/// Ensures `WSLENV` forwards `name` from Windows into WSL without path translation (`/u`).
/// An existing `NAME/w` (WSL→Win only) or `NAME/p` (path-mangled) entry is replaced/upgraded.
fn merge_wslenv_entry(existing: Option<String>, name: &str) -> String {
    let Some(w) = existing else {
        return format!("{name}/u");
    };
    if w.is_empty() {
        return format!("{name}/u");
    }
    let prefix = format!("{name}/");
    let mut has_ok = false;
    let mut parts: Vec<String> = Vec::new();
    for entry in w.split(':').filter(|e| !e.is_empty()) {
        if let Some(flags) = entry.strip_prefix(&prefix) {
            // /u forwards Win->WSL; reject /p and /l which mangle values as paths/lists.
            if flags.contains('u') && !flags.contains('p') && !flags.contains('l') {
                has_ok = true;
                parts.push(entry.to_owned());
            }
            // Otherwise drop incompatible flags and replace with /u below.
        } else if entry == name {
            // Bare entry forwards both ways unmodified.
            has_ok = true;
            parts.push(entry.to_owned());
        } else {
            parts.push(entry.to_owned());
        }
    }
    if !has_ok {
        parts.push(format!("{name}/u"));
    }
    parts.join(":")
}

fn merge_wslenv_prompt_command(existing: Option<String>) -> String {
    merge_wslenv_entry(existing, "PROMPT_COMMAND")
}

/// Environment that makes the shell report its folder at every prompt, without touching user files. `parent` reads the
/// environment the shell would inherit. A ~/.bashrc that assigns PROMPT_COMMAND (instead of extending it) drops the hook.
fn cwd_report_env(
    shell: &ShellInfo,
    parent: impl Fn(&str) -> Option<String>,
) -> Vec<(&'static str, String)> {
    let prompt_command = |linux: bool| match parent("PROMPT_COMMAND") {
        Some(p) if p.contains("__xaxa_osc7") => p,
        Some(p) if !p.trim().is_empty() => format!("{BASH_OSC7}\n{p}"),
        _ if linux => format!("{BASH_OSC7}\n{BASH_TITLE}"),
        _ => BASH_OSC7.into(),
    };
    // wsl.exe passes Windows variables listed in WSLENV (`:`-separated, case-sensitive names) into the distro;
    // `/u`: only from Windows into WSL, unchanged (no path translation).
    if wsl_distro(shell).is_some() {
        let wslenv = merge_wslenv_prompt_command(parent("WSLENV"));
        return vec![("PROMPT_COMMAND", prompt_command(true)), ("WSLENV", wslenv)];
    }
    match shell.name.as_str() {
        "bash" => vec![("PROMPT_COMMAND", prompt_command(cfg!(target_os = "linux")))],
        "Git Bash" => vec![("PROMPT_COMMAND", prompt_command(false))],
        n if n.eq_ignore_ascii_case("cmd") && parent("PROMPT").is_none() => {
            vec![("PROMPT", CMD_PROMPT.into())]
        }
        // fish 4 reports OSC 7 by itself; zsh/fish/pwsh shell integration is applied in `apply_shell_integration`.
        _ => Vec::new(),
    }
}

/// Creates a small owner-only wrapper directory for zsh (`ZDOTDIR`) that delegates to the user's real rc files
/// and registers a `precmd`/`preexec` hook emitting OSC 7 + OSC 133;A/C.
#[cfg(unix)]
fn zsh_integration_dir() -> Option<PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
    static ZSH_INIT_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = ZSH_INIT_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let uid = unsafe { libc::geteuid() };
    let dir = std::env::temp_dir().join(format!("xaxa-zsh-init-{uid}"));
    if !dir.is_dir() {
        let _ = std::fs::DirBuilder::new().mode(0o700).create(&dir);
    }
    let meta = std::fs::symlink_metadata(&dir).ok()?;
    // Verify directory is not a symlink, owned by current euid, and not group/world writable/accessible.
    if !meta.is_dir()
        || meta.file_type().is_symlink()
        || meta.uid() != uid
        || (meta.mode() & 0o077) != 0
    {
        return None;
    }
    // A ~/.zshenv that moves ZDOTDIR (XDG layout) decides where the other rc files live: keep its value, since a
    // prefix assignment (`ZDOTDIR=… source`) would be rolled back after the source and lose it.
    let zshenv = r#"__xaxa_orig_zdotdir="${__XAXA_ORIG_ZDOTDIR:-$HOME}"
if [ -r "$__xaxa_orig_zdotdir/.zshenv" ]; then
  __xaxa_wrap_zdotdir="$ZDOTDIR"
  ZDOTDIR="$__xaxa_orig_zdotdir"
  builtin source "$__xaxa_orig_zdotdir/.zshenv"
  __XAXA_ORIG_ZDOTDIR="${ZDOTDIR:-$HOME}"
  ZDOTDIR="$__xaxa_wrap_zdotdir"
  unset __xaxa_wrap_zdotdir
fi
"#;
    let zprofile = r#"__xaxa_orig_zdotdir="${__XAXA_ORIG_ZDOTDIR:-$HOME}"
if [ -r "$__xaxa_orig_zdotdir/.zprofile" ]; then
  ZDOTDIR="$__xaxa_orig_zdotdir" builtin source "$__xaxa_orig_zdotdir/.zprofile"
fi
"#;
    // macOS's /etc/zshrc has already put HISTFILE in the wrapper folder: it goes back to the user's own folder.
    let zshrc = r#"__xaxa_orig_zdotdir="${__XAXA_ORIG_ZDOTDIR:-$HOME}"
case "${HISTFILE:-}" in
  "$ZDOTDIR"/*) HISTFILE="$__xaxa_orig_zdotdir/${HISTFILE##*/}" ;;
esac
ZDOTDIR="$__xaxa_orig_zdotdir"
unset __XAXA_ORIG_ZDOTDIR
if [ -r "$ZDOTDIR/.zshrc" ]; then
  builtin source "$ZDOTDIR/.zshrc"
fi
autoload -Uz add-zsh-hook 2>/dev/null
__xaxa_osc7_precmd() {
  local r=$?
  emulate -L zsh
  local p=$PWD o= c
  while [ -n "$p" ]; do
    c=${p[1]}
    p=${p[2,-1]}
    case $c in
      %|' '|[[:cntrl:]]) printf -v c '%%%02X' "'$c" ;;
    esac
    o=$o$c
  done
  printf '\033]7;file://%s%s\007\033]133;A\007' "${HOST:-}" "$o"
  return $r
}
__xaxa_osc133_preexec() {
  printf '\033]133;C\007'
}
add-zsh-hook precmd __xaxa_osc7_precmd 2>/dev/null
add-zsh-hook preexec __xaxa_osc133_preexec 2>/dev/null
"#;
    let zlogin = r#"__xaxa_orig_zdotdir="${__XAXA_ORIG_ZDOTDIR:-$HOME}"
if [ -r "$__xaxa_orig_zdotdir/.zlogin" ]; then
  ZDOTDIR="$__xaxa_orig_zdotdir" builtin source "$__xaxa_orig_zdotdir/.zlogin"
fi
"#;
    for (name, body) in [
        (".zshenv", zshenv),
        (".zprofile", zprofile),
        (".zshrc", zshrc),
        (".zlogin", zlogin),
    ] {
        let p = dir.join(name);
        if let Ok(fm) = std::fs::symlink_metadata(&p)
            && (fm.file_type().is_symlink() || fm.uid() != uid)
        {
            return None;
        }
        if std::fs::read_to_string(&p).ok().as_deref() != Some(body) {
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW)
                .open(&p)
                .ok()?;
            std::io::Write::write_all(&mut f, body.as_bytes()).ok()?;
        }
    }
    Some(dir)
}

/// Applies non-env-only shell integration (zsh ZDOTDIR wrapper, PowerShell prompt wrapper) without touching user files.
fn apply_shell_integration(shell: &ShellInfo, cmd: &mut CommandBuilder) {
    #[cfg(unix)]
    if shell.name == "zsh"
        && let Some(dir) = zsh_integration_dir()
    {
        if let Some(orig) = cmd
            .get_env("ZDOTDIR")
            .and_then(|v| v.to_str())
            .map(str::to_owned)
        {
            cmd.env("__XAXA_ORIG_ZDOTDIR", orig);
        }
        cmd.env("ZDOTDIR", dir);
    }
    #[cfg(windows)]
    if (shell.name.eq_ignore_ascii_case("pwsh") || shell.name.eq_ignore_ascii_case("powershell"))
        && shell.args.is_empty()
    {
        // Invokes the user's original prompt FIRST so $? / $LASTEXITCODE stay intact for Starship/Oh My Posh,
        // and only emits OSC 9;9 when on a FileSystem provider (never HKLM:\ or Env:\).
        let hook = r#"if (-not (Get-Variable -Name __xaxa_orig_prompt -Scope Global -ErrorAction SilentlyContinue)) { $global:__xaxa_orig_prompt = $function:prompt; function global:prompt { $out = if ($global:__xaxa_orig_prompt) { & $global:__xaxa_orig_prompt } else { "PS $($executionContext.SessionState.Path.CurrentLocation)$('>' * ($nestedPromptLevel + 1)) " }; $e=[char]27; $loc=Get-Location; if ($loc.Provider.Name -eq 'FileSystem') { [Console]::Write("$e]9;9;$($loc.ProviderPath)$e\") }; [Console]::Write("$e]133;A$e\"); $out } }"#;
        cmd.args(["-NoExit", "-Command", hook]);
    }
}

/// OS-level CWD fallback for local terminals whose shell has not reported OSC 7 / OSC 9;9 yet.
/// On Linux reads `/proc/<pid>/cwd` directly (zero external binaries spawned).
#[tauri::command]
pub async fn local_term_cwd(
    terms: tauri::State<'_, Terminals>,
    term_ids: Vec<String>,
) -> CmdResult<std::collections::HashMap<String, String>> {
    let pairs: Vec<(String, u32)> = term_ids
        .into_iter()
        .take(64)
        .filter_map(|id| terms.pid(&id).map(|pid| (id, pid)))
        .collect();
    if pairs.is_empty() {
        return Ok(std::collections::HashMap::new());
    }
    tokio::task::spawn_blocking(move || read_term_cwds(&pairs))
        .await
        .map_err(|e| e.to_string())
}

#[cfg(target_os = "linux")]
fn read_term_cwds(pairs: &[(String, u32)]) -> std::collections::HashMap<String, String> {
    let mut out = std::collections::HashMap::new();
    for (term_id, pid) in pairs {
        if let Ok(path) = std::fs::read_link(format!("/proc/{pid}/cwd"))
            && let Some(s) = path.to_str()
            && s.starts_with('/')
            && path.is_dir()
        {
            out.insert(term_id.clone(), s.to_owned());
        }
    }
    out
}

#[cfg(not(target_os = "linux"))]
fn read_term_cwds(_pairs: &[(String, u32)]) -> std::collections::HashMap<String, String> {
    std::collections::HashMap::new()
}

/// Checks which requested CLI agent binaries are available in PATH (read-only stat, never executes them).
#[tauri::command]
pub async fn local_detect_agents(binaries: Vec<String>) -> CmdResult<Vec<String>> {
    tokio::task::spawn_blocking(move || {
        detect_agents_in_path(&binaries, std::env::var_os("PATH").as_deref())
    })
    .await
    .map_err(|e| e.to_string())
}

pub(crate) fn detect_agents_in_path(
    binaries: &[String],
    path_var: Option<&std::ffi::OsStr>,
) -> Vec<String> {
    let Some(path_var) = path_var else {
        return Vec::new();
    };
    let mut seen_dirs = std::collections::HashSet::new();
    let dirs: Vec<(PathBuf, bool)> = std::env::split_paths(path_var)
        // Reject relative PATH entries ("", ".") so working-directory files are never detected as agents.
        .filter(|d| d.is_absolute() && d.is_dir())
        .filter(|d| seen_dirs.insert(d.clone()))
        .map(|d| {
            #[cfg(windows)]
            let is_sys32 = d
                .to_string_lossy()
                .to_ascii_lowercase()
                .ends_with(r"\system32");
            #[cfg(not(windows))]
            let is_sys32 = false;
            (d, is_sys32)
        })
        .collect();
    let mut found = Vec::new();
    for bin in binaries.iter().take(32) {
        let clean = bin.trim();
        if clean.is_empty()
            || clean == "."
            || clean == ".."
            || clean.len() > 64
            || !clean
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        {
            continue;
        }
        // Ignore bare `cmd` on Windows so Windows' cmd.exe never triggers a Command Code false positive.
        #[cfg(windows)]
        if clean.eq_ignore_ascii_case("cmd") {
            continue;
        }
        if binary_exists_in_dirs(clean, &dirs) {
            found.push(clean.to_owned());
        }
    }
    found
}

fn binary_exists_in_dirs(bin: &str, dirs: &[(PathBuf, bool)]) -> bool {
    #[cfg(windows)]
    let exts: &[&str] = &["exe", "cmd", "bat", "ps1"];
    for (dir, _is_sys32) in dirs {
        #[cfg(windows)]
        {
            if *_is_sys32 && bin.eq_ignore_ascii_case("cmd") {
                continue;
            }
            for ext in exts {
                if dir.join(format!("{bin}.{ext}")).is_file() {
                    return true;
                }
            }
            if dir.join(bin).is_file() {
                return true;
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let p = dir.join(bin);
            if let Ok(meta) = std::fs::metadata(&p)
                && meta.is_file()
                && (meta.permissions().mode() & 0o111 != 0)
            {
                return true;
            }
        }
    }
    false
}

/// Foreground process hint for local terminals (used as a low-confidence fallback for agents without OSC 7501).
#[tauri::command]
pub async fn local_term_fg_proc(
    terms: tauri::State<'_, Terminals>,
    term_ids: Vec<String>,
) -> CmdResult<std::collections::HashMap<String, String>> {
    let pairs: Vec<(String, u32)> = term_ids
        .into_iter()
        .take(64)
        .filter_map(|id| terms.pid(&id).map(|pid| (id, pid)))
        .collect();
    if pairs.is_empty() {
        return Ok(std::collections::HashMap::new());
    }
    tokio::task::spawn_blocking(move || read_term_fg_procs(&pairs))
        .await
        .map_err(|e| e.to_string())
}

#[cfg(target_os = "linux")]
fn read_term_fg_procs(pairs: &[(String, u32)]) -> std::collections::HashMap<String, String> {
    let mut out = std::collections::HashMap::new();
    for (term_id, pid) in pairs {
        if let Some(name) = linux_fg_proc_name(*pid) {
            out.insert(term_id.clone(), name);
        }
    }
    out
}

#[cfg(any(target_os = "linux", all(test, unix)))]
fn parse_linux_stat_tpgid(stat: &str, shell_pid: u32) -> Option<u32> {
    let rparen = stat.rfind(')')?;
    // Fields after `)`: 0=state, 1=ppid, 2=pgrp, 3=session, 4=tty_nr, 5=tpgid
    let tpgid: i32 = stat[rparen + 1..].split_whitespace().nth(5)?.parse().ok()?;
    if tpgid <= 0 || tpgid as u32 == shell_pid {
        return None;
    }
    Some(tpgid as u32)
}

#[cfg(target_os = "linux")]
fn linux_fg_proc_name(shell_pid: u32) -> Option<String> {
    let stat = std::fs::read_to_string(format!("/proc/{shell_pid}/stat")).ok()?;
    let fg = parse_linux_stat_tpgid(&stat, shell_pid)?;
    if let Ok(file) = std::fs::File::open(format!("/proc/{fg}/cmdline")) {
        let mut cmdline = Vec::new();
        if file.take(4096).read_to_end(&mut cmdline).is_ok() {
            let parts: Vec<&str> = cmdline
                .split(|&b| b == 0)
                .filter_map(|s| std::str::from_utf8(s).ok())
                .filter(|s| !s.is_empty())
                .take(5)
                .collect();
            if let Some(hint) = extract_proc_hint(&parts) {
                return Some(hint);
            }
        }
    }
    let comm = std::fs::read_to_string(format!("/proc/{fg}/comm")).ok()?;
    let trimmed = comm.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

/// Extracts the meaningful executable/script name from argv (handles `node /.../opencode`, `bun .../omp`, etc.).
#[cfg(any(target_os = "linux", all(test, unix)))]
fn extract_proc_hint(argv: &[&str]) -> Option<String> {
    let first = Path::new(*argv.first()?)
        .file_name()
        .and_then(|s| s.to_str())?
        .to_ascii_lowercase();
    let is_runtime = matches!(
        first.as_str(),
        "node" | "nodejs" | "bun" | "deno" | "python" | "python3" | "uv" | "npx" | "tsx"
    );
    if is_runtime {
        for arg in argv.iter().skip(1).take(4) {
            if arg.starts_with('-') {
                continue;
            }
            if let Some(name) = Path::new(arg).file_name().and_then(|s| s.to_str()) {
                let low = name.to_ascii_lowercase();
                if !low.is_empty()
                    && !matches!(
                        low.as_str(),
                        "cli.js"
                            | "cli.mjs"
                            | "cli.cjs"
                            | "index.js"
                            | "index.mjs"
                            | "index.cjs"
                            | "main.js"
                            | "main.mjs"
                            | "main.cjs"
                    )
                {
                    return Some(
                        low.trim_end_matches(".js")
                            .trim_end_matches(".mjs")
                            .trim_end_matches(".cjs")
                            .to_owned(),
                    );
                }
                // For `/.../opencode/dist/index.js`, look at parent package folder names.
                for anc in Path::new(arg).ancestors().skip(1).take(3) {
                    if let Some(seg) = anc.file_name().and_then(|s| s.to_str()) {
                        let s = seg.to_ascii_lowercase();
                        if !matches!(s.as_str(), "dist" | "bin" | "build" | "lib" | "src") {
                            return Some(s);
                        }
                    }
                }
            }
        }
    }
    Some(first)
}

#[cfg(not(target_os = "linux"))]
fn read_term_fg_procs(_pairs: &[(String, u32)]) -> std::collections::HashMap<String, String> {
    std::collections::HashMap::new()
}

#[tauri::command]
pub async fn local_open<R: Runtime>(
    app: AppHandle<R>,
    shell: Option<String>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    on_data: Channel,
) -> CmdResult<String> {
    tokio::task::spawn_blocking(move || local_open_sync(app, shell, cwd, cols, rows, on_data))
        .await
        .map_err(|e| e.to_string())?
}

fn read_pty(reader: &mut dyn Read, buf: &mut [u8]) -> std::io::Result<usize> {
    loop {
        match reader.read(buf) {
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            result => return result,
        }
    }
}

/// What an AppImage's AppRun hooks put into our environment, undone for the user's own programs: variables to set, or
/// to remove (None). Otherwise host GTK programs load the bundle's modules, schemas and theme.
pub(crate) fn appimage_env_fixes() -> Vec<(OsString, Option<OsString>)> {
    let Some(appdir) = std::env::var_os("APPDIR").map(PathBuf::from) else {
        return Vec::new();
    };
    // Only the mount this process runs from: the user may have an APPDIR of their own.
    let ours = cfg!(target_os = "linux")
        && std::env::current_exe()
            .is_ok_and(|exe| appdir.canonicalize().is_ok_and(|dir| exe.starts_with(dir)));
    if !ours {
        return Vec::new();
    }
    without_appdir(std::env::vars_os(), &appdir)
}

/// Undoes an AppImage's environment for a program of the user's (browser, file manager, editor).
pub(crate) fn host_env(cmd: &mut std::process::Command) -> &mut std::process::Command {
    for (k, v) in appimage_env_fixes() {
        match v {
            Some(v) => cmd.env(k, v),
            None => cmd.env_remove(k),
        };
    }
    cmd
}

fn without_appdir(
    vars: impl Iterator<Item = (OsString, OsString)>,
    appdir: &Path,
) -> Vec<(OsString, Option<OsString>)> {
    vars.filter_map(|(key, value)| {
        // The GTK hook always overwrites it with Adwaita; no path shows where it came from.
        if key == "GTK_THEME" {
            return Some((key, None));
        }
        let entries: Vec<PathBuf> = std::env::split_paths(&value).collect();
        if !entries.iter().any(|e| e.starts_with(appdir)) {
            return None;
        }
        // The hooks' "$APPDIR/...:$OLD" ends in an empty entry if OLD was unset, which PATH-like lists read as the
        // current folder.
        let kept = entries
            .iter()
            .filter(|e| !e.starts_with(appdir) && !e.as_os_str().is_empty());
        let kept = std::env::join_paths(kept).ok().filter(|v| !v.is_empty());
        Some((key, kept))
    })
    .collect()
}

fn local_open_sync<R: Runtime>(
    app: AppHandle<R>,
    shell: Option<String>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    on_data: Channel,
) -> CmdResult<String> {
    // The webview can only run one of the detected shells (by its id); arguments come from detection.
    let shell = match shell {
        Some(s) => {
            let (list, detected) = shells(false);
            // A list detected just now is not detected again (that would double a slow wsl.exe wait).
            find_shell(
                &s,
                list,
                || if detected { Vec::new() } else { shells(true).0 },
            )
            .ok_or("err.local.shellNotAllowed")?
        }
        None => shells(false)
            .0
            .into_iter()
            .next()
            .ok_or("err.local.noShell")?,
    };
    let (args, cwd) = start_args(&shell, cwd, Path::is_dir)?;
    let cwd = match cwd {
        Some(c) => c,
        None => app
            .path()
            .home_dir()
            .map_err(|e| crate::err!("err.fs.home", error = e))?,
    };
    if !cwd.is_dir() {
        return Err("err.local.cwd".into());
    }

    let pair = native_pty_system()
        .openpty(PtySize {
            rows: rows.max(1),
            cols: cols.max(1),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| crate::err!("err.local.open", error = e))?;

    let mut cmd = CommandBuilder::new(&shell.path);
    cmd.args(&args);
    if cfg!(unix) && matches!(shell.name.as_str(), "bash" | "zsh" | "fish") {
        cmd.arg("-l");
    }
    cmd.cwd(&cwd);
    for (k, v) in appimage_env_fixes() {
        match v {
            Some(v) => cmd.env(k, v),
            None => cmd.env_remove(k),
        }
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    // Folder reporting through the environment and safe shell-integration wrappers
    let report_env = {
        let parent = |k: &str| cmd.get_env(k)?.to_str().map(str::to_owned);
        cwd_report_env(&shell, parent)
    };
    for (k, v) in report_env {
        cmd.env(k, v);
    }
    let id = Terminals::new_id();
    // WSL terminals carry their terminal id into Linux so resource sampling can include the distro's process tree.
    let wsl_distro_name = wsl_distro(&shell);
    if wsl_distro_name.is_some() {
        let current = cmd
            .get_env("WSLENV")
            .map(|v| v.to_string_lossy().into_owned());
        cmd.env("WSLENV", merge_wslenv_entry(current, "XAXA_TERM_ID"));
        cmd.env("XAXA_TERM_ID", &id);
    }
    let wsl = wsl_distro_name.map(|distro| (shell.path.clone(), distro));
    apply_shell_integration(&shell, &mut cmd);

    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| crate::err!("err.term.shell", error = e))?;
    // If we keep the slave end open, the reader gets no EOF when the process exits.
    drop(pair.slave);

    let killer = child.clone_killer();
    let pid = child.process_id();
    #[cfg(windows)]
    let job = pid.and_then(crate::stats::TermJob::around).map(Arc::new);
    #[cfg(unix)]
    let setup = std::io::pipe()
        .and_then(|(stop, reading)| Ok((pty_ends(pair.master.as_ref(), stop)?, reading)));
    #[cfg(not(unix))]
    let setup = pair
        .master
        .try_clone_reader()
        .and_then(|r| Ok(((r, pair.master.take_writer()?), ())));
    #[cfg_attr(not(unix), allow(unused_variables))]
    let ((mut reader, mut writer), reading) = match setup {
        Ok(rw) => rw,
        Err(e) => {
            let mut killer = killer;
            let _ = killer.kill();
            let _ = child.wait();
            return Err(crate::err!("err.local.open", error = e));
        }
    };

    let (write_tx, write_rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(1024);
    std::thread::spawn(move || {
        while let Ok(data) = write_rx.recv() {
            if writer.write_all(&data).is_err() || writer.flush().is_err() {
                break;
            }
        }
    });

    let handle = Arc::new(LocalTerm {
        master: Mutex::new(Some(pair.master)),
        write_tx: Mutex::new(Some(write_tx)),
        killer: Arc::new(Mutex::new(Some(killer))),
        pid,
        wsl,
        #[cfg(windows)]
        job,
        #[cfg(unix)]
        reading: Mutex::new(Some(reading)),
    });
    app.state::<Terminals>().insert(id.clone(), handle.clone());
    let flow = app.state::<Terminals>().flow(&id);
    let out = app.state::<Terminals>().output(&id, on_data);

    let log_id = id.clone();
    let log_output = out.clone();
    let reader_handle = handle.clone();
    let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
    // PTY reads are mostly line-sized; they are merged on a separate thread so each one is not a separate IPC message.
    let (chunk_tx, chunk_rx) = term::output_pipe();
    let (eof_tx, eof_rx) = std::sync::mpsc::channel::<()>();
    std::thread::spawn(move || {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match read_pty(reader.as_mut(), &mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    // Written once the entry is read: if the process exits while waiting on flow control, finished closes the entry, so the queued tail is not lost.
                    log_output.log(&log_id, &buf[..n]);
                    if !chunk_tx.push(&buf[..n]) {
                        break;
                    }
                }
            }
        }
        let _ = eof_tx.send(());
    });
    std::thread::spawn(move || {
        chunk_rx.forward(|chunk| {
            // If xterm falls behind it waits: the queue fills, the reader stops, the shell slows down on the PTY.
            flow.wait_blocking();
            flow.sent(chunk.len());
            if !out.send(chunk) {
                // Webview channel closed: the shell must not run unowned; the waiter calls `finished`.
                reader_handle.close();
                return false;
            }
            true
        });
        let _ = done_tx.send(());
    });

    let term_id = id.clone();
    std::thread::spawn(move || {
        let code = child.wait().ok().map(|s| s.exit_code() as i32);
        if let Ok(mut k) = handle.killer.lock() {
            k.take();
        }
        if let Ok(mut tx) = handle.write_tx.lock() {
            tx.take();
        }
        handle.release_master();
        // Wait briefly for remaining output to flow; even if a background process keeps the PTY open, the tab must not hang forever.
        // If the PTY closed (EOF), wait until queued output reaches the screen: the exit message must not appear before the last output.
        let wait = std::time::Duration::from_millis(300);
        if eof_rx.recv_timeout(wait).is_ok() {
            let _ = done_rx.recv();
        } else {
            let _ = done_rx.recv_timeout(wait);
        }
        term::finished(&app, &term_id, code);
        // What is still queued has a moment to be read
        #[cfg(unix)]
        {
            let _ = eof_rx.recv_timeout(std::time::Duration::from_secs(1));
            handle.stop_reading();
        }
    });

    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pty_retries_interrupted_reads_only() {
        use std::io::{ErrorKind, Result};
        struct Reader(u8);
        impl Read for Reader {
            fn read(&mut self, buf: &mut [u8]) -> Result<usize> {
                self.0 += 1;
                match self.0 {
                    1 => Err(ErrorKind::Interrupted.into()),
                    2 => {
                        buf[0] = b'x';
                        Ok(1)
                    }
                    3 => Err(ErrorKind::BrokenPipe.into()),
                    _ => Ok(0),
                }
            }
        }
        let mut reader = Reader(0);
        let mut buf = [0];
        assert_eq!(read_pty(&mut reader, &mut buf).unwrap(), 1);
        assert_eq!(buf, [b'x']);
        assert_eq!(
            read_pty(&mut reader, &mut buf).unwrap_err().kind(),
            ErrorKind::BrokenPipe
        );
        assert_eq!(read_pty(&mut reader, &mut buf).unwrap(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn appimage_environment_does_not_reach_child_processes() {
        let dir = "/tmp/.mount_xaxaAb12";
        let vars = [
            ("APPDIR", dir.to_string()),
            ("GTK_PATH", format!("{dir}/usr/lib/gtk-3.0")),
            ("GTK_THEME", "Adwaita:dark".into()),
            ("XDG_DATA_DIRS", format!("{dir}/usr/share:/usr/share:")),
            (
                "PATH",
                format!("{dir}/usr/bin:/home/deploy/bin:/usr/bin::{dir}/bin"),
            ),
            ("LD_LIBRARY_PATH", format!("{dir}/usr/lib:")),
            // Untouched: outside the mount, even with a similar name or an empty entry
            ("APPIMAGE", "/home/deploy/XAXA.AppImage".into()),
            ("MANPATH", format!("{dir}-other/man:")),
            ("LANG", "tr_TR.UTF-8".into()),
        ];
        let vars = vars.into_iter().map(|(k, v)| (k.into(), v.into()));
        let set = |k: &str, v: &str| (k.into(), Some(v.into()));
        let remove = |k: &str| (k.into(), None);
        assert_eq!(
            without_appdir(vars, Path::new(dir)),
            [
                remove("APPDIR"),
                remove("GTK_PATH"),
                remove("GTK_THEME"),
                set("XDG_DATA_DIRS", "/usr/share"),
                set("PATH", "/home/deploy/bin:/usr/bin"),
                remove("LD_LIBRARY_PATH"),
            ]
        );
    }

    #[test]
    fn shell_info_json() {
        let v = serde_json::to_value(shell_info(Path::new("/usr/bin/bash"))).unwrap();
        assert_eq!(
            v,
            serde_json::json!({"id": "/usr/bin/bash", "name": "bash", "path": "/usr/bin/bash", "args": []})
        );
        crate::types::api_ts::assert_matches("ShellInfo", &v);
        // The extension does not show in the name; a path without a name is named after itself.
        assert_eq!(shell_info(Path::new("pwsh.exe")).name, "pwsh");
        assert_eq!(shell_info(Path::new("/")).name, "/");
    }

    #[test]
    fn wsl_unc_paths() {
        let ok = |p: &str| wsl_unc(p).map(|(d, l)| format!("{d}:{l}"));
        assert_eq!(
            ok(r"\\wsl.localhost\Ubuntu-24.04\home\user\Projects\foo").as_deref(),
            Some("Ubuntu-24.04:/home/user/Projects/foo")
        );
        assert_eq!(ok(r"\\wsl$\Debian\srv\").as_deref(), Some("Debian:/srv"));
        assert_eq!(ok(r"\\WSL.LOCALHOST\Ubuntu").as_deref(), Some("Ubuntu:/"));
        assert_eq!(ok(r"\\wsl$\Ubuntu\").as_deref(), Some("Ubuntu:/"));
        assert_eq!(
            ok(r"\\?\UNC\wsl.localhost\Ubuntu 24.04\opt\app").as_deref(),
            Some("Ubuntu 24.04:/opt/app")
        );
        assert_eq!(
            ok("//wsl.localhost/Ubuntu/tmp").as_deref(),
            Some("Ubuntu:/tmp")
        );
        assert_eq!(
            ok(r"\\?\unc\wsl$\Ubuntu\srv").as_deref(),
            Some("Ubuntu:/srv")
        );
        assert_eq!(
            ok(r"\\wsl.localhost\Ubuntu\mnt\c\x").as_deref(),
            Some("Ubuntu:/mnt/c/x")
        );
        assert_eq!(
            ok(r"\\wsl.localhost\Ubuntu\home\user\My Projects\café 日本").as_deref(),
            Some("Ubuntu:/home/user/My Projects/café 日本")
        );
        for other in [
            r"\\server.example.com\share\x",
            r"\\wsl.localhost\",
            r"\\wsl.localhost",
            r"\\wsl$\..\x",
            r"\\?\C:\x",
            r"C:\Users\user",
            "/home/user",
            "",
        ] {
            assert_eq!(wsl_unc(other), None, "{other:?}");
        }
    }

    #[test]
    fn drive_prefixes() {
        for (path, drive) in [
            ("L:", Some("L:")),
            (r"L:\", Some("L:")),
            (r"l:\src\app", Some("l:")),
            ("L:/src", Some("L:")),
            ("Lx", None),
            ("L:x", None),
            (r"\\server\share", None),
            ("/home/user", None),
            ("1:", None),
            ("", None),
        ] {
            assert_eq!(drive_prefix(path), drive, "{path:?}");
        }
    }

    #[tokio::test]
    async fn folder_target_json_and_checks() {
        let v = serde_json::to_value(FolderTarget {
            distro: Some("Ubuntu".into()),
            path: "/home/user".into(),
            fixed_drive: false,
        })
        .unwrap();
        crate::types::api_ts::assert_matches("FolderTarget", &v);
        let dir = std::env::temp_dir().display().to_string();
        assert_eq!(
            local_folder_target(dir.clone()).await,
            Ok(FolderTarget {
                distro: None,
                path: dir,
                fixed_drive: cfg!(windows),
            })
        );
        // A file, a missing folder, a non-WSL share (before any file access) and a WSL path climbing out are refused
        let file = std::env::current_exe().unwrap().display().to_string();
        for bad in [
            file.as_str(),
            r"\\server.example.com\share",
            "relative/dir",
            r"\\wsl$\Ubuntu\home\..\etc",
        ] {
            assert_eq!(
                local_folder_target(bad.into()).await,
                Err("err.local.cwd".into()),
                "{bad:?}"
            );
        }
        // An undetected distro's folder is not checked: the webview says the distro is unknown
        assert_eq!(
            local_folder_target(r"\\wsl.localhost\NoSuchDistro\home\user".into()).await,
            Ok(FolderTarget {
                distro: Some("NoSuchDistro".into()),
                path: "/home/user".into(),
                fixed_drive: false,
            })
        );
    }

    #[test]
    fn find_shell_refreshes_once_on_a_cache_miss() {
        let wsl = ShellInfo {
            id: "wsl:Ubuntu".into(),
            name: "Ubuntu".into(),
            path: r"C:\Windows\System32\wsl.exe".into(),
            args: vec!["-d".into(), "Ubuntu".into()],
        };
        let cmd = shell_info(Path::new(r"C:\Windows\System32\cmd.exe"));
        let mut refreshed = 0;
        // Cache hit: no new detection.
        let hit = find_shell(&cmd.id, vec![cmd.clone()], || {
            refreshed += 1;
            Vec::new()
        });
        assert_eq!(hit.map(|s| s.id), Some(cmd.id.clone()));
        assert_eq!(refreshed, 0);
        // The cache was filled while `wsl -l` timed out: the distro is found by a fresh detection.
        let miss = find_shell("wsl:Ubuntu", vec![cmd.clone()], || {
            refreshed += 1;
            vec![cmd.clone(), wsl.clone()]
        });
        assert_eq!(miss.map(|s| s.args), Some(wsl.args.clone()));
        assert_eq!(refreshed, 1);
        // Still unknown after the refresh: rejected.
        assert!(find_shell("wsl:Gone", vec![cmd.clone()], || vec![cmd.clone()]).is_none());
    }

    #[test]
    fn cwd_report_env_per_shell() {
        let env = |pairs: &'static [(&'static str, &'static str)]| {
            move |k: &str| {
                pairs
                    .iter()
                    .find(|(n, _)| *n == k)
                    .map(|(_, v)| v.to_string())
            }
        };
        let none = env(&[]);
        let shell = |id: &str, name: &str| ShellInfo {
            id: id.into(),
            name: name.into(),
            path: id.into(),
            args: Vec::new(),
        };
        let bash = shell("/usr/bin/bash", "bash");
        let hook = || vec![("PROMPT_COMMAND", BASH_OSC7.to_string())];
        // Linux bash (WSL too) without an inherited PROMPT_COMMAND keeps the Fedora/RHEL window title.
        let titled = || vec![("PROMPT_COMMAND", format!("{BASH_OSC7}\n{BASH_TITLE}"))];
        let linux = || {
            if cfg!(target_os = "linux") {
                titled()
            } else {
                hook()
            }
        };

        assert_eq!(cwd_report_env(&bash, none), linux());
        assert_eq!(
            cwd_report_env(&shell(r"C:\Git\bin\bash.exe", "Git Bash"), none),
            hook()
        );
        // An inherited PROMPT_COMMAND runs after the hook; one that already has it is kept as is.
        assert_eq!(
            cwd_report_env(&bash, env(&[("PROMPT_COMMAND", "history -a")])),
            vec![("PROMPT_COMMAND", format!("{BASH_OSC7}\nhistory -a"))]
        );
        assert_eq!(
            cwd_report_env(&bash, env(&[("PROMPT_COMMAND", " ")])),
            linux()
        );
        let nested = format!("{BASH_OSC7}\nhistory -a");
        assert_eq!(
            cwd_report_env(&bash, |k: &str| (k == "PROMPT_COMMAND")
                .then(|| nested.clone())),
            vec![("PROMPT_COMMAND", nested.clone())]
        );

        let cmd = shell(r"C:\Windows\System32\cmd.exe", "cmd");
        assert_eq!(
            cwd_report_env(&cmd, none),
            vec![("PROMPT", CMD_PROMPT.to_string())]
        );
        // The user's own prompt wins.
        assert!(cwd_report_env(&cmd, env(&[("PROMPT", "$N$G")])).is_empty());

        let wsl_env = |shell: &ShellInfo, wslenv: Option<&'static str>| {
            cwd_report_env(shell, move |k: &str| {
                (k == "WSLENV")
                    .then_some(wslenv)
                    .flatten()
                    .map(String::from)
            })
        };
        let distro = shell("wsl:Ubuntu", "Ubuntu");
        let with_wslenv = |w: &str| {
            let mut e = titled();
            e.push(("WSLENV", w.to_string()));
            e
        };
        assert_eq!(wsl_env(&distro, None), with_wslenv("PROMPT_COMMAND/u"));
        assert_eq!(wsl_env(&distro, Some("")), with_wslenv("PROMPT_COMMAND/u"));
        assert_eq!(
            wsl_env(&distro, Some("GOPATH/l:USERPROFILE/pu")),
            with_wslenv("GOPATH/l:USERPROFILE/pu:PROMPT_COMMAND/u")
        );
        assert_eq!(
            wsl_env(&distro, Some("PROMPT_COMMAND:FOO")),
            with_wslenv("PROMPT_COMMAND:FOO")
        );
        // Incompatible WSLENV flags (/w = WSL->Win only, /p = path translation) are upgraded to /u.
        assert_eq!(
            wsl_env(&distro, Some("PROMPT_COMMAND/w:FOO")),
            with_wslenv("FOO:PROMPT_COMMAND/u")
        );
        // Plain wsl.exe (default distro) gets the same.
        assert_eq!(
            wsl_env(&shell(r"C:\Windows\System32\wsl.exe", "wsl"), None),
            with_wslenv("PROMPT_COMMAND/u")
        );
        // The terminal id is forwarded as well, keeping existing entries and fixing bad flags.
        assert_eq!(
            merge_wslenv_entry(Some("PROMPT_COMMAND/u:GOPATH/l".into()), "XAXA_TERM_ID"),
            "PROMPT_COMMAND/u:GOPATH/l:XAXA_TERM_ID/u"
        );
        assert_eq!(
            merge_wslenv_entry(Some("XAXA_TERM_ID/p".into()), "XAXA_TERM_ID"),
            "XAXA_TERM_ID/u"
        );
        assert_eq!(
            merge_wslenv_entry(Some("XAXA_TERM_ID".into()), "XAXA_TERM_ID"),
            "XAXA_TERM_ID"
        );
        assert_eq!(wsl_distro(&distro).as_deref(), Some("Ubuntu"));
        assert_eq!(
            wsl_distro(&shell(r"C:\Windows\System32\wsl.exe", "wsl")).as_deref(),
            Some("")
        );
        assert_eq!(wsl_distro(&bash), None);

        for name in ["zsh", "fish", "pwsh", "powershell", "sh", "dash"] {
            assert!(
                cwd_report_env(&shell(name, name), none).is_empty(),
                "{name}"
            );
        }
        // Constant hook text: nothing from the environment or the shell is formatted into it.
        assert!(!BASH_OSC7.contains('\n'));
    }

    /// The hook in a real bash: percent-encoding, the user's exit status kept for PS1 and later PROMPT_COMMAND parts.
    #[cfg(unix)]
    #[test]
    fn bash_osc7_hook_output() {
        let Some(bash) = ["/bin/bash", "/usr/bin/bash"]
            .into_iter()
            .find(|p| Path::new(p).is_file())
        else {
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let sub = dir.path().join("a b%c\u{1b}\u{fc}");
        std::fs::create_dir(&sub).unwrap();
        let out = std::process::Command::new(bash)
            .args(["--norc", "--noprofile", "-c"])
            .arg(r#"cd "$1" || exit; (exit 7); eval "$PROMPT_COMMAND"; echo " $?""#)
            .arg("bash")
            .arg(&sub)
            .env("PROMPT_COMMAND", BASH_OSC7)
            .env("HOSTNAME", "host.example")
            .output()
            .unwrap();
        let expected = format!(
            "\x1b]7;file://host.example{}/a%20b%25c%1B\u{fc}\x07\x1b]133;A\x07 7\n",
            dir.path().display()
        );
        assert_eq!(String::from_utf8_lossy(&out.stdout), expected);

        // The Fedora title: short host name, home folder as ~. Linux only (where it is used): macOS bash 3.2 keeps the
        // backslash of `\~` in a substitution.
        if !cfg!(target_os = "linux") {
            return;
        }
        let out = std::process::Command::new(bash)
            .args(["--norc", "--noprofile", "-c"])
            .arg(r#"cd "$1" || exit; eval "$PROMPT_COMMAND""#)
            .arg("bash")
            .arg(&sub)
            .env("PROMPT_COMMAND", BASH_TITLE)
            .env("USER", "deploy")
            .env("HOSTNAME", "host.example")
            .env("HOME", dir.path())
            .output()
            .unwrap();
        assert_eq!(
            String::from_utf8_lossy(&out.stdout),
            "\x1b]0;deploy@host:~/a b%c\u{1b}\u{fc}\x07"
        );

        // Both hooks must succeed under `set -u` even when HOSTNAME/USER/HOME are unset
        let strict = std::process::Command::new(bash)
            .args(["--norc", "--noprofile", "-u", "-c"])
            .arg(r#"cd "$1" || exit; eval "$PROMPT_COMMAND""#)
            .arg("bash")
            .arg(&sub)
            .env("PROMPT_COMMAND", format!("{BASH_OSC7}\n{BASH_TITLE}"))
            .env_remove("HOSTNAME")
            .env_remove("USER")
            .env_remove("HOME")
            .output()
            .unwrap();
        assert!(
            strict.status.success(),
            "set -u failed: {}",
            String::from_utf8_lossy(&strict.stderr)
        );
    }

    #[test]
    fn merge_wslenv_and_zsh_integration() {
        assert_eq!(merge_wslenv_prompt_command(None), "PROMPT_COMMAND/u");
        assert_eq!(
            merge_wslenv_prompt_command(Some("".into())),
            "PROMPT_COMMAND/u"
        );
        assert_eq!(
            merge_wslenv_prompt_command(Some("FOO/u:PROMPT_COMMAND/w:BAR/p".into())),
            "FOO/u:BAR/p:PROMPT_COMMAND/u"
        );
        assert_eq!(
            merge_wslenv_prompt_command(Some("PROMPT_COMMAND/p:PROMPT_COMMAND/l".into())),
            "PROMPT_COMMAND/u"
        );
        assert_eq!(
            merge_wslenv_prompt_command(Some("FOO:PROMPT_COMMAND/uw".into())),
            "FOO:PROMPT_COMMAND/uw"
        );
        assert_eq!(
            merge_wslenv_prompt_command(Some("PROMPT_COMMAND".into())),
            "PROMPT_COMMAND"
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let dir = zsh_integration_dir().expect("zsh integration dir");
            let meta = std::fs::symlink_metadata(&dir).unwrap();
            assert_eq!(meta.mode() & 0o777, 0o700);
            let zshrc = std::fs::read_to_string(dir.join(".zshrc")).unwrap();
            assert!(zshrc.contains("emulate -L zsh"));
            assert!(zshrc.contains("__xaxa_osc7_precmd"));
            // Idempotent second call
            assert_eq!(zsh_integration_dir().as_deref(), Some(dir.as_path()));
        }
    }

    /// A ~/.zshenv that sets ZDOTDIR (XDG layout) must still get its own .zprofile/.zshrc through the wrapper.
    #[cfg(unix)]
    #[test]
    fn zsh_wrapper_follows_zdotdir_set_in_zshenv() {
        let Some(zsh) = ["/usr/bin/zsh", "/bin/zsh"]
            .into_iter()
            .find(|p| Path::new(p).is_file())
        else {
            return;
        };
        let wrap = zsh_integration_dir().expect("zsh integration dir");
        let home = tempfile::tempdir().unwrap();
        let xdg = home.path().join(".config/zsh");
        std::fs::create_dir_all(&xdg).unwrap();
        std::fs::write(
            home.path().join(".zshenv"),
            "export ZDOTDIR=\"$HOME/.config/zsh\"\n",
        )
        .unwrap();
        std::fs::write(home.path().join(".zshrc"), "echo wrong-home-zshrc\n").unwrap();
        // Stands in for macOS's /etc/zshrc, which sets HISTFILE from ZDOTDIR
        let zprofile = format!(
            "echo xdg-zprofile\nHISTFILE={}/.zsh_history\n",
            wrap.display()
        );
        std::fs::write(xdg.join(".zprofile"), zprofile).unwrap();
        std::fs::write(xdg.join(".zshrc"), "echo xdg-zshrc hist=$HISTFILE\n").unwrap();
        let out = std::process::Command::new(zsh)
            .args(["-l", "-i", "-c", "echo zdotdir=$ZDOTDIR"])
            .env_clear()
            .env("HOME", home.path())
            .env("TERM", "dumb")
            .env("ZDOTDIR", &wrap)
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(text.contains("xdg-zprofile"), "{text}");
        let history = format!("xdg-zshrc hist={}/.zsh_history", xdg.display());
        assert!(text.contains(&history), "{text}");
        assert!(!text.contains("wrong-home-zshrc"), "{text}");
        assert!(
            text.contains(&format!("zdotdir={}", xdg.display())),
            "{text}"
        );
    }

    #[tokio::test]
    async fn local_hostname_is_one_trimmed_name() {
        let name = local_hostname().await.unwrap();
        assert!(
            !name.is_empty() && !name.contains(char::is_whitespace),
            "{name:?}"
        );
    }

    #[test]
    fn wsl_start_folder() {
        let wsl = ShellInfo {
            id: "wsl:Ubuntu 24.04".into(),
            name: "Ubuntu 24.04".into(),
            path: r"C:\Windows\System32\wsl.exe".into(),
            args: wsl_args("Ubuntu 24.04", "~"),
        };
        let checked = std::cell::RefCell::new(Vec::new());
        let exists = |p: &Path| {
            let p = p.display().to_string();
            let found = !p.ends_with("gone");
            checked.borrow_mut().push(p);
            found
        };
        assert_eq!(
            start_args(&wsl, None, exists),
            Ok((
                vec![
                    "-d".into(),
                    "Ubuntu 24.04".into(),
                    "--cd".into(),
                    "~".into()
                ],
                None
            ))
        );
        let (args, cwd) = start_args(&wsl, Some("/home/deploy/my app".into()), exists).unwrap();
        assert_eq!(args, ["-d", "Ubuntu 24.04", "--cd", "/home/deploy/my app"]);
        assert_eq!(cwd, None);
        // The Linux folder is checked through its Windows path: wsl.exe --cd into a missing one still starts (in `/`).
        start_args(&wsl, Some("/mnt/c/src".into()), exists).unwrap();
        assert_eq!(
            *checked.borrow(),
            [
                r"\\wsl.localhost\Ubuntu 24.04\home\deploy\my app",
                r"C:\src"
            ]
        );
        for bad in [
            "home/deploy",
            r"C:\src",
            "~",
            "/home/a\nb",
            "/x\u{0}",
            "/home/deploy/gone",
            "//host/share",
            "/home/../etc",
        ] {
            assert_eq!(
                start_args(&wsl, Some(bad.into()), exists),
                Err("err.local.cwd".into()),
                "{bad:?}"
            );
        }
        // Other shells keep their arguments and get the folder as the process folder; network and device paths are
        // never touched (opening one leaks NTLM credentials), even if the frontend let one through.
        let bash = shell_info(Path::new("/usr/bin/bash"));
        let (dir, host) = if cfg!(windows) {
            ("C:/srv", r"C:\srv")
        } else {
            ("/srv/", "/srv")
        };
        assert_eq!(
            start_args(&bash, Some(dir.into()), exists),
            Ok((Vec::new(), Some(host.into())))
        );
        checked.borrow_mut().clear();
        for bad in [
            r"\\host\share",
            "//host/share",
            r"\\?\C:\x",
            r"\\.\pipe\x",
            "srv",
            "/srv/gone",
        ] {
            assert_eq!(
                start_args(&bash, Some(bad.into()), exists),
                Err("err.local.cwd".into()),
                "{bad:?}"
            );
        }
        assert!(checked.borrow().iter().all(|p| p.ends_with("gone")));
    }

    #[test]
    fn shell_cache_reports_fresh_detection() {
        let (detected, fresh) = shells(true);
        assert!(fresh);
        // Once cached, a plain lookup does not detect again (local_open then skips the miss refresh).
        let (cached, fresh) = shells(false);
        assert!(!fresh);
        assert_eq!(
            cached.iter().map(|s| &s.id).collect::<Vec<_>>(),
            detected.iter().map(|s| &s.id).collect::<Vec<_>>()
        );
    }

    /// An environment with only SystemRoot and PATH set (no install folders and no WSL distros)
    fn win_env<'a>(system_root: &'a Path, path_var: Option<&'a std::ffi::OsStr>) -> WinEnv<'a> {
        WinEnv {
            system_root,
            path_var,
            program_files: &[],
            local_app_data: None,
            user_profile: None,
            wsl_distros: &[],
        }
    }

    /// Windows detection is pure path handling: tested on every platform with a fake SystemRoot and PATH.
    #[test]
    fn windows_shell_detection() {
        let root = tempfile::tempdir().unwrap();
        let sys32 = root.path().join("System32");
        let ps_dir = sys32.join("WindowsPowerShell").join("v1.0");
        std::fs::create_dir_all(&ps_dir).unwrap();
        std::fs::write(ps_dir.join("powershell.exe"), "").unwrap();
        std::fs::write(sys32.join("cmd.exe"), "").unwrap();
        // wsl.exe is a folder: skipped because it is not a file.
        std::fs::create_dir(sys32.join("wsl.exe")).unwrap();

        let names = |path: Option<&std::ffi::OsStr>| -> Vec<String> {
            windows_shells(&win_env(root.path(), path))
                .into_iter()
                .map(|s| s.name)
                .collect()
        };
        assert_eq!(names(None), ["powershell", "cmd"]);

        let empty = tempfile::tempdir().unwrap();
        let pwsh1 = tempfile::tempdir().unwrap();
        let pwsh2 = tempfile::tempdir().unwrap();
        std::fs::write(pwsh1.path().join("pwsh.exe"), "").unwrap();
        std::fs::write(pwsh2.path().join("pwsh.exe"), "").unwrap();
        let path = std::env::join_paths([empty.path(), pwsh1.path(), pwsh2.path()]).unwrap();
        let shells = windows_shells(&win_env(root.path(), Some(&path)));
        // The first pwsh in PATH comes first; System32 shells in a fixed order.
        assert_eq!(
            shells.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(),
            ["pwsh", "powershell", "cmd"]
        );
        assert_eq!(
            shells[0].path,
            pwsh1.path().join("pwsh.exe").display().to_string()
        );
        assert_eq!(shells[2].path, sys32.join("cmd.exe").display().to_string());

        // Without SystemRoot, only the pwsh in PATH.
        assert_eq!(
            windows_shells(&win_env(&root.path().join("missing"), Some(&path))).len(),
            1
        );
    }

    /// Without pwsh in PATH, the highest stable version in Program Files; Git Bash; WSL distros become separate shells.
    #[test]
    fn windows_installed_shells_and_wsl() {
        let root = tempfile::tempdir().unwrap();
        let sys32 = root.path().join("System32");
        std::fs::create_dir_all(&sys32).unwrap();
        std::fs::write(sys32.join("wsl.exe"), "").unwrap();
        let pf = tempfile::tempdir().unwrap();
        for v in ["6", "7", "7-preview", "notes"] {
            std::fs::create_dir_all(pf.path().join("PowerShell").join(v)).unwrap();
            std::fs::write(pf.path().join("PowerShell").join(v).join("pwsh.exe"), "").unwrap();
        }
        let local = tempfile::tempdir().unwrap();
        let git_bin = local.path().join("Programs").join("Git").join("bin");
        std::fs::create_dir_all(&git_bin).unwrap();
        std::fs::write(git_bin.join("bash.exe"), "").unwrap();
        let program_files = [pf.path().join("missing"), pf.path().to_path_buf()];
        let distros = ["Ubuntu 24.04".to_string(), "Debian".to_string()];
        let shells = windows_shells(&WinEnv {
            system_root: root.path(),
            path_var: None,
            program_files: &program_files,
            local_app_data: Some(local.path()),
            user_profile: None,
            wsl_distros: &distros,
        });
        let ids: Vec<&str> = shells.iter().map(|s| s.id.as_str()).collect();
        let pwsh7 = pf
            .path()
            .join("PowerShell")
            .join("7")
            .join("pwsh.exe")
            .display()
            .to_string();
        let bash = git_bin.join("bash.exe").display().to_string();
        assert_eq!(
            ids,
            [
                pwsh7.as_str(),
                bash.as_str(),
                "wsl:Ubuntu 24.04",
                "wsl:Debian"
            ]
        );
        assert_eq!(shells[1].name, "Git Bash");
        assert_eq!(shells[1].args, ["--login", "-i"]);
        // A distro name with spaces stays a single argument; bare wsl.exe is not listed when distros exist
        assert_eq!(shells[2].name, "Ubuntu 24.04");
        assert_eq!(shells[2].path, sys32.join("wsl.exe").display().to_string());
        assert_eq!(shells[2].args, ["-d", "Ubuntu 24.04", "--cd", "~"]);

        // Without distros wsl.exe stays as a single shell with the default distro
        let shells = windows_shells(&win_env(root.path(), None));
        assert_eq!(
            shells.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(),
            ["wsl"]
        );
    }

    #[test]
    fn wsl_list_parsing() {
        let utf16 = |s: &str| -> Vec<u8> { s.encode_utf16().flat_map(u16::to_le_bytes).collect() };
        // BOM, CRLF, trailing NUL and Docker internal distros
        let out = utf16(
            "\u{feff}Ubuntu-24.04\r\ndocker-desktop\r\ndocker-desktop-data\r\nArch Linux\r\n\r\n\0",
        );
        assert_eq!(parse_wsl_list(&out), ["Ubuntu-24.04", "Arch Linux"]);
        // UTF-8 with WSL_UTF8=1; a name with Turkish characters stays intact
        assert_eq!(
            parse_wsl_list("Ubuntu\nÇalışma\n".as_bytes()),
            ["Ubuntu", "Çalışma"]
        );
        assert!(parse_wsl_list(b"").is_empty());
        assert!(parse_wsl_list(&utf16("rancher-desktop\r\n")).is_empty());
    }

    /// A relative PATH entry (resolved against the working folder) is not accepted as pwsh.exe.
    #[cfg(unix)]
    #[test]
    fn windows_shell_detection_ignores_relative_path() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("pwsh.exe"), "").unwrap();
        let cwd = std::env::current_dir().unwrap();
        let up: PathBuf = cwd.components().skip(1).map(|_| "..").collect();
        let relative = up.join(dir.path().strip_prefix("/").unwrap());
        assert!(relative.is_relative() && relative.join("pwsh.exe").is_file());
        assert!(
            windows_shells(&win_env(Path::new("/missing"), Some(relative.as_os_str()))).is_empty()
        );
    }

    #[cfg(unix)]
    #[test]
    fn login_shell_filter() {
        for ok in ["/bin/bash", "/usr/bin/zsh", "/usr/bin/fish"] {
            assert!(is_login_shell(Path::new(ok)), "{ok}");
        }
        for bad in [
            "/usr/bin/tmux",
            "/usr/bin/screen",
            "/usr/bin/git-shell",
            "/sbin/nologin",
            "/bin/false",
            "/",
        ] {
            assert!(!is_login_shell(Path::new(bad)), "{bad}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn unix_shell_detection() {
        let d = tempfile::tempdir().unwrap();
        let p = |n: &str| d.path().join(n).display().to_string();
        for f in ["sh", "zsh", "tmux", "nologin"] {
            std::fs::write(d.path().join(f), "").unwrap();
        }
        std::fs::create_dir(d.path().join("dir")).unwrap();
        std::os::unix::fs::symlink(d.path().join("sh"), d.path().join("sh-link")).unwrap();
        std::os::unix::fs::symlink(d.path().join("nowhere"), d.path().join("broken")).unwrap();

        let etc = format!(
            "# /etc/shells: valid login shells\n\n  {sh}  \n{link}\n{tmux}\n{nologin}\n{dir}\n{broken}\n{missing}\nrelative/sh\n{zsh}\n",
            sh = p("sh"),
            link = p("sh-link"),
            tmux = p("tmux"),
            nologin = p("nologin"),
            dir = p("dir"),
            broken = p("broken"),
            missing = p("missing"),
            zsh = p("zsh"),
        );
        let paths = |env: Option<String>| -> Vec<String> {
            unix_shells(env, &etc).into_iter().map(|s| s.path).collect()
        };
        // Whitespace is trimmed; comment, relative path, non-shell, folder, missing and same-file link entries are skipped.
        assert_eq!(paths(None), [p("sh"), p("zsh")]);
        // $SHELL comes first and is not repeated in the list.
        assert_eq!(paths(Some(p("zsh"))), [p("zsh"), p("sh")]);
        // A $SHELL given via a link shows with its own path; its target is not listed again.
        assert_eq!(paths(Some(p("sh-link"))), [p("sh-link"), p("zsh")]);
        // An invalid $SHELL is ignored.
        assert_eq!(paths(Some("zsh".into())), [p("sh"), p("zsh")]);
        assert_eq!(paths(Some(p("tmux"))), [p("sh"), p("zsh")]);
        // If no shell is found, it falls back to /bin/sh.
        let fallback: Vec<String> = unix_shells(None, "").into_iter().map(|s| s.path).collect();
        let expected: &[&str] = if Path::new("/bin/sh").is_file() {
            &["/bin/sh"]
        } else {
            &[]
        };
        assert_eq!(fallback, expected);
        assert_eq!(unix_shells(None, &etc)[1].name, "zsh");
    }

    /// Real PTY tests: with a fake (MockRuntime) Tauri app, no display needed.
    #[cfg(unix)]
    mod pty {
        use std::sync::Mutex;

        use serde_json::Value;
        use tauri::test::MockRuntime;

        use super::*;
        use crate::term::testing::*;
        use crate::term::{term_close, term_resize, term_write};
        use tauri::ipc::InvokeResponseBody;

        type Out = Arc<Mutex<Vec<u8>>>;

        /// Picks the POSIX-compatible one among detected shells (or the first one).
        fn test_shell() -> String {
            let shells = detect_shells();
            assert!(
                !shells.is_empty(),
                "at least one shell required via /etc/shells or $SHELL"
            );
            shells
                .iter()
                .find(|s| matches!(s.name.as_str(), "sh" | "dash" | "bash"))
                .unwrap_or(&shells[0])
                .path
                .clone()
        }

        fn open(
            app: &tauri::App<MockRuntime>,
            cwd: Option<&Path>,
            cols: u16,
            rows: u16,
        ) -> CmdResult<(String, Out)> {
            let out: Out = Arc::default();
            let sink = out.clone();
            let on_data = Channel::new(move |body| {
                if let InvokeResponseBody::Raw(b) = body {
                    sink.lock().unwrap().extend_from_slice(&b);
                }
                Ok(())
            });
            let cwd = cwd.map(|c| c.display().to_string());
            let id = local_open_sync(
                app.handle().clone(),
                Some(test_shell()),
                cwd,
                cols,
                rows,
                on_data,
            )?;
            Ok((id, out))
        }

        fn text(out: &Out) -> String {
            String::from_utf8_lossy(&out.lock().unwrap()).into_owned()
        }

        fn wait_output(app: &tauri::App<MockRuntime>, out: &Out, needle: &str) {
            wait_until(app, &format!("{needle:?} in output"), || {
                text(out).contains(needle)
            });
        }

        fn send(app: &tauri::App<MockRuntime>, id: &str, line: &str) {
            term_write(app.state(), id.into(), format!("{line}\r")).unwrap();
        }

        #[test]
        fn pty_roundtrip_resize_cwd_env_exit() {
            let app = mock_app();
            let exits = collect(&app, "term-exit");
            let dir = tempfile::tempdir().unwrap();
            let (id, out) = open(&app, Some(dir.path()), 80, 24).unwrap();

            // The terminal echoes the input (with ''), the shell runs the command (without '').
            send(&app, &id, "echo xaxa-te''st");
            wait_output(&app, &out, "xaxa-te''st");
            wait_output(&app, &out, "xaxa-test");

            send(&app, &id, "echo \"[$TERM|$COLORTERM]\"");
            wait_output(&app, &out, "[xterm-256color|truecolor]");

            send(&app, &id, "stty size");
            wait_output(&app, &out, "24 80");
            term_resize(app.state(), id.clone(), 132, 43).unwrap();
            send(&app, &id, "stty size");
            wait_output(&app, &out, "43 132");

            send(&app, &id, "pwd -P");
            wait_output(
                &app,
                &out,
                &dir.path().canonicalize().unwrap().display().to_string(),
            );

            send(&app, &id, "exit 3");
            assert_eq!(
                wait_event(&app, &exits, "termId", &id),
                serde_json::json!({"termId": id, "code": 3, "reason": null})
            );
            // The entry is removed: no leaked session remains.
            assert!(term_write(app.state(), id.clone(), "x".into()).is_err());
            assert!(term_resize(app.state(), id, 80, 24).is_err());
        }

        // The end of a large output reaches the screen before the terminal counts as done (finished: entry removed, term-exit).
        #[test]
        fn pty_exit_after_large_output_keeps_order() {
            use tauri::Manager;
            let app = mock_app();
            let exits = collect(&app, "term-exit");
            let out: Out = Arc::default();
            let sink = out.clone();
            let handle = app.handle().clone();
            let id_slot: Arc<Mutex<String>> = Arc::default();
            let ack_id = id_slot.clone();
            let late: Arc<Mutex<usize>> = Arc::default();
            let late_sink = late.clone();
            let on_data = Channel::new(move |body| {
                if let InvokeResponseBody::Raw(b) = body {
                    // Slow screen: let flushing the queued output take longer than the 300 ms close wait.
                    std::thread::sleep(std::time::Duration::from_millis(5));
                    let id = ack_id.lock().unwrap().clone();
                    let terms = handle.state::<crate::term::Terminals>();
                    if !id.is_empty() && !terms.contains(&id) {
                        *late_sink.lock().unwrap() += b.len();
                    }
                    sink.lock().unwrap().extend_from_slice(&b);
                    crate::term::term_ack(terms, id, b.len(), 0);
                }
                Ok(())
            });
            let id = local_open_sync(
                app.handle().clone(),
                Some(test_shell()),
                None,
                80,
                24,
                on_data,
            )
            .unwrap();
            *id_slot.lock().unwrap() = id.clone();
            send(
                &app,
                &id,
                "yes 0123456789abcdef | head -c 6000000; echo END-''MARK; exit 0",
            );
            wait_event(&app, &exits, "termId", &id);
            assert!(text(&out).contains("END-MARK"));
            assert_eq!(*late.lock().unwrap(), 0, "bytes after exit");
        }

        #[test]
        fn pty_close_kills_shell() {
            let app = mock_app();
            let exits = collect(&app, "term-exit");
            let (id, out) = open(&app, None, 80, 24).unwrap();
            send(&app, &id, "echo ready-$((40+2))");
            wait_output(&app, &out, "ready-42");

            term_close(app.state(), id.clone()).unwrap();
            assert!(term_write(app.state(), id.clone(), "x".into()).is_err());
            // A process ended by SIGHUP is reported as code 1 by portable-pty.
            assert_eq!(wait_event(&app, &exits, "termId", &id)["code"], 1);
            term_close(app.state(), id).unwrap();
        }

        /// Nothing is typed into the terminal on closing: a waiting prompt must not be answered by it.
        #[test]
        fn pty_close_sends_no_input() {
            let app = mock_app();
            let dir = tempfile::tempdir().unwrap();
            let (id, out) = open(&app, Some(dir.path()), 80, 24).unwrap();
            send(
                &app,
                &id,
                "sh -c 'trap \"\" HUP; echo ask-$((40+2)); if read -r a; then : > answered; fi; : > ended'",
            );
            wait_output(&app, &out, "ask-42");
            term_close(app.state(), id).unwrap();
            // The program sees the terminal hang up, as in any other terminal, instead of staying behind.
            wait_until(&app, "the prompt ended", || {
                dir.path().join("ended").exists()
            });
            assert!(!dir.path().join("answered").exists());
        }

        /// Programs that outlive the shell do not keep the reader (and its output) running after the tab is gone.
        #[test]
        fn pty_reader_ends_with_the_terminal() {
            for exit in [false, true] {
                let app = mock_app();
                let exits = collect(&app, "term-exit");
                let (id, out) = open(&app, None, 80, 24).unwrap();
                send(
                    &app,
                    &id,
                    "sh -c 'trap \"\" HUP; while echo tick; do sleep 0.05; done' & echo bg-$((40+2))",
                );
                wait_output(&app, &out, "bg-42");
                wait_output(&app, &out, "tick");
                if exit {
                    send(&app, &id, "exit");
                } else {
                    term_close(app.state(), id.clone()).unwrap();
                }
                wait_event(&app, &exits, "termId", &id);
                // The reader's threads own the output channel, so it is freed when they end.
                wait_until(&app, "reader ended", || Arc::strong_count(&out) == 1);
            }
        }

        #[test]
        fn pty_close_kills_shell_ignoring_hup() {
            let app = mock_app();
            let exits = collect(&app, "term-exit");
            let (id, out) = open(&app, None, 80, 24).unwrap();
            send(&app, &id, "trap '' HUP; echo trapped-$((40+2))");
            wait_output(&app, &out, "trapped-42");

            term_close(app.state(), id.clone()).unwrap();
            // SIGHUP is ignored; after ~2 s it ends with SIGKILL and term-exit arrives.
            assert!(wait_event(&app, &exits, "termId", &id)["termId"] == id);
        }

        #[test]
        fn pty_many_sessions() {
            let app = mock_app();
            let exits = collect(&app, "term-exit");
            let sessions: Vec<(String, Out)> =
                (0..8).map(|_| open(&app, None, 80, 24).unwrap()).collect();
            for (i, (id, _)) in sessions.iter().enumerate() {
                send(&app, id, &format!("echo session-{i}-$((1+{i}))"));
            }
            for (i, (_, out)) in sessions.iter().enumerate() {
                wait_output(&app, out, &format!("session-{i}-{}", i + 1));
            }
            // Outputs do not mix.
            for (i, (_, out)) in sessions.iter().enumerate() {
                let t = text(out);
                assert!(
                    (0..8)
                        .filter(|j| *j != i)
                        .all(|j| !t.contains(&format!("session-{j}-"))),
                    "{i}: {t}"
                );
            }
            for (i, (id, _)) in sessions.iter().enumerate() {
                send(&app, id, &format!("exit {}", i + 10));
            }
            for (i, (id, _)) in sessions.iter().enumerate() {
                assert_eq!(
                    wait_event(&app, &exits, "termId", id)["code"],
                    Value::from(i + 10)
                );
                assert!(term_write(app.state(), id.clone(), "x".into()).is_err());
            }
        }

        #[test]
        fn open_validation() {
            let app = mock_app();
            let dir = tempfile::tempdir().unwrap();
            let on_data = || Channel::new(|_| Ok(()));
            let open_with = |shell: Option<&str>, cwd: Option<&Path>| {
                local_open_sync(
                    app.handle().clone(),
                    shell.map(String::from),
                    cwd.map(|c| c.display().to_string()),
                    80,
                    24,
                    on_data(),
                )
            };
            // Only detected shells: a program not in the list, a relative name or a non-shell path is rejected.
            for bad in ["/bin/echo", "sh", "/usr/bin/tmux", "", "/bin/sh -c id"] {
                assert_eq!(
                    open_with(Some(bad), Some(dir.path())),
                    Err("err.local.shellNotAllowed".into()),
                    "{bad}"
                );
            }
            let missing = dir.path().join("missing");
            assert_eq!(open_with(None, Some(&missing)), Err("err.local.cwd".into()));
            let file = dir.path().join("file");
            std::fs::write(&file, "").unwrap();
            assert_eq!(open_with(None, Some(&file)), Err("err.local.cwd".into()));
        }

        /// Zero size is raised to 1x1; without cwd it starts in the home folder.
        #[test]
        fn pty_zero_size_and_home_cwd() {
            let app = mock_app();
            let exits = collect(&app, "term-exit");
            let (id, out) = open(&app, None, 0, 0).unwrap();
            send(&app, &id, "stty size; pwd -P");
            wait_output(&app, &out, "1 1");
            let home = app.path().home_dir().unwrap().canonicalize().unwrap();
            wait_output(&app, &out, &home.display().to_string());
            send(&app, &id, "exit");
            assert_eq!(wait_event(&app, &exits, "termId", &id)["code"], 0);
        }

        #[cfg(target_os = "linux")]
        #[test]
        fn read_term_cwds_skips_deleted_working_directory() {
            let app = mock_app();
            let exits = collect(&app, "term-exit");
            let dir = tempfile::tempdir().unwrap();
            let sub = dir.path().join("ephemeral");
            std::fs::create_dir(&sub).unwrap();
            let expected = sub.canonicalize().unwrap().display().to_string();
            let (id, out) = open(&app, Some(&sub), 80, 24).unwrap();
            send(&app, &id, "echo ready-cwd-$((1+1))");
            wait_output(&app, &out, "ready-cwd-2");

            let pid = app.state::<Terminals>().pid(&id).expect("live shell pid");
            let live = read_term_cwds(&[(id.clone(), pid)]);
            assert_eq!(live.get(&id).map(String::as_str), Some(expected.as_str()));

            std::fs::remove_dir(&sub).unwrap();
            let after_delete = read_term_cwds(&[(id.clone(), pid)]);
            assert!(
                !after_delete.contains_key(&id),
                "deleted cwd should be skipped, got {:?}",
                after_delete.get(&id)
            );

            term_close(app.state(), id.clone()).unwrap();
            wait_event(&app, &exits, "termId", &id);
        }

        #[test]
        fn extract_proc_hint_identifies_node_and_bun_wrapped_agents() {
            assert_eq!(extract_proc_hint(&[]), None);
            assert_eq!(
                extract_proc_hint(&[
                    "node",
                    "--no-warnings",
                    "/usr/local/lib/node_modules/opencode/dist/index.js"
                ]),
                Some("opencode".to_string())
            );
            assert_eq!(
                extract_proc_hint(&["node", "/opt/pi-coding-agent/bin/cli.mjs"]),
                Some("pi-coding-agent".to_string())
            );
            assert_eq!(
                extract_proc_hint(&["bun", "/home/u/.bun/bin/omp", "--continue"]),
                Some("omp".to_string())
            );
            assert_eq!(
                extract_proc_hint(&["node", "--version"]),
                Some("node".to_string())
            );
            assert_eq!(
                extract_proc_hint(&["/usr/local/bin/claude"]),
                Some("claude".to_string())
            );
        }

        #[test]
        fn parse_linux_stat_tpgid_handles_parens_in_comm_and_idle_shell() {
            // Process name containing spaces and closing parentheses must use rfind(')')
            assert_eq!(
                parse_linux_stat_tpgid("100 (Web Content (1)) S 1 100 100 34816 205 4194304", 100),
                Some(205)
            );
            // Foreground process group equals shell itself -> None
            assert_eq!(
                parse_linux_stat_tpgid("100 (zsh) S 1 100 100 34816 100 4194304", 100),
                None
            );
            // Detached / negative tpgid -> None
            assert_eq!(
                parse_linux_stat_tpgid("100 (zsh) S 1 100 100 0 -1 4194304", 100),
                None
            );
        }

        #[cfg(unix)]
        #[test]
        fn detect_agents_in_path_finds_only_executable_binaries() {
            use std::os::unix::fs::PermissionsExt;
            let dir = tempfile::tempdir().unwrap();
            let exe = dir.path().join("opencode");
            std::fs::write(&exe, "#!/bin/sh\n").unwrap();
            std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
            let non_exe = dir.path().join("omp");
            std::fs::write(&non_exe, "not executable").unwrap();
            std::fs::set_permissions(&non_exe, std::fs::Permissions::from_mode(0o644)).unwrap();

            // Relative PATH entries ("", ".") must be ignored; duplicate PATH dirs deduped; invalid names rejected
            let path_with_rel =
                std::env::join_paths([Path::new("."), Path::new(""), dir.path(), dir.path()])
                    .unwrap();
            let found = detect_agents_in_path(
                &[
                    "opencode".into(),
                    "omp".into(),
                    "../escape".into(),
                    ".".into(),
                    "..".into(),
                    "bad name".into(),
                    "a".repeat(65),
                ],
                Some(path_with_rel.as_os_str()),
            );
            assert_eq!(found, vec!["opencode".to_string()]);
            assert!(detect_agents_in_path(&["opencode".into()], None).is_empty());

            // More than 32 requested binaries are capped at 32
            let mut many: Vec<String> = (0..32).map(|i| format!("missing-{i}")).collect();
            many.push("opencode".into());
            assert!(detect_agents_in_path(&many, Some(dir.path().as_os_str())).is_empty());
        }
    }
}
