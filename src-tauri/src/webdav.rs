//! WebDAV / WebDAVS backend (Nextcloud, ownCloud, Synology/QNAP NAS, Apache/nginx mod_dav).
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use futures_util::StreamExt as _;
use quick_xml::Reader;
use quick_xml::events::Event;
use reqwest::header::{
    AUTHORIZATION, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_TYPE, HeaderMap, HeaderName,
    HeaderValue, IF_MATCH, RANGE,
};
use reqwest::{Client, Method, StatusCode};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime, State};
use url::Url;
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crate::net::CONNECT_TIMEOUT;
use crate::profiles::Protocol;
use crate::s3::{
    SMALL_BODY, Sent, Watchdog, aws_uri_encode, clean_virtual_path, download_to_file, idle_timeout,
    install_rustls_provider, last_modified, net_err, open_upload_file, parse_iso8601_mtime,
    progress_body, progress_range, push_xml_ref, range_tag, ranged_body, read_capped_bytes,
    read_listing, send_timed, status_err, upload_retries,
};
use crate::sftp::{SftpState, emit_progress, require_absolute, run_cancellable};
use crate::tls::HttpTrust;
use crate::types::{
    CmdResult, EntryKind, FileEntry, days_from_civil, percent_decode, percent_decode_bytes,
    sort_entries,
};

const PROPFIND_BODY: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:resourcetype/>
    <d:getcontentlength/>
    <d:getetag/>
    <d:getlastmodified/>
  </d:prop>
</d:propfind>"#;

/// Asked for the folder alone: a server works the quota out for every subfolder of a listing.
const QUOTA_BODY: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:quota-available-bytes/>
    <d:quota-used-bytes/>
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

struct WebDavConnection {
    /// Follows same-origin redirects for safe methods (GET/HEAD/PROPFIND, collection slash redirects).
    client: Client,
    /// Never follows redirects: a 3xx on PUT/MOVE/DELETE/MKCOL must fail instead of replaying as a GET.
    write_client: Client,
    origin: Url,
    base_path: String,
    auth_header: Option<Zeroizing<String>>,
    /// ETags of the files in the listed folders, by folder and name: a download whose reply carries the listed one needs
    /// no PROPFIND first.
    listed: StdMutex<HashMap<String, HashMap<String, String>>>,
    /// rclone writes an upload straight into the target: cut off, it leaves a part of the new file in place of the old.
    in_place: bool,
    /// Size of each upload's file and what its target was before the first try, by transfer
    uploads: StdMutex<HashMap<String, (u64, Target)>>,
    /// Complete uploads that did not get their final name while the old file may be gone, by transfer; newest last
    kept: StdMutex<HashMap<String, Vec<Kept>>>,
}

/// A complete upload under its temporary name
#[derive(Clone)]
struct Kept {
    url: Url,
    /// Size and time of the local file it was made from
    source: (u64, Option<std::time::SystemTime>),
    /// What the target was before the MOVE
    before: Target,
}

impl Kept {
    fn error(&self, cause: &str) -> String {
        let name = self.url.path().rsplit('/').next().unwrap_or("");
        crate::err!(
            "err.webdav.moveKept",
            name = percent_decode(name),
            cause = cause
        )
    }
}

/// What a path holds, as far as a HEAD tells
#[derive(Clone, Debug, PartialEq)]
enum Target {
    Missing,
    File {
        etag: Option<String>,
        size: Option<u64>,
        mtime: Option<i64>,
    },
    /// The server does not answer HEAD
    Unknown,
}

impl Target {
    /// Whether this is still the version `etag` stands for (`""`: no file, see `size_and_time`). True where the server
    /// does not say: the write's own condition is left then.
    fn is_version(&self, expected: &str) -> bool {
        // W/"a" and "a" name the same content closely enough to tell a change; Apache gives a new file the weak form.
        let name = |tag: &str| tag.strip_prefix("W/").unwrap_or(tag).to_owned();
        match self {
            Target::Unknown => true,
            Target::Missing => expected.is_empty(),
            Target::File { .. } if expected.is_empty() => false,
            Target::File { size, mtime, .. } if expected.starts_with('~') => match (size, mtime) {
                (Some(size), Some(mtime)) => expected == size_and_time(*size, *mtime),
                _ => true,
            },
            Target::File { etag, .. } => etag.as_ref().is_none_or(|t| name(t) == name(expected)),
        }
    }
}

/// Stands in for the ETag of a listed file whose server gives none.
fn size_and_time(size: u64, mtime: i64) -> String {
    format!("~{size} {mtime}")
}

fn safe_redirects() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        let same_origin = attempt.previous().last().is_some_and(|prev| {
            let next = attempt.url();
            prev.scheme() == next.scheme()
                && prev.host_str() == next.host_str()
                && prev.port_or_known_default() == next.port_or_known_default()
        });
        if same_origin {
            reqwest::redirect::Policy::default().redirect(attempt)
        } else {
            // Never forward the Authorization header to another origin.
            attempt.stop()
        }
    })
}

fn new_http_client(trust: &HttpTrust, redirect: reqwest::redirect::Policy) -> CmdResult<Client> {
    trust
        .client_builder()?
        .connect_timeout(CONNECT_TIMEOUT)
        .redirect(redirect)
        .build()
        .map_err(|e| format!("Failed to initialize HTTP client: {e}"))
}

#[derive(Default)]
pub struct WebDavManager {
    sessions: StdMutex<HashMap<String, Arc<WebDavConnection>>>,
}

impl WebDavManager {
    pub fn drop_all<R: tauri::Runtime>(app: &AppHandle<R>) {
        if let Some(mgr) = app.try_state::<WebDavManager>() {
            mgr.sessions.lock().unwrap().clear();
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

    pub(crate) fn has(&self, conn_id: &str) -> bool {
        self.get(conn_id).is_ok()
    }

    /// Registers an unauthenticated connection to a test server.
    #[cfg(test)]
    pub(crate) fn connect_test(&self, conn_id: &str, base: &str) {
        let conn = WebDavConnection {
            client: new_http_client(&HttpTrust::default(), safe_redirects()).unwrap(),
            write_client: new_http_client(&HttpTrust::default(), reqwest::redirect::Policy::none())
                .unwrap(),
            origin: Url::parse(base).unwrap(),
            base_path: String::new(),
            auth_header: None,
            listed: StdMutex::default(),
            in_place: false,
            uploads: StdMutex::default(),
            kept: StdMutex::default(),
        };
        self.sessions
            .lock()
            .unwrap()
            .insert(conn_id.into(), Arc::new(conn));
    }
}

// ---------- URL / Path / Date helpers ----------

pub(crate) fn normalize_base_path(raw: Option<&str>) -> CmdResult<String> {
    let Some(p) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(String::new());
    };
    let trimmed = clean_virtual_path(p)?;
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    Ok(format!("/{trimmed}"))
}

fn normalize_virtual_path(path: &str) -> CmdResult<String> {
    Ok(format!("/{}", clean_virtual_path(path)?))
}

fn encode_path_segments(path: &str) -> String {
    let trimmed = path.trim_matches('/');
    if trimmed.is_empty() {
        return "/".to_string();
    }
    // Keep empty segments between slashes: `/a//b` is a different server path from `/a/b`.
    let segs: Vec<String> = trimmed
        .split('/')
        .map(|s| aws_uri_encode(s, true))
        .collect();
    format!("/{}", segs.join("/"))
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
    let year: u16 = parts[2].parse().ok()?;
    let time_parts: Vec<&str> = parts[3].split(':').collect();
    if time_parts.len() != 3 {
        return None;
    }
    let hour: u32 = time_parts[0].parse().ok()?;
    let min: u32 = time_parts[1].parse().ok()?;
    let sec: u32 = time_parts[2].parse().ok()?;
    if !(1..=9999).contains(&year) || !(1..=31).contains(&day) || hour > 23 || min > 59 || sec > 60
    {
        return None;
    }
    days_from_civil(i64::from(year), month, day)
        .checked_mul(86_400)?
        .checked_add(i64::from(hour) * 3600 + i64::from(min) * 60 + i64::from(sec))
}

// ---------- PROPFIND XML Parsing ----------

fn href_to_virtual_path(href: &str, base_path: &str) -> Option<String> {
    let raw_path = if href.starts_with("http://") || href.starts_with("https://") {
        Url::parse(href).ok()?.path().to_string()
    } else {
        href.split(['?', '#']).next().unwrap_or(href).to_string()
    };
    let decoded = String::from_utf8(percent_decode_bytes(&raw_path)).ok()?;
    if decoded.contains('\\') || decoded.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return None;
    }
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
    } else if norm.split('/').any(|seg| seg == "." || seg == "..") {
        None
    } else {
        Some(format!("/{norm}"))
    }
}

#[derive(Default, Serialize, Clone, Copy, Debug, PartialEq)]
pub struct DavQuota {
    available: Option<u64>,
    used: Option<u64>,
}

#[derive(Default, Serialize)]
pub struct DavListing {
    entries: Vec<FileEntry>,
    #[serde(skip)]
    quota: DavQuota,
    /// Names the app cannot address on the server (not UTF-8, a backslash, control characters) or that it may not open
    #[serde(skip_serializing_if = "Vec::is_empty")]
    skipped: Vec<String>,
    /// By name
    etags: HashMap<String, String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DavField {
    None,
    QuotaAvailable,
    QuotaUsed,
    Etag,
    Href,
    Status,
    ContentLength,
    LastModified,
}

pub(crate) fn parse_propfind_xml(
    xml: &str,
    base_path: &str,
    requested_dir: &str,
) -> CmdResult<DavListing> {
    let req_norm = normalize_virtual_path(requested_dir)?;
    let mut reader = Reader::from_str(xml);
    let mut result = DavListing::default();
    let mut available = String::new();
    let mut used = String::new();
    let mut etag = String::new();

    let mut root_ok = false;
    let mut in_response = false;
    let mut in_resourcetype = false;
    let mut field = DavField::None;

    let mut cur_href = String::new();
    let mut cur_is_dir = false;
    let mut cur_size = String::new();
    let mut cur_mtime = String::new();
    let mut cur_status = String::new();
    // Open elements inside the response: other properties have an <href> and a <status> of their own
    let mut depth = 0usize;
    let mut complete = false;
    // The server answers under other paths than the ones asked for (a proxy that rewrites them)
    let mut foreign = 0usize;
    let mut own = false;

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let local = e.local_name();
                if !root_ok {
                    if !local.as_ref().eq_ignore_ascii_case("multistatus") {
                        return Err(
                            "Failed to parse WebDAV PROPFIND XML: expected <multistatus>".into(),
                        );
                    }
                    root_ok = true;
                }
                let name = local.as_ref();
                if name.eq_ignore_ascii_case("response") {
                    in_response = true;
                    in_resourcetype = false;
                    cur_href.clear();
                    available.clear();
                    used.clear();
                    etag.clear();
                    cur_is_dir = false;
                    cur_size.clear();
                    cur_mtime.clear();
                    cur_status.clear();
                    depth = 0;
                    field = DavField::None;
                } else if in_response {
                    depth += 1;
                    if name.eq_ignore_ascii_case("resourcetype") {
                        in_resourcetype = true;
                    } else if in_resourcetype && name.eq_ignore_ascii_case("collection") {
                        cur_is_dir = true;
                    } else if name.eq_ignore_ascii_case("href") && depth == 1 {
                        field = DavField::Href;
                    } else if name.eq_ignore_ascii_case("status") && depth == 1 {
                        field = DavField::Status;
                    } else if name.eq_ignore_ascii_case("getcontentlength") {
                        field = DavField::ContentLength;
                    } else if name.eq_ignore_ascii_case("getlastmodified") {
                        field = DavField::LastModified;
                    } else if name.eq_ignore_ascii_case("getetag") {
                        field = DavField::Etag;
                    } else if name.eq_ignore_ascii_case("quota-available-bytes") {
                        field = DavField::QuotaAvailable;
                    } else if name.eq_ignore_ascii_case("quota-used-bytes") {
                        field = DavField::QuotaUsed;
                    } else {
                        field = DavField::None;
                    }
                }
            }
            Ok(Event::Empty(e)) => {
                let local = e.local_name();
                if !root_ok {
                    if !local.as_ref().eq_ignore_ascii_case("multistatus") {
                        return Err(
                            "Failed to parse WebDAV PROPFIND XML: expected <multistatus>".into(),
                        );
                    }
                    root_ok = true;
                    complete = true;
                }
                if in_resourcetype && local.as_ref().eq_ignore_ascii_case("collection") {
                    cur_is_dir = true;
                }
            }
            Ok(Event::End(e)) => {
                let local = e.local_name();
                let name = local.as_ref();
                depth = depth.saturating_sub(1);
                complete |= name.eq_ignore_ascii_case("multistatus");
                if name.eq_ignore_ascii_case("response") {
                    in_response = false;
                    in_resourcetype = false;
                    let href_trimmed = cur_href.trim();
                    let vpath = href_to_virtual_path(href_trimmed, base_path);
                    if vpath.is_none() && !href_trimmed.is_empty() {
                        foreign += 1;
                    }
                    // "HTTP/1.1 403 Forbidden" in place of properties: listed, it would look like an empty file.
                    let refused = cur_status
                        .trim()
                        .split(' ')
                        .nth(1)
                        .and_then(|code| code.parse::<StatusCode>().ok())
                        .filter(|code| code.is_client_error() || code.is_server_error());
                    if let Some(code) = refused
                        && vpath.as_ref() == Some(&req_norm)
                    {
                        return Err(format_status_error("PROPFIND", code));
                    }
                    if refused.is_some() || vpath.is_none() {
                        let decoded = percent_decode(href_trimmed.trim_end_matches('/'));
                        let name = decoded.rsplit('/').next().unwrap_or("");
                        if !name.is_empty() {
                            result.skipped.push(name.to_owned());
                        }
                        continue;
                    }
                    if !href_trimmed.is_empty()
                        && let Some(vpath) = vpath
                    {
                        if vpath == req_norm {
                            own = true;
                            result.quota.available = available.trim().parse().ok();
                            result.quota.used = used.trim().parse().ok();
                            continue;
                        }
                        // A server that ignores Depth lists the files of subfolders too.
                        let below = vpath.strip_prefix(req_norm.trim_end_matches('/'));
                        if below.is_some_and(|p| p.trim_start_matches('/').contains('/')) {
                            continue;
                        }
                        let name = vpath
                            .trim_end_matches('/')
                            .rsplit('/')
                            .next()
                            .unwrap_or("")
                            .to_string();
                        if !name.is_empty() {
                            if !etag.trim().is_empty() {
                                result.etags.insert(name.clone(), etag.trim().to_string());
                            }
                            result.entries.push(FileEntry {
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
                } else if name.eq_ignore_ascii_case("resourcetype") {
                    in_resourcetype = false;
                } else {
                    field = DavField::None;
                }
            }
            Ok(Event::Text(e)) if in_response && field != DavField::None => {
                let text = e.xml10_content();
                match field {
                    DavField::QuotaAvailable => available.push_str(&text),
                    DavField::QuotaUsed => used.push_str(&text),
                    DavField::Etag => etag.push_str(&text),
                    DavField::Href => cur_href.push_str(&text),
                    DavField::Status => cur_status.push_str(&text),
                    DavField::ContentLength => cur_size.push_str(&text),
                    DavField::LastModified => cur_mtime.push_str(&text),
                    DavField::None => {}
                }
            }
            Ok(Event::CData(e)) if in_response && field == DavField::Href => {
                cur_href.push_str(&e.xml10_content());
            }
            Ok(Event::GeneralRef(e)) if in_response && field != DavField::None => match field {
                DavField::Etag => push_xml_ref(&mut etag, &e),
                DavField::Href => push_xml_ref(&mut cur_href, &e),
                DavField::ContentLength => push_xml_ref(&mut cur_size, &e),
                DavField::LastModified => push_xml_ref(&mut cur_mtime, &e),
                DavField::QuotaAvailable
                | DavField::QuotaUsed
                | DavField::Status
                | DavField::None => {}
            },
            Ok(Event::Eof) => {
                if !root_ok {
                    return Err(
                        "Failed to parse WebDAV PROPFIND XML: expected <multistatus>".into(),
                    );
                }
                break;
            }
            Err(e) => return Err(format!("Failed to parse WebDAV PROPFIND XML: {e}")),
            _ => {}
        }
    }

    // A script that runs into a limit ends its answer in the middle, and HTTP does not tell.
    if !complete {
        return Err("err.webdav.listingCut".into());
    }
    // Without this the folder would look empty.
    if !own && foreign > 0 && result.entries.is_empty() {
        return Err("err.webdav.pathMismatch".into());
    }
    sort_entries(&mut result.entries);
    Ok(result)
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

    /// Whether the file at `url` can be the one uploaded: its size and, if given, its time match, and it is not the
    /// version `replaced`.
    async fn holds(
        &self,
        url: Url,
        size: u64,
        mtime: Option<i64>,
        replaced: Option<&str>,
    ) -> CmdResult<bool> {
        let request = self.client.head(url);
        let resp = send_timed(request.headers(self.base_headers()?), false).await?;
        let header = |name: &str| resp.headers().get(name).and_then(|v| v.to_str().ok());
        Ok(resp.status().is_success()
            && header("content-length").and_then(|v| v.parse().ok()) == Some(size)
            && (mtime.is_none() || header("last-modified").and_then(parse_http_date) == mtime)
            && (replaced.is_none() || header("etag") != replaced))
    }

    fn kept(&self, transfer_id: &str) -> Option<Kept> {
        self.kept.lock().unwrap().get(transfer_id)?.last().cloned()
    }

    fn forget(&self, transfer_id: &str, url: &Url) {
        if let Some(kept) = self.kept.lock().unwrap().get_mut(transfer_id) {
            kept.retain(|k| k.url != *url);
        }
    }

    /// The file has its final name: copies kept from earlier tries go.
    fn placed(self: &Arc<Self>, transfer_id: &str) {
        let kept = self.kept.lock().unwrap().remove(transfer_id);
        for Kept { url, .. } in kept.into_iter().flatten() {
            drop(DavUpload {
                conn: self.clone(),
                collection: Some(url),
            });
        }
    }

    async fn target(&self, url: &Url) -> CmdResult<Target> {
        self.ask(Method::HEAD, url).await
    }

    /// Whether `seen` is still the version `expected` stands for. A server that gives the ETag only with the file itself
    /// is asked for that; its content is not read.
    async fn is_current(&self, url: &Url, seen: &Target, expected: &str) -> CmdResult<bool> {
        let tagged = !expected.is_empty() && !expected.starts_with('~');
        if tagged && matches!(seen, Target::Unknown | Target::File { etag: None, .. }) {
            return Ok(self.ask(Method::GET, url).await?.is_version(expected));
        }
        Ok(seen.is_version(expected))
    }

    async fn ask(&self, method: Method, url: &Url) -> CmdResult<Target> {
        let request = self.client.request(method, url.clone());
        let resp = send_timed(request.headers(self.base_headers()?), false).await?;
        Ok(match resp.status() {
            StatusCode::NOT_FOUND | StatusCode::GONE => Target::Missing,
            status if status.is_success() => Target::File {
                etag: response_etag(&resp),
                // Not content_length(): a reply to HEAD has no body
                size: resp
                    .headers()
                    .get(CONTENT_LENGTH)
                    .and_then(|v| v.to_str().ok()?.parse().ok()),
                mtime: last_modified(&resp),
            },
            // Not a server without HEAD, one in trouble: nothing is written over an unknown state.
            status if status.is_server_error() && status != StatusCode::NOT_IMPLEMENTED => {
                return Err(format_status_error("HEAD", status));
            }
            _ => Target::Unknown,
        })
    }

    async fn propfind(
        &self,
        url: Url,
        depth: &'static str,
        props: &'static str,
    ) -> CmdResult<reqwest::Response> {
        let request = self
            .client
            .request(
                Method::from_bytes(b"PROPFIND").expect("valid HTTP method"),
                url,
            )
            .headers(self.base_headers()?)
            .header("depth", depth)
            .header(CONTENT_TYPE, "application/xml; charset=utf-8")
            // A long listing shrinks to about a tenth; `read_listing` unpacks it.
            .header(reqwest::header::ACCEPT_ENCODING, "gzip")
            .body(props);
        send_timed(request, false).await
    }

    /// Whether `path` is a collection (PROPFIND Depth: 0)
    async fn is_collection(&self, path: &str) -> CmdResult<bool> {
        Ok(self.stat(path).await?.0)
    }

    /// How many bytes the file of this GET reply has (0: unknown). Without a length in it the end of the connection looks
    /// like the end of the file, also when the server broke off.
    async fn file_size(&self, path: &str, reply: &reqwest::Response) -> CmdResult<u64> {
        match reply.content_length() {
            Some(length) => Ok(length),
            // The size of the unpacked file says nothing about a packed one.
            None if reply.headers().contains_key(CONTENT_ENCODING) => Ok(0),
            None => Ok(idle_timeout(self.stat(path)).await??.1),
        }
    }

    /// A small file for the editor and the previews, and its ETag
    async fn read_file(&self, path: &str) -> CmdResult<(Vec<u8>, Option<String>)> {
        let request = self.client.get(self.url_for(path, false)?);
        let resp = send_timed(request.headers(self.base_headers()?), false).await?;
        let status = resp.status();
        if !status.is_success() {
            return Err(format_status_error("GET", status));
        }
        let etag = response_etag(&resp);
        let size = self.file_size(path, &resp).await?;
        let buf = read_capped_bytes(resp, "WebDAV").await?;
        if (buf.len() as u64) < size {
            return Err(cut_short());
        }
        Ok((buf, etag))
    }

    /// Whether `path` is a collection, and a file's size (0 if the server does not say)
    async fn stat(&self, path: &str) -> CmdResult<(bool, u64)> {
        let path = path.trim_end_matches('/');
        if path.is_empty() {
            return Ok((true, 0));
        }
        let resp = self
            .propfind(self.url_for(path, false)?, "0", PROPFIND_BODY)
            .await?;
        // A redirect to "dir/" (which the client follows as a GET) marks a collection too
        if resp.url().path().ends_with('/') {
            return Ok((true, 0));
        }
        let status = resp.status();
        let text = read_listing(resp, "WebDAV").await?;
        if !status.is_success() {
            return Err(format_status_error("PROPFIND", status));
        }
        // Listed from its parent, the target is the one entry of a Depth: 0 answer
        let parent = path
            .rsplit_once('/')
            .map_or("/", |(p, _)| if p.is_empty() { "/" } else { p });
        let listing = parse_propfind_xml(&text, &self.base_path, parent)?;
        Ok((
            listing.entries.iter().any(|e| e.kind == EntryKind::Dir),
            listing.entries.first().map_or(0, |e| e.size),
        ))
    }
}

/// Whether a 401 accepts Basic, the only method sent. Without the header (some servers leave it out) it is assumed.
fn offers_basic(headers: &HeaderMap) -> bool {
    let mut offers = headers
        .get_all(reqwest::header::WWW_AUTHENTICATE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .map(str::to_ascii_lowercase)
        .peekable();
    offers.peek().is_none()
        || offers.any(|v| {
            // Without the quoted texts: a realm may say "basic" too.
            let bare: String = v.split('"').step_by(2).collect();
            bare.split(',')
                .any(|c| c.split_whitespace().next() == Some("basic"))
        })
}

fn cut_short() -> String {
    crate::err!("err.http.connection", error = "the file was cut short")
}

fn format_status_error(op: &str, status: StatusCode) -> String {
    status_err(status, None)
        .unwrap_or_else(|| format!("WebDAV {op} failed: HTTP {}", status.as_u16()))
}

/// DELETE and MOVE of a folder answer 207 (Apache also 424) when members failed, with a status line (`HTTP/1.1 423 Locked`) for each.
async fn members_result(op: &str, resp: reqwest::Response) -> CmdResult<()> {
    const DEPENDENT: StatusCode = StatusCode::FAILED_DEPENDENCY;
    let status = resp.status();
    let xml = read_listing(resp, "WebDAV").await?;
    let mut failed: Vec<_> = xml
        .split("HTTP/")
        .filter_map(|s| StatusCode::from_bytes(s.split_once(' ')?.1.get(..3)?.as_bytes()).ok())
        .chain((status == DEPENDENT).then_some(status))
        .filter(|status| status.is_client_error() || status.is_server_error())
        .collect();
    // 424 only says that another member failed.
    failed.sort_by_key(|status| *status == DEPENDENT);
    match failed.first() {
        None => Ok(()),
        Some(&DEPENDENT) => Err(crate::err!("err.webdav.memberFailed", reply = DEPENDENT)),
        Some(status) => Err(format_status_error(op, *status)),
    }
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

    let trust = HttpTrust::load(&origin).await;
    let client = new_http_client(&trust, safe_redirects())?;
    let write_client = new_http_client(&trust, reqwest::redirect::Policy::none())?;

    let mut conn = WebDavConnection {
        client,
        write_client,
        origin,
        base_path,
        auth_header,
        listed: StdMutex::default(),
        in_place: false,
        uploads: StdMutex::default(),
        kept: StdMutex::default(),
    };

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
    let resp = send_timed(
        conn.client
            .request(propfind, probe_url)
            .headers(headers)
            .body(PROPFIND_BODY),
        false,
    )
    .await;
    let resp = match resp {
        Ok(resp) => resp,
        Err(e) => return Err(trust.explain(e).await),
    };

    let status = resp.status();
    // 403 is not about the password: the account may not open this folder.
    if status == StatusCode::UNAUTHORIZED {
        if !offers_basic(resp.headers()) {
            return Err("err.webdav.digestOnly".into());
        }
        if username.is_empty() {
            return Err("err.webdav.needUsername".into());
        }
        return Ok(WebDavConnectResult::AuthFailed {
            message: format!("Authentication failed (HTTP {})", status.as_u16()),
        });
    }
    // Mostly http that leads to https; followed redirects do not end here.
    if status.is_redirection()
        && let Some(to) = resp.headers().get(reqwest::header::LOCATION)
        && let Some(mut to) = to.to_str().ok().and_then(|to| resp.url().join(to).ok())
    {
        let _ = (to.set_username(""), to.set_password(None));
        to.set_query(None);
        to.set_fragment(None);
        return Err(crate::err!("err.webdav.redirect", url = to));
    }
    if !status.is_success() {
        return Err(format_status_error("PROPFIND", status));
    }

    conn.in_place = resp
        .headers()
        .get(reqwest::header::SERVER)
        .is_some_and(|v| v.as_bytes().starts_with(b"rclone/"));
    // A web server that does not know the method may send its page.
    if status != StatusCode::MULTI_STATUS {
        let page = read_listing(resp, "WebDAV").await?;
        if !page.to_ascii_lowercase().contains("multistatus") {
            return Err("err.webdav.notWebdav".into());
        }
    }

    if req.save_secret
        && let (Some(id), Some(secret)) = (req.profile_id.clone(), req.secret.clone())
        && !secret.is_empty()
    {
        crate::ssh::save_secret(Some(id), Some(Zeroizing::new(secret))).await;
    }

    let conn_id = Uuid::new_v4().to_string();
    state
        .sessions
        .lock()
        .unwrap()
        .insert(conn_id.clone(), Arc::new(conn));
    Ok(WebDavConnectResult::Connected { conn_id })
}

#[tauri::command]
pub async fn webdav_disconnect(
    app: AppHandle,
    state: State<'_, WebDavManager>,
    conn_id: String,
) -> CmdResult<()> {
    state.sessions.lock().unwrap().remove(&conn_id);
    crate::external_edit::drop_conn(&app, &app.state(), &conn_id);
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
) -> CmdResult<DavListing> {
    let conn = state.get(&conn_id)?;
    let resp = conn
        .propfind(conn.url_for(&path, true)?, "1", PROPFIND_BODY)
        .await?;

    let status = resp.status();
    let text = read_listing(resp, "WebDAV").await?;
    if !status.is_success() && status != StatusCode::MULTI_STATUS {
        return Err(format_status_error("PROPFIND", status));
    }
    let mut listing = parse_propfind_xml(&text, &conn.base_path, &path)?;
    let files = || listing.entries.iter().filter(|e| e.kind == EntryKind::File);
    let tags: HashMap<String, String> = files()
        .filter_map(|e| Some((e.name.clone(), listing.etags.get(&e.name)?.clone())))
        .collect();
    let untagged: Vec<_> = files()
        .filter(|e| !listing.etags.contains_key(&e.name))
        .filter_map(|e| Some((e.name.clone(), size_and_time(e.size, e.mtime?))))
        .collect();
    listing.etags.extend(untagged);
    let mut listed = conn.listed.lock().unwrap();
    // A folder comparison lists thousands of folders.
    if listed.values().map(HashMap::len).sum::<usize>() + tags.len() > LISTED_MAX {
        listed.clear();
    }
    listed.insert(normalize_virtual_path(&path)?, tags);
    drop(listed);
    Ok(listing)
}

/// ETags kept of listed files; past it the older listings are forgotten and their files asked about again.
const LISTED_MAX: usize = 50_000;

/// Free and used space of a folder, as far as the server tells.
#[tauri::command]
pub async fn webdav_quota(
    state: State<'_, WebDavManager>,
    conn_id: String,
    path: String,
) -> CmdResult<DavQuota> {
    let conn = state.get(&conn_id)?;
    let resp = conn
        .propfind(conn.url_for(&path, true)?, "0", QUOTA_BODY)
        .await?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format_status_error("PROPFIND", status));
    }
    let text = read_listing(resp, "WebDAV").await?;
    Ok(parse_propfind_xml(&text, &conn.base_path, &path)?.quota)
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
    let resp = send_timed(
        conn.write_client.request(mkcol, url).headers(headers),
        false,
    )
    .await?;
    let status = resp.status();
    // RFC 4918: MKCOL is not allowed where something exists.
    if status == StatusCode::METHOD_NOT_ALLOWED {
        return Err("err.fs.exists".into());
    }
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
    is_dir: bool,
) -> CmdResult<()> {
    let conn = state.get(&conn_id)?;
    let url = conn.url_for(&path, is_dir)?;
    let headers = conn.base_headers()?;
    // A collection DELETE is recursive on the server (a big tree may take minutes): long reply limit, like MOVE.
    let resp = send_timed(
        conn.write_client
            .request(Method::DELETE, url)
            .headers(headers),
        true,
    )
    .await?;
    match resp.status() {
        StatusCode::MULTI_STATUS | StatusCode::FAILED_DEPENDENCY => {
            members_result("DELETE", resp).await
        }
        status if status.is_success() || status == StatusCode::NOT_FOUND => Ok(()),
        status => Err(format_status_error("DELETE", status)),
    }
}

#[tauri::command]
pub async fn webdav_rename(
    state: State<'_, WebDavManager>,
    conn_id: String,
    from: String,
    to: String,
    is_dir: bool,
) -> CmdResult<()> {
    state.get(&conn_id)?.move_to(&from, &to, is_dir).await
}

impl WebDavConnection {
    /// MOVE with `Overwrite: F`: the file manager resolves name conflicts itself before it renames, so an entry
    /// that appeared at the target after the listing is reported instead of silently replaced (a folder target
    /// would lose its whole tree). nginx refuses a folder unless both URLs end in `/`.
    async fn move_to(&self, from: &str, to: &str, is_dir: bool) -> CmdResult<()> {
        let from_url = self.url_for(from, is_dir)?;
        let to_url = self.url_for(to, is_dir)?;
        let mut headers = self.base_headers()?;
        headers.insert(
            HeaderName::from_static("destination"),
            HeaderValue::from_str(to_url.as_str()).map_err(|e| e.to_string())?,
        );
        headers.insert(
            HeaderName::from_static("overwrite"),
            HeaderValue::from_static("F"),
        );

        let mv = Method::from_bytes(b"MOVE").expect("valid HTTP method");
        let resp = send_timed(
            self.write_client.request(mv, from_url).headers(headers),
            true,
        )
        .await?;
        match resp.status() {
            StatusCode::PRECONDITION_FAILED => Err("err.fs.exists".into()),
            StatusCode::MULTI_STATUS | StatusCode::FAILED_DEPENDENCY => {
                members_result("MOVE", resp).await
            }
            status if status.is_success() => Ok(()),
            status => Err(format_status_error("MOVE", status)),
        }
    }
}

fn response_etag(resp: &reqwest::Response) -> Option<String> {
    resp.headers()
        .get(reqwest::header::ETAG)?
        .to_str()
        .ok()
        .map(str::to_owned)
}

fn condition(headers: &mut HeaderMap, etag: Option<&str>) -> CmdResult<()> {
    use reqwest::header::IF_NONE_MATCH;
    match etag {
        None => (),
        Some("") => {
            headers.insert(IF_NONE_MATCH, HeaderValue::from_static("*"));
        }
        // `size_and_time`: only `Target::is_version` can compare it.
        Some(tag) if tag.starts_with('~') => (),
        // If-Match compares strongly, so a weak tag never matches: the write would always fail. Sent without it, the
        // caller's own read-and-compare is the check (text writes; a transfer overwrites unguarded).
        Some(tag) if tag.starts_with("W/") => (),
        Some(tag) => {
            let quoted = tag.strip_prefix('"').and_then(|s| s.strip_suffix('"'));
            if !quoted.is_some_and(|s| s.bytes().all(|b| b == b'!' || (0x23..=0x7e).contains(&b))) {
                return Err("err.editor.conflict".into());
            }
            headers.insert(
                IF_MATCH,
                HeaderValue::from_str(tag).map_err(|_| "err.editor.conflict")?,
            );
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn webdav_read_text(
    state: State<'_, WebDavManager>,
    conn_id: String,
    path: String,
) -> CmdResult<(String, Option<String>)> {
    let conn = state.get(&conn_id)?;
    let (buf, etag) = conn.read_file(&path).await?;
    let text = String::from_utf8(buf).map_err(|_| "err.sftp.notText")?;
    Ok((text, etag))
}

/// Image/binary preview: the file as base64, capped like `sftp_read_bytes`/`ftp_read_bytes`.
#[tauri::command]
pub async fn webdav_read_bytes(
    state: State<'_, WebDavManager>,
    conn_id: String,
    path: String,
) -> CmdResult<String> {
    let conn = state.get(&conn_id)?;
    Ok(BASE64_STANDARD.encode(conn.read_file(&path).await?.0))
}

#[tauri::command]
pub async fn webdav_write_text(
    state: State<'_, WebDavManager>,
    conn_id: String,
    path: String,
    content: String,
    etag: Option<String>,
) -> CmdResult<Option<String>> {
    let conn = state.get(&conn_id)?;
    let url = conn.url_for(&path, false)?;
    let mut headers = conn.base_headers()?;
    condition(&mut headers, etag.as_deref())?;
    // rclone and nginx ignore the conditions: a change made since the file was read would be overwritten.
    // shortcut: one made between this answer and the write still is, there; only the server could prevent that.
    if let Some(expected) = etag.as_deref() {
        let seen = conn.target(&url).await?;
        if !conn.is_current(&url, &seen, expected).await? {
            return Err("err.editor.conflict".into());
        }
    }
    let content_len = content.len();
    let resp = send_timed(
        conn.write_client
            .request(Method::PUT, url)
            .headers(headers)
            .body(content.into_bytes()),
        content_len > SMALL_BODY,
    )
    .await?;
    let status = resp.status();
    if status == StatusCode::PRECONDITION_FAILED {
        return Err("err.editor.conflict".into());
    }
    if !status.is_success() {
        return Err(format_status_error("PUT", status));
    }
    Ok(response_etag(&resp))
}

#[tauri::command]
pub async fn webdav_download<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, WebDavManager>,
    transfers: State<'_, SftpState>,
    conn_id: String,
    remote_path: String,
    local_path: String,
    transfer_id: String,
) -> CmdResult<()> {
    let local = require_absolute(&local_path)?;
    let conn = state.get(&conn_id)?;
    let url = conn.url_for(&remote_path, false)?;
    let headers = conn.base_headers()?;
    run_cancellable(&transfers, &transfer_id, async {
        // A GET on a collection may answer 200 with an HTML index page: it would be saved as the "file". Asking first
        // costs a round trip per file, so a file just listed is only asked about when its ETag is not the listed one.
        let listed = remote_path.rsplit_once('/').and_then(|(dir, name)| {
            let dir = normalize_virtual_path(dir).ok()?;
            conn.listed.lock().unwrap().get(&dir)?.get(name).cloned()
        });
        if listed.is_none() && idle_timeout(conn.is_collection(&remote_path)).await?? {
            return Err("err.fs.folderTransfer".into());
        }
        let resp = idle_timeout(
            conn.client
                .request(Method::GET, url.clone())
                .headers(headers.clone())
                .send(),
        )
        .await?
        .map_err(net_err)?;
        let status = resp.status();
        if !status.is_success() {
            return Err(format_status_error("GET", status));
        }
        if listed.is_some()
            && listed != response_etag(&resp)
            && idle_timeout(conn.is_collection(&remote_path)).await??
        {
            return Err("err.fs.folderTransfer".into());
        }

        let total = conn.file_size(&remote_path, &resp).await?;
        let mtime = last_modified(&resp);
        let current = remote_path.rsplit('/').next().unwrap_or(&remote_path);
        let limit = &transfers.down_limit;
        let progress = |done, total| emit_progress(&app, &transfer_id, done, total, current);
        let Some(tag) = range_tag(&resp) else {
            let done = AtomicU64::new(0);
            let whole = futures_util::stream::once(async {
                match done.load(Ordering::Relaxed) < total {
                    true => Err(cut_short()),
                    false => Ok(Default::default()),
                }
            });
            let body = resp.bytes_stream().map(|chunk| {
                chunk
                    .map_err(net_err)
                    .inspect(|c| _ = done.fetch_add(c.len() as u64, Ordering::Relaxed))
            });
            let body = Box::pin(body.chain(whole));
            return download_to_file(body, total, mtime, &local, limit, progress).await;
        };
        let body = ranged_body(resp, limit, move |range| {
            let request = conn.client.get(url.clone()).headers(headers.clone());
            Ok(request.header(RANGE, range).header(IF_MATCH, tag.as_str()))
        });
        download_to_file(Box::pin(body), total, mtime, &local, limit, progress).await
    })
    .await
}

const DAV_CHUNK: u64 = 10 * 1024 * 1024;

/// Chunks of one upload sent at the same time: the server's work on one does not hold up the others.
const PARALLEL_CHUNKS: usize = 4;

fn upload_collection(destination: &Url) -> Option<Url> {
    let (prefix, rest) = destination.path().split_once("/remote.php/dav/files/")?;
    let (user, file) = rest.split_once('/')?;
    if user.is_empty() || file.is_empty() {
        return None;
    }
    let mut url = destination.clone();
    url.set_path(&format!(
        "{prefix}/remote.php/dav/uploads/{user}/xaxa-{}",
        Uuid::new_v4()
    ));
    Some(url)
}

/// Removes what an unfinished upload has put on the server: the chunks' folder or the file under its temporary name.
struct DavUpload {
    conn: Arc<WebDavConnection>,
    collection: Option<Url>,
}

impl DavUpload {
    /// Gives a complete upload its real name. Goes on when the transfer is cancelled: the server removes the old file
    /// first, and if the MOVE then fails, the upload may be the last copy. It is kept unless the old file is seen intact.
    async fn place(
        mut self,
        transfer_id: &str,
        target: Url,
        upload: Kept,
        new: bool,
    ) -> CmdResult<()> {
        let conn = self.conn.clone();
        let id = transfer_id.to_owned();
        let mut headers = conn.base_headers()?;
        headers.insert(
            "destination",
            HeaderValue::from_str(target.as_str()).map_err(|e| e.to_string())?,
        );
        // Nothing there: a file that appears now is someone else's.
        let replace = !new && upload.before != Target::Missing;
        let overwrite = if replace { "T" } else { "F" };
        headers.insert("overwrite", HeaderValue::from_static(overwrite));
        // From here on until the outcome is known
        let last_copy = replace || conn.kept(&id).is_some();
        if last_copy {
            conn.forget(&id, &upload.url);
            let mut kept = conn.kept.lock().unwrap();
            kept.entry(id.clone()).or_default().push(upload.clone());
            self.collection.take();
        }
        let moved = tokio::spawn(async move {
            let mv = Method::from_bytes(b"MOVE").expect("valid HTTP method");
            let request = conn.write_client.request(mv, upload.url.clone());
            // `clear`: the server is done with it. A proxy that gave up says nothing about the server behind it.
            let (error, clear) = match send_timed(request.headers(headers), true).await {
                Ok(resp) => {
                    let status = resp.status();
                    let result = match status {
                        StatusCode::PRECONDITION_FAILED => Err("err.fs.exists".into()),
                        StatusCode::MULTI_STATUS => members_result("MOVE", resp).await,
                        status if status.is_success() => Ok(()),
                        StatusCode::FORBIDDEN
                        | StatusCode::METHOD_NOT_ALLOWED
                        | StatusCode::NOT_IMPLEMENTED => {
                            Err(crate::err!("err.webdav.moveRefused", status = status))
                        }
                        status => Err(format_status_error("MOVE", status)),
                    };
                    let Err(e) = result else {
                        self.collection.take();
                        conn.forget(&id, &upload.url);
                        return Ok(());
                    };
                    (e, !matches!(status.as_u16(), 502..=504))
                }
                Err(e) => (e, false),
            };
            let now = conn.target(&target).await;
            if let Ok(Target::Missing) = conn.target(&upload.url).await {
                self.collection.take();
                conn.forget(&id, &upload.url);
                // Only the answer was lost, or it came too early.
                let whole = Some(upload.source.0);
                let placed = now.is_ok_and(|now| {
                    now != upload.before
                        && matches!(now, Target::File { size, .. } if size == whole)
                });
                return if placed { Ok(()) } else { Err(error) };
            }
            let intact = clear
                && matches!(upload.before, Target::File { .. })
                && now.is_ok_and(|now| now == upload.before);
            if last_copy && !intact {
                return Err(upload.error(&error));
            }
            conn.forget(&id, &upload.url);
            self.collection.replace(upload.url);
            Err(error)
        });
        moved.await.map_err(|e| e.to_string())?
    }
}

impl Drop for DavUpload {
    fn drop(&mut self) {
        if let Some(url) = self.collection.take()
            && let Ok(headers) = self.conn.base_headers()
        {
            let request = self.conn.write_client.delete(url).headers(headers);
            tokio::spawn(async move {
                // The server may still hold the file of a request that was cut off a moment ago.
                let waits = [std::time::Duration::ZERO]
                    .into_iter()
                    .chain(upload_retries());
                for wait in waits {
                    tokio::time::sleep(wait).await;
                    let Some(request) = request.try_clone() else {
                        return;
                    };
                    let gone = |s: StatusCode| s.is_success() || s == StatusCode::NOT_FOUND;
                    if send_timed(request, false)
                        .await
                        .is_ok_and(|r| gone(r.status()))
                    {
                        return;
                    }
                }
            });
        }
    }
}

fn chunk_url(collection: &Url, name: &str) -> Url {
    let mut url = collection.clone();
    url.path_segments_mut().expect("HTTP").push(name);
    url
}

struct ChunkSource<'a, R: Runtime> {
    conn: &'a WebDavConnection,
    collection: &'a Url,
    headers: &'a HeaderMap,
    local: &'a std::path::Path,
    source: &'a std::fs::Metadata,
    app: &'a AppHandle<R>,
    transfer_id: &'a str,
    current: &'a str,
    /// Bytes sent so far by all chunks
    sent: &'a Arc<Sent>,
    /// Size of each chunk but the last
    size: u64,
}

impl<R: Runtime> ChunkSource<'_, R> {
    async fn put(&self, index: u64) -> CmdResult<()> {
        use tokio::io::{AsyncReadExt, AsyncSeekExt};
        let total = self.source.len();
        let offset = index * self.size;
        let size = (total - offset).min(self.size);
        // A dropped connection or a server error costs this chunk, not the whole upload.
        let mut waits = upload_retries().into_iter();
        let response = loop {
            // Opened again for every try: the body of an answered request can still be read, and a cloned handle would
            // share its position.
            let (mut file, now) = open_upload_file(self.local).await?;
            if (now.len(), now.modified().ok()) != (total, self.source.modified().ok()) {
                return Err("err.fs.sourceChanged".into());
            }
            file.seek(std::io::SeekFrom::Start(offset))
                .await
                .map_err(crate::sftp::io_err)?;
            let dog = Watchdog::new();
            let part = Arc::new(AtomicU64::new(0));
            let request = self
                .conn
                .write_client
                .put(chunk_url(self.collection, &format!("{:05}", index + 1)))
                .headers(self.headers.clone())
                .header(CONTENT_LENGTH, size)
                .body(progress_range(
                    self.app,
                    self.transfer_id,
                    self.current,
                    file.take(size),
                    total,
                    (self.sent.clone(), part.clone()),
                    &dog,
                ));
            let result = match dog.watch(request.send()).await {
                Ok(response) => response.map_err(net_err),
                Err(stalled) => Err(stalled),
            };
            let again = match &result {
                // 507 is a full disk, not a passing error.
                Ok(r) => r.status().is_server_error() && r.status().as_u16() != 507,
                Err(_) => true,
            };
            let Some(wait) = again.then(|| waits.next()).flatten() else {
                break result?;
            };
            drop(result);
            self.sent.undo(&part);
            tokio::time::sleep(wait).await;
        };
        if !response.status().is_success() {
            return Err(format_status_error("PUT", response.status()));
        }
        Ok(())
    }
}

#[allow(clippy::too_many_arguments)]
/// `etag` as in `webdav_upload`: `""` never replaces a file, a tag only that version, None whatever is there.
async fn chunk_upload<R: Runtime>(
    conn: Arc<WebDavConnection>,
    collection: Url,
    destination: &Url,
    local: &std::path::Path,
    source: &std::fs::Metadata,
    mtime: Option<&HeaderValue>,
    etag: Option<&str>,
    app: &AppHandle<R>,
    transfer_id: &str,
    current: &str,
) -> CmdResult<()> {
    let total = source.len();
    let mut headers = conn.base_headers()?;
    headers.insert(
        "destination",
        HeaderValue::from_str(destination.as_str()).map_err(|e| e.to_string())?,
    );
    headers.insert("oc-total-length", total.into());
    let response = send_timed(
        conn.write_client
            .request(Method::from_bytes(b"MKCOL").unwrap(), collection.clone())
            .headers(headers.clone()),
        false,
    )
    .await?;
    if response.status() != StatusCode::CREATED {
        return Err(format_status_error("MKCOL", response.status()));
    }
    let mut pending = DavUpload {
        conn: conn.clone(),
        collection: Some(collection.clone()),
    };
    let sent = Arc::new(Sent::default());
    // Nextcloud takes chunk numbers up to 10,000.
    let size = DAV_CHUNK.max(total.div_ceil(10_000));
    let chunk = ChunkSource {
        conn: &conn,
        collection: &collection,
        headers: &headers,
        local,
        source,
        app,
        transfer_id,
        current,
        sent: &sent,
        size,
    };
    let chunks: Vec<_> = (0..total.div_ceil(size))
        .map(|index| chunk.put(index))
        .collect();
    futures_util::TryStreamExt::try_collect::<()>(
        futures_util::stream::iter(chunks).buffer_unordered(PARALLEL_CHUNKS),
    )
    .await?;
    let overwrite = if etag == Some("") { "F" } else { "T" };
    headers.insert("overwrite", HeaderValue::from_static(overwrite));
    // If-Match would name the source of the MOVE; a tagged list names the file that is replaced. A weak tag never
    // matches (see `condition`).
    let replaced = etag.filter(|tag| tag.starts_with('"'));
    if let Some(tag) = replaced {
        let list = format!("<{destination}> ([{tag}])");
        headers.insert(
            "if",
            HeaderValue::from_str(&list).map_err(|_| "err.editor.conflict")?,
        );
    }
    if let Some(time) = mtime {
        headers.insert("x-oc-mtime", time.clone());
    }
    let response = send_timed(
        conn.write_client
            .request(
                Method::from_bytes(b"MOVE").unwrap(),
                chunk_url(&collection, ".file"),
            )
            .headers(headers),
        true,
    )
    .await;
    // Joining the chunks of a large file outlasts the patience of a proxy in between, and goes on behind its answer.
    // The chunks stay until then: they are what the server reads.
    let lost = response
        .as_ref()
        .map_or(true, |r| matches!(r.status().as_u16(), 502..=504));
    let time = mtime.and_then(|v| v.to_str().ok()?.parse::<i64>().ok());
    if lost && time.is_some() {
        let waits = upload_retries();
        for wait in waits.into_iter().chain(std::iter::repeat_n(waits[4], 10)) {
            tokio::time::sleep(wait).await;
            if let Ok(true) = conn.holds(destination.clone(), total, time, replaced).await {
                pending.collection = None;
                return Ok(());
            }
        }
    }
    match response?.status() {
        StatusCode::PRECONDITION_FAILED => Err("err.fs.exists".into()),
        StatusCode::CREATED | StatusCode::NO_CONTENT | StatusCode::OK => {
            pending.collection = None;
            Ok(())
        }
        status => Err(format_status_error("MOVE", status)),
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn webdav_upload(
    app: AppHandle,
    state: State<'_, WebDavManager>,
    conn_id: String,
    local_path: String,
    remote_path: String,
    transfer_id: String,
    etag: Option<String>,
    // Sent again after a failure: the target may be this very file, stored by a try whose answer was lost.
    retry: Option<bool>,
) -> CmdResult<()> {
    let local = require_absolute(&local_path)?;
    let conn = state.get(&conn_id)?;
    let transfers = app.state::<SftpState>();
    run_cancellable(
        &transfers,
        &transfer_id,
        upload_file(
            &app,
            conn,
            &local,
            &remote_path,
            &transfer_id,
            etag.as_deref(),
            retry.unwrap_or(false),
            |file, total, current, dog| {
                progress_body(&app, &transfer_id, current, file, total, dog)
            },
        ),
    )
    .await
}

/// `body` streams the file and reports its progress.
#[allow(clippy::too_many_arguments)]
async fn upload_file<R: Runtime>(
    app: &AppHandle<R>,
    conn: Arc<WebDavConnection>,
    local: &std::path::Path,
    remote_path: &str,
    transfer_id: &str,
    etag: Option<&str>,
    retry: bool,
    body: impl Fn(tokio::fs::File, u64, &str, &Watchdog) -> reqwest::Body,
) -> CmdResult<()> {
    let result = send_file(
        app,
        conn.clone(),
        local,
        remote_path,
        transfer_id,
        etag,
        retry,
        body,
    )
    .await;
    match (result, conn.kept(transfer_id)) {
        (Ok(()), _) => {
            conn.placed(transfer_id);
            Ok(())
        }
        // Whatever stopped this try, the user must know the name of the file an earlier one has left.
        (Err(e), Some(kept)) if !e.starts_with("err.webdav.moveKept|") => Err(kept.error(&e)),
        (result, _) => result,
    }
}

#[allow(clippy::too_many_arguments)]
async fn send_file<R: Runtime>(
    app: &AppHandle<R>,
    conn: Arc<WebDavConnection>,
    local: &std::path::Path,
    remote_path: &str,
    transfer_id: &str,
    etag: Option<&str>,
    retry: bool,
    body: impl Fn(tokio::fs::File, u64, &str, &Watchdog) -> reqwest::Body,
) -> CmdResult<()> {
    let url = conn.url_for(remote_path, false)?;
    let mut headers = conn.base_headers()?;
    condition(&mut headers, etag)?;
    let (file, meta) = open_upload_file(local).await?;
    if let Ok(modified) = meta.modified()
        && let Ok(time) = modified.duration_since(std::time::UNIX_EPOCH)
    {
        headers.insert("x-oc-mtime", time.as_secs().into());
    }
    let total = meta.len();
    let current = local
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(remote_path)
        .to_string();

    headers.insert(
        CONTENT_LENGTH,
        HeaderValue::from_str(&total.to_string()).map_err(|e| e.to_string())?,
    );

    emit_progress(app, transfer_id, 0, total, &current);

    // Only ownCloud and Nextcloud keep the time an upload names.
    let sent_time = headers
        .get("x-oc-mtime")
        .filter(|_| upload_collection(&url).is_some())
        .and_then(|v| v.to_str().ok()?.parse().ok());
    let stored = async || {
        retry
            && matches!(
                conn.holds(url.clone(), total, sent_time, None).await,
                Ok(true)
            )
    };
    // The target did not exist before the first try: if it has this file now, nothing needs to be sent again.
    if etag == Some("") && stored().await {
        emit_progress(app, transfer_id, total, total, &current);
        return Ok(());
    }
    // As for a text (`webdav_write_text`): not every server minds the conditions.
    let before = conn.target(&url).await?;
    let source = (total, meta.modified().ok());
    let kept = conn.kept(transfer_id);
    if let Some(kept) = &kept
        && conn.target(&kept.url).await? == Target::Missing
    {
        conn.forget(transfer_id, &kept.url);
        // The MOVE went on behind a lost answer, or the user has given the file its name.
        if kept.source == source
            && before != kept.before
            && matches!(before, Target::File { size: Some(size), .. } if size == total)
        {
            emit_progress(app, transfer_id, total, total, &current);
            return Ok(());
        }
    }
    // The own MOVE that failed may have removed the old file.
    let allowed = async |now: &Target| match (&kept, etag) {
        (_, None) => Ok(true),
        (Some(kept), _) if *now == Target::Missing || *now == kept.before => Ok(true),
        (_, Some(expected)) => conn.is_current(&url, now, expected).await,
    };
    if !allowed(&before).await? {
        if !stored().await {
            return Err("err.fs.exists".into());
        }
        emit_progress(app, transfer_id, total, total, &current);
        return Ok(());
    }
    if total > DAV_CHUNK
        && let Some(collection) = upload_collection(&url)
    {
        let result = chunk_upload(
            conn.clone(),
            collection,
            &url,
            local,
            &meta,
            headers.get("x-oc-mtime"),
            etag,
            app,
            transfer_id,
            &current,
        )
        .await;
        if result.as_ref().is_err_and(|e| e == "err.fs.exists") && !stored().await {
            return result;
        }
        if result.as_ref().is_err_and(|e| e != "err.fs.exists") {
            return result;
        }
        emit_progress(app, transfer_id, total, total, &current);
        return Ok(());
    }
    if let Some(mut kept) = kept.clone()
        && kept.source == source
        && matches!(conn.target(&kept.url).await?, Target::File { size, .. } if size == Some(total))
    {
        kept.before = before;
        let upload = DavUpload {
            conn: conn.clone(),
            collection: None,
        };
        upload
            .place(transfer_id, url.clone(), kept, etag == Some(""))
            .await?;
        emit_progress(app, transfer_id, total, total, &current);
        return Ok(());
    }
    let mut pending = None;
    let mut put_url = url.clone();
    if conn.in_place {
        headers.remove(IF_MATCH);
        headers.remove(reqwest::header::IF_NONE_MATCH);
        put_url
            .path_segments_mut()
            .expect("HTTP")
            .pop()
            .push(&format!(".xaxa-{}.part", Uuid::new_v4()));
        pending = Some(DavUpload {
            conn: conn.clone(),
            collection: Some(put_url.clone()),
        });
    } else {
        let mut uploads = conn.uploads.lock().unwrap();
        uploads
            .entry(transfer_id.to_owned())
            .or_insert((total, before));
    }
    let dog = Watchdog::new();
    let request = conn
        .write_client
        .request(Method::PUT, put_url.clone())
        .headers(headers)
        .body(body(file, total, &current, &dog));
    let resp = dog.watch(request.send()).await?.map_err(net_err)?;
    let status = resp.status();
    if status == StatusCode::PRECONDITION_FAILED && !stored().await {
        return Err("err.fs.exists".into());
    }
    if !status.is_success() && status != StatusCode::PRECONDITION_FAILED {
        return Err(format_status_error("PUT", status));
    }
    if let Some(pending) = pending {
        // The upload may have taken long.
        let before = conn.target(&url).await?;
        if !allowed(&before).await? {
            return Err("err.fs.exists".into());
        }
        let upload = Kept {
            url: put_url,
            source,
            before,
        };
        pending
            .place(transfer_id, url.clone(), upload, etag == Some(""))
            .await?;
    }
    conn.uploads.lock().unwrap().remove(transfer_id);
    emit_progress(app, transfer_id, total, total, &current);
    Ok(())
}

/// Whether a stopped upload left an incomplete file at its target: now shorter than the source and not what was there
/// before. Only told, never removed: it may be someone else's. An upload that is complete under a temporary name is the
/// error `err.webdav.moveKept`.
#[tauri::command]
pub async fn webdav_upload_left(
    state: State<'_, WebDavManager>,
    conn_id: String,
    remote_path: String,
    transfer_id: String,
) -> CmdResult<bool> {
    let conn = state.get(&conn_id)?;
    if let Some(kept) = conn.kept(&transfer_id)
        && !matches!(conn.target(&kept.url).await, Ok(Target::Missing))
    {
        return Err(kept.error("err.sftp.cancelled"));
    }
    let Some((total, before)) = conn.uploads.lock().unwrap().remove(&transfer_id) else {
        return Ok(false);
    };
    let now = conn.target(&conn.url_for(&remote_path, false)?).await?;
    let short = matches!(now, Target::File { size: Some(size), .. } if size < total);
    Ok(short && before != Target::Unknown && now != before)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_connection(base: &str) -> WebDavConnection {
        WebDavConnection {
            client: new_http_client(&HttpTrust::default(), safe_redirects()).unwrap(),
            write_client: new_http_client(&HttpTrust::default(), reqwest::redirect::Policy::none())
                .unwrap(),
            origin: Url::parse(base).unwrap(),
            base_path: String::new(),
            auth_header: None,
            listed: StdMutex::default(),
            in_place: false,
            uploads: StdMutex::default(),
            kept: StdMutex::default(),
        }
    }

    /// Minimal raw HTTP server for tests that need real headers (Location) and concurrent requests.
    async fn raw_http_stub<F>(respond: F) -> String
    where
        F: Fn(&str) -> String + Send + Sync + 'static,
    {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let respond = Arc::new(respond);
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let respond = respond.clone();
                tokio::spawn(async move {
                    let mut head = Vec::new();
                    let mut chunk = [0u8; 4096];
                    let start = loop {
                        if let Some(end) = head.windows(4).position(|w| w == b"\r\n\r\n") {
                            break end + 4;
                        }
                        if head.len() >= 64 * 1024 {
                            return;
                        }
                        match sock.read(&mut chunk).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => head.extend_from_slice(&chunk[..n]),
                        }
                    };
                    let length = String::from_utf8_lossy(&head[..start])
                        .lines()
                        .filter_map(|line| line.split_once(':'))
                        .find(|(key, _)| key.eq_ignore_ascii_case("content-length"))
                        .map_or(0, |(_, value)| value.trim().parse::<usize>().unwrap_or(0));
                    if length > 1024 * 1024 {
                        return;
                    }
                    let read = head.len();
                    if read < start + length {
                        head.resize(start + length, 0);
                        if sock.read_exact(&mut head[read..]).await.is_err() {
                            return;
                        }
                    }
                    let request = String::from_utf8_lossy(&head).into_owned();
                    let reply = respond(&request);
                    let _ = sock.write_all(reply.as_bytes()).await;
                });
            }
        });
        base
    }

    #[tokio::test]
    async fn nextcloud_chunks_keep_destination_and_refuse_overwrite() {
        install_rustls_provider();
        let seen = Arc::new(StdMutex::new(Vec::new()));
        let log = seen.clone();
        let base = crate::net::http_stub(move |head| {
            log.lock().unwrap().push(head.to_ascii_lowercase());
            (201, String::new())
        })
        .await;
        let conn = Arc::new(test_connection(&base));
        assert!(upload_collection(&conn.origin).is_none());
        let dest = conn
            .url_for("/cloud/remote.php/dav/files/a b/dir/test", false)
            .unwrap();
        let collection = upload_collection(&dest).unwrap();
        assert!(
            collection
                .path()
                .starts_with("/cloud/remote.php/dav/uploads/a%20b/xaxa-")
        );
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test");
        std::fs::write(&path, b"test").unwrap();
        let app = crate::term::testing::mock_app_at(dir.path());
        app.manage(SftpState::default());
        chunk_upload(
            conn,
            collection,
            &dest,
            &path,
            &std::fs::metadata(&path).unwrap(),
            None,
            Some(""),
            app.handle(),
            "t",
            "test",
        )
        .await
        .unwrap();
        let requests = seen.lock().unwrap();
        assert_eq!(requests.len(), 3);
        assert!(requests[0].starts_with("mkcol "));
        assert!(requests[1].contains("/00001 http"));
        assert!(requests[2].contains("/.file http") && requests[2].contains("overwrite: f"));
        assert!(requests.iter().all(
            |r| r.contains(&format!("destination: {dest}")) && r.contains("oc-total-length: 4")
        ));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn chunks_are_sent_at_the_same_time_each_with_its_own_bytes() {
        install_rustls_provider();
        let stored = Arc::new(StdMutex::new(std::collections::BTreeMap::new()));
        let running = Arc::new((StdMutex::new((0, 0)), std::sync::Condvar::new()));
        let (parts, now) = (stored.clone(), running.clone());
        let base = crate::net::http_stub(move |request| {
            let (head, body) = request.split_once("\r\n\r\n").unwrap();
            if head.starts_with("PUT ") {
                // Waits for a second one: with a fixed time a busy machine may run them one after the other.
                tokio::task::block_in_place(|| {
                    let (count, more) = &*now;
                    let mut n = count.lock().unwrap();
                    n.0 += 1;
                    n.1 = n.0.max(n.1);
                    more.notify_all();
                    let limit = std::time::Duration::from_secs(10);
                    let (mut n, _) = more.wait_timeout_while(n, limit, |n| n.1 < 2).unwrap();
                    n.0 -= 1;
                });
                let name = head.split(' ').nth(1).unwrap().rsplit('/').next().unwrap();
                parts
                    .lock()
                    .unwrap()
                    .insert(name.to_owned(), body.to_owned());
            }
            (201, String::new())
        })
        .await;
        let conn = Arc::new(test_connection(&base));
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("big");
        let data: String = (0..25 * 1024 * 1024 / 8)
            .map(|i| format!("{i:08}"))
            .collect();
        std::fs::write(&path, &data).unwrap();
        let app = crate::term::testing::mock_app_at(dir.path());
        app.manage(SftpState::default());
        let dest = conn.url_for("/remote.php/dav/files/a/big", false).unwrap();
        chunk_upload(
            conn,
            upload_collection(&dest).unwrap(),
            &dest,
            &path,
            &std::fs::metadata(&path).unwrap(),
            None,
            Some(""),
            app.handle(),
            "t",
            "big",
        )
        .await
        .unwrap();
        let stored = stored.lock().unwrap();
        assert_eq!(
            stored.keys().collect::<Vec<_>>(),
            ["00001", "00002", "00003"]
        );
        assert!(stored.values().cloned().collect::<String>() == data);
        assert!(running.0.lock().unwrap().1 >= 2);
    }

    /// A proxy may answer before it has read the chunk: the try after that must not share the first one's file position.
    #[tokio::test]
    async fn a_chunk_sent_again_is_whole_and_a_changed_file_is_not_mixed() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        install_rustls_provider();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let conn = Arc::new(test_connection(&format!(
            "http://{}",
            listener.local_addr().unwrap()
        )));
        let stored = Arc::new(StdMutex::new(Vec::new()));
        let (body_in, puts) = (stored.clone(), Arc::new(StdMutex::new(0)));
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let (body_in, puts) = (body_in.clone(), puts.clone());
                tokio::spawn(async move {
                    loop {
                        let mut head = Vec::new();
                        while !head.ends_with(b"\r\n\r\n") {
                            match sock.read_u8().await {
                                Ok(b) => head.push(b),
                                Err(_) => return,
                            }
                        }
                        let head = String::from_utf8(head).unwrap().to_ascii_lowercase();
                        if head.starts_with("put ") {
                            let first = {
                                let mut n = puts.lock().unwrap();
                                *n += 1;
                                *n == 1
                            };
                            if first {
                                let busy = b"HTTP/1.1 503 Busy\r\ncontent-length: 0\r\n\r\n";
                                sock.write_all(busy).await.unwrap();
                                // Goes on reading slowly, as a proxy that discards the body does
                                let mut buf = [0; 4096];
                                while sock.read(&mut buf).await.is_ok_and(|n| n > 0) {
                                    tokio::time::sleep(std::time::Duration::from_millis(1)).await;
                                }
                                return;
                            }
                            let length = head.split("content-length: ").nth(1).unwrap();
                            let length = length.split('\r').next().unwrap().parse().unwrap();
                            let mut body = vec![0; length];
                            sock.read_exact(&mut body).await.unwrap();
                            *body_in.lock().unwrap() = body;
                        }
                        let ok = b"HTTP/1.1 201 Created\r\ncontent-length: 0\r\n\r\n";
                        sock.write_all(ok).await.unwrap();
                    }
                });
            }
        });
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("big");
        let data: Vec<u8> = (0..8 * 1024 * 1024u32).map(|i| (i / 251) as u8).collect();
        std::fs::write(&path, &data).unwrap();
        let app = crate::term::testing::mock_app_at(dir.path());
        app.manage(SftpState::default());
        let dest = conn.url_for("/remote.php/dav/files/a/big", false).unwrap();
        let meta = std::fs::metadata(&path).unwrap();
        let upload = || {
            let collection = upload_collection(&dest).unwrap();
            chunk_upload(
                conn.clone(),
                collection,
                &dest,
                &path,
                &meta,
                None,
                Some(""),
                app.handle(),
                "t",
                "big",
            )
        };
        upload().await.unwrap();
        assert!(*stored.lock().unwrap() == data);
        std::fs::write(&path, b"other").unwrap();
        assert_eq!(upload().await.unwrap_err(), "err.fs.sourceChanged");
    }

    /// DELETE and MOVE answer 207 when some members of a folder could not be deleted or moved.
    #[tokio::test]
    async fn partial_delete_and_move_fail() {
        use crate::term::testing::mock_app_at;
        install_rustls_provider();
        for (code, ok) in [(423, false), (204, true)] {
            let base = crate::net::http_stub(move |_| {
                (
                    207,
                    format!(
                        r#"<d:multistatus xmlns:d="DAV:"><d:response><d:href>/docs/a/x</d:href><d:status>HTTP/1.1 {code} X</d:status></d:response></d:multistatus>"#
                    ),
                )
            })
            .await;
            let root = tempfile::tempdir().unwrap();
            let app = mock_app_at(root.path());
            app.manage(WebDavManager::default());
            app.state::<WebDavManager>().connect_test("w", &base);
            let deleted = webdav_delete(app.state(), "w".into(), "/docs/a".into(), ok).await;
            let moved = webdav_rename(
                app.state(),
                "w".into(),
                "/docs/a".into(),
                "/docs/b".into(),
                ok,
            )
            .await;
            for result in [deleted, moved] {
                assert_eq!(result.is_ok(), ok, "{code}: {result:?}");
                assert!(ok || result.unwrap_err().starts_with("err.fs.locked|"));
            }
        }
    }

    /// nginx answers 409 to DELETE and MOVE of a folder unless its URLs end in `/`; a file's must not.
    #[tokio::test]
    async fn folder_urls_end_in_a_slash() {
        use crate::term::testing::mock_app_at;
        install_rustls_provider();
        let seen = Arc::new(StdMutex::new(Vec::new()));
        let log = seen.clone();
        let base = crate::net::http_stub(move |head| {
            log.lock().unwrap().push(head.to_ascii_lowercase());
            (204, String::new())
        })
        .await;
        let root = tempfile::tempdir().unwrap();
        let app = mock_app_at(root.path());
        app.manage(WebDavManager::default());
        app.state::<WebDavManager>().connect_test("w", &base);
        for (is_dir, slash) in [(true, "/"), (false, "")] {
            seen.lock().unwrap().clear();
            webdav_delete(app.state(), "w".into(), "/docs/a".into(), is_dir)
                .await
                .unwrap();
            webdav_rename(
                app.state(),
                "w".into(),
                "/docs/a".into(),
                "/docs/b".into(),
                is_dir,
            )
            .await
            .unwrap();
            let seen = seen.lock().unwrap();
            assert!(
                seen[0].starts_with(&format!("delete /docs/a{slash} http")),
                "{seen:?}"
            );
            assert!(
                seen[1].starts_with(&format!("move /docs/a{slash} http")),
                "{seen:?}"
            );
            assert!(
                seen[1].contains(&format!("destination: {base}/docs/b{slash}\r\n")),
                "{seen:?}"
            );
        }
    }

    async fn move_against(status: u16) -> (CmdResult<()>, String) {
        install_rustls_provider();
        let seen = Arc::new(StdMutex::new(String::new()));
        let log = seen.clone();
        let base = crate::net::http_stub(move |head| {
            *log.lock().unwrap() = head.to_ascii_lowercase();
            (status, String::new())
        })
        .await;
        let conn = test_connection(&base);
        let res = conn.move_to("/docs/a", "/docs/b", false).await;
        let head = seen.lock().unwrap().clone();
        (res, head)
    }

    #[tokio::test]
    async fn metadata_requests_time_out_and_listings_are_capped() {
        install_rustls_provider();
        let conn = |base: &str| test_connection(base);
        // Accepts and never answers: PROPFIND and MOVE must fail instead of hanging.
        let silent = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", silent.local_addr().unwrap());
        tokio::spawn(async move {
            let mut open = Vec::new();
            while let Ok((sock, _)) = silent.accept().await {
                open.push(sock);
            }
        });
        let timed_out: CmdResult<()> = Err(crate::err!("err.http.connection", error = "timed out"));
        let silent = conn(&base);
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            silent.is_collection("/a"),
        )
        .await
        .expect("PROPFIND must not hang");
        assert_eq!(result.map(|_| ()), timed_out);
        // MOVE gets the long reply limit (a server may move a big tree): it is bounded, not endless.
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            silent.move_to("/a", "/b", false),
        )
        .await
        .expect("MOVE must not hang");
        assert_eq!(result, timed_out);

        // A PROPFIND answer past LISTING_LIMIT is refused before it fills memory.
        let huge = "x".repeat(crate::s3::LISTING_LIMIT as usize + 1);
        let base = crate::net::http_stub(move |_| (207, huge.clone())).await;
        assert_eq!(
            conn(&base).is_collection("/a").await,
            Err("err.sftp.tooBig".into())
        );
    }

    #[tokio::test]
    async fn a_download_source_that_is_a_collection_is_detected() {
        install_rustls_provider();
        let base = crate::net::http_stub(|head| {
            let dir = head.starts_with("PROPFIND /docs/sub ");
            let (href, kind) = if dir {
                ("/docs/sub/", "<d:collection/>")
            } else {
                ("/docs/a.txt", "")
            };
            (
                207,
                format!(
                    r#"<d:multistatus xmlns:d="DAV:"><d:response><d:href>{href}</d:href><d:propstat><d:prop><d:resourcetype>{kind}</d:resourcetype></d:prop></d:propstat></d:response></d:multistatus>"#
                ),
            )
        })
        .await;
        let conn = test_connection(&base);
        assert!(conn.is_collection("/docs/sub").await.unwrap());
        assert!(!conn.is_collection("/docs/a.txt").await.unwrap());
        assert!(conn.is_collection("/").await.unwrap());
    }

    /// A move deletes its source after a "successful" download: a folder saved as an HTML index must never be one.
    #[tokio::test]
    async fn downloading_a_collection_is_refused_before_any_get() {
        use crate::term::testing::mock_app_at;
        install_rustls_provider();
        let seen = Arc::new(StdMutex::new(Vec::new()));
        let log = seen.clone();
        let base = crate::net::http_stub(move |head| {
            log.lock().unwrap().push(head.lines().next().unwrap_or("").to_string());
            if head.starts_with("PROPFIND ") {
                (
                    207,
                    r#"<d:multistatus xmlns:d="DAV:"><d:response><d:href>/docs/sub/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response></d:multistatus>"#.into(),
                )
            } else {
                (200, "<html>index</html>".into())
            }
        })
        .await;
        let root = tempfile::tempdir().unwrap();
        let app = mock_app_at(root.path());
        app.manage(WebDavManager::default());
        app.manage(SftpState::default());
        app.state::<WebDavManager>().connect_test("w", &base);
        let local = root.path().join("sub");
        let result = webdav_download(
            app.handle().clone(),
            app.state(),
            app.state(),
            "w".into(),
            "/docs/sub".into(),
            local.to_string_lossy().into_owned(),
            "t1".into(),
        )
        .await;
        assert_eq!(result, Err("err.fs.folderTransfer".into()));
        assert!(!local.exists());
        let seen = seen.lock().unwrap();
        assert!(!seen.iter().any(|l| l.starts_with("GET ")), "{seen:?}");
    }

    /// The listing already said what is a file; a reply with another ETag is checked before it is saved.
    #[tokio::test]
    async fn a_listed_file_is_downloaded_without_asking_again_unless_it_changed() {
        install_rustls_provider();
        let seen = Arc::new(StdMutex::new(Vec::new()));
        let log = seen.clone();
        let base = raw_http_stub(move |request| {
            let line = request.lines().next().unwrap().to_owned();
            let entry = |href: &str, kind: &str| {
                format!(
                    r#"<d:response><d:href>{href}</d:href><d:propstat><d:prop><d:resourcetype>{kind}</d:resourcetype><d:getetag>"v1"</d:getetag></d:prop></d:propstat></d:response>"#
                )
            };
            let (status, body) = if line.starts_with("GET ") {
                ("200 OK", "data".to_owned())
            } else if line.starts_with("PROPFIND /docs/ ") {
                ("207 X", entry("/docs/same", "") + &entry("/docs/other", ""))
            } else {
                ("207 X", entry("/docs/other/", "<d:collection/>"))
            };
            let body = if line.starts_with("PROPFIND ") {
                format!(r#"<d:multistatus xmlns:d="DAV:">{body}</d:multistatus>"#)
            } else {
                body
            };
            let tag = if line.contains("/same ") { "v1" } else { "v2" };
            log.lock().unwrap().push(line);
            format!(
                "HTTP/1.1 {status}\r\nETag: \"{tag}\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
        })
        .await;
        let root = tempfile::tempdir().unwrap();
        let app = crate::term::testing::mock_app_at(root.path());
        app.manage(WebDavManager::default());
        app.manage(SftpState::default());
        app.state::<WebDavManager>().connect_test("w", &base);
        webdav_list(app.state(), "w".into(), "/docs".into())
            .await
            .unwrap();
        seen.lock().unwrap().clear();
        let get = async |name: &str| {
            let local = root.path().join(name);
            let result = webdav_download(
                app.handle().clone(),
                app.state(),
                app.state(),
                "w".into(),
                format!("/docs/{name}"),
                local.to_string_lossy().into_owned(),
                "t".into(),
            )
            .await;
            (result, local.exists())
        };
        assert_eq!(get("same").await, (Ok(()), true));
        assert_eq!(seen.lock().unwrap().len(), 1, "{seen:?}");
        let refused = Err("err.fs.folderTransfer".to_string());
        assert_eq!(get("other").await, (refused, false));
    }

    #[tokio::test]
    async fn move_never_overwrites_and_reports_an_existing_target() {
        let (res, head) = move_against(412).await;
        assert!(head.starts_with("move /docs/a "), "{head}");
        assert!(head.contains("overwrite: f\r\n"), "{head}");
        assert!(head.contains("destination: http://127.0.0.1:"), "{head}");
        assert_eq!(res.unwrap_err(), "err.fs.exists");
        assert!(move_against(201).await.0.is_ok());
        assert!(
            move_against(500)
                .await
                .0
                .unwrap_err()
                .starts_with("err.ftp.serverError|")
        );
        assert!(move_against(418).await.0.unwrap_err().contains("HTTP 418"));
    }

    /// Runs `chunk_upload` of `data` (time 1000) against `reply` (method, request number of that method -> reply).
    async fn chunked(
        etag: Option<&str>,
        reply: impl Fn(&str, usize) -> String + Send + Sync + 'static,
    ) -> (CmdResult<()>, Vec<String>) {
        install_rustls_provider();
        let seen = Arc::new(StdMutex::new(Vec::<String>::new()));
        let log = seen.clone();
        let base = raw_http_stub(move |request| {
            let method = request.split(' ').next().unwrap();
            let mut seen = log.lock().unwrap();
            let nth = seen.iter().filter(|r| r.starts_with(method)).count();
            seen.push(request.to_owned());
            reply(method, nth)
        })
        .await;
        let conn = Arc::new(test_connection(&base));
        let dest = conn.url_for("/remote.php/dav/files/a/big", false).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("big");
        std::fs::write(&path, b"data").unwrap();
        let app = crate::term::testing::mock_app_at(dir.path());
        app.manage(SftpState::default());
        let result = chunk_upload(
            conn,
            upload_collection(&dest).unwrap(),
            &dest,
            &path,
            &std::fs::metadata(&path).unwrap(),
            Some(&HeaderValue::from_static("1000")),
            etag,
            app.handle(),
            "t",
            "big",
        )
        .await;
        let seen = seen.lock().unwrap().clone();
        (result, seen)
    }

    const CREATED: &str = "HTTP/1.1 201 X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

    /// A proxy gives up while the server still joins the chunks: they stay, and the finished file is waited for.
    #[tokio::test]
    async fn an_upload_waits_for_a_file_that_is_still_joined() {
        let stored = |etag: &str| {
            format!(
                "HTTP/1.1 200 OK\r\nETag: {etag}\r\nLast-Modified: Thu, 01 Jan 1970 00:16:40 GMT\r\nContent-Length: 4\r\nConnection: close\r\n\r\n"
            )
        };
        let gateway = CREATED.replace("201", "504");
        let (result, seen) = chunked(Some("\"old\""), {
            let gateway = gateway.clone();
            move |method, nth| match (method, nth) {
                ("MOVE", _) => gateway.clone(),
                // The old version, which has the same size and time here
                ("HEAD", 0..=2) => stored("\"old\""),
                ("HEAD", _) => stored("\"new\""),
                _ => CREATED.into(),
            }
        })
        .await;
        result.unwrap();
        assert_eq!(seen.iter().filter(|r| r.starts_with("HEAD ")).count(), 4);
        assert!(!seen.iter().any(|r| r.starts_with("DELETE ")), "{seen:?}");
        // It never appears
        let (result, _) = chunked(Some(""), move |method, _| match method {
            "MOVE" => gateway.clone(),
            "HEAD" => CREATED.replace("201", "404"),
            _ => CREATED.into(),
        })
        .await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn a_chunked_upload_replaces_only_the_version_it_was_told() {
        for (etag, overwrite, tagged) in [
            (Some(""), "overwrite: f\r\n", false),
            (Some("\"v1\""), "overwrite: t\r\n", true),
            (Some("W/\"v1\""), "overwrite: t\r\n", false),
            (None, "overwrite: t\r\n", false),
        ] {
            let (result, seen) = chunked(etag, |_, _| CREATED.into()).await;
            result.unwrap();
            let last = seen.last().unwrap().to_ascii_lowercase();
            assert!(
                last.starts_with("move ") && last.contains(overwrite),
                "{last}"
            );
            let list = "/remote.php/dav/files/a/big> ([\"v1\"])\r\n";
            assert_eq!(last.contains("\r\nif: <http://"), tagged, "{last}");
            assert_eq!(last.contains(list), tagged, "{last}");
        }
        let changed = |method: &str, _: usize| match method {
            "MOVE" => CREATED.replace("201", "412"),
            _ => CREATED.into(),
        };
        let (result, _) = chunked(Some("\"v1\""), changed).await;
        assert_eq!(result, Err("err.fs.exists".into()));
    }

    #[test]
    fn dav_write_preconditions() {
        let mut headers = HeaderMap::new();
        condition(&mut headers, Some("")).unwrap();
        assert_eq!(headers["if-none-match"], "*");
        let mut headers = HeaderMap::new();
        condition(&mut headers, Some("\"abc\"")).unwrap();
        assert_eq!(headers["if-match"], "\"abc\"");
        // A weak tag is not sent: it would never match
        let mut headers = HeaderMap::new();
        condition(&mut headers, Some("W/\"abc\"")).unwrap();
        assert!(headers.is_empty());
        for bad in ["*", "\"a\", \"b\"", "\"a\r\nb\"", "w/\"abc\""] {
            assert!(condition(&mut headers, Some(bad)).is_err());
        }
    }

    #[test]
    fn only_basic_sign_in_is_offered_a_password() {
        let offers = |values: &[&str]| {
            let mut headers = HeaderMap::new();
            for v in values {
                headers.append(
                    reqwest::header::WWW_AUTHENTICATE,
                    HeaderValue::from_str(v).unwrap(),
                );
            }
            offers_basic(&headers)
        };
        assert!(offers(&[]));
        assert!(offers(&["Digest realm=\"x\"", "Basic realm=\"x\""]));
        assert!(offers(&["Bearer realm=\"x\", basic realm=\"x\""]));
        assert!(!offers(&["Digest realm=\"x\", nonce=\"1\""]));
    }

    #[test]
    fn a_listing_under_another_path_is_not_an_empty_folder() {
        let xml = "<multistatus><response><href>/</href></response><response><href>/a.txt</href></response></multistatus>";
        assert_eq!(
            parse_propfind_xml(xml, "/dav", "/").err().as_deref(),
            Some("err.webdav.pathMismatch")
        );
        let own = "<multistatus><response><href>/dav/</href></response></multistatus>";
        assert!(
            parse_propfind_xml(own, "/dav", "/")
                .unwrap()
                .entries
                .is_empty()
        );
    }

    #[test]
    fn propfind_quota_and_etags() {
        let xml = r#"<multistatus>
        <response><href>/</href><quota-available-bytes>0</quota-available-bytes><quota-used-bytes>1024</quota-used-bytes></response>
        <response><href>/a</href><getetag>&quot;abc&quot;</getetag><quota-available-bytes>9999</quota-available-bytes></response>
        </multistatus>"#;
        let result = parse_propfind_xml(xml, "", "/").unwrap();
        assert_eq!(result.quota.available, Some(0));
        assert_eq!(result.quota.used, Some(1024));
        assert_eq!(result.etags["a"], "\"abc\"");
    }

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

        let entries = parse_propfind_xml(xml, "/remote.php/dav/files/alice", "/Docs")
            .unwrap()
            .entries;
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

        let entries = parse_propfind_xml(xml_upper, "", "/").unwrap().entries;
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

        let entries2 = parse_propfind_xml(xml_unprefixed, "/dav", "/")
            .unwrap()
            .entries;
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
        assert_eq!(
            join_webdav_url(&origin, "/dav", "/a//b", false)
                .unwrap()
                .as_str(),
            "https://nas.local:5006/dav/a//b"
        );
        assert_eq!(
            join_webdav_url(&origin, "/dav", "/My %20/Türkçe.txt", false)
                .unwrap()
                .as_str(),
            "https://nas.local:5006/dav/My%20%2520/T%C3%BCrk%C3%A7e.txt"
        );
    }

    #[test]
    fn propfind_refuses_non_multistatus_xml() {
        assert!(parse_propfind_xml("<html/>", "", "/").is_err());
        assert!(parse_propfind_xml("", "", "/").is_err());
        assert!(
            parse_propfind_xml(
                "<d:error xmlns:d=\"DAV:\"><d:message>login</d:message></d:error>",
                "",
                "/"
            )
            .is_err()
        );
        assert!(parse_propfind_xml("<d:multistatus xmlns:d=\"DAV:\"/>", "", "/").is_ok());
    }

    #[tokio::test]
    async fn redirects_on_mutating_requests_fail_instead_of_replaying_as_get() {
        use crate::term::testing::mock_app_at;
        install_rustls_provider();
        let seen = Arc::new(StdMutex::new(Vec::new()));
        let log = seen.clone();
        let base = raw_http_stub(move |request| {
            let line = request.lines().next().unwrap_or("").to_string();
            log.lock().unwrap().push(line.clone());
            if line.contains("/landed") {
                "HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nlanded".into()
            } else {
                "HTTP/1.1 303 See Other\r\nLocation: /landed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    .into()
            }
        })
        .await;
        let root = tempfile::tempdir().unwrap();
        let app = mock_app_at(root.path());
        app.manage(WebDavManager::default());
        app.state::<WebDavManager>().connect_test("w", &base);
        let put = webdav_write_text(
            app.state(),
            "w".into(),
            "/docs/a.txt".into(),
            "data".into(),
            None,
        )
        .await
        .map(|_| ());
        let mkcol = webdav_mkdir(app.state(), "w".into(), "/docs/new".into()).await;
        let delete = webdav_delete(app.state(), "w".into(), "/docs/a".into(), false).await;
        let moved = webdav_rename(
            app.state(),
            "w".into(),
            "/docs/a".into(),
            "/docs/b".into(),
            false,
        )
        .await;
        for result in [put, mkcol, delete, moved] {
            let err = result.unwrap_err();
            assert!(err.contains("HTTP 303"), "{err}");
        }
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 4, "{seen:?}");
        assert!(
            seen.iter().all(|line| !line.starts_with("GET ")),
            "{seen:?}"
        );
    }

    #[tokio::test]
    async fn propfind_collection_redirect_is_still_followed() {
        install_rustls_provider();
        let seen = Arc::new(StdMutex::new(Vec::new()));
        let log = seen.clone();
        let base = raw_http_stub(move |request| {
            let line = request.lines().next().unwrap_or("").to_string();
            log.lock().unwrap().push(line.clone());
            if line == "PROPFIND /docs/sub HTTP/1.1" {
                "HTTP/1.1 301 Moved Permanently\r\nLocation: /docs/sub/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into()
            } else {
                let xml = r#"<d:multistatus xmlns:d="DAV:"><d:response><d:href>/docs/sub/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response></d:multistatus>"#;
                format!(
                    "HTTP/1.1 207 Multi-Status\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{xml}",
                    xml.len()
                )
            }
        })
        .await;
        let conn = test_connection(&base);
        assert!(conn.is_collection("/docs/sub").await.unwrap());
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2, "{seen:?}");
        assert_eq!(seen[0], "PROPFIND /docs/sub HTTP/1.1");
        assert_eq!(seen[1], "PROPFIND /docs/sub/ HTTP/1.1");
    }

    #[tokio::test]
    async fn cross_origin_redirects_never_get_the_authorization_header() {
        use crate::term::testing::mock_app_at;
        install_rustls_provider();
        let target_seen = Arc::new(StdMutex::new(Vec::new()));
        let target_log = target_seen.clone();
        let target = raw_http_stub(move |request| {
            target_log
                .lock()
                .unwrap()
                .push(request.to_ascii_lowercase());
            "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok".into()
        })
        .await;
        let target_url = format!("{target}/steal");
        let source_seen = Arc::new(StdMutex::new(Vec::new()));
        let source_log = source_seen.clone();
        let source = raw_http_stub(move |request| {
            source_log
                .lock()
                .unwrap()
                .push(request.to_ascii_lowercase());
            format!(
                "HTTP/1.1 302 Found\r\nLocation: {target_url}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
        })
        .await;
        let root = tempfile::tempdir().unwrap();
        let app = mock_app_at(root.path());
        app.manage(WebDavManager::default());
        let mut conn = test_connection(&source);
        conn.auth_header = Some(Zeroizing::new("Basic c2VjcmV0".into()));
        app.state::<WebDavManager>()
            .sessions
            .lock()
            .unwrap()
            .insert("w".into(), Arc::new(conn));
        let result = webdav_read_text(app.state(), "w".into(), "/file.txt".into()).await;
        assert!(result.is_err(), "{result:?}");
        let source = source_seen.lock().unwrap();
        assert!(
            source[0].contains("authorization: basic c2vjcmv0"),
            "{source:?}"
        );
        assert!(
            target_seen.lock().unwrap().is_empty(),
            "cross-origin redirect must not be followed: {:?}",
            target_seen.lock().unwrap()
        );
    }

    #[tokio::test]
    async fn read_bytes_returns_base64_with_the_binary_cap() {
        use crate::term::testing::mock_app_at;
        install_rustls_provider();
        let base = crate::net::http_stub(|head| {
            if head.starts_with("GET /img.png ") {
                (
                    200,
                    String::from_utf8(vec![0, b'P', b'N', b'G', 127]).unwrap(),
                )
            } else {
                (200, "x".repeat(crate::sftp::TEXT_LIMIT as usize + 1))
            }
        })
        .await;
        let root = tempfile::tempdir().unwrap();
        let app = mock_app_at(root.path());
        app.manage(WebDavManager::default());
        app.state::<WebDavManager>().connect_test("w", &base);
        let bytes = webdav_read_bytes(app.state(), "w".into(), "/img.png".into())
            .await
            .unwrap();
        assert_eq!(bytes, BASE64_STANDARD.encode([0, b'P', b'N', b'G', 127]));
        assert_eq!(
            webdav_read_bytes(app.state(), "w".into(), "/big.bin".into()).await,
            Err("err.sftp.tooBig".into())
        );
        assert_eq!(
            webdav_read_bytes(app.state(), "w".into(), "/../secret".into()).await,
            Err("err.fs.invalidPath".into())
        );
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

    type Files = Arc<StdMutex<std::collections::BTreeMap<String, String>>>;

    /// Faults of a MOVE in `careless_server`; any other number is the status of an answer that changes nothing.
    const OLD_GONE: u16 = 500;
    const CUT: u16 = 0;
    const CUT_OLD_GONE: u16 = 1;
    const CUT_DONE: u16 = 2;

    /// A server that keeps files (path -> text, which is the ETag too) and ignores If-Match and If-None-Match, as rclone
    /// and nginx do. `refuse`: request line -> status to answer with instead. Returns its requests too.
    async fn careless_server(
        files: &[(&str, &str)],
        refuse: impl Fn(&str) -> Option<u16> + Send + Sync + 'static,
    ) -> (String, Files, Arc<StdMutex<Vec<String>>>) {
        install_rustls_provider();
        let files: Files = Arc::new(StdMutex::new(
            files
                .iter()
                .map(|(path, text)| (path.to_string(), text.to_string()))
                .collect(),
        ));
        let seen = Arc::new(StdMutex::new(Vec::new()));
        let (store, log) = (files.clone(), seen.clone());
        let base = raw_http_stub(move |request| {
            let line = request.lines().next().unwrap();
            let mut words = line.split(' ');
            let (method, path) = (words.next().unwrap(), words.next().unwrap());
            let header = |name: &str| {
                let mut fields = request.lines().filter_map(|l| l.split_once(": "));
                fields.find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, v)| v)
            };
            log.lock().unwrap().push(line.trim_end_matches(" HTTP/1.1").to_owned());
            let mut files = store.lock().unwrap();
            let refused = refuse(line);
            // rclone removes the old file before it gives the new one its name.
            if method == "MOVE"
                && let Some(OLD_GONE | CUT_OLD_GONE | CUT_DONE) = refused
            {
                let to = Url::parse(header("destination").unwrap()).unwrap().path().to_owned();
                files.remove(&to);
                if refused == Some(CUT_DONE) {
                    let text = files.remove(path).unwrap();
                    files.insert(to, text);
                }
            }
            if let Some(CUT | CUT_OLD_GONE | CUT_DONE) = refused {
                return String::new();
            }
            let (status, tag, body) = if let Some(status) = refused {
                (status, String::new(), String::new())
            } else {
                match method {
                    "HEAD" | "GET" => match files.get(path) {
                        Some(text) => (200, text.clone(), text.clone()),
                        None => (404, String::new(), String::new()),
                    },
                    "PUT" => {
                        let text = request.split_once("\r\n\r\n").unwrap().1;
                        files.insert(path.into(), text.into());
                        (201, text.into(), String::new())
                    }
                    "DELETE" => (if files.remove(path).is_some() { 204 } else { 404 }, String::new(), String::new()),
                    "MOVE" => {
                        let to = Url::parse(header("destination").unwrap()).unwrap().path().to_owned();
                        if header("overwrite") == Some("F") && files.contains_key(&to) {
                            (412, String::new(), String::new())
                        } else {
                            let text = files.remove(path).unwrap();
                            files.insert(to, text);
                            (201, String::new(), String::new())
                        }
                    }
                    _ => (207, String::new(), r#"<multistatus><response><href>/</href></response></multistatus>"#.into()),
                }
            };
            let tag = if tag.is_empty() { tag } else { format!("ETag: \"{tag}\"\r\n") };
            let length = body.len();
            let body = if method == "HEAD" { String::new() } else { body };
            format!("HTTP/1.1 {status} X\r\nServer: rclone/v1.71.2\r\n{tag}Last-Modified: Thu, 01 Jan 1970 00:16:40 GMT\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{body}")
        })
        .await;
        (base, files, seen)
    }

    /// Connects as the app does, so that the server is recognised.
    async fn connected(app: &tauri::App<tauri::test::MockRuntime>, base: &str) -> String {
        app.manage(WebDavManager::default());
        app.manage(SftpState::default());
        let port = Url::parse(base).unwrap().port();
        let req = serde_json::json!({"host": "127.0.0.1", "port": port, "protocol": "webdav", "username": ""});
        match webdav_connect(app.state(), serde_json::from_value(req).unwrap()).await {
            Ok(WebDavConnectResult::Connected { conn_id }) => conn_id,
            other => panic!("{other:?}"),
        }
    }

    async fn upload(
        app: &tauri::App<tauri::test::MockRuntime>,
        conn: Arc<WebDavConnection>,
        text: &str,
        etag: Option<&str>,
    ) -> CmdResult<()> {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("a.txt");
        std::fs::write(&local, text).unwrap();
        upload_from(app, conn, &local, etag).await
    }

    async fn upload_from(
        app: &tauri::App<tauri::test::MockRuntime>,
        conn: Arc<WebDavConnection>,
        local: &std::path::Path,
        etag: Option<&str>,
    ) -> CmdResult<()> {
        let text = std::fs::read(local).unwrap();
        upload_file(
            app.handle(),
            conn,
            local,
            "/a.txt",
            "t",
            etag,
            false,
            move |_, _, _, _| reqwest::Body::from(text.clone()),
        )
        .await
    }

    /// A MOVE that fails half-way: the upload under its temporary name may be the only copy on the server.
    #[tokio::test]
    async fn a_failed_move_never_costs_the_last_copy() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("a.txt");
        for fault in [403, OLD_GONE, CUT, CUT_OLD_GONE, CUT_DONE] {
            for again in ["finish", "changed source", "fails", "theirs"] {
                let case = format!("{fault} {again}");
                std::fs::write(&local, "new").unwrap();
                let app = crate::term::testing::mock_app_at(dir.path());
                let faults = Arc::new(StdMutex::new(vec![("MOVE ", fault)]));
                let list = faults.clone();
                let (base, files, seen) = careless_server(&[("/a.txt", "old")], move |line| {
                    let list = list.lock().unwrap();
                    list.iter().find(|(m, _)| line.starts_with(m)).map(|f| f.1)
                })
                .await;
                let id = connected(&app, &base).await;
                let conn = app.state::<WebDavManager>().get(&id).unwrap();
                let send = || upload_from(&app, conn.clone(), &local, Some("\"old\""));
                let settled = || tokio::time::sleep(std::time::Duration::from_millis(150));
                let there = || files.lock().unwrap().clone();
                let kept = || {
                    let files = there();
                    let mut names = files.keys().filter_map(|p| p.strip_prefix("/.xaxa-"));
                    let name = names.next().map(|n| format!(".xaxa-{n}"));
                    assert!(names.next().is_none(), "{case}: {files:?}");
                    name
                };
                let first = send().await;
                settled().await;
                if fault == CUT_DONE {
                    assert_eq!(first, Ok(()), "{case}");
                    assert_eq!(
                        there().into_iter().collect::<Vec<_>>(),
                        [("/a.txt".into(), "new".into())]
                    );
                    break;
                }
                let error = first.unwrap_err();
                if fault == 403 {
                    assert!(
                        error.starts_with("err.webdav.moveRefused|"),
                        "{case}: {error}"
                    );
                    assert_eq!(
                        there().into_iter().collect::<Vec<_>>(),
                        [("/a.txt".into(), "old".into())]
                    );
                    break;
                }
                let old = if fault == CUT { Some("old") } else { None };
                assert_eq!(there().get("/a.txt").map(String::as_str), old, "{case}");
                let name = kept().unwrap_or_else(|| panic!("{case}: nothing kept, {error}"));
                assert_eq!(there()[&format!("/{name}")], "new");
                let names_it = |e: &str| e.starts_with("err.webdav.moveKept|") && e.contains(&name);
                assert!(names_it(&error), "{case}: {error}");
                let left =
                    webdav_upload_left(app.state(), id.clone(), "/a.txt".into(), "t".into()).await;
                assert!(
                    left.as_ref().is_err_and(|e| names_it(e)),
                    "{case}: {left:?}"
                );

                // The next try
                faults.lock().unwrap().clear();
                let mut text = "new";
                match again {
                    "changed source" => {
                        text = "newer";
                        std::fs::write(&local, text).unwrap();
                    }
                    "fails" => {
                        for faulty in [
                            ("MOVE ", 403),
                            ("MOVE ", OLD_GONE),
                            ("HEAD ", 503),
                            ("HEAD ", CUT),
                        ] {
                            *faults.lock().unwrap() = vec![faulty];
                            let error = send().await.unwrap_err();
                            settled().await;
                            // The old file is still there after a clear refusal: nothing needs to be kept then.
                            if fault == CUT && kept().is_none() {
                                assert_eq!(there()["/a.txt"], "old", "{case} {faulty:?}");
                                assert!(!error.contains("moveKept"), "{case} {faulty:?}: {error}");
                                break;
                            }
                            assert_eq!(kept().as_ref(), Some(&name), "{case} {faulty:?}");
                            assert!(names_it(&error), "{case} {faulty:?}: {error}");
                        }
                        faults.lock().unwrap().clear();
                    }
                    "theirs" => {
                        files
                            .lock()
                            .unwrap()
                            .insert("/a.txt".into(), "theirs".into());
                        let error = send().await.unwrap_err();
                        settled().await;
                        assert!(names_it(&error), "{case}: {error}");
                        assert_eq!(there()["/a.txt"], "theirs", "{case}");
                        assert_eq!(kept().as_ref(), Some(&name), "{case}");
                        continue;
                    }
                    _ => {}
                }
                assert_eq!(send().await, Ok(()), "{case}");
                settled().await;
                assert_eq!(
                    there().into_iter().collect::<Vec<_>>(),
                    [("/a.txt".into(), text.into())],
                    "{case}"
                );
                let puts = seen
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|r| r.starts_with("PUT "))
                    .count();
                if again == "finish" {
                    assert_eq!(puts, 1, "{case}: sent again");
                }
            }
        }
    }

    #[tokio::test]
    async fn a_change_is_kept_on_a_server_that_ignores_the_conditions() {
        let dir = tempfile::tempdir().unwrap();
        let app = crate::term::testing::mock_app_at(dir.path());
        let (base, files, seen) = careless_server(&[("/a.txt", "theirs")], |_| None).await;
        let id = connected(&app, &base).await;
        let conn = app.state::<WebDavManager>().get(&id).unwrap();
        for stale in ["\"mine\"", "W/\"mine\"", ""] {
            let saved = webdav_write_text(
                app.state(),
                id.clone(),
                "/a.txt".into(),
                "new".into(),
                Some(stale.into()),
            )
            .await;
            assert_eq!(saved, Err("err.editor.conflict".into()), "{stale}");
            let sent = upload(&app, conn.clone(), "new", Some(stale)).await;
            assert_eq!(sent, Err("err.fs.exists".into()), "{stale}");
        }
        assert_eq!(files.lock().unwrap()["/a.txt"], "theirs");
        assert!(
            !seen
                .lock()
                .unwrap()
                .iter()
                .any(|r| r.starts_with("PUT ") || r.starts_with("MOVE ")),
            "{seen:?}"
        );

        // The version that was read, twice in a row with the ETag of the first save; then without a check
        let mut tag = Some("\"theirs\"".to_string());
        for text in ["one", "two"] {
            tag = webdav_write_text(app.state(), id.clone(), "/a.txt".into(), text.into(), tag)
                .await
                .unwrap();
        }
        webdav_write_text(
            app.state(),
            id.clone(),
            "/a.txt".into(),
            "forced".into(),
            None,
        )
        .await
        .unwrap();
        // A deleted file is a change too
        files.lock().unwrap().clear();
        let gone = webdav_write_text(
            app.state(),
            id.clone(),
            "/a.txt".into(),
            "x".into(),
            Some("\"forced\"".into()),
        )
        .await;
        assert_eq!(gone, Err("err.editor.conflict".into()));
        webdav_write_text(
            app.state(),
            id,
            "/a.txt".into(),
            "x".into(),
            Some("".into()),
        )
        .await
        .unwrap();
        assert_eq!(files.lock().unwrap()["/a.txt"], "x");
    }

    /// Without ETags the listed size and time tell a changed file.
    #[tokio::test]
    async fn an_upload_replaces_only_the_listed_version_without_etags() {
        install_rustls_provider();
        let size = Arc::new(StdMutex::new(4));
        let (now, puts) = (size.clone(), Arc::new(StdMutex::new(0)));
        let sent = puts.clone();
        let base = raw_http_stub(move |request| {
            let head = "Last-Modified: Thu, 01 Jan 1970 00:16:40 GMT\r\nConnection: close\r\n";
            let size = *now.lock().unwrap();
            if request.starts_with("PROPFIND ") {
                let xml = format!("<multistatus><response><href>/</href></response><response><href>/a.txt</href><propstat><prop><getcontentlength>{size}</getcontentlength><getlastmodified>Thu, 01 Jan 1970 00:16:40 GMT</getlastmodified></prop></propstat></response></multistatus>");
                return format!("HTTP/1.1 207 X\r\n{head}Content-Length: {}\r\n\r\n{xml}", xml.len());
            }
            if request.starts_with("PUT ") {
                *sent.lock().unwrap() += 1;
                return format!("HTTP/1.1 201 X\r\n{head}Content-Length: 0\r\n\r\n");
            }
            format!("HTTP/1.1 200 X\r\n{head}Content-Length: {size}\r\n\r\n")
        })
        .await;
        let dir = tempfile::tempdir().unwrap();
        let app = crate::term::testing::mock_app_at(dir.path());
        let id = connected(&app, &base).await;
        let conn = app.state::<WebDavManager>().get(&id).unwrap();
        let listing = webdav_list(app.state(), id, "/".into()).await.unwrap();
        let version = listing.etags.get("a.txt").map(String::as_str);
        upload(&app, conn.clone(), "new", version).await.unwrap();
        *size.lock().unwrap() = 5;
        assert_eq!(
            upload(&app, conn, "new", version).await,
            Err("err.fs.exists".into())
        );
        assert_eq!(*puts.lock().unwrap(), 1);
    }

    #[tokio::test]
    async fn rclone_uploads_use_a_name_of_their_own_until_they_are_complete() {
        let dir = tempfile::tempdir().unwrap();
        // (file there, ETag given, refused request, status, result, text at the end)
        let refused = "err.webdav.moveRefused|";
        for (old, etag, refuse, status, error, end) in [
            (None, Some(""), "-", 0, None, Some("new")),
            (Some("old"), Some("\"old\""), "-", 0, None, Some("new")),
            (Some("old"), None, "-", 0, None, Some("new")),
            // Appears while the upload runs
            (None, Some(""), "MOVE ", 412, Some("err.fs.exists"), None),
            (Some("old"), None, "MOVE ", 403, Some(refused), Some("old")),
            (Some("old"), None, "MOVE ", 501, Some(refused), Some("old")),
            (
                Some("old"),
                None,
                "PUT ",
                403,
                Some("err.ftp.denied|"),
                Some("old"),
            ),
        ] {
            let app = crate::term::testing::mock_app_at(dir.path());
            let there: Vec<_> = old.map(|text| ("/a.txt", text)).into_iter().collect();
            let (base, files, seen) = careless_server(&there, move |line| {
                line.starts_with(refuse).then_some(status)
            })
            .await;
            let id = connected(&app, &base).await;
            let conn = app.state::<WebDavManager>().get(&id).unwrap();
            let result = upload(&app, conn, "new", etag).await;
            match error {
                None => assert_eq!(result, Ok(())),
                Some(key) => assert!(
                    result.as_ref().is_err_and(|e| e.starts_with(key)),
                    "{refuse}{status}: {result:?}"
                ),
            }
            // The removal of the temporary file goes on behind the answer
            for _ in 0..100 {
                if !files
                    .lock()
                    .unwrap()
                    .keys()
                    .any(|path| path.contains(".xaxa-"))
                {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            let files = files.lock().unwrap().clone();
            assert_eq!(
                files.get("/a.txt").map(String::as_str),
                end,
                "{refuse}{status}"
            );
            assert_eq!(files.len(), usize::from(end.is_some()), "{files:?}");
            let seen = seen.lock().unwrap();
            assert!(
                !seen
                    .iter()
                    .any(|r| r == "PUT /a.txt" || r == "DELETE /a.txt"),
                "{seen:?}"
            );
            assert!(
                seen.iter()
                    .any(|r| r.starts_with("PUT /.xaxa-") && r.ends_with(".part")),
                "{seen:?}"
            );
        }
    }

    /// Without a usable HEAD the file's own headers tell; a server in trouble is no reason to write unchecked.
    #[tokio::test]
    async fn a_change_is_found_without_head() {
        let dir = tempfile::tempdir().unwrap();
        for (status, stale, current) in [
            (405, Err("err.editor.conflict".to_string()), true),
            (
                503,
                Err(format_status_error("HEAD", StatusCode::SERVICE_UNAVAILABLE)),
                false,
            ),
        ] {
            let app = crate::term::testing::mock_app_at(dir.path());
            let refuse = move |line: &str| line.starts_with("HEAD ").then_some(status);
            let (base, files, _) = careless_server(&[("/a.txt", "theirs")], refuse).await;
            let id = connected(&app, &base).await;
            let save = |tag: &str| {
                let (path, text) = ("/a.txt".into(), "new".into());
                webdav_write_text(app.state(), id.clone(), path, text, Some(tag.into()))
            };
            assert_eq!(save("\"mine\"").await, stale);
            assert_eq!(files.lock().unwrap()["/a.txt"], "theirs");
            assert_eq!(save("\"theirs\"").await.is_ok(), current);
        }
    }

    /// A cancelled upload is only reported where the server wrote into the target.
    #[tokio::test]
    async fn an_incomplete_file_is_noticed_only_if_the_upload_left_it() {
        let dir = tempfile::tempdir().unwrap();
        for (before, after, left) in [
            (None, Some("ne"), true),
            (Some("old file"), Some("ne"), true),
            (Some("ol"), Some("ol"), false),
            (None, None, false),
            (None, Some("new"), false),
        ] {
            let app = crate::term::testing::mock_app_at(dir.path());
            let there: Vec<_> = before.map(|text| ("/a.txt", text)).into_iter().collect();
            let put = |line: &str| line.starts_with("PUT ").then_some(500);
            let (base, files, _) = careless_server(&there, put).await;
            app.manage(WebDavManager::default());
            app.manage(SftpState::default());
            app.state::<WebDavManager>().connect_test("w", &base);
            let conn = app.state::<WebDavManager>().get("w").unwrap();
            assert!(upload(&app, conn, "new", None).await.is_err());
            files.lock().unwrap().clear();
            if let Some(text) = after {
                files.lock().unwrap().insert("/a.txt".into(), text.into());
            }
            let ask = || webdav_upload_left(app.state(), "w".into(), "/a.txt".into(), "t".into());
            assert_eq!(ask().await, Ok(left), "{before:?} {after:?}");
            assert_eq!(ask().await, Ok(false));
        }
    }

    /// Without a length only the listed size tells that the connection ended too early.
    #[tokio::test]
    async fn a_download_without_a_length_that_ends_early_is_not_saved() {
        install_rustls_provider();
        for (body, encoding, complete) in [
            ("half", "", false),
            ("complete", "", true),
            ("packed", "Content-Encoding: x\r\n", true),
        ] {
            let base = raw_http_stub(move |request| {
                if request.starts_with("PROPFIND ") {
                    let xml = "<multistatus><response><href>/a.txt</href><propstat><prop><getcontentlength>8</getcontentlength></prop></propstat></response></multistatus>";
                    return format!("HTTP/1.1 207 X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{xml}", xml.len());
                }
                format!("HTTP/1.1 200 OK\r\n{encoding}Connection: close\r\n\r\n{body}")
            })
            .await;
            let dir = tempfile::tempdir().unwrap();
            let app = crate::term::testing::mock_app_at(dir.path());
            app.manage(WebDavManager::default());
            app.manage(SftpState::default());
            app.state::<WebDavManager>().connect_test("w", &base);
            let local = dir.path().join("a.txt");
            std::fs::write(&local, "old").unwrap();
            let result = webdav_download(
                app.handle().clone(),
                app.state(),
                app.state(),
                "w".into(),
                "/a.txt".into(),
                local.to_string_lossy().into(),
                "t".into(),
            )
            .await;
            assert_eq!(result.is_ok(), complete, "{result:?}");
            assert!(complete || result.unwrap_err().starts_with("err.http.connection|"));
            assert_eq!(
                std::fs::read_to_string(&local).unwrap(),
                if complete { body } else { "old" }
            );

            // The editor would save the half over the whole file.
            let path = || ("w".to_string(), "/a.txt".to_string());
            let text = webdav_read_text(app.state(), path().0, path().1).await;
            let bytes = webdav_read_bytes(app.state(), path().0, path().1).await;
            if complete {
                assert_eq!(text, Ok((body.to_string(), None)));
                assert_eq!(bytes, Ok(BASE64_STANDARD.encode(body)));
            } else {
                for error in [text.err(), bytes.err()] {
                    assert!(
                        error
                            .as_ref()
                            .is_some_and(|e| e.starts_with("err.http.connection|")),
                        "{error:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn a_listing_that_breaks_off_is_an_error() {
        let whole = "<multistatus><response><href>/</href></response><response><href>/a</href></response></multistatus>";
        assert_eq!(parse_propfind_xml(whole, "", "/").unwrap().entries.len(), 1);
        for end in ["</multistatus>", "</response></multistatus>"] {
            let cut = whole.strip_suffix(end).unwrap();
            assert_eq!(
                parse_propfind_xml(cut, "", "/").err().as_deref(),
                Some("err.webdav.listingCut"),
                "{cut}"
            );
        }
        assert!(
            parse_propfind_xml("<multistatus/>", "", "/")
                .unwrap()
                .entries
                .is_empty()
        );
    }

    #[test]
    fn a_listing_has_only_the_folders_own_addressable_entries() {
        let xml = r#"<multistatus><response><href>/d/</href></response>
        <response><href>/d/sub/deep.txt</href></response>
        <response><href><![CDATA[/d/a%20&b.txt]]></href></response>
        <response><href>/d/locked</href><propstat><prop><lockdiscovery><activelock><locktoken><href>opaquelocktoken:1</href></locktoken></activelock></lockdiscovery></prop><status>HTTP/1.1 200 OK</status></propstat></response>
        <response><href>/d/secret</href><status>HTTP/1.1 403 Forbidden</status></response>
        <response><href>/d/%e9.txt</href></response>
        <response><href>/d/b%5cs.txt</href></response></multistatus>"#;
        let listing = parse_propfind_xml(xml, "", "/d").unwrap();
        let paths: Vec<_> = listing.entries.iter().map(|e| e.path.as_str()).collect();
        assert_eq!(paths, ["/d/a &b.txt", "/d/locked"]);
        let skipped = serde_json::to_value(&listing).unwrap()["skipped"].clone();
        assert_eq!(
            skipped,
            serde_json::json!(["secret", "\u{fffd}.txt", "b\\s.txt"])
        );
    }

    #[test]
    fn a_refused_folder_is_not_an_empty_one() {
        let xml = "<multistatus><response><href>/d/</href><status>HTTP/1.1 403 Forbidden</status></response></multistatus>";
        let error = parse_propfind_xml(xml, "", "/d").err().unwrap();
        assert!(error.starts_with("err.ftp.denied|"), "{error}");
    }

    #[tokio::test]
    async fn common_refusals_are_named() {
        let dir = tempfile::tempdir().unwrap();
        let locked = |status: &'static str| {
            format!(
                "<multistatus><response><href>/d/</href><status>HTTP/1.1 424 Failed Dependency</status></response>{status}</multistatus>"
            )
        };
        for (status, body, error) in [
            (
                424,
                locked(
                    "<response><href>/d/x</href><status>HTTP/1.1 423 Locked</status></response>",
                ),
                "err.fs.locked|",
            ),
            (
                207,
                locked(
                    "<response><href>/d/x</href><status>HTTP/1.1 423 Locked</status></response>",
                ),
                "err.fs.locked|",
            ),
            (424, locked(""), "err.webdav.memberFailed|"),
            (424, String::new(), "err.webdav.memberFailed|"),
        ] {
            install_rustls_provider();
            let app = crate::term::testing::mock_app_at(dir.path());
            app.manage(WebDavManager::default());
            let base = crate::net::http_stub(move |_| (status, body.clone())).await;
            app.state::<WebDavManager>().connect_test("w", &base);
            let result = webdav_delete(app.state(), "w".into(), "/d".into(), true).await;
            assert!(
                result.as_ref().is_err_and(|e| e.starts_with(error)),
                "{status}: {result:?}"
            );
        }
        let app = crate::term::testing::mock_app_at(dir.path());
        app.manage(WebDavManager::default());
        let base = crate::net::http_stub(|_| (405, String::new())).await;
        app.state::<WebDavManager>().connect_test("w", &base);
        assert_eq!(
            webdav_mkdir(app.state(), "w".into(), "/d".into()).await,
            Err("err.fs.exists".into())
        );

        let connect = async |reply: &'static str| {
            let base = raw_http_stub(move |_| reply.into()).await;
            let port = Url::parse(&base).unwrap().port();
            let req = serde_json::json!({"host": "127.0.0.1", "port": port, "protocol": "webdav", "username": "u", "secret": "p"});
            webdav_connect(app.state(), serde_json::from_value(req).unwrap()).await
        };
        let moved = connect("HTTP/1.1 301 X\r\nLocation: https://127.0.0.1:9/dav/?token=1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
        assert_eq!(
            moved,
            Err(crate::err!(
                "err.webdav.redirect",
                url = "https://127.0.0.1:9/dav/"
            ))
        );
        let page =
            connect("HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\n<html>")
                .await;
        assert_eq!(page, Err("err.webdav.notWebdav".into()));
    }

    #[test]
    fn a_realm_that_names_basic_is_no_basic_sign_in() {
        for (value, basic) in [
            (r#"Digest realm="my basic nas", nonce="1""#, false),
            (r#"Digest realm="nas, basic access", nonce="1""#, false),
            (r#"Digest realm="x", nonce="1", Basic realm="digest""#, true),
            ("Basic", true),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(
                reqwest::header::WWW_AUTHENTICATE,
                HeaderValue::from_str(value).unwrap(),
            );
            assert_eq!(offers_basic(&headers), basic, "{value}");
        }
    }
}
