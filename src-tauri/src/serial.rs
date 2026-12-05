//! Seri port (UART / COM / ttyUSB / ttyACM) terminalleri (`serial2`).
use std::io::ErrorKind;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serial2::SerialPort;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Runtime, State};

use crate::term::{self, TermHandle, Terminals};
use crate::types::CmdResult;

const READ_TIMEOUT: Duration = Duration::from_millis(200);

#[tauri::command]
pub async fn serial_ports() -> CmdResult<Vec<String>> {
    tokio::task::spawn_blocking(|| {
        let ports = SerialPort::available_ports()
            .map_err(|e| crate::err!("err.serial.list", error = e))?;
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

struct SerialTerm {
    writer: Mutex<Option<SerialPort>>,
    closed: Arc<AtomicBool>,
}

impl TermHandle for SerialTerm {
    fn write(&self, data: &[u8]) -> CmdResult<()> {
        let guard = self.writer.lock().map_err(|_| "Terminal kilidi bozuk")?;
        let Some(port) = guard.as_ref() else {
            return Err("err.term.notFound".into());
        };
        port.write_all(data)
            .map_err(|e| crate::err!("err.term.write", error = e))
    }

    fn resize(&self, _cols: u16, _rows: u16) -> CmdResult<()> {
        // Seri portların pencere boyutu (PTY) kavramı yoktur.
        Ok(())
    }

    fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = self.writer.lock() {
            guard.take();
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

#[tauri::command(async)]
pub fn serial_open<R: Runtime>(
    app: AppHandle<R>,
    terms: State<'_, Terminals>,
    port: String,
    baud: u32,
    on_data: Channel<InvokeResponseBody>,
) -> CmdResult<String> {
    let port_name = validate_open_args(&port, baud)?;

    let mut sp = SerialPort::open(port_name, baud)
        .map_err(|e| crate::err!("err.serial.open", error = e))?;
    sp.set_read_timeout(READ_TIMEOUT)
        .map_err(|e| crate::err!("err.serial.open", error = e))?;
    let reader = sp
        .try_clone()
        .map_err(|e| crate::err!("err.serial.open", error = e))?;

    let id = Terminals::new_id();
    let closed = Arc::new(AtomicBool::new(false));
    let handle = Arc::new(SerialTerm {
        writer: Mutex::new(Some(sp)),
        closed: closed.clone(),
    });
    terms.insert(id.clone(), handle);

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
        assert_eq!(validate_open_args("", 115200).unwrap_err(), "err.serial.invalidPort");
        assert_eq!(validate_open_args("   ", 115200).unwrap_err(), "err.serial.invalidPort");
        assert_eq!(validate_open_args("/dev/ttyUSB0", 0).unwrap_err(), "err.serial.invalidBaud");
        assert_eq!(validate_open_args(" /dev/ttyUSB0 ", 115200).unwrap(), "/dev/ttyUSB0");
    }

    #[test]
    fn closed_serial_term_rejects_write_and_allows_resize() {
        let term = SerialTerm {
            writer: Mutex::new(None),
            closed: Arc::new(AtomicBool::new(false)),
        };
        assert!(term.resize(80, 24).is_ok());
        assert_eq!(term.write(b"hi").unwrap_err(), "err.term.notFound");
        term.close();
        assert!(term.closed.load(Ordering::SeqCst));
    }
}
