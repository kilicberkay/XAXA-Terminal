//! End-to-end SSH tests: the real command code (ssh/sftp/forward/term) against a real SSH server.
//!
//! Backends: an in-process russh server in every test (server.rs, 127.0.0.1:random port) and,
//! if `XAXA_E2E_SSH=host:port` is set, an external OpenSSH server (same scenarios; 2FA in-process only).
//! External server env: XAXA_E2E_USER, XAXA_E2E_PASSWORD, XAXA_E2E_KEY (unencrypted ed25519),
//! XAXA_E2E_KEY_ENC + XAXA_E2E_KEY_PASSPHRASE (encrypted ed25519).
//!
//! Commands take `AppHandle<Wry>`, so a real windowless Tauri app is built; on Linux GTK needs a
//! display (xvfb-run in CI), Windows needs none. On macOS the event loop can only be created on the main
//! thread (tao) and libtest runs tests on other threads, so the module is not compiled there.
//! Tests are `#[ignore]`: `cargo test --lib e2e -- --ignored --test-threads=1`.
//! The vault, HOME (user known_hosts) and SSH_AUTH_SOCK point to a per-process temp dir;
//! the user's real vault, ~/.ssh files and agent are never touched.
mod bench;
#[cfg(unix)]
mod broker;
mod conn;
mod faults;
mod files;
mod lab;
mod ports;
mod protocols;
mod server;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use russh::keys::ssh_key::LineEnding;
use russh::keys::{Algorithm, PrivateKey};
use serde_json::{Value, json};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Listener, Manager};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use super::*;
use crate::{
    external_edit, forward, ftp, profiles, rdp, s3, secrets, sftp, stats, term, vnc, webdav,
};
use server::{CODE_PROMPT, OTP, Opts, TestServer};

const USER: &str = "xaxa";
const PASSWORD: &str = "test-password";
const PASSPHRASE: &str = "test-passphrase";
const WAIT: Duration = Duration::from_secs(15);
const FLUSH_EVENT: &str = "e2e-flush";

// ---------- app and vault ----------

fn work_dir() -> PathBuf {
    static DIR: OnceLock<PathBuf> = OnceLock::new();
    DIR.get_or_init(|| std::env::temp_dir().join(format!("xaxa-e2e-{}", uuid::Uuid::new_v4())))
        .clone()
}

/// HOME for the tests: the user known_hosts file is `<home>/.ssh/known_hosts`.
fn home_dir() -> PathBuf {
    work_dir().join("home")
}

/// The agent test starts its own ssh-agent at this path; otherwise no agent is reachable.
fn agent_sock() -> PathBuf {
    work_dir().join("agent.sock")
}

/// Once per process: a windowless Tauri app + an unlocked vault in a temp dir.
fn app() -> &'static AppHandle {
    static APP: OnceLock<AppHandle> = OnceLock::new();
    APP.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let dir = work_dir();
            std::fs::create_dir_all(home_dir().join(".ssh")).unwrap();
            // SAFETY: once per process, before the app is built; e2e tests run single-threaded
            // (--test-threads=1), so no other thread reads the environment meanwhile.
            unsafe {
                std::env::set_var("HOME", home_dir());
                std::env::set_var("USERPROFILE", home_dir());
                std::env::set_var("XAXA_TEST_HOME", home_dir());
                std::env::set_var("SSH_AUTH_SOCK", agent_sock());
                // The agent broker removes its socket and token from here on a vault lock: never the running app's.
                #[cfg(unix)]
                std::env::set_var("XDG_RUNTIME_DIR", home_dir());
            }
            // E2E uploads are real; use production HTTP stall timeouts instead of the unit-test shortcuts.
            s3::use_production_timeouts();
            let mut ctx = tauri::test::mock_context(tauri::test::noop_assets());
            ctx.config_mut().identifier = "com.xaxa.e2e".into();
            ctx.config_mut().app.app_directories_override =
                Some(tauri::utils::config::AppDirectoriesOverride::Root(dir));
            let app = tauri::Builder::default()
                .any_thread()
                .manage(term::Terminals::default())
                .manage(SshState::default())
                .manage(sftp::SftpState::default())
                .manage(ftp::FtpState::default())
                .manage(s3::S3Manager::default())
                .manage(webdav::WebDavManager::default())
                .manage(vnc::VncManager::default())
                .manage(rdp::RdpManager::default())
                .manage(forward::ForwardState::default())
                .manage(stats::StatsState::default())
                .manage(external_edit::EditState::default())
                .build(ctx)
                .expect("could not build the Tauri app (no display? run with xvfb-run)");
            #[cfg(unix)]
            app.manage(crate::agent_broker::AgentBroker::default());
            vault::init(app.handle()).unwrap();
            // The pending event queue is only flushed by an emit that has a listener (see wait_event).
            app.listen_any(FLUSH_EVENT, |_| {});
            tauri::async_runtime::block_on(vault::vault_create(MASTER.into())).unwrap();
            tx.send(app.handle().clone()).unwrap();
            // The app (event loop owner) lives on this thread.
            loop {
                std::thread::park();
            }
        });
        rx.recv().unwrap()
    })
}

// ---------- backends ----------

struct Keys {
    plain: String,
    encrypted: String,
    public: russh::keys::PublicKey,
}

/// ed25519 user key for the in-process server: unencrypted and encrypted (same key) files.
fn keys() -> &'static Keys {
    static KEYS: OnceLock<Keys> = OnceLock::new();
    KEYS.get_or_init(|| {
        let _ = app();
        let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
        let enc = key.encrypt(&mut rand::rng(), PASSPHRASE).unwrap();
        let write = |name: &str, k: &PrivateKey| {
            let path = work_dir().join(name);
            std::fs::write(&path, k.to_openssh(LineEnding::LF).unwrap().as_bytes()).unwrap();
            // ssh-add (agent test) rejects a key readable by group/others.
            #[cfg(unix)]
            std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o600))
                .unwrap();
            path.to_string_lossy().into_owned()
        };
        Keys {
            plain: write("id_ed25519", &key),
            encrypted: write("id_ed25519_enc", &enc),
            public: key.public_key().clone(),
        }
    })
}

struct Backend {
    name: &'static str,
    host: String,
    port: u16,
    user: String,
    password: String,
    key: String,
    enc_key: String,
    passphrase: String,
    server: Option<TestServer>,
}

/// The OS reuses ports: the vault key of an earlier test server (or proxy) on the same port in this run
/// must not cause a "key changed" warning for the new server.
fn forget_port(port: u16) {
    // The vault lives in the app's work dir: build the app first.
    let _ = app();
    let pattern = host_pattern("127.0.0.1", port);
    edit_known_hosts(|t| {
        t.lines()
            .filter(|l| !line_matches(l, &pattern))
            .map(|l| format!("{l}\n"))
            .collect()
    });
}

async fn in_process(opts: Opts) -> Backend {
    let k = keys();
    let server = TestServer::start(Opts {
        user: USER.into(),
        password: PASSWORD.into(),
        user_key: Some(k.public.clone()),
        ..opts
    })
    .await;
    forget_port(server.addr.port());
    Backend {
        name: "in-process",
        host: "127.0.0.1".into(),
        port: server.addr.port(),
        user: USER.into(),
        password: PASSWORD.into(),
        key: k.plain.clone(),
        enc_key: k.encrypted.clone(),
        passphrase: PASSPHRASE.into(),
        server: Some(server),
    }
}

fn external() -> Option<Backend> {
    let addr = match std::env::var("XAXA_E2E_SSH") {
        Ok(addr) => addr,
        Err(_) if std::env::var("XAXA_E2E_REQUIRE").is_ok_and(|v| v == "1") => {
            panic!("XAXA_E2E_SSH is required when XAXA_E2E_REQUIRE=1")
        }
        Err(_) => return None,
    };
    let env = |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("XAXA_E2E_SSH requires {k}"));
    let (host, port) = addr.rsplit_once(':').expect("XAXA_E2E_SSH=host:port");
    Some(Backend {
        name: "external OpenSSH",
        host: host.into(),
        port: port.parse().expect("port"),
        user: env("XAXA_E2E_USER"),
        password: env("XAXA_E2E_PASSWORD"),
        key: env("XAXA_E2E_KEY"),
        enc_key: env("XAXA_E2E_KEY_ENC"),
        passphrase: env("XAXA_E2E_KEY_PASSPHRASE"),
        server: None,
    })
}

async fn backends() -> Vec<Backend> {
    let mut list = vec![in_process(Opts::default()).await];
    list.extend(external());
    list
}

// ---------- helpers ----------

fn req(b: &Backend) -> Value {
    json!({
        "host": b.host, "port": b.port, "username": b.user, "auth": "password",
        "keyPath": null, "profileId": null, "secret": b.password, "saveSecret": false,
    })
}

fn key_req(b: &Backend, path: &str, secret: Option<&str>) -> Value {
    let mut r = req(b);
    r["auth"] = "key".into();
    r["keyPath"] = path.into();
    r["secret"] = secret.into();
    r
}

fn show(r: &CmdResult<ConnectResult>) -> String {
    match r {
        Ok(r) => serde_json::to_string(r).unwrap(),
        Err(e) => format!("Err({e})"),
    }
}

async fn connect(r: &Value) -> CmdResult<ConnectResult> {
    ssh_connect(app().clone(), serde_json::from_value(r.clone()).unwrap()).await
}

async fn respond(pending_id: &str, answers: &[&str]) -> CmdResult<ConnectResult> {
    let answers = answers.iter().map(|s| s.to_string()).collect();
    ssh_auth_respond(app().state(), pending_id.into(), answers).await
}

fn trust(host: &str, port: u16, fingerprint: &str, replace: bool) -> CmdResult<()> {
    trust_with(host, port, fingerprint, replace, false)
}

fn trust_with(
    host: &str,
    port: u16,
    fingerprint: &str,
    replace: bool,
    once: bool,
) -> CmdResult<()> {
    tokio::task::block_in_place(|| {
        tokio::runtime::Handle::current().block_on(ssh_trust_host_key(
            app().clone(),
            app().state(),
            host.into(),
            port,
            fingerprint.into(),
            replace,
            once,
        ))
    })
}

/// Trusts unknown host keys, answers 2FA prompts with `otp`. Ok: (connection, hops asked).
async fn drive(r: &Value, otp: Option<&str>) -> Result<(String, Vec<&'static str>), String> {
    let mut asked = Vec::new();
    let mut res = connect(r).await;
    for _ in 0..10 {
        res = match res {
            Ok(ConnectResult::Connected { conn_id, .. }) => return Ok((conn_id, asked)),
            Ok(ConnectResult::HostKeyUnknown {
                host,
                port,
                fingerprint,
                ..
            }) => {
                trust(&host, port, &fingerprint, false).unwrap();
                connect(r).await
            }
            Ok(ConnectResult::NeedInteractive {
                pending_id,
                hop,
                prompts,
                ..
            }) if otp.is_some() && prompts.len() == 1 => {
                asked.push(hop);
                respond(&pending_id, &[otp.unwrap()]).await
            }
            other => return Err(show(&other)),
        };
    }
    Err("too many steps".into())
}

async fn connect_ok(r: &Value) -> String {
    drive(r, None).await.unwrap().0
}

async fn disconnect(conn_id: &str) {
    ssh_disconnect(app().clone(), conn_id.into()).await.unwrap();
}

async fn wait_until(what: &str, mut cond: impl FnMut() -> bool) {
    let start = std::time::Instant::now();
    while !cond() {
        assert!(start.elapsed() < WAIT, "timeout: {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// Collects event payloads (JSON); `unlisten` with the returned id.
async fn collect(event: &str) -> (tauri::EventId, Arc<Mutex<Vec<Value>>>) {
    let got = Arc::new(Mutex::new(Vec::new()));
    let sink = got.clone();
    let id = app().listen_any(event, move |e| {
        sink.lock()
            .unwrap()
            .push(serde_json::from_str(e.payload()).unwrap());
    });
    // Registration can be queued too; a probe event confirms it is active.
    let probe = format!("probe-{id}");
    wait_until("listener registration", || {
        let _ = app().emit(event, json!({ "probe": probe }));
        has_event(&got, "probe", &probe).is_some()
    })
    .await;
    (id, got)
}

fn has_event(events: &Mutex<Vec<Value>>, key: &str, value: &str) -> Option<Value> {
    events
        .lock()
        .unwrap()
        .iter()
        .find(|e| e[key] == value)
        .cloned()
}

async fn wait_event(events: &Mutex<Vec<Value>>, key: &str, value: &str) -> Value {
    // While the listener table is busy Tauri queues the event and delivers it only on a later emit that has a listener.
    let what = format!(
        "{key}={value} event ({} events received)",
        events.lock().unwrap().len()
    );
    wait_until(&what, || {
        let _ = app().emit(FLUSH_EVENT, ());
        has_event(events, key, value).is_some()
    })
    .await;
    has_event(events, key, value).unwrap()
}

/// Edits known_hosts under the same (vault) lock as ssh_trust_host_key.
fn edit_known_hosts(f: impl FnOnce(&str) -> String) {
    vault::known_hosts_update(|text| Ok(Some(f(text)))).unwrap();
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

/// TCP server that writes back whatever it reads on each connection.
async fn echo_server() -> SocketAddr {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = l.accept().await {
            tokio::spawn(async move {
                let (mut r, mut w) = s.split();
                let _ = tokio::io::copy(&mut r, &mut w).await;
            });
        }
    });
    addr
}

async fn echo_round_trip(s: &mut TcpStream, msg: &[u8]) {
    s.write_all(msg).await.unwrap();
    let mut buf = vec![0; msg.len()];
    tokio::time::timeout(WAIT, s.read_exact(&mut buf))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(buf, msg);
}

async fn start_forward(conn_id: &str, spec: Value) -> String {
    let spec = serde_json::from_value(spec).unwrap();
    forward::forward_start(
        app().clone(),
        app().state(),
        app().state(),
        conn_id.into(),
        spec,
    )
    .await
    .unwrap()
}

/// The profile authenticates with `key` if given, otherwise with a password.
fn save_profile(b: &Backend, jump: Option<&str>, key: Option<&str>) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    let p: profiles::ProfileInput = serde_json::from_value(json!({
        "id": id, "name": format!("e2e {id}"), "group": null, "host": b.host, "port": b.port,
        "username": b.user, "auth": if key.is_some() { "key" } else { "password" }, "keyPath": key,
        "jumpProfileId": jump,
    }))
    .unwrap();
    profiles::profile_save(p, None).unwrap();
    id
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

/// An open shell: output is accumulated.
struct Shell {
    id: String,
    out: Arc<Mutex<Vec<u8>>>,
}

impl Shell {
    async fn open(conn_id: &str, cols: u16, rows: u16) -> Shell {
        let out = Arc::new(Mutex::new(Vec::new()));
        let sink = out.clone();
        let on_data = Channel::new(move |body| {
            if let InvokeResponseBody::Raw(bytes) = body {
                sink.lock().unwrap().extend_from_slice(&bytes);
            }
            Ok(())
        });
        let id = ssh_open_shell(
            app().clone(),
            app().state(),
            app().state(),
            conn_id.into(),
            cols,
            rows,
            on_data,
            None,
        )
        .await
        .unwrap();
        Shell { id, out }
    }

    fn write(&self, s: &str) {
        term::term_write(app().state(), self.id.clone(), s.into()).unwrap();
    }

    fn resize(&self, cols: u16, rows: u16) {
        term::term_resize(app().state(), self.id.clone(), cols, rows).unwrap();
    }

    /// Waits until `needle` shows up in the output; returns its position.
    async fn wait_for(&self, needle: &[u8]) -> usize {
        let what = format!("shell output: {:?}", String::from_utf8_lossy(needle));
        wait_until(&what, || find(&self.out.lock().unwrap(), needle).is_some()).await;
        find(&self.out.lock().unwrap(), needle).unwrap()
    }
}

/// Shortcuts for SFTP commands (bound to a connection id).
struct Sftp(String);

impl Sftp {
    async fn home(&self) -> String {
        sftp::sftp_home(app().state(), app().state(), self.0.clone())
            .await
            .unwrap()
    }

    /// Creates a unique test dir in the home dir.
    async fn temp_dir(&self) -> String {
        let base = format!(
            "{}/xaxa-e2e-{}",
            self.home().await.trim_end_matches('/'),
            uuid::Uuid::new_v4().simple()
        );
        self.mkdir(&base).await.unwrap();
        base
    }

    async fn mkdir(&self, p: &str) -> CmdResult<()> {
        sftp::sftp_mkdir(app().state(), app().state(), self.0.clone(), p.into()).await
    }

    async fn list(&self, p: &str) -> CmdResult<Vec<crate::types::FileEntry>> {
        sftp::sftp_list(app().state(), app().state(), self.0.clone(), p.into()).await
    }

    async fn names(&self, p: &str) -> Vec<String> {
        self.list(p)
            .await
            .unwrap()
            .into_iter()
            .map(|e| e.name)
            .collect()
    }

    async fn read(&self, p: &str) -> CmdResult<String> {
        sftp::sftp_read_text(app().state(), app().state(), self.0.clone(), p.into()).await
    }

    async fn write(&self, p: &str, text: &str) -> CmdResult<()> {
        sftp::sftp_write_text(
            app().state(),
            app().state(),
            self.0.clone(),
            p.into(),
            text.into(),
            None,
        )
        .await
    }

    async fn rename(&self, from: &str, to: &str) -> CmdResult<()> {
        sftp::sftp_rename(
            app().state(),
            app().state(),
            self.0.clone(),
            from.into(),
            to.into(),
        )
        .await
    }

    async fn remove(&self, p: &str, recursive: bool) -> CmdResult<()> {
        sftp::sftp_remove(
            app().clone(),
            app().state(),
            app().state(),
            self.0.clone(),
            p.into(),
            recursive,
            None,
        )
        .await
    }

    #[cfg(unix)] // only used by a unix-only test
    async fn chmod(&self, p: &str, mode: u32) -> CmdResult<()> {
        sftp::sftp_chmod(
            app().clone(),
            app().state(),
            app().state(),
            self.0.clone(),
            p.into(),
            mode,
            None,
            None,
        )
        .await
    }

    async fn upload(&self, local: &std::path::Path, remote: &str, id: &str) -> CmdResult<()> {
        self.upload_opt(local, remote, id, false).await
    }

    async fn upload_opt(
        &self,
        local: &std::path::Path,
        remote: &str,
        id: &str,
        resume: bool,
    ) -> CmdResult<()> {
        let local = local.to_string_lossy().into_owned();
        sftp::sftp_upload(
            app().clone(),
            app().state(),
            app().state(),
            self.0.clone(),
            local,
            remote.into(),
            id.into(),
            resume,
            None,
            None,
        )
        .await
    }

    async fn download(&self, remote: &str, local: &std::path::Path, id: &str) -> CmdResult<()> {
        self.download_opt(remote, local, id, false).await
    }

    async fn download_opt(
        &self,
        remote: &str,
        local: &std::path::Path,
        id: &str,
        resume: bool,
    ) -> CmdResult<()> {
        let local = local.to_string_lossy().into_owned();
        sftp::sftp_download(
            app().clone(),
            app().state(),
            app().state(),
            self.0.clone(),
            remote.into(),
            local,
            id.into(),
            resume,
            None,
            None,
        )
        .await
    }
}

/// The test's local temp dir (new on every call).
fn local_temp() -> PathBuf {
    // Building the app resets work_dir; build it first.
    let _ = app();
    let p = work_dir().join(format!("local-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&p).unwrap();
    p
}

/// Deterministic, non-repeating patterned data.
fn pattern(len: usize, seed: u32) -> Vec<u8> {
    (0..len as u32)
        .map(|i| (i.wrapping_add(seed).wrapping_mul(2_654_435_761) >> 24) as u8)
        .collect()
}

/// Proxy that relays TCP to the server: after `freeze` no bytes pass but sockets stay open
/// (unresponsive server); dropping it cuts all connections. `start_delayed` holds every segment for up to
/// `delay` (jitter, order kept) to mimic a slow, jittery link.
struct Proxy {
    port: u16,
    frozen: Arc<std::sync::atomic::AtomicBool>,
    /// Bytes read from one side that wait to be sent to the other
    queued: Arc<std::sync::atomic::AtomicUsize>,
    task: tokio::task::JoinHandle<()>,
}

impl Proxy {
    async fn start(upstream: (String, u16)) -> Proxy {
        Proxy::start_delayed(upstream, Duration::ZERO).await
    }

    /// About 160 KB/s with little latency; what the server sends faster is `queued`.
    async fn start_slow(upstream: (String, u16)) -> Proxy {
        Proxy::start_with(upstream, Duration::from_millis(50), 4096, 4096).await
    }

    async fn start_delayed(upstream: (String, u16), delay: Duration) -> Proxy {
        Proxy::start_with(upstream, delay, 64 * 1024, 1).await
    }

    async fn start_with(
        upstream: (String, u16),
        delay: Duration,
        segment: usize,
        queue: usize,
    ) -> Proxy {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        forget_port(port);
        let frozen = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = frozen.clone();
        let queued = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count = queued.clone();
        let task = tokio::spawn(async move {
            let mut conns = tokio::task::JoinSet::new();
            while let Ok((client, _)) = l.accept().await {
                let Ok(server) = TcpStream::connect((upstream.0.as_str(), upstream.1)).await else {
                    continue;
                };
                let (cr, cw) = client.into_split();
                let (sr, sw) = server.into_split();
                conns.spawn(Proxy::pipe(
                    cr,
                    sw,
                    flag.clone(),
                    count.clone(),
                    delay,
                    segment,
                    queue,
                ));
                conns.spawn(Proxy::pipe(
                    sr,
                    cw,
                    flag.clone(),
                    count.clone(),
                    delay,
                    segment,
                    queue,
                ));
            }
        });
        Proxy {
            port,
            frozen,
            queued,
            task,
        }
    }

    async fn pipe(
        mut r: tokio::net::tcp::OwnedReadHalf,
        mut w: tokio::net::tcp::OwnedWriteHalf,
        frozen: Arc<std::sync::atomic::AtomicBool>,
        queued: Arc<std::sync::atomic::AtomicUsize>,
        delay: Duration,
        size: usize,
        queue: usize,
    ) {
        use std::sync::atomic::Ordering::Relaxed;
        let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<u8>>(queue);
        let sent = queued.clone();
        let read = async move {
            let mut buf = vec![0; size];
            while let Ok(n @ 1..) = r.read(&mut buf).await {
                queued.fetch_add(n, Relaxed);
                if tx.send(buf[..n].to_vec()).await.is_err() {
                    break;
                }
            }
        };
        let write = async {
            let mut segment = 0u32;
            while let Some(data) = rx.recv().await {
                if frozen.load(Relaxed) {
                    // Sockets stay open, data is swallowed.
                    std::future::pending::<()>().await;
                }
                if !delay.is_zero() {
                    // Deterministic jitter: 0..=100% of `delay`, varying per segment.
                    segment = segment.wrapping_add(1);
                    tokio::time::sleep(delay * (segment * 7 % 11) / 10).await;
                }
                if w.write_all(&data).await.is_err() {
                    break;
                }
                sent.fetch_sub(data.len(), Relaxed);
            }
        };
        // Over once everything read is written, or the receiver is gone
        tokio::select! {
            () = write => {}
            () = async { read.await; std::future::pending().await } => {}
        }
    }

    fn freeze(&self) {
        self.frozen
            .store(true, std::sync::atomic::Ordering::Relaxed);
    }
}

impl Drop for Proxy {
    fn drop(&mut self) {
        // All relay tasks (and sockets) drop together with the JoinSet.
        self.task.abort();
    }
}

// ---------- tests ----------

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn host_key_unknown_then_trusted() {
    for b in backends().await {
        let pattern = host_pattern(&b.host, b.port);
        edit_known_hosts(|t| {
            t.lines()
                .filter(|l| !line_matches(l, &pattern))
                .map(|l| format!("{l}\n"))
                .collect()
        });
        let r = req(&b);
        let Ok(ConnectResult::HostKeyUnknown {
            host,
            port,
            algorithm,
            fingerprint: fp,
            hop: HOP_TARGET,
            jump_id: None,
        }) = connect(&r).await
        else {
            panic!("{}: expected an unknown key", b.name);
        };
        assert_eq!((host.as_str(), port), (b.host.as_str(), b.port));
        assert!(!algorithm.is_empty());
        if let Some(s) = &b.server {
            assert_eq!(fp, fingerprint(&s.host_key));
        }
        assert!(
            trust(&b.host, b.port, "SHA256:wrong", false).is_err(),
            "an unseen key cannot be confirmed"
        );
        trust(&b.host, b.port, &fp, false).unwrap();
        let Ok(ConnectResult::Connected { conn_id, .. }) = connect(&r).await else {
            panic!("{}: should connect once trusted", b.name);
        };
        disconnect(&conn_id).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn host_key_connect_once() {
    let b = in_process(Opts::default()).await;
    let pattern = host_pattern(&b.host, b.port);
    let in_vault = || {
        vault::known_hosts_get()
            .unwrap()
            .lines()
            .any(|l| line_matches(l, &pattern))
    };
    let r = req(&b);
    let Ok(ConnectResult::HostKeyUnknown {
        fingerprint: fp, ..
    }) = connect(&r).await
    else {
        panic!("expected an unknown key");
    };
    trust_with(&b.host, b.port, &fp, false, true).unwrap();
    let conn_id = connect_ok(&r).await;
    disconnect(&conn_id).await;
    assert!(!in_vault(), "a key trusted once must not be saved");

    // A key the vault knows differently is still reported as changed, and cannot be trusted "once".
    let stale = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    edit_known_hosts(|t| add_known_host(t, &b.host, b.port, stale.public_key(), true).unwrap());
    let res = connect(&r).await;
    let Ok(ConnectResult::HostKeyChanged {
        fingerprint: fp, ..
    }) = res
    else {
        panic!("expected a changed key: {}", show(&res));
    };
    assert!(trust_with(&b.host, b.port, &fp, false, true).is_err());
    edit_known_hosts(|t| {
        t.lines()
            .filter(|l| !line_matches(l, &pattern))
            .map(|l| format!("{l}\n"))
            .collect()
    });
    app()
        .state::<SshState>()
        .session_keys
        .lock()
        .unwrap()
        .clear();
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn host_key_changed_detected() {
    for b in backends().await {
        let r = req(&b);
        disconnect(&connect_ok(&r).await).await;
        let stale = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
        let stale_fp = fingerprint(stale.public_key());
        edit_known_hosts(|t| add_known_host(t, &b.host, b.port, stale.public_key(), true).unwrap());

        let res = connect(&r).await;
        let Ok(ConnectResult::HostKeyChanged {
            fingerprint: fp,
            previous_fingerprint,
            ..
        }) = res
        else {
            panic!("{}: expected a changed key: {}", b.name, show(&res));
        };
        assert_eq!(previous_fingerprint, stale_fp);
        assert_ne!(fp, stale_fp);
        assert!(
            trust(&b.host, b.port, &fp, false).is_err(),
            "must not be replaced without explicit confirmation"
        );
        trust(&b.host, b.port, &fp, true).unwrap();
        let res = connect(&r).await;
        let Ok(ConnectResult::Connected { conn_id, .. }) = res else {
            panic!("{}: {}", b.name, show(&res));
        };
        disconnect(&conn_id).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn password_auth() {
    for b in backends().await {
        let mut r = req(&b);
        disconnect(&connect_ok(&r).await).await;

        r["secret"] = "wrong-password".into();
        let res = connect(&r).await;
        assert!(
            matches!(
                &res,
                Ok(ConnectResult::AuthFailed {
                    hop: HOP_TARGET,
                    ..
                })
            ),
            "{}: {}",
            b.name,
            show(&res)
        );
        r["secret"] = Value::Null;
        let res = connect(&r).await;
        assert!(
            matches!(
                &res,
                Ok(ConnectResult::NeedSecret {
                    kind: "password",
                    hop: HOP_TARGET,
                    ..
                })
            ),
            "{}: {}",
            b.name,
            show(&res)
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn publickey_auth() {
    for b in backends().await {
        disconnect(&connect_ok(&key_req(&b, &b.key, None)).await).await;

        let res = connect(&key_req(&b, &b.enc_key, None)).await;
        assert!(
            matches!(
                &res,
                Ok(ConnectResult::NeedSecret {
                    kind: "passphrase",
                    hop: HOP_TARGET,
                    ..
                })
            ),
            "{}: {}",
            b.name,
            show(&res)
        );
        let res = connect(&key_req(&b, &b.enc_key, Some("wrong"))).await;
        assert!(
            matches!(&res, Ok(ConnectResult::AuthFailed { message, .. }) if message == "err.ssh.badPassphrase"),
            "{}: {}",
            b.name,
            show(&res)
        );
        let res = connect(&key_req(&b, &b.enc_key, Some(&b.passphrase))).await;
        let Ok(ConnectResult::Connected { conn_id, .. }) = res else {
            panic!("{}: {}", b.name, show(&res));
        };
        disconnect(&conn_id).await;
    }
}

/// In-process: the password round is answered automatically, the code round is asked; wrong code, cancel, save.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn keyboard_interactive_2fa() {
    let b = in_process(Opts {
        otp: true,
        ..Default::default()
    })
    .await;
    let profile = save_profile(&b, None, None);
    let mut r = req(&b);
    r["profileId"] = profile.as_str().into();
    r["saveSecret"] = true.into();

    let ask = |res: CmdResult<ConnectResult>| match res {
        Ok(ConnectResult::NeedInteractive {
            pending_id,
            hop,
            jump_id,
            name,
            instructions,
            prompts,
        }) => {
            assert_eq!((hop, jump_id), (HOP_TARGET, None));
            assert_eq!(name, "XAXA 2FA");
            assert!(!instructions.is_empty());
            assert_eq!(
                prompts.len(),
                1,
                "password round should be answered automatically"
            );
            assert_eq!(
                (prompts[0].text.as_str(), prompts[0].echo),
                (CODE_PROMPT, false)
            );
            pending_id
        }
        other => panic!("expected a 2FA prompt: {}", show(&other)),
    };

    // First connection: host key.
    let Ok(ConnectResult::HostKeyUnknown { fingerprint, .. }) = connect(&r).await else {
        panic!("expected an unknown key");
    };
    trust(&b.host, b.port, &fingerprint, false).unwrap();

    // Wrong code → authFailed; the password is not saved.
    let id = ask(connect(&r).await);
    let res = respond(&id, &["000000"]).await;
    assert!(
        matches!(&res, Ok(ConnectResult::AuthFailed { message, hop: HOP_TARGET, .. }) if message == "err.ssh.kiRejected"),
        "{}",
        show(&res)
    );
    assert!(secrets::get(&profile).unwrap().is_none());

    // Cancel: the pending login is removed, a later answer is rejected.
    let id = ask(connect(&r).await);
    ssh_auth_cancel(app().state(), id.clone()).unwrap();
    assert!(respond(&id, &[OTP]).await.is_err());

    // A mismatched answer count ends the attempt.
    let id = ask(connect(&r).await);
    assert!(respond(&id, &[OTP, "extra"]).await.is_err());

    // Correct code → connected; only the password goes to the vault (not the code).
    let id = ask(connect(&r).await);
    let res = respond(&id, &[OTP]).await;
    let Ok(ConnectResult::Connected { conn_id, .. }) = res else {
        panic!("{}", show(&res));
    };
    assert_eq!(
        secrets::get(&profile)
            .unwrap()
            .as_deref()
            .map(String::as_str),
        Some(PASSWORD)
    );
    assert!(
        app()
            .state::<SshState>()
            .auth_waiters
            .lock()
            .unwrap()
            .is_empty()
    );
    disconnect(&conn_id).await;
}

/// The profile's TOTP secret answers the code round automatically (target and jump host each use their own profile);
/// a rejected code is not sent again: the repeated prompt goes to the user.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn keyboard_interactive_totp_autofill() {
    const SECRET: &str = "JBSWY3DPEHPK3PXP";
    const OTHER: &str = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    let b = in_process(Opts {
        otp: true,
        totp_secret: Some(SECRET),
        code_retry: true,
        ..Default::default()
    })
    .await;
    let profile = save_profile(&b, None, None);
    let mut r = req(&b);
    r["profileId"] = profile.as_str().into();

    profiles::totp_set(profile.clone(), SECRET.into()).unwrap();
    let (c, asked) = drive(&r, None).await.unwrap();
    assert!(asked.is_empty(), "{asked:?}");
    disconnect(&c).await;

    // Without a saved TOTP secret the code is asked.
    profiles::totp_clear(profile.clone()).unwrap();
    match connect(&r).await {
        Ok(ConnectResult::NeedInteractive { pending_id, .. }) => {
            ssh_auth_cancel(app().state(), pending_id).unwrap();
        }
        other => panic!("expected a 2FA prompt: {}", show(&other)),
    }

    // Wrong secret: autofilled once, then the server's repeated prompt is asked and the user's code is accepted.
    profiles::totp_set(profile.clone(), OTHER.into()).unwrap();
    let code = crate::totp::generate_now(SECRET).unwrap().code;
    let (c, asked) = drive(&r, Some(&code)).await.unwrap();
    assert_eq!(asked, [HOP_TARGET]);
    disconnect(&c).await;

    // Jump host with its own TOTP profile.
    let target = in_process(Opts::default()).await;
    let mut r = req(&target);
    r["jumpProfileId"] = profile.as_str().into();
    r["jumpSecrets"] = serde_json::json!({ profile.as_str(): b.password.as_str() });
    profiles::totp_set(profile.clone(), SECRET.into()).unwrap();
    let (c, asked) = drive(&r, None).await.unwrap();
    assert!(asked.is_empty(), "{asked:?}");
    disconnect(&c).await;
    profiles::profile_delete(profile).unwrap();
}

/// `AuthenticationMethods publickey,keyboard-interactive`: key gives partial success, then the code.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn publickey_then_keyboard_interactive() {
    let b = in_process(Opts {
        key_then_otp: true,
        ..Default::default()
    })
    .await;
    let (conn_id, asked) = drive(&key_req(&b, &b.key, None), Some(OTP)).await.unwrap();
    assert_eq!(asked, [HOP_TARGET]);
    disconnect(&conn_id).await;

    let res = drive(&key_req(&b, &b.key, None), Some("000000")).await;
    assert!(res.is_err_and(|e| e.contains("authFailed")));
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn shell_open_reports_server_rejection() {
    let b = in_process(Opts {
        reject_shell: true,
        ..Opts::default()
    })
    .await;
    let mut request = req(&b);
    request["forwardAgent"] = json!(true);
    let c = connect_ok(&request).await;
    let result = ssh_open_shell(
        app().clone(),
        app().state(),
        app().state(),
        c.clone(),
        80,
        24,
        Channel::new(|_| Ok(())),
        None,
    )
    .await;
    disconnect(&c).await;

    assert!(result.is_err_and(|e| e.starts_with("err.term.shell|")));
}

/// A real X server is reachable (Xvfb under xvfb-run in CI, WSLg locally); the Windows job has none.
fn has_x_server() -> bool {
    std::env::var_os("DISPLAY").is_some_and(|d| !d.is_empty())
}

async fn open_shell(conn_id: &str) -> String {
    ssh_open_shell(
        app().clone(),
        app().state(),
        app().state(),
        conn_id.into(),
        80,
        24,
        Channel::new(|_| Ok(())),
        None,
    )
    .await
    .unwrap()
}

async fn x11_reply(probe: &server::X11Probe) -> Vec<u8> {
    wait_until("x11 reply", || probe.reply.lock().unwrap().is_some()).await;
    probe.reply.lock().unwrap().take().unwrap()
}

fn x11_req(b: &Backend, trusted: bool) -> Value {
    let mut r = req(b);
    r["forwardX11"] = json!(true);
    r["forwardX11Trusted"] = json!(trusted);
    r
}

/// X11 forwarding against the real X server of the test display: the setup with our fake cookie reaches the X
/// server with the real one (reply 1 = Success) in trusted and untrusted (xauth) mode; a wrong cookie is dropped.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn x11_forwarding_swaps_the_cookie_and_rejects_others() {
    for (trusted, wrong_cookie) in [(true, false), (false, false), (true, true)] {
        if !wrong_cookie && !has_x_server() {
            continue;
        }
        let probe = server::X11Probe {
            wrong_cookie,
            ..Default::default()
        };
        let b = in_process(Opts {
            x11: Some(probe.clone()),
            ..Opts::default()
        })
        .await;
        let c = connect_ok(&x11_req(&b, trusted)).await;
        open_shell(&c).await;
        let reply = x11_reply(&probe).await;
        disconnect(&c).await;
        let case = format!("trusted {trusted}, wrong cookie {wrong_cookie}");
        if wrong_cookie {
            assert!(reply.is_empty(), "{case}: {reply:?}");
        } else {
            assert_eq!(reply.first(), Some(&1), "{case}: {reply:?}");
        }
    }
}

/// X11 channels the client did not ask for are rejected: without -X, and on a jump host while the target has -X.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn x11_channels_only_from_the_target_that_asked() {
    let unrequested = server::X11Probe {
        unrequested: true,
        ..Default::default()
    };
    let b = in_process(Opts {
        x11: Some(unrequested.clone()),
        ..Opts::default()
    })
    .await;
    let c = connect_ok(&req(&b)).await;
    open_shell(&c).await;
    assert!(x11_reply(&unrequested).await.is_empty());
    disconnect(&c).await;

    // ProxyJump: the jump host opens an X11 channel when the target is tunneled; the target asked for X11.
    let jump_probe = server::X11Probe {
        unrequested: true,
        ..Default::default()
    };
    let target_probe = server::X11Probe::default();
    let jump = in_process(Opts {
        x11: Some(jump_probe.clone()),
        ..Opts::default()
    })
    .await;
    let target = in_process(Opts {
        x11: Some(target_probe.clone()),
        ..Opts::default()
    })
    .await;
    let mut r = x11_req(&target, true);
    r["jumpProfileId"] = save_profile(&jump, None, Some(&jump.key)).into();
    let c = connect_ok(&r).await;
    assert!(x11_reply(&jump_probe).await.is_empty());
    open_shell(&c).await;
    let reply = x11_reply(&target_probe).await;
    disconnect(&c).await;
    assert_eq!(target_probe.cookies.lock().unwrap().len(), 1);
    if has_x_server() {
        assert_eq!(reply.first(), Some(&1), "{reply:?}");
    }
}

/// At most `x11::MAX_CHANNELS` X11 channels at once; ones that never send a setup are closed after the setup timeout.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn x11_channels_are_bounded_and_time_out() {
    let probe = server::X11Probe {
        flood: crate::x11::MAX_CHANNELS + 1,
        ..Default::default()
    };
    let b = in_process(Opts {
        x11: Some(probe.clone()),
        ..Opts::default()
    })
    .await;
    let c = connect_ok(&x11_req(&b, true)).await;
    open_shell(&c).await;
    wait_until("x11 flood", || probe.flood_result.lock().unwrap().is_some()).await;
    disconnect(&c).await;
    let n = crate::x11::MAX_CHANNELS;
    assert_eq!(*probe.flood_result.lock().unwrap(), Some((n, n)));
}

/// Split panes: every shell sends x11-req with the connection's one fake cookie; a refusal is shown once.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn x11_split_panes_share_the_cookie_and_warn_once() {
    let (listener, warnings) = collect("ssh-warning").await;
    let probe = server::X11Probe {
        refuse: true,
        ..Default::default()
    };
    let b = in_process(Opts {
        x11: Some(probe.clone()),
        ..Opts::default()
    })
    .await;
    let c = connect_ok(&x11_req(&b, false)).await;
    open_shell(&c).await;
    open_shell(&c).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    disconnect(&c).await;
    app().unlisten(listener);
    let cookies = probe.cookies.lock().unwrap().clone();
    assert_eq!(cookies.len(), 2);
    assert_eq!(cookies[0], cookies[1]);
    let refused: Vec<_> = warnings
        .lock()
        .unwrap()
        .iter()
        .filter(|w| w["connId"] == c.as_str() && w["message"] == "err.x11.refused")
        .cloned()
        .collect();
    assert_eq!(refused.len(), 1, "{refused:?}");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn shell_open_write_read_exit() {
    let (exit_listener, exits) = collect("term-exit").await;
    for b in backends().await {
        let conn_id = connect_ok(&req(&b)).await;
        let out = Arc::new(Mutex::new(Vec::new()));
        let sink = out.clone();
        let on_data = Channel::new(move |body| {
            if let InvokeResponseBody::Raw(bytes) = body {
                sink.lock().unwrap().extend_from_slice(&bytes);
            }
            Ok(())
        });
        let term_id = ssh_open_shell(
            app().clone(),
            app().state(),
            app().state(),
            conn_id.clone(),
            80,
            24,
            on_data,
            None,
        )
        .await
        .unwrap();
        term::term_write(
            app().state(),
            term_id.clone(),
            "echo xaxa-e2e-$((6*7))\n".into(),
        )
        .unwrap();
        term::term_resize(app().state(), term_id.clone(), 100, 30).unwrap();
        let text = || String::from_utf8_lossy(&out.lock().unwrap()).into_owned();
        // A real shell evaluates the expression; the fake shell writes the argument verbatim on a new line.
        let expected = if b.server.is_some() {
            "\r\nxaxa-e2e-$((6*7))\r\n"
        } else {
            "xaxa-e2e-42"
        };
        wait_until("shell output", || text().contains(expected)).await;
        term::term_write(app().state(), term_id.clone(), "exit 3\n".into()).unwrap();
        assert_eq!(
            wait_event(&exits, "termId", &term_id).await["code"],
            3,
            "{}",
            b.name
        );
        assert!(term::term_write(app().state(), term_id, "x".into()).is_err());
        disconnect(&conn_id).await;
    }
    app().unlisten(exit_listener);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn shell_auto_log_records_from_the_first_byte() {
    let (exit_listener, exits) = collect("term-exit").await;
    for b in backends().await {
        let dir = std::env::temp_dir().join(format!("xaxa-e2e-autolog-{}", uuid::Uuid::new_v4()));
        let conn_id = connect_ok(&req(&b)).await;
        let out = Arc::new(Mutex::new(Vec::new()));
        let sink = out.clone();
        let on_data = Channel::new(move |body| {
            if let InvokeResponseBody::Raw(bytes) = body {
                sink.lock().unwrap().extend_from_slice(&bytes);
            }
            Ok(())
        });
        let log = serde_json::from_value(json!({
            "name": "../e2e profile", "dir": dir, "plain": false, "timestamps": true, "utcOffsetMin": 0
        }))
        .unwrap();
        let term_id = ssh_open_shell(
            app().clone(),
            app().state(),
            app().state(),
            conn_id.clone(),
            80,
            24,
            on_data,
            Some(log),
        )
        .await
        .unwrap();
        term::term_write(app().state(), term_id.clone(), "echo auto-log\n".into()).unwrap();
        wait_until("shell output", || {
            find(&out.lock().unwrap(), b"auto-log").is_some()
        })
        .await;
        term::term_write(app().state(), term_id.clone(), "exit 0\n".into()).unwrap();
        wait_event(&exits, "termId", &term_id).await;
        // Raw mode: the file holds exactly what the terminal received, banner and first prompt included.
        let files: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect();
        assert_eq!(files.len(), 1, "{}", b.name);
        let name = files[0].file_name().unwrap().to_string_lossy().into_owned();
        assert!(
            name.starts_with("e2e_profile_") && name.ends_with(".log"),
            "{name}"
        );
        wait_until("log file", || {
            std::fs::read(&files[0]).unwrap() == *out.lock().unwrap()
        })
        .await;
        disconnect(&conn_id).await;
        let _ = std::fs::remove_dir_all(&dir);
    }
    app().unlisten(exit_listener);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn shell_auto_log_failure_refuses_the_shell() {
    for b in backends().await {
        // A regular file where the log folder should be
        let not_dir =
            std::env::temp_dir().join(format!("xaxa-e2e-notdir-{}", uuid::Uuid::new_v4()));
        std::fs::write(&not_dir, "").unwrap();
        let conn_id = connect_ok(&req(&b)).await;
        let log = serde_json::from_value(json!({
            "name": "e2e", "dir": not_dir, "plain": true, "timestamps": true, "utcOffsetMin": 0
        }))
        .unwrap();
        let before = app().state::<term::Terminals>().count();
        let err = ssh_open_shell(
            app().clone(),
            app().state(),
            app().state(),
            conn_id.clone(),
            80,
            24,
            Channel::new(|_| Ok(())),
            Some(log),
        )
        .await
        .unwrap_err();
        assert!(err.starts_with("err.log.autoOpen|"), "{}: {err}", b.name);
        assert_eq!(
            app().state::<term::Terminals>().count(),
            before,
            "{}",
            b.name
        );
        // The connection itself stays usable
        Shell::open(&conn_id, 80, 24).await.write("exit\n");
        disconnect(&conn_id).await;
        let _ = std::fs::remove_file(&not_dir);
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn sftp_operations() {
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let (ssh, st) = (app().state::<SshState>(), app().state::<sftp::SftpState>());
        let home = sftp::sftp_home(ssh.clone(), st.clone(), c.clone())
            .await
            .unwrap();
        let dir_name = format!("xaxa-e2e-{}", uuid::Uuid::new_v4().simple());
        let base = format!("{}/{dir_name}", home.trim_end_matches('/'));
        let names = |list: Vec<crate::types::FileEntry>| {
            list.into_iter().map(|e| e.name).collect::<Vec<_>>()
        };
        let list = |p: String| sftp::sftp_list(app().state(), app().state(), c.clone(), p);

        sftp::sftp_mkdir(ssh.clone(), st.clone(), c.clone(), base.clone())
            .await
            .unwrap();
        let note = format!("{base}/note.txt");
        // Non-ASCII text checks the UTF-8 round trip.
        for text in ["hello wörld\n", "second version\n"] {
            sftp::sftp_write_text(
                ssh.clone(),
                st.clone(),
                c.clone(),
                note.clone(),
                text.into(),
                None,
            )
            .await
            .unwrap();
            let read = sftp::sftp_read_text(ssh.clone(), st.clone(), c.clone(), note.clone())
                .await
                .unwrap();
            assert_eq!(read, text, "{}", b.name);
        }

        let data: Vec<u8> = (0..300_000u32)
            .map(|i| (i.wrapping_mul(2_654_435_761) >> 24) as u8)
            .collect();
        let local = work_dir().join(format!("{dir_name}-up.bin"));
        let local_back = work_dir().join(format!("{dir_name}-down.bin"));
        std::fs::write(&local, &data).unwrap();
        let remote = format!("{base}/payload.bin");
        sftp::sftp_upload(
            app().clone(),
            ssh.clone(),
            st.clone(),
            c.clone(),
            local.to_string_lossy().into(),
            remote.clone(),
            "e2e-up".into(),
            false,
            None,
            None,
        )
        .await
        .unwrap();
        sftp::sftp_download(
            app().clone(),
            ssh.clone(),
            st.clone(),
            c.clone(),
            remote.clone(),
            local_back.to_string_lossy().into(),
            "e2e-down".into(),
            false,
            None,
            None,
        )
        .await
        .unwrap();
        assert!(
            std::fs::read(&local_back).unwrap() == data,
            "{}: downloaded data differs",
            b.name
        );
        let _ = (
            std::fs::remove_file(&local),
            std::fs::remove_file(&local_back),
        );

        assert_eq!(
            names(list(base.clone()).await.unwrap()),
            ["note.txt", "payload.bin"]
        );
        sftp::sftp_rename(
            ssh.clone(),
            st.clone(),
            c.clone(),
            note,
            format!("{base}/renamed.txt"),
        )
        .await
        .unwrap();
        assert_eq!(
            names(list(base.clone()).await.unwrap()),
            ["payload.bin", "renamed.txt"]
        );
        sftp::sftp_remove(
            app().clone(),
            ssh.clone(),
            st.clone(),
            c.clone(),
            remote,
            false,
            None,
        )
        .await
        .unwrap();
        assert_eq!(names(list(base.clone()).await.unwrap()), ["renamed.txt"]);
        // The end of a move: what was not transferred keeps its folder
        let sub = format!("{base}/moved");
        sftp::sftp_mkdir(ssh.clone(), st.clone(), c.clone(), sub.clone())
            .await
            .unwrap();
        let end_move = async |files: Vec<String>| {
            let dirs = vec![base.clone(), sub.clone()];
            sftp::sftp_remove_moved(
                ssh.clone(),
                st.clone(),
                c.clone(),
                base.clone(),
                files,
                dirs,
            )
            .await
        };
        assert_eq!(end_move(vec![]).await, Ok(false));
        assert_eq!(names(list(base.clone()).await.unwrap()), ["renamed.txt"]);
        assert!(end_move(vec![format!("{base}/../x")]).await.is_err());
        sftp::sftp_remove(
            app().clone(),
            ssh.clone(),
            st.clone(),
            c.clone(),
            base.clone(),
            true,
            None,
        )
        .await
        .unwrap();
        assert!(!names(list(home.clone()).await.unwrap()).contains(&dir_name));
        disconnect(&c).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn local_forward_round_trip() {
    let echo = echo_server().await;
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let port = free_port();
        let id = start_forward(
            &c,
            json!({"kind": "local", "bindHost": "127.0.0.1", "bindPort": port,
                   "destHost": "127.0.0.1", "destPort": echo.port()}),
        )
        .await;
        for msg in [&b"hello"[..], &[7u8; 50_000]] {
            let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            echo_round_trip(&mut s, msg).await;
        }
        forward::forward_stop(app().state(), id).await.unwrap();

        // A target that is not listening: the tunnel stays, its row says why connections fail.
        let (port, closed) = (free_port(), free_port());
        let id = start_forward(
            &c,
            json!({"kind": "local", "bindHost": "127.0.0.1", "bindPort": port,
                   "destHost": "127.0.0.1", "destPort": closed}),
        )
        .await;
        let row = || {
            let list = serde_json::to_value(forward::forward_list(app().state()).unwrap()).unwrap();
            let rows = list.as_array().unwrap().clone();
            rows.into_iter().find(|f| f["id"] == id.as_str()).unwrap()
        };
        assert_eq!(
            (row()["error"].clone(), row()["traffic"][0].clone()),
            (Value::Null, 0.into())
        );
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        assert_eq!(s.read(&mut [0]).await.unwrap_or(0), 0);
        let error = row()["error"].as_str().unwrap_or_default().to_string();
        assert!(
            error.starts_with("err.forward.unreachable|") && error.contains(&closed.to_string()),
            "{error}"
        );
        forward::forward_stop(app().state(), id).await.unwrap();
        disconnect(&c).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn socks5_connect_round_trip() {
    let echo = echo_server().await;
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let port = free_port();
        let id = start_forward(
            &c,
            json!({"kind": "dynamic", "bindHost": "127.0.0.1", "bindPort": port}),
        )
        .await;
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(&[5, 1, 0]).await.unwrap();
        let mut hello = [0; 2];
        s.read_exact(&mut hello).await.unwrap();
        assert_eq!(hello, [5, 0]);
        let [hi, lo] = echo.port().to_be_bytes();
        s.write_all(&[5, 1, 0, 1, 127, 0, 0, 1, hi, lo])
            .await
            .unwrap();
        let mut reply = [0; 10];
        tokio::time::timeout(WAIT, s.read_exact(&mut reply))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reply[..2], [5, 0], "{}: SOCKS CONNECT failed", b.name);
        echo_round_trip(&mut s, b"socks-hello").await;
        forward::forward_stop(app().state(), id).await.unwrap();
        disconnect(&c).await;
    }
}

/// In-process: password target via a jump host that asks for 2FA; external: the same server through itself.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn proxy_jump() {
    let jump = in_process(Opts {
        otp: true,
        ..Default::default()
    })
    .await;
    let target = in_process(Opts::default()).await;
    let mut pairs = vec![(jump, target)];
    if let (Some(j), Some(t)) = (external(), external()) {
        pairs.push((j, t));
    }
    for (jump, target) in pairs {
        let jump_profile = save_profile(&jump, None, None);
        let mut r = req(&target);
        r["jumpProfileId"] = jump_profile.as_str().into();
        r["jumpSecrets"] = serde_json::json!({ jump_profile.as_str(): jump.password.as_str() });
        let (c, asked) = drive(&r, Some(OTP)).await.unwrap();
        if jump.server.is_some() {
            assert!(
                !asked.is_empty() && asked.iter().all(|h| *h == HOP_JUMP),
                "{asked:?}"
            );
        }
        let home = sftp::sftp_home(app().state(), app().state(), c.clone())
            .await
            .unwrap();
        assert!(!home.is_empty());
        // SFTP opens on the target, not the jump host: only the marker file in the target's root is visible.
        if let Some(s) = &target.server {
            std::fs::write(s.root.join("target-marker"), "").unwrap();
            assert!(
                Sftp(c.clone())
                    .names(&home)
                    .await
                    .contains(&"target-marker".to_string())
            );
        }

        // The dialog names the jump host that asks, also in a chain.
        if jump.server.is_some() {
            let Ok(ConnectResult::NeedInteractive {
                pending_id,
                jump_id,
                ..
            }) = connect(&r).await
            else {
                panic!("expected a 2FA prompt from the jump host");
            };
            assert_eq!(jump_id.as_deref(), Some(jump_profile.as_str()));
            ssh_auth_cancel(app().state(), pending_id).unwrap();
        }

        // A wrong jump host password fails at the jump hop.
        r["jumpSecrets"] = serde_json::json!({ jump_profile.as_str(): "wrong" });
        let res = connect(&r).await;
        assert!(
            matches!(
                &res,
                Ok(ConnectResult::AuthFailed { hop: HOP_JUMP, .. })
                    | Ok(ConnectResult::NeedInteractive { hop: HOP_JUMP, .. })
            ),
            "{}",
            show(&res)
        );
        if let Ok(ConnectResult::NeedInteractive { pending_id, .. }) = res {
            ssh_auth_cancel(app().state(), pending_id).unwrap();
        }
        disconnect(&c).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn disconnect_cleanup() {
    let (closed_listener, closed) = collect("ssh-closed").await;
    let echo = echo_server().await;
    for b in backends().await {
        let c = connect_ok(&req(&b)).await;
        let port = free_port();
        let fwd = start_forward(
            &c,
            json!({"kind": "local", "bindHost": "127.0.0.1", "bindPort": port,
                   "destHost": "127.0.0.1", "destPort": echo.port()}),
        )
        .await;
        sftp::sftp_home(app().state(), app().state(), c.clone())
            .await
            .unwrap();

        disconnect(&c).await;
        assert!(app().state::<SshState>().handle(&c).is_err());
        assert!(
            wait_event(&closed, "connId", &c).await["reason"].is_null(),
            "user disconnect has no reason"
        );
        let forwards = serde_json::to_value(forward::forward_list(app().state()).unwrap()).unwrap();
        assert!(
            forwards
                .as_array()
                .unwrap()
                .iter()
                .all(|f| f["id"] != fwd.as_str())
        );
        assert!(
            sftp::sftp_home(app().state(), app().state(), c.clone())
                .await
                .is_err()
        );
        let mut refused = false;
        for _ in 0..50 {
            if TcpStream::connect(("127.0.0.1", port)).await.is_err() {
                refused = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(refused, "{}: forward port should close", b.name);
        // A second disconnect is a silent no-op.
        disconnect(&c).await;

        // Server-side close: ssh-closed with a reason.
        if let Some(s) = &b.server {
            let c = connect_ok(&req(&b)).await;
            s.kick().await;
            assert!(
                wait_event(&closed, "connId", &c).await["reason"].is_string(),
                "server close has a reason"
            );
            assert!(app().state::<SshState>().handle(&c).is_err());
        }
    }
    app().unlisten(closed_listener);
}

// ---------- vault commands (no SSH needed) ----------

const MASTER: &str = "test-master-password";

fn has_totp(id: &str) -> bool {
    let list = serde_json::to_value(profiles::profiles_list().unwrap()).unwrap();
    let p = list
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == id)
        .cloned();
    // the field is omitted when false
    p.unwrap()["hasTotp"] == true
}

/// The TOTP secret is stored per profile (otpauth:// URIs accepted too), codes are generated, it is cleared.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn totp_commands() {
    let _ = app();
    const SECRET: &str = "JBSWY3DPEHPK3PXP";
    let id = uuid::Uuid::new_v4().to_string();
    let p: profiles::ProfileInput = serde_json::from_value(json!({
        "id": id, "name": "e2e totp", "group": null, "host": "127.0.0.1", "port": 22,
        "username": "u", "auth": "password", "keyPath": null, "jumpProfileId": null,
    }))
    .unwrap();
    profiles::profile_save(p, None).unwrap();
    assert!(!has_totp(&id));
    assert_eq!(
        profiles::totp_code(id.clone()).unwrap_err(),
        "err.totp.notFound"
    );
    assert_eq!(
        profiles::totp_set("missing".into(), SECRET.into()).unwrap_err(),
        "err.profile.notFound"
    );
    assert!(profiles::totp_set(id.clone(), "short".into()).is_err());
    assert!(!has_totp(&id));

    let uri = format!("otpauth://totp/XAXA:u?secret={SECRET}&issuer=XAXA");
    profiles::totp_set(id.clone(), uri).unwrap();
    assert!(has_totp(&id));
    // A 30 s boundary may fall between calls: the code must match the previous or next window
    let before = crate::totp::generate_now(SECRET).unwrap();
    let got = profiles::totp_code(id.clone()).unwrap();
    let after = crate::totp::generate_now(SECRET).unwrap();
    assert!(
        got.code == before.code || got.code == after.code,
        "{}",
        got.code
    );
    assert!((1..=30).contains(&got.remaining_secs));

    profiles::totp_clear(id.clone()).unwrap();
    assert!(!has_totp(&id));
    assert_eq!(
        profiles::totp_code(id.clone()).unwrap_err(),
        "err.totp.notFound"
    );
    profiles::profile_delete(id).unwrap();
}

/// The vault dir moves (copy + pointer), writes go to the new dir; if the target has a vault, the vault locks
/// and that one opens. Relative/nonexistent dirs are rejected.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn vault_location_move_and_back() {
    let _ = app();
    let (locked_l, locked) = collect("vault-locked").await;
    let default = vault::vault_location_get().await.unwrap();
    assert!(!default.is_custom);
    for bad in ["relative/dir", "/xaxa-e2e-missing-dir"] {
        assert_eq!(
            vault::vault_location_set(Some(bad.into()), false).unwrap_err(),
            "err.fs.invalidPath"
        );
    }

    let target = work_dir().join(format!("sync-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&target).unwrap();
    let loc = vault::vault_location_set(Some(target.to_string_lossy().into()), false).unwrap();
    assert!(loc.is_custom);
    assert_eq!(PathBuf::from(&loc.dir), target);
    let moved = target.join("vault.xaxa");
    let before = std::fs::read(&moved).unwrap();
    // No copy is left in the default dir: it would keep opening with the old password after a password change
    let old_copy = PathBuf::from(&default.dir).join("vault.xaxa");
    assert!(!old_copy.exists() && !old_copy.with_extension("xaxa.bak").exists());
    // The vault stays unlocked; writes go to the file in the new dir
    let id = uuid::Uuid::new_v4().to_string();
    let p: profiles::ProfileInput = serde_json::from_value(json!({
        "id": id, "name": "e2e location", "group": null, "host": "127.0.0.1", "port": 22,
        "username": "u", "auth": "password", "keyPath": null, "jumpProfileId": null,
    }))
    .unwrap();
    profiles::profile_save(p, None).unwrap();
    assert_ne!(
        std::fs::read(&moved).unwrap(),
        before,
        "write did not reach the moved vault"
    );

    // A leftover from an older version in the default dir is set aside on the way back
    std::fs::write(&old_copy, &before).unwrap();
    // Back to default: the stale copy there is set aside, the current vault moves and stays unlocked
    let back = vault::vault_location_set(None, false).unwrap();
    assert!(!back.is_custom);
    assert_eq!(back.dir, default.dir);
    let status = serde_json::to_value(vault::vault_status().await.unwrap()).unwrap();
    assert_eq!(status["unlocked"], true);
    assert!(
        profiles::profiles_list()
            .unwrap()
            .iter()
            .any(|p| serde_json::to_value(p).unwrap()["id"] == id.as_str()),
        "change in the custom dir was not moved to the default"
    );
    let stale = std::fs::read_dir(&default.dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .any(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with("vault.xaxa.stale-")
        });
    assert!(stale, "stale copy must be set aside, not deleted");
    assert!(
        locked
            .lock()
            .unwrap()
            .iter()
            .all(|e| e.get("probe").is_some()),
        "vault must not lock on the way back"
    );
    app().unlisten(locked_l);
}

/// Reset (allowed on the lock screen) ends every live session: a new vault must not unlock into the old owner's
/// shells, tunnels or SFTP. vault_create stays refused while the locked vault exists.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn vault_reset_closes_live_sessions() {
    let (closed_listener, closed) = collect("ssh-closed").await;
    let echo = echo_server().await;
    let b = in_process(Opts::default()).await;
    let c = connect_ok(&req(&b)).await;
    let shell = open_shell(&c).await;
    let port = free_port();
    let fwd = start_forward(
        &c,
        json!({"kind": "local", "bindHost": "127.0.0.1", "bindPort": port,
               "destHost": "127.0.0.1", "destPort": echo.port()}),
    )
    .await;
    sftp::sftp_home(app().state(), app().state(), c.clone())
        .await
        .unwrap();

    vault::vault_lock().await.unwrap();
    assert_eq!(
        vault::vault_create("another-password".into())
            .await
            .unwrap_err(),
        "err.vault.exists"
    );
    // vault_reset minus the OS keyring step: the developer's real remembered key must stay untouched.
    tokio::task::spawn_blocking(vault::reset_and_close_sessions)
        .await
        .unwrap()
        .unwrap();

    assert!(app().state::<SshState>().handle(&c).is_err());
    wait_event(&closed, "connId", &c).await;
    assert_eq!(
        term::term_write(app().state(), shell, "id\n".into()).unwrap_err(),
        "err.term.notFound"
    );
    let forwards = serde_json::to_value(forward::forward_list(app().state()).unwrap()).unwrap();
    assert!(
        forwards
            .as_array()
            .unwrap()
            .iter()
            .all(|f| f["id"] != fwd.as_str())
    );
    let mut refused = false;
    for _ in 0..50 {
        if TcpStream::connect(("127.0.0.1", port)).await.is_err() {
            refused = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(refused, "forward port should close");

    // Restore the shared unlocked vault for the other tests.
    vault::vault_create(MASTER.into()).await.unwrap();
    app().unlisten(closed_listener);
}
