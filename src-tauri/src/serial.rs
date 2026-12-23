//! Serial port (UART / COM / ttyUSB / ttyACM) terminals (`serial2`).
use std::io::ErrorKind;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serial2::{CharSize, SerialPort, Settings, StopBits};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Runtime, State};

use crate::term::{self, TermHandle, Terminals};
use crate::types::CmdResult;

const READ_TIMEOUT: Duration = Duration::from_millis(200);
/// How long a write waits for a stalled line before it looks whether the session was closed.
const WRITE_TIMEOUT: Duration = Duration::from_millis(200);
/// Covers a just-closed session's reader and writer timeouts (see open_port_retrying) with margin.
const REOPEN_GRACE: Duration = Duration::from_secs(1);

#[tauri::command]
pub async fn serial_ports() -> CmdResult<Vec<String>> {
    tokio::task::spawn_blocking(|| {
        let ports =
            SerialPort::available_ports().map_err(|e| crate::err!("err.serial.list", error = e))?;
        let mut list: Vec<String> = ports
            .into_iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        #[cfg(target_os = "linux")]
        list.retain(|port| !unused_uart(std::path::Path::new("/sys/class/tty"), port));
        #[cfg(target_os = "linux")]
        if let Ok(entries) = std::fs::read_dir("/dev/serial/by-id") {
            for entry in entries.flatten() {
                if let Ok(target) = entry.path().canonicalize()
                    && list.iter().any(|port| std::path::Path::new(port) == target)
                {
                    list.push(entry.path().to_string_lossy().into_owned());
                }
            }
        }
        list.sort_by_cached_key(|port| port_order(port));
        list.dedup();
        Ok(list)
    })
    .await
    .map_err(|e| crate::err!("err.serial.list", error = e))?
}

/// Linux keeps numbered ttyS* devices for UARTs the machine does not have; the driver gives those type 0.
/// Ports without that information (USB adapters) are real.
#[cfg(any(target_os = "linux", test))]
fn unused_uart(sys: &std::path::Path, port: &str) -> bool {
    let name = port.trim_start_matches("/dev/");
    std::fs::read_to_string(sys.join(name).join("type")).is_ok_and(|kind| kind.trim() == "0")
}

/// COM3 before COM10
fn port_order(port: &str) -> (String, u64, String) {
    let name = port.trim_end_matches(|c: char| c.is_ascii_digit());
    let number = port[name.len()..].parse().unwrap_or(0);
    (name.into(), number, port.into())
}

/// Like LocalTerm, writes go to a separate thread over a bounded channel: commands and close
/// never wait while writing to a stuck port.
struct SerialTerm {
    control: Mutex<Option<SerialPort>>,
    write_tx: Mutex<Option<SyncSender<Vec<u8>>>>,
    closed: Arc<AtomicBool>,
}

impl TermHandle for SerialTerm {
    fn control(&self, control: term::TermControl) -> CmdResult<()> {
        use term::TermControl;
        let guard = self.control.try_lock().map_err(|_| "err.term.busy")?;
        let port = guard.as_ref().ok_or("err.term.closed")?;
        if self.closed.load(Ordering::SeqCst) {
            return Err("err.term.closed".into());
        }
        let result = match control {
            TermControl::Dtr(on) => port.set_dtr(on),
            TermControl::Rts(on) => port.set_rts(on),
            TermControl::Break => port.set_break(true).and_then(|()| {
                std::thread::sleep(Duration::from_millis(250));
                port.set_break(false)
            }),
            _ => return Err("err.serial.invalidSettings".into()),
        };
        result.map_err(|e| e.to_string())
    }

    fn write(&self, data: &[u8]) -> CmdResult<()> {
        let tx = self.write_tx.lock().map_err(|_| "err.term.lock")?;
        if self.closed.load(Ordering::SeqCst) {
            return Err("err.term.closed".into());
        }
        let Some(tx) = tx.as_ref() else {
            return Err("err.term.closed".into());
        };
        match tx.try_send(data.to_vec()) {
            Ok(()) => Ok(()),
            Err(TrySendError::Full(_)) => Err("err.term.busy".into()),
            Err(TrySendError::Disconnected(_)) => Err("err.term.closed".into()),
        }
    }

    fn resize(&self, _cols: u16, _rows: u16) -> CmdResult<()> {
        // Serial ports have no window size (PTY) concept.
        Ok(())
    }

    fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        if let Ok(mut tx) = self.write_tx.lock() {
            tx.take();
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Parity {
    None,
    Odd,
    Even,
    Mark,
    Space,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum FlowControl {
    None,
    /// XON/XOFF
    Software,
    /// RTS/CTS
    Hardware,
}

/// `serial_open` line settings; missing fields keep 8N1 without flow control.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct SerialSettings {
    pub data_bits: u8,
    pub parity: Parity,
    pub stop_bits: u8,
    pub flow_control: FlowControl,
}

impl Default for SerialSettings {
    fn default() -> Self {
        Self {
            data_bits: 8,
            parity: Parity::None,
            stop_bits: 1,
            flow_control: FlowControl::None,
        }
    }
}

/// Validated port configuration in `serial2` terms.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PortConfig {
    baud: u32,
    char_size: CharSize,
    parity: serial2::Parity,
    fixed_parity: bool,
    stop_bits: StopBits,
    flow_control: serial2::FlowControl,
}

impl PortConfig {
    fn apply(self, mut s: Settings) -> std::io::Result<Settings> {
        s.set_raw();
        s.set_baud_rate(self.baud)?;
        s.set_char_size(self.char_size);
        s.set_parity(self.parity);
        #[cfg(target_os = "linux")]
        {
            let flags = &mut s.as_termios_mut().c_cflag;
            *flags &= !libc::CMSPAR;
            if self.fixed_parity {
                *flags |= libc::CMSPAR;
            }
        }
        #[cfg(windows)]
        if self.fixed_parity {
            s.as_raw_dbc_mut().Parity = if self.parity == serial2::Parity::Odd {
                3
            } else {
                4
            };
        }
        s.set_stop_bits(self.stop_bits);
        s.set_flow_control(self.flow_control);
        #[cfg(windows)]
        {
            let flags = &mut s.as_raw_dbc_mut()._bitfield;
            *flags = windows_lines(*flags, self.flow_control == serial2::FlowControl::RtsCts);
        }
        Ok(s)
    }
}

/// The flags of a Windows DCB with DTR and RTS on while the port is open, as Unix has them: many USB boards send nothing
/// without DTR. With RTS/CTS the driver turns RTS off while its input buffer is full (serial2 has it on only while
/// sending). `fAbortOnError`, left on by another program, would end the session at the first damaged byte.
#[cfg(any(windows, test))]
fn windows_lines(flags: u32, rts_cts: bool) -> u32 {
    const DTR_CONTROL: u32 = 0b11 << 4;
    const RTS_CONTROL: u32 = 0b11 << 12;
    const ABORT_ON_ERROR: u32 = 1 << 14;
    let rts = if rts_cts { 2 } else { 1 };
    flags & !(DTR_CONTROL | RTS_CONTROL | ABORT_ON_ERROR) | 1 << 4 | rts << 12
}

fn validate_open_args(
    port: &str,
    baud: u32,
    settings: SerialSettings,
) -> CmdResult<(&str, PortConfig)> {
    let port_name = port.trim();
    if port_name.is_empty() {
        return Err("err.serial.invalidPort".into());
    }
    if baud == 0 {
        return Err("err.serial.invalidBaud".into());
    }
    let char_size = match settings.data_bits {
        5 => CharSize::Bits5,
        6 => CharSize::Bits6,
        7 => CharSize::Bits7,
        8 => CharSize::Bits8,
        _ => return Err("err.serial.invalidSettings".into()),
    };
    let stop_bits = match settings.stop_bits {
        1 => StopBits::One,
        2 => StopBits::Two,
        _ => return Err("err.serial.invalidSettings".into()),
    };
    let fixed_parity = matches!(settings.parity, Parity::Mark | Parity::Space);
    if fixed_parity && !cfg!(any(target_os = "linux", windows)) {
        return Err("err.serial.invalidSettings".into());
    }
    let parity = match settings.parity {
        Parity::None => serial2::Parity::None,
        Parity::Odd | Parity::Mark => serial2::Parity::Odd,
        Parity::Even | Parity::Space => serial2::Parity::Even,
    };
    let flow_control = match settings.flow_control {
        FlowControl::None => serial2::FlowControl::None,
        FlowControl::Software => serial2::FlowControl::XonXoff,
        FlowControl::Hardware => serial2::FlowControl::RtsCts,
    };
    let config = PortConfig {
        baud,
        char_size,
        parity,
        fixed_parity,
        stop_bits,
        flow_control,
    };
    Ok((port_name, config))
}

fn open_port(port_name: &str, config: PortConfig) -> std::io::Result<(SerialPort, SerialPort)> {
    let mut sp = SerialPort::open(port_name, |s| config.apply(s))?;
    sp.set_read_timeout(READ_TIMEOUT)?;
    sp.set_write_timeout(WRITE_TIMEOUT)?;
    let reader = sp.try_clone()?;
    set_exclusive(&sp, true);
    Ok((sp, reader))
}

/// Windows opens COM ports exclusively; elsewhere two tabs on one port would each get part of its output.
#[cfg(unix)]
fn set_exclusive(port: &SerialPort, on: bool) {
    use std::os::fd::AsRawFd;
    let request = if on { libc::TIOCEXCL } else { libc::TIOCNXCL };
    unsafe { libc::ioctl(port.as_raw_fd(), request as _) };
}

#[cfg(not(unix))]
fn set_exclusive(_: &SerialPort, _: bool) {}

/// Says what to do about the two usual reasons a port does not open.
fn open_error(e: std::io::Error) -> String {
    match e.kind() {
        ErrorKind::PermissionDenied if cfg!(target_os = "linux") => "err.serial.denied".into(),
        ErrorKind::PermissionDenied if cfg!(windows) => "err.serial.busy".into(),
        ErrorKind::ResourceBusy => "err.serial.busy".into(),
        _ => crate::err!("err.serial.open", error = e),
    }
}

/// Why an open port failed: a device that was pulled out is named, other errors keep the system's text.
fn line_error(e: std::io::Error) -> String {
    #[cfg(unix)]
    let gone = matches!(
        e.raw_os_error(),
        Some(libc::EIO | libc::ENXIO | libc::ENODEV)
    );
    // Access denied, bad command, general failure, no such device, not connected, removed
    #[cfg(windows)]
    let gone = matches!(e.raw_os_error(), Some(5 | 22 | 31 | 433 | 1167 | 1617));
    if gone {
        "err.serial.gone".into()
    } else {
        e.to_string()
    }
}

/// Ports open exclusively, and a session closed a moment ago releases the port only once its threads notice
/// (within READ_TIMEOUT and WRITE_TIMEOUT): a port in use is retried for a short while so close + reopen does not fail.
fn open_port_retrying(
    port_name: &str,
    config: PortConfig,
) -> std::io::Result<(SerialPort, SerialPort)> {
    let deadline = Instant::now() + REOPEN_GRACE;
    loop {
        match open_port(port_name, config) {
            Err(e)
                if (e.kind() == ErrorKind::ResourceBusy
                    || cfg!(windows) && e.kind() == ErrorKind::PermissionDenied)
                    && Instant::now() < deadline =>
            {
                std::thread::sleep(READ_TIMEOUT / 2);
            }
            res => return res,
        }
    }
}

/// Writes queued data until the queue closes or a write fails. A timeout (no byte accepted for WRITE_TIMEOUT,
/// e.g. a USB CDC device busy for a while) is retried instead of ending the session; `closed` is checked between tries.
/// Returns the error that ended it.
fn write_queued(
    rx: Receiver<Vec<u8>>,
    closed: &AtomicBool,
    mut write: impl FnMut(&[u8]) -> std::io::Result<usize>,
) -> Option<std::io::Error> {
    while let Ok(data) = rx.recv() {
        let mut rest = data.as_slice();
        while !rest.is_empty() {
            if closed.load(Ordering::SeqCst) {
                return None;
            }
            match write(rest) {
                Ok(n) if n > 0 => rest = &rest[n..],
                Err(e)
                    if matches!(
                        e.kind(),
                        ErrorKind::TimedOut | ErrorKind::Interrupted | ErrorKind::WouldBlock
                    ) => {}
                result => {
                    closed.store(true, Ordering::SeqCst);
                    return result.err();
                }
            }
        }
    }
    None
}

#[tauri::command]
pub async fn serial_open<R: Runtime>(
    app: AppHandle<R>,
    terms: State<'_, Terminals>,
    port: String,
    baud: u32,
    settings: SerialSettings,
    on_data: Channel<InvokeResponseBody>,
    log: Option<crate::session_log::AutoLog>,
) -> CmdResult<String> {
    let (port_name, config) = validate_open_args(&port, baud, settings)?;
    let port_name = port_name.to_string();

    // Opening can be slow with some drivers: don't block the tokio thread.
    let (writer, reader) =
        tokio::task::spawn_blocking(move || open_port_retrying(&port_name, config))
            .await
            .map_err(|e| crate::err!("err.serial.open", error = e))?
            .map_err(open_error)?;
    let log = crate::session_log::open_auto(&app, log).await?;

    let (write_tx, write_rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(1024);
    let closed = Arc::new(AtomicBool::new(false));
    let control = writer
        .try_clone()
        .map_err(|e| crate::err!("err.serial.open", error = e))?;
    let writer_closed = closed.clone();
    // Each write is what the line sends in half a WRITE_TIMEOUT (10 bits a byte), so only a stalled line times out: not
    // every Windows driver counts right what a write that timed out had already sent.
    let piece = (baud / 100).max(1) as usize;
    let writer = std::thread::spawn(move || {
        write_queued(write_rx, &writer_closed, |data| {
            writer.write(&data[..data.len().min(piece)])
        })
    });

    let id = Terminals::new_id();
    let handle = Arc::new(SerialTerm {
        control: Mutex::new(Some(control)),
        write_tx: Mutex::new(Some(write_tx)),
        closed: closed.clone(),
    });
    terms.insert(id.clone(), handle.clone());
    if let Some(log) = log {
        log.start(id.clone());
    }
    let flow = terms.flow(&id);
    let out = terms.output(&id, on_data);

    // Reads are a few bytes each on a fast line; they are merged so each one is not a separate IPC message.
    let (chunk_tx, chunk_rx) = term::output_pipe();
    let log_output = out.clone();
    let forwarder = std::thread::spawn(move || {
        chunk_rx.forward(|chunk| {
            flow.wait_blocking();
            flow.sent(chunk.len());
            out.send(chunk)
        });
    });

    let term_id = id.clone();
    std::thread::spawn(move || {
        let mut buf = vec![0u8; 4096];
        let mut reason = None;
        while !closed.load(Ordering::SeqCst) {
            match reader.read(&mut buf) {
                Ok(0) => {
                    reason = Some("err.serial.gone".to_string());
                    break;
                }
                Ok(n) => {
                    log_output.log(&term_id, &buf[..n]);
                    if !chunk_tx.push(&buf[..n]) {
                        break;
                    }
                }
                Err(e)
                    if matches!(
                        e.kind(),
                        ErrorKind::TimedOut | ErrorKind::Interrupted | ErrorKind::WouldBlock
                    ) =>
                {
                    continue;
                }
                Err(e) => {
                    reason = Some(line_error(e));
                    break;
                }
            }
        }
        handle.close();
        // Before the port is free again: the old writer must not send into the next session. Ends within WRITE_TIMEOUT.
        let write_error = writer.join().ok().flatten();
        set_exclusive(&reader, false);
        drop(reader);
        drop(chunk_tx);
        // The exit notice must follow the last output
        let _ = forwarder.join();
        let reason = reason.or_else(|| write_error.map(line_error));
        term::ended(&app, &term_id, None, reason);
    });

    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    const DEFAULTS: SerialSettings = SerialSettings {
        data_bits: 8,
        parity: Parity::None,
        stop_bits: 1,
        flow_control: FlowControl::None,
    };

    #[test]
    #[cfg(target_os = "linux")]
    fn fixed_parity_sets_and_clears_cmspar() {
        let (port, _peer) = SerialPort::pair().unwrap();
        let mut line = port.get_configuration().unwrap();
        for parity in [Parity::Mark, Parity::Space, Parity::Even] {
            let (_, config) =
                validate_open_args("/dev/test", 9600, SerialSettings { parity, ..DEFAULTS })
                    .unwrap();
            line = config.apply(line).unwrap();
            let flags = line.as_termios().c_cflag;
            assert_eq!(flags & libc::CMSPAR != 0, parity != Parity::Even);
            assert_eq!(flags & libc::PARODD != 0, parity == Parity::Mark);
        }
    }

    // macOS sets no baud rate on a pty, so there is no port to open there
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_port_opens_once_and_a_lost_device_says_why() {
        use crate::term::testing::{collect, mock_app, wait_event, wait_until};
        use std::io::Write;
        use tauri::Manager;
        let pty = portable_pty::native_pty_system()
            .openpty(portable_pty::PtySize::default())
            .unwrap();
        let path = pty.master.tty_name().unwrap();
        let path = path.to_str().unwrap().to_string();
        let mut device = pty.master.take_writer().unwrap();
        let app = mock_app();
        let exits = collect(&app, "term-exit");
        let got = Arc::new(Mutex::new((0, Vec::new())));
        let sink = got.clone();
        let on_data = Channel::new(move |body| {
            if let InvokeResponseBody::Raw(bytes) = body {
                let mut got = sink.lock().unwrap();
                got.0 += 1;
                got.1.extend(bytes);
            }
            Ok(())
        });
        let open = |on_data| {
            let handle = app.handle().clone();
            serial_open(
                handle,
                app.state(),
                path.clone(),
                115_200,
                DEFAULTS,
                on_data,
                None,
            )
        };
        let id = open(on_data).await.unwrap();
        // Root may open an exclusive terminal
        if unsafe { libc::geteuid() } != 0 {
            let second = open(Channel::new(|_| Ok(()))).await;
            assert_eq!(second.unwrap_err(), "err.serial.busy");
        }
        for _ in 0..500 {
            device.write_all(b"0123456789").unwrap();
            device.flush().unwrap();
        }
        wait_until(&app, "output", || got.lock().unwrap().1.len() == 5000);
        assert!(got.lock().unwrap().0 < 250, "{}", got.lock().unwrap().0);
        drop((device, pty));
        let exit = wait_event(&app, &exits, "termId", &id);
        assert!(!exit["reason"].is_null(), "{exit}");
    }

    /// The device takes nothing while a large paste waits: closing returns at once, and soon after nothing of the old
    /// session has the port, so it can be opened again and none of the old paste reaches the next session.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    async fn closing_a_stalled_port_is_bounded_and_drops_unsent_data() {
        use crate::term::testing::{mock_app, wait_until};
        use tauri::Manager;
        let pty = portable_pty::native_pty_system()
            .openpty(portable_pty::PtySize::default())
            .unwrap();
        let path = pty.master.tty_name().unwrap();
        let app = mock_app();
        let open = || {
            let (handle, port) = (app.handle().clone(), path.to_str().unwrap().to_string());
            let on_data = Channel::new(|_| Ok(()));
            serial_open(handle, app.state(), port, 9600, DEFAULTS, on_data, None)
        };
        let id = open().await.unwrap();
        drop(pty.slave);
        let handles = || {
            let fds = std::fs::read_dir("/proc/self/fd").unwrap().flatten();
            fds.filter(|fd| std::fs::read_link(fd.path()).is_ok_and(|to| to == path))
                .count()
        };
        assert_ne!(handles(), 0);
        term::term_write(app.state(), id.clone(), "old ".repeat(64 * 1024)).unwrap();
        tokio::time::sleep(Duration::from_millis(500)).await;
        let start = Instant::now();
        term::term_close(app.state(), id).unwrap();
        assert!(start.elapsed() < Duration::from_millis(50));
        wait_until(&app, "the port to be released", || handles() == 0);
        assert!(start.elapsed() < REOPEN_GRACE, "{:?}", start.elapsed());
        let id = open().await.unwrap();
        term::term_close(app.state(), id).unwrap();
    }

    #[test]
    fn windows_ports_open_with_dtr_and_rts_on() {
        // What serial2 sets for no flow control (binary, DTR and RTS off) and for RTS/CTS (CTS checked, RTS toggled)
        assert_eq!(windows_lines(0x0001, false), 0x1011);
        assert_eq!(windows_lines(0x3005, true), 0x2015);
        // Only DTR, RTS and abort-on-error change
        let others = !(0b11 << 4 | 0b11 << 12 | 1 << 14);
        assert_eq!(windows_lines(u32::MAX, false), others | 1 << 4 | 1 << 12);
        assert_eq!(windows_lines(u32::MAX, true), others | 1 << 4 | 2 << 12);
    }

    #[test]
    fn unused_uarts_are_left_out_and_everything_else_is_kept() {
        let sys = tempfile::tempdir().unwrap();
        for (name, kind) in [("ttyS0", "0\n"), ("ttyS1", "4\n"), ("ttyS2", "?\n")] {
            std::fs::create_dir(sys.path().join(name)).unwrap();
            std::fs::write(sys.path().join(name).join("type"), kind).unwrap();
        }
        std::fs::create_dir(sys.path().join("ttyUSB0")).unwrap();
        let unused = |name: &str| unused_uart(sys.path(), &format!("/dev/{name}"));
        assert!(unused("ttyS0"));
        for kept in ["ttyS1", "ttyS2", "ttyUSB0", "ttyACM0"] {
            assert!(!unused(kept), "{kept}");
        }
    }

    #[test]
    fn ports_are_listed_by_number() {
        let mut ports = [
            "COM10",
            "COM3",
            "/dev/ttyUSB10",
            "/dev/ttyUSB2",
            "/dev/ttyS1",
            "COM1",
        ];
        ports.sort_by_cached_key(|p| port_order(p));
        let sorted = [
            "/dev/ttyS1",
            "/dev/ttyUSB2",
            "/dev/ttyUSB10",
            "COM1",
            "COM3",
            "COM10",
        ];
        assert_eq!(ports, sorted);
    }

    #[test]
    fn only_errors_of_a_lost_device_are_named_so() {
        #[cfg(unix)]
        let (gone, other) = ([libc::EIO, libc::ENXIO, libc::ENODEV], libc::ENOSPC);
        #[cfg(windows)]
        let (gone, other) = ([5, 22, 31, 433, 1167, 1617], 995);
        for code in gone {
            let error = std::io::Error::from_raw_os_error(code);
            assert_eq!(line_error(error), "err.serial.gone", "{code}");
        }
        let error = || std::io::Error::from_raw_os_error(other);
        assert_eq!(line_error(error()), error().to_string());
    }

    #[test]
    fn validate_open_args_checks_port_and_baud() {
        let err = |port, baud| validate_open_args(port, baud, DEFAULTS).unwrap_err();
        assert_eq!(err("", 115200), "err.serial.invalidPort");
        assert_eq!(err("   ", 115200), "err.serial.invalidPort");
        assert_eq!(err("/dev/ttyUSB0", 0), "err.serial.invalidBaud");
        let (port, config) = validate_open_args(" /dev/ttyUSB0 ", 115200, DEFAULTS).unwrap();
        assert_eq!(port, "/dev/ttyUSB0");
        // The defaults are the old fixed behaviour: 8N1, no flow control.
        assert_eq!(
            config,
            PortConfig {
                baud: 115200,
                char_size: CharSize::Bits8,
                parity: serial2::Parity::None,
                fixed_parity: false,
                stop_bits: StopBits::One,
                flow_control: serial2::FlowControl::None,
            }
        );
    }

    #[test]
    fn line_settings_map_to_serial2_and_out_of_range_values_are_rejected() {
        let config = |data_bits, parity, stop_bits, flow_control| {
            let s = SerialSettings {
                data_bits,
                parity,
                stop_bits,
                flow_control,
            };
            validate_open_args("COM3", 9600, s).map(|(_, c)| c)
        };
        let c = config(7, Parity::Even, 2, FlowControl::Software).unwrap();
        assert_eq!(
            (c.char_size, c.parity, c.stop_bits, c.flow_control),
            (
                CharSize::Bits7,
                serial2::Parity::Even,
                StopBits::Two,
                serial2::FlowControl::XonXoff
            )
        );
        let c = config(5, Parity::Odd, 1, FlowControl::Hardware).unwrap();
        assert_eq!(
            (c.char_size, c.parity, c.flow_control),
            (
                CharSize::Bits5,
                serial2::Parity::Odd,
                serial2::FlowControl::RtsCts
            )
        );
        let c = config(6, Parity::None, 1, FlowControl::None).unwrap();
        assert_eq!(c.char_size, CharSize::Bits6);
        for (data_bits, stop_bits) in [(4, 1), (9, 1), (0, 1), (8, 0), (8, 3)] {
            assert_eq!(
                config(data_bits, Parity::None, stop_bits, FlowControl::None).unwrap_err(),
                "err.serial.invalidSettings"
            );
        }
    }

    #[test]
    fn serial_settings_deserialize_with_defaults_and_match_api_ts() {
        use serde_json::json;
        let parse = |v| serde_json::from_value::<SerialSettings>(v);
        assert_eq!(parse(json!({})).unwrap(), DEFAULTS);
        assert_eq!(SerialSettings::default(), DEFAULTS);
        let s = parse(json!({ "dataBits": 7, "parity": "odd" })).unwrap();
        assert_eq!(
            s,
            SerialSettings {
                data_bits: 7,
                parity: Parity::Odd,
                ..DEFAULTS
            }
        );
        let s = parse(json!({ "stopBits": 2, "flowControl": "hardware" })).unwrap();
        assert_eq!(
            s,
            SerialSettings {
                stop_bits: 2,
                flow_control: FlowControl::Hardware,
                ..DEFAULTS
            }
        );
        assert_eq!(
            parse(json!({ "parity": "mark" })).unwrap().parity,
            Parity::Mark
        );
        assert!(parse(json!({ "parity": "other" })).is_err());
        assert!(parse(json!({ "flowControl": "xon/xoff" })).is_err());
        assert!(parse(json!({ "dataBits": 256 })).is_err());

        crate::types::api_ts::assert_matches("SerialSettings", &json!(DEFAULTS));
        let names = |v: Vec<serde_json::Value>| -> Vec<String> {
            v.iter().map(|x| x.as_str().unwrap().to_string()).collect()
        };
        let parities = [
            Parity::None,
            Parity::Odd,
            Parity::Even,
            Parity::Mark,
            Parity::Space,
        ];
        assert_eq!(
            names(parities.iter().map(|p| json!(p)).collect()),
            crate::types::api_ts::union("SerialParity")
        );
        let flows = [
            FlowControl::None,
            FlowControl::Software,
            FlowControl::Hardware,
        ];
        assert_eq!(
            names(flows.iter().map(|f| json!(f)).collect()),
            crate::types::api_ts::union("SerialFlowControl")
        );
    }

    #[test]
    fn closed_serial_term_rejects_write_and_allows_resize() {
        let term = SerialTerm {
            control: Mutex::new(None),
            write_tx: Mutex::new(None),
            closed: Arc::new(AtomicBool::new(false)),
        };
        assert!(term.resize(80, 24).is_ok());
        assert_eq!(term.write(b"hi").unwrap_err(), "err.term.closed");
        term.close();
        assert!(term.closed.load(Ordering::SeqCst));
    }

    #[test]
    fn write_never_blocks_on_stalled_writer() {
        // The writer never reads (stuck port): a full queue returns an error, close runs without waiting.
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let term = SerialTerm {
            control: Mutex::new(None),
            write_tx: Mutex::new(Some(tx)),
            closed: Arc::new(AtomicBool::new(false)),
        };
        term.write(b"a").unwrap();
        assert_eq!(term.write(b"b").unwrap_err(), "err.term.busy");
        term.close();
        assert_eq!(term.write(b"c").unwrap_err(), "err.term.closed");
        drop(rx);
    }

    #[test]
    fn close_discards_pending_serial_writes() {
        let (tx, rx) = std::sync::mpsc::sync_channel(2);
        let term = SerialTerm {
            control: Mutex::new(None),
            write_tx: Mutex::new(Some(tx)),
            closed: Arc::new(AtomicBool::new(false)),
        };
        term.write(b"first").unwrap();
        term.write(b"second").unwrap();
        let mut written = Vec::new();
        write_queued(rx, &term.closed, |data| {
            written.extend_from_slice(data);
            term.close();
            Ok(data.len())
        });
        assert_eq!(written, b"first");
    }

    #[test]
    fn write_timeout_is_retried_but_errors_end_the_session() {
        let (tx, rx) = std::sync::mpsc::sync_channel(4);
        tx.send(b"abcd".to_vec()).unwrap();
        tx.send(b"ef".to_vec()).unwrap();
        drop(tx);
        let closed = AtomicBool::new(false);
        let mut results = Vec::<std::io::Result<usize>>::from([
            Err(ErrorKind::TimedOut.into()),
            Ok(1),
            // XOFF came between the wait for room and the write
            Err(ErrorKind::WouldBlock.into()),
            Err(ErrorKind::TimedOut.into()),
            Ok(3),
            Ok(2),
        ])
        .into_iter();
        let mut written = Vec::new();
        write_queued(rx, &closed, |data| {
            let res = results.next().unwrap();
            if let Ok(n) = res {
                written.extend_from_slice(&data[..n]);
            }
            res
        });
        assert_eq!(written, b"abcdef");
        assert!(!closed.load(Ordering::SeqCst));

        // Any other error (device unplugged) or a zero-byte write ends the session.
        for res in [
            Err(ErrorKind::BrokenPipe.into()),
            Ok::<usize, std::io::Error>(0),
        ] {
            let (tx, rx) = std::sync::mpsc::sync_channel(1);
            tx.send(b"x".to_vec()).unwrap();
            let closed = AtomicBool::new(false);
            let mut res = Some(res);
            write_queued(rx, &closed, |_| res.take().unwrap());
            assert!(closed.load(Ordering::SeqCst));
        }
    }
}
