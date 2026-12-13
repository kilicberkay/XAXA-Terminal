//! Native FreeRDP 3.x launcher with stdin password piping, certificate pinning, and SSH Jump Host tunneling.
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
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
}

impl Drop for RdpNativeLaunchRequest {
    fn drop(&mut self) {
        self.secret.zeroize();
    }
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum RdpNativeLaunchResult {
    Launched { binary: String },
    NeedSecret,
    Unavailable,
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
    } else {
        args.push("/cert:tofu".to_string());
    }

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

type JumpCleanup = (JoinHandle<()>, Arc<StdMutex<Vec<String>>>);

async fn cleanup_jump(app: &AppHandle, jump_cleanup: Option<JumpCleanup>) {
    if let Some((task, conns)) = jump_cleanup {
        task.abort();
        let ids = std::mem::take(&mut *conns.lock().unwrap_or_else(|e| e.into_inner()));
        for id in ids {
            let _ = ssh::ssh_disconnect(app.clone(), id).await;
        }
    }
}

#[tauri::command]
pub async fn rdp_native_launch(
    app: AppHandle,
    window: tauri::WebviewWindow,
    _ssh: State<'_, SshState>,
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

    let port = req.port;
    let profile_id = req.profile_id.take().filter(|s| !s.trim().is_empty());
    let jump_profile_id = req.jump_profile_id.take().filter(|s| !s.trim().is_empty());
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

    let cert_pin =
        crate::tls::cert_pin(format!("rdp:{}", crate::tls::cert_pin_key(&host, port))).await;

    let (target_host, target_port, jump_cleanup) = if let Some(jid) = jump_profile_id {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| e.to_string())?;
        let local_port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let ssh_conns = Arc::new(StdMutex::new(Vec::<String>::new()));
        let ssh_conns_proxy = Arc::clone(&ssh_conns);
        let app_proxy = app.clone();
        let host_proxy = host.clone();
        let proxy_task = tokio::spawn(async move {
            while let Ok((mut local_stream, _)) = listener.accept().await {
                let _ = local_stream.set_nodelay(true);
                let app_conn = app_proxy.clone();
                let jid_conn = jid.clone();
                let host_conn = host_proxy.clone();
                let conns_conn = Arc::clone(&ssh_conns_proxy);
                tokio::spawn(async move {
                    let ssh_state = app_conn.state::<SshState>();
                    let Ok((mut remote_stream, conn_id)) = ssh::open_direct_tcpip_via_jump(
                        &app_conn, &ssh_state, &jid_conn, &host_conn, port,
                    )
                    .await
                    else {
                        return;
                    };
                    conns_conn
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .push(conn_id.clone());
                    let _ =
                        tokio::io::copy_bidirectional(&mut local_stream, &mut remote_stream).await;
                    let _ = ssh::ssh_disconnect(app_conn.clone(), conn_id.clone()).await;
                    conns_conn
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .retain(|id| id != &conn_id);
                });
            }
        });
        (
            "127.0.0.1".to_string(),
            local_port,
            Some((proxy_task, ssh_conns)),
        )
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
    });

    let mut cmd = tokio::process::Command::new(&binary);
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
            cleanup_jump(&app, jump_cleanup).await;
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
                        let mut guard = buf_clone.lock().unwrap_or_else(|e| e.into_inner());
                        if guard.len() < 8192 {
                            let take = n.min(8192 - guard.len());
                            guard.extend_from_slice(&chunk[..take]);
                        }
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
            cleanup_jump(&app, jump_cleanup).await;
            return Err(e.to_string());
        }
    }

    // Surface immediate FreeRDP launch/auth/TLS failures instead of reporting false success.
    if let Ok(wait_res) = tokio::time::timeout(Duration::from_millis(500), child.wait()).await {
        cleanup_jump(&app, jump_cleanup).await;
        let status = wait_res.map_err(|e| e.to_string())?;
        if !status.success() {
            let raw = stderr_buf.lock().unwrap_or_else(|e| e.into_inner()).clone();
            let text = String::from_utf8_lossy(&raw);
            let detail = text
                .lines()
                .rev()
                .map(str::trim)
                .find(|l| !l.is_empty())
                .map(String::from)
                .unwrap_or_else(|| format!("FreeRDP exited with {status}"));
            return Err(detail);
        }
    } else {
        let app_wait = app.clone();
        let pending_secret = if save_secret && typed_secret {
            profile_id.map(|pid| (pid, password))
        } else {
            None
        };
        tokio::spawn(async move {
            let finished = child.wait().await;
            cleanup_jump(&app_wait, jump_cleanup).await;
            match finished {
                Ok(status) if status.success() => {
                    if let Some((pid, password)) = pending_secret {
                        ssh::save_secret(Some(pid), Some(password)).await;
                    }
                }
                other => {
                    let code = other.ok().and_then(|status| status.code());
                    let _ = app_wait.emit_to(window.label(), "rdp-native-failed", code);
                }
            }
        });
        return Ok(RdpNativeLaunchResult::Launched { binary });
    }
    if save_secret
        && typed_secret
        && let Some(pid) = profile_id
    {
        ssh::save_secret(Some(pid), Some(password)).await;
    }

    Ok(RdpNativeLaunchResult::Launched { binary })
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn build_freerdp_args_uses_cert_pin_or_tofu() {
        let mut opts = sample_args();
        opts.cert_pin = None;
        let tofu_args = build_freerdp_args(&opts);
        assert!(tofu_args.contains(&"/cert:tofu".to_string()));
        assert!(
            !tofu_args
                .iter()
                .any(|a| a.starts_with("/cert:fingerprint:sha256:"))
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
