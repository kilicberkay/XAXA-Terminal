//! Oturum kaydı: terminal çıktısını dosyaya yazar.
//! `tee` yerel ve SSH okuyucularından her çıktı parçası için çağrılır; kayıt yoksa yalnızca bir atomik okuma yapar.
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex, OnceLock, mpsc};
use std::thread::JoinHandle;

use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::term::Terminals;
use crate::types::CmdResult;

struct LogHandle {
    tx: Mutex<Option<mpsc::SyncSender<Vec<u8>>>>,
    writer: Mutex<Option<JoinHandle<std::io::Result<()>>>>,
}

/// Etkin kayıt sayısı: `tee` sıcak yolunda kilit almadan çıkmak için
static ACTIVE: AtomicUsize = AtomicUsize::new(0);
static LOGS: LazyLock<Mutex<HashMap<String, Arc<LogHandle>>>> = LazyLock::new(Default::default);
/// Hata olayı için; ilk session_log_start'ta atanır (süreçte tek uygulama vardır).
static APP: OnceLock<AppHandle> = OnceLock::new();

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct LogError<'a> {
    term_id: &'a str,
    message: String,
}

fn write_chunk(out: &mut BufWriter<File>, strip: &mut Option<AnsiStrip>, data: &[u8]) -> std::io::Result<()> {
    match strip {
        Some(s) => {
            let mut buf = Vec::with_capacity(data.len());
            s.feed(data, &mut buf);
            out.write_all(&buf)?;
        }
        None => out.write_all(data)?,
    }
    Ok(())
}

pub fn tee(term_id: &str, data: &[u8]) {
    if ACTIVE.load(Ordering::Relaxed) == 0 {
        return;
    }
    let entry = {
        let logs = LOGS.lock().unwrap();
        logs.get(term_id).cloned()
    };
    let Some(entry) = entry else { return };
    // Disk yazımı ayrı iş parçacığında yapılır; tokio görevini bloklamaz.
    if let Some(tx) = entry.tx.lock().unwrap().as_ref() {
        let _ = tx.try_send(data.to_vec());
    }
}

fn create_file(path: &Path) -> std::io::Result<File> {
    if let Ok(meta) = std::fs::symlink_metadata(path)
        && meta.file_type().is_symlink()
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "refusing to write session log through symlink",
        ));
    }
    let mut opts = OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        opts.mode(0o600);
        let f = opts.open(path)?;
        // Var olan dosyada mode uygulanmaz
        f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        Ok(f)
    }
    #[cfg(not(unix))]
    opts.open(path)
}

/// Terminalin çıktısını `path` dosyasına yazmaya başlar. plain=true ise ANSI kaçış dizileri ayıklanır.
#[tauri::command]
pub async fn session_log_start(
    app: AppHandle,
    terms: tauri::State<'_, Terminals>,
    term_id: String,
    path: String,
    plain: bool,
) -> CmdResult<()> {
    if !terms.contains(&term_id) {
        return Err("err.term.notFound".into());
    }
    APP.get_or_init(|| app);
    tokio::task::spawn_blocking(move || start(term_id, &path, plain))
        .await
        .map_err(|e| crate::err!("err.log.open", error = e))?
}

pub(crate) fn start(term_id: String, path: &str, plain: bool) -> CmdResult<()> {
    let path = Path::new(path);
    if !path.is_absolute() {
        return Err("err.log.absolute".into());
    }
    let file = create_file(path).map_err(|e| crate::err!("err.log.open", error = e))?;
    start_with_file(term_id, file, plain);
    Ok(())
}

fn start_with_file(term_id: String, file: File, plain: bool) {
    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(512);
    let handle = Arc::new(LogHandle {
        tx: Mutex::new(Some(tx)),
        writer: Mutex::new(None),
    });
    let id_for_thread = term_id.clone();
    let entry_for_thread = Arc::downgrade(&handle);
    let jh = std::thread::spawn(move || {
        let mut out = BufWriter::new(file);
        let mut strip = plain.then(AnsiStrip::default);
        while let Ok(chunk) = rx.recv() {
            let mut batch_bytes = chunk.len();
            let mut write_res = write_chunk(&mut out, &mut strip, &chunk);
            while write_res.is_ok() && batch_bytes < 256 * 1024 {
                match rx.try_recv() {
                    Ok(more) => {
                        batch_bytes += more.len();
                        write_res = write_chunk(&mut out, &mut strip, &more);
                    }
                    Err(_) => break,
                }
            }
            let flush_res = write_res.and_then(|()| out.flush());
            if let Err(e) = flush_res {
                if let Some(entry) = entry_for_thread.upgrade() {
                    let mut logs = LOGS.lock().unwrap();
                    if logs.get(&id_for_thread).is_some_and(|cur| Arc::ptr_eq(cur, &entry)) {
                        logs.remove(&id_for_thread);
                        ACTIVE.store(logs.len(), Ordering::Relaxed);
                    }
                }
                if let Some(app) = APP.get() {
                    let _ = app.emit(
                        "session-log-error",
                        LogError {
                            term_id: &id_for_thread,
                            message: crate::err!("err.log.stopped", error = e),
                        },
                    );
                }
                return Err(e);
            }
        }
        out.flush()
    });
    *handle.writer.lock().unwrap() = Some(jh);
    let prev = {
        let mut logs = LOGS.lock().unwrap();
        let prev = logs.insert(term_id, handle);
        ACTIVE.store(logs.len(), Ordering::Relaxed);
        prev
    };
    if let Some(prev) = prev {
        let _ = finish_handle(&prev);
    }
}

fn finish_handle(entry: &LogHandle) -> CmdResult<()> {
    entry.tx.lock().unwrap().take();
    if let Some(jh) = entry.writer.lock().unwrap().take() {
        match jh.join() {
            Ok(Ok(())) => {}
            Ok(Err(e)) => return Err(crate::err!("err.log.write", error = e)),
            Err(_) => return Err("err.log.write".into()),
        }
    }
    Ok(())
}

pub fn stop(term_id: &str) -> CmdResult<()> {
    let entry = {
        let mut logs = LOGS.lock().unwrap();
        let entry = logs.remove(term_id);
        ACTIVE.store(logs.len(), Ordering::Relaxed);
        entry
    };
    if let Some(entry) = entry {
        finish_handle(&entry)?;
    }
    Ok(())
}

pub fn stop_all() {
    let entries: Vec<Arc<LogHandle>> = {
        let mut logs = LOGS.lock().unwrap();
        let list = logs.drain().map(|(_, e)| e).collect();
        ACTIVE.store(0, Ordering::Relaxed);
        list
    };
    for entry in entries {
        let _ = finish_handle(&entry);
    }
}

#[tauri::command]
pub async fn session_log_stop(term_id: String) -> CmdResult<()> {
    tokio::task::spawn_blocking(move || stop(&term_id))
        .await
        .map_err(|e| crate::err!("err.log.write", error = e))?
}

#[derive(Default, Clone, Copy, PartialEq, Debug)]
enum State {
    #[default]
    Ground,
    /// ESC görüldü
    Esc,
    /// ESC ve ara bayt(lar) (0x20-0x2F), son bayt bekleniyor; ör. ESC ( B
    EscInter,
    /// ESC [ … son bayt (0x40-0x7E)
    Csi,
    /// OSC/DCS/SOS/PM/APC: BEL veya ST (ESC \) ile biter
    Str,
    /// dizge içinde ESC görüldü
    StrEsc,
}

/// Parçalara bölünmüş dizileri de doğru ayıklayan akış tabanlı ANSI temizleyici; \r\n → \n.
#[derive(Default)]
struct AnsiStrip {
    state: State,
    /// bekleyen \r (ardından \n gelirse atılır)
    cr: bool,
}

const ESC: u8 = 0x1b;

impl AnsiStrip {
    fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) {
        for &b in input {
            self.byte(b, out);
        }
    }

    fn byte(&mut self, b: u8, out: &mut Vec<u8>) {
        match self.state {
            State::Ground => match b {
                ESC => self.state = State::Esc,
                b'\r' => self.cr = true, // art arda \r tek \r sayılır
                0x07 => {}
                _ => {
                    if self.cr && b != b'\n' {
                        out.push(b'\r');
                    }
                    self.cr = false;
                    out.push(b);
                }
            },
            State::Esc => {
                self.state = match b {
                    b'[' => State::Csi,
                    b']' | b'P' | b'X' | b'^' | b'_' => State::Str,
                    0x20..=0x2f => State::EscInter,
                    ESC => State::Esc,
                    _ => State::Ground,
                }
            }
            State::EscInter => {
                if !(0x20..=0x2f).contains(&b) {
                    self.state = State::Ground;
                }
            }
            State::Csi => match b {
                0x40..=0x7e => self.state = State::Ground,
                ESC => self.state = State::Esc,
                0x18 | 0x1a => self.state = State::Ground, // CAN/SUB diziyi iptal eder
                _ => {}
            },
            State::Str => match b {
                0x07 => self.state = State::Ground,
                ESC => self.state = State::StrEsc,
                _ => {}
            },
            State::StrEsc => {
                if b == b'\\' {
                    self.state = State::Ground;
                } else {
                    // ST değil: dizge biter, ESC yeni bir dizinin başıdır
                    self.state = State::Esc;
                    self.byte(b, out);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strip_chunks(chunks: &[&[u8]]) -> String {
        let mut s = AnsiStrip::default();
        let mut out = Vec::new();
        for c in chunks {
            s.feed(c, &mut out);
        }
        String::from_utf8(out).unwrap()
    }

    fn strip(input: &str) -> String {
        strip_chunks(&[input.as_bytes()])
    }

    #[test]
    fn colors_removed() {
        assert_eq!(strip("\x1b[1;31mhata\x1b[0m tamam"), "hata tamam");
        assert_eq!(strip("\x1b[38;2;255;0;0mx\x1b[m"), "x");
    }

    #[test]
    fn cursor_moves_and_modes_removed() {
        assert_eq!(strip("a\x1b[2Kb\x1b[10;5Hc\x1b[?25ld\x1b[?2004h"), "abcd");
        assert_eq!(strip("\x1b7x\x1b8\x1b(By\x1b=z\x1bM"), "xyz");
    }

    #[test]
    fn osc_with_bel_and_st() {
        assert_eq!(strip("\x1b]0;başlık\x07$ ls"), "$ ls");
        assert_eq!(strip("\x1b]7;file://h/tmp\x1b\\$ "), "$ ");
        assert_eq!(strip("\x1bP+q544e\x1b\\ok"), "ok");
    }

    #[test]
    fn string_ended_by_other_escape() {
        assert_eq!(strip("\x1b]0;t\x1b[31mx"), "x");
    }

    #[test]
    fn split_sequences() {
        assert_eq!(strip_chunks(&[b"a\x1b", b"[3", b"1m", b"b"]), "ab");
        assert_eq!(strip_chunks(&[b"\x1b]0;ba", b"slik\x1b", b"\\c"]), "c");
        assert_eq!(strip_chunks(&[b"x\r", b"\ny"]), "x\ny");
    }

    #[test]
    fn crlf_normalized() {
        assert_eq!(strip("a\r\nb\r\r\nc"), "a\nb\nc");
        assert_eq!(strip("%10\r%20\n"), "%10\r%20\n");
        assert_eq!(strip("son\r"), "son");
    }

    #[test]
    fn utf8_and_bel_kept_or_dropped() {
        assert_eq!(strip("çğış\x07ü"), "çğışü");
    }

    /// Ayıklayıcının bütün durumlarından geçen derlem ve beklenen çıktısı.
    const CORPUS: &[u8] = b"\x1b[1;31mk\xc4\xb1rm\xc4\xb1z\xc4\xb1\x1b[0m \x1b]0;ba\xc5\x9fl\xc4\xb1k\x07\x1b]7;file://h\x1b\\\x1bP+q\x1b\\a\r\nb\r\r\nc\rd\x1b(B\x1b7\x1b8e\x1b[12\x18f\x1b\x1b[0mg\x1b]2;t\x1b[1mh\x07\xc3\xbc\x1b[?2004h\x1b=\x1b ]ix\r\x1b[K\nson\r";
    const CORPUS_OUT: &str = "kırmızı a\nb\nc\rdefghüix\nson";

    #[test]
    fn random_chunk_splits_match_whole_input() {
        assert_eq!(strip_chunks(&[CORPUS]), CORPUS_OUT);
        // Bütün iki parçalı bölmeler
        for i in 0..=CORPUS.len() {
            assert_eq!(
                strip_chunks(&[&CORPUS[..i], &CORPUS[i..]]),
                CORPUS_OUT,
                "bölme {i}"
            );
        }
        // Belirlenimci sözde rastgele bölmeler (xorshift), boş parçalar dahil
        let mut seed = 0x2545_f491_4f6c_dd1du64;
        let mut next = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        for round in 0..2000 {
            let mut s = AnsiStrip::default();
            let mut out = Vec::new();
            let mut rest = CORPUS;
            while !rest.is_empty() {
                let n = (next() % 9) as usize;
                let (head, tail) = rest.split_at(n.min(rest.len()));
                s.feed(head, &mut out);
                rest = tail;
            }
            assert_eq!(String::from_utf8(out).unwrap(), CORPUS_OUT, "tur {round}");
        }
    }

    // ---------- dosyaya yazma (süreç geneli LOGS/ACTIVE: testler sırayla) ----------

    static SERIAL: Mutex<()> = Mutex::new(());

    fn serial() -> std::sync::MutexGuard<'static, ()> {
        SERIAL.lock().unwrap_or_else(|e| e.into_inner())
    }

    struct TempDir(std::path::PathBuf);
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn temp() -> TempDir {
        let dir = std::env::temp_dir().join(format!("xaxa-log-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        TempDir(dir)
    }

    fn active() -> usize {
        ACTIVE.load(Ordering::Relaxed)
    }

    fn read(p: &Path) -> Vec<u8> {
        std::fs::read(p).unwrap()
    }

    /// Salt okunur tanıtıcı: her yazma girişimi hata verir (dolu disk benzeri).
    fn failing_file(dir: &Path) -> File {
        let p = dir.join("salt-okunur.log");
        std::fs::write(&p, "").unwrap();
        File::open(&p).unwrap()
    }

    fn wait_read(p: &Path, expected: &[u8]) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while std::time::Instant::now() < deadline {
            if read(p) == expected {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        assert_eq!(read(p), expected);
    }

    #[test]
    fn file_logging() {
        let _g = serial();
        let t = temp();
        let s = |p: &Path| p.display().to_string();
        let (raw, plain, raw2) = (
            t.0.join("ham.log"),
            t.0.join("duz.log"),
            t.0.join("ham2.log"),
        );

        assert!(
            start("t-goreli".into(), "goreli.log", false)
                .unwrap_err()
                .contains("err.log.absolute")
        );
        assert!(
            start("t-klasor".into(), &s(&t.0), false)
                .unwrap_err()
                .starts_with("err.log.open|")
        );
        assert_eq!(active(), 0);

        // Var olan dosya kesilir ve 0600 yapılır.
        std::fs::write(&raw, "eski içerik").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&raw, std::fs::Permissions::from_mode(0o644)).unwrap();
        }
        start("t-ham".into(), &s(&raw), false).unwrap();
        start("t-duz".into(), &s(&plain), true).unwrap();
        assert_eq!(active(), 2);
        assert_eq!(read(&raw), b"");
        #[cfg(unix)]
        for p in [&raw, &plain] {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(p).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }

        // Her parça diske yazılır (durdurmayı beklemeden); başka terminalin çıktısı karışmaz.
        let data = b"\x1b[31mkirmizi\x1b[0m\r\n";
        for id in ["t-ham", "t-duz", "t-baska"] {
            tee(id, data);
        }
        wait_read(&raw, data);
        wait_read(&plain, b"kirmizi\n");
        // plain kipinde parçalara bölünmüş dizi de ayıklanır.
        tee("t-duz", b"\x1b[3");
        tee("t-duz", b"2mz\r");
        tee("t-duz", b"\n");
        wait_read(&plain, b"kirmizi\nz\n");

        // Aynı terminal yeniden başlatılırsa önceki dosya kapanır, yeni dosyaya yazılır.
        start("t-ham".into(), &s(&raw2), false).unwrap();
        assert_eq!(active(), 2);
        tee("t-ham", b"x");
        wait_read(&raw2, b"x");
        assert_eq!(read(&raw), data);
        // Aynı dosyaya yeniden başlatma onu keser.
        start("t-ham".into(), &s(&raw2), false).unwrap();
        assert_eq!(read(&raw2), b"");

        // Durdurma; başlamamış veya durmuş kaydı durdurmak hata değil.
        stop("t-ham").unwrap();
        stop("t-ham").unwrap();
        stop("t-hic").unwrap();
        assert_eq!(active(), 1);
        stop("t-duz").unwrap();
        assert_eq!(active(), 0);
        tee("t-ham", b"y");
        tee("t-duz", b"y");
        assert_eq!(
            (read(&raw2), read(&plain)),
            (b"".to_vec(), b"kirmizi\nz\n".to_vec())
        );
    }

    #[test]
    fn tee_fast_path_skips_lock() {
        let _g = serial();
        assert_eq!(active(), 0);
        let held = LOGS.lock().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            tee("t-yok", b"veri");
            tx.send(()).unwrap();
        });
        let fast = rx.recv_timeout(std::time::Duration::from_secs(5)).is_ok();
        drop(held);
        assert!(fast, "kayıt yokken tee kilidi beklememeli");
    }

    #[test]
    fn write_error_drops_log() {
        let _g = serial();
        let t = temp();
        let ok = t.0.join("iyi.log");
        start("t-iyi".into(), &ok.display().to_string(), false).unwrap();
        start_with_file("t-hata".into(), failing_file(&t.0), false);
        assert_eq!(active(), 2);
        // Yazılamayan kayıt bırakılır (uygulama yoksa olay atlanır); diğer kayıt sürer.
        tee("t-hata", b"veri");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while active() != 1 && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        assert!(!LOGS.lock().unwrap().contains_key("t-hata"));
        assert_eq!(active(), 1);
        tee("t-hata", b"tekrar");
        tee("t-iyi", b"ok");
        wait_read(&ok, b"ok");
        stop("t-hata").unwrap();
        stop("t-iyi").unwrap();
        assert_eq!(active(), 0);
    }
}
