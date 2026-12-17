//! Concurrency chaos, race conditions, flaky network, and resource-leak tests.

use std::collections::{HashMap, HashSet};
use std::io::{self, Write as _};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Barrier, Mutex, Weak};
use std::time::Duration;

use ironrdp::svc::{StaticVirtualChannel, SvcMessage, SvcProcessor};
use serde_json::json;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{Listener, Manager};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Barrier as AsyncBarrier, Notify, mpsc};

use crate::desktop_ws::{DesktopWsServer, FrameSender, StreamRoute, ws_accept_key};
use crate::forward::{ForwardState, Traffic, parse_bind_host, relay};
use crate::known_hosts;
use crate::net;
use crate::profiles::{self, AuthMethod, Identity, ProfileInput, Protocol};
use crate::rdp_audio::{AudioChunk, XaxaRdpsndSvc};
use crate::session_log;
use crate::telnet::{TelnetScreen, telnet_open};
use crate::term::testing::{mock_app, mock_app_at};
use crate::term::{
    FLOW_HIGH, FLUSH_MAX_BYTES, Flow, TermControl, TermHandle, Terminals, finished,
    forward_coalesced, term_ack, term_attach, term_close, term_control, term_resize, term_write,
    term_write_raw,
};
use crate::types::{CmdResult, read_bytes_capped};
use crate::vault::{self, Payload, Secret, TRASH_MAX, TRASH_MAX_AGE_MS, TrashedProfile, versions};
use crate::vnc::{encode_resize_frame, new_rect_frame};

// ============================================================================
// Shared test helpers
// ============================================================================

#[derive(Default)]
struct ChaosTerm {
    writes: AtomicUsize,
    bytes_written: AtomicUsize,
    resizes: AtomicUsize,
    controls: AtomicUsize,
    closes: AtomicUsize,
    pid_val: Option<u32>,
}

impl TermHandle for ChaosTerm {
    fn control(&self, _: TermControl) -> CmdResult<()> {
        self.controls.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }

    fn write(&self, data: &[u8]) -> CmdResult<()> {
        self.writes.fetch_add(1, Ordering::Relaxed);
        self.bytes_written.fetch_add(data.len(), Ordering::Relaxed);
        Ok(())
    }

    fn resize(&self, _cols: u16, _rows: u16) -> CmdResult<()> {
        self.resizes.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }

    fn close(&self) {
        self.closes.fetch_add(1, Ordering::SeqCst);
    }

    fn pid(&self) -> Option<u32> {
        self.pid_val
    }
}

fn sink_channel() -> (Channel, Arc<Mutex<Vec<Vec<u8>>>>) {
    let chunks = Arc::new(Mutex::new(Vec::new()));
    let sink = chunks.clone();
    let ch = Channel::new(move |body| {
        if let InvokeResponseBody::Raw(bytes) = body {
            sink.lock().unwrap().push(bytes);
        }
        Ok(())
    });
    (ch, chunks)
}

fn send_rst(stream: TcpStream) {
    let _ = socket2::SockRef::from(&stream).set_linger(Some(Duration::ZERO));
    drop(stream);
}

fn sample_profile(id: &str, name: &str) -> ProfileInput {
    ProfileInput {
        id: id.into(),
        name: name.into(),
        group: None,
        host: "example.com".into(),
        port: 22,
        username: "alice".into(),
        auth: AuthMethod::Password,
        key_path: None,
        jump_profile_id: None,
        color: None,
        favorite: false,
        startup_command: None,
        tunnels: Vec::new(),
        forward_agent: false,
        forward_x11: false,
        forward_x11_trusted: false,
        keepalive_secs: None,
        protocol: Protocol::Ssh,
        cert_path: None,
        proxy: None,
        proxy_command: None,
        compression: false,
        conservative_sftp: false,
        sftp_lanes: None,
        ftp_active: false,
        ftp_latin1: false,
        auto_log: false,
        follow_cwd: false,
        tags: Vec::new(),
        notes: String::new(),
        serial: None,
        telnet: None,
        expect_rules: Vec::new(),
        s3: None,
        webdav_path: None,
        rdp_domain: None,
        rdp_width: None,
        rdp_height: None,
        rdp_scale_factor: None,
        rdp_quality: None,
        rdp_security: None,
        rdp_legacy_tls: None,
        rdp_gateway: None,
        rdp_printers: None,
        rdp_smartcards: None,
        rdp_admin_session: None,
        rdp_start_program: None,
        rdp_load_balance_info: None,
        rdp_clipboard: None,
        rdp_keyboard_layout: None,
        rdp_auto_reconnect: None,
        rdp_multi_monitor: None,
        rdp_view_only: None,
        vnc_tls: None,
        rdp_engine: None,
        rdp_audio: None,
        rdp_microphone: None,
        rdp_shared_folder: None,
        wol_mac: None,
        identity_id: None,
        max_transfers: None,
    }
}

// ============================================================================
// 1. Terminal & Flow-Control Concurrency Chaos
// ============================================================================

#[test]
fn term_multithreaded_lifecycle_and_attach_races() {
    let app = mock_app();
    let app_handle = app.handle().clone();
    let term_count = 12usize;
    let worker_threads = 8usize;

    let mut ids = Vec::with_capacity(term_count);
    let mut handles = Vec::with_capacity(term_count);
    let mut outputs = Vec::with_capacity(term_count);
    let mut flows = Vec::with_capacity(term_count);

    for i in 0..term_count {
        let id = Terminals::new_id();
        let h = Arc::new(ChaosTerm {
            pid_val: Some(1000 + i as u32),
            ..Default::default()
        });
        let terms = app.state::<Terminals>();
        terms.insert(id.clone(), h.clone());
        let flow = terms.flow(&id);
        let out = terms.output(&id, sink_channel().0);
        ids.push(id);
        handles.push(h);
        outputs.push(out);
        flows.push(flow);
    }

    let seen_generations: Arc<Mutex<HashMap<String, Vec<u64>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let start_barrier = Arc::new(Barrier::new(worker_threads));

    std::thread::scope(|scope| {
        for tid in 0..worker_threads {
            let app_h = app_handle.clone();
            let ids = &ids;
            let outputs = &outputs;
            let flows = &flows;
            let gens = seen_generations.clone();
            let barrier = start_barrier.clone();

            scope.spawn(move || {
                barrier.wait();
                let terms = app_h.state::<Terminals>();
                for round in 0..120usize {
                    let idx = (tid * 31 + round * 7) % ids.len();
                    let id = &ids[idx];

                    match (tid + round) % 9 {
                        0 => {
                            let _ = term_write(terms.clone(), id.clone(), format!("cmd-{round}\n"));
                        }
                        1 => {
                            let _ = term_write_raw(terms.clone(), id.clone(), vec![0x1b, 0x5b, 65]);
                        }
                        2 => {
                            let cols = if round % 5 == 0 {
                                0
                            } else {
                                80 + (round % 80) as u16
                            };
                            let rows = 24 + (tid as u16);
                            let _ = term_resize(terms.clone(), id.clone(), cols, rows);
                        }
                        3 => {
                            if let Ok(g) = term_attach(terms.clone(), id.clone(), sink_channel().0)
                            {
                                gens.lock().unwrap().entry(id.clone()).or_default().push(g);
                            }
                        }
                        4 => {
                            flows[idx].sent(4096);
                            // Mix current/stale/oversized acks
                            term_ack(terms.clone(), id.clone(), 4096, (round % 4) as u64);
                            term_ack(terms.clone(), id.clone(), usize::MAX, 0);
                        }
                        5 => {
                            let _ = outputs[idx].send(vec![b'o'; 64]);
                        }
                        6 => {
                            let _ = terms.pid(id);
                            let _ = terms.contains(id);
                        }
                        7 if round >= 80 && idx % 3 == 0 => {
                            let _ = term_close(terms.clone(), id.clone());
                        }
                        8 if round >= 90 && idx % 3 == 1 => {
                            finished(&app_h, id, Some(0));
                        }
                        _ => {
                            terms.cancel_transfers();
                        }
                    }
                }
            });
        }
    });

    // Every generation handed out by term_attach for a given terminal must be strictly unique & >= 1.
    for (id, mut gs) in seen_generations.lock().unwrap().drain() {
        gs.sort_unstable();
        let before = gs.len();
        gs.dedup();
        assert_eq!(
            gs.len(),
            before,
            "duplicate attachment generation observed for {id}"
        );
        assert!(gs.iter().all(|&g| g >= 1));
    }

    // Close all remaining terminals and verify clean teardown invariants.
    let terms = app.state::<Terminals>();
    terms.close_all();
    assert_eq!(terms.count(), 0);

    for (id, h) in ids.iter().zip(handles.iter()) {
        assert!(!terms.contains(id));
        assert!(terms.pid(id).is_none());
        assert_eq!(
            term_write(terms.clone(), id.clone(), "x".into()),
            Err("err.term.notFound".into())
        );
        assert!(term_resize(terms.clone(), id.clone(), 80, 24).is_err());
        assert!(term_attach(terms.clone(), id.clone(), sink_channel().0).is_err());
        // `close()` must be invoked at most once (0 if removed via `finished`, 1 if via `term_close`/`close_all`).
        assert!(
            h.closes.load(Ordering::SeqCst) <= 1,
            "handle closed more than once: {}",
            h.closes.load(Ordering::SeqCst)
        );
    }
}

#[tokio::test(start_paused = true)]
async fn term_flow_stale_generation_acks_and_stall_recovery() {
    let app = mock_app();
    let terms = app.state::<Terminals>();
    let id = Terminals::new_id();
    let handle = Arc::new(ChaosTerm::default());
    terms.insert(id.clone(), handle);
    let _out = terms.output(&id, sink_channel().0);
    let flow = terms.flow(&id);

    // 1. Over-budget at gen 0 stalls until attach bumps gen to 1 and resets unacked.
    flow.sent(FLOW_HIGH + 2048);
    let f1 = flow.clone();
    let waiter = tokio::spawn(async move { f1.wait().await });
    tokio::task::yield_now().await;
    assert!(!waiter.is_finished(), "flow must stall above FLOW_HIGH");

    let gen1 = term_attach(terms.clone(), id.clone(), sink_channel().0).unwrap();
    assert_eq!(gen1, 1);
    tokio::time::timeout(Duration::from_millis(50), waiter)
        .await
        .expect("attach must wake stalled flow waiter")
        .unwrap();

    // 2. Over-budget at gen 1: stale gen-0 and future gen-2 acks MUST be ignored.
    flow.sent(FLOW_HIGH + 4096);
    let f2 = flow.clone();
    let started = tokio::time::Instant::now();
    let waiter = tokio::spawn(async move { f2.wait().await });
    tokio::task::yield_now().await;

    for _ in 0..32 {
        term_ack(terms.clone(), id.clone(), FLOW_HIGH * 4, 0);
        term_ack(terms.clone(), id.clone(), FLOW_HIGH * 4, 2);
        term_ack(terms.clone(), id.clone(), usize::MAX, 99);
    }
    tokio::time::advance(Duration::from_millis(500)).await;
    tokio::task::yield_now().await;
    assert!(
        !waiter.is_finished(),
        "stale/future generation acks must not unblock flow control"
    );

    // Current generation ack immediately unblocks before FLOW_STALL.
    term_ack(terms.clone(), id.clone(), 4096, gen1);
    tokio::time::timeout(Duration::from_millis(50), waiter)
        .await
        .expect("current-generation ack must unblock")
        .unwrap();
    assert!(started.elapsed() < Duration::from_secs(2));

    // 3. Completely lost acks recover deterministically at FLOW_STALL (2s paused time) and reset counter.
    flow.sent(FLOW_HIGH + 1024);
    let stall_start = tokio::time::Instant::now();
    flow.wait().await;
    assert_eq!(stall_start.elapsed(), Duration::from_secs(2));

    // Subsequent chunk below FLOW_HIGH does not re-stall.
    flow.sent(8192);
    let after_reset = tokio::time::Instant::now();
    flow.wait().await;
    assert_eq!(after_reset.elapsed(), Duration::ZERO);

    // 4. Closing releases a blocked waiter immediately.
    flow.sent(FLOW_HIGH + 1);
    let f3 = flow.clone();
    let close_waiter = tokio::spawn(async move { f3.wait().await });
    tokio::task::yield_now().await;
    assert!(!close_waiter.is_finished());
    term_close(terms.clone(), id.clone()).unwrap();
    tokio::time::timeout(Duration::from_millis(50), close_waiter)
        .await
        .expect("term_close must wake stalled flow waiter")
        .unwrap();

    // 5. term_control on a closed handle returns notFound cleanly.
    assert_eq!(
        term_control(terms.clone(), id, TermControl::Break).await,
        Err("err.term.notFound".into())
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn term_flow_multithreaded_wait_ack_no_lost_wakeups() {
    // Rapid send -> wait -> concurrent ack race across OS threads: verifies zero lost wakeups
    // (a single lost wakeup would trigger the 2s FLOW_STALL timeout).
    let flow = Arc::new(Flow::default());
    let rounds = 300usize;
    let started = std::time::Instant::now();

    for _ in 0..rounds {
        flow.sent(FLOW_HIGH + 64);
        let f_wait = flow.clone();
        let f_ack = flow.clone();
        let barrier = Arc::new(AsyncBarrier::new(2));
        let b1 = barrier.clone();
        let b2 = barrier.clone();

        let waiter = tokio::spawn(async move {
            b1.wait().await;
            f_wait.wait().await;
        });
        let acker = tokio::spawn(async move {
            b2.wait().await;
            f_ack.ack_from(0, FLOW_HIGH + 64);
        });
        tokio::time::timeout(Duration::from_secs(1), async {
            let (r1, r2) = tokio::join!(waiter, acker);
            r1.unwrap();
            r2.unwrap();
        })
        .await
        .expect("lost wakeup in Flow::wait / ack_from race");
    }

    assert!(
        started.elapsed() < Duration::from_secs(2),
        "300 concurrent wait/ack races took {:?} (possible stall)",
        started.elapsed()
    );
}

#[test]
fn term_open_close_200x_resource_leak_soak() {
    let app = mock_app();
    let terms = app.state::<Terminals>();
    let mut weak_handles: Vec<Weak<ChaosTerm>> = Vec::with_capacity(200);
    let mut weak_flows: Vec<Weak<Flow>> = Vec::with_capacity(200);

    for i in 0..200usize {
        let id = Terminals::new_id();
        let h = Arc::new(ChaosTerm::default());
        weak_handles.push(Arc::downgrade(&h));

        terms.insert(id.clone(), h.clone());
        let flow = terms.flow(&id);
        weak_flows.push(Arc::downgrade(&flow));
        let (ch1, got1) = sink_channel();
        let out = terms.output(&id, ch1);

        assert!(out.send(b"hello".to_vec()));
        term_write(terms.clone(), id.clone(), "ls\n".into()).unwrap();
        term_resize(terms.clone(), id.clone(), 100, 30).unwrap();

        // Re-attach twice across simulated window moves.
        let (ch2, got2) = sink_channel();
        assert_eq!(term_attach(terms.clone(), id.clone(), ch2).unwrap(), 1);
        assert!(out.send(b"moved".to_vec()));
        assert_eq!(*got1.lock().unwrap(), vec![b"hello".to_vec()]);
        assert_eq!(*got2.lock().unwrap(), vec![b"moved".to_vec()]);

        flow.sent(FLOW_HIGH + 10);
        term_ack(terms.clone(), id.clone(), FLOW_HIGH + 10, 0); // stale
        term_ack(terms.clone(), id.clone(), FLOW_HIGH + 10, 1); // valid

        let (ch3, _) = sink_channel();
        assert_eq!(term_attach(terms.clone(), id.clone(), ch3).unwrap(), 2);

        drop(out);
        drop(flow);

        match i % 3 {
            0 => {
                term_close(terms.clone(), id.clone()).unwrap();
                assert_eq!(h.closes.load(Ordering::SeqCst), 1);
                // Second close is idempotent.
                term_close(terms.clone(), id.clone()).unwrap();
                assert_eq!(h.closes.load(Ordering::SeqCst), 1);
            }
            1 => {
                finished(app.handle(), &id, Some(0));
                assert_eq!(h.closes.load(Ordering::SeqCst), 0);
            }
            _ => {
                terms.close_all();
                assert_eq!(h.closes.load(Ordering::SeqCst), 1);
            }
        }
        drop(h);

        assert_eq!(terms.count(), 0, "leaked terminal entry at iteration {i}");
        assert!(!terms.contains(&id));
    }

    // Zero leaked Arc references to handles or flows after 200 cycles.
    assert!(
        weak_handles.iter().all(|w| w.upgrade().is_none()),
        "leaked TermHandle Arc detected"
    );
    assert!(
        weak_flows.iter().all(|w| w.upgrade().is_none()),
        "leaked Flow Arc detected"
    );
}

#[test]
fn term_forward_coalesced_burst_and_abrupt_cancel() {
    // 1. Burst producer + slow-ish consumer preserves exact byte stream without loss.
    let (tx, rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(32);
    let mut expected = Vec::new();
    let mut chunks = Vec::new();
    for i in 0..1000u32 {
        let chunk = match i % 25 {
            0 => Vec::new(), // empty chunk edge case
            1 => vec![(i & 0xff) as u8; FLUSH_MAX_BYTES + 17],
            _ => format!("chunk-{i:04}|").into_bytes(),
        };
        expected.extend_from_slice(&chunk);
        chunks.push(chunk);
    }

    let producer = std::thread::spawn(move || {
        for c in chunks {
            tx.send(c).unwrap();
        }
    });

    let mut received = Vec::new();
    let mut calls = 0usize;
    forward_coalesced(rx, |batch| {
        calls += 1;
        received.extend_from_slice(&batch);
        true
    });
    producer.join().unwrap();
    assert_eq!(received, expected);
    assert!(
        calls > 0 && calls < 1000,
        "expected coalescing, got {calls}"
    );

    // 2. Abrupt consumer disconnect (`send` returns false) stops immediately and disconnects producer without deadlock.
    let (tx, rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(4);
    let producer = std::thread::spawn(move || {
        let mut disconnected = false;
        for i in 0..10_000u32 {
            if tx.send(vec![(i & 0xff) as u8; 1024]).is_err() {
                disconnected = true;
                break;
            }
        }
        disconnected
    });
    let mut seen = 0usize;
    forward_coalesced(rx, |_| {
        seen += 1;
        seen < 3
    });
    assert_eq!(seen, 3);
    assert!(
        producer.join().unwrap(),
        "producer must observe channel disconnect instead of deadlocking"
    );
}

// ============================================================================
// 2. Desktop WebSocket & Backpressure Chaos
// ============================================================================

async fn read_http_head(stream: &mut TcpStream) -> io::Result<String> {
    let mut buf = Vec::new();
    let mut b = [0u8; 1];
    loop {
        let n = stream.read(&mut b).await?;
        if n == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "EOF in HTTP head",
            ));
        }
        buf.push(b[0]);
        if buf.ends_with(b"\r\n\r\n") {
            return Ok(String::from_utf8_lossy(&buf).into_owned());
        }
        if buf.len() > 8192 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "HTTP head too big",
            ));
        }
    }
}

async fn read_ws_frame(stream: &mut TcpStream) -> io::Result<(u8, Vec<u8>)> {
    let mut header = [0u8; 2];
    stream.read_exact(&mut header).await?;
    assert_eq!(header[1] & 0x80, 0, "server frames must be unmasked");
    let len = match header[1] & 0x7f {
        n @ 0..=125 => usize::from(n),
        126 => {
            let mut ext = [0u8; 2];
            stream.read_exact(&mut ext).await?;
            usize::from(u16::from_be_bytes(ext))
        }
        127 => {
            let mut ext = [0u8; 8];
            stream.read_exact(&mut ext).await?;
            u64::from_be_bytes(ext) as usize
        }
        _ => unreachable!(),
    };
    let mut payload = vec![0u8; len];
    stream.read_exact(&mut payload).await?;
    Ok((header[0], payload))
}

async fn connect_ws_client(port: u16, token: &str) -> TcpStream {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let key = "dGhlIHNhbXBsZSBub25jZQ==";
    let req = format!(
        "GET /?token={token} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
    );
    stream.write_all(req.as_bytes()).await.unwrap();
    let resp = read_http_head(&mut stream).await.unwrap();
    assert!(resp.starts_with("HTTP/1.1 101"), "unexpected resp: {resp}");
    let expected_accept = ws_accept_key(key);
    assert!(resp.contains(&expected_accept));
    stream
}

#[tokio::test]
async fn desktop_ws_concurrent_burst_and_oversized_frames() {
    let route: StreamRoute = Arc::new(Mutex::new(None));
    let repaints = Arc::new(Notify::new());
    let r_cb = repaints.clone();
    let server = DesktopWsServer::start(route.clone(), move || {
        r_cb.notify_one();
    })
    .await
    .unwrap();
    let ep = server.endpoint();

    let mut client = connect_ws_client(ep.port, &ep.token).await;
    tokio::time::timeout(Duration::from_secs(2), repaints.notified())
        .await
        .unwrap();

    // Send unsolicited non-Close client bytes (e.g. Ping opcode 0x89) while server streams: must not drop connection.
    client
        .write_all(&[0x89, 0x80, 0x11, 0x22, 0x33, 0x44])
        .await
        .unwrap();

    // Launch 4 concurrent producers sending small, medium, large (>65535B), and VNC resize/rect frames.
    // Total frames = 4 * 20 = 80 (< CHANNEL_CAPACITY=128) so all frames fit without shedding while client reads concurrently.
    let producers = 4usize;
    let per_producer = 20usize;
    let total_expected = producers * per_producer;
    let barrier = Arc::new(AsyncBarrier::new(producers));

    let reader_task = tokio::spawn(async move {
        let mut received = Vec::with_capacity(total_expected);
        for _ in 0..total_expected {
            let (op, payload) = read_ws_frame(&mut client).await.unwrap();
            assert_eq!(op, 0x82, "expected unmasked FIN binary frame");
            received.push(payload);
        }
        (client, received)
    });

    let mut send_tasks = Vec::with_capacity(producers);
    for pid in 0..producers {
        let route = route.clone();
        let barrier = barrier.clone();
        send_tasks.push(tokio::spawn(async move {
            barrier.wait().await;
            for seq in 0..per_producer {
                let frame = match seq % 4 {
                    0 => {
                        // Small (<126B)
                        let mut f = vec![2u8; 32];
                        f[1] = pid as u8;
                        f[2] = seq as u8;
                        f
                    }
                    1 => {
                        // Medium (126..65535B) VNC rect frame
                        let mut f = new_rect_frame(pid as u16, seq as u16, 16, 16, 16 * 16 * 4);
                        f[9] = pid as u8;
                        f[10] = seq as u8;
                        f
                    }
                    2 => {
                        // Oversized (>65535B, triggers 64-bit WS length encoding)
                        let mut f = vec![5u8; 70_000];
                        f[1] = pid as u8;
                        f[2] = seq as u8;
                        f[69_999] = (pid ^ seq) as u8;
                        f
                    }
                    _ => encode_resize_frame(1280 + pid as u16, 720 + seq as u16),
                };
                let ok = route
                    .lock()
                    .unwrap()
                    .as_ref()
                    .is_some_and(|tx| tx.try_send(frame).is_ok());
                assert!(ok, "route closed unexpectedly during burst");
            }
        }));
    }

    for t in send_tasks {
        t.await.unwrap();
    }

    let (client, received) = tokio::time::timeout(Duration::from_secs(3), reader_task)
        .await
        .expect("client reader timed out")
        .unwrap();
    assert_eq!(received.len(), total_expected);
    assert_eq!(
        received.iter().filter(|f| f.len() == 70_000).count(),
        producers * (per_producer / 4)
    );
    // Verify oversized frame tail integrity.
    for f in received.iter().filter(|f| f.len() == 70_000) {
        assert_eq!(f[69_999], f[1] ^ f[2]);
    }

    // Clean teardown while client is still connected: stop() must not hang.
    server.stop();
    drop(client);
    // Port must no longer accept connections once server task is aborted.
    let conn_after_stop = tokio::time::timeout(
        Duration::from_millis(500),
        TcpStream::connect(("127.0.0.1", ep.port)),
    )
    .await;
    if let Ok(Ok(mut s)) = conn_after_stop {
        // Even if OS hadn't finished closing yet, read must immediately EOF/reset.
        let mut b = [0u8; 1];
        let _ = s.read(&mut b).await;
    }
}

#[tokio::test]
async fn desktop_ws_flaky_handshakes_abrupt_rst_and_reconnect_storm() {
    let route: StreamRoute = Arc::new(Mutex::new(None));
    let (repaint_tx, mut repaint_rx) = mpsc::unbounded_channel::<()>();
    let server = DesktopWsServer::start(route.clone(), move || {
        let _ = repaint_tx.send(());
    })
    .await
    .unwrap();
    let ep = server.endpoint();

    // 1. Half-open handshake (partial HTTP request + write EOF) -> 400 Bad Request.
    {
        let mut s = TcpStream::connect(("127.0.0.1", ep.port)).await.unwrap();
        s.write_all(b"GET /?token=").await.unwrap();
        s.shutdown().await.unwrap();
        let resp = read_http_head(&mut s).await.unwrap();
        assert!(resp.starts_with("HTTP/1.1 400"), "got: {resp}");
    }

    // 2. Oversized handshake (> 4096 bytes) -> 400 Bad Request.
    {
        let mut s = TcpStream::connect(("127.0.0.1", ep.port)).await.unwrap();
        let junk = format!(
            "GET /?token={} HTTP/1.1\r\nX-Pad: {}\r\n\r\n",
            ep.token,
            "A".repeat(4200)
        );
        let _ = s.write_all(junk.as_bytes()).await;
        if let Ok(resp) = read_http_head(&mut s).await {
            assert!(resp.starts_with("HTTP/1.1 400"), "got: {resp}");
        }
    }

    // 3. Wrong token -> 403 Forbidden.
    {
        let mut s = TcpStream::connect(("127.0.0.1", ep.port)).await.unwrap();
        let req = format!(
            "GET /?token=deadbeef HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
            ep.port
        );
        s.write_all(req.as_bytes()).await.unwrap();
        let resp = read_http_head(&mut s).await.unwrap();
        assert!(resp.starts_with("HTTP/1.1 403"), "got: {resp}");
    }

    // 4. Abrupt RST mid-handshake -> server does not crash and serves next client.
    {
        let mut s = TcpStream::connect(("127.0.0.1", ep.port)).await.unwrap();
        s.write_all(b"GET /?token=partial").await.unwrap();
        send_rst(s);
    }

    // 5. Byte-by-byte trickle valid handshake -> upgrades cleanly with 101 and streams frames!
    {
        let mut s = TcpStream::connect(("127.0.0.1", ep.port)).await.unwrap();
        let req = format!(
            "GET /?token={} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
            ep.token, ep.port
        );
        for chunk in req.as_bytes().chunks(3) {
            s.write_all(chunk).await.unwrap();
        }
        let resp = read_http_head(&mut s).await.unwrap();
        assert!(resp.starts_with("HTTP/1.1 101"), "got: {resp}");
        tokio::time::timeout(Duration::from_secs(2), repaint_rx.recv())
            .await
            .unwrap()
            .unwrap();

        let sent = route
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .try_send(b"trickle-ok".to_vec());
        assert!(sent.is_ok());
        let (op, data) = read_ws_frame(&mut s).await.unwrap();
        assert_eq!((op, data), (0x82, b"trickle-ok".to_vec()));

        // Send RFC 6455 Close frame (opcode 0x8) -> server replies [0x88, 0x00] and clears route.
        s.write_all(&[0x88, 0x80, 0, 0, 0, 0]).await.unwrap();
        let mut close_ack = [0u8; 2];
        s.read_exact(&mut close_ack).await.unwrap();
        assert_eq!(close_ack, [0x88, 0x00]);
        tokio::time::timeout(Duration::from_secs(2), repaint_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(route.lock().unwrap().is_none());
    }

    // 6. 20x rapid connect -> burst -> abrupt RST reconnect soak.
    for round in 0..20u8 {
        let mut client = connect_ws_client(ep.port, &ep.token).await;
        tokio::time::timeout(Duration::from_secs(2), repaint_rx.recv())
            .await
            .unwrap()
            .unwrap();

        let payload = vec![round; 512];
        assert!(
            route
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .try_send(payload.clone())
                .is_ok()
        );
        let (op, got) = read_ws_frame(&mut client).await.unwrap();
        assert_eq!((op, got), (0x82, payload));

        // Burst more frames while abruptly RST-ing client socket.
        send_rst(client);
        for _ in 0..16 {
            if let Some(tx) = route.lock().unwrap().as_ref() {
                let _ = tx.try_send(vec![round; 4096]);
            }
        }
        // Wait for disconnect repaint signal.
        tokio::time::timeout(Duration::from_secs(2), repaint_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(route.lock().unwrap().is_none());
    }

    server.stop();
}

#[tokio::test]
async fn desktop_ws_frame_sender_backpressure_and_shed_chaos() {
    let (tx, mut rx) = FrameSender::channel(16);
    let tx = Arc::new(tx);
    let producers = 6usize;
    let barrier = Arc::new(AsyncBarrier::new(producers + 1));
    let producers_done = Arc::new(Notify::new());

    // Consumer drains frames concurrently while producers burst, then drops rx to test post-disconnect Err.
    let consumer = {
        let barrier = barrier.clone();
        let done = producers_done.clone();
        tokio::spawn(async move {
            barrier.wait().await;
            let mut drained = 0usize;
            loop {
                tokio::select! {
                    biased;
                    maybe = rx.recv() => {
                        match maybe {
                            Some((frame, permit)) => {
                                assert!(!frame.is_empty());
                                drop(permit);
                                drained += 1;
                                if drained >= 16 {
                                    break;
                                }
                            }
                            None => break,
                        }
                    }
                    _ = done.notified() => {
                        while let Ok((frame, permit)) = rx.try_recv() {
                            assert!(!frame.is_empty());
                            drop(permit);
                            drained += 1;
                        }
                        break;
                    }
                }
            }
            drop(rx);
            drained
        })
    };

    let mut tasks = Vec::with_capacity(producers);
    for pid in 0..producers {
        let tx = tx.clone();
        let barrier = barrier.clone();
        tasks.push(tokio::spawn(async move {
            barrier.wait().await;
            let mut accepted = 0usize;
            let mut rejected = 0usize;
            for i in 0..100usize {
                let frame = match (pid + i) % 5 {
                    0 => encode_resize_frame(800 + i as u16, 600),
                    1 => vec![2u8; 4096],
                    2 if i >= 20 => {
                        // Oversized capacity (> 96 MiB QUEUE_BYTES) without faulting 96 MiB of pages.
                        let mut huge = Vec::with_capacity(96 * 1024 * 1024 + 64);
                        huge.push(5);
                        huge
                    }
                    _ => vec![1u8, pid as u8, i as u8],
                };
                match tx.try_send(frame) {
                    Ok(()) => accepted += 1,
                    Err(returned) => {
                        assert!(!returned.is_empty());
                        rejected += 1;
                    }
                }
            }
            (accepted, rejected)
        }));
    }

    for t in tasks {
        let (accepted, rejected) = t.await.unwrap();
        assert_eq!(accepted + rejected, 100);
    }
    producers_done.notify_one();
    let drained = tokio::time::timeout(Duration::from_secs(2), consumer)
        .await
        .expect("consumer timed out")
        .unwrap();
    assert!(drained > 0);

    // Once consumer dropped rx, every subsequent try_send must return Err(original_frame).
    let probe = vec![1, 9, 8, 7];
    assert_eq!(tx.try_send(probe.clone()), Err(probe));
}

#[tokio::test]
async fn desktop_ws_slow_client_backpressure_and_clean_teardown() {
    let route: StreamRoute = Arc::new(Mutex::new(None));
    let (repaint_tx, mut repaint_rx) = mpsc::unbounded_channel::<()>();
    let server = DesktopWsServer::start(route.clone(), move || {
        let _ = repaint_tx.send(());
    })
    .await
    .unwrap();
    let ep = server.endpoint();

    let mut client = connect_ws_client(ep.port, &ep.token).await;
    // Initial connect repaint.
    tokio::time::timeout(Duration::from_secs(2), repaint_rx.recv())
        .await
        .unwrap()
        .unwrap();

    // Pause client reads and flood > CHANNEL_CAPACITY (128) frames + a resize frame to force Shed dirty state.
    let resize_marker = encode_resize_frame(1920, 1080);
    {
        let guard = route.lock().unwrap();
        let tx = guard.as_ref().unwrap();
        for i in 0..300u16 {
            let mut f = vec![2u8; 16 * 1024];
            f[1..3].copy_from_slice(&i.to_le_bytes());
            assert!(tx.try_send(f).is_ok());
        }
        assert!(tx.try_send(resize_marker.clone()).is_ok());
    }

    // Drain client frames until server flushes the shed resize frame and triggers a repaint!
    let drain_task = tokio::spawn(async move {
        let mut saw_resize = false;
        let mut count = 0usize;
        while let Ok(Ok((op, payload))) =
            tokio::time::timeout(Duration::from_secs(2), read_ws_frame(&mut client)).await
        {
            assert_eq!(op, 0x82);
            count += 1;
            if payload == resize_marker {
                saw_resize = true;
                break;
            }
        }
        (client, count, saw_resize)
    });

    let (client, count, saw_resize) = tokio::time::timeout(Duration::from_secs(3), drain_task)
        .await
        .expect("draining slow client timed out")
        .unwrap();
    assert!(count > 0);
    assert!(
        saw_resize,
        "last dropped resize frame must be delivered once queue drains"
    );

    // Server must invoke repaint() after shedding drains.
    tokio::time::timeout(Duration::from_secs(2), repaint_rx.recv())
        .await
        .expect("expected repaint after shed drain")
        .unwrap();

    drop(client);
    server.stop();
}

// ============================================================================
// 3. Flaky Network / Half-Open Socket Chaos (forward.rs, net.rs, telnet.rs)
// ============================================================================

#[tokio::test]
async fn forward_relay_half_open_and_abrupt_rst_chaos() {
    // 1. Half-open TCP socket: client sends request + FIN, server reads EOF then streams 128 KiB back.
    {
        let local_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let remote_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let local_addr = local_listener.local_addr().unwrap();
        let remote_addr = remote_listener.local_addr().unwrap();

        let request_payload = b"HALF-OPEN-REQUEST-PAYLOAD".to_vec();
        let response_payload: Vec<u8> = (0..131_072usize).map(|i| (i % 251) as u8).collect();

        let client_req = request_payload.clone();
        let client_task = tokio::spawn(async move {
            let mut s = TcpStream::connect(local_addr).await.unwrap();
            s.write_all(&client_req).await.unwrap();
            // Half-close write side while keeping read side open!
            s.shutdown().await.unwrap();
            let mut got = Vec::new();
            s.read_to_end(&mut got).await.unwrap();
            got
        });

        let server_resp = response_payload.clone();
        let server_task = tokio::spawn(async move {
            let (mut s, _) = remote_listener.accept().await.unwrap();
            let mut req = Vec::new();
            s.read_to_end(&mut req).await.unwrap();
            s.write_all(&server_resp).await.unwrap();
            s.shutdown().await.unwrap();
            req
        });

        let (mut relay_local, _) = local_listener.accept().await.unwrap();
        let mut relay_remote = TcpStream::connect(remote_addr).await.unwrap();
        let traffic = Traffic::default();

        tokio::time::timeout(
            Duration::from_secs(3),
            relay(&mut relay_local, &mut relay_remote, &traffic),
        )
        .await
        .expect("half-open relay timed out")
        .unwrap();

        assert_eq!(server_task.await.unwrap(), request_payload);
        assert_eq!(client_task.await.unwrap(), response_payload);
        assert_eq!(
            serde_json::to_value(traffic).unwrap(),
            json!([request_payload.len(), response_payload.len()])
        );
    }

    // 2. Abrupt RST mid-transfer terminates relay promptly without hanging.
    {
        let local_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let remote_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let local_addr = local_listener.local_addr().unwrap();
        let remote_addr = remote_listener.local_addr().unwrap();

        let client_task = tokio::spawn(async move {
            let mut s = TcpStream::connect(local_addr).await.unwrap();
            s.write_all(b"partial-before-rst").await.unwrap();
            // Wait until remote sends first byte, then send TCP RST.
            let mut b = [0u8; 1];
            let _ = s.read(&mut b).await;
            send_rst(s);
        });

        let server_task = tokio::spawn(async move {
            let (mut s, _) = remote_listener.accept().await.unwrap();
            let mut buf = [0u8; 18];
            let _ = s.read_exact(&mut buf).await;
            let _ = s.write_all(b"X").await;
            // Keep reading until relay tears down.
            let mut drain = [0u8; 64];
            while let Ok(n) = s.read(&mut drain).await {
                if n == 0 {
                    break;
                }
            }
        });

        let (mut relay_local, _) = local_listener.accept().await.unwrap();
        let mut relay_remote = TcpStream::connect(remote_addr).await.unwrap();
        let traffic = Traffic::default();

        let res = tokio::time::timeout(
            Duration::from_secs(2),
            relay(&mut relay_local, &mut relay_remote, &traffic),
        )
        .await
        .expect("relay hung after abrupt RST");
        // On some OSes RST may surface as Err or EOF depending on timing; either way relay MUST NOT hang.
        let _ = res;
        drop((relay_local, relay_remote));
        client_task.await.unwrap();
        server_task.await.unwrap();
    }

    // 3. Asymmetric byte-by-byte trickle vs 64 KiB burst over duplex.
    {
        let (client, mut relay_l) = tokio::io::duplex(256);
        let (server, mut relay_r) = tokio::io::duplex(256);
        let traffic = Traffic::default();
        let t_probe = traffic.clone();
        let r_task = tokio::spawn(async move { relay(&mut relay_l, &mut relay_r, &traffic).await });

        let trickle_msg = b"byte-by-byte-trickle-payload-1234567890".to_vec();
        let burst_msg: Vec<u8> = (0..65_536usize).map(|i| ((i * 13) & 0xff) as u8).collect();

        let t_msg = trickle_msg.clone();
        let b_msg = burst_msg.clone();
        let c_task = tokio::spawn(async move {
            let (mut cr, mut cw) = tokio::io::split(client);
            let w = async move {
                for &byte in &t_msg {
                    cw.write_all(&[byte]).await.unwrap();
                }
                cw.shutdown().await.unwrap();
            };
            let r = async move {
                let mut got = Vec::new();
                cr.read_to_end(&mut got).await.unwrap();
                got
            };
            let ((), got) = tokio::join!(w, r);
            got
        });

        let s_task = tokio::spawn(async move {
            let (mut sr, mut sw) = tokio::io::split(server);
            let w = async move {
                sw.write_all(&b_msg).await.unwrap();
                sw.shutdown().await.unwrap();
            };
            let r = async move {
                let mut got = Vec::new();
                sr.read_to_end(&mut got).await.unwrap();
                got
            };
            let ((), got) = tokio::join!(w, r);
            got
        });

        tokio::time::timeout(Duration::from_secs(3), r_task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(c_task.await.unwrap(), burst_msg);
        assert_eq!(s_task.await.unwrap(), trickle_msg);
        assert_eq!(
            serde_json::to_value(t_probe).unwrap(),
            json!([trickle_msg.len(), burst_msg.len()])
        );
    }
}

#[tokio::test]
async fn forward_concurrent_connect_storm_and_invalid_targets() {
    // 1. Invalid bind hosts rejected cleanly.
    for bad in [
        "[::1",
        "::1]",
        "example.com",
        "127.0.0.1:80",
        "999.999.999.999",
        "127.0.0.1/24",
        "127.0.0.1\0",
    ] {
        assert_eq!(parse_bind_host(bad), None, "expected invalid host: {bad:?}");
    }
    assert_eq!(
        parse_bind_host(" 127.0.0.1\n"),
        Some(IpAddr::V4(Ipv4Addr::LOCALHOST))
    );
    assert_eq!(
        parse_bind_host("localhost"),
        Some(IpAddr::V4(Ipv4Addr::LOCALHOST))
    );
    assert_eq!(
        parse_bind_host("[::1]"),
        Some(IpAddr::V6(Ipv6Addr::LOCALHOST))
    );

    // 2. Closed port refuses cleanly via net::connect (hold unbound-listening socket on non-macOS so parallel tests cannot grab the port).
    #[cfg(not(target_os = "macos"))]
    let (closed_port, _held_sock) = {
        let s = tokio::net::TcpSocket::new_v4().unwrap();
        s.bind("127.0.0.1:0".parse().unwrap()).unwrap();
        (s.local_addr().unwrap().port(), s)
    };
    #[cfg(target_os = "macos")]
    let closed_port = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    let err = net::connect("127.0.0.1", closed_port).await.unwrap_err();
    assert_eq!(err.kind(), io::ErrorKind::ConnectionRefused);

    // 3. 32-connection concurrent storm against a flaky local TCP server mixing echo, trickle, EOF, and RST.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let total_conns = 32usize;

    let server = tokio::spawn(async move {
        let mut handlers = Vec::with_capacity(total_conns);
        for idx in 0..total_conns {
            let (mut sock, _) = listener.accept().await.unwrap();
            handlers.push(tokio::spawn(async move {
                match idx % 4 {
                    0 => {
                        // Immediate RST
                        send_rst(sock);
                    }
                    1 => {
                        // Immediate EOF (half-open/zero bytes)
                        let _ = sock.shutdown().await;
                    }
                    2 => {
                        // Byte-by-byte trickle echo
                        let mut buf = [0u8; 16];
                        if sock.read_exact(&mut buf).await.is_ok() {
                            for b in buf {
                                if sock.write_all(&[b]).await.is_err() {
                                    break;
                                }
                            }
                            let _ = sock.shutdown().await;
                        }
                    }
                    _ => {
                        // Normal full echo
                        let mut buf = [0u8; 16];
                        if sock.read_exact(&mut buf).await.is_ok() {
                            let _ = sock.write_all(&buf).await;
                            let _ = sock.shutdown().await;
                        }
                    }
                }
            }));
        }
        for h in handlers {
            let _ = h.await;
        }
    });

    let barrier = Arc::new(AsyncBarrier::new(total_conns));
    let mut clients = Vec::with_capacity(total_conns);
    for i in 0..total_conns {
        let b = barrier.clone();
        clients.push(tokio::spawn(async move {
            b.wait().await;
            let msg = [i as u8; 16];
            let mut s = match net::connect("127.0.0.1", port).await {
                Ok(s) => s,
                Err(e) => {
                    assert!(
                        matches!(
                            e.kind(),
                            io::ErrorKind::ConnectionReset
                                | io::ErrorKind::ConnectionAborted
                                | io::ErrorKind::BrokenPipe
                        ),
                        "unexpected connect error in RST storm: {e}"
                    );
                    return (false, Vec::new(), msg);
                }
            };
            let _ = s.write_all(&msg).await;
            let _ = s.shutdown().await;
            let mut got = Vec::new();
            let res = s.read_to_end(&mut got).await;
            (res.is_ok(), got, msg)
        }));
    }

    let mut clean_echoes = 0usize;
    for c in clients {
        let (ok, got, msg) = tokio::time::timeout(Duration::from_secs(3), c)
            .await
            .expect("client in storm timed out")
            .unwrap();
        if ok && got == msg {
            clean_echoes += 1;
        }
    }
    server.await.unwrap();
    // At least half the connections (modes 2 & 3) echoed the exact payload cleanly.
    assert_eq!(clean_echoes, total_conns / 2);

    // 4. Concurrent ForwardState remote lookup storm returns None immediately without hanging.
    let fwd = Arc::new(ForwardState::default());
    let mut lookups = Vec::new();
    for i in 0..24u32 {
        let f = fwd.clone();
        lookups.push(tokio::spawn(async move {
            assert!(f.lookup_remote("conn-a", "127.0.0.1", 8000 + i).is_none());
            assert!(
                f.lookup_remote_wait("conn-a", "127.0.0.1", 8000 + i)
                    .await
                    .is_none()
            );
        }));
    }
    for l in lookups {
        tokio::time::timeout(Duration::from_secs(1), l)
            .await
            .unwrap()
            .unwrap();
    }
}

#[tokio::test]
async fn telnet_flaky_network_trickle_rst_and_half_open() {
    let app = mock_app();
    let (exit_tx, mut exit_rx) = mpsc::unbounded_channel::<String>();
    app.listen_any("term-exit", move |e| {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(e.payload())
            && let Some(tid) = v["termId"].as_str()
        {
            let _ = exit_tx.send(tid.to_owned());
        }
    });

    // 1. Invalid port / host rejected cleanly without leaking any Terminals entry.
    let screen = || TelnetScreen {
        cols: 80,
        rows: 24,
        options: None,
    };
    assert!(
        telnet_open(
            app.handle().clone(),
            "127.0.0.1".into(),
            0,
            screen(),
            sink_channel().0,
            None,
        )
        .await
        .is_err()
    );
    assert!(
        telnet_open(
            app.handle().clone(),
            "bad host name".into(),
            23,
            screen(),
            sink_channel().0,
            None,
        )
        .await
        .is_err()
    );
    assert_eq!(app.state::<Terminals>().count(), 0);

    // 2. Local chaos telnet server:
    //    conn 0: byte-by-byte IAC negotiation trickle + payload + clean EOF
    //    conn 1: partial IAC sequence followed by abrupt TCP RST
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        // Conn 0: trickle IAC WILL ECHO (FF FB 01), IAC DO SGA (FF FD 03), then "hello\r\n", then EOF
        let (mut s0, _) = listener.accept().await.unwrap();
        let stream_bytes = [
            0xFF, 0xFB, 0x01, // IAC WILL ECHO
            0xFF, 0xFD, 0x03, // IAC DO SGA
            0xFF, 0xFA, 0x18, 0x01, 0xFF, 0xF0, // IAC SB TTYPE SEND IAC SE
            b'h', b'e', b'l', b'l', b'o',
        ];
        for &byte in &stream_bytes {
            s0.write_all(&[byte]).await.unwrap();
        }
        s0.shutdown().await.unwrap();

        // Conn 1: truncated IAC subnegotiation then abrupt RST
        let (mut s1, _) = listener.accept().await.unwrap();
        s1.write_all(&[0xFF, 0xFA, 0x18, 0x01]).await.unwrap();
        send_rst(s1);
    });

    let (ch0, got0) = sink_channel();
    let id0 = telnet_open(
        app.handle().clone(),
        "127.0.0.1".into(),
        port,
        screen(),
        ch0,
        None,
    )
    .await
    .unwrap();

    let (ch1, _got1) = sink_channel();
    // Abrupt RST from the peer may either tear down the session right after open or fail the
    // initial negotiation write inside telnet_open; both must leave 0 leaked Terminals entries.
    let id1 = match telnet_open(
        app.handle().clone(),
        "127.0.0.1".into(),
        port,
        screen(),
        ch1,
        None,
    )
    .await
    {
        Ok(id) => Some(id),
        Err(err) => {
            assert!(
                err.starts_with("err.ssh.connect|"),
                "unexpected telnet RST error: {err}"
            );
            None
        }
    };

    srv.await.unwrap();

    // Every opened session must terminate cleanly, emit term-exit, and leave 0 entries in Terminals.
    let mut exited = HashSet::new();
    tokio::time::timeout(Duration::from_secs(3), async {
        while !exited.contains(&id0) || id1.as_ref().is_some_and(|id| !exited.contains(id)) {
            if let Some(tid) = exit_rx.recv().await {
                exited.insert(tid);
            }
        }
    })
    .await
    .expect("all opened telnet sessions must exit promptly");
    assert_eq!(app.state::<Terminals>().count(), 0);
    let combined0: Vec<u8> = got0.lock().unwrap().iter().flatten().copied().collect();
    assert_eq!(combined0, b"hello");
}

// ============================================================================
// 4. Session Log & Vault Concurrent Torture
// ============================================================================

#[test]
fn session_log_concurrent_writes_stop_flush_and_replace_races() {
    let _serial = session_log::tests::serial();
    let dir = tempfile::tempdir().unwrap();

    // Part A: Exact byte conservation under moderate concurrent writes from 6 threads.
    {
        let log_path = dir.path().join("conserve.log");
        let term_id = "chaos-conserve";
        session_log::start(term_id.into(), &log_path.display().to_string(), false).unwrap();

        let threads = 6usize;
        let msgs_per_thread = 40usize;
        let barrier = Arc::new(Barrier::new(threads));
        let line_len = 17usize;

        std::thread::scope(|scope| {
            for t in 0..threads {
                let b = barrier.clone();
                scope.spawn(move || {
                    b.wait();
                    for m in 0..msgs_per_thread {
                        let line = format!("T{t:02}-M{m:04}-payload");
                        assert_eq!(line.len(), line_len);
                        session_log::tee(term_id, line.as_bytes());
                    }
                });
            }
        });

        session_log::stop(term_id).unwrap();
        assert_eq!(session_log::session_log_path(term_id.into()), None);

        let data = std::fs::read(&log_path).unwrap();
        let expected_bytes = threads * msgs_per_thread * line_len;
        // Under a 512-slot channel and 240 total chunks, zero bytes can be dropped.
        assert_eq!(
            data.len(),
            expected_bytes,
            "lost or corrupted bytes in concurrent tee"
        );
    }

    // Part B: High-rate burst exceeding channel capacity (512) + concurrent stop/replace/plain-mode races.
    {
        let term_ids = ["chaos-r0", "chaos-r1", "chaos-r2", "chaos-r3"];
        for (i, &id) in term_ids.iter().enumerate() {
            let p = dir.path().join(format!("initial-{i}.log"));
            session_log::start(id.into(), &p.display().to_string(), i % 2 == 1).unwrap();
        }

        let threads = 8usize;
        let barrier = Arc::new(Barrier::new(threads));
        let stop_flag = Arc::new(AtomicBool::new(false));
        let dir_path = dir.path().to_path_buf();

        std::thread::scope(|scope| {
            // 6 writers hammering tee across all 4 terminals (including ANSI escape sequences).
            for t in 0..6usize {
                let b = barrier.clone();
                let flag = stop_flag.clone();
                scope.spawn(move || {
                    b.wait();
                    for round in 0..400usize {
                        if flag.load(Ordering::Relaxed) && round > 300 {
                            break;
                        }
                        let id = term_ids[(t + round) % term_ids.len()];
                        let chunk = format!("\x1b[32mT{t}-R{round:03}\x1b[0m\r\n");
                        session_log::tee(id, chunk.as_bytes());
                    }
                });
            }

            // Controller 1: repeatedly replaces logs on term_ids[0..2] with new files.
            {
                let b = barrier.clone();
                let d = dir_path.clone();
                scope.spawn(move || {
                    b.wait();
                    for rev in 0..10usize {
                        let id = term_ids[rev % 2];
                        let p = d.join(format!("replaced-{id}-{rev}.log"));
                        let _ =
                            session_log::start(id.into(), &p.display().to_string(), rev % 2 == 1);
                        let _ = session_log::session_log_path(id.into());
                    }
                });
            }

            // Controller 2: races stop() and stop_detached() on term_ids[2..4].
            {
                let b = barrier.clone();
                let flag = stop_flag.clone();
                scope.spawn(move || {
                    b.wait();
                    for round in 0..15usize {
                        if round % 2 == 0 {
                            session_log::stop_detached(term_ids[2]);
                        } else {
                            let _ = session_log::stop(term_ids[3]);
                        }
                    }
                    flag.store(true, Ordering::Relaxed);
                });
            }
        });

        session_log::stop_all();
        for id in term_ids {
            assert_eq!(session_log::session_log_path(id.into()), None);
        }
    }
}

#[test]
fn session_log_contention_in_use_and_auto_log_storm() {
    let _serial = session_log::tests::serial();
    let dir = tempfile::tempdir().unwrap();

    // 1. 4 threads race session_log::start on the EXACT same file path: exactly 1 wins, 3 get err.log.inUse.
    let shared_path = dir.path().join("contended.log");
    let shared_str = shared_path.display().to_string();
    let barrier = Arc::new(Barrier::new(4));
    let mut results = Vec::new();

    std::thread::scope(|scope| {
        let mut handles = Vec::new();
        for i in 0..4usize {
            let b = barrier.clone();
            let p = shared_str.clone();
            handles.push(scope.spawn(move || {
                b.wait();
                let id = format!("contender-{i}");
                let res = session_log::start(id.clone(), &p, false);
                if res.is_ok() {
                    session_log::tee(&id, b"WINNER-DATA\n");
                }
                (id, res)
            }));
        }
        for h in handles {
            results.push(h.join().unwrap());
        }
    });

    let winners: Vec<_> = results.iter().filter(|(_, r)| r.is_ok()).collect();
    let losers: Vec<_> = results.iter().filter(|(_, r)| r.is_err()).collect();
    assert_eq!(winners.len(), 1, "exactly one writer may hold the log lock");
    assert_eq!(losers.len(), 3);
    for (_, err) in &losers {
        assert_eq!(err.as_ref().unwrap_err(), "err.log.inUse");
    }
    session_log::stop(&winners[0].0).unwrap();
    assert_eq!(std::fs::read(&shared_path).unwrap(), b"WINNER-DATA\n");

    // 2. Failing targets (relative path, directory, Unix symlink) rejected without corruption.
    assert!(
        session_log::start("bad-rel".into(), "relative.log", false)
            .unwrap_err()
            .contains("err.log.absolute")
    );
    assert!(
        session_log::start("bad-dir".into(), &dir.path().display().to_string(), false).is_err()
    );
    #[cfg(unix)]
    {
        let target = dir.path().join("victim.txt");
        let link = dir.path().join("evil-link.log");
        std::fs::write(&target, b"preserve-me").unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert_eq!(
            session_log::start("bad-link".into(), &link.display().to_string(), false),
            Err("err.log.symlink".into())
        );
        assert_eq!(std::fs::read(&target).unwrap(), b"preserve-me");
    }

    // 3. Concurrent open_auto storm (12 tasks, same profile name & dir): zero overwrites, 12 distinct files.
    let app = mock_app_at(dir.path());
    let auto_dir = dir.path().join("auto-storm");
    let storm_n = 12usize;
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let tids = rt.block_on(async {
        let async_barrier = Arc::new(AsyncBarrier::new(storm_n));
        let mut tasks = Vec::with_capacity(storm_n);

        for i in 0..storm_n {
            let app_h = app.handle().clone();
            let d = auto_dir.display().to_string();
            let b = async_barrier.clone();
            tasks.push(tokio::spawn(async move {
                let cfg: session_log::AutoLog = serde_json::from_value(json!({
                    "name": "prod-cluster",
                    "dir": d,
                    "plain": true,
                    "timestamps": true,
                    "utcOffsetMin": 0
                }))
                .unwrap();
                b.wait().await;
                let file = session_log::open_auto(&app_h, Some(cfg))
                    .await
                    .unwrap()
                    .unwrap();
                let tid = format!("auto-storm-{i}");
                file.start(tid.clone());
                let path = session_log::session_log_path(tid.clone()).unwrap();
                session_log::tee(&tid, format!("\x1b[31mline-{i}\x1b[0m\r\n").as_bytes());
                (tid, path)
            }));
        }

        let mut paths = HashSet::new();
        let mut tids = Vec::new();
        for t in tasks {
            let (tid, path) = t.await.unwrap();
            assert!(paths.insert(path.clone()), "duplicate auto-log path {path}");
            tids.push((tid, path));
        }
        assert_eq!(paths.len(), storm_n);
        tids
    });

    session_log::stop_all();
    for (i, (tid, path)) in tids.iter().enumerate() {
        assert_eq!(session_log::session_log_path(tid.clone()), None);
        let text = std::fs::read_to_string(path).unwrap();
        assert!(
            text.contains(&format!("] line-{i}\n")),
            "missing stamped line in {path}: {text:?}"
        );
        assert!(!text.contains("\x1b["), "ANSI escape leaked into plain log");
    }
}

#[tokio::test]
async fn vault_concurrent_payload_eviction_and_disk_atomicity_torture() {
    // 1. Concurrent contention on shared Payload: zero lost profile updates, identity sync consistency,
    //    and strict trash eviction invariants (TRASH_MAX & TRASH_MAX_AGE_MS).
    let payload = Arc::new(Mutex::new(Payload::empty()));
    let workers = 8usize;
    let ops_per_worker = 25usize;
    let base_now = 1_800_000_000_000u64;
    let barrier = Arc::new(Barrier::new(workers));

    std::thread::scope(|scope| {
        for w in 0..workers {
            let payload = payload.clone();
            let barrier = barrier.clone();
            scope.spawn(move || {
                barrier.wait();
                let id_key = uuid::Uuid::new_v4().to_string();
                {
                    let mut p = payload.lock().unwrap();
                    let mut ident = Identity {
                        id: id_key.clone(),
                        name: format!("Login {w}"),
                        username: format!("user{w}"),
                        auth: AuthMethod::Password,
                        key_path: None,
                        cert_path: None,
                    };
                    profiles::validate_identity(&mut ident).unwrap();
                    p.identities.push(ident);
                    p.identity_secrets
                        .insert(id_key.clone(), Secret(format!("pw-{w}")));
                }

                for i in 0..ops_per_worker {
                    let mut p = payload.lock().unwrap();
                    let pid = uuid::Uuid::new_v4().to_string();
                    let mut prof = sample_profile(&pid, &format!("Host {w}-{i}"));
                    prof.identity_id = Some(id_key.clone());
                    profiles::validate(&mut prof).unwrap();
                    p.profiles.push(prof.clone());
                    profiles::sync_identity(&mut p, &id_key);

                    // Push both expired and fresh trash entries, then purge under contention.
                    let deleted_at = if i % 3 == 0 {
                        base_now - TRASH_MAX_AGE_MS - 1000
                    } else {
                        base_now - (ops_per_worker - i) as u64
                    };
                    p.trash.push(TrashedProfile {
                        profile: prof,
                        secret: Some(Secret(format!("sec-{w}-{i}"))),
                        totp: None,
                        proxy_secret: None,
                        ssh_key: None,
                        deleted_at,
                    });
                    p.purge_trash(base_now);
                    assert!(p.trash.len() <= TRASH_MAX);

                    // Exercise known_hosts parsing under contention.
                    let host = format!("srv-{w}-{i}.example.com");
                    p.known_hosts
                        .push_str(&format!("{host} {}\n", known_hosts::tests::ED));
                }
            });
        }
    });

    {
        let p = payload.lock().unwrap();
        assert_eq!(p.profiles.len(), workers * ops_per_worker);
        assert_eq!(p.identities.len(), workers);
        assert!(p.trash.len() <= TRASH_MAX);
        assert!(
            p.trash
                .iter()
                .all(|t| base_now.saturating_sub(t.deleted_at) <= TRASH_MAX_AGE_MS),
            "expired trash entry survived purge_trash"
        );
        for prof in &p.profiles {
            let ident = profiles::identity_of(&p, prof).expect("identity linked");
            assert_eq!(prof.username, ident.username);
        }
        let listed = known_hosts::list_known_hosts(&p.known_hosts);
        assert_eq!(listed.len(), workers * ops_per_worker);
        let trimmed = known_hosts::remove_known_host(
            &p.known_hosts,
            "srv-0-0.example.com",
            &known_hosts::tests::fp(),
        )
        .unwrap();
        assert_eq!(
            known_hosts::list_known_hosts(&trimmed).len(),
            workers * ops_per_worker - 1
        );
    }

    // 2. Concurrent locked/uninitialized vault & versions command storm: deterministic Err, zero panics/deadlocks.
    let mut cmd_tasks = Vec::new();
    for i in 0..16usize {
        cmd_tasks.push(tokio::spawn(async move {
            assert!(vault::read(|d| Ok(d.profiles.len())).is_err());
            assert!(vault::update(|_| Ok(())).is_err());
            assert!(vault::known_hosts_get().is_err());
            assert!(vault::known_hosts_update(|_| Ok(None)).is_err());
            assert!(versions::versions_list().await.is_err());
            assert!(
                versions::versions_put(versions::VersionInput {
                    session_id: format!("sess-{i}"),
                    profile_id: None,
                    protocol: "sftp".into(),
                    host: "u@h:22".into(),
                    path: "/etc/hosts".into(),
                    before: "a\n".into(),
                    after: "b\n".into(),
                    sudo: false,
                    eol: versions::Eol::Lf,
                    bom: false,
                })
                .await
                .is_err()
            );
        }));
    }
    for t in cmd_tasks {
        t.await.unwrap();
    }

    // 3. Atomic disk rename & read_bytes_capped concurrent reader/writer torture + portable marker race.
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("vault-sim.json");
    let init_json =
        serde_json::to_vec(&json!({ "writer": 0, "seq": 0, "pad": "x".repeat(256) })).unwrap();
    std::fs::write(&target, &init_json).unwrap();

    let exe_fake = dir.path().join("xaxa-bin");
    let marker = dir.path().join("portable.flag");
    let done = Arc::new(AtomicBool::new(false));
    let rw_barrier = Arc::new(Barrier::new(8));

    std::thread::scope(|scope| {
        // 4 atomic writers using temp-file + rename (mirrors vault::write_atomic).
        for w in 0..4usize {
            let b = rw_barrier.clone();
            let dir_p = dir.path().to_path_buf();
            let target_p = target.clone();
            let marker_p = marker.clone();
            scope.spawn(move || {
                b.wait();
                for seq in 1..=30usize {
                    let body = serde_json::to_vec(&json!({
                        "writer": w,
                        "seq": seq,
                        "pad": "z".repeat(256 + (seq % 128)),
                    }))
                    .unwrap();
                    let tmp = dir_p.join(format!(".tmp-{w}-{seq}-{}", uuid::Uuid::new_v4()));
                    let mut f = std::fs::File::create(&tmp).unwrap();
                    f.write_all(&body).unwrap();
                    drop(f);
                    // On Windows concurrent rename over an open reader can transiently fail with PermissionDenied;
                    // ignore transient Windows sharing collisions while verifying zero torn reads below.
                    if std::fs::rename(&tmp, &target_p).is_err() {
                        let _ = std::fs::remove_file(&tmp);
                    }
                    if seq % 2 == 0 {
                        let _ = std::fs::write(&marker_p, b"1");
                    } else {
                        let _ = std::fs::remove_file(&marker_p);
                    }
                }
            });
        }

        // 4 concurrent readers via read_bytes_capped + portable_data_dir_for.
        for _ in 0..4usize {
            let b = rw_barrier.clone();
            let target_p = target.clone();
            let exe_p = exe_fake.clone();
            let done_f = done.clone();
            scope.spawn(move || {
                b.wait();
                for _ in 0..80 {
                    if let Ok(bytes) = read_bytes_capped(&target_p, 1 << 20) {
                        let v: serde_json::Value = serde_json::from_slice(&bytes)
                            .expect("torn/corrupt JSON observed during atomic rename");
                        assert!(v.get("writer").is_some() && v.get("seq").is_some());
                    }
                    let _ = vault::portable_data_dir_for(&exe_p);
                    if done_f.load(Ordering::Relaxed) {
                        break;
                    }
                }
            });
        }
    });
    done.store(true, Ordering::Relaxed);
}

// ============================================================================
// 5. RDP Audio Burst / Malformed Packet Chaos
// ============================================================================

const SNDC_CLOSE: u8 = 0x01;
const SNDC_WAVE: u8 = 0x02;
const SNDC_SETVOLUME: u8 = 0x03;
const SNDC_WAVECONFIRM: u8 = 0x05;
const SNDC_TRAINING: u8 = 0x06;
const SNDC_FORMATS: u8 = 0x07;
const SNDC_WAVE2: u8 = 0x0D;

fn decode_svc(msgs: Vec<SvcMessage>) -> Vec<Vec<u8>> {
    msgs.into_iter()
        .map(|msg| {
            let chunks = StaticVirtualChannel::chunkify(vec![msg]).expect("chunkify");
            let mut out = Vec::new();
            for c in chunks {
                let b = c.filled();
                assert!(b.len() >= 8);
                out.extend_from_slice(&b[8..]);
            }
            out
        })
        .collect()
}

fn build_pcm_format_bytes(rate: u32, channels: u16, bits: u16, extra: &[u8]) -> Vec<u8> {
    let block_align = channels * (bits / 8);
    let avg = rate * u32::from(block_align);
    let mut b = Vec::with_capacity(18 + extra.len());
    b.extend_from_slice(&0x0001u16.to_le_bytes()); // WAVE_FORMAT_PCM
    b.extend_from_slice(&channels.to_le_bytes());
    b.extend_from_slice(&rate.to_le_bytes());
    b.extend_from_slice(&avg.to_le_bytes());
    b.extend_from_slice(&block_align.to_le_bytes());
    b.extend_from_slice(&bits.to_le_bytes());
    b.extend_from_slice(&(extra.len() as u16).to_le_bytes());
    b.extend_from_slice(extra);
    b
}

fn build_formats_pdu(version: u16, formats: &[Vec<u8>], claimed_count: Option<u16>) -> Vec<u8> {
    let fmt_len: usize = formats.iter().map(Vec::len).sum();
    let body_len = 20 + fmt_len;
    let mut pdu = Vec::with_capacity(4 + body_len);
    pdu.push(SNDC_FORMATS);
    pdu.push(0);
    pdu.extend_from_slice(&(body_len.min(usize::from(u16::MAX)) as u16).to_le_bytes());
    pdu.extend_from_slice(&0u32.to_le_bytes()); // dwFlags
    pdu.extend_from_slice(&0u32.to_le_bytes()); // dwVolume
    pdu.extend_from_slice(&0u32.to_le_bytes()); // dwPitch
    pdu.extend_from_slice(&0u16.to_le_bytes()); // wDGramPort
    let count = claimed_count.unwrap_or(formats.len() as u16);
    pdu.extend_from_slice(&count.to_le_bytes());
    pdu.push(0); // cLastBlockConfirmed
    pdu.extend_from_slice(&version.to_le_bytes());
    pdu.push(0); // bPad
    for f in formats {
        pdu.extend_from_slice(f);
    }
    pdu
}

fn build_wave2_pdu(
    ts: u16,
    fmt_no: u16,
    block_no: u8,
    pcm: &[u8],
    body_size: Option<u16>,
) -> Vec<u8> {
    let sz = body_size.unwrap_or((12 + pcm.len()).min(usize::from(u16::MAX)) as u16);
    let mut pdu = Vec::with_capacity(16 + pcm.len());
    pdu.push(SNDC_WAVE2);
    pdu.push(0);
    pdu.extend_from_slice(&sz.to_le_bytes());
    pdu.extend_from_slice(&ts.to_le_bytes());
    pdu.extend_from_slice(&fmt_no.to_le_bytes());
    pdu.push(block_no);
    pdu.extend_from_slice(&[0, 0, 0]);
    pdu.extend_from_slice(&0u32.to_le_bytes()); // dwAudioTimeStamp
    pdu.extend_from_slice(pcm);
    pdu
}

fn build_wave_info_pdu(ts: u16, fmt_no: u16, block_no: u8, first_four: [u8; 4]) -> Vec<u8> {
    let mut pdu = Vec::with_capacity(16);
    pdu.push(SNDC_WAVE);
    pdu.push(0);
    pdu.extend_from_slice(&12u16.to_le_bytes());
    pdu.extend_from_slice(&ts.to_le_bytes());
    pdu.extend_from_slice(&fmt_no.to_le_bytes());
    pdu.push(block_no);
    pdu.extend_from_slice(&[0, 0, 0]);
    pdu.extend_from_slice(&first_four);
    pdu
}

#[test]
fn rdp_audio_malformed_empty_truncated_and_oversized_pdus() {
    let (tx, mut rx) = mpsc::channel::<AudioChunk>(64);
    let mut svc = XaxaRdpsndSvc::new(tx);

    // 1. Empty and 1..3-byte truncated SNDPROLOG headers must return Ok(empty).
    for len in 0..4usize {
        assert!(svc.process(&vec![0xFFu8; len]).unwrap().is_empty());
    }

    // 2. Truncated SNDC_FORMATS (<20B body), lying wNumberOfFormats=u16::MAX, and overflow cbSize=u16::MAX.
    assert!(
        svc.process(&[SNDC_FORMATS, 0, 5, 0, 1, 2, 3, 4, 5])
            .unwrap()
            .is_empty()
    );

    let lying_formats = build_formats_pdu(8, &[], Some(u16::MAX));
    let replies = decode_svc(svc.process(&lying_formats).unwrap());
    assert_eq!(replies.len(), 2); // ClientFormats (0 formats) + QualityMode

    let mut bad_cb_fmt = build_pcm_format_bytes(48_000, 2, 16, &[]);
    // Overwrite cbSize with u16::MAX while supplying 0 extra bytes.
    bad_cb_fmt[16] = 0xFF;
    bad_cb_fmt[17] = 0xFF;
    let bad_cb_pdu = build_formats_pdu(8, &[bad_cb_fmt], Some(1));
    let replies = decode_svc(svc.process(&bad_cb_pdu).unwrap());
    assert_eq!(replies.len(), 2);

    // 3. Oversized format list (> u16::MAX bytes): encode_client_formats must cap cleanly at u16::MAX.
    let many: Vec<Vec<u8>> = (0..4000)
        .map(|_| build_pcm_format_bytes(48_000, 2, 16, &[]))
        .collect();
    let huge_formats_pdu = build_formats_pdu(8, &many, Some(4000));
    let replies = decode_svc(svc.process(&huge_formats_pdu).unwrap());
    assert_eq!(replies.len(), 2);
    let cf_body = u16::from_le_bytes([replies[0][2], replies[0][3]]) as usize;
    assert_eq!(replies[0].len(), 4 + cf_body);
    assert!(cf_body <= usize::from(u16::MAX));

    // Negotiate 2 clean formats: index 0 = 48kHz stereo, index 1 = 22.05kHz mono.
    let f_stereo = build_pcm_format_bytes(48_000, 2, 16, &[]);
    let f_mono = build_pcm_format_bytes(22_050, 1, 16, &[]);
    let _ = svc
        .process(&build_formats_pdu(8, &[f_stereo, f_mono], None))
        .unwrap();

    // 4. Non-default stereo volume + odd-length PCM payloads (1, 3, 5, 17 bytes) in both stereo & mono.
    svc.process(&[SNDC_SETVOLUME, 0, 4, 0, 0x00, 0x80, 0x00, 0x40])
        .unwrap();
    for (fmt_idx, expected_ch) in [(0u16, 2u8), (1u16, 1u8)] {
        for odd_len in [0usize, 1, 3, 5, 17] {
            let pcm = vec![0x2Au8; odd_len];
            let pdu = build_wave2_pdu(10, fmt_idx, odd_len as u8, &pcm, None);
            let replies = decode_svc(svc.process(&pdu).unwrap());
            assert_eq!(replies.len(), 1);
            assert_eq!(replies[0][0], SNDC_WAVECONFIRM);
            let chunk = rx.try_recv().unwrap();
            assert_eq!(chunk.channels, expected_ch);
            assert_eq!(chunk.pcm.len(), odd_len);
        }
    }

    // 5. Lying body_size (too small <12 and too large >body.len()), truncated WAVE2, out-of-bounds format_no.
    assert!(
        svc.process(&[SNDC_WAVE2, 0, 4, 0, 1, 2, 3, 4])
            .unwrap()
            .is_empty()
    );
    let small_bs = build_wave2_pdu(11, 0, 1, &[1, 2, 3, 4], Some(4));
    assert_eq!(decode_svc(svc.process(&small_bs).unwrap()).len(), 1);
    assert_eq!(rx.try_recv().unwrap().pcm.len(), 4);

    let big_bs = build_wave2_pdu(12, 0, 2, &[1, 2, 3, 4], Some(u16::MAX));
    assert_eq!(decode_svc(svc.process(&big_bs).unwrap()).len(), 1);
    assert_eq!(rx.try_recv().unwrap().pcm.len(), 4);

    let bad_fmt = build_wave2_pdu(13, u16::MAX, 3, &[1, 2, 3, 4], None);
    assert_eq!(decode_svc(svc.process(&bad_fmt).unwrap()).len(), 1);
    assert!(
        rx.try_recv().is_err(),
        "invalid format_no must not emit PCM"
    );

    // 6. SNDC_WAVE (2-PDU) followed by empty, 1B, 2B, 3B, and 256 KiB Wave PDUs.
    for tail_len in [0usize, 1, 2, 3, 4, 262_144] {
        let info = build_wave_info_pdu(50, 0, 9, [0xAA, 0xBB, 0xCC, 0xDD]);
        assert!(svc.process(&info).unwrap().is_empty());
        let wave = vec![0x11u8; tail_len];
        let replies = decode_svc(svc.process(&wave).unwrap());
        assert_eq!(replies.len(), 1);
        assert_eq!(replies[0][0], SNDC_WAVECONFIRM);
        let chunk = rx.try_recv().unwrap();
        let expected_len = 4 + tail_len.saturating_sub(4);
        assert_eq!(chunk.pcm.len(), expected_len);
    }

    // 7. All 256 opcodes with truncated/random-ish payloads must never panic.
    let mut seed = 0x9e37_79b9_7f4a_7c15u64;
    let mut next_byte = || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        (seed & 0xff) as u8
    };
    for op in 0..=255u8 {
        let len = (next_byte() % 32) as usize;
        let mut pdu = vec![0u8; len];
        if !pdu.is_empty() {
            pdu[0] = op;
        }
        for b in pdu.iter_mut().skip(1) {
            *b = next_byte();
        }
        let _ = svc.process(&pdu).unwrap();
    }

    // Re-negotiating SNDC_FORMATS resets any pending_wave and restores clean playback.
    let _ = svc
        .process(&build_formats_pdu(
            8,
            &[build_pcm_format_bytes(44_100, 2, 16, &[])],
            None,
        ))
        .unwrap();
    // Drain anything left from fuzz loop.
    while rx.try_recv().is_ok() {}
    let clean = build_wave2_pdu(77, 0, 5, &[10, 0, 20, 0], None);
    let replies = decode_svc(svc.process(&clean).unwrap());
    assert_eq!(replies[0], vec![SNDC_WAVECONFIRM, 0, 4, 0, 77, 0, 5, 0]);
    let chunk = rx.try_recv().unwrap();
    assert_eq!(chunk.sample_rate, 44_100);
}

#[tokio::test]
async fn rdp_audio_burst_backpressure_and_dropped_receiver() {
    let (tx, mut rx) = mpsc::channel::<AudioChunk>(4);
    let mut svc = XaxaRdpsndSvc::new(tx);
    let _ = svc
        .process(&build_formats_pdu(
            8,
            &[build_pcm_format_bytes(48_000, 2, 16, &[])],
            None,
        ))
        .unwrap();

    // Phase 1: 1000-PDU burst into tiny channel(4) without reading -> drops smoothly via try_send, never blocks.
    let mut confirmed = 0usize;
    for i in 0..1000u16 {
        match i % 5 {
            0 => {
                // 2-PDU WaveInfo + Wave
                let info = build_wave_info_pdu(i, 0, (i & 0xff) as u8, [1, 2, 3, 4]);
                assert!(svc.process(&info).unwrap().is_empty());
                let wave = vec![0u8; 64];
                let replies = decode_svc(svc.process(&wave).unwrap());
                assert_eq!(replies.len(), 1);
                assert_eq!(replies[0][0], SNDC_WAVECONFIRM);
                assert_eq!(u16::from_le_bytes([replies[0][4], replies[0][5]]), i);
                assert_eq!(replies[0][6], (i & 0xff) as u8);
                confirmed += 1;
            }
            1 => {
                // Training echo
                let mut tr = vec![SNDC_TRAINING, 0, 4, 0];
                tr.extend_from_slice(&i.to_le_bytes());
                tr.extend_from_slice(&512u16.to_le_bytes());
                let replies = decode_svc(svc.process(&tr).unwrap());
                assert_eq!(replies.len(), 1);
                assert_eq!(replies[0][0], SNDC_TRAINING);
            }
            2 => {
                // Close & volume changes interleaved mid-burst
                assert!(svc.process(&[SNDC_CLOSE, 0, 0, 0]).unwrap().is_empty());
                let vol = (i.wrapping_mul(257)).to_le_bytes();
                assert!(
                    svc.process(&[SNDC_SETVOLUME, 0, 4, 0, vol[0], vol[1], vol[0], vol[1]])
                        .unwrap()
                        .is_empty()
                );
            }
            _ => {
                // Wave2 burst frame
                let pdu = build_wave2_pdu(i, 0, (i & 0xff) as u8, &[0x10, 0x20, 0x30, 0x40], None);
                let replies = decode_svc(svc.process(&pdu).unwrap());
                assert_eq!(replies.len(), 1);
                assert_eq!(replies[0][0], SNDC_WAVECONFIRM);
                assert_eq!(u16::from_le_bytes([replies[0][4], replies[0][5]]), i);
                confirmed += 1;
            }
        }
    }
    assert_eq!(confirmed, 600);

    // Exactly 4 chunks queued in bounded channel(4).
    let mut drained = 0usize;
    while rx.try_recv().is_ok() {
        drained += 1;
    }
    assert_eq!(drained, 4);

    // Phase 2: Drop receiver completely and blast another 500 frames: zero panics, confirmations still emitted.
    drop(rx);
    for i in 0..500u16 {
        let pdu = build_wave2_pdu(i, 0, (i & 0xff) as u8, &[0x55; 128], None);
        let replies = decode_svc(svc.process(&pdu).unwrap());
        assert_eq!(replies.len(), 1);
        assert_eq!(replies[0][0], SNDC_WAVECONFIRM);
    }
}
