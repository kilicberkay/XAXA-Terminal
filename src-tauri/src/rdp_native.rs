//! Native FreeRDP 3.x launcher with stdin password piping, certificate pinning, and SSH Jump Host tunneling.
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt as _};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use zeroize::{Zeroize, Zeroizing};

use crate::profiles::Protocol;
use crate::ssh::{self, SshState};
use crate::types::CmdResult;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RdpNativeLaunchRequest {
    pub host: String,
    pub port: u16,
    pub username: String,
    #[serde(default)]
    pub domain: Option<String>,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub secret: Option<String>,
    #[serde(default)]
    pub save_secret: bool,
    #[serde(default)]
    pub jump_profile_id: Option<String>,
    /// The jump host's SSH connection the user already signed in to; the session owns it once it runs.
    #[serde(default)]
    pub jump_conn_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub width: Option<u16>,
    #[serde(default)]
    pub height: Option<u16>,
    #[serde(default)]
    pub scale_factor: Option<u32>,
    #[serde(default)]
    pub quality: Option<String>,
    #[serde(default)]
    pub clipboard: Option<bool>,
    #[serde(default)]
    pub audio: Option<bool>,
    #[serde(default)]
    pub microphone: Option<bool>,
    #[serde(default)]
    pub multi_monitor: Option<bool>,
    #[serde(default)]
    pub fullscreen: Option<bool>,
    #[serde(default)]
    pub auto_reconnect: Option<bool>,
    #[serde(default)]
    pub shared_folder: Option<String>,
    /// "auto" | "nla" | "tls"; plain RDP security is never offered.
    #[serde(default)]
    pub security: Option<String>,
    #[serde(default)]
    pub legacy_tls: Option<bool>,
    /// RD Gateway "host[:port]"
    #[serde(default)]
    pub gateway: Option<String>,
    #[serde(default)]
    pub printers: Option<bool>,
    #[serde(default)]
    pub smartcards: Option<bool>,
    #[serde(default)]
    pub admin_session: Option<bool>,
    #[serde(default)]
    pub start_program: Option<String>,
    #[serde(default)]
    pub load_balance_info: Option<String>,
}

impl Drop for RdpNativeLaunchRequest {
    fn drop(&mut self) {
        self.secret.zeroize();
    }
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum RdpNativeLaunchResult {
    Launched {
        binary: String,
        /// Names this launch in a later `rdp-native-failed` event.
        launch_id: String,
    },
    NeedSecret,
    /// FreeRDP was refused right away: ask for the password again.
    AuthFailed,
    Unavailable,
    /// Same as `RdpConnectResult::CertUntrusted`: the trust prompt pins it with `rdp_trust_cert`.
    CertUntrusted {
        host: String,
        port: u16,
        fingerprint: String,
        reason: &'static str,
        previous: String,
    },
}

pub(crate) struct LaunchArgs {
    pub target_host: String,
    pub target_port: u16,
    pub username: String,
    pub domain: Option<String>,
    pub title: String,
    pub width: Option<u16>,
    pub height: Option<u16>,
    pub scale_factor: Option<u32>,
    pub quality: Option<String>,
    pub clipboard: Option<bool>,
    pub audio: Option<bool>,
    pub microphone: Option<bool>,
    pub multi_monitor: Option<bool>,
    pub fullscreen: Option<bool>,
    pub auto_reconnect: Option<bool>,
    pub shared_folder: Option<String>,
    pub cert_pin: Option<String>,
    pub security: Option<String>,
    pub legacy_tls: Option<bool>,
    /// Validated like the embedded request; `monitors` is unused (xfreerdp's /multimon finds them).
    pub extras: crate::rdp::FreeRdpExtras,
}

fn is_executable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        meta.is_file()
    }
}

fn find_in_path(name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if is_executable(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn resolve_candidate(candidate: &str) -> Option<String> {
    let path = Path::new(candidate);
    if path.is_absolute() || candidate.contains('/') || candidate.contains('\\') {
        return is_executable(path).then(|| candidate.to_string());
    }
    if let Some(found) = find_in_path(candidate) {
        return Some(found.to_string_lossy().into_owned());
    }
    #[cfg(target_os = "linux")]
    {
        let usr_bin = Path::new("/usr/bin").join(candidate);
        if is_executable(&usr_bin) {
            return Some(usr_bin.to_string_lossy().into_owned());
        }
    }
    None
}

pub fn detect_freerdp_binary() -> Option<String> {
    #[cfg(target_os = "linux")]
    const CANDIDATES: &[&str] = &[
        "sdl-freerdp3",
        "wlfreerdp3",
        "xfreerdp3",
        "sdl-freerdp",
        "xfreerdp",
    ];
    #[cfg(target_os = "macos")]
    const CANDIDATES: &[&str] = &[
        "sdl-freerdp3",
        "sdl-freerdp",
        "/opt/homebrew/bin/sdl-freerdp3",
        "/usr/local/bin/sdl-freerdp3",
    ];
    #[cfg(target_os = "windows")]
    const CANDIDATES: &[&str] = &["sdl-freerdp3.exe", "wfreerdp3.exe", "wfreerdp.exe"];
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    const CANDIDATES: &[&str] = &[];

    CANDIDATES.iter().find_map(|c| resolve_candidate(c))
}

#[tauri::command]
pub fn rdp_native_available() -> Option<String> {
    detect_freerdp_binary()
}

pub(crate) fn build_freerdp_args(opts: &LaunchArgs) -> Vec<String> {
    let mut args = Vec::with_capacity(20);
    let addr = crate::ftp::format_addr(&opts.target_host, opts.target_port);
    args.push(format!("/v:{addr}"));
    args.push(format!("/u:{}", opts.username));
    if let Some(domain) = opts
        .domain
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty())
    {
        args.push(format!("/d:{domain}"));
    }
    args.push("/from-stdin:force".to_string());

    match opts.quality.as_deref().map(str::trim) {
        Some("low") => {
            args.push("/gfx:AVC420:on".to_string());
            args.push("/network:broadband-low".to_string());
        }
        Some("lan") => {
            args.push("/gfx:AVC444:on".to_string());
            args.push("/network:lan".to_string());
        }
        _ => {
            args.push("/gfx:AVC444:on".to_string());
            args.push("/network:auto".to_string());
        }
    }

    args.push("+dynamic-resolution".to_string());

    if opts.multi_monitor.unwrap_or(false) {
        args.push("/multimon".to_string());
        args.push("/f".to_string());
        args.push("/floatbar:sticky:off,default:hidden,show:fullscreen".to_string());
    } else if opts.fullscreen.unwrap_or(false) {
        args.push("/f".to_string());
        args.push("/floatbar:sticky:off,default:hidden,show:fullscreen".to_string());
    } else {
        args.push(format!("/w:{}", opts.width.unwrap_or(1600)));
        args.push(format!("/h:{}", opts.height.unwrap_or(960)));
    }

    if let Some(sf) = opts.scale_factor
        && (100..=500).contains(&sf)
        && sf != 100
    {
        args.push(format!("/scale-desktop:{sf}"));
    }

    if opts.audio.unwrap_or(true) {
        args.push("/sound".to_string());
    }
    if opts.microphone.unwrap_or(false) {
        args.push("/microphone".to_string());
    }
    if opts.clipboard.unwrap_or(true) {
        args.push("+clipboard".to_string());
    } else {
        args.push("-clipboard".to_string());
    }
    if opts.auto_reconnect.unwrap_or(false) {
        args.push("+auto-reconnect".to_string());
    }
    // Same choice as the embedded engines: never fall back to plain RDP security.
    args.push(
        match crate::rdp::security_protocols(opts.security.as_deref()) {
            (false, true) => "/sec:nla".to_string(),
            (true, false) => "/sec:tls".to_string(),
            _ => "/sec:rdp:off".to_string(),
        },
    );
    if opts.legacy_tls.unwrap_or(false) {
        args.push("/tls:seclevel:0".to_string());
    }

    let ex = &opts.extras;
    if let Some((host, port)) = &ex.gateway {
        // No password here: the gateway gets the session credentials read from stdin.
        args.push(format!(
            "/gateway:g:{}",
            crate::ftp::format_addr(host, *port)
        ));
    }
    if ex.printers {
        args.push("/printer".to_string());
    }
    if ex.smartcards {
        args.push("/smartcard".to_string());
    }
    if ex.admin_session {
        args.push("+admin".to_string());
    }
    if let Some(shell) = &ex.start_program {
        args.push(format!("/shell:{shell}"));
    }
    if let Some(info) = &ex.load_balance_info {
        args.push(format!("/load-balance-info:{info}"));
    }

    if let Some(folder) = opts
        .shared_folder
        .as_deref()
        .map(str::trim)
        .filter(|f| !f.is_empty() && !f.chars().any(char::is_control))
    {
        args.push(format!("/drive:XAXA,{folder}"));
    }

    if let Some(fp) = opts
        .cert_pin
        .as_deref()
        .map(str::trim)
        .filter(|f| !f.is_empty())
    {
        args.push(format!(
            "/cert:fingerprint:sha256:{}",
            fp.replace(':', "").to_lowercase()
        ));
    }
    // Never /cert:tofu: without a pin FreeRDP checks the certificate itself and asks or refuses.

    let clean_title: String = opts
        .title
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .collect();
    let title = if clean_title.is_empty() {
        opts.target_host.as_str()
    } else {
        clean_title.as_str()
    };
    args.push(format!("/t:XAXA — {title}"));

    args
}

/// FreeRDP splits `/drive:` at commas and would share another folder than the chosen one.
fn check_shared_folder(folder: Option<&str>) -> CmdResult<()> {
    if folder.is_some_and(|f| f.contains(',')) {
        return Err("err.rdp.folderComma".into());
    }
    Ok(())
}

/// Carries one local connection at a time through the jump host until the sender of `stop` is dropped.
/// `open` is never cancelled: an SSH connection it is still making would stay open with nobody to close it.
async fn run_jump_tunnel<S, O, C>(
    listener: TcpListener,
    mut stop: oneshot::Receiver<()>,
    open: impl Fn() -> O,
    close: impl Fn(String) -> C,
) where
    S: AsyncRead + AsyncWrite + Unpin,
    O: Future<Output = CmdResult<(S, String)>>,
    C: Future<Output = CmdResult<()>>,
{
    loop {
        let mut local_stream = tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok((stream, _)) => stream,
                Err(_) => return,
            },
            _ = &mut stop => return,
        };
        let _ = local_stream.set_nodelay(true);
        let Ok((mut remote_stream, conn_id)) = open().await else {
            continue;
        };
        let stopped = tokio::select! {
            _ = tokio::io::copy_bidirectional(&mut local_stream, &mut remote_stream) => false,
            _ = &mut stop => true,
        };
        let _ = close(conn_id).await;
        if stopped {
            return;
        }
    }
}

/// The app's own look at the certificate of a server that another client signs in to. Err: no connection to it.
pub(crate) async fn probe_target_cert(
    app: &AppHandle,
    ssh: &SshState,
    (host, port): (&str, u16),
    username: &str,
    security: Option<&str>,
    jump_profile_id: Option<&str>,
    jump_conn_id: Option<&str>,
) -> CmdResult<Result<Result<String, crate::tls::RejectedCert>, String>> {
    if let Some(jid) = jump_profile_id {
        let (stream, cid) =
            ssh::open_direct_tcpip_via_jump(app, ssh, jid, jump_conn_id, host, port).await?;
        let probed = crate::rdp::probe_server_cert(stream, host, username, security, None).await;
        if Some(cid.as_str()) != jump_conn_id {
            let _ = ssh::ssh_disconnect(app.clone(), cid).await;
        }
        return Ok(probed);
    }
    match tokio::time::timeout(crate::net::CONNECT_TIMEOUT, crate::net::connect(host, port)).await {
        Ok(Ok(tcp)) => Ok(crate::rdp::probe_server_cert(tcp, host, username, security, None).await),
        Ok(Err(e)) => Err(crate::err!("err.rdp.connect", error = e)),
        Err(_) => Err("err.rdp.timeout".into()),
    }
}

#[tauri::command]
pub async fn rdp_native_launch(
    app: AppHandle,
    window: tauri::WebviewWindow,
    ssh: State<'_, SshState>,
    mut req: RdpNativeLaunchRequest,
) -> CmdResult<RdpNativeLaunchResult> {
    let Some(binary) = detect_freerdp_binary() else {
        return Ok(RdpNativeLaunchResult::Unavailable);
    };

    let host = req.host.trim().to_string();
    if host.is_empty() || !ssh::valid_host(&host) {
        return Err("err.profile.host".into());
    }
    if req.port == 0 {
        return Err("err.common.port".into());
    }
    let username = req.username.trim().to_string();
    if username.is_empty()
        || username.chars().count() > 64
        || username.chars().any(char::is_control)
    {
        return Err("err.profile.username".into());
    }
    let domain = req
        .domain
        .take()
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .map(String::from);
    if domain
        .as_deref()
        .is_some_and(|d| d.chars().count() > 128 || d.chars().any(char::is_control))
    {
        return Err("err.profile.host".into());
    }

    check_shared_folder(req.shared_folder.as_deref())?;

    let port = req.port;
    let profile_id = req.profile_id.take().filter(|s| !s.trim().is_empty());
    let jump_profile_id = req.jump_profile_id.take().filter(|s| !s.trim().is_empty());
    let jump_conn_id = req.jump_conn_id.take();
    let text = crate::rdp::optional_text;
    let gateway = match text(req.gateway.take(), 260, true)? {
        Some(gw) => Some(
            crate::rdp::parse_gateway(&gw)
                .map(|(h, p)| (h.to_string(), p))
                .ok_or("err.profile.host")?,
        ),
        None => None,
    };
    if gateway.is_some() && jump_profile_id.is_some() {
        return Err("err.rdp.gatewayJump".into());
    }
    let extras = crate::rdp::FreeRdpExtras {
        gateway,
        printers: req.printers.unwrap_or(false),
        smartcards: req.smartcards.unwrap_or(false),
        admin_session: req.admin_session.unwrap_or(false),
        start_program: text(req.start_program.take(), 512, false)?,
        load_balance_info: text(req.load_balance_info.take(), 512, false)?,
        monitors: Vec::new(),
    };
    let provided_secret = req.secret.take().map(Zeroizing::new);
    let save_secret = req.save_secret;

    let (secret, typed_secret) = if let Some(s) = provided_secret {
        (Some(s), true)
    } else {
        (
            ssh::stored_secret(&profile_id, Protocol::Rdp, &host, port, &username).await,
            false,
        )
    };
    let Some(password) = secret else {
        return Ok(RdpNativeLaunchResult::NeedSecret);
    };

    let security = req.security.take();
    let mut cert_pin = crate::tls::cert_pin(crate::rdp::rdp_cert_pin_key(&host, port)).await;
    // Without a pin the app checks the certificate the way the embedded client does and hands FreeRDP exactly
    // that fingerprint. Through a gateway the target cannot be reached directly: FreeRDP verifies it itself.
    if cert_pin.is_none() && extras.gateway.is_none() {
        let probed = probe_target_cert(
            &app,
            &ssh,
            (&host, port),
            &username,
            security.as_deref(),
            jump_profile_id.as_deref(),
            jump_conn_id.as_deref(),
        )
        .await?;
        match probed {
            Ok(Ok(fingerprint)) => cert_pin = Some(fingerprint),
            Ok(Err(cert)) => {
                return Ok(RdpNativeLaunchResult::CertUntrusted {
                    host,
                    port,
                    fingerprint: cert.fingerprint,
                    reason: cert.reason,
                    previous: String::new(),
                });
            }
            // No TLS the app can check (e.g. a TLS 1.0-only server for legacy TLS): FreeRDP's own check decides.
            Err(_) => {}
        }
    }

    // Dropping `jump_tunnel` closes the tunnel and its SSH connection.
    let (target_host, target_port, jump_tunnel) = if let Some(jid) = jump_profile_id {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| e.to_string())?;
        let local_port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let (stop_tx, stop_rx) = oneshot::channel();
        let app_open = app.clone();
        let app_close = app.clone();
        let (signed_in, keep_open) = (jump_conn_id.clone(), jump_conn_id.clone());
        let host_proxy = host.clone();
        // One connection at a time: while FreeRDP uses the tunnel no other local process can ride it. Not only the
        // first one, because FreeRDP reconnects to the same address one after another (security negotiation
        // fallback, server redirection with a routing token, +auto-reconnect).
        tokio::spawn(run_jump_tunnel(
            listener,
            stop_rx,
            move || {
                let (app, jid, host) = (app_open.clone(), jid.clone(), host_proxy.clone());
                let signed_in = signed_in.clone();
                async move {
                    let ssh_state = app.state::<SshState>();
                    ssh::open_direct_tcpip_via_jump(
                        &app,
                        &ssh_state,
                        &jid,
                        signed_in.as_deref(),
                        &host,
                        port,
                    )
                    .await
                }
            },
            move |conn_id| {
                let own = Some(&conn_id) != keep_open.as_ref();
                let app = app_close.clone();
                async move {
                    if own {
                        ssh::ssh_disconnect(app, conn_id).await?;
                    }
                    Ok(())
                }
            },
        ));
        ("127.0.0.1".to_string(), local_port, Some(stop_tx))
    } else {
        (host.clone(), port, None)
    };

    let title = req
        .title
        .take()
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .unwrap_or(&host)
        .to_string();

    let args = build_freerdp_args(&LaunchArgs {
        target_host,
        target_port,
        username,
        domain,
        title,
        width: req.width,
        height: req.height,
        scale_factor: req.scale_factor,
        quality: req.quality.take(),
        clipboard: req.clipboard,
        audio: req.audio,
        microphone: req.microphone,
        multi_monitor: req.multi_monitor,
        fullscreen: req.fullscreen,
        auto_reconnect: req.auto_reconnect,
        shared_folder: req.shared_folder.take(),
        cert_pin,
        security,
        legacy_tls: req.legacy_tls,
        extras,
    });

    let mut cmd = tokio::process::Command::new(&binary);
    crate::local::host_env(cmd.as_std_mut());
    cmd.args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return Err(e.to_string());
        }
    };

    let stderr_buf = Arc::new(StdMutex::new(Vec::<u8>::new()));
    if let Some(mut stderr) = child.stderr.take() {
        let buf_clone = Arc::clone(&stderr_buf);
        tokio::spawn(async move {
            let mut chunk = [0u8; 1024];
            loop {
                match stderr.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        // The last lines say why FreeRDP ended.
                        let mut guard = buf_clone.lock().unwrap_or_else(|e| e.into_inner());
                        guard.extend_from_slice(&chunk[..n]);
                        let old = guard.len().saturating_sub(8192);
                        guard.drain(..old);
                    }
                }
            }
        });
    }

    if let Some(mut stdin) = child.stdin.take() {
        let line = Zeroizing::new(format!("{}\n", *password));
        let write_res = stdin.write_all(line.as_bytes()).await;
        let result = match write_res {
            Ok(()) => stdin.flush().await,
            Err(e) => Err(e),
        };
        drop(stdin);
        if let Err(e) = result {
            let _ = child.kill().await;
            return Err(e.to_string());
        }
    }

    // Surface immediate FreeRDP launch/auth/TLS failures instead of reporting false success.
    let early_exit = match tokio::time::timeout(Duration::from_millis(500), child.wait()).await {
        Ok(wait_res) => Some(wait_res),
        Err(_) => child.try_wait().transpose(),
    };
    let launch_id = uuid::Uuid::new_v4().to_string();
    if let Some(wait_res) = early_exit {
        drop(jump_tunnel);
        let status = wait_res.map_err(|e| e.to_string())?;
        match native_exit(status.code()) {
            NativeExit::Session => {}
            NativeExit::BadPassword => return Ok(RdpNativeLaunchResult::AuthFailed),
            NativeExit::Failed => {
                return Err(last_line(&stderr_buf)
                    .unwrap_or_else(|| format!("FreeRDP exited with {status}")));
            }
        }
        if let Some(id) = jump_conn_id {
            let _ = ssh::ssh_disconnect(app.clone(), id).await;
        }
        if let Some(pid) = profile_id.filter(|_| save_secret && typed_secret) {
            ssh::save_secret(Some(pid), Some(password)).await;
        }
        return Ok(RdpNativeLaunchResult::Launched { binary, launch_id });
    }

    // FreeRDP does not say when it is signed in, but a refused password ends it: it is saved once the session has run for
    // a while or ended normally. Not only at the end, when the vault may have locked itself.
    let mut save = profile_id
        .filter(|_| save_secret && typed_secret)
        .map(|pid| (pid, password));
    let event_id = launch_id.clone();
    tokio::spawn(async move {
        let store = async |save: &mut Option<(String, Zeroizing<String>)>| {
            let Some((pid, password)) = save.clone() else {
                return;
            };
            if ssh::save_secret(Some(pid), Some(password)).await {
                *save = None;
                let _ = app.emit_to(window.label(), "rdp-native-saved", ());
            }
        };
        let finished = match tokio::time::timeout(SIGNED_IN_AFTER, child.wait()).await {
            Ok(finished) => finished,
            Err(_) => {
                store(&mut save).await;
                child.wait().await
            }
        };
        drop(jump_tunnel);
        if let Some(id) = jump_conn_id {
            let _ = ssh::ssh_disconnect(app.clone(), id).await;
        }
        let code = finished.ok().and_then(|status| status.code());
        let exit = native_exit(code);
        if exit == NativeExit::Session {
            store(&mut save).await;
            return;
        }
        let event = NativeFailedEvent {
            launch_id: event_id,
            code,
            detail: last_line(&stderr_buf),
            bad_password: exit == NativeExit::BadPassword,
        };
        let _ = app.emit_to(window.label(), "rdp-native-failed", event);
    });
    Ok(RdpNativeLaunchResult::Launched { binary, launch_id })
}

/// Longer than FreeRDP takes to connect and have a password refused.
const SIGNED_IN_AFTER: Duration = Duration::from_secs(60);

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct NativeFailedEvent {
    launch_id: String,
    code: Option<i32>,
    /// Last line FreeRDP wrote.
    detail: Option<String>,
    bad_password: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum NativeExit {
    /// A session ran and ended: closed, signed out, time limit, taken over by another connection.
    Session,
    BadPassword,
    Failed,
}

/// Exit codes shared by FreeRDP's X11 and SDL clients (`XF_EXIT_CODE`).
fn native_exit(code: Option<i32>) -> NativeExit {
    match code {
        Some(0..=5 | 11) => NativeExit::Session,
        // Authentication failure, logon failure, wrong password, access denied, missing credentials
        Some(132 | 134 | 154 | 155 | 159) => NativeExit::BadPassword,
        _ => NativeExit::Failed,
    }
}

fn last_line(output: &StdMutex<Vec<u8>>) -> Option<String> {
    let raw = output.lock().unwrap_or_else(|e| e.into_inner());
    String::from_utf8_lossy(&raw)
        .lines()
        .rev()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(String::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exit_codes_tell_a_finished_session_from_a_refused_password() {
        for code in [0, 1, 2, 3, 5, 11] {
            assert_eq!(native_exit(Some(code)), NativeExit::Session);
        }
        for code in [132, 134, 154] {
            assert_eq!(native_exit(Some(code)), NativeExit::BadPassword);
        }
        for code in [Some(131), Some(141), Some(255), None] {
            assert_eq!(native_exit(code), NativeExit::Failed);
        }
        let output = StdMutex::new(b"first\nERRCONNECT_LOGON_FAILURE\n\n".to_vec());
        assert_eq!(
            last_line(&output).as_deref(),
            Some("ERRCONNECT_LOGON_FAILURE")
        );
    }

    #[tokio::test]
    async fn stopped_tunnel_closes_a_connection_that_is_still_opening() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (stop, stop_rx) = oneshot::channel();
        let (opening_tx, opening) = oneshot::channel();
        let opening_tx = Arc::new(StdMutex::new(Some(opening_tx)));
        let (finish, finish_rx) = oneshot::channel::<()>();
        let finish_rx = Arc::new(StdMutex::new(Some(finish_rx)));
        let closed = Arc::new(StdMutex::new(Vec::new()));
        let closed_by_tunnel = closed.clone();
        let tunnel = tokio::spawn(run_jump_tunnel(
            listener,
            stop_rx,
            move || {
                let opening_tx = opening_tx.lock().unwrap().take().unwrap();
                let finish_rx = finish_rx.lock().unwrap().take().unwrap();
                async move {
                    opening_tx.send(()).unwrap();
                    finish_rx.await.unwrap();
                    Ok((tokio::io::duplex(64).0, "ssh1".to_string()))
                }
            },
            move |id| {
                closed_by_tunnel.lock().unwrap().push(id);
                async { Ok(()) }
            },
        ));
        let _local = tokio::net::TcpStream::connect(addr).await.unwrap();
        opening.await.unwrap();
        drop(stop);
        finish.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(5), tunnel)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(*closed.lock().unwrap(), ["ssh1"]);
    }

    fn sample_args() -> LaunchArgs {
        LaunchArgs {
            target_host: "win.example.com".into(),
            target_port: 3389,
            username: "Administrator".into(),
            domain: Some("CORP".into()),
            title: "Prod Server".into(),
            width: Some(1920),
            height: Some(1080),
            scale_factor: Some(150),
            quality: Some("lan".into()),
            clipboard: Some(true),
            audio: Some(true),
            microphone: Some(true),
            multi_monitor: Some(true),
            fullscreen: Some(false),
            auto_reconnect: Some(true),
            shared_folder: Some("/home/user/share".into()),
            cert_pin: None,
            security: None,
            legacy_tls: None,
            extras: Default::default(),
        }
    }

    #[test]
    fn build_freerdp_args_includes_avc444_multimon_sound_drive_and_never_password() {
        let args = build_freerdp_args(&sample_args());
        assert!(args.contains(&"/v:win.example.com:3389".to_string()));
        assert!(args.contains(&"/u:Administrator".to_string()));
        assert!(args.contains(&"/d:CORP".to_string()));
        assert!(args.contains(&"/from-stdin:force".to_string()));
        assert!(args.contains(&"/gfx:AVC444:on".to_string()));
        assert!(args.contains(&"/network:lan".to_string()));
        assert!(args.contains(&"+dynamic-resolution".to_string()));
        assert!(args.contains(&"/multimon".to_string()));
        assert!(args.contains(&"/f".to_string()));
        assert!(args.contains(&"/floatbar:sticky:off,default:hidden,show:fullscreen".to_string()));
        assert!(args.contains(&"/scale-desktop:150".to_string()));
        assert!(args.contains(&"/sound".to_string()));
        assert!(args.contains(&"/microphone".to_string()));
        assert!(args.contains(&"+clipboard".to_string()));
        assert!(args.contains(&"+auto-reconnect".to_string()));
        assert!(args.contains(&"/drive:XAXA,/home/user/share".to_string()));
        assert!(args.contains(&"/t:XAXA — Prod Server".to_string()));
        // Must NEVER pass password in CLI args
        assert!(!args.iter().any(|a| a.starts_with("/p:")));
        // In multimon mode, explicit /w and /h are omitted
        assert!(!args.iter().any(|a| a.starts_with("/w:")));
        assert!(!args.iter().any(|a| a.starts_with("/h:")));
    }

    #[test]
    fn a_shared_folder_with_a_comma_is_refused() {
        assert_eq!(
            check_shared_folder(Some("/srv/a,b")).unwrap_err(),
            "err.rdp.folderComma"
        );
        check_shared_folder(Some("/srv/a b")).unwrap();
        check_shared_folder(None).unwrap();
    }

    #[test]
    fn build_freerdp_args_never_offers_plain_rdp_security() {
        let mut opts = sample_args();
        let sec = |opts: &LaunchArgs| {
            build_freerdp_args(opts)
                .into_iter()
                .filter(|a| a.starts_with("/sec") || a.starts_with("/tls"))
                .collect::<Vec<_>>()
        };
        assert_eq!(sec(&opts), ["/sec:rdp:off"]);
        opts.security = Some("nla".into());
        assert_eq!(sec(&opts), ["/sec:nla"]);
        opts.security = Some("tls".into());
        opts.legacy_tls = Some(true);
        assert_eq!(sec(&opts), ["/sec:tls", "/tls:seclevel:0"]);
        opts.security = Some("rdp".into());
        opts.legacy_tls = None;
        assert_eq!(sec(&opts), ["/sec:rdp:off"]);
    }

    #[test]
    fn build_freerdp_args_adds_gateway_devices_and_session_options() {
        let mut opts = sample_args();
        let base = build_freerdp_args(&opts);
        assert!(!base.iter().any(|a| a.starts_with("/gateway")
            || a == "/printer"
            || a == "/smartcard"
            || a == "+admin"
            || a.starts_with("/shell")
            || a.starts_with("/load-balance-info")));

        opts.extras = crate::rdp::FreeRdpExtras {
            gateway: Some(("gw.example.com".into(), 443)),
            printers: true,
            smartcards: true,
            admin_session: true,
            start_program: Some("C:\\Tools\\app.exe /x".into()),
            load_balance_info: Some("tsv://MS Terminal Services Plugin.1.Pool".into()),
            ..Default::default()
        };
        let args = build_freerdp_args(&opts);
        for want in [
            "/gateway:g:gw.example.com:443",
            "/printer",
            "/smartcard",
            "+admin",
            "/shell:C:\\Tools\\app.exe /x",
            "/load-balance-info:tsv://MS Terminal Services Plugin.1.Pool",
        ] {
            assert!(args.iter().any(|a| a == want), "{want} missing in {args:?}");
        }

        // The gateway takes the session credentials, never a password on the command line
        opts.extras.gateway = Some(("192.0.2.10".into(), 8443));
        let args = build_freerdp_args(&opts);
        assert!(args.contains(&"/gateway:g:192.0.2.10:8443".to_string()));
        assert!(
            !args
                .iter()
                .any(|a| a.starts_with("/p:") || a.contains(",p:"))
        );
    }

    #[test]
    fn build_freerdp_args_uses_cert_pin_and_never_tofu() {
        let mut opts = sample_args();
        opts.cert_pin = None;
        // Without a pin FreeRDP verifies the certificate itself; it must never trust it on first use.
        let unpinned = build_freerdp_args(&opts);
        assert!(
            !unpinned.iter().any(|a| a.starts_with("/cert")),
            "{unpinned:?}"
        );

        opts.cert_pin = Some("AA:BB:CC:DD:EE:FF".into());
        let pin_args = build_freerdp_args(&opts);
        assert!(pin_args.contains(&"/cert:fingerprint:sha256:aabbccddeeff".to_string()));
        assert!(!pin_args.contains(&"/cert:tofu".to_string()));
    }

    #[test]
    fn build_freerdp_args_low_quality_uses_avc420() {
        let mut opts = sample_args();
        opts.quality = Some("low".into());
        opts.multi_monitor = Some(false);
        opts.fullscreen = Some(false);
        opts.clipboard = Some(false);
        opts.audio = Some(false);
        opts.microphone = Some(false);
        opts.scale_factor = Some(100);
        let args = build_freerdp_args(&opts);
        assert!(args.contains(&"/gfx:AVC420:on".to_string()));
        assert!(args.contains(&"/network:broadband-low".to_string()));
        assert!(args.contains(&"/w:1920".to_string()));
        assert!(args.contains(&"/h:1080".to_string()));
        assert!(args.contains(&"-clipboard".to_string()));
        assert!(!args.contains(&"/sound".to_string()));
        assert!(!args.contains(&"/microphone".to_string()));
        assert!(!args.iter().any(|a| a.starts_with("/scale-desktop:")));
    }
}
