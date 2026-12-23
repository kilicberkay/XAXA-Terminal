//! SSH: concurrent connections and shells, resizing, large/binary output, keepalive, connection errors,
//! rejected authentication, agent, user known_hosts, ProxyJump key + host key flow,
//! 2FA timeout and `ssh_stats`.
use std::time::Instant;

use super::server::onlcr;
use super::*;

/// `printf '\000\001…\377'` in a real shell; `bytes` in the fake shell.
fn bytes_command(b: &Backend) -> String {
    if b.server.is_some() {
        return "bytes\n".into();
    }
    let esc: String = (0..=255u8).map(|i| format!("\\{i:03o}")).collect();
    format!("printf '{esc}'\n")
}

/// Flooding a shell faster than xterm renders must keep at most the flow-control window in flight to the webview
/// (xterm drops writes once 50 MB are pending, benchmarks/findings/05-terminal.md), keep every byte in order and
/// not stall another shell on the same connection (russh has a single packet loop per connection).
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn flooded_shell_is_flow_controlled_without_stalling_the_connection() {
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    let n: u32 = std::env::var("XAXA_FLOOD_N").map_or(3_000_000, |v| v.parse().unwrap());
    // Bytes per second xterm consumes: 314.6 MB in 38 s in benchmarks/findings/05-terminal.md.
    const RATE: usize = 8 * 1024 * 1024;
    let expected: Vec<u8> = (1..=n)
        .flat_map(|i| format!("{i}\r\n").into_bytes())
        .collect();
    let tail = format!("\r\n{n}\r\n").into_bytes();
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let other = Shell::open(&c, 80, 24).await;
        let out = Arc::new(Mutex::new(Vec::new()));
        let (sent, consumed, peak) = (
            Arc::new(AtomicUsize::new(0)),
            Arc::new(AtomicUsize::new(0)),
            Arc::new(AtomicUsize::new(0)),
        );
        let on_data = {
            let (out, sent, consumed, peak) =
                (out.clone(), sent.clone(), consumed.clone(), peak.clone());
            Channel::new(move |body| {
                if let InvokeResponseBody::Raw(bytes) = body {
                    let s = sent.fetch_add(bytes.len(), SeqCst) + bytes.len();
                    peak.fetch_max(s - consumed.load(SeqCst), SeqCst);
                    out.lock().unwrap().extend_from_slice(&bytes);
                }
                Ok(())
            })
        };
        let id = ssh_open_shell(
            app().clone(),
            app().state(),
            app().state(),
            c.clone(),
            80,
            24,
            on_data,
            None,
        )
        .await
        .unwrap();
        // Emulated xterm: consumes RATE bytes/s and acknowledges what it consumed, as TerminalPane does.
        let reader = {
            let (id, sent, consumed) = (id.clone(), sent.clone(), consumed.clone());
            tokio::spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                    let was = consumed.load(SeqCst);
                    let now = (was + RATE / 100).min(sent.load(SeqCst));
                    consumed.store(now, SeqCst);
                    if now > was {
                        term::term_ack(app().state(), id.clone(), now - was, 0);
                    }
                }
            })
        };
        term::term_write(app().state(), id.clone(), format!("seq 1 {n}\n")).unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
        let t = Instant::now();
        other.write("echo still-responsive\n");
        other.wait_for(b"\r\nstill-responsive\r\n").await;
        let other_ms = t.elapsed().as_millis();

        // Progress-based: on a loaded runner the server's PTY (not the emulated xterm) can be the bottleneck, so a
        // fixed deadline was flaky. A stall is WAIT without a byte sent or consumed; the overall cap catches a trickle.
        let started = Instant::now();
        let (mut progress, mut last_progress) = ((0, 0), Instant::now());
        loop {
            let done = {
                let o = out.lock().unwrap();
                find(&o[o.len().saturating_sub(4096)..], &tail).is_some()
            };
            let now = (sent.load(SeqCst), consumed.load(SeqCst));
            if done && now.0 == now.1 {
                break;
            }
            if now != progress {
                (progress, last_progress) = (now, Instant::now());
            }
            assert!(
                last_progress.elapsed() < WAIT && started.elapsed() < 8 * WAIT,
                "{}: flood timed out after {:?} (no progress for {:?}): sent {} of {} bytes, consumed {}, \
                 peak in flight {}, tail seen {done}",
                b.name,
                started.elapsed(),
                last_progress.elapsed(),
                now.0,
                expected.len(),
                now.1,
                peak.load(SeqCst)
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        println!("flood {}: drained in {:?}", b.name, started.elapsed());
        reader.abort();
        let peak = peak.load(SeqCst);
        println!(
            "flood {}: {} bytes, peak in flight {peak}, other shell echo {other_ms} ms",
            b.name,
            expected.len()
        );
        let out = std::mem::take(&mut *out.lock().unwrap());
        // Output beyond the queue limit is dropped oldest-first: the newest output must arrive intact and in order.
        let start = find(&out, b"\n1\r\n2\r\n").expect("start of seq") + 1;
        let end = out
            .windows(tail.len())
            .rposition(|w| *w == tail[..])
            .expect("end of seq")
            + tail.len();
        let got = &out[start..end];
        let newest = got.len().min(8 * 1024 * 1024);
        assert!(
            expected.ends_with(&got[got.len() - newest..]),
            "{}: newest output corrupted or out of order",
            b.name
        );
        println!(
            "flood {}: {} bytes dropped",
            b.name,
            expected.len() - got.len()
        );
        // A chunk is joined from SSH packets (up to 32 KiB) until it reaches `FLUSH_MAX_BYTES`
        assert!(
            peak <= term::FLOW_HIGH + term::FLUSH_MAX_BYTES + 32 * 1024,
            "{}: {peak} bytes in flight",
            b.name
        );
        assert!(
            other_ms < 2000,
            "{}: other shell stalled {other_ms} ms",
            b.name
        );
        disconnect(&c).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn concurrent_connections_independent_shells() {
    const N: usize = 4;
    for b in backends().await {
        // The first connection trusts the host key; then all at once.
        disconnect(&connect_ok(&req(&b)).await).await;
        let mut set = tokio::task::JoinSet::new();
        for _ in 0..N {
            let r = req(&b);
            set.spawn(async move { connect_ok(&r).await });
        }
        let mut conns = Vec::new();
        while let Some(c) = set.join_next().await {
            conns.push(c.unwrap());
        }
        let mut shells = Vec::new();
        for c in &conns {
            shells.push(Shell::open(c, 80, 24).await);
        }
        for (i, sh) in shells.iter().enumerate() {
            sh.write(&format!("echo shell-{i}-marker\n"));
        }
        for (i, sh) in shells.iter().enumerate() {
            sh.wait_for(format!("\r\nshell-{i}-marker\r\n").as_bytes())
                .await;
        }
        for (i, sh) in shells.iter().enumerate() {
            let out = sh.out.lock().unwrap().clone();
            for j in (0..N).filter(|j| *j != i) {
                assert!(
                    find(&out, format!("shell-{j}-").as_bytes()).is_none(),
                    "{}: outputs got mixed",
                    b.name
                );
            }
        }
        // Closing one does not affect the others.
        disconnect(&conns[0]).await;
        for (i, sh) in shells.iter().enumerate().skip(1) {
            sh.write(&format!("echo second-{i}\n"));
            sh.wait_for(format!("\r\nsecond-{i}\r\n").as_bytes()).await;
        }
        for c in &conns[1..] {
            disconnect(c).await;
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn multiple_shells_and_resize() {
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let (a, z) = (Shell::open(&c, 80, 24).await, Shell::open(&c, 80, 24).await);
        a.write("stty size\n");
        a.wait_for(b"\r\n24 80\r\n").await;
        a.resize(100, 30);
        a.write("stty size\n");
        a.wait_for(b"\r\n30 100\r\n").await;
        // A size of 0 is ignored.
        term::term_resize(app().state(), a.id.clone(), 0, 0).unwrap();
        z.write("stty size\n");
        z.write("echo z-done\n");
        z.wait_for(b"\r\nz-done\r\n").await;
        let out = z.out.lock().unwrap().clone();
        assert!(
            find(&out, b"\r\n24 80\r\n").is_some() && find(&out, b"30 100").is_none(),
            "{}",
            b.name
        );
        term::term_close(app().state(), a.id.clone()).unwrap();
        assert!(term::term_write(app().state(), a.id.clone(), "x".into()).is_err());
        z.write("echo still-open\n");
        z.wait_for(b"\r\nstill-open\r\n").await;
        disconnect(&c).await;
    }
}

/// ~2.9 MB of output arrives complete and in order; then bytes 0..=255 (with the PTY's `\n`→`\r\n` translation).
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn large_and_binary_output() {
    const N: u32 = 400_000;
    let expected: Vec<u8> = (1..=N)
        .flat_map(|i| format!("{i}\r\n").into_bytes())
        .collect();
    let tail = format!("\r\n{N}\r\n").into_bytes();
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let sh = Shell::open(&c, 80, 24).await;
        sh.write(&format!("seq 1 {N}\n"));
        wait_until("end of seq output", || {
            let out = sh.out.lock().unwrap();
            out.len() >= expected.len()
                && find(&out[out.len().saturating_sub(4096)..], &tail).is_some()
        })
        .await;
        let out = std::mem::take(&mut *sh.out.lock().unwrap());
        let start = find(&out, b"\n1\r\n2\r\n").expect("start of seq") + 1;
        assert!(
            out.len() >= start + expected.len(),
            "{}: output incomplete",
            b.name
        );
        assert!(
            out[start..start + expected.len()] == expected[..],
            "{}: output corrupted or out of order",
            b.name
        );

        let bytes = onlcr(&(0..=255u8).collect::<Vec<_>>());
        sh.write(&bytes_command(&b));
        sh.wait_for(&bytes).await;
        disconnect(&c).await;
    }
}

/// The server goes silent (TCP open, no replies): when keepalives go unanswered the connection closes with a reason.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn keepalive_detects_silent_server() {
    let (listener, closed) = collect("ssh-closed").await;
    for b in backends().await {
        let proxy = Proxy::start((b.host.clone(), b.port)).await;
        let mut r = req(&b);
        r["host"] = "127.0.0.1".into();
        r["port"] = proxy.port.into();
        let c = connect_ok(&r).await;
        let sh = Shell::open(&c, 80, 24).await;
        proxy.freeze();
        let reason = wait_event(&closed, "connId", &c).await["reason"].clone();
        assert!(
            reason
                .as_str()
                .is_some_and(|r| r.starts_with("err.ssh.lost")),
            "{}: {reason}",
            b.name
        );
        assert!(app().state::<SshState>().handle(&c).is_err());
        // Channel close is handled in the reader task; the terminal entry is dropped.
        wait_until("terminal close", || {
            term::term_write(app().state(), sh.id.clone(), "x".into()).is_err()
        })
        .await;
    }
    app().unlisten(listener);
}

/// With keepalive off, a probe still finds a silent server within PROBE_TIMEOUT; a healthy connection stays open.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn probe_detects_silent_server() {
    let (listener, closed) = collect("ssh-closed").await;
    let b = in_process(Opts::default()).await;
    let proxy = Proxy::start((b.host.clone(), b.port)).await;
    let mut r = req(&b);
    r["host"] = "127.0.0.1".into();
    r["port"] = proxy.port.into();
    r["keepaliveSecs"] = json!(0);
    let c = connect_ok(&r).await;

    ssh_probe(app().clone(), c.clone()).await.unwrap();
    assert!(app().state::<SshState>().handle(&c).is_ok());

    proxy.freeze();
    let started = Instant::now();
    ssh_probe(app().clone(), c.clone()).await.unwrap();
    assert!(started.elapsed() < PROBE_TIMEOUT + Duration::from_secs(1));
    assert_eq!(
        wait_event(&closed, "connId", &c).await["reason"],
        "err.ssh.lost"
    );
    assert!(app().state::<SshState>().handle(&c).is_err());
    assert_eq!(
        ssh_probe(app().clone(), c).await.unwrap_err(),
        "err.ssh.notFound"
    );
    app().unlisten(listener);
}

/// On a slow link the answer to a probe waits behind terminal output: bytes still arrive, so the connection stays open.
/// Once nothing arrives any more it is closed within PROBE_TIMEOUT, also with output on its way.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn probe_keeps_a_slow_connection_that_prints() {
    let target = in_process(Opts::default()).await;
    let mut jump = in_process(Opts::default()).await;
    for via_jump in [false, true] {
        let first = if via_jump { &jump } else { &target };
        let proxy = Proxy::start_slow((first.host.clone(), first.port)).await;
        let mut r = req(&target);
        if via_jump {
            jump.port = proxy.port;
            r["jumpProfileId"] = save_profile(&jump, None, Some(&jump.key)).into();
        } else {
            r["port"] = proxy.port.into();
        }
        let c = connect_ok(&r).await;
        let sh = Shell::open(&c, 80, 24).await;
        sh.write("seq 1 100000000\n");
        // Over 3 s of output on this link, all of it ahead of the answer
        wait_until("output waiting on the slow link", || {
            proxy.queued.load(std::sync::atomic::Ordering::Relaxed) >= 512 * 1024
        })
        .await;
        let started = Instant::now();
        ssh_probe(app().clone(), c.clone()).await.unwrap();
        assert!(
            started.elapsed() >= PROBE_TIMEOUT,
            "the answer did not wait"
        );
        assert!(app().state::<SshState>().handle(&c).is_ok());
        proxy.freeze();
        let started = Instant::now();
        ssh_probe(app().clone(), c.clone()).await.unwrap();
        assert!(started.elapsed() < PROBE_TIMEOUT + Duration::from_secs(1));
        assert!(app().state::<SshState>().handle(&c).is_err());
    }
}

/// A server that hangs after its banner: the connect times out and ends its connection, also a ProxyCommand's process.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn timed_out_connect_ends_its_connection() {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (mut s, _) = l.accept().await.unwrap();
        s.write_all(b"SSH-2.0-test\r\n").await.unwrap();
        let _ = s.read_to_end(&mut Vec::new()).await;
    });
    let b = in_process(Opts::default()).await;
    let mut r = req(&b);
    r["port"] = port.into();
    assert_eq!(drive(&r, None).await.unwrap_err(), "Err(err.ssh.timeout)");
    tokio::time::timeout(Duration::from_secs(2), server)
        .await
        .expect("the socket stayed open")
        .unwrap();

    let pid_file = local_temp().join("pid");
    r["proxyCommand"] = format!(
        "sh -c 'echo $$ > {}; echo SSH-2.0-test; exec sleep 60'",
        pid_file.display()
    )
    .into();
    r["automaticReconnect"] = true.into();
    assert!(connect(&r).await.is_err());
    let pid = std::fs::read_to_string(&pid_file).unwrap();
    wait_until("end of the ProxyCommand", || {
        !Path::new("/proc").join(pid.trim()).exists()
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn connect_errors() {
    let b = in_process(Opts::default()).await;
    let with = |k: &str, v: Value| {
        let mut r = req(&b);
        r[k] = v;
        r
    };

    // Closed port: immediate error.
    let res = connect(&with("port", free_port().into())).await;
    assert!(
        res.as_ref()
            .is_err_and(|e| e.starts_with("err.ssh.connect|")),
        "{}",
        show(&res)
    );

    // Unresolvable name (.invalid never resolves).
    let res = connect(&with("host", "xaxa-e2e-missing.invalid".into())).await;
    assert!(
        res.as_ref()
            .is_err_and(|e| e.starts_with("err.ssh.connect|") || e == "err.ssh.timeout"),
        "{}",
        show(&res)
    );

    // Server that accepts the connection but never talks: timeout.
    let silent = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let start = Instant::now();
    let res = connect(&with("port", silent.local_addr().unwrap().port().into())).await;
    assert!(
        matches!(&res, Err(e) if e == "err.ssh.timeout"),
        "{}",
        show(&res)
    );
    assert!(start.elapsed() < CONNECT_TIMEOUT + Duration::from_secs(5));
    drop(silent);

    // Server that completes the handshake but never answers the password request: timeout (SSH-04).
    let stalled = in_process(Opts {
        stall_auth: true,
        ..Opts::default()
    })
    .await;
    if let Ok(ConnectResult::HostKeyUnknown {
        host, fingerprint, ..
    }) = connect(&req(&stalled)).await
    {
        trust(&host, stalled.port, &fingerprint, false).unwrap();
    }
    let start = Instant::now();
    let res = connect(&req(&stalled)).await;
    assert!(
        matches!(&res, Err(e) if e == "err.ssh.timeout"),
        "{}",
        show(&res)
    );
    assert!(start.elapsed() < CONNECT_TIMEOUT * 2 + Duration::from_secs(5));

    // Invalid inputs are rejected before touching the network.
    for (k, v, msg) in [
        ("host", json!("a b"), "err.ssh.invalidHost"),
        ("host", json!("alice@host"), "err.ssh.invalidHost"),
        ("port", json!(0), "err.common.port"),
        ("port", json!(70000), "err.common.port"),
        ("username", json!(""), "err.ssh.usernameRequired"),
    ] {
        let res = connect(&with(k, v)).await;
        assert!(matches!(&res, Err(e) if e == msg), "{k}: {}", show(&res));
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn auth_rejections() {
    let other = local_temp().join("other_key");
    let k = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    std::fs::write(&other, k.to_openssh(LineEnding::LF).unwrap().as_bytes()).unwrap();
    let other = other.to_string_lossy().into_owned();
    let failed = |res: &CmdResult<ConnectResult>, text: &str| matches!(res, Ok(ConnectResult::AuthFailed { message, hop: HOP_TARGET, .. }) if message.contains(text));

    for b in backends().await {
        disconnect(&connect_ok(&req(&b)).await).await;
        let mut r = req(&b);
        r["username"] = "xaxa-missing".into();
        let res = connect(&r).await;
        assert!(
            failed(&res, "err.ssh.badPassword"),
            "{}: {}",
            b.name,
            show(&res)
        );
        let res = connect(&key_req(&b, &other, None)).await;
        assert!(
            failed(&res, "err.ssh.keyRejected"),
            "{}: {}",
            b.name,
            show(&res)
        );
        #[cfg(unix)]
        {
            // No agent in this test (SSH_AUTH_SOCK points to a nonexistent path).
            let mut r = req(&b);
            r["auth"] = "agent".into();
            let res = connect(&r).await;
            assert!(
                failed(&res, "err.ssh.agentConnect|"),
                "{}: {}",
                b.name,
                show(&res)
            );
        }
        let res = connect(&key_req(
            &b,
            &work_dir().join("missing").to_string_lossy(),
            None,
        ))
        .await;
        assert!(
            res.as_ref()
                .is_err_and(|e| e.starts_with("err.ssh.keyFileRead|")),
            "{}",
            show(&res)
        );
        let res = connect(&key_req(&b, "", None)).await;
        assert!(
            matches!(&res, Err(e) if e == "err.ssh.noKeyFile"),
            "{}",
            show(&res)
        );
    }

    // Key gives partial success, then the account password is asked; a wrong one is asked again in the same login.
    let b = in_process(Opts {
        key_then_password: true,
        ..Default::default()
    })
    .await;
    let r = key_req(&b, &b.key, None);
    let Ok(ConnectResult::HostKeyUnknown { fingerprint, .. }) = connect(&r).await else {
        panic!("expected an unknown key");
    };
    trust(&b.host, b.port, &fingerprint, false).unwrap();
    let ask = |res: CmdResult<ConnectResult>, said: &str| match res {
        Ok(ConnectResult::NeedInteractive {
            pending_id,
            instructions,
            prompts,
            ..
        }) if instructions == said
            && prompts.len() == 1
            && prompts[0].text == "connect.password" =>
        {
            pending_id
        }
        other => panic!("expected a password prompt: {}", show(&other)),
    };
    let id = ask(connect(&r).await, "");
    let id = ask(respond(&id, &["wrong"]).await, "err.ssh.badPassword");
    let Ok(ConnectResult::Connected { conn_id, .. }) = respond(&id, &[&b.password]).await else {
        panic!("the right password after the key should connect");
    };
    disconnect(&conn_id).await;
    // Three wrong passwords end the login.
    let id = ask(connect(&r).await, "");
    let id = ask(respond(&id, &["wrong"]).await, "err.ssh.badPassword");
    let id = ask(respond(&id, &["wrong"]).await, "err.ssh.badPassword");
    let res = respond(&id, &["wrong"]).await;
    assert!(
        matches!(&res, Ok(ConnectResult::AuthFailed { message, .. }) if message == "err.ssh.badPassword"),
        "{}",
        show(&res)
    );
}

/// Without an agent the default key files are tried, like `ssh` does; one the server does not know changes nothing.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn agent_login_falls_back_to_the_default_key_files() {
    let b = in_process(Opts::default()).await;
    let _ = std::fs::remove_file(agent_sock());
    let file = home_dir().join(".ssh").join("id_ed25519");
    let mut r = req(&b);
    r["auth"] = "agent".into();
    r["secret"] = Value::Null;
    let res = drive(&r, None).await;
    assert!(
        res.as_ref()
            .is_err_and(|e| e.contains("err.ssh.agentConnect")),
        "{res:?}"
    );
    std::fs::copy(&b.key, &file).unwrap();
    let res = drive(&r, None).await;
    std::fs::remove_file(&file).unwrap();
    disconnect(&res.unwrap().0).await;
}

/// A ProxyCommand waiting for a login gets more time, and what it printed is shown when the time is up.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn proxy_command_timeout_shows_what_the_command_said() {
    let b = in_process(Opts::default()).await;
    let mut r = req(&b);
    r["proxyCommand"] = "sh -c 'echo open https://login.example.com >&2; sleep 30'".into();
    let start = std::time::Instant::now();
    let res = connect(&r).await;
    assert!(
        matches!(&res, Err(e) if e.contains("open https://login.example.com")),
        "{}",
        show(&res)
    );
    assert!(start.elapsed() > CONNECT_TIMEOUT);
    // Nobody is there to log in during an automatic reconnect.
    r["automaticReconnect"] = true.into();
    let start = std::time::Instant::now();
    assert!(connect(&r).await.is_err());
    assert!(start.elapsed() < PROXY_COMMAND_TIMEOUT);
}

/// Parallel signature requests (agent forwarding) are asked one after another instead of being refused.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn agent_signature_requests_wait_for_their_turn() {
    let b = in_process(Opts::default()).await;
    let c = connect_ok(&req(&b)).await;
    let open = || {
        let state = app().state::<SshState>();
        let request = state.sign_request.lock().unwrap();
        request.as_ref().map(|(id, _)| id.clone())
    };
    let ask = || {
        let c = c.clone();
        tokio::spawn(async move { approve_signature(app(), &c, "host", "SHA256:x").await })
    };
    let calls = [ask(), ask()];
    let mut answered: Vec<String> = Vec::new();
    for allow in [true, false] {
        wait_until("signature request", || {
            open().is_some_and(|id| !answered.contains(&id))
        })
        .await;
        let id = open().unwrap();
        ssh_sign_reply(app().state(), id.clone(), allow);
        answered.push(id);
    }
    let [first, second] = calls;
    assert_ne!(first.await.unwrap(), second.await.unwrap());
    disconnect(&c).await;
}

/// An agent that accepts the socket but never answers (gpg-agent stuck in scdaemon) must not hang the connect.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn hung_agent_times_out() {
    let _ = app(); // So the work_dir reset does not delete the agent socket.
    let sock = agent_sock();
    let _ = std::fs::remove_file(&sock);
    let listener = tokio::net::UnixListener::bind(&sock).unwrap();
    let hold = tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((s, _)) = listener.accept().await {
            held.push(s);
        }
    });
    let b = in_process(Opts::default()).await;
    let mut r = req(&b);
    r["auth"] = "agent".into();
    r["secret"] = Value::Null;
    let res = tokio::time::timeout(Duration::from_secs(20), drive(&r, None))
        .await
        .expect("ssh_connect hung on an unresponsive agent");
    assert_eq!(res.unwrap_err(), "Err(err.ssh.timeout)");
    hold.abort();
    let _ = std::fs::remove_file(&sock);
}

/// An agent that closes the connection instead of listing its keys (a relay whose other end is gone) counts as not
/// running: the default key files are tried, and its error is shown if they do not help.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn broken_agent_falls_back_to_the_default_key_files() {
    let _ = app(); // So the work_dir reset does not delete the agent socket.
    let sock = agent_sock();
    let _ = std::fs::remove_file(&sock);
    let listener = tokio::net::UnixListener::bind(&sock).unwrap();
    let close = tokio::spawn(async move { while listener.accept().await.is_ok() {} });
    let b = in_process(Opts::default()).await;
    let mut r = req(&b);
    r["auth"] = "agent".into();
    r["secret"] = Value::Null;
    let without_files = drive(&r, None).await;
    let file = home_dir().join(".ssh").join("id_ed25519");
    std::fs::copy(&b.key, &file).unwrap();
    let with_file = drive(&r, None).await;
    std::fs::remove_file(&file).unwrap();
    close.abort();
    let _ = std::fs::remove_file(&sock);
    assert!(
        without_files
            .as_ref()
            .is_err_and(|e| e.contains("err.ssh.agentError")),
        "{without_files:?}"
    );
    disconnect(&with_file.unwrap().0).await;
}

/// Agent login: the test's own ssh-agent (the user's agent is untouched); skipped without ssh-agent.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn agent_auth() {
    use std::process::{Command, Stdio};
    let _ = app(); // So the work_dir reset does not delete the agent socket.
    let sock = agent_sock();
    let _ = std::fs::remove_file(&sock);
    let Ok(agent) = Command::new("ssh-agent")
        .arg("-D")
        .arg("-a")
        .arg(&sock)
        .stdout(Stdio::null())
        .spawn()
    else {
        eprintln!("ssh-agent not found; agent test skipped");
        return;
    };
    struct Kill(std::process::Child);
    impl Drop for Kill {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let _agent = Kill(agent);
    wait_until("agent socket", || {
        std::os::unix::net::UnixStream::connect(&sock).is_ok()
    })
    .await;

    for b in backends().await {
        let add = Command::new("ssh-add")
            .arg(&b.key)
            .env("SSH_AUTH_SOCK", &sock)
            .output()
            .unwrap();
        assert!(
            add.status.success(),
            "ssh-add failed: {}",
            String::from_utf8_lossy(&add.stderr)
        );
        let mut r = req(&b);
        r["auth"] = "agent".into();
        r["secret"] = Value::Null;
        let c = connect_ok(&r).await;
        Shell::open(&c, 80, 24).await;
        disconnect(&c).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: DISPLAY"]
async fn host_certificate_connects_only_with_matching_ca() {
    use russh::keys::{Algorithm, PrivateKey};
    let ca = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    let b = in_process(Opts {
        host_ca: Some(ca.clone()),
        ..Default::default()
    })
    .await;
    let pattern = host_pattern(&b.host, b.port);
    let authority = ca.public_key().to_openssh().unwrap();
    let entry = format!("@cert-authority {pattern} {authority}\n");
    edit_known_hosts(|t| format!("{entry}{t}"));
    let Ok(ConnectResult::Connected { conn_id, .. }) = connect(&req(&b)).await else {
        panic!("a valid certificate was not accepted");
    };
    disconnect(&conn_id).await;
    let revoked = format!("@revoked {pattern} {authority}\n");
    edit_known_hosts(|t| format!("{revoked}{t}"));
    assert!(matches!(connect(&req(&b)).await, Err(e) if e == "err.ssh.hostCertificate"));
    edit_known_hosts(|t| t.replace(&entry, "").replace(&revoked, ""));
}

/// The user's ~/.ssh/known_hosts is read-only: a key there is trusted, a stale key gives a
/// "changed" warning, confirmations go to the vault and the file is left untouched.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn user_known_hosts_read_only() {
    let file = home_dir().join(".ssh").join("known_hosts");
    let (known, stale_srv) = (
        in_process(Opts::default()).await,
        in_process(Opts::default()).await,
    );
    let stale = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    let text = add_known_host(
        "# user file\n",
        &known.host,
        known.port,
        &known.server.as_ref().unwrap().host_key,
        false,
    )
    .unwrap();
    let text = add_known_host(
        &text,
        &stale_srv.host,
        stale_srv.port,
        stale.public_key(),
        false,
    )
    .unwrap();
    std::fs::write(&file, &text).unwrap();
    let in_vault = |b: &Backend| {
        let pattern = host_pattern(&b.host, b.port);
        vault::known_hosts_get()
            .unwrap()
            .lines()
            .any(|l| line_matches(l, &pattern))
    };

    let res = connect(&req(&known)).await;
    let Ok(ConnectResult::Connected { conn_id, kex, .. }) = res else {
        panic!("key in the user file should be trusted: {}", show(&res));
    };
    // The negotiated key exchange is reported for the post-quantum marker
    assert_eq!(kex.as_deref(), Some("mlkem768x25519-sha256"));
    disconnect(&conn_id).await;
    assert!(!in_vault(&known), "must not be copied to the vault");

    let res = connect(&req(&stale_srv)).await;
    let Ok(ConnectResult::HostKeyChanged {
        fingerprint: fp,
        previous_fingerprint,
        ..
    }) = res
    else {
        panic!("expected a changed key: {}", show(&res));
    };
    assert_eq!(previous_fingerprint, fingerprint(stale.public_key()));
    assert!(trust(&stale_srv.host, stale_srv.port, &fp, false).is_err());
    trust(&stale_srv.host, stale_srv.port, &fp, true).unwrap();
    assert!(in_vault(&stale_srv));
    let res = connect(&req(&stale_srv)).await;
    let Ok(ConnectResult::Connected { conn_id, .. }) = res else {
        panic!("{}", show(&res));
    };
    disconnect(&conn_id).await;
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        text,
        "user known_hosts changed"
    );
    std::fs::remove_file(&file).unwrap();
}

/// Jump host with key auth: the jump host key is asked first, then the target's; nested (multi-hop) jumps connect.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn proxy_jump_key_auth_and_host_prompts() {
    let (jump, target) = (
        in_process(Opts::default()).await,
        in_process(Opts::default()).await,
    );
    let jump_profile = save_profile(&jump, None, Some(&jump.key));
    let mut r = req(&target);
    r["jumpProfileId"] = jump_profile.as_str().into();
    let mut asked = Vec::new();
    let conn_id = loop {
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
    std::fs::write(
        target.server.as_ref().unwrap().root.join("target-marker"),
        "",
    )
    .unwrap();
    let s = Sftp(conn_id.clone());
    assert!(
        s.names(&s.home().await)
            .await
            .contains(&"target-marker".to_string())
    );
    disconnect(&conn_id).await;

    // Multi-hop: the target <- nested <- jump_profile chain connects.
    let nested = save_profile(&jump, Some(&jump_profile), Some(&jump.key));
    r["jumpProfileId"] = nested.as_str().into();
    let res = connect(&r).await;
    let Ok(ConnectResult::Connected { conn_id, .. }) = res else {
        panic!("{}", show(&res));
    };
    disconnect(&conn_id).await;

    // External: same OpenSSH server as jump host with a key, target with a password.
    if let (Some(j), Some(t)) = (external(), external()) {
        let p = save_profile(&j, None, Some(&j.key));
        let mut r = req(&t);
        r["jumpProfileId"] = p.as_str().into();
        let c = connect_ok(&r).await;
        assert!(!Sftp(c.clone()).home().await.is_empty());
        disconnect(&c).await;
    }
}

/// An unanswered 2FA prompt makes the login fail once the wait (AUTH_TIMEOUT, shortened in tests) expires.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn interactive_auth_expires() {
    let b = in_process(Opts {
        otp: true,
        ..Default::default()
    })
    .await;
    let r = req(&b);
    if let Ok(ConnectResult::HostKeyUnknown { fingerprint, .. }) = connect(&r).await {
        trust(&b.host, b.port, &fingerprint, false).unwrap();
    }
    let Ok(ConnectResult::NeedInteractive { pending_id, .. }) = connect(&r).await else {
        panic!("expected a 2FA prompt");
    };
    let waiting = || {
        app()
            .state::<SshState>()
            .auth_waiters
            .lock()
            .unwrap()
            .contains_key(&pending_id)
    };
    assert!(waiting());
    let start = Instant::now();
    wait_until("wait to expire", || !waiting()).await;
    assert!(start.elapsed() + Duration::from_millis(100) >= AUTH_TIMEOUT);
    let res = respond(&pending_id, &[OTP]).await;
    assert!(
        res.as_ref().is_err_and(|e| e == "err.ssh.authExpired"),
        "{}",
        show(&res)
    );
}

/// A server that cannot run the command is not asked for ever; a single odd answer does not end the status yet.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn server_stats_without_a_posix_shell() {
    let get = |c: &str| stats::ssh_stats(app().state(), app().state(), c.to_string(), false);
    for out in ["", "% Unknown command\r\n"] {
        let b = in_process(Opts {
            exec_output: Some(out),
            ..Default::default()
        })
        .await;
        let c = connect_ok(&req(&b)).await;
        assert_eq!(get(&c).await.unwrap_err(), "err.stats.failed");
        assert_eq!(get(&c).await.unwrap_err(), "err.stats.unsupported");
        disconnect(&c).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn server_stats() {
    let get = |c: &str| stats::ssh_stats(app().state(), app().state(), c.to_string(), true);
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let first = get(&c).await.unwrap();
        let second = get(&c).await.unwrap();
        if b.server.is_some() {
            // Fixed output (server::stats_output): the second call looks like 1 s later.
            let v = serde_json::to_value(&first).unwrap();
            assert_eq!(
                v,
                json!({
                    "hostname": "xaxa-test", "cpu": null, "cores": 4, "load1": 0.25,
                    "memTotal": 2048000u64 * 1024, "memUsed": 512000u64 * 1024, "netRx": null, "netTx": null,
                    "uptime": 1000, "users": [{"name": "xaxa", "sessions": 1}],
                    "disks": [{"mount": "/", "total": 1000 * 1024, "used": 400 * 1024}],
                    "ports": [],
                })
            );
            assert_eq!(
                (second.cpu, second.net_rx, second.net_tx),
                (Some(40.0), Some(2000.0), Some(1000.0))
            );
            assert_eq!(second.uptime, 1001);
        } else {
            assert!(!first.hostname.is_empty() && first.cores > 0, "{first:?}");
            assert!(
                first.mem_total > 0 && first.mem_used <= first.mem_total,
                "{first:?}"
            );
            assert!(second.uptime >= first.uptime);
        }
        disconnect(&c).await;
        assert!(get(&c).await.is_err());
    }
}

/// ssh-copy-id: the public key is appended to the remote `~/.ssh/authorized_keys` once (never twice),
/// dir/file permissions are strict; an invalid path or key is rejected without running a command.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn ssh_copy_id_appends_once() {
    let dir = local_temp();
    let key =
        russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519).unwrap();
    let line = key.public_key().to_openssh().unwrap();
    let pub_path = dir.join("id_test.pub");
    std::fs::write(&pub_path, format!("{line}\n")).unwrap();
    let bad = dir.join("broken.pub");
    std::fs::write(&bad, "ssh-ed25519 broken; rm -rf ~\n").unwrap();
    let copy = |c: &str, p: &str| crate::keygen::ssh_copy_id(app().state(), c.into(), p.into());

    for b in backends().await {
        // The external OpenSSH container mounts authorized_keys read-only; in-process server only
        if b.server.is_none() {
            continue;
        }
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        let ssh_dir = format!("{}/.ssh", s.home().await.trim_end_matches('/'));
        for _ in 0..2 {
            copy(&c, &pub_path.to_string_lossy()).await.unwrap();
        }
        let text = s.read(&format!("{ssh_dir}/authorized_keys")).await.unwrap();
        assert_eq!(
            text.lines().filter(|l| *l == line).count(),
            1,
            "{}: {text}",
            b.name
        );
        let perms = |name: &str, list: &[crate::types::FileEntry]| {
            list.iter()
                .find(|e| e.name == name)
                .and_then(|e| e.perms)
                .map(|p| p & 0o777)
        };
        let home_list = s.list(&s.home().await).await.unwrap();
        assert_eq!(perms(".ssh", &home_list), Some(0o700), "{}", b.name);
        let ssh_list = s.list(&ssh_dir).await.unwrap();
        assert_eq!(
            perms("authorized_keys", &ssh_list),
            Some(0o600),
            "{}",
            b.name
        );

        assert_eq!(copy(&c, "  ").await, Err("err.fs.invalidPath".into()));
        assert_eq!(
            copy(&c, &bad.to_string_lossy()).await,
            Err("err.keygen.invalidPubKey".into())
        );
        let missing = copy(&c, &dir.join("missing.pub").to_string_lossy()).await;
        assert!(missing.is_err_and(|e| e.starts_with("err.fs.read|")));
        disconnect(&c).await;
    }
}

/// SOCKS5 proxy that requires RFC 1929 username/password, then relays to the requested IPv4 address.
async fn socks5_auth_proxy(user: &'static str, pass: &'static str) -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut c, _)) = l.accept().await {
            tokio::spawn(async move {
                let mut head = [0u8; 2];
                c.read_exact(&mut head).await?;
                let mut methods = vec![0u8; usize::from(head[1])];
                c.read_exact(&mut methods).await?;
                c.write_all(&[0x05, 0x02]).await?;
                // VER ULEN UNAME PLEN PASSWD
                let mut auth = vec![0u8; 2];
                c.read_exact(&mut auth).await?;
                let mut u = vec![0u8; usize::from(auth[1])];
                c.read_exact(&mut u).await?;
                let mut p = vec![0u8; usize::from(c.read_u8().await?)];
                c.read_exact(&mut p).await?;
                let ok = u == user.as_bytes() && p == pass.as_bytes();
                c.write_all(&[0x01, if ok { 0x00 } else { 0x01 }]).await?;
                if !ok {
                    return Ok(());
                }
                let mut req = [0u8; 10]; // VER CMD RSV ATYP=1 IPv4 PORT
                c.read_exact(&mut req).await?;
                let addr = SocketAddr::from((
                    [req[4], req[5], req[6], req[7]],
                    u16::from_be_bytes([req[8], req[9]]),
                ));
                let mut up = TcpStream::connect(addr).await?;
                c.write_all(&[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                    .await?;
                tokio::io::copy_bidirectional(&mut c, &mut up).await?;
                std::io::Result::Ok(())
            });
        }
    });
    port
}

/// The proxy password is asked (needSecret), a wrong one is reported, a typed one is saved to the profile and
/// reused; it is not sent to a proxy other than the profile's own and is dropped with the proxy.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn proxy_password_prompt_save_and_reuse() {
    let b = in_process(Opts::default()).await;
    let port = socks5_auth_proxy("alice", "s3cret").await;
    let proxy = json!({"kind": "socks5", "host": "127.0.0.1", "port": port, "username": "alice"});
    let id = save_profile(&b, None, None);
    let mut p = profiles::get(&id).unwrap();
    p.proxy = Some(serde_json::from_value(proxy.clone()).unwrap());
    profiles::profile_save(p.clone(), None).unwrap();
    let has_proxy_secret = || {
        let list = serde_json::to_value(profiles::profiles_list().unwrap()).unwrap();
        let me = list
            .as_array()
            .unwrap()
            .iter()
            .find(|x| x["id"] == id.as_str())
            .cloned();
        me.unwrap()["hasProxySecret"] == true
    };

    let mut r = req(&b);
    r["profileId"] = id.clone().into();
    r["proxy"] = proxy.clone();
    let res = connect(&r).await;
    assert!(
        matches!(
            &res,
            Ok(ConnectResult::NeedSecret {
                kind: "proxyPassword",
                hop: HOP_TARGET,
                ..
            })
        ),
        "{}",
        show(&res)
    );
    r["proxySecret"] = "wrong".into();
    let res = connect(&r).await;
    assert!(
        matches!(&res, Ok(ConnectResult::AuthFailed { message, .. }) if message == "err.ssh.proxyAuth"),
        "{}",
        show(&res)
    );

    r["proxySecret"] = "s3cret".into();
    r["saveProxySecret"] = true.into();
    disconnect(&connect_ok(&r).await).await;
    assert!(has_proxy_secret());

    // The saved one is used without a prompt
    r["proxySecret"] = Value::Null;
    r["saveProxySecret"] = false.into();
    disconnect(&connect_ok(&r).await).await;

    // Not for a proxy the profile doesn't use (same server under another name)
    let mut other = r.clone();
    other["proxy"]["host"] = "localhost".into();
    let res = connect(&other).await;
    assert!(
        matches!(
            &res,
            Ok(ConnectResult::NeedSecret {
                kind: "proxyPassword",
                ..
            })
        ),
        "{}",
        show(&res)
    );

    // Removing the proxy from the profile drops its password
    p.proxy = None;
    profiles::profile_save(p, None).unwrap();
    assert!(!has_proxy_secret());
    profiles::profile_delete(id).unwrap();
}
