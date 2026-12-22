//! Single-file binary ZMODEM with CRC-16. The remote file name is never used as a local path.
use super::*;
use crate::sftp::io_err;
use std::collections::VecDeque;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::Receiver;
use std::sync::mpsc::{Sender, channel};

const BAD: &str = "err.term.zmodem";
const ESC: u8 = 0x18;
const REQUEST: u8 = 0;
const READY: u8 = 1;
const INIT: u8 = 2;
const ACK: u8 = 3;
const FILE: u8 = 4;
const SKIP: u8 = 5;
const FIN: u8 = 8;
const POSITION: u8 = 9;
const DATA: u8 = 10;
const EOF: u8 = 11;
const END: u8 = b'h';
const MORE: u8 = b'i';
const QUERY: u8 = b'j';
const WAIT: u8 = b'k';

/// Ends the remote program; the backspaces erase what is left of it from the shell's prompt.
const CANCEL: &[u8] = b"\x18\x18\x18\x18\x18\x18\x18\x18\x08\x08\x08\x08\x08\x08\x08\x08";
/// Header flags of a receiver that takes data while it writes (CANFDX | CANOVIO): the sender need not wait.
const STREAMING: u32 = 0x0300_0000;
/// Most data sent without an acknowledgement, and how much one acknowledgement is asked for.
const WINDOW: u32 = 1024 * 1024;
const GROUP: u32 = 32 * 1024;
/// The window grows only while acknowledgements come this fast, so a slow line never holds more than this in its queue.
const PROMPT: Duration = Duration::from_secs(1);
/// Damaged data in a row that is asked for again before giving up.
const MAX_ERRORS: u32 = 10;

pub(super) struct Capture {
    tx: Sender<Vec<u8>>,
    flow: Arc<Flow>,
    stopped: Arc<AtomicBool>,
}

impl Capture {
    pub(super) fn cancel(&mut self) {
        self.stopped.store(true, Ordering::Release);
        // Wakes a transfer that waits for data
        let _ = self.tx.send(Vec::new());
    }

    /// The transfer acknowledges what it has taken, so flow control slows the remote side while the disk is behind.
    pub(super) fn feed(&mut self, bytes: Vec<u8>) {
        let _ = self.tx.send(bytes);
    }
}

struct Session {
    term: Arc<dyn TermHandle>,
    rx: Receiver<Vec<u8>>,
    bytes: std::vec::IntoIter<u8>,
    flow: Option<Arc<Flow>>,
    stopped: Arc<AtomicBool>,
    deadline: Instant,
    /// The last error was damaged data, which can be asked for again.
    damaged: bool,
    /// Both sides have ended the session, so there is nothing to stop.
    finished: bool,
}

/// Called with the bytes done and the file's size.
type Progress<'a> = &'a dyn Fn(u32, u32);

/// CRC-16/XMODEM of every single byte
const CRC_TABLE: [u16; 256] = {
    let mut table = [0u16; 256];
    let mut i = 0;
    while i < 256 {
        let mut sum = (i as u16) << 8;
        let mut bit = 0;
        while bit < 8 {
            sum = (sum << 1) ^ (if sum & 0x8000 != 0 { 0x1021 } else { 0 });
            bit += 1;
        }
        table[i] = sum;
        i += 1;
    }
    table
};

fn crc(bytes: &[u8]) -> [u8; 2] {
    let next = |sum: u16, b: &u8| sum << 8 ^ CRC_TABLE[usize::from((sum >> 8) as u8 ^ b)];
    bytes.iter().fold(0, next).to_be_bytes()
}

fn escaped(out: &mut Vec<u8>, bytes: &[u8]) {
    for &b in bytes {
        if b & 0x60 == 0 {
            out.extend([ESC, b ^ 0x40]);
        } else {
            out.push(b);
        }
    }
}

fn header(kind: u8, value: u32, binary: bool) -> Vec<u8> {
    let mut raw = vec![kind];
    raw.extend(value.to_le_bytes());
    raw.extend(crc(&raw));
    if binary {
        let mut out = vec![b'*', ESC, b'A'];
        escaped(&mut out, &raw);
        out
    } else {
        let mut out = b"**\x18B".to_vec();
        for b in raw {
            write!(out, "{b:02x}").unwrap();
        }
        out.extend([13, 0x8a]);
        if !matches!(kind, FIN | ACK) {
            out.push(17);
        }
        out
    }
}

fn packet(out: &mut Vec<u8>, data: &[u8], end: u8) {
    escaped(out, data);
    out.extend([ESC, end]);
    let mut raw = data.to_vec();
    raw.push(end);
    escaped(out, &crc(&raw));
    if end == WAIT {
        out.push(17);
    }
}

impl Session {
    fn raw(&mut self) -> CmdResult<u8> {
        loop {
            if let Some(b) = self.bytes.next() {
                if !matches!(b, 17 | 19 | 0x91 | 0x93) {
                    return Ok(b);
                }
                continue;
            }
            if self.stopped.load(Ordering::Acquire) {
                return Err(BAD.into());
            }
            let left = self.deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(BAD.into());
            }
            self.bytes = self.take(left).ok_or(BAD)?.into_iter();
        }
    }

    fn take(&self, wait: Duration) -> Option<Vec<u8>> {
        let bytes = self.rx.recv_timeout(wait).ok()?;
        if let Some(flow) = &self.flow {
            flow.ack_from(flow.generation.load(Ordering::Acquire), bytes.len());
        }
        Some(bytes)
    }

    fn damage<T>(&mut self) -> CmdResult<T> {
        self.damaged = true;
        Err(BAD.into())
    }

    fn decoded(&mut self) -> CmdResult<u8> {
        let b = self.raw()?;
        if b != ESC {
            return Ok(b);
        }
        match self.raw()? {
            b'l' => Ok(127),
            b'm' => Ok(255),
            v if v & 0x60 == 0x40 => Ok(v ^ 0x40),
            _ => self.damage(),
        }
    }

    fn read_header(&mut self) -> CmdResult<(u8, u32)> {
        self.deadline = Instant::now() + Duration::from_secs(30);
        let mut b = self.raw()?;
        while matches!(b, 10 | 13 | 0x8a) {
            b = self.raw()?;
        }
        if b != b'*' {
            return Err(BAD.into());
        }
        while b == b'*' {
            b = self.raw()?;
        }
        if b != ESC {
            return Err(BAD.into());
        }
        self.header_body()
    }

    /// The next intact header after damaged data: what was already on its way is skipped.
    fn find_header(&mut self) -> CmdResult<(u8, u32)> {
        self.deadline = Instant::now() + Duration::from_secs(30);
        let mut cancels = 0;
        loop {
            let mut b = self.raw()?;
            cancels = if b == ESC { cancels + 1 } else { 0 };
            if cancels == 5 {
                return Err(BAD.into());
            }
            if b != b'*' {
                continue;
            }
            while b == b'*' {
                b = self.raw()?;
            }
            if b != ESC {
                continue;
            }
            match self.header_body() {
                Err(_) if std::mem::take(&mut self.damaged) => {}
                result => return result,
            }
        }
    }

    fn header_body(&mut self) -> CmdResult<(u8, u32)> {
        let mut raw = [0u8; 7];
        match self.raw()? {
            b'A' => {
                for byte in &mut raw {
                    *byte = self.decoded()?;
                }
            }
            b'B' => {
                for byte in &mut raw {
                    let hex = [self.raw()?, self.raw()?];
                    let value = std::str::from_utf8(&hex)
                        .ok()
                        .and_then(|h| u8::from_str_radix(h, 16).ok());
                    let Some(value) = value else {
                        return self.damage();
                    };
                    *byte = value;
                }
                if self.raw()? != 13 || !matches!(self.raw()?, 10 | 0x8a) {
                    return self.damage();
                }
            }
            _ => return self.damage(),
        }
        if raw[5..] != crc(&raw[..5]) {
            return self.damage();
        }
        Ok((raw[0], u32::from_le_bytes(raw[1..5].try_into().unwrap())))
    }

    fn read_packet(&mut self) -> CmdResult<(Vec<u8>, u8)> {
        self.deadline = Instant::now() + Duration::from_secs(30);
        let mut data = Vec::new();
        while data.len() <= 8192 {
            let b = self.raw()?;
            if b != ESC {
                data.push(b);
                continue;
            }
            match self.raw()? {
                end @ (END | MORE | QUERY | WAIT) => {
                    data.push(end);
                    if crc(&data) != [self.decoded()?, self.decoded()?] {
                        return self.damage();
                    }
                    data.pop();
                    return Ok((data, end));
                }
                b'l' => data.push(127),
                b'm' => data.push(255),
                v if v & 0x60 == 0x40 => data.push(v ^ 0x40),
                // Five in a row: the sender gave up. Asking it for the data again would type into the shell.
                ESC => {
                    for _ in 0..3 {
                        if self.raw()? != ESC {
                            return self.damage();
                        }
                    }
                    return Err(BAD.into());
                }
                _ => return self.damage(),
            }
        }
        self.damage()
    }

    fn send(&self, bytes: &[u8]) -> CmdResult<()> {
        if self.stopped.load(Ordering::Acquire) {
            return Err(BAD.into());
        }
        self.term.write(bytes)
    }

    fn control(&self, kind: u8, value: u32) -> CmdResult<()> {
        self.send(&header(kind, value, false))
    }

    fn upload(&mut self, path: &Path, progress: Progress) -> CmdResult<()> {
        let meta = fs::symlink_metadata(path).map_err(io_err)?;
        if !meta.is_file() {
            return Err("err.fs.special".into());
        }
        let size = u32::try_from(meta.len()).map_err(|_| BAD)?;
        let name = path.file_name().and_then(|s| s.to_str()).ok_or(BAD)?;
        if name.contains(['/', '\\']) || name.chars().any(char::is_control) {
            return Err(BAD.into());
        }
        let mut file = File::open(path).map_err(io_err)?;
        self.control(REQUEST, 0)?;
        let (READY, flags) = self.read_header()? else {
            return Err(BAD.into());
        };
        let limit = match flags & 0xffff {
            0 => 1024,
            n => n.min(1024) as usize,
        };
        let mut frame = header(FILE, 1 << 24, true);
        packet(&mut frame, format!("{name}\0{size} 0 0\0").as_bytes(), WAIT);
        self.send(&frame)?;
        let mut response = self.read_header()?;
        if response.0 == READY {
            response = self.read_header()?;
        }
        if response.0 == SKIP {
            // rz keeps an existing file unless it was started with -y
            self.finish()?;
            return Err("err.fs.exists".into());
        }
        if response != (POSITION, 0) {
            return Err(BAD.into());
        }
        let streaming = flags & 0xffff == 0 && flags & STREAMING == STREAMING;
        self.send_data(&mut file, size, limit as u32, streaming, progress)?;
        self.finish()
    }

    fn finish(&mut self) -> CmdResult<()> {
        self.control(FIN, 0)?;
        if self.read_header()?.0 != FIN {
            return Err(BAD.into());
        }
        self.finished = true;
        self.send(b"OO")
    }

    /// Sends the file and its end. A receiver that can stream gets data without waiting for each kilobyte; its
    /// acknowledgements, asked for once per group, bound what is on its way. A position it names is sent again from there.
    fn send_data(
        &mut self,
        file: &mut File,
        size: u32,
        limit: u32,
        streaming: bool,
        progress: Progress,
    ) -> CmdResult<()> {
        let mut buf = [0; 1024];
        let mut pos = 0;
        let mut errors = 0;
        'frame: loop {
            file.seek(SeekFrom::Start(pos.into())).map_err(io_err)?;
            let mut window = limit;
            let mut acked = pos;
            let mut waiting = VecDeque::new();
            let mut out = header(DATA, pos, true);
            loop {
                let group = if streaming {
                    (window / 4).clamp(limit, GROUP)
                } else {
                    limit
                };
                let stop = size.min(pos.saturating_add(group));
                loop {
                    let len = limit.min(stop - pos) as usize;
                    file.read_exact(&mut buf[..len]).map_err(io_err)?;
                    pos += len as u32;
                    let end = match pos {
                        _ if pos == size => END,
                        _ if pos < stop => MORE,
                        _ if streaming => QUERY,
                        _ => WAIT,
                    };
                    packet(&mut out, &buf[..len], end);
                    if pos == stop {
                        break;
                    }
                }
                self.send(&out)?;
                if pos == size {
                    break;
                }
                out = if streaming {
                    Vec::new()
                } else {
                    header(DATA, pos, true)
                };
                waiting.push_back((pos, Instant::now()));
                while pos - acked >= window {
                    match self.read_header()? {
                        (ACK, at) if at > acked && at <= pos => {
                            acked = at;
                            errors = 0;
                            progress(at, size);
                            while let Some((sent, when)) = waiting.pop_front_if(|w| w.0 <= at) {
                                if streaming && sent == at && when.elapsed() < PROMPT {
                                    window = (window * 2).min(WINDOW);
                                }
                            }
                        }
                        (ACK, _) => {}
                        (POSITION, at) if at <= pos && errors < MAX_ERRORS => {
                            errors += 1;
                            pos = at;
                            continue 'frame;
                        }
                        _ => return Err(BAD.into()),
                    }
                }
            }
            self.control(EOF, size)?;
            loop {
                match self.read_header()? {
                    (READY, _) => {
                        progress(size, size);
                        return Ok(());
                    }
                    (ACK, at) => progress(at.min(size), size),
                    (POSITION, at) if at <= size && errors < MAX_ERRORS => {
                        errors += 1;
                        pos = at;
                        continue 'frame;
                    }
                    _ => return Err(BAD.into()),
                }
            }
        }
    }

    /// An existing `path` is replaced once the whole file is there: the save dialog has asked about it.
    fn download(&mut self, path: &Path, progress: Progress) -> CmdResult<()> {
        let replaced = match fs::metadata(path) {
            Ok(meta) if !meta.is_file() => return Err("err.fs.special".into()),
            Ok(meta) => Some(meta.permissions()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(io_err(e)),
        };
        self.control(READY, STREAMING)?;
        let mut kind = self.read_header()?.0;
        if kind == REQUEST {
            kind = self.read_header()?.0;
        }
        if kind == INIT {
            self.read_packet()?;
            self.control(ACK, 1)?;
            kind = self.read_header()?.0;
        }
        if kind != FILE {
            return Err(BAD.into());
        }
        let (info, WAIT) = self.read_packet()? else {
            return Err(BAD.into());
        };
        let length = info
            .split(|b| *b == 0)
            .nth(1)
            .ok_or(BAD)?
            .split(|b| *b == b' ')
            .next()
            .ok_or(BAD)?;
        let size = std::str::from_utf8(length)
            .map_err(|_| BAD)?
            .parse::<u32>()
            .map_err(|_| BAD)?;
        let tmp = path.with_file_name(format!(".xaxa-{}.part", uuid::Uuid::new_v4()));
        // No explicit mode: the final file gets the umask default permissions, like an SCP download.
        let mut file = File::options()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(io_err)?;
        let result = (|| {
            self.control(POSITION, 0)?;
            let mut pos = 0;
            let mut last_error = 0;
            let mut errors = 0;
            while let Err(e) = self.receive_data(&mut file, &mut pos, size, errors > 0, progress) {
                if pos > last_error {
                    errors = 0;
                }
                if !std::mem::take(&mut self.damaged) || errors == MAX_ERRORS {
                    return Err(e);
                }
                errors += 1;
                last_error = pos;
                self.control(POSITION, pos)?;
            }
            file.sync_all().map_err(io_err)?;
            drop(file);
            self.control(READY, STREAMING)?;
            if self.read_header()?.0 != FIN {
                return Err(BAD.into());
            }
            self.control(FIN, 0)?;
            self.finished = true;
            self.skip_goodbye();
            if self.stopped.load(Ordering::Acquire) {
                return Err(BAD.into());
            }
            if let Some(permissions) = replaced {
                let _ = fs::set_permissions(&tmp, permissions);
                return fs::rename(&tmp, path).map_err(io_err);
            }
            // No-clobber without hard links (FAT/exFAT have none): claim the name exclusively, then replace
            // that empty claim with the finished file.
            File::options()
                .write(true)
                .create_new(true)
                .open(path)
                .map_err(io_err)?;
            fs::rename(&tmp, path).map_err(|e| {
                let _ = fs::remove_file(path);
                io_err(e)
            })
        })();
        let _ = fs::remove_file(tmp);
        result
    }

    /// The sender's last word is "OO". `sz` may throw it away as it exits, so the shell's prompt can come instead: the
    /// file is complete either way, and what is not "OO" stays for the terminal.
    fn skip_goodbye(&mut self) {
        let mut rest: Vec<u8> = std::mem::take(&mut self.bytes).collect();
        let give_up = Instant::now() + Duration::from_secs(1);
        while rest.len() < 2
            && !self.stopped.load(Ordering::Acquire)
            && let Some(bytes) = self.take(give_up.saturating_duration_since(Instant::now()))
        {
            rest.extend(bytes);
        }
        if rest.starts_with(b"OO") {
            rest.drain(..2);
        }
        self.bytes = rest.into_iter();
    }

    /// Writes data frames until the end of the file. After damaged data (`resuming`) everything up to the frame that
    /// starts at `pos` is skipped: it was sent before the sender knew.
    fn receive_data(
        &mut self,
        file: &mut File,
        pos: &mut u32,
        size: u32,
        mut resuming: bool,
        progress: Progress,
    ) -> CmdResult<()> {
        loop {
            let (kind, offset) = if resuming {
                self.find_header()?
            } else {
                self.read_header()?
            };
            match kind {
                EOF if offset == *pos && *pos == size => return Ok(()),
                DATA if offset == *pos => resuming = false,
                EOF | DATA if resuming => continue,
                _ => return Err(BAD.into()),
            }
            loop {
                let (data, end) = self.read_packet()?;
                if data.len() > (size - *pos) as usize
                    || (data.is_empty() && (end != END || *pos != size))
                {
                    return Err(BAD.into());
                }
                file.write_all(&data).map_err(io_err)?;
                *pos += data.len() as u32;
                progress(*pos, size);
                if matches!(end, WAIT | QUERY) {
                    self.control(ACK, *pos)?;
                }
                if matches!(end, END | WAIT) {
                    break;
                }
            }
        }
    }

    /// Stops the remote program and returns the text after its last data (usually the shell's prompt).
    fn abort(&mut self) -> Vec<u8> {
        let _ = self.term.write(CANCEL);
        let mut rest: Vec<u8> = Vec::new();
        let give_up = Instant::now() + Duration::from_secs(5);
        while Instant::now() < give_up
            && let Some(bytes) = self.take(Duration::from_millis(500))
        {
            rest.extend(bytes);
            // Only the end can be text; a stream that goes on must not pile up
            rest.drain(..rest.len().saturating_sub(4096));
        }
        let binary = |b: &u8| *b < 7 || *b == ESC;
        let text = rest.iter().rposition(binary).map_or(0, |i| i + 1);
        let mut text = rest.split_off(text);
        // A prompt may hold any character, so only what is not UTF-8 is data
        while let Err(e) = std::str::from_utf8(&text) {
            text.drain(..e.valid_up_to() + e.error_len().unwrap_or(text.len() - e.valid_up_to()));
        }
        text
    }
}

#[tauri::command]
pub fn term_zmodem_cancel(terms: State<'_, Terminals>, term_id: String, generation: u64) {
    if let Some(out) = terms.outputs.lock().unwrap().get(&term_id)
        && let Some(active) = out.1.lock().unwrap().as_mut()
        && active.flow.generation.load(Ordering::Acquire) == generation
    {
        active.cancel();
    }
}

#[tauri::command]
pub async fn term_zmodem(
    terms: State<'_, Terminals>,
    term_id: String,
    path: PathBuf,
    upload: bool,
    generation: u64,
    on_progress: Channel<(u32, u32)>,
) -> CmdResult<()> {
    if !path.is_absolute() || path.file_name().is_none() {
        return Err("err.fs.invalidPath".into());
    }
    let term = terms.get(&term_id)?;
    let out = terms
        .outputs
        .lock()
        .unwrap()
        .get(&term_id)
        .cloned()
        .ok_or("err.term.closed")?;
    let flow = terms
        .flows
        .lock()
        .unwrap()
        .get(&term_id)
        .cloned()
        .ok_or("err.term.closed")?;
    let (tx, rx) = channel();
    let stopped = Arc::new(AtomicBool::new(false));
    {
        let mut active = out.1.lock().unwrap();
        if active.is_some()
            || flow.generation.load(Ordering::Acquire) != generation
            || flow.closed.load(Ordering::Acquire)
        {
            return Err("err.term.busy".into());
        }
        *active = Some(Capture {
            tx,
            flow: flow.clone(),
            stopped: stopped.clone(),
        });
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut session = Session {
            term,
            rx,
            bytes: Vec::new().into_iter(),
            flow: Some(flow.clone()),
            stopped,
            deadline: Instant::now(),
            damaged: false,
            finished: false,
        };
        let shown = std::cell::Cell::new(None::<Instant>);
        let progress = |done: u32, total: u32| {
            if done == total
                || shown
                    .get()
                    .is_none_or(|at| at.elapsed() >= Duration::from_millis(100))
            {
                shown.set(Some(Instant::now()));
                let _ = on_progress.send((done, total));
            }
        };
        let result = if upload {
            session.upload(&path, &progress)
        } else {
            session.download(&path, &progress)
        };
        let mut tail = match &result {
            Err(_) if !session.finished => session.abort(),
            _ => std::mem::take(&mut session.bytes).collect(),
        };
        // From here on new output goes to the screen again, after what is still queued
        let mut active = out.1.lock().unwrap();
        while let Some(bytes) = session.take(Duration::ZERO) {
            tail.extend(bytes);
        }
        if !tail.is_empty() {
            flow.sent(tail.len());
            let _ = out.0.lock().unwrap().send(InvokeResponseBody::Raw(tail));
        }
        active.take();
        result
    })
    .await
    .map_err(|_| BAD)?
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Pipe(Sender<Vec<u8>>);
    impl TermHandle for Pipe {
        fn write(&self, data: &[u8]) -> CmdResult<()> {
            for chunk in data.chunks(19) {
                self.0.send(chunk.to_vec()).map_err(|_| BAD)?;
            }
            Ok(())
        }
        fn resize(&self, _: u16, _: u16) -> CmdResult<()> {
            Ok(())
        }
        fn close(&self) {}
    }
    fn pair() -> (Session, Session) {
        let (a, ar) = channel();
        let (b, br) = channel();
        let session = |tx, rx| Session {
            term: Arc::new(Pipe(tx)),
            rx,
            bytes: Vec::new().into_iter(),
            flow: None,
            stopped: Arc::new(AtomicBool::new(false)),
            deadline: Instant::now(),
            damaged: false,
            finished: false,
        };
        (session(a, br), session(b, ar))
    }
    #[test]
    fn zmodem_round_trip() {
        assert_eq!(crc(b"123456789"), [0x31, 0xc3]);
        assert_eq!(
            header(READY, 0x23000000, false),
            b"**\x18B0100000023be50\r\x8a\x11"
        );
        for len in [0, 1, 1024, 65537] {
            let dir = tempfile::tempdir().unwrap();
            let src = dir.path().join("örnek 1.txt");
            let dst = dir.path().join("ayrı.bin");
            let body: Vec<_> = (0..len).map(|i| i as u8).collect();
            fs::write(&src, &body).unwrap();
            let (mut a, mut b) = pair();
            let sender = std::thread::spawn(move || a.upload(&src, &|_, _| {}));
            let last = std::cell::Cell::new((0, 0));
            b.download(&dst, &|done, total| last.set((done, total)))
                .unwrap();
            assert_eq!(last.get(), (len, len));
            sender.join().unwrap().unwrap();
            assert_eq!(fs::read(&dst).unwrap(), body);
            #[cfg(unix)]
            {
                // The download honors the umask like any newly created file, not the temp file's 0600.
                use std::os::unix::fs::PermissionsExt;
                let reference = dir.path().join("reference");
                File::create(&reference).unwrap();
                let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
                assert_eq!(mode(&dst), mode(&reference));
                fs::remove_file(reference).unwrap();
            }
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
        }
    }
    #[test]
    fn zmodem_bad_crc_leaves_no_files() {
        let dir = tempfile::tempdir().unwrap();
        let (a, mut b) = pair();
        let mut raw = header(FILE, 0, true);
        packet(&mut raw, b"../other\x003 0 0\0", WAIT);
        raw.extend(header(DATA, 0, true));
        packet(&mut raw, b"abc", END);
        *raw.last_mut().unwrap() ^= 1;
        a.send(&raw).unwrap();
        // It is asked for again, but the sender is gone
        drop(a);
        let chosen = dir.path().join("chosen");
        assert_eq!(b.download(&chosen, &|_, _| {}).unwrap_err(), BAD);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[test]
    fn zmodem_damaged_data_is_sent_again_and_a_confirmed_file_replaced() {
        /// Damages one byte of the 6th and of the 9th write, as a noisy serial line would.
        struct Noisy(Pipe, Mutex<u32>);
        impl TermHandle for Noisy {
            fn write(&self, data: &[u8]) -> CmdResult<()> {
                let mut n = self.1.lock().unwrap();
                *n += 1;
                let mut data = data.to_vec();
                if matches!(*n, 6 | 9) {
                    let middle = data.len() / 2;
                    data[middle] ^= 0x01;
                }
                self.0.write(&data)
            }
            fn resize(&self, _: u16, _: u16) -> CmdResult<()> {
                Ok(())
            }
            fn close(&self) {}
        }
        let dir = tempfile::tempdir().unwrap();
        let (src, dst) = (dir.path().join("src"), dir.path().join("dst"));
        let body: Vec<_> = (0..700_000u32).map(|i| ((i * 31) >> 3) as u8).collect();
        fs::write(&src, &body).unwrap();
        fs::write(&dst, b"old").unwrap();
        let (tx, back) = channel();
        let (forth, rx) = channel();
        let session = |term: Arc<dyn TermHandle>, rx| Session {
            term,
            rx,
            bytes: Vec::new().into_iter(),
            flow: None,
            stopped: Arc::new(AtomicBool::new(false)),
            deadline: Instant::now(),
            damaged: false,
            finished: false,
        };
        let mut sender = session(Arc::new(Noisy(Pipe(forth), Mutex::new(0))), back);
        let mut receiver = session(Arc::new(Pipe(tx)), rx);
        let sending = std::thread::spawn(move || sender.upload(&src, &|_, _| {}));
        receiver.download(&dst, &|_, _| {}).unwrap();
        sending.join().unwrap().unwrap();
        assert!(fs::read(&dst).unwrap() == body);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn zmodem_abort_returns_only_the_prompt() {
        let (a, mut b) = pair();
        a.send(b"data\x18K\x01more\x18\x18\x18\x18\x18\x08\x08\r\n$ ")
            .unwrap();
        assert_eq!(b.abort(), b"\x08\x08\r\n$ ");
        assert_eq!(a.take(Duration::ZERO).unwrap(), CANCEL);
        a.send(b"\x01data\x9d\xff").unwrap();
        a.send("\r\n\u{e0b0} ❯ ".as_bytes()).unwrap();
        assert_eq!(b.abort(), "\r\n\u{e0b0} ❯ ".as_bytes());
        assert_eq!(a.take(Duration::ZERO).unwrap(), CANCEL);
    }

    #[test]
    fn zmodem_sender_that_gives_up_is_not_asked_again() {
        let dir = tempfile::tempdir().unwrap();
        let (a, mut b) = pair();
        let mut raw = header(FILE, 0, true);
        packet(&mut raw, b"x\x003 0 0\0", WAIT);
        raw.extend(header(DATA, 0, true));
        raw.extend(b"ab");
        raw.extend(CANCEL);
        a.send(&raw).unwrap();
        assert!(b.download(&dir.path().join("x"), &|_, _| {}).is_err());
        assert!(!b.damaged);
        let mut said = Vec::new();
        while let Some(bytes) = a.take(Duration::ZERO) {
            said.extend(bytes);
        }
        let asked = header(POSITION, 0, false);
        assert_eq!(said.windows(asked.len()).filter(|w| *w == asked).count(), 1);
    }

    #[test]
    fn zmodem_upload_accepts_repeated_ready() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test");
        fs::write(&path, b"test").unwrap();
        let (a, mut b) = pair();
        for kind in [READY, READY, POSITION, READY, FIN] {
            a.control(kind, 0).unwrap();
        }
        b.upload(&path, &|_, _| {}).unwrap();
    }

    #[test]
    fn zmodem_bad_finish_never_publishes() {
        let dir = tempfile::tempdir().unwrap();
        let (a, mut b) = pair();
        a.send(&small_file(ACK)).unwrap();
        let chosen = dir.path().join("chosen");
        assert_eq!(b.download(&chosen, &|_, _| {}).unwrap_err(), BAD);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    /// "abc" as a sender's whole session, ended by a header of kind `last`.
    fn small_file(last: u8) -> Vec<u8> {
        let mut raw = header(FILE, 0, true);
        packet(&mut raw, b"x\x003 0 0\0", WAIT);
        raw.extend(header(DATA, 0, true));
        packet(&mut raw, b"abc", END);
        raw.extend(header(EOF, 3, false));
        raw.extend(header(last, 0, false));
        raw
    }

    #[test]
    fn zmodem_download_is_kept_when_sz_drops_its_goodbye() {
        for (sent, shown) in [
            ("OO# ", "# "),
            ("# ", "# "),
            ("Office$ ", "Office$ "),
            ("", ""),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let (a, mut b) = pair();
            a.send(&small_file(FIN)).unwrap();
            a.send(sent.as_bytes()).unwrap();
            let chosen = dir.path().join("chosen");
            b.download(&chosen, &|_, _| {}).unwrap();
            assert_eq!(fs::read(&chosen).unwrap(), b"abc");
            assert!(b.finished);
            assert_eq!(b.bytes.collect::<Vec<_>>(), shown.as_bytes());
        }
    }
    #[test]
    fn zmodem_cancel_stops_io() {
        let (mut a, _) = pair();
        a.stopped.store(true, Ordering::Release);
        assert!(a.send(b"x").is_err());
        assert!(a.read_header().is_err());
    }
}
