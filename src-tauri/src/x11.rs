//! X11 forwarding like OpenSSH `ssh -X` / `ssh -Y`. The server only gets a random fake MIT-MAGIC-COOKIE-1; an
//! `x11` channel it opens must present exactly that cookie (checked before anything reaches the local X server),
//! which is then replaced with the real one from xauth. Untrusted mode (-X) uses a fresh cookie from
//! `xauth generate … untrusted` (X SECURITY extension), so remote apps cannot read other windows or keystrokes.
use std::collections::HashSet;
use std::ffi::OsStr;
#[cfg(unix)]
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use chacha20poly1305::aead::common::getrandom;
use russh::client::{ChannelOpenHandle, Msg};
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use zeroize::Zeroizing;

pub(crate) const PROTO: &str = "MIT-MAGIC-COOKIE-1";
const COOKIE_LEN: usize = 16;
/// Used when DISPLAY is not set and no X display is configured (VcXsrv / X410 / Xming default on Windows).
const DEFAULT_DISPLAY: &str = "127.0.0.1:0.0";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const SETUP_TIMEOUT: Duration = Duration::from_secs(30);
const XAUTH_TIMEOUT: Duration = Duration::from_secs(10);
/// XQuartz installs xauth here; apps started from Finder do not have /opt/X11/bin on PATH (OpenSSH uses the same path).
#[cfg(target_os = "macos")]
const XAUTH: &str = "/opt/X11/bin/xauth";
#[cfg(not(target_os = "macos"))]
const XAUTH: &str = "xauth";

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
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct SshWarning<'a> {
    conn_id: &'a str,
    message: &'a str,
}

/// Shows `message` (an error key) as a toast for the connection.
pub(crate) fn warn_event(app: &AppHandle, conn_id: &str, message: &str) {
    eprintln!("X11 forwarding: {message}");
    let _ = app.emit("ssh-warning", SshWarning { conn_id, message });
}

impl X11 {
    /// DISPLAY wins over the configured X display (app setting), then 127.0.0.1:0.0.
    pub(crate) fn new(trusted: bool, configured: Option<&str>) -> Result<Self, String> {
        let display = std::env::var("DISPLAY")
            .ok()
            .filter(|d| !d.trim().is_empty())
            .or_else(|| {
                configured
                    .map(str::trim)
                    .filter(|d| !d.is_empty())
                    .map(String::from)
            })
            .unwrap_or_else(|| DEFAULT_DISPLAY.into());
        let Some((target, screen)) = parse_display(&display) else {
            return Err(crate::err!("err.x11.noServer", display = display));
        };
        let mut fake = [0u8; COOKIE_LEN];
        getrandom::fill(&mut fake).map_err(|e| e.to_string())?;
        Ok(Self {
            display,
            target,
            screen,
            trusted,
            fake,
            warned: Mutex::default(),
        })
    }

    pub(crate) fn fake_hex(&self) -> String {
        self.fake.iter().map(|b| format!("{b:02x}")).collect()
    }

    pub(crate) fn warn(&self, app: &AppHandle, conn_id: &str, message: String) {
        let key = message.split('|').next().unwrap_or_default().to_string();
        if self.warned.lock().unwrap().insert(key) {
            warn_event(app, conn_id, &message);
        }
    }

    /// Serves an `x11` channel the server opened: connect to the local X server, check the fake cookie, swap in
    /// the real one, then pipe both ways.
    pub(crate) async fn serve(
        &self,
        app: AppHandle,
        conn_id: String,
        channel: russh::Channel<Msg>,
        reply: ChannelOpenHandle,
    ) {
        match &self.target {
            Target::Tcp(host, port) => {
                match tokio::time::timeout(CONNECT_TIMEOUT, crate::net::connect(host, *port)).await
                {
                    Ok(Ok(sock)) => self.pipe(sock, &app, &conn_id, channel, reply).await,
                    _ => self.refuse(reply, &app, &conn_id).await,
                }
            }
            #[cfg(unix)]
            Target::Unix(path) => {
                match tokio::time::timeout(CONNECT_TIMEOUT, tokio::net::UnixStream::connect(path))
                    .await
                {
                    Ok(Ok(sock)) => self.pipe(sock, &app, &conn_id, channel, reply).await,
                    _ => self.refuse(reply, &app, &conn_id).await,
                }
            }
        }
    }

    /// No local X server: the remote app gets a channel open failure, the user a one-time hint.
    async fn refuse(&self, reply: ChannelOpenHandle, app: &AppHandle, conn_id: &str) {
        reply.reject(russh::ChannelOpenFailure::ConnectFailed).await;
        let message = crate::err!("err.x11.noServer", display = self.display);
        self.warn(app, conn_id, message);
    }

    async fn pipe<S: AsyncRead + AsyncWrite + Unpin>(
        &self,
        mut sock: S,
        app: &AppHandle,
        conn_id: &str,
        channel: russh::Channel<Msg>,
        reply: ChannelOpenHandle,
    ) {
        reply.accept().await;
        // Dropping the stream closes the channel (russh sends the close request).
        let mut ch = channel.into_stream();
        let mut buf = Vec::with_capacity(128);
        let read_setup = async {
            let mut chunk = [0u8; 64];
            loop {
                match check_setup(&buf, &self.fake) {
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
        let Some(setup_len) = tokio::time::timeout(SETUP_TIMEOUT, read_setup)
            .await
            .ok()
            .flatten()
        else {
            // Security core (OpenSSH x11_open_helper): nothing without our fake cookie reaches the X server.
            eprintln!("X11 forwarding: rejected a connection without the expected cookie");
            return;
        };
        let (display, trusted) = (self.display.clone(), self.trusted);
        let real = tokio::time::timeout(
            XAUTH_TIMEOUT,
            tokio::task::spawn_blocking(move || real_cookie(&display, trusted)),
        )
        .await;
        let real = match real {
            Ok(Ok(Ok(cookie))) => cookie,
            Ok(Ok(Err(e))) => {
                self.warn(app, conn_id, crate::err!("err.x11.untrusted", error = e));
                return;
            }
            _ => {
                let e = "xauth timed out";
                self.warn(app, conn_id, crate::err!("err.x11.untrusted", error = e));
                return;
            }
        };
        if real.is_none() {
            self.warn(
                app,
                conn_id,
                crate::err!("err.x11.noCookie", display = self.display),
            );
        }
        let mut first = rewrite_setup(&buf[..setup_len], real.as_deref().map(Vec::as_slice));
        first.extend_from_slice(&buf[setup_len..]);
        if sock.write_all(&first).await.is_ok() {
            let _ = tokio::io::copy_bidirectional(&mut sock, &mut ch).await;
        }
    }
}

/// `[host]:N[.S]` → (where the X server listens, screen S). `:N` / `unix:N` is the local socket (TCP on Windows,
/// where VcXsrv/X410/Xming listen on 6000+N); a path is an XQuartz launchd socket named `…:N`.
fn parse_display(d: &str) -> Option<(Target, u32)> {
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

/// Runs xauth directly (no shell); Ok(None) if it is not installed.
fn xauth(args: &[&OsStr]) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
    use std::process::{Command, Stdio};
    let mut cmd = Command::new(XAUTH);
    cmd.args(args).stdin(Stdio::null()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    match cmd.output() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
        Ok(o) if o.status.success() => Ok(Some(Zeroizing::new(o.stdout))),
        Ok(o) => {
            let err = String::from_utf8_lossy(&o.stderr);
            Err(err.trim().chars().take(200).collect())
        }
    }
}

/// The cookie the local X server expects. Trusted (-Y): the user's own (None if xauth or the entry is missing:
/// connect without authorization, like OpenSSH). Untrusted (-X): a fresh untrusted cookie; failing that, the
/// connection is refused (OpenSSH does not fall back to full access either).
fn real_cookie(display: &str, trusted: bool) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
    let d = OsStr::new(display);
    if trusted {
        let out = xauth(&[OsStr::new("list"), d]).ok().flatten();
        return Ok(out.and_then(|o| parse_xauth_list(&o)));
    }
    let dir = private_temp_dir().map_err(|e| e.to_string())?;
    let file = dir.join("xauthfile");
    let f = file.as_os_str();
    let generated = (|| {
        let missing = || "xauth not found".to_string();
        // Like OpenSSH: revoked by the X server 20 minutes after its last client disconnects.
        let generate = ["generate", display, PROTO, "untrusted", "timeout", "1200"];
        let mut args = vec![OsStr::new("-f"), f];
        args.extend(generate.iter().map(OsStr::new));
        xauth(&args)?.ok_or_else(missing)?;
        let out = xauth(&[OsStr::new("-f"), f, OsStr::new("list"), d])?.ok_or_else(missing)?;
        parse_xauth_list(&out)
            .map(Some)
            .ok_or_else(|| "no cookie generated".to_string())
    })();
    let _ = std::fs::remove_dir_all(&dir);
    generated
}

/// A new directory only the current user can read (fails instead of reusing an existing one).
fn private_temp_dir() -> std::io::Result<std::path::PathBuf> {
    let mut rnd = [0u8; 8];
    getrandom::fill(&mut rnd).map_err(std::io::Error::other)?;
    let name: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
    let dir = std::env::temp_dir().join(format!("xaxa-x11-{name}"));
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(&dir)?;
    Ok(dir)
}

/// First MIT-MAGIC-COOKIE-1 entry of `xauth list` output (`<display>  MIT-MAGIC-COOKIE-1  <hex>` per line).
fn parse_xauth_list(out: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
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
    fn fake_cookie_is_random_hex() {
        let (a, b) = (X11::new(false, None), X11::new(false, None));
        if let (Ok(a), Ok(b)) = (a, b) {
            assert_eq!(a.fake_hex().len(), 32);
            assert!(a.fake_hex().bytes().all(|c| c.is_ascii_hexdigit()));
            assert_ne!(a.fake_hex(), b.fake_hex());
        }
    }
}
