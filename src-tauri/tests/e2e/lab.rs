//! Real servers of the protocol lab (src-tauri/tests/docker/lab.sh): FTP, FTPES and implicit FTPS (ProFTPD with a
//! self-signed certificate), Telnet (busybox telnetd), a serial port (socat pty pair), a second OpenSSH as
//! ProxyJump host and X11 forwarding through OpenSSH. Each test returns early when its variable is not set:
//! XAXA_E2E_FTP (plain + FTPES), XAXA_E2E_FTPS, XAXA_E2E_FTPES_REUSE, XAXA_E2E_FTPS_DATA + XAXA_E2E_FTPS_BAD_DATA,
//! XAXA_E2E_TELNET, XAXA_E2E_LRZSZ, XAXA_E2E_SERIAL + XAXA_E2E_SERIAL_PEER, XAXA_E2E_JUMP (with XAXA_E2E_SSH).
//! `lab.sh env` prints them all.

use super::*;
use crate::profiles::Protocol;
use crate::{serial, telnet};

fn require_lab() -> bool {
    std::env::var("XAXA_E2E_REQUIRE").is_ok_and(|v| v == "1")
}

fn lab_addr(var: &str) -> Option<(String, u16)> {
    let Some(v) = std::env::var(var).ok() else {
        if require_lab() {
            panic!("{var} is required when XAXA_E2E_REQUIRE=1");
        }
        return None;
    };
    let (host, port) = v.rsplit_once(':').expect("host:port");
    Some((host.into(), port.parse().expect("port")))
}

/// Output of a terminal session collected from its data channel; `Shell::write` sends to it.
fn collected() -> (Channel, Arc<Mutex<Vec<u8>>>) {
    let out = Arc::new(Mutex::new(Vec::new()));
    let sink = out.clone();
    let channel = Channel::new(move |body| {
        if let InvokeResponseBody::Raw(bytes) = body {
            sink.lock().unwrap().extend_from_slice(&bytes);
        }
        Ok(())
    });
    (channel, out)
}

async fn ftp_open(host: &str, port: u16, protocol: Protocol) -> CmdResult<String> {
    let request = serde_json::from_value(json!({
        "host": host, "port": port, "protocol": protocol, "username": USER,
        "secret": PASSWORD, "saveSecret": false,
    }))
    .unwrap();
    ftp::ftp_connect(app().clone(), app().state(), request).await
}

async fn ftp_entries(conn: &str, path: &str) -> Vec<(String, u64)> {
    let list = ftp::ftp_list(app().state(), conn.into(), path.into()).await;
    list.unwrap()
        .into_iter()
        .map(|e| (e.name, e.size))
        .collect()
}

/// Connect (self-signed certificate refused until pinned, a different pin reported as changed), list, upload, download, rename, delete and a
/// permission error, for plain FTP, FTPES and implicit FTPS. Several rounds: the server must survive TLS sessions.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn lab_ftp_ftpes_ftps_file_operations() {
    let mut modes = Vec::new();
    if let Some((host, port)) = lab_addr("XAXA_E2E_FTP") {
        modes.push((host.clone(), port, Protocol::Ftp));
        modes.push((host, port, Protocol::Ftpes));
    }
    if let Some((host, port)) = lab_addr("XAXA_E2E_FTPS") {
        modes.push((host, port, Protocol::Ftps));
    }
    let local = tempfile::tempdir().unwrap();
    let src = local.path().join("src.bin");
    let data: Vec<u8> = (0..300_000u32).map(|i| (i * 7 % 251) as u8).collect();
    std::fs::write(&src, &data).unwrap();
    let src = src.to_string_lossy().into_owned();

    for round in 0..3 {
        for (host, port, protocol) in &modes {
            let case = format!("{protocol:?} round {round}");
            let tls = *protocol != Protocol::Ftp;
            if tls && round == 0 {
                let untrusted = async || {
                    let e = ftp_open(host, *port, *protocol).await.unwrap_err();
                    let json = e.strip_prefix("err.ftp.certUntrusted|");
                    let json =
                        json.unwrap_or_else(|| panic!("{case}: not a certificate prompt: {e}"));
                    serde_json::from_str::<serde_json::Value>(json).unwrap()
                };
                let cert = untrusted().await;
                assert_eq!(cert["previous"], "", "{case}: never pinned: {cert}");
                let fingerprint = cert["fingerprint"].as_str().unwrap().to_string();
                let other = ["00"; 32].join(":");
                ftp::ftp_trust_cert(host.clone(), *port, other.clone())
                    .await
                    .unwrap();
                let changed = untrusted().await;
                assert_eq!(changed["previous"], other.as_str(), "{case}: {changed}");
                assert_eq!(changed["fingerprint"], fingerprint.as_str());
                ftp::ftp_trust_cert(host.clone(), *port, fingerprint)
                    .await
                    .unwrap();
            }
            let conn = ftp_open(host, *port, *protocol).await.unwrap();
            let home = ftp::ftp_home(app().state(), conn.clone()).await.unwrap();
            let dir = format!(
                "{}/xaxa-e2e-{}",
                home.trim_end_matches('/'),
                uuid::Uuid::new_v4().simple()
            );
            ftp::ftp_mkdir(app().state(), conn.clone(), dir.clone())
                .await
                .unwrap();

            let (a, b) = (format!("{dir}/a.bin"), format!("{dir}/b.bin"));
            let id = format!("lab-up-{protocol:?}-{round}");
            ftp::ftp_upload(
                app().clone(),
                app().state(),
                conn.clone(),
                src.clone(),
                a.clone(),
                id,
                false,
                None,
                None,
            )
            .await
            .unwrap();
            assert_eq!(
                ftp_entries(&conn, &dir).await,
                [("a.bin".to_string(), data.len() as u64)],
                "{case}"
            );

            ftp::ftp_rename(app().state(), conn.clone(), a, b.clone())
                .await
                .unwrap();
            let dest = local.path().join(format!("{protocol:?}-{round}.bin"));
            let id = format!("lab-down-{protocol:?}-{round}");
            ftp::ftp_download(
                app().clone(),
                app().state(),
                conn.clone(),
                b.clone(),
                dest.to_string_lossy().into_owned(),
                id,
                false,
                None,
                None,
            )
            .await
            .unwrap();
            assert!(std::fs::read(&dest).unwrap() == data, "{case}: content");

            // ~/denied is owned by root: the upload is refused with the permission error.
            let denied = ftp::ftp_upload(
                app().clone(),
                app().state(),
                conn.clone(),
                src.clone(),
                format!("{}/denied/x.bin", home.trim_end_matches('/')),
                format!("lab-denied-{protocol:?}-{round}"),
                false,
                None,
                None,
            )
            .await;
            assert!(
                denied
                    .as_ref()
                    .is_err_and(|e| e.starts_with("err.ftp.denied")),
                "{case}: {denied:?}"
            );

            ftp::ftp_remove(app().clone(), app().state(), conn.clone(), b, false, None)
                .await
                .unwrap();
            assert!(ftp_entries(&conn, &dir).await.is_empty(), "{case}");
            ftp::ftp_remove(
                app().clone(),
                app().state(),
                conn.clone(),
                dir.clone(),
                false,
                None,
            )
            .await
            .unwrap();
            let names = ftp_entries(&conn, &home).await;
            assert!(
                !names.iter().any(|(n, _)| dir.ends_with(n.as_str())),
                "{case}"
            );
            ftp::ftp_disconnect(app().state(), conn).await.unwrap();
        }
    }
}

/// Telnet login on busybox telnetd, then a command whose output only the shell can produce.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn lab_telnet_login_and_command() {
    let Some((host, port)) = lab_addr("XAXA_E2E_TELNET") else {
        return;
    };
    let (channel, out) = collected();
    let id = telnet::telnet_open(
        app().clone(),
        host,
        port,
        telnet::TelnetScreen {
            cols: 80,
            rows: 24,
            options: None,
        },
        channel,
        None,
    )
    .await
    .unwrap();
    let sh = Shell { id, out };
    sh.wait_for(b"login: ").await;
    sh.write(&format!("{USER}\r"));
    sh.wait_for(b"Password: ").await;
    sh.write(&format!("{PASSWORD}\r"));
    sh.write("echo lab-$((6*7))-$(id -un)\r");
    sh.wait_for(b"lab-42-xaxa").await;
    term::term_close(app().state(), sh.id).unwrap();
}

/// Files over `rz` and `sz` (lrzsz) in a container's shell, streamed: the same bytes arrive, an existing remote file is
/// kept, and the shell's prompt works after each transfer.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn lab_zmodem_with_lrzsz() {
    let container = match std::env::var("XAXA_E2E_LRZSZ") {
        Ok(name) => name,
        _ if require_lab() => panic!("XAXA_E2E_LRZSZ is required"),
        _ => return,
    };
    let (channel, out) = collected();
    let shell = Some("/bin/sh".to_string());
    let id = crate::local::local_open(app().clone(), shell, None, 80, 24, channel)
        .await
        .unwrap();
    let sh = Shell { id, out };
    let dir = tempfile::tempdir().unwrap();
    let name = format!("zmodem-{}", uuid::Uuid::new_v4());
    let local = dir.path().join(&name);
    let body: Vec<u8> = (0..20_000_000u32)
        .map(|i| (i.wrapping_mul(2_654_435_761) >> 13) as u8)
        .collect();
    std::fs::write(&local, &body).unwrap();
    let transfer = |path: std::path::PathBuf, upload| {
        let shown = Arc::new(Mutex::new(Vec::new()));
        let sink = shown.clone();
        let progress = Channel::new(move |body| {
            sink.lock().unwrap().push(body);
            Ok(())
        });
        let id = sh.id.clone();
        async move {
            let started = std::time::Instant::now();
            let result =
                term::zmodem::term_zmodem(app().state(), id, path, upload, 0, progress).await;
            println!("zmodem upload={upload}: {:?}", started.elapsed());
            assert!(result.is_err() || shown.lock().unwrap().len() > 1);
            result
        }
    };
    // `rz` and `sz` throw away what is typed in the very moment they exit, so the command is typed again until it runs.
    let runs = async |command: String, answer: &[u8]| {
        wait_until("the shell after a transfer", || {
            sh.write(&command);
            std::thread::sleep(Duration::from_millis(300));
            find(&sh.out.lock().unwrap(), answer).is_some()
        })
        .await;
    };
    sh.write(&format!("exec docker exec -it -w /tmp {container} sh\r"));
    sh.write("rz\r");
    sh.wait_for(b"**\x18B01").await;
    transfer(local.clone(), true).await.unwrap();
    runs("echo up-$((6*7))\r".into(), b"up-42").await;

    sh.out.lock().unwrap().clear();
    sh.write("rz\r");
    sh.wait_for(b"**\x18B01").await;
    assert_eq!(
        transfer(local.clone(), true).await.unwrap_err(),
        "err.fs.exists"
    );
    runs("echo again-$((6*7))\r".into(), b"again-42").await;

    sh.write(&format!("sz {name}\r"));
    sh.wait_for(b"**\x18B00").await;
    let back = dir.path().join("back");
    transfer(back.clone(), false).await.unwrap();
    assert!(std::fs::read(&back).unwrap() == body);
    runs(format!("rm -f {name}; echo down-$((6*7))\r"), b"down-42").await;
    term::term_close(app().state(), sh.id).unwrap();
}

/// Serial port: bytes written by the app arrive at the other end of the pty pair, and back.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn lab_serial_write_and_read() {
    let (port, peer) = match (
        std::env::var("XAXA_E2E_SERIAL"),
        std::env::var("XAXA_E2E_SERIAL_PEER"),
    ) {
        (Ok(port), Ok(peer)) => (port, peer),
        _ if require_lab() => panic!("XAXA_E2E_SERIAL/XAXA_E2E_SERIAL_PEER are required"),
        _ => return,
    };
    let (channel, out) = collected();
    let id = serial::serial_open(
        app().clone(),
        app().state(),
        port,
        115_200,
        serial::SerialSettings::default(),
        channel,
        None,
    )
    .await
    .unwrap();
    let sh = Shell { id, out };

    let mut peer = serial2::SerialPort::open(&peer, 115_200).unwrap();
    peer.set_read_timeout(Duration::from_millis(200)).unwrap();
    sh.write("ping from app\n");
    let got = tokio::task::spawn_blocking(move || {
        let (mut got, mut buf) = (Vec::new(), [0u8; 256]);
        let start = std::time::Instant::now();
        while find(&got, b"ping from app\n").is_none() && start.elapsed() < WAIT {
            match peer.read(&mut buf) {
                Ok(n) => got.extend_from_slice(&buf[..n]),
                Err(e) if e.kind() == std::io::ErrorKind::TimedOut => {}
                Err(e) => panic!("peer read: {e}"),
            }
        }
        peer.write_all(b"pong from peer\n").unwrap();
        got
    })
    .await
    .unwrap();
    assert_eq!(got, b"ping from app\n");
    sh.wait_for(b"pong from peer\n").await;
    term::term_close(app().state(), sh.id).unwrap();
}

/// ProxyJump through a second OpenSSH server (the jump host) to the first one, key on the jump, password on the
/// target; host keys of both are asked in order.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn lab_proxy_jump_through_second_openssh() {
    let (Some((host, port)), Some(target)) = (lab_addr("XAXA_E2E_JUMP"), external()) else {
        return;
    };
    let jump = Backend {
        host,
        port,
        ..external().unwrap()
    };
    forget_port(jump.port);
    forget_port(target.port);
    let profile = save_profile(&jump, None, Some(&jump.key));
    let mut r = req(&target);
    r["jumpProfileId"] = profile.as_str().into();
    let mut asked = Vec::new();
    let conn = loop {
        match connect(&r).await {
            Ok(ConnectResult::HostKeyUnknown {
                host,
                port,
                fingerprint,
                ..
            }) => {
                asked.push(port);
                trust(&host, port, &fingerprint, false).unwrap();
            }
            Ok(ConnectResult::Connected { conn_id, .. }) => break conn_id,
            other => panic!("{}", show(&other)),
        }
        assert!(asked.len() <= 2, "{asked:?}");
    };
    assert_eq!(asked, [jump.port, target.port]);
    let sh = Shell::open(&conn, 80, 24).await;
    // The target sees the jump host as the client (both on 127.0.0.1) and its own port as the server port.
    sh.write("echo via-$(echo $SSH_CONNECTION | cut -d' ' -f4)\n");
    sh.wait_for(format!("via-{}", target.port).as_bytes()).await;
    disconnect(&conn).await;
    profiles::profile_delete(profile).unwrap();
}

/// X11 forwarding through OpenSSH: sshd sets DISPLAY, and an X client on the server reaches the local X server
/// through the app (xdpyinfo succeeds only if the cookie swap and the channel work).
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn lab_x11_forwarding_through_openssh() {
    let Some(b) = external() else {
        return;
    };
    if !has_x_server() {
        return;
    }
    let c = connect_ok(&x11_req(&b, true)).await;
    let sh = Shell::open(&c, 80, 24).await;
    sh.write("echo display=$DISPLAY; xdpyinfo >/dev/null && echo x11-$((40+2))\n");
    sh.wait_for(b"display=localhost:").await;
    sh.wait_for(b"x11-42").await;
    disconnect(&c).await;
}

/// Dropbear (shell, SFTP through OpenSSH's sftp-server) and an OpenSSH offering only an ssh-rsa (SHA-1) host key
/// connect; an OpenSSH offering only SHA-1 key exchange (disabled in the app) fails at once with a clear error.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn lab_ssh_interop_dropbear_and_legacy_crypto() {
    let Some(base) = external() else {
        return;
    };
    for (var, connects) in [
        ("XAXA_E2E_DROPBEAR", true),
        ("XAXA_E2E_SSH_RSA_SHA1", true),
        ("XAXA_E2E_SSH_KEX_SHA1", false),
    ] {
        let Some((host, port)) = lab_addr(var) else {
            continue;
        };
        let b = Backend {
            host,
            port,
            ..external().unwrap()
        };
        forget_port(port);
        let res = tokio::time::timeout(WAIT, drive(&key_req(&b, &base.key, None), None))
            .await
            .unwrap_or_else(|_| panic!("{var}: connect hangs"));
        if !connects {
            let err = res.unwrap_err();
            assert!(
                err.contains("err.ssh.connect") && err.contains("No common Kex"),
                "{var}: {err}"
            );
            continue;
        }
        let conn = res.unwrap_or_else(|e| panic!("{var}: {e}")).0;
        let sh = Shell::open(&conn, 80, 24).await;
        sh.write("echo shell-$((40+2))\n");
        sh.wait_for(b"shell-42").await;
        let s = Sftp(conn.clone());
        let dir = s.temp_dir().await;
        s.write(&format!("{dir}/a.txt"), "hello").await.unwrap();
        assert_eq!(
            s.read(&format!("{dir}/a.txt")).await.unwrap(),
            "hello",
            "{var}"
        );
        s.remove(&dir, true).await.unwrap();
        disconnect(&conn).await;
    }
}

/// Names that break naive quoting, trimming, encoding or path joining; content = the name (one file is empty).
fn edge_names() -> Vec<String> {
    let mut names: Vec<String> = [
        "with space.txt",
        " lead",
        "trail ",
        "  both  ",
        "Türkçe çğıİöşü.txt",
        "emoji 😀.txt",
        "caf\u{e9} nfc",
        "cafe\u{301} nfd",
        "#hash",
        "100%",
        "q?",
        "star*",
        "quo'te\"s",
        "back\\slash",
        "empty",
    ]
    .map(String::from)
    .into();
    names.push(format!("{}.txt", "l".repeat(251)));
    names
}

fn edge_content(name: &str) -> &str {
    if name == "empty" { "" } else { name }
}

fn write_edge_files(dir: &std::path::Path) {
    for n in edge_names() {
        std::fs::write(dir.join(&n), edge_content(&n)).unwrap();
    }
}

/// A folder download got every edge file except the backslash name, which is not a safe local path component and
/// is reported as skipped.
fn assert_edge_download(case: &str, dir: &std::path::Path, res: CmdResult<()>) {
    let err = res.unwrap_err();
    assert!(
        err.contains(r#""count":"1""#) && err.contains("unsafeName"),
        "{case}: {err}"
    );
    let mut expected: Vec<String> = edge_names()
        .into_iter()
        .filter(|n| !n.contains('\\'))
        .collect();
    let mut got: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    expected.sort();
    got.sort();
    assert_eq!(got, expected, "{case}");
    for n in got {
        assert_eq!(
            std::fs::read_to_string(dir.join(&n)).unwrap(),
            edge_content(&n),
            "{case}: {n:?}"
        );
    }
}

/// Download of ~/edge/tree: ok/a.txt, a symlink loop (self, ok/up, not followed, reported as skipped) and the
/// unreadable locked/, also reported as skipped. vsftpd answers LIST of an unreadable folder with success and no
/// entries: nothing to report for locked/.
fn assert_tree_download(case: &str, dir: &std::path::Path, res: CmdResult<()>) {
    let err = res.unwrap_err();
    assert!(
        err.contains("skipped")
            && err.contains(r#"\"rel\":\"self\""#)
            && err.contains(r#"\"rel\":\"ok/up\""#),
        "{case}: {err}"
    );
    assert_eq!(err.contains("locked"), case != "vsftpd", "{case}: {err}");
    assert_eq!(
        std::fs::read_to_string(dir.join("ok/a.txt")).unwrap(),
        "ok\n",
        "{case}"
    );
    assert!(!dir.join("locked/s.txt").exists(), "{case}");
}

/// Edge-case names round trip over SFTP (OpenSSH, Dropbear): list, single download, folder download; a folder
/// with 5000 entries lists in reasonable time; a folder download stops at a symlink loop and skips what it cannot read.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn lab_sftp_edge_case_files() {
    let Some(base) = external() else {
        return;
    };
    let mut servers = vec![("openssh", base.host.clone(), base.port)];
    if let Some((host, port)) = lab_addr("XAXA_E2E_DROPBEAR") {
        servers.push(("dropbear", host, port));
    }
    let src = local_temp();
    write_edge_files(&src);
    for (case, host, port) in servers {
        let b = Backend {
            host,
            port,
            ..external().unwrap()
        };
        forget_port(port);
        let conn = connect_ok(&key_req(&b, &base.key, None)).await;
        let s = Sftp(conn.clone());
        let dir = s.temp_dir().await;
        for n in edge_names() {
            s.upload(
                &src.join(&n),
                &format!("{dir}/{n}"),
                &format!("edge-up-{case}"),
            )
            .await
            .unwrap_or_else(|e| panic!("{case}: upload {n:?}: {e}"));
        }
        let mut listed = s.names(&dir).await;
        let mut expected = edge_names();
        listed.sort();
        expected.sort();
        assert_eq!(listed, expected, "{case}");
        let one = local_temp();
        for n in edge_names() {
            s.download(
                &format!("{dir}/{n}"),
                &one.join(&n),
                &format!("edge-down-{case}"),
            )
            .await
            .unwrap_or_else(|e| panic!("{case}: download {n:?}: {e}"));
            assert_eq!(
                std::fs::read_to_string(one.join(&n)).unwrap(),
                edge_content(&n),
                "{case}: {n:?}"
            );
        }
        let all = local_temp().join("all");
        let res = s.download(&dir, &all, &format!("edge-dir-{case}")).await;
        assert_edge_download(case, &all, res);
        s.remove(&dir, true).await.unwrap();

        let home = s.home().await;
        let started = std::time::Instant::now();
        assert_eq!(
            s.list(&format!("{home}/edge/many")).await.unwrap().len(),
            5000,
            "{case}"
        );
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "{case}: {:?}",
            started.elapsed()
        );

        let tree = local_temp().join("tree");
        let res = tokio::time::timeout(
            WAIT,
            s.download(
                &format!("{home}/edge/tree"),
                &tree,
                &format!("edge-tree-{case}"),
            ),
        )
        .await
        .unwrap_or_else(|_| panic!("{case}: folder download with a symlink loop hangs"));
        assert_tree_download(case, &tree, res);
        disconnect(&conn).await;
    }
}

/// The same over plain FTP on ProFTPD (MLSD) and vsftpd (LIST only).
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn lab_ftp_edge_case_files() {
    let servers: Vec<_> = [("proftpd", "XAXA_E2E_FTP"), ("vsftpd", "XAXA_E2E_VSFTPD")]
        .into_iter()
        .filter_map(|(case, var)| lab_addr(var).map(|a| (case, a)))
        .collect();
    // Without the lab (e.g. on Windows, where some of these names are not valid local file names) there is nothing to test
    if servers.is_empty() {
        return;
    }
    let src = local_temp();
    write_edge_files(&src);
    for (case, (host, port)) in servers {
        let conn = ftp_open(&host, port, Protocol::Ftp).await.unwrap();
        let home = ftp::ftp_home(app().state(), conn.clone()).await.unwrap();
        let home = home.trim_end_matches('/');
        let dir = format!("{home}/xaxa-e2e-{}", uuid::Uuid::new_v4().simple());
        ftp::ftp_mkdir(app().state(), conn.clone(), dir.clone())
            .await
            .unwrap();
        for n in edge_names() {
            let local = src.join(&n).to_string_lossy().into_owned();
            let id = format!("edge-up-{case}");
            ftp::ftp_upload(
                app().clone(),
                app().state(),
                conn.clone(),
                local,
                format!("{dir}/{n}"),
                id,
                false,
                None,
                None,
            )
            .await
            .unwrap_or_else(|e| panic!("{case}: upload {n:?}: {e}"));
        }
        let mut listed: Vec<String> = ftp_entries(&conn, &dir)
            .await
            .into_iter()
            .map(|e| e.0)
            .collect();
        let mut expected = edge_names();
        listed.sort();
        expected.sort();
        assert_eq!(listed, expected, "{case}");
        let one = local_temp();
        for n in edge_names() {
            let local = one.join(&n).to_string_lossy().into_owned();
            let id = format!("edge-down-{case}");
            ftp::ftp_download(
                app().clone(),
                app().state(),
                conn.clone(),
                format!("{dir}/{n}"),
                local,
                id,
                false,
                None,
                None,
            )
            .await
            .unwrap_or_else(|e| panic!("{case}: download {n:?}: {e}"));
            assert_eq!(
                std::fs::read_to_string(one.join(&n)).unwrap(),
                edge_content(&n),
                "{case}: {n:?}"
            );
        }
        let all = local_temp().join("all");
        let local = all.to_string_lossy().into_owned();
        let res = ftp::ftp_download(
            app().clone(),
            app().state(),
            conn.clone(),
            dir.clone(),
            local,
            format!("edge-dir-{case}"),
            false,
            None,
            None,
        )
        .await;
        assert_edge_download(case, &all, res);
        // A recursive delete skips backslash names (a path separator on Windows servers): delete that one by itself.
        ftp::ftp_remove(
            app().clone(),
            app().state(),
            conn.clone(),
            format!("{dir}/back\\slash"),
            false,
            None,
        )
        .await
        .unwrap();
        ftp::ftp_remove(
            app().clone(),
            app().state(),
            conn.clone(),
            dir.clone(),
            true,
            None,
        )
        .await
        .unwrap();

        let started = std::time::Instant::now();
        assert_eq!(
            ftp_entries(&conn, &format!("{home}/edge/many")).await.len(),
            5000,
            "{case}"
        );
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "{case}: {:?}",
            started.elapsed()
        );

        let tree = local_temp().join("tree");
        let local = tree.to_string_lossy().into_owned();
        let res = tokio::time::timeout(
            WAIT,
            ftp::ftp_download(
                app().clone(),
                app().state(),
                conn.clone(),
                format!("{home}/edge/tree"),
                local,
                format!("edge-tree-{case}"),
                false,
                None,
                None,
            ),
        )
        .await
        .unwrap_or_else(|_| panic!("{case}: folder download with a symlink loop hangs"));
        assert_tree_download(case, &tree, res);
        ftp::ftp_disconnect(app().state(), conn).await.unwrap();
    }
}

async fn ftp_open_as(
    host: &str,
    port: u16,
    protocol: Protocol,
    username: &str,
    password: &str,
) -> CmdResult<String> {
    let request = serde_json::from_value(json!({
        "host": host, "port": port, "protocol": protocol, "username": username,
        "secret": password, "saveSecret": false,
    }))
    .unwrap();
    ftp::ftp_connect(app().clone(), app().state(), request).await
}

fn cert_untrusted_prompt(err: &str, case: &str) -> serde_json::Value {
    let json = err
        .strip_prefix("err.ftp.certUntrusted|")
        .unwrap_or_else(|| panic!("{case}: not a certificate prompt: {err}"));
    serde_json::from_str(json).unwrap()
}

/// D5: real FTPS data-connection certificate verification against pyftpdlib lab servers.
/// The good server uses one certificate for control and data; the bad-data server presents a
/// different certificate on data connections only. An unpinned or changed pin is refused, the
/// pinned control certificate works, wrong credentials fail, and the bad data certificate is
/// refused even while the control certificate is pinned.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn lab_ftps_data_connection_certificate() {
    let good = lab_addr("XAXA_E2E_FTPS_DATA");
    let bad = lab_addr("XAXA_E2E_FTPS_BAD_DATA");
    if good.is_none() && bad.is_none() {
        return;
    }
    let user = std::env::var("XAXA_E2E_FTPS_USER").unwrap_or_else(|_| USER.into());
    let password = std::env::var("XAXA_E2E_FTPS_PASSWORD").unwrap_or_else(|_| PASSWORD.into());

    if let Some((host, port)) = good {
        let case = "ftps good";
        // Unpinned: refused with the prompt details.
        let err = ftp_open_as(&host, port, Protocol::Ftpes, &user, &password)
            .await
            .unwrap_err();
        let prompt = cert_untrusted_prompt(&err, case);
        assert_eq!(prompt["previous"], "", "{case}: {prompt}");
        let fingerprint = prompt["fingerprint"].as_str().unwrap().to_string();
        // A different pin is reported as a changed certificate.
        let other = ["00"; 32].join(":");
        ftp::ftp_trust_cert(host.clone(), port, other.clone())
            .await
            .unwrap();
        let err = ftp_open_as(&host, port, Protocol::Ftpes, &user, &password)
            .await
            .unwrap_err();
        let changed = cert_untrusted_prompt(&err, case);
        assert_eq!(changed["previous"], other.as_str(), "{case}: {changed}");
        assert_eq!(changed["fingerprint"], fingerprint.as_str(), "{case}");
        // Pin the real control certificate; wrong password still fails.
        ftp::ftp_trust_cert(host.clone(), port, fingerprint)
            .await
            .unwrap();
        let wrong = ftp_open_as(&host, port, Protocol::Ftpes, &user, "wrong-password").await;
        assert!(
            wrong.as_ref().is_err_and(|e| {
                e.starts_with("err.ftp.auth") || e.starts_with("err.ftp.notLoggedIn")
            }),
            "{case}: wrong password: {wrong:?}"
        );
        // Pinned certificate: full file operations over FTPES data connections work.
        let conn = ftp_open_as(&host, port, Protocol::Ftpes, &user, &password)
            .await
            .unwrap();
        let home = ftp::ftp_home(app().state(), conn.clone()).await.unwrap();
        let dir = format!(
            "{}/xaxa-e2e-{}",
            home.trim_end_matches('/'),
            uuid::Uuid::new_v4().simple()
        );
        ftp::ftp_mkdir(app().state(), conn.clone(), dir.clone())
            .await
            .unwrap();
        let local = tempfile::tempdir().unwrap();
        let src = local.path().join("cert-data.bin");
        let data: Vec<u8> = (0..200_000u32).map(|i| (i * 13 % 251) as u8).collect();
        std::fs::write(&src, &data).unwrap();
        let remote = format!("{dir}/a.bin");
        ftp::ftp_upload(
            app().clone(),
            app().state(),
            conn.clone(),
            src.to_string_lossy().into_owned(),
            remote.clone(),
            "ftps-cert-up".into(),
            false,
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            ftp_entries(&conn, &dir).await,
            [("a.bin".to_string(), data.len() as u64)]
        );
        let dest = local.path().join("down.bin");
        ftp::ftp_download(
            app().clone(),
            app().state(),
            conn.clone(),
            remote.clone(),
            dest.to_string_lossy().into_owned(),
            "ftps-cert-down".into(),
            false,
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            std::fs::read(&dest).unwrap(),
            data,
            "{case}: download content"
        );
        ftp::ftp_remove(
            app().clone(),
            app().state(),
            conn.clone(),
            remote,
            false,
            None,
        )
        .await
        .unwrap();
        ftp::ftp_remove(app().clone(), app().state(), conn.clone(), dir, false, None)
            .await
            .unwrap();
        ftp::ftp_disconnect(app().state(), conn).await.unwrap();
    }

    if let Some((host, port)) = bad {
        let case = "ftps bad data cert";
        // Control certificate is untrusted until pinned; pinning it lets the control login succeed.
        let err = ftp_open_as(&host, port, Protocol::Ftpes, &user, &password)
            .await
            .unwrap_err();
        let prompt = cert_untrusted_prompt(&err, case);
        let control_fp = prompt["fingerprint"].as_str().unwrap().to_string();
        ftp::ftp_trust_cert(host.clone(), port, control_fp)
            .await
            .unwrap();
        let conn = ftp_open_as(&host, port, Protocol::Ftpes, &user, &password)
            .await
            .unwrap_or_else(|e| panic!("{case}: control connection must work once pinned: {e}"));
        assert_eq!(
            ftp::ftp_home(app().state(), conn.clone()).await.unwrap(),
            "/",
            "{case}: control TLS + login work"
        );
        // The data connection uses a different self-signed cert: it must be refused.
        let res =
            tokio::time::timeout(WAIT, ftp::ftp_list(app().state(), conn.clone(), "/".into()))
                .await
                .expect("bad data certificate must not hang");
        let err = res.expect_err("a different data-connection certificate must be refused");
        assert!(
            err.contains("invalid peer certificate") || err.contains("UnknownIssuer"),
            "{case}: unexpected data-connection error: {err}"
        );
        ftp::ftp_disconnect(app().state(), conn).await.unwrap();
    }
}

/// A server that takes a data connection only with the control connection's TLS session (ProFTPD's default). A TLS 1.3
/// session runs out of tickets after a few uploads: the first refusal switches the server to TLS 1.2, where the
/// transfer (resumed like the queue does after a lost connection) and everything after it goes through.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn lab_ftpes_required_session_reuse() {
    let Some((host, port)) = lab_addr("XAXA_E2E_FTPES_REUSE") else {
        return;
    };
    let conn = match ftp_open(&host, port, Protocol::Ftpes).await {
        Ok(conn) => conn,
        Err(e) => {
            let prompt = cert_untrusted_prompt(&e, "reuse");
            let fingerprint = prompt["fingerprint"].as_str().unwrap().to_string();
            ftp::ftp_trust_cert(host.clone(), port, fingerprint)
                .await
                .unwrap();
            ftp_open(&host, port, Protocol::Ftpes).await.unwrap()
        }
    };
    let files = 40;
    let local = tempfile::tempdir().unwrap();
    let source = local.path().join("many");
    std::fs::create_dir(&source).unwrap();
    for i in 0..files {
        std::fs::write(source.join(format!("f{i:02}")), vec![i as u8; 5000 + i]).unwrap();
    }
    for (round, parallel) in [None, Some(4)].into_iter().enumerate() {
        let dir = format!("/home/xaxa/reuse-{}", uuid::Uuid::new_v4().simple());
        let upload = async |resume| {
            ftp::ftp_upload(
                app().clone(),
                app().state(),
                conn.clone(),
                source.to_string_lossy().into_owned(),
                dir.clone(),
                format!("reuse-up-{round}"),
                resume,
                None,
                parallel,
            )
            .await
        };
        let first = upload(false).await;
        if let Err(e) = first {
            assert!(
                round == 0 && e.starts_with("err.ftp.connectionLost|"),
                "{e}"
            );
            upload(true).await.unwrap();
        }
        let listed = ftp_entries(&conn, &dir).await;
        assert_eq!(listed.len(), files, "{listed:?}");
        let back = local.path().join(format!("back{round}"));
        ftp::ftp_download(
            app().clone(),
            app().state(),
            conn.clone(),
            dir.clone(),
            back.to_string_lossy().into_owned(),
            format!("reuse-down-{round}"),
            false,
            None,
            parallel,
        )
        .await
        .unwrap();
        for i in 0..files {
            let name = format!("f{i:02}");
            let (sent, got) = (source.join(&name), back.join(&name));
            assert_eq!(std::fs::read(sent).unwrap(), std::fs::read(got).unwrap());
        }
        ftp::ftp_remove(app().clone(), app().state(), conn.clone(), dir, true, None)
            .await
            .unwrap();
    }
    ftp::ftp_disconnect(app().state(), conn).await.unwrap();
}
