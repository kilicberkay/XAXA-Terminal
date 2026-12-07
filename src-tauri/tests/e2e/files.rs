//! SFTP: klasör aktarımı, özel adlar, büyük dosya ve ilerleme, iptal, kopma, izinler, sembolik bağlar,
//! metin sınırları, yeniden adlandırma/silme, eşzamanlı aktarımlar ve harici editör yüklemesi.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Instant;

use super::server::{DENIED, Gate, GateAt};
use super::*;
use crate::types::EntryKind;
use tauri::Listener;
use tokio::io::{AsyncBufReadExt, BufReader};

#[derive(Clone, Copy, PartialEq, Eq)]
enum FtpDownloadEnd {
    Success,
    Disconnect,
    Cancel,
    Timeout,
    ServerClosed,
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn ftp_disconnect_stops_incomplete_download() {
    ftp_download_fixture(FtpDownloadEnd::Disconnect).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn ftp_cancel_stops_download_and_keeps_session() {
    ftp_download_fixture(FtpDownloadEnd::Cancel).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn ftp_inactive_download_times_out_and_keeps_session() {
    ftp_download_fixture(FtpDownloadEnd::Timeout).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn ftp_server_close_during_download_keeps_session() {
    ftp_download_fixture(FtpDownloadEnd::ServerClosed).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn ftp_successful_transfers_keep_control_connection() {
    ftp_download_fixture(FtpDownloadEnd::Success).await;
}

/// Sunucu güvenlik duvarı pasif veri portlarını kapatınca (PASV portu reddedilir) oturum aktif moda (PORT)
/// geçer; liste başarılı olur, oturum kapanmaz ve sonraki komutlar doğrudan aktif modla çalışır.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn ftp_falls_back_to_active_when_passive_port_is_blocked() {
    let control = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let server_port = control.local_addr().unwrap().port();
    let seen = Arc::new(Mutex::new(Vec::<String>::new()));
    {
        let seen = seen.clone();
        tokio::spawn(async move {
            let (stream, _) = control.accept().await.unwrap();
            let (rx, mut tx) = stream.into_split();
            tx.write_all(b"220 XAXA yerel FTP testi\r\n").await.unwrap();
            let mut commands = BufReader::new(rx).lines();
            let mut active_addr = None;
            while let Some(line) = commands.next_line().await.unwrap() {
                let cmd = line.split(' ').next().unwrap().to_string();
                seen.lock().unwrap().push(cmd.clone());
                let response = match cmd.as_str() {
                    "USER" => "331 Parola gerekli\r\n".into(),
                    "PASS" => "230 Baglandi\r\n".into(),
                    "TYPE" | "NOOP" => "200 Tamam\r\n".into(),
                    "PASV" => {
                        // Dinlenmeyen port: istemcinin bağlantısı reddedilir (kapalı güvenlik duvarı gibi).
                        let closed = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
                        let [high, low] = closed.local_addr().unwrap().port().to_be_bytes();
                        drop(closed);
                        format!("227 Passive (127,0,0,1,{high},{low})\r\n")
                    }
                    "PORT" => {
                        let n: Vec<u16> = line[5..]
                            .split(',')
                            .map(|p| p.trim().parse().unwrap())
                            .collect();
                        active_addr = Some(format!(
                            "{}.{}.{}.{}:{}",
                            n[0],
                            n[1],
                            n[2],
                            n[3],
                            n[4] * 256 + n[5]
                        ));
                        "200 PORT tamam\r\n".into()
                    }
                    "LIST" => {
                        tx.write_all(b"150 Veri\r\n").await.unwrap();
                        let mut data = tokio::net::TcpStream::connect(active_addr.take().unwrap())
                            .await
                            .unwrap();
                        data.write_all(b"-rw-r--r-- 1 u g 3 Jan 01 00:00 a.txt\r\n")
                            .await
                            .unwrap();
                        data.shutdown().await.unwrap();
                        "226 Bitti\r\n".into()
                    }
                    "QUIT" => {
                        tx.write_all(b"221 Kapatildi\r\n").await.unwrap();
                        return;
                    }
                    _ => "500 Desteklenmiyor\r\n".into(),
                };
                tx.write_all(response.as_bytes()).await.unwrap();
            }
        });
    }
    let request = serde_json::from_value(json!({
        "host": "127.0.0.1", "port": server_port, "protocol": "ftp",
        "username": "xaxa", "secret": "yerel-fikstur", "saveSecret": false
    }))
    .unwrap();
    let conn = ftp::ftp_connect(app().clone(), app().state(), request)
        .await
        .unwrap();
    for _ in 0..2 {
        let entries = ftp::ftp_list(app().state(), conn.clone(), "/".into())
            .await
            .unwrap();
        assert_eq!(
            entries.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(),
            ["a.txt"]
        );
    }
    let cmds = seen.lock().unwrap().clone();
    let count = |c: &str| cmds.iter().filter(|x| *x == c).count();
    assert_eq!(count("PASV"), 1, "{cmds:?}");
    assert_eq!(count("NOOP"), 1, "{cmds:?}");
    assert_eq!(count("PORT"), 2, "{cmds:?}");
    ftp::ftp_disconnect(app().state(), conn).await.unwrap();
}

async fn ftp_download_fixture(end: FtpDownloadEnd) {
    let control = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let server_port = control.local_addr().unwrap().port();
    let (started, active) = tokio::sync::oneshot::channel();
    let started = Arc::new(Mutex::new(Some(started)));
    // Gezinme ve aktarım ayrı kontrol bağlantılarında: her bağlantı kendi görevinde karşılanır.
    let handlers = Arc::new(Mutex::new(Vec::new()));
    let accept = {
        let handlers = handlers.clone();
        tokio::spawn(async move {
            loop {
                let (stream, _) = control.accept().await.unwrap();
                let started = started.clone();
                handlers.lock().unwrap().push(tokio::spawn(async move {
                    let (rx, mut tx) = stream.into_split();
                    tx.write_all(b"220 XAXA yerel FTP testi\r\n").await.unwrap();
                    let mut commands = BufReader::new(rx).lines();
                    let mut data_listener = None;
                    while let Some(line) = commands.next_line().await.unwrap() {
                        let response = match line.split(' ').next().unwrap() {
                            "USER" => "331 Parola gerekli\r\n".into(),
                            "PASS" => "230 Baglandi\r\n".into(),
                            "TYPE" => "200 Tur ayarlandi\r\n".into(),
                            "SIZE" => "213 8\r\n".into(),
                            "PASV" => {
                                let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
                                let [high, low] =
                                    listener.local_addr().unwrap().port().to_be_bytes();
                                data_listener = Some(listener);
                                format!("227 Passive (127,0,0,1,{high},{low})\r\n")
                            }
                            "RETR" => {
                                tx.write_all(b"150 Aktarim basladi\r\n").await.unwrap();
                                let (mut data, _) =
                                    data_listener.take().unwrap().accept().await.unwrap();
                                if end == FtpDownloadEnd::Success {
                                    data.write_all(b"tam veri").await.unwrap();
                                    data.shutdown().await.unwrap();
                                    "226 Aktarim bitti\r\n".into()
                                } else if end == FtpDownloadEnd::ServerClosed {
                                    data.write_all(b"ilk").await.unwrap();
                                    data.shutdown().await.unwrap();
                                    tx.write_all(b"421 Hizmet kapandi\r\n").await.unwrap();
                                    return;
                                } else {
                                    data.write_all(b"ilk").await.unwrap();
                                    let started = started.lock().unwrap().take().unwrap();
                                    started.send(()).unwrap();
                                    assert_eq!(data.read(&mut [0]).await.unwrap(), 0);
                                    assert!(commands.next_line().await.unwrap().is_none());
                                    return;
                                }
                            }
                            "STOR" => {
                                tx.write_all(b"150 Aktarim basladi\r\n").await.unwrap();
                                let (mut data, _) =
                                    data_listener.take().unwrap().accept().await.unwrap();
                                let mut bytes = Vec::new();
                                data.read_to_end(&mut bytes).await.unwrap();
                                assert_eq!(bytes, b"tam veri");
                                "226 Aktarim bitti\r\n".into()
                            }
                            "PWD" => "257 \"/\" Guncel dizin\r\n".into(),
                            "QUIT" => {
                                tx.write_all(b"221 Kapatildi\r\n").await.unwrap();
                                return;
                            }
                            _ => "500 Desteklenmiyor\r\n".into(),
                        };
                        tx.write_all(response.as_bytes()).await.unwrap();
                    }
                }));
            }
        })
    };
    // Kabul döngüsünü durdurur ve bağlantı görevlerindeki doğrulamaların sonucunu bekler.
    let server = async move {
        accept.abort();
        let tasks: Vec<_> = handlers.lock().unwrap().drain(..).collect();
        for task in tasks {
            tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
        }
    };
    let request = serde_json::from_value(json!({
        "host": "127.0.0.1", "port": server_port, "protocol": "ftp",
        "username": "xaxa", "secret": "yerel-fikstur", "saveSecret": false
    }))
    .unwrap();
    let conn = ftp::ftp_connect(app().clone(), app().state(), request)
        .await
        .unwrap();
    let (send_close, recv_close) = tokio::sync::oneshot::channel();
    let listener = app().once("ftp-closed", move |event| {
        let _ = send_close.send(event.payload().to_owned());
    });
    // İptal kimlikle tüm bağlantılarda aranır: paralel testler aynı kimliği paylaşmasın.
    let id = if end == FtpDownloadEnd::Cancel {
        "ftp-iptal"
    } else {
        "ftp-kopma"
    };
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("hedef.txt");
    std::fs::write(&dest, b"korunacak").unwrap();
    let task = {
        let conn = conn.clone();
        let dest = dest.to_string_lossy().into_owned();
        tokio::spawn(async move {
            ftp::ftp_download(
                app().clone(),
                app().state(),
                conn,
                "/kaynak.txt".into(),
                dest,
                id.into(),
                None,
            )
            .await
        })
    };
    if end == FtpDownloadEnd::Success {
        tokio::time::timeout(WAIT, task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"tam veri");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        tokio::time::timeout(
            WAIT,
            ftp::ftp_upload(
                app().clone(),
                app().state(),
                conn.clone(),
                dest.to_string_lossy().into_owned(),
                "/hedef.txt".into(),
                "ftp-normal".into(),
                None,
            ),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(
            ftp::ftp_home(app().state(), conn.clone()).await,
            Ok("/".into())
        );
        ftp::ftp_disconnect(app().state(), conn).await.unwrap();
        app().unlisten(listener);
        server.await;
        return;
    }
    if end != FtpDownloadEnd::ServerClosed {
        tokio::time::timeout(WAIT, active).await.unwrap().unwrap();
        wait_until("FTP geçici dosyaya yazıyor", || {
            std::fs::metadata(dir.path().join(format!("hedef.txt.xaxa-part-{id}")))
                .is_ok_and(|m| m.len() == 3)
        })
        .await;
        // Aktarım ayrı bağlantıda: takılı aktarım sürerken gezinme yanıt verir.
        assert_eq!(
            tokio::time::timeout(
                Duration::from_secs(5),
                ftp::ftp_home(app().state(), conn.clone())
            )
            .await
            .expect("gezinme aktarımı beklememeli"),
            Ok("/".into())
        );
    }
    let expected = match end {
        FtpDownloadEnd::Disconnect => {
            ftp::ftp_disconnect(app().state(), conn.clone())
                .await
                .unwrap();
            (Duration::from_secs(1), "err.ftp.notFound")
        }
        FtpDownloadEnd::Cancel => {
            ftp::ftp_transfer_cancel(app().state(), id.into()).unwrap();
            (Duration::from_secs(1), "err.sftp.cancelled")
        }
        FtpDownloadEnd::Timeout => (Duration::from_secs(35), "err.sftp.timeout"),
        _ => (WAIT, "err.ftp.notFound"),
    };
    let result = tokio::time::timeout(expected.0, task)
        .await
        .expect("bekleyen FTP aktarımı bitmeli")
        .unwrap();
    assert_eq!(result, Err(expected.1.into()));
    // Aktarım bağlantısının kopması ana oturumu kapatmaz: ftp-closed yayınlanmaz, gezinme sürer.
    assert!(
        tokio::time::timeout(Duration::from_millis(300), recv_close)
            .await
            .is_err(),
        "aktarım hatası ana oturumu kapatmamalı"
    );
    app().unlisten(listener);
    assert_eq!(std::fs::read(&dest).unwrap(), b"korunacak");
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    let home = ftp::ftp_home(app().state(), conn.clone()).await;
    if end == FtpDownloadEnd::Disconnect {
        assert_eq!(home, Err("err.ftp.notFound".into()));
    } else {
        assert_eq!(home, Ok("/".into()));
        ftp::ftp_disconnect(app().state(), conn).await.unwrap();
    }
    server.await;
}

/// Bellekteki ağaç üzerinde çalışan küçük FTP sunucusu: yol → dosya içeriği ya da klasör için None.
type MemFs = Arc<Mutex<BTreeMap<String, Option<Vec<u8>>>>>;

async fn mem_ftp_server(fs: MemFs) -> u16 {
    let control = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = control.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let (stream, _) = control.accept().await.unwrap();
            let fs = fs.clone();
            tokio::spawn(async move {
                let (rx, mut tx) = stream.into_split();
                tx.write_all(b"220 XAXA bellek FTP\r\n").await.unwrap();
                let mut commands = BufReader::new(rx).lines();
                let mut data_listener: Option<TcpListener> = None;
                let mut cwd = "/".to_string();
                while let Ok(Some(line)) = commands.next_line().await {
                    let (cmd, arg) = line.split_once(' ').unwrap_or((&line, ""));
                    let arg = arg.to_string();
                    let is_dir = |p: &str| matches!(fs.lock().unwrap().get(p), Some(None));
                    let response = match cmd {
                        "USER" => "331 Parola\r\n".into(),
                        "PASS" => "230 Tamam\r\n".into(),
                        "TYPE" => "200 Tamam\r\n".into(),
                        "PWD" => format!("257 \"{cwd}\"\r\n"),
                        "CWD" if is_dir(&arg) => {
                            cwd = arg;
                            "250 Tamam\r\n".into()
                        }
                        "MKD" if !fs.lock().unwrap().contains_key(&arg) => {
                            fs.lock().unwrap().insert(arg.clone(), None);
                            format!("257 \"{arg}\"\r\n")
                        }
                        "SIZE" => match fs.lock().unwrap().get(&arg) {
                            Some(Some(bytes)) => format!("213 {}\r\n", bytes.len()),
                            _ => "550 Yok\r\n".into(),
                        },
                        "PASV" => {
                            let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
                            let [high, low] = listener.local_addr().unwrap().port().to_be_bytes();
                            data_listener = Some(listener);
                            format!("227 Passive (127,0,0,1,{high},{low})\r\n")
                        }
                        "LIST" | "RETR" | "STOR" => {
                            tx.write_all(b"150 Veri\r\n").await.unwrap();
                            let (mut data, _) =
                                data_listener.take().unwrap().accept().await.unwrap();
                            if cmd == "STOR" {
                                let mut bytes = Vec::new();
                                data.read_to_end(&mut bytes).await.unwrap();
                                fs.lock().unwrap().insert(arg, Some(bytes));
                            } else {
                                let out = if cmd == "RETR" {
                                    fs.lock().unwrap()[&arg].clone().unwrap()
                                } else {
                                    let prefix = format!("{}/", arg.trim_end_matches('/'));
                                    let mut out = String::new();
                                    for (path, item) in fs.lock().unwrap().iter() {
                                        let Some(name) = path.strip_prefix(&prefix) else {
                                            continue;
                                        };
                                        if name.is_empty() || name.contains('/') {
                                            continue;
                                        }
                                        let (mode, size) = match item {
                                            None => ("drwxr-xr-x", 0),
                                            Some(b) => ("-rw-r--r--", b.len()),
                                        };
                                        out +=
                                            &format!("{mode} 1 u g {size} Jan 01  2024 {name}\r\n");
                                    }
                                    out.into_bytes()
                                };
                                data.write_all(&out).await.unwrap();
                            }
                            data.shutdown().await.unwrap();
                            "226 Bitti\r\n".into()
                        }
                        "QUIT" => {
                            let _ = tx.write_all(b"221 Gule gule\r\n").await;
                            return;
                        }
                        // SITE CHMOD dahil desteklenmeyen komutlar
                        _ => "500 Desteklenmiyor\r\n".into(),
                    };
                    if tx.write_all(response.as_bytes()).await.is_err() {
                        return;
                    }
                }
            });
        }
    });
    port
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn ftp_folder_transfers_conflicts_and_chmod() {
    let fs: MemFs = Arc::new(Mutex::new(BTreeMap::from([("/".to_string(), None)])));
    let port = mem_ftp_server(fs.clone()).await;
    let request = serde_json::from_value(json!({
        "host": "127.0.0.1", "port": port, "protocol": "ftp",
        "username": "xaxa", "secret": "yerel-fikstur", "saveSecret": false
    }))
    .unwrap();
    let conn = ftp::ftp_connect(app().clone(), app().state(), request)
        .await
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("kaynak");
    std::fs::create_dir_all(src.join("alt")).unwrap();
    std::fs::write(src.join("a.txt"), b"A").unwrap();
    std::fs::write(src.join("alt/b.txt"), b"BB").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(src.join("a.txt"), src.join("bag")).unwrap();
    let up = |policy: Option<ftp::Conflict>| {
        ftp::ftp_upload(
            app().clone(),
            app().state(),
            conn.clone(),
            src.to_string_lossy().into_owned(),
            "/hedef".into(),
            "ftp-klasor".into(),
            policy,
        )
    };
    let remote = |p: &str| fs.lock().unwrap().get(p).cloned();

    // Klasör yükleme: alt klasör açılır, klasör içindeki sembolik bağ atlanır.
    tokio::time::timeout(WAIT, up(None)).await.unwrap().unwrap();
    assert_eq!(remote("/hedef"), Some(None));
    assert_eq!(remote("/hedef/alt"), Some(None));
    assert_eq!(remote("/hedef/a.txt"), Some(Some(b"A".to_vec())));
    assert_eq!(remote("/hedef/alt/b.txt"), Some(Some(b"BB".to_vec())));
    assert_eq!(remote("/hedef/bag"), None);

    // Var olan klasöre yeniden yükleme: kural dosya başına uygulanır.
    fs.lock()
        .unwrap()
        .insert("/hedef/a.txt".into(), Some(b"SUNUCU".to_vec()));
    let skip = Some(ftp::Conflict::Skip);
    tokio::time::timeout(WAIT, up(skip)).await.unwrap().unwrap();
    assert_eq!(remote("/hedef/a.txt"), Some(Some(b"SUNUCU".to_vec())));
    // Sunucu listesindeki tarih (2024) yerel dosyadan eski: "newer" üzerine yazar.
    let newer = Some(ftp::Conflict::Newer);
    tokio::time::timeout(WAIT, up(newer))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(remote("/hedef/a.txt"), Some(Some(b"A".to_vec())));

    // Klasör indirme: ağaç aynen yerelde oluşur.
    let dl = dir.path().join("indirilen");
    tokio::time::timeout(
        WAIT,
        ftp::ftp_download(
            app().clone(),
            app().state(),
            conn.clone(),
            "/hedef".into(),
            dl.to_string_lossy().into_owned(),
            "ftp-indir".into(),
            None,
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        local_tree(&dl),
        BTreeMap::from([
            ("a.txt".to_string(), Some(b"A".to_vec())),
            ("alt".to_string(), None),
            ("alt/b.txt".to_string(), Some(b"BB".to_vec())),
        ])
    );

    // SITE CHMOD desteklenmiyorsa anlaşılır hata; oturum açık kalır.
    assert_eq!(
        ftp::ftp_chmod(app().state(), conn.clone(), "/hedef/a.txt".into(), 0o644).await,
        Err("err.ftp.chmodUnsupported".into())
    );
    assert!(ftp::ftp_home(app().state(), conn.clone()).await.is_ok());
    ftp::ftp_disconnect(app().state(), conn).await.unwrap();
}

/// Yerel ağaç: göreli yol (`/` ayraçlı) → dosya içeriği ya da klasör için None.
fn local_tree(root: &Path) -> BTreeMap<String, Option<Vec<u8>>> {
    let mut out = BTreeMap::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for e in std::fs::read_dir(&dir).unwrap() {
            let p = e.unwrap().path();
            let rel = p
                .strip_prefix(root)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/");
            if p.is_dir() {
                out.insert(rel, None);
                stack.push(p);
            } else {
                out.insert(rel, Some(std::fs::read(&p).unwrap()));
            }
        }
    }
    out
}

/// Uzak ağaç: göreli yol → (tür, boyut; klasörde 0).
async fn remote_tree(s: &Sftp, root: &str) -> BTreeMap<String, (EntryKind, u64)> {
    let mut out = BTreeMap::new();
    let mut stack = vec![root.to_string()];
    while let Some(dir) = stack.pop() {
        for e in s.list(&dir).await.unwrap() {
            let rel = e.path[root.len() + 1..].to_string();
            let size = if e.kind == EntryKind::Dir { 0 } else { e.size };
            if e.kind == EntryKind::Dir {
                stack.push(e.path.clone());
            }
            out.insert(rel, (e.kind, size));
        }
    }
    out
}

fn summary(tree: &BTreeMap<String, Option<Vec<u8>>>) -> BTreeMap<String, (EntryKind, u64)> {
    tree.iter()
        .map(|(k, v)| {
            let v = match v {
                Some(d) => (EntryKind::File, d.len() as u64),
                None => (EntryKind::Dir, 0),
            };
            (k.clone(), v)
        })
        .collect()
}

/// Boşluk, Türkçe karakter, emoji ve tırnak içeren adlar (Windows çift tırnağa izin vermez).
fn special_names() -> Vec<&'static str> {
    let mut v = vec![
        "boşluk ve ünicode ğüşiöç.txt",
        "tek'tırnak.txt",
        "日本語 🎉.bin",
    ];
    if cfg!(unix) {
        v.push("çift\"tırnak.txt");
    }
    v
}

fn no_temp_files(names: &[String]) -> bool {
    !names
        .iter()
        .any(|n| n.contains(".xaxa-") || n.ends_with(".part") || n.ends_with(".part"))
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn sftp_tree_round_trip_and_overwrite() {
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        let base = s.temp_dir().await;

        let src = local_temp().join("ağaç kök");
        for (i, name) in special_names().into_iter().enumerate() {
            std::fs::create_dir_all(&src).unwrap();
            std::fs::write(src.join(name), pattern(1000 + i * 777, i as u32)).unwrap();
        }
        std::fs::create_dir_all(src.join("iç içe/derin")).unwrap();
        std::fs::create_dir_all(src.join("iç içe/boş")).unwrap();
        std::fs::create_dir_all(src.join("boş klasör")).unwrap();
        std::fs::write(src.join("iç içe/derin/dosya.txt"), "derin içerik\n").unwrap();
        std::fs::write(src.join("iç içe/sıfır.txt"), "").unwrap();
        let tree = local_tree(&src);

        let remote = format!("{base}/ağaç kök");
        s.upload(&src, &remote, "e2e-agac-up").await.unwrap();
        assert_eq!(remote_tree(&s, &remote).await, summary(&tree), "{}", b.name);

        let back = local_temp().join("indirilen");
        s.download(&remote, &back, "e2e-agac-down").await.unwrap();
        assert!(
            local_tree(&back) == tree,
            "{}: indirilen ağaç farklı",
            b.name
        );

        // Üzerine yazma: kısalan dosyada eski baytlar kalmaz; ara dosya bırakılmaz.
        std::fs::write(src.join("iç içe/derin/dosya.txt"), "kısa").unwrap();
        s.upload(&src, &remote, "e2e-agac-up2").await.unwrap();
        assert_eq!(
            s.read(&format!("{remote}/iç içe/derin/dosya.txt"))
                .await
                .unwrap(),
            "kısa"
        );
        assert!(no_temp_files(
            &s.names(&format!("{remote}/iç içe/derin")).await
        ));
        std::fs::write(
            back.join("iç içe/derin/dosya.txt"),
            "yerelde değişti, uzunca bir metin",
        )
        .unwrap();
        s.download(&remote, &back, "e2e-agac-down2").await.unwrap();
        assert!(
            local_tree(&back) == local_tree(&src),
            "{}: indirme üzerine yazmadı",
            b.name
        );

        s.remove(&base, true).await.unwrap();
        disconnect(&c).await;
    }
}

/// Aktarım ilerleme olayları: `transfer-progress` yükleri bu kimlik için.
fn progress_of(events: &Mutex<Vec<Value>>, id: &str) -> Vec<(u64, u64)> {
    events
        .lock()
        .unwrap()
        .iter()
        .filter(|e| e["transferId"] == id)
        .map(|e| (e["done"].as_u64().unwrap(), e["total"].as_u64().unwrap()))
        .collect()
}

async fn assert_progress(events: &Mutex<Vec<Value>>, id: &str, len: u64) {
    wait_until("son ilerleme olayı", || {
        let _ = app().emit(FLUSH_EVENT, ());
        progress_of(events, id).last().is_some_and(|p| p.0 == len)
    })
    .await;
    let p = progress_of(events, id);
    // Ara olaylar en fazla 100 ms'de bir yayılır; hızlı aktarımda yalnızca son olay olabilir.
    assert!(!p.is_empty(), "{id}: ilerleme olayı yok");
    assert!(
        p.iter().all(|x| x.1 == len),
        "{id}: toplam sabit değil: {p:?}"
    );
    assert!(
        p.windows(2).all(|w| w[0].0 <= w[1].0),
        "{id}: ilerleme geriledi: {p:?}"
    );
    assert_eq!(p.last().unwrap().0, len, "{id}: %100'de bitmedi");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn sftp_large_file_progress() {
    let (listener, events) = collect("transfer-progress").await;
    const LEN: usize = 20 * 1024 * 1024;
    let data = pattern(LEN, 7);
    let dir = local_temp();
    let local = dir.join("buyuk.bin");
    std::fs::write(&local, &data).unwrap();
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        let base = s.temp_dir().await;
        let remote = format!("{base}/büyük.bin");
        let (up, down) = (
            format!("e2e-buyuk-up-{}", b.port),
            format!("e2e-buyuk-down-{}", b.port),
        );

        s.upload(&local, &remote, &up).await.unwrap();
        assert_progress(&events, &up, LEN as u64).await;
        let back = dir.join(format!("geri-{}.bin", b.port));
        s.download(&remote, &back, &down).await.unwrap();
        assert_progress(&events, &down, LEN as u64).await;
        assert!(
            std::fs::read(&back).unwrap() == data,
            "{}: içerik farklı",
            b.name
        );

        s.remove(&base, true).await.unwrap();
        disconnect(&c).await;
    }
    app().unlisten(listener);
}

async fn stalled(gate: &Gate) {
    tokio::time::timeout(WAIT, gate.stalled.notified())
        .await
        .expect("sunucu bekleme noktasına gelmedi");
}

fn cancel(id: &str) {
    sftp::transfer_cancel(app().state(), id.into()).unwrap();
}

/// Süreç içi: sunucu aktarımın ortasında bekletilir, iptal edilir, sonra serbest bırakılır.
/// İndirme: mevcut yerel dosya bozulmaz, `.part` kalmaz. Yükleme: mevcut uzak dosya bozulmaz, ara dosya kalmaz.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn sftp_transfer_cancel_mid_way() {
    // Yüklemede kanal penceresi dolsun diye veri bekletme noktasından çok büyük.
    let data = pattern(16 * 1024 * 1024, 3);

    // İndirme
    let gate = Gate::new(GateAt::Offset(1024 * 1024));
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let root = b.server.as_ref().unwrap().root.clone();
    std::fs::write(root.join("kaynak.bin"), &data).unwrap();
    let c = connect_ok(&req(&b)).await;
    let dir = local_temp();
    let dest = dir.join("hedef.bin");
    std::fs::write(&dest, "eski içerik").unwrap();
    let task = {
        let (s, dest) = (Sftp(c.clone()), dest.clone());
        tokio::spawn(async move {
            s.download_opt("/kaynak.bin", &dest, "e2e-iptal-down", true)
                .await
        })
    };
    stalled(&gate).await;
    cancel("e2e-iptal-down");
    gate.open.close();
    let r = tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
    assert_eq!(r, Err("err.sftp.cancelled".into()));
    assert_eq!(std::fs::read_to_string(&dest).unwrap(), "eski içerik");
    assert_eq!(
        std::fs::read_dir(&dir).unwrap().count(),
        1,
        ".part dosyası kaldı"
    );
    assert_eq!(sftp::active_transfers(&app().state()), 0);
    disconnect(&c).await;

    // Yükleme (mevcut dosyanın üzerine)
    let gate = Gate::new(GateAt::Offset(1024 * 1024));
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let root = b.server.as_ref().unwrap().root.clone();
    std::fs::write(root.join("hedef.bin"), "eski uzak içerik").unwrap();
    let src = dir.join("kaynak.bin");
    std::fs::write(&src, &data).unwrap();
    let c = connect_ok(&req(&b)).await;
    let task = {
        let (s, src) = (Sftp(c.clone()), src.clone());
        tokio::spawn(async move { s.upload_opt(&src, "/hedef.bin", "e2e-iptal-up", true).await })
    };
    stalled(&gate).await;
    cancel("e2e-iptal-up");
    gate.open.close();
    let r = tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
    assert_eq!(r, Err("err.sftp.cancelled".into()));
    assert_eq!(
        std::fs::read_to_string(root.join("hedef.bin")).unwrap(),
        "eski uzak içerik"
    );
    assert_eq!(
        Sftp(c.clone()).names("/").await,
        ["hedef.bin"],
        "ara dosya kaldı"
    );
    assert_eq!(sftp::active_transfers(&app().state()), 0);
    disconnect(&c).await;
}

/// Klasör indirmesinin planlama (listeleme) aşamasında verilen iptal kaybolmamalı.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn sftp_transfer_cancel_while_planning() {
    let gate = Gate::new(GateAt::ReadDir);
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let root = b.server.as_ref().unwrap().root.clone();
    std::fs::create_dir_all(root.join("klasör/alt")).unwrap();
    std::fs::write(root.join("klasör/alt/a.txt"), "a").unwrap();
    let c = connect_ok(&req(&b)).await;
    let dest = local_temp().join("klasör");
    let task = {
        let (s, dest) = (Sftp(c.clone()), dest.clone());
        tokio::spawn(async move { s.download("/klasör", &dest, "e2e-iptal-plan").await })
    };
    stalled(&gate).await;
    cancel("e2e-iptal-plan");
    gate.open.close();
    let r = tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
    assert_eq!(r, Err("err.sftp.cancelled".into()));
    assert!(!dest.join("alt/a.txt").exists());
    assert_eq!(sftp::active_transfers(&app().state()), 0);
    disconnect(&c).await;
}

/// Süreç içi: aktarım sürerken sunucu bağlantıyı kapatır → komut hata döner, `ssh-closed` sebepli, `.part` kalmaz.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn sftp_server_disconnect_mid_transfer() {
    let (listener, closed) = collect("ssh-closed").await;
    let gate = Gate::new(GateAt::Offset(1024 * 1024));
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let server = b.server.as_ref().unwrap();
    std::fs::write(server.root.join("kaynak.bin"), pattern(4 * 1024 * 1024, 5)).unwrap();
    let c = connect_ok(&req(&b)).await;
    let dir = local_temp();
    let task = {
        let (s, dest) = (Sftp(c.clone()), dir.join("hedef.bin"));
        tokio::spawn(async move { s.download("/kaynak.bin", &dest, "e2e-kopma").await })
    };
    stalled(&gate).await;
    server.kick().await;
    let reason = wait_event(&closed, "connId", &c).await["reason"].clone();
    assert!(
        reason
            .as_str()
            .is_some_and(|r| r.contains("test sunucusu kapandı")),
        "{reason}"
    );
    let r = tokio::time::timeout(WAIT, task)
        .await
        .expect("aktarım kopmadan sonra takıldı")
        .unwrap();
    assert!(
        r.as_ref()
            .is_err_and(|e| e.starts_with("err.fs.error|") || e.starts_with("err.sftp.error|")),
        "{r:?}"
    );
    // Hata sonrası yarım parça yeniden deneme sürdürebilsin diye saklanır; hedef dosya oluşmaz.
    let left: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(left.len(), 1, "yalnızca parça kalmalı");
    assert!(left[0].to_string_lossy().ends_with(".part"));
    assert_eq!(sftp::active_transfers(&app().state()), 0);
    gate.open.close();
    app().unlisten(listener);
}

/// Süreç içi: `yasak` bileşenli yollar reddedilir; OpenSSH kabında `~/yasak` root'a ait.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn sftp_permission_denied() {
    let local = local_temp();
    std::fs::write(local.join("a.txt"), "a").unwrap();
    std::fs::create_dir_all(local.join("klasör")).unwrap();
    std::fs::write(local.join("klasör/b.txt"), "b").unwrap();
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        let denied = format!("{}/{DENIED}", s.home().await.trim_end_matches('/'));
        let denied_err = Err("err.fs.denied".to_string());
        assert_eq!(
            s.upload(
                &local.join("a.txt"),
                &format!("{denied}/a.txt"),
                "e2e-yasak-1"
            )
            .await,
            denied_err,
            "{}",
            b.name
        );
        assert_eq!(
            s.upload(&local.join("klasör"), &format!("{denied}/k"), "e2e-yasak-2")
                .await,
            denied_err,
            "{}",
            b.name
        );
        assert_eq!(
            s.mkdir(&format!("{denied}/yeni")).await,
            denied_err,
            "{}",
            b.name
        );
        assert_eq!(
            s.write(&format!("{denied}/not.txt"), "x").await,
            denied_err,
            "{}",
            b.name
        );
        assert_eq!(sftp::active_transfers(&app().state()), 0);
        disconnect(&c).await;
    }
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn sftp_chmod_and_modes() {
    let local = local_temp().join("yeni.txt");
    std::fs::write(&local, "yüklenen").unwrap();
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        let base = s.temp_dir().await;
        let (file, dir) = (format!("{base}/dosya.txt"), format!("{base}/alt"));
        s.write(&file, "ilk").await.unwrap();
        s.mkdir(&dir).await.unwrap();
        s.chmod(&file, 0o640).await.unwrap();
        s.chmod(&dir, 0o750).await.unwrap();
        let perms = |list: Vec<crate::types::FileEntry>, name: &str| {
            list.into_iter().find(|e| e.name == name).unwrap().perms
        };
        assert_eq!(
            perms(s.list(&base).await.unwrap(), "dosya.txt"),
            Some(0o640),
            "{}",
            b.name
        );
        assert_eq!(
            perms(s.list(&base).await.unwrap(), "alt"),
            Some(0o750),
            "{}",
            b.name
        );

        // Kaydetme ve üzerine yükleme mevcut izinleri korur.
        s.write(&file, "ikinci").await.unwrap();
        assert_eq!(
            perms(s.list(&base).await.unwrap(), "dosya.txt"),
            Some(0o640),
            "{}",
            b.name
        );
        s.upload(&local, &file, "e2e-chmod-up").await.unwrap();
        assert_eq!(s.read(&file).await.unwrap(), "yüklenen");
        assert_eq!(
            perms(s.list(&base).await.unwrap(), "dosya.txt"),
            Some(0o640),
            "{}",
            b.name
        );

        assert_eq!(
            s.chmod(&format!("{base}/yok"), 0o600).await,
            Err("err.fs.notFound".into())
        );

        // Özyinelemeli chmod x/r iznini kaldırsa da tüm ağaca uygulanır (klasörler en son değişir).
        let deep = format!("{dir}/derin");
        s.mkdir(&deep).await.unwrap();
        s.write(&format!("{deep}/not.txt"), "x").await.unwrap();
        sftp::sftp_chmod(
            app().state(),
            app().state(),
            c.clone(),
            dir.clone(),
            0o600,
            Some(true),
        )
        .await
        .unwrap();
        assert_eq!(
            perms(s.list(&base).await.unwrap(), "alt"),
            Some(0o600),
            "{}",
            b.name
        );
        sftp::sftp_chmod(
            app().state(),
            app().state(),
            c.clone(),
            dir.clone(),
            0o700,
            Some(true),
        )
        .await
        .unwrap();
        assert_eq!(
            perms(s.list(&deep).await.unwrap(), "not.txt"),
            Some(0o700),
            "{}",
            b.name
        );
        s.remove(&base, true).await.unwrap();
        disconnect(&c).await;
    }
}

/// `e2e-links`: `alt/`, `normal.txt`, `dir-link → klasör`, `file-link → dosya`, `dangling → yok`.
/// OpenSSH kabında Dockerfile oluşturur; süreç içi sunucuda burada.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn sftp_symlinks() {
    use std::os::unix::fs::symlink;
    for b in backends().await {
        if let Some(srv) = &b.server {
            let l = srv.root.join("e2e-links");
            std::fs::create_dir_all(l.join("alt")).unwrap();
            std::fs::create_dir_all(srv.root.join("hedef-klasör")).unwrap();
            std::fs::write(srv.root.join("hedef-klasör/korunan.txt"), "dokunulmaz").unwrap();
            std::fs::write(srv.root.join("hedef.txt"), "hedef").unwrap();
            std::fs::write(l.join("normal.txt"), "merhaba\n").unwrap();
            symlink("../hedef-klasör", l.join("dir-link")).unwrap();
            symlink("../hedef.txt", l.join("file-link")).unwrap();
            symlink("../yok", l.join("dangling")).unwrap();
        }
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        let links = format!("{}/e2e-links", s.home().await.trim_end_matches('/'));
        let kinds: Vec<_> = s
            .list(&links)
            .await
            .unwrap()
            .into_iter()
            .map(|e| (e.name, e.kind))
            .collect();
        let expected = [
            ("alt", EntryKind::Dir),
            ("dangling", EntryKind::Symlink),
            ("dir-link", EntryKind::Symlink),
            ("file-link", EntryKind::Symlink),
            ("normal.txt", EntryKind::File),
        ]
        .map(|(n, k)| (n.to_string(), k));
        assert_eq!(kinds, expected, "{}", b.name);

        // Klasör indirmesi içindeki bağları izlemez.
        let dest = local_temp().join("links");
        s.download(&links, &dest, "e2e-links-down").await.unwrap();
        let got: Vec<_> = local_tree(&dest).into_keys().collect();
        assert_eq!(got, ["alt", "normal.txt"], "{}", b.name);

        if let Some(srv) = &b.server {
            // Bağ üzerinden kaydetme hedef dosyayı günceller, bağ bağ olarak kalır.
            s.write("/e2e-links/file-link", "güncel").await.unwrap();
            assert_eq!(
                std::fs::read_to_string(srv.root.join("hedef.txt")).unwrap(),
                "güncel"
            );
            assert!(
                srv.root
                    .join("e2e-links/file-link")
                    .symlink_metadata()
                    .unwrap()
                    .is_symlink()
            );
            // Özyinelemeli silme klasör bağını izlemez.
            s.remove("/e2e-links", true).await.unwrap();
            assert!(!srv.root.join("e2e-links").exists());
            assert_eq!(
                std::fs::read_to_string(srv.root.join("hedef-klasör/korunan.txt")).unwrap(),
                "dokunulmaz"
            );
        }
        disconnect(&c).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn sftp_text_limits() {
    const LIMIT: usize = 5 * 1024 * 1024;
    let bin = local_temp().join("ikili.bin");
    std::fs::write(&bin, [0xff, 0xfe, 0x00, 0x80]).unwrap();
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        let base = s.temp_dir().await;
        let p = |n: &str| format!("{base}/{n}");

        let exact = "a".repeat(LIMIT);
        s.write(&p("tam.txt"), &exact).await.unwrap();
        assert!(
            s.read(&p("tam.txt")).await.unwrap() == exact,
            "{}: 5 MiB okunamadı",
            b.name
        );
        s.write(&p("fazla.txt"), &"a".repeat(LIMIT + 1))
            .await
            .unwrap();
        assert_eq!(s.read(&p("fazla.txt")).await, Err("err.sftp.tooBig".into()));
        s.upload(&bin, &p("ikili.bin"), "e2e-ikili").await.unwrap();
        assert_eq!(
            s.read(&p("ikili.bin")).await,
            Err("err.sftp.notText".into())
        );
        s.write(&p("boş.txt"), "").await.unwrap();
        assert_eq!(s.read(&p("boş.txt")).await.unwrap(), "");
        assert_eq!(s.read(&p("yok.txt")).await, Err("err.fs.notFound".into()));

        // Klasörün üzerine kaydetme reddedilir; klasör yerinde kalır.
        s.mkdir(&p("klasör")).await.unwrap();
        s.write(&p("klasör/iç.txt"), "iç").await.unwrap();
        assert!(
            s.write(&p("klasör"), "x")
                .await
                .is_err_and(|e| e.starts_with("err.fs.targetIsDir|"))
        );
        assert_eq!(s.read(&p("klasör/iç.txt")).await.unwrap(), "iç");
        assert!(no_temp_files(&s.names(&base).await), "{}", b.name);

        s.remove(&base, true).await.unwrap();
        disconnect(&c).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn sftp_rename_and_delete() {
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        let base = s.temp_dir().await;
        let p = |n: &str| format!("{base}/{n}");
        s.write(&p("a.txt"), "A").await.unwrap();
        s.write(&p("b.txt"), "B").await.unwrap();
        s.mkdir(&p("d")).await.unwrap();

        // Mevcut hedefin üzerine yeniden adlandırma reddedilir, iki dosya da korunur.
        assert!(
            s.rename(&p("a.txt"), &p("b.txt")).await.is_err(),
            "{}",
            b.name
        );
        assert!(s.rename(&p("a.txt"), &p("d")).await.is_err(), "{}", b.name);
        assert_eq!(
            (
                s.read(&p("a.txt")).await.unwrap(),
                s.read(&p("b.txt")).await.unwrap()
            ),
            ("A".into(), "B".into())
        );
        s.rename(&p("a.txt"), &p("d/c.txt")).await.unwrap();
        assert_eq!(s.read(&p("d/c.txt")).await.unwrap(), "A");
        assert_eq!(
            s.rename(&p("yok"), &p("z")).await,
            Err("err.fs.notFound".into())
        );

        // Özyinelemeli silme: iç içe klasörler, boş klasörler, dosyalar.
        for d in ["d/e", "d/e/f", "d/boş", "d/e/f/g"] {
            s.mkdir(&p(d)).await.unwrap();
        }
        s.write(&p("d/e/f/g/derin.txt"), "derin").await.unwrap();
        s.write(&p("d/e/x.txt"), "x").await.unwrap();
        assert_eq!(
            s.remove(&p("d"), false).await,
            Err("err.fs.notEmpty".into())
        );
        s.remove(&p("d"), true).await.unwrap();
        assert_eq!(s.names(&base).await, ["b.txt"]);
        s.remove(&p("d/boş"), true).await.unwrap_err();
        assert_eq!(
            s.remove(&p("yok"), false).await,
            Err("err.fs.notFound".into())
        );
        for bad in ["", ".", "..", "/", "./"] {
            assert_eq!(
                s.remove(bad, true).await,
                Err("err.fs.protected".into()),
                "{bad:?}"
            );
        }
        s.remove(&base, true).await.unwrap();
        disconnect(&c).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn sftp_concurrent_transfers() {
    const N: usize = 8;
    let dir = local_temp();
    let files: Vec<_> = (0..N)
        .map(|i| {
            let p = dir.join(format!("dosya-{i}.bin"));
            std::fs::write(&p, pattern(512 * 1024 + i * 1001, i as u32)).unwrap();
            p
        })
        .collect();
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let base = Sftp(c.clone()).temp_dir().await;
        let mut set = tokio::task::JoinSet::new();
        for (i, f) in files.iter().enumerate() {
            let (s, f, r) = (Sftp(c.clone()), f.clone(), format!("{base}/dosya-{i}.bin"));
            set.spawn(async move { s.upload(&f, &r, &format!("e2e-es-up-{i}")).await });
        }
        while let Some(r) = set.join_next().await {
            r.unwrap().unwrap();
        }
        let back = local_temp();
        for i in 0..N {
            let (s, r, l) = (
                Sftp(c.clone()),
                format!("{base}/dosya-{i}.bin"),
                back.join(format!("{i}.bin")),
            );
            set.spawn(async move { s.download(&r, &l, &format!("e2e-es-down-{i}")).await });
        }
        while let Some(r) = set.join_next().await {
            r.unwrap().unwrap();
        }
        for (i, f) in files.iter().enumerate() {
            assert!(
                std::fs::read(back.join(format!("{i}.bin"))).unwrap() == std::fs::read(f).unwrap(),
                "{}: {i}",
                b.name
            );
        }
        assert_eq!(sftp::active_transfers(&app().state()), 0);
        Sftp(c.clone()).remove(&base, true).await.unwrap();
        disconnect(&c).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn sftp_editor_stream_preserves_target_when_limit_exceeded() {
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        let base = s.temp_dir().await;
        let target = format!("{base}/dosya.txt");
        let session = sftp::session(&app().state(), &app().state(), &c)
            .await
            .unwrap();
        s.write(&target, "eski").await.unwrap();

        assert_eq!(
            sftp::write_stream(&session, &target, &mut &b"fazla"[..], 4).await,
            Err("err.editor.tooBig".into())
        );
        assert_eq!(s.read(&target).await.unwrap(), "eski");
        assert!(no_temp_files(&s.names(&base).await));

        sftp::write_stream(&session, &target, &mut &b"yeni"[..], 4)
            .await
            .unwrap();
        assert_eq!(s.read(&target).await.unwrap(), "yeni");
        s.remove(&base, true).await.unwrap();
        disconnect(&c).await;
    }
}

/// Harici editör: yerel kopya değişince SFTP ile geri yüklenir; durdurulunca kopya silinir.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn external_edit_uploads_changes() {
    let (listener, events) = collect("external-edit").await;
    // "Editör" olarak test ikilisi: dosya yolunu test süzgeci sayar, hiçbir test çalıştırmadan çıkar.
    let editor = std::env::current_exe()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        let base = s.temp_dir().await;
        let remote = format!("{base}/düzenle.txt");
        s.write(&remote, "ilk sürüm\n").await.unwrap();

        let id = external_edit::external_edit_open(
            app().clone(),
            app().state(),
            app().state(),
            c.clone(),
            remote.clone(),
            Some(editor.clone()),
            None,
        )
        .await
        .unwrap();
        let local = app()
            .path()
            .app_cache_dir()
            .unwrap()
            .join("edit")
            .join(&id)
            .join("düzenle.txt");
        assert_eq!(std::fs::read_to_string(&local).unwrap(), "ilk sürüm\n");
        let has = |status: &str| {
            events
                .lock()
                .unwrap()
                .iter()
                .any(|e| e["editId"] == id.as_str() && e["status"] == status)
        };
        std::fs::write(&local, "editörde değişti, daha uzun\n").unwrap();
        wait_until("yüklendi olayı", || {
            let _ = app().emit(FLUSH_EVENT, ());
            has("uploaded") || has("error")
        })
        .await;
        assert!(has("uploaded"), "{}: {:?}", b.name, events.lock().unwrap());
        assert_eq!(
            s.read(&remote).await.unwrap(),
            "editörde değişti, daha uzun\n"
        );
        assert!(no_temp_files(&s.names(&base).await));

        external_edit::external_edit_stop(app().clone(), app().state(), id.clone())
            .await
            .unwrap();
        assert!(!local.exists(), "yerel kopya silinmedi");
        s.remove(&base, true).await.unwrap();
        disconnect(&c).await;
    }
    app().unlisten(listener);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn external_edit_review_preserves_draft_on_conflict() {
    let backend = in_process(server::Opts::default()).await;
    let conn = connect_ok(&req(&backend)).await;
    let s = Sftp(conn.clone());
    let path = format!("{}/xaxa.conf", s.temp_dir().await);
    s.write(&path, "port=80\n").await.unwrap();
    let editor = std::env::current_exe()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let open = || {
        external_edit::external_edit_open(
            app().clone(),
            app().state(),
            app().state(),
            conn.clone(),
            path.clone(),
            Some(editor.clone()),
            Some(true),
        )
    };
    let id = open().await.unwrap();
    assert_eq!(open().await.unwrap(), id);
    let draft = app()
        .path()
        .app_cache_dir()
        .unwrap()
        .join("edit")
        .join(&id)
        .join("xaxa.conf");
    let preview = || async {
        let snapshot = external_edit::external_edit_preview(
            app().state(),
            app().state(),
            app().state(),
            id.clone(),
        )
        .await
        .unwrap();
        serde_json::to_value(snapshot).unwrap()
    };
    let save = |text: &str| {
        external_edit::external_edit_save_review(
            app().clone(),
            app().state(),
            app().state(),
            app().state(),
            id.clone(),
            text.into(),
        )
    };

    std::fs::write(&draft, "port=81\n").unwrap();
    let first = preview().await;
    assert_eq!(first["remote"], "port=80\n");
    assert_eq!(first["draft"], "port=81\n");
    std::fs::write(&draft, "port=82\n").unwrap();
    assert_eq!(
        save("port=81\n").await,
        Err("err.editor.draftChanged".into())
    );
    assert_eq!(s.read(&path).await.unwrap(), "port=80\n");
    save("port=82\n").await.unwrap();
    assert_eq!(s.read(&path).await.unwrap(), "port=82\n");

    std::fs::write(&draft, "port=83\n").unwrap();
    assert_eq!(preview().await["baseline"], "port=82\n");
    s.write(&path, "port=84\n").await.unwrap();
    assert_eq!(save("port=83\n").await, Err("err.editor.conflict".into()));
    assert_eq!(s.read(&path).await.unwrap(), "port=84\n");
    assert_eq!(preview().await["draft"], "port=83\n");

    disconnect(&conn).await;
    let offline = preview().await;
    assert!(offline["remote"].is_null());
    assert_eq!(offline["draft"], "port=83\n");
    external_edit::external_edit_stop(app().clone(), app().state(), id.clone())
        .await
        .unwrap();
    assert!(!draft.exists());
}

fn pause(id: &str) {
    sftp::transfer_pause(app().state(), id.into()).unwrap();
}

fn assert_valid_part(p: &Path, data: &[u8], direction: &str) -> Vec<u8> {
    let b = std::fs::read(p).unwrap();
    assert!(
        !b.is_empty() && b.len() < data.len(),
        "{direction} parça boyutu {}",
        b.len()
    );
    assert!(
        data.starts_with(&b),
        "{direction} duraklatıldığında parça kaynakla eşleşmedi"
    );
    b
}

fn change_part(p: &Path, data: &[u8], direction: &str) {
    let mut bytes = assert_valid_part(p, data, direction);
    bytes[0] ^= 0xFF;
    std::fs::write(p, bytes).unwrap();
}

fn assert_same_content(got: &[u8], data: &[u8], direction: &str) {
    assert_eq!(got.len(), data.len(), "{direction} boyutu farklı");
    assert!(got == data, "sürdürülen {direction} içeriği farklı");
}

fn partial_file(dir: &Path) -> PathBuf {
    std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| path.extension().is_some_and(|ext| ext == "part"))
        .expect("aktarım parçası")
}

/// Duraklatma parçayı saklar, `resume` kaldığı yerden tamamlar (indirme ve yükleme); kaynaktan büyük
/// hedef baştan yazılır.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn sftp_transfer_pause_and_resume() {
    let data = pattern(4 * 1024 * 1024, 11);
    let size = data.len() as u64;

    // İndirme
    let gate = Gate::new(GateAt::Offset(1024 * 1024));
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let root = b.server.as_ref().unwrap().root.clone();
    std::fs::write(root.join("kaynak.bin"), &data).unwrap();
    let c = connect_ok(&req(&b)).await;
    let s = Sftp(c.clone());
    let dir = local_temp();
    let dest = dir.join("hedef.bin");
    let task = {
        let (s, dest) = (Sftp(c.clone()), dest.clone());
        tokio::spawn(async move { s.download("/kaynak.bin", &dest, "e2e-dur-down").await })
    };
    stalled(&gate).await;
    pause("e2e-dur-down");
    gate.open.close();
    let r = tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
    assert_eq!(r, Err("err.transfer.paused".into()));
    assert!(!dest.exists());
    let part = partial_file(&dir);
    change_part(&part, &data, "indirme");
    s.download_opt("/kaynak.bin", &dest, "e2e-dur-down", true)
        .await
        .unwrap();
    assert_same_content(&std::fs::read(&dest).unwrap(), &data, "indirme");
    assert!(!part.exists());

    // Kaynaktan büyük parça: sürdürülmez, baştan yazılır
    std::fs::write(&dest, pattern(size as usize + 10, 99)).unwrap();
    s.download_opt("/kaynak.bin", &dest, "e2e-buyuk-parca", true)
        .await
        .unwrap();
    assert!(
        std::fs::read(&dest).unwrap() == data,
        "büyük parça sonrası içerik farklı"
    );
    disconnect(&c).await;

    // Yükleme
    let gate = Gate::new(GateAt::Offset(1024 * 1024));
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let root = b.server.as_ref().unwrap().root.clone();
    let src = dir.join("kaynak.bin");
    std::fs::write(&src, &data).unwrap();
    let c = connect_ok(&req(&b)).await;
    let s = Sftp(c.clone());
    let task = {
        let (s, src) = (Sftp(c.clone()), src.clone());
        tokio::spawn(async move { s.upload(&src, "/hedef.bin", "e2e-dur-up").await })
    };
    stalled(&gate).await;
    pause("e2e-dur-up");
    gate.open.close();
    let r = tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
    assert_eq!(r, Err("err.transfer.paused".into()));
    let rpart = partial_file(&root);
    assert!(!root.join("hedef.bin").exists());
    change_part(&rpart, &data, "yükleme");
    s.upload_opt(&src, "/hedef.bin", "e2e-dur-up", true)
        .await
        .unwrap();
    assert_same_content(
        &std::fs::read(root.join("hedef.bin")).unwrap(),
        &data,
        "yükleme",
    );
    assert_eq!(s.names("/").await, ["hedef.bin"], "parça kaldı");
    assert_eq!(sftp::active_transfers(&app().state()), 0);
    disconnect(&c).await;
}

/// Test bitince (panik dahil) hız sınırlarını kaldırır: durum testler arasında paylaşılıyor.
struct Unlimited;
impl Drop for Unlimited {
    fn drop(&mut self) {
        sftp::transfer_set_limits(app().state(), 0, 0).unwrap();
    }
}

/// Hız sınırı aktarımı yavaşlatır; sınırın kaldırılması çalışan aktarıma hemen yansır.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn sftp_transfer_speed_limit() {
    let _guard = Unlimited;
    let (progress_l, progress) = collect("transfer-progress").await;
    let b = in_process(server::Opts::default()).await;
    let root = b.server.as_ref().unwrap().root.clone();
    let data = pattern(1024 * 1024, 21);
    std::fs::write(root.join("bir.bin"), &data).unwrap();
    let c = connect_ok(&req(&b)).await;
    let s = Sftp(c.clone());
    let dir = local_temp();

    // 1 MiB, 256 KiB/sn: ilk parça beklemez, kalan ~3,9 sn
    sftp::transfer_set_limits(app().state(), 256 * 1024, 0).unwrap();
    let t = Instant::now();
    s.download("/bir.bin", &dir.join("bir.bin"), "e2e-hiz-down")
        .await
        .unwrap();
    let took = t.elapsed();
    assert!(
        took >= Duration::from_secs(3) && took < Duration::from_secs(60),
        "indirme {took:?}"
    );
    assert!(std::fs::read(dir.join("bir.bin")).unwrap() == data);

    // Yükleme sınırı ayrı: indirme sınırı yüklemeyi yavaşlatmaz, yükleme sınırı yavaşlatır
    let src = dir.join("bir.bin");
    sftp::transfer_set_limits(app().state(), 0, 256 * 1024).unwrap();
    let t = Instant::now();
    s.upload(&src, "/geri.bin", "e2e-hiz-up").await.unwrap();
    let took = t.elapsed();
    assert!(
        took >= Duration::from_secs(3) && took < Duration::from_secs(60),
        "yükleme {took:?}"
    );

    // Çok düşük sınırla başlayan aktarım, sınır kaldırılınca hemen biter (64 sn yerine)
    sftp::transfer_set_limits(app().state(), 16 * 1024, 0).unwrap();
    let task = {
        let (s, dest) = (Sftp(c.clone()), dir.join("yavas.bin"));
        tokio::spawn(async move { s.download("/bir.bin", &dest, "e2e-hiz-kaldir").await })
    };
    // Aktarım düşük sınırla gerçekten başlamış olmalı (sabit bekleme yerine ilk ilerleme olayı)
    wait_until("yavaş aktarımın ilk ilerlemesi", || {
        let _ = app().emit(FLUSH_EVENT, ());
        progress.lock().unwrap().iter().any(|e| {
            e["transferId"] == "e2e-hiz-kaldir" && e["done"].as_u64().is_some_and(|d| d > 0)
        })
    })
    .await;
    sftp::transfer_set_limits(app().state(), 0, 0).unwrap();
    let r = tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("sınır kaldırıldıktan sonra aktarım hızlanmadı")
        .unwrap();
    r.unwrap();
    assert!(std::fs::read(dir.join("yavas.bin")).unwrap() == data);
    disconnect(&c).await;
    app().unlisten(progress_l);
}

/// Gate'li sunucuya yükleme başlatır, ortasında duraklatır ve kaydedilen parçayı doğrular.
async fn paused_upload(
    c: &str,
    gate: &Gate,
    root: &Path,
    src: &Path,
    data: &[u8],
    id: &str,
) -> PathBuf {
    let task = {
        let (s, src, id) = (Sftp(c.into()), src.to_path_buf(), id.to_string());
        tokio::spawn(async move { s.upload(&src, "/hedef.bin", &id).await })
    };
    stalled(gate).await;
    pause(id);
    gate.open.close();
    let r = tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
    assert_eq!(r, Err("err.transfer.paused".into()));
    let part = partial_file(root);
    assert_valid_part(&part, data, "yükleme");
    part
}

/// Yeniden bağlanınca duraklatılmış yüklemenin uzak parçası yeni bağlantıya taşınır ve sürdürülür;
/// `transfer_discard` saklanan uzak parçayı siler.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn transfer_rebind_and_discard() {
    let data = pattern(4 * 1024 * 1024, 31);
    let dir = local_temp();
    let src = dir.join("kaynak.bin");
    std::fs::write(&src, &data).unwrap();

    // Yeniden bağlanma: parça eski bağlantıdan yenisine taşınır
    let gate = Gate::new(GateAt::Offset(1024 * 1024));
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let root = b.server.as_ref().unwrap().root.clone();
    let old = connect_ok(&req(&b)).await;
    let part = paused_upload(&old, &gate, &root, &src, &data, "e2e-rebind").await;
    let offset = std::fs::metadata(part).unwrap().len();
    let new = connect_ok(&req(&b)).await;
    sftp::transfer_rebind_conn(
        app().clone(),
        app().state(),
        app().state(),
        old.clone(),
        new.clone(),
    )
    .unwrap();
    disconnect(&old).await;
    let s = Sftp(new.clone());
    use std::sync::atomic::Ordering::Relaxed;
    gate.first_write_offset.store(u64::MAX, Relaxed);
    s.upload_opt(&src, "/hedef.bin", "e2e-rebind", true)
        .await
        .unwrap();
    assert_eq!(gate.first_write_offset.load(Relaxed), offset);
    assert_same_content(
        &std::fs::read(root.join("hedef.bin")).unwrap(),
        &data,
        "yükleme",
    );
    assert_eq!(s.names("/").await, ["hedef.bin"], "parça kaldı");
    disconnect(&new).await;

    // Vazgeçme: saklanan uzak parça silinir; bilinmeyen kimlik hata değildir
    let gate = Gate::new(GateAt::Offset(1024 * 1024));
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let root = b.server.as_ref().unwrap().root.clone();
    let c = connect_ok(&req(&b)).await;
    let part = paused_upload(&c, &gate, &root, &src, &data, "e2e-discard").await;
    sftp::transfer_discard(app().state(), app().state(), "e2e-discard".into())
        .await
        .unwrap();
    assert!(!part.exists(), "parça silinmedi");
    assert!(Sftp(c.clone()).names("/").await.is_empty());
    sftp::transfer_discard(app().state(), app().state(), "yok".into())
        .await
        .unwrap();
    disconnect(&c).await;
}

async fn remote_copy(
    src_conn: &str,
    src: &str,
    dst_conn: &str,
    dst: &str,
    id: &str,
    resume: bool,
) -> CmdResult<()> {
    sftp::sftp_remote_copy(
        app().clone(),
        app().state(),
        app().state(),
        src_conn.into(),
        src.into(),
        dst_conn.into(),
        dst.into(),
        id.into(),
        resume,
    )
    .await
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn sftp_retries_share_session_slot_after_subsystem_rejection() {
    let backend = in_process(Opts {
        reject_first_sftp_request: true,
        ..Opts::default()
    })
    .await;
    let conn = connect_ok(&req(&backend)).await;
    let ssh = app().state();
    let state = app().state();
    let rejected = sftp::session(&ssh, &state, &conn).await;
    assert!(rejected.is_err_and(|e| e.starts_with("err.sftp.subsystem|")));
    assert!(sftp::has_session_slot(&state, &conn));
    let (a, b) = tokio::join!(
        sftp::session(&ssh, &state, &conn),
        sftp::session(&ssh, &state, &conn),
    );
    assert!(Arc::ptr_eq(&a.unwrap(), &b.unwrap()));
    disconnect(&conn).await;
    assert!(!sftp::has_session_slot(&state, &conn));
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn sftp_resume_checks_existing_targets_with_equal_metadata() {
    let backend = in_process(server::Opts::default()).await;
    let remote = &backend.server.as_ref().unwrap().root;
    let local = local_temp();
    let c = connect_ok(&req(&backend)).await;
    let s = Sftp(c.clone());
    let mtime = std::time::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
    let write = |path: &Path, bytes: &[u8]| {
        std::fs::write(path, bytes).unwrap();
        std::fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(mtime)
            .unwrap();
    };
    let cases = [
        ("kucuk", vec![17; 64], vec![33; 64]),
        (
            "buyuk",
            vec![17; 1024 * 1024 + 1],
            vec![33; 1024 * 1024 + 1],
        ),
    ];
    for (src, dst, direction) in [
        (remote.join("indir"), local.join("indir"), "indirme"),
        (local.join("yukle"), remote.join("yukle"), "yükleme"),
        (remote.join("kopyala"), remote.join("hedef"), "uzak kopya"),
    ] {
        std::fs::create_dir_all(&src).unwrap();
        std::fs::create_dir_all(&dst).unwrap();
        for (name, source, old) in &cases {
            write(&src.join(name), source);
            write(&dst.join(name), old);
        }
        match direction {
            "indirme" => s.download_opt("/indir", &dst, "esit-meta-down", true).await,
            "yükleme" => s.upload_opt(&src, "/yukle", "esit-meta-up", true).await,
            _ => remote_copy(&c, "/kopyala", &c, "/hedef", "esit-meta-copy", true).await,
        }
        .unwrap();
        for (name, source, _) in &cases {
            assert_same_content(&std::fs::read(dst.join(name)).unwrap(), source, direction);
        }
    }
    disconnect(&c).await;
}

/// Yükleme izin ve zamanı korur; sunucu birleşik SETSTAT'ı reddederse ayrı isteklerle yine korur.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn sftp_upload_sets_attrs_even_when_combined_setstat_is_rejected() {
    use std::os::unix::fs::PermissionsExt;
    let mtime = std::time::UNIX_EPOCH + Duration::from_secs(1_600_000_000);
    let local = local_temp().join("zaman.txt");
    std::fs::write(&local, "içerik").unwrap();
    std::fs::File::options()
        .write(true)
        .open(&local)
        .unwrap()
        .set_modified(mtime)
        .unwrap();
    for reject in [false, true] {
        let backend = in_process(server::Opts {
            reject_combined_setstat: reject,
            ..Default::default()
        })
        .await;
        let root = backend.server.as_ref().unwrap().root.clone();
        std::fs::write(root.join("hedef.txt"), "eski").unwrap();
        std::fs::set_permissions(
            root.join("hedef.txt"),
            std::fs::Permissions::from_mode(0o640),
        )
        .unwrap();
        let c = connect_ok(&req(&backend)).await;
        Sftp(c.clone())
            .upload(&local, "/hedef.txt", &format!("e2e-setstat-{reject}"))
            .await
            .unwrap();
        let meta = std::fs::metadata(root.join("hedef.txt")).unwrap();
        assert_eq!(
            std::fs::read_to_string(root.join("hedef.txt")).unwrap(),
            "içerik"
        );
        assert_eq!(meta.permissions().mode() & 0o777, 0o640, "ret={reject}");
        assert_eq!(meta.modified().unwrap(), mtime, "ret={reject}");
        disconnect(&c).await;
    }
}

/// Sunucudan sunucuya kopya: klasör ağacı aynen taşınır; duraklatılan kopya kaldığı yerden sürer;
/// geçersiz ve kendi içine kopyalama reddedilir.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn sftp_remote_copy_between_servers() {
    let data = pattern(4 * 1024 * 1024, 41);
    let a = in_process(server::Opts::default()).await;
    let a_root = a.server.as_ref().unwrap().root.clone();
    std::fs::create_dir_all(a_root.join("dizin/alt")).unwrap();
    std::fs::write(a_root.join("dizin/buyuk.bin"), &data).unwrap();
    std::fs::write(a_root.join("dizin/alt/kucuk.txt"), "merhaba").unwrap();
    let gate = Gate::new(GateAt::Offset(1024 * 1024));
    let b = in_process(server::Opts {
        gate: Some(gate.clone()),
        ..Default::default()
    })
    .await;
    let b_root = b.server.as_ref().unwrap().root.clone();
    let ca = connect_ok(&req(&a)).await;
    let cb = connect_ok(&req(&b)).await;

    // Geçersiz yollar ve aynı sunucuda kendi altına kopya
    for (sc, sp, dc, dp) in [
        (&ca, "dizin", &cb, "/kopya"),
        (&ca, "/dizin", &cb, "kopya"),
        (&ca, "/dizin", &ca, "/dizin/alt/kopya"),
        (&ca, "/dizin", &ca, "/dizin"),
    ] {
        assert_eq!(
            remote_copy(sc, sp, dc, dp, "e2e-rc-gecersiz", false).await,
            Err("err.fs.invalidPath".into()),
            "{sp} -> {dp}"
        );
    }

    let task = {
        let (ca, cb) = (ca.clone(), cb.clone());
        tokio::spawn(
            async move { remote_copy(&ca, "/dizin", &cb, "/kopya", "e2e-rc", false).await },
        )
    };
    stalled(&gate).await;
    pause("e2e-rc");
    gate.open.close();
    let r = tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
    assert_eq!(r, Err("err.transfer.paused".into()));
    let part = partial_file(&b_root.join("kopya"));
    change_part(&part, &data, "sunucular arası");

    remote_copy(&ca, "/dizin", &cb, "/kopya", "e2e-rc", true)
        .await
        .unwrap();
    assert_same_content(
        &std::fs::read(b_root.join("kopya/buyuk.bin")).unwrap(),
        &data,
        "sunucular arası",
    );
    assert_eq!(
        std::fs::read_to_string(b_root.join("kopya/alt/kucuk.txt")).unwrap(),
        "merhaba"
    );
    assert!(!part.exists(), "parça kaldı");
    // Kaynak değişmez
    assert!(std::fs::read(a_root.join("dizin/buyuk.bin")).unwrap() == data);
    assert_eq!(sftp::active_transfers(&app().state()), 0);
    disconnect(&ca).await;
    disconnect(&cb).await;
}

/// Uzak kabuğun gördüğü yol: süreç içi sunucuda SFTP kökü gerçek klasör `<kök>`'tür, harici sunucuda aynıdır.
#[cfg(unix)]
fn exec_path(b: &Backend, p: &str) -> String {
    match &b.server {
        Some(srv) => format!("{}{p}", srv.root.to_string_lossy().trim_end_matches('/')),
        None => p.into(),
    }
}

#[cfg(unix)]
async fn remote_find(c: &str, dir: &str, query: &str) -> CmdResult<Vec<String>> {
    sftp::ssh_remote_find(app().state(), c.into(), dir.into(), query.into()).await
}

#[cfg(unix)]
async fn remote_archive(c: &str, dir: &str, names: &[&str], archive: &str) -> CmdResult<()> {
    let names = names.iter().map(|n| n.to_string()).collect();
    sftp::ssh_remote_archive(app().state(), c.into(), dir.into(), names, archive.into()).await
}

#[cfg(unix)]
async fn remote_extract(c: &str, archive: &str, dest: &str) -> CmdResult<()> {
    sftp::ssh_remote_extract(app().state(), c.into(), archive.into(), dest.into()).await
}

/// Uzak arama (büyük/küçük harf duyarsız, alt klasörler, kabuk enjeksiyonu yok), tar arşivleme ve açma;
/// geçersiz girdiler komut çalıştırılmadan reddedilir, başarısız komut hata döner.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: ekran (DISPLAY) gerekir; cargo test --lib e2e -- --ignored"]
async fn remote_find_archive_extract() {
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let s = Sftp(c.clone());
        let home = s.home().await;
        let base = s.temp_dir().await;
        let x = |p: &str| exec_path(&b, p);
        s.mkdir(&format!("{base}/kaynak")).await.unwrap();
        s.mkdir(&format!("{base}/kaynak/alt")).await.unwrap();
        s.write(&format!("{base}/kaynak/Rapor Final.TXT"), "bir")
            .await
            .unwrap();
        s.write(&format!("{base}/kaynak/alt/rapor-2.log"), "iki")
            .await
            .unwrap();
        s.write(&format!("{base}/kaynak/diger.txt"), "üç")
            .await
            .unwrap();

        let mut found = remote_find(&c, &x(&base), " rapor ").await.unwrap();
        found.sort();
        assert_eq!(
            found,
            [
                x(&format!("{base}/kaynak/Rapor Final.TXT")),
                x(&format!("{base}/kaynak/alt/rapor-2.log")),
            ],
            "{}",
            b.name
        );
        // Sorgu kabukta çalıştırılmaz
        assert_eq!(
            remote_find(&c, &x(&base), "$(touch xaxa-pwned)").await,
            Ok(vec![])
        );
        assert!(
            !s.names(&home).await.contains(&"xaxa-pwned".into()),
            "{}",
            b.name
        );
        for (dir, q) in [("göreli", "a"), ("/", ""), ("/", "a\nb"), ("-delete", "a")] {
            assert_eq!(
                remote_find(&c, dir, q).await,
                Err("err.fs.invalidPath".into()),
                "{dir:?} {q:?}"
            );
        }

        remote_archive(&c, &x(&base), &["kaynak"], "arsiv.tar.gz")
            .await
            .unwrap();
        s.mkdir(&format!("{base}/cikti")).await.unwrap();
        remote_extract(
            &c,
            &x(&format!("{base}/arsiv.tar.gz")),
            &x(&format!("{base}/cikti")),
        )
        .await
        .unwrap();
        assert_eq!(
            s.read(&format!("{base}/cikti/kaynak/alt/rapor-2.log"))
                .await
                .unwrap(),
            "iki"
        );
        assert_eq!(
            s.read(&format!("{base}/cikti/kaynak/diger.txt"))
                .await
                .unwrap(),
            "üç"
        );

        // Olmayan öğe: tar hata kodu ve stderr'i iletilir
        let res = remote_archive(&c, &x(&base), &["yok"], "bos.tar").await;
        assert!(
            res.as_ref()
                .is_err_and(|e| e.starts_with("err.sftp.error|")),
            "{}: {res:?}",
            b.name
        );
        for (names, archive) in [
            (&["../kaynak"][..], "a.tar"),
            (&[][..], "a.tar"),
            (&["kaynak"][..], "../a.tar"),
        ] {
            assert_eq!(
                remote_archive(&c, &x(&base), names, archive).await,
                Err("err.fs.invalidPath".into()),
                "{names:?} {archive}"
            );
        }
        assert_eq!(
            remote_extract(&c, &x(&format!("{base}/a.rar")), &x(&base)).await,
            Err("err.sftp.unsupportedArchive".into())
        );
        assert_eq!(
            remote_extract(&c, "a.tar", &x(&base)).await,
            Err("err.fs.invalidPath".into())
        );

        s.remove(&base, true).await.unwrap();
        disconnect(&c).await;
    }
}
