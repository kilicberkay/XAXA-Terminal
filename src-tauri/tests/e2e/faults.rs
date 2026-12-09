//! Network failures: TCP cut or silent link mid-transfer.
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
