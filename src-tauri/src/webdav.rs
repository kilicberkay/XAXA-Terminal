//! WebDAV / WebDAVS backend (Nextcloud, ownCloud, Synology/QNAP NAS, Apache/nginx mod_dav).
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use futures_util::StreamExt;
use quick_xml::Reader;
use quick_xml::events::Event;
use reqwest::header::{
    AUTHORIZATION, CONTENT_LENGTH, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue,
};
use reqwest::{Body, Client, Method, StatusCode};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use url::Url;
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crate::profiles::Protocol;
use crate::s3::{aws_uri_encode, install_rustls_provider, parse_iso8601_mtime};
use crate::secrets;
use crate::types::{CmdResult, EntryKind, FileEntry};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const TEXT_LIMIT: usize = 5 * 1024 * 1024;
const TRANSFER_CHUNK: usize = 256 * 1024;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(50);

const PROPFIND_BODY: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:resourcetype/>
    <d:getcontentlength/>
    <d:getlastmodified/>
  </d:prop>
</d:propfind>"#;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavConnectRequest {
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub protocol: Option<Protocol>,
    #[serde(default)]
    pub tls: Option<bool>,
    pub username: String,
    #[serde(default)]
    pub base_path: Option<String>,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub secret: Option<String>,
    #[serde(default)]
    pub save_secret: bool,
}

impl Drop for WebDavConnectRequest {
    fn drop(&mut self) {
        self.secret.zeroize();
    }
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum WebDavConnectResult {
    #[serde(rename_all = "camelCase")]
    Connected {
        conn_id: String,
    },
    NeedSecret,
    AuthFailed {
        message: String,
    },
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct TransferProgress<'a> {
    transfer_id: &'a str,
    done: u64,
    total: u64,
    current: &'a str,
}

fn emit_progress(app: &AppHandle, transfer_id: &str, done: u64, total: u64, current: &str) {
    let _ = app.emit(
        "transfer-progress",
        TransferProgress {
            transfer_id,
            done,
            total,
            current,
        },
    );
}

struct WebDavConnection {
    client: Client,
    origin: Url,
    base_path: String,
    auth_header: Option<Zeroizing<String>>,
}

#[derive(Default)]
pub struct WebDavManager {
    sessions: StdMutex<HashMap<String, Arc<WebDavConnection>>>,
}

impl WebDavManager {
    pub fn disconnect_all(&self) {
        self.sessions.lock().unwrap().clear();
    }

    pub fn drop_all<R: tauri::Runtime>(app: &AppHandle<R>) {
        if let Some(mgr) = app.try_state::<WebDavManager>() {
            mgr.disconnect_all();
        }
    }

    fn get(&self, conn_id: &str) -> CmdResult<Arc<WebDavConnection>> {
        self.sessions
            .lock()
            .unwrap()
            .get(conn_id)
            .cloned()
            .ok_or_else(|| "err.webdav.notFound".into())
    }
}

// ---------- URL / Path / Date helpers ----------

pub(crate) fn normalize_base_path(raw: Option<&str>) -> CmdResult<String> {
    let Some(p) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(String::new());
    };
    if p.chars().any(char::is_control) {
        return Err("err.fs.invalidPath".into());
    }
    let trimmed = p.trim_matches('/');
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.split('/').any(|seg| seg == "..") {
        return Err("err.fs.invalidPath".into());
    }
    Ok(format!("/{trimmed}"))
}

fn normalize_virtual_path(path: &str) -> CmdResult<String> {
    if path.chars().any(char::is_control) {
        return Err("err.fs.invalidPath".into());
    }
    let trimmed = path.trim().trim_matches('/');
    if trimmed.is_empty() {
        return Ok("/".to_string());
    }
    if trimmed.split('/').any(|seg| seg == "..") {
        return Err("err.fs.invalidPath".into());
    }
    Ok(format!("/{trimmed}"))
}

fn encode_path_segments(path: &str) -> String {
    let segs: Vec<String> = path
        .split('/')
        .filter(|s| !s.is_empty())
        .map(|s| aws_uri_encode(s, true))
        .collect();
    if segs.is_empty() {
        "/".to_string()
    } else {
        format!("/{}", segs.join("/"))
    }
}

pub(crate) fn join_webdav_url(
    origin: &Url,
    base_path: &str,
    rel_path: &str,
    trailing_slash: bool,
) -> CmdResult<Url> {
    let norm = normalize_virtual_path(rel_path)?;
    let combined = match (base_path.is_empty(), norm.as_str()) {
        (true, "/") => "/".to_string(),
        (true, p) => p.to_string(),
        (false, "/") => base_path.to_string(),
        (false, p) => format!("{base_path}{p}"),
    };
    let mut encoded = encode_path_segments(&combined);
    if trailing_slash && !encoded.ends_with('/') {
        encoded.push('/');
    }
    let mut url = origin.clone();
    url.set_path(&encoded);
    Ok(url)
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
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

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = m as u64;
    let d = d as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

/// Parses RFC 1123 HTTP dates (`Tue, 14 Nov 2023 22:13:20 GMT`) or ISO-8601 timestamps.
pub(crate) fn parse_http_date(s: &str) -> Option<i64> {
    let s = s.trim();
    if let Some(ts) = parse_iso8601_mtime(s) {
        return Some(ts);
    }
    // RFC 1123: "Tue, 14 Nov 2023 22:13:20 GMT"
    let rest = s.split_once(',').map(|(_, r)| r.trim()).unwrap_or(s);
    let parts: Vec<&str> = rest.split_whitespace().collect();
    if parts.len() < 4 {
        return None;
    }
    let day: u32 = parts[0].parse().ok()?;
    let month: u32 = match parts[1].to_ascii_lowercase().as_str() {
        "jan" => 1,
        "feb" => 2,
        "mar" => 3,
        "apr" => 4,
        "may" => 5,
        "jun" => 6,
        "jul" => 7,
        "aug" => 8,
        "sep" => 9,
        "oct" => 10,
        "nov" => 11,
        "dec" => 12,
        _ => return None,
    };
    let year: i64 = parts[2].parse().ok()?;
    let time_parts: Vec<&str> = parts[3].split(':').collect();
    if time_parts.len() != 3 {
        return None;
    }
    let hour: i64 = time_parts[0].parse().ok()?;
    let min: i64 = time_parts[1].parse().ok()?;
    let sec: i64 = time_parts[2].parse().ok()?;
    if !(1..=31).contains(&day) || hour > 23 || min > 59 || sec > 60 {
        return None;
    }
    Some(days_from_civil(year, month, day) * 86_400 + hour * 3600 + min * 60 + sec)
}

// ---------- PROPFIND XML Parsing ----------

fn href_to_virtual_path(href: &str, base_path: &str) -> Option<String> {
    let raw_path = if href.starts_with("http://") || href.starts_with("https://") {
        Url::parse(href).ok()?.path().to_string()
    } else {
        href.split(['?', '#']).next().unwrap_or(href).to_string()
    };
    let decoded = percent_decode(&raw_path);
    let trimmed_decoded = decoded.trim_end_matches('/');
    let rel = if base_path.is_empty() {
        trimmed_decoded
    } else {
        let rest = trimmed_decoded.strip_prefix(base_path)?;
        if rest.is_empty() || rest.starts_with('/') {
            rest
        } else {
            return None;
        }
    };
    let norm = rel.trim_matches('/');
    if norm.is_empty() {
        Some("/".to_string())
    } else {
        Some(format!("/{norm}"))
    }
}

fn push_xml_ref(out: &mut String, e: &quick_xml::events::BytesRef<'_>) {
    if let Ok(Some(ch)) = e.resolve_char_ref() {
        out.push(ch);
        return;
    }
    match e.xml10_content().as_ref() {
        "amp" => out.push('&'),
        "lt" => out.push('<'),
        "gt" => out.push('>'),
        "quot" => out.push('"'),
        "apos" => out.push('\''),
        other => {
            out.push('&');
            out.push_str(other);
            out.push(';');
        }
    }
}

pub(crate) fn parse_propfind_xml(
    xml: &str,
    base_path: &str,
    requested_dir: &str,
) -> CmdResult<Vec<FileEntry>> {
    let req_norm = normalize_virtual_path(requested_dir)?;
    let mut reader = Reader::from_str(xml);
    let mut entries = Vec::new();

    let mut in_response = false;
    let mut in_resourcetype = false;
    let mut field = String::new();

    let mut cur_href = String::new();
    let mut cur_is_dir = false;
    let mut cur_size = String::new();
    let mut cur_mtime = String::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let local = e.local_name().as_ref().to_ascii_lowercase();
                match local.as_str() {
                    "response" => {
                        in_response = true;
                        in_resourcetype = false;
                        cur_href.clear();
                        cur_is_dir = false;
                        cur_size.clear();
                        cur_mtime.clear();
                        field.clear();
                    }
                    "resourcetype" if in_response => {
                        in_resourcetype = true;
                    }
                    "collection" if in_resourcetype => {
                        cur_is_dir = true;
                    }
                    _ if in_response => {
                        field = local;
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(e)) => {
                let local = e.local_name().as_ref().to_ascii_lowercase();
                if in_resourcetype && local == "collection" {
                    cur_is_dir = true;
                }
            }
            Ok(Event::End(e)) => {
                let local = e.local_name().as_ref().to_ascii_lowercase();
                match local.as_str() {
                    "response" => {
                        in_response = false;
                        in_resourcetype = false;
                        let href_trimmed = cur_href.trim();
                        if !href_trimmed.is_empty()
                            && let Some(vpath) = href_to_virtual_path(href_trimmed, base_path)
                            && vpath != req_norm
                        {
                            let name = vpath
                                .trim_end_matches('/')
                                .rsplit('/')
                                .next()
                                .unwrap_or("")
                                .to_string();
                            if !name.is_empty() {
                                entries.push(FileEntry {
                                    name,
                                    path: vpath,
                                    kind: if cur_is_dir {
                                        EntryKind::Dir
                                    } else {
                                        EntryKind::File
                                    },
                                    size: if cur_is_dir {
                                        0
                                    } else {
                                        cur_size.trim().parse().unwrap_or(0)
                                    },
                                    mtime: parse_http_date(&cur_mtime),
                                    perms: None,
                                    uid: None,
                                    gid: None,
                                    target: None,
                                });
                            }
                        }
                    }
                    "resourcetype" => {
                        in_resourcetype = false;
                    }
                    _ => {
                        field.clear();
                    }
                }
            }
            Ok(Event::Text(e)) if in_response => {
                let text = e.xml10_content();
                match field.as_str() {
                    "href" => cur_href.push_str(&text),
                    "getcontentlength" => cur_size.push_str(&text),
                    "getlastmodified" => cur_mtime.push_str(&text),
                    _ => {}
                }
            }
            Ok(Event::GeneralRef(e)) if in_response => match field.as_str() {
                "href" => push_xml_ref(&mut cur_href, &e),
                "getcontentlength" => push_xml_ref(&mut cur_size, &e),
                "getlastmodified" => push_xml_ref(&mut cur_mtime, &e),
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("Failed to parse WebDAV PROPFIND XML: {e}")),
            _ => {}
        }
    }

    entries.sort_by(|a, b| {
        let a_dir = a.kind == EntryKind::Dir;
        let b_dir = b.kind == EntryKind::Dir;
        b_dir
            .cmp(&a_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(entries)
}

// ---------- HTTP execution ----------

impl WebDavConnection {
    fn base_headers(&self) -> CmdResult<HeaderMap> {
        let mut headers = HeaderMap::new();
        if let Some(ref auth) = self.auth_header {
            headers.insert(
                AUTHORIZATION,
                HeaderValue::from_str(auth.as_str()).map_err(|e| e.to_string())?,
            );
        }
        Ok(headers)
    }

    fn url_for(&self, rel_path: &str, trailing_slash: bool) -> CmdResult<Url> {
        join_webdav_url(&self.origin, &self.base_path, rel_path, trailing_slash)
    }
}

fn format_status_error(op: &str, status: StatusCode) -> String {
    format!("WebDAV {op} failed: HTTP {}", status.as_u16())
}

// ---------- Tauri Commands ----------

#[tauri::command]
pub async fn webdav_connect(
    state: State<'_, WebDavManager>,
    req: WebDavConnectRequest,
) -> CmdResult<WebDavConnectResult> {
    install_rustls_provider();

    let protocol = match (req.protocol, req.tls) {
        (Some(Protocol::WebDav), _) => Protocol::WebDav,
        (Some(Protocol::WebDavs), _) => Protocol::WebDavs,
        (Some(_), _) => return Err("err.webdav.invalidProtocol".into()),
        (None, Some(true)) => Protocol::WebDavs,
        (None, _) => Protocol::WebDav,
    };
    let scheme = if protocol == Protocol::WebDavs {
        "https"
    } else {
        "http"
    };
    let host = req.host.trim();
    if host.is_empty() || !crate::ssh::valid_host(host) {
        return Err("err.profile.host".into());
    }
    if req.port == 0 {
        return Err("err.common.port".into());
    }

    let base_path = normalize_base_path(req.base_path.as_deref())?;
    let username = req.username.trim().to_string();

    let auth_header: Option<Zeroizing<String>> = if username.is_empty() {
        None
    } else {
        let password = if let Some(ref s) = req.secret
            && !s.is_empty()
        {
            Zeroizing::new(s.clone())
        } else if req.profile_id.is_some() {
            match crate::ssh::stored_secret(&req.profile_id, protocol, host, req.port, &username)
                .await
            {
                Some(s) if !s.is_empty() => s,
                _ => return Ok(WebDavConnectResult::NeedSecret),
            }
        } else {
            return Ok(WebDavConnectResult::NeedSecret);
        };
        let raw = Zeroizing::new(format!("{username}:{}", password.as_str()));
        let encoded = Zeroizing::new(BASE64_STANDARD.encode(raw.as_bytes()));
        Some(Zeroizing::new(format!("Basic {}", encoded.as_str())))
    };

    let host_formatted = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    let origin = Url::parse(&format!("{scheme}://{host_formatted}:{}", req.port))
        .map_err(|_| "err.profile.host")?;

    let client = Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .build()
        .map_err(|e| format!("Failed to initialize HTTP client: {e}"))?;

    let conn = Arc::new(WebDavConnection {
        client,
        origin,
        base_path,
        auth_header,
    });

    // Verify with PROPFIND Depth: 0
    let probe_url = conn.url_for("/", true)?;
    let mut headers = conn.base_headers()?;
    headers.insert(
        HeaderName::from_static("depth"),
        HeaderValue::from_static("0"),
    );
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/xml; charset=utf-8"),
    );

    let propfind = Method::from_bytes(b"PROPFIND").expect("valid HTTP method");
    let resp = conn
        .client
        .request(propfind, probe_url)
        .headers(headers)
        .body(PROPFIND_BODY)
        .send()
        .await
        .map_err(|e| format!("WebDAV connection failed: {e}"))?;

    let status = resp.status();
    if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
        return Ok(WebDavConnectResult::AuthFailed {
            message: format!("Authentication failed (HTTP {})", status.as_u16()),
        });
    }
    if !status.is_success() && status != StatusCode::MULTI_STATUS {
        return Err(format_status_error("PROPFIND", status));
    }

    if req.save_secret
        && let (Some(id), Some(secret)) = (req.profile_id.clone(), req.secret.clone())
        && !secret.is_empty()
    {
        let secret = Zeroizing::new(secret);
        let _ = tokio::task::spawn_blocking(move || secrets::set(&id, &secret)).await;
    }

    let conn_id = Uuid::new_v4().to_string();
    state.sessions.lock().unwrap().insert(conn_id.clone(), conn);
    Ok(WebDavConnectResult::Connected { conn_id })
}

#[tauri::command]
pub async fn webdav_disconnect(state: State<'_, WebDavManager>, conn_id: String) -> CmdResult<()> {
    state.sessions.lock().unwrap().remove(&conn_id);
    Ok(())
}

#[tauri::command]
pub async fn webdav_home(state: State<'_, WebDavManager>, conn_id: String) -> CmdResult<String> {
    let _ = state.get(&conn_id)?;
    Ok("/".to_string())
}

#[tauri::command]
pub async fn webdav_list(
    state: State<'_, WebDavManager>,
    conn_id: String,
    path: String,
) -> CmdResult<Vec<FileEntry>> {
    let conn = state.get(&conn_id)?;
    let url = conn.url_for(&path, true)?;
    let mut headers = conn.base_headers()?;
    headers.insert(
        HeaderName::from_static("depth"),
        HeaderValue::from_static("1"),
    );
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/xml; charset=utf-8"),
    );

    let propfind = Method::from_bytes(b"PROPFIND").expect("valid HTTP method");
    let resp = conn
        .client
        .request(propfind, url)
        .headers(headers)
        .body(PROPFIND_BODY)
        .send()
        .await
        .map_err(|e| format!("WebDAV list failed: {e}"))?;

    let status = resp.status();
    let text = resp.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() && status != StatusCode::MULTI_STATUS {
        return Err(format_status_error("PROPFIND", status));
    }
    parse_propfind_xml(&text, &conn.base_path, &path)
}

#[tauri::command]
pub async fn webdav_mkdir(
    state: State<'_, WebDavManager>,
    conn_id: String,
    path: String,
) -> CmdResult<()> {
    let conn = state.get(&conn_id)?;
    let url = conn.url_for(&path, true)?;
    let headers = conn.base_headers()?;
    let mkcol = Method::from_bytes(b"MKCOL").expect("valid HTTP method");
    let resp = conn
        .client
        .request(mkcol, url)
        .headers(headers)
        .send()
        .await
        .map_err(|e| format!("WebDAV mkdir failed: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format_status_error("MKCOL", status));
    }
    Ok(())
}

#[tauri::command]
pub async fn webdav_delete(
    state: State<'_, WebDavManager>,
    conn_id: String,
    path: String,
) -> CmdResult<()> {
    let conn = state.get(&conn_id)?;
    let url = conn.url_for(&path, false)?;
    let headers = conn.base_headers()?;
    let resp = conn
        .client
        .request(Method::DELETE, url)
        .headers(headers)
        .send()
        .await
        .map_err(|e| format!("WebDAV delete failed: {e}"))?;
    let status = resp.status();
    if !status.is_success() && status != StatusCode::NOT_FOUND {
        return Err(format_status_error("DELETE", status));
    }
    Ok(())
}

#[tauri::command]
pub async fn webdav_rename(
    state: State<'_, WebDavManager>,
    conn_id: String,
    from: String,
    to: String,
) -> CmdResult<()> {
    let conn = state.get(&conn_id)?;
    let from_url = conn.url_for(&from, false)?;
    let to_url = conn.url_for(&to, false)?;
    let mut headers = conn.base_headers()?;
    headers.insert(
        HeaderName::from_static("destination"),
        HeaderValue::from_str(to_url.as_str()).map_err(|e| e.to_string())?,
    );
    headers.insert(
        HeaderName::from_static("overwrite"),
        HeaderValue::from_static("T"),
    );

    let mv = Method::from_bytes(b"MOVE").expect("valid HTTP method");
    let resp = conn
        .client
        .request(mv, from_url)
        .headers(headers)
        .send()
        .await
        .map_err(|e| format!("WebDAV rename failed: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format_status_error("MOVE", status));
    }
    Ok(())
}

#[tauri::command]
pub async fn webdav_read_text(
    state: State<'_, WebDavManager>,
    conn_id: String,
    path: String,
) -> CmdResult<String> {
    let conn = state.get(&conn_id)?;
    let url = conn.url_for(&path, false)?;
    let headers = conn.base_headers()?;
    let resp = conn
        .client
        .request(Method::GET, url)
        .headers(headers)
        .send()
        .await
        .map_err(|e| format!("WebDAV read failed: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format_status_error("GET", status));
    }
    if resp
        .content_length()
        .is_some_and(|len| len as usize > TEXT_LIMIT)
    {
        return Err("err.fs.tooBig".into());
    }
    let mut buf = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("WebDAV read failed: {e}"))?;
        if buf.len().saturating_add(chunk.len()) > TEXT_LIMIT {
            return Err("err.fs.tooBig".into());
        }
        buf.extend_from_slice(&chunk);
    }
    String::from_utf8(buf).map_err(|_| "err.fs.notUtf8".into())
}

#[tauri::command]
pub async fn webdav_write_text(
    state: State<'_, WebDavManager>,
    conn_id: String,
    path: String,
    content: String,
) -> CmdResult<()> {
    let conn = state.get(&conn_id)?;
    let url = conn.url_for(&path, false)?;
    let headers = conn.base_headers()?;
    let resp = conn
        .client
        .request(Method::PUT, url)
        .headers(headers)
        .body(content.into_bytes())
        .send()
        .await
        .map_err(|e| format!("WebDAV write failed: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format_status_error("PUT", status));
    }
    Ok(())
}

#[tauri::command]
pub async fn webdav_download(
    app: AppHandle,
    state: State<'_, WebDavManager>,
    conn_id: String,
    remote_path: String,
    local_path: String,
    transfer_id: String,
) -> CmdResult<()> {
    let conn = state.get(&conn_id)?;
    let url = conn.url_for(&remote_path, false)?;
    let headers = conn.base_headers()?;
    let resp = conn
        .client
        .request(Method::GET, url)
        .headers(headers)
        .send()
        .await
        .map_err(|e| format!("WebDAV download failed: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format_status_error("GET", status));
    }

    let total = resp.content_length().unwrap_or(0);
    let current = remote_path.rsplit('/').next().unwrap_or(&remote_path);
    let local = Path::new(&local_path);
    if let Some(parent) = local.parent()
        && !parent.as_os_str().is_empty()
    {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("Failed to create directory: {e}"))?;
    }

    let mut file = tokio::fs::File::create(local)
        .await
        .map_err(|e| format!("Failed to create local file: {e}"))?;

    emit_progress(&app, &transfer_id, 0, total, current);
    let mut done: u64 = 0;
    let mut last_emit = Instant::now();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("WebDAV download failed: {e}"))?;
        file.write_all(&chunk)
            .await
            .map_err(|e| format!("Failed to write local file: {e}"))?;
        done += chunk.len() as u64;
        if last_emit.elapsed() >= PROGRESS_INTERVAL {
            emit_progress(&app, &transfer_id, done, total.max(done), current);
            last_emit = Instant::now();
        }
    }
    file.flush()
        .await
        .map_err(|e| format!("Failed to flush local file: {e}"))?;
    emit_progress(&app, &transfer_id, done, total.max(done), current);
    Ok(())
}

#[tauri::command]
pub async fn webdav_upload(
    app: AppHandle,
    state: State<'_, WebDavManager>,
    conn_id: String,
    local_path: String,
    remote_path: String,
    transfer_id: String,
) -> CmdResult<()> {
    let conn = state.get(&conn_id)?;
    let url = conn.url_for(&remote_path, false)?;
    let mut headers = conn.base_headers()?;

    let file = tokio::fs::File::open(&local_path)
        .await
        .map_err(|e| format!("Failed to open local file: {e}"))?;
    let meta = file
        .metadata()
        .await
        .map_err(|e| format!("Failed to stat local file: {e}"))?;
    let total = meta.len();
    let current = Path::new(&local_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&remote_path)
        .to_string();

    headers.insert(
        CONTENT_LENGTH,
        HeaderValue::from_str(&total.to_string()).map_err(|e| e.to_string())?,
    );

    emit_progress(&app, &transfer_id, 0, total, &current);

    let app_clone = app.clone();
    let tid = transfer_id.clone();
    let cur = current.clone();
    let stream = futures_util::stream::try_unfold(
        (file, 0u64, Instant::now()),
        move |(mut f, mut sent, mut last_emit)| {
            let app_c = app_clone.clone();
            let tid_c = tid.clone();
            let cur_c = cur.clone();
            async move {
                let mut buf = vec![0u8; TRANSFER_CHUNK];
                let n = f.read(&mut buf).await?;
                if n == 0 {
                    return Ok::<_, std::io::Error>(None);
                }
                buf.truncate(n);
                sent += n as u64;
                if last_emit.elapsed() >= PROGRESS_INTERVAL {
                    emit_progress(&app_c, &tid_c, sent, total, &cur_c);
                    last_emit = Instant::now();
                }
                Ok(Some((buf, (f, sent, last_emit))))
            }
        },
    );

    let resp = conn
        .client
        .request(Method::PUT, url)
        .headers(headers)
        .body(Body::wrap_stream(stream))
        .send()
        .await
        .map_err(|e| format!("WebDAV upload failed: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format_status_error("PUT", status));
    }
    emit_progress(&app, &transfer_id, total, total, &current);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn propfind_parses_nextcloud_lowercase_d_prefix() {
        let xml = r#"<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/remote.php/dav/files/alice/Docs/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/></d:resourcetype>
        <d:getlastmodified>Tue, 14 Nov 2023 22:13:20 GMT</d:getlastmodified>
      </d:prop>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/remote.php/dav/files/alice/Docs/Sub%20Folder/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/></d:resourcetype>
        <d:getlastmodified>Tue, 14 Nov 2023 22:13:20 GMT</d:getlastmodified>
      </d:prop>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/remote.php/dav/files/alice/Docs/report%201.pdf</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype/>
        <d:getcontentlength>12345</d:getcontentlength>
        <d:getlastmodified>Tue, 14 Nov 2023 22:13:20 GMT</d:getlastmodified>
      </d:prop>
    </d:propstat>
  </d:response>
</d:multistatus>"#;

        let entries = parse_propfind_xml(xml, "/remote.php/dav/files/alice", "/Docs").unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].name, "Sub Folder");
        assert_eq!(entries[0].path, "/Docs/Sub Folder");
        assert_eq!(entries[0].kind, EntryKind::Dir);
        assert_eq!(entries[0].mtime, Some(1_700_000_000));

        assert_eq!(entries[1].name, "report 1.pdf");
        assert_eq!(entries[1].path, "/Docs/report 1.pdf");
        assert_eq!(entries[1].kind, EntryKind::File);
        assert_eq!(entries[1].size, 12345);
        assert_eq!(entries[1].mtime, Some(1_700_000_000));
    }

    #[test]
    fn propfind_parses_uppercase_d_and_unprefixed_namespaces() {
        let xml_upper = r#"<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>/</D:href>
    <D:propstat><D:prop><D:resourcetype><D:collection></D:collection></D:resourcetype></D:prop></D:propstat>
  </D:response>
  <D:response>
    <D:href>/notes.txt</D:href>
    <D:propstat><D:prop><D:getcontentlength>42</D:getcontentlength></D:prop></D:propstat>
  </D:response>
</D:multistatus>"#;

        let entries = parse_propfind_xml(xml_upper, "", "/").unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "notes.txt");
        assert_eq!(entries[0].path, "/notes.txt");
        assert_eq!(entries[0].size, 42);

        let xml_unprefixed = r#"<?xml version="1.0" encoding="utf-8"?>
<multistatus xmlns="DAV:">
  <response>
    <href>/dav/</href>
    <propstat><prop><resourcetype><collection/></resourcetype></prop></propstat>
  </response>
  <response>
    <href>/dav/photos/</href>
    <propstat><prop><resourcetype><collection/></resourcetype></prop></propstat>
  </response>
</multistatus>"#;

        let entries2 = parse_propfind_xml(xml_unprefixed, "/dav", "/").unwrap();
        assert_eq!(entries2.len(), 1);
        assert_eq!(entries2[0].name, "photos");
        assert_eq!(entries2[0].path, "/photos");
        assert_eq!(entries2[0].kind, EntryKind::Dir);
    }

    #[test]
    fn url_joining_and_encoding() {
        let origin = Url::parse("https://nas.local:5006").unwrap();
        assert_eq!(
            join_webdav_url(&origin, "/dav", "/", true)
                .unwrap()
                .as_str(),
            "https://nas.local:5006/dav/"
        );
        assert_eq!(
            join_webdav_url(&origin, "/dav", "/My Folder/a b.txt", false)
                .unwrap()
                .as_str(),
            "https://nas.local:5006/dav/My%20Folder/a%20b.txt"
        );
        assert_eq!(
            join_webdav_url(&origin, "", "/file.txt", false)
                .unwrap()
                .as_str(),
            "https://nas.local:5006/file.txt"
        );
        assert!(join_webdav_url(&origin, "/dav", "/../etc/passwd", false).is_err());
    }

    #[test]
    fn connect_result_json_shape() {
        let ok = serde_json::to_value(WebDavConnectResult::Connected {
            conn_id: "w1".into(),
        })
        .unwrap();
        assert_eq!(
            ok,
            serde_json::json!({ "status": "connected", "connId": "w1" })
        );
    }
}
