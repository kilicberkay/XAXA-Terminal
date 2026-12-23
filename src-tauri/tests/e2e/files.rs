//! SFTP: folder transfer, special names, large files and progress, cancel, disconnect, permissions, symlinks,
//! text limits, rename/delete, concurrent transfers and external editor upload.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Instant;

use super::server::{BROKEN, DENIED, Gate, GateAt};
use super::*;
use crate::types::EntryKind;
use tauri::Listener;
use tokio::io::{AsyncBufReadExt, BufReader};

#[derive(Clone, Copy, PartialEq, Eq)]
enum FtpDownloadEnd {
    Success,
    Disconnect,
    Cancel,
    Timeout,
    ServerClosed,
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_disconnect_stops_incomplete_download() {
    ftp_download_fixture(FtpDownloadEnd::Disconnect).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_cancel_stops_download_and_keeps_session() {
    ftp_download_fixture(FtpDownloadEnd::Cancel).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_inactive_download_times_out_and_keeps_session() {
    ftp_download_fixture(FtpDownloadEnd::Timeout).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_server_close_during_download_keeps_session() {
    ftp_download_fixture(FtpDownloadEnd::ServerClosed).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_successful_transfers_keep_control_connection() {
    ftp_download_fixture(FtpDownloadEnd::Success).await;
}

/// FTP server whose firewall blocks passive data ports (PASV answers a port nobody listens on); LIST works over PORT.
/// Connects with `ftp_active`, lists "/" twice and returns the commands the server received.
async fn list_with_blocked_passive_ports(ftp_active: bool) -> Vec<String> {
    let control = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let server_port = control.local_addr().unwrap().port();
    let seen = Arc::new(Mutex::new(Vec::<String>::new()));
    {
        let seen = seen.clone();
        tokio::spawn(async move {
            let (stream, _) = control.accept().await.unwrap();
            let (rx, mut tx) = stream.into_split();
            tx.write_all(b"220 XAXA local FTP test\r\n").await.unwrap();
            let mut commands = BufReader::new(rx).lines();
            let mut active_addr = None;
            while let Some(line) = commands.next_line().await.unwrap() {
                let cmd = line.split(' ').next().unwrap().to_string();
                seen.lock().unwrap().push(cmd.clone());
                let response = match cmd.as_str() {
                    "USER" => "331 Password required\r\n".into(),
                    "PASS" => "230 Logged in\r\n".into(),
                    "TYPE" | "NOOP" => "200 OK\r\n".into(),
                    "PASV" => {
                        // Port nobody listens on: the client's connection is refused (like a blocking firewall).
                        let closed = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
                        let [high, low] = closed.local_addr().unwrap().port().to_be_bytes();
                        drop(closed);
                        format!("227 Passive (127,0,0,1,{high},{low})\r\n")
                    }
                    "PORT" => {
                        let n: Vec<u16> = line[5..]
                            .split(',')
                            .map(|p| p.trim().parse().unwrap())
                            .collect();
                        active_addr = Some(format!(
                            "{}.{}.{}.{}:{}",
                            n[0],
                            n[1],
                            n[2],
                            n[3],
                            n[4] * 256 + n[5]
                        ));
                        "200 PORT OK\r\n".into()
                    }
                    "LIST" => {
                        tx.write_all(b"150 Data\r\n").await.unwrap();
                        let mut data = tokio::net::TcpStream::connect(active_addr.take().unwrap())
                            .await
                            .unwrap();
                        data.write_all(b"-rw-r--r-- 1 u g 3 Jan 01 00:00 a.txt\r\n")
                            .await
                            .unwrap();
                        data.shutdown().await.unwrap();
                        "226 Done\r\n".into()
                    }
                    "QUIT" => {
                        tx.write_all(b"221 Closed\r\n").await.unwrap();
                        return;
                    }
                    _ => "500 Not supported\r\n".into(),
                };
                tx.write_all(response.as_bytes()).await.unwrap();
            }
        });
    }
    let request = serde_json::from_value(json!({
        "host": "127.0.0.1", "port": server_port, "protocol": "ftp",
        "username": "xaxa", "secret": "test-password", "saveSecret": false, "ftpActive": ftp_active
    }))
    .unwrap();
    let conn = ftp::ftp_connect(app().clone(), app().state(), request)
        .await
        .unwrap();
    for _ in 0..2 {
        let entries = ftp::ftp_list(app().state(), conn.clone(), "/".into())
            .await
            .unwrap();
        assert_eq!(
            entries.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(),
            ["a.txt"]
        );
    }
    ftp::ftp_disconnect(app().state(), conn).await.unwrap();
    seen.lock().unwrap().clone()
}

/// When the server firewall blocks passive data ports (PASV port refused) the session switches to active mode (PORT);
/// the listing succeeds, the session stays open and later commands use active mode directly.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_falls_back_to_active_when_passive_port_is_blocked() {
    let cmds = list_with_blocked_passive_ports(false).await;
    let count = |c: &str| cmds.iter().filter(|x| *x == c).count();
    assert_eq!(count("PASV"), 1, "{cmds:?}");
    // The liveness check before switching: PASV, NOOP, PORT (keep-alive NOOPs may follow later).
    let pasv = cmds.iter().position(|c| c == "PASV").unwrap();
    assert_eq!(cmds[pasv + 1..pasv + 3], ["NOOP", "PORT"], "{cmds:?}");
    assert_eq!(count("PORT"), 2, "{cmds:?}");
}

/// A profile set to active mode never tries passive mode, so there is no wait for a blocked passive port.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_active_profile_starts_in_active_mode() {
    let cmds = list_with_blocked_passive_ports(true).await;
    let count = |c: &str| cmds.iter().filter(|x| *x == c).count();
    assert_eq!((count("PASV"), count("PORT")), (0, 2), "{cmds:?}");
}

/// Windows reports a client that closed with unread data as a reset instead of EOF: both mean the client is done.
fn or_closed<T>(result: std::io::Result<T>, closed: T) -> T {
    use std::io::ErrorKind::{BrokenPipe, ConnectionAborted, ConnectionReset};
    match result {
        Err(e) if matches!(e.kind(), ConnectionReset | ConnectionAborted | BrokenPipe) => closed,
        result => result.unwrap(),
    }
}

async fn ftp_download_fixture(end: FtpDownloadEnd) {
    let control = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let server_port = control.local_addr().unwrap().port();
    let (started, active) = tokio::sync::oneshot::channel();
    let started = Arc::new(Mutex::new(Some(started)));
    // Browsing and transfer use separate control connections: each is served in its own task.
    let handlers = Arc::new(Mutex::new(Vec::new()));
    let accept = {
        let handlers = handlers.clone();
        tokio::spawn(async move {
            loop {
                let (stream, _) = control.accept().await.unwrap();
                let started = started.clone();
                handlers.lock().unwrap().push(tokio::spawn(async move {
                    let (rx, mut tx) = stream.into_split();
                    tx.write_all(b"220 XAXA local FTP test\r\n").await.unwrap();
                    let mut commands = BufReader::new(rx).lines();
                    let mut data_listener = None;
                    while let Some(line) = or_closed(commands.next_line().await, None) {
                        let response = match line.split(' ').next().unwrap() {
                            "USER" => "331 Password required\r\n".into(),
                            "PASS" => "230 Logged in\r\n".into(),
                            "TYPE" => "200 Type set\r\n".into(),
                            "SIZE" => "213 8\r\n".into(),
                            "PASV" => {
                                let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
                                let [high, low] =
                                    listener.local_addr().unwrap().port().to_be_bytes();
                                data_listener = Some(listener);
                                format!("227 Passive (127,0,0,1,{high},{low})\r\n")
                            }
                            "RETR" => {
                                tx.write_all(b"150 Transfer started\r\n").await.unwrap();
                                let (mut data, _) =
                                    data_listener.take().unwrap().accept().await.unwrap();
                                if end == FtpDownloadEnd::Success {
                                    data.write_all(b"all data").await.unwrap();
                                    data.shutdown().await.unwrap();
                                    "226 Transfer complete\r\n".into()
                                } else if end == FtpDownloadEnd::ServerClosed {
                                    data.write_all(b"1st").await.unwrap();
                                    data.shutdown().await.unwrap();
                                    tx.write_all(b"421 Service closing\r\n").await.unwrap();
                                    return;
                                } else {
                                    data.write_all(b"1st").await.unwrap();
                                    let started = started.lock().unwrap().take().unwrap();
                                    started.send(()).unwrap();
                                    assert_eq!(or_closed(data.read(&mut [0]).await, 0), 0);
                                    assert!(or_closed(commands.next_line().await, None).is_none());
                                    return;
                                }
                            }
                            "STOR" => {
                                tx.write_all(b"150 Transfer started\r\n").await.unwrap();
                                let (mut data, _) =
                                    data_listener.take().unwrap().accept().await.unwrap();
                                let mut bytes = Vec::new();
                                data.read_to_end(&mut bytes).await.unwrap();
                                assert_eq!(bytes, b"all data");
                                "226 Transfer complete\r\n".into()
                            }
                            "PWD" => "257 \"/\" Current directory\r\n".into(),
                            "QUIT" => {
                                or_closed(tx.write_all(b"221 Closed\r\n").await, ());
                                return;
                            }
                            _ => "500 Not supported\r\n".into(),
                        };
                        or_closed(tx.write_all(response.as_bytes()).await, ());
                    }
                }));
            }
        })
    };
    // Stops the accept loop and waits for the assertions in the connection tasks.
    let server = async move {
        accept.abort();
        let tasks: Vec<_> = handlers.lock().unwrap().drain(..).collect();
        for task in tasks {
            tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
        }
    };
    let request = serde_json::from_value(json!({
        "host": "127.0.0.1", "port": server_port, "protocol": "ftp",
        "username": "xaxa", "secret": "test-password", "saveSecret": false
    }))
    .unwrap();
    let conn = ftp::ftp_connect(app().clone(), app().state(), request)
        .await
        .unwrap();
    let (send_close, recv_close) = tokio::sync::oneshot::channel();
    let listener = app().once("ftp-closed", move |event| {
        let _ = send_close.send(event.payload().to_owned());
    });
    // Cancel looks up the id across all connections: parallel tests must not share an id.
    let id = match end {
        FtpDownloadEnd::Cancel => "ftp-cancel",
        // A cut-off download keeps its part under its id: the two must not replace each other's
        FtpDownloadEnd::Timeout => "ftp-timeout",
        FtpDownloadEnd::ServerClosed => "ftp-server-closed",
        _ => "ftp-drop",
    };
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("target.txt");
    std::fs::write(&dest, b"keep-me").unwrap();
    let task = {
        let conn = conn.clone();
        let dest = dest.to_string_lossy().into_owned();
        tokio::spawn(async move {
            ftp::ftp_download(
                app().clone(),
                app().state(),
                conn,
                "/source.txt".into(),
                dest,
                id.into(),
                false,
                None,
                None,
            )
            .await
        })
    };
    if end == FtpDownloadEnd::Success {
        tokio::time::timeout(WAIT, task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"all data");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        tokio::time::timeout(
            WAIT,
            ftp::ftp_upload(
                app().clone(),
                app().state(),
                conn.clone(),
                dest.to_string_lossy().into_owned(),
                "/target.txt".into(),
                "ftp-normal".into(),
                false,
                None,
                None,
            ),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(
            ftp::ftp_home(app().state(), conn.clone()).await,
            Ok("/".into())
        );
        ftp::ftp_disconnect(app().state(), conn).await.unwrap();
        app().unlisten(listener);
        server.await;
        return;
    }
    if end != FtpDownloadEnd::ServerClosed {
        tokio::time::timeout(WAIT, active).await.unwrap().unwrap();
        wait_until("FTP writing to the temp file", || {
            std::fs::read_dir(dir.path()).unwrap().flatten().any(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                name.starts_with(".xaxa-")
                    && name.ends_with(".part")
                    // DirEntry::metadata is a stale directory snapshot for an open file on Windows
                    && std::fs::metadata(e.path()).is_ok_and(|m| m.len() == 3)
            })
        })
        .await;
        // Transfer is on its own connection: browsing responds while a transfer is stuck.
        assert_eq!(
            tokio::time::timeout(
                Duration::from_secs(5),
                ftp::ftp_home(app().state(), conn.clone())
            )
            .await
            .expect("browsing must not wait for the transfer"),
            Ok("/".into())
        );
    }
    let expected = match end {
        FtpDownloadEnd::Disconnect => {
            ftp::ftp_disconnect(app().state(), conn.clone())
                .await
                .unwrap();
            (Duration::from_secs(1), "err.ftp.notFound")
        }
        FtpDownloadEnd::Cancel => {
            ftp::ftp_transfer_cancel(app().state(), id.into()).unwrap();
            (Duration::from_secs(1), "err.sftp.cancelled")
        }
        FtpDownloadEnd::Timeout => (Duration::from_secs(10), "err.sftp.timeout"),
        _ => (WAIT, "err.ftp.closedByServer"),
    };
    let result = tokio::time::timeout(expected.0, task)
        .await
        .expect("the pending FTP transfer should finish")
        .unwrap();
    // A server reply (421) carries {code, reply}; the key decides the outcome.
    let key = result
        .as_ref()
        .err()
        .map(|e| e.split('|').next().unwrap_or_default());
    assert_eq!(key, Some(expected.1), "unexpected result: {result:?}");
    // Losing the transfer connection does not close the main session: no ftp-closed, browsing continues.
    assert!(
        tokio::time::timeout(Duration::from_millis(300), recv_close)
            .await
            .is_err(),
        "a transfer error must not close the main session"
    );
    app().unlisten(listener);
    assert_eq!(std::fs::read(&dest).unwrap(), b"keep-me");
    // Cut off (not stopped) with the size known from SIZE: the part is kept for resuming, until discarded
    if matches!(end, FtpDownloadEnd::Timeout | FtpDownloadEnd::ServerClosed) {
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
        sftp::transfer_discard(app().state(), app().state(), app().state(), id.into(), None)
            .await
            .unwrap();
    }
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    let home = ftp::ftp_home(app().state(), conn.clone()).await;
    if end == FtpDownloadEnd::Disconnect {
        assert_eq!(home, Err("err.ftp.notFound".into()));
    } else {
        assert_eq!(home, Ok("/".into()));
        ftp::ftp_disconnect(app().state(), conn).await.unwrap();
    }
    server.await;
}

/// Small FTP server over an in-memory tree: path → file contents, or None for a directory.
type MemFs = Arc<Mutex<BTreeMap<String, Option<Vec<u8>>>>>;

/// Handle of a running `mem_ftp_server`.
struct MemFtp {
    port: u16,
    /// Every command line received, on all connections.
    log: Arc<Mutex<Vec<String>>>,
    /// Bumping it makes every connection opened before answer its next command with 421 and close (an idle timeout).
    generation: Arc<AtomicUsize>,
    /// Refuse REST and APPE (502), like a server without resume support.
    no_resume: Arc<AtomicBool>,
}

impl MemFtp {
    fn count(&self, prefix: &str) -> usize {
        let log = self.log.lock().unwrap();
        log.iter().filter(|l| l.starts_with(prefix)).count()
    }
}

/// Like vsftpd, a plain LIST hides dotfiles (`LIST -a` shows them). With `mlsd` the server advertises MLST in FEAT and
/// serves MLSD instead. A name containing U+FFFD stands for a legacy-codepage name the client decoded lossily: the
/// server cannot find it (550). The first RETR of a path containing "half" sends half of the file and the first STOR
/// stores the first `HALF_UPLOAD` bytes, then both hang (an interrupted transfer); later ones run normally.
async fn mem_ftp_server(fs: MemFs, mlsd: bool) -> MemFtp {
    let control = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let server = MemFtp {
        port: control.local_addr().unwrap().port(),
        log: Arc::default(),
        generation: Arc::default(),
        no_resume: Arc::default(),
    };
    let (log, generation) = (server.log.clone(), server.generation.clone());
    let no_resume = server.no_resume.clone();
    let halted = Arc::new(Mutex::new(std::collections::HashSet::new()));
    tokio::spawn(async move {
        loop {
            let (stream, _) = control.accept().await.unwrap();
            let (fs, log, generation) = (fs.clone(), log.clone(), generation.clone());
            let (no_resume, halted) = (no_resume.clone(), halted.clone());
            let born = generation.load(Ordering::SeqCst);
            tokio::spawn(async move {
                let (rx, mut tx) = stream.into_split();
                tx.write_all(b"220 XAXA memory FTP\r\n").await.unwrap();
                let mut commands = BufReader::new(rx).lines();
                let mut data_listener: Option<TcpListener> = None;
                let mut cwd = "/".to_string();
                let mut rest = 0usize;
                let mut _stalled = None;
                while let Ok(Some(line)) = commands.next_line().await {
                    log.lock().unwrap().push(line.clone());
                    if generation.load(Ordering::SeqCst) != born {
                        let _ = tx.write_all(b"421 Timeout.\r\n").await;
                        return;
                    }
                    let (cmd, arg) = line.split_once(' ').unwrap_or((&line, ""));
                    let arg = arg.to_string();
                    let is_dir = |p: &str| matches!(fs.lock().unwrap().get(p), Some(None));
                    let children = |dir: &str| -> Vec<(String, Option<usize>)> {
                        let prefix = format!("{}/", dir.trim_end_matches('/'));
                        let fs = fs.lock().unwrap();
                        fs.iter()
                            .filter_map(|(path, item)| {
                                let name = path.strip_prefix(&prefix)?;
                                (!name.is_empty() && !name.contains('/'))
                                    .then(|| (name.to_string(), item.as_ref().map(Vec::len)))
                            })
                            .collect()
                    };
                    let response = match cmd {
                        "USER" => "331 Password\r\n".into(),
                        "PASS" => "230 OK\r\n".into(),
                        "TYPE" | "NOOP" => "200 OK\r\n".into(),
                        "FEAT" if mlsd => {
                            "211-Features:\r\n MLST type*;size*;modify*;\r\n UTF8\r\n211 End\r\n"
                                .into()
                        }
                        "FEAT" => "211-Features:\r\n PASV\r\n SIZE\r\n UTF8\r\n211 End\r\n".into(),
                        "OPTS" => "200 Always in UTF8 mode.\r\n".into(),
                        "PWD" => format!("257 \"{cwd}\"\r\n"),
                        "CWD" if is_dir(&arg) => {
                            cwd = arg;
                            "250 OK\r\n".into()
                        }
                        "MKD" if !fs.lock().unwrap().contains_key(&arg) => {
                            fs.lock().unwrap().insert(arg.clone(), None);
                            format!("257 \"{arg}\"\r\n")
                        }
                        "DELE" if matches!(fs.lock().unwrap().get(&arg), Some(Some(_))) => {
                            fs.lock().unwrap().remove(&arg);
                            "250 OK\r\n".into()
                        }
                        "RMD" if is_dir(&arg) && children(&arg).is_empty() => {
                            fs.lock().unwrap().remove(&arg);
                            "250 OK\r\n".into()
                        }
                        "RMD" if is_dir(&arg) => "550 Directory not empty.\r\n".into(),
                        "SIZE" => match fs.lock().unwrap().get(&arg) {
                            Some(Some(bytes)) => format!("213 {}\r\n", bytes.len()),
                            _ => "550 Not found\r\n".into(),
                        },
                        "MDTM" if matches!(fs.lock().unwrap().get(&arg), Some(Some(_))) => {
                            "213 20240101000000\r\n".into()
                        }
                        "REST" | "APPE" if no_resume.load(Ordering::SeqCst) => {
                            "502 Not implemented\r\n".into()
                        }
                        "REST" => {
                            rest = arg.parse().unwrap();
                            "350 Restarting\r\n".into()
                        }
                        "PASV" => {
                            let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
                            let [high, low] = listener.local_addr().unwrap().port().to_be_bytes();
                            data_listener = Some(listener);
                            format!("227 Passive (127,0,0,1,{high},{low})\r\n")
                        }
                        "RETR" | "LIST" | "MLSD" if arg.contains('\u{FFFD}') => {
                            "550 Failed to open file.\r\n".into()
                        }
                        "RETR" if !matches!(fs.lock().unwrap().get(&arg), Some(Some(_))) => {
                            "550 Failed to open file.\r\n".into()
                        }
                        "MLSD" if !mlsd => "500 Unknown command.\r\n".into(),
                        // A server that takes no LIST options (paths under /strict)
                        "LIST" if arg.starts_with("-a /strict") => "501 Invalid option.\r\n".into(),
                        // An upload that hangs after the first bytes: the file exists (truncated) and no reply comes.
                        "STOR" if arg.contains("stall") => {
                            tx.write_all(b"150 Data\r\n").await.unwrap();
                            let (mut data, _) =
                                data_listener.take().unwrap().accept().await.unwrap();
                            data.read_exact(&mut [0]).await.unwrap();
                            fs.lock().unwrap().insert(arg, Some(b"p".to_vec()));
                            _stalled = Some(data);
                            continue;
                        }
                        // The first transfer of a "half" file stops halfway and hangs.
                        "RETR" | "STOR"
                            if arg.contains("half")
                                && halted.lock().unwrap().insert(arg.clone()) =>
                        {
                            tx.write_all(b"150 Data\r\n").await.unwrap();
                            let (mut data, _) =
                                data_listener.take().unwrap().accept().await.unwrap();
                            if cmd == "RETR" {
                                let bytes = fs.lock().unwrap()[&arg].clone().unwrap();
                                data.write_all(&bytes[..bytes.len() / 2]).await.unwrap();
                            } else {
                                let mut bytes = vec![0; HALF_UPLOAD];
                                data.read_exact(&mut bytes).await.unwrap();
                                fs.lock().unwrap().insert(arg, Some(bytes));
                            }
                            _stalled = Some(data);
                            continue;
                        }
                        "LIST" | "MLSD" | "RETR" | "STOR" | "APPE" => {
                            tx.write_all(b"150 Data\r\n").await.unwrap();
                            let (mut data, _) =
                                data_listener.take().unwrap().accept().await.unwrap();
                            let offset = std::mem::take(&mut rest);
                            if cmd == "STOR" || cmd == "APPE" {
                                let mut bytes = Vec::new();
                                data.read_to_end(&mut bytes).await.unwrap();
                                let mut fs = fs.lock().unwrap();
                                if cmd == "APPE"
                                    && let Some(Some(old)) = fs.get(&arg)
                                {
                                    bytes = [old.as_slice(), &bytes].concat();
                                }
                                fs.insert(arg, Some(bytes));
                            } else {
                                let out = if cmd == "RETR" {
                                    fs.lock().unwrap()[&arg].clone().unwrap()[offset..].to_vec()
                                } else {
                                    let (all, dir) = match arg.strip_prefix("-a ") {
                                        Some(dir) => (true, dir),
                                        None => (cmd == "MLSD", arg.as_str()),
                                    };
                                    let mut out = String::new();
                                    for (name, size) in children(dir) {
                                        if name.starts_with('.') && !all {
                                            continue;
                                        }
                                        out += &match (cmd, size) {
                                            ("MLSD", None) => format!(
                                                "type=dir;modify=20240101000000; {name}\r\n"
                                            ),
                                            ("MLSD", Some(n)) => format!(
                                                "type=file;size={n};modify=20240101000000; {name}\r\n"
                                            ),
                                            (_, None) => format!(
                                                "drwxr-xr-x 1 u g 0 Jan 01  2024 {name}\r\n"
                                            ),
                                            (_, Some(n)) => format!(
                                                "-rw-r--r-- 1 u g {n} Jan 01  2024 {name}\r\n"
                                            ),
                                        };
                                    }
                                    out.into_bytes()
                                };
                                data.write_all(&out).await.unwrap();
                            }
                            data.shutdown().await.unwrap();
                            "226 Done\r\n".into()
                        }
                        "QUIT" => {
                            let _ = tx.write_all(b"221 Goodbye\r\n").await;
                            return;
                        }
                        // Unsupported commands, SITE CHMOD included
                        _ => "500 Not supported\r\n".into(),
                    };
                    if tx.write_all(response.as_bytes()).await.is_err() {
                        return;
                    }
                }
            });
        }
    });
    server
}

fn mem_tree(entries: &[(&str, Option<&[u8]>)]) -> MemFs {
    let tree = entries
        .iter()
        .map(|(path, data)| (path.to_string(), data.map(<[u8]>::to_vec)));
    Arc::new(Mutex::new(tree.collect()))
}

async fn mem_connect(server: &MemFtp) -> String {
    let request = serde_json::from_value(json!({
        "host": "127.0.0.1", "port": server.port, "protocol": "ftp",
        "username": "alice", "secret": "test-password", "saveSecret": false
    }))
    .unwrap();
    ftp::ftp_connect(app().clone(), app().state(), request)
        .await
        .unwrap()
}

async fn ftp_names(conn: &str, path: &str) -> Vec<String> {
    let entries = ftp::ftp_list(app().state(), conn.into(), path.into()).await;
    entries.unwrap().into_iter().map(|e| e.name).collect()
}

/// Dotfiles (hidden from a plain LIST on vsftpd) are listed, downloaded and deleted: through MLSD when FEAT
/// advertises it, otherwise through `LIST -a`, and plain LIST when the server rejects the option.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_lists_dotfiles_with_mlsd_or_list_a() {
    for mlsd in [false, true] {
        let fs = mem_tree(&[
            ("/", None),
            ("/site", None),
            ("/site/.htaccess", Some(b"deny")),
            ("/site/index.php", Some(b"<?php")),
            ("/site/.git", None),
            ("/site/.git/HEAD", Some(b"ref")),
            ("/strict", None),
            ("/strict/a.txt", Some(b"A")),
        ]);
        let server = mem_ftp_server(fs.clone(), mlsd).await;
        let conn = mem_connect(&server).await;
        assert_eq!(
            ftp_names(&conn, "/site").await,
            [".git", ".htaccess", "index.php"]
        );
        let listing = if mlsd { "MLSD /site" } else { "LIST -a /site" };
        assert_eq!(server.count(listing), 1, "{mlsd}");

        let dl = tempfile::tempdir().unwrap();
        let dest = dl.path().join("site");
        let id = format!("ftp-dotfiles-{mlsd}");
        let download = ftp::ftp_download(
            app().clone(),
            app().state(),
            conn.clone(),
            "/site".into(),
            dest.to_string_lossy().into_owned(),
            id,
            false,
            None,
            None,
        );
        tokio::time::timeout(WAIT, download).await.unwrap().unwrap();
        assert_eq!(
            local_tree(&dest),
            BTreeMap::from([
                (".git".to_string(), None),
                (".git/HEAD".to_string(), Some(b"ref".to_vec())),
                (".htaccess".to_string(), Some(b"deny".to_vec())),
                ("index.php".to_string(), Some(b"<?php".to_vec())),
            ])
        );

        assert_eq!(
            ftp::ftp_remove(
                app().clone(),
                app().state(),
                conn.clone(),
                "/site/.git".into(),
                false,
                None
            )
            .await,
            Err("err.fs.notEmpty".into())
        );
        // Recursive delete sees the dotfiles, so the folder is empty when it is removed.
        ftp::ftp_remove(
            app().clone(),
            app().state(),
            conn.clone(),
            "/site".into(),
            true,
            None,
        )
        .await
        .unwrap();
        assert!(!fs.lock().unwrap().keys().any(|p| p.starts_with("/site")));

        if !mlsd {
            // `LIST -a` rejected: plain LIST, and the session stops sending the option.
            assert_eq!(ftp_names(&conn, "/strict").await, ["a.txt"]);
            assert_eq!(ftp_names(&conn, "/strict").await, ["a.txt"]);
            assert_eq!(server.count("LIST -a /strict"), 1);
            assert_eq!(server.count("LIST /strict"), 2);
        }
        ftp::ftp_disconnect(app().state(), conn).await.unwrap();
    }
}

/// UTF-8 names are switched on when FEAT lists UTF8. A file or subfolder the server refuses (a name it cannot
/// match) is skipped and reported; the rest of the folder is downloaded and the session stays usable.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_folder_download_skips_refused_entries() {
    let fs = mem_tree(&[
        ("/", None),
        ("/site", None),
        ("/site/ok.txt", Some(b"ok")),
        ("/site/caf\u{FFFD}.txt", Some(b"x")),
        ("/site/b\u{FFFD}d", None),
        ("/site/sub", None),
        ("/site/sub/in.txt", Some(b"in")),
    ]);
    let server = mem_ftp_server(fs, false).await;
    let conn = mem_connect(&server).await;
    assert_eq!(server.count("OPTS UTF8 ON"), 1);
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("site");
    let download = ftp::ftp_download(
        app().clone(),
        app().state(),
        conn.clone(),
        "/site".into(),
        dest.to_string_lossy().into_owned(),
        "ftp-refused".into(),
        false,
        None,
        None,
    );
    let error = tokio::time::timeout(WAIT, download)
        .await
        .unwrap()
        .unwrap_err();
    assert!(error.starts_with("err.ftp.skipped|"), "{error}");
    assert!(error.contains("\"count\":\"2\""), "{error}");
    assert_eq!(
        local_tree(&dest),
        BTreeMap::from([
            // The refused subfolder is not created locally either
            ("ok.txt".to_string(), Some(b"ok".to_vec())),
            ("sub".to_string(), None),
            ("sub/in.txt".to_string(), Some(b"in".to_vec())),
        ])
    );
    assert_eq!(
        ftp::ftp_home(app().state(), conn.clone()).await,
        Ok("/".into())
    );
    ftp::ftp_disconnect(app().state(), conn).await.unwrap();
}

/// A folder of small files is downloaded on several transfer sessions; every file arrives whole and no partial
/// file is left behind.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_folder_download_uses_parallel_sessions() {
    let names: Vec<String> = (0..40).map(|i| format!("/site/f{i:02}.txt")).collect();
    let mut entries: Vec<(&str, Option<&[u8]>)> = vec![("/", None), ("/site", None)];
    entries.extend(names.iter().map(|n| (n.as_str(), Some(n.as_bytes()))));
    let server = mem_ftp_server(mem_tree(&entries), false).await;
    let conn = mem_connect(&server).await;
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("site");
    let download = ftp::ftp_download(
        app().clone(),
        app().state(),
        conn.clone(),
        "/site".into(),
        dest.to_string_lossy().into_owned(),
        "ftp-parallel".into(),
        false,
        None,
        Some(4),
    );
    tokio::time::timeout(WAIT, download).await.unwrap().unwrap();
    let expected: BTreeMap<_, _> = names
        .iter()
        .map(|n| (n["/site/".len()..].to_string(), Some(n.as_bytes().to_vec())))
        .collect();
    assert_eq!(local_tree(&dest), expected);
    assert_eq!(server.count("RETR"), names.len());
    // The browsing session, the transfer one and at least one extra.
    assert!(server.count("USER") >= 3, "{}", server.count("USER"));
    ftp::ftp_disconnect(app().state(), conn).await.unwrap();
}

/// A tree is created, scanned and deleted over several sessions, but never more than the limit.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_folder_trees_use_parallel_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let local = dir.path().join("tree");
    for d in 0..12 {
        for sub in ["", "x/y", "z"] {
            let folder = local.join(format!("d{d:02}")).join(sub);
            std::fs::create_dir_all(&folder).unwrap();
            for f in 0..3 {
                std::fs::write(folder.join(format!("f{f}")), format!("{d}{sub}{f}")).unwrap();
            }
        }
    }
    let server = mem_ftp_server(mem_tree(&[("/", None)]), true).await;
    let conn = mem_connect(&server).await;
    let id = "ftp-tree".to_string();
    let path = |p: &std::path::Path| p.to_string_lossy().into_owned();
    tokio::time::timeout(
        WAIT,
        ftp::ftp_upload(
            app().clone(),
            app().state(),
            conn.clone(),
            path(&local),
            "/tree".into(),
            id.clone(),
            false,
            None,
            Some(4),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(server.count("MKD"), 1 + 12 * 4);
    let logins = server.count("USER");
    // The browsing session and at most four for the transfer (the probe's is one of them).
    assert!((3..=5).contains(&logins), "{logins}");

    let dest = dir.path().join("back");
    tokio::time::timeout(
        WAIT,
        ftp::ftp_download(
            app().clone(),
            app().state(),
            conn.clone(),
            "/tree".into(),
            path(&dest),
            id,
            false,
            None,
            Some(4),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(local_tree(&dest), local_tree(&local));

    ftp::ftp_remove(
        app().clone(),
        app().state(),
        conn.clone(),
        "/tree".into(),
        true,
        None,
    )
    .await
    .unwrap();
    // Each one is tried twice: as it is, in case it is a link, and again once it is empty.
    assert_eq!(server.count("RMD"), 2 * (1 + 12 * 4));
    assert_eq!(ftp_names(&conn, "/").await, Vec::<String>::new());
    ftp::ftp_disconnect(app().state(), conn).await.unwrap();
}

/// A file just listed is downloaded without asking for its size and time again; after an upload it is asked again.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_listed_file_downloads_with_one_command() {
    let server = mem_ftp_server(mem_tree(&[("/", None), ("/a.txt", Some(b"one"))]), true).await;
    let conn = mem_connect(&server).await;
    let dir = tempfile::tempdir().unwrap();
    let local = dir.path().join("a.txt");
    let path = local.to_string_lossy().into_owned();
    let download = async |id: &str| {
        let (remote, path) = ("/a.txt".to_string(), path.clone());
        let id = id.to_string();
        let state = app().state();
        ftp::ftp_download(
            app().clone(),
            state,
            conn.clone(),
            remote,
            path,
            id,
            false,
            None,
            None,
        )
        .await
        .unwrap();
        std::fs::read(&local).unwrap()
    };
    ftp_names(&conn, "/").await;
    assert_eq!(download("listed-1").await, b"one");
    assert_eq!((server.count("SIZE"), server.count("MDTM")), (0, 0));

    std::fs::write(&local, b"longer").unwrap();
    ftp::ftp_upload(
        app().clone(),
        app().state(),
        conn.clone(),
        path.clone(),
        "/a.txt".into(),
        "listed-2".into(),
        false,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(download("listed-3").await, b"longer");
    assert_eq!(server.count("MDTM"), 1);
    ftp::ftp_disconnect(app().state(), conn).await.unwrap();
}

/// The global speed limit (Settings > Transfers) applies to FTP like SFTP: download and upload each follow their own limit.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_transfers_follow_the_speed_limit() {
    let data = vec![7u8; 512 * 1024];
    let server = mem_ftp_server(mem_tree(&[("/", None), ("/one.bin", Some(&data))]), false).await;
    let conn = mem_connect(&server).await;
    let dir = tempfile::tempdir().unwrap();
    let local = dir.path().join("one.bin");

    // 512 KiB at 256 KiB/s: the first slice does not wait, the rest takes ~1.9 s.
    sftp::transfer_set_limits(app().state(), 256 * 1024, 0).unwrap();
    let t = Instant::now();
    let download = ftp::ftp_download(
        app().clone(),
        app().state(),
        conn.clone(),
        "/one.bin".into(),
        local.to_string_lossy().into_owned(),
        "ftp-limit-down".into(),
        false,
        None,
        None,
    );
    let result = tokio::time::timeout(WAIT, download).await;
    let took = t.elapsed();
    sftp::transfer_set_limits(app().state(), 0, 0).unwrap();
    result.unwrap().unwrap();
    assert!(took >= Duration::from_millis(1500), "download {took:?}");
    assert!(std::fs::read(&local).unwrap() == data);

    sftp::transfer_set_limits(app().state(), 0, 256 * 1024).unwrap();
    let t = Instant::now();
    let upload = ftp::ftp_upload(
        app().clone(),
        app().state(),
        conn.clone(),
        local.to_string_lossy().into_owned(),
        "/back.bin".into(),
        "ftp-limit-up".into(),
        false,
        None,
        None,
    );
    let result = tokio::time::timeout(WAIT, upload).await;
    let took = t.elapsed();
    sftp::transfer_set_limits(app().state(), 0, 0).unwrap();
    result.unwrap().unwrap();
    assert!(took >= Duration::from_millis(1500), "upload {took:?}");
    ftp::ftp_disconnect(app().state(), conn).await.unwrap();
}

#[tokio::test]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_the_end_of_a_move_keeps_what_was_not_transferred() {
    let fs = mem_tree(&[
        ("/", None),
        ("/logs", None),
        ("/logs/a", Some(b"a")),
        ("/logs/old", None),
        ("/logs/old/b", Some(b"b")),
        ("/logs/new", Some(b"new")),
    ]);
    let server = mem_ftp_server(fs.clone(), false).await;
    let conn = mem_connect(&server).await;
    let end_move = async |files: &[&str]| {
        let files = files.iter().map(|f| f.to_string()).collect();
        let dirs = vec!["/logs".into(), "/logs/old".into()];
        ftp::ftp_remove_moved(app().state(), conn.clone(), "/logs".into(), files, dirs).await
    };
    assert_eq!(end_move(&["/logs/a", "/logs/old/b"]).await, Ok(false));
    assert_eq!(
        fs.lock().unwrap().keys().cloned().collect::<Vec<_>>(),
        ["/", "/logs", "/logs/new"]
    );
    assert_eq!(end_move(&["/logs/new"]).await, Ok(true));
    assert!(!fs.lock().unwrap().contains_key("/logs"));
    ftp::ftp_disconnect(app().state(), conn).await.unwrap();
}

/// A folder whose name is something else on the server (a file, a link) is left out with all below it and reported,
/// like over SFTP; the rest is uploaded.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_folder_upload_skips_a_folder_that_is_something_else() {
    let fs = mem_tree(&[("/", None), ("/site", None), ("/site/storage", Some(b"x"))]);
    let server = mem_ftp_server(fs.clone(), false).await;
    let conn = mem_connect(&server).await;
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("site");
    std::fs::create_dir_all(src.join("storage/deep")).unwrap();
    std::fs::create_dir_all(src.join("public/deep")).unwrap();
    std::fs::write(src.join("storage/deep/a"), "a").unwrap();
    std::fs::write(src.join("public/deep/b"), "b").unwrap();
    let error = ftp::ftp_upload(
        app().clone(),
        app().state(),
        conn.clone(),
        src.to_string_lossy().into_owned(),
        "/site".into(),
        "ftp-linked".into(),
        false,
        None,
        None,
    )
    .await
    .unwrap_err();
    assert!(
        error.starts_with("err.ftp.skipped|")
            && error.contains("targetNotDir")
            && error.contains(r#""names":"storage""#),
        "{error}"
    );
    let fs = fs.lock().unwrap().clone();
    assert_eq!(fs["/site/public/deep/b"].as_deref(), Some(&b"b"[..]));
    assert_eq!(fs["/site/storage"].as_deref(), Some(&b"x"[..]));
    assert!(!fs.keys().any(|k| k.starts_with("/site/storage/")));
    ftp::ftp_disconnect(app().state(), conn).await.unwrap();
}

/// A cancelled upload does not leave a truncated file under the real name (where "skip" would keep it): it is
/// deleted over a fresh login, and the session stays usable.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_cancelled_upload_removes_partial_file() {
    let fs = mem_tree(&[("/", None)]);
    let server = mem_ftp_server(fs.clone(), false).await;
    let conn = mem_connect(&server).await;
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("big.bin");
    std::fs::write(&src, vec![7u8; 8 * 1024 * 1024]).unwrap();
    let task = tokio::spawn(ftp::ftp_upload(
        app().clone(),
        app().state(),
        conn.clone(),
        src.to_string_lossy().into_owned(),
        "/stall.bin".into(),
        "ftp-upload-cancel".into(),
        false,
        None,
        None,
    ));
    wait_until("STOR started", || {
        fs.lock().unwrap().contains_key("/stall.bin")
    })
    .await;
    ftp::ftp_transfer_cancel(app().state(), "ftp-upload-cancel".into()).unwrap();
    let result = tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
    assert_eq!(result, Err("err.sftp.cancelled".into()));
    assert!(!fs.lock().unwrap().contains_key("/stall.bin"));
    assert_eq!(server.count("DELE /stall.bin"), 1);
    assert_eq!(ftp_names(&conn, "/").await, Vec::<String>::new());
    ftp::ftp_disconnect(app().state(), conn).await.unwrap();
}

/// Bytes the mem server stores from the first upload of a "half" file before it hangs.
const HALF_UPLOAD: usize = 100_000;

fn ftp_get(
    conn: &str,
    remote: &str,
    local: &Path,
    id: &str,
    resume: bool,
) -> impl Future<Output = CmdResult<()>> + use<> {
    let local = local.to_string_lossy().into_owned();
    let args = (conn.to_string(), remote.to_string(), id.to_string());
    ftp::ftp_download(
        app().clone(),
        app().state(),
        args.0,
        args.1,
        local,
        args.2,
        resume,
        None,
        None,
    )
}

fn ftp_put(
    conn: &str,
    local: &Path,
    remote: &str,
    id: &str,
    resume: bool,
) -> impl Future<Output = CmdResult<()>> + use<> {
    let local = local.to_string_lossy().into_owned();
    let args = (conn.to_string(), remote.to_string(), id.to_string());
    ftp::ftp_upload(
        app().clone(),
        app().state(),
        args.0,
        local,
        args.1,
        args.2,
        resume,
        None,
        None,
    )
}

/// Sizes of the `.xaxa-*.part` files in `dir`.
fn part_sizes(dir: &Path) -> Vec<u64> {
    std::fs::read_dir(dir)
        .unwrap()
        .flatten()
        .filter(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            name.starts_with(".xaxa-") && name.ends_with(".part")
        })
        // DirEntry::metadata is a stale directory snapshot for an open file on Windows
        .map(|e| std::fs::metadata(e.path()).map_or(0, |m| m.len()))
        .collect()
}

fn remote_len(fs: &MemFs, path: &str) -> Option<usize> {
    fs.lock()
        .unwrap()
        .get(path)
        .cloned()
        .flatten()
        .map(|b| b.len())
}

/// Whether a part of the transfer is kept for resuming.
fn kept(id: &str) -> bool {
    app()
        .state::<sftp::SftpState>()
        .parts
        .lock()
        .unwrap()
        .contains_key(id)
}

/// Starts a transfer of a "half" file, waits until the mem server hangs it and pauses it: the part must be kept.
async fn pause_halfway(
    task: impl Future<Output = CmdResult<()>> + Send + 'static,
    id: &str,
    halfway: impl FnMut() -> bool,
) {
    let task = tokio::spawn(task);
    wait_until("transfer halfway", halfway).await;
    ftp::ftp_transfer_pause(app().state(), id.into()).unwrap();
    let result = tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
    assert_eq!(result, Err("err.transfer.paused".into()));
    assert!(kept(id), "{id}: part not kept");
}

/// Drops progress events of the paused run so only the resumed run's are checked.
async fn clear_events(events: &Mutex<Vec<Value>>) {
    let _ = app().emit(FLUSH_EVENT, ());
    tokio::time::sleep(Duration::from_millis(200)).await;
    events.lock().unwrap().clear();
}

/// A paused download continues its local part with REST and a paused upload continues the remote file with APPE;
/// progress starts at the offset and no part or entry is left behind.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_paused_transfers_resume_from_the_offset() {
    let data = pattern(256 * 1024, 3);
    let len = data.len() as u64;
    let fs = mem_tree(&[("/", None), ("/half.bin", Some(&data))]);
    let server = mem_ftp_server(fs.clone(), false).await;
    let conn = mem_connect(&server).await;
    let (listener, events) = collect("transfer-progress").await;
    let dir = tempfile::tempdir().unwrap();
    let local = dir.path().join("half.bin");

    let id = "ftp-resume-down";
    let half = len / 2;
    let path = dir.path().to_path_buf();
    pause_halfway(ftp_get(&conn, "/half.bin", &local, id, false), id, || {
        part_sizes(&path) == [half]
    })
    .await;
    assert_eq!(part_sizes(dir.path()), [half]);
    clear_events(&events).await;
    let resumed = ftp_get(&conn, "/half.bin", &local, id, true);
    tokio::time::timeout(WAIT, resumed).await.unwrap().unwrap();
    assert!(std::fs::read(&local).unwrap() == data, "download differs");
    assert_eq!(server.count(&format!("REST {half}")), 1);
    assert_progress(&events, id, len).await;
    assert_eq!(progress_of(&events, id)[0].0, half, "starts at the offset");
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    assert!(!kept(id));

    let id = "ftp-resume-up";
    let remote = fs.clone();
    pause_halfway(
        ftp_put(&conn, &local, "/up-half.bin", id, false),
        id,
        || remote_len(&remote, "/up-half.bin") == Some(HALF_UPLOAD),
    )
    .await;
    assert_eq!(remote_len(&fs, "/up-half.bin"), Some(HALF_UPLOAD));
    clear_events(&events).await;
    let resumed = ftp_put(&conn, &local, "/up-half.bin", id, true);
    tokio::time::timeout(WAIT, resumed).await.unwrap().unwrap();
    assert!(
        fs.lock().unwrap()["/up-half.bin"].as_ref() == Some(&data),
        "upload differs"
    );
    assert_eq!(server.count("APPE /up-half.bin"), 1);
    assert_eq!(server.count("STOR /up-half.bin"), 1);
    assert_progress(&events, id, len).await;
    assert_eq!(
        progress_of(&events, id)[0].0,
        HALF_UPLOAD as u64,
        "starts at the offset"
    );
    assert!(!kept(id));
    app().unlisten(listener);
    ftp::ftp_disconnect(app().state(), conn).await.unwrap();
}

/// A server that refuses REST and APPE gets the whole file again instead of an error, and a source that changed while
/// the transfer was paused is never resumed.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_resume_falls_back_to_a_full_transfer() {
    let data = pattern(256 * 1024, 5);
    let fs = mem_tree(&[
        ("/", None),
        ("/half.bin", Some(&data)),
        ("/changed-half.bin", Some(&data)),
    ]);
    let server = mem_ftp_server(fs.clone(), false).await;
    server.no_resume.store(true, Ordering::SeqCst);
    let conn = mem_connect(&server).await;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().to_path_buf();
    let local = dir.path().join("half.bin");
    let half = data.len() as u64 / 2;

    let id = "ftp-norest-down";
    pause_halfway(ftp_get(&conn, "/half.bin", &local, id, false), id, || {
        part_sizes(&path) == [half]
    })
    .await;
    let resumed = ftp_get(&conn, "/half.bin", &local, id, true);
    tokio::time::timeout(WAIT, resumed).await.unwrap().unwrap();
    assert!(std::fs::read(&local).unwrap() == data, "download differs");
    assert_eq!(server.count(&format!("REST {half}")), 1);
    assert_eq!(server.count("RETR /half.bin"), 2);
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    assert!(!kept(id));

    let id = "ftp-noappe-up";
    let remote = fs.clone();
    pause_halfway(
        ftp_put(&conn, &local, "/up-half.bin", id, false),
        id,
        || remote_len(&remote, "/up-half.bin") == Some(HALF_UPLOAD),
    )
    .await;
    let resumed = ftp_put(&conn, &local, "/up-half.bin", id, true);
    tokio::time::timeout(WAIT, resumed).await.unwrap().unwrap();
    assert!(
        fs.lock().unwrap()["/up-half.bin"].as_ref() == Some(&data),
        "upload differs"
    );
    assert_eq!(server.count("APPE /up-half.bin"), 1);
    assert_eq!(server.count("STOR /up-half.bin"), 2);
    assert!(!kept(id));

    // The source changed while paused: the part belongs to the old file and is not continued.
    server.no_resume.store(false, Ordering::SeqCst);
    let id = "ftp-changed-down";
    let changed = dir.path().join("changed-half.bin");
    pause_halfway(
        ftp_get(&conn, "/changed-half.bin", &changed, id, false),
        id,
        || part_sizes(&path) == [half],
    )
    .await;
    let other = pattern(200 * 1024, 9);
    fs.lock()
        .unwrap()
        .insert("/changed-half.bin".into(), Some(other.clone()));
    let resumed = ftp_get(&conn, "/changed-half.bin", &changed, id, true);
    tokio::time::timeout(WAIT, resumed).await.unwrap().unwrap();
    assert!(
        std::fs::read(&changed).unwrap() == other,
        "download differs"
    );
    assert_eq!(server.count("REST "), 1);
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    assert!(!kept(id));
    ftp::ftp_disconnect(app().state(), conn).await.unwrap();
}

/// Disconnecting (closing the tab, quitting) cancels running transfers and lets them clean up before the connection
/// goes: a running download leaves no part, and a running or paused upload's truncated file under the real name is
/// deleted.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_disconnect_cleans_up_transfers_and_kept_uploads() {
    let data = pattern(256 * 1024, 7);
    let fs = mem_tree(&[("/", None), ("/half.bin", Some(&data))]);
    let server = mem_ftp_server(fs.clone(), false).await;
    let src_dir = tempfile::tempdir().unwrap();
    let src = src_dir.path().join("up.bin");
    std::fs::write(&src, &data).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().to_path_buf();

    let conn = mem_connect(&server).await;
    let up = "ftp-close-paused-up";
    let remote = fs.clone();
    pause_halfway(ftp_put(&conn, &src, "/up-half.bin", up, false), up, || {
        remote_len(&remote, "/up-half.bin") == Some(HALF_UPLOAD)
    })
    .await;
    let down = "ftp-close-running-down";
    let task = tokio::spawn(ftp_get(
        &conn,
        "/half.bin",
        &dir.path().join("half.bin"),
        down,
        false,
    ));
    let half = data.len() as u64 / 2;
    wait_until("download halfway", || part_sizes(&path) == [half]).await;
    ftp::ftp_disconnect(app().state(), conn).await.unwrap();
    let result = tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
    assert_eq!(result, Err("err.ftp.notFound".into()));
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
    assert!(!kept(down));
    assert_eq!(server.count("DELE /up-half.bin"), 1);
    assert_eq!(remote_len(&fs, "/up-half.bin"), None);
    assert!(!kept(up));

    let conn = mem_connect(&server).await;
    let task = tokio::spawn(ftp_put(
        &conn,
        &src,
        "/stall.bin",
        "ftp-close-running-up",
        false,
    ));
    wait_until("STOR started", || {
        fs.lock().unwrap().contains_key("/stall.bin")
    })
    .await;
    ftp::ftp_disconnect(app().state(), conn).await.unwrap();
    let result = tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
    assert_eq!(result, Err("err.ftp.notFound".into()));
    assert_eq!(server.count("DELE /stall.bin"), 1);
    assert_eq!(remote_len(&fs, "/stall.bin"), None);
    assert!(!kept("ftp-close-running-up"));
}

/// Quitting keeps what a transfer of a saved profile can go on from at the next start: the parts of a running and of a
/// paused download. A source that changed meanwhile starts over. An upload's truncated file under the real name does not
/// stay on the server, as the user may decline the restore.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_downloads_go_on_after_a_quit() {
    let data = pattern(256 * 1024, 7);
    let fs = mem_tree(&[
        ("/", None),
        ("/run-half.bin", Some(&data)),
        ("/paused-half.bin", Some(&data)),
        ("/changed-half.bin", Some(&data)),
    ]);
    let server = mem_ftp_server(fs.clone(), false).await;
    let connect = || async {
        let request = serde_json::from_value(json!({
            "host": "127.0.0.1", "port": server.port, "protocol": "ftp", "profileId": "ftp-quit",
            "username": "alice", "secret": "test-password", "saveSecret": false
        }))
        .unwrap();
        ftp::ftp_connect(app().clone(), app().state(), request)
            .await
            .unwrap()
    };
    let half = data.len() as u64 / 2;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().to_path_buf();
    let src_dir = tempfile::tempdir().unwrap();
    let src = src_dir.path().join("up.bin");
    std::fs::write(&src, &data).unwrap();

    let conn = connect().await;
    let mut parts = Vec::new();
    for name in ["paused", "changed"] {
        parts.push(half);
        pause_halfway(
            ftp_get(
                &conn,
                &format!("/{name}-half.bin"),
                &path.join(name),
                &format!("ftp-quit-{name}"),
                false,
            ),
            &format!("ftp-quit-{name}"),
            || part_sizes(&path) == parts,
        )
        .await;
    }
    let remote = fs.clone();
    pause_halfway(
        ftp_put(&conn, &src, "/up-half.bin", "ftp-quit-up", false),
        "ftp-quit-up",
        || remote_len(&remote, "/up-half.bin") == Some(HALF_UPLOAD),
    )
    .await;
    let running = tokio::spawn(ftp_get(
        &conn,
        "/run-half.bin",
        &path.join("run"),
        "ftp-quit-run",
        false,
    ));
    wait_until("download halfway", || part_sizes(&path) == [half; 3]).await;

    ftp::test_quit(&app().state::<ftp::FtpState>(), &conn).await;
    assert!(
        tokio::time::timeout(WAIT, running)
            .await
            .unwrap()
            .unwrap()
            .is_err()
    );
    assert_eq!(part_sizes(&path), [half; 3]);
    assert_eq!(remote_len(&fs, "/up-half.bin"), None);
    assert!(!kept("ftp-quit-up"));

    // The restart: only what the list on disk says about the parts is left.
    let st = app().state::<sftp::SftpState>();
    for id in ["ftp-quit-paused", "ftp-quit-changed", "ftp-quit-run"] {
        let part = st.parts.lock().unwrap().remove(id).expect(id);
        let saved = serde_json::to_vec(&part).unwrap();
        let loaded = serde_json::from_slice(&saved).unwrap();
        st.parts.lock().unwrap().insert(id.into(), loaded);
    }
    let other = pattern(200 * 1024, 9);
    fs.lock()
        .unwrap()
        .insert("/changed-half.bin".into(), Some(other.clone()));

    let conn = connect().await;
    for (name, expected) in [("paused", &data), ("run", &data), ("changed", &other)] {
        let id = format!("ftp-quit-{name}");
        let resumed = ftp_get(
            &conn,
            &format!("/{name}-half.bin"),
            &path.join(name),
            &id,
            true,
        );
        tokio::time::timeout(WAIT, resumed).await.unwrap().unwrap();
        assert!(
            &std::fs::read(path.join(name)).unwrap() == expected,
            "{name} differs"
        );
        assert!(!kept(&id));
    }
    assert_eq!(
        server.count(&format!("REST {half}")),
        2,
        "not the changed one"
    );
    assert_eq!(part_sizes(&path), [0; 0]);
    ftp::ftp_disconnect(app().state(), conn).await.unwrap();
}

/// A restore that was declined: the remote parts go through the profile's next connection, FTP and SFTP alike. A file
/// under its real name stays: it may be another one by now.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn declined_uploads_are_discarded_over_a_new_connection() {
    let discard = |conn: &str| {
        let st = app().state::<sftp::SftpState>();
        for (key, path) in [("declined", "/.a.xaxa-1.part"), ("declined#2", "/a")] {
            let part =
                json!({ "Remote": { "conn_id": "before-restart", "target": "/a", "path": path } });
            let part = serde_json::from_value(part).unwrap();
            st.parts.lock().unwrap().insert(key.into(), part);
        }
        sftp::transfer_discard(
            app().state(),
            app().state(),
            app().state(),
            "declined".into(),
            Some(conn.into()),
        )
    };
    let fs = mem_tree(&[
        ("/", None),
        ("/a", Some(b"new")),
        ("/.a.xaxa-1.part", Some(b"half")),
    ]);
    let server = mem_ftp_server(fs.clone(), false).await;
    let conn = mem_connect(&server).await;
    discard(&conn).await.unwrap();
    assert_eq!(remote_len(&fs, "/.a.xaxa-1.part"), None);
    assert_eq!(remote_len(&fs, "/a"), Some(3));
    ftp::ftp_disconnect(app().state(), conn).await.unwrap();

    let b = in_process(server::Opts::default()).await;
    let root = b.server.as_ref().unwrap().root.clone();
    std::fs::write(root.join("a"), b"new").unwrap();
    std::fs::write(root.join(".a.xaxa-1.part"), b"half").unwrap();
    let c = connect_ok(&req(&b)).await;
    discard(&c).await.unwrap();
    assert!(!root.join(".a.xaxa-1.part").exists() && root.join("a").exists());
    assert!(!kept("declined") && !kept("declined#2"));
    disconnect(&c).await;
}

/// A part fake-kept for the same local target by the other protocol.
fn foreign_part(id: &str, target: &Path, src_size: Option<u64>) -> PathBuf {
    let path = target.with_file_name(format!(".xaxa-{id}.part"));
    std::fs::write(&path, b"progress").unwrap();
    let part = sftp::Part::Local {
        target: target.to_path_buf(),
        path: path.clone(),
        src_mtime: Some(1),
        src_size,
    };
    let st = app().state::<sftp::SftpState>();
    st.parts.lock().unwrap().insert(id.into(), part);
    path
}

/// FTP and SFTP never take each other's parts for the same local target, even with resume on: the other
/// transfer's progress is kept.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_and_sftp_resume_leave_each_others_parts() {
    let data = pattern(64 * 1024, 13);
    let dir = local_temp();
    let target = dir.join("same.bin");

    let fs = mem_tree(&[("/", None), ("/same.bin", Some(&data))]);
    let server = mem_ftp_server(fs, false).await;
    let conn = mem_connect(&server).await;
    let sftp_part = foreign_part("sftp-paused", &target, None);
    let download = ftp_get(&conn, "/same.bin", &target, "ftp-resume-other", true);
    tokio::time::timeout(WAIT, download).await.unwrap().unwrap();
    assert!(
        std::fs::read(&target).unwrap() == data,
        "ftp download differs"
    );
    assert!(sftp_part.exists() && kept("sftp-paused"));
    ftp::ftp_disconnect(app().state(), conn).await.unwrap();

    let b = in_process(server::Opts::default()).await;
    let root = b.server.as_ref().unwrap().root.clone();
    std::fs::write(root.join("same.bin"), &data).unwrap();
    let c = connect_ok(&req(&b)).await;
    std::fs::remove_file(&target).unwrap();
    let ftp_part = foreign_part("ftp-paused", &target, Some(data.len() as u64));
    Sftp(c.clone())
        .download_opt("/same.bin", &target, "sftp-resume-other", true)
        .await
        .unwrap();
    assert!(
        std::fs::read(&target).unwrap() == data,
        "sftp download differs"
    );
    assert!(ftp_part.exists() && kept("ftp-paused"));
    disconnect(&c).await;

    for id in ["sftp-paused", "ftp-paused"] {
        let discard =
            sftp::transfer_discard(app().state(), app().state(), app().state(), id.into(), None);
        discard.await.unwrap();
    }
    assert!(!sftp_part.exists() && !ftp_part.exists());
}

/// The server drops idle connections with 421 (vsftpd idle_session_timeout): the next browse command and the next
/// transfer log in again and succeed, and the tab stays connected.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_reconnects_after_idle_timeout() {
    let fs = mem_tree(&[("/", None), ("/a.txt", Some(b"A"))]);
    let server = mem_ftp_server(fs, false).await;
    let conn = mem_connect(&server).await;
    let dir = tempfile::tempdir().unwrap();
    let download = |n: u32| {
        ftp::ftp_download(
            app().clone(),
            app().state(),
            conn.clone(),
            "/a.txt".into(),
            dir.path()
                .join(format!("a{n}.txt"))
                .to_string_lossy()
                .into(),
            format!("ftp-idle-{n}"),
            false,
            None,
            None,
        )
    };
    // The mode probe logs in the transfer connection (the server refuses PORT: passive stays).
    wait_until("mode probe", || server.count("PORT") == 1).await;
    wait_until("mode probe returned its session", || {
        ftp::test_transfer_idle(&app().state::<ftp::FtpState>(), &conn)
    })
    .await;
    tokio::time::timeout(WAIT, download(1))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(server.count("USER"), 2, "browse and transfer connections");

    server.generation.fetch_add(1, Ordering::SeqCst);
    assert_eq!(ftp_names(&conn, "/").await, ["a.txt"]);
    tokio::time::timeout(WAIT, download(2))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(std::fs::read(dir.path().join("a2.txt")).unwrap(), b"A");
    assert_eq!(server.count("USER"), 4, "both connections logged in again");
    assert_eq!(
        ftp::ftp_home(app().state(), conn.clone()).await,
        Ok("/".into())
    );
    ftp::ftp_disconnect(app().state(), conn).await.unwrap();
}

/// The idle browsing session gets NOOPs; when the server drops it anyway, the keep-alive logs in again by itself
/// (the idle transfer session from the mode probe is just closed).
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_keepalive_noop_and_silent_reconnect() {
    let fs = mem_tree(&[("/", None), ("/a.txt", Some(b"A"))]);
    let server = mem_ftp_server(fs, false).await;
    let conn = mem_connect(&server).await;
    wait_until("mode probe", || server.count("PORT") == 1).await;
    wait_until("keep-alive NOOP", || server.count("NOOP") > 0).await;
    assert_eq!(server.count("USER"), 2);

    server.generation.fetch_add(1, Ordering::SeqCst);
    wait_until("keep-alive reconnect", || server.count("USER") == 3).await;
    assert_eq!(ftp_names(&conn, "/").await, ["a.txt"]);
    ftp::ftp_disconnect(app().state(), conn).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ftp_folder_transfers_conflicts_and_chmod() {
    let fs: MemFs = Arc::new(Mutex::new(BTreeMap::from([("/".to_string(), None)])));
    let server = mem_ftp_server(fs.clone(), false).await;
    let conn = mem_connect(&server).await;
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("source");
    std::fs::create_dir_all(src.join("sub")).unwrap();
    std::fs::write(src.join("a.txt"), b"A").unwrap();
    std::fs::write(src.join("sub/b.txt"), b"BB").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(src.join("a.txt"), src.join("link")).unwrap();
    let up = |policy: Option<sftp::FolderPolicy>| {
        ftp::ftp_upload(
            app().clone(),
            app().state(),
            conn.clone(),
            src.to_string_lossy().into_owned(),
            "/target".into(),
            "ftp-folder".into(),
            false,
            policy,
            None,
        )
    };
    let remote = |p: &str| fs.lock().unwrap().get(p).cloned();
    // The symlink (Unix only) is not uploaded and is reported as skipped; everything else is.
    let uploaded = |res: CmdResult<()>| {
        if cfg!(unix) {
            let e = res.unwrap_err();
            assert!(
                e.starts_with("err.ftp.skipped|")
                    && e.contains("err.fs.special")
                    && e.contains(r#""names":"link""#),
                "{e}"
            );
        } else {
            res.unwrap();
        }
    };

    // Folder upload: the subfolder is created, a symlink inside the folder is skipped.
    uploaded(tokio::time::timeout(WAIT, up(None)).await.unwrap());
    assert_eq!(remote("/target"), Some(None));
    assert_eq!(remote("/target/sub"), Some(None));
    assert_eq!(remote("/target/a.txt"), Some(Some(b"A".to_vec())));
    assert_eq!(remote("/target/sub/b.txt"), Some(Some(b"BB".to_vec())));
    assert_eq!(remote("/target/link"), None);

    // Re-upload into an existing folder: the policy applies per file.
    fs.lock()
        .unwrap()
        .insert("/target/a.txt".into(), Some(b"SERVER".to_vec()));
    let skip = Some(sftp::FolderPolicy::Skip);
    uploaded(tokio::time::timeout(WAIT, up(skip)).await.unwrap());
    assert_eq!(remote("/target/a.txt"), Some(Some(b"SERVER".to_vec())));
    // The date in the server listing (2024) is older than the local file: "newer" overwrites.
    let newer = Some(sftp::FolderPolicy::Newer);
    uploaded(tokio::time::timeout(WAIT, up(newer)).await.unwrap());
    assert_eq!(remote("/target/a.txt"), Some(Some(b"A".to_vec())));

    // Folder download: the same tree is created locally.
    let dl = dir.path().join("downloaded");
    tokio::time::timeout(
        WAIT,
        ftp::ftp_download(
            app().clone(),
            app().state(),
            conn.clone(),
            "/target".into(),
            dl.to_string_lossy().into_owned(),
            "ftp-download".into(),
            false,
            None,
            None,
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        local_tree(&dl),
        BTreeMap::from([
            ("a.txt".to_string(), Some(b"A".to_vec())),
            ("sub".to_string(), None),
            ("sub/b.txt".to_string(), Some(b"BB".to_vec())),
        ])
    );

    // Without SITE CHMOD support: a clear error; the session stays open.
    assert_eq!(
        ftp::ftp_chmod(app().state(), conn.clone(), "/target/a.txt".into(), 0o644).await,
        Err("err.ftp.chmodUnsupported".into())
    );
    assert!(ftp::ftp_home(app().state(), conn.clone()).await.is_ok());
    ftp::ftp_disconnect(app().state(), conn).await.unwrap();
}

/// Local tree: relative path (`/`-separated) → file contents, or None for a directory.
fn local_tree(root: &Path) -> BTreeMap<String, Option<Vec<u8>>> {
    let mut out = BTreeMap::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for e in std::fs::read_dir(&dir).unwrap() {
            let p = e.unwrap().path();
            let rel = p
                .strip_prefix(root)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/");
            if p.is_dir() {
                out.insert(rel, None);
                stack.push(p);
            } else {
                out.insert(rel, Some(std::fs::read(&p).unwrap()));
            }
        }
    }
    out
}

/// Remote tree: relative path → (kind, size; 0 for directories).
async fn remote_tree(s: &Sftp, root: &str) -> BTreeMap<String, (EntryKind, u64)> {
    let mut out = BTreeMap::new();
    let mut stack = vec![root.to_string()];
    while let Some(dir) = stack.pop() {
        for e in s.list(&dir).await.unwrap() {
            let rel = e.path[root.len() + 1..].to_string();
            let size = if e.kind == EntryKind::Dir { 0 } else { e.size };
            if e.kind == EntryKind::Dir {
                stack.push(e.path.clone());
            }
            out.insert(rel, (e.kind, size));
        }
    }
    out
}

fn summary(tree: &BTreeMap<String, Option<Vec<u8>>>) -> BTreeMap<String, (EntryKind, u64)> {
    tree.iter()
        .map(|(k, v)| {
            let v = match v {
                Some(d) => (EntryKind::File, d.len() as u64),
                None => (EntryKind::Dir, 0),
            };
            (k.clone(), v)
        })
        .collect()
}

/// Names with spaces, Turkish characters, emoji and quotes (Windows forbids double quotes).
fn special_names() -> Vec<&'static str> {
    let mut v = vec![
        "space and ünicode ğüşiöç.txt",
        "single'quöte.txt",
        "日本語 🎉.bin",
    ];
    if cfg!(unix) {
        v.push("double\"quöte.txt");
    }
    v
}

fn no_temp_files(names: &[String]) -> bool {
    !names
        .iter()
        .any(|n| n.contains(".xaxa-") || n.ends_with(".part") || n.ends_with(".part"))
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_tree_round_trip_and_overwrite() {
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        let base = s.temp_dir().await;

        let src = local_temp().join("tree ünicode");
        for (i, name) in special_names().into_iter().enumerate() {
            std::fs::create_dir_all(&src).unwrap();
            std::fs::write(src.join(name), pattern(1000 + i * 777, i as u32)).unwrap();
        }
        std::fs::create_dir_all(src.join("nested dir/deep")).unwrap();
        std::fs::create_dir_all(src.join("nested dir/empty")).unwrap();
        std::fs::create_dir_all(src.join("empty dir")).unwrap();
        std::fs::write(src.join("nested dir/deep/file.txt"), "deep content\n").unwrap();
        std::fs::write(src.join("nested dir/zero.txt"), "").unwrap();
        let tree = local_tree(&src);

        let remote = format!("{base}/tree ünicode");
        s.upload(&src, &remote, "e2e-tree-up").await.unwrap();
        assert_eq!(remote_tree(&s, &remote).await, summary(&tree), "{}", b.name);

        let back = local_temp().join("downloaded");
        s.download(&remote, &back, "e2e-tree-down").await.unwrap();
        assert!(
            local_tree(&back) == tree,
            "{}: downloaded tree differs",
            b.name
        );

        // Overwrite: no old bytes remain in a shrunk file; no temp file is left behind.
        std::fs::write(src.join("nested dir/deep/file.txt"), "short").unwrap();
        s.upload(&src, &remote, "e2e-tree-up2").await.unwrap();
        assert_eq!(
            s.read(&format!("{remote}/nested dir/deep/file.txt"))
                .await
                .unwrap(),
            "short"
        );
        assert!(no_temp_files(
            &s.names(&format!("{remote}/nested dir/deep")).await
        ));
        std::fs::write(
            back.join("nested dir/deep/file.txt"),
            "changed locally, a somewhat longer text",
        )
        .unwrap();
        s.download(&remote, &back, "e2e-tree-down2").await.unwrap();
        assert!(
            local_tree(&back) == local_tree(&src),
            "{}: download did not overwrite",
            b.name
        );

        s.remove(&base, true).await.unwrap();
        disconnect(&c).await;
    }
}

/// Transfer progress events: `transfer-progress` payloads for this id.
fn progress_of(events: &Mutex<Vec<Value>>, id: &str) -> Vec<(u64, u64)> {
    events
        .lock()
        .unwrap()
        .iter()
        .filter(|e| e["transferId"] == id)
        .map(|e| (e["done"].as_u64().unwrap(), e["total"].as_u64().unwrap()))
        .collect()
}

async fn assert_progress(events: &Mutex<Vec<Value>>, id: &str, len: u64) {
    wait_until("last progress event", || {
        let _ = app().emit(FLUSH_EVENT, ());
        progress_of(events, id).last().is_some_and(|p| p.0 == len)
    })
    .await;
    let p = progress_of(events, id);
    // Intermediate events fire at most every 100 ms; a fast transfer may only have the last one.
    assert!(!p.is_empty(), "{id}: no progress events");
    assert!(
        p.iter().all(|x| x.1 == len),
        "{id}: total not constant: {p:?}"
    );
    assert!(
        p.windows(2).all(|w| w[0].0 <= w[1].0),
        "{id}: progress went backwards: {p:?}"
    );
    assert_eq!(p.last().unwrap().0, len, "{id}: did not finish at 100%");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_striped_roundtrip() {
    let data = pattern(64 * 1024 * 1024 + 123, 127);
    let local = local_temp().join("striped");
    std::fs::write(&local, &data).unwrap();
    for channels in [None, Some(1)] {
        let b = in_process(server::Opts {
            sftp_channels: channels,
            ..Default::default()
        })
        .await;
        let mut request = req(&b);
        request["sftpLanes"] = 4.into();
        let c = connect_ok(&request).await;
        assert_eq!(app().state::<SshState>().sftp_lanes(&c), 4);
        let fsyncs = server::FSYNCS.load(Ordering::SeqCst);
        Sftp(c.clone())
            .upload(&local, "/striped", "striped-upload")
            .await
            .unwrap();
        assert_eq!(
            server::FSYNCS.load(Ordering::SeqCst),
            fsyncs + 1,
            "one fsync for the finished part, whatever the channel count"
        );
        assert!(std::fs::read(b.server.as_ref().unwrap().root.join("striped")).unwrap() == data);
        assert_eq!(sftp::upload_sessions(&app().state(), &c), 0);
        disconnect(&c).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_large_file_progress() {
    let (listener, events) = collect("transfer-progress").await;
    const LEN: usize = 20 * 1024 * 1024;
    let data = pattern(LEN, 7);
    let dir = local_temp();
    let local = dir.join("large.bin");
    std::fs::write(&local, &data).unwrap();
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        let base = s.temp_dir().await;
        let remote = format!("{base}/large.bin");
        let (up, down) = (
            format!("e2e-large-up-{}", b.port),
            format!("e2e-large-down-{}", b.port),
        );

        s.upload(&local, &remote, &up).await.unwrap();
        assert_progress(&events, &up, LEN as u64).await;
        let back = dir.join(format!("back-{}.bin", b.port));
        // Through a copy on the server, which OpenSSH makes by itself (`copy-data`).
        let copy = format!("{base}/copy.bin");
        let id = format!("e2e-large-copy-{}", b.port);
        remote_copy(&c, &remote, &c, &copy, &id, false)
            .await
            .unwrap();
        assert_progress(&events, &id, LEN as u64).await;
        s.download(&copy, &back, &down).await.unwrap();
        assert_progress(&events, &down, LEN as u64).await;
        assert!(
            std::fs::read(&back).unwrap() == data,
            "{}: content differs",
            b.name
        );

        s.remove(&base, true).await.unwrap();
        disconnect(&c).await;
    }
    app().unlisten(listener);
}

async fn stalled(gate: &Gate) {
    tokio::time::timeout(WAIT, gate.stalled.notified())
        .await
        .expect("server did not reach the gate");
}

fn cancel(id: &str) {
    sftp::transfer_cancel(app().state(), id.into()).unwrap();
}

/// In-process: the server is held mid-transfer, the transfer is cancelled, then the server is released.
/// Download: the existing local file stays intact, no `.part` left. Upload: the existing remote file stays intact, no temp file left.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_transfer_cancel_mid_way() {
    // Much larger than the gate offset so the channel window fills up during upload.
    let data = pattern(16 * 1024 * 1024, 3);

    // Download
    let gate = Gate::new(GateAt::Offset(1024 * 1024));
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let root = b.server.as_ref().unwrap().root.clone();
    std::fs::write(root.join("source.bin"), &data).unwrap();
    let c = connect_ok(&req(&b)).await;
    let dir = local_temp();
    let dest = dir.join("target.bin");
    std::fs::write(&dest, "old content").unwrap();
    let task = {
        let (s, dest) = (Sftp(c.clone()), dest.clone());
        tokio::spawn(async move {
            s.download_opt("/source.bin", &dest, "e2e-cancel-down", true)
                .await
        })
    };
    stalled(&gate).await;
    cancel("e2e-cancel-down");
    gate.open.close();
    let r = tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
    assert_eq!(r, Err("err.sftp.cancelled".into()));
    assert_eq!(std::fs::read_to_string(&dest).unwrap(), "old content");
    assert_eq!(
        std::fs::read_dir(&dir).unwrap().count(),
        1,
        ".part file left behind"
    );
    assert_eq!(sftp::active_transfers(&app().state()), 0);
    disconnect(&c).await;

    // Upload (over an existing file)
    let gate = Gate::new(GateAt::Offset(1024 * 1024));
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let root = b.server.as_ref().unwrap().root.clone();
    std::fs::write(root.join("target.bin"), "old remote content").unwrap();
    let src = dir.join("source.bin");
    std::fs::write(&src, &data).unwrap();
    let c = connect_ok(&req(&b)).await;
    let task = {
        let (s, src) = (Sftp(c.clone()), src.clone());
        tokio::spawn(async move {
            s.upload_opt(&src, "/target.bin", "e2e-cancel-up", true)
                .await
        })
    };
    stalled(&gate).await;
    cancel("e2e-cancel-up");
    gate.open.close();
    let r = tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
    assert_eq!(r, Err("err.sftp.cancelled".into()));
    assert_eq!(
        std::fs::read_to_string(root.join("target.bin")).unwrap(),
        "old remote content"
    );
    assert_eq!(
        Sftp(c.clone()).names("/").await,
        ["target.bin"],
        "temp file left behind"
    );
    assert_eq!(sftp::active_transfers(&app().state()), 0);
    disconnect(&c).await;
}

/// A cancel issued during the planning (listing) phase of a folder download must not get lost.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_transfer_cancel_while_planning() {
    let gate = Gate::new(GateAt::ReadDir);
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let root = b.server.as_ref().unwrap().root.clone();
    std::fs::create_dir_all(root.join("folder/sub")).unwrap();
    std::fs::write(root.join("folder/sub/a.txt"), "a").unwrap();
    let c = connect_ok(&req(&b)).await;
    let dest = local_temp().join("folder");
    let task = {
        let (s, dest) = (Sftp(c.clone()), dest.clone());
        tokio::spawn(async move { s.download("/folder", &dest, "e2e-cancel-plan").await })
    };
    stalled(&gate).await;
    cancel("e2e-cancel-plan");
    gate.open.close();
    let r = tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
    assert_eq!(r, Err("err.sftp.cancelled".into()));
    assert!(!dest.join("sub/a.txt").exists());
    assert_eq!(sftp::active_transfers(&app().state()), 0);
    disconnect(&c).await;
}

/// In-process: the server closes the connection mid-transfer → the command errors, `ssh-closed` has a reason, no `.part` left.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_server_disconnect_mid_transfer() {
    let (listener, closed) = collect("ssh-closed").await;
    let gate = Gate::new(GateAt::Offset(1024 * 1024));
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let server = b.server.as_ref().unwrap();
    std::fs::write(server.root.join("source.bin"), pattern(4 * 1024 * 1024, 5)).unwrap();
    let c = connect_ok(&req(&b)).await;
    let dir = local_temp();
    let task = {
        let (s, dest) = (Sftp(c.clone()), dir.join("target.bin"));
        tokio::spawn(async move { s.download("/source.bin", &dest, "e2e-drop").await })
    };
    stalled(&gate).await;
    server.kick().await;
    let reason = wait_event(&closed, "connId", &c).await["reason"].clone();
    assert!(
        reason
            .as_str()
            .is_some_and(|r| r.contains("test server shut down")),
        "{reason}"
    );
    let r = tokio::time::timeout(WAIT, task)
        .await
        .expect("transfer hung after the disconnect")
        .unwrap();
    assert!(
        r.as_ref()
            .is_err_and(|e| e.starts_with("err.fs.error|") || e.starts_with("err.sftp.error|")),
        "{r:?}"
    );
    // After an error the partial file is kept so a retry can resume; the target file is not created.
    let left: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(left.len(), 1, "only the partial file should remain");
    assert!(left[0].to_string_lossy().ends_with(".part"));
    assert_eq!(sftp::active_transfers(&app().state()), 0);
    gate.open.close();
    app().unlisten(listener);
}

/// In-process: paths with a `denied` component are rejected; in the OpenSSH container `~/denied` is root-owned.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_permission_denied() {
    let local = local_temp();
    std::fs::write(local.join("a.txt"), "a").unwrap();
    std::fs::create_dir_all(local.join("folder")).unwrap();
    std::fs::write(local.join("folder/b.txt"), "b").unwrap();
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        let denied = format!("{}/{DENIED}", s.home().await.trim_end_matches('/'));
        let denied_err = Err("err.fs.denied".to_string());
        assert_eq!(
            s.upload(
                &local.join("a.txt"),
                &format!("{denied}/a.txt"),
                "e2e-denied-1"
            )
            .await,
            denied_err,
            "{}",
            b.name
        );
        assert_eq!(
            s.upload(
                &local.join("folder"),
                &format!("{denied}/k"),
                "e2e-denied-2"
            )
            .await,
            denied_err,
            "{}",
            b.name
        );
        assert_eq!(
            s.mkdir(&format!("{denied}/new")).await,
            denied_err,
            "{}",
            b.name
        );
        assert_eq!(
            s.write(&format!("{denied}/note.txt"), "x").await,
            denied_err,
            "{}",
            b.name
        );
        assert_eq!(sftp::active_transfers(&app().state()), 0);
        disconnect(&c).await;
    }
}

/// Number of skipped entries in an `err.sftp.skipped` result (panics on any other result).
fn skipped_count(r: &CmdResult<()>) -> usize {
    let err = r.as_ref().expect_err("expected skipped entries");
    let (key, params) = err.split_once('|').unwrap_or((err, ""));
    assert_eq!(key, "err.sftp.skipped", "{err}");
    let params: Value = serde_json::from_str(params).unwrap();
    params["count"].as_str().unwrap().parse().unwrap()
}

/// Folder with a small and a large (sequential path) file named `denied` and a subfolder named `denied`:
/// the in-process server refuses every path that contains that component.
fn denied_fixture(root: &Path) {
    let big = pattern(FOLDER_BIG, 7);
    std::fs::create_dir_all(root.join("sub/denied")).unwrap();
    std::fs::create_dir_all(root.join("big")).unwrap();
    std::fs::write(root.join("a.txt"), "A").unwrap();
    std::fs::write(root.join("denied"), "no access").unwrap();
    std::fs::write(root.join("sub/b.txt"), "BB").unwrap();
    std::fs::write(root.join("sub/denied/c.txt"), "C").unwrap();
    std::fs::write(root.join("big/denied"), &big).unwrap();
    std::fs::write(root.join("big/ok.bin"), &big).unwrap();
}

/// Larger than the parallel small-file limit (1 MiB): such files take the sequential path.
const FOLDER_BIG: usize = 1024 * 1024 + 4096;

/// What is left of `denied_fixture` after the refused entries are skipped.
fn denied_fixture_rest() -> BTreeMap<String, Option<Vec<u8>>> {
    BTreeMap::from([
        ("a.txt".to_string(), Some(b"A".to_vec())),
        ("big".to_string(), None),
        ("big/ok.bin".to_string(), Some(pattern(FOLDER_BIG, 7))),
        ("sub".to_string(), None),
        ("sub/b.txt".to_string(), Some(b"BB".to_vec())),
    ])
}

/// A refused file or folder inside a folder transfer is skipped, the rest is transferred and the
/// transfer ends with an error that counts the skipped entries (download, upload, remote copy).
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_folder_transfers_skip_denied_entries() {
    let b = in_process(Opts::default()).await;
    let root = b.server.as_ref().unwrap().root.clone();
    denied_fixture(&root.join("tree"));
    let c = connect_ok(&req(&b)).await;
    let s = Sftp(c.clone());

    let dl = local_temp().join("tree");
    let r = s.download("/tree", &dl, "e2e-skip-down").await;
    assert_eq!(skipped_count(&r), 3, "{r:?}");
    assert!(local_tree(&dl) == denied_fixture_rest(), "download");

    let up = local_temp().join("up");
    denied_fixture(&up);
    let r = s.upload(&up, "/uploaded", "e2e-skip-up").await;
    assert_eq!(skipped_count(&r), 3, "{r:?}");
    assert!(
        local_tree(&root.join("uploaded")) == denied_fixture_rest(),
        "upload"
    );

    let r = remote_copy(&c, "/tree", &c, "/copied", "e2e-skip-copy", false).await;
    assert_eq!(skipped_count(&r), 3, "{r:?}");
    assert!(
        local_tree(&root.join("copied")) == denied_fixture_rest(),
        "remote copy"
    );

    // The selected folder itself still fails as a whole.
    assert_eq!(
        s.download("/tree/sub/denied", &local_temp().join("x"), "e2e-skip-root")
            .await,
        Err("err.fs.denied".into())
    );
    assert_eq!(sftp::active_transfers(&app().state()), 0);
    disconnect(&c).await;
}

/// chmod 000 does not stop root: permission fixtures are skipped when the tests run as root.
#[cfg(unix)]
fn ignores_permissions(dir: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    let p = dir.join("permission-probe");
    std::fs::write(&p, "").unwrap();
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o000)).unwrap();
    let readable = std::fs::File::open(&p).is_ok();
    std::fs::remove_file(&p).unwrap();
    readable
}

/// Local side: a non-UTF-8 name, an unreadable file or folder (upload) and a read-only target folder (download)
/// skip only those entries.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_folder_transfers_skip_local_entries() {
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::PermissionsExt;
    let mode =
        |p: &Path, m: u32| std::fs::set_permissions(p, std::fs::Permissions::from_mode(m)).unwrap();
    let up = local_temp().join("up");
    std::fs::create_dir_all(up.join("locked")).unwrap();
    if ignores_permissions(&up) {
        eprintln!("skipped: running as root, permissions are not enforced");
        return;
    }
    let b = in_process(Opts::default()).await;
    let root = b.server.as_ref().unwrap().root.clone();
    let c = connect_ok(&req(&b)).await;
    let s = Sftp(c.clone());

    std::fs::write(up.join("ok.txt"), "ok").unwrap();
    std::fs::write(up.join("secret.txt"), "secret").unwrap();
    std::fs::write(up.join("locked/inner.txt"), "inner").unwrap();
    std::fs::write(up.join(OsStr::from_bytes(b"bad\xff.txt")), "bad").unwrap();
    mode(&up.join("secret.txt"), 0o000);
    mode(&up.join("locked"), 0o000);
    let r = s.upload(&up, "/up", "e2e-skip-local-up").await;
    mode(&up.join("secret.txt"), 0o644);
    mode(&up.join("locked"), 0o755);
    assert_eq!(skipped_count(&r), 3, "{r:?}");
    assert!(
        local_tree(&root.join("up"))
            == BTreeMap::from([("ok.txt".to_string(), Some(b"ok".to_vec()))]),
        "upload"
    );

    // Remote: a non-UTF-8 name (reported lossily by the server) and files below a read-only local folder.
    std::fs::create_dir_all(root.join("dl/sub/deeper")).unwrap();
    std::fs::write(root.join("dl/x.txt"), "x").unwrap();
    std::fs::write(root.join("dl/sub/y.txt"), "y").unwrap();
    std::fs::write(root.join("dl/sub/deeper/z.txt"), "z").unwrap();
    std::fs::write(
        root.join("dl").join(OsStr::from_bytes(b"bad\xff.bin")),
        "bad",
    )
    .unwrap();
    let dest = local_temp().join("dl");
    std::fs::create_dir_all(dest.join("sub")).unwrap();
    mode(&dest.join("sub"), 0o555);
    let r = s.download("/dl", &dest, "e2e-skip-local-down").await;
    mode(&dest.join("sub"), 0o755);
    assert_eq!(skipped_count(&r), 3, "{r:?}");
    assert!(
        local_tree(&dest)
            == BTreeMap::from([
                ("sub".to_string(), None),
                ("x.txt".to_string(), Some(b"x".to_vec())),
            ]),
        "download"
    );
    // An unsearchable local folder (0o000): its subfolder can't even be checked, and is skipped the same way.
    let dest = local_temp().join("dl0");
    std::fs::create_dir_all(dest.join("sub")).unwrap();
    mode(&dest.join("sub"), 0o000);
    let r = s.download("/dl", &dest, "e2e-skip-local-down-0").await;
    mode(&dest.join("sub"), 0o755);
    assert_eq!(skipped_count(&r), 3, "{r:?}");
    assert_eq!(
        std::fs::read(dest.join("x.txt")).unwrap(),
        b"x",
        "download 0o000"
    );
    assert_eq!(sftp::active_transfers(&app().state()), 0);
    disconnect(&c).await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_chmod_and_modes() {
    let local = local_temp().join("new.txt");
    std::fs::write(&local, "uploaded").unwrap();
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        let base = s.temp_dir().await;
        let (file, dir) = (format!("{base}/file.txt"), format!("{base}/sub"));
        s.write(&file, "first").await.unwrap();
        s.mkdir(&dir).await.unwrap();
        s.chmod(&file, 0o640).await.unwrap();
        s.chmod(&dir, 0o750).await.unwrap();
        let perms = |list: Vec<crate::types::FileEntry>, name: &str| {
            list.into_iter().find(|e| e.name == name).unwrap().perms
        };
        assert_eq!(
            perms(s.list(&base).await.unwrap(), "file.txt"),
            Some(0o640),
            "{}",
            b.name
        );
        assert_eq!(
            perms(s.list(&base).await.unwrap(), "sub"),
            Some(0o750),
            "{}",
            b.name
        );

        // Saving and uploading over the file keep existing permissions.
        s.write(&file, "second").await.unwrap();
        assert_eq!(
            perms(s.list(&base).await.unwrap(), "file.txt"),
            Some(0o640),
            "{}",
            b.name
        );
        s.upload(&local, &file, "e2e-chmod-up").await.unwrap();
        assert_eq!(s.read(&file).await.unwrap(), "uploaded");
        assert_eq!(
            perms(s.list(&base).await.unwrap(), "file.txt"),
            Some(0o640),
            "{}",
            b.name
        );

        assert_eq!(
            s.chmod(&format!("{base}/missing"), 0o600).await,
            Err("err.fs.notFound".into())
        );

        // A non-writable folder can't take the temp file: the save is refused instead of writing in place
        // (a disconnect mid-write would leave a truncated file). In-process only: the test user is not root there.
        if b.server.is_some() {
            let locked = format!("{dir}/locked.txt");
            s.write(&locked, "original").await.unwrap();
            s.chmod(&dir, 0o550).await.unwrap();
            assert_eq!(
                s.write(&locked, "replacement").await,
                Err("err.editor.dirNotWritable".into())
            );
            assert_eq!(s.read(&locked).await.unwrap(), "original");
            s.chmod(&dir, 0o750).await.unwrap();
            s.remove(&locked, false).await.unwrap();
        }

        // Recursive chmod applies to the whole tree; a folder stays usable: x where the mode gives r.
        let deep = format!("{dir}/deep");
        s.mkdir(&deep).await.unwrap();
        s.write(&format!("{deep}/note.txt"), "x").await.unwrap();
        sftp::sftp_chmod(
            app().clone(),
            app().state(),
            app().state(),
            c.clone(),
            dir.clone(),
            0o600,
            Some(true),
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            perms(s.list(&base).await.unwrap(), "sub"),
            Some(0o700),
            "{}",
            b.name
        );
        sftp::sftp_chmod(
            app().clone(),
            app().state(),
            app().state(),
            c.clone(),
            dir.clone(),
            0o700,
            Some(true),
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            perms(s.list(&deep).await.unwrap(), "note.txt"),
            Some(0o700),
            "{}",
            b.name
        );
        s.remove(&base, true).await.unwrap();
        disconnect(&c).await;
    }
}

/// A name that is not valid UTF-8 reaches the client lossily decoded and cannot be addressed: recursive chmod and
/// delete handle everything else and then report how many entries they left. In-process server only (the OpenSSH
/// image has no such fixture).
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_recursive_ops_report_unreadable_names() {
    use std::os::unix::ffi::OsStrExt;
    for b in backends().await {
        let Some(srv) = &b.server else { continue };
        let tree = srv.root.join("e2e-latin1");
        std::fs::create_dir_all(tree.join("sub")).unwrap();
        std::fs::write(tree.join(std::ffi::OsStr::from_bytes(b"caf\xe9.txt")), "x").unwrap();
        std::fs::write(tree.join("sub/plain.txt"), "x").unwrap();
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        let dir = format!("{}/e2e-latin1", s.home().await.trim_end_matches('/'));
        let chmod = sftp::sftp_chmod(
            app().clone(),
            app().state(),
            app().state(),
            c.clone(),
            dir.clone(),
            0o700,
            Some(true),
            None,
        )
        .await;
        assert!(chmod.unwrap_err().starts_with("err.fs.unreadableNames|"));
        let removed = s.remove(&dir, true).await;
        assert!(removed.unwrap_err().starts_with("err.fs.unreadableNames|"));
        // Everything addressable is gone; only the folder holding the unreadable name is left
        assert!(!tree.join("sub").exists());
        assert_eq!(std::fs::read_dir(&tree).unwrap().count(), 1);
        std::fs::remove_dir_all(&tree).unwrap();
        disconnect(&c).await;
    }
}

/// `e2e-links`: `sub/`, `normal.txt`, `dir-link → dir`, `file-link → file`, `dangling → missing`.
/// The Dockerfile creates it in the OpenSSH container; for the in-process server it is created here.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_symlinks() {
    use std::os::unix::fs::symlink;
    for b in backends().await {
        if let Some(srv) = &b.server {
            let l = srv.root.join("e2e-links");
            std::fs::create_dir_all(l.join("sub")).unwrap();
            std::fs::create_dir_all(srv.root.join("target-dir")).unwrap();
            std::fs::write(srv.root.join("target-dir/kept.txt"), "untouched").unwrap();
            std::fs::write(srv.root.join("target.txt"), "target").unwrap();
            std::fs::write(l.join("normal.txt"), "hello\n").unwrap();
            symlink("../target-dir", l.join("dir-link")).unwrap();
            symlink("../target.txt", l.join("file-link")).unwrap();
            symlink("../missing", l.join("dangling")).unwrap();
        }
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        if b.server.is_none() {
            let source = local_temp();
            std::fs::write(source.join("origin"), "dokunma").unwrap();
            symlink("origin", source.join("alias")).unwrap();
            let dir = s.temp_dir().await;
            let remote = format!("{dir}/source");
            let mirror = format!("{dir}/mirror");
            let local = local_temp().join("back");
            sftp::sftp_upload(
                app().clone(),
                app().state(),
                app().state(),
                c.clone(),
                source.display().to_string(),
                remote.clone(),
                "links-up".into(),
                false,
                None,
                Some(true),
            )
            .await
            .unwrap();
            sftp::sftp_remote_copy(
                app().clone(),
                app().state(),
                app().state(),
                c.clone(),
                remote,
                c.clone(),
                mirror.clone(),
                "links-copy".into(),
                false,
                Some(true),
            )
            .await
            .unwrap();
            sftp::sftp_download(
                app().clone(),
                app().state(),
                app().state(),
                c.clone(),
                mirror,
                local.display().to_string(),
                "links-down".into(),
                false,
                None,
                Some(true),
            )
            .await
            .unwrap();
            assert_eq!(
                std::fs::read_link(local.join("alias")).unwrap(),
                std::path::Path::new("origin")
            );
        }
        let links = format!("{}/e2e-links", s.home().await.trim_end_matches('/'));
        let kinds: Vec<_> = s
            .list(&links)
            .await
            .unwrap()
            .into_iter()
            .map(|e| (e.name, e.kind))
            .collect();
        let expected = [
            ("sub", EntryKind::Dir),
            ("dangling", EntryKind::Symlink),
            ("dir-link", EntryKind::Symlink),
            ("file-link", EntryKind::Symlink),
            ("normal.txt", EntryKind::File),
        ]
        .map(|(n, k)| (n.to_string(), k));
        assert_eq!(kinds, expected, "{}", b.name);

        if let Some(srv) = &b.server {
            let upload = local_temp();
            std::fs::write(upload.join("file-link"), "değişti").unwrap();
            for id in ["tek", "çok"] {
                let result = s.upload(&upload, &links, id).await;
                assert_eq!(
                    std::fs::read_to_string(srv.root.join("target.txt")).unwrap(),
                    "target"
                );
                let e = result.unwrap_err();
                assert!(
                    e.starts_with("err.sftp.skipped|") && e.contains("err.fs.special"),
                    "{e}"
                );
                std::fs::write(upload.join("normal.txt"), "hello\n").unwrap();
            }
            // The link did not stop the file next to it
            std::fs::write(upload.join("normal.txt"), "changed\n").unwrap();
            assert!(s.upload(&upload, &links, "link-and-file").await.is_err());
            assert_eq!(
                std::fs::read_to_string(srv.root.join("e2e-links/normal.txt")).unwrap(),
                "changed\n"
            );
        }

        // A folder download does not follow the links inside it; they are reported as skipped.
        let dest = local_temp().join("links");
        let e = s
            .download(&links, &dest, "e2e-links-down")
            .await
            .unwrap_err();
        assert!(
            e.starts_with("err.sftp.skipped|")
                && e.contains(r#""count":"3""#)
                && ["dangling", "dir-link", "file-link"].iter().all(
                    |n| e.contains(&format!(r#"\"error\":\"err.fs.special\",\"rel\":\"{n}\""#))
                ),
            "{}: {e}",
            b.name
        );
        let got: Vec<_> = local_tree(&dest).into_keys().collect();
        assert_eq!(got, ["normal.txt", "sub"], "{}", b.name);
        // A local folder that is a symlink is not written through (it could lead outside the target): it is skipped.
        let outside = local_temp();
        let dest = local_temp().join("links");
        std::fs::create_dir(&dest).unwrap();
        symlink(&outside, dest.join("sub")).unwrap();
        let res = s.download(&links, &dest, "e2e-links-down").await;
        assert!(
            res.as_ref()
                .is_err_and(|e| e.starts_with("err.sftp.skipped|") && e.contains("targetNotDir")),
            "{}: {res:?}",
            b.name
        );
        assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);

        if let Some(srv) = &b.server {
            // Saving through the link updates the target file; the link stays a link.
            s.write("/e2e-links/file-link", "updated").await.unwrap();
            assert_eq!(
                std::fs::read_to_string(srv.root.join("target.txt")).unwrap(),
                "updated"
            );
            assert!(
                srv.root
                    .join("e2e-links/file-link")
                    .symlink_metadata()
                    .unwrap()
                    .is_symlink()
            );
            // Recursive delete does not follow a directory link.
            s.remove("/e2e-links", true).await.unwrap();
            assert!(!srv.root.join("e2e-links").exists());
            assert_eq!(
                std::fs::read_to_string(srv.root.join("target-dir/kept.txt")).unwrap(),
                "untouched"
            );
        }
        disconnect(&c).await;
    }
}

/// Folder upload/download/remote copy with preserve_links=true keeps only safe relative links inside the tree;
/// absolute, `..`/backslash/colon/U+FFFD links and links through an existing symlink are skipped and reported.
/// Default preserve_links=false still skips every link.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_preserve_links_copies_only_safe_relative_links() {
    use std::fs::read_link;
    use std::os::unix::fs::symlink;
    let backend = in_process(server::Opts::default()).await;
    let root = backend.server.as_ref().unwrap().root.clone();
    let c = connect_ok(&req(&backend)).await;
    let safe = [
        ("safe-file", "a.txt"),
        ("safe-sub", "sub"),
        ("safe-dot", "./a.txt"),
        ("safe-nested", "sub/b.txt"),
    ];
    let unsafe_links = [
        ("abs", "/etc/hostname"),
        ("up", "../outside"),
        ("dotdot", "sub/../a.txt"),
        ("back", "..\\outside"),
        ("drive", "C:/Windows"),
        ("bad", "bad\u{fffd}name"),
    ];
    let add_tree = |base: &Path| {
        std::fs::create_dir_all(base.join("sub")).unwrap();
        std::fs::write(base.join("a.txt"), "A").unwrap();
        std::fs::write(base.join("sub/b.txt"), "B").unwrap();
        for &(name, target) in &safe {
            symlink(target, base.join(name)).unwrap();
        }
        for &(name, target) in &unsafe_links {
            symlink(target, base.join(name)).unwrap();
        }
    };
    let check_safe = |base: &Path, label: &str| {
        assert_eq!(
            std::fs::read_to_string(base.join("a.txt")).unwrap(),
            "A",
            "{label}"
        );
        assert_eq!(
            std::fs::read_to_string(base.join("sub/b.txt")).unwrap(),
            "B",
            "{label}"
        );
        for &(name, target) in &safe {
            assert_eq!(
                read_link(base.join(name)).unwrap(),
                Path::new(target),
                "{label}: {name}"
            );
        }
        for &(name, _) in &unsafe_links {
            assert!(
                std::fs::symlink_metadata(base.join(name)).is_err(),
                "{label}: {name}"
            );
        }
    };
    let no_links = |base: &Path, label: &str| {
        for dir in [base.to_path_buf(), base.join("sub")] {
            for entry in std::fs::read_dir(dir).unwrap() {
                let p = entry.unwrap().path();
                assert!(
                    !std::fs::symlink_metadata(&p)
                        .unwrap()
                        .file_type()
                        .is_symlink(),
                    "{label}: {} is a symlink",
                    p.display()
                );
            }
        }
    };

    // Local source tree for the upload paths.
    let src = local_temp().join("src");
    add_tree(&src);
    let upload = |local: &Path, remote: &str, id: &str, preserve: Option<bool>| {
        let (local, remote, id) = (
            local.display().to_string(),
            remote.to_string(),
            id.to_string(),
        );
        let c = c.clone();
        async move {
            sftp::sftp_upload(
                app().clone(),
                app().state(),
                app().state(),
                c,
                local,
                remote,
                id,
                false,
                None,
                preserve,
            )
            .await
        }
    };

    // Upload preserve_links=true: safe relative links kept, unsafe links skipped/reported.
    let e = upload(&src, "/links", "links-up", Some(true))
        .await
        .unwrap_err();
    assert!(
        e.starts_with("err.sftp.skipped|") && e.contains(r#""count":"6""#),
        "{e}"
    );
    check_safe(&root.join("links"), "upload");

    // Default preserve_links=false unchanged: every link skipped, files/folders copied.
    let e = upload(&src, "/links-default", "links-up-default", None)
        .await
        .unwrap_err();
    assert!(
        e.starts_with("err.sftp.skipped|") && e.contains(r#""count":"10""#),
        "{e}"
    );
    assert_eq!(
        std::fs::read_to_string(root.join("links-default/a.txt")).unwrap(),
        "A"
    );
    assert_eq!(
        std::fs::read_to_string(root.join("links-default/sub/b.txt")).unwrap(),
        "B"
    );
    no_links(&root.join("links-default"), "upload default");

    // Remote copy and download of the safe tree preserve the same relative links.
    sftp::sftp_remote_copy(
        app().clone(),
        app().state(),
        app().state(),
        c.clone(),
        "/links".into(),
        c.clone(),
        "/links-copy".into(),
        "links-copy".into(),
        false,
        Some(true),
    )
    .await
    .unwrap();
    check_safe(&root.join("links-copy"), "remote copy");
    let down = local_temp().join("down");
    let local = down.display().to_string();
    sftp::sftp_download(
        app().clone(),
        app().state(),
        app().state(),
        c.clone(),
        "/links-copy".into(),
        local,
        "links-down".into(),
        false,
        None,
        Some(true),
    )
    .await
    .unwrap();
    check_safe(&down, "download");

    // A remote tree with unsafe links: download/remote copy keep safe links and report the rest skipped.
    let remote_bad = root.join("remote-bad");
    add_tree(&remote_bad);
    let down_bad = local_temp().join("down-bad");
    let e = sftp::sftp_download(
        app().clone(),
        app().state(),
        app().state(),
        c.clone(),
        "/remote-bad".into(),
        down_bad.display().to_string(),
        "links-down-bad".into(),
        false,
        None,
        Some(true),
    )
    .await
    .unwrap_err();
    assert!(
        e.starts_with("err.sftp.skipped|") && e.contains(r#""count":"6""#),
        "{e}"
    );
    check_safe(&down_bad, "download unsafe tree");

    let down_plain = local_temp().join("down-plain");
    let e = sftp::sftp_download(
        app().clone(),
        app().state(),
        app().state(),
        c.clone(),
        "/remote-bad".into(),
        down_plain.display().to_string(),
        "links-down-plain".into(),
        false,
        None,
        None,
    )
    .await
    .unwrap_err();
    assert!(
        e.starts_with("err.sftp.skipped|") && e.contains(r#""count":"10""#),
        "{e}"
    );
    assert_eq!(
        std::fs::read_to_string(down_plain.join("a.txt")).unwrap(),
        "A"
    );
    no_links(&down_plain, "download default");

    let e = sftp::sftp_remote_copy(
        app().clone(),
        app().state(),
        app().state(),
        c.clone(),
        "/remote-bad".into(),
        c.clone(),
        "/bad-copy".into(),
        "links-bad-copy".into(),
        false,
        Some(true),
    )
    .await
    .unwrap_err();
    assert!(
        e.starts_with("err.sftp.skipped|") && e.contains(r#""count":"6""#),
        "{e}"
    );
    check_safe(&root.join("bad-copy"), "remote copy unsafe tree");

    // A link whose relative target goes through an existing remote symlink is skipped, not written through it.
    let dest_with_link = root.join("dest-with-link");
    let outside = root.join("outside");
    std::fs::create_dir_all(&dest_with_link).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    symlink(&outside, dest_with_link.join("escape")).unwrap();
    let one = local_temp();
    symlink("escape/file", one.join("through")).unwrap();
    let e = upload(
        &one.join("through"),
        "/dest-with-link/through",
        "links-through",
        Some(true),
    )
    .await
    .unwrap_err();
    assert!(
        e.starts_with("err.sftp.skipped|") && e.contains(r#""count":"1""#),
        "{e}"
    );
    assert!(std::fs::symlink_metadata(dest_with_link.join("through")).is_err());

    // A folder upload (and remote copy) onto an existing symlink target skips it without writing through it.
    let collision = local_temp().join("collision");
    std::fs::create_dir_all(&collision).unwrap();
    std::fs::write(collision.join("escape"), "pwn").unwrap();
    let e = upload(&collision, "/dest-with-link", "links-collision", Some(true))
        .await
        .unwrap_err();
    assert!(
        e.starts_with("err.sftp.skipped|") && e.contains("err.fs.special"),
        "{e}"
    );
    assert!(
        std::fs::symlink_metadata(dest_with_link.join("escape"))
            .unwrap()
            .file_type()
            .is_symlink()
    );
    assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);

    let remote_collision = root.join("remote-collision");
    std::fs::create_dir_all(&remote_collision).unwrap();
    std::fs::write(remote_collision.join("escape"), "pwn").unwrap();
    let e = sftp::sftp_remote_copy(
        app().clone(),
        app().state(),
        app().state(),
        c.clone(),
        "/remote-collision".into(),
        c.clone(),
        "/dest-with-link".into(),
        "links-collision-copy".into(),
        false,
        Some(true),
    )
    .await
    .unwrap_err();
    assert!(
        e.starts_with("err.sftp.skipped|") && e.contains("err.fs.special"),
        "{e}"
    );
    assert!(
        std::fs::symlink_metadata(dest_with_link.join("escape"))
            .unwrap()
            .file_type()
            .is_symlink()
    );
    assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);
    disconnect(&c).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_text_limits() {
    const LIMIT: usize = 5 * 1024 * 1024;
    let bin = local_temp().join("binary.bin");
    std::fs::write(&bin, [0xff, 0xfe, 0x00, 0x80]).unwrap();
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        let base = s.temp_dir().await;
        let p = |n: &str| format!("{base}/{n}");

        let exact = "a".repeat(LIMIT);
        s.write(&p("exact.txt"), &exact).await.unwrap();
        assert!(
            s.read(&p("exact.txt")).await.unwrap() == exact,
            "{}: could not read 5 MiB",
            b.name
        );
        // The editor cannot save more than it can open; a larger file can still arrive by upload.
        assert_eq!(
            s.write(&p("over.txt"), &"a".repeat(LIMIT + 1)).await,
            Err("err.sftp.tooBig".into())
        );
        let over = local_temp().join("over.txt");
        std::fs::write(&over, "a".repeat(LIMIT + 1)).unwrap();
        s.upload(&over, &p("over.txt"), "e2e-over").await.unwrap();
        assert_eq!(s.read(&p("over.txt")).await, Err("err.sftp.tooBig".into()));
        s.upload(&bin, &p("binary.bin"), "e2e-binary")
            .await
            .unwrap();
        assert_eq!(
            s.read(&p("binary.bin")).await,
            Err("err.sftp.notText".into())
        );
        s.write(&p("empty.txt"), "").await.unwrap();
        assert_eq!(s.read(&p("empty.txt")).await.unwrap(), "");
        assert_eq!(
            s.read(&p("missing.txt")).await,
            Err("err.fs.notFound".into())
        );

        // Saving over a directory is rejected; the directory stays in place.
        s.mkdir(&p("dir")).await.unwrap();
        s.write(&p("dir/inner.txt"), "inner").await.unwrap();
        assert!(
            s.write(&p("dir"), "x")
                .await
                .is_err_and(|e| e.starts_with("err.fs.targetIsDir|"))
        );
        assert_eq!(s.read(&p("dir/inner.txt")).await.unwrap(), "inner");
        assert!(no_temp_files(&s.names(&base).await), "{}", b.name);

        s.remove(&base, true).await.unwrap();
        disconnect(&c).await;
    }
}

/// Recursive chmod, folder planning, remote copy and recursive delete run in parallel (levels, small-file workers):
/// at 100 ms RTT, 9 folders and 80 files take seconds instead of one round trip at a time (~15 s, 85 s for the copy).
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_recursive_operations_run_in_parallel() {
    use std::os::unix::fs::PermissionsExt;
    let b = in_process(server::Opts::default()).await;
    let server = b.server.as_ref().unwrap();
    let tree = server.root.join("tree");
    for d in 0..4 {
        let sub = tree.join(format!("d{d}"));
        std::fs::create_dir_all(sub.join("deeper")).unwrap();
        for f in 0..10 {
            std::fs::write(sub.join(format!("f{f}.txt")), pattern(100, d * 10 + f)).unwrap();
            std::fs::write(sub.join(format!("deeper/g{f}.txt")), pattern(50, f)).unwrap();
        }
    }
    let (port, _proxy) = bench::delay_proxy(server.addr, Duration::from_millis(50)).await;
    forget_port(port);
    let mut r = req(&b);
    r["port"] = port.into();
    let c = connect_ok(&r).await;
    let s = Sftp(c.clone());
    s.home().await;
    let limit = Duration::from_secs(6);

    let t = Instant::now();
    sftp::sftp_chmod(
        app().clone(),
        app().state(),
        app().state(),
        c.clone(),
        "/tree".into(),
        0o751,
        Some(true),
        None,
    )
    .await
    .unwrap();
    let took = t.elapsed();
    eprintln!("chmod {took:?}");
    assert!(took < limit, "chmod {took:?}");
    let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&tree), 0o751);
    assert_eq!(mode(&tree.join("d3/deeper")), 0o751);
    assert_eq!(mode(&tree.join("d2/deeper/g9.txt")), 0o751);

    let local = local_temp().join("tree");
    let t = Instant::now();
    s.download("/tree", &local, "e2e-par-down").await.unwrap();
    eprintln!("download {:?}", t.elapsed());
    assert_eq!(local_tree(&local), local_tree(&tree));

    // Server-to-server copy: ~11 round trips per small file, 85 s here one file at a time.
    let t = Instant::now();
    remote_copy(&c, "/tree", &c, "/copy", "e2e-par-copy", false)
        .await
        .unwrap();
    let took = t.elapsed();
    eprintln!("remote copy {took:?}");
    assert!(took < Duration::from_secs(25), "remote copy {took:?}");
    assert_eq!(local_tree(&server.root.join("copy")), local_tree(&tree));
    assert_eq!(mode(&server.root.join("copy/d1/f3.txt")), 0o751);

    let t = Instant::now();
    s.remove("/tree", true).await.unwrap();
    let took = t.elapsed();
    eprintln!("remove {took:?}");
    assert!(took < limit, "remove {took:?}");
    assert!(!tree.exists());
    disconnect(&c).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_rename_and_delete() {
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        let base = s.temp_dir().await;
        let p = |n: &str| format!("{base}/{n}");
        s.write(&p("a.txt"), "A").await.unwrap();
        s.write(&p("b.txt"), "B").await.unwrap();
        s.mkdir(&p("d")).await.unwrap();

        // Renaming over an existing target is rejected; both files are kept.
        assert!(
            s.rename(&p("a.txt"), &p("b.txt")).await.is_err(),
            "{}",
            b.name
        );
        assert!(s.rename(&p("a.txt"), &p("d")).await.is_err(), "{}", b.name);
        assert_eq!(
            (
                s.read(&p("a.txt")).await.unwrap(),
                s.read(&p("b.txt")).await.unwrap()
            ),
            ("A".into(), "B".into())
        );
        s.rename(&p("a.txt"), &p("d/c.txt")).await.unwrap();
        assert_eq!(s.read(&p("d/c.txt")).await.unwrap(), "A");
        assert_eq!(
            s.rename(&p("missing"), &p("z")).await,
            Err("err.fs.notFound".into())
        );

        // Recursive delete: nested dirs, empty dirs, files.
        for d in ["d/e", "d/e/f", "d/empty", "d/e/f/g"] {
            s.mkdir(&p(d)).await.unwrap();
        }
        s.write(&p("d/e/f/g/deep.txt"), "deep").await.unwrap();
        s.write(&p("d/e/x.txt"), "x").await.unwrap();
        assert_eq!(
            s.remove(&p("d"), false).await,
            Err("err.fs.notEmpty".into())
        );
        s.remove(&p("d"), true).await.unwrap();
        assert_eq!(s.names(&base).await, ["b.txt"]);
        s.remove(&p("d/empty"), true).await.unwrap_err();
        assert_eq!(
            s.remove(&p("missing"), false).await,
            Err("err.fs.notFound".into())
        );
        for bad in ["", ".", "..", "/", "./"] {
            assert_eq!(
                s.remove(bad, true).await,
                Err("err.fs.protected".into()),
                "{bad:?}"
            );
        }
        s.remove(&base, true).await.unwrap();
        disconnect(&c).await;
    }
}

/// Concurrent large uploads get their own SFTP channel (each channel is capped by the server's window per round trip):
/// at 20 ms RTT three uploads take about as long as one. Extra channels close with their upload; if the server refuses
/// more channels (MaxSessions), the uploads share the main one.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_concurrent_uploads_use_extra_channels() {
    let data = pattern(2 * 1024 * 1024, 77);
    let src = local_temp().join("big.bin");
    std::fs::write(&src, &data).unwrap();
    async fn uploads(c: &str, src: &Path, n: usize, tag: &str) -> Duration {
        let t = Instant::now();
        let mut set = tokio::task::JoinSet::new();
        for i in 0..n {
            let (s, src) = (Sftp(c.to_string()), src.to_path_buf());
            let (remote, id) = (format!("/{tag}-{i}.bin"), format!("e2e-{tag}-{i}"));
            set.spawn(async move { s.upload(&src, &remote, &id).await });
        }
        while let Some(r) = set.join_next().await {
            r.unwrap().unwrap();
        }
        t.elapsed()
    }
    for channels in [None, Some(1)] {
        let b = in_process(server::Opts {
            sftp_channels: channels,
            ..Default::default()
        })
        .await;
        let server = b.server.as_ref().unwrap();
        let (port, _proxy) = bench::delay_proxy(server.addr, Duration::from_millis(10)).await;
        forget_port(port);
        let mut r = req(&b);
        r["port"] = port.into();
        let c = connect_ok(&r).await;
        Sftp(c.clone()).home().await;
        let one = uploads(&c, &src, 1, "one").await;
        let three = uploads(&c, &src, 3, "three").await;
        for i in 0..3 {
            assert!(std::fs::read(server.root.join(format!("three-{i}.bin"))).unwrap() == data);
        }
        assert_eq!(sftp::upload_sessions(&app().state(), &c), 0);
        if channels.is_none() {
            assert!(
                three < one * 2,
                "own channels: one {one:?}, three {three:?}"
            );
        } else {
            assert!(
                three > one * 2,
                "shared channel: one {one:?}, three {three:?}"
            );
        }
        disconnect(&c).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_concurrent_transfers() {
    const N: usize = 8;
    let dir = local_temp();
    let files: Vec<_> = (0..N)
        .map(|i| {
            let p = dir.join(format!("file-{i}.bin"));
            std::fs::write(&p, pattern(512 * 1024 + i * 1001, i as u32)).unwrap();
            p
        })
        .collect();
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let base = Sftp(c.clone()).temp_dir().await;
        let mut set = tokio::task::JoinSet::new();
        for (i, f) in files.iter().enumerate() {
            let (s, f, r) = (Sftp(c.clone()), f.clone(), format!("{base}/file-{i}.bin"));
            set.spawn(async move { s.upload(&f, &r, &format!("e2e-conc-up-{i}")).await });
        }
        while let Some(r) = set.join_next().await {
            r.unwrap().unwrap();
        }
        let back = local_temp();
        for i in 0..N {
            let (s, r, l) = (
                Sftp(c.clone()),
                format!("{base}/file-{i}.bin"),
                back.join(format!("{i}.bin")),
            );
            set.spawn(async move { s.download(&r, &l, &format!("e2e-conc-down-{i}")).await });
        }
        while let Some(r) = set.join_next().await {
            r.unwrap().unwrap();
        }
        for (i, f) in files.iter().enumerate() {
            assert!(
                std::fs::read(back.join(format!("{i}.bin"))).unwrap() == std::fs::read(f).unwrap(),
                "{}: {i}",
                b.name
            );
        }
        assert_eq!(sftp::active_transfers(&app().state()), 0);
        Sftp(c.clone()).remove(&base, true).await.unwrap();
        disconnect(&c).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_editor_stream_preserves_target_when_limit_exceeded() {
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        let base = s.temp_dir().await;
        let target = format!("{base}/file.txt");
        let session = sftp::session(&app().state(), &app().state(), &c)
            .await
            .unwrap();
        s.write(&target, "old").await.unwrap();

        assert_eq!(
            sftp::write_stream(&session, &target, &mut &b"extra"[..], 4, None).await,
            Err("err.editor.tooBig".into())
        );
        assert_eq!(s.read(&target).await.unwrap(), "old");
        assert!(no_temp_files(&s.names(&base).await));

        sftp::write_stream(&session, &target, &mut &b"new!"[..], 4, None)
            .await
            .unwrap();
        assert_eq!(s.read(&target).await.unwrap(), "new!");
        s.remove(&base, true).await.unwrap();
        disconnect(&c).await;
    }
}

/// External editor: when the local copy changes it is uploaded via SFTP; on stop the copy is deleted.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn external_edit_uploads_changes() {
    let (listener, events) = collect("external-edit").await;
    // The test binary as the "editor": it takes the file path as a test filter and exits without running tests.
    let editor = std::env::current_exe()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        let base = s.temp_dir().await;
        let remote = format!("{base}/notes ünicode.txt");
        s.write(&remote, "first version\n").await.unwrap();

        let id = external_edit::external_edit_open(
            app().clone(),
            app().state(),
            app().state(),
            c.clone(),
            remote.clone(),
            Some(editor.clone()),
            None,
        )
        .await
        .unwrap();
        let local = app()
            .path()
            .app_cache_dir()
            .unwrap()
            .join("edit")
            .join(&id)
            .join("notes ünicode.txt");
        assert_eq!(std::fs::read_to_string(&local).unwrap(), "first version\n");
        let has = |status: &str| {
            events
                .lock()
                .unwrap()
                .iter()
                .any(|e| e["editId"] == id.as_str() && e["status"] == status)
        };
        std::fs::write(&local, "changed in the editor, longer\n").unwrap();
        wait_until("uploaded event", || {
            let _ = app().emit(FLUSH_EVENT, ());
            has("uploaded") || has("error")
        })
        .await;
        assert!(has("uploaded"), "{}: {:?}", b.name, events.lock().unwrap());
        assert_eq!(
            s.read(&remote).await.unwrap(),
            "changed in the editor, longer\n"
        );
        assert!(no_temp_files(&s.names(&base).await));

        // Stop right after a save, before the watcher has seen it: the save is uploaded, not deleted.
        std::fs::write(&local, "saved, then stopped\n").unwrap();
        external_edit::external_edit_stop(app().clone(), app().state(), id.clone())
            .await
            .unwrap();
        assert!(!local.exists(), "local copy was not deleted");
        assert_eq!(s.read(&remote).await.unwrap(), "saved, then stopped\n");
        s.remove(&base, true).await.unwrap();
        disconnect(&c).await;
    }
    app().unlisten(listener);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn external_edit_review_preserves_draft_on_conflict() {
    let backend = in_process(server::Opts::default()).await;
    let conn = connect_ok(&req(&backend)).await;
    let s = Sftp(conn.clone());
    let path = format!("{}/xaxa.conf", s.temp_dir().await);
    s.write(&path, "port=80\n").await.unwrap();
    let editor = std::env::current_exe()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let open = || {
        external_edit::external_edit_open(
            app().clone(),
            app().state(),
            app().state(),
            conn.clone(),
            path.clone(),
            Some(editor.clone()),
            Some(true),
        )
    };
    let id = open().await.unwrap();
    assert_eq!(open().await.unwrap(), id);
    let draft = app()
        .path()
        .app_cache_dir()
        .unwrap()
        .join("edit")
        .join(&id)
        .join("xaxa.conf");
    let preview = || async {
        let snapshot = external_edit::external_edit_preview(
            app().clone(),
            app().state(),
            app().state(),
            app().state(),
            id.clone(),
        )
        .await
        .unwrap();
        serde_json::to_value(snapshot).unwrap()
    };
    let save = |text: &str| {
        external_edit::external_edit_save_review(
            app().clone(),
            app().state(),
            app().state(),
            app().state(),
            id.clone(),
            text.into(),
        )
    };

    std::fs::write(&draft, "port=81\n").unwrap();
    let first = preview().await;
    assert_eq!(first["remote"], "port=80\n");
    assert_eq!(first["draft"], "port=81\n");
    std::fs::write(&draft, "port=82\n").unwrap();
    assert_eq!(
        save("port=81\n").await,
        Err("err.editor.draftChanged".into())
    );
    assert_eq!(s.read(&path).await.unwrap(), "port=80\n");
    save("port=82\n").await.unwrap();
    assert_eq!(s.read(&path).await.unwrap(), "port=82\n");

    std::fs::write(&draft, "port=83\n").unwrap();
    assert_eq!(preview().await["baseline"], "port=82\n");
    s.write(&path, "port=84\n").await.unwrap();
    assert_eq!(save("port=83\n").await, Err("err.editor.conflict".into()));
    assert_eq!(s.read(&path).await.unwrap(), "port=84\n");
    assert_eq!(preview().await["draft"], "port=83\n");

    disconnect(&conn).await;
    let offline = preview().await;
    assert!(offline["remote"].is_null());
    assert_eq!(offline["draft"], "port=83\n");
    external_edit::external_edit_stop(app().clone(), app().state(), id.clone())
        .await
        .unwrap();
    assert!(!draft.exists());
}

fn pause(id: &str) {
    sftp::transfer_pause(app().state(), id.into()).unwrap();
}

fn assert_valid_part(p: &Path, data: &[u8], direction: &str) -> Vec<u8> {
    let b = std::fs::read(p).unwrap();
    assert!(
        !b.is_empty() && b.len() < data.len(),
        "{direction} partial size {}",
        b.len()
    );
    assert!(
        data.starts_with(&b),
        "{direction} partial did not match the source when paused"
    );
    b
}

fn change_part(p: &Path, data: &[u8], direction: &str) {
    let mut bytes = assert_valid_part(p, data, direction);
    bytes[0] ^= 0xFF;
    std::fs::write(p, bytes).unwrap();
}

fn assert_same_content(got: &[u8], data: &[u8], direction: &str) {
    assert_eq!(got.len(), data.len(), "{direction} size differs");
    assert!(got == data, "resumed {direction} content differs");
}

fn partial_file(dir: &Path) -> PathBuf {
    std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| path.extension().is_some_and(|ext| ext == "part"))
        .expect("transfer partial file")
}

/// Pause keeps the partial file, `resume` completes from where it stopped (download and upload); a target
/// larger than the source is rewritten from scratch.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_transfer_pause_and_resume() {
    let data = pattern(4 * 1024 * 1024, 11);
    let size = data.len() as u64;

    // Download
    let gate = Gate::new(GateAt::Offset(1024 * 1024));
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let root = b.server.as_ref().unwrap().root.clone();
    std::fs::write(root.join("source.bin"), &data).unwrap();
    let c = connect_ok(&req(&b)).await;
    let s = Sftp(c.clone());
    let dir = local_temp();
    let dest = dir.join("target.bin");
    let task = {
        let (s, dest) = (Sftp(c.clone()), dest.clone());
        tokio::spawn(async move { s.download("/source.bin", &dest, "e2e-pause-down").await })
    };
    stalled(&gate).await;
    pause("e2e-pause-down");
    gate.open.close();
    let r = tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
    assert_eq!(r, Err("err.transfer.paused".into()));
    assert!(!dest.exists());
    let part = partial_file(&dir);
    change_part(&part, &data, "download");
    s.download_opt("/source.bin", &dest, "e2e-pause-down", true)
        .await
        .unwrap();
    assert_same_content(&std::fs::read(&dest).unwrap(), &data, "download");
    assert!(!part.exists());

    // Partial larger than the source: not resumed, rewritten from scratch
    std::fs::write(&dest, pattern(size as usize + 10, 99)).unwrap();
    s.download_opt("/source.bin", &dest, "e2e-large-part", true)
        .await
        .unwrap();
    assert!(
        std::fs::read(&dest).unwrap() == data,
        "content differs after a large partial"
    );
    disconnect(&c).await;

    // Upload
    let gate = Gate::new(GateAt::Offset(1024 * 1024));
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let root = b.server.as_ref().unwrap().root.clone();
    let src = dir.join("source.bin");
    std::fs::write(&src, &data).unwrap();
    let c = connect_ok(&req(&b)).await;
    let s = Sftp(c.clone());
    let task = {
        let (s, src) = (Sftp(c.clone()), src.clone());
        tokio::spawn(async move { s.upload(&src, "/target.bin", "e2e-pause-up").await })
    };
    stalled(&gate).await;
    pause("e2e-pause-up");
    gate.open.close();
    let r = tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
    assert_eq!(r, Err("err.transfer.paused".into()));
    let rpart = partial_file(&root);
    assert!(!root.join("target.bin").exists());
    change_part(&rpart, &data, "upload");
    s.upload_opt(&src, "/target.bin", "e2e-pause-up", true)
        .await
        .unwrap();
    assert_same_content(
        &std::fs::read(root.join("target.bin")).unwrap(),
        &data,
        "upload",
    );
    assert_eq!(
        s.names("/").await,
        ["target.bin"],
        "partial file left behind"
    );
    assert_eq!(sftp::active_transfers(&app().state()), 0);
    disconnect(&c).await;
}

/// A resume compares only the end of what is there: a gap a lost connection left near the end is filled, and what lies
/// before is neither read nor sent again (a changed byte there stays).
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_resume_sends_only_what_is_missing() {
    const MB: usize = 1024 * 1024;
    let data = pattern(12 * MB, 21);
    let b = in_process(server::Opts::default()).await;
    let root = b.server.as_ref().unwrap().root.clone();
    let dir = local_temp();
    let src = dir.join("source.bin");
    std::fs::write(&src, &data).unwrap();
    std::fs::write(root.join("source.bin"), &data).unwrap();
    let c = connect_ok(&req(&b)).await;
    let s = Sftp(c.clone());
    let mtime = |path: &Path| {
        let modified = std::fs::metadata(path).unwrap().modified().unwrap();
        let secs = modified.duration_since(std::time::UNIX_EPOCH).unwrap();
        Some(u32::try_from(secs.as_secs()).unwrap())
    };
    let mut part = data[..10 * MB].to_vec();
    part[100] ^= 0xFF;
    let mut expected = data.clone();
    expected[100] ^= 0xFF;
    part[9 * MB..9 * MB + MB / 2].fill(0);
    let record = |id: &str, part| {
        let st = app().state::<sftp::SftpState>();
        st.parts.lock().unwrap().insert(id.into(), part);
    };

    std::fs::write(root.join("up.part"), &part).unwrap();
    record(
        "e2e-gap-up",
        sftp::Part::Remote {
            conn_id: c.clone(),
            target: "/up.bin".into(),
            path: "/up.part".into(),
            src_mtime: mtime(&src),
            src_size: None,
            old_size: None,
        },
    );
    s.upload_opt(&src, "/up.bin", "e2e-gap-up", true)
        .await
        .unwrap();
    assert_same_content(
        &std::fs::read(root.join("up.bin")).unwrap(),
        &expected,
        "upload",
    );
    assert!(!root.join("up.part").exists() && !kept("e2e-gap-up"));

    let (down, down_part) = (dir.join("down.bin"), dir.join("down.part"));
    std::fs::write(&down_part, &part).unwrap();
    record(
        "e2e-gap-down",
        sftp::Part::Local {
            target: down.clone(),
            path: down_part.clone(),
            src_mtime: mtime(&root.join("source.bin")),
            src_size: None,
        },
    );
    s.download_opt("/source.bin", &down, "e2e-gap-down", true)
        .await
        .unwrap();
    assert_same_content(&std::fs::read(&down).unwrap(), &expected, "download");
    assert!(!down_part.exists() && !kept("e2e-gap-down"));

    // A cut-off copy another program left: the upload adds the rest, unless the source changed after it was written
    let partial = &data[..8 * MB];
    let target = root.join("partial.bin");
    std::fs::write(&target, partial).unwrap();
    let mut middle = std::fs::File::options().write(true).open(&target).unwrap();
    std::io::Seek::seek(&mut middle, std::io::SeekFrom::Start(2 * MB as u64)).unwrap();
    std::io::Write::write_all(&mut middle, b"marker").unwrap();
    drop(middle);
    s.upload_opt(&src, "/partial.bin", "e2e-foreign", true)
        .await
        .unwrap();
    let got = std::fs::read(&target).unwrap();
    assert_eq!(got.len(), data.len());
    assert_eq!(&got[2 * MB..2 * MB + 6], b"marker", "sent again");
    assert!(got[8 * MB..] == data[8 * MB..]);

    std::fs::write(&target, partial).unwrap();
    std::fs::File::options()
        .write(true)
        .open(&target)
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(1_600_000_000))
        .unwrap();
    let mut old = std::fs::read(&target).unwrap();
    old[2 * MB] ^= 0xFF;
    std::fs::write(&target, &old).unwrap();
    std::fs::File::options()
        .write(true)
        .open(&target)
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(1_600_000_000))
        .unwrap();
    s.upload_opt(&src, "/partial.bin", "e2e-older", true)
        .await
        .unwrap();
    assert!(
        std::fs::read(&target).unwrap() == data,
        "an older version must be replaced"
    );
    assert_eq!(s.names("/").await, ["partial.bin", "source.bin", "up.bin"]);
    disconnect(&c).await;
}

/// The server stops answering mid-upload: pause and cancel still end the transfer within seconds, the part stays noted.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_pause_ends_a_transfer_on_a_frozen_connection() {
    let gate = Gate::new(GateAt::Offset(1024 * 1024));
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let src = local_temp().join("source.bin");
    std::fs::write(&src, pattern(4 * 1024 * 1024, 5)).unwrap();
    let c = connect_ok(&req(&b)).await;
    let task = {
        let (s, src) = (Sftp(c.clone()), src.clone());
        tokio::spawn(async move { s.upload(&src, "/target.bin", "e2e-frozen").await })
    };
    stalled(&gate).await;
    pause("e2e-frozen");
    let r = tokio::time::timeout(Duration::from_secs(8), task).await;
    assert_eq!(r.unwrap().unwrap(), Err("err.transfer.paused".into()));
    assert_eq!(sftp::active_transfers(&app().state()), 0);
    let noted = |st: &sftp::SftpState| {
        let parts = st.parts.lock().unwrap();
        parts.keys().any(|key| key.starts_with("e2e-frozen"))
    };
    assert!(noted(&app().state::<sftp::SftpState>()));
    gate.open.close();
    Sftp(c.clone())
        .upload_opt(&src, "/target.bin", "e2e-frozen", true)
        .await
        .unwrap();
    let root = &b.server.as_ref().unwrap().root;
    assert!(std::fs::read(root.join("target.bin")).unwrap() == std::fs::read(&src).unwrap());
    assert!(!noted(&app().state::<sftp::SftpState>()));
    disconnect(&c).await;
}

/// A link or file in place of a subfolder at the target skips that subfolder with its path; the rest is uploaded.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_folder_upload_skips_a_linked_subfolder() {
    let b = in_process(server::Opts::default()).await;
    let root = b.server.as_ref().unwrap().root.clone();
    let src = local_temp().join("site");
    std::fs::create_dir_all(src.join("storage/deep")).unwrap();
    std::fs::create_dir_all(src.join("public")).unwrap();
    std::fs::write(src.join("storage/deep/a"), "a").unwrap();
    std::fs::write(src.join("public/b"), "b").unwrap();
    std::fs::create_dir_all(root.join("site")).unwrap();
    std::fs::create_dir_all(root.join("shared")).unwrap();
    std::os::unix::fs::symlink("../shared", root.join("site/storage")).unwrap();
    let c = connect_ok(&req(&b)).await;
    let s = Sftp(c.clone());
    let e = s.upload(&src, "/site", "e2e-linked").await.unwrap_err();
    assert!(
        e.starts_with("err.sftp.skipped|") && e.contains("targetNotDir") && e.contains("storage"),
        "{e}"
    );
    assert_eq!(std::fs::read(root.join("site/public/b")).unwrap(), b"b");
    assert_eq!(std::fs::read_dir(root.join("shared")).unwrap().count(), 0);
    disconnect(&c).await;
}

/// A read-only source: the part is created writable so the resume can open it again, the target gets the real mode.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_read_only_upload_resumes() {
    use std::os::unix::fs::PermissionsExt;
    let data = pattern(4 * 1024 * 1024, 12);
    let gate = Gate::new(GateAt::Offset(1024 * 1024));
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let root = b.server.as_ref().unwrap().root.clone();
    let src = local_temp().join("source.bin");
    std::fs::write(&src, &data).unwrap();
    std::fs::set_permissions(&src, std::fs::Permissions::from_mode(0o444)).unwrap();
    let c = connect_ok(&req(&b)).await;
    let s = Sftp(c.clone());
    let task = {
        let (s, src) = (Sftp(c.clone()), src.clone());
        tokio::spawn(async move { s.upload(&src, "/target.bin", "e2e-read-only").await })
    };
    stalled(&gate).await;
    pause("e2e-read-only");
    gate.open.close();
    let r = tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
    assert_eq!(r, Err("err.transfer.paused".into()));
    s.upload_opt(&src, "/target.bin", "e2e-read-only", true)
        .await
        .unwrap();
    let target = root.join("target.bin");
    assert_same_content(&std::fs::read(&target).unwrap(), &data, "upload");
    let mode = std::fs::metadata(&target).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o444);
    // A local name this system would read as another one is refused (Windows: also "notes." and "notes ")
    let e = s
        .download("/target.bin", &local_temp().join(r"a\b"), "e2e-unsafe")
        .await
        .unwrap_err();
    assert!(e.starts_with("err.fs.unsafeName|"), "{e}");
    disconnect(&c).await;
}

/// Pausing an upload on several channels keeps what was sent, without gaps.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_striped_upload_pause_keeps_the_part() {
    let data = pattern(64 * 1024 * 1024 + 123, 129);
    let gate = Gate::new(GateAt::Offset(16 * 1024 * 1024));
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let root = b.server.as_ref().unwrap().root.clone();
    let src = local_temp().join("source.bin");
    std::fs::write(&src, &data).unwrap();
    let mut request = req(&b);
    request["sftpLanes"] = 4.into();
    let c = connect_ok(&request).await;
    let fsyncs = server::FSYNCS.load(Ordering::SeqCst);
    let task = {
        let (s, src) = (Sftp(c.clone()), src.clone());
        tokio::spawn(async move { s.upload(&src, "/target.bin", "e2e-striped-pause").await })
    };
    stalled(&gate).await;
    pause("e2e-striped-pause");
    gate.open.close();
    let r = tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
    assert_eq!(r, Err("err.transfer.paused".into()));
    assert_eq!(
        server::FSYNCS.load(Ordering::SeqCst),
        fsyncs,
        "a paused part is not fsynced"
    );
    let part = partial_file(&root);
    assert!(assert_valid_part(&part, &data, "striped upload").len() >= 16 * 1024 * 1024);
    let s = Sftp(c.clone());
    s.upload_opt(&src, "/target.bin", "e2e-striped-pause", true)
        .await
        .unwrap();
    assert_eq!(server::FSYNCS.load(Ordering::SeqCst), fsyncs + 1);
    let target = std::fs::read(root.join("target.bin")).unwrap();
    assert_same_content(&target, &data, "striped upload");
    assert!(!part.exists());
    disconnect(&c).await;
}

/// A lost connection leaves a gap where one channel was behind the others: the resumed upload fills it.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_striped_upload_fills_the_gap_of_a_lost_connection() {
    let data = pattern(64 * 1024 * 1024 + 123, 130);
    let gate = Gate::new(GateAt::LostWrite(16 * 1024 * 1024, false.into()));
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let root = b.server.as_ref().unwrap().root.clone();
    let src = local_temp().join("source.bin");
    std::fs::write(&src, &data).unwrap();
    let proxy = Proxy::start((b.host.clone(), b.port)).await;
    let mut request = req(&b);
    request["sftpLanes"] = 4.into();
    let direct = request.clone();
    request["port"] = proxy.port.into();
    let c = connect_ok(&request).await;
    let task = {
        let (s, src) = (Sftp(c.clone()), src.clone());
        tokio::spawn(async move { s.upload(&src, "/target.bin", "e2e-striped-gap").await })
    };
    stalled(&gate).await;
    // The other channels go on until they wait for the held one.
    let part = partial_file(&root);
    let mut len = 0;
    loop {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let now = std::fs::metadata(&part).unwrap().len();
        if now == len {
            break;
        }
        len = now;
    }
    drop(proxy);
    let r = tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
    assert!(r.is_err(), "{r:?}");
    let left = std::fs::read(&part).unwrap();
    let same = left.iter().zip(&data).take_while(|(a, b)| a == b).count();
    assert!(same < left.len(), "the test needs a gap");
    eprintln!("gap {} KiB before the end", (left.len() - same) / 1024);
    disconnect(&c).await;

    let c2 = connect_ok(&direct).await;
    sftp::transfer_rebind_conn(app().clone(), app().state(), app().state(), c, c2.clone()).unwrap();
    Sftp(c2.clone())
        .upload_opt(&src, "/target.bin", "e2e-striped-gap", true)
        .await
        .unwrap();
    let target = std::fs::read(root.join("target.bin")).unwrap();
    assert_same_content(&target, &data, "striped upload");
    disconnect(&c2).await;
}

/// A copy inside one server is done by the server where it can; a refused write is an error although it is only reported
/// when the file is closed; mid-size files of a folder go out over several channels.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_server_side_copy_refused_write_and_spread_folder() {
    let data = pattern(5 * 1024 * 1024 + 7, 77);
    for copy_data in [true, false] {
        let b = in_process(server::Opts {
            copy_data,
            ..Default::default()
        })
        .await;
        let root = b.server.as_ref().unwrap().root.clone();
        std::fs::create_dir(root.join("dir")).unwrap();
        std::fs::write(root.join("dir/large"), &data).unwrap();
        std::fs::write(root.join("dir/small"), "hello").unwrap();
        let c = connect_ok(&req(&b)).await;
        let (copies, fsyncs) = (
            server::COPIES.load(Ordering::SeqCst),
            server::FSYNCS.load(Ordering::SeqCst),
        );
        remote_copy(&c, "/dir", &c, "/copy", "e2e-copy-data", false)
            .await
            .unwrap();
        assert_eq!(
            local_tree(&root.join("copy")),
            local_tree(&root.join("dir"))
        );
        assert_eq!(
            server::COPIES.load(Ordering::SeqCst) - copies,
            u64::from(copy_data)
        );
        assert_eq!(server::FSYNCS.load(Ordering::SeqCst) - fsyncs, 2);
        disconnect(&c).await;
    }

    let local = local_temp().join("tree");
    std::fs::create_dir(&local).unwrap();
    for i in 0..5 {
        std::fs::write(local.join(format!("f{i}")), &data).unwrap();
    }
    let gate = Gate::new(GateAt::Offset(1024 * 1024));
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let c = connect_ok(&req(&b)).await;
    let task = {
        let (s, local) = (Sftp(c.clone()), local.clone());
        tokio::spawn(async move { s.upload(&local, "/tree", "e2e-spread").await })
    };
    wait_until("a channel per file in flight", || {
        sftp::upload_sessions(&app().state(), &c) == 4
    })
    .await;
    gate.open.close();
    task.await.unwrap().unwrap();
    assert_eq!(sftp::upload_sessions(&app().state(), &c), 0);
    let root = b.server.as_ref().unwrap().root.clone();
    assert_eq!(local_tree(&root.join("tree")), local_tree(&local));
    disconnect(&c).await;

    let b = in_process(server::Opts {
        gate: Some(Gate::new(GateAt::RefusedWrite(4 * 1024 * 1024))),
        ..Default::default()
    })
    .await;
    let root = b.server.as_ref().unwrap().root.clone();
    std::fs::write(root.join("target"), "old").unwrap();
    let c = connect_ok(&req(&b)).await;
    let r = Sftp(c.clone())
        .upload(&local.join("f0"), "/target", "e2e-refused")
        .await;
    assert!(r.is_err());
    assert_eq!(std::fs::read(root.join("target")).unwrap(), b"old");
    assert_eq!(std::fs::read_dir(&root).unwrap().count(), 1, "part left");
    disconnect(&c).await;
}

/// A local folder in the place of one remote file: that file is skipped, the rest arrives and no part is left.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_folder_download_skips_a_file_whose_place_is_a_folder() {
    let b = in_process(Opts::default()).await;
    let root = b.server.as_ref().unwrap().root.clone();
    std::fs::create_dir(root.join("tree")).unwrap();
    for name in ["a", "b", "c"] {
        std::fs::write(root.join("tree").join(name), name).unwrap();
    }
    let c = connect_ok(&req(&b)).await;
    let dl = local_temp().join("tree");
    std::fs::create_dir_all(dl.join("b/keep")).unwrap();
    let r = Sftp(c.clone())
        .download("/tree", &dl, "e2e-folder-in-place")
        .await;
    assert_eq!(skipped_count(&r), 1, "{r:?}");
    assert_eq!(
        local_tree(&dl),
        BTreeMap::from([
            ("a".to_string(), Some(b"a".to_vec())),
            ("b".to_string(), None),
            ("b/keep".to_string(), None),
            ("c".to_string(), Some(b"c".to_vec())),
        ])
    );
    disconnect(&c).await;
}

/// Every completed SFTP upload flushes (fsync@openssh.com) exactly once before its part replaces the target:
/// single/resumed files, folder small-file workers, remote copy and text saves. A failed fsync never replaces the
/// target or leaves a part/temp file behind.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_uploads_fsync_once_before_replacing() {
    let backend = in_process(server::Opts::default()).await;
    let root = backend.server.as_ref().unwrap().root.clone();
    let c = connect_ok(&req(&backend)).await;
    let s = Sftp(c.clone());
    let fsyncs = || server::FSYNCS.load(Ordering::SeqCst);

    // Single file (sequential upload_file): one fsync before replacing an existing target.
    std::fs::write(root.join("target.txt"), "old").unwrap();
    let single = local_temp().join("single.txt");
    std::fs::write(&single, "new").unwrap();
    let before = fsyncs();
    s.upload(&single, "/target.txt", "fsync-single")
        .await
        .unwrap();
    assert_eq!(fsyncs(), before + 1);
    assert_eq!(
        std::fs::read_to_string(root.join("target.txt")).unwrap(),
        "new"
    );
    assert!(no_temp_files(&s.names("/").await));

    // Folder of several small files (put_small_files): one fsync per file.
    let folder = local_temp().join("many");
    std::fs::create_dir_all(&folder).unwrap();
    for i in 0..4 {
        std::fs::write(folder.join(format!("f{i}.txt")), format!("file-{i}")).unwrap();
    }
    let before = fsyncs();
    s.upload(&folder, "/many", "fsync-folder").await.unwrap();
    assert_eq!(fsyncs(), before + 4);
    for i in 0..4 {
        assert_eq!(
            std::fs::read_to_string(root.join(format!("many/f{i}.txt"))).unwrap(),
            format!("file-{i}")
        );
    }
    assert!(no_temp_files(&s.names("/many").await));

    // Resumed upload over an existing target still fsyncs once before replacing it.
    let resume_src = local_temp().join("resume.bin");
    std::fs::write(&resume_src, pattern(256 * 1024, 3)).unwrap();
    std::fs::write(root.join("resume.bin"), pattern(128 * 1024, 9)).unwrap();
    let before = fsyncs();
    s.upload_opt(&resume_src, "/resume.bin", "fsync-resume", true)
        .await
        .unwrap();
    assert_eq!(fsyncs(), before + 1);
    assert_eq!(
        std::fs::read(root.join("resume.bin")).unwrap(),
        std::fs::read(&resume_src).unwrap()
    );

    // Remote copy: single file through upload_file, folder small files through put_small_files.
    let before = fsyncs();
    remote_copy(&c, "/target.txt", &c, "/copy.txt", "fsync-copy", false)
        .await
        .unwrap();
    assert_eq!(fsyncs(), before + 1);
    assert_eq!(
        std::fs::read_to_string(root.join("copy.txt")).unwrap(),
        "new"
    );
    let before = fsyncs();
    remote_copy(&c, "/many", &c, "/many-copy", "fsync-copy-folder", false)
        .await
        .unwrap();
    assert_eq!(fsyncs(), before + 4);
    assert_eq!(
        std::fs::read_to_string(root.join("many-copy/f3.txt")).unwrap(),
        "file-3"
    );

    // External editor/text save path (write_via_temp): once, with the temp file removed.
    let before = fsyncs();
    s.write("/target.txt", "saved text").await.unwrap();
    assert_eq!(fsyncs(), before + 1);
    assert_eq!(
        std::fs::read_to_string(root.join("target.txt")).unwrap(),
        "saved text"
    );
    assert!(no_temp_files(&s.names("/").await));

    // write_stream: an oversize save is refused before any fsync/replace; an exact save fsyncs once.
    let session = sftp::session(&app().state(), &app().state(), &c)
        .await
        .unwrap();
    let before = fsyncs();
    assert_eq!(
        sftp::write_stream(&session, "/target.txt", &mut &b"too long"[..], 3, None).await,
        Err("err.editor.tooBig".into())
    );
    assert_eq!(fsyncs(), before);
    assert_eq!(
        std::fs::read_to_string(root.join("target.txt")).unwrap(),
        "saved text"
    );
    sftp::write_stream(&session, "/target.txt", &mut &b"exact"[..], 5, None)
        .await
        .unwrap();
    assert_eq!(fsyncs(), before + 1);
    assert_eq!(
        std::fs::read_to_string(root.join("target.txt")).unwrap(),
        "exact"
    );
    disconnect(&c).await;

    // A failed fsync leaves the target alone and removes the staging file.
    let backend = in_process(server::Opts {
        reject_fsync: true,
        ..Default::default()
    })
    .await;
    let root = backend.server.as_ref().unwrap().root.clone();
    let c = connect_ok(&req(&backend)).await;
    let s = Sftp(c.clone());
    std::fs::write(root.join("keep.txt"), "old").unwrap();
    let src = local_temp().join("fail.txt");
    std::fs::write(&src, "new").unwrap();
    let before = fsyncs();
    assert!(s.upload(&src, "/keep.txt", "fsync-fail").await.is_err());
    assert!(fsyncs() > before);
    assert_eq!(
        std::fs::read_to_string(root.join("keep.txt")).unwrap(),
        "old"
    );
    assert!(no_temp_files(&s.names("/").await));

    let before = fsyncs();
    assert!(s.write("/keep.txt", "new").await.is_err());
    assert!(fsyncs() > before);
    assert_eq!(
        std::fs::read_to_string(root.join("keep.txt")).unwrap(),
        "old"
    );
    assert!(no_temp_files(&s.names("/").await));

    let before = fsyncs();
    assert!(
        remote_copy(&c, "/keep.txt", &c, "/copy.txt", "fsync-fail-copy", false)
            .await
            .is_err()
    );
    assert!(fsyncs() > before);
    assert_eq!(
        std::fs::read_to_string(root.join("keep.txt")).unwrap(),
        "old"
    );
    assert!(std::fs::symlink_metadata(root.join("copy.txt")).is_err());
    assert!(no_temp_files(&s.names("/").await));

    // Folder small files (put_small_files) also fail closed: existing targets stay, parts are removed.
    std::fs::create_dir_all(root.join("fail-folder")).unwrap();
    std::fs::write(root.join("fail-folder/old.txt"), "old").unwrap();
    let folder = local_temp().join("fail-many");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("old.txt"), "new").unwrap();
    std::fs::write(folder.join("new.txt"), "new").unwrap();
    let before = fsyncs();
    assert!(
        s.upload(&folder, "/fail-folder", "fsync-fail-folder")
            .await
            .is_err()
    );
    assert!(fsyncs() > before);
    assert_eq!(
        std::fs::read_to_string(root.join("fail-folder/old.txt")).unwrap(),
        "old"
    );
    assert!(std::fs::symlink_metadata(root.join("fail-folder/new.txt")).is_err());
    assert!(no_temp_files(&s.names("/fail-folder").await));
    disconnect(&c).await;
}

/// Closing the connection right after a cancel: the part is still deleted from the server.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_cancel_then_disconnect_leaves_no_part() {
    let gate = Gate::new(GateAt::Offset(1024 * 1024));
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let root = b.server.as_ref().unwrap().root.clone();
    let src = local_temp().join("source.bin");
    std::fs::write(&src, pattern(16 * 1024 * 1024, 4)).unwrap();
    let c = connect_ok(&req(&b)).await;
    let task = {
        let (s, src) = (Sftp(c.clone()), src.clone());
        tokio::spawn(async move { s.upload(&src, "/target.bin", "e2e-cancel-close").await })
    };
    stalled(&gate).await;
    cancel("e2e-cancel-close");
    gate.open.close();
    disconnect(&c).await;
    tokio::time::timeout(WAIT, task)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0, "part left");
}

/// Clears the speed limits when the test ends (panics included): the state is shared between tests.
struct Unlimited;
impl Drop for Unlimited {
    fn drop(&mut self) {
        sftp::transfer_set_limits(app().state(), 0, 0).unwrap();
    }
}

/// The error of one file ends a folder transfer while a small one is on its way: no part of that one is left behind,
/// neither on the server nor on this computer.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_a_failed_folder_leaves_no_part_of_its_other_small_files() {
    let _guard = Unlimited;
    let b = in_process(server::Opts {
        reject_fsync: true,
        ..Default::default()
    })
    .await;
    let root = b.server.as_ref().unwrap().root.clone();
    let c = connect_ok(&req(&b)).await;
    let s = Sftp(c.clone());
    // "slow" takes over 3 s, the failure of the other file far less.
    sftp::transfer_set_limits(app().state(), 256 * 1024, 256 * 1024).unwrap();
    let slow = pattern(1024 * 1024, 5);

    let up = local_temp();
    std::fs::write(up.join("slow"), &slow).unwrap();
    std::fs::write(up.join("tiny"), "x").unwrap();
    let e = s.upload(&up, "/up", "e2e-sibling-up").await.unwrap_err();
    assert!(e.starts_with("err.sftp.error|"), "{e}");
    let left_up = s.names("/up").await;

    let down = root.join("down");
    std::fs::create_dir(&down).unwrap();
    std::fs::write(down.join("slow"), &slow).unwrap();
    std::fs::write(down.join(BROKEN), "x").unwrap();
    let to = local_temp().join("down");
    let e = s
        .download("/down", &to, "e2e-sibling-down")
        .await
        .unwrap_err();
    assert!(e.starts_with("err.sftp.error|"), "{e}");
    let left_down = std::fs::read_dir(&to).unwrap().count();
    assert_eq!((left_up, left_down), (vec![], 0));
    disconnect(&c).await;
}

/// A speed limit slows the transfer; removing the limit applies to a running transfer immediately.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_transfer_speed_limit() {
    let _guard = Unlimited;
    let (progress_l, progress) = collect("transfer-progress").await;
    let b = in_process(server::Opts::default()).await;
    let root = b.server.as_ref().unwrap().root.clone();
    let data = pattern(1024 * 1024, 21);
    std::fs::write(root.join("one.bin"), &data).unwrap();
    let c = connect_ok(&req(&b)).await;
    let s = Sftp(c.clone());
    let dir = local_temp();

    // 1 MiB at 256 KiB/s: the first chunk does not wait, the rest takes ~3.9 s
    sftp::transfer_set_limits(app().state(), 256 * 1024, 0).unwrap();
    let t = Instant::now();
    s.download("/one.bin", &dir.join("one.bin"), "e2e-speed-down")
        .await
        .unwrap();
    let took = t.elapsed();
    assert!(
        took >= Duration::from_secs(3) && took < Duration::from_secs(60),
        "download {took:?}"
    );
    assert!(std::fs::read(dir.join("one.bin")).unwrap() == data);

    // The upload limit is separate: the download limit does not slow uploads, the upload limit does
    let src = dir.join("one.bin");
    sftp::transfer_set_limits(app().state(), 0, 256 * 1024).unwrap();
    let t = Instant::now();
    s.upload(&src, "/back.bin", "e2e-speed-up").await.unwrap();
    let took = t.elapsed();
    assert!(
        took >= Duration::from_secs(3) && took < Duration::from_secs(60),
        "upload {took:?}"
    );

    // A transfer started with a very low limit finishes right away once the limit is removed (instead of 64 s)
    sftp::transfer_set_limits(app().state(), 16 * 1024, 0).unwrap();
    let task = {
        let (s, dest) = (Sftp(c.clone()), dir.join("slow.bin"));
        tokio::spawn(async move { s.download("/one.bin", &dest, "e2e-speed-clear").await })
    };
    // The transfer must really have started under the low limit (first progress event instead of a fixed sleep)
    wait_until("first progress of the slow transfer", || {
        let _ = app().emit(FLUSH_EVENT, ());
        progress.lock().unwrap().iter().any(|e| {
            e["transferId"] == "e2e-speed-clear" && e["done"].as_u64().is_some_and(|d| d > 0)
        })
    })
    .await;
    sftp::transfer_set_limits(app().state(), 0, 0).unwrap();
    let r = tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("transfer did not speed up after the limit was removed")
        .unwrap();
    r.unwrap();
    assert!(std::fs::read(dir.join("slow.bin")).unwrap() == data);
    disconnect(&c).await;
    app().unlisten(progress_l);
}

/// A speed limit keeps the parallel small-file workers of folder transfers (they share the limiter): a non-binding
/// limit does not make a folder sequential on latency, and a binding limit still caps the whole folder.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_folder_speed_limit_keeps_parallel_workers() {
    let _guard = Unlimited;
    let b = in_process(server::Opts::default()).await;
    let server = b.server.as_ref().unwrap();
    let root = server.root.clone();
    std::fs::create_dir_all(root.join("many")).unwrap();
    for i in 0..24 {
        std::fs::write(root.join(format!("many/f{i:02}.bin")), pattern(1024, i)).unwrap();
    }
    std::fs::create_dir_all(root.join("big")).unwrap();
    for i in 0..8 {
        std::fs::write(root.join(format!("big/f{i}.bin")), pattern(128 * 1024, i)).unwrap();
    }
    let dir = local_temp();

    // 100 ms RTT keeps every file open long enough to overlap with others. Counted on the server instead of timed:
    // a slow CI runner breaks any time limit.
    sftp::transfer_set_limits(app().state(), 1024 * 1024, 1024 * 1024).unwrap();
    let (port, _proxy) = bench::delay_proxy(server.addr, Duration::from_millis(50)).await;
    forget_port(port);
    let mut r = req(&b);
    r["port"] = port.into();
    let c = connect_ok(&r).await;
    let s = Sftp(c.clone());
    s.home().await;
    server::OPEN_PEAK.store(0, Ordering::SeqCst);
    s.download("/many", &dir.join("many"), "e2e-limit-folder-down")
        .await
        .unwrap();
    let down = server::OPEN_PEAK.swap(0, Ordering::SeqCst);
    s.upload(&dir.join("many"), "/many-up", "e2e-limit-folder-up")
        .await
        .unwrap();
    let up = server::OPEN_PEAK.load(Ordering::SeqCst);
    assert!(
        down >= 4 && up >= 4,
        "files open at once: {down} down, {up} up"
    );
    assert_eq!(
        local_tree(&dir.join("many")),
        local_tree(&root.join("many"))
    );
    assert_eq!(
        local_tree(&root.join("many-up")),
        local_tree(&root.join("many"))
    );
    disconnect(&c).await;

    // Compatibility mode: one file at a time.
    r["conservativeSftp"] = true.into();
    let c = connect_ok(&r).await;
    let s = Sftp(c.clone());
    server::OPEN_PEAK.store(0, Ordering::SeqCst);
    s.download("/many", &dir.join("one"), "e2e-one-down")
        .await
        .unwrap();
    s.upload(&dir.join("one"), "/one-up", "e2e-one-up")
        .await
        .unwrap();
    assert_eq!(server::OPEN_PEAK.load(Ordering::SeqCst), 1);
    assert_eq!(
        local_tree(&root.join("one-up")),
        local_tree(&root.join("many"))
    );
    disconnect(&c).await;

    // 1 MiB in 8 small files at 256 KiB/s takes ~4 s in each direction, also on parallel workers.
    let c = connect_ok(&req(&b)).await;
    let s = Sftp(c.clone());
    sftp::transfer_set_limits(app().state(), 256 * 1024, 256 * 1024).unwrap();
    let t = Instant::now();
    s.download("/big", &dir.join("big"), "e2e-limit-big-down")
        .await
        .unwrap();
    let down = t.elapsed();
    s.upload(&dir.join("big"), "/big-up", "e2e-limit-big-up")
        .await
        .unwrap();
    let up = t.elapsed() - down;
    for took in [down, up] {
        assert!(
            took >= Duration::from_secs(3) && took < Duration::from_secs(30),
            "{down:?} / {up:?}"
        );
    }
    assert_eq!(local_tree(&dir.join("big")), local_tree(&root.join("big")));
    assert_eq!(
        local_tree(&root.join("big-up")),
        local_tree(&root.join("big"))
    );
    disconnect(&c).await;
}

/// Starts an upload to the gated server, pauses it midway and checks the saved partial file.
async fn paused_upload(
    c: &str,
    gate: &Gate,
    root: &Path,
    src: &Path,
    data: &[u8],
    id: &str,
) -> PathBuf {
    let task = {
        let (s, src, id) = (Sftp(c.into()), src.to_path_buf(), id.to_string());
        tokio::spawn(async move { s.upload(&src, "/target.bin", &id).await })
    };
    stalled(gate).await;
    pause(id);
    gate.open.close();
    let r = tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
    assert_eq!(r, Err("err.transfer.paused".into()));
    let part = partial_file(root);
    assert_valid_part(&part, data, "upload");
    part
}

/// On reconnect a paused upload's remote partial moves to the new connection and resumes;
/// `transfer_discard` deletes the kept remote partial.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn transfer_rebind_and_discard() {
    let data = pattern(4 * 1024 * 1024, 31);
    let dir = local_temp();
    let src = dir.join("source.bin");
    std::fs::write(&src, &data).unwrap();

    // Reconnect: the partial moves from the old connection to the new one
    let gate = Gate::new(GateAt::Offset(1024 * 1024));
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let root = b.server.as_ref().unwrap().root.clone();
    let old = connect_ok(&req(&b)).await;
    let part = paused_upload(&old, &gate, &root, &src, &data, "e2e-rebind").await;
    let offset = std::fs::metadata(part).unwrap().len();
    let new = connect_ok(&req(&b)).await;
    sftp::transfer_rebind_conn(
        app().clone(),
        app().state(),
        app().state(),
        old.clone(),
        new.clone(),
    )
    .unwrap();
    disconnect(&old).await;
    let s = Sftp(new.clone());
    use std::sync::atomic::Ordering::Relaxed;
    gate.first_write_offset.store(u64::MAX, Relaxed);
    s.upload_opt(&src, "/target.bin", "e2e-rebind", true)
        .await
        .unwrap();
    assert_eq!(gate.first_write_offset.load(Relaxed), offset);
    assert_same_content(
        &std::fs::read(root.join("target.bin")).unwrap(),
        &data,
        "upload",
    );
    assert_eq!(
        s.names("/").await,
        ["target.bin"],
        "partial file left behind"
    );
    disconnect(&new).await;

    // Discard: the kept remote partial is deleted; an unknown id is not an error
    let gate = Gate::new(GateAt::Offset(1024 * 1024));
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let root = b.server.as_ref().unwrap().root.clone();
    let c = connect_ok(&req(&b)).await;
    let part = paused_upload(&c, &gate, &root, &src, &data, "e2e-discard").await;
    sftp::transfer_discard(
        app().state(),
        app().state(),
        app().state(),
        "e2e-discard".into(),
        None,
    )
    .await
    .unwrap();
    assert!(!part.exists(), "partial file was not deleted");
    assert!(Sftp(c.clone()).names("/").await.is_empty());
    sftp::transfer_discard(
        app().state(),
        app().state(),
        app().state(),
        "missing".into(),
        None,
    )
    .await
    .unwrap();
    disconnect(&c).await;
}

async fn remote_copy(
    src_conn: &str,
    src: &str,
    dst_conn: &str,
    dst: &str,
    id: &str,
    resume: bool,
) -> CmdResult<()> {
    sftp::sftp_remote_copy(
        app().clone(),
        app().state(),
        app().state(),
        src_conn.into(),
        src.into(),
        dst_conn.into(),
        dst.into(),
        id.into(),
        resume,
        None,
    )
    .await
}

/// A late answer to the SFTP request is waited for longer than a connection, but not forever; a close ends the wait.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_waits_for_a_server_that_answers_late() {
    let connect_to = async |sftp_delay: Duration| {
        let backend = in_process(Opts {
            sftp_delay,
            ..Opts::default()
        })
        .await;
        let mut request = req(&backend);
        // Without the test's 1 s keepalive, which would find the busy server dead first
        request["keepaliveSecs"] = 0.into();
        (connect_ok(&request).await, backend)
    };
    let home = async |conn: &str| sftp::sftp_home(app().state(), app().state(), conn.into()).await;

    let (conn, _backend) = connect_to(CONNECT_TIMEOUT + Duration::from_secs(1)).await;
    assert_eq!(home(&conn).await.unwrap(), "/");
    disconnect(&conn).await;

    let never = Duration::from_secs(3600);
    let (conn, _backend) = connect_to(never).await;
    assert_eq!(home(&conn).await.unwrap_err(), "err.ssh.timeout");
    disconnect(&conn).await;

    let (conn, _backend) = connect_to(never).await;
    let started = std::time::Instant::now();
    let (waited, ()) = tokio::join!(home(&conn), async {
        tokio::time::sleep(Duration::from_millis(500)).await;
        disconnect(&conn).await;
    });
    assert!(waited.is_err());
    assert!(started.elapsed() < Duration::from_secs(2), "{waited:?}");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_retries_share_session_slot_after_subsystem_rejection() {
    let backend = in_process(Opts {
        reject_first_sftp_request: true,
        ..Opts::default()
    })
    .await;
    let conn = connect_ok(&req(&backend)).await;
    let ssh = app().state();
    let state = app().state();
    let rejected = sftp::session(&ssh, &state, &conn).await;
    assert!(rejected.is_err_and(|e| e.starts_with("err.sftp.subsystem|")));
    assert!(sftp::has_session_slot(&state, &conn));
    let (a, b) = tokio::join!(
        sftp::session(&ssh, &state, &conn),
        sftp::session(&ssh, &state, &conn),
    );
    assert!(Arc::ptr_eq(&a.unwrap(), &b.unwrap()));
    disconnect(&conn).await;
    assert!(!sftp::has_session_slot(&state, &conn));
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_resume_checks_existing_targets_with_equal_metadata() {
    let backend = in_process(server::Opts::default()).await;
    let remote = &backend.server.as_ref().unwrap().root;
    let local = local_temp();
    let c = connect_ok(&req(&backend)).await;
    let s = Sftp(c.clone());
    let mtime = std::time::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
    let write = |path: &Path, bytes: &[u8]| {
        std::fs::write(path, bytes).unwrap();
        std::fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(mtime)
            .unwrap();
    };
    let cases = [
        ("small", vec![17; 64], vec![33; 64]),
        (
            "large",
            vec![17; 1024 * 1024 + 1],
            vec![33; 1024 * 1024 + 1],
        ),
    ];
    for (src, dst, direction) in [
        (remote.join("down"), local.join("down"), "download"),
        (local.join("up"), remote.join("up"), "upload"),
        (remote.join("copy"), remote.join("target"), "remote copy"),
    ] {
        std::fs::create_dir_all(&src).unwrap();
        std::fs::create_dir_all(&dst).unwrap();
        for (name, source, old) in &cases {
            write(&src.join(name), source);
            write(&dst.join(name), old);
        }
        match direction {
            "download" => s.download_opt("/down", &dst, "same-meta-down", true).await,
            "upload" => s.upload_opt(&src, "/up", "same-meta-up", true).await,
            _ => remote_copy(&c, "/copy", &c, "/target", "same-meta-copy", true).await,
        }
        .unwrap();
        for (name, source, _) in &cases {
            assert_same_content(&std::fs::read(dst.join(name)).unwrap(), source, direction);
        }
    }
    disconnect(&c).await;
}

/// Upload keeps permissions and mtime; if the server rejects a combined SETSTAT, separate requests still keep them.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_upload_sets_attrs_even_when_combined_setstat_is_rejected() {
    use std::os::unix::fs::PermissionsExt;
    let mtime = std::time::UNIX_EPOCH + Duration::from_secs(1_600_000_000);
    let local = local_temp().join("mtime.txt");
    std::fs::write(&local, "content").unwrap();
    std::fs::File::options()
        .write(true)
        .open(&local)
        .unwrap()
        .set_modified(mtime)
        .unwrap();
    for reject in [false, true] {
        let backend = in_process(server::Opts {
            reject_combined_setstat: reject,
            ..Default::default()
        })
        .await;
        let root = backend.server.as_ref().unwrap().root.clone();
        std::fs::write(root.join("target.txt"), "old").unwrap();
        std::fs::set_permissions(
            root.join("target.txt"),
            std::fs::Permissions::from_mode(0o640),
        )
        .unwrap();
        let c = connect_ok(&req(&backend)).await;
        let fsyncs = server::FSYNCS.load(std::sync::atomic::Ordering::SeqCst);
        Sftp(c.clone())
            .upload(&local, "/target.txt", &format!("e2e-setstat-{reject}"))
            .await
            .unwrap();
        // The uploaded part is fsynced before it replaces the target.
        assert_eq!(
            server::FSYNCS.load(std::sync::atomic::Ordering::SeqCst),
            fsyncs + 1
        );
        let meta = std::fs::metadata(root.join("target.txt")).unwrap();
        assert_eq!(
            std::fs::read_to_string(root.join("target.txt")).unwrap(),
            "content"
        );
        assert_eq!(meta.permissions().mode() & 0o777, 0o640, "reject={reject}");
        assert_eq!(meta.modified().unwrap(), mtime, "reject={reject}");
        disconnect(&c).await;
    }
}

/// Server-to-server copy: the folder tree is copied as is; a paused copy resumes where it stopped;
/// invalid paths and copying into itself are rejected.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_remote_copy_between_servers() {
    let data = pattern(4 * 1024 * 1024, 41);
    let a = in_process(server::Opts::default()).await;
    let a_root = a.server.as_ref().unwrap().root.clone();
    std::fs::create_dir_all(a_root.join("dir/sub")).unwrap();
    std::fs::write(a_root.join("dir/large.bin"), &data).unwrap();
    std::fs::write(a_root.join("dir/sub/small.txt"), "hello").unwrap();
    let gate = Gate::new(GateAt::Offset(1024 * 1024));
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let b_root = b.server.as_ref().unwrap().root.clone();
    let ca = connect_ok(&req(&a)).await;
    let cb = connect_ok(&req(&b)).await;

    // Invalid paths and copying into itself on the same server
    for (sc, sp, dc, dp) in [
        (&ca, "dir", &cb, "/copy"),
        (&ca, "/dir", &cb, "copy"),
        (&ca, "/dir", &ca, "/dir/sub/copy"),
        (&ca, "/dir", &ca, "/dir"),
    ] {
        assert_eq!(
            remote_copy(sc, sp, dc, dp, "e2e-rc-invalid", false).await,
            Err("err.fs.invalidPath".into()),
            "{sp} -> {dp}"
        );
    }

    let task = {
        let (ca, cb) = (ca.clone(), cb.clone());
        tokio::spawn(async move { remote_copy(&ca, "/dir", &cb, "/copy", "e2e-rc", false).await })
    };
    stalled(&gate).await;
    pause("e2e-rc");
    gate.open.close();
    let r = tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
    assert_eq!(r, Err("err.transfer.paused".into()));
    let part = partial_file(&b_root.join("copy"));
    change_part(&part, &data, "server to server");

    remote_copy(&ca, "/dir", &cb, "/copy", "e2e-rc", true)
        .await
        .unwrap();
    assert_same_content(
        &std::fs::read(b_root.join("copy/large.bin")).unwrap(),
        &data,
        "server to server",
    );
    assert_eq!(
        std::fs::read_to_string(b_root.join("copy/sub/small.txt")).unwrap(),
        "hello"
    );
    assert!(!part.exists(), "partial file left behind");
    // The source is unchanged
    assert!(std::fs::read(a_root.join("dir/large.bin")).unwrap() == data);
    assert_eq!(sftp::active_transfers(&app().state()), 0);
    disconnect(&ca).await;
    disconnect(&cb).await;
}

/// The path the remote shell sees: on the in-process server the SFTP root is the real dir `<root>`; on the external server it is the same path.
fn exec_path(b: &Backend, p: &str) -> String {
    match &b.server {
        Some(srv) => format!("{}{p}", shell_root(&srv.root.to_string_lossy())),
        None => p.into(),
    }
}

// Git Bash shows Windows drives as directories such as /c and /d.
fn shell_root(root: &str) -> String {
    let path = root.strip_prefix(r"\\?\").unwrap_or(root);
    if let [drive, b':', b'\\' | b'/', ..] = path.as_bytes()
        && drive.is_ascii_alphabetic()
    {
        return format!(
            "/{}/{}",
            char::from(drive.to_ascii_lowercase()),
            path[3..].replace('\\', "/")
        )
        .trim_end_matches('/')
        .to_owned();
    }
    root.trim_end_matches('/').into()
}

#[test]
fn shell_root_maps_windows_temp_paths() {
    assert_eq!(shell_root(r"D:\a\temp dir"), "/d/a/temp dir");
    assert_eq!(shell_root(r"\\?\C:\Temp"), "/c/Temp");
    assert_eq!(shell_root("/tmp/a/"), "/tmp/a");
}

#[cfg(unix)]
async fn remote_find(c: &str, dir: &str, query: &str) -> CmdResult<Vec<String>> {
    sftp::ssh_remote_find(app().state(), c.into(), dir.into(), query.into())
        .await
        .map(|r| r.paths)
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_available_excludes_reserved_blocks() {
    let b = in_process(Opts::default()).await;
    let c = connect_ok(&req(&b)).await;
    assert_eq!(
        sftp::sftp_available(app().state(), app().state(), c.clone(), "/".into())
            .await
            .unwrap(),
        Some(80 * 1024)
    );
    disconnect(&c).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: DISPLAY"]
async fn checksum_matches_a_copy_and_catches_a_changed_byte() {
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        let base = s.temp_dir().await;
        let body = "x".repeat(300_000);
        s.write(&format!("{base}/a b.bin"), &body).await.unwrap();
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("a b.bin");
        std::fs::write(&local, &body).unwrap();
        let sum = |remote: String| {
            sftp::ssh_checksum(
                app().state(),
                c.clone(),
                remote,
                local.to_string_lossy().into_owned(),
            )
        };
        let r = sum(exec_path(&b, &format!("{base}/a b.bin")))
            .await
            .unwrap();
        assert_eq!(r.remote, r.local, "{}", b.name);
        assert_eq!(r.local.len(), 64);
        // One changed byte on the local copy
        let mut changed = body.clone().into_bytes();
        changed[150_000] = b'y';
        std::fs::write(&local, &changed).unwrap();
        let r = sum(exec_path(&b, &format!("{base}/a b.bin")))
            .await
            .unwrap();
        assert_ne!(r.remote, r.local, "{}", b.name);
        // The path is quoted, never run by the shell
        assert!(
            sum(exec_path(&b, &format!("{base}/$(touch pwned)")))
                .await
                .is_err()
        );
        assert!(!s.names(&base).await.contains(&"pwned".into()));
        assert_eq!(
            sum("relative".into()).await,
            Err("err.fs.invalidPath".into())
        );
        disconnect(&c).await;
    }
}

#[cfg(unix)]
async fn remote_archive(c: &str, dir: &str, names: &[&str], archive: &str) -> CmdResult<()> {
    let names = names.iter().map(|n| n.to_string()).collect();
    sftp::ssh_remote_archive(app().state(), c.into(), dir.into(), names, archive.into()).await
}

#[cfg(unix)]
async fn remote_extract(c: &str, archive: &str, dest: &str) -> CmdResult<()> {
    sftp::ssh_remote_extract(app().state(), c.into(), archive.into(), dest.into()).await
}

/// Remote find (case-insensitive, subfolders, no shell injection), tar archive and extract;
/// invalid inputs are rejected without running a command, a failing command returns an error.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn remote_find_archive_extract() {
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        let home = s.home().await;
        let base = s.temp_dir().await;
        let x = |p: &str| exec_path(&b, p);
        s.mkdir(&format!("{base}/source")).await.unwrap();
        s.mkdir(&format!("{base}/source/sub")).await.unwrap();
        s.write(&format!("{base}/source/Report Final.TXT"), "one")
            .await
            .unwrap();
        s.write(&format!("{base}/source/sub/report-2.log"), "two")
            .await
            .unwrap();
        s.write(&format!("{base}/source/other.txt"), "three")
            .await
            .unwrap();

        let mut found = remote_find(&c, &x(&base), " report ").await.unwrap();
        found.sort();
        assert_eq!(
            found,
            [
                x(&format!("{base}/source/Report Final.TXT")),
                x(&format!("{base}/source/sub/report-2.log")),
            ],
            "{}",
            b.name
        );
        // The query is never run by the shell
        assert_eq!(
            remote_find(&c, &x(&base), "$(touch xaxa-pwned)").await,
            Ok(vec![])
        );
        assert!(
            !s.names(&home).await.contains(&"xaxa-pwned".into()),
            "{}",
            b.name
        );
        for (dir, q) in [
            ("relative", "a"),
            ("/", ""),
            ("/", "a\nb"),
            ("-delete", "a"),
        ] {
            assert_eq!(
                remote_find(&c, dir, q).await,
                Err("err.fs.invalidPath".into()),
                "{dir:?} {q:?}"
            );
        }

        remote_archive(&c, &x(&base), &["source"], "archive.tar.gz")
            .await
            .unwrap();
        s.mkdir(&format!("{base}/out")).await.unwrap();
        remote_extract(
            &c,
            &x(&format!("{base}/archive.tar.gz")),
            &x(&format!("{base}/out")),
        )
        .await
        .unwrap();
        assert_eq!(
            s.read(&format!("{base}/out/source/sub/report-2.log"))
                .await
                .unwrap(),
            "two"
        );
        assert_eq!(
            s.read(&format!("{base}/out/source/other.txt"))
                .await
                .unwrap(),
            "three"
        );

        // The in-process server's file system is local (see exec_path) and it has no SFTP symlink; OpenSSH does.
        let symlink = async |target: &str, link: String| {
            if b.server.is_some() {
                std::os::unix::fs::symlink(target, x(&link)).unwrap();
            } else {
                sftp::session(&app().state(), &app().state(), &c)
                    .await
                    .unwrap()
                    .symlink(target, link)
                    .await
                    .unwrap();
            }
        };
        // A link that stays inside the extracted folder is fine
        symlink("../other.txt", format!("{base}/source/sub/link")).await;
        remote_archive(&c, &x(&base), &["source"], "inside.tar")
            .await
            .unwrap();
        s.mkdir(&format!("{base}/inside")).await.unwrap();
        remote_extract(
            &c,
            &x(&format!("{base}/inside.tar")),
            &x(&format!("{base}/inside")),
        )
        .await
        .unwrap();
        assert_eq!(
            s.read(&format!("{base}/inside/source/sub/link"))
                .await
                .unwrap(),
            "three"
        );
        // One that leads out is not extracted.
        symlink("../..", format!("{base}/source/escape")).await;
        remote_archive(&c, &x(&base), &["source"], "linked.tar")
            .await
            .unwrap();
        s.mkdir(&format!("{base}/linked")).await.unwrap();
        assert_eq!(
            remote_extract(
                &c,
                &x(&format!("{base}/linked.tar")),
                &x(&format!("{base}/linked"))
            )
            .await,
            Err(crate::err!(
                "err.sftp.archiveUnsafe",
                entry = "source/escape"
            ))
        );
        assert!(s.names(&format!("{base}/linked")).await.is_empty());

        // Missing item: tar's exit code and stderr are passed on
        let res = remote_archive(&c, &x(&base), &["missing"], "empty.tar").await;
        assert!(
            res.as_ref()
                .is_err_and(|e| e.starts_with("err.sftp.error|")),
            "{}: {res:?}",
            b.name
        );
        if b.server.is_some() {
            let names = s.names(&base).await;
            assert!(
                !names.contains(&"empty.tar".into()) && !names.iter().any(|n| n.ends_with(".part")),
                "{names:?}"
            );
        }
        for (names, archive) in [
            (&["../source"][..], "a.tar"),
            (&[][..], "a.tar"),
            (&["source"][..], "../a.tar"),
        ] {
            assert_eq!(
                remote_archive(&c, &x(&base), names, archive).await,
                Err("err.fs.invalidPath".into()),
                "{names:?} {archive}"
            );
        }
        assert_eq!(
            remote_extract(&c, &x(&format!("{base}/a.rar")), &x(&base)).await,
            Err("err.sftp.unsupportedArchive".into())
        );
        assert_eq!(
            remote_extract(&c, "a.tar", &x(&base)).await,
            Err("err.fs.invalidPath".into())
        );

        s.remove(&base, true).await.unwrap();
        disconnect(&c).await;
    }
}

/// The SFTP channel ended while the connection lives (a server may end an idle one): the save that finds out fails and
/// leaves the file as it was, the next one works.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_editor_save_recovers_from_a_closed_channel() {
    let b = in_process(Opts::default()).await;
    let root = b.server.as_ref().unwrap().root.clone();
    let c = connect_ok(&req(&b)).await;
    let s = Sftp(c.clone());
    s.write("/a.txt", "one").await.unwrap();
    let save = async || {
        let baseline = Some("one".to_string());
        let (conn, path, text) = (c.clone(), "/a.txt".into(), "two".into());
        sftp::sftp_write_text(app().state(), app().state(), conn, path, text, baseline).await
    };
    let session = sftp::session(&app().state(), &app().state(), &c)
        .await
        .unwrap();
    session.close().await.unwrap();
    save().await.unwrap_err();
    assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), "one");
    save().await.unwrap();
    assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), "two");
    assert_eq!(s.names("/").await, ["a.txt"]);
    disconnect(&c).await;
}

/// A paused upload cancelled while its connection is down: the part is deleted once the connection is back, and only
/// the part, not a file the user has there.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_part_discarded_while_disconnected_is_deleted_after_the_reconnect() {
    let data = pattern(4 * 1024 * 1024, 31);
    let src = local_temp().join("source.bin");
    std::fs::write(&src, &data).unwrap();
    let gate = Gate::new(GateAt::Offset(1024 * 1024));
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let root = b.server.as_ref().unwrap().root.clone();
    let old = connect_ok(&req(&b)).await;
    let part = paused_upload(&old, &gate, &root, &src, &data, "e2e-offline").await;
    std::fs::write(root.join("target.bin"), "someone else's").unwrap();
    std::fs::write(root.join(".xaxa-other.part"), "not ours").unwrap();
    disconnect(&old).await;
    let discard = async || {
        let id = "e2e-offline".to_string();
        sftp::transfer_discard(app().state(), app().state(), app().state(), id, None)
            .await
            .unwrap()
    };
    discard().await;
    assert!(part.exists());
    let new = connect_ok(&req(&b)).await;
    sftp::transfer_rebind_conn(
        app().clone(),
        app().state(),
        app().state(),
        old,
        new.clone(),
    )
    .unwrap();
    wait_until("the part is deleted", || !part.exists()).await;
    let mut left = Sftp(new.clone()).names("/").await;
    left.sort();
    assert_eq!(left, [".xaxa-other.part", "target.bin"]);
    disconnect(&new).await;
}

/// Opening a FIFO blocks the server's SFTP process, and with it every other file action: it is refused instead.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_reading_a_fifo_is_refused_without_opening_it() {
    let b = in_process(Opts::default()).await;
    let root = b.server.as_ref().unwrap().root.clone();
    let made = std::process::Command::new("mkfifo")
        .arg(root.join("pipe"))
        .status()
        .unwrap();
    assert!(made.success());
    std::os::unix::fs::symlink("pipe", root.join("link")).unwrap();
    let c = connect_ok(&req(&b)).await;
    let s = Sftp(c.clone());
    for path in ["/pipe", "/link"] {
        let text = tokio::time::timeout(Duration::from_secs(3), s.read(path)).await;
        let bytes = tokio::time::timeout(
            Duration::from_secs(3),
            sftp::sftp_read_bytes(app().state(), app().state(), c.clone(), path.into()),
        )
        .await;
        // Lets a server that did open it go on, so a failing test ends
        let _ = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(root.join("pipe"));
        assert_eq!(text, Ok(Err("err.fs.invalidPath".into())), "{path}");
        assert_eq!(bytes, Ok(Err("err.fs.invalidPath".into())), "{path}");
    }
    assert_eq!(s.list("/").await.unwrap().len(), 2);
    disconnect(&c).await;
}

/// More names than fit into one command go to the input of tar (GNU here, BusyBox in the lab) and zip; no command,
/// however long, ends the connection.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn remote_archive_of_more_names_than_a_command_holds() {
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        let base = s.temp_dir().await;
        let dir = exec_path(&b, &base);
        let long = "n".repeat(200);
        let mut names: Vec<String> = ["-rf", "--checkpoint=1", " lead", "trail ", "*", "it's"]
            .map(String::from)
            .into();
        names.extend((0..1400).map(|i| format!("{long}{i}")));
        for name in &names {
            s.write(&format!("{base}/{name}"), "x").await.unwrap();
        }
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        let packed = remote_archive(&c, &dir, &refs, "all.tar.gz").await;
        assert_eq!(packed, Ok(()), "{}", b.name);
        s.mkdir(&format!("{base}/out")).await.unwrap();
        let (archive, out) = (format!("{dir}/all.tar.gz"), format!("{dir}/out"));
        remote_extract(&c, &archive, &out).await.unwrap();
        let mut unpacked = s.names(&format!("{base}/out")).await;
        unpacked.sort();
        let mut packed = names.clone();
        packed.sort();
        assert!(unpacked == packed, "{}: {}", b.name, unpacked.len());

        // zip, and a tar without --null, read one name per line
        let mut refs = refs;
        refs.push("a\nb");
        let refused = Err(crate::err!("err.sftp.archiveLineBreak", name = "a b"));
        assert_eq!(remote_archive(&c, &dir, &refs, "b.zip").await, refused);
        if b.server.is_none() {
            assert_eq!(remote_archive(&c, &dir, &refs, "b.tar").await, refused);
        }
        assert_eq!(
            remote_find(&c, &format!("/{}", "d".repeat(300_000)), "x").await,
            Err("err.sftp.commandTooLong".into())
        );
        assert_eq!(remote_find(&c, &dir, "no such name").await, Ok(vec![]));
        let left = s.names(&base).await;
        assert!(
            !left
                .iter()
                .any(|n| n.contains(".part") || n.starts_with("b."))
        );
        s.remove(&base, true).await.unwrap();
        disconnect(&c).await;
    }
}

/// Open file descriptors of this process (Linux only; elsewhere 0, so the check is a no-op).
fn open_fds() -> usize {
    std::fs::read_dir("/proc/self/fd").map_or(0, |d| d.count())
}

/// Opening and closing many SSH shells, SFTP sessions, forwards and FTP sessions leaves no file descriptors,
/// tokio tasks or state map entries behind.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn open_close_cycles_leak_nothing() {
    const ROUNDS: usize = 50;
    let b = in_process(Opts::default()).await;
    let ftp_server = mem_ftp_server(mem_tree(&[("/a.txt", Some(b"a"))]), true).await;
    let echo = echo_server().await;
    let terms = app().state::<term::Terminals>();
    let round = async || {
        let c = connect_ok(&req(&b)).await;
        let shell = Shell::open(&c, 80, 24).await;
        shell.write("echo leak-check\n");
        shell.wait_for(b"leak-check").await;
        sftp::sftp_home(app().state(), app().state(), c.clone())
            .await
            .unwrap();
        let port = free_port();
        let fwd = start_forward(
            &c,
            json!({"kind": "local", "bindHost": "127.0.0.1", "bindPort": port,
                   "destHost": "127.0.0.1", "destPort": echo.port()}),
        )
        .await;
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        echo_round_trip(&mut s, b"ping").await;
        drop(s);
        forward::forward_stop(app().state(), fwd.clone())
            .await
            .unwrap();
        term::term_close(app().state(), shell.id.clone()).unwrap();
        disconnect(&c).await;
        let f = mem_connect(&ftp_server).await;
        assert_eq!(ftp_names(&f, "/").await, ["a.txt"]);
        ftp::ftp_disconnect(app().state(), f.clone()).await.unwrap();

        // Closing removes the session from every state map.
        assert!(app().state::<SshState>().handle(&c).is_err());
        assert!(!sftp::has_session_slot(&app().state(), &c));
        assert!(!app().state::<term::Terminals>().contains(&shell.id));
        let forwards = serde_json::to_value(forward::forward_list(app().state()).unwrap()).unwrap();
        assert!(
            forwards
                .as_array()
                .unwrap()
                .iter()
                .all(|f| f["id"] != fwd.as_str())
        );
        assert!(ftp::ftp_home(app().state(), f).await.is_err());
    };
    // Warm-up: lazily created resources (vault, runtime workers, caches) are not leaks.
    for _ in 0..3 {
        round().await;
    }
    let metrics = tokio::runtime::Handle::current().metrics();
    // Small tolerance: idle runtime and server bookkeeping may hold a few at any moment.
    async fn settle(what: &str, base: usize, now: impl Fn() -> usize) {
        let start = std::time::Instant::now();
        while now() > base + 5 {
            assert!(
                start.elapsed() < WAIT,
                "{what}: baseline {base}, now {}",
                now()
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    let (fds, tasks, term_count) = (open_fds(), metrics.num_alive_tasks(), terms.count());
    for _ in 0..ROUNDS {
        round().await;
    }
    settle("open fds", fds, open_fds).await;
    settle("tokio tasks", tasks, || metrics.num_alive_tasks()).await;
    assert_eq!(terms.count(), term_count);
}
