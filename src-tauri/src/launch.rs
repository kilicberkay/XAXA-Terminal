//! CLI arguments and `ssh://`, `sftp://`, `ftp://`, `ftps://`, `ftpes://`, `telnet://` URI parsing.
//! Parsed requests are queued in memory until the vault is unlocked, then drained by the frontend.

use std::sync::Mutex;

const MAX_QUEUED: usize = 32;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum LaunchRequest {
    /// Open a saved profile by name (or its SFTP tab when `sftp` is true).
    Profile { name: String, sftp: bool },
    /// Open a local shell tab.
    Local,
    /// Open an SSH terminal or SFTP file manager tab.
    Ssh {
        host: String,
        port: u16,
        #[serde(rename = "portGiven")]
        port_given: bool,
        username: Option<String>,
        #[serde(rename = "keyPath")]
        key_path: Option<String>,
        sftp: bool,
        #[serde(rename = "remotePath")]
        remote_path: Option<String>,
    },
    /// Open an FTP / FTPS / FTPES file manager tab.
    Ftp {
        protocol: String,
        host: String,
        port: u16,
        #[serde(rename = "portGiven")]
        port_given: bool,
        username: Option<String>,
        #[serde(rename = "remotePath")]
        remote_path: Option<String>,
    },
    /// Open a Telnet terminal tab.
    Telnet {
        host: String,
        port: u16,
        #[serde(rename = "portGiven")]
        port_given: bool,
    },
}

/// Pending CLI / URI launch requests waiting for the frontend (or vault unlock).
#[derive(Default)]
pub struct LaunchQueue(Mutex<Vec<LaunchRequest>>);

impl LaunchQueue {
    /// Appends requests up to `MAX_QUEUED`. Returns true if at least one request was queued.
    pub fn push(&self, reqs: Vec<LaunchRequest>) -> bool {
        if reqs.is_empty() {
            return false;
        }
        let mut q = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let room = MAX_QUEUED.saturating_sub(q.len());
        if room == 0 {
            return false;
        }
        let before = q.len();
        q.extend(reqs.into_iter().take(room));
        q.len() > before
    }

    pub fn take(&self) -> Vec<LaunchRequest> {
        let mut q = self.0.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut *q)
    }
}

/// Drains pending CLI / URI launch requests. Not in `ALLOWED_WHILE_LOCKED`: runs only after unlock.
#[tauri::command]
pub fn launch_take(state: tauri::State<'_, LaunchQueue>) -> Vec<LaunchRequest> {
    state.take()
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn is_safe_token(s: &str) -> bool {
    !s.is_empty() && !s.chars().any(|c| c.is_control() || c.is_whitespace())
}

fn is_safe_host(host: &str) -> bool {
    is_safe_token(host)
        && !host.starts_with('-')
        && !host
            .chars()
            .any(|c| matches!(c, '/' | '\\' | '@' | '[' | ']'))
}

fn is_safe_path(path: &str) -> bool {
    !path.is_empty() && !path.chars().any(|c| c.is_control())
}

fn parse_port(s: &str) -> Option<u16> {
    if s.is_empty() || s.len() > 5 || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let port: u16 = s.parse().ok()?;
    (port >= 1).then_some(port)
}

/// Parses `[user@]host[:port]` (IPv6 bracketed as `[::1]`).
fn parse_authority(
    authority: &str,
    allow_userinfo: bool,
) -> Option<(Option<String>, String, Option<u16>)> {
    let (userinfo, hostport) = match authority.rsplit_once('@') {
        Some((u, hp)) => {
            if !allow_userinfo {
                return None;
            }
            (Some(u), hp)
        }
        None => (None, authority),
    };

    let username = match userinfo {
        Some(u) => {
            // Never accept plaintext passwords embedded in a URI (`user:pass@host`).
            let user_only = u.split_once(':').map_or(u, |(name, _)| name);
            let decoded = percent_decode(user_only)?;
            if !is_safe_token(&decoded) {
                return None;
            }
            Some(decoded)
        }
        None => None,
    };

    let (host, port) = if let Some(rest) = hostport.strip_prefix('[') {
        let (h, after) = rest.split_once(']')?;
        let port = if after.is_empty() {
            None
        } else {
            let p = after.strip_prefix(':')?;
            Some(parse_port(p)?)
        };
        (h, port)
    } else if let Some((h, p)) = hostport.split_once(':') {
        if h.contains(':') || p.contains(':') {
            return None;
        }
        (h, Some(parse_port(p)?))
    } else {
        (hostport, None)
    };

    if !is_safe_host(host) {
        return None;
    }
    Some((username, host.to_string(), port))
}

/// Parses an `ssh://`, `sftp://`, `ftp://`, `ftps://`, `ftpes://`, or `telnet://` URI.
pub fn parse_uri(raw: &str) -> Option<LaunchRequest> {
    if raw.chars().any(|c| c.is_control()) {
        return None;
    }
    let s = raw.trim();
    let (scheme_raw, rest) = s.split_once("://")?;
    let scheme = scheme_raw.to_ascii_lowercase();
    if !matches!(
        scheme.as_str(),
        "ssh" | "sftp" | "ftp" | "ftps" | "ftpes" | "telnet"
    ) {
        return None;
    }

    // Strip query / fragment before splitting authority and path.
    let no_frag = rest.split_once('#').map_or(rest, |(a, _)| a);
    let no_query = no_frag.split_once('?').map_or(no_frag, |(a, _)| a);

    let (authority, path_raw) = match no_query.find('/') {
        Some(idx) => (&no_query[..idx], Some(&no_query[idx..])),
        None => (no_query, None),
    };

    let allow_userinfo = scheme != "telnet";
    let (username, host, port_opt) = parse_authority(authority, allow_userinfo)?;

    let remote_path = match path_raw {
        Some(p) if !p.is_empty() => {
            let decoded = percent_decode(p)?;
            if !is_safe_path(&decoded) {
                return None;
            }
            Some(decoded)
        }
        _ => None,
    };

    match scheme.as_str() {
        "ssh" => Some(LaunchRequest::Ssh {
            host,
            port: port_opt.unwrap_or(22),
            port_given: port_opt.is_some(),
            username,
            key_path: None,
            sftp: false,
            remote_path: None,
        }),
        "sftp" => Some(LaunchRequest::Ssh {
            host,
            port: port_opt.unwrap_or(22),
            port_given: port_opt.is_some(),
            username,
            key_path: None,
            sftp: true,
            remote_path,
        }),
        "ftp" | "ftps" | "ftpes" => {
            let default_port = if scheme == "ftps" { 990 } else { 21 };
            Some(LaunchRequest::Ftp {
                protocol: scheme,
                host,
                port: port_opt.unwrap_or(default_port),
                port_given: port_opt.is_some(),
                username,
                remote_path,
            })
        }
        "telnet" => Some(LaunchRequest::Telnet {
            host,
            port: port_opt.unwrap_or(23),
            port_given: port_opt.is_some(),
        }),
        _ => None,
    }
}

/// Parses CLI arguments (excluding argv[0]) into zero or more launch requests.
///
/// Supported forms:
/// - `ssh://...`, `sftp://...`, `ftp://...`, `ftps://...`, `ftpes://...`, `telnet://...`
/// - `--profile <name>` / `-P <name>` / `--profile=<name>` (with optional `--sftp`)
/// - `--local`
/// - `[ssh|sftp] [-p port] [-i key] [-l user] [--sftp] [user@]host[:port]`
pub fn parse_args<I, S>(args: I) -> Vec<LaunchRequest>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let tokens: Vec<String> = args.into_iter().map(|s| s.as_ref().to_string()).collect();
    let mut out = Vec::new();
    let mut sftp = false;
    let mut local = false;
    let mut profile: Option<String> = None;
    let mut flag_port: Option<u16> = None;
    let mut flag_user: Option<String> = None;
    let mut key_path: Option<String> = None;
    let mut positional: Vec<String> = Vec::new();
    let mut after_double_dash = false;

    let mut i = 0;
    while i < tokens.len() {
        let tok = tokens[i].as_str();
        i += 1;

        if !after_double_dash {
            if tok == "--" {
                after_double_dash = true;
                continue;
            }
            if matches!(tok, "--minimized" | "--tray" | "--autostart") || tok.starts_with("-psn_") {
                continue;
            }
            if tok == "--sftp" {
                sftp = true;
                continue;
            }
            if tok == "--local" {
                local = true;
                continue;
            }
            if let Some(val) = tok.strip_prefix("--profile=") {
                if !val.trim().is_empty() {
                    profile = Some(val.trim().to_string());
                }
                continue;
            }
            if tok == "--profile" || tok == "-P" {
                if let Some(val) = tokens.get(i) {
                    i += 1;
                    if !val.trim().is_empty() {
                        profile = Some(val.trim().to_string());
                    }
                }
                continue;
            }
            if let Some(val) = tok.strip_prefix("-p") {
                let raw = if val.is_empty() {
                    let Some(next) = tokens.get(i) else {
                        return out;
                    };
                    i += 1;
                    next.as_str()
                } else {
                    val
                };
                match parse_port(raw) {
                    Some(p) => flag_port = Some(p),
                    None => return out,
                }
                continue;
            }
            if let Some(val) = tok.strip_prefix("-l") {
                let raw = if val.is_empty() {
                    let Some(next) = tokens.get(i) else {
                        return out;
                    };
                    i += 1;
                    next.as_str()
                } else {
                    val
                };
                if is_safe_token(raw) {
                    flag_user = Some(raw.to_string());
                } else {
                    return out;
                }
                continue;
            }
            if let Some(val) = tok.strip_prefix("-i") {
                let raw = if val.is_empty() {
                    let Some(next) = tokens.get(i) else {
                        return out;
                    };
                    i += 1;
                    next.as_str()
                } else {
                    val
                };
                if is_safe_path(raw) {
                    key_path = Some(raw.to_string());
                } else {
                    return out;
                }
                continue;
            }
            // Ignore unknown flags (e.g. WebView / OS injected flags).
            if tok.starts_with('-') {
                continue;
            }
        }

        if let Some(uri_req) = parse_uri(tok) {
            out.push(uri_req);
            continue;
        }
        positional.push(tok.to_string());
    }

    if local {
        out.push(LaunchRequest::Local);
    }

    if let Some(name) = profile {
        out.push(LaunchRequest::Profile { name, sftp });
    }

    // Optional leading subcommand: `ssh ...` or `sftp ...`
    let mut pos = positional.as_slice();
    if let Some((first, rest)) = pos.split_first() {
        if first.eq_ignore_ascii_case("ssh") && !rest.is_empty() {
            pos = rest;
        } else if first.eq_ignore_ascii_case("sftp") && !rest.is_empty() {
            sftp = true;
            pos = rest;
        }
    }

    if let [target] = pos
        && let Some((user, host, port_opt)) = parse_authority(target, true)
    {
        // Reject conflicting user/port between flag and target.
        if (flag_port.is_some() && port_opt.is_some()) || (flag_user.is_some() && user.is_some()) {
            return out;
        }
        let port = flag_port.or(port_opt).unwrap_or(22);
        let port_given = flag_port.is_some() || port_opt.is_some();
        out.push(LaunchRequest::Ssh {
            host,
            port,
            port_given,
            username: user.or(flag_user),
            key_path,
            sftp,
            remote_path: None,
        });
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ssh_and_sftp_uris() {
        assert_eq!(
            parse_uri("ssh://alice@web.example.com:2222"),
            Some(LaunchRequest::Ssh {
                host: "web.example.com".into(),
                port: 2222,
                port_given: true,
                username: Some("alice".into()),
                key_path: None,
                sftp: false,
                remote_path: None,
            })
        );
        assert_eq!(
            parse_uri("SFTP://deploy@[2001:db8::1]:2200/var/www/my%20app"),
            Some(LaunchRequest::Ssh {
                host: "2001:db8::1".into(),
                port: 2200,
                port_given: true,
                username: Some("deploy".into()),
                key_path: None,
                sftp: true,
                remote_path: Some("/var/www/my app".into()),
            })
        );
        // Plaintext password in URI is stripped and never kept.
        assert_eq!(
            parse_uri("ssh://alice:hunter2@host.local"),
            Some(LaunchRequest::Ssh {
                host: "host.local".into(),
                port: 22,
                port_given: false,
                username: Some("alice".into()),
                key_path: None,
                sftp: false,
                remote_path: None,
            })
        );
    }

    #[test]
    fn parses_ftp_and_telnet_uris() {
        assert_eq!(
            parse_uri("ftps://user@files.example.com/pub"),
            Some(LaunchRequest::Ftp {
                protocol: "ftps".into(),
                host: "files.example.com".into(),
                port: 990,
                port_given: false,
                username: Some("user".into()),
                remote_path: Some("/pub".into()),
            })
        );
        assert_eq!(
            parse_uri("telnet://switch.lan:2323"),
            Some(LaunchRequest::Telnet {
                host: "switch.lan".into(),
                port: 2323,
                port_given: true,
            })
        );
        // Telnet URI rejects userinfo.
        assert_eq!(parse_uri("telnet://user@switch.lan"), None);
    }

    #[test]
    fn rejects_malformed_or_unsafe_uris() {
        for bad in [
            "",
            "http://example.com",
            "javascript:alert(1)",
            "ssh://",
            "ssh://-oProxyCommand=calc",
            "ssh://host:0",
            "ssh://host:99999",
            "ssh://host:abc",
            "ssh://bad host",
            "ssh://user@host\r\n",
            "sftp://user@host/bad%00path",
            "ssh://:pass@host",
        ] {
            assert_eq!(parse_uri(bad), None, "{bad}");
        }
    }

    #[test]
    fn parses_cli_flags_and_targets() {
        assert_eq!(
            parse_args(["--profile", "prod-web", "--sftp"]),
            vec![LaunchRequest::Profile {
                name: "prod-web".into(),
                sftp: true,
            }]
        );
        assert_eq!(
            parse_args(["-P", "db-1"]),
            vec![LaunchRequest::Profile {
                name: "db-1".into(),
                sftp: false,
            }]
        );
        assert_eq!(parse_args(["--local"]), vec![LaunchRequest::Local]);
        assert_eq!(
            parse_args([
                "ssh",
                "-p",
                "2222",
                "-i",
                "~/.ssh/id_ed25519",
                "-l",
                "root",
                "10.0.0.5"
            ]),
            vec![LaunchRequest::Ssh {
                host: "10.0.0.5".into(),
                port: 2222,
                port_given: true,
                username: Some("root".into()),
                key_path: Some("~/.ssh/id_ed25519".into()),
                sftp: false,
                remote_path: None,
            }]
        );
        assert_eq!(
            parse_args(["sftp", "deploy@web.example:2200"]),
            vec![LaunchRequest::Ssh {
                host: "web.example".into(),
                port: 2200,
                port_given: true,
                username: Some("deploy".into()),
                key_path: None,
                sftp: true,
                remote_path: None,
            }]
        );
        // Ignores startup / OS flags cleanly.
        assert_eq!(
            parse_args(["--autostart", "--minimized", "-psn_0_12345"]),
            Vec::<LaunchRequest>::new()
        );
        // Rejects conflicting port flags.
        assert_eq!(
            parse_args(["-p", "2222", "root@host:2200"]),
            Vec::<LaunchRequest>::new()
        );
        // Rejects invalid ports, control chars in key path, and conflicting -l user.
        assert_eq!(
            parse_args(["-p", "0", "root@host"]),
            Vec::<LaunchRequest>::new()
        );
        assert_eq!(
            parse_args(["-p", "70000", "root@host"]),
            Vec::<LaunchRequest>::new()
        );
        assert_eq!(
            parse_args(["-i", "/tmp/bad\nkey", "root@host"]),
            Vec::<LaunchRequest>::new()
        );
        assert_eq!(
            parse_args(["-l", "alice", "bob@host"]),
            Vec::<LaunchRequest>::new()
        );
        // Percent-encoded control chars in username or host are rejected.
        assert_eq!(parse_uri("ssh://alice%0d%0a@host"), None);
        assert_eq!(
            parse_uri("ssh://alice%40corp@bastion.local"),
            Some(LaunchRequest::Ssh {
                host: "bastion.local".into(),
                port: 22,
                port_given: false,
                username: Some("alice@corp".into()),
                key_path: None,
                sftp: false,
                remote_path: None,
            })
        );
        // Empty --profile is ignored; Windows key path works.
        assert_eq!(
            parse_args(["--profile", "   "]),
            Vec::<LaunchRequest>::new()
        );
        assert_eq!(
            parse_args(["-i", r"C:\Users\me\.ssh\id_ed25519", "admin@10.0.0.1"]),
            vec![LaunchRequest::Ssh {
                host: "10.0.0.1".into(),
                port: 22,
                port_given: false,
                username: Some("admin".into()),
                key_path: Some(r"C:\Users\me\.ssh\id_ed25519".into()),
                sftp: false,
                remote_path: None,
            }]
        );
    }

    #[test]
    fn queue_caps_and_drains() {
        let q = LaunchQueue::default();
        assert!(!q.push(vec![]));
        let many: Vec<_> = (0..50).map(|_| LaunchRequest::Local).collect();
        assert!(q.push(many));
        assert_eq!(q.take().len(), MAX_QUEUED);
        assert!(q.take().is_empty());
    }
}
