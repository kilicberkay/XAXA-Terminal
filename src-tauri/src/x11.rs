//! X11 forwarding like OpenSSH `ssh -X` / `ssh -Y`. The server only gets a random fake MIT-MAGIC-COOKIE-1; an
//! `x11` channel it opens must present exactly that cookie (checked before the local X server is even contacted),
//! which is then replaced with the real one from xauth. Untrusted mode (-X) uses a cookie from
//! `xauth generate … untrusted` (X SECURITY extension), so remote apps cannot read other windows or keystrokes.
use std::collections::HashSet;
use std::ffi::OsStr;
#[cfg(unix)]
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chacha20poly1305::aead::common::getrandom;
use russh::client::{ChannelOpenHandle, Msg};
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::Semaphore;
use zeroize::Zeroizing;

pub(crate) const PROTO: &str = "MIT-MAGIC-COOKIE-1";
const COOKIE_LEN: usize = 16;
/// Used when DISPLAY is not set and no X display is configured (VcXsrv / X410 / Xming default on Windows).
const DEFAULT_DISPLAY: &str = "127.0.0.1:0.0";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
#[cfg(not(test))]
const SETUP_TIMEOUT: Duration = Duration::from_secs(30);
// e2e tests wait for unanswered channels to be closed.
#[cfg(test)]
const SETUP_TIMEOUT: Duration = Duration::from_secs(5);
const XAUTH_TIMEOUT: Duration = Duration::from_secs(10);
/// Untrusted cookies are created with this X server timeout and renewed a minute before it.
const UNTRUSTED_TIMEOUT_SECS: u64 = 1200;
const UNTRUSTED_RENEW: Duration = Duration::from_secs(UNTRUSTED_TIMEOUT_SECS - 60);
/// Concurrent X11 channels per connection (own limit: an X11 flood must not starve -R forwards).
pub(crate) const MAX_CHANNELS: usize = 128;
/// XQuartz installs xauth here; apps started from Finder do not have /opt/X11/bin on PATH (OpenSSH uses the same path).
#[cfg(target_os = "macos")]
const XAUTH: &str = "/opt/X11/bin/xauth";
#[cfg(not(target_os = "macos"))]
const XAUTH: &str = "xauth";

type Cookie = Zeroizing<Vec<u8>>;

#[derive(Debug, PartialEq, Eq)]
enum Target {
    #[cfg(unix)]
    Unix(PathBuf),
    Tcp(String, u16),
}

/// X11 forwarding settings of one connection.
pub(crate) struct X11 {
    display: String,
    target: Target,
    pub(crate) screen: u32,
    trusted: bool,
    fake: [u8; COOKIE_LEN],
    /// Error keys already shown for this connection: each warning appears once.
    warned: Mutex<HashSet<String>>,
    pub(crate) channels: Arc<Semaphore>,
    /// Untrusted cookie, made once per connection like OpenSSH (renewed before the X server drops it).
    untrusted: tokio::sync::Mutex<Option<(Instant, Cookie)>>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct SshWarning<'a> {
    conn_id: &'a str,
    message: &'a str,
}

fn resolve_test_display<'a>(explicit: &'a str, env_display: Option<&'a str>) -> &'a str {
    [Some(explicit), env_display]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|d| !d.is_empty())
        .unwrap_or(DEFAULT_DISPLAY)
}

/// `env`: the DISPLAY variable, which connections use before the tested address.
#[derive(Serialize)]
pub(crate) struct X11Test {
    display: String,
    env: Option<String>,
}

// Only tries to reach the socket. Sends no credentials and no X11 command.
#[tauri::command]
pub(crate) async fn test_x11_display(display: String) -> Result<X11Test, String> {
    let trimmed = display.trim();
    if display.len() > 1020 || (!trimmed.is_empty() && parse_display(trimmed).is_none()) {
        let shown: String = trimmed.chars().take(64).collect();
        return Err(crate::err!("err.x11.badDisplay", display = shown));
    }
    let env = std::env::var("DISPLAY").ok();
    let target_display = resolve_test_display(trimmed, env.as_deref());
    let x = X11::with_display(target_display, false)?;
    let connected = match &x.target {
        Target::Tcp(host, port) => matches!(
            tokio::time::timeout(CONNECT_TIMEOUT, crate::net::connect(host, *port)).await,
            Ok(Ok(_))
        ),
        #[cfg(unix)]
        Target::Unix(path) => matches!(
            tokio::time::timeout(CONNECT_TIMEOUT, connect_unix(path)).await,
            Ok(Ok(_))
        ),
    };
    if connected {
        Ok(X11Test {
            display: x.display,
            env: env.map(|d| d.trim().to_owned()).filter(|d| !d.is_empty()),
        })
    } else {
        Err(crate::err!("err.x11.noServer", display = x.display))
    }
}

impl X11 {
    /// DISPLAY wins over the configured X display (app setting), then 127.0.0.1:0.0.
    /// Err: an `err.x11.badDisplay` message.
    pub(crate) fn new(trusted: bool, configured: Option<&str>) -> Result<Self, String> {
        let env = std::env::var("DISPLAY").ok();
        let display = [env.as_deref(), configured]
            .into_iter()
            .flatten()
            .map(str::trim)
            .find(|d| !d.is_empty())
            .unwrap_or(DEFAULT_DISPLAY);
        Self::with_display(display, trusted)
    }

    fn with_display(display: &str, trusted: bool) -> Result<Self, String> {
        let Some((target, screen)) = parse_display(display) else {
            return Err(crate::err!("err.x11.badDisplay", display = display));
        };
        let mut fake = [0u8; COOKIE_LEN];
        getrandom::fill(&mut fake).map_err(|e| e.to_string())?;
        Ok(Self {
            display: display.into(),
            target,
            screen,
            trusted,
            fake,
            warned: Mutex::default(),
            channels: Arc::new(Semaphore::new(MAX_CHANNELS)),
            untrusted: tokio::sync::Mutex::default(),
        })
    }

    pub(crate) fn fake_hex(&self) -> String {
        self.fake.iter().map(|b| format!("{b:02x}")).collect()
    }

    /// Shows `message` (an error key) as a toast for the connection, once per key.
    pub(crate) fn warn(&self, app: &AppHandle, conn_id: &str, message: String) {
        let key = message.split('|').next().unwrap_or_default().to_string();
        if self.warned.lock().unwrap().insert(key) {
            eprintln!("X11 forwarding: {message}");
            let message = &message;
            let _ = app.emit("ssh-warning", SshWarning { conn_id, message });
        }
    }

    /// Serves an `x11` channel the server opened: check the fake cookie, swap in the real one, connect to the
    /// local X server, then pipe both ways. Dropping the stream closes the channel (russh sends the close).
    pub(crate) async fn serve(
        &self,
        app: AppHandle,
        conn_id: String,
        channel: russh::Channel<Msg>,
        reply: ChannelOpenHandle,
    ) {
        reply.accept().await;
        let mut ch = channel.into_stream();
        let Some((setup_len, buf)) = read_setup(&mut ch, &self.fake).await else {
            // Security core (OpenSSH x11_open_helper): nothing without our fake cookie reaches the X server.
            eprintln!("X11 forwarding: rejected a connection without the expected cookie");
            return;
        };
        let real = match self.real_cookie().await {
            Ok(real) => real,
            Err(message) => return self.warn(&app, &conn_id, message),
        };
        // Expected on Windows: X servers there usually run without access control and trusted mode is preselected.
        if real.is_none() && !(cfg!(windows) && self.trusted) {
            let message = crate::err!("err.x11.noCookie", display = self.display);
            self.warn(&app, &conn_id, message);
        }
        let mut first = rewrite_setup(&buf[..setup_len], real.as_deref().map(Vec::as_slice));
        first.extend_from_slice(&buf[setup_len..]);
        let connected = match &self.target {
            Target::Tcp(host, port) => {
                match tokio::time::timeout(CONNECT_TIMEOUT, crate::net::connect(host, *port)).await
                {
                    Ok(Ok(sock)) => {
                        let _ = sock.set_nodelay(true);
                        forward(sock, &first, &mut ch).await;
                        true
                    }
                    _ => false,
                }
            }
            #[cfg(unix)]
            Target::Unix(path) => {
                match tokio::time::timeout(CONNECT_TIMEOUT, connect_unix(path)).await {
                    Ok(Ok(sock)) => {
                        forward(sock, &first, &mut ch).await;
                        true
                    }
                    _ => false,
                }
            }
        };
        if !connected {
            let message = crate::err!("err.x11.noServer", display = self.display);
            self.warn(&app, &conn_id, message);
        }
    }

    /// The cookie the local X server expects. Trusted (-Y): the user's own (None if xauth or the entry is missing:
    /// connect without authorization, like OpenSSH). Untrusted (-X): an untrusted cookie; failing that, the
    /// channel is refused (OpenSSH never falls back to full access either). Err: a message key.
    async fn real_cookie(&self) -> Result<Option<Cookie>, String> {
        let display = xauth_display(&self.display);
        if self.trusted {
            let list = tokio::task::spawn_blocking(move || {
                let args = ["list".as_ref(), display.as_ref()];
                run(XAUTH.as_ref(), &args, XAUTH_TIMEOUT)
            });
            let out = list.await.ok().and_then(Result::ok).flatten();
            return Ok(out.and_then(|o| parse_xauth_list(&o)));
        }
        let mut cached = self.untrusted.lock().await;
        if let Some((made, cookie)) = cached.as_ref()
            && made.elapsed() < UNTRUSTED_RENEW
        {
            return Ok(Some(cookie.clone()));
        }
        let made = Instant::now();
        let cookie = tokio::task::spawn_blocking(move || {
            untrusted_cookie(XAUTH.as_ref(), &display, XAUTH_TIMEOUT)
        })
        .await
        .map_err(|e| crate::err!("err.x11.untrusted", error = e))??;
        *cached = Some((made, cookie.clone()));
        Ok(Some(cookie))
    }
}

/// Reads the X11 connection setup from the channel (bounded by [`SETUP_TIMEOUT`]): its length and the bytes
/// read so far (a client may already send requests after it). None if it lacks our fake cookie or never completes.
async fn read_setup<R: AsyncRead + Unpin>(ch: &mut R, fake: &[u8]) -> Option<(usize, Vec<u8>)> {
    let mut buf = Vec::with_capacity(128);
    let read = async {
        let mut chunk = [0u8; 64];
        loop {
            match check_setup(&buf, fake) {
                Ok(Some(len)) => return Some(len),
                Err(()) => return None,
                Ok(None) => {}
            }
            match ch.read(&mut chunk).await {
                Ok(n) if n > 0 => buf.extend_from_slice(&chunk[..n]),
                _ => return None,
            }
        }
    };
    let len = tokio::time::timeout(SETUP_TIMEOUT, read)
        .await
        .ok()
        .flatten()?;
    Some((len, buf))
}

async fn forward<S, C>(mut sock: S, first: &[u8], ch: &mut C)
where
    S: AsyncRead + AsyncWrite + Unpin,
    C: AsyncRead + AsyncWrite + Unpin,
{
    if sock.write_all(first).await.is_ok() {
        let _ = tokio::io::copy_bidirectional(&mut sock, ch).await;
    }
}

/// Display name for xauth: like OpenSSH, `localhost:N` is looked up as `unix:N` (xauth stores local
/// cookies under the host name, which `localhost` does not match).
fn xauth_display(display: &str) -> String {
    match display.strip_prefix("localhost:") {
        Some(n) => format!("unix:{n}"),
        None => display.into(),
    }
}

/// `[host]:N[.S]` → (where the X server listens, screen S). `:N` / `unix:N` is the local socket (TCP on Windows,
/// where VcXsrv/X410/Xming listen on 6000+N); a path is an XQuartz launchd socket named `…:N`.
fn parse_display(d: &str) -> Option<(Target, u32)> {
    if d.chars().any(char::is_control) {
        return None;
    }
    let (host, rest) = d.trim().rsplit_once(':')?;
    let (num, screen) = match rest.split_once('.') {
        Some((n, s)) => (n, s.parse().ok()?),
        None => (rest, 0),
    };
    let n: u16 = num.parse().ok()?;
    if host.starts_with('/') {
        #[cfg(unix)]
        return Some((Target::Unix(format!("{host}:{n}").into()), screen));
        #[cfg(not(unix))]
        return None;
    }
    let port = 6000u16.checked_add(n)?;
    let host = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host);
    if host.is_empty() || host == "unix" {
        #[cfg(unix)]
        return Some((Target::Unix(format!("/tmp/.X11-unix/X{n}").into()), screen));
        #[cfg(not(unix))]
        return Some((Target::Tcp("127.0.0.1".into(), port), screen));
    }
    crate::ssh::valid_host(host).then(|| (Target::Tcp(host.into(), port), screen))
}

/// Connects to a local X server socket. On Linux, a standard `/tmp/.X11-unix/X{n}` path is first tried in the
/// abstract namespace, like libxcb: a read-only /tmp/.X11-unix (e.g. WSLg) leaves the X server only that one.
#[cfg(unix)]
async fn connect_unix(path: &std::path::Path) -> std::io::Result<tokio::net::UnixStream> {
    #[cfg(target_os = "linux")]
    if path.starts_with("/tmp/.X11-unix") {
        // tokio's connect treats a leading NUL as an abstract name (non-blocking, so the timeout still applies).
        let mut name = std::ffi::OsString::from("\0");
        name.push(path);
        if let Ok(sock) = tokio::net::UnixStream::connect(name).await {
            return Ok(sock);
        }
    }
    tokio::net::UnixStream::connect(path).await
}

const fn pad4(n: usize) -> usize {
    n.div_ceil(4) * 4
}

/// Checks the connection setup a remote X11 client sent: Ok(None) while incomplete, then its length;
/// Err if it does not carry exactly our fake MIT-MAGIC-COOKIE-1 (either byte order).
fn check_setup(buf: &[u8], fake: &[u8]) -> Result<Option<usize>, ()> {
    if buf.len() < 12 {
        return Ok(None);
    }
    let big = match buf[0] {
        b'B' => true,
        b'l' => false,
        _ => return Err(()),
    };
    let u16_at = |i: usize| {
        let b = [buf[i], buf[i + 1]];
        usize::from(if big {
            u16::from_be_bytes(b)
        } else {
            u16::from_le_bytes(b)
        })
    };
    let (name_len, data_len) = (u16_at(6), u16_at(8));
    if name_len != PROTO.len() || data_len != fake.len() {
        return Err(());
    }
    let data_at = 12 + pad4(name_len);
    let total = data_at + pad4(data_len);
    if buf.len() < total {
        return Ok(None);
    }
    let data = &buf[data_at..data_at + data_len];
    // Constant time, like OpenSSH's timingsafe_bcmp.
    let diff = data.iter().zip(fake).fold(0u8, |acc, (a, b)| acc | (a ^ b));
    if &buf[12..12 + name_len] == PROTO.as_bytes() && diff == 0 {
        Ok(Some(total))
    } else {
        Err(())
    }
}

/// The checked setup with the real cookie in place of the fake one (no authorization without a cookie).
fn rewrite_setup(setup: &[u8], real: Option<&[u8]>) -> Zeroizing<Vec<u8>> {
    let (name, data): (&[u8], &[u8]) = match real {
        Some(c) => (PROTO.as_bytes(), c),
        None => (b"", b""),
    };
    let enc = |n: usize| {
        let n = u16::try_from(n).unwrap_or(0);
        if setup[0] == b'B' {
            n.to_be_bytes()
        } else {
            n.to_le_bytes()
        }
    };
    let mut out = Zeroizing::new(Vec::with_capacity(12 + pad4(name.len()) + pad4(data.len())));
    out.extend_from_slice(&setup[..6]);
    out.extend_from_slice(&enc(name.len()));
    out.extend_from_slice(&enc(data.len()));
    out.extend_from_slice(&[0, 0]);
    out.extend_from_slice(name);
    out.resize(12 + pad4(name.len()), 0);
    out.extend_from_slice(data);
    out.resize(12 + pad4(name.len()) + pad4(data.len()), 0);
    out
}

/// Runs `program` directly (no shell); Ok(None) if it is not installed. A run longer than `timeout` is killed
/// (an unresponsive X server must not leave a stuck xauth behind).
fn run(program: &OsStr, args: &[&OsStr], timeout: Duration) -> Result<Option<Cookie>, String> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = match cmd.spawn() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
        Ok(c) => c,
    };
    // shortcut: output is read after exit, fine for xauth's few lines (far below a pipe buffer); read it
    // while polling if a caller ever expects more.
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("xauth timed out".into());
            }
        }
    };
    let mut out = Zeroizing::new(Vec::new());
    if let Some(mut s) = child.stdout.take() {
        let _ = s.read_to_end(&mut out);
    }
    if status.success() {
        return Ok(Some(out));
    }
    let mut err = Vec::new();
    if let Some(mut s) = child.stderr.take() {
        let _ = s.read_to_end(&mut err);
    }
    Err(String::from_utf8_lossy(&err)
        .trim()
        .chars()
        .take(200)
        .collect())
}

/// A new untrusted cookie from `xauth generate`, via a private temp file. Err: a message key.
fn untrusted_cookie(xauth: &OsStr, display: &str, timeout: Duration) -> Result<Cookie, String> {
    let fail = |e: String| crate::err!("err.x11.untrusted", error = e);
    let missing = || "err.x11.xauthMissing".to_string();
    let dir = crate::types::TempDir::new().map_err(|e| fail(e.to_string()))?;
    let file = dir.0.join("xauthfile");
    let (f, d) = (file.as_os_str(), OsStr::new(display));
    let secs = UNTRUSTED_TIMEOUT_SECS.to_string();
    let generate = ["-f".as_ref(), f, "generate".as_ref(), d, PROTO.as_ref()];
    let generate = [
        &generate[..],
        &["untrusted".as_ref(), "timeout".as_ref(), secs.as_ref()],
    ]
    .concat();
    run(xauth, &generate, timeout)
        .map_err(fail)?
        .ok_or_else(missing)?;
    let list = ["-f".as_ref(), f, "list".as_ref(), d];
    let out = run(xauth, &list, timeout)
        .map_err(fail)?
        .ok_or_else(missing)?;
    parse_xauth_list(&out).ok_or_else(|| fail("no cookie generated".into()))
}

/// First MIT-MAGIC-COOKIE-1 entry of `xauth list` output (`<display>  MIT-MAGIC-COOKIE-1  <hex>` per line).
fn parse_xauth_list(out: &[u8]) -> Option<Cookie> {
    String::from_utf8_lossy(out).lines().find_map(|line| {
        let mut f = line.split_whitespace();
        let (_, proto, hex) = (f.next()?, f.next()?, f.next()?);
        if proto != PROTO || hex.is_empty() || hex.len() % 2 != 0 || hex.len() > 512 {
            return None;
        }
        let bytes = (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(hex.get(i..i + 2)?, 16).ok())
            .collect::<Option<Vec<u8>>>()?;
        Some(Zeroizing::new(bytes))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const FAKE: [u8; 16] = *b"0123456789abcdef";

    fn setup(order: u8, name: &[u8], data: &[u8]) -> Vec<u8> {
        let enc = |n: usize| {
            let n = n as u16;
            if order == b'B' {
                n.to_be_bytes()
            } else {
                n.to_le_bytes()
            }
        };
        let mut v = vec![order, 0];
        v.extend_from_slice(&enc(11)); // protocol major version
        v.extend_from_slice(&enc(0));
        v.extend_from_slice(&enc(name.len()));
        v.extend_from_slice(&enc(data.len()));
        v.extend_from_slice(&[0, 0]);
        v.extend_from_slice(name);
        v.resize(12 + pad4(name.len()), 0);
        v.extend_from_slice(data);
        v.resize(12 + pad4(name.len()) + pad4(data.len()), 0);
        v
    }

    #[test]
    fn display_forms() {
        let tcp = |h: &str, p: u16| Target::Tcp(h.into(), p);
        assert_eq!(
            parse_display("localhost:10.0"),
            Some((tcp("localhost", 6010), 0))
        );
        assert_eq!(
            parse_display("192.0.2.7:0.1"),
            Some((tcp("192.0.2.7", 6000), 1))
        );
        assert_eq!(
            parse_display("x.example.com:2"),
            Some((tcp("x.example.com", 6002), 0))
        );
        assert_eq!(
            parse_display("[2001:db8::1]:0"),
            Some((tcp("2001:db8::1", 6000), 0))
        );
        for bad in [
            "",
            "localhost",
            ":",
            ":x",
            ":0.x",
            "host:70000",
            "host:0.4294967296",
            "/tmp/x\0:0",
            "host:60000",
            "a b:0",
            ":-1",
        ] {
            assert_eq!(parse_display(bad), None, "{bad:?}");
        }
        #[cfg(unix)]
        {
            let unix = |p: &str| Target::Unix(p.into());
            assert_eq!(parse_display(":0"), Some((unix("/tmp/.X11-unix/X0"), 0)));
            assert_eq!(parse_display(":1.2"), Some((unix("/tmp/.X11-unix/X1"), 2)));
            assert_eq!(
                parse_display("unix:3"),
                Some((unix("/tmp/.X11-unix/X3"), 0))
            );
            let launchd = "/private/tmp/com.apple.launchd.AbC123/org.xquartz:0";
            assert_eq!(parse_display(launchd), Some((unix(launchd), 0)));
            assert_eq!(
                parse_display("/private/tmp/com.apple.launchd.AbC123/org.xquartz:0.1"),
                Some((unix(launchd), 1))
            );
        }
        #[cfg(windows)]
        {
            assert_eq!(parse_display(":0"), Some((tcp("127.0.0.1", 6000), 0)));
            assert_eq!(parse_display("/tmp/x:0"), None);
        }
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn local_display_reaches_the_abstract_socket() {
        let n = 40000 + std::process::id() % 10000;
        let Some((Target::Unix(path), _)) = parse_display(&format!(":{n}")) else {
            panic!("not a unix target");
        };
        assert!(
            !path.exists(),
            "{path:?} must only exist in the abstract namespace"
        );
        let listener = tokio::net::UnixListener::bind(format!("\0{}", path.display())).unwrap();
        let (connected, accepted) = tokio::join!(connect_unix(&path), listener.accept());
        connected.unwrap();
        accepted.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn explicit_display_path_uses_the_file_socket() {
        let dir = tempfile::tempdir().unwrap();
        let display = format!("{}/org.xquartz:0", dir.path().display());
        let Some((Target::Unix(path), _)) = parse_display(&display) else {
            panic!("not a unix target");
        };
        let listener = tokio::net::UnixListener::bind(&path).unwrap();
        let (connected, accepted) = tokio::join!(connect_unix(&path), listener.accept());
        connected.unwrap();
        accepted.unwrap();
        drop(listener);
        assert!(connect_unix(&dir.path().join("missing:0")).await.is_err());
    }

    #[test]
    fn setup_with_fake_cookie_is_accepted_in_both_byte_orders() {
        for order in *b"Bl" {
            let mut pkt = setup(order, PROTO.as_bytes(), &FAKE);
            let len = pkt.len();
            assert_eq!(len, 12 + 20 + 16);
            // Partial reads: incomplete until the last byte arrives.
            for cut in [0, 1, 11, 12, 31, len - 1] {
                assert_eq!(check_setup(&pkt[..cut], &FAKE), Ok(None), "cut {cut}");
            }
            assert_eq!(check_setup(&pkt, &FAKE), Ok(Some(len)));
            // Bytes after the setup (pipelined requests) do not change the result.
            pkt.extend_from_slice(b"more");
            assert_eq!(check_setup(&pkt, &FAKE), Ok(Some(len)));
        }
    }

    #[test]
    fn setup_without_the_fake_cookie_is_rejected() {
        for order in *b"Bl" {
            let mut wrong = FAKE;
            wrong[15] ^= 1;
            assert_eq!(
                check_setup(&setup(order, PROTO.as_bytes(), &wrong), &FAKE),
                Err(())
            );
            assert_eq!(check_setup(&setup(order, b"", b""), &FAKE), Err(()));
            assert_eq!(
                check_setup(&setup(order, PROTO.as_bytes(), &FAKE[..8]), &FAKE),
                Err(())
            );
            assert_eq!(
                check_setup(&setup(order, b"XDM-AUTHORIZATION1", &FAKE), &FAKE),
                Err(())
            );
            // Wrong lengths are rejected from the 12-byte header alone (no buffering of a huge setup).
            let pkt = setup(order, b"XDM-AUTHORIZATION-1", &[0; 600]);
            assert_eq!(check_setup(&pkt[..12], &FAKE), Err(()));
        }
        assert_eq!(check_setup(b"X\0\0\0\0\0\0\0\0\0\0\0", &FAKE), Err(()));
    }

    #[test]
    fn rewrite_swaps_in_the_real_cookie() {
        let real = [0xAB; 16];
        for order in *b"Bl" {
            let pkt = setup(order, PROTO.as_bytes(), &FAKE);
            assert_eq!(
                *rewrite_setup(&pkt, Some(&real)),
                setup(order, PROTO.as_bytes(), &real)
            );
            // A real cookie of another length is encoded with its own length.
            assert_eq!(
                *rewrite_setup(&pkt, Some(&real[..5])),
                setup(order, PROTO.as_bytes(), &real[..5])
            );
            // No cookie: no authorization at all (the fake one never reaches the X server).
            assert_eq!(*rewrite_setup(&pkt, None), setup(order, b"", b""));
        }
    }

    #[test]
    fn xauth_list_output() {
        let out = b"host/unix:0  XDM-AUTHORIZATION-1  00112233\n\
            host/unix:0  MIT-MAGIC-COOKIE-1  0a1B2c3d4e5f60718293a4b5c6d7e8f9\n\
            host/unix:0  MIT-MAGIC-COOKIE-1  ffffffffffffffffffffffffffffffff\n";
        assert_eq!(
            parse_xauth_list(out).as_deref().map(Vec::as_slice),
            Some(
                &[
                    0x0a, 0x1b, 0x2c, 0x3d, 0x4e, 0x5f, 0x60, 0x71, 0x82, 0x93, 0xa4, 0xb5, 0xc6,
                    0xd7, 0xe8, 0xf9
                ][..]
            )
        );
        for bad in [
            &b""[..],
            b"xauth: file /x does not exist\n",
            b"h  MIT-MAGIC-COOKIE-1  abc\n",
            b"h  MIT-MAGIC-COOKIE-1  zz\n",
            b"h  MIT-MAGIC-COOKIE-1\n",
        ] {
            assert!(parse_xauth_list(bad).is_none(), "{bad:?}");
        }
    }

    #[test]
    fn warning_event_matches_api() {
        let v = serde_json::to_value(SshWarning {
            conn_id: "c",
            message: "err.x11.refused",
        })
        .unwrap();
        crate::types::api_ts::assert_matches("SshWarningEvent", &v);
    }

    #[test]
    fn explicit_test_display_takes_precedence_over_env_display() {
        assert_eq!(
            resolve_test_display("127.0.0.1:10.0", Some(":0")),
            "127.0.0.1:10.0"
        );
        assert_eq!(
            resolve_test_display("  localhost:2.0  ", Some(":0")),
            "localhost:2.0"
        );
        assert_eq!(resolve_test_display("", Some(":0")), ":0");
        assert_eq!(resolve_test_display("   ", Some(" :1 ")), ":1");
        assert_eq!(resolve_test_display("", None), DEFAULT_DISPLAY);
        assert_eq!(resolve_test_display("   ", Some("   ")), DEFAULT_DISPLAY);
    }

    #[test]
    fn fake_cookie_is_random_hex() {
        let a = X11::with_display("127.0.0.1:0", false).unwrap();
        let b = X11::with_display("127.0.0.1:0", false).unwrap();
        assert_eq!(a.fake_hex().len(), 32);
        assert!(a.fake_hex().bytes().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a.fake_hex(), b.fake_hex());
        assert!(
            X11::with_display("bad display", false)
                .is_err_and(|e| e.starts_with("err.x11.badDisplay|"))
        );
    }

    #[test]
    fn xauth_looks_up_localhost_as_unix() {
        assert_eq!(xauth_display("localhost:10.0"), "unix:10.0");
        assert_eq!(xauth_display(":0"), ":0");
        assert_eq!(xauth_display("192.0.2.7:0"), "192.0.2.7:0");
    }

    #[tokio::test(start_paused = true)]
    async fn setup_times_out_and_arrives_in_pieces() {
        let (mut client, mut server) = tokio::io::duplex(256);
        let started = tokio::time::Instant::now();
        assert_eq!(read_setup(&mut server, &FAKE).await, None);
        assert_eq!(started.elapsed(), SETUP_TIMEOUT);

        let pkt = setup(b'B', PROTO.as_bytes(), &FAKE);
        let reader = tokio::spawn(async move { read_setup(&mut server, &FAKE).await });
        // Pieces of 5 bytes, the last one already carrying the next request.
        let mut sent = pkt.clone();
        sent.extend_from_slice(b"next");
        for part in sent.chunks(5) {
            // The reader stops (and drops its end) once the setup is complete.
            let _ = client.write_all(part).await;
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let (len, buf) = reader.await.unwrap().unwrap();
        assert_eq!((len, &buf[..len]), (pkt.len(), &pkt[..]));
        assert!(b"next".starts_with(&buf[len..]) && buf.len() > len);
    }

    #[test]
    fn missing_xauth_is_reported() {
        let missing = OsStr::new("/nonexistent/xaxa-test-xauth");
        assert_eq!(run(missing, &[], Duration::from_secs(1)), Ok(None));
        assert_eq!(
            untrusted_cookie(missing, ":0", Duration::from_secs(1)).map(|_| ()),
            Err("err.x11.xauthMissing".to_string())
        );
    }

    /// A hanging xauth (unresponsive X server) is killed at the timeout and its temp dir removed.
    #[cfg(unix)]
    #[test]
    fn hanging_xauth_is_killed_and_cleaned_up() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let (fake, log) = (dir.path().join("xauth"), dir.path().join("log"));
        // Logs its pid and the `-f` file, then hangs (exec: the pid is the one to kill).
        let script = format!(
            "#!/bin/sh\necho \"$$ $2\" > '{}'\nexec sleep 30\n",
            log.display()
        );
        std::fs::write(&fake, script).unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();

        let started = Instant::now();
        let res = untrusted_cookie(fake.as_os_str(), ":0", Duration::from_millis(300));
        assert!(res.is_err_and(|e| e.contains("xauth timed out")));
        assert!(started.elapsed() < Duration::from_secs(5));
        let logged = std::fs::read_to_string(&log).unwrap();
        let (pid, file) = logged.trim().split_once(' ').unwrap();
        let alive = std::process::Command::new("kill")
            .args(["-0", pid])
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap()
            .success();
        assert!(!alive, "xauth {pid} still running");
        let temp = std::path::Path::new(file).parent().unwrap();
        assert!(
            temp.starts_with(std::env::temp_dir()) && !temp.exists(),
            "{temp:?}"
        );
    }
}
