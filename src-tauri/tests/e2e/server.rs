//! In-process test SSH server (russh server + russh-sftp server): password, public key,
//! keyboard-interactive (password + verification code rounds), publickey→code partial success, fake shell,
//! SFTP on the real file system, fixed `ssh_stats` output, direct-tcpip (local/SOCKS forwarding, ProxyJump)
//! and tcpip-forward (remote/reverse forwarding).
use std::borrow::Cow;
use std::collections::HashMap;
use std::fs;
use std::io::{Seek as _, Write as _};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use russh::keys::{Algorithm, PrivateKey, PublicKey};
use russh::server::{self, Auth, ChannelOpenHandle, Msg, Response, Session, VerifiedPublicKey};
use russh::{
    Channel, ChannelId, ChannelMsg, ChannelOpenFailure, Disconnect, MethodKind, MethodSet,
};
use russh_sftp::protocol::{
    Attrs, Data, File, FileAttributes, Handle, Name, OpenFlags, SftpHandle, SftpString, Status,
    StatusCode, Version,
};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Notify, Semaphore};
use tokio::task::JoinHandle;

pub const OTP: &str = "123456";
pub const PASSWORD_PROMPT: &str = "Password: ";
pub const CODE_PROMPT: &str = "Verification code: ";
/// Every SFTP operation under a path component with this name fails with a permission error (root-owned dir in the OpenSSH container).
pub const DENIED: &str = "denied";

#[derive(Clone, Default)]
pub struct Opts {
    pub host_ca: Option<PrivateKey>,
    pub user: String,
    pub password: String,
    pub user_key: Option<PublicKey>,
    /// Password method disabled; keyboard-interactive in two rounds: password, then verification code.
    pub otp: bool,
    /// After the key is accepted, a code is also requested via keyboard-interactive (partial success).
    pub key_then_otp: bool,
    /// The code round expects the current TOTP code of this Base32 secret instead of `OTP`.
    pub totp_secret: Option<&'static str>,
    /// A wrong code is asked again (PAM retry) instead of ending keyboard-interactive.
    pub code_retry: bool,
    /// After the key is accepted, a password is also requested (`AuthenticationMethods publickey,password`).
    pub key_then_password: bool,
    pub reject_shell: bool,
    /// Commands print this and fail (Windows' cmd.exe, a router: no POSIX shell).
    pub exec_output: Option<&'static str>,
    /// The password request is never answered (client's authentication timeout).
    pub stall_auth: bool,
    pub reject_first_sftp_request: bool,
    /// The server is busy this long before it answers an SFTP subsystem request (Windows creating the user's profile).
    pub sftp_delay: std::time::Duration,
    /// SFTP subsystem requests accepted per connection; later ones are rejected (like OpenSSH's MaxSessions).
    pub sftp_channels: Option<usize>,
    /// Session channels opened per connection; later ones are refused (OpenSSH's MaxSessions, but closed ones count).
    pub session_channels: Option<usize>,
    /// SETSTAT with more than one attribute group is rejected (server without combined request support).
    pub reject_combined_setstat: bool,
    /// fsync@openssh.com is advertised/requested but answered with a failure.
    pub reject_fsync: bool,
    /// `copy-data` is advertised and done, counted in `COPIES`.
    pub copy_data: bool,
    pub reject_first_forward_cancel: bool,
    pub forward_cancel_gate: Option<Arc<Semaphore>>,
    pub gate: Option<Arc<Gate>>,
    /// SSH channel window; default 64 KiB (see `start`). The transfer benchmark uses russh/OpenSSH's 2 MiB.
    pub window_size: Option<u32>,
    /// TCP_NODELAY on accepted sockets (russh default: off, Nagle on).
    pub nodelay: bool,
    /// x11-req is accepted and answered with an X11 channel (otherwise refused).
    pub x11: Option<X11Probe>,
}

/// On x11-req the server opens an `x11` channel like sshd does for a remote X client: it sends an X11 connection
/// setup with the requested cookie (or a wrong one) and stores the first reply bytes (empty: the channel was refused or closed).
#[derive(Clone, Default)]
pub struct X11Probe {
    pub wrong_cookie: bool,
    /// x11-req is refused (sshd with `X11Forwarding no`).
    pub refuse: bool,
    /// Instead of one connection, this many x11 channels are opened at once and never send a setup.
    pub flood: usize,
    /// An x11 channel is opened without any x11-req: when a shell starts and when a direct-tcpip channel
    /// opens (a jump host).
    pub unrequested: bool,
    /// Cookies of the x11-req requests received.
    pub cookies: Arc<Mutex<Vec<String>>>,
    pub reply: Arc<Mutex<Option<Vec<u8>>>>,
    /// Flood: (channels the client accepted, how many of those it closed later).
    pub flood_result: Arc<Mutex<Option<(usize, usize)>>>,
}

impl X11Probe {
    fn connect(&self, handle: server::Handle, setup: Vec<u8>) {
        let slot = self.reply.clone();
        tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let mut reply = Vec::new();
            if let Ok(ch) = handle.channel_open_x11("127.0.0.1", 40000).await {
                let mut s = ch.into_stream();
                let _ = s.write_all(&setup).await;
                let mut buf = [0u8; 8];
                let _ = tokio::time::timeout(std::time::Duration::from_secs(10), async {
                    while reply.len() < 8 {
                        match s.read(&mut buf).await {
                            Ok(n) if n > 0 => reply.extend_from_slice(&buf[..n]),
                            _ => break,
                        }
                    }
                })
                .await;
            }
            *slot.lock().unwrap() = Some(reply);
        });
    }

    fn flood(&self, handle: server::Handle) {
        let (n, slot) = (self.flood, self.flood_result.clone());
        tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            let mut open = Vec::new();
            for _ in 0..n {
                if let Ok(ch) = handle.channel_open_x11("127.0.0.1", 40000).await {
                    open.push(ch.into_stream());
                }
            }
            let accepted = open.len();
            let mut closed = 0;
            for mut s in open {
                let mut b = [0u8; 1];
                let read = tokio::time::timeout(std::time::Duration::from_secs(15), s.read(&mut b));
                if matches!(read.await, Ok(Ok(0) | Err(_))) {
                    closed += 1;
                }
            }
            *slot.lock().unwrap() = Some((accepted, closed));
        });
    }
}

fn x11_setup(proto: &str, cookie: &[u8]) -> Vec<u8> {
    let pad = |v: &mut Vec<u8>| v.resize(v.len().div_ceil(4) * 4, 0);
    let mut v = vec![b'l', 0, 11, 0, 0, 0];
    v.extend_from_slice(&u16::try_from(proto.len()).unwrap().to_le_bytes());
    v.extend_from_slice(&u16::try_from(cookie.len()).unwrap().to_le_bytes());
    v.extend_from_slice(&[0, 0]);
    v.extend_from_slice(proto.as_bytes());
    pad(&mut v);
    v.extend_from_slice(cookie);
    pad(&mut v);
    v
}

/// Opening a file with this name fails with an error that ends a folder transfer.
pub const BROKEN: &str = "broken";

/// Holds the SFTP server at a given point (a deterministic "midway" for cancel and disconnect tests).
pub struct Gate {
    pub at: GateAt,
    /// Notifies when the server starts waiting.
    pub stalled: Notify,
    /// Once closed (`close`) the wait ends and never happens again.
    pub open: Semaphore,
    pub first_write_offset: AtomicU64,
}

pub enum GateAt {
    /// Reads/writes at or after this byte offset.
    Offset(u64),
    /// Directory listing (transfer planning phase).
    ReadDir,
    /// The first write at or after this offset is never done; everything else goes on.
    LostWrite(u64, AtomicBool),
    /// Writes at or after this offset fail (full disk).
    RefusedWrite(u64),
}

impl Gate {
    pub fn new(at: GateAt) -> Arc<Gate> {
        Arc::new(Gate {
            at,
            stalled: Notify::new(),
            open: Semaphore::new(0),
            first_write_offset: AtomicU64::new(u64::MAX),
        })
    }

    async fn pass(&self) {
        self.stalled.notify_one();
        let _ = self.open.acquire().await;
    }
}

pub struct TestServer {
    pub addr: SocketAddr,
    pub host_key: PublicKey,
    pub root: PathBuf,
    sessions: Arc<Mutex<Vec<server::Handle>>>,
    task: JoinHandle<()>,
}

impl TestServer {
    pub async fn start(opts: Opts) -> TestServer {
        let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
        let host_key = key.public_key().clone();
        let root =
            std::env::temp_dir().join(format!("xaxa-e2e-sftp-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&root).unwrap();
        let canon_root = fs::canonicalize(&root).unwrap();
        let mut methods = MethodSet::empty();
        for m in [
            MethodKind::Password,
            MethodKind::PublicKey,
            MethodKind::KeyboardInteractive,
        ] {
            methods.push(m);
        }
        let mut certificates = Vec::new();
        if let Some(ca) = &opts.host_ca {
            use russh::keys::ssh_key::certificate::{Builder, CertType};
            let mut builder =
                Builder::new(vec![2; 32], host_key.key_data().clone(), 0, u64::MAX).unwrap();
            builder.cert_type(CertType::Host).unwrap();
            builder.valid_principal("127.0.0.1").unwrap();
            certificates.push(builder.sign(ca).unwrap());
        }
        let mut config = server::Config::default();
        config.certificates = certificates;
        config.keys = vec![key];
        config.methods = methods;
        config.auth_rejection_time = std::time::Duration::ZERO;
        config.auth_rejection_time_initial = Some(std::time::Duration::ZERO);
        config.window_size = opts.window_size.unwrap_or(64 * 1024);
        let config = Arc::new(config);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let sessions = Arc::new(Mutex::new(Vec::new()));
        let stats_calls = Arc::new(AtomicU64::new(0));
        let task = {
            let (sessions, root) = (sessions.clone(), root.clone());
            tokio::spawn(async move {
                while let Ok((tcp, _)) = listener.accept().await {
                    // russh applies `Config::nodelay` only in its own accept loop, not in `run_stream`.
                    if opts.nodelay {
                        let _ = tcp.set_nodelay(true);
                    }
                    let handler = Conn {
                        opts: opts.clone(),
                        root: root.clone(),
                        canon_root: canon_root.clone(),
                        channels: HashMap::new(),
                        sizes: Arc::default(),
                        stats_calls: stats_calls.clone(),
                        ki_step: 0,
                        key_ok: false,
                        forwards: HashMap::new(),
                    };
                    // russh reads nothing while it writes: with russh on both ends, each side can wait for the other
                    // forever once the socket buffers are full (small on Windows). Keep reading, like OpenSSH.
                    // The benchmark (the only user of `window_size`) sends one way and measures the plain socket.
                    let session = if opts.window_size.is_some() {
                        server::run_stream(config.clone(), tcp, handler).await
                    } else {
                        let (near, mut far) = tokio::io::duplex(64 * 1024 * 1024);
                        let mut tcp = tcp;
                        tokio::spawn(async move {
                            let _ = tokio::io::copy_bidirectional(&mut tcp, &mut far).await;
                        });
                        server::run_stream(config.clone(), near, handler).await
                    };
                    if let Ok(s) = session {
                        sessions.lock().unwrap().push(s.handle());
                        tokio::spawn(s);
                    }
                }
            })
        };
        TestServer {
            addr,
            host_key,
            root,
            sessions,
            task,
        }
    }

    /// Closes all sessions from the server side (the client should get `ssh-closed`).
    pub async fn kick(&self) {
        let handles: Vec<_> = self.sessions.lock().unwrap().drain(..).collect();
        for h in handles {
            let _ = h
                .disconnect(
                    Disconnect::ByApplication,
                    "test server shut down".into(),
                    "en".into(),
                )
                .await;
        }
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.task.abort();
        let _ = fs::remove_dir_all(&self.root);
    }
}

type Sizes = Arc<Mutex<HashMap<ChannelId, (u32, u32)>>>;

struct Conn {
    opts: Opts,
    root: PathBuf,
    canon_root: PathBuf,
    channels: HashMap<ChannelId, Channel<Msg>>,
    /// PTY sizes (columns, rows); for `stty size` in the fake shell.
    sizes: Sizes,
    stats_calls: Arc<AtomicU64>,
    /// 0: not started, 1: password asked, 2: code asked
    ki_step: u8,
    key_ok: bool,
    /// Remote (-R) forward listeners: (address, port) -> accept task
    forwards: HashMap<(String, u32), JoinHandle<()>>,
}

impl Conn {
    /// An X11 channel nobody asked for (probe `unrequested`), with a well-formed setup.
    fn unrequested_x11(&self, session: &Session) {
        if let Some(p) = self.opts.x11.as_ref().filter(|p| p.unrequested) {
            p.connect(session.handle(), x11_setup("MIT-MAGIC-COOKIE-1", &[0; 16]));
        }
    }
}

impl Drop for Conn {
    fn drop(&mut self) {
        // Remote forward ports close when the session ends (same as OpenSSH)
        for (_, t) in self.forwards.drain() {
            t.abort();
        }
    }
}

fn partial(prompt: &'static str) -> Auth {
    Auth::Partial {
        name: "XAXA 2FA".into(),
        instructions: "Enter the code from your authenticator app.".into(),
        prompts: Cow::Owned(vec![(prompt.into(), false)]),
    }
}

impl Conn {
    fn code_ok(&self, answer: &[u8]) -> bool {
        let Some(secret) = self.opts.totp_secret else {
            return answer == OTP.as_bytes();
        };
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        // Like real servers, the previous 30 s window is accepted too (the client may generate just before a boundary).
        [now, now - 30]
            .iter()
            .any(|&t| crate::totp::generate_at(secret, t).unwrap().code.as_bytes() == answer)
    }
}

impl server::Handler for Conn {
    type Error = russh::Error;

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        if self.opts.stall_auth {
            std::future::pending::<()>().await;
        }
        let ok = !self.opts.otp && user == self.opts.user && password == self.opts.password;
        // Like OpenSSH, a wrong password after the accepted key may be tried again.
        Ok(match ok {
            true => Auth::Accept,
            false if self.key_ok => Auth::Reject {
                proceed_with_methods: Some(MethodSet::from(&[MethodKind::Password][..])),
                partial_success: false,
            },
            false => Auth::reject(),
        })
    }

    async fn auth_publickey(
        &mut self,
        user: &str,
        key: VerifiedPublicKey<'_>,
    ) -> Result<Auth, Self::Error> {
        let ok = user == self.opts.user
            && self
                .opts
                .user_key
                .as_ref()
                .is_some_and(|k| k.key_data() == key.public_key.key_data());
        if !ok {
            return Ok(Auth::reject());
        }
        let rest = if self.opts.key_then_otp {
            MethodKind::KeyboardInteractive
        } else if self.opts.key_then_password {
            MethodKind::Password
        } else {
            return Ok(Auth::Accept);
        };
        self.key_ok = true;
        let mut methods = MethodSet::empty();
        methods.push(rest);
        Ok(Auth::Reject {
            proceed_with_methods: Some(methods),
            partial_success: true,
        })
    }

    async fn auth_keyboard_interactive<'a>(
        &'a mut self,
        user: &str,
        _submethods: &str,
        response: Option<Response<'a>>,
    ) -> Result<Auth, Self::Error> {
        if user != self.opts.user {
            return Ok(Auth::reject());
        }
        let answer = response.and_then(|mut r| r.next()).map(|b| b.to_vec());
        let (step, auth) = match (self.ki_step, answer) {
            (0, None) if self.key_ok && self.opts.key_then_otp => (2, partial(CODE_PROMPT)),
            (0, None) if self.opts.otp => (1, partial(PASSWORD_PROMPT)),
            (1, Some(a)) if a == self.opts.password.as_bytes() => (2, partial(CODE_PROMPT)),
            (2, Some(a)) if self.code_ok(&a) => (0, Auth::Accept),
            (2, Some(_)) if self.opts.code_retry => (2, partial(CODE_PROMPT)),
            _ => (0, Auth::reject()),
        };
        self.ki_step = step;
        Ok(auth)
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        if let Some(left) = &mut self.opts.session_channels {
            if *left == 0 {
                reply.reject(ChannelOpenFailure::ResourceShortage).await;
                return Ok(());
            }
            *left -= 1;
        }
        self.channels.insert(channel.id(), channel);
        reply.accept().await;
        Ok(())
    }

    async fn channel_close(
        &mut self,
        _channel: ChannelId,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        CLOSED_BY_CLIENT.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    async fn pty_request(
        &mut self,
        channel: ChannelId,
        _term: &str,
        cols: u32,
        rows: u32,
        _pw: u32,
        _ph: u32,
        _modes: &[(russh::Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.sizes.lock().unwrap().insert(channel, (cols, rows));
        session.channel_success(channel)
    }

    async fn window_change_request(
        &mut self,
        channel: ChannelId,
        cols: u32,
        rows: u32,
        _pw: u32,
        _ph: u32,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.sizes.lock().unwrap().insert(channel, (cols, rows));
        Ok(())
    }

    async fn shell_request(
        &mut self,
        channel: ChannelId,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if self.opts.reject_shell {
            return session.channel_failure(channel);
        }
        let Some(ch) = self.channels.remove(&channel) else {
            return session.channel_failure(channel);
        };
        session.channel_success(channel)?;
        self.unrequested_x11(session);
        tokio::spawn(fake_shell(ch, self.sizes.clone()));
        Ok(())
    }

    async fn x11_request(
        &mut self,
        channel: ChannelId,
        _single_connection: bool,
        proto: &str,
        cookie: &str,
        _screen: u32,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let Some(probe) = self.opts.x11.clone() else {
            return session.channel_failure(channel);
        };
        probe.cookies.lock().unwrap().push(cookie.to_string());
        if probe.refuse {
            return session.channel_failure(channel);
        }
        session.channel_success(channel)?;
        if probe.flood > 0 {
            probe.flood(session.handle());
            return Ok(());
        }
        let mut cookie: Vec<u8> = (0..cookie.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&cookie[i..i + 2], 16).unwrap())
            .collect();
        if probe.wrong_cookie {
            cookie[0] ^= 1;
        }
        probe.connect(session.handle(), x11_setup(proto, &cookie));
        Ok(())
    }

    /// The `ssh_stats` command (section markers `@@`) gets fixed output; counters advance on every call.
    /// On Unix other commands run in a local `sh` (HOME and working dir are the server root): remote find/archive/
    /// ssh-copy-id are tried in a real shell. The shell sees the real file system; SFTP path `/x` is `<root>/x` there.
    async fn exec_request(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let cmd = String::from_utf8_lossy(data).into_owned();
        let Some(ch) = self.channels.remove(&channel) else {
            return session.channel_failure(channel);
        };
        if let Some(out) = self.opts.exec_output {
            session.channel_success(channel)?;
            tokio::spawn(async move {
                let _ = ch.data_bytes(out.as_bytes()).await;
                let _ = ch.exit_status(1).await;
                let _ = ch.close().await;
            });
            return Ok(());
        }
        if cmd.contains("@@host") {
            session.channel_success(channel)?;
            let out = stats_output(self.stats_calls.fetch_add(1, Ordering::Relaxed));
            tokio::spawn(async move {
                let _ = ch.data_bytes(out.into_bytes()).await;
                let _ = ch.exit_status(0).await;
                let _ = ch.eof().await;
                let _ = ch.close().await;
            });
            return Ok(());
        }
        // run_ssh_exec wraps the command in sh -c. The Windows test server allows only the checksum.
        let checksum = cmd.contains("sha256sum -- ");
        if (cfg!(windows) && !checksum) || (checksum && !cmd.starts_with("sh -c 'test -f ")) {
            return session.channel_failure(channel);
        }
        let cmd = if checksum {
            format!("PATH=/usr/bin:/bin:$PATH; {cmd}")
        } else {
            cmd
        };
        #[cfg(windows)]
        let shell = {
            let bash = crate::local::local_shells()
                .await
                .unwrap()
                .into_iter()
                .find(|shell| shell.name == "Git Bash")
                .expect("the checksum test needs Git Bash on Windows");
            let mut process = std::process::Command::new(bash.path);
            process.args(["--noprofile", "--norc"]);
            process
        };
        #[cfg(not(windows))]
        let shell = std::process::Command::new("sh");
        session.channel_success(channel)?;
        let root = self.root.clone();
        let mut ch = ch;
        tokio::spawn(async move {
            let mut input = tempfile::tempfile().unwrap();
            // Only a command that reads names gets its input; the others are never sent an EOF.
            if cmd.contains(".names") {
                while let Some(msg) = ch.wait().await {
                    match msg {
                        ChannelMsg::Data { data } => input.write_all(&data).unwrap(),
                        ChannelMsg::Eof => break,
                        _ => {}
                    }
                }
                input.rewind().unwrap();
            }
            let out = tokio::task::spawn_blocking(move || {
                let mut process = shell;
                process
                    .arg("-c")
                    .arg(cmd)
                    .env("HOME", &root)
                    .current_dir(&root)
                    .stdin(input)
                    .output()
            })
            .await;
            let Ok(Ok(out)) = out else {
                let _ = ch.close().await;
                return;
            };
            let _ = ch.data_bytes(out.stdout).await;
            let _ = ch.extended_data_bytes(1, out.stderr).await;
            let code = out.status.code().unwrap_or(255);
            let _ = ch.exit_status(code as u32).await;
            let _ = ch.eof().await;
            let _ = ch.close().await;
        });
        Ok(())
    }

    async fn subsystem_request(
        &mut self,
        channel: ChannelId,
        name: &str,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if name == "sftp" {
            tokio::time::sleep(self.opts.sftp_delay).await;
        }
        if name == "sftp" && std::mem::take(&mut self.opts.reject_first_sftp_request) {
            return session.channel_failure(channel);
        }
        if name == "sftp"
            && let Some(left) = &mut self.opts.sftp_channels
        {
            if *left == 0 {
                return session.channel_failure(channel);
            }
            *left -= 1;
        }
        match self.channels.remove(&channel) {
            Some(ch) if name == "sftp" => {
                session.channel_success(channel)?;
                let fs = SftpFs {
                    root: self.root.clone(),
                    canon_root: self.canon_root.clone(),
                    gate: self.opts.gate.clone(),
                    reject_combined_setstat: self.opts.reject_combined_setstat,
                    reject_fsync: self.opts.reject_fsync,
                    copy_data: self.opts.copy_data,
                    files: HashMap::new(),
                    dirs: HashMap::new(),
                    next: 0,
                };
                russh_sftp::server::run(ch.into_stream(), fs).await;
                Ok(())
            }
            _ => session.channel_failure(channel),
        }
    }

    /// Listens on `address:port` on the server; each incoming connection is opened to the client as a forwarded-tcpip channel.
    async fn tcpip_forward(
        &mut self,
        address: &str,
        port: &mut u32,
        session: &mut Session,
    ) -> Result<bool, Self::Error> {
        let Ok(p) = u16::try_from(*port) else {
            return Ok(false);
        };
        let Ok(listener) = TcpListener::bind((address, p)).await else {
            return Ok(false);
        };
        *port = u32::from(listener.local_addr().unwrap().port());
        let (handle, address, bound) = (session.handle(), address.to_string(), *port);
        let task = tokio::spawn({
            let address = address.clone();
            async move {
                while let Ok((mut tcp, peer)) = listener.accept().await {
                    let (handle, address) = (handle.clone(), address.clone());
                    tokio::spawn(async move {
                        let ch = handle
                            .channel_open_forwarded_tcpip(
                                address,
                                bound,
                                peer.ip().to_string(),
                                u32::from(peer.port()),
                            )
                            .await;
                        if let Ok(ch) = ch {
                            let mut stream = ch.into_stream();
                            let _ = tokio::io::copy_bidirectional(&mut stream, &mut tcp).await;
                        }
                    });
                }
            }
        });
        self.forwards.insert((address, bound), task);
        Ok(true)
    }

    async fn cancel_tcpip_forward(
        &mut self,
        address: &str,
        port: u32,
        _session: &mut Session,
    ) -> Result<bool, Self::Error> {
        if let Some(gate) = self.opts.forward_cancel_gate.take() {
            let _ = gate.acquire().await;
        }
        if std::mem::take(&mut self.opts.reject_first_forward_cancel) {
            return Ok(false);
        }
        let task = self.forwards.remove(&(address.to_string(), port));
        if let Some(t) = &task {
            t.abort();
        }
        Ok(task.is_some())
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<Msg>,
        host: &str,
        port: u32,
        _orig_addr: &str,
        _orig_port: u32,
        reply: ChannelOpenHandle,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.unrequested_x11(session);
        let Ok(port) = u16::try_from(port) else {
            reply.reject(ChannelOpenFailure::ConnectFailed).await;
            return Ok(());
        };
        match TcpStream::connect((host, port)).await {
            Ok(mut tcp) => {
                reply.accept().await;
                tokio::spawn(async move {
                    let mut stream = channel.into_stream();
                    let _ = tokio::io::copy_bidirectional(&mut stream, &mut tcp).await;
                });
            }
            Err(_) => reply.reject(ChannelOpenFailure::ConnectFailed).await,
        }
        Ok(())
    }
}

/// Output of call `n`: CPU (40%) and network (2000/1000 B/s) counters advance as if sampled 1 s apart.
pub fn stats_output(n: u64) -> String {
    let (busy, idle) = (100 + n * 40, 800 + n * 60);
    let (rx, tx) = (10_000 + n * 2000, 5000 + n * 1000);
    format!(
        "@@host\nxaxa-test\n@@load\n0.25 0.20 0.10 1/99 1234\n@@uptime\n{}.00 0.00\n\
         @@mem\nMemTotal:       2048000 kB\nMemAvailable:   1536000 kB\n@@cores\n4\n\
         @@stat\ncpu  {busy} 0 0 {idle} 0 0 0 0 0 0\n\
         @@net\nInter-|   Receive\n face |bytes\n    lo: 99999 1 0 0 0 0 0 0 99999 1 0 0 0 0 0 0\n  \
         eth0: {rx} 1 0 0 0 0 0 0 {tx} 1 0 0 0 0 0 0\n\
         @@who\nxaxa     pts/0        2026-12-04 10:00 (192.0.2.5)\n\
         @@mounts\n/dev/vda1 / ext4 rw 0 0\n\
         @@df\nFilesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 1000 400 600 40% /\n",
        1000 + n
    )
}

/// PTY output translation (ONLCR): `\n` → `\r\n`.
pub fn onlcr(data: &[u8]) -> Vec<u8> {
    data.iter()
        .flat_map(|b| {
            if *b == b'\n' {
                &b"\r\n"[..]
            } else {
                std::slice::from_ref(b)
            }
        })
        .copied()
        .collect()
}

/// Echoes input. Commands: `echo X`, `seq 1 N`, `bytes` (0..=255), `stty size`, `exit N`.
async fn fake_shell(mut ch: Channel<Msg>, sizes: Sizes) {
    let _ = ch.data_bytes(&b"xaxa-test$ "[..]).await;
    let mut line = Vec::new();
    while let Some(msg) = ch.wait().await {
        let ChannelMsg::Data { data } = msg else {
            continue;
        };
        let _ = ch.data_bytes(data.to_vec()).await;
        line.extend_from_slice(&data);
        while let Some(pos) = line.iter().position(|b| *b == b'\n' || *b == b'\r') {
            let text: Vec<u8> = line.drain(..=pos).collect();
            let text = String::from_utf8_lossy(&text);
            let text = text.trim();
            let out: Vec<u8> = if let Some(rest) = text.strip_prefix("echo ") {
                format!("\r\n{rest}\r\n").into_bytes()
            } else if let Some(n) = text.strip_prefix("seq 1 ") {
                // Sent as it is made: a long one takes many seconds and up to 1 GB, and would block the runtime
                let n: u32 = n.parse().unwrap_or(0);
                let mut lines = (1..=n).flat_map(|i| format!("{i}\r\n").into_bytes());
                loop {
                    let some: Vec<u8> = lines.by_ref().take(32 * 1024).collect();
                    if some.is_empty() || ch.data_bytes(some).await.is_err() {
                        break;
                    }
                }
                continue;
            } else if text == "bytes" {
                onlcr(&(0..=255u8).collect::<Vec<_>>())
            } else if text == "stty size" {
                let (cols, rows) = sizes
                    .lock()
                    .unwrap()
                    .get(&ch.id())
                    .copied()
                    .unwrap_or_default();
                format!("\r\n{rows} {cols}\r\n").into_bytes()
            } else if let Some(code) = text.strip_prefix("exit") {
                let _ = ch.exit_status(code.trim().parse().unwrap_or(0)).await;
                let _ = ch.eof().await;
                let _ = ch.close().await;
                return;
            } else {
                continue;
            };
            let _ = ch.data_bytes(out).await;
        }
    }
}

/// SFTP on the real file system. The client sees the root as `/` (POSIX paths on Windows too);
/// `..` cannot escape the root. Like SFTPv3, rename does not overwrite an existing target (same as OpenSSH).
/// fsync@openssh.com requests the in-process server answered (e2e tests run one at a time).
pub(crate) static FSYNCS: AtomicU64 = AtomicU64::new(0);
/// Most files one SFTP session of the in-process server had open at the same time.
pub(crate) static OPEN_PEAK: AtomicU64 = AtomicU64::new(0);
/// Channel closes received from clients.
pub(crate) static CLOSED_BY_CLIENT: AtomicU64 = AtomicU64::new(0);
pub(crate) static COPIES: AtomicU64 = AtomicU64::new(0);

struct SftpFs {
    root: PathBuf,
    canon_root: PathBuf,
    gate: Option<Arc<Gate>>,
    reject_combined_setstat: bool,
    copy_data: bool,
    reject_fsync: bool,
    files: HashMap<String, fs::File>,
    dirs: HashMap<String, Option<Vec<File>>>,
    next: u64,
}

fn io(e: std::io::Error) -> StatusCode {
    match e.kind() {
        std::io::ErrorKind::NotFound => StatusCode::NoSuchFile,
        std::io::ErrorKind::PermissionDenied => StatusCode::PermissionDenied,
        _ => StatusCode::Failure,
    }
}

fn ok(id: u32) -> Status {
    Status {
        id,
        status_code: StatusCode::Ok,
        error_message: "Ok".into(),
        language_tag: "en-US".into(),
    }
}

fn key(h: &SftpHandle) -> String {
    String::from_utf8_lossy(h.as_bytes()).into_owned()
}

#[cfg(unix)]
fn read_at(f: &fs::File, buf: &mut [u8], offset: u64) -> std::io::Result<usize> {
    std::os::unix::fs::FileExt::read_at(f, buf, offset)
}

#[cfg(windows)]
fn read_at(f: &fs::File, buf: &mut [u8], offset: u64) -> std::io::Result<usize> {
    std::os::windows::fs::FileExt::seek_read(f, buf, offset)
}

#[cfg(unix)]
fn write_at(f: &fs::File, data: &[u8], offset: u64) -> std::io::Result<()> {
    std::os::unix::fs::FileExt::write_all_at(f, data, offset)
}

#[cfg(windows)]
fn write_at(f: &fs::File, mut data: &[u8], mut offset: u64) -> std::io::Result<()> {
    while !data.is_empty() {
        let n = std::os::windows::fs::FileExt::seek_write(f, data, offset)?;
        data = &data[n..];
        offset += n as u64;
    }
    Ok(())
}

#[cfg(unix)]
fn set_mode(p: &std::path::Path, mode: u32) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(p, fs::Permissions::from_mode(mode & 0o7777))
}

/// shortcut: no unix permission bits on Windows; permission tests run on unix only.
#[cfg(windows)]
fn set_mode(_: &std::path::Path, _: u32) -> std::io::Result<()> {
    Ok(())
}

impl SftpFs {
    fn path(&self, p: &SftpString) -> Result<PathBuf, StatusCode> {
        let mut parts = Vec::new();
        for c in p.split('/') {
            match c {
                "" | "." => {}
                ".." => {
                    parts.pop();
                }
                c => parts.push(c),
            }
        }
        if parts.contains(&DENIED) {
            return Err(StatusCode::PermissionDenied);
        }
        Ok(parts.iter().fold(self.root.clone(), |p, c| p.join(c)))
    }

    fn handle(&mut self) -> String {
        self.next += 1;
        self.next.to_string()
    }

    async fn gate(&self, at_offset: Option<u64>) {
        let Some(g) = &self.gate else { return };
        let hit = match (&g.at, at_offset) {
            (GateAt::Offset(after), Some(o)) => o >= *after,
            (GateAt::ReadDir, None) => true,
            (GateAt::LostWrite(after, lost), Some(o)) => {
                if o >= *after && !lost.swap(true, Ordering::SeqCst) {
                    g.stalled.notify_one();
                    std::future::pending::<()>().await;
                }
                false
            }
            _ => false,
        };
        if hit {
            g.pass().await;
        }
    }
}

impl russh_sftp::server::Handler for SftpFs {
    type Error = StatusCode;

    fn unimplemented(&self) -> Self::Error {
        StatusCode::OpUnsupported
    }

    async fn init(
        &mut self,
        _version: u32,
        _ext: HashMap<String, String>,
    ) -> Result<Version, Self::Error> {
        let mut version = Version::new();
        version
            .extensions
            .insert(russh_sftp::extensions::FSYNC.into(), "1".into());
        version
            .extensions
            .insert(russh_sftp::extensions::STATVFS.into(), "2".into());
        if self.copy_data {
            version.extensions.insert("copy-data".into(), "1".into());
        }
        Ok(version)
    }

    async fn extended(
        &mut self,
        id: u32,
        request: String,
        data: Vec<u8>,
    ) -> Result<russh_sftp::protocol::Packet, Self::Error> {
        if request == russh_sftp::extensions::STATVFS {
            use russh_sftp::protocol::{ExtendedReply, Packet};
            let data = [4096u64, 1024, 300, 100, 80, 0, 0, 0, 0, 0, 255]
                .into_iter()
                .flat_map(u64::to_be_bytes)
                .collect();
            return Ok(Packet::ExtendedReply(ExtendedReply { id, data }));
        }
        if request == "copy-data" && self.copy_data {
            let field = |at: usize| u64::from_be_bytes(data[at..at + 8].try_into().unwrap());
            let handle = |at: usize| {
                let len = u32::from_be_bytes(data[at..at + 4].try_into().unwrap()) as usize;
                let name = String::from_utf8(data[at + 4..at + 4 + len].to_vec()).unwrap();
                (self.files.get(&name).unwrap(), at + 4 + len)
            };
            let (from, at) = handle(0);
            let (offset, len) = (field(at), field(at + 8));
            let (to, at) = handle(at + 16);
            let mut bytes = Vec::new();
            {
                use std::io::{Read as _, Seek as _};
                let mut from = from;
                from.seek(std::io::SeekFrom::Start(offset)).unwrap();
                from.take(len).read_to_end(&mut bytes).unwrap();
            }
            write_at(to, &bytes, field(at)).map_err(io)?;
            COPIES.fetch_add(1, Ordering::SeqCst);
            return Ok(russh_sftp::protocol::Packet::Status(ok(id)));
        }
        if request != russh_sftp::extensions::FSYNC {
            return Err(StatusCode::OpUnsupported);
        }
        FSYNCS.fetch_add(1, Ordering::SeqCst);
        if self.reject_fsync {
            return Err(StatusCode::Failure);
        }
        Ok(russh_sftp::protocol::Packet::Status(ok(id)))
    }

    async fn realpath(&mut self, id: u32, path: SftpString) -> Result<Name, Self::Error> {
        let real = fs::canonicalize(self.path(&path)?).map_err(io)?;
        let rel = real
            .strip_prefix(&self.canon_root)
            .map_err(|_| StatusCode::PermissionDenied)?;
        let parts: Vec<_> = rel
            .components()
            .map(|c| c.as_os_str().to_string_lossy())
            .collect();
        Ok(Name {
            id,
            files: vec![File::dummy(format!("/{}", parts.join("/")))],
        })
    }

    async fn open(
        &mut self,
        id: u32,
        filename: SftpString,
        pflags: OpenFlags,
        attrs: FileAttributes,
    ) -> Result<Handle, Self::Error> {
        let path = self.path(&filename)?;
        if path.ends_with(BROKEN) {
            return Err(StatusCode::Failure);
        }
        let file = fs::OpenOptions::from(pflags).open(&path).map_err(io)?;
        if let Some(mode) = attrs.permissions {
            set_mode(&path, mode).map_err(io)?;
        }
        let h = self.handle();
        self.files.insert(h.clone(), file);
        OPEN_PEAK.fetch_max(self.files.len() as u64, Ordering::SeqCst);
        Ok(Handle {
            id,
            handle: h.into(),
        })
    }

    async fn close(&mut self, id: u32, handle: SftpHandle) -> Result<Status, Self::Error> {
        let k = key(&handle);
        self.files.remove(&k);
        self.dirs.remove(&k);
        Ok(ok(id))
    }

    async fn read(
        &mut self,
        id: u32,
        handle: SftpHandle,
        offset: u64,
        len: u32,
    ) -> Result<Data, Self::Error> {
        self.gate(Some(offset)).await;
        let file = self.files.get(&key(&handle)).ok_or(StatusCode::Failure)?;
        let mut buf = vec![0; len.min(256 * 1024) as usize];
        let n = read_at(file, &mut buf, offset).map_err(io)?;
        if n == 0 {
            return Err(StatusCode::Eof);
        }
        buf.truncate(n);
        Ok(Data { id, data: buf })
    }

    async fn write(
        &mut self,
        id: u32,
        handle: SftpHandle,
        offset: u64,
        data: Vec<u8>,
    ) -> Result<Status, Self::Error> {
        self.gate(Some(offset)).await;
        if let Some(GateAt::RefusedWrite(after)) = self.gate.as_ref().map(|g| &g.at)
            && offset >= *after
        {
            return Err(StatusCode::Failure);
        }
        let file = self.files.get(&key(&handle)).ok_or(StatusCode::Failure)?;
        write_at(file, &data, offset).map_err(io)?;
        if let Some(gate) = &self.gate {
            let _ = gate.first_write_offset.compare_exchange(
                u64::MAX,
                offset,
                Ordering::Relaxed,
                Ordering::Relaxed,
            );
        }
        Ok(ok(id))
    }

    async fn stat(&mut self, id: u32, path: SftpString) -> Result<Attrs, Self::Error> {
        let m = fs::metadata(self.path(&path)?).map_err(io)?;
        Ok(Attrs {
            id,
            attrs: (&m).into(),
        })
    }

    async fn lstat(&mut self, id: u32, path: SftpString) -> Result<Attrs, Self::Error> {
        let m = fs::symlink_metadata(self.path(&path)?).map_err(io)?;
        Ok(Attrs {
            id,
            attrs: (&m).into(),
        })
    }

    async fn fstat(&mut self, id: u32, handle: SftpHandle) -> Result<Attrs, Self::Error> {
        let file = self.files.get(&key(&handle)).ok_or(StatusCode::Failure)?;
        let m = file.metadata().map_err(io)?;
        Ok(Attrs {
            id,
            attrs: (&m).into(),
        })
    }

    async fn setstat(
        &mut self,
        id: u32,
        path: SftpString,
        attrs: FileAttributes,
    ) -> Result<Status, Self::Error> {
        let path = self.path(&path)?;
        let groups = [
            attrs.permissions.is_some(),
            attrs.uid.is_some() || attrs.gid.is_some(),
            attrs.mtime.is_some(),
        ];
        if self.reject_combined_setstat && groups.iter().filter(|g| **g).count() > 1 {
            return Err(StatusCode::Failure);
        }
        if let Some(mode) = attrs.permissions {
            set_mode(&path, mode).map_err(io)?;
        }
        if let Some(m) = attrs.mtime {
            let t = std::time::UNIX_EPOCH + std::time::Duration::from_secs(m.into());
            fs::File::options()
                .write(true)
                .open(&path)
                .and_then(|f| f.set_modified(t))
                .map_err(io)?;
        }
        Ok(ok(id))
    }

    async fn opendir(&mut self, id: u32, path: SftpString) -> Result<Handle, Self::Error> {
        self.gate(None).await;
        let mut files = Vec::new();
        for e in fs::read_dir(self.path(&path)?).map_err(io)? {
            let e = e.map_err(io)?;
            let m = e.path().symlink_metadata().map_err(io)?;
            files.push(File::new(
                e.file_name().to_string_lossy().into_owned(),
                (&m).into(),
            ));
        }
        let h = self.handle();
        self.dirs.insert(h.clone(), Some(files));
        Ok(Handle {
            id,
            handle: h.into(),
        })
    }

    async fn readdir(&mut self, id: u32, handle: SftpHandle) -> Result<Name, Self::Error> {
        // 100 entries at a time like OpenSSH: a big folder does not fit into one packet
        match self.dirs.get_mut(&key(&handle)) {
            Some(Some(files)) if !files.is_empty() => {
                let files = files.drain(..files.len().min(100)).collect();
                Ok(Name { id, files })
            }
            _ => Err(StatusCode::Eof),
        }
    }

    async fn mkdir(
        &mut self,
        id: u32,
        path: SftpString,
        _attrs: FileAttributes,
    ) -> Result<Status, Self::Error> {
        fs::create_dir(self.path(&path)?).map_err(io)?;
        Ok(ok(id))
    }

    async fn rmdir(&mut self, id: u32, path: SftpString) -> Result<Status, Self::Error> {
        fs::remove_dir(self.path(&path)?).map_err(io)?;
        Ok(ok(id))
    }

    async fn remove(&mut self, id: u32, filename: SftpString) -> Result<Status, Self::Error> {
        fs::remove_file(self.path(&filename)?).map_err(io)?;
        Ok(ok(id))
    }

    /// Like OpenSSH's SFTPv3 symlink: the first string is the target, the second the new link path.
    async fn symlink(
        &mut self,
        id: u32,
        target: SftpString,
        link: SftpString,
    ) -> Result<Status, Self::Error> {
        let path = self.path(&link)?;
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            let target = std::ffi::OsStr::from_bytes(target.as_bytes());
            std::os::unix::fs::symlink(target, path).map_err(io)?;
            Ok(ok(id))
        }
        #[cfg(not(unix))]
        {
            let _ = (id, target, path);
            Err(StatusCode::OpUnsupported)
        }
    }

    async fn readlink(&mut self, id: u32, path: SftpString) -> Result<Name, Self::Error> {
        let target = fs::read_link(self.path(&path)?).map_err(io)?;
        Ok(Name {
            id,
            files: vec![File::dummy(target.to_string_lossy().into_owned())],
        })
    }

    async fn rename(
        &mut self,
        id: u32,
        from: SftpString,
        to: SftpString,
    ) -> Result<Status, Self::Error> {
        let (from, to) = (self.path(&from)?, self.path(&to)?);
        if fs::symlink_metadata(&to).is_ok() {
            return Err(StatusCode::Failure);
        }
        fs::rename(from, to).map_err(io)?;
        Ok(ok(id))
    }
}
