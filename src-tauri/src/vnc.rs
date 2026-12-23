//! Pure-Rust VNC (RFB 3.8 / RFC 6143) client with optional in-memory SSH Jump Host tunneling.
use std::collections::HashMap;
use std::io;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use des::Des;
use des::cipher::{Array, BlockCipherEncrypt, KeyInit};
use flate2::{Decompress, FlushDecompress, Status};
use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{Notify, mpsc};
use tokio::task::JoinHandle;
use zeroize::{Zeroize, Zeroizing};

use crate::net::CONNECT_TIMEOUT;
use crate::profiles::Protocol;
use crate::ssh::{self, SshState};
use crate::types::CmdResult;
use crate::vnc_codec::{
    ENC_COMPRESS_LEVEL_0, ENC_EXT_CLIPBOARD, ENC_JPEG_QUALITY_0, ENC_TIGHT, ENC_ZRLE,
    ExtClipAction, OP_JPEG, TightStreams,
};

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_REASON_LEN: usize = 4096;
const MAX_DESKTOP_NAME_LEN: usize = 4096;
pub(crate) const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;
pub(crate) const MAX_CUT_TEXT_LEN: usize = 2 * 1024 * 1024;
const IO_STALL: Duration = Duration::from_secs(30);
/// How long closing a session waits for its last messages to go out.
const CLOSE_FLUSH: Duration = Duration::from_secs(1);
const WRITE_QUEUE_CAP: usize = 256;

const SEC_NONE: u8 = 1;
const SEC_VNC_AUTH: u8 = 2;
const SEC_VENCRYPT: u8 = 19;
const X509_NONE: u32 = 260;
const X509_VNC: u32 = 261;

trait VncStream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> VncStream for T {}

const ENC_RAW: i32 = 0;
const ENC_COPYRECT: i32 = 1;
const ENC_ZLIB: i32 = 6;
const ENC_DESKTOP_SIZE: i32 = -223;
const ENC_LAST_RECT: i32 = -224;
const ENC_RICH_CURSOR: i32 = -239;
const ENC_EXT_DESKTOP_SIZE: i32 = -308;
const OP_CURSOR: u8 = 9;
const ENC_CONTINUOUS: i32 = -313;
const CONTINUOUS_UPDATES: u8 = 150;
/// TigerVNC only turns continuous updates on for clients that answer fences.
const ENC_FENCE: i32 = -312;
const FENCE: u8 = 248;
const FENCE_REQUEST: u32 = 1 << 31;
/// BlockBefore and BlockAfter: messages are handled one by one, in order, so both always hold.
const FENCE_SUPPORTED: u32 = 0b11;
const MAX_FENCE_PAYLOAD: usize = 64;
/// Whole desktop: three 4K monitors or one 8K monitor fit. A single rect stays below `MAX_FRAME_BYTES`,
/// or is one colour (`DecodedRect::Fill`).
const MAX_SCREEN_PIXELS: usize = 64 * 1024 * 1024;
const OP_RECT_BATCH: u8 = 5;
/// Until the link is measured: JPEG only where it pays off, text lossless.
const INITIAL_QUALITY: VncQuality = VncQuality::High;

pub(crate) const OP_RECT: u8 = 1;
const OP_COPYRECT: u8 = 2;
/// Several frames in one message, each after its length (u32le): a message of 1 KB or more costs the window's main
/// thread a script call and a fetch, and one screen arrives as 30 to 130 JPEG tiles.
const OP_PACK: u8 = 10;
pub(crate) const OP_RESIZE: u8 = 3;
/// Length of the `[op, x, y, w, h]` header in front of a rect frame's pixels.
pub(crate) const RECT_HEADER_LEN: usize = 9;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VncConnectRequest {
    pub host: String,
    pub port: u16,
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
    pub tls: bool,
}

impl Drop for VncConnectRequest {
    fn drop(&mut self) {
        self.secret.zeroize();
    }
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum VncConnectResult {
    #[serde(rename_all = "camelCase")]
    Connected {
        conn_id: String,
        width: u16,
        height: u16,
        name: String,
    },
    NeedSecret,
    CertUntrusted {
        host: String,
        port: u16,
        fingerprint: String,
        reason: &'static str,
        previous: String,
    },
    AuthFailed {
        message: String,
    },
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct VncClipboardEvent<'a> {
    conn_id: &'a str,
    text: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct VncClosedEvent<'a> {
    conn_id: &'a str,
    reason: Option<String>,
}

/// Clipboard state shared by the command side and the reader.
#[derive(Default)]
struct ClipState {
    /// The server speaks Extended Clipboard with text: UTF-8 instead of Latin-1.
    ext: bool,
    /// Our latest clipboard text, sent when the server requests it.
    pending: Option<Arc<str>>,
    /// Text both sides already have: syncing it again would only echo it.
    last: Option<Arc<str>>,
    receive: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Screen {
    id: u32,
    flags: u32,
}

impl Screen {
    fn resize(self, width: u16, height: u16) -> CmdResult<Vec<u8>> {
        check_dimensions(width, height).map_err(|_| "err.rdp.monitorLayout")?;
        let mut msg = vec![251, 0];
        msg.extend(width.to_be_bytes());
        msg.extend(height.to_be_bytes());
        msg.extend([1, 0]);
        msg.extend(self.id.to_be_bytes());
        msg.extend([0; 4]);
        msg.extend(width.to_be_bytes());
        msg.extend(height.to_be_bytes());
        msg.extend(self.flags.to_be_bytes());
        Ok(msg)
    }
}

struct VncSessionHandle {
    screen: Arc<StdMutex<Option<Screen>>>,
    releases: HashMap<Option<u32>, mpsc::OwnedPermit<Vec<u8>>>,
    pointer: (u16, u16),
    write_tx: mpsc::Sender<Vec<u8>>,
    dims: Arc<StdMutex<(u16, u16)>>,
    clip: Arc<StdMutex<ClipState>>,
    on_frame: Arc<StdMutex<Channel<InvokeResponseBody>>>,
    frames: Arc<FrameFlow>,
    view_only: bool,
    /// Quality the user fixed for this session; `None` follows the link speed.
    quality_lock: Arc<StdMutex<Option<VncQuality>>>,
    flow: Arc<StdMutex<UpdateFlow>>,
    /// Asks the reader for one lossless full update (see `LosslessRefresh`).
    recover: Arc<Notify>,
    reader_task: JoinHandle<()>,
    writer_task: JoinHandle<()>,
    owned_ssh_conn_id: Option<String>,
}

impl VncSessionHandle {
    fn release_inputs(&mut self) {
        {
            let mut clip = self.clip.lock().unwrap();
            clip.pending = None;
            clip.receive = false;
        }
        for (key, slot) in self.releases.drain() {
            slot.send(match key {
                Some(k) => encode_key_event(k, false),
                None => encode_pointer_event(self.pointer.0, self.pointer.1, 0),
            });
        }
    }
}

impl VncSessionHandle {
    /// Ends the session after the queued input and the releases of held keys and buttons went out: a server that
    /// does not release them itself would keep a Ctrl pressed. Returns the SSH connection the session owned.
    async fn close(mut self) -> Option<String> {
        self.release_inputs();
        self.reader_task.abort();
        // The writer ends once every sender is gone.
        drop(self.write_tx);
        if tokio::time::timeout(CLOSE_FLUSH, &mut self.writer_task)
            .await
            .is_err()
        {
            self.writer_task.abort();
        }
        self.owned_ssh_conn_id
    }
}

/// Which updates the server may send. A tab nothing shows is `hidden`: it gets none.
#[derive(Default)]
struct UpdateFlow {
    hidden: bool,
    /// The server sends updates on its own (ContinuousUpdates) instead of one per request.
    continuous: bool,
    /// EndOfContinuousUpdates messages that answer our own disable messages.
    ends_due: u32,
}

#[derive(Default)]
pub struct VncManager {
    sessions: StdMutex<HashMap<String, VncSessionHandle>>,
}

impl VncManager {
    pub fn drop_all<R: tauri::Runtime>(app: &AppHandle<R>) {
        if let Some(mgr) = app.try_state::<VncManager>() {
            let drained: Vec<VncSessionHandle> = mgr
                .sessions
                .lock()
                .unwrap()
                .drain()
                .map(|(_, s)| s)
                .collect();
            for s in drained {
                s.reader_task.abort();
                s.writer_task.abort();
            }
        }
    }

    fn take(&self, conn_id: &str) -> Option<VncSessionHandle> {
        self.sessions.lock().unwrap().remove(conn_id)
    }

    fn send_cmd(&self, conn_id: &str, bytes: Vec<u8>, is_input: bool) -> CmdResult<()> {
        let mut map = self.sessions.lock().unwrap();
        let s = map.get_mut(conn_id).ok_or("err.vnc.notFound")?;
        if is_input && s.view_only {
            return Ok(());
        }
        let action = match bytes.as_slice() {
            [4, down, _, _, a, b, c, d] => {
                Some((Some(u32::from_be_bytes([*a, *b, *c, *d])), *down != 0))
            }
            [5, mask, x1, x2, y1, y2] => {
                s.pointer = (
                    u16::from_be_bytes([*x1, *x2]),
                    u16::from_be_bytes([*y1, *y2]),
                );
                Some((None, *mask != 0))
            }
            _ => None,
        };
        crate::rdp::send_paired(
            &s.write_tx,
            &mut s.releases,
            action,
            bytes,
            "err.vnc.closed",
        )
    }

    fn set_clipboard(&self, conn_id: &str, enabled: bool) -> CmdResult<()> {
        let map = self.sessions.lock().unwrap();
        let s = map.get(conn_id).ok_or("err.vnc.notFound")?;
        let mut clip = s.clip.lock().unwrap();
        // Text the user sent stays available to the server while another tab is in front.
        clip.receive = enabled && !s.view_only;
        Ok(())
    }

    fn send_clipboard(&self, conn_id: &str, text: String) -> CmdResult<()> {
        let map = self.sessions.lock().unwrap();
        let s = map.get(conn_id).ok_or("err.vnc.notFound")?;
        if s.view_only {
            return Ok(());
        }
        let mut clip = s.clip.lock().unwrap();
        if text.is_empty() {
            // Clipboard sync was turned off: text not fetched yet is withdrawn.
            clip.last = None;
            if clip.pending.take().is_none() {
                return Ok(());
            }
            return s
                .write_tx
                .try_send(crate::vnc_codec::ext_notify(false))
                .map_err(|e| crate::rdp::queue_error(e, "err.vnc.closed"));
        }
        // RFC 6143 7.5.6: lines end with a newline alone; `ext_provide` adds its own CRLF.
        let text: Arc<str> = text.replace("\r\n", "\n").into();
        let msg = if clip.ext {
            if !crate::vnc_codec::ext_text_fits(&text) {
                return Err("err.vnc.clipboardLimit".into());
            }
            crate::vnc_codec::ext_notify(true)
        } else {
            encode_client_cut_text(&text)?
        };
        let slot = s
            .write_tx
            .try_reserve()
            .map_err(|e| crate::rdp::queue_error(e, "err.vnc.closed"))?;
        if clip.ext {
            clip.pending = Some(text.clone());
        }
        clip.last = Some(text);
        slot.send(msg);
        Ok(())
    }

    /// Whether the local clipboard may go to this session's server on its own.
    fn clipboard_synced(&self, conn_id: &str) -> CmdResult<bool> {
        let map = self.sessions.lock().unwrap();
        let s = map.get(conn_id).ok_or("err.vnc.notFound")?;
        let clip = s.clip.lock().unwrap();
        Ok(clip.receive && !s.view_only)
    }

    /// Sends `text` unless the server already has it or cannot take it (too long, not Latin-1 on an old server).
    fn sync_clipboard(&self, conn_id: &str, text: String) -> CmdResult<()> {
        if text.is_empty() || !self.clipboard_synced(conn_id)? {
            return Ok(());
        }
        // The Windows clipboard has CRLF; the server's own text, kept in `last`, has LF.
        let text = text.replace("\r\n", "\n");
        {
            let map = self.sessions.lock().unwrap();
            let s = map.get(conn_id).ok_or("err.vnc.notFound")?;
            if s.clip.lock().unwrap().last.as_deref() == Some(text.as_str()) {
                return Ok(());
            }
        }
        match self.send_clipboard(conn_id, text) {
            Err(e) if e == "err.vnc.clipboardLimit" || e == "err.vnc.clipboardEncoding" => Ok(()),
            sent => sent,
        }
    }

    /// Stops the server's updates while nothing shows the session; showing it again asks for the whole screen.
    fn set_output_visible(&self, conn_id: &str, visible: bool) -> CmdResult<()> {
        let map = self.sessions.lock().unwrap();
        let s = map.get(conn_id).ok_or("err.vnc.notFound")?;
        let mut flow = s.flow.lock().unwrap();
        if flow.hidden != visible {
            return Ok(());
        }
        let (w, h) = *s.dims.lock().unwrap();
        let mut messages = Vec::new();
        if flow.continuous {
            messages.push(set_continuous(visible, w, h));
        }
        if visible {
            messages.push(encode_fb_update_request(false, 0, 0, w, h));
        }
        if !messages.is_empty() {
            let slots = s.write_tx.try_reserve_many(messages.len()).map_err(|e| {
                // Its frames are dropped either way: showing it again has to ask for the whole screen.
                flow.hidden = true;
                crate::rdp::queue_error(e, "err.vnc.closed")
            })?;
            for (slot, message) in slots.zip(messages) {
                slot.send(message);
            }
        }
        flow.hidden = !visible;
        if flow.hidden && flow.continuous {
            flow.ends_due += 1;
        }
        Ok(())
    }

    /// Fixes the quality (sent to the server at once) or, with `None`, goes back to following the link.
    fn set_quality(&self, conn_id: &str, quality: Option<VncQuality>) -> CmdResult<()> {
        let (tx, lock, recover) = {
            let map = self.sessions.lock().unwrap();
            let s = map.get(conn_id).ok_or("err.vnc.notFound")?;
            (
                s.write_tx.clone(),
                s.quality_lock.clone(),
                s.recover.clone(),
            )
        };
        let mut current = lock.lock().unwrap();
        if let Some(q) = quality {
            tx.try_send(encode_set_encodings(q))
                .map_err(|e| crate::rdp::queue_error(e, "err.vnc.closed"))?;
        }
        *current = quality;
        // The server sends a still screen again only when asked: without this its JPEG pixels stay blurred.
        if quality.is_some_and(|q| q != VncQuality::Low) {
            recover.notify_one();
        }
        Ok(())
    }

    /// Nothing goes in or out while the vault is locked; the window asks for the picture again after unlocking.
    pub(crate) fn lock_desktops(&self) {
        let mut ids = Vec::new();
        for (id, s) in self.sessions.lock().unwrap().iter_mut() {
            s.release_inputs();
            ids.push(id.clone());
        }
        for id in ids {
            let _ = self.set_output_visible(&id, false);
        }
    }

    fn set_view_only(&self, conn_id: &str, view_only: bool) -> CmdResult<()> {
        let mut map = self.sessions.lock().unwrap();
        let s = map.get_mut(conn_id).ok_or("err.vnc.notFound")?;
        if view_only {
            s.release_inputs();
        }
        s.view_only = view_only;
        Ok(())
    }
}

// ---------- VNC DES Authentication (RFC 6143 Section 7.2.2) ----------

/// Builds the 8-byte RFC 6143 DES key: password truncated or zero-padded to 8 bytes,
/// with the bit order of each byte reversed (MSB <-> LSB).
pub(crate) fn vnc_des_key(password: &str) -> Zeroizing<[u8; 8]> {
    let mut key = Zeroizing::new([0u8; 8]);
    for (dst, &src) in key.iter_mut().zip(password.as_bytes().iter().take(8)) {
        *dst = src.reverse_bits();
    }
    key
}

/// Encrypts a 16-byte VNC authentication challenge using DES-ECB (two 8-byte blocks).
pub(crate) fn vnc_des_encrypt(password: &str, challenge: &[u8; 16]) -> [u8; 16] {
    let key = vnc_des_key(password);
    let cipher = Des::new(&Array::from(*key));
    let mut out = [0u8; 16];

    let mut b0 = Array::from(<[u8; 8]>::try_from(&challenge[0..8]).unwrap());
    cipher.encrypt_block(&mut b0);
    out[0..8].copy_from_slice(&b0);

    let mut b1 = Array::from(<[u8; 8]>::try_from(&challenge[8..16]).unwrap());
    cipher.encrypt_block(&mut b1);
    out[8..16].copy_from_slice(&b1);

    out
}

// ---------- Binary Frame Encoding (Rust -> Frontend Channel) ----------

/// `[1u8, x: u16le, y: u16le, w: u16le, h: u16le, ...RGBA pixels (w*h*4 bytes)]` with zeroed pixels,
/// so callers fill `frame[RECT_HEADER_LEN..]` in place and then call `set_opaque`.
pub(crate) fn new_rect_frame(x: u16, y: u16, w: u16, h: u16, pixel_bytes: usize) -> Vec<u8> {
    let mut frame = vec![0u8; RECT_HEADER_LEN + pixel_bytes];
    frame[0] = OP_RECT;
    for (i, v) in [x, y, w, h].into_iter().enumerate() {
        frame[1 + 2 * i..3 + 2 * i].copy_from_slice(&v.to_le_bytes());
    }
    frame
}

/// Forces the alpha byte of every pixel in a rect frame to `0xFF` so 24-bit TrueColor pixels render
/// opaque in Canvas `ImageData`.
pub(crate) fn set_opaque(frame: &mut [u8]) {
    for px in frame[RECT_HEADER_LEN..].as_chunks_mut::<4>().0 {
        px[3] = 0xFF;
    }
}

#[cfg(test)]
fn encode_rect_frame(x: u16, y: u16, w: u16, h: u16, pixels: &mut [u8]) -> Vec<u8> {
    let mut frame = new_rect_frame(x, y, w, h, pixels.len());
    frame[RECT_HEADER_LEN..].copy_from_slice(pixels);
    set_opaque(&mut frame);
    frame
}

/// `[2u8, dstX: u16le, dstY: u16le, w: u16le, h: u16le, srcX: u16le, srcY: u16le]`
pub(crate) fn encode_copyrect_frame(
    dst_x: u16,
    dst_y: u16,
    w: u16,
    h: u16,
    src_x: u16,
    src_y: u16,
) -> Vec<u8> {
    let mut frame = Vec::with_capacity(13);
    frame.push(OP_COPYRECT);
    frame.extend_from_slice(&dst_x.to_le_bytes());
    frame.extend_from_slice(&dst_y.to_le_bytes());
    frame.extend_from_slice(&w.to_le_bytes());
    frame.extend_from_slice(&h.to_le_bytes());
    frame.extend_from_slice(&src_x.to_le_bytes());
    frame.extend_from_slice(&src_y.to_le_bytes());
    frame
}

/// `[3u8, w: u16le, h: u16le]`
pub(crate) fn encode_resize_frame(w: u16, h: u16) -> Vec<u8> {
    let mut frame = Vec::with_capacity(5);
    frame.push(OP_RESIZE);
    frame.extend_from_slice(&w.to_le_bytes());
    frame.extend_from_slice(&h.to_le_bytes());
    frame
}

// ---------- RFB Client-to-Server Messages ----------

/// 32bpp little-endian RGBA (`red_shift=0, green_shift=8, blue_shift=16`).
fn encode_set_pixel_format_rgba() -> [u8; 20] {
    [
        0, // SetPixelFormat
        0, 0, 0,  // padding
        32, // bits-per-pixel
        24, // depth
        0,  // big-endian-flag = 0 (little-endian)
        1,  // true-colour-flag = 1
        0, 255, // red-max = 255
        0, 255, // green-max = 255
        0, 255, // blue-max = 255
        0,   // red-shift = 0
        8,   // green-shift = 8
        16,  // blue-shift = 16
        0, 0, 0, // padding
    ]
}

/// What the session asks the server for, picked from the measured link speed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum VncQuality {
    /// Fast link: no JPEG, light compression.
    Lossless,
    /// JPEG quality 8 for photo-like areas (text stays lossless).
    High,
    /// Slow link: JPEG quality 5, strong compression.
    Low,
}

impl VncQuality {
    /// Tight compression level and JPEG quality (`None`: the server never sends JPEG).
    fn levels(self) -> (i32, Option<i32>) {
        match self {
            Self::Lossless => (1, None),
            Self::High => (2, Some(8)),
            Self::Low => (6, Some(5)),
        }
    }

    /// The tier for a measured throughput in bytes/s; the gaps between the thresholds keep it from flapping.
    pub(crate) fn for_rate(self, bytes_per_sec: f64) -> Self {
        const MBIT: f64 = 125_000.0;
        match self {
            Self::Lossless if bytes_per_sec < 30.0 * MBIT => Self::High,
            Self::High if bytes_per_sec >= 60.0 * MBIT => Self::Lossless,
            Self::High if bytes_per_sec < 2.0 * MBIT => Self::Low,
            Self::Low if bytes_per_sec >= 5.0 * MBIT => Self::High,
            q => q,
        }
    }
}

fn encode_set_encodings(quality: VncQuality) -> Vec<u8> {
    let (level, jpeg) = quality.levels();
    let mut encodings = vec![
        ENC_COPYRECT,
        ENC_TIGHT,
        ENC_ZRLE,
        ENC_ZLIB,
        ENC_RAW,
        ENC_DESKTOP_SIZE,
        ENC_EXT_DESKTOP_SIZE,
        ENC_RICH_CURSOR,
        ENC_LAST_RECT,
        ENC_CONTINUOUS,
        ENC_FENCE,
        ENC_EXT_CLIPBOARD,
        ENC_COMPRESS_LEVEL_0 + level,
    ];
    encodings.extend(jpeg.map(|q| ENC_JPEG_QUALITY_0 + q));
    let mut buf = Vec::with_capacity(4 + encodings.len() * 4);
    buf.push(2); // SetEncodings
    buf.push(0); // padding
    buf.extend_from_slice(&(encodings.len() as u16).to_be_bytes());
    for enc in encodings {
        buf.extend_from_slice(&enc.to_be_bytes());
    }
    buf
}

fn encode_fb_update_request(incremental: bool, x: u16, y: u16, w: u16, h: u16) -> Vec<u8> {
    let mut buf = Vec::with_capacity(10);
    buf.push(3); // FramebufferUpdateRequest
    buf.push(u8::from(incremental));
    buf.extend_from_slice(&x.to_be_bytes());
    buf.extend_from_slice(&y.to_be_bytes());
    buf.extend_from_slice(&w.to_be_bytes());
    buf.extend_from_slice(&h.to_be_bytes());
    buf
}

fn set_continuous(on: bool, w: u16, h: u16) -> Vec<u8> {
    let mut msg = encode_fb_update_request(on, 0, 0, w, h);
    msg[0] = CONTINUOUS_UPDATES;
    msg
}

fn check_dimensions(w: u16, h: u16) -> io::Result<()> {
    if w == 0 || h == 0 || usize::from(w) * usize::from(h) > MAX_SCREEN_PIXELS {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid VNC screen size",
        ));
    }
    Ok(())
}

fn encode_key_event(keysym: u32, down: bool) -> Vec<u8> {
    let mut buf = Vec::with_capacity(8);
    buf.push(4); // KeyEvent
    buf.push(u8::from(down));
    buf.extend_from_slice(&[0, 0]);
    buf.extend_from_slice(&keysym.to_be_bytes());
    buf
}

fn encode_pointer_event(x: u16, y: u16, buttons: u8) -> Vec<u8> {
    let mut buf = Vec::with_capacity(6);
    buf.push(5); // PointerEvent
    buf.push(buttons);
    buf.extend_from_slice(&x.to_be_bytes());
    buf.extend_from_slice(&y.to_be_bytes());
    buf
}

fn encode_client_cut_text(text: &str) -> CmdResult<Vec<u8>> {
    let mut latin1 = Vec::with_capacity(text.len().min(MAX_CUT_TEXT_LEN));
    for c in text.chars() {
        if latin1.len() == MAX_CUT_TEXT_LEN {
            return Err("err.vnc.clipboardLimit".into());
        }
        latin1.push(u8::try_from(c).map_err(|_| "err.vnc.clipboardEncoding")?);
    }
    let mut buf = Vec::with_capacity(8 + latin1.len());
    buf.push(6); // ClientCutText
    buf.extend_from_slice(&[0, 0, 0]);
    buf.extend_from_slice(&(latin1.len() as u32).to_be_bytes());
    buf.extend_from_slice(&latin1);
    Ok(buf)
}

// ---------- RFB Handshake ----------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RfbVersion {
    V33,
    V37,
    V38,
}

#[derive(Debug, PartialEq, Eq)]
enum HandshakeOutcome {
    Connected {
        width: u16,
        height: u16,
        name: String,
    },
    NeedSecret,
    CertUntrusted {
        fingerprint: String,
        reason: &'static str,
    },
    AuthFailed(String),
}

fn parse_server_version(banner: &[u8; 12]) -> io::Result<(RfbVersion, &'static [u8; 12])> {
    if !banner.starts_with(b"RFB ") || banner[7] != b'.' || banner[11] != b'\n' {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid RFB protocol banner",
        ));
    }
    let major: u16 = std::str::from_utf8(&banner[4..7])
        .ok()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "invalid RFB major version"))?;
    let minor: u16 = std::str::from_utf8(&banner[8..11])
        .ok()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "invalid RFB minor version"))?;

    if major < 3 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("unsupported RFB version {major}.{minor}"),
        ));
    }
    if major > 3 || minor >= 8 {
        Ok((RfbVersion::V38, b"RFB 003.008\n"))
    } else if minor >= 7 {
        Ok((RfbVersion::V37, b"RFB 003.007\n"))
    } else {
        Ok((RfbVersion::V33, b"RFB 003.003\n"))
    }
}

async fn read_reason_string<R: AsyncRead + Unpin>(r: &mut R) -> io::Result<String> {
    let mut len_buf = [0u8; 4];
    r.read_exact(&mut len_buf).await?;
    let len = (u32::from_be_bytes(len_buf) as usize).min(MAX_REASON_LEN);
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf).await?;
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

async fn read_security_result<R: AsyncRead + Unpin>(
    r: &mut R,
    version: RfbVersion,
) -> io::Result<Result<(), String>> {
    let mut status_buf = [0u8; 4];
    r.read_exact(&mut status_buf).await?;
    let status = u32::from_be_bytes(status_buf);
    if status == 0 {
        return Ok(Ok(()));
    }
    if version == RfbVersion::V38 {
        let reason = read_reason_string(r).await.unwrap_or_default();
        Ok(Err(if reason.is_empty() {
            "err.vnc.authFailed".to_string()
        } else {
            reason
        }))
    } else {
        Ok(Err("err.vnc.authFailed".to_string()))
    }
}

async fn vencrypt(stream: &mut Box<dyn VncStream>, has_secret: bool) -> io::Result<u32> {
    if stream.read_u16().await? < 2 {
        return Err(io::Error::new(io::ErrorKind::Unsupported, "VeNCrypt 0.2"));
    }
    stream.write_all(&[0, 2]).await?;
    stream.flush().await?;
    if stream.read_u8().await? != 0 {
        return Err(io::Error::other("VeNCrypt 0.2"));
    }
    let count = stream.read_u8().await?;
    let mut chosen = None;
    for _ in 0..count {
        match stream.read_u32().await? {
            X509_VNC => chosen = Some(X509_VNC),
            X509_NONE if !has_secret && chosen.is_none() => chosen = Some(X509_NONE),
            _ => {}
        }
    }
    let chosen = chosen
        .ok_or_else(|| io::Error::new(io::ErrorKind::Unsupported, "VeNCrypt X509Vnc / X509None"))?;
    stream.write_u32(chosen).await?;
    stream.flush().await?;
    if stream.read_u8().await? != 1 {
        return Err(io::Error::other("VeNCrypt X.509"));
    }
    Ok(chosen)
}

/// Names of the sign-in methods a server offers, for the error message.
fn security_names(types: &[u8]) -> String {
    let names: Vec<String> = types
        .iter()
        .map(|t| match t {
            1 => "None".into(),
            2 => "VNC".into(),
            5 | 6 | 13 | 129 | 130 | 133 => format!("RealVNC ({t})"),
            16 => "Tight".into(),
            18 | 19 => format!("TLS ({t})"),
            30 | 33 | 35 | 36 => format!("Apple ({t})"),
            113 | 117 => format!("MS-Logon ({t})"),
            _ => t.to_string(),
        })
        .collect();
    names.join(", ")
}

async fn rfb_handshake(
    stream: &mut Box<dyn VncStream>,
    secret: Option<&str>,
    tls: Option<(&str, Option<&str>)>,
) -> io::Result<HandshakeOutcome> {
    // 1. ProtocolVersion
    let mut banner = [0u8; 12];
    stream.read_exact(&mut banner).await?;
    let (version, client_banner) = parse_server_version(&banner)?;
    stream.write_all(client_banner).await?;
    stream.flush().await?;

    let mut chosen = if version == RfbVersion::V33 {
        if tls.is_some() {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "VeNCrypt / RFB 3.3",
            ));
        }
        match stream.read_u32().await? {
            0 => {
                return Ok(HandshakeOutcome::AuthFailed(
                    read_reason_string(stream).await?,
                ));
            }
            1 if secret.is_none() => SEC_NONE,
            2 => SEC_VNC_AUTH,
            other => {
                return Err(io::Error::new(
                    io::ErrorKind::Unsupported,
                    format!("RFB 3.3 security type: {other}"),
                ));
            }
        }
    } else {
        let count = stream.read_u8().await?;
        if count == 0 {
            return Ok(HandshakeOutcome::AuthFailed(
                read_reason_string(stream).await?,
            ));
        }
        let mut types = vec![0; usize::from(count)];
        stream.read_exact(&mut types).await?;
        let selected = if tls.is_some() {
            SEC_VENCRYPT
        } else if types.contains(&SEC_VNC_AUTH) || secret.is_some() {
            SEC_VNC_AUTH
        } else {
            SEC_NONE
        };
        if !types.contains(&selected) {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                if tls.is_none() && types.contains(&SEC_VENCRYPT) {
                    crate::err!("err.vnc.needsTls")
                } else if tls.is_some() {
                    crate::err!("err.vnc.noTls", types = security_names(&types))
                } else {
                    crate::err!("err.vnc.authUnsupported", types = security_names(&types))
                },
            ));
        }
        if selected == SEC_VNC_AUTH && secret.is_none() {
            return Ok(HandshakeOutcome::NeedSecret);
        }
        stream.write_u8(selected).await?;
        stream.flush().await?;
        selected
    };

    if let Some((host, pin)) = tls {
        let subtype = vencrypt(stream, secret.is_some()).await?;
        let (config, refused) =
            crate::tls::build_tls_config(pin.map(str::to_owned)).map_err(io::Error::other)?;
        let name =
            rustls::pki_types::ServerName::try_from(host.trim_matches(['[', ']']).to_owned())
                .map_err(io::Error::other)?;
        let transport = std::mem::replace(stream, Box::new(tokio::io::empty()));
        match tokio_rustls::TlsConnector::from(Arc::new(config))
            .connect(name, transport)
            .await
        {
            Ok(secure) => *stream = Box::new(secure),
            Err(e) => {
                if let Some(cert) = refused.lock().unwrap().take() {
                    return Ok(HandshakeOutcome::CertUntrusted {
                        fingerprint: cert.fingerprint,
                        reason: cert.reason,
                    });
                }
                return Err(e);
            }
        }
        chosen = if subtype == X509_VNC {
            SEC_VNC_AUTH
        } else {
            SEC_NONE
        };
    }
    if chosen == SEC_VNC_AUTH {
        let Some(password) = secret else {
            return Ok(HandshakeOutcome::NeedSecret);
        };
        let mut challenge = [0; 16];
        stream.read_exact(&mut challenge).await?;
        stream
            .write_all(&vnc_des_encrypt(password, &challenge))
            .await?;
        stream.flush().await?;
    }
    // VNC auth is followed by SecurityResult in every version; plain None skips it on 3.3/3.7,
    // while 3.8 and VeNCrypt (including its None subtype) always send it.
    if (chosen == SEC_VNC_AUTH || version == RfbVersion::V38 || tls.is_some())
        && let Err(msg) = read_security_result(stream, version).await?
    {
        return Ok(HandshakeOutcome::AuthFailed(msg));
    }

    // 3. ClientInit (shared = 1)
    stream.write_all(&[1u8]).await?;
    stream.flush().await?;

    // 4. ServerInit
    let mut init_hdr = [0u8; 24];
    stream.read_exact(&mut init_hdr).await?;
    let width = u16::from_be_bytes([init_hdr[0], init_hdr[1]]);
    let height = u16::from_be_bytes([init_hdr[2], init_hdr[3]]);
    check_dimensions(width, height)?;
    let name_len =
        u32::from_be_bytes([init_hdr[20], init_hdr[21], init_hdr[22], init_hdr[23]]) as usize;
    if name_len > MAX_DESKTOP_NAME_LEN {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "desktop name too long",
        ));
    }
    let mut name_buf = vec![0u8; name_len];
    stream.read_exact(&mut name_buf).await?;
    let name = String::from_utf8_lossy(&name_buf).into_owned();

    // 5. SetPixelFormat (32bpp little-endian RGBA) + SetEncodings
    stream.write_all(&encode_set_pixel_format_rgba()).await?;
    stream
        .write_all(&encode_set_encodings(INITIAL_QUALITY))
        .await?;
    stream.flush().await?;

    Ok(HandshakeOutcome::Connected {
        width,
        height,
        name,
    })
}

// ---------- Framebuffer Rect Decoding ----------

/// Inflates exactly `out.len()` bytes from `compressed` into `out`.
pub(crate) fn decompress_zlib_rect(
    decompressor: &mut Decompress,
    compressed: &[u8],
    out: &mut [u8],
) -> io::Result<()> {
    let expected_len = out.len();
    if expected_len == 0 {
        return Ok(());
    }
    let start_in = decompressor.total_in();
    let start_out = decompressor.total_out();
    loop {
        let consumed = (decompressor.total_in() - start_in) as usize;
        let produced = (decompressor.total_out() - start_out) as usize;
        if produced >= expected_len {
            break;
        }
        let slice = if consumed < compressed.len() {
            &compressed[consumed..]
        } else {
            &[]
        };
        let before_in = decompressor.total_in();
        let before_out = decompressor.total_out();
        let status = decompressor
            .decompress(slice, &mut out[produced..], FlushDecompress::Sync)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        if status == Status::StreamEnd {
            break;
        }
        if decompressor.total_in() == before_in && decompressor.total_out() == before_out {
            break;
        }
    }
    let final_out = (decompressor.total_out() - start_out) as usize;
    if final_out != expected_len {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("zlib rect size mismatch: got {final_out}, expected {expected_len}"),
        ));
    }
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
enum DecodedRect {
    Last,
    Frame(Vec<u8>),
    /// One colour over a rect (x, y, w, h) too large for one frame: drawn in strips.
    Fill((u16, u16, u16, u16), [u8; 4]),
    ResizeRejected,
    Resize {
        screen: Option<Screen>,
        width: u16,
        height: u16,
        frame: Vec<u8>,
    },
}

/// The frames of a `DecodedRect::Fill`, made one at a time.
fn fill_strips(
    (x, y, w, h): (u16, u16, u16, u16),
    px: [u8; 4],
) -> impl Iterator<Item = Vec<u8>> + Send {
    let row = usize::from(w.max(1)) * 4;
    let rows = (MAX_FRAME_BYTES / 4 / row).max(1);
    (0..usize::from(h)).step_by(rows).map(move |top| {
        let height = rows.min(usize::from(h) - top);
        // Both fit: they lie within `h`
        let mut frame = new_rect_frame(x, y + top as u16, w, height as u16, row * height);
        for out in frame[RECT_HEADER_LEN..].as_chunks_mut::<4>().0 {
            *out = px;
        }
        frame
    })
}

fn flush_tiles(batch: &mut Vec<u8>, count: &mut u16, send: impl FnOnce(Vec<u8>) -> bool) -> bool {
    if *count == 0 {
        return true;
    }
    batch[1..3].copy_from_slice(&count.to_le_bytes());
    *count = 0;
    send(std::mem::take(batch))
}

/// Per-session decoder state: each zlib-based encoding keeps its own streams.
#[derive(Default)]
struct RectDecoders {
    zlib: Option<Decompress>,
    zrle: Option<Decompress>,
    tight: TightStreams,
    /// Encoding of the last pixel rect, for the stats.
    last: Option<i32>,
}

fn encoding_name(encoding: Option<i32>) -> &'static str {
    match encoding {
        Some(ENC_TIGHT) => "Tight",
        Some(ENC_ZRLE) => "ZRLE",
        Some(ENC_ZLIB) => "Zlib",
        Some(ENC_RAW) => "Raw",
        _ => "",
    }
}

/// Counts the bytes read from the server.
struct CountingReader<R> {
    inner: R,
    bytes: u64,
    in_message: bool,
    stall: Option<std::pin::Pin<Box<tokio::time::Sleep>>>,
}

impl<R> CountingReader<R> {
    fn new(inner: R) -> Self {
        Self {
            inner,
            bytes: 0,
            in_message: false,
            stall: None,
        }
    }
}

impl<R: AsyncRead + Unpin> AsyncRead for CountingReader<R> {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<io::Result<()>> {
        let before = buf.filled().len();
        let polled = std::pin::Pin::new(&mut self.inner).poll_read(cx, buf);
        let received = buf.filled().len() - before;
        self.bytes += received as u64;
        if received > 0 {
            self.in_message = true;
            self.stall = None;
        } else if self.in_message && polled.is_pending() {
            let timeout = self
                .stall
                .get_or_insert_with(|| Box::pin(tokio::time::sleep(IO_STALL)));
            if timeout.as_mut().poll(cx).is_ready() {
                return std::task::Poll::Ready(Err(io::ErrorKind::TimedOut.into()));
            }
        }
        polled
    }
}

/// Link speed from the time spent receiving updates: idle time between updates does not count.
#[derive(Default)]
struct LinkMeter {
    bytes: u64,
    busy: Duration,
    since: Option<std::time::Instant>,
}

impl LinkMeter {
    const MIN_BYTES: u64 = 512 * 1024;
    const PERIOD: Duration = Duration::from_secs(3);

    /// Adds one update; every few seconds with enough data, returns bytes per second.
    fn record(&mut self, bytes: u64, busy: Duration, now: std::time::Instant) -> Option<f64> {
        let since = *self.since.get_or_insert(now);
        self.bytes += bytes;
        self.busy += busy;
        if self.bytes < Self::MIN_BYTES || now - since < Self::PERIOD || self.busy.is_zero() {
            return None;
        }
        let rate = self.bytes as f64 / self.busy.as_secs_f64();
        *self = Self::default();
        Some(rate)
    }
}

/// Pixels (as `frame_cost`) that the frontend has not drawn yet (`vnc_ack`). Past the limit the reader waits, which stops
/// reading the socket and slows the server through TCP: a window that draws slowly shows a recent picture, not a queue.
#[derive(Default)]
struct FrameFlow {
    unacked: StdMutex<usize>,
    acked: Notify,
}

impl FrameFlow {
    /// Two screens, and more than what the frontend acknowledges late (VNC_ACK_BYTES in api.ts).
    fn limit((w, h): (u16, u16)) -> usize {
        2 * 4 * usize::from(w) * usize::from(h) + 8 * 1024 * 1024
    }

    /// `packed`: what waits in the `FramePacker`
    fn fits(&self, packed: usize, bytes: usize, limit: usize) -> bool {
        let waiting = *self.unacked.lock().unwrap() + packed;
        waiting == 0 || waiting + bytes <= limit
    }

    /// Waits until `bytes` fit and returns how long; a frame over the limit goes alone.
    async fn room(&self, bytes: usize, limit: usize) -> Duration {
        let started = std::time::Instant::now();
        loop {
            // Created before the check, so an ack in between still wakes it.
            let acked = self.acked.notified();
            if self.fits(0, bytes, limit) {
                return started.elapsed();
            }
            acked.await;
        }
    }

    fn sent(&self, bytes: usize) {
        *self.unacked.lock().unwrap() += bytes;
    }

    fn ack(&self, bytes: usize) {
        let mut unacked = self.unacked.lock().unwrap();
        *unacked = unacked.saturating_sub(bytes);
        self.acked.notify_one();
    }
}

/// What a frame counts in `FrameFlow`: a JPEG tile takes its pixels' size once it is decoded (frameCost in api.ts).
fn frame_cost(frame: &[u8]) -> usize {
    match frame[0] {
        OP_JPEG => changed_area(frame) as usize * 4,
        _ => frame.len(),
    }
}

/// Packs frames that follow each other closely into one message.
struct FramePacker<'a> {
    channel: &'a StdMutex<Channel<InvokeResponseBody>>,
    flow: &'a FrameFlow,
    buf: Vec<u8>,
    /// `frame_cost` of what `buf` holds
    cost: usize,
    sent_at: std::time::Instant,
}

impl<'a> FramePacker<'a> {
    /// Copying a larger frame would cost more than a message of its own.
    const LARGE: usize = 256 * 1024;
    const FULL: usize = 512 * 1024;
    /// On a slow link every tile is shown as it arrives.
    const DELAY: Duration = Duration::from_millis(10);

    fn new(channel: &'a StdMutex<Channel<InvokeResponseBody>>, flow: &'a FrameFlow) -> Self {
        Self {
            channel,
            flow,
            buf: Vec::new(),
            cost: 0,
            sent_at: std::time::Instant::now(),
        }
    }

    /// Waits until the window has room for a frame of `cost`; `None` if it is gone.
    async fn room(&mut self, cost: usize, screen: (u16, u16)) -> Option<Duration> {
        let limit = FrameFlow::limit(screen);
        if self.flow.fits(self.cost, cost, limit) {
            return Some(Duration::ZERO);
        }
        // What waits here is never acknowledged.
        if !self.flush() {
            return None;
        }
        Some(self.flow.room(cost, limit).await)
    }

    fn push(&mut self, frame: Vec<u8>) -> bool {
        let cost = frame_cost(&frame);
        if frame.len() >= Self::LARGE {
            return self.flush() && self.deliver(frame, cost);
        }
        if self.buf.is_empty() {
            self.buf.push(OP_PACK);
        }
        self.buf.extend((frame.len() as u32).to_le_bytes());
        self.buf.extend(frame);
        self.cost += cost;
        let due = self.buf.len() >= Self::FULL || self.sent_at.elapsed() >= Self::DELAY;
        !due || self.flush()
    }

    fn flush(&mut self) -> bool {
        if self.buf.is_empty() {
            return true;
        }
        let (pack, cost) = (
            std::mem::take(&mut self.buf),
            std::mem::take(&mut self.cost),
        );
        self.deliver(pack, cost)
    }

    fn deliver(&mut self, message: Vec<u8>, cost: usize) -> bool {
        self.sent_at = std::time::Instant::now();
        if !crate::vault::desktop_visible() {
            return true;
        }
        let channel = self.channel.lock().unwrap();
        self.flow.sent(cost);
        channel.send(InvokeResponseBody::Raw(message)).is_ok()
    }
}

/// Screen area a decoded frame changes, in pixels: cursor shapes change none.
fn changed_area(frame: &[u8]) -> u64 {
    if frame[0] == OP_CURSOR {
        return 0;
    }
    let w = u16::from_le_bytes([frame[5], frame[6]]);
    let h = u16::from_le_bytes([frame[7], frame[8]]);
    u64::from(w) * u64::from(h)
}

/// Lossless refresh as in TurboVNC: once the screen has stopped changing under a lossy quality, one
/// lossless full update sharpens the JPEG-blurred text, then the lossy encodings come back.
/// It never touches the session's `quality`, so the link-speed controller and the stats see no change.
#[derive(Default)]
struct LosslessRefresh {
    /// Last screen change of the current idle period; cleared once the idle check has run.
    changed_at: Option<std::time::Instant>,
    /// Bounding box (left, top, right, bottom) of the JPEG pixels on the screen.
    lossy: Option<[u16; 4]>,
    /// The update being read has JPEG rects.
    jpeg: bool,
    pending: Option<PendingRefresh>,
}

/// The lossless update is on its way.
struct PendingRefresh {
    /// Lossy quality to restore
    quality: VncQuality,
    /// The user's fixed quality at the start
    fixed: Option<VncQuality>,
    /// When to restore anyway
    deadline: std::time::Instant,
    /// Requested pixels
    area: u64,
}

impl LosslessRefresh {
    const IDLE: Duration = Duration::from_millis(1500);
    /// Changed pixels an update needs to count as activity: a blinking text caret stays below it.
    const ACTIVE_AREA: u64 = 64 * 64;
    /// Restores the lossy quality even if the requested update does not arrive, so it cannot get stuck.
    const TIMEOUT: Duration = Duration::from_secs(5);

    fn due_at(&self) -> Option<std::time::Instant> {
        self.changed_at.map(|at| at + Self::IDLE)
    }

    /// Called for each frame drawn: remembers where JPEG pixels are, also those a CopyRect moves.
    fn drawn(&mut self, frame: &[u8]) {
        let at = |i: usize| u16::from_le_bytes([frame[i], frame[i + 1]]);
        let rect = |x: u16, y: u16| [x, y, x.saturating_add(at(5)), y.saturating_add(at(7))];
        let grow = match frame[0] {
            OP_JPEG => {
                self.jpeg = true;
                true
            }
            OP_COPYRECT => self.lossy.is_some_and(|[left, top, right, bottom]| {
                let [x0, y0, x1, y1] = rect(at(9), at(11));
                x0 < right && left < x1 && y0 < bottom && top < y1
            }),
            _ => false,
        };
        if grow {
            let [x0, y0, x1, y1] = rect(at(1), at(3));
            let [left, top, right, bottom] = self.lossy.unwrap_or([x0, y0, x1, y1]);
            self.lossy = Some([left.min(x0), top.min(y0), right.max(x1), bottom.max(y1)]);
        }
    }

    /// Called when `due_at` passes: the rect (x, y, w, h) to ask for again without loss, if JPEG pixels are on the
    /// screen. At most once per idle period.
    fn idle(
        &mut self,
        now: std::time::Instant,
        quality: VncQuality,
        fixed: Option<VncQuality>,
    ) -> Option<[u16; 4]> {
        if self.due_at().is_none_or(|due| now < due) {
            return None;
        }
        self.changed_at = None;
        let [left, top, right, bottom] = self.lossy?;
        let (w, h) = (right - left, bottom - top);
        // On a slow link the lossless screen would hold back the reply to the next key press for seconds.
        if quality == VncQuality::Low || self.pending.is_some() {
            return None;
        }
        self.start(now, quality, fixed, u64::from(w) * u64::from(h));
        Some([left, top, w, h])
    }

    /// Expects one lossless update of `area` pixels; a lossy quality comes back when it is in. False when the server
    /// needs no other encodings for it: another one is on its way, or the quality is lossless already.
    fn start(
        &mut self,
        now: std::time::Instant,
        quality: VncQuality,
        fixed: Option<VncQuality>,
        area: u64,
    ) -> bool {
        if self.pending.is_some() {
            return false;
        }
        self.pending = Some(PendingRefresh {
            quality,
            fixed,
            deadline: now + Self::TIMEOUT,
            area,
        });
        quality != VncQuality::Lossless
    }

    /// Called after each FramebufferUpdate with its changed `area` (`u64::MAX` on resize). Returns the lossy quality to
    /// send again once the lossless update is in: one as large as requested and without JPEG, since others may be lossy
    /// updates already in flight.
    fn update(
        &mut self,
        area: u64,
        now: std::time::Instant,
        quality: VncQuality,
        fixed: Option<VncQuality>,
    ) -> Option<VncQuality> {
        let mut restore = None;
        let mut refreshed = false;
        let jpeg = std::mem::take(&mut self.jpeg);
        if let Some(p) = &self.pending {
            refreshed = area >= p.area && !jpeg;
            if refreshed || now >= p.deadline {
                // A quality the user fixed meanwhile was already sent to the server; restoring would override it.
                let user_changed = fixed.is_some() && fixed != p.fixed;
                let lossy = p.quality != VncQuality::Lossless;
                restore = (lossy && !user_changed && quality == p.quality).then_some(p.quality);
                self.pending = None;
            }
            if refreshed {
                self.lossy = None;
            }
        }
        // The refresh's own update is not new activity, so it does not re-arm the idle timer.
        if !refreshed && area > Self::ACTIVE_AREA {
            self.changed_at = Some(now);
        }
        restore
    }

    /// The restore `update` returned could not be sent: the next update retries it.
    fn retry(&mut self, lossy: VncQuality, fixed: Option<VncQuality>, now: std::time::Instant) {
        self.pending = Some(PendingRefresh {
            quality: lossy,
            fixed,
            deadline: now,
            area: u64::MAX,
        });
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct VncStatsEvent<'a> {
    conn_id: &'a str,
    /// FramebufferUpdates a second.
    fps: f64,
    wire_bytes_per_sec: f64,
    encoding: &'static str,
    quality: VncQuality,
    can_resize: bool,
}

/// A pixel rect must lie inside the framebuffer: rejecting larger ones (as TigerVNC does) caps what a
/// server can make the client allocate per rect.
fn check_rect_bounds(x: u16, y: u16, w: u16, h: u16, (fb_w, fb_h): (u16, u16)) -> io::Result<()> {
    if u32::from(x) + u32::from(w) > u32::from(fb_w)
        || u32::from(y) + u32::from(h) > u32::from(fb_h)
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "rect outside the framebuffer",
        ));
    }
    Ok(())
}

/// `fb` is the current framebuffer size; a DesktopSize rect changes it for the rects after it.
async fn read_framebuffer_rect<R: AsyncRead + Unpin>(
    reader: &mut R,
    decoders: &mut RectDecoders,
    fb: (u16, u16),
) -> io::Result<DecodedRect> {
    let mut hdr = [0u8; 12];
    reader.read_exact(&mut hdr).await?;
    let x = u16::from_be_bytes([hdr[0], hdr[1]]);
    let y = u16::from_be_bytes([hdr[2], hdr[3]]);
    let w = u16::from_be_bytes([hdr[4], hdr[5]]);
    let h = u16::from_be_bytes([hdr[6], hdr[7]]);
    let encoding = i32::from_be_bytes([hdr[8], hdr[9], hdr[10], hdr[11]]);
    if matches!(encoding, ENC_RAW | ENC_TIGHT | ENC_ZLIB | ENC_ZRLE) {
        decoders.last = Some(encoding);
    }
    if matches!(
        encoding,
        ENC_RAW | ENC_COPYRECT | ENC_TIGHT | ENC_ZLIB | ENC_ZRLE
    ) {
        check_rect_bounds(x, y, w, h, fb)?;
    }

    match encoding {
        ENC_LAST_RECT => Ok(DecodedRect::Last),
        ENC_RAW => {
            let pixel_bytes = usize::from(w)
                .checked_mul(usize::from(h))
                .and_then(|n| n.checked_mul(4))
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "rect size overflow"))?;
            if pixel_bytes > MAX_FRAME_BYTES {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "raw rect exceeds maximum frame size",
                ));
            }
            let mut frame = new_rect_frame(x, y, w, h, pixel_bytes);
            reader.read_exact(&mut frame[RECT_HEADER_LEN..]).await?;
            set_opaque(&mut frame);
            Ok(DecodedRect::Frame(frame))
        }
        ENC_COPYRECT => {
            let mut src = [0u8; 4];
            reader.read_exact(&mut src).await?;
            let src_x = u16::from_be_bytes([src[0], src[1]]);
            let src_y = u16::from_be_bytes([src[2], src[3]]);
            check_rect_bounds(src_x, src_y, w, h, fb)?;
            Ok(DecodedRect::Frame(encode_copyrect_frame(
                x, y, w, h, src_x, src_y,
            )))
        }
        ENC_ZLIB => {
            let pixel_bytes = usize::from(w)
                .checked_mul(usize::from(h))
                .and_then(|n| n.checked_mul(4))
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "rect size overflow"))?;
            if pixel_bytes > MAX_FRAME_BYTES {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "zlib rect exceeds maximum frame size",
                ));
            }
            let mut zlen_buf = [0u8; 4];
            reader.read_exact(&mut zlen_buf).await?;
            let zlen = u32::from_be_bytes(zlen_buf) as usize;
            if zlen > MAX_FRAME_BYTES {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "zlib compressed payload exceeds limit",
                ));
            }
            let mut compressed = vec![0u8; zlen];
            reader.read_exact(&mut compressed).await?;
            let mut frame = new_rect_frame(x, y, w, h, pixel_bytes);
            let decompressor = decoders.zlib.get_or_insert_with(|| Decompress::new(true));
            decompress_zlib_rect(decompressor, &compressed, &mut frame[RECT_HEADER_LEN..])?;
            set_opaque(&mut frame);
            Ok(DecodedRect::Frame(frame))
        }
        ENC_ZRLE => {
            let zrle = decoders.zrle.get_or_insert_with(|| Decompress::new(true));
            Ok(DecodedRect::Frame(
                crate::vnc_codec::read_zrle(reader, zrle, (x, y, w, h)).await?,
            ))
        }
        ENC_TIGHT if usize::from(w) * usize::from(h) * 4 > MAX_FRAME_BYTES => {
            let px = crate::vnc_codec::read_tight_fill(reader, &mut decoders.tight).await?;
            Ok(DecodedRect::Fill((x, y, w, h), px))
        }
        ENC_TIGHT => Ok(DecodedRect::Frame(
            crate::vnc_codec::read_tight(reader, &mut decoders.tight, (x, y, w, h)).await?,
        )),
        ENC_RICH_CURSOR => {
            let (width, height) = (usize::from(w), usize::from(h));
            if width > 512 || height > 512 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "VNC cursor too large",
                ));
            }
            let mut frame = new_rect_frame(x, y, w, h, width * height * 4);
            frame[0] = OP_CURSOR;
            let pixels = &mut frame[RECT_HEADER_LEN..];
            reader.read_exact(pixels).await?;
            let stride = width.div_ceil(8);
            let mut mask = vec![0; stride * height];
            reader.read_exact(&mut mask).await?;
            for (i, pixel) in pixels.as_chunks_mut::<4>().0.iter_mut().enumerate() {
                let col = i % width;
                let byte = mask[(i / width) * stride + col / 8];
                pixel[3] = if byte & (0x80 >> (col % 8)) != 0 {
                    255
                } else {
                    0
                };
            }
            Ok(DecodedRect::Frame(frame))
        }
        ENC_DESKTOP_SIZE | ENC_EXT_DESKTOP_SIZE => {
            let mut screen = None;
            if encoding == ENC_EXT_DESKTOP_SIZE {
                let count = reader.read_u8().await?;
                let mut padding = [0; 3];
                reader.read_exact(&mut padding).await?;
                for _ in 0..count {
                    let id = reader.read_u32().await?;
                    let origin = reader.read_u32().await?;
                    let sw = reader.read_u16().await?;
                    let sh = reader.read_u16().await?;
                    let flags = reader.read_u32().await?;
                    // With several remote screens, a single-screen request could remove the others.
                    if count == 1 && origin == 0 && (sw, sh) == (w, h) {
                        screen = Some(Screen { id, flags });
                    }
                }
                if x == 1 && y != 0 {
                    return Ok(DecodedRect::ResizeRejected);
                }
            }
            check_dimensions(w, h)?;
            Ok(DecodedRect::Resize {
                screen,
                width: w,
                height: h,
                frame: encode_resize_frame(w, h),
            })
        }
        other => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("unsupported RFB encoding: {other}"),
        )),
    }
}

/// Reads and drops `len` bytes: a clipboard over the limit must not end the session.
async fn discard<R: AsyncRead + Unpin>(reader: &mut R, len: usize) -> io::Result<()> {
    let skipped = tokio::io::copy(&mut reader.take(len as u64), &mut tokio::io::sink()).await?;
    if skipped < len as u64 {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    Ok(())
}

// ---------- Session Runner ----------

fn spawn_session<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
    app: AppHandle,
    conn_id: String,
    stream: S,
    initial_dims: (u16, u16),
    view_only: bool,
    owned_ssh_conn_id: Option<String>,
    on_frame: Channel<InvokeResponseBody>,
) -> VncSessionHandle {
    let (initial_width, initial_height) = initial_dims;
    let (reader, mut writer) = tokio::io::split(stream);
    // A Tight rect takes 5-8 small reads: without a buffer each is a system call.
    let mut reader = CountingReader::new(tokio::io::BufReader::with_capacity(64 * 1024, reader));
    let clip = Arc::new(StdMutex::new(ClipState::default()));
    let reader_clip = clip.clone();
    let quality_lock: Arc<StdMutex<Option<VncQuality>>> = Arc::default();
    let reader_quality_lock = quality_lock.clone();
    let flow: Arc<StdMutex<UpdateFlow>> = Arc::default();
    let reader_flow = flow.clone();
    let recover = Arc::new(Notify::new());
    let reader_recover = recover.clone();
    let (write_tx, mut write_rx) = mpsc::channel::<Vec<u8>>(WRITE_QUEUE_CAP);
    let dims = Arc::new(StdMutex::new((initial_width, initial_height)));
    let on_frame_shared = Arc::new(StdMutex::new(on_frame));
    let frames: Arc<FrameFlow> = Arc::default();
    let reader_frames = frames.clone();

    // Enqueue initial full-screen FramebufferUpdateRequest
    let _ = write_tx.try_send(encode_fb_update_request(
        false,
        0,
        0,
        initial_width,
        initial_height,
    ));

    let writer_task = tokio::spawn(async move {
        while let Some(msg) = write_rx.recv().await {
            let write = async {
                writer.write_all(&msg).await?;
                for _ in 1..32 {
                    let Ok(next) = write_rx.try_recv() else { break };
                    writer.write_all(&next).await?;
                }
                writer.flush().await
            };
            if !matches!(tokio::time::timeout(IO_STALL, write).await, Ok(Ok(()))) {
                break;
            }
        }
    });

    let reader_write_tx = write_tx.clone();
    let screen = Arc::new(StdMutex::new(None));
    let reader_screen = screen.clone();
    let reader_dims = dims.clone();
    let reader_on_frame = on_frame_shared.clone();
    let reader_conn_id = conn_id.clone();
    let reader_app = app.clone();

    let reader_task = tokio::spawn(async move {
        let mut decoders = RectDecoders::default();
        let mut quality = INITIAL_QUALITY;
        let mut meter = LinkMeter::default();
        let mut refresh = LosslessRefresh::default();
        let mut stats_at = std::time::Instant::now();
        let (mut stats_bytes, mut stats_updates) = (0u64, 0u32);
        let mut stats_tick = tokio::time::interval(Duration::from_secs(1));
        stats_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        stats_tick.tick().await;
        let clipboard_too_large = || {
            if reader_clip.lock().unwrap().receive && crate::vault::is_unlocked() {
                let _ = reader_app.emit("vnc-clipboard-too-large", &reader_conn_id);
            }
        };
        let mut out = FramePacker::new(&reader_on_frame, &reader_frames);
        let read_session = async {
            'messages: loop {
                reader.in_message = false;
                let mut msg_type = [0u8; 1];
                let refresh_due = refresh.due_at();
                // `Some(forced)`: time for one lossless full update.
                let mut lossless = None;
                let read = tokio::select! {
                    _ = tokio::time::sleep_until(tokio::time::Instant::from_std(
                        refresh_due.unwrap_or_else(std::time::Instant::now),
                    )), if refresh_due.is_some() => {
                        lossless = Some(false);
                        Ok(0)
                    }
                    _ = reader_recover.notified() => {
                        lossless = Some(true);
                        Ok(0)
                    }
                    _ = stats_tick.tick() => {
                        let now = std::time::Instant::now();
                        let secs = now.duration_since(stats_at).as_secs_f64().max(0.001);
                        let _ = reader_app.emit(
                            "vnc-stats",
                            VncStatsEvent {
                                conn_id: &reader_conn_id,
                                fps: f64::from(stats_updates) / secs,
                                can_resize: reader_screen.lock().unwrap().is_some(),
                                wire_bytes_per_sec: (reader.bytes - stats_bytes) as f64 / secs,
                                encoding: encoding_name(decoders.last),
                                quality: reader_quality_lock.lock().unwrap().unwrap_or(quality),
                            },
                        );
                        (stats_at, stats_bytes, stats_updates) = (now, reader.bytes, 0);
                        continue;
                    }
                    result = reader.read_exact(&mut msg_type) => result,
                };
                if let Some(forced) = lossless {
                    // Held while sending, as for the controller, so a quality the user fixes cannot land in between.
                    let fixed = reader_quality_lock.lock().unwrap();
                    let now = std::time::Instant::now();
                    let current = fixed.unwrap_or(quality);
                    let (w, h) = *reader_dims.lock().unwrap();
                    let (start, [x, y, w, h]) = if forced {
                        let full = u64::from(w) * u64::from(h);
                        let start = refresh.start(now, current, *fixed, full);
                        (start, [0, 0, w, h])
                    } else {
                        match refresh.idle(now, current, *fixed) {
                            Some(rect) => (current != VncQuality::Lossless, rect),
                            None => continue,
                        }
                    };
                    let hidden = reader_flow.lock().unwrap().hidden;
                    // While continuous updates are on, the server ignores incremental requests but
                    // must honour non-incremental ones (RFB EnableContinuousUpdates), so CU stays on;
                    // turning it off would also bring an EndOfContinuousUpdates for the toggle below.
                    match reader_write_tx.try_reserve_many(2) {
                        Ok(mut permits) if !hidden => {
                            if start {
                                let lossless = encode_set_encodings(VncQuality::Lossless);
                                permits.next().unwrap().send(lossless);
                            }
                            let request = encode_fb_update_request(false, x, y, w, h);
                            permits.next().unwrap().send(request);
                        }
                        // A full write queue means the screen is not idle; skip this period.
                        _ if start || current == VncQuality::Lossless => refresh.pending = None,
                        _ => {}
                    }
                    continue;
                }
                match read {
                    Ok(_) => {}
                    Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => {
                        break Some("err.vnc.closedByServer".to_string());
                    }
                    Err(e) => break Some(e.to_string()),
                }

                match msg_type[0] {
                    CONTINUOUS_UPDATES => {
                        // The first EndOfContinuousUpdates message confirms server support.
                        let (w, h) = *reader_dims.lock().unwrap();
                        let request = {
                            let mut flow = reader_flow.lock().unwrap();
                            if flow.ends_due > 0 {
                                flow.ends_due -= 1;
                                continue;
                            }
                            flow.continuous = !flow.continuous;
                            if flow.hidden {
                                continue;
                            }
                            if flow.continuous {
                                set_continuous(true, w, h)
                            } else {
                                encode_fb_update_request(true, 0, 0, w, h)
                            }
                        };
                        if reader_write_tx.send(request).await.is_err() {
                            break Some("err.vnc.closed".into());
                        }
                    }
                    FENCE => {
                        let mut hdr = [0u8; 8];
                        if let Err(e) = reader.read_exact(&mut hdr).await {
                            break Some(e.to_string());
                        }
                        let flags = u32::from_be_bytes([hdr[3], hdr[4], hdr[5], hdr[6]]);
                        let len = usize::from(hdr[7]);
                        if len > MAX_FENCE_PAYLOAD {
                            break Some("RFB fence payload too long".into());
                        }
                        let mut reply = vec![FENCE, 0, 0, 0];
                        reply.extend((flags & FENCE_SUPPORTED).to_be_bytes());
                        reply.push(hdr[7]);
                        reply.resize(9 + len, 0);
                        if let Err(e) = reader.read_exact(&mut reply[9..]).await {
                            break Some(e.to_string());
                        }
                        if flags & FENCE_REQUEST != 0 && reader_write_tx.send(reply).await.is_err()
                        {
                            break Some("err.vnc.closed".into());
                        }
                    }
                    0 => {
                        // FramebufferUpdate
                        let started = std::time::Instant::now();
                        let bytes_before = reader.bytes - 1;
                        let mut hdr = [0u8; 3];
                        if let Err(e) = reader.read_exact(&mut hdr).await {
                            break Some(e.to_string());
                        }
                        let num_rects = u16::from_be_bytes([hdr[1], hdr[2]]);
                        // Asked for before this update is received and decoded: otherwise every frame costs a round trip
                        // on top. Not while a lossless refresh is due, which would make the next update lossless too.
                        let early = refresh.pending.is_none() && {
                            let flow = reader_flow.lock().unwrap();
                            !flow.hidden && !flow.continuous
                        };
                        if early {
                            let (w, h) = *reader_dims.lock().unwrap();
                            let next = encode_fb_update_request(true, 0, 0, w, h);
                            if reader_write_tx.send(next).await.is_err() {
                                break Some("err.vnc.closed".into());
                            }
                        }
                        let mut blocked = Duration::ZERO;
                        let mut resized = false;
                        let mut batch = Vec::new();
                        let mut count = 0u16;
                        let mut area = 0u64;
                        for _ in 0..num_rects {
                            let fb = *reader_dims.lock().unwrap();
                            match read_framebuffer_rect(&mut reader, &mut decoders, fb).await {
                                Ok(DecodedRect::Last) => break,
                                Ok(DecodedRect::Frame(frame)) => {
                                    let Some(wait) = out.room(frame_cost(&frame), fb).await else {
                                        break 'messages Some("err.vnc.closed".into());
                                    };
                                    blocked += wait;
                                    area = area.saturating_add(changed_area(&frame));
                                    refresh.drawn(&frame);
                                    if frame[0] == OP_RECT && frame.len() < 64 * 1024 {
                                        if count == 0 {
                                            batch.extend_from_slice(&[OP_RECT_BATCH, 0, 0]);
                                        }
                                        batch.extend_from_slice(&frame[1..]);
                                        count += 1;
                                        if (batch.len() >= 256 * 1024 || count >= 64)
                                            && !flush_tiles(&mut batch, &mut count, |f| out.push(f))
                                        {
                                            break 'messages Some("err.vnc.closed".into());
                                        }
                                    } else if !flush_tiles(&mut batch, &mut count, |f| out.push(f))
                                        || !out.push(frame)
                                    {
                                        break 'messages Some("err.vnc.closed".into());
                                    }
                                }
                                Ok(DecodedRect::Fill(rect, px)) => {
                                    if !flush_tiles(&mut batch, &mut count, |f| out.push(f)) {
                                        break 'messages Some("err.vnc.closed".into());
                                    }
                                    for frame in fill_strips(rect, px) {
                                        let Some(wait) = out.room(frame.len(), fb).await else {
                                            break 'messages Some("err.vnc.closed".into());
                                        };
                                        blocked += wait;
                                        area = area.saturating_add(changed_area(&frame));
                                        if !out.push(frame) {
                                            break 'messages Some("err.vnc.closed".into());
                                        }
                                    }
                                }
                                Ok(DecodedRect::ResizeRejected) => {
                                    let _ = reader_app.emit("vnc-resize-rejected", &reader_conn_id);
                                }
                                Ok(DecodedRect::Resize {
                                    screen,
                                    width,
                                    height,
                                    frame,
                                }) => {
                                    *reader_screen.lock().unwrap() = screen;
                                    if *reader_dims.lock().unwrap() == (width, height) {
                                        continue;
                                    }
                                    *reader_dims.lock().unwrap() = (width, height);
                                    resized = true;
                                    area = u64::MAX;
                                    // The whole screen is asked for again below.
                                    refresh.lossy = None;
                                    if !flush_tiles(&mut batch, &mut count, |f| out.push(f))
                                        || !out.push(frame)
                                    {
                                        break 'messages Some("err.vnc.closed".into());
                                    }
                                }
                                Err(e) => break 'messages Some(e.to_string()),
                            }
                        }
                        if !flush_tiles(&mut batch, &mut count, |f| out.push(f)) || !out.flush() {
                            break Some("err.vnc.closed".into());
                        }

                        let now = std::time::Instant::now();
                        {
                            let locked = reader_quality_lock.lock().unwrap();
                            if let Some(q) = *locked {
                                quality = q;
                            } else if let Some(rate) =
                                // A window that takes no frames for a while says nothing about the link.
                                meter.record(
                                    reader.bytes - bytes_before,
                                    now - started - blocked,
                                    now,
                                )
                            {
                                let next = quality.for_rate(rate);
                                if next != quality
                                    && reader_write_tx.try_send(encode_set_encodings(next)).is_ok()
                                {
                                    quality = next;
                                }
                            }
                            if let Some(lossy) = refresh.update(area, now, quality, *locked) {
                                match reader_write_tx.try_reserve() {
                                    Ok(permit) => permit.send(encode_set_encodings(lossy)),
                                    // Without a free slot the next update retries the restore.
                                    Err(_) => refresh.retry(lossy, *locked, now),
                                }
                            }
                        }
                        stats_updates += 1;
                        let (w, h) = *reader_dims.lock().unwrap();
                        let (hidden, continuous) = {
                            let flow = reader_flow.lock().unwrap();
                            (flow.hidden, flow.continuous)
                        };
                        if hidden {
                            continue;
                        }
                        if continuous
                            && resized
                            && reader_write_tx
                                .send(set_continuous(true, w, h))
                                .await
                                .is_err()
                        {
                            break Some("err.vnc.closed".into());
                        }
                        if (!continuous && !early || resized)
                            && reader_write_tx
                                .send(encode_fb_update_request(!resized, 0, 0, w, h))
                                .await
                                .is_err()
                        {
                            break Some("err.vnc.closed".into());
                        }
                    }
                    1 => {
                        // SetColourMapEntries: 1 byte padding + first_colour(u16) + num_colours(u16) + num_colours*6
                        let mut hdr = [0u8; 5];
                        if let Err(e) = reader.read_exact(&mut hdr).await {
                            break Some(e.to_string());
                        }
                        let num_colours = u16::from_be_bytes([hdr[3], hdr[4]]) as usize;
                        let mut skip = vec![0u8; num_colours * 6];
                        if let Err(e) = reader.read_exact(&mut skip).await {
                            break Some(e.to_string());
                        }
                    }
                    2 => {
                        // Bell (no payload)
                    }
                    3 => {
                        // ServerCutText: 3 bytes padding + length(u32) + text
                        let mut hdr = [0u8; 7];
                        if let Err(e) = reader.read_exact(&mut hdr).await {
                            break Some(e.to_string());
                        }
                        let len = i32::from_be_bytes([hdr[3], hdr[4], hdr[5], hdr[6]]);
                        if len < 0 {
                            // Extended Clipboard: flags word and payload.
                            let len = len.unsigned_abs() as usize;
                            if len > MAX_CUT_TEXT_LEN + 64 * 1024 {
                                if let Err(e) = discard(&mut reader, len).await {
                                    break Some(e.to_string());
                                }
                                clipboard_too_large();
                                continue;
                            }
                            let mut buf = vec![0u8; len];
                            if let Err(e) = reader.read_exact(&mut buf).await {
                                break Some(e.to_string());
                            }
                            let (pending, receive) = {
                                let clip = reader_clip.lock().unwrap();
                                (clip.pending.clone(), clip.receive)
                            };
                            let reply = match crate::vnc_codec::handle_ext_clip(
                                &buf,
                                pending.as_deref(),
                                receive,
                            ) {
                                Ok(ExtClipAction::Caps { text }) => {
                                    reader_clip.lock().unwrap().ext = text;
                                    Some(crate::vnc_codec::ext_caps())
                                }
                                Ok(ExtClipAction::Reply(msg)) => Some(msg),
                                Ok(ExtClipAction::Text(text)) => {
                                    {
                                        let mut clip = reader_clip.lock().unwrap();
                                        if !clip.receive || !crate::vault::is_unlocked() {
                                            continue;
                                        }
                                        clip.last = Some(text.as_str().into());
                                    }
                                    let _ = reader_app.emit(
                                        "vnc-clipboard",
                                        VncClipboardEvent {
                                            conn_id: &reader_conn_id,
                                            text,
                                        },
                                    );
                                    None
                                }
                                Ok(ExtClipAction::TooLarge) => {
                                    clipboard_too_large();
                                    None
                                }
                                // Malformed clipboard data does not drop the session.
                                Ok(ExtClipAction::Ignore) | Err(_) => None,
                            };
                            if let Some(msg) = reply {
                                let Ok(slot) = reader_write_tx.reserve().await else {
                                    break Some("err.vnc.closed".into());
                                };
                                // Permission may have been revoked while compressing or waiting in the queue.
                                if let Some(previous) = pending {
                                    let clip = reader_clip.lock().unwrap();
                                    if !crate::vault::is_unlocked()
                                        || !clip
                                            .pending
                                            .as_ref()
                                            .is_some_and(|t| Arc::ptr_eq(t, &previous))
                                    {
                                        continue;
                                    }
                                }
                                slot.send(msg);
                            }
                            continue;
                        }
                        let len = len as usize;
                        if len > MAX_CUT_TEXT_LEN {
                            if let Err(e) = discard(&mut reader, len).await {
                                break Some(e.to_string());
                            }
                            clipboard_too_large();
                            continue;
                        }
                        let mut buf = vec![0u8; len];
                        if let Err(e) = reader.read_exact(&mut buf).await {
                            break Some(e.to_string());
                        }
                        if !reader_clip.lock().unwrap().receive || !crate::vault::is_unlocked() {
                            continue;
                        }
                        let text = String::from_utf8(buf).unwrap_or_else(|e| {
                            e.into_bytes().into_iter().map(char::from).collect()
                        });
                        // `last` is compared with local text, which has LF: with CRLF it would go back to the server.
                        let text = text.replace("\r\n", "\n");
                        reader_clip.lock().unwrap().last = Some(text.as_str().into());
                        let _ = reader_app.emit(
                            "vnc-clipboard",
                            VncClipboardEvent {
                                conn_id: &reader_conn_id,
                                text,
                            },
                        );
                    }
                    other => {
                        break Some(format!("unknown RFB server message type: {other}"));
                    }
                }
            }
        };
        let reason: Option<String> = tokio::select! {
            reason = read_session => reason,
            _ = reader_write_tx.closed() => Some("err.vnc.closed".into()),
        };

        // Clean up session if it wasn't already removed by vnc_disconnect
        let removed = reader_app.state::<VncManager>().take(&reader_conn_id);
        if let Some(session) = removed {
            session.writer_task.abort();
            if let Some(ssh_cid) = session.owned_ssh_conn_id {
                let _ = ssh::ssh_disconnect(reader_app.clone(), ssh_cid).await;
            }
            let _ = reader_app.emit(
                "vnc-closed",
                VncClosedEvent {
                    conn_id: &reader_conn_id,
                    reason,
                },
            );
        }
    });

    VncSessionHandle {
        screen,
        write_tx,
        releases: HashMap::new(),
        pointer: (0, 0),
        dims,
        clip,
        on_frame: on_frame_shared,
        frames,
        view_only,
        quality_lock,
        flow,
        recover,
        reader_task,
        writer_task,
        owned_ssh_conn_id,
    }
}

// ---------- Tauri Commands ----------

async fn resolve_secret(
    profile_id: &Option<String>,
    host: &str,
    port: u16,
    provided: Option<Zeroizing<String>>,
) -> (Option<Zeroizing<String>>, bool) {
    if let Some(s) = provided {
        return (Some(s), true);
    }
    let stored = ssh::stored_secret(profile_id, Protocol::Vnc, host, port, "").await;
    (stored, false)
}

fn vnc_cert_pin_key(host: &str, port: u16) -> String {
    format!("vnc:{}", crate::tls::cert_pin_key(host, port))
}

#[tauri::command]
pub async fn vnc_trust_cert(host: String, port: u16, fingerprint: String) -> CmdResult<()> {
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
    crate::tls::pin_cert(vnc_cert_pin_key(host, port), fingerprint).await
}

struct ConnectOpts {
    tls: Option<(String, u16, Option<String>)>,
    secret: Option<Zeroizing<String>>,
    typed_secret: bool,
    save_secret: bool,
    profile_id: Option<String>,
    view_only: bool,
    jump_conn_id: Option<String>,
    owned_ssh_conn_id: Option<String>,
}

async fn finish_connect<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
    app: &AppHandle,
    state: &VncManager,
    stream: S,
    opts: ConnectOpts,
    on_frame: Channel<InvokeResponseBody>,
) -> CmdResult<VncConnectResult> {
    let ConnectOpts {
        tls,
        secret,
        typed_secret,
        save_secret,
        profile_id,
        view_only,
        jump_conn_id,
        owned_ssh_conn_id,
    } = opts;
    let mut stream: Box<dyn VncStream> = Box::new(stream);
    let handshake = tokio::time::timeout(
        HANDSHAKE_TIMEOUT,
        rfb_handshake(
            &mut stream,
            secret.as_deref().map(String::as_str),
            tls.as_ref()
                .map(|(host, _, pin)| (host.as_str(), pin.as_deref())),
        ),
    )
    .await;

    let failed = match handshake {
        Ok(Ok(HandshakeOutcome::Connected {
            width,
            height,
            name,
        })) => {
            if save_secret
                && typed_secret
                && let (Some(pid), Some(sec)) = (profile_id, secret)
            {
                ssh::save_secret(Some(pid), Some(sec)).await;
            }

            let conn_id = uuid::Uuid::new_v4().to_string();
            // Spawn under the lock: a session that ends at once must find its entry to clean up.
            let mut sessions = state.sessions.lock().unwrap();
            let handle = spawn_session(
                app.clone(),
                conn_id.clone(),
                stream,
                (width, height),
                view_only,
                owned_ssh_conn_id,
                on_frame,
            );
            sessions.insert(conn_id.clone(), handle);
            drop(sessions);
            // Locked while it connected: `lock_desktops` did not see this session.
            if !crate::vault::is_unlocked() {
                state.lock_desktops();
            }
            return Ok(VncConnectResult::Connected {
                conn_id,
                width,
                height,
                name,
            });
        }
        Ok(Ok(HandshakeOutcome::NeedSecret)) => Ok(VncConnectResult::NeedSecret),
        Ok(Ok(HandshakeOutcome::CertUntrusted {
            fingerprint,
            reason,
        })) => {
            let (host, port, pin) = tls.expect("VeNCrypt");
            Ok(VncConnectResult::CertUntrusted {
                host,
                port,
                fingerprint,
                reason,
                previous: pin.unwrap_or_default(),
            })
        }
        Ok(Ok(HandshakeOutcome::AuthFailed(message))) => {
            Ok(VncConnectResult::AuthFailed { message })
        }
        Ok(Err(e)) => Err(crate::err!("err.vnc.handshake", error = e)),
        Err(_) => Err("err.vnc.timeout".into()),
    };
    // A connection the caller made stays open for its next attempt (password, certificate).
    if let Some(cid) = owned_ssh_conn_id.filter(|cid| jump_conn_id.as_ref() != Some(cid)) {
        let _ = ssh::ssh_disconnect(app.clone(), cid).await;
    }
    failed
}

#[tauri::command]
pub async fn vnc_connect(
    app: AppHandle,
    state: State<'_, VncManager>,
    ssh_state: State<'_, SshState>,
    mut req: VncConnectRequest,
    on_frame: Channel<InvokeResponseBody>,
) -> CmdResult<VncConnectResult> {
    let host = req.host.trim().to_string();
    if host.is_empty() || !ssh::valid_host(&host) {
        return Err("err.profile.host".into());
    }
    if req.port == 0 {
        return Err("err.common.port".into());
    }
    let port = req.port;
    let profile_id = req.profile_id.take().filter(|s| !s.trim().is_empty());
    let jump_profile_id = req.jump_profile_id.take().filter(|s| !s.trim().is_empty());
    let provided_secret = req.secret.take().map(Zeroizing::new);
    let save_secret = req.save_secret;
    let view_only = req.view_only;

    let (secret, typed_secret) = resolve_secret(&profile_id, &host, port, provided_secret).await;

    let pin = crate::tls::cert_pin(vnc_cert_pin_key(&host, port)).await;
    let mut opts = ConnectOpts {
        tls: (req.tls || pin.is_some()).then(|| (host.clone(), port, pin)),
        secret,
        typed_secret,
        save_secret,
        profile_id,
        view_only,
        jump_conn_id: req.jump_conn_id.take(),
        owned_ssh_conn_id: None,
    };
    if let Some(jump_id) = jump_profile_id {
        let (stream, ssh_conn_id) = ssh::open_direct_tcpip_via_jump(
            &app,
            &ssh_state,
            &jump_id,
            opts.jump_conn_id.as_deref(),
            &host,
            port,
        )
        .await?;
        opts.owned_ssh_conn_id = Some(ssh_conn_id);
        finish_connect(&app, &state, stream, opts, on_frame).await
    } else {
        let tcp =
            match tokio::time::timeout(CONNECT_TIMEOUT, crate::net::connect(&host, port)).await {
                Ok(Ok(s)) => s,
                Ok(Err(e)) => return Err(crate::err!("err.vnc.connect", error = e)),
                Err(_) => return Err("err.vnc.timeout".into()),
            };
        let _ = tcp.set_nodelay(true);
        crate::net::widen_receive_window(&tcp);
        finish_connect(&app, &state, tcp, opts, on_frame).await
    }
}

#[tauri::command]
pub async fn vnc_disconnect(
    app: AppHandle,
    state: State<'_, VncManager>,
    conn_id: String,
) -> CmdResult<()> {
    if let Some(session) = state.take(&conn_id) {
        if let Some(ssh_cid) = session.close().await {
            let _ = ssh::ssh_disconnect(app.clone(), ssh_cid).await;
        }
        let _ = app.emit(
            "vnc-closed",
            VncClosedEvent {
                conn_id: &conn_id,
                reason: None,
            },
        );
    }
    Ok(())
}

#[tauri::command]
pub fn vnc_pointer(
    state: State<'_, VncManager>,
    conn_id: String,
    x: u16,
    y: u16,
    buttons: u8,
) -> CmdResult<()> {
    state.send_cmd(&conn_id, encode_pointer_event(x, y, buttons), true)
}

#[tauri::command]
pub fn vnc_key(
    state: State<'_, VncManager>,
    conn_id: String,
    keysym: u32,
    down: bool,
) -> CmdResult<()> {
    state.send_cmd(&conn_id, encode_key_event(keysym, down), true)
}

/// Presses and releases the keys one after another ("Type clipboard"); one message, so no other input lands in between.
#[tauri::command]
pub fn vnc_type_keys(
    state: State<'_, VncManager>,
    conn_id: String,
    keysyms: Vec<u32>,
) -> CmdResult<()> {
    let events = keysyms
        .iter()
        .flat_map(|k| [encode_key_event(*k, true), encode_key_event(*k, false)].concat())
        .collect();
    state.send_cmd(&conn_id, events, true)
}

#[tauri::command]
pub fn vnc_clipboard(state: State<'_, VncManager>, conn_id: String, text: String) -> CmdResult<()> {
    state.send_clipboard(&conn_id, text)
}

/// Switches view-only for a running session; while it is on, pointer, key and clipboard input is dropped here too.
#[tauri::command]
pub fn vnc_set_clipboard(
    state: State<'_, VncManager>,
    conn_id: String,
    enabled: bool,
) -> CmdResult<()> {
    state.set_clipboard(&conn_id, enabled)
}

/// Sends the operating system's clipboard to the server if its text changed (focus, Ctrl+V). True: it holds only
/// something else (an image, files), which cannot be pasted there.
#[tauri::command]
pub async fn vnc_sync_os_clipboard(
    app: AppHandle,
    state: State<'_, VncManager>,
    conn_id: String,
) -> CmdResult<bool> {
    if !state.clipboard_synced(&conn_id)? {
        return Ok(false);
    }
    let (text, other) = crate::rdp::read_os_clipboard_kind(&app).await?;
    state.sync_clipboard(&conn_id, text)?;
    Ok(other)
}

#[tauri::command]
pub fn vnc_set_output_visible(
    state: State<'_, VncManager>,
    conn_id: String,
    visible: bool,
) -> CmdResult<()> {
    state.set_output_visible(&conn_id, visible)
}

#[tauri::command]
pub fn vnc_set_view_only(
    state: State<'_, VncManager>,
    conn_id: String,
    view_only: bool,
) -> CmdResult<()> {
    state.set_view_only(&conn_id, view_only)
}

/// Fixes the session's image quality, or with `null` lets it follow the link speed again.
#[tauri::command]
pub fn vnc_set_quality(
    state: State<'_, VncManager>,
    conn_id: String,
    quality: Option<VncQuality>,
) -> CmdResult<()> {
    state.set_quality(&conn_id, quality)
}

/// The frontend drew (or dropped) `bytes` of frames, counted as `frame_cost`.
#[tauri::command]
pub fn vnc_ack(state: State<'_, VncManager>, conn_id: String, bytes: usize) {
    if let Some(s) = state.sessions.lock().unwrap().get(&conn_id) {
        s.frames.ack(bytes);
    }
}

#[tauri::command]
pub fn vnc_attach(
    state: State<'_, VncManager>,
    conn_id: String,
    on_frame: Channel<InvokeResponseBody>,
) -> CmdResult<()> {
    let (tx, w, h) = {
        let map = state.sessions.lock().unwrap();
        let s = map.get(&conn_id).ok_or("err.vnc.notFound")?;
        let (w, h) = *s.dims.lock().unwrap();
        on_frame
            .send(InvokeResponseBody::Raw(encode_resize_frame(w, h)))
            .map_err(|_| "err.vnc.closed")?;
        let mut current = s.on_frame.lock().unwrap();
        *current = on_frame;
        // What the previous window did not receive is never acknowledged.
        s.frames.ack(usize::MAX);
        drop(current);
        (s.write_tx.clone(), w, h)
    };
    tx.try_send(encode_fb_update_request(false, 0, 0, w, h))
        .map_err(|e| crate::rdp::queue_error(e, "err.vnc.closed"))
}

#[tauri::command]
pub fn vnc_resize(
    state: State<'_, VncManager>,
    conn_id: String,
    width: u16,
    height: u16,
) -> CmdResult<()> {
    let sessions = state.sessions.lock().unwrap();
    let session = sessions.get(&conn_id).ok_or("err.vnc.notFound")?;
    if session.view_only {
        return Err("err.rdp.viewOnly".into());
    }
    let screen = session
        .screen
        .lock()
        .unwrap()
        .ok_or("err.rdp.monitorLayout")?;
    session
        .write_tx
        .try_send(screen.resize(width, height)?)
        .map_err(|e| crate::rdp::queue_error(e, "err.vnc.closed"))
}

#[tauri::command]
pub fn vnc_request_refresh(
    state: State<'_, VncManager>,
    conn_id: String,
    full: bool,
    lossless: bool,
) -> CmdResult<()> {
    let (tx, w, h) = {
        let map = state.sessions.lock().unwrap();
        let s = map.get(&conn_id).ok_or("err.vnc.notFound")?;
        if lossless {
            s.recover.notify_one();
            return Ok(());
        }
        let (w, h) = *s.dims.lock().unwrap();
        (s.write_tx.clone(), w, h)
    };
    tx.try_send(encode_fb_update_request(!full, 0, 0, w, h))
        .map_err(|e| crate::rdp::queue_error(e, "err.vnc.closed"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use des::cipher::BlockCipherDecrypt;
    use flate2::{Compress, Compression, FlushCompress};

    #[tokio::test(start_paused = true)]
    async fn partial_message_times_out_but_idle_connection_survives() {
        let (mut server, client) = tokio::io::duplex(8);
        let mut reader = CountingReader::new(client);
        assert!(
            tokio::time::timeout(Duration::from_secs(90), reader.read_u8())
                .await
                .is_err()
        );
        server.write_all(&[0, 0]).await.unwrap();
        assert_eq!(reader.read_u8().await.unwrap(), 0);
        let mut header = [0; 3];
        let read =
            tokio::time::timeout(Duration::from_secs(60), reader.read_exact(&mut header)).await;
        assert_eq!(
            read.expect("the partial header was left waiting")
                .unwrap_err()
                .kind(),
            io::ErrorKind::TimedOut
        );
    }

    #[test]
    fn failed_batch_delivery_is_reported() {
        let mut batch = vec![OP_RECT_BATCH, 0, 0, 1];
        let mut count = 1;
        assert!(!flush_tiles(&mut batch, &mut count, |_| false));
        assert!(flush_tiles(&mut batch, &mut count, |_| panic!()));
    }

    #[tokio::test]
    async fn rects_outside_the_framebuffer_are_rejected() {
        let rect = |x: u16, y: u16, w: u16, h: u16, enc: i32, body: &[u8]| {
            let mut wire = Vec::new();
            for v in [x, y, w, h] {
                wire.extend(v.to_be_bytes());
            }
            wire.extend(enc.to_be_bytes());
            wire.extend(body);
            wire
        };
        let fill = [0x80, 1, 2, 3];
        let copy_from = |sx: u16, sy: u16| [sx.to_be_bytes(), sy.to_be_bytes()].concat();
        for wire in [
            // A 16-byte Tight fill must not become a 64 MB frame on an 800x600 screen.
            rect(0, 0, 4096, 4096, ENC_TIGHT, &fill),
            rect(1, 0, 800, 1, ENC_TIGHT, &fill),
            rect(0, 600, 1, 1, ENC_RAW, &[0; 4]),
            rect(u16::MAX, 0, u16::MAX, 1, ENC_ZRLE, &[]),
            // CopyRect: destination too large, and source outside the screen.
            rect(1, 1, 16384, 16384, ENC_COPYRECT, &copy_from(0, 0)),
            rect(0, 0, 10, 10, ENC_COPYRECT, &copy_from(795, 0)),
        ] {
            let err = read_framebuffer_rect(
                &mut wire.as_slice(),
                &mut RectDecoders::default(),
                (800, 600),
            )
            .await
            .unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::InvalidData);
        }
        for wire in [
            rect(0, 0, 800, 600, ENC_TIGHT, &fill),
            rect(790, 590, 10, 10, ENC_COPYRECT, &copy_from(0, 0)),
        ] {
            assert!(
                read_framebuffer_rect(
                    &mut wire.as_slice(),
                    &mut RectDecoders::default(),
                    (800, 600),
                )
                .await
                .is_ok()
            );
        }
    }

    /// A blank 8K screen comes as one rect larger than a frame may be.
    #[tokio::test]
    async fn a_solid_fill_of_a_huge_screen_is_drawn_in_strips() {
        let (w, h) = (7680u16, 4320u16);
        let mut wire = Vec::new();
        for v in [0, 0, w, h] {
            wire.extend(v.to_be_bytes());
        }
        wire.extend(ENC_TIGHT.to_be_bytes());
        let read = async |body: &[u8]| {
            let wire = [&wire[..], body].concat();
            read_framebuffer_rect(&mut wire.as_slice(), &mut RectDecoders::default(), (w, h)).await
        };
        assert!(read(&[0x00, 1, 2, 3]).await.is_err());
        let DecodedRect::Fill(rect, px) = read(&[0x80, 1, 2, 3]).await.unwrap() else {
            panic!("not a fill");
        };
        let mut next = 0;
        for frame in fill_strips(rect, px) {
            assert!(frame.len() <= RECT_HEADER_LEN + MAX_FRAME_BYTES);
            let at = |i: usize| u16::from_le_bytes([frame[i], frame[i + 1]]);
            assert_eq!((at(1), at(3), at(5)), (0, next, w));
            assert_eq!(
                frame.len(),
                RECT_HEADER_LEN + usize::from(w) * usize::from(at(7)) * 4
            );
            assert!(frame.ends_with(&[1, 2, 3, 0xFF]));
            next += at(7);
        }
        assert_eq!(next, h);
    }

    #[tokio::test]
    async fn small_frames_share_a_message_and_waiting_ones_are_sent_first() {
        let got: Arc<StdMutex<Vec<Vec<u8>>>> = Arc::default();
        let sink = got.clone();
        let channel = StdMutex::new(Channel::new(move |body| {
            if let InvokeResponseBody::Raw(bytes) = body {
                sink.lock().unwrap().push(bytes);
            }
            Ok(())
        }));
        let flow = FrameFlow::default();
        let mut out = FramePacker::new(&channel, &flow);
        let resize = encode_resize_frame(2, 1);
        let copy = encode_copyrect_frame(0, 0, 1, 1, 1, 0);
        out.sent_at = std::time::Instant::now() + Duration::from_secs(60);
        assert!(out.push(resize.clone()) && out.push(copy.clone()));
        assert!(got.lock().unwrap().is_empty());
        // A large frame keeps the order and goes alone.
        let large = new_rect_frame(0, 0, 256, 256, 256 * 256 * 4);
        assert!(out.push(large));
        let mut pack = vec![OP_PACK];
        for frame in [&resize, &copy] {
            pack.extend((frame.len() as u32).to_le_bytes());
            pack.extend(frame);
        }
        {
            let got = got.lock().unwrap();
            assert_eq!(got.len(), 2);
            assert_eq!(got[0], pack);
            assert_eq!((got[1][0], got[1].len()), (OP_RECT, 256 * 256 * 4 + 9));
        }
        // JPEG tiles count as the pixels they become. The one still packed goes out before the reader waits for room.
        flow.ack(usize::MAX);
        out.sent_at = std::time::Instant::now() + Duration::from_secs(60);
        assert_eq!(frame_cost(&jpeg_frame(0, 0, 1920, 1080)), 1920 * 1080 * 4);
        assert!(out.push(jpeg_frame(0, 0, 1920, 1080)));
        let waited =
            tokio::time::timeout(Duration::from_millis(50), out.room(1920 * 1080 * 4, (2, 1)));
        assert!(waited.await.is_err());
        assert_eq!(got.lock().unwrap().len(), 3);
        flow.ack(1920 * 1080 * 4);
        assert!(out.room(1920 * 1080 * 4, (2, 1)).await.is_some());
    }

    /// A blocked webview acknowledges nothing: the queue stays bounded however long it is blocked.
    #[tokio::test(start_paused = true)]
    async fn frames_wait_until_the_frontend_received_earlier_ones() {
        const MB: usize = 1024 * 1024;
        let flow = Arc::new(FrameFlow::default());
        let sent = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (task_flow, task_sent) = (flow.clone(), sent.clone());
        let task = tokio::spawn(async move {
            for _ in 0..64 {
                task_flow.room(8 * MB, 96 * MB).await;
                task_flow.sent(8 * MB);
                task_sent.fetch_add(8, std::sync::atomic::Ordering::Relaxed);
            }
        });
        let queued = || sent.load(std::sync::atomic::Ordering::Relaxed);
        tokio::time::sleep(Duration::from_secs(60)).await;
        assert_eq!(queued(), 96);
        flow.ack(16 * MB);
        tokio::time::sleep(Duration::from_secs(60)).await;
        assert_eq!(queued(), 112);
        // Another window took over: the old one's frames no longer count.
        flow.ack(usize::MAX);
        tokio::time::sleep(Duration::from_secs(60)).await;
        assert_eq!(queued(), 208);
        task.abort();
        // A frame larger than the limit still goes out, alone.
        let flow = FrameFlow::default();
        flow.room(200 * MB, 96 * MB).await;
        flow.sent(200 * MB);
        assert!(
            tokio::time::timeout(Duration::from_secs(5), flow.room(1, 96 * MB))
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn last_rect_stops_without_reading_next_message() {
        let mut wire = vec![0; 8];
        wire.extend(ENC_LAST_RECT.to_be_bytes());
        wire.push(2);
        let mut stream = wire.as_slice();
        assert!(matches!(
            read_framebuffer_rect(&mut stream, &mut RectDecoders::default(), (800, 600))
                .await
                .unwrap(),
            DecodedRect::Last
        ));
        assert_eq!(stream, &[2]);
        assert!(
            encode_set_encodings(VncQuality::High)
                .as_chunks::<4>()
                .0
                .contains(&ENC_LAST_RECT.to_be_bytes())
        );
    }

    #[test]
    fn continuous_updates_dimensions_and_clipboard() {
        assert_eq!(
            set_continuous(true, 800, 600),
            [150, 1, 0, 0, 0, 0, 3, 32, 2, 88]
        );
        let encodings = encode_set_encodings(VncQuality::Lossless);
        assert!(encodings.ends_with(&(ENC_COMPRESS_LEVEL_0 + 1).to_be_bytes()));
        assert!(
            encodings
                .as_chunks::<4>()
                .0
                .contains(&ENC_CONTINUOUS.to_be_bytes())
        );
        assert!(
            encode_set_encodings(VncQuality::Low)
                .ends_with(&(ENC_JPEG_QUALITY_0 + 5).to_be_bytes())
        );
        assert!(check_dimensions(0, 1080).is_err());
        assert!(check_dimensions(65535, 65535).is_err());
        assert!(check_dimensions(3840, 2160).is_ok());
        assert!(check_dimensions(3 * 3840, 2160).is_ok());
        assert!(check_dimensions(7680, 4320).is_ok());
        assert!(encode_client_cut_text("İğüş").is_err());
        assert_eq!(&encode_client_cut_text("ö").unwrap()[8..], &[246]);
        assert!(encode_client_cut_text(&"x".repeat(MAX_CUT_TEXT_LEN + 1)).is_err());
    }

    /// Against a real server: `XAXA_VNC_TEST=127.0.0.1:5999` (TigerVNC without a password). To change the
    /// server clipboard, `XAXA_VNC_DOCKER=<container>` runs `xclip` inside that container.
    #[tokio::test]
    #[ignore]
    async fn live_server_tight_zrle_and_utf8_clipboard() {
        let Ok(addr) = std::env::var("XAXA_VNC_TEST") else {
            return;
        };
        for only_zrle in [false, true] {
            let mut stream: Box<dyn VncStream> =
                Box::new(tokio::net::TcpStream::connect(&addr).await.unwrap());
            let HandshakeOutcome::Connected { width, height, .. } =
                rfb_handshake(&mut stream, None, None).await.unwrap()
            else {
                panic!("could not connect");
            };
            if only_zrle {
                let mut msg = vec![2, 0, 0, 4];
                for enc in [
                    ENC_ZRLE,
                    ENC_EXT_CLIPBOARD,
                    ENC_DESKTOP_SIZE,
                    ENC_RICH_CURSOR,
                ] {
                    msg.extend_from_slice(&enc.to_be_bytes());
                }
                stream.write_all(&msg).await.unwrap();
            }
            stream
                .write_all(&encode_fb_update_request(false, 0, 0, width, height))
                .await
                .unwrap();
            let mut decoders = RectDecoders::default();
            let (mut pixels, mut caps, mut clip_text) = (0usize, false, None::<String>);
            let mut jpeg = false;
            // After receiving the server's text we send our own and look for it in the server clipboard
            let mut pending: Option<&str> = None;
            let mut provided = false;
            let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
            let mut asked_clip = false;
            while tokio::time::Instant::now() < deadline {
                let mut t = [0u8; 1];
                match tokio::time::timeout(Duration::from_secs(2), stream.read_exact(&mut t)).await
                {
                    Ok(r) => r.unwrap(),
                    Err(_) => {
                        stream
                            .write_all(&encode_fb_update_request(true, 0, 0, width, height))
                            .await
                            .unwrap();
                        continue;
                    }
                };
                match t[0] {
                    0 => {
                        let mut hdr = [0u8; 3];
                        stream.read_exact(&mut hdr).await.unwrap();
                        for _ in 0..u16::from_be_bytes([hdr[1], hdr[2]]) {
                            let rect =
                                read_framebuffer_rect(&mut stream, &mut decoders, (width, height))
                                    .await
                                    .unwrap();
                            if matches!(rect, DecodedRect::Last) {
                                break;
                            }
                            if let DecodedRect::Frame(f) = rect
                                && (f[0] == OP_RECT || f[0] == OP_JPEG)
                            {
                                // A JPEG tile covers area too; its size is read from the header
                                let (w, h) = (
                                    usize::from(u16::from_le_bytes([f[5], f[6]])),
                                    usize::from(u16::from_le_bytes([f[7], f[8]])),
                                );
                                pixels += w * h * 4;
                                jpeg |= f[0] == OP_JPEG;
                            }
                        }
                        let want = if only_zrle { ENC_ZRLE } else { ENC_TIGHT };
                        assert!(
                            pixels == 0 || decoders.last == Some(want),
                            "{:?}",
                            decoders.last
                        );
                    }
                    3 => {
                        let mut hdr = [0u8; 7];
                        stream.read_exact(&mut hdr).await.unwrap();
                        let len = i32::from_be_bytes([hdr[3], hdr[4], hdr[5], hdr[6]]);
                        let mut buf = vec![0u8; len.unsigned_abs() as usize];
                        stream.read_exact(&mut buf).await.unwrap();
                        assert!(
                            len < 0,
                            "a client that asked for the extension must not get plain text"
                        );
                        let is_request =
                            u32::from_be_bytes(buf[..4].try_into().unwrap()) & (1 << 25) != 0;
                        match crate::vnc_codec::handle_ext_clip(&buf, pending, true).unwrap() {
                            ExtClipAction::Caps { text } => {
                                assert!(text);
                                caps = true;
                                stream
                                    .write_all(&crate::vnc_codec::ext_caps())
                                    .await
                                    .unwrap();
                            }
                            ExtClipAction::Reply(msg) => {
                                provided |= is_request && pending.is_some();
                                stream.write_all(&msg).await.unwrap();
                            }
                            ExtClipAction::Text(text) => {
                                clip_text = Some(text);
                                pending = Some("istemciden ğüşİ\nsatır");
                                stream
                                    .write_all(&crate::vnc_codec::ext_notify(true))
                                    .await
                                    .unwrap();
                            }
                            ExtClipAction::TooLarge | ExtClipAction::Ignore => {}
                        }
                    }
                    150 => {}
                    other => panic!("beklenmeyen ileti {other}"),
                }
                if caps
                    && !asked_clip
                    && let Ok(container) = std::env::var("XAXA_VNC_DOCKER")
                {
                    asked_clip = true;
                    let status = std::process::Command::new("docker")
                        .args(["exec", "-e", "DISPLAY=:1", &container, "sh", "-c"])
                        .arg("printf 'çğüş İı\nikinci' | xclip -selection clipboard")
                        .status()
                        .unwrap();
                    assert!(status.success());
                }
                let docker = std::env::var("XAXA_VNC_DOCKER").is_ok();
                if pixels >= usize::from(width) * usize::from(height) * 4
                    && caps
                    && (!docker || provided)
                {
                    break;
                }
            }
            assert!(
                pixels >= usize::from(width) * usize::from(height) * 4,
                "the full screen did not arrive: {pixels}"
            );
            assert!(caps, "Extended Clipboard yetenekleri gelmedi");
            eprintln!("zrle_only={only_zrle} jpeg={jpeg} pixels={pixels}");
            if let Ok(container) = std::env::var("XAXA_VNC_DOCKER") {
                assert_eq!(clip_text.as_deref(), Some("çğüş İı\nikinci"));
                assert!(provided, "sunucu metnimizi istemedi");
                // vncconfig copies the received text to the X clipboard
                let mut got = String::new();
                for _ in 0..20 {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    let out = std::process::Command::new("docker")
                        .args([
                            "exec",
                            "-e",
                            "DISPLAY=:1",
                            &container,
                            "xclip",
                            "-o",
                            "-selection",
                            "clipboard",
                        ])
                        .output()
                        .unwrap();
                    got = String::from_utf8_lossy(&out.stdout).into_owned();
                    if got == "istemciden ğüşİ\nsatır" {
                        break;
                    }
                }
                assert_eq!(got, "istemciden ğüşİ\nsatır");
            }
        }
    }

    /// Framebuffer area in the refresh tests, a change above the activity threshold and a text caret.
    const FULL: u64 = 1920 * 1080;
    const BUSY: u64 = 200 * 100;
    const CARET: u64 = 2 * 20;

    fn jpeg_frame(x: u16, y: u16, w: u16, h: u16) -> Vec<u8> {
        let mut frame = new_rect_frame(x, y, w, h, 0);
        frame[0] = OP_JPEG;
        frame
    }

    /// An update with JPEG that leaves the whole screen lossy.
    fn busy(
        r: &mut LosslessRefresh,
        now: std::time::Instant,
        quality: VncQuality,
        fixed: Option<VncQuality>,
    ) -> Option<VncQuality> {
        r.drawn(&jpeg_frame(0, 0, 1920, 1080));
        r.update(BUSY, now, quality, fixed)
    }

    #[test]
    fn lossless_refresh_asks_only_for_the_jpeg_pixels() {
        use VncQuality::*;
        let t0 = std::time::Instant::now();
        let later = t0 + LosslessRefresh::IDLE;

        // Nothing lossy on the screen: nothing to ask for.
        let mut r = LosslessRefresh::default();
        r.drawn(&new_rect_frame(0, 0, 800, 600, 0));
        r.update(FULL, t0, High, None);
        assert_eq!(r.idle(later, High, None), None);
        assert_eq!(r.due_at(), None);

        // The box around the JPEG rects, also where a CopyRect moved them; copies from elsewhere do not count.
        r.drawn(&jpeg_frame(100, 100, 50, 50));
        r.drawn(&jpeg_frame(200, 120, 100, 80));
        r.drawn(&encode_copyrect_frame(0, 0, 40, 40, 900, 900));
        r.drawn(&encode_copyrect_frame(100, 300, 50, 50, 120, 110));
        r.update(BUSY, t0, High, None);
        assert_eq!(r.idle(later, High, None), Some([100, 100, 200, 250]));
        // A lossy update already in flight is no answer, however large; the lossless one is.
        r.drawn(&jpeg_frame(0, 0, 10, 10));
        assert_eq!(r.update(FULL, later, High, None), None);
        assert_eq!(r.update(200 * 250, later, High, None), Some(High));
        r.update(BUSY, later, High, None);
        assert_eq!(r.idle(later + LosslessRefresh::IDLE, High, None), None);
    }

    #[test]
    fn lossless_refresh_runs_once_per_idle_period_and_restores_lossy() {
        use VncQuality::*;
        let t0 = std::time::Instant::now();
        let at = |ms| t0 + Duration::from_millis(ms);
        let mut r = LosslessRefresh::default();

        // Nothing armed before the first change; cursor-only updates do not arm it.
        assert_eq!(r.due_at(), None);
        assert_eq!(r.update(0, t0, High, None), None);
        assert_eq!(r.due_at(), None);

        // Idle threshold: the refresh starts only 1.5 s after the last change.
        busy(&mut r, t0, High, None);
        busy(&mut r, at(500), High, None);
        // A blinking caret is not activity, so it does not push the refresh back.
        r.update(CARET, at(1030), High, None);
        r.update(CARET, at(1560), High, None);
        assert_eq!(r.due_at(), Some(at(2000)));
        assert!(r.idle(at(1999), High, None).is_none());
        assert!(r.idle(at(2000), High, None).is_some());
        // Once per idle period: nothing more until the screen changes again.
        assert_eq!(r.due_at(), None);
        assert!(r.idle(at(9000), High, None).is_none());

        // A small lossy update already in flight does not close it; the full-screen refresh does,
        // without re-arming.
        assert_eq!(busy(&mut r, at(2050), High, None), None);
        assert_eq!(r.update(FULL, at(2100), High, None), Some(High));
        assert_eq!(r.update(FULL, at(2150), High, None), None);
        // New activity re-arms it; a refresh split into several rects closes it by their total area.
        r = LosslessRefresh::default();
        assert_eq!(busy(&mut r, at(3000), High, None), None);
        assert!(r.idle(at(4500), High, None).is_some());
        assert_eq!(r.update(FULL + 1, at(4600), High, None), Some(High));

        // The quality rose to Lossless with JPEG pixels still on the screen: they are asked for again, once, and there
        // are no lossy encodings to restore.
        busy(&mut r, at(5000), Lossless, None);
        assert_eq!(r.idle(at(6500), Lossless, None), Some([0, 0, 1920, 1080]));
        assert_eq!(r.due_at(), None);
        assert_eq!(r.update(FULL, at(7000), Lossless, None), None);
        // Without JPEG pixels nothing is asked for, and the timer is disarmed so it cannot spin.
        r.update(BUSY, at(8000), Lossless, None);
        assert!(r.idle(at(9500), Lossless, None).is_none());
        assert_eq!(r.due_at(), None);
    }

    #[test]
    fn lossless_refresh_does_not_rearm_overlap_or_override_the_user() {
        use VncQuality::*;
        let t0 = std::time::Instant::now();
        let at = |ms| t0 + Duration::from_millis(ms);

        // The refresh's own full-screen update must not re-arm the timer (endless refresh loop).
        let mut r = LosslessRefresh::default();
        busy(&mut r, t0, High, None);
        assert!(r.idle(at(1500), High, None).is_some());
        assert_eq!(r.update(FULL, at(1600), High, None), Some(High));
        assert_eq!(r.due_at(), None);

        // No second lossless request while the first is still on its way.
        let mut r = LosslessRefresh::default();
        busy(&mut r, t0, High, None);
        assert!(r.idle(at(1500), High, None).is_some());
        busy(&mut r, at(1600), High, None);
        assert!(r.idle(at(3100), High, None).is_none());

        // The user fixing a quality meanwhile is never overridden, even the same as the lossy one.
        let mut r = LosslessRefresh::default();
        busy(&mut r, t0, High, None);
        assert!(r.idle(at(1500), High, None).is_some());
        assert_eq!(r.update(FULL, at(1600), High, Some(High)), None);
    }

    #[test]
    fn lossless_refresh_times_out_and_retries_a_failed_restore() {
        use VncQuality::*;
        let t0 = std::time::Instant::now();
        let mut r = LosslessRefresh::default();
        busy(&mut r, t0, High, None);
        assert!(r.idle(t0 + LosslessRefresh::IDLE, High, None).is_some());

        // No full-screen update: after the timeout any update restores the lossy quality.
        let late = t0 + LosslessRefresh::IDLE + LosslessRefresh::TIMEOUT;
        assert_eq!(
            r.update(CARET, late - Duration::from_millis(1), High, None),
            None
        );
        assert_eq!(r.update(CARET, late, High, None), Some(High));
        // Activity in the update that timed out still re-arms the timer.
        let mut r = LosslessRefresh::default();
        busy(&mut r, t0, High, None);
        assert!(r.idle(t0 + LosslessRefresh::IDLE, High, None).is_some());
        assert_eq!(busy(&mut r, late, High, None), Some(High));
        assert_eq!(r.due_at(), Some(late + LosslessRefresh::IDLE));

        // The restore could not be sent: the next update, of any size, returns it again.
        let mut r = LosslessRefresh::default();
        busy(&mut r, t0, High, None);
        assert!(r.idle(t0 + LosslessRefresh::IDLE, High, None).is_some());
        let done = t0 + Duration::from_secs(2);
        assert_eq!(r.update(FULL, done, High, None), Some(High));
        r.retry(High, None, done);
        assert_eq!(r.update(0, done, High, None), Some(High));
        assert_eq!(r.update(FULL, done, High, None), None);
        // The retry still yields to a quality the user fixes meanwhile.
        r.retry(High, None, done);
        assert_eq!(r.update(0, done, Low, Some(Low)), None);
    }

    #[test]
    fn lossless_refresh_restore_yields_to_mode_changes() {
        use VncQuality::*;
        let t0 = std::time::Instant::now();
        let after = |r: &mut LosslessRefresh, fixed| {
            busy(r, t0, High, fixed);
            assert!(
                r.idle(t0 + LosslessRefresh::IDLE, fixed.unwrap_or(High), fixed)
                    .is_some()
            );
        };
        let done = t0 + Duration::from_secs(2);

        // The user fixed a quality meanwhile: it was already sent, so no restore.
        let mut r = LosslessRefresh::default();
        after(&mut r, None);
        assert_eq!(r.update(FULL, done, Low, Some(Low)), None);
        assert_eq!(r.update(FULL, done, High, Some(High)), None);
        let mut r = LosslessRefresh::default();
        after(&mut r, Some(High));
        assert_eq!(r.update(FULL, done, Low, Some(Low)), None);
        // The link controller switched meanwhile: its encodings stand.
        let mut r = LosslessRefresh::default();
        after(&mut r, None);
        assert_eq!(r.update(FULL, done, Low, None), None);
        // Back to auto from a fixed High: nothing was sent, so High is restored.
        let mut r = LosslessRefresh::default();
        after(&mut r, Some(High));
        assert_eq!(r.update(FULL, done, High, None), Some(High));
        // Cursor-only updates do not complete the refresh.
        let mut r = LosslessRefresh::default();
        after(&mut r, None);
        assert_eq!(r.update(0, done, High, None), None);
        assert_eq!(r.update(FULL, done, High, None), Some(High));
    }

    #[tokio::test]
    async fn a_refusal_without_a_reason_is_translatable() {
        let refused = |bytes: &'static [u8], version| async move {
            let mut bytes = bytes;
            read_security_result(&mut bytes, version).await.unwrap()
        };
        let ours = Err("err.vnc.authFailed".to_string());
        assert_eq!(refused(&[0, 0, 0, 1], RfbVersion::V33).await, ours);
        assert_eq!(refused(&[0, 0, 0, 1], RfbVersion::V38).await, ours);
        assert_eq!(
            refused(&[0, 0, 0, 1, 0, 0, 0, 0], RfbVersion::V38).await,
            ours
        );
        assert_eq!(
            refused(&[0, 0, 0, 1, 0, 0, 0, 2, b'n', b'o'], RfbVersion::V38).await,
            Err("no".to_string())
        );
    }

    #[test]
    fn cursor_and_empty_rects_do_not_change_the_screen() {
        assert_eq!(changed_area(&new_rect_frame(0, 0, 4, 3, 48)), 12);
        assert_eq!(changed_area(&encode_copyrect_frame(0, 0, 4, 4, 8, 8)), 16);
        assert_eq!(changed_area(&new_rect_frame(0, 0, 0, 4, 0)), 0);
        assert_eq!(changed_area(&new_rect_frame(0, 0, 4, 0, 0)), 0);
        assert_eq!(changed_area(&new_rect_frame(0, 0, 300, 256, 0)), 300 * 256);
        let mut cursor = new_rect_frame(0, 0, 4, 4, 64);
        cursor[0] = OP_CURSOR;
        assert_eq!(changed_area(&cursor), 0);
    }

    #[test]
    fn quality_follows_link_speed_with_hysteresis() {
        const MBIT: f64 = 125_000.0;
        use VncQuality::*;
        assert_eq!(High.for_rate(100.0 * MBIT), Lossless);
        // A speed between the thresholds does not change the tier
        assert_eq!(Lossless.for_rate(40.0 * MBIT), Lossless);
        assert_eq!(High.for_rate(40.0 * MBIT), High);
        assert_eq!(Lossless.for_rate(10.0 * MBIT), High);
        assert_eq!(High.for_rate(1.0 * MBIT), Low);
        assert_eq!(Low.for_rate(3.0 * MBIT), Low);
        assert_eq!(Low.for_rate(6.0 * MBIT), High);

        let t0 = std::time::Instant::now();
        let mut meter = LinkMeter::default();
        // Little data or a short time gives no measurement
        assert_eq!(
            meter.record(1024 * 1024, Duration::from_millis(100), t0),
            None
        );
        assert_eq!(
            meter.record(10, Duration::ZERO, t0 + Duration::from_secs(1)),
            None
        );
        let rate = meter
            .record(
                1024 * 1024 - 10,
                Duration::from_millis(100),
                t0 + Duration::from_secs(4),
            )
            .unwrap();
        assert!((rate - 2.0 * 1024.0 * 1024.0 / 0.2).abs() < 1.0);
        // The counter is reset after a measurement
        assert_eq!(
            meter.record(1024, Duration::from_millis(1), t0 + Duration::from_secs(9)),
            None
        );
    }

    #[tokio::test]
    async fn clipboard_uses_utf8_once_the_server_supports_it() {
        let mgr = VncManager::default();
        let (write_tx, mut rx) = mpsc::channel(8);
        let clip = Arc::new(StdMutex::new(ClipState::default()));
        mgr.sessions.lock().unwrap().insert(
            "v1".into(),
            VncSessionHandle {
                screen: Arc::default(),
                write_tx,
                releases: HashMap::new(),
                pointer: (0, 0),
                dims: Arc::new(StdMutex::new((800, 600))),
                clip: clip.clone(),
                on_frame: Arc::new(StdMutex::new(Channel::new(|_| Ok(())))),
                frames: Arc::default(),
                view_only: false,
                quality_lock: Arc::default(),
                flow: Arc::default(),
                recover: Arc::default(),
                reader_task: tokio::spawn(async {}),
                writer_task: tokio::spawn(async {}),
                owned_ssh_conn_id: None,
            },
        );
        // Latin-1 without the extension: Turkish letters cannot be sent
        assert_eq!(
            mgr.send_clipboard("v1", "ğ".into()),
            Err("err.vnc.clipboardEncoding".to_string())
        );
        clip.lock().unwrap().ext = true;
        mgr.send_clipboard("v1", "eski".into()).unwrap();
        rx.try_recv().unwrap();
        mgr.set_clipboard("v1", false).unwrap();
        assert!(!clip.lock().unwrap().receive);
        assert_eq!(clip.lock().unwrap().pending.as_deref(), Some("eski"));
        mgr.set_clipboard("v1", true).unwrap();
        assert!(clip.lock().unwrap().receive);
        mgr.send_clipboard("v1", "ğüş".into()).unwrap();
        assert_eq!(rx.try_recv().unwrap(), crate::vnc_codec::ext_notify(true));
        assert_eq!(clip.lock().unwrap().pending.as_deref(), Some("ğüş"));
        assert!(
            mgr.send_clipboard("v1", "\n".repeat(MAX_CUT_TEXT_LEN / 2 + 1))
                .is_err()
        );
        for _ in 0..8 {
            mgr.send_cmd("v1", vec![3], false).unwrap();
        }
        assert_eq!(
            mgr.send_clipboard("v1", "yeni".into()),
            Err("err.desktop.busy".into())
        );
        assert_eq!(clip.lock().unwrap().pending.as_deref(), Some("ğüş"));
        mgr.set_view_only("v1", true).unwrap();
        assert!(clip.lock().unwrap().pending.is_none());
        mgr.set_view_only("v1", false).unwrap();
        assert_eq!(
            mgr.send_clipboard("v1", "x".repeat(MAX_CUT_TEXT_LEN + 1)),
            Err("err.vnc.clipboardLimit".to_string())
        );
    }

    #[tokio::test(start_paused = true)]
    async fn disconnect_releases_held_keys_but_does_not_wait_for_a_stuck_server() {
        for stuck in [false, true] {
            let mgr = VncManager::default();
            let (write_tx, mut rx) = mpsc::channel::<Vec<u8>>(8);
            let (seen_tx, mut seen) = mpsc::unbounded_channel();
            mgr.sessions.lock().unwrap().insert(
                "v1".into(),
                VncSessionHandle {
                    screen: Arc::default(),
                    write_tx,
                    releases: HashMap::new(),
                    pointer: (0, 0),
                    dims: Arc::new(StdMutex::new((800, 600))),
                    clip: Arc::default(),
                    on_frame: Arc::new(StdMutex::new(Channel::new(|_| Ok(())))),
                    frames: Arc::default(),
                    view_only: false,
                    quality_lock: Arc::default(),
                    flow: Arc::default(),
                    recover: Arc::default(),
                    reader_task: tokio::spawn(std::future::pending()),
                    writer_task: tokio::spawn(async move {
                        while let Some(msg) = rx.recv().await {
                            tokio::time::sleep(Duration::from_millis(50)).await;
                            if stuck {
                                std::future::pending::<()>().await;
                            }
                            let _ = seen_tx.send(msg);
                        }
                    }),
                    owned_ssh_conn_id: Some("s1".into()),
                },
            );
            let ctrl = 0xffe3;
            mgr.send_cmd("v1", encode_key_event(ctrl, true), true)
                .unwrap();
            let started = tokio::time::Instant::now();
            let session = mgr.take("v1").unwrap();
            assert_eq!(session.close().await.as_deref(), Some("s1"));
            assert!(started.elapsed() <= CLOSE_FLUSH);
            if !stuck {
                assert_eq!(seen.recv().await, Some(encode_key_event(ctrl, true)));
                assert_eq!(seen.recv().await, Some(encode_key_event(ctrl, false)));
            }
            assert_eq!(seen.recv().await, None);
        }
    }

    #[tokio::test]
    async fn fixed_quality_is_sent_at_once_and_can_be_released() {
        let mgr = VncManager::default();
        let (write_tx, mut rx) = mpsc::channel(8);
        let lock: Arc<StdMutex<Option<VncQuality>>> = Arc::default();
        mgr.sessions.lock().unwrap().insert(
            "v1".into(),
            VncSessionHandle {
                screen: Arc::default(),
                write_tx,
                releases: HashMap::new(),
                pointer: (0, 0),
                dims: Arc::new(StdMutex::new((800, 600))),
                clip: Arc::new(StdMutex::new(ClipState::default())),
                on_frame: Arc::new(StdMutex::new(Channel::new(|_| Ok(())))),
                frames: Arc::default(),
                view_only: true,
                quality_lock: lock.clone(),
                flow: Arc::default(),
                recover: Arc::default(),
                reader_task: tokio::spawn(async {}),
                writer_task: tokio::spawn(async {}),
                owned_ssh_conn_id: None,
            },
        );
        mgr.set_quality("v1", Some(VncQuality::Lossless)).unwrap();
        assert_eq!(*lock.lock().unwrap(), Some(VncQuality::Lossless));
        assert_eq!(
            rx.try_recv().unwrap(),
            encode_set_encodings(VncQuality::Lossless)
        );
        mgr.set_quality("v1", None).unwrap();
        assert_eq!(*lock.lock().unwrap(), None);
        assert!(rx.try_recv().is_err());
        assert!(mgr.set_quality("nope", None).is_err());
        for _ in 0..8 {
            mgr.send_cmd("v1", vec![3], false).unwrap();
        }
        assert_eq!(
            mgr.set_quality("v1", Some(VncQuality::Low)),
            Err("err.desktop.busy".into())
        );
        assert_eq!(*lock.lock().unwrap(), None);
        assert_eq!(
            serde_json::from_str::<Option<VncQuality>>("\"low\"").unwrap(),
            Some(VncQuality::Low)
        );
    }

    #[tokio::test]
    async fn hidden_session_stops_updates_and_clipboard_text_survives_a_tab_switch() {
        let mgr = VncManager::default();
        let (write_tx, mut rx) = mpsc::channel(8);
        let flow: Arc<StdMutex<UpdateFlow>> = Arc::default();
        let clip = Arc::new(StdMutex::new(ClipState::default()));
        mgr.sessions.lock().unwrap().insert(
            "v1".into(),
            VncSessionHandle {
                screen: Arc::default(),
                write_tx,
                releases: HashMap::new(),
                pointer: (0, 0),
                dims: Arc::new(StdMutex::new((800, 600))),
                clip: clip.clone(),
                on_frame: Arc::new(StdMutex::new(Channel::new(|_| Ok(())))),
                frames: Arc::default(),
                view_only: false,
                quality_lock: Arc::default(),
                flow: flow.clone(),
                recover: Arc::default(),
                reader_task: tokio::spawn(async {}),
                writer_task: tokio::spawn(async {}),
                owned_ssh_conn_id: None,
            },
        );
        let full = encode_fb_update_request(false, 0, 0, 800, 600);
        // Without continuous updates hiding only stops our requests.
        mgr.set_output_visible("v1", false).unwrap();
        assert!(rx.try_recv().is_err());
        assert!(flow.lock().unwrap().hidden);
        mgr.set_output_visible("v1", true).unwrap();
        assert_eq!(rx.try_recv().unwrap(), full);

        flow.lock().unwrap().continuous = true;
        mgr.set_output_visible("v1", false).unwrap();
        mgr.set_output_visible("v1", false).unwrap();
        assert_eq!(rx.try_recv().unwrap(), set_continuous(false, 800, 600));
        assert_eq!(flow.lock().unwrap().ends_due, 1);
        mgr.set_output_visible("v1", true).unwrap();
        assert_eq!(rx.try_recv().unwrap(), set_continuous(true, 800, 600));
        assert_eq!(rx.try_recv().unwrap(), full);

        // A better quality also applies to what is already on the screen.
        let recover = mgr.sessions.lock().unwrap()["v1"].recover.clone();
        let woken = async || {
            tokio::time::timeout(Duration::from_millis(10), recover.notified())
                .await
                .is_ok()
        };
        for (quality, wakes) in [
            (Some(VncQuality::Low), false),
            (Some(VncQuality::High), true),
            (Some(VncQuality::Lossless), true),
            (None, false),
        ] {
            mgr.set_quality("v1", quality).unwrap();
            assert_eq!(woken().await, wakes, "{quality:?}");
        }
        while rx.try_recv().is_ok() {}

        // Locking the vault stops the output here: the window's commands are refused while it is locked.
        mgr.lock_desktops();
        assert!(flow.lock().unwrap().hidden);
        assert_eq!(rx.try_recv().unwrap(), set_continuous(false, 800, 600));
        mgr.set_output_visible("v1", true).unwrap();
        assert_eq!(rx.try_recv().unwrap(), set_continuous(true, 800, 600));
        assert_eq!(rx.try_recv().unwrap(), full);
        // Also with a full write queue: frames are dropped while it is locked, so the picture has to be asked for again.
        while mgr.send_cmd("v1", vec![0], false).is_ok() {}
        mgr.lock_desktops();
        while rx.try_recv().is_ok() {}
        mgr.set_output_visible("v1", true).unwrap();
        assert_eq!(rx.try_recv().unwrap(), set_continuous(true, 800, 600));
        assert_eq!(rx.try_recv().unwrap(), full);

        // The server fetches the text at paste time, maybe after the user looked at another tab.
        clip.lock().unwrap().ext = true;
        mgr.set_clipboard("v1", true).unwrap();
        mgr.sync_clipboard("v1", "kopya".into()).unwrap();
        assert_eq!(rx.try_recv().unwrap(), crate::vnc_codec::ext_notify(true));
        mgr.set_clipboard("v1", false).unwrap();
        assert_eq!(clip.lock().unwrap().pending.as_deref(), Some("kopya"));
        // Nothing goes out while the tab is behind another one, nor twice for the same text.
        mgr.sync_clipboard("v1", "arkada".into()).unwrap();
        mgr.set_clipboard("v1", true).unwrap();
        mgr.sync_clipboard("v1", "kopya".into()).unwrap();
        assert!(rx.try_recv().is_err());
        // Turning the sync off withdraws it.
        mgr.send_clipboard("v1", String::new()).unwrap();
        assert_eq!(rx.try_recv().unwrap(), crate::vnc_codec::ext_notify(false));
        assert!(clip.lock().unwrap().pending.is_none());
        // An old server that cannot take the text is no error for the automatic sync.
        clip.lock().unwrap().ext = false;
        // The server's own text comes back from the Windows clipboard with CRLF: it is not echoed.
        clip.lock().unwrap().last = Some("a\nb".into());
        mgr.sync_clipboard("v1", "a\r\nb".into()).unwrap();
        assert!(rx.try_recv().is_err());
        mgr.sync_clipboard("v1", "c\r\nd".into()).unwrap();
        assert_eq!(
            rx.try_recv().unwrap(),
            encode_client_cut_text("c\nd").unwrap()
        );
        mgr.sync_clipboard("v1", "İğüş".into()).unwrap();
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn lossless_refresh_skips_slow_links_but_recovery_does_not() {
        let t0 = std::time::Instant::now();
        let later = t0 + LosslessRefresh::IDLE;
        let mut r = LosslessRefresh::default();
        r.update(1 << 20, t0, VncQuality::Low, None);
        assert!(r.idle(later, VncQuality::Low, None).is_none());
        assert!(r.due_at().is_none());
        assert!(r.start(later, VncQuality::Low, None, 1 << 20));
        assert_eq!(
            r.update(1 << 20, later, VncQuality::Low, None),
            Some(VncQuality::Low)
        );
        assert!(!r.start(later, VncQuality::Lossless, None, 1));
    }

    #[tokio::test]
    async fn unsupported_sign_in_names_what_the_server_offers() {
        for (types, tls, want) in [
            (&[30u8, 33][..], None, "err.vnc.authUnsupported"),
            (&[19][..], None, "err.vnc.needsTls"),
            (&[2][..], Some(("vnc.test", None)), "err.vnc.noTls"),
        ] {
            let (mut server, client) = tokio::io::duplex(256);
            let types = types.to_vec();
            let peer = tokio::spawn(async move {
                server.write_all(b"RFB 003.008\n").await.unwrap();
                server.read_exact(&mut [0u8; 12]).await.unwrap();
                server.write_u8(types.len() as u8).await.unwrap();
                server.write_all(&types).await.unwrap();
                server
            });
            let mut stream: Box<dyn VncStream> = Box::new(client);
            let err = rfb_handshake(&mut stream, None, tls).await.unwrap_err();
            assert!(err.to_string().contains(want), "{err}");
            drop(peer);
        }
        assert_eq!(security_names(&[1, 30, 77]), "None, Apple (30), 77");
    }

    #[tokio::test]
    async fn view_only_drops_input_but_not_refresh() {
        let mgr = VncManager::default();
        let (write_tx, mut rx) = mpsc::channel(8);
        mgr.sessions.lock().unwrap().insert(
            "v1".into(),
            VncSessionHandle {
                screen: Arc::default(),
                write_tx,
                releases: HashMap::new(),
                pointer: (0, 0),
                dims: Arc::new(StdMutex::new((800, 600))),
                clip: Arc::new(StdMutex::new(ClipState::default())),
                on_frame: Arc::new(StdMutex::new(Channel::new(|_| Ok(())))),
                frames: Arc::default(),
                view_only: false,
                quality_lock: Arc::default(),
                flow: Arc::default(),
                recover: Arc::default(),
                reader_task: tokio::spawn(async {}),
                writer_task: tokio::spawn(async {}),
                owned_ssh_conn_id: None,
            },
        );
        mgr.send_cmd("v1", encode_key_event(0x61, true), true)
            .unwrap();
        assert_eq!(rx.try_recv().unwrap(), encode_key_event(0x61, true));

        mgr.send_cmd("v1", encode_pointer_event(8, 9, 1), true)
            .unwrap();
        assert_eq!(rx.try_recv().unwrap(), encode_pointer_event(8, 9, 1));
        while mgr.send_cmd("v1", vec![3], false).is_ok() {}
        mgr.send_cmd("v1", encode_pointer_event(10, 11, 0), true)
            .unwrap();
        mgr.send_cmd("v1", encode_key_event(0x61, false), true)
            .unwrap();
        for _ in 0..6 {
            assert_eq!(rx.try_recv().unwrap(), vec![3]);
        }
        assert_eq!(rx.try_recv().unwrap(), encode_pointer_event(10, 11, 0));
        assert_eq!(rx.try_recv().unwrap(), encode_key_event(0x61, false));
        mgr.send_cmd("v1", encode_key_event(0x61, true), true)
            .unwrap();
        assert_eq!(rx.try_recv().unwrap(), encode_key_event(0x61, true));
        mgr.set_view_only("v1", true).unwrap();
        assert_eq!(rx.try_recv().unwrap(), encode_key_event(0x61, false));
        mgr.send_cmd("v1", encode_pointer_event(1, 2, 1), true)
            .unwrap();
        mgr.send_cmd("v1", encode_client_cut_text("x").unwrap(), true)
            .unwrap();
        assert!(rx.try_recv().is_err());
        // Non-input messages (screen refresh) still go out.
        mgr.send_cmd("v1", vec![3], false).unwrap();
        assert_eq!(rx.try_recv().unwrap(), vec![3]);

        mgr.set_view_only("v1", false).unwrap();
        mgr.send_cmd("v1", encode_key_event(0x61, false), true)
            .unwrap();
        assert_eq!(rx.try_recv().unwrap(), encode_key_event(0x61, false));
        assert_eq!(
            mgr.set_view_only("missing", true),
            Err("err.vnc.notFound".to_string())
        );
    }

    #[test]
    fn vnc_des_key_bit_reversal_and_challenge_encryption() {
        // Verify bit reversal and truncation/zero-padding to 8 bytes
        let key = vnc_des_key("secret");
        assert_eq!(
            *key,
            [
                b's'.reverse_bits(),
                b'e'.reverse_bits(),
                b'c'.reverse_bits(),
                b'r'.reverse_bits(),
                b'e'.reverse_bits(),
                b't'.reverse_bits(),
                0,
                0,
            ]
        );
        // Passwords longer than 8 bytes are truncated to 8 bytes
        assert_eq!(*vnc_des_key("1234567890"), *vnc_des_key("12345678"));

        // Encrypt 16-byte challenge and verify decryption with DES-ECB recovers the exact challenge
        let challenge: [u8; 16] = [
            0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0xfe, 0xdc, 0xba, 0x98, 0x76, 0x54,
            0x32, 0x10,
        ];
        let response = vnc_des_encrypt("p@ssw0rd", &challenge);
        assert_ne!(response, challenge);

        let rev_key = vnc_des_key("p@ssw0rd");
        let cipher = Des::new(&Array::from(*rev_key));
        let mut d0 = Array::from(<[u8; 8]>::try_from(&response[0..8]).unwrap());
        let mut d1 = Array::from(<[u8; 8]>::try_from(&response[8..16]).unwrap());
        cipher.decrypt_block(&mut d0);
        cipher.decrypt_block(&mut d1);
        assert_eq!(&d0[..], &challenge[0..8]);
        assert_eq!(&d1[..], &challenge[8..16]);

        // Different password produces different response
        assert_ne!(vnc_des_encrypt("wrongpw!", &challenge), response);
    }

    #[test]
    fn binary_frame_encoding_ops_1_2_3() {
        // op = 1: Framebuffer rect (2x1 RGBA, alpha forced to 0xFF)
        let mut pixels = vec![10, 20, 30, 0, 40, 50, 60, 0];
        let f1 = encode_rect_frame(0x0102, 0x0304, 2, 1, &mut pixels);
        assert_eq!(f1.len(), 9 + 8);
        assert_eq!(f1[0], 1);
        assert_eq!(u16::from_le_bytes([f1[1], f1[2]]), 0x0102);
        assert_eq!(u16::from_le_bytes([f1[3], f1[4]]), 0x0304);
        assert_eq!(u16::from_le_bytes([f1[5], f1[6]]), 2);
        assert_eq!(u16::from_le_bytes([f1[7], f1[8]]), 1);
        assert_eq!(&f1[9..], &[10, 20, 30, 255, 40, 50, 60, 255]);

        // op = 2: CopyRect
        let f2 = encode_copyrect_frame(100, 200, 320, 240, 10, 20);
        assert_eq!(f2.len(), 13);
        assert_eq!(f2[0], 2);
        assert_eq!(u16::from_le_bytes([f2[1], f2[2]]), 100);
        assert_eq!(u16::from_le_bytes([f2[3], f2[4]]), 200);
        assert_eq!(u16::from_le_bytes([f2[5], f2[6]]), 320);
        assert_eq!(u16::from_le_bytes([f2[7], f2[8]]), 240);
        assert_eq!(u16::from_le_bytes([f2[9], f2[10]]), 10);
        assert_eq!(u16::from_le_bytes([f2[11], f2[12]]), 20);

        // op = 3: Desktop resize
        let f3 = encode_resize_frame(1920, 1080);
        assert_eq!(f3.len(), 5);
        assert_eq!(f3[0], 3);
        assert_eq!(u16::from_le_bytes([f3[1], f3[2]]), 1920);
        assert_eq!(u16::from_le_bytes([f3[3], f3[4]]), 1080);
    }

    #[tokio::test]
    async fn cursor_mask_and_extended_size_preserve_screen_id() {
        let mut data = vec![0, 1, 0, 0, 0, 2, 0, 2];
        data.extend(ENC_RICH_CURSOR.to_be_bytes());
        data.extend([1; 16]);
        data.extend([0x80, 0x40]);
        let screen = Screen { id: 44, flags: 2 };
        let request = screen.resize(800, 600).unwrap();
        assert_eq!(request.len(), 24);
        assert!(screen.resize(65535, 65535).is_err());
        for result in [0, 1] {
            data.extend([0, 1, 0, result, 3, 32, 2, 88]);
            data.extend(ENC_EXT_DESKTOP_SIZE.to_be_bytes());
            data.extend([1, 0, 0, 0]);
            data.extend(&request[8..]);
        }
        let mut reader = io::Cursor::new(data);
        let mut dec = RectDecoders::default();
        let DecodedRect::Frame(frame) = read_framebuffer_rect(&mut reader, &mut dec, (800, 600))
            .await
            .unwrap()
        else {
            panic!()
        };
        assert_eq!(frame[0], OP_CURSOR);
        assert_eq!(
            [frame[12], frame[16], frame[20], frame[24]],
            [255, 0, 0, 255]
        );
        assert_eq!(
            read_framebuffer_rect(&mut reader, &mut dec, (800, 600))
                .await
                .unwrap(),
            DecodedRect::Resize {
                width: 800,
                height: 600,
                frame: encode_resize_frame(800, 600),
                screen: Some(screen)
            }
        );
        assert_eq!(
            read_framebuffer_rect(&mut reader, &mut dec, (800, 600))
                .await
                .unwrap(),
            DecodedRect::ResizeRejected
        );
        assert!(dec.last.is_none());
    }

    #[tokio::test]
    async fn decode_raw_copyrect_zlib_and_resize_rects() {
        let mut wire = Vec::new();

        // 1. Raw rect: (5, 6), 2x1 pixels
        wire.extend_from_slice(&5u16.to_be_bytes());
        wire.extend_from_slice(&6u16.to_be_bytes());
        wire.extend_from_slice(&2u16.to_be_bytes());
        wire.extend_from_slice(&1u16.to_be_bytes());
        wire.extend_from_slice(&ENC_RAW.to_be_bytes());
        wire.extend_from_slice(&[1, 2, 3, 0, 4, 5, 6, 0]);

        // 2. CopyRect: dst=(10, 20), 64x48, src=(0, 0)
        wire.extend_from_slice(&10u16.to_be_bytes());
        wire.extend_from_slice(&20u16.to_be_bytes());
        wire.extend_from_slice(&64u16.to_be_bytes());
        wire.extend_from_slice(&48u16.to_be_bytes());
        wire.extend_from_slice(&ENC_COPYRECT.to_be_bytes());
        wire.extend_from_slice(&0u16.to_be_bytes());
        wire.extend_from_slice(&0u16.to_be_bytes());

        // 3. Two consecutive Zlib rects sharing one persistent zlib stream (RFC 6143)
        let mut compressor = Compress::new(Compression::default(), true);
        let zpixels1 = [0xAA, 0xBB, 0xCC, 0x00, 0x11, 0x22, 0x33, 0x00];
        let mut zout1 = vec![0u8; 64];
        let before1 = compressor.total_out();
        compressor
            .compress(&zpixels1, &mut zout1, FlushCompress::Sync)
            .unwrap();
        let zlen1 = (compressor.total_out() - before1) as usize;
        zout1.truncate(zlen1);

        wire.extend_from_slice(&1u16.to_be_bytes());
        wire.extend_from_slice(&2u16.to_be_bytes());
        wire.extend_from_slice(&2u16.to_be_bytes());
        wire.extend_from_slice(&1u16.to_be_bytes());
        wire.extend_from_slice(&ENC_ZLIB.to_be_bytes());
        wire.extend_from_slice(&(zlen1 as u32).to_be_bytes());
        wire.extend_from_slice(&zout1);

        let zpixels2 = [0xDE, 0xAD, 0xBE, 0x00];
        let mut zout2 = vec![0u8; 64];
        let before2 = compressor.total_out();
        compressor
            .compress(&zpixels2, &mut zout2, FlushCompress::Sync)
            .unwrap();
        let zlen2 = (compressor.total_out() - before2) as usize;
        zout2.truncate(zlen2);

        wire.extend_from_slice(&3u16.to_be_bytes());
        wire.extend_from_slice(&4u16.to_be_bytes());
        wire.extend_from_slice(&1u16.to_be_bytes());
        wire.extend_from_slice(&1u16.to_be_bytes());
        wire.extend_from_slice(&ENC_ZLIB.to_be_bytes());
        wire.extend_from_slice(&(zlen2 as u32).to_be_bytes());
        wire.extend_from_slice(&zout2);

        // 4. DesktopSize resize: 1280x720
        wire.extend_from_slice(&0u16.to_be_bytes());
        wire.extend_from_slice(&0u16.to_be_bytes());
        wire.extend_from_slice(&1280u16.to_be_bytes());
        wire.extend_from_slice(&720u16.to_be_bytes());
        wire.extend_from_slice(&ENC_DESKTOP_SIZE.to_be_bytes());

        let mut cursor = io::Cursor::new(wire);
        let mut decompressor = RectDecoders::default();

        let r1 = read_framebuffer_rect(&mut cursor, &mut decompressor, (800, 600))
            .await
            .unwrap();
        assert_eq!(
            r1,
            DecodedRect::Frame(encode_rect_frame(
                5,
                6,
                2,
                1,
                &mut [1, 2, 3, 255, 4, 5, 6, 255]
            ))
        );

        let r2 = read_framebuffer_rect(&mut cursor, &mut decompressor, (800, 600))
            .await
            .unwrap();
        assert_eq!(
            r2,
            DecodedRect::Frame(encode_copyrect_frame(10, 20, 64, 48, 0, 0))
        );

        let r3 = read_framebuffer_rect(&mut cursor, &mut decompressor, (800, 600))
            .await
            .unwrap();
        assert_eq!(
            r3,
            DecodedRect::Frame(encode_rect_frame(
                1,
                2,
                2,
                1,
                &mut [0xAA, 0xBB, 0xCC, 0xFF, 0x11, 0x22, 0x33, 0xFF]
            ))
        );

        let r4 = read_framebuffer_rect(&mut cursor, &mut decompressor, (800, 600))
            .await
            .unwrap();
        assert_eq!(
            r4,
            DecodedRect::Frame(encode_rect_frame(3, 4, 1, 1, &mut [0xDE, 0xAD, 0xBE, 0xFF]))
        );

        let r5 = read_framebuffer_rect(&mut cursor, &mut decompressor, (800, 600))
            .await
            .unwrap();
        assert_eq!(
            r5,
            DecodedRect::Resize {
                screen: None,
                width: 1280,
                height: 720,
                frame: encode_resize_frame(1280, 720),
            }
        );
    }

    #[tokio::test]
    async fn vencrypt_tls_checks_certificate_before_vnc_auth() {
        for pinned in [false, true] {
            let (acceptor, fingerprint) = crate::rdp::tls_fixture();
            let (client, mut server) = tokio::io::duplex(16384);
            let mut client: Box<dyn VncStream> = Box::new(client);
            let peer = tokio::spawn(async move {
                let banner = b"RFB 003.008\n";
                server.write_all(banner).await.unwrap();
                let mut reply = [0; 12];
                server.read_exact(&mut reply).await.unwrap();
                assert_eq!(&reply, banner);
                server
                    .write_all(&[2, SEC_VNC_AUTH, SEC_VENCRYPT, 0, 2])
                    .await
                    .unwrap();
                assert_eq!(server.read_u8().await.unwrap(), SEC_VENCRYPT);
                assert_eq!(server.read_u16().await.unwrap(), 2);
                server.write_all(&[0, 1, 0, 0, 1, 5, 1]).await.unwrap();
                assert_eq!(server.read_u32().await.unwrap(), X509_VNC);
                let secure = acceptor.accept(server).await;
                if !pinned {
                    assert!(secure.is_err());
                    return;
                }
                let mut secure = secure.unwrap();
                secure.write_all(&[42; 16]).await.unwrap();
                secure.flush().await.unwrap();
                let mut response = [0; 16];
                secure.read_exact(&mut response).await.unwrap();
                assert_eq!(response, vnc_des_encrypt("test", &[42; 16]));
                secure.write_u32(0).await.unwrap();
                secure.flush().await.unwrap();
                assert_eq!(secure.read_u8().await.unwrap(), 1);
                let mut init = [0; 24];
                init[..4].copy_from_slice(&[3, 32, 2, 88]);
                secure.write_all(&init).await.unwrap();
                secure.flush().await.unwrap();
                let mut post = vec![0; 20 + encode_set_encodings(INITIAL_QUALITY).len()];
                secure.read_exact(&mut post).await.unwrap();
            });
            let result = tokio::time::timeout(
                Duration::from_secs(5),
                rfb_handshake(
                    &mut client,
                    Some("test"),
                    Some(("rdp.example.com", pinned.then_some(fingerprint))),
                ),
            )
            .await
            .unwrap()
            .unwrap();
            drop(client);
            peer.await.unwrap();
            if pinned {
                assert!(matches!(
                    result,
                    HandshakeOutcome::Connected {
                        width: 800,
                        height: 600,
                        ..
                    }
                ));
            } else {
                assert!(
                    matches!(result,HandshakeOutcome::CertUntrusted { fingerprint:fp,.. } if fp==fingerprint)
                );
            }
        }
    }

    #[tokio::test]
    async fn vencrypt_requires_x509_and_never_downgrades() {
        assert_eq!(vnc_cert_pin_key("Test", 5900), "vnc:test:5900");
        for types in [vec![SEC_NONE, SEC_VNC_AUTH], vec![SEC_VENCRYPT]] {
            let (client, mut server) = tokio::io::duplex(128);
            let mut client: Box<dyn VncStream> = Box::new(client);
            server.write_all(b"RFB 003.008\n").await.unwrap();
            server.write_u8(types.len() as u8).await.unwrap();
            server.write_all(&types).await.unwrap();
            server.write_all(&[0, 2, 0, 2]).await.unwrap();
            server.write_u32(X509_NONE).await.unwrap();
            server.write_u32(258).await.unwrap();
            server.shutdown().await.unwrap();
            let err = rfb_handshake(&mut client, Some("test"), Some(("test", None)))
                .await
                .unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::Unsupported);
        }
        let (client, mut server) = tokio::io::duplex(64);
        let mut client: Box<dyn VncStream> = Box::new(client);
        server
            .write_all(&[0, 2, 0, 2, 0, 0, 1, 4, 0, 0, 1, 5, 1])
            .await
            .unwrap();
        assert_eq!(vencrypt(&mut client, true).await.unwrap(), X509_VNC);
        assert_eq!(server.read_u16().await.unwrap(), 2);
        assert_eq!(server.read_u32().await.unwrap(), X509_VNC);
    }

    #[tokio::test]
    async fn refuses_no_auth_when_password_was_supplied() {
        for banner in [b"RFB 003.003\n", b"RFB 003.007\n", b"RFB 003.008\n"] {
            let (client, mut server) = tokio::io::duplex(128);
            let mut client: Box<dyn VncStream> = Box::new(client);
            server.write_all(banner).await.unwrap();
            if banner == b"RFB 003.003\n" {
                server.write_all(&1u32.to_be_bytes()).await.unwrap();
            } else {
                server.write_all(&[1, SEC_NONE]).await.unwrap();
            }
            server.shutdown().await.unwrap();
            let err = rfb_handshake(&mut client, Some("test"), None)
                .await
                .unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::Unsupported);
        }
    }

    #[tokio::test]
    async fn rfb_33_vnc_auth_and_37_none_do_not_desync() {
        for (banner, vnc_auth, width, height) in [
            (&b"RFB 003.003\n"[..], true, 320u16, 240u16),
            (&b"RFB 003.007\n"[..], false, 640u16, 480u16),
        ] {
            let (client, mut server) = tokio::io::duplex(2048);
            let mut client: Box<dyn VncStream> = Box::new(client);
            let banner = banner.to_vec();
            let srv = tokio::spawn(async move {
                server.write_all(&banner).await.unwrap();
                let mut ver = [0u8; 12];
                server.read_exact(&mut ver).await.unwrap();
                assert_eq!(&ver, &banner[..]);
                if vnc_auth {
                    server.write_all(&2u32.to_be_bytes()).await.unwrap();
                    let challenge = [9u8; 16];
                    server.write_all(&challenge).await.unwrap();
                    let mut resp = [0u8; 16];
                    server.read_exact(&mut resp).await.unwrap();
                    assert_eq!(resp, vnc_des_encrypt("pw", &challenge));
                    server.write_all(&0u32.to_be_bytes()).await.unwrap();
                } else {
                    server.write_all(&[1, SEC_NONE]).await.unwrap();
                    assert_eq!(server.read_u8().await.unwrap(), SEC_NONE);
                }
                assert_eq!(server.read_u8().await.unwrap(), 1);
                let mut init = Vec::new();
                init.extend_from_slice(&width.to_be_bytes());
                init.extend_from_slice(&height.to_be_bytes());
                init.extend_from_slice(&[0u8; 16]);
                init.extend_from_slice(&4u32.to_be_bytes());
                init.extend_from_slice(b"Desk");
                server.write_all(&init).await.unwrap();
                let mut post = vec![0u8; 20 + encode_set_encodings(INITIAL_QUALITY).len()];
                server.read_exact(&mut post).await.unwrap();
                assert_eq!(&post[..20], &encode_set_pixel_format_rgba());
                assert_eq!(&post[20..], encode_set_encodings(INITIAL_QUALITY));
            });
            let outcome = tokio::time::timeout(
                Duration::from_secs(5),
                rfb_handshake(&mut client, vnc_auth.then_some("pw"), None),
            )
            .await
            .unwrap()
            .unwrap();
            drop(client);
            srv.await.unwrap();
            assert_eq!(
                outcome,
                HandshakeOutcome::Connected {
                    width,
                    height,
                    name: "Desk".to_string(),
                }
            );
        }
    }

    #[tokio::test]
    async fn rfb_38_handshake_vnc_auth_and_need_secret() {
        let challenge = [7u8; 16];
        let expected_resp = vnc_des_encrypt("s3cr3t", &challenge);

        // Case 1: VNC Auth with no secret -> NeedSecret
        let (client, mut server) = tokio::io::duplex(1024);
        let mut client: Box<dyn VncStream> = Box::new(client);
        let srv = tokio::spawn(async move {
            server.write_all(b"RFB 003.008\n").await.unwrap();
            let mut ver = [0u8; 12];
            server.read_exact(&mut ver).await.unwrap();
            assert_eq!(&ver, b"RFB 003.008\n");
            server.write_all(&[1, SEC_VNC_AUTH]).await.unwrap();
        });
        let outcome = rfb_handshake(&mut client, None, None).await.unwrap();
        srv.await.unwrap();
        assert_eq!(outcome, HandshakeOutcome::NeedSecret);

        // Case 2: VNC Auth with valid secret -> Connected
        let (client, mut server) = tokio::io::duplex(1024);
        let mut client: Box<dyn VncStream> = Box::new(client);
        let srv = tokio::spawn(async move {
            server.write_all(b"RFB 003.008\n").await.unwrap();
            let mut ver = [0u8; 12];
            server.read_exact(&mut ver).await.unwrap();
            server
                .write_all(&[2, SEC_NONE, SEC_VNC_AUTH])
                .await
                .unwrap();
            let mut chosen = [0u8; 1];
            server.read_exact(&mut chosen).await.unwrap();
            assert_eq!(chosen[0], SEC_VNC_AUTH);
            server.write_all(&challenge).await.unwrap();
            let mut resp = [0u8; 16];
            server.read_exact(&mut resp).await.unwrap();
            assert_eq!(resp, expected_resp);
            server.write_all(&0u32.to_be_bytes()).await.unwrap();
            let mut shared = [0u8; 1];
            server.read_exact(&mut shared).await.unwrap();
            assert_eq!(shared[0], 1);
            // ServerInit: 800x600, 16-byte dummy pixel format, desktop name "TestDesk"
            let mut init = Vec::new();
            init.extend_from_slice(&800u16.to_be_bytes());
            init.extend_from_slice(&600u16.to_be_bytes());
            init.extend_from_slice(&[0u8; 16]);
            init.extend_from_slice(&8u32.to_be_bytes());
            init.extend_from_slice(b"TestDesk");
            server.write_all(&init).await.unwrap();
            let mut post = [0u8; 44];
            server.read_exact(&mut post).await.unwrap();
            assert_eq!(&post[0..20], &encode_set_pixel_format_rgba());
            let encodings = encode_set_encodings(INITIAL_QUALITY);
            let mut post2 = vec![0u8; encodings.len() - 24];
            server.read_exact(&mut post2).await.unwrap();
            assert_eq!([&post[20..44], &post2[..]].concat(), encodings);
        });
        let outcome = rfb_handshake(&mut client, Some("s3cr3t"), None)
            .await
            .unwrap();
        srv.await.unwrap();
        assert_eq!(
            outcome,
            HandshakeOutcome::Connected {
                width: 800,
                height: 600,
                name: "TestDesk".to_string(),
            }
        );
    }
}
