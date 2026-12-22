//! FileZilla (`sitemanager.xml` / `recentservers.xml`), MobaXterm (`.mxtsessions` / `MobaXterm.ini`),
//! WinSCP (`WinSCP.ini`) and PuTTY (`.reg`) session importers.
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use aes::Aes256;
use aes::cipher::{Array, BlockCipherEncrypt, KeyInit};
use serde::Serialize;
use sha2::{Digest, Sha512};
use tauri::AppHandle;
#[cfg(not(target_os = "windows"))]
use tauri::Manager;
use zeroize::{Zeroize, Zeroizing};

use crate::profiles::{AuthMethod, Protocol};
use crate::ssh;
use crate::types::{CmdResult, hex_val, percent_decode_bytes, read_capped};

const MAX_IMPORT_FILE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_HOSTS: usize = 2000;
/// Every session carries its folder path, so one huge folder name would be copied thousands of times. Well over the
/// 100 characters a profile group may have: the import dialog still names a path that is too long.
const MAX_GROUP_CHARS: usize = 400;

#[derive(Serialize, Clone, PartialEq, Eq)]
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
    pub protocol: Protocol,
    /// Jump host chain as in ssh config ProxyJump (`[user@]host[:port]`, comma-separated hops).
    pub proxy_jump: Option<String>,
    /// Command run after login; only imported when the user opts in (it comes from an external file).
    pub startup_command: Option<String>,
    /// The saved password is protected by the FileZilla master password and was not imported.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub password_locked: bool,
    /// FTP site set to active mode (FileZilla "Transfer mode: Active").
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub ftp_active: bool,
    /// X11 forwarding on (PuTTY `X11Forward`); imported as untrusted (-X).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub forward_x11: bool,
}

/// Hosts plus one reason per skipped session: a session type label (e.g. "RDP"), or
/// [`SKIP_INVALID_HOST`] / [`SKIP_UNSUPPORTED`], which the UI translates.
#[derive(Serialize, Debug, Default, PartialEq, Eq)]
pub struct ImportResult {
    pub hosts: Vec<ImportedHost>,
    pub skipped: Vec<&'static str>,
}

const SKIP_INVALID_HOST: &str = "invalidHost";
const SKIP_UNSUPPORTED: &str = "unsupported";

/// Records a skipped session; the list is capped so a huge file cannot produce a huge IPC reply.
fn skip(skipped: &mut Vec<&'static str>, reason: &'static str) {
    if skipped.len() < MAX_HOSTS {
        skipped.push(reason);
    }
}

// Written by hand so the decrypted password never reaches logs or panic messages.
impl std::fmt::Debug for ImportedHost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ImportedHost")
            .field("name", &self.name)
            .field("group", &self.group)
            .field("host", &self.host)
            .field("port", &self.port)
            .field("username", &self.username)
            .field("auth", &self.auth)
            .field("key_path", &self.key_path)
            .field("password", &self.password.as_ref().map(|_| "<redacted>"))
            .field("protocol", &self.protocol)
            .field("proxy_jump", &self.proxy_jump)
            .field("startup_command", &self.startup_command)
            .field("password_locked", &self.password_locked)
            .field("ftp_active", &self.ftp_active)
            .field("forward_x11", &self.forward_x11)
            .finish()
    }
}

// The decrypted password is not left in memory when the record is dropped.
impl Drop for ImportedHost {
    fn drop(&mut self) {
        self.password.zeroize();
    }
}

fn require_abs(p: &Path) -> CmdResult<()> {
    // Opening a UNC path makes Windows authenticate to that server (NTLM hash leak).
    if crate::profiles::is_unc_path(&p.to_string_lossy()) {
        return Err("err.fs.invalidPath".into());
    }
    if p.is_absolute() {
        Ok(())
    } else {
        Err("err.fs.absolute".into())
    }
}

/// On Windows MobaXterm.ini is usually saved as ANSI: if not UTF-8, it is decoded via the UTF-16 BOM, on Windows with the
/// system ANSI code page (e.g. 1254 on Turkish Windows), elsewhere as Windows-1252 (so names do not become `\u{fffd}`).
fn decode_ini_bytes(bytes: Vec<u8>) -> String {
    if bytes.starts_with(&[0xFF, 0xFE]) || bytes.starts_with(&[0xFE, 0xFF]) {
        return decode_reg_bytes(&bytes);
    }
    match String::from_utf8(bytes) {
        Ok(s) => s,
        #[cfg(windows)]
        Err(e) => {
            decode_code_page(e.as_bytes(), CP_ACP).unwrap_or_else(|| decode_cp1252(e.as_bytes()))
        }
        #[cfg(not(windows))]
        Err(e) => decode_cp1252(e.as_bytes()),
    }
}

/// Percent-encoded names and values of PuTTY and WinSCP: UTF-8, which WinSCP marks with a BOM, or the ANSI code page.
fn decode_munged(s: &str) -> String {
    let text = decode_ini_bytes(percent_decode_bytes(s));
    text.strip_prefix('\u{feff}')
        .map(str::to_string)
        .unwrap_or(text)
}

fn decode_cp1252(bytes: &[u8]) -> String {
    const CP1252: [char; 32] = [
        '€', '\u{81}', '‚', 'ƒ', '„', '…', '†', '‡', 'ˆ', '‰', 'Š', '‹', 'Œ', '\u{8d}', 'Ž',
        '\u{8f}', '\u{90}', '‘', '’', '“', '”', '•', '–', '—', '˜', '™', 'š', '›', 'œ', '\u{9d}',
        'ž', 'Ÿ',
    ];
    bytes
        .iter()
        .map(|&b| match b {
            0x80..=0x9F => CP1252[usize::from(b - 0x80)],
            _ => char::from(b),
        })
        .collect()
}

#[cfg(windows)]
const CP_ACP: u32 = 0;

/// Decodes `bytes` with a Windows code page (`CP_ACP` = the system ANSI code page); None if Windows rejects it
/// or the bytes are invalid in that code page (e.g. non-UTF-8 bytes when the ANSI code page is 65001).
#[cfg(windows)]
fn decode_code_page(bytes: &[u8], code_page: u32) -> Option<String> {
    // kernel32 is always linked on Windows: no extra crate is needed for this one call.
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MultiByteToWideChar(
            code_page: u32,
            flags: u32,
            src: *const u8,
            src_len: i32,
            dst: *mut u16,
            dst_len: i32,
        ) -> i32;
    }
    // Without this flag invalid input becomes U+FFFD instead of an error, so the cp1252 fallback never runs.
    const MB_ERR_INVALID_CHARS: u32 = 0x8;
    if bytes.is_empty() {
        return Some(String::new());
    }
    let src_len = i32::try_from(bytes.len()).ok()?;
    // SAFETY: `src` points to `src_len` readable bytes; a null `dst` with length 0 only returns the required size.
    let needed = unsafe {
        MultiByteToWideChar(
            code_page,
            MB_ERR_INVALID_CHARS,
            bytes.as_ptr(),
            src_len,
            std::ptr::null_mut(),
            0,
        )
    };
    let mut wide = vec![0u16; usize::try_from(needed).ok().filter(|&n| n > 0)?];
    // SAFETY: `dst` points to `needed` writable u16 values, as reported by the sizing call above.
    let written = unsafe {
        MultiByteToWideChar(
            code_page,
            MB_ERR_INVALID_CHARS,
            bytes.as_ptr(),
            src_len,
            wide.as_mut_ptr(),
            needed,
        )
    };
    wide.truncate(usize::try_from(written).ok().filter(|&n| n > 0)?);
    Some(String::from_utf16_lossy(&wide))
}

fn read_text_capped(path: &Path) -> CmdResult<String> {
    let bytes = read_capped(path, MAX_IMPORT_FILE_BYTES)?;
    String::from_utf8(bytes).map_err(|e| crate::err!("err.fs.read", error = e))
}

fn read_ini_text_capped(path: &Path) -> CmdResult<String> {
    let bytes = read_capped(path, MAX_IMPORT_FILE_BYTES)?;
    Ok(decode_ini_bytes(bytes))
}

fn default_filezilla_dir(app: &AppHandle) -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        let _ = app;
        std::env::var_os("APPDATA").map(|p| PathBuf::from(p).join("FileZilla"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        app.path()
            .home_dir()
            .ok()
            .map(|h| h.join(".config").join("filezilla"))
    }
}

fn protocol_key(p: Protocol) -> u8 {
    match p {
        Protocol::Ssh => 0,
        Protocol::Ftp => 1,
        Protocol::Ftps => 2,
        Protocol::Ftpes => 3,
        Protocol::Telnet => 4,
        Protocol::Serial => 5,
        Protocol::S3 => 6,
        Protocol::WebDav => 7,
        Protocol::WebDavs => 8,
        Protocol::Vnc => 9,
        Protocol::Rdp => 10,
    }
}

// shortcut: a skipped site listed in both files is counted twice; fine for a summary, dedup if it ever lists names.
fn merge_filezilla_hosts(primary: ImportResult, recent: ImportResult) -> ImportResult {
    let mut seen: HashSet<(u8, String, u16, Option<String>)> = HashSet::new();
    let mut out = Vec::with_capacity(primary.hosts.len() + recent.hosts.len());
    let mut skipped = primary.skipped;
    skipped.extend(recent.skipped);
    skipped.truncate(MAX_HOSTS);
    for h in primary.hosts.into_iter().chain(recent.hosts) {
        if out.len() >= MAX_HOSTS {
            break;
        }
        let key = (
            protocol_key(h.protocol),
            h.host.to_ascii_lowercase(),
            h.port,
            h.username.clone(),
        );
        if seen.insert(key) {
            out.push(h);
        }
    }
    ImportResult {
        hosts: out,
        skipped,
    }
}

#[tauri::command]
pub async fn import_filezilla(app: AppHandle, path: Option<String>) -> CmdResult<ImportResult> {
    if let Some(p) = path.filter(|s| !s.trim().is_empty()) {
        let target = PathBuf::from(p.trim());
        require_abs(&target)?;
        return tokio::task::spawn_blocking(move || {
            let text = read_text_capped(&target)?;
            Ok(parse_filezilla_xml(&text))
        })
        .await
        .map_err(|e| crate::err!("err.fs.read", error = e))?;
    }

    let Some(dir) = default_filezilla_dir(&app) else {
        return Ok(ImportResult::default());
    };
    let sitemanager = dir.join("sitemanager.xml");
    let recent = dir.join("recentservers.xml");
    if !sitemanager.is_file() && !recent.is_file() {
        return Ok(ImportResult::default());
    }

    tokio::task::spawn_blocking(move || {
        let has_sm = sitemanager.is_file();
        let primary = if has_sm {
            parse_filezilla_xml(&read_text_capped(&sitemanager)?)
        } else {
            ImportResult::default()
        };
        let extra = if recent.is_file() {
            if has_sm {
                read_text_capped(&recent)
                    .map(|t| parse_filezilla_xml(&t))
                    .unwrap_or_default()
            } else {
                parse_filezilla_xml(&read_text_capped(&recent)?)
            }
        } else {
            ImportResult::default()
        };
        Ok(merge_filezilla_hosts(primary, extra))
    })
    .await
    .map_err(|e| crate::err!("err.fs.read", error = e))?
}

#[tauri::command]
pub async fn import_winscp(path: String) -> CmdResult<ImportResult> {
    let p = PathBuf::from(path.trim());
    if p.as_os_str().is_empty() {
        return Err("err.fs.invalidPath".into());
    }
    require_abs(&p)?;
    tokio::task::spawn_blocking(move || {
        let text = read_ini_text_capped(&p)?;
        Ok(parse_winscp_ini(&text))
    })
    .await
    .map_err(|e| crate::err!("err.fs.read", error = e))?
}

/// Without `path`, Windows reads MobaXterm.ini, falling back to the registry; other systems return an empty list.
#[tauri::command]
pub async fn import_mobaxterm(
    path: Option<String>,
    master_password: Option<String>,
) -> CmdResult<ImportResult> {
    let path = path
        .map(|p| PathBuf::from(p.trim()))
        .filter(|p| !p.as_os_str().is_empty());
    if let Some(p) = &path {
        require_abs(p)?;
    }
    let master = master_password
        .map(Zeroizing::new)
        .filter(|s| !s.is_empty());
    tokio::task::spawn_blocking(move || {
        let text = match path {
            // An installed MobaXterm keeps saved passwords in the registry even when sessions are exported to a file
            Some(p) if master.is_some() => {
                read_ini_text_capped(&p)? + &mobaxterm_registry_passwords()
            }
            Some(p) => read_ini_text_capped(&p)?,
            None => match mobaxterm_default_text(master.is_some())? {
                Some(t) => t,
                None => return Ok(ImportResult::default()),
            },
        };
        Ok(parse_mobaxterm(
            &mobaxterm_ini_text(text),
            master.as_deref().map(String::as_str),
        ))
    })
    .await
    .map_err(|e| crate::err!("err.fs.read", error = e))?
}

/// If the selected file is a `.reg` dump of the MobaXterm key, it is converted to INI format.
fn mobaxterm_ini_text(text: String) -> String {
    let head = text.trim_start_matches('\u{feff}');
    if head.starts_with("Windows Registry Editor") || head.starts_with("REGEDIT4") {
        reg_export_to_ini(head)
    } else {
        text
    }
}

/// On Windows MobaXterm.ini is read first, otherwise the `Bookmarks*` keys in the registry.
/// Password data (`P`/`C`) is read only when a master password is given
/// (with `PasswordsInRegistry=1` in the INI the passwords are in the registry as well).
fn mobaxterm_default_text(with_passwords: bool) -> CmdResult<Option<String>> {
    if !cfg!(windows) {
        return Ok(None);
    }
    // shortcut: a Documents folder redirected to OneDrive is not searched; the registry is still tried.
    let ini = [("APPDATA", ""), ("USERPROFILE", "Documents")]
        .into_iter()
        .filter_map(|(var, sub)| {
            Some(
                PathBuf::from(std::env::var_os(var)?)
                    .join(sub)
                    .join("MobaXterm")
                    .join("MobaXterm.ini"),
            )
        })
        .find(|p| p.is_file());
    let mut text = match ini {
        Some(p) => read_ini_text_capped(&p)?,
        None => match mobaxterm_registry_bookmarks() {
            Some(t) => t,
            None => return Ok(None),
        },
    };
    if with_passwords {
        text.push_str(&mobaxterm_registry_passwords());
    }
    Ok(Some(text))
}

/// The registry `P` and `C` keys as `[Passwords]` and `[Credentials]` INI sections; empty off Windows.
fn mobaxterm_registry_passwords() -> String {
    let mut text = String::new();
    if !cfg!(windows) {
        return text;
    }
    for (sub, section) in [("P", "Passwords"), ("C", "Credentials")] {
        let key = format!(r"{MOBA_REG_ROOT}\{sub}");
        if let Some(out) = reg_exe(&["query".as_ref(), key.as_ref()]) {
            text.push('\n');
            text.push_str(&reg_query_to_ini(section, &out));
        }
    }
    text
}

// An installed MobaXterm may keep its settings in this key instead of the INI (subkeys map to INI sections):
// - `Bookmarks`, `Bookmarks_1`…: REG_SZ; name = session name, data = `#<icon>#<type>%<host>%<port>%<user>%…`,
//   `SubRep` = folder path, `ImgNum` = icon (same as INI `[Bookmarks_N]`).
// - `P`: REG_SZ; name such as `ssh22:user@host`, data = base64 encrypted password (INI `[Passwords]`).
// - `C`: REG_SZ; name = credential name, data `user:encrypted` (INI `[Credentials]`).
// - `M`: DPAPI-protected SHA-512 digest of the master password; not read (verification checks the decrypted text).
// - `SessionP` in the root key: key material for the legacy mode without a master password; not read, legacy is not decrypted.
const MOBA_REG_ROOT: &str = r"HKCU\Software\Mobatek\MobaXterm";

/// Picks the direct `Bookmarks`/`Bookmarks_N` subkeys from the output of `reg query <root> /f Bookmarks /k`.
fn moba_bookmark_keys(list: &str) -> Vec<String> {
    list.lines()
        .map(str::trim)
        .filter(|l| {
            let lower = l.to_ascii_lowercase();
            lower
                .strip_prefix(r"hkey_current_user\software\mobatek\mobaxterm\")
                .is_some_and(|sub| {
                    sub == "bookmarks"
                        || sub
                            .strip_prefix("bookmarks_")
                            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
                })
        })
        .map(str::to_string)
        .collect()
}

/// Dumps the `Bookmarks*` keys one by one with `reg export` (UTF-16, Turkish names stay intact) into a private temp folder
/// and converts them to INI. These files hold no password data; the folder is removed even on error.
fn mobaxterm_registry_bookmarks() -> Option<String> {
    struct TempDir(PathBuf);
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    let list = reg_exe(&[
        "query".as_ref(),
        MOBA_REG_ROOT.as_ref(),
        "/f".as_ref(),
        "Bookmarks".as_ref(),
        "/k".as_ref(),
    ])?;
    let keys = moba_bookmark_keys(&String::from_utf8_lossy(&list));
    if keys.is_empty() {
        return None;
    }
    let dir = TempDir(std::env::temp_dir().join(format!("xaxa-moba-{}", uuid::Uuid::new_v4())));
    std::fs::create_dir(&dir.0).ok()?;
    let file = dir.0.join("bookmarks.reg");
    let mut ini = String::new();
    for key in &keys {
        if reg_exe(&[
            "export".as_ref(),
            key.as_ref(),
            file.as_os_str(),
            "/y".as_ref(),
        ])
        .is_some()
            && let Ok(text) = read_ini_text_capped(&file)
        {
            ini.push_str(&reg_export_to_ini(&text));
        }
    }
    Some(ini)
}

/// Runs reg.exe from System32 without a shell or console window; None on failure.
fn reg_exe(args: &[&std::ffi::OsStr]) -> Option<Zeroizing<Vec<u8>>> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let exe = PathBuf::from(std::env::var_os("SystemRoot")?)
            .join("System32")
            .join("reg.exe");
        let out = Command::new(exe)
            .args(args)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .ok()?;
        let stdout = Zeroizing::new(out.stdout);
        out.status.success().then_some(stdout)
    }
    #[cfg(not(windows))]
    {
        let _ = args;
        None
    }
}

/// Converts `reg query <key>` output (`    name    REG_SZ    data`) to a `[section]` INI section.
fn reg_query_to_ini(section: &str, out: &[u8]) -> String {
    let mut ini = format!("[{section}]\n");
    for line in out.split(|&b| b == b'\n') {
        // reg.exe writes in the console code page: a non-ASCII (or '?'-mangled) line cannot be matched safely and is skipped.
        let Ok(line) = std::str::from_utf8(line) else {
            continue;
        };
        if !line.is_ascii() || line.contains('?') {
            continue;
        }
        if let Some((name, data)) = line.trim().split_once("    REG_SZ    ")
            && !name.contains('=')
        {
            ini.push_str(name.trim());
            ini.push('=');
            ini.push_str(data.trim());
            ini.push('\n');
        }
    }
    ini
}

/// Converts `.reg` text to MobaXterm INI: the last part of the key becomes the section name
/// (`P` → `[Passwords]`, `C` → `[Credentials]`), REG_SZ values become `name=data` lines.
fn reg_export_to_ini(text: &str) -> String {
    let mut ini = String::new();
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.starts_with('[') && line.ends_with(']') {
            let last = line[1..line.len() - 1].rsplit('\\').next().unwrap_or("");
            let section = if last.eq_ignore_ascii_case("P") {
                "Passwords"
            } else if last.eq_ignore_ascii_case("C") {
                "Credentials"
            } else {
                last
            };
            ini.push('[');
            ini.push_str(section);
            ini.push_str("]\n");
        } else if let Some((name, data)) = split_reg_value(line)
            && !name.contains('=')
        {
            ini.push_str(&name);
            ini.push('=');
            ini.push_str(&data);
            ini.push('\n');
        }
    }
    ini
}

/// Splits a `"name"="data"` line; the name may contain escaped `\"`. Non-REG_SZ values give None.
fn split_reg_value(line: &str) -> Option<(String, String)> {
    let rest = line.strip_prefix('"')?;
    let mut escaped = false;
    let (end, _) = rest.char_indices().find(|&(_, c)| {
        let hit = !escaped && c == '"';
        escaped = !escaped && c == '\\';
        hit
    })?;
    let name = unescape_reg_str(&line[..end + 2])?;
    let data = unescape_reg_str(rest[end + 1..].strip_prefix('=')?)?;
    Some((name, data))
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

#[tauri::command]
pub async fn import_putty(path: String) -> CmdResult<ImportResult> {
    let p = PathBuf::from(path.trim());
    if p.as_os_str().is_empty() {
        return Err("err.fs.invalidPath".into());
    }
    require_abs(&p)?;
    tokio::task::spawn_blocking(move || {
        let text = read_ini_text_capped(&p)?;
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

/// Decrypts a password encrypted with the MobaXterm master password: key = `SHA-512(password)[..32]`, `AES-256-CFB8`.
/// Before 25.0 the IV is `AES-ECB(key, 0^16)`. Since 25.0 (CVE-2025-0714) the value starts with `_@`, the next 16
/// characters are the IV and the ciphertext follows from byte 15 of the decoded value. Base64 may use `@`/`_` for `+`/`/`.
fn decrypt_mobaxterm_master(
    master_password: &str,
    ciphertext_b64: &str,
) -> Option<Zeroizing<String>> {
    let random_iv = ciphertext_b64
        .strip_prefix("_@")
        .and_then(|rest| rest.get(..16))
        .map(|iv| <[u8; 16]>::try_from(iv.as_bytes()).ok());
    let decoded = decode_base64_bytes(&ciphertext_b64.replace('@', "+").replace('_', "/"))?;
    let ct = match random_iv {
        Some(_) => decoded.get(15..)?,
        None => &decoded[..],
    };
    if ct.is_empty() {
        return None;
    }
    let mut digest = Sha512::digest(master_password.as_bytes());
    let cipher = Aes256::new_from_slice(&digest[..32]).ok();
    digest.as_mut_slice().zeroize();
    let cipher = cipher?;
    let mut shift = match random_iv {
        Some(iv) => Array::from(iv?),
        None => {
            let mut zero = Array::from([0u8; 16]);
            cipher.encrypt_block(&mut zero);
            zero
        }
    };

    let mut plain = Zeroizing::new(Vec::with_capacity(ct.len()));
    for &c in ct {
        let mut block = shift;
        cipher.encrypt_block(&mut block);
        plain.push(c ^ block[0]);
        shift.copy_within(1..16, 0);
        shift[15] = c;
    }
    // A wrong master password yields random bytes; reject output that contains control characters.
    // Validate the borrowed bytes first: a from_utf8 error must not drop the bytes without zeroing them.
    if plain.is_empty()
        || plain.iter().any(|&b| b < 0x20 || b == 0x7f)
        || std::str::from_utf8(&plain).is_err()
    {
        return None;
    }
    // The buffer moves into the String without copying and stays inside Zeroizing.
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

/// Attributes and raw content of the FileZilla `<Pass>` tag; None if it is missing, self-closing or empty.
fn xml_filezilla_pass_raw(block: &str) -> Option<(&str, &str)> {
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
    (!raw.is_empty()).then_some((attrs, raw))
}

/// Decodes the FileZilla `<Pass>` tag: `encoding="base64"` or plain text; `crypt` (master password) is skipped.
fn xml_filezilla_pass(block: &str) -> Option<String> {
    let (attrs, raw) = xml_filezilla_pass_raw(block)?;
    let decoded = match xml_attr(attrs, "encoding") {
        Some(enc) if enc.eq_ignore_ascii_case("base64") => decode_base64_str(raw)?,
        Some(enc) if enc.eq_ignore_ascii_case("plain") => unescape_xml(raw),
        None => unescape_xml(raw),
        Some(_) => return None, // e.g. "crypt" (encrypted with the FileZilla master password)
    };
    (!decoded.is_empty()).then_some(decoded)
}

/// A non-empty `encoding="crypt"` password: encrypted with the FileZilla master password and not imported.
fn xml_filezilla_pass_locked(block: &str) -> bool {
    xml_filezilla_pass_raw(block)
        .and_then(|(attrs, _)| xml_attr(attrs, "encoding"))
        .is_some_and(|enc| enc.eq_ignore_ascii_case("crypt"))
}

/// `<Parameter Name="data_mode_override">active</Parameter>` (3.6x+) or `<PasvMode>MODE_ACTIVE</PasvMode>` (older
/// versions): the site uses active FTP mode ("passive"/"MODE_PASSIVE"/"MODE_DEFAULT" or none: default).
fn xml_filezilla_active(block: &str) -> bool {
    xml_tag_text(block, "PasvMode").as_deref() == Some("MODE_ACTIVE")
        || block.split("<Parameter ").skip(1).any(|tag| {
            tag.split_once('>').is_some_and(|(attrs, rest)| {
                xml_attr(attrs, "Name") == Some("data_mode_override")
                    && rest.split("</Parameter>").next().map(str::trim) == Some("active")
            })
        })
}

/// Extracts SFTP, FTP, FTPS and FTPES servers from FileZilla `sitemanager.xml`, `recentservers.xml`
/// or an exported Site Manager XML.
pub fn parse_filezilla_xml(text: &str) -> ImportResult {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut out = Vec::new();
    let mut skipped = Vec::new();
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
            // Unclosed comment: everything after it belongs to the comment.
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
            // In FileZilla: <Folder expanded="1">Group Name\n<Server>...</Folder>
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
            // Comments inside the block (`<!-- <Host>…</Host> -->`) must not mislead the tag search.
            let block = strip_xml_comments(&text[pos..pos + end_rel]);
            let block = block.as_str();
            pos += end_rel + "</Server>".len();

            // Protocol: 0 = FTP using explicit TLS if available, 1 = SFTP, 3 = Implicit FTPS, 4 = Explicit FTPS (FTPES),
            // 6 = Plain FTP (3.10+). 0 is imported as FTP: there is no "if available" mode, and FileZilla itself falls
            // back to plain FTP when the server refuses AUTH TLS, so FTPES would break sites that worked there.
            let (protocol, default_port) = match xml_tag_text(block, "Protocol").as_deref() {
                Some("1") => (Protocol::Ssh, 22),
                Some("0") | Some("6") => (Protocol::Ftp, 21),
                Some("3") => (Protocol::Ftps, 990),
                Some("4") => (Protocol::Ftpes, 21),
                other => {
                    skip(
                        &mut skipped,
                        match other {
                            Some("2") => "HTTP",
                            Some("5") => "HTTPS",
                            Some("7") => "S3",
                            Some("8") => "Storj",
                            Some("9") => "WebDAV",
                            _ => SKIP_UNSUPPORTED,
                        },
                    );
                    continue;
                }
            };
            let Some(host) =
                xml_tag_text(block, "Host").filter(|h| !h.is_empty() && ssh::valid_host(h))
            else {
                skip(&mut skipped, SKIP_INVALID_HOST);
                continue;
            };
            let port = xml_tag_text(block, "Port")
                .and_then(|p| p.parse::<u16>().ok())
                .filter(|&p| p > 0)
                .unwrap_or(default_port);
            let name = xml_tag_text(block, "Name")
                .filter(|n| !n.is_empty())
                .unwrap_or_else(|| host.clone());
            // Logontype: 0 = Anonymous, 1 = Normal, 2 = Ask for password, 3 = Interactive, 5 = Key file.
            let logon = xml_tag_text(block, "Logontype");
            let (username, auth, key_path, password, password_locked) =
                if logon.as_deref() == Some("0") {
                    (None, AuthMethod::Password, None, None, false)
                } else {
                    let username = xml_tag_text(block, "User").filter(|u| !u.is_empty());
                    let key_path = if protocol == Protocol::Ssh {
                        xml_tag_text(block, "Keyfile")
                            .filter(|_| logon.as_deref().is_none_or(|l| l == "5"))
                            .filter(|k| !k.is_empty() && !crate::profiles::is_unc_path(k))
                    } else {
                        None
                    };
                    let auth = if key_path.is_some() {
                        AuthMethod::Key
                    } else {
                        AuthMethod::Password
                    };
                    let password = (auth == AuthMethod::Password)
                        .then(|| xml_filezilla_pass(block))
                        .flatten();
                    // "Ask for password" / "Interactive" sites store no password, so there is nothing locked.
                    let password_locked = auth == AuthMethod::Password
                        && !matches!(logon.as_deref(), Some("2" | "3"))
                        && xml_filezilla_pass_locked(block);
                    (username, auth, key_path, password, password_locked)
                };
            let mut group = String::new();
            for folder in folders.iter().filter(|s| !s.is_empty()) {
                if !group.is_empty() {
                    group.push('/');
                }
                group.extend(folder.chars().take(MAX_GROUP_CHARS));
                if group.len() > MAX_GROUP_CHARS {
                    break;
                }
            }
            let group = (!group.is_empty()).then_some(group);

            out.push(ImportedHost {
                name,
                group,
                host,
                port,
                username,
                auth,
                key_path,
                password,
                protocol,
                proxy_jump: None,
                startup_command: None,
                password_locked,
                ftp_active: matches!(protocol, Protocol::Ftp | Protocol::Ftps | Protocol::Ftpes)
                    && xml_filezilla_active(block),
                forward_x11: false,
            });
        }
    }
    ImportResult {
        hosts: out,
        skipped,
    }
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

/// Extracts SSH (0), Telnet (1), FTP (6) and SFTP (7) sessions from a MobaXterm `.mxtsessions` or `MobaXterm.ini` file.
/// When `master_password` is given, passwords in the `[Passwords]` and `[Credentials]` sections are decrypted too.
pub fn parse_mobaxterm(text: &str, master_password: Option<&str>) -> ImportResult {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut out: Vec<(ImportedHost, &'static str)> = Vec::new();
    let mut skipped = Vec::new();
    let mut section = MobaSection::Other;
    let mut group: Option<String> = None;
    // First session of the current Bookmarks section: a `.reg` export may list SubRep after the sessions.
    let mut section_start = 0;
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
                section_start = out.len();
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
            group = (!trimmed.is_empty()).then(|| trimmed.chars().take(MAX_GROUP_CHARS).collect());
            for (h, _) in &mut out[section_start..] {
                h.group.clone_from(&group);
            }
            continue;
        }
        if key.eq_ignore_ascii_case("ImgNum") || !val.starts_with('#') {
            continue;
        }
        // Format: #<icon>#<type>%<host>%<port>%<user>%...
        let mut hash_parts = val.split('#');
        let _empty = hash_parts.next();
        let _icon = hash_parts.next();
        let Some(params) = hash_parts.next() else {
            continue;
        };
        let fields: Vec<&str> = params.split('%').collect();
        let session_type = fields[0].trim();
        // Type numbers follow MobaXterm's session button order (SSH, Telnet, Rsh, Xdmcp, RDP, VNC, FTP, SFTP, ...).
        // shortcut: Telnet and FTP import host, port and user only; FTP TLS/passive flags are undocumented.
        let (proto, protocol, default_port) = match session_type {
            "0" => ("ssh", Protocol::Ssh, 22),
            "1" => ("telnet", Protocol::Telnet, 23),
            "6" => ("ftp", Protocol::Ftp, 21),
            "7" => ("sftp", Protocol::Ssh, 22),
            other => {
                skip(
                    &mut skipped,
                    match other {
                        "2" => "Rsh",
                        "3" => "XDMCP",
                        "4" => "RDP",
                        "5" => "VNC",
                        "8" => "Serial",
                        "9" => "File",
                        "10" => "Shell",
                        "11" => "Browser",
                        "12" => "Mosh",
                        "13" => "S3",
                        "14" => "WSL",
                        _ => SKIP_UNSUPPORTED,
                    },
                );
                continue;
            }
        };
        let host = fields.get(1).map_or("", |h| h.trim());
        if host.is_empty() || !ssh::valid_host(host) {
            skip(&mut skipped, SKIP_INVALID_HOST);
            continue;
        }
        // Short lines (e.g. Telnet `#98#1%host%port`) leave the missing fields at their defaults.
        let port = fields
            .get(2)
            .and_then(|p| p.trim().parse::<u16>().ok())
            .filter(|&p| p > 0)
            .unwrap_or(default_port);
        // `<default>` means MobaXterm's global default login: the profile asks for a username instead.
        let username = fields
            .get(3)
            .map(|u| u.trim())
            .filter(|u| !u.is_empty() && *u != "<default>")
            .map(ToString::to_string);
        // SSH: key at 14, gateway at 8-10, command at 7; SFTP: key at 9 (7 is the ASCII-mode flag).
        let ssh_session = session_type == "0";
        let key_path = match session_type {
            "0" => moba_key_path(fields.get(14).copied()),
            "7" => moba_key_path(fields.get(9).copied()),
            _ => None,
        };
        let (proxy_jump, startup_command) = if ssh_session {
            let proxy_jump = match moba_gateway(&fields) {
                Ok(pj) => pj,
                Err(reason) => {
                    skip(&mut skipped, reason);
                    continue;
                }
            };
            (
                proxy_jump,
                fields
                    .get(7)
                    .map(|c| moba_unescape(c).trim().to_string())
                    .filter(|c| !c.is_empty()),
            )
        } else {
            (None, None)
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
                protocol,
                proxy_jump,
                startup_command,
                password_locked: false,
                ftp_active: false,
                forward_x11: false,
            },
            proto,
        ));
    }

    if !passwords.is_empty() || !credentials.is_empty() {
        for (h, proto) in &mut out {
            // Telnet profiles never store a password: do not decrypt one only to send it to the UI.
            if h.auth != AuthMethod::Password || h.protocol == Protocol::Telnet {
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
            // A [Passwords] entry for this server takes precedence over a general [Credentials] entry matching the username:
            // a credential named "root" must not override the password of every root session.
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

    ImportResult {
        hosts: out.into_iter().map(|(h, _)| h).collect(),
        skipped,
    }
}

/// MobaXterm key paths store the `C` drive letter as `_CurrentDrive_`; flags (`0`/`-1`) and `_Std_` are not paths.
fn moba_key_path(raw: Option<&str>) -> Option<String> {
    // shortcut: always restored as C (the documented meaning); a portable MobaXterm run from another drive would need that letter.
    let path = moba_unescape(raw?.trim());
    let path = match path.strip_prefix("_CurrentDrive_") {
        Some(rest) => format!("C{rest}"),
        None => path,
    };
    (!path.is_empty()
        && !matches!(path.as_str(), "_Std_" | "0" | "1" | "-1")
        && !crate::profiles::is_unc_path(&path))
    .then_some(path)
}

/// MobaXterm text fields escape `;`, `"`, `|` and `%` with these tokens.
fn moba_unescape(s: &str) -> String {
    s.replace("__PTVIRG__", ";")
        .replace("__DBLQUO__", "\"")
        .replace("__PIPE__", "|")
        .replace("__PERCENT__", "%")
}

/// SSH gateway lists (host 8, port 9, user 10; hops separated by `__PIPE__`) as a ProxyJump value `user@host:port,...`.
/// IPv6 hosts are bracketed (`[2001:db8::1]:22`); an invalid gateway host rejects the session.
fn moba_gateway(fields: &[&str]) -> Result<Option<String>, &'static str> {
    let list = |i: usize| -> Vec<&str> {
        fields
            .get(i)
            .map_or(Vec::new(), |s| s.split("__PIPE__").map(str::trim).collect())
    };
    let (hosts, ports, users) = (list(8), list(9), list(10));
    let mut hops = Vec::new();
    for (i, h) in hosts.iter().enumerate().filter(|(_, h)| !h.is_empty()) {
        if !ssh::valid_host(h) {
            return Err(SKIP_INVALID_HOST);
        }
        let user = users
            .get(i)
            .filter(|u| !u.is_empty() && **u != "<default>")
            .map_or(String::new(), |u| format!("{u}@"));
        let port = ports
            .get(i)
            .and_then(|p| p.parse::<u16>().ok())
            .filter(|&p| p > 0)
            .map_or(String::new(), |p| format!(":{p}"));
        let host = if h.contains(':') {
            format!("[{h}]")
        } else {
            h.to_string()
        };
        hops.push(format!("{user}{host}{port}"));
    }
    Ok((!hops.is_empty()).then(|| hops.join(",")))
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
    x11: bool,
}

impl PuttySession {
    fn into_host(self) -> Result<ImportedHost, &'static str> {
        let (protocol, default_port) = match self.protocol.as_deref().map(str::trim) {
            None | Some("") => (Protocol::Ssh, 22),
            Some(p) if p.eq_ignore_ascii_case("ssh") => (Protocol::Ssh, 22),
            Some(p) if p.eq_ignore_ascii_case("telnet") => (Protocol::Telnet, 23),
            Some(p) if p.eq_ignore_ascii_case("serial") => return Err("Serial"),
            Some(p) if p.eq_ignore_ascii_case("raw") => return Err("Raw"),
            Some(p) if p.eq_ignore_ascii_case("rlogin") => return Err("Rlogin"),
            Some(_) => return Err(SKIP_UNSUPPORTED),
        };
        let raw_host = self.host.ok_or(SKIP_INVALID_HOST)?.trim().to_string();
        if raw_host.is_empty() {
            return Err(SKIP_INVALID_HOST);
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
            return Err(SKIP_INVALID_HOST);
        }
        let name = if self.name.trim().is_empty() {
            host.clone()
        } else {
            self.name
        };
        let (auth, key_path) = if protocol == Protocol::Telnet {
            (AuthMethod::Password, None)
        } else {
            let key_path = self
                .key_path
                .filter(|k| !k.is_empty() && !crate::profiles::is_unc_path(k));
            let auth = if key_path.is_some() {
                AuthMethod::Key
            } else {
                AuthMethod::Password
            };
            (auth, key_path)
        };
        Ok(ImportedHost {
            name,
            group: None,
            host,
            port: self.port.filter(|&p| p > 0).unwrap_or(default_port),
            username,
            auth,
            key_path,
            password: None,
            protocol,
            proxy_jump: None,
            startup_command: None,
            password_locked: false,
            ftp_active: false,
            forward_x11: self.x11 && protocol == Protocol::Ssh,
        })
    }
}

/// Decodes WinSCP's standard hex password obfuscation (`PW_MAGIC = 0xA3`, `PW_FLAG = 0xFF`).
fn decrypt_winscp_password(hex_pw: &str, username: &str, hostname: &str) -> Option<String> {
    const PW_MAGIC: u8 = 0xA3;
    const PW_FLAG: u8 = 0xFF;

    let bytes = hex_pw.trim().as_bytes();
    let (pairs, remainder) = bytes.as_chunks::<2>();
    if pairs.is_empty() || !remainder.is_empty() {
        return None;
    }
    let mut raw = Zeroizing::new(Vec::with_capacity(pairs.len()));
    for &[h, l] in pairs {
        let hi = hex_val(h)?;
        let lo = hex_val(l)?;
        raw.push((hi << 4) | lo);
    }

    let mut iter = raw.iter().map(|&b| !(b ^ PW_MAGIC));
    let flag = iter.next()?;
    let len = if flag == PW_FLAG {
        let version = iter.next()?;
        if version != 0x00 {
            return None;
        }
        iter.next()? as usize
    } else {
        flag as usize
    };
    let skip = iter.next()? as usize;
    if iter.len() < skip.saturating_add(len) {
        return None;
    }

    let mut plain = Zeroizing::new(Vec::with_capacity(len));
    plain.extend(iter.skip(skip).take(len));
    if plain.len() != len {
        return None;
    }
    // Validate the borrowed bytes first: a from_utf8 error must not drop the bytes without zeroing them.
    std::str::from_utf8(&plain).ok()?;
    let plain_str = Zeroizing::new(String::from_utf8(std::mem::take(&mut *plain)).ok()?);
    let result = if flag == PW_FLAG {
        let key = format!("{username}{hostname}");
        plain_str.strip_prefix(&key)?.to_string()
    } else {
        plain_str.to_string()
    };
    (!result.is_empty()).then_some(result)
}

#[derive(Default)]
struct WinScpSession {
    name: String,
    group: Option<String>,
    host: Option<String>,
    port: Option<u16>,
    username: Option<String>,
    key_path: Option<String>,
    password_hex: Option<String>,
    fs_protocol: Option<String>,
    ftps: Option<String>,
}

impl WinScpSession {
    fn into_host(self) -> Result<ImportedHost, &'static str> {
        let (protocol, default_port) = match self.fs_protocol.as_deref().map(str::trim) {
            None | Some("") | Some("0") | Some("1") | Some("2") => (Protocol::Ssh, 22),
            Some("5") => match self.ftps.as_deref().map(str::trim) {
                Some("1") => (Protocol::Ftps, 990),
                Some("2") | Some("3") => (Protocol::Ftpes, 21),
                _ => (Protocol::Ftp, 21),
            },
            Some("6") => return Err("WebDAV"),
            Some("7") => return Err("S3"),
            Some(_) => return Err(SKIP_UNSUPPORTED),
        };
        let host = self.host.ok_or(SKIP_INVALID_HOST)?.trim().to_string();
        if host.is_empty() || !ssh::valid_host(&host) {
            return Err(SKIP_INVALID_HOST);
        }
        let name = if self.name.trim().is_empty() {
            host.clone()
        } else {
            self.name
        };
        let username = self.username.filter(|u| !u.is_empty());
        let key_path = if protocol == Protocol::Ssh {
            self.key_path
                .filter(|k| !k.is_empty() && !crate::profiles::is_unc_path(k))
        } else {
            None
        };
        let auth = if key_path.is_some() {
            AuthMethod::Key
        } else {
            AuthMethod::Password
        };
        let password = (auth == AuthMethod::Password)
            .then(|| {
                self.password_hex.as_deref().and_then(|hex| {
                    decrypt_winscp_password(hex, username.as_deref().unwrap_or(""), &host)
                })
            })
            .flatten();

        Ok(ImportedHost {
            name,
            group: self.group,
            host,
            port: self.port.filter(|&p| p > 0).unwrap_or(default_port),
            username,
            auth,
            key_path,
            password,
            protocol,
            proxy_jump: None,
            startup_command: None,
            password_locked: false,
            ftp_active: false,
            forward_x11: false,
        })
    }
}

/// Extracts SSH/SFTP/SCP and FTP/FTPS/FTPES sessions from the `[Sessions\...]` sections of `WinSCP.ini`.
pub fn parse_winscp_ini(text: &str) -> ImportResult {
    const PREFIX: &str = r"sessions\";
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut out = ImportResult::default();
    let mut current: Option<WinScpSession> = None;

    let flush = |cur: &mut Option<WinScpSession>, out: &mut ImportResult| {
        if let Some(sess) = cur.take()
            && out.hosts.len() < MAX_HOSTS
        {
            match sess.into_host() {
                Ok(host) => out.hosts.push(host),
                Err(reason) => skip(&mut out.skipped, reason),
            }
        }
    };

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            flush(&mut current, &mut out);
            if out.hosts.len() >= MAX_HOSTS {
                break;
            }
            let sec = &line[1..line.len() - 1];
            if sec
                .get(..PREFIX.len())
                .is_some_and(|p| p.eq_ignore_ascii_case(PREFIX))
            {
                let raw_path = &sec[PREFIX.len()..];
                if !raw_path.is_empty() && !raw_path.eq_ignore_ascii_case("Default%20Settings") {
                    let parts: Vec<String> = raw_path
                        .split('/')
                        .map(decode_munged)
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .collect();
                    if let Some((last, parents)) = parts.split_last() {
                        let group = (!parents.is_empty()).then(|| parents.join("/"));
                        current = Some(WinScpSession {
                            name: last.clone(),
                            group,
                            ..Default::default()
                        });
                    }
                }
            }
            continue;
        }
        let Some(sess) = current.as_mut() else {
            continue;
        };
        let Some((lhs, rhs)) = line.split_once('=') else {
            continue;
        };
        let key = lhs.trim();
        let val = rhs.trim();
        if key.eq_ignore_ascii_case("HostName") {
            sess.host = Some(decode_munged(val));
        } else if key.eq_ignore_ascii_case("PortNumber") {
            sess.port = val.parse::<u16>().ok();
        } else if key.eq_ignore_ascii_case("UserName") {
            sess.username = Some(decode_munged(val));
        } else if key.eq_ignore_ascii_case("PublicKeyFile") {
            sess.key_path = Some(decode_munged(val));
        } else if key.eq_ignore_ascii_case("Password") {
            sess.password_hex = (!val.is_empty()).then(|| val.to_string());
        } else if key.eq_ignore_ascii_case("FSProtocol") {
            sess.fs_protocol = Some(val.to_string());
        } else if key.eq_ignore_ascii_case("FTPS") {
            sess.ftps = Some(val.to_string());
        }
    }
    flush(&mut current, &mut out);
    out
}

/// Extracts PuTTY SSH sessions from a Windows Registry `.reg` export.
pub fn parse_putty_reg(text: &str) -> ImportResult {
    // PuTTY and KiTTY sessions under HKEY_CURRENT_USER or HKEY_USERS\<SID>.
    const MARKERS: [&str; 2] = [
        r"\software\simontatham\putty\sessions\",
        r"\software\9bis.com\kitty\sessions\",
    ];
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut out = ImportResult::default();
    let mut current: Option<PuttySession> = None;

    let flush = |cur: &mut Option<PuttySession>, out: &mut ImportResult| {
        if let Some(sess) = cur.take()
            && out.hosts.len() < MAX_HOSTS
        {
            match sess.into_host() {
                Ok(host) => out.hosts.push(host),
                Err(reason) => skip(&mut out.skipped, reason),
            }
        }
    };

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            flush(&mut current, &mut out);
            if out.hosts.len() >= MAX_HOSTS {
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
                    name: decode_munged(raw_name),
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
        } else if key.eq_ignore_ascii_case("X11Forward") {
            sess.x11 = reg_dword(val).is_some_and(|n| n != 0);
        } else if key.eq_ignore_ascii_case("PortNumber")
            && let Some(n) = reg_dword(val)
            && let Ok(p) = u16::try_from(n)
        {
            sess.port = Some(p);
        }
    }
    flush(&mut current, &mut out);
    out
}

/// `dword:0000abcd` (hex) from a `.reg` export.
fn reg_dword(val: &str) -> Option<u32> {
    let hex = val
        .get(..6)
        .filter(|p| p.eq_ignore_ascii_case("dword:"))
        .and_then(|_| val.get(6..))?;
    u32::from_str_radix(hex.trim(), 16).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn random_inputs_importers() {
        let samples = [
            "<Server><Host>a.test</Host><Port>22</Port><Protocol>1</Protocol></Server>",
            "[Bookmarks]\nweb=#109#0%192.0.2.1%22%root#MobaFont\n",
            "[Sessions\\a]\nHostName=a.test\nPortNumber=22",
            "[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\a]\n\"HostName\"=\"a.test\"",
        ];
        for sample in samples {
            for bytes in crate::tests::random_inputs(sample.as_bytes()) {
                let text = String::from_utf8_lossy(&bytes);
                for result in [
                    parse_filezilla_xml(&text),
                    parse_mobaxterm(&text, None),
                    parse_winscp_ini(&text),
                    parse_putty_reg(&text),
                ] {
                    assert!(result.hosts.len() <= MAX_HOSTS);
                    assert!(result.skipped.len() <= MAX_HOSTS);
                }
            }
        }
    }

    fn encrypt_moba(master: &str, plain: &str) -> String {
        let digest = Sha512::digest(master.as_bytes());
        let cipher = Aes256::new_from_slice(&digest[..32]).unwrap();
        let mut shift = Array::from([0u8; 16]);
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
        const ALPH: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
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

    #[test]
    fn parses_filezilla_nested_folders_and_protocols() {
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
      <Server>
        <Host>unknown.example.com</Host>
        <Port>443</Port>
        <Protocol>9</Protocol>
        <User>u</User>
        <Name>Unknown Proto</Name>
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

        let hosts = parse_filezilla_xml(xml).hosts;
        assert_eq!(hosts.len(), 3);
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
                protocol: Protocol::Ssh,
                proxy_jump: None,
                startup_command: None,
                password_locked: false,
                ftp_active: false,
                forward_x11: false,
            }
        );
        assert_eq!(
            hosts[1],
            ImportedHost {
                name: "Legacy FTP".into(),
                group: Some("Production".into()),
                host: "ftp.example.com".into(),
                port: 21,
                username: Some("ftpuser".into()),
                auth: AuthMethod::Password,
                key_path: None,
                password: None,
                protocol: Protocol::Ftp,
                proxy_jump: None,
                startup_command: None,
                password_locked: false,
                ftp_active: false,
                forward_x11: false,
            }
        );
        assert_eq!(
            hosts[2],
            ImportedHost {
                name: "bare.example.com".into(),
                group: None,
                host: "bare.example.com".into(),
                port: 22,
                username: None,
                auth: AuthMethod::Password,
                key_path: None,
                password: None,
                protocol: Protocol::Ssh,
                proxy_jump: None,
                startup_command: None,
                password_locked: false,
                ftp_active: false,
                forward_x11: false,
            }
        );
    }

    #[test]
    fn parses_filezilla_ftp_ftps_ftpes_anonymous_and_recentservers() {
        let sitemanager = r#"<?xml version="1.0" encoding="UTF-8"?>
<FileZilla3 version="3.66.5">
  <Servers>
    <Server>
      <Host>ftp.example.com</Host>
      <Protocol>0</Protocol>
      <Logontype>0</Logontype>
      <User>ignored-anon</User>
      <Pass encoding="base64">aWdub3JlZA==</Pass>
      <Name>Anon FTP</Name>
      <Parameter Name="other">active</Parameter>
      <Parameter Name="data_mode_override">active</Parameter>
    </Server>
    <Server>
      <Host>ftps.example.com</Host>
      <Protocol>3</Protocol>
      <Logontype>1</Logontype>
      <User>tlsuser</User>
      <Pass encoding="base64">c2VjcmV0</Pass>
      <Name>Implicit FTPS</Name>
      <Parameter Name="data_mode_override">passive</Parameter>
    </Server>
    <Server>
      <Host>ftpes.example.com</Host>
      <Protocol>4</Protocol>
      <Logontype>1</Logontype>
      <User>expuser</User>
      <Pass>plainpw</Pass>
      <Name>Explicit FTPS</Name>
    </Server>
  </Servers>
</FileZilla3>"#;

        let recentservers = r#"<?xml version="1.0" encoding="UTF-8"?>
<FileZilla3 version="3.66.5">
  <RecentServers>
    <Server>
      <Host>FTPS.EXAMPLE.COM</Host>
      <Port>990</Port>
      <Protocol>3</Protocol>
      <Logontype>1</Logontype>
      <User>tlsuser</User>
    </Server>
    <Server>
      <Host>quick.example.com</Host>
      <Port>2121</Port>
      <Protocol>0</Protocol>
      <Logontype>1</Logontype>
      <User>quick</User>
      <Pass encoding="base64">cXVpY2twdw==</Pass>
    </Server>
  </RecentServers>
</FileZilla3>"#;

        let primary = parse_filezilla_xml(sitemanager).hosts;
        assert_eq!(primary.len(), 3);
        assert_eq!(
            primary[0],
            ImportedHost {
                name: "Anon FTP".into(),
                group: None,
                host: "ftp.example.com".into(),
                port: 21,
                username: None,
                auth: AuthMethod::Password,
                key_path: None,
                password: None,
                protocol: Protocol::Ftp,
                proxy_jump: None,
                startup_command: None,
                password_locked: false,
                ftp_active: true,
                forward_x11: false,
            }
        );
        assert_eq!(
            primary[1],
            ImportedHost {
                name: "Implicit FTPS".into(),
                group: None,
                host: "ftps.example.com".into(),
                port: 990,
                username: Some("tlsuser".into()),
                auth: AuthMethod::Password,
                key_path: None,
                password: Some("secret".into()),
                protocol: Protocol::Ftps,
                proxy_jump: None,
                startup_command: None,
                password_locked: false,
                ftp_active: false,
                forward_x11: false,
            }
        );
        assert_eq!(
            primary[2],
            ImportedHost {
                name: "Explicit FTPS".into(),
                group: None,
                host: "ftpes.example.com".into(),
                port: 21,
                username: Some("expuser".into()),
                auth: AuthMethod::Password,
                key_path: None,
                password: Some("plainpw".into()),
                protocol: Protocol::Ftpes,
                proxy_jump: None,
                startup_command: None,
                password_locked: false,
                ftp_active: false,
                forward_x11: false,
            }
        );

        let recent = parse_filezilla_xml(recentservers).hosts;
        assert_eq!(recent.len(), 2);
        assert_eq!(recent[1].name, "quick.example.com");
        assert_eq!(recent[1].protocol, Protocol::Ftp);
        assert_eq!(recent[1].port, 2121);
        assert_eq!(recent[1].password.as_deref(), Some("quickpw"));

        let merged = merge_filezilla_hosts(
            ImportResult {
                hosts: primary,
                skipped: vec!["S3"],
            },
            ImportResult {
                hosts: recent,
                skipped: vec![SKIP_INVALID_HOST],
            },
        );
        assert_eq!(merged.hosts.len(), 4);
        assert_eq!(merged.hosts[1].name, "Implicit FTPS");
        assert_eq!(merged.hosts[3].host, "quick.example.com");
        assert_eq!(merged.skipped, ["S3", SKIP_INVALID_HOST]);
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
      <User>alice</User>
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

        let hosts = parse_filezilla_xml(xml).hosts;
        assert_eq!(hosts.len(), 4);
        assert_eq!(hosts[0].auth, AuthMethod::Password);
        assert_eq!(hosts[0].password.as_deref(), Some("secret123"));
        assert_eq!(hosts[1].auth, AuthMethod::Password);
        assert_eq!(hosts[1].password.as_deref(), Some("a&b "));
        assert_eq!(hosts[2].auth, AuthMethod::Password);
        assert_eq!(hosts[2].password, None);
        // The master-password-protected password is reported, not dropped silently.
        let locked: Vec<_> = hosts.iter().map(|h| h.password_locked).collect();
        assert_eq!(locked, [false, false, true, false]);
        assert_eq!(hosts[3].auth, AuthMethod::Key);
        assert_eq!(
            hosts[3].key_path.as_deref(),
            Some("/home/u/.ssh/id_ed25519")
        );
        assert_eq!(hosts[3].password, None);
    }

    #[test]
    fn filezilla_reports_skipped_sites_and_result_json() {
        let xml = r#"<FileZilla3><Servers>
    <Server><Host>s3.example.com</Host><Protocol>7</Protocol><Name>Bucket</Name></Server>
    <Server><Host>dav.example.com</Host><Protocol>9</Protocol><Name>Dav</Name></Server>
    <Server><Host>cloud.example.com</Host><Protocol>15</Protocol><Name>Cloud</Name></Server>
    <Server><Host></Host><Protocol>1</Protocol><Name>Empty</Name></Server>
    <Server><Host>sftp.example.com</Host><Protocol>1</Protocol><User>alice</User>
      <Pass encoding="crypt" pubkey="abc">encrypted</Pass><Logontype>1</Logontype><Name>Locked</Name></Server>
</Servers></FileZilla3>"#;
        let res = parse_filezilla_xml(xml);
        assert_eq!(
            res.skipped,
            ["S3", "WebDAV", SKIP_UNSUPPORTED, SKIP_INVALID_HOST]
        );
        let v = serde_json::to_value(&res).unwrap();
        assert_eq!(v["skipped"][0], "S3");
        assert_eq!(v["hosts"][0]["passwordLocked"], true);
        crate::types::api_ts::assert_matches("ImportResult", &v);
        // `passwordLocked` is left out when false; `password` when none.
        let plain =
            parse_filezilla_xml("<Server><Host>192.0.2.1</Host><Protocol>1</Protocol></Server>");
        let host = serde_json::to_value(&plain.hosts[0]).unwrap();
        assert!(host.get("passwordLocked").is_none());
        assert!(host.get("ftpActive").is_none());
        let active = parse_filezilla_xml(
            r#"<Server><Host>192.0.2.1</Host><Protocol>6</Protocol><Parameter Name="data_mode_override">active</Parameter></Server>"#,
        );
        let host = serde_json::to_value(&active.hosts[0]).unwrap();
        assert_eq!(host["ftpActive"], true);
        // Older FileZilla versions write <PasvMode>; an SFTP site never gets the FTP-only flag.
        let old = |proto: &str, mode: &str| {
            parse_filezilla_xml(&format!(
                "<Server><Host>192.0.2.1</Host><Protocol>{proto}</Protocol><PasvMode>{mode}</PasvMode></Server>"
            ))
            .hosts[0]
                .ftp_active
        };
        assert!(old("0", "MODE_ACTIVE"));
        assert!(!old("0", "MODE_PASSIVE"));
        assert!(!old("0", "MODE_DEFAULT"));
        assert!(!old("1", "MODE_ACTIVE"));
    }

    #[test]
    fn parses_mobaxterm_ssh_and_sftp_and_skips_other_protocols() {
        let ini = "\u{feff}[Bookmarks]\r\n\
SubRep=\r\n\
ImgNum=42\r\n\
prod-web=#109#0%198.51.100.5%22%ubuntu%%-1%-1%%%%%0%0%1%/home/u/.ssh/prod_key%%-1%0%0%0%%1080%%0%0%1#MobaFont\r\n\
win-rdp=#91#4%198.51.100.9%3389%Administrator%0%0#MobaFont\r\n\
vnc-a=#128#5%198.51.100.10%5900%%#MobaFont\r\n\
vnc-b=#128#5%198.51.100.11%5900%%#MobaFont\r\n\
no-host=#109#0%%22%root%#MobaFont\r\n\
odd=#109#99%198.51.100.12%22%root%#MobaFont\r\n\
[Bookmarks_1]\r\n\
SubRep=Staging\\DB\r\n\
ImgNum=41\r\n\
sftp-box=#140#7%sftp.example.com%2222%backup%-1%0%%-1%0%_CurrentDrive_:\\keys\\sftp.ppk%0%%1080%%%%-1#MobaFont\r\n\
jump-app=#109#0%192.0.2.30%22%<default>%%-1%-1%sudo -i__PTVIRG__ echo __DBLQUO__a__PIPE__b__DBLQUO__%bastion.example%2222%alice%0%-1%0%_CurrentDrive_:\\Users\\alice\\id.ppk%%-1%0%0%0%%1080%%0%0%1#MobaFont\r\n\
[Misc]\r\n\
ignored=#109#0%ignored.example.com%22%root%\r\n";

        let res = parse_mobaxterm(ini, None);
        assert_eq!(
            res.skipped,
            ["RDP", "VNC", "VNC", SKIP_INVALID_HOST, SKIP_UNSUPPORTED]
        );
        let hosts = res.hosts;
        assert_eq!(hosts.len(), 3);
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
                protocol: Protocol::Ssh,
                proxy_jump: None,
                startup_command: None,
                password_locked: false,
                ftp_active: false,
                forward_x11: false,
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
                key_path: Some(r"C:\keys\sftp.ppk".into()),
                password: None,
                protocol: Protocol::Ssh,
                proxy_jump: None,
                startup_command: None,
                password_locked: false,
                ftp_active: false,
                forward_x11: false,
            }
        );
        assert_eq!(
            hosts[2],
            ImportedHost {
                name: "jump-app".into(),
                group: Some("Staging/DB".into()),
                host: "192.0.2.30".into(),
                port: 22,
                username: None,
                auth: AuthMethod::Key,
                key_path: Some(r"C:\Users\alice\id.ppk".into()),
                password: None,
                protocol: Protocol::Ssh,
                proxy_jump: Some("alice@bastion.example:2222".into()),
                startup_command: Some(r#"sudo -i; echo "a|b""#.into()),
                password_locked: false,
                ftp_active: false,
                forward_x11: false,
            }
        );
        // Multi-hop gateways keep their order; a missing user or port is left out.
        let fields: Vec<&str> = "0%h%22%u%%-1%-1%%b1__PIPE__b2%22__PIPE__%alice__PIPE__"
            .split('%')
            .collect();
        assert_eq!(moba_gateway(&fields), Ok(Some("alice@b1:22,b2".into())));
        assert_eq!(
            moba_gateway(&["0", "h", "22", "u", "", "", "", "", ""]),
            Ok(None)
        );
        // IPv6 gateways are bracketed so the port stays separable; an invalid gateway host skips the session.
        let v6 = [
            "0",
            "h",
            "22",
            "u",
            "",
            "",
            "",
            "",
            "2001:db8::1__PIPE__2001:db8::2",
            "2222",
            "alice",
        ];
        assert_eq!(
            moba_gateway(&v6),
            Ok(Some("alice@[2001:db8::1]:2222,[2001:db8::2]".into()))
        );
        let res = parse_mobaxterm(
            "[Bookmarks]\nbad=#109#0%192.0.2.30%22%u%%-1%-1%%bad host%22%alice#MobaFont\n",
            None,
        );
        assert!(res.hosts.is_empty());
        assert_eq!(res.skipped, [SKIP_INVALID_HOST]);
    }

    #[test]
    fn mobaxterm_short_lines_late_subrep_and_key_path_escapes() {
        let master = "Synthetic-Master-3";
        let pw = encrypt_moba(master, "telnet-secret");
        // A .reg export can list SubRep after the sessions of its key; a 3-field Telnet line is still a session.
        let ini = format!(
            "[Bookmarks_1]\n\
router=#98#1%192.0.2.41%2323#MobaFont\n\
box=#140#7%192.0.2.42%22%alice%-1%0%%-1%0%_CurrentDrive_:\\keys\\a__PERCENT__b_CurrentDrive_.ppk#MobaFont\n\
SubRep=Lab\\Net\n\
[Bookmarks_2]\n\
other=#109#0%192.0.2.43%22%bob#MobaFont\n\
[Passwords]\n\
192.0.2.41={pw}\n"
        );
        let hosts = parse_mobaxterm(&ini, Some(master)).hosts;
        let summary: Vec<_> = hosts
            .iter()
            .map(|h| (h.name.as_str(), h.group.as_deref(), h.port, h.protocol))
            .collect();
        assert_eq!(
            summary,
            [
                ("router", Some("Lab/Net"), 2323, Protocol::Telnet),
                ("box", Some("Lab/Net"), 22, Protocol::Ssh),
                ("other", None, 22, Protocol::Ssh),
            ]
        );
        // Telnet profiles store no password, so none is decrypted for them.
        assert_eq!(hosts[0].password, None);
        // Only the leading `_CurrentDrive_` is the drive; escapes are decoded.
        assert_eq!(
            hosts[1].key_path.as_deref(),
            Some(r"C:\keys\a%b_CurrentDrive_.ppk")
        );
    }

    #[test]
    fn imported_host_debug_redacts_password() {
        let mut h = parse_mobaxterm("[Bookmarks]\nweb=#109#0%192.0.2.1%22%root#MobaFont\n", None)
            .hosts
            .remove(0);
        h.password = Some("hunter2-secret".into());
        let dbg = format!("{h:?}");
        assert!(!dbg.contains("hunter2-secret"));
        assert!(dbg.contains("<redacted>"));
    }

    #[test]
    fn skipped_list_is_capped() {
        let mut ini = String::from("[Bookmarks]\n");
        for i in 0..MAX_HOSTS + 10 {
            ini.push_str(&format!("rdp{i}=#91#4%192.0.2.9%3389%u#MobaFont\n"));
        }
        assert_eq!(parse_mobaxterm(&ini, None).skipped.len(), MAX_HOSTS);
    }

    #[test]
    fn filezilla_locked_only_for_a_stored_crypt_password() {
        let site = |pass: &str, logon: &str| {
            parse_filezilla_xml(&format!(
                "<Server><Host>192.0.2.7</Host><Protocol>1</Protocol><User>alice</User>\
<Logontype>{logon}</Logontype>{pass}</Server>"
            ))
            .hosts[0]
                .password_locked
        };
        assert!(site(r#"<Pass encoding="crypt" pubkey="k">abc</Pass>"#, "1"));
        assert!(!site(r#"<Pass encoding="crypt"/>"#, "1"));
        assert!(!site(r#"<Pass encoding="crypt"></Pass>"#, "1"));
        assert!(!site(
            r#"<Pass encoding="crypt" pubkey="k">abc</Pass>"#,
            "2"
        ));
        assert!(!site(
            r#"<Pass encoding="crypt" pubkey="k">abc</Pass>"#,
            "3"
        ));
    }

    #[test]
    fn parses_mobaxterm_ftp_and_telnet_sessions() {
        let master = "Synthetic-Master-2";
        let pw = encrypt_moba(master, "test-password");
        let ini = format!(
            "[Bookmarks]\r\n\
vsftpd=#130#6%192.0.2.40%%alice%-1%0%%0#MobaFont\r\n\
router=#98#1%192.0.2.41%2323%%%-1#MobaFont\r\n\
[Passwords]\r\n\
alice@192.0.2.40={pw}\r\n"
        );
        let hosts = parse_mobaxterm(&ini, Some(master)).hosts;
        let summary: Vec<_> = hosts
            .iter()
            .map(|h| {
                (
                    h.name.as_str(),
                    h.protocol,
                    h.port,
                    h.username.as_deref(),
                    h.auth,
                    h.key_path.as_deref(),
                    h.password.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            summary,
            [
                (
                    "vsftpd",
                    Protocol::Ftp,
                    21,
                    Some("alice"),
                    AuthMethod::Password,
                    None,
                    Some("test-password"),
                ),
                (
                    "router",
                    Protocol::Telnet,
                    2323,
                    None,
                    AuthMethod::Password,
                    None,
                    None,
                ),
            ]
        );
    }

    #[test]
    fn mobaxterm_master_decrypt_matches_fixed_vector() {
        // Fake vector produced by the aes 0.8 implementation; guards the cipher API port.
        const CT: &str = "li8aPWy5Q+RdWf5eJCk=";
        assert_eq!(encrypt_moba("fake-master-pw", "Fake-Secret!42"), CT);
        let plain = decrypt_mobaxterm_master("fake-master-pw", CT).unwrap();
        assert_eq!(plain.as_str(), "Fake-Secret!42");
        assert!(decrypt_mobaxterm_master("wrong-master-pw", CT).is_none());
        // The same value with MobaXterm's `@`/`_` base64 alphabet
        let alt = decrypt_mobaxterm_master("fake-master-pw", &CT.replace('+', "@")).unwrap();
        assert_eq!(alt.as_str(), "Fake-Secret!42");
    }

    #[test]
    fn mobaxterm_25_random_iv_values_decrypt() {
        // Fake vector built with `openssl enc -aes-256-cfb8`: `_@`, a 16-character IV, 2 characters, base64 ciphertext.
        const CT: &str = "_@Q7fK2mXp9LzR4tWbAAjAzCeyVY47ZBWDauyRQ=";
        let plain = decrypt_mobaxterm_master("fake-master-pw", CT).unwrap();
        assert_eq!(plain.as_str(), "Fake-Secret!42");
        assert!(decrypt_mobaxterm_master("wrong-master-pw", CT).is_none());
        assert!(decrypt_mobaxterm_master("fake-master-pw", "_@Q7fK2mXp").is_none());
    }

    #[test]
    fn decrypts_mobaxterm_passwords_and_credentials_with_master_password() {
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

        let hosts = parse_mobaxterm(&ini, Some(master)).hosts;
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[0].auth, AuthMethod::Password);
        // A server-specific [Passwords] entry wins over the general credential named "root".
        assert_eq!(hosts[0].password.as_deref(), Some("root-secret"));
        assert_eq!(hosts[0].username.as_deref(), Some("root"));
        assert_eq!(hosts[1].username.as_deref(), Some("dbadmin"));
        assert_eq!(hosts[1].password.as_deref(), Some("cred-secret"));

        // A wrong master password returns no garbage data
        let wrong = parse_mobaxterm(&ini, Some("WrongPass")).hosts;
        assert_eq!(wrong[0].password, None);
        assert_eq!(wrong[1].password, None);
    }

    #[test]
    fn mobaxterm_ansi_ini_and_section_case() {
        let mut ini = b"[bookmarks]\r\n".to_vec();
        ini.extend_from_slice(b"Server \xc7 \x80=#109#0%h.example.com%22%u%%-1%-1#MobaFont\r\n");
        // decode_cp1252 directly: on Windows decode_ini_bytes uses the machine's ANSI code page, which may not be 1252.
        let hosts = parse_mobaxterm(&decode_cp1252(&ini), None).hosts;
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].name, "Server Ç €");
        #[cfg(not(windows))]
        assert_eq!(decode_ini_bytes(ini.clone()), decode_cp1252(&ini));
        assert_eq!(decode_ini_bytes("ğ".as_bytes().to_vec()), "ğ");
    }

    #[cfg(windows)]
    #[test]
    fn decodes_turkish_ansi_code_page() {
        // "Şube Ğİı" in Windows-1254 (Turkish ANSI), which Windows-1252 would turn into "Þube ÐÝý".
        let bytes = b"\xdeube \xd0\xdd\xfd";
        assert_eq!(decode_code_page(bytes, 1254).as_deref(), Some("Şube Ğİı"));
        assert_eq!(decode_code_page(b"", CP_ACP).as_deref(), Some(""));
        assert_eq!(decode_code_page(b"plain", CP_ACP).as_deref(), Some("plain"));
        // Not valid UTF-8: with a UTF-8 ANSI code page this must fail (falling back to cp1252), not yield U+FFFD.
        assert_eq!(decode_code_page(b"Server \xc7 \x80", 65001), None);
    }

    fn utf16le_with_bom(s: &str) -> Vec<u8> {
        let mut out = vec![0xFF, 0xFE];
        out.extend(s.encode_utf16().flat_map(u16::to_le_bytes));
        out
    }

    #[test]
    fn mobaxterm_registry_export_utf16_to_sessions() {
        let master = "Synthetic-Master-1";
        let pw = encrypt_moba(master, "web-pass");
        let cred = encrypt_moba(master, "ops-pass");
        let reg = format!(
            "Windows Registry Editor Version 5.00\r\n\r\n\
[HKEY_CURRENT_USER\\Software\\Mobatek\\MobaXterm]\r\n\
\"SessionP\"=\"synthetic\"\r\n\r\n\
[HKEY_CURRENT_USER\\Software\\Mobatek\\MobaXterm\\Bookmarks]\r\n\
\"SubRep\"=\"\"\r\n\
\"ImgNum\"=\"42\"\r\n\
\"203.0.113.20 (web-1)\"=\"#109#0%203.0.113.20%22%root%%-1%-1%%%22%%0%0%0%%%-1%0%0%0%%1080%%0%0%1#MobaFont%10%0%0%-1%15%236,236,236%30,30,30%180,180,192%0%-1%0%%xterm%-1%0%_Std_Colors_0_%80%24%0%1%-1%<none>%%0%0%-1#0# #-1\"\r\n\
\"Server ğüşİ \\\"x\\\"\"=\"#109#0%203.0.113.20%22%ops%%-1%-1#MobaFont\"\r\n\
\"Remote desktop\"=\"#91#4%win.example.com%3389%admin%0%0#MobaFont\"\r\n\
\"Flags\"=dword:00000001\r\n\r\n\
[HKEY_CURRENT_USER\\Software\\Mobatek\\MobaXterm\\Bookmarks_1]\r\n\
\"SubRep\"=\"Prod\\\\DB\"\r\n\
\"ImgNum\"=\"41\"\r\n\
\"203.0.113.20 (backup)\"=\"#109#0%203.0.113.20%2222%backup%%-1%-1#MobaFont\"\r\n\
\"files\"=\"#140#7%203.0.113.20%22%deploy%%-1%-1#MobaFont\"\r\n\r\n\
[HKEY_CURRENT_USER\\Software\\Mobatek\\MobaXterm\\P]\r\n\
\"ssh22:root@203.0.113.20\"=\"{pw}\"\r\n\r\n\
[HKEY_CURRENT_USER\\Software\\Mobatek\\MobaXterm\\C]\r\n\
\"ops\"=\"ops:{cred}\"\r\n"
        );
        let text = mobaxterm_ini_text(decode_ini_bytes(utf16le_with_bom(&reg)));

        let hosts = parse_mobaxterm(&text, None).hosts;
        let summary: Vec<_> = hosts
            .iter()
            .map(|h| {
                (
                    h.name.as_str(),
                    h.group.as_deref(),
                    h.port,
                    h.username.as_deref(),
                    h.password.is_some(),
                )
            })
            .collect();
        assert_eq!(
            summary,
            [
                ("203.0.113.20 (web-1)", None, 22, Some("root"), false),
                ("Server ğüşİ \"x\"", None, 22, Some("ops"), false),
                (
                    "203.0.113.20 (backup)",
                    Some("Prod/DB"),
                    2222,
                    Some("backup"),
                    false
                ),
                ("files", Some("Prod/DB"), 22, Some("deploy"), false),
            ]
        );
        assert!(hosts.iter().all(|h| h.host == "203.0.113.20"));

        let hosts = parse_mobaxterm(&text, Some(master)).hosts;
        assert_eq!(hosts[0].password.as_deref(), Some("web-pass"));
        assert_eq!(hosts[1].password.as_deref(), Some("ops-pass"));
        assert_eq!(hosts[2].password, None);

        // Wrong master password: sessions still come through, passwords do not
        let wrong = parse_mobaxterm(&text, Some("wrong")).hosts;
        assert_eq!(wrong.len(), 4);
        assert!(wrong.iter().all(|h| h.password.is_none()));

        // An INI file is left as is
        assert_eq!(mobaxterm_ini_text("[Bookmarks]\n".into()), "[Bookmarks]\n");
    }

    #[test]
    fn mobaxterm_registry_query_output_to_sessions() {
        let list = "\r\nHKEY_CURRENT_USER\\Software\\Mobatek\\MobaXterm\\Bookmarks\r\n\
HKEY_CURRENT_USER\\Software\\Mobatek\\MobaXterm\\Bookmarks_1\r\n\
HKEY_CURRENT_USER\\Software\\Mobatek\\MobaXterm\\Bookmarks_12\r\n\
HKEY_CURRENT_USER\\Software\\Mobatek\\MobaXterm\\Bookmarks_x\r\n\
HKEY_CURRENT_USER\\Software\\Mobatek\\MobaXterm\\Other\\Bookmarks\r\n\
HKEY_CURRENT_USER\\Software\\Mobatek\\MobaXterm\r\n\
End of search: 6 match(es) found.\r\n";
        assert_eq!(
            moba_bookmark_keys(list),
            [
                "HKEY_CURRENT_USER\\Software\\Mobatek\\MobaXterm\\Bookmarks",
                "HKEY_CURRENT_USER\\Software\\Mobatek\\MobaXterm\\Bookmarks_1",
                "HKEY_CURRENT_USER\\Software\\Mobatek\\MobaXterm\\Bookmarks_12",
            ]
        );

        let master = "Synthetic-Master-2";
        let mut bookmarks = String::from("[Bookmarks]\n");
        let mut p_out = b"\r\nHKEY_CURRENT_USER\\Software\\Mobatek\\MobaXterm\\P\r\n".to_vec();
        for i in 0..5 {
            bookmarks.push_str(&format!(
                "u{i} on db=#109#0%db.example.com%22%u{i}%%-1%-1#MobaFont\n"
            ));
            let line = format!(
                "    ssh22:u{i}@db.example.com    REG_SZ    {}\r\n",
                encrypt_moba(master, &format!("pw-{i}"))
            );
            p_out.extend_from_slice(line.as_bytes());
        }
        // Lines mangled by the console code page are skipped (u3: OEM byte, u4: '?')
        let pos = p_out.windows(2).position(|w| w == b"u3").unwrap();
        p_out[pos] = 0x81;
        let pos = p_out.windows(2).position(|w| w == b"u4").unwrap();
        p_out[pos] = b'?';
        let c_out =
            b"\r\nHKEY_CURRENT_USER\\Software\\Mobatek\\MobaXterm\\C\r\n    empty    REG_SZ\r\n";

        let ini = format!(
            "{bookmarks}\n{}\n{}",
            reg_query_to_ini("Passwords", &p_out),
            reg_query_to_ini("Credentials", c_out)
        );
        assert!(!ini.contains("empty"));
        let hosts = parse_mobaxterm(&ini, Some(master)).hosts;
        let pws: Vec<_> = hosts.iter().map(|h| h.password.as_deref()).collect();
        assert_eq!(pws, [Some("pw-0"), Some("pw-1"), Some("pw-2"), None, None]);
        assert!(
            parse_mobaxterm(&ini, Some("wrong"))
                .hosts
                .iter()
                .all(|h| h.password.is_none())
        );
    }

    #[tokio::test]
    async fn mobaxterm_auto_detect_is_skipped_off_windows() {
        if !cfg!(windows) {
            assert_eq!(
                import_mobaxterm(None, Some("x".into())).await,
                Ok(ImportResult::default())
            );
        }
    }

    #[test]
    fn filezilla_comments_and_logontype() {
        let xml = "<Servers><Server><!-- <Host>wrong.example.com</Host> --><Host>right.example.com</Host>\
<Protocol>1</Protocol><Logontype>1</Logontype><User>u</User><Keyfile>/old/key</Keyfile>\
<Pass>secret</Pass></Server><!-- <Server><Host>x</Host><Protocol>1</Protocol></Server>";
        let hosts = parse_filezilla_xml(xml).hosts;
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].host, "right.example.com");
        assert_eq!(
            (hosts[0].auth, hosts[0].key_path.as_deref()),
            (AuthMethod::Password, None)
        );
        assert_eq!(hosts[0].password.as_deref(), Some("secret"));
    }

    #[test]
    fn putty_hkey_users_and_kitty() {
        let reg = "[HKEY_USERS\\S-1-5-21-1\\Software\\SimonTatham\\PuTTY\\Sessions\\a]\r\n\"HostName\"=\"a.example.com\"\r\n\
[HKEY_CURRENT_USER\\Software\\9bis.com\\KiTTY\\Sessions\\k]\r\n\"HostName\"=\"k.example.com\"\r\n\
[HKEY_CURRENT_USER\\Software\\Other\\Sessions\\x]\r\n\"HostName\"=\"x.example.com\"\r\n";
        let names: Vec<_> = parse_putty_reg(reg)
            .hosts
            .into_iter()
            .map(|h| h.host.clone())
            .collect();
        assert_eq!(names, ["a.example.com", "k.example.com"]);
    }

    #[tokio::test]
    async fn import_paths_must_be_absolute() {
        assert_eq!(
            import_mobaxterm(Some("relative.ini".into()), None).await,
            Err("err.fs.absolute".into())
        );
        assert_eq!(
            import_winscp("relative.ini".into()).await,
            Err("err.fs.absolute".into())
        );
        assert_eq!(
            import_putty("relative.reg".into()).await,
            Err("err.fs.absolute".into())
        );
        assert_eq!(
            import_putty(r"\\fileserver\share\putty.reg".into()).await,
            Err("err.fs.invalidPath".into())
        );
    }

    #[test]
    fn putty_x11_forward_is_any_non_zero_dword() {
        let reg = |v: &str| {
            format!(
                "[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\s]\r\n\
                 \"HostName\"=\"192.0.2.1\"\r\n\"X11Forward\"={v}\r\n"
            )
        };
        for (v, on) in [
            ("dword:00000001", true),
            ("dword:00000002", true),
            ("dword:ffffffff", true),
            ("dword:00000000", false),
            ("\"1\"", false),
        ] {
            assert_eq!(parse_putty_reg(&reg(v)).hosts[0].forward_x11, on, "{v}");
        }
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
\"X11Forward\"=dword:00000001\r\n\
\r\n\
[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\Legacy%20Telnet]\r\n\
\"Protocol\"=\"telnet\"\r\n\
\"X11Forward\"=dword:00000001\r\n\
\"HostName\"=\"198.51.100.99\"\r\n\
\"PublicKeyFile\"=\"C:\\\\ignored.ppk\"\r\n\
\r\n\
[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\Serial%20Ignored]\r\n\
\"Protocol\"=\"serial\"\r\n\
\"HostName\"=\"COM3\"\r\n\
\r\n\
[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\InlineUser]\r\n\
\"HostName\"=\"admin@db.example.com\"\r\n\
\"PortNumber\"=dword:00000016\r\n\
\"UserName\"=\"\"\r\n\
\"PublicKeyFile\"=\"\"\r\n";

        assert_eq!(parse_putty_reg(reg).skipped, ["Serial"]);
        let hosts = parse_putty_reg(reg).hosts;
        assert_eq!(hosts.len(), 3);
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
                protocol: Protocol::Ssh,
                proxy_jump: None,
                startup_command: None,
                password_locked: false,
                ftp_active: false,
                forward_x11: true,
            }
        );
        assert_eq!(
            hosts[1],
            ImportedHost {
                name: "Legacy Telnet".into(),
                group: None,
                host: "198.51.100.99".into(),
                port: 23,
                username: None,
                auth: AuthMethod::Password,
                key_path: None,
                password: None,
                protocol: Protocol::Telnet,
                proxy_jump: None,
                startup_command: None,
                password_locked: false,
                ftp_active: false,
                forward_x11: false,
            }
        );
        assert_eq!(
            hosts[2],
            ImportedHost {
                name: "InlineUser".into(),
                group: None,
                host: "db.example.com".into(),
                port: 22,
                username: Some("admin".into()),
                auth: AuthMethod::Password,
                key_path: None,
                password: None,
                protocol: Protocol::Ssh,
                proxy_jump: None,
                startup_command: None,
                password_locked: false,
                ftp_active: false,
                forward_x11: false,
            }
        );

        // UTF-16LE BOM decoding
        let mut utf16 = vec![0xFFu8, 0xFEu8];
        for u in reg.encode_utf16() {
            utf16.extend_from_slice(&u.to_le_bytes());
        }
        assert_eq!(parse_putty_reg(&decode_reg_bytes(&utf16)).hosts, hosts);
    }

    #[test]
    fn parses_winscp_ini_protocols_folders_and_passwords() {
        fn encrypt_winscp(username: &str, hostname: &str, password: &str) -> String {
            const PW_MAGIC: u8 = 0xA3;
            const PW_FLAG: u8 = 0xFF;
            let enc = |b: u8| format!("{:02X}", (!b) ^ PW_MAGIC);
            let payload = format!("{username}{hostname}{password}");
            let mut out = String::new();
            out.push_str(&enc(PW_FLAG));
            out.push_str(&enc(0x00));
            out.push_str(&enc(payload.len() as u8));
            out.push_str(&enc(2)); // 2 random padding bytes
            out.push_str(&enc(0x41));
            out.push_str(&enc(0x42));
            for &b in payload.as_bytes() {
                out.push_str(&enc(b));
            }
            out
        }

        let sftp_pw = encrypt_winscp("deploy", "sftp.example.com", "s3cr3t!");
        let ftps_pw = encrypt_winscp("ftpuser", "ftps.example.com", "tls-pass");

        let ini = format!(
            "[Configuration]\r\n\
Version=6.3\r\n\
[Sessions\\Default%20Settings]\r\n\
HostName=ignored.example.com\r\n\
[Sessions\\Prod%20EU/App%20Server]\r\n\
HostName=sftp.example.com\r\n\
PortNumber=2222\r\n\
UserName=deploy\r\n\
Password={sftp_pw}\r\n\
[Sessions\\Prod%20EU/Key%20Box]\r\n\
HostName=key.example.com\r\n\
FSProtocol=0\r\n\
UserName=root\r\n\
PublicKeyFile=C:%5CUsers%5Calice%5C.ssh%5Cid.ppk\r\n\
[Sessions\\Files/Plain%20FTP]\r\n\
HostName=ftp.example.com\r\n\
FSProtocol=5\r\n\
UserName=anon\r\n\
[Sessions\\Files/Implicit%20FTPS]\r\n\
HostName=ftps.example.com\r\n\
FSProtocol=5\r\n\
FTPS=1\r\n\
UserName=ftpuser\r\n\
Password={ftps_pw}\r\n\
[Sessions\\Files/Explicit%20FTPS]\r\n\
HostName=ftpes.example.com\r\n\
FSProtocol=5\r\n\
FTPS=3\r\n\
UserName=expuser\r\n\
[Sessions\\Cloud/WebDAV]\r\n\
HostName=dav.example.com\r\n\
FSProtocol=6\r\n\
[Sessions\\Cloud/S3]\r\n\
HostName=s3.example.com\r\n\
FSProtocol=7\r\n"
        );

        assert_eq!(parse_winscp_ini(&ini).skipped, ["WebDAV", "S3"]);
        let hosts = parse_winscp_ini(&ini).hosts;
        assert_eq!(hosts.len(), 5);
        assert_eq!(
            hosts[0],
            ImportedHost {
                name: "App Server".into(),
                group: Some("Prod EU".into()),
                host: "sftp.example.com".into(),
                port: 2222,
                username: Some("deploy".into()),
                auth: AuthMethod::Password,
                key_path: None,
                password: Some("s3cr3t!".into()),
                protocol: Protocol::Ssh,
                proxy_jump: None,
                startup_command: None,
                password_locked: false,
                ftp_active: false,
                forward_x11: false,
            }
        );
        assert_eq!(
            hosts[1],
            ImportedHost {
                name: "Key Box".into(),
                group: Some("Prod EU".into()),
                host: "key.example.com".into(),
                port: 22,
                username: Some("root".into()),
                auth: AuthMethod::Key,
                key_path: Some(r"C:\Users\alice\.ssh\id.ppk".into()),
                password: None,
                protocol: Protocol::Ssh,
                proxy_jump: None,
                startup_command: None,
                password_locked: false,
                ftp_active: false,
                forward_x11: false,
            }
        );
        assert_eq!(
            hosts[2],
            ImportedHost {
                name: "Plain FTP".into(),
                group: Some("Files".into()),
                host: "ftp.example.com".into(),
                port: 21,
                username: Some("anon".into()),
                auth: AuthMethod::Password,
                key_path: None,
                password: None,
                protocol: Protocol::Ftp,
                proxy_jump: None,
                startup_command: None,
                password_locked: false,
                ftp_active: false,
                forward_x11: false,
            }
        );
        assert_eq!(
            hosts[3],
            ImportedHost {
                name: "Implicit FTPS".into(),
                group: Some("Files".into()),
                host: "ftps.example.com".into(),
                port: 990,
                username: Some("ftpuser".into()),
                auth: AuthMethod::Password,
                key_path: None,
                password: Some("tls-pass".into()),
                protocol: Protocol::Ftps,
                proxy_jump: None,
                startup_command: None,
                password_locked: false,
                ftp_active: false,
                forward_x11: false,
            }
        );
        assert_eq!(
            hosts[4],
            ImportedHost {
                name: "Explicit FTPS".into(),
                group: Some("Files".into()),
                host: "ftpes.example.com".into(),
                port: 21,
                username: Some("expuser".into()),
                auth: AuthMethod::Password,
                key_path: None,
                password: None,
                protocol: Protocol::Ftpes,
                proxy_jump: None,
                startup_command: None,
                password_locked: false,
                ftp_active: false,
                forward_x11: false,
            }
        );

        // A wrong user/host key, unknown version or broken hex password returns None.
        assert_eq!(
            decrypt_winscp_password(&sftp_pw, "wrong", "sftp.example.com"),
            None
        );
        assert_eq!(decrypt_winscp_password("ZZZ", "u", "h"), None);

        // A WinSCP password with version 0x01 is rejected (only 0x00 is supported).
        let enc_b = |b: u8| format!("{:02X}", (!b) ^ 0xA3);
        let bad_ver = format!(
            "{}{}{}{}{}",
            enc_b(0xFF),
            enc_b(0x01),
            enc_b(1),
            enc_b(0),
            enc_b(b'a')
        );
        assert_eq!(decrypt_winscp_password(&bad_ver, "", ""), None);

        // A PublicKeyFile left in an FTP session is ignored; the password is still decrypted.
        let ftp_pw = encrypt_winscp("ftpuser", "ftp2.example.com", "pw123");
        let ftp_with_key = format!(
            "[Sessions\\Leftover]\r\n\
HostName=ftp2.example.com\r\n\
FSProtocol=5\r\n\
UserName=ftpuser\r\n\
PublicKeyFile=C:%5Ckey.ppk\r\n\
Password={ftp_pw}\r\n"
        );
        let ftp_hosts = parse_winscp_ini(&ftp_with_key).hosts;
        assert_eq!(ftp_hosts.len(), 1);
        assert_eq!(ftp_hosts[0].protocol, Protocol::Ftp);
        assert_eq!(ftp_hosts[0].auth, AuthMethod::Password);
        assert_eq!(ftp_hosts[0].key_path, None);
        assert_eq!(ftp_hosts[0].password.as_deref(), Some("pw123"));

        // FileZilla Protocol 6 (3.10+ plain FTP) -> Protocol::Ftp, port 21
        let fz6 = "<Servers><Server><Host>fz6.example.com</Host><Protocol>6</Protocol></Server></Servers>";
        let fz6_hosts = parse_filezilla_xml(fz6).hosts;
        assert_eq!(fz6_hosts.len(), 1);
        assert_eq!(fz6_hosts[0].protocol, Protocol::Ftp);
        assert_eq!(fz6_hosts[0].port, 21);
    }

    #[test]
    fn non_ascii_winscp_and_putty_names_are_decoded() {
        // WinSCP escapes such a name or value as UTF-8 behind an escaped BOM
        let ini = "[Sessions\\%EF%BB%BFB%C3%BCro/M%C3%BCnchen]\r\nHostName=a.example.com\r\n\
                   UserName=%EF%BB%BFj%C3%BCrgen\r\n";
        let h = parse_winscp_ini(ini).hosts.remove(0);
        assert_eq!(
            (h.name.as_str(), h.group.as_deref(), h.username.as_deref()),
            ("München", Some("Büro"), Some("jürgen"))
        );
        // PuTTY escapes the bytes of the ANSI code page (on Windows the machine's own, which may not be 1252)
        #[cfg(not(windows))]
        {
            let reg = "[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\M%FCnchen]\r\n\
                       \"HostName\"=\"a.example.com\"\r\n";
            assert_eq!(parse_putty_reg(reg).hosts[0].name, "München");
        }
    }

    /// Every session carries its folder path: 4 MB of folder names must not become gigabytes.
    #[test]
    fn huge_folder_names_are_not_copied_into_every_session() {
        let size = |r: ImportResult| {
            assert_eq!(r.hosts.len(), 100);
            // Still over the limit of a profile's group, so the import dialog names the problem
            assert!(r.hosts[0].group.as_deref().unwrap().chars().count() > 100);
            r.hosts
                .iter()
                .map(|h| h.group.as_deref().unwrap_or("").len())
                .sum::<usize>()
        };
        let big = "g".repeat(100_000);
        let server =
            "<Server><Host>a.example.com</Host><Protocol>1</Protocol></Server>".repeat(100);
        assert!(
            size(parse_filezilla_xml(&format!(
                "<Folder>{big}\n{server}</Folder>"
            ))) < 100_000
        );
        let nested = "<Folder>g".repeat(10_000);
        assert!(size(parse_filezilla_xml(&format!("{nested}{server}"))) < 100_000);
        let sessions = "s=#109#0%a.example.com%22%root%\n".repeat(100);
        let ini = format!("[Bookmarks]\nSubRep={big}\n{sessions}");
        assert!(size(parse_mobaxterm(&ini, None)) < 100_000);
    }

    #[test]
    fn putty_reg_multibyte_utf8_header_does_not_panic() {
        let reg = format!(
            "[a{}]\r\n\"HostName\"=\"x\"\r\n[{}]\r\n",
            "é".repeat(27),
            "ğ".repeat(40)
        );
        assert!(parse_putty_reg(&reg).hosts.is_empty());
    }
}
