//! Pure-Rust RDP (`ironrdp 0.13`) client with optional in-memory SSH Jump Host tunneling.
use std::collections::HashMap;
use std::io;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::{Arc, Mutex as StdMutex};
use std::task::{Context, Poll};
use std::time::Duration;

use ironrdp::connector::{
    self, BitmapConfig, ClientConnector, ConnectionResult, ConnectorErrorKind, Credentials,
    DesktopSize, ServerName, connection_activation::ConnectionActivationState,
};
use ironrdp::core::WriteBuf;
use ironrdp::graphics::image_processing::PixelFormat;
use ironrdp::input::{Database, MouseButton, MousePosition, Operation, Scancode, WheelRotations};
use ironrdp::pdu::gcc::KeyboardType;
use ironrdp::pdu::geometry::InclusiveRectangle;
use ironrdp::pdu::rdp::capability_sets::{MajorPlatformType, client_codecs_capabilities};
use ironrdp::pdu::rdp::client_info::{PerformanceFlags, TimezoneInfo};
use ironrdp::session::fast_path::ProcessorBuilder as FastPathProcessorBuilder;
use ironrdp::session::image::DecodedImage;
use ironrdp::session::{ActiveStage, ActiveStageOutput};
use ironrdp_tokio::{FramedWrite as _, TokioFramed};
use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt as _, ReadBuf};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio_rustls::client::TlsStream;
use zeroize::{Zeroize, Zeroizing};

use crate::net::CONNECT_TIMEOUT;
use crate::profiles::Protocol;
use crate::ssh::{self, SshState};
use crate::tls::RejectedCert;
use crate::types::CmdResult;
use crate::vnc::{RECT_HEADER_LEN, encode_resize_frame, new_rect_frame, set_opaque};

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(20);
const INPUT_QUEUE_CAP: usize = 256;

const DEFAULT_WIDTH: u16 = 1280;
const DEFAULT_HEIGHT: u16 = 720;
const MIN_WIDTH: u16 = 640;
const MAX_WIDTH: u16 = 3840;
const MIN_HEIGHT: u16 = 480;
const MAX_HEIGHT: u16 = 2160;

/// Zero-cost `Sync` adapter for `AsyncRead + AsyncWrite + Send + Unpin` streams
/// (such as `russh::ChannelStream<Msg>`), required by `ironrdp_tokio::TokioStream`.
/// `poll_*` methods take `Pin<&mut Self>`, so `Mutex::get_mut()` never locks.
struct SyncStream<S>(StdMutex<S>);

impl<S> SyncStream<S> {
    fn new(stream: S) -> Self {
        Self(StdMutex::new(stream))
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for SyncStream<S> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let inner = self
            .get_mut()
            .0
            .get_mut()
            .unwrap_or_else(|e| e.into_inner());
        Pin::new(inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for SyncStream<S> {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let inner = self
            .get_mut()
            .0
            .get_mut()
            .unwrap_or_else(|e| e.into_inner());
        Pin::new(inner).poll_write(cx, buf)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let inner = self
            .get_mut()
            .0
            .get_mut()
            .unwrap_or_else(|e| e.into_inner());
        Pin::new(inner).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let inner = self
            .get_mut()
            .0
            .get_mut()
            .unwrap_or_else(|e| e.into_inner());
        Pin::new(inner).poll_shutdown(cx)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RdpConnectRequest {
    pub host: String,
    pub port: u16,
    pub username: String,
    #[serde(default)]
    pub domain: Option<String>,
    #[serde(default)]
    pub width: Option<u16>,
    #[serde(default)]
    pub height: Option<u16>,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub secret: Option<String>,
    #[serde(default)]
    pub save_secret: bool,
    #[serde(default)]
    pub jump_profile_id: Option<String>,
    #[serde(default)]
    pub view_only: bool,
}

impl Drop for RdpConnectRequest {
    fn drop(&mut self) {
        self.secret.zeroize();
    }
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum RdpConnectResult {
    #[serde(rename_all = "camelCase")]
    Connected {
        conn_id: String,
        width: u16,
        height: u16,
        name: String,
    },
    NeedSecret,
    AuthFailed {
        message: String,
    },
    /// The server certificate failed verification and is not the pinned one: the frontend shows the
    /// FTPS trust prompt and calls `rdp_trust_cert`. A non-empty `previous` means the certificate changed.
    CertUntrusted {
        host: String,
        port: u16,
        fingerprint: String,
        reason: &'static str,
        previous: String,
    },
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct RdpClosedEvent<'a> {
    conn_id: &'a str,
    reason: Option<String>,
}

#[derive(Debug, Clone, Copy)]
enum RdpInput {
    Pointer {
        x: u16,
        y: u16,
        buttons: u8,
        wheel_delta: i16,
    },
    Key {
        scancode: u8,
        extended: bool,
        down: bool,
    },
}

struct RdpSessionHandle {
    input_tx: mpsc::Sender<RdpInput>,
    view_only: bool,
    session_task: JoinHandle<()>,
    owned_ssh_conn_id: Option<String>,
}

#[derive(Default)]
pub struct RdpManager {
    sessions: StdMutex<HashMap<String, RdpSessionHandle>>,
}

impl RdpManager {
    pub fn drop_all<R: tauri::Runtime>(app: &AppHandle<R>) {
        if let Some(mgr) = app.try_state::<RdpManager>() {
            let drained: Vec<RdpSessionHandle> = mgr
                .sessions
                .lock()
                .unwrap()
                .drain()
                .map(|(_, s)| s)
                .collect();
            for s in drained {
                s.session_task.abort();
            }
        }
    }

    fn take(&self, conn_id: &str) -> Option<RdpSessionHandle> {
        self.sessions.lock().unwrap().remove(conn_id)
    }

    fn send_input(&self, conn_id: &str, input: RdpInput) -> CmdResult<()> {
        let (tx, view_only) = {
            let map = self.sessions.lock().unwrap();
            let s = map.get(conn_id).ok_or("err.rdp.notFound")?;
            (s.input_tx.clone(), s.view_only)
        };
        if view_only {
            return Ok(());
        }
        tx.try_send(input).map_err(|_| "err.rdp.closed".into())
    }

    fn set_view_only(&self, conn_id: &str, view_only: bool) -> CmdResult<()> {
        let mut map = self.sessions.lock().unwrap();
        map.get_mut(conn_id).ok_or("err.rdp.notFound")?.view_only = view_only;
        Ok(())
    }
}

// ---------- Dimension Clamping & Binary Frame Encoding ----------

pub(crate) fn clamp_desktop_size(width: Option<u16>, height: Option<u16>) -> (u16, u16) {
    let w = width.unwrap_or(DEFAULT_WIDTH).clamp(MIN_WIDTH, MAX_WIDTH);
    let h = height
        .unwrap_or(DEFAULT_HEIGHT)
        .clamp(MIN_HEIGHT, MAX_HEIGHT);
    (w, h)
}

/// Extracts dirty-rectangle RGBA bytes from a full framebuffer (`width * height * 4`)
/// and encodes them in the same binary frame format as `vnc.rs`:
/// `[1u8, x: u16le, y: u16le, w: u16le, h: u16le, ...RGBA (w*h*4 bytes)]`.
pub(crate) fn encode_dirty_rect_frame(
    fb_data: &[u8],
    fb_width: u16,
    fb_height: u16,
    region: &InclusiveRectangle,
) -> Option<Vec<u8>> {
    if fb_width == 0 || fb_height == 0 {
        return None;
    }
    if region.left >= fb_width || region.top >= fb_height {
        return None;
    }
    let right = region.right.min(fb_width - 1);
    let bottom = region.bottom.min(fb_height - 1);
    if right < region.left || bottom < region.top {
        return None;
    }
    let x = region.left;
    let y = region.top;
    let w = right - x + 1;
    let h = bottom - y + 1;

    let stride = usize::from(fb_width) * 4;
    let row_bytes = usize::from(w) * 4;
    let pixel_bytes = row_bytes.checked_mul(usize::from(h))?;
    let required_fb = usize::from(bottom)
        .checked_mul(stride)?
        .checked_add(usize::from(x) * 4)?
        .checked_add(row_bytes)?;
    if fb_data.len() < required_fb {
        return None;
    }

    let mut frame = new_rect_frame(x, y, w, h, pixel_bytes);
    let x_offset = usize::from(x) * 4;
    for (i, dst) in frame[RECT_HEADER_LEN..]
        .chunks_exact_mut(row_bytes)
        .enumerate()
    {
        let start = (usize::from(y) + i) * stride + x_offset;
        dst.copy_from_slice(&fb_data[start..start + row_bytes]);
    }
    set_opaque(&mut frame);
    Some(frame)
}

// ---------- IronRDP Configuration & Input Translation ----------

fn build_config(
    username: String,
    password: String,
    domain: Option<String>,
    width: u16,
    height: u16,
) -> connector::Config {
    let codecs = client_codecs_capabilities(&[])
        .unwrap_or_else(|_| ironrdp::pdu::rdp::capability_sets::BitmapCodecs(Vec::new()));

    connector::Config {
        desktop_size: DesktopSize { width, height },
        desktop_scale_factor: 100,
        enable_tls: true,
        enable_credssp: true,
        credentials: Credentials::UsernamePassword { username, password },
        domain,
        client_build: 0,
        client_name: "xaxa-terminal".to_owned(),
        keyboard_type: KeyboardType::IbmEnhanced,
        keyboard_subtype: 0,
        keyboard_functional_keys_count: 12,
        keyboard_layout: 0,
        ime_file_name: String::new(),
        bitmap: Some(BitmapConfig {
            lossy_compression: true,
            color_depth: 32,
            codecs,
        }),
        dig_product_id: String::new(),
        client_dir: "C:\\Windows\\System32\\mstscax.dll".to_owned(),
        #[cfg(windows)]
        platform: MajorPlatformType::WINDOWS,
        #[cfg(target_os = "macos")]
        platform: MajorPlatformType::MACINTOSH,
        #[cfg(not(any(windows, target_os = "macos")))]
        platform: MajorPlatformType::UNIX,
        hardware_id: None,
        request_data: None,
        autologon: true,
        enable_audio_playback: false,
        performance_flags: PerformanceFlags::default(),
        license_cache: None,
        timezone_info: TimezoneInfo::default(),
        enable_server_pointer: false,
        pointer_software_rendering: false,
    }
}

fn tls_server_name(host: &str) -> &str {
    host.strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host)
}

/// Vault key of a pinned RDP certificate: the FTPS key with an `rdp:` prefix, so an RDP and an FTPS server
/// on the same host:port never share a pin.
fn rdp_cert_pin_key(host: &str, port: u16) -> String {
    format!("rdp:{}", crate::tls::cert_pin_key(host, port))
}

/// The certificate's subjectPublicKey bits, which CredSSP binds to (what `ironrdp_tls::upgrade` returned),
/// decoded with ironrdp's own X.509 parser so no extra dependency is needed.
fn server_public_key(cert: &[u8]) -> Result<Vec<u8>, String> {
    use ironrdp::pdu::rdp::server_license::ServerCertificate;
    use ironrdp::pdu::rdp::server_license::cert::{CertificateType, X509CertificateChain};
    ServerCertificate {
        issued_permanently: true,
        certificate: CertificateType::X509(X509CertificateChain {
            certificate_array: vec![cert.to_vec()],
        }),
    }
    .get_public_key()
    .map_err(|e| e.to_string())
}

/// `ironrdp_tls::upgrade` with the FTPS trust model instead of accepting any certificate (and without
/// SSLKEYLOGFILE): system roots, else only the pinned fingerprint. `Ok(Err(_))` is a refused certificate.
async fn tls_upgrade<S>(
    stream: S,
    server_name: &str,
    pin: Option<String>,
) -> Result<Result<(TlsStream<S>, Vec<u8>), RejectedCert>, String>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (mut config, rejected) = crate::tls::build_tls_config(pin)?;
    // CredSSP does not support TLS session resumption (MS-CSSP 3.1.5).
    config.resumption = rustls::client::Resumption::disabled();
    let name = rustls::pki_types::ServerName::try_from(server_name.to_owned())
        .map_err(|e| e.to_string())?;
    let connector = tokio_rustls::TlsConnector::from(Arc::new(config));
    let mut tls = match connector.connect(name, stream).await {
        Ok(tls) => tls,
        Err(e) => {
            let refused = rejected.lock().unwrap().take();
            return refused.map(Err).ok_or_else(|| e.to_string());
        }
    };
    tls.flush().await.map_err(|e| e.to_string())?;
    let cert = tls
        .get_ref()
        .1
        .peer_certificates()
        .and_then(|c| c.first())
        .ok_or("peer certificate is missing")?;
    let key = server_public_key(cert)?;
    Ok(Ok((tls, key)))
}

/// Translates an `RdpInput` into `ironrdp::input::Operation`s using DOM `MouseEvent.buttons` bitmask:
/// - bit 0 (`0x01`): Left
/// - bit 1 (`0x02`): Right
/// - bit 2 (`0x04`): Middle
/// - bit 3 (`0x08`): X1 (Back)
/// - bit 4 (`0x10`): X2 (Forward)
fn input_to_operations(db: &Database, input: RdpInput) -> Vec<Operation> {
    match input {
        RdpInput::Pointer {
            x,
            y,
            buttons,
            wheel_delta,
        } => {
            let mut ops = Vec::with_capacity(7);
            ops.push(Operation::MouseMove(MousePosition { x, y }));

            const BUTTON_BITS: [(u8, MouseButton); 5] = [
                (0x01, MouseButton::Left),
                (0x02, MouseButton::Right),
                (0x04, MouseButton::Middle),
                (0x08, MouseButton::X1),
                (0x10, MouseButton::X2),
            ];
            for (mask, btn) in BUTTON_BITS {
                let want_down = (buttons & mask) != 0;
                let is_down = db.is_mouse_button_pressed(btn);
                if want_down && !is_down {
                    ops.push(Operation::MouseButtonPressed(btn));
                } else if !want_down && is_down {
                    ops.push(Operation::MouseButtonReleased(btn));
                }
            }
            if wheel_delta != 0 {
                ops.push(Operation::WheelRotations(WheelRotations {
                    is_vertical: true,
                    rotation_units: wheel_delta,
                }));
            }
            ops
        }
        RdpInput::Key {
            scancode,
            extended,
            down,
        } => {
            let sc = Scancode::from_u8(extended, scancode);
            if down {
                vec![Operation::KeyPressed(sc)]
            } else {
                vec![Operation::KeyReleased(sc)]
            }
        }
    }
}

// ---------- Handshake & Active Session Loop ----------

enum RdpHandshakeOutcome<S> {
    Connected {
        connection_result: Box<ConnectionResult>,
        framed: Box<TokioFramed<TlsStream<SyncStream<S>>>>,
    },
    AuthFailed(String),
    CertUntrusted(RejectedCert),
}

fn is_auth_error(err: &connector::ConnectorError) -> bool {
    matches!(
        err.kind,
        ConnectorErrorKind::AccessDenied | ConnectorErrorKind::Credssp(_)
    )
}

async fn perform_rdp_handshake<S>(
    stream: S,
    client_addr: SocketAddr,
    host: &str,
    pin: Option<String>,
    config: connector::Config,
) -> Result<RdpHandshakeOutcome<S>, String>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let mut framed = TokioFramed::new(SyncStream::new(stream));
    let mut connector = ClientConnector::new(config, client_addr);

    let should_upgrade = ironrdp_tokio::connect_begin(&mut framed, &mut connector)
        .await
        .map_err(|e| e.to_string())?;

    let initial_stream = framed.into_inner_no_leftover();
    let tls_host = tls_server_name(host);
    let (upgraded_stream, server_public_key) =
        match tls_upgrade(initial_stream, tls_host, pin).await? {
            Ok(upgraded) => upgraded,
            Err(cert) => return Ok(RdpHandshakeOutcome::CertUntrusted(cert)),
        };

    let upgraded = ironrdp_tokio::mark_as_upgraded(should_upgrade, &mut connector);
    let mut upgraded_framed = TokioFramed::new(upgraded_stream);

    match ironrdp_tokio::connect_finalize(
        upgraded,
        &mut upgraded_framed,
        connector,
        ServerName::new(tls_host),
        server_public_key,
        None,
        None,
    )
    .await
    {
        Ok(connection_result) => Ok(RdpHandshakeOutcome::Connected {
            connection_result: Box::new(connection_result),
            framed: Box::new(upgraded_framed),
        }),
        Err(e) if is_auth_error(&e) => Ok(RdpHandshakeOutcome::AuthFailed(e.to_string())),
        Err(e) => Err(e.to_string()),
    }
}

async fn handle_stage_outputs<S>(
    outputs: Vec<ActiveStageOutput>,
    framed: &mut TokioFramed<S>,
    active_stage: &mut ActiveStage,
    image: &mut DecodedImage,
    on_frame: &Channel<InvokeResponseBody>,
) -> Result<Option<String>, String>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + Sync + 'static,
{
    for out in outputs {
        match out {
            ActiveStageOutput::ResponseFrame(frame) => {
                if !frame.is_empty() {
                    framed.write_all(&frame).await.map_err(|e| e.to_string())?;
                }
            }
            ActiveStageOutput::GraphicsUpdate(region) => {
                if let Some(frame) =
                    encode_dirty_rect_frame(image.data(), image.width(), image.height(), &region)
                    && on_frame.send(InvokeResponseBody::Raw(frame)).is_err()
                {
                    return Ok(Some("frame channel closed".to_string()));
                }
            }
            ActiveStageOutput::Terminate(reason) => {
                return Ok(Some(reason.description()));
            }
            ActiveStageOutput::DeactivateAll(mut cas) => {
                let mut buf = WriteBuf::new();
                loop {
                    ironrdp_tokio::single_sequence_step(framed, &mut *cas, &mut buf)
                        .await
                        .map_err(|e| e.to_string())?;
                    if let ConnectionActivationState::Finalized {
                        io_channel_id,
                        user_channel_id,
                        desktop_size,
                        enable_server_pointer,
                        pointer_software_rendering,
                    } = cas.state
                    {
                        let fp = FastPathProcessorBuilder {
                            io_channel_id,
                            user_channel_id,
                            enable_server_pointer,
                            pointer_software_rendering,
                        }
                        .build();
                        active_stage.set_fastpath_processor(fp);
                        active_stage.set_enable_server_pointer(enable_server_pointer);

                        if desktop_size.width != image.width()
                            || desktop_size.height != image.height()
                        {
                            *image = DecodedImage::new(
                                PixelFormat::RgbA32,
                                desktop_size.width,
                                desktop_size.height,
                            );
                            let resize =
                                encode_resize_frame(desktop_size.width, desktop_size.height);
                            if on_frame.send(InvokeResponseBody::Raw(resize)).is_err() {
                                return Ok(Some("frame channel closed".to_string()));
                            }
                        }
                        break;
                    }
                }
            }
            ActiveStageOutput::PointerDefault
            | ActiveStageOutput::PointerHidden
            | ActiveStageOutput::PointerPosition { .. }
            | ActiveStageOutput::PointerBitmap(_) => {}
        }
    }
    Ok(None)
}

fn spawn_session<S>(
    app: AppHandle,
    conn_id: String,
    connection_result: ConnectionResult,
    mut framed: TokioFramed<S>,
    view_only: bool,
    owned_ssh_conn_id: Option<String>,
    on_frame: Channel<InvokeResponseBody>,
) -> RdpSessionHandle
where
    S: AsyncRead + AsyncWrite + Unpin + Send + Sync + 'static,
{
    let (input_tx, mut input_rx) = mpsc::channel::<RdpInput>(INPUT_QUEUE_CAP);
    let task_conn_id = conn_id.clone();
    let task_app = app.clone();

    let session_task = tokio::spawn(async move {
        let mut image = DecodedImage::new(
            PixelFormat::RgbA32,
            connection_result.desktop_size.width,
            connection_result.desktop_size.height,
        );
        let mut active_stage = ActiveStage::new(connection_result);
        let mut input_db = Database::new();

        let reason: Option<String> = loop {
            tokio::select! {
                pdu_res = framed.read_pdu() => {
                    let (action, payload) = match pdu_res {
                        Ok(pair) => pair,
                        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => {
                            break Some("connection closed by server".to_string());
                        }
                        Err(e) => break Some(e.to_string()),
                    };
                    let outputs = match active_stage.process(&mut image, action, &payload) {
                        Ok(o) => o,
                        Err(e) => break Some(e.to_string()),
                    };
                    match handle_stage_outputs(
                        outputs,
                        &mut framed,
                        &mut active_stage,
                        &mut image,
                        &on_frame,
                    ).await {
                        Ok(Some(stop_reason)) => break Some(stop_reason),
                        Ok(None) => {}
                        Err(e) => break Some(e),
                    }
                }
                maybe_input = input_rx.recv() => {
                    let Some(inp) = maybe_input else {
                        break None;
                    };
                    let ops = input_to_operations(&input_db, inp);
                    let events = input_db.apply(ops);
                    if events.is_empty() {
                        continue;
                    }
                    let outputs = match active_stage.process_fastpath_input(&mut image, &events) {
                        Ok(o) => o,
                        Err(e) => break Some(e.to_string()),
                    };
                    match handle_stage_outputs(
                        outputs,
                        &mut framed,
                        &mut active_stage,
                        &mut image,
                        &on_frame,
                    ).await {
                        Ok(Some(stop_reason)) => break Some(stop_reason),
                        Ok(None) => {}
                        Err(e) => break Some(e),
                    }
                }
            }
        };

        // Clean up session if it wasn't already removed by rdp_disconnect
        let removed = task_app.state::<RdpManager>().take(&task_conn_id);
        if let Some(session) = removed {
            if let Some(ssh_cid) = session.owned_ssh_conn_id {
                let _ = ssh::ssh_disconnect(task_app.clone(), ssh_cid).await;
            }
            let _ = task_app.emit(
                "rdp-closed",
                RdpClosedEvent {
                    conn_id: &task_conn_id,
                    reason,
                },
            );
        }
    });

    RdpSessionHandle {
        input_tx,
        view_only,
        session_task,
        owned_ssh_conn_id,
    }
}

// ---------- Tauri Commands ----------

async fn resolve_secret(
    profile_id: &Option<String>,
    host: &str,
    port: u16,
    username: &str,
    provided: Option<Zeroizing<String>>,
) -> (Option<Zeroizing<String>>, bool) {
    if let Some(s) = provided {
        return (Some(s), true);
    }
    let stored = ssh::stored_secret(profile_id, Protocol::Rdp, host, port, username).await;
    (stored, false)
}

struct ConnectOpts {
    host: String,
    port: u16,
    username: String,
    domain: Option<String>,
    width: u16,
    height: u16,
    password: Zeroizing<String>,
    typed_secret: bool,
    save_secret: bool,
    profile_id: Option<String>,
    view_only: bool,
    owned_ssh_conn_id: Option<String>,
}

async fn finish_connect<S>(
    app: &AppHandle,
    state: &RdpManager,
    stream: S,
    client_addr: SocketAddr,
    opts: ConnectOpts,
    on_frame: Channel<InvokeResponseBody>,
) -> CmdResult<RdpConnectResult>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let ConnectOpts {
        host,
        port,
        username,
        domain,
        width,
        height,
        password,
        typed_secret,
        save_secret,
        profile_id,
        view_only,
        owned_ssh_conn_id,
    } = opts;

    let config = build_config(username, (*password).clone(), domain, width, height);
    let pin = crate::tls::cert_pin(rdp_cert_pin_key(&host, port)).await;
    let previous = pin.clone().unwrap_or_default();

    // `ironrdp_tokio::connect_finalize` is not `Send` (it holds `&mut dyn AsyncNetworkClient`),
    // so the handshake runs on a blocking thread instead of inside this `Send` command future.
    let rt = tokio::runtime::Handle::current();
    let host_for_hs = host.clone();
    let handshake = tokio::task::spawn_blocking(move || {
        rt.block_on(tokio::time::timeout(
            HANDSHAKE_TIMEOUT,
            perform_rdp_handshake(stream, client_addr, &host_for_hs, pin, config),
        ))
    })
    .await;

    let failed = match handshake {
        Ok(Ok(Ok(RdpHandshakeOutcome::Connected {
            connection_result,
            framed,
        }))) => {
            if save_secret
                && typed_secret
                && let Some(pid) = profile_id
            {
                ssh::save_secret(Some(pid), Some(password)).await;
            }

            let actual_w = connection_result.desktop_size.width;
            let actual_h = connection_result.desktop_size.height;
            let conn_id = uuid::Uuid::new_v4().to_string();
            // Spawn under the lock: a session that ends at once must find its entry to clean up.
            let mut sessions = state.sessions.lock().unwrap();
            let handle = spawn_session(
                app.clone(),
                conn_id.clone(),
                *connection_result,
                *framed,
                view_only,
                owned_ssh_conn_id,
                on_frame,
            );
            sessions.insert(conn_id.clone(), handle);
            return Ok(RdpConnectResult::Connected {
                conn_id,
                width: actual_w,
                height: actual_h,
                name: host,
            });
        }
        Ok(Ok(Ok(RdpHandshakeOutcome::AuthFailed(message)))) => {
            Ok(RdpConnectResult::AuthFailed { message })
        }
        Ok(Ok(Ok(RdpHandshakeOutcome::CertUntrusted(cert)))) => {
            Ok(RdpConnectResult::CertUntrusted {
                host,
                port,
                fingerprint: cert.fingerprint,
                reason: cert.reason,
                previous,
            })
        }
        Ok(Ok(Err(e))) => Err(crate::err!("err.rdp.handshake", error = e)),
        Ok(Err(_)) => Err("err.rdp.timeout".into()),
        Err(e) => Err(crate::err!("err.rdp.handshake", error = e)),
    };
    if let Some(cid) = owned_ssh_conn_id {
        let _ = ssh::ssh_disconnect(app.clone(), cid).await;
    }
    failed
}

#[tauri::command]
pub async fn rdp_connect(
    app: AppHandle,
    state: State<'_, RdpManager>,
    ssh: State<'_, SshState>,
    mut req: RdpConnectRequest,
    on_frame: Channel<InvokeResponseBody>,
) -> CmdResult<RdpConnectResult> {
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
    let (width, height) = clamp_desktop_size(req.width, req.height);
    let profile_id = req.profile_id.take().filter(|s| !s.trim().is_empty());
    let jump_profile_id = req.jump_profile_id.take().filter(|s| !s.trim().is_empty());
    let provided_secret = req.secret.take().map(Zeroizing::new);
    let save_secret = req.save_secret;
    let view_only = req.view_only;

    let (secret, typed_secret) =
        resolve_secret(&profile_id, &host, port, &username, provided_secret).await;
    let Some(password) = secret else {
        return Ok(RdpConnectResult::NeedSecret);
    };

    let fallback_addr = SocketAddr::from(([127, 0, 0, 1], 0));

    let mut opts = ConnectOpts {
        host,
        port,
        username,
        domain,
        width,
        height,
        password,
        typed_secret,
        save_secret,
        profile_id,
        view_only,
        owned_ssh_conn_id: None,
    };
    if let Some(jump_id) = jump_profile_id {
        let (stream, ssh_conn_id) =
            ssh::open_direct_tcpip_via_jump(&app, &ssh, &jump_id, &opts.host, port).await?;
        opts.owned_ssh_conn_id = Some(ssh_conn_id);
        finish_connect(&app, &state, stream, fallback_addr, opts, on_frame).await
    } else {
        let tcp = match tokio::time::timeout(CONNECT_TIMEOUT, crate::net::connect(&opts.host, port))
            .await
        {
            Ok(Ok(s)) => s,
            Ok(Err(e)) => return Err(crate::err!("err.rdp.connect", error = e)),
            Err(_) => return Err("err.rdp.timeout".into()),
        };
        let _ = tcp.set_nodelay(true);
        let client_addr = tcp.local_addr().unwrap_or(fallback_addr);
        finish_connect(&app, &state, tcp, client_addr, opts, on_frame).await
    }
}

/// Pins the certificate the user chose to trust for an RDP host:port (replaces an older pin).
#[tauri::command]
pub async fn rdp_trust_cert(host: String, port: u16, fingerprint: String) -> CmdResult<()> {
    let host = host.trim();
    if host.is_empty() || !ssh::valid_host(host) {
        return Err("err.profile.host".into());
    }
    if port == 0 {
        return Err("err.common.port".into());
    }
    if !crate::tls::is_cert_fingerprint(&fingerprint) {
        return Err(crate::err!("err.ftp.certFingerprint"));
    }
    crate::tls::pin_cert(rdp_cert_pin_key(host, port), fingerprint).await
}

#[tauri::command]
pub async fn rdp_disconnect(
    app: AppHandle,
    state: State<'_, RdpManager>,
    conn_id: String,
) -> CmdResult<()> {
    if let Some(session) = state.take(&conn_id) {
        session.session_task.abort();
        if let Some(ssh_cid) = session.owned_ssh_conn_id {
            let _ = ssh::ssh_disconnect(app.clone(), ssh_cid).await;
        }
        let _ = app.emit(
            "rdp-closed",
            RdpClosedEvent {
                conn_id: &conn_id,
                reason: None,
            },
        );
    }
    Ok(())
}

/// Switches view-only for a running session; while it is on, pointer and key input is dropped here too.
#[tauri::command]
pub fn rdp_set_view_only(
    state: State<'_, RdpManager>,
    conn_id: String,
    view_only: bool,
) -> CmdResult<()> {
    state.set_view_only(&conn_id, view_only)
}

#[tauri::command]
pub fn rdp_pointer(
    state: State<'_, RdpManager>,
    conn_id: String,
    x: u16,
    y: u16,
    buttons: u8,
    wheel_delta: i16,
) -> CmdResult<()> {
    state.send_input(
        &conn_id,
        RdpInput::Pointer {
            x,
            y,
            buttons,
            wheel_delta,
        },
    )
}

#[tauri::command]
pub fn rdp_key(
    state: State<'_, RdpManager>,
    conn_id: String,
    scancode: u8,
    extended: bool,
    down: bool,
) -> CmdResult<()> {
    state.send_input(
        &conn_id,
        RdpInput::Key {
            scancode,
            extended,
            down,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vnc::{OP_RECT, OP_RESIZE};

    #[tokio::test]
    async fn view_only_drops_input() {
        let mgr = RdpManager::default();
        let (input_tx, mut rx) = mpsc::channel(8);
        mgr.sessions.lock().unwrap().insert(
            "r1".into(),
            RdpSessionHandle {
                input_tx,
                view_only: false,
                session_task: tokio::spawn(async {}),
                owned_ssh_conn_id: None,
            },
        );
        let key = RdpInput::Key {
            scancode: 0x1e,
            extended: false,
            down: true,
        };
        mgr.send_input("r1", key).unwrap();
        assert!(rx.try_recv().is_ok());

        mgr.set_view_only("r1", true).unwrap();
        mgr.send_input("r1", key).unwrap();
        mgr.send_input(
            "r1",
            RdpInput::Pointer {
                x: 1,
                y: 2,
                buttons: 1,
                wheel_delta: 0,
            },
        )
        .unwrap();
        assert!(rx.try_recv().is_err());

        mgr.set_view_only("r1", false).unwrap();
        mgr.send_input("r1", key).unwrap();
        assert!(rx.try_recv().is_ok());
        assert_eq!(
            mgr.set_view_only("missing", true),
            Err("err.rdp.notFound".to_string())
        );
    }

    #[test]
    fn dirty_rect_extraction_and_binary_frame_encoding() {
        // 4x3 RGBA framebuffer where each pixel encodes (x, y, x+y, 0)
        let fb_w = 4u16;
        let fb_h = 3u16;
        let mut fb = Vec::with_capacity(usize::from(fb_w) * usize::from(fb_h) * 4);
        for y in 0..fb_h {
            for x in 0..fb_w {
                fb.extend_from_slice(&[x as u8, y as u8, (x + y) as u8, 0]);
            }
        }

        // Extract 2x2 dirty rectangle at (1, 1)..=(2, 2)
        let region = InclusiveRectangle {
            left: 1,
            top: 1,
            right: 2,
            bottom: 2,
        };
        let frame = encode_dirty_rect_frame(&fb, fb_w, fb_h, &region).unwrap();
        assert_eq!(frame.len(), 9 + 2 * 2 * 4);
        assert_eq!(frame[0], OP_RECT);
        assert_eq!(u16::from_le_bytes([frame[1], frame[2]]), 1);
        assert_eq!(u16::from_le_bytes([frame[3], frame[4]]), 1);
        assert_eq!(u16::from_le_bytes([frame[5], frame[6]]), 2);
        assert_eq!(u16::from_le_bytes([frame[7], frame[8]]), 2);
        assert_eq!(
            &frame[9..],
            &[
                1, 1, 2, 0xFF, // (1, 1)
                2, 1, 3, 0xFF, // (2, 1)
                1, 2, 3, 0xFF, // (1, 2)
                2, 2, 4, 0xFF, // (2, 2)
            ]
        );

        // Out-of-bounds region returns None
        let oob = InclusiveRectangle {
            left: 4,
            top: 0,
            right: 5,
            bottom: 1,
        };
        assert!(encode_dirty_rect_frame(&fb, fb_w, fb_h, &oob).is_none());

        // op = 3: Resize frame
        let resize = encode_resize_frame(1920, 1080);
        assert_eq!(resize.len(), 5);
        assert_eq!(resize[0], OP_RESIZE);
        assert_eq!(u16::from_le_bytes([resize[1], resize[2]]), 1920);
        assert_eq!(u16::from_le_bytes([resize[3], resize[4]]), 1080);
    }

    #[test]
    fn request_result_json_shape_and_dimension_clamping() {
        // Dimension clamping & defaults
        assert_eq!(clamp_desktop_size(None, None), (1280, 720));
        assert_eq!(clamp_desktop_size(Some(100), Some(100)), (640, 480));
        assert_eq!(clamp_desktop_size(Some(9999), Some(9999)), (3840, 2160));
        assert_eq!(clamp_desktop_size(Some(1920), Some(1080)), (1920, 1080));

        // RdpConnectRequest camelCase deserialization
        let req: RdpConnectRequest = serde_json::from_value(serde_json::json!({
            "host": "win.example.com",
            "port": 3389,
            "username": "Administrator",
            "domain": "CORP",
            "width": 1600,
            "height": 900,
            "profileId": "11111111-1111-4111-8111-111111111111",
            "secret": "p@ss",
            "saveSecret": true,
            "jumpProfileId": "22222222-2222-4222-8222-222222222222",
            "viewOnly": true
        }))
        .unwrap();
        assert_eq!(req.host, "win.example.com");
        assert_eq!(req.port, 3389);
        assert_eq!(req.username, "Administrator");
        assert_eq!(req.domain.as_deref(), Some("CORP"));
        assert_eq!(req.width, Some(1600));
        assert_eq!(req.height, Some(900));
        assert_eq!(
            req.profile_id.as_deref(),
            Some("11111111-1111-4111-8111-111111111111")
        );
        assert_eq!(req.secret.as_deref(), Some("p@ss"));
        assert!(req.save_secret);
        assert_eq!(
            req.jump_profile_id.as_deref(),
            Some("22222222-2222-4222-8222-222222222222")
        );
        assert!(req.view_only);

        // Minimal request defaults
        let min: RdpConnectRequest = serde_json::from_value(serde_json::json!({
            "host": "192.0.2.5",
            "port": 3389,
            "username": "user"
        }))
        .unwrap();
        assert_eq!(min.domain, None);
        assert_eq!(min.width, None);
        assert_eq!(min.height, None);
        assert!(!min.save_secret);
        assert!(!min.view_only);

        // RdpConnectResult tagged camelCase serialization
        let connected = serde_json::to_value(RdpConnectResult::Connected {
            conn_id: "c1".into(),
            width: 1280,
            height: 720,
            name: "win.example.com".into(),
        })
        .unwrap();
        assert_eq!(
            connected,
            serde_json::json!({
                "status": "connected",
                "connId": "c1",
                "width": 1280,
                "height": 720,
                "name": "win.example.com"
            })
        );

        let need = serde_json::to_value(RdpConnectResult::NeedSecret).unwrap();
        assert_eq!(need, serde_json::json!({ "status": "needSecret" }));

        let failed = serde_json::to_value(RdpConnectResult::AuthFailed {
            message: "bad password".into(),
        })
        .unwrap();
        assert_eq!(
            failed,
            serde_json::json!({ "status": "authFailed", "message": "bad password" })
        );
    }

    #[test]
    fn tls_server_name_strips_ipv6_brackets() {
        assert_eq!(tls_server_name("win.example.com"), "win.example.com");
        assert_eq!(tls_server_name("192.0.2.10"), "192.0.2.10");
        assert_eq!(tls_server_name("[::1]"), "::1");
    }

    // Throwaway self-signed P-256 leaf certificate (CA:FALSE, like a Windows RDP one) for rdp.example.com
    // and its key, made for this test only.
    const TEST_CERT: &str = "-----BEGIN CERTIFICATE-----
MIIBujCCAWCgAwIBAgIUaWmNwVwLMWcv9KjrfJr88BiQVa8wCgYIKoZIzj0EAwIw
GjEYMBYGA1UEAwwPcmRwLmV4YW1wbGUuY29tMCAXDTI2MTIxMTExMjgwM1oYDzIx
MjYxMTE3MTEyODAzWjAaMRgwFgYDVQQDDA9yZHAuZXhhbXBsZS5jb20wWTATBgcq
hkjOPQIBBggqhkjOPQMBBwNCAARaPSKcwu2nf9kVaewS2PnWSQgzCZeTXBywRSAJ
1VDO3E9D1qJn6bBCWtk/yHaFYrcHvBAWAT0Ql8Pbw4iqkR7+o4GBMH8wHQYDVR0O
BBYEFLP0gPTYNbzNomrJQFMalRDYkXEYMB8GA1UdIwQYMBaAFLP0gPTYNbzNomrJ
QFMalRDYkXEYMBoGA1UdEQQTMBGCD3JkcC5leGFtcGxlLmNvbTAMBgNVHRMBAf8E
AjAAMBMGA1UdJQQMMAoGCCsGAQUFBwMBMAoGCCqGSM49BAMCA0gAMEUCIFzynlhQ
jZ930YGcZvQSar0oo9q3/9AJD4QN5biyPYoWAiEAjQgxCRzt6jmrTKG8DDeWmtel
cCa1u2TxQ+g8pxOXrs8=
-----END CERTIFICATE-----";
    const TEST_KEY: &str = "-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgrOJMzOW2cnr5DSr0
Vtc1dp/E6T6NPIYf1IREYMxMUY+hRANCAARaPSKcwu2nf9kVaewS2PnWSQgzCZeT
XBywRSAJ1VDO3E9D1qJn6bBCWtk/yHaFYrcHvBAWAT0Ql8Pbw4iqkR7+
-----END PRIVATE KEY-----";
    /// `openssl x509 -fingerprint -sha256` of TEST_CERT.
    const TEST_FP: &str = "4F:07:2A:42:FB:E9:19:27:6E:CD:41:48:13:2D:86:9A:7C:19:96:42:2F:2F:FA:ED:3D:6E:81:F9:6C:D8:28:93";
    /// The uncompressed EC point in TEST_CERT's subjectPublicKeyInfo.
    const TEST_PUBLIC_KEY: &str = "045a3d229cc2eda77fd91569ec12d8f9d64908330997935c1cb0452009d550cedc4f43d6a267e9b0425ad93fc8768562b707bc1016013d1097c3dbc388aa911efe";

    /// Runs the client TLS upgrade against an in-memory TLS server (any byte stream, like the SSH tunnel).
    async fn upgrade_with_pin(pin: Option<&str>) -> Result<Result<Vec<u8>, RejectedCert>, String> {
        use rustls::pki_types::pem::PemObject;
        use rustls::pki_types::{CertificateDer, PrivateKeyDer};
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let config = rustls::ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(
                vec![CertificateDer::from_pem_slice(TEST_CERT.as_bytes()).unwrap()],
                PrivateKeyDer::from_pem_slice(TEST_KEY.as_bytes()).unwrap(),
            )
            .unwrap();
        let (client, server) = tokio::io::duplex(16 * 1024);
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
        let server = tokio::spawn(async move { acceptor.accept(server).await.map(|_tls| ()) });
        let result = tls_upgrade(client, "rdp.example.com", pin.map(String::from))
            .await
            .map(|r| r.map(|(_tls, key)| key));
        let _ = server.await;
        result
    }

    #[tokio::test]
    async fn tls_upgrade_accepts_only_the_pinned_certificate_and_returns_its_public_key() {
        // No pin: a self-signed certificate is refused and reported for the trust prompt.
        let refused = upgrade_with_pin(None).await.unwrap().unwrap_err();
        assert_eq!(
            refused,
            RejectedCert {
                fingerprint: TEST_FP.into(),
                reason: "unknownCa"
            }
        );

        // Pinned: the handshake completes and yields the subjectPublicKey CredSSP needs.
        let key = upgrade_with_pin(Some(TEST_FP)).await.unwrap().unwrap();
        let hex: String = key.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex, TEST_PUBLIC_KEY);

        // A different pin (the certificate changed): refused again with the new fingerprint.
        let other = ["AB"; 32].join(":");
        let refused = upgrade_with_pin(Some(&other)).await.unwrap().unwrap_err();
        assert_eq!(refused.fingerprint, TEST_FP);
    }

    #[test]
    fn rdp_cert_pins_do_not_collide_with_ftps_pins() {
        assert_eq!(
            rdp_cert_pin_key("RDP.Example.com", 3389),
            "rdp:rdp.example.com:3389"
        );
        assert_eq!(rdp_cert_pin_key("::1", 3389), "rdp:[::1]:3389");
        assert_ne!(
            rdp_cert_pin_key("192.0.2.10", 990),
            crate::tls::cert_pin_key("192.0.2.10", 990)
        );
        assert!(server_public_key(b"not a certificate").is_err());
    }

    #[test]
    fn untrusted_certificate_result_json_shape() {
        let v = serde_json::to_value(RdpConnectResult::CertUntrusted {
            host: "rdp.example.com".into(),
            port: 3389,
            fingerprint: "NEW".into(),
            reason: "expired",
            previous: "OLD".into(),
        })
        .unwrap();
        assert_eq!(
            v,
            serde_json::json!({"status": "certUntrusted", "host": "rdp.example.com", "port": 3389,
                "fingerprint": "NEW", "reason": "expired", "previous": "OLD"})
        );
    }
}
