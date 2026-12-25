//! SFTP: one session per connection (opened on first use), file operations and transfers.
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU8, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

use russh::ChannelMsg;
use russh_sftp::client::error::Error as SftpError;
use russh_sftp::client::{RawSftpSession, SftpSession};
use russh_sftp::protocol::{
    FileAttributes, FileType, OpenFlags, Packet, SftpHandle, Status, StatusCode,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime, State, Window};
use tokio::io::{
    AsyncRead, AsyncReadExt, AsyncSeek, AsyncSeekExt, AsyncWrite, AsyncWriteExt, SeekFrom,
};
use tokio::sync::OnceCell;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::keygen::shell_quote;
use crate::ops::Op;
use crate::ssh::{self, SshState};
use crate::types::{CmdResult, EntryKind, FileEntry};
use crate::vault::versions::Eol;

pub(crate) const TEXT_LIMIT: u64 = 5 * 1024 * 1024;
/// Four of OpenSSH's largest writes (`limits@openssh.com`): 1 MiB would end in a 4 KiB one that takes a place in the
/// queue of 8 like the others.
const CHUNK: usize = 4 * 261_120;
/// In folder transfers, files below this size are transferred in parallel over the same SFTP session.
pub(crate) const FOLDER_SMALL_MAX: u64 = 1024 * 1024;
/// Small files cost ~2-7 round trips each, so throughput scales with workers on latency (6 -> 12: ~2x at 20 ms RTT,
/// benchmarks/findings/13-transfer-tuning-sftp.md).
const FOLDER_WORKERS: usize = 12;
/// Files up to this size run on `MID_WORKERS` parallel tasks: the round trips around each file would otherwise take
/// longer than its data. Bigger ones go one by one, so a pause does not leave many half-done files.
const FOLDER_MID_MAX: u64 = 16 * 1024 * 1024;
const MID_WORKERS: usize = 4;
/// Mid-size files of an upload that together have this much are spread over several channels: opening them costs a few
/// round trips each.
const SPREAD_MIN: u64 = 16 * 1024 * 1024;
/// Requests in flight that keep no file open on the server (delete, chmod, stat, readlink, mkdir).
const META_WORKERS: usize = 64;
/// End of a part that is compared with the source before it is continued.
const CHECK_TAIL: u64 = 5 * 1024 * 1024;
/// Files from this size on may go out over several channels (`striped_upload`).
const STRIPED_MIN: u64 = 64 * 1024 * 1024;
/// `CHECK_TAIL` of such a file. A lost connection leaves a gap where one channel was behind the others: by the round
/// being written and the two still queued on it (8 packets), each of up to four blocks; and some data before it.
const STRIPED_TAIL: u64 = 3 * 4 * CHUNK as u64 + 1024 * 1024;
/// Copied by the server in one request (`copy_on_server`): it answers once that is done, and only then can the copy stop.
const COPY_STEP: u64 = 64 * 1024 * 1024;
/// End of a finished file (same size and time as the source) that is compared before it is skipped.
const CHECK_DONE: u64 = 64 * 1024;
const CANCELLED: &str = "err.sftp.cancelled";
pub(crate) const PAUSED: &str = "err.transfer.paused";

/// Transfer state: running, cancelled (part is deleted), paused (part is kept).
pub(crate) const RUN: u8 = 0;
const CANCEL: u8 = 1;
const PAUSE: u8 = 2;
/// A file of the transfer failed: the ones still running stop like on a pause.
const FAILED: u8 = 3;
/// How long a stopped transfer may take to finish its last write. A connection that no longer answers would
/// otherwise hold the pause or cancel for minutes.
const STOP_GRACE: Duration = Duration::from_secs(3);
/// Longest a disconnect waits for its cancelled and paused transfers (`settle_transfers`)
const SETTLE_TIMEOUT: Duration = Duration::from_secs(2);

type UploadUse = (Arc<SftpSession>, usize);
/// The cancel/pause flag and the SSH connections used (empty for other protocols)
type RunningTransfer = (Arc<AtomicU8>, Vec<String>);

#[derive(Default)]
pub struct SftpState {
    sessions: Mutex<HashMap<String, Arc<OnceCell<Arc<SftpSession>>>>>,
    /// Sessions carrying large uploads per connection, with the number of uploads on each (`upload_session`).
    uploads: Mutex<HashMap<String, Vec<UploadUse>>>,
    upload_open: tokio::sync::Mutex<()>,
    /// Sessions carrying large downloads per connection, with the number of downloads on each (`download_session`).
    downloads: Mutex<HashMap<String, Vec<UploadUse>>>,
    download_open: tokio::sync::Mutex<()>,
    /// Running transfers by id
    transfers: Mutex<HashMap<String, RunningTransfer>>,
    /// Speed limit shared by all transfers in one direction
    pub(crate) down_limit: Limiter,
    pub(crate) up_limit: Limiter,
    /// Kept part of a paused or failed transfer (by transfer id, FTP ones too); transfer_discard deletes it
    pub(crate) parts: Arc<Mutex<HashMap<String, Part>>>,
    /// Persistent resume cache (`<app_cache_dir>/sftp-parts.json`)
    parts_file: Arc<Mutex<Option<PathBuf>>>,
}

#[derive(Serialize, Deserialize, Clone)]
pub(crate) enum Part {
    Local {
        target: PathBuf,
        path: PathBuf,
        /// Source mtime seen while the part was written: if it changed, resume must not mix old and new bytes.
        #[serde(default)]
        src_mtime: Option<u32>,
        /// Source size: set only by FTP (it cannot compare the part's bytes with the source), so it also marks FTP's parts
        #[serde(default)]
        src_size: Option<u64>,
    },
    Remote {
        conn_id: String,
        target: String,
        path: String,
        #[serde(default)]
        src_mtime: Option<u32>,
        #[serde(default)]
        src_size: Option<u64>,
        /// FTP: size of the file the upload replaces, if known. A server may keep that file until the upload is complete.
        #[serde(default)]
        old_size: Option<u64>,
    },
}

impl SftpState {
    /// Saves `parts` on the blocking pool: disk I/O must not stall the async worker running transfers.
    pub(crate) fn persist_parts(&self) -> tauri::async_runtime::JoinHandle<()> {
        let (file, parts) = (self.parts_file.clone(), self.parts.clone());
        tauri::async_runtime::spawn_blocking(move || write_parts(&file, &parts))
    }
}

/// Key of one file's part in `SftpState::parts`: the transfer id and the target.
fn part_key(id: &str, target: &str) -> String {
    format!("{id}{}{target}", crate::ftp::EXTRA_PART)
}

/// The transfer a key of `SftpState::parts` belongs to.
fn part_owner(key: &str) -> Option<&str> {
    key.split(crate::ftp::EXTRA_PART).next()
}

impl SftpState {
    /// Notes the part while it is written, so nothing that ends the transfer (a stop on a dead connection, a crash)
    /// loses track of it. `save`: also on disk now; otherwise with the next save.
    fn record_part(&self, key: &str, part: Part, save: bool) {
        self.parts.lock().unwrap().insert(key.into(), part);
        if save {
            self.persist_parts();
        }
    }

    fn forget_part(&self, key: &str, save: bool) {
        self.parts.lock().unwrap().remove(key);
        if save {
            self.persist_parts();
        }
    }

    /// Takes the part transfer `id` left for a target (`same`), with `resume` also one of a transfer that is over.
    /// A part another running transfer writes is never taken.
    fn take_part(&self, id: &str, resume: bool, same: impl Fn(&Part) -> bool) -> Option<Part> {
        let running = self.transfers.lock().unwrap();
        let mut parts = self.parts.lock().unwrap();
        let key = parts
            .iter()
            .filter(|(_, part)| same(part))
            .filter_map(|(key, _)| Some((part_owner(key)?, key)))
            .filter(|(owner, _)| *owner == id || (resume && !running.contains_key(*owner)))
            .max_by_key(|(owner, _)| *owner == id)?
            .1
            .clone();
        parts.remove(&key)
    }
}

/// Each write snapshots the map under the file lock, so the write that runs last always saves the newest state.
fn write_parts(file: &Mutex<Option<PathBuf>>, parts: &Mutex<HashMap<String, Part>>) {
    // The lock is held for the whole write so concurrent transfers do not race on the same .tmp file.
    let guard = file.lock().unwrap();
    let Some(path) = guard.as_ref() else {
        return;
    };
    let snapshot = parts.lock().unwrap().clone();
    if snapshot.is_empty() {
        let _ = std::fs::remove_file(path);
        return;
    }
    let Ok(json) = serde_json::to_vec(&snapshot) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, &json).is_ok() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
        }
        let _ = std::fs::rename(&tmp, path);
    }
}

/// Whether a part of the previous session is still of use; an FTP download's part that is not is deleted.
fn outlives_restart(part: &Part) -> bool {
    match part {
        // An FTP part of a source without a known time: the same size does not prove the file is still the same.
        Part::Local {
            path,
            src_mtime: None,
            src_size: Some(_),
            ..
        } => {
            let _ = std::fs::remove_file(path);
            false
        }
        Part::Local { path, .. } => path.is_file(),
        // Waits for its transfer to be restored (`transfer_adopt`) or declined (`transfer_discard`).
        // shortcut: one whose transfer is neither stays noted; give the entries an age if the file ever gets big.
        Part::Remote { .. } => true,
    }
}

/// Loads unfinished transfer entries from the previous session at startup (drops local parts no longer on disk).
pub fn init<R: Runtime>(app: &AppHandle<R>) {
    let Ok(cache) = app.path().app_cache_dir() else {
        return;
    };
    let path = cache.join("sftp-parts.json");
    let st = app.state::<SftpState>();
    *st.parts_file.lock().unwrap() = Some(path.clone());
    if let Ok(bytes) = std::fs::read(&path)
        && let Ok(mut map) = serde_json::from_slice::<HashMap<String, Part>>(&bytes)
    {
        map.retain(|_, p| outlives_restart(p));
        *st.parts.lock().unwrap() = map;
        st.persist_parts();
    }
}

/// Shared speed limit: each chunk reserves the next free time slot (no accumulated burst).
#[derive(Default)]
pub(crate) struct Limiter {
    /// Bytes/s; 0 = unlimited
    rate: AtomicU64,
    next: Mutex<Option<Instant>>,
}

impl Limiter {
    pub(crate) fn set(&self, rate: u64) {
        self.rate.store(rate, Ordering::Relaxed);
        // Future slots reserved at the old speed must not delay switching to the new speed.
        *self.next.lock().unwrap() = None;
    }

    /// Read chunk: ~100 ms worth of data when limited, so waits stay short even at low limits.
    pub(crate) fn chunk(&self) -> usize {
        match self.rate.load(Ordering::Relaxed) {
            0 => CHUNK,
            r => (r / 10).clamp(1024, CHUNK as u64) as usize,
        }
    }

    /// Whether the limit, not the connection, decides the speed (below 10 MB/s): reading ahead would only exceed it.
    pub(crate) fn slow(&self) -> bool {
        (1..10_000_000).contains(&self.rate.load(Ordering::Relaxed))
    }

    /// Waits in short slices so cancel/pause is handled promptly even at low speed.
    pub(crate) async fn take(&self, n: usize, state: &AtomicU8) -> CmdResult<()> {
        let rate = self.rate.load(Ordering::Relaxed);
        if rate == 0 {
            return Ok(());
        }
        let wait = {
            let mut next = self.next.lock().unwrap();
            let now = Instant::now();
            let start = next.filter(|t| *t > now).unwrap_or(now);
            *next = Some(start + Duration::from_secs_f64(n as f64 / rate as f64));
            start - now
        };
        let until = tokio::time::Instant::now() + wait;
        loop {
            check_state(state)?;
            // A slot of another speed: waiting it out could take minutes after "5" on the way to "5000"
            if self.rate.load(Ordering::Relaxed) != rate {
                return Ok(());
            }
            let now = tokio::time::Instant::now();
            if now >= until {
                return Ok(());
            }
            tokio::time::sleep((until - now).min(Duration::from_millis(200))).await;
        }
    }
}

/// Called before a connection is closed on purpose: a cancelled transfer still deletes its remote part over it and a
/// paused one waits for its last writes. Returns at once if there is none.
pub(crate) async fn settle_transfers(st: &SftpState, conn_id: &str) {
    let stopping = || {
        let transfers = st.transfers.lock().unwrap();
        transfers.values().any(|(state, conns)| {
            state.load(Ordering::Relaxed) != RUN && conns.iter().any(|c| c == conn_id)
        })
    };
    let _ = tokio::time::timeout(SETTLE_TIMEOUT, async {
        // shortcut: polls like the FTP close; a notification would avoid it if it ever shows.
        while stopping() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
}

/// Called by ssh.rs when the connection closes: releases the cached SFTP session of this connection.
/// Unfinished remote parts (`parts`) are kept so they can be resumed after reconnecting or
/// deleted with `transfer_discard`.
pub fn drop_conn(state: &SftpState, conn_id: &str) {
    state.sessions.lock().unwrap().remove(conn_id);
    state.uploads.lock().unwrap().remove(conn_id);
    state.downloads.lock().unwrap().remove(conn_id);
}

/// For e2e tests: sessions with running large uploads on the connection (main and extra).
#[cfg(all(test, not(target_os = "macos")))]
pub(crate) fn upload_sessions(state: &SftpState, conn_id: &str) -> usize {
    state
        .uploads
        .lock()
        .unwrap()
        .get(conn_id)
        .map_or(0, Vec::len)
}

#[cfg(all(test, not(target_os = "macos")))]
pub(crate) fn has_session_slot(state: &SftpState, conn_id: &str) -> bool {
    state.sessions.lock().unwrap().contains_key(conn_id)
}

fn remove_cell_if_same(st: &SftpState, conn_id: &str, cell: &Arc<OnceCell<Arc<SftpSession>>>) {
    let mut map = st.sessions.lock().unwrap();
    if map.get(conn_id).is_some_and(|cur| Arc::ptr_eq(cur, cell)) {
        map.remove(conn_id);
    }
}

/// Removes a dead/dropped SFTP session from the cache (the next call opens a new session).
pub(crate) fn evict_session(st: &SftpState, conn_id: &str, s: &Arc<SftpSession>) {
    let mut map = st.sessions.lock().unwrap();
    if let Some(cell) = map.get(conn_id)
        && cell.get().is_some_and(|cur| Arc::ptr_eq(cur, s))
    {
        map.remove(conn_id);
    }
}

/// Invalidates the cached session on transfer/channel errors other than SFTP server status codes.
pub(crate) fn session_err(
    st: &SftpState,
    conn_id: &str,
    s: &Arc<SftpSession>,
    e: SftpError,
) -> String {
    if !matches!(e, SftpError::Status(_)) {
        evict_session(st, conn_id, s);
    }
    sftp_err(e)
}

/// After a transfer error the session is probed: if the channel is dead (non-status error) it is removed from the cache.
/// Checked once on the error path instead of passing the connection id to every SFTP call.
pub(crate) async fn evict_if_dead<T>(st: &SftpState, conn_id: &str, result: &CmdResult<T>) {
    if result.as_ref().is_ok()
        || result
            .as_ref()
            .is_err_and(|e| e == CANCELLED || e == PAUSED)
    {
        return;
    }
    let cached = st
        .sessions
        .lock()
        .unwrap()
        .get(conn_id)
        .and_then(|c| c.get().cloned());
    if let Some(s) = cached
        && let Err(e) = s.canonicalize(".").await
        && !matches!(e, SftpError::Status(_))
    {
        evict_session(st, conn_id, &s);
    }
}

/// The download part is opened readable by the owner only; remote permissions are applied in the final step.
pub(crate) async fn create_part(path: &Path) -> std::io::Result<tokio::fs::File> {
    let mut opts = tokio::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    opts.mode(0o600);
    opts.open(path).await
}

/// Concurrent first calls create a single session (OnceCell).
pub(crate) async fn session(
    ssh: &SshState,
    st: &SftpState,
    conn_id: &str,
) -> CmdResult<Arc<SftpSession>> {
    ssh.handle(conn_id)?;
    let cell = st
        .sessions
        .lock()
        .unwrap()
        .entry(conn_id.to_string())
        .or_default()
        .clone();
    // If the connection closed during insert, do not leak an empty OnceCell.
    if let Err(e) = ssh.handle(conn_id) {
        remove_cell_if_same(st, conn_id, &cell);
        return Err(e);
    }
    let res = cell
        .get_or_try_init(|| open_session(ssh, conn_id))
        .await
        .cloned();
    if let Err(e) = ssh.handle(conn_id) {
        remove_cell_if_same(st, conn_id, &cell);
        return Err(e);
    }
    // On an init error, waiting calls retry through the same cell.
    res
}

/// Requests that may run at once on a connection, see `META_WORKERS`; one in compatibility mode.
fn meta_width(ssh: &SshState, conn_id: &str) -> usize {
    if ssh.conservative_sftp(conn_id) {
        1
    } else {
        META_WORKERS
    }
}

fn session_config(conservative: bool, elapsed: Duration) -> russh_sftp::client::Config {
    if conservative {
        return russh_sftp::client::Config {
            max_packet_len: 32768,
            max_write_packet_len: 32768,
            max_concurrent_reads: 1,
            max_concurrent_writes: 1,
            request_timeout_secs: 300,
        };
    }
    russh_sftp::client::Config {
        max_packet_len: 262_144,
        max_write_packet_len: 262_144,
        max_concurrent_reads: read_depth(elapsed),
        // Upload in-flight data is capped by the server's channel window (2 MiB on OpenSSH/russh), so
        // more writes barely help on latency and double the delayed-ACK stalls on servers that send
        // small replies under Nagle (13-transfer-tuning-sftp.md).
        max_concurrent_writes: 8,
        // A reply can queue behind all reads in flight (32 x 256 KiB = 8 MiB per transfer): 60 s failed
        // a 4 MiB download below ~1 Mbit/s. Dead links are detected by the SSH keepalive instead.
        request_timeout_secs: 300,
    }
}

/// Opens a new SFTP channel and session on the connection.
async fn open_session(ssh: &SshState, conn_id: &str) -> CmdResult<Arc<SftpSession>> {
    let started = Instant::now();
    let ch = ssh::open_sftp_channel(ssh, conn_id).await?;
    let s = SftpSession::new_with_config(
        ch.into_stream(),
        session_config(ssh.conservative_sftp(conn_id), started.elapsed()),
    )
    .await
    .map_err(|e| crate::err!("err.sftp.start", error = e))?;
    Ok(Arc::new(s))
}

/// Concurrent large transfers per direction on a connection that get their own SFTP channel.
const UPLOAD_CHANNELS: usize = 4;

/// Claims a session from a per-direction channel pool (`uploads` or `downloads`): the main session first, then up to
/// `UPLOAD_CHANNELS - 1` extra sessions opened on demand and closed when their last transfer drops. If a channel
/// cannot be opened (e.g. `MaxSessions` is shared with terminal tabs), the least busy session is shared.
async fn channel_session<'a>(
    ssh: &SshState,
    pool: &'a Mutex<HashMap<String, Vec<UploadUse>>>,
    open_lock: &tokio::sync::Mutex<()>,
    conn_id: &str,
    main: &Arc<SftpSession>,
) -> UploadSlot<'a> {
    let slot = |s: Arc<SftpSession>| UploadSlot {
        pool,
        conn_id: conn_id.to_string(),
        s,
    };
    let claim_main = || {
        let mut map = pool.lock().unwrap();
        let list = map.entry(conn_id.to_string()).or_default();
        if list.iter().any(|(s, _)| Arc::ptr_eq(s, main)) {
            return Err(list.len());
        }
        list.push((main.clone(), 1));
        Ok(())
    };
    if claim_main().is_ok() {
        return slot(main.clone());
    }
    let _opening = open_lock.lock().await;
    let busy = match claim_main() {
        Ok(()) => return slot(main.clone()),
        Err(busy) => busy,
    };
    if !ssh.conservative_sftp(conn_id)
        && busy < UPLOAD_CHANNELS
        && let Ok(extra) = open_session(ssh, conn_id).await
    {
        let mut map = pool.lock().unwrap();
        map.entry(conn_id.to_string())
            .or_default()
            .push((extra.clone(), 1));
        return slot(extra);
    }
    let mut map = pool.lock().unwrap();
    let list = map.entry(conn_id.to_string()).or_default();
    let s = match list.iter_mut().min_by_key(|(_, n)| *n) {
        Some((s, n)) => {
            *n += 1;
            s.clone()
        }
        None => {
            list.push((main.clone(), 1));
            main.clone()
        }
    };
    drop(map);
    slot(s)
}

/// The session that carries the large files of one upload.
async fn upload_session<'a>(
    ssh: &SshState,
    st: &'a SftpState,
    conn_id: &str,
    main: &Arc<SftpSession>,
) -> UploadSlot<'a> {
    channel_session(ssh, &st.uploads, &st.upload_open, conn_id, main).await
}

/// The session that carries the large files of one download (avoids sharing OpenSSH's ~2 MiB per-channel window
/// across concurrent downloads at high RTT).
async fn download_session<'a>(
    ssh: &SshState,
    st: &'a SftpState,
    conn_id: &str,
    main: &Arc<SftpSession>,
) -> UploadSlot<'a> {
    channel_session(ssh, &st.downloads, &st.download_open, conn_id, main).await
}

/// A transfer's claim on a session from `channel_session`; an extra session closes when its last claim is dropped.
struct UploadSlot<'a> {
    pool: &'a Mutex<HashMap<String, Vec<UploadUse>>>,
    conn_id: String,
    s: Arc<SftpSession>,
}

impl Drop for UploadSlot<'_> {
    fn drop(&mut self) {
        let mut map = self.pool.lock().unwrap();
        let Some(list) = map.get_mut(&self.conn_id) else {
            return;
        };
        if let Some(i) = list.iter().position(|(s, _)| Arc::ptr_eq(s, &self.s)) {
            list[i].1 -= 1;
            if list[i].1 == 0 {
                list.swap_remove(i);
            }
        }
        if list.is_empty() {
            map.remove(&self.conn_id);
        }
    }
}

/// Reads in flight per download, from the time the SFTP channel took to open (channel open + subsystem request: two
/// round trips). 64 x 256 KiB with the 32 MiB channel window: 100 MiB down at 20 ms RTT 229 -> 346 MiB/s; on short
/// links 64 reads only add requests past EOF (1000 small files at 0 ms: -34 %), so they stay at 32 there.
fn read_depth(channel_open: Duration) -> usize {
    if channel_open >= Duration::from_millis(30) {
        64
    } else {
        32
    }
}

pub(crate) fn sftp_err(e: SftpError) -> String {
    match &e {
        SftpError::Status(s) => match s.status_code {
            StatusCode::NoSuchFile => "err.fs.notFound".into(),
            StatusCode::PermissionDenied => "err.fs.denied".into(),
            _ if s.error_message.is_empty() => crate::err!("err.sftp.error", error = s.status_code),
            _ => sftp_reply_err(&s.error_message),
        },
        _ => crate::err!("err.sftp.error", error = e),
    }
}

/// A server message that names a common cause (full disk, quota, read-only file system) gets its own key.
fn sftp_reply_err(reply: &str) -> String {
    let text = reply.to_ascii_lowercase();
    let says = |words: &[&str]| words.iter().any(|w| text.contains(w));
    if says(&["no space", "disk full", "enospc"]) {
        crate::err!("err.sftp.noSpace", reply = reply)
    } else if says(&["quota"]) {
        crate::err!("err.sftp.quota", reply = reply)
    } else if says(&["read-only", "read only", "erofs"]) {
        crate::err!("err.sftp.readOnly", reply = reply)
    } else {
        crate::err!("err.sftp.error", error = reply)
    }
}

/// Local file errors; a full disk (ENOSPC, Windows 112/39) and a file locked by another program (Windows sharing/lock
/// violation 32/33) get their own keys.
pub(crate) fn io_err(e: std::io::Error) -> String {
    let os = e.raw_os_error();
    if e.kind() == std::io::ErrorKind::StorageFull
        || (cfg!(unix) && os == Some(28))
        || (cfg!(windows) && matches!(os, Some(112 | 39)))
    {
        crate::err!("err.fs.diskFull", error = e)
    } else if cfg!(windows) && matches!(os, Some(32 | 33)) {
        crate::err!("err.fs.locked", error = e)
    } else {
        crate::err!("err.fs.error", error = e)
    }
}

fn join(dir: &str, name: &str) -> String {
    if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

/// Windows device names (CON, NUL, COM0-9, LPT¹…), case-insensitive. `stem` is the part before the first dot:
/// Windows opens the device for `CON.txt` too.
pub(crate) fn is_windows_device_stem(stem: &str) -> bool {
    let stem = stem.to_ascii_uppercase();
    let numbered = stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"));
    matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || numbered.is_some_and(|n| {
        matches!(
            n,
            "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
        )
    })
}

pub(crate) fn is_windows_unsafe_name(name: &str) -> bool {
    name.contains(':')
        || name.ends_with([' ', '.'])
        || name.contains(['<', '>', '"', '|', '?', '*'])
        || name.chars().any(char::is_control)
        || is_windows_device_stem(name.split('.').next().unwrap_or_default().trim_end())
}

/// A remote file name must be a single, normal path component (prevents writing outside localPath).
pub(crate) fn safe_name(name: &str) -> bool {
    let mut c = Path::new(name).components();
    !name.contains(['/', '\\', '\0'])
        && !(cfg!(windows) && is_windows_unsafe_name(name))
        && matches!((c.next(), c.next()), (Some(Component::Normal(_)), None))
}

/// Blocks deleting the root, the current/parent folder, or paths that contain `..` or resolve to the root.
fn is_protected_remove_path(path: &str) -> bool {
    if path.is_empty() || path.contains('\0') {
        return true;
    }
    let mut depth: isize = 0;
    for seg in path.split('/') {
        match seg {
            "" | "." => {}
            ".." => return true,
            _ => depth += 1,
        }
    }
    depth <= 0
}

/// Folders reported by readdir are verified with lstat: symlinks are never followed.
async fn real_type(s: &SftpSession, path: &str, reported: FileType) -> Result<FileType, SftpError> {
    if reported.is_dir() {
        Ok(s.symlink_metadata(path).await?.file_type())
    } else {
        Ok(reported)
    }
}

/// A server-provided name in a remote folder walk must be one path component: `join` must not leave the folder.
/// Non-UTF-8 (lossily decoded) names are skipped too. Local Windows name rules do not apply to remote-only operations.
fn remote_name_ok(name: &str) -> bool {
    !name.contains(['/', '\0', '\u{fffd}']) && !matches!(name, "" | "." | "..")
}

/// A symlink or special file (FIFO, socket, device) inside a folder is never copied; it is reported as skipped so
/// the transfer does not count as complete (a move must not delete a source folder that still holds it).
pub(crate) const SPECIAL_ENTRY: &str = "err.fs.special";

pub(crate) fn too_many() -> String {
    crate::err!("err.ftp.tooManyEntries", limit = MAX_RECURSIVE_ENTRIES)
}

/// An error of a single entry inside a folder transfer (no access, vanished, locked by another program on Windows, a
/// link or folder in its place): the entry is skipped and the rest is transferred. Connection, cancel/pause and disk
/// errors (`err.sftp.error`, `err.fs.error`) still abort.
fn skippable(e: &str) -> bool {
    matches!(e, "err.fs.denied" | "err.fs.notFound" | SPECIAL_ENTRY)
        || e.starts_with("err.fs.locked|")
        || e.starts_with("err.fs.targetIsDir|")
        || e.starts_with("err.ftp.targetNotDir|")
}

/// `io_err` that keeps the per-entry kinds (see `skippable`) apart from disk errors such as a full disk.
fn entry_io_err(e: std::io::Error) -> String {
    match e.kind() {
        std::io::ErrorKind::PermissionDenied => "err.fs.denied".into(),
        std::io::ErrorKind::NotFound => "err.fs.notFound".into(),
        _ => io_err(e),
    }
}

/// Why a folder copy goes on without this entry; None for an error that ends it.
pub(crate) fn skip_reason(e: &std::io::Error) -> Option<String> {
    let same = e
        .raw_os_error()
        .map_or_else(|| e.kind().into(), std::io::Error::from_raw_os_error);
    Some(entry_io_err(same)).filter(|reason| skippable(reason))
}

/// Most skipped entries listed with their reason in a folder transfer's result (`count` stays the real total).
const MAX_SKIPPED_ITEMS: usize = 500;

/// The error of a folder transfer that skipped entries (`err.sftp.skipped`, `err.ftp.skipped`): `count`, the first
/// three `names` and `items`, a JSON array of `{rel, error}` with the path relative to the longest matching `roots`
/// entry (the transfer's source or target folder) and the raw error of that entry.
pub(crate) fn skipped_err(key: &str, skipped: &[(String, String)], roots: &[&str]) -> String {
    let rel = |p: &str| {
        // The longest root wins: one root may be a prefix of the other ("/" or /data → /data/backup/data).
        // shortcut: a path under the shorter root that also lies under the longer one is cut at the longer one;
        // store the side with each skipped path if that ever matters.
        let rel = roots
            .iter()
            .filter_map(|r| {
                p.strip_prefix(r.trim_end_matches(['/', '\\']))?
                    .strip_prefix(['/', '\\'])
            })
            .min_by_key(|rel| rel.len())
            .unwrap_or(p);
        if cfg!(windows) {
            rel.replace('\\', "/")
        } else {
            rel.to_string()
        }
    };
    let rels: Vec<String> = skipped.iter().map(|(p, _)| rel(p)).collect();
    let names: Vec<&str> = rels
        .iter()
        .take(3)
        .map(|r| r.rsplit('/').next().unwrap_or(r))
        .collect();
    let items: Vec<serde_json::Value> = rels
        .iter()
        .zip(skipped)
        .take(MAX_SKIPPED_ITEMS)
        .map(|(rel, (_, error))| serde_json::json!({ "rel": rel, "error": error }))
        .collect();
    crate::types::tr_err(
        key,
        &[
            ("count", &skipped.len()),
            ("names", &names.join(", ")),
            ("items", &serde_json::Value::Array(items)),
        ],
    )
}

/// Ends a folder transfer: entries that were skipped are reported (see `skipped_err`), never dropped silently.
fn skipped_result(skipped: &[(String, String)], roots: &[&str]) -> CmdResult<()> {
    if skipped.is_empty() {
        return Ok(());
    }
    Err(skipped_err("err.sftp.skipped", skipped, roots))
}

/// Creates the remote folders of a plan, level by level. A subfolder that cannot be created (no access, a file or
/// link in its place) is skipped together with its contents; the root (`plan.dirs[0]`) and other errors abort.
/// Returns the folders that did not exist before.
async fn create_remote_dirs<S>(
    s: &Arc<SftpSession>,
    plan: &mut Plan<S, String>,
    state: &Arc<AtomicU8>,
    width: usize,
) -> CmdResult<HashSet<String>> {
    let root = plan.dirs.first().cloned();
    let mut created = HashSet::new();
    let mut failed: Vec<String> = Vec::new();
    let mut levels = std::collections::BTreeMap::<usize, Vec<String>>::new();
    for d in &plan.dirs {
        let depth = d.matches('/').count();
        levels.entry(depth).or_default().push(d.clone());
    }
    for level in levels.into_values() {
        let mut jobs = Vec::new();
        for d in level {
            if failed.iter().any(|f| d.starts_with(f)) {
                continue;
            }
            let (s, state) = (s.clone(), state.clone());
            jobs.push(async move {
                check_state(&state)?;
                let r = match s.create_dir(d.as_str()).await {
                    Ok(()) => Ok(true),
                    Err(e) => match s.symlink_metadata(d.as_str()).await {
                        // An already existing folder is fine.
                        Ok(m) if m.is_dir() => Ok(false),
                        Ok(_) => Err(crate::err!("err.ftp.targetNotDir", path = d)),
                        Err(_) => Err(sftp_err(e)),
                    },
                };
                CmdResult::Ok((d, r))
            });
        }
        for (d, r) in run_bounded(width, jobs).await? {
            let e = match r {
                Ok(new) => {
                    if new {
                        created.insert(d);
                    }
                    continue;
                }
                Err(e) => e,
            };
            if Some(&d) == root.as_ref() || !skippable(&e) {
                return Err(e);
            }
            failed.push(format!("{d}/"));
            plan.skipped.push((d, e));
        }
    }
    plan.links
        .retain(|(_, dst)| !failed.iter().any(|f| dst.starts_with(f)));
    plan.files
        .retain(|(_, dst, _)| !failed.iter().any(|f| dst.starts_with(f)));
    Ok(created)
}

#[tauri::command]
pub async fn sftp_home(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
) -> CmdResult<String> {
    let s = session(&ssh, &st, &conn_id).await?;
    s.canonicalize(".")
        .await
        .map_err(|e| session_err(&st, &conn_id, &s, e))
}

fn file_entry(name: String, path: String, m: &FileAttributes) -> FileEntry {
    FileEntry {
        name,
        path,
        kind: match m.file_type() {
            FileType::Dir => EntryKind::Dir,
            FileType::File => EntryKind::File,
            FileType::Symlink => EntryKind::Symlink,
            FileType::Other => EntryKind::Other,
        },
        size: m.len(),
        mtime: m.mtime.map(i64::from),
        perms: m.permissions.map(|p| p & 0o7777),
        uid: m.uid,
        gid: m.gid,
        target: None,
    }
}

/// Fills `target` of symlink entries. Best effort: a failed readlink leaves it empty and never fails the caller.
async fn fill_link_targets(s: &Arc<SftpSession>, list: &mut [FileEntry], width: usize) {
    let jobs = list
        .iter()
        .enumerate()
        .filter(|(_, e)| e.kind == EntryKind::Symlink)
        .map(|(i, e)| {
            let (s, path) = (s.clone(), e.path.clone());
            async move { Ok::<_, ()>((i, s.read_link(path).await.ok())) }
        })
        .collect();
    for (i, target) in run_bounded(width, jobs).await.unwrap_or_default() {
        list[i].target = target;
    }
}

#[tauri::command]
pub async fn sftp_available(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
) -> CmdResult<Option<u64>> {
    let s = session(&ssh, &st, &conn_id).await?;
    let info = s
        .fs_info(path)
        .await
        .map_err(|e| session_err(&st, &conn_id, &s, e))?;
    Ok(info
        .filter(|fs| fs.fragment_size > 0)
        .and_then(|fs| fs.blocks_avail.checked_mul(fs.fragment_size)))
}

pub(crate) async fn list_on(
    ssh: &SshState,
    st: &SftpState,
    conn_id: &str,
    path: &str,
) -> CmdResult<Vec<FileEntry>> {
    let s = session(ssh, st, conn_id).await?;
    let mut list: Vec<FileEntry> = s
        .read_dir(path)
        .await
        .map_err(|e| session_err(st, conn_id, &s, e))?
        .map(|e| file_entry(e.file_name(), join(path, &e.file_name()), &e.metadata()))
        .collect();
    fill_link_targets(&s, &mut list, meta_width(ssh, conn_id)).await;
    crate::types::sort_entries(&mut list);
    Ok(list)
}

#[tauri::command]
pub async fn sftp_list(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
) -> CmdResult<Vec<FileEntry>> {
    list_on(&ssh, &st, &conn_id, &path).await
}

const STAT_MAX_PATHS: usize = 200;

/// Absolute paths to stat; more than `STAT_MAX_PATHS` is rejected, invalid ones are skipped.
fn stat_paths(paths: Vec<String>) -> CmdResult<Vec<String>> {
    if paths.len() > STAT_MAX_PATHS {
        return Err("err.fs.invalidPath".into());
    }
    Ok(paths.into_iter().filter(|p| remote_abs(p)).collect())
}

/// Entries of the given paths (links are not followed) in input order; a path that cannot be stat'ed is skipped.
/// `strict`: only one that does not exist is; any other failure is returned.
#[tauri::command]
pub async fn sftp_stat(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    paths: Vec<String>,
    strict: Option<bool>,
) -> CmdResult<Vec<FileEntry>> {
    let paths = stat_paths(paths)?;
    let s = session(&ssh, &st, &conn_id).await?;
    let jobs = paths
        .into_iter()
        .enumerate()
        .map(|(i, path)| {
            let s = s.clone();
            async move {
                match s.symlink_metadata(path.as_str()).await {
                    Ok(m) => Ok(Some((i, path, m))),
                    Err(SftpError::Status(e)) if e.status_code == StatusCode::NoSuchFile => {
                        Ok(None)
                    }
                    Err(e) if strict == Some(true) => Err(e),
                    Err(_) => Ok(None),
                }
            }
        })
        .collect();
    let mut found: Vec<_> = run_bounded(meta_width(&ssh, &conn_id), jobs)
        .await
        .map_err(|e| session_err(&st, &conn_id, &s, e))?
        .into_iter()
        .flatten()
        .collect();
    found.sort_by_key(|(i, ..)| *i);
    let mut list: Vec<FileEntry> = found
        .into_iter()
        .map(|(_, path, m)| {
            let name = path.rsplit('/').next().unwrap_or_default().to_string();
            file_entry(name, path, &m)
        })
        .collect();
    fill_link_targets(&s, &mut list, meta_width(&ssh, &conn_id)).await;
    Ok(list)
}

#[tauri::command]
pub async fn sftp_mkdir(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
) -> CmdResult<()> {
    let s = session(&ssh, &st, &conn_id).await?;
    s.create_dir(path)
        .await
        .map_err(|e| session_err(&st, &conn_id, &s, e))
}

#[tauri::command]
pub async fn sftp_rename(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    from: String,
    to: String,
) -> CmdResult<()> {
    let s = session(&ssh, &st, &conn_id).await?;
    s.rename(from, to)
        .await
        .map_err(|e| session_err(&st, &conn_id, &s, e))
}

#[tauri::command]
pub async fn sftp_remove(
    app: AppHandle,
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
    recursive: bool,
    op_id: Option<String>,
) -> CmdResult<()> {
    if is_protected_remove_path(&path) {
        return Err("err.fs.protected".into());
    }
    let op = Op::begin(&app, op_id);
    let s = session(&ssh, &st, &conn_id).await?;
    let err = |e| session_err(&st, &conn_id, &s, e);
    if !s.symlink_metadata(&path).await.map_err(err)?.is_dir() {
        return s.remove_file(path).await.map_err(err);
    }
    if !recursive {
        if s.read_dir(&path).await.map_err(err)?.next().is_some() {
            return Err("err.fs.notEmpty".into());
        }
        return s.remove_dir(path).await.map_err(err);
    }
    op.until_cancelled(remove_tree(
        &st,
        &conn_id,
        &s,
        path,
        &op,
        meta_width(&ssh, &conn_id),
    ))
    .await
}

/// Whether every path is `root` or something in it, and `root` itself may be deleted
pub(crate) fn all_inside(root: &str, paths: &[String]) -> bool {
    let prefix = format!("{}/", root.trim_end_matches('/'));
    !is_protected_remove_path(root)
        && paths.iter().all(|p| {
            (p == root || p.starts_with(&prefix))
                && !p.contains('\0')
                && !p.split('/').any(|s| s == "..")
        })
}

/// The end of a move, see `fs_local::fs_remove_moved`.
#[tauri::command]
pub async fn sftp_remove_moved(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
    files: Vec<String>,
    dirs: Vec<String>,
) -> CmdResult<bool> {
    if !all_inside(&path, &files) || !all_inside(&path, &dirs) {
        return Err("err.fs.protected".into());
    }
    let s = session(&ssh, &st, &conn_id).await?;
    let err = |e| session_err(&st, &conn_id, &s, e);
    let jobs = files.into_iter().map(|f| {
        let s = s.clone();
        async move {
            let result = s.remove_file(f.as_str()).await;
            entry_result(f, result)
        }
    });
    let width = meta_width(&ssh, &conn_id);
    let results = run_bounded(width, jobs.collect()).await.map_err(err)?;
    let failed: Vec<(String, String)> = results
        .into_iter()
        .filter_map(|(p, r)| Some((p, r.err()?)))
        .collect();
    let mut gone = false;
    let mut levels = std::collections::BTreeMap::<usize, Vec<String>>::new();
    for d in dirs {
        let depth = d.trim_end_matches('/').matches('/').count();
        levels.entry(depth).or_default().push(d);
    }
    for level in levels.into_values().rev() {
        let jobs = level.into_iter().map(|d| {
            let s = s.clone();
            async move {
                let result = s.remove_dir(d.as_str()).await;
                entry_result(d, result)
            }
        });
        // One that is refused holds something that was not moved.
        for (d, result) in run_bounded(width, jobs.collect()).await.map_err(err)? {
            gone |= d == path && result.is_ok();
        }
    }
    crate::ops::partial("err.fs.removePartial", &failed, &path)?;
    Ok(gone)
}

/// Deletes a folder with everything in it. An entry the server refuses is reported at the end; the rest is deleted.
async fn remove_tree(
    st: &SftpState,
    conn_id: &str,
    s: &Arc<SftpSession>,
    path: String,
    op: &Arc<Op>,
    width: usize,
) -> CmdResult<()> {
    let err = |e| session_err(st, conn_id, s, e);
    let root = path.clone();
    // Folders are walked level by level (each level in parallel); deleting the levels in reverse order removes
    // children before parents.
    let mut levels = vec![vec![path]];
    let mut unreadable = 0usize;
    let mut failed: Vec<(String, String)> = Vec::new();
    loop {
        let (entries, refused) = list_level(s, levels.last().unwrap(), None, width)
            .await
            .map_err(err)?;
        failed.extend(refused);
        let mut found = Vec::new();
        for (dir, e) in entries {
            let name = e.file_name();
            // A non-UTF-8 (lossily decoded) name cannot be addressed: it is counted and reported at the end.
            if !remote_name_ok(&name) {
                unreadable += 1;
                continue;
            }
            found.push((join(&dir, &name), e.file_type()));
        }
        let mut next = Vec::new();
        let jobs = found.into_iter().map(|(p, ft)| {
            let (s, op) = (s.clone(), op.clone());
            async move {
                let result = async {
                    if real_type(&s, &p, ft).await? == FileType::Dir {
                        return Ok(true);
                    }
                    s.remove_file(p.as_str()).await.map(|()| false)
                }
                .await;
                op.step();
                entry_result(p, result)
            }
        });
        for (p, result) in run_bounded(width, jobs.collect()).await.map_err(err)? {
            match result {
                Ok(true) => next.push(p),
                Ok(false) => {}
                Err(e) => failed.push((p, e)),
            }
        }
        if next.is_empty() {
            break;
        }
        levels.push(next);
    }
    for level in levels.into_iter().rev() {
        let jobs = level.into_iter().map(|d| {
            let s = s.clone();
            async move {
                let result = s.remove_dir(d.as_str()).await;
                entry_result(d, result)
            }
        });
        for (d, result) in run_bounded(width, jobs.collect()).await.map_err(err)? {
            // A folder still holding a failed or unreadable entry cannot be deleted: that entry is what is reported.
            let inside = format!("{}/", d.trim_end_matches('/'));
            if let Err(e) = result
                && unreadable == 0
                && !failed
                    .iter()
                    .any(|(p, _)| *p == d || p.starts_with(&inside))
            {
                failed.push((d, e));
            }
        }
    }
    crate::ops::partial("err.fs.removePartial", &failed, &root)?;
    unreadable_names(unreadable)
}

/// Splits an entry's own refusal (no permission, vanished) from an error of the connection, which ends the walk.
fn entry_result<T>(
    path: String,
    result: Result<T, SftpError>,
) -> Result<(String, CmdResult<T>), SftpError> {
    match result {
        Ok(v) => Ok((path, Ok(v))),
        Err(e) if entry_refused(&e) => Ok((path, Err(sftp_err(e)))),
        Err(e) => Err(e),
    }
}

fn entry_refused(e: &SftpError) -> bool {
    matches!(e, SftpError::Status(s) if !matches!(s.status_code, StatusCode::NoConnection | StatusCode::ConnectionLost))
}

/// Recursive delete and chmod skip entries whose names are not valid UTF-8 (russh-sftp decodes them lossily, so
/// the path cannot be sent back); the operation must not look complete when it left them alone.
fn unreadable_names(count: usize) -> CmdResult<()> {
    if count == 0 {
        return Ok(());
    }
    Err(crate::err!("err.fs.unreadableNames", count = count))
}

/// Runs `jobs` with at most `width` in flight and returns their results in completion order. The first error
/// is returned at once; the jobs still running are aborted when the set is dropped.
async fn run_bounded<T, E, F>(width: usize, jobs: Vec<F>) -> Result<Vec<T>, E>
where
    F: Future<Output = Result<T, E>> + Send + 'static,
    T: Send + 'static,
    E: Send + 'static,
{
    let mut jobs = jobs.into_iter();
    let mut set = tokio::task::JoinSet::new();
    let mut out = Vec::new();
    loop {
        while set.len() < width
            && let Some(job) = jobs.next()
        {
            set.spawn(job);
        }
        let Some(done) = set.join_next().await else {
            return Ok(out);
        };
        // A panicking job panics the caller, as the sequential loop did.
        out.push(done.unwrap_or_else(|e| std::panic::resume_unwind(e.into_panic()))?);
    }
}

type LevelEntries = Vec<(String, russh_sftp::client::fs::DirEntry)>;

/// Lists the folders of one walk level in parallel: (folder, entry) pairs, and the folders the server refused to list.
/// `open`: attributes set on each folder before it is listed.
async fn list_level(
    s: &Arc<SftpSession>,
    dirs: &[String],
    open: Option<FileAttributes>,
    width: usize,
) -> Result<(LevelEntries, Vec<(String, String)>), SftpError> {
    let listed = run_bounded(
        width.min(FOLDER_WORKERS),
        dirs.iter()
            .map(|d| {
                let (s, d, open) = (s.clone(), d.clone(), open.clone());
                async move {
                    let entries = async {
                        if let Some(open) = open {
                            s.set_metadata(d.as_str(), open).await?;
                        }
                        s.read_dir(d.as_str()).await
                    }
                    .await;
                    entry_result(d, entries)
                }
            })
            .collect(),
    )
    .await?;
    let (mut entries, mut refused) = (Vec::new(), Vec::new());
    for (d, listing) in listed {
        match listing {
            Ok(list) => entries.extend(list.map(|e| (d.clone(), e))),
            Err(e) => refused.push((d, e)),
        }
    }
    Ok((entries, refused))
}

pub(crate) const MAX_RECURSIVE_ENTRIES: usize = 100_000;

/// The id `attrs` leaves unchanged when an owner change sets only one of uid/gid: russh-sftp sends both whenever
/// either is set (a missing one as 0, root), so it is taken from the file's current attributes. `None` if the server
/// did not report it.
fn fill_owner(mut attrs: FileAttributes, current: &FileAttributes) -> Option<FileAttributes> {
    attrs.uid = attrs.uid.or(current.uid);
    attrs.gid = attrs.gid.or(current.gid);
    (attrs.uid.is_some() && attrs.gid.is_some()).then_some(attrs)
}

/// `set_metadata` that keeps the other owner id when only uid or gid is changed (see `fill_owner`).
async fn set_meta(s: &SftpSession, path: String, attrs: FileAttributes) -> Result<(), SftpError> {
    let attrs = if attrs.uid.is_some() != attrs.gid.is_some() {
        // stat follows a link like setstat does.
        let current = s.metadata(path.as_str()).await?;
        fill_owner(attrs, &current).ok_or_else(|| {
            SftpError::Status(Status {
                id: 0,
                status_code: StatusCode::Failure,
                error_message: "the server did not report the file's owner".into(),
                language_tag: String::new(),
            })
        })?
    } else {
        attrs
    };
    s.set_metadata(path, attrs).await
}

#[allow(clippy::too_many_arguments)]
async fn apply_metadata_recursive(
    st: &SftpState,
    conn_id: &str,
    s: &Arc<SftpSession>,
    path: String,
    attrs: FileAttributes,
    recursive: bool,
    op: &Arc<Op>,
    width: usize,
) -> CmdResult<()> {
    let err = |e| session_err(st, conn_id, s, e);
    if !recursive {
        return set_meta(s, path, attrs).await.map_err(err);
    }
    if is_protected_remove_path(&path) {
        return Err("err.fs.protected".into());
    }
    if !s.symlink_metadata(&path).await.map_err(err)?.is_dir() {
        return set_meta(s, path, attrs).await.map_err(err);
    }
    // Folders are changed last, deepest level first: a mode that removes x/r (0644)
    // must not cut off access to subfolders before the walk finishes. Each level runs in parallel.
    // Temporary owner rwx for the walk (the final pass sets the full mode): OpenSSH silently drops
    // entries from the listing of a folder without x permission.
    // A folder needs x wherever it is readable, or nothing in it can be opened: 0644 for files means 0755 for folders.
    let dir_attrs = FileAttributes {
        permissions: attrs.permissions.map(|m| m | ((m & 0o444) >> 2)),
        ..attrs.clone()
    };
    // The folder's mode, not the files': it stays if the walk is stopped before the final pass.
    let open = dir_attrs.permissions.map(|m| FileAttributes {
        permissions: Some(m | 0o700),
        ..Default::default()
    });
    let root = path.clone();
    let mut levels = vec![vec![path]];
    let mut unreadable = 0usize;
    let mut failed: Vec<(String, String)> = Vec::new();
    loop {
        let (entries, refused) = list_level(s, levels.last().unwrap(), open.clone(), width)
            .await
            .map_err(err)?;
        failed.extend(refused);
        let mut found = Vec::new();
        for (dir, e) in entries {
            let name = e.file_name();
            if !remote_name_ok(&name) {
                unreadable += 1;
                continue;
            }
            found.push((join(&dir, &name), e.file_type()));
        }
        let mut next = Vec::new();
        let jobs = found.into_iter().map(|(p, ft)| {
            let (s, attrs, op) = (s.clone(), attrs.clone(), op.clone());
            async move {
                let result = async {
                    match real_type(&s, &p, ft).await? {
                        FileType::Symlink => Ok(false),
                        FileType::Dir => Ok(true),
                        _ => set_meta(&s, p.clone(), attrs).await.map(|()| false),
                    }
                }
                .await;
                op.step();
                entry_result(p, result)
            }
        });
        for (p, result) in run_bounded(width, jobs.collect()).await.map_err(err)? {
            match result {
                Ok(true) => next.push(p),
                Ok(false) => {}
                Err(e) => failed.push((p, e)),
            }
        }
        if next.is_empty() {
            break;
        }
        levels.push(next);
    }
    for level in levels.into_iter().rev() {
        let jobs = level.into_iter().map(|d| {
            let (s, attrs) = (s.clone(), dir_attrs.clone());
            async move {
                let result = set_meta(&s, d.clone(), attrs).await;
                entry_result(d, result)
            }
        });
        for (d, result) in run_bounded(width, jobs.collect()).await.map_err(err)? {
            if let Err(e) = result
                && !failed.iter().any(|(p, _)| *p == d)
            {
                failed.push((d, e));
            }
        }
    }
    crate::ops::partial("err.fs.changePartial", &failed, &root)?;
    unreadable_names(unreadable)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn sftp_chmod(
    app: AppHandle,
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
    mode: u32,
    recursive: Option<bool>,
    op_id: Option<String>,
) -> CmdResult<()> {
    let attrs = FileAttributes {
        permissions: Some(mode & 0o7777),
        ..Default::default()
    };
    let s = session(&ssh, &st, &conn_id).await?;
    let op = Op::begin(&app, op_id);
    let recursive = recursive.unwrap_or(false);
    let work = apply_metadata_recursive(
        &st,
        &conn_id,
        &s,
        path,
        attrs,
        recursive,
        &op,
        meta_width(&ssh, &conn_id),
    );
    op.until_cancelled(work).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn sftp_chown(
    app: AppHandle,
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
    uid: Option<u32>,
    gid: Option<u32>,
    recursive: Option<bool>,
    op_id: Option<String>,
) -> CmdResult<()> {
    if uid.is_none() && gid.is_none() {
        return Ok(());
    }
    let attrs = FileAttributes {
        uid,
        gid,
        ..Default::default()
    };
    let s = session(&ssh, &st, &conn_id).await?;
    let op = Op::begin(&app, op_id);
    let recursive = recursive.unwrap_or(false);
    let work = apply_metadata_recursive(
        &st,
        &conn_id,
        &s,
        path,
        attrs,
        recursive,
        &op,
        meta_width(&ssh, &conn_id),
    );
    op.until_cancelled(work).await
}

#[tauri::command]
pub async fn sftp_readlink(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
) -> CmdResult<String> {
    let s = session(&ssh, &st, &conn_id).await?;
    s.read_link(&path)
        .await
        .map_err(|e| session_err(&st, &conn_id, &s, e))
}

pub(crate) struct ReadTextWindow {
    pub(crate) content: String,
    pub(crate) total_lines: Option<usize>,
    pub(crate) start_line: Option<usize>,
    pub(crate) returned_lines: usize,
    pub(crate) truncated: bool,
    pub(crate) file_bytes: u64,
    /// Of the part that was read; `content` always uses LF.
    pub(crate) eol: Eol,
}

const WINDOW_FAST_MAX: u64 = 256 * 1024;
const MAX_TAIL_WINDOW: u64 = 2 * 1024 * 1024;
const HEAD_READ_CHUNK: usize = 64 * 1024;

/// CRLF only when every line ends with it, like `eolKind` in the frontend.
pub(crate) fn detect_eol(text: &str) -> Eol {
    let crlf = text.matches("\r\n").count();
    let (cr, lf) = (text.matches('\r').count(), text.matches('\n').count());
    if cr == 0 {
        Eol::Lf
    } else if crlf == cr && crlf == lf {
        Eol::Crlf
    } else {
        Eol::Mixed
    }
}

/// The whole lines of a window that starts somewhere in the file: the cut first line is left out, unless it is all
/// there is. Skipping up to 3 continuation bytes then starts it at a character.
fn align_tail(buf: &[u8]) -> &[u8] {
    match buf.iter().position(|&b| b == b'\n') {
        Some(pos) if pos + 1 < buf.len() => &buf[pos + 1..],
        _ => {
            let skip = buf
                .iter()
                .take(3)
                .take_while(|&&b| (b & 0xC0) == 0x80)
                .count();
            &buf[skip..]
        }
    }
}

fn slice_text_window(
    text: &str,
    tail_lines: Option<usize>,
    offset_lines: Option<usize>,
    max_lines: usize,
    file_bytes: u64,
) -> ReadTextWindow {
    if let Some(tail) = tail_lines {
        let mut ring: VecDeque<&str> = VecDeque::with_capacity(tail.min(256));
        let mut total = 0usize;
        for line in text.lines() {
            total += 1;
            if ring.len() == tail {
                ring.pop_front();
            }
            ring.push_back(line);
        }
        let start = total.saturating_sub(ring.len());
        let count = ring.len();
        let mut out = String::new();
        for (i, l) in ring.into_iter().enumerate() {
            if i > 0 {
                out.push('\n');
            }
            out.push_str(l);
        }
        return ReadTextWindow {
            content: out,
            total_lines: Some(total),
            start_line: Some(start + 1),
            returned_lines: count,
            truncated: start > 0,
            file_bytes,
            eol: detect_eol(text),
        };
    }

    let start = offset_lines.unwrap_or(1).saturating_sub(1);
    let mut total = 0usize;
    let mut count = 0usize;
    let mut out = String::new();
    for line in text.lines() {
        if total >= start && count < max_lines {
            if count > 0 {
                out.push('\n');
            }
            out.push_str(line);
            count += 1;
        }
        total += 1;
    }
    let clamped_start = start.min(total);
    ReadTextWindow {
        content: out,
        total_lines: Some(total),
        start_line: Some(clamped_start + 1),
        returned_lines: count,
        truncated: clamped_start + count < total,
        file_bytes,
        eol: detect_eol(text),
    }
}

/// Ranged SFTP text reader for the agent broker:
/// - Files `<= 256 KiB` (or size-0 virtual files) take the single-read exact path.
/// - `tail_lines` on larger files (including logs `> TEXT_LIMIT`) seeks from EOF with a progressive window up to 2 MiB.
/// - `offset_lines` / `max_lines` on larger files streams 64 KiB chunks and stops as soon as the requested window is complete.
pub(crate) async fn read_text_window_on(
    ssh: &SshState,
    st: &SftpState,
    conn_id: &str,
    path: &str,
    tail_lines: Option<usize>,
    offset_lines: Option<usize>,
    max_lines: usize,
) -> CmdResult<ReadTextWindow> {
    let s = session(ssh, st, conn_id).await?;
    let meta = s
        .metadata(path)
        .await
        .map_err(|e| session_err(st, conn_id, &s, e))?;
    refuse_special(&meta)?;
    let file_bytes = meta.len();

    // Fast path for small files and virtual size-0 files (e.g. /proc/*).
    if file_bytes <= WINDOW_FAST_MAX {
        let mut buf = Vec::with_capacity(file_bytes.min(TEXT_LIMIT) as usize);
        let file = s
            .open(path)
            .await
            .map_err(|e| session_err(st, conn_id, &s, e))?;
        file.take(TEXT_LIMIT + 1)
            .read_to_end(&mut buf)
            .await
            .map_err(|e| {
                evict_session(st, conn_id, &s);
                io_err(e)
            })?;
        if buf.len() as u64 > TEXT_LIMIT {
            return Err("err.sftp.tooBig".into());
        }
        if buf.contains(&0) {
            return Err("err.sftp.notText".into());
        }
        let actual_bytes = file_bytes.max(buf.len() as u64);
        let text = String::from_utf8(buf).map_err(|_| "err.sftp.notText".to_string())?;
        return Ok(slice_text_window(
            &text,
            tail_lines,
            offset_lines,
            max_lines,
            actual_bytes,
        ));
    }

    let mut file = s
        .open(path)
        .await
        .map_err(|e| session_err(st, conn_id, &s, e))?;

    if let Some(tail) = tail_lines {
        let mut window = (tail as u64)
            .saturating_mul(256)
            .clamp(64 * 1024, 256 * 1024)
            .min(file_bytes);
        let (read_start, buf) = loop {
            let start = file_bytes.saturating_sub(window);
            file.seek(SeekFrom::Start(start)).await.map_err(|e| {
                evict_session(st, conn_id, &s);
                io_err(e)
            })?;
            let mut buf = Vec::with_capacity(window as usize);
            (&mut file)
                .take(window)
                .read_to_end(&mut buf)
                .await
                .map_err(|e| {
                    evict_session(st, conn_id, &s);
                    io_err(e)
                })?;
            if buf.contains(&0) {
                return Err("err.sftp.notText".into());
            }
            let newlines = buf.iter().filter(|&&b| b == b'\n').count();
            if start == 0 || newlines > tail || window >= MAX_TAIL_WINDOW || window >= file_bytes {
                break (start, buf);
            }
            window = (window * 2).min(MAX_TAIL_WINDOW).min(file_bytes);
        };

        if read_start == 0 {
            let text = String::from_utf8(buf).map_err(|_| "err.sftp.notText".to_string())?;
            return Ok(slice_text_window(
                &text,
                Some(tail),
                None,
                max_lines,
                file_bytes,
            ));
        }

        let text =
            std::str::from_utf8(align_tail(&buf)).map_err(|_| "err.sftp.notText".to_string())?;
        let mut ring: VecDeque<&str> = VecDeque::with_capacity(tail.min(256));
        for line in text.lines() {
            if ring.len() == tail {
                ring.pop_front();
            }
            ring.push_back(line);
        }
        let count = ring.len();
        let mut out = String::new();
        for (i, l) in ring.into_iter().enumerate() {
            if i > 0 {
                out.push('\n');
            }
            out.push_str(l);
        }
        return Ok(ReadTextWindow {
            content: out,
            total_lines: None,
            start_line: None,
            returned_lines: count,
            truncated: true,
            file_bytes,
            eol: detect_eol(text),
        });
    }

    // Head / offset slice on a large file: stream 64 KiB chunks and stop once `target_lines` are collected.
    let start_idx = offset_lines.unwrap_or(1).saturating_sub(1);
    let target_lines = start_idx.saturating_add(max_lines);
    let mut buf = Vec::with_capacity(HEAD_READ_CHUNK);
    let mut chunk = vec![0u8; HEAD_READ_CHUNK];
    let mut newlines = 0usize;
    let mut hit_eof = false;

    loop {
        let n = file.read(&mut chunk).await.map_err(|e| {
            evict_session(st, conn_id, &s);
            io_err(e)
        })?;
        if n == 0 {
            hit_eof = true;
            break;
        }
        let data = &chunk[..n];
        if data.contains(&0) {
            return Err("err.sftp.notText".into());
        }
        if buf.len() as u64 + n as u64 > TEXT_LIMIT {
            if newlines < target_lines {
                return Err("err.sftp.tooBig".into());
            }
            break;
        }
        newlines += data.iter().filter(|&&b| b == b'\n').count();
        buf.extend_from_slice(data);
        if newlines > target_lines {
            break;
        }
        if newlines == target_lines && buf.len() as u64 >= file_bytes {
            hit_eof = true;
            break;
        }
    }

    if hit_eof {
        let text = String::from_utf8(buf).map_err(|_| "err.sftp.notText".to_string())?;
        return Ok(slice_text_window(
            &text,
            None,
            offset_lines,
            max_lines,
            file_bytes,
        ));
    }

    // Truncate cleanly on the `target_lines`-th newline so we never split a multi-byte UTF-8 sequence.
    let mut seen = 0usize;
    let mut cut = buf.len();
    for (idx, &b) in buf.iter().enumerate() {
        if b == b'\n' {
            seen += 1;
            if seen == target_lines {
                cut = idx + 1;
                break;
            }
        }
    }
    buf.truncate(cut);
    let text = String::from_utf8(buf).map_err(|_| "err.sftp.notText".to_string())?;
    let mut out = String::new();
    let mut count = 0usize;
    for line in text.lines().skip(start_idx).take(max_lines) {
        if count > 0 {
            out.push('\n');
        }
        out.push_str(line);
        count += 1;
    }
    Ok(ReadTextWindow {
        content: out,
        total_lines: None,
        start_line: Some(start_idx + 1),
        returned_lines: count,
        truncated: true,
        file_bytes,
        eol: detect_eol(&text),
    })
}

pub(crate) async fn read_text_on(
    ssh: &SshState,
    st: &SftpState,
    conn_id: &str,
    path: &str,
) -> CmdResult<String> {
    let s = session(ssh, st, conn_id).await?;
    let buf = read_bytes_capped_session(st, conn_id, &s, path).await?;
    if buf.contains(&0) {
        return Err("err.sftp.notText".into());
    }
    String::from_utf8(buf).map_err(|_| "err.sftp.notText".to_string())
}

#[tauri::command]
pub async fn sftp_read_text(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
) -> CmdResult<String> {
    read_text_on(&ssh, &st, &conn_id, &path).await
}

/// Opening a pipe or a device can block the server's SFTP process, and every other file action with it.
pub(crate) fn refuse_special(meta: &FileAttributes) -> CmdResult<()> {
    if meta.permissions.is_some() && meta.file_type() == FileType::Other {
        return Err("err.fs.invalidPath".into());
    }
    Ok(())
}

async fn read_bytes_capped_session(
    st: &SftpState,
    conn_id: &str,
    s: &Arc<SftpSession>,
    path: &str,
) -> CmdResult<Vec<u8>> {
    let too_big = || "err.sftp.tooBig".to_string();
    let meta = s
        .metadata(path)
        .await
        .map_err(|e| session_err(st, conn_id, s, e))?;
    refuse_special(&meta)?;
    if meta.len() > TEXT_LIMIT {
        return Err(too_big());
    }
    let mut buf = Vec::with_capacity(meta.len().min(TEXT_LIMIT) as usize);
    let file = s
        .open(path)
        .await
        .map_err(|e| session_err(st, conn_id, s, e))?;
    file.take(TEXT_LIMIT + 1)
        .read_to_end(&mut buf)
        .await
        .map_err(|e| {
            evict_session(st, conn_id, s);
            io_err(e)
        })?;
    if buf.len() as u64 > TEXT_LIMIT {
        return Err(too_big());
    }
    Ok(buf)
}

async fn read_bytes_capped(s: &SftpSession, path: &str) -> CmdResult<Vec<u8>> {
    let too_big = || "err.sftp.tooBig".to_string();
    let meta = s.metadata(path).await.map_err(sftp_err)?;
    refuse_special(&meta)?;
    if meta.len() > TEXT_LIMIT {
        return Err(too_big());
    }
    let mut buf = Vec::with_capacity(meta.len().min(TEXT_LIMIT) as usize);
    let file = s.open(path).await.map_err(sftp_err)?;
    file.take(TEXT_LIMIT + 1)
        .read_to_end(&mut buf)
        .await
        .map_err(io_err)?;
    if buf.len() as u64 > TEXT_LIMIT {
        return Err(too_big());
    }
    Ok(buf)
}

pub(crate) async fn read_text(s: &SftpSession, path: &str) -> CmdResult<String> {
    let buf = read_bytes_capped(s, path).await?;
    String::from_utf8(buf).map_err(|_| "err.sftp.notText".to_string())
}

pub(crate) fn encode_base64(input: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.encode(input)
}

#[tauri::command]
pub async fn sftp_read_bytes(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
) -> CmdResult<String> {
    let s = session(&ssh, &st, &conn_id).await?;
    let buf = read_bytes_capped_session(&st, &conn_id, &s, &path).await?;
    Ok(encode_base64(&buf))
}

/// Paths passed to remote commands must be absolute: a path starting with "-" must not be read as a find/tar option
fn remote_abs(p: &str) -> bool {
    p.starts_with('/') && !p.contains(['\0', '\n', '\r'])
}

/// Longest command sent to a server: RFC 4253 only promises room for 32,768 bytes, and a server may end the connection
/// over a packet that is too big for it (OpenSSH does from 256 KiB).
const COMMAND_LIMIT: usize = 32_000;

fn wrap_command(cmd: &str) -> String {
    format!("sh -c {}", shell_quote(cmd))
}

async fn run_ssh_exec(
    ssh: &SshState,
    conn_id: &str,
    cmd: &str,
    timeout: Duration,
    max_stdout: usize,
) -> CmdResult<(Vec<u8>, Vec<u8>, Option<u32>)> {
    run_ssh_exec_with(ssh, conn_id, cmd, &[], timeout, max_stdout).await
}

/// `input` goes to the command's standard input, which is left open when there is none.
async fn run_ssh_exec_with(
    ssh: &SshState,
    conn_id: &str,
    cmd: &str,
    input: &[u8],
    timeout: Duration,
    max_stdout: usize,
) -> CmdResult<(Vec<u8>, Vec<u8>, Option<u32>)> {
    let wrapped = wrap_command(cmd);
    if wrapped.len() > COMMAND_LIMIT {
        return Err("err.sftp.commandTooLong".into());
    }
    let deadline = tokio::time::Instant::now() + timeout;
    let handle = ssh.handle(conn_id)?;
    let mut ch = tokio::time::timeout_at(deadline, handle.channel_open_session())
        .await
        .map_err(|_| "err.sftp.timeout".to_string())?
        .map_err(|e| crate::err!("err.ssh.channel", error = e))?;
    match tokio::time::timeout_at(deadline, ch.exec(true, wrapped)).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => {
            let _ = tokio::time::timeout(Duration::from_secs(5), ch.close()).await;
            return Err(crate::err!("err.sftp.error", error = e));
        }
        Err(_) => {
            let _ = tokio::time::timeout(Duration::from_secs(5), ch.close()).await;
            return Err("err.sftp.timeout".to_string());
        }
    }

    let mut writer = ch.make_writer();
    let feed = async {
        // A command that ends without reading everything reports why itself
        if writer.write_all(input).await.is_ok() {
            let _ = writer.shutdown().await;
        }
    };
    tokio::pin!(feed);
    let mut fed = input.is_empty();
    let res = tokio::time::timeout_at(deadline, async {
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let mut exit_code: Option<u32> = None;
        loop {
            let msg = tokio::select! {
                () = &mut feed, if !fed => {
                    fed = true;
                    continue;
                }
                msg = ch.wait() => msg,
            };
            let Some(msg) = msg else { break };
            match msg {
                ChannelMsg::Data { data } => {
                    let remain = max_stdout.saturating_sub(stdout.len());
                    if remain > 0 {
                        let take = remain.min(data.len());
                        stdout.extend_from_slice(&data[..take]);
                    }
                }
                ChannelMsg::ExtendedData { data, .. } if stderr.len() < 4096 => {
                    let remain = 4096 - stderr.len();
                    let take = remain.min(data.len());
                    stderr.extend_from_slice(&data[..take]);
                }
                ChannelMsg::ExitStatus { exit_status } => exit_code = Some(exit_status),
                ChannelMsg::Failure => {
                    return Err(crate::err!(
                        "err.sftp.error",
                        error = "the server refused to run the command"
                    ));
                }
                // exit-status arrives after EOF on most servers: read until the channel closes
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        Ok((stdout, stderr, exit_code))
    })
    .await;
    let _ = tokio::time::timeout(Duration::from_secs(5), ch.close()).await;
    res.map_err(|_| "err.sftp.timeout".to_string())?
}

fn check_exec_status(exit_code: Option<u32>, stderr: &[u8]) -> CmdResult<()> {
    match exit_code {
        Some(0) => Ok(()),
        Some(code) => {
            let detail = String::from_utf8_lossy(stderr).trim().to_string();
            let err = if detail.is_empty() {
                format!("exit {code}")
            } else {
                detail
            };
            Err(crate::err!("err.sftp.error", error = err))
        }
        None => Err(crate::err!(
            "err.sftp.error",
            error = "the command ended without an exit status"
        )),
    }
}

#[tauri::command]
pub async fn ssh_remote_find(
    ssh: State<'_, SshState>,
    conn_id: String,
    dir: String,
    query: String,
) -> CmdResult<RemoteFindResult> {
    let dir = dir.trim();
    let query = query.trim();
    if !remote_abs(dir) {
        return Err("err.fs.invalidPath".into());
    }
    if query.is_empty() || query.contains(['\0', '\n', '\r']) {
        return Err("err.fs.invalidPath".into());
    }
    let escaped_query: String = query
        .chars()
        .flat_map(|c| match c {
            '\\' | '*' | '?' | '[' | ']' => vec!['\\', c],
            _ => vec![c],
        })
        .collect();
    let pattern = format!("*{escaped_query}*");
    let cmd = format!(
        // -H: a folder opened through a link is searched, links inside it are not followed
        "find -H {} -maxdepth 5 -iname {} 2>/dev/null | head -n {}",
        shell_quote(dir),
        shell_quote(&pattern),
        REMOTE_FIND_LIMIT + 1
    );
    let (stdout, _, _) =
        run_ssh_exec(&ssh, &conn_id, &cmd, Duration::from_secs(20), 256 * 1024).await?;
    Ok(remote_find_result(&String::from_utf8_lossy(&stdout)))
}

/// A folder on a server without SFTP: its absolute path and the names in it.
#[derive(Serialize, Debug, PartialEq)]
pub struct ShellListing {
    dir: String,
    /// (name, is a folder)
    names: Vec<(String, bool)>,
}

/// What `cd <dir> && pwd && ls -1Ap` printed.
fn shell_listing(stdout: &str) -> CmdResult<ShellListing> {
    let mut lines = stdout.lines();
    let dir = lines.next().filter(|dir| remote_abs(dir));
    Ok(ShellListing {
        dir: dir.ok_or("err.fs.invalidPath")?.into(),
        names: lines
            .map(|line| match line.strip_suffix('/') {
                Some(name) => (name.into(), true),
                None => (line.into(), false),
            })
            .collect(),
    })
}

/// Lists a folder (`None`: the home folder) over the shell, for servers whose files are only reachable by SCP.
#[tauri::command]
pub async fn ssh_shell_list(
    ssh: State<'_, SshState>,
    conn_id: String,
    dir: Option<String>,
) -> CmdResult<ShellListing> {
    let cd = match &dir {
        Some(dir) if remote_abs(dir) => format!("cd {}", shell_quote(dir)),
        Some(_) => return Err("err.fs.invalidPath".into()),
        None => "cd".into(),
    };
    let cmd = format!("{cd} && pwd && ls -1Ap");
    let (out, stderr, code) = run_ssh_exec(
        &ssh,
        &conn_id,
        &cmd,
        Duration::from_secs(20),
        4 * 1024 * 1024,
    )
    .await?;
    check_exec_status(code, &stderr)?;
    shell_listing(&String::from_utf8_lossy(&out))
}

/// SHA-256 of a remote file and of a local one, for "Compare checksum" after a transfer.
#[derive(Serialize, Debug, PartialEq)]
pub struct ChecksumResult {
    pub remote: String,
    pub local: String,
}

#[tauri::command]
pub async fn ssh_checksum(
    ssh: State<'_, SshState>,
    conn_id: String,
    remote_path: String,
    local_path: String,
) -> CmdResult<ChecksumResult> {
    if !remote_abs(&remote_path) {
        return Err("err.fs.invalidPath".into());
    }
    let local = local_sha256(PathBuf::from(local_path));
    let q = shell_quote(&remote_path);
    // GNU/BusyBox coreutils first, then Perl's shasum (macOS, BSD); 127 when neither exists
    let cmd = format!(
        "test -f {q} || exit 1; if command -v sha256sum >/dev/null 2>&1; then sha256sum -- {q}; \
         elif command -v shasum >/dev/null 2>&1; then shasum -a 256 -- {q}; else exit 127; fi"
    );
    let remote = async {
        // Hashing reads the whole file on the server: allow minutes for large ones
        let (stdout, stderr, code) =
            run_ssh_exec(&ssh, &conn_id, &cmd, Duration::from_secs(900), 4096).await?;
        if code == Some(127) {
            return Err(crate::err!("err.fs.checksumUnsupported"));
        }
        check_exec_status(code, &stderr)?;
        parse_sha256_line(&String::from_utf8_lossy(&stdout))
            .ok_or_else(|| crate::err!("err.fs.checksumUnsupported"))
    };
    let (remote, local) = tokio::join!(remote, local);
    Ok(ChecksumResult {
        remote: remote?,
        local: local?,
    })
}

pub(crate) async fn local_sha256(path: PathBuf) -> CmdResult<String> {
    if !path.is_absolute() {
        return Err("err.fs.invalidPath".into());
    }
    use sha2::{Digest, Sha256};
    tokio::task::spawn_blocking(move || {
        use std::io::Read;
        if !std::fs::metadata(&path).map_err(io_err)?.is_file() {
            return Err("err.fs.invalidPath".into());
        }
        let mut file = std::fs::File::open(&path).map_err(io_err)?;
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; 1 << 20];
        loop {
            let n = file.read(&mut buf).map_err(io_err)?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        Ok(crate::s3::hex_lower(&hasher.finalize()))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The hash from a `sha256sum`/`shasum` line: GNU prefixes it with `\` when the name needed escaping.
pub(crate) fn parse_sha256_line(out: &str) -> Option<String> {
    let first = out.split_whitespace().next()?;
    let hash = first.strip_prefix('\\').unwrap_or(first);
    (hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| hash.to_ascii_lowercase())
}

const REMOTE_FIND_LIMIT: usize = 100;

#[derive(Serialize, Debug, PartialEq)]
pub struct RemoteFindResult {
    pub paths: Vec<String>,
    /// More matches exist than `paths` holds: one line past the limit is requested so the UI can say so.
    pub truncated: bool,
}

fn remote_find_result(stdout: &str) -> RemoteFindResult {
    let mut paths: Vec<String> = stdout
        .lines()
        // The rest of a name with a line break
        .filter(|l| l.starts_with('/'))
        .map(ToString::to_string)
        .collect();
    let truncated = paths.len() > REMOTE_FIND_LIMIT;
    paths.truncate(REMOTE_FIND_LIMIT);
    RemoteFindResult { paths, truncated }
}

/// Compressing or extracting a large folder takes long; a dead connection is noticed by the SSH keepalive before this.
const ARCHIVE_TIMEOUT: Duration = Duration::from_secs(60 * 60);

/// Exit status of `archive_command` for a tar that reads one name per line and a name that holds a line break.
const LINE_BREAK_STATUS: u32 = 93;

fn is_zip(archive_name: &str) -> bool {
    archive_name.to_ascii_lowercase().ends_with(".zip")
}

/// The names for the input of `archive_command`. The `./` keeps one that starts with "-" from being read as an option.
fn archive_names(names: &[String], zip: bool) -> CmdResult<Vec<u8>> {
    if zip && names.iter().any(|n| n.contains(['\n', '\r'])) {
        return Err(line_break_err(names));
    }
    let end = if zip { '\n' } else { '\0' };
    Ok(names
        .iter()
        .flat_map(|n| format!("./{n}{end}").into_bytes())
        .collect())
}

fn line_break_err(names: &[String]) -> String {
    let name = names.iter().find(|n| n.contains(['\n', '\r']));
    let name = name.map_or(String::new(), |n| n.replace(['\n', '\r'], " "));
    crate::err!("err.sftp.archiveLineBreak", name = name)
}

/// Writes the archive to `tmp` (see `ssh_remote_archive`) and moves it to its final name once it is complete.
/// `piped`: this many bytes of names come through the input (`archive_names`) instead of the command line.
fn archive_command(
    dir: &str,
    names: &[String],
    piped: Option<usize>,
    archive_name: &str,
    tmp: &str,
) -> String {
    let line_break = names.iter().any(|n| n.contains('\n'));
    let names: Vec<String> = names.iter().map(|n| shell_quote(n)).collect();
    let names = names.join(" ");
    let (list, tmp, dest) = (
        shell_quote(&join(dir, &format!("{tmp}.names"))),
        shell_quote(&join(dir, tmp)),
        shell_quote(&join(dir, archive_name)),
    );
    let dir = shell_quote(dir);
    let zip = is_zip(archive_name);
    let tar = format!("tar -c{}f {tmp} -C {dir}", tar_compress_flag(archive_name));
    let pack = match (zip, piped) {
        (true, None) => format!("cd {dir} && zip -rq {tmp} -- {names}"),
        (true, Some(_)) => format!("cd {dir} && zip -rq {tmp} -@ < {list}"),
        (false, None) => format!("{tar} -- {names}"),
        (false, Some(_)) => {
            // BusyBox tar has no --null, but takes each line as it is
            let lines = if line_break {
                format!("(exit {LINE_BREAK_STATUS})")
            } else {
                format!("tr '\\0' '\\n' < {list} | {tar} -T -")
            };
            format!(
                "if tar --null -cf /dev/null -T /dev/null 2>/dev/null; then {tar} --null -T {list}; else {lines}; fi"
            )
        }
    };
    // Stored first: a connection that breaks off ends the input like its real end does, and the archive would miss files
    let pack = match piped {
        Some(len) => format!(
            "cat > {list}; if [ \"$(wc -c < {list})\" -eq {len} ]; then {pack}; \
             else echo 'the list of names is incomplete' >&2; (exit 2); fi; rc=$?; rm -f {list}; (exit $rc)"
        ),
        None => pack,
    };
    // mv would move the archive into a folder of that name. tar's status 1 (a file changed while it was read) leaves a
    // complete archive: it is kept and the warning still reported.
    format!(
        "if [ -d {dest} ]; then echo 'a folder with this name exists' >&2; exit 1; fi; {pack}; rc=$?; \
         if [ $rc -le 1 ]; then mv -f {tmp} {dest} || rc=2; fi; \
         if [ $rc -gt 1 ]; then rm -f {tmp}; fi; exit $rc"
    )
}

#[tauri::command]
pub async fn ssh_remote_archive(
    ssh: State<'_, SshState>,
    conn_id: String,
    dir: String,
    names: Vec<String>,
    archive_name: String,
) -> CmdResult<()> {
    let dir = dir.trim();
    if !remote_abs(dir) {
        return Err("err.fs.invalidPath".into());
    }
    if names.is_empty() || !names.iter().all(|n| safe_name(n)) || !safe_name(&archive_name) {
        return Err("err.fs.invalidPath".into());
    }
    let tmp = format!(".xaxa-{}.part", Uuid::new_v4());
    let mut cmd = archive_command(dir, &names, None, &archive_name, &tmp);
    let mut input = Vec::new();
    if wrap_command(&cmd).len() > COMMAND_LIMIT {
        input = archive_names(&names, is_zip(&archive_name))?;
        cmd = archive_command(dir, &names, Some(input.len()), &archive_name, &tmp);
    }
    let (_, stderr, exit_code) =
        run_ssh_exec_with(&ssh, &conn_id, &cmd, &input, ARCHIVE_TIMEOUT, 16 * 1024).await?;
    if !input.is_empty() && exit_code == Some(LINE_BREAK_STATUS) {
        return Err(line_break_err(&names));
    }
    check_exec_status(exit_code, &stderr)
}

/// tar compression flag by archive extension (`.tar` uncompressed; unknown extension gzip).
fn tar_compress_flag(name: &str) -> &'static str {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".tar") {
        ""
    } else if lower.ends_with(".tar.xz") || lower.ends_with(".txz") {
        "J"
    } else if lower.ends_with(".tar.bz2") || lower.ends_with(".tbz2") {
        "j"
    } else {
        "z"
    }
}

#[tauri::command]
pub async fn ssh_remote_extract(
    ssh: State<'_, SshState>,
    conn_id: String,
    archive_path: String,
    dest_dir: String,
) -> CmdResult<()> {
    let archive_path = archive_path.trim();
    let dest_dir = dest_dir.trim();
    if !remote_abs(archive_path) || !remote_abs(dest_dir) {
        return Err("err.fs.invalidPath".into());
    }
    let lower = archive_path.to_ascii_lowercase();
    let quoted = shell_quote(archive_path);
    let zip = lower.ends_with(".zip");
    let (names_cmd, long_cmd, cmd) = if zip {
        (
            // `unzip -Z` is zipinfo mode: works where unzip is installed but the zipinfo link is not
            format!("unzip -Z1 {quoted}"),
            format!("unzip -Z {quoted}"),
            format!(
                "unzip -oq {} -d {}",
                shell_quote(archive_path),
                shell_quote(dest_dir)
            ),
        )
    } else if lower.ends_with(".tar")
        || lower.ends_with(".tar.gz")
        || lower.ends_with(".tgz")
        || lower.ends_with(".tar.bz2")
        || lower.ends_with(".tbz2")
        || lower.ends_with(".tar.xz")
        || lower.ends_with(".txz")
    {
        (
            format!("tar -tf {quoted}"),
            format!("tar -tvf {quoted}"),
            format!(
                "tar -xf {} -C {}",
                shell_quote(archive_path),
                shell_quote(dest_dir)
            ),
        )
    } else {
        return Err("err.sftp.unsupportedArchive".into());
    };
    // Zip Slip / tar path traversal guard; fails closed when the archive cannot be listed completely.
    // Each listing reads the whole archive, so both run at once.
    let (names, long) = tokio::try_join!(
        list_archive(&ssh, &conn_id, &names_cmd),
        list_archive(&ssh, &conn_id, &long_cmd)
    )?;
    check_archive_listing(&names, &long, zip)?;
    let (_, stderr, exit_code) =
        run_ssh_exec(&ssh, &conn_id, &cmd, ARCHIVE_TIMEOUT, 16 * 1024).await?;
    check_exec_status(exit_code, &stderr)
}

const ARCHIVE_LIST_MAX: usize = 64 * 1024 * 1024;

/// Runs an archive listing command; a failed (e.g. missing unzip) or cut-off listing is an error.
async fn list_archive(ssh: &SshState, conn_id: &str, cmd: &str) -> CmdResult<String> {
    let (out, stderr, code) =
        run_ssh_exec(ssh, conn_id, cmd, ARCHIVE_TIMEOUT, ARCHIVE_LIST_MAX).await?;
    check_exec_status(code, &stderr)?;
    if out.len() >= ARCHIVE_LIST_MAX {
        return Err(crate::err!(
            "err.sftp.error",
            error = "archive listing too large"
        ));
    }
    Ok(String::from_utf8_lossy(&out).into_owned())
}

/// GNU tar without a UTF-8 locale prints each byte of a non-ASCII character as `\` and three octal digits (0200 or
/// higher). Only such a backslash is no path separator; after ".." it could still be one on a Windows server.
fn mask_escaped_bytes(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    let mut rest = path;
    while let Some(c) = rest.chars().next() {
        if let [b'\\', b'2' | b'3', b'0'..=b'7', b'0'..=b'7', ..] = rest.as_bytes()
            && !out.ends_with("..")
        {
            out.push('?');
            rest = &rest[4..];
        } else {
            out.push(c);
            rest = &rest[c.len_utf8()..];
        }
    }
    out
}

/// `names`: one entry per line (`zipinfo -1` / `tar -tf`); `long`: the verbose listing (`zipinfo` / `tar -tvf`).
/// Refuses what could be written outside the destination: absolute entries, `..` components, links that lead out and
/// entries below a link. A listing that cannot be read for sure is refused too.
fn check_archive_listing(names: &str, long: &str, zip: bool) -> CmdResult<()> {
    let refuse = |entry: &str| Err(crate::err!("err.sftp.archiveUnsafe", entry = entry));
    let leads_out = |path: &str| {
        let path = if zip {
            path.into()
        } else {
            mask_escaped_bytes(path)
        };
        path.starts_with(['/', '\\'])
            || path.get(1..3) == Some(":\\")
            || path.split(['/', '\\']).any(|seg| seg == "..")
    };
    let names: Vec<&str> = names.lines().collect();
    if let Some(entry) = names.iter().find(|name| leads_out(name.trim())) {
        return refuse(entry);
    }
    if zip {
        // zipinfo does not show where a link points.
        return match long.lines().find(|line| line.starts_with('l')) {
            Some(line) => refuse(line.rsplit(' ').next().unwrap_or(line)),
            None => Ok(()),
        };
    }
    let clean = |path: &str| {
        let parts = path.split('/').filter(|seg| !matches!(*seg, "" | "."));
        parts.map(String::from).collect::<Vec<_>>()
    };
    let (mut links, mut hard) = (HashSet::new(), Vec::new());
    let mut count = 0;
    // Both listings come in the archive's order, which tells a target from a name that contains " -> ".
    for (line, name) in long.lines().zip(&names) {
        count += 1;
        let target = |arrow: &str| {
            line.split_once(&format!(" {name}{arrow}"))
                .map(|(_, target)| target)
        };
        if line.starts_with('l') {
            let Some(target) = target(" -> ") else {
                return refuse(name);
            };
            let path = clean(name);
            // Steps up may only come first: after a folder name they could start from where another link leads.
            let up = target.split('/').take_while(|seg| *seg == "..").count();
            let rest = target.split('/').skip(up).collect::<Vec<_>>().join("/");
            if (up == 0 && target.starts_with('/')) || leads_out(&rest) || up >= path.len() {
                return refuse(name);
            }
            links.insert(path);
        } else if let Some(target) = target(" link to ").or_else(|| target(" -> ")) {
            if leads_out(target) {
                return refuse(name);
            }
            hard.push((*name, clean(target)));
        } else if !line.ends_with(name) {
            return refuse(name);
        }
    }
    if count != names.len() || long.lines().count() != count {
        return refuse("?");
    }
    // A second name of a link would lead somewhere else from its own folder.
    if let Some((name, _)) = hard.iter().find(|(_, target)| links.contains(target)) {
        return refuse(name);
    }
    if links.is_empty() {
        return Ok(());
    }
    match names.iter().find(|name| {
        let path = clean(name);
        (1..path.len()).any(|n| links.contains(&path[..n]))
    }) {
        Some(name) => refuse(name),
        None => Ok(()),
    }
}

/// The path without symlinks. For a file that does not exist yet its folder is resolved.
pub(crate) async fn real_path_on(
    ssh: &SshState,
    st: &SftpState,
    conn_id: &str,
    path: &str,
) -> CmdResult<String> {
    let s = session(ssh, st, conn_id).await?;
    match s.canonicalize(path).await {
        Err(SftpError::Status(e)) if e.status_code == StatusCode::NoSuchFile => {}
        other => return other.map_err(|e| session_err(st, conn_id, &s, e)),
    }
    let (dir, name) = path.rsplit_once('/').unwrap_or(("", path));
    let dir = s
        .canonicalize(if dir.is_empty() { "/" } else { dir })
        .await
        .map_err(|e| session_err(st, conn_id, &s, e))?;
    Ok(join(&dir, name))
}

/// What a text write may replace.
#[derive(Clone, Copy)]
pub(crate) enum Replaces<'a> {
    Anything,
    /// Nothing: a file that exists by then is a conflict.
    Nothing,
    /// Only a file that still holds this text.
    Text(&'a str),
}

pub(crate) async fn write_text_on(
    ssh: &SshState,
    st: &SftpState,
    conn_id: &str,
    path: &str,
    content: &str,
    replaces: Replaces<'_>,
) -> CmdResult<()> {
    if content.len() as u64 > TEXT_LIMIT {
        return Err("err.sftp.tooBig".into());
    }
    let s = session(ssh, st, conn_id).await?;
    let res = async {
        match replaces {
            Replaces::Text(baseline) => {
                let (target, _) = write_target(&s, path, false).await?;
                write_reviewed_text(&s, path, &target, baseline, content).await
            }
            Replaces::Anything => write_file(&s, path.to_owned(), content.as_bytes()).await,
            Replaces::Nothing => {
                write_via_temp(&s, path, &mut content.as_bytes(), None, None, true).await
            }
        }
    }
    .await;
    res.inspect_err(|e| {
        if !matches!(
            e.split_once('|').map(|(k, _)| k).unwrap_or(e.as_str()),
            "err.fs.targetIsDir"
                | "err.fs.denied"
                | "err.fs.notFound"
                | "err.editor.conflict"
                | "err.editor.dirNotWritable"
        ) {
            evict_session(st, conn_id, &s);
        }
    })
}

#[tauri::command]
pub async fn sftp_write_text(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    path: String,
    content: String,
    expected_baseline: Option<String>,
) -> CmdResult<()> {
    write_text_on(
        &ssh,
        &st,
        &conn_id,
        &path,
        &content,
        expected_baseline
            .as_deref()
            .map_or(Replaces::Anything, Replaces::Text),
    )
    .await
}

fn validate_sudo_write_input(path: &str, content: &str) -> CmdResult<()> {
    if path.is_empty() || path.contains(['\0', '\r', '\n']) {
        return Err("err.fs.invalidPath".into());
    }
    if content.len() as u64 > TEXT_LIMIT {
        return Err("err.sftp.tooBig".into());
    }
    Ok(())
}

/// The sudo save, run as `sh -c SCRIPT sh <target> <content bytes>` with stdin = one password line (empty without a
/// password) followed by the content. One line, so any login shell (csh, fish) passes it to `sh` intact.
/// - The content is staged in a private temp file and its size checked first: a dropped or slow connection never
///   reaches the target, and no `sudo` ever reads stdin that holds content.
/// - `sudo -n` is tried first: with NOPASSWD or a cached ticket the password is not sent at all (a `sudo -S` that does
///   not prompt would pass it on to the file).
/// - The password is checked with `sudo -S -v` fed only that line, so a wrong one costs one attempt (pam_faillock)
///   instead of content lines being read as more attempts.
/// - Without tickets (timestamp_timeout=0) the second `sudo -n` fails too; only then is the verified password piped
///   ahead of the content into `sudo -k -S tee`. `-k` makes it prompt even if a ticket now applies: without a terminal
///   sudo keys tickets by parent process, and bash runs the `$(...)` sudo from a subshell, so the ticket `-v` made for
///   the shell is missed there but would be found here, and `tee` would write the password into the file.
///
/// `tee` rewrites the existing file, so its owner, mode and links are kept. `printf` is a shell builtin: the password
/// does not appear in the process list.
const SUDO_WRITE_SCRIPT: &str = concat!(
    "export LC_ALL=C; f=$1; t=$(mktemp) || exit 1; ",
    "trap 'rm -f \"$t\"' EXIT; trap 'exit 1' HUP INT TERM; ",
    "IFS= read -r pw || exit 1; cat > \"$t\" || exit 1; n=$(wc -c < \"$t\"); ",
    "[ $n -eq \"$2\" ] || { echo \"content incomplete: $n of $2 bytes\" >&2; exit 1; }; ",
    "try() { err=$(sudo -n tee -- \"$f\" < \"$t\" 2>&1 >/dev/null) && exit 0; ",
    "case $err in *\"password is required\"*) ;; *) printf '%s\\n' \"$err\" >&2; exit 1 ;; esac; }; ",
    "try; [ -n \"$pw\" ] || { printf '%s\\n' \"$err\" >&2; exit 1; }; ",
    "printf '%s\\n' \"$pw\" | sudo -S -p '' -v || exit 1; try; ",
    "{ printf '%s\\n' \"$pw\"; cat \"$t\"; } | sudo -k -S -p '' tee -- \"$f\" >/dev/null",
);

fn build_sudo_write_command(path: &str, len: usize) -> String {
    format!(
        "sh -c {} sh {} {len}",
        shell_quote(SUDO_WRITE_SCRIPT),
        shell_quote(path)
    )
}

fn sanitize_stderr(stderr: &[u8]) -> String {
    let raw = String::from_utf8_lossy(stderr);
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.len() > 512 {
        let mut end = 512;
        while !collapsed.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}...", &collapsed[..end])
    } else {
        collapsed
    }
}

fn is_sudo_auth_error(stderr_lower: &str) -> bool {
    [
        "password is required",
        "sorry, try again",
        "incorrect password",
        "authentication failure",
        "no tty present",
        "no askpass program",
        "not in the sudoers",
        "not allowed to execute",
    ]
    .iter()
    .any(|needle| stderr_lower.contains(needle))
}

fn classify_sudo_write_result(exit_code: Option<u32>, stderr: &[u8]) -> CmdResult<()> {
    if exit_code == Some(0) {
        return Ok(());
    }
    let detail = sanitize_stderr(stderr);
    let lower = detail.to_ascii_lowercase();
    if is_sudo_auth_error(&lower) {
        return Err("err.sftp.sudoAuth".into());
    }
    let err = if detail.is_empty() {
        match exit_code {
            Some(code) => format!("exit {code}"),
            None => "sudo write failed".to_string(),
        }
    } else {
        detail
    };
    Err(crate::err!("err.sftp.write", error = err))
}

#[tauri::command]
pub async fn sftp_write_text_sudo(
    ssh: State<'_, SshState>,
    conn_id: String,
    path: String,
    content: String,
    password: Option<String>,
) -> CmdResult<()> {
    let password = password.map(Zeroizing::new);
    validate_sudo_write_input(&path, &content)?;
    let pw = password.as_deref().filter(|p| !p.is_empty());
    if let Some(p) = pw
        && p.contains(['\0', '\r', '\n'])
    {
        return Err("err.sftp.sudoAuth".into());
    }

    let wrapped = build_sudo_write_command(&path, content.len());

    // Per step, not for the whole save: a large file over a slow link may take longer, and an interrupted upload
    // only loses the remote temp file (see SUDO_WRITE_SCRIPT).
    const SUDO_STEP_TIMEOUT: Duration = Duration::from_secs(30);
    const WRITE_CHUNK: usize = 32 * 1024;
    fn step<F: Future>(op: F) -> tokio::time::Timeout<F> {
        tokio::time::timeout(SUDO_STEP_TIMEOUT, op)
    }

    let handle = ssh.handle(&conn_id)?;
    let mut ch = step(handle.channel_open_session())
        .await
        .map_err(|_| "err.sftp.timeout".to_string())?
        .map_err(|e| crate::err!("err.ssh.channel", error = e))?;
    match step(ch.exec(true, wrapped)).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => {
            let _ = tokio::time::timeout(Duration::from_secs(5), ch.close()).await;
            return Err(crate::err!("err.sftp.write", error = e));
        }
        Err(_) => {
            let _ = tokio::time::timeout(Duration::from_secs(5), ch.close()).await;
            return Err("err.sftp.timeout".to_string());
        }
    }

    let res: Result<CmdResult<()>, tokio::time::error::Elapsed> = async {
        let mut write_err: Option<String> = None;
        let pw_line = Zeroizing::new(format!("{}\n", pw.map_or("", |p| p.as_str())));
        if let Err(e) = step(ch.data(pw_line.as_bytes())).await? {
            write_err = Some(e.to_string());
        }
        if write_err.is_none() {
            for chunk in content.as_bytes().chunks(WRITE_CHUNK) {
                if let Err(e) = step(ch.data(chunk)).await? {
                    write_err = Some(e.to_string());
                    break;
                }
            }
        }
        let _ = step(ch.eof()).await?;

        let mut stderr = Vec::new();
        let mut exit_code: Option<u32> = None;
        while let Some(msg) = step(ch.wait()).await? {
            match msg {
                ChannelMsg::ExtendedData { data, .. } if stderr.len() < 4096 => {
                    let remain = 4096 - stderr.len();
                    let take = remain.min(data.len());
                    stderr.extend_from_slice(&data[..take]);
                }
                ChannelMsg::ExitStatus { exit_status } => exit_code = Some(exit_status),
                ChannelMsg::Failure => {
                    return Ok(Err(crate::err!(
                        "err.sftp.write",
                        error = "channel failure"
                    )));
                }
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        if exit_code.is_none()
            && stderr.is_empty()
            && let Some(err) = write_err
        {
            return Ok(Err(crate::err!("err.sftp.write", error = err)));
        }
        Ok(classify_sudo_write_result(exit_code, &stderr))
    }
    .await;
    let _ = tokio::time::timeout(Duration::from_secs(5), ch.close()).await;
    res.map_err(|_| "err.sftp.timeout".to_string())?
}

pub(crate) async fn write_file(s: &SftpSession, path: String, data: &[u8]) -> CmdResult<()> {
    write_via_temp(s, &path, &mut &data[..], None, None, false).await
}

/// Streams at most `limit` bytes to `path`. With a baseline (a canonical path), the target must still hold it right
/// before the final rename, otherwise nothing is replaced and the error is `err.editor.conflict`.
pub(crate) async fn write_stream<R: AsyncRead + Unpin>(
    s: &SftpSession,
    path: &str,
    src: &mut R,
    limit: u64,
    baseline: Option<Baseline<'_>>,
) -> CmdResult<()> {
    write_via_temp(
        s,
        path,
        src,
        baseline.map(|b| (path, b)),
        Some(limit),
        false,
    )
    .await
}

pub(crate) async fn write_reviewed_text(
    s: &SftpSession,
    path: &str,
    target: &str,
    baseline: &str,
    draft: &str,
) -> CmdResult<()> {
    write_via_temp(
        s,
        path,
        &mut draft.as_bytes(),
        Some((target, Baseline::Text(baseline))),
        None,
        false,
    )
    .await
}

/// What a write's target must still hold right before it is replaced.
#[derive(Clone, Copy, Debug)]
pub(crate) enum Baseline<'a> {
    /// The exact text (built-in editor, review save, external edit of a text file within the version limit)
    Text(&'a str),
    /// Size and FNV-1a hash of the bytes (external edit of a binary or large file)
    Hash { len: u64, hash: u64 },
}

pub(crate) const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;

pub(crate) fn fnv(mut hash: u64, bytes: &[u8]) -> u64 {
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// Size and FNV-1a hash of a remote file; at most `cap + 1` bytes are read (a bigger file differs anyway).
pub(crate) async fn fingerprint(s: &SftpSession, path: &str, cap: u64) -> CmdResult<(u64, u64)> {
    refuse_special(&s.metadata(path).await.map_err(sftp_err)?)?;
    let mut file = s
        .open(path)
        .await
        .map_err(sftp_err)?
        .take(cap.saturating_add(1));
    let (mut len, mut hash) = (0u64, FNV_OFFSET);
    let mut buf = vec![0; 64 * 1024];
    loop {
        let n = file.read(&mut buf).await.map_err(io_err)?;
        if n == 0 {
            return Ok((len, hash));
        }
        hash = fnv(hash, &buf[..n]);
        len += n as u64;
    }
}

/// Whether `target` still holds the baseline. A text baseline is not held by a file that is no longer text or too big.
async fn holds(s: &SftpSession, target: &str, baseline: Baseline<'_>) -> CmdResult<bool> {
    match baseline {
        Baseline::Text(text) => match read_text(s, target).await {
            Ok(now) => Ok(now == text),
            Err(e) if e == "err.sftp.notText" || e == "err.sftp.tooBig" => Ok(false),
            Err(e) => Err(e),
        },
        Baseline::Hash { len, hash } => Ok(fingerprint(s, target, len).await? == (len, hash)),
    }
}

#[derive(Clone, Copy, Default)]
struct TargetMeta {
    existed: bool,
    perms: Option<u32>,
    uid: Option<u32>,
    gid: Option<u32>,
}

/// Write target: the file a symlink points to, plus permissions and owner if it exists (folders are rejected).
/// Only a NoSuchFile error counts as "new file"; permission/timeout errors are not swallowed.
async fn write_target(
    s: &SftpSession,
    path: &str,
    folder: bool,
) -> CmdResult<(String, TargetMeta)> {
    // In a folder transfer, links leading out of the target tree are not followed.
    let attrs = if folder {
        s.symlink_metadata(path).await
    } else {
        s.metadata(path).await
    };
    match attrs {
        Ok(m) if folder && m.is_symlink() => Err(SPECIAL_ENTRY.into()),
        // Moving over a folder, the backup step would rename the folder to a hidden name.
        Ok(m) if m.is_dir() => Err(crate::err!("err.fs.targetIsDir", path = path)),
        Ok(m) => Ok((
            if folder {
                path.to_owned()
            } else {
                s.canonicalize(path).await.map_err(sftp_err)?
            },
            TargetMeta {
                existed: true,
                perms: m.permissions.map(|p| p & 0o7777),
                uid: m.uid,
                gid: m.gid,
            },
        )),
        Err(SftpError::Status(st)) if st.status_code == StatusCode::NoSuchFile => {
            // Do not write a plain file in place of a broken symlink.
            if !folder && s.symlink_metadata(path).await.is_ok_and(|m| m.is_symlink()) {
                return Err("err.fs.notFound".into());
            }
            Ok((path.to_string(), TargetMeta::default()))
        }
        Err(e) => Err(sftp_err(e)),
    }
}

/// Local file permission bits (masked with 0o777 on Unix; None on Windows).
fn local_file_perms(meta: &std::fs::Metadata) -> Option<u32> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        Some(meta.permissions().mode() & 0o777)
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        None
    }
}

/// Applies the remote file's permission bits to the downloaded local file (Unix).
pub(crate) fn apply_local_perms(file: &std::fs::File, perms: Option<u32>) {
    #[cfg(unix)]
    if let Some(mode) = perms {
        use std::os::unix::fs::PermissionsExt;
        let _ = file.set_permissions(std::fs::Permissions::from_mode(mode & 0o777));
    }
    #[cfg(not(unix))]
    {
        let _ = (file, perms);
    }
}

/// When resuming, it counts as "the same file" if mtime matches as well as size.
fn same_mtime(local_secs: Option<u32>, remote_secs: Option<u32>) -> bool {
    match (local_secs, remote_secs) {
        (Some(a), Some(b)) => a.abs_diff(b) <= 2,
        _ => false,
    }
}

/// The `<prefix><name><suffix>` path in the target's folder. The name is shortened so the file name stays within
/// 255 bytes (NAME_MAX): a long target name would otherwise make the temp file fail with "name too long".
pub(crate) fn sibling(target: &str, prefix: &str, suffix: &str) -> String {
    let (dir, name) = target.rsplit_once('/').unwrap_or(("", target));
    let mut end = name
        .len()
        .min(255usize.saturating_sub(prefix.len() + suffix.len()));
    while !name.is_char_boundary(end) {
        end -= 1;
    }
    let file = format!("{prefix}{}{suffix}", &name[..end]);
    if target.contains('/') {
        join(if dir.is_empty() { "/" } else { dir }, &file)
    } else {
        file
    }
}

/// Writes the file under a temp name in the same folder, then moves it over the target: an interrupted write (error, cancel, disconnect)
/// does not corrupt the existing file. For a symlink, the file it points to is updated; existing permissions are kept.
async fn write_via_temp<R: AsyncRead + Unpin>(
    s: &SftpSession,
    path: &str,
    src: &mut R,
    expected: Option<(&str, Baseline<'_>)>,
    limit: Option<u64>,
    create_only: bool,
) -> CmdResult<()> {
    let (target, meta) = write_target(s, path, false).await?;
    if create_only && meta.existed {
        return Err("err.editor.conflict".into());
    }
    if expected.is_some_and(|(original_target, _)| original_target != target) {
        return Err("err.editor.conflict".into());
    }
    let tmp = sibling(
        &target,
        ".",
        &format!(
            ".xaxa-{}.tmp",
            &uuid::Uuid::new_v4().simple().to_string()[..8]
        ),
    );

    let attrs = FileAttributes {
        permissions: meta.perms,
        ..Default::default()
    };
    let tmp_open = s
        .open_with_flags_and_attributes(
            tmp.as_str(),
            OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
            attrs.clone(),
        )
        .await;

    let mut f = match tmp_open {
        Ok(f) => f,
        // The folder is not writable, so the target can't be replaced atomically. Writing it in place is refused: a
        // disconnect mid-write would leave it truncated or half old, half new.
        Err(SftpError::Status(st))
            if meta.existed && st.status_code == StatusCode::PermissionDenied =>
        {
            return Err("err.editor.dirNotWritable".into());
        }
        Err(e) => return Err(sftp_err(e)),
    };

    let result = async {
        // Copy without flushing between reads: tokio::io::copy flushes the SFTP writer whenever the source returns
        // Pending with an empty buffer, which would send an fsync@openssh.com mid-file on a slow source.
        let mut buf = vec![0u8; CHUNK];
        let mut total = 0u64;
        loop {
            let n = src.read(&mut buf).await.map_err(io_err)?;
            if n == 0 {
                break;
            }
            total += n as u64;
            if limit.is_some_and(|limit| total > limit) {
                return Err("err.editor.tooBig".into());
            }
            f.write_all(&buf[..n]).await.map_err(io_err)?;
        }
        // fsync@openssh.com once before the temp file replaces the target; no-op without the extension.
        f.flush().await.map_err(io_err)?;
        f.shutdown().await.map_err(io_err)?;
        if meta.perms.is_some() {
            // umask may have narrowed the permissions; the write must not fail on servers without SETSTAT (Windows/FAT).
            let _ = s.set_metadata(tmp.as_str(), attrs).await;
        }
        keep_owner(s, &tmp, &meta).await;
        // Checked right before the rename: a change made while the temp file was written is not overwritten
        if let Some((_, baseline)) = expected
            && (s.canonicalize(path).await.map_err(sftp_err)? != target
                || !holds(s, &target, baseline).await?)
        {
            return Err("err.editor.conflict".into());
        }
        if create_only {
            create(s, &tmp, &target).await
        } else {
            replace(s, &tmp, &target).await
        }
    }
    .await;
    if result.is_err() {
        let _ = f.shutdown().await;
        let _ = s.remove_file(tmp.as_str()).await;
    }
    result
}

/// Gives the temp file the owner of the file it replaces. Only root may change the user; a member of the group may
/// still keep that, so a file of another user stays readable for the service it belongs to. Best effort.
async fn keep_owner(s: &SftpSession, tmp: &str, meta: &TargetMeta) {
    let owner = |uid, gid| FileAttributes {
        uid,
        gid,
        ..Default::default()
    };
    if (meta.uid.is_none() && meta.gid.is_none())
        || s.set_metadata(tmp, owner(meta.uid, meta.gid)).await.is_ok()
    {
        return;
    }
    if meta.gid.is_some()
        && let Ok(own) = s.metadata(tmp).await
        && own.uid.is_some()
    {
        let _ = s.set_metadata(tmp, owner(own.uid, meta.gid)).await;
    }
}

/// Moves the temp file to a name that must still be free. SFTPv3 rename refuses an existing target; the check before it
/// covers servers whose rename overwrites.
async fn create(s: &SftpSession, tmp: &str, target: &str) -> CmdResult<()> {
    let taken = async || s.symlink_metadata(target).await.is_ok();
    if taken().await {
        return Err("err.editor.conflict".into());
    }
    match s.rename(tmp, target).await {
        Err(_) if taken().await => Err("err.editor.conflict".into()),
        moved => moved.map_err(sftp_err),
    }
}

async fn replace(s: &SftpSession, tmp: &str, target: &str) -> CmdResult<()> {
    if s.posix_rename(tmp, target).await.map_err(sftp_err)? || s.rename(tmp, target).await.is_ok() {
        return Ok(());
    }
    // SFTPv3 rename cannot overwrite: the original is backed up and restored on failure.
    let backup = format!("{tmp}.orig");
    s.rename(target, backup.as_str()).await.map_err(sftp_err)?;
    if let Err(e) = s.rename(tmp, target).await {
        if s.rename(backup.as_str(), target).await.is_err() {
            // The original survives only under the backup name: tell the user where.
            return Err(crate::err!(
                "err.sftp.replaceFailed",
                backup = backup,
                error = sftp_err(e)
            ));
        }
        return Err(sftp_err(e));
    }
    let _ = s.remove_file(backup).await;
    Ok(())
}

/// Sets the part's permissions, owner and time in one SETSTAT (one round trip per file instead of three); if the server
/// rejects the combined request, each attribute is tried separately as before. None of them fails the transfer (Windows/FAT servers).
async fn set_part_attrs(s: &SftpSession, part: &str, meta: &TargetMeta, mtime: Option<u32>) {
    let all = FileAttributes {
        permissions: meta.perms,
        uid: meta.uid,
        gid: meta.gid,
        atime: mtime,
        mtime,
        ..Default::default()
    };
    if all.permissions.is_none() && all.uid.is_none() && all.gid.is_none() && mtime.is_none() {
        return;
    }
    if s.set_metadata(part, all).await.is_ok() {
        return;
    }
    if meta.perms.is_some() {
        let attrs = FileAttributes {
            permissions: meta.perms,
            ..Default::default()
        };
        let _ = s.set_metadata(part, attrs).await;
    }
    keep_owner(s, part, meta).await;
    if mtime.is_some() {
        let attrs = FileAttributes {
            atime: mtime,
            mtime,
            ..Default::default()
        };
        let _ = s.set_metadata(part, attrs).await;
    }
}

// ---------- transfers ----------

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct TransferProgress<'a> {
    transfer_id: &'a str,
    done: u64,
    total: u64,
    current: &'a str,
    /// What is already there is being compared with the source; nothing is transferred yet.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    checking: bool,
}

pub(crate) fn emit_progress<R: Runtime>(
    app: &AppHandle<R>,
    transfer_id: &str,
    done: u64,
    total: u64,
    current: &str,
) {
    crate::drag_out::progressed();
    let _ = app.emit(
        "transfer-progress",
        TransferProgress {
            transfer_id,
            done,
            total,
            current,
            checking: false,
        },
    );
}

/// Number of files found while scanning a folder (total size not known yet).
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ScanProgress<'a> {
    transfer_id: &'a str,
    files: usize,
    /// Only on the final event: the first planned remote paths, for the transfer details.
    #[serde(skip_serializing_if = "Option::is_none")]
    paths: Option<Vec<&'a str>>,
    /// Files the conflict rule leaves out.
    #[serde(skip_serializing_if = "Option::is_none")]
    skipped: Option<usize>,
}

/// Paths sent for a folder transfer's details (the frontend keeps them in memory).
const PLANNED_PATHS: usize = 100;

/// Final file count of a folder transfer with its first remote paths, sent once planning is done.
/// Files found so far while a folder is scanned.
pub(crate) fn emit_scanned(app: &AppHandle, transfer_id: &str, files: usize) {
    let p = ScanProgress {
        transfer_id,
        files,
        paths: None,
        skipped: None,
    };
    let _ = app.emit("transfer-scan", p);
}

pub(crate) fn emit_planned<'a>(
    app: &AppHandle,
    transfer_id: &str,
    files: usize,
    skipped: usize,
    paths: impl Iterator<Item = &'a str>,
) {
    let paths = Some(paths.take(PLANNED_PATHS).collect());
    let _ = app.emit(
        "transfer-scan",
        ScanProgress {
            transfer_id,
            files,
            paths,
            skipped: (skipped > 0).then_some(skipped),
        },
    );
}

/// Rule applied when a folder transfer finds a same-named file at the target (an "ask" answer also ends up here).
#[derive(Deserialize, Clone, Copy, Default, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum FolderPolicy {
    #[default]
    Overwrite,
    Skip,
    Newer,
    /// Overwrite only when both sizes are known and differ.
    Size,
    /// Overwrite when the sizes differ or the source is strictly newer.
    #[serde(rename = "sizeOrNewer")]
    SizeOrNewer,
}

impl FolderPolicy {
    /// `src`: (modification time, size). `dst`: None if the target does not exist, else its (modification time, size).
    /// An unknown time or size never counts as newer or different. true: the file is transferred.
    pub(crate) fn writes<T: PartialOrd>(
        self,
        src: (Option<T>, Option<u64>),
        dst: Option<(Option<T>, Option<u64>)>,
    ) -> bool {
        let Some(dst) = dst else {
            return true;
        };
        let newer = matches!((src.0, dst.0), (Some(s), Some(d)) if s > d);
        let differs = matches!((src.1, dst.1), (Some(s), Some(d)) if s != d);
        match self {
            Self::Overwrite => true,
            Self::Skip => false,
            Self::Newer => newer,
            Self::Size => differs,
            Self::SizeOrNewer => differs || newer,
        }
    }
}

/// Progress and stop flag of one transfer, shared by the tasks that carry its files.
#[derive(Clone)]
pub(crate) struct Progress {
    app: AppHandle,
    id: Arc<str>,
    state: Arc<AtomicU8>,
    up: bool,
    pub(crate) total: u64,
    done: Arc<AtomicU64>,
    last: Arc<Mutex<Instant>>,
}

impl Progress {
    fn new(app: &AppHandle, id: &str, state: Arc<AtomicU8>, up: bool) -> Self {
        Self {
            app: app.clone(),
            id: id.into(),
            state,
            up,
            total: 0,
            done: Arc::default(),
            last: Arc::new(Mutex::new(Instant::now())),
        }
    }

    fn sftp(&self) -> &SftpState {
        self.app.state::<SftpState>().inner()
    }

    pub(crate) fn limit(&self) -> &Limiter {
        if self.up {
            &self.sftp().up_limit
        } else {
            &self.sftp().down_limit
        }
    }

    pub(crate) fn emit(&self, current: &str) {
        let done = self.done.load(Ordering::Relaxed);
        emit_progress(&self.app, &self.id, done, self.total, current);
    }

    /// Whether the next event is due (at most one per 100 ms).
    fn due(&self) -> bool {
        let mut last = self.last.lock().unwrap();
        let due = last.elapsed() >= Duration::from_millis(100);
        if due {
            *last = Instant::now();
        }
        due
    }

    fn scanned(&self, files: usize) {
        if self.due() {
            emit_scanned(&self.app, &self.id, files);
        }
    }

    /// `there`: bytes of the current file that are being checked, shown as already transferred.
    fn checking(&self, current: &str, there: u64) {
        if self.due() {
            let _ = self.app.emit(
                "transfer-progress",
                TransferProgress {
                    transfer_id: &self.id,
                    done: self.done.load(Ordering::Relaxed) + there,
                    total: self.total,
                    current,
                    checking: true,
                },
            );
        }
    }

    pub(crate) fn state(&self) -> &AtomicU8 {
        &self.state
    }

    fn check(&self) -> CmdResult<()> {
        check_state(&self.state)
    }

    /// Whether `e` stopped a file only because another one failed (see `run_files`).
    fn stopped_by_another(&self, e: &str) -> bool {
        e == PAUSED && self.state.load(Ordering::Relaxed) == FAILED
    }

    pub(crate) fn add(&self, n: u64, current: &str) -> CmdResult<()> {
        self.done.fetch_add(n, Ordering::Relaxed);
        if self.due() {
            self.emit(current);
        }
        self.check()
    }
}

fn file_mtime_secs(meta: &std::fs::Metadata) -> Option<u32> {
    meta.modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| u32::try_from(d.as_secs()).ok())
}

fn apply_local_mtime(file: &std::fs::File, mtime: Option<u32>) {
    if let Some(secs) = mtime {
        let _ = file.set_modified(UNIX_EPOCH + Duration::from_secs(u64::from(secs)));
    }
}

pub(crate) fn check_state(state: &AtomicU8) -> CmdResult<()> {
    match state.load(Ordering::Relaxed) {
        RUN => Ok(()),
        CANCEL => Err(CANCELLED.into()),
        _ => Err(PAUSED.into()),
    }
}

/// Copies the rest of `src` to `dst`, at the speed limit. `buf`: size of one read.
async fn pump<R, W>(
    src: &mut R,
    dst: &mut W,
    prog: &Progress,
    current: &str,
    buf: usize,
) -> CmdResult<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut buf = vec![0u8; buf];
    loop {
        prog.check()?;
        let want = prog.limit().chunk().min(buf.len());
        let n = src.read(&mut buf[..want]).await.map_err(io_err)?;
        if n == 0 {
            return Ok(());
        }
        prog.limit().take(n, &prog.state).await?;
        dst.write_all(&buf[..n]).await.map_err(io_err)?;
        prog.add(n as u64, current)?;
    }
}

/// Read size for a file: no zeroed 1 MiB buffer per small file (noticeable with thousands of files).
fn read_size(size: u64) -> usize {
    size.clamp(8 * 1024, CHUNK as u64) as usize
}

/// Transfer plan: folders to create, (source, target, size) files and the (path, error) of skipped entries.
#[derive(Default)]
struct Plan<S, D> {
    dirs: Vec<D>,
    files: Vec<(S, D, u64)>,
    links: Vec<(String, D)>,
    skipped: Vec<(String, String)>,
    /// Files the conflict rule leaves out.
    by_rule: usize,
}

impl<S, D> Plan<S, D> {
    fn total(&self) -> u64 {
        self.files.iter().map(|f| f.2).sum()
    }
}

pub(crate) fn require_absolute(p: &str) -> CmdResult<PathBuf> {
    let p = PathBuf::from(p);
    if p.is_absolute() {
        Ok(p)
    } else {
        Err("err.fs.localAbsolute".into())
    }
}

/// Runs an SFTP transfer under the registry. Once it is paused or cancelled it has `STOP_GRACE` to stop by itself; its
/// parts are recorded while they are written, so dropping it after that loses none.
async fn run_transfer<F, Fut>(st: &SftpState, id: &str, conns: &[&str], f: F) -> CmdResult<()>
where
    F: FnOnce(Arc<AtomicU8>) -> Fut,
    Fut: Future<Output = CmdResult<()>>,
{
    run_registered(st, id, conns, |state| async move {
        let transfer = f(state.clone());
        tokio::select! {
            biased;
            r = transfer => r,
            () = async {
                while !matches!(state.load(Ordering::Relaxed), CANCEL | PAUSE) {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
                tokio::time::sleep(STOP_GRACE).await;
            } => check_state(&state),
        }
    })
    .await
}

/// Registers the transfer with its state flag, runs it and removes the entry.
async fn run_registered<F, Fut>(st: &SftpState, id: &str, conns: &[&str], f: F) -> CmdResult<()>
where
    F: FnOnce(Arc<AtomicU8>) -> Fut,
    Fut: Future<Output = CmdResult<()>>,
{
    let state = Arc::new(AtomicU8::new(RUN));
    {
        use std::collections::hash_map::Entry;
        let mut transfers = st.transfers.lock().unwrap();
        match transfers.entry(id.to_string()) {
            Entry::Vacant(slot) => {
                slot.insert((state.clone(), conns.iter().map(|c| c.to_string()).collect()))
            }
            Entry::Occupied(_) => return Err(crate::err!("err.sftp.error", error = id)),
        };
    }
    // Removed on drop too: a dropped transfer future must not leave its id taken (the next start would be refused).
    struct Registered<'a>(&'a SftpState, &'a str);
    impl Drop for Registered<'_> {
        fn drop(&mut self) {
            self.0.transfers.lock().unwrap().remove(self.1);
        }
    }
    let _registered = Registered(st, id);
    f(state).await
}

/// Runs a transfer without pause/resume support (S3, WebDAV) under the shared registry. Cancel drops the future, so a
/// stalled request stops too and the command returns `err.sftp.cancelled`; pause is ignored and the transfer goes on.
pub(crate) async fn run_cancellable(
    st: &SftpState,
    id: &str,
    transfer: impl Future<Output = CmdResult<()>>,
) -> CmdResult<()> {
    run_registered(st, id, &[], |state| async move {
        tokio::select! {
            r = transfer => r,
            () = async {
                // Polled in short slices like the speed limiter's waits.
                while state.load(Ordering::Relaxed) != CANCEL {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
            } => Err(CANCELLED.into()),
        }
    })
    .await
}

/// Lists the download source: a folder is walked level by level, a single file becomes a one-entry plan.
/// Returns the plan and whether the source is a folder.
#[allow(clippy::too_many_arguments)]
async fn plan_download(
    s: &Arc<SftpSession>,
    st: &SftpState,
    conn: &str,
    prog: &Progress,
    remote_path: &str,
    local: &Path,
    policy: Option<FolderPolicy>,
    preserve_links: bool,
    width: usize,
) -> CmdResult<(Plan<String, PathBuf>, bool)> {
    // A selected item that is a symlink is followed; links inside folders are skipped and reported.
    let mut plan: Plan<String, PathBuf> = Plan::default();
    if preserve_links
        && s.symlink_metadata(remote_path)
            .await
            .map_err(sftp_err)?
            .file_type()
            == FileType::Symlink
    {
        plan.links.push((
            s.read_link(remote_path).await.map_err(sftp_err)?,
            local.to_path_buf(),
        ));
        return Ok((plan, false));
    }
    let meta = s
        .metadata(remote_path)
        .await
        .map_err(|e| session_err(st, conn, s, e))?;
    if meta.is_dir() {
        let mut level = vec![(remote_path.to_string(), local.to_path_buf())];
        let mut touched = 0usize;
        while !level.is_empty() {
            prog.check()?;
            // The folders of one level are listed in parallel, then entries reported as folders are checked with lstat.
            let listed = run_bounded(
                width.min(FOLDER_WORKERS),
                level
                    .drain(..)
                    .map(|(rdir, ldir)| {
                        let (s, state) = (s.clone(), prog.state.clone());
                        async move {
                            check_state(&state)?;
                            let entries = s.read_dir(rdir.as_str()).await;
                            CmdResult::Ok((rdir, ldir, entries))
                        }
                    })
                    .collect(),
            )
            .await?;
            let (mut dirs, mut files) = (Vec::new(), Vec::new());
            for (rdir, ldir, entries) in listed {
                // A subfolder that cannot be listed is skipped (and not created locally); the selected folder aborts.
                let entries = match entries.map_err(|e| session_err(st, conn, s, e)) {
                    Err(e) if rdir != remote_path && skippable(&e) => {
                        plan.skipped.push((rdir, e));
                        continue;
                    }
                    entries => entries?,
                };
                plan.dirs.push(ldir.clone());
                let mut seen_lower = std::collections::HashSet::<String>::new();
                for e in entries {
                    touched += 1;
                    if touched > MAX_RECURSIVE_ENTRIES {
                        return Err(too_many());
                    }
                    let name = e.file_name();
                    let rp = join(&rdir, &name);
                    // A non-UTF-8 or platform-invalid name, or (on case-insensitive Windows/macOS file systems) a second
                    // clashing name that would overwrite the first, skips only that entry.
                    if name.contains('\u{fffd}')
                        || !safe_name(&name)
                        || (cfg!(any(target_os = "windows", target_os = "macos"))
                            && !seen_lower.insert(name.to_lowercase()))
                    {
                        plan.skipped
                            .push((rp, crate::err!("err.fs.unsafeName", name = name)));
                        continue;
                    }
                    let lp = ldir.join(&name);
                    match e.file_type() {
                        ft if ft.is_dir() => dirs.push((rp, lp, e.metadata())),
                        FileType::File => files.push((rp, lp, e.metadata())),
                        FileType::Symlink if preserve_links => {
                            match s.read_link(rp.clone()).await {
                                Ok(target) => plan.links.push((target, lp)),
                                Err(e) => {
                                    let e = sftp_err(e);
                                    if skippable(&e) {
                                        plan.skipped.push((rp, e));
                                    } else {
                                        return Err(e);
                                    }
                                }
                            }
                        }
                        _ => plan.skipped.push((rp, SPECIAL_ENTRY.into())),
                    }
                }
            }
            let typed = run_bounded(
                width,
                dirs.into_iter()
                    .map(|(rp, lp, attrs)| {
                        let s = s.clone();
                        async move {
                            let ft = real_type(&s, &rp, FileType::Dir).await;
                            CmdResult::Ok((rp, lp, attrs, ft))
                        }
                    })
                    .collect(),
            )
            .await?;
            for (rp, lp, attrs, ft) in typed {
                match ft.map_err(sftp_err) {
                    Err(e) if skippable(&e) => plan.skipped.push((rp, e)),
                    Err(e) => return Err(e),
                    Ok(FileType::Dir) => level.push((rp, lp)),
                    Ok(FileType::File) => files.push((rp, lp, attrs)),
                    Ok(_) => plan.skipped.push((rp, SPECIAL_ENTRY.into())),
                }
            }
            for (rp, lp, attrs) in files {
                if let Some(p) = policy.filter(|p| *p != FolderPolicy::Overwrite) {
                    let dst = tokio::fs::metadata(&lp).await.ok();
                    if !p.writes(
                        (attrs.mtime, attrs.size),
                        dst.map(|m| (file_mtime_secs(&m), Some(m.len()))),
                    ) {
                        plan.by_rule += 1;
                        continue;
                    }
                }
                plan.files.push((rp, lp, attrs.len()))
            }
            prog.scanned(plan.files.len());
        }
    } else if meta.file_type() == FileType::Other && meta.permissions.is_some() {
        // Reading a FIFO/socket/device can block forever.
        return Err("err.fs.invalidPath".into());
    } else {
        plan.files
            .push((remote_path.to_string(), local.to_path_buf(), meta.len()));
    }
    Ok((plan, meta.is_dir()))
}

/// Runs one task per file, at most `width` at once. In a `folder` transfer per-entry errors go to `skipped` under the
/// job's name; after another error nothing new starts and the running files stop like on a pause; only the
/// parts of larger ones are kept.
async fn run_files<F>(
    prog: &Progress,
    width: usize,
    mut jobs: impl Iterator<Item = (String, F)>,
    folder: bool,
    skipped: &mut Vec<(String, String)>,
) -> CmdResult<()>
where
    F: Future<Output = CmdResult<()>> + Send + 'static,
{
    let mut set = tokio::task::JoinSet::new();
    let mut names = HashMap::new();
    let mut first_err = None;
    loop {
        while first_err.is_none()
            && set.len() < width
            && let Some((name, job)) = jobs.next()
        {
            names.insert(set.spawn(job).id(), name);
        }
        let Some(done) = set.join_next_with_id().await else {
            return first_err.map_or(Ok(()), Err);
        };
        let (task, r) = match done {
            Ok(done) => done,
            Err(e) => (e.id(), Err(crate::err!("err.sftp.error", error = e))),
        };
        let name = names.remove(&task);
        match r {
            Err(e) if folder && skippable(&e) => skipped.extend(name.map(|n| (n, e))),
            Err(e) if first_err.is_none() => {
                first_err = Some(e);
                let relaxed = Ordering::Relaxed;
                let _ = prog.state.compare_exchange(RUN, FAILED, relaxed, relaxed);
            }
            _ => {}
        }
    }
}

/// The first bytes of `a` and `b` that are the same, up to `len`, judged by their last `window` bytes: what lies before
/// is not read. 0 if that end does not match well enough to trust it.
async fn matching_prefix<A, B>(
    a: &mut A,
    b: &mut B,
    len: u64,
    window: u64,
    prog: &Progress,
    current: &str,
) -> CmdResult<u64>
where
    A: AsyncRead + AsyncSeek + Unpin,
    B: AsyncRead + AsyncSeek + Unpin,
{
    /// A difference right at the start of the window says nothing good about the bytes before it.
    const TRUST: u64 = 64 * 1024;
    let start = len.saturating_sub(window);
    a.seek(SeekFrom::Start(start)).await.map_err(io_err)?;
    b.seek(SeekFrom::Start(start)).await.map_err(io_err)?;
    let mut buf_a = vec![0; read_size(len - start)];
    let mut buf_b = buf_a.clone();
    let mut at = start;
    // One side is the server, whichever way the transfer goes, so the download limit applies.
    let limit = &prog.sftp().down_limit;
    while at < len {
        prog.check()?;
        prog.checking(current, len);
        let n = (len - at).min(limit.chunk().min(buf_a.len()) as u64) as usize;
        limit.take(n, &prog.state).await?;
        let read = tokio::try_join!(a.read_exact(&mut buf_a[..n]), b.read_exact(&mut buf_b[..n]));
        match read {
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(0),
            r => r.map_err(io_err)?,
        };
        if let Some(i) = buf_a[..n].iter().zip(&buf_b[..n]).position(|(a, b)| a != b) {
            let same = at + i as u64;
            return Ok(if start == 0 || same - start >= TRUST {
                same
            } else {
                0
            });
        }
        at += n as u64;
    }
    Ok(len)
}

/// Whether a file at the target that no transfer of this app left is the beginning of the source: written after the
/// source last changed (an older version of it is not a partial copy), with the same beginning and end.
async fn is_partial_copy<A, B>(
    target: (&mut A, u64, Option<u32>),
    source: (&mut B, u64, Option<u32>),
    prog: &Progress,
    current: &str,
) -> CmdResult<bool>
where
    A: AsyncRead + AsyncSeek + Unpin,
    B: AsyncRead + AsyncSeek + Unpin,
{
    let ((a, len, a_mtime), (b, size, b_mtime)) = (target, source);
    let newer = matches!((a_mtime, b_mtime), (Some(a), Some(b)) if a >= b);
    if !newer || len == 0 || len >= size {
        return Ok(false);
    }
    let head = len.min(CHUNK as u64);
    Ok(
        matching_prefix(a, b, head, head, prog, current).await? == head
            && matching_prefix(a, b, len, CHECK_TAIL, prog, current).await? == len,
    )
}

/// Downloads one file through a part that is renamed over the target. `save`: the part is noted on disk at once (a small
/// file is not worth a write each).
#[allow(clippy::too_many_arguments)]
async fn download_file(
    prog: Progress,
    s: Arc<SftpSession>,
    rp: String,
    lp: PathBuf,
    size: u64,
    resume: bool,
    folder: bool,
    save: bool,
) -> CmdResult<()> {
    let st = prog.sftp();
    let key = part_key(&prog.id, &lp.to_string_lossy());
    // FTP parts (with a size) are left to FTP.
    let saved = st.take_part(
        &prog.id,
        resume,
        |p| matches!(p, Part::Local { target, path, src_size: None, .. } if *target == lp && path.is_file()),
    );
    let record = |path: &Path, src_mtime| {
        let part = Part::Local {
            target: lp.clone(),
            path: path.to_path_buf(),
            src_mtime,
            src_size: None,
        };
        st.record_part(&key, part, save);
    };
    let local = tokio::fs::symlink_metadata(&lp).await.ok();
    // Found only by the final rename otherwise, which would end a folder transfer instead of skipping the file.
    if local.as_ref().is_some_and(|m| m.is_dir()) {
        return Err(crate::err!("err.fs.targetIsDir", path = lp.display()));
    }
    let local = local.filter(|m| resume && m.is_file());
    let (part, saved_mtime) = match saved {
        Some(Part::Local {
            path, src_mtime, ..
        }) => {
            record(&path, src_mtime);
            (path, Some(src_mtime))
        }
        _ => {
            if let Some(m) = local.as_ref().filter(|m| m.len() == size)
                && same_mtime(
                    file_mtime_secs(m),
                    s.metadata(rp.as_str()).await.ok().and_then(|m| m.mtime),
                )
                && let Ok(mut src) = s.open(rp.as_str()).await
                && let Ok(mut old) = tokio::fs::File::open(&lp).await
                && matching_prefix(&mut old, &mut src, size, CHECK_DONE, &prog, &rp).await? == size
            {
                return prog.add(size, &rp);
            }
            let name = format!(".xaxa-{}.part", Uuid::new_v4());
            (lp.with_file_name(name), None)
        }
    };
    crate::drag_out::writing(&lp, &part);
    // Whether the part is this transfer's, and whether what it holds can be continued
    let (mut owned, mut valid) = (saved_mtime.is_some(), true);
    let r: CmdResult<()> = async {
        // Asked together to save a round trip per file
        let (src, meta) = tokio::join!(s.open(rp.as_str()), s.metadata(rp.as_str()));
        let (mut src, meta) = (src.map_err(sftp_err)?, meta.ok());
        let mtime = meta.as_ref().and_then(|m| m.mtime);
        let mut offset = 0;
        let mut dst = if let Some(saved_mtime) = saved_mtime {
            let there = tokio::fs::symlink_metadata(&part).await.map_err(io_err)?;
            if !there.is_file() {
                return Err("err.fs.invalidPath".into());
            }
            let mut dst = tokio::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&part)
                .await
                .map_err(io_err)?;
            if resume && there.len() <= size && same_mtime(saved_mtime, mtime) {
                offset = matching_prefix(&mut dst, &mut src, there.len(), CHECK_TAIL, &prog, &rp)
                    .await?;
            }
            dst.set_len(offset).await.map_err(io_err)?;
            dst.seek(SeekFrom::Start(offset)).await.map_err(io_err)?;
            dst
        } else {
            let mut dst = create_part(&part).await.map_err(entry_io_err)?;
            owned = true;
            record(&part, mtime);
            if let Some(m) = &local
                && let Ok(mut old) = tokio::fs::File::open(&lp).await
                && is_partial_copy(
                    (&mut old, m.len(), file_mtime_secs(m)),
                    (&mut src, size, mtime),
                    &prog,
                    &rp,
                )
                .await?
            {
                // The file at the target stays as it is until the part replaces it.
                old.seek(SeekFrom::Start(0)).await.map_err(io_err)?;
                offset = tokio::io::copy(&mut old.take(m.len()), &mut dst)
                    .await
                    .map_err(io_err)?;
            }
            dst
        };
        if saved_mtime.is_some_and(|saved| saved != mtime) {
            record(&part, mtime);
        }
        src.seek(SeekFrom::Start(offset)).await.map_err(io_err)?;
        let copy = async {
            prog.add(offset, &rp)?;
            // A small file ends at its size: reading on for the EOF costs another round trip and a full pipeline of reads.
            // A size of 0 is also what /proc reports for files with content.
            let rest = meta
                .as_ref()
                .and_then(|m| m.size)
                .filter(|n| (1..=FOLDER_SMALL_MAX).contains(n))
                .map_or(u64::MAX, |n| n.saturating_sub(offset));
            let mut src = (&mut src).take(rest);
            pump(&mut src, &mut dst, &prog, &rp, read_size(size)).await
        }
        .await;
        // Also after a pause: the part must not be used before its pending writes are done.
        let written = dst.shutdown().await;
        valid = written.is_ok()
            && !copy
                .as_ref()
                .is_err_and(|e| e.starts_with("err.fs.diskFull"));
        copy?;
        written.map_err(io_err)?;
        prog.check()?;
        dst.sync_all().await.map_err(io_err)?;
        let dst = dst.into_std().await;
        apply_local_perms(&dst, meta.as_ref().and_then(|m| m.permissions));
        apply_local_mtime(&dst, mtime);
        drop(dst);
        tokio::fs::rename(&part, &lp).await.map_err(entry_io_err)?;
        crate::drag_out::progressed();
        Ok(())
    }
    .await;
    match &r {
        Ok(()) => st.forget_part(&key, save),
        // A file of a folder that cannot be read or written is skipped; its part is of no use. Neither is that of a small
        // file another one's error stopped: it is quickly sent again.
        Err(e)
            if owned
                && (e == CANCELLED
                    || !valid
                    || (folder && skippable(e))
                    || (!save && prog.stopped_by_another(e))) =>
        {
            let _ = tokio::fs::remove_file(&part).await;
            st.forget_part(&key, save);
        }
        Err(_) => {}
    }
    r
}

/// Splits a transfer's files by the way they are carried: small ones, mid-size ones and big ones (see `FOLDER_WORKERS`,
/// `FOLDER_MID_MAX`). A small file with a kept part goes with the mid-size ones, which continue it.
type Files<S, D> = Vec<(S, D, u64)>;
fn by_size<S: Clone, D: Clone>(
    files: &[(S, D, u64)],
    has_part: impl Fn(&D) -> bool,
) -> (Files<S, D>, Files<S, D>, Files<S, D>) {
    let (mut small, mut mid, mut big) = (Vec::new(), Vec::new(), Vec::new());
    for file in files {
        let group = if file.2 > FOLDER_MID_MAX {
            &mut big
        } else if file.2 > FOLDER_SMALL_MAX || files.len() == 1 || has_part(&file.1) {
            &mut mid
        } else {
            &mut small
        };
        group.push(file.clone());
    }
    (small, mid, big)
}

/// Deletes the parts a finished transfer still has, for files that are no longer part of it.
async fn drop_stale_parts(ssh: &SshState, st: &SftpState, id: &str) {
    let stale: Vec<Part> = {
        let mut parts = st.parts.lock().unwrap();
        parts
            .extract_if(|key, _| part_owner(key) == Some(id))
            .map(|(_, p)| p)
            .collect()
    };
    if !stale.is_empty() {
        st.persist_parts();
    }
    for part in stale {
        cleanup_part(ssh, st, part).await;
    }
}

/// Creates the local folders of a download plan; a subfolder that cannot be created is skipped with its files.
async fn create_local_dirs(plan: &mut Plan<String, PathBuf>, local: &Path) -> CmdResult<()> {
    // Folders come parent first. An existing symlink is never followed (it could lead outside the target folder),
    // so create_dir_all can only create the missing parents of the selected target.
    // A subfolder that cannot be created (no access) is skipped together with its contents.
    let mut failed: Vec<&PathBuf> = Vec::new();
    for d in &plan.dirs {
        if failed.iter().any(|f| d.starts_with(f)) {
            continue;
        }
        match tokio::fs::symlink_metadata(d).await {
            Ok(m) if m.is_dir() => {}
            Ok(_) => {
                let e = crate::err!("err.ftp.targetNotDir", path = d.display());
                if d == local {
                    return Err(e);
                }
                plan.skipped.push((d.display().to_string(), e));
                failed.push(d);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                match tokio::fs::create_dir_all(d).await.map_err(entry_io_err) {
                    Err(e) if *d != local && skippable(&e) => {
                        plan.skipped.push((d.display().to_string(), e));
                        failed.push(d);
                    }
                    r => r?,
                }
            }
            // An unsearchable parent (no execute permission) is skipped like a folder that can't be created
            Err(e) => match entry_io_err(e) {
                e if *d != local && skippable(&e) => {
                    plan.skipped.push((d.display().to_string(), e));
                    failed.push(d);
                }
                e => return Err(e),
            },
        }
    }
    plan.links
        .retain(|(_, lp)| !failed.iter().any(|f| lp.starts_with(f)));
    plan.files
        .retain(|(_, lp, _)| !failed.iter().any(|f| lp.starts_with(f)));
    Ok(())
}

// Tauri command: dependencies are injected as State, arguments come from the UI.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn sftp_download(
    app: AppHandle,
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    remote_path: String,
    local_path: String,
    transfer_id: String,
    resume: bool,
    policy: Option<FolderPolicy>,
    preserve_links: Option<bool>,
) -> CmdResult<()> {
    let preserve_links = preserve_links.unwrap_or(false);
    let local = require_absolute(&local_path)?;
    if let Some(name) = local.file_name().and_then(|n| n.to_str()) {
        // On Unix, a single file download keeps an original name that contains a backslash.
        // Renamed targets and Windows follow the common rules.
        let original =
            cfg!(unix) && remote_path.rsplit('/').next() == Some(name) && remote_name_ok(name);
        if !original && !safe_name(name) {
            return Err(crate::err!("err.fs.unsafeName", name = local.display()));
        }
    }

    // The cancel flag is registered before planning so a cancel during a large folder listing is not lost.
    let id = transfer_id.as_str();
    let st = st.inner();
    let conn = conn_id.as_str();
    let r = run_transfer(st, id, &[conn], |state| async {
        let mut prog = Progress::new(&app, id, state, false);
        let s = match session(&ssh, st, conn).await {
            Ok(s) => s,
            Err(e) if !preserve_links && e.starts_with("err.sftp.subsystem") => {
                return crate::scp::download(&ssh, conn, &remote_path, &local, &mut prog).await;
            }
            Err(e) => return Err(e),
        };
        let width = meta_width(&ssh, conn);
        let (mut plan, folder) = plan_download(
            &s,
            st,
            conn,
            &prog,
            &remote_path,
            &local,
            policy,
            preserve_links,
            width,
        )
        .await?;
        create_local_dirs(&mut plan, &local).await?;
        prog.total = plan.total();
        if folder {
            emit_planned(
                &app,
                id,
                plan.files.len(),
                plan.by_rule,
                plan.files.iter().map(|f| f.0.as_str()),
            );
        }
        let kept: HashSet<PathBuf> = {
            let parts = st.parts.lock().unwrap();
            parts
                .values()
                .filter_map(|p| match p {
                    Part::Local { target, .. } => Some(target.clone()),
                    Part::Remote { .. } => None,
                })
                .collect()
        };
        // The order the files of a drag to Explorer are listed in, which reads them one after another (dropListing).
        plan.files.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        let (small, mid, big) = by_size(&plan.files, |lp| kept.contains(lp));
        // Lazy: 100,000 small files would hold hundreds of MB of tasks that have not started.
        let jobs = |s: &Arc<SftpSession>, files: Files<String, PathBuf>, save| {
            let (prog, s) = (prog.clone(), s.clone());
            files.into_iter().map(move |(rp, lp, size)| {
                let (prog, s) = (prog.clone(), s.clone());
                (
                    rp.clone(),
                    download_file(prog, s, rp, lp, size, resume, folder, save),
                )
            })
        };
        let skipped = &mut plan.skipped;
        run_files(
            &prog,
            FOLDER_WORKERS.min(width),
            jobs(&s, small, false),
            folder,
            skipped,
        )
        .await?;
        let large = !(mid.is_empty() && big.is_empty());
        let _wide = large.then(|| ssh.wide_window(conn));
        // Large downloads take their own channel if another download already fills the main one.
        let slot = if prog.total > FOLDER_SMALL_MAX && large {
            Some(download_session(&ssh, st, conn, &s).await)
        } else {
            None
        };
        let s = slot.as_ref().map_or(&s, |d| &d.s);
        run_files(
            &prog,
            MID_WORKERS.min(width),
            jobs(s, mid, true),
            folder,
            skipped,
        )
        .await?;
        run_files(&prog, 1, jobs(s, big, true), folder, skipped).await?;
        drop_stale_parts(&ssh, st, id).await;
        for (target, dst) in &plan.links {
            prog.check()?;
            if let Err(e) = crate::fs_local::create_link(target, dst) {
                plan.skipped
                    .push((dst.display().to_string(), crate::fs_local::link_err(e)));
            }
        }
        prog.emit(plan.files.last().map_or("", |f| f.0.as_str()));
        skipped_result(&plan.skipped, &[&remote_path, &local.display().to_string()])
    })
    .await;
    if r.is_err() {
        st.persist_parts();
    }
    evict_if_dead(st, conn, &r).await;
    r
}

// Tauri command: dependencies are injected as State, arguments come from the UI.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn sftp_upload(
    app: AppHandle,
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    conn_id: String,
    local_path: String,
    remote_path: String,
    transfer_id: String,
    resume: bool,
    policy: Option<FolderPolicy>,
    preserve_links: Option<bool>,
) -> CmdResult<()> {
    let preserve_links = preserve_links.unwrap_or(false);
    let local = require_absolute(&local_path)?;

    let id = transfer_id.as_str();
    let st = st.inner();
    let conn = conn_id.as_str();
    let r = run_transfer(st, id, &[conn], |state| async {
        let mut prog = Progress::new(&app, id, state, true);
        let s = match session(&ssh, st, conn).await {
            Ok(s) => s,
            Err(e) if !preserve_links && e.starts_with("err.sftp.subsystem") => {
                return crate::scp::upload(&ssh, conn, &local, &remote_path, &mut prog).await;
            }
            Err(e) => return Err(e),
        };
        let mut plan: Plan<PathBuf, String> = Plan::default();
        let meta = if preserve_links {
            tokio::fs::symlink_metadata(&local).await
        } else {
            tokio::fs::metadata(&local).await
        }
        .map_err(io_err)?;
        if meta.is_symlink() {
            match local_link(&local).await {
                Ok(target) => plan.links.push((target, remote_path.clone())),
                Err(err) if skippable(&err) || err == "err.fs.notUtf8" => {
                    plan.skipped.push((local.display().to_string(), err))
                }
                Err(err) => return Err(err),
            }
        } else if meta.is_dir() {
            let mut stack = vec![(local.clone(), remote_path.clone())];
            let policy = policy.filter(|p| *p != FolderPolicy::Overwrite);
            let mut touched = 0usize;
            while let Some((ldir, rdir)) = stack.pop() {
                prog.check()?;
                let read: CmdResult<_> = async {
                    // The target folder is read with one listing (no stat round trip per file); empty only if missing:
                    // any other error must not turn skip/newer into a silent overwrite.
                    let existing: HashMap<String, (Option<u32>, Option<u64>)> = match policy {
                        Some(_) => match s.read_dir(rdir.as_str()).await {
                            Ok(rd) => rd
                                .into_iter()
                                .map(|e| (e.file_name(), (e.metadata().mtime, e.metadata().size)))
                                .collect(),
                            Err(SftpError::Status(e))
                                if e.status_code == StatusCode::NoSuchFile =>
                            {
                                HashMap::new()
                            }
                            Err(e) => return Err(session_err(st, conn, &s, e)),
                        },
                        None => HashMap::new(),
                    };
                    let rd = tokio::fs::read_dir(&ldir).await.map_err(entry_io_err)?;
                    Ok((existing, rd))
                }
                .await;
                // A subfolder that cannot be read on either side is skipped; the selected folder aborts.
                let (existing, mut rd) = match read {
                    Err(e) if ldir != local && skippable(&e) => {
                        plan.skipped.push((ldir.display().to_string(), e));
                        continue;
                    }
                    read => read?,
                };
                plan.dirs.push(rdir.clone());
                while let Some(e) = rd.next_entry().await.map_err(io_err)? {
                    touched += 1;
                    if touched > MAX_RECURSIVE_ENTRIES {
                        return Err(too_many());
                    }
                    // A non-UTF-8 name, or an entry that vanished meanwhile, skips only that entry.
                    let Ok(name) = e.file_name().into_string() else {
                        plan.skipped
                            .push((e.path().display().to_string(), "err.fs.notUtf8".into()));
                        continue;
                    };
                    // file_type does not follow symlinks; links are skipped.
                    let ft = match e.file_type().await.map_err(entry_io_err) {
                        Err(err) if skippable(&err) => {
                            plan.skipped.push((e.path().display().to_string(), err));
                            continue;
                        }
                        ft => ft?,
                    };
                    if ft.is_dir() {
                        stack.push((e.path(), join(&rdir, &name)));
                    } else if ft.is_file() {
                        let m = match e.metadata().await.map_err(entry_io_err) {
                            Err(err) if skippable(&err) => {
                                plan.skipped.push((e.path().display().to_string(), err));
                                continue;
                            }
                            m => m?,
                        };
                        if let Some(p) = policy
                            && !p.writes(
                                (file_mtime_secs(&m), Some(m.len())),
                                existing.get(&name).copied(),
                            )
                        {
                            plan.by_rule += 1;
                            continue;
                        }
                        plan.files.push((e.path(), join(&rdir, &name), m.len()));
                    } else if preserve_links && ft.is_symlink() {
                        match local_link(&e.path()).await {
                            Ok(target) => plan.links.push((target, join(&rdir, &name))),
                            Err(err) if skippable(&err) || err == "err.fs.notUtf8" => {
                                plan.skipped.push((e.path().display().to_string(), err))
                            }
                            Err(err) => return Err(err),
                        }
                    } else {
                        plan.skipped
                            .push((e.path().display().to_string(), SPECIAL_ENTRY.into()));
                    }
                }
                prog.scanned(plan.files.len());
            }
        } else if !meta.is_file() {
            // Reading a FIFO/socket/device can block forever.
            return Err("err.fs.invalidPath".into());
        } else {
            plan.files
                .push((local.clone(), remote_path.clone(), meta.len()));
        }
        let folder = meta.is_dir();
        let created =
            create_remote_dirs(&s, &mut plan, &prog.state, meta_width(&ssh, conn)).await?;
        prog.total = plan.total();
        if folder {
            emit_planned(
                &app,
                id,
                plan.files.len(),
                plan.by_rule,
                plan.files.iter().map(|f| f.1.as_str()),
            );
        }
        let last = plan.files.last().map_or(String::new(), |f| f.1.clone());
        let files = plan
            .files
            .into_iter()
            .map(|(lp, rp, size)| (Source::Local(lp), rp, size))
            .collect();
        let skipped = &mut plan.skipped;
        put_files(
            &ssh, conn, &s, &prog, files, &created, None, resume, folder, skipped,
        )
        .await?;
        remote_links(&s, &plan.links, &prog, skipped).await?;
        prog.emit(&last);
        skipped_result(&plan.skipped, &[&local.display().to_string(), &remote_path])
    })
    .await;
    if r.is_err() {
        st.persist_parts();
    }
    evict_if_dead(st, conn, &r).await;
    r
}

trait ReadSeek: AsyncRead + AsyncSeek + Unpin + Send {}
impl<T: AsyncRead + AsyncSeek + Unpin + Send> ReadSeek for T {}

/// Source of a file written to a server: a local file (upload) or a file on a server (remote copy).
#[derive(Clone)]
enum Source {
    Local(PathBuf),
    Remote(Arc<SftpSession>, String),
}

impl Source {
    fn name(&self) -> String {
        match self {
            Self::Local(p) => p.display().to_string(),
            Self::Remote(_, p) => p.clone(),
        }
    }

    async fn open(&self) -> CmdResult<Box<dyn ReadSeek>> {
        Ok(match self {
            Self::Local(p) => Box::new(tokio::fs::File::open(p).await.map_err(entry_io_err)?),
            Self::Remote(s, p) => Box::new(s.open(p.as_str()).await.map_err(sftp_err)?),
        })
    }

    /// Modification time and permission bits (None if unknown).
    async fn meta(&self) -> (Option<u32>, Option<u32>) {
        match self {
            Self::Local(p) => {
                let m = tokio::fs::metadata(p).await.ok();
                (
                    m.as_ref().and_then(file_mtime_secs),
                    m.as_ref().and_then(local_file_perms),
                )
            }
            Self::Remote(s, p) => {
                let m = s.metadata(p.as_str()).await.ok();
                (
                    m.as_ref().and_then(|m| m.mtime),
                    m.and_then(|m| m.permissions.map(|p| p & 0o777)),
                )
            }
        }
    }
}

/// Writes the files of an upload or server-to-server copy to `conn` (`main` is its session).
#[allow(clippy::too_many_arguments)]
async fn put_files(
    ssh: &SshState,
    conn: &str,
    main: &Arc<SftpSession>,
    prog: &Progress,
    files: Files<Source, String>,
    created: &HashSet<String>,
    copier: Option<Arc<RawSftpSession>>,
    resume: bool,
    folder: bool,
    skipped: &mut Vec<(String, String)>,
) -> CmdResult<()> {
    let st = prog.sftp();
    // Another server's part at the same path does not count.
    let kept: HashSet<String> = {
        let parts = st.parts.lock().unwrap();
        parts
            .values()
            .filter_map(|p| match p {
                Part::Remote {
                    conn_id, target, ..
                } if conn_id == conn => Some(target.clone()),
                _ => None,
            })
            .collect()
    };
    let (small, mid, big) = by_size(&files, |rp| kept.contains(rp));
    let width = meta_width(ssh, conn);
    // Lazy, see `sftp_download`. The files take the `sessions` in turn; `lanes`: more channels for the same file.
    let jobs = |sessions: Vec<Arc<SftpSession>>,
                lanes: Vec<Arc<SftpSession>>,
                files: Files<Source, String>,
                save| {
        let sessions = (0..files.len()).map(move |i| sessions[i % sessions.len()].clone());
        let copier = copier.clone();
        files.into_iter().zip(sessions).map(move |(file, s)| {
            let (src, rp, size) = file;
            let upload = Upload {
                prog: prog.clone(),
                s,
                lanes: lanes.clone(),
                copier: copier.clone(),
                conn: conn.to_string(),
                resume,
                folder,
                fresh: rp
                    .rsplit_once('/')
                    .is_some_and(|(dir, _)| created.contains(dir)),
                save,
            };
            (src.name(), upload.run(src, rp, size))
        })
    };
    run_files(
        prog,
        FOLDER_WORKERS.min(width),
        jobs(vec![main.clone()], Vec::new(), small, false),
        folder,
        skipped,
    )
    .await?;
    // Large files take their own channel if another upload already fills the main one.
    let slot = if prog.total > FOLDER_SMALL_MAX && !(mid.is_empty() && big.is_empty()) {
        Some(upload_session(ssh, st, conn, main).await)
    } else {
        None
    };
    let s = slot.as_ref().map_or(main, |u| &u.s).clone();
    let extra = async |channels: usize| {
        let mut slots: Vec<UploadSlot<'_>> = Vec::new();
        let mut sessions = Vec::new();
        for _ in 1..channels {
            let slot = upload_session(ssh, st, conn, main).await;
            if Arc::ptr_eq(&s, &slot.s) || sessions.iter().any(|l| Arc::ptr_eq(l, &slot.s)) {
                break;
            }
            sessions.push(slot.s.clone());
            slots.push(slot);
        }
        (slots, sessions)
    };
    {
        // Each channel has its own window, so the files do not share one (2 MiB on OpenSSH) on a distant server.
        let spread =
            copier.is_none() && width > 1 && mid.iter().map(|f| f.2).sum::<u64>() >= SPREAD_MIN;
        let channels = if spread {
            MID_WORKERS.min(mid.len())
        } else {
            1
        };
        let (_slots, mut sessions) = extra(channels).await;
        sessions.insert(0, s.clone());
        let jobs = jobs(sessions, Vec::new(), mid, true);
        run_files(prog, MID_WORKERS.min(width), jobs, folder, skipped).await?;
    }
    let striped = matches!(&files[..], [(Source::Local(_), _, size)] if *size >= STRIPED_MIN)
        && !folder
        && width > 1;
    let (_slots, lanes) = extra(if striped { ssh.sftp_lanes(conn) } else { 1 }).await;
    let jobs = jobs(vec![s.clone()], lanes, big, true);
    run_files(prog, 1, jobs, folder, skipped).await?;
    drop_stale_parts(ssh, st, &prog.id).await;
    Ok(())
}

async fn local_link(path: &Path) -> CmdResult<String> {
    let target = tokio::fs::read_link(path).await.map_err(entry_io_err)?;
    let text = target.to_str().ok_or("err.fs.notUtf8")?;
    Ok(if cfg!(windows) {
        text.replace('\\', "/")
    } else {
        text.into()
    })
}

/// Creates the links of a transfer; one that is unsafe or that the server refuses is skipped.
async fn remote_links(
    s: &SftpSession,
    links: &[(String, String)],
    prog: &Progress,
    skipped: &mut Vec<(String, String)>,
) -> CmdResult<()> {
    for (target, dst) in links {
        prog.check()?;
        match remote_link(s, target, dst).await {
            Ok(true) => {}
            Ok(false) => skipped.push((dst.clone(), SPECIAL_ENTRY.into())),
            Err(e @ SftpError::Status(_)) => skipped.push((dst.clone(), sftp_err(e))),
            Err(e) => return Err(sftp_err(e)),
        }
    }
    Ok(())
}

/// False if the link could lead out of its folder. A link already there with the same target is left as it is.
async fn remote_link(s: &SftpSession, target: &str, dst: &str) -> Result<bool, SftpError> {
    let Some((folder, _)) = dst.rsplit_once('/') else {
        return Ok(false);
    };
    if !crate::fs_local::safe_link(target) {
        return Ok(false);
    }
    let mut base = folder.to_owned();
    for component in target.split('/') {
        base = join(&base, component);
        match s.symlink_metadata(base.as_str()).await {
            Ok(m) if m.file_type() == FileType::Symlink => return Ok(false),
            Err(SftpError::Status(e)) if e.status_code == StatusCode::NoSuchFile => break,
            Err(e) => return Err(e),
            _ => {}
        }
    }
    match s.symlink(target, dst).await {
        Err(SftpError::Status(_)) if s.read_link(dst).await.is_ok_and(|t| t == target) => Ok(true),
        r => r.map(|_| true),
    }
}

async fn plan_remote_copy(
    state: &Arc<AtomicU8>,
    scanned: impl Fn(usize),
    src_s: &Arc<SftpSession>,
    src_root: &str,
    dst_root: &str,
    preserve_links: bool,
    width: usize,
) -> CmdResult<Plan<String, String>> {
    let mut plan = Plan::default();
    // A selected root that is a symlink is followed (same as download); links inside folders are skipped.
    if preserve_links
        && src_s
            .symlink_metadata(src_root)
            .await
            .map_err(sftp_err)?
            .file_type()
            == FileType::Symlink
    {
        plan.links.push((
            src_s.read_link(src_root).await.map_err(sftp_err)?,
            dst_root.to_string(),
        ));
        return Ok(plan);
    }
    let meta = src_s.metadata(src_root).await.map_err(sftp_err)?;
    if meta.file_type() == FileType::Other && meta.permissions.is_some() {
        return Err("err.fs.invalidPath".into());
    }
    if !meta.is_dir() {
        let size = meta.len();
        plan.files
            .push((src_root.to_string(), dst_root.to_string(), size));
        return Ok(plan);
    }
    let mut level = vec![(src_root.to_string(), dst_root.to_string())];
    let mut touched = 0usize;
    while !level.is_empty() {
        check_state(state)?;
        // The folders of one level are listed in parallel, then entries reported as folders are checked with lstat.
        let listed = run_bounded(
            width.min(FOLDER_WORKERS),
            level
                .drain(..)
                .map(|(sr, dr)| {
                    let (s, state) = (src_s.clone(), state.clone());
                    async move {
                        check_state(&state)?;
                        let entries = s.read_dir(sr.as_str()).await;
                        CmdResult::Ok((sr, dr, entries))
                    }
                })
                .collect(),
        )
        .await?;
        let mut dirs = Vec::new();
        for (sr, dr, entries) in listed {
            // A subfolder that cannot be listed is skipped (and not created); the selected folder aborts.
            let entries = match entries.map_err(sftp_err) {
                Err(e) if sr != src_root && skippable(&e) => {
                    plan.skipped.push((sr, e));
                    continue;
                }
                entries => entries?,
            };
            plan.dirs.push(dr.clone());
            for e in entries {
                touched += 1;
                if touched > MAX_RECURSIVE_ENTRIES {
                    return Err(too_many());
                }
                let name = e.file_name();
                let sp = join(&sr, &name);
                if name.contains('\u{fffd}') || !safe_name(&name) {
                    plan.skipped
                        .push((sp, crate::err!("err.fs.unsafeName", name = name)));
                    continue;
                }
                let dp = join(&dr, &name);
                match e.file_type() {
                    ft if ft.is_dir() => dirs.push((sp, dp, e.metadata().len())),
                    FileType::File => plan.files.push((sp, dp, e.metadata().len())),
                    FileType::Symlink if preserve_links => {
                        match src_s.read_link(sp.clone()).await {
                            Ok(target) => plan.links.push((target, dp)),
                            Err(e) => {
                                let e = sftp_err(e);
                                if skippable(&e) {
                                    plan.skipped.push((sp, e));
                                } else {
                                    return Err(e);
                                }
                            }
                        }
                    }
                    _ => plan.skipped.push((sp, SPECIAL_ENTRY.into())),
                }
            }
        }
        let typed = run_bounded(
            width,
            dirs.into_iter()
                .map(|(sp, dp, size)| {
                    let s = src_s.clone();
                    async move {
                        let ft = real_type(&s, &sp, FileType::Dir).await;
                        CmdResult::Ok((sp, dp, size, ft))
                    }
                })
                .collect(),
        )
        .await?;
        for (sp, dp, size, ft) in typed {
            match ft.map_err(sftp_err) {
                Err(e) if skippable(&e) => plan.skipped.push((sp, e)),
                Err(e) => return Err(e),
                Ok(FileType::Dir) => level.push((sp, dp)),
                Ok(FileType::File) => plan.files.push((sp, dp, size)),
                Ok(_) => plan.skipped.push((sp, SPECIAL_ENTRY.into())),
            }
        }
        scanned(plan.files.len());
    }
    Ok(plan)
}

/// Server-to-server (Remote A -> Remote B) SFTP copy streamed through memory without writing to local disk; on one
/// server it copies by itself where it can (`copy_on_server`).
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn sftp_remote_copy(
    app: AppHandle,
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    src_conn_id: String,
    src_path: String,
    dst_conn_id: String,
    dst_path: String,
    transfer_id: String,
    resume: bool,
    preserve_links: Option<bool>,
) -> CmdResult<()> {
    let preserve_links = preserve_links.unwrap_or(false);
    if !remote_abs(&src_path) || !remote_abs(&dst_path) {
        return Err("err.fs.invalidPath".into());
    }
    if src_conn_id == dst_conn_id
        && (src_path == dst_path
            || dst_path.starts_with(&format!("{}/", src_path.trim_end_matches('/'))))
    {
        return Err("err.fs.invalidPath".into());
    }
    let st = st.inner();
    let id = transfer_id.as_str();
    let r = run_transfer(st, id, &[&src_conn_id, &dst_conn_id], |state| async {
        let mut prog = Progress::new(&app, id, state, true);
        let src_s = session(&ssh, st, &src_conn_id).await?;
        let dst_s = session(&ssh, st, &dst_conn_id).await?;
        if src_conn_id == dst_conn_id && is_self_copy(&src_s, &src_path, &dst_path).await {
            return Err("err.fs.invalidPath".into());
        }
        let mut plan = plan_remote_copy(
            &prog.state,
            |files| prog.scanned(files),
            &src_s,
            &src_path,
            &dst_path,
            preserve_links,
            meta_width(&ssh, &src_conn_id),
        )
        .await?;
        let folder = !plan.dirs.is_empty();
        let created = create_remote_dirs(
            &dst_s,
            &mut plan,
            &prog.state,
            meta_width(&ssh, &dst_conn_id),
        )
        .await?;
        prog.total = plan.total();
        if folder {
            emit_planned(
                &app,
                id,
                plan.files.len(),
                plan.by_rule,
                plan.files.iter().map(|f| f.0.as_str()),
            );
        }
        let last = plan.files.last().map_or(String::new(), |f| f.1.clone());
        let large = plan.files.iter().any(|f| f.2 > FOLDER_SMALL_MAX);
        let copier = if large && src_conn_id == dst_conn_id {
            open_copier(&ssh, &src_conn_id).await
        } else {
            None
        };
        let _wide = (large && copier.is_none()).then(|| ssh.wide_window(&src_conn_id));
        let files = plan
            .files
            .into_iter()
            .map(|(sp, dp, size)| (Source::Remote(src_s.clone(), sp), dp, size))
            .collect();
        let skipped = &mut plan.skipped;
        put_files(
            &ssh,
            &dst_conn_id,
            &dst_s,
            &prog,
            files,
            &created,
            copier,
            resume,
            folder,
            skipped,
        )
        .await?;
        remote_links(&dst_s, &plan.links, &prog, skipped).await?;
        prog.emit(&last);
        skipped_result(&plan.skipped, &[&src_path, &dst_path])
    })
    .await;
    if r.is_err() {
        st.persist_parts();
    }
    evict_if_dead(st, &src_conn_id, &r).await;
    evict_if_dead(st, &dst_conn_id, &r).await;
    r
}

/// Copying a source onto itself or below it on the same server: paths are compared after resolving them on the server
/// (`/a//b`, symlinks). If the target does not exist yet, its parent folder is resolved.
async fn is_self_copy(s: &SftpSession, src: &str, dst: &str) -> bool {
    let Ok(src) = s.canonicalize(src).await else {
        return false;
    };
    let dst = match s.canonicalize(dst).await {
        Ok(d) => d,
        Err(_) => {
            let (parent, name) = dst
                .trim_end_matches('/')
                .rsplit_once('/')
                .unwrap_or(("", dst));
            match s
                .canonicalize(if parent.is_empty() { "/" } else { parent })
                .await
            {
                Ok(p) => join(&p, name),
                Err(_) => return false,
            }
        }
    };
    is_same_or_under(&src, &dst)
}

fn is_same_or_under(src: &str, dst: &str) -> bool {
    let src = src.trim_end_matches('/');
    dst == src || dst.starts_with(&format!("{src}/")) || src.is_empty()
}

/// Sends `src` from `offset` on over several channels: rounds of one block per channel, each round complete before the
/// next as far as the write queues go (`STRIPED_TAIL`). With a speed limit the blocks go out one by one, so the progress
/// does not jump.
async fn striped_upload(
    src: &mut (impl AsyncRead + Unpin),
    primary: &mut russh_sftp::client::fs::File,
    lanes: &[Arc<SftpSession>],
    part: &str,
    range: std::ops::Range<u64>,
    prog: &Progress,
    current: &str,
) -> CmdResult<()> {
    let mut extra = Vec::new();
    for lane in lanes {
        if let Ok(file) = lane.open_with_flags(part, OpenFlags::WRITE).await {
            extra.push(file);
        }
    }
    let mut buffer = vec![0; CHUNK * (1 + extra.len())];
    let copy = async {
        let mut offset = range.start;
        let mut queued = false;
        while offset < range.end {
            prog.check()?;
            let round = match prog.limit().chunk() {
                CHUNK => buffer.len(),
                limited => limited,
            };
            if round == buffer.len() {
                queued = true;
            } else if std::mem::take(&mut queued) {
                // Only the first channel goes on: it must not leave the others' last blocks far behind.
                for file in &mut extra {
                    file.flush().await.map_err(io_err)?;
                }
            }
            let n = (range.end - offset).min(round as u64) as usize;
            src.read_exact(&mut buffer[..n]).await.map_err(io_err)?;
            prog.limit().take(n, &prog.state).await?;
            let writers = std::iter::once(&mut *primary).chain(extra.iter_mut());
            let tasks = writers.zip(buffer[..n].chunks(CHUNK)).enumerate().map(
                |(i, (file, bytes))| async move {
                    file.seek(SeekFrom::Start(offset + (i * CHUNK) as u64))
                        .await
                        .map_err(io_err)?;
                    file.write_all(bytes).await.map_err(io_err)
                },
            );
            futures_util::future::try_join_all(tasks).await?;
            offset += n as u64;
            prog.add(n as u64, current)?;
        }
        Ok(())
    }
    .await;
    if copy.as_ref().err().is_none_or(|e| e == PAUSED) {
        for file in &mut extra {
            file.shutdown().await.map_err(io_err)?;
        }
    }
    copy
}

/// fsync@openssh.com sent right behind the writes, without waiting for their replies first as `flush` does: a round trip
/// per file. A failed write is reported when the file is closed.
async fn sync(out: &mut russh_sftp::client::fs::File) -> CmdResult<()> {
    {
        let mut synced = std::pin::pin!(out.sync_all());
        if futures_util::poll!(&mut synced).is_pending() {
            return synced.await.map_err(sftp_err);
        }
    }
    // Ready at once: the server has no such request. The writes are waited for, so that no request passes them.
    out.flush().await.map_err(io_err)
}

/// Opens a channel for `copy_on_server`, if the server can do that. A channel of its own: `SftpSession` does not let
/// other requests through.
async fn open_copier(ssh: &SshState, conn_id: &str) -> Option<Arc<RawSftpSession>> {
    if ssh.conservative_sftp(conn_id) {
        return None;
    }
    let ch = ssh::open_sftp_channel(ssh, conn_id).await.ok()?;
    let s =
        RawSftpSession::new_with_config(ch.into_stream(), session_config(false, Duration::ZERO));
    let version = s.init().await.ok()?;
    (version.extensions.get("copy-data")? == "1").then(|| Arc::new(s))
}

/// Has the server copy `range` of one of its files into another (`copy-data`), so the data does not cross the link twice
/// (the speed limit does not apply either). Returns where it stopped: the caller sends the rest, which also shows the reason.
async fn copy_on_server(
    s: &RawSftpSession,
    from: &str,
    to: &str,
    range: std::ops::Range<u64>,
    prog: &Progress,
) -> CmdResult<u64> {
    let handle_field = |h: &SftpHandle| {
        let bytes = h.as_bytes();
        [&(bytes.len() as u32).to_be_bytes()[..], bytes].concat()
    };
    let mut at = range.start;
    let mut handles = Vec::new();
    let copied = async {
        for (path, flags) in [(from, OpenFlags::READ), (to, OpenFlags::WRITE)] {
            let opened = s.open(path, flags, FileAttributes::empty()).await?;
            handles.push(opened.handle);
        }
        while at < range.end && prog.check().is_ok() {
            let len = (range.end - at).min(COPY_STEP);
            let data = [
                &handle_field(&handles[0])[..],
                &at.to_be_bytes(),
                &len.to_be_bytes(),
                &handle_field(&handles[1]),
                &at.to_be_bytes(),
            ]
            .concat();
            match s.extended("copy-data", data).await? {
                Packet::Status(st) if st.status_code != StatusCode::Ok => {
                    return Err(SftpError::Status(st));
                }
                _ => {}
            }
            at += len;
            let _ = prog.add(len, from);
        }
        Ok(())
    }
    .await;
    for handle in handles {
        let _ = s.close(handle).await;
    }
    prog.check()?;
    match copied {
        Ok(()) | Err(SftpError::Status(_)) => Ok(at),
        Err(e) => Err(sftp_err(e)),
    }
}

/// How the files of one upload or server-to-server copy are written.
struct Upload {
    prog: Progress,
    s: Arc<SftpSession>,
    /// Extra channels for a single big file
    lanes: Vec<Arc<SftpSession>>,
    /// Source and target are on one server that copies by itself
    copier: Option<Arc<RawSftpSession>>,
    conn: String,
    resume: bool,
    folder: bool,
    /// The folder was created by this transfer: nothing is at the targets yet
    fresh: bool,
    /// Whether the part is noted on disk at once (a small file is not worth a write each)
    save: bool,
}

impl Upload {
    /// Writes one file through a part next to the target; the existing target stays in place until the final replace.
    async fn run(self, src: Source, rp: String, size: u64) -> CmdResult<()> {
        let Self { prog, s, .. } = &self;
        let (resume, st) = (self.resume, prog.sftp());
        let current = src.name();
        let (target, mut meta) = if self.fresh {
            (rp, TargetMeta::default())
        } else {
            write_target(s, &rp, self.folder).await?
        };
        let mut input = src.open().await?;
        let (mtime, perms) = src.meta().await;
        meta.perms = meta.perms.or(perms);
        let key = part_key(&prog.id, &target);
        let saved = st.take_part(
            &prog.id,
            resume,
            |p| matches!(p, Part::Remote { conn_id, target: t, .. } if *conn_id == self.conn && *t == target),
        );
        let record = |path: &str, src_mtime| {
            let part = Part::Remote {
                conn_id: self.conn.clone(),
                target: target.clone(),
                path: path.to_string(),
                src_mtime,
                src_size: None,
                old_size: None,
            };
            st.record_part(&key, part, self.save);
        };
        // The kept part, unless it is gone from the server
        let mut kept = None;
        if let Some(Part::Remote {
            path, src_mtime, ..
        }) = saved
        {
            record(&path, src_mtime);
            match s.symlink_metadata(path.as_str()).await {
                Ok(m) if m.is_regular() => kept = Some((path, src_mtime, m.len())),
                Ok(_) => return Err("err.fs.invalidPath".into()),
                Err(SftpError::Status(_)) => st.forget_part(&key, self.save),
                Err(e) => return Err(sftp_err(e)),
            }
        }
        if kept.is_none()
            && resume
            && !self.fresh
            && let Ok(m) = s.symlink_metadata(&target).await
            && m.is_regular()
        {
            if m.len() == size
                && same_mtime(mtime, m.mtime)
                && let Ok(mut old) = s.open(target.as_str()).await
                && matching_prefix(&mut old, &mut input, size, CHECK_DONE, prog, &current).await?
                    == size
            {
                return prog.add(size, &current);
            }
            // Copying what is there into a part would send it all again, so the rest is added in place.
            if !self.folder
                && let Ok(mut old) = s
                    .open_with_flags(target.as_str(), OpenFlags::READ | OpenFlags::WRITE)
                    .await
                && is_partial_copy(
                    (&mut old, m.len(), m.mtime),
                    (&mut input, size, mtime),
                    prog,
                    &current,
                )
                .await?
            {
                self.fill(
                    &mut input,
                    old,
                    &target,
                    m.len()..size,
                    &src,
                    (&meta, mtime),
                    &mut false,
                )
                .await?;
                return Ok(());
            }
        }
        let mut offset = 0;
        let (part, out) = if let Some((part, saved_mtime, len)) = kept {
            let flags = if resume && len <= size && same_mtime(saved_mtime, mtime) {
                OpenFlags::READ | OpenFlags::WRITE
            } else {
                OpenFlags::TRUNCATE | OpenFlags::WRITE
            };
            let mut out = s
                .open_with_flags(part.as_str(), flags)
                .await
                .map_err(sftp_err)?;
            if flags.contains(OpenFlags::READ) {
                // Also with one channel now: the profile's setting may have changed since.
                let tail = if size >= STRIPED_MIN {
                    STRIPED_TAIL
                } else {
                    CHECK_TAIL
                };
                offset = matching_prefix(&mut out, &mut input, len, tail, prog, &current).await?;
                if offset == 0 {
                    // Nothing of it can be trusted: what a later pause leaves must not end in old data.
                    let _ = out.shutdown().await;
                    out = s
                        .open_with_flags(part.as_str(), OpenFlags::TRUNCATE | OpenFlags::WRITE)
                        .await
                        .map_err(sftp_err)?;
                }
            }
            record(&part, mtime);
            (part, out)
        } else {
            let part = sibling(&target, ".xaxa-", &format!("{}.part", Uuid::new_v4()));
            let attrs = FileAttributes {
                // Writable while it is a part, so a resume can open a read-only file again; `set_part_attrs` sets the real mode
                permissions: meta.perms.map(|p| p | 0o600),
                ..Default::default()
            };
            let flags = OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE;
            let out = s
                .open_with_flags_and_attributes(part.as_str(), flags, attrs)
                .await
                .map_err(sftp_err)?;
            record(&part, mtime);
            (part, out)
        };
        // Set when the server could not store what was written
        let mut lost = false;
        let r = async {
            self.fill(
                &mut input,
                out,
                &part,
                offset..size,
                &src,
                (&meta, mtime),
                &mut lost,
            )
            .await?;
            // In a task of its own: a cancel that gives up on a slow server must not stop it between its two renames
            let (conn, from, to) = (s.clone(), part.clone(), target.clone());
            tokio::spawn(async move { replace(&conn, &from, &to).await })
                .await
                .map_err(|e| e.to_string())?
        }
        .await;
        match &r {
            Ok(()) => st.forget_part(&key, self.save),
            // A part whose writes failed is compared before it is continued, so it is kept like after a pause. One that
            // cannot be removed (connection lost) stays recorded: discarding the transfer deletes it. The part of a small
            // file another one's error stopped is not kept: it is quickly sent again.
            Err(e)
                if (e == CANCELLED
                    || lost
                    || (self.folder && skippable(e))
                    || (!self.save && prog.stopped_by_another(e)))
                    && s.remove_file(part.as_str()).await.is_ok() =>
            {
                st.forget_part(&key, self.save);
            }
            Err(_) => {}
        }
        r
    }

    /// Writes `range` of the source to `path` (open as `out`) and what the source grew by meanwhile, flushed, closed and
    /// with the attributes `attrs`.
    #[allow(clippy::too_many_arguments)]
    async fn fill(
        &self,
        input: &mut Box<dyn ReadSeek>,
        mut out: russh_sftp::client::fs::File,
        path: &str,
        range: std::ops::Range<u64>,
        src: &Source,
        (meta, mtime): (&TargetMeta, Option<u32>),
        lost: &mut bool,
    ) -> CmdResult<()> {
        let prog = &self.prog;
        let current = src.name();
        let current = current.as_str();
        let copy = async {
            prog.add(range.start, current)?;
            let mut at = range.start;
            if let (Some(copier), Source::Remote(_, from)) = (&self.copier, src)
                && range.end.saturating_sub(at) > FOLDER_SMALL_MAX
            {
                at = copy_on_server(copier, from, path, range.clone(), prog).await?;
            }
            input.seek(SeekFrom::Start(at)).await.map_err(io_err)?;
            if !self.lanes.is_empty() {
                at = range.end;
                striped_upload(
                    input,
                    &mut out,
                    &self.lanes,
                    path,
                    range.clone(),
                    prog,
                    current,
                )
                .await?;
            }
            out.seek(SeekFrom::Start(at)).await.map_err(io_err)?;
            pump(input, &mut out, prog, current, read_size(range.end)).await
        }
        .await;
        // One fsync@openssh.com before the completed part replaces the target, like the local sync_all of a
        // download; a no-op on servers without the extension. A paused or failed copy is not flushed.
        let flushed = match copy {
            Ok(()) => sync(&mut out).await,
            Err(_) => Ok(()),
        };
        *lost = flushed.is_err();
        // Not after a pause or cancel: a part with the final (maybe read-only) mode could not be continued.
        let done = copy.and(flushed).and_then(|()| prog.check());
        if done.is_err() {
            let closed = out.shutdown().await.map_err(io_err);
            return done.and(closed);
        }
        // The two requests go out together, in this order, to save a round trip per file.
        let (closed, ()) = tokio::join!(out.shutdown(), set_part_attrs(&self.s, path, meta, mtime));
        // A write the server refused is reported here (`sync`).
        *lost = closed.is_err();
        closed.map_err(io_err)
    }
}

fn set_state(st: &SftpState, id: &str, state: u8) {
    if let Some((c, _)) = st.transfers.lock().unwrap().get(id) {
        c.store(state, Ordering::Relaxed);
    }
}

/// Stops the transfer and deletes the partial file; the command returns `err.sftp.cancelled`.
#[tauri::command]
pub fn transfer_cancel(st: State<'_, SftpState>, transfer_id: String) -> CmdResult<()> {
    set_state(&st, &transfer_id, CANCEL);
    Ok(())
}

/// Stops the transfer and keeps the partial file for resuming; the command returns `err.transfer.paused`.
#[tauri::command]
pub fn transfer_pause(st: State<'_, SftpState>, transfer_id: String) -> CmdResult<()> {
    set_state(&st, &transfer_id, PAUSE);
    Ok(())
}

/// Owner in `SftpState::parts` of what is only kept to be deleted once its connection is back.
const DISCARDED: &str = "discarded";

async fn cleanup_part(ssh: &SshState, st: &SftpState, part: Part) {
    match &part {
        Part::Local { path, .. } => {
            let _ = tokio::fs::remove_file(path).await;
        }
        Part::Remote {
            conn_id,
            path,
            target,
            ..
        } => {
            if let Ok(s) = session(ssh, st, conn_id).await {
                let _ = s.remove_file(path).await;
            } else if path != target {
                // Someone may replace a file under its real name until then, so only a temp file is noted
                let key = part_key(DISCARDED, path);
                st.record_part(&key, part, true);
            }
        }
    }
}

/// When a connection is re-established, moves remote partial files tied to the old connection to the new one.
#[tauri::command]
pub fn transfer_rebind_conn(
    app: AppHandle,
    st: State<'_, SftpState>,
    edits: State<'_, crate::external_edit::EditState>,
    old_conn_id: String,
    new_conn_id: String,
) -> CmdResult<()> {
    // Pending external edit reviews are moved to the new connection too.
    crate::external_edit::rebind_conn(&app, &edits, &old_conn_id, &new_conn_id);
    let mut parts = st.parts.lock().unwrap();
    for part in parts.values_mut() {
        if let Part::Remote { conn_id, .. } = part
            && *conn_id == old_conn_id
        {
            *conn_id = new_conn_id.clone();
        }
    }
    let discarded: Vec<Part> = parts
        .extract_if(|key, part| {
            part_owner(key) == Some(DISCARDED)
                && matches!(part, Part::Remote { conn_id, .. } if *conn_id == new_conn_id)
        })
        .map(|(_, part)| part)
        .collect();
    drop(parts);
    st.persist_parts();
    if !discarded.is_empty() {
        tauri::async_runtime::spawn(async move {
            for part in discarded {
                discard_part(&app.state(), &app.state(), &app.state(), part).await;
            }
        });
    }
    Ok(())
}

async fn discard_part(ssh: &SshState, st: &SftpState, ftp: &crate::ftp::FtpState, part: Part) {
    // An FTP upload's part is deleted over its FTP connection.
    if let Part::Remote { conn_id, path, .. } = &part
        && ftp.remove_part(conn_id, path).await
    {
        return;
    }
    cleanup_part(ssh, st, part).await;
}

/// After a restart: the remote parts of a restored transfer are reached through its new connection.
#[tauri::command]
pub fn transfer_adopt(st: State<'_, SftpState>, transfer_id: String, conn_id: String) {
    for (key, part) in st.parts.lock().unwrap().iter_mut() {
        if part_owner(key) == Some(&transfer_id)
            && let Part::Remote { conn_id: old, .. } = part
        {
            old.clone_from(&conn_id);
        }
    }
    st.persist_parts();
}

/// Deletes the kept part of a paused or failed transfer (when removed from the queue). `conn_id`: the transfer is from
/// before a restart and was not restored; its remote parts are reached through this connection. A file under its real
/// name stays then: someone may have replaced it meanwhile.
#[tauri::command]
pub async fn transfer_discard(
    ssh: State<'_, SshState>,
    st: State<'_, SftpState>,
    ftp: State<'_, crate::ftp::FtpState>,
    transfer_id: String,
    conn_id: Option<String>,
) -> CmdResult<()> {
    ftp.forget(&transfer_id);
    let mine = |key: &str| part_owner(key) == Some(&transfer_id);
    let parts: Vec<Part> = {
        let mut parts = st.parts.lock().unwrap();
        parts
            .extract_if(|key, _| mine(key))
            .map(|(_, p)| p)
            .collect()
    };
    if parts.is_empty() {
        return Ok(());
    }
    st.persist_parts();
    for mut part in parts {
        if let (
            Some(new),
            Part::Remote {
                conn_id: old,
                target,
                path,
                ..
            },
        ) = (&conn_id, &mut part)
        {
            if path == target {
                continue;
            }
            old.clone_from(new);
        }
        discard_part(&ssh, &st, &ftp, part).await;
    }
    Ok(())
}

/// Shared speed limit per direction (bytes/s, 0 = unlimited); applies to running transfers immediately.
#[tauri::command]
pub fn transfer_set_limits(
    st: State<'_, SftpState>,
    download_bps: u64,
    upload_bps: u64,
) -> CmdResult<()> {
    st.down_limit.set(download_bps);
    st.up_limit.set(upload_bps);
    Ok(())
}

pub(crate) fn drag_root<R: Runtime>(app: &AppHandle<R>) -> CmdResult<PathBuf> {
    app.path()
        .app_cache_dir()
        .map(|p| p.join("drag-out"))
        .map_err(|e| crate::err!("err.editor.cacheDir", error = e))
}

/// The file manager may read the copy even after the drop.
pub fn clean_drag_cache<R: Runtime>(app: &AppHandle<R>) {
    let Ok(root) = drag_root(app) else { return };
    tauri::async_runtime::spawn(async move {
        let Ok(mut dirs) = tokio::fs::read_dir(root).await else {
            return;
        };
        while let Ok(Some(entry)) = dirs.next_entry().await {
            if entry
                .file_name()
                .to_str()
                .and_then(|name| Uuid::parse_str(name).ok())
                .is_none()
            {
                continue;
            }
            let Ok(meta) = entry.metadata().await else {
                continue;
            };
            if meta.is_dir()
                && meta
                    .modified()
                    .ok()
                    .and_then(|t| t.elapsed().ok())
                    .is_some_and(|age| age > Duration::from_secs(24 * 60 * 60))
            {
                let _ = tokio::fs::remove_dir_all(entry.path()).await;
            }
        }
    });
}

pub(crate) fn validate_drag_names(names: &[String]) -> CmdResult<()> {
    if names.is_empty() {
        return Err("err.fs.invalidPath".into());
    }
    for name in names {
        if !safe_name(name) {
            return Err(crate::err!("err.fs.unsafeName", name = name));
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn sftp_drag_prepare(
    app: AppHandle,
    id: String,
    names: Vec<String>,
) -> CmdResult<String> {
    validate_drag_names(&names)?;
    let id = Uuid::parse_str(&id).map_err(|_| "err.fs.invalidPath".to_string())?;
    // Also while the app stays open for days, not only when it starts
    clean_drag_cache(&app);
    let root = drag_root(&app)?;
    let mut dirs = tokio::fs::DirBuilder::new();
    #[cfg(unix)]
    dirs.mode(0o700);
    dirs.recursive(true).create(&root).await.map_err(io_err)?;
    let root = tokio::fs::canonicalize(root).await.map_err(io_err)?;
    let dir = root.join(id.to_string());
    dirs.recursive(false).create(&dir).await.map_err(io_err)?;
    dir.into_os_string()
        .into_string()
        .map_err(|_| "err.fs.notUtf8".into())
}

async fn drag_paths(root: &Path, id: Uuid, names: Vec<String>) -> CmdResult<Vec<PathBuf>> {
    validate_drag_names(&names)?;
    let dir = tokio::fs::canonicalize(root)
        .await
        .map_err(io_err)?
        .join(id.to_string());
    if tokio::fs::canonicalize(&dir).await.map_err(io_err)? != dir {
        return Err("err.fs.invalidPath".into());
    }
    let mut paths = Vec::with_capacity(names.len());
    for name in names {
        let path = dir.join(name);
        let kind = tokio::fs::symlink_metadata(&path)
            .await
            .map_err(io_err)?
            .file_type();
        if !(kind.is_file() || kind.is_dir())
            || tokio::fs::canonicalize(&path)
                .await
                .map_err(io_err)?
                .parent()
                != Some(dir.as_path())
        {
            return Err("err.fs.invalidPath".into());
        }
        paths.push(path);
    }
    Ok(paths)
}

#[tauri::command]
pub async fn sftp_drag_start(
    app: AppHandle,
    window: Window,
    id: String,
    names: Vec<String>,
) -> CmdResult<()> {
    let id = Uuid::parse_str(&id).map_err(|_| "err.fs.invalidPath".to_string())?;
    let paths = drag_paths(&drag_root(&app)?, id, names).await?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(start_desktop_drag(&window, paths));
    })
    .map_err(|e| crate::err!("err.drag.start", error = e))?;
    rx.await
        .map_err(|e| crate::err!("err.drag.start", error = e))?
}

#[cfg(not(target_os = "linux"))]
const DRAG_ICON: &[u8] = include_bytes!("../icons/32x32.png");

#[cfg(not(target_os = "linux"))]
fn start_desktop_drag(window: &Window, paths: Vec<PathBuf>) -> CmdResult<()> {
    #[cfg(windows)]
    if let Some(path) = paths.iter().find(|p| !crate::drag_out::shell_path_ok(p)) {
        return Err(crate::err!("err.drag.longPath", path = path.display()));
    }
    drag::start_drag(
        window,
        drag::DragItem::Files(paths),
        drag::Image::Raw(DRAG_ICON.to_vec()),
        |_, _| {},
        drag::Options::default(),
    )
    .map_err(|e| crate::err!("err.drag.start", error = e))
}

#[cfg(target_os = "linux")]
fn start_desktop_drag(window: &Window, paths: Vec<PathBuf>) -> CmdResult<()> {
    // GTK receivers read file names as URIs; space, percent and # must be escaped.
    let uris: Vec<_> = paths
        .iter()
        .map(tauri::Url::from_file_path)
        .collect::<Result<_, _>>()
        .map_err(|_| "err.fs.invalidPath".to_string())?;
    let targets = gtk::TargetList::new(&[]);
    targets.add_uri_targets(0);
    crate::drag_out::linux::begin(
        window,
        &targets,
        move |selection| {
            let uris: Vec<_> = uris.iter().map(tauri::Url::as_str).collect();
            selection.set_uris(&uris);
        },
        |_| {},
    )
}

/// For e2e tests: number of registered (in-progress) transfers.
#[cfg(test)]
pub(crate) fn active_transfers(st: &SftpState) -> usize {
    st.transfers.lock().unwrap().len()
}

#[cfg(test)]
mod tests {
    #[test]
    fn sha256_line_is_read_from_gnu_bsd_and_escaped_output() {
        let h = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        assert_eq!(
            parse_sha256_line(&format!("{h}  /srv/a.txt\n")).as_deref(),
            Some(h)
        );
        assert_eq!(
            parse_sha256_line(&format!("\\{h}  /srv/a\\nb\n")).as_deref(),
            Some(h)
        );
        assert_eq!(parse_sha256_line(&h.to_uppercase()).as_deref(), Some(h));
        assert_eq!(parse_sha256_line("sha256sum: /x: No such file"), None);
        assert_eq!(parse_sha256_line(""), None);
    }

    #[test]
    fn remote_find_reports_results_past_the_limit() {
        let lines: String = (0..=super::REMOTE_FIND_LIMIT)
            .map(|i| format!("/srv/f{i}\n"))
            .collect();
        let res = super::remote_find_result(&lines);
        assert!(res.truncated);
        assert_eq!(res.paths.len(), super::REMOTE_FIND_LIMIT);
        assert_eq!(res.paths.last().unwrap(), "/srv/f99");
        // A name may end with a space; the rest of a name with a line break is no path
        let res = super::remote_find_result("/srv/a\n\n/srv/b  \nrest\n/srv/ c\n");
        assert_eq!(
            res,
            super::RemoteFindResult {
                paths: vec!["/srv/a".into(), "/srv/b  ".into(), "/srv/ c".into()],
                truncated: false
            }
        );
    }

    #[test]
    fn scan_progress_sends_paths_only_when_planned() {
        let scan = |paths: Option<Vec<&'static str>>| {
            serde_json::to_value(super::ScanProgress {
                transfer_id: "t",
                files: 2,
                skipped: paths.is_some().then_some(1),
                paths,
            })
            .unwrap()
        };
        assert_eq!(
            scan(None),
            serde_json::json!({ "transferId": "t", "files": 2 })
        );
        assert_eq!(
            scan(Some(vec!["/a", "/b"])),
            serde_json::json!({ "transferId": "t", "files": 2, "paths": ["/a", "/b"], "skipped": 1 })
        );
    }

    #[test]
    fn remote_abs_rejects_relative_and_option_like_paths() {
        assert!(super::remote_abs("/srv/app"));
        assert!(!super::remote_abs("-delete"));
        assert!(!super::remote_abs("srv"));
        assert!(!super::remote_abs(""));
        assert!(!super::remote_abs("/srv\nrm"));
    }

    #[test]
    fn stat_paths_limits_and_filters() {
        assert_eq!(
            super::stat_paths(vec![
                "/srv/a".into(),
                "rel".into(),
                "/srv\nb".into(),
                "/".into()
            ]),
            Ok(vec!["/srv/a".to_string(), "/".to_string()])
        );
        assert!(super::stat_paths(vec!["/a".into(); super::STAT_MAX_PATHS]).is_ok());
        assert_eq!(
            super::stat_paths(vec!["/a".into(); super::STAT_MAX_PATHS + 1]),
            Err("err.fs.invalidPath".into())
        );
    }

    use super::*;
    use futures_util::StreamExt as _;

    #[test]
    fn archive_listing_rejects_what_leads_outside() {
        let check = |entries: &[(&str, &str)]| {
            let names: Vec<_> = entries.iter().map(|(name, _)| *name).collect();
            let long: Vec<_> = entries
                .iter()
                .map(|(name, kind)| {
                    let (kind, rest) = kind.split_at(1);
                    format!("{kind}rw-r--r-- alice/alice 0 2024-01-01 00:00 {name}{rest}")
                })
                .collect();
            check_archive_listing(&names.join("\n"), &long.join("\n"), false)
        };
        for ok in [
            &[("source/", "d"), ("source/a b.txt", "-")][..],
            &[
                ("./app/.bin/x", "l -> ../pkg/x.js"),
                ("./app/pkg/x.js", "-"),
            ],
            &[("a -> b", "-"), ("dir/up", "l -> ..")],
            &[("a", "-"), ("b", "h link to a"), ("c", "- -> a")],
            &[("deep/er/link", "l -> ../../top/file")],
        ] {
            assert_eq!(check(ok), Ok(()), "{ok:?}");
        }
        for bad in [
            &[("/etc/passwd", "-")][..],
            &[("a/../../x", "-")],
            &[("..\\x", "-")],
            &[("ok", "-"), ("../x", "-")],
            &[("link", "l -> /etc")],
            &[("link", "l -> ..")],
            &[("a/link", "l -> ../../x")],
            // Up again after another link
            &[("a/up", "l -> .."), ("x", "l -> a/up/../y")],
            &[("b", "h link to ../../x")],
            &[("b", "- -> ../../x")],
            &[("a/b/l", "l -> ../../x"), ("h", "h link to a/b/l")],
            // Written through a link
            &[("d/l", "l -> ../e"), ("d/l/file", "-")],
        ] {
            assert!(check(bad).is_err(), "{bad:?}");
        }
        // Listings that do not belong together
        assert!(check_archive_listing("a\nb", "-rw a", false).is_err());
        assert!(check_archive_listing("a", "-rw other", false).is_err());

        let zip_long = "Archive:  /srv/a.zip\n\
                        -rw-r--r--  3.0 unx        3 tx stor 24-Jan-01 00:00 a.txt\n\
                        1 file, 3 bytes uncompressed, 3 bytes compressed:  0.0%\n";
        assert_eq!(check_archive_listing("a.txt\n", zip_long, true), Ok(()));
        let link = "lrwxrwxrwx  3.0 unx        4 bx stor 24-Jan-01 00:00 link";
        assert!(check_archive_listing("link", link, true).is_err());
        assert!(check_archive_listing("../x", "", true).is_err());
    }

    /// GNU tar without a UTF-8 locale prints `Ş` as `\305\236`; no other backslash is taken for a part of a name.
    #[test]
    fn archive_listing_reads_the_escaped_bytes_of_gnu_tar() {
        let check = |name: &str, rest: &str, kind: char| {
            let long = format!("{kind}rw-r--r-- alice/alice 0 2024-01-01 00:00 {name}{rest}\n");
            check_archive_listing(&format!("{name}\n"), &long, false)
        };
        assert_eq!(check(r"\305\236irket/", "", 'd'), Ok(()));
        assert_eq!(check(r"\305\236irket/\303\274.txt", "", '-'), Ok(()));
        assert_eq!(check(r"a/link", r" -> \303\274.txt", 'l'), Ok(()));
        for bad in [
            r"\056\056/",
            r"\056\056/x",
            r"\057etc",
            r"\177x",
            r"\\",
            r"\\305\236x",
            r"\",
            r"\30",
            r"\3x5y",
            r"\400x",
            r"\server\share",
            r"\\server\share",
            r"C:\",
            r"C:\x",
            r"..\305x",
            r"\305\236/../x",
            r"a/\305\236/../../x",
            r"..\305x/../y",
            r"\305\..\x",
            "/\\305\\236",
        ] {
            assert!(check(bad, "", '-').is_err(), "{bad}");
        }
        assert!(check("link", r" -> \305\236/../../x", 'l').is_err());
        // zip never prints such escapes
        assert!(check_archive_listing(r"\305\236x", "", true).is_err());
    }

    #[test]
    fn a_shell_listing_gives_the_folder_and_its_names() {
        assert_eq!(
            shell_listing("/root\nconfig/\na b.txt\n"),
            Ok(ShellListing {
                dir: "/root".into(),
                names: vec![("config".into(), true), ("a b.txt".into(), false)],
            })
        );
        assert!(shell_listing("").is_err());
    }

    #[test]
    fn remote_walk_names_stay_in_the_folder() {
        for ok in ["a.txt", "CON", "a:b", "back\\slash", ".hidden"] {
            assert!(remote_name_ok(ok), "{ok:?}");
        }
        for bad in ["", ".", "..", "a/b", "../x", "a\0b", "bad\u{fffd}"] {
            assert!(!remote_name_ok(bad), "{bad:?}");
        }
    }

    #[tokio::test]
    async fn drag_paths_accept_files_and_directories_in_batch() {
        let cache = tempfile::tempdir().unwrap();
        let id = Uuid::new_v4();
        let dir = cache.path().join(id.to_string());
        std::fs::create_dir(&dir).unwrap();
        let name = "special # % file.txt";
        std::fs::write(dir.join(name), "file").unwrap();
        let folder = "sample folder";
        std::fs::create_dir(dir.join(folder)).unwrap();
        let paths = drag_paths(cache.path(), id, vec![name.into(), folder.into()])
            .await
            .unwrap();
        assert_eq!(paths[0].file_name().unwrap(), name);
        assert_eq!(paths[1].file_name().unwrap(), folder);
        for invalid in ["../other", "missing", ".", "a\0b"] {
            assert!(
                drag_paths(cache.path(), id, vec![invalid.into()])
                    .await
                    .is_err()
            );
        }
        #[cfg(unix)]
        {
            for target in [dir.join(name), dir.join(folder)] {
                let link = format!("link-{}", target.file_name().unwrap().to_string_lossy());
                std::os::unix::fs::symlink(target, dir.join(&link)).unwrap();
                assert!(drag_paths(cache.path(), id, vec![link]).await.is_err());
            }
        }
    }

    #[test]
    fn names_and_paths() {
        assert!(safe_name("a.txt"));
        for bad in ["", ".", "..", "a/b", "a\\b", "/etc", "a\0b"] {
            assert!(!safe_name(bad), "{bad:?}");
        }
        assert!(!is_windows_unsafe_name("a.txt"));
        for ok in ["COM10", "console", "LPT⁴", "a.con"] {
            assert!(!is_windows_unsafe_name(ok), "{ok:?}");
        }
        for bad in [
            "CON", "prn.txt", "AUX", "nul.log", "COM0", "COM1", "com9.txt", "LPT1", "lpt9", "lpt0",
            "CONIN$", "CONOUT$", "COM¹", "con .txt", "file.", "file ", "a:b", "a<b", "a|b", "a?b",
            "a*b",
        ] {
            assert!(is_windows_unsafe_name(bad), "{bad:?}");
        }
        assert_eq!(join("/", "a"), "/a");
        assert_eq!(join("/home/u", "a"), "/home/u/a");
    }

    #[test]
    fn remove_path_protection() {
        for bad in [
            "", "/", "///", ".", "..", "./", "/.", "/..", "/dir/..", "/a/b/..", "a/..", "/a/../b",
            "/a\0b",
        ] {
            assert!(is_protected_remove_path(bad), "{bad:?}");
        }
        for ok in ["/tmp/file", "/home/u/dir", "/dir/.", "file.txt"] {
            assert!(!is_protected_remove_path(ok), "{ok:?}");
        }
    }

    #[test]
    fn a_tail_window_keeps_a_last_line_longer_than_itself() {
        assert_eq!(align_tail(b"cut\nwhole\n"), b"whole\n");
        assert_eq!(align_tail(b"one very long line\n"), b"one very long line\n");
        assert_eq!(align_tail(&"\u{20ac}x\n".as_bytes()[1..]), b"x\n");
    }

    #[test]
    fn line_endings_are_told_apart_like_in_the_frontend() {
        for (text, eol) in [
            ("a\nb", Eol::Lf),
            ("a\r\nb\r\n", Eol::Crlf),
            ("a\r\nb\n", Eol::Mixed),
            ("a\rb", Eol::Mixed),
        ] {
            assert_eq!(detect_eol(text), eol, "{text:?}");
        }
    }

    #[tokio::test]
    async fn session_does_not_leak_empty_cell_when_disconnected() {
        let ssh = SshState::default();
        let st = SftpState::default();
        assert!(session(&ssh, &st, "missing").await.is_err());
        assert!(st.sessions.lock().unwrap().is_empty());
    }

    #[test]
    fn an_ftp_part_without_a_source_time_does_not_outlive_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let kept = |name: &str, src_mtime, src_size| {
            let path = dir.path().join(name);
            std::fs::write(&path, b"half").unwrap();
            let part = Part::Local {
                target: dir.path().join("a"),
                path: path.clone(),
                src_mtime,
                src_size,
            };
            (outlives_restart(&part), path.exists())
        };
        assert_eq!(kept("ftp", None, Some(8)), (false, false));
        assert_eq!(kept("ftp-time", Some(1), Some(8)), (true, true));
        // SFTP compares the bytes of the part with the source instead.
        assert_eq!(kept("sftp", None, None), (true, true));
    }

    #[test]
    fn a_transfer_takes_its_own_part_and_never_a_running_ones() {
        let st = SftpState::default();
        let part = |path: &str| Part::Remote {
            conn_id: "c1".into(),
            target: "/a".into(),
            path: path.into(),
            src_mtime: None,
            src_size: None,
            old_size: None,
        };
        let take = |id: &str, resume| match st.take_part(id, resume, |_| true) {
            Some(Part::Remote { path, .. }) => Some(path),
            _ => None,
        };
        let key = part_key("other", "/a");
        st.record_part(&key, part("other.part"), false);
        assert_eq!(take("mine", false), None);
        let running = (Arc::new(AtomicU8::new(RUN)), vec![]);
        st.transfers.lock().unwrap().insert("other".into(), running);
        assert_eq!(take("mine", true), None, "still being written");
        st.record_part(&part_key("mine", "/a"), part("mine.part"), false);
        assert_eq!(take("mine", false).as_deref(), Some("mine.part"));
        st.transfers.lock().unwrap().clear();
        assert_eq!(take("mine", true).as_deref(), Some("other.part"));
        assert!(st.parts.lock().unwrap().is_empty());
    }

    #[test]
    fn files_are_grouped_by_size() {
        let mb = 1024 * 1024;
        let files = [
            ("a", "a", 10),
            ("b", "b", 5 * mb),
            ("c", "c", 20 * mb),
            ("d", "d", 10),
        ];
        let names = |files: Files<&str, &str>| files.iter().map(|f| f.0).collect::<String>();
        let (small, mid, big) = by_size(&files, |dst| *dst == "d");
        assert_eq!(
            (names(small), names(mid), names(big)),
            ("a".into(), "bd".into(), "c".into())
        );
        // A single file is always worth continuing
        assert_eq!(names(by_size(&files[..1], |_| false).1), "a");
    }

    #[tokio::test(start_paused = true)]
    async fn limiter_wait_is_interrupted_by_cancel() {
        let lim = Limiter::default();
        lim.set(1);
        let state = Arc::new(AtomicU8::new(RUN));
        // The first slot starts the queue, the second should wait ~1024 s; cancel must be handled quickly.
        lim.take(1024, &state).await.unwrap();
        let flag = state.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(1)).await;
            flag.store(CANCEL, Ordering::Relaxed);
        });
        let start = tokio::time::Instant::now();
        assert_eq!(lim.take(1024, &state).await, Err(CANCELLED.to_string()));
        assert!(start.elapsed() < Duration::from_secs(2));
    }

    #[tokio::test(start_paused = true)]
    async fn limiter_wait_ends_when_the_limit_changes() {
        let lim = Arc::new(Limiter::default());
        lim.set(5 * 1024); // the "5" of "5000"
        let state = AtomicU8::new(RUN);
        lim.take(CHUNK, &state).await.unwrap();
        let faster = lim.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(1)).await;
            faster.set(5000 * 1024);
        });
        let start = tokio::time::Instant::now();
        lim.take(CHUNK, &state).await.unwrap();
        assert!(start.elapsed() < Duration::from_secs(2));
    }

    /// Sets the cancel flag once `ready` holds, as `transfer_cancel` does from the UI.
    fn cancel_when(
        st: Arc<SftpState>,
        id: &'static str,
        ready: impl Fn() -> bool + Send + 'static,
    ) {
        tokio::spawn(async move {
            while !ready() || active_transfers(&st) == 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            set_state(&st, id, CANCEL);
        });
    }

    #[tokio::test]
    async fn cancelled_download_removes_its_part_and_keeps_the_target() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("file.txt");
        std::fs::write(&local, b"old content").unwrap();
        let has_part = {
            let dir = dir.path().to_path_buf();
            move || {
                std::fs::read_dir(&dir)
                    .unwrap()
                    .any(|e| e.unwrap().file_name().to_string_lossy().ends_with(".part"))
            }
        };
        // A stalled body: one chunk, then nothing, so only cancel can end the download.
        let first: Vec<Result<&[u8], String>> = vec![Ok(b"partial")];
        let body = futures_util::stream::iter(first).chain(futures_util::stream::pending());
        let st = Arc::new(SftpState::default());
        cancel_when(st.clone(), "t1", has_part.clone());
        let r = tokio::time::timeout(
            Duration::from_secs(10),
            run_cancellable(
                &st,
                "t1",
                crate::s3::download_to_file(
                    body,
                    100,
                    None,
                    &local,
                    &Limiter::default(),
                    |_, _| {},
                ),
            ),
        )
        .await
        .expect("cancel did not stop the download");
        assert_eq!(r, Err(CANCELLED.to_string()));
        assert_eq!(std::fs::read(&local).unwrap(), b"old content");
        assert!(!has_part());
        assert_eq!(active_transfers(&st), 0);
    }

    #[tokio::test]
    async fn dropped_transfer_frees_its_id() {
        let st = SftpState::default();
        let pending = run_cancellable(&st, "t3", std::future::pending());
        assert!(
            tokio::time::timeout(Duration::from_millis(50), pending)
                .await
                .is_err()
        );
        assert_eq!(active_transfers(&st), 0);
        // The same id can start again.
        assert_eq!(run_cancellable(&st, "t3", async { Ok(()) }).await, Ok(()));
    }

    #[tokio::test]
    async fn cancelled_upload_drops_the_request() {
        crate::s3::install_rustls_provider();
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/bucket/file.txt", server.local_addr().unwrap());
        let got_chunk = Arc::new(std::sync::atomic::AtomicBool::new(false));
        // The server reads the request but never answers; it reports EOF once the client drops the connection.
        let server = {
            let got_chunk = got_chunk.clone();
            tokio::spawn(async move {
                let (mut sock, _) = server.accept().await.unwrap();
                let mut buf = Vec::new();
                let mut chunk = [0u8; 1024];
                loop {
                    let n = sock.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        return buf;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    if buf.windows(7).any(|w| w == b"partial") {
                        got_chunk.store(true, Ordering::Relaxed);
                    }
                }
            })
        };
        // An upload body that stalls after its first chunk.
        let first: Vec<Result<&[u8], std::io::Error>> = vec![Ok(b"partial")];
        let body = futures_util::stream::iter(first).chain(futures_util::stream::pending());
        let st = Arc::new(SftpState::default());
        let flag = got_chunk.clone();
        cancel_when(st.clone(), "t2", move || flag.load(Ordering::Relaxed));
        let upload = run_cancellable(&st, "t2", async {
            reqwest::Client::new()
                .put(url)
                .header(reqwest::header::CONTENT_LENGTH, 100)
                .body(reqwest::Body::wrap_stream(body))
                .send()
                .await
                .map(|_| ())
                .map_err(|e| e.to_string())
        });
        let r = tokio::time::timeout(Duration::from_secs(10), upload)
            .await
            .expect("cancel did not stop the upload");
        assert_eq!(r, Err(CANCELLED.to_string()));
        // The connection is closed with the body incomplete, so the server cannot store a truncated object.
        let received = tokio::time::timeout(Duration::from_secs(5), server)
            .await
            .expect("connection was not closed")
            .unwrap();
        assert!(received.ends_with(b"partial"));
        assert_eq!(active_transfers(&st), 0);
    }

    #[test]
    fn folder_policy_per_file_decision() {
        use FolderPolicy::*;
        // Without a target, every rule writes.
        for p in [Overwrite, Skip, Newer, Size, SizeOrNewer] {
            assert!(p.writes((Some(5), Some(1)), None), "{p:?}");
            assert!(p.writes::<u32>((None, None), None), "{p:?}");
        }
        let at = |mtime: Option<u32>, size: Option<u64>| (mtime, size);
        assert!(Overwrite.writes(at(Some(1), Some(3)), Some(at(Some(9), Some(3)))));
        assert!(!Skip.writes(at(Some(9), Some(1)), Some(at(Some(1), Some(2)))));
        // Only if the source is strictly newer; left untouched if a date is unknown.
        assert!(Newer.writes(at(Some(10), None), Some(at(Some(9), None))));
        assert!(!Newer.writes(at(Some(9), Some(1)), Some(at(Some(9), Some(2)))));
        assert!(!Newer.writes(at(Some(8), None), Some(at(Some(9), None))));
        assert!(!Newer.writes(at(None, None), Some(at(Some(9), None))));
        assert!(!Newer.writes(at(Some(10), None), Some(at(None, None))));
        // Only if both sizes are known and differ, whatever the dates.
        assert!(Size.writes(at(Some(1), Some(4)), Some(at(Some(9), Some(3)))));
        assert!(!Size.writes(at(Some(10), Some(3)), Some(at(Some(9), Some(3)))));
        assert!(!Size.writes(at(None, None), Some(at(None, Some(3)))));
        assert!(!Size.writes(at(None, Some(3)), Some(at(None, None))));
        // Either reason is enough; equal sizes and an older or unknown date leave the target.
        assert!(SizeOrNewer.writes(at(Some(1), Some(4)), Some(at(Some(9), Some(3)))));
        assert!(SizeOrNewer.writes(at(Some(10), Some(3)), Some(at(Some(9), Some(3)))));
        assert!(!SizeOrNewer.writes(at(Some(9), Some(3)), Some(at(Some(9), Some(3)))));
        assert!(!SizeOrNewer.writes(at(None, Some(3)), Some(at(Some(9), Some(3)))));
        let parsed: Vec<FolderPolicy> =
            serde_json::from_str(r#"["overwrite","skip","newer","size","sizeOrNewer"]"#).unwrap();
        assert_eq!(parsed, [Overwrite, Skip, Newer, Size, SizeOrNewer]);
        assert!(serde_json::from_str::<FolderPolicy>(r#""ask""#).is_err());
    }

    #[test]
    fn folder_transfer_skips_only_per_entry_errors() {
        use std::io::{Error, ErrorKind};
        assert!(skippable(&entry_io_err(Error::from(
            ErrorKind::PermissionDenied
        ))));
        assert!(skippable(&entry_io_err(Error::from(ErrorKind::NotFound))));
        // A full disk, a dropped connection, cancel and pause abort the whole transfer.
        assert!(!skippable(&entry_io_err(Error::from(
            ErrorKind::StorageFull
        ))));
        assert!(!skippable(&crate::err!(
            "err.sftp.error",
            error = "connection lost"
        )));
        assert!(!skippable(CANCELLED));
        assert!(!skippable(PAUSED));
        // A link or a folder on the server in place of one file does not stop the other files.
        assert!(skippable(SPECIAL_ENTRY));
        assert!(skippable(&crate::err!(
            "err.fs.targetIsDir",
            path = "/srv/a"
        )));
        // A file another program has open on Windows (an Outlook archive, a database)
        #[cfg(windows)]
        assert!(skippable(&entry_io_err(Error::from_raw_os_error(32))));
        assert!(skippable(&crate::err!("err.fs.locked", error = "32")));

        assert_eq!(skipped_result(&[], &["/srv/a"]), Ok(()));
        let local = if cfg!(windows) {
            r"C:\Users\alice\up"
        } else {
            "/home/alice/up"
        };
        let in_local = if cfg!(windows) {
            "C:\\Users\\alice\\up\\x\\b\u{fffd}.txt"
        } else {
            "/home/alice/up/x/b\u{fffd}.txt"
        };
        let skipped: Vec<(String, String)> = [
            ("/srv/a/denied", "err.fs.denied"),
            (in_local, "err.fs.notUtf8"),
            ("/elsewhere/sub", "err.fs.notFound"),
            ("/srv/a/x/y", "err.fs.denied"),
        ]
        .map(|(p, e)| (p.into(), e.into()))
        .into();
        let err = skipped_result(&skipped, &["/srv/a/", local]).unwrap_err();
        let (key, params) = err.split_once('|').unwrap();
        assert_eq!(key, "err.sftp.skipped");
        let params: serde_json::Value = serde_json::from_str(params).unwrap();
        assert_eq!(params["count"], "4");
        assert_eq!(params["names"], "denied, b\u{fffd}.txt, sub");
        // Paths relative to the source or target folder, `/`-separated; one outside both stays whole.
        let items: serde_json::Value =
            serde_json::from_str(params["items"].as_str().unwrap()).unwrap();
        assert_eq!(
            items,
            serde_json::json!([
                { "rel": "denied", "error": "err.fs.denied" },
                { "rel": "x/b\u{fffd}.txt", "error": "err.fs.notUtf8" },
                { "rel": "/elsewhere/sub", "error": "err.fs.notFound" },
                { "rel": "x/y", "error": "err.fs.denied" },
            ])
        );
        // A root that is a prefix of the other ("/" or /data → /data/backup/data): the longer one gives `rel`.
        let rels = |roots: &[&str], paths: &[&str]| {
            let skipped: Vec<(String, String)> = paths
                .iter()
                .map(|p| (p.to_string(), "err.fs.denied".into()))
                .collect();
            let err = skipped_err("err.sftp.skipped", &skipped, roots);
            let params: serde_json::Value =
                serde_json::from_str(err.split_once('|').unwrap().1).unwrap();
            let items: Vec<serde_json::Value> =
                serde_json::from_str(params["items"].as_str().unwrap()).unwrap();
            items
                .iter()
                .map(|i| i["rel"].as_str().unwrap().to_string())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            rels(
                &["/data", "/data/backup/data"],
                &["/data/backup/data/x", "/data/y"]
            ),
            ["x", "y"]
        );
        assert_eq!(
            rels(&["/", "/home/alice/dl"], &["/home/alice/dl/a", "/b/c"]),
            ["a", "b/c"]
        );
    }

    #[test]
    fn server_and_disk_errors_name_the_cause() {
        use russh_sftp::protocol::Status;
        let status = |status_code, msg: &str| {
            sftp_err(SftpError::Status(Status {
                id: 0,
                status_code,
                error_message: msg.into(),
                language_tag: String::new(),
            }))
        };
        // The keys a folder transfer skips on stay exactly as they were.
        assert_eq!(
            status(StatusCode::PermissionDenied, "denied"),
            "err.fs.denied"
        );
        assert_eq!(status(StatusCode::NoSuchFile, "gone"), "err.fs.notFound");
        for (msg, key) in [
            ("No space left on device", "err.sftp.noSpace"),
            ("write failed: ENOSPC", "err.sftp.noSpace"),
            ("Disk full", "err.sftp.noSpace"),
            ("Disk quota exceeded", "err.sftp.quota"),
            ("Read-only file system", "err.sftp.readOnly"),
            ("EROFS", "err.sftp.readOnly"),
        ] {
            let e = status(StatusCode::Failure, msg);
            assert_eq!(e, crate::types::tr_err(key, &[("reply", &msg)]));
            assert!(!skippable(&e), "{e}");
        }
        assert!(status(StatusCode::Failure, "Failure").starts_with("err.sftp.error|"));
        assert!(status(StatusCode::Failure, "").starts_with("err.sftp.error|"));

        use std::io::{Error, ErrorKind};
        assert!(io_err(Error::from(ErrorKind::StorageFull)).starts_with("err.fs.diskFull|"));
        let full = if cfg!(windows) { 112 } else { 28 };
        assert!(io_err(Error::from_raw_os_error(full)).starts_with("err.fs.diskFull|"));
        assert_eq!(
            io_err(Error::from_raw_os_error(32)).starts_with("err.fs.locked|"),
            cfg!(windows)
        );
        assert!(io_err(Error::from(ErrorKind::Other)).starts_with("err.fs.error|"));
        // A full disk still aborts a folder transfer.
        assert!(!skippable(&entry_io_err(Error::from_raw_os_error(full))));
    }

    #[test]
    fn exec_errors_name_a_cause() {
        // The locale text has an {error} placeholder
        let e = check_exec_status(None, b"").unwrap_err();
        assert!(
            e.starts_with("err.sftp.error|") && e.contains(r#""error":"#),
            "{e}"
        );
    }

    /// The archive gets its final name only when it is complete.
    #[cfg(unix)]
    #[test]
    fn archive_command_leaves_no_partial_archive() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().to_str().unwrap();
        std::fs::create_dir_all(d.path().join("it's")).unwrap();
        std::fs::write(d.path().join("it's/a.txt"), "a").unwrap();
        let run = |names: &[&str], archive: &str| {
            let names: Vec<String> = names.iter().map(|n| n.to_string()).collect();
            let cmd = archive_command(dir, &names, None, archive, ".xaxa-1.part");
            std::process::Command::new("sh")
                .args(["-c", &cmd])
                .output()
                .unwrap()
        };
        let names = || {
            let mut v: Vec<_> = std::fs::read_dir(dir)
                .unwrap()
                .map(|e| e.unwrap().file_name().into_string().unwrap())
                .collect();
            v.sort();
            v
        };
        for archive in ["-x.tar.gz", "b.tar"] {
            let out = run(&["it's"], archive);
            assert!(out.status.success(), "{out:?}");
        }
        assert_eq!(names(), ["-x.tar.gz", "b.tar", "it's"]);
        // An existing archive is replaced, also by zip, which would otherwise append ".zip" or add to the old one
        if std::process::Command::new("zip").arg("-v").output().is_ok() {
            std::fs::write(d.path().join("c.ZIP"), "not a zip file").unwrap();
            let out = run(&["it's"], "c.ZIP");
            assert!(out.status.success(), "{out:?}");
            assert!(
                std::fs::read(d.path().join("c.ZIP"))
                    .unwrap()
                    .starts_with(b"PK")
            );
            std::fs::remove_file(d.path().join("c.ZIP")).unwrap();
        }
        // tar fails: the old archive stays, the temp file goes, the error text arrives
        std::fs::write(d.path().join("b.tar"), "old").unwrap();
        let script = archive_command(dir, &["it's".into()], None, "b.tar", ".xaxa-1.part").replace(
            "tar -cf",
            "false; echo cut >&2; sh -c 'echo half > \"$0\"; exit 2'",
        );
        let out = std::process::Command::new("sh")
            .args(["-c", &script])
            .output()
            .unwrap();
        assert_eq!(out.status.code(), Some(2));
        assert_eq!(out.stderr, b"cut\n");
        assert_eq!(
            std::fs::read_to_string(d.path().join("b.tar")).unwrap(),
            "old"
        );
        // A folder of that name is not filled with the archive
        std::fs::create_dir(d.path().join("d.tar")).unwrap();
        assert!(!run(&["it's"], "d.tar").status.success());
        assert_eq!(
            std::fs::read_dir(d.path().join("d.tar")).unwrap().count(),
            0
        );
        assert_eq!(names(), ["-x.tar.gz", "b.tar", "d.tar", "it's"]);
    }

    /// Names from the input reach tar and zip as they are: no option, no pattern, nothing trimmed or split.
    #[cfg(unix)]
    #[test]
    fn archive_names_from_the_input_are_taken_literally() {
        use std::io::{Seek as _, Write as _};
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().to_str().unwrap();
        let mut names: Vec<String> = [
            "-rf",
            "--exclude=*",
            "-C",
            " lead",
            "trail ",
            "it's",
            "*",
            "@",
            "a\\b",
            "\"q\"",
            // Letters without a combining mark: tar on macOS writes others decomposed
            "ı ø",
            "sub",
        ]
        .map(String::from)
        .into();
        for name in names.iter().filter(|n| *n != "sub") {
            std::fs::write(d.path().join(name), "x").unwrap();
        }
        std::fs::create_dir(d.path().join("sub")).unwrap();
        std::fs::write(d.path().join("sub/f"), "x").unwrap();
        std::fs::write(d.path().join("not selected"), "x").unwrap();
        // `cut`: how much of the input does not arrive
        let run = |names: &[String], archive: &str, cut: usize| {
            let list = archive_names(names, archive.ends_with(".zip")).unwrap();
            let mut input = tempfile::tempfile().unwrap();
            input.write_all(&list[..list.len() - cut]).unwrap();
            input.rewind().unwrap();
            let cmd = archive_command(dir, names, Some(list.len()), archive, ".xaxa-1.part");
            std::process::Command::new("sh")
                .args(["-c", &cmd])
                .stdin(input)
                .output()
                .unwrap()
        };
        let pack = |names: &[String], archive: &str| {
            let out = run(names, archive, 0);
            assert!(out.status.success(), "{archive}: {out:?}");
        };
        let unpacked = |tool: &str, args: &[&str]| {
            let out = tempfile::tempdir().unwrap();
            let done = std::process::Command::new(tool)
                .args(args)
                .current_dir(out.path())
                .status()
                .unwrap();
            assert!(done.success());
            assert!(out.path().join("sub/f").is_file());
            let mut v: Vec<_> = std::fs::read_dir(out.path())
                .unwrap()
                .map(|e| e.unwrap().file_name().into_string().unwrap())
                .collect();
            v.sort();
            v
        };
        names.sort();
        if std::process::Command::new("zip").arg("-v").output().is_ok() {
            pack(&names, "a.zip");
            let zip = d.path().join("a.zip");
            assert_eq!(unpacked("unzip", &["-q", zip.to_str().unwrap()]), names);
        }
        for bad in ["a\nb", "a\rb"] {
            let e = archive_names(&[bad.into()], true).unwrap_err();
            assert!(e.starts_with("err.sftp.archiveLineBreak|"), "{e}");
        }
        // tar takes a name with a line break too
        names.push("a\nb".into());
        names.sort();
        std::fs::write(d.path().join("a\nb"), "x").unwrap();
        // shortcut: only GNU tar and bsdtar read names this way; skipped where the local tar cannot.
        let reads = ["--null", "-cf", "/dev/null", "-T", "/dev/null"];
        if std::process::Command::new("tar")
            .args(reads)
            .status()
            .is_ok_and(|s| s.success())
        {
            pack(&names, "a.tar.gz");
            let tar = d.path().join("a.tar.gz");
            assert_eq!(unpacked("tar", &["-xzf", tar.to_str().unwrap()]), names);
        }
        // The connection broke off before all names arrived: no archive with files missing
        std::fs::write(d.path().join("old.tar"), "old").unwrap();
        for archive in ["cut.tar", "cut.zip", "old.tar"] {
            let out = run(&["sub".into(), "@".into()], archive, 4);
            assert_eq!(out.status.code(), Some(2), "{archive}: {out:?}");
        }
        assert_eq!(std::fs::read(d.path().join("old.tar")).unwrap(), b"old");
        let left = std::fs::read_dir(dir).unwrap().map(|e| e.unwrap());
        let mut left = left.map(|e| e.file_name().into_string().unwrap());
        assert!(!left.any(|n| n.starts_with("cut") || n.contains(".part")));
    }

    #[tokio::test(start_paused = true)]
    async fn a_disconnect_waits_only_for_stopping_transfers_of_its_connection() {
        let st = SftpState::default();
        let waited = async |conn: &str| {
            let start = tokio::time::Instant::now();
            settle_transfers(&st, conn).await;
            start.elapsed()
        };
        assert_eq!(waited("c1").await, Duration::ZERO);
        let upload = run_transfer(&st, "t1", &["c1", "c2"], |_| async {
            tokio::time::sleep(Duration::from_millis(500)).await;
            Ok(())
        });
        let checks = async {
            tokio::task::yield_now().await;
            // Still running: the connection was closed under it, there is nothing to wait for
            assert_eq!(waited("c1").await, Duration::ZERO);
            set_state(&st, "t1", CANCEL);
            assert_eq!(waited("c3").await, Duration::ZERO);
            let t = waited("c2").await;
            assert!(
                t >= Duration::from_millis(400) && t < Duration::from_millis(600),
                "{t:?}"
            );
        };
        let (r, ()) = tokio::join!(upload, checks);
        r.unwrap();
        // A transfer that never ends holds the disconnect back only for the limit
        let stuck = run_transfer(&st, "t2", &["c1"], |_| std::future::pending());
        let checks = async {
            tokio::task::yield_now().await;
            set_state(&st, "t2", PAUSE);
            assert!(waited("c1").await <= SETTLE_TIMEOUT + Duration::from_millis(50));
        };
        tokio::select! { _ = stuck => unreachable!(), () = checks => {} }
    }

    #[test]
    fn tar_flag_matches_extension() {
        assert_eq!(tar_compress_flag("a.tar"), "");
        assert_eq!(tar_compress_flag("a.TAR.XZ"), "J");
        assert_eq!(tar_compress_flag("a.tbz2"), "j");
        assert_eq!(tar_compress_flag("a.tar.gz"), "z");
        assert_eq!(tar_compress_flag("a.tgz"), "z");
    }

    #[test]
    fn sibling_names_stay_within_name_max() {
        assert_eq!(
            sibling("/d/a.txt", ".xaxa-", ".part"),
            "/d/.xaxa-a.txt.part"
        );
        assert_eq!(sibling("a", ".", ".tmp"), ".a.tmp");
        let long = format!("/d/{}", "ç".repeat(127));
        let part = sibling(&long, ".xaxa-", &format!("{}.part", Uuid::new_v4()));
        let file = part.strip_prefix("/d/").unwrap();
        assert!(file.len() <= 255 && file.len() > 250, "{}", file.len());
        assert!(file.starts_with(".xaxa-ç") && file.ends_with(".part"));
    }

    #[test]
    fn compatibility_limits_packets_and_pipeline() {
        let c = session_config(true, Duration::from_secs(1));
        assert_eq!((c.max_packet_len, c.max_write_packet_len), (32768, 32768));
        assert_eq!((c.max_concurrent_reads, c.max_concurrent_writes), (1, 1));
        assert_eq!(
            session_config(false, Duration::ZERO).max_concurrent_reads,
            32
        );
    }

    #[test]
    fn read_depth_grows_on_long_links() {
        assert_eq!(read_depth(Duration::ZERO), 32);
        assert_eq!(read_depth(Duration::from_millis(29)), 32);
        assert_eq!(read_depth(Duration::from_millis(30)), 64);
        assert_eq!(read_depth(Duration::from_millis(400)), 64);
    }

    #[test]
    fn self_copy_detection() {
        assert!(is_same_or_under("/a/b", "/a/b"));
        assert!(is_same_or_under("/a/b/", "/a/b/c"));
        assert!(is_same_or_under("/", "/x"));
        assert!(!is_same_or_under("/a/b", "/a/bc"));
    }

    #[test]
    fn old_parts_json_loads_without_mtime() {
        // Old-version entry: no mtime, so it is not resumed (the part is rewritten from scratch).
        let old = r#"{"t":{"Remote":{"conn_id":"c","target":"/x","path":"/.x.part"}}}"#;
        let map: HashMap<String, Part> = serde_json::from_str(old).unwrap();
        assert!(matches!(
            &map["t"],
            Part::Remote {
                src_mtime: None,
                src_size: None,
                ..
            }
        ));
        assert!(!same_mtime(None, Some(5)));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn download_part_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join(".xaxa-1.part");
        drop(create_part(&p).await.unwrap());
        assert_eq!(
            std::fs::metadata(&p).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(create_part(&p).await.is_err());
    }

    #[test]
    fn base64_encodes_rfc4648_vectors() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foob"), "Zm9vYg==");
        assert_eq!(encode_base64(b"fooba"), "Zm9vYmE=");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
        assert_eq!(encode_base64(&[0x00, 0xFF, 0x80]), "AP+A");
    }

    #[test]
    fn shell_quote_neutralizes_injection_metachars() {
        assert_eq!(shell_quote("plain"), "'plain'");
        assert_eq!(shell_quote(""), "''");
        assert_eq!(shell_quote("a'b"), "'a'\\''b'");
        assert_eq!(
            shell_quote("$(id); `whoami` | cat"),
            "'$(id); `whoami` | cat'"
        );
        assert_eq!(shell_quote("line1\nrm -rf /"), "'line1\nrm -rf /'");
    }

    /// In-memory SFTP server: `fs` maps absolute paths to attributes (the type is in `permissions`); every SETSTAT
    /// is logged with the attributes as the server received them.
    struct FakeSftp {
        fs: std::collections::BTreeMap<String, FileAttributes>,
        listed: std::collections::HashSet<String>,
        setstat: Arc<Mutex<Vec<(String, FileAttributes)>>>,
    }

    impl FakeSftp {
        fn get(&self, id: u32, path: &str) -> Result<russh_sftp::protocol::Attrs, StatusCode> {
            let attrs = self.fs.get(path).cloned().ok_or(StatusCode::NoSuchFile)?;
            Ok(russh_sftp::protocol::Attrs { id, attrs })
        }
    }

    fn ok_status(id: u32) -> Status {
        Status {
            id,
            status_code: StatusCode::Ok,
            error_message: String::new(),
            language_tag: String::new(),
        }
    }

    impl russh_sftp::server::Handler for FakeSftp {
        type Error = StatusCode;

        fn unimplemented(&self) -> StatusCode {
            StatusCode::OpUnsupported
        }

        async fn opendir(
            &mut self,
            id: u32,
            path: String,
        ) -> Result<russh_sftp::protocol::Handle, StatusCode> {
            self.listed.remove(&path);
            Ok(russh_sftp::protocol::Handle {
                id,
                handle: path.into(),
            })
        }

        async fn readdir(
            &mut self,
            id: u32,
            handle: russh_sftp::protocol::SftpHandle,
        ) -> Result<russh_sftp::protocol::Name, StatusCode> {
            let dir = String::from_utf8_lossy(handle.as_ref()).into_owned();
            if !self.listed.insert(dir.clone()) {
                return Err(StatusCode::Eof);
            }
            let prefix = format!("{}/", dir.trim_end_matches('/'));
            let files = self
                .fs
                .iter()
                .filter_map(|(p, a)| {
                    let name = p.strip_prefix(&prefix).filter(|n| !n.contains('/'))?;
                    Some(russh_sftp::protocol::File::new(name, a.clone()))
                })
                .collect();
            Ok(russh_sftp::protocol::Name { id, files })
        }

        async fn close(
            &mut self,
            id: u32,
            _: russh_sftp::protocol::SftpHandle,
        ) -> Result<Status, StatusCode> {
            Ok(ok_status(id))
        }

        async fn lstat(
            &mut self,
            id: u32,
            path: String,
        ) -> Result<russh_sftp::protocol::Attrs, StatusCode> {
            self.get(id, &path)
        }

        async fn stat(
            &mut self,
            id: u32,
            path: String,
        ) -> Result<russh_sftp::protocol::Attrs, StatusCode> {
            self.get(id, &path)
        }

        async fn setstat(
            &mut self,
            id: u32,
            path: String,
            attrs: FileAttributes,
        ) -> Result<Status, StatusCode> {
            self.get(id, &path)?;
            self.setstat.lock().unwrap().push((path, attrs));
            Ok(ok_status(id))
        }
    }

    fn fake_attrs(mode: u32, uid: u32, gid: u32) -> FileAttributes {
        FileAttributes {
            size: Some(1),
            uid: Some(uid),
            gid: Some(gid),
            permissions: Some(mode),
            ..Default::default()
        }
    }

    /// A client session to a `FakeSftp` holding `entries` (path, mode, uid, gid) and the server's SETSTAT log.
    async fn fake_session(
        entries: &[(&str, u32, u32, u32)],
    ) -> (Arc<SftpSession>, Arc<Mutex<Vec<(String, FileAttributes)>>>) {
        let (client, server) = tokio::io::duplex(1 << 16);
        let setstat = Arc::new(Mutex::new(Vec::new()));
        let fs = entries
            .iter()
            .map(|&(p, mode, uid, gid)| (p.to_string(), fake_attrs(mode, uid, gid)))
            .collect();
        russh_sftp::server::run(
            server,
            FakeSftp {
                fs,
                listed: Default::default(),
                setstat: setstat.clone(),
            },
        )
        .await;
        (Arc::new(SftpSession::new(client).await.unwrap()), setstat)
    }

    #[tokio::test]
    async fn folder_copy_reports_links_and_special_files_as_skipped() {
        let (s, _) = fake_session(&[
            ("/src", 0o040755, 1000, 1000),
            ("/src/a.txt", 0o100644, 1000, 1000),
            ("/src/link", 0o120777, 1000, 1000),
            ("/src/pipe", 0o010644, 1000, 1000),
            ("/src/sub", 0o040755, 1000, 1000),
            ("/src/sub/b.txt", 0o100644, 1000, 1000),
        ])
        .await;
        let plan = plan_remote_copy(&Arc::default(), |_| {}, &s, "/src", "/dst", false, 4)
            .await
            .unwrap();
        let files: Vec<&str> = plan.files.iter().map(|f| f.0.as_str()).collect();
        assert_eq!(files, ["/src/a.txt", "/src/sub/b.txt"]);
        let mut skipped = plan.skipped.clone();
        skipped.sort();
        assert_eq!(
            skipped,
            [
                ("/src/link".to_string(), SPECIAL_ENTRY.to_string()),
                ("/src/pipe".to_string(), SPECIAL_ENTRY.to_string()),
            ]
        );
    }

    #[test]
    fn fill_owner_keeps_the_unchanged_id() {
        let current = fake_attrs(0o100644, 1000, 1001);
        let uid_only = FileAttributes {
            uid: Some(42),
            ..Default::default()
        };
        let filled = fill_owner(uid_only.clone(), &current).unwrap();
        assert_eq!((filled.uid, filled.gid), (Some(42), Some(1001)));
        let gid_only = FileAttributes {
            gid: Some(7),
            ..Default::default()
        };
        let filled = fill_owner(gid_only, &current).unwrap();
        assert_eq!((filled.uid, filled.gid), (Some(1000), Some(7)));
        // An owner the server did not report is never guessed (it would become root).
        assert!(fill_owner(uid_only, &FileAttributes::default()).is_none());
    }

    #[tokio::test]
    async fn chown_with_one_id_keeps_the_other_on_every_file() {
        let (s, setstat) = fake_session(&[
            ("/d", 0o040755, 1000, 1000),
            ("/d/a", 0o100644, 1000, 1001),
            ("/d/b", 0o100644, 1000, 1002),
        ])
        .await;
        let st = SftpState::default();
        let uid_only = FileAttributes {
            uid: Some(42),
            ..Default::default()
        };
        apply_metadata_recursive(
            &st,
            "c",
            &s,
            "/d".into(),
            uid_only,
            true,
            &Arc::new(Op::silent()),
            4,
        )
        .await
        .unwrap();
        let mut owners: Vec<(String, Option<u32>, Option<u32>)> = setstat
            .lock()
            .unwrap()
            .iter()
            .map(|(p, a)| (p.clone(), a.uid, a.gid))
            .collect();
        owners.sort();
        assert_eq!(
            owners,
            [
                ("/d".into(), Some(42), Some(1000)),
                ("/d/a".into(), Some(42), Some(1001)),
                ("/d/b".into(), Some(42), Some(1002)),
            ]
        );
    }

    /// In-memory SFTP server with file contents (no extensions: renames go through plain RENAME). `race` is written to
    /// its path when the first WRITE reaches another file: a client changing the target while a temp file uploads.
    struct MemSftp {
        files: Arc<Mutex<std::collections::BTreeMap<String, Vec<u8>>>>,
        race: Option<(String, Vec<u8>)>,
        /// uid and gid of each file, if reported. New files belong to 1000:1000, which may change only the group.
        owners: Option<MemOwners>,
        fsyncs: Arc<AtomicU64>,
    }

    type MemOwners = Arc<Mutex<HashMap<String, (u32, u32)>>>;

    /// Content of a symlink in `MemSftp`, followed by its target
    const MEM_LINK: &[u8] = b"\0link:";

    impl russh_sftp::server::Handler for MemSftp {
        type Error = StatusCode;

        fn unimplemented(&self) -> StatusCode {
            StatusCode::OpUnsupported
        }

        async fn init(
            &mut self,
            _version: u32,
            _ext: HashMap<String, String>,
        ) -> Result<russh_sftp::protocol::Version, StatusCode> {
            let mut version = russh_sftp::protocol::Version::new();
            version
                .extensions
                .insert(russh_sftp::extensions::FSYNC.into(), "1".into());
            Ok(version)
        }

        async fn extended(
            &mut self,
            id: u32,
            request: String,
            _data: Vec<u8>,
        ) -> Result<russh_sftp::protocol::Packet, StatusCode> {
            if request != russh_sftp::extensions::FSYNC {
                return Err(StatusCode::OpUnsupported);
            }
            self.fsyncs.fetch_add(1, Ordering::SeqCst);
            Ok(russh_sftp::protocol::Packet::Status(ok_status(id)))
        }

        async fn open(
            &mut self,
            id: u32,
            path: String,
            flags: OpenFlags,
            _: FileAttributes,
        ) -> Result<russh_sftp::protocol::Handle, StatusCode> {
            let mut files = self.files.lock().unwrap();
            if flags.contains(OpenFlags::CREATE) {
                if flags.contains(OpenFlags::EXCLUDE) && files.contains_key(&path) {
                    return Err(StatusCode::Failure);
                }
                files.entry(path.clone()).or_default();
                if let Some(owners) = &self.owners {
                    owners
                        .lock()
                        .unwrap()
                        .entry(path.clone())
                        .or_insert((1000, 1000));
                }
            } else if !files.contains_key(&path) {
                return Err(StatusCode::NoSuchFile);
            }
            Ok(russh_sftp::protocol::Handle {
                id,
                handle: path.into(),
            })
        }

        async fn close(
            &mut self,
            id: u32,
            _: russh_sftp::protocol::SftpHandle,
        ) -> Result<Status, StatusCode> {
            Ok(ok_status(id))
        }

        async fn read(
            &mut self,
            id: u32,
            handle: russh_sftp::protocol::SftpHandle,
            offset: u64,
            len: u32,
        ) -> Result<russh_sftp::protocol::Data, StatusCode> {
            let path = String::from_utf8_lossy(handle.as_ref()).into_owned();
            let files = self.files.lock().unwrap();
            let data = files.get(&path).ok_or(StatusCode::NoSuchFile)?;
            let start = (offset as usize).min(data.len());
            if start == data.len() {
                return Err(StatusCode::Eof);
            }
            let end = (start + len as usize).min(data.len());
            Ok(russh_sftp::protocol::Data {
                id,
                data: data[start..end].to_vec(),
            })
        }

        async fn write(
            &mut self,
            id: u32,
            handle: russh_sftp::protocol::SftpHandle,
            offset: u64,
            data: Vec<u8>,
        ) -> Result<Status, StatusCode> {
            let path = String::from_utf8_lossy(handle.as_ref()).into_owned();
            let mut files = self.files.lock().unwrap();
            if self.race.as_ref().is_some_and(|(p, _)| *p != path)
                && let Some((p, theirs)) = self.race.take()
            {
                files.insert(p, theirs);
            }
            let file = files.get_mut(&path).ok_or(StatusCode::NoSuchFile)?;
            let end = offset as usize + data.len();
            if file.len() < end {
                file.resize(end, 0);
            }
            file[offset as usize..end].copy_from_slice(&data);
            Ok(ok_status(id))
        }

        async fn stat(
            &mut self,
            id: u32,
            path: String,
        ) -> Result<russh_sftp::protocol::Attrs, StatusCode> {
            let files = self.files.lock().unwrap();
            let data = files.get(&path).ok_or(StatusCode::NoSuchFile)?;
            let owner = self.owners.as_ref().map(|o| o.lock().unwrap()[&path]);
            let link = data.starts_with(MEM_LINK);
            Ok(russh_sftp::protocol::Attrs {
                id,
                attrs: FileAttributes {
                    size: Some(data.len() as u64),
                    permissions: Some(if link { 0o120777 } else { 0o100644 }),
                    uid: owner.map(|o| o.0),
                    gid: owner.map(|o| o.1),
                    ..Default::default()
                },
            })
        }

        async fn lstat(
            &mut self,
            id: u32,
            path: String,
        ) -> Result<russh_sftp::protocol::Attrs, StatusCode> {
            self.stat(id, path).await
        }

        async fn setstat(
            &mut self,
            id: u32,
            path: String,
            attrs: FileAttributes,
        ) -> Result<Status, StatusCode> {
            if let (Some(owners), Some(uid), Some(gid)) = (&self.owners, attrs.uid, attrs.gid) {
                let mut owners = owners.lock().unwrap();
                let owner = owners.get_mut(&path).ok_or(StatusCode::NoSuchFile)?;
                if owner.0 != uid {
                    return Err(StatusCode::PermissionDenied);
                }
                owner.1 = gid;
            }
            Ok(ok_status(id))
        }

        async fn symlink(
            &mut self,
            id: u32,
            target: String,
            path: String,
        ) -> Result<Status, StatusCode> {
            let mut files = self.files.lock().unwrap();
            if files.contains_key(&path) {
                return Err(StatusCode::Failure);
            }
            files.insert(path, [MEM_LINK, target.as_bytes()].concat());
            Ok(ok_status(id))
        }

        async fn readlink(
            &mut self,
            id: u32,
            path: String,
        ) -> Result<russh_sftp::protocol::Name, StatusCode> {
            let files = self.files.lock().unwrap();
            let target = files
                .get(&path)
                .and_then(|d| d.strip_prefix(MEM_LINK))
                .ok_or(StatusCode::Failure)?;
            let target = String::from_utf8_lossy(target).into_owned();
            Ok(russh_sftp::protocol::Name {
                id,
                files: vec![russh_sftp::protocol::File::dummy(target)],
            })
        }

        async fn realpath(
            &mut self,
            id: u32,
            path: String,
        ) -> Result<russh_sftp::protocol::Name, StatusCode> {
            Ok(russh_sftp::protocol::Name {
                id,
                files: vec![russh_sftp::protocol::File::dummy(path)],
            })
        }

        async fn rename(
            &mut self,
            id: u32,
            from: String,
            to: String,
        ) -> Result<Status, StatusCode> {
            let mut files = self.files.lock().unwrap();
            let data = files.remove(&from).ok_or(StatusCode::NoSuchFile)?;
            if let Some(owners) = &self.owners {
                let mut owners = owners.lock().unwrap();
                let owner = owners.remove(&from).ok_or(StatusCode::NoSuchFile)?;
                owners.insert(to.clone(), owner);
            }
            files.insert(to, data);
            Ok(ok_status(id))
        }

        async fn remove(&mut self, id: u32, path: String) -> Result<Status, StatusCode> {
            self.files.lock().unwrap().remove(&path);
            Ok(ok_status(id))
        }
    }

    type MemFiles = Arc<Mutex<std::collections::BTreeMap<String, Vec<u8>>>>;

    async fn mem_session(
        files: &[(&str, &[u8])],
        race: Option<(&str, &[u8])>,
    ) -> (SftpSession, MemFiles) {
        let (s, fs, _) = mem_session_with_fsync(files, race).await;
        (s, fs)
    }

    async fn mem_session_with_fsync(
        files: &[(&str, &[u8])],
        race: Option<(&str, &[u8])>,
    ) -> (SftpSession, MemFiles, Arc<AtomicU64>) {
        mem_session_owned_full(files, race, None).await
    }

    async fn mem_session_owned(
        files: &[(&str, &[u8])],
        race: Option<(&str, &[u8])>,
        owners: Option<MemOwners>,
    ) -> (SftpSession, MemFiles) {
        let (s, fs, _) = mem_session_owned_full(files, race, owners).await;
        (s, fs)
    }

    async fn mem_session_owned_full(
        files: &[(&str, &[u8])],
        race: Option<(&str, &[u8])>,
        owners: Option<MemOwners>,
    ) -> (SftpSession, MemFiles, Arc<AtomicU64>) {
        let (client, server) = tokio::io::duplex(1 << 16);
        let fs: MemFiles = Arc::new(Mutex::new(
            files
                .iter()
                .map(|(p, d)| (p.to_string(), d.to_vec()))
                .collect(),
        ));
        let fsyncs = Arc::new(AtomicU64::new(0));
        russh_sftp::server::run(
            server,
            MemSftp {
                files: fs.clone(),
                race: race.map(|(p, d)| (p.to_string(), d.to_vec())),
                owners,
                fsyncs: fsyncs.clone(),
            },
        )
        .await;
        (SftpSession::new(client).await.unwrap(), fs, fsyncs)
    }

    fn hash_of(data: &[u8]) -> Baseline<'static> {
        Baseline::Hash {
            len: data.len() as u64,
            hash: fnv(FNV_OFFSET, data),
        }
    }

    /// www-data's file saved by a member of its group: only root may keep the user, but the group stays.
    #[tokio::test]
    async fn replacing_another_users_file_keeps_its_group() {
        let owners = Arc::new(Mutex::new(HashMap::from([("/srv/a.php".into(), (33, 33))])));
        let (s, _) = mem_session_owned(&[("/srv/a.php", b"old")], None, Some(owners.clone())).await;
        write_file(&s, "/srv/a.php".into(), b"new").await.unwrap();
        assert_eq!(owners.lock().unwrap()["/srv/a.php"], (1000, 33));

        // The same for an upload over it
        owners.lock().unwrap().insert("/srv/p".into(), (1000, 1000));
        s.create("/srv/p").await.unwrap();
        let meta = TargetMeta {
            existed: true,
            perms: Some(0o640),
            uid: Some(33),
            gid: Some(33),
        };
        set_part_attrs(&s, "/srv/p", &meta, Some(1)).await;
        assert_eq!(owners.lock().unwrap()["/srv/p"], (1000, 33));
    }

    #[tokio::test]
    async fn a_link_is_created_once_and_a_bad_one_is_not_an_error_of_the_transfer() {
        let (s, fs) = mem_session(&[("/d/a", b"a"), ("/d/taken", b"file")], None).await;
        for _ in 0..2 {
            assert!(remote_link(&s, "a", "/d/link").await.unwrap());
        }
        assert_eq!(s.read_link("/d/link").await.unwrap(), "a");
        // An existing link with another target is refused and kept as it is.
        let r = remote_link(&s, "b", "/d/link").await;
        assert!(matches!(r, Err(SftpError::Status(_))), "{r:?}");
        assert_eq!(s.read_link("/d/link").await.unwrap(), "a");
        // Unsafe, or through another link: not created
        for target in [
            "",
            "../x",
            "/etc/passwd",
            "a/../b",
            "a\\b",
            "C:/x",
            "bad\u{fffd}name",
            ".//a",
            "a//b",
            "link",
        ] {
            assert!(
                !remote_link(&s, target, "/d/new").await.unwrap(),
                "{target:?}"
            );
            assert!(!fs.lock().unwrap().contains_key("/d/new"));
        }
        // A syntactically safe target whose path runs through an existing symlink is refused (final and intermediate).
        s.symlink("/outside", "/d/escape").await.unwrap();
        for target in ["escape", "escape/file"] {
            assert!(
                !remote_link(&s, target, "/d/via").await.unwrap(),
                "{target:?}"
            );
            assert!(!fs.lock().unwrap().contains_key("/d/via"));
        }
        // Something else has the name: refused by the server, left untouched
        let r = remote_link(&s, "a", "/d/taken").await;
        assert!(matches!(r, Err(SftpError::Status(_))), "{r:?}");
        assert_eq!(fs.lock().unwrap()["/d/taken"], b"file");
    }

    /// A source returning Pending between reads must not make the temp-file write flush (and fsync) mid-file; the
    /// completed save flushes exactly once before the rename. A rejected oversize save never replaces the target.
    #[tokio::test]
    async fn text_save_flushes_once_even_when_the_source_is_pending() {
        struct PendingReader {
            chunks: Vec<&'static [u8]>,
            index: usize,
            pending: bool,
        }
        impl AsyncRead for PendingReader {
            fn poll_read(
                mut self: std::pin::Pin<&mut Self>,
                cx: &mut std::task::Context<'_>,
                buf: &mut tokio::io::ReadBuf<'_>,
            ) -> std::task::Poll<std::io::Result<()>> {
                if !self.pending {
                    self.pending = true;
                    cx.waker().wake_by_ref();
                    return std::task::Poll::Pending;
                }
                self.pending = false;
                if self.index == self.chunks.len() {
                    return std::task::Poll::Ready(Ok(()));
                }
                let chunk = self.chunks[self.index];
                let n = chunk.len().min(buf.remaining());
                buf.put_slice(&chunk[..n]);
                if n == chunk.len() {
                    self.index += 1;
                } else {
                    let rest = &chunk[n..];
                    let index = self.index;
                    self.chunks[index] = rest;
                }
                std::task::Poll::Ready(Ok(()))
            }
        }
        let reader = |chunks| PendingReader {
            chunks,
            index: 0,
            pending: false,
        };
        let (s, files, fsyncs) = mem_session_with_fsync(&[("/srv/a.txt", b"old")], None).await;
        write_stream(
            &s,
            "/srv/a.txt",
            &mut reader(vec![b"hello ", b"world"]),
            100,
            None,
        )
        .await
        .unwrap();
        assert_eq!(fsyncs.load(Ordering::SeqCst), 1);
        assert_eq!(files.lock().unwrap()["/srv/a.txt"], b"hello world");

        // One byte over the limit: rejected before the target is replaced and without another flush.
        let before = fsyncs.load(Ordering::SeqCst);
        assert_eq!(
            write_stream(
                &s,
                "/srv/a.txt",
                &mut reader(vec![b"hello world!"]),
                11,
                None,
            )
            .await,
            Err("err.editor.tooBig".into())
        );
        assert_eq!(fsyncs.load(Ordering::SeqCst), before);
        let files = files.lock().unwrap();
        assert_eq!(files["/srv/a.txt"], b"hello world");
        assert_eq!(
            files.len(),
            1,
            "the temp file is removed: {:?}",
            files.keys()
        );
    }

    /// The baseline is compared right before the rename, after the temp file is written: a change made by another
    /// client during the upload is never overwritten, whatever the baseline kind.
    #[tokio::test]
    async fn checked_write_catches_a_change_made_during_the_upload() {
        let base: &[u8] = b"port=1\r\n";
        for baseline in [Baseline::Text("port=1\r\n"), hash_of(base)] {
            let (s, fs) =
                mem_session(&[("/srv/a.conf", base)], Some(("/srv/a.conf", b"theirs"))).await;
            let r = write_stream(&s, "/srv/a.conf", &mut &b"mine"[..], 100, Some(baseline)).await;
            assert_eq!(r, Err("err.editor.conflict".into()), "{baseline:?}");
            let files = fs.lock().unwrap();
            assert_eq!(
                files.get("/srv/a.conf").map(Vec::as_slice),
                Some(&b"theirs"[..])
            );
            assert_eq!(
                files.len(),
                1,
                "the temp file is removed: {:?}",
                files.keys()
            );
        }
        // Unchanged server copy: replaced.
        for baseline in [Baseline::Text("port=1\r\n"), hash_of(base)] {
            let (s, fs) = mem_session(&[("/srv/a.conf", base)], None).await;
            write_stream(&s, "/srv/a.conf", &mut &b"mine"[..], 100, Some(baseline))
                .await
                .unwrap();
            let files = fs.lock().unwrap();
            assert_eq!(
                files.get("/srv/a.conf").map(Vec::as_slice),
                Some(&b"mine"[..])
            );
            assert_eq!(files.len(), 1);
        }
        // Without a baseline (forced overwrite) the race is not checked.
        let (s, fs) = mem_session(&[("/srv/a.conf", base)], Some(("/srv/a.conf", b"theirs"))).await;
        write_stream(&s, "/srv/a.conf", &mut &b"mine"[..], 100, None)
            .await
            .unwrap();
        assert_eq!(
            fs.lock().unwrap().get("/srv/a.conf").map(Vec::as_slice),
            Some(&b"mine"[..])
        );
    }

    /// A text baseline is not held by a server file that became binary or too large: a conflict, not a read error.
    #[tokio::test]
    async fn a_text_baseline_is_not_held_by_binary_or_oversized_content() {
        let big = vec![b'a'; TEXT_LIMIT as usize + 1];
        for theirs in [&b"\xff\xfe"[..], &big] {
            let (s, fs) =
                mem_session(&[("/srv/a.txt", b"text")], Some(("/srv/a.txt", theirs))).await;
            let r = write_stream(
                &s,
                "/srv/a.txt",
                &mut &b"mine"[..],
                100,
                Some(Baseline::Text("text")),
            )
            .await;
            assert_eq!(r, Err("err.editor.conflict".into()));
            assert_eq!(fs.lock().unwrap()["/srv/a.txt"].len(), theirs.len());
        }
        // A file that disappeared is an error of its own.
        let (s, _) = mem_session(&[("/srv/a.txt", b"text")], None).await;
        let r = holds(&s, "/srv/missing", Baseline::Text("text")).await;
        assert!(r.is_err());
        assert_eq!(
            holds(&s, "/srv/a.txt", Baseline::Text("text")).await,
            Ok(true)
        );
        assert_eq!(holds(&s, "/srv/a.txt", hash_of(b"text")).await, Ok(true));
        assert_eq!(holds(&s, "/srv/a.txt", hash_of(b"texT")).await, Ok(false));
        assert_eq!(
            fingerprint(&s, "/srv/a.txt", 2).await.map(|f| f.0),
            Ok(3),
            "reads at most cap + 1 bytes"
        );
    }

    #[test]
    fn sudo_write_command_quotes_special_path_characters() {
        let cmd = build_sudo_write_command("/etc/my config/a'b $HOME `id`", 12);
        assert!(cmd.starts_with("sh -c '"), "{cmd}");
        assert!(
            cmd.ends_with(" sh '/etc/my config/a'\\''b $HOME `id`' 12"),
            "{cmd}"
        );
        assert!(!SUDO_WRITE_SCRIPT.contains('\n'));
    }

    /// Runs the sudo save script locally against a fake `sudo` that behaves like the real one: `-n` fails when a
    /// password is needed, `-S` reads up to three lines as attempts, `cached` keeps a ticket after one success.
    #[cfg(unix)]
    #[test]
    fn sudo_write_script_never_writes_the_password_or_feeds_content_to_sudo() {
        use std::io::Write as _;
        use std::os::unix::fs::PermissionsExt as _;
        use std::process::{Command, Stdio};

        const FAKE_SUDO: &str = r#"#!/bin/sh
n=; v=; k=
while :; do
  case $1 in
    -n) n=1; shift ;;
    -k) k=1; shift ;;
    -S) shift ;;
    -p) shift 2 ;;
    -v) v=1; shift ;;
    --) shift; break ;;
    *) break ;;
  esac
done
need=1
[ "$FAKE_MODE" = nopasswd ] && need=
# ppid: sudo's default without a terminal (timestamp_type=tty), a ticket per parent process
ticket=$FAKE_TICKET
[ "$FAKE_MODE" = ppid ] && ticket=$FAKE_TICKET.$PPID
[ "$FAKE_MODE" != always ] && [ -z "$k" ] && [ -f "$ticket" ] && need=
if [ -n "$need" ]; then
  if [ -n "$n" ]; then echo "sudo: a password is required" >&2; exit 1; fi
  tries=0
  while [ $tries -lt 3 ]; do
    IFS= read -r line || break
    tries=$((tries + 1)); echo try >> "$FAKE_LOG"
    if [ "$line" = "$FAKE_PW" ]; then need=; break; fi
    echo "Sorry, try again." >&2
  done
  if [ -n "$need" ]; then echo "sudo: $tries incorrect password attempts" >&2; exit 1; fi
  [ "$FAKE_MODE" != always ] && : > "$ticket"
fi
[ -n "$v" ] && exit 0
exec "$@"
"#;
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        let sudo = bin.join("sudo");
        std::fs::write(&sudo, FAKE_SUDO).unwrap();
        std::fs::set_permissions(&sudo, std::fs::Permissions::from_mode(0o755)).unwrap();
        let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
        let target = dir.path().join("nginx.conf");
        let log = dir.path().join("log");
        let content = "line1\nline2\nline3\n";
        let mut run = 0;

        // The remote /bin/sh may be dash (Debian) or bash (Fedora, Arch): they fork command substitutions differently,
        // which changes the parent process a per-parent sudo ticket belongs to.
        for shell in ["/bin/sh", "/bin/dash", "/bin/bash"] {
            if !Path::new(shell).exists() {
                continue;
            }
            let sh = bin.join("sh");
            let _ = std::fs::remove_file(&sh);
            std::os::unix::fs::symlink(shell, &sh).unwrap();
            // (sudo mode, password sent, bytes announced beyond the content, saved, password attempts, stderr)
            for (mode, pw, extra, saved, tries, stderr) in [
                ("nopasswd", "s3cret", 0, true, &[0][..], ""),
                ("cached", "s3cret", 0, true, &[1], ""),
                ("ppid", "s3cret", 0, true, &[1, 2], ""),
                ("always", "s3cret", 0, true, &[2], ""),
                ("always", "wrong", 0, false, &[1], "Sorry, try again"),
                ("always", "", 0, false, &[0], "password is required"),
                ("nopasswd", "s3cret", 5, false, &[0], "content incomplete"),
            ] {
                run += 1;
                std::fs::write(&target, "old\n").unwrap();
                let _ = std::fs::remove_file(&log);
                let ticket = dir.path().join(format!("ticket-{run}"));
                let cmd = build_sudo_write_command(target.to_str().unwrap(), content.len() + extra);
                let mut child = Command::new(&sh)
                    .arg("-c")
                    .arg(&cmd)
                    .env("PATH", &path)
                    .env("FAKE_MODE", mode)
                    .env("FAKE_PW", "s3cret")
                    .env("FAKE_LOG", &log)
                    .env("FAKE_TICKET", &ticket)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::null())
                    .stderr(Stdio::piped())
                    .spawn()
                    .unwrap();
                let mut stdin = child.stdin.take().unwrap();
                stdin
                    .write_all(format!("{pw}\n{content}").as_bytes())
                    .unwrap();
                drop(stdin);
                let out = child.wait_with_output().unwrap();
                let case = format!("{shell}: {mode}/{pw}/{extra}");
                assert_eq!(out.status.success(), saved, "{case}");
                let written = std::fs::read_to_string(&target).unwrap();
                assert_eq!(written, if saved { content } else { "old\n" }, "{case}");
                let attempts = std::fs::read_to_string(&log).unwrap_or_default();
                assert!(tries.contains(&attempts.lines().count()), "{case}");
                assert!(
                    String::from_utf8_lossy(&out.stderr).contains(stderr),
                    "{case}: {}",
                    String::from_utf8_lossy(&out.stderr)
                );
            }
        }
    }

    #[test]
    fn sudo_write_validation_checks_path_and_size_cap() {
        assert!(validate_sudo_write_input("/etc/hosts", "127.0.0.1 localhost").is_ok());
        assert_eq!(
            validate_sudo_write_input("", "x").unwrap_err(),
            "err.fs.invalidPath"
        );
        assert_eq!(
            validate_sudo_write_input("/etc/\0hosts", "x").unwrap_err(),
            "err.fs.invalidPath"
        );
        assert_eq!(
            validate_sudo_write_input("/etc/hosts\n", "x").unwrap_err(),
            "err.fs.invalidPath"
        );
        assert_eq!(
            validate_sudo_write_input("/etc/hosts\r", "x").unwrap_err(),
            "err.fs.invalidPath"
        );

        let exact = "a".repeat(TEXT_LIMIT as usize);
        assert!(validate_sudo_write_input("/etc/hosts", &exact).is_ok());
        let too_big = "a".repeat(TEXT_LIMIT as usize + 1);
        assert_eq!(
            validate_sudo_write_input("/etc/hosts", &too_big).unwrap_err(),
            "err.sftp.tooBig"
        );
    }

    #[test]
    fn sudo_write_result_classifies_auth_vs_write_errors() {
        assert!(classify_sudo_write_result(Some(0), b"").is_ok());
        assert_eq!(
            classify_sudo_write_result(Some(1), b"sudo: a password is required\n").unwrap_err(),
            "err.sftp.sudoAuth"
        );
        assert_eq!(
            classify_sudo_write_result(
                Some(1),
                b"Sorry, try again.\nsudo: 3 incorrect password attempts\n"
            )
            .unwrap_err(),
            "err.sftp.sudoAuth"
        );
        let write_err = classify_sudo_write_result(
            Some(1),
            b"tee: /nope/file: No such file or directory\r\n\x07",
        )
        .unwrap_err();
        assert!(write_err.starts_with("err.sftp.write|"));
        assert!(write_err.contains("No such file or directory"));
        assert!(!write_err.contains('\x07'));
        assert!(!write_err.contains('\r'));
    }
}
