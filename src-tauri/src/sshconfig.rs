//! ~/.ssh/config import (read-only): Host entries without wildcards and their basic settings.
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::types::CmdResult;

const MAX_INCLUDE_DEPTH: usize = 5;
/// Each alias is resolved against every block: the cap keeps a huge config from costing quadratic time.
const MAX_ALIASES: usize = 2000;

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigHost {
    pub alias: String,
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub key_path: Option<String>,
    /// Raw ProxyJump value (except `none`); linking it to a profile happens in the UI.
    pub proxy_jump: Option<String>,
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
    const MAX_CONFIG_BYTES: u64 = 4 << 20;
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
    opts: Vec<(String, String)>,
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
                    if let (Some(v), Some(b)) = (args.into_iter().next(), self.blocks.last_mut()) {
                        b.opts.push((key, v));
                    }
                }
            }
        }
    }

    fn include(&mut self, file: &Path, ctx: &[Vec<String>], depth: usize) {
        const MAX_INCLUDE_FILES: usize = 64;
        const MAX_CONFIG_BYTES: u64 = 4 << 20;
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
        let get = |key: &str| {
            self.blocks
                .iter()
                .filter(|b| b.conds.iter().all(|c| host_matches(c, alias)))
                .flat_map(|b| &b.opts)
                .find(|(k, _)| k == key)
                .map(|(_, v)| v.clone())
        };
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
        let proxy_jump = get("proxyjump").filter(|v| !v.eq_ignore_ascii_case("none"));
        Some(SshConfigHost {
            alias: alias.to_string(),
            host,
            port,
            username,
            key_path,
            proxy_jump,
        })
    }
}

/// `Key value` or `Key=value`; quoted values and comments.
fn split_line(line: &str) -> Option<(String, Vec<String>)> {
    let line = line.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let end = line
        .find(|c: char| c.is_whitespace() || c == '=')
        .unwrap_or(line.len());
    let (key, rest) = line.split_at(end);
    let rest = rest.trim_start();
    let rest = rest.strip_prefix('=').unwrap_or(rest);

    let mut args = Vec::new();
    let (mut cur, mut in_tok, mut quoted) = (String::new(), false, false);
    for c in rest.chars() {
        match c {
            '"' => {
                quoted = !quoted;
                in_tok = true;
            }
            c if c.is_whitespace() && !quoted => {
                if in_tok {
                    args.push(std::mem::take(&mut cur));
                    in_tok = false;
                }
            }
            '#' if !quoted && !in_tok => break,
            c => {
                cur.push(c);
                in_tok = true;
            }
        }
    }
    if in_tok {
        args.push(cur);
    }
    Some((key.to_ascii_lowercase(), args))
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
fn glob(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let s: Vec<char> = text.chars().collect();
    let (mut i, mut j, mut star, mut mark) = (0, 0, None, 0);
    while j < s.len() {
        if i < p.len() && (p[i] == '?' || p[i] == s[j]) {
            i += 1;
            j += 1;
        } else if i < p.len() && p[i] == '*' {
            star = Some(i);
            mark = j;
            i += 1;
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
        // shortcut: resolution grows quadratically with aliases × blocks; 4000 aliases take ~10 s in a debug build.
        // A realistic upper bound (1000 aliases) is measured here; pre-match blocks if larger files are needed.
        for i in 0..500 {
            text.push_str(&format!(
                "Host h{i} alias{i}\n  HostName h{i}.example.com\n  Port {}\n",
                1000 + i
            ));
        }
        text.push_str(&"# long comment ".repeat(100_000));
        let started = std::time::Instant::now();
        let list = parse(&text);
        assert_eq!(list.len(), 1000);
        let last = by_alias(&list, "alias499");
        assert_eq!(
            (last.host.as_str(), last.port, last.username.as_deref()),
            ("h499.example.com", 1499, Some("deploy"))
        );
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "{:?}",
            started.elapsed()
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
        };
        assert_eq!(
            serde_json::to_value(h).unwrap(),
            serde_json::json!({"alias": "a", "host": "h", "port": 22, "username": null, "keyPath": "k", "proxyJump": "b"})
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
