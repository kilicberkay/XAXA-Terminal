//! Pure-Rust RDP (`ironrdp 0.19`) client with optional in-memory SSH Jump Host tunneling.
use std::collections::HashMap;
use std::io;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::{Arc, Mutex as StdMutex};
use std::task::{Context, Poll};
use std::time::Duration;

use base64::Engine as _;
use ironrdp::cliprdr::backend::CliprdrBackend;
use ironrdp::cliprdr::pdu::{
    ClipboardFormat, ClipboardFormatId, ClipboardGeneralCapabilityFlags, FileContentsRequest,
    FileContentsResponse, FormatDataRequest, FormatDataResponse, LockDataId,
    OwnedFormatDataResponse,
};
use ironrdp::cliprdr::{CliprdrClient, CliprdrSvcMessages};
use ironrdp::connector::connection_activation::{
    ConnectionActivationFactory, ConnectionActivationState,
};
use ironrdp::connector::sspi::generator::NetworkRequest;
use ironrdp::connector::{
    self, AudioPlaybackMode, BitmapConfig, ClientConnector, ConnectionOutcome, ConnectionResult,
    ConnectorErrorKind, Credentials, DesktopSize, Sequence as _, ServerName,
};
use ironrdp::core::{WriteBuf, impl_as_any};
use ironrdp::displaycontrol::client::DisplayControlClient;
use ironrdp::displaycontrol::pdu::{
    DeviceScaleFactor, DisplayControlMonitorLayout, DisplayControlPdu, MonitorLayoutEntry,
    MonitorOrientation,
};
use ironrdp::dvc::{DrdynvcClient, encode_dvc_messages};
use ironrdp::graphics::image_processing::PixelFormat;
use ironrdp::graphics::pointer::DecodedPointer;
use ironrdp::input::{
    Database, MouseButton, MousePosition, Operation, Scancode, WheelRotations, synchronize_event,
};
use ironrdp::pdu::Action;
use ironrdp::pdu::gcc::{ConnectionType, KeyboardType, RdpVersion};
use ironrdp::pdu::geometry::{InclusiveRectangle, Rectangle as _};
use ironrdp::pdu::input::fast_path::{FastPathInputEvent, KeyboardFlags};
use ironrdp::pdu::mcs::decode_send_data_indication;
use ironrdp::pdu::rdp::capability_sets::{
    MajorPlatformType, RailSupportLevel, client_codecs_capabilities,
};
use ironrdp::pdu::rdp::client_info::{PerformanceFlags, TimezoneInfo};
use ironrdp::pdu::rdp::headers::ShareDataPdu;
use ironrdp::pdu::rdp::suppress_output::SuppressOutputPdu;
use ironrdp::session::image::DecodedImage;
use ironrdp::session::{ActiveStage, ActiveStageBuilder, ActiveStageOutput};
use ironrdp::svc::{ChannelFlags, SvcProcessorMessages};
use ironrdp_tokio::{FramedWrite as _, TokioFramed};
use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt as _, ReadBuf};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio_rustls::client::TlsStream;
use zeroize::{Zeroize, Zeroizing};

use crate::desktop_ws::{DesktopWsEndpoint, DesktopWsServer};
use crate::net::CONNECT_TIMEOUT;
use crate::profiles::Protocol;
use crate::rdp_audio::{AudioChunk, XaxaRdpsndSvc};
use crate::ssh::{self, SshState};
use crate::tls::RejectedCert;
use crate::types::CmdResult;
use crate::vnc::{RECT_HEADER_LEN, encode_resize_frame, new_rect_frame, set_opaque};

pub(crate) const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(20);
pub(crate) const INPUT_QUEUE_CAP: usize = 256;
const CF_UNICODETEXT: ClipboardFormatId = ClipboardFormatId(13);

pub(crate) const OP_AUDIO: u8 = 4;

const DEFAULT_WIDTH: u16 = 1280;
const DEFAULT_HEIGHT: u16 = 720;
const MIN_WIDTH: u16 = 200;
const MAX_WIDTH: u16 = 8192;
const MIN_HEIGHT: u16 = 200;
const MAX_HEIGHT: u16 = 8192;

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
    /// The jump host's SSH connection the user already signed in to; the session owns it once it runs.
    #[serde(default)]
    pub jump_conn_id: Option<String>,
    #[serde(default)]
    pub view_only: bool,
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
    pub shared_folder: Option<String>,
    #[serde(default)]
    pub keyboard_layout: Option<u32>,
    #[serde(default)]
    pub enable_server_pointer: Option<bool>,
    /// FreeRDP 3 engine: decode H.264 into YUV planes for the WebGL renderer (off: FreeRDP composes RGB).
    #[serde(default)]
    pub gpu_video: Option<bool>,
    /// "auto" (NLA or TLS, the server picks), "nla" or "tls"; anything else is "auto".
    #[serde(default)]
    pub security: Option<String>,
    /// Accept the weak TLS old servers (Windows 7 / Server 2008) offer.
    #[serde(default)]
    pub legacy_tls: Option<bool>,
    /// FreeRDP 3 engine: RD Gateway "host[:port]" (port 443 by default).
    #[serde(default)]
    pub gateway: Option<String>,
    #[serde(default)]
    pub printers: Option<bool>,
    #[serde(default)]
    pub smartcards: Option<bool>,
    /// Admin (console) session.
    #[serde(default)]
    pub admin_session: Option<bool>,
    /// Program started instead of the desktop (alternate shell).
    #[serde(default)]
    pub start_program: Option<String>,
    #[serde(default)]
    pub load_balance_info: Option<String>,
    /// FreeRDP 3 engine: monitor layout sent at connect (TS_UD_CS_MONITOR); Display Control still applies it later.
    #[serde(default)]
    pub monitors: Option<Vec<RdpMonitorInput>>,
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
pub(crate) struct RdpClosedEvent<'a> {
    pub(crate) conn_id: &'a str,
    pub(crate) reason: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct RdpMonitorsClosedEvent<'a> {
    conn_id: &'a str,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RdpCapabilitiesEvent<'a> {
    pub(crate) conn_id: &'a str,
    pub(crate) display_control: bool,
    pub(crate) clipboard: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RdpClipboardEvent<'a> {
    pub(crate) conn_id: &'a str,
    pub(crate) text: String,
    /// Asked for before the tab was left: the only text a background tab may still take over.
    pub(crate) late: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RdpCursorEvent<'a> {
    pub(crate) conn_id: &'a str,
    pub(crate) kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) width: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) height: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) hotspot_x: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) hotspot_y: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) rgba_base64: Option<String>,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RdpMonitorInput {
    pub left: i32,
    pub top: i32,
    pub width: u32,
    pub height: u32,
    pub is_primary: bool,
    #[serde(default)]
    pub scale_factor: Option<u32>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MonitorInfo {
    pub index: usize,
    pub name: String,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
    pub is_primary: bool,
}

#[derive(Debug)]
pub(crate) enum RdpInput {
    Pointer {
        x: u16,
        y: u16,
        buttons: u8,
        wheel_delta: i16,
        wheel_x: i16,
    },
    Key {
        scancode: u8,
        extended: bool,
        down: bool,
    },
    UnicodeKey {
        ch: char,
        down: bool,
    },
    TypeText(Zeroizing<String>),
    Fence(tokio::sync::oneshot::Sender<()>),
    SyncLocks {
        scroll_lock: bool,
        num_lock: bool,
        caps_lock: bool,
    },
    ReleaseAll,
}

type RecordReply = tokio::sync::oneshot::Sender<CmdResult<()>>;

pub(crate) enum RdpControl {
    Resize {
        width: u32,
        height: u32,
        scale_factor: Option<u32>,
    },
    SetMonitors(Vec<RdpMonitorInput>),
    ClipboardSend(String),
    ClipboardSyncIfChanged(String),
    SetClipboard {
        enabled: bool,
        /// The tab was left: text already asked for may still arrive for a moment.
        leaving: bool,
    },
    SetAudioMuted(bool),
    /// Only the FreeRDP 3 engine reads it (not built on Windows).
    #[cfg_attr(windows, allow(dead_code))]
    SetOutputVisible(bool),
    StartRecord {
        path: String,
        reply: RecordReply,
    },
    StopRecord(RecordReply),
    RepaintFull {
        mirror_id: Option<String>,
    },
}

pub(crate) const CLIPBOARD_LIMIT: usize = 8 * 1024 * 1024;

enum ClipEvent {
    Ready,
    RequestFormatList,
    RemoteCopy { text: bool },
    FormatDataRequest(FormatDataRequest),
    FormatDataResponse { is_error: bool, data: Vec<u8> },
}

#[derive(Debug)]
struct XaxaCliprdrBackend {
    tx: mpsc::Sender<ClipEvent>,
}

impl XaxaCliprdrBackend {
    fn new(tx: mpsc::Sender<ClipEvent>) -> Self {
        Self { tx }
    }
}

impl_as_any!(XaxaCliprdrBackend);

impl CliprdrBackend for XaxaCliprdrBackend {
    fn temporary_directory(&self) -> &str {
        ""
    }

    fn client_capabilities(&self) -> ClipboardGeneralCapabilityFlags {
        ClipboardGeneralCapabilityFlags::empty()
    }

    fn on_ready(&mut self) {
        let _ = self.tx.try_send(ClipEvent::Ready);
    }

    fn on_request_format_list(&mut self) {
        let _ = self.tx.try_send(ClipEvent::RequestFormatList);
    }

    fn on_process_negotiated_capabilities(
        &mut self,
        _capabilities: ClipboardGeneralCapabilityFlags,
    ) {
    }

    fn on_remote_copy(&mut self, available_formats: &[ClipboardFormat]) {
        let text = available_formats.iter().any(|f| f.id == CF_UNICODETEXT);
        let _ = self.tx.try_send(ClipEvent::RemoteCopy { text });
    }

    fn on_format_data_request(&mut self, request: FormatDataRequest) {
        let _ = self.tx.try_send(ClipEvent::FormatDataRequest(request));
    }

    fn on_format_data_response(&mut self, response: FormatDataResponse<'_>) {
        if let Ok(slot) = self.tx.try_reserve() {
            let is_error = response.is_error() || response.data().len() > CLIPBOARD_LIMIT * 2;
            slot.send(ClipEvent::FormatDataResponse {
                is_error,
                data: if is_error {
                    Vec::new()
                } else {
                    response.data().to_vec()
                },
            });
        }
    }

    fn on_file_contents_request(&mut self, _request: FileContentsRequest) {}

    fn on_file_contents_response(&mut self, _response: FileContentsResponse<'_>) {}

    fn on_lock(&mut self, _data_id: LockDataId) {}

    fn on_unlock(&mut self, _data_id: LockDataId) {}
}

#[derive(Hash, Eq, PartialEq)]
pub(crate) enum HeldInput {
    Pointer,
    Scan(u8, bool),
    Unicode(char),
}

pub(crate) fn queue_error<T>(err: mpsc::error::TrySendError<T>, closed: &str) -> String {
    match err {
        mpsc::error::TrySendError::Full(_) => "err.desktop.busy".into(),
        mpsc::error::TrySendError::Closed(_) => closed.into(),
    }
}

// Reserve room for the release when a press is accepted. Tasks waiting later could break the order.
pub(crate) fn send_paired<T, K: Eq + std::hash::Hash>(
    tx: &mpsc::Sender<T>,
    held: &mut HashMap<K, mpsc::OwnedPermit<T>>,
    action: Option<(K, bool)>,
    input: T,
    closed: &str,
) -> CmdResult<()> {
    if tx.is_closed() {
        return Err(closed.into());
    }
    if let Some((key, false)) = &action
        && let Some(slot) = held.remove(key)
    {
        slot.send(input);
        return Ok(());
    }
    let slot = tx.try_reserve().map_err(|e| queue_error(e, closed))?;
    if let Some((key, true)) = action
        && let std::collections::hash_map::Entry::Vacant(entry) = held.entry(key)
    {
        entry.insert(
            tx.clone()
                .try_reserve_owned()
                .map_err(|e| queue_error(e, closed))?,
        );
    }
    slot.send(input);
    Ok(())
}

pub(crate) struct RdpSessionHandle {
    pub(crate) releases: HashMap<HeldInput, mpsc::OwnedPermit<RdpInput>>,
    pub(crate) redirects_devices: bool,
    pub(crate) input_tx: mpsc::Sender<RdpInput>,
    pub(crate) control_tx: mpsc::Sender<RdpControl>,
    pub(crate) on_frame: Arc<StdMutex<Channel<InvokeResponseBody>>>,
    pub(crate) ws_tx: crate::desktop_ws::StreamRoute,
    pub(crate) ws_server: Arc<StdMutex<Option<DesktopWsServer>>>,
    pub(crate) mirrors: MirrorMap,
    pub(crate) view_only: bool,
    pub(crate) clipboard: bool,
    /// The local clipboard has an image that was copied in this session.
    pub(crate) server_image: bool,
    pub(crate) session_task: JoinHandle<()>,
    pub(crate) owned_ssh_conn_id: Option<String>,
    /// `rdp_cert_pin_key` of the host the session connected to: a stored password is typed only into its own host.
    pub(crate) target: String,
}

#[derive(Default)]
pub struct RdpManager {
    pub(crate) sessions: StdMutex<HashMap<String, RdpSessionHandle>>,
    /// Recordings of sessions that ended while recording: the next `rdp_record_stop` gets their result.
    ended_recordings: StdMutex<HashMap<String, oneshot::Receiver<CmdResult<()>>>>,
}

/// Aborts a session task, waits until its future (and any buffered image/FreeRDP handles) is dropped,
/// then trims the heap off the async runtime. `drop_all` and `rdp_disconnect` need this too because
/// aborting skips the cleanup at the end of the task body.
fn trim_after_abort(task: JoinHandle<()>) {
    task.abort();
    tauri::async_runtime::spawn(async move {
        let _ = task.await;
        let _ = tokio::task::spawn_blocking(crate::trim_heap).await;
    });
}

impl RdpManager {
    /// Closes the video of a session that ended while recording and keeps the result for `rdp_record_stop`.
    pub(crate) fn finish_recording(&self, conn_id: &str, recorder: RdpRecorder) {
        let (reply, result) = oneshot::channel();
        self.ended_recordings
            .lock()
            .unwrap()
            .insert(conn_id.to_string(), result);
        RdpRecorder::finish(Some(recorder), reply);
    }

    /// Stops sending frames to the mirrors of a destroyed window and releases what is held down:
    /// key-ups still waiting in the window's page were lost with it.
    pub(crate) fn drop_window_mirrors(&self, label: &str) {
        for (conn_id, s) in self.sessions.lock().unwrap().iter_mut() {
            if label.starts_with(&monitor_window_prefix(conn_id)) && !s.releases.is_empty() {
                s.releases.clear();
                let _ = s.input_tx.try_send(RdpInput::ReleaseAll);
            }
            s.mirrors
                .lock()
                .unwrap()
                .retain(|_, sink| sink.window.as_deref() != Some(label));
        }
    }

    /// Nothing goes in or out while the vault is locked; the window asks for the picture again after unlocking.
    fn lock_session(&self, conn_id: &str) {
        let _ = self.send_input(conn_id, RdpInput::ReleaseAll);
        let _ = self.send_control(
            conn_id,
            RdpControl::SetClipboard {
                enabled: false,
                leaving: false,
            },
        );
        let _ = self.send_control(conn_id, RdpControl::SetOutputVisible(false));
    }

    pub(crate) fn lock_desktops(app: &AppHandle) {
        let captures: Vec<_> = CAPTURE_FILES.lock().unwrap().keys().cloned().collect();
        tauri::async_runtime::spawn(close_captures(captures, CAPTURE_LOCK_GRACE));
        let Some(mgr) = app.try_state::<RdpManager>() else {
            return;
        };
        let ids: Vec<_> = mgr.sessions.lock().unwrap().keys().cloned().collect();
        for id in ids {
            mgr.lock_session(&id);
            close_monitor_windows_for(app, &id);
        }
    }

    pub fn drop_all<R: tauri::Runtime>(app: &AppHandle<R>) {
        if let Some(mgr) = app.try_state::<RdpManager>() {
            let drained: Vec<(String, RdpSessionHandle)> =
                mgr.sessions.lock().unwrap().drain().collect();
            for (conn_id, s) in drained {
                if let Some(srv) = s.ws_server.lock().unwrap().take() {
                    srv.stop();
                }
                *s.ws_tx.lock().unwrap() = None;
                trim_after_abort(s.session_task);
                close_monitor_windows_for(app, &conn_id);
            }
        }
    }

    pub(crate) fn take(&self, conn_id: &str) -> Option<RdpSessionHandle> {
        self.sessions.lock().unwrap().remove(conn_id)
    }

    /// Whether session `conn_id` is connected to host:port.
    fn connected_to(&self, conn_id: &str, host: &str, port: u16) -> bool {
        self.sessions
            .lock()
            .unwrap()
            .get(conn_id)
            .is_some_and(|s| s.target == rdp_cert_pin_key(host, port))
    }

    fn send_input(&self, conn_id: &str, input: RdpInput) -> CmdResult<()> {
        let mut map = self.sessions.lock().unwrap();
        let s = map.get_mut(conn_id).ok_or("err.rdp.notFound")?;
        let key = match input {
            RdpInput::ReleaseAll => {
                s.releases.clear();
                None
            }
            _ if s.view_only => return Ok(()),
            RdpInput::TypeText(text) => {
                // Without room for all parts, do not send even the start of the text.
                let count = text
                    .chars()
                    .take(INPUT_QUEUE_CAP * 128 + 1)
                    .count()
                    .div_ceil(128);
                if count > INPUT_QUEUE_CAP {
                    return Err("err.rdp.typingLimit".into());
                }
                let slots = s
                    .input_tx
                    .try_reserve_many(count)
                    .map_err(|e| queue_error(e, "err.rdp.closed"))?;
                let mut chars = text.chars();
                for slot in slots {
                    slot.send(RdpInput::TypeText(Zeroizing::new(
                        chars.by_ref().take(128).collect(),
                    )));
                }
                return Ok(());
            }
            RdpInput::Key {
                scancode, extended, ..
            } => Some(HeldInput::Scan(scancode, extended)),
            RdpInput::UnicodeKey { ch, .. } => Some(HeldInput::Unicode(ch)),
            RdpInput::Pointer { .. } => Some(HeldInput::Pointer),
            _ => None,
        };
        let action = key.map(|k| (k, !is_release(&input)));
        send_paired(
            &s.input_tx,
            &mut s.releases,
            action,
            input,
            "err.rdp.closed",
        )
    }

    fn send_control(&self, conn_id: &str, ctrl: RdpControl) -> CmdResult<()> {
        let mut map = self.sessions.lock().unwrap();
        let s = map.get_mut(conn_id).ok_or("err.rdp.notFound")?;
        let slot = s
            .control_tx
            .try_reserve()
            .map_err(|e| queue_error(e, "err.rdp.closed"))?;
        let ctrl = match ctrl {
            RdpControl::ClipboardSend(_) | RdpControl::ClipboardSyncIfChanged(_) if s.view_only => {
                return Err("err.rdp.viewOnly".into());
            }
            RdpControl::ClipboardSend(text) => RdpControl::ClipboardSend(clipboard_text(&text)?),
            RdpControl::ClipboardSyncIfChanged(text) => {
                RdpControl::ClipboardSyncIfChanged(clipboard_text(&text)?)
            }
            RdpControl::SetClipboard { enabled, leaving } => {
                s.clipboard = enabled;
                RdpControl::SetClipboard {
                    enabled: enabled && !s.view_only,
                    leaving: leaving && !s.view_only,
                }
            }
            _ => ctrl,
        };
        slot.send(ctrl);
        Ok(())
    }

    /// Whether what is on the local clipboard cannot be pasted in the session. `other`: it is not text.
    /// shortcut: an image copied here right after one from the server is not told apart, compare the images if that matters.
    fn unpastable(&self, conn_id: &str, other: bool) -> bool {
        let mut map = self.sessions.lock().unwrap();
        let Some(s) = map.get_mut(conn_id) else {
            return other;
        };
        s.server_image &= other;
        other && !s.server_image
    }

    fn set_view_only(&self, conn_id: &str, view_only: bool) -> CmdResult<()> {
        let mut map = self.sessions.lock().unwrap();
        let s = map.get_mut(conn_id).ok_or("err.rdp.notFound")?;
        if view_only && s.redirects_devices {
            return Err("desktop.redirectReconnect".into());
        }
        if s.view_only != view_only {
            if view_only && !s.releases.is_empty() {
                s.releases.clear();
                s.input_tx
                    .try_send(RdpInput::ReleaseAll)
                    .map_err(|e| queue_error(e, "err.rdp.closed"))?;
            }
            s.control_tx
                .try_send(RdpControl::SetClipboard {
                    enabled: s.clipboard && !view_only,
                    leaving: false,
                })
                .map_err(|e| queue_error(e, "err.rdp.closed"))?;
            s.view_only = view_only;
        }
        Ok(())
    }
}

fn monitor_window_prefix(conn_id: &str) -> String {
    let sanitized: String = conn_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(8)
        .collect();
    format!("rdp-mon-{sanitized}-")
}

pub(crate) fn close_monitor_windows_for<R: tauri::Runtime>(
    app: &AppHandle<R>,
    conn_id: &str,
) -> bool {
    let prefix = monitor_window_prefix(conn_id);
    let mut closed_any = false;
    for (label, win) in app.webview_windows() {
        if label.starts_with(&prefix) {
            let _ = win.destroy();
            closed_any = true;
        }
    }
    if closed_any {
        let _ = app.emit("rdp-monitors-closed", RdpMonitorsClosedEvent { conn_id });
    }
    closed_any
}

// ---------- Clipboard UTF-16LE, Monitor Layout, Quality Presets & WoL Helpers ----------

/// CF_UNICODETEXT has CRLF line ends.
pub(crate) fn to_crlf(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\n', "\r\n")
}

/// Local text in the form both engines send, remember and compare.
fn clipboard_text(text: &str) -> CmdResult<String> {
    let text = to_crlf(text);
    if text.len() > CLIPBOARD_LIMIT {
        return Err("err.rdp.clipboardLimit".into());
    }
    Ok(text)
}

/// Remote clipboard text for the local clipboard: only Windows keeps CRLF.
pub(crate) fn local_line_ends(text: String) -> String {
    if cfg!(windows) {
        text
    } else {
        text.replace("\r\n", "\n")
    }
}

pub(crate) fn encode_utf16le_nul(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity((text.len() + 1) * 2);
    for unit in text.encode_utf16() {
        out.extend_from_slice(&unit.to_le_bytes());
    }
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

pub(crate) fn decode_utf16le_nul(bytes: &[u8]) -> String {
    let mut units = Vec::with_capacity(bytes.len() / 2);
    for chunk in bytes.as_chunks::<2>().0 {
        let u = u16::from_le_bytes(*chunk);
        if u == 0 {
            break;
        }
        units.push(u);
    }
    String::from_utf16_lossy(&units)
}

/// FreeRDP 3 only options of a connect request, validated. View-only sessions redirect no devices.
fn freerdp_extras(
    req: &mut RdpConnectRequest,
    jump: bool,
    view_only: bool,
) -> CmdResult<FreeRdpExtras> {
    let gateway = match optional_text(req.gateway.take(), 260, true)? {
        Some(gw) => Some(
            parse_gateway(&gw)
                .map(|(h, p)| (h.to_string(), p))
                .ok_or("err.profile.host")?,
        ),
        None => None,
    };
    if gateway.is_some() && jump {
        return Err("err.rdp.gatewayJump".into());
    }
    Ok(FreeRdpExtras {
        gateway,
        printers: req.printers.unwrap_or(false) && !view_only,
        smartcards: req.smartcards.unwrap_or(false) && !view_only,
        admin_session: req.admin_session.unwrap_or(false),
        start_program: optional_text(req.start_program.take(), 512, false)?,
        load_balance_info: optional_text(req.load_balance_info.take(), 512, false)?,
        monitors: connect_monitors(req.monitors.take()),
    })
}

/// A layout the bridge cannot send would fail the whole connect: start single-monitor instead.
fn connect_monitors(monitors: Option<Vec<RdpMonitorInput>>) -> Vec<RdpMonitorInput> {
    monitors
        .filter(|m| m.len() >= 2 && build_monitor_layout(m).is_ok())
        .unwrap_or_default()
}

pub(crate) fn build_monitor_layout(
    monitors: &[RdpMonitorInput],
) -> Result<DisplayControlMonitorLayout, String> {
    if monitors.is_empty() {
        return Err("at least one monitor is required".to_string());
    }
    if monitors.len() > 16
        || monitors
            .iter()
            .any(|m| !(200..=8192).contains(&m.width) || !(200..=8192).contains(&m.height))
    {
        return Err("err.rdp.monitorLayout".into());
    }
    let primary_idx = monitors.iter().position(|m| m.is_primary).unwrap_or(0);
    let origin_x = monitors[primary_idx].left;
    let origin_y = monitors[primary_idx].top;

    let mut entries = Vec::with_capacity(monitors.len());
    for (idx, m) in monitors.iter().enumerate() {
        let (w, h) = MonitorLayoutEntry::adjust_display_size(m.width, m.height);
        let orientation = if w >= h {
            MonitorOrientation::Landscape
        } else {
            MonitorOrientation::Portrait
        };
        let mut entry = if idx == primary_idx {
            MonitorLayoutEntry::new_primary(w, h).map_err(|e| e.to_string())?
        } else {
            let rel_left = m
                .left
                .checked_sub(origin_x)
                .ok_or("err.rdp.monitorLayout")?;
            let rel_top = m.top.checked_sub(origin_y).ok_or("err.rdp.monitorLayout")?;
            MonitorLayoutEntry::new_secondary(w, h)
                .map_err(|e| e.to_string())?
                .with_position(rel_left, rel_top)
                .map_err(|e| e.to_string())?
        }
        .with_orientation(orientation);

        if let Some(sf) = m.scale_factor
            && (100..=500).contains(&sf)
        {
            entry = entry
                .with_desktop_scale_factor(sf)
                .map_err(|e| e.to_string())?
                .with_device_scale_factor(DeviceScaleFactor::Scale100Percent);
        }
        entries.push(entry);
    }

    DisplayControlMonitorLayout::new(&entries).map_err(|e| e.to_string())
}

pub(crate) fn build_span_monitor_layout(
    monitors: &[RdpMonitorInput],
) -> Result<DisplayControlMonitorLayout, String> {
    if monitors.is_empty() {
        return Err("at least one monitor is required".to_string());
    }
    let mut min_x = i64::MAX;
    let mut min_y = i64::MAX;
    let mut max_x = i64::MIN;
    let mut max_y = i64::MIN;
    for m in monitors {
        let left = i64::from(m.left);
        let top = i64::from(m.top);
        let right = left.saturating_add(i64::from(m.width));
        let bottom = top.saturating_add(i64::from(m.height));
        min_x = min_x.min(left);
        min_y = min_y.min(top);
        max_x = max_x.max(right);
        max_y = max_y.max(bottom);
    }
    if max_x - min_x > 8192 || max_y - min_y > 8192 {
        return Err("err.rdp.monitorLayout".into());
    }
    let total_w = (max_x - min_x).clamp(200, i64::from(u32::MAX)) as u32;
    let total_h = (max_y - min_y).clamp(200, i64::from(u32::MAX)) as u32;
    let (adj_w, adj_h) = MonitorLayoutEntry::adjust_display_size(total_w, total_h);
    let primary_idx = monitors.iter().position(|m| m.is_primary).unwrap_or(0);
    let primary_scale_factor = monitors[primary_idx]
        .scale_factor
        .filter(|sf| (100..=500).contains(sf));
    DisplayControlMonitorLayout::new_single_primary_monitor(
        adj_w,
        adj_h,
        primary_scale_factor,
        None,
    )
    .map_err(|e| e.to_string())
}

pub(crate) fn quality_preset_config(quality: Option<&str>) -> (u32, bool, PerformanceFlags) {
    match quality {
        Some("lan") => (
            32,
            false,
            PerformanceFlags::ENABLE_FONT_SMOOTHING | PerformanceFlags::ENABLE_DESKTOP_COMPOSITION,
        ),
        Some("low") => (
            16,
            true,
            PerformanceFlags::DISABLE_WALLPAPER
                | PerformanceFlags::DISABLE_FULLWINDOWDRAG
                | PerformanceFlags::DISABLE_MENUANIMATIONS
                | PerformanceFlags::DISABLE_THEMING
                | PerformanceFlags::DISABLE_CURSOR_SHADOW,
        ),
        _ => (
            32,
            true,
            PerformanceFlags::ENABLE_FONT_SMOOTHING | PerformanceFlags::ENABLE_DESKTOP_COMPOSITION,
        ),
    }
}

pub(crate) fn parse_wol_mac(mac: &str) -> Result<[u8; 6], String> {
    let trimmed = mac.trim();
    let sep = if trimmed.contains(':') {
        ':'
    } else if trimmed.contains('-') {
        '-'
    } else {
        return Err("err.wol.invalidMac".to_string());
    };
    let parts: Vec<&str> = trimmed.split(sep).collect();
    if parts.len() != 6 {
        return Err("err.wol.invalidMac".to_string());
    }
    let mut out = [0u8; 6];
    for (i, part) in parts.iter().enumerate() {
        if part.len() != 2 {
            return Err("err.wol.invalidMac".to_string());
        }
        out[i] = u8::from_str_radix(part, 16).map_err(|_| "err.wol.invalidMac".to_string())?;
    }
    Ok(out)
}

pub(crate) fn build_wol_magic_packet(mac: &[u8; 6]) -> [u8; 102] {
    let mut packet = [0u8; 102];
    packet[..6].fill(0xFF);
    for chunk in packet[6..].as_chunks_mut::<6>().0 {
        chunk.copy_from_slice(mac);
    }
    packet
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
/// The changed pixels: `region`, the box around all of `changed`, or the parts alone when they fill less than half of it
/// (a clock in one corner and a cursor in the other).
fn encode_changes(
    fb_data: &[u8],
    fb_width: u16,
    fb_height: u16,
    region: &InclusiveRectangle,
    changed: &[InclusiveRectangle],
) -> Option<Vec<u8>> {
    const MAX_PARTS: usize = 64;
    let area = |r: &InclusiveRectangle| usize::from(r.width()) * usize::from(r.height());
    let apart = (2..=MAX_PARTS).contains(&changed.len())
        && changed.iter().map(area).sum::<usize>() * 2 < area(region)
        && changed
            .iter()
            .skip(1)
            .fold(changed[0].clone(), |a, b| a.union(b))
            == *region;
    if !apart {
        return encode_dirty_rect_frame(fb_data, fb_width, fb_height, region);
    }
    let mut batch = vec![5, changed.len() as u8, 0];
    for part in changed {
        let frame = encode_dirty_rect_frame(fb_data, fb_width, fb_height, part)?;
        batch.extend_from_slice(&frame[1..]);
    }
    Some(batch)
}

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

/// Encodes a raw PCM audio chunk into the binary `on_frame` channel format:
/// `[OP_AUDIO (4u8), channels: u8, bits_per_sample: u8, 0u8, sample_rate: u32le, ...pcm]`.
pub(crate) fn encode_audio_frame(
    sample_rate: u32,
    channels: u8,
    bits_per_sample: u8,
    pcm: &[u8],
) -> Vec<u8> {
    let mut frame = Vec::with_capacity(8 + pcm.len());
    frame.push(OP_AUDIO);
    frame.push(channels);
    frame.push(bits_per_sample);
    frame.push(0u8);
    frame.extend_from_slice(&sample_rate.to_le_bytes());
    frame.extend_from_slice(pcm);
    frame
}

// ---------- IronRDP Configuration & Input Translation ----------

struct BuildConfigOpts<'a> {
    username: String,
    password: String,
    domain: Option<String>,
    width: u16,
    height: u16,
    scale_factor: Option<u32>,
    quality: Option<&'a str>,
    audio: Option<bool>,
    keyboard_layout: Option<u32>,
    enable_server_pointer: Option<bool>,
    security: Option<&'a str>,
}

/// RD Gateway "host[:port]" as (host, port); port 443 by default. None when the value is not valid.
/// An IPv6 literal without a port is taken as the host (several colons).
pub(crate) fn parse_gateway(gateway: &str) -> Option<(&str, u16)> {
    let gateway = gateway.trim();
    let parse_port = |p: &str| p.parse().ok().filter(|p: &u16| *p != 0);
    let (host, port) = if let Some(rest) = gateway.strip_prefix('[') {
        // "[v6]" or "[v6]:port"
        match rest.split_once(']')? {
            (host, "") => (host, 443),
            (host, port) => (host, parse_port(port.strip_prefix(':')?)?),
        }
    } else {
        match gateway.split_once(':') {
            Some((host, port)) if !port.contains(':') => (host, parse_port(port)?),
            _ => (gateway, 443),
        }
    };
    (gateway.chars().count() <= 260 && ssh::valid_host(host)).then_some((host, port))
}

/// Optional profile text (gateway account, start program, load balance info): trimmed, empty is None,
/// at most `max` characters, no control characters. `no_comma`: it goes into xfreerdp's comma-separated /gateway.
pub(crate) fn optional_text(
    value: Option<String>,
    max: usize,
    no_comma: bool,
) -> CmdResult<Option<String>> {
    let value = value
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(String::from);
    if value.as_deref().is_some_and(|v| {
        v.chars().count() > max || v.chars().any(|c| c.is_control() || (no_comma && c == ','))
    }) {
        return Err("err.profile.host".into());
    }
    Ok(value)
}

/// Security protocols to offer as (TLS, NLA). Plain RDP security is never offered.
pub(crate) fn security_protocols(security: Option<&str>) -> (bool, bool) {
    match security.map(str::trim) {
        Some("nla") => (false, true),
        Some("tls") => (true, false),
        _ => (true, true),
    }
}

// A `Config` literal must name every field, including the deprecated `enable_audio_playback`.
#[allow(deprecated)]
fn build_config(opts: BuildConfigOpts<'_>) -> connector::Config {
    // The default list: RemoteFX.
    let codecs = client_codecs_capabilities(&[])
        .unwrap_or_else(|_| ironrdp::pdu::rdp::capability_sets::BitmapCodecs(Vec::new()));
    let (color_depth, lossy_compression, performance_flags) = quality_preset_config(opts.quality);
    let desktop_scale_factor = opts.scale_factor.unwrap_or(100).clamp(100, 500);
    let enable_server_pointer = opts.enable_server_pointer.unwrap_or(true);
    let (enable_tls, enable_credssp) = security_protocols(opts.security);
    let audio_playback_mode = if opts.audio.unwrap_or(true) {
        AudioPlaybackMode::Client
    } else {
        AudioPlaybackMode::Disabled
    };

    connector::Config {
        desktop_size: DesktopSize {
            width: opts.width,
            height: opts.height,
        },
        monitor_layout: None,
        desktop_scale_factor,
        desktop_physical_size: None,
        desktop_orientation: None,
        device_scale_factor: None,
        monitor_extended_layout: None,
        relative_mouse_input: false,
        enable_tls,
        enable_credssp,
        enable_standard_rdp_security: false,
        credentials: Credentials::UsernamePassword {
            username: opts.username,
            password: opts.password,
        },
        domain: opts.domain,
        client_build: 0,
        client_name: "xaxa-terminal".to_owned(),
        keyboard_type: KeyboardType::IBM_ENHANCED,
        keyboard_subtype: 0,
        keyboard_functional_keys_count: 12,
        keyboard_layout: opts.keyboard_layout.unwrap_or(0),
        connection_type: ConnectionType::Lan,
        ime_file_name: String::new(),
        bitmap: Some(BitmapConfig {
            lossy_compression,
            color_depth,
            codecs,
            drawing_orders: false,
        }),
        dig_product_id: String::new(),
        client_dir: "C:\\Windows\\System32\\mstscax.dll".to_owned(),
        alternate_shell: String::new(),
        work_dir: String::new(),
        remote_application_mode: false,
        rail_support_level: RailSupportLevel::empty(),
        #[cfg(windows)]
        platform: MajorPlatformType::WINDOWS,
        #[cfg(target_os = "macos")]
        platform: MajorPlatformType::MACINTOSH,
        #[cfg(not(any(windows, target_os = "macos")))]
        platform: MajorPlatformType::UNIX,
        hardware_id: None,
        request_data: None,
        autologon: true,
        enable_audio_playback: audio_playback_mode == AudioPlaybackMode::Client,
        enable_audio_capture: false,
        redirect_multiple_audio_devices: false,
        audio_playback_mode: Some(audio_playback_mode),
        performance_flags,
        license_cache: None,
        timezone_info: TimezoneInfo::default(),
        dynamic_time_zone: None,
        compression_type: None,
        enable_server_pointer,
        pointer_software_rendering: false,
        multitransport_flags: None,
        support_dyn_vc_gfx_protocol: false,
        rdp_version: RdpVersion::V5_PLUS,
    }
}

fn tls_server_name(host: &str) -> &str {
    host.strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host)
}

/// Vault key of a pinned RDP certificate: the FTPS key with an `rdp:` prefix, so an RDP and an FTPS server
/// on the same host:port never share a pin.
pub(crate) fn rdp_cert_pin_key(host: &str, port: u16) -> String {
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

fn is_release(input: &RdpInput) -> bool {
    matches!(
        input,
        RdpInput::Key { down: false, .. }
            | RdpInput::UnicodeKey { down: false, .. }
            | RdpInput::Pointer { buttons: 0, .. }
            | RdpInput::ReleaseAll
    )
}

/// Auto-repeat of a key that is already down, as a plain key-down event. The input database would
/// send release + press instead, and a released Alt closes the remote Alt+Tab switcher.
fn key_repeat_event(db: &Database, input: &RdpInput) -> Option<FastPathInputEvent> {
    let RdpInput::Key {
        scancode,
        extended,
        down: true,
    } = *input
    else {
        return None;
    };
    if !db.is_key_pressed(Scancode::from_u8(extended, scancode)) {
        return None;
    }
    let flags = if extended {
        KeyboardFlags::EXTENDED
    } else {
        KeyboardFlags::empty()
    };
    Some(FastPathInputEvent::KeyboardEvent(flags, scancode))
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
            wheel_x,
        } => {
            let mut ops = Vec::with_capacity(8);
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
            if wheel_x != 0 {
                ops.push(Operation::WheelRotations(WheelRotations {
                    is_vertical: false,
                    rotation_units: wheel_x,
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
        RdpInput::UnicodeKey { ch, down } => {
            if down {
                vec![Operation::UnicodeKeyPressed(ch)]
            } else {
                vec![Operation::UnicodeKeyReleased(ch)]
            }
        }
        RdpInput::TypeText(text) => {
            let mut ops = Vec::with_capacity(text.len() * 2);
            for ch in text.chars() {
                match ch {
                    '\r' => {}
                    '\n' => {
                        let enter = Scancode::from_u8(false, 0x1C);
                        ops.push(Operation::KeyPressed(enter));
                        ops.push(Operation::KeyReleased(enter));
                    }
                    '\t' => {
                        let tab = Scancode::from_u8(false, 0x0F);
                        ops.push(Operation::KeyPressed(tab));
                        ops.push(Operation::KeyReleased(tab));
                    }
                    c => {
                        ops.push(Operation::UnicodeKeyPressed(c));
                        ops.push(Operation::UnicodeKeyReleased(c));
                    }
                }
            }
            ops
        }
        RdpInput::SyncLocks { .. } | RdpInput::ReleaseAll | RdpInput::Fence(_) => Vec::new(),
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
        err.kind(),
        ConnectorErrorKind::AccessDenied | ConnectorErrorKind::Credssp(_)
    )
}

fn caps_max_num_monitors(caps: &ironrdp::displaycontrol::pdu::DisplayControlCapabilities) -> u32 {
    let mut buf = WriteBuf::new();
    if ironrdp::core::encode_buf(caps, &mut buf).is_ok() && buf.filled().len() >= 4 {
        u32::from_le_bytes([
            buf.filled()[0],
            buf.filled()[1],
            buf.filled()[2],
            buf.filled()[3],
        ])
    } else {
        1
    }
}

/// The server picks the size and the framebuffer is allocated from it.
fn check_desktop_size(width: u16, height: u16) -> Result<(), String> {
    if u32::from(width) * u32::from(height) > 8192 * 8192 {
        return Err(format!("desktop size {width}x{height} is too large"));
    }
    Ok(())
}

/// No Kerberos KDC access: a CredSSP step that needs the network fails.
struct NoNetworkClient;

impl ironrdp_tokio::NetworkClient for NoNetworkClient {
    async fn send(&mut self, _: &NetworkRequest) -> connector::ConnectorResult<Vec<u8>> {
        Err(connector::general_err!("resolve without network client"))
    }
}

#[allow(clippy::too_many_arguments)]
async fn perform_rdp_handshake<S>(
    stream: S,
    client_addr: SocketAddr,
    host: &str,
    pin: Option<String>,
    config: connector::Config,
    dc_ready_tx: mpsc::Sender<u32>,
    clip_tx: mpsc::Sender<ClipEvent>,
    audio_tx: mpsc::Sender<AudioChunk>,
) -> Result<RdpHandshakeOutcome<S>, String>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let mut framed = TokioFramed::new(SyncStream::new(stream));
    let drdynvc =
        DrdynvcClient::new().with_dynamic_channel(DisplayControlClient::new(move |caps| {
            let max_monitors = caps_max_num_monitors(&caps);
            let _ = dc_ready_tx.try_send(max_monitors);
            Ok(Vec::new())
        }));
    let enable_audio = config.audio_playback_mode() == AudioPlaybackMode::Client;
    let mut connector = ClientConnector::new(config, client_addr)
        .with_static_channel(drdynvc)
        .with_static_channel(CliprdrClient::new(Box::new(XaxaCliprdrBackend::new(
            clip_tx,
        ))));
    if enable_audio {
        connector = connector.with_static_channel(XaxaRdpsndSvc::new(audio_tx));
    }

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
        connector,
        &mut upgraded_framed,
        &mut NoNetworkClient,
        ServerName::new(tls_host),
        server_public_key,
        None,
    )
    .await
    .and_then(ConnectionOutcome::into_connected)
    {
        Ok(connection_result) => {
            let size = &connection_result.desktop_size;
            check_desktop_size(size.width, size.height)?;
            Ok(RdpHandshakeOutcome::Connected {
                connection_result: Box::new(connection_result),
                framed: Box::new(upgraded_framed),
            })
        }
        Err(e) if is_auth_error(&e) => Ok(RdpHandshakeOutcome::AuthFailed(e.to_string())),
        Err(e) => Err(e.to_string()),
    }
}

/// The server certificate for a client that does its own TLS (native FreeRDP): the X.224 negotiation and TLS
/// upgrade of `perform_rdp_handshake` with the same trust model, then the connection is dropped before any
/// credential is sent. `Ok(Ok(fingerprint))`: trusted (system roots or `pin`); `Ok(Err(_))`: refused.
pub(crate) async fn probe_server_cert<S>(
    stream: S,
    host: &str,
    username: &str,
    security: Option<&str>,
    pin: Option<String>,
) -> Result<Result<String, RejectedCert>, String>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let config = build_config(BuildConfigOpts {
        username: username.to_owned(),
        password: String::new(),
        domain: None,
        width: 1024,
        height: 768,
        scale_factor: None,
        quality: None,
        audio: Some(false),
        keyboard_layout: None,
        enable_server_pointer: None,
        security,
    });
    let probe = async {
        let mut framed = TokioFramed::new(SyncStream::new(stream));
        let mut connector = ClientConnector::new(config, SocketAddr::from(([127, 0, 0, 1], 0)));
        ironrdp_tokio::connect_begin(&mut framed, &mut connector)
            .await
            .map_err(|e| e.to_string())?;
        let stream = framed.into_inner_no_leftover();
        Ok(
            match tls_upgrade(stream, tls_server_name(host), pin).await? {
                Ok((tls, _)) => Ok(crate::tls::cert_fingerprint(
                    tls.get_ref()
                        .1
                        .peer_certificates()
                        .and_then(|c| c.first())
                        .ok_or("peer certificate is missing")?,
                )),
                Err(cert) => Err(cert),
            },
        )
    };
    tokio::time::timeout(HANDSHAKE_TIMEOUT, probe)
        .await
        .map_err(|_| "err.rdp.timeout".to_string())?
}

/// Why the app's own check (`probe_server_cert`) refuses the certificate another client refused. That client has its
/// own list of trusted issuers, so the check may also find nothing wrong.
#[cfg_attr(windows, allow(dead_code))]
pub(crate) fn probed_reason(
    probed: CmdResult<Result<Result<String, RejectedCert>, String>>,
    fingerprint: &str,
) -> &'static str {
    match probed {
        Ok(Ok(Err(cert))) if cert.fingerprint == fingerprint => cert.reason,
        _ => "invalid",
    }
}

pub(crate) fn send_primary_frame(
    ws_tx: &crate::desktop_ws::StreamRoute,
    on_frame: &Arc<StdMutex<Channel<InvokeResponseBody>>>,
    frame: Vec<u8>,
) -> bool {
    if !crate::vault::desktop_visible() {
        return true;
    }
    let frame = {
        let mut active = ws_tx.lock().unwrap();
        if let Some(tx) = active.as_ref() {
            match tx.try_send(frame) {
                Ok(()) => return true,
                Err(frame) => {
                    // The client is gone: frames go over IPC and the server repaints the full screen.
                    *active = None;
                    frame
                }
            }
        } else {
            frame
        }
    };
    on_frame
        .lock()
        .unwrap()
        .send(InvokeResponseBody::Raw(frame))
        .is_ok()
}

/// Area of the remote desktop a monitor window shows.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
pub(crate) struct FrameRegion {
    pub(crate) x: u32,
    pub(crate) y: u32,
    pub(crate) w: u32,
    pub(crate) h: u32,
}

impl FrameRegion {
    pub(crate) fn whole(width: u16, height: u16) -> Self {
        Self {
            x: 0,
            y: 0,
            w: width.into(),
            h: height.into(),
        }
    }

    /// Whether a frame of one rectangle lies inside: it needs no cropping.
    fn holds(&self, frame: &[u8]) -> bool {
        let rect = || {
            let (x, y) = (le16(frame, 1)?, le16(frame, 3)?);
            Some((x, y, x + le16(frame, 5)?, y + le16(frame, 7)?))
        };
        matches!(frame.first(), Some(1 | 6 | 7))
            && rect().is_some_and(|(x, y, right, bottom)| {
                x >= self.x
                    && y >= self.y
                    && right <= self.x.saturating_add(self.w)
                    && bottom <= self.y.saturating_add(self.h)
            })
    }

    pub(crate) fn clipped(self, width: u16, height: u16) -> Option<InclusiveRectangle> {
        let right = self.x.saturating_add(self.w).min(u32::from(width));
        let bottom = self.y.saturating_add(self.h).min(u32::from(height));
        if right <= self.x || bottom <= self.y {
            return None;
        }
        Some(InclusiveRectangle {
            left: self.x as u16,
            top: self.y as u16,
            right: (right - 1) as u16,
            bottom: (bottom - 1) as u16,
        })
    }

    fn frame(self, frame: &[u8]) -> Option<Vec<u8>> {
        let &op = frame.first()?;
        if !matches!(op, 1 | 5 | 6 | 7) || frame.len() < RECT_HEADER_LEN {
            return frame_hits_region(frame, &self).then(|| frame.to_vec());
        }
        let (count, mut data) = if op == 5 {
            (le16(frame, 1)?, &frame[3..])
        } else {
            (1, &frame[1..])
        };
        let mut result = if op == 5 { vec![5, 0, 0] } else { vec![op] };
        let mut kept = 0u16;
        for _ in 0..count {
            let x = le16(data, 0)?;
            let y = le16(data, 2)?;
            let w = le16(data, 4)?;
            let h = le16(data, 6)?;
            let yuv = matches!(op, 6 | 7);
            let step = if op == 6 { 2 } else { 1 };
            if w % step != 0 || h % step != 0 {
                return None;
            }
            let area = (w as usize).checked_mul(h as usize)?;
            let bytes = match op {
                6 => area.checked_add(area / 2)?,
                7 => area.checked_mul(3)?,
                _ => area.checked_mul(4)?,
            };
            let (pixels, rest) = data.get(8..)?.split_at_checked(bytes)?;
            data = rest;
            if !self.hits(x, y, w, h) {
                continue;
            }
            // 4:2:0 chroma samples cover 2×2 pixels. Align the crop outwards.
            let left = self.x.saturating_sub(x) / step * step;
            let top = self.y.saturating_sub(y) / step * step;
            let right = (self.x.saturating_add(self.w) - x).min(w).div_ceil(step) * step;
            let bottom = (self.y.saturating_add(self.h) - y).min(h).div_ceil(step) * step;
            for v in [x + left, y + top, right - left, bottom - top] {
                result.extend_from_slice(&u16::try_from(v).ok()?.to_le_bytes());
            }
            kept += 1;
            if (right - left, bottom - top) == (w, h) {
                result.extend_from_slice(pixels);
                continue;
            }
            let mut offset = 0;
            for plane in 0..if yuv { 3 } else { 1 } {
                let div = if plane == 0 { 1 } else { step };
                let bpp = if yuv { 1 } else { 4 };
                let stride = (w / div) as usize * bpp;
                let start = (left / div) as usize * bpp;
                let end = (right / div) as usize * bpp;
                result.reserve((end - start) * ((bottom - top) / div) as usize);
                for row in top / div..bottom / div {
                    let base = offset + row as usize * stride;
                    result.extend_from_slice(&pixels[base + start..base + end]);
                }
                offset += stride * (h / div) as usize;
            }
        }
        if op == 5 {
            result[1..3].copy_from_slice(&kept.to_le_bytes());
        }
        (kept != 0 && data.is_empty()).then_some(result)
    }

    fn hits(&self, x: u32, y: u32, w: u32, h: u32) -> bool {
        self.w > 0
            && self.h > 0
            && w > 0
            && h > 0
            && x < self.x.saturating_add(self.w)
            && self.x < x.saturating_add(w)
            && y < self.y.saturating_add(self.h)
            && self.y < y.saturating_add(h)
    }
}

pub(crate) struct MirrorSink {
    pub(crate) ch: Channel<InvokeResponseBody>,
    /// `None`: the window gets every frame.
    pub(crate) region: Option<FrameRegion>,
    /// Label of the window that shows it: a closed window cannot unregister its mirror itself.
    pub(crate) window: Option<String>,
    backlog: crate::desktop_ws::Backlog,
}

impl MirrorSink {
    pub(crate) fn new(
        ch: Channel<InvokeResponseBody>,
        region: Option<FrameRegion>,
        window: Option<String>,
    ) -> Self {
        let (w, h) = region.map_or((3840, 2160), |r| (r.w.min(16384), r.h.min(16384)));
        Self {
            ch,
            region,
            window,
            backlog: crate::desktop_ws::Backlog::new(w, h),
        }
    }

    /// Sends the frame, or drops it if the window is too far behind.
    pub(crate) fn send(&mut self, frame: Vec<u8>) {
        if self.backlog.admit(&frame) {
            let _ = self.ch.send(InvokeResponseBody::Raw(frame));
        }
    }
}

/// The windows that show a part of the desktop.
#[derive(Default)]
pub(crate) struct Mirrors {
    windows: HashMap<String, MirrorSink>,
    /// The part the main view shows while the other monitors have windows of their own; `None`: all of it.
    pub(crate) main: Option<FrameRegion>,
}

impl std::ops::Deref for Mirrors {
    type Target = HashMap<String, MirrorSink>;
    fn deref(&self) -> &Self::Target {
        &self.windows
    }
}

impl std::ops::DerefMut for Mirrors {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.windows
    }
}

pub(crate) type MirrorMap = Arc<StdMutex<Mirrors>>;

fn le16(frame: &[u8], at: usize) -> Option<u32> {
    frame
        .get(at..at + 2)
        .map(|b| u32::from(u16::from_le_bytes([b[0], b[1]])))
}

/// Whether a binary frame changes pixels inside `region`. Frames without pixels
/// (resize, audio, unknown) always pass; a copy passes when its destination is inside,
/// and the window asks for a repaint itself when the source lies outside.
pub(crate) fn frame_hits_region(frame: &[u8], region: &FrameRegion) -> bool {
    let rect = |at: usize| -> Option<(u32, u32, u32, u32)> {
        Some((
            le16(frame, at)?,
            le16(frame, at + 2)?,
            le16(frame, at + 4)?,
            le16(frame, at + 6)?,
        ))
    };
    match frame.first() {
        Some(1 | 2 | 6 | 7) => rect(1).is_none_or(|(x, y, w, h)| region.hits(x, y, w, h)),
        Some(5) => {
            let Some(count) = le16(frame, 1) else {
                return true;
            };
            let mut at = 3usize;
            for _ in 0..count {
                let Some((x, y, w, h)) = rect(at) else {
                    return true;
                };
                if region.hits(x, y, w, h) {
                    return true;
                }
                at += 8 + (w as usize) * (h as usize) * 4;
            }
            false
        }
        _ => true,
    }
}

pub(crate) fn broadcast_frame(
    ws_tx: &crate::desktop_ws::StreamRoute,
    on_frame: &Arc<StdMutex<Channel<InvokeResponseBody>>>,
    mirrors: &MirrorMap,
    frame: Vec<u8>,
) -> bool {
    if !crate::vault::desktop_visible() {
        return true;
    }
    // Each window only gets the frames that touch its region: no needless copies or GPU uploads.
    let main = {
        let mut mirrors = mirrors.lock().unwrap();
        for sink in mirrors.values_mut() {
            if let Some(packet) = sink
                .region
                .map_or_else(|| Some(frame.clone()), |r| r.frame(&frame))
            {
                sink.send(packet);
            }
        }
        mirrors.main
    };
    match main {
        Some(region) if !region.holds(&frame) => match region.frame(&frame) {
            Some(part) => send_primary_frame(ws_tx, on_frame, part),
            None => true,
        },
        _ => send_primary_frame(ws_tx, on_frame, frame),
    }
}

fn repaint_primary(
    ws_tx: &crate::desktop_ws::StreamRoute,
    on_frame: &Arc<StdMutex<Channel<InvokeResponseBody>>>,
    main: Option<FrameRegion>,
    image: &DecodedImage,
) {
    let w = image.width();
    let h = image.height();
    let _ = send_primary_frame(ws_tx, on_frame, encode_resize_frame(w, h));
    if let Some(rect) = main.unwrap_or(FrameRegion::whole(w, h)).clipped(w, h)
        && let Some(frame) = encode_dirty_rect_frame(image.data(), w, h, &rect)
    {
        let _ = send_primary_frame(ws_tx, on_frame, frame);
    }
}

fn repaint_channel(sink: &mut MirrorSink, image: &DecodedImage) {
    let w = image.width();
    let h = image.height();
    sink.send(encode_resize_frame(w, h));
    let region = sink.region.unwrap_or(FrameRegion::whole(w, h));
    if let Some(rect) = region.clipped(w, h)
        && let Some(frame) = encode_dirty_rect_frame(image.data(), w, h, &rect)
    {
        sink.send(frame);
    }
}

enum PendingCursor {
    Default,
    Hidden,
    Bitmap(Arc<DecodedPointer>),
}

fn emit_cursor_event(app: &AppHandle, conn_id: &str, cursor: PendingCursor) {
    let evt = match cursor {
        PendingCursor::Default => RdpCursorEvent {
            conn_id,
            kind: "default",
            width: None,
            height: None,
            hotspot_x: None,
            hotspot_y: None,
            rgba_base64: None,
        },
        PendingCursor::Hidden => RdpCursorEvent {
            conn_id,
            kind: "hidden",
            width: None,
            height: None,
            hotspot_x: None,
            hotspot_y: None,
            rgba_base64: None,
        },
        PendingCursor::Bitmap(ptr) => RdpCursorEvent {
            conn_id,
            kind: "bitmap",
            width: Some(ptr.width),
            height: Some(ptr.height),
            hotspot_x: Some(ptr.hotspot_x),
            hotspot_y: Some(ptr.hotspot_y),
            rgba_base64: Some(base64::engine::general_purpose::STANDARD.encode(&ptr.bitmap_data)),
        },
    };
    let _ = app.emit("rdp-cursor", evt);
}

/// The message for a session someone ended on purpose (MS-RDPBCGR 2.2.5.1.1 errorInfo codes). The app does not
/// reconnect after these: it would sign in again after a sign-out, or throw out the other device in turns.
pub(crate) fn deliberate_end(error_info: u32) -> Option<&'static str> {
    match error_info {
        // Logoff by user, disconnect by user
        0x0C | 0x0B => Some("err.rdp.endedSignOut"),
        // Disconnected or logged off by an administrator
        0x01 | 0x02 => Some("err.rdp.endedAdmin"),
        // Idle and session time limits
        0x03 | 0x04 => Some("err.rdp.endedTimeLimit"),
        0x05 => Some("err.rdp.endedOther"),
        _ => None,
    }
}

/// IronRDP only passes the description of the errorInfo code on.
fn deliberate_end_text(description: &str) -> Option<&'static str> {
    use ironrdp::pdu::rdp::server_error_info::{ErrorInfo, ProtocolIndependentCode as Code};
    [
        Code::RpcInitiatedDisconnect,
        Code::RpcInitiatedLogoff,
        Code::IdleTimeout,
        Code::LogonTimeout,
        Code::DisconnectedByOtherconnection,
        Code::RpcInitiatedDisconnectByuser,
        Code::LogoffByUser,
    ]
    .into_iter()
    .find(|code| ErrorInfo::ProtocolIndependentCode(*code).description() == description)
    .and_then(|code| deliberate_end(code as u32))
}

/// [MS-RDPBCGR] 2.2.11.3.1: a client whose window is hidden asks the server for no display updates.
fn suppress_output(visible: bool, width: u16, height: u16) -> ShareDataPdu {
    ShareDataPdu::SuppressOutput(SuppressOutputPdu {
        desktop_rect: visible.then(|| InclusiveRectangle {
            left: 0,
            top: 0,
            right: width.saturating_sub(1),
            bottom: height.saturating_sub(1),
        }),
    })
}

/// The text both clipboards last had in common.
#[derive(Default)]
pub(crate) struct SyncedText {
    text: Option<String>,
    /// `text` from before the sync was paused (tab switch): the server cannot fetch it.
    paused: Option<String>,
    /// Sent by the user while the sync is paused: the server gets it once.
    once: Option<String>,
}

impl SyncedText {
    pub(crate) fn set(&mut self, text: Option<String>) {
        *self = Self {
            text,
            ..Self::default()
        };
    }

    /// Text the user sends. While the sync is paused it is announced again afterwards.
    fn send(&mut self, text: String, synced: bool) {
        self.set(None);
        if synced {
            self.text = Some(text);
        } else {
            self.once = Some(text);
        }
    }

    /// The text for a server that asks for it.
    fn fetch(&mut self) -> Option<String> {
        self.text.clone().or_else(|| self.once.take())
    }

    /// Whether the server is told about the text when its clipboard channel opens.
    fn announced_on_open(&self, synced: bool) -> bool {
        (synced && self.text.is_some()) || self.once.is_some()
    }

    pub(crate) fn pause(&mut self) {
        if let Some(text) = self.text.take() {
            self.paused = Some(text);
        }
    }

    /// Whether `text` has to be announced. Announcing the same text again after a tab switch would replace
    /// what was copied on the server in the meantime.
    pub(crate) fn differs(&mut self, text: &str) -> bool {
        if self.text.is_none() && self.paused.as_deref() == Some(text) {
            self.text = self.paused.take();
        }
        self.text.as_deref() != Some(text)
    }
}

/// How long after a tab switch the answer to an open clipboard request is still taken over.
pub(crate) const LATE_CLIPBOARD: std::time::Duration = std::time::Duration::from_secs(2);

/// Whether text from the server may go to the local clipboard: never while the vault is locked, and with the sync off
/// only in the time after the tab was left. This uses that time up.
pub(crate) fn may_take_text(
    unlocked: bool,
    enabled: bool,
    late_until: &mut Option<std::time::Instant>,
    now: std::time::Instant,
) -> bool {
    let late = late_until.take().is_some_and(|until| now < until);
    unlocked && (enabled || late)
}

/// Text copied on the server while the tab that may write it to the local clipboard comes and goes.
#[derive(Default)]
struct RemoteText {
    /// Requests the server has not answered yet.
    open: u32,
    /// The newest text was not taken over: it is asked for when the user is back and copied nothing here meanwhile.
    missed: bool,
    /// The tab was left with a request open: its answer is still taken over until then, once.
    late_until: Option<std::time::Instant>,
}

impl RemoteText {
    /// Something was copied on the server; true: ask for its text now.
    fn copied(&mut self, text: bool, enabled: bool) -> bool {
        // An open request would now be answered with something copied after the tab was left.
        self.late_until = None;
        self.missed = text && !enabled;
        self.ask(text && enabled)
    }

    fn ask(&mut self, now: bool) -> bool {
        self.open += u32::from(now);
        now
    }

    /// The sync goes off. `was_on`: only leaving the tab itself starts the time, not a later switch between other tabs.
    fn pause(&mut self, was_on: bool, leaving: bool, now: std::time::Instant) {
        if was_on || !leaving {
            self.late_until = (leaving && self.open > 0).then(|| now + LATE_CLIPBOARD);
        }
    }

    /// An answer arrived; whether it may be taken over.
    fn answered(&mut self, enabled: bool, unlocked: bool, now: std::time::Instant) -> bool {
        self.open = self.open.saturating_sub(1);
        // Of several late answers only the last one is the newest text.
        let take = (enabled || self.open == 0)
            && may_take_text(unlocked, enabled, &mut self.late_until, now);
        if !take || !enabled {
            self.missed = !take;
        }
        take
    }
}

fn active_stage(connected: ConnectionResult) -> (ActiveStage, ConnectionActivationFactory) {
    let stage = ActiveStageBuilder {
        static_channels: connected.static_channels,
        user_channel_id: connected.user_channel_id,
        io_channel_id: connected.io_channel_id,
        message_channel_id: connected.message_channel_id,
        share_id: connected.share_id,
        compression_type: connected.compression_type,
        enable_server_pointer: connected.enable_server_pointer,
        pointer_software_rendering: connected.pointer_software_rendering,
    }
    .build();
    (stage, connected.activation_factory)
}

/// The server set the session up again (a new desktop size). `true` if the size changed: the image is a new one.
async fn reactivate<S>(
    framed: &mut TokioFramed<S>,
    active_stage: &mut ActiveStage,
    factory: &ConnectionActivationFactory,
    image: &mut DecodedImage,
    guard: &mut crate::rdp_guard::ServerGuard,
) -> Result<bool, String>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + Sync + 'static,
{
    let mut cas = factory.create();
    let mut buf = WriteBuf::new();
    let deadline = tokio::time::Instant::now() + HANDSHAKE_TIMEOUT;
    loop {
        let step = async {
            let Some(hint) = cas.next_pdu_hint() else {
                return ironrdp_tokio::single_sequence_step(framed, &mut cas, &mut buf)
                    .await
                    .map_err(|e| e.to_string());
            };
            let pdu = framed.read_by_hint(hint).await.map_err(|e| e.to_string())?;
            // Sound, clipboard and network messages go on meanwhile. The sequence only knows its own channel and
            // would end the session with a decode error.
            let other = decode_send_data_indication(&pdu)
                .is_ok_and(|ctx| ctx.channel_id != factory.io_channel_id());
            if other {
                guard.check((image.width(), image.height()), Action::X224, &pdu)?;
                let outputs = active_stage
                    .process(image, Action::X224, &pdu, framed.last_read_at())
                    .map_err(|e| e.to_string())?;
                for out in outputs {
                    if let ActiveStageOutput::ResponseFrame(frame) = out
                        && !frame.is_empty()
                    {
                        framed.write_all(&frame).await.map_err(|e| e.to_string())?;
                    }
                }
                return Ok(());
            }
            buf.clear();
            let written = cas
                .step(&pdu, framed.last_read_at(), &mut buf)
                .map_err(|e| e.to_string())?;
            if written.size().is_some() {
                framed
                    .write_all(buf.filled())
                    .await
                    .map_err(|e| e.to_string())?;
            }
            Ok(())
        };
        tokio::time::timeout_at(deadline, step)
            .await
            .map_err(|_| "err.rdp.timeout")??;
        let ConnectionActivationState::Finalized {
            desktop_size: DesktopSize { width, height },
            share_id,
            static_channel_chunk_size,
            enable_server_pointer,
            pointer_software_rendering,
            ..
        } = cas.connection_activation_state()
        else {
            continue;
        };
        if !active_stage.reactivate(
            factory.io_channel_id(),
            factory.user_channel_id(),
            share_id,
            enable_server_pointer,
            pointer_software_rendering,
            static_channel_chunk_size,
        ) {
            return Err("invalid static channel chunk size on reactivation".into());
        }
        if (width, height) == (image.width(), image.height()) {
            return Ok(false);
        }
        check_desktop_size(width, height)?;
        *image = DecodedImage::new(PixelFormat::RgbA32, width, height);
        return Ok(true);
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_stage_outputs<S>(
    outputs: Vec<ActiveStageOutput>,
    record_dirty: &mut bool,
    framed: &mut TokioFramed<S>,
    active_stage: &mut ActiveStage,
    activation_factory: &ConnectionActivationFactory,
    image: &mut DecodedImage,
    guard: &mut crate::rdp_guard::ServerGuard,
    ws_tx: &crate::desktop_ws::StreamRoute,
    on_frame: &Arc<StdMutex<Channel<InvokeResponseBody>>>,
    mirrors: &MirrorMap,
    app: &AppHandle,
    conn_id: &str,
) -> Result<Option<String>, String>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + Sync + 'static,
{
    let mut pending_cursor: Option<PendingCursor> = None;

    for out in outputs {
        match out {
            ActiveStageOutput::ResponseFrame(frame) => {
                if !frame.is_empty() {
                    framed.write_all(&frame).await.map_err(|e| e.to_string())?;
                }
            }
            ActiveStageOutput::GraphicsUpdate(region) => {
                *record_dirty = true;
                if let Some(frame) = encode_changes(
                    image.data(),
                    image.width(),
                    image.height(),
                    &region,
                    &guard.changed,
                ) && !broadcast_frame(ws_tx, on_frame, mirrors, frame)
                {
                    return Ok(Some("frame channel closed".to_string()));
                }
            }
            ActiveStageOutput::Terminate(reason) => {
                let reason = reason.description();
                return Ok(Some(
                    deliberate_end_text(&reason).map_or(reason, Into::into),
                ));
            }
            ActiveStageOutput::DeactivateAll => {
                *record_dirty = true;
                if reactivate(framed, active_stage, activation_factory, image, guard).await? {
                    let resize = encode_resize_frame(image.width(), image.height());
                    let _ = broadcast_frame(ws_tx, on_frame, mirrors, resize);
                }
            }
            ActiveStageOutput::PointerDefault => {
                pending_cursor = Some(PendingCursor::Default);
            }
            ActiveStageOutput::PointerHidden => {
                pending_cursor = Some(PendingCursor::Hidden);
            }
            ActiveStageOutput::PointerBitmap(ptr) => {
                pending_cursor = Some(PendingCursor::Bitmap(ptr));
            }
            ActiveStageOutput::PointerPosition { .. } => {}
            // Monitor layout, redirection, logon info and the like are not used.
            _ => {}
        }
    }

    if let Some(cursor) = pending_cursor {
        emit_cursor_event(app, conn_id, cursor);
    }

    Ok(None)
}

async fn send_cliprdr_messages<S>(
    active_stage: &mut ActiveStage,
    framed: &mut TokioFramed<S>,
    msgs: CliprdrSvcMessages<ironrdp::cliprdr::Client>,
) -> Result<(), String>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + Sync + 'static,
{
    let frame = active_stage
        .process_svc_processor_messages(msgs)
        .map_err(|e| e.to_string())?;
    if !frame.is_empty() {
        framed.write_all(&frame).await.map_err(|e| e.to_string())?;
    }
    Ok(())
}

async fn apply_display_control<S>(
    active_stage: &mut ActiveStage,
    framed: &mut TokioFramed<S>,
    cmd: RdpControl,
    max_num_monitors: u32,
) -> Result<(), String>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + Sync + 'static,
{
    match cmd {
        RdpControl::Resize {
            width,
            height,
            scale_factor,
        } => {
            let (w, h) = MonitorLayoutEntry::adjust_display_size(width, height);
            let sf = scale_factor.filter(|s| (100..=500).contains(s));
            if let Some(res) = active_stage.encode_resize(w, h, sf, None) {
                let frame = res.map_err(|e| e.to_string())?;
                if !frame.is_empty() {
                    framed.write_all(&frame).await.map_err(|e| e.to_string())?;
                }
            }
        }
        RdpControl::SetMonitors(monitors) => {
            // Prefer true multi-monitor layout whenever the server's DisplayControlCapabilities
            // allows it (max_num_monitors >= selected count); otherwise fall back to Span mode.
            let layout_res = if monitors.len() > 1 && max_num_monitors < monitors.len() as u32 {
                build_span_monitor_layout(&monitors)
            } else {
                build_monitor_layout(&monitors)
            };
            if let Ok(layout) = layout_res
                && let Some(channel_id) = active_stage
                    .get_dvc::<DisplayControlClient>()
                    .map(|dvc| dvc.channel_id())
            {
                let pdu: DisplayControlPdu = layout.into();
                if let Ok(svc_msgs) =
                    encode_dvc_messages(channel_id, vec![Box::new(pdu)], ChannelFlags::empty())
                {
                    let frame = active_stage
                        .process_svc_processor_messages(SvcProcessorMessages::<DrdynvcClient>::new(
                            svc_msgs,
                        ))
                        .map_err(|e| e.to_string())?;
                    if !frame.is_empty() {
                        framed.write_all(&frame).await.map_err(|e| e.to_string())?;
                    }
                }
            }
        }
        _ => {}
    }
    Ok(())
}

struct SpawnSessionArgs<S> {
    app: AppHandle,
    conn_id: String,
    connection_result: ConnectionResult,
    framed: TokioFramed<S>,
    view_only: bool,
    clipboard_enabled: bool,
    owned_ssh_conn_id: Option<String>,
    target: String,
    on_frame: Channel<InvokeResponseBody>,
    dc_ready_rx: mpsc::Receiver<u32>,
    clip_rx: mpsc::Receiver<ClipEvent>,
    audio_rx: mpsc::Receiver<AudioChunk>,
}

fn db_mouse_buttons_mask(db: &Database) -> u8 {
    let mut mask = 0u8;
    if db.is_mouse_button_pressed(MouseButton::Left) {
        mask |= 0x01;
    }
    if db.is_mouse_button_pressed(MouseButton::Right) {
        mask |= 0x02;
    }
    if db.is_mouse_button_pressed(MouseButton::Middle) {
        mask |= 0x04;
    }
    if db.is_mouse_button_pressed(MouseButton::X1) {
        mask |= 0x08;
    }
    if db.is_mouse_button_pressed(MouseButton::X2) {
        mask |= 0x10;
    }
    mask
}

/// Coalesces consecutive move-only `RdpInput::Pointer` events queued in `rx` when button state
/// and wheel deltas haven't changed, returning the latest move plus any trailing non-move input
/// that terminated the drain so high-DPI mouse moves never starve `read_pdu()`.
fn coalesce_pointer_moves(
    first: RdpInput,
    current_buttons: u8,
    rx: &mut mpsc::Receiver<RdpInput>,
) -> (RdpInput, Option<RdpInput>) {
    let RdpInput::Pointer {
        mut x,
        mut y,
        buttons,
        wheel_delta: 0,
        wheel_x: 0,
    } = first
    else {
        return (first, None);
    };
    if (buttons & 0x1f) != current_buttons {
        return (
            RdpInput::Pointer {
                x,
                y,
                buttons,
                wheel_delta: 0,
                wheel_x: 0,
            },
            None,
        );
    }
    while let Ok(next) = rx.try_recv() {
        match next {
            RdpInput::Pointer {
                x: nx,
                y: ny,
                buttons: nb,
                wheel_delta: 0,
                wheel_x: 0,
            } if (nb & 0x1f) == current_buttons => {
                x = nx;
                y = ny;
            }
            other => {
                return (
                    RdpInput::Pointer {
                        x,
                        y,
                        buttons,
                        wheel_delta: 0,
                        wheel_x: 0,
                    },
                    Some(other),
                );
            }
        }
    }
    (
        RdpInput::Pointer {
            x,
            y,
            buttons,
            wheel_delta: 0,
            wheel_x: 0,
        },
        None,
    )
}

fn spawn_session<S>(args: SpawnSessionArgs<S>) -> RdpSessionHandle
where
    S: AsyncRead + AsyncWrite + Unpin + Send + Sync + 'static,
{
    let SpawnSessionArgs {
        app,
        conn_id,
        connection_result,
        mut framed,
        view_only,
        mut clipboard_enabled,
        owned_ssh_conn_id,
        target,
        on_frame,
        mut dc_ready_rx,
        mut clip_rx,
        mut audio_rx,
    } = args;

    let clipboard = clipboard_enabled;
    clipboard_enabled &= !view_only;
    let (input_tx, mut input_rx) = mpsc::channel::<RdpInput>(INPUT_QUEUE_CAP);
    let (control_tx, mut control_rx) = mpsc::channel::<RdpControl>(32);
    let on_frame_shared = Arc::new(StdMutex::new(on_frame));
    let ws_tx_shared: crate::desktop_ws::StreamRoute = Arc::new(StdMutex::new(None));
    let ws_server_shared: Arc<StdMutex<Option<DesktopWsServer>>> = Arc::new(StdMutex::new(None));
    let mirrors_shared: MirrorMap = Arc::default();

    let task_conn_id = conn_id.clone();
    let task_app = app.clone();
    let task_on_frame = on_frame_shared.clone();
    let task_ws_tx = ws_tx_shared.clone();
    let task_ws_server = ws_server_shared.clone();
    let task_mirrors = mirrors_shared.clone();

    let session_task = tokio::spawn(async move {
        let mut image = DecodedImage::new(
            PixelFormat::RgbA32,
            connection_result.desktop_size.width,
            connection_result.desktop_size.height,
        );
        let mut guard = crate::rdp_guard::ServerGuard::default();
        let (mut active_stage, activation_factory) = active_stage(connection_result);
        let mut input_db = Database::new();
        let mut display_control_ready = false;
        let mut max_num_monitors: u32 = 1;
        let mut pending_display_cmd: Option<RdpControl> = None;
        let mut clipboard_ready = false;
        let mut local_clipboard = SyncedText::default();
        // The server's clipboard currently is the text this session announced.
        let mut clipboard_owner = false;
        // Set while the channel was opening, after the list of formats was sent: announced once it is ready.
        let mut unannounced = false;
        let mut remote_text = RemoteText::default();
        let mut recorder: Option<RdpRecorder> = None;
        let mut record_dirty = true;
        let mut record_tick = tokio::time::interval(Duration::from_millis(66));
        record_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut audio_muted = false;
        #[cfg(target_os = "linux")]
        let mut native_audio: Option<NativeAudioPlayer> = None;
        #[cfg(target_os = "linux")]
        let mut native_audio_failed = false;

        let reason: Option<String> = 'session: loop {
            tokio::select! {
                pdu_res = framed.read_pdu() => {
                    let (action, payload) = match pdu_res {
                        Ok(pair) => pair,
                        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => {
                            break Some("connection closed by server".to_string());
                        }
                        Err(e) => break Some(e.to_string()),
                    };
                    match guard.check((image.width(), image.height()), action, &payload) {
                        Ok(true) => {}
                        Ok(false) => continue,
                        Err(e) => break Some(e.into()),
                    }
                    let outputs = match active_stage.process(&mut image, action, &payload, framed.last_read_at()) {
                        Ok(o) => o,
                        Err(e) => break Some(e.to_string()),
                    };
                    match handle_stage_outputs(
                        outputs,
                        &mut record_dirty,
                        &mut framed,
                        &mut active_stage,
                        &activation_factory,
                        &mut image,
                        &mut guard,
                        &task_ws_tx,
                        &task_on_frame,
                        &task_mirrors,
                        &task_app,
                        &task_conn_id,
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
                    let (first, trailing) =
                        coalesce_pointer_moves(inp, db_mouse_buttons_mask(&input_db), &mut input_rx);
                    let mut events = Vec::new();
                    let mut fence = None;
                    for item in std::iter::once(first).chain(trailing) {
                        match item {
                            RdpInput::Fence(tx) => fence = Some(tx),
                            RdpInput::SyncLocks { scroll_lock, num_lock, caps_lock } => {
                                events.push(synchronize_event(scroll_lock, num_lock, caps_lock, false));
                            }
                            RdpInput::ReleaseAll => {
                                events.extend(input_db.release_all());
                            }
                            other => {
                                if let Some(repeat) = key_repeat_event(&input_db, &other) {
                                    events.push(repeat);
                                    continue;
                                }
                                let ops = input_to_operations(&input_db, other);
                                events.extend(input_db.apply(ops));
                            }
                        }
                    }
                    // The FastPath event count must fit in one byte.
                    for batch in events.chunks(usize::from(u8::MAX)) {
                        let outputs = match active_stage.process_fastpath_input(&mut image, batch) {
                            Ok(o) => o,
                            Err(e) => break 'session Some(e.to_string()),
                        };
                        guard.changed.clear();
                        match handle_stage_outputs(
                            outputs,
                            &mut record_dirty,
                            &mut framed,
                            &mut active_stage,
                            &activation_factory,
                            &mut image,
                            &mut guard,
                            &task_ws_tx,
                            &task_on_frame,
                            &task_mirrors,
                            &task_app,
                            &task_conn_id,
                        ).await {
                            Ok(Some(stop_reason)) => break 'session Some(stop_reason),
                            Ok(None) => {}
                            Err(e) => break 'session Some(e),
                        }
                    }
                    if let Some(tx) = fence {
                        let _ = tx.send(());
                    }
                }
                Some(server_max_monitors) = dc_ready_rx.recv() => {
                    display_control_ready = true;
                    max_num_monitors = server_max_monitors.max(1);
                    let _ = task_app.emit(
                        "rdp-capabilities",
                        RdpCapabilitiesEvent {
                            conn_id: &task_conn_id,
                            display_control: display_control_ready,
                            clipboard: clipboard_ready,
                        },
                    );
                    if let Some(pending) = pending_display_cmd.take()
                        && let Err(e) =
                            apply_display_control(&mut active_stage, &mut framed, pending, max_num_monitors).await
                    {
                        break Some(e);
                    }
                }
                Some(clip_evt) = clip_rx.recv() => {
                    match clip_evt {
                        ClipEvent::Ready => {
                            clipboard_ready = true;
                            let _ = task_app.emit(
                                "rdp-capabilities",
                                RdpCapabilitiesEvent {
                                    conn_id: &task_conn_id,
                                    display_control: display_control_ready,
                                    clipboard: clipboard_ready,
                                },
                            );
                            if std::mem::take(&mut unannounced) {
                                let text = [ClipboardFormat::new(CF_UNICODETEXT)];
                                let formats = if clipboard_owner { &text[..] } else { &[] };
                                let msgs = active_stage
                                    .get_svc_processor_mut::<CliprdrClient>()
                                    .and_then(|c| c.initiate_copy(formats).ok());
                                if let Some(msgs) = msgs
                                    && let Err(e) = send_cliprdr_messages(&mut active_stage, &mut framed, msgs).await
                                {
                                    break Some(e);
                                }
                            }
                        }
                        ClipEvent::RequestFormatList => {
                            // Text synced or sent while the channel was still opening is announced now.
                            let text = [ClipboardFormat::new(CF_UNICODETEXT)];
                            unannounced = false;
                            clipboard_owner = local_clipboard.announced_on_open(clipboard_enabled);
                            if !clipboard_owner {
                                // Paused before the channel opened, so never announced.
                                local_clipboard.set(None);
                            }
                            let formats = if clipboard_owner { &text[..] } else { &[] };
                            let msgs = active_stage
                                .get_svc_processor_mut::<CliprdrClient>()
                                .and_then(|c| c.initiate_copy(formats).ok());
                            if let Some(msgs) = msgs
                                && let Err(e) = send_cliprdr_messages(&mut active_stage, &mut framed, msgs).await
                            {
                                break Some(e);
                            }
                        }
                        ClipEvent::RemoteCopy { text } => {
                            clipboard_owner = false;
                            unannounced = false;
                            if remote_text.copied(text, clipboard_enabled && crate::vault::is_unlocked()) {
                                let msgs = active_stage
                                    .get_svc_processor_mut::<CliprdrClient>()
                                    .and_then(|c| c.initiate_paste(CF_UNICODETEXT).ok());
                                if let Some(msgs) = msgs
                                    && let Err(e) = send_cliprdr_messages(&mut active_stage, &mut framed, msgs).await
                                {
                                    break Some(e);
                                }
                            }
                        }
                        ClipEvent::FormatDataRequest(req) => {
                            let resp = if crate::vault::is_unlocked() && req.format == CF_UNICODETEXT
                                && let Some(text) = local_clipboard.fetch()
                            {
                                OwnedFormatDataResponse::new_data(encode_utf16le_nul(&text))
                            } else {
                                OwnedFormatDataResponse::new_error()
                            };
                            let msgs = active_stage
                                .get_svc_processor_mut::<CliprdrClient>()
                                .and_then(|c| c.submit_format_data(resp).ok());
                            if let Some(msgs) = msgs
                                && let Err(e) = send_cliprdr_messages(&mut active_stage, &mut framed, msgs).await
                            {
                                break Some(e);
                            }
                        }
                        ClipEvent::FormatDataResponse { is_error, data } => {
                            let take = remote_text.answered(
                                clipboard_enabled,
                                crate::vault::is_unlocked(),
                                std::time::Instant::now(),
                            );
                            if !is_error && take {
                                let text = decode_utf16le_nul(&data);
                                local_clipboard.text = Some(to_crlf(&text));
                                if !clipboard_enabled {
                                    local_clipboard.pause();
                                }
                                let _ = task_app.emit(
                                    "rdp-clipboard",
                                    RdpClipboardEvent {
                                        conn_id: &task_conn_id,
                                        text: local_line_ends(text),
                                        late: !clipboard_enabled,
                                    },
                                );
                            }
                        }
                    }
                }
                Some(AudioChunk { sample_rate, channels, bits_per_sample, pcm }) = audio_rx.recv() => {
                    if audio_muted || pcm.is_empty() || !crate::vault::is_unlocked() {
                        continue;
                    }
                    #[cfg(target_os = "linux")]
                    let pcm = {
                        if let Some(ref player) = native_audio
                            && (player.sample_rate != sample_rate || player.channels != channels)
                        {
                            if let Some(old) = native_audio.take() {
                                tokio::task::spawn_blocking(move || old.stop());
                            }
                            native_audio_failed = false;
                        }
                        if native_audio.is_none() && !native_audio_failed {
                            match NativeAudioPlayer::start(sample_rate, channels) {
                                Some(player) => native_audio = Some(player),
                                None => native_audio_failed = true,
                            }
                        }
                        if let Some(ref player) = native_audio {
                            match player.try_send(pcm) {
                                Ok(()) => continue,
                                Err(returned_pcm) => {
                                    if let Some(dead) = native_audio.take() {
                                        tokio::task::spawn_blocking(move || dead.stop());
                                    }
                                    native_audio_failed = true;
                                    returned_pcm
                                }
                            }
                        } else {
                            pcm
                        }
                    };
                    let frame = encode_audio_frame(sample_rate, channels, bits_per_sample, &pcm);
                    let _ = task_on_frame.lock().unwrap().send(InvokeResponseBody::Raw(frame));
                }
                _ = record_tick.tick(), if recorder.is_some() => {
                    if RdpRecorder::check(&mut recorder, &task_app, &task_conn_id)
                        && let Some(rec) = recorder.as_ref()
                        && let Ok(slot) = rec.frame_tx.try_reserve()
                    {
                        slot.send(record_dirty.then(|| (image.width(), image.height(), image.data().to_vec())));
                        record_dirty = false;
                    }
                }
                Some(ctrl) = control_rx.recv() => {
                    match ctrl {
                        cmd @ (RdpControl::Resize { .. } | RdpControl::SetMonitors(_)) => {
                            if !display_control_ready {
                                pending_display_cmd = Some(cmd);
                            } else if let Err(e) =
                                apply_display_control(&mut active_stage, &mut framed, cmd, max_num_monitors).await
                            {
                                break Some(e);
                            }
                        }
                        RdpControl::ClipboardSend(text) => {
                            clipboard_owner = true;
                            remote_text.missed = false;
                            local_clipboard.send(text, clipboard_enabled);
                            if !clipboard_ready {
                                unannounced = true;
                            } else {
                                let msgs = active_stage
                                    .get_svc_processor_mut::<CliprdrClient>()
                                    .and_then(|c| {
                                        c.initiate_copy(&[ClipboardFormat::new(CF_UNICODETEXT)])
                                            .ok()
                                    });
                                if let Some(msgs) = msgs
                                    && let Err(e) = send_cliprdr_messages(&mut active_stage, &mut framed, msgs).await
                                {
                                    break Some(e);
                                }
                            }
                        }
                        RdpControl::ClipboardSyncIfChanged(text) => {
                            let changed = if text.is_empty() {
                                clipboard_owner
                            } else {
                                local_clipboard.differs(&text)
                            };
                            if clipboard_enabled && !changed && !text.is_empty() {
                                let missed = std::mem::take(&mut remote_text.missed);
                                if remote_text.ask(missed) {
                                    let msgs = active_stage
                                        .get_svc_processor_mut::<CliprdrClient>()
                                        .and_then(|c| c.initiate_paste(CF_UNICODETEXT).ok());
                                    if let Some(msgs) = msgs
                                        && let Err(e) = send_cliprdr_messages(&mut active_stage, &mut framed, msgs).await
                                    {
                                        break Some(e);
                                    }
                                }
                            }
                            if clipboard_enabled && changed {
                                // What was copied here is newer than what was missed.
                                remote_text.missed = false;
                                clipboard_owner = !text.is_empty();
                                local_clipboard.set(clipboard_owner.then_some(text));
                                if !clipboard_ready {
                                    unannounced = true;
                                    continue;
                                }
                                let text = [ClipboardFormat::new(CF_UNICODETEXT)];
                                let formats = if clipboard_owner { &text[..] } else { &[] };
                                let msgs = active_stage
                                    .get_svc_processor_mut::<CliprdrClient>()
                                    .and_then(|c| c.initiate_copy(formats).ok());
                                if let Some(msgs) = msgs
                                    && let Err(e) = send_cliprdr_messages(&mut active_stage, &mut framed, msgs).await
                                {
                                    break Some(e);
                                }
                            }
                        }
                        RdpControl::SetClipboard { enabled, leaving } => {
                            if !enabled {
                                local_clipboard.pause();
                                remote_text.pause(clipboard_enabled, leaving, std::time::Instant::now());
                            }
                            clipboard_enabled = enabled;
                        }
                        RdpControl::SetAudioMuted(muted) => {
                            audio_muted = muted;
                        }
                        RdpControl::SetOutputVisible(visible) => {
                            let mut buf = WriteBuf::new();
                            let sent = match active_stage
                                .encode_static(&mut buf, suppress_output(visible, image.width(), image.height()))
                            {
                                Ok(_) => framed.write_all(buf.filled()).await.map_err(|e| e.to_string()),
                                Err(e) => Err(e.to_string()),
                            };
                            if let Err(e) = sent {
                                break Some(e);
                            }
                        }
                        RdpControl::StartRecord { path, reply } => {
                            record_dirty = true;
                            let result = RdpRecorder::begin(&mut recorder, &path, image.width(), image.height());
                            let _ = reply.send(result);
                        }
                        RdpControl::StopRecord(reply) => RdpRecorder::finish(recorder.take(), reply),
                        RdpControl::RepaintFull { mirror_id } => {
                            if !crate::vault::is_unlocked() { continue; }
                            if let Some(mid) = mirror_id {
                                if let Some(sink) = task_mirrors.lock().unwrap().get_mut(&mid) {
                                    repaint_channel(sink, &image);
                                }
                            } else {
                                let main = task_mirrors.lock().unwrap().main;
                                repaint_primary(&task_ws_tx, &task_on_frame, main, &image);
                                let _ = task_app.emit(
                                    "rdp-capabilities",
                                    RdpCapabilitiesEvent {
                                        conn_id: &task_conn_id,
                                        display_control: display_control_ready,
                                        clipboard: clipboard_ready,
                                    },
                                );
                            }
                        }
                    }
                }
            }
        };

        if let Some(rec) = recorder.take() {
            task_app
                .state::<RdpManager>()
                .finish_recording(&task_conn_id, rec);
        }
        #[cfg(target_os = "linux")]
        if let Some(player) = native_audio.take() {
            tokio::task::spawn_blocking(move || player.stop());
        }
        if let Some(srv) = task_ws_server.lock().unwrap().take() {
            srv.stop();
        }
        *task_ws_tx.lock().unwrap() = None;

        // Clean up session if it wasn't already removed by rdp_disconnect
        let removed = task_app.state::<RdpManager>().take(&task_conn_id);
        close_monitor_windows_for(&task_app, &task_conn_id);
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
        drop(image);
        drop(active_stage);
        drop(framed);
        // Glibc's trim walks all arenas; keep it off the Tokio worker so IPC/SSH stay responsive.
        let _ = tokio::task::spawn_blocking(crate::trim_heap).await;
    });

    RdpSessionHandle {
        input_tx,
        releases: Default::default(),
        redirects_devices: false,
        control_tx,
        on_frame: on_frame_shared,
        ws_tx: ws_tx_shared,
        ws_server: ws_server_shared,
        mirrors: mirrors_shared,
        view_only,
        clipboard,
        server_image: false,
        session_task,
        owned_ssh_conn_id,
        target,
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

/// FreeRDP 3 engine only; IronRDP ignores them (the profile dialog says so).
#[derive(Default)]
#[cfg_attr(windows, allow(dead_code))]
pub(crate) struct FreeRdpExtras {
    /// (host, port)
    pub(crate) gateway: Option<(String, u16)>,
    pub(crate) printers: bool,
    pub(crate) smartcards: bool,
    pub(crate) admin_session: bool,
    pub(crate) start_program: Option<String>,
    pub(crate) load_balance_info: Option<String>,
    pub(crate) monitors: Vec<RdpMonitorInput>,
}

pub(crate) struct ConnectOpts {
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) username: String,
    pub(crate) domain: Option<String>,
    pub(crate) width: u16,
    pub(crate) height: u16,
    pub(crate) scale_factor: Option<u32>,
    pub(crate) quality: Option<String>,
    pub(crate) clipboard: bool,
    pub(crate) audio: Option<bool>,
    #[cfg_attr(windows, allow(dead_code))]
    pub(crate) microphone: Option<bool>,
    #[cfg_attr(windows, allow(dead_code))]
    pub(crate) shared_folder: Option<String>,
    pub(crate) keyboard_layout: Option<u32>,
    pub(crate) enable_server_pointer: Option<bool>,
    #[cfg_attr(windows, allow(dead_code))]
    pub(crate) gpu_video: bool,
    pub(crate) security: Option<String>,
    // shortcut: IronRDP ignores it (rustls has no TLS 1.0/1.1), add a fallback if old servers must work there
    #[cfg_attr(windows, allow(dead_code))]
    pub(crate) legacy_tls: bool,
    pub(crate) extras: FreeRdpExtras,
    pub(crate) password: Zeroizing<String>,
    pub(crate) typed_secret: bool,
    pub(crate) save_secret: bool,
    pub(crate) profile_id: Option<String>,
    pub(crate) view_only: bool,
    /// The caller's own connection to the jump host: it stays open when the attempt fails.
    pub(crate) jump_conn_id: Option<String>,
    pub(crate) owned_ssh_conn_id: Option<String>,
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
        scale_factor,
        quality,
        clipboard,
        audio,
        microphone: _,
        shared_folder: _,
        keyboard_layout,
        enable_server_pointer,
        gpu_video: _,
        security,
        legacy_tls: _,
        extras: _,
        password,
        typed_secret,
        save_secret,
        profile_id,
        view_only,
        jump_conn_id,
        owned_ssh_conn_id,
    } = opts;

    let config = build_config(BuildConfigOpts {
        username,
        password: (*password).clone(),
        domain,
        width,
        height,
        scale_factor,
        quality: quality.as_deref(),
        audio,
        keyboard_layout,
        enable_server_pointer,
        security: security.as_deref(),
    });
    let target = rdp_cert_pin_key(&host, port);
    let pin = crate::tls::cert_pin(target.clone()).await;
    let previous = pin.clone().unwrap_or_default();

    let (dc_ready_tx, dc_ready_rx) = mpsc::channel::<u32>(4);
    let (clip_tx, clip_rx) = mpsc::channel::<ClipEvent>(8);
    let (audio_tx, audio_rx) = mpsc::channel::<AudioChunk>(16);

    // `ironrdp_tokio::connect_finalize` is not `Send` (it holds `&mut dyn AsyncNetworkClient`),
    // so the handshake runs on a blocking thread instead of inside this `Send` command future.
    let rt = tokio::runtime::Handle::current();
    let host_for_hs = host.clone();
    let handshake = tokio::task::spawn_blocking(move || {
        rt.block_on(tokio::time::timeout(
            HANDSHAKE_TIMEOUT,
            perform_rdp_handshake(
                stream,
                client_addr,
                &host_for_hs,
                pin,
                config,
                dc_ready_tx,
                clip_tx,
                audio_tx,
            ),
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
            let handle = spawn_session(SpawnSessionArgs {
                app: app.clone(),
                conn_id: conn_id.clone(),
                connection_result: *connection_result,
                framed: *framed,
                view_only,
                clipboard_enabled: clipboard,
                owned_ssh_conn_id,
                target,
                on_frame,
                dc_ready_rx,
                clip_rx,
                audio_rx,
            });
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
    if let Some(cid) = owned_ssh_conn_id.filter(|cid| jump_conn_id.as_ref() != Some(cid)) {
        let _ = ssh::ssh_disconnect(app.clone(), cid).await;
    }
    // A failed handshake already allocated TLS/PDU buffers on a blocking thread; return those pages too.
    let _ = tokio::task::spawn_blocking(crate::trim_heap).await;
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
    let jump_conn_id = req.jump_conn_id.take();
    let provided_secret = req.secret.take().map(Zeroizing::new);
    let save_secret = req.save_secret;
    let view_only = req.view_only;
    let scale_factor = req.scale_factor;
    let quality = req.quality.take();
    let clipboard = req.clipboard.unwrap_or(true);
    let audio = req.audio;
    let microphone = req.microphone.filter(|_| !view_only);
    let shared_folder = req.shared_folder.take().filter(|_| !view_only);
    let keyboard_layout = req.keyboard_layout;
    let enable_server_pointer = req.enable_server_pointer;
    let gpu_video = req.gpu_video.unwrap_or(false);
    let security = req.security.take();
    let legacy_tls = req.legacy_tls.unwrap_or(false);
    let extras = freerdp_extras(&mut req, jump_profile_id.is_some(), view_only)?;

    let (secret, typed_secret) =
        resolve_secret(&profile_id, &host, port, &username, provided_secret).await;
    let Some(password) = secret else {
        return Ok(RdpConnectResult::NeedSecret);
    };

    let opts = ConnectOpts {
        host,
        port,
        username,
        domain,
        width,
        height,
        scale_factor,
        quality,
        clipboard,
        audio,
        microphone,
        shared_folder,
        keyboard_layout,
        enable_server_pointer,
        gpu_video,
        security,
        legacy_tls,
        extras,
        password,
        typed_secret,
        save_secret,
        profile_id,
        view_only,
        jump_conn_id,
        owned_ssh_conn_id: None,
    };

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    if crate::rdp_freerdp::available() {
        return crate::rdp_freerdp::connect_embedded(
            &app,
            &state,
            &ssh,
            opts,
            jump_profile_id,
            on_frame,
        )
        .await;
    }
    {
        // IronRDP cannot tunnel through an RD Gateway: connecting straight to the host would bypass it.
        if opts.extras.gateway.is_some() {
            return Err("err.rdp.gatewayIron".into());
        }
        let fallback_addr = SocketAddr::from(([127, 0, 0, 1], 0));
        let mut opts = opts;
        if let Some(jump_id) = jump_profile_id {
            let (stream, ssh_conn_id) = ssh::open_direct_tcpip_via_jump(
                &app,
                &ssh,
                &jump_id,
                opts.jump_conn_id.as_deref(),
                &opts.host,
                port,
            )
            .await?;
            opts.owned_ssh_conn_id = Some(ssh_conn_id);
            finish_connect(&app, &state, stream, fallback_addr, opts, on_frame).await
        } else {
            let tcp =
                match tokio::time::timeout(CONNECT_TIMEOUT, crate::net::connect(&opts.host, port))
                    .await
                {
                    Ok(Ok(s)) => s,
                    Ok(Err(e)) => return Err(crate::err!("err.rdp.connect", error = e)),
                    Err(_) => return Err("err.rdp.timeout".into()),
                };
            let _ = tcp.set_nodelay(true);
            crate::net::widen_receive_window(&tcp);
            let client_addr = tcp.local_addr().unwrap_or(fallback_addr);
            finish_connect(&app, &state, tcp, client_addr, opts, on_frame).await
        }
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
    close_monitor_windows_for(&app, &conn_id);
    if let Some(session) = state.take(&conn_id) {
        if let Some(srv) = session.ws_server.lock().unwrap().take() {
            srv.stop();
        }
        *session.ws_tx.lock().unwrap() = None;
        trim_after_abort(session.session_task);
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
    wheel_x: Option<i16>,
) -> CmdResult<()> {
    state.send_input(
        &conn_id,
        RdpInput::Pointer {
            x,
            y,
            buttons,
            wheel_delta,
            wheel_x: wheel_x.unwrap_or(0),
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

#[tauri::command]
pub fn rdp_unicode_key(
    state: State<'_, RdpManager>,
    conn_id: String,
    ch: String,
    down: bool,
) -> CmdResult<()> {
    let Some(c) = ch.chars().next() else {
        return Ok(());
    };
    state.send_input(&conn_id, RdpInput::UnicodeKey { ch: c, down })
}

#[tauri::command]
pub fn rdp_type_text(state: State<'_, RdpManager>, conn_id: String, text: String) -> CmdResult<()> {
    if text.is_empty() {
        return Ok(());
    }
    state.send_input(&conn_id, RdpInput::TypeText(Zeroizing::new(text)))
}

/// Resolves the stored RDP password inside Rust and types it directly into the session
/// without ever exposing the secret to JavaScript or the clipboard.
#[tauri::command]
pub async fn rdp_type_stored_secret(
    state: State<'_, RdpManager>,
    conn_id: String,
    profile_id: Option<String>,
    host: String,
    port: u16,
    username: String,
) -> CmdResult<bool> {
    if !state.connected_to(&conn_id, &host, port) {
        return Ok(false);
    }
    let Some(secret) = ssh::stored_secret(&profile_id, Protocol::Rdp, &host, port, &username).await
    else {
        return Ok(false);
    };
    if secret.is_empty() {
        return Ok(false);
    }
    state.send_input(&conn_id, RdpInput::TypeText(secret))?;
    Ok(true)
}

/// Win+L scancode sequence: MetaLeft (0x5b, extended) down, KeyL (0x26) down, KeyL up, MetaLeft up.
fn send_lock_workstation_keys(
    mgr: &RdpManager,
    conn_id: &str,
) -> CmdResult<tokio::sync::oneshot::Receiver<()>> {
    const LOCK_KEYS: [(u8, bool, bool); 4] = [
        (0x5b, true, true),
        (0x26, false, true),
        (0x26, false, false),
        (0x5b, true, false),
    ];
    let sessions = mgr.sessions.lock().unwrap();
    let session = sessions.get(conn_id).ok_or("err.rdp.notFound")?;
    if session.view_only {
        return Err("err.rdp.viewOnly".into());
    }
    // With a full queue, avoid leaving only the Win key held down.
    let mut slots = session
        .input_tx
        .try_reserve_many(LOCK_KEYS.len() + 1)
        .map_err(|e| queue_error(e, "err.rdp.closed"))?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    for ((scancode, extended, down), slot) in LOCK_KEYS.into_iter().zip(&mut slots) {
        slot.send(RdpInput::Key {
            scancode,
            extended,
            down,
        });
    }
    slots.next().unwrap().send(RdpInput::Fence(tx));
    Ok(rx)
}

/// A confirmed send does not prove that the remote system locked.
#[tauri::command]
pub async fn rdp_lock_and_disconnect(
    app: AppHandle,
    state: State<'_, RdpManager>,
    conn_id: String,
) -> CmdResult<()> {
    let sent = send_lock_workstation_keys(&state, &conn_id)?;
    tokio::time::timeout(Duration::from_secs(5), sent)
        .await
        .map_err(|_| "err.rdp.timeout")?
        .map_err(|_| "err.rdp.closed")?;
    rdp_disconnect(app, state, conn_id).await
}

#[tauri::command]
pub fn rdp_sync_locks(
    state: State<'_, RdpManager>,
    conn_id: String,
    scroll_lock: bool,
    num_lock: bool,
    caps_lock: bool,
) -> CmdResult<()> {
    state.send_input(
        &conn_id,
        RdpInput::SyncLocks {
            scroll_lock,
            num_lock,
            caps_lock,
        },
    )
}

#[tauri::command]
pub fn rdp_release_all(state: State<'_, RdpManager>, conn_id: String) -> CmdResult<()> {
    state.send_input(&conn_id, RdpInput::ReleaseAll)
}

#[tauri::command]
pub fn rdp_resize(
    state: State<'_, RdpManager>,
    conn_id: String,
    width: u32,
    height: u32,
    scale_factor: Option<u32>,
) -> CmdResult<()> {
    state.send_control(
        &conn_id,
        RdpControl::Resize {
            width,
            height,
            scale_factor,
        },
    )
}

#[tauri::command]
pub fn rdp_set_monitors(
    state: State<'_, RdpManager>,
    conn_id: String,
    monitors: Vec<RdpMonitorInput>,
) -> CmdResult<()> {
    // Validate up front so invalid layouts report an error synchronously.
    let _ = build_monitor_layout(&monitors)?;
    state.send_control(&conn_id, RdpControl::SetMonitors(monitors))
}

#[tauri::command]
pub fn rdp_clipboard_send(
    state: State<'_, RdpManager>,
    conn_id: String,
    text: String,
) -> CmdResult<()> {
    state.send_control(&conn_id, RdpControl::ClipboardSend(text))
}

#[tauri::command]
pub fn rdp_set_clipboard(
    state: State<'_, RdpManager>,
    conn_id: String,
    enabled: bool,
    leaving: Option<bool>,
) -> CmdResult<()> {
    let leaving = !enabled && leaving.unwrap_or(false);
    state.send_control(&conn_id, RdpControl::SetClipboard { enabled, leaving })
}

#[tauri::command]
pub fn rdp_set_audio_muted(
    state: State<'_, RdpManager>,
    conn_id: String,
    muted: bool,
) -> CmdResult<()> {
    state.send_control(&conn_id, RdpControl::SetAudioMuted(muted))
}

#[tauri::command]
pub fn rdp_attach(
    state: State<'_, RdpManager>,
    conn_id: String,
    on_frame: Channel<InvokeResponseBody>,
) -> CmdResult<()> {
    let tx = {
        let map = state.sessions.lock().unwrap();
        let s = map.get(&conn_id).ok_or("err.rdp.notFound")?;
        let slot = s
            .control_tx
            .clone()
            .try_reserve_owned()
            .map_err(|e| queue_error(e, "err.rdp.closed"))?;
        *s.on_frame.lock().unwrap() = on_frame;
        // A new view starts with the whole desktop.
        s.mirrors.lock().unwrap().main = None;
        slot
    };
    tx.send(RdpControl::RepaintFull { mirror_id: None });
    Ok(())
}

#[tauri::command]
pub fn rdp_embedded_engine() -> &'static str {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    let freerdp = crate::rdp_freerdp::available();
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    let freerdp = false;
    if freerdp { "FreeRDP 3" } else { "IronRDP" }
}

#[tauri::command]
pub fn rdp_repaint(state: State<'_, RdpManager>, conn_id: String) -> CmdResult<()> {
    state.send_control(&conn_id, RdpControl::RepaintFull { mirror_id: None })
}

/// Hidden tab: asks the server to stop (or resume) sending screen updates (Suppress Output PDU).
#[tauri::command]
pub fn rdp_set_output_visible(
    state: State<'_, RdpManager>,
    conn_id: String,
    visible: bool,
) -> CmdResult<()> {
    state.send_control(&conn_id, RdpControl::SetOutputVisible(visible))
}

#[tauri::command]
pub async fn rdp_ws_attach(
    state: State<'_, RdpManager>,
    conn_id: String,
) -> CmdResult<DesktopWsEndpoint> {
    let (existing, ws_tx, ws_server, control_tx) = {
        let map = state.sessions.lock().unwrap();
        let s = map.get(&conn_id).ok_or("err.rdp.notFound")?;
        let existing = s
            .ws_server
            .lock()
            .unwrap()
            .as_ref()
            .map(DesktopWsServer::endpoint);
        (
            existing,
            s.ws_tx.clone(),
            s.ws_server.clone(),
            s.control_tx.clone(),
        )
    };

    let endpoint = if let Some(ep) = existing {
        ep
    } else {
        let repaint_pending = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let server = DesktopWsServer::start(ws_tx, move || {
            if !repaint_pending.swap(true, std::sync::atomic::Ordering::AcqRel) {
                let tx = control_tx.clone();
                let pending = repaint_pending.clone();
                tokio::spawn(async move {
                    if let Ok(slot) = tx.reserve().await {
                        pending.store(false, std::sync::atomic::Ordering::Release);
                        slot.send(RdpControl::RepaintFull { mirror_id: None });
                    }
                });
            }
        })
        .await?;
        let ep = server.endpoint();
        let mut srv_guard = ws_server.lock().unwrap();
        if let Some(ref existing_srv) = *srv_guard {
            server.stop();
            existing_srv.endpoint()
        } else {
            *srv_guard = Some(server);
            ep
        }
    };

    Ok(endpoint)
}

#[tauri::command]
pub fn rdp_add_mirror(
    window: tauri::WebviewWindow,
    state: State<'_, RdpManager>,
    conn_id: String,
    mirror_id: String,
    region: Option<FrameRegion>,
    on_frame: Channel<InvokeResponseBody>,
) -> CmdResult<()> {
    let region = region.filter(|r| r.w > 0 && r.h > 0);
    let tx = {
        let map = state.sessions.lock().unwrap();
        let s = map.get(&conn_id).ok_or("err.rdp.notFound")?;
        let slot = s
            .control_tx
            .clone()
            .try_reserve_owned()
            .map_err(|e| queue_error(e, "err.rdp.closed"))?;
        s.mirrors.lock().unwrap().insert(
            mirror_id.clone(),
            MirrorSink::new(on_frame, region, Some(window.label().to_string())),
        );
        slot
    };
    tx.send(RdpControl::RepaintFull {
        mirror_id: Some(mirror_id),
    });
    Ok(())
}

/// A window drew `bytes` of its frames: the main view, or the monitor window `mirror_id` (see `Backlog`).
#[tauri::command]
pub async fn rdp_ack(
    state: State<'_, RdpManager>,
    conn_id: String,
    mirror_id: Option<String>,
    bytes: usize,
) -> CmdResult<()> {
    let control_tx = {
        let map = state.sessions.lock().unwrap();
        let s = map.get(&conn_id).ok_or("err.rdp.notFound")?;
        let Some(id) = &mirror_id else {
            if let Some(tx) = s.ws_tx.lock().unwrap().as_ref() {
                tx.ack(bytes);
            }
            return Ok(());
        };
        let mut mirrors = s.mirrors.lock().unwrap();
        if !mirrors.get_mut(id).is_some_and(|m| m.backlog.ack(bytes)) {
            return Ok(());
        }
        s.control_tx.clone()
    };
    let _ = control_tx.send(RdpControl::RepaintFull { mirror_id }).await;
    Ok(())
}

/// The part of the desktop the main view shows (`None`: all of it), which it then gets repainted.
#[tauri::command]
pub fn rdp_set_main_region(
    state: State<'_, RdpManager>,
    conn_id: String,
    region: Option<FrameRegion>,
) -> CmdResult<()> {
    {
        let map = state.sessions.lock().unwrap();
        let s = map.get(&conn_id).ok_or("err.rdp.notFound")?;
        s.mirrors.lock().unwrap().main = region.filter(|r| r.w > 0 && r.h > 0);
    }
    state.send_control(&conn_id, RdpControl::RepaintFull { mirror_id: None })
}

/// Repaints one monitor window, e.g. after a copy whose source it never received.
#[tauri::command]
pub fn rdp_repaint_mirror(
    state: State<'_, RdpManager>,
    conn_id: String,
    mirror_id: String,
) -> CmdResult<()> {
    state.send_control(
        &conn_id,
        RdpControl::RepaintFull {
            mirror_id: Some(mirror_id),
        },
    )
}

#[tauri::command]
pub fn rdp_remove_mirror(
    state: State<'_, RdpManager>,
    conn_id: String,
    mirror_id: String,
) -> CmdResult<()> {
    let map = state.sessions.lock().unwrap();
    if let Some(s) = map.get(&conn_id) {
        s.mirrors.lock().unwrap().remove(&mirror_id);
    }
    Ok(())
}

#[tauri::command]
pub fn desktop_list_monitors(
    app: AppHandle,
    window: tauri::WebviewWindow,
) -> CmdResult<Vec<MonitorInfo>> {
    let monitors = app.available_monitors().map_err(|e| e.to_string())?;
    // On Wayland `primary_monitor()` is often `None`; using the monitor that currently hosts
    // this Xaxa window guarantees companion windows always open on the *other* monitor(s).
    let primary = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten());
    let primary_key = primary.as_ref().map(|m| {
        (
            m.position().x,
            m.position().y,
            m.size().width,
            m.size().height,
        )
    });

    Ok(monitors
        .into_iter()
        .enumerate()
        .map(|(index, m)| {
            let pos = m.position();
            let size = m.size();
            let key = (pos.x, pos.y, size.width, size.height);
            let is_primary = primary_key.is_some_and(|pk| pk == key);
            let name = m
                .name()
                .cloned()
                .unwrap_or_else(|| format!("Display {}", index + 1));
            MonitorInfo {
                index,
                name,
                x: pos.x,
                y: pos.y,
                width: size.width,
                height: size.height,
                scale_factor: m.scale_factor(),
                is_primary,
            }
        })
        .collect())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn desktop_open_monitor_window(
    app: AppHandle,
    conn_id: String,
    monitor_index: usize,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    offset_x: i32,
    offset_y: i32,
    view_w: u32,
    view_h: u32,
    protected: bool,
    keyboard_grab: bool,
    unicode_input: bool,
    view_only: bool,
) -> CmdResult<String> {
    if width == 0 || height == 0 || monitor_index > i32::MAX as usize {
        return Err("err.rdp.monitorLayout".into());
    }
    let label = format!("{}{monitor_index}", monitor_window_prefix(&conn_id));
    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.destroy();
    }
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("rdpMonitor", "1")
        .append_pair("grab", &keyboard_grab.to_string())
        .append_pair("unicode", &unicode_input.to_string())
        .append_pair("viewOnly", &view_only.to_string())
        .append_pair("connId", &conn_id)
        .append_pair("idx", &monitor_index.to_string())
        .append_pair("ox", &offset_x.to_string())
        .append_pair("oy", &offset_y.to_string())
        .append_pair("vw", &view_w.to_string())
        .append_pair("vh", &view_h.to_string())
        .finish();
    let url = format!("index.html?{query}");
    let builder =
        tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::App(url.into()))
            .title(format!("XAXA RDP Display {}", monitor_index + 1))
            .decorations(false)
            .content_protected(protected);
    #[cfg(windows)]
    let builder = builder.background_color(crate::show::background());
    #[cfg(windows)]
    let builder = match app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .and_then(|w| w.additional_browser_args.clone())
    {
        Some(args) => builder.additional_browser_args(&args),
        None => builder,
    };
    let win = builder.build().map_err(|e| e.to_string())?;
    if !crate::vault::is_unlocked() {
        let _ = win.destroy();
        return Err("err.vault.locked".into());
    }
    if let Err(e) = fullscreen_monitor(&win, monitor_index, x, y).await {
        let _ = win.destroy();
        return Err(e);
    }
    Ok(label)
}

#[tauri::command]
pub async fn desktop_fullscreen_monitor(
    window: tauri::WebviewWindow,
    monitor_index: usize,
) -> CmdResult<()> {
    let list = window.available_monitors().map_err(|e| e.to_string())?;
    let pos = list
        .get(monitor_index)
        .ok_or("err.rdp.monitorLayout")?
        .position();
    fullscreen_monitor(&window, monitor_index, pos.x, pos.y).await
}

async fn fullscreen_monitor(
    win: &tauri::WebviewWindow,
    monitor_index: usize,
    x: i32,
    y: i32,
) -> CmdResult<()> {
    #[cfg(target_os = "linux")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let target = win.clone();
        win.run_on_main_thread(move || {
            use gtk::prelude::{GtkWindowExt as _, MonitorExt as _, WidgetExt};
            let Ok(gtk_win) = target.gtk_window() else {
                return;
            };
            let Some(screen) = WidgetExt::screen(&gtk_win) else {
                return;
            };
            let display = screen.display();
            let index = (0..display.n_monitors())
                .find(|&i| {
                    display.monitor(i).is_some_and(|m| {
                        let geom = m.geometry();
                        geom.x() == x && geom.y() == y
                    })
                })
                .unwrap_or(monitor_index as i32);
            if index >= 0 && index < display.n_monitors() {
                gtk_win.fullscreen_on_monitor(&screen, index);
                let _ = tx.send(());
            }
        })
        .map_err(|e| e.to_string())?;
        rx.await.map_err(|_| "err.rdp.monitorLayout".into())
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = monitor_index;
        win.set_position(tauri::PhysicalPosition::new(x, y))
            .map_err(|e| e.to_string())?;
        win.set_fullscreen(true).map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub fn desktop_close_monitor_windows(app: AppHandle, conn_id: String) -> CmdResult<()> {
    if !close_monitor_windows_for(&app, &conn_id) {
        let _ = app.emit(
            "rdp-monitors-closed",
            RdpMonitorsClosedEvent { conn_id: &conn_id },
        );
    }
    Ok(())
}

/// Grabs or releases the keyboard seat on Linux (GTK3/Wayland `zwp_keyboard_shortcuts_inhibit_v1`)
/// so host shortcuts such as Alt+Tab and Super/Win are forwarded to the remote desktop.
#[tauri::command]
pub async fn desktop_set_keyboard_grab(window: tauri::WebviewWindow, grab: bool) -> CmdResult<()> {
    #[cfg(target_os = "linux")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let win = window.clone();
        window
            .run_on_main_thread(move || {
                use gdk::prelude::SeatExt as _;
                use gtk::prelude::WidgetExt;
                let mut ok = !grab;
                if let Ok(gtk_win) = win.gtk_window() {
                    let display = WidgetExt::display(&gtk_win);
                    if let Some(seat) = display.default_seat() {
                        if grab {
                            ok = WidgetExt::window(&gtk_win).is_some_and(|gdk_win| {
                                seat.grab(
                                    &gdk_win,
                                    gdk::SeatCapabilities::KEYBOARD,
                                    true,
                                    None,
                                    None,
                                    None,
                                ) == gdk::GrabStatus::Success
                            });
                        } else {
                            seat.ungrab();
                        }
                    }
                }
                let _ = tx.send(ok);
            })
            .map_err(|e| e.to_string())?;
        // Shortcuts stay local: the user is told once
        match rx.await {
            Ok(true) => Ok(()),
            _ => Err("err.desktop.keyboardGrab".into()),
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = window;
        if grab {
            Err("err.desktop.keyboardGrab".into())
        } else {
            Ok(())
        }
    }
}

#[tauri::command]
pub fn wol_wake(mac: String, broadcast: Option<String>, port: Option<u16>) -> CmdResult<()> {
    let mac_bytes = parse_wol_mac(&mac)?;
    let packet = build_wol_magic_packet(&mac_bytes);
    let bcast = broadcast
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("255.255.255.255");
    let port = port.unwrap_or(9);
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").map_err(|e| e.to_string())?;
    socket.set_broadcast(true).map_err(|e| e.to_string())?;
    socket
        .send_to(&packet, (bcast, port))
        .map_err(|e| e.to_string())?;
    Ok(())
}

// ---------- Native OS Clipboard Bridge (bypasses WebKitGTK permission denials) ----------

const CLIPBOARD_HELPER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

/// Waits for a spawned clipboard helper at most `timeout`, killing and reaping it on timeout so a
/// stuck helper neither blocks the caller nor leaves a zombie. Returns the exit status only when
/// the child finished on its own.
fn wait_child_bounded(
    child: &mut std::process::Child,
    timeout: std::time::Duration,
) -> Option<std::process::ExitStatus> {
    let deadline = std::time::Instant::now() + timeout;
    // Most helpers are done within a few milliseconds.
    let mut pause = std::time::Duration::from_millis(1);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status),
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(pause);
                pause = (pause * 2).min(std::time::Duration::from_millis(20));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

/// Writes `input` to a clipboard helper and waits for it; true when it succeeded in time. The write has its own
/// thread: a helper that does not read would otherwise block the caller for good.
fn feed_child_bounded(child: &mut std::process::Child, input: Vec<u8>) -> bool {
    use std::io::Write as _;
    if let Some(mut stdin) = child.stdin.take() {
        std::thread::spawn(move || stdin.write_all(&input));
    }
    wait_child_bounded(child, CLIPBOARD_HELPER_TIMEOUT).is_some_and(|s| s.success())
}

/// Spawns a command with stdout piped, drains stdout on a reader thread so a full pipe cannot
/// block the helper, and waits at most `timeout` (killing and reaping on timeout). `max_bytes`
/// rejects oversized output. Err is only a spawn/pipe setup failure; Ok(None) means the child
/// timed out or its output was unusable.
fn read_command_output_bounded(
    command: &mut std::process::Command,
    timeout: std::time::Duration,
    max_bytes: Option<usize>,
) -> std::io::Result<Option<(std::process::ExitStatus, Vec<u8>)>> {
    use std::io::Read as _;
    use std::process::Stdio;
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = command.spawn()?;
    let Some(mut stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Ok(None);
    };
    let reader = std::thread::spawn(move || -> Option<Vec<u8>> {
        let mut out = Vec::new();
        match max_bytes {
            Some(limit) => {
                stdout
                    .take(limit.saturating_add(1) as u64)
                    .read_to_end(&mut out)
                    .ok()?;
                (out.len() <= limit).then_some(out)
            }
            None => {
                stdout.read_to_end(&mut out).ok()?;
                Some(out)
            }
        }
    });
    let Some(status) = wait_child_bounded(&mut child, timeout) else {
        return Ok(None);
    };
    let Some(out) = reader.join().ok().flatten() else {
        return Ok(None);
    };
    Ok(Some((status, out)))
}

#[cfg(target_os = "linux")]
fn run_write_cmd(cmd: &str, args: &[&str], text: &str) -> bool {
    let Ok(mut child) = std::process::Command::new(cmd)
        .args(args)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
    else {
        return false;
    };
    feed_child_bounded(&mut child, text.as_bytes().to_vec())
}

/// Windows PowerShell reads its pipe in the console code page; base64 of the UTF-8 text survives it.
#[cfg(windows)]
const POWERSHELL_CLIPBOARD_WRITE: &str = "Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString(\
    [Convert]::FromBase64String([Console]::In.ReadToEnd())))";

/// The clipboard's text straight from Win32: starting PowerShell takes longer than the V of a quick Ctrl+V.
#[cfg(windows)]
fn windows_clipboard_text() -> Result<String, String> {
    use windows::Win32::Foundation::HGLOBAL;
    use windows::Win32::System::DataExchange::{
        CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
    };
    use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};
    // SAFETY: no preconditions.
    if unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT.0) }.is_err() {
        return Ok(String::new());
    }
    // Another program may hold the clipboard for a moment.
    let mut tries = 0;
    // SAFETY: opened without an owner window and closed below on every path.
    while let Err(e) = unsafe { OpenClipboard(None) } {
        tries += 1;
        if tries == 10 {
            return Err(e.to_string());
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    // SAFETY: the clipboard is open; the handle stays valid until CloseClipboard and is read within GlobalSize.
    let text = unsafe {
        GetClipboardData(CF_UNICODETEXT.0)
            .map_err(|e| e.to_string())
            .map(|handle| {
                let memory = HGLOBAL(handle.0);
                let units = GlobalSize(memory) / 2;
                let data = GlobalLock(memory).cast::<u16>();
                if data.is_null() {
                    return String::new();
                }
                let wide = std::slice::from_raw_parts(data, units);
                let end = wide.iter().position(|c| *c == 0).unwrap_or(units);
                let text = String::from_utf16_lossy(&wide[..end]);
                let _ = GlobalUnlock(memory);
                text
            })
    };
    // SAFETY: opened above.
    let _ = unsafe { CloseClipboard() };
    text
}

/// GNOME's clipboard through GTK: wl-paste would take the keyboard focus from the remote screen there. The
/// flag tells whether the clipboard holds anything at all.
#[cfg(target_os = "linux")]
async fn gtk_clipboard_text(app: &AppHandle) -> CmdResult<(String, bool)> {
    let (tx, rx) = oneshot::channel();
    app.run_on_main_thread(move || {
        let clipboard = gtk::Clipboard::get(&gdk::SELECTION_CLIPBOARD);
        clipboard.request_text(move |clipboard, text| {
            if let Some(text) = text {
                let _ = tx.send((text.to_string(), true));
                return;
            }
            clipboard.request_contents(&gdk::Atom::intern("TARGETS"), move |_, targets| {
                let _ = tx.send((String::new(), targets.length() > 0));
            });
        });
    })
    .map_err(|e| e.to_string())?;
    tokio::time::timeout(CLIPBOARD_HELPER_TIMEOUT, rx)
        .await
        .ok()
        .and_then(Result::ok)
        .ok_or_else(|| "clipboard not available".into())
}

/// The clipboard's text, and whether it holds something else (an image, files) when there is none.
pub(crate) async fn read_os_clipboard_kind(app: &AppHandle) -> CmdResult<(String, bool)> {
    #[cfg(target_os = "linux")]
    if clipboard_helper().is_none() {
        let (text, any) = gtk_clipboard_text(app).await?;
        let other = text.is_empty() && any;
        return Ok((text, other));
    }
    let _ = app;
    tokio::task::spawn_blocking(|| {
        let text = os_clipboard_read()?;
        let other = text.is_empty() && os_clipboard_has_data();
        Ok((text, other))
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) async fn read_os_clipboard(app: &AppHandle) -> CmdResult<String> {
    Ok(read_os_clipboard_kind(app).await?.0)
}

fn os_clipboard_has_data() -> bool {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        os_clipboard_types().is_some_and(|types| !types.trim().is_empty())
    }
    #[cfg(windows)]
    {
        // SAFETY: no preconditions.
        unsafe { windows::Win32::System::DataExchange::CountClipboardFormats() > 0 }
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        false
    }
}

pub(crate) fn os_clipboard_read() -> Result<String, String> {
    #[cfg(target_os = "linux")]
    {
        let mut any_helper = false;
        let mut try_read = |cmd: &str, args: &[&str]| -> Option<String> {
            match run_helper_cmd_checked(cmd, args) {
                HelperCmd::Output(text) => {
                    any_helper = true;
                    Some(text)
                }
                HelperCmd::Failed => {
                    any_helper = true;
                    None
                }
                HelperCmd::NotFound => None,
            }
        };
        let has_wayland = std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty());
        if has_wayland
            && let Some(text) = try_read(
                "wl-paste",
                &["--no-newline", "--type", "text/plain;charset=utf-8"],
            )
            .or_else(|| try_read("wl-paste", &["--no-newline", "--type", "text/plain"]))
            .or_else(|| try_read("wl-paste", &["--no-newline", "--type", "UTF8_STRING"]))
        {
            return Ok(text);
        }
        if let Some(text) = try_read("xclip", &["-selection", "clipboard", "-o"])
            .or_else(|| try_read("xsel", &["--clipboard", "--output"]))
        {
            return Ok(text);
        }
        if any_helper {
            Ok(String::new())
        } else {
            Err("clipboard helper not available".into())
        }
    }
    #[cfg(target_os = "macos")]
    {
        let mut cmd = std::process::Command::new("pbpaste");
        match read_command_output_bounded(&mut cmd, CLIPBOARD_HELPER_TIMEOUT, None)
            .map_err(|e| e.to_string())?
        {
            Some((_, stdout)) => Ok(String::from_utf8_lossy(&stdout).into_owned()),
            None => Err("clipboard helper not available".into()),
        }
    }
    #[cfg(windows)]
    {
        windows_clipboard_text()
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        Err("unsupported platform".into())
    }
}

pub(crate) fn os_clipboard_write(text: &str) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let has_wayland = std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty());
        if has_wayland && run_write_cmd("wl-copy", &["--type", "text/plain;charset=utf-8"], text) {
            return Ok(());
        }
        if run_write_cmd("xclip", &["-selection", "clipboard", "-i"], text)
            || run_write_cmd("xsel", &["--clipboard", "--input"], text)
        {
            return Ok(());
        }
        Err("clipboard helper not available".into())
    }
    #[cfg(target_os = "macos")]
    {
        let mut child = std::process::Command::new("pbcopy")
            .stdin(std::process::Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())?;
        feed_child_bounded(&mut child, text.as_bytes().to_vec())
            .then_some(())
            .ok_or_else(|| "clipboard helper failed".into())
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt as _;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut child = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", POWERSHELL_CLIPBOARD_WRITE])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(std::process::Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())?;
        let input = base64::engine::general_purpose::STANDARD.encode(text);
        feed_child_bounded(&mut child, input.into_bytes())
            .then_some(())
            .ok_or_else(|| "clipboard helper failed".into())
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        let _ = text;
        Err("unsupported platform".into())
    }
}

/// Clipboard types password managers add to mark text that clipboard histories must not keep.
const CONCEALED_TYPES: [&str; 3] = [
    "x-kde-passwordManagerHint",
    "org.nspasteboard.ConcealedType",
    "org.nspasteboard.TransientType",
];

/// Whether the OS clipboard is marked as concealed by a password manager. Only the type list is read, never the
/// text. Err when the check cannot run: the caller then treats the clipboard as concealed.
pub(crate) fn os_clipboard_concealed() -> Result<bool, String> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        let types = os_clipboard_types().ok_or("clipboard types not available")?;
        Ok(types.lines().any(|l| CONCEALED_TYPES.contains(&l.trim())))
    }
    #[cfg(windows)]
    {
        use windows::Win32::System::DataExchange::{
            IsClipboardFormatAvailable, RegisterClipboardFormatW,
        };
        let _ = CONCEALED_TYPES;
        // SAFETY: plain Win32 calls with a static, null-terminated UTF-16 name.
        let format = unsafe {
            RegisterClipboardFormatW(windows::core::w!(
                "ExcludeClipboardContentFromMonitorProcessing"
            ))
        };
        if format == 0 {
            return Err("clipboard format not registered".into());
        }
        // SAFETY: the format id comes from RegisterClipboardFormatW.
        Ok(unsafe { IsClipboardFormatAvailable(format) }.is_ok())
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        let _ = CONCEALED_TYPES;
        Err("unsupported platform".into())
    }
}

/// Which helper may read the clipboard's type list without disturbing the user. On Wayland, wl-paste needs the
/// data-control protocol to read without focus; GNOME (Mutter) lacks it, so wl-paste would briefly map a surface and
/// steal focus on every paste. There no helper is used (None): the type check fails closed and text comes from GTK.
#[cfg(target_os = "linux")]
#[derive(Debug, PartialEq)]
enum TypesHelper {
    WlPaste,
    Xclip,
}

#[cfg(target_os = "linux")]
fn types_helper(wayland_display: Option<&str>, desktop: Option<&str>) -> Option<TypesHelper> {
    if wayland_display.is_none_or(str::is_empty) {
        return Some(TypesHelper::Xclip);
    }
    // shortcut: GNOME is the known compositor without data-control; others are trusted until reported otherwise
    let gnome = desktop.is_some_and(|d| d.split(':').any(|x| x.eq_ignore_ascii_case("gnome")));
    (!gnome).then_some(TypesHelper::WlPaste)
}

#[cfg(target_os = "linux")]
fn clipboard_helper() -> Option<TypesHelper> {
    let wayland = std::env::var("WAYLAND_DISPLAY").ok();
    let desktop = std::env::var("XDG_CURRENT_DESKTOP").ok();
    types_helper(wayland.as_deref(), desktop.as_deref())
}

#[cfg(target_os = "linux")]
fn os_clipboard_types() -> Option<String> {
    match clipboard_helper()? {
        TypesHelper::WlPaste => run_helper_cmd("wl-paste", &["--list-types"]),
        TypesHelper::Xclip => {
            run_helper_cmd("xclip", &["-selection", "clipboard", "-t", "TARGETS", "-o"])
        }
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
enum HelperCmd {
    Output(String),
    Failed,
    NotFound,
}

/// Runs a clipboard helper and distinguishes missing binaries from non-zero exits or 3 s timeouts
/// (a clipboard owner that does not answer would otherwise hang a blocking thread on every paste).
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn run_helper_cmd_checked(cmd: &str, args: &[&str]) -> HelperCmd {
    let mut command = std::process::Command::new(cmd);
    command.args(args);
    match read_command_output_bounded(&mut command, CLIPBOARD_HELPER_TIMEOUT, None) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => HelperCmd::NotFound,
        Err(_) | Ok(None) => HelperCmd::Failed,
        Ok(Some((status, out))) if status.success() => {
            HelperCmd::Output(String::from_utf8_lossy(&out).into_owned())
        }
        Ok(Some(_)) => HelperCmd::Failed,
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn run_helper_cmd(cmd: &str, args: &[&str]) -> Option<String> {
    match run_helper_cmd_checked(cmd, args) {
        HelperCmd::Output(s) => Some(s),
        HelperCmd::Failed | HelperCmd::NotFound => None,
    }
}

#[cfg(target_os = "macos")]
fn os_clipboard_types() -> Option<String> {
    const JXA: &str = "ObjC.import('AppKit'); const t = $.NSPasteboard.generalPasteboard.types; \
        const out = []; for (let i = 0; i < t.count; i++) out.push(ObjC.unwrap(t.objectAtIndex(i))); out.join('\\n')";
    run_helper_cmd("osascript", &["-l", "JavaScript", "-e", JXA])
}

#[tauri::command]
pub async fn clipboard_concealed() -> CmdResult<bool> {
    tokio::task::spawn_blocking(os_clipboard_concealed)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn desktop_clipboard_read(app: AppHandle) -> CmdResult<String> {
    read_os_clipboard(&app).await
}

#[tauri::command]
pub async fn desktop_clipboard_write(text: String) -> CmdResult<()> {
    tokio::task::spawn_blocking(move || os_clipboard_write(&text))
        .await
        .map_err(|e| e.to_string())?
}

/// Announces the local clipboard to the server if its text changed. True: it holds something that cannot be
/// pasted there (an image, files); text announced before is withdrawn, so an old text is not pasted instead.
#[tauri::command]
pub async fn rdp_sync_os_clipboard(
    app: AppHandle,
    state: State<'_, RdpManager>,
    conn_id: String,
) -> CmdResult<bool> {
    {
        let sessions = state.sessions.lock().unwrap();
        let s = sessions.get(&conn_id).ok_or("err.rdp.notFound")?;
        if s.view_only || !s.clipboard {
            return Ok(false);
        }
    }
    let (text, other) = read_os_clipboard_kind(&app).await.unwrap_or_default();
    let unpastable = state.unpastable(&conn_id, other);
    if !text.is_empty() || other {
        state.send_control(&conn_id, RdpControl::ClipboardSyncIfChanged(text))?;
    }
    Ok(unpastable)
}

#[cfg(target_os = "linux")]
struct NativeAudioPlayer {
    sample_rate: u32,
    channels: u8,
    tx: Option<std::sync::mpsc::SyncSender<Vec<u8>>>,
    worker: Option<std::thread::JoinHandle<()>>,
    /// PCM bytes waiting to be written to the player; the limit is 250 ms like the web player.
    queued: Arc<std::sync::atomic::AtomicUsize>,
    max_queued: usize,
}

#[cfg(target_os = "linux")]
impl NativeAudioPlayer {
    fn start(sample_rate: u32, channels: u8) -> Option<Self> {
        use std::io::Write as _;
        let rate_str = sample_rate.to_string();
        let ch_str = channels.to_string();
        let rate_arg = format!("--rate={rate_str}");
        let ch_arg = format!("--channels={ch_str}");
        let mut child = std::process::Command::new("pw-cat")
            .args([
                "--playback",
                "--raw",
                "--rate",
                &rate_str,
                "--channels",
                &ch_str,
                "--format",
                "s16",
                "--latency",
                "40ms",
                "-",
            ])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .or_else(|_| {
                std::process::Command::new("paplay")
                    .args([
                        "--raw",
                        &rate_arg,
                        &ch_arg,
                        "--format=s16le",
                        "--latency-msec=40",
                    ])
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .spawn()
            })
            .ok()?;

        let mut stdin = child.stdin.take()?;
        let (tx, rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(64);
        let queued = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let worker_queued = queued.clone();
        let worker = std::thread::spawn(move || {
            while let Ok(pcm) = rx.recv() {
                let ok = stdin.write_all(&pcm).is_ok();
                worker_queued.fetch_sub(pcm.len(), std::sync::atomic::Ordering::AcqRel);
                if !ok {
                    break;
                }
            }
            drop(stdin);
            let _ = child.kill();
            let _ = child.wait();
        });
        Some(Self {
            sample_rate,
            channels,
            tx: Some(tx),
            worker: Some(worker),
            queued,
            max_queued: native_audio_budget(sample_rate, channels),
        })
    }

    /// A chunk is dropped when the queue exceeds 250 ms: latency does not build up.
    fn try_send(&self, pcm: Vec<u8>) -> Result<(), Vec<u8>> {
        use std::sync::atomic::Ordering;
        let Some(ref tx) = self.tx else {
            return Err(pcm);
        };
        let len = pcm.len();
        if self.queued.fetch_add(len, Ordering::AcqRel) + len > self.max_queued {
            self.queued.fetch_sub(len, Ordering::AcqRel);
            return Ok(());
        }
        match tx.try_send(pcm) {
            Ok(()) => Ok(()),
            Err(std::sync::mpsc::TrySendError::Full(_)) => {
                self.queued.fetch_sub(len, Ordering::AcqRel);
                Ok(())
            }
            Err(std::sync::mpsc::TrySendError::Disconnected(pcm)) => {
                self.queued.fetch_sub(len, Ordering::AcqRel);
                Err(pcm)
            }
        }
    }

    pub(crate) fn stop(mut self) {
        drop(self.tx.take());
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

/// Bytes in 250 ms of 16-bit PCM.
#[cfg(target_os = "linux")]
fn native_audio_budget(sample_rate: u32, channels: u8) -> usize {
    sample_rate as usize * channels as usize * 2 / 4
}

#[cfg(target_os = "linux")]
impl Drop for NativeAudioPlayer {
    fn drop(&mut self) {
        drop(self.tx.take());
    }
}

// The encoder reuses the last image instead of resending an unchanged frame.
type RecordingFrame = Option<(u16, u16, Vec<u8>)>;
pub(crate) type RecordingSender = mpsc::Sender<RecordingFrame>;

pub(crate) struct RdpRecorder {
    pub(crate) frame_tx: RecordingSender,
    worker: std::thread::JoinHandle<bool>,
}

// When the resolution changes, keep the first canvas size and the aspect ratio.
fn fit_recording_frame(
    data: &[u8],
    w: usize,
    h: usize,
    width: usize,
    height: usize,
    out: &mut Vec<u8>,
) {
    let draw_w = width.min((height * w / h).max(1));
    let draw_h = height.min((width * h / w).max(1));
    let left = (width - draw_w) / 2;
    let top = (height - draw_h) / 2;
    out.resize(width * height * 4, 0);
    out.fill(0);
    for y in 0..draw_h {
        let src = (y * h / draw_h) * w;
        let dst = (top + y) * width + left;
        for x in 0..draw_w {
            let from = 4 * (src + x * w / draw_w);
            let to = 4 * (dst + x);
            out[to..to + 4].copy_from_slice(&data[from..from + 4]);
        }
    }
}

impl RdpRecorder {
    pub(crate) fn check<R: tauri::Runtime>(
        slot: &mut Option<Self>,
        app: &AppHandle<R>,
        conn_id: &str,
    ) -> bool {
        let Some(rec) = slot.as_ref() else {
            return false;
        };
        if !rec.frame_tx.is_closed() && crate::vault::is_unlocked() {
            return true;
        }
        if let Some(rec) = slot.take() {
            if rec.frame_tx.is_closed() {
                tokio::task::spawn_blocking(move || rec.stop());
                let _ = app.emit("rdp-record-failed", conn_id);
            } else {
                // Locked: the video ends here, complete; the window asks how it went
                app.state::<RdpManager>().finish_recording(conn_id, rec);
            }
        }
        false
    }

    pub(crate) fn begin(
        slot: &mut Option<Self>,
        path: &str,
        width: u16,
        height: u16,
    ) -> CmdResult<()> {
        if slot.is_some() || !crate::vault::is_unlocked() {
            return Err("err.rdp.recordFailed".into());
        }
        *slot = Some(Self::start(path, width, height).map_err(|_| "err.rdp.recordFailed")?);
        Ok(())
    }

    pub(crate) fn finish(recorder: Option<Self>, reply: RecordReply) {
        tokio::task::spawn_blocking(move || {
            let result = if recorder.is_some_and(Self::stop) {
                Ok(())
            } else {
                Err("err.rdp.recordFailed".into())
            };
            let _ = reply.send(result);
        });
    }

    pub(crate) fn start(path: &str, width: u16, height: u16) -> Result<Self, String> {
        use std::io::Write as _;
        if width == 0 || height == 0 {
            return Err("invalid video dimensions".into());
        }
        let size_arg = format!("{width}x{height}");
        let mut cmd = std::process::Command::new("ffmpeg");
        cmd.args([
            "-n",
            "-loglevel",
            "error",
            "-f",
            "rawvideo",
            "-pixel_format",
            "rgb0",
            "-video_size",
            &size_arg,
            "-framerate",
            "15",
            "-use_wallclock_as_timestamps",
            "1",
            "-i",
            "pipe:0",
            "-vf",
            "pad=ceil(iw/2)*2:ceil(ih/2)*2",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            path,
        ])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt as _;
            cmd.creation_flags(0x0800_0000);
        }
        let mut child = cmd.spawn().map_err(|e| format!("ffmpeg: {e}"))?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| "ffmpeg stdin unavailable".to_string())?;
        let (frame_tx, mut frame_rx) = mpsc::channel::<RecordingFrame>(2);
        let worker = std::thread::spawn(move || {
            let mut wrote = false;
            let mut failed = false;
            let mut last = Vec::new();
            while let Some(update) = frame_rx.blocking_recv() {
                let Some((w, h, frame)) = update else {
                    if !last.is_empty() && stdin.write_all(&last).is_err() {
                        failed = true;
                        break;
                    }
                    continue;
                };
                if w == 0 || h == 0 || frame.len() != usize::from(w) * usize::from(h) * 4 {
                    failed = true;
                    break;
                }
                last = if (w, h) == (width, height) {
                    frame
                } else {
                    fit_recording_frame(
                        &frame,
                        w.into(),
                        h.into(),
                        width.into(),
                        height.into(),
                        &mut last,
                    );
                    last
                };
                if stdin.write_all(&last).is_err() {
                    failed = true;
                    break;
                }
                wrote = true;
            }
            drop(stdin);
            child.wait().is_ok_and(|s| s.success()) && wrote && !failed
        });
        Ok(Self { frame_tx, worker })
    }

    pub(crate) fn stop(self) -> bool {
        drop(self.frame_tx);
        self.worker.join().unwrap_or(false)
    }
}

fn ffmpeg_available() -> bool {
    let mut cmd = std::process::Command::new("ffmpeg");
    cmd.args(["-hide_banner", "-encoders"]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt as _;
        cmd.creation_flags(0x0800_0000);
    }
    let Ok(Some((status, stdout))) =
        read_command_output_bounded(&mut cmd, CLIPBOARD_HELPER_TIMEOUT, None)
    else {
        return false;
    };
    status.success()
        && String::from_utf8_lossy(&stdout)
            .lines()
            .any(|line| line.split_whitespace().nth(1) == Some("libx264"))
}

#[tauri::command]
pub async fn rdp_record_start(
    state: State<'_, RdpManager>,
    conn_id: String,
    path: String,
) -> CmdResult<()> {
    let trimmed = path.trim().to_string();
    if trimmed.is_empty() || crate::profiles::is_unc_path(&trimmed) {
        return Err("err.common.invalidPath".into());
    }
    let has_ffmpeg = tokio::task::spawn_blocking(ffmpeg_available)
        .await
        .unwrap_or(false);
    if !has_ffmpeg {
        return Err("desktop.recordUnsupported".into());
    }
    if !std::path::Path::new(&trimmed).is_absolute() || !trimmed.to_lowercase().ends_with(".mp4") {
        return Err("err.common.invalidPath".into());
    }
    // A result nobody asked for belongs to an older recording
    state.ended_recordings.lock().unwrap().remove(&conn_id);
    let (reply, result) = tokio::sync::oneshot::channel();
    state.send_control(
        &conn_id,
        RdpControl::StartRecord {
            path: trimmed,
            reply,
        },
    )?;
    result.await.map_err(|_| "err.rdp.closed")?
}

#[tauri::command]
pub async fn rdp_record_stop(state: State<'_, RdpManager>, conn_id: String) -> CmdResult<()> {
    let (reply, result) = oneshot::channel();
    let stopped = match state.send_control(&conn_id, RdpControl::StopRecord(reply)) {
        Ok(()) => result
            .await
            .unwrap_or_else(|_| Err("err.rdp.closed".into())),
        Err(e) => Err(e),
    };
    // Looked up last: the session may have ended the recording itself (closed, or the vault locked) just before
    let ended = state.ended_recordings.lock().unwrap().remove(&conn_id);
    match ended {
        Some(result) => result.await.map_err(|_| "err.rdp.closed")?,
        None => stopped,
    }
}

pub(crate) fn sanitize_capture_filename(filename: &str) -> Result<String, String> {
    let normalized = filename.replace('\\', "/");
    let safe = std::path::Path::new(&normalized)
        .file_name()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "." && *s != ".." && !s.contains('\0'))
        .ok_or_else(|| "invalid capture filename".to_string())?;
    Ok(safe.to_string())
}

#[tauri::command]
pub async fn desktop_resolve_capture_path(
    app: AppHandle,
    kind: String,
    filename: String,
    custom_dir: Option<String>,
) -> CmdResult<String> {
    let safe_name = sanitize_capture_filename(&filename)?;
    let dir = if let Some(d) = custom_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        std::path::PathBuf::from(d)
    } else if kind == "screenshot" {
        app.path()
            .picture_dir()
            .or_else(|_| app.path().home_dir())
            .map_err(|e| e.to_string())?
            .join("XAXA Terminal")
    } else {
        app.path()
            .video_dir()
            .or_else(|_| app.path().home_dir())
            .map_err(|e| e.to_string())?
            .join("XAXA Terminal")
    };
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| e.to_string())?;
    Ok(dir.join(safe_name).to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn desktop_save_bytes(path: String, data_base64: String) -> CmdResult<()> {
    const MAX_BYTES: usize = 32 * 1024 * 1024;
    let trimmed = path.trim();
    if trimmed.is_empty()
        || crate::profiles::is_unc_path(trimmed)
        || !std::path::Path::new(trimmed).is_absolute()
    {
        return Err("err.common.invalidPath".into());
    }
    if data_base64.len() > (MAX_BYTES / 3 + 1) * 4 {
        return Err("err.fs.tooBig".into());
    }
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_base64.as_bytes())
        .map_err(|e| e.to_string())?;
    if bytes.len() > MAX_BYTES {
        return Err("err.fs.tooBig".into());
    }
    tokio::fs::write(trimmed, bytes)
        .await
        .map_err(|e| e.to_string())
}

type CaptureFile = Arc<tokio::sync::Mutex<tokio::fs::File>>;

/// Browser (MediaRecorder) recordings written to disk chunk by chunk, keyed by an opaque id.
static CAPTURE_FILES: std::sync::LazyLock<StdMutex<HashMap<String, CaptureFile>>> =
    std::sync::LazyLock::new(Default::default);

fn capture_file(id: &str) -> CmdResult<CaptureFile> {
    CAPTURE_FILES
        .lock()
        .unwrap()
        .get(id)
        .cloned()
        .ok_or_else(|| "err.rdp.recordFailed".into())
}

/// The lock ends browser recordings, but their last chunk only arrives after it: without that the file may not play.
const CAPTURE_LOCK_GRACE: Duration = Duration::from_secs(10);

/// Closes the files that their window has not closed by itself after `grace`.
async fn close_captures(ids: Vec<String>, grace: Duration) {
    tokio::time::sleep(grace).await;
    for id in ids {
        let _ = desktop_record_close(id).await;
    }
}

/// Opens a new `.webm`/`.mp4` file for a browser recording; never overwrites an existing file.
#[tauri::command]
pub async fn desktop_record_open(path: String) -> CmdResult<String> {
    let trimmed = path.trim();
    if trimmed.is_empty() || crate::profiles::is_unc_path(trimmed) {
        return Err("err.common.invalidPath".into());
    }
    let path = std::path::PathBuf::from(trimmed);
    let ext_ok = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("webm") || e.eq_ignore_ascii_case("mp4"));
    if !path.is_absolute() || !ext_ok {
        return Err("err.common.invalidPath".into());
    }
    let file = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .await
        .map_err(|_| "err.rdp.recordFailed")?;
    let id = uuid::Uuid::new_v4().simple().to_string();
    let mut files = CAPTURE_FILES.lock().unwrap();
    if !crate::vault::desktop_visible() {
        return Err("err.vault.locked".into());
    }
    files.insert(id.clone(), Arc::new(tokio::sync::Mutex::new(file)));
    Ok(id)
}

/// Appends one recorder chunk (raw IPC body) to the file named by the `x-record-id` header.
#[tauri::command]
pub async fn desktop_record_write(request: tauri::ipc::Request<'_>) -> CmdResult<()> {
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("err.rdp.recordFailed".into());
    };
    if data.len() > 32 * 1024 * 1024 {
        return Err("err.rdp.recordFailed".into());
    }
    let id = request
        .headers()
        .get("x-record-id")
        .and_then(|v| v.to_str().ok())
        .ok_or("err.rdp.recordFailed")?;
    let file = capture_file(id)?;
    file.lock()
        .await
        .write_all(data)
        .await
        .map_err(|_| "err.rdp.recordFailed".into())
}

/// Flushes and closes a browser recording; the file stays on disk even if the flush fails.
#[tauri::command]
pub async fn desktop_record_close(id: String) -> CmdResult<()> {
    let file = capture_file(&id)?;
    CAPTURE_FILES.lock().unwrap().remove(&id);
    let mut f = file.lock().await;
    f.flush().await.map_err(|_| "err.rdp.recordFailed")?;
    f.sync_all()
        .await
        .map_err(|_| "err.rdp.recordFailed".into())
}

pub(crate) fn os_clipboard_write_png(bytes: &[u8]) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let try_cmd = |cmd: &str, args: &[&str]| -> bool {
            let Ok(mut child) = std::process::Command::new(cmd)
                .args(args)
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
            else {
                return false;
            };
            feed_child_bounded(&mut child, bytes.to_vec())
        };
        let has_wayland = std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty());
        if has_wayland && try_cmd("wl-copy", &["--type", "image/png"]) {
            return Ok(());
        }
        if try_cmd(
            "xclip",
            &["-selection", "clipboard", "-t", "image/png", "-i"],
        ) {
            return Ok(());
        }
        Err("clipboard image helper not available".into())
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = bytes;
        Err("use browser clipboard".into())
    }
}

#[cfg(target_os = "linux")]
fn run_helper_cmd_bytes(cmd: &str, args: &[&str], max_bytes: usize) -> Option<Vec<u8>> {
    let mut command = std::process::Command::new(cmd);
    command.args(args);
    match read_command_output_bounded(&mut command, CLIPBOARD_HELPER_TIMEOUT, Some(max_bytes)) {
        Ok(Some((status, out))) if status.success() => Some(out),
        _ => None,
    }
}

pub(crate) fn os_clipboard_read_image() -> Result<Option<String>, String> {
    #[cfg(target_os = "linux")]
    {
        use base64::Engine as _;
        const MAX_IMAGE_BYTES: usize = 12 * 1024 * 1024;
        const PNG_SIG: &[u8] = b"\x89PNG\r\n\x1a\n";
        let has_wayland = std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty());
        let bytes = if has_wayland {
            run_helper_cmd_bytes("wl-paste", &["--type", "image/png"], MAX_IMAGE_BYTES)
        } else {
            None
        }
        .or_else(|| {
            run_helper_cmd_bytes(
                "xclip",
                &["-selection", "clipboard", "-t", "image/png", "-o"],
                MAX_IMAGE_BYTES,
            )
        });
        match bytes {
            Some(b) if b.starts_with(PNG_SIG) => {
                Ok(Some(base64::engine::general_purpose::STANDARD.encode(&b)))
            }
            _ => Ok(None),
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        Ok(None)
    }
}

#[tauri::command]
pub async fn desktop_clipboard_read_image() -> CmdResult<Option<String>> {
    tokio::task::spawn_blocking(os_clipboard_read_image)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn desktop_clipboard_write_png(data_base64: String) -> CmdResult<()> {
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_base64.as_bytes())
        .map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || os_clipboard_write_png(&bytes))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
pub(crate) use tests::tls_fixture;

#[cfg(test)]
mod tests {
    #[test]
    fn a_tab_switch_does_not_announce_the_same_text_again() {
        let mut clip = SyncedText::default();
        assert!(clip.differs("a"));
        clip.set(Some("a".into()));
        clip.pause();
        assert!(clip.text.is_none(), "the server must not fetch it now");
        clip.pause();
        assert!(!clip.differs("a"));
        assert_eq!(clip.text.as_deref(), Some("a"));
        clip.pause();
        assert!(clip.differs("b"));
        // Withdrawn from the server: the same text is announced again.
        clip.set(None);
        assert!(clip.differs("a"));
    }

    /// "a" was synced, "b" sent by hand while the sync was off, then "a" copied again: the server has "b".
    #[test]
    fn text_sent_while_the_sync_is_off_is_fetched_once_and_announced_again() {
        for local in ["a", "b"] {
            let mut clip = SyncedText::default();
            clip.set(Some("a".into()));
            clip.pause();
            clip.send("b".into(), false);
            assert_eq!(clip.fetch().as_deref(), Some("b"));
            assert_eq!(clip.fetch(), None);
            assert!(clip.differs(local));
        }
        let mut clip = SyncedText::default();
        clip.send("b".into(), true);
        assert_eq!(clip.fetch(), clip.fetch());
        assert!(!clip.differs("b"));
    }

    #[test]
    fn text_sent_before_the_channel_is_open_is_announced_when_it_opens() {
        let mut clip = SyncedText::default();
        assert!(!clip.announced_on_open(true));
        clip.send("a".into(), true);
        assert!(clip.announced_on_open(true));
        clip.send("b".into(), false);
        assert!(clip.announced_on_open(false));
        assert_eq!(clip.fetch().as_deref(), Some("b"));
        // Only synced text: not announced while the sync is off.
        clip.set(Some("c".into()));
        assert!(!clip.announced_on_open(false));
    }

    #[test]
    fn an_answer_asked_for_before_the_tab_was_left_is_taken_over_once_and_soon() {
        let now = std::time::Instant::now();
        let mut remote = RemoteText::default();
        assert!(remote.copied(true, true));
        remote.pause(true, true, now);
        // Switching on between other tabs does not start the time again.
        remote.pause(false, true, now + LATE_CLIPBOARD / 2);
        assert_eq!(remote.late_until, Some(now + LATE_CLIPBOARD));
        assert!(remote.answered(false, true, now + LATE_CLIPBOARD / 2));
        assert!(!remote.missed);
        assert!(!remote.answered(false, true, now), "only once");

        // Too late, or the sync was turned off instead: fetched when the user is back.
        for (leaving, after) in [(true, LATE_CLIPBOARD), (false, LATE_CLIPBOARD / 2)] {
            let mut remote = RemoteText::default();
            remote.copied(true, true);
            remote.pause(true, leaving, now);
            assert!(!remote.answered(false, true, now + after));
            assert!(remote.missed);
        }

        // Two copies right before leaving: only the newest counts.
        let mut remote = RemoteText::default();
        remote.copied(true, true);
        remote.copied(true, true);
        remote.pause(true, true, now);
        assert!(!remote.answered(false, true, now));
        assert!(remote.answered(false, true, now));
        assert!(!remote.missed);
    }

    #[test]
    fn nothing_is_taken_over_while_the_vault_is_locked() {
        let now = std::time::Instant::now();
        for leave in [false, true] {
            let mut remote = RemoteText::default();
            remote.copied(true, true);
            if leave {
                remote.pause(true, true, now);
            }
            assert!(!remote.answered(!leave, false, now));
            assert!(remote.missed, "fetched when the user is back");
            assert_eq!(remote.late_until, None);
        }
        // The FreeRDP engine asks this directly.
        let until = now + LATE_CLIPBOARD;
        assert!(!may_take_text(false, true, &mut Some(until), now));
        assert!(!may_take_text(false, false, &mut Some(until), now));
        assert!(may_take_text(true, false, &mut Some(until), now));
        assert!(!may_take_text(true, false, &mut Some(until), until));
        assert!(!may_take_text(true, false, &mut None, now));
    }

    #[test]
    fn turning_the_sync_off_ends_the_time_for_a_late_answer() {
        let now = std::time::Instant::now();
        let mut remote = RemoteText::default();
        remote.copied(true, true);
        remote.pause(true, true, now);
        // View only, a locked vault or the menu: the tab is already in the background.
        remote.pause(false, false, now);
        assert!(!remote.answered(false, true, now));
    }

    #[tokio::test]
    async fn view_only_gets_no_time_for_a_late_answer() {
        let mgr = RdpManager::default();
        let (input_tx, _rx) = mpsc::channel(8);
        let (control_tx, mut ctrl_rx) = mpsc::channel(32);
        mgr.sessions.lock().unwrap().insert(
            "r1".into(),
            RdpSessionHandle {
                input_tx,
                releases: Default::default(),
                redirects_devices: false,
                control_tx,
                on_frame: Arc::new(StdMutex::new(Channel::new(|_| Ok(())))),
                ws_tx: Arc::new(StdMutex::new(None)),
                ws_server: Arc::new(StdMutex::new(None)),
                mirrors: MirrorMap::default(),
                view_only: false,
                clipboard: true,
                server_image: false,
                session_task: tokio::spawn(async {}),
                owned_ssh_conn_id: None,
                target: rdp_cert_pin_key("win.example.com", 3389),
            },
        );
        let leave = || RdpControl::SetClipboard {
            enabled: false,
            leaving: true,
        };
        let mut sent = || match ctrl_rx.try_recv() {
            Ok(RdpControl::SetClipboard { enabled, leaving }) => (enabled, leaving),
            _ => panic!("no clipboard setting queued"),
        };
        mgr.send_control("r1", leave()).unwrap();
        assert_eq!(sent(), (false, true));
        mgr.set_view_only("r1", true).unwrap();
        assert_eq!(sent(), (false, false), "ends the time that is running");
        mgr.send_control("r1", leave()).unwrap();
        assert_eq!(sent(), (false, false));
    }

    #[test]
    fn a_background_tab_takes_over_nothing_that_was_copied_later() {
        let now = std::time::Instant::now();
        let mut remote = RemoteText::default();
        remote.pause(true, true, now);
        assert!(!remote.copied(true, false), "nothing is asked for");
        assert!(remote.missed);
        remote.copied(false, false);
        assert!(!remote.missed, "an image replaced the text");

        // The open request is answered with what was copied after leaving.
        remote.copied(true, true);
        remote.pause(true, true, now);
        remote.copied(true, false);
        assert!(!remote.answered(false, true, now));
        assert!(remote.missed);
        // Back in time: the answer counts again.
        let mut remote = RemoteText::default();
        remote.copied(true, true);
        remote.pause(true, true, now);
        assert!(remote.answered(true, true, now));
    }

    #[test]
    fn hidden_output_is_suppressed_and_shown_for_the_whole_desktop() {
        let encode = |visible| {
            let ShareDataPdu::SuppressOutput(pdu) = suppress_output(visible, 1920, 1080) else {
                panic!("wrong PDU");
            };
            ironrdp::core::encode_vec(&pdu).unwrap()
        };
        assert_eq!(encode(false), [0, 0, 0, 0]);
        assert_eq!(encode(true), [1, 0, 0, 0, 0, 0, 0, 0, 0x7f, 7, 0x37, 4]);
    }

    #[test]
    fn deliberate_ends_are_told_apart_from_lost_connections() {
        use ironrdp::pdu::rdp::server_error_info::{ErrorInfo, ProtocolIndependentCode as Code};
        let of =
            |code| deliberate_end_text(&ErrorInfo::ProtocolIndependentCode(code).description());
        assert_eq!(of(Code::LogoffByUser), Some("err.rdp.endedSignOut"));
        assert_eq!(
            of(Code::DisconnectedByOtherconnection),
            Some("err.rdp.endedOther")
        );
        assert_eq!(of(Code::IdleTimeout), Some("err.rdp.endedTimeLimit"));
        assert_eq!(of(Code::ServerDwmCrash), None);
        assert_eq!(deliberate_end_text("server initiated disconnect"), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn concealed_check_helper_follows_the_session() {
        use super::{TypesHelper::*, types_helper};
        // X11 (or no Wayland display): xclip, no focus needed
        assert_eq!(types_helper(None, Some("GNOME")), Some(Xclip));
        assert_eq!(types_helper(Some(""), Some("KDE")), Some(Xclip));
        // Wayland with data-control: wl-paste
        assert_eq!(types_helper(Some("wayland-0"), Some("KDE")), Some(WlPaste));
        assert_eq!(types_helper(Some("wayland-1"), Some("sway")), Some(WlPaste));
        assert_eq!(types_helper(Some("wayland-0"), None), Some(WlPaste));
        // GNOME on Wayland: nothing is spawned, the check is unavailable
        assert_eq!(types_helper(Some("wayland-0"), Some("GNOME")), None);
        assert_eq!(types_helper(Some("wayland-0"), Some("ubuntu:GNOME")), None);
        assert_eq!(types_helper(Some("wayland-0"), Some("pop:gnome")), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_hung_clipboard_helper_is_killed() {
        assert_eq!(
            super::run_helper_cmd("printf", &["a\nb"]).as_deref(),
            Some("a\nb")
        );
        assert_eq!(super::run_helper_cmd("false", &[]), None);
        let start = std::time::Instant::now();
        assert_eq!(super::run_helper_cmd("sleep", &["30"]), None);
        assert!(start.elapsed() < std::time::Duration::from_secs(10));
        // Clipboard text larger than the pipe buffer must not deadlock the helper.
        let big = super::run_helper_cmd("head", &["-c", "300000", "/dev/zero"]).unwrap();
        assert_eq!(big.len(), 300_000);
    }

    /// More text than fits in the pipe, for a helper that never reads it.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_clipboard_helper_that_does_not_read_is_given_up() {
        let text = "x".repeat(1_000_000);
        let start = std::time::Instant::now();
        assert!(!super::run_write_cmd("sleep", &["6"], &text));
        assert!(start.elapsed() < std::time::Duration::from_secs(5));
        assert!(super::run_write_cmd(
            "sh",
            &["-c", "test $(wc -c) = 1000000"],
            &text
        ));
        assert!(!super::run_write_cmd("false", &[], &text));
    }

    #[cfg(unix)]
    #[test]
    fn a_hung_clipboard_write_child_is_killed_and_reaped() {
        let spawn = |cmd: &str, args: &[&str]| {
            std::process::Command::new(cmd)
                .args(args)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .expect("spawn child")
        };

        // Normal success and failure exits keep their status.
        let mut ok = spawn("true", &[]);
        let status = super::wait_child_bounded(&mut ok, std::time::Duration::from_secs(3))
            .expect("short child exits");
        assert!(status.success());
        let mut fail = spawn("false", &[]);
        let status = super::wait_child_bounded(&mut fail, std::time::Duration::from_secs(3))
            .expect("short child exits");
        assert!(!status.success());

        // A hung helper is killed at the deadline instead of blocking forever, and reaped.
        let mut slow = spawn("sleep", &["30"]);
        #[cfg(target_os = "linux")]
        let pid = slow.id();
        let start = std::time::Instant::now();
        assert!(
            super::wait_child_bounded(&mut slow, std::time::Duration::from_millis(100)).is_none()
        );
        assert!(start.elapsed() < std::time::Duration::from_secs(2));
        #[cfg(target_os = "linux")]
        assert!(!std::path::Path::new(&format!("/proc/{pid}")).exists());
    }

    #[cfg(unix)]
    #[test]
    fn read_command_output_bounded_times_out_and_drains_large_output() {
        let run = |cmd: &str, args: &[&str], timeout: std::time::Duration, max: Option<usize>| {
            let mut command = std::process::Command::new(cmd);
            command.args(args);
            super::read_command_output_bounded(&mut command, timeout, max)
        };
        let ready = || std::time::Duration::from_secs(3);

        let (status, out) = run("sh", &["-c", "printf hello"], ready(), None)
            .expect("spawn")
            .expect("exit");
        assert!(status.success());
        assert_eq!(out, b"hello");

        // A hung command is killed at the deadline instead of blocking the reader.
        let start = std::time::Instant::now();
        assert!(
            run(
                "sleep",
                &["30"],
                std::time::Duration::from_millis(100),
                None
            )
            .expect("spawn")
            .is_none()
        );
        assert!(start.elapsed() < std::time::Duration::from_secs(2));

        // Output larger than the pipe buffer must be drained, not deadlock the child.
        let (status, big) = run("head", &["-c", "300000", "/dev/zero"], ready(), None)
            .expect("spawn")
            .expect("exit");
        assert!(status.success());
        assert_eq!(big.len(), 300_000);
        assert!(
            run("head", &["-c", "300000", "/dev/zero"], ready(), Some(1024))
                .expect("spawn")
                .is_none()
        );
    }

    use super::*;
    use crate::vnc::{OP_RECT, OP_RESIZE};

    #[tokio::test]
    async fn browser_recording_opens_only_new_video_files() {
        let dir = std::env::temp_dir().join(format!("xaxa-rec-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let ok = dir.join("a.webm").to_string_lossy().into_owned();
        assert!(desktop_record_open("rel.webm".into()).await.is_err());
        assert!(
            desktop_record_open(dir.join("a.txt").to_string_lossy().into_owned())
                .await
                .is_err()
        );
        let id = desktop_record_open(ok.clone()).await.unwrap();
        // An existing file is not overwritten
        assert!(desktop_record_open(ok.clone()).await.is_err());
        capture_file(&id)
            .unwrap()
            .lock()
            .await
            .write_all(b"chunk")
            .await
            .unwrap();
        desktop_record_close(id.clone()).await.unwrap();
        assert!(desktop_record_close(id).await.is_err());
        assert_eq!(std::fs::read(&ok).unwrap(), b"chunk");
        // After a lock: open for the last chunk, then closed also when the window never answers
        let late = dir.join("b.webm").to_string_lossy().into_owned();
        let id = desktop_record_open(late).await.unwrap();
        let closing = tokio::spawn(close_captures(vec![id.clone()], Duration::from_millis(200)));
        tokio::task::yield_now().await;
        assert!(capture_file(&id).is_ok());
        closing.await.unwrap();
        assert!(capture_file(&id).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Without a vault the recorder sees a locked one
    #[tokio::test]
    async fn a_lock_ends_the_recording_and_the_window_gets_its_result() {
        let app = tauri::test::mock_builder()
            .manage(RdpManager::default())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let (frame_tx, mut frame_rx) = mpsc::channel::<RecordingFrame>(2);
        let worker = std::thread::spawn(move || frame_rx.blocking_recv().is_none());
        let mut slot = Some(RdpRecorder { frame_tx, worker });
        assert!(!RdpRecorder::check(&mut slot, app.handle(), "r1"));
        assert!(slot.is_none(), "no frame can reach the file any more");
        rdp_record_stop(app.state(), "r1".into()).await.unwrap();
        assert!(rdp_record_stop(app.state(), "r1".into()).await.is_err());
    }

    #[test]
    fn mirror_region_filters_pixel_frames() {
        let r = FrameRegion {
            x: 1920,
            y: 0,
            w: 1280,
            h: 720,
        };
        let rect = |op: u8, x: u16, y: u16, w: u16, h: u16| {
            let mut f = vec![op];
            for v in [x, y, w, h] {
                f.extend_from_slice(&v.to_le_bytes());
            }
            f
        };
        let mut source = rect(1, 1919, 3, 2, 2);
        source.extend(0..16);
        let cropped = r.frame(&source).unwrap();
        assert_eq!(cropped[..9], rect(1, 1920, 3, 1, 2));
        assert_eq!(cropped[9..], [4, 5, 6, 7, 12, 13, 14, 15]);
        assert!(r.clipped(1920, 1080).is_none());
        assert_eq!(r.clipped(3200, 1080).unwrap().left, 1920);
        // Single rectangle and YUV: inside/outside the region, touching the edge
        assert!(!frame_hits_region(&rect(OP_RECT, 0, 0, 100, 100), &r));
        assert!(frame_hits_region(&rect(OP_RECT, 1900, 10, 30, 10), &r));
        assert!(!frame_hits_region(&rect(OP_RECT, 1820, 10, 100, 10), &r));
        assert!(!frame_hits_region(&rect(6, 1920, 720, 10, 10), &r));
        assert!(frame_hits_region(&rect(7, 3199, 719, 1, 1), &r));
        // A copy is filtered by its destination
        assert!(frame_hits_region(&rect(2, 2000, 0, 10, 10), &r));
        assert!(!frame_hits_region(&rect(2, 0, 0, 10, 10), &r));
        // Batch frame: the second tile, after the pixels, falls inside the region
        let mut batch = vec![5u8, 2, 0];
        batch.extend_from_slice(&rect(0, 0, 0, 1, 1)[1..]);
        batch.extend_from_slice(&[0; 4]);
        batch.extend_from_slice(&rect(0, 2000, 5, 1, 1)[1..]);
        batch.extend_from_slice(&[0; 4]);
        assert!(frame_hits_region(&batch, &r));
        let part = r.frame(&batch).unwrap();
        assert_eq!(&part[..3], &[5, 1, 0]);
        assert_eq!(part[3..], batch[15..]);
        let mut yuv = rect(6, 1918, 0, 4, 2);
        yuv.extend(0..12);
        let part = r.frame(&yuv).unwrap();
        assert_eq!(part[..9], rect(6, 1920, 0, 2, 2));
        assert_eq!(part[9..], [2, 3, 6, 7, 9, 11]);
        yuv[0] = 7;
        yuv.extend(12..24);
        let part = r.frame(&yuv).unwrap();
        assert_eq!(part[..9], rect(7, 1920, 0, 2, 2));
        assert_eq!(part[9..], [2, 3, 6, 7, 10, 11, 14, 15, 18, 19, 22, 23]);
        batch[1] = 1;
        assert!(!frame_hits_region(&batch, &r));
        // Frames without pixels and truncated frames go to every window
        assert!(frame_hits_region(&[OP_RESIZE, 0, 4, 0, 3], &r));
        assert!(frame_hits_region(&[OP_RECT, 1], &r));
    }

    #[test]
    fn recorder_validates_ffmpeg_exit_and_handles_resize() {
        if !ffmpeg_available() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.mp4");
        let path = path.to_str().unwrap();
        let rec = RdpRecorder::start(path, 64, 48).unwrap();
        rec.frame_tx
            .blocking_send(Some((64, 48, vec![0; 64 * 48 * 4])))
            .unwrap();
        rec.frame_tx
            .blocking_send(Some((48, 64, vec![255; 48 * 64 * 4])))
            .unwrap();
        rec.frame_tx.blocking_send(None).unwrap();
        assert!(rec.stop());
        let video = std::fs::read(path).unwrap();
        assert!(video.windows(4).any(|w| w == b"moov"));
        let duplicate = RdpRecorder::start(path, 64, 48).unwrap();
        let _ = duplicate
            .frame_tx
            .blocking_send(Some((64, 48, vec![0; 64 * 48 * 4])));
        for _ in 0..100 {
            if duplicate.frame_tx.is_closed() {
                break;
            }
            let _ = duplicate.frame_tx.try_send(None);
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(duplicate.frame_tx.is_closed());
        assert!(!duplicate.stop());
        assert_eq!(std::fs::read(path).unwrap(), video);
    }

    #[test]
    fn recording_keeps_aspect_ratio_and_clears_old_pixels() {
        let mut out = vec![255; 4 * 4 * 4];
        fit_recording_frame(&[1, 2, 3, 0, 4, 5, 6, 0], 2, 1, 4, 4, &mut out);
        assert_eq!(&out[..16], &[0; 16]);
        assert_eq!(
            &out[16..32],
            &[1, 2, 3, 0, 1, 2, 3, 0, 4, 5, 6, 0, 4, 5, 6, 0]
        );
        assert_eq!(&out[48..], &[0; 16]);
    }

    #[tokio::test]
    async fn stored_secret_is_typed_only_into_its_own_host() {
        let mgr = RdpManager::default();
        let (input_tx, _rx) = mpsc::channel(8);
        let (control_tx, _ctrl_rx) = mpsc::channel(32);
        mgr.sessions.lock().unwrap().insert(
            "r1".into(),
            RdpSessionHandle {
                input_tx,
                releases: Default::default(),
                redirects_devices: false,
                control_tx,
                on_frame: Arc::new(StdMutex::new(Channel::new(|_| Ok(())))),
                ws_tx: Arc::new(StdMutex::new(None)),
                ws_server: Arc::new(StdMutex::new(None)),
                mirrors: MirrorMap::default(),
                view_only: false,
                clipboard: true,
                server_image: false,
                session_task: tokio::spawn(async {}),
                owned_ssh_conn_id: None,
                target: rdp_cert_pin_key("win.example.com", 3389),
            },
        );
        assert!(mgr.connected_to("r1", "WIN.example.com", 3389));
        assert!(!mgr.connected_to("r1", "198.51.100.7", 3389));
        assert!(!mgr.connected_to("r1", "win.example.com", 3390));
        assert!(!mgr.connected_to("r2", "win.example.com", 3389));
    }

    #[tokio::test]
    async fn clipboard_text_is_queued_with_crlf() {
        let mgr = RdpManager::default();
        let (input_tx, _rx) = mpsc::channel(8);
        let (control_tx, mut ctrl_rx) = mpsc::channel(32);
        mgr.sessions.lock().unwrap().insert(
            "r1".into(),
            RdpSessionHandle {
                input_tx,
                releases: Default::default(),
                redirects_devices: false,
                control_tx,
                on_frame: Arc::new(StdMutex::new(Channel::new(|_| Ok(())))),
                ws_tx: Arc::new(StdMutex::new(None)),
                ws_server: Arc::new(StdMutex::new(None)),
                mirrors: MirrorMap::default(),
                view_only: false,
                clipboard: true,
                server_image: false,
                session_task: tokio::spawn(async {}),
                owned_ssh_conn_id: None,
                target: rdp_cert_pin_key("win.example.com", 3389),
            },
        );
        for text in ["a\nb", "a\r\nb"] {
            mgr.send_control("r1", RdpControl::ClipboardSend(text.into()))
                .unwrap();
            let Ok(RdpControl::ClipboardSend(sent)) = ctrl_rx.try_recv() else {
                panic!("no clipboard text queued");
            };
            assert_eq!(sent, "a\r\nb");
            mgr.send_control("r1", RdpControl::ClipboardSyncIfChanged(text.into()))
                .unwrap();
            let Ok(RdpControl::ClipboardSyncIfChanged(sent)) = ctrl_rx.try_recv() else {
                panic!("no clipboard text queued");
            };
            assert_eq!(sent, "a\r\nb");
        }
        // An image from the server can be pasted there; one copied here later, after some text, cannot.
        assert!(mgr.unpastable("r1", true));
        mgr.sessions
            .lock()
            .unwrap()
            .get_mut("r1")
            .unwrap()
            .server_image = true;
        assert!(!mgr.unpastable("r1", true));
        assert!(!mgr.unpastable("r1", false));
        assert!(mgr.unpastable("r1", true));
        // Grows past the limit only with CRLF
        assert!(
            mgr.send_control(
                "r1",
                RdpControl::ClipboardSend("\n".repeat(CLIPBOARD_LIMIT))
            )
            .is_err()
        );
        #[cfg(not(windows))]
        assert_eq!(local_line_ends("a\r\nb".into()), "a\nb");

        mgr.lock_session("r1");
        assert!(matches!(
            ctrl_rx.try_recv(),
            Ok(RdpControl::SetClipboard {
                enabled: false,
                leaving: false
            })
        ));
        assert!(matches!(
            ctrl_rx.try_recv(),
            Ok(RdpControl::SetOutputVisible(false))
        ));
    }

    #[tokio::test]
    async fn view_only_drops_input() {
        let mgr = RdpManager::default();
        let (input_tx, mut rx) = mpsc::channel(8);
        let (control_tx, _ctrl_rx) = mpsc::channel(32);
        mgr.sessions.lock().unwrap().insert(
            "r1".into(),
            RdpSessionHandle {
                input_tx,
                releases: Default::default(),
                redirects_devices: false,
                control_tx,
                on_frame: Arc::new(StdMutex::new(Channel::new(|_| Ok(())))),
                ws_tx: Arc::new(StdMutex::new(None)),
                ws_server: Arc::new(StdMutex::new(None)),
                mirrors: MirrorMap::default(),
                view_only: false,
                clipboard: true,
                server_image: false,
                session_task: tokio::spawn(async {}),
                owned_ssh_conn_id: None,
                target: rdp_cert_pin_key("win.example.com", 3389),
            },
        );
        assert_eq!(
            mgr.send_control(
                "r1",
                RdpControl::ClipboardSend("a".repeat(CLIPBOARD_LIMIT + 1))
            )
            .unwrap_err(),
            "err.rdp.clipboardLimit"
        );
        let key = || RdpInput::Key {
            scancode: 0x1e,
            extended: false,
            down: true,
        };
        mgr.send_input("r1", key()).unwrap();
        assert!(rx.try_recv().is_ok());

        let pointer = |buttons| RdpInput::Pointer {
            x: 2,
            y: 3,
            buttons,
            wheel_delta: 0,
            wheel_x: 0,
        };
        mgr.send_input("r1", pointer(1)).unwrap();
        for _ in 0..5 {
            mgr.send_input("r1", pointer(1)).unwrap();
        }
        assert!(mgr.send_input("r1", pointer(1)).is_err());
        mgr.send_input("r1", pointer(0)).unwrap();
        mgr.send_input(
            "r1",
            RdpInput::Key {
                scancode: 0x1e,
                extended: false,
                down: false,
            },
        )
        .unwrap();
        for _ in 0..6 {
            assert!(matches!(
                rx.try_recv(),
                Ok(RdpInput::Pointer { buttons: 1, .. })
            ));
        }
        assert!(matches!(
            rx.try_recv(),
            Ok(RdpInput::Pointer { buttons: 0, .. })
        ));
        assert!(matches!(
            rx.try_recv(),
            Ok(RdpInput::Key { down: false, .. })
        ));
        mgr.send_input("r1", key()).unwrap();
        assert!(rx.try_recv().is_ok());
        mgr.sessions
            .lock()
            .unwrap()
            .get_mut("r1")
            .unwrap()
            .redirects_devices = true;
        assert_eq!(
            mgr.set_view_only("r1", true),
            Err("desktop.redirectReconnect".into())
        );
        mgr.sessions
            .lock()
            .unwrap()
            .get_mut("r1")
            .unwrap()
            .redirects_devices = false;
        mgr.set_view_only("r1", true).unwrap();
        assert!(matches!(rx.try_recv(), Ok(RdpInput::ReleaseAll)));
        assert!(
            mgr.send_control("r1", RdpControl::ClipboardSyncIfChanged("test".into()))
                .is_err()
        );
        assert!(
            mgr.send_control("r1", RdpControl::ClipboardSend("test".into()))
                .is_err()
        );
        mgr.send_input("r1", key()).unwrap();
        mgr.send_input(
            "r1",
            RdpInput::Pointer {
                x: 1,
                y: 2,
                buttons: 1,
                wheel_delta: 0,
                wheel_x: 0,
            },
        )
        .unwrap();
        assert!(rx.try_recv().is_err());

        // ReleaseAll is allowed even while view_only is enabled so no keys stay stuck.
        mgr.send_input("r1", RdpInput::ReleaseAll).unwrap();
        assert!(rx.try_recv().is_ok());

        mgr.set_view_only("r1", false).unwrap();
        mgr.send_input("r1", key()).unwrap();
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
    fn parse_gateway_splits_port_and_rejects_bad_hosts() {
        assert_eq!(
            parse_gateway("gw.example.com"),
            Some(("gw.example.com", 443))
        );
        assert_eq!(
            parse_gateway(" gw.example.com:8443 "),
            Some(("gw.example.com", 8443))
        );
        assert_eq!(parse_gateway("2001:db8::1"), Some(("2001:db8::1", 443)));
        assert_eq!(
            parse_gateway("[2001:db8::1]:8443"),
            Some(("2001:db8::1", 8443))
        );
        assert_eq!(parse_gateway("[2001:db8::1]"), Some(("2001:db8::1", 443)));
        for bad in [
            "",
            ":443",
            "gw.example.com:0",
            "gw.example.com:",
            "gw,u:x",
            "gw.exa\u{1}mple.com",
            "[2001:db8::1]8443",
            "[2001:db8::1:443",
        ] {
            assert_eq!(parse_gateway(bad), None, "{bad:?}");
        }
        assert_eq!(parse_gateway(&"a".repeat(261)), None);
    }

    #[test]
    fn optional_text_trims_caps_and_rejects_control_chars() {
        assert_eq!(optional_text(None, 8, false), Ok(None));
        assert_eq!(optional_text(Some("  ".into()), 8, false), Ok(None));
        assert_eq!(
            optional_text(Some(" a,b ".into()), 8, false),
            Ok(Some("a,b".into()))
        );
        assert!(optional_text(Some("a,b".into()), 8, true).is_err());
        assert!(optional_text(Some("a\tb".into()), 8, false).is_err());
        assert!(optional_text(Some("ğ".repeat(9)), 8, false).is_err());
        assert_eq!(
            optional_text(Some("ğ".repeat(8)), 8, false),
            Ok(Some("ğ".repeat(8)))
        );
    }

    #[test]
    fn security_protocols_never_drop_both_and_default_to_negotiation() {
        assert_eq!(security_protocols(None), (true, true));
        assert_eq!(security_protocols(Some("auto")), (true, true));
        assert_eq!(security_protocols(Some("rdp")), (true, true));
        assert_eq!(security_protocols(Some(" nla ")), (false, true));
        assert_eq!(security_protocols(Some("tls")), (true, false));
    }

    #[test]
    fn request_result_json_shape_and_dimension_clamping() {
        // Dimension clamping & defaults
        assert_eq!(clamp_desktop_size(None, None), (1280, 720));
        assert_eq!(clamp_desktop_size(Some(100), Some(100)), (200, 200));
        assert_eq!(clamp_desktop_size(Some(9999), Some(9999)), (8192, 8192));
        assert_eq!(clamp_desktop_size(Some(1920), Some(1080)), (1920, 1080));
        assert_eq!(clamp_desktop_size(Some(200), Some(8192)), (200, 8192));
        assert_eq!(clamp_desktop_size(Some(199), Some(8193)), (200, 8192));
        assert_eq!(clamp_desktop_size(Some(8193), Some(199)), (8192, 200));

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
            "viewOnly": true,
            "gpuVideo": true,
            "security": "tls",
            "legacyTls": true,
            "gateway": "gw.example.com:8443",
            "printers": true,
            "smartcards": true,
            "adminSession": true,
            "startProgram": "notepad.exe",
            "loadBalanceInfo": "tsv://MS Terminal Services Plugin.1.Pool",
            "monitors": [{ "left": -1920, "top": 0, "width": 1920, "height": 1080, "isPrimary": false }]
        }))
        .unwrap();
        assert_eq!(req.gateway.as_deref(), Some("gw.example.com:8443"));
        assert_eq!(
            (req.printers, req.smartcards, req.admin_session),
            (Some(true), Some(true), Some(true))
        );
        assert_eq!(req.start_program.as_deref(), Some("notepad.exe"));
        assert_eq!(
            req.load_balance_info.as_deref(),
            Some("tsv://MS Terminal Services Plugin.1.Pool")
        );
        assert_eq!(req.monitors.as_ref().map(|m| m[0].left), Some(-1920));
        assert_eq!(req.gpu_video, Some(true));
        assert_eq!(req.security.as_deref(), Some("tls"));
        assert_eq!(req.legacy_tls, Some(true));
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
        assert_eq!(min.gpu_video, None);
        assert_eq!(min.security, None);
        assert_eq!(min.legacy_tls, None);
        assert_eq!(min.gateway, None);
        assert!(min.monitors.is_none());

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
    fn freerdp_extras_validates_and_drops_devices_in_view_only() {
        let req = || -> RdpConnectRequest {
            serde_json::from_value(serde_json::json!({
                "host": "192.0.2.20",
                "port": 3389,
                "username": "admin",
                "saveSecret": false,
                "gateway": " gw.example.com:8443 ",
                "printers": true,
                "smartcards": true,
                "adminSession": true,
                "startProgram": " notepad.exe ",
            }))
            .unwrap()
        };
        let ex = freerdp_extras(&mut req(), false, false).unwrap();
        assert_eq!(ex.gateway, Some(("gw.example.com".into(), 8443)));
        assert!(ex.printers && ex.smartcards && ex.admin_session);
        assert_eq!(ex.start_program.as_deref(), Some("notepad.exe"));
        let ex = freerdp_extras(&mut req(), false, true).unwrap();
        assert!(!ex.printers && !ex.smartcards);
        assert_eq!(
            freerdp_extras(&mut req(), true, false).err().as_deref(),
            Some("err.rdp.gatewayJump")
        );
        let mut bad = req();
        bad.gateway = Some("gw,x".into());
        assert_eq!(
            freerdp_extras(&mut bad, false, false).err().as_deref(),
            Some("err.profile.host")
        );
    }

    #[test]
    fn connect_monitors_drops_layouts_the_bridge_cannot_send() {
        let mon = |left: i32, width: u32| RdpMonitorInput {
            left,
            top: 0,
            width,
            height: 1080,
            is_primary: left == 0,
            scale_factor: None,
        };
        assert_eq!(connect_monitors(None).len(), 0);
        assert_eq!(connect_monitors(Some(vec![mon(0, 1920)])).len(), 0);
        assert_eq!(
            connect_monitors(Some(vec![mon(0, 1920), mon(1920, 1920)])).len(),
            2
        );
        assert_eq!(
            connect_monitors(Some((0..17).map(|i| mon(i * 1920, 1920)).collect())).len(),
            0
        );
        assert_eq!(
            connect_monitors(Some(vec![mon(0, 1920), mon(1920, 100)])).len(),
            0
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

    pub(crate) fn tls_fixture() -> (tokio_rustls::TlsAcceptor, &'static str) {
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
        (tokio_rustls::TlsAcceptor::from(Arc::new(config)), TEST_FP)
    }

    /// Runs the client TLS upgrade against an in-memory TLS server (any byte stream, like the SSH tunnel).
    async fn upgrade_with_pin(pin: Option<&str>) -> Result<Result<Vec<u8>, RejectedCert>, String> {
        let (client, server) = tokio::io::duplex(16 * 1024);
        let (acceptor, _) = tls_fixture();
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

    /// A fake RDP server: answers the X.224 Connection Request with a Connection Confirm selecting TLS, then TLS.
    async fn probe_with_pin(pin: Option<&str>) -> Result<Result<String, RejectedCert>, String> {
        use tokio::io::AsyncReadExt as _;
        let (client, mut server) = tokio::io::duplex(16 * 1024);
        let (acceptor, _) = tls_fixture();
        let server = tokio::spawn(async move {
            let mut tpkt = [0u8; 4];
            server.read_exact(&mut tpkt).await?;
            let mut request = vec![0u8; usize::from(u16::from_be_bytes([tpkt[2], tpkt[3]])) - 4];
            server.read_exact(&mut request).await?;
            // TPKT + X.224 CC + RDP_NEG_RSP(selectedProtocol = PROTOCOL_SSL)
            server
                .write_all(&[
                    3, 0, 0, 19, 14, 0xd0, 0, 0, 0x12, 0x34, 0, 2, 0, 8, 0, 1, 0, 0, 0,
                ])
                .await?;
            acceptor.accept(server).await.map(|_tls| ())
        });
        let result = probe_server_cert(
            client,
            "rdp.example.com",
            "deploy",
            Some("tls"),
            pin.map(String::from),
        )
        .await;
        let _ = server.await;
        result
    }

    #[tokio::test]
    async fn probe_server_cert_negotiates_x224_then_checks_the_certificate() {
        let refused = probe_with_pin(None).await.unwrap().unwrap_err();
        assert_eq!(refused.fingerprint, TEST_FP);
        assert_eq!(refused.reason, "unknownCa");
        assert_eq!(
            probe_with_pin(Some(TEST_FP)).await.unwrap().unwrap(),
            TEST_FP
        );
    }

    #[tokio::test]
    async fn a_refused_certificate_gets_the_reason_of_our_own_check() {
        assert_eq!(
            probed_reason(Ok(probe_with_pin(None).await), TEST_FP),
            "unknownCa"
        );
        assert_eq!(
            probed_reason(Ok(probe_with_pin(None).await), "AA:BB"),
            "invalid"
        );
        let expired = RejectedCert {
            fingerprint: TEST_FP.into(),
            reason: "expired",
        };
        assert_eq!(probed_reason(Ok(Ok(Err(expired))), TEST_FP), "expired");
        assert_eq!(
            probed_reason(Ok(Ok(Ok(TEST_FP.into()))), TEST_FP),
            "invalid"
        );
        assert_eq!(
            probed_reason(Err("err.rdp.timeout".into()), TEST_FP),
            "invalid"
        );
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

    #[test]
    fn build_monitor_layout_normalizes_primary_and_adjusts_sizes() {
        assert!(build_monitor_layout(&[]).is_err());

        let monitors = vec![
            RdpMonitorInput {
                left: 1920,
                top: 100,
                width: 2561, // odd width gets adjusted to 2560
                height: 1440,
                is_primary: true,
                scale_factor: Some(150),
            },
            RdpMonitorInput {
                left: 0,
                top: 100,
                width: 1920,
                height: 1080,
                is_primary: false,
                scale_factor: Some(100),
            },
        ];
        assert!(build_monitor_layout(&vec![monitors[0].clone(); 17]).is_err());
        let mut far = monitors.clone();
        far[0].left = 8000;
        assert!(build_span_monitor_layout(&far).is_err());
        let layout = build_monitor_layout(&monitors).unwrap();
        assert_eq!(layout.monitors().len(), 2);

        let primary = &layout.monitors()[0];
        assert!(primary.is_primary());
        assert_eq!(primary.position(), Some((0, 0)));
        assert_eq!(primary.dimensions(), (2560, 1440));

        let secondary = &layout.monitors()[1];
        assert!(!secondary.is_primary());
        assert_eq!(secondary.position(), Some((-1920, 0)));
        assert_eq!(secondary.dimensions(), (1920, 1080));
    }

    #[test]
    fn build_span_monitor_layout_combines_bounding_box_into_single_primary() {
        assert!(build_span_monitor_layout(&[]).is_err());

        let monitors = vec![
            RdpMonitorInput {
                left: 0,
                top: 0,
                width: 1920,
                height: 1080,
                is_primary: true,
                scale_factor: Some(125),
            },
            RdpMonitorInput {
                left: 1920,
                top: -200,
                width: 2561, // odd width -> total 4481 gets adjusted to even 4480
                height: 1440,
                is_primary: false,
                scale_factor: Some(100),
            },
        ];
        let layout = build_span_monitor_layout(&monitors).unwrap();
        assert_eq!(layout.monitors().len(), 1);
        let span = &layout.monitors()[0];
        assert!(span.is_primary());
        // min_x=0, max_x=4481 -> 4480; min_y=-200, max_y=1240 -> 1440
        assert_eq!(span.dimensions(), (4480, 1440));
    }

    #[test]
    fn sanitize_capture_filename_strips_traversal_and_separators() {
        assert_eq!(
            sanitize_capture_filename("winbox-123.png").unwrap(),
            "winbox-123.png"
        );
        assert_eq!(
            sanitize_capture_filename("../../etc/passwd").unwrap(),
            "passwd"
        );
        assert_eq!(
            sanitize_capture_filename("..\\..\\evil.mp4").unwrap(),
            "evil.mp4"
        );
        assert!(sanitize_capture_filename("").is_err());
        assert!(sanitize_capture_filename("..").is_err());
        assert!(sanitize_capture_filename("a/b/..").is_err());
        assert!(sanitize_capture_filename("/").is_err());
        assert!(sanitize_capture_filename("bad\0name.png").is_err());
    }

    #[test]
    fn quality_preset_config_values() {
        let expected_smooth =
            PerformanceFlags::ENABLE_FONT_SMOOTHING | PerformanceFlags::ENABLE_DESKTOP_COMPOSITION;

        let (bpp, lossy, flags) = quality_preset_config(Some("lan"));
        assert_eq!(bpp, 32);
        assert!(!lossy);
        assert_eq!(flags, expected_smooth);
        assert!(!flags.contains(PerformanceFlags::DISABLE_FULLWINDOWDRAG));
        assert!(!flags.contains(PerformanceFlags::DISABLE_MENUANIMATIONS));

        let (bpp, lossy, flags) = quality_preset_config(Some("balanced"));
        assert_eq!(bpp, 32);
        assert!(lossy);
        assert_eq!(flags, expected_smooth);
        assert!(!flags.contains(PerformanceFlags::DISABLE_FULLWINDOWDRAG));
        assert!(!flags.contains(PerformanceFlags::DISABLE_MENUANIMATIONS));

        let (bpp, lossy, flags) = quality_preset_config(None);
        assert_eq!(bpp, 32);
        assert!(lossy);
        assert_eq!(flags, expected_smooth);
        assert!(!flags.contains(PerformanceFlags::DISABLE_FULLWINDOWDRAG));
        assert!(!flags.contains(PerformanceFlags::DISABLE_MENUANIMATIONS));

        let (bpp, lossy, flags) = quality_preset_config(Some("low"));
        assert_eq!(bpp, 16);
        assert!(lossy);
        assert!(flags.contains(PerformanceFlags::DISABLE_WALLPAPER));
        assert!(flags.contains(PerformanceFlags::DISABLE_FULLWINDOWDRAG));
        assert!(flags.contains(PerformanceFlags::DISABLE_MENUANIMATIONS));
        assert!(flags.contains(PerformanceFlags::DISABLE_THEMING));
        assert!(flags.contains(PerformanceFlags::DISABLE_CURSOR_SHADOW));
    }

    #[test]
    fn coalesce_pointer_moves_drains_moves_and_preserves_clicks() {
        let (tx, mut rx) = mpsc::channel(16);
        let mv = |x, y, buttons| RdpInput::Pointer {
            x,
            y,
            buttons,
            wheel_delta: 0,
            wheel_x: 0,
        };
        tx.try_send(mv(20, 25, 0)).unwrap();
        tx.try_send(mv(30, 35, 0)).unwrap();
        tx.try_send(mv(40, 45, 1)).unwrap(); // button press stops drain

        let (first, trailing) = coalesce_pointer_moves(mv(10, 15, 0), 0, &mut rx);
        assert!(matches!(
            first,
            RdpInput::Pointer {
                x: 30,
                y: 35,
                buttons: 0,
                wheel_delta: 0,
                wheel_x: 0
            }
        ));
        assert!(matches!(
            trailing,
            Some(RdpInput::Pointer {
                x: 40,
                y: 45,
                buttons: 1,
                wheel_delta: 0,
                wheel_x: 0
            })
        ));

        // Button change on first event is not coalesced with subsequent moves
        tx.try_send(mv(50, 55, 1)).unwrap();
        let (first, trailing) = coalesce_pointer_moves(mv(40, 45, 1), 0, &mut rx);
        assert!(matches!(
            first,
            RdpInput::Pointer {
                x: 40,
                y: 45,
                buttons: 1,
                ..
            }
        ));
        assert!(trailing.is_none());
    }

    #[test]
    fn engine_matches_runtime() {
        if std::env::var_os("XAXA_DISABLE_FREERDP3").is_some() {
            assert_eq!(rdp_embedded_engine(), "IronRDP");
        } else if std::env::var_os("XAXA_REQUIRE_FREERDP3").is_some() {
            assert_eq!(rdp_embedded_engine(), "FreeRDP 3");
        } else {
            assert!(matches!(rdp_embedded_engine(), "FreeRDP 3" | "IronRDP"));
        }
    }

    #[test]
    fn clipboard_utf16le_roundtrip() {
        for text in ["", "Hello, world!", "Türkçe şğüöçıİ 🚀", "line1\r\nline2"] {
            let encoded = encode_utf16le_nul(text);
            assert!(encoded.ends_with(&[0, 0]));
            assert_eq!(decode_utf16le_nul(&encoded), text);
        }
        // Stops at first NUL terminator
        let mut with_garbage = encode_utf16le_nul("abc");
        with_garbage.extend_from_slice(&encode_utf16le_nul("ignored"));
        assert_eq!(decode_utf16le_nul(&with_garbage), "abc");
    }

    #[cfg(windows)]
    #[test]
    #[ignore]
    fn windows_clipboard_round_trip() {
        for text in [
            "çğış İÖÜ",
            "line 1\r\nline 2",
            "ends with newline\r\n",
            "🚀",
        ] {
            os_clipboard_write(text).unwrap();
            assert_eq!(os_clipboard_read().unwrap(), text);
        }
    }

    #[test]
    fn desktop_size_is_capped() {
        assert!(check_desktop_size(8192, 8192).is_ok());
        // Three 4K monitors side by side
        assert!(check_desktop_size(11520, 2160).is_ok());
        assert!(check_desktop_size(8193, 8192).is_err());
        assert!(check_desktop_size(u16::MAX, u16::MAX).is_err());
    }

    #[test]
    fn wol_parse_mac_and_magic_packet() {
        let m1 = parse_wol_mac("AA:BB:CC:DD:EE:FF").unwrap();
        let m2 = parse_wol_mac("aa-bb-cc-dd-ee-ff").unwrap();
        assert_eq!(m1, [0xAA, 0xBB, 0xCC, 0xDD, 0xEE, 0xFF]);
        assert_eq!(m1, m2);

        for bad in [
            "",
            "AABBCCDDEEFF",
            "AA:BB:CC:DD:EE",
            "AA:BB:CC:DD:EE:GG",
            "AA:BB-CC:DD:EE:FF",
            "AA:B:CC:DD:EE:FF",
        ] {
            assert!(parse_wol_mac(bad).is_err(), "{bad}");
        }

        let pkt = build_wol_magic_packet(&m1);
        assert_eq!(pkt.len(), 102);
        assert_eq!(&pkt[..6], &[0xFF; 6]);
        for i in 0..16 {
            assert_eq!(&pkt[6 + i * 6..6 + (i + 1) * 6], &m1);
        }
    }

    #[test]
    fn key_and_pointer_releases_use_reserved_slots() {
        let key = |down| RdpInput::Key {
            scancode: 0x1E,
            extended: false,
            down,
        };
        assert!(is_release(&key(false)));
        assert!(is_release(&RdpInput::Pointer {
            x: 1,
            y: 2,
            buttons: 0,
            wheel_delta: 0,
            wheel_x: 0
        }));
        assert!(is_release(&RdpInput::ReleaseAll));
        assert!(is_release(&RdpInput::UnicodeKey {
            ch: 'a',
            down: false
        }));
        assert!(!is_release(&key(true)));
        assert!(!is_release(&RdpInput::TypeText(Zeroizing::new("x".into()))));
    }

    #[test]
    fn held_key_repeat_is_a_plain_press_without_release() {
        let mut db = Database::new();
        let alt = || RdpInput::Key {
            scancode: 0x38,
            extended: false,
            down: true,
        };
        // The first press goes through the database
        assert!(key_repeat_event(&db, &alt()).is_none());
        let first = db.apply(input_to_operations(&db, alt()));
        assert_eq!(first.len(), 1);
        // Repeat: only a press, with no release in between
        let repeat = key_repeat_event(&db, &alt()).expect("repeat");
        assert!(matches!(
            repeat,
            FastPathInputEvent::KeyboardEvent(flags, 0x38) if flags.is_empty()
        ));
        let right_alt = || RdpInput::Key {
            scancode: 0x38,
            extended: true,
            down: true,
        };
        assert!(key_repeat_event(&db, &right_alt()).is_none());
        db.apply(input_to_operations(&db, right_alt()));
        assert!(matches!(
            key_repeat_event(&db, &right_alt()),
            Some(FastPathInputEvent::KeyboardEvent(flags, 0x38)) if flags == KeyboardFlags::EXTENDED
        ));
        // A release does not count as a repeat
        let up = RdpInput::Key {
            scancode: 0x38,
            extended: false,
            down: false,
        };
        assert!(key_repeat_event(&db, &up).is_none());
    }

    #[test]
    fn pointer_horizontal_wheel_and_type_text_operations() {
        let db = Database::new();
        let ops = input_to_operations(
            &db,
            RdpInput::Pointer {
                x: 10,
                y: 20,
                buttons: 0,
                wheel_delta: 120,
                wheel_x: -120,
            },
        );
        assert!(ops.iter().any(|op| matches!(
            op,
            Operation::WheelRotations(WheelRotations {
                is_vertical: true,
                rotation_units: 120
            })
        )));
        assert!(ops.iter().any(|op| matches!(
            op,
            Operation::WheelRotations(WheelRotations {
                is_vertical: false,
                rotation_units: -120
            })
        )));

        let typed = input_to_operations(
            &db,
            RdpInput::TypeText(Zeroizing::new("A\r\n\t".to_string())),
        );
        assert_eq!(typed.len(), 6);
        assert!(matches!(typed[0], Operation::UnicodeKeyPressed('A')));
        assert!(matches!(typed[1], Operation::UnicodeKeyReleased('A')));
        assert!(matches!(
            typed[2],
            Operation::KeyPressed(sc) if sc == Scancode::from_u8(false, 0x1C)
        ));
        assert!(matches!(
            typed[3],
            Operation::KeyReleased(sc) if sc == Scancode::from_u8(false, 0x1C)
        ));
        assert!(matches!(
            typed[4],
            Operation::KeyPressed(sc) if sc == Scancode::from_u8(false, 0x0F)
        ));
        assert!(matches!(
            typed[5],
            Operation::KeyReleased(sc) if sc == Scancode::from_u8(false, 0x0F)
        ));
    }

    #[test]
    fn rdp_event_payload_json_shapes() {
        let monitors_closed =
            serde_json::to_value(RdpMonitorsClosedEvent { conn_id: "c-42" }).unwrap();
        assert_eq!(monitors_closed, serde_json::json!({ "connId": "c-42" }));

        let caps = serde_json::to_value(RdpCapabilitiesEvent {
            conn_id: "c-42",
            display_control: true,
            clipboard: false,
        })
        .unwrap();
        assert_eq!(
            caps,
            serde_json::json!({
                "connId": "c-42",
                "displayControl": true,
                "clipboard": false
            })
        );
    }

    #[tokio::test]
    async fn destroyed_window_drops_its_mirrors_and_releases_held_keys() {
        let mgr = RdpManager::default();
        let (input_tx, mut rx) = mpsc::channel(8);
        let (control_tx, _ctrl_rx) = mpsc::channel(32);
        let sink =
            |window: &str| MirrorSink::new(Channel::new(|_| Ok(())), None, Some(window.into()));
        let mirrors = MirrorMap::default();
        mirrors.lock().unwrap().extend([
            ("a".to_string(), sink("rdp-mon-r1-0")),
            ("b".to_string(), sink("rdp-mon-r1-1")),
        ]);
        mgr.sessions.lock().unwrap().insert(
            "r1".into(),
            RdpSessionHandle {
                input_tx,
                releases: Default::default(),
                redirects_devices: false,
                control_tx,
                on_frame: Arc::new(StdMutex::new(Channel::new(|_| Ok(())))),
                ws_tx: Arc::new(StdMutex::new(None)),
                ws_server: Arc::new(StdMutex::new(None)),
                mirrors: mirrors.clone(),
                view_only: false,
                clipboard: true,
                server_image: false,
                session_task: tokio::spawn(async {}),
                owned_ssh_conn_id: None,
                target: rdp_cert_pin_key("win.example.com", 3389),
            },
        );
        let ctrl = RdpInput::Key {
            scancode: 0x1d,
            extended: false,
            down: true,
        };
        mgr.send_input("r1", ctrl).unwrap();
        mgr.drop_window_mirrors("rdp-mon-other-0");
        assert!(matches!(rx.try_recv(), Ok(RdpInput::Key { .. })));
        assert!(rx.try_recv().is_err());
        mgr.drop_window_mirrors("rdp-mon-r1-0");
        assert!(matches!(rx.try_recv(), Ok(RdpInput::ReleaseAll)));
        let left: Vec<String> = mirrors.lock().unwrap().keys().cloned().collect();
        assert_eq!(left, vec!["b".to_string()]);
    }

    #[tokio::test]
    async fn lock_workstation_sends_win_l_scancode_sequence() {
        let mgr = RdpManager::default();
        let (input_tx, mut rx) = mpsc::channel(8);
        let (control_tx, _ctrl_rx) = mpsc::channel(32);
        mgr.sessions.lock().unwrap().insert(
            "r1".into(),
            RdpSessionHandle {
                input_tx,
                releases: Default::default(),
                redirects_devices: false,
                control_tx,
                on_frame: Arc::new(StdMutex::new(Channel::new(|_| Ok(())))),
                ws_tx: Arc::new(StdMutex::new(None)),
                ws_server: Arc::new(StdMutex::new(None)),
                mirrors: MirrorMap::default(),
                view_only: false,
                clipboard: true,
                server_image: false,
                session_task: tokio::spawn(async {}),
                owned_ssh_conn_id: None,
                target: rdp_cert_pin_key("win.example.com", 3389),
            },
        );
        mgr.set_view_only("r1", true).unwrap();
        assert_eq!(
            send_lock_workstation_keys(&mgr, "r1").unwrap_err(),
            "err.rdp.viewOnly"
        );
        mgr.set_view_only("r1", false).unwrap();
        for _ in 0..5 {
            mgr.send_input("r1", RdpInput::ReleaseAll).unwrap();
        }
        assert!(send_lock_workstation_keys(&mgr, "r1").is_err());
        assert_eq!(rx.len(), 5);
        for _ in 0..5 {
            assert!(matches!(rx.try_recv(), Ok(RdpInput::ReleaseAll)));
        }
        mgr.send_input("r1", RdpInput::TypeText(Zeroizing::new("😀".repeat(129))))
            .unwrap();
        for n in [128, 1] {
            assert!(matches!(rx.try_recv(), Ok(RdpInput::TypeText(t)) if *t == "😀".repeat(n)));
        }
        assert!(
            mgr.send_input("r1", RdpInput::TypeText(Zeroizing::new("a".repeat(32769))))
                .is_err()
        );
        assert!(rx.is_empty());
        let mut sent = send_lock_workstation_keys(&mgr, "r1").unwrap();
        let mut got = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            if let RdpInput::Key {
                scancode,
                extended,
                down,
            } = ev
            {
                got.push((scancode, extended, down));
            } else if let RdpInput::Fence(tx) = ev {
                assert_eq!(got.len(), 4);
                assert!(sent.try_recv().is_err());
                tx.send(()).unwrap();
            }
        }
        sent.await.unwrap();
        assert_eq!(
            got,
            vec![
                (0x5b, true, true),
                (0x26, false, true),
                (0x26, false, false),
                (0x5b, true, false),
            ]
        );
    }

    #[test]
    fn audio_frame_encoding_header_and_pcm() {
        let pcm = [0x01u8, 0x02, 0xFE, 0xFF, 0x10, 0x20, 0x30, 0x40];
        let frame = encode_audio_frame(44_100, 2, 16, &pcm);
        assert_eq!(frame.len(), 8 + pcm.len());
        assert_eq!(frame[0], OP_AUDIO);
        assert_eq!(frame[0], 4);
        assert_eq!(frame[1], 2);
        assert_eq!(frame[2], 16);
        assert_eq!(frame[3], 0);
        assert_eq!(
            u32::from_le_bytes([frame[4], frame[5], frame[6], frame[7]]),
            44_100
        );
        assert_eq!(&frame[8..], &pcm);

        // Empty PCM still produces a valid 8-byte header
        let empty = encode_audio_frame(48_000, 1, 16, &[]);
        assert_eq!(empty.len(), 8);
        assert_eq!(empty[0], OP_AUDIO);
        assert_eq!(empty[1], 1);
        assert_eq!(empty[2], 16);
        assert_eq!(empty[3], 0);
        assert_eq!(
            u32::from_le_bytes([empty[4], empty[5], empty[6], empty[7]]),
            48_000
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn native_audio_queue_is_bounded_by_duration() {
        let (tx, rx) = std::sync::mpsc::sync_channel(64);
        let player = NativeAudioPlayer {
            sample_rate: 48_000,
            channels: 2,
            tx: Some(tx),
            worker: None,
            queued: Arc::default(),
            max_queued: native_audio_budget(48_000, 2),
        };
        assert_eq!(player.max_queued, 48_000);
        // 100 ms chunks: the first two fit, the third exceeds 250 ms and is dropped
        for _ in 0..3 {
            assert!(player.try_send(vec![0; 19_200]).is_ok());
        }
        assert_eq!(rx.try_iter().count(), 2);
        drop(rx);
        player.queued.store(0, std::sync::atomic::Ordering::Release);
        assert!(player.try_send(vec![0; 4]).is_err());
    }

    /// The app prefers FreeRDP where it is there, so nothing else runs this decoder against a real server.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "live RDP server: XAXA_E2E_RDP / XAXA_E2E_RDP_USER / XAXA_E2E_RDP_PASSWORD"]
    async fn live_server_draws_with_ironrdp() {
        let Ok(addr) = std::env::var("XAXA_E2E_RDP") else {
            return;
        };
        let var = |name: &str| std::env::var(name).ok();
        let security = var("XAXA_E2E_RDP_SECURITY").unwrap_or("tls".into());
        let connect = async |password: String, pin: Option<String>| {
            let config = build_config(BuildConfigOpts {
                username: var("XAXA_E2E_RDP_USER").expect("user"),
                password,
                domain: None,
                // Not the server's own size: it sets the session up again while its sound starts.
                width: 1024,
                height: 768,
                scale_factor: None,
                quality: None,
                audio: Some(true),
                keyboard_layout: None,
                enable_server_pointer: None,
                security: Some(&security),
            });
            let tcp = tokio::net::TcpStream::connect(&addr).await.unwrap();
            let local = tcp.local_addr().unwrap();
            let (dc, clip, audio) = (mpsc::channel(8).0, mpsc::channel(64).0, mpsc::channel(8).0);
            perform_rdp_handshake(tcp, local, "localhost", pin, config, dc, clip, audio)
                .await
                .unwrap()
        };
        let password = var("XAXA_E2E_RDP_PASSWORD").expect("password");
        let RdpHandshakeOutcome::CertUntrusted(cert) = connect(password.clone(), None).await else {
            panic!("a self-signed certificate was accepted");
        };
        let pin = Some(cert.fingerprint);
        if security == "nla" {
            let refused = connect("wrong".into(), pin.clone()).await;
            assert!(matches!(refused, RdpHandshakeOutcome::AuthFailed(_)));
        }
        let RdpHandshakeOutcome::Connected {
            connection_result: result,
            mut framed,
        } = connect(password, pin).await
        else {
            panic!("not connected");
        };
        let (w, h) = (result.desktop_size.width, result.desktop_size.height);
        let mut image = DecodedImage::new(
            ironrdp::graphics::image_processing::PixelFormat::RgbA32,
            w,
            h,
        );
        let (mut stage, factory) = active_stage(*result);
        let mut guard = crate::rdp_guard::ServerGuard::default();
        let mut pictures = 0;
        let watch = async {
            while pictures < 20 {
                let (action, payload) = framed.read_pdu().await.unwrap();
                if !guard
                    .check((image.width(), image.height()), action, &payload)
                    .unwrap()
                {
                    continue;
                }
                let read_at = framed.last_read_at();
                for out in stage
                    .process(&mut image, action, &payload, read_at)
                    .unwrap()
                {
                    match out {
                        ActiveStageOutput::ResponseFrame(frame) => {
                            framed.write_all(&frame).await.unwrap();
                        }
                        ActiveStageOutput::GraphicsUpdate(region) => {
                            let changed = &guard.changed;
                            let (w, h) = (image.width(), image.height());
                            assert!(encode_changes(image.data(), w, h, &region, changed).is_some());
                            pictures += 1;
                        }
                        ActiveStageOutput::DeactivateAll => {
                            reactivate(&mut framed, &mut stage, &factory, &mut image, &mut guard)
                                .await
                                .unwrap();
                        }
                        ActiveStageOutput::Terminate(reason) => panic!("{}", reason.description()),
                        _ => {}
                    }
                }
            }
        };
        tokio::time::timeout(std::time::Duration::from_secs(20), watch)
            .await
            .unwrap();
        let lit = image
            .data()
            .as_chunks::<4>()
            .0
            .iter()
            .filter(|p| p[..3] != [0; 3]);
        assert!(lit.count() > image.data().len() / 8, "the picture is black");
    }

    /// Sound does not wait for the server to finish a new desktop size.
    #[tokio::test]
    async fn sound_between_the_steps_of_a_reactivation_is_answered() {
        use ironrdp::core::encode_vec;
        use ironrdp::pdu::mcs::SendDataIndication;
        use ironrdp::pdu::rdp::capability_sets::{DemandActive, ServerDemandActive};
        use ironrdp::pdu::rdp::finalization_messages::FontPdu;
        use ironrdp::pdu::rdp::headers::{
            CompressionFlags, ShareControlHeader, ShareControlPdu, ShareDataHeader, StreamPriority,
        };
        const USER: u16 = 1007;
        const IO: u16 = 1003;
        const SOUND: u16 = 1005;
        let frame = |channel_id, data: &[u8]| {
            encode_vec(&ironrdp::pdu::x224::X224(SendDataIndication {
                initiator_id: 1002,
                channel_id,
                user_data: data.into(),
            }))
            .unwrap()
        };
        let control = |pdu| {
            let header = ShareControlHeader {
                share_control_pdu: pdu,
                pdu_source: 1002,
                share_id: 1,
            };
            frame(IO, &encode_vec(&header).unwrap())
        };
        // Channel PDU header (length, first and last chunk), then an RDPSND training message.
        let training = |stamp: u8| {
            let data = [8, 0, 0, 0, 3, 0, 0, 0, 6, 0, 4, 0, stamp, 0, 0, 4];
            frame(SOUND, &data)
        };
        let font_map = ShareControlPdu::Data(ShareDataHeader {
            share_data_pdu: ShareDataPdu::FontMap(FontPdu::default()),
            stream_priority: StreamPriority::Medium,
            compression_flags: CompressionFlags::empty(),
            compression_type: ironrdp::pdu::rdp::client_info::CompressionType::K8,
        });
        let demand = ShareControlPdu::ServerDemandActive(ServerDemandActive {
            pdu: DemandActive {
                source_descriptor: "RDP".into(),
                capability_sets: Vec::new(),
            },
        });
        let sent = [
            training(0x51),
            control(demand),
            training(0x52),
            control(font_map),
        ]
        .concat();

        let config = build_config(BuildConfigOpts {
            username: "testuser".into(),
            password: String::new(),
            domain: None,
            width: 1024,
            height: 768,
            scale_factor: None,
            quality: None,
            audio: Some(true),
            keyboard_layout: None,
            enable_server_pointer: None,
            security: None,
        });
        let mut static_channels = ironrdp::svc::StaticChannelSet::new();
        static_channels.insert(XaxaRdpsndSvc::new(mpsc::channel(8).0));
        static_channels.attach_channel_id(std::any::TypeId::of::<XaxaRdpsndSvc>(), SOUND);
        let mut stage = ActiveStageBuilder {
            static_channels,
            user_channel_id: USER,
            io_channel_id: IO,
            message_channel_id: None,
            share_id: 1,
            compression_type: None,
            enable_server_pointer: true,
            pointer_software_rendering: false,
        }
        .build();
        let factory = ConnectionActivationFactory::new(config, IO, USER);
        let mut image = DecodedImage::new(PixelFormat::RgbA32, 800, 600);
        let (client, mut server) = tokio::io::duplex(64 * 1024);
        server.write_all(&sent).await.unwrap();
        let mut framed = TokioFramed::new(SyncStream::new(client));
        let mut guard = crate::rdp_guard::ServerGuard::default();
        let resized = reactivate(&mut framed, &mut stage, &factory, &mut image, &mut guard).await;
        assert_eq!(resized, Ok(true));
        assert_eq!((image.width(), image.height()), (1024, 768));

        drop(framed);
        let mut answers = Vec::new();
        tokio::io::AsyncReadExt::read_to_end(&mut server, &mut answers)
            .await
            .unwrap();
        for stamp in [0x51, 0x52] {
            let confirm = [6, 0, 4, 0, stamp, 0, 0, 4];
            assert!(answers.windows(8).any(|w| w == confirm), "{stamp:x}");
        }
    }

    #[test]
    fn distant_changes_are_sent_apart() {
        let fb = vec![9u8; 100 * 100 * 4];
        let rect = |left, top, right, bottom| InclusiveRectangle {
            left,
            top,
            right,
            bottom,
        };
        let (clock, cursor) = (rect(90, 90, 99, 99), rect(0, 0, 1, 1));
        let all = rect(0, 0, 99, 99);
        let encode =
            |changed: &[InclusiveRectangle]| encode_changes(&fb, 100, 100, &all, changed).unwrap();
        let parts = encode(&[clock.clone(), cursor.clone()]);
        assert_eq!(parts[..3], [5, 2, 0]);
        assert_eq!(parts.len(), 3 + 8 + 400 + 8 + 16);
        // The batch is one the window crops as usual.
        let corner = FrameRegion {
            x: 0,
            y: 0,
            w: 50,
            h: 50,
        };
        assert_eq!(corner.frame(&parts).unwrap().len(), 3 + 8 + 16);
        // Parts that fill most of the box, or do not explain it, go as the box.
        assert_eq!(encode(&[all.clone(), cursor.clone()])[0], 1);
        assert_eq!(encode(&[rect(5, 5, 6, 6), cursor])[0], 1);
        assert_eq!(encode(&[])[0], 1);
    }

    #[test]
    fn broadcast_frame_routes_to_ws_tx_and_falls_back_when_closed() {
        let primary_frames = Arc::new(StdMutex::new(Vec::<Vec<u8>>::new()));
        let primary_clone = primary_frames.clone();
        let on_frame = Arc::new(StdMutex::new(Channel::new(move |body| {
            if let InvokeResponseBody::Raw(bytes) = body {
                primary_clone.lock().unwrap().push(bytes);
            }
            Ok(())
        })));

        let mirror_frames = Arc::new(StdMutex::new(Vec::<Vec<u8>>::new()));
        let mirror_clone = mirror_frames.clone();
        let window = Channel::new(move |body| {
            if let InvokeResponseBody::Raw(bytes) = body {
                mirror_clone.lock().unwrap().push(bytes);
            }
            Ok(())
        });
        let mirrors = MirrorMap::default();
        let sink = MirrorSink::new(window, None, None);
        mirrors.lock().unwrap().insert("m1".to_string(), sink);

        let (tx, mut rx) = crate::desktop_ws::FrameSender::channel(4);
        let ws_tx = Arc::new(StdMutex::new(Some(tx)));

        // While WS is active: goes to ws_tx + mirrors, NOT to on_frame
        assert!(broadcast_frame(&ws_tx, &on_frame, &mirrors, vec![1, 2, 3]));
        assert_eq!(rx.try_recv().unwrap().0, vec![1, 2, 3]);
        assert!(primary_frames.lock().unwrap().is_empty());
        assert_eq!(*mirror_frames.lock().unwrap(), vec![vec![1, 2, 3]]);

        // A full queue does not close the stream: the frame is dropped, not sent over IPC
        let (full_tx, _full_rx) = crate::desktop_ws::FrameSender::channel(1);
        full_tx.try_send(vec![1]).unwrap();
        let full = Arc::new(StdMutex::new(Some(full_tx)));
        let fallback_frames = Arc::new(StdMutex::new(0));
        let counter = fallback_frames.clone();
        let fallback = Channel::new(move |_| {
            *counter.lock().unwrap() += 1;
            Ok(())
        });
        assert!(send_primary_frame(
            &full,
            &Arc::new(StdMutex::new(fallback)),
            vec![3]
        ));
        assert!(full.lock().unwrap().is_some());
        assert_eq!(*fallback_frames.lock().unwrap(), 0);

        // Drop WS receiver -> next broadcast clears ws_tx and falls back to on_frame
        drop(rx);
        assert!(broadcast_frame(&ws_tx, &on_frame, &mirrors, vec![4, 5]));
        assert!(ws_tx.lock().unwrap().is_none());
        assert_eq!(*primary_frames.lock().unwrap(), vec![vec![4, 5]]);
        assert_eq!(
            *mirror_frames.lock().unwrap(),
            vec![vec![1, 2, 3], vec![4, 5]]
        );

        // The main view shows one monitor: it gets nothing of the others, and only its part of what crosses over.
        primary_frames.lock().unwrap().clear();
        mirrors.lock().unwrap().main = Some(FrameRegion {
            x: 0,
            y: 0,
            w: 2,
            h: 2,
        });
        let rect = |x: u16, w: u16| {
            let mut frame = vec![1];
            for v in [x, 0, w, 1] {
                frame.extend_from_slice(&v.to_le_bytes());
            }
            frame.resize(9 + usize::from(w) * 4, 7);
            frame
        };
        for frame in [rect(0, 2), rect(2, 2), rect(1, 3)] {
            assert!(broadcast_frame(&ws_tx, &on_frame, &mirrors, frame));
        }
        assert_eq!(
            *primary_frames.lock().unwrap(),
            vec![rect(0, 2), rect(1, 1)]
        );
        assert_eq!(mirror_frames.lock().unwrap().len(), 5);
    }
}
