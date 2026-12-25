//! Port forwarding: local (-L), remote/reverse (-R) and dynamic SOCKS5 (-D), over SSH direct-tcpip and tcpip-forward.
use std::collections::HashMap;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::{JoinHandle, JoinSet};

use crate::agent_broker::AgentBroker;
use crate::agent_broker::pool::InUse;
use crate::ssh::{self, SshHandle, SshState, WideWindow};
use crate::types::CmdResult;

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum ForwardKind {
    Local,
    #[serde(rename = "remote")]
    Remote,
    Dynamic,
}

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ForwardSpec {
    pub(crate) kind: ForwardKind,
    pub(crate) bind_host: String,
    pub(crate) bind_port: u32,
    pub(crate) dest_host: Option<String>,
    pub(crate) dest_port: Option<u32>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ActiveForward {
    id: String,
    conn_id: String,
    spec: ForwardSpec,
    #[serde(flatten)]
    traffic: Traffic,
}

#[derive(Default, Clone)]
pub(crate) struct Traffic(Arc<Counters>);

#[derive(Default)]
struct Counters {
    /// Up and down
    bytes: [AtomicU64; 2],
    /// Why the last connection through the tunnel failed (cleared by one that works)
    error: Mutex<Option<String>>,
    /// Clients that have not taken what the server sent
    waiting: AtomicUsize,
    /// The connection's `WideWindow` counter
    downloads: Option<Arc<AtomicUsize>>,
}

/// Counts a client in `Counters::waiting` until dropped, also when the tunnel is stopped meanwhile.
struct Waiting<'a>(&'a AtomicUsize);

impl<'a> Waiting<'a> {
    fn new(count: &'a AtomicUsize) -> Self {
        count.fetch_add(1, Ordering::Relaxed);
        Self(count)
    }
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

impl Traffic {
    fn new(ssh: &SshState, conn_id: &str) -> Self {
        Self(Arc::new(Counters {
            downloads: ssh.downloads(conn_id),
            ..Default::default()
        }))
    }

    pub(crate) fn failed(&self, host: &str, port: u16, error: impl std::fmt::Display) {
        *self.0.error.lock().unwrap() = Some(crate::err!(
            "err.forward.unreachable",
            target = format!("{host}:{port}"),
            error = error
        ));
    }

    pub(crate) fn worked(&self) {
        *self.0.error.lock().unwrap() = None;
    }
}

impl Serialize for Traffic {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let bytes = self.0.bytes.each_ref().map(|n| n.load(Ordering::Relaxed));
        let mut fields = serializer.serialize_struct("Traffic", 2)?;
        fields.serialize_field("traffic", &bytes)?;
        fields.serialize_field("error", &*self.0.error.lock().unwrap())?;
        fields.end()
    }
}

async fn pump(
    mut reader: impl AsyncRead + Unpin,
    mut writer: impl AsyncWrite + Unpin,
    counter: &AtomicU64,
) -> io::Result<()> {
    let mut buffer = vec![0u8; 16384];
    loop {
        let count = reader.read(&mut buffer).await?;
        if count == 0 {
            return writer.shutdown().await;
        }
        writer.write_all(&buffer[..count]).await?;
        counter.fetch_add(count as u64, Ordering::Relaxed);
        writer.flush().await?;
    }
}

/// A download through a tunnel counts as large past this size, until it pauses for `BULK_PAUSE`.
const BULK: usize = 1024 * 1024;
const BULK_PAUSE: Duration = Duration::from_secs(1);

/// `pump` for what the server sends: notes a client that does not take it and widens the window for large downloads.
async fn pump_down(
    mut reader: impl AsyncRead + Unpin,
    mut writer: impl AsyncWrite + Unpin,
    counters: &Counters,
) -> io::Result<()> {
    let mut buffer = vec![0u8; 16384];
    let mut burst = 0;
    let mut wide = None;
    loop {
        let count = match tokio::time::timeout(BULK_PAUSE, reader.read(&mut buffer)).await {
            Ok(read) => read?,
            Err(_) => {
                (burst, wide) = (0, None);
                reader.read(&mut buffer).await?
            }
        };
        if count == 0 {
            return writer.shutdown().await;
        }
        burst += count;
        if burst > BULK && wide.is_none() {
            wide = counters.downloads.as_ref().map(WideWindow::new);
        }
        let waiting = Waiting::new(&counters.waiting);
        writer.write_all(&buffer[..count]).await?;
        drop(waiting);
        counters.bytes[1].fetch_add(count as u64, Ordering::Relaxed);
        writer.flush().await?;
    }
}

pub(crate) async fn relay(
    local: &mut (impl AsyncRead + AsyncWrite + Unpin),
    remote: &mut (impl AsyncRead + AsyncWrite + Unpin),
    traffic: &Traffic,
) -> io::Result<()> {
    let (lr, lw) = tokio::io::split(local);
    let (rr, rw) = tokio::io::split(remote);
    tokio::try_join!(
        pump(lr, rw, &traffic.0.bytes[0]),
        pump_down(rr, lw, &traffic.0)
    )?;
    Ok(())
}

enum EntryKind {
    LocalTask(JoinHandle<()>),
    Remote(Arc<RemoteForward>),
}

type RemoteCancel = Arc<
    dyn Fn(String, u32) -> futures_util::future::BoxFuture<'static, CmdResult<()>> + Send + Sync,
>;

struct RemoteForward {
    cancel: RemoteCancel,
    key: RemoteKey,
    stop: tokio::sync::Mutex<()>,
}

struct Entry {
    info: ActiveForward,
    kind: EntryKind,
}

type RemoteKey = (String, String, u32);
type RemoteTarget = (String, u16, tokio::sync::watch::Sender<bool>, Traffic);
type RemoteRoute = (String, u16, tokio::sync::watch::Receiver<bool>, Traffic);

#[derive(Default)]
pub struct ForwardState {
    inner: Mutex<HashMap<String, Entry>>,
    /// Remote (-R) forwarding targets: (conn_id, bind_host, bind_port) -> (dest_host, dest_port, cancel_tx).
    remote_targets: Mutex<HashMap<RemoteKey, RemoteTarget>>,
    /// -R requests being opened with port 0: pending count + notification (race prevention).
    pending_remote: Mutex<HashMap<String, (usize, Arc<tokio::sync::Notify>)>>,
}

struct PendingRemoteGuard<'a> {
    state: &'a ForwardState,
    conn_id: String,
}

impl<'a> PendingRemoteGuard<'a> {
    fn enter(state: &'a ForwardState, conn_id: &str) -> Self {
        let mut map = state.pending_remote.lock().unwrap();
        let entry = map
            .entry(conn_id.to_string())
            .or_insert_with(|| (0, Arc::new(tokio::sync::Notify::new())));
        entry.0 += 1;
        Self {
            state,
            conn_id: conn_id.to_string(),
        }
    }
}

impl Drop for PendingRemoteGuard<'_> {
    fn drop(&mut self) {
        let notify = {
            let mut map = self.state.pending_remote.lock().unwrap();
            let mut notify = None;
            if let Some(entry) = map.get_mut(&self.conn_id) {
                entry.0 = entry.0.saturating_sub(1);
                notify = Some(entry.1.clone());
                if entry.0 == 0 {
                    map.remove(&self.conn_id);
                }
            }
            notify
        };
        if let Some(n) = notify {
            n.notify_waiters();
        }
    }
}

impl ForwardState {
    /// Whether a client of the connection's tunnels leaves received bytes untaken: russh then stops reading the whole
    /// connection, so a late answer does not mean that the link is dead.
    pub(crate) fn stalled(&self, conn_id: &str) -> bool {
        self.inner.lock().unwrap().values().any(|e| {
            e.info.conn_id == conn_id && e.info.traffic.0.waiting.load(Ordering::Relaxed) > 0
        })
    }

    /// Called by ssh.rs `server_channel_open_forwarded_tcpip`: finds the local target for a remote connection.
    pub(crate) fn lookup_remote(
        &self,
        conn_id: &str,
        connected_address: &str,
        connected_port: u32,
    ) -> Option<RemoteRoute> {
        let targets = self.remote_targets.lock().unwrap();
        if let Some((host, port, cancel, traffic)) = targets.get(&(
            conn_id.to_string(),
            connected_address.to_string(),
            connected_port,
        )) {
            return (!*cancel.borrow())
                .then(|| (host.clone(), *port, cancel.subscribe(), traffic.clone()));
        }
        // If the address spelling differs (e.g. "" / "0.0.0.0") it matches only when the port belongs to a single forward;
        // with two -R on the same port at different addresses, traffic is not routed to an arbitrary target.
        let mut same_port = targets
            .iter()
            .filter(|((cid, _, port), _)| cid == conn_id && *port == connected_port);
        match (same_port.next(), same_port.next()) {
            (Some((_, (host, port, cancel, traffic))), None) if !*cancel.borrow() => {
                Some((host.clone(), *port, cancel.subscribe(), traffic.clone()))
            }
            _ => None,
        }
    }

    /// Waits until a `-R` request being opened with port 0 completes, then looks up the target.
    pub(crate) async fn lookup_remote_wait(
        &self,
        conn_id: &str,
        connected_address: &str,
        connected_port: u32,
    ) -> Option<RemoteRoute> {
        loop {
            if let Some(found) = self.lookup_remote(conn_id, connected_address, connected_port) {
                return Some(found);
            }
            let notify = {
                let map = self.pending_remote.lock().unwrap();
                map.get(conn_id).map(|(_, n)| n.clone())
            };
            let n = notify?;
            let notified = n.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if let Some(found) = self.lookup_remote(conn_id, connected_address, connected_port) {
                return Some(found);
            }
            let still_pending = {
                let map = self.pending_remote.lock().unwrap();
                map.get(conn_id)
                    .is_some_and(|(_, cur)| Arc::ptr_eq(cur, &n))
            };
            if !still_pending {
                continue;
            }
            if tokio::time::timeout(std::time::Duration::from_secs(5), notified)
                .await
                .is_err()
            {
                return self.lookup_remote(conn_id, connected_address, connected_port);
            }
        }
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ForwardClosed<'a> {
    forward_id: &'a str,
    error: Option<String>,
}

/// Called by ssh.rs when a connection closes: stops all forwards of that connection.
pub fn drop_conn(app: &AppHandle, state: &ForwardState, conn_id: &str) {
    {
        let mut targets = state.remote_targets.lock().unwrap();
        targets.retain(|(cid, _, _), (_, _, cancel, _)| {
            if cid == conn_id {
                cancel.send_replace(true);
                false
            } else {
                true
            }
        });
    }
    let mut map = state.inner.lock().unwrap();
    let ids: Vec<String> = map
        .iter()
        .filter(|(_, e)| e.info.conn_id == conn_id)
        .map(|(id, _)| id.clone())
        .collect();
    for id in ids {
        if let Some(e) = map.remove(&id) {
            let app = app.clone();
            match e.kind {
                EntryKind::LocalTask(task) => {
                    task.abort();
                    // The event is emitted after the listener (port) has actually closed.
                    tauri::async_runtime::spawn(async move {
                        let _ = task.await;
                        let error = Some("err.ssh.closed".into());
                        let _ = app.emit(
                            "forward-closed",
                            ForwardClosed {
                                forward_id: &id,
                                error,
                            },
                        );
                    });
                }
                EntryKind::Remote(_) => {
                    let error = Some("err.ssh.closed".into());
                    let _ = app.emit(
                        "forward-closed",
                        ForwardClosed {
                            forward_id: &id,
                            error,
                        },
                    );
                }
            }
        }
    }
}

/// Empty and "localhost" become 127.0.0.1 (safe default); IPv6 may also be written in brackets (`[::1]`).
pub(crate) fn parse_bind_host(h: &str) -> Option<IpAddr> {
    match h.trim() {
        "" | "localhost" => Some(IpAddr::V4(Ipv4Addr::LOCALHOST)),
        h => h
            .strip_prefix('[')
            .and_then(|x| x.strip_suffix(']'))
            .unwrap_or(h)
            .parse()
            .ok(),
    }
}

fn port(p: Option<u32>) -> CmdResult<u16> {
    p.and_then(|p| u16::try_from(p).ok())
        .filter(|p| *p > 0)
        .ok_or_else(|| "err.common.port".into())
}

/// Remote (-R) forward: the server listens on `bind_host:requested_port` (0: a port it picks) and opens
/// `forwarded-tcpip` channels that are routed to `dest` through `remote_targets`.
async fn start_remote_forward(
    ssh_state: &SshState,
    fwd_state: &ForwardState,
    handle: Arc<SshHandle>,
    conn_id: String,
    mut spec: ForwardSpec,
    (dest_host, dest_port): (String, u16),
    requested_port: u32,
) -> CmdResult<String> {
    let traffic = Traffic::new(ssh_state, &conn_id);
    let (cancel_tx, _) = tokio::sync::watch::channel(false);
    if requested_port > 0 {
        let mut targets = fwd_state.remote_targets.lock().unwrap();
        let key = (conn_id.clone(), spec.bind_host.clone(), requested_port);
        if targets.contains_key(&key) {
            return Err(crate::err!(
                "err.forward.inUse",
                addr = format!("{}:{}", spec.bind_host, requested_port)
            ));
        }
        targets.insert(
            key,
            (
                dest_host.clone(),
                dest_port,
                cancel_tx.clone(),
                traffic.clone(),
            ),
        );
    }
    // Drops the requested-port reservation when the request fails.
    let release = || {
        if requested_port > 0 {
            fwd_state.remote_targets.lock().unwrap().remove(&(
                conn_id.clone(),
                spec.bind_host.clone(),
                requested_port,
            ));
        }
    };
    let _pending_guard = if requested_port == 0 {
        Some(PendingRemoteGuard::enter(fwd_state, &conn_id))
    } else {
        None
    };
    let returned_port = match tokio::time::timeout(
        Duration::from_secs(15),
        handle.tcpip_forward(&spec.bind_host, requested_port),
    )
    .await
    {
        Ok(Ok(p)) => p,
        res => {
            release();
            let error = match res {
                Ok(Err(e)) => e.to_string(),
                _ => "timeout".into(),
            };
            return Err(crate::err!(
                "err.forward.listen",
                addr = format!("{}:{}", spec.bind_host, requested_port),
                error = error
            ));
        }
    };
    let actual_port = if requested_port == 0 || returned_port > 0 {
        returned_port
    } else {
        requested_port
    };
    if actual_port == 0 || actual_port > u32::from(u16::MAX) {
        release();
        let _ = cancel_remote(&handle, &spec.bind_host, actual_port).await;
        return Err(crate::err!(
            "err.forward.listen",
            addr = format!("{}:{}", spec.bind_host, requested_port),
            error = "err.forward.invalidPort"
        ));
    }
    if actual_port != requested_port {
        let occupied = {
            let mut targets = fwd_state.remote_targets.lock().unwrap();
            if requested_port > 0 {
                targets.remove(&(conn_id.clone(), spec.bind_host.clone(), requested_port));
            }
            let key = (conn_id.clone(), spec.bind_host.clone(), actual_port);
            if let std::collections::hash_map::Entry::Vacant(e) = targets.entry(key) {
                e.insert((dest_host, dest_port, cancel_tx, traffic.clone()));
                false
            } else {
                true
            }
        };
        if occupied {
            let _ = cancel_remote(&handle, &spec.bind_host, actual_port).await;
            return Err(crate::err!(
                "err.forward.inUse",
                addr = format!("{}:{}", spec.bind_host, actual_port)
            ));
        }
    }
    drop(_pending_guard);
    spec.bind_port = actual_port;

    let id = uuid::Uuid::new_v4().to_string();
    let bind_host = spec.bind_host.clone();
    let cancel: RemoteCancel = {
        let handle = handle.clone();
        Arc::new(move |host: String, port: u32| {
            let handle = handle.clone();
            Box::pin(async move { cancel_remote(&handle, &host, port).await })
        })
    };
    fwd_state.inner.lock().unwrap().insert(
        id.clone(),
        Entry {
            info: ActiveForward {
                traffic,
                id: id.clone(),
                conn_id: conn_id.clone(),
                spec,
            },
            kind: EntryKind::Remote(Arc::new(RemoteForward {
                cancel,
                key: (conn_id.clone(), bind_host.clone(), actual_port),
                stop: tokio::sync::Mutex::new(()),
            })),
        },
    );
    if ssh_state.handle(&conn_id).is_err() || handle.is_closed() {
        fwd_state.inner.lock().unwrap().remove(&id);
        fwd_state
            .remote_targets
            .lock()
            .unwrap()
            .remove(&(conn_id, bind_host.clone(), actual_port));
        let _ = cancel_remote(&handle, &bind_host, actual_port).await;
        return Err("err.ssh.notFound".into());
    }
    Ok(id)
}

#[tauri::command]
pub async fn forward_start(
    app: AppHandle,
    ssh_state: State<'_, SshState>,
    fwd_state: State<'_, ForwardState>,
    conn_id: String,
    mut spec: ForwardSpec,
) -> CmdResult<String> {
    let bind_port: u16 = if spec.kind == ForwardKind::Remote && spec.bind_port == 0 {
        0
    } else {
        port(Some(spec.bind_port))?
    };
    let bind_ip = parse_bind_host(&spec.bind_host).ok_or("err.forward.bindHost")?;
    if spec.kind == ForwardKind::Dynamic && !bind_ip.is_loopback() {
        return Err("err.forward.bindHost".into());
    }
    spec.bind_host = bind_ip.to_string();
    let dest = match spec.kind {
        ForwardKind::Local | ForwardKind::Remote => {
            let host = spec.dest_host.clone().unwrap_or_default();
            if !ssh::valid_host(&host) {
                return Err("err.forward.target".into());
            }
            Some((host, port(spec.dest_port)?))
        }
        ForwardKind::Dynamic => None,
    };
    let handle = ssh_state.handle(&conn_id)?;

    if spec.kind == ForwardKind::Remote {
        let dest = dest.expect("remote forward requires target");
        return start_remote_forward(
            &ssh_state,
            &fwd_state,
            handle,
            conn_id,
            spec,
            dest,
            u32::from(bind_port),
        )
        .await;
    }

    let listener = TcpListener::bind((bind_ip, bind_port))
        .await
        .map_err(|e| match e.kind() {
            io::ErrorKind::AddrInUse => crate::err!(
                "err.forward.inUse",
                addr = SocketAddr::from((bind_ip, bind_port))
            ),
            io::ErrorKind::PermissionDenied => {
                crate::err!("err.forward.permission", port = bind_port)
            }
            _ => crate::err!(
                "err.forward.listen",
                addr = SocketAddr::from((bind_ip, bind_port)),
                error = e
            ),
        })?;

    let id = uuid::Uuid::new_v4().to_string();
    let traffic = Traffic::new(&ssh_state, &conn_id);
    let handle_check = handle.clone();
    {
        let mut map = fwd_state.inner.lock().unwrap();
        let task = {
            let traffic = traffic.clone();
            let (app, id) = (app.clone(), id.clone());
            tokio::spawn(async move {
                let error = run_listener(listener, handle, dest, traffic).await;
                // If the entry still exists (not stopped), report that it closed.
                if app
                    .state::<ForwardState>()
                    .inner
                    .lock()
                    .unwrap()
                    .remove(&id)
                    .is_some()
                {
                    let _ = app.emit(
                        "forward-closed",
                        ForwardClosed {
                            forward_id: &id,
                            error: Some(error),
                        },
                    );
                }
            })
        };
        map.insert(
            id.clone(),
            Entry {
                info: ActiveForward {
                    traffic,
                    id: id.clone(),
                    conn_id: conn_id.clone(),
                    spec,
                },
                kind: EntryKind::LocalTask(task),
            },
        );
    }
    // If the SSH connection closed during bind, clean up the forward.
    if ssh_state.handle(&conn_id).is_err() || handle_check.is_closed() {
        let entry = fwd_state.inner.lock().unwrap().remove(&id);
        if let Some(Entry {
            kind: EntryKind::LocalTask(task),
            ..
        }) = entry
        {
            task.abort();
            let _ = task.await;
        }
        return Err("err.ssh.notFound".into());
    }
    Ok(id)
}

/// When the task is cancelled the JoinSet is dropped and all connection tasks are cancelled too.
async fn run_listener(
    listener: TcpListener,
    handle: Arc<SshHandle>,
    dest: Option<(String, u16)>,
    traffic: Traffic,
) -> String {
    const MAX_FORWARD_CONNS: usize = 128;
    let sem = Arc::new(tokio::sync::Semaphore::new(MAX_FORWARD_CONNS));
    let mut conns = JoinSet::new();
    loop {
        // Finished connection tasks are reaped every round: keep the JoinSet from growing under heavy traffic.
        while conns.try_join_next().is_some() {}
        let Ok(permit) = sem.clone().acquire_owned().await else {
            return String::new();
        };
        tokio::select! {
            r = listener.accept() => match r {
                Ok((sock, peer)) => {
                    // Small replies must not wait for the program's delayed acknowledgement (about 40 ms)
                    let _ = sock.set_nodelay(true);
                    let (handle, dest) = (handle.clone(), dest.clone());
                    let traffic=traffic.clone();
                    conns.spawn(async move {
                        let _permit = permit;
                        let _ = match dest {
                            Some((host, port)) => serve_local(sock, peer, &handle, host, port,&traffic).await,
                            None => serve_socks(sock, peer, &handle,&traffic).await,
                        };
                    });
                }
                Err(e) if matches!(
                    e.kind(),
                    io::ErrorKind::ConnectionAborted
                        | io::ErrorKind::ConnectionReset
                        | io::ErrorKind::Interrupted
                        | io::ErrorKind::WouldBlock
                ) => {}
                // On transient file descriptor errors such as EMFILE/ENFILE, wait briefly instead of dropping the whole forward.
                Err(_) => {
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
            },
            Some(_) = conns.join_next() => {}
        }
    }
}

async fn open_direct(
    handle: &SshHandle,
    host: String,
    port: u16,
    peer: SocketAddr,
) -> io::Result<russh::ChannelStream<russh::client::Msg>> {
    // An unresponsive target must not hold a connection permit (MAX_FORWARD_CONNS) indefinitely.
    tokio::time::timeout(
        crate::net::CONNECT_TIMEOUT,
        handle.channel_open_direct_tcpip(
            host,
            port.into(),
            peer.ip().to_string(),
            peer.port().into(),
        ),
    )
    .await
    .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "direct-tcpip timeout"))?
    .map(|ch| ch.into_stream())
    .map_err(io::Error::other)
}

async fn serve_local(
    mut sock: TcpStream,
    peer: SocketAddr,
    handle: &SshHandle,
    host: String,
    port: u16,
    traffic: &Traffic,
) -> io::Result<()> {
    let mut ch = match open_direct(handle, host.clone(), port, peer).await {
        Ok(ch) => ch,
        Err(e) => {
            traffic.failed(&host, port, &e);
            return Err(e);
        }
    };
    traffic.worked();
    relay(&mut sock, &mut ch, traffic).await
}

// ---------- SOCKS5 (RFC 1928): unauthenticated CONNECT only ----------

const SOCKS_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
const REP_GENERAL_FAILURE: u8 = 1;
const REP_CMD_NOT_SUPPORTED: u8 = 7;
const REP_ATYP_NOT_SUPPORTED: u8 = 8;

async fn socks_reply<S: AsyncWrite + Unpin>(s: &mut S, rep: u8) -> io::Result<()> {
    s.write_all(&[5, rep, 0, 1, 0, 0, 0, 0, 0, 0]).await
}

/// Reads the greeting and the CONNECT request. Ok(Err(code)) = an error reply was sent to the client.
async fn socks_handshake<S: AsyncRead + AsyncWrite + Unpin>(
    s: &mut S,
) -> io::Result<Result<(String, u16), u8>> {
    let bad = || io::Error::new(io::ErrorKind::InvalidData, "not SOCKS5");
    let mut hdr = [0u8; 2];
    s.read_exact(&mut hdr).await?;
    if hdr[0] != 5 {
        return Err(bad());
    }
    let mut methods = vec![0u8; hdr[1].into()];
    s.read_exact(&mut methods).await?;
    if !methods.contains(&0) {
        s.write_all(&[5, 0xFF]).await?;
        return Ok(Err(0xFF));
    }
    s.write_all(&[5, 0]).await?;

    let mut req = [0u8; 4];
    s.read_exact(&mut req).await?;
    if req[0] != 5 {
        return Err(bad());
    }
    let host = match req[3] {
        1 => {
            let mut a = [0u8; 4];
            s.read_exact(&mut a).await?;
            Ipv4Addr::from(a).to_string()
        }
        4 => {
            let mut a = [0u8; 16];
            s.read_exact(&mut a).await?;
            Ipv6Addr::from(a).to_string()
        }
        3 => {
            let mut len = [0u8; 1];
            s.read_exact(&mut len).await?;
            let mut name = vec![0u8; len[0].into()];
            s.read_exact(&mut name).await?;
            // An invalid name is also rejected only after the port is read: a socket closed with unread data sends RST
            // on Windows and the client never gets the error reply.
            String::from_utf8(name)
                .ok()
                .filter(|n| ssh::valid_host(n))
                .unwrap_or_default()
        }
        _ => {
            socks_reply(s, REP_ATYP_NOT_SUPPORTED).await?;
            return Ok(Err(REP_ATYP_NOT_SUPPORTED));
        }
    };
    let mut port = [0u8; 2];
    s.read_exact(&mut port).await?;
    let port = u16::from_be_bytes(port);
    if host.is_empty() || port == 0 {
        socks_reply(s, REP_GENERAL_FAILURE).await?;
        return Ok(Err(REP_GENERAL_FAILURE));
    }
    if req[1] != 1 {
        socks_reply(s, REP_CMD_NOT_SUPPORTED).await?;
        return Ok(Err(REP_CMD_NOT_SUPPORTED));
    }
    Ok(Ok((host, port)))
}

async fn socks_handshake_timed<S: AsyncRead + AsyncWrite + Unpin>(
    s: &mut S,
) -> io::Result<Result<(String, u16), u8>> {
    tokio::time::timeout(SOCKS_HANDSHAKE_TIMEOUT, socks_handshake(s))
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "SOCKS5 handshake timeout"))?
}

async fn http_connect(s: &mut (impl AsyncRead + Unpin)) -> io::Result<(String, u16)> {
    let invalid = || io::Error::from(io::ErrorKind::InvalidData);
    let mut header = Vec::new();
    while !header.ends_with(b"\r\n\r\n") {
        if header.len() >= 8192 {
            return Err(invalid());
        }
        header.push(s.read_u8().await?);
    }
    let text = std::str::from_utf8(&header).map_err(|_| invalid())?;
    let mut lines = text.split("\r\n");
    let mut words = lines.next().ok_or_else(invalid)?.split(' ');
    if words.next() != Some("CONNECT") {
        return Err(invalid());
    }
    let authority = words.next().ok_or_else(invalid)?;
    if !matches!(words.next(), Some("HTTP/1.0" | "HTTP/1.1")) || words.next().is_some() {
        return Err(invalid());
    }
    for line in lines.filter(|s| !s.is_empty()) {
        let (name, value) = line.split_once(':').ok_or_else(invalid)?;
        if !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            || name.is_empty()
            || name.eq_ignore_ascii_case("Transfer-Encoding")
            || (name.eq_ignore_ascii_case("Content-Length") && value.trim() != "0")
            || value.contains(['\n', '\r', '\0'])
        {
            return Err(invalid());
        }
    }
    let (host, port) = authority.rsplit_once(':').ok_or_else(invalid)?;
    let host = if let Some(addr) = host.strip_prefix('[').and_then(|h| h.strip_suffix(']')) {
        addr.parse::<Ipv6Addr>().map_err(|_| invalid())?.to_string()
    } else if ssh::valid_host(host) && !host.contains(':') {
        host.to_owned()
    } else {
        return Err(invalid());
    };
    let port = port
        .parse::<u16>()
        .ok()
        .filter(|p| *p != 0)
        .ok_or_else(invalid)?;
    Ok((host, port))
}

async fn serve_socks(
    mut sock: TcpStream,
    peer: SocketAddr,
    handle: &SshHandle,
    traffic: &Traffic,
) -> io::Result<()> {
    let mut first = [0];
    let http = tokio::time::timeout(SOCKS_HANDSHAKE_TIMEOUT, sock.peek(&mut first)).await?? == 1
        && first[0] == b'C';
    let (host, port) = if http {
        match tokio::time::timeout(SOCKS_HANDSHAKE_TIMEOUT, http_connect(&mut sock)).await {
            Ok(Ok(dest)) => dest,
            _ => {
                return sock
                    .write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
                    .await;
            }
        }
    } else {
        let Ok(dest) = socks_handshake_timed(&mut sock).await? else {
            return Ok(());
        };
        dest
    };
    match open_direct(handle, host.clone(), port, peer).await {
        Ok(mut ch) => {
            traffic.worked();
            if http {
                sock.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                    .await?;
            } else {
                socks_reply(&mut sock, 0).await?;
            }
            relay(&mut sock, &mut ch, traffic).await
        }
        Err(e) if http => {
            socks_failed(traffic, &host, port, &e);
            sock.write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
                .await
        }
        Err(e) => {
            socks_failed(traffic, &host, port, &e);
            socks_reply(&mut sock, REP_GENERAL_FAILURE).await
        }
    }
}

/// One site that does not answer says nothing about the proxy; a server that forbids forwarding does.
fn socks_failed(traffic: &Traffic, host: &str, port: u16, error: &io::Error) {
    let refused = error
        .get_ref()
        .and_then(|e| e.downcast_ref::<russh::Error>())
        .is_some_and(|e| {
            matches!(
                e,
                russh::Error::ChannelOpenFailure(
                    russh::ChannelOpenFailure::AdministrativelyProhibited
                )
            )
        });
    if refused {
        traffic.failed(host, port, error);
    }
}

async fn cancel_remote(handle: &SshHandle, host: &str, port: u32) -> CmdResult<()> {
    let result = tokio::time::timeout(
        Duration::from_secs(5),
        handle.cancel_tcpip_forward(host, port),
    )
    .await;
    let error = match result {
        Ok(Ok(())) => return Ok(()),
        Ok(Err(e)) => e.to_string(),
        Err(_) => russh::Error::ConnectionTimeout.to_string(),
    };
    Err(crate::err!(
        "err.forward.stop",
        addr = format!("{host}:{port}"),
        error = error
    ))
}

/// Lives in the task of a broker tunnel. A stop aborts that task, so only a drop runs however the tunnel ends.
struct BrokerTunnelEnd {
    app: AppHandle,
    id: String,
    _in_use: Option<InUse>,
}

impl Drop for BrokerTunnelEnd {
    fn drop(&mut self) {
        if let Some(broker) = self.app.try_state::<AgentBroker>() {
            broker.unregister_tunnel(Some(&self.app), &self.id);
        }
    }
}

/// Opens a localhost-only (`127.0.0.1`) port forward for the agent broker; `local_port == 0` binds an ephemeral port.
/// `in_use` keeps the pooled connection open as long as the tunnel.
pub(crate) async fn start_local_for_broker(
    app: &AppHandle,
    conn_id: &str,
    in_use: Option<InUse>,
    local_port: u16,
    dest_host: String,
    dest_port: u16,
) -> CmdResult<(String, u16)> {
    if !ssh::valid_host(&dest_host) {
        return Err("err.forward.target".into());
    }
    let dest_port = port(Some(u32::from(dest_port)))?;
    let ssh_state = app.state::<SshState>();
    let fwd_state = app.state::<ForwardState>();
    let handle = ssh_state.handle(conn_id)?;
    let bind_ip: IpAddr = IpAddr::V4(std::net::Ipv4Addr::LOCALHOST);
    let listener = TcpListener::bind((bind_ip, local_port))
        .await
        .map_err(|e| {
            crate::err!(
                "err.forward.listen",
                addr = SocketAddr::from((bind_ip, local_port)),
                error = e
            )
        })?;
    let actual_port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let id = uuid::Uuid::new_v4().to_string();
    let traffic = Traffic::new(&ssh_state, conn_id);
    let handle_check = handle.clone();
    let spec = ForwardSpec {
        kind: ForwardKind::Local,
        bind_host: "127.0.0.1".into(),
        bind_port: u32::from(actual_port),
        dest_host: Some(dest_host.clone()),
        dest_port: Some(u32::from(dest_port)),
    };
    {
        let mut map = fwd_state.inner.lock().unwrap();
        let task = {
            let traffic = traffic.clone();
            let (app, id) = (app.clone(), id.clone());
            let end = BrokerTunnelEnd {
                app: app.clone(),
                id: id.clone(),
                _in_use: in_use,
            };
            tokio::spawn(async move {
                let _end = end;
                let error =
                    run_listener(listener, handle, Some((dest_host, dest_port)), traffic).await;
                if app
                    .state::<ForwardState>()
                    .inner
                    .lock()
                    .unwrap()
                    .remove(&id)
                    .is_some()
                {
                    let _ = app.emit(
                        "forward-closed",
                        ForwardClosed {
                            forward_id: &id,
                            error: Some(error),
                        },
                    );
                }
            })
        };
        map.insert(
            id.clone(),
            Entry {
                info: ActiveForward {
                    traffic,
                    id: id.clone(),
                    conn_id: conn_id.to_owned(),
                    spec,
                },
                kind: EntryKind::LocalTask(task),
            },
        );
    }
    if !ssh_state
        .handle(conn_id)
        .is_ok_and(|cur| Arc::ptr_eq(&cur, &handle_check))
    {
        let _ = forward_stop_inner(&fwd_state, id).await;
        return Err("err.ssh.notFound".into());
    }
    Ok((id, actual_port))
}

pub(crate) async fn stop_for_broker(fwd_state: &ForwardState, forward_id: String) -> CmdResult<()> {
    forward_stop_inner(fwd_state, forward_id).await
}

#[tauri::command]
pub async fn forward_stop(fwd_state: State<'_, ForwardState>, forward_id: String) -> CmdResult<()> {
    forward_stop_inner(&fwd_state, forward_id).await
}

async fn forward_stop_inner(fwd_state: &ForwardState, forward_id: String) -> CmdResult<()> {
    let kind = {
        let mut entries = fwd_state.inner.lock().unwrap();
        match entries.get(&forward_id).map(|entry| &entry.kind) {
            Some(EntryKind::Remote(remote)) => EntryKind::Remote(remote.clone()),
            Some(EntryKind::LocalTask(_)) => entries.remove(&forward_id).unwrap().kind,
            None => return Ok(()),
        }
    };
    match kind {
        EntryKind::LocalTask(task) => {
            task.abort();
            // The same port can be reopened once the listener is dropped.
            let _ = task.await;
        }
        EntryKind::Remote(remote) => {
            let _stop = remote.stop.lock().await;
            if !fwd_state.inner.lock().unwrap().contains_key(&forward_id) {
                return Ok(());
            }
            {
                let targets = fwd_state.remote_targets.lock().unwrap();
                let Some((_, _, cancel, _)) = targets.get(&remote.key) else {
                    drop(targets);
                    fwd_state.inner.lock().unwrap().remove(&forward_id);
                    return Ok(());
                };
                cancel.send_replace(true);
            }
            let (_, host, port) = &remote.key;
            // Keep both records when the server's cancel request fails or times out: the active
            // relay was flagged canceled (so lookup_remote already refuses it), and the listed
            // entry lets the user retry the stop, which removes both on success.
            (remote.cancel)(host.clone(), *port).await?;
            fwd_state.remote_targets.lock().unwrap().remove(&remote.key);
            fwd_state.inner.lock().unwrap().remove(&forward_id);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn forward_list(fwd_state: State<'_, ForwardState>) -> CmdResult<Vec<ActiveForward>> {
    let mut list: Vec<ActiveForward> = fwd_state
        .inner
        .lock()
        .unwrap()
        .values()
        .map(|e| e.info.clone())
        .collect();
    sort_forwards(&mut list);
    Ok(list)
}

/// A fixed order: rows must not change places next to their Stop buttons.
fn sort_forwards(list: &mut [ActiveForward]) {
    list.sort_by(|a, b| {
        (&a.conn_id, a.spec.bind_port, &a.id).cmp(&(&b.conn_id, b.spec.bind_port, &b.id))
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forwards_have_a_fixed_order() {
        let fwd = |conn: &str, port: u16, id: &str| {
            ActiveForward {
            id: id.into(),
            conn_id: conn.into(),
            spec: serde_json::from_value(serde_json::json!({
                "kind": "dynamic", "bindHost": "127.0.0.1", "bindPort": port, "destHost": null, "destPort": null,
            }))
            .unwrap(),
            traffic: Traffic::default(),
        }
        };
        let mut list = [
            fwd("b", 1, "x"),
            fwd("a", 9000, "z"),
            fwd("a", 80, "y"),
            fwd("a", 80, "k"),
        ];
        sort_forwards(&mut list);
        assert_eq!(list.each_ref().map(|f| f.id.as_str()), ["k", "y", "z", "x"]);
    }

    async fn run(input: &[u8]) -> (io::Result<Result<(String, u16), u8>>, Vec<u8>) {
        let (mut client, mut server) = tokio::io::duplex(1024);
        client.write_all(input).await.unwrap();
        client.shutdown().await.unwrap();
        let r = socks_handshake(&mut server).await;
        drop(server);
        let mut out = Vec::new();
        client.read_to_end(&mut out).await.unwrap();
        (r, out)
    }

    #[tokio::test]
    async fn connect_preserves_payload_and_rejects_invalid_authorities() {
        let mut stream = &b"CONNECT [::1]:443 HTTP/1.1\r\nHost: [::1]:443\r\n\r\nabc"[..];
        assert_eq!(
            http_connect(&mut stream).await.unwrap(),
            ("::1".into(), 443)
        );
        assert_eq!(stream, b"abc");
        for addr in ["user@host:80", "host:0", "host", "host:65536", "[abc]:443"] {
            let request = format!("CONNECT {addr} HTTP/1.1\r\n\r\n");
            assert!(http_connect(&mut request.as_bytes()).await.is_err());
        }
    }

    #[tokio::test]
    async fn live_traffic() {
        let (mut a, mut l) = tokio::io::duplex(64);
        let (mut b, mut r) = tokio::io::duplex(64);
        let traffic = Traffic::default();
        let probe = traffic.clone();
        let task = tokio::spawn(async move { relay(&mut l, &mut r, &traffic).await });
        a.write_all(b"abc").await.unwrap();
        b.read_exact(&mut [0; 3]).await.unwrap();
        b.write_all(b"de").await.unwrap();
        a.read_exact(&mut [0; 2]).await.unwrap();
        assert_eq!(
            serde_json::to_value(probe).unwrap()["traffic"],
            serde_json::json!([3, 2])
        );
        drop((a, b));
        task.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn random_inputs_socks5() {
        for bytes in crate::tests::random_inputs(b"\x05\x01\x00\x05\x01\x00\x03\x06a.test\x00\x16")
        {
            let (result, reply) = run(&bytes).await;
            assert!(reply.len() <= 12);
            if let Ok(Ok((host, port))) = result {
                assert!(!host.is_empty() && host.len() <= 255);
                assert_ne!(port, 0);
                assert_eq!(reply, [5, 0]);
            }
        }
    }

    #[tokio::test]
    async fn socks5_parsing() {
        let (r, out) = run(&[5, 1, 0, 5, 1, 0, 1, 127, 0, 0, 1, 0x1f, 0x90]).await;
        assert_eq!(r.unwrap(), Ok(("127.0.0.1".into(), 8080)));
        assert_eq!(out, [5, 0]);

        let mut v6 = vec![5, 1, 0, 5, 1, 0, 4];
        v6.extend_from_slice(&Ipv6Addr::LOCALHOST.octets());
        v6.extend_from_slice(&[0, 22]);
        assert_eq!(run(&v6).await.0.unwrap(), Ok(("::1".into(), 22)));

        let mut dom = vec![5, 1, 0, 5, 1, 0, 3, 11];
        dom.extend_from_slice(b"example.com");
        dom.extend_from_slice(&[1, 187]);
        assert_eq!(run(&dom).await.0.unwrap(), Ok(("example.com".into(), 443)));

        // Username/password method only: rejected.
        let (r, out) = run(&[5, 1, 2]).await;
        assert_eq!(r.unwrap(), Err(0xFF));
        assert_eq!(out, [5, 0xFF]);

        // The BIND command is not supported.
        let (r, out) = run(&[5, 1, 0, 5, 2, 0, 1, 1, 2, 3, 4, 0, 80]).await;
        assert_eq!(r.unwrap(), Err(REP_CMD_NOT_SUPPORTED));
        assert_eq!(out[2..4], [5, REP_CMD_NOT_SUPPORTED]);

        // Unknown address type.
        let (r, _) = run(&[5, 1, 0, 5, 1, 0, 9]).await;
        assert_eq!(r.unwrap(), Err(REP_ATYP_NOT_SUPPORTED));

        // SOCKS4 is rejected.
        assert!(run(&[4, 1]).await.0.is_err());
    }

    /// For an invalid domain name the port is read too: with unread data left, Windows sends RST on close and the reply is lost.
    #[tokio::test]
    async fn socks5_invalid_domain_consumes_request() {
        let (mut client, mut server) = tokio::io::duplex(1024);
        client
            .write_all(&[5, 1, 0, 5, 1, 0, 3, 3, b'a', b' ', b'b', 0, 80])
            .await
            .unwrap();
        assert_eq!(
            socks_handshake(&mut server).await.unwrap(),
            Err(REP_GENERAL_FAILURE)
        );
        let mut rest = [0u8; 1];
        let left =
            tokio::time::timeout(std::time::Duration::from_millis(50), server.read(&mut rest))
                .await;
        assert!(left.is_err(), "unread bytes left in the request");
    }

    #[tokio::test]
    async fn socks5_rejects_port_zero() {
        let (r, out) = run(&[5, 1, 0, 5, 1, 0, 1, 127, 0, 0, 1, 0, 0]).await;
        assert_eq!(r.unwrap(), Err(REP_GENERAL_FAILURE));
        assert_eq!(out[2..4], [5, REP_GENERAL_FAILURE]);
    }

    #[tokio::test]
    async fn remote_stop_failure_keeps_entry_for_retry() {
        let st = ForwardState::default();
        let key: RemoteKey = ("c".into(), "127.0.0.1".into(), 8080);
        let (tx, _) = tokio::sync::watch::channel(false);
        st.remote_targets
            .lock()
            .unwrap()
            .insert(key.clone(), ("dest".into(), 80, tx, Traffic::default()));
        let id = "f1".to_string();
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let cancel: RemoteCancel = {
            let calls = calls.clone();
            Arc::new(move |_, _| {
                let first = calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0;
                Box::pin(async move {
                    if first {
                        Err("err.forward.stop|timeout".to_string())
                    } else {
                        Ok(())
                    }
                })
            })
        };
        st.inner.lock().unwrap().insert(
            id.clone(),
            Entry {
                info: ActiveForward {
                    id: id.clone(),
                    conn_id: "c".into(),
                    spec: ForwardSpec {
                        kind: ForwardKind::Remote,
                        bind_host: "127.0.0.1".into(),
                        bind_port: 8080,
                        dest_host: Some("dest".into()),
                        dest_port: Some(80),
                    },
                    traffic: Traffic::default(),
                },
                kind: EntryKind::Remote(Arc::new(RemoteForward {
                    cancel: cancel.clone(),
                    key: key.clone(),
                    stop: tokio::sync::Mutex::new(()),
                })),
            },
        );

        let err = forward_stop_inner(&st, id.clone()).await.unwrap_err();
        assert_eq!(err, "err.forward.stop|timeout");
        assert!(st.inner.lock().unwrap().contains_key(&id));
        assert!(st.remote_targets.lock().unwrap().contains_key(&key));
        assert!(st.lookup_remote("c", "127.0.0.1", 8080).is_none());

        // The retry reaches the server again and clears both records when it succeeds.
        assert_eq!(forward_stop_inner(&st, id.clone()).await, Ok(()));
        assert!(!st.inner.lock().unwrap().contains_key(&id));
        assert!(!st.remote_targets.lock().unwrap().contains_key(&key));
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 2);

        // An entry whose relay record already disappeared is cleaned up on stop.
        st.inner.lock().unwrap().insert(
            id.clone(),
            Entry {
                info: ActiveForward {
                    id: id.clone(),
                    conn_id: "c".into(),
                    spec: ForwardSpec {
                        kind: ForwardKind::Remote,
                        bind_host: "127.0.0.1".into(),
                        bind_port: 8080,
                        dest_host: Some("dest".into()),
                        dest_port: Some(80),
                    },
                    traffic: Traffic::default(),
                },
                kind: EntryKind::Remote(Arc::new(RemoteForward {
                    cancel: cancel.clone(),
                    key: key.clone(),
                    stop: tokio::sync::Mutex::new(()),
                })),
            },
        );
        assert_eq!(forward_stop_inner(&st, id.clone()).await, Ok(()));
        assert!(!st.inner.lock().unwrap().contains_key(&id));

        // The same bind key can be reserved again after a successful stop.
        let (tx, _) = tokio::sync::watch::channel(false);
        st.remote_targets
            .lock()
            .unwrap()
            .insert(key, ("dest2".into(), 81, tx, Traffic::default()));
        assert_eq!(
            st.lookup_remote("c", "127.0.0.1", 8080).map(|r| r.0),
            Some("dest2".into())
        );
    }

    #[test]
    fn bind_host_parsing() {
        assert_eq!(parse_bind_host(""), Some(IpAddr::V4(Ipv4Addr::LOCALHOST)));
        assert_eq!(
            parse_bind_host("[::1]"),
            Some(IpAddr::V6(Ipv6Addr::LOCALHOST))
        );
        assert_eq!(
            parse_bind_host("::1"),
            Some(IpAddr::V6(Ipv6Addr::LOCALHOST))
        );
        assert_eq!(
            parse_bind_host("0.0.0.0"),
            Some(IpAddr::V4(Ipv4Addr::UNSPECIFIED))
        );
        assert_eq!(parse_bind_host("[::1"), None);
        assert_eq!(parse_bind_host("example.com"), None);
    }

    #[test]
    fn remote_lookup_port_fallback_only_when_unambiguous() {
        let st = ForwardState::default();
        let (tx, _) = tokio::sync::watch::channel(false);
        let add = |addr: &str, dest: &str| {
            st.remote_targets.lock().unwrap().insert(
                ("c".into(), addr.into(), 80),
                (dest.into(), 8080, tx.clone(), Traffic::default()),
            );
        };
        add("127.0.0.1", "a");
        assert_eq!(
            st.lookup_remote("c", "localhost", 80).map(|x| x.0),
            Some("a".into())
        );
        add("192.0.2.1", "b");
        assert_eq!(
            st.lookup_remote("c", "192.0.2.1", 80).map(|x| x.0),
            Some("b".into())
        );
        assert!(st.lookup_remote("c", "localhost", 80).is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn socks5_handshake_times_out() {
        let (_client, mut server) = tokio::io::duplex(64);
        let err = socks_handshake_timed(&mut server).await.unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::TimedOut);
    }
}
