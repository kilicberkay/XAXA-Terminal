//! Serial port (UART / COM / ttyUSB / ttyACM) terminals (`serial2`).
use std::io::ErrorKind;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serial2::SerialPort;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Runtime, State};

use crate::term::{self, TermHandle, Terminals};
use crate::types::CmdResult;

const READ_TIMEOUT: Duration = Duration::from_millis(200);
/// Keeps the writer thread from waiting forever if flow control stalls.
const WRITE_TIMEOUT: Duration = Duration::from_secs(3);
/// Covers a just-closed session's reader timeout (see open_port_retrying) with margin.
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
        list.sort();
        Ok(list)
    })
    .await
    .map_err(|e| crate::err!("err.serial.list", error = e))?
}

/// Like LocalTerm, writes go to a separate thread over a bounded channel: commands and close
/// never wait while writing to a stuck port.
struct SerialTerm {
    write_tx: Mutex<Option<SyncSender<Vec<u8>>>>,
    closed: Arc<AtomicBool>,
}

impl TermHandle for SerialTerm {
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

fn validate_open_args(port: &str, baud: u32) -> CmdResult<&str> {
    let port_name = port.trim();
    if port_name.is_empty() {
        return Err("err.serial.invalidPort".into());
    }
    if baud == 0 {
        return Err("err.serial.invalidBaud".into());
    }
    Ok(port_name)
}

fn open_port(port_name: &str, baud: u32) -> std::io::Result<(SerialPort, SerialPort)> {
    let mut sp = SerialPort::open(port_name, baud)?;
    sp.set_read_timeout(READ_TIMEOUT)?;
    sp.set_write_timeout(WRITE_TIMEOUT)?;
    let reader = sp.try_clone()?;
    Ok((sp, reader))
}

/// Windows opens COM ports exclusively, and a session closed a moment ago releases the port only once its reader
/// notices (within READ_TIMEOUT): "access denied" is retried for a short while so close + reopen does not fail.
fn open_port_retrying(port_name: &str, baud: u32) -> std::io::Result<(SerialPort, SerialPort)> {
    let deadline = Instant::now() + REOPEN_GRACE;
    loop {
        match open_port(port_name, baud) {
            Err(e)
                if cfg!(windows)
                    && e.kind() == ErrorKind::PermissionDenied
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
fn write_queued(
    rx: Receiver<Vec<u8>>,
    closed: &AtomicBool,
    mut write: impl FnMut(&[u8]) -> std::io::Result<usize>,
) {
    while let Ok(data) = rx.recv() {
        let mut rest = data.as_slice();
        while !rest.is_empty() {
            if closed.load(Ordering::SeqCst) {
                return;
            }
            match write(rest) {
                Ok(n) if n > 0 => rest = &rest[n..],
                Err(e) if matches!(e.kind(), ErrorKind::TimedOut | ErrorKind::Interrupted) => {}
                _ => {
                    closed.store(true, Ordering::SeqCst);
                    return;
                }
            }
        }
    }
}

#[tauri::command]
pub async fn serial_open<R: Runtime>(
    app: AppHandle<R>,
    terms: State<'_, Terminals>,
    port: String,
    baud: u32,
    on_data: Channel<InvokeResponseBody>,
) -> CmdResult<String> {
    let port_name = validate_open_args(&port, baud)?.to_string();

    // Opening can be slow with some drivers: don't block the tokio thread.
    let (writer, reader) =
        tokio::task::spawn_blocking(move || open_port_retrying(&port_name, baud))
            .await
            .map_err(|e| crate::err!("err.serial.open", error = e))?
            .map_err(|e| crate::err!("err.serial.open", error = e))?;

    let (write_tx, write_rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(1024);
    let closed = Arc::new(AtomicBool::new(false));
    let writer_closed = closed.clone();
    std::thread::spawn(move || write_queued(write_rx, &writer_closed, |data| writer.write(data)));

    let id = Terminals::new_id();
    let handle = Arc::new(SerialTerm {
        write_tx: Mutex::new(Some(write_tx)),
        closed: closed.clone(),
    });
    terms.insert(id.clone(), handle.clone());

    let term_id = id.clone();
    std::thread::spawn(move || {
        let mut buf = vec![0u8; 4096];
        while !closed.load(Ordering::SeqCst) {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    crate::session_log::tee(&term_id, &buf[..n]);
                    if on_data
                        .send(InvokeResponseBody::Raw(buf[..n].to_vec()))
                        .is_err()
                    {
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
                Err(_) => break,
            }
        }
        handle.close();
        drop(reader);
        term::finished(&app, &term_id, None);
    });

    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_open_args_checks_port_and_baud() {
        assert_eq!(
            validate_open_args("", 115200).unwrap_err(),
            "err.serial.invalidPort"
        );
        assert_eq!(
            validate_open_args("   ", 115200).unwrap_err(),
            "err.serial.invalidPort"
        );
        assert_eq!(
            validate_open_args("/dev/ttyUSB0", 0).unwrap_err(),
            "err.serial.invalidBaud"
        );
        assert_eq!(
            validate_open_args(" /dev/ttyUSB0 ", 115200).unwrap(),
            "/dev/ttyUSB0"
        );
    }

    #[test]
    fn closed_serial_term_rejects_write_and_allows_resize() {
        let term = SerialTerm {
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
