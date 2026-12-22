//! Transfer benchmark for FTP, FTPES and implicit FTPS: the real `ftp_upload` / `ftp_download` commands against an
//! in-process mock server, optionally behind a delay proxy that adds latency to the control and every passive data
//! connection. Ignored by default; the commands take `AppHandle<Wry>`, so a windowless Tauri app is built (needs a
//! display). Results: benchmarks/findings/14-transfer-tuning-ftp.md.
//!
//! ```sh
//! FTP_BENCH_OUT=/tmp/ftp.jsonl FTP_BENCH_LABEL=before \
//!   cargo test --release --lib ftp::bench -- --ignored --nocapture
//! ```
//! Optional: FTP_BENCH_REPS (5), FTP_BENCH_RTTS ("0,20" ms), FTP_BENCH_PROTOS ("ftp,ftpes,ftps"),
//! FTP_BENCH_CASES ("1M,10M,100M,small1000"), FTP_BENCH_DIRS ("up,down"), FTP_BENCH_TMP (/dev/shm if present),
//! FTP_BENCH_PARALLEL (1: transfer sessions a folder download may use).
//! TLS cases need the `openssl` CLI for a throwaway self-signed certificate.
use std::io::{Read, Seek, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};
use suppaftp::tokio_rustls::TlsAcceptor;
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};
use tokio::net::{TcpListener, TcpStream};

use super::{
    FolderPolicy, FtpConnectRequest, FtpState, ftp_connect, ftp_disconnect, ftp_download,
    ftp_upload,
};
use crate::profiles::Protocol;
use crate::sftp::SftpState;

trait Io: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}

/// Mock server: paths are taken relative to `root`; one-way `delay` on every connection when non-zero.
struct Mock {
    root: PathBuf,
    tls: Option<TlsAcceptor>,
    implicit: bool,
    delay: Duration,
}

async fn reply(ctl: &mut BufReader<Box<dyn Io>>, text: &str) -> std::io::Result<()> {
    let w = ctl.get_mut();
    w.write_all(format!("{text}\r\n").as_bytes()).await?;
    w.flush().await
}

async fn session(socket: TcpStream, mock: Arc<Mock>) -> std::io::Result<()> {
    socket.set_nodelay(true)?;
    let stream: Box<dyn Io> = match &mock.tls {
        Some(tls) if mock.implicit => Box::new(tls.accept(socket).await?),
        _ => Box::new(socket),
    };
    let mut ctl = BufReader::new(stream);
    let (mut pasv, mut protected, mut rest) = (None::<TcpListener>, mock.implicit, 0u64);
    reply(&mut ctl, "220 mock ready").await?;
    let mut line = String::new();
    loop {
        line.clear();
        if ctl.read_line(&mut line).await? == 0 {
            return Ok(());
        }
        let trimmed = line.trim_end();
        let (cmd, arg) = trimmed.split_once(' ').unwrap_or((trimmed, ""));
        let cmd = cmd.to_ascii_uppercase();
        let path = mock.root.join(arg.trim_start_matches('/'));
        let answer = match cmd.as_str() {
            "USER" => "331 password please".to_string(),
            "PASS" => "230 logged in".into(),
            "TYPE" | "OPTS" | "NOOP" | "PBSZ" => "200 ok".into(),
            "PROT" => {
                protected = arg == "P";
                "200 ok".into()
            }
            "FEAT" => "211-Features:\r\n MLST type*;size*;modify*;\r\n UTF8\r\n211 End".into(),
            "AUTH" if mock.tls.is_some() => {
                reply(&mut ctl, "234 go ahead").await?;
                let tls = mock.tls.as_ref().unwrap().accept(ctl.into_inner()).await?;
                ctl = BufReader::new(Box::new(tls));
                continue;
            }
            "PWD" => "257 \"/\" is the current directory".into(),
            "CWD" if path.is_dir() => "250 ok".into(),
            "SIZE" => match std::fs::metadata(&path) {
                Ok(m) if m.is_file() => format!("213 {}", m.len()),
                _ => "550 no such file".into(),
            },
            "MDTM" if path.is_file() => "213 20240101000000".into(),
            "MKD" => match std::fs::create_dir(&path) {
                Ok(()) => format!("257 \"{arg}\" created"),
                Err(_) => "550 cannot create".into(),
            },
            "DELE" => match std::fs::remove_file(&path) {
                Ok(()) => "250 deleted".into(),
                Err(_) => "550 cannot delete".into(),
            },
            "RMD" => match std::fs::remove_dir(&path) {
                Ok(()) => "250 removed".into(),
                Err(_) => "550 cannot remove".into(),
            },
            "REST" => {
                rest = arg.parse().unwrap_or(0);
                "350 restarting".into()
            }
            "PASV" | "EPSV" => {
                let listener = TcpListener::bind("127.0.0.1:0").await?;
                let mut port = listener.local_addr()?.port();
                if !mock.delay.is_zero() {
                    let proxy = TcpListener::bind("127.0.0.1:0").await?;
                    port = proxy.local_addr()?.port();
                    tokio::spawn(delay_proxy(proxy, listener.local_addr()?, mock.delay, true));
                }
                pasv = Some(listener);
                if cmd == "PASV" {
                    format!(
                        "227 Entering Passive Mode (127,0,0,1,{},{})",
                        port >> 8,
                        port & 0xff
                    )
                } else {
                    format!("229 Entering Extended Passive Mode (|||{port}|)")
                }
            }
            "RETR" | "STOR" | "APPE" | "MLSD" => {
                let Some(listener) = pasv.take() else {
                    reply(&mut ctl, "425 use PASV first").await?;
                    continue;
                };
                let offset = std::mem::take(&mut rest);
                let (socket, _) = listener.accept().await?;
                reply(&mut ctl, "150 opening data connection").await?;
                let mut data: Box<dyn Io> = match &mock.tls {
                    Some(tls) if protected => Box::new(tls.accept(socket).await?),
                    _ => Box::new(socket),
                };
                match transfer(&cmd, &path, offset, &mut data).await {
                    Ok(()) => "226 transfer complete".into(),
                    Err(e) => format!("451 {e}"),
                }
            }
            "QUIT" => {
                reply(&mut ctl, "221 bye").await?;
                return Ok(());
            }
            _ => "550 not available".into(),
        };
        reply(&mut ctl, &answer).await?;
    }
}

/// Serves one data command; files are read and written with blocking calls (tmpfs, server-side only).
async fn transfer(
    cmd: &str,
    path: &Path,
    offset: u64,
    data: &mut Box<dyn Io>,
) -> std::io::Result<()> {
    let mut buf = vec![0u8; 256 * 1024];
    match cmd {
        "RETR" => {
            let mut file = std::fs::File::open(path)?;
            file.seek(std::io::SeekFrom::Start(offset))?;
            loop {
                let n = file.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                data.write_all(&buf[..n]).await?;
            }
        }
        "MLSD" => {
            let mut listing = String::new();
            for entry in std::fs::read_dir(path)? {
                let entry = entry?;
                let meta = entry.metadata()?;
                let kind = if meta.is_dir() { "dir" } else { "file" };
                listing += &format!(
                    "type={kind};size={};modify=20240101000000; {}\r\n",
                    meta.len(),
                    entry.file_name().to_string_lossy()
                );
            }
            data.write_all(listing.as_bytes()).await?;
        }
        _ => {
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .append(cmd == "APPE")
                .truncate(cmd == "STOR")
                .open(path)?;
            loop {
                let n = data.read(&mut buf).await?;
                if n == 0 {
                    break;
                }
                file.write_all(&buf[..n])?;
            }
        }
    }
    data.shutdown().await
}

/// Forwards connections to `target`, each direction delayed by `delay` (RTT = 2 × delay). At most 4 MiB per direction
/// is in flight, roughly a default Linux TCP window, so bulk throughput is capped at 4 MiB per `delay`.
async fn delay_proxy(listener: TcpListener, target: SocketAddr, delay: Duration, once: bool) {
    while let Ok((client, _)) = listener.accept().await {
        tokio::spawn(async move {
            let Ok(server) = TcpStream::connect(target).await else {
                return;
            };
            let _ = (client.set_nodelay(true), server.set_nodelay(true));
            let ((cr, cw), (sr, sw)) = (client.into_split(), server.into_split());
            tokio::join!(delayed(cr, sw, delay), delayed(sr, cw, delay));
        });
        if once {
            return;
        }
    }
}

async fn delayed(mut from: OwnedReadHalf, mut to: OwnedWriteHalf, delay: Duration) {
    const IN_FLIGHT: usize = 4 * 1024 * 1024;
    let window = Arc::new(tokio::sync::Semaphore::new(IN_FLIGHT));
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let read = async move {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let n = match from.read(&mut buf).await {
                Ok(n) if n > 0 => n,
                _ => return,
            };
            let permit = window.clone().acquire_many_owned(n as u32).await.unwrap();
            let due = tokio::time::Instant::now() + delay;
            if tx.send((due, buf[..n].to_vec(), permit)).is_err() {
                return;
            }
        }
    };
    let write = async move {
        while let Some((due, bytes, _permit)) = rx.recv().await {
            tokio::time::sleep_until(due).await;
            if to.write_all(&bytes).await.is_err() {
                return;
            }
        }
        let _ = to.shutdown().await;
    };
    tokio::join!(read, write);
}

/// Throwaway self-signed certificate made with the `openssl` CLI and its fingerprint; None if openssl is missing.
fn test_tls(dir: &Path) -> Option<(TlsAcceptor, String)> {
    let (cert, key) = (dir.join("cert.der"), dir.join("key.der"));
    let ok = |args: &[&str]| {
        std::process::Command::new("openssl")
            .args(args)
            .output()
            .is_ok_and(|o| o.status.success())
    };
    let pem = dir.join("key.pem");
    let (pem, cert_s, key_s) = (pem.to_str()?, cert.to_str()?, key.to_str()?);
    if !(ok(&[
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-keyout",
        pem,
        "-outform",
        "DER",
        "-out",
        cert_s,
    ]) && ok(&[
        "pkcs8", "-topk8", "-nocrypt", "-in", pem, "-outform", "DER", "-out", key_s,
    ])) {
        return None;
    }
    let cert = rustls::pki_types::CertificateDer::from(std::fs::read(&cert).ok()?);
    let fingerprint = crate::tls::cert_fingerprint(&cert);
    let key = rustls::pki_types::PrivatePkcs8KeyDer::from(std::fs::read(&key).ok()?);
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .ok()?
        .with_no_client_auth()
        .with_single_cert(vec![cert], key.into())
        .ok()?;
    Some((TlsAcceptor::from(Arc::new(config)), fingerprint))
}

/// Once per process: a windowless Tauri app with the FTP and SFTP state (parts are not persisted).
pub(super) fn app() -> &'static AppHandle {
    static APP: OnceLock<AppHandle> = OnceLock::new();
    APP.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut ctx = tauri::test::mock_context(tauri::test::noop_assets());
            ctx.config_mut().identifier = "com.example.ftpbench".into();
            let dir = std::env::temp_dir().join("xaxa-ftp-bench");
            let _ = std::fs::remove_dir_all(&dir); // a fresh vault for the certificate pins
            ctx.config_mut().app.app_directories_override =
                Some(tauri::utils::config::AppDirectoriesOverride::Root(dir));
            let app = tauri::Builder::default()
                .any_thread()
                .manage(FtpState::default())
                .manage(SftpState::default())
                .manage(crate::external_edit::EditState::default())
                .build(ctx)
                .expect("could not build the Tauri app (no display?)");
            crate::vault::init(app.handle()).unwrap();
            tauri::async_runtime::block_on(crate::vault::vault_create("bench-master".into()))
                .unwrap();
            tx.send(app.handle().clone()).unwrap();
            // The app (event loop owner) lives on this thread.
            loop {
                std::thread::park();
            }
        });
        rx.recv().unwrap()
    })
}

fn write_random(path: &Path, len: usize, seed: u64) {
    let mut x = seed | 1;
    let mut out = Vec::with_capacity(len + 8);
    while out.len() < len {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        out.extend_from_slice(&x.to_le_bytes());
    }
    out.truncate(len);
    std::fs::write(path, out).unwrap();
}

/// 1000 files of 1–64 KiB in 10 folders.
fn write_small_tree(root: &Path) {
    let mut seed = 0x9e37_79b9_7f4a_7c15u64;
    for d in 0..10 {
        let dir = root.join(format!("d{d}"));
        std::fs::create_dir_all(&dir).unwrap();
        for f in 0..100 {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            let len = 1024 + (seed >> 33) as usize % (63 * 1024 + 1);
            write_random(&dir.join(format!("f{f}.bin")), len, seed);
        }
    }
}

/// SHA-256 over a file, or over the sorted relative paths and contents of a folder; None if it is missing.
fn tree_hash(root: &Path) -> Option<String> {
    fn walk(root: &Path, dir: &Path, out: &mut Vec<PathBuf>) {
        for e in std::fs::read_dir(dir).unwrap() {
            let p = e.unwrap().path();
            if p.is_dir() {
                walk(root, &p, out);
            } else {
                out.push(p.strip_prefix(root).unwrap().to_path_buf());
            }
        }
    }
    let mut h = Sha256::new();
    if root.is_file() {
        h.update(std::fs::read(root).ok()?);
    } else if root.is_dir() {
        let mut files = Vec::new();
        walk(root, root, &mut files);
        files.sort();
        for rel in files {
            h.update(rel.to_string_lossy().as_bytes());
            h.update(std::fs::read(root.join(&rel)).ok()?);
        }
    } else {
        return None;
    }
    Some(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

fn remove(path: &Path) {
    let _ = std::fs::remove_dir_all(path).or_else(|_| std::fs::remove_file(path));
}

fn size_of(path: &Path) -> (u64, usize) {
    if path.is_file() {
        return (std::fs::metadata(path).unwrap().len(), 1);
    }
    let (mut bytes, mut files) = (0, 0);
    for e in std::fs::read_dir(path).unwrap() {
        let (b, f) = size_of(&e.unwrap().path());
        bytes += b;
        files += f;
    }
    (bytes, files)
}

/// Peak RSS (VmHWM) since the last `reset_peak`, in KiB. The whole process: client, mock server and proxy.
fn peak_kib() -> u64 {
    let status = std::fs::read_to_string("/proc/self/status").unwrap();
    let line = status.lines().find(|l| l.starts_with("VmHWM:")).unwrap();
    line.split_whitespace().nth(1).unwrap().parse().unwrap()
}

/// Loopback sockets in TIME_WAIT. Every data connection leaves one for 60 s, on both sides here (the mock server uses
/// ephemeral ports too); near exhaustion of the ephemeral range `connect`/`bind` slow down and finally fail.
fn time_wait() -> usize {
    ["/proc/net/tcp", "/proc/net/tcp6"]
        .iter()
        .filter_map(|p| std::fs::read_to_string(p).ok())
        .map(|t| {
            t.lines()
                .filter(|l| l.split_whitespace().nth(3) == Some("06"))
                .count()
        })
        .sum()
}

fn reset_peak() {
    let _ = std::fs::write("/proc/self/clear_refs", "5");
}

/// User + system CPU seconds of the process (assumes 100 clock ticks per second).
fn cpu_secs() -> f64 {
    let stat = std::fs::read_to_string("/proc/self/stat").unwrap();
    let fields: Vec<&str> = stat
        .rsplit_once(')')
        .unwrap()
        .1
        .split_whitespace()
        .collect();
    (fields[11].parse::<f64>().unwrap() + fields[12].parse::<f64>().unwrap()) / 100.0
}

fn median(v: &mut [f64]) -> f64 {
    v.sort_by(f64::total_cmp);
    let n = v.len();
    if n % 2 == 1 {
        v[n / 2]
    } else {
        (v[n / 2 - 1] + v[n / 2]) / 2.0
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "benchmark: needs a display, run with --ignored --nocapture"]
async fn transfer_throughput() {
    let env = |key: &str, default: &str| std::env::var(key).unwrap_or_else(|_| default.to_string());
    let list = |key: &str, default: &str| -> Vec<String> {
        env(key, default)
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect()
    };
    let reps: usize = env("FTP_BENCH_REPS", "5").parse().unwrap();
    let parallel: usize = env("FTP_BENCH_PARALLEL", "1").parse().unwrap();
    let label = env("FTP_BENCH_LABEL", "xaxa-ftp");
    let tmp = env(
        "FTP_BENCH_TMP",
        if Path::new("/dev/shm").is_dir() {
            "/dev/shm"
        } else {
            "/tmp"
        },
    );
    let mut out = std::env::var("FTP_BENCH_OUT").ok().map(|p| {
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(p)
            .unwrap()
    });
    let (cases, dirs) = (
        list("FTP_BENCH_CASES", "1M,10M,100M,small1000"),
        list("FTP_BENCH_DIRS", "up,down"),
    );

    let work = tempfile::tempdir_in(tmp).unwrap();
    let (src, srv, dst) = (
        work.path().join("src"),
        work.path().join("srv"),
        work.path().join("dst"),
    );
    for d in [&src, &srv, &dst, &srv.join("up")] {
        std::fs::create_dir_all(d).unwrap();
    }
    let mut expected = std::collections::HashMap::new();
    for case in &cases {
        let mib = |n: usize| n * 1024 * 1024;
        match case.as_str() {
            "1M" => write_random(&src.join(case), mib(1), 1),
            "10M" => write_random(&src.join(case), mib(10), 10),
            "100M" => write_random(&src.join(case), mib(100), 100),
            "small1000" => write_small_tree(&src.join(case)),
            "medium20" => {
                std::fs::create_dir(src.join(case)).unwrap();
                for f in 0..20 {
                    write_random(&src.join(case).join(format!("f{f}")), mib(4), f + 1);
                }
            }
            other => panic!("unknown case {other}"),
        }
        // Download sources: the same data on the server side.
        let status = std::process::Command::new("cp")
            .arg("-r")
            .arg(src.join(case))
            .arg(&srv)
            .status()
            .unwrap();
        assert!(status.success());
        expected.insert(
            case.clone(),
            (
                tree_hash(&src.join(case)).unwrap(),
                size_of(&src.join(case)),
            ),
        );
    }
    std::fs::write(src.join("warmup"), b"warm-up").unwrap();
    let tls = test_tls(work.path());

    // The mock server and proxies run on their own runtime so they do not queue behind the client's tasks.
    let server_rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .unwrap();
    let app = app();
    println!(
        "label,protocol,rtt_ms,case,dir,n,failures,secs_median,secs_min,secs_max,mib_s_median,peak_rss_mib_max"
    );
    for rtt in list("FTP_BENCH_RTTS", "0,20") {
        let rtt_ms: u64 = rtt.parse().unwrap();
        for proto in list("FTP_BENCH_PROTOS", "ftp,ftpes,ftps") {
            let protocol = match proto.as_str() {
                "ftp" => Protocol::Ftp,
                "ftpes" => Protocol::Ftpes,
                "ftps" => Protocol::Ftps,
                other => panic!("unknown protocol {other}"),
            };
            if protocol != Protocol::Ftp && tls.is_none() {
                println!("# {proto}: skipped, no openssl for a test certificate");
                continue;
            }
            let mock = Arc::new(Mock {
                root: srv.clone(),
                tls: tls.as_ref().map(|(acceptor, _)| acceptor.clone()),
                implicit: protocol == Protocol::Ftps,
                delay: Duration::from_millis(rtt_ms / 2),
            });
            let (tx, rx) = tokio::sync::oneshot::channel();
            server_rt.spawn(async move {
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let mut addr = listener.local_addr().unwrap();
                if !mock.delay.is_zero() {
                    let proxy = TcpListener::bind("127.0.0.1:0").await.unwrap();
                    let target = addr;
                    addr = proxy.local_addr().unwrap();
                    tokio::spawn(delay_proxy(proxy, target, mock.delay, false));
                }
                tx.send(addr).unwrap();
                while let Ok((socket, _)) = listener.accept().await {
                    tokio::spawn(session(socket, mock.clone()));
                }
            });
            let addr = rx.await.unwrap();
            if let Some((_, fingerprint)) = tls.as_ref().filter(|_| protocol != Protocol::Ftp) {
                super::ftp_trust_cert("127.0.0.1".into(), addr.port(), fingerprint.clone())
                    .await
                    .unwrap();
            }
            let conn = ftp_connect(
                app.clone(),
                app.state(),
                FtpConnectRequest {
                    host: "127.0.0.1".into(),
                    port: addr.port(),
                    protocol,
                    username: "bench".into(),
                    profile_id: None,
                    secret: Some("bench-password".into()),
                    save_secret: false,
                    ftp_active: false,
                    ftp_latin1: false,
                    max_transfers: None,
                },
            )
            .await
            .unwrap();
            // Opens the transfer connection, so it is not part of the first measurement.
            let warm = src.join("warmup").to_string_lossy().into_owned();
            ftp_upload(
                app.clone(),
                app.state(),
                conn.clone(),
                warm,
                "/warmup".into(),
                "warm".into(),
                false,
                None,
                None,
            )
            .await
            .unwrap();

            for case in &cases {
                let (hash, (bytes, files)) = &expected[case];
                for dir in &dirs {
                    let (mut secs, mut failures, mut peak) = (Vec::new(), 0, 0u64);
                    for rep in 0..reps {
                        let id = uuid::Uuid::new_v4().to_string();
                        let (target, result);
                        while time_wait() > 5000 {
                            tokio::time::sleep(Duration::from_secs(1)).await;
                        }
                        if dir == "del" {
                            let status = std::process::Command::new("cp")
                                .arg("-r")
                                .args([src.join(case), srv.join("up")])
                                .status();
                            assert!(status.unwrap().success());
                        }
                        reset_peak();
                        let (cpu0, t0) = (cpu_secs(), Instant::now());
                        if dir == "del" {
                            target = srv.join("up").join(case);
                            let path = format!("/up/{case}");
                            let (app, state) = (app.clone(), app.state());
                            result =
                                super::ftp_remove(app, state, conn.clone(), path, true, None).await;
                        } else if dir == "up" {
                            target = srv.join("up").join(case);
                            remove(&target);
                            let local = src.join(case).to_string_lossy().into_owned();
                            result = ftp_upload(
                                app.clone(),
                                app.state(),
                                conn.clone(),
                                local,
                                format!("/up/{case}"),
                                id,
                                false,
                                Some(FolderPolicy::Overwrite),
                                Some(parallel),
                            )
                            .await;
                        } else {
                            target = dst.join(case);
                            remove(&target);
                            let local = target.to_string_lossy().into_owned();
                            result = ftp_download(
                                app.clone(),
                                app.state(),
                                conn.clone(),
                                format!("/{case}"),
                                local,
                                id,
                                false,
                                Some(FolderPolicy::Overwrite),
                                Some(parallel),
                            )
                            .await;
                        }
                        let elapsed = t0.elapsed().as_secs_f64();
                        let cpu = cpu_secs() - cpu0;
                        let rss = peak_kib();
                        let hashed = tree_hash(&target);
                        let wanted = (dir != "del").then_some(hash);
                        let sha_ok = result.is_ok() && hashed.as_ref() == wanted;
                        if sha_ok {
                            secs.push(elapsed);
                        } else {
                            failures += 1;
                        }
                        peak = peak.max(rss);
                        let record = serde_json::json!({
                            "tool": label, "protocol": proto, "rtt_ms": rtt_ms,
                            "case": format!("{proto}-{rtt_ms}ms-{case}"), "dir": dir, "rep": rep,
                            "files": files, "bytes": bytes, "secs": elapsed, "cpu_secs": cpu,
                            "mib_s": *bytes as f64 / 1048576.0 / elapsed, "sha256_ok": sha_ok,
                            "error": result.err(), "peak_rss_kib": rss,
                        });
                        if let Some(f) = out.as_mut() {
                            writeln!(f, "{record}").unwrap();
                        }
                        remove(&target);
                    }
                    let n = secs.len();
                    let (min, max) = (
                        secs.iter().copied().fold(f64::INFINITY, f64::min),
                        secs.iter().copied().fold(0.0, f64::max),
                    );
                    let med = if n > 0 { median(&mut secs) } else { f64::NAN };
                    println!(
                        "{label},{proto},{rtt_ms},{case},{dir},{n},{failures},{med:.4},{min:.4},{max:.4},{:.1},{:.1}",
                        *bytes as f64 / 1048576.0 / med,
                        peak as f64 / 1024.0
                    );
                }
            }
            ftp_disconnect(app.state(), conn).await.unwrap();
        }
    }
    server_rt.shutdown_background();
}
