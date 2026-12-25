//! Lightweight console-subsystem bridge binary for XAXA Terminal's Zero-Secret Agent Broker.
//!
//! Modes:
//! - `xaxa-mcp` (default): MCP 2025-03-26 stdio JSON-RPC 2.0 bridge ↔ XAXA local broker socket.
//! - `xaxa-mcp ctl ls`: List AI-enabled profiles.
//! - `xaxa-mcp ctl exec <target> -- <command...>`: Run an isolated SSH command.
//! - `xaxa-mcp ctl cat <target>:<path> [--tail N]`: Read a remote text file.
//! - `xaxa-mcp ctl ls-files <target> [path]`: List a remote directory.
//! - `xaxa-mcp ctl tunnel open <target> <remote_port> [local_port]`: Open a localhost forward.
//!
//! Never reads vault files directly and never handles plaintext credentials.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, ReadHalf, WriteHalf};
use tokio::sync::{Notify, mpsc};

const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;

fn runtime_dir() -> PathBuf {
    #[cfg(unix)]
    {
        if let Some(dir) = std::env::var_os("XDG_RUNTIME_DIR").filter(|v| !v.is_empty()) {
            return PathBuf::from(dir).join("xaxa-terminal");
        }
        let uid = unsafe { libc::geteuid() };
        std::env::temp_dir().join(format!("xaxa-terminal-{uid}"))
    }
    #[cfg(windows)]
    {
        if let Some(dir) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            return PathBuf::from(dir).join("xaxa-terminal").join("run");
        }
        std::env::temp_dir().join("xaxa-terminal")
    }
}

fn token_path() -> PathBuf {
    runtime_dir().join("broker.token")
}

#[cfg(unix)]
fn socket_endpoint() -> String {
    runtime_dir()
        .join("broker.sock")
        .to_string_lossy()
        .into_owned()
}

#[cfg(windows)]
fn socket_endpoint() -> String {
    let user = std::env::var("USERNAME")
        .unwrap_or_else(|_| "user".into())
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect::<String>();
    format!(r"\\.\pipe\xaxa-terminal-broker-{user}")
}

#[cfg(windows)]
fn endpoint_file_path() -> PathBuf {
    runtime_dir().join("broker.endpoint")
}

#[cfg(any(windows, test))]
fn validate_windows_endpoint(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.starts_with(r"\\.\pipe\xaxa-terminal-broker-")
        && trimmed.len() <= 256
        && !trimmed.chars().any(|c| c.is_control())
    {
        Some(trimmed.to_owned())
    } else {
        None
    }
}

#[cfg(windows)]
fn resolve_endpoint() -> String {
    if let Ok(raw) = std::fs::read_to_string(endpoint_file_path())
        && let Some(valid) = validate_windows_endpoint(&raw)
    {
        return valid;
    }
    socket_endpoint()
}

#[cfg(unix)]
fn resolve_endpoint() -> String {
    socket_endpoint()
}

#[cfg(unix)]
type BrokerStream = tokio::net::UnixStream;
#[cfg(windows)]
type BrokerStream = tokio::net::windows::named_pipe::NamedPipeClient;

/// Persistent framed connection to the XAXA Agent Broker: keeps a single `BufReader`
/// across auth and all subsequent JSON-RPC frames so buffered bytes are never dropped.
struct BrokerConn {
    reader: BufReader<ReadHalf<BrokerStream>>,
    writer: WriteHalf<BrokerStream>,
}

/// Without `XDG_RUNTIME_DIR` the folder is in the shared `/tmp`, where another user could have made it first.
#[cfg(unix)]
fn check_private_dir(dir: &std::path::Path) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt;
    // A missing folder means that the broker is not running: reading the token says so
    let Ok(meta) = std::fs::symlink_metadata(dir) else {
        return Ok(());
    };
    if meta.is_dir() && meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o077 == 0 {
        return Ok(());
    }
    Err(format!(
        "{} is not a private folder of this user; not connecting.",
        dir.display()
    ))
}

impl BrokerConn {
    async fn connect(client: &str) -> Result<Self, String> {
        #[cfg(unix)]
        check_private_dir(&runtime_dir())?;
        let token = std::fs::read_to_string(token_path()).map_err(|_| {
            "XAXA Terminal AI Broker is not running (open XAXA Terminal, unlock the vault, and enable AI Bridge in Settings).".to_string()
        })?;
        let endpoint = resolve_endpoint();
        #[cfg(unix)]
        let stream = tokio::net::UnixStream::connect(&endpoint)
            .await
            .map_err(|e| format!("Cannot connect to XAXA AI Broker at {endpoint}: {e}"))?;
        #[cfg(windows)]
        let stream = tokio::net::windows::named_pipe::ClientOptions::new()
            .open(&endpoint)
            .map_err(|e| format!("Cannot connect to XAXA AI Broker at {endpoint}: {e}"))?;

        let (read_half, mut writer) = tokio::io::split(stream);
        let mut reader = BufReader::new(read_half);

        let hello = json!({ "auth": token.trim(), "client": client });
        let mut line = serde_json::to_string(&hello).unwrap();
        line.push('\n');
        writer
            .write_all(line.as_bytes())
            .await
            .map_err(|e| e.to_string())?;
        writer.flush().await.map_err(|e| e.to_string())?;

        let mut reply = String::new();
        let n = reader
            .read_line(&mut reply)
            .await
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("XAXA AI Broker closed connection during authentication".into());
        }
        let parsed: Value = serde_json::from_str(reply.trim()).map_err(|e| e.to_string())?;
        if parsed.get("ok").and_then(Value::as_bool) != Some(true) {
            return Err("XAXA AI Broker rejected session token".into());
        }
        Ok(Self { reader, writer })
    }

    async fn send_frame(&mut self, frame: &str) -> Result<(), String> {
        self.writer
            .write_all(frame.as_bytes())
            .await
            .map_err(|e| e.to_string())?;
        self.writer
            .write_all(b"\n")
            .await
            .map_err(|e| e.to_string())?;
        self.writer.flush().await.map_err(|e| e.to_string())
    }

    async fn read_frame(&mut self) -> Result<String, String> {
        let mut reply = String::new();
        let n = self
            .reader
            .read_line(&mut reply)
            .await
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("XAXA AI Broker disconnected".into());
        }
        Ok(reply)
    }
}

async fn write_stdout_line(stdout: &mut tokio::io::Stdout, line: &str) {
    let _ = stdout.write_all(line.as_bytes()).await;
    if !line.ends_with('\n') {
        let _ = stdout.write_all(b"\n").await;
    }
    let _ = stdout.flush().await;
}

struct BrokerReq {
    frame: String,
    id: Option<Value>,
}

struct ActiveSession {
    tx: mpsc::Sender<BrokerReq>,
    done: tokio::task::JoinHandle<()>,
}

fn id_key(id: &Value) -> String {
    serde_json::to_string(id).unwrap_or_else(|_| "null".into())
}

fn spawn_broker_session(conn: BrokerConn, stdout_tx: mpsc::Sender<String>) -> ActiveSession {
    let (tx, mut rx) = mpsc::channel::<BrokerReq>(128);
    let BrokerConn {
        mut reader,
        mut writer,
    } = conn;
    let pending: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let stdin_eof = Arc::new(AtomicBool::new(false));
    let eof_notify = Arc::new(Notify::new());

    let pending_w = pending.clone();
    let stdin_eof_w = stdin_eof.clone();
    let eof_notify_w = eof_notify.clone();
    let writer_task = tokio::spawn(async move {
        while let Some(req) = rx.recv().await {
            if let Some(ref id) = req.id {
                pending_w.lock().unwrap().insert(id_key(id), id.clone());
            }
            if writer.write_all(req.frame.as_bytes()).await.is_err()
                || writer.write_all(b"\n").await.is_err()
                || writer.flush().await.is_err()
            {
                return false;
            }
        }
        stdin_eof_w.store(true, Ordering::Release);
        eof_notify_w.notify_one();
        // No shutdown: the app takes the end of the stream as "client gone" and drops calls that still run. It ends when
        // the reader, done with the last answer, lets go of its half.
        true
    });

    let pending_r = pending.clone();
    let stdout_r = stdout_tx.clone();
    let reader_task = tokio::spawn(async move {
        let mut reply = String::new();
        loop {
            if stdin_eof.load(Ordering::Acquire) && pending_r.lock().unwrap().is_empty() {
                break;
            }
            let remaining = (MAX_FRAME_BYTES + 1).saturating_sub(reply.len()) as u64;
            if remaining == 0 {
                break;
            }
            let read_res = {
                let mut limited = (&mut reader).take(remaining);
                tokio::select! {
                    biased;
                    r = limited.read_line(&mut reply) => Some(r),
                    _ = eof_notify.notified() => None,
                }
            };
            let Some(res) = read_res else {
                continue;
            };
            let Ok(n) = res else {
                break;
            };
            if n == 0 || reply.len() > MAX_FRAME_BYTES {
                break;
            }
            let trimmed = reply.trim();
            if !trimmed.is_empty() {
                if let Ok(v) = serde_json::from_str::<Value>(trimmed)
                    && let Some(id) = v.as_object().and_then(|o| o.get("id"))
                {
                    pending_r.lock().unwrap().remove(&id_key(id));
                }
                if stdout_r.send(trimmed.to_owned()).await.is_err() {
                    break;
                }
            }
            reply.clear();
        }
    });

    let done = tokio::spawn(async move {
        let mut writer_task = writer_task;
        let mut reader_task = reader_task;
        tokio::select! {
            res = &mut writer_task => {
                if matches!(res, Ok(true)) {
                    let _ = reader_task.await;
                } else {
                    reader_task.abort();
                }
            }
            _ = &mut reader_task => {
                writer_task.abort();
            }
        }
        let orphaned: Vec<Value> = pending.lock().unwrap().drain().map(|(_, v)| v).collect();
        for id in orphaned {
            let resp = json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32000, "message": "XAXA AI Broker disconnected" }
            });
            let _ = stdout_tx.send(resp.to_string()).await;
        }
    });

    ActiveSession { tx, done }
}

fn offline_mcp_response(req_id: Value, method: Option<&str>, err_msg: &str) -> Value {
    if method == Some("initialize") {
        json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": "2025-03-26",
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "xaxa-terminal", "version": env!("CARGO_PKG_VERSION") }
            }
        })
    } else {
        json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "error": { "code": -32000, "message": err_msg }
        })
    }
}

fn parse_ctl_args(args: &[String]) -> Result<(&'static str, Value), String> {
    let Some(sub) = args.first().map(String::as_str) else {
        return Err(
            "Usage: xaxa-mcp ctl <ls | exec <target> -- <cmd> | cat <target>:<path> [--tail N] | ls-files <target> [path] | tunnel ...>"
                .into(),
        );
    };
    match sub {
        "ls" => Ok(("list_targets", json!({}))),
        "exec" => {
            let Some(target) = args.get(1) else {
                return Err("Usage: xaxa-mcp ctl exec <target> -- <command...>".into());
            };
            let rest = &args[2..];
            let cmd_slice = if rest.first().map(String::as_str) == Some("--") {
                &rest[1..]
            } else {
                rest
            };
            let command = cmd_slice.join(" ");
            if command.trim().is_empty() {
                return Err("Command required".into());
            }
            Ok(("exec", json!({ "target": target, "command": command })))
        }
        "cat" => {
            let Some(spec) = args.get(1) else {
                return Err("Usage: xaxa-mcp ctl cat <target>:<path> [--tail N]".into());
            };
            let Some((target, path)) = spec.split_once(':') else {
                return Err("Expected <target>:<path>".into());
            };
            let tail = args
                .windows(2)
                .find(|w| w[0] == "--tail")
                .and_then(|w| w[1].parse::<u64>().ok());
            let mut p = json!({ "target": target, "path": path });
            if let Some(n) = tail {
                p["tailLines"] = json!(n);
            }
            Ok(("read_file", p))
        }
        "ls-files" => {
            let Some(target) = args.get(1) else {
                return Err("Usage: xaxa-mcp ctl ls-files <target> [path]".into());
            };
            let path = args.get(2).map(String::as_str).unwrap_or("/");
            Ok(("list_files", json!({ "target": target, "path": path })))
        }
        "tunnel" => match args.get(1).map(String::as_str) {
            Some("list") | None => Ok(("tunnel", json!({ "action": "list" }))),
            Some("close") => {
                let Some(tid) = args.get(2) else {
                    return Err("Usage: xaxa-mcp ctl tunnel close <tunnelId>".into());
                };
                Ok(("tunnel", json!({ "action": "close", "tunnelId": tid })))
            }
            Some("open") => {
                let (Some(target), Some(rport)) =
                    (args.get(2), args.get(3).and_then(|s| s.parse::<u16>().ok()))
                else {
                    return Err(
                        "Usage: xaxa-mcp ctl tunnel open <target> <remotePort> [localPort]".into(),
                    );
                };
                let lport = args.get(4).and_then(|s| s.parse::<u16>().ok()).unwrap_or(0);
                Ok((
                    "tunnel",
                    json!({ "action": "open", "target": target, "remotePort": rport, "localPort": lport }),
                ))
            }
            _ => Err("Usage: xaxa-mcp ctl tunnel <open|close|list>".into()),
        },
        _ => Err(format!("Unknown ctl subcommand: {sub}")),
    }
}

async fn run_mcp_stdio() -> i32 {
    let mut stdin = BufReader::new(tokio::io::stdin()).lines();
    let (stdout_tx, mut stdout_rx) = mpsc::channel::<String>(256);
    let stdout_task = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(line) = stdout_rx.recv().await {
            write_stdout_line(&mut stdout, &line).await;
        }
    });

    let mut session: Option<ActiveSession> = None;
    let mut client_name = "mcp-client".to_owned();

    while let Ok(Some(line)) = stdin.next_line().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                let err = json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": { "code": -32700, "message": format!("Invalid JSON: {e}") }
                });
                let _ = stdout_tx.send(err.to_string()).await;
                continue;
            }
        };

        // JSON-RPC 2.0: presence of `"id"` (even `"id": null`) means request; absence means notification.
        let id: Option<Value> = parsed.as_object().and_then(|o| o.get("id")).cloned();
        let method = parsed.get("method").and_then(Value::as_str);

        if method == Some("initialize")
            && let Some(name) = parsed
                .get("params")
                .and_then(|p| p.get("clientInfo"))
                .and_then(|c| c.get("name"))
                .and_then(Value::as_str)
        {
            let clean: String = name.chars().filter(|c| !c.is_control()).take(64).collect();
            if !clean.is_empty() {
                client_name = clean;
            }
        }

        // Never forward malformed notifications (missing string `method` or non-2.0 `jsonrpc`):
        // the broker would respond with a `-32700` error that nobody reads, desynchronizing the stream.
        if id.is_none() {
            let valid_notif =
                method.is_some() && parsed.get("jsonrpc").and_then(Value::as_str) == Some("2.0");
            if !valid_notif {
                continue;
            }
        }

        if session.as_ref().is_some_and(|s| s.tx.is_closed())
            && let Some(old) = session.take()
        {
            let _ = old.done.await;
        }

        // Handle `initialize` locally if broker isn't up yet so MCP clients still show a clean status.
        if session.is_none() {
            match BrokerConn::connect(&client_name).await {
                Ok(c) => session = Some(spawn_broker_session(c, stdout_tx.clone())),
                Err(msg) => {
                    if let Some(req_id) = id {
                        let resp = offline_mcp_response(req_id, method, &msg);
                        let _ = stdout_tx.send(resp.to_string()).await;
                    }
                    continue;
                }
            }
        }

        let req = BrokerReq {
            frame: trimmed.to_owned(),
            id: id.clone(),
        };
        let send_err = {
            let active = session.as_ref().unwrap();
            active.tx.send(req).await.err()
        };
        if let Some(mpsc::error::SendError(unsent)) = send_err {
            if let Some(old) = session.take() {
                let _ = old.done.await;
            }
            match BrokerConn::connect(&client_name).await {
                Ok(fresh) => {
                    let next = spawn_broker_session(fresh, stdout_tx.clone());
                    let retry_err = next.tx.send(unsent).await.err();
                    session = Some(next);
                    if let Some(mpsc::error::SendError(failed)) = retry_err
                        && let Some(req_id) = failed.id
                    {
                        let resp = json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "error": { "code": -32000, "message": "XAXA AI Broker connection closed (vault locked or app exited)" }
                        });
                        let _ = stdout_tx.send(resp.to_string()).await;
                    }
                }
                Err(_) => {
                    if let Some(req_id) = unsent.id {
                        let resp = json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "error": { "code": -32000, "message": "XAXA AI Broker connection closed (vault locked or app exited)" }
                        });
                        let _ = stdout_tx.send(resp.to_string()).await;
                    }
                }
            }
        }
    }

    if let Some(active) = session.take() {
        drop(active.tx);
        let _ = active.done.await;
    }
    drop(stdout_tx);
    let _ = stdout_task.await;
    0
}

async fn run_ctl(args: &[String]) -> i32 {
    let (tool, params) = match parse_ctl_args(args) {
        Ok(v) => v,
        Err(msg) => {
            eprintln!("{msg}");
            return 2;
        }
    };

    let mut conn = match BrokerConn::connect("xaxa-ctl").await {
        Ok(c) => c,
        Err(e) => {
            eprintln!("{e}");
            return 1;
        }
    };
    let req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": { "name": tool, "arguments": params }
    });
    let line = serde_json::to_string(&req).unwrap();
    if conn.send_frame(&line).await.is_err() {
        eprintln!("Failed to send request to broker");
        return 1;
    }
    let reply = match conn.read_frame().await {
        Ok(r) => r,
        Err(_) => {
            eprintln!("Failed to read response from broker");
            return 1;
        }
    };
    let Ok(v) = serde_json::from_str::<Value>(reply.trim()) else {
        eprintln!("Invalid response from broker");
        return 1;
    };
    if let Some(err) = v.get("error") {
        eprintln!("{}", err["message"].as_str().unwrap_or("Broker error"));
        return 1;
    }
    let result = &v["result"];
    let is_err = result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if is_err {
        eprintln!(
            "{}",
            result["content"][0]["text"]
                .as_str()
                .unwrap_or("Tool error")
        );
        return 1;
    }
    if tool == "exec"
        && let Some(sc) = result.get("structuredContent")
    {
        if let Some(out) = sc.get("stdout").and_then(Value::as_str) {
            print!("{out}");
        }
        if let Some(err) = sc.get("stderr").and_then(Value::as_str)
            && !err.is_empty()
        {
            eprint!("{err}");
        }
        return sc.get("exitCode").and_then(Value::as_i64).unwrap_or(1) as i32;
    }
    if tool == "read_file"
        && let Some(content) = result
            .get("structuredContent")
            .and_then(|s| s.get("content"))
            .and_then(Value::as_str)
    {
        println!("{content}");
        return 0;
    }
    println!("{}", result["content"][0]["text"].as_str().unwrap_or("{}"));
    0
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    let code = if args.first().map(String::as_str) == Some("ctl") {
        rt.block_on(run_ctl(&args[1..]))
    } else {
        rt.block_on(run_mcp_stdio())
    };
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(items: &[&str]) -> Vec<String> {
        items.iter().map(|x| (*x).to_owned()).collect()
    }

    #[test]
    fn parse_ctl_args_covers_valid_commands_and_rejects_invalid_usage() {
        assert_eq!(
            parse_ctl_args(&s(&["ls"])).unwrap(),
            ("list_targets", json!({}))
        );
        assert_eq!(
            parse_ctl_args(&s(&["exec", "prod", "--", "df", "-h"])).unwrap(),
            ("exec", json!({ "target": "prod", "command": "df -h" }))
        );
        assert_eq!(
            parse_ctl_args(&s(&["exec", "prod", "uptime"])).unwrap(),
            ("exec", json!({ "target": "prod", "command": "uptime" }))
        );
        assert_eq!(
            parse_ctl_args(&s(&["cat", "prod:/var/log/app.log", "--tail", "50"])).unwrap(),
            (
                "read_file",
                json!({ "target": "prod", "path": "/var/log/app.log", "tailLines": 50 })
            )
        );
        assert_eq!(
            parse_ctl_args(&s(&["ls-files", "prod"])).unwrap(),
            ("list_files", json!({ "target": "prod", "path": "/" }))
        );
        assert_eq!(
            parse_ctl_args(&s(&["ls-files", "prod", "/etc"])).unwrap(),
            ("list_files", json!({ "target": "prod", "path": "/etc" }))
        );
        assert_eq!(
            parse_ctl_args(&s(&["tunnel", "list"])).unwrap(),
            ("tunnel", json!({ "action": "list" }))
        );
        assert_eq!(
            parse_ctl_args(&s(&["tunnel", "open", "prod", "5432", "15432"])).unwrap(),
            (
                "tunnel",
                json!({ "action": "open", "target": "prod", "remotePort": 5432, "localPort": 15432 })
            )
        );
        assert_eq!(
            parse_ctl_args(&s(&["tunnel", "close", "tun-1"])).unwrap(),
            ("tunnel", json!({ "action": "close", "tunnelId": "tun-1" }))
        );

        // Invalid usages return Err (mapped to exit code 2 by run_ctl)
        for bad in [
            s(&[]),
            s(&["unknown"]),
            s(&["exec"]),
            s(&["exec", "prod", "--"]),
            s(&["cat"]),
            s(&["cat", "no-colon"]),
            s(&["ls-files"]),
            s(&["tunnel", "close"]),
            s(&["tunnel", "open", "prod"]),
            s(&["tunnel", "open", "prod", "not-a-port"]),
            s(&["tunnel", "bogus"]),
        ] {
            assert!(parse_ctl_args(&bad).is_err(), "{bad:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn only_a_private_folder_of_this_user_is_trusted() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("xaxa-mcp-dir-{}", std::process::id()));
        let link = dir.with_extension("link");
        std::fs::create_dir_all(&dir).unwrap();
        let mode = |m| std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(m)).unwrap();
        mode(0o755);
        assert!(check_private_dir(&dir).is_err());
        mode(0o700);
        assert!(check_private_dir(&dir).is_ok());
        std::os::unix::fs::symlink(&dir, &link).unwrap();
        assert!(check_private_dir(&link).is_err());
        std::fs::remove_file(&link).unwrap();
        std::fs::remove_dir(&dir).unwrap();
        assert!(check_private_dir(&dir).is_ok());
    }

    #[test]
    fn windows_endpoint_validator_accepts_only_broker_pipes() {
        assert_eq!(
            validate_windows_endpoint(
                "  \\\\.\\pipe\\xaxa-terminal-broker-1234-abcdef0123456789 \r\n"
            ),
            Some(r"\\.\pipe\xaxa-terminal-broker-1234-abcdef0123456789".into())
        );
        assert_eq!(validate_windows_endpoint(r"\\.\pipe\other-service"), None);
        assert_eq!(
            validate_windows_endpoint(r"\\evil\pipe\xaxa-terminal-broker-1"),
            None
        );
        assert_eq!(
            validate_windows_endpoint("\\\\.\\pipe\\xaxa-terminal-broker-\x07bad"),
            None
        );
        assert_eq!(
            validate_windows_endpoint(&format!(
                r"\\.\pipe\xaxa-terminal-broker-{}",
                "a".repeat(250)
            )),
            None
        );
    }

    #[test]
    fn offline_mcp_response_handles_initialize_and_errors() {
        let init = offline_mcp_response(json!(1), Some("initialize"), "not running");
        assert_eq!(init["id"], json!(1));
        assert_eq!(init["result"]["protocolVersion"], json!("2025-03-26"));
        assert_eq!(init["result"]["serverInfo"]["name"], json!("xaxa-terminal"));

        let err = offline_mcp_response(Value::Null, Some("tools/list"), "not running");
        assert_eq!(err["id"], Value::Null);
        assert_eq!(err["error"]["code"], json!(-32000));
        assert_eq!(err["error"]["message"], json!("not running"));
    }

    #[tokio::test]
    async fn run_ctl_returns_exit_code_2_on_invalid_usage() {
        assert_eq!(run_ctl(&s(&[])).await, 2);
        assert_eq!(run_ctl(&s(&["bogus"])).await, 2);
        assert_eq!(run_ctl(&s(&["exec", "prod"])).await, 2);
    }
}
