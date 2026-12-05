//! Yerel kabuk terminalleri (portable-pty: Linux pty / Windows ConPTY).
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager, Runtime, State};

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
    unix_shells(std::env::var("SHELL").ok(), &etc)
}

/// $SHELL önce, sonra /etc/shells sırası; yalnızca var olan mutlak yollu kabuklar.
#[cfg(unix)]
fn unix_shells(env_shell: Option<String>, etc_shells: &str) -> Vec<ShellInfo> {
    let candidates = env_shell
        .into_iter()
        .chain(etc_shells.lines().map(|l| l.trim().to_string()))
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
    windows_shells(&root, std::env::var_os("PATH").as_deref())
}

/// PATH'teki ilk pwsh.exe, sonra System32 kabukları; yalnızca var olanlar.
/// Saf yol işlemi olduğu için testler her platformda çalışır.
#[cfg(any(windows, test))]
fn windows_shells(system_root: &Path, path_var: Option<&std::ffi::OsStr>) -> Vec<ShellInfo> {
    let sys32 = system_root.join("System32");
    let pwsh = std::env::split_paths(path_var.unwrap_or_default())
        // Göreli PATH girdileri ("", ".") çalışma klasöründeki bir pwsh.exe'yi kabuk olarak kabul ettirir.
        .filter(|d| d.is_absolute())
        .map(|d| d.join("pwsh.exe"))
        .find(|p| p.is_file());
    pwsh.into_iter()
        .chain([
            sys32.join("WindowsPowerShell").join("v1.0").join("powershell.exe"),
            sys32.join("cmd.exe"),
            sys32.join("wsl.exe"),
        ])
        .filter(|p| p.is_file())
        .map(|p| shell_info(&p))
        .collect()
}

#[tauri::command]
pub async fn local_shells() -> CmdResult<Vec<ShellInfo>> {
    tokio::task::spawn_blocking(detect_shells)
        .await
        .map_err(|e| e.to_string())
}

struct LocalTerm {
    /// Çocuk süreç bitince bırakılır (Windows'ta ConPTY'yi kapatıp okuyucuya EOF verir).
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    writer: Mutex<Box<dyn Write + Send>>,
    /// Süreç bitip toplandıktan sonra None (yeniden kullanılmış PID'e sinyal gitmesin).
    killer: Arc<Mutex<Option<Box<dyn ChildKiller + Send + Sync>>>>,
    /// Yalnızca unix: SIGHUP'u yok sayan kabuğa SIGKILL için (Windows'ta kill zaten TerminateProcess).
    #[cfg_attr(not(unix), allow(dead_code))]
    pid: Option<u32>,
}

impl TermHandle for LocalTerm {
    fn write(&self, data: &[u8]) -> CmdResult<()> {
        let mut w = self.writer.lock().map_err(|_| "Terminal kilidi bozuk")?;
        w.write_all(data)
            .and_then(|_| w.flush())
            .map_err(|e| crate::err!("err.term.write", error = e))
    }

    fn resize(&self, cols: u16, rows: u16) -> CmdResult<()> {
        let master = self.master.lock().map_err(|_| "Terminal kilidi bozuk")?;
        match master.as_ref() {
            Some(m) => m
                .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
                .map_err(|e| crate::err!("err.term.resize", error = e)),
            None => Ok(()),
        }
    }

    fn close(&self) {
        // Master PTY hemen bırakılır: çekirdek ön plan süreç grubuna SIGHUP gönderir (Windows'ta ConPTY kapanır).
        if let Ok(mut master) = self.master.lock() {
            master.take();
        }
        if let Ok(mut killer) = self.killer.lock()
            && let Some(k) = killer.as_mut()
        {
            // Süreç zaten bitmişse hata beklenir; sonuç waiter iş parçacığından gelir.
            let _ = k.kill();
        }
        // SIGHUP'u yok sayan kabuk (trap '' HUP) veya arka plan çocuk süreçleri yetim kalmasın.
        #[cfg(unix)]
        if let Some(pid) = self.pid {
            let pgrp = format!("-{pid}");
            let _ = std::process::Command::new("/bin/kill")
                .args(["-HUP", "--", &pgrp])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status();
            let killer = self.killer.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(2));
                // Kilit tutulurken waiter süreci toplayıp killer'ı bırakamaz; Some ise süreç hâlâ bizim.
                if let Ok(k) = killer.lock()
                    && k.is_some()
                {
                    let pid_str = pid.to_string();
                    let _ = std::process::Command::new("/bin/kill")
                        .args(["-KILL", "--", &pgrp, &pid_str])
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null())
                        .status();
                }
            });
        }
    }
}

#[tauri::command(async)]
pub fn local_open<R: Runtime>(
    app: AppHandle<R>,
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
        Some(s) => shells.into_iter().find(|i| i.path == s).ok_or("err.local.shellNotAllowed")?,
        None => shells.into_iter().next().ok_or("err.local.noShell")?,
    };
    let cwd = match cwd {
        Some(c) => PathBuf::from(c),
        None => app.path().home_dir().map_err(|e| crate::err!("err.fs.home", error = e))?,
    };
    if !cwd.is_dir() {
        return Err("err.local.cwd".into());
    }

    let pair = native_pty_system()
        .openpty(PtySize { rows: rows.max(1), cols: cols.max(1), pixel_width: 0, pixel_height: 0 })
        .map_err(|e| crate::err!("err.local.open", error = e))?;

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
        .map_err(|e| crate::err!("err.term.shell", error = e))?;
    // Slave ucu bizde açık kalırsa süreç bitince okuyucu EOF almaz.
    drop(pair.slave);

    let killer = child.clone_killer();
    let pid = child.process_id();
    let setup = pair.master.try_clone_reader().and_then(|r| Ok((r, pair.master.take_writer()?)));
    let (mut reader, writer) = match setup {
        Ok(rw) => rw,
        Err(e) => {
            let mut killer = killer;
            let _ = killer.kill();
            let _ = child.wait();
            return Err(crate::err!("err.local.open", error = e));
        }
    };

    let id = Terminals::new_id();
    let handle = Arc::new(LocalTerm {
        master: Mutex::new(Some(pair.master)),
        writer: Mutex::new(writer),
        killer: Arc::new(Mutex::new(Some(killer))),
        pid,
    });
    terms.insert(id.clone(), handle.clone());

    let log_id = id.clone();
    let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
    std::thread::spawn(move || {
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
        let _ = done_tx.send(());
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
        // Kalan çıktının akması için kısa süre bekle; arka planda süreç PTY'yi açık tutsa bile sekme sonsuza kadar asılı kalmasın.
        let _ = done_rx.recv_timeout(std::time::Duration::from_millis(300));
        term::finished(&app, &term_id, code);
    });

    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_info_json() {
        let v = serde_json::to_value(shell_info(Path::new("/usr/bin/bash"))).unwrap();
        assert_eq!(v, serde_json::json!({"name": "bash", "path": "/usr/bin/bash"}));
        crate::types::api_ts::assert_matches("ShellInfo", &v);
        // Uzantı adda görünmez; adsız yol kendisiyle adlandırılır.
        assert_eq!(shell_info(Path::new("pwsh.exe")).name, "pwsh");
        assert_eq!(shell_info(Path::new("/")).name, "/");
    }

    /// Windows algılaması saf yol işlemidir: sahte SystemRoot ve PATH ile her platformda sınanır.
    #[test]
    fn windows_shell_detection() {
        let root = tempfile::tempdir().unwrap();
        let sys32 = root.path().join("System32");
        let ps_dir = sys32.join("WindowsPowerShell").join("v1.0");
        std::fs::create_dir_all(&ps_dir).unwrap();
        std::fs::write(ps_dir.join("powershell.exe"), "").unwrap();
        std::fs::write(sys32.join("cmd.exe"), "").unwrap();
        // wsl.exe klasör: dosya olmadığı için atlanır.
        std::fs::create_dir(sys32.join("wsl.exe")).unwrap();

        let names = |path: Option<&std::ffi::OsStr>| -> Vec<String> {
            windows_shells(root.path(), path).into_iter().map(|s| s.name).collect()
        };
        assert_eq!(names(None), ["powershell", "cmd"]);

        let empty = tempfile::tempdir().unwrap();
        let pwsh1 = tempfile::tempdir().unwrap();
        let pwsh2 = tempfile::tempdir().unwrap();
        std::fs::write(pwsh1.path().join("pwsh.exe"), "").unwrap();
        std::fs::write(pwsh2.path().join("pwsh.exe"), "").unwrap();
        let path = std::env::join_paths([empty.path(), pwsh1.path(), pwsh2.path()]).unwrap();
        let shells = windows_shells(root.path(), Some(&path));
        // PATH'teki ilk pwsh önce gelir; System32 kabukları sabit sırada.
        assert_eq!(shells.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), ["pwsh", "powershell", "cmd"]);
        assert_eq!(shells[0].path, pwsh1.path().join("pwsh.exe").display().to_string());
        assert_eq!(shells[2].path, sys32.join("cmd.exe").display().to_string());

        // SystemRoot yoksa yalnızca PATH'teki pwsh.
        assert_eq!(windows_shells(&root.path().join("yok"), Some(&path)).len(), 1);
    }

    /// Göreli PATH girdisi (çalışma klasörüne göre çözülür) pwsh.exe olarak kabul edilmez.
    #[cfg(unix)]
    #[test]
    fn windows_shell_detection_ignores_relative_path() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("pwsh.exe"), "").unwrap();
        let cwd = std::env::current_dir().unwrap();
        let up: PathBuf = cwd.components().skip(1).map(|_| "..").collect();
        let relative = up.join(dir.path().strip_prefix("/").unwrap());
        assert!(relative.is_relative() && relative.join("pwsh.exe").is_file());
        assert!(windows_shells(Path::new("/yok"), Some(relative.as_os_str())).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn login_shell_filter() {
        for ok in ["/bin/bash", "/usr/bin/zsh", "/usr/bin/fish"] {
            assert!(is_login_shell(Path::new(ok)), "{ok}");
        }
        for bad in ["/usr/bin/tmux", "/usr/bin/screen", "/usr/bin/git-shell", "/sbin/nologin", "/bin/false", "/"] {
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
        std::os::unix::fs::symlink(d.path().join("yok"), d.path().join("broken")).unwrap();

        let etc = format!(
            "# /etc/shells: geçerli giriş kabukları\n\n  {sh}  \n{link}\n{tmux}\n{nologin}\n{dir}\n{broken}\n{missing}\nrelative/sh\n{zsh}\n",
            sh = p("sh"),
            link = p("sh-link"),
            tmux = p("tmux"),
            nologin = p("nologin"),
            dir = p("dir"),
            broken = p("broken"),
            missing = p("missing"),
            zsh = p("zsh"),
        );
        let paths = |env: Option<String>| -> Vec<String> { unix_shells(env, &etc).into_iter().map(|s| s.path).collect() };
        // Boşluklar kırpılır; yorum, göreli yol, kabuk olmayan, klasör, eksik ve aynı dosyaya bağlantı atlanır.
        assert_eq!(paths(None), [p("sh"), p("zsh")]);
        // $SHELL önce gelir ve listede tekrarlanmaz.
        assert_eq!(paths(Some(p("zsh"))), [p("zsh"), p("sh")]);
        // Bağlantı üzerinden verilen $SHELL kendi yoluyla görünür; hedefi tekrar listelenmez.
        assert_eq!(paths(Some(p("sh-link"))), [p("sh-link"), p("zsh")]);
        // Geçersiz $SHELL yok sayılır.
        assert_eq!(paths(Some("zsh".into())), [p("sh"), p("zsh")]);
        assert_eq!(paths(Some(p("tmux"))), [p("sh"), p("zsh")]);
        assert!(unix_shells(None, "").is_empty());
        assert_eq!(unix_shells(None, &etc)[1].name, "zsh");
    }

    /// Gerçek PTY testleri: sahte (MockRuntime) Tauri uygulamasıyla, ekran gerekmez.
    #[cfg(unix)]
    mod pty {
        use std::sync::Mutex;

        use serde_json::Value;
        use tauri::test::MockRuntime;

        use super::*;
        use crate::term::testing::*;
        use crate::term::{term_close, term_resize, term_write};

        type Out = Arc<Mutex<Vec<u8>>>;

        /// Algılanan kabuklardan POSIX uyumlu olanı (yoksa ilkini) seçer.
        fn test_shell() -> String {
            let shells = detect_shells();
            assert!(!shells.is_empty(), "/etc/shells veya $SHELL ile en az bir kabuk gerekli");
            shells
                .iter()
                .find(|s| matches!(s.name.as_str(), "sh" | "dash" | "bash"))
                .unwrap_or(&shells[0])
                .path
                .clone()
        }

        fn open(app: &tauri::App<MockRuntime>, cwd: Option<&Path>, cols: u16, rows: u16) -> CmdResult<(String, Out)> {
            let out: Out = Arc::default();
            let sink = out.clone();
            let on_data = Channel::new(move |body| {
                if let InvokeResponseBody::Raw(b) = body {
                    sink.lock().unwrap().extend_from_slice(&b);
                }
                Ok(())
            });
            let cwd = cwd.map(|c| c.display().to_string());
            let id = local_open(app.handle().clone(), app.state(), Some(test_shell()), cwd, cols, rows, on_data)?;
            Ok((id, out))
        }

        fn text(out: &Out) -> String {
            String::from_utf8_lossy(&out.lock().unwrap()).into_owned()
        }

        fn wait_output(app: &tauri::App<MockRuntime>, out: &Out, needle: &str) {
            wait_until(app, &format!("çıktıda {needle:?}"), || text(out).contains(needle));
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

            // Terminal girdiyi yankılar ('' ile), kabuk komutu çalıştırır ('' olmadan).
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
            wait_output(&app, &out, &dir.path().canonicalize().unwrap().display().to_string());

            send(&app, &id, "exit 3");
            assert_eq!(wait_event(&app, &exits, "termId", &id), serde_json::json!({"termId": id, "code": 3}));
            // Kayıt silinir: sızan oturum kalmaz.
            assert!(term_write(app.state(), id.clone(), "x".into()).is_err());
            assert!(term_resize(app.state(), id, 80, 24).is_err());
        }

        #[test]
        fn pty_close_kills_shell() {
            let app = mock_app();
            let exits = collect(&app, "term-exit");
            let (id, out) = open(&app, None, 80, 24).unwrap();
            send(&app, &id, "echo hazir-$((40+2))");
            wait_output(&app, &out, "hazir-42");

            term_close(app.state(), id.clone()).unwrap();
            assert!(term_write(app.state(), id.clone(), "x".into()).is_err());
            // SIGHUP ile sonlanan süreç portable-pty'de 1 koduyla raporlanır.
            assert_eq!(wait_event(&app, &exits, "termId", &id)["code"], 1);
            term_close(app.state(), id).unwrap();
        }

        #[test]
        fn pty_close_kills_shell_ignoring_hup() {
            let app = mock_app();
            let exits = collect(&app, "term-exit");
            let (id, out) = open(&app, None, 80, 24).unwrap();
            send(&app, &id, "trap '' HUP; echo tuzak-$((40+2))");
            wait_output(&app, &out, "tuzak-42");

            term_close(app.state(), id.clone()).unwrap();
            // SIGHUP yok sayılır; ~2 sn sonra SIGKILL ile sonlanır ve term-exit gelir.
            assert!(wait_event(&app, &exits, "termId", &id)["termId"] == id);
        }

        #[test]
        fn pty_many_sessions() {
            let app = mock_app();
            let exits = collect(&app, "term-exit");
            let sessions: Vec<(String, Out)> = (0..8).map(|_| open(&app, None, 80, 24).unwrap()).collect();
            for (i, (id, _)) in sessions.iter().enumerate() {
                send(&app, id, &format!("echo oturum-{i}-$((1+{i}))"));
            }
            for (i, (_, out)) in sessions.iter().enumerate() {
                wait_output(&app, out, &format!("oturum-{i}-{}", i + 1));
            }
            // Çıktılar karışmaz.
            for (i, (_, out)) in sessions.iter().enumerate() {
                let t = text(out);
                assert!((0..8).filter(|j| *j != i).all(|j| !t.contains(&format!("oturum-{j}-"))), "{i}: {t}");
            }
            for (i, (id, _)) in sessions.iter().enumerate() {
                send(&app, id, &format!("exit {}", i + 10));
            }
            for (i, (id, _)) in sessions.iter().enumerate() {
                assert_eq!(wait_event(&app, &exits, "termId", id)["code"], Value::from(i + 10));
                assert!(term_write(app.state(), id.clone(), "x".into()).is_err());
            }
        }

        #[test]
        fn open_validation() {
            let app = mock_app();
            let dir = tempfile::tempdir().unwrap();
            let on_data = || Channel::new(|_| Ok(()));
            let open_with = |shell: Option<&str>, cwd: Option<&Path>| {
                local_open(
                    app.handle().clone(),
                    app.state(),
                    shell.map(String::from),
                    cwd.map(|c| c.display().to_string()),
                    80,
                    24,
                    on_data(),
                )
            };
            // Yalnızca algılanan kabuklar: listede olmayan program, göreli ad veya kabuk olmayan yol reddedilir.
            for bad in ["/bin/echo", "sh", "/usr/bin/tmux", "", "/bin/sh -c id"] {
                assert_eq!(open_with(Some(bad), Some(dir.path())), Err("err.local.shellNotAllowed".into()), "{bad}");
            }
            let missing = dir.path().join("yok");
            assert_eq!(open_with(None, Some(&missing)), Err("err.local.cwd".into()));
            let file = dir.path().join("dosya");
            std::fs::write(&file, "").unwrap();
            assert_eq!(open_with(None, Some(&file)), Err("err.local.cwd".into()));
        }

        /// Sıfır boyut 1x1'e yükseltilir; cwd verilmezse ev klasöründe başlar.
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
    }
}
