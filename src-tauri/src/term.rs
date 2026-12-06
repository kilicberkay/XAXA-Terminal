//! Yerel ve SSH terminallerinin ortak kayıt defteri. Uygulayıcılar `TermHandle`'ı gerçekler,
//! `Terminals::insert` ile kaydeder ve süreç/kanal bittiğinde `finished` çağırır.
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use crate::types::CmdResult;

pub trait TermHandle: Send + Sync {
    fn write(&self, data: &[u8]) -> CmdResult<()>;
    fn resize(&self, cols: u16, rows: u16) -> CmdResult<()>;
    /// Süreci/kanalı sonlandırır; tekrar çağrılması zararsız olmalı.
    fn close(&self);
}

#[derive(Default)]
pub struct Terminals {
    inner: Mutex<HashMap<String, Arc<dyn TermHandle>>>,
    flows: Mutex<HashMap<String, Arc<Flow>>>,
}

/// Akış denetimi: webview'a gönderilip xterm'in henüz işlemediği bayt sayısı. Okuyucular `FLOW_HIGH`
/// üstünde bekler; böylece hızlı çıktı (ör. `yes`) webview belleğini şişirmez, xterm'in 50 MB yazma
/// sınırında parça düşmez ve geri basınç kabuğa/sunucuya ulaşır. Ön yüz işlenen baytları `term_ack` ile bildirir.
#[derive(Default)]
pub struct Flow {
    /// Onaylanmamış bayt sayısı
    unacked: Mutex<usize>,
    closed: AtomicBool,
    cv: Condvar,
    notify: tokio::sync::Notify,
}

pub const FLOW_HIGH: usize = 4 * 1024 * 1024;
/// Onay hiç gelmezse (ör. kaybolan IPC) terminal donmasın: bu süreden sonra beklemeden gönderilir.
const FLOW_STALL: Duration = Duration::from_secs(2);

impl Flow {
    fn over(&self, unacked: usize) -> bool {
        !self.closed.load(Ordering::Acquire) && unacked > FLOW_HIGH
    }

    pub fn sent(&self, n: usize) {
        *self.unacked.lock().unwrap() += n;
    }

    pub fn ack(&self, n: usize) {
        let mut u = self.unacked.lock().unwrap();
        *u = u.saturating_sub(n);
        self.cv.notify_all();
        self.notify.notify_waiters();
    }

    fn close(&self) {
        let _u = self.unacked.lock().unwrap();
        self.closed.store(true, Ordering::Release);
        self.cv.notify_all();
        self.notify.notify_waiters();
    }

    /// İş parçacığı okuyucuları için (yerel PTY).
    pub fn wait_blocking(&self) {
        let deadline = Instant::now() + FLOW_STALL;
        let mut u = self.unacked.lock().unwrap();
        while self.over(*u) {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return;
            }
            u = self.cv.wait_timeout(u, left).unwrap().0;
        }
    }

    /// Async okuyucular için (SSH).
    pub async fn wait(&self) {
        let deadline = tokio::time::Instant::now() + FLOW_STALL;
        loop {
            // notified() kontrolden önce oluşturulur: arada gelen onay kaçmaz.
            let notified = self.notify.notified();
            if !self.over(*self.unacked.lock().unwrap()) {
                return;
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return;
            }
        }
    }
}

impl Terminals {
    pub fn new_id() -> String {
        uuid::Uuid::new_v4().to_string()
    }

    pub fn insert(&self, id: String, handle: Arc<dyn TermHandle>) {
        self.inner.lock().unwrap().insert(id, handle);
    }

    /// Okuyucunun bekleyeceği akış denetimi kaydı; terminal kapanınca bekleyen okuyucu serbest kalır.
    pub fn flow(&self, id: &str) -> Arc<Flow> {
        self.flows
            .lock()
            .unwrap()
            .entry(id.to_string())
            .or_default()
            .clone()
    }

    pub fn contains(&self, id: &str) -> bool {
        self.inner.lock().unwrap().contains_key(id)
    }

    fn get(&self, id: &str) -> CmdResult<Arc<dyn TermHandle>> {
        self.inner
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| "err.term.notFound".to_string())
    }

    fn remove(&self, id: &str) -> Option<Arc<dyn TermHandle>> {
        if let Some(f) = self.flows.lock().unwrap().remove(id) {
            f.close();
        }
        self.inner.lock().unwrap().remove(id)
    }

    pub fn close_all(&self) {
        for (_, f) in self.flows.lock().unwrap().drain() {
            f.close();
        }
        let handles: Vec<Arc<dyn TermHandle>> =
            self.inner.lock().unwrap().drain().map(|(_, h)| h).collect();
        for h in handles {
            h.close();
        }
    }
}

/// Çıktı birleştirme: her IPC mesajı ana iş parçacığında bir `eval` (1 KiB üstünde ek bir fetch) demektir.
pub const FLUSH_INTERVAL: Duration = Duration::from_millis(8);
pub const FLUSH_MAX_BYTES: usize = 64 * 1024;

/// Okuyucu iş parçacığının parçalarını birleştirip `send` ile iletir: boştayken gelen parça hemen gider
/// (yankı gecikmesi eklenmez), akış sürerken en çok `FLUSH_INTERVAL`'de veya `FLUSH_MAX_BYTES`'ta bir mesaj.
/// `send` false dönerse ya da kanal kapanıp kalan veri gönderilince döner.
pub fn forward_coalesced(rx: Receiver<Vec<u8>>, mut send: impl FnMut(Vec<u8>) -> bool) {
    let mut buf: Vec<u8> = Vec::new();
    let mut last: Option<Instant> = None;
    loop {
        let next = match last {
            Some(t) if !buf.is_empty() => {
                rx.recv_timeout((t + FLUSH_INTERVAL).saturating_duration_since(Instant::now()))
            }
            _ => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
        };
        match next {
            Ok(chunk) => {
                if buf.is_empty() {
                    buf = chunk;
                } else {
                    buf.extend_from_slice(&chunk);
                }
                let recent = last.is_some_and(|t| t.elapsed() < FLUSH_INTERVAL);
                if recent && buf.len() < FLUSH_MAX_BYTES {
                    continue;
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => {
                if !buf.is_empty() {
                    send(buf);
                }
                return;
            }
        }
        last = Some(Instant::now());
        if !send(std::mem::take(&mut buf)) {
            return;
        }
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct TermExit<'a> {
    term_id: &'a str,
    code: Option<i32>,
}

/// Okuyucu görev/iş parçacığı, süreç veya kanal bittiğinde çağırır: kaydı siler ve `term-exit` yayar.
pub fn finished<R: Runtime>(app: &AppHandle<R>, id: &str, code: Option<i32>) {
    app.state::<Terminals>().remove(id);
    // Okuyucu tokio görevinden çağrılır: kayıt dosyasının diske yazılması beklenmez.
    crate::session_log::stop_detached(id);
    let _ = app.emit("term-exit", TermExit { term_id: id, code });
}

#[tauri::command(async)]
pub fn term_write(terms: State<'_, Terminals>, term_id: String, data: String) -> CmdResult<()> {
    terms.get(&term_id)?.write(data.as_bytes())
}

#[tauri::command(async)]
pub fn term_write_raw(
    terms: State<'_, Terminals>,
    term_id: String,
    data: Vec<u8>,
) -> CmdResult<()> {
    terms.get(&term_id)?.write(&data)
}

/// xterm'in işlediği bayt sayısı (akış denetimi). Bilinmeyen terminal sessizce yok sayılır.
#[tauri::command]
pub fn term_ack(terms: State<'_, Terminals>, term_id: String, bytes: usize) {
    if let Some(f) = terms.flows.lock().unwrap().get(&term_id) {
        f.ack(bytes);
    }
}

#[tauri::command(async)]
pub fn term_resize(
    terms: State<'_, Terminals>,
    term_id: String,
    cols: u16,
    rows: u16,
) -> CmdResult<()> {
    if cols == 0 || rows == 0 {
        return Ok(());
    }
    terms.get(&term_id)?.resize(cols, rows)
}

#[tauri::command]
pub fn term_close(terms: State<'_, Terminals>, term_id: String) -> CmdResult<()> {
    if let Some(h) = terms.remove(&term_id) {
        h.close();
    }
    crate::session_log::stop_detached(&term_id);
    Ok(())
}

/// Testler için ekran gerektirmeyen sahte (MockRuntime) Tauri uygulaması ve olay toplayıcı.
#[cfg(test)]
pub(crate) mod testing {
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    use serde_json::Value;
    use tauri::test::{MockRuntime, mock_builder, mock_context, noop_assets};
    use tauri::{App, Emitter, Listener};

    const FLUSH: &str = "test-flush";

    pub fn mock_app() -> App<MockRuntime> {
        build(None)
    }

    /// Uygulama klasörleri (önbellek: `<root>/caches`) gerçek kullanıcı klasörleri yerine `root` altında.
    pub fn mock_app_at(root: &std::path::Path) -> App<MockRuntime> {
        build(Some(root))
    }

    fn build(root: Option<&std::path::Path>) -> App<MockRuntime> {
        let mut ctx = mock_context(noop_assets());
        ctx.config_mut().app.app_directories_override =
            root.map(|r| tauri::utils::config::AppDirectoriesOverride::Root(r.to_path_buf()));
        let app = mock_builder()
            .manage(super::Terminals::default())
            .build(ctx)
            .unwrap();
        // Dinleyici tablosu meşgulken yayılan olaylar kuyruğa alınır; dinleyicisi olan bir sonraki emit'te iletilir.
        app.listen_any(FLUSH, |_| {});
        app
    }

    /// `event` yüklerini JSON olarak toplar.
    pub fn collect(app: &App<MockRuntime>, event: &str) -> Arc<Mutex<Vec<Value>>> {
        let got = Arc::new(Mutex::new(Vec::new()));
        let sink = got.clone();
        app.listen_any(event, move |e| {
            sink.lock()
                .unwrap()
                .push(serde_json::from_str(e.payload()).unwrap())
        });
        got
    }

    /// `cond` sağlanana kadar (en çok 15 sn) bekler; kuyruktaki olaylar her turda boşaltılır.
    pub fn wait_until(app: &App<MockRuntime>, what: &str, mut cond: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            let _ = app.emit(FLUSH, ());
            if cond() {
                return;
            }
            assert!(Instant::now() < deadline, "zaman aşımı: {what}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// `key == value` olan ilk olayı bekler.
    pub fn wait_event(
        app: &App<MockRuntime>,
        events: &Mutex<Vec<Value>>,
        key: &str,
        value: &str,
    ) -> Value {
        let find = || {
            events
                .lock()
                .unwrap()
                .iter()
                .find(|e| e[key] == value)
                .cloned()
        };
        wait_until(app, &format!("{key}={value} olayı"), || find().is_some());
        find().unwrap()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::testing::*;
    use super::*;

    #[derive(Default)]
    struct Fake {
        written: Mutex<Vec<u8>>,
        sizes: Mutex<Vec<(u16, u16)>>,
        closed: AtomicUsize,
    }

    impl TermHandle for Fake {
        fn write(&self, data: &[u8]) -> CmdResult<()> {
            self.written.lock().unwrap().extend_from_slice(data);
            Ok(())
        }
        fn resize(&self, cols: u16, rows: u16) -> CmdResult<()> {
            self.sizes.lock().unwrap().push((cols, rows));
            Ok(())
        }
        fn close(&self) {
            self.closed.fetch_add(1, Ordering::SeqCst);
        }
    }

    fn register(app: &tauri::App<tauri::test::MockRuntime>) -> (String, Arc<Fake>) {
        let id = Terminals::new_id();
        let fake = Arc::new(Fake::default());
        app.state::<Terminals>().insert(id.clone(), fake.clone());
        (id, fake)
    }

    #[test]
    fn flow_blocks_over_budget_until_ack_or_close() {
        let flow = Arc::new(Flow::default());
        flow.sent(FLOW_HIGH);
        let t = Instant::now();
        flow.wait_blocking(); // sınırda beklemez
        assert!(t.elapsed() < Duration::from_millis(100));

        flow.sent(1);
        let f = flow.clone();
        let acker = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            f.ack(1);
        });
        let t = Instant::now();
        flow.wait_blocking();
        let waited = t.elapsed();
        acker.join().unwrap();
        assert!(waited >= Duration::from_millis(40), "{waited:?}");
        assert!(waited < FLOW_STALL, "{waited:?}");

        // Fazla onay sayacı eksiye düşürmez; kapanınca bekleme biter.
        flow.ack(usize::MAX);
        flow.sent(FLOW_HIGH + 1);
        flow.close();
        let t = Instant::now();
        flow.wait_blocking();
        assert!(t.elapsed() < Duration::from_millis(100));
    }

    #[tokio::test(start_paused = true)]
    async fn flow_async_wait_has_stall_limit() {
        let flow = Flow::default();
        flow.sent(FLOW_HIGH + 1);
        let t = tokio::time::Instant::now();
        flow.wait().await; // onay gelmezse FLOW_STALL sonra devam eder
        assert_eq!(t.elapsed(), FLOW_STALL);

        let flow = Arc::new(Flow::default());
        flow.sent(FLOW_HIGH + 1);
        let f = flow.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            f.ack(FLOW_HIGH);
        });
        let t = tokio::time::Instant::now();
        flow.wait().await;
        assert_eq!(t.elapsed(), Duration::from_millis(10));
    }

    #[test]
    fn coalesces_bursts_without_delaying_idle_output() {
        let (tx, rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(1024);
        let got = Arc::new(Mutex::new(Vec::<(Instant, Vec<u8>)>::new()));
        let sink = got.clone();
        let fwd = std::thread::spawn(move || {
            forward_coalesced(rx, |b| {
                sink.lock().unwrap().push((Instant::now(), b));
                true
            })
        });
        // Boştayken tek parça bekletilmeden gider.
        let t0 = Instant::now();
        tx.send(b"a".to_vec()).unwrap();
        while got.lock().unwrap().is_empty() {
            std::thread::yield_now();
        }
        assert!(got.lock().unwrap()[0].0 - t0 < FLUSH_INTERVAL);
        // Ardışık küçük parçalar az sayıda mesajda, sırası ve içeriği korunarak birleşir.
        let mut want = b"a".to_vec();
        for i in 0..1000u32 {
            let c = i.to_le_bytes().to_vec();
            want.extend_from_slice(&c);
            tx.send(c).unwrap();
        }
        // FLUSH_MAX_BYTES'a ulaşan tampon beklemeden gönderilir.
        let big = vec![7u8; FLUSH_MAX_BYTES * 2];
        want.extend_from_slice(&big);
        tx.send(big).unwrap();
        drop(tx);
        fwd.join().unwrap();
        let got = got.lock().unwrap();
        let all: Vec<u8> = got.iter().flat_map(|(_, b)| b.clone()).collect();
        assert_eq!(all, want);
        assert!(got.len() < 20, "{} mesaj", got.len());
        // Gönderim başarısızsa kalan parçalar okunmadan döner.
        let (tx, rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(4);
        tx.send(b"x".to_vec()).unwrap();
        let mut calls = 0;
        forward_coalesced(rx, |_| {
            calls += 1;
            false
        });
        assert_eq!(calls, 1);
    }

    #[test]
    fn ids_are_unique() {
        let a = Terminals::new_id();
        assert_ne!(a, Terminals::new_id());
        assert!(uuid::Uuid::parse_str(&a).is_ok());
    }

    #[test]
    fn write_resize_close_route_to_handle() {
        let app = mock_app();
        let (id, fake) = register(&app);
        let (other_id, other) = register(&app);

        term_write(app.state(), id.clone(), "ls -la\r".into()).unwrap();
        term_write(app.state(), id.clone(), "ğ".into()).unwrap();
        assert_eq!(*fake.written.lock().unwrap(), "ls -la\rğ".as_bytes());
        term_write_raw(app.state(), id.clone(), vec![0x7f, 0x9d, 0xff]).unwrap();
        assert!(fake.written.lock().unwrap().ends_with(&[0x7f, 0x9d, 0xff]));
        assert!(other.written.lock().unwrap().is_empty());

        term_resize(app.state(), id.clone(), 120, 40).unwrap();
        // Sıfır boyut (gizli sekme) yok sayılır; bilinmeyen oturumda bile hata vermez.
        term_resize(app.state(), id.clone(), 0, 40).unwrap();
        term_resize(app.state(), id.clone(), 120, 0).unwrap();
        term_resize(app.state(), "yok".into(), 0, 0).unwrap();
        assert_eq!(*fake.sizes.lock().unwrap(), [(120, 40)]);

        term_close(app.state(), id.clone()).unwrap();
        assert_eq!(fake.closed.load(Ordering::SeqCst), 1);
        // Kapanan oturum kayıttan silinir; tekrar kapatmak zararsız ve handle'a ulaşmaz.
        term_close(app.state(), id.clone()).unwrap();
        assert_eq!(fake.closed.load(Ordering::SeqCst), 1);
        assert_eq!(
            term_write(app.state(), id.clone(), "x".into()),
            Err("err.term.notFound".into())
        );
        assert!(term_resize(app.state(), id, 80, 24).is_err());

        // Diğer oturum etkilenmez.
        assert_eq!(other.closed.load(Ordering::SeqCst), 0);
        term_write(app.state(), other_id, "y".into()).unwrap();
    }

    #[test]
    fn unknown_session_errors() {
        let app = mock_app();
        assert!(term_write(app.state(), "yok".into(), "x".into()).is_err());
        assert!(term_write_raw(app.state(), "yok".into(), vec![0xff]).is_err());
        assert!(term_resize(app.state(), "yok".into(), 80, 24).is_err());
        term_close(app.state(), "yok".into()).unwrap();
    }

    #[test]
    fn finished_removes_and_emits_exit() {
        let app = mock_app();
        let exits = collect(&app, "term-exit");
        let (id, fake) = register(&app);
        let (id2, _) = register(&app);

        finished(app.handle(), &id, Some(3));
        let ev = wait_event(&app, &exits, "termId", &id);
        assert_eq!(ev, serde_json::json!({"termId": id, "code": 3}));
        crate::types::api_ts::assert_matches("TermExitEvent", &ev);
        assert!(term_write(app.state(), id.clone(), "x".into()).is_err());
        // Süreç kendiliğinden bittiğinde close çağrılmaz.
        assert_eq!(fake.closed.load(Ordering::SeqCst), 0);

        // Kod bilinmiyorsa null; kayıtta olmayan kimlik için de olay yayılır (term_close sonrası).
        finished(app.handle(), &id2, None);
        assert_eq!(
            wait_event(&app, &exits, "termId", &id2)["code"],
            serde_json::Value::Null
        );
        assert!(term_write(app.state(), id2.clone(), "x".into()).is_err());
        finished(app.handle(), &id2, Some(0));
        wait_until(&app, "üçüncü olay", || exits.lock().unwrap().len() == 3);
    }

    #[test]
    fn close_and_finished_stop_session_log() {
        let dir = tempfile::tempdir().unwrap();
        let app = mock_app();
        let (id1, _) = register(&app);
        let (id2, _) = register(&app);
        let p1 = dir.path().join("t1.log");
        let p2 = dir.path().join("t2.log");

        crate::session_log::start(id1.clone(), &p1.display().to_string(), false).unwrap();
        crate::session_log::start(id2.clone(), &p2.display().to_string(), false).unwrap();
        crate::session_log::tee(&id1, b"a");
        crate::session_log::tee(&id2, b"b");

        term_close(app.state(), id1.clone()).unwrap();
        finished(app.handle(), &id2, Some(0));

        // Kapatıldıktan sonra tee artık dosyaya yazmamalı; kuyruktaki veri arka planda yazılır.
        crate::session_log::tee(&id1, b"x");
        crate::session_log::tee(&id2, b"y");
        let read = |p: &std::path::Path| std::fs::read(p).unwrap();
        wait_until(&app, "kayıtlar diske yazıldı", || {
            read(&p1) == b"a" && read(&p2) == b"b"
        });
        std::thread::sleep(std::time::Duration::from_millis(50));
        assert_eq!(read(&p1), b"a");
        assert_eq!(read(&p2), b"b");
    }
}
