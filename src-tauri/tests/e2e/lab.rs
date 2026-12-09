//! Real servers of the protocol lab (src-tauri/tests/docker/lab.sh): FTP, FTPES and implicit FTPS (ProFTPD with a
//! self-signed certificate), Telnet (busybox telnetd), a serial port (socat pty pair), a second OpenSSH as
//! ProxyJump host and X11 forwarding through OpenSSH. Each test returns early when its variable is not set:
//! XAXA_E2E_FTP (plain + FTPES), XAXA_E2E_FTPS, XAXA_E2E_TELNET, XAXA_E2E_SERIAL + XAXA_E2E_SERIAL_PEER,
//! XAXA_E2E_JUMP (with XAXA_E2E_SSH). `lab.sh env` prints them all.

use super::*;
use crate::profiles::Protocol;
use crate::{serial, telnet};

fn lab_addr(var: &str) -> Option<(String, u16)> {
    let v = std::env::var(var).ok()?;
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

async fn ftp_open(
    host: &str,
    port: u16,
    protocol: Protocol,
    accept_invalid_certs: bool,
) -> CmdResult<String> {
    let request = serde_json::from_value(json!({
        "host": host, "port": port, "protocol": protocol, "username": USER,
        "secret": PASSWORD, "saveSecret": false, "acceptInvalidCerts": accept_invalid_certs,
    }))
    .unwrap();
    ftp::ftp_connect(app().clone(), app().state(), request).await
}

async fn ftp_entries(conn: &str, path: &str) -> Vec<(String, u64)> {
    let list = ftp::ftp_list(app().state(), conn.into(), path.into()).await;
    list.unwrap().into_iter().map(|e| (e.name, e.size)).collect()
}

/// Connect (self-signed certificate refused unless accepted), list, upload, download, rename, delete and a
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
            if tls {
                let refused = ftp_open(host, *port, *protocol, false).await;
                assert!(
                    refused.as_ref().is_err_and(|e| e.starts_with("err.ftp.tls")),
                    "{case}: self-signed certificate must be refused: {refused:?}"
                );
            }
            let conn = ftp_open(host, *port, *protocol, tls).await.unwrap();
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
            )
            .await;
            assert!(
                denied.as_ref().is_err_and(|e| e.starts_with("err.ftp.denied")),
                "{case}: {denied:?}"
            );

            ftp::ftp_remove(app().state(), conn.clone(), b, false)
                .await
                .unwrap();
            assert!(ftp_entries(&conn, &dir).await.is_empty(), "{case}");
            ftp::ftp_remove(app().state(), conn.clone(), dir.clone(), false)
                .await
                .unwrap();
            let names = ftp_entries(&conn, &home).await;
            assert!(!names.iter().any(|(n, _)| dir.ends_with(n.as_str())), "{case}");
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
    let id = telnet::telnet_open(app().clone(), host, port, 80, 24, channel, None)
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

/// Serial port: bytes written by the app arrive at the other end of the pty pair, and back.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn lab_serial_write_and_read() {
    let (Ok(port), Ok(peer)) = (
        std::env::var("XAXA_E2E_SERIAL"),
        std::env::var("XAXA_E2E_SERIAL_PEER"),
    ) else {
        return;
    };
    let (channel, out) = collected();
    let id = serial::serial_open(
        app().clone(),
        app().state(),
        port,
        115_200,
        serial::SerialSettings::default(),
        channel,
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
