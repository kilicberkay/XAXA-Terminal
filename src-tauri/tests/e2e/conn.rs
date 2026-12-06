//! SSH: eşzamanlı bağlantılar ve kabuklar, boyutlandırma, büyük/ikili çıktı, keepalive, bağlantı hataları,
//! reddedilen kimlik doğrulama, agent, kullanıcı known_hosts, ProxyJump anahtar + host anahtarı akışı,
//! 2FA süresi ve `ssh_stats`.
use std::time::Instant;

use super::server::onlcr;
use super::*;

/// Gerçek kabukta `printf '\000\001…\377'`; sahte kabukta `bytes`.
fn bytes_command(b: &Backend) -> String {
    if b.server.is_some() {
        return "bytes\n".into();
    }
    let esc: String = (0..=255u8).map(|i| format!("\\{i:03o}")).collect();
    format!("printf '{esc}'\n")
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn concurrent_connections_independent_shells() {
    const N: usize = 4;
    for b in backends().await {
        // İlk bağlantı host anahtarını onaylar; sonra hepsi aynı anda.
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
            sh.write(&format!("echo kabuk-{i}-isareti\n"));
        }
        for (i, sh) in shells.iter().enumerate() {
            sh.wait_for(format!("\r\nkabuk-{i}-isareti\r\n").as_bytes())
                .await;
        }
        for (i, sh) in shells.iter().enumerate() {
            let out = sh.out.lock().unwrap().clone();
            for j in (0..N).filter(|j| *j != i) {
                assert!(
                    find(&out, format!("kabuk-{j}-").as_bytes()).is_none(),
                    "{}: çıktılar karıştı",
                    b.name
                );
            }
        }
        // Birinin kapanması diğerlerini etkilemez.
        disconnect(&conns[0]).await;
        for (i, sh) in shells.iter().enumerate().skip(1) {
            sh.write(&format!("echo ikinci-{i}\n"));
            sh.wait_for(format!("\r\nikinci-{i}\r\n").as_bytes()).await;
        }
        for c in &conns[1..] {
            disconnect(c).await;
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn multiple_shells_and_resize() {
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let (a, z) = (Shell::open(&c, 80, 24).await, Shell::open(&c, 80, 24).await);
        a.write("stty size\n");
        a.wait_for(b"\r\n24 80\r\n").await;
        a.resize(100, 30);
        a.write("stty size\n");
        a.wait_for(b"\r\n30 100\r\n").await;
        // 0 boyut yok sayılır.
        term::term_resize(app().state(), a.id.clone(), 0, 0).unwrap();
        z.write("stty size\n");
        z.write("echo z-bitti\n");
        z.wait_for(b"\r\nz-bitti\r\n").await;
        let out = z.out.lock().unwrap().clone();
        assert!(
            find(&out, b"\r\n24 80\r\n").is_some() && find(&out, b"30 100").is_none(),
            "{}",
            b.name
        );
        term::term_close(app().state(), a.id.clone()).unwrap();
        assert!(term::term_write(app().state(), a.id.clone(), "x".into()).is_err());
        z.write("echo hala-acik\n");
        z.wait_for(b"\r\nhala-acik\r\n").await;
        disconnect(&c).await;
    }
}

/// ~2,9 MB çıktı eksiksiz ve sırasıyla gelir; ardından 0..=255 baytları (PTY'nin `\n`→`\r\n` dönüşümüyle).
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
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
        wait_until("seq çıktısının sonu", || {
            let out = sh.out.lock().unwrap();
            out.len() >= expected.len()
                && find(&out[out.len().saturating_sub(4096)..], &tail).is_some()
        })
        .await;
        let out = std::mem::take(&mut *sh.out.lock().unwrap());
        let start = find(&out, b"\n1\r\n2\r\n").expect("seq başlangıcı") + 1;
        assert!(
            out.len() >= start + expected.len(),
            "{}: çıktı eksik",
            b.name
        );
        assert!(
            out[start..start + expected.len()] == expected[..],
            "{}: çıktı bozuk ya da sırasız",
            b.name
        );

        let bytes = onlcr(&(0..=255u8).collect::<Vec<_>>());
        sh.write(&bytes_command(&b));
        sh.wait_for(&bytes).await;
        disconnect(&c).await;
    }
}

/// Sunucu sessizleşir (TCP açık, yanıt yok): keepalive yanıtsız kalınca bağlantı sebepli kapanır.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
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
        // Kanal kapanışı okuyucu görevde işlenir; terminal kaydı düşer.
        wait_until("terminal kapanışı", || {
            term::term_write(app().state(), sh.id.clone(), "x".into()).is_err()
        })
        .await;
    }
    app().unlisten(listener);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn connect_errors() {
    let b = in_process(Opts::default()).await;
    let with = |k: &str, v: Value| {
        let mut r = req(&b);
        r[k] = v;
        r
    };

    // Kapalı port: hemen hata.
    let res = connect(&with("port", free_port().into())).await;
    assert!(
        res.as_ref()
            .is_err_and(|e| e.starts_with("err.ssh.connect|")),
        "{}",
        show(&res)
    );

    // Çözümlenemeyen ad (.invalid hiçbir zaman çözülmez).
    let res = connect(&with("host", "xaxa-e2e-yok.invalid".into())).await;
    assert!(
        res.as_ref()
            .is_err_and(|e| e.starts_with("err.ssh.connect|") || e == "err.ssh.timeout"),
        "{}",
        show(&res)
    );

    // Bağlantıyı kabul edip hiç konuşmayan sunucu: zaman aşımı.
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

    // El sıkışmayı bitirip parola isteğine hiç yanıt vermeyen sunucu: zaman aşımı (SSH-04).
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

    // Geçersiz girdiler ağa çıkmadan reddedilir.
    for (k, v, msg) in [
        ("host", json!("a b"), "err.ssh.invalidHost"),
        ("host", json!("kullanici@host"), "err.ssh.invalidHost"),
        ("port", json!(0), "err.common.port"),
        ("port", json!(70000), "err.common.port"),
        ("username", json!(""), "err.ssh.usernameRequired"),
    ] {
        let res = connect(&with(k, v)).await;
        assert!(matches!(&res, Err(e) if e == msg), "{k}: {}", show(&res));
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn auth_rejections() {
    let other = local_temp().join("baska_anahtar");
    let k = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    std::fs::write(&other, k.to_openssh(LineEnding::LF).unwrap().as_bytes()).unwrap();
    let other = other.to_string_lossy().into_owned();
    let failed = |res: &CmdResult<ConnectResult>, text: &str| matches!(res, Ok(ConnectResult::AuthFailed { message, hop: HOP_TARGET }) if message.contains(text));

    for b in backends().await {
        disconnect(&connect_ok(&req(&b)).await).await;
        let mut r = req(&b);
        r["username"] = "xaxa-yok".into();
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
            // Bu testte agent yok (SSH_AUTH_SOCK var olmayan bir yolu gösterir).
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
            &work_dir().join("yok").to_string_lossy(),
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

    // Anahtar kısmi başarı, ardından istemcinin desteklemediği yöntem (parola).
    let b = in_process(Opts {
        key_then_password: true,
        ..Default::default()
    })
    .await;
    let res = drive(&key_req(&b, &b.key, None), None).await;
    assert!(
        res.as_ref()
            .is_err_and(|e| e.contains(r#"err.ssh.unsupportedAuth|{\"methods\":\"password"#)),
        "{res:?}"
    );
}

/// Agent ile giriş: testin kendi ssh-agent'ı (kullanıcının agent'ına dokunulmaz); ssh-agent yoksa atlanır.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn agent_auth() {
    use std::process::{Command, Stdio};
    let _ = app(); // work_dir sıfırlaması agent soketini silmesin.
    let sock = agent_sock();
    let _ = std::fs::remove_file(&sock);
    let Ok(agent) = Command::new("ssh-agent")
        .arg("-D")
        .arg("-a")
        .arg(&sock)
        .stdout(Stdio::null())
        .spawn()
    else {
        eprintln!("ssh-agent bulunamadı; agent testi atlandı");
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
    wait_until("agent soketi", || {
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
            "ssh-add başarısız: {}",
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

/// Kullanıcının ~/.ssh/known_hosts dosyası yalnızca okunur: oradaki anahtar güvenilir sayılır,
/// eskimiş anahtar "değişti" uyarısı verir, onaylar kasaya yazılır ve dosyaya dokunulmaz.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn user_known_hosts_read_only() {
    let file = home_dir().join(".ssh").join("known_hosts");
    let (known, stale_srv) = (
        in_process(Opts::default()).await,
        in_process(Opts::default()).await,
    );
    let stale = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    let text = add_known_host(
        "# kullanıcı dosyası\n",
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
    let Ok(ConnectResult::Connected { conn_id }) = res else {
        panic!(
            "kullanıcı dosyasındaki anahtar güvenilir olmalı: {}",
            show(&res)
        );
    };
    disconnect(&conn_id).await;
    assert!(!in_vault(&known), "kasaya kopyalanmamalı");

    let res = connect(&req(&stale_srv)).await;
    let Ok(ConnectResult::HostKeyChanged {
        fingerprint: fp,
        previous_fingerprint,
        ..
    }) = res
    else {
        panic!("değişmiş anahtar beklendi: {}", show(&res));
    };
    assert_eq!(previous_fingerprint, fingerprint(stale.public_key()));
    assert!(trust(&stale_srv.host, stale_srv.port, &fp, false).is_err());
    trust(&stale_srv.host, stale_srv.port, &fp, true).unwrap();
    assert!(in_vault(&stale_srv));
    let res = connect(&req(&stale_srv)).await;
    let Ok(ConnectResult::Connected { conn_id }) = res else {
        panic!("{}", show(&res));
    };
    disconnect(&conn_id).await;
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        text,
        "kullanıcı known_hosts değişti"
    );
    std::fs::remove_file(&file).unwrap();
}

/// Anahtarla giren atlama sunucusu: önce atlama, sonra hedef host anahtarı sorulur; iç içe (çoklu) atlama bağlanır.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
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
            Ok(ConnectResult::Connected { conn_id }) => break conn_id,
            other => panic!("{}", show(&other)),
        }
        assert!(asked.len() <= 2, "{asked:?}");
    };
    assert_eq!(asked, [jump.port, target.port]);
    std::fs::write(
        target.server.as_ref().unwrap().root.join("hedef-isareti"),
        "",
    )
    .unwrap();
    let s = Sftp(conn_id.clone());
    assert!(
        s.names(&s.home().await)
            .await
            .contains(&"hedef-isareti".to_string())
    );
    disconnect(&conn_id).await;

    // Çoklu atlama: hedef <- nested <- jump_profile zinciri bağlanır.
    let nested = save_profile(&jump, Some(&jump_profile), Some(&jump.key));
    r["jumpProfileId"] = nested.as_str().into();
    let res = connect(&r).await;
    let Ok(ConnectResult::Connected { conn_id }) = res else {
        panic!("{}", show(&res));
    };
    disconnect(&conn_id).await;

    // Harici: aynı OpenSSH sunucusu anahtarla atlama, parolayla hedef.
    if let (Some(j), Some(t)) = (external(), external()) {
        let p = save_profile(&j, None, Some(&j.key));
        let mut r = req(&t);
        r["jumpProfileId"] = p.as_str().into();
        let c = connect_ok(&r).await;
        assert!(!Sftp(c.clone()).home().await.is_empty());
        disconnect(&c).await;
    }
}

/// 2FA sorusu yanıtlanmazsa bekleme süresi (testte kısaltılmış AUTH_TIMEOUT) dolunca giriş düşer.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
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
        panic!("2FA sorusu beklendi");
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
    wait_until("bekleme süresinin dolması", || !waiting()).await;
    assert!(start.elapsed() + Duration::from_millis(100) >= AUTH_TIMEOUT);
    let res = respond(&pending_id, &[OTP]).await;
    assert!(
        res.as_ref().is_err_and(|e| e == "err.ssh.authExpired"),
        "{}",
        show(&res)
    );
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn server_stats() {
    let get = |c: &str| stats::ssh_stats(app().state(), app().state(), c.to_string());
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let first = get(&c).await.unwrap();
        let second = get(&c).await.unwrap();
        if b.server.is_some() {
            // Sabit çıktı (server::stats_output): ikinci çağrı 1 sn sonrası gibi.
            let v = serde_json::to_value(&first).unwrap();
            assert_eq!(
                v,
                json!({
                    "hostname": "xaxa-test", "cpu": null, "cores": 4, "load1": 0.25,
                    "memTotal": 2048000u64 * 1024, "memUsed": 512000u64 * 1024, "netRx": null, "netTx": null,
                    "uptime": 1000, "users": [{"name": "xaxa", "sessions": 1}],
                    "disks": [{"mount": "/", "total": 1000 * 1024, "used": 400 * 1024}],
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

/// ssh-copy-id: açık anahtar uzak `~/.ssh/authorized_keys` dosyasına bir kez eklenir (tekrar eklemez),
/// klasör/dosya izinleri sıkıdır; geçersiz yol ve anahtar komut çalıştırılmadan reddedilir.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn ssh_copy_id_appends_once() {
    let dir = local_temp();
    let key =
        russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519).unwrap();
    let line = key.public_key().to_openssh().unwrap();
    let pub_path = dir.join("id_test.pub");
    std::fs::write(&pub_path, format!("{line}\n")).unwrap();
    let bad = dir.join("bozuk.pub");
    std::fs::write(&bad, "ssh-ed25519 bozuk; rm -rf ~\n").unwrap();
    let copy = |c: &str, p: &str| crate::keygen::ssh_copy_id(app().state(), c.into(), p.into());

    for b in backends().await {
        // Harici OpenSSH kabında authorized_keys salt okunur bağlanır; yalnız süreç içi sunucu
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
        let missing = copy(&c, &dir.join("yok.pub").to_string_lossy()).await;
        assert!(missing.is_err_and(|e| e.starts_with("err.fs.read|")));
        disconnect(&c).await;
    }
}
