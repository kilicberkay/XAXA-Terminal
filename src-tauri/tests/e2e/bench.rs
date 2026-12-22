//! SFTP transfer benchmark (not a test): the real `sftp_upload`/`sftp_download` commands against the in-process
//! server (2 MiB channel window like OpenSSH), optionally behind an in-process delay proxy. Every transfer is
//! verified with SHA-256 and written as one JSON line. Run (tmpfs keeps disk speed out of the numbers):
//!   TMPDIR=/dev/shm/xaxa-bench XAXA_BENCH_OUT=/abs/out.jsonl \
//!     cargo test --release --lib bench_sftp -- --ignored --nocapture --test-threads=1
//! Optional env: XAXA_BENCH_REPS (5), XAXA_BENCH_RTT_MS (`0,20`), XAXA_BENCH_CASES (all of `CASES`),
//! XAXA_BENCH_DIRS (`up,down`), XAXA_BENCH_LABEL (`xaxa`), XAXA_BENCH_SERVER_NODELAY (`1`: TCP_NODELAY on the
//! server; russh's default leaves Nagle on). Summary: benchmarks/transfer/summarize_sftp.py.
//! Real server instead of the in-process one: XAXA_BENCH_SSH (`host:port`), XAXA_BENCH_USER, XAXA_BENCH_KEY and
//! XAXA_BENCH_ROOT, a folder that has the same path here and on the server (the dataset and uploads go there).
use std::collections::BTreeMap;
use std::io::Write as _;
use std::path::Path;
use std::time::Instant;

use sha2::{Digest, Sha256};

use super::*;

const CASES: &str = "rand-1M,rand-10M,rand-100M,small1000,mid40,tree";

fn env_or(k: &str, default: &str) -> String {
    std::env::var(k).unwrap_or_else(|_| default.into())
}

/// Writes the dataset: random-like single files, 1000 files of 1-64 KiB, and a 3-level tree (two files above
/// `FOLDER_SMALL_MAX` so the sequential large-file path runs too).
fn make_dataset(data: &Path) {
    const MIB: usize = 1024 * 1024;
    for (name, len) in [
        ("rand-1M", MIB),
        ("rand-10M", 10 * MIB),
        ("rand-100M", 100 * MIB),
    ] {
        std::fs::write(data.join(name), pattern(len, len as u32)).unwrap();
    }
    if env_or("XAXA_BENCH_CASES", "")
        .split(',')
        .any(|case| case == "rand-1G")
    {
        let mut file = std::fs::File::create(data.join("rand-1G")).unwrap();
        for seed in 0..1024 {
            file.write_all(&pattern(MIB, seed)).unwrap();
        }
    }
    let small = data.join("small1000");
    std::fs::create_dir_all(&small).unwrap();
    for i in 0..1000 {
        let len = 1024 + (i * 7919) % (63 * 1024);
        std::fs::write(small.join(format!("f{i:04}.bin")), pattern(len, i as u32)).unwrap();
    }
    let mid = data.join("mid40");
    std::fs::create_dir_all(&mid).unwrap();
    for i in 0..40 {
        std::fs::write(mid.join(format!("m{i:02}.bin")), pattern(4 * MIB, 500 + i)).unwrap();
    }
    fn tree(dir: &Path, depth: u32, seed: &mut u32) {
        std::fs::create_dir_all(dir).unwrap();
        for i in 0..8 {
            *seed += 1;
            let len = 1024 << (i % 9);
            std::fs::write(dir.join(format!("file {i}.dat")), pattern(len, *seed)).unwrap();
        }
        if depth < 2 {
            for d in 0..2 {
                tree(&dir.join(format!("sub-{depth}-{d}")), depth + 1, seed);
            }
        }
    }
    let t = data.join("tree");
    tree(&t, 0, &mut 0);
    for i in 0..2 {
        std::fs::write(t.join(format!("large-{i}.bin")), pattern(2 * MIB, 99 + i)).unwrap();
    }
}

/// Relative path → SHA-256 (the key is an empty string for a single file).
fn tree_hash(root: &Path) -> BTreeMap<String, String> {
    fn walk(base: &Path, p: &Path, out: &mut BTreeMap<String, String>) {
        if p.is_dir() {
            for e in std::fs::read_dir(p).unwrap() {
                walk(base, &e.unwrap().path(), out);
            }
        } else {
            let mut h = Sha256::new();
            let mut f = std::fs::File::open(p).unwrap();
            let mut buf = vec![0u8; 1 << 16];
            loop {
                let n = std::io::Read::read(&mut f, &mut buf).unwrap();
                if n == 0 {
                    break;
                }
                h.update(&buf[..n]);
            }
            let rel = p.strip_prefix(base).unwrap().to_string_lossy().into_owned();
            let hex: String = h.finalize().iter().map(|b| format!("{b:02x}")).collect();
            out.insert(rel, hex);
        }
    }
    let mut out = BTreeMap::new();
    if root.exists() {
        walk(root, root, &mut out);
    }
    out
}

fn bytes_of(p: &Path) -> u64 {
    if p.is_dir() {
        std::fs::read_dir(p)
            .unwrap()
            .map(|e| bytes_of(&e.unwrap().path()))
            .sum()
    } else {
        std::fs::metadata(p).unwrap().len()
    }
}

/// Process CPU time (user + kernel, seconds; client and server share the process). Clock tick is 100 Hz on Linux.
fn cpu_secs() -> f64 {
    let s = std::fs::read_to_string("/proc/self/stat").unwrap();
    let f: Vec<&str> = s[s.rfind(')').unwrap() + 2..].split(' ').collect();
    (f[11].parse::<f64>().unwrap() + f[12].parse::<f64>().unwrap()) / 100.0
}

/// A `/proc/self/status` field in KiB (VmRSS, VmHWM).
fn status_kib(key: &str) -> u64 {
    let s = std::fs::read_to_string("/proc/self/status").unwrap();
    let line = s.lines().find(|l| l.starts_with(key)).unwrap();
    line.split_whitespace().nth(1).unwrap().parse().unwrap()
}

fn remove(p: &Path) {
    if p.is_dir() {
        std::fs::remove_dir_all(p).unwrap();
    } else if p.exists() {
        std::fs::remove_file(p).unwrap();
    }
}

/// TCP relay that delays every chunk by `one_way` in each direction (RTT = 2 x one_way), order preserved,
/// bandwidth unlimited (same model as benchmarks/transfer/delay_proxy.py). Dropping the set cuts all relays.
pub(super) async fn delay_proxy(
    upstream: SocketAddr,
    one_way: Duration,
) -> (u16, tokio::task::JoinSet<()>) {
    async fn pipe(
        mut r: tokio::net::tcp::OwnedReadHalf,
        mut w: tokio::net::tcp::OwnedWriteHalf,
        one_way: Duration,
    ) {
        let (tx, mut rx) =
            tokio::sync::mpsc::unbounded_channel::<(tokio::time::Instant, Vec<u8>)>();
        let writer = tokio::spawn(async move {
            while let Some((at, data)) = rx.recv().await {
                tokio::time::sleep_until(at).await;
                if w.write_all(&data).await.is_err() {
                    break;
                }
            }
        });
        let mut buf = vec![0; 64 * 1024];
        while let Ok(n) = r.read(&mut buf).await {
            if n == 0
                || tx
                    .send((tokio::time::Instant::now() + one_way, buf[..n].to_vec()))
                    .is_err()
            {
                break;
            }
        }
        drop(tx);
        let _ = writer.await;
    }
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    let mut set = tokio::task::JoinSet::new();
    set.spawn(async move {
        let mut conns = tokio::task::JoinSet::new();
        while let Ok((client, _)) = l.accept().await {
            let Ok(server) = TcpStream::connect(upstream).await else {
                continue;
            };
            let _ = (client.set_nodelay(true), server.set_nodelay(true));
            let (cr, cw) = client.into_split();
            let (sr, sw) = server.into_split();
            conns.spawn(pipe(cr, sw, one_way));
            conns.spawn(pipe(sr, cw, one_way));
        }
    });
    (port, set)
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "benchmark: see the module comment"]
async fn bench_sftp_transfer() {
    let reps: usize = env_or("XAXA_BENCH_REPS", "5").parse().unwrap();
    let label = env_or("XAXA_BENCH_LABEL", "xaxa");
    let cases = env_or("XAXA_BENCH_CASES", CASES);
    let dirs = env_or("XAXA_BENCH_DIRS", "up,down");
    let mut out = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(std::env::var("XAXA_BENCH_OUT").expect("XAXA_BENCH_OUT is required"))
        .unwrap();
    let server_nodelay = std::env::var("XAXA_BENCH_SERVER_NODELAY").is_ok_and(|v| v == "1");
    let mut b = in_process(Opts {
        window_size: Some(2 * 1024 * 1024),
        nodelay: server_nodelay,
        ..Opts::default()
    })
    .await;
    let server = b.server.take().unwrap();
    // `root`: the server's files as seen here, `prefix`: the same folder as seen by the client
    let (mut root, mut prefix, mut addr) = (server.root.clone(), String::new(), server.addr);
    if let Ok(external) = std::env::var("XAXA_BENCH_SSH") {
        addr = external.parse().expect("XAXA_BENCH_SSH=ip:port");
        forget_port(addr.port());
        b.port = addr.port();
        b.user = std::env::var("XAXA_BENCH_USER").unwrap();
        b.key = std::env::var("XAXA_BENCH_KEY").unwrap();
        prefix = std::env::var("XAXA_BENCH_ROOT").unwrap();
        root = prefix.clone().into();
    }
    let data = root.join("data");
    std::fs::create_dir_all(root.join("bench")).unwrap();
    std::fs::create_dir_all(&data).unwrap();
    make_dataset(&data);
    let local = local_temp();
    let mut failures = 0;

    for rtt in env_or("XAXA_BENCH_RTT_MS", "0,20").split(',') {
        let rtt: u64 = rtt.parse().unwrap();
        let mut r = key_req(&b, &b.key, None);
        let lanes = env_or("XAXA_BENCH_LANES", "1").parse::<u8>().unwrap();
        assert!(matches!(lanes, 1 | 2 | 4));
        r["sftpLanes"] = lanes.into();
        let _proxy = if rtt > 0 {
            let (port, set) = delay_proxy(addr, Duration::from_millis(rtt / 2)).await;
            forget_port(port);
            r["port"] = port.into();
            Some(set)
        } else {
            None
        };
        let (c, _) = drive(&r, None).await.unwrap();
        let s = Sftp(c.clone());
        // Keep the SFTP session (channel + init) out of the first transfer's timing (none on an SCP-only server).
        let _ = sftp::sftp_home(app().state(), app().state(), c.clone()).await;
        for case in cases.split(',') {
            let src = data.join(case);
            let want = tree_hash(&src);
            let size = bytes_of(&src);
            for rep in 0..reps {
                for dir in dirs.split(',') {
                    let (remote_dst, local_dst) = (
                        format!("{prefix}/bench/up-{case}"),
                        local.join(format!("down-{case}")),
                    );
                    let dst = match dir {
                        "up" => root.join("bench").join(format!("up-{case}")),
                        _ => local_dst.clone(),
                    };
                    remove(&dst);
                    let id = format!("bench-{dir}-{rtt}-{rep}-{case}");
                    // Linux: "5" resets the peak RSS (VmHWM) to the current RSS.
                    std::fs::write("/proc/self/clear_refs", "5").unwrap();
                    let rss0 = status_kib("VmRSS:");
                    let (cpu0, t0) = (cpu_secs(), Instant::now());
                    let res = match dir {
                        "up" => s.upload(&src, &remote_dst, &id).await,
                        _ => {
                            let from = format!("{prefix}/data/{case}");
                            s.download(&from, &local_dst, &id).await
                        }
                    };
                    let secs = t0.elapsed().as_secs_f64();
                    let cpu = cpu_secs() - cpu0;
                    let hwm = status_kib("VmHWM:");
                    let sha_ok = res.is_ok() && tree_hash(&dst) == want;
                    remove(&dst);
                    if !sha_ok {
                        failures += 1;
                    }
                    let line = serde_json::json!({
                        "tool": label, "lanes": lanes, "case": case, "dir": dir, "rtt_ms": rtt, "rep": rep,
                        "server_nodelay": server_nodelay,
                        "bytes": size, "files": want.len(), "secs": secs, "cpu_secs": cpu,
                        "mib_s": size as f64 / 1048576.0 / secs, "ok": res.is_ok(), "sha256_ok": sha_ok,
                        "error": res.err(), "rss_before_kib": rss0, "peak_rss_kib": hwm,
                        "peak_delta_kib": hwm.saturating_sub(rss0),
                    });
                    writeln!(out, "{line}").unwrap();
                    eprintln!("{line}");
                }
            }
        }
        disconnect(&c).await;
    }
    assert_eq!(failures, 0, "failed or corrupted transfers");
}

#[cfg(target_os = "linux")]
#[tokio::test]
#[ignore = "benchmark: 1 GiB"]
async fn bench_checksum() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("sample");
    let mut file = std::fs::File::create(&path).unwrap();
    for seed in 0..1024 {
        file.write_all(&pattern(1024 * 1024, seed)).unwrap();
    }
    drop(file);
    let start = Instant::now();
    let local = crate::sftp::local_sha256(path.clone()).await.unwrap();
    let local_time = start.elapsed();
    let start = Instant::now();
    let reference = std::process::Command::new("sha256sum")
        .arg(&path)
        .output()
        .unwrap();
    let reference_time = start.elapsed();
    assert!(reference.status.success());
    assert_eq!(
        Some(local),
        crate::sftp::parse_sha256_line(std::str::from_utf8(&reference.stdout).unwrap())
    );
    eprintln!("1 GiB sha2 {local_time:?}, sha256sum {reference_time:?}");
}
