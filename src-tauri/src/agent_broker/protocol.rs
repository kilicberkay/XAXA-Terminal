//! Wire protocol (MCP 2025-03-26 JSON-RPC 2.0 + local broker framing), tool schemas,
//! runtime socket/token path resolution, and ANSI stripping.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub const MCP_PROTOCOL_VERSION: &str = "2025-03-26";
pub const MAX_IPC_FRAME_BYTES: usize = 2 * 1024 * 1024;

fn deserialize_present_id<'de, D>(de: D) -> Result<Option<Value>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Value::deserialize(de).map(Some)
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct JsonRpcRequest {
    pub jsonrpc: String,
    #[serde(default, deserialize_with = "deserialize_present_id")]
    pub id: Option<Value>,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct JsonRpcResponse {
    pub jsonrpc: String,
    pub id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcError>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct JsonRpcError {
    pub code: i64,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl JsonRpcResponse {
    pub fn ok(id: Value, result: Value) -> Self {
        Self {
            jsonrpc: "2.0".into(),
            id,
            result: Some(result),
            error: None,
        }
    }

    pub fn err(id: Value, code: i64, message: impl Into<String>) -> Self {
        Self {
            jsonrpc: "2.0".into(),
            id,
            result: None,
            error: Some(JsonRpcError {
                code,
                message: message.into(),
                data: None,
            }),
        }
    }
}

/// Per-user private runtime directory where `broker.sock` (Unix) and `broker.token` live (`0700`).
pub fn runtime_dir() -> PathBuf {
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

#[cfg(unix)]
pub fn socket_endpoint() -> String {
    runtime_dir()
        .join("broker.sock")
        .to_string_lossy()
        .into_owned()
}

#[cfg(windows)]
pub fn socket_endpoint() -> String {
    let raw = std::env::var("USERNAME").unwrap_or_else(|_| "user".into());
    let filtered: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    let suffix = if filtered.is_empty() {
        use std::fmt::Write;
        let mut hex = String::with_capacity(raw.len() * 2);
        for b in raw.as_bytes().iter().take(16) {
            let _ = write!(&mut hex, "{b:02x}");
        }
        if hex.is_empty() {
            "user".into()
        } else {
            hex
        }
    } else {
        filtered
    };
    format!(r"\\.\pipe\xaxa-terminal-broker-{suffix}")
}

pub fn token_path() -> PathBuf {
    runtime_dir().join("broker.token")
}

pub fn endpoint_file_path() -> PathBuf {
    runtime_dir().join("broker.endpoint")
}

/// Strips CSI / OSC / single-char ESC terminal sequences so AI agents spend fewer tokens on command output.
pub fn strip_ansi(input: &str) -> String {
    if !input.as_bytes().contains(&0x1b) {
        return input.to_owned();
    }
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b {
            i += 1;
            if i >= bytes.len() {
                break;
            }
            match bytes[i] {
                b'[' => {
                    // CSI: ESC [ ... final byte 0x40..=0x7e
                    i += 1;
                    while i < bytes.len() && !(0x40..=0x7e).contains(&bytes[i]) {
                        i += 1;
                    }
                    if i < bytes.len() {
                        i += 1;
                    }
                }
                b']' => {
                    // OSC: ESC ] ... BEL or ST (ESC \)
                    i += 1;
                    while i < bytes.len() {
                        if bytes[i] == 0x07 {
                            i += 1;
                            break;
                        }
                        if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                }
                _ => {
                    if let Some(ch) = input[i..].chars().next() {
                        i += ch.len_utf8();
                    } else {
                        break;
                    }
                }
            }
            continue;
        }
        // Copy next UTF-8 char safely
        let rest = &input[i..];
        if let Some(ch) = rest.chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

/// Concise, high-leverage 6-tool MCP catalog exposed to connected AI agents.
pub fn mcp_tools_list() -> Value {
    json!({
        "tools": [
            {
                "name": "list_targets",
                "description": "List XAXA Terminal connection profiles that the user enabled for AI access (never exposes passwords, keys, or TOTP secrets). Shows protocol, group, tags, access policy, and whether a warm SSH tab is already open.",
                "inputSchema": {
                    "type": "object",
                    "properties": {},
                    "additionalProperties": false
                }
            },
            {
                "name": "exec",
                "description": "Execute a shell command on an enabled SSH profile using an isolated SSH exec channel (reuses open authenticated/2FA tabs automatically). Read-only diagnostics run immediately; mutating or risky commands may prompt the user in XAXA.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "target": { "type": "string", "description": "Profile id or exact profile name from list_targets" },
                        "command": { "type": "string", "description": "Command to execute on the remote host" },
                        "cwd": { "type": "string", "description": "Optional working directory (remote absolute path)" },
                        "timeoutSecs": { "type": "integer", "minimum": 1, "maximum": 300, "default": 30 },
                        "stripAnsi": { "type": "boolean", "default": true },
                        "maxBytes": { "type": "integer", "minimum": 1024, "maximum": 131072, "default": 32768 }
                    },
                    "required": ["target", "command"],
                    "additionalProperties": false
                }
            },
            {
                "name": "read_file",
                "description": "Read a text file from an enabled SSH/SFTP profile. Supports line slicing or reading the last N lines (tailLines) for large logs.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "target": { "type": "string", "description": "Profile id or name from list_targets" },
                        "path": { "type": "string", "description": "Remote absolute path" },
                        "offsetLines": { "type": "integer", "minimum": 1, "description": "1-based start line" },
                        "maxLines": { "type": "integer", "minimum": 1, "maximum": 2000, "default": 200 },
                        "tailLines": { "type": "integer", "minimum": 1, "maximum": 2000, "description": "Return only the last N lines" }
                    },
                    "required": ["target", "path"],
                    "additionalProperties": false
                }
            },
            {
                "name": "list_files",
                "description": "List entries in a remote directory on an enabled SSH/SFTP profile.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "target": { "type": "string", "description": "Profile id or name from list_targets" },
                        "path": { "type": "string", "description": "Remote directory path (default '/')" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 500, "default": 200 }
                    },
                    "required": ["target"],
                    "additionalProperties": false
                }
            },
            {
                "name": "write_file",
                "description": "Write or patch a remote text file on an enabled SSH/SFTP profile. Automatically saves a pre-edit snapshot to XAXA's encrypted versions store so changes can be undone in one click.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "target": { "type": "string", "description": "Profile id or name from list_targets" },
                        "path": { "type": "string", "description": "Remote absolute file path" },
                        "content": { "type": "string", "description": "Full file content to write (mutually exclusive with patch)" },
                        "patch": {
                            "type": "object",
                            "properties": {
                                "oldText": { "type": "string" },
                                "newText": { "type": "string" }
                            },
                            "required": ["oldText", "newText"],
                            "additionalProperties": false
                        }
                    },
                    "required": ["target", "path"],
                    "additionalProperties": false
                }
            },
            {
                "name": "tunnel",
                "description": "Open, close, or list temporary localhost-only (127.0.0.1) SSH port forwards on an enabled SSH profile (e.g. reach a remote Postgres/Redis/HTTP port locally). Closed automatically when the vault locks.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "action": { "type": "string", "enum": ["open", "close", "list"] },
                        "target": { "type": "string", "description": "Profile id or name (required for action=open)" },
                        "remoteHost": { "type": "string", "default": "127.0.0.1" },
                        "remotePort": { "type": "integer", "minimum": 1, "maximum": 65535 },
                        "localPort": { "type": "integer", "minimum": 0, "maximum": 65535, "default": 0, "description": "0 chooses an ephemeral free localhost port" },
                        "tunnelId": { "type": "string", "description": "Required for action=close" }
                    },
                    "required": ["action"],
                    "additionalProperties": false
                }
            }
        ]
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_csi_and_osc_ansi_sequences() {
        let raw = "\x1b[32mOK\x1b[0m \x1b]7501;state=done\x1b\\hello\x1b[1;31m!\x1b[m";
        assert_eq!(strip_ansi(raw), "OK hello!");
        assert_eq!(strip_ansi("plain ascii text"), "plain ascii text");
        // ESC followed by a multi-byte UTF-8 character or lossy U+FFFD must never panic.
        assert_eq!(strip_ansi("\x1b\u{00e9}ok"), "ok");
        assert_eq!(strip_ansi("\x1b\u{fffd}tail"), "tail");
    }

    #[test]
    fn mcp_catalog_exposes_six_tools() {
        let list = mcp_tools_list();
        let tools = list["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 6);
    }

    #[test]
    fn jsonrpc_request_distinguishes_absent_id_from_null_id() {
        let notif: JsonRpcRequest =
            serde_json::from_str(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#)
                .unwrap();
        assert!(notif.id.is_none());

        let null_req: JsonRpcRequest =
            serde_json::from_str(r#"{"jsonrpc":"2.0","id":null,"method":"ping"}"#).unwrap();
        assert_eq!(null_req.id, Some(Value::Null));

        let num_req: JsonRpcRequest =
            serde_json::from_str(r#"{"jsonrpc":"2.0","id":42,"method":"ping"}"#).unwrap();
        assert_eq!(num_req.id, Some(json!(42)));
    }
}
