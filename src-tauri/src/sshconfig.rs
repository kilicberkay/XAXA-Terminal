//! ~/.ssh/config import (read-only): Host entries without wildcards and their basic settings.
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::forward::{ForwardKind, ForwardSpec};
use crate::types::CmdResult;

const MAX_INCLUDE_DEPTH: usize = 5;
/// Size cap for the main config and each included file.
const MAX_CONFIG_BYTES: u64 = 4 << 20;
/// Each alias is resolved against every block: the cap keeps a huge config from costing quadratic time.
const MAX_ALIASES: usize = 2000;
/// Same limit as profile validation.
const MAX_TUNNELS: usize = 20;

const SKIP_PROXY_COMMAND: &str = "proxyCommand";
const SKIP_FORWARD_UNSUPPORTED: &str = "forwardUnsupported";
const SKIP_FORWARD_INVALID: &str = "forwardInvalid";

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigHost {
    pub alias: String,
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub key_path: Option<String>,
    /// Raw ProxyJump value (except `none`) or one mapped from an `ssh -W %h:%p` ProxyCommand;
    /// linking it to a profile happens in the UI.
    pub proxy_jump: Option<String>,
    /// Raw ProxyCommand value (except `none` or one mapped to `proxy_jump`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proxy_command: Option<String>,
    /// LocalForward / RemoteForward / DynamicForward lines as saved profile tunnels.
    pub tunnels: Vec<ForwardSpec>,
    /// `ForwardX11 yes`; trusted (`ForwardX11Trusted yes`) only together with it
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub forward_x11: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub forward_x11_trusted: bool,
    /// Settings not imported, one reason per line: [`SKIP_PROXY_COMMAND`], [`SKIP_FORWARD_UNSUPPORTED`]
    /// or [`SKIP_FORWARD_INVALID`]; the UI translates them.
    pub skipped: Vec<&'static str>,
}

#[tauri::command]
pub async fn ssh_config_hosts(app: AppHandle) -> CmdResult<Vec<SshConfigHost>> {
    let home = app
        .path()
        .home_dir()
        .map_err(|e| crate::err!("err.fs.home", error = e))?;
    tauri::async_runtime::spawn_blocking(move || read_config(&home))
        .await
        .map_err(|e| crate::err!("err.sshconfig.read", error = e))?
}

fn read_config(home: &Path) -> CmdResult<Vec<SshConfigHost>> {
    let path = home.join(".ssh").join("config");
    let bytes = match crate::types::read_bytes_capped(&path, MAX_CONFIG_BYTES) {
        Ok(b) => b,
        Err(crate::types::ReadCappedErr::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Vec::new());
        }
        Err(crate::types::ReadCappedErr::NotFile) => {
            return Err(crate::err!(
                "err.sshconfig.read",
                error = "err.sshconfig.notFile"
            ));
        }
        Err(crate::types::ReadCappedErr::TooBig) => return Err("err.sftp.tooBig".into()),
        Err(crate::types::ReadCappedErr::Io(e)) => {
            return Err(crate::err!("err.sshconfig.read", error = e));
        }
    };
    // OpenSSH works on bytes: a non-UTF-8 comment must not invalidate the whole file.
    Ok(parse_config(
        &String::from_utf8_lossy(&bytes),
        home,
        std::fs::canonicalize(&path).ok(),
    ))
}

/// Settings block: every pattern list in `conds` must match (AND for nested Include context).
struct Block {
    conds: Vec<Vec<String>>,
    opts: Vec<(String, Vec<String>)>,
}

struct Parser<'a> {
    home: &'a Path,
    blocks: Vec<Block>,
    aliases: Vec<String>,
    /// Files currently being read (cycle prevention).
    stack: Vec<PathBuf>,
    /// Total number of included files (guards against exponential fan-out).
    included: usize,
}

fn parse_config(text: &str, home: &Path, self_path: Option<PathBuf>) -> Vec<SshConfigHost> {
    let mut p = Parser {
        home,
        blocks: Vec::new(),
        aliases: Vec::new(),
        stack: self_path.into_iter().collect(),
        included: 0,
    };
    p.parse(text, &[], 0);
    // OpenSSH name comparison is case-insensitive (see wildcard); aliases contain no wildcards.
    let mut seen = std::collections::HashSet::new();
    p.aliases
        .iter()
        .filter(|a| seen.insert(a.to_lowercase()))
        .filter_map(|a| p.resolve(a))
        .collect()
}

impl Parser<'_> {
    fn parse(&mut self, text: &str, outer: &[Vec<String>], depth: usize) {
        // A UTF-8 BOM would otherwise glue onto the first keyword and drop the first Host line.
        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
        self.blocks.push(Block {
            conds: outer.to_vec(),
            opts: Vec::new(),
        });
        // Match blocks other than `Match all` are unsupported: skipped until the next Host line.
        let mut skip = false;
        for line in text.lines() {
            let Some((key, args)) = split_line(line) else {
                continue;
            };
            match key.as_str() {
                "host" => {
                    skip = false;
                    // In an Include inside Host, only names that also match the outer block are real entries.
                    let room = MAX_ALIASES.saturating_sub(self.aliases.len());
                    self.aliases.extend(
                        args.iter()
                            .filter(|a| !a.contains(['*', '?', '!']))
                            .filter(|a| outer.iter().all(|c| host_matches(c, a)))
                            .take(room)
                            .cloned(),
                    );
                    let mut conds = outer.to_vec();
                    conds.push(args);
                    self.blocks.push(Block {
                        conds,
                        opts: Vec::new(),
                    });
                }
                "match" if matches!(args.as_slice(), [a] if a.eq_ignore_ascii_case("all")) => {
                    skip = false;
                    let mut conds = outer.to_vec();
                    conds.push(vec!["*".into()]);
                    self.blocks.push(Block {
                        conds,
                        opts: Vec::new(),
                    });
                }
                "match" => skip = true,
                _ if skip => {}
                "include" => {
                    let ctx = self
                        .blocks
                        .last()
                        .map(|b| b.conds.clone())
                        .unwrap_or_default();
                    for pattern in &args {
                        for file in self.include_files(pattern) {
                            self.include(&file, &ctx, depth);
                        }
                    }
                    // After Include, the outer Host context is restored.
                    self.blocks.push(Block {
                        conds: ctx,
                        opts: Vec::new(),
                    });
                }
                _ => {
                    let args = match command_text(&key, line) {
                        Some(command) if !args.is_empty() => vec![command],
                        _ => args,
                    };
                    if let (false, Some(b)) = (args.is_empty(), self.blocks.last_mut()) {
                        b.opts.push((key, args));
                    }
                }
            }
        }
    }

    fn include(&mut self, file: &Path, ctx: &[Vec<String>], depth: usize) {
        const MAX_INCLUDE_FILES: usize = 64;
        if depth + 1 > MAX_INCLUDE_DEPTH || self.included >= MAX_INCLUDE_FILES {
            return;
        }
        let Ok(real) = std::fs::canonicalize(file) else {
            return;
        };
        if self.stack.contains(&real) {
            return;
        }
        // Special files (/dev/zero, FIFO) and oversized files are skipped.
        let Ok(bytes) = crate::types::read_bytes_capped(&real, MAX_CONFIG_BYTES) else {
            return;
        };
        self.included += 1;
        self.stack.push(real);
        self.parse(&String::from_utf8_lossy(&bytes), ctx, depth + 1);
        self.stack.pop();
    }

    /// Relative paths are under ~/.ssh/; wildcards are only supported in the file name part.
    fn include_files(&self, pattern: &str) -> Vec<PathBuf> {
        let path = expand_tilde(pattern, self.home);
        let path = if path.is_absolute() {
            path
        } else {
            self.home.join(".ssh").join(path)
        };
        // Reading a UNC path makes Windows authenticate to that server (NTLM hash leak).
        if crate::profiles::is_unc_path(&path.to_string_lossy()) {
            return Vec::new();
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            return Vec::new();
        };
        if !name.contains(['*', '?']) {
            return vec![path];
        }
        let Some(dir) = path
            .parent()
            .filter(|d| !d.to_string_lossy().contains(['*', '?']))
        else {
            return Vec::new();
        };
        let Ok(rd) = std::fs::read_dir(dir) else {
            return Vec::new();
        };
        let mut files: Vec<PathBuf> = rd
            .flatten()
            .filter(|e| {
                let n = e.file_name();
                let n = n.to_string_lossy();
                // File names are case-sensitive on Linux.
                let matched = if cfg!(any(windows, target_os = "macos")) {
                    wildcard(name, &n)
                } else {
                    glob(name, &n)
                };
                (name.starts_with('.') || !n.starts_with('.')) && matched
            })
            .map(|e| e.path())
            .collect();
        files.sort();
        files
    }

    /// Like OpenSSH: the first value found in matching blocks, in file order, wins.
    fn resolve(&self, alias: &str) -> Option<SshConfigHost> {
        // Matched once per alias: every option lookup below walks these blocks again.
        let matching: Vec<&Block> = self
            .blocks
            .iter()
            .filter(|b| b.conds.iter().all(|c| host_matches(c, alias)))
            .collect();
        let opts = || matching.iter().flat_map(|b| &b.opts);
        let get = |key: &str| opts().find(|(k, _)| k == key).map(|(_, v)| v[0].clone());
        // %% is split off first: "%%h" stays a literal "%h".
        let host = get("hostname").map_or_else(
            || alias.to_string(),
            |h| {
                h.split("%%")
                    .map(|p| p.replace("%h", alias))
                    .collect::<Vec<_>>()
                    .join("%")
            },
        );
        if !crate::ssh::valid_host(&host) {
            return None;
        }
        let port = match get("port") {
            None => 22,
            Some(p) => p.parse::<u16>().ok().filter(|p| *p > 0)?,
        };
        let username = get("user");
        let local_user = || {
            std::env::var("USER")
                .or_else(|_| std::env::var("USERNAME"))
                .ok()
        };
        let key_path = get("identityfile")
            .filter(|f| !f.eq_ignore_ascii_case("none"))
            // OpenSSH tokens; a path with an unknown token is not imported. Expanded before `~`, so a `%` in
            // the home path is not read as a token.
            .and_then(|f| {
                expand_tokens(&f, |t| match t {
                    'd' => Some(self.home.to_string_lossy().into_owned()),
                    'h' => Some(host.clone()),
                    'n' => Some(alias.to_string()),
                    'p' => Some(port.to_string()),
                    'r' => username.clone().or_else(local_user),
                    'u' => local_user(),
                    _ => None,
                })
            })
            .map(|f| expand_tilde(&f, self.home).to_string_lossy().into_owned())
            // Reading a UNC key path makes Windows authenticate to that server (NTLM hash leak).
            .filter(|f| !crate::profiles::is_unc_path(f));
        let mut skipped = Vec::new();
        // Like OpenSSH: ProxyJump and ProxyCommand exclude each other and the first one set wins (`none` too).
        let (mut proxy_jump, mut proxy_command) = (None, None);
        match opts().find(|(k, _)| k == "proxyjump" || k == "proxycommand") {
            Some((k, v)) if k == "proxyjump" => {
                proxy_jump = Some(v[0].clone()).filter(|v| !v.eq_ignore_ascii_case("none"));
            }
            Some((_, v)) => {
                if let Some(j) = proxy_command_jump(&split_args(&v[0]).0) {
                    proxy_jump = Some(j).filter(|v| !v.eq_ignore_ascii_case("none"));
                } else {
                    let mut cmd = v[0].clone();
                    if crate::ssh::valid_host(alias) && !alias.starts_with('-') {
                        // The name as typed is known only here
                        let parts = cmd.split("%%").map(|p| p.replace("%n", alias));
                        cmd = parts.collect::<Vec<_>>().join("%%");
                    }
                    if cmd.chars().count() <= 512
                        && !cmd.chars().any(|c| matches!(c, '\0' | '\r' | '\n'))
                    {
                        proxy_command = Some(cmd);
                    } else {
                        skipped.push(SKIP_PROXY_COMMAND);
                    }
                }
            }
            None => {}
        }
        let mut tunnels: Vec<ForwardSpec> = Vec::new();
        if !get("clearallforwardings").is_some_and(|v| v.eq_ignore_ascii_case("yes")) {
            for (k, v) in opts() {
                let kind = match k.as_str() {
                    "localforward" => ForwardKind::Local,
                    "remoteforward" => ForwardKind::Remote,
                    "dynamicforward" => ForwardKind::Dynamic,
                    _ => continue,
                };
                match parse_forward(kind, v) {
                    // OpenSSH drops exact duplicates (e.g. the same line under `Host x` and `Host *`).
                    Ok(t) if tunnels.contains(&t) => {}
                    Ok(_) if tunnels.len() >= MAX_TUNNELS => skipped.push(SKIP_FORWARD_UNSUPPORTED),
                    Ok(t) => tunnels.push(t),
                    Err(reason) => skipped.push(reason),
                }
            }
        }
        // OpenSSH accepts `true` as a synonym of `yes`.
        let yes = |key: &str| {
            get(key)
                .is_some_and(|v| v.eq_ignore_ascii_case("yes") || v.eq_ignore_ascii_case("true"))
        };
        let forward_x11 = yes("forwardx11");
        Some(SshConfigHost {
            alias: alias.to_string(),
            host,
            port,
            username,
            key_path,
            proxy_jump,
            proxy_command,
            tunnels,
            forward_x11,
            forward_x11_trusted: forward_x11 && yes("forwardx11trusted"),
            skipped,
        })
    }
}

/// ProxyCommand as a ProxyJump value: `[user@]host[:port]` from `[exec] ssh [-q] [-x] [-T] [-p port]
/// [-l user] -W %h:%p [user@]host` (options in any order, grouped or attached like getopt); `none` is
/// returned as is. None for any other command.
fn proxy_command_jump(args: &[String]) -> Option<String> {
    if let [v] = args
        && v.eq_ignore_ascii_case("none")
    {
        return Some(v.clone());
    }
    let args = args.strip_prefix(&["exec".to_string()]).unwrap_or(args);
    let (prog, rest) = args.split_first()?;
    let name = prog.rsplit(['/', '\\']).next()?;
    if !name.eq_ignore_ascii_case("ssh") && !name.eq_ignore_ascii_case("ssh.exe") {
        return None;
    }
    let (mut target, mut port, mut user, mut dest) = (None, None, None, None);
    let mut it = rest.iter();
    while let Some(a) = it.next() {
        let Some(flags) = a.strip_prefix('-').filter(|f| !f.is_empty()) else {
            // A second operand would be a remote command (`ssh bastion nc %h %p`).
            if dest.replace(a.as_str()).is_some() {
                return None;
            }
            continue;
        };
        for (i, c) in flags.char_indices() {
            if matches!(c, 'q' | 'x' | 'T') {
                continue;
            }
            let attached = &flags[i + c.len_utf8()..];
            let value = if attached.is_empty() {
                it.next()?.as_str()
            } else {
                attached
            };
            match c {
                'W' => target = Some(value),
                'p' => port = Some(value.parse::<u16>().ok().filter(|p| *p > 0)?),
                'l' => user = Some(value),
                _ => return None,
            }
            break;
        }
    }
    if !matches!(target, Some("%h:%p" | "[%h]:%p")) {
        return None;
    }
    let (dest_user, host) = match dest?.rsplit_once('@') {
        Some((u, h)) => (Some(u), h),
        None => (None, dest?),
    };
    // `-l` wins over `user@`, as in ssh(1).
    let user = user.or(dest_user);
    // Tokens and shell syntax (`%r`, `$VAR`, `;`...) are not resolved here: such a command is not mapped.
    const SHELL: [char; 10] = ['%', '$', ';', '|', '&', '<', '>', '(', ')', '`'];
    let bad_user = |u: &str| {
        u.is_empty()
            || u.contains(SHELL)
            || u.contains([',', '@', ':'])
            || u.contains(char::is_whitespace)
    };
    let ipv6 = host.parse::<std::net::Ipv6Addr>().is_ok();
    if !crate::ssh::valid_host(host)
        || host.contains(SHELL)
        || (host.contains(':') && !ipv6)
        || user.is_some_and(bad_user)
    {
        return None;
    }
    let host = if ipv6 {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    let user = user.map_or_else(String::new, |u| format!("{u}@"));
    let port = port.map_or_else(String::new, |p| format!(":{p}"));
    Some(format!("{user}{host}{port}"))
}

/// One `LocalForward` / `RemoteForward` / `DynamicForward` line, parsed like OpenSSH `parse_forward`:
/// the two arguments are joined with `:`, `[...]` fields are literal (IPv6), `\` escapes a character, and
/// a field with `/` is a unix socket path (unsupported; OpenSSH reads `host/port` as a path too).
fn parse_forward(kind: ForwardKind, args: &[String]) -> Result<ForwardSpec, &'static str> {
    let (spec, dynamic) = match (kind, args) {
        // RemoteForward with only a port is a reverse SOCKS proxy.
        (ForwardKind::Dynamic | ForwardKind::Remote, [a]) => (a.clone(), true),
        (ForwardKind::Local | ForwardKind::Remote, [a, b]) => (format!("{a}:{b}"), false),
        _ => return Err(SKIP_FORWARD_INVALID),
    };
    let fields = forward_fields(&spec).ok_or(SKIP_FORWARD_INVALID)?;
    if fields.iter().any(|(_, path)| *path) {
        return Err(SKIP_FORWARD_UNSUPPORTED);
    }
    let f: Vec<&str> = fields.iter().map(|(s, _)| s.as_str()).collect();
    let (bind, bind_port, dest) = match (dynamic, f.as_slice()) {
        (true, [p]) => (None, *p, None),
        (true, [b, p]) => (Some(*b), *p, None),
        (false, [p, h, dp]) => (None, *p, Some((*h, *dp))),
        (false, [b, p, h, dp]) => (Some(*b), *p, Some((*h, *dp))),
        _ => return Err(SKIP_FORWARD_INVALID),
    };
    if dynamic && kind == ForwardKind::Remote {
        return Err(SKIP_FORWARD_UNSUPPORTED);
    }
    // Port 0 (a server-chosen -R port) is not accepted by the tunnel form either.
    let port = |p: &str| {
        p.parse::<u16>()
            .ok()
            .filter(|p| *p > 0)
            .map(u32::from)
            .ok_or(SKIP_FORWARD_INVALID)
    };
    // As in OpenSSH: no address = loopback (GatewayPorts is not read), `*` or empty = all interfaces.
    let bind_ip = match bind {
        None => std::net::IpAddr::from([127, 0, 0, 1]),
        Some("" | "*") => std::net::IpAddr::from([0, 0, 0, 0]),
        Some(h) => crate::forward::parse_bind_host(h).ok_or(SKIP_FORWARD_INVALID)?,
    };
    // SOCKS only on loopback: the same rule as the tunnel form and forward_start.
    if kind == ForwardKind::Dynamic && !bind_ip.is_loopback() {
        return Err(SKIP_FORWARD_UNSUPPORTED);
    }
    let (dest_host, dest_port) = match dest {
        Some((h, p)) if crate::ssh::valid_host(h) => (Some(h.to_string()), Some(port(p)?)),
        Some(_) => return Err(SKIP_FORWARD_INVALID),
        None => (None, None),
    };
    Ok(ForwardSpec {
        kind,
        bind_host: bind_ip.to_string(),
        bind_port: port(bind_port)?,
        dest_host,
        dest_port,
    })
}

/// OpenSSH `parse_fwd_field` over a whole spec: at most 4 `(text, is_path)` fields.
fn forward_fields(spec: &str) -> Option<Vec<(String, bool)>> {
    let mut out = Vec::new();
    let mut chars = spec.trim_start().chars().peekable();
    while chars.peek().is_some() {
        if out.len() == 4 {
            return None;
        }
        let (mut field, mut path) = (String::new(), false);
        if chars.next_if_eq(&'[').is_some() {
            loop {
                match chars.next()? {
                    ']' => break,
                    c => {
                        path |= c == '/';
                        field.push(c);
                    }
                }
            }
            if !matches!(chars.next(), None | Some(':')) {
                return None;
            }
        } else {
            while let Some(c) = chars.next() {
                match c {
                    '\\' => field.push(chars.next()?),
                    ':' => break,
                    c => {
                        path |= c == '/';
                        field.push(c);
                    }
                }
            }
        }
        out.push((field, path));
    }
    Some(out)
}

/// `Key value` or `Key=value`: the key and the text after it.
fn key_value(line: &str) -> (&str, &str) {
    let line = line.trim();
    let end = line
        .find(|c: char| c.is_whitespace() || c == '=')
        .unwrap_or(line.len());
    let (key, rest) = line.split_at(end);
    let rest = rest.trim_start();
    (key, rest.strip_prefix('=').unwrap_or(rest))
}

/// The key (in lower case) and its arguments; None for an empty line or a comment.
fn split_line(line: &str) -> Option<(String, Vec<String>)> {
    let (key, rest) = key_value(line);
    if line.trim().is_empty() || key.starts_with('#') {
        return None;
    }
    Some((key.to_ascii_lowercase(), split_args(rest).0))
}

/// A ProxyCommand as written: its quotes are part of the command and are read when it runs. None for other keys.
fn command_text(key: &str, line: &str) -> Option<String> {
    let (_, rest) = key_value(line);
    (key == "proxycommand").then(|| rest[..split_args(rest).1].trim().to_string())
}

/// Splits like OpenSSH: single or double quotes, a backslash before a quote or (outside quotes) a space, comments.
/// `\\` stays as written, so that Windows network paths are recognized. Second value: where a comment starts, or the end.
fn split_args(rest: &str) -> (Vec<String>, usize) {
    let mut args = Vec::new();
    let (mut cur, mut in_tok, mut quote) = (String::new(), false, None);
    let mut chars = rest.char_indices().peekable();
    let mut end = rest.len();
    while let Some((i, c)) = chars.next() {
        match c {
            '\\' => {
                let escaped = chars
                    .next_if(|(_, n)| matches!(n, '"' | '\'') || (quote.is_none() && *n == ' '));
                cur.push(escaped.map_or(c, |(_, n)| n));
                in_tok = true;
            }
            '"' | '\'' if quote.is_none() => {
                quote = Some(c);
                in_tok = true;
            }
            c if quote == Some(c) => quote = None,
            c if c.is_whitespace() && quote.is_none() => {
                if in_tok {
                    args.push(std::mem::take(&mut cur));
                    in_tok = false;
                }
            }
            '#' if quote.is_none() && !in_tok => {
                end = i;
                break;
            }
            c => {
                cur.push(c);
                in_tok = true;
            }
        }
    }
    if in_tok {
        args.push(cur);
    }
    (args, end)
}

fn expand_tilde(p: &str, home: &Path) -> PathBuf {
    match p.strip_prefix('~') {
        Some("") => home.to_path_buf(),
        Some(rest) if rest.starts_with(['/', '\\']) => home.join(&rest[1..]),
        _ => PathBuf::from(p),
    }
}

/// Host pattern list: at least one positive pattern must match and no `!` pattern may match.
fn host_matches(patterns: &[String], alias: &str) -> bool {
    let mut ok = false;
    for p in patterns {
        match p.strip_prefix('!') {
            Some(neg) if wildcard(neg, alias) => return false,
            Some(_) => {}
            None => ok |= wildcard(p, alias),
        }
    }
    ok
}

/// Expands `%x` tokens (`%%` → `%`); None on an unknown token or a trailing lone `%`.
fn expand_tokens(s: &str, value: impl Fn(char) -> Option<String>) -> Option<String> {
    let mut out = String::with_capacity(s.len());
    let mut it = s.chars();
    while let Some(c) = it.next() {
        if c != '%' {
            out.push(c);
            continue;
        }
        match it.next()? {
            '%' => out.push('%'),
            t => out.push_str(&value(t)?),
        }
    }
    Some(out)
}

/// `*` and `?` wildcards, case-insensitive.
fn wildcard(pattern: &str, text: &str) -> bool {
    glob(&pattern.to_lowercase(), &text.to_lowercase())
}

/// `*` and `?` wildcards, case-sensitive.
pub(crate) fn glob(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let s: Vec<char> = text.chars().collect();
    let (mut i, mut j, mut star, mut mark) = (0, 0, None, 0);
    while j < s.len() {
        if i < p.len() && p[i] == '*' {
            star = Some(i);
            mark = j;
            i += 1;
        } else if i < p.len() && (p[i] == '?' || p[i] == s[j]) {
            i += 1;
            j += 1;
        } else if let Some(si) = star {
            i = si + 1;
            mark += 1;
            j = mark;
        } else {
            return false;
        }
    }
    p[i..].iter().all(|&c| c == '*')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn random_inputs_ssh_config() {
        let sample = b"web *.local !bad\nHostName %h.test\nLocalForward 8080 [::1]:80";
        for bytes in crate::tests::random_inputs(sample) {
            let text = format!("Host {}", String::from_utf8_lossy(&bytes));
            let hosts = parse_config(&text, Path::new("/test"), None);
            assert!(hosts.len() <= MAX_ALIASES);
            assert!(hosts.iter().all(|h| h.tunnels.len() <= MAX_TUNNELS));
        }
    }

    const FIXTURE: &str = r#"
# global
User deploy

Host web web2 *.internal !bad
    HostName %h.example.com
    Port=2222
    IdentityFile ~/.ssh/id_web

Host "db"   # comment
  hostname 192.0.2.5
  USER = postgres
  IdentityFile "~/.ssh/my key"

Match host db
  User matched

Host broken
  Port 99999

Host percent
  IdentityFile ~/.ssh/%r_key

Host web
  Port 3333
  User web-user

Host *
  Port 2200
  IdentityFile none
"#;

    fn by_alias(list: &[SshConfigHost], a: &str) -> SshConfigHost {
        list.iter().find(|h| h.alias == a).cloned().unwrap()
    }

    #[test]
    fn parses_fixture() {
        let home = Path::new("/home/u");
        let list = parse_config(FIXTURE, home, None);
        let aliases: Vec<_> = list.iter().map(|h| h.alias.as_str()).collect();
        assert_eq!(aliases, ["web", "web2", "db", "percent"]);

        let web = by_alias(&list, "web");
        assert_eq!(web.host, "web.example.com");
        assert_eq!(web.port, 2222);
        assert_eq!(web.username.as_deref(), Some("deploy"));
        assert_eq!(
            web.key_path,
            Some(home.join(".ssh/id_web").to_string_lossy().into_owned())
        );

        let db = by_alias(&list, "db");
        assert_eq!(db.host, "192.0.2.5");
        assert_eq!(db.port, 2200);
        assert_eq!(db.username.as_deref(), Some("deploy"));
        assert_eq!(
            db.key_path,
            Some(home.join(".ssh/my key").to_string_lossy().into_owned())
        );

        // %r: the user name from the config.
        let y = by_alias(&list, "percent");
        let yk = home.join(".ssh/deploy_key").to_string_lossy().into_owned();
        assert_eq!(
            (y.host.as_str(), y.port, y.key_path),
            ("percent", 2200, Some(yk))
        );
    }

    #[test]
    fn line_and_patterns() {
        assert_eq!(split_line("  # x"), None);
        assert_eq!(
            split_line("Port=22").unwrap(),
            ("port".into(), vec!["22".into()])
        );
        assert_eq!(split_line("Host a \"b c\" # d").unwrap().1, ["a", "b c"]);
        assert!(wildcard("*.ex?.com", "a.EXA.com"));
        assert!(!wildcard("*.ex?.com", "a.ex.com"));
        assert!(wildcard("*", ""));
        let pats = ["*.internal".to_string(), "!bad.internal".to_string()];
        assert!(host_matches(&pats, "a.internal"));
        assert!(!host_matches(&pats, "bad.internal"));
        assert!(!host_matches(&["!x".to_string()], "y"));
    }

    #[test]
    fn includes_with_glob_and_cycle() {
        let home = std::env::temp_dir().join(format!("xaxa-sshcfg-{}", uuid::Uuid::new_v4()));
        let ssh = home.join(".ssh");
        std::fs::create_dir_all(ssh.join("conf.d")).unwrap();
        std::fs::write(
            ssh.join("conf.d/a.conf"),
            "Host a\n  Port 2001\nInclude ~/.ssh/config\n",
        )
        .unwrap();
        std::fs::write(ssh.join("conf.d/b.conf"), "Host b\n  User bob\n").unwrap();
        std::fs::write(ssh.join("conf.d/.hidden.conf"), "Host hidden\n").unwrap();
        let main = "Include conf.d/*.conf\nHost c\n  HostName c.example\n";
        std::fs::write(ssh.join("config"), main).unwrap();

        let list = parse_config(main, &home, std::fs::canonicalize(ssh.join("config")).ok());
        let aliases: Vec<_> = list.iter().map(|h| h.alias.as_str()).collect();
        assert_eq!(aliases, ["a", "b", "c"]);
        assert_eq!(by_alias(&list, "a").port, 2001);
        assert_eq!(by_alias(&list, "b").username.as_deref(), Some("bob"));
        assert_eq!(by_alias(&list, "c").host, "c.example");
        std::fs::remove_dir_all(home).unwrap();
    }

    fn parse(text: &str) -> Vec<SshConfigHost> {
        parse_config(text, Path::new("/home/u"), None)
    }

    fn aliases(list: &[SshConfigHost]) -> Vec<&str> {
        list.iter().map(|h| h.alias.as_str()).collect()
    }

    struct TempHome(PathBuf);
    impl Drop for TempHome {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn temp_home() -> TempHome {
        let home = std::env::temp_dir().join(format!("xaxa-sshcfg-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(home.join(".ssh")).unwrap();
        TempHome(home)
    }

    #[test]
    fn wildcard_hosts_skipped_but_applied() {
        let list = parse(
            "Host *.internal web? !bad real\n  User u1\nHost * !real\n  Port 2000\nHost ?ab\n  User u2\nHost\n  Port 1\n",
        );
        assert_eq!(aliases(&list), ["real"]);
        let g = &list[0];
        assert_eq!(
            (g.username.as_deref(), g.port),
            (Some("u1"), 22),
            "the !real block must not apply"
        );
        let p = |s: &[&str]| s.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert!(host_matches(&p(&["*", "!a*"]), "b") && !host_matches(&p(&["*", "!a*"]), "abc"));
        assert!(!host_matches(&p(&[]), "a"));
        assert!(wildcard("a*b*c", "aXbYbZc") && !wildcard("a*b*c", "aXbYbZ"));
        assert!(wildcard("??", "çğ") && !wildcard("?", ""));
        assert!(wildcard("**", "x") && wildcard("", "") && !wildcard("", "x"));
    }

    #[test]
    fn keywords_and_names_case_insensitive() {
        let list =
            parse("hOsT Web\n  HOSTNAME h.example\n  pOrT 2022\nHost WEB web2\n  USER alice\n");
        assert_eq!(
            aliases(&list),
            ["Web", "web2"],
            "the same name in a different case is not listed again"
        );
        let w = &list[0];
        assert_eq!(
            (w.host.as_str(), w.port, w.username.as_deref()),
            ("h.example", 2022, Some("alice"))
        );
    }

    #[test]
    fn separators_quotes_comments_and_crlf() {
        let line = |s: &str| split_line(s).unwrap();
        for s in [
            "Port=22",
            "Port = 22",
            "Port =22",
            "Port= 22",
            "\tPort\t22  ",
            "Port 22 # comment",
        ] {
            assert_eq!(line(s), ("port".into(), vec!["22".into()]), "{s:?}");
        }
        assert_eq!(line("Host").1, Vec::<String>::new());
        assert_eq!(line("IdentityFile \"\"").1, [""]);
        assert_eq!(line("X ab\"c d\"e f").1, ["abc de", "f"]);
        assert_eq!(line("X id#1 #comment").1, ["id#1"]);
        assert_eq!(line("X \"a # b\"").1, ["a # b"]);
        assert_eq!(line("X \"unclosed quote").1, ["unclosed quote"]);
        assert_eq!(split_line("#Host x"), None);
        assert_eq!(split_line("   "), None);

        let crlf = "# comment\r\nHost a b\r\n  HostName=a.example\r\n  User \"Alice Smith\"\r\n  Port 2222 # p\r\n";
        let list = parse(crlf);
        assert_eq!(aliases(&list), ["a", "b"]);
        let a = &list[0];
        assert_eq!(
            (a.host.as_str(), a.port, a.username.as_deref()),
            ("a.example", 2222, Some("Alice Smith"))
        );
        assert_eq!(parse(&crlf.replace("\r\n", "\n")), list);
    }

    #[test]
    fn hostname_tokens() {
        let list = parse(
            "Host a b c\nHost a\n  HostName %h.internal\nHost b\n  HostName %%h-%h%%\nHost c\n  HostName %h%h\n",
        );
        let hosts: Vec<_> = list.iter().map(|h| h.host.as_str()).collect();
        assert_eq!(hosts, ["a.internal", "%h-b%", "cc"]);
    }

    #[test]
    fn identity_file_forms() {
        let home = Path::new("/home/u");
        let key = |v: &str| {
            parse(&format!("Host x\n  IdentityFile {v}\n"))
                .remove(0)
                .key_path
        };
        let at = |p: &str| Some(home.join(p).to_string_lossy().into_owned());
        assert_eq!(key("~"), Some(home.to_string_lossy().into_owned()));
        assert_eq!(key("~/.ssh/id_ed25519"), at(".ssh/id_ed25519"));
        assert_eq!(key("~bob/.ssh/id"), Some("~bob/.ssh/id".into()));
        assert_eq!(key("/etc/ssh/id"), Some("/etc/ssh/id".into()));
        assert_eq!(key("~/.ssh/a%%b"), at(".ssh/a%b"));
        // %d is substituted as text; separators stay as written (mixed separators are valid on Windows)
        assert_eq!(
            key("%d/.ssh/id"),
            Some(format!("{}/.ssh/id", home.display()))
        );
        assert_eq!(key("~/.ssh/%h-%p-%n"), at(".ssh/x-22-x"));
        assert_eq!(key("~/.ssh/%Z"), None);
        assert_eq!(key("~/.ssh/a%"), None);
        assert_eq!(key("NONE"), None);
        assert_eq!(
            key("\"~/.ssh/name with spaces\""),
            at(".ssh/name with spaces")
        );
        // The first value wins; later IdentityFile lines are ignored.
        let list = parse("Host x\n  IdentityFile ~/a\n  IdentityFile ~/b\n");
        assert_eq!(list[0].key_path, at("a"));
    }

    #[test]
    fn include_glob_case() {
        assert!(wildcard("Conf*", "conf.d"));
        assert!(!glob("Conf*", "conf.d") && glob("conf*", "conf.d"));
    }

    #[test]
    fn port_values() {
        let port = |v: &str| {
            parse(&format!("Host x\n  Port {v}\n"))
                .first()
                .map(|h| h.port)
        };
        assert_eq!(port("1"), Some(1));
        assert_eq!(port("65535"), Some(65535));
        assert_eq!(port("\"2222\""), Some(2222));
        // Invalid port: the entry is not imported.
        for bad in ["0", "65536", "-1", "abc", "22x", "+"] {
            assert_eq!(port(bad), None, "{bad}");
        }
        // A key without a value is ignored; default 22.
        assert_eq!(parse("Host x\n  Port\n")[0].port, 22);
        // The first value found wins (a global block that comes first wins).
        assert_eq!(parse("Port 1000\nHost x\n  Port 2000\n")[0].port, 1000);
    }

    #[test]
    fn proxy_jump_and_match() {
        // ProxyJump is returned raw (`none` = unset); it does not affect other fields.
        for pj in ["bastion", "user@bastion:2222", "a@b:22,c@d", "none", "NONE"] {
            let list = parse(&format!(
                "Host x\n  ProxyJump {pj}\n  User u\nHost bastion\n"
            ));
            assert_eq!(aliases(&list), ["x", "bastion"], "{pj}");
            assert_eq!(
                (list[0].host.as_str(), list[0].username.as_deref()),
                ("x", Some("u"))
            );
            let want = (!pj.eq_ignore_ascii_case("none")).then_some(pj);
            assert_eq!(list[0].proxy_jump.as_deref(), want, "{pj}");
            assert_eq!(list[1].proxy_jump, None);
        }
        // `Match all` applies to every entry; other Match blocks are skipped until the next Host line.
        let list = parse(
            "Match all\n  User m\n  Include /missing\nHost x\nMatch host x\n  Port 1\nHost y\n  Port 2\n",
        );
        assert_eq!(aliases(&list), ["x", "y"]);
        assert_eq!(
            (
                list[0].username.as_deref(),
                list[0].port,
                list[1].port,
                list[1].username.as_deref()
            ),
            (Some("m"), 22, 2, Some("m"))
        );
    }

    #[test]
    fn include_forms() {
        let t = temp_home();
        let (home, ssh) = (&t.0, t.0.join(".ssh"));
        let w = |name: &str, text: &str| std::fs::write(ssh.join(name), text).unwrap();
        w("absolute", "Host absolute\n");
        w("tilde", "Host tilde\n");
        w("q1", "Host q1\n");
        w("q22", "Host q22\n");
        w("context", "User insider\nHost inner\n");
        std::fs::create_dir(ssh.join("folder")).unwrap();
        std::fs::write(ssh.join("broken"), b"Host broken\n# \xff\xfe\n").unwrap();
        // Depth chain: d1 → d2 → … → d7; the main file is level 0, at most 5 nested levels are read.
        for i in 1..=7 {
            w(
                &format!("d{i}"),
                // Include before Host: in the file's global context (an Include inside Host would be conditional).
                &format!("Include d{}\nHost d{i}\n", i + 1),
            );
        }
        let main = format!(
            "Include {} ~/.ssh/tilde q? missing folder broken d1 */nop?e\nHost outer\n  Include context\n  Port 2100\n",
            ssh.join("absolute").display()
        );
        let list = parse_config(&main, home, None);
        assert_eq!(
            aliases(&list),
            [
                "absolute", "tilde", "q1", "broken", "d5", "d4", "d3", "d2", "d1", "outer"
            ]
        );
        // Include inside a Host block: the file's settings apply only to that block; then the outer block continues.
        let outer = by_alias(&list, "outer");
        assert_eq!(
            (outer.username.as_deref(), outer.port),
            (Some("insider"), 2100)
        );
        // `inner`, which does not match the outer Host, is not a standalone entry.
        assert!(list.iter().all(|h| h.alias != "inner"));
    }

    #[test]
    fn read_config_from_disk() {
        let t = temp_home();
        assert_eq!(read_config(&t.0).unwrap(), Vec::new());
        let path = t.0.join(".ssh/config");
        std::fs::write(
            &path,
            b"# Latin-1 comment: \xe7\xfe\nHost a\n  User \xff\nHost b\n",
        )
        .unwrap();
        let list = read_config(&t.0).unwrap();
        assert_eq!(aliases(&list), ["a", "b"]);
        assert_eq!(list[0].username.as_deref(), Some("\u{fffd}"));
        // A config that includes itself does not loop.
        std::fs::write(&path, "Host a\nInclude config ~/.ssh/config\n").unwrap();
        assert_eq!(aliases(&read_config(&t.0).unwrap()), ["a"]);
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert!(
            read_config(&t.0)
                .unwrap_err()
                .starts_with("err.sshconfig.read|")
        );
    }

    #[test]
    fn large_config() {
        let mut text = String::from("Host *\n  User deploy\n");
        // shortcut: resolution grows quadratically with aliases × blocks; 2000 aliases (MAX_ALIASES) take ~2 s in a
        // debug build. A realistic upper bound (1000 aliases) is parsed here; index blocks if larger files are needed.
        // No wall-clock assertion: shared CI runners (macOS especially) made it flaky.
        for i in 0..500 {
            text.push_str(&format!(
                "Host h{i} alias{i}\n  HostName h{i}.example.com\n  Port {}\n",
                1000 + i
            ));
        }
        text.push_str(&"# long comment ".repeat(100_000));
        let list = parse(&text);
        assert_eq!(list.len(), 1000);
        let last = by_alias(&list, "alias499");
        assert_eq!(
            (last.host.as_str(), last.port, last.username.as_deref()),
            ("h499.example.com", 1499, Some("deploy"))
        );
    }

    #[test]
    fn json_shape_matches_api() {
        let h = SshConfigHost {
            alias: "a".into(),
            host: "h".into(),
            port: 22,
            username: None,
            key_path: Some("k".into()),
            proxy_jump: Some("b".into()),
            proxy_command: Some("nc %h %p".into()),
            tunnels: vec![ForwardSpec {
                kind: ForwardKind::Dynamic,
                bind_host: "127.0.0.1".into(),
                bind_port: 1080,
                dest_host: None,
                dest_port: None,
            }],
            forward_x11: true,
            forward_x11_trusted: true,
            skipped: vec![SKIP_PROXY_COMMAND],
        };
        let v = serde_json::to_value(h).unwrap();
        assert_eq!(
            v,
            serde_json::json!({"alias": "a", "host": "h", "port": 22, "username": null, "keyPath": "k", "proxyJump": "b",
                "proxyCommand": "nc %h %p",
                "tunnels": [{"kind": "dynamic", "bindHost": "127.0.0.1", "bindPort": 1080, "destHost": null, "destPort": null}],
                "forwardX11": true, "forwardX11Trusted": true,
                "skipped": ["proxyCommand"]})
        );
        crate::types::api_ts::assert_matches("SshConfigHost", &v);
        crate::types::api_ts::assert_matches("ForwardSpec", &v["tunnels"][0]);
        assert_eq!(
            crate::types::api_ts::union("SshConfigSkip"),
            [
                SKIP_PROXY_COMMAND,
                SKIP_FORWARD_UNSUPPORTED,
                SKIP_FORWARD_INVALID
            ]
        );
    }

    #[test]
    fn maps_forward_x11() {
        let text = "Host x\n  ForwardX11 yes\nHost y\n  ForwardX11 yes\n  ForwardX11Trusted yes\n\
            Host t\n  ForwardX11Trusted yes\nHost n\n  ForwardX11 no\nHost n m\n  ForwardX11 yes\n\
            Host z\n  ForwardX11 TRUE\n  ForwardX11Trusted true\n";
        let list = parse_config(text, Path::new("/home/u"), None);
        let x11 = |a: &str| {
            let h = by_alias(&list, a);
            (h.forward_x11, h.forward_x11_trusted)
        };
        assert_eq!(x11("x"), (true, false));
        assert_eq!(x11("y"), (true, true));
        // Trusted alone does not turn forwarding on.
        assert_eq!(x11("t"), (false, false));
        // First value wins, as in OpenSSH.
        assert_eq!(x11("n"), (false, false));
        assert_eq!(x11("m"), (true, false));
        assert_eq!(x11("z"), (true, true));
    }

    const FORWARD_FIXTURE: &str = r#"
Host fwd
  LocalForward 8080 db.internal:5432
  LocalForward 192.0.2.10:8081 localhost:80
  LocalForward *:8082 localhost:80
  LocalForward :8083 localhost:80
  LocalForward [::1]:8084 [2001:db8::5]:443
  LocalForward localhost:8085 web:80
  LocalForward=8086 "web:80"
  LocalForward 8087 we\:b:80
  RemoteForward 9000 localhost:3000
  RemoteForward *:9001 192.0.2.20:3001
  RemoteForward [::]:9002 localhost:3002
  DynamicForward 1080
  DynamicForward [::1]:1081
  DynamicForward localhost:1082
  # Unix sockets, reverse SOCKS and a non-loopback SOCKS proxy are not supported
  LocalForward /tmp/l.sock /run/r.sock
  LocalForward 8090 /var/run/docker.sock
  RemoteForward [/tmp/r.sock] localhost:80
  LocalForward 8091 web/80
  RemoteForward 9100
  DynamicForward 0.0.0.0:1083
  DynamicForward *:1084
  # Invalid
  LocalForward 8092
  LocalForward 70000 web:80
  LocalForward 8093 web:0
  RemoteForward 0 web:80
  LocalForward 8094 web:80 extra
  LocalForward bind.example:8095 web:80
  LocalForward 8096 "bad host:80"
  LocalForward [::1:8097 web:80
  LocalForward 1:2:3:8098 web:80
  DynamicForward http
Host fwd other
  # The same line again in a later matching block is dropped like in OpenSSH
  LocalForward 8080 db.internal:5432
  RemoteForward 9200 localhost:22
Host *
  DynamicForward 1090
"#;

    fn tunnel(kind: ForwardKind, bind: &str, port: u32, dest: Option<(&str, u32)>) -> ForwardSpec {
        ForwardSpec {
            kind,
            bind_host: bind.into(),
            bind_port: port,
            dest_host: dest.map(|d| d.0.into()),
            dest_port: dest.map(|d| d.1),
        }
    }

    #[test]
    fn forwards_from_fixture() {
        use ForwardKind::{Dynamic as D, Local as L, Remote as R};
        let list = parse(FORWARD_FIXTURE);
        assert_eq!(aliases(&list), ["fwd", "other"]);
        let fwd = by_alias(&list, "fwd");
        assert_eq!(
            fwd.tunnels,
            [
                tunnel(L, "127.0.0.1", 8080, Some(("db.internal", 5432))),
                tunnel(L, "192.0.2.10", 8081, Some(("localhost", 80))),
                tunnel(L, "0.0.0.0", 8082, Some(("localhost", 80))),
                tunnel(L, "0.0.0.0", 8083, Some(("localhost", 80))),
                tunnel(L, "::1", 8084, Some(("2001:db8::5", 443))),
                tunnel(L, "127.0.0.1", 8085, Some(("web", 80))),
                tunnel(L, "127.0.0.1", 8086, Some(("web", 80))),
                tunnel(L, "127.0.0.1", 8087, Some(("we:b", 80))),
                tunnel(R, "127.0.0.1", 9000, Some(("localhost", 3000))),
                tunnel(R, "0.0.0.0", 9001, Some(("192.0.2.20", 3001))),
                tunnel(R, "::", 9002, Some(("localhost", 3002))),
                tunnel(D, "127.0.0.1", 1080, None),
                tunnel(D, "::1", 1081, None),
                tunnel(D, "127.0.0.1", 1082, None),
                tunnel(R, "127.0.0.1", 9200, Some(("localhost", 22))),
                tunnel(D, "127.0.0.1", 1090, None),
            ]
        );
        assert_eq!(
            fwd.skipped,
            [
                [SKIP_FORWARD_UNSUPPORTED; 7].as_slice(),
                &[SKIP_FORWARD_INVALID; 10]
            ]
            .concat()
        );
        // The imported tunnels pass the same validation as tunnels saved from the UI.
        let mut profile: crate::profiles::ProfileInput = serde_json::from_value(serde_json::json!({
            "id": "", "name": "fwd", "group": null, "host": "fwd", "port": 22, "username": "alice",
            "auth": "agent", "keyPath": null, "tunnels": fwd.tunnels,
        }))
        .unwrap();
        crate::profiles::validate(&mut profile).unwrap();
        let other = by_alias(&list, "other");
        assert_eq!(
            other.tunnels,
            [
                tunnel(L, "127.0.0.1", 8080, Some(("db.internal", 5432))),
                tunnel(R, "127.0.0.1", 9200, Some(("localhost", 22))),
                tunnel(D, "127.0.0.1", 1090, None),
            ]
        );
        assert!(other.skipped.is_empty());
    }

    #[test]
    fn forward_limit_clear_all_include_and_match() {
        let many: String = (0..MAX_TUNNELS + 2)
            .map(|i| format!("  DynamicForward {}\n", 2000 + i))
            .collect();
        let list = parse(&format!(
            "Host many\n{many}Host cleared\n  ClearAllForwardings yes\n  LocalForward 1 a:1\n"
        ));
        let many = by_alias(&list, "many");
        assert_eq!(
            (many.tunnels.len(), many.skipped.as_slice()),
            (MAX_TUNNELS, [SKIP_FORWARD_UNSUPPORTED; 2].as_slice())
        );
        assert!(by_alias(&list, "cleared").tunnels.is_empty());

        // Forwards in an included file apply like its other settings (conditionally inside a Host block);
        // an unsupported Match block adds none (skipped like every other setting in it), `Match all` applies.
        let t = temp_home();
        let w = |name: &str, text: &str| std::fs::write(t.0.join(".ssh").join(name), text).unwrap();
        w(
            "top.conf",
            "Host inc\n  RemoteForward 9000 localhost:3000\n",
        );
        w("a.conf", "LocalForward 8080 db:5432\n");
        let text = "Include top.conf\nHost a\n  Include a.conf\nMatch host a\n  LocalForward 1 b:1\nMatch all\n  DynamicForward 1080\n";
        let list = parse_config(text, &t.0, None);
        assert_eq!(aliases(&list), ["inc", "a"]);
        use ForwardKind::{Dynamic as D, Local as L, Remote as R};
        assert_eq!(
            by_alias(&list, "a").tunnels,
            [
                tunnel(L, "127.0.0.1", 8080, Some(("db", 5432))),
                tunnel(D, "127.0.0.1", 1080, None),
            ]
        );
        assert_eq!(
            by_alias(&list, "inc").tunnels,
            [
                tunnel(R, "127.0.0.1", 9000, Some(("localhost", 3000))),
                tunnel(D, "127.0.0.1", 1080, None),
            ]
        );
    }

    #[test]
    fn quotes_like_openssh() {
        let list = parse(
            "Host x\n  IdentityFile '/keys/my key'\n  User 'Alice \"A\" Smith'\n\
             Host y\n  IdentityFile /keys/my\\ key # comment\n  User \"it's\"\n",
        );
        let (x, y) = (by_alias(&list, "x"), by_alias(&list, "y"));
        assert_eq!(x.key_path.as_deref(), Some("/keys/my key"));
        assert_eq!(x.username.as_deref(), Some("Alice \"A\" Smith"));
        assert_eq!(y.key_path.as_deref(), Some("/keys/my key"));
        assert_eq!(y.username.as_deref(), Some("it's"));
    }

    /// The quotes of a ProxyCommand belong to the command, and `%n` is the name that was typed.
    #[test]
    fn proxy_command_keeps_its_quotes() {
        let command = |line: &str| {
            let h = parse(&format!(
                "Host vm\n  HostName 192.0.2.7\n  ProxyCommand {line}\n"
            ))
            .remove(0);
            let command = h.proxy_command.unwrap();
            crate::ssh::parse_proxy_command(&command, &h.host, h.port, "root").unwrap()
        };
        let (prog, args) = command("bash -c 'connect \"to  %h\" --port \"%p\"' # via the gateway");
        assert_eq!(prog, "bash");
        assert_eq!(args, ["-c", "connect \"to  192.0.2.7\" --port \"22\""]);
        let (_, args) = command("gcloud compute start-iap-tunnel %n %p --label 100%%n");
        assert_eq!(
            args,
            [
                "compute",
                "start-iap-tunnel",
                "vm",
                "22",
                "--label",
                "100%n"
            ]
        );
    }

    #[test]
    fn proxy_command_to_jump() {
        let jump =
            |cmd: &str| proxy_command_jump(&split_line(&format!("ProxyCommand {cmd}")).unwrap().1);
        let ok = |cmd: &str, want: &str| assert_eq!(jump(cmd), Some(want.into()), "{cmd}");
        ok("ssh -W %h:%p bastion", "bastion");
        ok(
            "ssh -W [%h]:%p alice@bastion.example",
            "alice@bastion.example",
        );
        ok(
            "ssh -q -x -T -W %h:%p -p 2222 -l alice 192.0.2.1",
            "alice@192.0.2.1:2222",
        );
        ok("/usr/bin/ssh -qxT -p2222 -W%h:%p bastion", "bastion:2222");
        ok("exec ssh bastion -W %h:%p", "bastion");
        ok("ssh -W \"%h:%p\" -l bob alice@bastion", "bob@bastion");
        ok(
            "C:\\Windows\\System32\\OpenSSH\\ssh.exe -W %h:%p bastion",
            "bastion",
        );
        ok(
            "ssh -W %h:%p -p 22 alice@2001:db8::1",
            "alice@[2001:db8::1]:22",
        );
        ok("none", "none");
        for bad in [
            "nc -X connect -x proxy.example:3128 %h %p",
            "socat - PROXY:proxy.example:%h:%p,proxyport=3128",
            "connect-proxy -H proxy.example:3128 %h %p",
            "sh -c \"aws ssm start-session --target %h\"",
            "ssh bastion nc %h %p",
            "ssh -W %h:%p",
            "ssh -W %h:22 bastion",
            "ssh -W %h:%p -J hop bastion",
            "ssh -W %h:%p -i ~/.ssh/id bastion",
            "ssh -W %h:%p -o Port=2222 bastion",
            "ssh -W %h:%p -p 0 bastion",
            "ssh -W %h:%p -p",
            "ssh -W %h:%p %r@bastion",
            "ssh -W %h:%p bastion; touch /tmp/x",
            "ssh -W %h:%p $BASTION",
            "ssh -W %h:%p bad,host",
            "ssh -W %h:%p @bastion",
            "sshpass -p x ssh -W %h:%p bastion",
        ] {
            assert_eq!(jump(bad), None, "{bad}");
        }

        let host = |text: &str| parse(text).remove(0);
        let h = host("Host x\n  ProxyCommand ssh -W %h:%p -l alice bastion\n");
        assert_eq!(
            (
                h.proxy_jump.as_deref(),
                h.proxy_command.as_deref(),
                h.skipped.as_slice()
            ),
            (Some("alice@bastion"), None, [].as_slice())
        );
        // Arbitrary ProxyCommand: imported into `proxy_command` without skipping.
        let h = host("Host x\n  ProxyCommand nc -X 5 -x proxy.example:1080 %h %p\n  User alice\n");
        assert_eq!(
            (
                h.proxy_jump,
                h.proxy_command.as_deref(),
                h.username.as_deref(),
                h.skipped.as_slice()
            ),
            (
                None,
                Some("nc -X 5 -x proxy.example:1080 %h %p"),
                Some("alice"),
                [].as_slice()
            )
        );
        // Cloudflared, AWS SSM, and quoted executable paths are preserved verbatim/re-quoted.
        let h = host("Host cf\n  ProxyCommand cloudflared access ssh --hostname %h\n");
        assert_eq!(
            h.proxy_command.as_deref(),
            Some("cloudflared access ssh --hostname %h")
        );
        let h = host(
            "Host ssm\n  ProxyCommand aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters 'portNumber=%p'\n",
        );
        assert_eq!(
            h.proxy_command.as_deref(),
            Some(
                "aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters 'portNumber=%p'"
            )
        );
        let h = host(
            "Host win\n  ProxyCommand \"C:\\Program Files\\cloudflared\\cloudflared.exe\" access ssh --hostname %h\n",
        );
        let (prog, args) = crate::ssh::parse_proxy_command(
            h.proxy_command.as_deref().unwrap(),
            "app.example",
            22,
            "root",
        )
        .unwrap();
        assert_eq!(prog, r"C:\Program Files\cloudflared\cloudflared.exe");
        assert_eq!(args, ["access", "ssh", "--hostname", "app.example"]);
        // Oversized ProxyCommand (>512 chars) is skipped rather than producing an invalid profile.
        let huge = format!("Host big\n  ProxyCommand nc {} %h %p\n", "a".repeat(520));
        let h = host(&huge);
        assert_eq!(
            (h.proxy_jump, h.proxy_command, h.skipped.as_slice()),
            (None, None, [SKIP_PROXY_COMMAND].as_slice())
        );
        // The first of ProxyJump / ProxyCommand wins, `none` included (OpenSSH semantics).
        let h = host(
            "Host x\n  ProxyJump a\n  ProxyCommand nc %h %p\nHost *\n  ProxyCommand ssh -W %h:%p b\n",
        );
        assert_eq!(
            (h.proxy_jump.as_deref(), h.proxy_command, h.skipped.len()),
            (Some("a"), None, 0)
        );
        let h = host("Host x\n  ProxyCommand ssh -W %h:%p b\n  ProxyJump a\n");
        assert_eq!(
            (h.proxy_jump.as_deref(), h.proxy_command),
            (Some("b"), None)
        );
        let h = host("Host x\n  ProxyCommand none\nHost *\n  ProxyJump a\n");
        assert_eq!(
            (h.proxy_jump, h.proxy_command, h.skipped.len()),
            (None, None, 0)
        );
        let h = host("Host x\n  ProxyJump none\nHost *\n  ProxyCommand nc %h %p\n");
        assert_eq!(
            (h.proxy_jump, h.proxy_command, h.skipped.len()),
            (None, None, 0)
        );
    }

    #[test]
    fn bom_unc_invalid_host_and_token_order() {
        // The BOM must not swallow the first Host line (its options would leak into the global block).
        let list = parse("\u{feff}Host first\n  Port 2022\nHost second\n");
        assert_eq!(aliases(&list), ["first", "second"]);
        assert_eq!(by_alias(&list, "second").port, 22);

        let list = parse(
            "Host unc\n  IdentityFile \\\\fileserver\\share\\id\n\
Host bad\n  HostName \"bad host\"\nHost ok\n",
        );
        assert_eq!(aliases(&list), ["unc", "ok"]);
        assert_eq!(by_alias(&list, "unc").key_path, None);

        // A `%` in the home path is not taken for a token.
        let home = Path::new("/home/100%done");
        let list = parse_config("Host t\n  IdentityFile ~/.ssh/%n_key\n", home, None);
        assert_eq!(
            by_alias(&list, "t").key_path,
            Some(home.join(".ssh/t_key").to_string_lossy().into_owned())
        );
    }

    #[test]
    fn alias_count_is_capped() {
        let text: String = (0..MAX_ALIASES + 50)
            .map(|i| format!("Host h{i}\n"))
            .collect();
        assert_eq!(parse(&text).len(), MAX_ALIASES);
    }
}
