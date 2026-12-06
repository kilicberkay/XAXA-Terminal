//! FileZilla (`sitemanager.xml`) ve MobaXterm (`.mxtsessions` / `MobaXterm.ini`) oturum içe aktarıcıları.
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use aes::Aes256;
use aes::cipher::{BlockEncrypt, KeyInit, generic_array::GenericArray};
use serde::Serialize;
use sha2::{Digest, Sha512};
use tauri::AppHandle;
#[cfg(not(target_os = "windows"))]
use tauri::Manager;
use zeroize::{Zeroize, Zeroizing};

use crate::profiles::AuthMethod;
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
    pub auth: AuthMethod,
    pub key_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
}

// Çözülen parola, kayıt düşerken bellekte bırakılmaz.
impl Drop for ImportedHost {
    fn drop(&mut self) {
        self.password.zeroize();
    }
}

fn require_abs(p: &Path) -> CmdResult<()> {
    if p.is_absolute() {
        Ok(())
    } else {
        Err("err.fs.absolute".into())
    }
}

/// MobaXterm.ini Windows'ta çoğunlukla ANSI (Windows-1252) kaydedilir: UTF-8 değilse UTF-16 BOM'u ya da
/// Windows-1252 olarak çözülür (Türkçe vb. adlar `\u{fffd}` olmasın).
fn decode_ini_bytes(bytes: Vec<u8>) -> String {
    const CP1252: [char; 32] = [
        '€', '\u{81}', '‚', 'ƒ', '„', '…', '†', '‡', 'ˆ', '‰', 'Š', '‹', 'Œ', '\u{8d}', 'Ž',
        '\u{8f}', '\u{90}', '‘', '’', '“', '”', '•', '–', '—', '˜', '™', 'š', '›', 'œ', '\u{9d}',
        'ž', 'Ÿ',
    ];
    if bytes.starts_with(&[0xFF, 0xFE]) || bytes.starts_with(&[0xFE, 0xFF]) {
        return decode_reg_bytes(&bytes);
    }
    match String::from_utf8(bytes) {
        Ok(s) => s,
        Err(e) => e
            .as_bytes()
            .iter()
            .map(|&b| match b {
                0x80..=0x9F => CP1252[usize::from(b - 0x80)],
                _ => char::from(b),
            })
            .collect(),
    }
}

fn read_text_capped(path: &Path) -> CmdResult<String> {
    let bytes =
        crate::types::read_bytes_capped(path, MAX_IMPORT_FILE_BYTES).map_err(|e| match e {
            crate::types::ReadCappedErr::NotFile => "err.fs.invalidPath".to_string(),
            crate::types::ReadCappedErr::TooBig => "err.sftp.tooBig".to_string(),
            crate::types::ReadCappedErr::Io(io) => crate::err!("err.fs.read", error = io),
        })?;
    String::from_utf8(bytes).map_err(|e| crate::err!("err.fs.read", error = e))
}

fn read_ini_text_capped(path: &Path) -> CmdResult<String> {
    let bytes =
        crate::types::read_bytes_capped(path, MAX_IMPORT_FILE_BYTES).map_err(|e| match e {
            crate::types::ReadCappedErr::NotFile => "err.fs.invalidPath".to_string(),
            crate::types::ReadCappedErr::TooBig => "err.sftp.tooBig".to_string(),
            crate::types::ReadCappedErr::Io(io) => crate::err!("err.fs.read", error = io),
        })?;
    Ok(decode_ini_bytes(bytes))
}

fn default_filezilla_path(app: &AppHandle) -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        let _ = app;
        std::env::var_os("APPDATA")
            .map(|p| PathBuf::from(p).join("FileZilla").join("sitemanager.xml"))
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
pub async fn import_filezilla(
    app: AppHandle,
    path: Option<String>,
) -> CmdResult<Vec<ImportedHost>> {
    let target = match path {
        Some(p) if !p.trim().is_empty() => {
            let p = PathBuf::from(p.trim());
            require_abs(&p)?;
            p
        }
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
pub async fn import_mobaxterm(
    path: String,
    master_password: Option<String>,
) -> CmdResult<Vec<ImportedHost>> {
    let p = PathBuf::from(path.trim());
    if p.as_os_str().is_empty() {
        return Err("err.fs.invalidPath".into());
    }
    require_abs(&p)?;
    let master = master_password
        .map(Zeroizing::new)
        .filter(|s| !s.is_empty());
    tokio::task::spawn_blocking(move || {
        let text = read_ini_text_capped(&p)?;
        Ok(parse_mobaxterm(
            &text,
            master.as_deref().map(String::as_str),
        ))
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
    let bytes =
        crate::types::read_bytes_capped(path, MAX_IMPORT_FILE_BYTES).map_err(|e| match e {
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
    require_abs(&p)?;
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
        let gt = after.find('>')?;
        if after[..gt].trim_end().ends_with('/') {
            return None;
        }
        i + gt + 1
    };
    let close = format!("</{tag}>");
    let end = block[start..].find(&close)?;
    let val = unescape_xml(block[start..start + end].trim());
    Some(val)
}

fn decode_base64_bytes(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let mut buf = 0u32;
    let mut bits = 0u32;
    for b in s.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            break;
        }
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        buf = (buf << 6) | u32::from(val);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
        }
    }
    Some(out)
}

fn decode_base64_str(s: &str) -> Option<String> {
    String::from_utf8(decode_base64_bytes(s)?).ok()
}

/// MobaXterm ana parolasıyla şifrelenmiş (`SHA-512` → `AES-256-CFB8`, IV = `AES-ECB(key, 0^16)`) parolayı çözer.
fn decrypt_mobaxterm_master(
    master_password: &str,
    ciphertext_b64: &str,
) -> Option<Zeroizing<String>> {
    let ct = decode_base64_bytes(ciphertext_b64)?;
    if ct.is_empty() {
        return None;
    }
    let mut digest = Sha512::digest(master_password.as_bytes());
    let cipher = Aes256::new_from_slice(&digest[..32]).ok();
    digest.as_mut_slice().zeroize();
    let cipher = cipher?;
    let mut shift = GenericArray::from([0u8; 16]);
    cipher.encrypt_block(&mut shift);

    let mut plain = Zeroizing::new(Vec::with_capacity(ct.len()));
    for &c in &ct {
        let mut block = shift;
        cipher.encrypt_block(&mut block);
        plain.push(c ^ block[0]);
        shift.copy_within(1..16, 0);
        shift[15] = c;
    }
    // Yanlış ana parola rastgele bayt üretir; kontrol karakteri içeren çıktıyı reddet.
    // Önce ödünç doğrulanır: from_utf8 hatası baytları sıfırlanmadan düşürmesin.
    if plain.is_empty()
        || plain.iter().any(|&b| b < 0x20 || b == 0x7f)
        || std::str::from_utf8(&plain).is_err()
    {
        return None;
    }
    // Arabellek kopyalanmadan String'e taşınır ve yine Zeroizing içinde kalır.
    String::from_utf8(std::mem::take(&mut *plain))
        .ok()
        .map(Zeroizing::new)
}

fn xml_attr<'a>(attrs: &'a str, name: &str) -> Option<&'a str> {
    let mut rest = attrs;
    while !rest.is_empty() {
        rest = rest.trim_start();
        let eq = rest.find('=')?;
        let key = rest[..eq].trim();
        rest = rest[eq + 1..].trim_start();
        let quote = rest.bytes().next().filter(|&b| b == b'"' || b == b'\'')?;
        rest = &rest[1..];
        let end = rest.find(quote as char)?;
        let val = &rest[..end];
        if key.eq_ignore_ascii_case(name) {
            return Some(val);
        }
        rest = &rest[end + 1..];
    }
    None
}

/// FileZilla `<Pass>` etiketini çözer: `encoding="base64"` veya düz metin; `crypt` (ana parolalı) atlanır.
fn xml_filezilla_pass(block: &str) -> Option<String> {
    let (attrs, start) = if let Some(i) = block.find("<Pass>") {
        ("", i + "<Pass>".len())
    } else {
        let i = block.find("<Pass ")?;
        let after = &block[i + "<Pass ".len()..];
        let gt = after.find('>')?;
        let raw_attrs = &after[..gt];
        if raw_attrs.trim_end().ends_with('/') {
            return None;
        }
        (raw_attrs, i + "<Pass ".len() + gt + 1)
    };
    let end = block[start..].find("</Pass>")?;
    let raw = &block[start..start + end];
    if raw.is_empty() {
        return None;
    }
    let decoded = match xml_attr(attrs, "encoding") {
        Some(enc) if enc.eq_ignore_ascii_case("base64") => decode_base64_str(raw)?,
        Some(enc) if enc.eq_ignore_ascii_case("plain") => unescape_xml(raw),
        None => unescape_xml(raw),
        Some(_) => return None, // örn. "crypt" (FileZilla ana parolasıyla şifreli)
    };
    (!decoded.is_empty()).then_some(decoded)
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
            // Kapanmamış yorum: sonrası yorumun parçasıdır.
            let Some(end) = text[lt..].find("-->") else {
                break;
            };
            pos = lt + end + 3;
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
            // Blok içindeki yorumlar (`<!-- <Host>…</Host> -->`) etiket aramasını yanıltmasın.
            let block = strip_xml_comments(&text[pos..pos + end_rel]);
            let block = block.as_str();
            pos += end_rel + "</Server>".len();

            // Protocol 1 = SFTP (SSH File Transfer Protocol)
            if xml_tag_text(block, "Protocol").as_deref() != Some("1") {
                continue;
            }
            let Some(host) =
                xml_tag_text(block, "Host").filter(|h| !h.is_empty() && ssh::valid_host(h))
            else {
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
            // Logontype 5 = anahtar dosyası; başka bir tür seçiliyken kalan eski Keyfile parolayı ezmesin.
            let logon = xml_tag_text(block, "Logontype");
            let key_path = xml_tag_text(block, "Keyfile")
                .filter(|_| logon.as_deref().is_none_or(|l| l == "5"))
                .filter(|k| !k.is_empty() && !crate::profiles::is_unc_path(k));
            let auth = if key_path.is_some() {
                AuthMethod::Key
            } else {
                AuthMethod::Password
            };
            let password = (auth == AuthMethod::Password)
                .then(|| xml_filezilla_pass(block))
                .flatten();
            let group_str: Vec<&str> = folders
                .iter()
                .map(String::as_str)
                .filter(|s| !s.is_empty())
                .collect();
            let group = (!group_str.is_empty()).then(|| group_str.join("/"));

            out.push(ImportedHost {
                name,
                group,
                host,
                port,
                username,
                auth,
                key_path,
                password,
            });
        }
    }
    out
}

fn strip_xml_comments(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find("<!--") {
        out.push_str(&rest[..i]);
        match rest[i..].find("-->") {
            Some(end) => rest = &rest[i + end + 3..],
            None => return out,
        }
    }
    out.push_str(rest);
    out
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MobaSection {
    Other,
    Bookmarks,
    Passwords,
    Credentials,
}

/// MobaXterm `.mxtsessions` veya `MobaXterm.ini` dosyasından SSH (0) ve SFTP (7) oturumlarını ayıklar.
/// `master_password` verilirse `[Passwords]` ve `[Credentials]` bölümlerindeki şifreleri de çözer.
pub fn parse_mobaxterm(text: &str, master_password: Option<&str>) -> Vec<ImportedHost> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut out: Vec<(ImportedHost, &'static str)> = Vec::new();
    let mut section = MobaSection::Other;
    let mut group: Option<String> = None;
    let mut passwords: HashMap<String, Zeroizing<String>> = HashMap::new();
    let mut credentials: HashMap<String, (String, Zeroizing<String>)> = HashMap::new();
    let master = master_password.filter(|s| !s.is_empty());

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            let sec = &line[1..line.len() - 1];
            let is_bookmarks = sec.eq_ignore_ascii_case("Bookmarks")
                || sec
                    .get(..10)
                    .is_some_and(|p| p.eq_ignore_ascii_case("Bookmarks_"));
            section = if is_bookmarks {
                group = None;
                MobaSection::Bookmarks
            } else if sec.eq_ignore_ascii_case("Passwords") {
                MobaSection::Passwords
            } else if sec.eq_ignore_ascii_case("Credentials") {
                MobaSection::Credentials
            } else {
                MobaSection::Other
            };
            continue;
        }
        let Some((lhs, rhs)) = line.split_once('=') else {
            continue;
        };
        let key = lhs.trim();
        let val = rhs.trim();

        match section {
            MobaSection::Other => continue,
            MobaSection::Passwords => {
                if let Some(mp) = master
                    && !key.is_empty()
                    && !val.is_empty()
                    && let Some(dec) = decrypt_mobaxterm_master(mp, val)
                {
                    passwords.insert(key.to_ascii_lowercase(), dec);
                }
                continue;
            }
            MobaSection::Credentials => {
                if let Some(mp) = master
                    && !key.is_empty()
                    && let Some((cred_user, cred_ct)) = val.split_once(':')
                    && let Some(dec) = decrypt_mobaxterm_master(mp, cred_ct.trim())
                {
                    credentials.insert(
                        key.to_ascii_lowercase(),
                        (cred_user.trim().to_string(), dec),
                    );
                }
                continue;
            }
            MobaSection::Bookmarks => {}
        }

        if out.len() >= MAX_HOSTS {
            continue;
        }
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
        let proto = match session_type {
            "0" => "ssh",
            "7" => "sftp",
            _ => continue, // diğerleri (RDP, VNC, Telnet, vb.) atlanır
        };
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

        let auth = if key_path.is_some() {
            AuthMethod::Key
        } else {
            AuthMethod::Password
        };

        out.push((
            ImportedHost {
                name,
                group: group.clone(),
                host: host.to_string(),
                port,
                username,
                auth,
                key_path,
                password: None,
            },
            proto,
        ));
    }

    if !passwords.is_empty() || !credentials.is_empty() {
        for (h, proto) in &mut out {
            if h.auth != AuthMethod::Password {
                continue;
            }
            let host_lc = h.host.to_ascii_lowercase();
            let user_lc = h.username.as_deref().map(str::to_ascii_lowercase);
            let candidates: Vec<String> = match user_lc.as_deref() {
                Some(u) => vec![
                    format!("{proto}{}:{u}@{host_lc}", h.port),
                    format!("{u}@{host_lc}:{}", h.port),
                    format!("{u}@{host_lc}"),
                    h.name.to_ascii_lowercase(),
                    host_lc,
                ],
                None => vec![h.name.to_ascii_lowercase(), host_lc],
            };
            // Bu sunucuya özgü [Passwords] kaydı, kullanıcı adıyla eşleşen genel [Credentials]'dan önce gelir:
            // "root" adlı bir kimlik bilgisi her root oturumunun parolasını ezmesin.
            for cand in candidates {
                if let Some(pw) = passwords.get(&cand) {
                    h.password = Some(String::clone(pw));
                    break;
                }
            }
            if h.password.is_none()
                && let Some(u) = h.username.as_deref()
                && let Some((cred_user, cred_pass)) = credentials.get(&u.to_ascii_lowercase())
            {
                if !cred_user.is_empty() {
                    h.username = Some(cred_user.clone());
                }
                h.password = Some(String::clone(cred_pass));
                continue;
            }
            if h.password.is_none()
                && let Some((cred_user, cred_pass)) = credentials.get(&h.name.to_ascii_lowercase())
            {
                if h.username.is_none() && !cred_user.is_empty() {
                    h.username = Some(cred_user.clone());
                }
                h.password = Some(String::clone(cred_pass));
            }
        }
    }

    out.into_iter().map(|(h, _)| h).collect()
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
                self.username
                    .filter(|s| !s.is_empty())
                    .or_else(|| Some(u.to_string())),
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
        let key_path = self
            .key_path
            .filter(|k| !k.is_empty() && !crate::profiles::is_unc_path(k));
        let auth = if key_path.is_some() {
            AuthMethod::Key
        } else {
            AuthMethod::Password
        };
        Some(ImportedHost {
            name,
            group: None,
            host,
            port: self.port.filter(|&p| p > 0).unwrap_or(22),
            username,
            auth,
            key_path,
            password: None,
        })
    }
}

/// Windows Kayıt Defteri `.reg` dışa aktarımından PuTTY SSH oturumlarını ayıklar.
pub fn parse_putty_reg(text: &str) -> Vec<ImportedHost> {
    // HKEY_CURRENT_USER ya da HKEY_USERS\<SID> altındaki PuTTY ve KiTTY oturumları.
    const MARKERS: [&str; 2] = [
        r"\software\simontatham\putty\sessions\",
        r"\software\9bis.com\kitty\sessions\",
    ];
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
            let lower = sec.to_ascii_lowercase();
            if lower.starts_with("hkey_")
                && let Some(raw_name) = MARKERS
                    .iter()
                    .find_map(|m| lower.find(m).map(|i| &sec[i + m.len()..]))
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
                auth: AuthMethod::Key,
                key_path: Some("/home/u/.ssh/id_ed25519".into()),
                password: None,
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
                auth: AuthMethod::Password,
                key_path: None,
                password: None,
            }
        );
    }

    #[test]
    fn parses_filezilla_passwords_and_auth_methods() {
        let xml = r#"<?xml version="1.0"?>
<FileZilla3 version="3.72.1">
  <Servers>
    <Server>
      <Host>203.0.113.37</Host>
      <Port>22</Port>
      <Protocol>1</Protocol>
      <User>test-xaxa</User>
      <Pass encoding="base64">c2VjcmV0MTIz</Pass>
      <Logontype>1</Logontype>
      <Name>Base64 Pass</Name>
    </Server>
    <Server>
      <Host>plain.example.com</Host>
      <Port>22</Port>
      <Protocol>1</Protocol>
      <User>u</User>
      <Pass>a&amp;b </Pass>
      <Logontype>1</Logontype>
      <Name>Plain Pass</Name>
    </Server>
    <Server>
      <Host>crypt.example.com</Host>
      <Port>22</Port>
      <Protocol>1</Protocol>
      <User>u</User>
      <Pass encoding="crypt" pubkey="abc">encrypted</Pass>
      <Logontype>1</Logontype>
      <Name>Crypt Pass</Name>
    </Server>
    <Server>
      <Host>key.example.com</Host>
      <Port>22</Port>
      <Protocol>1</Protocol>
      <User>u</User>
      <Pass encoding="base64">aWdub3JlZA==</Pass>
      <Keyfile>/home/u/.ssh/id_ed25519</Keyfile>
      <Logontype>5</Logontype>
      <Name>Key Site</Name>
    </Server>
  </Servers>
</FileZilla3>"#;

        let hosts = parse_filezilla_xml(xml);
        assert_eq!(hosts.len(), 4);
        assert_eq!(hosts[0].auth, AuthMethod::Password);
        assert_eq!(hosts[0].password.as_deref(), Some("secret123"));
        assert_eq!(hosts[1].auth, AuthMethod::Password);
        assert_eq!(hosts[1].password.as_deref(), Some("a&b "));
        assert_eq!(hosts[2].auth, AuthMethod::Password);
        assert_eq!(hosts[2].password, None);
        assert_eq!(hosts[3].auth, AuthMethod::Key);
        assert_eq!(
            hosts[3].key_path.as_deref(),
            Some("/home/u/.ssh/id_ed25519")
        );
        assert_eq!(hosts[3].password, None);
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

        let hosts = parse_mobaxterm(ini, None);
        assert_eq!(hosts.len(), 2);
        assert_eq!(
            hosts[0],
            ImportedHost {
                name: "prod-web".into(),
                group: None,
                host: "198.51.100.5".into(),
                port: 22,
                username: Some("ubuntu".into()),
                auth: AuthMethod::Key,
                key_path: Some("/home/u/.ssh/prod_key".into()),
                password: None,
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
                auth: AuthMethod::Key,
                key_path: Some("/home/u/.ssh/sftp_key".into()),
                password: None,
            }
        );
    }

    #[test]
    fn decrypts_mobaxterm_passwords_and_credentials_with_master_password() {
        fn encrypt_moba(master: &str, plain: &str) -> String {
            let digest = Sha512::digest(master.as_bytes());
            let cipher = Aes256::new_from_slice(&digest[..32]).unwrap();
            let mut shift = GenericArray::from([0u8; 16]);
            cipher.encrypt_block(&mut shift);
            let mut ct = Vec::with_capacity(plain.len());
            for &p in plain.as_bytes() {
                let mut block = shift;
                cipher.encrypt_block(&mut block);
                let c = p ^ block[0];
                ct.push(c);
                shift.copy_within(1..16, 0);
                shift[15] = c;
            }
            const ALPH: &[u8; 64] =
                b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
            let mut b64 = String::new();
            for chunk in ct.chunks(3) {
                let b0 = u32::from(chunk[0]);
                let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
                let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
                let n = (b0 << 16) | (b1 << 8) | b2;
                b64.push(ALPH[((n >> 18) & 63) as usize] as char);
                b64.push(ALPH[((n >> 12) & 63) as usize] as char);
                b64.push(if chunk.len() > 1 {
                    ALPH[((n >> 6) & 63) as usize] as char
                } else {
                    '='
                });
                b64.push(if chunk.len() > 2 {
                    ALPH[(n & 63) as usize] as char
                } else {
                    '='
                });
            }
            b64
        }

        let master = "MyMasterPass!";
        let pw1 = encrypt_moba(master, "root-secret");
        let pw2 = encrypt_moba(master, "cred-secret");
        let ini = format!(
            "[Bookmarks]\r\n\
web=#109#0%192.0.2.1%22%root%%-1%-1#MobaFont\r\n\
db=#109#0%192.0.2.2%2222%prod-cred%%-1%-1#MobaFont\r\n\
[Passwords]\r\n\
root@192.0.2.1={pw1}\r\n\
[Credentials]\r\n\
prod-cred=dbadmin:{pw2}\r\n\
root=hijack:{pw2}\r\n"
        );

        let hosts = parse_mobaxterm(&ini, Some(master));
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[0].auth, AuthMethod::Password);
        // Sunucuya özgü [Passwords] kaydı, "root" adlı genel kimlik bilgisine üstün gelir.
        assert_eq!(hosts[0].password.as_deref(), Some("root-secret"));
        assert_eq!(hosts[0].username.as_deref(), Some("root"));
        assert_eq!(hosts[1].username.as_deref(), Some("dbadmin"));
        assert_eq!(hosts[1].password.as_deref(), Some("cred-secret"));

        // Yanlış ana parola ile çöp veri döndürmez
        let wrong = parse_mobaxterm(&ini, Some("WrongPass"));
        assert_eq!(wrong[0].password, None);
        assert_eq!(wrong[1].password, None);
    }

    #[test]
    fn mobaxterm_ansi_ini_and_section_case() {
        let mut ini = b"[bookmarks]\r\n".to_vec();
        ini.extend_from_slice(b"Sunucu \xc7 \x80=#109#0%h.example.com%22%u%%-1%-1#MobaFont\r\n");
        let hosts = parse_mobaxterm(&decode_ini_bytes(ini), None);
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].name, "Sunucu Ç €");
        assert_eq!(decode_ini_bytes("ğ".as_bytes().to_vec()), "ğ");
    }

    #[test]
    fn filezilla_comments_and_logontype() {
        let xml = "<Servers><Server><!-- <Host>yanlis.example.com</Host> --><Host>dogru.example.com</Host>\
<Protocol>1</Protocol><Logontype>1</Logontype><User>u</User><Keyfile>/eski/key</Keyfile>\
<Pass>gizli</Pass></Server><!-- <Server><Host>x</Host><Protocol>1</Protocol></Server>";
        let hosts = parse_filezilla_xml(xml);
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].host, "dogru.example.com");
        assert_eq!(
            (hosts[0].auth, hosts[0].key_path.as_deref()),
            (AuthMethod::Password, None)
        );
        assert_eq!(hosts[0].password.as_deref(), Some("gizli"));
    }

    #[test]
    fn putty_hkey_users_and_kitty() {
        let reg = "[HKEY_USERS\\S-1-5-21-1\\Software\\SimonTatham\\PuTTY\\Sessions\\a]\r\n\"HostName\"=\"a.example.com\"\r\n\
[HKEY_CURRENT_USER\\Software\\9bis.com\\KiTTY\\Sessions\\k]\r\n\"HostName\"=\"k.example.com\"\r\n\
[HKEY_CURRENT_USER\\Software\\Baska\\Sessions\\x]\r\n\"HostName\"=\"x.example.com\"\r\n";
        let names: Vec<_> = parse_putty_reg(reg)
            .into_iter()
            .map(|h| h.host.clone())
            .collect();
        assert_eq!(names, ["a.example.com", "k.example.com"]);
    }

    #[tokio::test]
    async fn import_paths_must_be_absolute() {
        assert_eq!(
            import_mobaxterm("goreli.ini".into(), None).await,
            Err("err.fs.absolute".into())
        );
        assert_eq!(
            import_putty("goreli.reg".into()).await,
            Err("err.fs.absolute".into())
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
                auth: AuthMethod::Key,
                key_path: Some(r"C:\Users\alice\.ssh\prod.ppk".into()),
                password: None,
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
                auth: AuthMethod::Password,
                key_path: None,
                password: None,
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
