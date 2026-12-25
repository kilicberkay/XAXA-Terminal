//! FTP / FTPS (implicit) / FTPES (explicit) backend: connection management, file operations and transfers.
use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures_util::FutureExt;
use serde::{Deserialize, Serialize};
use suppaftp::Status;
use suppaftp::list::ListParser;
use suppaftp::tokio::{
    AsyncFtpStream, AsyncRustlsConnector, AsyncRustlsFtpStream, AsyncRustlsStream,
    AsyncTlsConnector, ImplAsyncFtpStream, TokioTlsStream, TransferStream,
};
use suppaftp::tokio_rustls::TlsConnector as TokioRustlsConnector;
use suppaftp::types::{FileType, FtpError, FtpResult, Mode};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::{Mutex as AsyncMutex, Semaphore, SemaphorePermit, watch};
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crate::net::CONNECT_TIMEOUT;
use crate::ops::Op;
use crate::profiles::Protocol;
use crate::sftp::{
    FolderPolicy, MAX_RECURSIVE_ENTRIES, PAUSED, Part, RUN, SftpState, TEXT_LIMIT, emit_progress,
    io_err, too_many,
};
use crate::tls::{
    RejectedSlot, build_tls_config_for, cert_pin, cert_pin_key, is_cert_fingerprint, pin_cert,
};
use crate::types::{CmdResult, EntryKind, FileEntry, sort_entries};

#[cfg(not(test))]
const OP_TIMEOUT: Duration = Duration::from_secs(30);
// In (e2e) tests, the inactivity timeout scenario finishes within seconds.
#[cfg(test)]
const OP_TIMEOUT: Duration = Duration::from_secs(5);
const QUIT_TIMEOUT: Duration = Duration::from_secs(5);
/// HASH: the server reads the whole file before it answers.
const HASH_TIMEOUT: Duration = Duration::from_secs(60 * 60);
/// A resumed upload waits this long for the server to finish writing what the interrupted session had sent.
const SETTLE_TIMEOUT: Duration = Duration::from_secs(20);
const SETTLE_INTERVAL: Duration = Duration::from_millis(500);
/// How long a folder's listing may answer for the mode of a single transferred file (see known_entry).
const RECENT_LISTING: Duration = Duration::from_secs(60);
/// Passive data connection: a firewall that drops the passive ports would otherwise stall until the OS gives up
/// (~21 s on Windows, OP_TIMEOUT elsewhere) before the active fallback. Covers two lost SYNs on Linux, one on Windows.
#[cfg(not(test))]
const DATA_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
#[cfg(test)]
const DATA_CONNECT_TIMEOUT: Duration = Duration::from_millis(300);
/// Active attempt of the mode probe: a server that cannot connect back may not answer until its own timeout.
#[cfg(not(test))]
const PROBE_ACTIVE_TIMEOUT: Duration = Duration::from_secs(2);
#[cfg(test)]
const PROBE_ACTIVE_TIMEOUT: Duration = Duration::from_millis(300);
/// A passive data connection slower than this (a lost SYN is retransmitted after 1 s) has the modes compared again,
/// at most once per REPROBE_INTERVAL.
const SLOW_CONNECT: Duration = Duration::from_secs(1);
const REPROBE_INTERVAL: Duration = Duration::from_secs(60);
/// Probe results closer than this are a tie (passive wins).
const TIE: Duration = Duration::from_millis(5);
/// Transfer connections per FTP connection: the most parallel transfers the queue runs on one connection.
const MAX_TRANSFER_SESSIONS: usize = 10;
/// Cleanup of transfers and kept partial uploads when a connection is closed on purpose.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(5);
/// NOOP interval on the idle sessions: well below the idle timeouts of IIS (120 s) and vsftpd (300 s).
#[cfg(not(test))]
const KEEPALIVE: Duration = Duration::from_secs(60);
#[cfg(test)]
const KEEPALIVE: Duration = Duration::from_secs(2);
const FTP_TIMEOUT: &str = "err.sftp.timeout";
const FTP_CLOSED: &str = "err.ftp.notFound";
/// The server's 421 (closing the control connection), with its reply: handled like FTP_CLOSED.
const FTP_CLOSED_BY_SERVER: &str = "err.ftp.closedByServer";
const CANCELLED: &str = "err.sftp.cancelled";
/// The app quits: it offers to restore the transfer at the next start (see keep_part).
const QUIT: &str = "quit";
/// A connection dropped by a network error; the detail travels in the `err!` parameter, the session is closed like FTP_CLOSED.
const FTP_LOST: &str = "err.ftp.connectionLost";
/// The data connection could not be established (timeout/refused/unreachable); the session is closed like FTP_LOST, but first
/// it switches modes and retries once (see switch_mode).
const FTP_DATA_UNREACHABLE: &str = "err.ftp.dataUnreachable";
/// The server refused another connection or login: its limit per user or address (see ftp_login_err).
const FTP_TOO_MANY: &str = "err.ftp.tooManyConnections";
/// The limit may have been filled by another client for a moment, so a second login is tried again after this.
const SINGLE_LOGIN_RETRY: Duration = Duration::from_secs(120);
/// A transfer session given back this recently is used again without asking the server first (NOOP).
const FRESH_SESSION: Duration = Duration::from_secs(5);
/// Sessions a folder delete uses, unless the profile limits them.
const DELETE_SESSIONS: usize = 4;
/// Folders listed in one go while a tree is walked: keeps the wait between two progress reports short.
const SCAN_BATCH: usize = 256;

/// The backup's path and the inner error of an `err.ftp.originalMoved` failure.
fn original_moved(error: &str) -> Option<(String, String)> {
    let (key, params) = error.split_once('|')?;
    if key != "err.ftp.originalMoved" {
        return None;
    }
    let params: serde_json::Value = serde_json::from_str(params).ok()?;
    let param = |name| params.get(name)?.as_str().map(str::to_owned);
    Some((param("path")?, param("error")?))
}

fn original_moved_cause(error: &str) -> Option<String> {
    original_moved(error).map(|(_, cause)| cause)
}

/// Whether the error requires closing the session (timeout, closed or network-dropped connection)
fn ends_session(error: &str) -> bool {
    if original_moved_cause(error).is_some_and(|cause| ends_session(&cause)) {
        return true;
    }
    error == FTP_TIMEOUT
        || error == FTP_CLOSED
        || matches!(
            error.split('|').next(),
            Some(FTP_LOST | FTP_DATA_UNREACHABLE | FTP_CLOSED_BY_SERVER)
        )
}

/// Whether the server dropped the control connection (421, reset, EOF): logging in again can fix it.
fn server_closed(error: &str) -> bool {
    error == FTP_CLOSED
        || matches!(
            error.split('|').next(),
            Some(FTP_LOST | FTP_CLOSED_BY_SERVER)
        )
}

/// NOOP with a short timeout; any reply (even an error) means the control connection is alive. Stops early on `closed`.
async fn noop(session: &mut FtpSession, closed: &watch::Sender<bool>) -> CmdResult<()> {
    ftp_step(closed, async {
        tokio::time::timeout(QUIT_TIMEOUT, async {
            match &mut session.stream {
                FtpStream::Plain(s) => s.noop().await,
                FtpStream::Tls(s) => s.noop().await,
            }
            .map_err(ftp_err)
        })
        .await
        .unwrap_or_else(|_| Err(FTP_TIMEOUT.into()))
    })
    .await
}

/// Whether nothing arrived on an idle session: neither the server's goodbye (421) nor the end of the connection.
async fn quiet(session: &FtpSession) -> bool {
    let seen = match &session.stream {
        FtpStream::Plain(s) => s.get_ref().await.peek(&mut [0]).now_or_never(),
        FtpStream::Tls(s) => s.get_ref().await.peek(&mut [0]).now_or_never(),
    };
    seen.is_none()
}

/// The code of the server's reply in an error, if it is one.
fn reply_code(error: &str) -> Option<u16> {
    let params: serde_json::Value = serde_json::from_str(error.split_once('|')?.1).ok()?;
    params.get("code")?.as_str()?.parse().ok()
}

/// Whether the server refuses to set up data connections in the session's mode (a PASV it does not implement, a PORT
/// it does not allow). The command that failed does not say so itself, so it is asked for one that is not used.
async fn data_refused(
    session: &mut FtpSession,
    closed: &watch::Sender<bool>,
    error: &str,
) -> CmdResult<bool> {
    let code = reply_code(error);
    if code == Some(425) && session.active {
        return Ok(true);
    }
    if !matches!(code, Some(425 | 500..=504 | 522 | 550)) {
        return Ok(false);
    }
    async fn ask<T: TokioTlsStream + Send>(
        stream: &mut ImplAsyncFtpStream<T>,
        mode: Option<Mode>,
    ) -> FtpResult<()> {
        let own = stream.get_ref().await.local_addr();
        let (command, status) = match (mode, own.map_err(FtpError::ConnectionError)?) {
            (Some(Mode::ExtendedPassive), _) => ("EPSV".into(), Status::ExtendedPassiveMode),
            (Some(_), _) => ("PASV".into(), Status::PassiveMode),
            (None, std::net::SocketAddr::V4(own)) => {
                let (ip, [high, low]) = (own.ip().to_string(), own.port().to_be_bytes());
                let command = format!("PORT {},{high},{low}", ip.replace('.', ","));
                (command, Status::CommandOk)
            }
            (None, own) => return stream.eprt(own).await,
        };
        stream.custom_command(command, &[status]).await.map(drop)
    }
    let mode = (!session.active).then_some(session.passive);
    let asked = ftp_step(closed, async {
        match &mut session.stream {
            FtpStream::Plain(s) => ask(s, mode).await,
            FtpStream::Tls(s) => ask(s, mode).await,
        }
        .map_err(ftp_err)
    });
    match asked.await {
        Ok(()) => Ok(false),
        Err(e) if ends_session(&e) => Err(e),
        Err(_) => Ok(true),
    }
}

/// `run_in_mode`, and the switch to TLS 1.2 for a server that needs it.
async fn in_mode<T, Op>(
    session: &mut FtpSession,
    closed: &watch::Sender<bool>,
    mode: &DataMode,
    make: impl Fn() -> Op,
) -> CmdResult<T>
where
    Op: AsyncFnOnce(&mut FtpSession, &watch::Sender<bool>) -> CmdResult<T>,
{
    match run_in_mode(session, closed, mode, make).await {
        // Reported as a lost connection, which every caller logs in again after.
        Err(e) if mode.needs_tls12(session, &e) => {
            Err(crate::err!("err.ftp.connectionLost", error = e))
        }
        result => result,
    }
}

/// Runs the operation in the connection's current data mode. If its data connection fails, unless the profile forces
/// active mode, it runs once more in the other mode: FileZilla's "transfer mode fallback". A connection goes over to
/// active mode only if that worked, as it needs a network that lets the server in; it goes back to passive at once.
async fn run_in_mode<T, Op>(
    session: &mut FtpSession,
    closed: &watch::Sender<bool>,
    mode: &DataMode,
    make: impl Fn() -> Op,
) -> CmdResult<T>
where
    Op: AsyncFnOnce(&mut FtpSession, &watch::Sender<bool>) -> CmdResult<T>,
{
    session.set_active(mode.active());
    let error = match make()(session, closed).await {
        Err(e) if !*closed.borrow() => e,
        result => return result,
    };
    let unreachable = error.split('|').next() == Some(FTP_DATA_UNREACHABLE);
    // Without a network the control connection fails the same way: its own NOOP tells.
    if unreachable && !session.active && noop(session, closed).await.is_err() {
        return Err(crate::err!("err.ftp.connectionLost", error = error));
    }
    if mode.forced || !(unreachable || data_refused(session, closed, &error).await?) {
        return Err(error);
    }
    if session.active {
        mode.set_active(false);
        // The server may still owe the reply to a command it could not connect back for: not on this session.
        if unreachable {
            return Err(error);
        }
        session.set_active(false);
        return make()(session, closed).await;
    }
    session.set_active(true);
    let result = make()(session, closed).await;
    if result.is_ok() {
        mode.set_active(true);
    } else {
        session.set_active(mode.active());
    }
    result
}

/// Opens the passive data connection within DATA_CONNECT_TIMEOUT; a timeout maps to FTP_DATA_UNREACHABLE (active
/// fallback). A connection that took longer than SLOW_CONNECT (a lost SYN) asks for the modes to be compared again.
fn passive_connect(
    addr: std::net::SocketAddr,
    mode: Arc<DataMode>,
) -> Pin<Box<dyn Future<Output = FtpResult<tokio::net::TcpStream>> + Send + Sync>> {
    Box::pin(async move {
        let started = Instant::now();
        let stream =
            tokio::time::timeout(DATA_CONNECT_TIMEOUT, tokio::net::TcpStream::connect(addr))
                .await
                .unwrap_or_else(|_| Err(std::io::ErrorKind::TimedOut.into()))
                .map_err(FtpError::ConnectionError)?;
        if started.elapsed() > SLOW_CONNECT {
            mode.slow.store(true, Ordering::Relaxed);
        }
        Ok(stream)
    })
}

fn passive_builder(
    mode: &Arc<DataMode>,
) -> impl Fn(
    std::net::SocketAddr,
) -> Pin<Box<dyn Future<Output = FtpResult<tokio::net::TcpStream>> + Send + Sync>>
+ Send
+ Sync
+ 'static {
    let mode = mode.clone();
    move |addr| passive_connect(addr, mode.clone())
}

/// Compares the data modes on the transfer connection in the background when due (right after connecting to an
/// unknown server, or after a slow passive connection); browsing goes on meanwhile, and the probed session stays
/// open for the next transfer.
fn probe_in_background(connection: &Arc<FtpConnection>, connected: bool) {
    let mode = &connection.params.mode;
    if !(connected || mode.slow.load(Ordering::Relaxed))
        || *connection.closed.borrow()
        || connection.closing.load(Ordering::Relaxed)
        || !mode.probe_due()
    {
        return;
    }
    let connection = connection.clone();
    tokio::spawn(async move {
        let closed = &connection.closed;
        // Only on a session of its own: on a server that allows one login, browsing would wait for the probe.
        let Ok(Some(mut lease)) = connection.take(closed, false).await else {
            return;
        };
        let mode = &connection.params.mode;
        let probed = ftp_step(closed, async { Ok(probe(lease.session(), mode).await) }).await;
        if probed != Ok(true) {
            lease.discard();
        }
    });
}

/// Duration of a small data command (LIST of the working folder: data connection, listing, close and final reply)
/// in the given mode. `Err` if it did not finish within `limit`: the control connection may still owe a reply.
async fn time_listing(
    session: &mut FtpSession,
    active: bool,
    limit: Duration,
) -> Result<Option<Duration>, ()> {
    session.set_active(active);
    let started = Instant::now();
    let listed = tokio::time::timeout(limit, async {
        match &mut session.stream {
            FtpStream::Plain(s) => s.list(None).await,
            FtpStream::Tls(s) => s.list(None).await,
        }
    })
    .await
    .map_err(drop)?;
    Ok(listed.ok().map(|_| started.elapsed()))
}

/// Whether active mode is clearly faster: ties (within 20% or TIE) go to passive, which needs nothing from the
/// client's network.
fn active_faster(active: Duration, passive: Duration) -> bool {
    active + (passive / 5).max(TIE) < passive
}

/// Times a listing in passive and in active mode on `session` and sets the connection to the faster one (remembered
/// for the server). An active attempt is cut off after PROBE_ACTIVE_TIMEOUT: a server that cannot connect back may
/// stay silent until its own timeout. Returns false if the session cannot be reused after such a cut.
async fn probe(session: &mut FtpSession, mode: &DataMode) -> bool {
    mode.slow.store(false, Ordering::Relaxed);
    let Ok(mut passive) = time_listing(session, false, OP_TIMEOUT).await else {
        return false;
    };
    let active = time_listing(session, true, PROBE_ACTIVE_TIMEOUT).await;
    let usable = active.is_ok();
    let active = active.ok().flatten();
    // The first data connection may have paid for warming up: passive gets a second try before it loses.
    if usable && active.is_some_and(|a| passive.is_none_or(|p| active_faster(a, p))) {
        match time_listing(session, false, OP_TIMEOUT).await {
            Ok(again) => {
                passive = match (passive, again) {
                    (Some(p), Some(q)) => Some(p.min(q)),
                    (p, q) => p.or(q),
                }
            }
            Err(()) => return false,
        }
    }
    match (passive, active) {
        (Some(p), Some(a)) => mode.set_active(active_faster(a, p)),
        (None, Some(_)) => mode.set_active(true),
        (Some(_), None) => mode.set_active(false),
        // Inconclusive (e.g. the listing is refused either way): keep the mode, a later connection probes again.
        (None, None) => {}
    }
    mode.slow.store(false, Ordering::Relaxed);
    if usable {
        session.set_active(mode.active());
    }
    usable
}
// 256 KiB: a quarter of the per-chunk overhead of 64 KiB (tokio::fs blocking-pool hops, step timers), ~2x on loopback;
// no change once latency-bound (benchmarks/findings/14-transfer-tuning-ftp.md).
const TRANSFER_CHUNK: usize = 256 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FtpConnectRequest {
    pub host: String,
    pub port: u16,
    pub protocol: Protocol,
    pub username: String,
    pub profile_id: Option<String>,
    pub secret: Option<String>,
    pub save_secret: bool,
    /// Always active mode (profile setting); otherwise the faster mode is picked automatically (see probe).
    #[serde(default)]
    pub ftp_active: bool,
    #[serde(default)]
    pub ftp_latin1: bool,
    /// The profile's own limit of simultaneous transfers.
    #[serde(default)]
    pub max_transfers: Option<usize>,
}

impl Drop for FtpConnectRequest {
    fn drop(&mut self) {
        self.secret.zeroize();
    }
}

enum FtpStream {
    Plain(AsyncFtpStream),
    Tls(AsyncRustlsFtpStream),
}

/// A logged-in control connection and the listing command, shared by all sessions of the connection so a
/// fallback learned on one is kept by the others and after a reconnect.
struct FtpSession {
    /// The browsing session was cut off mid-command by a transfer that borrowed it: log in again before using it.
    broken: bool,
    hash: bool,
    stream: FtpStream,
    listing: Arc<StdMutex<Listing>>,
    /// PASV, or EPSV when the server is reached over IPv6 (see negotiate).
    passive: Mode,
    /// Data connections in active mode (PORT/EPRT).
    active: bool,
    /// Encrypted, and TLS 1.3 was offered for it.
    tls13: bool,
}

/// What the sessions of a connection know about its folder listings.
struct Listing {
    command: ListCommand,
    /// Names in listings are Latin-1 instead of UTF-8 (profile setting).
    latin1: bool,
    /// Seconds the server's LIST times are ahead of UTC (they carry no time zone); None until measured.
    shift: Option<i64>,
    recent: Option<RecentListing>,
    /// The server's words for a refused RMD of a folder that holds something, see `not_empty_words`.
    not_empty: Option<String>,
    /// The server has no SITE CHMOD: an existing file is overwritten in place without trying it again.
    no_chmod: bool,
}

/// The folder listed last, for the modes of single files transferred from or to it.
struct RecentListing {
    dir: String,
    at: Instant,
    entries: HashMap<String, FileEntry>,
}

impl Listing {
    fn new(command: ListCommand, latin1: bool) -> Self {
        Listing {
            command,
            latin1,
            shift: None,
            recent: None,
            not_empty: None,
            no_chmod: false,
        }
    }

    fn remember(&mut self, dir: &str, entries: &[FileEntry]) {
        self.recent = Some(RecentListing {
            dir: dir.to_string(),
            at: Instant::now(),
            entries: entries
                .iter()
                .map(|e| (e.name.clone(), e.clone()))
                .collect(),
        });
    }

    /// The file is about to be written: what the listing says about it no longer holds.
    fn forget(&mut self, path: &str) {
        if let Some(recent) = &mut self.recent
            && let Some((dir, name)) = path.rsplit_once('/')
            && recent.dir.trim_end_matches('/') == dir
        {
            recent.entries.remove(name);
        }
    }
}

/// Folder listing command, chosen from FEAT after login.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ListCommand {
    Mlsd,
    /// `LIST -a`: vsftpd and Pure-FTPd hide dotfiles from a plain LIST.
    ListAll,
    List,
}

impl FtpSession {
    fn set_active(&mut self, active: bool) {
        self.active = active;
        let mode = if active { Mode::Active } else { self.passive };
        match &mut self.stream {
            FtpStream::Plain(s) => s.set_mode(mode),
            FtpStream::Tls(s) => s.set_mode(mode),
        }
    }
}

#[cfg(all(test, not(target_os = "macos")))]
pub(crate) fn test_transfer_idle(state: &FtpState, conn_id: &str) -> bool {
    state
        .sessions
        .lock()
        .unwrap()
        .get(conn_id)
        .is_some_and(|c| !c.pool.idle.lock().unwrap().is_empty())
}

/// Closes one connection the way a quit closes all of them.
#[cfg(all(test, not(target_os = "macos")))]
pub(crate) async fn test_quit(state: &FtpState, conn_id: &str) {
    let connection = state.sessions.lock().unwrap().get(conn_id).cloned();
    connection.unwrap().close(conn_id, true).await;
    state.sessions.lock().unwrap().remove(conn_id);
}

#[derive(Default)]
pub struct FtpState {
    sessions: StdMutex<HashMap<String, Arc<FtpConnection>>>,
    /// What earlier connections learned about a server (`host:port`).
    servers: Servers,
    /// Running downloads of a file whose size the server does not report: a pause could not keep their part.
    unresumable: StdMutex<HashSet<String>>,
    finished: StdMutex<Finished>,
}

// shortcut: remembered until the app quits; persist it per profile if users ask.
type Servers = Arc<StdMutex<HashMap<String, Server>>>;

#[derive(Clone, Copy, Default)]
struct Server {
    /// Data mode (true = active), probed or switched to: later connections start in it without probing.
    active: Option<bool>,
    /// Transfer connections the server accepted before it refused another login, and when (see Pool::grow).
    transfer_sessions: Option<(usize, Instant)>,
    /// Some(true): log in with TLS 1.2 only, see `needs_tls12`; Some(false): that did not work, never tried again.
    tls12: Option<bool>,
}

/// Data connection mode of one connection. Its sessions (browsing and transfer) apply it before each operation, so a
/// switch learned on one session reaches the others.
struct DataMode {
    addr: String,
    /// Profile setting: always active, never probed or switched.
    forced: bool,
    active: AtomicBool,
    /// A passive data connection was slow (see passive_connect).
    slow: AtomicBool,
    /// No new probe before this time (one at a time, and slow connections do not trigger them back to back).
    next_probe: StdMutex<Instant>,
    servers: Servers,
}

impl DataMode {
    fn new(addr: String, forced: bool, servers: Servers) -> Self {
        let known = servers.lock().unwrap().get(&addr).and_then(|s| s.active);
        DataMode {
            active: AtomicBool::new(forced || known == Some(true)),
            // Unknown servers are probed once connected.
            next_probe: StdMutex::new(if forced || known.is_some() {
                Instant::now() + REPROBE_INTERVAL
            } else {
                Instant::now()
            }),
            slow: AtomicBool::new(false),
            addr,
            forced,
            servers,
        }
    }

    fn active(&self) -> bool {
        self.active.load(Ordering::Relaxed)
    }

    fn set_active(&self, active: bool) {
        self.active.store(active, Ordering::Relaxed);
        self.server(|s| s.active = Some(active));
    }

    fn server<T>(&self, f: impl FnOnce(&mut Server) -> T) -> T {
        f(self
            .servers
            .lock()
            .unwrap()
            .entry(self.addr.clone())
            .or_default())
    }

    /// Servers that want the control connection's TLS session on every data connection (ProFTPD by default, vsftpd)
    /// refuse the ones that come without it: 425 or 522. A TLS 1.3 session resumes once per ticket, and an upload
    /// brings no new one; a TLS 1.2 session resumes as often as needed. So the server is logged in to again with
    /// TLS 1.2, with the same certificate check, never less and never without TLS.
    fn needs_tls12(&self, session: &FtpSession, error: &str) -> bool {
        session.tls13 && no_data_connection(error) && self.server(|s| *s.tls12.get_or_insert(true))
    }

    /// Whether to probe now: an unknown server right after connecting, or after a slow passive connection.
    fn probe_due(&self) -> bool {
        let mut next = self.next_probe.lock().unwrap();
        let now = Instant::now();
        if self.forced || now < *next {
            return false;
        }
        *next = now + REPROBE_INTERVAL;
        true
    }
}

struct FtpConnection {
    app: AppHandle,
    session: AsyncMutex<FtpSession>,
    closed: watch::Sender<bool>,
    /// Connection details for opening the transfer connection (password only in memory, zeroed on drop).
    params: FtpParams,
    pool: Pool,
    /// When the server last allowed no second login: transfers borrow the browsing session for a while.
    single: StdMutex<Option<Instant>>,
    /// Cancel signals of running transfers (transfer id → signal).
    jobs: StdMutex<HashMap<String, watch::Sender<bool>>>,
    /// Running transfers stopped by pause (their part is kept for resuming), not by cancel.
    pausing: StdMutex<HashSet<String>>,
    /// Closed on purpose (disconnect, quit): interrupted transfers clean up like a cancel instead of keeping parts.
    closing: AtomicBool,
    /// Closed because the app quits, on a saved profile: its transfers can be restored at the next start.
    quitting: AtomicBool,
    /// Opened from a saved profile.
    saved: bool,
    /// Transfer sessions a folder delete may use.
    delete_sessions: usize,
    listing: Arc<StdMutex<Listing>>,
}

struct FtpParams {
    latin1: bool,
    /// Name or IP (without brackets): looked up for connecting and the TLS server name.
    host: String,
    port: u16,
    protocol: Protocol,
    /// Fingerprint the user pinned for this host:port (read from the vault at connect).
    cert_pin: Option<String>,
    username: String,
    password: Zeroizing<String>,
    /// Data mode: set by the profile, the probe or a failed data connection (sessions open in it).
    mode: Arc<DataMode>,
}

impl FtpConnection {
    /// Logs in again with the stored details, in the mode the connection switched to.
    async fn reopen(&self) -> CmdResult<FtpSession> {
        let mut session = open_session(&self.params).await?;
        session.listing = self.listing.clone();
        Ok(session)
    }

    /// Replaces a session that cannot be used any more. It is closed first: a server that allows one login would
    /// refuse the new one.
    async fn replace(&self, stop: &watch::Sender<bool>, session: &mut FtpSession) -> CmdResult<()> {
        // Broken until the new login succeeds: a caller that gives up leaves it to the next one.
        session.broken = true;
        hang_up(session).await;
        let fresh = match ftp_step(stop, self.reopen()).await {
            // The server may need a moment to notice that the old one is gone.
            Err(e) if e.split('|').next() == Some(FTP_TOO_MANY) => {
                until_closed(stop, async {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    Ok(())
                })
                .await?;
                ftp_step(stop, self.reopen()).await?
            }
            fresh => fresh?,
        };
        *session = fresh;
        Ok(())
    }

    fn for_delete(&self) -> Option<Extra<'_>> {
        Some(Extra {
            connection: self,
            sessions: self.delete_sessions,
        })
    }

    /// One more session for a folder transfer or delete that may use `sessions` in all, if there is room for one now.
    /// Everything that runs on the connection counts, so several folders share the limit.
    async fn take_extra(&self, stop: &watch::Sender<bool>, sessions: usize) -> Option<Lease<'_>> {
        if self.pool.in_use() >= sessions {
            return None;
        }
        self.take(stop, false).await.ok().flatten()
    }

    /// Stops the main session and running transfers.
    fn shutdown(&self) {
        self.closed.send_replace(true);
        for job in self.jobs.lock().unwrap().values() {
            job.send_replace(true);
        }
    }

    /// Closes the connection for good (disconnect, quit). Within CLOSE_TIMEOUT, running transfers are cancelled and
    /// clean up their partial files, and kept partial uploads (under their real names) are deleted; then the sessions
    /// end. A connection that dropped on its own keeps its parts for resuming after a reconnect. With `quit_app` the parts
    /// a restored transfer can go on from stay (see keep_part).
    async fn close(&self, conn_id: &str, quit_app: bool) {
        self.quitting
            .store(quit_app && self.saved, Ordering::Relaxed);
        self.closing.store(true, Ordering::Relaxed);
        for job in self.jobs.lock().unwrap().values() {
            job.send_replace(true);
        }
        let cleanup = async {
            // shortcut: polls until the cancelled transfers have settled; a notification would avoid it if it ever shows.
            while !self.jobs.lock().unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            let st = self.app.state::<SftpState>();
            let mut kept = Vec::new();
            let quitting = self.quitting.load(Ordering::Relaxed);
            st.parts.lock().unwrap().retain(|_, part| match part {
                part if quitting && keep_part(QUIT, part) => true,
                Part::Remote {
                    conn_id: owner,
                    path,
                    ..
                } if owner == conn_id => {
                    kept.push(path.clone());
                    false
                }
                _ => true,
            });
            if kept.is_empty() {
                return;
            }
            st.persist_parts();
            let mut lease = None;
            for path in kept {
                remove_partial(self, &mut lease, &path).await;
            }
        };
        let _ = tokio::time::timeout(CLOSE_TIMEOUT, cleanup).await;
        // Send QUIT only on an idle session. An active command or transfer is cancelled and drops the socket.
        let idle = self.session.try_lock();
        let idle_transfers = std::mem::take(&mut *self.pool.idle.lock().unwrap());
        self.shutdown();
        if let Ok(mut session) = idle {
            quit(&mut session).await;
        } else {
            // What still runs after the shutdown is a text save putting its file in place (see swap_in).
            let _ = tokio::time::timeout(CLOSE_TIMEOUT, self.session.lock()).await;
        }
        for (mut session, _) in idle_transfers {
            quit(&mut session).await;
        }
    }

    /// A transfer session from the pool (see Pool::take). A server that allows a single login has no room for one: a
    /// caller that waits then borrows the browsing session, and browsing waits for it.
    async fn take(&self, stop: &watch::Sender<bool>, wait: bool) -> CmdResult<Option<Lease<'_>>> {
        let single = *self.single.lock().unwrap();
        if single.is_none_or(|at| at.elapsed() >= SINGLE_LOGIN_RETRY) {
            let mode = &self.params.mode;
            match self.pool.take(stop, wait, mode, || self.reopen()).await {
                Err(e) if e.split('|').next() == Some(FTP_TOO_MANY) => {
                    *self.single.lock().unwrap() = Some(Instant::now());
                }
                result => return result,
            }
        }
        if !wait {
            return Ok(None);
        }
        let mut session = until_closed(stop, async { Ok(self.session.lock().await) }).await?;
        if session.broken {
            self.replace(stop, &mut session).await?;
        }
        Ok(Some(Lease::Browsing(session)))
    }
}

/// Transfer sessions of a connection. Transfers run on their own sessions (browsing goes on on the main one): a
/// transfer takes an idle one or logs in a new one, and gives it back when done.
struct Pool {
    /// Idle sessions and since when.
    idle: StdMutex<Vec<(FtpSession, Instant)>>,
    /// One permit per session in use; `size` permits in all.
    slots: Semaphore,
    size: AtomicUsize,
    /// When a pool the server's limit has shrunk may try one more login: the limit may have been filled by another
    /// client.
    grow_at: StdMutex<Option<Instant>>,
    /// Serializes shrinking: concurrent refusals must not forget the last remaining permit too.
    shrink: StdMutex<()>,
    /// Held while the keep-alive has the idle session out for its NOOP: a caller waits for it instead of logging in
    /// once more.
    checking: AsyncMutex<()>,
    /// Callers waiting for a place: extra sessions of a folder download give theirs back (see download_more).
    waiting: AtomicUsize,
}

/// Steps under way that no cancel interrupts, as names on the server are changed until they end; a quit waits for them.
static UNFINISHED: AtomicUsize = AtomicUsize::new(0);

/// Counts a caller waiting for a place in the pool while it lives.
struct Waiting<'a>(&'a AtomicUsize);

impl<'a> Waiting<'a> {
    fn new(count: &'a AtomicUsize) -> Self {
        count.fetch_add(1, Ordering::Relaxed);
        Waiting(count)
    }
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

impl Pool {
    fn new(size: usize) -> Self {
        let size = size.max(1);
        Pool {
            idle: StdMutex::default(),
            slots: Semaphore::new(size),
            size: AtomicUsize::new(size),
            grow_at: StdMutex::default(),
            shrink: StdMutex::default(),
            checking: AsyncMutex::default(),
            waiting: AtomicUsize::new(0),
        }
    }

    /// A pool for a server whose limit an earlier connection learned.
    fn for_server(mode: &DataMode) -> Self {
        match mode.server(|s| s.transfer_sessions) {
            Some((size, at)) => {
                let pool = Pool::new(size);
                *pool.grow_at.lock().unwrap() = Some(at + SINGLE_LOGIN_RETRY);
                pool
            }
            None => Pool::new(MAX_TRANSFER_SESSIONS),
        }
    }

    fn in_use(&self) -> usize {
        self.size
            .load(Ordering::Acquire)
            .saturating_sub(self.slots.available_permits())
    }

    /// Makes room for one more session if every place is taken and the server's last refusal is long enough ago.
    fn grow(&self) {
        let _guard = self.shrink.lock().unwrap();
        let mut grow_at = self.grow_at.lock().unwrap();
        if self.slots.available_permits() == 0
            && self.size.load(Ordering::Acquire) < MAX_TRANSFER_SESSIONS
            && grow_at.is_some_and(|at| at <= Instant::now())
        {
            *grow_at = Some(Instant::now() + SINGLE_LOGIN_RETRY);
            self.size.fetch_add(1, Ordering::AcqRel);
            self.slots.add_permits(1);
        }
    }

    fn shrink_on_too_many(&self, permit: SemaphorePermit<'_>, mode: &DataMode) -> bool {
        let _guard = self.shrink.lock().unwrap();
        let has_idle = !self.idle.lock().unwrap().is_empty();
        let cur_size = self.size.load(Ordering::Acquire);
        let others = cur_size
            .saturating_sub(self.slots.available_permits())
            .saturating_sub(1);
        if others == 0 && !has_idle {
            return false;
        }
        let mut gone = self.slots.forget_permits(usize::MAX);
        if cur_size.saturating_sub(gone) > 1 {
            permit.forget();
            gone += 1;
        }
        let new_size = cur_size.saturating_sub(gone).max(1);
        self.size.store(new_size, Ordering::Release);
        *self.grow_at.lock().unwrap() = Some(Instant::now() + SINGLE_LOGIN_RETRY);
        mode.server(|s| s.transfer_sessions = Some((new_size, Instant::now())));
        true
    }

    /// A session and its place in the pool: an idle one (checked with NOOP unless just used), else a new login
    /// (`open`) while fewer than `size` are in use. Waits for a free place if `wait`, otherwise returns None.
    ///
    /// A server that refuses another login (421, or 530 "too many") while other sessions are open has reached its
    /// limit: the pool shrinks to the sessions it has (remembered for the server) and the caller waits for one of them.
    async fn take<'a, F: Future<Output = CmdResult<FtpSession>>>(
        &'a self,
        stop: &watch::Sender<bool>,
        wait: bool,
        mode: &DataMode,
        open: impl Fn() -> F,
    ) -> CmdResult<Option<Lease<'a>>> {
        loop {
            self.grow();
            let permit = if wait {
                let mut stopped = stop.subscribe();
                let _waiting = Waiting::new(&self.waiting);
                tokio::select! {
                    biased;
                    _ = wait_ftp_close(&mut stopped) => return Err(FTP_CLOSED.into()),
                    permit = self.slots.acquire() => permit.map_err(|_| FTP_CLOSED)?,
                }
            } else {
                let Ok(permit) = self.slots.try_acquire() else {
                    return Ok(None);
                };
                permit
            };
            drop(until_closed(stop, async { Ok(self.checking.lock().await) }).await?);
            // The server or a NAT may have dropped an idle session: check it before reuse.
            let tls12 = mode.server(|s| s.tls12) == Some(true);
            let idle = self.idle.lock().unwrap().pop();
            if let Some((mut session, since)) = idle
                && !(tls12 && session.tls13)
            {
                let unchecked = since.elapsed() < FRESH_SESSION && quiet(&session).await;
                if unchecked
                    || !noop(&mut session, stop)
                        .await
                        .is_err_and(|e| ends_session(&e))
                {
                    let mut lease = Lease::new(self, permit, session);
                    if let Lease::Pool { unchecked: u, .. } = &mut lease {
                        *u = unchecked;
                    }
                    return Ok(Some(lease));
                }
            }
            match ftp_step(stop, open()).await {
                Ok(session) => {
                    // The server takes more logins again: the next one need not wait to find out.
                    if let Some(at) = &mut *self.grow_at.lock().unwrap() {
                        *at = Instant::now();
                    }
                    return Ok(Some(Lease::new(self, permit, session)));
                }
                Err(e) if e.split('|').next() == Some(FTP_TOO_MANY) => {
                    if !self.shrink_on_too_many(permit, mode) {
                        return Err(e);
                    }
                    if !wait {
                        return Ok(None);
                    }
                }
                Err(e) => return Err(e),
            }
        }
    }
}

/// A session taken for a transfer (see FtpConnection::take); a pool session goes back when dropped unless discarded.
enum Lease<'a> {
    Pool {
        pool: &'a Pool,
        session: Option<Box<FtpSession>>,
        /// Used again without a NOOP: the server may have dropped it after all.
        unchecked: bool,
        // Released after the session is back, so whoever gets the place finds it idle.
        _permit: SemaphorePermit<'a>,
    },
    Browsing(tokio::sync::MutexGuard<'a, FtpSession>),
}

impl<'a> Lease<'a> {
    fn new(pool: &'a Pool, permit: SemaphorePermit<'a>, session: FtpSession) -> Self {
        Lease::Pool {
            pool,
            session: Some(Box::new(session)),
            unchecked: false,
            _permit: permit,
        }
    }

    /// Whether `error` only shows that the session was already gone when it was taken: the work can start again on
    /// another one.
    /// Also one that has to log in with TLS 1.2 instead.
    fn was_gone(&self, mode: &DataMode, error: Option<&String>) -> bool {
        let old_tls =
            |session: &FtpSession| session.tls13 && mode.server(|s| s.tls12) == Some(true);
        let gone = match self {
            Lease::Pool {
                session, unchecked, ..
            } => *unchecked || session.as_deref().is_some_and(old_tls),
            Lease::Browsing(session) => old_tls(session),
        };
        gone && error.is_some_and(|e| server_closed(e))
    }

    fn session(&mut self) -> &mut FtpSession {
        match self {
            Lease::Pool { session, .. } => session
                .as_mut()
                .expect("a lease holds its session until dropped"),
            Lease::Browsing(session) => session,
        }
    }

    /// The session cannot be reused (its control connection may be in an unknown state): it is closed.
    fn discard(mut self) {
        match &mut self {
            Lease::Pool { session, .. } => *session = None,
            Lease::Browsing(session) => session.broken = true,
        }
    }
}

impl Drop for Lease<'_> {
    fn drop(&mut self) {
        if let Lease::Pool { pool, session, .. } = self
            && let Some(session) = session.take()
        {
            let mut idle = pool.idle.lock().unwrap();
            idle.push((*session, Instant::now()));
        }
    }
}

/// Removes the cancel signal from the registry when the transfer ends (success, error or cancel).
struct JobGuard<'a>(&'a FtpConnection, &'a str);

impl Drop for JobGuard<'_> {
    fn drop(&mut self) {
        self.0.jobs.lock().unwrap().remove(self.1);
        self.0.pausing.lock().unwrap().remove(self.1);
    }
}

/// Sends NOOP on the idle browsing and transfer sessions so the server's idle timeout does not fire. A session the server dropped
/// anyway is reopened; the connection ends only if that fails.
async fn keep_alive(conn_id: String, connection: Arc<FtpConnection>) {
    let mut closed = connection.closed.subscribe();
    loop {
        tokio::select! {
            _ = wait_ftp_close(&mut closed) => return,
            _ = tokio::time::sleep(KEEPALIVE) => {}
        }
        keep_transfers_alive(&connection.pool, &connection.closed).await;
        // Never interleave with a running command (it keeps the session busy anyway).
        let Ok(mut session) = connection.session.try_lock() else {
            continue;
        };
        if !session.broken {
            match noop(&mut session, &connection.closed).await {
                Err(e) if ends_session(&e) => {}
                _ => continue,
            }
        }
        match connection.replace(&connection.closed, &mut session).await {
            Ok(()) => {}
            // Report why logging in again failed: the NOOP error is usually just "connection closed".
            Err(reason) => {
                drop(session);
                let state = connection.app.state::<FtpState>();
                state.end(&conn_id, &connection, &reason);
                return;
            }
        }
    }
}

/// Idle transfer sessions: the most recently used one gets NOOP (one a NAT or the server dropped would cost the next
/// transfer a NOOP timeout, a dead one is closed here); the others, idle for a whole KEEPALIVE, are logged out: a
/// folder transfer may have opened several, and each holds a login on the server.
async fn keep_transfers_alive(pool: &Pool, closed: &watch::Sender<bool>) {
    let surplus: Vec<_> = {
        let mut idle = pool.idle.lock().unwrap();
        let last = idle.pop();
        let (old, recent) = std::mem::take(&mut *idle)
            .into_iter()
            .partition(|(_, since)| since.elapsed() >= KEEPALIVE);
        *idle = recent;
        idle.extend(last);
        old
    };
    for (mut session, _) in surplus {
        quit(&mut session).await;
    }
    let Ok(permit) = pool.slots.try_acquire() else {
        return;
    };
    let _checking = pool.checking.lock().await;
    let Some((session, _)) = pool.idle.lock().unwrap().pop() else {
        return;
    };
    let mut lease = Lease::new(pool, permit, session);
    if noop(lease.session(), closed).await.is_err() {
        lease.discard();
    }
}

async fn wait_ftp_close(closed: &mut watch::Receiver<bool>) {
    let _ = closed.wait_for(|closed| *closed).await;
}

async fn ftp_step<T>(
    closed: &watch::Sender<bool>,
    operation: impl Future<Output = CmdResult<T>>,
) -> CmdResult<T> {
    step_within(closed, OP_TIMEOUT, operation).await
}

async fn step_within<T>(
    closed: &watch::Sender<bool>,
    limit: Duration,
    operation: impl Future<Output = CmdResult<T>>,
) -> CmdResult<T> {
    tokio::time::timeout(limit, until_closed(closed, operation))
        .await
        .unwrap_or_else(|_| Err(FTP_TIMEOUT.into()))
}

/// Stops early on `closed`, without a time limit: local disk work, which a slow disk may stretch to minutes.
async fn until_closed<T>(
    closed: &watch::Sender<bool>,
    operation: impl Future<Output = CmdResult<T>>,
) -> CmdResult<T> {
    let mut cancelled = closed.subscribe();
    tokio::select! {
        biased;
        _ = wait_ftp_close(&mut cancelled) => Err(FTP_CLOSED.into()),
        result = operation => result,
    }
}

impl FtpState {
    async fn run<T, Op>(&self, conn_id: &str, make: impl Fn() -> Op) -> CmdResult<T>
    where
        Op: AsyncFnOnce(&mut FtpSession, &watch::Sender<bool>) -> CmdResult<T>,
    {
        let connection = self
            .sessions
            .lock()
            .unwrap()
            .get(conn_id)
            .cloned()
            .ok_or(FTP_CLOSED)?;
        let mut cancelled = connection.closed.subscribe();
        let mut session = tokio::select! {
            biased;
            _ = wait_ftp_close(&mut cancelled) => return Err(FTP_CLOSED.into()),
            session = connection.session.lock() => session,
        };
        let mode = &connection.params.mode;
        if session.broken {
            // Still broken if this fails: the next command logs in again.
            connection.replace(&connection.closed, &mut session).await?;
        }
        let mut result = in_mode(&mut session, &connection.closed, mode, &make).await;
        // The server dropped the (usually idle) control connection, or a failed active data connection switched the
        // connection to passive mode but left this session unusable: log in again and repeat the command once.
        let switched = session.active != mode.active();
        let retry = |e: &String| {
            server_closed(e) || (e.split('|').next() == Some(FTP_DATA_UNREACHABLE) && switched)
        };
        if result.as_ref().is_err_and(retry)
            && !*connection.closed.borrow()
            && connection
                .replace(&connection.closed, &mut session)
                .await
                .is_ok()
        {
            result = if switched {
                make()(&mut session, &connection.closed).await
            } else {
                in_mode(&mut session, &connection.closed, mode, &make).await
            };
        }
        // One command took too long: only the browsing session is lost with it. Transfers run on their own sessions and
        // go on if the server still lets us in.
        if result.as_ref().is_err_and(|e| e == FTP_TIMEOUT)
            && !*connection.closed.borrow()
            && connection
                .replace(&connection.closed, &mut session)
                .await
                .is_ok()
        {
            return result;
        }
        if *connection.closed.borrow() || result.as_ref().is_err_and(|e| ends_session(e)) {
            // Do not leave a half-read control reply for the next command.
            let reason = match &result {
                Err(e) if ends_session(e) => e.as_str(),
                _ => FTP_CLOSED,
            };
            self.end(conn_id, &connection, reason);
        }
        drop(session);
        probe_in_background(&connection, false);
        result
    }

    /// Closes the connection and tells the UI (once).
    fn end(&self, conn_id: &str, connection: &FtpConnection, reason: &str) {
        connection.shutdown();
        let removed = self.sessions.lock().unwrap().remove(conn_id).is_some();
        if removed {
            let app = &connection.app;
            crate::external_edit::conn_lost(app, &app.state(), conn_id);
            let _ = app.emit("ftp-closed", FtpClosed { conn_id, reason });
        }
    }

    pub(crate) fn has(&self, conn_id: &str) -> bool {
        self.sessions.lock().unwrap().contains_key(conn_id)
    }

    /// `make` rebuilds the operation on every attempt (if it switches to active mode, the operation is repeated once).
    fn forget_listing(&self, conn_id: &str) {
        if let Some(connection) = self.sessions.lock().unwrap().get(conn_id) {
            connection.listing.lock().unwrap().recent = None;
        }
    }

    async fn command<T, Op>(&self, conn_id: &str, make: impl Fn() -> Op) -> CmdResult<T>
    where
        Op: AsyncFnOnce(&mut FtpSession, &watch::Sender<bool>) -> CmdResult<T>,
    {
        self.run(conn_id, || {
            let operation = make();
            async |session: &mut FtpSession, closed: &watch::Sender<bool>| {
                ftp_step(closed, operation(session, closed)).await
            }
        })
        .await
    }

    /// Runs a long command on a transfer session, so browsing goes on meanwhile; `cancel` stops it.
    async fn on_pool<T, Op>(
        &self,
        conn_id: &str,
        cancel: &watch::Sender<bool>,
        make: impl Fn() -> Op,
    ) -> CmdResult<T>
    where
        Op: AsyncFnOnce(&mut FtpSession, &watch::Sender<bool>, &FtpConnection) -> CmdResult<T>,
    {
        let connection = self.sessions.lock().unwrap().get(conn_id).cloned();
        let connection = connection.ok_or(FTP_CLOSED)?;
        let conn: &FtpConnection = &connection;
        // Disconnecting stops it like a cancel.
        let mut closed = connection.closed.subscribe();
        let work = async {
            loop {
                let mut lease = conn.take(cancel, true).await?.ok_or(FTP_CLOSED)?;
                let result = in_mode(lease.session(), cancel, &conn.params.mode, || {
                    let op = make();
                    async move |session: &mut FtpSession, cancel: &watch::Sender<bool>| {
                        op(session, cancel, conn).await
                    }
                })
                .await;
                let again =
                    !*cancel.borrow() && lease.was_gone(&conn.params.mode, result.as_ref().err());
                if *cancel.borrow() || result.as_ref().is_err_and(|e| ends_session(e)) {
                    lease.discard();
                }
                if !again {
                    return result;
                }
            }
        };
        tokio::pin!(work);
        let result = tokio::select! {
            result = &mut work => result,
            _ = wait_ftp_close(&mut closed) => {
                cancel.send_replace(true);
                return work.await;
            }
        };
        match result {
            Err(_) if *cancel.borrow() => Err(CANCELLED.into()),
            result => result,
        }
    }

    /// Reads a file on a transfer session if one is free, so browsing goes on meanwhile; else on the browsing session.
    async fn read<T, Op>(&self, conn_id: &str, make: impl Fn() -> Op) -> CmdResult<T>
    where
        Op: AsyncFnOnce(&mut FtpSession, &watch::Sender<bool>) -> CmdResult<T>,
    {
        let connection = self.sessions.lock().unwrap().get(conn_id).cloned();
        let connection = connection.ok_or(FTP_CLOSED)?;
        let closed = &connection.closed;
        if let Ok(Some(mut lease)) = connection.take(closed, false).await {
            let mode = &connection.params.mode;
            let result = in_mode(lease.session(), closed, mode, &make).await;
            let gone = result.as_ref().is_err_and(|e| server_closed(e));
            if result.as_ref().is_err_and(|e| ends_session(e)) {
                lease.discard();
            }
            if !gone {
                return result;
            }
        }
        self.run(conn_id, make).await
    }

    /// On quit, before `drop_all`: the parts of transfers that can be restored at the next start are kept.
    pub fn quit<R: tauri::Runtime>(app: &AppHandle<R>) {
        Self::close_all(app, true);
        // A file being put in its place is not left halfway. A server that no longer answers ends it within one step.
        // shortcut: one that answers every step only just in time can take longer, wait for the steps if that ever shows.
        let _ = tauri::async_runtime::block_on(async {
            let settled = async {
                while UNFINISHED.load(Ordering::Relaxed) > 0 {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            };
            tokio::time::timeout(OP_TIMEOUT, settled).await
        });
        // The process ends right after this: the list of parts must be on disk by then.
        let _ = tauri::async_runtime::block_on(app.state::<SftpState>().persist_parts());
    }

    /// Every connection is closed in parallel (bounded), deleting its transfers' partial uploads.
    pub fn drop_all<R: tauri::Runtime>(app: &AppHandle<R>) {
        Self::close_all(app, false);
    }

    fn close_all<R: tauri::Runtime>(app: &AppHandle<R>, quit_app: bool) {
        let state = app.state::<FtpState>();
        let sessions: Vec<_> = state
            .sessions
            .lock()
            .unwrap()
            .iter()
            .map(|(id, s)| (id.clone(), s.clone()))
            .collect();
        if sessions.is_empty() {
            return;
        }
        tauri::async_runtime::block_on(async {
            let mut all = tokio::task::JoinSet::new();
            for (conn_id, connection) in sessions {
                all.spawn(async move { connection.close(&conn_id, quit_app).await });
            }
            all.join_all().await;
        });
        state.sessions.lock().unwrap().clear();
    }

    /// Runs the transfer on a transfer session from the pool (see FtpConnection::take); browsing is unaffected. On
    /// cancel or connection error that session is closed. If the transfer fails while `partial` holds an upload's
    /// remote file that is not kept for resuming, that file is deleted before the transfer ends.
    async fn transfer<T, Op>(
        &self,
        conn_id: &str,
        transfer_id: &str,
        partial: &StdMutex<Option<Part>>,
        rest: &StdMutex<Vec<Part>>,
        make: impl Fn() -> Op,
    ) -> CmdResult<T>
    where
        Op: AsyncFnOnce(&mut FtpSession, &watch::Sender<bool>, &FtpConnection) -> CmdResult<T>,
    {
        let connection = self
            .sessions
            .lock()
            .unwrap()
            .get(conn_id)
            .cloned()
            .ok_or(FTP_CLOSED)?;
        let cancel = watch::channel(false).0;
        {
            use std::collections::hash_map::Entry;
            let mut jobs = connection.jobs.lock().unwrap();
            match jobs.entry(transfer_id.to_string()) {
                Entry::Vacant(slot) => slot.insert(cancel.clone()),
                Entry::Occupied(_) => {
                    return Err(crate::err!("err.ftp.error", error = transfer_id));
                }
            };
        }
        let _guard = JobGuard(&connection, transfer_id);
        // A transfer must not start on a connection that closed just before registration.
        let closing = || connection.closing.load(Ordering::Relaxed);
        if *connection.closed.borrow() || closing() {
            return Err(FTP_CLOSED.into());
        }
        // "not found" if the connection closed, "paused" or "cancelled" if only the transfer was stopped.
        let stopped = || {
            if *connection.closed.borrow() || closing() {
                FTP_CLOSED.to_string()
            } else if connection.pausing.lock().unwrap().contains(transfer_id) {
                PAUSED.to_string()
            } else {
                CANCELLED.to_string()
            }
        };
        let conn: &FtpConnection = &connection;
        let mut lease = None;
        let result = async {
            loop {
                let held = lease.insert(conn.take(&cancel, true).await?.ok_or(FTP_CLOSED)?);
                let result = in_mode(held.session(), &cancel, &conn.params.mode, || {
                    let op = make();
                    async move |session: &mut FtpSession, cancel: &watch::Sender<bool>| {
                        op(session, cancel, conn).await
                    }
                })
                .await;
                let again = held.was_gone(&conn.params.mode, result.as_ref().err())
                    && !*cancel.borrow()
                    && partial.lock().unwrap().is_none()
                    && rest.lock().unwrap().is_empty();
                if !again {
                    return result;
                }
                if let Some(lease) = lease.take() {
                    lease.discard();
                }
            }
        }
        .await;
        if *cancel.borrow() || result.as_ref().is_err_and(|e| ends_session(e)) {
            // An interrupted data channel leaves the control connection in an unknown state: do not reuse it.
            if let Some(lease) = lease.take() {
                lease.discard();
            }
        }
        let result = match result {
            // Where a file of the user's is now is said even then
            Err(e) if *cancel.borrow() && original_moved_cause(&e).is_none() => Err(stopped()),
            result => result,
        };
        // A connection closed on purpose (disconnect, quit) cleans up like a cancel; one that dropped keeps its parts.
        let error = match &result {
            Err(_) if closing() && connection.quitting.load(Ordering::Relaxed) => Some(QUIT),
            Err(_) if closing() => Some(CANCELLED),
            Err(e) => Some(e.as_str()),
            Ok(_) => None,
        };
        // A dropped or timed-out connection is not retried here: it would only wait for an unreachable server.
        let discard = match error {
            Some(e) if !ends_session(e) => {
                let mut partial = partial.lock().unwrap();
                partial.take_if(|part| matches!(part, Part::Remote { .. }) && !keep_part(e, part))
            }
            _ => None,
        };
        if let Some(Part::Remote { path, .. }) = discard {
            remove_partial(conn, &mut lease, &path).await;
        }
        // Files the extra sessions of a folder upload stopped in: kept or deleted like the main session's part.
        let rest = std::mem::take(&mut *rest.lock().unwrap());
        for part in rest {
            match error {
                Some(e) if keep_part(e, &part) => {
                    let st = connection.app.state::<SftpState>();
                    let key = format!("{transfer_id}{EXTRA_PART}{}", Uuid::new_v4());
                    st.parts.lock().unwrap().insert(key, part);
                    st.persist_parts();
                }
                Some(e) if ends_session(e) => {}
                _ => {
                    if let Part::Remote { path, .. } = part {
                        remove_partial(conn, &mut lease, &path).await;
                    }
                }
            }
        }
        if result.is_ok() {
            state_of_finished(&connection.app).remove(transfer_id);
        }
        drop(lease);
        // Settled before the job ends, so closing the connection waits for it.
        let part = partial.lock().unwrap().take();
        settle_part(&connection.app, transfer_id, error, part).await;
        probe_in_background(&connection, false);
        result
    }
}

/// Separates a transfer's id from its extra sessions' in the keys of kept parts.
pub(crate) const EXTRA_PART: &str = "#";

/// Files of folder transfers that are already done, by transfer: a resumed one skips them whatever its rule says.
type Finished = HashMap<String, HashMap<String, (u64, Option<i64>)>>;

fn state_of_finished(app: &AppHandle) -> std::sync::MutexGuard<'_, Finished> {
    app.state::<FtpState>().inner().finished.lock().unwrap()
}

/// Best-effort DELE of an interrupted upload's file, before its transfer ends so a queued upload of the same path
/// cannot start first. Takes a transfer session if `lease` has none; skipped once the connection is closed.
async fn remove_partial<'a>(
    connection: &'a FtpConnection,
    lease: &mut Option<Lease<'a>>,
    path: &str,
) {
    // The upload overwrote a file the server already had: it is never deleted (see upload_to).
    if path.is_empty() {
        return;
    }
    let removed = ftp_step(&connection.closed, async {
        if lease.is_none() {
            *lease = connection.take(&connection.closed, true).await?;
        }
        let Some(lease) = lease.as_mut() else {
            return Err(FTP_CLOSED.into());
        };
        match &mut lease.session().stream {
            FtpStream::Plain(s) => s.rm(path).await,
            FtpStream::Tls(s) => s.rm(path).await,
        }
        .map_err(ftp_err)
    })
    .await;
    if removed.is_err_and(|e| ends_session(&e))
        && let Some(lease) = lease.take()
    {
        lease.discard();
    }
}

impl FtpState {
    /// A transfer that will not be resumed: its finished files need no remembering.
    pub(crate) fn forget(&self, transfer_id: &str) {
        self.finished.lock().unwrap().remove(transfer_id);
    }

    /// Best-effort DELE of a kept partial upload; false if `conn_id` is not an open FTP connection.
    pub(crate) async fn remove_part(&self, conn_id: &str, path: &str) -> bool {
        let connection = self.sessions.lock().unwrap().get(conn_id).cloned();
        let Some(connection) = connection else {
            return false;
        };
        remove_partial(&connection, &mut None, path).await;
        true
    }
}

/// Whether an interrupted transfer's part is kept for resuming: it was paused or cut off (not cancelled or refused),
/// and the source's size is known, so resuming can tell whether it is still the same file and complete. The mtime is
/// compared too when the server reports one (MDTM).
///
/// When the app quits, an upload keeps only a temp file. The user may decline the restore, and then nothing would remove
/// a truncated file under the real name; and by the next start someone may have replaced that file.
fn keep_part(error: &str, part: &Part) -> bool {
    let (Part::Local { src_size, .. } | Part::Remote { src_size, .. }) = part;
    let is_temp = match part {
        Part::Local { .. } => true,
        Part::Remote { path, target, .. } => !path.is_empty() && path != target,
    };
    (error == PAUSED || interrupted(error) || (error == QUIT && is_temp)) && src_size.is_some()
}

/// Cut off rather than refused: the session ended, or the data connection failed mid-file (425/426), like an SFTP
/// connection loss. The part so far is worth resuming.
fn interrupted(error: &str) -> bool {
    ends_session(error) || error.starts_with("err.ftp.dataFailed")
}

/// The kept part matching `same`: this transfer's own or, when resuming, one an earlier transfer left. Returns its key.
fn find_part(
    st: &SftpState,
    id: &str,
    resume: bool,
    same: impl Fn(&Part) -> bool,
) -> Option<(String, Part)> {
    // Only FTP records the source size: an SFTP transfer's part is never taken.
    let same = |part: &Part| {
        matches!(
            part,
            Part::Local {
                src_size: Some(_),
                ..
            } | Part::Remote {
                src_size: Some(_),
                ..
            }
        ) && same(part)
    };
    let parts = st.parts.lock().unwrap();
    match parts.get(id) {
        Some(part) if same(part) => Some((id.to_string(), part.clone())),
        _ if resume => parts
            .iter()
            .find(|(_, part)| same(part))
            .map(|(key, part)| (key.clone(), part.clone())),
        _ => None,
    }
}

async fn discard_part(app: &AppHandle, part: Part) {
    match part {
        Part::Local { path, .. } => {
            let _ = tokio::fs::remove_file(path).await;
        }
        Part::Remote { conn_id, path, .. } => {
            app.state::<FtpState>().remove_part(&conn_id, &path).await;
        }
    }
}

/// After a transfer: the part of a paused or cut-off one is kept for resuming, otherwise a local part is deleted (an
/// upload's remote file was already deleted under the transfer lock if the server was reachable). A finished
/// transfer's leftover entry is discarded.
async fn settle_part(app: &AppHandle, id: &str, error: Option<&str>, part: Option<Part>) {
    let st = app.state::<SftpState>();
    let stale = match (error, part) {
        (None, _) => st.parts.lock().unwrap().remove(id),
        (Some(e), Some(part)) if keep_part(e, &part) => {
            let prev = st.parts.lock().unwrap().insert(id.to_string(), part);
            st.persist_parts();
            prev
        }
        (Some(_), Some(Part::Local { path, .. })) => {
            let _ = tokio::fs::remove_file(path).await;
            None
        }
        _ => None,
    };
    if let Some(stale) = stale {
        st.persist_parts();
        discard_part(app, stale).await;
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct FtpClosed<'a> {
    conn_id: &'a str,
    reason: &'a str,
}

// ---------- TLS configuration ----------

/// The connector and the slot its verifier reports a refused certificate in.
fn build_tls_connector(
    pin: Option<String>,
    tls12: bool,
) -> CmdResult<(AsyncRustlsConnector, RejectedSlot)> {
    let versions = if tls12 {
        &[&rustls::version::TLS12][..]
    } else {
        rustls::DEFAULT_VERSIONS
    };
    let (config, rejected) = build_tls_config_for(pin, versions)?;
    let connector = TokioRustlsConnector::from(Arc::new(config));
    Ok((AsyncRustlsConnector::from(connector), rejected))
}

/// `err.ftp.certUntrusted` with what the trust prompt shows, if the verifier refused the certificate;
/// a non-empty `previous` (the pinned fingerprint) means the certificate changed.
fn cert_untrusted_err(params: &FtpParams, rejected: &RejectedSlot) -> Option<String> {
    let cert = rejected.lock().unwrap().take()?;
    Some(crate::tls::untrusted_err(
        &params.host,
        params.port,
        &cert,
        params.cert_pin.as_deref(),
    ))
}

/// Pins the certificate the user chose to trust for host:port (replaces an older pin).
#[tauri::command]
pub async fn ftp_trust_cert(host: String, port: u16, fingerprint: String) -> CmdResult<()> {
    let host = validate_host(&host)?;
    if port == 0 {
        return Err(crate::err!("err.common.port"));
    }
    if !is_cert_fingerprint(&fingerprint) {
        return Err(crate::err!("err.ftp.certFingerprint"));
    }
    pin_cert(cert_pin_key(&host, port), fingerprint).await
}

// ---------- Error and validation helpers ----------

fn ftp_err(e: FtpError) -> String {
    if let FtpError::ConnectionError(error) = &e {
        use std::io::ErrorKind::*;
        // The name has characters the profile's encoding cannot carry; the command was not sent.
        if error.kind() == InvalidInput {
            return crate::err!("err.ftp.nameEncoding");
        }
        // A connection that could not be established (not dropped): triggers switching to active mode if the passive data port is closed.
        if matches!(
            error.kind(),
            TimedOut | ConnectionRefused | HostUnreachable | NetworkUnreachable
        ) {
            return crate::err!("err.ftp.dataUnreachable", error = error);
        }
        return crate::err!("err.ftp.connectionLost", error = error);
    }
    if matches!(
        &e,
        FtpError::BadResponse | FtpError::DataConnectionAlreadyOpen
    ) {
        return FTP_CLOSED.into();
    }
    let FtpError::UnexpectedResponse(r) = &e else {
        return crate::err!("err.ftp.error", error = e);
    };
    let (code, reply) = reply_parts(r);
    let key = match code {
        421 => FTP_CLOSED_BY_SERVER,
        425 | 426 => "err.ftp.dataFailed",
        450 => "err.ftp.busy",
        451 => "err.ftp.serverError",
        452 => "err.ftp.noSpace",
        530 => "err.ftp.notLoggedIn",
        550 if ["denied", "permission", "not allowed", "forbidden"]
            .iter()
            .any(|w| reply.to_lowercase().contains(w)) =>
        {
            "err.ftp.denied"
        }
        550 => "err.ftp.unavailable",
        552 => "err.ftp.quota",
        553 => "err.ftp.nameRefused",
        554 => "err.ftp.cannotResume",
        _ => return crate::err!("err.ftp.error", error = e, code = code),
    };
    // `reply` is the whole reply as shown ("553 Could not create file.", or "553" without text): the templates
    // print it as is, so an empty text leaves no dangling space. `code` stays apart for the frontend's classifier.
    let reply = if reply.is_empty() {
        code.to_string()
    } else {
        format!("{code} {reply}")
    };
    crate::types::tr_err(key, &[("code", &code), ("reply", &reply)])
}

/// A reply's code and its text without the code prefix of each line: `553 Could not create file.` →
/// (553, "Could not create file."). The code comes from the text, as suppaftp has no `Status` for some (554).
/// Only the reply's own code followed by `-`, a space or nothing is a prefix: text lines such as dates stay whole.
fn reply_parts(r: &suppaftp::types::Response) -> (u32, String) {
    let text = String::from_utf8_lossy(&r.body);
    let first = text.lines().next().unwrap_or_default();
    let code = match first.get(..3) {
        Some(digits)
            if digits.bytes().all(|b| b.is_ascii_digit())
                && matches!(first.as_bytes().get(3), None | Some(b' ' | b'-')) =>
        {
            digits.parse().unwrap_or(0)
        }
        _ => r.status.code(),
    };
    let prefix = code.to_string();
    let reply = text
        .lines()
        .map(|l| {
            match l.strip_prefix(prefix.as_str()) {
                Some(rest) if rest.is_empty() => rest,
                Some(rest) => rest.strip_prefix(['-', ' ']).unwrap_or(l),
                None => l,
            }
            .trim()
        })
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    (code, reply)
}

fn ftp_connect_err(e: FtpError) -> String {
    crate::err!("err.ftp.connect", error = e)
}

fn ftp_tls_err(e: FtpError) -> String {
    crate::err!("err.ftp.tls", error = e)
}

/// Marks that the server accepted `AUTH TLS` (the handshake only starts after its 234 reply), so a refused AUTH
/// is told apart from a PBSZ/PROT refused after the handshake. Hand-written `async_trait` signature.
#[derive(Debug)]
struct AuthTlsAccepted(AsyncRustlsConnector, Arc<AtomicBool>);

impl AsyncTlsConnector for AuthTlsAccepted {
    type Stream = AsyncRustlsStream;

    fn connect<'a, 'b, 'f>(
        &'a self,
        domain: &'b str,
        stream: tokio::net::TcpStream,
    ) -> Pin<Box<dyn Future<Output = FtpResult<Self::Stream>> + Send + 'f>>
    where
        'a: 'f,
        'b: 'f,
        Self: 'f,
    {
        self.1.store(true, Ordering::Relaxed);
        self.0.connect(domain, stream)
    }
}

/// `into_secure`: only a refused `AUTH TLS` (e.g. vsftpd without TLS answers 530) means the server has no FTPES.
/// A PBSZ/PROT refused after the handshake is a TLS problem, not a reason to drop encryption; 421 is closing.
fn ftp_secure_err(e: FtpError, auth_accepted: bool) -> String {
    match &e {
        FtpError::UnexpectedResponse(r) if !auth_accepted && r.status != Status::NotAvailable => {
            "err.ftp.tlsUnsupported".into()
        }
        _ => ftp_tls_err(e),
    }
}

/// Only a refused login is a wrong user or password. The rest (a dropped connection, "500 OOPS: ...") must not ask
/// for another password.
fn ftp_auth_err(e: FtpError) -> String {
    match &e {
        FtpError::UnexpectedResponse(r) if matches!(r.status.code(), 332 | 430 | 530..=539) => {
            crate::err!("err.ftp.auth", error = e)
        }
        FtpError::ConnectionError(_) => ftp_connect_err(e),
        _ => ftp_err(e),
    }
}

/// `ftp_login_err` on an unencrypted connection: some servers refuse the login there whatever the password, with
/// different codes ("530 Non-anonymous sessions must use encryption.", "550 SSL/TLS required ...", "421 ... TLS").
fn ftp_plain_login_err(e: FtpError) -> String {
    if let FtpError::UnexpectedResponse(r) = &e {
        let (code, reply) = reply_parts(r);
        let words = reply.to_ascii_lowercase();
        let words: Vec<_> = words.split(|c: char| !c.is_ascii_alphabetic()).collect();
        if ["tls", "ssl", "ftps", "ftpes", "encryption", "encrypted"]
            .iter()
            .any(|w| words.contains(w))
        {
            return crate::err!("err.ftp.tlsRequired", reply = format!("{code} {reply}"));
        }
    }
    ftp_login_err(e, ftp_auth_err)
}

/// A 421 to connecting or logging in, or a 530 that says so, is the server's limit of connections per user or
/// address (FTP_TOO_MANY); anything else is mapped by `other`.
fn ftp_login_err(e: FtpError, other: fn(FtpError) -> String) -> String {
    let too_many = match &e {
        FtpError::UnexpectedResponse(r) if r.status == Status::NotAvailable => true,
        FtpError::UnexpectedResponse(r) if r.status == Status::NotLoggedIn => {
            let text = r.as_string().unwrap_or_default().to_ascii_lowercase();
            ["too many", "maximum", "limit"]
                .iter()
                .any(|w| text.contains(w))
        }
        _ => false,
    };
    if too_many {
        crate::err!("err.ftp.tooManyConnections", error = e)
    } else {
        other(e)
    }
}

fn validate_ftp_arg(s: &str, err: &str) -> CmdResult<()> {
    if s.contains(['\r', '\n', '\0']) {
        return Err(err.to_string());
    }
    Ok(())
}

fn validate_host(host: &str) -> CmdResult<String> {
    let trimmed = host.trim();
    if trimmed.is_empty()
        || trimmed.len() > 253
        || trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(crate::err!("err.ssh.invalidHost"));
    }
    Ok(trimmed.to_string())
}

pub(crate) fn format_addr(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

fn join_remote(dir: &str, name: &str) -> String {
    if dir.is_empty() {
        return name.to_string();
    }
    if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

/// Prevents deleting the root, the current/parent folder or paths that contain `..` / resolve to the root.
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

fn file_name_of(path: &str) -> &str {
    path.rsplit(['/', '\\'])
        .find(|s| !s.is_empty())
        .unwrap_or(path)
}

// ---------- LIST parsing ----------

fn system_time_to_unix(t: SystemTime) -> Option<i64> {
    match t.duration_since(UNIX_EPOCH) {
        Ok(d) => i64::try_from(d.as_secs()).ok(),
        Err(e) => i64::try_from(e.duration().as_secs()).ok().map(|s| -s),
    }
}

fn parse_posix_mode_str(mode: &str) -> Option<(EntryKind, u32)> {
    let bytes = mode.as_bytes();
    if bytes.len() < 10 {
        return None;
    }
    let kind = match bytes[0] {
        b'd' => EntryKind::Dir,
        b'-' => EntryKind::File,
        b'l' => EntryKind::Symlink,
        b'b' | b'c' | b'p' | b's' => EntryKind::Other,
        _ => return None,
    };
    let mut perms: u32 = 0;
    if bytes[1] == b'r' {
        perms |= 0o400;
    }
    if bytes[2] == b'w' {
        perms |= 0o200;
    }
    match bytes[3] {
        b'x' => perms |= 0o100,
        b's' => perms |= 0o4100,
        b'S' => perms |= 0o4000,
        _ => {}
    }
    if bytes[4] == b'r' {
        perms |= 0o040;
    }
    if bytes[5] == b'w' {
        perms |= 0o020;
    }
    match bytes[6] {
        b'x' => perms |= 0o010,
        b's' => perms |= 0o2010,
        b'S' => perms |= 0o2000,
        _ => {}
    }
    if bytes[7] == b'r' {
        perms |= 0o004;
    }
    if bytes[8] == b'w' {
        perms |= 0o002;
    }
    match bytes[9] {
        b'x' => perms |= 0o001,
        b't' => perms |= 0o1001,
        b'T' => perms |= 0o1000,
        _ => {}
    }
    Some((kind, perms))
}

/// The size and name columns of a POSIX LIST line (the name with ` -> target` for links). The owner/group columns vary
/// (some servers leave out the group or the link count), so the date anchors them: it follows the numeric size as
/// `Mon DD HH:MM|YYYY` or ISO `YYYY-MM-DD HH:MM`, and after it comes exactly one space, so names may begin with spaces.
fn posix_columns(line: &str) -> Option<(&str, &str)> {
    // (token, byte offset of its end); mode, links, owner, group, size and a 3-token date are at most 8.
    let mut cols = Vec::with_capacity(9);
    let mut pos = 0;
    while cols.len() < 9 {
        let Some(start) = line[pos..].find(|c: char| !c.is_whitespace()) else {
            break;
        };
        let start = pos + start;
        pos = line[start..]
            .find(char::is_whitespace)
            .map_or(line.len(), |end| start + end);
        cols.push((&line[start..pos], pos));
    }
    let num = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let time_or_year = |s: &str| {
        (s.len() == 4 && num(s))
            || (s.len() == 5 && s.as_bytes()[2] == b':' && num(&s[..2]) && num(&s[3..]))
    };
    let iso_date = |s: &str| s.len() == 10 && s.as_bytes()[4] == b'-' && s.as_bytes()[7] == b'-';
    let tok = |i: usize| cols.get(i).map_or("", |c| c.0);
    // The date starts after mode, owner and size at the earliest, and after links, owner, group and size at the latest.
    let (size, last) = (3..=5).find_map(|d| {
        if !num(tok(d - 1)) {
            return None;
        }
        let last = if iso_date(tok(d)) && tok(d + 1).contains(':') {
            d + 1
        } else if !num(tok(d))
            && (1..=2).contains(&tok(d + 1).len())
            && num(tok(d + 1))
            && time_or_year(tok(d + 2))
        {
            d + 2
        } else {
            return None;
        };
        Some((tok(d - 1), last))
    })?;
    let mut chars = line[cols.get(last)?.1..].chars();
    chars.next();
    Some((size, chars.as_str())).filter(|(_, name)| !name.is_empty())
}

/// The entry name from a POSIX name column: a link's ` -> target` is dropped.
fn posix_name(kind: EntryKind, raw_name: &str) -> &str {
    if kind == EntryKind::Symlink {
        raw_name
            .split_once(" -> ")
            .map(|(n, _)| n)
            .unwrap_or(raw_name)
    } else {
        raw_name
    }
}

/// Parses POSIX or DOS LIST lines when the standard `suppaftp::list::File::from_str` fails.
fn parse_list_fallback(dir: &str, line: &str) -> Option<FileEntry> {
    // Names may end with spaces: only the start of the line is trimmed.
    let trimmed = line.trim_start();
    if trimmed.trim_end().is_empty() || trimmed.starts_with("total ") {
        return None;
    }

    // 1. POSIX format: `<mode> <links> <owner> <group> <size> <date...> <name>`
    if let Some(first_tok) = trimmed.split_whitespace().next()
        && let Some((kind, perms)) = parse_posix_mode_str(first_tok)
    {
        let (size, raw_name) = posix_columns(trimmed)?;
        let size = size.parse::<u64>().unwrap_or(0);
        let name = posix_name(kind, raw_name);
        let target = (kind == EntryKind::Symlink)
            .then(|| raw_name.split_once(" -> ").map(|(_, t)| t.to_string()))
            .flatten();
        if name == "." || name == ".." {
            return None;
        }
        return Some(FileEntry {
            name: name.to_string(),
            path: join_remote(dir, name),
            kind,
            size,
            mtime: None,
            perms: Some(perms),
            uid: None,
            gid: None,
            target,
        });
    }

    // 2. DOS/Windows format: `<date> <time> <<DIR>|size> <name>`
    let mut rest = trimmed;
    let mut cols = Vec::with_capacity(3);
    for _ in 0..3 {
        rest = rest.trim_start();
        let end = rest.find(char::is_whitespace)?;
        cols.push(&rest[..end]);
        rest = &rest[end..];
    }
    let name = rest.trim_start();
    let is_date = |s: &str| {
        let sep = |c: char| matches!(c, '-' | '/' | '.');
        s.split(sep).count() == 3 && s.chars().all(|c| c.is_ascii_digit() || sep(c))
    };
    // Any other text (an error message, a banner) is not an entry.
    if !is_date(cols[0]) || !cols[1].contains(':') {
        return None;
    }
    if name.is_empty() || name == "." || name == ".." {
        return None;
    }
    if cols[2].eq_ignore_ascii_case("<DIR>") {
        return Some(FileEntry {
            name: name.to_string(),
            path: join_remote(dir, name),
            kind: EntryKind::Dir,
            size: 0,
            mtime: None,
            perms: None,
            uid: None,
            gid: None,
            target: None,
        });
    }
    if let Ok(size) = cols[2].replace(',', "").parse::<u64>() {
        return Some(FileEntry {
            name: name.to_string(),
            path: join_remote(dir, name),
            kind: EntryKind::File,
            size,
            mtime: None,
            perms: None,
            uid: None,
            gid: None,
            target: None,
        });
    }

    None
}

fn parse_list_line(dir: &str, line: &str) -> Option<FileEntry> {
    // Names may end with spaces: only the start of the line is trimmed.
    let trimmed = line.trim_start();
    if trimmed.trim_end().is_empty() || trimmed.starts_with("total ") {
        return None;
    }

    // A mark for an ACL or SELinux context after the mode: `drwxr-xr-x+`.
    let unmarked = trimmed
        .get(..11)
        .filter(|mode| mode.ends_with(['+', '.', '@']) && parse_posix_mode_str(mode).is_some())
        .map(|mode| format!("{}{}", &mode[..10], &trimmed[11..]));
    let trimmed = unmarked.as_deref().unwrap_or(trimmed);

    // Not FtpListFile::from_str: it takes any other text for an MLST line, a file with that text as its name.
    if let Ok(f) = ListParser::parse_posix(trimmed).or_else(|_| ListParser::parse_dos(trimmed)) {
        let mode = trimmed
            .split_whitespace()
            .next()
            .and_then(parse_posix_mode_str);
        // suppaftp drops the leading spaces of a name.
        let name = match posix_columns(trimmed)
            .filter(|_| mode.is_some())
            .map(|(_, raw)| raw)
        {
            Some(raw) if f.is_symlink() => posix_name(EntryKind::Symlink, raw).to_string(),
            Some(raw) => raw.to_string(),
            None => f.name().to_string(),
        };
        if name.is_empty() || name == "." || name == ".." {
            return None;
        }
        let kind = if f.is_directory() {
            EntryKind::Dir
        } else if f.is_symlink() {
            EntryKind::Symlink
        } else if f.is_file() {
            EntryKind::File
        } else {
            EntryKind::Other
        };
        // Not suppaftp's: it drops setuid, setgid and sticky.
        let perms = mode.map(|(_, perms)| perms);
        return Some(FileEntry {
            path: join_remote(dir, &name),
            name,
            kind,
            size: f.size() as u64,
            mtime: system_time_to_unix(f.modified()),
            perms,
            uid: None,
            gid: None,
            target: f.symlink().map(|t| t.to_string_lossy().into_owned()),
        });
    }

    parse_list_fallback(dir, trimmed)
}

fn parse_list_output(dir: &str, lines: &[String]) -> Vec<FileEntry> {
    let mut entries: Vec<FileEntry> = lines
        .iter()
        .filter_map(|line| parse_list_line(dir, line))
        .collect();
    sort_entries(&mut entries);
    entries
}

/// Parses an MLSD line (RFC 3659: `fact=value;...; name`, exact UTC times); the folder's own and parent entries are skipped.
fn parse_mlsd_line(dir: &str, line: &str) -> Option<FileEntry> {
    let (facts, name) = match line.strip_prefix(' ') {
        Some(name) => ("", name),
        // Fact values cannot contain ';', so the first "; " ends the facts.
        None => line.split_once("; ")?,
    };
    if name.is_empty() || name == "." || name == ".." {
        return None;
    }
    let mut entry = FileEntry {
        name: name.to_string(),
        path: join_remote(dir, name),
        kind: EntryKind::Other,
        size: 0,
        mtime: None,
        perms: None,
        uid: None,
        gid: None,
        target: None,
    };
    for fact in facts.split(';') {
        let Some((key, value)) = fact.split_once('=') else {
            continue;
        };
        match key.to_ascii_lowercase().as_str() {
            "type" => {
                let value = value.to_ascii_lowercase();
                entry.kind = match value.as_str() {
                    "file" => EntryKind::File,
                    "dir" => EntryKind::Dir,
                    "cdir" | "pdir" => return None,
                    "link" => EntryKind::Symlink,
                    // ProFTPD: OS.unix=symlink, Pure-FTPd: OS.unix=slink:<target>
                    v if v.starts_with("os.unix=symlink") || v.starts_with("os.unix=slink") => {
                        EntryKind::Symlink
                    }
                    _ => EntryKind::Other,
                };
            }
            "size" => entry.size = value.parse().unwrap_or(0),
            // suppaftp's MLSx parser reads the `YYYYMMDDHHMMSS[.sss]` UTC time.
            "modify" => {
                entry.mtime = ListParser::parse_mlsd(&format!("modify={value}; x"))
                    .ok()
                    .and_then(|f| system_time_to_unix(f.modified()));
            }
            "unix.mode" => {
                entry.perms = u32::from_str_radix(value, 8).ok().filter(|m| *m <= 0o7777);
            }
            _ => {}
        }
    }
    Some(entry)
}

// ---------- Generic stream operations (shared by Plain & TLS) ----------

/// Runs a listing command and returns its lines. Each read has its own time limit: a huge or slow listing is fine as
/// long as data keeps coming. The outer error ends the session, the inner one is the server's answer.
async fn data_lines<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    listing: &StdMutex<Listing>,
    closed: &watch::Sender<bool>,
    command: String,
) -> CmdResult<FtpResult<Vec<String>>> {
    let opened = ftp_step(closed, async {
        Ok(stream
            .custom_data_command(command, &[Status::AboutToSend, Status::AlreadyOpen])
            .await)
    })
    .await?;
    let mut transfer = match opened {
        Ok((_, transfer)) => transfer,
        Err(e) => return Ok(Err(e)),
    };
    let mut raw = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    loop {
        match read_data(closed, &mut transfer, &mut chunk).await {
            // Some FTPS servers close without close_notify: the completion reply tells whether all of it arrived.
            Ok(Chunk::End | Chunk::Cut) => break,
            Ok(Chunk::Data(n)) => raw.extend_from_slice(&chunk[..n]),
            Err(e) if ends_session(&e) => return Err(e),
            Err(e) => {
                abort_transfer(stream, closed, transfer, &e).await?;
                return Err(e);
            }
        }
    }
    let finished = ftp_step(closed, async { Ok(transfer.finish().await) }).await?;
    if let Err(e) = finished {
        return Ok(Err(e));
    }
    let latin1 = listing.lock().unwrap().latin1;
    Ok(Ok(raw
        .split(|b| *b == b'\n')
        .map(|line| line.strip_suffix(b"\r").unwrap_or(line))
        .filter(|line| !line.is_empty())
        .map(|line| {
            if latin1 {
                line.iter().copied().map(char::from).collect()
            } else {
                String::from_utf8_lossy(line).into_owned()
            }
        })
        .collect()))
}

/// Lists a folder with the connection's listing command. A command the server turns out not to support is replaced
/// for the rest of the connection: MLSD by `LIST -a`, `LIST -a` by plain LIST.
async fn list_dir<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    listing: &StdMutex<Listing>,
    closed: &watch::Sender<bool>,
    path: &str,
) -> CmdResult<Vec<FileEntry>> {
    let initial = listing.lock().unwrap().command;
    let mut command = initial;
    let result = list_with(stream, listing, closed, &mut command, path).await;
    // A refused PASV or PORT looks like a refused listing command: only one that worked is remembered.
    if command != initial && result.is_ok() {
        listing.lock().unwrap().command = command;
    }
    result
}

/// vsftpd answers the listing of a missing or unreadable folder, or of a file, like that of an empty folder. CWD
/// tells them apart; an Err is its refusal.
async fn check_empty<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    closed: &watch::Sender<bool>,
    path: &str,
) -> CmdResult<()> {
    let home = match ftp_step(closed, async { stream.pwd().await.map_err(ftp_err) }).await {
        Ok(home) => home,
        Err(e) if ends_session(&e) => return Err(e),
        Err(_) => return Ok(()),
    };
    ftp_step(closed, async {
        match stream.cwd(path).await {
            Err(e) if matches!(&e, FtpError::UnexpectedResponse(r) if !matches!(r.status.code(), 421 | 550)) => {
                Ok(())
            }
            Err(e) => Err(ftp_err(e)),
            Ok(()) => stream.cwd(&home).await.map_err(ftp_err),
        }
    })
    .await
}

async fn list_with<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    listing: &StdMutex<Listing>,
    closed: &watch::Sender<bool>,
    mode: &mut ListCommand,
    path: &str,
) -> CmdResult<Vec<FileEntry>> {
    if *mode == ListCommand::Mlsd {
        match data_lines(stream, listing, closed, format!("MLSD {path}")).await? {
            Ok(lines) => {
                let mut entries: Vec<FileEntry> = lines
                    .iter()
                    .filter_map(|line| parse_mlsd_line(path, line))
                    .collect();
                sort_entries(&mut entries);
                return Ok(entries);
            }
            // FEAT advertised MLST but MLSD itself is not implemented.
            Err(FtpError::UnexpectedResponse(r)) if matches!(r.status.code(), 500 | 502 | 504) => {
                *mode = ListCommand::ListAll;
            }
            Err(e) => return Err(ftp_err(e)),
        }
    }
    let mut entries = list_lines(stream, listing, closed, mode, path).await?;
    list_times_to_utc(stream, listing, closed, &mut entries).await?;
    Ok(entries)
}

/// The entries of a plain LIST.
async fn listed<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    closed: &watch::Sender<bool>,
    path: &str,
    lines: &[String],
) -> CmdResult<Vec<FileEntry>> {
    if lines.is_empty() {
        check_empty(stream, closed, path).await?;
    }
    Ok(parse_list_output(path, lines))
}

async fn list_lines<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    listing: &StdMutex<Listing>,
    closed: &watch::Sender<bool>,
    mode: &mut ListCommand,
    path: &str,
) -> CmdResult<Vec<FileEntry>> {
    let plain = format!("LIST {path}");
    if *mode == ListCommand::ListAll {
        // Strict RFC 959 servers take `-a /dir` for a path name: they reply with an error or an empty listing.
        // 550 is retried too, as that is how such a server says "no file named `-a /dir`".
        match data_lines(stream, listing, closed, format!("LIST -a {path}")).await? {
            Ok(lines) => {
                let entries = parse_list_output(path, &lines);
                // `.` in the output: the server knows the option, and the folder is empty.
                if !entries.is_empty() || lines.iter().any(|l| l.ends_with(" .")) {
                    return Ok(entries);
                }
                // Empty: only a plain LIST tells an empty folder from an ignored `-a`. Some servers answer an empty
                // folder's plain LIST with 450/550 "no files": that is still the empty folder.
                let entries = match data_lines(stream, listing, closed, plain).await? {
                    Ok(lines) => parse_list_output(path, &lines),
                    Err(e) => {
                        let refused = matches!(e, FtpError::UnexpectedResponse(_));
                        let e = ftp_err(e);
                        if !refused || no_data_connection(&e) {
                            return Err(e);
                        }
                        check_empty(stream, closed, path).await?;
                        return Ok(entries);
                    }
                };
                if entries.is_empty() {
                    check_empty(stream, closed, path).await?;
                } else {
                    *mode = ListCommand::List;
                }
                return Ok(entries);
            }
            Err(FtpError::UnexpectedResponse(r))
                if r.status.code() >= 500 || r.status.code() == 450 =>
            {
                let lines = data_lines(stream, listing, closed, plain)
                    .await?
                    .map_err(ftp_err)?;
                *mode = ListCommand::List;
                return listed(stream, closed, path, &lines).await;
            }
            Err(e) => return Err(ftp_err(e)),
        }
    }
    let lines = data_lines(stream, listing, closed, plain)
        .await?
        .map_err(ftp_err)?;
    listed(stream, closed, path, &lines).await
}

/// LIST times are in the server's time zone, which it does not report: the difference to UTC is measured once per
/// connection with one file's MDTM and taken off every listed time.
/// shortcut: one offset for all files, an hour off for those from the other half of a DST year; fine for "newer".
async fn list_times_to_utc<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    listing: &StdMutex<Listing>,
    closed: &watch::Sender<bool>,
    entries: &mut [FileEntry],
) -> CmdResult<()> {
    // Older files are listed with a date only (midnight).
    let has_time = |m: &i64| m % 86_400 != 0;
    let known = listing.lock().unwrap().shift;
    let shift = match known {
        Some(shift) => shift,
        None => {
            let Some((path, listed)) = entries.iter().find_map(|e| {
                let mtime = e.mtime.filter(has_time)?;
                (e.kind == EntryKind::File).then(|| (e.path.clone(), mtime))
            }) else {
                return Ok(());
            };
            let measured = match ftp_step(closed, remote_mtime(stream, &path)).await {
                Ok(Some(utc)) => match zone_shift(listed, utc) {
                    Some(shift) => shift,
                    // Changed since it was listed: the next listing measures again.
                    None => return Ok(()),
                },
                Err(e) if ends_session(&e) => return Err(e),
                Ok(None) | Err(_) => 0,
            };
            listing.lock().unwrap().shift = Some(measured);
            measured
        }
    };
    for mtime in entries.iter_mut().filter_map(|e| e.mtime.as_mut()) {
        if has_time(mtime) {
            *mtime -= shift;
        }
    }
    Ok(())
}

/// The time zone offset between a LIST time (cut to the minute) and the same file's UTC time; None if the difference is
/// not one (zones are multiples of 15 minutes, up to 14 hours).
fn zone_shift(listed: i64, utc: i64) -> Option<i64> {
    let shift = (listed - utc + 60).div_euclid(900) * 900;
    ((0..=60).contains(&(utc + shift - listed)) && shift.abs() <= 14 * 3600).then_some(shift)
}

/// A name from a server listing must be a single path component that fits in an FTP command line.
fn listed_name_ok(name: &str) -> bool {
    !matches!(name, "" | "." | "..") && !name.contains(['/', '\\', '\r', '\n', '\0'])
}

async fn remove_moved<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    listing: &StdMutex<Listing>,
    closed: &watch::Sender<bool>,
    root: &str,
    files: &[String],
    dirs: &[String],
    extra: Option<Extra<'_>>,
) -> CmdResult<bool> {
    let mut failed: Vec<(String, String)> = Vec::new();
    let mut gone = false;
    let real_root = real_path(stream, closed, root).await?;
    let levels = deepest_first(dirs.to_vec());
    let mut entered = HashSet::new();
    let parent_in = |path: &str, dirs: &HashSet<String>| {
        path.rsplit_once('/')
            .is_some_and(|(dir, _)| dirs.contains(dir))
    };
    for level in levels.iter().rev() {
        let open: Vec<_> = level
            .iter()
            .filter(|d| *d == root || parent_in(d, &entered))
            .map(|d| {
                let below = d.strip_prefix(root).unwrap_or_default();
                (d.clone(), format!("{real_root}{below}"))
            })
            .collect();
        let listed = enter_folders(stream, listing, closed, extra, &open, |_| ()).await?;
        for ((dir, _), listed) in open.into_iter().zip(listed) {
            match listed {
                None => gone |= dir == root,
                Some(Ok(_)) => {
                    entered.insert(dir);
                }
                Some(Err(e))
                    if e.starts_with("err.ftp.folderElsewhere")
                        || original_moved_cause(&e).is_some() =>
                {
                    failed.push((dir, e));
                }
                // Not there any more, or not readable: like any folder that stays.
                Some(Err(_)) => {}
            }
        }
    }
    let files: Vec<_> = files.iter().filter(|f| parent_in(f, &entered)).collect();
    let errands: Vec<_> = files.iter().map(|f| Errand::Rm(f)).collect();
    let removed = run_errands(stream, listing, closed, extra, &errands, |_| ()).await?;
    for (file, outcome) in files.into_iter().zip(removed) {
        if let Err(e) = outcome {
            failed.push((file.clone(), e));
        }
    }
    for mut level in levels {
        level.retain(|d| entered.contains(d));
        let errands: Vec<_> = level.iter().map(|d| Errand::Rmdir(d)).collect();
        let removed = run_errands(stream, listing, closed, extra, &errands, |_| ()).await?;
        // One that stays holds something that was not moved.
        gone |= level
            .iter()
            .zip(removed)
            .any(|(d, r)| d == root && r.is_ok());
    }
    crate::ops::partial("err.fs.removePartial", &failed, root)?;
    Ok(gone)
}

/// Where the server says `path` is once the links above it are resolved; `path` itself must not be one.
async fn real_path<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    closed: &watch::Sender<bool>,
    path: &str,
) -> CmdResult<String> {
    let (dir, name) = path
        .trim_end_matches('/')
        .rsplit_once('/')
        .unwrap_or((".", path));
    let dir = if dir.is_empty() { "/" } else { dir };
    let real = real_dir(stream, closed, dir, true).await?;
    Ok(join_remote(real.as_deref().unwrap_or(dir), name))
}

fn folder_elsewhere(path: &str) -> String {
    crate::err!("err.ftp.folderElsewhere", path = path)
}

/// Opens folders (path, `real_path`) to delete what is in them. Some servers list a link to a folder as a folder
/// (pyftpdlib's MLSD, ProFTPD with ShowSymlinks off) and list what it points to, which may be anywhere on the server.
/// So each one is first deleted as it is, which removes a link and refuses a folder that holds something, and only
/// a folder that is really in its place is listed. None: it is gone; Err: nothing in it may be touched.
async fn enter_folders<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    listing: &StdMutex<Listing>,
    closed: &watch::Sender<bool>,
    extra: Option<Extra<'_>>,
    dirs: &[(String, String)],
    done: impl Fn(&Outcome),
) -> CmdResult<Vec<Option<Outcome>>> {
    let errands: Vec<_> = dirs.iter().map(|(dir, _)| Errand::Unlink(dir)).collect();
    let removed = run_errands(stream, listing, closed, extra, &errands, done).await?;
    let mut tried = HashSet::new();
    let mut found = Vec::with_capacity(dirs.len());
    for (dir, removed) in dirs.iter().zip(removed) {
        found.push(match removed {
            Ok(_) => None,
            Err(e) => Some(is_folder(stream, listing, closed, dir, e, &mut tried).await?),
        });
    }
    let errands: Vec<_> = dirs
        .iter()
        .zip(&found)
        .filter_map(|((dir, real), found)| match found {
            Some(Ok(sure)) => Some(Errand::ListReal(dir, real, *sure)),
            _ => None,
        })
        .collect();
    let listed = run_errands(stream, listing, closed, extra, &errands, |_| ()).await?;
    let mut listed = listed.into_iter();
    Ok(found
        .into_iter()
        .map(|found| match found? {
            Ok(_) => listed.next(),
            Err(e) => Some(Err(e)),
        })
        .collect())
}

/// Whether the refused RMD (`error`) proves that `dir` (path, `real_path`) is a folder and no link: Ok(false) if only
/// together with `check_deletable`; Err: it is not entered, and why. The real path is not enough: ProFTPD shows a link
/// as entered in PWD. But a folder that holds something is "not empty" and a link is "not a directory"; permissions
/// come before both, so without them it may be either. `tried`: folders in which nothing could be created.
async fn is_folder<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    listing: &StdMutex<Listing>,
    closed: &watch::Sender<bool>,
    (dir, real): &(String, String),
    error: String,
    tried: &mut HashSet<String>,
) -> CmdResult<CmdResult<bool>> {
    let reply = refusal_words(&error);
    // vsftpd says this whatever the reason is. But it lists links as links, and its PWD resolves them.
    if reply == " 550 remove directory operation failed " {
        return Ok(Ok(true));
    }
    // FileZilla Server says the first of a full folder, and on Windows also of a file; BusyBox says the second of
    // everything. Nothing could be learned from them, but both list links as links, except junctions on Windows, where
    // RMD deletes the junction itself.
    if [" 550 unknown error ", " 550 error "].contains(&reply.as_str()) {
        return Ok(Ok(false));
    }
    let refusal = without_names(&reply, dir, real);
    let says = |text: &str| refusal.contains(text);
    let link = says(" not a directory ");
    let denied = [
        " denied ",
        " permission ",
        " not permitted ",
        " not allowed ",
        " forbidden ",
        " read only ",
    ]
    .into_iter()
    .any(says);
    // At the end, as names of unknown folders may come before it; a name with these words may be sent in another encoding.
    let not_empty = refusal.ends_with(" not empty ")
        && ![dir, real]
            .into_iter()
            .any(|p| words(p).contains(" not empty "));
    match (not_empty, link, denied) {
        (true, false, false) => return Ok(Ok(true)),
        (false, true, _) => return Ok(Err(folder_elsewhere(dir))),
        (false, false, true) => return Ok(Err(error)),
        _ => {}
    }
    // Another language: the server's own words are learned.
    let learned = || {
        let words = listing.lock().unwrap().not_empty.clone();
        words.map(|words| without_names(&words, dir, real) == refusal)
    };
    if learned() == Some(true) {
        return Ok(Ok(false));
    }
    if real_dir(stream, closed, dir, false).await?.is_none() {
        // Not there any more, or not readable.
        return Ok(Err(error));
    }
    let parent = dir.rsplit_once('/').map_or("", |(parent, _)| parent);
    if learned().is_none() && tried.insert(parent.to_string()) {
        let words = not_empty_words(stream, listing, dir.trim_end_matches('/'), real).await?;
        listing.lock().unwrap().not_empty = words;
        if learned() == Some(true) {
            return Ok(Ok(false));
        }
    }
    Ok(Err(folder_elsewhere(dir)))
}

/// What the server answers to the RMD of a folder that holds something, asked of a temporary one beside `dir`; without
/// names, and empty if it says the same of a file, so that its words do not tell a folder from a link. None: it could
/// not be asked here.
/// shortcut: if the connection drops meanwhile the hidden folder stays, delete it over a new login if that ever shows.
async fn not_empty_words<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    listing: &StdMutex<Listing>,
    dir: &str,
    real: &str,
) -> CmdResult<Option<String>> {
    // A cancel does not stop it before the folder is deleted again.
    let _unfinished = Waiting::new(&UNFINISHED);
    let steady = watch::channel(false).0;
    let id = Uuid::new_v4().simple().to_string();
    let suffix = format!(".xaxa-{}.tmp", &id[..8]);
    let tmp = crate::sftp::sibling(dir, ".", &suffix);
    let real_tmp = crate::sftp::sibling(real, ".", &suffix);
    let file = join_remote(&tmp, file_name_of(&tmp));
    match run_errand(stream, listing, &steady, &Errand::Mkdir(&tmp)).await {
        Ok(_) => {}
        Err(e) if ends_session(&e) => return Err(e),
        Err(_) => return Ok(None),
    }
    let stored = store_bytes(stream, &steady, &file, b"").await;
    if let Err(e) = &stored
        && ends_session(e)
        // The server's data port was not reached, which its control connection survives.
        && !e.starts_with(FTP_DATA_UNREACHABLE)
    {
        return Err(e.clone());
    }
    let mut said = Vec::new();
    let mut errands = vec![Errand::Rm(&file), Errand::Rmdir(&tmp)];
    if stored.is_ok() {
        errands.splice(..0, [Errand::Rmdir(&tmp), Errand::Rmdir(&file)]);
    }
    for errand in &errands {
        match run_errand(stream, listing, &steady, errand).await {
            Err(e) if ends_session(&e) => return Err(e),
            Err(e) => said.push(without_names(&refusal_words(&e), &tmp, &real_tmp)),
            Ok(_) => said.push(String::new()),
        }
    }
    match stored {
        Ok(()) if said[0] != said[1] => Ok(Some(said.swap_remove(0))),
        Ok(()) => Ok(Some(String::new())),
        // Another data mode may work: the caller tries again with it.
        Err(e) if ends_session(&e) || no_data_connection(&e) => Err(e),
        Err(_) => Ok(None),
    }
}

/// Renames the folder and back: a server that says "cannot delete" both of a full folder and of one that may not be
/// deleted would otherwise pass off somebody else's link in a shared folder (sticky bit) as a full folder. Renaming
/// needs the same right as deleting.
async fn check_deletable<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    dir: &str,
) -> CmdResult<()> {
    let _unfinished = Waiting::new(&UNFINISHED);
    let steady = watch::channel(false).0;
    let id = Uuid::new_v4().simple().to_string();
    let aside = crate::sftp::sibling(
        dir.trim_end_matches('/'),
        "",
        &format!(".xaxa-{}.tmp", &id[..8]),
    );
    let moved = |error| crate::err!("err.ftp.originalMoved", path = aside, error = error);
    let mut rename = async |from: &str, to: &str| {
        ftp_step(&steady, async {
            stream.rename(from, to).await.map_err(ftp_err)
        })
        .await
    };
    match rename(dir, &aside).await {
        Ok(()) => {}
        Err(e) if e.starts_with(FTP_CLOSED_BY_SERVER) => return Err(e),
        // Without an answer it may have been renamed.
        Err(e) if ends_session(&e) => return Err(moved(e)),
        Err(_) => return Err(folder_elsewhere(dir)),
    }
    rename(&aside, dir).await.map_err(moved)
}

/// The words of a text in lower case, each between spaces.
fn words(text: &str) -> String {
    let words: Vec<_> = text
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();
    format!(" {} ", words.join(" ").to_lowercase())
}

/// The words of the reply in an error of `ftp_err`.
fn refusal_words(error: &str) -> String {
    let params = error.split_once('|').map_or("", |(_, params)| params);
    let params: serde_json::Value = serde_json::from_str(params).unwrap_or_default();
    let reply = params["reply"].as_str().or(params["error"].as_str());
    words(reply.unwrap_or(error))
}

/// `text` (of `words`) without the folder's name in it, which may be any words.
fn without_names(text: &str, path: &str, real: &str) -> String {
    let mut text = text.to_string();
    for name in [real, path, file_name_of(path)] {
        let name = words(name);
        while !name.trim().is_empty() && text.contains(&name) {
            text = text.replace(&name, " ");
        }
    }
    text
}

/// Each FTP command gets its own timeout: a large tree over a slow link can take far longer than one.
#[allow(clippy::too_many_arguments)]
async fn remove_path<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    listing: &StdMutex<Listing>,
    closed: &watch::Sender<bool>,
    path: &str,
    recursive: bool,
    op: &Op,
    extra: Option<Extra<'_>>,
) -> CmdResult<()> {
    if !recursive {
        // Try deleting as a file first; done if it succeeds.
        let rm_err = match ftp_step(closed, async { stream.rm(path).await.map_err(ftp_err) }).await
        {
            Ok(()) => return Ok(()),
            Err(e) if ends_session(&e) => return Err(e),
            Err(e) => e,
        };
        match ftp_step(closed, async { stream.rmdir(path).await.map_err(ftp_err) }).await {
            Ok(()) => return Ok(()),
            Err(e) if ends_session(&e) => return Err(e),
            Err(_) => {}
        }
        return match list_dir(stream, listing, closed, path).await {
            Ok(entries) if !entries.is_empty() => Err("err.fs.notEmpty".into()),
            Err(e) if ends_session(&e) => Err(e),
            _ => Err(rm_err),
        };
    }

    // Entries the server refuses to delete are reported at the end; the rest is deleted.
    let mut failed: Vec<(String, String)> = Vec::new();
    let step = |outcome: &Outcome| {
        if outcome.is_ok() {
            op.step();
        }
    };
    // Folders breadth-first, their files deleted on the way; then the folders, children before parents.
    let mut dirs = vec![(path.to_string(), real_path(stream, closed, path).await?)];
    let mut i = 0usize;
    let mut entered = Vec::new();
    while i < dirs.len() {
        let batch = &dirs[i..dirs.len().min(i + SCAN_BATCH)];
        let listings = enter_folders(stream, listing, closed, extra, batch, step).await?;
        let (mut files, mut inner) = (Vec::new(), Vec::new());
        for ((dir, real), entries) in batch.iter().zip(listings) {
            i += 1;
            let entries = match entries {
                None => continue,
                Some(Ok(entries)) => entries,
                Some(Err(e)) if dir == path => return Err(e),
                Some(Err(e)) => {
                    failed.push((dir.clone(), e));
                    continue;
                }
            };
            entered.push(dir.clone());
            // Never delete outside the folder; a skipped entry makes its folder's RMD fail ("not empty").
            for entry in entries.into_iter().filter(|e| listed_name_ok(&e.name)) {
                if entry.kind == EntryKind::Dir {
                    inner.push((entry.path, join_remote(real, &entry.name)));
                } else {
                    files.push(entry.path);
                }
            }
        }
        dirs.extend(inner);
        let errands: Vec<_> = files.iter().map(|f| Errand::Rm(f)).collect();
        let removed = run_errands(stream, listing, closed, extra, &errands, step).await?;
        for (file, outcome) in files.iter().zip(removed) {
            if let Err(e) = outcome {
                failed.push((file.clone(), e));
            }
        }
    }

    for level in deepest_first(entered) {
        let errands: Vec<_> = level.iter().map(|d| Errand::Rmdir(d)).collect();
        let removed = run_errands(stream, listing, closed, extra, &errands, step).await?;
        for (d, outcome) in level.iter().zip(removed) {
            let inside = format!("{}/", d.trim_end_matches('/'));
            // It may still hold an entry that failed, which is what is reported.
            if let Err(e) = outcome
                && !failed.iter().any(|(p, _)| p == d || p.starts_with(&inside))
            {
                failed.push((d.clone(), e));
            }
        }
    }
    crate::ops::partial("err.fs.removePartial", &failed, path)
}

async fn remote_size<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    path: &str,
) -> CmdResult<Option<u64>> {
    match stream.size(path).await {
        Ok(size) => Ok(Some(size as u64)),
        Err(FtpError::UnexpectedResponse(response)) if response.status != Status::NotAvailable => {
            Ok(None)
        }
        Err(error) => Err(ftp_err(error)),
    }
}

/// Modification time (MDTM, UTC) for the resume check; None if the server does not report it.
async fn remote_mtime<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    path: &str,
) -> CmdResult<Option<i64>> {
    match stream.mdtm(path).await {
        // Read with the MLSx time parser, like MLSD listings.
        Ok(time) => Ok(ListParser::parse_mlsd(&format!(
            "modify={}; x",
            time.strftime("%Y%m%d%H%M%S")
        ))
        .ok()
        .and_then(|f| system_time_to_unix(f.modified()))),
        Err(FtpError::UnexpectedResponse(response)) if response.status != Status::NotAvailable => {
            Ok(None)
        }
        Err(FtpError::BadResponse) => Ok(None),
        Err(error) => Err(ftp_err(error)),
    }
}

enum Chunk {
    Data(usize),
    End,
    /// The connection closed without TLS close_notify: complete only if the server says so (226) and the size matches.
    Cut,
}

/// Reads from a data connection. Its failure is `err.ftp.dataFailed` (cut off, worth resuming), not a local file error.
async fn read_data<T: TokioTlsStream + Send>(
    closed: &watch::Sender<bool>,
    transfer: &mut TransferStream<T>,
    buf: &mut [u8],
) -> CmdResult<Chunk> {
    ftp_step(closed, async {
        match transfer.read(buf).await {
            Ok(0) => Ok(Chunk::End),
            Ok(n) => Ok(Chunk::Data(n)),
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => Ok(Chunk::Cut),
            Err(e) => Err(data_err(e)),
        }
    })
    .await
}

fn data_err(e: std::io::Error) -> String {
    crate::err!("err.ftp.dataFailed", reply = e)
}

async fn read_bytes_from<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    closed: &watch::Sender<bool>,
    path: &str,
) -> CmdResult<Vec<u8>> {
    let size = ftp_step(closed, remote_size(stream, path)).await?;
    if size.is_some_and(|size| size > TEXT_LIMIT) {
        return Err(crate::err!("err.sftp.tooBig"));
    }

    let mut transfer = ftp_step(closed, async {
        stream.retr_as_stream(path).await.map_err(ftp_err)
    })
    .await?;
    let mut buf = Vec::new();
    let mut chunk = vec![0u8; TRANSFER_CHUNK];
    let error = loop {
        match read_data(closed, &mut transfer, &mut chunk).await {
            Ok(Chunk::End) => break None,
            Ok(Chunk::Cut) if size == Some(buf.len() as u64) => break None,
            Ok(Chunk::Cut) => break Some(data_err(std::io::ErrorKind::UnexpectedEof.into())),
            Ok(Chunk::Data(n)) => {
                buf.extend_from_slice(&chunk[..n]);
                if (buf.len() as u64) > TEXT_LIMIT {
                    break Some(crate::err!("err.sftp.tooBig"));
                }
            }
            Err(e) => break Some(e),
        }
    };
    if let Some(error) = error {
        abort_transfer(stream, closed, transfer, &error).await?;
        return Err(error);
    }
    ftp_step(closed, async { transfer.finish().await.map_err(ftp_err) }).await?;
    Ok(buf)
}

async fn read_text_from<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    closed: &watch::Sender<bool>,
    path: &str,
) -> CmdResult<String> {
    let buf = read_bytes_from(stream, closed, path).await?;
    if buf.contains(&0) {
        return Err(crate::err!("err.sftp.notText"));
    }
    String::from_utf8(buf).map_err(|_| crate::err!("err.sftp.notText"))
}

async fn store_bytes<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    closed: &watch::Sender<bool>,
    path: &str,
    content: &[u8],
) -> CmdResult<()> {
    let mut transfer = ftp_step(closed, async {
        stream.put_with_stream(path).await.map_err(ftp_err)
    })
    .await?;
    for chunk in content.chunks(64 * 1024) {
        let written = ftp_step(closed, async {
            transfer.write_all(chunk).await.map_err(data_err)
        });
        if let Err(error) = written.await {
            abort_transfer(stream, closed, transfer, &error).await?;
            return Err(error);
        }
    }
    finish_upload(stream, closed, transfer).await
}

/// Ends an upload. A server that refuses the data connection only after the TLS 1.3 handshake (see `needs_tls12`) resets
/// it, which can break the closing first; `finish` then reports that instead of the reply that says why.
async fn finish_upload<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    closed: &watch::Sender<bool>,
    mut transfer: TransferStream<T>,
) -> CmdResult<()> {
    if let Err(e) = ftp_step(closed, async { Ok(transfer.shutdown().await) }).await? {
        let error = ftp_err(FtpError::ConnectionError(e));
        abort_transfer(stream, closed, transfer, "").await?;
        return Err(error);
    }
    ftp_step(closed, async { transfer.finish().await.map_err(ftp_err) }).await
}

/// The listing entry of `path` in its parent folder, if the listing is available. A failed listing falls back to
/// `None`; a connection error is returned.
async fn remote_entry<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    listing: &StdMutex<Listing>,
    closed: &watch::Sender<bool>,
    path: &str,
) -> CmdResult<Option<FileEntry>> {
    let Some((dir, name)) = path.rsplit_once('/') else {
        return Ok(None);
    };
    let dir = if dir.is_empty() { "/" } else { dir };
    match list_dir(stream, listing, closed, dir).await {
        Ok(entries) => {
            listing.lock().unwrap().remember(dir, &entries);
            Ok(entries.into_iter().find(|e| e.name == name))
        }
        Err(e) if ends_session(&e) || no_data_connection(&e) => Err(e),
        Err(_) => Ok(None),
    }
}

/// The entry of `path` in the folder listed last, if that was a moment ago.
fn recent_entry(listing: &StdMutex<Listing>, path: &str) -> Option<FileEntry> {
    let (dir, name) = path.rsplit_once('/')?;
    let dir = if dir.is_empty() { "/" } else { dir };
    let listing = listing.lock().unwrap();
    let recent = listing.recent.as_ref()?;
    (recent.dir == dir && recent.at.elapsed() < RECENT_LISTING)
        .then(|| recent.entries.get(name).cloned())
        .flatten()
}

/// `remote_entry` answered from the folder's recent listing if it holds the file: transferring many single files of a
/// large folder must not list it again for each.
async fn known_entry<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    listing: &StdMutex<Listing>,
    closed: &watch::Sender<bool>,
    path: &str,
) -> CmdResult<Option<FileEntry>> {
    match recent_entry(listing, path) {
        Some(entry) => Ok(Some(entry)),
        None => remote_entry(stream, listing, closed, path).await,
    }
}

/// Saves into a temp file in the same folder and renames it over the target, so a dropped data connection never
/// leaves the target truncated. The temp file first gets the target's mode; if the server refuses that, the target
/// is overwritten in place as before rather than widening its permissions. A server that will not rename over an
/// existing file (IIS) has the target moved aside first and put back if the swap fails.
/// shortcut: a symlink is written in place (a rename would replace the link itself), which is not atomic.
async fn write_text_to<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    listing: &StdMutex<Listing>,
    closed: &watch::Sender<bool>,
    path: &str,
    content: &[u8],
) -> CmdResult<()> {
    let existing = remote_entry(stream, listing, closed, path).await?;
    listing.lock().unwrap().forget(path);
    if existing
        .as_ref()
        .is_some_and(|e| e.kind == EntryKind::Symlink)
    {
        return store_bytes(stream, closed, path, content).await;
    }

    let id = Uuid::new_v4().simple().to_string();
    let tmp = crate::sftp::sibling(path, ".", &format!(".xaxa-{}.tmp", &id[..8]));
    // Removes the temp file after a failure that left the session usable.
    macro_rules! fail {
        ($error:expr) => {{
            let error: String = $error;
            if !ends_session(&error) {
                let _ = ftp_step(closed, async { stream.rm(&tmp).await.map_err(ftp_err) }).await;
            }
            return Err(error);
        }};
    }
    match store_bytes(stream, closed, &tmp, content).await {
        Ok(()) => {}
        // No new files in this folder (or no such names): an existing file can still be writable itself.
        Err(e) if existing.is_some() && temp_refused(&e) => {
            return store_bytes(stream, closed, path, content).await;
        }
        Err(e) => fail!(e),
    }
    if let Some(mode) = existing.as_ref().and_then(|e| e.perms) {
        let command = chmod_command(&tmp, mode)?;
        match ftp_step(closed, async {
            stream.site(&command).await.map(drop).map_err(ftp_err)
        })
        .await
        {
            Ok(_) => {}
            Err(e) if ends_session(&e) => return Err(e),
            Err(_) => {
                let _ = ftp_step(closed, async { stream.rm(&tmp).await.map_err(ftp_err) }).await;
                return store_bytes(stream, closed, path, content).await;
            }
        }
    }
    let rename_err = match ftp_step(closed, async {
        stream.rename(tmp.as_str(), path).await.map_err(ftp_err)
    })
    .await
    {
        Ok(()) => return Ok(()),
        Err(e)
            if ends_session(&e)
                || !existing.as_ref().is_some_and(|e| e.kind == EntryKind::File) =>
        {
            fail!(e)
        }
        Err(e) => e,
    };

    match swap_in(stream, closed, &tmp, path, rename_err).await {
        // The temp file holds the only copy under a name of this folder until the user has put the original back.
        Err(e) if original_moved_cause(&e).is_none() => fail!(e),
        result => result,
    }
}

/// The server refuses to create a temp file in this folder: no permission there, or a name it does not allow.
fn temp_refused(error: &str) -> bool {
    matches!(
        error.split('|').next(),
        Some("err.ftp.denied" | "err.ftp.unavailable" | "err.ftp.nameRefused")
    )
}

/// Aborts the transfer that failed with `error`. An Err replaces that error: either the server had already said why it
/// ended the transfer (disk full, quota), or ABOR failed and the control connection is out of sync, which ends the
/// session.
async fn abort_transfer<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    closed: &watch::Sender<bool>,
    transfer: TransferStream<T>,
    error: &str,
) -> CmdResult<()> {
    if ends_session(error) {
        return Ok(());
    }
    let refusal = ftp_step(closed, async {
        match stream.abort(transfer).await {
            Ok(()) => Ok(None),
            Err(e @ FtpError::UnexpectedResponse(_)) => match ftp_err(e) {
                e if ends_session(&e) => Err(e),
                e => Ok(Some(e)),
            },
            Err(e) => Err(crate::err!("err.ftp.connectionLost", error = e)),
        }
    })
    .await?;
    // The reply above may have been the transfer's own; the one to ABOR is then still on its way.
    let answers = [Status::ClosingDataConnection, Status::DataConnectionOpen];
    let _ = tokio::time::timeout(Duration::from_secs(1), stream.read_response_in(&answers)).await;
    refusal.map_or(Ok(()), Err)
}

/// Transfer progress; for folder transfers it is reported over the total bytes of all files.
/// Shared by the sessions of a folder download (see download_files).
struct Progress<'a> {
    app: &'a AppHandle,
    id: &'a str,
    done: AtomicU64,
    total: AtomicU64,
    /// When the last event was sent; None before the first.
    last: StdMutex<Option<Instant>>,
}

impl<'a> Progress<'a> {
    fn new(app: &'a AppHandle, id: &'a str) -> Self {
        Self {
            app,
            id,
            done: AtomicU64::new(0),
            total: AtomicU64::new(0),
            last: StdMutex::new(None),
        }
    }

    /// Whether the last event is long enough ago for another one; the first is always due.
    fn due(&self) -> bool {
        let last = *self.last.lock().unwrap();
        last.is_none_or(|at| at.elapsed() >= Duration::from_millis(100))
    }

    /// Files found so far while a folder is scanned.
    fn scanned(&self, files: usize) {
        if self.due() {
            *self.last.lock().unwrap() = Some(Instant::now());
            crate::sftp::emit_scanned(self.app, self.id, files);
        }
    }

    fn set_total(&self, total: u64) {
        self.total.store(total, Ordering::Relaxed);
    }

    fn emit(&self, current: &str) {
        *self.last.lock().unwrap() = Some(Instant::now());
        let done = self.done.load(Ordering::Relaxed);
        let total = self.total.load(Ordering::Relaxed).max(done);
        emit_progress(self.app, self.id, done, total, current);
    }

    fn add(&self, n: u64, current: &str) {
        self.done.fetch_add(n, Ordering::Relaxed);
        if self.due() {
            self.emit(current);
        }
    }
}

/// Item in a folder transfer plan; `parent` is the index of the parent folder in the folder list.
struct Item<L> {
    local: L,
    remote: String,
    parent: usize,
    name: String,
    size: u64,
    mtime: Option<i64>,
    /// Permission bits reported for a file; None if the listing has none or it is a link.
    perms: Option<u32>,
}

fn not_dir(path: &dyn std::fmt::Display) -> String {
    crate::err!("err.ftp.targetNotDir", path = path)
}

/// A file cannot replace a folder: reported like any other skipped entry, so a move keeps its source.
fn is_dir(path: &dyn std::fmt::Display) -> String {
    crate::err!("err.fs.targetIsDir", path = path)
}

fn local_mtime(meta: &std::fs::Metadata) -> Option<i64> {
    meta.modified().ok().and_then(system_time_to_unix)
}

/// Whether the remote path is a folder: tried with CWD, then the working folder is restored.
async fn remote_is_dir<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    closed: &watch::Sender<bool>,
    path: &str,
) -> CmdResult<bool> {
    Ok(real_dir(stream, closed, path, false).await?.is_some())
}

/// Some if `path` is a folder (a link to one too); with `real`, its path with links resolved (PWD after CWD).
async fn real_dir<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    closed: &watch::Sender<bool>,
    path: &str,
    real: bool,
) -> CmdResult<Option<String>> {
    let home = ftp_step(closed, async { stream.pwd().await.map_err(ftp_err) }).await?;
    let is_dir = ftp_step(closed, async {
        match stream.cwd(path).await {
            Ok(()) => Ok(true),
            Err(FtpError::UnexpectedResponse(r)) if r.status != Status::NotAvailable => Ok(false),
            Err(e) => Err(ftp_err(e)),
        }
    })
    .await?;
    if !is_dir {
        return Ok(None);
    }
    let resolved = if real {
        ftp_step(closed, async { stream.pwd().await.map_err(ftp_err) }).await?
    } else {
        String::new()
    };
    ftp_step(closed, async { stream.cwd(&home).await.map_err(ftp_err) }).await?;
    Ok(Some(resolved))
}

/// Whether a link to the folder `real` (PWD after CWD to `link`) is walked: each target once, never the download's
/// folder or one above it, and not when PWD names the link itself. A server that does not resolve links there
/// (ProFTPD shows the path as entered) would otherwise walk `loop -> .` deeper and deeper.
fn follows(real: &str, link: &str, root_real: &str, followed: &mut HashSet<String>) -> bool {
    real != link && !within(root_real, real) && followed.insert(real.to_owned())
}

/// `path` is `dir` or lies under it.
fn within(path: &str, dir: &str) -> bool {
    path == dir
        || path
            .strip_prefix(dir.trim_end_matches('/'))
            .is_some_and(|rest| rest.starts_with('/'))
}

/// Resume state of a running transfer.
struct Resume<'a> {
    /// Continue a kept part of the target (pause, retry or the "resume" rule).
    on: bool,
    conn_id: &'a str,
    /// The file being written: after an interruption it is kept for resuming or deleted (`settle_part`).
    partial: &'a StdMutex<Option<Part>>,
    /// Files the extra sessions of a folder upload stopped in.
    rest: &'a StdMutex<Vec<Part>>,
}

/// Downloads into a `.part` file next to the target and renames it over the target when complete. A kept part of the
/// same source (same size and mtime) is continued with REST; if the server refuses REST, the file starts over.
#[allow(clippy::too_many_arguments)]
async fn download_from<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    closed: &watch::Sender<bool>,
    prog: &Progress<'_>,
    resume: &Resume<'_>,
    remote_path: &str,
    local_path: &Path,
    size: Option<u64>,
    mtime: Option<i64>,
    perms: Option<u32>,
) -> CmdResult<()> {
    let current = file_name_of(remote_path);
    let st = prog.app.state::<SftpState>();
    let src_mtime = mtime.and_then(|m| u32::try_from(m).ok());
    let saved = find_part(
        &st,
        prog.id,
        // The same target and timestamp do not prove the part came from this source on another profile.
        false,
        |p| matches!(p, Part::Local { target, .. } if target == local_path),
    );
    let mut offset = match &saved {
        Some((
            _,
            Part::Local {
                path,
                src_mtime: m,
                src_size: s,
                ..
            },
        )) if resume.on && *m == src_mtime && size.is_some() && *s == size => {
            tokio::fs::symlink_metadata(path)
                .await
                .ok()
                .filter(|m| m.is_file() && size.is_some_and(|size| m.len() <= size))
                .map_or(0, |m| m.len())
        }
        _ => 0,
    };

    let mut transfer = ftp_step(closed, async {
        if offset > 0 {
            stream
                .resume_transfer(offset as usize)
                .await
                .map_err(ftp_err)?;
            match stream.retr_as_stream(remote_path).await.map_err(ftp_err) {
                // The server refused REST: the whole file is downloaded again.
                Err(e) if refused(&e) && !no_data_connection(&e) => offset = 0,
                result => return result,
            }
        }
        stream.retr_as_stream(remote_path).await.map_err(ftp_err)
    })
    .await?;
    crate::net::widen_receive_window(transfer.get_ref().get_ref());
    // The entry is taken only now (an active-mode retry of a failed RETR still finds it); another transfer's part
    // only if it is continued.
    let mut part_path = None;
    if let Some((key, Part::Local { path, .. })) = saved
        && (offset > 0 || key == prog.id)
    {
        st.parts.lock().unwrap().remove(&key);
        st.persist_parts();
        if offset > 0 {
            part_path = Some(path);
        } else {
            let _ = tokio::fs::remove_file(path).await;
        }
    }
    // A fixed-length name: appending to a long file name could exceed the file system's name limit.
    let part_path = part_path
        .unwrap_or_else(|| local_path.with_file_name(format!(".xaxa-{}.part", Uuid::new_v4())));
    crate::drag_out::writing(local_path, &part_path);
    *resume.partial.lock().unwrap() = Some(Part::Local {
        target: local_path.to_path_buf(),
        path: part_path.clone(),
        src_mtime,
        src_size: size,
    });
    prog.add(offset, current);
    let copy = async {
        let mut file = if offset > 0 {
            tokio::fs::OpenOptions::new()
                .append(true)
                .open(&part_path)
                .await
        } else {
            let mut opts = tokio::fs::OpenOptions::new();
            opts.write(true).create_new(true);
            // A known file mode makes the part owner-only while it downloads, like the SFTP part.
            #[cfg(unix)]
            if perms.is_some() {
                opts.mode(0o600);
            }
            opts.open(&part_path).await
        }
        .map_err(io_err)?;
        let mut written = offset;
        let mut buf = vec![0u8; TRANSFER_CHUNK];
        let limit = &st.down_limit;
        let cut = loop {
            let want = limit.chunk().min(buf.len());
            let n = match read_data(closed, &mut transfer, &mut buf[..want]).await? {
                Chunk::Data(n) => n,
                end => break matches!(end, Chunk::Cut),
            };
            until_closed(closed, async {
                file.write_all(&buf[..n]).await.map_err(io_err)
            })
            .await?;
            // The global speed limit is shared with SFTP; cancel and pause come through `closed`.
            ftp_step(closed, limit.take(n, &AtomicU8::new(RUN))).await?;
            written += n as u64;
            prog.add(n as u64, current);
        };
        until_closed(closed, async { file.flush().await.map_err(io_err) }).await?;
        Ok::<_, String>((file, written, cut))
    }
    .await;
    let result = match copy {
        Err(error) => abort_transfer(stream, closed, transfer, &error)
            .await
            .and(Err(error)),
        Ok((file, written, cut)) => {
            async {
                ftp_step(closed, async { transfer.finish().await.map_err(ftp_err) }).await?;
                if *closed.borrow() {
                    return Err(FTP_CLOSED.into());
                }
                // A server that ignored REST sent the file from the start: the result would be corrupt.
                if offset > 0 && Some(written) != size {
                    return Err(crate::err!("err.ftp.resumeMismatch"));
                }
                // A data connection cut off early can still end with 226: retried, resuming the part. More than the
                // listed size is fine: a file still growing (a log) or a listing that got the size wrong.
                // The size may also come from an older listing, and the file be shorter by now.
                if let Some(size) = size.filter(|size| written < *size)
                    && ftp_step(closed, remote_size(stream, remote_path)).await? != Some(written)
                {
                    return Err(crate::err!(
                        "err.ftp.dataFailed",
                        reply = format!("{written} / {size} B")
                    ));
                }
                if cut && size.is_none() {
                    return Err(data_err(std::io::ErrorKind::UnexpectedEof.into()));
                }
                // The source's mode and time, as SFTP keeps them: otherwise the "newer" rule sees every downloaded
                // file as changed and downloaded scripts lose their bits.
                let file = file.into_std().await;
                if let Some(secs) = src_mtime {
                    let _ = file.set_modified(UNIX_EPOCH + Duration::from_secs(u64::from(secs)));
                }
                crate::sftp::apply_local_perms(&file, perms);
                let file = tokio::fs::File::from_std(file);
                // On disk before the rename makes it the real file: a crash must not leave a renamed, empty file.
                // Writing gigabytes to a slow USB disk may take minutes.
                until_closed(closed, async { file.sync_all().await.map_err(io_err) }).await?;
                drop(file);
                tokio::fs::rename(&part_path, local_path)
                    .await
                    .map_err(io_err)?;
                crate::drag_out::progressed();
                Ok::<(), String>(())
            }
            .await
        }
    };
    match &result {
        Ok(()) => *resume.partial.lock().unwrap() = None,
        // Refused or failed (not cut off or stopped): the part is of no use.
        Err(e) if !interrupted(e) => {
            if resume.partial.lock().unwrap().take().is_some() {
                let _ = tokio::fs::remove_file(&part_path).await;
            }
        }
        Err(_) => {}
    }
    result?;
    Ok(())
}

/// Temp path in the target's folder for an upload that must not touch the existing file until it is complete.
fn upload_part_path(remote: &str) -> String {
    let id = Uuid::new_v4().simple().to_string();
    crate::sftp::sibling(remote, ".", &format!(".xaxa-{}.part", &id[..8]))
}

/// A kept temp upload of the same target, if one is recorded; reusing it avoids leaving the old part behind.
fn kept_temp_path(st: &SftpState, conn_id: &str, target: &str) -> Option<String> {
    let parts = st.parts.lock().unwrap();
    parts.values().find_map(|p| match p {
        Part::Remote {
            conn_id: c,
            target: t,
            path,
            ..
        } if c == conn_id && t == target && !path.is_empty() && path != target => {
            Some(path.clone())
        }
        _ => None,
    })
}

/// Streams `file` into `transfer` from `offset`, honoring the upload speed limit and the connection's close signal.
async fn stream_upload<T: TokioTlsStream + Send>(
    closed: &watch::Sender<bool>,
    prog: &Progress<'_>,
    transfer: &mut TransferStream<T>,
    file: &mut tokio::fs::File,
    offset: u64,
    current: &str,
) -> CmdResult<()> {
    let st = prog.app.state::<SftpState>();
    let limit = &st.up_limit;
    let mut buf = vec![0u8; TRANSFER_CHUNK];
    ftp_step(closed, async {
        file.seek(std::io::SeekFrom::Start(offset))
            .await
            .map_err(io_err)
    })
    .await?;
    loop {
        let want = limit.chunk().min(buf.len());
        let n = ftp_step(closed, async {
            file.read(&mut buf[..want]).await.map_err(io_err)
        })
        .await?;
        if n == 0 {
            return Ok(());
        }
        ftp_step(closed, limit.take(n, &AtomicU8::new(RUN))).await?;
        let mut remaining = &buf[..n];
        while !remaining.is_empty() {
            let n = ftp_step(closed, async {
                transfer.write(remaining).await.map_err(data_err)
            })
            .await?;
            if n == 0 {
                return Err(data_err(std::io::ErrorKind::WriteZero.into()));
            }
            remaining = &remaining[n..];
            prog.add(n as u64, current);
        }
    }
}

/// Renames `tmp` over `target` once its upload is complete. A server that refuses to replace an existing file gets
/// the target moved aside and put back if the swap fails; `tmp` is left for the transfer's part record on failure.
async fn rename_upload_over<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    closed: &watch::Sender<bool>,
    tmp: &str,
    target: &str,
) -> CmdResult<()> {
    let rename_err = match ftp_step(closed, async {
        stream.rename(tmp, target).await.map_err(ftp_err)
    })
    .await
    {
        Ok(()) => return Ok(()),
        Err(e) if ends_session(&e) => return Err(e),
        Err(e) => e,
    };
    swap_in(stream, closed, tmp, target, rename_err).await
}

/// Puts `tmp` in the place of a `target` the server would not rename over (`refusal`): the target is moved aside, and
/// put back if that fails. From there on the file has no copy under its name, so a cancel, pause, disconnect or quit
/// no longer interrupts: every step runs to its end or its time limit. If the connection drops, the error names the
/// backup, which stays.
async fn swap_in<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    closed: &watch::Sender<bool>,
    tmp: &str,
    target: &str,
    refusal: String,
) -> CmdResult<()> {
    if *closed.borrow() {
        return Err(FTP_CLOSED.into());
    }
    let _unfinished = Waiting::new(&UNFINISHED);
    let id = Uuid::new_v4().simple().to_string();
    let backup = crate::sftp::sibling(target, ".", &format!(".xaxa-{}.bak", &id[..8]));
    let moved = |error| crate::err!("err.ftp.originalMoved", path = backup, error = error);
    let steady = watch::channel(false).0;
    let mut rename = async |from: &str, to: &str| {
        ftp_step(&steady, async {
            stream.rename(from, to).await.map_err(ftp_err)
        })
        .await
    };
    match rename(target, &backup).await {
        Ok(()) => {}
        // Refused with a 421: not moved. Without an answer it may have been.
        Err(e) if e.starts_with(FTP_CLOSED_BY_SERVER) => return Err(e),
        Err(e) if ends_session(&e) => return Err(moved(e)),
        Err(_) => return Err(refusal),
    }
    if let Err(e) = rename(tmp, target).await {
        let restored = !ends_session(&e) && rename(&backup, target).await.is_ok();
        return Err(if restored { e } else { moved(e) });
    }
    let _ = ftp_step(&steady, async { stream.rm(&backup).await.map_err(ftp_err) }).await;
    Ok(())
}

/// Makes the temp copy as private as the target before any content is written into it.
async fn set_temp_mode<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    listing: &StdMutex<Listing>,
    closed: &watch::Sender<bool>,
    path: &str,
    mode: u32,
) -> CmdResult<()> {
    let command = chmod_command(path, mode)?;
    ftp_step(closed, async {
        stream.site(&command).await.map(drop).map_err(|e| {
            // The command itself is unknown, whatever the file: not tried again on this connection.
            if matches!(&e, FtpError::UnexpectedResponse(r) if matches!(r.status.code(), 500 | 502 | 504)) {
                listing.lock().unwrap().no_chmod = true;
            }
            ftp_err(e)
        })
    })
    .await
}

/// Best-effort removal of a temp copy; already missing is fine, otherwise the error is returned.
async fn remove_temp_path<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    closed: &watch::Sender<bool>,
    path: &str,
) -> CmdResult<()> {
    match ftp_step(closed, async { stream.rm(path).await.map_err(ftp_err) }).await {
        Ok(()) => Ok(()),
        Err(e) if e.starts_with("err.ftp.unavailable") => Ok(()),
        Err(e) => Err(e),
    }
}

/// Overwrites an existing file in place (the fallback when a temp copy cannot keep the target's mode or be appended
/// to). The target's original mode is preserved by the server; an interruption leaves the legacy part record.
#[allow(clippy::too_many_arguments)]
async fn upload_in_place<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    closed: &watch::Sender<bool>,
    prog: &Progress<'_>,
    resume: &Resume<'_>,
    file: &mut tokio::fs::File,
    remote_path: &str,
    size: u64,
    src_mtime: Option<u32>,
    old_size: Option<u64>,
    current: &str,
) -> CmdResult<()> {
    *resume.partial.lock().unwrap() = Some(Part::Remote {
        conn_id: resume.conn_id.to_string(),
        target: remote_path.to_string(),
        path: String::new(),
        src_mtime,
        src_size: Some(size),
        old_size,
    });
    let mut transfer = ftp_step(closed, async {
        stream.put_with_stream(remote_path).await.map_err(ftp_err)
    })
    .await?;
    if let Err(error) = stream_upload(closed, prog, &mut transfer, file, 0, current).await {
        abort_transfer(stream, closed, transfer, &error).await?;
        return Err(error);
    }
    finish_upload(stream, closed, transfer).await?;
    *resume.partial.lock().unwrap() = None;
    Ok(())
}

/// The size of a part an interrupted upload left, once the server has stopped writing to it: what was still on its way
/// when the old connection closed keeps arriving for a while, and appending before that corrupts the file.
async fn settled_size<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    closed: &watch::Sender<bool>,
    path: &str,
) -> CmdResult<Option<u64>> {
    let started = Instant::now();
    let mut last = ftp_step(closed, remote_size(stream, path)).await?;
    while last.is_some() {
        until_closed(closed, async {
            tokio::time::sleep(SETTLE_INTERVAL).await;
            Ok(())
        })
        .await?;
        let size = ftp_step(closed, remote_size(stream, path)).await?;
        if size == last {
            break;
        }
        if started.elapsed() > SETTLE_TIMEOUT {
            // Retried later like a dropped data connection; the part is kept.
            return Err(crate::err!("err.ftp.dataFailed", reply = "SIZE"));
        }
        last = size;
    }
    Ok(last)
}

/// Uploads a kept partial of the same source (same size and mtime) as a continuation from the size the server has
/// (`APPE`); if the server refuses `APPE`, the file starts over. An existing regular file is uploaded to a temp name
/// in the same folder and renamed over the target once complete, so an interrupted transfer never leaves the target
/// truncated; the target's mode is kept when the server supports `SITE CHMOD`, otherwise the upload falls back to
/// overwriting in place as before. `resume.partial` holds the current part: its `path` is the temp name for an
/// atomic upload, the target for a file this upload created, or empty for the legacy in-place overwrite of an
/// existing file (never deleted). `old_size`: the original's size, None if unknown.
#[allow(clippy::too_many_arguments)]
async fn upload_to<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    listing: &StdMutex<Listing>,
    closed: &watch::Sender<bool>,
    prog: &Progress<'_>,
    resume: &Resume<'_>,
    local_path: &Path,
    remote_path: &str,
    existed: bool,
    old_size: Option<u64>,
    existing: Option<&FileEntry>,
) -> CmdResult<()> {
    let mut file = tokio::fs::File::open(local_path).await.map_err(io_err)?;
    let meta = file.metadata().await.map_err(io_err)?;
    let size = meta.len();
    let src_mtime = local_mtime(&meta).and_then(|m| u32::try_from(m).ok());
    let current = file_name_of(remote_path);
    let st = prog.app.state::<SftpState>();
    let same_target = |p: &Part| matches!(p, Part::Remote { conn_id, target, .. } if conn_id == resume.conn_id && target == remote_path);
    let target_perms = existing
        .filter(|e| e.kind == EntryKind::File)
        .and_then(|e| e.perms);
    let no_chmod = {
        let mut listing = listing.lock().unwrap();
        listing.forget(remote_path);
        listing.no_chmod
    };
    // Only a known regular file with a known mode is replaced through a temp name: a symlink must be written in
    // place so the link itself is kept, and without the mode a rename would silently change the file's permissions
    // (MLSD without unix.mode, DOS listings), so the direct upload is kept instead.
    let mut atomic = existed && target_perms.is_some();
    let mut old_size = old_size;
    let mut transfer_path = if atomic {
        kept_temp_path(&st, resume.conn_id, remote_path)
            .unwrap_or_else(|| upload_part_path(remote_path))
    } else {
        remote_path.to_string()
    };
    let mut path = if atomic {
        transfer_path.clone()
    } else if existed {
        String::new()
    } else {
        remote_path.to_string()
    };
    let mut offset = 0;
    if resume.on
        && src_mtime.is_some()
        && let Some((
            _,
            Part::Remote {
                path: owned,
                src_mtime: m,
                src_size: s,
                old_size: old,
                ..
            },
        )) = find_part(&st, prog.id, true, same_target)
        && m == src_mtime
        && s == Some(size)
    {
        let is_temp = !owned.is_empty() && owned != remote_path;
        if is_temp && atomic {
            // The kept part is an atomic temp file of an existing target whose mode is known this time.
            transfer_path = owned.clone();
            path = owned;
            old_size = old;
            offset = settled_size(stream, closed, &transfer_path)
                .await?
                .filter(|n| *n <= size)
                .unwrap_or(0);
        } else {
            if is_temp {
                // The mode is no longer known: continue in place instead of renaming a temp with unknown mode.
                if let Err(e) = remove_temp_path(stream, closed, &owned).await
                    && ends_session(&e)
                {
                    return Err(e);
                }
            }
            if owned == remote_path {
                // The file was created by an earlier upload: the target itself is the part.
                atomic = false;
                transfer_path = remote_path.to_string();
                path = remote_path.to_string();
                old_size = old;
                offset = settled_size(stream, closed, remote_path)
                    .await?
                    .filter(|n| *n <= size)
                    .unwrap_or(0);
            } else if existed {
                // A kept part of an older version's in-place overwrite of an existing file.
                atomic = false;
                transfer_path = remote_path.to_string();
                path = String::new();
                old_size = old;
                // The size of a replaced file means the server still has that file and no part of this upload.
                offset = settled_size(stream, closed, remote_path)
                    .await?
                    .filter(|n| *n <= size && old_size.is_some_and(|old| old != *n))
                    .unwrap_or(0);
            }
        }
    }

    if atomic && let Some(mode) = target_perms {
        *resume.partial.lock().unwrap() = Some(Part::Remote {
            conn_id: resume.conn_id.to_string(),
            target: remote_path.to_string(),
            path: path.clone(),
            src_mtime,
            src_size: Some(size),
            old_size,
        });
        let dropped = {
            let mut parts = st.parts.lock().unwrap();
            let before = parts.len();
            parts.retain(|_, p| !same_target(p));
            before != parts.len()
        };
        if dropped {
            st.persist_parts();
        }
        if offset == 0 && no_chmod {
            // The temp copy could not get the target's mode.
            return upload_in_place(
                stream,
                closed,
                prog,
                resume,
                &mut file,
                remote_path,
                size,
                src_mtime,
                old_size,
                current,
            )
            .await;
        }
        // Everyone may read the target already, so the content of its temp copy needs no hiding until the mode is set:
        // one data connection instead of two. Only small files: if the mode is refused, the content is sent again.
        if offset == 0 && size <= WHOLE_FILE && mode & 0o044 == 0o044 && !st.up_limit.slow() {
            let mut content = Vec::new();
            (&mut file)
                .take(WHOLE_FILE + 1)
                .read_to_end(&mut content)
                .await
                .map_err(io_err)?;
            // Grown past the limit since: the way for large files below.
            if content.len() as u64 <= WHOLE_FILE {
                ftp_step(closed, st.up_limit.take(content.len(), &AtomicU8::new(RUN))).await?;
                let replaced = match store_bytes(stream, closed, &transfer_path, &content).await {
                    Err(e) if temp_refused(&e) => false,
                    Err(e) => return Err(e),
                    Ok(()) => {
                        match set_temp_mode(stream, listing, closed, &transfer_path, mode).await {
                            Ok(()) => true,
                            Err(e) if ends_session(&e) => return Err(e),
                            Err(_) => {
                                remove_temp_path(stream, closed, &transfer_path).await?;
                                false
                            }
                        }
                    }
                };
                if !replaced {
                    return upload_in_place(
                        stream,
                        closed,
                        prog,
                        resume,
                        &mut file,
                        remote_path,
                        size,
                        src_mtime,
                        old_size,
                        current,
                    )
                    .await;
                }
                rename_upload_over(stream, closed, &transfer_path, remote_path).await?;
                *resume.partial.lock().unwrap() = None;
                prog.add(content.len() as u64, current);
                return Ok(());
            }
        }
        // The empty temp copy exists before its mode is set; no content is written until then.
        if offset == 0 {
            let created = store_bytes(stream, closed, &transfer_path, b"").await;
            if created.as_ref().is_err_and(|e| temp_refused(e)) {
                // No new files in this folder (or no such names): the file itself can still be writable.
                return upload_in_place(
                    stream,
                    closed,
                    prog,
                    resume,
                    &mut file,
                    remote_path,
                    size,
                    src_mtime,
                    old_size,
                    current,
                )
                .await;
            }
            created?;
        }
        if let Err(e) = set_temp_mode(stream, listing, closed, &transfer_path, mode).await {
            if ends_session(&e) {
                return Err(e);
            }
            remove_temp_path(stream, closed, &transfer_path).await?;
            return upload_in_place(
                stream,
                closed,
                prog,
                resume,
                &mut file,
                remote_path,
                size,
                src_mtime,
                old_size,
                current,
            )
            .await;
        }
        let mut transfer = match ftp_step(closed, async {
            stream
                .append_with_stream(&transfer_path)
                .await
                .map_err(ftp_err)
        })
        .await
        {
            Ok(transfer) => transfer,
            // Only a server without APPE is worth writing over the original: STOR empties it first, and without a data
            // connection or space nothing would follow.
            Err(e) if !reply_code(&e).is_some_and(|c| c >= 500 && c != 522 && c != 552) => {
                return Err(e);
            }
            Err(_) => {
                remove_temp_path(stream, closed, &transfer_path).await?;
                return upload_in_place(
                    stream,
                    closed,
                    prog,
                    resume,
                    &mut file,
                    remote_path,
                    size,
                    src_mtime,
                    old_size,
                    current,
                )
                .await;
            }
        };
        prog.add(offset, current);
        if let Err(error) =
            stream_upload(closed, prog, &mut transfer, &mut file, offset, current).await
        {
            abort_transfer(stream, closed, transfer, &error).await?;
            return Err(error);
        }
        finish_upload(stream, closed, transfer).await?;
        // A server that mishandled APPE would leave a corrupt file (it is deleted as a failed upload).
        if offset > 0 && ftp_step(closed, remote_size(stream, &transfer_path)).await? != Some(size)
        {
            return Err(crate::err!("err.ftp.resumeMismatch"));
        }
        rename_upload_over(stream, closed, &transfer_path, remote_path).await?;
        *resume.partial.lock().unwrap() = None;
        return Ok(());
    }

    let mut transfer = ftp_step(closed, async {
        if offset > 0 {
            match stream
                .append_with_stream(&transfer_path)
                .await
                .map_err(ftp_err)
            {
                // The server refused APPE: the whole file is uploaded again.
                Err(e) if refused(&e) && !no_data_connection(&e) => offset = 0,
                result => return result,
            }
        }
        stream
            .put_with_stream(&transfer_path)
            .await
            .map_err(ftp_err)
    })
    .await?;
    *resume.partial.lock().unwrap() = Some(Part::Remote {
        conn_id: resume.conn_id.to_string(),
        target: remote_path.to_string(),
        path: path.clone(),
        src_mtime,
        src_size: Some(size),
        old_size,
    });
    // The target now belongs to this upload: an older transfer's entry for it goes, so discarding that one cannot
    // delete this file.
    let dropped = {
        let mut parts = st.parts.lock().unwrap();
        let before = parts.len();
        parts.retain(|_, p| !same_target(p));
        before != parts.len()
    };
    if dropped {
        st.persist_parts();
    }

    prog.add(offset, current);
    if let Err(error) = stream_upload(closed, prog, &mut transfer, &mut file, offset, current).await
    {
        abort_transfer(stream, closed, transfer, &error).await?;
        return Err(error);
    }

    finish_upload(stream, closed, transfer).await?;
    // A server that mishandled APPE would leave a corrupt file (it is deleted as a failed upload).
    if offset > 0 && ftp_step(closed, remote_size(stream, &transfer_path)).await? != Some(size) {
        return Err(crate::err!("err.ftp.resumeMismatch"));
    }
    *resume.partial.lock().unwrap() = None;
    Ok(())
}

/// Files at most this big may go to the extra sessions of a folder transfer (like SFTP).
const SMALL_FILE: u64 = 16 * 1024 * 1024;
/// Files at most this big replace an existing one with a single data connection (see upload_to).
const WHOLE_FILE: u64 = 1024 * 1024;
/// How often a folder transfer replaces an extra session that dropped.
const EXTRA_RETRIES: usize = 3;

/// More transfer sessions for a folder transfer, `sessions` in all (with the main one). They are taken from the pool
/// only while it has room, so other transfers do not wait for them.
#[derive(Clone, Copy)]
struct Extra<'a> {
    connection: &'a FtpConnection,
    sessions: usize,
}

/// The files of a folder transfer still to do (with their sizes), shared by its sessions.
struct Files<T> {
    queue: StdMutex<VecDeque<(u64, T)>>,
    /// Refused by the server, (remote path, error): reported at the end.
    skipped: StdMutex<Vec<(String, String)>>,
    /// The transfer failed: no session starts another file.
    failed: StdMutex<Option<String>>,
}

impl<T: Copy> Files<T> {
    fn new(queue: VecDeque<(u64, T)>, skipped: Vec<(String, String)>) -> Self {
        Files {
            queue: StdMutex::new(queue),
            skipped: StdMutex::new(skipped),
            failed: StdMutex::new(None),
        }
    }

    /// The next file; extra sessions only take small ones.
    fn next(&self, small: bool) -> Option<T> {
        if self.failed.lock().unwrap().is_some() {
            return None;
        }
        let mut queue = self.queue.lock().unwrap();
        let i = if small {
            queue.iter().position(|(size, _)| *size <= SMALL_FILE)?
        } else {
            0
        };
        queue.remove(i).map(|(_, file)| file)
    }

    /// Extra sessions worth using: each may need a login of its own, which costs about what a few small files do.
    fn extra_sessions(&self, sessions: usize) -> usize {
        let queue = self.queue.lock().unwrap();
        let small = queue.iter().map(|(size, _)| *size);
        let (count, bytes) = small
            .filter(|size| *size <= SMALL_FILE)
            .fold((0, 0), |(count, bytes), size| (count + 1, bytes + size));
        // The main session takes one of them itself.
        let worth = (count / 4)
            .max((bytes / (4 * 1024 * 1024)) as usize)
            .min(count.saturating_sub(1));
        sessions.saturating_sub(1).min(worth)
    }

    fn has_small(&self) -> bool {
        let queue = self.queue.lock().unwrap();
        queue.iter().any(|(size, _)| *size <= SMALL_FILE)
    }

    /// The first error is reported, except that every original that is not in its place is named.
    fn fail(&self, error: String) {
        let mut failed = self.failed.lock().unwrap();
        *failed = Some(match failed.take() {
            None => error,
            Some(first) => match (original_moved(&first), original_moved(&error)) {
                (Some((a, cause)), Some((b, _))) => crate::err!(
                    "err.ftp.originalMoved",
                    path = format!("{a}, {b}"),
                    error = cause
                ),
                (None, Some(_)) => error,
                _ => first,
            },
        });
    }

    /// An extra session failed on `file`. True if only the session is lost: another one may take its place.
    fn fail_extra(&self, lease: Lease<'_>, file: T, error: String, closed: bool) -> bool {
        if ends_session(&error) {
            // A cancel can leave an unread reply on the control connection.
            lease.discard();
            if !closed && original_moved_cause(&error).is_none() {
                // Whatever its size: the main session picks it up.
                self.queue.lock().unwrap().push_front((u64::MAX, file));
                return true;
            }
        }
        self.fail(error);
        false
    }
}

type Download<'a> = &'a Item<std::path::PathBuf>;
/// A local file and what the server has under its name.
type Upload<'a> = (&'a Item<std::path::PathBuf>, Option<&'a FileEntry>);

/// Downloads queued files on the main session until none are left.
async fn download_queue<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    closed: &watch::Sender<bool>,
    prog: &Progress<'_>,
    resume: &Resume<'_>,
    files: &Files<Download<'_>>,
) -> CmdResult<()> {
    while let Some(f) = files.next(false) {
        let (size, mtime) = (Some(f.size), f.mtime);
        match download_from(
            stream, closed, prog, resume, &f.remote, &f.local, size, mtime, f.perms,
        )
        .await
        {
            Err(e) if refused(&e) && !no_data_connection(&e) => {
                // A part kept for a resume would be left behind: the next file takes its place (like download_more)
                let part = resume.partial.lock().unwrap().take();
                if let Some(Part::Local { path, .. }) = part {
                    let _ = tokio::fs::remove_file(path).await;
                }
                files.skipped.lock().unwrap().push((f.remote.clone(), e))
            }
            result => result?,
        }
    }
    Ok(())
}

/// Downloads queued small files on an extra transfer session, if the pool has room for one. The session goes back
/// as soon as another transfer waits for a place. A file whose session failed goes back to the queue; a partial file
/// it leaves is deleted.
async fn download_more(
    extra: Extra<'_>,
    closed: &watch::Sender<bool>,
    prog: &Progress<'_>,
    resume: &Resume<'_>,
    files: &Files<Download<'_>>,
) {
    // A session that dropped is replaced, but not forever: a server that keeps closing them gets the main one only.
    for _ in 0..=EXTRA_RETRIES {
        if !download_on_extra(extra, closed, prog, resume, files).await {
            return;
        }
    }
}

/// True if the session dropped with files left to do.
async fn download_on_extra(
    extra: Extra<'_>,
    closed: &watch::Sender<bool>,
    prog: &Progress<'_>,
    resume: &Resume<'_>,
    files: &Files<Download<'_>>,
) -> bool {
    let mode = &extra.connection.params.mode;
    if !files.has_small() {
        return false;
    }
    let taken = extra.connection.take_extra(closed, extra.sessions).await;
    let Some(mut lease) = taken else {
        return false;
    };
    while extra.connection.pool.waiting.load(Ordering::Relaxed) == 0
        && let Some(f) = files.next(true)
    {
        let partial = StdMutex::new(None);
        let own = Resume {
            partial: &partial,
            ..*resume
        };
        let (size, mtime) = (Some(f.size), f.mtime);
        let result = in_mode(lease.session(), closed, mode, || {
            async |session: &mut FtpSession, closed: &watch::Sender<bool>| match &mut session.stream
            {
                FtpStream::Plain(s) => {
                    download_from(
                        s, closed, prog, &own, &f.remote, &f.local, size, mtime, f.perms,
                    )
                    .await
                }
                FtpStream::Tls(s) => {
                    download_from(
                        s, closed, prog, &own, &f.remote, &f.local, size, mtime, f.perms,
                    )
                    .await
                }
            }
        })
        .await;
        let part = partial.lock().unwrap().take();
        if let Some(Part::Local { path, .. }) = part {
            let _ = tokio::fs::remove_file(path).await;
        }
        match result {
            Ok(()) => {}
            Err(e) if refused(&e) && !no_data_connection(&e) => {
                files.skipped.lock().unwrap().push((f.remote.clone(), e))
            }
            Err(e) => return files.fail_extra(lease, f, e, *closed.borrow()),
        }
    }
    false
}

/// A command of a folder scan, upload or delete; any session can run it.
enum Errand<'a> {
    List(&'a str),
    /// Lists the folder only if it is really at the second path; without `true` only if it could also be deleted, see
    /// `enter_folders`.
    ListReal(&'a str, &'a str, bool),
    /// Deletes what is listed as a folder, but nothing inside it: a link or an empty folder.
    Unlink(&'a str),
    Mkdir(&'a str),
    Rm(&'a str),
    Rmdir(&'a str),
}

/// The entries of a listed folder; empty for the other commands.
type Outcome = CmdResult<Vec<FileEntry>>;

async fn run_errand<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    listing: &StdMutex<Listing>,
    closed: &watch::Sender<bool>,
    errand: &Errand<'_>,
) -> Outcome {
    if let Errand::List(path) = errand {
        return list_dir(stream, listing, closed, path).await;
    }
    if let Errand::ListReal(path, real, sure) = errand {
        // Some servers end it with a slash, and most double a quote in the name.
        let same = |at: &str| at.trim_end_matches('/') == real.trim_end_matches('/');
        match real_dir(stream, closed, path, true).await? {
            Some(at) if same(&at) || same(&at.replace("\"\"", "\"")) => {
                if !sure {
                    check_deletable(stream, path).await?;
                }
                return list_dir(stream, listing, closed, path).await;
            }
            Some(_) => return Err(folder_elsewhere(path)),
            // Not opened: the refused RMD below says why.
            None => {}
        }
    }
    ftp_step(closed, async {
        match errand {
            Errand::List(_) => Ok(()),
            Errand::Unlink(path) => match stream.rm(path).await {
                Err(FtpError::UnexpectedResponse(_)) => stream.rmdir(path).await,
                result => result,
            },
            Errand::Mkdir(path) => stream.mkdir(path).await,
            Errand::Rm(path) => stream.rm(path).await,
            Errand::Rmdir(path) | Errand::ListReal(path, ..) => stream.rmdir(path).await,
        }
        .map_err(ftp_err)
    })
    .await
    .map(|()| Vec::new())
}

/// Whether a command had been carried out on the session that dropped before its answer came.
async fn was_done<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    closed: &watch::Sender<bool>,
    errand: &Errand<'_>,
) -> CmdResult<bool> {
    match errand {
        Errand::List(_) | Errand::ListReal(..) => Ok(false),
        Errand::Mkdir(path) => remote_is_dir(stream, closed, path).await,
        Errand::Rmdir(path) | Errand::Unlink(path) => {
            Ok(!remote_is_dir(stream, closed, path).await?)
        }
        Errand::Rm(path) => {
            ftp_step(closed, async {
                match stream.size(path).await {
                    Err(FtpError::UnexpectedResponse(r)) => Ok(r.status == Status::FileUnavailable),
                    result => result.map(|_| false).map_err(ftp_err),
                }
            })
            .await
        }
    }
}

/// Runs commands that do not depend on each other on this session and, if they are worth a login, on more. The
/// answers come in the order of the commands; `done` hears of each at once. An Err: this session ended.
async fn run_errands<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    listing: &StdMutex<Listing>,
    closed: &watch::Sender<bool>,
    extra: Option<Extra<'_>>,
    errands: &[Errand<'_>],
    done: impl Fn(&Outcome),
) -> CmdResult<Vec<Outcome>> {
    let left = StdMutex::new((0..errands.len()).collect::<VecDeque<_>>());
    // Commands of an extra session that dropped: this one finds out whether they were carried out.
    let dropped = StdMutex::new(Vec::new());
    let outcomes = StdMutex::new(
        errands
            .iter()
            .map(|_| None)
            .collect::<Vec<Option<Outcome>>>(),
    );
    let next = || left.lock().unwrap().pop_front();
    let settle = |i: usize, outcome: Outcome| {
        done(&outcome);
        outcomes.lock().unwrap()[i] = Some(outcome);
    };
    // A listing takes about four round trips, the other commands one; a login up to eight.
    let per_login = match errands.first() {
        Some(Errand::List(_) | Errand::ListReal(..)) => 2,
        _ => 8,
    };
    let worth = errands.len() / per_login;
    let helpers = extra
        .into_iter()
        .flat_map(|extra| (1..extra.sessions.min(worth + 1)).map(move |_| extra))
        .map(async |extra: Extra<'_>| {
            let taken = extra.connection.take_extra(closed, extra.sessions).await;
            let Some(mut lease) = taken else {
                return;
            };
            let mode = &extra.connection.params.mode;
            while extra.connection.pool.waiting.load(Ordering::Relaxed) == 0
                && let Some(i) = next()
            {
                let errand = &errands[i];
                let outcome = in_mode(lease.session(), closed, mode, || {
                    async |session: &mut FtpSession, closed: &watch::Sender<bool>| {
                        let listing = &session.listing;
                        match &mut session.stream {
                            FtpStream::Plain(s) => run_errand(s, listing, closed, errand).await,
                            FtpStream::Tls(s) => run_errand(s, listing, closed, errand).await,
                        }
                    }
                })
                .await;
                if outcome.as_ref().is_err_and(|e| ends_session(e)) {
                    dropped.lock().unwrap().push(i);
                    return lease.discard();
                }
                settle(i, outcome);
            }
        })
        .collect();
    let main = async {
        while let Some(i) = next() {
            let outcome = run_errand(stream, listing, closed, &errands[i]).await;
            if let Err(e) = &outcome
                && ends_session(e)
            {
                left.lock().unwrap().clear();
                return Err(e.clone());
            }
            settle(i, outcome);
        }
        Ok(())
    };
    let (main, ()) = tokio::join!(main, join_all(helpers));
    main?;
    let dropped = dropped.into_inner().unwrap();
    for i in dropped {
        let outcome = if was_done(stream, closed, &errands[i]).await? {
            Ok(Vec::new())
        } else {
            run_errand(stream, listing, closed, &errands[i]).await
        };
        if let Err(e) = &outcome
            && ends_session(e)
        {
            return Err(e.clone());
        }
        settle(i, outcome);
    }
    let outcomes = outcomes.into_inner().unwrap();
    Ok(outcomes.into_iter().flatten().collect())
}

/// Folders grouped by depth, the deepest first: a folder can only be removed after the ones inside it.
fn deepest_first(mut dirs: Vec<String>) -> Vec<Vec<String>> {
    let depth = |dir: &String| dir.trim_end_matches('/').matches('/').count();
    dirs.sort_by_key(|dir| std::cmp::Reverse(depth(dir)));
    dirs.chunk_by(|a, b| depth(a) == depth(b))
        .map(<[String]>::to_vec)
        .collect()
}

/// Runs the futures concurrently on the current task (unlike spawned tasks, they may borrow local data).
async fn join_all(futures: Vec<impl Future<Output = ()>>) {
    let mut futures: Vec<_> = futures.into_iter().map(|f| Some(Box::pin(f))).collect();
    std::future::poll_fn(|cx| {
        for slot in &mut futures {
            if slot
                .as_mut()
                .is_some_and(|f| f.as_mut().poll(cx).is_ready())
            {
                *slot = None;
            }
        }
        if futures.iter().all(Option::is_none) {
            std::task::Poll::Ready(())
        } else {
            std::task::Poll::Pending
        }
    })
    .await;
}

/// Downloads a file or folder (recursively). Symlinks inside the folder are followed, special files are skipped; names unsafe
/// for a local path are skipped and reported; `policy` is applied to existing files.
#[allow(clippy::too_many_arguments)]
async fn download<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    listing: &StdMutex<Listing>,
    closed: &watch::Sender<bool>,
    prog: &Progress<'_>,
    resume: &Resume<'_>,
    remote_root: &str,
    local_root: &Path,
    policy: FolderPolicy,
    extra: Option<Extra<'_>>,
) -> CmdResult<()> {
    // Asking the server costs two round trips, a quarter of a small file's download.
    let listed_file = recent_entry(listing, remote_root).filter(|e| e.kind == EntryKind::File);
    let root_real = if listed_file.is_some() {
        None
    } else {
        real_dir(stream, closed, remote_root, true).await?
    };
    let Some(root_real) = root_real else {
        // MLSD gives the exact size and time. A resumed part must match the file as it is now, so that asks.
        let exact = listing.lock().unwrap().command == ListCommand::Mlsd && !resume.on;
        let listed = listed_file.filter(|e| exact && e.size > 0 && e.mtime.is_some());
        let (size, mtime) = match listed {
            Some(e) => (Some(e.size), e.mtime),
            None => (
                ftp_step(closed, remote_size(stream, remote_root)).await?,
                ftp_step(closed, remote_mtime(stream, remote_root)).await?,
            ),
        };
        let perms = known_entry(stream, listing, closed, remote_root)
            .await?
            .filter(|e| e.kind == EntryKind::File)
            .and_then(|e| e.perms);
        prog.set_total(size.unwrap_or(0));
        let unresumable = &prog.app.state::<FtpState>().unresumable;
        if size.is_none() {
            unresumable.lock().unwrap().insert(prog.id.to_string());
        }
        let result = download_from(
            stream,
            closed,
            prog,
            resume,
            remote_root,
            local_root,
            size,
            mtime,
            perms,
        )
        .await;
        unresumable.lock().unwrap().remove(prog.id);
        if result.is_ok() {
            prog.emit(file_name_of(remote_root));
        }
        return result;
    };

    let mut dirs = vec![Item {
        local: local_root.to_path_buf(),
        remote: remote_root.to_string(),
        parent: 0,
        name: String::new(),
        size: 0,
        mtime: None,
        perms: None,
    }];
    let mut files = Vec::new();
    // Entries the server refused (e.g. a legacy-codepage name it cannot match after lossy UTF-8 decoding): the
    // rest of the folder is still downloaded and they are reported at the end.
    let mut skipped = Vec::new();
    // Folders that could not be listed are not created locally.
    let mut unlisted = std::collections::HashSet::new();
    // Real paths of the folders links were followed to: each is walked once, so links cannot loop.
    let mut followed = HashSet::from([root_real.clone()]);
    let mut touched = 0usize;
    let mut listings = VecDeque::new();
    let mut parent = 0usize;
    while parent < dirs.len() {
        // Every folder known so far, over several sessions; the answers are taken in order.
        if listings.is_empty() {
            let batch = &dirs[parent..dirs.len().min(parent + SCAN_BATCH)];
            let batch: Vec<_> = batch.iter().map(|d| Errand::List(&d.remote)).collect();
            let found = AtomicUsize::new(files.len());
            let count = |outcome: &Outcome| {
                let entries = outcome.iter().flatten();
                let n = entries.filter(|e| e.kind == EntryKind::File).count();
                prog.scanned(found.fetch_add(n, Ordering::Relaxed) + n);
            };
            listings = run_errands(stream, listing, closed, extra, &batch, count)
                .await?
                .into();
        }
        let Some(entries) = listings.pop_front() else {
            break;
        };
        let (rdir, ldir) = (dirs[parent].remote.clone(), dirs[parent].local.clone());
        let this = parent;
        parent += 1;
        let entries = match entries {
            Err(e) if this > 0 && refused(&e) && !no_data_connection(&e) => {
                skipped.push((rdir, e));
                unlisted.insert(this);
                continue;
            }
            entries => entries?,
        };
        let mut seen_lower = std::collections::HashSet::new();
        for e in entries {
            touched += 1;
            if touched > MAX_RECURSIVE_ENTRIES {
                return Err(too_many());
            }
            // The name from the server is appended to a local path: it must be a single, safe path component. On
            // case-insensitive file systems a second name must not overwrite the first. Either is reported (like SFTP).
            if !crate::sftp::safe_name(&e.name)
                || validate_ftp_arg(&e.name, "").is_err()
                || (cfg!(any(target_os = "windows", target_os = "macos"))
                    && !seen_lower.insert(e.name.to_lowercase()))
            {
                skipped.push((e.path, crate::err!("err.fs.unsafeName", name = e.name)));
                continue;
            }
            let item = Item {
                local: ldir.join(&e.name),
                remote: e.path,
                parent: this,
                name: e.name,
                size: e.size,
                mtime: e.mtime,
                perms: (e.kind == EntryKind::File).then_some(e.perms).flatten(),
            };
            match e.kind {
                EntryKind::Dir => dirs.push(item),
                EntryKind::File => files.push(item),
                // A link is followed (FTP cannot tell its target safely, nor create one on upload): the server
                // resolves it with CWD, or SIZE for a file. A link to a folder already walked, or to one holding the
                // download (it would loop), is skipped like one that leads nowhere.
                EntryKind::Symlink => match real_dir(stream, closed, &item.remote, true).await? {
                    Some(real) if follows(&real, &item.remote, &root_real, &mut followed) => {
                        dirs.push(item)
                    }
                    Some(_) => skipped.push((item.remote, crate::sftp::SPECIAL_ENTRY.into())),
                    None => match ftp_step(closed, remote_size(stream, &item.remote)).await? {
                        Some(size) => {
                            let mtime =
                                ftp_step(closed, remote_mtime(stream, &item.remote)).await?;
                            files.push(Item {
                                size,
                                mtime,
                                ..item
                            })
                        }
                        None => skipped.push((item.remote, crate::sftp::SPECIAL_ENTRY.into())),
                    },
                },
                // Special files may hang when read.
                _ => skipped.push((item.remote, crate::sftp::SPECIAL_ENTRY.into())),
            }
        }
    }
    prog.set_total(files.iter().map(|f| f.size).sum());
    // Other rules may still skip files: their count is final only once they were applied (below).
    if policy == FolderPolicy::Overwrite {
        crate::sftp::emit_planned(
            prog.app,
            prog.id,
            files.len(),
            0,
            files.iter().map(|f| f.remote.as_str()),
        );
    }

    for (idx, dir) in dirs.iter().enumerate() {
        if unlisted.contains(&idx) {
            continue;
        }
        match tokio::fs::symlink_metadata(&dir.local).await {
            Ok(m) if m.is_dir() => {}
            // Never write through an existing file or symlink (a link could escape the target folder).
            Ok(_) => return Err(not_dir(&dir.local.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                tokio::fs::create_dir(&dir.local).await.map_err(io_err)?
            }
            Err(e) => return Err(io_err(e)),
        }
    }
    // The file a resumed download stopped in goes first: pausing again before it is reached would discard its part.
    let resuming = match prog
        .app
        .state::<SftpState>()
        .parts
        .lock()
        .unwrap()
        .get(prog.id)
    {
        Some(Part::Local { target, .. }) if resume.on => Some(target.clone()),
        _ => None,
    };
    let mut queue = VecDeque::new();
    let mut by_rule = 0;
    for f in &files {
        let write = match tokio::fs::symlink_metadata(&f.local).await {
            Ok(m) if m.is_dir() => {
                if policy == FolderPolicy::Skip {
                    by_rule += 1;
                } else {
                    skipped.push((f.remote.clone(), is_dir(&f.local.display())));
                }
                false
            }
            // Already downloaded before the pause: finished files carry the source's time.
            Ok(m)
                if resume.on
                    && f.mtime.is_some()
                    && (local_mtime(&m), m.len()) == (f.mtime, f.size) =>
            {
                false
            }
            Ok(m) => {
                let write = policy.writes(
                    (f.mtime, Some(f.size)),
                    Some((local_mtime(&m), Some(m.len()))),
                );
                by_rule += usize::from(!write);
                write
            }
            Err(_) => true,
        };
        if write {
            if resuming.as_ref() == Some(&f.local) {
                queue.push_front((f.size, f));
            } else {
                queue.push_back((f.size, f));
            }
        } else {
            prog.add(f.size, &f.name);
        }
    }
    if policy != FolderPolicy::Overwrite {
        crate::sftp::emit_planned(
            prog.app,
            prog.id,
            files.len() - by_rule,
            by_rule,
            queue.iter().map(|(_, f)| f.remote.as_str()),
        );
    }
    let files = Files::new(queue, skipped);
    let extras = extra
        .into_iter()
        .flat_map(|extra| (0..files.extra_sessions(extra.sessions)).map(move |_| extra))
        .map(|extra| download_more(extra, closed, prog, resume, &files))
        .collect();
    let main = async {
        if let Err(e) = download_queue(stream, closed, prog, resume, &files).await {
            files.fail(e);
        }
    };
    tokio::join!(main, join_all(extras));
    // Files an extra session gave back after the main one had run out.
    if let Err(e) = download_queue(stream, closed, prog, resume, &files).await {
        files.fail(e);
    }
    if let Some(e) = files.failed.into_inner().unwrap() {
        return Err(e);
    }
    let skipped = files.skipped.into_inner().unwrap();
    prog.emit("");
    skipped_result(&skipped, remote_root)
}

/// Ends a folder transfer: files the server refused are reported (see `crate::sftp::skipped_err`).
fn skipped_result(skipped: &[(String, String)], remote_root: &str) -> CmdResult<()> {
    if skipped.is_empty() {
        return Ok(());
    }
    Err(crate::sftp::skipped_err(
        "err.ftp.skipped",
        skipped,
        &[remote_root],
    ))
}

/// The server rejected a single command (a reply, not a connection problem): the transfer can go on with other files.
/// Every key `ftp_err` gives a reply, except 421 (closing).
fn refused(error: &str) -> bool {
    matches!(
        error.split('|').next(),
        Some(
            "err.ftp.error"
                | "err.ftp.dataFailed"
                | "err.ftp.busy"
                | "err.ftp.serverError"
                | "err.ftp.noSpace"
                | "err.ftp.notLoggedIn"
                | "err.ftp.denied"
                | "err.ftp.unavailable"
                | "err.ftp.quota"
                | "err.ftp.nameRefused"
                | "err.ftp.nameEncoding"
                | "err.ftp.cannotResume"
        )
    )
}

/// The server did not open the data connection: every other file would fail the same way (see `needs_tls12`).
fn no_data_connection(error: &str) -> bool {
    matches!(reply_code(error), Some(425 | 522))
}

/// The server refused this one file (no permission, bad name, busy): a folder upload skips it and goes on. Space,
/// quota, login, data connection and other replies would fail every file the same way, so the upload stops.
fn file_refused(error: &str) -> bool {
    matches!(
        error.split('|').next(),
        Some(
            "err.ftp.denied"
                | "err.ftp.unavailable"
                | "err.ftp.nameRefused"
                | "err.ftp.nameEncoding"
                | "err.ftp.busy"
        )
    )
}

/// A skipped file's error with the failed DELE of what the upload left (`leftover`, a raw error): the incomplete
/// file is still on the server.
fn with_leftover(error: &str, rm: &str) -> String {
    let (key, params) = error.split_once('|').unwrap_or((error, "{}"));
    let mut params: serde_json::Map<String, serde_json::Value> =
        serde_json::from_str(params).unwrap_or_default();
    params.insert("leftover".into(), rm.into());
    format!("{key}|{}", serde_json::Value::Object(params))
}

/// Uploads a file or folder (recursively). Symlinks inside the folder and names unsafe to put in an
/// FTP command are skipped; `policy` is applied to existing remote files.
#[allow(clippy::too_many_arguments)]
async fn upload<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    listing: &StdMutex<Listing>,
    closed: &watch::Sender<bool>,
    prog: &Progress<'_>,
    resume: &Resume<'_>,
    local_root: &Path,
    remote_root: &str,
    policy: FolderPolicy,
    extra: Option<Extra<'_>>,
) -> CmdResult<()> {
    let latin1 = listing.lock().unwrap().latin1;
    let meta = tokio::fs::metadata(local_root).await.map_err(io_err)?;
    if meta.is_file() {
        prog.set_total(meta.len());
        // Only a 550 "no such file" means it is not there; if SIZE is unsupported or refused it counts as existing.
        let (existed, old_size) = ftp_step(closed, async {
            match stream.size(remote_root).await.map_err(ftp_err) {
                Ok(size) => Ok((true, Some(size as u64))),
                Err(e) if e.starts_with("err.ftp.unavailable") => Ok((false, None)),
                Err(e) if ends_session(&e) => Err(e),
                Err(_) => Ok((true, None)),
            }
        })
        .await?;
        let existing = if existed {
            known_entry(stream, listing, closed, remote_root).await?
        } else {
            None
        };
        upload_to(
            stream,
            listing,
            closed,
            prog,
            resume,
            local_root,
            remote_root,
            existed,
            old_size,
            existing.as_ref(),
        )
        .await?;
        prog.emit(file_name_of(remote_root));
        return Ok(());
    }
    if !meta.is_dir() {
        return Err("err.fs.invalidPath".into());
    }

    let mut dirs = vec![Item {
        local: local_root.to_path_buf(),
        remote: remote_root.to_string(),
        parent: 0,
        name: String::new(),
        size: 0,
        mtime: None,
        perms: None,
    }];
    let mut files = Vec::new();
    // Entries that are not uploaded (links, special files, names FTP cannot carry) and files the server refused.
    let mut skipped = Vec::new();
    let mut touched = 0usize;
    let mut i = 0usize;
    while let Some(dir) = dirs.get(i) {
        let (ldir, rdir) = (dir.local.clone(), dir.remote.clone());
        let parent = i;
        i += 1;
        let mut entries = tokio::fs::read_dir(&ldir).await.map_err(io_err)?;
        while let Some(entry) = entries.next_entry().await.map_err(io_err)? {
            if *closed.borrow() {
                return Err(FTP_CLOSED.into());
            }
            prog.scanned(files.len());
            touched += 1;
            if touched > MAX_RECURSIVE_ENTRIES {
                return Err(too_many());
            }
            // The name goes into the FTP command line: it must be UTF-8 and contain no CR/LF/NUL.
            let name = match entry.file_name().into_string() {
                Ok(name) if validate_ftp_arg(&name, "").is_ok() => {
                    if latin1 && suppaftp::Encoding::encode(&Latin1, &name).is_err() {
                        skipped.push((
                            join_remote(&rdir, &name),
                            crate::err!("err.ftp.nameEncoding"),
                        ));
                        continue;
                    }
                    name
                }
                name => {
                    let name = name.unwrap_or_else(|n| n.to_string_lossy().into_owned());
                    let err = crate::err!("err.fs.unsafeName", name = name);
                    skipped.push((join_remote(&rdir, &name), err));
                    continue;
                }
            };
            // DirEntry type does not follow links: symlinks and special files inside the folder are skipped.
            let kind = entry.file_type().await.map_err(io_err)?;
            let mut item = Item {
                local: entry.path(),
                remote: join_remote(&rdir, &name),
                parent,
                name,
                size: 0,
                mtime: None,
                perms: None,
            };
            if kind.is_dir() {
                dirs.push(item);
            } else if kind.is_file() {
                let m = entry.metadata().await.map_err(io_err)?;
                item.size = m.len();
                item.mtime = local_mtime(&m);
                files.push(item);
            } else {
                skipped.push((item.remote, crate::sftp::SPECIAL_ENTRY.into()));
            }
        }
    }
    prog.set_total(files.iter().map(|f| f.size).sum());
    // Other rules may still skip files: their count is final only once they were applied (below).
    if policy == FolderPolicy::Overwrite {
        crate::sftp::emit_planned(
            prog.app,
            prog.id,
            files.len(),
            0,
            files.iter().map(|f| f.remote.as_str()),
        );
    }

    // Contents of folders that already exist at the target (for the conflict rule); newly created ones are empty (None).
    let mut listed: Vec<Option<HashMap<String, FileEntry>>> = Vec::with_capacity(dirs.len());
    // Folders whose name is a file or a link on the server, and all below them: left out and reported.
    let mut blocked = vec![false; dirs.len()];
    while listed.len() < dirs.len() {
        let start = listed.len();
        // The folders whose parent is settled: one level at a time (parents come first in the list).
        let level = &dirs[start..];
        let end = level.iter().position(|d| d.parent >= start);
        let level = &level[..end.unwrap_or(level.len()).max(1)];
        let mut errands = Vec::with_capacity(level.len());
        for (at, dir) in (start..).zip(level) {
            let exists = if start == 0 {
                remote_is_dir(stream, closed, &dir.remote).await?
            } else if blocked[dir.parent] {
                blocked[at] = true;
                continue;
            } else {
                match listed[dir.parent].as_ref().and_then(|m| m.get(&dir.name)) {
                    Some(e) if e.kind == EntryKind::Dir => true,
                    Some(_) => {
                        skipped.push((dir.remote.clone(), not_dir(&dir.remote)));
                        blocked[at] = true;
                        continue;
                    }
                    None => false,
                }
            };
            errands.push(if exists {
                Errand::List(&dir.remote)
            } else {
                Errand::Mkdir(&dir.remote)
            });
        }
        let outcomes = run_errands(stream, listing, closed, extra, &errands, |_| ()).await?;
        let mut outcomes = errands.iter().zip(outcomes);
        for blocked in &blocked[start..start + level.len()] {
            let Some((errand, entries)) = (!blocked).then(|| outcomes.next()).flatten() else {
                listed.push(None);
                continue;
            };
            let entries = entries?.into_iter().map(|e| (e.name.clone(), e));
            listed.push(matches!(errand, Errand::List(_)).then(|| entries.collect()));
        }
    }
    // The partial files the upload stopped in are in the listing too: they are continued first, whatever the rule.
    let resuming: HashSet<String> = if resume.on {
        let parts = prog.app.state::<SftpState>().inner().parts.lock().unwrap();
        parts
            .iter()
            .filter(|(key, _)| key.split(EXTRA_PART).next() == Some(prog.id))
            .filter_map(|(_, part)| match part {
                Part::Remote {
                    conn_id, target, ..
                } if conn_id == resume.conn_id => Some(target.clone()),
                _ => None,
            })
            .collect()
    } else {
        HashSet::new()
    };
    let finished = if resume.on {
        state_of_finished(prog.app).get(prog.id).cloned()
    } else {
        None
    }
    .unwrap_or_default();
    // Names of the folders by lower case, made when a folder first needs them.
    let mut lower: HashMap<usize, HashMap<String, &FileEntry>> = HashMap::new();
    let mut queue = VecDeque::new();
    let mut by_rule = 0;
    for f in &files {
        if blocked[f.parent] {
            prog.add(f.size, &f.name);
            continue;
        }
        let resumed = resuming.contains(&f.remote);
        let existing = listed[f.parent].as_ref().and_then(|m| m.get(&f.name));
        let write = match existing {
            _ if resumed => true,
            Some(e) if e.kind == EntryKind::Dir => {
                if policy == FolderPolicy::Skip {
                    by_rule += 1;
                } else {
                    skipped.push((f.remote.clone(), is_dir(&f.remote)));
                }
                false
            }
            // Uploaded before the pause, and the source has not changed since.
            Some(e) if e.size == f.size && finished.get(&f.remote) == Some(&(f.size, f.mtime)) => {
                false
            }
            Some(e) => {
                let write = policy.writes((f.mtime, Some(f.size)), Some((e.mtime, Some(e.size))));
                by_rule += usize::from(!write);
                write
            }
            None => true,
        };
        if !write {
            prog.add(f.size, &f.name);
            continue;
        }
        // Case-insensitive servers (IIS) may hold the target under another case: treat that as existing too.
        // The exact name goes first: elsewhere both can be there.
        let old = existing.or_else(|| {
            let entries = listed[f.parent].as_ref()?;
            let names = lower.entry(f.parent).or_insert_with(|| {
                let names = entries.values().map(|e| (e.name.to_ascii_lowercase(), e));
                names.collect()
            });
            names.get(&f.name.to_ascii_lowercase()).copied()
        });
        if resumed {
            queue.push_front((f.size, (f, old)));
        } else {
            queue.push_back((f.size, (f, old)));
        }
    }
    if policy != FolderPolicy::Overwrite {
        crate::sftp::emit_planned(
            prog.app,
            prog.id,
            files.len() - by_rule,
            by_rule,
            queue.iter().map(|(_, (f, _))| f.remote.as_str()),
        );
    }
    let files = Files::new(queue, skipped);
    let extras = extra
        .into_iter()
        .flat_map(|extra| (0..files.extra_sessions(extra.sessions)).map(move |_| extra))
        .map(|extra| upload_more(extra, closed, prog, resume, &files))
        .collect();
    let main = async {
        while let Some(f) = files.next(false) {
            if let Err(e) = upload_one(stream, listing, closed, prog, resume, f, &files).await {
                files.fail(e);
            }
        }
    };
    tokio::join!(main, join_all(extras));
    // Files an extra session gave back after the main one had run out.
    while let Some(f) = files.next(false) {
        if let Err(e) = upload_one(stream, listing, closed, prog, resume, f, &files).await {
            files.fail(e);
        }
    }
    if let Some(e) = files.failed.into_inner().unwrap() {
        return Err(e);
    }
    prog.emit("");
    skipped_result(&files.skipped.into_inner().unwrap(), remote_root)
}

/// Uploads one file of a folder. A file the server refuses (e.g. 553 for a name it does not allow) is reported as
/// skipped; an Err stops the whole upload.
async fn upload_one<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    listing: &StdMutex<Listing>,
    closed: &watch::Sender<bool>,
    prog: &Progress<'_>,
    resume: &Resume<'_>,
    (f, old): Upload<'_>,
    files: &Files<Upload<'_>>,
) -> CmdResult<()> {
    // An extra session that dropped may have left this file half-written; it is written again (or continued) now.
    let of_file = |p: &Part| matches!(p, Part::Remote { target, .. } if *target == f.remote);
    let left = resume.rest.lock().unwrap().iter().find_map(|p| match p {
        Part::Remote { path, .. } if of_file(p) => Some(path.clone()),
        _ => None,
    });
    // Its temp file would stay on the server: this try writes one with a new name.
    if let Some(path) = left.filter(|path| !path.is_empty() && *path != f.remote)
        && let Err(e) = remove_temp_path(stream, closed, &path).await
        && ends_session(&e)
    {
        return Err(e);
    }
    resume.rest.lock().unwrap().retain(|p| !of_file(p));
    // A link's listed size is its own, not its target's.
    let old_size = old.filter(|e| e.kind == EntryKind::File).map(|e| e.size);
    let result = upload_to(
        stream,
        listing,
        closed,
        prog,
        resume,
        &f.local,
        &f.remote,
        old.is_some(),
        old_size,
        old,
    )
    .await;
    let mut e = match result {
        Ok(()) => {
            state_of_finished(prog.app)
                .entry(prog.id.to_string())
                .or_default()
                .insert(f.remote.clone(), (f.size, f.mtime));
            return Ok(());
        }
        Err(e) if refused(&e) => e,
        Err(e) => return Err(e),
    };
    // A kept part is deleted when it is the upload's own file (a new file's target or an overwrite's temp copy); an
    // existing file uploaded in place has an empty path and is never deleted.
    let part = resume
        .partial
        .lock()
        .unwrap()
        .take()
        .filter(|p| matches!(p, Part::Remote { path, .. } if !path.is_empty()));
    if !file_refused(&e) {
        // Space, quota, login...: every other file would fail the same way. An own part is left to the job, which
        // deletes it (see FtpState::transfer).
        *resume.partial.lock().unwrap() = part;
        return Err(e);
    }
    if let Some(Part::Remote { path, .. }) = part.as_ref() {
        match ftp_step(closed, async { stream.rm(path).await.map_err(ftp_err) }).await {
            Ok(()) => {}
            // The connection dropped: the job keeps the file as a part, to resume or discard later.
            Err(rm) if ends_session(&rm) => {
                *resume.partial.lock().unwrap() = part;
                return Err(rm);
            }
            Err(rm) => e = with_leftover(&e, &rm),
        }
    }
    files.skipped.lock().unwrap().push((f.remote.clone(), e));
    Ok(())
}

/// Uploads queued small files on an extra transfer session (like download_more). What it leaves half-written goes to
/// `resume.rest`: the main session overwrites it, or the job keeps or deletes it.
async fn upload_more(
    extra: Extra<'_>,
    closed: &watch::Sender<bool>,
    prog: &Progress<'_>,
    resume: &Resume<'_>,
    files: &Files<Upload<'_>>,
) {
    // A session that dropped is replaced, but not forever: a server that keeps closing them gets the main one only.
    for _ in 0..=EXTRA_RETRIES {
        if !upload_on_extra(extra, closed, prog, resume, files).await {
            return;
        }
    }
}

/// True if the session dropped with files left to do.
async fn upload_on_extra(
    extra: Extra<'_>,
    closed: &watch::Sender<bool>,
    prog: &Progress<'_>,
    resume: &Resume<'_>,
    files: &Files<Upload<'_>>,
) -> bool {
    let mode = &extra.connection.params.mode;
    if !files.has_small() {
        return false;
    }
    let taken = extra.connection.take_extra(closed, extra.sessions).await;
    let Some(mut lease) = taken else {
        return false;
    };
    while extra.connection.pool.waiting.load(Ordering::Relaxed) == 0
        && let Some(f) = files.next(true)
    {
        let partial = StdMutex::new(None);
        let own = Resume {
            partial: &partial,
            ..*resume
        };
        let result = in_mode(lease.session(), closed, mode, || {
            async |session: &mut FtpSession, closed: &watch::Sender<bool>| {
                let listing = &session.listing;
                match &mut session.stream {
                    FtpStream::Plain(s) => {
                        upload_one(s, listing, closed, prog, &own, f, files).await
                    }
                    FtpStream::Tls(s) => upload_one(s, listing, closed, prog, &own, f, files).await,
                }
            }
        })
        .await;
        if let Err(e) = result {
            resume
                .rest
                .lock()
                .unwrap()
                .extend(partial.into_inner().unwrap());
            return files.fail_extra(lease, f, e, *closed.borrow());
        }
    }
    false
}

// ---------- Tauri commands ----------

/// The reply to an optional command does not matter, but a dropped connection or a 421 (closing) does.
fn optional<T: Default>(result: FtpResult<T>) -> FtpResult<T> {
    match result {
        Err(FtpError::UnexpectedResponse(r)) if r.status != Status::NotAvailable => {
            Ok(T::default())
        }
        result => result,
    }
}

#[derive(Debug)]
struct Latin1;

impl suppaftp::Encoding for Latin1 {
    fn decode(&self, bytes: &[u8]) -> String {
        bytes.iter().copied().map(char::from).collect()
    }

    fn encode(&self, text: &str) -> std::io::Result<Vec<u8>> {
        text.chars()
            .map(|c| u8::try_from(c).map_err(|_| std::io::ErrorKind::InvalidInput.into()))
            .collect()
    }
}

#[test]
fn latin1_roundtrip() {
    use suppaftp::Encoding;
    let bytes: Vec<u8> = (0..=255).collect();
    assert_eq!(Latin1.encode(&Latin1.decode(&bytes)).unwrap(), bytes);
    assert!(Latin1.encode("ş").is_err());
}

/// Reads FEAT after login and picks the listing command and the passive mode (EPSV on IPv6), which it sets.
async fn negotiate<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    latin1: bool,
) -> FtpResult<(Arc<StdMutex<Listing>>, Mode, bool)> {
    // PASV carries an IPv4 address only; RFC 2428 servers may refuse it on IPv6.
    let passive = if stream
        .get_ref()
        .await
        .peer_addr()
        .is_ok_and(|addr| addr.ip().to_canonical().is_ipv6())
    {
        Mode::ExtendedPassive
    } else {
        Mode::Passive
    };
    stream.set_mode(passive);
    // A server without FEAT (or with a malformed, fully read reply) gets the LIST fallbacks.
    let features = match optional(stream.feat().await) {
        Err(FtpError::BadResponse) => Default::default(),
        features => features?,
    };
    let has = |name: &str| features.keys().any(|k| k.eq_ignore_ascii_case(name));
    if has("UTF8") {
        // Some servers (IIS) keep the ANSI code page until asked. The reply does not matter: others answer 202 "always on".
        optional(
            stream
                .opts("UTF8", Some(if latin1 { "OFF" } else { "ON" }))
                .await,
        )?;
    }
    // RFC 3659 advertises MLSD under the MLST feature; some servers list MLSD too.
    let command = if has("MLST") || has("MLSD") {
        ListCommand::Mlsd
    } else {
        ListCommand::ListAll
    };
    let listing = Listing::new(command, latin1);
    Ok((Arc::new(StdMutex::new(listing)), passive, has("HASH")))
}

/// Logs in with the stored details (main connection and transfer connection take the same path).
async fn open_session(params: &FtpParams) -> CmdResult<FtpSession> {
    let tls12 = params.mode.server(|s| s.tls12) == Some(true);
    match log_in(params, tls12).await {
        Err(e) if tls12 && e.starts_with("err.ftp.tls|") => {
            params.mode.server(|s| s.tls12 = Some(false));
            log_in(params, false).await
        }
        result => result,
    }
}

async fn log_in(params: &FtpParams, tls12: bool) -> CmdResult<FtpSession> {
    // Happy Eyeballs: a host whose first address is dropped would otherwise wait out CONNECT_TIMEOUT on it.
    let tcp = async || {
        crate::net::connect(&params.host, params.port)
            .await
            .map_err(|e| ftp_connect_err(FtpError::ConnectionError(e)))
    };
    let mut session = tokio::time::timeout(CONNECT_TIMEOUT, async {
        match params.protocol {
            Protocol::Ftp => {
                let mut stream = AsyncFtpStream::connect_with_stream(tcp().await?)
                    .await
                    .map_err(|e| ftp_login_err(e, ftp_connect_err))?
                    .passive_stream_builder(passive_builder(&params.mode))
                    // Mode::Active only to set the accept timeout; negotiate() sets the passive mode.
                    .active_mode(DATA_CONNECT_TIMEOUT);
                if params.latin1 {
                    stream.set_encoding(Latin1).await;
                }
                stream
                    .login(params.username.as_str(), params.password.as_str())
                    .await
                    .map_err(ftp_plain_login_err)?;
                stream
                    .transfer_type(FileType::Binary)
                    .await
                    .map_err(ftp_err)?;
                // The control connection's IP instead of the IP in the PASV reply: NAT/multi-homed servers report a wrong address
                stream.set_passive_nat_workaround(true);
                let (listing, passive, hash) = negotiate(&mut stream, params.latin1)
                    .await
                    .map_err(ftp_err)?;
                Ok::<FtpSession, String>(FtpSession {
                    stream: FtpStream::Plain(stream),
                    listing,
                    hash,
                    passive,
                    active: false,
                    tls13: false,
                    broken: false,
                })
            }
            Protocol::Ftpes => {
                let accepted = Arc::new(AtomicBool::new(false));
                let (connector, rejected) = build_tls_connector(params.cert_pin.clone(), tls12)?;
                let ctx = AuthTlsAccepted(connector, accepted.clone());
                let stream = AsyncRustlsFtpStream::connect_with_stream(tcp().await?)
                    .await
                    .map_err(|e| ftp_login_err(e, ftp_connect_err))?
                    .passive_stream_builder(passive_builder(&params.mode))
                    .active_mode(DATA_CONNECT_TIMEOUT);
                let mut stream = stream.into_secure(ctx, &params.host).await.map_err(|e| {
                    cert_untrusted_err(params, &rejected)
                        .unwrap_or_else(|| ftp_secure_err(e, accepted.load(Ordering::Relaxed)))
                })?;
                if params.latin1 {
                    stream.set_encoding(Latin1).await;
                }
                stream
                    .login(params.username.as_str(), params.password.as_str())
                    .await
                    .map_err(|e| ftp_login_err(e, ftp_auth_err))?;
                stream
                    .transfer_type(FileType::Binary)
                    .await
                    .map_err(ftp_err)?;
                stream.set_passive_nat_workaround(true);
                let (listing, passive, hash) = negotiate(&mut stream, params.latin1)
                    .await
                    .map_err(ftp_err)?;
                Ok(FtpSession {
                    stream: FtpStream::Tls(stream),
                    listing,
                    hash,
                    passive,
                    active: false,
                    tls13: !tls12,
                    broken: false,
                })
            }
            Protocol::Ftps => {
                let (ctx, rejected) = build_tls_connector(params.cert_pin.clone(), tls12)?;
                let mut stream = AsyncRustlsFtpStream::connect_secure_implicit_with_stream(
                    tcp().await?,
                    ctx,
                    &params.host,
                )
                .await
                .map_err(|e| {
                    cert_untrusted_err(params, &rejected)
                        .unwrap_or_else(|| ftp_login_err(e, ftp_tls_err))
                })?
                .passive_stream_builder(passive_builder(&params.mode))
                .active_mode(DATA_CONNECT_TIMEOUT);
                if params.latin1 {
                    stream.set_encoding(Latin1).await;
                }
                stream
                    .login(params.username.as_str(), params.password.as_str())
                    .await
                    .map_err(|e| ftp_login_err(e, ftp_auth_err))?;
                // suppaftp sends these only for explicit TLS (into_secure), yet it opens TLS data connections here too
                // (RFC 4217). A refusal is tolerated: some implicit-FTPS servers protect data without being asked.
                for command in ["PBSZ 0", "PROT P"] {
                    optional(
                        stream
                            .custom_command(command, &[Status::CommandOk])
                            .await
                            .map(drop),
                    )
                    .map_err(ftp_err)?;
                }
                stream
                    .transfer_type(FileType::Binary)
                    .await
                    .map_err(ftp_err)?;
                stream.set_passive_nat_workaround(true);
                let (listing, passive, hash) = negotiate(&mut stream, params.latin1)
                    .await
                    .map_err(ftp_err)?;
                Ok(FtpSession {
                    stream: FtpStream::Tls(stream),
                    listing,
                    hash,
                    passive,
                    active: false,
                    tls13: !tls12,
                    broken: false,
                })
            }
            _ => Err(crate::err!("err.ftp.invalidProtocol")),
        }
    })
    .await
    .map_err(|_| crate::err!("err.ssh.timeout"))??;
    session.set_active(params.mode.active());
    Ok(session)
}

#[tauri::command]
pub async fn ftp_connect(
    app: AppHandle,
    state: State<'_, FtpState>,
    req: FtpConnectRequest,
) -> CmdResult<String> {
    let host = validate_host(&req.host)?;
    if req.port == 0 {
        return Err(crate::err!("err.common.port"));
    }
    if !matches!(
        req.protocol,
        Protocol::Ftp | Protocol::Ftps | Protocol::Ftpes
    ) {
        return Err(crate::err!("err.ftp.invalidProtocol"));
    }

    validate_ftp_arg(&req.username, "err.ftp.auth")?;
    let raw_user = req.username.trim();
    let (username, password): (String, Zeroizing<String>) = if raw_user.is_empty() {
        (
            "anonymous".to_string(),
            Zeroizing::new("xaxa@localhost".to_string()),
        )
    } else {
        let pwd = if let Some(ref s) = req.secret {
            Zeroizing::new(s.clone())
        } else if req.profile_id.is_some() {
            crate::ssh::stored_secret(&req.profile_id, req.protocol, &host, req.port, raw_user)
                .await
                .unwrap_or_else(|| Zeroizing::new(String::new()))
        } else {
            Zeroizing::new(String::new())
        };
        (raw_user.to_string(), pwd)
    };
    validate_ftp_arg(&username, "err.ftp.auth")?;
    validate_ftp_arg(&password, "err.ftp.auth")?;

    let addr = format_addr(&host, req.port);
    let cert_pin = match req.protocol {
        Protocol::Ftp => None,
        _ => cert_pin(cert_pin_key(&host, req.port)).await,
    };
    let params = FtpParams {
        latin1: req.ftp_latin1,
        mode: Arc::new(DataMode::new(addr, req.ftp_active, state.servers.clone())),
        host: host.trim_matches(['[', ']']).to_string(),
        port: req.port,
        protocol: req.protocol,
        cert_pin,
        username,
        password,
    };
    let session = open_session(&params).await?;

    if req.save_secret
        && let (Some(id), Some(secret)) = (req.profile_id.clone(), req.secret.clone())
        && !secret.is_empty()
    {
        crate::ssh::save_secret(Some(id), Some(Zeroizing::new(secret))).await;
    }

    let conn_id = Uuid::new_v4().to_string();
    let pool = Pool::for_server(&params.mode);
    let connection = Arc::new(FtpConnection {
        app,
        closed: watch::channel(false).0,
        params,
        pool,
        single: StdMutex::default(),
        jobs: StdMutex::default(),
        pausing: StdMutex::default(),
        closing: AtomicBool::new(false),
        quitting: AtomicBool::new(false),
        saved: req.profile_id.is_some(),
        delete_sessions: req
            .max_transfers
            .unwrap_or(DELETE_SESSIONS)
            .clamp(1, DELETE_SESSIONS),
        listing: session.listing.clone(),
        session: AsyncMutex::new(session),
    });
    state
        .sessions
        .lock()
        .unwrap()
        .insert(conn_id.clone(), connection.clone());
    probe_in_background(&connection, true);
    tokio::spawn(keep_alive(conn_id.clone(), connection));
    Ok(conn_id)
}

async fn quit(session: &mut FtpSession) {
    let _ = tokio::time::timeout(QUIT_TIMEOUT, async {
        match &mut session.stream {
            FtpStream::Plain(s) => s.quit().await,
            FtpStream::Tls(s) => s.quit().await,
        }
    })
    .await;
}

/// Closes a session in an unknown state: a goodbye with little patience, then the socket.
async fn hang_up(session: &mut FtpSession) {
    let _ = tokio::time::timeout(Duration::from_secs(1), quit(session)).await;
    let both = std::net::Shutdown::Both;
    let _ = match &session.stream {
        FtpStream::Plain(s) => socket2::SockRef::from(&*s.get_ref().await).shutdown(both),
        FtpStream::Tls(s) => socket2::SockRef::from(&*s.get_ref().await).shutdown(both),
    };
}

#[tauri::command]
pub async fn ftp_disconnect(state: State<'_, FtpState>, conn_id: String) -> CmdResult<()> {
    let connection = state.sessions.lock().unwrap().get(&conn_id).cloned();
    if let Some(connection) = connection {
        // Stays registered while closing: discarding a kept part looks the connection up.
        connection.close(&conn_id, false).await;
        state.sessions.lock().unwrap().remove(&conn_id);
        let app = &connection.app;
        crate::external_edit::drop_conn(app, &app.state(), &conn_id);
    }
    Ok(())
}

#[tauri::command]
pub async fn ftp_home(state: State<'_, FtpState>, conn_id: String) -> CmdResult<String> {
    state
        .command(&conn_id, || {
            async |session, _| match &mut session.stream {
                FtpStream::Plain(s) => s.pwd().await.map_err(ftp_err),
                FtpStream::Tls(s) => s.pwd().await.map_err(ftp_err),
            }
        })
        .await
}

async fn ftp_sha256<T: TokioTlsStream + Send>(
    stream: &mut ImplAsyncFtpStream<T>,
    path: &str,
) -> CmdResult<String> {
    validate_ftp_arg(path, "err.fs.invalidPath")?;
    match stream.opts("HASH", Some("SHA-256")).await {
        Err(FtpError::UnexpectedResponse(r)) if r.status != Status::NotAvailable => {
            return Err("err.fs.checksumUnsupported".into());
        }
        result => result.map_err(ftp_err)?,
    }
    let response = stream
        .custom_command(format!("HASH {path}"), &[Status::File])
        .await
        .map_err(ftp_err)?;
    let body = String::from_utf8_lossy(&response.body);
    let mut fields = body.split_whitespace();
    let unsupported = || "err.fs.checksumUnsupported".to_string();
    if fields.next() != Some("213") {
        return Err(unsupported());
    }
    let mut hash = fields.next().ok_or_else(unsupported)?;
    if hash.eq_ignore_ascii_case("SHA-256") {
        hash = fields.next().ok_or_else(unsupported)?;
        if hash
            .strip_prefix("0-")
            .is_some_and(|end| end.parse::<u64>().is_ok())
        {
            hash = fields.next().ok_or_else(unsupported)?;
        }
    }
    crate::sftp::parse_sha256_line(hash).ok_or_else(unsupported)
}

#[tauri::command]
pub async fn ftp_checksum(
    state: State<'_, FtpState>,
    conn_id: String,
    remote_path: String,
    local_path: String,
) -> CmdResult<crate::sftp::ChecksumResult> {
    validate_ftp_arg(&remote_path, "err.fs.invalidPath")?;
    let cancel = watch::channel(false).0;
    let remote = state.on_pool(&conn_id, &cancel, || {
        async |session, cancel, _| {
            if !session.hash {
                return Err("err.fs.checksumUnsupported".into());
            }
            step_within(cancel, HASH_TIMEOUT, async {
                match &mut session.stream {
                    FtpStream::Plain(s) => ftp_sha256(s, &remote_path).await,
                    FtpStream::Tls(s) => ftp_sha256(s, &remote_path).await,
                }
            })
            .await
        }
    });
    let (remote, local) = tokio::try_join!(remote, crate::sftp::local_sha256(local_path.into()))?;
    Ok(crate::sftp::ChecksumResult { remote, local })
}

#[tauri::command]
pub async fn ftp_list(
    state: State<'_, FtpState>,
    conn_id: String,
    path: String,
) -> CmdResult<Vec<FileEntry>> {
    validate_ftp_arg(&path, "err.fs.invalidPath")?;
    state
        .run(&conn_id, || {
            async |session, closed| {
                let listing = &session.listing;
                let entries = match &mut session.stream {
                    FtpStream::Plain(s) => list_dir(s, listing, closed, &path).await?,
                    FtpStream::Tls(s) => list_dir(s, listing, closed, &path).await?,
                };
                listing.lock().unwrap().remember(&path, &entries);
                Ok(entries)
            }
        })
        .await
}

#[tauri::command]
pub async fn ftp_mkdir(state: State<'_, FtpState>, conn_id: String, path: String) -> CmdResult<()> {
    validate_ftp_arg(&path, "err.fs.invalidPath")?;
    state
        .command(&conn_id, || {
            async |session, _| match &mut session.stream {
                FtpStream::Plain(s) => s.mkdir(&path).await.map_err(ftp_err),
                FtpStream::Tls(s) => s.mkdir(&path).await.map_err(ftp_err),
            }
        })
        .await
}

#[tauri::command]
pub async fn ftp_rename(
    state: State<'_, FtpState>,
    conn_id: String,
    from: String,
    to: String,
) -> CmdResult<()> {
    validate_ftp_arg(&from, "err.fs.invalidPath")?;
    validate_ftp_arg(&to, "err.fs.invalidPath")?;
    state.forget_listing(&conn_id);
    state
        .command(&conn_id, || {
            async |session, _| match &mut session.stream {
                FtpStream::Plain(s) => s.rename(&from, &to).await.map_err(ftp_err),
                FtpStream::Tls(s) => s.rename(&from, &to).await.map_err(ftp_err),
            }
        })
        .await
}

#[tauri::command]
pub async fn ftp_remove(
    app: AppHandle,
    state: State<'_, FtpState>,
    conn_id: String,
    path: String,
    recursive: bool,
    op_id: Option<String>,
) -> CmdResult<()> {
    validate_ftp_arg(&path, "err.fs.invalidPath")?;
    if is_protected_remove_path(&path) {
        return Err("err.fs.protected".into());
    }
    state.forget_listing(&conn_id);
    let op = Op::begin(&app, op_id);
    // A large folder takes minutes: on a transfer session, so the user can go on browsing.
    state
        .on_pool(&conn_id, op.cancel_signal(), || {
            async |session, closed, connection| {
                let listing = &session.listing;
                let (op, extra) = (&op, connection.for_delete());
                match &mut session.stream {
                    FtpStream::Plain(s) => {
                        remove_path(s, listing, closed, &path, recursive, op, extra).await
                    }
                    FtpStream::Tls(s) => {
                        remove_path(s, listing, closed, &path, recursive, op, extra).await
                    }
                }
            }
        })
        .await
}

/// The end of a move, see `fs_local::fs_remove_moved`.
#[tauri::command]
pub async fn ftp_remove_moved(
    state: State<'_, FtpState>,
    conn_id: String,
    path: String,
    files: Vec<String>,
    dirs: Vec<String>,
) -> CmdResult<bool> {
    if !crate::sftp::all_inside(&path, &files) || !crate::sftp::all_inside(&path, &dirs) {
        return Err("err.fs.protected".into());
    }
    for p in files.iter().chain(&dirs) {
        validate_ftp_arg(p, "err.fs.invalidPath")?;
    }
    state.forget_listing(&conn_id);
    let op = Op::silent();
    state
        .on_pool(&conn_id, op.cancel_signal(), || {
            async |session, closed, connection| {
                let (listing, extra) = (&session.listing, connection.for_delete());
                match &mut session.stream {
                    FtpStream::Plain(s) => {
                        remove_moved(s, listing, closed, &path, &files, &dirs, extra).await
                    }
                    FtpStream::Tls(s) => {
                        remove_moved(s, listing, closed, &path, &files, &dirs, extra).await
                    }
                }
            }
        })
        .await
}

#[tauri::command]
pub async fn ftp_read_text(
    state: State<'_, FtpState>,
    conn_id: String,
    path: String,
) -> CmdResult<String> {
    validate_ftp_arg(&path, "err.fs.invalidPath")?;
    state
        .read(&conn_id, || {
            async |session, closed| match &mut session.stream {
                FtpStream::Plain(s) => read_text_from(s, closed, &path).await,
                FtpStream::Tls(s) => read_text_from(s, closed, &path).await,
            }
        })
        .await
}

/// Image preview: the file as base64, capped like `ftp_read_text` (same as `sftp_read_bytes`).
#[tauri::command]
pub async fn ftp_read_bytes(
    state: State<'_, FtpState>,
    conn_id: String,
    path: String,
) -> CmdResult<String> {
    validate_ftp_arg(&path, "err.fs.invalidPath")?;
    let buf = state
        .read(&conn_id, || {
            async |session, closed| match &mut session.stream {
                FtpStream::Plain(s) => read_bytes_from(s, closed, &path).await,
                FtpStream::Tls(s) => read_bytes_from(s, closed, &path).await,
            }
        })
        .await?;
    Ok(crate::sftp::encode_base64(&buf))
}

#[tauri::command]
pub async fn ftp_write_text(
    state: State<'_, FtpState>,
    conn_id: String,
    path: String,
    content: String,
) -> CmdResult<()> {
    validate_ftp_arg(&path, "err.fs.invalidPath")?;
    // Same limit as reading: a larger file could not be opened in the editor again.
    if content.len() as u64 > TEXT_LIMIT {
        return Err(crate::err!("err.sftp.tooBig"));
    }
    // Each step of the save has its own timeout (see write_text_to).
    state.forget_listing(&conn_id);
    state
        .run(&conn_id, || {
            async |session, closed| {
                let listing = &session.listing;
                let content = content.as_bytes();
                match &mut session.stream {
                    FtpStream::Plain(s) => write_text_to(s, listing, closed, &path, content).await,
                    FtpStream::Tls(s) => write_text_to(s, listing, closed, &path, content).await,
                }
            }
        })
        .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn ftp_download(
    app: AppHandle,
    state: State<'_, FtpState>,
    conn_id: String,
    remote_path: String,
    local_path: String,
    transfer_id: String,
    resume: bool,
    policy: Option<FolderPolicy>,
    // Transfer sessions a folder download may use (the queue's parallel transfers); one if not given.
    parallel: Option<usize>,
) -> CmdResult<()> {
    validate_ftp_arg(&remote_path, "err.fs.invalidPath")?;
    let local = Path::new(&local_path);
    if !local.is_absolute() {
        return Err("err.fs.localAbsolute".into());
    }
    let policy = policy.unwrap_or_default();
    let sessions = parallel.unwrap_or(1).clamp(1, MAX_TRANSFER_SESSIONS);
    let partial = StdMutex::new(None);
    let rest = StdMutex::default();
    let resume = Resume {
        on: resume,
        conn_id: &conn_id,
        partial: &partial,
        rest: &rest,
    };
    state
        .transfer(&conn_id, &transfer_id, &partial, &rest, || {
            async |session, closed, connection| {
                let prog = Progress::new(&app, &transfer_id);
                let listing = &session.listing;
                let (remote, resume, prog) = (&remote_path, &resume, &prog);
                let extra = (sessions > 1).then_some(Extra {
                    connection,
                    sessions,
                });
                match &mut session.stream {
                    FtpStream::Plain(s) => {
                        download(
                            s, listing, closed, prog, resume, remote, local, policy, extra,
                        )
                        .await
                    }
                    FtpStream::Tls(s) => {
                        download(
                            s, listing, closed, prog, resume, remote, local, policy, extra,
                        )
                        .await
                    }
                }
            }
        })
        .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn ftp_upload(
    app: AppHandle,
    state: State<'_, FtpState>,
    conn_id: String,
    local_path: String,
    remote_path: String,
    transfer_id: String,
    resume: bool,
    policy: Option<FolderPolicy>,
    // Transfer sessions a folder upload may use, like ftp_download.
    parallel: Option<usize>,
) -> CmdResult<()> {
    validate_ftp_arg(&remote_path, "err.fs.invalidPath")?;
    let local = Path::new(&local_path);
    if !local.is_absolute() {
        return Err("err.fs.localAbsolute".into());
    }
    let policy = policy.unwrap_or_default();
    let sessions = parallel.unwrap_or(1).clamp(1, MAX_TRANSFER_SESSIONS);
    // Never leave a truncated file under the real name, where "skip"/"newer" would keep it: it is kept only while
    // the transfer can resume it (paused or cut off), and deleted when that transfer is discarded. A file the server
    // already had (overwrite) is never deleted: servers that store uploads under a temporary name keep the original.
    let partial = StdMutex::new(None);
    let rest = StdMutex::default();
    let resume = Resume {
        on: resume,
        conn_id: &conn_id,
        partial: &partial,
        rest: &rest,
    };
    state
        .transfer(&conn_id, &transfer_id, &partial, &rest, || {
            async |session, closed, connection| {
                let prog = Progress::new(&app, &transfer_id);
                let listing = &session.listing;
                let (remote, resume, prog) = (&remote_path, &resume, &prog);
                let extra = (sessions > 1).then_some(Extra {
                    connection,
                    sessions,
                });
                match &mut session.stream {
                    FtpStream::Plain(s) => {
                        upload(
                            s, listing, closed, prog, resume, local, remote, policy, extra,
                        )
                        .await
                    }
                    FtpStream::Tls(s) => {
                        upload(
                            s, listing, closed, prog, resume, local, remote, policy, extra,
                        )
                        .await
                    }
                }
            }
        })
        .await
}

/// Pauses a running FTP transfer: the command returns `err.transfer.paused` and its part is kept for resuming. A
/// download of a file without a known size is not paused (it would start over): it fails with `err.ftp.cannotPause`.
#[tauri::command]
pub fn ftp_transfer_pause(state: State<'_, FtpState>, transfer_id: String) -> CmdResult<()> {
    if state.unresumable.lock().unwrap().contains(&transfer_id) {
        return Err("err.ftp.cannotPause".into());
    }
    for connection in state.sessions.lock().unwrap().values() {
        if let Some(job) = connection.jobs.lock().unwrap().get(&transfer_id) {
            connection
                .pausing
                .lock()
                .unwrap()
                .insert(transfer_id.clone());
            job.send_replace(true);
        }
    }
    Ok(())
}

/// Stops a running FTP transfer; the command returns `err.sftp.cancelled` and the partial file is deleted.
#[tauri::command]
pub fn ftp_transfer_cancel(state: State<'_, FtpState>, transfer_id: String) -> CmdResult<()> {
    for connection in state.sessions.lock().unwrap().values() {
        if let Some(job) = connection.jobs.lock().unwrap().get(&transfer_id) {
            job.send_replace(true);
        }
    }
    Ok(())
}

/// Returns a clear error if SITE CHMOD is not supported (500/501/502/504/202).
fn chmod_err(e: FtpError) -> String {
    match &e {
        FtpError::UnexpectedResponse(r)
            if matches!(
                r.status,
                Status::BadCommand
                    | Status::BadArguments
                    | Status::NotImplemented
                    | Status::NotImplementedParameter
                    | Status::CommandNotImplemented
            ) =>
        {
            crate::err!("err.ftp.chmodUnsupported")
        }
        _ => ftp_err(e),
    }
}

fn chmod_command(path: &str, mode: u32) -> CmdResult<String> {
    validate_ftp_arg(path, "err.fs.invalidPath")?;
    if mode > 0o7777 {
        return Err(crate::err!(
            "err.ftp.error",
            error = format!("mode {mode:o}")
        ));
    }
    Ok(format!("CHMOD {mode:03o} {path}"))
}

#[tauri::command]
pub async fn ftp_chmod(
    state: State<'_, FtpState>,
    conn_id: String,
    path: String,
    mode: u32,
) -> CmdResult<()> {
    let command = chmod_command(&path, mode)?;
    state.forget_listing(&conn_id);
    state
        .command(&conn_id, || {
            async |session, _| {
                match &mut session.stream {
                    FtpStream::Plain(s) => s.site(&command).await,
                    FtpStream::Tls(s) => s.site(&command).await,
                }
                .map(drop)
                .map_err(chmod_err)
            }
        })
        .await
}

#[cfg(all(test, target_os = "linux"))]
mod bench;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tls::{RejectedCert, cert_fingerprint};

    #[test]
    fn connection_errors_keep_detail_and_end_session() {
        let reset = std::io::Error::new(std::io::ErrorKind::ConnectionReset, "reset");
        let e = ftp_err(FtpError::ConnectionError(reset));
        assert!(e.starts_with("err.ftp.connectionLost|") && e.contains("reset"));
        assert!(ends_session(&e));
        // A connection that could not be established (data) returns a separate key: it triggers the active mode attempt.
        let refused = std::io::Error::new(std::io::ErrorKind::ConnectionRefused, "refused");
        let e = ftp_err(FtpError::ConnectionError(refused));
        assert!(e.starts_with("err.ftp.dataUnreachable|") && e.contains("refused"));
        assert!(ends_session(&e));
        assert!(ends_session(FTP_CLOSED) && ends_session(FTP_TIMEOUT));
        assert_eq!(ftp_err(FtpError::BadResponse), FTP_CLOSED);
        assert!(!ends_session("err.ftp.error|{}"));
    }

    #[test]
    fn conflict_policy_per_file() {
        // FTP passes i64 times; the shared rule is generic over the time type.
        let t = |v: i64, size: u64| (Some(v), Some(size));
        assert!(FolderPolicy::Overwrite.writes((None, None), Some(t(5, 1))));
        assert!(!FolderPolicy::Skip.writes(t(9, 1), Some(t(5, 2))));
        assert!(FolderPolicy::Newer.writes(t(9, 1), Some(t(5, 1))));
        assert!(!FolderPolicy::Newer.writes(t(5, 1), Some(t(5, 2))));
        assert!(!FolderPolicy::Newer.writes((None, Some(1)), Some(t(5, 1))));
        assert!(!FolderPolicy::Newer.writes(t(9, 1), Some((None, Some(1)))));
        assert!(FolderPolicy::Size.writes(t(1, 2), Some(t(5, 1))));
        assert!(!FolderPolicy::Size.writes(t(9, 1), Some(t(5, 1))));
        assert!(FolderPolicy::SizeOrNewer.writes(t(9, 1), Some(t(5, 1))));
        assert!(FolderPolicy::SizeOrNewer.writes(t(1, 2), Some(t(5, 1))));
        assert!(!FolderPolicy::SizeOrNewer.writes(t(5, 1), Some(t(5, 1))));
        let p: FolderPolicy = serde_json::from_value(serde_json::json!("newer")).unwrap();
        assert_eq!(p, FolderPolicy::Newer);
        let p: FolderPolicy = serde_json::from_value(serde_json::json!("sizeOrNewer")).unwrap();
        assert_eq!(p, FolderPolicy::SizeOrNewer);
        assert_eq!(FolderPolicy::default(), FolderPolicy::Overwrite);
    }

    #[test]
    fn local_part_belongs_to_one_transfer() {
        let state = SftpState::default();
        state.parts.lock().unwrap().insert(
            "a".into(),
            Part::Local {
                target: "target".into(),
                path: "part".into(),
                src_mtime: Some(2),
                src_size: Some(4),
            },
        );
        assert!(find_part(&state, "b", false, |_| true).is_none());
        assert!(find_part(&state, "a", false, |_| true).is_some());
    }

    #[test]
    fn parts_are_kept_only_when_resumable() {
        let part = |src_mtime, src_size| Part::Remote {
            conn_id: "c".into(),
            target: "/a".into(),
            path: "/a".into(),
            src_mtime,
            src_size,
            old_size: None,
        };
        let known = part(Some(1), Some(2));
        let lost = crate::err!("err.ftp.connectionLost", error = "reset");
        for kept in [PAUSED, FTP_CLOSED, FTP_TIMEOUT, lost.as_str()] {
            assert!(keep_part(kept, &known), "{kept}");
        }
        let refused = crate::err!("err.ftp.error", error = "550");
        for dropped in [CANCELLED, refused.as_str(), "err.ftp.resumeMismatch"] {
            assert!(!keep_part(dropped, &known), "{dropped}");
        }
        // Without the source's size, resuming could not tell a changed or complete file apart; the size alone
        // (no MDTM) is enough.
        assert!(keep_part(PAUSED, &part(None, Some(2))));
        // Quitting: a truncated file under the real name, or one overwritten in place, is not left for a restore.
        let at = |path: &str| {
            let mut part = part(Some(1), Some(2));
            if let Part::Remote { path: p, .. } = &mut part {
                *p = path.into();
            }
            part
        };
        assert!(keep_part(QUIT, &at("/.a.xaxa-1.part")));
        assert!(!keep_part(QUIT, &at("/a")) && !keep_part(QUIT, &at("")));
        assert!(!keep_part(PAUSED, &part(Some(1), None)));
    }

    #[test]
    fn chmod_command_and_unsupported_errors() {
        assert_eq!(chmod_command("/a b", 0o755).unwrap(), "CHMOD 755 /a b");
        assert_eq!(chmod_command("/x", 0o4755).unwrap(), "CHMOD 4755 /x");
        assert_eq!(chmod_command("/x", 0o7).unwrap(), "CHMOD 007 /x");
        assert_eq!(
            chmod_command("/a\r\nDELE /b", 0o644).unwrap_err(),
            "err.fs.invalidPath"
        );
        assert!(chmod_command("/x", 0o10000).is_err());
        for code in [500, 501, 502, 504, 202] {
            let e = FtpError::UnexpectedResponse(suppaftp::types::Response::new(
                Status::from(code),
                Vec::new(),
            ));
            assert_eq!(chmod_err(e), "err.ftp.chmodUnsupported", "{code}");
        }
        let denied = FtpError::UnexpectedResponse(suppaftp::types::Response::new(
            Status::from(550),
            Vec::new(),
        ));
        assert!(chmod_err(denied).starts_with("err.ftp.unavailable|"));
    }

    /// Every reply gets a key of its own, but the helpers that steer a transfer answer as they did when 421 was
    /// FTP_CLOSED and every other reply `err.ftp.error`: refused files are skipped, a closing server ends the session.
    #[test]
    fn reply_keys_keep_transfer_decisions() {
        let reply = |code: u32, body: &str| {
            ftp_err(FtpError::UnexpectedResponse(
                suppaftp::types::Response::new(Status::from(code), body.as_bytes().to_vec()),
            ))
        };
        let known = Part::Remote {
            conn_id: "c".into(),
            target: "/a".into(),
            path: "/a".into(),
            src_mtime: Some(1),
            src_size: Some(2),
            old_size: None,
        };
        for (code, text, key) in [
            (421, "Service closing", FTP_CLOSED_BY_SERVER),
            (425, "Can't open data connection.", "err.ftp.dataFailed"),
            (426, "Transfer aborted.", "err.ftp.dataFailed"),
            (450, "File busy.", "err.ftp.busy"),
            (451, "Local error in processing.", "err.ftp.serverError"),
            (452, "Insufficient storage space.", "err.ftp.noSpace"),
            (
                530,
                "Please login with USER and PASS.",
                "err.ftp.notLoggedIn",
            ),
            (550, "Permission denied.", "err.ftp.denied"),
            (550, "Delete operation NOT ALLOWED.", "err.ftp.denied"),
            (550, "Forbidden filename", "err.ftp.denied"),
            (550, "No such file or directory.", "err.ftp.unavailable"),
            (552, "Disk quota exceeded.", "err.ftp.quota"),
            (553, "Could not create file.", "err.ftp.nameRefused"),
            (554, "Invalid REST parameter.", "err.ftp.cannotResume"),
            (500, "Unknown command.", "err.ftp.error"),
            (501, "Syntax error.", "err.ftp.error"),
            (502, "Command not implemented.", "err.ftp.error"),
            (551, "Page type unknown.", "err.ftp.error"),
        ] {
            let e = reply(code, &format!("{code} {text}"));
            let (k, params) = e.split_once('|').unwrap();
            assert_eq!(k, key, "{e}");
            let params: serde_json::Value = serde_json::from_str(params).unwrap();
            assert_eq!(params["code"], code.to_string(), "{e}");
            if key == "err.ftp.error" {
                assert!(params["error"].as_str().unwrap().contains(text), "{e}");
            } else {
                assert_eq!(params["reply"], format!("{code} {text}"), "{e}");
            }
            let closing = code == 421;
            assert_eq!(refused(&e), !closing, "{e}");
            // Only a refusal of this one file lets a folder upload go on.
            assert_eq!(file_refused(&e), matches!(code, 450 | 550 | 553), "{e}");
            assert_eq!(ends_session(&e), closing, "{e}");
            assert_eq!(server_closed(&e), closing, "{e}");
            assert_eq!(
                keep_part(&e, &known),
                closing || matches!(code, 425 | 426),
                "{e}"
            );
        }
        // The old keys answer as before.
        let old = crate::err!("err.ftp.error", error = "550");
        assert!(refused(&old) && !ends_session(&old) && !server_closed(&old));
        assert!(!refused(FTP_CLOSED) && ends_session(FTP_CLOSED) && server_closed(FTP_CLOSED));
        for other in [
            FTP_TIMEOUT,
            CANCELLED,
            PAUSED,
            "err.ftp.skipped|{}",
            "err.fs.diskFull|{}",
        ] {
            assert!(!refused(other), "{other}");
        }
        // A multiline reply loses the code of every line; a reply without text keeps the status code.
        let e = reply(550, "550-Cannot open file:\r\n550 Permission denied");
        assert_eq!(
            e,
            r#"err.ftp.denied|{"code":"550","reply":"550 Cannot open file: Permission denied"}"#
        );
        assert_eq!(
            reply(553, ""),
            r#"err.ftp.nameRefused|{"code":"553","reply":"553"}"#
        );
        assert_eq!(
            reply(553, "553"),
            r#"err.ftp.nameRefused|{"code":"553","reply":"553"}"#
        );
        // Text lines that start with digits keep them; only the reply's own code is a prefix.
        let e = reply(
            451,
            "451-Upload failed:\r\n2024-01-01 12:00 disk error\r\n4510 bytes written\r\n451 Try again",
        );
        assert_eq!(
            e,
            r#"err.ftp.serverError|{"code":"451","reply":"451 Upload failed: 2024-01-01 12:00 disk error 4510 bytes written Try again"}"#
        );
        // A body without a code takes the status code and stays whole.
        let e = reply(550, "2024 is not a file");
        assert_eq!(
            e,
            r#"err.ftp.unavailable|{"code":"550","reply":"550 2024 is not a file"}"#
        );
        assert_eq!(
            with_leftover(&reply(553, "No."), "err.ftp.denied|{}"),
            r#"err.ftp.nameRefused|{"code":"553","leftover":"err.ftp.denied|{}","reply":"553 No."}"#
        );
        // Not a reply: unchanged.
        assert_eq!(ftp_err(FtpError::DataConnectionAlreadyOpen), FTP_CLOSED);
    }

    /// An `originalMoved` failure caused by a lost session still classifies as session-ending and keeps the backup
    /// path plus the underlying reason; an ordinary server refusal does not.
    #[test]
    fn original_moved_keeps_the_session_cause() {
        let backup = "/d/.xaxa-1.bak";
        for cause in [
            crate::err!("err.ftp.connectionLost", error = "reset"),
            FTP_CLOSED.into(),
            FTP_TIMEOUT.into(),
        ] {
            let e = crate::err!("err.ftp.originalMoved", path = backup, error = cause);
            assert!(ends_session(&e), "{e}");
            assert!(
                e.starts_with("err.ftp.originalMoved|") && e.contains(backup),
                "{e}"
            );
            assert_eq!(original_moved_cause(&e), Some(cause));
        }
        let refused = crate::err!(
            "err.ftp.originalMoved",
            path = backup,
            error = "err.ftp.error|{}"
        );
        assert!(!ends_session(&refused), "{refused}");
        assert_eq!(original_moved_cause("err.ftp.error|{}"), None);
    }

    #[test]
    fn folder_skips_report_relative_paths_and_reasons() {
        assert_eq!(skipped_result(&[], "/up"), Ok(()));
        let refused = r#"err.ftp.nameRefused|{"code":"553","reply":"553 Could not create file."}"#;
        let mut skipped = vec![
            ("/up/sub/dir/file.php".to_string(), refused.to_string()),
            ("/up/a.txt".to_string(), "err.ftp.busy|{}".to_string()),
        ];
        skipped.extend((0..600).map(|i| (format!("/up/n{i}"), "err.ftp.error|{}".to_string())));
        let e = skipped_result(&skipped, "/up/").unwrap_err();
        let (key, params) = e.split_once('|').unwrap();
        assert_eq!(key, "err.ftp.skipped");
        let params: serde_json::Value = serde_json::from_str(params).unwrap();
        assert_eq!(params["count"], "602");
        assert_eq!(params["names"], "file.php, a.txt, n0");
        let items: serde_json::Value =
            serde_json::from_str(params["items"].as_str().unwrap()).unwrap();
        assert_eq!(items.as_array().unwrap().len(), 500);
        assert_eq!(
            items[0],
            serde_json::json!({ "rel": "sub/dir/file.php", "error": refused })
        );
        assert_eq!(items[1]["rel"], "a.txt");
    }

    /// The server's 553 to STOR reaches the caller with its code and text, not as a generic FTP error.
    #[tokio::test]
    async fn refused_store_reports_the_server_reply() {
        let (addr, server) = fake_server(logged_in(|cmd| match cmd {
            "STOR /up/bad.php" => ("553 Could not create file.", vec![]),
            _ => ("500 unknown", vec![]),
        }))
        .await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
            .await
            .unwrap();
        let FtpStream::Plain(s) = &mut session.stream else {
            panic!("plain FTP");
        };
        let e = ftp_err(s.put_with_stream("/up/bad.php").await.err().unwrap());
        assert_eq!(
            e,
            r#"err.ftp.nameRefused|{"code":"553","reply":"553 Could not create file."}"#
        );
        assert!(refused(&e) && !ends_session(&e));
        drop(session);
        assert!(
            server
                .await
                .unwrap()
                .contains(&"STOR /up/bad.php".to_string())
        );
    }

    /// Binary reads (image preview) keep NUL bytes the text read rejects; a file over the cap is refused by SIZE
    /// before RETR.
    #[tokio::test]
    async fn read_bytes_keeps_binary_and_honors_the_cap() {
        let (addr, server) = fake_server(logged_in(|cmd| match cmd {
            "SIZE /img.png" => ("213 6", vec![]),
            "RETR /img.png" => ("150", vec!["PN\0G"]),
            "SIZE /big.png" => ("213 99999999", vec![]),
            _ => ("500 unknown", vec![]),
        }))
        .await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
            .await
            .unwrap();
        let FtpStream::Plain(s) = &mut session.stream else {
            panic!("plain FTP");
        };
        let (closed, _) = watch::channel(false);
        assert_eq!(
            read_bytes_from(s, &closed, "/img.png").await.unwrap(),
            b"PN\0G\r\n"
        );
        assert_eq!(
            read_text_from(s, &closed, "/img.png").await.unwrap_err(),
            "err.sftp.notText"
        );
        assert_eq!(
            read_bytes_from(s, &closed, "/big.png").await.unwrap_err(),
            "err.sftp.tooBig"
        );
        drop(session);
        assert!(!server.await.unwrap().contains(&"RETR /big.png".to_string()));
    }

    /// Runs a text save against a scripted server; `rnto_target` answers each RNTO onto `/d/a.txt` in turn.
    async fn save_text(
        store: &'static str,
        rnto_target: Vec<&'static str>,
    ) -> (CmdResult<()>, Vec<String>) {
        let rnto = StdMutex::new(rnto_target.into_iter());
        let (addr, server) = fake_server(logged_in(move |cmd| match cmd {
            "LIST -a /d" => (
                "150",
                vec!["-rw-r----- 1 deploy staff 3 Jan 01 12:00 a.txt"],
            ),
            c if c.starts_with("STOR ") => (store, vec![]),
            c if c.starts_with("SITE CHMOD 640 /d/.a.txt.xaxa-") => ("200 ok", vec![]),
            c if c.starts_with("RNFR ") => ("350 ready", vec![]),
            "RNTO /d/a.txt" => (rnto.lock().unwrap().next().unwrap_or("550 no"), vec![]),
            c if c.starts_with("RNTO /d/.a.txt.xaxa-") => ("250 ok", vec![]),
            c if c.starts_with("DELE ") => ("250 ok", vec![]),
            _ => ("500 unknown", vec![]),
        }))
        .await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
            .await
            .unwrap();
        let listing = session.listing.clone();
        let FtpStream::Plain(s) = &mut session.stream else {
            panic!("plain FTP");
        };
        let closed = watch::channel(false).0;
        let result = write_text_to(s, &listing, &closed, "/d/a.txt", b"new").await;
        drop(session);
        let seen = server.await.unwrap();
        // The commands after the listing, without the data connection setup.
        let tail = seen
            .into_iter()
            .skip_while(|c| !c.starts_with("LIST"))
            .skip(1)
            .filter(|c| !matches!(c.split(' ').next(), Some("TYPE" | "EPSV" | "PORT" | "MDTM")))
            .collect();
        (result, tail)
    }

    /// A text save never stores over the target: the temp file gets the target's mode and is renamed over it; a
    /// dropped data connection only loses the temp file.
    #[tokio::test]
    async fn text_save_goes_through_a_temp_file() {
        let (result, seen) = save_text("150", vec!["250 ok"]).await;
        result.unwrap();
        let names: Vec<_> = seen.iter().map(|c| c.split(' ').next().unwrap()).collect();
        assert_eq!(names, ["STOR", "SITE", "RNFR", "RNTO"], "{seen:?}");
        assert!(seen[0].starts_with("STOR /d/.a.txt.xaxa-") && seen[0].ends_with(".tmp"));
        assert_eq!(seen[3], "RNTO /d/a.txt");

        let (result, seen) =
            save_text("150|426 Connection closed; transfer aborted.", vec![]).await;
        assert!(result.is_err());
        assert!(!seen.iter().any(|c| c.ends_with(" /d/a.txt")), "{seen:?}");
        assert!(
            seen.last().unwrap().starts_with("DELE /d/.a.txt.xaxa-"),
            "{seen:?}"
        );
    }

    /// A server that will not rename over an existing file gets the target moved aside and back if the swap fails.
    #[tokio::test]
    async fn text_save_swaps_when_rename_over_is_refused() {
        let (result, seen) = save_text("150", vec!["550 exists", "250 ok"]).await;
        result.unwrap();
        let tail: Vec<_> = seen.iter().skip(2).map(String::as_str).collect();
        assert_eq!(tail[1], "RNTO /d/a.txt");
        assert_eq!(tail[2], "RNFR /d/a.txt");
        assert!(tail[3].starts_with("RNTO /d/.a.txt.xaxa-") && tail[3].ends_with(".bak"));
        assert_eq!(tail[5], "RNTO /d/a.txt");
        assert!(tail[6].starts_with("DELE /d/.a.txt.xaxa-") && tail[6].ends_with(".bak"));

        let (result, seen) = save_text("150", vec!["550 exists", "550 still", "250 ok"]).await;
        assert!(result.is_err());
        let backup = seen
            .iter()
            .rposition(|c| c.starts_with("RNFR /d/.a.txt.xaxa-") && c.ends_with(".bak"));
        assert!(backup.is_some(), "the original is put back: {seen:?}");
        assert!(seen.last().unwrap().ends_with(".tmp"), "{seen:?}");

        // The original cannot be put back either: the error names where it is.
        let (result, _) = save_text("150", vec!["550 exists", "550 still", "550 no"]).await;
        let error = result.unwrap_err();
        assert!(
            error.starts_with("err.ftp.originalMoved|") && error.contains(".bak"),
            "{error}"
        );

        // The session closes during the swap: the failure still ends the session, keeps the backup path, and does
        // not try the restore on a dead control connection.
        let (result, seen) = save_text("150", vec!["550 exists", "421 closing"]).await;
        let error = result.unwrap_err();
        assert!(
            error.starts_with("err.ftp.originalMoved|")
                && error.contains(".bak")
                && error.contains(FTP_CLOSED_BY_SERVER),
            "{error}"
        );
        assert!(ends_session(&error), "{error}");
        assert!(
            !seen
                .iter()
                .any(|c| c.starts_with("RNFR /d/.a.txt.xaxa-") && c.ends_with(".bak")),
            "no restore attempt after the session closed: {seen:?}"
        );
    }

    /// Swaps an upload in on a server that refuses to rename over a file. The transfer is cancelled while the original
    /// is being moved aside; `rnto_target` answers the RNTO onto it after that, `aside` the one to the backup.
    async fn cancelled_swap(
        aside: &'static str,
        rnto_target: Vec<&'static str>,
    ) -> (CmdResult<()>, Vec<String>) {
        let closed = watch::channel(false).0;
        let cancel = closed.clone();
        let rnto = StdMutex::new(rnto_target.into_iter());
        let (addr, server) = fake_server(logged_in(move |cmd| match cmd {
            c if c.starts_with("RNFR ") => ("350 ready", vec![]),
            "RNTO /d/a" if !*cancel.borrow() => ("550 exists", vec![]),
            "RNTO /d/a" => (rnto.lock().unwrap().next().unwrap(), vec![]),
            c if c.starts_with("RNTO ") => {
                cancel.send_replace(true);
                (aside, vec![])
            }
            _ => ("250 ok", vec![]),
        }))
        .await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
            .await
            .unwrap();
        let FtpStream::Plain(s) = &mut session.stream else {
            panic!("plain FTP");
        };
        let result = rename_upload_over(s, &closed, "/d/tmp", "/d/a").await;
        drop(session);
        let seen = server.await.unwrap();
        (result, seen.into_iter().skip(4).collect())
    }

    /// Once the original has been moved aside, a cancel no longer interrupts the swap: it ends or is undone. If the
    /// connection drops in between, the error names the backup, which is not deleted.
    #[tokio::test]
    async fn a_cancel_never_leaves_the_original_moved_aside() {
        let (result, seen) = cancelled_swap("250 ok", vec!["250 ok"]).await;
        assert_eq!(result, Ok(()), "{seen:?}");
        assert_eq!(seen[5], "RNTO /d/a");
        assert!(seen[6].starts_with("DELE /d/.a.xaxa-") && seen[6].ends_with(".bak"));

        let (result, seen) = cancelled_swap("250 ok", vec!["550 no", "250 ok"]).await;
        assert!(result.unwrap_err().starts_with("err.ftp.unavailable"));
        assert!(seen[6].starts_with("RNFR /d/.a.xaxa-") && seen[6].ends_with(".bak"));
        assert_eq!(seen[7..], ["RNTO /d/a"]);

        for (aside, then) in [("", vec![]), ("250 ok", vec![""])] {
            let (result, seen) = cancelled_swap(aside, then).await;
            let error = result.unwrap_err();
            assert!(original_moved_cause(&error).is_some(), "{error}");
            assert!(error.contains("/d/.a.xaxa-") && error.contains(".bak"));
            assert!(!seen.iter().any(|c| c.starts_with("DELE")), "{seen:?}");
        }
    }

    /// Quitting between the two renames of a swap waits until it is complete, but not for ever.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_quit_waits_for_a_file_being_put_in_its_place() {
        let app = crate::term::testing::mock_app();
        app.manage(FtpState::default());
        app.manage(SftpState::default());
        for answers in [true, false] {
            let (reached, between) = std::sync::mpsc::channel();
            let (go, wait) = std::sync::mpsc::channel::<()>();
            let wait = StdMutex::new(wait);
            let complete = Arc::new(AtomicBool::new(false));
            let done = complete.clone();
            let renames = AtomicUsize::new(0);
            let (addr, _server) = fake_server(logged_in(move |cmd| match cmd {
                c if c.starts_with("RNFR ") => ("350 ready", vec![]),
                "RNTO /d/a" if renames.fetch_add(1, Ordering::Relaxed) == 0 => {
                    ("550 exists", vec![])
                }
                "RNTO /d/a" => {
                    reached.send(()).unwrap();
                    // Without block_in_place the runtime's timers stand still meanwhile.
                    let answer = tokio::task::block_in_place(|| {
                        wait.lock().unwrap().recv_timeout(OP_TIMEOUT * 2)
                    });
                    (answer.map_or("", |()| "250 ok"), vec![])
                }
                c => {
                    // The last step: the backup goes.
                    done.fetch_or(c.starts_with("DELE "), Ordering::Relaxed);
                    ("250 ok", vec![])
                }
            }))
            .await;
            let swap = tokio::spawn(async move {
                let params = test_params(addr, Protocol::Ftp, data_mode(false));
                let mut session = open_session(&params).await.unwrap();
                let FtpStream::Plain(s) = &mut session.stream else {
                    panic!("plain FTP");
                };
                let closed = watch::channel(false).0;
                rename_upload_over(s, &closed, "/d/tmp", "/d/a").await
            });
            between.recv_timeout(OP_TIMEOUT).unwrap();
            // Beside the silent server one that takes longer than a quit may wait.
            let slow = (!answers).then(|| Waiting::new(&UNFINISHED));
            let handle = app.handle().clone();
            let started = Instant::now();
            let quit = std::thread::spawn(move || FtpState::quit(&handle));
            std::thread::sleep(Duration::from_millis(300));
            let waits = !quit.is_finished();
            if answers {
                go.send(()).unwrap();
            }
            quit.join().unwrap();
            let complete = complete.load(Ordering::Relaxed);
            drop((go, slow));
            assert!(waits && complete == answers, "{waits} {complete}");
            assert!(started.elapsed() < OP_TIMEOUT * 2);
            assert_eq!(swap.await.unwrap().is_ok(), answers);
        }
    }

    /// A folder upload that fails on several sessions at once names every original that is not in its place.
    #[test]
    fn a_failed_upload_names_every_moved_original() {
        let files = Files::<()>::new(VecDeque::new(), Vec::new());
        files.fail(FTP_LOST.into());
        for backup in ["/d/.a.bak", "/d/.b.bak"] {
            files.fail(crate::err!(
                "err.ftp.originalMoved",
                path = backup,
                error = FTP_LOST
            ));
        }
        files.fail(FTP_LOST.into());
        let error = files.failed.into_inner().unwrap().unwrap();
        assert!(error.contains("/d/.a.bak, /d/.b.bak"), "{error}");
        assert!(ends_session(&error));
    }

    /// A folder upload skips the file the server refuses, uploads the rest and reports it with its reason; a single
    /// refused file fails with the reply's key.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a display (DISPLAY): cargo test --lib refused_upload -- --ignored"]
    async fn refused_upload_skips_the_file_and_goes_on() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("site");
        std::fs::create_dir_all(root.join("sub/dir")).unwrap();
        for f in ["a.txt", "sub/dir/file.php", "sub/c.txt"] {
            std::fs::write(root.join(f), b"").unwrap();
        }
        // A link is not uploaded but reported, so a move keeps the source folder.
        std::os::unix::fs::symlink(root.join("a.txt"), root.join("link")).unwrap();
        let (addr, server) = fake_server(logged_in(|cmd| match cmd {
            "PWD" => ("257 \"/\"", vec![]),
            "CWD /up" => ("550 No such directory.", vec![]),
            c if c.starts_with("MKD ") => ("257 created", vec![]),
            "STOR /up/sub/dir/file.php" | "STOR /single.php" => {
                ("553 Could not create file.", vec![])
            }
            c if c.starts_with("STOR ") => ("150", vec![]),
            _ => ("500 unknown", vec![]),
        }))
        .await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
            .await
            .unwrap();
        let app = bench::app();
        let prog = Progress::new(app, "refused-upload");
        let partial = StdMutex::new(None);
        let resume = Resume {
            on: false,
            conn_id: "c",
            partial: &partial,
            rest: &StdMutex::default(),
        };
        let closed = watch::channel(false).0;
        let listing = session.listing.clone();
        let FtpStream::Plain(s) = &mut session.stream else {
            panic!("plain FTP");
        };
        let folder = upload(
            s,
            &listing,
            &closed,
            &prog,
            &resume,
            &root,
            "/up",
            FolderPolicy::Overwrite,
            None,
        )
        .await;
        let single = upload(
            s,
            &listing,
            &closed,
            &prog,
            &resume,
            &root.join("a.txt"),
            "/single.php",
            FolderPolicy::Overwrite,
            None,
        )
        .await;
        drop(session);
        let seen = server.await.unwrap();

        let e = folder.unwrap_err();
        let (key, params) = e.split_once('|').unwrap();
        assert_eq!(key, "err.ftp.skipped", "{e}");
        let params: serde_json::Value = serde_json::from_str(params).unwrap();
        assert_eq!(params["count"], "2");
        assert_eq!(params["names"], "link, file.php");
        let items: serde_json::Value =
            serde_json::from_str(params["items"].as_str().unwrap()).unwrap();
        assert_eq!(
            items,
            serde_json::json!([
                { "rel": "link", "error": crate::sftp::SPECIAL_ENTRY },
                {
                    "rel": "sub/dir/file.php",
                    "error": r#"err.ftp.nameRefused|{"code":"553","reply":"553 Could not create file."}"#,
                },
            ])
        );
        assert!(!seen.iter().any(|c| c.contains("link")), "{seen:?}");
        for stored in [
            "STOR /up/a.txt",
            "STOR /up/sub/c.txt",
            "STOR /up/sub/dir/file.php",
        ] {
            assert!(seen.iter().any(|c| c == stored), "{stored}: {seen:?}");
        }
        assert!(!seen.iter().any(|c| c.starts_with("DELE ")), "{seen:?}");
        assert_eq!(
            single,
            Err(
                r#"err.ftp.nameRefused|{"code":"553","reply":"553 Could not create file."}"#.into()
            )
        );
    }

    /// A full server (452 after the data) stops a folder upload: the other files would fail the same way. An existing
    /// file was uploaded under a temp name, so the target is intact and only the temp part belongs to the job; a file
    /// the upload created is left to the job too.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a display (DISPLAY): cargo test --lib refused_upload -- --ignored"]
    async fn refused_upload_stops_when_the_server_is_full() {
        const NO_SPACE: &str =
            r#"err.ftp.noSpace|{"code":"452","reply":"452 Insufficient storage space."}"#;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("site");
        std::fs::create_dir_all(&root).unwrap();
        for f in ["a.txt", "b.txt"] {
            std::fs::write(root.join(f), b"").unwrap();
        }
        let (addr, server) = fake_server(logged_in(|cmd| match cmd {
            "PWD" => ("257 \"/\"", vec![]),
            "CWD /up" | "CWD /" => ("250 ok", vec![]),
            "CWD /new" => ("550 No such directory.", vec![]),
            "MKD /new" => ("257 created", vec![]),
            "LIST -a /up" => (
                "150",
                vec![
                    FILE_LINE,
                    "-rw-r--r--    1 alice users      12 Jan 15 10:30 b.txt",
                ],
            ),
            c if c.starts_with("STOR ") => ("150|452 Insufficient storage space.", vec![]),
            _ => ("500 unknown", vec![]),
        }))
        .await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
            .await
            .unwrap();
        let app = bench::app();
        let prog = Progress::new(app, "full-upload");
        let partial = StdMutex::new(None);
        let resume = Resume {
            on: false,
            conn_id: "c",
            partial: &partial,
            rest: &StdMutex::default(),
        };
        let closed = watch::channel(false).0;
        let listing = session.listing.clone();
        let FtpStream::Plain(s) = &mut session.stream else {
            panic!("plain FTP");
        };
        let mut upload_to = async |target: &str| {
            upload(
                s,
                &listing,
                &closed,
                &prog,
                &resume,
                &root,
                target,
                FolderPolicy::Overwrite,
                None,
            )
            .await
        };
        let existing = upload_to("/up").await;
        let existing_part = partial.lock().unwrap().take();
        let created = upload_to("/new").await;
        let created_part = partial.lock().unwrap().take();
        drop(session);
        let seen = server.await.unwrap();

        assert_eq!(existing, Err(NO_SPACE.into()));
        assert!(
            matches!(&existing_part, Some(Part::Remote { target, path, .. })
                if (target == "/up/a.txt" || target == "/up/b.txt")
                    && path.starts_with("/up/") && path.ends_with(".part")),
            "an existing file's temp copy is the job's to delete"
        );
        assert_eq!(created, Err(NO_SPACE.into()));
        assert!(
            matches!(&created_part, Some(Part::Remote { path, .. }) if path.starts_with("/new/")),
            "a created file goes to the job"
        );
        let stores: Vec<_> = seen.iter().filter(|c| c.starts_with("STOR ")).collect();
        assert_eq!(stores.len(), 2, "one file per upload: {seen:?}");
        assert!(stores[0].starts_with("STOR /up/") && stores[1].starts_with("STOR /new/"));
        assert!(
            !stores[0].contains("STOR /up/a.txt") && !stores[0].contains("STOR /up/b.txt"),
            "the existing target is never written directly: {seen:?}"
        );
        assert!(!seen.iter().any(|c| c.starts_with("DELE ")), "{seen:?}");
    }

    /// An existing regular file is uploaded under a temp name, gets the target's mode (before any content is
    /// appended, unless everyone may read the target) and is renamed over the target; a server that refuses to rename over an existing file gets the
    /// target moved aside and back.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a display (DISPLAY): cargo test --lib existing_file_upload -- --ignored"]
    async fn existing_file_upload_uses_a_temp_file_and_keeps_mode() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("local.bin");
        std::fs::write(&local, b"new").unwrap();
        for (swap, private) in [(false, true), (true, true), (false, false), (true, false)] {
            let old = if private {
                "-rw-------    1 alice users      3 Jan 15 10:30 old.txt"
            } else {
                "-rw-r--r--    1 alice users      3 Jan 15 10:30 old.txt"
            };
            let mode = if private { "600" } else { "644" };
            let rnto_calls = Arc::new(AtomicUsize::new(0));
            let rnto = rnto_calls.clone();
            let (addr, server) = fake_server(logged_in(move |cmd| match cmd {
                "SIZE /old.txt" => ("213 3", vec![]),
                "LIST -a /" => ("150", vec![old]),
                c if c.starts_with(&format!("SITE CHMOD {mode} /.old.txt.xaxa-")) => {
                    ("200 ok", vec![])
                }
                c if c.starts_with("STOR /.old.txt.xaxa-") => ("150", vec![]),
                c if c.starts_with("APPE /.old.txt.xaxa-") => ("150", vec![]),
                c if c.starts_with("RNFR /.old.txt.xaxa-") || c == "RNFR /old.txt" => {
                    ("350 ready", vec![])
                }
                "RNTO /old.txt" if swap && rnto.fetch_add(1, Ordering::SeqCst) == 0 => {
                    ("550 exists", vec![])
                }
                "RNTO /old.txt" => ("250 ok", vec![]),
                c if c.starts_with("RNTO /.old.txt.xaxa-") => ("250 ok", vec![]),
                c if c.starts_with("DELE /.old.txt.xaxa-") => ("250 ok", vec![]),
                _ => ("500 unknown", vec![]),
            }))
            .await;
            let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
                .await
                .unwrap();
            let prog = Progress::new(bench::app(), "temp-upload");
            let partial = StdMutex::new(None);
            let resume = Resume {
                on: false,
                conn_id: "c",
                partial: &partial,
                rest: &StdMutex::default(),
            };
            let closed = watch::channel(false).0;
            let listing = session.listing.clone();
            let FtpStream::Plain(s) = &mut session.stream else {
                panic!("plain FTP");
            };
            let result = upload(
                s,
                &listing,
                &closed,
                &prog,
                &resume,
                &local,
                "/old.txt",
                FolderPolicy::Overwrite,
                None,
            )
            .await;
            drop(session);
            let seen = server.await.unwrap();
            assert_eq!(result, Ok(()), "{swap}: {seen:?}");
            assert!(partial.lock().unwrap().is_none());
            let store = seen
                .iter()
                .find(|c| c.starts_with("STOR "))
                .unwrap_or_else(|| panic!("{swap}: {seen:?}"));
            let temp = store.strip_prefix("STOR ").unwrap();
            assert!(
                temp.starts_with("/.old.txt.xaxa-") && temp.ends_with(".part"),
                "{swap}: {seen:?}"
            );
            assert!(
                !seen.iter().any(|c| c == "STOR /old.txt"),
                "{swap}: {seen:?}"
            );
            let chmod = seen
                .iter()
                .position(|c| c == &format!("SITE CHMOD {mode} {temp}"));
            let append = seen.iter().position(|c| c == &format!("APPE {temp}"));
            let ren = seen.iter().position(|c| c == &format!("RNFR {temp}"));
            assert!(chmod.is_some() && chmod < ren, "{swap}: {seen:?}");
            if private {
                assert!(
                    append.is_some() && chmod < append && append < ren,
                    "mode is set before content, rename last: {swap}: {seen:?}"
                );
            } else {
                // Everyone may read the target: its copy is sent at once.
                assert_eq!(append, None, "{swap}: {seen:?}");
            }
            assert!(
                seen.iter().any(|c| c == "RNTO /old.txt"),
                "{swap}: {seen:?}"
            );
            if swap {
                let backup = seen
                    .iter()
                    .find(|c| c.starts_with("RNTO /.old.txt.xaxa-") && c.ends_with(".bak"))
                    .unwrap_or_else(|| panic!("{seen:?}"));
                let backup = backup.strip_prefix("RNTO ").unwrap();
                assert!(seen.iter().any(|c| c == "RNFR /old.txt"), "{seen:?}");
                assert!(seen.iter().any(|c| c == &format!("DELE {backup}")));
            }
        }
    }

    /// A server that refuses SITE CHMOD (before any content is written) gets the temp removed and the existing file
    /// overwritten in place, so its mode is not widened.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a display (DISPLAY): cargo test --lib existing_upload_without_chmod -- --ignored"]
    async fn existing_upload_falls_back_to_in_place_without_chmod() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("local.bin");
        std::fs::write(&local, b"new").unwrap();
        let old = "-rw-r--r--    1 alice users      3 Jan 15 10:30 old.txt";
        let (addr, server) = fake_server(logged_in(move |cmd| match cmd {
            "SIZE /old.txt" => ("213 3", vec![]),
            "LIST -a /" => ("150", vec![old]),
            c if c.starts_with("SITE CHMOD ") => ("500 unsupported", vec![]),
            c if c.starts_with("STOR /.old.txt.xaxa-") || c == "STOR /old.txt" => ("150", vec![]),
            c if c.starts_with("DELE /.old.txt.xaxa-") => ("250 ok", vec![]),
            _ => ("500 unknown", vec![]),
        }))
        .await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
            .await
            .unwrap();
        let prog = Progress::new(bench::app(), "fallback-upload");
        let partial = StdMutex::new(None);
        let resume = Resume {
            on: false,
            conn_id: "c",
            partial: &partial,
            rest: &StdMutex::default(),
        };
        let closed = watch::channel(false).0;
        let listing = session.listing.clone();
        let FtpStream::Plain(s) = &mut session.stream else {
            panic!("plain FTP");
        };
        let result = upload(
            s,
            &listing,
            &closed,
            &prog,
            &resume,
            &local,
            "/old.txt",
            FolderPolicy::Overwrite,
            None,
        )
        .await;
        // The next file does not ask again.
        let second = upload(
            s,
            &listing,
            &closed,
            &prog,
            &resume,
            &local,
            "/old.txt",
            FolderPolicy::Overwrite,
            None,
        )
        .await;
        drop(session);
        let seen = server.await.unwrap();
        assert_eq!((result, second), (Ok(()), Ok(())), "{seen:?}");
        assert!(partial.lock().unwrap().is_none());
        let stores: Vec<_> = seen.iter().filter(|c| c.starts_with("STOR ")).collect();
        assert_eq!(stores.len(), 3, "{seen:?}");
        assert!(stores[0].starts_with("STOR /.old.txt.xaxa-"), "{seen:?}");
        assert_eq!(stores[1..], ["STOR /old.txt"; 2], "{seen:?}");
        let chmods = seen.iter().filter(|c| c.starts_with("SITE ")).count();
        assert_eq!(chmods, 1, "{seen:?}");
        assert!(
            seen.iter()
                .any(|c| c.starts_with("DELE /.old.txt.xaxa-") && c.ends_with(".part")),
            "{seen:?}"
        );
        assert!(!seen.iter().any(|c| c.starts_with("RNFR ")), "{seen:?}");
    }

    /// A server that refuses APPE after the temp was created and set to the target's mode gets the temp removed and
    /// the existing file overwritten in place.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a display (DISPLAY): cargo test --lib existing_upload_without_chmod -- --ignored"]
    async fn existing_upload_falls_back_when_appe_is_refused() {
        let (result, kept, seen) = upload_with_appe("502 APPE not implemented").await;
        assert_eq!(result, Ok(()), "{seen:?}");
        assert!(!kept);
        let stores: Vec<_> = seen.iter().filter(|c| c.starts_with("STOR ")).collect();
        assert_eq!(stores.len(), 2, "{seen:?}");
        assert!(stores[0].starts_with("STOR /.old.txt.xaxa-"), "{seen:?}");
        assert_eq!(stores[1], "STOR /old.txt", "{seen:?}");
        let deletes = seen
            .iter()
            .filter(|c| c.starts_with("DELE /.old.txt.xaxa-"))
            .count();
        assert_eq!(deletes, 1, "{seen:?}");
        assert!(!seen.iter().any(|c| c.starts_with("RNFR ")), "{seen:?}");
    }

    /// Without a data connection or space for the temp's content, the original is not touched and the temp is kept.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a display (DISPLAY): cargo test --lib existing_upload_keeps_the_original -- --ignored"]
    async fn existing_upload_keeps_the_original_without_a_data_connection() {
        for appe in ["425 no data connection", "522 use EPSV", "452 disk full"] {
            let (result, kept, seen) = upload_with_appe(appe).await;
            assert_eq!(reply_code(&result.unwrap_err()), appe[..3].parse().ok());
            assert!(kept);
            assert!(!seen.iter().any(|c| c == "STOR /old.txt"), "{seen:?}");
            assert!(!seen.iter().any(|c| c.starts_with("DELE ")), "{seen:?}");
        }
    }

    /// Uploads over /old.txt, whose temp copy's APPE gets `appe`; also tells whether the part is still recorded.
    #[cfg(target_os = "linux")]
    async fn upload_with_appe(appe: &'static str) -> (CmdResult<()>, bool, Vec<String>) {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("local.bin");
        std::fs::write(&local, b"new").unwrap();
        let old = "-rw-------    1 alice users      3 Jan 15 10:30 old.txt";
        let (addr, server) = fake_server(logged_in(move |cmd| match cmd {
            "SIZE /old.txt" => ("213 3", vec![]),
            "LIST -a /" => ("150", vec![old]),
            c if c.starts_with("SITE CHMOD 600 /.old.txt.xaxa-") => ("200 ok", vec![]),
            c if c.starts_with("STOR /.old.txt.xaxa-") || c == "STOR /old.txt" => ("150", vec![]),
            c if c.starts_with("APPE /.old.txt.xaxa-") => (appe, vec![]),
            c if c.starts_with("DELE /.old.txt.xaxa-") => ("250 ok", vec![]),
            _ => ("500 unknown", vec![]),
        }))
        .await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
            .await
            .unwrap();
        let prog = Progress::new(bench::app(), "appe-fallback-upload");
        let partial = StdMutex::new(None);
        let resume = Resume {
            on: false,
            conn_id: "c",
            partial: &partial,
            rest: &StdMutex::default(),
        };
        let closed = watch::channel(false).0;
        let listing = session.listing.clone();
        let FtpStream::Plain(s) = &mut session.stream else {
            panic!("plain FTP");
        };
        let result = upload(
            s,
            &listing,
            &closed,
            &prog,
            &resume,
            &local,
            "/old.txt",
            FolderPolicy::Overwrite,
            None,
        )
        .await;
        drop(session);
        let seen = server.await.unwrap();
        let kept = partial.lock().unwrap().is_some();
        (result, kept, seen)
    }

    /// A target whose mode is unknown (e.g. MLSD without unix.mode) is overwritten in place, never renamed over with
    /// server-default permissions; a kept temp part is not resumed as atomic either.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a display (DISPLAY): cargo test --lib existing_upload_without_known -- --ignored"]
    async fn existing_upload_without_known_perms_stays_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("local.bin");
        std::fs::write(&local, b"new").unwrap();
        let mtime = local_mtime(&std::fs::metadata(&local).unwrap()).unwrap();
        let mlsd = "type=file;size=3;modify=20240115103000; old.txt";
        let (addr, server) = fake_server(logged_in(move |cmd| match cmd {
            "SIZE /old.txt" => ("213 3", vec![]),
            "MLSD /" => ("150", vec![mlsd]),
            "DELE /.old.txt.xaxa-1.part" => ("250 ok", vec![]),
            "STOR /old.txt" => ("150", vec![]),
            _ => ("500 unknown", vec![]),
        }))
        .await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
            .await
            .unwrap();
        session.listing.lock().unwrap().command = ListCommand::Mlsd;
        let app = bench::app();
        let prog = Progress::new(app, "unknown-perms-upload");
        // Its own: uploads of tests beside it to the same target drop the parts of "c".
        let part = serde_json::json!({ "Remote": {
            "conn_id": "unknown-perms", "target": "/old.txt", "path": "/.old.txt.xaxa-1.part",
            "src_mtime": mtime, "src_size": 3, "old_size": 3,
        } });
        app.state::<SftpState>()
            .parts
            .lock()
            .unwrap()
            .insert(prog.id.into(), serde_json::from_value(part).unwrap());
        let partial = StdMutex::new(None);
        let resume = Resume {
            on: true,
            conn_id: "unknown-perms",
            partial: &partial,
            rest: &StdMutex::default(),
        };
        let closed = watch::channel(false).0;
        let listing = session.listing.clone();
        let FtpStream::Plain(s) = &mut session.stream else {
            panic!("plain FTP");
        };
        let result = upload(
            s,
            &listing,
            &closed,
            &prog,
            &resume,
            &local,
            "/old.txt",
            FolderPolicy::Overwrite,
            None,
        )
        .await;
        drop(session);
        let seen = server.await.unwrap();
        assert_eq!(result, Ok(()), "{seen:?}");
        assert!(
            seen.iter().any(|c| c == "DELE /.old.txt.xaxa-1.part"),
            "the unifyable temp part is removed: {seen:?}"
        );
        assert!(seen.iter().any(|c| c == "STOR /old.txt"), "{seen:?}");
        assert!(
            !seen.iter().any(|c| c.starts_with("STOR /.old.txt.xaxa-")
                || c.starts_with("APPE ")
                || c.starts_with("RNFR ")),
            "{seen:?}"
        );
        assert!(partial.lock().unwrap().is_none());
    }

    /// An interrupted upload of an existing file never touches the target: the partial stays in its temp file.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a display (DISPLAY): cargo test --lib interrupted_upload -- --ignored"]
    async fn interrupted_upload_keeps_an_existing_target_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("empty.bin");
        std::fs::write(&local, b"").unwrap();
        for private in [true, false] {
            let old = if private {
                "-rw-------    1 alice users      5 Jan 15 10:30 old.txt"
            } else {
                "-rw-r--r--    1 alice users      5 Jan 15 10:30 old.txt"
            };
            let (addr, server) = fake_server(logged_in(move |cmd| match cmd {
                "SIZE /old.txt" => ("213 5", vec![]),
                "LIST -a /" => ("150", vec![old]),
                c if c.starts_with("STOR /.old.txt.xaxa-") && private => ("150", vec![]),
                c if c.starts_with("STOR /.old.txt.xaxa-") => {
                    ("150|426 Connection closed; transfer aborted.", vec![])
                }
                c if c.starts_with("SITE CHMOD 600 /.old.txt.xaxa-") => ("200 ok", vec![]),
                c if c.starts_with("APPE /.old.txt.xaxa-") => {
                    ("150|426 Connection closed; transfer aborted.", vec![])
                }
                _ => ("500 unknown", vec![]),
            }))
            .await;
            let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
                .await
                .unwrap();
            let prog = Progress::new(bench::app(), "interrupted-upload");
            let partial = StdMutex::new(None);
            let resume = Resume {
                on: false,
                conn_id: "c",
                partial: &partial,
                rest: &StdMutex::default(),
            };
            let closed = watch::channel(false).0;
            let listing = session.listing.clone();
            let FtpStream::Plain(s) = &mut session.stream else {
                panic!("plain FTP");
            };
            let result = upload(
                s,
                &listing,
                &closed,
                &prog,
                &resume,
                &local,
                "/old.txt",
                FolderPolicy::Overwrite,
                None,
            )
            .await;
            drop(session);
            let seen = server.await.unwrap();
            let error = result.unwrap_err();
            assert!(error.starts_with("err.ftp.dataFailed"), "{error}");
            assert!(
                !seen
                    .iter()
                    .any(|c| c == "STOR /old.txt" || c == "RNTO /old.txt" || c == "RNFR /old.txt"),
                "the existing target is never touched: {seen:?}"
            );
            assert!(
                seen.iter()
                    .any(|c| c.starts_with("STOR /.old.txt.xaxa-") && c.ends_with(".part")),
                "{seen:?}"
            );
            // Mode is set on the empty temp before APPE sends any content.
            let chmod = seen
                .iter()
                .position(|c| c.starts_with("SITE CHMOD 600 /.old.txt.xaxa-"));
            let append = seen
                .iter()
                .position(|c| c.starts_with("APPE /.old.txt.xaxa-"));
            assert!(
                !private || (chmod.is_some() && append.is_some_and(|a| chmod.unwrap() < a)),
                "{seen:?}"
            );
            let part = partial.lock().unwrap().take().unwrap();
            assert!(
                matches!(&part, Part::Remote { conn_id, target, path, src_size: Some(0), old_size: Some(5), .. }
                if conn_id == "c" && target == "/old.txt"
                    && path.starts_with("/.old.txt.xaxa-") && path.ends_with(".part")),
                "the kept part is the temp file of the existing target"
            );
        }
    }

    /// A resumed upload of an existing file continues its temp part with APPE and then renames it over the target.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a display (DISPLAY): cargo test --lib resumed_upload -- --ignored"]
    async fn resumed_upload_continues_its_temp_part() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("local.bin");
        std::fs::write(&local, b"hello").unwrap();
        let mtime = local_mtime(&std::fs::metadata(&local).unwrap()).unwrap();
        let old = "-rw-r--r--    1 alice users      3 Jan 15 10:30 old.txt";
        let sizes = Arc::new(AtomicUsize::new(0));
        let size_calls = sizes.clone();
        let (addr, server) = fake_server(logged_in(move |cmd| match cmd {
            "SIZE /old.txt" => ("213 3", vec![]),
            "SIZE /.old.txt.xaxa-1.part" => {
                if size_calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    ("213 2", vec![])
                } else {
                    ("213 5", vec![])
                }
            }
            "LIST -a /" => ("150", vec![old]),
            "APPE /.old.txt.xaxa-1.part" => ("150", vec![]),
            c if c.starts_with("SITE CHMOD 644 /.old.txt.xaxa-") => ("200 ok", vec![]),
            c if c.starts_with("RNFR /.old.txt.xaxa-") => ("350 ready", vec![]),
            "RNTO /old.txt" => ("250 ok", vec![]),
            _ => ("500 unknown", vec![]),
        }))
        .await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
            .await
            .unwrap();
        let app = bench::app();
        let prog = Progress::new(app, "resume-temp-upload");
        let part = serde_json::json!({ "Remote": {
            "conn_id": "c", "target": "/old.txt", "path": "/.old.txt.xaxa-1.part",
            "src_mtime": mtime, "src_size": 5, "old_size": 3,
        } });
        app.state::<SftpState>()
            .parts
            .lock()
            .unwrap()
            .insert(prog.id.into(), serde_json::from_value(part).unwrap());
        let partial = StdMutex::new(None);
        let resume = Resume {
            on: true,
            conn_id: "c",
            partial: &partial,
            rest: &StdMutex::default(),
        };
        let closed = watch::channel(false).0;
        let listing = session.listing.clone();
        let FtpStream::Plain(s) = &mut session.stream else {
            panic!("plain FTP");
        };
        let result = upload(
            s,
            &listing,
            &closed,
            &prog,
            &resume,
            &local,
            "/old.txt",
            FolderPolicy::Overwrite,
            None,
        )
        .await;
        drop(session);
        let seen = server.await.unwrap();
        assert_eq!(result, Ok(()), "{seen:?}");
        assert!(partial.lock().unwrap().is_none());
        assert!(
            seen.iter().any(|c| c == "APPE /.old.txt.xaxa-1.part")
                && !seen.iter().any(|c| c.starts_with("STOR ")),
            "{seen:?}"
        );
        let chmod = seen
            .iter()
            .position(|c| c == "SITE CHMOD 644 /.old.txt.xaxa-1.part");
        let append = seen.iter().position(|c| c == "APPE /.old.txt.xaxa-1.part");
        assert!(
            chmod.is_some() && append.is_some_and(|a| chmod.unwrap() < a),
            "the resumed temp is set to the target mode before APPE: {seen:?}"
        );
        assert!(seen.iter().any(|c| c == "RNTO /old.txt"), "{seen:?}");
        assert!(
            app.state::<SftpState>()
                .parts
                .lock()
                .unwrap()
                .get(&prog.id.to_string())
                .is_none()
        );
    }

    /// A failed upload over a file the server already had leaves the job nothing to delete (servers that store
    /// uploads under a temporary name still have the original); a file the upload created is the job's to delete.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a display (DISPLAY): cargo test --lib refused_upload -- --ignored"]
    async fn refused_upload_never_owns_an_existing_file() {
        const NO_SPACE: &str =
            r#"err.ftp.noSpace|{"code":"452","reply":"452 Insufficient storage space."}"#;
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("a.txt");
        std::fs::write(&local, b"hello").unwrap();
        let (addr, server) = fake_server(logged_in(|cmd| match cmd {
            "SIZE /old.txt" => ("213 12", vec![]),
            "SIZE /new.txt" => ("550 No such file.", vec![]),
            c if c.starts_with("STOR ") => ("150|452 Insufficient storage space.", vec![]),
            _ => ("500 unknown", vec![]),
        }))
        .await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
            .await
            .unwrap();
        let prog = Progress::new(bench::app(), "owned-upload");
        let partial = StdMutex::new(None);
        let resume = Resume {
            on: false,
            conn_id: "c",
            partial: &partial,
            rest: &StdMutex::default(),
        };
        let closed = watch::channel(false).0;
        let listing = session.listing.clone();
        let FtpStream::Plain(s) = &mut session.stream else {
            panic!("plain FTP");
        };
        let mut upload_to = async |target: &str| {
            let result = upload(
                s,
                &listing,
                &closed,
                &prog,
                &resume,
                &local,
                target,
                FolderPolicy::Overwrite,
                None,
            )
            .await;
            (result, partial.lock().unwrap().take())
        };
        let (existing, existing_part) = upload_to("/old.txt").await;
        let (created, created_part) = upload_to("/new.txt").await;
        drop(session);
        let seen = server.await.unwrap();

        assert_eq!(existing, Err(NO_SPACE.into()));
        assert!(
            matches!(&existing_part, Some(Part::Remote { target, path, .. }) if target == "/old.txt" && path.is_empty()),
            "a file the server had is never the job's to delete"
        );
        assert_eq!(created, Err(NO_SPACE.into()));
        assert!(
            matches!(&created_part, Some(Part::Remote { path, .. }) if path == "/new.txt"),
            "a created file goes to the job"
        );
        assert!(!seen.iter().any(|c| c.starts_with("DELE ")), "{seen:?}");
    }

    /// A resumed upload over an existing file: SIZE still reports the old file on servers that store uploads under a
    /// temporary name, so appending would put the new file's tail behind the old content. Only another size is the part.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a display (DISPLAY): cargo test --lib resumed_upload -- --ignored"]
    async fn resumed_upload_never_appends_to_the_old_file() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("app.zip");
        std::fs::write(&local, b"new file").unwrap();
        let mtime = local_mtime(&std::fs::metadata(&local).unwrap()).unwrap();
        for (old_size, command) in [(Some(5), "STOR"), (None, "STOR"), (Some(4), "APPE")] {
            let (addr, server) = fake_server(logged_in(|cmd| match cmd {
                "SIZE /app.zip" => ("213 5", vec![]),
                "STOR /app.zip" | "APPE /app.zip" => ("150", vec![]),
                _ => ("500 unknown", vec![]),
            }))
            .await;
            let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
                .await
                .unwrap();
            let prog = Progress::new(bench::app(), "resumed-upload");
            let part = serde_json::json!({ "Remote": {
                "conn_id": "resumed-upload-conn", "target": "/app.zip", "path": "",
                "src_mtime": mtime, "src_size": 8, "old_size": old_size,
            } });
            prog.app
                .state::<SftpState>()
                .parts
                .lock()
                .unwrap()
                .insert(prog.id.into(), serde_json::from_value(part).unwrap());
            let partial = StdMutex::new(None);
            let resume = Resume {
                on: true,
                conn_id: "resumed-upload-conn",
                partial: &partial,
                rest: &StdMutex::default(),
            };
            let closed = watch::channel(false).0;
            let listing = session.listing.clone();
            let FtpStream::Plain(s) = &mut session.stream else {
                panic!("plain FTP");
            };
            // The scripted server does not read the data: only the command matters.
            let _ = upload(
                s,
                &listing,
                &closed,
                &prog,
                &resume,
                &local,
                "/app.zip",
                FolderPolicy::Overwrite,
                None,
            )
            .await;
            drop(session);
            let seen = server.await.unwrap();
            let sent: Vec<_> = seen
                .iter()
                .filter(|c| c.starts_with("STOR ") || c.starts_with("APPE "))
                .collect();
            assert_eq!(sent, [&format!("{command} /app.zip")], "{old_size:?}");
        }
    }

    /// A folder at the target where the source has a file cannot be replaced: the file is reported, not counted as
    /// transferred (a move would delete the source folder with it).
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a display (DISPLAY): cargo test --lib folder_in_the_way -- --ignored"]
    async fn folder_in_the_way_of_a_file_is_reported() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("site");
        let (addr, _server) = fake_server(logged_in(|cmd| match cmd {
            "PWD" => ("257 \"/\"", vec![]),
            c if c.starts_with("CWD ") => ("250 ok", vec![]),
            "LIST -a /down" => ("150", vec!["-rw-r--r-- 1 alice users 5 Jan 15 10:30 data"]),
            "LIST -a /up" => ("150", vec!["drwxr-xr-x 2 alice users 5 Jan 15 10:30 data"]),
            _ => ("500 unknown", vec![]),
        }))
        .await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
            .await
            .unwrap();
        let prog = Progress::new(bench::app(), "folder-in-the-way");
        let (planned, plans) = std::sync::mpsc::channel();
        tauri::Listener::listen_any(bench::app(), "transfer-scan", move |e| {
            let e: serde_json::Value = serde_json::from_str(e.payload()).unwrap();
            if e["transferId"] == "folder-in-the-way" && e["paths"].is_array() {
                let _ = planned.send((e["files"].as_u64(), e["skipped"].as_u64()));
            }
        });
        let partial = StdMutex::new(None);
        let resume = Resume {
            on: false,
            conn_id: "c",
            partial: &partial,
            rest: &StdMutex::default(),
        };
        let closed = watch::channel(false).0;
        let listing = session.listing.clone();
        let FtpStream::Plain(s) = &mut session.stream else {
            panic!("plain FTP");
        };
        for (policy, reported) in [(FolderPolicy::Overwrite, true), (FolderPolicy::Skip, false)] {
            std::fs::create_dir_all(root.join("data")).unwrap();
            let down = download(
                s, &listing, &closed, &prog, &resume, "/down", &root, policy, None,
            )
            .await;
            std::fs::remove_dir(root.join("data")).unwrap();
            std::fs::write(root.join("data"), b"bytes").unwrap();
            let up = upload(
                s, &listing, &closed, &prog, &resume, &root, "/up", policy, None,
            )
            .await;
            std::fs::remove_file(root.join("data")).unwrap();
            // What the rule left out is told once per run, for the transfer list
            let plan = if reported {
                (Some(1), None)
            } else {
                (Some(0), Some(1))
            };
            for _ in 0..2 {
                assert_eq!(plans.recv_timeout(Duration::from_secs(5)).unwrap(), plan);
            }
            for result in [down, up] {
                if reported {
                    let e = result.unwrap_err();
                    assert!(e.starts_with("err.ftp.skipped|"), "{e}");
                    assert!(e.contains("err.fs.targetIsDir"), "{e}");
                } else {
                    result.unwrap();
                }
            }
        }
    }

    /// A downloaded file gets the source's modification time, so the "newer" rule does not fetch it again.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a display (DISPLAY): cargo test --lib download_keeps -- --ignored"]
    async fn download_keeps_the_source_mtime() {
        const MTIME: i64 = 1_704_164_645;
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("f.txt");
        let (addr, _server) = fake_server(logged_in(|cmd| match cmd {
            "RETR /f.txt" => ("150", vec!["hello"]),
            _ => ("500 unknown", vec![]),
        }))
        .await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
            .await
            .unwrap();
        let prog = Progress::new(bench::app(), "mtime-download");
        let partial = StdMutex::new(None);
        let resume = Resume {
            on: false,
            conn_id: "c",
            partial: &partial,
            rest: &StdMutex::default(),
        };
        let closed = watch::channel(false).0;
        let FtpStream::Plain(s) = &mut session.stream else {
            panic!("plain FTP");
        };
        download_from(
            s,
            &closed,
            &prog,
            &resume,
            "/f.txt",
            &local,
            Some(7),
            Some(MTIME),
            None,
        )
        .await
        .unwrap();
        let meta = std::fs::metadata(&local).unwrap();
        assert_eq!(local_mtime(&meta), Some(MTIME));
    }

    /// A file the user just saw in its folder's listing is downloaded without asking whether it is a folder.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a display (DISPLAY): cargo test --lib listed_file -- --ignored"]
    async fn listed_file_downloads_without_a_folder_check() {
        let dir = tempfile::tempdir().unwrap();
        let (addr, server) = fake_server(logged_in(|cmd| match cmd {
            "LIST -a /" => ("150", vec!["-rw-r--r-- 1 a b 7 Jan 15 10:30 f.txt"]),
            "PWD" => ("257 \"/\"", vec![]),
            "SIZE /f.txt" => ("213 7", vec![]),
            "RETR /f.txt" => ("150", vec!["hello"]),
            _ => ("550 no", vec![]),
        }))
        .await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
            .await
            .unwrap();
        let prog = Progress::new(bench::app(), "listed-download");
        let partial = StdMutex::new(None);
        let resume = Resume {
            on: false,
            conn_id: "c",
            partial: &partial,
            rest: &StdMutex::default(),
        };
        let closed = watch::channel(false).0;
        let listing = session.listing.clone();
        let FtpStream::Plain(s) = &mut session.stream else {
            panic!("plain FTP");
        };
        // The first download lists the folder (for the mode), so the second one knows the file.
        for name in ["first", "second"] {
            download(
                s,
                &listing,
                &closed,
                &prog,
                &resume,
                "/f.txt",
                &dir.path().join(name),
                FolderPolicy::Overwrite,
                None,
            )
            .await
            .unwrap();
        }
        assert_eq!(
            std::fs::read(dir.path().join("second")).unwrap(),
            b"hello\r\n"
        );
        drop(session);
        let seen = server.await.unwrap();
        let count = |cmd: &str| seen.iter().filter(|c| c.starts_with(cmd)).count();
        assert_eq!((count("RETR"), count("CWD")), (2, 1), "{seen:?}");
    }

    /// A downloaded file gets the source's permission bits, so private and executable files keep their mode.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a display (DISPLAY): cargo test --lib download_keeps_the_source_permissions -- --ignored"]
    async fn download_keeps_the_source_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("f.sh");
        let line = "-rwxr-x---    1 alice users      5 Jan 15 10:30 f.sh";
        let (addr, _server) = fake_server(logged_in(move |cmd| match cmd {
            "PWD" => ("257 \"/\"", vec![]),
            "CWD /f.sh" => ("550 Not a directory.", vec![]),
            "SIZE /f.sh" => ("213 5", vec![]),
            "LIST -a /" => ("150", vec![line]),
            "RETR /f.sh" => ("150", vec!["hel"]),
            _ => ("500 unknown", vec![]),
        }))
        .await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
            .await
            .unwrap();
        let prog = Progress::new(bench::app(), "perm-download");
        let partial = StdMutex::new(None);
        let resume = Resume {
            on: false,
            conn_id: "c",
            partial: &partial,
            rest: &StdMutex::default(),
        };
        let closed = watch::channel(false).0;
        let listing = session.listing.clone();
        let FtpStream::Plain(s) = &mut session.stream else {
            panic!("plain FTP");
        };
        download(
            s,
            &listing,
            &closed,
            &prog,
            &resume,
            "/f.sh",
            &local,
            FolderPolicy::Overwrite,
            None,
        )
        .await
        .unwrap();
        let mode = std::fs::metadata(&local).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o750);
    }

    /// A download cut short (fewer bytes than SIZE, still 226) fails as a data connection failure and keeps its
    /// part; one resumed on a server without MDTM continues it with REST, matched by the size alone.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a display (DISPLAY): cargo test --lib download_checks -- --ignored"]
    async fn download_checks_the_size_and_resumes_without_mdtm() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("f.txt");
        let (addr, server) = fake_server(logged_in(|cmd| match cmd {
            "RETR /short.txt" => ("150", vec!["hel"]),
            "REST 5" => ("350 ok", vec![]),
            "RETR /f.txt" => ("150", vec![""]),
            "RETR /app.log" => ("150", vec!["grown"]),
            _ => ("500 unknown", vec![]),
        }))
        .await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
            .await
            .unwrap();
        let app = bench::app();
        let prog = Progress::new(app, "size-check-download");
        let partial = StdMutex::new(None);
        let closed = watch::channel(false).0;
        let FtpStream::Plain(s) = &mut session.stream else {
            panic!("plain FTP");
        };
        let resume = Resume {
            on: false,
            conn_id: "c",
            partial: &partial,
            rest: &StdMutex::default(),
        };
        let short = download_from(
            s,
            &closed,
            &prog,
            &resume,
            "/short.txt",
            &local,
            Some(7),
            None,
            None,
        )
        .await;
        assert_eq!(
            short,
            Err(crate::err!("err.ftp.dataFailed", reply = "5 / 7 B"))
        );
        assert!(!local.exists());
        // Kept for resuming (no MDTM: the size identifies the source)
        let part = partial.lock().unwrap().take().unwrap();
        assert!(keep_part(short.as_ref().unwrap_err(), &part));
        let Part::Local {
            path, src_mtime, ..
        } = &part
        else {
            panic!("local part");
        };
        assert_eq!(*src_mtime, None);
        assert_eq!(std::fs::read(path).unwrap(), b"hel\r\n");
        let st = app.state::<SftpState>();
        st.parts
            .lock()
            .unwrap()
            .insert("size-check-download".into(), part);

        let resume = Resume { on: true, ..resume };
        download_from(
            s,
            &closed,
            &prog,
            &resume,
            "/f.txt",
            &local,
            Some(7),
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(&local).unwrap(), b"hel\r\n\r\n");
        assert!(!st.parts.lock().unwrap().contains_key("size-check-download"));
        // More than the listed size (a log still growing, a wrong listing) is a complete download
        let resume = Resume {
            on: false,
            ..resume
        };
        let log = dir.path().join("app.log");
        download_from(
            s,
            &closed,
            &prog,
            &resume,
            "/app.log",
            &log,
            Some(3),
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(&log).unwrap(), b"grown\r\n");
        drop(session);
        let seen = server.await.unwrap();
        assert!(seen.iter().any(|c| c == "REST 5"), "{seen:?}");
    }

    /// A download whose size the server does not report cannot be paused (the part could not be resumed).
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "needs a display (DISPLAY): cargo test --lib unsized -- --ignored"]
    fn unsized_download_refuses_pause() {
        let state = bench::app().state::<FtpState>();
        state.unresumable.lock().unwrap().insert("unsized".into());
        assert_eq!(
            ftp_transfer_pause(state.clone(), "unsized".into()),
            Err("err.ftp.cannotPause".into())
        );
        state.unresumable.lock().unwrap().remove("unsized");
        assert_eq!(ftp_transfer_pause(state, "unsized".into()), Ok(()));
    }

    /// Links in a folder download are followed: to a folder (walked as its own copy), to a file (sized with
    /// SIZE). One to a folder already walked or holding the download (a loop) or to nothing is skipped and reported.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a display (DISPLAY): cargo test --lib folder_download_follows -- --ignored"]
    async fn folder_download_follows_links() {
        const DIR_LINES: [&str; 2] = [
            "-rw-r--r--    1 alice users       7 Jan 15 10:30 a.txt",
            "lrwxrwxrwx    1 alice users      14 Jan 15 10:30 back -> ../public_html",
        ];
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("site");
        let cwd = Arc::new(StdMutex::new("/"));
        let at = cwd.clone();
        let (addr, server) = fake_server(logged_in(move |cmd| {
            let mut cwd = at.lock().unwrap();
            let moved = |to| ("250 ok", to);
            let (reply, to) = match cmd {
                "PWD" => {
                    return match *cwd {
                        "/site" => ("257 \"/site\"", vec![]),
                        "/site/public_html" => ("257 \"/site/public_html\"", vec![]),
                        _ => ("257 \"/\"", vec![]),
                    };
                }
                "CWD /" | "CWD /site/up" => moved("/"),
                "CWD /site" | "CWD /site/loop" => moved("/site"),
                "CWD /site/www"
                | "CWD /site/public_html"
                | "CWD /site/public_html/back"
                | "CWD /site/www/back" => moved("/site/public_html"),
                c if c.starts_with("CWD ") => ("550 Not a directory.", *cwd),
                "LIST -a /site" => {
                    return (
                        "150",
                        vec![
                            "drwxr-xr-x    2 alice users    4096 Jan 15 10:30 public_html",
                            "lrwxrwxrwx    1 alice users      11 Jan 15 10:30 www -> public_html",
                            "lrwxrwxrwx    1 alice users       1 Jan 15 10:30 loop -> .",
                            "lrwxrwxrwx    1 alice users       2 Jan 15 10:30 up -> ..",
                            "lrwxrwxrwx    1 alice users       9 Jan 15 10:30 index -> www/a.txt",
                            "lrwxrwxrwx    1 alice users       4 Jan 15 10:30 gone -> nope",
                        ],
                    );
                }
                "LIST -a /site/public_html" | "LIST -a /site/www" => {
                    return ("150", DIR_LINES.to_vec());
                }
                "SIZE /site/index" => return ("213 7", vec![]),
                "MDTM /site/index" => return ("213 20240102030405", vec![]),
                c if c.starts_with("RETR /site/") => return ("150", vec!["hello"]),
                _ => return ("550 unknown", vec![]),
            };
            *cwd = to;
            (reply, vec![])
        }))
        .await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
            .await
            .unwrap();
        let prog = Progress::new(bench::app(), "follow-links");
        let partial = StdMutex::new(None);
        let resume = Resume {
            on: false,
            conn_id: "c",
            partial: &partial,
            rest: &StdMutex::default(),
        };
        let closed = watch::channel(false).0;
        let listing = session.listing.clone();
        let FtpStream::Plain(s) = &mut session.stream else {
            panic!("plain FTP");
        };
        let result = download(
            s,
            &listing,
            &closed,
            &prog,
            &resume,
            "/site",
            &local,
            FolderPolicy::Overwrite,
            None,
        )
        .await;
        drop(session);
        let seen = server.await.unwrap();

        for f in ["public_html/a.txt", "www/a.txt", "index"] {
            assert_eq!(std::fs::read(local.join(f)).unwrap(), b"hello\r\n", "{f}");
        }
        assert!(!local.join("loop").exists() && !local.join("up").exists());
        let e = result.unwrap_err();
        let (key, params) = e.split_once('|').unwrap();
        assert_eq!(key, "err.ftp.skipped", "{e}");
        let params: serde_json::Value = serde_json::from_str(params).unwrap();
        let items: Vec<serde_json::Value> =
            serde_json::from_str(params["items"].as_str().unwrap()).unwrap();
        let mut rels: Vec<_> = items.iter().map(|i| i["rel"].as_str().unwrap()).collect();
        rels.sort_unstable();
        assert_eq!(
            rels,
            ["gone", "loop", "public_html/back", "up", "www/back"],
            "{seen:?}"
        );
        assert!(
            items
                .iter()
                .all(|i| i["error"] == crate::sftp::SPECIAL_ENTRY),
            "{items:?}"
        );
    }

    /// A folder file cut short is skipped (reported) and its part deleted: the next file would take its place for a
    /// resume and leave it behind in the user's folder.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a display (DISPLAY): cargo test --lib skipped_folder_file -- --ignored"]
    async fn skipped_folder_file_leaves_no_part() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("site");
        let cwd = Arc::new(StdMutex::new("/"));
        let at = cwd.clone();
        let (addr, server) = fake_server(logged_in(move |cmd| {
            let mut cwd = at.lock().unwrap();
            match cmd {
                "PWD" => (
                    if *cwd == "/site" {
                        "257 \"/site\""
                    } else {
                        "257 \"/\""
                    },
                    vec![],
                ),
                "CWD /site" => {
                    *cwd = "/site";
                    ("250 ok", vec![])
                }
                "CWD /" => {
                    *cwd = "/";
                    ("250 ok", vec![])
                }
                "LIST -a /site" => (
                    "150",
                    vec![
                        "-rw-r--r--    1 alice users       9 Jan 15 10:30 a.txt",
                        "-rw-r--r--    1 alice users       7 Jan 15 10:30 b.txt",
                    ],
                ),
                "RETR /site/a.txt" => ("150", vec!["cut"]),
                "RETR /site/b.txt" => ("150", vec!["hello"]),
                _ => ("550 unknown", vec![]),
            }
        }))
        .await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
            .await
            .unwrap();
        let prog = Progress::new(bench::app(), "skipped-part");
        let partial = StdMutex::new(None);
        let resume = Resume {
            on: false,
            conn_id: "c",
            partial: &partial,
            rest: &StdMutex::default(),
        };
        let closed = watch::channel(false).0;
        let listing = session.listing.clone();
        let FtpStream::Plain(s) = &mut session.stream else {
            panic!("plain FTP");
        };
        let result = download(
            s,
            &listing,
            &closed,
            &prog,
            &resume,
            "/site",
            &local,
            FolderPolicy::Overwrite,
            None,
        )
        .await;
        drop(session);
        let seen = server.await.unwrap();
        assert!(
            result.is_err_and(|e| e.starts_with("err.ftp.skipped")),
            "{seen:?}"
        );
        let mut names: Vec<_> = std::fs::read_dir(&local)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        assert_eq!(names, ["b.txt"]);
        assert!(partial.lock().unwrap().is_none());
    }

    #[test]
    fn folder_links_are_walked_once_and_only_when_resolved() {
        let mut followed = HashSet::from(["/site".to_owned()]);
        // PWD names the target: walked once
        assert!(follows("/data", "/site/data", "/site", &mut followed));
        assert!(!follows("/data", "/site/other", "/site", &mut followed));
        // The download's folder or one above it would loop
        assert!(!follows("/site", "/site/loop", "/site", &mut followed));
        assert!(!follows("/", "/site/up", "/site", &mut followed));
        // PWD repeats the link's own path (not resolved): `loop -> .` would go deeper forever
        assert!(!follows("/site/loop", "/site/loop", "/site", &mut followed));
        assert!(!follows(
            "/site/loop/loop",
            "/site/loop/loop",
            "/site",
            &mut followed
        ));
    }

    #[test]
    fn join_remote_paths() {
        assert_eq!(join_remote("/", "file.txt"), "/file.txt");
        assert_eq!(join_remote("/var/www", "index.html"), "/var/www/index.html");
        assert_eq!(
            join_remote("/var/www/", "index.html"),
            "/var/www/index.html"
        );
        assert_eq!(join_remote("", "rel.txt"), "rel.txt");
    }

    #[test]
    fn protected_remove_paths() {
        assert!(is_protected_remove_path(""));
        assert!(is_protected_remove_path("/"));
        assert!(is_protected_remove_path("///"));
        assert!(is_protected_remove_path("."));
        assert!(is_protected_remove_path(".."));
        assert!(is_protected_remove_path("/var/.."));
        assert!(is_protected_remove_path("/var/../etc"));
        assert!(is_protected_remove_path("/a\0b"));
        assert!(!is_protected_remove_path("/var/www"));
        assert!(!is_protected_remove_path("file.txt"));
    }

    #[test]
    fn validate_host_and_format_addr() {
        assert_eq!(
            validate_host("  ftp.example.com ").unwrap(),
            "ftp.example.com"
        );
        assert_eq!(validate_host("127.0.0.1").unwrap(), "127.0.0.1");
        assert_eq!(validate_host("::1").unwrap(), "::1");
        assert!(validate_host("").is_err());
        assert!(validate_host("   ").is_err());
        assert!(validate_host("bad host").is_err());
        assert!(validate_host("bad\nhost").is_err());
        assert!(validate_host(&"a".repeat(254)).is_err());

        assert_eq!(format_addr("ftp.example.com", 21), "ftp.example.com:21");
        assert_eq!(format_addr("127.0.0.1", 990), "127.0.0.1:990");
        assert_eq!(format_addr("::1", 21), "[::1]:21");
        assert_eq!(format_addr("[::1]", 21), "[::1]:21");
    }

    #[test]
    fn parse_posix_list_lines() {
        let lines = vec![
            "total 16".to_string(),
            "drwxr-xr-x    2 user group     4096 Jan 15 10:30 .".to_string(),
            "drwxr-xr-x    4 user group     4096 Jan 15 10:30 ..".to_string(),
            "-rw-r--r--    1 user group     1234 Jan 15 10:30 readme.txt".to_string(),
            "drwxr-x---    3 user group     4096 Feb 02  2024 Zebra".to_string(),
            "drwxr-xr-x    2 user group     4096 Mar 03 12:00 alpha".to_string(),
            "lrwxrwxrwx    1 user group       11 Apr 04 08:00 link -> readme.txt".to_string(),
            "-rw-rw-r--    1 user group      512 May 05 09:00 my report.pdf".to_string(),
        ];

        let entries = parse_list_output("/pub", &lines);
        assert_eq!(entries.len(), 5);

        // Folders first, then case-insensitive alphabetical order
        assert_eq!(entries[0].name, "alpha");
        assert_eq!(entries[0].kind, EntryKind::Dir);
        assert_eq!(entries[0].path, "/pub/alpha");
        assert_eq!(entries[0].perms, Some(0o755));

        assert_eq!(entries[1].name, "Zebra");
        assert_eq!(entries[1].kind, EntryKind::Dir);
        assert_eq!(entries[1].perms, Some(0o750));

        assert_eq!(entries[2].name, "link");
        assert_eq!(entries[2].kind, EntryKind::Symlink);
        assert_eq!(entries[2].path, "/pub/link");
        assert_eq!(entries[2].target.as_deref(), Some("readme.txt"));
        assert_eq!(entries[3].target, None);

        assert_eq!(entries[3].name, "my report.pdf");
        assert_eq!(entries[3].kind, EntryKind::File);
        assert_eq!(entries[3].size, 512);
        assert_eq!(entries[3].path, "/pub/my report.pdf");

        assert_eq!(entries[4].name, "readme.txt");
        assert_eq!(entries[4].kind, EntryKind::File);
        assert_eq!(entries[4].size, 1234);
        assert_eq!(entries[4].perms, Some(0o644));
    }

    #[test]
    fn parse_dos_list_lines() {
        let lines = vec![
            "10-19-20  03:19PM       <DIR>          pub".to_string(),
            "04-08-14  03:09PM                  403 readme.txt".to_string(),
            "04-08-14  03:09PM                 2048 my file.bin".to_string(),
        ];
        let entries = parse_list_output("/", &lines);
        assert_eq!(entries.len(), 3);

        assert_eq!(entries[0].name, "pub");
        assert_eq!(entries[0].kind, EntryKind::Dir);
        assert_eq!(entries[0].path, "/pub");
        assert_eq!(entries[0].perms, None);

        assert_eq!(entries[1].name, "my file.bin");
        assert_eq!(entries[1].kind, EntryKind::File);
        assert_eq!(entries[1].size, 2048);

        assert_eq!(entries[2].name, "readme.txt");
        assert_eq!(entries[2].kind, EntryKind::File);
        assert_eq!(entries[2].size, 403);
    }

    #[test]
    fn parse_mlsd_lines() {
        let e = parse_mlsd_line(
            "/pub",
            "type=file;size=12;modify=20240102030405.123;UNIX.mode=0640; .htaccess",
        )
        .unwrap();
        assert_eq!(
            (e.name.as_str(), e.path.as_str()),
            (".htaccess", "/pub/.htaccess")
        );
        assert_eq!(
            (e.kind, e.size, e.perms),
            (EntryKind::File, 12, Some(0o640))
        );
        assert_eq!(e.mtime, Some(1_704_164_645));
        let e = parse_mlsd_line("/", "Type=dir;Modify=20240102030405; my dir; x").unwrap();
        assert_eq!(
            (e.name.as_str(), e.kind, e.perms),
            ("my dir; x", EntryKind::Dir, None)
        );
        let link = parse_mlsd_line("/", "type=OS.unix=slink:/etc/x;size=6; ln").unwrap();
        assert_eq!(link.kind, EntryKind::Symlink);
        assert_eq!(
            parse_mlsd_line("/", "type=OS.unix=symlink; l")
                .unwrap()
                .kind,
            EntryKind::Symlink
        );
        assert_eq!(
            parse_mlsd_line("/", " bare").unwrap().kind,
            EntryKind::Other
        );
        assert_eq!(
            parse_mlsd_line("/", "type=link; l").unwrap().kind,
            EntryKind::Symlink
        );
        assert!(parse_mlsd_line("/", "type=cdir;modify=20240102030405; /pub").is_none());
        assert!(parse_mlsd_line("/", "type=pdir; ..").is_none());
        assert!(parse_mlsd_line("/", "no facts").is_none());
    }

    #[test]
    fn list_names_keep_leading_and_trailing_spaces() {
        let lines = [
            "-rw-r--r--    1 1000     1000            5 Dec 10 12:00  lead",
            "-rw-r--r--    1 1000     1000            5 Feb 02  2024 trail ",
            "-rw-r--r--    1 1000     1000            5 Feb 02  2024   both  ",
            "lrwxrwxrwx    1 1000     1000            1 Feb 02  2024  a b  -> x",
            "-rw-r--r-- 1 1000 1000 9 2024-01-01 00:00  iso ",
            "12-09-26  10:15PM       <DIR>          dos dir ",
            "12-09-26  10:15PM                  7 dos file",
        ];
        let got: Vec<_> = lines
            .iter()
            .map(|l| parse_list_line("/d", l).unwrap())
            .map(|e| (e.name, e.path, e.kind))
            .collect();
        let want = [
            (" lead", EntryKind::File),
            ("trail ", EntryKind::File),
            ("  both  ", EntryKind::File),
            (" a b ", EntryKind::Symlink),
            (" iso ", EntryKind::File),
            ("dos dir ", EntryKind::Dir),
            ("dos file", EntryKind::File),
        ];
        for ((name, path, kind), (want_name, want_kind)) in got.into_iter().zip(want) {
            assert_eq!((name.as_str(), kind), (want_name, want_kind));
            assert_eq!(path, format!("/d/{want_name}"));
        }
        // A year means midnight UTC of that day; a time means this year (or last, if it would be in the future).
        let year = parse_list_line("/d", lines[1]).unwrap().mtime;
        assert_eq!(year, Some(1_706_832_000));
        assert!(parse_list_line("/d", lines[0]).unwrap().mtime.is_some());
        // Sizes past 4 GiB stay exact.
        let big = "-rw-r--r-- 1 u g 5000000000 Feb 02  2024 big.iso";
        assert_eq!(parse_list_line("/d", big).unwrap().size, 5_000_000_000);
        let big = "12-09-26  10:15PM           5000000000 big.iso";
        assert_eq!(parse_list_line("/d", big).unwrap().size, 5_000_000_000);
        let big = "type=file;size=5000000000; big.iso";
        assert_eq!(parse_mlsd_line("/d", big).unwrap().size, 5_000_000_000);
    }

    #[test]
    fn list_lines_without_a_group_column_keep_the_whole_name() {
        for (line, name, size) in [
            (
                "-rw-r--r-- 1 ftp 1234 Jan 01 12:00 my file.txt",
                "my file.txt",
                1234,
            ),
            ("-rw-r--r-- 1 ftp 1234 Jan 01 12:00 notes", "notes", 1234),
            ("-rw-r--r-- 1 1000 77 Feb 02  2024 a b", "a b", 77),
            ("-rw-r--r-- ftp ftp 9 2024-01-01 00:00 x y", "x y", 9),
            (
                "-rw-r--r-- 1 deploy staff 5 Mar 3 2024 Jan 01 12:00",
                "Jan 01 12:00",
                5,
            ),
        ] {
            let entry = parse_list_line("/d", line).unwrap_or_else(|| panic!("{line}"));
            assert_eq!(entry.name, name, "{line}");
            assert_eq!(entry.path, format!("/d/{name}"));
            let entry = parse_list_fallback("/d", line).unwrap_or_else(|| panic!("{line}"));
            assert_eq!((entry.name.as_str(), entry.size), (name, size), "{line}");
        }
    }

    #[test]
    fn list_lines_keep_the_special_permission_bits() {
        let dir = "drwxrwsr-x 2 alice users 4096 Nov 5 2018 shared";
        assert_eq!(parse_list_line("/d", dir).unwrap().perms, Some(0o2775));
        let file = "-rwSr--r-T 1 alice users 9 Nov 5 2018 f";
        assert_eq!(parse_list_line("/d", file).unwrap().perms, Some(0o5644));
    }

    #[test]
    fn parse_fallback_handles_nonstandard_posix() {
        let line = "-rwsr-xr-t 1 1000 1000 9999 2024-01-01 00:00 special file.sh";
        let entry = parse_list_fallback("/bin", line).expect("fallback should parse");
        assert_eq!(entry.name, "special file.sh");
        assert_eq!(entry.path, "/bin/special file.sh");
        assert_eq!(entry.kind, EntryKind::File);
        assert_eq!(entry.size, 9999);
        assert_eq!(entry.perms, Some(0o5755));
        assert_eq!(entry.target, None);

        // A symlink keeps its target; " -> " in a regular file name stays part of the name.
        let line = "lrwxrwxrwx 1 1000 1000 6 2024-01-01 00:00 my link -> ../a b";
        let entry = parse_list_fallback("/bin", line).unwrap();
        assert_eq!(
            (entry.name.as_str(), entry.target.as_deref()),
            ("my link", Some("../a b"))
        );
        let line = "-rw-r--r-- 1 1000 1000 6 2024-01-01 00:00 a -> b";
        let entry = parse_list_fallback("/bin", line).unwrap();
        assert_eq!((entry.name.as_str(), entry.target), ("a -> b", None));
    }

    #[test]
    fn validate_ftp_arg_rejects_control_injection() {
        assert!(validate_ftp_arg("/pub/hello world.txt", "err.fs.invalidPath").is_ok());
        assert_eq!(
            validate_ftp_arg("/pub/a\r\nDELE /x", "err.fs.invalidPath").unwrap_err(),
            "err.fs.invalidPath"
        );
        assert_eq!(
            validate_ftp_arg("user\nPASS x", "err.ftp.auth").unwrap_err(),
            "err.ftp.auth"
        );
        assert_eq!(
            validate_ftp_arg("bad\0path", "err.fs.invalidPath").unwrap_err(),
            "err.fs.invalidPath"
        );
    }

    #[test]
    fn listed_names_stay_inside_the_folder() {
        assert!(listed_name_ok("a b.txt") && listed_name_ok(".htaccess"));
        for bad in ["", ".", "..", "../x", "a/b", "a\\b", "a\r\nDELE /x", "a\0"] {
            assert!(!listed_name_ok(bad), "{bad:?}");
        }
    }

    type Reply = Arc<dyn Fn(&str) -> (&'static str, Vec<&'static str>) + Send + Sync>;

    /// How the fake server's data connections behave.
    #[derive(Clone, Copy, Default)]
    struct Data {
        /// PASV names a closed port, like a firewall rejecting the passive ports.
        passive_refused: bool,
        /// Only the first passive port is closed.
        passive_refused_once: bool,
        /// PASV itself is refused.
        no_pasv: bool,
        /// Answers to PORT and to a data command after it, instead of connecting back.
        active_refused: Option<(&'static str, &'static str)>,
        /// Wait before a passive data command is answered.
        passive_delay: Duration,
        /// PORT is accepted, but data commands after it are never answered: the server cannot connect back (NAT).
        active_silent: bool,
        /// Wait before the server connects back for an active data command.
        active_delay: Duration,
        /// Listen on ::1 (EPSV/EPRT) instead of 127.0.0.1.
        ipv6: bool,
        /// After a 425 the next PASV gets no answer: the connection drops.
        lost_after_425: bool,
    }

    /// Scripted FTP server for one control connection. `reply` answers each command line; "150" sends `lines`
    /// over the data connection opened by the preceding PASV or PORT, then "226". Returns the commands received
    /// (PORT without its argument, PASV not at all).
    async fn fake_server(
        reply: impl Fn(&str) -> (&'static str, Vec<&'static str>) + Send + Sync + 'static,
    ) -> (String, tokio::task::JoinHandle<Vec<String>>) {
        fake_server_with(Data::default(), reply).await
    }

    async fn fake_server_with(
        data: Data,
        reply: impl Fn(&str) -> (&'static str, Vec<&'static str>) + Send + Sync + 'static,
    ) -> (String, tokio::task::JoinHandle<Vec<String>>) {
        let ip = if data.ipv6 { "[::1]" } else { "127.0.0.1" };
        let listener = tokio::net::TcpListener::bind(format!("{ip}:0"))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let task = tokio::spawn(async move {
            let (control, _) = listener.accept().await.unwrap();
            serve(control, data, Arc::new(reply)).await
        });
        (addr, task)
    }

    async fn serve(control: tokio::net::TcpStream, data: Data, reply: Reply) -> Vec<String> {
        use tokio::io::AsyncBufReadExt;
        let control_ip = control.local_addr().unwrap().ip();
        let (read, mut write) = control.into_split();
        let mut lines = tokio::io::BufReader::new(read).lines();
        let (mut pasv, mut port, mut seen) = (None, None, Vec::new());
        // A refused passive port is bound without listening, so it stays taken: a dropped listener's port is free again
        // and a test running in parallel can listen on it before the client connects (the client then sends LIST).
        let mut refused = Vec::new();
        let mut got_425 = false;
        write.write_all(b"220 ready\r\n").await.unwrap();
        while let Ok(Some(line)) = lines.next_line().await {
            if got_425 && data.lost_after_425 && line == "PASV" {
                return seen;
            }
            let answer = if data.no_pasv && line == "PASV" {
                "502 PASV not implemented".to_string()
            } else if line == "PASV" || line == "EPSV" {
                let once = data.passive_refused_once && refused.is_empty();
                let p = if data.passive_refused || once {
                    let s = match control_ip {
                        std::net::IpAddr::V4(_) => tokio::net::TcpSocket::new_v4(),
                        std::net::IpAddr::V6(_) => tokio::net::TcpSocket::new_v6(),
                    }
                    .unwrap();
                    s.bind((control_ip, 0).into()).unwrap();
                    let p = s.local_addr().unwrap().port();
                    refused.push(s);
                    (pasv, port) = (None, None);
                    p
                } else {
                    let l = tokio::net::TcpListener::bind((control_ip, 0))
                        .await
                        .unwrap();
                    let p = l.local_addr().unwrap().port();
                    (pasv, port) = (Some(l), None);
                    p
                };
                if line == "PASV" {
                    format!(
                        "227 Entering Passive Mode (127,0,0,1,{},{})",
                        p >> 8,
                        p & 0xff
                    )
                } else {
                    seen.push(line);
                    format!("229 Entering Extended Passive Mode (|||{p}|)")
                }
            } else if let Some(arg) = line.strip_prefix("PORT ") {
                seen.push("PORT".to_string());
                let n: Vec<u16> = arg.split(',').map(|n| n.parse().unwrap()).collect();
                (pasv, port) = (None, Some(format!("127.0.0.1:{}", n[4] << 8 | n[5])));
                data.active_refused
                    .map_or("200 ok", |(to_port, _)| to_port)
                    .to_string()
            } else {
                seen.push(line.clone());
                let (code, body) = reply(&line);
                // "150|<reply>": after the data, `<reply>` ends the transfer instead of 226 (a refusal at the end).
                let (code, end) = match code.strip_prefix("150|") {
                    Some(end) => ("150", end),
                    None => (code, "226 done"),
                };
                if code.is_empty() {
                    return seen; // the connection drops instead of an answer
                }
                if code != "150" {
                    code.to_string()
                } else {
                    let mut d = match (pasv.take(), port.take()) {
                        (Some(l), _) => {
                            tokio::time::sleep(data.passive_delay).await;
                            write.write_all(b"150 here\r\n").await.unwrap();
                            l.accept().await.unwrap().0
                        }
                        (None, Some(_)) if data.active_silent => continue,
                        (None, Some(_)) if data.active_refused.is_some() => {
                            let answer = data.active_refused.unwrap().1;
                            write
                                .write_all(format!("{answer}\r\n").as_bytes())
                                .await
                                .unwrap();
                            continue;
                        }
                        (None, Some(target)) => {
                            tokio::time::sleep(data.active_delay).await;
                            write.write_all(b"150 here\r\n").await.unwrap();
                            tokio::net::TcpStream::connect(target).await.unwrap()
                        }
                        (None, None) => panic!("data command without PASV or PORT"),
                    };
                    for l in body {
                        d.write_all(format!("{l}\r\n").as_bytes()).await.unwrap();
                    }
                    drop(d);
                    end.to_string()
                }
            };
            got_425 = answer.starts_with("425");
            write
                .write_all(format!("{answer}\r\n").as_bytes())
                .await
                .unwrap();
        }
        seen
    }

    /// Replies of a server that accepts any login, then `reply`.
    fn logged_in(
        reply: impl Fn(&str) -> (&'static str, Vec<&'static str>) + Send + Sync + 'static,
    ) -> impl Fn(&str) -> (&'static str, Vec<&'static str>) + Send + Sync + 'static {
        move |cmd| match cmd.split(' ').next().unwrap_or_default() {
            "USER" => ("331 password please", vec![]),
            "PASS" => ("230 logged in", vec![]),
            "TYPE" => ("200 binary", vec![]),
            "FEAT" => ("500 unknown", vec![]),
            "NOOP" => ("200 ok", vec![]),
            _ => reply(cmd),
        }
    }

    /// `reply` with CWD into every folder; PWD then answers `real(folder)`.
    fn with_folders(
        real: impl Fn(&str) -> String + Send + Sync + 'static,
        reply: impl Fn(&str) -> (&'static str, Vec<&'static str>) + Send + Sync + 'static,
    ) -> impl Fn(&str) -> (&'static str, Vec<&'static str>) + Send + Sync + 'static {
        let cwd = StdMutex::new("/".to_string());
        move |cmd| match cmd.split_once(' ').unwrap_or((cmd, "")) {
            ("CWD", dir) => {
                *cwd.lock().unwrap() = real(dir);
                ("250 ok", vec![])
            }
            ("PWD", _) => {
                let at = format!("257 \"{}\"", cwd.lock().unwrap());
                (at.leak(), vec![])
            }
            _ => reply(cmd),
        }
    }

    /// Mode of a connection to a server seen for the first time; `active` as set by the profile.
    fn data_mode(active: bool) -> Arc<DataMode> {
        Arc::new(DataMode::new(
            "192.0.2.10:21".into(),
            active,
            Default::default(),
        ))
    }

    fn learned(mode: &DataMode) -> Option<usize> {
        mode.server(|s| s.transfer_sessions).map(|(size, _)| size)
    }

    fn remembered(mode: &DataMode) -> Option<bool> {
        mode.server(|s| s.active)
    }

    async fn probe_server(data: Data) -> (bool, Arc<DataMode>, Duration, Vec<String>) {
        let (addr, server) = fake_server_with(
            data,
            logged_in(|cmd| match cmd {
                "LIST" => ("150", vec![FILE_LINE]),
                _ => ("500 unknown", vec![]),
            }),
        )
        .await;
        let mode = data_mode(false);
        let mut session = open_session(&test_params(addr, Protocol::Ftp, mode.clone()))
            .await
            .unwrap();
        let started = Instant::now();
        let usable = probe(&mut session, &mode).await;
        let elapsed = started.elapsed();
        if usable {
            assert_eq!(session.active, mode.active());
        }
        drop(session);
        let seen = server.await.unwrap();
        (usable, mode, elapsed, seen[4..].to_vec())
    }

    #[tokio::test]
    async fn probe_prefers_passive_unless_active_is_clearly_faster() {
        // Active not faster: passive. The production code times with the real clock, so the delays carry the margins
        // against loopback jitter on busy CI machines (seen on Windows): with a 50 ms handicap passive would have to be
        // >60 ms late twice to lose, while active keeps 250 ms of PROBE_ACTIVE_TIMEOUT (more risks the cut).
        let (usable, mode, _, seen) = probe_server(Data {
            active_delay: Duration::from_millis(50),
            ..Data::default()
        })
        .await;
        assert!(usable && !mode.active() && remembered(&mode) == Some(false));
        assert_eq!(seen[..3], ["LIST", "PORT", "LIST"]);

        // Slow passive data connections: active, after passive lost twice (active may be ~200 ms late and still win).
        let slow = Data {
            passive_delay: Duration::from_millis(250),
            ..Data::default()
        };
        let (usable, mode, _, seen) = probe_server(slow).await;
        assert!(usable && mode.active() && remembered(&mode) == Some(true));
        assert_eq!(seen, ["LIST", "PORT", "LIST", "LIST"]);

        // Ties within 20% or 5 ms go to passive.
        let ms = Duration::from_millis;
        assert!(!active_faster(ms(9), ms(10)) && !active_faster(ms(85), ms(100)));
        assert!(active_faster(ms(70), ms(100)) && active_faster(ms(1), ms(1000)));
    }

    #[tokio::test]
    async fn probe_does_not_wait_for_a_server_that_cannot_connect_back() {
        let nat = Data {
            active_silent: true,
            ..Data::default()
        };
        let (usable, mode, elapsed, _) = probe_server(nat).await;
        // The silent session still owes a reply: it is not reused.
        assert!(!usable && !mode.active() && remembered(&mode) == Some(false));
        assert!(elapsed < PROBE_ACTIVE_TIMEOUT * 2, "{elapsed:?}");
    }

    #[tokio::test]
    async fn failed_active_data_connection_switches_back_unless_forced() {
        // The server announces the transfer but never connects back.
        let server = || {
            fake_server(logged_in(|cmd| match cmd {
                "LIST -a /d" => ("150 opening", vec![]),
                _ => ("500 unknown", vec![]),
            }))
        };
        for forced in [false, true] {
            let mode = data_mode(forced);
            mode.set_active(true);
            let (addr, _server) = server().await;
            let mut session = open_session(&test_params(addr, Protocol::Ftp, mode.clone()))
                .await
                .unwrap();
            let started = Instant::now();
            let e = list_in_mode(&mut session, &mode).await.unwrap_err();
            assert!(e.starts_with("err.ftp.dataUnreachable|"), "{e}");
            assert!(started.elapsed() < DATA_CONNECT_TIMEOUT * 3);
            // The session itself stays as it was: a reply may still be due on it.
            assert!(session.active);
            assert_eq!(mode.active(), forced);
        }
    }

    /// Server that logs in at most `limit` control connections at a time and greets any further one with 421.
    /// Returns its address and the number of connections it was asked for.
    async fn limited_server(limit: usize) -> (String, Arc<AtomicUsize>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let (open, attempts) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let counted = attempts.clone();
        tokio::spawn(async move {
            while let Ok((mut control, _)) = listener.accept().await {
                counted.fetch_add(1, Ordering::Relaxed);
                if open.load(Ordering::Relaxed) >= limit {
                    let _ = control.write_all(b"421 Too many connections\r\n").await;
                    continue;
                }
                open.fetch_add(1, Ordering::Relaxed);
                let open = open.clone();
                tokio::spawn(async move {
                    serve(
                        control,
                        Data::default(),
                        Arc::new(logged_in(|_| ("500 no", vec![]))),
                    )
                    .await;
                    open.fetch_sub(1, Ordering::Relaxed);
                });
            }
        });
        (addr, attempts)
    }

    #[tokio::test]
    async fn cancelled_extra_session_discards_dirty_lease() {
        let (addr, _) = limited_server(1).await;
        let (mode, stop) = (data_mode(false), watch::channel(false).0);
        let params = test_params(addr, Protocol::Ftp, mode.clone());
        let pool = Pool::new(1);
        let lease = pool
            .take(&stop, false, &mode, || open_session(&params))
            .await
            .unwrap()
            .unwrap();
        let file: Item<std::path::PathBuf> = Item {
            remote: "/a".into(),
            local: "a".into(),
            name: "a".into(),
            parent: 0,
            size: 1,
            mtime: None,
            perms: None,
        };
        let files = Files::new(VecDeque::new(), Vec::new());
        files.fail_extra(lease, &file, FTP_CLOSED.into(), true);
        assert_eq!(files.failed.lock().unwrap().as_deref(), Some(FTP_CLOSED));
        assert!(files.queue.lock().unwrap().is_empty());
        assert!(pool.idle.lock().unwrap().is_empty());
        assert_eq!(pool.slots.available_permits(), 1);
    }

    #[tokio::test]
    async fn pool_learns_the_server_limit_and_waits_for_a_session() {
        let (addr, attempts) = limited_server(2).await;
        let (mode, stop) = (data_mode(false), watch::channel(false).0);
        let params = test_params(addr, Protocol::Ftp, mode.clone());
        let pool = Pool::new(MAX_TRANSFER_SESSIONS);
        let take = || pool.take(&stop, true, &mode, || open_session(&params));
        let first = take().await.unwrap().unwrap();
        let second = take().await.unwrap().unwrap();

        // The third login is refused: the pool shrinks to the two sessions and the transfer waits for one.
        let waiting = take();
        tokio::pin!(waiting);
        assert!(
            tokio::time::timeout(Duration::from_millis(200), &mut waiting)
                .await
                .is_err()
        );
        assert_eq!(pool.size.load(Ordering::Relaxed), 2);
        assert_eq!(learned(&mode), Some(2));
        assert_eq!(attempts.load(Ordering::Relaxed), 3);
        drop(first);
        let mut third = waiting.await.unwrap().unwrap();
        // It got the session given back, without another login.
        assert_eq!(attempts.load(Ordering::Relaxed), 3);
        assert!(noop(third.session(), &stop).await.is_ok());
        drop(second);

        // Nothing to wait for: with no other session open, a refusal is the transfer's error.
        let (addr, _) = limited_server(0).await;
        let params = test_params(addr, Protocol::Ftp, mode.clone());
        let pool = Pool::new(MAX_TRANSFER_SESSIONS);
        let e = pool
            .take(&stop, true, &mode, || open_session(&params))
            .await
            .err()
            .unwrap();
        assert!(e.starts_with("err.ftp.tooManyConnections|"), "{e}");
        assert_eq!(pool.size.load(Ordering::Relaxed), MAX_TRANSFER_SESSIONS);
    }

    #[tokio::test]
    async fn concurrent_too_many_refusals_never_shrink_pool_to_zero() {
        let (addr, _) = limited_server(0).await;
        let (mode, stop) = (data_mode(false), watch::channel(false).0);
        let params = test_params(addr, Protocol::Ftp, mode.clone());
        let pool = Arc::new(Pool::new(MAX_TRANSFER_SESSIONS));
        let barrier = Arc::new(tokio::sync::Barrier::new(2));

        let spawn_one = || {
            let (pool, mode, stop, barrier) =
                (pool.clone(), mode.clone(), stop.clone(), barrier.clone());
            let params = FtpParams {
                latin1: params.latin1,
                host: params.host.clone(),
                port: params.port,
                protocol: params.protocol,
                cert_pin: params.cert_pin.clone(),
                username: params.username.clone(),
                password: params.password.clone(),
                mode: mode.clone(),
            };
            tokio::spawn(async move {
                pool.take(&stop, true, &mode, || {
                    let barrier = barrier.clone();
                    let params = &params;
                    async move {
                        let _ =
                            tokio::time::timeout(Duration::from_millis(50), barrier.wait()).await;
                        open_session(params).await
                    }
                })
                .await
                .map(|_| ())
            })
        };

        let (r1, r2) = tokio::time::timeout(Duration::from_secs(3), async {
            tokio::join!(spawn_one(), spawn_one())
        })
        .await
        .expect("concurrent FTP_TOO_MANY calls must not deadlock");
        assert!(
            r1.unwrap()
                .unwrap_err()
                .starts_with("err.ftp.tooManyConnections|")
        );
        assert!(
            r2.unwrap()
                .unwrap_err()
                .starts_with("err.ftp.tooManyConnections|")
        );
        assert!(pool.size.load(Ordering::Acquire) >= 1);
        assert_eq!(
            pool.slots.available_permits(),
            pool.size.load(Ordering::Acquire)
        );
        assert!(learned(&mode).unwrap_or(1) >= 1);

        let (addr, _) = limited_server(1).await;
        let mode = data_mode(false);
        let params = test_params(addr, Protocol::Ftp, mode.clone());
        let pool = Pool::new(MAX_TRANSFER_SESSIONS);
        let first = pool
            .take(&stop, true, &mode, || open_session(&params))
            .await
            .unwrap()
            .unwrap();
        let w1 = pool.take(&stop, true, &mode, || open_session(&params));
        let w2 = pool.take(&stop, true, &mode, || open_session(&params));
        tokio::pin!(w1);
        tokio::pin!(w2);
        let _ = tokio::time::timeout(Duration::from_millis(150), async {
            tokio::select! {
                _ = &mut w1 => {}
                _ = &mut w2 => {}
            }
        })
        .await;
        assert_eq!(pool.size.load(Ordering::Acquire), 1);
        assert_eq!(learned(&mode), Some(1));
        drop(first);
        let first_done = tokio::time::timeout(Duration::from_secs(2), async {
            tokio::select! {
                r = &mut w1 => (1usize, r),
                r = &mut w2 => (2usize, r),
            }
        })
        .await
        .expect("a waiter must receive the released session");
        let got1 = first_done.1.unwrap().unwrap();
        drop(got1);
        let got2 = tokio::time::timeout(Duration::from_secs(2), async {
            if first_done.0 == 1 {
                (&mut w2).await
            } else {
                (&mut w1).await
            }
        })
        .await
        .expect("the second waiter must receive the released session")
        .unwrap()
        .unwrap();
        drop(got2);
    }

    /// The server's limit may have been filled by another client: after a while the pool tries one more login, and
    /// goes on growing once that works.
    #[tokio::test]
    async fn pool_grows_again_when_the_server_lets_more_in() {
        let (addr, attempts) = limited_server(3).await;
        let (mode, stop) = (data_mode(false), watch::channel(false).0);
        let params = test_params(addr, Protocol::Ftp, mode.clone());
        let old = Instant::now() - SINGLE_LOGIN_RETRY;
        mode.server(|s| s.transfer_sessions = Some((1, old)));
        let pool = Pool::for_server(&mode);
        let take = |wait| pool.take(&stop, wait, &mode, || open_session(&params));
        let _first = take(false).await.unwrap().unwrap();
        let _second = take(false).await.unwrap().unwrap();
        let third = take(false).await.unwrap().unwrap();
        // The fourth is refused: three places from now on, without trying again at once.
        assert!(take(false).await.unwrap().is_none());
        assert_eq!((pool.in_use(), learned(&mode)), (3, Some(3)));
        assert!(take(false).await.unwrap().is_none());
        assert_eq!(attempts.load(Ordering::Relaxed), 4);
        drop(third);
        assert!(take(false).await.unwrap().is_some());

        // Just learned: a new connection starts with the known size.
        mode.server(|s| s.transfer_sessions = Some((1, Instant::now())));
        let pool = Pool::for_server(&mode);
        pool.grow();
        assert_eq!(pool.size.load(Ordering::Relaxed), 1);
    }

    /// A session given back a moment ago is used again without a NOOP, unless the server ended it meanwhile.
    #[tokio::test]
    async fn just_used_sessions_are_not_asked_again() {
        let (mode, stop) = (data_mode(false), watch::channel(false).0);
        let (addr, server) = fake_server(logged_in(|_| ("500 no", vec![]))).await;
        let params = test_params(addr, Protocol::Ftp, mode.clone());
        let pool = Pool::new(1);
        for _ in 0..3 {
            let lease = pool
                .take(&stop, true, &mode, || open_session(&params))
                .await
                .unwrap()
                .unwrap();
            assert!(!lease.was_gone(&data_mode(false), None));
        }
        let old = Instant::now() - FRESH_SESSION;
        pool.idle.lock().unwrap()[0].1 = old;
        drop(
            pool.take(&stop, true, &mode, || open_session(&params))
                .await
                .unwrap(),
        );
        pool.idle.lock().unwrap().clear();
        let noops = server
            .await
            .unwrap()
            .iter()
            .filter(|c| *c == "NOOP")
            .count();
        assert_eq!(noops, 1);

        // The server closes the connection while it is idle.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let served = tokio::spawn(async move {
            let (control, _) = listener.accept().await.unwrap();
            let reply: Reply = Arc::new(logged_in(|_| ("500 no", vec![])));
            let gone = tokio::time::timeout(Duration::from_millis(300), {
                serve(control, Data::default(), reply)
            });
            assert!(gone.await.is_err());
        });
        let session = open_session(&test_params(addr, Protocol::Ftp, mode.clone()))
            .await
            .unwrap();
        assert!(quiet(&session).await);
        served.await.unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!quiet(&session).await);
    }

    #[cfg(target_os = "linux")]
    async fn connected(addr: &str) -> (String, Arc<FtpConnection>) {
        let port = addr.rsplit_once(':').unwrap().1.parse::<u16>().unwrap();
        let request = serde_json::json!({
            "host": "127.0.0.1", "port": port, "protocol": "ftp",
            "username": "alice", "secret": "pw", "saveSecret": false
        });
        let app = bench::app();
        let request = serde_json::from_value(request).unwrap();
        let id = ftp_connect(app.clone(), app.state(), request)
            .await
            .unwrap();
        let state = app.state::<FtpState>();
        let connection = state.sessions.lock().unwrap()[&id].clone();
        (id, connection)
    }

    /// On a server that allows one login a transfer borrows the browsing session. If that ends in an unknown state,
    /// it is closed before the next login, which the server would refuse otherwise.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a display (DISPLAY): cargo test --lib single_login -- --ignored"]
    async fn single_login_session_is_closed_before_the_next_login() {
        let (addr, attempts) = limited_server(1).await;
        let (id, connection) = connected(&addr).await;
        let stop = watch::channel(false).0;
        // No second login: only a caller that waits gets the browsing session.
        assert!(connection.take(&stop, false).await.unwrap().is_none());
        let lease = connection.take(&stop, true).await.unwrap().unwrap();
        assert!(matches!(lease, Lease::Browsing(_)));
        let before = attempts.load(Ordering::Relaxed);
        lease.discard();
        let state = bench::app().state::<FtpState>();
        let pwd = state
            .command(&id, || {
                async |session: &mut FtpSession, _: &watch::Sender<bool>| {
                    assert!(!session.broken);
                    Ok(())
                }
            })
            .await;
        assert_eq!(pwd, Ok(()));
        assert!(attempts.load(Ordering::Relaxed) > before);
        ftp_disconnect(state, id).await.unwrap();
    }

    /// Extra sessions that keep dropping are replaced a few times; their files stay for the main session.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a display (DISPLAY): cargo test --lib dropped_extra -- --ignored"]
    async fn dropped_extra_sessions_are_replaced_a_few_times() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let dropped = Arc::new(AtomicUsize::new(0));
        let count = dropped.clone();
        tokio::spawn(async move {
            while let Ok((control, _)) = listener.accept().await {
                let count = count.clone();
                let reply: Reply = Arc::new(logged_in(move |cmd| {
                    if cmd.starts_with("RETR ") {
                        count.fetch_add(1, Ordering::Relaxed);
                        return ("421 going away", vec![]);
                    }
                    ("500 no", vec![])
                }));
                tokio::spawn(serve(control, Data::default(), reply));
            }
        });
        let (id, connection) = connected(&addr).await;
        let dir = tempfile::tempdir().unwrap();
        let items: Vec<_> = (0..10)
            .map(|i| Item {
                remote: format!("/f{i}"),
                local: dir.path().join(format!("f{i}")),
                name: format!("f{i}"),
                parent: 0,
                size: 1,
                mtime: None,
                perms: None,
            })
            .collect();
        let files = Files::new(items.iter().map(|f| (1, f)).collect(), Vec::new());
        let prog = Progress::new(bench::app(), "dropped-extra");
        let resume = Resume {
            on: false,
            conn_id: &id,
            partial: &StdMutex::new(None),
            rest: &StdMutex::default(),
        };
        let extra = Extra {
            connection: &connection,
            sessions: 4,
        };
        let stop = watch::channel(false).0;
        download_more(extra, &stop, &prog, &resume, &files).await;
        assert_eq!(dropped.load(Ordering::Relaxed), EXTRA_RETRIES + 1);
        assert!(files.failed.lock().unwrap().is_none());
        assert_eq!(files.queue.lock().unwrap().len(), items.len());
        ftp_disconnect(bench::app().state(), id).await.unwrap();
    }

    #[test]
    fn extra_sessions_follow_the_number_and_size_of_the_files() {
        let extras = |sizes: &[u64]| {
            let queue = sizes.iter().map(|size| (*size, ())).collect();
            Files::new(queue, Vec::new()).extra_sessions(4)
        };
        let mib = 1024 * 1024;
        assert_eq!(extras(&[1; 3]), 0);
        assert_eq!(extras(&[1; 9]), 2);
        assert_eq!(extras(&[1; 100]), 3);
        // A few medium files are worth a login, one file alone is not.
        assert_eq!(extras(&[8 * mib, 8 * mib, 8 * mib]), 2);
        assert_eq!(extras(&[16 * mib]), 0);
        // Files that are not shared do not count.
        assert_eq!(extras(&[17 * mib; 8]), 0);
    }

    /// `.` in the output of `LIST -a` shows that the server knows the option: an empty folder is listed once.
    #[tokio::test]
    async fn empty_folder_is_listed_once() {
        let (addr, server) = fake_server(logged_in(|cmd| match cmd {
            "LIST -a /d" => (
                "150",
                vec![
                    "drwxr-xr-x 1 a a 1 Jan 15 10:30 .",
                    "drwxr-xr-x 1 a a 1 Jan 15 10:30 ..",
                ],
            ),
            _ => ("550 no", vec![]),
        }))
        .await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
            .await
            .unwrap();
        let (listing, closed) = (session.listing.clone(), watch::channel(false).0);
        let FtpStream::Plain(s) = &mut session.stream else {
            panic!("plain FTP");
        };
        assert!(
            list_dir(s, &listing, &closed, "/d")
                .await
                .unwrap()
                .is_empty()
        );
        drop(session);
        let seen = server.await.unwrap();
        assert_eq!(seen.iter().filter(|c| c.starts_with("LIST")).count(), 1);
    }

    #[test]
    fn folders_are_removed_deepest_first() {
        let dirs = ["/d", "/d/a", "/d/b", "/d/a/x", "/d/b/y/z", "/d/b/y"];
        assert_eq!(
            deepest_first(dirs.map(String::from).to_vec()),
            [
                vec!["/d/b/y/z"],
                vec!["/d/a/x", "/d/b/y"],
                vec!["/d/a", "/d/b"],
                vec!["/d"]
            ]
        );
    }

    #[test]
    fn a_written_file_leaves_the_recent_listing() {
        let entry = |name: &str| {
            parse_list_output("/d", &[format!("-rw-r--r-- 1 a a 1 Jan 15 10:30 {name}")]).remove(0)
        };
        let listing = StdMutex::new(Listing::new(ListCommand::Mlsd, false));
        listing
            .lock()
            .unwrap()
            .remember("/d", &[entry("a"), entry("b")]);
        listing.lock().unwrap().forget("/other/b");
        listing.lock().unwrap().forget("/d/a");
        assert!(recent_entry(&listing, "/d/a").is_none());
        assert!(recent_entry(&listing, "/d/b").is_some());
        listing.lock().unwrap().remember("/", &[entry("a")]);
        listing.lock().unwrap().forget("/a");
        assert!(recent_entry(&listing, "/a").is_none());
    }

    #[test]
    fn login_refusals_for_too_many_connections() {
        let reply = |code: u32, text: &str| {
            FtpError::UnexpectedResponse(suppaftp::types::Response::new(
                Status::from(code),
                format!("{code} {text}").into_bytes(),
            ))
        };
        let too_many =
            |e| ftp_login_err(e, ftp_auth_err).starts_with("err.ftp.tooManyConnections|");
        assert!(too_many(reply(421, "Too many users")));
        assert!(too_many(reply(
            530,
            "Sorry, the maximum number of clients (3) from your host are already connected."
        )));
        assert!(!too_many(reply(530, "Login incorrect.")));
        assert!(
            ftp_login_err(reply(530, "Login incorrect."), ftp_auth_err)
                .starts_with("err.ftp.auth|")
        );
    }

    #[tokio::test]
    async fn idle_transfer_sessions_are_pinged_or_logged_out() {
        let (mode, stop) = (data_mode(false), watch::channel(false).0);
        let pool = Pool::new(MAX_TRANSFER_SESSIONS);
        let mut servers = Vec::new();
        for _ in 0..3 {
            let (addr, server) = fake_server(logged_in(|_| ("500 no", vec![]))).await;
            let session = open_session(&test_params(addr, Protocol::Ftp, mode.clone()))
                .await
                .unwrap();
            let long_ago = Instant::now() - KEEPALIVE;
            pool.idle.lock().unwrap().push((session, long_ago));
            servers.push(server);
        }
        keep_transfers_alive(&pool, &stop).await;
        // The most recently used one stays (checked with NOOP), the others are logged out.
        let kept = pool.idle.lock().unwrap().pop().unwrap().0;
        assert!(pool.idle.lock().unwrap().is_empty());
        drop(kept);
        let last = |seen: Vec<String>| seen.last().cloned().unwrap();
        let mut ends = Vec::new();
        for server in servers {
            ends.push(last(server.await.unwrap()));
        }
        assert_eq!(ends, ["QUIT", "QUIT", "NOOP"]);
    }

    /// A transfer that starts while the keep-alive checks the idle session uses that session: another login could go
    /// over the server's limit.
    #[tokio::test]
    async fn transfer_waits_for_the_keep_alive_check() {
        let (mode, stop) = (data_mode(false), watch::channel(false).0);
        let checking = Arc::new(tokio::sync::Notify::new());
        let started = checking.clone();
        let (addr, _server) = fake_server(move |cmd| {
            if cmd == "NOOP" {
                started.notify_one();
            }
            logged_in(|_| ("500 no", vec![]))(cmd)
        })
        .await;
        let session = open_session(&test_params(addr, Protocol::Ftp, mode.clone()))
            .await
            .unwrap();
        let pool = Pool::new(MAX_TRANSFER_SESSIONS);
        pool.idle.lock().unwrap().push((session, Instant::now()));
        let transfer = async {
            checking.notified().await;
            pool.take(&stop, true, &mode, async || Err("second login".into()))
                .await
                .map(|lease| lease.is_some())
        };
        let (_, taken) = tokio::join!(keep_transfers_alive(&pool, &stop), transfer);
        assert_eq!(taken, Ok(true));
    }

    fn test_params(addr: String, protocol: Protocol, mode: Arc<DataMode>) -> FtpParams {
        let addr: std::net::SocketAddr = addr.parse().unwrap();
        FtpParams {
            latin1: false,
            host: addr.ip().to_string(),
            port: addr.port(),
            protocol,
            cert_pin: None,
            username: "alice".into(),
            password: Zeroizing::new("pw".into()),
            mode,
        }
    }

    /// Lists "/d" with `in_mode` (the path run() and transfer() take).
    async fn list_in_mode(session: &mut FtpSession, mode: &DataMode) -> CmdResult<usize> {
        let closed = watch::channel(false).0;
        in_mode(session, &closed, mode, || {
            async |session: &mut FtpSession, closed: &watch::Sender<bool>| {
                let listing = session.listing.clone();
                match &mut session.stream {
                    FtpStream::Plain(s) => list_dir(s, &listing, closed, "/d").await,
                    FtpStream::Tls(s) => list_dir(s, &listing, closed, "/d").await,
                }
                .map(|entries| entries.len())
            }
        })
        .await
    }

    #[tokio::test]
    async fn sessions_of_a_connection_switch_to_active_together() {
        let mode = data_mode(false);
        let list = |cmd: &str| match cmd {
            "LIST -a /d" => ("150", vec![FILE_LINE]),
            _ => ("500 unknown", vec![]),
        };
        let blocked = Data {
            passive_refused: true,
            ..Data::default()
        };
        let (addr, main_server) = fake_server_with(blocked, logged_in(list)).await;
        let mut main = open_session(&test_params(addr, Protocol::Ftp, mode.clone()))
            .await
            .unwrap();
        let (addr, transfer_server) = fake_server_with(blocked, logged_in(list)).await;
        let mut transfer = open_session(&test_params(addr, Protocol::Ftp, mode.clone()))
            .await
            .unwrap();

        // The transfer session finds the passive ports blocked and switches the connection to active mode.
        assert_eq!(list_in_mode(&mut transfer, &mode).await, Ok(1));
        assert!(mode.active() && remembered(&mode) == Some(true));
        // The browsing session goes straight to PORT instead of failing (and ending the connection) first.
        assert_eq!(list_in_mode(&mut main, &mode).await, Ok(1));
        drop((main, transfer));
        let seen = main_server.await.unwrap();
        assert_eq!(
            seen,
            [
                "USER alice",
                "PASS pw",
                "TYPE I",
                "FEAT",
                "PORT",
                "LIST -a /d",
                "MDTM /d/a.txt"
            ]
        );
        let seen = transfer_server.await.unwrap();
        assert_eq!(seen[4..], ["NOOP", "PORT", "LIST -a /d", "MDTM /d/a.txt"]);
    }

    /// Lists "/d" twice on one session of a connection that starts in active mode or not.
    async fn list_twice_in_mode(
        data: Data,
        forced: bool,
        active: bool,
    ) -> (Vec<CmdResult<usize>>, bool) {
        let list = |cmd: &str| match cmd {
            "LIST -a /d" => ("150", vec![FILE_LINE]),
            _ => ("500 unknown", vec![]),
        };
        let (addr, _server) = fake_server_with(data, logged_in(list)).await;
        let mode = data_mode(forced);
        mode.set_active(active);
        let mut session = open_session(&test_params(addr, Protocol::Ftp, mode.clone()))
            .await
            .unwrap();
        let mut counts = Vec::new();
        for _ in 0..2 {
            counts.push(list_in_mode(&mut session, &mode).await);
        }
        assert_eq!(remembered(&mode), Some(mode.active()));
        (counts, mode.active())
    }

    /// A client behind NAT whose passive connection failed once must not stay in active mode, which cannot work there.
    #[tokio::test]
    async fn a_refused_active_mode_goes_back_to_passive() {
        for active_refused in [
            ("500 Illegal PORT command.", "425 Use PORT or PASV first."),
            ("200 ok", "425 Failed to establish connection."),
        ] {
            let data = Data {
                active_refused: Some(active_refused),
                ..Data::default()
            };
            let once = Data {
                passive_refused_once: true,
                ..data
            };
            let (counts, active) = list_twice_in_mode(once, false, false).await;
            assert!(counts[0].is_err() && !active, "{counts:?}");
            assert_eq!(counts[1], Ok(1), "{active_refused:?}");
            // Learned earlier, on another network: passive again at once.
            let (counts, active) = list_twice_in_mode(data, false, true).await;
            assert_eq!((counts, active), (vec![Ok(1), Ok(1)], false));
            // Chosen by the user: never changed.
            let (counts, active) = list_twice_in_mode(data, true, true).await;
            assert!(counts.iter().all(Result::is_err) && active, "{counts:?}");
        }
    }

    /// A server without PASV is used in active mode, with the listing command it had.
    #[tokio::test]
    async fn a_refused_pasv_switches_to_active() {
        let data = Data {
            no_pasv: true,
            ..Data::default()
        };
        let (counts, active) = list_twice_in_mode(data, false, false).await;
        assert_eq!((counts, active), (vec![Ok(1), Ok(1)], true));
    }

    /// A connection that drops while the mode is asked about is reported as that, not as the refusal before it.
    #[tokio::test]
    async fn a_connection_lost_after_a_refusal_is_reported() {
        let data = Data {
            lost_after_425: true,
            ..Data::default()
        };
        let reply = |_: &str| ("425 no data connection", vec![]);
        let (addr, _server) = fake_server_with(data, logged_in(reply)).await;
        let mode = data_mode(false);
        let mut session = open_session(&test_params(addr, Protocol::Ftp, mode.clone()))
            .await
            .unwrap();
        let error = list_in_mode(&mut session, &mode).await.unwrap_err();
        assert!(ends_session(&error), "{error}");
        assert!(!mode.active());
    }

    /// Without a network the data connection fails like a blocked port, but so does the control connection: that is a
    /// lost connection, to log in again for, not a firewall.
    #[tokio::test]
    async fn a_dead_control_connection_is_not_a_blocked_data_port() {
        let data = Data {
            passive_refused: true,
            ..Data::default()
        };
        let login = logged_in(|_| ("500 unknown", vec![]));
        let (addr, _server) = fake_server_with(data, move |cmd| match cmd {
            "NOOP" => ("", vec![]),
            _ => login(cmd),
        })
        .await;
        let mode = data_mode(false);
        let mut session = open_session(&test_params(addr, Protocol::Ftp, mode.clone()))
            .await
            .unwrap();
        let error = list_in_mode(&mut session, &mode).await.unwrap_err();
        assert!(error.starts_with(FTP_LOST), "{error}");
        assert!(!mode.active());
    }

    #[tokio::test]
    async fn passive_mode_after_active_keeps_epsv_on_ipv6() {
        if std::net::TcpListener::bind("[::1]:0").is_err() {
            return; // No IPv6 loopback on this machine.
        }
        let ipv6 = Data {
            ipv6: true,
            ..Data::default()
        };
        let (addr, server) = fake_server_with(
            ipv6,
            logged_in(|cmd| match cmd {
                "LIST -a /d" => ("150", vec![FILE_LINE]),
                _ => ("500 unknown", vec![]),
            }),
        )
        .await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(true)))
            .await
            .unwrap();
        assert!(session.active);
        assert_eq!(list_in_mode(&mut session, &data_mode(false)).await, Ok(1));
        drop(session);
        let seen = server.await.unwrap();
        assert_eq!(
            &seen[seen.len() - 3..],
            ["EPSV", "LIST -a /d", "MDTM /d/a.txt"]
        );
    }

    const FILE_LINE: &str = "-rw-r--r--    1 alice users      12 Jan 15 10:30 a.txt";

    async fn list_twice(
        reply: impl Fn(&str) -> (&'static str, Vec<&'static str>) + Send + Sync + 'static,
        mode: ListCommand,
    ) -> (Vec<usize>, ListCommand, Vec<String>) {
        let reply = move |cmd: &str| match cmd {
            c if c.starts_with("MDTM ") => ("500 unknown", vec![]),
            "PWD" => ("257 \"/\"", vec![]),
            c if c.starts_with("CWD ") => ("250 ok", vec![]),
            c => reply(c),
        };
        let (addr, server) = fake_server(reply).await;
        let mut stream = AsyncFtpStream::connect(&addr).await.unwrap();
        let listing = StdMutex::new(Listing::new(mode, false));
        let closed = watch::channel(false).0;
        let mut counts = Vec::new();
        for _ in 0..2 {
            let entries = list_dir(&mut stream, &listing, &closed, "/d").await;
            counts.push(entries.unwrap().len());
        }
        drop(stream);
        let mode = listing.lock().unwrap().command;
        let mut seen = server.await.unwrap();
        seen.retain(|c| {
            !["MDTM ", "PWD", "CWD "]
                .iter()
                .any(|own| c.starts_with(own))
        });
        (counts, mode, seen)
    }

    #[test]
    fn time_zone_of_a_listing() {
        // Listed to the minute: the file's own seconds are cut off.
        assert_eq!(zone_shift(10_800, 47), Some(10_800));
        assert_eq!(zone_shift(0, 47), Some(0));
        assert_eq!(zone_shift(-16_200, 0), Some(-16_200));
        // Changed after it was listed, or an impossible zone.
        assert_eq!(zone_shift(10_800, 400), None);
        assert_eq!(zone_shift(15 * 3600, 0), None);
    }

    #[tokio::test]
    async fn listed_times_are_converted_to_utc_with_one_mdtm() {
        let line = "-rw-r--r--    1 alice users      12 Jan 15  2024 a.txt";
        let (addr, server) = fake_server(logged_in(move |cmd| match cmd {
            "LIST -a /d" => ("150", vec![FILE_LINE, line]),
            // Three hours behind what the server lists.
            c if c.starts_with("MDTM ") => ("213 20240115073010", vec![]),
            _ => ("500 unknown", vec![]),
        }))
        .await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
            .await
            .unwrap();
        let (listing, closed) = (session.listing.clone(), watch::channel(false).0);
        let raw = parse_list_output("/d", &[FILE_LINE.to_string()])[0]
            .mtime
            .unwrap();
        listing.lock().unwrap().shift = Some(10_800);
        let FtpStream::Plain(s) = &mut session.stream else {
            panic!("plain FTP");
        };
        let entries = list_dir(s, &listing, &closed, "/d").await.unwrap();
        assert_eq!(entries[0].mtime, Some(raw - 10_800));
        // A date without a time stays as listed.
        assert_eq!(entries[1].mtime.map(|m| m % 86_400), Some(0));
        drop(session);
        let seen = server.await.unwrap();
        assert!(!seen.iter().any(|c| c.starts_with("MDTM")), "{seen:?}");
    }

    /// Resuming waits until the old connection's data has all been written: SIZE must stand still.
    #[tokio::test]
    async fn a_growing_part_is_not_continued_yet() {
        let sizes = StdMutex::new(["213 10", "213 20", "213 30"].into_iter());
        let (addr, server) = fake_server(logged_in(move |cmd| match cmd {
            "SIZE /p" => (sizes.lock().unwrap().next().unwrap_or("213 30"), vec![]),
            _ => ("500 unknown", vec![]),
        }))
        .await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
            .await
            .unwrap();
        let closed = watch::channel(false).0;
        let FtpStream::Plain(s) = &mut session.stream else {
            panic!("plain FTP");
        };
        assert_eq!(settled_size(s, &closed, "/p").await, Ok(Some(30)));
        assert_eq!(settled_size(s, &closed, "/none").await, Ok(None));
        drop(session);
        let seen = server.await.unwrap();
        assert_eq!(seen.iter().filter(|c| *c == "SIZE /p").count(), 4);
    }

    /// How the fake server of `delete_beside_link` answers. `{}` in a reply is the last name of the command's path.
    #[derive(Clone, Copy)]
    struct Beside {
        /// The link in /d that is listed as a folder.
        link: &'static str,
        dele_link: &'static str,
        rmd_link: &'static str,
        /// PWD shows where the link leads.
        resolves: bool,
        /// PWD ends with a slash.
        slash: bool,
        /// RMD of a folder that holds something, and of a file.
        full: &'static str,
        file: &'static str,
        /// MKD and STOR beside the folders, and the renaming of the link.
        mkd: &'static str,
        stor: &'static str,
        rename_link: &'static str,
    }

    const BESIDE: Beside = Beside {
        link: "link",
        dele_link: "550 no",
        rmd_link: "550 no",
        resolves: false,
        slash: false,
        full: "550 {}: Directory not empty",
        file: "550 {}: Not a directory",
        mkd: "257 created",
        stor: "150",
        rename_link: "553 no",
    };

    /// Deletes /d (or what was moved out of it), which holds the folder `sub` and a link listed as a folder. Every
    /// temporary folder must be gone at the end.
    async fn delete_beside_link(on: Beside, moved: bool) -> (CmdResult<bool>, Vec<String>) {
        let gone = StdMutex::new(HashSet::new());
        let renaming = StdMutex::new(String::new());
        let link = format!("/d/{}", on.link);
        let at_link = link.clone();
        let real = move |dir: &str| match dir {
            dir if dir == at_link && on.resolves => "/precious".into(),
            dir if on.slash && dir != "/" => format!("{dir}/"),
            _ => dir.to_string(),
        };
        let at_link = link.clone();
        let reply = move |cmd: &str| {
            let (verb, path) = cmd.split_once(' ').unwrap_or((cmd, ""));
            let mut gone = gone.lock().unwrap();
            let is_link = path == at_link;
            let is_temp = path.contains(".xaxa-");
            let is_file =
                path.rsplit('/').next() == Some("x") || path.matches(".xaxa-").count() > 1;
            let (code, lines) = match verb {
                "LIST" if path == "-a /d" => {
                    let link = format!("drwxr-xr-x 1 a a 1 Jan 15 10:30 {}", on.link);
                    let sub = "drwxr-xr-x 1 a a 1 Jan 15 10:30 sub";
                    ("150", vec![&*link.leak(), sub])
                }
                "LIST" => ("150", vec!["-rw-r--r-- 1 a a 1 Jan 15 10:30 x"]),
                "DELE" if is_link => (on.dele_link, vec![]),
                "RMD" if is_link => (on.rmd_link, vec![]),
                "RMD" if is_file => (on.file, vec![]),
                "DELE" if !is_file => ("550 Is a directory", vec![]),
                "RMD" => {
                    let inside: &[&str] = match path {
                        "/d" if on.dele_link == "250 ok" => &["/d/sub"],
                        "/d" => &["/d/sub", "never"],
                        "/d/sub" => &["/d/sub/x"],
                        // Holds the file the client stored, until that is deleted.
                        _ if !gone
                            .iter()
                            .any(|p: &String| p.starts_with(&format!("{path}/"))) =>
                        {
                            &["never"]
                        }
                        _ => &[],
                    };
                    if inside.iter().all(|p| gone.contains(*p)) {
                        ("250 ok", vec![])
                    } else {
                        (on.full, vec![])
                    }
                }
                "DELE" => ("250 ok", vec![]),
                "MKD" if is_temp => (on.mkd, vec![]),
                "STOR" if is_temp => (on.stor, vec![]),
                "RNFR" => {
                    *renaming.lock().unwrap() = path.to_string();
                    ("350 ready", vec![])
                }
                "RNTO" if *renaming.lock().unwrap() == at_link => (on.rename_link, vec![]),
                "RNTO" => ("250 ok", vec![]),
                _ => ("550 no", vec![]),
            };
            if code.starts_with("250") {
                gone.insert(path.to_string());
            }
            let name = path.rsplit('/').next().unwrap_or_default();
            (&*code.replace("{}", name).leak(), lines)
        };
        let (addr, server) = fake_server(logged_in(with_folders(real, reply))).await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
            .await
            .unwrap();
        let (listing, closed) = (session.listing.clone(), watch::channel(false).0);
        let FtpStream::Plain(s) = &mut session.stream else {
            panic!("plain FTP");
        };
        let result = if moved {
            let files = [format!("{link}/x"), "/d/sub/x".to_string()];
            let dirs = ["/d".to_string(), link, "/d/sub".to_string()];
            remove_moved(s, &listing, &closed, "/d", &files, &dirs, None).await
        } else {
            let op = Op::silent();
            let removed = remove_path(s, &listing, &closed, "/d", true, &op, None).await;
            removed.map(|()| true)
        };
        drop(session);
        let seen = server.await.unwrap();
        for made in seen.iter().filter_map(|c| c.strip_prefix("MKD ")) {
            let last = seen.iter().rfind(|c| c.contains(made)).unwrap();
            let refused = on.mkd != BESIDE.mkd;
            assert!(refused || *last == format!("RMD {made}"), "{seen:?}");
        }
        (result, seen)
    }

    /// Nothing behind the link was listed or deleted.
    fn assert_link_not_entered(on: Beside, seen: &[String]) {
        let link = format!("/d/{}", on.link);
        let inside = |c: &&String| {
            c.contains(&format!("{link}/")) || c.starts_with(&format!("LIST -a {link}"))
        };
        assert_eq!(seen.iter().find(inside), None, "{seen:?}");
    }

    /// `sub` was emptied and removed.
    fn sub_is_gone(seen: &[String]) -> bool {
        let deleted = seen.iter().position(|c| c == "DELE /d/sub/x");
        deleted.is_some_and(|at| seen[at..].iter().any(|c| c == "RMD /d/sub"))
    }

    /// What a link listed as a folder points to is never listed or deleted: only the link goes, or nothing. The folder
    /// beside it is emptied.
    #[tokio::test]
    async fn folder_delete_never_goes_through_a_link_listed_as_a_folder() {
        const NOT_EMPTY: Beside = Beside {
            link: "not empty",
            ..BESIDE
        };
        for (on, dele_link, rmd_link, resolves) in [
            (BESIDE, "250 ok", "550 no", false),
            (BESIDE, "550 no", "550 Not a directory", false),
            (BESIDE, "550 no", "550 no", true),
            (BESIDE, "550 no", "550 link: Permission denied", false),
            (BESIDE, "550 no", "550 link: Operation not permitted", false),
            (BESIDE, "550 no", "550 no", false),
            (BESIDE, "550 no", "550 link: Keine Berechtigung", false),
            (BESIDE, "550 no", "550 Zugriff verweigert", false),
            (NOT_EMPTY, "550 no", "550 not empty: Not a directory", false),
            (
                NOT_EMPTY,
                "550 no",
                "550 not empty: Keine Berechtigung",
                false,
            ),
            (
                NOT_EMPTY,
                "550 no",
                "550 Keine Berechtigung: /srv/d/not empty",
                false,
            ),
        ] {
            let on = Beside {
                dele_link,
                rmd_link,
                resolves,
                ..on
            };
            // The folder's owner lets others create files, but not delete those of somebody else (sticky bit); or not
            // even that.
            for (moved, mkd) in [
                (false, BESIDE.mkd),
                (true, BESIDE.mkd),
                (false, "550 no"),
                (true, "550 no"),
            ] {
                let (result, seen) = delete_beside_link(Beside { mkd, ..on }, moved).await;
                assert_link_not_entered(on, &seen);
                assert!(seen.contains(&format!("DELE /d/{}", on.link)), "{seen:?}");
                assert!(sub_is_gone(&seen), "{seen:?}");
                let denied =
                    rmd_link.contains("ermi") && rmd_link.contains(':') && on.link == "link";
                if dele_link == "250 ok" {
                    assert_eq!(result, Ok(true));
                } else if moved && denied {
                    // Kept like any folder that cannot be removed.
                    assert_eq!(result, Ok(false));
                } else {
                    let error = result.unwrap_err();
                    let named = format!(r#""names":"{}""#, on.link);
                    assert!(error.contains(&named), "{error}");
                    let elsewhere = error.contains("err.ftp.folderElsewhere");
                    assert_eq!(elsewhere, !denied, "{error}");
                }
            }
        }
    }

    /// Servers whose words for a full folder are not known in advance: their own words, taken from a temporary folder,
    /// tell a folder from a link.
    #[tokio::test]
    async fn folder_delete_learns_the_servers_words() {
        for moved in [false, true] {
            for (full, file, rmd_link) in [
                (
                    "550 {}: Das Verzeichnis ist nicht leer",
                    "550 {}: Ist kein Verzeichnis",
                    "550 link: Keine Berechtigung",
                ),
                (
                    "550 Das Verzeichnis ist nicht leer.",
                    "550 Der Verzeichnisname ist ungültig.",
                    "550 Zugriff verweigert",
                ),
                // The same words without the right to delete the folder, which the renaming shows.
                (
                    "450 Can't remove directory.",
                    "550 Not a valid directory.",
                    "450 Can't remove directory.",
                ),
            ] {
                let on = Beside {
                    full,
                    file,
                    rmd_link,
                    ..BESIDE
                };
                let (result, seen) = delete_beside_link(on, moved).await;
                assert_link_not_entered(on, &seen);
                assert!(sub_is_gone(&seen), "{seen:?}");
                // Learned once for all folders.
                let made = seen.iter().filter(|c| c.starts_with("MKD ")).count();
                assert_eq!(made, 1, "{seen:?}");
                let error = result.unwrap_err();
                assert!(error.contains(r#""names":"link""#), "{error}");
                // The link can go: so does everything.
                let on = Beside {
                    dele_link: "250 ok",
                    ..on
                };
                let (result, seen) = delete_beside_link(on, moved).await;
                assert_eq!(result, Ok(true), "{seen:?}");
            }
        }
    }

    /// The same words for every refusal prove nothing, and neither does a server that lets nothing be created: no
    /// folder is entered.
    #[tokio::test]
    async fn folder_delete_stops_where_the_server_tells_nothing() {
        let same = Beside {
            full: "550 {}: failed",
            file: "550 {}: failed",
            rmd_link: "550 link: failed",
            ..BESIDE
        };
        let no_stor = Beside {
            full: "550 voll",
            stor: "553 no",
            ..BESIDE
        };
        for on in [same, no_stor] {
            for moved in [false, true] {
                let (result, seen) = delete_beside_link(on, moved).await;
                assert_link_not_entered(on, &seen);
                assert!(
                    !seen.iter().any(|c| c.starts_with("DELE /d/sub/")),
                    "{seen:?}"
                );
                assert!(result.unwrap_err().contains("err.ftp.folderElsewhere"));
            }
        }
    }

    /// vsftpd has one text for every refused RMD, but its listing shows links as such and its PWD resolves them.
    #[tokio::test]
    async fn folder_delete_works_on_vsftpd() {
        const FAILED: &str = "550 Remove directory operation failed.";
        let on = Beside {
            full: FAILED,
            file: FAILED,
            rmd_link: FAILED,
            resolves: true,
            ..BESIDE
        };
        for moved in [false, true] {
            let (_, seen) = delete_beside_link(on, moved).await;
            assert_link_not_entered(on, &seen);
            assert!(sub_is_gone(&seen), "{seen:?}");
            assert!(!seen.iter().any(|c| c.starts_with("MKD ")), "{seen:?}");
        }
    }

    /// FileZilla Server and BusyBox say the same of a full folder and of a file (the former on Windows), so nothing could
    /// be learned: the renaming decides.
    #[tokio::test]
    async fn folder_delete_works_where_full_folders_have_no_text() {
        const FILEZILLA: Beside = Beside {
            full: "550 Unknown error",
            file: "550 Unknown error",
            ..BESIDE
        };
        const BUSYBOX: Beside = Beside {
            full: "550 Error",
            file: "550 Error",
            ..BESIDE
        };
        for moved in [false, true] {
            for (on, dele_link, rmd_link, rename_link) in [
                (FILEZILLA, "250 ok", "250 ok", "250 ok"),
                (BUSYBOX, "250 ok", "250 ok", "250 ok"),
                // FileZilla Server on Linux, should the link ever be listed as a folder.
                (
                    FILEZILLA,
                    "550 no",
                    "550 Couldn't open the directory",
                    "250 ok",
                ),
                (FILEZILLA, "550 no", "550 Permission denied", "553 no"),
                (FILEZILLA, "550 no", "550 Unknown error", "553 no"),
                (BUSYBOX, "550 no", "550 Error", "553 no"),
            ] {
                let on = Beside {
                    dele_link,
                    rmd_link,
                    rename_link,
                    ..on
                };
                let (result, seen) = delete_beside_link(on, moved).await;
                assert_link_not_entered(on, &seen);
                assert!(sub_is_gone(&seen), "{seen:?}");
                assert_eq!(result == Ok(true), dele_link == "250 ok", "{result:?}");
            }
        }
    }

    /// Without an answer the folder may already have its other name, which the error then says.
    #[tokio::test]
    async fn folder_delete_names_a_folder_lost_while_renaming() {
        let on = Beside {
            rmd_link: "550 Unknown error",
            rename_link: "",
            ..BESIDE
        };
        for moved in [false, true] {
            let (result, seen) = delete_beside_link(on, moved).await;
            assert_link_not_entered(on, &seen);
            let error = result.unwrap_err();
            assert!(ends_session(&error), "{error}");
            assert!(error.starts_with("err.ftp.originalMoved|"), "{error}");
            assert!(error.contains("/d/link.xaxa-"), "{error}");
        }
    }

    /// `sub` in the same tree is emptied and removed as before, without anything created beside it.
    #[tokio::test]
    async fn folder_delete_empties_a_real_subfolder() {
        for (moved, slash) in [(false, false), (true, false), (false, true), (true, true)] {
            let on = Beside {
                dele_link: "250 ok",
                slash,
                ..BESIDE
            };
            let (result, seen) = delete_beside_link(on, moved).await;
            assert_eq!(result, Ok(true), "{seen:?}");
            let deletes = seen.iter().rev().take(3).rev().collect::<Vec<_>>();
            assert_eq!(deletes, ["DELE /d/sub/x", "RMD /d/sub", "RMD /d"]);
            assert!(!seen.iter().any(|c| c.starts_with("MKD ")), "{seen:?}");
        }
    }

    /// The probe needs a data connection. One the server refuses changes the mode of the connection, as everywhere, and
    /// leaves no temporary folder.
    #[tokio::test]
    async fn folder_delete_reports_a_refused_data_connection() {
        let on = Beside {
            full: "550 voll",
            stor: "425 Cannot open data connection.",
            ..BESIDE
        };
        let (result, seen) = delete_beside_link(on, false).await;
        assert_eq!(reply_code(&result.unwrap_err()), Some(425), "{seen:?}");
    }

    /// A folder delete goes on past an entry the server refuses and names it at the end.
    #[tokio::test]
    async fn folder_delete_reports_what_it_could_not_delete() {
        let emptied = AtomicBool::new(false);
        let (addr, server) = fake_server(logged_in(with_folders(
            str::to_string,
            move |cmd| match cmd {
                "LIST -a /d" => (
                    "150",
                    vec![
                        "-rw-r--r-- 1 a a 1 Jan 15 10:30 locked",
                        "-rw-r--r-- 1 a a 1 Jan 15 10:30 free",
                        "drwxr-xr-x 1 a a 1 Jan 15 10:30 sub",
                    ],
                ),
                "LIST -a /d/sub" => ("150", vec!["-rw-r--r-- 1 a a 1 Jan 15 10:30 x"]),
                "DELE /d/free" => ("250 ok", vec![]),
                "DELE /d/sub/x" => {
                    emptied.store(true, Ordering::Relaxed);
                    ("250 ok", vec![])
                }
                "RMD /d/sub" if emptied.load(Ordering::Relaxed) => ("250 ok", vec![]),
                "RMD /d" | "RMD /d/sub" => ("550 Directory not empty", vec![]),
                _ => ("550 no", vec![]),
            },
        )))
        .await;
        let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
            .await
            .unwrap();
        let (listing, closed) = (session.listing.clone(), watch::channel(false).0);
        let FtpStream::Plain(s) = &mut session.stream else {
            panic!("plain FTP");
        };
        let op = Op::silent();
        let error = remove_path(s, &listing, &closed, "/d", true, &op, None)
            .await
            .unwrap_err();
        assert!(error.starts_with("err.fs.removePartial|"), "{error}");
        // The folder itself stays because of the file: only the file is named.
        assert!(error.contains(r#""names":"locked""#), "{error}");
        drop(session);
        let seen = server.await.unwrap();
        assert!(seen.iter().any(|c| c == "RMD /d/sub"), "{seen:?}");
    }

    #[tokio::test]
    async fn list_all_falls_back_when_the_server_ignores_or_rejects_it() {
        // `-a /d` taken for a path name: empty listing, so plain LIST is checked and kept.
        let (counts, mode, seen) = list_twice(
            |cmd| match cmd {
                "LIST /d" => ("150", vec![FILE_LINE]),
                _ => ("150", vec![]),
            },
            ListCommand::ListAll,
        )
        .await;
        assert_eq!((counts, mode), (vec![1, 1], ListCommand::List));
        assert_eq!(seen, ["LIST -a /d", "LIST /d", "LIST /d"]);

        // A transient-looking 450 for `-a /d` also falls back.
        let (counts, mode, _) = list_twice(
            |cmd| match cmd {
                "LIST /d" => ("150", vec![FILE_LINE]),
                _ => ("450 no such file", vec![]),
            },
            ListCommand::ListAll,
        )
        .await;
        assert_eq!((counts, mode), (vec![1, 1], ListCommand::List));

        // A really empty folder keeps `LIST -a`.
        let (counts, mode, _) = list_twice(|_| ("150", vec![]), ListCommand::ListAll).await;
        assert_eq!((counts, mode), (vec![0, 0], ListCommand::ListAll));
    }

    /// Without a data connection a folder is not empty, and a file in it is not unknown.
    #[tokio::test]
    async fn a_refused_data_connection_is_never_an_answer() {
        for refused in ["425 no data connection", "522 use EPSV"] {
            let (addr, _server) = fake_server(logged_in(move |cmd| match cmd {
                "LIST -a /d" => ("150", vec![]),
                "PWD" => ("257 \"/\"", vec![]),
                c if c.starts_with("CWD ") => ("250 ok", vec![]),
                _ => (refused, vec![]),
            }))
            .await;
            let mut session = open_session(&test_params(addr, Protocol::Ftp, data_mode(false)))
                .await
                .unwrap();
            let (listing, closed) = (session.listing.clone(), watch::channel(false).0);
            let FtpStream::Plain(s) = &mut session.stream else {
                panic!("plain FTP");
            };
            let code = refused[..3].parse().ok();
            let listed = list_dir(s, &listing, &closed, "/d").await;
            assert_eq!(reply_code(&listed.unwrap_err()), code);
            let entry = remote_entry(s, &listing, &closed, "/e/a").await;
            assert_eq!(reply_code(&entry.unwrap_err()), code);
        }
    }

    /// vsftpd lists a folder that is missing or not readable, and a file, like an empty folder: the refused CWD is
    /// reported instead. A folder that is really empty still opens.
    #[tokio::test]
    async fn an_empty_listing_is_checked_with_cwd() {
        for (command, cwd, expected) in [
            (ListCommand::ListAll, "250 ok", None),
            (ListCommand::List, "250 ok", None),
            (ListCommand::List, "500 unknown", None),
            (
                ListCommand::ListAll,
                "550 Failed to change directory.",
                Some("err.ftp.unavailable"),
            ),
            (
                ListCommand::List,
                "550 Failed to change directory.",
                Some("err.ftp.unavailable"),
            ),
        ] {
            let (addr, _server) = fake_server(move |cmd| match cmd {
                "PWD" => ("257 \"/\"", vec![]),
                "CWD /" => ("250 ok", vec![]),
                c if c.starts_with("CWD ") => (cwd, vec![]),
                _ => ("150", vec![]),
            })
            .await;
            let mut stream = AsyncFtpStream::connect(&addr).await.unwrap();
            let listing = StdMutex::new(Listing::new(command, false));
            let closed = watch::channel(false).0;
            let result = list_dir(&mut stream, &listing, &closed, "/d").await;
            let error = result.as_ref().err().and_then(|e| e.split('|').next());
            assert_eq!(error, expected, "{command:?} {cwd}: {result:?}");
            assert!(result.is_err() || result.unwrap().is_empty());
        }
    }

    #[test]
    fn list_lines_of_other_servers_and_text_that_is_no_entry() {
        let parse = |line| parse_list_line("/d", line).map(|e| (e.kind, e.name, e.size));
        for (line, kind, name, size) in [
            (
                "drwxr-xr-x+ 2 alice users 4096 Nov 5 2018 acl dir",
                EntryKind::Dir,
                "acl dir",
                4096,
            ),
            (
                "drwxr-xr-x. 2 alice users 4096 Nov 5 2018 selinux",
                EntryKind::Dir,
                "selinux",
                4096,
            ),
            (
                "lrwxrwxrwx+ 1 alice users 4 Nov 5 2018 ln -> dest",
                EntryKind::Symlink,
                "ln",
                4,
            ),
            (
                "drwxr-xr-x 1 ftp 0 Jan 01 12:00 no group",
                EntryKind::Dir,
                "no group",
                0,
            ),
            (
                "drwxr-xr-x 2 alice users 4096 2024-01-01 00:00 iso",
                EntryKind::Dir,
                "iso",
                4096,
            ),
            (
                "drwxr-xr-x 2 alice users 4096 Mai 5 2018 german",
                EntryKind::Dir,
                "german",
                4096,
            ),
            (
                "04-08-2014  03:09PM       <DIR>          docs",
                EntryKind::Dir,
                "docs",
                0,
            ),
            (
                "04-08-2014  03:09PM                 8192 a b.txt",
                EntryKind::File,
                "a b.txt",
                8192,
            ),
            (
                "04-08-14  15:09       <DIR>          day",
                EntryKind::Dir,
                "day",
                0,
            ),
            (
                "2024-01-31  15:09                 1,234 n.txt",
                EntryKind::File,
                "n.txt",
                1234,
            ),
        ] {
            assert_eq!(parse(line), Some((kind, name.to_string(), size)), "{line}");
        }
        // The date is read behind the mark too.
        let marked = parse_list_line("/d", "-rw-r--r--+ 1 a users 1 Nov 5 2018 f").unwrap();
        assert!(marked.mtime.is_some() && marked.perms == Some(0o644));
        for line in [
            "ftpd: /d/x: Permission denied",
            "some banner text",
            "ftpd: error 550 not a file",
            "+i8388621.48594,m825718503,r,s280,\teplf.txt",
            "226 files: 12 listed here",
        ] {
            assert_eq!(parse(line), None, "{line}");
        }
    }

    /// Only a refused login asks for another password (and ends the automatic reconnect, so that no account gets
    /// locked): not a connection that drops, a server that wants TLS, or one with another problem.
    #[tokio::test]
    async fn login_failures_are_told_apart() {
        for (reply, key) in [
            ("530 Login incorrect.", "err.ftp.auth"),
            ("430 Invalid username or password", "err.ftp.auth"),
            ("", "err.ftp.connect"),
            (
                "530 Non-anonymous sessions must use encryption.",
                "err.ftp.tlsRequired",
            ),
            (
                "550 SSL/TLS required on the control channel",
                "err.ftp.tlsRequired",
            ),
            (
                "421 Cleartext sessions are not accepted. Use TLS.",
                "err.ftp.tlsRequired",
            ),
            ("530 Too many connections", "err.ftp.tooManyConnections"),
            ("500 OOPS: cannot change directory", "err.ftp.error"),
        ] {
            for at in ["USER", "PASS"] {
                let (addr, _server) = fake_server(move |cmd| match cmd {
                    c if c.starts_with(at) => (reply, vec![]),
                    _ => ("331 password please", vec![]),
                })
                .await;
                let params = test_params(addr, Protocol::Ftp, data_mode(false));
                let error = open_session(&params).await.err().unwrap();
                assert_eq!(error.split('|').next(), Some(key), "{at}: {reply}: {error}");
            }
        }
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn passive_connect_gives_up_on_a_silent_port() {
        // Linux drops SYNs to a listener whose accept queue is full, like a firewall dropping the passive ports.
        let socket = tokio::net::TcpSocket::new_v4().unwrap();
        socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let listener = socket.listen(0).unwrap();
        let addr = listener.local_addr().unwrap();
        let mut queued = Vec::new();
        while let Ok(Ok(stream)) =
            tokio::time::timeout(DATA_CONNECT_TIMEOUT, tokio::net::TcpStream::connect(addr)).await
        {
            queued.push(stream);
        }
        let started = Instant::now();
        let Err(e) = passive_connect(addr, data_mode(false)).await else {
            panic!("connected to a full accept queue");
        };
        assert!(started.elapsed() < DATA_CONNECT_TIMEOUT * 2);
        assert!(ftp_err(e).starts_with("err.ftp.dataUnreachable|"));
    }

    #[tokio::test]
    async fn unimplemented_mlsd_falls_back_to_list() {
        let (counts, mode, seen) = list_twice(
            |cmd| match cmd {
                "MLSD /d" => ("502 not implemented", vec![]),
                _ => ("150", vec![FILE_LINE]),
            },
            ListCommand::Mlsd,
        )
        .await;
        assert_eq!((counts, mode), (vec![1, 1], ListCommand::ListAll));
        assert_eq!(seen, ["MLSD /d", "LIST -a /d", "LIST -a /d"]);
    }

    #[tokio::test]
    async fn ftp_hash_uses_sha256_and_rejects_other_algorithms() {
        let (addr, _server) = fake_server(|cmd| match cmd {
            "FEAT" => ("211-Features:\r\n HASH SHA-256;SHA-1*;\r\n211 End", vec![]),
            "OPTS HASH SHA-256" => ("200 SHA-256", vec![]),
            "HASH /a b" => ("213 SHA-256 0-3 ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad /a b", vec![]),
            "HASH /other" => ("213 SHA-1 0-3 abc /other", vec![]),
            _ => ("501 no", vec![]),
        }).await;
        let mut stream = AsyncFtpStream::connect(&addr).await.unwrap();
        assert!(negotiate(&mut stream, false).await.unwrap().2);
        assert_eq!(
            ftp_sha256(&mut stream, "/a b").await.unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            ftp_sha256(&mut stream, "/other").await.unwrap_err(),
            "err.fs.checksumUnsupported"
        );
        assert_eq!(
            ftp_sha256(&mut stream, "/a\r\nNOOP").await.unwrap_err(),
            "err.fs.invalidPath"
        );
    }

    #[tokio::test]
    async fn negotiate_ignores_refusals_but_not_a_closing_server() {
        let (addr, _server) = fake_server(|cmd| match cmd {
            "FEAT" => (
                "211-Features:\r\n MLST type*;size*;\r\n UTF8\r\n211 End",
                vec![],
            ),
            _ => ("501 no", vec![]),
        })
        .await;
        let mut stream = AsyncFtpStream::connect(&addr).await.unwrap();
        let (listing, _, _) = negotiate(&mut stream, false).await.unwrap();
        assert_eq!(listing.lock().unwrap().command, ListCommand::Mlsd);

        let (addr, _server) = fake_server(|_| ("500 unknown command", vec![])).await;
        let mut stream = AsyncFtpStream::connect(&addr).await.unwrap();
        let (listing, _, _) = negotiate(&mut stream, false).await.unwrap();
        assert_eq!(listing.lock().unwrap().command, ListCommand::ListAll);

        let (addr, _server) = fake_server(|_| ("421 too many connections", vec![])).await;
        let mut stream = AsyncFtpStream::connect(&addr).await.unwrap();
        assert!(negotiate(&mut stream, false).await.is_err());
    }

    #[test]
    fn connect_request_deserialization_defaults() {
        let req: FtpConnectRequest = serde_json::from_value(serde_json::json!({
            "host": "ftp.example.com",
            "port": 21,
            "protocol": "ftpes",
            "username": "alice",
            "profileId": null,
            "secret": "pw",
            "saveSecret": false
        }))
        .unwrap();
        assert_eq!(req.host, "ftp.example.com");
        assert_eq!(req.port, 21);
        assert_eq!(req.protocol, Protocol::Ftpes);
        assert_eq!(req.username, "alice");
        assert!(!req.ftp_active);

        let req: FtpConnectRequest = serde_json::from_value(serde_json::json!({
            "host": "ftp.example.com", "port": 21, "protocol": "ftp", "username": "alice",
            "profileId": null, "secret": null, "saveSecret": false, "ftpActive": true
        }))
        .unwrap();
        assert!(req.ftp_active);
    }

    #[tokio::test]
    async fn refused_auth_tls_reports_missing_tls_support() {
        // vsftpd without TLS refuses AUTH TLS before login.
        let (addr, server) = fake_server(|cmd| match cmd {
            "AUTH TLS" => ("530 Please login with USER and PASS.", vec![]),
            _ => ("500 unexpected", vec![]),
        })
        .await;
        let params = test_params(addr, Protocol::Ftpes, data_mode(false));
        let e = open_session(&params).await.err().unwrap();
        assert_eq!(e, "err.ftp.tlsUnsupported");
        // No login is attempted over the plain connection.
        assert_eq!(server.await.unwrap(), ["AUTH TLS"]);

        // Handshake failures and a closing server keep the TLS error with its detail.
        let e = ftp_secure_err(FtpError::SecureError("bad certificate".into()), true);
        assert!(e.starts_with("err.ftp.tls|") && e.contains("bad certificate"));
        let closing = suppaftp::types::Response::new(Status::NotAvailable, b"421 bye".to_vec());
        assert!(
            ftp_secure_err(FtpError::UnexpectedResponse(closing), false)
                .starts_with("err.ftp.tls|")
        );
        // PROT P refused after a successful handshake: a TLS error, never "use plain FTP".
        let refused = suppaftp::types::Response::new(Status::BadSequence, b"503 no".to_vec());
        assert!(
            ftp_secure_err(FtpError::UnexpectedResponse(refused), true).starts_with("err.ftp.tls|")
        );
    }

    /// Control-connection certificate of the FTPS data-connection test (self-signed, `ftp.example.com`).
    const CONTROL_CERT: &str = "-----BEGIN CERTIFICATE-----
MIIBhjCCASygAwIBAgIUYhPd2dNJnybP7g6cayUFLCZVOF4wCgYIKoZIzj0EAwIw
GjEYMBYGA1UEAwwPZnRwLmV4YW1wbGUuY29tMCAXDTI2MTIxMzE4MDI0NloYDzIx
MjYxMTE5MTgwMjQ2WjAaMRgwFgYDVQQDDA9mdHAuZXhhbXBsZS5jb20wWTATBgcq
hkjOPQIBBggqhkjOPQMBBwNCAAQQa8KPT3JoBpP9aCaEXGxA11udhLtTlwSAfpbs
mpVvBolxcC5rVN4kKp21NbE7affVIixslTnyCEA7AdrwlLCwo04wTDAdBgNVHQ4E
FgQUOwvubwXwOVYBJ4ehBm0nwKaAr3QwDwYDVR0TAQH/BAUwAwEB/zAaBgNVHREE
EzARgg9mdHAuZXhhbXBsZS5jb20wCgYIKoZIzj0EAwIDSAAwRQIgbo8lr4OZKs1w
7YBaKu9ZO9b0FNUL6fvex0Y282CS7gkCIQDO/5/Z6xB5Q2COC/3f98soatqB4hdg
4dHqhAtar34VDA==
-----END CERTIFICATE-----";
    const CONTROL_KEY: &str = "-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg7CNIWyMMPBwqPUfL
skFoH26v0JI9PPF+Uln5vGPYyDGhRANCAAQQa8KPT3JoBpP9aCaEXGxA11udhLtT
lwSAfpbsmpVvBolxcC5rVN4kKp21NbE7affVIixslTnyCEA7AdrwlLCw
-----END PRIVATE KEY-----";

    /// A TLS server presenting CONTROL_CERT, and its fingerprint.
    fn control_acceptor() -> (tokio_rustls::TlsAcceptor, String) {
        use rustls::pki_types::pem::PemObject;
        use rustls::pki_types::{CertificateDer, PrivateKeyDer};
        let cert = CertificateDer::from_pem_slice(CONTROL_CERT.as_bytes()).unwrap();
        let fingerprint = cert_fingerprint(&cert);
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let config = rustls::ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(
                vec![cert],
                PrivateKeyDer::from_pem_slice(CONTROL_KEY.as_bytes()).unwrap(),
            )
            .unwrap();
        (
            tokio_rustls::TlsAcceptor::from(Arc::new(config)),
            fingerprint,
        )
    }

    /// Implicit-FTPS server whose control connection presents CONTROL_CERT and whose data connections use `data`
    /// (a separate TLS server: always a full handshake, nothing to resume). With `reset` they are reset right after the
    /// handshake, and that is the reply.
    async fn ftps_server(
        data: tokio_rustls::TlsAcceptor,
        reset: Option<&'static str>,
    ) -> (String, String) {
        use tokio::io::AsyncBufReadExt;
        let (control, fingerprint) = control_acceptor();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let (read, mut write) = tokio::io::split(control.accept(tcp).await.unwrap());
            let mut lines = tokio::io::BufReader::new(read).lines();
            let mut pasv = None;
            write.write_all(b"220 ready\r\n").await.unwrap();
            while let Ok(Some(line)) = lines.next_line().await {
                let answer = match line.split(' ').next().unwrap_or_default() {
                    "USER" => "331 password please".to_string(),
                    "PASS" => "230 logged in".to_string(),
                    "PBSZ" | "PROT" | "TYPE" => "200 ok".to_string(),
                    "ABOR" => "226 nothing to abort".to_string(),
                    "PASV" => {
                        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                        let p = l.local_addr().unwrap().port();
                        pasv = Some(l);
                        format!(
                            "227 Entering Passive Mode (127,0,0,1,{},{})",
                            p >> 8,
                            p & 0xff
                        )
                    }
                    "LIST" | "STOR" => {
                        write.write_all(b"150 here\r\n").await.unwrap();
                        let (tcp, _) = pasv.take().unwrap().accept().await.unwrap();
                        if reset.is_some() {
                            let tls = data.accept(tcp).await.unwrap();
                            // Dropped, it sends a reset instead of an orderly end.
                            tls.get_ref().0.set_zero_linger().unwrap();
                        } else if let Ok(mut tls) = data.accept(tcp).await {
                            let _ = tls.write_all(format!("{FILE_LINE}\r\n").as_bytes()).await;
                            let _ = tls.shutdown().await;
                        }
                        reset.unwrap_or("226 done").to_string()
                    }
                    _ => "500 unknown".to_string(),
                };
                if write
                    .write_all(format!("{answer}\r\n").as_bytes())
                    .await
                    .is_err()
                {
                    break;
                }
            }
        });
        (addr, fingerprint)
    }

    /// WinSCP 6.7.2 fixed data connections that accepted any certificate after a full TLS handshake. Here the data
    /// connection goes through the same verifier as the control connection: the pinned control certificate does
    /// not let a different data certificate through.
    #[tokio::test]
    async fn ftps_data_connection_verifies_its_own_certificate() {
        let list = async |data| {
            let (addr, control_fp) = ftps_server(data, None).await;
            let mode = data_mode(false);
            let mut params = test_params(addr, Protocol::Ftps, mode.clone());
            params.cert_pin = Some(control_fp);
            let mut session = open_session(&params).await.unwrap();
            list_in_mode(&mut session, &mode).await
        };
        // Same certificate on the data connection: the listing arrives.
        assert_eq!(list(control_acceptor().0).await, Ok(1));
        // A different, untrusted certificate: refused.
        let err = list(crate::rdp::tls_fixture().0).await.unwrap_err();
        assert!(err.contains("UnknownIssuer"), "{err}");
    }

    /// With TLS 1.3 the client is through the handshake before the server looks whether the session was resumed: its
    /// refusal is a reset connection first. The reply that follows switches to TLS 1.2; any other changes nothing.
    #[tokio::test]
    async fn a_data_connection_reset_after_the_handshake_is_reported_with_its_reply() {
        for (reply, code) in [
            ("425 Unable to build data connection", Some(425)),
            ("522 session reuse required", Some(522)),
            // A cut connection, which is no refusal.
            ("426 Connection closed", None),
            ("226 done", None),
        ] {
            let open = async || {
                let (addr, fingerprint) = ftps_server(control_acceptor().0, Some(reply)).await;
                let mode = data_mode(false);
                let mut params = test_params(addr, Protocol::Ftps, mode.clone());
                params.cert_pin = Some(fingerprint);
                (open_session(&params).await.unwrap(), mode)
            };
            let closed = watch::channel(false).0;

            // The reset is there before the upload ends.
            let (mut session, _) = open().await;
            let FtpStream::Tls(s) = &mut session.stream else {
                panic!("FTPS");
            };
            let mut transfer = s.put_with_stream("/d/a").await.unwrap();
            assert!(transfer.read(&mut [0; 8]).await.is_err());
            let error = finish_upload(s, &closed, transfer).await.unwrap_err();
            assert_eq!(reply_code(&error), code, "{error}");
            assert_eq!(ends_session(&error), code.is_none(), "{error}");

            // Whenever it comes, the server is remembered.
            let switches = matches!(code, Some(425 | 522));
            for upload in [true, false] {
                let (mut session, mode) = open().await;
                let error = if upload {
                    in_mode(&mut session, &closed, &mode, || {
                        async |session: &mut FtpSession, closed: &watch::Sender<bool>| {
                            let FtpStream::Tls(s) = &mut session.stream else {
                                panic!("FTPS");
                            };
                            store_bytes(s, closed, "/d/a", &[7; 5000]).await
                        }
                    })
                    .await
                    .err()
                } else {
                    list_in_mode(&mut session, &mode).await.err()
                };
                let tls12 = mode.server(|s| s.tls12);
                assert_eq!(tls12, switches.then_some(true), "{upload} {error:?}");
                if switches {
                    assert!(error.unwrap().starts_with("err.ftp.connectionLost|"));
                }
            }
        }
    }

    #[test]
    fn untrusted_cert_error_carries_the_prompt_details() {
        let mut params = test_params("127.0.0.1:990".into(), Protocol::Ftps, data_mode(false));
        let rejected = RejectedSlot::default();
        assert_eq!(cert_untrusted_err(&params, &rejected), None);
        params.cert_pin = Some("OLD".into());
        *rejected.lock().unwrap() = Some(RejectedCert {
            fingerprint: "NEW".into(),
            reason: "expired",
        });
        let e = cert_untrusted_err(&params, &rejected).unwrap();
        let (key, json) = e.split_once('|').unwrap();
        assert_eq!(key, "err.ftp.certUntrusted");
        let v: serde_json::Value = serde_json::from_str(json).unwrap();
        assert_eq!(
            v,
            serde_json::json!({"host": "127.0.0.1", "port": "990", "fingerprint": "NEW",
                "reason": "expired", "previous": "OLD"})
        );
    }

    #[test]
    fn tls_connector_builds_for_system_and_pinned_paths() {
        for pin in [None, Some(cert_fingerprint(b"x"))] {
            assert!(build_tls_connector(pin, false).is_ok());
        }
    }
}
