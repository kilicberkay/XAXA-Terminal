//! Oturum kaydı: terminal çıktısını dosyaya yazar.
//! `tee` yerel ve SSH okuyucularından her çıktı parçası için çağrılır; kayıt yoksa yalnızca bir atomik okuma yapar.
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{LazyLock, Mutex};

use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::types::CmdResult;

struct Log {
    out: BufWriter<File>,
    /// plain kipinde ANSI ayıklayıcı; None = ham bayt
    strip: Option<AnsiStrip>,
    app: AppHandle,
}

/// Etkin kayıt sayısı: `tee` sıcak yolunda kilit almadan çıkmak için
static ACTIVE: AtomicUsize = AtomicUsize::new(0);
static LOGS: LazyLock<Mutex<HashMap<String, Log>>> = LazyLock::new(Default::default);

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct LogError<'a> {
    term_id: &'a str,
    message: String,
}

fn write_chunk(log: &mut Log, data: &[u8]) -> std::io::Result<()> {
    match &mut log.strip {
        Some(s) => {
            let mut buf = Vec::with_capacity(data.len());
            s.feed(data, &mut buf);
            log.out.write_all(&buf)?;
        }
        None => log.out.write_all(data)?,
    }
    // Parça başına bir yazma: boşta kalan terminalin son çıktısı da diskte olur
    log.out.flush()
}

pub fn tee(term_id: &str, data: &[u8]) {
    if ACTIVE.load(Ordering::Relaxed) == 0 {
        return;
    }
    let mut logs = LOGS.lock().unwrap();
    let Some(log) = logs.get_mut(term_id) else { return };
    if let Err(e) = write_chunk(log, data) {
        // Yazılamayan kayıt bırakılır; arayüz olayla bilgilendirilir
        let log = logs.remove(term_id).expect("az önce bulundu");
        ACTIVE.store(logs.len(), Ordering::Relaxed);
        drop(logs);
        let _ = log.app.emit(
            "session-log-error",
            LogError { term_id, message: format!("Oturum kaydı durdu: {e}") },
        );
    }
}

fn create_file(path: &Path) -> std::io::Result<File> {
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
pub fn session_log_start(app: AppHandle, term_id: String, path: String, plain: bool) -> CmdResult<()> {
    let path = Path::new(&path);
    if !path.is_absolute() {
        return Err("Kayıt dosyası için tam yol gerekli".into());
    }
    let file = create_file(path).map_err(|e| format!("Kayıt dosyası açılamadı: {e}"))?;
    let log = Log { out: BufWriter::new(file), strip: plain.then(AnsiStrip::default), app };
    let mut logs = LOGS.lock().unwrap();
    // Aynı terminalin önceki kaydı varsa drop ile boşaltılıp kapanır
    logs.insert(term_id, log);
    ACTIVE.store(logs.len(), Ordering::Relaxed);
    Ok(())
}

#[tauri::command]
pub fn session_log_stop(term_id: String) -> CmdResult<()> {
    let mut logs = LOGS.lock().unwrap();
    let log = logs.remove(&term_id);
    ACTIVE.store(logs.len(), Ordering::Relaxed);
    drop(logs);
    if let Some(mut log) = log {
        log.out.flush().map_err(|e| format!("Kayıt dosyası yazılamadı: {e}"))?;
    }
    Ok(())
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
}
