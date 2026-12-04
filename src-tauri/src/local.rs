//! Yerel kabuk terminalleri (portable-pty: Linux pty / Windows ConPTY).
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager, State};

use crate::term::{self, TermHandle, Terminals};
use crate::types::CmdResult;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ShellInfo {
    pub name: String,
    pub path: String,
}

fn shell_info(path: &Path) -> ShellInfo {
    let name = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.display().to_string());
    ShellInfo { name, path: path.display().to_string() }
}

/// /etc/shells kabuk olmayan girdiler de içerebilir (tmux, screen, git-shell...).
#[cfg(unix)]
fn is_login_shell(path: &Path) -> bool {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    !matches!(name, "" | "tmux" | "screen" | "git-shell" | "nologin" | "false")
}

#[cfg(unix)]
fn detect_shells() -> Vec<ShellInfo> {
    let etc = std::fs::read_to_string("/etc/shells").unwrap_or_default();
    let candidates = std::env::var("SHELL")
        .ok()
        .into_iter()
        .chain(etc.lines().map(|l| l.trim().to_string()))
        .filter(|l| l.starts_with('/') && is_login_shell(Path::new(l)));

    // /bin → /usr/bin gibi bağlantılar aynı kabuğu iki kez göstermesin.
    let mut seen = Vec::new();
    let mut shells = Vec::new();
    for c in candidates {
        let Ok(real) = std::fs::canonicalize(&c) else { continue };
        if real.is_file() && !seen.contains(&real) {
            seen.push(real);
            shells.push(shell_info(Path::new(&c)));
        }
    }
    shells
}

#[cfg(windows)]
fn detect_shells() -> Vec<ShellInfo> {
    let root = PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()));
    let sys32 = root.join("System32");
    let pwsh = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).map(|d| d.join("pwsh.exe")).collect::<Vec<_>>())
        .unwrap_or_default()
        .into_iter()
        .find(|p| p.is_file());
    pwsh.into_iter()
        .chain([
            sys32.join("WindowsPowerShell\\v1.0\\powershell.exe"),
            sys32.join("cmd.exe"),
            sys32.join("wsl.exe"),
        ])
        .filter(|p| p.is_file())
        .map(|p| shell_info(&p))
        .collect()
}

#[tauri::command]
pub fn local_shells() -> CmdResult<Vec<ShellInfo>> {
    Ok(detect_shells())
}

struct LocalTerm {
    /// Çocuk süreç bitince bırakılır (Windows'ta ConPTY'yi kapatıp okuyucuya EOF verir).
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    writer: Mutex<Box<dyn Write + Send>>,
    /// Süreç bitip toplandıktan sonra None (yeniden kullanılmış PID'e sinyal gitmesin).
    killer: Mutex<Option<Box<dyn ChildKiller + Send + Sync>>>,
}

impl TermHandle for LocalTerm {
    fn write(&self, data: &[u8]) -> CmdResult<()> {
        let mut w = self.writer.lock().map_err(|_| "Terminal kilidi bozuk")?;
        w.write_all(data)
            .and_then(|_| w.flush())
            .map_err(|e| format!("Terminale yazılamadı: {e}"))
    }

    fn resize(&self, cols: u16, rows: u16) -> CmdResult<()> {
        let master = self.master.lock().map_err(|_| "Terminal kilidi bozuk")?;
        match master.as_ref() {
            Some(m) => m
                .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
                .map_err(|e| format!("Terminal boyutlandırılamadı: {e}")),
            None => Ok(()),
        }
    }

    fn close(&self) {
        if let Ok(mut killer) = self.killer.lock()
            && let Some(k) = killer.as_mut()
        {
            // Süreç zaten bitmişse hata beklenir; sonuç waiter iş parçacığından gelir.
            let _ = k.kill();
        }
    }
}

#[tauri::command]
pub fn local_open(
    app: AppHandle,
    terms: State<'_, Terminals>,
    shell: Option<String>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    on_data: Channel,
) -> CmdResult<String> {
    // Webview yalnızca algılanan kabuklardan birini çalıştırabilir.
    let shells = detect_shells();
    let shell = match shell {
        Some(s) => shells.into_iter().find(|i| i.path == s).ok_or("İzin verilmeyen kabuk")?,
        None => shells.into_iter().next().ok_or("Kullanılabilir kabuk bulunamadı")?,
    };
    let cwd = match cwd {
        Some(c) => PathBuf::from(c),
        None => app.path().home_dir().map_err(|e| format!("Ev klasörü bulunamadı: {e}"))?,
    };
    if !cwd.is_dir() {
        return Err("Çalışma klasörü bulunamadı".into());
    }

    let pair = native_pty_system()
        .openpty(PtySize { rows: rows.max(1), cols: cols.max(1), pixel_width: 0, pixel_height: 0 })
        .map_err(|e| format!("Terminal açılamadı: {e}"))?;

    let mut cmd = CommandBuilder::new(&shell.path);
    if cfg!(unix) && matches!(shell.name.as_str(), "bash" | "zsh" | "fish") {
        cmd.arg("-l");
    }
    cmd.cwd(&cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");

    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("Kabuk başlatılamadı: {e}"))?;
    // Slave ucu bizde açık kalırsa süreç bitince okuyucu EOF almaz.
    drop(pair.slave);

    let killer = child.clone_killer();
    let setup = pair.master.try_clone_reader().and_then(|r| Ok((r, pair.master.take_writer()?)));
    let (mut reader, writer) = match setup {
        Ok(rw) => rw,
        Err(e) => {
            let mut killer = killer;
            let _ = killer.kill();
            let _ = child.wait();
            return Err(format!("Terminal açılamadı: {e}"));
        }
    };

    let id = Terminals::new_id();
    let handle = Arc::new(LocalTerm {
        master: Mutex::new(Some(pair.master)),
        writer: Mutex::new(writer),
        killer: Mutex::new(Some(killer)),
    });
    terms.insert(id.clone(), handle.clone());

    let log_id = id.clone();
    let reader_thread = std::thread::spawn(move || {
        let mut buf = vec![0u8; 16 * 1024];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    crate::session_log::tee(&log_id, &buf[..n]);
                    if on_data.send(InvokeResponseBody::Raw(buf[..n].to_vec())).is_err() {
                        break;
                    }
                }
            }
        }
    });

    let term_id = id.clone();
    std::thread::spawn(move || {
        let code = child.wait().ok().map(|s| s.exit_code() as i32);
        if let Ok(mut k) = handle.killer.lock() {
            k.take();
        }
        if let Ok(mut m) = handle.master.lock() {
            m.take();
        }
        // Kalan çıktı gönderilsin, sonra term-exit.
        let _ = reader_thread.join();
        term::finished(&app, &term_id, code);
    });

    Ok(id)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn login_shell_filter() {
        for ok in ["/bin/bash", "/usr/bin/zsh", "/usr/bin/fish"] {
            assert!(is_login_shell(Path::new(ok)), "{ok}");
        }
        for bad in ["/usr/bin/tmux", "/usr/bin/screen", "/usr/bin/git-shell", "/sbin/nologin", "/bin/false", "/"] {
            assert!(!is_login_shell(Path::new(bad)), "{bad}");
        }
    }
}
