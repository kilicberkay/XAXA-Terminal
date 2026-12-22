//! Minimal, zero-extra-dependency RFC 6455 loopback WebSocket binary streamer.
//!
//! Used by desktop sessions (RDP / VNC) to stream raw binary frame tiles directly
//! from Rust to the WebView over `ws://127.0.0.1:<port>/?token=<token>` without
//! base64 encoding or Tauri IPC JSON serialization overhead.

use std::io::IoSlice;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use serde::Serialize;
use sha1::{Digest, Sha1};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use uuid::Uuid;

const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_HANDSHAKE_BYTES: usize = 4096;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const CHANNEL_CAPACITY: usize = 128;
const QUEUE_BYTES: usize = 96 * 1024 * 1024;

type Packet = (Vec<u8>, tokio::sync::OwnedSemaphorePermit);
pub(crate) type StreamRoute = Arc<Mutex<Option<FrameSender>>>;

/// Frames dropped while the queue was full. After the first drop every frame is dropped until the
/// queue drains (so it drains even while the screen keeps changing, and nothing is drawn against a
/// resize the client has not seen); then the last dropped resize is sent and the whole screen is
/// repainted, so the picture is whole again without closing the stream.
#[derive(Default)]
pub(crate) struct Shed {
    dirty: AtomicBool,
    resize: Mutex<Option<Vec<u8>>>,
    wakeup: tokio::sync::Notify,
}

impl Shed {
    fn drop_frame(&self, frame: Vec<u8>) {
        if frame.first() == Some(&3) {
            *self.resize.lock().unwrap() = Some(frame);
        }
        if !self.dirty.swap(true, Ordering::AcqRel) {
            self.wakeup.notify_one();
        }
    }

    fn is_dirty(&self) -> bool {
        self.dirty.load(Ordering::Acquire)
    }

    /// `None` when nothing was dropped; otherwise the resize frame to send before repainting, if any.
    fn take(&self) -> Option<Option<Vec<u8>>> {
        if !self.dirty.swap(false, Ordering::AcqRel) {
            return None;
        }
        Some(self.resize.lock().unwrap().take())
    }
}

/// Bytes a window has not drawn yet; it reports what it drew (`rdp_ack`). Past two screens its frames are dropped until
/// it has caught up, then it needs a repaint: a window that draws slowly shows a recent picture, not a queue, and holds up
/// neither the session nor other windows.
pub(crate) struct Backlog {
    limit: usize,
    waiting: usize,
    behind: bool,
}

impl Backlog {
    /// The window reports in steps of this size (ACK_BYTES in api.ts), so up to this much can stay unreported.
    const STEP: usize = 4 * 1024 * 1024;

    pub(crate) fn new(width: u32, height: u32) -> Self {
        Self {
            limit: 2 * 4 * width as usize * height as usize + 2 * Self::STEP,
            waiting: 0,
            behind: false,
        }
    }

    /// Counts a frame that is about to be sent; `false` if it has to be dropped. Only pixels are: sound, sizes and the
    /// like go on.
    pub(crate) fn admit(&mut self, frame: &[u8]) -> bool {
        if matches!(frame.first(), Some(1 | 2 | 5 | 6 | 7)) {
            self.behind |= self.waiting > 0 && self.waiting + frame.len() > self.limit;
            if self.behind {
                return false;
            }
        }
        self.waiting += frame.len();
        true
    }

    /// `true`: the window has caught up after frames were dropped and needs a repaint.
    pub(crate) fn ack(&mut self, bytes: usize) -> bool {
        self.waiting = self.waiting.saturating_sub(bytes);
        self.behind && self.waiting <= Self::STEP && std::mem::take(&mut self.behind)
    }
}

pub(crate) struct FrameSender {
    tx: mpsc::Sender<Packet>,
    budget: Arc<tokio::sync::Semaphore>,
    shed: Arc<Shed>,
    backlog: Mutex<Backlog>,
}

impl FrameSender {
    pub(crate) fn channel(cap: usize) -> (Self, mpsc::Receiver<Packet>) {
        let (tx, rx) = mpsc::channel(cap);
        (
            Self {
                tx,
                budget: Arc::new(tokio::sync::Semaphore::new(QUEUE_BYTES)),
                shed: Arc::default(),
                // Until the first resize frame tells the size.
                backlog: Mutex::new(Backlog::new(3840, 2160)),
            },
            rx,
        )
    }

    /// Queues a frame. A full queue drops it (see [`Shed`]); `Err` only when the client is gone.
    pub(crate) fn try_send(&self, frame: Vec<u8>) -> Result<(), Vec<u8>> {
        if self.tx.is_closed() {
            return Err(frame);
        }
        // Sound goes on while the picture catches up.
        if self.shed.is_dirty() && frame.first() != Some(&4) {
            self.shed.drop_frame(frame);
            return Ok(());
        }
        let bytes = frame.len();
        {
            let mut backlog = self.backlog.lock().unwrap();
            if let [3, w0, w1, h0, h1, ..] = frame[..] {
                let size = |lo, hi| u32::from(u16::from_le_bytes([lo, hi]));
                backlog.limit = Backlog::new(size(w0, w1), size(h0, h1)).limit;
            }
            if !backlog.admit(&frame) {
                // Not woken up now: the repaint waits until the window has caught up (see `ack`).
                self.shed.dirty.store(true, Ordering::Release);
                return Ok(());
            }
        }
        let result = self.queue(frame);
        if !matches!(result, Ok(true)) {
            // Never sent, so never reported.
            self.backlog.lock().unwrap().ack(bytes);
        }
        result.map(drop)
    }

    /// The window drew `bytes`.
    pub(crate) fn ack(&self, bytes: usize) {
        if self.backlog.lock().unwrap().ack(bytes) {
            self.shed.wakeup.notify_one();
        }
    }

    /// `Ok(false)`: dropped.
    fn queue(&self, frame: Vec<u8>) -> Result<bool, Vec<u8>> {
        // A large refresh goes through alone. The resize message before it must not use up the budget.
        let charge = match frame.first() {
            Some(3) if frame.capacity() <= 16 => 0,
            Some(1) => frame.capacity().min(QUEUE_BYTES),
            _ if frame.capacity() <= QUEUE_BYTES => frame.capacity(),
            _ => {
                self.shed.drop_frame(frame);
                return Ok(false);
            }
        };
        let Ok(permit) = self.budget.clone().try_acquire_many_owned(charge as u32) else {
            self.shed.drop_frame(frame);
            return Ok(false);
        };
        match self.tx.try_send((frame, permit)) {
            Ok(()) => Ok(true),
            Err(mpsc::error::TrySendError::Full((frame, _))) => {
                self.shed.drop_frame(frame);
                Ok(false)
            }
            Err(mpsc::error::TrySendError::Closed((frame, _))) => Err(frame),
        }
    }
}

const HTTP_400: &[u8] =
    b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
const HTTP_403: &[u8] = b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

/// Connection details returned to the frontend so it can open a loopback WebSocket.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DesktopWsEndpoint {
    pub port: u16,
    pub token: String,
}

/// Loopback WebSocket server streaming unmasked RFC 6455 binary frames.
pub struct DesktopWsServer {
    port: u16,
    token: String,
    #[cfg(test)]
    route: StreamRoute,
    task: tokio::task::JoinHandle<()>,
}

impl DesktopWsServer {
    /// Binds an ephemeral `127.0.0.1:0` TCP listener, generates a 256-bit random
    /// hex authentication token, and spawns the background accept/stream task.
    pub(crate) async fn start(
        route: StreamRoute,
        repaint: impl Fn() + Send + 'static,
    ) -> Result<Self, String> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("Failed to bind desktop WebSocket listener: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Failed to read desktop WebSocket local address: {e}"))?
            .port();
        let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let active_route = route.clone();

        let expected_token = token.clone();
        let task = tokio::spawn(async move {
            run_server(listener, expected_token, active_route, repaint).await;
        });

        Ok(Self {
            port,
            token,
            #[cfg(test)]
            route,
            task,
        })
    }

    pub fn endpoint(&self) -> DesktopWsEndpoint {
        DesktopWsEndpoint {
            port: self.port,
            token: self.token.clone(),
        }
    }

    #[cfg(test)]
    fn try_send(&self, frame: Vec<u8>) -> bool {
        self.route
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|tx| tx.try_send(frame).is_ok())
    }

    pub fn stop(self) {
        self.task.abort();
    }
}

impl Drop for DesktopWsServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// Computes the RFC 6455 `Sec-WebSocket-Accept` header value for a client key.
pub(crate) fn ws_accept_key(client_key: &str) -> String {
    let mut hasher = Sha1::new();
    hasher.update(client_key.trim().as_bytes());
    hasher.update(WS_GUID.as_bytes());
    BASE64_STANDARD.encode(hasher.finalize())
}

/// Writes an unmasked server-to-client RFC 6455 binary frame (`FIN=1, opcode=0x2`)
/// using vectored I/O so the payload is never copied into a second heap buffer.
async fn write_ws_binary_frame<W: AsyncWriteExt + Unpin>(
    writer: &mut W,
    payload: &[u8],
) -> std::io::Result<()> {
    let mut header = [0u8; 10];
    let len = payload.len();
    header[0] = 0x82; // FIN = 1, RSV = 0, opcode = 0x2 (binary)
    let hdr_len = if len < 126 {
        header[1] = len as u8;
        2
    } else if len <= u16::MAX as usize {
        header[1] = 126;
        header[2..4].copy_from_slice(&(len as u16).to_be_bytes());
        4
    } else {
        header[1] = 127;
        header[2..10].copy_from_slice(&(len as u64).to_be_bytes());
        10
    };

    let mut hdr_off = 0usize;
    let mut pay_off = 0usize;
    while hdr_off < hdr_len || pay_off < len {
        let n = if hdr_off < hdr_len && pay_off < len {
            let slices = [
                IoSlice::new(&header[hdr_off..hdr_len]),
                IoSlice::new(&payload[pay_off..]),
            ];
            writer.write_vectored(&slices).await?
        } else if hdr_off < hdr_len {
            writer.write(&header[hdr_off..hdr_len]).await?
        } else {
            writer.write(&payload[pay_off..]).await?
        };
        if n == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::WriteZero,
                "websocket write zero",
            ));
        }
        if hdr_off < hdr_len {
            let used_hdr = n.min(hdr_len - hdr_off);
            hdr_off += used_hdr;
            pay_off += n - used_hdr;
        } else {
            pay_off += n;
        }
    }
    Ok(())
}

/// Encodes a single unmasked server-to-client RFC 6455 binary frame (`FIN=1, opcode=0x2`).
#[cfg(test)]
pub(crate) fn encode_ws_binary_frame(payload: &[u8]) -> Vec<u8> {
    let len = payload.len();
    let header_len = if len < 126 {
        2
    } else if len <= u16::MAX as usize {
        4
    } else {
        10
    };

    let mut frame = Vec::with_capacity(header_len + len);
    frame.push(0x82); // FIN = 1, RSV = 0, opcode = 0x2 (binary)
    if len < 126 {
        frame.push(len as u8);
    } else if len <= u16::MAX as usize {
        frame.push(126);
        frame.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        frame.push(127);
        frame.extend_from_slice(&(len as u64).to_be_bytes());
    }
    frame.extend_from_slice(payload);
    frame
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

enum HandshakeError {
    BadRequest,
    Forbidden,
    Io,
}

async fn perform_handshake(
    stream: &mut TcpStream,
    expected_token: &str,
) -> Result<(), HandshakeError> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];

    let read_result = tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
        loop {
            let n = stream
                .read(&mut chunk)
                .await
                .map_err(|_| HandshakeError::Io)?;
            if n == 0 {
                return Err(HandshakeError::BadRequest);
            }
            if buf.len() + n > MAX_HANDSHAKE_BYTES {
                return Err(HandshakeError::BadRequest);
            }
            buf.extend_from_slice(&chunk[..n]);
            if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                return Ok(());
            }
        }
    })
    .await;

    match read_result {
        Ok(Ok(())) => {}
        Ok(Err(e)) => return Err(e),
        Err(_) => return Err(HandshakeError::BadRequest),
    }

    let header_end = buf
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or(HandshakeError::BadRequest)?;
    let header_str =
        std::str::from_utf8(&buf[..header_end]).map_err(|_| HandshakeError::BadRequest)?;
    let mut lines = header_str.split("\r\n");

    let request_line = lines.next().ok_or(HandshakeError::BadRequest)?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().ok_or(HandshakeError::BadRequest)?;
    let target = parts.next().ok_or(HandshakeError::BadRequest)?;
    let version = parts.next().ok_or(HandshakeError::BadRequest)?;

    if method != "GET" || !version.starts_with("HTTP/1.") {
        return Err(HandshakeError::BadRequest);
    }

    let provided_token = target
        .strip_prefix("/?token=")
        .ok_or(HandshakeError::Forbidden)?;
    if !constant_time_eq(provided_token.as_bytes(), expected_token.as_bytes()) {
        return Err(HandshakeError::Forbidden);
    }

    let mut ws_key: Option<&str> = None;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        if name.trim().eq_ignore_ascii_case("sec-websocket-key") {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                ws_key = Some(trimmed);
            }
        }
    }

    let ws_key = ws_key.ok_or(HandshakeError::BadRequest)?;
    let accept = ws_accept_key(ws_key);
    let response = format!(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
    );

    stream
        .write_all(response.as_bytes())
        .await
        .map_err(|_| HandshakeError::Io)?;
    stream.flush().await.map_err(|_| HandshakeError::Io)?;
    Ok(())
}

async fn write_frame<W: AsyncWriteExt + Unpin>(writer: &mut W, payload: &[u8]) -> bool {
    // No timeout: a webview whose script is blocked catches up later, and the queue is bounded meanwhile.
    // Dropping it would send the frames to the IPC channel, which has no bound.
    write_ws_binary_frame(writer, payload).await.is_ok()
}

// Reuse the last nine bytes of the last sent row for the next header instead of copying pixels.
async fn write_rect<W: AsyncWriteExt + Unpin>(
    writer: &mut W,
    frame: &mut [u8],
    limit: usize,
) -> bool {
    let Some(header) = frame.get(..9) else {
        return false;
    };
    let mut header = <[u8; 9]>::try_from(header).unwrap();
    let y = u16::from_le_bytes([header[3], header[4]]);
    let stride = usize::from(u16::from_le_bytes([header[5], header[6]])) * 4;
    let h = usize::from(u16::from_le_bytes([header[7], header[8]]));
    if stride == 0
        || h == 0
        || usize::from(y) + h > 65536
        || stride.checked_mul(h) != Some(frame.len() - 9)
    {
        return false;
    }
    let rows = (limit / stride).max(1);
    for row in (0..h).step_by(rows) {
        let count = rows.min(h - row);
        header[3..5].copy_from_slice(&(y + row as u16).to_le_bytes());
        header[7..9].copy_from_slice(&(count as u16).to_le_bytes());
        let start = row * stride;
        let part = &mut frame[start..start + 9 + count * stride];
        part[..9].copy_from_slice(&header);
        if !write_frame(writer, part).await {
            return false;
        }
    }
    true
}

async fn run_server(
    listener: TcpListener,
    expected_token: String,
    route: StreamRoute,
    repaint: impl Fn(),
) {
    loop {
        let Ok((mut stream, _addr)) = listener.accept().await else {
            // Errors such as EMFILE repeat at once: without a pause this loop spins a worker thread.
            tokio::time::sleep(Duration::from_millis(100)).await;
            continue;
        };
        let _ = stream.set_nodelay(true);

        match perform_handshake(&mut stream, &expected_token).await {
            Ok(()) => {}
            Err(HandshakeError::Forbidden) => {
                let _ = stream.write_all(HTTP_403).await;
                let _ = stream.shutdown().await;
                continue;
            }
            Err(HandshakeError::BadRequest) => {
                let _ = stream.write_all(HTTP_400).await;
                let _ = stream.shutdown().await;
                continue;
            }
            Err(HandshakeError::Io) => continue,
        }

        // Switch only to an authenticated client. Every connection starts with its own queue.
        let (tx, mut rx) = FrameSender::channel(CHANNEL_CAPACITY);
        let shed = tx.shed.clone();
        *route.lock().unwrap() = Some(tx);
        repaint();
        let (mut reader, mut writer) = stream.split();
        let mut discard_buf = [0u8; 512];

        loop {
            tokio::select! {
                maybe_frame = rx.recv() => {
                    let Some((mut payload, permit)) = maybe_frame else { break };
                    if rx.is_closed() { break; }
                    let sent = if payload.first() == Some(&1) && payload.len() > QUEUE_BYTES {
                        write_rect(&mut writer, &mut payload, 4 * 1024 * 1024).await
                    } else {
                        write_frame(&mut writer, &payload).await
                    };
                    if !sent { break; }
                    drop(permit);
                }
                _ = shed.wakeup.notified(), if rx.is_empty() => {
                    let resize = {
                        let _guard = route.lock().unwrap();
                        if !rx.is_empty() {
                            shed.wakeup.notify_one();
                            continue;
                        }
                        shed.take()
                    };
                    if let Some(resize) = resize {
                        if let Some(resize) = resize && !write_frame(&mut writer, &resize).await {
                            break;
                        }
                        repaint();
                    }
                }
                read_res = reader.read(&mut discard_buf) => {
                    match read_res {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            // Client sent a Close control frame (opcode 0x8).
                            if (discard_buf[0] & 0x0f) == 0x08 {
                                let _ = writer.write_all(&[0x88, 0x00]).await;
                                break;
                            }
                        }
                    }
                }
            }
        }
        *route.lock().unwrap() = None;
        drop(stream);
        repaint();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backlog_drops_pixels_until_the_window_caught_up() {
        let mut backlog = Backlog::new(1024, 1024);
        let frame = vec![1u8; Backlog::STEP];
        // Two screens and two steps.
        for _ in 0..4 {
            assert!(backlog.admit(&frame));
        }
        assert!(!backlog.admit(&frame));
        // Sound still goes; a small picture does not, or it would be drawn on an old one.
        assert!(backlog.admit(&[4]));
        assert!(!backlog.admit(&[1]));
        assert!(!backlog.ack(2 * Backlog::STEP));
        assert!(!backlog.admit(&[1]));
        assert!(!backlog.ack(Backlog::STEP));
        assert!(backlog.ack(Backlog::STEP));
        assert!(!backlog.ack(Backlog::STEP));
        assert!(backlog.admit(&frame));
        // A frame over the limit goes alone.
        let mut small = Backlog::new(1, 1);
        assert!(small.admit(&vec![1; 3 * Backlog::STEP]));
    }

    #[tokio::test]
    async fn a_window_that_does_not_draw_gets_a_repaint_once_it_does() {
        let (tx, mut rx) = FrameSender::channel(64);
        tx.try_send(vec![3, 0, 4, 0, 4]).unwrap();
        let frame = vec![1u8; Backlog::STEP];
        for _ in 0..10 {
            tx.try_send(frame.clone()).unwrap();
        }
        let mut sent = 0;
        while rx.try_recv().is_ok() {
            sent += 1;
        }
        assert_eq!(sent, 1 + 3);
        // The queue is empty, but the window has drawn nothing: no repaint yet.
        let woken = tokio::time::timeout(Duration::from_millis(20), tx.shed.wakeup.notified());
        assert!(woken.await.is_err());
        tx.ack(3 * Backlog::STEP);
        let woken = tokio::time::timeout(Duration::from_secs(1), tx.shed.wakeup.notified());
        woken.await.unwrap();
        assert_eq!(tx.shed.take(), Some(None));
        tx.try_send(frame).unwrap();
        assert_eq!(rx.try_recv().unwrap().0[0], 1);
    }

    #[tokio::test]
    async fn oversized_update_wakes_idle_stream_and_repaint_is_not_starved() {
        let (tx, mut rx) = FrameSender::channel(4);
        let mut batch = Vec::with_capacity(QUEUE_BYTES + 1);
        batch.push(5);
        tx.try_send(batch).unwrap();
        assert!(rx.is_empty());
        tokio::time::timeout(Duration::from_secs(1), tx.shed.wakeup.notified())
            .await
            .unwrap();
        assert_eq!(tx.shed.take(), Some(None));
        tx.try_send(vec![3, 1, 2, 3, 4]).unwrap();
        let mut repaint = Vec::with_capacity(QUEUE_BYTES + 1);
        repaint.push(1);
        tx.try_send(repaint).unwrap();
        assert_eq!(rx.try_recv().unwrap().0[0], 3);
        assert_eq!(rx.try_recv().unwrap().0[0], 1);
        tx.try_send(vec![1, 7]).unwrap();
        assert_eq!(rx.try_recv().unwrap().0, [1, 7]);
    }

    #[tokio::test]
    async fn large_rect_is_sent_as_contiguous_rows() {
        let mut frame = crate::vnc::new_rect_frame(11, 22, 2, 3, 24);
        for (i, byte) in frame[9..].iter_mut().enumerate() {
            *byte = i as u8;
        }
        let (mut writer, mut reader) = tokio::io::duplex(128);
        assert!(write_rect(&mut writer, &mut frame, 16).await);
        let mut data = Vec::new();
        drop(writer);
        reader.read_to_end(&mut data).await.unwrap();
        assert_eq!(&data[..11], &[0x82, 25, 1, 11, 0, 22, 0, 2, 0, 2, 0]);
        assert_eq!(&data[11..27], &(0..16).collect::<Vec<u8>>());
        assert_eq!(&data[27..38], &[0x82, 17, 1, 11, 0, 24, 0, 2, 0, 1, 0]);
        assert_eq!(&data[38..], &(16..24).collect::<Vec<u8>>());
    }

    #[test]
    fn full_queue_drops_frames_and_keeps_the_last_resize() {
        let (tx, mut rx) = FrameSender::channel(1);
        assert!(tx.try_send(vec![1, 0]).is_ok());
        assert_eq!(tx.shed.take(), None);
        // Full queue: frames are dropped but the stream stays open
        assert!(tx.try_send(vec![1, 1]).is_ok());
        assert!(tx.try_send(vec![3, 9, 9]).is_ok());
        assert!(tx.try_send(vec![1, 2]).is_ok());
        assert_eq!(rx.try_recv().unwrap().0, vec![1, 0]);
        // Even with room in the queue no frame enters until a full refresh (so the queue can drain)
        assert!(tx.try_send(vec![1, 6]).is_ok());
        assert!(rx.try_recv().is_err());
        assert_eq!(tx.shed.take(), Some(Some(vec![3, 9, 9])));
        assert!(tx.try_send(vec![1, 7]).is_ok());
        assert_eq!(rx.try_recv().unwrap().0, vec![1, 7]);
        assert_eq!(tx.shed.take(), None);
        assert!(tx.try_send(vec![1, 3]).is_ok());
        assert!(tx.try_send(vec![1, 4]).is_ok());
        assert_eq!(tx.shed.take(), Some(None));
        // When the client is gone the frame is returned (the caller switches to IPC)
        drop(rx);
        assert_eq!(tx.try_send(vec![1, 5]), Err(vec![1, 5]));
    }

    #[test]
    fn rfc6455_accept_key_vector() {
        assert_eq!(
            ws_accept_key("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
    }

    #[test]
    fn encode_ws_binary_frame_lengths() {
        // 7-bit length (< 126)
        let small = vec![0xAB; 10];
        let small_frame = encode_ws_binary_frame(&small);
        assert_eq!(small_frame.len(), 2 + 10);
        assert_eq!(small_frame[0], 0x82);
        assert_eq!(small_frame[1], 10);
        assert_eq!(&small_frame[2..], &small[..]);

        // 16-bit length (126..=65535)
        let medium = vec![0xCD; 200];
        let medium_frame = encode_ws_binary_frame(&medium);
        assert_eq!(medium_frame.len(), 4 + 200);
        assert_eq!(medium_frame[0], 0x82);
        assert_eq!(medium_frame[1], 126);
        assert_eq!(u16::from_be_bytes([medium_frame[2], medium_frame[3]]), 200);
        assert_eq!(&medium_frame[4..], &medium[..]);

        // 64-bit length (> 65535)
        let large = vec![0xEF; 70_000];
        let large_frame = encode_ws_binary_frame(&large);
        assert_eq!(large_frame.len(), 10 + 70_000);
        assert_eq!(large_frame[0], 0x82);
        assert_eq!(large_frame[1], 127);
        let len_bytes: [u8; 8] = large_frame[2..10].try_into().unwrap();
        assert_eq!(u64::from_be_bytes(len_bytes), 70_000);
        assert_eq!(&large_frame[10..], &large[..]);
    }

    async fn read_http_response(stream: &mut TcpStream) -> String {
        let mut buf = Vec::new();
        let mut byte = [0u8; 1];
        loop {
            let n = stream.read(&mut byte).await.unwrap();
            assert!(n > 0, "unexpected EOF while reading HTTP response");
            buf.push(byte[0]);
            if buf.ends_with(b"\r\n\r\n") {
                break;
            }
        }
        String::from_utf8(buf).unwrap()
    }

    async fn read_ws_frame(stream: &mut TcpStream) -> (u8, Vec<u8>) {
        let mut header = [0u8; 2];
        stream.read_exact(&mut header).await.unwrap();
        let first = header[0];
        let len_code = header[1] & 0x7f;
        assert_eq!(header[1] & 0x80, 0, "server frames must be unmasked");

        let payload_len = match len_code {
            0..=125 => len_code as usize,
            126 => {
                let mut ext = [0u8; 2];
                stream.read_exact(&mut ext).await.unwrap();
                u16::from_be_bytes(ext) as usize
            }
            127 => {
                let mut ext = [0u8; 8];
                stream.read_exact(&mut ext).await.unwrap();
                u64::from_be_bytes(ext) as usize
            }
            _ => unreachable!(),
        };

        let mut payload = vec![0u8; payload_len];
        stream.read_exact(&mut payload).await.unwrap();
        (first, payload)
    }

    #[tokio::test]
    async fn loopback_auth_and_binary_streaming() {
        let route = Arc::new(Mutex::new(None));
        let ready = Arc::new(tokio::sync::Notify::new());
        let notify = ready.clone();
        let server = DesktopWsServer::start(route.clone(), move || {
            notify.notify_one();
        })
        .await
        .unwrap();
        assert!(!server.try_send(vec![1]));
        let endpoint = server.endpoint();
        assert_eq!(endpoint.token.len(), 64);

        // 1. Wrong token must be rejected with 403 Forbidden.
        {
            let mut bad_client = TcpStream::connect(("127.0.0.1", endpoint.port))
                .await
                .unwrap();
            let req = format!(
                "GET /?token=wrongtoken HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
                endpoint.port
            );
            bad_client.write_all(req.as_bytes()).await.unwrap();
            let resp = read_http_response(&mut bad_client).await;
            assert!(
                resp.starts_with("HTTP/1.1 403 Forbidden"),
                "expected 403, got: {resp}"
            );
        }

        // 2. Valid token must upgrade with 101 and stream binary frames.
        let mut client = TcpStream::connect(("127.0.0.1", endpoint.port))
            .await
            .unwrap();
        let req = format!(
            "GET /?token={} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
            endpoint.token, endpoint.port
        );
        client.write_all(req.as_bytes()).await.unwrap();
        let resp = read_http_response(&mut client).await;
        assert!(
            resp.starts_with("HTTP/1.1 101 Switching Protocols"),
            "expected 101, got: {resp}"
        );
        assert!(
            resp.contains("Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo="),
            "missing accept header: {resp}"
        );

        ready.notified().await;
        let payload_small = b"hello-rdp-tile".to_vec();
        let payload_medium: Vec<u8> = (0..512u32).map(|i| (i & 0xff) as u8).collect();
        let payload_large: Vec<u8> = (0..70_000u32).map(|i| (i % 251) as u8).collect();

        assert!(server.try_send(payload_small.clone()));
        assert!(server.try_send(payload_medium.clone()));
        assert!(server.try_send(payload_large.clone()));

        let (op1, rx1) = read_ws_frame(&mut client).await;
        assert_eq!(op1, 0x82);
        assert_eq!(rx1, payload_small);

        let (op2, rx2) = read_ws_frame(&mut client).await;
        assert_eq!(op2, 0x82);
        assert_eq!(rx2, payload_medium);

        let (op3, rx3) = read_ws_frame(&mut client).await;
        assert_eq!(op3, 0x82);
        assert_eq!(rx3, payload_large);

        // 3. Disconnect and verify server accepts a subsequent reconnection.
        drop(client);
        ready.notified().await;
        assert!(route.lock().unwrap().is_none());
        let mut client2 = TcpStream::connect(("127.0.0.1", endpoint.port))
            .await
            .unwrap();
        client2.write_all(req.as_bytes()).await.unwrap();
        let resp2 = read_http_response(&mut client2).await;
        assert!(resp2.starts_with("HTTP/1.1 101 Switching Protocols"));

        ready.notified().await;
        let payload_reconn = b"after-popout-reconnect".to_vec();
        assert!(server.try_send(payload_reconn.clone()));
        let (op4, rx4) = read_ws_frame(&mut client2).await;
        assert_eq!(op4, 0x82);
        assert_eq!(rx4, payload_reconn);

        server.stop();
    }

    #[tokio::test]
    async fn a_client_that_stops_reading_keeps_its_stream() {
        let route: StreamRoute = Arc::default();
        let repaints = Arc::new(tokio::sync::Notify::new());
        let notify = repaints.clone();
        let server = DesktopWsServer::start(route.clone(), move || notify.notify_one())
            .await
            .unwrap();
        let endpoint = server.endpoint();
        let mut client = TcpStream::connect(("127.0.0.1", endpoint.port))
            .await
            .unwrap();
        let req = format!(
            "GET /?token={} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
            endpoint.token
        );
        client.write_all(req.as_bytes()).await.unwrap();
        read_http_response(&mut client).await;
        repaints.notified().await;

        // More than the queue holds: the rest is dropped and a full repaint asked for once the client reads again.
        for _ in 0..20 {
            assert!(server.try_send(vec![1; 16 * 1024 * 1024]));
        }
        // The handshake is over, so nothing else watches the clock: it jumps ahead.
        tokio::time::pause();
        tokio::time::sleep(Duration::from_secs(60)).await;
        assert!(route.lock().unwrap().is_some(), "stream was dropped");
        let view = route.clone();
        let drain = tokio::spawn(async move {
            // The window reports what it draws.
            while let (0x82, frame) = read_ws_frame(&mut client).await {
                if let Some(tx) = view.lock().unwrap().as_ref() {
                    tx.ack(frame.len());
                }
            }
        });
        repaints.notified().await;
        assert!(route.lock().unwrap().is_some());
        drain.abort();
        server.stop();
    }
}
