//! Port forwarding: busy port, port released on stop, many clients and large data, SOCKS5 edge cases,
//! `forward-closed` when the connection drops.
use super::*;

fn local_spec(port: u16, dest: SocketAddr) -> Value {
    json!({"kind": "local", "bindHost": "127.0.0.1", "bindPort": port,
           "destHost": "127.0.0.1", "destPort": dest.port()})
}

async fn try_forward(conn_id: &str, spec: Value) -> CmdResult<String> {
    let spec = serde_json::from_value(spec).unwrap();
    forward::forward_start(
        app().clone(),
        app().state(),
        app().state(),
        conn_id.into(),
        spec,
    )
    .await
}

async fn stop_forward(id: &str) {
    forward::forward_stop(app().state(), id.into())
        .await
        .unwrap();
}

fn listed(id: &str) -> bool {
    forward::forward_list(app().state())
        .unwrap()
        .iter()
        .any(|f| serde_json::to_value(f).unwrap()["id"] == id)
}

fn traffic(id: &str) -> Value {
    let list = serde_json::to_value(forward::forward_list(app().state()).unwrap()).unwrap();
    let active = list.as_array().unwrap().iter().find(|f| f["id"] == id);
    active.unwrap()["traffic"].clone()
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn forward_bind_errors_and_port_reuse() {
    let echo = echo_server().await;
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let busy = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let busy_port = busy.local_addr().unwrap().port();
        let res = try_forward(&c, local_spec(busy_port, echo)).await;
        assert!(
            res.as_ref()
                .is_err_and(|e| e.starts_with("err.forward.inUse|")),
            "{res:?}"
        );
        drop(busy);
        for (k, v) in [
            ("bindHost", json!("bind.example")),
            ("bindPort", json!(0)),
            ("destHost", json!("a b")),
            ("destPort", json!(70000)),
        ] {
            let mut spec = local_spec(free_port(), echo);
            spec[k] = v;
            assert!(try_forward(&c, spec).await.is_err(), "{k}");
        }
        assert!(
            try_forward("no-such-conn", local_spec(free_port(), echo))
                .await
                .is_err()
        );

        // A stopped forward's port can be reused immediately.
        let port = free_port();
        for i in 0..20u8 {
            let id = try_forward(&c, local_spec(port, echo))
                .await
                .unwrap_or_else(|e| panic!("{}: round {i}: {e}", b.name));
            assert!(listed(&id));
            let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            echo_round_trip(&mut s, &[i; 100]).await;
            stop_forward(&id).await;
            assert!(!listed(&id));
        }
        // A stopped forward accepts no new connections.
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
        disconnect(&c).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn local_forward_many_clients() {
    let echo = echo_server().await;
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let port = free_port();
        let id = try_forward(&c, local_spec(port, echo)).await.unwrap();
        let mut set = tokio::task::JoinSet::new();
        for i in 0..8u32 {
            set.spawn(async move {
                let data = pattern(1024 * 1024, i);
                let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
                let (mut r, mut w) = s.split();
                let send = async {
                    w.write_all(&data).await.unwrap();
                    w.shutdown().await.unwrap();
                };
                let mut got = Vec::new();
                let recv = tokio::time::timeout(WAIT, r.read_to_end(&mut got));
                let (_, res) = tokio::join!(send, recv);
                assert!(
                    res.is_ok(),
                    "client {i}: timeout, {} bytes received",
                    got.len()
                );
                assert!(got == data, "client {i}: data corrupted");
            });
        }
        while let Some(r) = set.join_next().await {
            r.unwrap();
        }
        stop_forward(&id).await;
        disconnect(&c).await;
    }
}

/// Sends `total` bytes to every client and keeps the connection open.
async fn bulk_server(total: usize) -> SocketAddr {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = l.accept().await {
            tokio::spawn(async move {
                let chunk = vec![7u8; 64 * 1024];
                for _ in 0..total / chunk.len() {
                    if s.write_all(&chunk).await.is_err() {
                        return;
                    }
                }
                let _ = s.read_u8().await;
            });
        }
    });
    addr
}

/// A program that stops reading its tunnel must not stop the other channels of the connection.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn stalled_tunnel_client_leaves_the_shell_usable() {
    // Fits the buffer also with the in-process server's 8 KiB packets (OpenSSH sends 32 KiB).
    let bulk = bulk_server(8 * 1024 * 1024).await;
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let shell = Shell::open(&c, 80, 24).await;
        let port = free_port();
        let id = try_forward(&c, local_spec(port, bulk)).await.unwrap();
        let stalled = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        tokio::time::sleep(Duration::from_secs(2)).await;
        shell.write("echo still-responsive\n");
        shell.wait_for(b"\r\nstill-responsive\r\n").await;
        drop(stalled);
        stop_forward(&id).await;
        disconnect(&c).await;
    }
}

/// Past the buffer a stalled tunnel holds back the reply to a probe: the link is alive, so the connection stays open and
/// goes on once the program reads again.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn probe_keeps_a_connection_with_a_stalled_tunnel() {
    let bulk = bulk_server(256 * 1024 * 1024).await;
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let shell = Shell::open(&c, 80, 24).await;
        let port = free_port();
        let id = try_forward(&c, local_spec(port, bulk)).await.unwrap();
        let mut stalled = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        tokio::time::sleep(Duration::from_secs(3)).await;
        ssh_probe(app().clone(), c.clone()).await.unwrap();
        assert!(
            app().state::<SshState>().handle(&c).is_ok(),
            "{}: the probe closed a live connection",
            b.name
        );
        let drain = tokio::spawn(async move {
            let mut buf = vec![0u8; 256 * 1024];
            while stalled.read(&mut buf).await.is_ok_and(|n| n > 0) {}
        });
        shell.write("echo still-responsive\n");
        shell.wait_for(b"\r\nstill-responsive\r\n").await;
        drain.abort();
        stop_forward(&id).await;
        disconnect(&c).await;
    }
}

/// An answer sent in two small pieces must not wait for the program's delayed acknowledgement (40 ms on Linux).
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn local_forward_small_answers_are_not_held_back() {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = l.accept().await {
            s.set_nodelay(true).unwrap();
            tokio::spawn(async move {
                while s.read_u8().await.is_ok() {
                    s.write_all(b"head").await.unwrap();
                    tokio::time::sleep(Duration::from_millis(1)).await;
                    s.write_all(b"body").await.unwrap();
                }
            });
        }
    });
    // sshd sends without delay once the connection has a shell
    let b = in_process(Opts {
        nodelay: true,
        ..Default::default()
    })
    .await;
    let c = connect_ok(&req(&b)).await;
    let port = free_port();
    let id = try_forward(&c, local_spec(port, addr)).await.unwrap();
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.set_nodelay(true).unwrap();
    let mut took = Vec::new();
    for _ in 0..61 {
        let start = std::time::Instant::now();
        s.write_u8(1).await.unwrap();
        s.read_exact(&mut [0; 8]).await.unwrap();
        took.push(start.elapsed());
    }
    took.sort();
    assert!(
        took[30] < Duration::from_millis(30),
        "{}: {:?}",
        b.name,
        took[30]
    );
    stop_forward(&id).await;
    disconnect(&c).await;
}

/// Sends a SOCKS5 request; returns the first two bytes of the reply (version, code).
async fn socks(port: u16, greeting: &[u8], request: &[u8]) -> (TcpStream, Vec<u8>) {
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(greeting).await.unwrap();
    let mut hello = [0; 2];
    tokio::time::timeout(WAIT, s.read_exact(&mut hello))
        .await
        .unwrap()
        .unwrap();
    if hello[1] != 0 || request.is_empty() {
        return (s, hello.to_vec());
    }
    s.write_all(request).await.unwrap();
    let mut reply = [0; 10];
    tokio::time::timeout(WAIT, s.read_exact(&mut reply[..4]))
        .await
        .unwrap()
        .unwrap();
    // Bound address: IPv4 (4) or IPv6 (16) + port.
    let rest = if reply[3] == 4 { 18 } else { 6 };
    let mut tail = vec![0; rest];
    tokio::time::timeout(WAIT, s.read_exact(&mut tail))
        .await
        .unwrap()
        .unwrap();
    (s, reply[..2].to_vec())
}

fn connect_req(atyp: u8, addr: &[u8], port: u16) -> Vec<u8> {
    let mut r = vec![5, 1, 0, atyp];
    r.extend_from_slice(addr);
    r.extend_from_slice(&port.to_be_bytes());
    r
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn socks5_edge_cases() {
    let echo = echo_server().await;
    // Without IPv6 loopback (some containers) the IPv6 step is skipped.
    let echo6 = match TcpListener::bind("[::1]:0").await {
        Ok(l) => {
            let addr = l.local_addr().unwrap();
            tokio::spawn(async move {
                while let Ok((mut s, _)) = l.accept().await {
                    tokio::spawn(async move {
                        let (mut r, mut w) = s.split();
                        let _ = tokio::io::copy(&mut r, &mut w).await;
                    });
                }
            });
            Some(addr)
        }
        Err(_) => None,
    };
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let port = free_port();
        let id = try_forward(
            &c,
            json!({"kind": "dynamic", "bindHost": "localhost", "bindPort": port}),
        )
        .await
        .unwrap();
        let mut http = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        http.write_all(format!("CONNECT {echo} HTTP/1.1\r\nHost: {echo}\r\n\r\n").as_bytes())
            .await
            .unwrap();
        let expected = b"HTTP/1.1 200 Connection Established\r\n\r\n";
        let mut response = [0; 39];
        tokio::time::timeout(WAIT, http.read_exact(&mut response))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&response, expected);
        echo_round_trip(&mut http, b"connect").await;
        // The relay bumps a counter after the write, so the echo can arrive before the count does.
        wait_until("tunnel traffic counters reach [7, 7]", || {
            traffic(&id) == json!([7, 7])
        })
        .await;
        let ok = [5u8, 0];

        let mut domain = vec![9u8];
        domain.extend_from_slice(b"localhost");
        let (mut s, rep) = socks(port, &[5, 1, 0], &connect_req(3, &domain, echo.port())).await;
        assert_eq!(rep, ok, "{}: domain name", b.name);
        echo_round_trip(&mut s, b"domain-name").await;

        let (mut s, rep) = socks(
            port,
            &[5, 2, 2, 0],
            &connect_req(1, &[127, 0, 0, 1], echo.port()),
        )
        .await;
        assert_eq!(rep, ok, "{}: IPv4", b.name);
        echo_round_trip(&mut s, b"ipv4").await;

        if let Some(e6) = echo6 {
            let (mut s, rep) = socks(
                port,
                &[5, 1, 0],
                &connect_req(4, &std::net::Ipv6Addr::LOCALHOST.octets(), e6.port()),
            )
            .await;
            assert_eq!(rep, ok, "{}: IPv6", b.name);
            echo_round_trip(&mut s, b"ipv6").await;
        }

        // Username/password method only: "no acceptable methods".
        assert_eq!(socks(port, &[5, 1, 2], &[]).await.1, [5, 0xFF]);
        // BIND command not supported (7), unknown address type (8).
        let mut bind = connect_req(1, &[127, 0, 0, 1], echo.port());
        bind[1] = 2;
        assert_eq!(socks(port, &[5, 1, 0], &bind).await.1, [5, 7]);
        let (mut s, _) = socks(port, &[5, 1, 0], &[]).await;
        s.write_all(&[5, 1, 0, 9]).await.unwrap();
        let mut reply = [0; 10];
        tokio::time::timeout(WAIT, s.read_exact(&mut reply))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reply[..2], [5, 8]);
        // Target refuses the connection or the name is invalid: general failure (1).
        let refused = connect_req(1, &[127, 0, 0, 1], free_port());
        assert_eq!(
            socks(port, &[5, 1, 0], &refused).await.1,
            [5, 1],
            "{}: refusing target",
            b.name
        );
        let mut bad = vec![3u8];
        bad.extend_from_slice(b"a b");
        assert_eq!(
            socks(port, &[5, 1, 0], &connect_req(3, &bad, 80)).await.1,
            [5, 1]
        );

        stop_forward(&id).await;
        disconnect(&c).await;
    }
}

/// If the connection drops (TCP cut) all forwards close with `forward-closed` and the ports are released.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn forwards_closed_when_connection_drops() {
    let (closed_l, closed) = collect("forward-closed").await;
    let (ssh_l, ssh_closed) = collect("ssh-closed").await;
    let echo = echo_server().await;
    for b in backends().await {
        let proxy = Proxy::start((b.host.clone(), b.port)).await;
        let mut r = req(&b);
        r["host"] = "127.0.0.1".into();
        r["port"] = proxy.port.into();
        let c = connect_ok(&r).await;
        let (p1, p2) = (free_port(), free_port());
        let local = try_forward(&c, local_spec(p1, echo)).await.unwrap();
        let dynamic = try_forward(
            &c,
            json!({"kind": "dynamic", "bindHost": "127.0.0.1", "bindPort": p2}),
        )
        .await
        .unwrap();
        let mut s = TcpStream::connect(("127.0.0.1", p1)).await.unwrap();
        echo_round_trip(&mut s, b"before drop").await;

        drop(proxy);
        assert!(wait_event(&ssh_closed, "connId", &c).await["reason"].is_string());
        for id in [&local, &dynamic] {
            let e = wait_event(&closed, "forwardId", id).await;
            assert_eq!(e["error"], "err.ssh.closed", "{}", b.name);
            assert!(!listed(id));
        }
        // Ports released: they can be bound again.
        for p in [p1, p2] {
            std::net::TcpListener::bind(("127.0.0.1", p))
                .unwrap_or_else(|e| panic!("{}: port {p} not released: {e}", b.name));
        }
    }
    app().unlisten(closed_l);
    app().unlisten(ssh_l);
}

fn remote_spec(port: u16, dest: SocketAddr) -> Value {
    json!({"kind": "remote", "bindHost": "127.0.0.1", "bindPort": port,
           "destHost": "127.0.0.1", "destPort": dest.port()})
}

/// Server-side port of a listed forward (the one the server picked when port 0 was requested).
fn bound_port(id: &str) -> u16 {
    let list = serde_json::to_value(forward::forward_list(app().state()).unwrap()).unwrap();
    let f = list
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["id"] == id)
        .cloned();
    f.unwrap()["spec"]["bindPort"].as_u64().unwrap() as u16
}

/// Remote (-R) forward: a connection to the server port reaches the client-side target; for port 0 the
/// server-picked port is recorded; the same port cannot be opened twice; closes on stop and on disconnect.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn remote_forward_round_trip() {
    let (closed_l, closed) = collect("forward-closed").await;
    let echo = echo_server().await;
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;

        // Fixed port
        let fixed = free_port();
        let id = try_forward(&c, remote_spec(fixed, echo)).await.unwrap();
        assert_eq!(bound_port(&id), fixed, "{}", b.name);
        let mut s = TcpStream::connect(("127.0.0.1", fixed)).await.unwrap();
        echo_round_trip(&mut s, b"remote forward").await;
        let res = try_forward(&c, remote_spec(fixed, echo)).await;
        assert!(
            res.as_ref()
                .is_err_and(|e| e.starts_with("err.forward.inUse|")),
            "{}: {res:?}",
            b.name
        );
        drop(s);
        stop_forward(&id).await;
        assert!(!listed(&id));
        wait_until("remote forward port closes", || {
            std::net::TcpStream::connect(("127.0.0.1", fixed)).is_err()
        })
        .await;

        // Port 0: the server picks; two concurrent requests do not get each other's target
        let echo2 = echo_server().await;
        let (a, z) = tokio::join!(
            try_forward(&c, remote_spec(0, echo)),
            try_forward(&c, remote_spec(0, echo2))
        );
        let (a, z) = (a.unwrap(), z.unwrap());
        let (pa, pz) = (bound_port(&a), bound_port(&z));
        assert!(pa > 0 && pz > 0 && pa != pz, "{}: {pa} {pz}", b.name);
        for p in [pa, pz] {
            let mut s = TcpStream::connect(("127.0.0.1", p)).await.unwrap();
            echo_round_trip(&mut s, &pattern(64 * 1024, u32::from(p))).await;
        }

        // On disconnect, remote forwards drop with `forward-closed`
        disconnect(&c).await;
        for id in [&a, &z] {
            assert_eq!(
                wait_event(&closed, "forwardId", id).await["error"],
                "err.ssh.closed"
            );
            assert!(!listed(id));
        }
    }
    app().unlisten(closed_l);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn rejected_remote_stop_can_be_retried() {
    let backend = in_process(Opts {
        reject_first_forward_cancel: true,
        ..Opts::default()
    })
    .await;
    let conn = connect_ok(&req(&backend)).await;
    let echo = echo_server().await;
    let id = try_forward(&conn, remote_spec(0, echo)).await.unwrap();
    let port = bound_port(&id);
    let mut active = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    echo_round_trip(&mut active, b"first data").await;

    let result = forward::forward_stop(app().state(), id.clone()).await;
    assert!(result.is_err_and(|e| e.starts_with("err.forward.stop|")));
    assert!(listed(&id));
    let mut buf = [0; 1];
    assert!(matches!(
        tokio::time::timeout(WAIT, active.read(&mut buf)).await,
        Ok(Ok(0) | Err(_))
    ));
    assert!(
        app()
            .state::<forward::ForwardState>()
            .lookup_remote(&conn, "127.0.0.1", u32::from(port))
            .is_none()
    );

    stop_forward(&id).await;
    assert!(!listed(&id));
    wait_until("server closed the listening port", || {
        std::net::TcpStream::connect(("127.0.0.1", port)).is_err()
    })
    .await;
    disconnect(&conn).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn remote_stop_times_out_without_restoring_relay() {
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    let backend = in_process(Opts {
        forward_cancel_gate: Some(gate.clone()),
        reject_first_forward_cancel: true,
        ..Opts::default()
    })
    .await;
    let mut request = req(&backend);
    request["keepaliveSecs"] = json!(0);
    let conn = connect_ok(&request).await;
    let id = try_forward(&conn, remote_spec(0, echo_server().await))
        .await
        .unwrap();
    let port = bound_port(&id);
    let result = tokio::time::timeout(WAIT, forward::forward_stop(app().state(), id.clone())).await;
    assert!(result.is_ok_and(|result| result.is_err_and(|e| e.starts_with("err.forward.stop|"))));
    assert!(listed(&id));
    assert!(
        app()
            .state::<forward::ForwardState>()
            .lookup_remote(&conn, "127.0.0.1", u32::from(port))
            .is_none()
    );

    // The delayed rejection of the first request must not affect the second one's confirmation.
    gate.add_permits(1);
    tokio::join!(stop_forward(&id), stop_forward(&id));
    assert!(!listed(&id));
    disconnect(&conn).await;
}

/// Reads until the peer closes; panics if it stays open past WAIT.
async fn closed_by_peer(s: &mut TcpStream) {
    let mut sink = Vec::new();
    let _ = tokio::time::timeout(WAIT, s.read_to_end(&mut sink))
        .await
        .expect("forwarded connection not closed after its target went away");
}

/// The target of a forward dies: open client connections close, new ones close at once, the forward keeps
/// listening and works again once the target is back (local, SOCKS and remote forwards).
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn forwards_survive_a_dead_target() {
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dest = target.local_addr().unwrap();
        let (pl, pd) = (free_port(), free_port());
        let local = try_forward(&c, local_spec(pl, dest)).await.unwrap();
        let remote = try_forward(&c, remote_spec(0, dest)).await.unwrap();
        let pr = bound_port(&remote);
        let dynamic = try_forward(
            &c,
            json!({"kind": "dynamic", "bindHost": "127.0.0.1", "bindPort": pd}),
        )
        .await
        .unwrap();
        let [hi, lo] = dest.port().to_be_bytes();
        let connect_req = [5, 1, 0, 1, 127, 0, 0, 1, hi, lo];

        // The target accepts, then drops the connection.
        for kind in ["local", "remote", "socks"] {
            let mut s = match kind {
                "local" => TcpStream::connect(("127.0.0.1", pl)).await.unwrap(),
                "remote" => TcpStream::connect(("127.0.0.1", pr)).await.unwrap(),
                _ => socks(pd, &[5, 1, 0], &connect_req).await.0,
            };
            let (accepted, _) = tokio::time::timeout(WAIT, target.accept())
                .await
                .unwrap_or_else(|_| panic!("{}: {kind}: target not reached", b.name))
                .unwrap();
            drop(accepted);
            closed_by_peer(&mut s).await;
        }

        // The target is gone (connection refused).
        drop(target);
        for p in [pl, pr] {
            let mut s = TcpStream::connect(("127.0.0.1", p)).await.unwrap();
            closed_by_peer(&mut s).await;
        }
        let (_, reply) = socks(pd, &[5, 1, 0], &connect_req).await;
        assert_ne!(reply.get(1), Some(&0), "{}: SOCKS reported success", b.name);

        // The target is back on the same port.
        let echo = TcpListener::bind(dest).await.unwrap();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = echo.accept().await {
                tokio::spawn(async move {
                    let (mut r, mut w) = s.split();
                    let _ = tokio::io::copy(&mut r, &mut w).await;
                });
            }
        });
        for (id, p) in [(&local, pl), (&remote, pr)] {
            assert!(listed(id), "{}", b.name);
            let mut s = TcpStream::connect(("127.0.0.1", p)).await.unwrap();
            echo_round_trip(&mut s, b"target is back").await;
        }
        assert!(listed(&dynamic));
        disconnect(&c).await;
    }
}
