//! FileZilla (`sitemanager.xml`) ve MobaXterm (`.mxtsessions` / `MobaXterm.ini`) oturum içe aktarıcıları.
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::AppHandle;
#[cfg(not(target_os = "windows"))]
use tauri::Manager;

use crate::ssh;
use crate::types::CmdResult;

const MAX_IMPORT_FILE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_HOSTS: usize = 2000;

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImportedHost {
    pub name: String,
    pub group: Option<String>,
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub key_path: Option<String>,
}

fn read_text_capped(path: &Path) -> CmdResult<String> {
    let bytes = crate::types::read_bytes_capped(path, MAX_IMPORT_FILE_BYTES).map_err(|e| match e {
        crate::types::ReadCappedErr::NotFile => "err.fs.invalidPath".to_string(),
        crate::types::ReadCappedErr::TooBig => "err.sftp.tooBig".to_string(),
        crate::types::ReadCappedErr::Io(io) => crate::err!("err.fs.read", error = io),
    })?;
    String::from_utf8(bytes).map_err(|e| crate::err!("err.fs.read", error = e))
}

fn default_filezilla_path(app: &AppHandle) -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        let _ = app;
        std::env::var_os("APPDATA").map(|p| PathBuf::from(p).join("FileZilla").join("sitemanager.xml"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        app.path()
            .home_dir()
            .ok()
            .map(|h| h.join(".config").join("filezilla").join("sitemanager.xml"))
    }
}

#[tauri::command]
pub async fn import_filezilla(app: AppHandle, path: Option<String>) -> CmdResult<Vec<ImportedHost>> {
    let target = match path {
        Some(p) if !p.trim().is_empty() => PathBuf::from(p.trim()),
        _ => match default_filezilla_path(&app) {
            Some(p) if p.is_file() => p,
            _ => return Ok(Vec::new()),
        },
    };
    tokio::task::spawn_blocking(move || {
        let text = read_text_capped(&target)?;
        Ok(parse_filezilla_xml(&text))
    })
    .await
    .map_err(|e| crate::err!("err.fs.read", error = e))?
}

#[tauri::command]
pub async fn import_mobaxterm(path: String) -> CmdResult<Vec<ImportedHost>> {
    let p = PathBuf::from(path.trim());
    if p.as_os_str().is_empty() {
        return Err("err.fs.invalidPath".into());
    }
    tokio::task::spawn_blocking(move || {
        let text = read_text_capped(&p)?;
        Ok(parse_mobaxterm(&text))
    })
    .await
    .map_err(|e| crate::err!("err.fs.read", error = e))?
}

fn decode_reg_bytes(bytes: &[u8]) -> String {
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        let units: Vec<u16> = rest
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes(*c))
            .collect();
        String::from_utf16_lossy(&units)
    } else if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        let units: Vec<u16> = rest
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_be_bytes(*c))
            .collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    }
}

fn read_reg_text_capped(path: &Path) -> CmdResult<String> {
    let bytes = crate::types::read_bytes_capped(path, MAX_IMPORT_FILE_BYTES).map_err(|e| match e {
        crate::types::ReadCappedErr::NotFile => "err.fs.invalidPath".to_string(),
        crate::types::ReadCappedErr::TooBig => "err.sftp.tooBig".to_string(),
        crate::types::ReadCappedErr::Io(io) => crate::err!("err.fs.read", error = io),
    })?;
    Ok(decode_reg_bytes(&bytes))
}

#[tauri::command]
pub async fn import_putty(path: String) -> CmdResult<Vec<ImportedHost>> {
    let p = PathBuf::from(path.trim());
    if p.as_os_str().is_empty() {
        return Err("err.fs.invalidPath".into());
    }
    tokio::task::spawn_blocking(move || {
        let text = read_reg_text_capped(&p)?;
        Ok(parse_putty_reg(&text))
    })
    .await
    .map_err(|e| crate::err!("err.fs.read", error = e))?
}

fn unescape_xml(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        rest = &rest[amp + 1..];
        let Some(semi) = rest.find(';') else {
            out.push('&');
            break;
        };
        let entity = &rest[..semi];
        match entity {
            "amp" => out.push('&'),
            "lt" => out.push('<'),
            "gt" => out.push('>'),
            "quot" => out.push('"'),
            "apos" => out.push('\''),
            e if e.starts_with("#x") || e.starts_with("#X") => {
                if let Ok(code) = u32::from_str_radix(&e[2..], 16)
                    && let Some(ch) = char::from_u32(code)
                {
                    out.push(ch);
                }
            }
            e if e.starts_with('#') => {
                if let Ok(code) = e[1..].parse::<u32>()
                    && let Some(ch) = char::from_u32(code)
                {
                    out.push(ch);
                }
            }
            _ => {
                out.push('&');
                out.push_str(entity);
                out.push(';');
            }
        }
        rest = &rest[semi + 1..];
    }
    out.push_str(rest);
    out
}

fn xml_tag_text(block: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let open_attr = format!("<{tag} ");
    let start = if let Some(i) = block.find(&open) {
        i + open.len()
    } else {
        let i = block.find(&open_attr)?;
        let after = &block[i..];
        i + after.find('>')? + 1
    };
    let close = format!("</{tag}>");
    let end = block[start..].find(&close)?;
    let val = unescape_xml(block[start..start + end].trim());
    Some(val)
}

/// FileZilla `sitemanager.xml` veya dışa aktarılmış Site Manager XML'inden SFTP sunucularını ayıklar.
pub fn parse_filezilla_xml(text: &str) -> Vec<ImportedHost> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut out = Vec::new();
    let mut folders: Vec<String> = Vec::new();
    let mut pos = 0;
    let bytes = text.as_bytes();

    while pos < bytes.len() && out.len() < MAX_HOSTS {
        let Some(lt_rel) = text[pos..].find('<') else {
            break;
        };
        let lt = pos + lt_rel;
        let Some(gt_rel) = text[lt..].find('>') else {
            break;
        };
        let gt = lt + gt_rel;
        let raw_tag = text[lt + 1..gt].trim();
        pos = gt + 1;

        if raw_tag.starts_with("!--") {
            if let Some(end) = text[lt..].find("-->") {
                pos = lt + end + 3;
            }
            continue;
        }
        if raw_tag.starts_with('?') || raw_tag.starts_with('!') {
            continue;
        }

        let self_closing = raw_tag.ends_with('/');
        let closing = raw_tag.starts_with('/');
        let name = raw_tag
            .trim_start_matches('/')
            .trim_end_matches('/')
            .split_whitespace()
            .next()
            .unwrap_or("");

        if closing {
            if name == "Folder" {
                folders.pop();
            }
            continue;
        }

        if name == "Folder" && !self_closing {
            // FileZilla'da <Folder expanded="1">Grup Adı\n<Server>...</Folder>
            let next_lt = text[pos..].find('<').map_or(text.len(), |i| pos + i);
            let folder_name = unescape_xml(text[pos..next_lt].trim());
            folders.push(folder_name);
            pos = next_lt;
            continue;
        }

        if name == "Server" && !self_closing {
            let Some(end_rel) = text[pos..].find("</Server>") else {
                break;
            };
            let block = &text[pos..pos + end_rel];
            pos += end_rel + "</Server>".len();

            // Protocol 1 = SFTP (SSH File Transfer Protocol)
            if xml_tag_text(block, "Protocol").as_deref() != Some("1") {
                continue;
            }
            let Some(host) = xml_tag_text(block, "Host").filter(|h| !h.is_empty() && ssh::valid_host(h)) else {
                continue;
            };
            let port = xml_tag_text(block, "Port")
                .and_then(|p| p.parse::<u16>().ok())
                .filter(|&p| p > 0)
                .unwrap_or(22);
            let name = xml_tag_text(block, "Name")
                .filter(|n| !n.is_empty())
                .unwrap_or_else(|| host.clone());
            let username = xml_tag_text(block, "User").filter(|u| !u.is_empty());
            let key_path = xml_tag_text(block, "Keyfile")
                .filter(|k| !k.is_empty() && !crate::profiles::is_unc_path(k));
            let group_str: Vec<&str> = folders.iter().map(String::as_str).filter(|s| !s.is_empty()).collect();
            let group = (!group_str.is_empty()).then(|| group_str.join("/"));

            out.push(ImportedHost {
                name,
                group,
                host,
                port,
                username,
                key_path,
            });
        }
    }
    out
}

/// MobaXterm `.mxtsessions` veya `MobaXterm.ini` dosyasından SSH (0) ve SFTP (7) oturumlarını ayıklar.
pub fn parse_mobaxterm(text: &str) -> Vec<ImportedHost> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut out = Vec::new();
    let mut in_bookmarks = false;
    let mut group: Option<String> = None;

    for raw_line in text.lines() {
        if out.len() >= MAX_HOSTS {
            break;
        }
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            let sec = &line[1..line.len() - 1];
            in_bookmarks = sec == "Bookmarks" || sec.starts_with("Bookmarks_");
            group = None;
            continue;
        }
        if !in_bookmarks {
            continue;
        }
        let Some((lhs, rhs)) = line.split_once('=') else {
            continue;
        };
        let key = lhs.trim();
        let val = rhs.trim();
        if key.eq_ignore_ascii_case("SubRep") {
            let clean = val.replace('\\', "/");
            let trimmed = clean.trim_matches('/').trim();
            group = (!trimmed.is_empty()).then(|| trimmed.to_string());
            continue;
        }
        if key.eq_ignore_ascii_case("ImgNum") || !val.starts_with('#') {
            continue;
        }
        // Biçim: #<ikon>#<tip>%<host>%<port>%<kullanıcı>%...
        let mut hash_parts = val.split('#');
        let _empty = hash_parts.next();
        let _icon = hash_parts.next();
        let Some(params) = hash_parts.next() else {
            continue;
        };
        let fields: Vec<&str> = params.split('%').collect();
        if fields.len() < 4 {
            continue;
        }
        let session_type = fields[0].trim();
        if session_type != "0" && session_type != "7" {
            // 0 = SSH, 7 = SFTP; diğerleri (RDP, VNC, Telnet, vb.) atlanır
            continue;
        }
        let host = fields[1].trim();
        if host.is_empty() || !ssh::valid_host(host) {
            continue;
        }
        let port = fields[2]
            .trim()
            .parse::<u16>()
            .ok()
            .filter(|&p| p > 0)
            .unwrap_or(22);
        let username = {
            let u = fields[3].trim();
            (!u.is_empty()).then(|| u.to_string())
        };
        let key_path = if session_type == "0" {
            fields
                .get(14)
                .map(|s| s.trim())
                .filter(|s| {
                    !s.is_empty()
                        && *s != "_Std_"
                        && *s != "0"
                        && *s != "1"
                        && !crate::profiles::is_unc_path(s)
                })
                .map(ToString::to_string)
        } else {
            fields
                .get(7)
                .map(|s| s.trim())
                .filter(|s| {
                    !s.is_empty()
                        && *s != "_Std_"
                        && *s != "0"
                        && *s != "1"
                        && !crate::profiles::is_unc_path(s)
                })
                .map(ToString::to_string)
        };
        let name = if key.is_empty() {
            host.to_string()
        } else {
            key.to_string()
        };

        out.push(ImportedHost {
            name,
            group: group.clone(),
            host: host.to_string(),
            port,
            username,
            key_path,
        });
    }
    out
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%'
            && i + 2 < b.len()
            && let (Some(hi), Some(lo)) = (hex_val(b[i + 1]), hex_val(b[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn unescape_reg_str(s: &str) -> Option<String> {
    let inner = s.strip_prefix('"')?.strip_suffix('"')?;
    let mut out = String::with_capacity(inner.len());
    let mut chars = inner.chars();
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            match chars.next() {
                Some('\\') => out.push('\\'),
                Some('"') => out.push('"'),
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
                None => out.push('\\'),
            }
        } else {
            out.push(ch);
        }
    }
    Some(out)
}

#[derive(Default)]
struct PuttySession {
    name: String,
    host: Option<String>,
    port: Option<u16>,
    username: Option<String>,
    key_path: Option<String>,
    protocol: Option<String>,
}

impl PuttySession {
    fn into_host(self) -> Option<ImportedHost> {
        if let Some(proto) = self.protocol.as_deref()
            && !proto.is_empty()
            && !proto.eq_ignore_ascii_case("ssh")
        {
            return None;
        }
        let raw_host = self.host?.trim().to_string();
        if raw_host.is_empty() {
            return None;
        }
        let (host, username) = match raw_host.rsplit_once('@') {
            Some((u, h)) if !u.is_empty() && !h.is_empty() => (
                h.to_string(),
                self.username.filter(|s| !s.is_empty()).or_else(|| Some(u.to_string())),
            ),
            _ => (raw_host, self.username.filter(|s| !s.is_empty())),
        };
        if !ssh::valid_host(&host) {
            return None;
        }
        let name = if self.name.trim().is_empty() {
            host.clone()
        } else {
            self.name
        };
        Some(ImportedHost {
            name,
            group: None,
            host,
            port: self.port.filter(|&p| p > 0).unwrap_or(22),
            username,
            key_path: self.key_path.filter(|k| !k.is_empty() && !crate::profiles::is_unc_path(k)),
        })
    }
}

/// Windows Kayıt Defteri `.reg` dışa aktarımından PuTTY SSH oturumlarını ayıklar.
pub fn parse_putty_reg(text: &str) -> Vec<ImportedHost> {
    const PREFIX: &str = r"HKEY_CURRENT_USER\Software\SimonTatham\PuTTY\Sessions\";
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut out = Vec::new();
    let mut current: Option<PuttySession> = None;

    let flush = |cur: &mut Option<PuttySession>, out: &mut Vec<ImportedHost>| {
        if out.len() < MAX_HOSTS
            && let Some(sess) = cur.take()
            && let Some(host) = sess.into_host()
        {
            out.push(host);
        } else {
            *cur = None;
        }
    };

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            flush(&mut current, &mut out);
            if out.len() >= MAX_HOSTS {
                break;
            }
            let sec = &line[1..line.len() - 1];
            if let Some(head) = sec.get(..PREFIX.len())
                && head.eq_ignore_ascii_case(PREFIX)
                && let Some(raw_name) = sec.get(PREFIX.len()..)
                && !raw_name.is_empty()
                && !raw_name.contains('\\')
                && !raw_name.eq_ignore_ascii_case("Default%20Settings")
            {
                current = Some(PuttySession {
                    name: percent_decode(raw_name),
                    ..Default::default()
                });
            }
            continue;
        }
        let Some(sess) = current.as_mut() else {
            continue;
        };
        let Some((lhs, rhs)) = line.split_once('=') else {
            continue;
        };
        let Some(key) = unescape_reg_str(lhs.trim()) else {
            continue;
        };
        let val = rhs.trim();
        if key.eq_ignore_ascii_case("HostName") {
            sess.host = unescape_reg_str(val);
        } else if key.eq_ignore_ascii_case("UserName") {
            sess.username = unescape_reg_str(val);
        } else if key.eq_ignore_ascii_case("PublicKeyFile") {
            sess.key_path = unescape_reg_str(val);
        } else if key.eq_ignore_ascii_case("Protocol") {
            sess.protocol = unescape_reg_str(val);
        } else if key.eq_ignore_ascii_case("PortNumber")
            && let Some(hex) = val
                .get(..6)
                .filter(|p| p.eq_ignore_ascii_case("dword:"))
                .and_then(|_| val.get(6..))
            && let Ok(n) = u32::from_str_radix(hex.trim(), 16)
            && let Ok(p) = u16::try_from(n)
        {
            sess.port = Some(p);
        }
    }
    flush(&mut current, &mut out);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_filezilla_nested_folders_and_filters_sftp_only() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<FileZilla3 version="3.66.5">
  <Servers>
    <Folder expanded="1">Production
      <Folder expanded="0">EU &amp; West
        <Server>
          <Host>192.0.2.10</Host>
          <Port>2222</Port>
          <Protocol>1</Protocol>
          <User>deploy</User>
          <Keyfile>/home/u/.ssh/id_ed25519</Keyfile>
          <Name>prod &quot;api&quot;</Name>
        </Server>
      </Folder>
      <Server>
        <Host>ftp.example.com</Host>
        <Port>21</Port>
        <Protocol>0</Protocol>
        <User>ftpuser</User>
        <Name>Legacy FTP</Name>
      </Server>
    </Folder>
    <Server>
      <Host>bare.example.com</Host>
      <Port>22</Port>
      <Protocol>1</Protocol>
      <User></User>
      <Name></Name>
    </Server>
  </Servers>
</FileZilla3>"#;

        let hosts = parse_filezilla_xml(xml);
        assert_eq!(hosts.len(), 2);
        assert_eq!(
            hosts[0],
            ImportedHost {
                name: r#"prod "api""#.into(),
                group: Some("Production/EU & West".into()),
                host: "192.0.2.10".into(),
                port: 2222,
                username: Some("deploy".into()),
                key_path: Some("/home/u/.ssh/id_ed25519".into()),
            }
        );
        assert_eq!(
            hosts[1],
            ImportedHost {
                name: "bare.example.com".into(),
                group: None,
                host: "bare.example.com".into(),
                port: 22,
                username: None,
                key_path: None,
            }
        );
    }

    #[test]
    fn parses_mobaxterm_ssh_and_sftp_and_skips_other_protocols() {
        let ini = "\u{feff}[Bookmarks]\r\n\
SubRep=\r\n\
ImgNum=42\r\n\
prod-web=#109#0%198.51.100.5%22%ubuntu%%-1%-1%%%%%0%0%1%/home/u/.ssh/prod_key%%-1%0%0%0%%1080%%0%0%1#MobaFont\r\n\
win-rdp=#91#4%198.51.100.9%3389%Administrator%0%0#MobaFont\r\n\
[Bookmarks_1]\r\n\
SubRep=Staging\\DB\r\n\
ImgNum=41\r\n\
sftp-box=#142#7%sftp.example.com%2222%backup%%0%0%/home/u/.ssh/sftp_key#MobaFont\r\n\
[Misc]\r\n\
ignored=#109#0%ignored.example.com%22%root%\r\n";

        let hosts = parse_mobaxterm(ini);
        assert_eq!(hosts.len(), 2);
        assert_eq!(
            hosts[0],
            ImportedHost {
                name: "prod-web".into(),
                group: None,
                host: "198.51.100.5".into(),
                port: 22,
                username: Some("ubuntu".into()),
                key_path: Some("/home/u/.ssh/prod_key".into()),
            }
        );
        assert_eq!(
            hosts[1],
            ImportedHost {
                name: "sftp-box".into(),
                group: Some("Staging/DB".into()),
                host: "sftp.example.com".into(),
                port: 2222,
                username: Some("backup".into()),
                key_path: Some("/home/u/.ssh/sftp_key".into()),
            }
        );
    }

    #[test]
    fn parses_putty_reg_sessions() {
        let reg = "Windows Registry Editor Version 5.00\r\n\
\r\n\
[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\Default%20Settings]\r\n\
\"HostName\"=\"ignored.example.com\"\r\n\
\"PortNumber\"=dword:00000016\r\n\
\r\n\
[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\Prod%20Web%2001]\r\n\
\"Protocol\"=\"ssh\"\r\n\
\"HostName\"=\"198.51.100.50\"\r\n\
\"PortNumber\"=dword:000008ae\r\n\
\"UserName\"=\"deploy\"\r\n\
\"PublicKeyFile\"=\"C:\\\\Users\\\\alice\\\\.ssh\\\\prod.ppk\"\r\n\
\r\n\
[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\Legacy%20Telnet]\r\n\
\"Protocol\"=\"telnet\"\r\n\
\"HostName\"=\"198.51.100.99\"\r\n\
\"PortNumber\"=dword:00000017\r\n\
\r\n\
[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\InlineUser]\r\n\
\"HostName\"=\"admin@db.example.com\"\r\n\
\"PortNumber\"=dword:00000016\r\n\
\"UserName\"=\"\"\r\n\
\"PublicKeyFile\"=\"\"\r\n";

        let hosts = parse_putty_reg(reg);
        assert_eq!(hosts.len(), 2);
        assert_eq!(
            hosts[0],
            ImportedHost {
                name: "Prod Web 01".into(),
                group: None,
                host: "198.51.100.50".into(),
                port: 2222,
                username: Some("deploy".into()),
                key_path: Some(r"C:\Users\alice\.ssh\prod.ppk".into()),
            }
        );
        assert_eq!(
            hosts[1],
            ImportedHost {
                name: "InlineUser".into(),
                group: None,
                host: "db.example.com".into(),
                port: 22,
                username: Some("admin".into()),
                key_path: None,
            }
        );

        // UTF-16LE BOM kod çözümü
        let mut utf16 = vec![0xFFu8, 0xFEu8];
        for u in reg.encode_utf16() {
            utf16.extend_from_slice(&u.to_le_bytes());
        }
        assert_eq!(parse_putty_reg(&decode_reg_bytes(&utf16)), hosts);
    }

    #[test]
    fn putty_reg_multibyte_utf8_header_does_not_panic() {
        let reg = format!(
            "[a{}]\r\n\"HostName\"=\"x\"\r\n[{}]\r\n",
            "é".repeat(27),
            "ğ".repeat(40)
        );
        assert!(parse_putty_reg(&reg).is_empty());
    }
}
