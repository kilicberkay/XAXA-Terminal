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
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use zeroize::{Zeroize, Zeroizing};

use crate::net::CONNECT_TIMEOUT;
use crate::profiles::Protocol;
use crate::ssh::{self, SshState};
use crate::types::CmdResult;

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_REASON_LEN: usize = 4096;
const MAX_DESKTOP_NAME_LEN: usize = 4096;
const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;
const MAX_CUT_TEXT_LEN: usize = 2 * 1024 * 1024;
const WRITE_QUEUE_CAP: usize = 256;

const SEC_NONE: u8 = 1;
const SEC_VNC_AUTH: u8 = 2;

const ENC_RAW: i32 = 0;
const ENC_COPYRECT: i32 = 1;
const ENC_ZLIB: i32 = 6;
const ENC_DESKTOP_SIZE: i32 = -223;
const ENC_CONTINUOUS: i32 = -313;
const CONTINUOUS_UPDATES: u8 = 150;
const OP_RECT_BATCH: u8 = 5;

pub(crate) const OP_RECT: u8 = 1;
const OP_COPYRECT: u8 = 2;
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
    #[serde(default)]
    pub view_only: bool,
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

struct VncSessionHandle {
    write_tx: mpsc::Sender<Vec<u8>>,
    dims: Arc<StdMutex<(u16, u16)>>,
    on_frame: Arc<StdMutex<Channel<InvokeResponseBody>>>,
    view_only: bool,
    reader_task: JoinHandle<()>,
    writer_task: JoinHandle<()>,
    owned_ssh_conn_id: Option<String>,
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
        let (tx, view_only) = {
            let map = self.sessions.lock().unwrap();
            let s = map.get(conn_id).ok_or("err.vnc.notFound")?;
            (s.write_tx.clone(), s.view_only)
        };
        if is_input && view_only {
            return Ok(());
        }
        tx.try_send(bytes).map_err(|_| "err.vnc.closed".into())
    }

    fn set_view_only(&self, conn_id: &str, view_only: bool) -> CmdResult<()> {
        let mut map = self.sessions.lock().unwrap();
        map.get_mut(conn_id).ok_or("err.vnc.notFound")?.view_only = view_only;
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

fn encode_set_encodings() -> Vec<u8> {
    const ENCODINGS: [i32; 5] = [
        ENC_ZLIB,
        ENC_COPYRECT,
        ENC_RAW,
        ENC_DESKTOP_SIZE,
        ENC_CONTINUOUS,
    ];
    let mut buf = Vec::with_capacity(4 + ENCODINGS.len() * 4);
    buf.push(2); // SetEncodings
    buf.push(0); // padding
    buf.extend_from_slice(&(ENCODINGS.len() as u16).to_be_bytes());
    for enc in ENCODINGS {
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

fn enable_continuous(w: u16, h: u16) -> Vec<u8> {
    let mut msg = encode_fb_update_request(true, 0, 0, w, h);
    msg[0] = CONTINUOUS_UPDATES;
    msg
}

fn check_dimensions(w: u16, h: u16) -> io::Result<()> {
    if w == 0 || h == 0 || usize::from(w) * usize::from(h) > MAX_FRAME_BYTES / 4 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Geçersiz VNC ekran boyutu",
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
        let reason = read_reason_string(r)
            .await
            .unwrap_or_else(|_| "Authentication failed".to_string());
        Ok(Err(if reason.is_empty() {
            "Authentication failed".to_string()
        } else {
            reason
        }))
    } else {
        Ok(Err("Authentication failed".to_string()))
    }
}

async fn rfb_handshake<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    secret: Option<&str>,
) -> io::Result<HandshakeOutcome> {
    // 1. ProtocolVersion
    let mut banner = [0u8; 12];
    stream.read_exact(&mut banner).await?;
    let (version, client_banner) = parse_server_version(&banner)?;
    stream.write_all(client_banner).await?;
    stream.flush().await?;

    // 2. Security negotiation
    match version {
        RfbVersion::V33 => {
            let mut sec_buf = [0u8; 4];
            stream.read_exact(&mut sec_buf).await?;
            let sec_type = u32::from_be_bytes(sec_buf);
            match sec_type {
                0 => {
                    let reason = read_reason_string(stream).await?;
                    return Ok(HandshakeOutcome::AuthFailed(reason));
                }
                1 if secret.is_none() => {}
                1 => {
                    return Err(io::Error::new(
                        io::ErrorKind::Unsupported,
                        "Parola belirtildi ancak VNC sunucusu kimlik doğrulaması istemedi",
                    ));
                }
                2 => {
                    let Some(password) = secret else {
                        return Ok(HandshakeOutcome::NeedSecret);
                    };
                    let mut challenge = [0u8; 16];
                    stream.read_exact(&mut challenge).await?;
                    let response = vnc_des_encrypt(password, &challenge);
                    stream.write_all(&response).await?;
                    stream.flush().await?;
                    if let Err(msg) = read_security_result(stream, version).await? {
                        return Ok(HandshakeOutcome::AuthFailed(msg));
                    }
                }
                other => {
                    return Err(io::Error::new(
                        io::ErrorKind::Unsupported,
                        format!("unsupported RFB 3.3 security type: {other}"),
                    ));
                }
            }
        }
        RfbVersion::V37 | RfbVersion::V38 => {
            let mut count_buf = [0u8; 1];
            stream.read_exact(&mut count_buf).await?;
            let count = count_buf[0] as usize;
            if count == 0 {
                let reason = read_reason_string(stream).await?;
                return Ok(HandshakeOutcome::AuthFailed(reason));
            }
            let mut types = vec![0u8; count];
            stream.read_exact(&mut types).await?;

            let chosen = if types.contains(&SEC_VNC_AUTH) {
                SEC_VNC_AUTH
            } else if types.contains(&SEC_NONE) && secret.is_none() {
                SEC_NONE
            } else {
                return Err(io::Error::new(
                    io::ErrorKind::Unsupported,
                    format!("unsupported RFB security types: {types:?}"),
                ));
            };

            if chosen == SEC_VNC_AUTH && secret.is_none() {
                return Ok(HandshakeOutcome::NeedSecret);
            }

            stream.write_all(&[chosen]).await?;
            stream.flush().await?;

            match chosen {
                SEC_NONE => {
                    if version == RfbVersion::V38
                        && let Err(msg) = read_security_result(stream, version).await?
                    {
                        return Ok(HandshakeOutcome::AuthFailed(msg));
                    }
                }
                SEC_VNC_AUTH => {
                    let password = secret.expect("checked above");
                    let mut challenge = [0u8; 16];
                    stream.read_exact(&mut challenge).await?;
                    let response = vnc_des_encrypt(password, &challenge);
                    stream.write_all(&response).await?;
                    stream.flush().await?;
                    if let Err(msg) = read_security_result(stream, version).await? {
                        return Ok(HandshakeOutcome::AuthFailed(msg));
                    }
                }
                _ => unreachable!(),
            }
        }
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
    stream.write_all(&encode_set_encodings()).await?;
    stream.flush().await?;

    Ok(HandshakeOutcome::Connected {
        width,
        height,
        name,
    })
}

// ---------- Framebuffer Rect Decoding ----------

/// Inflates exactly `out.len()` bytes from `compressed` into `out`.
fn decompress_zlib_rect(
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
    Frame(Vec<u8>),
    Resize {
        width: u16,
        height: u16,
        frame: Vec<u8>,
    },
}

fn flush_tiles(batch: &mut Vec<u8>, count: &mut u16, send: &impl Fn(Vec<u8>)) {
    if *count == 0 {
        return;
    }
    batch[1..3].copy_from_slice(&count.to_le_bytes());
    send(std::mem::take(batch));
    *count = 0;
}

async fn read_framebuffer_rect<R: AsyncRead + Unpin>(
    reader: &mut R,
    decompressor: &mut Decompress,
) -> io::Result<DecodedRect> {
    let mut hdr = [0u8; 12];
    reader.read_exact(&mut hdr).await?;
    let x = u16::from_be_bytes([hdr[0], hdr[1]]);
    let y = u16::from_be_bytes([hdr[2], hdr[3]]);
    let w = u16::from_be_bytes([hdr[4], hdr[5]]);
    let h = u16::from_be_bytes([hdr[6], hdr[7]]);
    let encoding = i32::from_be_bytes([hdr[8], hdr[9], hdr[10], hdr[11]]);

    match encoding {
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
            decompress_zlib_rect(decompressor, &compressed, &mut frame[RECT_HEADER_LEN..])?;
            set_opaque(&mut frame);
            Ok(DecodedRect::Frame(frame))
        }
        ENC_DESKTOP_SIZE => {
            check_dimensions(w, h)?;
            Ok(DecodedRect::Resize {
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
    let (mut reader, mut writer) = tokio::io::split(stream);
    let (write_tx, mut write_rx) = mpsc::channel::<Vec<u8>>(WRITE_QUEUE_CAP);
    let dims = Arc::new(StdMutex::new((initial_width, initial_height)));
    let on_frame_shared = Arc::new(StdMutex::new(on_frame));

    // Enqueue initial full-screen FramebufferUpdateRequest
    let _ = write_tx.try_send(encode_fb_update_request(
        false,
        0,
        0,
        initial_width,
        initial_height,
    ));

    let writer_task = tokio::spawn(async move {
        while let Some(mut msg) = write_rx.recv().await {
            if writer.write_all(&msg).await.is_err() {
                break;
            }
            // Drain any immediately queued small messages before flushing
            while let Ok(next) = write_rx.try_recv() {
                msg = next;
                if writer.write_all(&msg).await.is_err() {
                    return;
                }
            }
            if writer.flush().await.is_err() {
                break;
            }
        }
    });

    let reader_write_tx = write_tx.clone();
    let reader_dims = dims.clone();
    let reader_on_frame = on_frame_shared.clone();
    let reader_conn_id = conn_id.clone();
    let reader_app = app.clone();

    let reader_task = tokio::spawn(async move {
        let mut continuous = false;
        let mut decompressor = Decompress::new(true);
        let reason: Option<String> = loop {
            let mut msg_type = [0u8; 1];
            let read = tokio::select! {
                _ = reader_write_tx.closed() => break Some("err.vnc.closed".into()),
                result = reader.read_exact(&mut msg_type) => result,
            };
            match read {
                Ok(_) => {}
                Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => {
                    break Some("connection closed by server".to_string());
                }
                Err(e) => break Some(e.to_string()),
            }

            match msg_type[0] {
                CONTINUOUS_UPDATES => {
                    // İlk EndOfContinuousUpdates bildirimi sunucu desteğini doğrular.
                    let (w, h) = *reader_dims.lock().unwrap();
                    continuous = !continuous;
                    let request = if continuous {
                        enable_continuous(w, h)
                    } else {
                        encode_fb_update_request(true, 0, 0, w, h)
                    };
                    if reader_write_tx.send(request).await.is_err() {
                        break Some("err.vnc.closed".into());
                    }
                }
                0 => {
                    // FramebufferUpdate
                    let mut hdr = [0u8; 3];
                    if let Err(e) = reader.read_exact(&mut hdr).await {
                        break Some(e.to_string());
                    }
                    let num_rects = u16::from_be_bytes([hdr[1], hdr[2]]);
                    let mut resized = false;
                    let mut batch = Vec::new();
                    let mut count = 0u16;
                    let send = |frame| {
                        let _ = reader_on_frame
                            .lock()
                            .unwrap()
                            .send(InvokeResponseBody::Raw(frame));
                    };
                    let mut failed = None;
                    for _ in 0..num_rects {
                        match read_framebuffer_rect(&mut reader, &mut decompressor).await {
                            Ok(DecodedRect::Frame(frame)) => {
                                if frame[0] == OP_RECT && frame.len() < 64 * 1024 {
                                    if count == 0 {
                                        batch.extend_from_slice(&[OP_RECT_BATCH, 0, 0]);
                                    }
                                    batch.extend_from_slice(&frame[1..]);
                                    count += 1;
                                    if batch.len() >= 256 * 1024 || count >= 64 {
                                        flush_tiles(&mut batch, &mut count, &send);
                                    }
                                } else {
                                    flush_tiles(&mut batch, &mut count, &send);
                                    send(frame);
                                }
                            }
                            Ok(DecodedRect::Resize {
                                width,
                                height,
                                frame,
                            }) => {
                                flush_tiles(&mut batch, &mut count, &send);
                                *reader_dims.lock().unwrap() = (width, height);
                                resized = true;
                                send(frame);
                            }
                            Err(e) => {
                                failed = Some(e.to_string());
                                break;
                            }
                        }
                    }
                    if let Some(err) = failed {
                        break Some(err);
                    }
                    flush_tiles(&mut batch, &mut count, &send);
                    let (w, h) = *reader_dims.lock().unwrap();
                    if continuous
                        && resized
                        && reader_write_tx.send(enable_continuous(w, h)).await.is_err()
                    {
                        break Some("err.vnc.closed".into());
                    }
                    if (!continuous || resized)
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
                    let len = u32::from_be_bytes([hdr[3], hdr[4], hdr[5], hdr[6]]) as usize;
                    if len > MAX_CUT_TEXT_LEN {
                        break Some("ServerCutText exceeds maximum length".to_string());
                    }
                    let mut buf = vec![0u8; len];
                    if let Err(e) = reader.read_exact(&mut buf).await {
                        break Some(e.to_string());
                    }
                    let text = String::from_utf8(buf)
                        .unwrap_or_else(|e| e.into_bytes().into_iter().map(char::from).collect());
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
        write_tx,
        dims,
        on_frame: on_frame_shared,
        view_only,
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

struct ConnectOpts {
    secret: Option<Zeroizing<String>>,
    typed_secret: bool,
    save_secret: bool,
    profile_id: Option<String>,
    view_only: bool,
    owned_ssh_conn_id: Option<String>,
}

async fn finish_connect<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
    app: &AppHandle,
    state: &VncManager,
    mut stream: S,
    opts: ConnectOpts,
    on_frame: Channel<InvokeResponseBody>,
) -> CmdResult<VncConnectResult> {
    let ConnectOpts {
        secret,
        typed_secret,
        save_secret,
        profile_id,
        view_only,
        owned_ssh_conn_id,
    } = opts;
    let handshake = tokio::time::timeout(
        HANDSHAKE_TIMEOUT,
        rfb_handshake(&mut stream, secret.as_deref().map(String::as_str)),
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
            return Ok(VncConnectResult::Connected {
                conn_id,
                width,
                height,
                name,
            });
        }
        Ok(Ok(HandshakeOutcome::NeedSecret)) => Ok(VncConnectResult::NeedSecret),
        Ok(Ok(HandshakeOutcome::AuthFailed(message))) => {
            Ok(VncConnectResult::AuthFailed { message })
        }
        Ok(Err(e)) => Err(crate::err!("err.vnc.handshake", error = e)),
        Err(_) => Err("err.vnc.timeout".into()),
    };
    if let Some(cid) = owned_ssh_conn_id {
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

    let mut opts = ConnectOpts {
        secret,
        typed_secret,
        save_secret,
        profile_id,
        view_only,
        owned_ssh_conn_id: None,
    };
    if let Some(jump_id) = jump_profile_id {
        let (stream, ssh_conn_id) =
            ssh::open_direct_tcpip_via_jump(&app, &ssh_state, &jump_id, &host, port).await?;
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
        session.reader_task.abort();
        session.writer_task.abort();
        if let Some(ssh_cid) = session.owned_ssh_conn_id {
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

#[tauri::command]
pub fn vnc_clipboard(state: State<'_, VncManager>, conn_id: String, text: String) -> CmdResult<()> {
    state.send_cmd(&conn_id, encode_client_cut_text(&text)?, true)
}

/// Switches view-only for a running session; while it is on, pointer, key and clipboard input is dropped here too.
#[tauri::command]
pub fn vnc_set_view_only(
    state: State<'_, VncManager>,
    conn_id: String,
    view_only: bool,
) -> CmdResult<()> {
    state.set_view_only(&conn_id, view_only)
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
        let _ = on_frame.send(InvokeResponseBody::Raw(encode_resize_frame(w, h)));
        *s.on_frame.lock().unwrap() = on_frame;
        (s.write_tx.clone(), w, h)
    };
    tx.try_send(encode_fb_update_request(false, 0, 0, w, h))
        .map_err(|_| "err.vnc.closed".into())
}

#[tauri::command]
pub fn vnc_request_refresh(
    state: State<'_, VncManager>,
    conn_id: String,
    full: bool,
) -> CmdResult<()> {
    let (tx, w, h) = {
        let map = state.sessions.lock().unwrap();
        let s = map.get(&conn_id).ok_or("err.vnc.notFound")?;
        let (w, h) = *s.dims.lock().unwrap();
        (s.write_tx.clone(), w, h)
    };
    tx.try_send(encode_fb_update_request(!full, 0, 0, w, h))
        .map_err(|_| "err.vnc.closed".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use des::cipher::BlockCipherDecrypt;
    use flate2::{Compress, Compression, FlushCompress};

    #[test]
    fn continuous_updates_dimensions_and_clipboard() {
        assert_eq!(
            enable_continuous(800, 600),
            [150, 1, 0, 0, 0, 0, 3, 32, 2, 88]
        );
        assert!(encode_set_encodings().ends_with(&(-313i32).to_be_bytes()));
        assert!(check_dimensions(0, 1080).is_err());
        assert!(check_dimensions(65535, 65535).is_err());
        assert!(check_dimensions(3840, 2160).is_ok());
        assert!(encode_client_cut_text("İğüş").is_err());
        assert_eq!(&encode_client_cut_text("ö").unwrap()[8..], &[246]);
        assert!(encode_client_cut_text(&"x".repeat(MAX_CUT_TEXT_LEN + 1)).is_err());
    }

    #[tokio::test]
    async fn view_only_drops_input_but_not_refresh() {
        let mgr = VncManager::default();
        let (write_tx, mut rx) = mpsc::channel(8);
        mgr.sessions.lock().unwrap().insert(
            "v1".into(),
            VncSessionHandle {
                write_tx,
                dims: Arc::new(StdMutex::new((800, 600))),
                on_frame: Arc::new(StdMutex::new(Channel::new(|_| Ok(())))),
                view_only: false,
                reader_task: tokio::spawn(async {}),
                writer_task: tokio::spawn(async {}),
                owned_ssh_conn_id: None,
            },
        );
        mgr.send_cmd("v1", encode_key_event(0x61, true), true)
            .unwrap();
        assert_eq!(rx.try_recv().unwrap(), encode_key_event(0x61, true));

        mgr.set_view_only("v1", true).unwrap();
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
        let mut decompressor = Decompress::new(true);

        let r1 = read_framebuffer_rect(&mut cursor, &mut decompressor)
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

        let r2 = read_framebuffer_rect(&mut cursor, &mut decompressor)
            .await
            .unwrap();
        assert_eq!(
            r2,
            DecodedRect::Frame(encode_copyrect_frame(10, 20, 64, 48, 0, 0))
        );

        let r3 = read_framebuffer_rect(&mut cursor, &mut decompressor)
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

        let r4 = read_framebuffer_rect(&mut cursor, &mut decompressor)
            .await
            .unwrap();
        assert_eq!(
            r4,
            DecodedRect::Frame(encode_rect_frame(3, 4, 1, 1, &mut [0xDE, 0xAD, 0xBE, 0xFF]))
        );

        let r5 = read_framebuffer_rect(&mut cursor, &mut decompressor)
            .await
            .unwrap();
        assert_eq!(
            r5,
            DecodedRect::Resize {
                width: 1280,
                height: 720,
                frame: encode_resize_frame(1280, 720),
            }
        );
    }

    #[tokio::test]
    async fn refuses_no_auth_when_password_was_supplied() {
        for banner in [b"RFB 003.003\n", b"RFB 003.007\n", b"RFB 003.008\n"] {
            let (mut client, mut server) = tokio::io::duplex(128);
            server.write_all(banner).await.unwrap();
            if banner == b"RFB 003.003\n" {
                server.write_all(&1u32.to_be_bytes()).await.unwrap();
            } else {
                server.write_all(&[1, SEC_NONE]).await.unwrap();
            }
            server.shutdown().await.unwrap();
            let err = rfb_handshake(&mut client, Some("test")).await.unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::Unsupported);
        }
    }

    #[tokio::test]
    async fn rfb_38_handshake_vnc_auth_and_need_secret() {
        let challenge = [7u8; 16];
        let expected_resp = vnc_des_encrypt("s3cr3t", &challenge);

        // Case 1: VNC Auth with no secret -> NeedSecret
        let (mut client, mut server) = tokio::io::duplex(1024);
        let srv = tokio::spawn(async move {
            server.write_all(b"RFB 003.008\n").await.unwrap();
            let mut ver = [0u8; 12];
            server.read_exact(&mut ver).await.unwrap();
            assert_eq!(&ver, b"RFB 003.008\n");
            server.write_all(&[1, SEC_VNC_AUTH]).await.unwrap();
        });
        let outcome = rfb_handshake(&mut client, None).await.unwrap();
        srv.await.unwrap();
        assert_eq!(outcome, HandshakeOutcome::NeedSecret);

        // Case 2: VNC Auth with valid secret -> Connected
        let (mut client, mut server) = tokio::io::duplex(1024);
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
            assert_eq!(&post[20..44], &encode_set_encodings()[..]);
        });
        let outcome = rfb_handshake(&mut client, Some("s3cr3t")).await.unwrap();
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
