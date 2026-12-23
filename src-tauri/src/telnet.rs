//! Pure Rust async Telnet client (RFC 854, RFC 1073 NAWS, RFC 1091 TTYPE).
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};
use tokio::sync::{mpsc, watch};

use crate::net::CONNECT_TIMEOUT;
use crate::term::{self, TermHandle, Terminals};
use crate::types::CmdResult;

const WRITE_QUEUE_CAP: usize = 1024;
const CTRL_QUEUE_CAP: usize = 256;
/// After a failed write the rest of the output is still read, until the server is silent for this long.
const DRAIN_IDLE: Duration = Duration::from_secs(2);
const READ_BUF_SIZE: usize = 64 * 1024;
const MAX_SUBNEG_LEN: usize = 4096;

const IAC: u8 = 255;
const DONT: u8 = 254;
const DO: u8 = 253;
const WONT: u8 = 252;
const WILL: u8 = 251;
const SB: u8 = 250;
const SE: u8 = 240;

const OPT_ECHO: u8 = 1;
const OPT_SGA: u8 = 3;
const OPT_TTYPE: u8 = 24;
const OPT_NAWS: u8 = 31;
const BINARY: u8 = 0;
const COM_PORT: u8 = 44;
const OPT_NEW_ENVIRON: u8 = 39;

#[derive(serde::Serialize, serde::Deserialize, Default, Debug, Clone)]
#[serde(default)]
pub struct TelnetOptions {
    pub ttype: String,
    pub user: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rfc2217: Option<crate::profiles::SerialProfileConfig>,
}

impl TelnetOptions {
    pub(crate) fn validate(&self) -> CmdResult<()> {
        if let Some(c) = self.rfc2217
            && (c.baud == 0 || !(5..=8).contains(&c.data_bits) || !matches!(c.stop_bits, 1 | 2))
        {
            return Err("err.serial.invalidSettings".into());
        }
        if self.ttype.len() > 40 || !self.ttype.bytes().all(|b| b.is_ascii_graphic()) {
            return Err("err.profile.telnetType".into());
        }
        if self.user.len() > 64 || self.user.chars().any(char::is_control) {
            return Err("err.profile.username".into());
        }
        Ok(())
    }
}

#[derive(serde::Deserialize)]
pub struct TelnetScreen {
    pub cols: u16,
    pub rows: u16,
    pub options: Option<TelnetOptions>,
}

const TTYPE_IS: u8 = 0;
const TTYPE_SEND: u8 = 1;
const TERM_TYPE: &[u8] = b"xterm-256color";

/// Encodes user data for the NVT wire (RFC 854): every `0xFF` (IAC) byte becomes `0xFF 0xFF` and a CR not followed
/// by LF becomes CR NUL (Enter sends a bare CR; servers may otherwise treat the next byte as part of the line end).
fn escape_iac(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len());
    for (i, &b) in data.iter().enumerate() {
        out.push(b);
        if b == IAC {
            out.push(IAC);
        } else if b == b'\r' && data.get(i + 1) != Some(&b'\n') {
            out.push(0);
        }
    }
    out
}

/// Builds the RFC 1073 NAWS subnegotiation packet; escapes `0xFF` values in the size bytes.
fn encode_naws(cols: u16, rows: u16) -> Vec<u8> {
    let mut out = Vec::with_capacity(13);
    out.push(IAC);
    out.push(SB);
    out.push(OPT_NAWS);
    for b in cols.to_be_bytes().into_iter().chain(rows.to_be_bytes()) {
        out.push(b);
        if b == IAC {
            out.push(IAC);
        }
    }
    out.push(IAC);
    out.push(SE);
    out
}

#[derive(Debug, PartialEq, Eq)]
enum ParseState {
    Data,
    Iac,
    Do,
    Dont,
    Will,
    Wont,
    Subneg,
    SubnegIac,
}

fn binary_bytes(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len());
    for &b in bytes {
        out.push(b);
        if b == IAC {
            out.push(IAC);
        }
    }
    out
}

fn com_command(command: u8, value: &[u8]) -> Vec<u8> {
    let mut out = vec![IAC, SB, COM_PORT, command];
    out.extend(binary_bytes(value));
    out.extend([IAC, SE]);
    out
}

fn com_settings(c: crate::profiles::SerialProfileConfig) -> [Vec<u8>; 5] {
    use crate::serial::{FlowControl, Parity};
    let parity = match c.parity {
        Parity::None => 1,
        Parity::Odd => 2,
        Parity::Even => 3,
        Parity::Mark => 4,
        Parity::Space => 5,
    };
    let flow = match c.flow_control {
        FlowControl::None => 1,
        FlowControl::Software => 2,
        FlowControl::Hardware => 3,
    };
    [
        c.baud.to_be_bytes().to_vec(),
        vec![c.data_bits],
        vec![parity],
        vec![c.stop_bits],
        vec![flow],
    ]
}

/// Whether a NEW-ENVIRON SEND (RFC 1572) wants USER: it lists nothing, VAR without a name (all of them) or VAR USER.
/// VAR (0) and USERVAR (3) start a name, ESC (2) makes the next byte part of it.
fn asks_for_user(request: &[u8]) -> bool {
    request.is_empty()
        || request.iter().enumerate().any(|(i, &b)| {
            let name = request[i + 1..].split(|&b| b == 0 || b == 3).next();
            b == 0 && (i == 0 || request[i - 1] != 2) && matches!(name, Some(b"" | b"USER"))
        })
}

struct TelnetParser {
    com_enabled: bool,
    binary_in: bool,
    binary_out: bool,
    rejected: bool,
    confirmed: u8,
    state: ParseState,
    /// The last data byte was a CR
    after_cr: bool,
    subneg: Vec<u8>,
    size: Arc<Mutex<(u16, u16)>>,
    naws_enabled: Arc<AtomicBool>,
    echo_remote: bool,
    /// Told when the server starts or stops echoing
    on_echo: Box<dyn FnMut(bool) + Send>,
    sga_remote: bool,
    sga_local: bool,
    ttype_local: bool,
    env_local: bool,
    options: TelnetOptions,
}

impl TelnetParser {
    fn new(size: Arc<Mutex<(u16, u16)>>, naws_enabled: Arc<AtomicBool>) -> Self {
        Self {
            com_enabled: false,
            binary_in: false,
            binary_out: false,
            rejected: false,
            confirmed: 0,
            state: ParseState::Data,
            after_cr: false,
            subneg: Vec::new(),
            size,
            naws_enabled,
            echo_remote: false,
            on_echo: Box::new(|_| {}),
            sga_remote: false,
            sga_local: false,
            ttype_local: false,
            env_local: false,
            options: TelnetOptions::default(),
        }
    }

    fn feed(&mut self, input: &[u8], out_data: &mut Vec<u8>, out_reply: &mut Vec<u8>) {
        for &b in input {
            // A command other than SE ends an unfinished subnegotiation, which is dropped
            if self.state == ParseState::SubnegIac && !matches!(b, IAC | SE) {
                self.state = ParseState::Iac;
            }
            match self.state {
                ParseState::Data => {
                    if b == IAC {
                        self.state = ParseState::Iac;
                        continue;
                    }
                    // RFC 854: a CR that no LF follows comes as CR NUL. In binary mode a NUL is data.
                    if b != 0 || !self.after_cr || self.binary_in {
                        out_data.push(b);
                    }
                    self.after_cr = b == b'\r';
                }
                ParseState::Iac => match b {
                    IAC => {
                        out_data.push(IAC);
                        self.state = ParseState::Data;
                    }
                    DO => self.state = ParseState::Do,
                    DONT => self.state = ParseState::Dont,
                    WILL => self.state = ParseState::Will,
                    WONT => self.state = ParseState::Wont,
                    SB => {
                        self.subneg.clear();
                        self.state = ParseState::Subneg;
                    }
                    _ => {
                        // 2-byte IAC commands (NOP, GA, AYT, BRK, etc.) are ignored.
                        self.state = ParseState::Data;
                    }
                },
                ParseState::Do => {
                    self.state = ParseState::Data;
                    match b {
                        BINARY if self.options.rfc2217.is_some() => self.binary_out = true,
                        COM_PORT if self.options.rfc2217.is_some() => {
                            if !self.com_enabled {
                                self.com_enabled = true;
                                for (index, value) in com_settings(self.options.rfc2217.unwrap())
                                    .iter()
                                    .enumerate()
                                {
                                    out_reply.extend(com_command(index as u8 + 1, value));
                                }
                            }
                        }
                        OPT_NAWS => {
                            if !self.naws_enabled.swap(true, Ordering::AcqRel) {
                                let (cols, rows) = *self.size.lock().unwrap();
                                out_reply.extend_from_slice(&[IAC, WILL, OPT_NAWS]);
                                out_reply.extend_from_slice(&encode_naws(cols, rows));
                            }
                        }
                        OPT_TTYPE => {
                            if !self.ttype_local {
                                self.ttype_local = true;
                                out_reply.extend_from_slice(&[IAC, WILL, OPT_TTYPE]);
                            }
                        }
                        OPT_NEW_ENVIRON if !self.options.user.is_empty() => {
                            if !self.env_local {
                                self.env_local = true;
                                out_reply.extend_from_slice(&[IAC, WILL, OPT_NEW_ENVIRON]);
                            }
                        }
                        OPT_SGA => {
                            if !self.sga_local {
                                self.sga_local = true;
                                out_reply.extend_from_slice(&[IAC, WILL, OPT_SGA]);
                            }
                        }
                        opt => {
                            out_reply.extend_from_slice(&[IAC, WONT, opt]);
                        }
                    }
                }
                ParseState::Dont => {
                    self.state = ParseState::Data;
                    match b {
                        BINARY | COM_PORT if self.options.rfc2217.is_some() => self.rejected = true,
                        OPT_NAWS => {
                            if self.naws_enabled.swap(false, Ordering::AcqRel) {
                                out_reply.extend_from_slice(&[IAC, WONT, OPT_NAWS]);
                            }
                        }
                        OPT_TTYPE => {
                            if self.ttype_local {
                                self.ttype_local = false;
                                out_reply.extend_from_slice(&[IAC, WONT, OPT_TTYPE]);
                            }
                        }
                        OPT_NEW_ENVIRON if self.env_local => {
                            self.env_local = false;
                            out_reply.extend_from_slice(&[IAC, WONT, OPT_NEW_ENVIRON]);
                        }
                        OPT_SGA if self.sga_local => {
                            self.sga_local = false;
                            out_reply.extend_from_slice(&[IAC, WONT, OPT_SGA]);
                        }
                        _ => {}
                    }
                }
                ParseState::Will => {
                    self.state = ParseState::Data;
                    match b {
                        BINARY if self.options.rfc2217.is_some() => self.binary_in = true,
                        OPT_ECHO => {
                            if !self.echo_remote {
                                self.echo_remote = true;
                                (self.on_echo)(true);
                                out_reply.extend_from_slice(&[IAC, DO, OPT_ECHO]);
                            }
                        }
                        OPT_SGA => {
                            if !self.sga_remote {
                                self.sga_remote = true;
                                out_reply.extend_from_slice(&[IAC, DO, OPT_SGA]);
                            }
                        }
                        opt => {
                            out_reply.extend_from_slice(&[IAC, DONT, opt]);
                        }
                    }
                }
                ParseState::Wont => {
                    self.state = ParseState::Data;
                    match b {
                        BINARY if self.options.rfc2217.is_some() => self.rejected = true,
                        OPT_ECHO => {
                            if self.echo_remote {
                                self.echo_remote = false;
                                (self.on_echo)(false);
                                out_reply.extend_from_slice(&[IAC, DONT, OPT_ECHO]);
                            }
                        }
                        OPT_SGA if self.sga_remote => {
                            self.sga_remote = false;
                            out_reply.extend_from_slice(&[IAC, DONT, OPT_SGA]);
                        }
                        _ => {}
                    }
                }
                ParseState::Subneg => {
                    if b == IAC {
                        self.state = ParseState::SubnegIac;
                    } else if self.subneg.len() < MAX_SUBNEG_LEN {
                        self.subneg.push(b);
                    }
                }
                ParseState::SubnegIac => match b {
                    IAC => {
                        if self.subneg.len() < MAX_SUBNEG_LEN {
                            self.subneg.push(IAC);
                        }
                        self.state = ParseState::Subneg;
                    }
                    // SE
                    _ => {
                        self.handle_subneg(out_reply);
                        self.subneg.clear();
                        self.state = ParseState::Data;
                    }
                },
            }
        }
    }

    fn handle_subneg(&mut self, out_reply: &mut Vec<u8>) {
        if self.com_enabled
            && self.confirmed != 31
            && let [COM_PORT, command @ 101..=105, value @ ..] = self.subneg.as_slice()
            && let Some(config) = self.options.rfc2217
        {
            let index = (*command - 101) as usize;
            // RFC 2217: the server answers with the value it applied. A port rounds an unsupported baud
            // rate to the nearest one it has, which is fine; a different data size, parity, stop bits
            // or flow control means the setting was refused.
            let applied = if index == 0 {
                value.len() == 4 && value != [0; 4]
            } else {
                com_settings(config)[index] == value
            };
            if !applied {
                self.rejected = true;
            } else {
                self.confirmed |= 1 << index;
            }
        }
        if self.subneg.as_slice() == [OPT_TTYPE, TTYPE_SEND] {
            out_reply.extend_from_slice(&[IAC, SB, OPT_TTYPE, TTYPE_IS]);
            let ttype = self.options.ttype.as_bytes();
            out_reply.extend_from_slice(if ttype.is_empty() { TERM_TYPE } else { ttype });
            out_reply.extend_from_slice(&[IAC, SE]);
        } else if self.env_local
            && let Some(request) = self.subneg.strip_prefix(&[OPT_NEW_ENVIRON, 1])
        {
            out_reply.extend_from_slice(&[IAC, SB, OPT_NEW_ENVIRON, 0]);
            if asks_for_user(request) {
                out_reply.extend_from_slice(b"\0USER\x01");
                out_reply.extend_from_slice(self.options.user.as_bytes());
            }
            out_reply.extend_from_slice(&[IAC, SE]);
        }
    }
}

struct TelnetTerm {
    rfc2217: bool,
    data_tx: mpsc::Sender<Vec<u8>>,
    resize_tx: watch::Sender<Option<(u16, u16)>>,
    close_tx: watch::Sender<bool>,
    size: Arc<Mutex<(u16, u16)>>,
    naws_enabled: Arc<AtomicBool>,
}

impl TelnetTerm {
    fn send(&self, bytes: Vec<u8>) -> CmdResult<()> {
        if *self.close_tx.borrow() {
            return Err("err.term.closed".into());
        }
        if bytes.is_empty() {
            return Ok(());
        }
        self.data_tx.try_send(bytes).map_err(|err| match err {
            mpsc::error::TrySendError::Full(_) => "err.term.busy".to_string(),
            mpsc::error::TrySendError::Closed(_) => "err.term.closed".to_string(),
        })
    }
}

impl TermHandle for TelnetTerm {
    fn control(&self, control: crate::term::TermControl) -> CmdResult<()> {
        use crate::term::TermControl;
        if self.rfc2217 {
            match control {
                TermControl::Dtr(on) => {
                    return self.send(com_command(5, &[if on { 8 } else { 9 }]));
                }
                TermControl::Rts(on) => {
                    return self.send(com_command(5, &[if on { 11 } else { 12 }]));
                }
                TermControl::Break => {
                    self.send(com_command(5, &[5]))?;
                    std::thread::sleep(Duration::from_millis(250));
                    return self.send(com_command(5, &[6]));
                }
                _ => {}
            }
        }
        let command = match control {
            TermControl::Break => 243,
            TermControl::Ip => 244,
            TermControl::Ayt => 246,
            _ => return Err("err.serial.invalidSettings".into()),
        };
        self.send(vec![IAC, command])
    }

    fn write(&self, data: &[u8]) -> CmdResult<()> {
        self.send(if self.rfc2217 {
            binary_bytes(data)
        } else {
            escape_iac(data)
        })
    }

    fn resize(&self, cols: u16, rows: u16) -> CmdResult<()> {
        if *self.close_tx.borrow() || self.data_tx.is_closed() {
            return Err("err.term.closed".to_string());
        }
        {
            let mut guard = self.size.lock().map_err(|_| "err.term.lock".to_string())?;
            *guard = (cols, rows);
        }
        if self.naws_enabled.load(Ordering::Acquire) {
            let _ = self.resize_tx.send(Some((cols, rows)));
        }
        Ok(())
    }

    fn close(&self) {
        let _ = self.close_tx.send(true);
    }
}

async fn write_or_close(
    writer: &mut OwnedWriteHalf,
    bytes: &[u8],
    close_rx: &mut watch::Receiver<bool>,
) -> bool {
    tokio::select! {
        biased;
        _ = close_rx.wait_for(|c| *c) => false,
        res = writer.write_all(bytes) => res.is_ok(),
    }
}

/// Ends the session when it is closed or its handle is gone. After a failed write only the writer ends: the server's
/// last output may still be unread.
async fn telnet_writer(
    mut writer: OwnedWriteHalf,
    mut data_rx: mpsc::Receiver<Vec<u8>>,
    mut ctrl_rx: mpsc::Receiver<Vec<u8>>,
    mut resize_rx: watch::Receiver<Option<(u16, u16)>>,
    close_tx: watch::Sender<bool>,
    mut close_rx: watch::Receiver<bool>,
) {
    loop {
        if *close_rx.borrow() {
            break;
        }
        tokio::select! {
            biased;
            res = close_rx.changed() => {
                if res.is_err() || *close_rx.borrow() {
                    break;
                }
            }
            Some(reply) = ctrl_rx.recv() => {
                if !write_or_close(&mut writer, &reply, &mut close_rx).await {
                    return;
                }
            }
            res = resize_rx.changed() => {
                // The handle (resize sender) is gone: the terminal no longer exists. Without this the
                // always-ready Err would spin the loop, since this task keeps its own close_tx alive.
                if res.is_err() {
                    break;
                }
                let dims = *resize_rx.borrow_and_update();
                if let Some((cols, rows)) = dims {
                    let pkt = encode_naws(cols, rows);
                    if !write_or_close(&mut writer, &pkt, &mut close_rx).await {
                        return;
                    }
                }
            }
            maybe = data_rx.recv() => {
                let Some(d) = maybe else {
                    break;
                };
                if !write_or_close(&mut writer, &d, &mut close_rx).await {
                    return;
                }
            }
        }
    }
    let _ = writer.shutdown().await;
    let _ = close_tx.send(true);
}

/// `read` that waits only once the socket is empty. A read ends early at urgent data (Telnet Synch); tokio's own `read`
/// takes that for an empty socket, and what follows would show only with the server's next output.
async fn read_some(reader: &OwnedReadHalf, buf: &mut [u8]) -> std::io::Result<usize> {
    loop {
        // `readable` and `try_read` take nothing from the task's budget: a flood would keep the thread
        tokio::task::consume_budget().await;
        reader.readable().await?;
        match reader.try_read(buf) {
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
            result => return result,
        }
    }
}

async fn telnet_reader<F, S>(
    reader: OwnedReadHalf,
    mut parser: TelnetParser,
    ctrl_tx: mpsc::Sender<Vec<u8>>,
    close_tx: watch::Sender<bool>,
    mut close_rx: watch::Receiver<bool>,
    mut on_chunk: F,
    on_finished: impl FnOnce(Option<String>),
) where
    F: FnMut(Vec<u8>) -> S,
    S: Future<Output = bool>,
{
    let mut buf = vec![0u8; READ_BUF_SIZE];
    let mut clean = Vec::new();
    let mut reply = Vec::new();
    let mut reason = None;
    let mut turn = 0;

    loop {
        if *close_rx.borrow() {
            break;
        }
        tokio::select! {
            biased;
            res = close_rx.changed() => {
                if res.is_err() || *close_rx.borrow() {
                    break;
                }
            }
            res = read_some(&reader, &mut buf) => match res {
                Ok(0) => break,
                Err(e) => {
                    reason = Some(e.to_string());
                    break;
                }
                Ok(n) => {
                    clean.clear();
                    reply.clear();
                    parser.feed(&buf[..n], &mut clean, &mut reply);
                    if parser.rejected { break; }
                    if !reply.is_empty() {
                        let bytes = std::mem::take(&mut reply);
                        tokio::select! {
                            biased;
                            _ = close_rx.wait_for(|c| *c) => break,
                            // Fails after a failed write: the reply is dropped, the text still counts.
                            _ = ctrl_tx.send(bytes) => {}
                        }
                    }
                    if !clean.is_empty() {
                        let chunk = std::mem::take(&mut clean);
                        if !on_chunk(chunk).await {
                            break;
                        }
                    }
                    // The budget alone allows 128 reads, which is 8 MiB
                    turn += n;
                    if turn >= READ_BUF_SIZE {
                        turn = 0;
                        tokio::task::yield_now().await;
                    }
                }
            },
            // The writer is gone. Normally the read side reports the end too; this bounds the wait if it does not.
            _ = async {
                ctrl_tx.closed().await;
                tokio::time::sleep(DRAIN_IDLE).await;
            } => break,
        }
    }
    let _ = close_tx.send(true);
    on_finished(reason);
}

struct SessionParts {
    read_half: OwnedReadHalf,
    write_half: OwnedWriteHalf,
    data_rx: mpsc::Receiver<Vec<u8>>,
    ctrl_tx: mpsc::Sender<Vec<u8>>,
    ctrl_rx: mpsc::Receiver<Vec<u8>>,
    resize_rx: watch::Receiver<Option<(u16, u16)>>,
    close_tx: watch::Sender<bool>,
    close_rx: watch::Receiver<bool>,
    parser: TelnetParser,
}

impl SessionParts {
    async fn negotiate_serial(&mut self) -> CmdResult<Vec<u8>> {
        let error = "err.serial.rfc2217";
        self.write_half
            .write_all(&[IAC, WILL, BINARY, IAC, DO, BINARY, IAC, WILL, COM_PORT])
            .await
            .map_err(|_| error)?;
        let mut early = Vec::new();
        let mut buf = [0; 4096];
        loop {
            let n = read_some(&self.read_half, &mut buf)
                .await
                .map_err(|_| error)?;
            if n == 0 {
                return Err(error.into());
            }
            let mut reply = Vec::new();
            self.parser.feed(&buf[..n], &mut early, &mut reply);
            if self.parser.rejected || early.len() > 65536 {
                return Err(error.into());
            }
            if !reply.is_empty() {
                self.write_half.write_all(&reply).await.map_err(|_| error)?;
            }
            if self.parser.binary_in && self.parser.binary_out && self.parser.confirmed == 31 {
                return Ok(early);
            }
        }
    }

    fn spawn<F, S>(self, on_chunk: F, on_finished: impl FnOnce(Option<String>) + Send + 'static)
    where
        F: FnMut(Vec<u8>) -> S + Send + 'static,
        S: Future<Output = bool> + Send + 'static,
    {
        tokio::spawn(telnet_writer(
            self.write_half,
            self.data_rx,
            self.ctrl_rx,
            self.resize_rx,
            self.close_tx.clone(),
            self.close_rx.clone(),
        ));
        tokio::spawn(telnet_reader(
            self.read_half,
            self.parser,
            self.ctrl_tx,
            self.close_tx,
            self.close_rx,
            on_chunk,
            on_finished,
        ));
    }
}

fn prepare_session(stream: TcpStream, cols: u16, rows: u16) -> (Arc<TelnetTerm>, SessionParts) {
    let (read_half, write_half) = stream.into_split();
    let (data_tx, data_rx) = mpsc::channel(WRITE_QUEUE_CAP);
    let (ctrl_tx, ctrl_rx) = mpsc::channel(CTRL_QUEUE_CAP);
    let (resize_tx, resize_rx) = watch::channel(None);
    let (close_tx, close_rx) = watch::channel(false);

    let size = Arc::new(Mutex::new((cols, rows)));
    let naws_enabled = Arc::new(AtomicBool::new(false));
    let parser = TelnetParser::new(size.clone(), naws_enabled.clone());

    let handle = Arc::new(TelnetTerm {
        rfc2217: false,
        data_tx,
        resize_tx,
        close_tx: close_tx.clone(),
        size,
        naws_enabled,
    });
    let parts = SessionParts {
        read_half,
        write_half,
        data_rx,
        ctrl_tx,
        ctrl_rx,
        resize_rx,
        close_tx,
        close_rx,
        parser,
    };
    (handle, parts)
}

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct TermEcho<'a> {
    term_id: &'a str,
    remote: bool,
}

fn validate_open_args(host: &str, port: u16) -> CmdResult<()> {
    if !crate::ssh::valid_host(host) {
        return Err("err.ssh.invalidHost".to_string());
    }
    if port == 0 {
        return Err("err.common.port".to_string());
    }
    Ok(())
}

#[tauri::command]
pub async fn telnet_open<R: Runtime>(
    app: AppHandle<R>,
    host: String,
    port: u16,
    screen: TelnetScreen,
    on_data: Channel,
    log: Option<crate::session_log::AutoLog>,
) -> CmdResult<String> {
    validate_open_args(&host, port)?;
    let options = screen.options.unwrap_or_default();
    options.validate()?;

    let stream = tokio::time::timeout(CONNECT_TIMEOUT, crate::net::connect(&host, port))
        .await
        .map_err(|_| "err.ssh.timeout".to_string())?
        .map_err(|e| crate::err!("err.ssh.connect", error = e))?;
    let _ = stream.set_nodelay(true);
    // Keeps the DM of a Synch, sent as urgent data, in its place after the IAC
    let _ = socket2::SockRef::from(&stream).set_out_of_band_inline(true);

    let id = Terminals::new_id();
    let (mut handle, mut parts) = prepare_session(stream, screen.cols, screen.rows);
    parts.parser.options = options;
    let mut early = Vec::new();
    if parts.parser.options.rfc2217.is_some() {
        early = tokio::time::timeout(CONNECT_TIMEOUT, parts.negotiate_serial())
            .await
            .map_err(|_| "err.serial.rfc2217")??;
        Arc::get_mut(&mut handle).expect("sole owner").rfc2217 = true;
    } else {
        // Not for RFC 2217: its servers offer ECHO whether or not the device behind the port echoes.
        let (app, id) = (app.clone(), id.clone());
        parts.parser.on_echo = Box::new(move |remote| {
            let _ = app.emit(
                "term-echo",
                TermEcho {
                    term_id: &id,
                    remote,
                },
            );
        });
    }
    // After the negotiation: a refused session leaves no empty log
    let log = crate::session_log::open_auto(&app, log).await?;
    app.state::<Terminals>().insert(id.clone(), handle);
    if let Some(log) = log {
        log.start(id.clone());
    }

    let flow = app.state::<Terminals>().flow(&id);
    let out = app.state::<Terminals>().output(&id, on_data);
    if !early.is_empty() {
        crate::session_log::tee(&id, &early);
        flow.sent(early.len());
        out.send(early);
    }
    let term_id = id.clone();
    let finish_id = id.clone();
    // If xterm falls behind, the queue fills and the reader waits: the socket buffers fill and the host slows down.
    let (chunk_tx, mut chunk_rx) = mpsc::channel::<Vec<u8>>(16);
    let (reason_tx, reason_rx) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        while let Some(mut chunk) = chunk_rx.recv().await {
            // What arrived since the last message goes with it
            while chunk.len() < term::FLUSH_MAX_BYTES
                && let Ok(more) = chunk_rx.try_recv()
            {
                chunk.extend_from_slice(&more);
            }
            flow.wait().await;
            let full = chunk.len() >= term::FLUSH_MAX_BYTES;
            flow.sent(chunk.len());
            if !out.send(chunk) {
                break;
            }
            // At most one small message per interval while streaming; a chunk after a pause goes out at once
            if !full {
                tokio::time::sleep(term::FLUSH_INTERVAL).await;
            }
        }
        drop(chunk_rx);
        term::ended(&app, &finish_id, None, reason_rx.await.ok().flatten());
    });
    parts.spawn(
        move |chunk: Vec<u8>| {
            crate::session_log::tee(&term_id, &chunk);
            let chunk_tx = chunk_tx.clone();
            async move { chunk_tx.send(chunk).await.is_ok() }
        },
        move |reason| {
            let _ = reason_tx.send(reason);
        },
    );

    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;
    use tokio::net::TcpListener;

    #[test]
    fn telnet_user_is_opt_in_and_requires_negotiation() {
        let (mut parser, _) = make_parser(80, 24);
        let request = [
            IAC,
            DO,
            OPT_NEW_ENVIRON,
            IAC,
            SB,
            OPT_NEW_ENVIRON,
            1,
            IAC,
            SE,
        ];
        let mut reply = vec![];
        parser.feed(&request, &mut vec![], &mut reply);
        assert_eq!(reply, [IAC, WONT, OPT_NEW_ENVIRON]);
        parser.options.user = "alice".into();
        parser.options.ttype = "VT100".into();
        reply.clear();
        parser.feed(&request, &mut vec![], &mut reply);
        assert_eq!(
            reply,
            b"\xff\xfb\x27\xff\xfa\x27\x00\x00USER\x01alice\xff\xf0"
        );
        reply.clear();
        parser.feed(
            &[IAC, SB, OPT_TTYPE, TTYPE_SEND, IAC, SE],
            &mut vec![],
            &mut reply,
        );
        assert_eq!(reply, b"\xff\xfa\x18\x00VT100\xff\xf0");
        parser.options.user.push('\r');
        assert!(parser.options.validate().is_err());
    }

    #[test]
    fn telnet_user_is_sent_wherever_the_request_asks_for_it() {
        for (request, sent) in [
            (&b""[..], true),
            (b"\0\x03", true),
            (b"\x03\0", true),
            (b"\0USER", true),
            (b"\x03X\0USER", true),
            // IBM i (RFC 4777), with a seed that contains an escaped VAR
            (b"\x03IBMRSEEDabc\x02\0efgh\0\x03", true),
            (b"\x03IBMRSEEDabc\x02\0", false),
            (b"\x03", false),
            (b"\0DISPLAY", false),
            (b"\x03USER", false),
        ] {
            let (mut parser, _) = make_parser(80, 24);
            parser.options.user = "alice".into();
            let mut input = vec![IAC, DO, OPT_NEW_ENVIRON, IAC, SB, OPT_NEW_ENVIRON, 1];
            input.extend(request);
            input.extend([IAC, SE]);
            let mut reply = vec![];
            parser.feed(&input, &mut vec![], &mut reply);
            let answer: &[u8] = if sent {
                b"\xff\xfb\x27\xff\xfa\x27\0\0USER\x01alice\xff\xf0"
            } else {
                b"\xff\xfb\x27\xff\xfa\x27\0\xff\xf0"
            };
            assert_eq!(reply, answer, "{request:?}");
        }
    }

    #[test]
    fn a_command_ends_an_unfinished_subnegotiation() {
        let (mut parser, _) = make_parser(80, 24);
        let (mut data, mut reply) = (vec![], vec![]);
        let input = [
            &[IAC, SB, OPT_TTYPE, 1, IAC, WILL, OPT_ECHO][..],
            b"ok",
            &[IAC, SB, 99, IAC, SB, OPT_TTYPE, TTYPE_SEND, IAC, SE],
        ]
        .concat();
        parser.feed(&input, &mut data, &mut reply);
        assert_eq!(data, b"ok");
        assert_eq!(reply, b"\xff\xfd\x01\xff\xfa\x18\0xterm-256color\xff\xf0");
    }

    #[test]
    fn the_nul_after_a_carriage_return_is_dropped() {
        let (mut parser, _) = make_parser(80, 24);
        let mut data = vec![];
        // Also when it comes with the next read, or after a command
        for part in [&b"a\r"[..], b"\0b\r\0\0\r\n\0\r", &[IAC, 241, 0]] {
            parser.feed(part, &mut data, &mut vec![]);
        }
        assert_eq!(data, b"a\rb\r\0\r\n\0\r");
        parser.binary_in = true;
        data.clear();
        parser.feed(b"\r\0", &mut data, &mut vec![]);
        assert_eq!(data, b"\r\0");
    }

    #[test]
    fn rfc2217_negotiation_and_binary_data() {
        let mut parser = TelnetParser::new(
            Arc::new(Mutex::new((80, 24))),
            Arc::new(AtomicBool::new(false)),
        );
        let config = crate::profiles::SerialProfileConfig {
            baud: 65535,
            ..Default::default()
        };
        parser.options.rfc2217 = Some(config);
        let mut reply = Vec::new();
        let mut data = Vec::new();
        parser.feed(
            &[IAC, DO, BINARY, IAC, WILL, BINARY, IAC, DO, COM_PORT],
            &mut data,
            &mut reply,
        );
        assert!(reply.starts_with(&[IAC, SB, 44, 1, 0, 0, 255, 255, 255, 255, IAC, SE]));
        for (index, value) in com_settings(config).iter().enumerate() {
            for b in com_command(101 + index as u8, value) {
                parser.feed(&[b], &mut data, &mut reply);
            }
        }
        assert_eq!(parser.confirmed, 31);
        assert!(!parser.rejected);
        parser.feed(&binary_bytes(&[13, 255, 1]), &mut data, &mut reply);
        assert_eq!(data, [13, 255, 1]);
        parser.feed(&[IAC, DONT, COM_PORT], &mut data, &mut reply);
        assert!(parser.rejected);
    }

    #[test]
    fn rfc2217_accepts_the_baud_rate_the_server_applied() {
        let config = crate::profiles::SerialProfileConfig {
            baud: 250_000,
            ..Default::default()
        };
        let negotiate = |answers: [Vec<u8>; 5]| {
            let mut parser = TelnetParser::new(
                Arc::new(Mutex::new((80, 24))),
                Arc::new(AtomicBool::new(false)),
            );
            parser.options.rfc2217 = Some(config);
            let (mut data, mut reply) = (Vec::new(), Vec::new());
            parser.feed(&[IAC, DO, COM_PORT], &mut data, &mut reply);
            for (index, value) in answers.iter().enumerate() {
                parser.feed(
                    &com_command(101 + index as u8, value),
                    &mut data,
                    &mut reply,
                );
            }
            (parser.confirmed, parser.rejected)
        };
        let mut answers = com_settings(config);
        answers[0] = 230_400u32.to_be_bytes().to_vec();
        assert_eq!(negotiate(answers), (31, false));
        for (index, bad) in [(0, vec![0; 4]), (0, vec![1]), (1, vec![7]), (4, vec![3])] {
            let mut answers = com_settings(config);
            answers[index] = bad;
            assert!(negotiate(answers).1, "{index}");
        }
    }

    #[test]
    fn rfc2217_controls_use_com_port_set_control() {
        use crate::term::TermControl;
        let (data_tx, mut rx) = mpsc::channel(8);
        let term = TelnetTerm {
            rfc2217: true,
            data_tx,
            resize_tx: watch::channel(None).0,
            close_tx: watch::channel(false).0,
            size: Arc::new(Mutex::new((80, 24))),
            naws_enabled: Arc::new(AtomicBool::new(false)),
        };
        for (control, value) in [
            (TermControl::Dtr(true), 8),
            (TermControl::Dtr(false), 9),
            (TermControl::Break, 5),
        ] {
            term.control(control).unwrap();
            assert_eq!(rx.try_recv().unwrap(), com_command(5, &[value]));
        }
        // The break is released after the pulse, through the same COM-PORT option.
        assert_eq!(rx.try_recv().unwrap(), com_command(5, &[6]));
        for (control, value) in [(TermControl::Rts(true), 11), (TermControl::Rts(false), 12)] {
            term.control(control).unwrap();
            assert_eq!(rx.try_recv().unwrap(), com_command(5, &[value]));
        }
    }

    #[test]
    fn telnet_controls_are_not_escaped() {
        use crate::term::TermControl;
        let (data_tx, mut rx) = mpsc::channel(4);
        let term = TelnetTerm {
            rfc2217: false,
            data_tx,
            resize_tx: watch::channel(None).0,
            close_tx: watch::channel(false).0,
            size: Arc::new(Mutex::new((80, 24))),
            naws_enabled: Arc::new(AtomicBool::new(false)),
        };
        for (control, code) in [
            (TermControl::Break, 243),
            (TermControl::Ip, 244),
            (TermControl::Ayt, 246),
        ] {
            term.control(control).unwrap();
            assert_eq!(rx.try_recv().unwrap(), [IAC, code]);
        }
        term.write(&[IAC]).unwrap();
        assert_eq!(rx.try_recv().unwrap(), [IAC, IAC]);
    }

    fn make_parser(cols: u16, rows: u16) -> (TelnetParser, Arc<AtomicBool>) {
        let size = Arc::new(Mutex::new((cols, rows)));
        let naws = Arc::new(AtomicBool::new(false));
        (TelnetParser::new(size, naws.clone()), naws)
    }

    #[test]
    fn random_inputs_telnet() {
        let sample = [IAC, DO, OPT_TTYPE, IAC, SB, OPT_TTYPE, TTYPE_SEND, IAC, SE];
        for input in crate::tests::random_inputs(&sample) {
            let (mut whole, _) = make_parser(80, 24);
            let (mut parts, _) = make_parser(80, 24);
            let (mut data, mut reply) = (Vec::new(), Vec::new());
            let (mut part_data, mut part_reply) = (Vec::new(), Vec::new());
            whole.feed(&input, &mut data, &mut reply);
            for byte in input.chunks(1) {
                parts.feed(byte, &mut part_data, &mut part_reply);
                assert!(parts.subneg.len() <= MAX_SUBNEG_LEN);
            }
            assert!(data.len() <= input.len());
            assert_eq!(data, part_data);
            assert_eq!(reply, part_reply);
            assert_eq!(whole.state, parts.state);
        }
    }

    #[test]
    fn random_inputs_telnet_unterminated_subnegotiation() {
        let (mut parser, _) = make_parser(80, 24);
        let (mut data, mut reply) = (Vec::new(), Vec::new());
        parser.feed(&[IAC, SB], &mut data, &mut reply);
        for input in crate::tests::random_inputs(b"terminal") {
            parser.feed(&escape_iac(&input), &mut data, &mut reply);
            assert!(parser.subneg.len() <= MAX_SUBNEG_LEN);
        }
        assert_eq!(parser.subneg.len(), MAX_SUBNEG_LEN);
        parser.feed(&[IAC, SE, b'x'], &mut data, &mut reply);
        assert!(parser.subneg.is_empty());
        assert_eq!(data, b"x");
    }

    #[test]
    fn validate_open_args_checks_host_and_port() {
        assert_eq!(
            validate_open_args("", 23).unwrap_err(),
            "err.ssh.invalidHost"
        );
        assert_eq!(
            validate_open_args("bad host", 23).unwrap_err(),
            "err.ssh.invalidHost"
        );
        assert_eq!(
            validate_open_args("127.0.0.1", 0).unwrap_err(),
            "err.common.port"
        );
        assert!(validate_open_args("127.0.0.1", 23).is_ok());
    }

    #[test]
    fn parse_plain_text_passes_through() {
        let (mut parser, _) = make_parser(80, 24);
        let mut out = Vec::new();
        let mut reply = Vec::new();
        parser.feed(b"Hello, Telnet!\r\n", &mut out, &mut reply);
        assert_eq!(out, b"Hello, Telnet!\r\n");
        assert!(reply.is_empty());
    }

    #[test]
    fn parse_iac_iac_unescapes_to_single_ff() {
        let (mut parser, _) = make_parser(80, 24);
        let mut out = Vec::new();
        let mut reply = Vec::new();
        parser.feed(&[b'A', IAC, IAC, b'B'], &mut out, &mut reply);
        assert_eq!(out, vec![b'A', 0xFF, b'B']);
        assert!(reply.is_empty());
    }

    #[test]
    fn parse_negotiations_and_subnegotiation() {
        let (mut parser, naws) = make_parser(120, 40);
        let mut out = Vec::new();
        let mut reply = Vec::new();

        // WILL ECHO -> DO ECHO
        parser.feed(&[IAC, WILL, OPT_ECHO], &mut out, &mut reply);
        assert_eq!(reply, vec![IAC, DO, OPT_ECHO]);
        reply.clear();

        // WILL SGA -> DO SGA, DO SGA -> WILL SGA
        parser.feed(
            &[IAC, WILL, OPT_SGA, IAC, DO, OPT_SGA],
            &mut out,
            &mut reply,
        );
        assert_eq!(reply, vec![IAC, DO, OPT_SGA, IAC, WILL, OPT_SGA]);
        reply.clear();

        // DO NAWS -> WILL NAWS + NAWS subnegotiation
        assert!(!naws.load(Ordering::Acquire));
        parser.feed(&[IAC, DO, OPT_NAWS], &mut out, &mut reply);
        assert!(naws.load(Ordering::Acquire));
        let mut expected = vec![IAC, WILL, OPT_NAWS];
        expected.extend_from_slice(&encode_naws(120, 40));
        assert_eq!(reply, expected);
        reply.clear();

        // DO TTYPE -> WILL TTYPE; SB TTYPE SEND IAC SE -> xterm-256color
        parser.feed(
            &[IAC, DO, OPT_TTYPE, IAC, SB, OPT_TTYPE, TTYPE_SEND, IAC, SE],
            &mut out,
            &mut reply,
        );
        let mut expected_ttype = vec![IAC, WILL, OPT_TTYPE, IAC, SB, OPT_TTYPE, TTYPE_IS];
        expected_ttype.extend_from_slice(b"xterm-256color");
        expected_ttype.extend_from_slice(&[IAC, SE]);
        assert_eq!(reply, expected_ttype);
        reply.clear();

        // Unknown options: DO -> WONT, WILL -> DONT
        parser.feed(&[IAC, DO, 99, IAC, WILL, 42], &mut out, &mut reply);
        assert_eq!(reply, vec![IAC, WONT, 99, IAC, DONT, 42]);
        reply.clear();

        // Repeated DO/WILL for already-enabled options must not emit replies (RFC 1143).
        parser.feed(
            &[
                IAC, WILL, OPT_ECHO, IAC, WILL, OPT_SGA, IAC, DO, OPT_SGA, IAC, DO, OPT_NAWS, IAC,
                DO, OPT_TTYPE,
            ],
            &mut out,
            &mut reply,
        );
        assert!(reply.is_empty());

        // DONT/WONT acknowledges disable (RFC 854/1143) and clears state so subsequent DO/WILL negotiates again.
        parser.feed(
            &[
                IAC, WONT, OPT_ECHO, IAC, DONT, OPT_NAWS, IAC, WILL, OPT_ECHO, IAC, DO, OPT_NAWS,
            ],
            &mut out,
            &mut reply,
        );
        assert!(naws.load(Ordering::Acquire));
        let mut expected_re = vec![
            IAC, DONT, OPT_ECHO, IAC, WONT, OPT_NAWS, IAC, DO, OPT_ECHO, IAC, WILL, OPT_NAWS,
        ];
        expected_re.extend_from_slice(&encode_naws(120, 40));
        assert_eq!(reply, expected_re);
        assert!(out.is_empty());
    }

    #[test]
    fn parse_split_across_chunks_byte_by_byte() {
        let mut stream = Vec::new();
        stream.extend_from_slice(b"hi");
        stream.extend_from_slice(&[IAC, WILL, OPT_ECHO]);
        stream.extend_from_slice(&[IAC, IAC]);
        stream.extend_from_slice(&[IAC, DO, OPT_NAWS]);
        stream.extend_from_slice(&[IAC, SB, OPT_TTYPE, TTYPE_SEND, IAC, SE]);
        stream.extend_from_slice(b"!");

        let (mut bulk_parser, _) = make_parser(80, 24);
        let mut bulk_out = Vec::new();
        let mut bulk_reply = Vec::new();
        bulk_parser.feed(&stream, &mut bulk_out, &mut bulk_reply);

        let (mut byte_parser, _) = make_parser(80, 24);
        let mut byte_out = Vec::new();
        let mut byte_reply = Vec::new();
        for b in &stream {
            byte_parser.feed(&[*b], &mut byte_out, &mut byte_reply);
        }

        assert_eq!(byte_out, vec![b'h', b'i', 0xFF, b'!']);
        assert_eq!(byte_out, bulk_out);
        assert_eq!(byte_reply, bulk_reply);
    }

    #[test]
    fn encode_naws_escapes_ff() {
        assert_eq!(
            encode_naws(255, 24),
            vec![IAC, SB, OPT_NAWS, 0x00, 0xFF, 0xFF, 0x00, 0x18, IAC, SE]
        );
        assert_eq!(
            encode_naws(0xFFFF, 0xFF00),
            vec![
                IAC, SB, OPT_NAWS, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x00, IAC, SE
            ]
        );
    }

    #[test]
    fn escape_iac_doubles_ff() {
        assert_eq!(
            escape_iac(&[0x41, 0xFF, 0x42, 0xFF]),
            vec![0x41, 0xFF, 0xFF, 0x42, 0xFF, 0xFF]
        );
    }

    #[test]
    fn escape_iac_sends_bare_cr_as_cr_nul() {
        assert_eq!(escape_iac(b"ls\r"), b"ls\r\0");
        assert_eq!(escape_iac(b"a\rb\r\nc"), b"a\r\0b\r\nc");
        assert_eq!(escape_iac("ı\r".as_bytes()), [0xC4, 0xB1, b'\r', 0]);
    }

    #[tokio::test]
    async fn tcp_roundtrip_with_local_listener() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (server_ready_tx, server_ready_rx) = tokio::sync::oneshot::channel::<()>();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();

            // Send initial negotiations + banner text.
            let mut init = Vec::new();
            init.extend_from_slice(&[IAC, DO, OPT_NAWS]);
            init.extend_from_slice(&[IAC, DO, OPT_TTYPE]);
            init.extend_from_slice(&[IAC, SB, OPT_TTYPE, TTYPE_SEND, IAC, SE]);
            init.extend_from_slice(&[IAC, WILL, OPT_ECHO]);
            init.extend_from_slice(b"welcome\r\n");
            sock.write_all(&init).await.unwrap();

            // Expect client's replies to the negotiations.
            let mut expected = Vec::new();
            expected.extend_from_slice(&[IAC, WILL, OPT_NAWS]);
            expected.extend_from_slice(&encode_naws(80, 24));
            expected.extend_from_slice(&[IAC, WILL, OPT_TTYPE]);
            expected.extend_from_slice(&[IAC, SB, OPT_TTYPE, TTYPE_IS]);
            expected.extend_from_slice(TERM_TYPE);
            expected.extend_from_slice(&[IAC, SE]);
            expected.extend_from_slice(&[IAC, DO, OPT_ECHO]);

            let mut got = vec![0u8; expected.len()];
            sock.read_exact(&mut got).await.unwrap();
            assert_eq!(got, expected);

            // Expect client's escaped user write + subsequent resize NAWS packet.
            let mut expected_next = vec![b'o', b'k', 0xFF, 0xFF, b'!'];
            let naws_255 = encode_naws(255, 50);
            let mut tail = vec![0u8; expected_next.len() + naws_255.len()];
            sock.read_exact(&mut tail).await.unwrap();
            // Resize and data may arrive in either order due to select! priority.
            let mut order_a = expected_next.clone();
            order_a.extend_from_slice(&naws_255);
            let mut order_b = naws_255;
            order_b.append(&mut expected_next);
            assert!(
                tail == order_a || tail == order_b,
                "unexpected tail: {tail:?}"
            );

            let _ = server_ready_tx.send(());

            // Keep socket open until client closes.
            let mut eof = [0u8; 16];
            let _ = sock.read(&mut eof).await;
        });

        let stream = TcpStream::connect(addr).await.unwrap();
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();
        let done_tx = Mutex::new(Some(done_tx));

        let (term, parts) = prepare_session(stream, 80, 24);
        parts.spawn(
            move |chunk| std::future::ready(out_tx.send(chunk).is_ok()),
            move |_| {
                if let Some(tx) = done_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
            },
        );

        let received = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(received, b"welcome\r\n");

        // Wait until NAWS has been negotiated before triggering resize.
        tokio::time::timeout(Duration::from_secs(3), async {
            while !term.naws_enabled.load(Ordering::Acquire) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();

        term.write(&[b'o', b'k', 0xFF, b'!']).unwrap();
        term.resize(255, 50).unwrap();

        tokio::time::timeout(Duration::from_secs(3), server_ready_rx)
            .await
            .unwrap()
            .unwrap();

        // Close cleanly (idempotent) and verify server + reader exit.
        term.close();
        term.close();
        tokio::time::timeout(Duration::from_secs(3), server)
            .await
            .unwrap()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(3), done_rx)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(term.write(b"after").unwrap_err(), "err.term.closed");
    }

    /// Output nobody acknowledges stops near `FLOW_HIGH` and goes on, complete and in order, once it is acknowledged.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn output_waits_for_the_webview() {
        let app = crate::term::testing::mock_app();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let data: Vec<u8> = (0..2 * 1024 * 1024u32)
            .flat_map(|i| format!("{i:07}\n").into_bytes())
            .collect();
        let sent = data.clone();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let _ = sock.write_all(&sent).await;
            // Open until the client closes
            let _ = sock.read(&mut [0u8; 16]).await;
        });
        let got = Arc::new(Mutex::new(Vec::new()));
        let sink = got.clone();
        let id = telnet_open(
            app.handle().clone(),
            "127.0.0.1".into(),
            port,
            TelnetScreen {
                cols: 80,
                rows: 24,
                options: None,
            },
            Channel::new(move |body| {
                if let tauri::ipc::InvokeResponseBody::Raw(chunk) = body {
                    sink.lock().unwrap().extend(chunk);
                }
                Ok(())
            }),
            None,
        )
        .await
        .unwrap();
        let received = async |n: usize| {
            tokio::time::timeout(Duration::from_secs(20), async {
                while got.lock().unwrap().len() < n {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .unwrap();
        };
        received(term::FLOW_HIGH).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        let unacked = got.lock().unwrap().len();
        // Checked before each chunk, and a chunk is joined from reads until it reaches `FLUSH_MAX_BYTES`
        let limit = term::FLOW_HIGH + term::FLUSH_MAX_BYTES + READ_BUF_SIZE;
        assert!(unacked <= limit, "{unacked}");

        let flow = app.state::<Terminals>().flow(&id);
        let mut acked = 0;
        while acked < data.len() {
            received(acked + 1).await;
            let n = got.lock().unwrap().len();
            flow.ack_from(0, n - acked);
            acked = n;
        }
        assert!(*got.lock().unwrap() == data);
        term::term_close(app.state(), id).unwrap();
    }

    /// Opens a session on a mock server; returns its id and what it shows.
    async fn open_on(
        app: &tauri::App<tauri::test::MockRuntime>,
        port: u16,
        options: Option<TelnetOptions>,
        log: Option<crate::session_log::AutoLog>,
    ) -> CmdResult<(String, Arc<Mutex<Vec<u8>>>)> {
        let shown = Arc::new(Mutex::new(Vec::new()));
        let sink = shown.clone();
        let id = telnet_open(
            app.handle().clone(),
            "127.0.0.1".into(),
            port,
            TelnetScreen {
                cols: 80,
                rows: 24,
                options,
            },
            Channel::new(move |body| {
                if let tauri::ipc::InvokeResponseBody::Raw(chunk) = body {
                    sink.lock().unwrap().extend(chunk);
                }
                Ok(())
            }),
            log,
        )
        .await?;
        Ok((id, shown))
    }

    #[cfg(target_os = "linux")]
    async fn shows(shown: &Mutex<Vec<u8>>, text: &[u8]) {
        let shows = async {
            while !shown.lock().unwrap().ends_with(text) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        let waited = tokio::time::timeout(Duration::from_secs(3), shows).await;
        assert!(waited.is_ok(), "{:?}", shown.lock().unwrap());
    }

    /// netkit and inetutils telnetd send IAC normally and DM as urgent data. What follows is shown at once, not with
    /// the server's next output, and the IAC does not take a byte of it.
    // Linux only: where a read stops at urgent data differs between systems.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn text_after_urgent_data_is_complete_and_not_held_back() {
        let app = crate::term::testing::mock_app();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (next_tx, mut next_rx) = mpsc::channel::<()>(1);
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            sock.set_nodelay(true).unwrap();
            for text in [&b"^C\r\n$ "[..], b"\xff\xfb\x01Password: "] {
                sock.write_all(&[IAC]).await.unwrap();
                socket2::SockRef::from(&sock)
                    .send_out_of_band(&[242])
                    .unwrap();
                sock.write_all(text).await.unwrap();
                next_rx.recv().await;
            }
            let mut reply = [0; 3];
            sock.read_exact(&mut reply).await.unwrap();
            reply
        });
        let (id, shown) = open_on(&app, port, None, None).await.unwrap();
        shows(&shown, b"^C\r\n$ ").await;
        next_tx.send(()).await.unwrap();
        shows(&shown, b"^C\r\n$ Password: ").await;
        next_tx.send(()).await.unwrap();
        assert_eq!(server.await.unwrap(), [IAC, DO, OPT_ECHO]);
        term::term_close(app.state(), id).unwrap();
    }

    /// A flood that shows next to nothing gives the turn back after a bounded number of bytes, and closing ends it at
    /// once. Counted in bytes, not time: a slow machine changes nothing.
    #[tokio::test]
    async fn a_silent_flood_does_not_starve_other_tasks() {
        const BLOCK: usize = 4096;
        const CLOSE_AT: usize = 4 * 1024 * 1024 / BLOCK;
        for (head, fill, tail) in [
            (&[IAC, SB, 24][..], *b"zz", &[IAC, SE, b'x'][..]),
            (b"", [IAC, 241], b"x"),
        ] {
            // The `x` is shown and counts the block
            let mut block = head.to_vec();
            block.extend(fill.repeat((BLOCK - head.len() - tail.len()) / 2));
            block.extend(tail);
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            // Its own thread: the session's thread must cope alone. The end is for a reader that never gives way.
            let server = std::thread::spawn(move || {
                use std::io::Write;
                let (mut sock, _) = listener.accept().unwrap();
                let flood = block.repeat(64);
                (0..128).all(|_| sock.write_all(&flood).is_ok())
            });
            let stream = TcpStream::connect(address).await.unwrap();
            let (term, parts) = prepare_session(stream, 80, 24);
            let blocks = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let (count, (done_tx, mut done)) = (blocks.clone(), tokio::sync::oneshot::channel());
            parts.spawn(
                move |chunk| {
                    count.fetch_add(chunk.len(), Ordering::Relaxed);
                    std::future::ready(true)
                },
                |_| _ = done_tx.send(()),
            );

            let other = tokio::spawn(async move {
                let (mut seen, mut longest, mut closed_at) = (0, 0, None);
                while done.try_recv().is_err() {
                    let now = blocks.load(Ordering::Relaxed);
                    longest = longest.max(now - seen);
                    seen = now;
                    if seen >= CLOSE_AT && closed_at.is_none() {
                        term.close();
                        closed_at = Some(seen);
                    }
                    tokio::task::yield_now().await;
                }
                let end = blocks.load(Ordering::Relaxed);
                (longest.max(end - seen), closed_at, end)
            });
            // The time limits are only against a hang
            let (longest, closed_at, end) = tokio::time::timeout(Duration::from_secs(60), other)
                .await
                .unwrap()
                .unwrap();
            // Less than two buffers a turn, and the reader may have two turns in a row
            assert!(longest <= 4 * READ_BUF_SIZE / BLOCK + 1, "{longest} blocks");
            assert_eq!(closed_at, Some(end), "read on after closing");
            let cut_off = async {
                while !server.is_finished() {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            };
            tokio::time::timeout(Duration::from_secs(60), cut_off)
                .await
                .unwrap();
            assert!(!server.join().unwrap(), "the server sent everything");
        }
    }

    /// Without it a flood during the RFC 2217 negotiation would hold off its time limit too.
    #[tokio::test]
    async fn reading_what_is_there_takes_from_the_budget() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let stream = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (mut server, _) = listener.accept().await.unwrap();
        server.write_all(&[0; 200]).await.unwrap();
        while stream.peek(&mut [0; 200]).await.unwrap() < 200 {
            tokio::task::yield_now().await;
        }
        let (reader, _writer) = stream.into_split();
        let mut reads = std::pin::pin!(async {
            for _ in 0..200 {
                assert_eq!(read_some(&reader, &mut [0]).await.unwrap(), 1);
            }
        });
        let gave_way =
            std::future::poll_fn(|cx| std::task::Poll::Ready(reads.as_mut().poll(cx).is_pending()));
        assert!(gave_way.await);
        reads.await;
    }

    /// The local echo of the UI pauses while the server echoes (or hides a password).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_ui_is_told_when_the_server_starts_and_stops_echoing() {
        let app = crate::term::testing::mock_app();
        let events = crate::term::testing::collect(&app, "term-echo");
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            for command in [WILL, WILL, WONT] {
                sock.write_all(&[IAC, command, OPT_ECHO]).await.unwrap();
            }
            let _ = sock.read_to_end(&mut Vec::new()).await;
        });
        let (id, _) = open_on(&app, port, None, None).await.unwrap();
        crate::term::testing::wait_until(&app, "both changes", || {
            events.lock().unwrap().len() == 2
        });
        let events = events.lock().unwrap().clone();
        crate::types::api_ts::assert_matches("TermEchoEvent", &events[0]);
        assert_eq!(
            events,
            [true, false].map(|remote| serde_json::json!({"termId": id, "remote": remote}))
        );
        term::term_close(app.state(), id).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_refused_rfc2217_session_leaves_no_log_file() {
        let app = crate::term::testing::mock_app();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            sock.write_all(&[IAC, DONT, COM_PORT]).await.unwrap();
            let _ = sock.read_to_end(&mut Vec::new()).await;
        });
        let dir = tempfile::tempdir().unwrap();
        let log = serde_json::from_value(serde_json::json!({
            "name": "sw", "dir": dir.path(), "plain": true, "timestamps": true, "utcOffsetMin": 0
        }))
        .unwrap();
        let options = TelnetOptions {
            rfc2217: Some(Default::default()),
            ..Default::default()
        };
        let err = open_on(&app, port, Some(options), Some(log))
            .await
            .unwrap_err();
        assert_eq!(err, "err.serial.rfc2217");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    /// A profile set to auto-log must not open unlogged: a bad log folder refuses the session and closes the socket.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn auto_log_failure_refuses_the_session() {
        let app = crate::term::testing::mock_app();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 16];
            // EOF once the client drops the connection
            tokio::time::timeout(Duration::from_secs(5), sock.read(&mut buf))
                .await
                .unwrap()
                .unwrap()
        });
        // A regular file where the log folder should be
        let not_dir = std::env::temp_dir().join(format!("xaxa-telnet-{}", uuid::Uuid::new_v4()));
        std::fs::write(&not_dir, "").unwrap();
        let log = serde_json::from_value(serde_json::json!({
            "name": "sw", "dir": not_dir, "plain": true, "timestamps": true, "utcOffsetMin": 0
        }))
        .unwrap();
        let err = telnet_open(
            app.handle().clone(),
            "127.0.0.1".into(),
            port,
            TelnetScreen {
                cols: 80,
                rows: 24,
                options: None,
            },
            Channel::new(|_| Ok(())),
            Some(log),
        )
        .await
        .unwrap_err();
        let _ = std::fs::remove_file(&not_dir);
        assert!(err.starts_with("err.log.autoOpen|"), "{err}");
        assert!(err.contains("xaxa-telnet-"), "{err}");
        assert_eq!(app.state::<Terminals>().count(), 0);
        assert_eq!(server.await.unwrap(), 0);
    }

    // multi_thread: before the fix the writer never yields, so a single-thread timeout could not fire.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn writer_exits_when_handle_dropped_without_close() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let stream = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (term, parts) = prepare_session(stream, 80, 24);
        let _ctrl_tx = parts.ctrl_tx; // the reader would still hold it
        let writer = tokio::spawn(telnet_writer(
            parts.write_half,
            parts.data_rx,
            parts.ctrl_rx,
            parts.resize_rx,
            parts.close_tx,
            parts.close_rx,
        ));
        drop(term);
        tokio::time::timeout(Duration::from_secs(3), writer)
            .await
            .unwrap()
            .unwrap();
    }

    /// Runs a session whose first write fails before anything was read (one thread: the writer task runs first).
    async fn output_with_dead_write_side(term: Arc<TelnetTerm>, parts: SessionParts) -> Vec<u8> {
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        term.write(b"key").unwrap();
        parts.spawn(
            move |chunk| std::future::ready(out_tx.send(chunk).is_ok()),
            move |_| done_tx.send(()).unwrap(),
        );
        tokio::time::timeout(DRAIN_IDLE + Duration::from_secs(5), done_rx)
            .await
            .expect("the session must end")
            .unwrap();
        let mut out = Vec::new();
        while let Some(chunk) = out_rx.recv().await {
            out.extend(chunk);
        }
        out
    }

    /// The option request in front of the text needs a reply, which cannot be sent either.
    const LAST_WORDS: &[u8] = b"\xff\xfd\x18Goodbye\r\n";

    // Linux only: other systems may discard what was received before a reset.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn last_output_survives_a_close_with_our_input_unread() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let stream = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (mut server, _) = listener.accept().await.unwrap();
        let (term, mut parts) = prepare_session(stream, 80, 24);
        parts.write_half.write_all(b"unread").await.unwrap();
        server.readable().await.unwrap();
        server.write_all(LAST_WORDS).await.unwrap();
        drop(server);
        while parts.write_half.write_all(b"x").await.is_ok() {
            tokio::task::yield_now().await;
        }
        assert_eq!(
            output_with_dead_write_side(term, parts).await,
            b"Goodbye\r\n"
        );
    }

    #[tokio::test]
    async fn a_dead_write_side_shows_the_rest_and_ends_an_idle_session() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let stream = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        // Stays open: only the idle time can end the session.
        let (mut server, _) = listener.accept().await.unwrap();
        let (term, mut parts) = prepare_session(stream, 80, 24);
        parts.write_half.shutdown().await.unwrap();
        server.write_all(LAST_WORDS).await.unwrap();
        parts.read_half.readable().await.unwrap();
        assert_eq!(
            output_with_dead_write_side(term, parts).await,
            b"Goodbye\r\n"
        );
    }
}
