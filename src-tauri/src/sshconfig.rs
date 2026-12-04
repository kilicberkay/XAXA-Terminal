//! ~/.ssh/config içe aktarma (yalnızca okur): joker içermeyen Host girdileri ve temel ayarları.
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::types::CmdResult;

const MAX_INCLUDE_DEPTH: usize = 5;

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigHost {
    pub alias: String,
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub key_path: Option<String>,
}

#[tauri::command]
pub async fn ssh_config_hosts(app: AppHandle) -> CmdResult<Vec<SshConfigHost>> {
    let home = app.path().home_dir().map_err(|e| format!("Ev klasörü bulunamadı: {e}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        let path = home.join(".ssh").join("config");
        let text = match std::fs::read_to_string(&path) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(format!("~/.ssh/config okunamadı: {e}")),
        };
        Ok(parse_config(&text, &home, std::fs::canonicalize(&path).ok()))
    })
    .await
    .map_err(|e| format!("~/.ssh/config okunamadı: {e}"))?
}

/// Ayar bloğu: `conds` içindeki her desen listesi eşleşmeli (iç içe Include bağlamı için VE).
struct Block {
    conds: Vec<Vec<String>>,
    opts: Vec<(String, String)>,
}

struct Parser<'a> {
    home: &'a Path,
    blocks: Vec<Block>,
    aliases: Vec<String>,
    /// Okunmakta olan dosyalar (döngü önleme).
    stack: Vec<PathBuf>,
}

fn parse_config(text: &str, home: &Path, self_path: Option<PathBuf>) -> Vec<SshConfigHost> {
    let mut p = Parser {
        home,
        blocks: Vec::new(),
        aliases: Vec::new(),
        stack: self_path.into_iter().collect(),
    };
    p.parse(text, &[], 0);
    let mut seen = Vec::new();
    p.aliases
        .iter()
        .filter(|a| {
            let new = !seen.contains(a);
            seen.push(*a);
            new
        })
        .filter_map(|a| p.resolve(a))
        .collect()
}

impl Parser<'_> {
    fn parse(&mut self, text: &str, outer: &[Vec<String>], depth: usize) {
        self.blocks.push(Block { conds: outer.to_vec(), opts: Vec::new() });
        // Match blokları desteklenmez: sonraki Host satırına kadar atlanır.
        let mut skip = false;
        for line in text.lines() {
            let Some((key, args)) = split_line(line) else { continue };
            match key.as_str() {
                "host" => {
                    skip = false;
                    self.aliases.extend(
                        args.iter()
                            .filter(|a| !a.contains(['*', '?', '!']))
                            .cloned(),
                    );
                    let mut conds = outer.to_vec();
                    conds.push(args);
                    self.blocks.push(Block { conds, opts: Vec::new() });
                }
                "match" => skip = true,
                _ if skip => {}
                "include" => {
                    let ctx = self.blocks.last().map(|b| b.conds.clone()).unwrap_or_default();
                    for pattern in &args {
                        for file in self.include_files(pattern) {
                            self.include(&file, &ctx, depth);
                        }
                    }
                    // Include sonrası dıştaki Host bağlamı geri gelir.
                    self.blocks.push(Block { conds: ctx, opts: Vec::new() });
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
        if depth + 1 > MAX_INCLUDE_DEPTH {
            return;
        }
        let Ok(real) = std::fs::canonicalize(file) else { return };
        if self.stack.contains(&real) {
            return;
        }
        // Okunamayan dosyalar OpenSSH'taki gibi sessizce atlanır.
        let Ok(text) = std::fs::read_to_string(&real) else { return };
        self.stack.push(real);
        self.parse(&text, ctx, depth + 1);
        self.stack.pop();
    }

    /// Göreli yollar ~/.ssh/ altındadır; joker yalnızca dosya adı bölümünde desteklenir.
    fn include_files(&self, pattern: &str) -> Vec<PathBuf> {
        let path = expand_tilde(pattern, self.home);
        let path = if path.is_absolute() { path } else { self.home.join(".ssh").join(path) };
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else { return Vec::new() };
        if !name.contains(['*', '?']) {
            return vec![path];
        }
        let Some(dir) = path.parent().filter(|d| !d.to_string_lossy().contains(['*', '?'])) else {
            return Vec::new();
        };
        let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
        let mut files: Vec<PathBuf> = rd
            .flatten()
            .filter(|e| {
                let n = e.file_name();
                let n = n.to_string_lossy();
                (name.starts_with('.') || !n.starts_with('.')) && wildcard(name, &n)
            })
            .map(|e| e.path())
            .collect();
        files.sort();
        files
    }

    /// OpenSSH gibi: eşleşen bloklarda dosya sırasıyla ilk bulunan değer geçerlidir.
    fn resolve(&self, alias: &str) -> Option<SshConfigHost> {
        let get = |key: &str| {
            self.blocks
                .iter()
                .filter(|b| b.conds.iter().all(|c| host_matches(c, alias)))
                .flat_map(|b| &b.opts)
                .find(|(k, _)| k == key)
                .map(|(_, v)| v.clone())
        };
        let host = get("hostname").map_or_else(|| alias.to_string(), |h| h.replace("%h", alias).replace("%%", "%"));
        let port = match get("port") {
            None => 22,
            Some(p) => p.parse::<u16>().ok().filter(|p| *p > 0)?,
        };
        let username = get("user");
        let key_path = get("identityfile")
            .filter(|f| !f.eq_ignore_ascii_case("none"))
            .map(|f| expand_tilde(&f, self.home).to_string_lossy().into_owned())
            .filter(|f| !f.replace("%%", "").contains('%'))
            .map(|f| f.replace("%%", "%"));
        Some(SshConfigHost { alias: alias.to_string(), host, port, username, key_path })
    }
}

/// `Anahtar değer` veya `Anahtar=değer`; tırnaklı değerler ve yorumlar.
fn split_line(line: &str) -> Option<(String, Vec<String>)> {
    let line = line.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let end = line.find(|c: char| c.is_whitespace() || c == '=').unwrap_or(line.len());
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

/// Host desen listesi: en az bir olumlu desen eşleşmeli, hiçbir `!` deseni eşleşmemeli.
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

/// `*` ve `?` jokerleri, büyük/küçük harf duyarsız.
fn wildcard(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.to_lowercase().chars().collect();
    let s: Vec<char> = text.to_lowercase().chars().collect();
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
# genel
User varsayilan

Host web web2 *.ic !kotu
    HostName %h.example.com
    Port=2222
    IdentityFile ~/.ssh/id_web

Host "db"   # yorum
  hostname 192.0.2.5
  USER = postgres
  IdentityFile "~/.ssh/my key"

Match host db
  User eslesme

Host bozuk
  Port 99999

Host yuzde
  IdentityFile ~/.ssh/%r_key

Host web
  Port 3333
  User web-kullanici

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
        assert_eq!(aliases, ["web", "web2", "db", "yuzde"]);

        let web = by_alias(&list, "web");
        assert_eq!(web.host, "web.example.com");
        assert_eq!(web.port, 2222);
        assert_eq!(web.username.as_deref(), Some("varsayilan"));
        assert_eq!(web.key_path, Some(home.join(".ssh/id_web").to_string_lossy().into_owned()));

        let db = by_alias(&list, "db");
        assert_eq!(db.host, "192.0.2.5");
        assert_eq!(db.port, 2200);
        assert_eq!(db.username.as_deref(), Some("varsayilan"));
        assert_eq!(db.key_path, Some(home.join(".ssh/my key").to_string_lossy().into_owned()));

        let y = by_alias(&list, "yuzde");
        assert_eq!((y.host.as_str(), y.port, y.key_path), ("yuzde", 2200, None));
    }

    #[test]
    fn line_and_patterns() {
        assert_eq!(split_line("  # x"), None);
        assert_eq!(split_line("Port=22").unwrap(), ("port".into(), vec!["22".into()]));
        assert_eq!(split_line("Host a \"b c\" # d").unwrap().1, ["a", "b c"]);
        assert!(wildcard("*.ex?.com", "a.EXA.com"));
        assert!(!wildcard("*.ex?.com", "a.ex.com"));
        assert!(wildcard("*", ""));
        let pats = ["*.ic".to_string(), "!kotu.ic".to_string()];
        assert!(host_matches(&pats, "a.ic"));
        assert!(!host_matches(&pats, "kotu.ic"));
        assert!(!host_matches(&["!x".to_string()], "y"));
    }

    #[test]
    fn includes_with_glob_and_cycle() {
        let home = std::env::temp_dir().join(format!("xaxa-sshcfg-{}", uuid::Uuid::new_v4()));
        let ssh = home.join(".ssh");
        std::fs::create_dir_all(ssh.join("conf.d")).unwrap();
        std::fs::write(ssh.join("conf.d/a.conf"), "Host a\n  Port 2001\nInclude ~/.ssh/config\n").unwrap();
        std::fs::write(ssh.join("conf.d/b.conf"), "Host b\n  User bu\n").unwrap();
        std::fs::write(ssh.join("conf.d/.gizli.conf"), "Host gizli\n").unwrap();
        let main = "Include conf.d/*.conf\nHost c\n  HostName c.example\n";
        std::fs::write(ssh.join("config"), main).unwrap();

        let list = parse_config(main, &home, std::fs::canonicalize(ssh.join("config")).ok());
        let aliases: Vec<_> = list.iter().map(|h| h.alias.as_str()).collect();
        assert_eq!(aliases, ["a", "b", "c"]);
        assert_eq!(by_alias(&list, "a").port, 2001);
        assert_eq!(by_alias(&list, "b").username.as_deref(), Some("bu"));
        assert_eq!(by_alias(&list, "c").host, "c.example");
        std::fs::remove_dir_all(home).unwrap();
    }
}
