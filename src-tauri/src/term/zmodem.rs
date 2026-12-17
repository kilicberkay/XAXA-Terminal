//! Tek dosya, ikili ZMODEM ve CRC-16. Uzak dosya adı hiçbir zaman yerel yol olarak kullanılmaz.
use super::*;
use crate::sftp::io_err;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{SyncSender, sync_channel};

const BAD: &str = "err.term.zmodem";
const ESC: u8 = 0x18;
const REQUEST: u8 = 0;
const READY: u8 = 1;
const INIT: u8 = 2;
const ACK: u8 = 3;
const FILE: u8 = 4;
const FIN: u8 = 8;
const POSITION: u8 = 9;
const DATA: u8 = 10;
const EOF: u8 = 11;
const END: u8 = b'h';
const MORE: u8 = b'i';
const QUERY: u8 = b'j';
const WAIT: u8 = b'k';

pub(super) struct Capture {
    tx: Option<SyncSender<Vec<u8>>>,
    flow: Arc<Flow>,
    stopped: Arc<AtomicBool>,
}

impl Capture {
    pub(super) fn cancel(&mut self) {
        self.stopped.store(true, Ordering::Release);
        self.tx = None;
    }

    pub(super) fn feed(&mut self, bytes: Vec<u8>) {
        self.flow
            .ack_from(self.flow.generation.load(Ordering::Acquire), bytes.len());
        if let Some(tx) = &self.tx
            && tx.try_send(bytes).is_err()
        {
            self.cancel();
        }
    }
}

struct Session {
    term: Arc<dyn TermHandle>,
    rx: Receiver<Vec<u8>>,
    bytes: std::vec::IntoIter<u8>,
    stopped: Arc<AtomicBool>,
    deadline: Instant,
}

fn crc(bytes: &[u8]) -> [u8; 2] {
    let mut sum = 0u16;
    for &b in bytes {
        sum ^= u16::from(b) << 8;
        for _ in 0..8 {
            sum = if sum & 0x8000 != 0 {
                (sum << 1) ^ 0x1021
            } else {
                sum << 1
            };
        }
    }
    sum.to_be_bytes()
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
            self.bytes = self.rx.recv_timeout(left).map_err(|_| BAD)?.into_iter();
        }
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
            _ => Err(BAD.into()),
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
                    *byte = u8::from_str_radix(std::str::from_utf8(&hex).map_err(|_| BAD)?, 16)
                        .map_err(|_| BAD)?;
                }
                if self.raw()? != 13 || !matches!(self.raw()?, 10 | 0x8a) {
                    return Err(BAD.into());
                }
            }
            _ => return Err(BAD.into()),
        }
        if raw[5..] != crc(&raw[..5]) {
            return Err(BAD.into());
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
                        return Err(BAD.into());
                    }
                    data.pop();
                    return Ok((data, end));
                }
                b'l' => data.push(127),
                b'm' => data.push(255),
                v if v & 0x60 == 0x40 => data.push(v ^ 0x40),
                _ => return Err(BAD.into()),
            }
        }
        Err(BAD.into())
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

    fn upload(&mut self, path: &Path) -> CmdResult<()> {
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
        if response != (POSITION, 0) {
            return Err(BAD.into());
        }
        let mut pos = 0;
        let mut buf = [0; 1024];
        loop {
            let len = limit.min((size - pos) as usize);
            file.read_exact(&mut buf[..len]).map_err(io_err)?;
            let mut frame = header(DATA, pos, true);
            pos += len as u32;
            packet(
                &mut frame,
                &buf[..len],
                if pos == size { END } else { WAIT },
            );
            self.send(&frame)?;
            if pos == size {
                break;
            }
            if self.read_header()? != (ACK, pos) {
                return Err(BAD.into());
            }
        }
        self.control(EOF, pos)?;
        if self.read_header()?.0 != READY {
            return Err(BAD.into());
        }
        self.control(FIN, 0)?;
        if self.read_header()?.0 != FIN {
            return Err(BAD.into());
        }
        self.send(b"OO")
    }

    fn download(&mut self, path: &Path) -> CmdResult<()> {
        if path.try_exists().map_err(io_err)? {
            return Err("err.fs.exists".into());
        }
        self.control(READY, 1024)?;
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
            loop {
                let (kind, offset) = self.read_header()?;
                if offset != pos {
                    return Err(BAD.into());
                }
                if kind == EOF && pos == size {
                    break;
                }
                if kind != DATA {
                    return Err(BAD.into());
                }
                loop {
                    let (data, end) = self.read_packet()?;
                    if data.len() > (size - pos) as usize
                        || (data.is_empty() && (end != END || pos != size))
                    {
                        return Err(BAD.into());
                    }
                    file.write_all(&data).map_err(io_err)?;
                    pos += data.len() as u32;
                    if matches!(end, WAIT | QUERY) {
                        self.control(ACK, pos)?;
                    }
                    if matches!(end, END | WAIT) {
                        break;
                    }
                }
            }
            file.sync_all().map_err(io_err)?;
            drop(file);
            self.control(READY, 1024)?;
            if self.read_header()?.0 != FIN {
                return Err(BAD.into());
            }
            self.control(FIN, 0)?;
            if [self.raw()?, self.raw()?] != *b"OO" {
                return Err(BAD.into());
            }
            if self.stopped.load(Ordering::Acquire) {
                return Err(BAD.into());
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
    let (tx, rx) = sync_channel(128);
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
            tx: Some(tx),
            flow,
            stopped: stopped.clone(),
        });
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut session = Session {
            term,
            rx,
            bytes: Vec::new().into_iter(),
            stopped,
            deadline: Instant::now(),
        };
        let result = if upload {
            session.upload(&path)
        } else {
            session.download(&path)
        };
        let mut active = out.1.lock().unwrap();
        if result.is_err() {
            let _ = session.term.write(&[ESC; 8]);
        } else {
            let channel = out.0.lock().unwrap();
            let tail: Vec<u8> = session.bytes.collect();
            for chunk in std::iter::once(tail)
                .chain(session.rx.try_iter())
                .filter(|b| !b.is_empty())
            {
                if let Some(capture) = active.as_ref() {
                    capture.flow.sent(chunk.len());
                }
                let _ = channel.send(InvokeResponseBody::Raw(chunk));
            }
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
    struct Pipe(SyncSender<Vec<u8>>);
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
        let (a, ar) = sync_channel(256);
        let (b, br) = sync_channel(256);
        let session = |tx, rx| Session {
            term: Arc::new(Pipe(tx)),
            rx,
            bytes: Vec::new().into_iter(),
            stopped: Arc::new(AtomicBool::new(false)),
            deadline: Instant::now(),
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
            let sender = std::thread::spawn(move || a.upload(&src));
            b.download(&dst).unwrap();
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
            assert_eq!(b.download(&dst).unwrap_err(), "err.fs.exists");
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
        assert_eq!(b.download(&dir.path().join("chosen")).unwrap_err(), BAD);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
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
        b.upload(&path).unwrap();
    }

    #[test]
    fn zmodem_bad_finish_never_publishes() {
        let dir = tempfile::tempdir().unwrap();
        let (a, mut b) = pair();
        let mut raw = header(FILE, 0, true);
        packet(&mut raw, b"x\x003 0 0\0", WAIT);
        raw.extend(header(DATA, 0, true));
        packet(&mut raw, b"abc", END);
        raw.extend(header(EOF, 3, false));
        raw.extend(header(FIN, 0, false));
        raw.extend(b"XX");
        a.send(&raw).unwrap();
        assert_eq!(b.download(&dir.path().join("chosen")).unwrap_err(), BAD);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }
    #[test]
    fn zmodem_cancel_stops_io() {
        let (mut a, _) = pair();
        a.stopped.store(true, Ordering::Release);
        assert!(a.send(b"x").is_err());
        assert!(a.read_header().is_err());
    }
}
