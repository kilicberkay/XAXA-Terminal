//! Real-server protocol e2e tests against the Docker lab (`tests/docker/lab.sh up`):
//! RDP (FreeRDP shadow over TLS with PAM auth), VNC (x11vnc password auth), S3 (MinIO),
//! WebDAV (rclone) and the S3 throttle error path. Each test returns early when its env variable
//! is not set, so CI without Docker still passes. `lab.sh env` prints the variables.
//!
//! Every protocol checks: real content (frames / listing / file operations), wrong credentials,
//! a TCP proxy cutting the connection, clean disconnect, and (on Linux) threads and fds returning
//! to their baseline (`/proc/self/status`, `/proc/self/fd`).

use super::*;
use crate::s3::{S3ConnectRequest, S3ConnectResult};
use crate::webdav::{WebDavConnectRequest, WebDavConnectResult};
use crate::{rdp, s3, sftp, vnc, webdav};
use std::hash::{Hash, Hasher};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

// ---------- shared helpers ----------

/// `lab.sh env` sets this: a missing lab variable then fails the test instead of passing silently.
fn require_lab() -> bool {
    std::env::var("XAXA_E2E_REQUIRE").is_ok_and(|v| v == "1")
}

fn env_addr(var: &str) -> Option<(String, u16)> {
    let Some(v) = std::env::var(var).ok() else {
        if require_lab() {
            panic!("{var} is required when XAXA_E2E_REQUIRE=1");
        }
        return None;
    };
    let (host, port) = v.rsplit_once(':').expect("host:port");
    Some((host.into(), port.parse().expect("port")))
}

fn env_url(var: &str) -> Option<(String, u16)> {
    let Some(v) = std::env::var(var).ok() else {
        if require_lab() {
            panic!("{var} is required when XAXA_E2E_REQUIRE=1");
        }
        return None;
    };
    let parsed = url::Url::parse(&v)
        .ok()
        .and_then(|url| Some((url.host_str()?.to_string(), url.port_or_known_default()?)));
    if parsed.is_none() && require_lab() {
        panic!("{var} is not a valid URL: {v:?}");
    }
    parsed
}

/// (endpoint, access key, secret, bucket) of the S3 lab.
fn s3_env() -> Option<(String, String, String, String)> {
    let Some(endpoint) = std::env::var("XAXA_E2E_S3").ok() else {
        if require_lab() {
            panic!("XAXA_E2E_S3 is required when XAXA_E2E_REQUIRE=1");
        }
        return None;
    };
    Some((
        endpoint,
        std::env::var("XAXA_E2E_S3_ACCESS").unwrap_or_else(|_| "xaxa-e2e".into()),
        std::env::var("XAXA_E2E_S3_SECRET").unwrap_or_else(|_| "xaxa-e2e-secret".into()),
        std::env::var("XAXA_E2E_S3_BUCKET").unwrap_or_else(|_| "xaxa-e2e".into()),
    ))
}

fn join_remote(root: &str, tail: &str) -> String {
    format!(
        "{}/{}",
        root.trim_end_matches('/'),
        tail.trim_start_matches('/')
    )
}

#[cfg(target_os = "linux")]
fn resource_counts() -> (usize, usize) {
    let status = std::fs::read_to_string("/proc/self/status").unwrap();
    let threads = status
        .lines()
        .find_map(|l| l.strip_prefix("Threads:"))
        .and_then(|v| v.trim().parse().ok())
        .unwrap();
    let fds = std::fs::read_dir("/proc/self/fd").unwrap().count();
    (threads, fds)
}

#[cfg(not(target_os = "linux"))]
fn resource_counts() -> (usize, usize) {
    (0, 0)
}

/// Waits until threads and fds are no higher than `baseline` (Linux; no-op elsewhere).
async fn wait_resources_back(case: &str, baseline: (usize, usize)) {
    #[cfg(target_os = "linux")]
    {
        let start = Instant::now();
        loop {
            let now = resource_counts();
            if now.0 <= baseline.0 && now.1 <= baseline.1 {
                return;
            }
            assert!(
                start.elapsed() < Duration::from_secs(20),
                "{case}: threads/fds did not return to baseline: {baseline:?} -> {now:?}"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (case, baseline);
    }
}

/// FreeRDP 3 allocates process-global codec/decoder worker threads and eventfds the first time a
/// session decodes frames; wait until that one-time setup has settled (and cleanup threads are gone)
/// before taking the resource baseline. No-op outside Linux.
async fn wait_rdp_settled() {
    #[cfg(target_os = "linux")]
    {
        let start = Instant::now();
        let mut last = resource_counts();
        loop {
            let rdp_threads = std::fs::read_dir("/proc/self/task")
                .map(|dir| {
                    dir.flatten().any(|e| {
                        std::fs::read_to_string(e.path().join("comm"))
                            .is_ok_and(|name| name.trim().starts_with("xaxa-rdp"))
                    })
                })
                .unwrap_or(false);
            tokio::time::sleep(Duration::from_millis(200)).await;
            let now = resource_counts();
            if !rdp_threads && now == last {
                return;
            }
            assert!(
                start.elapsed() < Duration::from_secs(15),
                "RDP cleanup did not settle: {last:?} -> {now:?}"
            );
            last = now;
        }
    }
}

// ---------- binary frames (VNC and RDP share the RGBA rect format) ----------

#[derive(Clone, Debug)]
struct FrameSummary {
    non_uniform: bool,
    max_x: u32,
    max_y: u32,
    hash: u64,
}

#[derive(Default)]
struct FrameStats {
    total: usize,
    pixel_frames: usize,
    invalid: usize,
    non_uniform: bool,
    hashes: Vec<u64>,
    max_x: u32,
    max_y: u32,
}

#[derive(Clone, Default)]
struct FrameLog(Arc<Mutex<FrameStats>>);

impl FrameLog {
    fn channel() -> (Channel<InvokeResponseBody>, FrameLog) {
        let log = FrameLog::default();
        let sink = log.clone();
        let channel = Channel::new(move |body| {
            if let InvokeResponseBody::Raw(bytes) = body {
                // Frames packed into one message (vnc.rs OP_PACK), each after its length.
                if bytes[0] == 10 {
                    let mut rest = &bytes[1..];
                    while let Some((len, tail)) = rest.split_first_chunk::<4>() {
                        let (frame, tail) = tail.split_at(u32::from_le_bytes(*len) as usize);
                        sink.push(frame.to_vec());
                        rest = tail;
                    }
                } else {
                    sink.push(bytes);
                }
            }
            Ok(())
        });
        (channel, log)
    }

    fn push(&self, frame: Vec<u8>) {
        let summary = summarize_frame(&frame);
        let mut stats = self.0.lock().unwrap();
        stats.total += 1;
        match summary {
            Some(s) => {
                stats.pixel_frames += 1;
                stats.non_uniform |= s.non_uniform;
                stats.max_x = stats.max_x.max(s.max_x);
                stats.max_y = stats.max_y.max(s.max_y);
                if stats.hashes.len() < 64 && !stats.hashes.contains(&s.hash) {
                    stats.hashes.push(s.hash);
                }
            }
            None if matches!(frame.first(), Some(1 | 5 | 6 | 7)) => stats.invalid += 1,
            None => {}
        }
    }

    fn snapshot(&self) -> (usize, usize, usize, usize, bool, u32, u32) {
        let s = self.0.lock().unwrap();
        (
            s.total,
            s.pixel_frames,
            s.invalid,
            s.hashes.len(),
            s.non_uniform,
            s.max_x,
            s.max_y,
        )
    }
}

fn hash_bytes(data: &[u8]) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    data.hash(&mut hasher);
    hasher.finish()
}

/// Parses the backend's binary frame channel format (`[1, x, y, w, h, RGBA...]` or batched copies
/// without the leading op byte) and summarizes the pixel content.
fn summarize_frame(frame: &[u8]) -> Option<FrameSummary> {
    let mut non_uniform = false;
    let mut first_color: Option<u32> = None;
    let mut max_x = 0u32;
    let mut max_y = 0u32;
    let mut check_rect = |x: u16, y: u16, w: u16, h: u16, rgba: &[u8]| -> bool {
        let expected = usize::from(w) * usize::from(h) * 4;
        if w == 0 || h == 0 || rgba.len() != expected {
            return false;
        }
        max_x = max_x.max(u32::from(x) + u32::from(w));
        max_y = max_y.max(u32::from(y) + u32::from(h));
        if !non_uniform {
            for px in rgba.as_chunks::<4>().0 {
                let rgb = u32::from(px[0]) << 16 | u32::from(px[1]) << 8 | u32::from(px[2]);
                match first_color {
                    None => first_color = Some(rgb),
                    Some(first) if first != rgb => {
                        non_uniform = true;
                        break;
                    }
                    Some(_) => {}
                }
            }
        }
        true
    };
    match frame.first().copied()? {
        1 => {
            if frame.len() < 10 {
                return None;
            }
            let x = u16::from_le_bytes([frame[1], frame[2]]);
            let y = u16::from_le_bytes([frame[3], frame[4]]);
            let w = u16::from_le_bytes([frame[5], frame[6]]);
            let h = u16::from_le_bytes([frame[7], frame[8]]);
            if !check_rect(x, y, w, h, &frame[9..]) {
                return None;
            }
        }
        5 => {
            if frame.len() < 3 {
                return None;
            }
            let count = u16::from_le_bytes([frame[1], frame[2]]) as usize;
            let mut at = 3usize;
            for _ in 0..count {
                let hdr = frame.get(at..at + 8)?;
                let x = u16::from_le_bytes([hdr[0], hdr[1]]);
                let y = u16::from_le_bytes([hdr[2], hdr[3]]);
                let w = u16::from_le_bytes([hdr[4], hdr[5]]);
                let h = u16::from_le_bytes([hdr[6], hdr[7]]);
                let len = usize::from(w).checked_mul(usize::from(h))?.checked_mul(4)?;
                let end = at.checked_add(8)?.checked_add(len)?;
                let rgba = frame.get(at + 8..end)?;
                if !check_rect(x, y, w, h, rgba) {
                    return None;
                }
                at = end;
            }
            if at != frame.len() {
                return None;
            }
        }
        6 | 7 => {
            if frame.len() < 9 {
                return None;
            }
            let x = u16::from_le_bytes([frame[1], frame[2]]);
            let y = u16::from_le_bytes([frame[3], frame[4]]);
            let w = u16::from_le_bytes([frame[5], frame[6]]);
            let h = u16::from_le_bytes([frame[7], frame[8]]);
            if w == 0 || h == 0 {
                return None;
            }
            let luma_len = usize::from(w) * usize::from(h);
            let chroma_len = if frame[0] == 6 {
                usize::from(w / 2) * usize::from(h / 2) * 2
            } else {
                luma_len * 2
            };
            if frame.len() != 9 + luma_len + chroma_len {
                return None;
            }
            max_x = u32::from(x) + u32::from(w);
            max_y = u32::from(y) + u32::from(h);
            let luma = &frame[9..9 + luma_len];
            if let Some(&first) = luma.first() {
                non_uniform = luma.iter().any(|&v| v != first);
            }
        }
        _ => return None,
    }
    Some(FrameSummary {
        non_uniform,
        max_x,
        max_y,
        hash: hash_bytes(frame),
    })
}

async fn wait_for_live_frames(log: &FrameLog, width: u16, height: u16, case: &str) {
    let start = Instant::now();
    loop {
        let (total, pixel_frames, invalid, unique, non_uniform, max_x, max_y) = log.snapshot();
        if pixel_frames >= 2 && unique >= 2 && non_uniform && invalid == 0 {
            assert!(
                max_x <= u32::from(width) && max_y <= u32::from(height),
                "{case}: frame outside {width}x{height}: max ({max_x},{max_y})"
            );
            return;
        }
        assert!(
            start.elapsed() < Duration::from_secs(20),
            "{case}: no live non-empty frames: total={total} pixel_frames={pixel_frames} unique={unique} non_uniform={non_uniform} invalid={invalid} max=({max_x},{max_y})"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

// ---------- VNC ----------

async fn vnc_try(
    host: &str,
    port: u16,
    password: &str,
) -> (CmdResult<vnc::VncConnectResult>, FrameLog) {
    let (channel, log) = FrameLog::channel();
    let req: vnc::VncConnectRequest = serde_json::from_value(json!({
        "host": host, "port": port, "secret": password, "saveSecret": false,
    }))
    .unwrap();
    let res = vnc::vnc_connect(
        app().clone(),
        app().state::<vnc::VncManager>(),
        app().state::<crate::ssh::SshState>(),
        req,
        channel,
    )
    .await;
    (res, log)
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn lab_vnc_connect_frames_wrong_password_cut_and_cleanup() {
    let Some((host, port)) = env_addr("XAXA_E2E_VNC") else {
        return;
    };
    let password =
        std::env::var("XAXA_E2E_VNC_PASSWORD").unwrap_or_else(|_| "test-password".into());

    // Wrong password is refused with an authentication error.
    let (bad, _) = vnc_try(&host, port, "wrong-password").await;
    assert!(
        matches!(bad, Ok(vnc::VncConnectResult::AuthFailed { .. }) | Err(_)),
        "wrong VNC password must fail: {bad:?}"
    );

    let baseline = resource_counts();
    let (res, log) = vnc_try(&host, port, &password).await;
    let Ok(vnc::VncConnectResult::Connected {
        conn_id,
        width,
        height,
        ..
    }) = res
    else {
        panic!("VNC connect failed: {res:?}");
    };
    assert!(width > 0 && height > 0);
    wait_for_live_frames(&log, width, height, "vnc").await;
    vnc::vnc_pointer(app().state(), conn_id.clone(), 10, 10, 0).unwrap();
    vnc::vnc_set_view_only(app().state(), conn_id.clone(), true).unwrap();
    vnc::vnc_disconnect(app().clone(), app().state(), conn_id.clone())
        .await
        .unwrap();
    assert!(
        vnc::vnc_pointer(app().state(), conn_id.clone(), 0, 0, 0).is_err(),
        "disconnected VNC session must be removed"
    );
    wait_resources_back("vnc disconnect", baseline).await;

    // A server connection cut is noticed promptly: the session is removed and vnc-closed is emitted.
    let (events_listener, events) = collect("vnc-closed").await;
    let cut_baseline = resource_counts();
    let proxy = Proxy::start((host.clone(), port)).await;
    let (res, log) = vnc_try("127.0.0.1", proxy.port, &password).await;
    let Ok(vnc::VncConnectResult::Connected { conn_id, .. }) = res else {
        panic!("VNC connect through proxy failed: {res:?}");
    };
    wait_for_live_frames(&log, width, height, "vnc via proxy").await;
    drop(proxy);
    let closed = tokio::time::timeout(WAIT, wait_event(&events, "connId", &conn_id))
        .await
        .expect("vnc-closed event after server cut");
    assert_eq!(closed["connId"], conn_id.as_str());
    assert!(
        closed.get("reason").is_some_and(|r| !r.is_null()),
        "cut should report a reason: {closed}"
    );
    assert!(
        vnc::vnc_pointer(app().state(), conn_id.clone(), 0, 0, 0).is_err(),
        "cut VNC session must be removed"
    );
    app().unlisten(events_listener);
    wait_resources_back("vnc cut", cut_baseline).await;
}

/// The next frame is asked for as soon as one starts to arrive, so a distant server does not wait a round trip for it.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn vnc_asks_for_the_next_frame_while_one_arrives() {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (mut s, _) = listener.accept().await.unwrap();
        s.write_all(b"RFB 003.008\n").await.unwrap();
        s.read_exact(&mut [0u8; 12]).await.unwrap();
        s.write_all(&[1, 1]).await.unwrap();
        s.read_u8().await.unwrap();
        s.write_u32(0).await.unwrap();
        s.read_u8().await.unwrap();
        let mut init = vec![0u8; 24];
        init[..4].copy_from_slice(&[0, 64, 0, 48]);
        s.write_all(&init).await.unwrap();
        let mut seen = Vec::new();
        let mut until = async |s: &mut tokio::net::TcpStream, want: [u8; 10]| {
            while !seen.ends_with(&want) {
                seen.push(s.read_u8().await.unwrap());
            }
        };
        until(&mut s, [3, 0, 0, 0, 0, 0, 0, 64, 0, 48]).await;
        // One raw 1x1 rect, of which only the header is sent for now.
        s.write_all(&[0, 0, 0, 1]).await.unwrap();
        until(&mut s, [3, 1, 0, 0, 0, 0, 0, 64, 0, 48]).await;
        s.write_all(&[0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 2, 3, 4])
            .await
            .unwrap();
        // Not a second time once the frame is in.
        let mut rest = [0u8; 64];
        let more = tokio::time::timeout(Duration::from_millis(300), s.read(&mut rest)).await;
        assert!(more.is_err(), "{more:?} {rest:?}");
        s
    });
    let (channel, _log) = FrameLog::channel();
    let req =
        serde_json::from_value(json!({ "host": "127.0.0.1", "port": port, "saveSecret": false }));
    let res = vnc::vnc_connect(
        app().clone(),
        app().state::<vnc::VncManager>(),
        app().state::<crate::ssh::SshState>(),
        req.unwrap(),
        channel,
    )
    .await;
    let Ok(vnc::VncConnectResult::Connected { conn_id, .. }) = res else {
        panic!("VNC connect failed: {res:?}");
    };
    let _socket = tokio::time::timeout(WAIT, server)
        .await
        .expect("a request before the frame is complete")
        .unwrap();
    vnc::vnc_disconnect(app().clone(), app().state(), conn_id)
        .await
        .unwrap();
}

/// The first picture of a connection that finishes while the vault is locked is dropped: it is asked for after unlocking.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn vnc_connected_while_locked_asks_for_the_picture_after_unlocking() {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (mut s, _) = listener.accept().await.unwrap();
        s.write_all(b"RFB 003.008\n").await.unwrap();
        s.read_exact(&mut [0u8; 12]).await.unwrap();
        s.write_all(&[1, 1]).await.unwrap();
        s.read_u8().await.unwrap();
        s.write_u32(0).await.unwrap();
        s.read_u8().await.unwrap();
        let mut init = vec![0u8; 24];
        init[..4].copy_from_slice(&[0, 64, 0, 48]);
        s.write_all(&init).await.unwrap();
        // One full request when it connects, one after unlocking
        for _ in 0..2 {
            let mut seen = Vec::new();
            while !seen.ends_with(&[3, 0, 0, 0, 0, 0, 0, 64, 0, 48]) {
                seen.push(s.read_u8().await.unwrap());
            }
        }
        s
    });
    let (channel, _log) = FrameLog::channel();
    let req =
        serde_json::from_value(json!({ "host": "127.0.0.1", "port": port, "saveSecret": false }));
    app();
    crate::vault::vault_lock().await.unwrap();
    let res = vnc::vnc_connect(
        app().clone(),
        app().state::<vnc::VncManager>(),
        app().state::<crate::ssh::SshState>(),
        req.unwrap(),
        channel,
    )
    .await;
    crate::vault::vault_unlock(MASTER.into()).await.unwrap();
    let Ok(vnc::VncConnectResult::Connected { conn_id, .. }) = res else {
        panic!("VNC connect failed: {res:?}");
    };
    vnc::vnc_set_output_visible(app().state(), conn_id.clone(), true).unwrap();
    let _socket = tokio::time::timeout(Duration::from_secs(5), server)
        .await
        .expect("a full request after unlocking")
        .unwrap();
    vnc::vnc_disconnect(app().clone(), app().state(), conn_id)
        .await
        .unwrap();
}

/// A fence is answered in order, and a clipboard over the limit is skipped instead of ending the session.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn vnc_answers_fences_and_survives_a_huge_clipboard() {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (mut s, _) = listener.accept().await.unwrap();
        s.write_all(b"RFB 003.008\n").await.unwrap();
        s.read_exact(&mut [0u8; 12]).await.unwrap();
        s.write_all(&[1, 1]).await.unwrap();
        assert_eq!(s.read_u8().await.unwrap(), 1);
        s.write_u32(0).await.unwrap();
        s.read_u8().await.unwrap();
        let mut init = vec![0u8; 24];
        init[..4].copy_from_slice(&[0, 64, 0, 48]);
        s.write_all(&init).await.unwrap();
        // 3 MiB as plain ServerCutText, then as an extended clipboard message.
        let len = 3 * 1024 * 1024;
        for wire_len in [len, -len] {
            s.write_all(&[3, 0, 0, 0]).await.unwrap();
            s.write_i32(wire_len).await.unwrap();
            s.write_all(&vec![b'x'; len as usize]).await.unwrap();
        }
        // Fence with Request | BlockBefore | SyncNext and a 3-byte payload.
        s.write_all(&[248, 0, 0, 0, 0x80, 0, 0, 5, 3, 7, 8, 9])
            .await
            .unwrap();
        let mut seen = Vec::new();
        let want = [248, 0, 0, 0, 0, 0, 0, 1, 3, 7, 8, 9];
        while !seen.windows(want.len()).any(|w| w == want) {
            seen.push(s.read_u8().await.unwrap());
        }
        s
    });
    let (channel, _log) = FrameLog::channel();
    let req: vnc::VncConnectRequest =
        serde_json::from_value(json!({ "host": "127.0.0.1", "port": port, "saveSecret": false }))
            .unwrap();
    let res = vnc::vnc_connect(
        app().clone(),
        app().state::<vnc::VncManager>(),
        app().state::<crate::ssh::SshState>(),
        req,
        channel,
    )
    .await;
    let Ok(vnc::VncConnectResult::Connected { conn_id, .. }) = res else {
        panic!("VNC connect failed: {res:?}");
    };
    let _socket = tokio::time::timeout(WAIT, server)
        .await
        .expect("fence reply after the skipped clipboards")
        .unwrap();
    vnc::vnc_pointer(app().state(), conn_id.clone(), 1, 1, 0).unwrap();
    vnc::vnc_disconnect(app().clone(), app().state(), conn_id)
        .await
        .unwrap();
}

// ---------- RDP ----------

async fn rdp_try(
    host: &str,
    port: u16,
    username: &str,
    password: &str,
) -> (CmdResult<rdp::RdpConnectResult>, FrameLog) {
    let (channel, log) = FrameLog::channel();
    let req: rdp::RdpConnectRequest = serde_json::from_value(json!({
        "host": host, "port": port, "username": username, "secret": password,
        "saveSecret": false, "width": 800, "height": 600, "security": "tls",
        "audio": false, "microphone": false, "clipboard": false,
    }))
    .unwrap();
    let res = rdp::rdp_connect(
        app().clone(),
        app().state::<rdp::RdpManager>(),
        app().state::<crate::ssh::SshState>(),
        req,
        channel,
    )
    .await;
    (res, log)
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn lab_rdp_connect_frames_wrong_password_cut_and_cleanup() {
    let Some((host, port)) = env_addr("XAXA_E2E_RDP") else {
        return;
    };
    let username = std::env::var("XAXA_E2E_RDP_USER").unwrap_or_else(|_| USER.into());
    let password = std::env::var("XAXA_E2E_RDP_PASSWORD").unwrap_or_else(|_| PASSWORD.into());

    // Self-signed certificate: refused until its fingerprint is pinned; a wrong pin reports a change.
    let (unpinned, _) = rdp_try(&host, port, &username, &password).await;
    let Ok(rdp::RdpConnectResult::CertUntrusted {
        host: prompt_host,
        port: prompt_port,
        fingerprint,
        reason,
        previous,
    }) = unpinned
    else {
        panic!("RDP server certificate should be untrusted first: {unpinned:?}");
    };
    assert_eq!((prompt_host.as_str(), prompt_port), (host.as_str(), port));
    assert_eq!(reason, "unknownCa");
    assert_eq!(previous, "");
    let other_pin = ["00"; 32].join(":");
    rdp::rdp_trust_cert(host.clone(), port, other_pin.clone())
        .await
        .unwrap();
    let (changed, _) = rdp_try(&host, port, &username, &password).await;
    assert!(
        matches!(
            &changed,
            Ok(rdp::RdpConnectResult::CertUntrusted { fingerprint: f, previous: p, .. })
                if f == &fingerprint && p == &other_pin
        ),
        "changed/unpinned certificate prompt: {changed:?}"
    );
    rdp::rdp_trust_cert(host.clone(), port, fingerprint.clone())
        .await
        .unwrap();

    // Wrong password: IronRDP reports AuthFailed/Err; FreeRDP shadow checks credentials after the
    // capabilities exchange, so an engine can briefly report Connected before rdp-closed with a
    // reason arrives and no frames are delivered. Either way the session must end on its own.
    let (wrong_listener, wrong_events) = collect("rdp-closed").await;
    let (wrong, wrong_log) = rdp_try(&host, port, &username, "wrong-password").await;
    match wrong {
        Ok(rdp::RdpConnectResult::AuthFailed { .. }) | Err(_) => {}
        Ok(rdp::RdpConnectResult::Connected { conn_id, .. }) => {
            let closed = tokio::time::timeout(WAIT, wait_event(&wrong_events, "connId", &conn_id))
                .await
                .expect("wrong-password session must be closed by the server");
            assert_eq!(closed["connId"], conn_id.as_str());
            assert!(
                closed.get("reason").is_some_and(|r| !r.is_null()),
                "wrong-password close should report a reason: {closed}"
            );
            assert_eq!(
                wrong_log.snapshot().1,
                0,
                "wrong-password session must not deliver frames"
            );
            assert!(
                rdp::rdp_pointer(app().state(), conn_id.clone(), 0, 0, 0, 0, None).is_err(),
                "wrong-password session must be removed"
            );
        }
        other => panic!("wrong RDP password must fail: {other:?}"),
    }
    app().unlisten(wrong_listener);

    tokio::time::sleep(Duration::from_millis(1500)).await;
    // Warm up the process once: the embedded FreeRDP 3 engine initializes global decoder worker
    // threads/eventfds while decoding the first frames. After that, a session must return to baseline.
    let (res, log) = rdp_try(&host, port, &username, &password).await;
    let Ok(rdp::RdpConnectResult::Connected {
        conn_id,
        width,
        height,
        ..
    }) = res
    else {
        panic!("RDP warm-up connect failed: {res:?}");
    };
    wait_for_live_frames(&log, width, height, "rdp warm-up").await;
    rdp::rdp_disconnect(app().clone(), app().state(), conn_id)
        .await
        .unwrap();
    wait_rdp_settled().await;

    let baseline = resource_counts();
    let (res, log) = rdp_try(&host, port, &username, &password).await;
    let Ok(rdp::RdpConnectResult::Connected {
        conn_id,
        width,
        height,
        ..
    }) = res
    else {
        panic!("RDP connect failed: {res:?}");
    };
    assert!(width > 0 && height > 0);
    wait_for_live_frames(&log, width, height, "rdp").await;
    // A hidden tab gets no frames of the moving picture; showing it again resumes them.
    rdp::rdp_set_output_visible(app().state(), conn_id.clone(), false).unwrap();
    tokio::time::sleep(Duration::from_secs(1)).await;
    let hidden = log.snapshot().1;
    tokio::time::sleep(Duration::from_secs(2)).await;
    let late = log.snapshot().1 - hidden;
    assert!(late <= 1, "{late} frames while hidden");
    rdp::rdp_set_output_visible(app().state(), conn_id.clone(), true).unwrap();
    let shown = Instant::now();
    while log.snapshot().1 < hidden + late + 5 {
        assert!(shown.elapsed() < WAIT, "no frames after showing the tab");
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    rdp::rdp_pointer(app().state(), conn_id.clone(), 10, 10, 0, 0, None).unwrap();
    rdp::rdp_set_view_only(app().state(), conn_id.clone(), true).unwrap();
    rdp::rdp_disconnect(app().clone(), app().state(), conn_id.clone())
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert!(
        rdp::rdp_pointer(app().state(), conn_id.clone(), 0, 0, 0, 0, None).is_err(),
        "disconnected RDP session must be removed"
    );
    wait_resources_back("rdp disconnect", baseline).await;

    // Server cut through a TCP proxy: rdp-closed arrives without hanging and the session is gone.
    let (events_listener, events) = collect("rdp-closed").await;
    let cut_baseline = resource_counts();
    let proxy = Proxy::start((host.clone(), port)).await;
    let (res, _) = rdp_try("127.0.0.1", proxy.port, &username, &password).await;
    let Ok(rdp::RdpConnectResult::CertUntrusted { fingerprint, .. }) = res else {
        panic!("RDP through proxy should first ask for its certificate: {res:?}");
    };
    rdp::rdp_trust_cert("127.0.0.1".into(), proxy.port, fingerprint)
        .await
        .unwrap();
    let (res, log) = rdp_try("127.0.0.1", proxy.port, &username, &password).await;
    let Ok(rdp::RdpConnectResult::Connected { conn_id, .. }) = res else {
        panic!("RDP connect through proxy failed: {res:?}");
    };
    wait_for_live_frames(&log, width, height, "rdp via proxy").await;
    drop(proxy);
    let closed = tokio::time::timeout(WAIT, wait_event(&events, "connId", &conn_id))
        .await
        .expect("rdp-closed event after server cut");
    assert_eq!(closed["connId"], conn_id.as_str());
    assert!(
        closed.get("reason").is_some_and(|r| !r.is_null()),
        "cut should report a reason: {closed}"
    );
    assert!(
        rdp::rdp_pointer(app().state(), conn_id.clone(), 0, 0, 0, 0, None).is_err(),
        "cut RDP session must be removed"
    );
    app().unlisten(events_listener);
    wait_resources_back("rdp cut", cut_baseline).await;
}

// ---------- S3 ----------

async fn s3_try_connect(
    endpoint: &str,
    bucket: Option<&str>,
    access: &str,
    secret: &str,
) -> CmdResult<S3ConnectResult> {
    let req: S3ConnectRequest = serde_json::from_value(json!({
        "endpoint": endpoint, "region": "us-east-1", "accessKey": access,
        "credentialsProfile": null, "bucket": bucket, "pathStyle": true,
        "profileId": null, "secret": secret, "saveSecret": false,
    }))
    .unwrap();
    s3::s3_connect(app().clone(), app().state::<s3::S3Manager>(), req).await
}

async fn s3_connected(endpoint: &str, bucket: &str, access: &str, secret: &str) -> String {
    match s3_try_connect(endpoint, Some(bucket), access, secret).await {
        Ok(S3ConnectResult::Connected { conn_id }) => conn_id,
        other => panic!("S3 connect failed: {other:?}"),
    }
}

async fn s3_names(conn_id: &str, path: &str) -> Vec<String> {
    s3::s3_list(app().state(), conn_id.into(), path.into())
        .await
        .unwrap()
        .into_iter()
        .map(|e| e.name)
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn lab_s3_file_operations_wrong_credentials_cut_and_cleanup() {
    let Some((endpoint, access, secret, bucket)) = s3_env() else {
        return;
    };

    // Wrong secret: the connect verification fails with AuthFailed.
    let bad = s3_try_connect(&endpoint, Some(&bucket), &access, "wrong-secret")
        .await
        .unwrap();
    assert!(
        matches!(bad, S3ConnectResult::AuthFailed { ref message } if !message.is_empty()),
        "wrong S3 secret must fail auth: {bad:?}"
    );

    let baseline = resource_counts();
    let conn = s3_connected(&endpoint, &bucket, &access, &secret).await;
    let home = s3::s3_home(app().state(), conn.clone()).await.unwrap();
    assert_eq!(home, format!("/{bucket}"));

    let root = format!("/{bucket}/xaxa-e2e-{}", uuid::Uuid::new_v4().simple());
    let nested = join_remote(&root, "alt klasör #%");
    s3::s3_mkdir(app().state(), conn.clone(), root.clone())
        .await
        .unwrap();
    s3::s3_mkdir(app().state(), conn.clone(), nested.clone())
        .await
        .unwrap();

    // Text write/read with unicode; overwrite and read back.
    let text_path = join_remote(&root, "Türkçe not.txt");
    s3::s3_write_text(
        app().state(),
        conn.clone(),
        text_path.clone(),
        "merhaba şğü\nikinci satır".into(),
    )
    .await
    .unwrap();
    assert_eq!(
        s3::s3_read_text(app().state(), conn.clone(), text_path.clone())
            .await
            .unwrap(),
        "merhaba şğü\nikinci satır"
    );
    s3::s3_write_text(
        app().state(),
        conn.clone(),
        text_path.clone(),
        "yeni içerik".into(),
    )
    .await
    .unwrap();
    assert_eq!(
        s3::s3_read_text(app().state(), conn.clone(), text_path.clone())
            .await
            .unwrap(),
        "yeni içerik"
    );
    let mut root_names = s3_names(&conn, &root).await;
    root_names.sort();
    assert_eq!(
        root_names,
        ["Türkçe not.txt".to_string(), "alt klasör #%".to_string()]
    );

    // Upload/download a binary file and list its size.
    let local = tempfile::tempdir().unwrap();
    let data = pattern(300_000, 7);
    let src = local.path().join("kaynak veri.bin");
    std::fs::write(&src, &data).unwrap();
    let remote_bin = join_remote(&nested, "veri dosyası %20.bin");
    s3::s3_upload(
        app().clone(),
        app().state(),
        app().state(),
        conn.clone(),
        src.to_string_lossy().into_owned(),
        remote_bin.clone(),
        format!("s3-up-{}", uuid::Uuid::new_v4()),
        None,
    )
    .await
    .unwrap();
    let listed = s3::s3_list(app().state(), conn.clone(), nested.clone())
        .await
        .unwrap();
    let entry = listed
        .iter()
        .find(|e| e.name == "veri dosyası %20.bin")
        .expect("uploaded object in listing");
    assert_eq!(entry.size, data.len() as u64);
    assert_eq!(entry.kind, crate::types::EntryKind::File);
    let dest = local.path().join("indirilen.bin");
    s3::s3_download(
        app().clone(),
        app().state(),
        app().state(),
        conn.clone(),
        remote_bin.clone(),
        dest.to_string_lossy().into_owned(),
        format!("s3-down-{}", uuid::Uuid::new_v4()),
    )
    .await
    .unwrap();
    assert_eq!(std::fs::read(&dest).unwrap(), data);

    // Rename a file and a folder; the old paths disappear.
    let renamed_bin = join_remote(&nested, "yeniden.bin");
    s3::s3_rename(
        app().clone(),
        app().state(),
        conn.clone(),
        remote_bin.clone(),
        renamed_bin.clone(),
        false,
        None,
    )
    .await
    .unwrap();
    assert_eq!(s3_names(&conn, &nested).await, ["yeniden.bin"]);
    let renamed_text = join_remote(&root, "taşındı.txt");
    s3::s3_rename(
        app().clone(),
        app().state(),
        conn.clone(),
        text_path.clone(),
        renamed_text.clone(),
        false,
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        s3::s3_read_text(app().state(), conn.clone(), renamed_text.clone())
            .await
            .unwrap(),
        "yeni içerik"
    );
    let old = s3::s3_read_text(app().state(), conn.clone(), text_path).await;
    assert!(
        old.unwrap_err().starts_with("err.ftp.unavailable"),
        "old key after rename must be missing"
    );

    let folder_src = join_remote(&root, "klasör kaynak");
    let folder_dst = join_remote(&root, "klasör hedef");
    s3::s3_mkdir(app().state(), conn.clone(), folder_src.clone())
        .await
        .unwrap();
    let folder_file = join_remote(&folder_src, "içerik.txt");
    s3::s3_write_text(
        app().state(),
        conn.clone(),
        folder_file.clone(),
        "klasör içi".into(),
    )
    .await
    .unwrap();
    s3::s3_rename(
        app().clone(),
        app().state(),
        conn.clone(),
        folder_src.clone(),
        folder_dst.clone(),
        true,
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        s3::s3_read_text(
            app().state(),
            conn.clone(),
            join_remote(&folder_dst, "içerik.txt")
        )
        .await
        .unwrap(),
        "klasör içi"
    );
    assert!(
        s3::s3_read_text(app().state(), conn.clone(), folder_file)
            .await
            .is_err()
    );

    // Delete a file and folders recursively, then remove the test root.
    s3::s3_delete(
        app().clone(),
        app().state(),
        conn.clone(),
        renamed_bin,
        false,
        None,
    )
    .await
    .unwrap();
    assert!(
        s3::s3_list(app().state(), conn.clone(), nested.clone())
            .await
            .unwrap()
            .is_empty()
    );
    s3::s3_delete(
        app().clone(),
        app().state(),
        conn.clone(),
        nested,
        true,
        None,
    )
    .await
    .unwrap();
    s3::s3_delete(
        app().clone(),
        app().state(),
        conn.clone(),
        folder_dst,
        true,
        None,
    )
    .await
    .unwrap();
    s3::s3_delete(
        app().clone(),
        app().state(),
        conn.clone(),
        renamed_text,
        false,
        None,
    )
    .await
    .unwrap();
    s3::s3_delete(
        app().clone(),
        app().state(),
        conn.clone(),
        root.clone(),
        true,
        None,
    )
    .await
    .unwrap();
    let root_name = root.rsplit('/').next().unwrap().to_string();
    assert!(
        !s3_names(&conn, &format!("/{bucket}"))
            .await
            .iter()
            .any(|n| n == &root_name),
        "test root cleaned up"
    );
    s3::s3_disconnect(app().clone(), app().state(), conn.clone())
        .await
        .unwrap();
    assert!(s3::s3_home(app().state(), conn).await.is_err());
    wait_resources_back("s3 disconnect", baseline).await;

    // A server cut (proxy dropped) is reported as a connection error instead of hanging.
    let cut_baseline = resource_counts();
    let proxy = Proxy::start(env_url("XAXA_E2E_S3").unwrap()).await;
    let endpoint_proxy = format!("http://127.0.0.1:{}", proxy.port);
    let conn = s3_connected(&endpoint_proxy, &bucket, &access, &secret).await;
    let _ = s3::s3_list(app().state(), conn.clone(), home.clone())
        .await
        .unwrap();
    drop(proxy);
    let result = tokio::time::timeout(WAIT, s3::s3_list(app().state(), conn.clone(), home.clone()))
        .await
        .expect("S3 after server cut must not hang");
    let err = result.unwrap_err();
    assert!(
        err.starts_with("err.http.connection") || err.starts_with("err.ftp.busy"),
        "cut S3 error: {err}"
    );
    s3::s3_disconnect(app().clone(), app().state(), conn)
        .await
        .unwrap();
    wait_resources_back("s3 cut", cut_baseline).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn lab_s3_pagination_and_folder_delete() {
    let Some((endpoint, access, secret, bucket)) = s3_env() else {
        return;
    };
    let conn = s3_connected(&endpoint, &bucket, &access, &secret).await;
    // Keep the key prefix short: a 1000-entry CommonPrefixes page must fit the 64 KiB test-build
    // LISTING_LIMIT.
    let tag = uuid::Uuid::new_v4().simple().to_string();
    let root = format!("/{bucket}/p{}", &tag[..4]);
    s3::s3_mkdir(app().state(), conn.clone(), root.clone())
        .await
        .unwrap();
    // More than MinIO's 1000-key ListObjectsV2 page. Folder markers (keys ending in `/`) keep each
    // page small enough for the 64 KiB LISTING_LIMIT of the test build while still exercising real
    // MinIO continuation tokens across two pages.
    const COUNT: usize = 1005;
    for i in 0..COUNT {
        s3::s3_mkdir(
            app().state(),
            conn.clone(),
            join_remote(&root, &format!("k{i:04}")),
        )
        .await
        .unwrap_or_else(|e| panic!("mkdir k{i:04}: {e}"));
    }
    let entries = s3::s3_list(app().state(), conn.clone(), root.clone())
        .await
        .unwrap();
    assert_eq!(
        entries.len(),
        COUNT,
        "listing must follow continuation tokens"
    );
    let got: std::collections::HashSet<_> = entries.into_iter().map(|e| e.name).collect();
    for i in [0usize, 1, 999, 1000, COUNT - 1] {
        assert!(
            got.contains(&format!("k{i:04}")),
            "missing k{i:04} in paginated listing"
        );
    }
    for i in 0..COUNT {
        s3::s3_delete(
            app().clone(),
            app().state(),
            conn.clone(),
            join_remote(&root, &format!("k{i:04}")),
            true,
            None,
        )
        .await
        .unwrap_or_else(|e| panic!("delete k{i:04}: {e}"));
    }
    assert!(
        s3::s3_list(app().state(), conn.clone(), root.clone())
            .await
            .unwrap()
            .is_empty()
    );
    s3::s3_delete(app().clone(), app().state(), conn.clone(), root, true, None)
        .await
        .unwrap();
    s3::s3_disconnect(app().clone(), app().state(), conn)
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn lab_s3_multipart_upload_and_download() {
    let Some((endpoint, access, secret, bucket)) = s3_env() else {
        return;
    };
    let conn = s3_connected(&endpoint, &bucket, &access, &secret).await;
    let root = format!("/{bucket}/xaxa-e2e-mp-{}", uuid::Uuid::new_v4().simple());
    s3::s3_mkdir(app().state(), conn.clone(), root.clone())
        .await
        .unwrap();
    // s3.rs switches to multipart above FILE_PART (16 MiB).
    const SIZE: u64 = 64 * 1024 * 1024 + 1;
    let local = tempfile::tempdir().unwrap();
    let src = local.path().join("large.bin");
    let file = std::fs::File::create(&src).unwrap();
    file.set_len(SIZE).unwrap();
    drop(file);
    let remote = join_remote(&root, "large.bin");
    s3::s3_upload(
        app().clone(),
        app().state(),
        app().state(),
        conn.clone(),
        src.to_string_lossy().into_owned(),
        remote.clone(),
        format!("s3-mp-up-{}", uuid::Uuid::new_v4()),
        None,
    )
    .await
    .unwrap();
    let listed = s3::s3_list(app().state(), conn.clone(), root.clone())
        .await
        .unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].size, SIZE);
    // A multipart object's ETag has a "-<parts>" suffix, unlike a single-PUT MD5.
    let etag = s3::test_object_etag(app().state::<s3::S3Manager>().inner(), &conn, &remote)
        .await
        .unwrap();
    assert!(
        etag.contains('-'),
        "a 64 MiB + 1 upload must use S3 multipart (ETag {etag})"
    );
    let dest = local.path().join("large-down.bin");
    s3::s3_download(
        app().clone(),
        app().state(),
        app().state(),
        conn.clone(),
        remote,
        dest.to_string_lossy().into_owned(),
        format!("s3-mp-down-{}", uuid::Uuid::new_v4()),
    )
    .await
    .unwrap();
    assert_eq!(std::fs::metadata(&dest).unwrap().len(), SIZE);
    // Sparse source is all zero; verify the downloaded content in chunks.
    {
        use std::io::Read;
        let mut f = std::fs::File::open(&dest).unwrap();
        let mut buf = vec![0u8; 1024 * 1024];
        let mut total = 0u64;
        loop {
            let n = f.read(&mut buf).unwrap();
            if n == 0 {
                break;
            }
            assert!(buf[..n].iter().all(|&b| b == 0), "corrupt multipart data");
            total += n as u64;
        }
        assert_eq!(total, SIZE);
    }
    s3::s3_delete(app().clone(), app().state(), conn.clone(), root, true, None)
        .await
        .unwrap();
    s3::s3_disconnect(app().clone(), app().state(), conn)
        .await
        .unwrap();
}

/// Replaced by the editor, by a small and by a multipart upload, an object keeps its class and its tags.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn lab_s3_replacing_keeps_class_and_tags_and_odd_keys_can_be_deleted() {
    use reqwest::Method;
    let Some((endpoint, access, secret, bucket)) = s3_env() else {
        return;
    };
    let conn = s3_connected(&endpoint, &bucket, &access, &secret).await;
    let root = format!("/{bucket}/xaxa-e2e-keep-{}", uuid::Uuid::new_v4().simple());
    let path = format!("{root}/a.txt");
    let request = async |method, path: &str, query: &[(&str, &str)], headers: &[(&str, &str)]| {
        let state = app().state::<s3::S3Manager>();
        s3::test_request(state.inner(), &conn, method, path, query, headers).await
    };
    let own = [
        ("x-amz-storage-class", "REDUCED_REDUNDANCY"),
        ("x-amz-tagging", "team=a%2Bb%20c%3D%2F%40%3A&stage="),
    ];
    assert_eq!(request(Method::PUT, &path, &[], &own).await.0, 200);
    let local = tempfile::tempdir().unwrap();
    for size in [None, Some(5), Some(17 * 1024 * 1024)] {
        if let Some(size) = size {
            let file = local.path().join("a.txt");
            std::fs::write(&file, vec![b'x'; size]).unwrap();
            s3::s3_upload(
                app().clone(),
                app().state(),
                app().state(),
                conn.clone(),
                file.to_string_lossy().into_owned(),
                path.clone(),
                format!("s3-keep-{}", uuid::Uuid::new_v4()),
                None,
            )
            .await
            .unwrap();
        } else {
            s3::s3_write_text(app().state(), conn.clone(), path.clone(), "new".into())
                .await
                .unwrap();
        }
        let (_, head, _) = request(Method::HEAD, &path, &[], &[]).await;
        assert_eq!(head["content-length"], *size.unwrap_or(3).to_string());
        assert_eq!(
            head["x-amz-storage-class"], "REDUCED_REDUNDANCY",
            "{size:?}"
        );
        let (_, _, tags) = request(Method::GET, &path, &[("tagging", "")], &[]).await;
        for tag in [
            "<Key>team</Key><Value>a+b c=/@:</Value>",
            "<Key>stage</Key><Value></Value>",
        ] {
            assert!(tags.contains(tag), "{size:?}: {tags}");
        }
    }
    // XML 1.0, and so a batch delete, cannot name this one.
    let odd = format!("{root}/odd\u{1}key");
    assert_eq!(request(Method::PUT, &odd, &[], &[]).await.0, 200);
    s3::s3_delete(app().clone(), app().state(), conn.clone(), root, true, None)
        .await
        .unwrap();
    for path in [&path, &odd] {
        assert_eq!(request(Method::HEAD, path, &[], &[]).await.0, 404);
    }
    s3::s3_disconnect(app().clone(), app().state(), conn)
        .await
        .unwrap();
}

/// In-test S3-compatible HTTP stub: accepts the connect verification, then answers `status`
/// (429/503) to every request so the client's retry/busy-error path is exercised.
struct StubS3 {
    port: u16,
    hits: Arc<AtomicUsize>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for StubS3 {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl StubS3 {
    async fn start(status: u16) -> StubS3 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let count = hits.clone();
        let task = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let count = count.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut tmp = [0u8; 4096];
                    loop {
                        let n = match sock.read(&mut tmp).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => n,
                        };
                        buf.extend_from_slice(&tmp[..n]);
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            let _head = &buf[..pos];
                            let attempt = count.fetch_add(1, Ordering::SeqCst);
                            let (code, reason, body) = if attempt == 0 {
                                (
                                    200,
                                    "OK",
                                    "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>",
                                )
                            } else if status == 429 {
                                (429, "Too Many Requests", "")
                            } else {
                                (503, "Service Unavailable", "")
                            };
                            let reply = format!(
                                "HTTP/1.1 {code} {reason}\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                body.len()
                            );
                            let _ = sock.write_all(reply.as_bytes()).await;
                            return;
                        }
                    }
                });
            }
        });
        StubS3 { port, hits, task }
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn lab_s3_throttle_429_503_returns_busy_error() {
    // Uses its own in-process HTTP stub; it needs no external S3 lab environment.
    for status in [429u16, 503] {
        let stub = StubS3::start(status).await;
        let endpoint = format!("http://127.0.0.1:{}", stub.port);
        let conn = s3_connected(&endpoint, "xaxa-e2e", "access", "secret").await;
        let err = tokio::time::timeout(
            WAIT,
            s3::s3_list(app().state(), conn.clone(), "/xaxa-e2e/".into()),
        )
        .await
        .expect("s3_list retry timed out")
        .unwrap_err();
        assert!(
            err.starts_with("err.ftp.busy"),
            "HTTP {status} must map to busy: {err}"
        );
        // 1 connect verification + 3 retries + final attempt.
        assert_eq!(stub.hits.load(Ordering::SeqCst), 5);
        s3::s3_disconnect(app().clone(), app().state(), conn)
            .await
            .unwrap();
    }
}

/// Heavy nightly-only S3 scenario (set `XAXA_E2E_S3_STRESS=1`): 150 000 folder markers in one
/// folder must fail pagination with `err.ftp.tooManyEntries` instead of returning a partial listing,
/// and a recursive delete must refuse without touching the folder. Markers (keys ending in `/`)
/// keep each 1000-entry CommonPrefixes page inside the 64 KiB test-build LISTING_LIMIT and are
/// seeded through the real `s3_mkdir` command; cleanup uses rclone because the app cap is exactly
/// what is being tested.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn lab_s3_stress_150k_objects() {
    if std::env::var("XAXA_E2E_S3_STRESS").as_deref() != Ok("1") {
        return;
    }
    let Some((endpoint, access, secret, bucket)) = s3_env() else {
        return;
    };
    let conn = s3_connected(&endpoint, &bucket, &access, &secret).await;
    let tag = uuid::Uuid::new_v4().simple().to_string();
    // Keep the prefix short so every 1000-entry CommonPrefixes page stays under 64 KiB.
    let key_root = format!("s{}", &tag[..3]);
    let remote_root = format!("/{bucket}/{key_root}");
    const COUNT: usize = 150_000;
    {
        use futures_util::{StreamExt, stream};
        let jobs = stream::iter(0..COUNT).map(|i| {
            let app = app().clone();
            let conn = conn.clone();
            let path = join_remote(&remote_root, &format!("k{i:05x}"));
            async move { s3::s3_mkdir(app.state(), conn, path).await }
        });
        let mut jobs = Box::pin(jobs.buffer_unordered(32));
        let mut done = 0usize;
        while let Some(res) = jobs.next().await {
            res.unwrap_or_else(|e| panic!("mkdir #{done} failed: {e}"));
            done += 1;
        }
        assert_eq!(done, COUNT);
    }
    let list = s3::s3_list(app().state(), conn.clone(), remote_root.clone()).await;
    assert!(
        list.as_ref()
            .is_err_and(|e| e.starts_with("err.ftp.tooManyEntries")),
        "150k-object listing must fail with tooManyEntries: {:?}",
        list.map(|l| l.len())
    );
    let delete = s3::s3_delete(
        app().clone(),
        app().state(),
        conn.clone(),
        remote_root.clone(),
        true,
        None,
    )
    .await;
    assert!(
        delete.as_ref().is_err_and(|e| {
            e.starts_with("err.ftp.tooManyEntries") || e.starts_with("err.sftp.tooBig")
        }),
        "folder delete above the page cap must refuse: {delete:?}"
    );
    // Still over the cap: the refused delete removed nothing.
    let list = s3::s3_list(app().state(), conn.clone(), remote_root.clone()).await;
    assert!(
        list.as_ref()
            .is_err_and(|e| e.starts_with("err.ftp.tooManyEntries")),
        "refused delete must leave the folder untouched: {:?}",
        list.map(|l| l.len())
    );
    let mut cmd = std::process::Command::new("docker");
    cmd.args([
        "run",
        "--rm",
        "--network",
        "host",
        "-e",
        "RCLONE_CONFIG_S3_TYPE=s3",
        "-e",
        "RCLONE_CONFIG_S3_PROVIDER=Minio",
        "-e",
        &format!("RCLONE_CONFIG_S3_ACCESS_KEY_ID={access}"),
        "-e",
        &format!("RCLONE_CONFIG_S3_SECRET_ACCESS_KEY={secret}"),
        "-e",
        &format!("RCLONE_CONFIG_S3_ENDPOINT={endpoint}"),
        "-e",
        "RCLONE_CONFIG_S3_FORCE_PATH_STYLE=true",
        "rclone/rclone:1.71.2",
        "purge",
        &format!("s3:{bucket}/{key_root}"),
    ]);
    let out = cmd
        .output()
        .expect("run rclone purge for S3 stress cleanup");
    // rclone deletes the 150k child markers but cannot delete the root directory marker itself
    // (it tries the empty key and MinIO rejects it); remove that one marker through the app.
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        out.status.success() || stderr.contains("unsupported characters"),
        "rclone purge failed: {stderr}"
    );
    s3::s3_delete(
        app().clone(),
        app().state(),
        conn.clone(),
        remote_root.clone(),
        true,
        None,
    )
    .await
    .expect("delete leftover stress root marker");
    assert!(
        s3::s3_list(app().state(), conn.clone(), remote_root)
            .await
            .unwrap()
            .is_empty()
    );
    s3::s3_disconnect(app().clone(), app().state(), conn)
        .await
        .unwrap();
}

// ---------- WebDAV ----------

async fn webdav_try(
    host: &str,
    port: u16,
    username: &str,
    password: &str,
) -> CmdResult<WebDavConnectResult> {
    let req: WebDavConnectRequest = serde_json::from_value(json!({
        "host": host, "port": port, "protocol": "webdav", "username": username,
        "basePath": null, "profileId": null, "secret": password, "saveSecret": false,
    }))
    .unwrap();
    webdav::webdav_connect(app().state::<webdav::WebDavManager>(), req).await
}

async fn webdav_connected(host: &str, port: u16, username: &str, password: &str) -> String {
    match webdav_try(host, port, username, password).await {
        Ok(WebDavConnectResult::Connected { conn_id }) => conn_id,
        other => panic!("WebDAV connect failed: {other:?}"),
    }
}

fn webdav_entries(listing: &webdav::DavListing) -> Vec<(String, String, u64)> {
    let v = serde_json::to_value(listing).unwrap();
    v["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| {
            (
                e["name"].as_str().unwrap().to_string(),
                e["kind"].as_str().unwrap().to_string(),
                e["size"].as_u64().unwrap(),
            )
        })
        .collect()
}

async fn webdav_names(conn_id: &str, path: &str) -> Vec<String> {
    let listing = webdav::webdav_list(app().state(), conn_id.into(), path.into())
        .await
        .unwrap();
    let mut names: Vec<_> = webdav_entries(&listing)
        .into_iter()
        .map(|(name, _, _)| name)
        .collect();
    names.sort();
    names
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn lab_webdav_file_operations_encoding_conflict_cut_and_cleanup() {
    let Some((endpoint_host, endpoint_port)) = env_url("XAXA_E2E_WEBDAV") else {
        return;
    };
    let username = std::env::var("XAXA_E2E_WEBDAV_USER").unwrap_or_else(|_| USER.into());
    let password = std::env::var("XAXA_E2E_WEBDAV_PASSWORD").unwrap_or_else(|_| PASSWORD.into());

    // Wrong credentials: PROPFIND is 401 -> AuthFailed.
    let bad = webdav_try(&endpoint_host, endpoint_port, &username, "wrong-password")
        .await
        .unwrap();
    assert!(
        matches!(bad, WebDavConnectResult::AuthFailed { ref message } if !message.is_empty()),
        "wrong WebDAV password must fail: {bad:?}"
    );

    let baseline = resource_counts();
    let conn = webdav_connected(&endpoint_host, endpoint_port, &username, &password).await;
    assert_eq!(
        webdav::webdav_home(app().state(), conn.clone())
            .await
            .unwrap(),
        "/"
    );
    let root = format!("/xaxa-e2e-{}", uuid::Uuid::new_v4().simple());
    webdav::webdav_mkdir(app().state(), conn.clone(), root.clone())
        .await
        .unwrap();

    // Text round trip with unicode/space names and content; ETag precondition if the server sends tags.
    let text_path = join_remote(&root, "Türkçe not #1.txt");
    let etag = webdav::webdav_write_text(
        app().state(),
        conn.clone(),
        text_path.clone(),
        "merhaba şğü\nikinci satır".into(),
        None,
    )
    .await
    .unwrap();
    let (text, read_etag) =
        webdav::webdav_read_text(app().state(), conn.clone(), text_path.clone())
            .await
            .unwrap();
    assert_eq!(text, "merhaba şğü\nikinci satır");
    let _ = etag;
    if let Some(tag) = read_etag {
        webdav::webdav_write_text(
            app().state(),
            conn.clone(),
            text_path.clone(),
            "güncel içerik".into(),
            Some(tag),
        )
        .await
        .unwrap();
    }

    // Space + unicode folder and a binary upload/download.
    let folder = join_remote(&root, "Boşluk %20 klasör");
    webdav::webdav_mkdir(app().state(), conn.clone(), folder.clone())
        .await
        .unwrap();
    let local = tempfile::tempdir().unwrap();
    let data = pattern(300_000, 11);
    let src = local.path().join("kaynak veri.bin");
    std::fs::write(&src, &data).unwrap();
    let remote_bin = join_remote(&folder, "veri #1 %.bin");
    webdav::webdav_upload(
        app().clone(),
        app().state(),
        conn.clone(),
        src.to_string_lossy().into_owned(),
        remote_bin.clone(),
        format!("dav-up-{}", uuid::Uuid::new_v4()),
        None,
        None,
    )
    .await
    .unwrap();
    let listed = webdav::webdav_list(app().state(), conn.clone(), folder.clone())
        .await
        .unwrap();
    let entries = webdav_entries(&listed);
    assert_eq!(
        entries,
        vec![(
            "veri #1 %.bin".to_string(),
            "file".to_string(),
            data.len() as u64
        )]
    );
    let dest = local.path().join("indirilen.bin");
    webdav::webdav_download(
        app().clone(),
        app().state(),
        app().state(),
        conn.clone(),
        remote_bin.clone(),
        dest.to_string_lossy().into_owned(),
        format!("dav-down-{}", uuid::Uuid::new_v4()),
    )
    .await
    .unwrap();
    assert_eq!(std::fs::read(&dest).unwrap(), data);
    assert_eq!(
        webdav_names(&conn, &root).await,
        [
            "Boşluk %20 klasör".to_string(),
            "Türkçe not #1.txt".to_string()
        ]
    );

    // MOVE with Overwrite: F: free target succeeds, existing target returns 412 -> err.fs.exists.
    let renamed = join_remote(&root, "Türkçe taşındı.txt");
    webdav::webdav_rename(
        app().state(),
        conn.clone(),
        text_path.clone(),
        renamed.clone(),
        false,
    )
    .await
    .unwrap();
    assert_eq!(
        webdav::webdav_read_text(app().state(), conn.clone(), renamed.clone())
            .await
            .unwrap()
            .0,
        "güncel içerik"
    );
    let conflict_target = join_remote(&root, "hedef.txt");
    webdav::webdav_write_text(
        app().state(),
        conn.clone(),
        conflict_target.clone(),
        "hedef içerik".into(),
        None,
    )
    .await
    .unwrap();
    let conflict = webdav::webdav_rename(
        app().state(),
        conn.clone(),
        renamed.clone(),
        conflict_target.clone(),
        false,
    )
    .await;
    assert_eq!(conflict, Err("err.fs.exists".into()));
    // Both source and target are unchanged after the refused MOVE.
    assert_eq!(
        webdav::webdav_read_text(app().state(), conn.clone(), renamed.clone())
            .await
            .unwrap()
            .0,
        "güncel içerik"
    );
    assert_eq!(
        webdav::webdav_read_text(app().state(), conn.clone(), conflict_target.clone())
            .await
            .unwrap()
            .0,
        "hedef içerik"
    );

    // Servers such as rclone ignore If-Match: a change made since the file was read is found all the same.
    let (_, read_etag) =
        webdav::webdav_read_text(app().state(), conn.clone(), conflict_target.clone())
            .await
            .unwrap();
    let save = |text: &str, tag: Option<String>| {
        let (conn, path, text) = (conn.clone(), conflict_target.clone(), text.to_owned());
        async move { webdav::webdav_write_text(app().state(), conn, path, text, tag).await }
    };
    let saved = save("ilk kayıt", read_etag.clone()).await.unwrap();
    save("ikinci kayıt", saved).await.unwrap();
    assert!(read_etag.is_some(), "the server sends ETags");
    assert_eq!(
        save("eski", read_etag).await,
        Err("err.editor.conflict".into())
    );

    // A cancelled upload leaves no part of the new file and does not touch the old one.
    std::fs::write(&src, pattern(8_000_000, 3)).unwrap();
    let new_file = join_remote(&root, "yarım.bin");
    for (path, etag) in [
        (new_file.clone(), Some(String::new())),
        (conflict_target.clone(), None),
    ] {
        let start = |id: &str| {
            webdav::webdav_upload(
                app().clone(),
                app().state(),
                conn.clone(),
                src.to_string_lossy().into_owned(),
                path.clone(),
                id.into(),
                etag.clone(),
                None,
            )
        };
        sftp::transfer_set_limits(app().state(), 0, 1024 * 1024).unwrap();
        let cancel = async {
            tokio::time::sleep(Duration::from_millis(1500)).await;
            sftp::transfer_cancel(app().state(), "dav-cancel".into()).unwrap();
        };
        let (result, ()) = tokio::join!(start("dav-cancel"), cancel);
        sftp::transfer_set_limits(app().state(), 0, 0).unwrap();
        assert_eq!(result, Err("err.sftp.cancelled".into()));
        let left = webdav::webdav_upload_left(
            app().state(),
            conn.clone(),
            path.clone(),
            "dav-cancel".into(),
        );
        assert_eq!(left.await, Ok(false));
        // The temporary file goes once the server has let go of it.
        for _ in 0..50 {
            let names = webdav_names(&conn, &root).await;
            if !names.iter().any(|n| n.starts_with(".xaxa-")) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        let names = webdav_names(&conn, &root).await;
        assert!(!names.iter().any(|n| n.starts_with(".xaxa-")), "{names:?}");
        assert_eq!(
            names.contains(&"yarım.bin".to_string()),
            path != new_file,
            "{names:?}"
        );
        assert_eq!(
            webdav::webdav_read_text(app().state(), conn.clone(), conflict_target.clone())
                .await
                .unwrap()
                .0,
            "ikinci kayıt"
        );
        start("dav-whole").await.unwrap();
        let back = local.path().join("geri.bin");
        webdav::webdav_download(
            app().clone(),
            app().state(),
            app().state(),
            conn.clone(),
            path.clone(),
            back.to_string_lossy().into_owned(),
            "dav-back".into(),
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(&back).unwrap(), std::fs::read(&src).unwrap());
    }

    // Folder MOVE, then delete everything.
    let folder_moved = join_remote(&root, "Boşluk taşındı");
    webdav::webdav_rename(
        app().state(),
        conn.clone(),
        folder.clone(),
        folder_moved.clone(),
        true,
    )
    .await
    .unwrap();
    assert_eq!(
        webdav_names(&conn, &folder_moved).await,
        ["veri #1 %.bin".to_string()]
    );
    assert!(
        webdav::webdav_list(app().state(), conn.clone(), folder)
            .await
            .is_err()
    );
    webdav::webdav_delete(app().state(), conn.clone(), renamed, false)
        .await
        .unwrap();
    webdav::webdav_delete(app().state(), conn.clone(), conflict_target, false)
        .await
        .unwrap();
    webdav::webdav_delete(app().state(), conn.clone(), root.clone(), true)
        .await
        .unwrap();
    let root_name = root.rsplit('/').next().unwrap().to_string();
    assert!(
        !webdav_names(&conn, "/")
            .await
            .iter()
            .any(|n| n == &root_name),
        "test folder cleaned up"
    );
    webdav::webdav_disconnect(app().clone(), app().state(), conn.clone())
        .await
        .unwrap();
    assert!(webdav::webdav_home(app().state(), conn).await.is_err());
    wait_resources_back("webdav disconnect", baseline).await;

    // Server cut: drop the proxy after a working request; the next request errors promptly.
    let cut_baseline = resource_counts();
    let proxy = Proxy::start((endpoint_host.clone(), endpoint_port)).await;
    let conn = webdav_connected("127.0.0.1", proxy.port, &username, &password).await;
    let _ = webdav::webdav_list(app().state(), conn.clone(), "/".into())
        .await
        .unwrap();
    drop(proxy);
    let result = tokio::time::timeout(
        WAIT,
        webdav::webdav_list(app().state(), conn.clone(), "/".into()),
    )
    .await
    .expect("WebDAV after server cut must not hang");
    let err = match result {
        Err(e) => e,
        Ok(_) => panic!("cut WebDAV request must fail"),
    };
    assert!(
        err.starts_with("err.http.connection"),
        "cut WebDAV error: {err}"
    );
    webdav::webdav_disconnect(app().clone(), app().state(), conn)
        .await
        .unwrap();
    wait_resources_back("webdav cut", cut_baseline).await;
}
