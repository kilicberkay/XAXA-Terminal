//! Network failures: TCP cut mid-transfer, latency/jitter, local write errors, forward target dying.
use std::path::Path;

use super::server::{Gate, GateAt};
use super::*;

async fn stalled(gate: &Gate) {
    tokio::time::timeout(WAIT, gate.stalled.notified())
        .await
        .expect("server did not reach the gate");
}

fn names(dir: &Path) -> Vec<String> {
    std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect()
}

fn via(b: &Backend, proxy: &Proxy) -> Value {
    let mut r = req(b);
    r["port"] = proxy.port.into();
    r
}

/// TCP cut (proxy dropped) or a silent link (proxy frozen: keepalive must notice) while the server is held
/// mid-transfer: both directions fail within WAIT, no target is created and no transfer stays registered; a
/// resumed retry on a new connection then completes with the exact content and leaves no part behind.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_tcp_cut_mid_transfer() {
    let data = pattern(8 * 1024 * 1024, 11);
    for (upload, freeze) in [(false, false), (true, false), (false, true), (true, true)] {
        let gate = Gate::new(GateAt::Offset(1024 * 1024));
        let b = in_process(server::Opts {
            gate: Some(gate.clone()),
            ..Default::default()
        })
        .await;
        let root = b.server.as_ref().unwrap().root.clone();
        let dir = local_temp();
        let proxy = Proxy::start((b.host.clone(), b.port)).await;
        let c = connect_ok(&via(&b, &proxy)).await;
        let s = Sftp(c.clone());
        let task = if upload {
            std::fs::write(dir.join("src.bin"), &data).unwrap();
            let src = dir.join("src.bin");
            tokio::spawn(async move { s.upload(&src, "/dst.bin", "e2e-cut-up").await })
        } else {
            std::fs::write(root.join("src.bin"), &data).unwrap();
            let dst = dir.join("dst.bin");
            tokio::spawn(async move { s.download("/src.bin", &dst, "e2e-cut-down").await })
        };
        stalled(&gate).await;
        if freeze {
            proxy.freeze();
        } else {
            drop(proxy);
        }
        gate.open.close();
        let r = tokio::time::timeout(WAIT, task)
            .await
            .unwrap_or_else(|_| panic!("upload={upload} freeze={freeze}: transfer hung"))
            .unwrap();
        assert!(r.is_err(), "upload={upload} freeze={freeze}: {r:?}");
        if upload {
            assert!(!root.join("dst.bin").exists());
        } else {
            assert!(!dir.join("dst.bin").exists());
        }
        assert_eq!(sftp::active_transfers(&app().state()), 0);
        disconnect(&c).await;

        // Retry on a new connection with resume: the kept part is continued and the result is exact.
        let c2 = connect_ok(&req(&b)).await;
        sftp::transfer_rebind_conn(
            app().clone(),
            app().state(),
            app().state(),
            c.clone(),
            c2.clone(),
        )
        .unwrap();
        let s = Sftp(c2.clone());
        if upload {
            s.upload_opt(&dir.join("src.bin"), "/dst.bin", "e2e-cut-up", true)
                .await
                .unwrap();
            assert!(std::fs::read(root.join("dst.bin")).unwrap() == data);
            assert_eq!(names(&root), ["dst.bin"]);
        } else {
            s.download_opt("/src.bin", &dir.join("dst.bin"), "e2e-cut-down", true)
                .await
                .unwrap();
            assert!(std::fs::read(dir.join("dst.bin")).unwrap() == data);
            assert_eq!(names(&dir), ["dst.bin"]);
        }
        disconnect(&c2).await;
    }
}

/// Latency with jitter on every segment: transfers complete with the right content and keepalive
/// (1 s in tests) does not drop the connection.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_transfers_survive_latency() {
    let b = in_process(Opts::default()).await;
    let root = b.server.as_ref().unwrap().root.clone();
    let proxy = Proxy::start_delayed((b.host.clone(), b.port), Duration::from_millis(40)).await;
    let c = connect_ok(&via(&b, &proxy)).await;
    let s = Sftp(c.clone());
    let data = pattern(3 * 1024 * 1024, 12);
    let dir = local_temp();
    std::fs::write(dir.join("up.bin"), &data).unwrap();
    s.upload(&dir.join("up.bin"), "/up.bin", "e2e-lat-up")
        .await
        .unwrap();
    assert!(std::fs::read(root.join("up.bin")).unwrap() == data);
    s.download("/up.bin", &dir.join("down.bin"), "e2e-lat-down")
        .await
        .unwrap();
    assert!(std::fs::read(dir.join("down.bin")).unwrap() == data);
    // Idle for several keepalive intervals.
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert!(s.list("/").await.is_ok());
    disconnect(&c).await;
}

/// Local target that cannot be written: a clear error and no stray part file.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_download_to_unwritable_target() {
    let b = in_process(Opts::default()).await;
    let root = b.server.as_ref().unwrap().root.clone();
    std::fs::write(root.join("src.bin"), pattern(256 * 1024, 13)).unwrap();
    let c = connect_ok(&req(&b)).await;
    let s = Sftp(c.clone());
    // Target inside a regular file: neither the part nor the target can be created.
    let dir = local_temp();
    std::fs::write(dir.join("file"), "x").unwrap();
    let r = s
        .download("/src.bin", &dir.join("file").join("dst.bin"), "e2e-unw")
        .await;
    assert!(r.is_err(), "{r:?}");
    assert_eq!(names(&dir), ["file"]);
    assert_eq!(sftp::active_transfers(&app().state()), 0);
    disconnect(&c).await;
}

/// Server gone mid-session (TCP cut): the shell ends with `term-exit`, writes fail, the connection is dropped
/// and a new connection to the same server works.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn shell_ends_on_tcp_cut_and_reconnect_works() {
    let (exit_l, exits) = collect("term-exit").await;
    let (closed_l, closed) = collect("ssh-closed").await;
    let b = in_process(Opts::default()).await;
    let proxy = Proxy::start((b.host.clone(), b.port)).await;
    let r = via(&b, &proxy);
    let c = connect_ok(&r).await;
    let sh = Shell::open(&c, 80, 24).await;
    sh.write("echo before\r");
    sh.wait_for(b"before").await;
    drop(proxy);
    wait_event(&closed, "connId", &c).await;
    wait_event(&exits, "termId", &sh.id).await;
    assert!(term::term_write(app().state(), sh.id.clone(), "x".into()).is_err());
    let c2 = connect_ok(&req(&b)).await;
    let sh2 = Shell::open(&c2, 80, 24).await;
    sh2.write("echo after\r");
    sh2.wait_for(b"after").await;
    disconnect(&c2).await;
    app().unlisten(exit_l);
    app().unlisten(closed_l);
}
