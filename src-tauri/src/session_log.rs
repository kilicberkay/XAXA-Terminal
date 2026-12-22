//! Session logging: writes terminal output to a file.
//! `tee` is called by the local and SSH readers for every output chunk; with no active log it does a single atomic read.
//! Profiles with "Log sessions automatically" get a log opened by `open_auto` before their reader starts.
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex, OnceLock, mpsc};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::term::Terminals;
use crate::types::{CmdResult, civil};

struct LogHandle {
    tx: Mutex<Option<mpsc::Sender<Vec<u8>>>>,
    /// Bytes on their way to the writer thread, at most `QUEUE_BYTES`
    queued: Arc<AtomicUsize>,
    writer: Mutex<Option<JoinHandle<std::io::Result<()>>>>,
    /// Bytes dropped while the queue was full; the writer thread writes a marker line to the file.
    dropped: Arc<AtomicU64>,
    /// Shown in the recording badge's tooltip
    path: PathBuf,
}

/// Fast local output comes in tens of thousands of small pieces a second, so the queue is limited by its bytes.
const QUEUE_BYTES: usize = 32 * 1024 * 1024;

type Writer = JoinHandle<std::io::Result<()>>;

/// Active log count: lets the `tee` hot path return without taking the lock
static ACTIVE: AtomicUsize = AtomicUsize::new(0);
static LOGS: LazyLock<Mutex<HashMap<String, Arc<LogHandle>>>> = LazyLock::new(Default::default);
/// Writers released by `stop_detached` that are still draining their queue; `stop_all` waits for them on exit.
static DETACHED: Mutex<Vec<Writer>> = Mutex::new(Vec::new());
/// For the error event; set on the first session_log_start (one app per process).
static APP: OnceLock<AppHandle> = OnceLock::new();
/// Identifies each log of a terminal, so a replaced or stopped log's late error is not taken for the current one's.
static NEXT_LOG_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct LogError<'a> {
    term_id: &'a str,
    log_id: u64,
    message: String,
}

/// The single report of a log's write failure (session_log_stop does not report it again).
/// `current`: the log was still recording and is now stopped; otherwise it was already stopped or replaced.
fn report_error(term_id: &str, log_id: u64, current: bool, e: &std::io::Error) {
    let message = if current {
        crate::err!("err.log.stopped", error = e)
    } else {
        crate::err!("err.log.write", error = e)
    };
    #[cfg(test)]
    tests::REPORTED
        .lock()
        .unwrap()
        .push((term_id.to_owned(), log_id, current));
    if let Some(app) = APP.get() {
        let _ = app.emit(
            "session-log-error",
            LogError {
                term_id,
                log_id,
                message,
            },
        );
    }
}

/// Sets the app handle for the error event at startup (auto logs can start before any session_log_start).
pub fn init(app: AppHandle) {
    let _ = APP.set(app);
}

fn write_chunk(
    out: &mut BufWriter<File>,
    strip: &mut Option<AnsiStrip>,
    stamp: &mut Option<LineStamp>,
    data: &[u8],
) -> std::io::Result<()> {
    match strip {
        Some(s) => {
            let mut buf = Vec::with_capacity(data.len());
            s.feed(data, &mut buf);
            if let Some(st) = stamp {
                let mut stamped = Vec::with_capacity(buf.len() + 32);
                st.feed(&buf, unix_now(), &mut stamped);
                buf = stamped;
            }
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
    // Disk writes happen on a separate thread; they never block the tokio task.
    if let Some(tx) = entry.tx.lock().unwrap().as_ref() {
        if entry.queued.fetch_add(data.len(), Ordering::Relaxed) + data.len() <= QUEUE_BYTES {
            let _ = tx.send(data.to_vec());
        } else {
            // Dropped so the reader (tokio task) never waits on disk; the loss is marked in the file.
            entry.queued.fetch_sub(data.len(), Ordering::Relaxed);
            entry
                .dropped
                .fetch_add(data.len() as u64, Ordering::Relaxed);
        }
    }
}

/// Writes a one-line marker to the file if data was dropped; the next line gets a timestamp again.
fn write_dropped(
    out: &mut BufWriter<File>,
    dropped: &AtomicU64,
    stamp: &mut Option<LineStamp>,
) -> std::io::Result<()> {
    match dropped.swap(0, Ordering::Relaxed) {
        0 => Ok(()),
        n => {
            if let Some(st) = stamp {
                st.line_start = true;
            }
            write!(out, "\n[xaxa: {n} bytes dropped]\n")
        }
    }
}

enum CreateFileErr {
    Symlink,
    InUse,
    Io(std::io::Error),
}

impl From<std::io::Error> for CreateFileErr {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e)
    }
}

/// Write-only, 0600 on Unix; on Windows no other writer may open the file.
fn log_open_options() -> OpenOptions {
    let mut opts = OpenOptions::new();
    opts.write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ: u32 = 1;
        const FILE_SHARE_DELETE: u32 = 4;
        opts.share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE);
    }
    opts
}

fn create_file(path: &Path) -> Result<File, CreateFileErr> {
    if let Ok(meta) = std::fs::symlink_metadata(path)
        && meta.file_type().is_symlink()
    {
        return Err(CreateFileErr::Symlink);
    }
    let mut opts = log_open_options();
    opts.create(true).truncate(false);
    let file = opts.open(path).map_err(|e| {
        // Windows rejects an open that conflicts with another writer before truncating the file.
        if cfg!(windows) && e.raw_os_error() == Some(32) {
            CreateFileErr::InUse
        } else {
            CreateFileErr::Io(e)
        }
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // Before truncating, verify the opened file is the (non-link) file at the path:
        // if the path is swapped for a symlink between check and open, the target is not truncated.
        let (opened, at_path) = (file.metadata()?, std::fs::symlink_metadata(path)?);
        if at_path.file_type().is_symlink()
            || (opened.dev(), opened.ino()) != (at_path.dev(), at_path.ino())
        {
            return Err(CreateFileErr::Symlink);
        }
    }
    // The lock stays with the file handle in the writer and is not released until the queue drains.
    #[cfg(not(windows))]
    {
        // A process spawned at the same moment (PTY, sh) holds a copy of the closed old handle until exec;
        // the lock drops within a few ms. A real second writer still gets InUse after ~200 ms.
        let mut tries = 0;
        loop {
            match file.try_lock() {
                Ok(()) => break,
                Err(std::fs::TryLockError::WouldBlock) if tries < 10 => {
                    tries += 1;
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
                Err(std::fs::TryLockError::WouldBlock) => return Err(CreateFileErr::InUse),
                Err(std::fs::TryLockError::Error(error)) => return Err(CreateFileErr::Io(error)),
            }
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    file.set_len(0)?;
    Ok(file)
}

/// Starts writing the terminal's output to `path`. With plain=true, ANSI escape sequences are stripped.
/// Returns the log id that its session-log-error event carries.
#[tauri::command]
pub async fn session_log_start(
    app: AppHandle,
    terms: tauri::State<'_, Terminals>,
    term_id: String,
    path: String,
    plain: bool,
) -> CmdResult<u64> {
    if !terms.contains(&term_id) {
        return Err("err.term.notFound".into());
    }
    APP.get_or_init(|| app);
    let id = term_id.clone();
    let log_id = tokio::task::spawn_blocking(move || start(id, &path, plain))
        .await
        .map_err(|e| crate::err!("err.log.open", error = e))??;
    // If the terminal ended while the file was opening, `finished` found no log: release it here.
    if !terms.contains(&term_id) {
        stop_detached(&term_id);
        return Err("err.term.notFound".into());
    }
    Ok(log_id)
}

pub(crate) fn start(term_id: String, path: &str, plain: bool) -> CmdResult<u64> {
    let path = Path::new(path);
    if !path.is_absolute() {
        return Err("err.log.absolute".into());
    }
    let file = create_file(path).map_err(|e| match e {
        CreateFileErr::Symlink => "err.log.symlink".into(),
        CreateFileErr::InUse => "err.log.inUse".into(),
        CreateFileErr::Io(e) => crate::err!("err.log.open", error = e),
    })?;
    Ok(start_with_file(
        term_id,
        file,
        path.to_path_buf(),
        plain,
        None,
    ))
}

/// Path of the terminal's active log; None if it is not (or no longer) recording.
#[tauri::command]
pub fn session_log_path(term_id: String) -> Option<String> {
    let logs = LOGS.lock().unwrap();
    logs.get(&term_id).map(|e| e.path.display().to_string())
}

/// The automatic logs' folder when none is set: `<app local data>/logs/sessions` (not roaming on Windows).
fn default_dir<R: Runtime>(app: &AppHandle<R>) -> CmdResult<PathBuf> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| crate::err!("err.log.open", error = e))?;
    Ok(dir.join("logs").join("sessions"))
}

#[tauri::command]
pub fn session_log_default_dir(app: AppHandle) -> CmdResult<String> {
    default_dir(&app).map(|d| d.display().to_string())
}

/// "Log sessions automatically" request sent with ssh_open_shell / telnet_open.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoLog {
    /// Profile name; sanitized into the file name
    name: String,
    /// Log folder; empty = `<app data>/logs/sessions`, created on demand
    #[serde(default)]
    dir: String,
    /// Strip ANSI sequences (otherwise raw output)
    plain: bool,
    /// `[YYYY-MM-DD HH:MM:SS] ` before each line (plain only)
    timestamps: bool,
    /// Local time offset from UTC in minutes (east positive) for the file name and line stamps.
    /// shortcut: fixed when the log opens, so a DST change mid-session shifts stamps by an hour; use a tz-aware clock if that matters.
    utc_offset_min: i32,
}

/// An opened auto-log file; `start` attaches it once the terminal id exists, before the reader runs, so no output is missed.
pub struct AutoLogFile {
    file: File,
    path: PathBuf,
    plain: bool,
    stamp: Option<i64>,
}

impl AutoLogFile {
    pub fn start(self, term_id: String) {
        start_with_file(term_id, self.file, self.path, self.plain, self.stamp);
    }
}

/// Opening the log must not hold the shell open forever on a hung disk (e.g. a dead network share).
const AUTO_OPEN_LIMIT: Duration = Duration::from_secs(10);

/// Creates the profile's log file. An error fails the open: a profile set to be logged never runs unlogged;
/// the message (err.log.autoOpen) names the folder so the user can pick another one or turn the option off.
pub async fn open_auto<R: Runtime>(
    app: &AppHandle<R>,
    log: Option<AutoLog>,
) -> CmdResult<Option<AutoLogFile>> {
    let Some(log) = log else { return Ok(None) };
    let dir = if log.dir.trim().is_empty() {
        default_dir(app)?
    } else {
        PathBuf::from(&log.dir)
    };
    let shown = dir.display().to_string();
    let offset = i64::from(log.utc_offset_min.clamp(-18 * 60, 18 * 60)) * 60;
    let (plain, timestamps) = (log.plain, log.timestamps);
    let task =
        tokio::task::spawn_blocking(move || create_auto_file(&dir, &log.name, unix_now() + offset));
    let fail =
        |error: &dyn std::fmt::Display| crate::err!("err.log.autoOpen", dir = shown, error = error);
    let (file, path) = match tokio::time::timeout(AUTO_OPEN_LIMIT, task).await {
        Ok(Ok(Ok(opened))) => opened,
        Ok(Ok(Err(e))) => return Err(fail(&e)),
        Ok(Err(e)) => return Err(fail(&e)),
        Err(_) => return Err(fail(&"err.ssh.timeout")),
    };
    Ok(Some(AutoLogFile {
        file,
        path,
        plain,
        stamp: (plain && timestamps).then_some(offset),
    }))
}

/// `<dir>/<name>_<YYYY-MM-DD_HH-MM-SS>.log`; an existing file is never touched, a numbered suffix is added instead.
fn create_auto_file(dir: &Path, name: &str, local_secs: i64) -> std::io::Result<(File, PathBuf)> {
    if !dir.is_absolute() {
        return Err(std::io::Error::other("err.log.absolute"));
    }
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)?;
    let [y, mo, d, h, mi, s] = civil(local_secs);
    let base = format!(
        "{}_{y:04}-{mo:02}-{d:02}_{h:02}-{mi:02}-{s:02}",
        sanitize_name(name)
    );
    for n in 0..1000 {
        let path = match n {
            0 => dir.join(format!("{base}.log")),
            n => dir.join(format!("{base}_{n}.log")),
        };
        // create_new fails on any existing entry (symlinks included): nothing is overwritten or followed
        let mut opts = log_open_options();
        let file = match opts.create_new(true).open(&path) {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        };
        // Held like a manual log's lock: a manual recording into this file gets err.log.inUse instead of truncating it.
        #[cfg(not(windows))]
        file.try_lock()
            .map_err(|_| std::io::Error::other("err.log.inUse"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        }
        return Ok((file, path));
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "too many files with the same name",
    ))
}

/// Byte budget for the name part: the whole file name stays far below the 255-byte (or UTF-16 unit) limit.
const NAME_MAX_BYTES: usize = 128;

/// Profile name → file name part: no path separators, Windows-illegal, control or bidi override characters,
/// no leading/trailing dots, no Windows device names (CON, NUL, COM1…); at most NAME_MAX_BYTES, cut on a char boundary.
fn sanitize_name(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        // Bidi controls (e.g. U+202E) could make the shown file name differ from the real one
        if matches!(c, '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
        {
            continue;
        }
        let bad = c.is_control()
            || c.is_whitespace()
            || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*');
        if bad && out.ends_with('_') {
            continue;
        }
        let c = if bad { '_' } else { c };
        if out.len() + c.len_utf8() > NAME_MAX_BYTES {
            break;
        }
        out.push(c);
    }
    let out = out.trim_matches(|c| c == '.' || c == '_');
    if out.is_empty() {
        return "session".into();
    }
    // Windows takes the part before the first dot as the device name (CON.txt is CON)
    if crate::sftp::is_windows_device_stem(out.split('.').next().unwrap_or_default()) {
        format!("_{out}")
    } else {
        out.into()
    }
}

fn unix_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

/// Prefixes every line with `[YYYY-MM-DD HH:MM:SS] `. The line-start state carries across chunks:
/// a line split over several reads gets one stamp, taken when its first byte arrives.
struct LineStamp {
    /// Local offset from UTC in seconds
    offset: i64,
    line_start: bool,
}

impl LineStamp {
    fn new(offset: i64) -> Self {
        Self {
            offset,
            line_start: true,
        }
    }

    fn feed(&mut self, input: &[u8], unix_secs: i64, out: &mut Vec<u8>) {
        for &b in input {
            if self.line_start {
                let [y, mo, d, h, mi, s] = civil(unix_secs + self.offset);
                let _ = write!(out, "[{y:04}-{mo:02}-{d:02} {h:02}:{mi:02}:{s:02}] ");
            }
            out.push(b);
            self.line_start = b == b'\n';
        }
    }
}

fn start_with_file(
    term_id: String,
    file: File,
    path: PathBuf,
    plain: bool,
    stamp: Option<i64>,
) -> u64 {
    let log_id = NEXT_LOG_ID.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    let dropped = Arc::new(AtomicU64::new(0));
    let queued = Arc::new(AtomicUsize::new(0));
    let handle = Arc::new(LogHandle {
        tx: Mutex::new(Some(tx)),
        writer: Mutex::new(None),
        queued: queued.clone(),
        dropped: dropped.clone(),
        path,
    });
    let id_for_thread = term_id.clone();
    let entry_for_thread = Arc::downgrade(&handle);
    let jh = std::thread::spawn(move || {
        let res = (|| {
            let mut out = BufWriter::new(file);
            let mut strip = plain.then(AnsiStrip::default);
            let mut stamp = stamp.map(LineStamp::new);
            while let Ok(chunk) = rx.recv() {
                let mut batch_bytes = chunk.len();
                let mut write_res = write_chunk(&mut out, &mut strip, &mut stamp, &chunk);
                while write_res.is_ok() && batch_bytes < 256 * 1024 {
                    match rx.try_recv() {
                        Ok(more) => {
                            batch_bytes += more.len();
                            write_res = write_chunk(&mut out, &mut strip, &mut stamp, &more);
                        }
                        Err(_) => break,
                    }
                }
                queued.fetch_sub(batch_bytes, Ordering::Relaxed);
                write_res
                    .and_then(|()| write_dropped(&mut out, &dropped, &mut stamp))
                    .and_then(|()| out.flush())?;
            }
            write_dropped(&mut out, &dropped, &mut stamp)?;
            out.flush()
        })();
        // Also after a stop or replacement (final flush): the event's log id keeps it off the newer log.
        if let Err(e) = &res {
            let mut current = false;
            if let Some(entry) = entry_for_thread.upgrade() {
                let mut logs = LOGS.lock().unwrap();
                current = logs
                    .get(&id_for_thread)
                    .is_some_and(|cur| Arc::ptr_eq(cur, &entry));
                if current {
                    logs.remove(&id_for_thread);
                    ACTIVE.store(logs.len(), Ordering::Relaxed);
                }
            }
            report_error(&id_for_thread, log_id, current, e);
        }
        res
    });
    *handle.writer.lock().unwrap() = Some(jh);
    let prev = {
        let mut logs = LOGS.lock().unwrap();
        let prev = logs.insert(term_id, handle);
        ACTIVE.store(logs.len(), Ordering::Relaxed);
        prev
    };
    // A write error of the previous log was reported by its writer; only a panicked writer is left.
    if let Some(prev) = prev
        && let Err(e) = finish_handle(&prev)
    {
        eprintln!("Could not finish the previous session log: {e}");
    }
    log_id
}

fn finish_handle(entry: &LogHandle) -> CmdResult<()> {
    entry.tx.lock().unwrap().take();
    // A write error is not returned: the writer already reported it once (session-log-error)
    if let Some(jh) = entry.writer.lock().unwrap().take()
        && jh.join().is_err()
    {
        return Err(crate::err!(
            "err.log.write",
            error = "the log writer stopped unexpectedly"
        ));
    }
    Ok(())
}

/// Releases the log immediately (the next `tee` does not write) but does not wait for the queue to reach disk:
/// called from the tokio task and concurrent commands. The writer finishes in the background.
pub fn stop_detached(term_id: &str) {
    let entry = {
        let mut logs = LOGS.lock().unwrap();
        let entry = logs.remove(term_id);
        ACTIVE.store(logs.len(), Ordering::Relaxed);
        entry
    };
    let Some(entry) = entry else { return };
    entry.tx.lock().unwrap().take();
    if let Some(jh) = entry.writer.lock().unwrap().take() {
        let mut detached = DETACHED.lock().unwrap();
        detached.retain(|j| !j.is_finished());
        detached.push(jh);
    }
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

/// How long app exit waits for log queues to reach disk: a hung disk (e.g. a dead network share) must not keep the app alive.
const EXIT_FLUSH_LIMIT: Duration = Duration::from_secs(3);

pub fn stop_all() {
    stop_all_within(EXIT_FLUSH_LIMIT);
}

fn stop_all_within(limit: Duration) {
    let entries: Vec<Arc<LogHandle>> = {
        let mut logs = LOGS.lock().unwrap();
        let list = logs.drain().map(|(_, e)| e).collect();
        ACTIVE.store(0, Ordering::Relaxed);
        list
    };
    let mut writers = std::mem::take(&mut *DETACHED.lock().unwrap());
    for entry in entries {
        entry.tx.lock().unwrap().take();
        writers.extend(entry.writer.lock().unwrap().take());
    }
    // Writers still running after the limit are abandoned; the process exit ends them.
    let deadline = Instant::now() + limit;
    while writers.iter().any(|w| !w.is_finished()) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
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
    /// ESC seen
    Esc,
    /// ESC and intermediate byte(s) (0x20-0x2F), awaiting the final byte; e.g. ESC ( B
    EscInter,
    /// ESC [ … final byte (0x40-0x7E)
    Csi,
    /// OSC/DCS/SOS/PM/APC: ends with BEL or ST (ESC \)
    Str,
    /// ESC seen inside the string
    StrEsc,
}

/// Streaming ANSI stripper that also handles sequences split across chunks; \r\n → \n.
#[derive(Default)]
struct AnsiStrip {
    state: State,
    /// pending \r (dropped if followed by \n)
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
                b'\r' => self.cr = true, // consecutive \r count as one \r
                0x07 => {}
                _ => {
                    if self.cr && b != b'\n' {
                        out.push(b'\r');
                    }
                    self.cr = false;
                    out.push(b);
                }
            },
            // A byte >= 0x80 after a stray ESC is text (e.g. a UTF-8 lead byte), not part of a sequence
            State::Esc | State::EscInter if b >= 0x80 => {
                self.state = State::Ground;
                self.byte(b, out);
            }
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
                0x18 | 0x1a => self.state = State::Ground, // CAN/SUB cancels the sequence
                _ => {}
            },
            State::Str => match b {
                0x07 => self.state = State::Ground,
                ESC => self.state = State::StrEsc,
                0x18 | 0x1a => self.state = State::Ground, // CAN/SUB also cancels the string
                _ => {}
            },
            State::StrEsc => {
                if b == b'\\' {
                    self.state = State::Ground;
                } else {
                    // not ST: the string ends and ESC starts a new sequence
                    self.state = State::Esc;
                    self.byte(b, out);
                }
            }
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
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
        assert_eq!(strip("\x1b[1;31mfail\x1b[0m ok"), "fail ok");
        assert_eq!(strip("\x1b[38;2;255;0;0mx\x1b[m"), "x");
    }

    #[test]
    fn cursor_moves_and_modes_removed() {
        assert_eq!(strip("a\x1b[2Kb\x1b[10;5Hc\x1b[?25ld\x1b[?2004h"), "abcd");
        assert_eq!(strip("\x1b7x\x1b8\x1b(By\x1b=z\x1bM"), "xyz");
    }

    #[test]
    fn osc_with_bel_and_st() {
        assert_eq!(strip("\x1b]0;title\x07$ ls"), "$ ls");
        assert_eq!(strip("\x1b]7;file://h/tmp\x1b\\$ "), "$ ");
        assert_eq!(strip("\x1bP+q544e\x1b\\ok"), "ok");
    }

    #[test]
    fn string_cancelled_by_can_sub() {
        assert_eq!(strip("\x1b]0;partial\x18ok"), "ok");
        assert_eq!(strip("\x1bPq\x1aend"), "end");
    }

    #[test]
    fn string_ended_by_other_escape() {
        assert_eq!(strip("\x1b]0;t\x1b[31mx"), "x");
    }

    #[test]
    fn split_sequences() {
        assert_eq!(strip_chunks(&[b"a\x1b", b"[3", b"1m", b"b"]), "ab");
        assert_eq!(strip_chunks(&[b"\x1b]0;ti", b"tle\x1b", b"\\c"]), "c");
        assert_eq!(strip_chunks(&[b"x\r", b"\ny"]), "x\ny");
    }

    #[test]
    fn crlf_normalized() {
        assert_eq!(strip("a\r\nb\r\r\nc"), "a\nb\nc");
        assert_eq!(strip("%10\r%20\n"), "%10\r%20\n");
        assert_eq!(strip("end\r"), "end");
    }

    #[test]
    fn stray_escape_keeps_utf8_text() {
        assert_eq!(strip("\x1bçx"), "çx");
        assert_eq!(strip("\x1b(ğy"), "ğy");
        assert_eq!(strip_chunks(&[b"\x1b", "ü".as_bytes()]), "ü");
    }

    #[test]
    fn utf8_and_bel_kept_or_dropped() {
        assert_eq!(strip("çğış\x07ü"), "çğışü");
    }

    /// Corpus that walks every stripper state (incl. multi-byte UTF-8 text) and its expected output.
    const CORPUS: &[u8] = b"\x1b[1;31mk\xc4\xb1rm\xc4\xb1z\xc4\xb1\x1b[0m \x1b]0;ba\xc5\x9fl\xc4\xb1k\x07\x1b]7;file://h\x1b\\\x1bP+q\x1b\\a\r\nb\r\r\nc\rd\x1b(B\x1b7\x1b8e\x1b[12\x18f\x1b\x1b[0mg\x1b]2;t\x1b[1mh\x07\xc3\xbc\x1b[?2004h\x1b=\x1b ]ix\r\x1b[K\nend\r";
    const CORPUS_OUT: &str = "kırmızı a\nb\nc\rdefghüix\nend";

    #[test]
    fn random_chunk_splits_match_whole_input() {
        assert_eq!(strip_chunks(&[CORPUS]), CORPUS_OUT);
        // Every two-part split
        for i in 0..=CORPUS.len() {
            assert_eq!(
                strip_chunks(&[&CORPUS[..i], &CORPUS[i..]]),
                CORPUS_OUT,
                "split {i}"
            );
        }
        // Deterministic pseudo-random splits (xorshift), including empty chunks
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
            assert_eq!(String::from_utf8(out).unwrap(), CORPUS_OUT, "round {round}");
        }
    }

    // ---------- file writing (process-wide LOGS/ACTIVE: tests run serially) ----------

    static SERIAL: Mutex<()> = Mutex::new(());
    /// (term id, log id, still current) of every reported write error
    pub(super) static REPORTED: Mutex<Vec<(String, u64, bool)>> = Mutex::new(Vec::new());

    fn reported(term_id: &str) -> Vec<(u64, bool)> {
        let list = REPORTED.lock().unwrap();
        list.iter()
            .filter(|(t, ..)| t == term_id)
            .map(|(_, id, current)| (*id, *current))
            .collect()
    }

    /// Other modules' tests that touch process-wide log state (e.g. term.rs) take this lock too.
    pub(crate) fn serial() -> std::sync::MutexGuard<'static, ()> {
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

    /// Read-only handle: every write attempt fails (like a full disk).
    fn failing_file(dir: &Path) -> File {
        let p = dir.join("read-only.log");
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
            t.0.join("raw.log"),
            t.0.join("plain.log"),
            t.0.join("raw2.log"),
        );

        assert!(
            start("t-relative".into(), "relative.log", false)
                .unwrap_err()
                .contains("err.log.absolute")
        );
        assert!(
            start("t-dir".into(), &s(&t.0), false)
                .unwrap_err()
                .starts_with("err.log.open|")
        );
        assert_eq!(active(), 0);

        // An existing file is truncated and set to 0600.
        std::fs::write(&raw, "old content").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&raw, std::fs::Permissions::from_mode(0o644)).unwrap();
        }
        start("t-raw".into(), &s(&raw), false).unwrap();
        start("t-plain".into(), &s(&plain), true).unwrap();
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

        // Each chunk reaches disk (without waiting for stop); another terminal's output does not mix in.
        let data = b"\x1b[31mred\x1b[0m\r\n";
        for id in ["t-raw", "t-plain", "t-other"] {
            tee(id, data);
        }
        wait_read(&raw, data);
        wait_read(&plain, b"red\n");
        // In plain mode a sequence split across chunks is stripped too.
        tee("t-plain", b"\x1b[3");
        tee("t-plain", b"2mz\r");
        tee("t-plain", b"\n");
        wait_read(&plain, b"red\nz\n");

        // Restarting the same terminal closes the previous file and writes to the new one.
        start("t-raw".into(), &s(&raw2), false).unwrap();
        assert_eq!(active(), 2);
        tee("t-raw", b"x");
        wait_read(&raw2, b"x");
        assert_eq!(read(&raw), data);
        // Once the previous writer closes, the same file can be reused.
        stop("t-raw").unwrap();
        start("t-raw".into(), &s(&raw2), false).unwrap();
        assert_eq!(read(&raw2), b"");

        // Stop; stopping a never-started or already-stopped log is not an error.
        stop("t-raw").unwrap();
        stop("t-raw").unwrap();
        stop("t-never").unwrap();
        assert_eq!(active(), 1);
        stop("t-plain").unwrap();
        assert_eq!(active(), 0);
        tee("t-raw", b"y");
        tee("t-plain", b"y");
        assert_eq!(
            (read(&raw2), read(&plain)),
            (b"".to_vec(), b"red\nz\n".to_vec())
        );
    }

    #[test]
    fn active_log_prevents_second_writer_until_stopped() {
        let _g = serial();
        let dir = temp();
        let path = dir.0.join("shared.log");
        let path_text = path.to_string_lossy();
        start("first-log".into(), &path_text, false).unwrap();
        tee("first-log", b"first\n");
        wait_read(&path, b"first\n");

        let same_terminal = start("first-log".into(), &path_text, false);
        let other_terminal = start("second-log".into(), &path_text, false);
        #[cfg(unix)]
        let alias = {
            let alias = dir.0.join("same-file.log");
            std::fs::hard_link(&path, &alias).unwrap();
            start("third-log".into(), &alias.to_string_lossy(), false)
        };
        tee("first-log", b"last\n");
        stop("first-log").unwrap();
        stop("second-log").unwrap();
        stop("third-log").unwrap();

        assert_eq!(same_terminal, Err("err.log.inUse".into()));
        assert_eq!(other_terminal, Err("err.log.inUse".into()));
        #[cfg(unix)]
        assert_eq!(alias, Err("err.log.inUse".into()));
        assert_eq!(read(&path), b"first\nlast\n");

        start("new-log".into(), &path_text, false).unwrap();
        tee("new-log", b"new\n");
        stop("new-log").unwrap();
        assert_eq!(read(&path), b"new\n");
    }

    #[test]
    fn dropped_bytes_marked_once() {
        let t = temp();
        let p = t.0.join("d.log");
        let mut out = BufWriter::new(File::create(&p).unwrap());
        let dropped = AtomicU64::new(0);
        write_dropped(&mut out, &dropped, &mut None).unwrap();
        dropped.fetch_add(42, Ordering::Relaxed);
        write_dropped(&mut out, &dropped, &mut None).unwrap();
        write_dropped(&mut out, &dropped, &mut None).unwrap();
        drop(out);
        assert_eq!(read(&p), b"\n[xaxa: 42 bytes dropped]\n");
    }

    #[cfg(unix)]
    #[test]
    fn symlink_target_not_truncated() {
        let t = temp();
        let target = t.0.join("target");
        let link = t.0.join("link.log");
        std::fs::write(&target, "must-survive").unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(create_file(&link).is_err());
        assert_eq!(read(&target), "must-survive".as_bytes());
    }

    #[test]
    fn stop_detached_releases_without_waiting() {
        let _g = serial();
        let t = temp();
        let p = t.0.join("detached.log");
        start("t-detached".into(), &p.display().to_string(), false).unwrap();
        tee("t-detached", b"last");
        stop_detached("t-detached");
        stop_detached("t-detached");
        assert_eq!(active(), 0);
        tee("t-detached", b"after");
        // Queued data still reaches disk in the background.
        wait_read(&p, b"last");
    }

    #[test]
    fn stop_all_flushes_but_does_not_hang_on_a_stuck_writer() {
        let _g = serial();
        let t = temp();
        let p = t.0.join("exit.log");
        start("t-exit".into(), &p.display().to_string(), false).unwrap();
        tee("t-exit", b"tail");
        // A writer stuck on a hung disk; it outlives the test and ends with the process.
        DETACHED.lock().unwrap().push(std::thread::spawn(|| {
            std::thread::sleep(Duration::from_secs(60));
            Ok(())
        }));
        let started = Instant::now();
        stop_all_within(Duration::from_secs(1));
        assert!(started.elapsed() < Duration::from_secs(3));
        assert_eq!(active(), 0);
        assert!(DETACHED.lock().unwrap().is_empty());
        // The healthy log still got its tail written within the limit.
        assert_eq!(read(&p), b"tail");
    }

    #[test]
    fn a_burst_of_small_pieces_is_kept_whole() {
        let _g = serial();
        let t = temp();
        let p = t.0.join("burst.log");
        start("t-burst".into(), &p.display().to_string(), false).unwrap();
        // 16 MiB in pieces of a PTY read, faster than the writer takes them
        let piece = [b'x'; 1024];
        for _ in 0..16 * 1024 {
            tee("t-burst", &piece);
        }
        stop("t-burst").unwrap();
        assert_eq!(read(&p).len(), 16 * 1024 * 1024);
    }

    #[test]
    fn tee_fast_path_skips_lock() {
        let _g = serial();
        assert_eq!(active(), 0);
        let held = LOGS.lock().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            tee("t-none", b"data");
            tx.send(()).unwrap();
        });
        let fast = rx.recv_timeout(std::time::Duration::from_secs(5)).is_ok();
        drop(held);
        assert!(fast, "tee must not wait on the lock when no log is active");
    }

    #[test]
    fn sanitize_name_blocks_traversal_and_windows_names() {
        assert_eq!(sanitize_name("web-01 (prod)"), "web-01_(prod)");
        assert_eq!(sanitize_name("../../etc/passwd"), "etc_passwd");
        assert_eq!(sanitize_name(r"..\..\Windows\x"), "Windows_x");
        assert_eq!(sanitize_name("a<>:\"|?*b\t\nc"), "a_b_c");
        assert_eq!(sanitize_name(".."), "session");
        assert_eq!(sanitize_name("  "), "session");
        assert_eq!(sanitize_name("con"), "_con");
        assert_eq!(sanitize_name("NUL.example.com"), "_NUL.example.com");
        assert_eq!(sanitize_name("lpt9"), "_lpt9");
        assert_eq!(sanitize_name("COM10"), "COM10");
        assert_eq!(sanitize_name("console"), "console");
        assert_eq!(sanitize_name("sunucu-ğüş"), "sunucu-ğüş");
        assert_eq!(sanitize_name(&"x".repeat(200)).len(), NAME_MAX_BYTES);
        // Cut on a char boundary within the byte budget (4-byte emoji, 2-byte ğ)
        assert_eq!(sanitize_name(&"😀".repeat(64)), "😀".repeat(32));
        assert_eq!(
            sanitize_name(&format!("{}ğ", "x".repeat(127))),
            "x".repeat(127)
        );
        for name in ["conin$", "CONOUT$.txt", "com0", "COM¹", "lpt³"] {
            assert_eq!(sanitize_name(name), format!("_{name}"));
        }
        assert_eq!(sanitize_name("COM⁴"), "COM⁴");
        // Bidi controls are removed, not replaced
        assert_eq!(
            sanitize_name("ab\u{202E}gol.exe\u{2066}\u{200F}"),
            "abgol.exe"
        );
    }

    #[test]
    fn long_emoji_name_creates_a_file() {
        let t = temp();
        let (_file, path) = create_auto_file(&t.0, &"😀".repeat(64), 0).unwrap();
        assert!(path.is_file());
        assert!(path.file_name().unwrap().len() < 255);
    }

    #[test]
    fn dropped_marker_restarts_the_line_stamp() {
        let t = temp();
        let p = t.0.join("d.log");
        let mut out = BufWriter::new(File::create(&p).unwrap());
        let mut strip = Some(AnsiStrip::default());
        let mut stamp = Some(LineStamp::new(0));
        write_chunk(&mut out, &mut strip, &mut stamp, b"half").unwrap();
        let dropped = AtomicU64::new(7);
        write_dropped(&mut out, &dropped, &mut stamp).unwrap();
        write_chunk(&mut out, &mut strip, &mut stamp, b"next").unwrap();
        drop(out);
        let text = String::from_utf8(read(&p)).unwrap();
        let lines: Vec<&str> = text.split('\n').collect();
        assert_eq!(lines.len(), 3, "{text:?}");
        assert!(lines[0].ends_with("] half"), "{text:?}");
        assert_eq!(lines[1], "[xaxa: 7 bytes dropped]");
        assert!(
            lines[2].starts_with('[') && lines[2].ends_with("] next"),
            "{text:?}"
        );
    }

    #[test]
    fn civil_dates() {
        assert_eq!(civil(0), [1970, 1, 1, 0, 0, 0]);
        assert_eq!(civil(-1), [1969, 12, 31, 23, 59, 59]);
        assert_eq!(civil(951_782_400), [2000, 2, 29, 0, 0, 0]);
        assert_eq!(civil(1_700_000_000), [2023, 11, 14, 22, 13, 20]);
        assert_eq!(civil(4_107_542_399), [2100, 2, 28, 23, 59, 59]);
    }

    fn stamp_chunks(chunks: &[&[u8]], offset: i64) -> String {
        let mut st = LineStamp::new(offset);
        let mut out = Vec::new();
        for c in chunks {
            st.feed(c, 1_700_000_000, &mut out);
        }
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn line_stamps_survive_chunk_splits() {
        const P: &str = "[2023-11-14 22:13:20] ";
        let want = format!("{P}one\n{P}two\n{P}three");
        let input = b"one\ntwo\nthree";
        assert_eq!(stamp_chunks(&[input], 0), want);
        for i in 0..=input.len() {
            assert_eq!(
                stamp_chunks(&[&input[..i], &input[i..]], 0),
                want,
                "split {i}"
            );
        }
        let bytes: Vec<&[u8]> = input.chunks(1).collect();
        assert_eq!(stamp_chunks(&bytes, 0), want);
        // A trailing newline stamps nothing until the next line starts; empty lines get a stamp.
        assert_eq!(stamp_chunks(&[b"a\n"], 0), format!("{P}a\n"));
        assert_eq!(stamp_chunks(&[b"a\n", b"\n"], 0), format!("{P}a\n{P}\n"));
        // Local offset (+03:00)
        assert_eq!(stamp_chunks(&[b"x"], 3 * 3600), "[2023-11-15 01:13:20] x");
    }

    #[test]
    fn auto_log_file_is_new_private_and_never_overwrites() {
        let _g = serial();
        let t = temp();
        let dir = t.0.join("logs").join("sessions");
        assert_eq!(
            create_auto_file(Path::new("relative"), "x", 0)
                .unwrap_err()
                .to_string(),
            "err.log.absolute"
        );
        let secs = 1_700_000_000;
        let first = create_auto_file(&dir, "../web 01", secs).unwrap();
        let name = "web_01_2023-11-14_22-13-20";
        let p0 = dir.join(format!("{name}.log"));
        assert!(p0.is_file());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&p0).unwrap().permissions().mode() & 0o777,
                0o600
            );
            assert_eq!(
                std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
                0o700
            );
        }
        // The same name and second: a suffix, the first file is untouched.
        std::fs::write(dir.join(format!("{name}_1.log")), "keep").unwrap();
        create_auto_file(&dir, "../web 01", secs).unwrap();
        assert_eq!(read(&dir.join(format!("{name}_1.log"))), b"keep");
        assert!(dir.join(format!("{name}_2.log")).is_file());
        // A symlink at the target name is skipped, not followed.
        #[cfg(unix)]
        {
            let target = t.0.join("target");
            std::fs::write(&target, "must-survive").unwrap();
            std::os::unix::fs::symlink(&target, dir.join("s_2023-11-14_22-13-20.log")).unwrap();
            create_auto_file(&dir, "s", secs).unwrap();
            assert_eq!(read(&target), b"must-survive");
            assert!(dir.join("s_2023-11-14_22-13-20_1.log").is_file());
        }
        // The auto log is locked: a manual recording into it does not truncate it.
        #[cfg(not(windows))]
        assert_eq!(
            start("t-manual".into(), &p0.display().to_string(), false),
            Err("err.log.inUse".into())
        );
        drop(first);
    }

    #[test]
    fn auto_log_writes_stamped_plain_lines() {
        let _g = serial();
        let t = temp();
        let (file, path) = create_auto_file(&t.0, "p", 0).unwrap();
        assert_eq!(path, t.0.join("p_1970-01-01_00-00-00.log"));
        AutoLogFile {
            file,
            path: path.clone(),
            plain: true,
            stamp: Some(0),
        }
        .start("t-auto".into());
        assert_eq!(
            session_log_path("t-auto".into()),
            Some(path.display().to_string())
        );
        tee("t-auto", b"\x1b[32mok\x1b[0m\r");
        tee("t-auto", b"\nnext");
        stop("t-auto").unwrap();
        assert_eq!(session_log_path("t-auto".into()), None);
        let text = String::from_utf8(read(&path)).unwrap();
        let lines: Vec<&str> = text.split('\n').collect();
        assert_eq!(lines.len(), 2, "{text:?}");
        assert!(
            lines[0].starts_with('[') && lines[0].ends_with("] ok"),
            "{text:?}"
        );
        assert!(
            lines[1].starts_with('[') && lines[1].ends_with("] next"),
            "{text:?}"
        );
    }

    #[test]
    fn write_error_drops_log() {
        let _g = serial();
        let t = temp();
        let ok = t.0.join("good.log");
        start("t-good".into(), &ok.display().to_string(), false).unwrap();
        let fail_id = start_with_file(
            "t-fail".into(),
            failing_file(&t.0),
            PathBuf::new(),
            false,
            None,
        );
        assert_eq!(active(), 2);
        // A log that cannot be written is dropped (the event is skipped without an app); the other log continues.
        tee("t-fail", b"data");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while active() != 1 && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        assert!(!LOGS.lock().unwrap().contains_key("t-fail"));
        assert_eq!(active(), 1);
        tee("t-fail", b"again");
        tee("t-good", b"ok");
        wait_read(&ok, b"ok");
        stop("t-fail").unwrap();
        stop("t-good").unwrap();
        assert_eq!(active(), 0);
        assert_eq!(reported("t-fail"), vec![(fail_id, true)]);
        assert!(reported("t-good").is_empty());
    }

    #[test]
    fn error_event_carries_the_log_id() {
        let e = LogError {
            term_id: "t-1",
            log_id: 7,
            message: "err.log.stopped".into(),
        };
        assert_eq!(
            serde_json::to_value(e).unwrap(),
            serde_json::json!({ "termId": "t-1", "logId": 7, "message": "err.log.stopped" })
        );
        assert_eq!(
            crate::types::api_ts::fields("SessionLogErrorEvent"),
            ["termId", "logId", "message"]
        );
    }

    /// A failing log whose final flush fails: the error comes once the writer is stopped or replaced.
    fn failing_on_finish(term_id: &str, dir: &Path) -> u64 {
        let id = start_with_file(
            term_id.into(),
            failing_file(dir),
            PathBuf::new(),
            false,
            None,
        );
        LOGS.lock().unwrap()[term_id]
            .dropped
            .fetch_add(5, Ordering::Relaxed);
        id
    }

    #[test]
    fn replaced_log_reports_its_own_id_and_the_new_log_keeps_running() {
        let _g = serial();
        let t = temp();
        let new_path = t.0.join("new.log");
        let old_id = failing_on_finish("t-replace", &t.0);
        let new_id = start("t-replace".into(), &new_path.display().to_string(), false).unwrap();
        assert!(new_id > old_id);
        // start joins the previous writer, so its error is already reported (as no longer current)
        assert_eq!(reported("t-replace"), vec![(old_id, false)]);
        assert!(LOGS.lock().unwrap().contains_key("t-replace"));
        tee("t-replace", b"still recording");
        wait_read(&new_path, b"still recording");
        stop("t-replace").unwrap();
        assert_eq!(reported("t-replace"), vec![(old_id, false)]);
    }

    #[test]
    fn stop_does_not_report_a_write_error_twice() {
        let _g = serial();
        let t = temp();
        let id = failing_on_finish("t-stop-fail", &t.0);
        // The event is the one report; the command does not fail with the same error.
        assert_eq!(stop("t-stop-fail"), Ok(()));
        assert_eq!(reported("t-stop-fail"), vec![(id, false)]);
        assert_eq!(active(), 0);
    }
}
