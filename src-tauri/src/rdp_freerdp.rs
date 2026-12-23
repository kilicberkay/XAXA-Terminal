//! Embedded `libfreerdp3` (MS-RDPEGFX H.264/AVC444 + native RDPSND/AUDIN/RDPDR) backend
//! for in-tab RDP sessions. The C bridge (c/freerdp_bridge.c, built as its own shared library) is
//! loaded at runtime, so the same package works with and without FreeRDP 3 installed.

use std::collections::HashMap;
use std::ffi::{CStr, CString, c_char, c_void};
use std::io::Write as _;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use base64::Engine as _;
use flate2::Compression;
use flate2::write::ZlibEncoder;
use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};

use crate::desktop_ws::DesktopWsServer;
use crate::rdp::{
    ConnectOpts, FrameRegion, HANDSHAKE_TIMEOUT, INPUT_QUEUE_CAP, RdpCapabilitiesEvent,
    RdpClipboardEvent, RdpClosedEvent, RdpConnectResult, RdpControl, RdpCursorEvent, RdpInput,
    RdpManager, RdpRecorder, RdpSessionHandle, SyncedText, broadcast_frame,
    close_monitor_windows_for, local_line_ends, os_clipboard_write_png, rdp_cert_pin_key,
    send_primary_frame, to_crlf,
};
use crate::ssh::{self, SshState};
use crate::types::CmdResult;
use crate::vnc::{RECT_HEADER_LEN, encode_resize_frame, new_rect_frame};

// ---------- FFI Declarations (matches src-tauri/c/freerdp_bridge.h) ----------

const XAXA_RDP_OK: i32 = 0;
const XAXA_RDP_AUTH_FAILED: i32 = 1;
const XAXA_RDP_CERT_UNTRUSTED: i32 = 2;
const XAXA_RDP_GATEWAY_CERT: i32 = 4;

const XAXA_CURSOR_DEFAULT: u8 = 0;
const XAXA_CURSOR_HIDDEN: u8 = 1;
const XAXA_CURSOR_BITMAP: u8 = 2;

const XAXA_QUALITY_BALANCED: u8 = 0;
const XAXA_QUALITY_LAN: u8 = 1;
const XAXA_QUALITY_LOW: u8 = 2;

const OP_COPY: u8 = 2;
/// Binary opcode for a batched multi-rect paint frame:
/// `[5u8, count: u16le, (x: u16le, y: u16le, w: u16le, h: u16le, ...RGBX)*count]`.
pub(crate) const OP_RECT_BATCH: u8 = 5;
/// Binary opcode for a direct GPU YUV420P (I420) tile (1.5 bytes/pixel):
/// `[6u8, x: u16le, y: u16le, w: u16le, h: u16le, ...Y(w*h), ...U((w/2)*(h/2)), ...V((w/2)*(h/2))]`.
pub(crate) const OP_YUV420_RECT: u8 = 6;
/// Binary opcode for a direct GPU YUV444P tile (3 bytes/pixel, AVC444 crisp text):
/// `[7u8, x: u16le, y: u16le, w: u16le, h: u16le, ...Y(w*h), ...U(w*h), ...V(w*h)]`.
pub(crate) const OP_YUV444_RECT: u8 = 7;

#[repr(C)]
struct XaxaRdpSession {
    _opaque: [u8; 0],
}

#[repr(C)]
struct XaxaRdpConfig {
    host: *const c_char,
    port: u16,
    username: *const c_char,
    password: *const c_char,
    domain: *const c_char,
    pinned_cert_fp: *const c_char,
    shared_folder: *const c_char,
    width: u32,
    height: u32,
    scale_factor: u32,
    keyboard_layout: u32,
    quality: u8,
    clipboard: u8,
    audio: u8,
    microphone: u8,
    enable_server_pointer: u8,
    gpu_video: u8,
    security_tls: u8,
    security_nla: u8,
    legacy_tls: u8,
    gateway_host: *const c_char,
    gateway_port: u16,
    start_program: *const c_char,
    load_balance_info: *const c_char,
    monitors: *const XaxaRdpMonitor,
    monitor_count: u32,
    printers: u8,
    smartcards: u8,
    admin_session: u8,
}

#[repr(C)]
struct XaxaRdpMonitor {
    left: i32,
    top: i32,
    width: u32,
    height: u32,
    scale_factor: u32,
    is_primary: u8,
}

fn ffi_monitors(monitors: &[crate::rdp::RdpMonitorInput]) -> Vec<XaxaRdpMonitor> {
    monitors
        .iter()
        .map(|m| XaxaRdpMonitor {
            left: m.left,
            top: m.top,
            width: m.width,
            height: m.height,
            scale_factor: m.scale_factor.unwrap_or(100),
            is_primary: u8::from(m.is_primary),
        })
        .collect()
}

#[repr(C)]
#[derive(Clone, Copy)]
struct XaxaRdpDirtyRect {
    x: u16,
    y: u16,
    w: u16,
    h: u16,
}

type OnPaintBatchFn =
    unsafe extern "C" fn(*mut c_void, *const u8, u32, *const XaxaRdpDirtyRect, usize);
type OnYuvRectFn = unsafe extern "C" fn(
    *mut c_void,
    u16,
    u16,
    u16,
    u16,
    *const u8,
    u32,
    *const u8,
    u32,
    *const u8,
    u32,
);
type OnCopyRectFn = unsafe extern "C" fn(*mut c_void, u16, u16, u16, u16, u16, u16);
type OnRepaintFn = unsafe extern "C" fn(*mut c_void, u64, u16, u16, *const u8, u32);
type OnSnapshotFn = unsafe extern "C" fn(*mut c_void, u16, u16, *const u8, u32);
type OnResizeFn = unsafe extern "C" fn(*mut c_void, u16, u16);
type OnCursorFn = unsafe extern "C" fn(*mut c_void, u8, u16, u16, u16, u16, *const u8, usize);
type OnClipboardFn = unsafe extern "C" fn(*mut c_void, *const c_char, usize);
type OnClipboardImageFn = unsafe extern "C" fn(*mut c_void, u8, *const u8, usize);
type OnCapsFn = unsafe extern "C" fn(*mut c_void, u8, u8);
type OnStatsFn = unsafe extern "C" fn(*mut c_void, u32, u64, *const c_char, u8);

#[repr(C)]
struct XaxaRdpCallbacks {
    userdata: *mut c_void,
    on_paint_batch: Option<OnPaintBatchFn>,
    on_yuv420_rect: Option<OnYuvRectFn>,
    on_yuv444_rect: Option<OnYuvRectFn>,
    on_copy_rect: Option<OnCopyRectFn>,
    on_repaint: Option<OnRepaintFn>,
    on_snapshot: Option<OnSnapshotFn>,
    on_resize: Option<OnResizeFn>,
    on_cursor: Option<OnCursorFn>,
    on_clipboard_text: Option<OnClipboardFn>,
    on_clipboard_image: Option<OnClipboardImageFn>,
    on_capabilities: Option<OnCapsFn>,
    on_stats: Option<OnStatsFn>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct RdpStatsEvent<'a> {
    conn_id: &'a str,
    fps: u32,
    wire_bytes_per_sec: u64,
    codec: &'a str,
    hw_decode: bool,
}

#[repr(C)]
struct XaxaRdpConnectOut {
    status: i32,
    width: u16,
    height: u16,
    error_code: u32,
    error_msg: [c_char; 256],
    cert_fp: [c_char; 128],
    cert_is_changed: u8,
}

impl Default for XaxaRdpConnectOut {
    fn default() -> Self {
        Self {
            status: 0,
            width: 0,
            height: 0,
            error_code: 0,
            error_msg: [0; 256],
            cert_fp: [0; 128],
            cert_is_changed: 0,
        }
    }
}

/// Bridge library file name, looked up next to the binary and in `../lib/xaxa-terminal/`.
#[cfg(target_os = "macos")]
const BRIDGE_FILE: &str = "libxaxa_freerdp.dylib";
#[cfg(not(target_os = "macos"))]
const BRIDGE_FILE: &str = "libxaxa_freerdp.so";

/// Declares the bridge functions once: a table filled from the loaded library and same-named
/// wrappers, so call sites read like ordinary FFI calls.
macro_rules! bridge_api {
    ($(fn $name:ident($($arg:ident: $ty:ty),*) $(-> $ret:ty)?;)*) => {
        struct Bridge {
            $($name: unsafe extern "C" fn($($ty),*) $(-> $ret)?,)*
            _lib: libloading::Library,
        }

        impl Bridge {
            /// # Safety
            /// The library must be a FreeRDP bridge built from c/freerdp_bridge.c (same signatures).
            unsafe fn from_library(lib: libloading::Library) -> Result<Self, libloading::Error> {
                unsafe {
                    Ok(Self {
                        $($name: *lib.get(concat!(stringify!($name), "\0").as_bytes())?,)*
                        _lib: lib,
                    })
                }
            }
        }

        $(
            #[allow(clippy::too_many_arguments)]
            unsafe fn $name($($arg: $ty),*) $(-> $ret)? {
                unsafe { (loaded_bridge().$name)($($arg),*) }
            }
        )*
    };
}

bridge_api! {
    fn xaxa_freerdp_new(cfg: *const XaxaRdpConfig, cbs: *const XaxaRdpCallbacks) -> *mut XaxaRdpSession;
    fn xaxa_freerdp_connect(sess: *mut XaxaRdpSession, out: *mut XaxaRdpConnectOut) -> i32;
    fn xaxa_freerdp_run_loop(sess: *mut XaxaRdpSession, out_error_code: *mut u32, out_error_msg: *mut c_char, out_error_msg_cap: usize);
    fn xaxa_freerdp_request_stop(sess: *mut XaxaRdpSession);
    fn xaxa_freerdp_free(sess: *mut XaxaRdpSession);
    fn xaxa_freerdp_pending_commands(sess: *mut XaxaRdpSession) -> i32;
    fn xaxa_freerdp_send_pointer(sess: *mut XaxaRdpSession, x: u16, y: u16, buttons: u8, wheel_delta: i16, wheel_x: i16);
    fn xaxa_freerdp_send_key(sess: *mut XaxaRdpSession, scancode: u8, extended: u8, down: u8);
    fn xaxa_freerdp_send_unicode(sess: *mut XaxaRdpSession, code_unit: u16, down: u8);
    fn xaxa_freerdp_sync_locks(sess: *mut XaxaRdpSession, scroll_lock: u8, num_lock: u8, caps_lock: u8);
    fn xaxa_freerdp_release_all(sess: *mut XaxaRdpSession);
    fn xaxa_freerdp_resize(sess: *mut XaxaRdpSession, width: u32, height: u32, scale_factor: u32);
    fn xaxa_freerdp_set_monitors(sess: *mut XaxaRdpSession, monitors: *const XaxaRdpMonitor, count: usize);
    fn xaxa_freerdp_clipboard_send(sess: *mut XaxaRdpSession, utf8: *const c_char, len: usize);
    fn xaxa_freerdp_set_clipboard_enabled(sess: *mut XaxaRdpSession, enabled: u8, leaving: u8);
    fn xaxa_freerdp_fetch_missed_clipboard(sess: *mut XaxaRdpSession);
    fn xaxa_freerdp_set_audio_muted(sess: *mut XaxaRdpSession, muted: u8);
    fn xaxa_freerdp_request_repaint(sess: *mut XaxaRdpSession, tag: u64);
    fn xaxa_freerdp_request_snapshot(sess: *mut XaxaRdpSession);
    fn xaxa_freerdp_set_output_visible(sess: *mut XaxaRdpSession, visible: u8);
}

static BRIDGE: std::sync::OnceLock<Option<Bridge>> = std::sync::OnceLock::new();

fn bridge_candidates() -> Vec<std::path::PathBuf> {
    let mut out = Vec::new();
    if let Some(path) = std::env::var_os("XAXA_FREERDP_BRIDGE") {
        return vec![path.into()];
    }
    #[cfg(debug_assertions)]
    if let Some(path) = option_env!("XAXA_DEV_FREERDP_BRIDGE") {
        out.push(path.into());
    }
    if let Some(dir) = std::env::current_exe()
        .ok()
        .and_then(|e| e.parent().map(|p| p.to_path_buf()))
    {
        out.push(dir.join(BRIDGE_FILE));
        out.push(dir.join("../lib/xaxa-terminal").join(BRIDGE_FILE));
        #[cfg(target_os = "macos")]
        out.push(dir.join("../Frameworks").join(BRIDGE_FILE));
    }
    out
}

/// Loads the FreeRDP 3 bridge once. `false` when the bridge or FreeRDP 3 itself is not installed:
/// RDP then uses the built-in IronRDP engine.
pub(crate) fn available() -> bool {
    BRIDGE
        .get_or_init(|| {
            if std::env::var_os("XAXA_DISABLE_FREERDP3").is_some() {
                return None;
            }
            let mut last_error = None;
            for path in bridge_candidates() {
                if !path.is_file() {
                    continue;
                }
                // SAFETY: only our own bridge file names next to the app binary (or the path the
                // user set in XAXA_FREERDP_BRIDGE) are loaded; its initialisers only set up FreeRDP.
                match unsafe { libloading::Library::new(&path) }
                    .and_then(|lib| unsafe { Bridge::from_library(lib) })
                {
                    Ok(bridge) => return Some(bridge),
                    Err(e) => last_error = Some(format!("{}: {e}", path.display())),
                }
            }
            if let Some(e) = last_error {
                // Most often FreeRDP 3 is not installed (libfreerdp3.so.3 missing)
                eprintln!("FreeRDP 3 bridge not loaded, using IronRDP: {e}");
            }
            None
        })
        .is_some()
}

fn loaded_bridge() -> &'static Bridge {
    BRIDGE
        .get()
        .and_then(Option::as_ref)
        .expect("FreeRDP bridge used before available() returned true")
}

// ---------- Callback State & Zero-Shadow Batch Packing ----------

struct CallbackState {
    app: AppHandle,
    rt: tokio::runtime::Handle,
    conn_id: String,
    ws_tx: crate::desktop_ws::StreamRoute,
    on_frame: Arc<StdMutex<Channel<InvokeResponseBody>>>,
    mirrors: crate::rdp::MirrorMap,
    fb_size: StdMutex<(u16, u16)>,
    caps: StdMutex<(bool, bool)>,
    local_clipboard_text: StdMutex<SyncedText>,
    clipboard_enabled: AtomicBool,
    /// The tab was left: text asked for before that is still taken over until then, once.
    clipboard_late_until: StdMutex<Option<std::time::Instant>>,
    clipboard_epoch: Arc<AtomicU64>,
    next_repaint_tag: AtomicU64,
    pending_repaints: StdMutex<HashMap<u64, Option<String>>>,
    recorder_target: StdMutex<Option<crate::rdp::RecordingSender>>,
    record_dirty: AtomicBool,
}

/// Packs one or more strided RGBX dirty rects from `fb_base` into a single binary packet.
/// Emits `OP_RECT (1)` for a single tile and `OP_RECT_BATCH (5)` for multi-tile frames,
/// without running any per-pixel CPU alpha pass (WebGL2 forces alpha=1.0 on the GPU).
fn pack_batch_frame(
    fb_base: *const u8,
    stride: usize,
    rects: &[XaxaRdpDirtyRect],
) -> Option<Vec<u8>> {
    if fb_base.is_null() || rects.is_empty() || stride == 0 {
        return None;
    }

    if rects.len() == 1 {
        let r = rects[0];
        if r.w == 0 || r.h == 0 {
            return None;
        }
        let row_bytes = usize::from(r.w).checked_mul(4)?;
        let x_off = usize::from(r.x).checked_mul(4)?;
        if x_off.checked_add(row_bytes)? > stride {
            return None;
        }
        let pixel_bytes = row_bytes.checked_mul(usize::from(r.h))?;
        let mut frame = new_rect_frame(r.x, r.y, r.w, r.h, pixel_bytes);
        let base_off = usize::from(r.y).checked_mul(stride)?.checked_add(x_off)?;
        for (row, dst) in frame[RECT_HEADER_LEN..]
            .chunks_exact_mut(row_bytes)
            .enumerate()
        {
            let src = unsafe {
                std::slice::from_raw_parts(fb_base.add(base_off + row * stride), row_bytes)
            };
            dst.copy_from_slice(src);
        }
        return Some(frame);
    }

    let mut total_bytes = 3usize;
    let mut valid_count = 0u16;
    for r in rects {
        if r.w == 0 || r.h == 0 {
            continue;
        }
        let row_bytes = usize::from(r.w).checked_mul(4)?;
        let x_off = usize::from(r.x).checked_mul(4)?;
        if x_off.checked_add(row_bytes)? > stride {
            continue;
        }
        let pixel_bytes = row_bytes.checked_mul(usize::from(r.h))?;
        total_bytes = total_bytes.checked_add(8)?.checked_add(pixel_bytes)?;
        valid_count = valid_count.checked_add(1)?;
    }
    if valid_count == 0 {
        return None;
    }

    let mut frame = Vec::with_capacity(total_bytes);
    frame.push(OP_RECT_BATCH);
    frame.extend_from_slice(&valid_count.to_le_bytes());

    for r in rects {
        if r.w == 0 || r.h == 0 {
            continue;
        }
        let row_bytes = usize::from(r.w) * 4;
        let x_off = usize::from(r.x) * 4;
        if x_off + row_bytes > stride {
            continue;
        }
        frame.extend_from_slice(&r.x.to_le_bytes());
        frame.extend_from_slice(&r.y.to_le_bytes());
        frame.extend_from_slice(&r.w.to_le_bytes());
        frame.extend_from_slice(&r.h.to_le_bytes());
        let base_off = usize::from(r.y) * stride + x_off;
        for row in 0..usize::from(r.h) {
            let src = unsafe {
                std::slice::from_raw_parts(fb_base.add(base_off + row * stride), row_bytes)
            };
            frame.extend_from_slice(src);
        }
    }
    Some(frame)
}

unsafe extern "C" fn cb_on_paint_batch(
    userdata: *mut c_void,
    fb_base: *const u8,
    stride: u32,
    rects: *const XaxaRdpDirtyRect,
    count: usize,
) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if userdata.is_null() || fb_base.is_null() || rects.is_null() || count == 0 {
            return;
        }
        let cb = unsafe { &*(userdata as *const CallbackState) };
        let slice = unsafe { std::slice::from_raw_parts(rects, count) };
        let Some(frame) = pack_batch_frame(fb_base, stride as usize, slice) else {
            return;
        };
        cb.record_dirty.store(true, Ordering::Release);
        let _ = broadcast_frame(&cb.ws_tx, &cb.on_frame, &cb.mirrors, frame);
    }));
}

#[allow(clippy::too_many_arguments)]
fn pack_yuv_rect_frame(
    op: u8,
    x: u16,
    y: u16,
    w: u16,
    h: u16,
    y_plane: *const u8,
    y_stride: usize,
    u_plane: *const u8,
    u_stride: usize,
    v_plane: *const u8,
    v_stride: usize,
    chroma_shift: u8,
) -> Option<Vec<u8>> {
    if y_plane.is_null() || u_plane.is_null() || v_plane.is_null() || w == 0 || h == 0 {
        return None;
    }
    let yw = usize::from(w);
    let yh = usize::from(h);
    let cw = yw >> chroma_shift;
    let ch = yh >> chroma_shift;
    if cw == 0 || ch == 0 || y_stride < yw || u_stride < cw || v_stride < cw {
        return None;
    }
    let y_bytes = yw.checked_mul(yh)?;
    let c_bytes = cw.checked_mul(ch)?;
    let total = 9usize
        .checked_add(y_bytes)?
        .checked_add(c_bytes)?
        .checked_add(c_bytes)?;
    let mut frame = Vec::with_capacity(total);
    frame.push(op);
    frame.extend_from_slice(&x.to_le_bytes());
    frame.extend_from_slice(&y.to_le_bytes());
    frame.extend_from_slice(&w.to_le_bytes());
    frame.extend_from_slice(&h.to_le_bytes());

    for row in 0..yh {
        let src = unsafe { std::slice::from_raw_parts(y_plane.add(row * y_stride), yw) };
        frame.extend_from_slice(src);
    }
    for row in 0..ch {
        let src = unsafe { std::slice::from_raw_parts(u_plane.add(row * u_stride), cw) };
        frame.extend_from_slice(src);
    }
    for row in 0..ch {
        let src = unsafe { std::slice::from_raw_parts(v_plane.add(row * v_stride), cw) };
        frame.extend_from_slice(src);
    }
    Some(frame)
}

unsafe extern "C" fn cb_on_yuv420_rect(
    userdata: *mut c_void,
    x: u16,
    y: u16,
    w: u16,
    h: u16,
    y_plane: *const u8,
    y_stride: u32,
    u_plane: *const u8,
    u_stride: u32,
    v_plane: *const u8,
    v_stride: u32,
) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if userdata.is_null() {
            return;
        }
        let cb = unsafe { &*(userdata as *const CallbackState) };
        let Some(frame) = pack_yuv_rect_frame(
            OP_YUV420_RECT,
            x,
            y,
            w,
            h,
            y_plane,
            y_stride as usize,
            u_plane,
            u_stride as usize,
            v_plane,
            v_stride as usize,
            1,
        ) else {
            return;
        };
        cb.record_dirty.store(true, Ordering::Release);
        let _ = broadcast_frame(&cb.ws_tx, &cb.on_frame, &cb.mirrors, frame);
    }));
}

unsafe extern "C" fn cb_on_yuv444_rect(
    userdata: *mut c_void,
    x: u16,
    y: u16,
    w: u16,
    h: u16,
    y_plane: *const u8,
    y_stride: u32,
    u_plane: *const u8,
    u_stride: u32,
    v_plane: *const u8,
    v_stride: u32,
) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if userdata.is_null() {
            return;
        }
        let cb = unsafe { &*(userdata as *const CallbackState) };
        let Some(frame) = pack_yuv_rect_frame(
            OP_YUV444_RECT,
            x,
            y,
            w,
            h,
            y_plane,
            y_stride as usize,
            u_plane,
            u_stride as usize,
            v_plane,
            v_stride as usize,
            0,
        ) else {
            return;
        };
        cb.record_dirty.store(true, Ordering::Release);
        let _ = broadcast_frame(&cb.ws_tx, &cb.on_frame, &cb.mirrors, frame);
    }));
}

unsafe extern "C" fn cb_on_copy_rect(
    userdata: *mut c_void,
    dst_x: u16,
    dst_y: u16,
    w: u16,
    h: u16,
    src_x: u16,
    src_y: u16,
) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if userdata.is_null() || w == 0 || h == 0 {
            return;
        }
        let cb = unsafe { &*(userdata as *const CallbackState) };
        let mut frame = Vec::with_capacity(13);
        frame.push(OP_COPY);
        frame.extend_from_slice(&dst_x.to_le_bytes());
        frame.extend_from_slice(&dst_y.to_le_bytes());
        frame.extend_from_slice(&w.to_le_bytes());
        frame.extend_from_slice(&h.to_le_bytes());
        frame.extend_from_slice(&src_x.to_le_bytes());
        frame.extend_from_slice(&src_y.to_le_bytes());
        cb.record_dirty.store(true, Ordering::Release);
        let _ = broadcast_frame(&cb.ws_tx, &cb.on_frame, &cb.mirrors, frame);
    }));
}

unsafe extern "C" fn cb_on_repaint(
    userdata: *mut c_void,
    tag: u64,
    width: u16,
    height: u16,
    fb_base: *const u8,
    stride: u32,
) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if userdata.is_null() || fb_base.is_null() || width == 0 || height == 0 {
            return;
        }
        let cb = unsafe { &*(userdata as *const CallbackState) };
        let mirror_id = cb
            .pending_repaints
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&tag)
            .flatten();

        if !crate::vault::is_unlocked() {
            return;
        }
        let part = |region: Option<FrameRegion>| {
            let region = region.unwrap_or(FrameRegion::whole(width, height));
            let rect = region.clipped(width, height)?;
            let rect = XaxaRdpDirtyRect {
                x: rect.left,
                y: rect.top,
                w: rect.right - rect.left + 1,
                h: rect.bottom - rect.top + 1,
            };
            pack_batch_frame(fb_base, stride as usize, &[rect])
        };

        if let Some(mid) = mirror_id {
            if let Some(sink) = cb
                .mirrors
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get_mut(&mid)
            {
                sink.send(encode_resize_frame(width, height));
                if let Some(frame) = part(sink.region) {
                    sink.send(frame);
                }
            }
        } else {
            let main = cb.mirrors.lock().unwrap_or_else(|e| e.into_inner()).main;
            let _ = send_primary_frame(&cb.ws_tx, &cb.on_frame, encode_resize_frame(width, height));
            if let Some(frame) = part(main) {
                let _ = send_primary_frame(&cb.ws_tx, &cb.on_frame, frame);
            }
            let (dc, cl) = *cb.caps.lock().unwrap_or_else(|e| e.into_inner());
            let _ = cb.app.emit(
                "rdp-capabilities",
                RdpCapabilitiesEvent {
                    conn_id: &cb.conn_id,
                    display_control: dc,
                    clipboard: cl,
                },
            );
        }
    }));
}

unsafe extern "C" fn cb_on_snapshot(
    userdata: *mut c_void,
    width: u16,
    height: u16,
    fb_base: *const u8,
    stride: u32,
) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if userdata.is_null() || fb_base.is_null() || width == 0 || height == 0 {
            return;
        }
        let cb = unsafe { &*(userdata as *const CallbackState) };
        let guard = cb.recorder_target.lock().unwrap_or_else(|e| e.into_inner());
        let Some(ref target) = *guard else {
            return;
        };
        // Asked for before the vault locked, answered after it
        if !crate::vault::desktop_visible() {
            return;
        }
        let Ok(slot) = target.try_reserve() else {
            cb.record_dirty.store(true, Ordering::Release);
            return;
        };
        let row_bytes = usize::from(width) * 4;
        let stride_usize = stride as usize;
        if stride_usize < row_bytes {
            return;
        }
        let mut buf = Vec::with_capacity(row_bytes * usize::from(height));
        for row in 0..usize::from(height) {
            let src =
                unsafe { std::slice::from_raw_parts(fb_base.add(row * stride_usize), row_bytes) };
            buf.extend_from_slice(src);
        }
        slot.send(Some((width, height, buf)));
    }));
}

unsafe extern "C" fn cb_on_resize(userdata: *mut c_void, width: u16, height: u16) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if userdata.is_null() || width == 0 || height == 0 {
            return;
        }
        let cb = unsafe { &*(userdata as *const CallbackState) };
        if let Ok(mut sz) = cb.fb_size.lock() {
            *sz = (width, height);
        }
        cb.record_dirty.store(true, Ordering::Release);
        let _ = broadcast_frame(
            &cb.ws_tx,
            &cb.on_frame,
            &cb.mirrors,
            encode_resize_frame(width, height),
        );
    }));
}

/// Cursor bitmaps over this edge (the largest the client offers) are rejected: a hostile server would otherwise make the
/// base64 event allocation grow without a meaningful bound.
const CURSOR_BITMAP_MAX_EDGE: u16 = 384;

/// Validates an RDP cursor bitmap header against its RGBA payload length. Zero or oversized
/// dimensions and a length that is not exactly `width * height * 4` are rejected; the
/// multiplication stays within `usize` because the dimensions are bounded first.
fn valid_cursor_bitmap(width: u16, height: u16, rgba_len: usize) -> bool {
    if width == 0
        || height == 0
        || width > CURSOR_BITMAP_MAX_EDGE
        || height > CURSOR_BITMAP_MAX_EDGE
    {
        return false;
    }
    usize::from(width) * usize::from(height) * 4 == rgba_len
}

unsafe extern "C" fn cb_on_cursor(
    userdata: *mut c_void,
    kind: u8,
    width: u16,
    height: u16,
    hotspot_x: u16,
    hotspot_y: u16,
    rgba_data: *const u8,
    rgba_len: usize,
) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if userdata.is_null() {
            return;
        }
        let cb = unsafe { &*(userdata as *const CallbackState) };
        let evt = match kind {
            XAXA_CURSOR_DEFAULT => RdpCursorEvent {
                conn_id: &cb.conn_id,
                kind: "default",
                width: None,
                height: None,
                hotspot_x: None,
                hotspot_y: None,
                rgba_base64: None,
            },
            XAXA_CURSOR_HIDDEN => RdpCursorEvent {
                conn_id: &cb.conn_id,
                kind: "hidden",
                width: None,
                height: None,
                hotspot_x: None,
                hotspot_y: None,
                rgba_base64: None,
            },
            XAXA_CURSOR_BITMAP
                if !rgba_data.is_null() && valid_cursor_bitmap(width, height, rgba_len) =>
            {
                let bytes = unsafe { std::slice::from_raw_parts(rgba_data, rgba_len) };
                RdpCursorEvent {
                    conn_id: &cb.conn_id,
                    kind: "bitmap",
                    width: Some(width),
                    height: Some(height),
                    hotspot_x: Some(hotspot_x),
                    hotspot_y: Some(hotspot_y),
                    rgba_base64: Some(base64::engine::general_purpose::STANDARD.encode(bytes)),
                }
            }
            _ => return,
        };
        let _ = cb.app.emit("rdp-cursor", evt);
    }));
}

unsafe extern "C" fn cb_on_clipboard_text(userdata: *mut c_void, utf8: *const c_char, len: usize) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if userdata.is_null() || utf8.is_null() {
            return;
        }
        let cb = unsafe { &*(userdata as *const CallbackState) };
        // The bridge only reports text while the sync is off if it was asked for before the tab was left.
        let late = !cb.clipboard_enabled.load(Ordering::Acquire);
        if !crate::rdp::may_take_text(
            crate::vault::is_unlocked(),
            !late,
            &mut cb
                .clipboard_late_until
                .lock()
                .unwrap_or_else(|e| e.into_inner()),
            std::time::Instant::now(),
        ) {
            return;
        }
        let bytes = unsafe { std::slice::from_raw_parts(utf8 as *const u8, len) };
        let Some(text) = remote_clipboard_text(bytes) else {
            return;
        };
        cb.clipboard_epoch.fetch_add(1, Ordering::AcqRel);
        if let Ok(mut slot) = cb.local_clipboard_text.lock() {
            slot.set(Some(to_crlf(&text)));
            if late {
                slot.pause();
            }
        }
        let _ = cb.app.emit(
            "rdp-clipboard",
            RdpClipboardEvent {
                conn_id: &cb.conn_id,
                text: local_line_ends(text),
                late,
            },
        );
    }));
}

/// Remote clipboard text, or None past the limit the IronRDP engine uses: a huge copy on the server would
/// otherwise be serialized into one event and pasted into the local clipboard.
fn remote_clipboard_text(bytes: &[u8]) -> Option<String> {
    (bytes.len() <= crate::rdp::CLIPBOARD_LIMIT)
        .then(|| String::from_utf8_lossy(bytes).into_owned())
}

fn png_crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &b in data {
        crc ^= u32::from(b);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320u32 & mask);
        }
    }
    !crc
}

fn push_png_chunk(out: &mut Vec<u8>, tag: &[u8; 4], payload: &[u8]) {
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    let start = out.len();
    out.extend_from_slice(tag);
    out.extend_from_slice(payload);
    let crc = png_crc32(&out[start..]);
    out.extend_from_slice(&crc.to_be_bytes());
}

/// Converts a 24-bit or 32-bit uncompressed Windows `CF_DIB` (`BITMAPINFOHEADER`)
/// buffer (e.g. from `Win+Shift+S` on Windows) into standard PNG bytes.
fn dib_to_png(dib: &[u8]) -> Option<Vec<u8>> {
    if dib.len() < 40 {
        return None;
    }
    let header_size = u32::from_le_bytes(dib[0..4].try_into().ok()?) as usize;
    if header_size < 40 || header_size > dib.len() {
        return None;
    }
    let width_i32 = i32::from_le_bytes(dib[4..8].try_into().ok()?);
    let height_i32 = i32::from_le_bytes(dib[8..12].try_into().ok()?);
    let bpp = u16::from_le_bytes(dib[14..16].try_into().ok()?);
    let compression = u32::from_le_bytes(dib[16..20].try_into().ok()?);
    if width_i32 <= 0 || height_i32 == 0 || (bpp != 24 && bpp != 32) {
        return None;
    }
    // BI_RGB = 0, BI_BITFIELDS = 3 (extra 12-byte color masks immediately follow 40-byte header)
    if compression != 0 && compression != 3 {
        return None;
    }
    let width = width_i32 as usize;
    let height = height_i32.unsigned_abs() as usize;
    if width > 8192 || height > 8192 {
        return None;
    }
    let top_down = height_i32 < 0;
    let mask_extra = if compression == 3 && header_size == 40 {
        12usize
    } else {
        0usize
    };
    let pixel_offset = header_size.checked_add(mask_extra)?;
    let bytes_per_px = usize::from(bpp / 8);
    let src_stride = (width * bytes_per_px).div_ceil(4) * 4;
    let needed = pixel_offset.checked_add(src_stride.checked_mul(height)?)?;
    if dib.len() < needed {
        return None;
    }

    let mut raw = Vec::with_capacity((width * 3 + 1) * height);
    for y in 0..height {
        let src_y = if top_down { y } else { height - 1 - y };
        let row = &dib[pixel_offset + src_y * src_stride..pixel_offset + (src_y + 1) * src_stride];
        raw.push(0u8); // PNG filter type 0 (None)
        for x in 0..width {
            let off = x * bytes_per_px;
            // DIB stores BGR(A); PNG color type 2 expects RGB.
            raw.push(row[off + 2]);
            raw.push(row[off + 1]);
            raw.push(row[off]);
        }
    }

    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(&raw).ok()?;
    let idat = encoder.finish().ok()?;

    let mut png = Vec::with_capacity(64 + idat.len());
    png.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);
    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&(width as u32).to_be_bytes());
    ihdr[4..8].copy_from_slice(&(height as u32).to_be_bytes());
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    push_png_chunk(&mut png, b"IHDR", &ihdr);
    push_png_chunk(&mut png, b"IDAT", &idat);
    push_png_chunk(&mut png, b"IEND", &[]);
    Some(png)
}

unsafe extern "C" fn cb_on_clipboard_image(
    userdata: *mut c_void,
    is_png: u8,
    data: *const u8,
    len: usize,
) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if userdata.is_null() || data.is_null() || len == 0 || len > 32 * 1024 * 1024 {
            return;
        }
        let cb = unsafe { &*(userdata as *const CallbackState) };
        if !crate::vault::is_unlocked() || !cb.clipboard_enabled.load(Ordering::Acquire) {
            return;
        }
        let epoch = cb.clipboard_epoch.clone();
        let version = epoch.fetch_add(1, Ordering::AcqRel).wrapping_add(1);
        let app = cb.app.clone();
        let id = cb.conn_id.clone();
        let raw = unsafe { std::slice::from_raw_parts(data, len) }.to_vec();
        cb.rt.spawn_blocking(move || {
            let png = if is_png != 0 {
                Some(raw)
            } else {
                dib_to_png(&raw)
            };
            if let Some(bytes) = png
                && app
                    .state::<RdpManager>()
                    .sessions
                    .lock()
                    .unwrap()
                    .get(&id)
                    .is_some_and(|s| s.clipboard && !s.view_only)
                && epoch.load(Ordering::Acquire) == version
                && crate::vault::is_unlocked()
            {
                let written = os_clipboard_write_png(&bytes).is_ok();
                if let Some(s) = app
                    .state::<RdpManager>()
                    .sessions
                    .lock()
                    .unwrap()
                    .get_mut(&id)
                {
                    s.server_image = written;
                }
            }
        });
    }));
}

unsafe extern "C" fn cb_on_stats(
    userdata: *mut c_void,
    fps: u32,
    wire_bytes_per_sec: u64,
    codec: *const c_char,
    hw_decode: u8,
) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if userdata.is_null() {
            return;
        }
        let cb = unsafe { &*(userdata as *const CallbackState) };
        let codec_str = if codec.is_null() {
            "GDI".to_string()
        } else {
            unsafe { CStr::from_ptr(codec) }
                .to_string_lossy()
                .into_owned()
        };
        let _ = cb.app.emit(
            "rdp-stats",
            RdpStatsEvent {
                conn_id: &cb.conn_id,
                fps,
                wire_bytes_per_sec,
                codec: &codec_str,
                hw_decode: hw_decode != 0,
            },
        );
    }));
}

unsafe extern "C" fn cb_on_capabilities(userdata: *mut c_void, disp_ready: u8, clip_ready: u8) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if userdata.is_null() {
            return;
        }
        let cb = unsafe { &*(userdata as *const CallbackState) };
        let dc = disp_ready != 0;
        let cl = clip_ready != 0;
        if let Ok(mut caps) = cb.caps.lock() {
            *caps = (dc, cl);
        }
        let _ = cb.app.emit(
            "rdp-capabilities",
            RdpCapabilitiesEvent {
                conn_id: &cb.conn_id,
                display_control: dc,
                clipboard: cl,
            },
        );
    }));
}

// ---------- Ownership Wrapper (Guarantees Zero UAF / Zero Leaks) ----------

#[derive(Clone, Copy)]
struct SendSessionPtr(*mut XaxaRdpSession);
unsafe impl Send for SendSessionPtr {}
unsafe impl Sync for SendSessionPtr {}

impl SendSessionPtr {
    fn raw(self) -> *mut XaxaRdpSession {
        self.0
    }
}

#[derive(Clone, Copy)]
struct SendCbPtr(*const CallbackState);
unsafe impl Send for SendCbPtr {}

impl SendCbPtr {
    fn raw(self) -> *const CallbackState {
        self.0
    }
}

struct FreeRdpHandle {
    sess: SendSessionPtr,
    cb_raw: SendCbPtr,
    loop_thread: Option<std::thread::JoinHandle<()>>,
}

impl FreeRdpHandle {
    fn raw(&self) -> *mut XaxaRdpSession {
        self.sess.0
    }
}

impl Drop for FreeRdpHandle {
    fn drop(&mut self) {
        let sess = self.sess;
        let cb_raw = self.cb_raw;
        let thread = self.loop_thread.take();
        unsafe {
            xaxa_freerdp_request_stop(sess.raw());
        }
        let cleanup = Arc::new(StdMutex::new(Some((sess, cb_raw, thread))));
        let task_cleanup = cleanup.clone();
        if let Err(e) = std::thread::Builder::new()
            .name("xaxa-rdp-cleanup".into())
            .spawn(move || {
                let Some((sess, cb_raw, thread)) = task_cleanup
                    .lock()
                    .unwrap_or_else(|x| x.into_inner())
                    .take()
                else {
                    return;
                };
                if let Some(th) = thread {
                    let _ = th.join();
                }
                release_session(sess, Some(cb_raw));
            })
        {
            // Thread creation failed (limit): clean up here rather than leaking the session and callback state.
            if let Some((sess, cb_raw, thread)) =
                cleanup.lock().unwrap_or_else(|x| x.into_inner()).take()
            {
                if let Some(th) = thread {
                    let _ = th.join();
                }
                release_session(sess, Some(cb_raw));
            }
            eprintln!("xaxa-rdp-cleanup thread failed: {e}");
        }
    }
}

/// Frees the FreeRDP context and callback state, then returns their freed heap pages to the OS.
fn release_session(sess: SendSessionPtr, cb_raw: Option<SendCbPtr>) {
    unsafe {
        xaxa_freerdp_free(sess.raw());
        if let Some(cb) = cb_raw {
            drop(Arc::from_raw(cb.raw()));
        }
    }
    crate::trim_heap();
}

fn lock_session(
    slot: &StdMutex<Option<SendSessionPtr>>,
) -> std::sync::MutexGuard<'_, Option<SendSessionPtr>> {
    slot.lock().unwrap_or_else(|e| e.into_inner())
}

/// Ends a running `xaxa_freerdp_connect`; `false` when it already returned. The lock is held during
/// the call, so the connect thread cannot free the session meanwhile.
fn stop_connecting(slot: &StdMutex<Option<SendSessionPtr>>) -> bool {
    let mut slot = lock_session(slot);
    let Some(sess) = slot.take() else {
        return false;
    };
    unsafe { xaxa_freerdp_request_stop(sess.raw()) };
    true
}

struct AbortOnDrop(Option<tokio::task::JoinHandle<()>>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        if let Some(t) = self.0.take() {
            t.abort();
        }
    }
}

// ---------- Helpers ----------

fn quality_code(quality: Option<&str>) -> u8 {
    match quality.map(str::trim) {
        Some("lan") => XAXA_QUALITY_LAN,
        Some("low") => XAXA_QUALITY_LOW,
        _ => XAXA_QUALITY_BALANCED,
    }
}

fn cbuf_to_string(buf: &[c_char]) -> String {
    let bytes: &[u8] = unsafe { std::slice::from_raw_parts(buf.as_ptr() as *const u8, buf.len()) };
    let nul = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
    String::from_utf8_lossy(&bytes[..nul]).into_owned()
}

fn send_input_to_freerdp(sess: *mut XaxaRdpSession, input: RdpInput) {
    match input {
        RdpInput::Pointer {
            x,
            y,
            buttons,
            wheel_delta,
            wheel_x,
        } => unsafe {
            xaxa_freerdp_send_pointer(sess, x, y, buttons, wheel_delta, wheel_x);
        },
        RdpInput::Key {
            scancode,
            extended,
            down,
        } => unsafe {
            xaxa_freerdp_send_key(sess, scancode, u8::from(extended), u8::from(down));
        },
        RdpInput::UnicodeKey { ch, down } => {
            let mut units = [0u16; 2];
            for unit in ch.encode_utf16(&mut units).iter().copied() {
                unsafe {
                    xaxa_freerdp_send_unicode(sess, unit, u8::from(down));
                }
            }
        }
        RdpInput::TypeText(text) => {
            let mut units = [0u16; 2];
            for ch in text.chars() {
                match ch {
                    '\r' => {}
                    '\n' => unsafe {
                        xaxa_freerdp_send_key(sess, 0x1C, 0, 1);
                        xaxa_freerdp_send_key(sess, 0x1C, 0, 0);
                    },
                    '\t' => unsafe {
                        xaxa_freerdp_send_key(sess, 0x0F, 0, 1);
                        xaxa_freerdp_send_key(sess, 0x0F, 0, 0);
                    },
                    c => {
                        for unit in c.encode_utf16(&mut units).iter().copied() {
                            unsafe {
                                xaxa_freerdp_send_unicode(sess, unit, 1);
                                xaxa_freerdp_send_unicode(sess, unit, 0);
                            }
                        }
                    }
                }
            }
        }
        RdpInput::SyncLocks {
            scroll_lock,
            num_lock,
            caps_lock,
        } => unsafe {
            xaxa_freerdp_sync_locks(
                sess,
                u8::from(scroll_lock),
                u8::from(num_lock),
                u8::from(caps_lock),
            );
        },
        RdpInput::Fence(_) => unreachable!(),
        RdpInput::ReleaseAll => unsafe {
            xaxa_freerdp_release_all(sess);
        },
    }
}

// ---------- Entry Point Called From `rdp_connect` ----------

pub(crate) async fn connect_embedded(
    app: &AppHandle,
    state: &RdpManager,
    ssh: &SshState,
    opts: ConnectOpts,
    jump_profile_id: Option<String>,
    on_frame: Channel<InvokeResponseBody>,
) -> CmdResult<RdpConnectResult> {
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
        owned_ssh_conn_id: _,
    } = opts;

    // Checked before the jump tunnel opens: an early return after it would leak the SSH connection.
    let c_user = CString::new(username.as_str()).map_err(|_| "err.profile.username".to_string())?;
    let c_pass = CString::new(password.as_str()).map_err(|_| "err.rdp.handshake".to_string())?;
    let host_key = rdp_cert_pin_key(&host, port);
    let via_gateway = extras.gateway.is_some();
    let pin = crate::tls::cert_pin(host_key.clone()).await;
    let previous = pin.clone().unwrap_or_default();

    let (connect_host, connect_port, owned_ssh_conn_id, jump_proxy_task) = if let Some(jump_id) =
        jump_profile_id.clone()
    {
        let (mut remote_stream, ssh_conn_id) = ssh::open_direct_tcpip_via_jump(
            app,
            ssh,
            &jump_id,
            jump_conn_id.as_deref(),
            &host,
            port,
        )
        .await?;
        // A connection the caller made stays open for its next attempt (password, certificate).
        let own = Some(&ssh_conn_id) != jump_conn_id.as_ref();
        let listener = match TcpListener::bind("127.0.0.1:0").await {
            Ok(l) => l,
            Err(e) => {
                if own {
                    let _ = ssh::ssh_disconnect(app.clone(), ssh_conn_id).await;
                }
                return Err(e.to_string());
            }
        };
        let local_port = match listener.local_addr() {
            Ok(addr) => addr.port(),
            Err(e) => {
                if own {
                    let _ = ssh::ssh_disconnect(app.clone(), ssh_conn_id).await;
                }
                return Err(e.to_string());
            }
        };
        let proxy_task = tokio::spawn(async move {
            if let Ok((mut local_stream, _)) = listener.accept().await {
                let _ = local_stream.set_nodelay(true);
                let _ = tokio::io::copy_bidirectional(&mut local_stream, &mut remote_stream).await;
            }
        });
        (
            "127.0.0.1".to_string(),
            local_port,
            Some(ssh_conn_id),
            Some(proxy_task),
        )
    } else {
        (host.clone(), port, None, None)
    };

    let cleanup_jump =
        |proxy: Option<tokio::task::JoinHandle<()>>, cid: Option<String>, app_c: AppHandle| {
            let cid = cid.filter(|id| Some(id) != jump_conn_id.as_ref());
            async move {
                if let Some(t) = proxy {
                    t.abort();
                }
                if let Some(id) = cid {
                    let _ = ssh::ssh_disconnect(app_c, id).await;
                }
            }
        };

    let conn_id = uuid::Uuid::new_v4().to_string();
    let on_frame_shared = Arc::new(StdMutex::new(on_frame));
    let ws_tx_shared: crate::desktop_ws::StreamRoute = Arc::new(StdMutex::new(None));
    let ws_server_shared: Arc<StdMutex<Option<DesktopWsServer>>> = Arc::new(StdMutex::new(None));
    let mirrors_shared = crate::rdp::MirrorMap::default();

    let cb_state = Arc::new(CallbackState {
        app: app.clone(),
        rt: tokio::runtime::Handle::current(),
        conn_id: conn_id.clone(),
        ws_tx: ws_tx_shared.clone(),
        on_frame: on_frame_shared.clone(),
        mirrors: mirrors_shared.clone(),
        fb_size: StdMutex::new((width, height)),
        caps: StdMutex::new((false, false)),
        local_clipboard_text: StdMutex::default(),
        clipboard_enabled: AtomicBool::new(clipboard && !view_only),
        clipboard_late_until: StdMutex::default(),
        clipboard_epoch: Arc::default(),
        next_repaint_tag: AtomicU64::new(1),
        pending_repaints: StdMutex::new(HashMap::new()),
        recorder_target: StdMutex::new(None),
        record_dirty: AtomicBool::new(true),
    });

    let Ok(c_host) = CString::new(connect_host.as_str()) else {
        cleanup_jump(jump_proxy_task, owned_ssh_conn_id, app.clone()).await;
        return Err("err.profile.host".into());
    };
    let c_domain = domain.as_deref().and_then(|d| CString::new(d).ok());
    let c_pin = pin.as_deref().and_then(|p| CString::new(p).ok());
    let c_share = shared_folder
        .as_deref()
        .map(str::trim)
        .filter(|f| !f.is_empty() && !f.chars().any(char::is_control))
        .and_then(|f| CString::new(f).ok());

    let cb_raw = SendCbPtr(Arc::into_raw(cb_state.clone()));
    let qual = quality_code(quality.as_deref());
    let sf = scale_factor.unwrap_or(100);
    let kbd = keyboard_layout.unwrap_or(0);
    let audio_on = audio.unwrap_or(true);
    let mic_on = microphone.unwrap_or(false);
    let redirects_devices = mic_on || c_share.is_some() || extras.printers || extras.smartcards;
    let ptr_on = enable_server_pointer.unwrap_or(true);
    let (sec_tls, sec_nla) = crate::rdp::security_protocols(security.as_deref());
    // Values are validated in rdp_connect; an interior NUL just drops the option.
    let c_opt = |v: &Option<String>| v.as_deref().and_then(|v| CString::new(v).ok());
    let c_gw_host = extras
        .gateway
        .as_ref()
        .and_then(|(h, _)| CString::new(h.as_str()).ok());
    let gw_port = extras.gateway.as_ref().map_or(0, |(_, p)| *p);
    let c_shell = c_opt(&extras.start_program);
    let c_lb = c_opt(&extras.load_balance_info);
    let ffi_mons = ffi_monitors(&extras.monitors);
    let (printers, smartcards, admin_session) =
        (extras.printers, extras.smartcards, extras.admin_session);
    let c_ptr = |v: &Option<CString>| v.as_ref().map_or(std::ptr::null(), |s| s.as_ptr());

    // A gateway may wait for an MFA approval, so it gets more time.
    let limit = if c_gw_host.is_some() {
        Duration::from_secs(120)
    } else {
        crate::net::CONNECT_TIMEOUT + HANDSHAKE_TIMEOUT
    };
    let connecting = Arc::new(StdMutex::new(None::<SendSessionPtr>));
    let connecting_task = connecting.clone();
    let mut connect_task = tokio::task::spawn_blocking(move || {
        let cfg = XaxaRdpConfig {
            host: c_host.as_ptr(),
            port: connect_port,
            username: c_user.as_ptr(),
            password: c_pass.as_ptr(),
            domain: c_domain.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
            pinned_cert_fp: c_pin.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
            shared_folder: c_share.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
            width: u32::from(width),
            height: u32::from(height),
            scale_factor: sf,
            keyboard_layout: kbd,
            quality: qual,
            clipboard: u8::from(clipboard && !view_only),
            audio: u8::from(audio_on),
            microphone: u8::from(mic_on),
            enable_server_pointer: u8::from(ptr_on),
            gpu_video: u8::from(gpu_video),
            security_tls: u8::from(sec_tls),
            security_nla: u8::from(sec_nla),
            legacy_tls: u8::from(legacy_tls),
            gateway_host: c_ptr(&c_gw_host),
            gateway_port: gw_port,
            start_program: c_ptr(&c_shell),
            load_balance_info: c_ptr(&c_lb),
            monitors: ffi_mons.as_ptr(),
            monitor_count: ffi_mons.len() as u32,
            printers: u8::from(printers),
            smartcards: u8::from(smartcards),
            admin_session: u8::from(admin_session),
        };
        let cbs = XaxaRdpCallbacks {
            userdata: cb_raw.raw() as *mut c_void,
            on_paint_batch: Some(cb_on_paint_batch),
            on_yuv420_rect: Some(cb_on_yuv420_rect),
            on_yuv444_rect: Some(cb_on_yuv444_rect),
            on_copy_rect: Some(cb_on_copy_rect),
            on_repaint: Some(cb_on_repaint),
            on_snapshot: Some(cb_on_snapshot),
            on_resize: Some(cb_on_resize),
            on_cursor: Some(cb_on_cursor),
            on_clipboard_text: Some(cb_on_clipboard_text),
            on_clipboard_image: Some(cb_on_clipboard_image),
            on_capabilities: Some(cb_on_capabilities),
            on_stats: Some(cb_on_stats),
        };

        let sess = unsafe { xaxa_freerdp_new(&cfg, &cbs) };
        if sess.is_null() {
            unsafe {
                drop(Arc::from_raw(cb_raw.raw()));
            }
            return Err("failed to initialize FreeRDP 3 context".to_string());
        }

        let mut out = XaxaRdpConnectOut::default();
        *lock_session(&connecting_task) = Some(SendSessionPtr(sess));
        let status = unsafe { xaxa_freerdp_connect(sess, &mut out) };
        // Emptied by the timeout below: the session is being stopped even if it just connected.
        let in_time = lock_session(&connecting_task).take().is_some();
        if status == XAXA_RDP_OK && in_time {
            Ok(Ok((SendSessionPtr(sess), cb_raw, out.width, out.height)))
        } else {
            release_session(SendSessionPtr(sess), Some(cb_raw));
            Ok(Err(out))
        }
    });
    // FreeRDP reads the negotiation reply without a time limit of its own.
    let hs_res = match tokio::time::timeout(limit, &mut connect_task).await {
        Ok(res) => res,
        Err(_) => {
            let stopped = stop_connecting(&connecting);
            let res = connect_task.await;
            if stopped {
                cleanup_jump(jump_proxy_task, owned_ssh_conn_id, app.clone()).await;
                return Err("err.rdp.timeout".into());
            }
            res
        }
    };

    let (sess_ptr, cb_raw, actual_w, actual_h) = match hs_res {
        Ok(Ok(Ok(tuple))) => tuple,
        Ok(Ok(Err(out))) => {
            // Before the jump host's connection is closed. Through a gateway the server cannot be reached directly.
            let reason = if out.status == XAXA_RDP_CERT_UNTRUSTED && !via_gateway {
                let probed = crate::rdp_native::probe_target_cert(
                    app,
                    ssh,
                    (&host, port),
                    &username,
                    security.as_deref(),
                    jump_profile_id.as_deref(),
                    owned_ssh_conn_id.as_deref(),
                )
                .await;
                crate::rdp::probed_reason(probed, &cbuf_to_string(&out.cert_fp))
            } else {
                "invalid"
            };
            cleanup_jump(jump_proxy_task, owned_ssh_conn_id, app.clone()).await;
            return match out.status {
                XAXA_RDP_AUTH_FAILED => Ok(RdpConnectResult::AuthFailed {
                    message: cbuf_to_string(&out.error_msg),
                }),
                XAXA_RDP_CERT_UNTRUSTED => Ok(RdpConnectResult::CertUntrusted {
                    host,
                    port,
                    fingerprint: cbuf_to_string(&out.cert_fp),
                    reason,
                    previous,
                }),
                XAXA_RDP_GATEWAY_CERT => Err("err.rdp.gatewayCert".into()),
                _ => {
                    let msg = cbuf_to_string(&out.error_msg);
                    Err(crate::err!("err.rdp.handshake", error = msg))
                }
            };
        }
        Ok(Err(e)) => {
            cleanup_jump(jump_proxy_task, owned_ssh_conn_id, app.clone()).await;
            return Err(crate::err!("err.rdp.handshake", error = e));
        }
        Err(e) => {
            cleanup_jump(jump_proxy_task, owned_ssh_conn_id, app.clone()).await;
            return Err(crate::err!("err.rdp.handshake", error = e));
        }
    };

    if let Ok(mut sz) = cb_state.fb_size.lock() {
        *sz = (actual_w, actual_h);
    }

    if save_secret
        && typed_secret
        && let Some(pid) = profile_id
    {
        ssh::save_secret(Some(pid), Some(password)).await;
    }

    let (input_tx, mut input_rx) = mpsc::channel::<RdpInput>(INPUT_QUEUE_CAP);
    let (control_tx, mut control_rx) = mpsc::channel::<RdpControl>(32);
    let (loop_done_tx, mut loop_done_rx) = oneshot::channel::<Option<String>>();

    let thread_name = format!("xaxa-rdp-{}", &conn_id[..conn_id.len().min(8)]);
    let loop_thread = match std::thread::Builder::new()
        .name(thread_name)
        .spawn(move || {
            let mut err_code: u32 = 0;
            let mut err_buf = [0 as c_char; 256];
            unsafe {
                xaxa_freerdp_run_loop(
                    sess_ptr.raw(),
                    &mut err_code,
                    err_buf.as_mut_ptr(),
                    err_buf.len(),
                );
            }
            let reason = if err_code != 0 {
                let msg = cbuf_to_string(&err_buf);
                // FreeRDP's error class 1 carries the server's errorInfo code.
                let ended = (err_code >> 16 == 1)
                    .then(|| crate::rdp::deliberate_end(err_code & 0xFFFF))
                    .flatten();
                if let Some(ended) = ended {
                    Some(ended.to_string())
                } else if msg.is_empty() {
                    Some(format!("RDP error 0x{err_code:08x}"))
                } else {
                    Some(msg)
                }
            } else {
                None
            };
            let _ = loop_done_tx.send(reason);
        }) {
        Ok(th) => th,
        Err(e) => {
            unsafe {
                xaxa_freerdp_request_stop(sess_ptr.raw());
            }
            release_session(sess_ptr, Some(cb_raw));
            cleanup_jump(jump_proxy_task, owned_ssh_conn_id, app.clone()).await;
            return Err(e.to_string());
        }
    };

    let freerdp_handle = FreeRdpHandle {
        sess: sess_ptr,
        cb_raw,
        loop_thread: Some(loop_thread),
    };

    let task_conn_id = conn_id.clone();
    let task_app = app.clone();
    let task_cb = cb_state.clone();
    let task_ws_tx = ws_tx_shared.clone();
    let task_ws_server = ws_server_shared.clone();

    let mut sessions = state.sessions.lock().unwrap();
    let session_task = tokio::spawn(async move {
        let handle = freerdp_handle;
        let _jump_proxy = AbortOnDrop(jump_proxy_task);
        let mut recorder: Option<RdpRecorder> = None;
        let mut record_tick = tokio::time::interval(Duration::from_millis(66));
        record_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        let reason: Option<String> = 'session: loop {
            tokio::select! {
                done = &mut loop_done_rx => {
                    break done.ok().flatten();
                }
                maybe_input = input_rx.recv() => {
                    let Some(inp) = maybe_input else {
                        break None;
                    };
                    let target = if matches!(inp, RdpInput::Fence(_)) { 0 } else { 512 };
                    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
                    loop {
                        let pending = unsafe { xaxa_freerdp_pending_commands(handle.raw()) };
                        if pending < 0 || tokio::time::Instant::now() >= deadline {
                            break 'session Some("err.desktop.busy".into());
                        }
                        if pending <= target { break; }
                        tokio::time::sleep(Duration::from_millis(2)).await;
                    }
                    if let RdpInput::Fence(tx) = inp {
                        let _ = tx.send(());
                    } else {
                        send_input_to_freerdp(handle.raw(), inp);
                    }
                }
                _ = record_tick.tick(), if recorder.is_some() => {
                    if !RdpRecorder::check(&mut recorder, &task_app, &task_conn_id) {
                        *task_cb.recorder_target.lock().unwrap_or_else(|e| e.into_inner()) = None;
                    } else if task_cb.record_dirty.swap(false, Ordering::AcqRel) {
                        unsafe { xaxa_freerdp_request_snapshot(handle.raw()); }
                    } else if let Some(rec) = recorder.as_ref() {
                        let _ = rec.frame_tx.try_send(None);
                    }
                },
                Some(ctrl) = control_rx.recv() => {
                    match ctrl {
                        RdpControl::Resize { width, height, scale_factor } => unsafe {
                            xaxa_freerdp_resize(handle.raw(), width, height, scale_factor.unwrap_or(100));
                        },
                        RdpControl::SetMonitors(monitors) => {
                            let ffi_mons = ffi_monitors(&monitors);
                            if !ffi_mons.is_empty() {
                                unsafe {
                                    xaxa_freerdp_set_monitors(handle.raw(), ffi_mons.as_ptr(), ffi_mons.len());
                                }
                            }
                        }
                        RdpControl::ClipboardSend(text) => {
                            if !text.is_empty() {
                                // Sent while the sync is off, the server gets it once: it is announced again after.
                                let synced = task_cb.clipboard_enabled.load(Ordering::Relaxed);
                                if let Ok(mut slot) = task_cb.local_clipboard_text.lock() {
                                    slot.set(synced.then(|| text.clone()));
                                }
                                let bytes = text.as_bytes();
                                unsafe {
                                    xaxa_freerdp_clipboard_send(
                                        handle.raw(),
                                        bytes.as_ptr() as *const c_char,
                                        bytes.len(),
                                    );
                                }
                            }
                        }
                        RdpControl::ClipboardSyncIfChanged(text) => {
                            if task_cb.clipboard_enabled.load(Ordering::Relaxed) {
                                // Empty text withdraws the text this session announced (see CMD_CLIPBOARD_SEND).
                                let should_send = {
                                    let mut slot = task_cb
                                        .local_clipboard_text
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner());
                                    let differs = slot.differs(&text);
                                    if differs {
                                        slot.set((!text.is_empty()).then(|| text.clone()));
                                    }
                                    differs
                                };
                                if should_send {
                                    let bytes = text.as_bytes();
                                    unsafe {
                                        xaxa_freerdp_clipboard_send(
                                            handle.raw(),
                                            bytes.as_ptr() as *const c_char,
                                            bytes.len(),
                                        );
                                    }
                                } else if !text.is_empty() {
                                    // Nothing was copied here since: take over what the server copied meanwhile.
                                    unsafe { xaxa_freerdp_fetch_missed_clipboard(handle.raw()) };
                                }
                            }
                        }
                        RdpControl::SetClipboard { enabled, leaving } => {
                            // Only leaving the tab itself starts the time, not a later switch between other tabs.
                            if !leaving || task_cb.clipboard_enabled.load(Ordering::Acquire) {
                                *task_cb
                                    .clipboard_late_until
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner()) =
                                    leaving.then(|| std::time::Instant::now() + crate::rdp::LATE_CLIPBOARD);
                            }
                            task_cb.clipboard_epoch.fetch_add(1, Ordering::AcqRel);
                            task_cb.clipboard_enabled.store(enabled, Ordering::Release);
                            if !enabled {
                                let announced = task_cb.caps.lock().unwrap_or_else(|e| e.into_inner()).1;
                                let mut slot =
                                    task_cb.local_clipboard_text.lock().unwrap_or_else(|e| e.into_inner());
                                if announced {
                                    slot.pause();
                                } else {
                                    slot.set(None);
                                }
                            }
                            unsafe {
                                xaxa_freerdp_set_clipboard_enabled(
                                    handle.raw(),
                                    u8::from(enabled),
                                    u8::from(leaving),
                                );
                            }
                        }
                        RdpControl::SetAudioMuted(muted) => unsafe {
                            xaxa_freerdp_set_audio_muted(handle.raw(), u8::from(muted));
                        },
                        RdpControl::SetOutputVisible(visible) => unsafe {
                            xaxa_freerdp_set_output_visible(handle.raw(), u8::from(visible));
                        },
                        RdpControl::StartRecord { path, reply } => {
                            let (rw, rh) = *task_cb.fb_size.lock().unwrap_or_else(|e| e.into_inner());
                            task_cb.record_dirty.store(true, Ordering::Release);
                            let result = RdpRecorder::begin(&mut recorder, &path, rw, rh);
                            if let Some(rec) = recorder.as_ref() {
                                *task_cb.recorder_target.lock().unwrap_or_else(|e| e.into_inner()) = Some(rec.frame_tx.clone());
                            }
                            let _ = reply.send(result);
                        }
                        RdpControl::StopRecord(reply) => {
                            *task_cb.recorder_target.lock().unwrap_or_else(|e| e.into_inner()) = None;
                            RdpRecorder::finish(recorder.take(), reply);
                        }
                        RdpControl::RepaintFull { mirror_id } => {
                            let tag = task_cb.next_repaint_tag.fetch_add(1, Ordering::Relaxed);
                            task_cb
                                .pending_repaints
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .insert(tag, mirror_id);
                            unsafe {
                                xaxa_freerdp_request_repaint(handle.raw(), tag);
                            }
                        }
                    }
                }
            }
        };

        task_cb.clipboard_enabled.store(false, Ordering::Release);
        task_cb.clipboard_epoch.fetch_add(1, Ordering::AcqRel);
        *task_cb
            .recorder_target
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
        if let Some(rec) = recorder.take() {
            task_app
                .state::<RdpManager>()
                .finish_recording(&task_conn_id, rec);
        }
        drop(_jump_proxy);
        drop(handle);

        if let Some(srv) = task_ws_server.lock().unwrap().take() {
            srv.stop();
        }
        *task_ws_tx.lock().unwrap() = None;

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
    });

    let handle = RdpSessionHandle {
        input_tx,
        releases: Default::default(),
        redirects_devices,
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
        target: host_key,
    };
    sessions.insert(conn_id.clone(), handle);

    Ok(RdpConnectResult::Connected {
        conn_id,
        width: actual_w,
        height: actual_h,
        name: host,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vnc::OP_RECT;

    #[test]
    fn pack_batch_frame_single_rect_emits_op_rect() {
        let stride = 16usize; // 4px wide
        let mut fb = vec![0u8; stride * 3];
        for y in 0..3usize {
            for x in 0..4usize {
                let off = y * stride + x * 4;
                fb[off] = (x * 10) as u8;
                fb[off + 1] = (y * 20) as u8;
                fb[off + 2] = 0x55;
                fb[off + 3] = 0x00;
            }
        }
        let rects = [XaxaRdpDirtyRect {
            x: 1,
            y: 1,
            w: 2,
            h: 2,
        }];
        let frame = pack_batch_frame(fb.as_ptr(), stride, &rects).unwrap();
        assert_eq!(frame.len(), 9 + 2 * 2 * 4);
        assert_eq!(frame[0], OP_RECT);
        assert_eq!(u16::from_le_bytes([frame[1], frame[2]]), 1);
        assert_eq!(u16::from_le_bytes([frame[3], frame[4]]), 1);
        assert_eq!(u16::from_le_bytes([frame[5], frame[6]]), 2);
        assert_eq!(u16::from_le_bytes([frame[7], frame[8]]), 2);
        assert_eq!(
            &frame[9..],
            &[
                10, 20, 0x55, 0x00, 20, 20, 0x55, 0x00, 10, 40, 0x55, 0x00, 20, 40, 0x55, 0x00,
            ]
        );
    }

    #[test]
    fn pack_batch_frame_multiple_rects_emits_op_rect_batch() {
        let stride = 16usize; // 4px wide
        let mut fb = vec![0u8; stride * 2];
        // pixel (0,0) = [1,2,3,4], pixel (2,1) = [5,6,7,8]
        fb[0..4].copy_from_slice(&[1, 2, 3, 4]);
        fb[stride + 8..stride + 12].copy_from_slice(&[5, 6, 7, 8]);

        let rects = [
            XaxaRdpDirtyRect {
                x: 0,
                y: 0,
                w: 1,
                h: 1,
            },
            XaxaRdpDirtyRect {
                x: 2,
                y: 1,
                w: 1,
                h: 1,
            },
        ];
        let frame = pack_batch_frame(fb.as_ptr(), stride, &rects).unwrap();
        assert_eq!(frame[0], OP_RECT_BATCH);
        assert_eq!(u16::from_le_bytes([frame[1], frame[2]]), 2);
        // Rect 0: header (8) + 4 bytes
        assert_eq!(u16::from_le_bytes([frame[3], frame[4]]), 0);
        assert_eq!(u16::from_le_bytes([frame[5], frame[6]]), 0);
        assert_eq!(u16::from_le_bytes([frame[7], frame[8]]), 1);
        assert_eq!(u16::from_le_bytes([frame[9], frame[10]]), 1);
        assert_eq!(&frame[11..15], &[1, 2, 3, 4]);
        // Rect 1: header (8) + 4 bytes
        assert_eq!(u16::from_le_bytes([frame[15], frame[16]]), 2);
        assert_eq!(u16::from_le_bytes([frame[17], frame[18]]), 1);
        assert_eq!(u16::from_le_bytes([frame[19], frame[20]]), 1);
        assert_eq!(u16::from_le_bytes([frame[21], frame[22]]), 1);
        assert_eq!(&frame[23..27], &[5, 6, 7, 8]);
    }

    #[test]
    fn remote_clipboard_text_is_bounded() {
        assert_eq!(remote_clipboard_text(b"abc").as_deref(), Some("abc"));
        assert!(remote_clipboard_text(&vec![b'a'; crate::rdp::CLIPBOARD_LIMIT]).is_some());
        assert!(remote_clipboard_text(&vec![b'a'; crate::rdp::CLIPBOARD_LIMIT + 1]).is_none());
    }

    #[test]
    fn cursor_bitmap_dimensions_and_length_are_validated() {
        assert!(valid_cursor_bitmap(1, 1, 4));
        assert!(valid_cursor_bitmap(32, 32, 32 * 32 * 4));
        assert!(valid_cursor_bitmap(
            CURSOR_BITMAP_MAX_EDGE,
            CURSOR_BITMAP_MAX_EDGE,
            usize::from(CURSOR_BITMAP_MAX_EDGE) * usize::from(CURSOR_BITMAP_MAX_EDGE) * 4
        ));
        // Zero and oversized dimensions are rejected before any size multiplication.
        assert!(!valid_cursor_bitmap(0, 1, 0));
        assert!(!valid_cursor_bitmap(1, 0, 0));
        assert!(!valid_cursor_bitmap(0, 0, 0));
        assert!(!valid_cursor_bitmap(
            CURSOR_BITMAP_MAX_EDGE + 1,
            1,
            usize::from(CURSOR_BITMAP_MAX_EDGE + 1) * 4
        ));
        assert!(!valid_cursor_bitmap(
            1,
            CURSOR_BITMAP_MAX_EDGE + 1,
            usize::from(CURSOR_BITMAP_MAX_EDGE + 1) * 4
        ));
        assert!(!valid_cursor_bitmap(u16::MAX, u16::MAX, usize::MAX));
        // The RGBA length must match width * height * 4 exactly.
        assert!(!valid_cursor_bitmap(2, 2, 0));
        assert!(!valid_cursor_bitmap(2, 2, 15));
        assert!(!valid_cursor_bitmap(2, 2, 17));
        assert!(!valid_cursor_bitmap(2, 2, usize::MAX));
    }

    #[test]
    fn quality_code_maps_presets() {
        assert_eq!(quality_code(Some("lan")), XAXA_QUALITY_LAN);
        assert_eq!(quality_code(Some("low")), XAXA_QUALITY_LOW);
        assert_eq!(quality_code(Some("balanced")), XAXA_QUALITY_BALANCED);
        assert_eq!(quality_code(None), XAXA_QUALITY_BALANCED);
    }

    #[test]
    fn cbuf_to_string_stops_at_nul() {
        let mut buf = [0 as c_char; 16];
        for (i, b) in b"hello\0world".iter().enumerate() {
            buf[i] = *b as c_char;
        }
        assert_eq!(cbuf_to_string(&buf), "hello");
    }

    #[test]
    fn dib_to_png_converts_32bit_windows_dib_to_valid_png() {
        // Minimal 2x2 32-bit bottom-up BI_RGB DIB
        let mut dib = vec![0u8; 40 + 2 * 2 * 4];
        dib[0..4].copy_from_slice(&40u32.to_le_bytes());
        dib[4..8].copy_from_slice(&2i32.to_le_bytes());
        dib[8..12].copy_from_slice(&2i32.to_le_bytes());
        dib[12..14].copy_from_slice(&1u16.to_le_bytes());
        dib[14..16].copy_from_slice(&32u16.to_le_bytes());
        let png = dib_to_png(&dib).expect("valid PNG");
        assert_eq!(&png[0..8], &[137, 80, 78, 71, 13, 10, 26, 10]);
        assert_eq!(&png[12..16], b"IHDR");
        assert_eq!(&png[png.len() - 8..png.len() - 4], b"IEND");
    }

    #[test]
    fn c_bridge_session_new_configure_and_free_roundtrip() {
        // The bridge is only built on machines with the FreeRDP 3 development files
        if !available() {
            assert!(
                std::env::var_os("XAXA_REQUIRE_FREERDP3").is_none(),
                "the FreeRDP bridge could not be loaded"
            );
            eprintln!("no FreeRDP 3 bridge, test skipped");
            return;
        }
        let host = CString::new("127.0.0.1").unwrap();
        let user = CString::new("testuser").unwrap();
        let pass = CString::new("testpass").unwrap();
        let domain = CString::new("WORKGROUP").unwrap();
        let pin = CString::new("AA:BB:CC:DD:EE:FF").unwrap();
        let share = CString::new("/tmp").unwrap();
        let gw = CString::new("gw.example.com").unwrap();
        let shell = CString::new("C:\\Tools\\app.exe").unwrap();
        let lb = CString::new("tsv://MS Terminal Services Plugin.1.Pool").unwrap();
        // Primary second and a monitor left of it: the bridge moves the primary to (0,0)
        let monitors = ffi_monitors(&[
            crate::rdp::RdpMonitorInput {
                left: -1920,
                top: 0,
                width: 1920,
                height: 1080,
                is_primary: false,
                scale_factor: None,
            },
            crate::rdp::RdpMonitorInput {
                left: 0,
                top: 0,
                width: 2560,
                height: 1440,
                is_primary: true,
                scale_factor: Some(125),
            },
        ]);

        let cfg = XaxaRdpConfig {
            host: host.as_ptr(),
            port: 3389,
            username: user.as_ptr(),
            password: pass.as_ptr(),
            domain: domain.as_ptr(),
            pinned_cert_fp: pin.as_ptr(),
            shared_folder: share.as_ptr(),
            width: 1920,
            height: 1080,
            scale_factor: 125,
            keyboard_layout: 0,
            quality: XAXA_QUALITY_LAN,
            clipboard: 1,
            audio: 1,
            microphone: 1,
            enable_server_pointer: 1,
            gpu_video: 0,
            security_tls: 1,
            security_nla: 0,
            legacy_tls: 1,
            gateway_host: gw.as_ptr(),
            gateway_port: 8443,
            start_program: shell.as_ptr(),
            load_balance_info: lb.as_ptr(),
            monitors: monitors.as_ptr(),
            monitor_count: monitors.len() as u32,
            printers: 1,
            smartcards: 1,
            admin_session: 1,
        };
        let cbs = XaxaRdpCallbacks {
            userdata: std::ptr::null_mut(),
            on_paint_batch: None,
            on_yuv420_rect: None,
            on_yuv444_rect: None,
            on_copy_rect: None,
            on_repaint: None,
            on_snapshot: None,
            on_resize: None,
            on_cursor: None,
            on_clipboard_text: None,
            on_clipboard_image: None,
            on_capabilities: None,
            on_stats: None,
        };

        let sess = unsafe { xaxa_freerdp_new(&cfg, &cbs) };
        assert!(!sess.is_null(), "xaxa_freerdp_new returned NULL");
        unsafe {
            xaxa_freerdp_send_pointer(sess, 10, 10, 1, 0, 0);
            xaxa_freerdp_send_pointer(sess, 100, 100, 1, 0, 0);
            xaxa_freerdp_send_pointer(sess, 110, 110, 1, 0, 0);
            assert_eq!(xaxa_freerdp_pending_commands(sess), 2);
            xaxa_freerdp_send_pointer(sess, 120, 120, 0, 0, 0);
            xaxa_freerdp_send_pointer(sess, 130, 130, 0, 0, 0);
            assert_eq!(xaxa_freerdp_pending_commands(sess), 4);
            xaxa_freerdp_send_pointer(sess, 100, 200, 1, 120, 0);
            xaxa_freerdp_send_pointer(sess, 105, 205, 1, 0, 0);
            xaxa_freerdp_send_key(sess, 0x1E, 0, 1);
            xaxa_freerdp_send_unicode(sess, 'ğ' as u16, 1);
            xaxa_freerdp_sync_locks(sess, 0, 1, 0);
            xaxa_freerdp_resize(sess, 2560, 1440, 100);
            xaxa_freerdp_clipboard_send(sess, b"hi".as_ptr() as *const c_char, 2);
            xaxa_freerdp_set_clipboard_enabled(sess, 0, 0);
            xaxa_freerdp_set_audio_muted(sess, 1);
            xaxa_freerdp_request_repaint(sess, 1);
            xaxa_freerdp_set_output_visible(sess, 0);
            xaxa_freerdp_set_output_visible(sess, 1);
            xaxa_freerdp_request_snapshot(sess);
            xaxa_freerdp_request_snapshot(sess);
            xaxa_freerdp_release_all(sess);
            xaxa_freerdp_request_stop(sess);
            release_session(SendSessionPtr(sess), None);
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn c_bridge_keeps_the_clipboard_text_across_a_tab_switch() {
        const LIBS: &str = "freerdp3 freerdp-client3 winpr3";
        let sh = |script: String| {
            std::process::Command::new("sh")
                .args(["-c", &script])
                .status()
                .unwrap()
                .success()
        };
        if !sh(format!("pkg-config --exists {LIBS}")) {
            assert!(
                std::env::var_os("XAXA_REQUIRE_FREERDP3").is_none(),
                "the FreeRDP 3 development files are missing"
            );
            eprintln!("no FreeRDP 3 development files, test skipped");
            return;
        }
        assert!(sh(format!(
            "set -e; dir=$(mktemp -d); trap 'rm -rf \"$dir\"' EXIT; \
             av=$(pkg-config --cflags libavcodec libavutil 2>/dev/null) && av=\"$av -DXAXA_HAS_AVCODEC=1\" || av=; \
             cc -std=c11 -D_POSIX_C_SOURCE=200809L -Wno-deprecated-declarations $(pkg-config --cflags {LIBS}) $av \
             -o \"$dir/t\" c/clipboard_test.c $(pkg-config --libs {LIBS}) -ldl; \"$dir/t\""
        )));
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "live RDP server: XAXA_E2E_RDP / XAXA_E2E_RDP_USER / XAXA_E2E_RDP_PASSWORD"]
    fn live_server_releases_gfx_decode_threads_and_fds() {
        if !available() {
            assert!(
                std::env::var_os("XAXA_REQUIRE_FREERDP3").is_none(),
                "the FreeRDP bridge could not be loaded"
            );
            return;
        }
        let Ok(addr) = std::env::var("XAXA_E2E_RDP") else {
            return;
        };
        let (host, port) = addr.rsplit_once(':').expect("host:port");
        let host = CString::new(host.trim_matches(['[', ']'])).expect("host");
        let port: u16 = port.parse().expect("port");
        let user = CString::new(std::env::var("XAXA_E2E_RDP_USER").expect("user")).expect("user");
        let pass =
            CString::new(std::env::var("XAXA_E2E_RDP_PASSWORD").expect("password")).expect("pass");
        let cbs = XaxaRdpCallbacks {
            userdata: std::ptr::null_mut(),
            on_paint_batch: None,
            on_yuv420_rect: None,
            on_yuv444_rect: None,
            on_copy_rect: None,
            on_repaint: None,
            on_snapshot: None,
            on_resize: None,
            on_cursor: None,
            on_clipboard_text: None,
            on_clipboard_image: None,
            on_capabilities: None,
            on_stats: None,
        };
        let make = |pin: *const c_char| {
            // SAFETY: all-zero means "not set" for every optional field.
            let mut cfg: XaxaRdpConfig = unsafe { std::mem::zeroed() };
            cfg.host = host.as_ptr();
            cfg.port = port;
            cfg.username = user.as_ptr();
            cfg.password = pass.as_ptr();
            cfg.pinned_cert_fp = pin;
            cfg.width = 800;
            cfg.height = 600;
            cfg.quality = XAXA_QUALITY_BALANCED;
            cfg.security_tls = 1;
            let sess = unsafe { xaxa_freerdp_new(&cfg, &cbs) };
            assert!(!sess.is_null());
            sess
        };
        // First connection learns the self-signed certificate fingerprint, like the trust prompt.
        let probe = make(std::ptr::null());
        let mut out = XaxaRdpConnectOut::default();
        assert_eq!(
            unsafe { xaxa_freerdp_connect(probe, &mut out) },
            XAXA_RDP_CERT_UNTRUSTED
        );
        let pin = CString::new(cbuf_to_string(&out.cert_fp)).expect("fingerprint");
        release_session(SendSessionPtr(probe), None);

        let count = |dir: &str| std::fs::read_dir(dir).map(|d| d.count()).unwrap_or(0);
        let threads_before = count("/proc/self/task");
        let fds_before = count("/proc/self/fd");

        let sess = make(pin.as_ptr());
        let mut out = XaxaRdpConnectOut::default();
        assert_eq!(unsafe { xaxa_freerdp_connect(sess, &mut out) }, XAXA_RDP_OK);
        let ptr = SendSessionPtr(sess);
        let run = std::thread::spawn(move || {
            let mut code = 0u32;
            let mut msg = [0 as c_char; 128];
            unsafe { xaxa_freerdp_run_loop(ptr.raw(), &mut code, msg.as_mut_ptr(), msg.len()) };
        });
        // Let the server send a progressive-codec frame; its decode used to start WinPR's
        // process-global thread pool (one thread and eventfd per CPU) that outlived the session.
        std::thread::sleep(Duration::from_millis(1500));
        unsafe { xaxa_freerdp_request_stop(sess) };
        run.join().unwrap();
        release_session(SendSessionPtr(sess), None);

        let threads_after = count("/proc/self/task");
        let fds_after = count("/proc/self/fd");
        assert!(
            threads_after <= threads_before + 2,
            "RDP close retained threads: {threads_before} -> {threads_after}"
        );
        assert!(
            fds_after <= fds_before + 2,
            "RDP close retained fds: {fds_before} -> {fds_after}"
        );
    }

    /// A server that accepts the TCP connection and never answers the negotiation request.
    #[test]
    fn stop_ends_a_connect_to_a_silent_server() {
        if !available() {
            assert!(
                std::env::var_os("XAXA_REQUIRE_FREERDP3").is_none(),
                "the FreeRDP bridge could not be loaded"
            );
            eprintln!("no FreeRDP 3 bridge, test skipped");
            return;
        }
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let connecting = Arc::new(StdMutex::new(None::<SendSessionPtr>));
        let slot = connecting.clone();
        let connect = std::thread::spawn(move || {
            let host = CString::new("127.0.0.1").unwrap();
            let user = CString::new("testuser").unwrap();
            // SAFETY: plain C structs, all-zero means "not set" for every field.
            let mut cfg: XaxaRdpConfig = unsafe { std::mem::zeroed() };
            let cbs: XaxaRdpCallbacks = unsafe { std::mem::zeroed() };
            cfg.host = host.as_ptr();
            cfg.port = port;
            cfg.username = user.as_ptr();
            cfg.password = user.as_ptr();
            cfg.width = 800;
            cfg.height = 600;
            cfg.security_tls = 1;
            let sess = unsafe { xaxa_freerdp_new(&cfg, &cbs) };
            assert!(!sess.is_null());
            *lock_session(&slot) = Some(SendSessionPtr(sess));
            let mut out = XaxaRdpConnectOut::default();
            let status = unsafe { xaxa_freerdp_connect(sess, &mut out) };
            let stopped = lock_session(&slot).take().is_none();
            unsafe { xaxa_freerdp_free(sess) };
            (status, stopped)
        });
        let _silent = listener.accept().unwrap();
        std::thread::sleep(Duration::from_millis(300));
        assert!(!connect.is_finished(), "FreeRDP gave up by itself");
        let start = std::time::Instant::now();
        assert!(stop_connecting(&connecting));
        let (status, stopped) = connect.join().unwrap();
        assert_ne!(status, XAXA_RDP_OK);
        assert!(stopped);
        assert!(start.elapsed() < Duration::from_secs(5));
        assert!(!stop_connecting(&connecting));
    }
}
