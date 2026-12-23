//! S3 / S3-compatible object storage backend (AWS S3, Cloudflare R2, MinIO, Backblaze B2, DO Spaces, Hetzner).
//! Uses pure-Rust AWS Signature Version 4 (`AWS4-HMAC-SHA256`) over `reqwest` + `rustls`.
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use futures_util::StreamExt;
use hmac::{Hmac, KeyInit, Mac};
use quick_xml::Reader;
use quick_xml::events::Event;
use reqwest::header::{AUTHORIZATION, CONTENT_LENGTH, HOST, HeaderMap, HeaderName, HeaderValue};
use reqwest::{Body, Client, Method, StatusCode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, State};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use url::Url;
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crate::net::CONNECT_TIMEOUT;
use crate::ops::Op;
use crate::profiles::Protocol;
use crate::secrets;
use crate::sftp::{
    Limiter, RUN, SftpState, TEXT_LIMIT, emit_progress, require_absolute, run_cancellable,
};
use crate::types::{CmdResult, EntryKind, FileEntry, civil, days_from_civil, sort_entries};

type HmacSha256 = Hmac<Sha256>;

const TRANSFER_CHUNK: usize = 256 * 1024;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
const MAX_LIST_PAGES: usize = 100;
const UNSIGNED_PAYLOAD: &str = "UNSIGNED-PAYLOAD";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3ConnectRequest {
    pub endpoint: String,
    pub region: String,
    pub access_key: String,
    pub credentials_profile: Option<String>,
    #[serde(default)]
    pub bucket: Option<String>,
    #[serde(default)]
    pub path_style: bool,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub secret: Option<String>,
    #[serde(default)]
    pub save_secret: bool,
}

impl Drop for S3ConnectRequest {
    fn drop(&mut self) {
        self.secret.zeroize();
    }
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum S3ConnectResult {
    #[serde(rename_all = "camelCase")]
    Connected {
        conn_id: String,
    },
    NeedSecret,
    AuthFailed {
        message: String,
    },
}

#[derive(Clone)]
struct S3ConfigInternal {
    endpoint: Url,
    region: String,
    access_key: String,
    secret_key: Zeroizing<String>,
    session_token: Option<Zeroizing<String>>,
    bucket: Option<String>,
    path_style: bool,
}

struct S3Connection {
    client: Client,
    cfg: S3ConfigInternal,
    /// Regions of buckets that are not in the connection's own region, learned from their replies.
    regions: StdMutex<HashMap<String, String>>,
    uploads: Arc<UploadLog>,
}

#[derive(Default)]
pub struct S3Manager {
    sessions: StdMutex<HashMap<String, Arc<S3Connection>>>,
    uploads: Arc<UploadLog>,
}

/// A started multipart upload. Its parts take (paid) space in the bucket, unlisted, until it is completed or aborted.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
struct StartedUpload {
    endpoint: String,
    bucket: String,
    key: String,
    id: String,
}

/// Multipart uploads not finished yet, kept in `<app_cache_dir>/s3-uploads.json`: one that the app could not abort
/// (it quit, or the network was gone) is aborted by the next connection to its endpoint.
#[derive(Default)]
struct UploadLog {
    file: StdMutex<Option<PathBuf>>,
    /// All of them, and the ids of those running now
    uploads: StdMutex<(Vec<StartedUpload>, HashSet<String>)>,
}

impl UploadLog {
    fn open(&self, path: PathBuf) {
        let mut file = self.file.lock().unwrap();
        if file.is_some() {
            return;
        }
        if let Ok(bytes) = std::fs::read(&path)
            && let Ok(list) = serde_json::from_slice::<Vec<StartedUpload>>(&bytes)
        {
            self.uploads.lock().unwrap().0.extend(list);
        }
        *file = Some(path);
    }

    fn save(&self) {
        let file = self.file.lock().unwrap();
        let Some(path) = file.as_ref() else {
            return;
        };
        let list = self.uploads.lock().unwrap().0.clone();
        if list.is_empty() {
            let _ = std::fs::remove_file(path);
        } else if let Ok(json) = serde_json::to_vec(&list) {
            if let Some(dir) = path.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            let _ = std::fs::write(path, json);
        }
    }

    fn started(&self, upload: &StartedUpload) {
        {
            let mut uploads = self.uploads.lock().unwrap();
            uploads.0.push(upload.clone());
            uploads.1.insert(upload.id.clone());
        }
        self.save();
    }

    /// `gone`: completed or aborted; otherwise it stays for a later connection.
    fn ended(&self, upload: &StartedUpload, gone: bool) {
        {
            let mut uploads = self.uploads.lock().unwrap();
            uploads.1.remove(&upload.id);
            if gone {
                uploads.0.retain(|u| u != upload);
            }
        }
        if gone {
            self.save();
        }
    }

    fn abandoned(&self, endpoint: &str) -> Vec<StartedUpload> {
        let uploads = self.uploads.lock().unwrap();
        let left = |u: &&StartedUpload| u.endpoint == endpoint && !uploads.1.contains(&u.id);
        uploads.0.iter().filter(left).cloned().collect()
    }
}

impl S3Manager {
    pub fn drop_all<R: tauri::Runtime>(app: &AppHandle<R>) {
        if let Some(mgr) = app.try_state::<S3Manager>() {
            mgr.sessions.lock().unwrap().clear();
        }
    }

    fn get(&self, conn_id: &str) -> CmdResult<Arc<S3Connection>> {
        self.sessions
            .lock()
            .unwrap()
            .get(conn_id)
            .cloned()
            .ok_or_else(|| "err.s3.notFound".into())
    }

    pub(crate) fn has(&self, conn_id: &str) -> bool {
        self.get(conn_id).is_ok()
    }
}

/// Test helper: ETag of an object (multipart uploads end in `-<parts>`).
#[cfg(all(test, not(target_os = "macos")))]
pub(crate) async fn test_object_etag(
    state: &S3Manager,
    conn_id: &str,
    path: &str,
) -> CmdResult<String> {
    let conn = state.get(conn_id)?;
    let (bucket, key) = require_bucket_path(path)?;
    let head = conn
        .send_bytes(Method::HEAD, Some(&bucket), &key, &[], &[], vec![])
        .await?;
    if !head.status().is_success() {
        return Err(format_http_error(head.status(), ""));
    }
    head.headers()
        .get(reqwest::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned)
        .ok_or_else(|| "err.s3.noEtag".into())
}

/// Test helper: a signed request that the commands have no use for; its status, reply headers and body.
#[cfg(all(test, not(target_os = "macos")))]
pub(crate) async fn test_request(
    state: &S3Manager,
    conn_id: &str,
    method: Method,
    path: &str,
    query: &[(&str, &str)],
    headers: &[(&str, &str)],
) -> (u16, HeaderMap, String) {
    let conn = state.get(conn_id).unwrap();
    let (bucket, key) = path[1..].split_once('/').unwrap();
    let reply = conn
        .send_bytes(method, Some(bucket), key, query, headers, vec![])
        .await
        .unwrap();
    let (status, headers) = (reply.status().as_u16(), reply.headers().clone());
    (status, headers, reply.text().await.unwrap())
}

pub(crate) fn install_rustls_provider() {
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
}

// ---------- AWS Signature Version 4 ----------

pub(crate) fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        use std::fmt::Write;
        let _ = write!(out, "{b:02x}");
    }
    out
}

pub(crate) fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex_lower(&hasher.finalize())
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC accepts any key size");
    mac.update(data);
    let bytes = mac.finalize().into_bytes();
    let mut out = [0u8; 32];
    out.copy_from_slice(&bytes);
    out
}

/// RFC 3986 URI encoding required by AWS Signature Version 4.
/// When `encode_slash` is false, `/` is preserved (for canonical URI paths).
pub(crate) fn aws_uri_encode(input: &str, encode_slash: bool) -> String {
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        let unreserved = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
        if unreserved || (!encode_slash && b == b'/') {
            out.push(b as char);
        } else {
            use std::fmt::Write;
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

/// Converts Unix timestamp (seconds) to `(YYYYMMDDTHHMMSSZ, YYYYMMDD)` in UTC.
pub(crate) fn unix_secs_to_amz_date(secs: u64) -> (String, String) {
    let [y, m, d, hour, min, sec] = civil(secs as i64);
    let date_stamp = format!("{y:04}{m:02}{d:02}");
    let amz_date = format!("{date_stamp}T{hour:02}{min:02}{sec:02}Z");
    (amz_date, date_stamp)
}

/// Parses ISO-8601 UTC timestamps returned by S3 (`2023-11-14T22:13:20.000Z` or `2023-11-14T22:13:20Z`).
pub(crate) fn parse_iso8601_mtime(s: &str) -> Option<i64> {
    let s = s.trim();
    if s.len() < 19 || !s.as_bytes()[..19].iter().all(u8::is_ascii) {
        return None;
    }
    let b = s.as_bytes();
    if b[4] != b'-'
        || b[7] != b'-'
        || (b[10] != b'T' && b[10] != b't')
        || b[13] != b':'
        || b[16] != b':'
    {
        return None;
    }
    let year: u16 = s[0..4].parse().ok()?;
    let month: u32 = s[5..7].parse().ok()?;
    let day: u32 = s[8..10].parse().ok()?;
    let hour: u32 = s[11..13].parse().ok()?;
    let min: u32 = s[14..16].parse().ok()?;
    let sec: u32 = s[17..19].parse().ok()?;
    if year == 0
        || !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || min > 59
        || sec > 60
    {
        return None;
    }
    let days = days_from_civil(i64::from(year), month, day);
    days.checked_mul(86_400)?
        .checked_add(i64::from(hour) * 3600 + i64::from(min) * 60 + i64::from(sec))
}

#[derive(Debug)]
struct SigV4Output {
    authorization: String,
    amz_date: String,
    payload_hash: String,
}

struct SigV4Request<'a> {
    method: &'a str,
    canonical_uri: &'a str,
    query_params: &'a [(&'a str, &'a str)],
    host_header: &'a str,
    extra_headers: &'a [(&'a str, &'a str)],
    payload_hash: &'a str,
    access_key: &'a str,
    secret_key: &'a str,
    region: &'a str,
    amz_date: &'a str,
    date_stamp: &'a str,
}

/// Computes AWS Signature Version 4 headers for an S3 request.
fn sign_v4(req: &SigV4Request<'_>) -> SigV4Output {
    let mut encoded_query: Vec<(String, String)> = req
        .query_params
        .iter()
        .map(|(k, v)| (aws_uri_encode(k, true), aws_uri_encode(v, true)))
        .collect();
    encoded_query.sort();
    let canonical_query = encoded_query
        .iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&");

    let mut headers: Vec<(String, String)> = vec![
        ("host".to_string(), req.host_header.trim().to_string()),
        (
            "x-amz-content-sha256".to_string(),
            req.payload_hash.to_string(),
        ),
        ("x-amz-date".to_string(), req.amz_date.to_string()),
    ];
    for (k, v) in req.extra_headers {
        // Signed with runs of spaces collapsed, as the server does (kept metadata may hold any text)
        let value = v.split_whitespace().collect::<Vec<_>>().join(" ");
        headers.push((k.to_ascii_lowercase(), value));
    }
    headers.sort_by(|a, b| a.0.cmp(&b.0));

    let mut canonical_headers = String::new();
    let mut signed_headers_list = Vec::with_capacity(headers.len());
    for (k, v) in &headers {
        canonical_headers.push_str(k);
        canonical_headers.push(':');
        canonical_headers.push_str(v);
        canonical_headers.push('\n');
        signed_headers_list.push(k.as_str());
    }
    let signed_headers = signed_headers_list.join(";");

    let canonical_request = format!(
        "{}\n{}\n{canonical_query}\n{canonical_headers}\n{signed_headers}\n{}",
        req.method, req.canonical_uri, req.payload_hash
    );
    let canonical_request_hash = sha256_hex(canonical_request.as_bytes());
    let scope = format!("{}/{}/s3/aws4_request", req.date_stamp, req.region);
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{}\n{scope}\n{canonical_request_hash}",
        req.amz_date
    );

    let mut k_secret = Vec::with_capacity(4 + req.secret_key.len());
    k_secret.extend_from_slice(b"AWS4");
    k_secret.extend_from_slice(req.secret_key.as_bytes());
    let k_date = hmac_sha256(&k_secret, req.date_stamp.as_bytes());
    k_secret.zeroize();
    let k_region = hmac_sha256(&k_date, req.region.as_bytes());
    let k_service = hmac_sha256(&k_region, b"s3");
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let signature = hex_lower(&hmac_sha256(&k_signing, string_to_sign.as_bytes()));

    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
        req.access_key
    );

    SigV4Output {
        authorization,
        amz_date: req.amz_date.to_string(),
        payload_hash: req.payload_hash.to_string(),
    }
}

// ---------- Endpoint / URL / Path helpers ----------

fn use_path_style(cfg: &S3ConfigInternal, bucket: &str) -> bool {
    if cfg.path_style {
        return true;
    }
    let Some(host) = cfg.endpoint.host_str() else {
        return true;
    };
    host.eq_ignore_ascii_case("localhost")
        // An IPv6 host keeps its brackets in a URL
        || host.trim_matches(['[', ']']).parse::<std::net::IpAddr>().is_ok()
        || (cfg.endpoint.scheme() == "https" && bucket.contains('.'))
}

fn build_request_target(
    cfg: &S3ConfigInternal,
    bucket: Option<&str>,
    key: &str,
    query: &[(&str, &str)],
) -> CmdResult<(Url, String, String)> {
    // A dot segment would be collapsed by URL parsing while the signature keeps the raw key.
    if key.split('/').any(|seg| seg == "." || seg == "..") {
        return Err("err.fs.invalidPath".into());
    }
    let base = &cfg.endpoint;
    let base_host = base.host_str().ok_or("err.profile.host")?;
    let port_suffix = base.port().map(|p| format!(":{p}")).unwrap_or_default();
    let base_path = base.path().trim_end_matches('/');

    let (host_header, raw_path) = match bucket {
        None => {
            let path = if base_path.is_empty() {
                "/".to_string()
            } else {
                format!("{base_path}/")
            };
            (format!("{base_host}{port_suffix}"), path)
        }
        Some(b) => {
            // A key can start with `/` (a path with `//` after the bucket): it is part of the S3 key.
            if use_path_style(cfg, b) {
                let path = if key.is_empty() {
                    format!("{base_path}/{b}")
                } else {
                    format!("{base_path}/{b}/{key}")
                };
                (format!("{base_host}{port_suffix}"), path)
            } else {
                let host = format!("{b}.{base_host}{port_suffix}");
                let path = if key.is_empty() {
                    if base_path.is_empty() {
                        "/".to_string()
                    } else {
                        format!("{base_path}/")
                    }
                } else {
                    format!("{base_path}/{key}")
                };
                (host, path)
            }
        }
    };

    let canonical_uri = aws_uri_encode(&raw_path, false);
    let mut url_str = format!("{}://{}{}", base.scheme(), host_header, canonical_uri);
    if !query.is_empty() {
        let mut encoded: Vec<(String, String)> = query
            .iter()
            .map(|(k, v)| (aws_uri_encode(k, true), aws_uri_encode(v, true)))
            .collect();
        encoded.sort();
        url_str.push('?');
        url_str.push_str(
            &encoded
                .iter()
                .map(|(k, v)| format!("{k}={v}"))
                .collect::<Vec<_>>()
                .join("&"),
        );
    }
    let url = Url::parse(&url_str).map_err(|e| format!("Invalid S3 URL: {e}"))?;
    Ok((url, host_header, canonical_uri))
}

/// A virtual path without surrounding slashes; control characters and `.`/`..` segments are refused.
/// Spaces are kept: they can be part of real object names (`report.txt `).
pub(crate) fn clean_virtual_path(path: &str) -> CmdResult<&str> {
    if path.chars().any(char::is_control) {
        return Err("err.fs.invalidPath".into());
    }
    let trimmed = path.trim_matches('/');
    if trimmed.split('/').any(|seg| matches!(seg, "." | "..")) {
        return Err("err.fs.invalidPath".into());
    }
    Ok(trimmed)
}

/// Splits a virtual S3 path like `"/"`, `"/my-bucket"`, `"/my-bucket/dir/file.txt"`
/// into `(Option<bucket>, key)`.
pub(crate) fn split_s3_path(path: &str) -> CmdResult<(Option<String>, String)> {
    let trimmed = clean_virtual_path(path)?;
    if trimmed.is_empty() {
        return Ok((None, String::new()));
    }
    match trimmed.split_once('/') {
        Some((bucket, key)) => Ok((Some(bucket.to_string()), key.to_string())),
        None => Ok((Some(trimmed.to_string()), String::new())),
    }
}

fn require_bucket_path(path: &str) -> CmdResult<(String, String)> {
    match split_s3_path(path)? {
        (Some(bucket), key) => Ok((bucket, key)),
        (None, _) => Err("err.fs.invalidPath".into()),
    }
}

fn normalize_endpoint(raw: &str) -> String {
    raw.trim().trim_end_matches('/').to_ascii_lowercase()
}

#[derive(Default)]
struct AwsCredentials {
    access: String,
    secret: String,
    token: String,
}

impl Drop for AwsCredentials {
    fn drop(&mut self) {
        self.access.zeroize();
        self.secret.zeroize();
        self.token.zeroize();
    }
}

fn parse_credentials(text: &str, name: &str) -> CmdResult<AwsCredentials> {
    let mut result = AwsCredentials::default();
    let mut selected = false;
    for line in text.lines().map(str::trim) {
        if line.starts_with('[') {
            if selected {
                break;
            }
            selected = line
                .strip_prefix('[')
                .and_then(|s| s.strip_suffix(']'))
                .map(str::trim)
                == Some(name);
        } else if selected && let Some((key, value)) = line.split_once('=') {
            let slot = match key.trim() {
                "aws_access_key_id" => &mut result.access,
                "aws_secret_access_key" => &mut result.secret,
                "aws_session_token" => &mut result.token,
                _ => continue,
            };
            if !slot.is_empty() || value.trim().chars().any(char::is_control) {
                return Err("err.s3.credentials".into());
            }
            slot.push_str(value.trim());
        }
    }
    if result.access.is_empty() || result.secret.is_empty() {
        return Err("err.s3.credentials".into());
    }
    Ok(result)
}

async fn stored_s3_secret(
    profile_id: &Option<String>,
    endpoint: &str,
    access_key: &str,
) -> Option<Zeroizing<String>> {
    let id = profile_id.clone()?;
    let endpoint_norm = normalize_endpoint(endpoint);
    let access_key = access_key.to_string();
    tokio::task::spawn_blocking(move || {
        let p = crate::profiles::get(&id)?;
        if p.protocol != Protocol::S3 || p.username != access_key {
            return Ok(None);
        }
        let endpoint_matches =
            p.s3.as_ref()
                .is_some_and(|cfg| normalize_endpoint(&cfg.endpoint) == endpoint_norm);
        if !endpoint_matches {
            return Ok(None);
        }
        secrets::get(&id)
    })
    .await
    .ok()
    .and_then(Result::ok)
    .flatten()
}

// ---------- XML Parsing ----------

pub(crate) fn push_xml_ref(out: &mut String, e: &quick_xml::events::BytesRef<'_>) {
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

fn extract_s3_error_message(body: &str) -> Option<String> {
    let mut reader = Reader::from_str(body);
    let mut in_message = false;
    let mut in_code = false;
    let mut message = String::new();
    let mut code = String::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let name = e.local_name();
                if name.as_ref() == "Message" {
                    in_message = true;
                } else if name.as_ref() == "Code" {
                    in_code = true;
                }
            }
            // A batch reply can hold hundreds of errors: the first one is the message.
            Ok(Event::End(e)) if e.local_name().as_ref() == "Error" => break,
            Ok(Event::End(_)) => {
                in_message = false;
                in_code = false;
            }
            Ok(Event::Text(e)) => {
                let text = e.xml10_content();
                if in_message {
                    message.push_str(&text);
                } else if in_code {
                    code.push_str(&text);
                }
            }
            Ok(Event::GeneralRef(e)) => {
                if in_message {
                    push_xml_ref(&mut message, &e);
                } else if in_code {
                    push_xml_ref(&mut code, &e);
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    match (!code.is_empty(), !message.is_empty()) {
        (true, true) => Some(format!("{code}: {message}")),
        (false, true) => Some(message),
        (true, false) => Some(code),
        (false, false) => None,
    }
}

/// A 200 reply whose XML is not the expected document (a proxy login page, an embedded `<Error>`) is not an
/// empty listing: return the server's error message when there is one, otherwise a parse error.
fn s3_xml_root_error(xml: &str, what: &str, expected: &str) -> String {
    extract_s3_error_message(xml)
        .unwrap_or_else(|| format!("Failed to parse {what} XML: expected <{expected}>"))
}

pub(crate) fn parse_list_buckets_xml(xml: &str) -> CmdResult<Vec<FileEntry>> {
    let mut reader = Reader::from_str(xml);
    let mut entries = Vec::new();
    let mut in_bucket = false;
    let mut root_ok = false;
    let mut field = String::new();
    let mut cur_name = String::new();
    let mut cur_date = String::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let local = e.local_name();
                if !root_ok {
                    if local.as_ref() != "ListAllMyBucketsResult" {
                        return Err(s3_xml_root_error(
                            xml,
                            "S3 bucket list",
                            "ListAllMyBucketsResult",
                        ));
                    }
                    root_ok = true;
                }
                let local = local.as_ref();
                if local == "Bucket" {
                    in_bucket = true;
                    cur_name.clear();
                    cur_date.clear();
                } else if in_bucket {
                    field = local.to_string();
                }
            }
            Ok(Event::End(e)) => {
                let local = e.local_name();
                if local.as_ref() == "Bucket" {
                    in_bucket = false;
                    if !cur_name.is_empty() {
                        entries.push(FileEntry {
                            path: format!("/{cur_name}"),
                            name: cur_name.clone(),
                            kind: EntryKind::Dir,
                            size: 0,
                            mtime: parse_iso8601_mtime(&cur_date),
                            perms: None,
                            uid: None,
                            gid: None,
                            target: None,
                        });
                    }
                } else if in_bucket {
                    field.clear();
                }
            }
            Ok(Event::Text(e)) if in_bucket => {
                let text = e.xml10_content();
                match field.as_str() {
                    "Name" => cur_name.push_str(&text),
                    "CreationDate" => cur_date.push_str(&text),
                    _ => {}
                }
            }
            Ok(Event::GeneralRef(e)) if in_bucket => match field.as_str() {
                "Name" => push_xml_ref(&mut cur_name, &e),
                "CreationDate" => push_xml_ref(&mut cur_date, &e),
                _ => {}
            },
            Ok(Event::Empty(e)) if !root_ok => {
                if e.local_name().as_ref() != "ListAllMyBucketsResult" {
                    return Err(s3_xml_root_error(
                        xml,
                        "S3 bucket list",
                        "ListAllMyBucketsResult",
                    ));
                }
                root_ok = true;
            }
            Ok(Event::Eof) => {
                if !root_ok {
                    return Err(s3_xml_root_error(
                        xml,
                        "S3 bucket list",
                        "ListAllMyBucketsResult",
                    ));
                }
                break;
            }
            Err(e) => return Err(format!("Failed to parse S3 bucket list XML: {e}")),
            _ => {}
        }
    }
    sort_entries(&mut entries);
    Ok(entries)
}

#[derive(Debug)]
pub(crate) struct ListedObject {
    pub key: String,
    pub size: u64,
    pub etag: String,
    pub class: String,
}

#[derive(Debug, Default)]
pub(crate) struct ListObjectsPage {
    pub entries: Vec<FileEntry>,
    pub objects: Vec<ListedObject>,
    pub next_continuation_token: Option<String>,
    pub is_truncated: bool,
}

pub(crate) fn parse_list_objects_v2_xml(
    xml: &str,
    bucket: &str,
    prefix: &str,
) -> CmdResult<ListObjectsPage> {
    let mut reader = Reader::from_str(xml);
    let mut page = ListObjectsPage::default();

    let mut in_contents = false;
    let mut in_common_prefixes = false;
    let mut root_ok = false;
    let mut field = String::new();

    let mut cur_key = String::new();
    let mut cur_size = String::new();
    let mut cur_etag = String::new();
    let mut cur_class = String::new();
    let mut cur_mtime = String::new();
    let mut cur_prefix = String::new();
    let mut cur_truncated = String::new();
    let mut cur_token = String::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let local = e.local_name();
                if !root_ok {
                    if local.as_ref() != "ListBucketResult" {
                        return Err(s3_xml_root_error(
                            xml,
                            "S3 ListObjectsV2",
                            "ListBucketResult",
                        ));
                    }
                    root_ok = true;
                }
                match local.as_ref() {
                    "Contents" => {
                        in_contents = true;
                        cur_key.clear();
                        cur_size.clear();
                        cur_etag.clear();
                        cur_class.clear();
                        cur_mtime.clear();
                    }
                    "CommonPrefixes" => {
                        in_common_prefixes = true;
                        cur_prefix.clear();
                    }
                    other => {
                        field = other.to_string();
                    }
                }
            }
            Ok(Event::End(e)) => {
                let local = e.local_name();
                match local.as_ref() {
                    "Contents" => {
                        in_contents = false;
                        if !cur_key.is_empty() {
                            let size = cur_size.trim().parse().unwrap_or(0);
                            page.objects.push(ListedObject {
                                key: cur_key.clone(),
                                size,
                                etag: cur_etag.trim().to_string(),
                                class: cur_class.trim().to_string(),
                            });
                            // Skip directory placeholder objects
                            if cur_key != prefix && !cur_key.ends_with('/') {
                                let name =
                                    cur_key.strip_prefix(prefix).unwrap_or(&cur_key).to_string();
                                if !name.is_empty() {
                                    page.entries.push(FileEntry {
                                        path: format!("/{bucket}/{cur_key}"),
                                        name,
                                        kind: EntryKind::File,
                                        size,
                                        mtime: parse_iso8601_mtime(&cur_mtime),
                                        perms: None,
                                        uid: None,
                                        gid: None,
                                        target: None,
                                    });
                                }
                            }
                        }
                    }
                    "CommonPrefixes" => {
                        in_common_prefixes = false;
                        let trimmed = cur_prefix.strip_suffix('/').unwrap_or(&cur_prefix);
                        let name = trimmed.strip_prefix(prefix).unwrap_or(trimmed).to_string();
                        // An empty segment (`a//`) has no virtual path of its own and would alias the parent.
                        if !name.is_empty() && !name.contains('/') {
                            page.entries.push(FileEntry {
                                path: format!("/{bucket}/{trimmed}"),
                                name,
                                kind: EntryKind::Dir,
                                size: 0,
                                mtime: None,
                                perms: None,
                                uid: None,
                                gid: None,
                                target: None,
                            });
                        }
                    }
                    _ => {
                        field.clear();
                    }
                }
            }
            Ok(Event::Text(e)) => {
                let text = e.xml10_content();
                if in_contents {
                    match field.as_str() {
                        "Key" => cur_key.push_str(&text),
                        "Size" => cur_size.push_str(&text),
                        "ETag" => cur_etag.push_str(&text),
                        "StorageClass" => cur_class.push_str(&text),
                        "LastModified" => cur_mtime.push_str(&text),
                        _ => {}
                    }
                } else if in_common_prefixes {
                    if field == "Prefix" {
                        cur_prefix.push_str(&text);
                    }
                } else {
                    match field.as_str() {
                        "IsTruncated" => cur_truncated.push_str(&text),
                        "NextContinuationToken" => cur_token.push_str(&text),
                        _ => {}
                    }
                }
            }
            Ok(Event::GeneralRef(e)) => {
                if in_contents {
                    match field.as_str() {
                        "Key" => push_xml_ref(&mut cur_key, &e),
                        "Size" => push_xml_ref(&mut cur_size, &e),
                        "ETag" => push_xml_ref(&mut cur_etag, &e),
                        "LastModified" => push_xml_ref(&mut cur_mtime, &e),
                        _ => {}
                    }
                } else if in_common_prefixes && field == "Prefix" {
                    push_xml_ref(&mut cur_prefix, &e);
                } else if !in_common_prefixes && field == "NextContinuationToken" {
                    push_xml_ref(&mut cur_token, &e);
                }
            }
            Ok(Event::Empty(e)) if !root_ok => {
                if e.local_name().as_ref() != "ListBucketResult" {
                    return Err(s3_xml_root_error(
                        xml,
                        "S3 ListObjectsV2",
                        "ListBucketResult",
                    ));
                }
                root_ok = true;
            }
            Ok(Event::Eof) => {
                if !root_ok {
                    return Err(s3_xml_root_error(
                        xml,
                        "S3 ListObjectsV2",
                        "ListBucketResult",
                    ));
                }
                break;
            }
            Err(e) => return Err(format!("Failed to parse S3 ListObjectsV2 XML: {e}")),
            _ => {}
        }
    }

    page.is_truncated = cur_truncated.trim().eq_ignore_ascii_case("true");
    if !cur_token.is_empty() {
        page.next_continuation_token = Some(cur_token);
    }
    Ok(page)
}

/// Parts of a file: a dropped connection costs at most one, and a medium-sized file uses several connections too.
const FILE_PART: u64 = 16 * 1024 * 1024;
/// Parts of a server-side copy: no bytes pass here, so fewer requests are better.
const COPY_PART: u64 = 64 * 1024 * 1024;

/// Parts of one upload sent at the same time: one slow or lost part does not hold up the others.
const PARALLEL_PARTS: usize = 4;

/// Server-side copies of a folder rename (or single deletes) running at the same time.
const PARALLEL_COPIES: usize = 8;
/// Requests of a folder delete, 1000 objects each, running at the same time.
const PARALLEL_DELETES: usize = 3;
/// How long a cancelled folder rename waits for the copies the server is making.
const CANCEL_WAIT: Duration = Duration::from_secs(30);

/// Whether XML 1.0 has a way to write this character.
fn in_xml10(c: char) -> bool {
    !c.is_control() && !matches!(c, '\u{fffe}' | '\u{ffff}')
        || matches!(c, '\t' | '\n' | '\r' | '\u{7f}'..='\u{9f}')
}

/// Waits before a part (or a single PUT) is sent again after a dropped connection or a 429/5xx reply.
pub(crate) fn upload_retries() -> [Duration; 5] {
    #[cfg(test)]
    if !REAL_TIMEOUTS.load(std::sync::atomic::Ordering::Acquire) {
        return [Duration::from_millis(20); 5];
    }
    [1, 2, 5, 10, 20].map(Duration::from_secs)
}

struct UploadFile<'a, R: tauri::Runtime> {
    path: &'a Path,
    /// Size and time when the upload started: every part opens the file again and must find the same one.
    size: u64,
    modified: Option<SystemTime>,
    app: &'a AppHandle<R>,
    id: &'a str,
    name: &'a str,
    sent: Arc<Sent>,
}

impl<R: tauri::Runtime> UploadFile<'_, R> {
    async fn open(&self) -> CmdResult<tokio::fs::File> {
        let (file, meta) = open_upload_file(self.path).await?;
        if (meta.len(), meta.modified().ok()) != (self.size, self.modified) {
            return Err("err.fs.sourceChanged".into());
        }
        Ok(file)
    }
}

enum PartSource<'a, R: tauri::Runtime> {
    File {
        upload: UploadFile<'a, R>,
        metadata: &'a [(&'a str, &'a str)],
    },
    Copy {
        source: &'a str,
        etag: &'a str,
        /// The source's metadata: the parts do not bring it along.
        metadata: &'a [(&'a str, &'a str)],
    },
}

/// The ETag S3 gives an object assembled from parts with these ETags; None if they are not plain MD5 sums.
fn multipart_etag(tags: &[String]) -> Option<String> {
    use md5::Digest as _;
    let mut sums = md5::Md5::new();
    for tag in tags {
        let hex = tag.trim_matches('"');
        if hex.len() != 32 || !hex.is_ascii() {
            return None;
        }
        for i in (0..32).step_by(2) {
            sums.update([u8::from_str_radix(&hex[i..i + 2], 16).ok()?]);
        }
    }
    let hex: String = sums.finalize().iter().map(|b| format!("{b:02x}")).collect();
    Some(format!("{hex}-{}", tags.len()))
}

struct PendingUpload {
    conn: Arc<S3Connection>,
    upload: StartedUpload,
    completed: bool,
}

impl Drop for PendingUpload {
    fn drop(&mut self) {
        if self.completed {
            self.conn.uploads.ended(&self.upload, true);
            return;
        }
        let (conn, upload) = (self.conn.clone(), self.upload.clone());
        // A cancel drops the transfer future; the cleanup request completes independently of it.
        tokio::spawn(async move {
            let gone = conn.abort_upload(&upload).await;
            conn.uploads.ended(&upload, gone);
        });
    }
}

fn result_field(xml: &str, field: &str) -> CmdResult<String> {
    let mut reader = Reader::from_str(xml);
    let mut value = String::new();
    let mut inside = false;
    let mut depth = 0usize;
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                if inside {
                    break;
                }
                if depth == 1 && e.local_name().as_ref() == field {
                    if !value.is_empty() {
                        break;
                    }
                    inside = true;
                }
                depth += 1;
            }
            Ok(Event::Empty(e)) if inside || (depth == 1 && e.local_name().as_ref() == field) => {
                break;
            }
            Ok(Event::Text(e)) if inside => value.push_str(&e.xml10_content()),
            Ok(Event::GeneralRef(e)) if inside => push_xml_ref(&mut value, &e),
            Ok(Event::End(_)) => {
                if inside && value.trim().is_empty() {
                    break;
                }
                inside = false;
                depth = depth.saturating_sub(1);
            }
            Ok(Event::Eof) if depth == 0 && !value.is_empty() => return Ok(value),
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    Err("err.fs.invalidPath".into())
}

async fn s3_xml(resp: reqwest::Response, root: &str) -> CmdResult<String> {
    let status = resp.status();
    let xml = read_capped_text(resp, "S3").await?;
    check_s3_result(status, &xml, root)?;
    Ok(xml)
}

// ---------- Signed HTTP execution ----------

/// The host of `region` for an AWS endpoint; other providers have one host for every region.
fn aws_region_host(host: &str, from: &str, to: &str) -> Option<String> {
    let rest = host.strip_suffix(".amazonaws.com")?;
    let rest = match rest {
        "s3" => format!("s3.{to}"),
        _ => format!("{}.{to}", rest.strip_suffix(&format!(".{from}"))?),
    };
    Some(format!("{rest}.amazonaws.com"))
}

impl S3Connection {
    /// The connection's settings with the region (and AWS host) the bucket was found in.
    fn cfg_for(&self, bucket: Option<&str>) -> Cow<'_, S3ConfigInternal> {
        let region = bucket.and_then(|b| self.regions.lock().unwrap().get(b).cloned());
        let Some(region) = region else {
            return Cow::Borrowed(&self.cfg);
        };
        let mut cfg = self.cfg.clone();
        if let Some(host) = cfg.endpoint.host_str()
            && let Some(host) = aws_region_host(host, &cfg.region, &region)
        {
            let _ = cfg.endpoint.set_host(Some(&host));
        }
        cfg.region = region;
        Cow::Owned(cfg)
    }

    /// Whether the reply named another region for the bucket: the request is worth sending again, to that one.
    fn learn_region(&self, bucket: Option<&str>, resp: &reqwest::Response) -> bool {
        if !matches!(resp.status().as_u16(), 301 | 307 | 400 | 403) {
            return false;
        }
        let region = resp
            .headers()
            .get("x-amz-bucket-region")
            .and_then(|v| v.to_str().ok());
        let (Some(bucket), Some(region)) = (bucket, region) else {
            return false;
        };
        let valid = (1..=40).contains(&region.len())
            && region
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-');
        if !valid || self.cfg_for(Some(bucket)).region == region {
            return false;
        }
        let mut regions = self.regions.lock().unwrap();
        regions.insert(bucket.into(), region.into()).is_none()
    }

    async fn abort_upload(&self, upload: &StartedUpload) -> bool {
        let query = [("uploadId", upload.id.as_str())];
        let bucket = Some(upload.bucket.as_str());
        self.send_bytes(Method::DELETE, bucket, &upload.key, &query, &[], vec![])
            .await
            .is_ok_and(|r| r.status().is_success() || r.status() == StatusCode::NOT_FOUND)
    }

    fn signed_request(
        &self,
        method: Method,
        bucket: Option<&str>,
        key: &str,
        query: &[(&str, &str)],
        extra_headers: &[(&str, &str)],
        payload_hash: &str,
    ) -> CmdResult<reqwest::RequestBuilder> {
        let cfg = self.cfg_for(bucket);
        let mut extra_headers = extra_headers.to_vec();
        if let Some(token) = &cfg.session_token {
            extra_headers.push(("x-amz-security-token", token.as_str()));
        }
        let (url, host_header, canonical_uri) = build_request_target(&cfg, bucket, key, query)?;
        let now_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let (amz_date, date_stamp) = unix_secs_to_amz_date(now_secs);
        let sig = sign_v4(&SigV4Request {
            method: method.as_str(),
            canonical_uri: &canonical_uri,
            query_params: query,
            host_header: &host_header,
            extra_headers: &extra_headers,
            payload_hash,
            access_key: &cfg.access_key,
            secret_key: &cfg.secret_key,
            region: &cfg.region,
            amz_date: &amz_date,
            date_stamp: &date_stamp,
        });

        let mut headers = HeaderMap::new();
        headers.insert(
            HOST,
            HeaderValue::from_str(&host_header).map_err(|e| e.to_string())?,
        );
        headers.insert(
            HeaderName::from_static("x-amz-date"),
            HeaderValue::from_str(&sig.amz_date).map_err(|e| e.to_string())?,
        );
        headers.insert(
            HeaderName::from_static("x-amz-content-sha256"),
            HeaderValue::from_str(&sig.payload_hash).map_err(|e| e.to_string())?,
        );
        headers.insert(
            AUTHORIZATION,
            HeaderValue::from_str(&sig.authorization).map_err(|e| e.to_string())?,
        );
        for (k, v) in extra_headers {
            let name = HeaderName::from_bytes(k.as_bytes()).map_err(|e| e.to_string())?;
            let mut val = HeaderValue::from_str(v).map_err(|e| e.to_string())?;
            if k == "x-amz-security-token" {
                val.set_sensitive(true);
            }
            headers.insert(name, val);
        }

        Ok(self.client.request(method, url).headers(headers))
    }

    async fn send_bytes(
        &self,
        method: Method,
        bucket: Option<&str>,
        key: &str,
        query: &[(&str, &str)],
        extra_headers: &[(&str, &str)],
        body: Vec<u8>,
    ) -> CmdResult<reqwest::Response> {
        let hash = sha256_hex(&body);
        // A large body on a slow link, a server-side copy or a multipart completion may take minutes before the
        // reply; plain metadata calls must not.
        let slow = body.len() > SMALL_BODY
            || extra_headers.iter().any(|(k, _)| *k == "x-amz-copy-source")
            || (method == Method::POST && query.iter().any(|(k, _)| *k == "uploadId"));
        let sign = || {
            self.signed_request(method.clone(), bucket, key, query, extra_headers, &hash)
                .map(|request| request.body(body.clone()))
        };
        let mut request = sign()?;
        for delay in [100, 200, 400] {
            let response =
                send_timed(request.try_clone().ok_or("err.fs.invalidPath")?, slow).await?;
            if self.learn_region(bucket, &response) {
                request = sign()?;
                continue;
            }
            if !matches!(response.status().as_u16(), 429 | 503) {
                return Ok(response);
            }
            drop(response);
            tokio::time::sleep(Duration::from_millis(delay)).await;
        }
        send_timed(request, slow).await
    }

    /// `send_bytes` with the reply read, sent again after each of `waits` when the connection drops or the server fails,
    /// also if it only says so inside a 200 reply. For requests that may run twice.
    #[allow(clippy::too_many_arguments)]
    async fn send_again(
        &self,
        method: Method,
        bucket: &str,
        key: &str,
        query: &[(&str, &str)],
        extra_headers: &[(&str, &str)],
        body: Vec<u8>,
        waits: &[Duration],
    ) -> CmdResult<(StatusCode, HeaderMap, String)> {
        let mut waits = waits.iter();
        loop {
            let reply = async {
                let resp = self
                    .send_bytes(
                        method.clone(),
                        Some(bucket),
                        key,
                        query,
                        extra_headers,
                        body.clone(),
                    )
                    .await?;
                let (status, headers) = (resp.status(), resp.headers().clone());
                let text = match method {
                    Method::HEAD => String::new(),
                    _ => read_listing(resp, "S3").await?,
                };
                Ok::<_, String>((status, headers, text))
            }
            .await;
            let again = match &reply {
                Ok((status, _, xml)) => {
                    (status.is_server_error() && *status != StatusCode::NOT_IMPLEMENTED)
                        || ["InternalError", "SlowDown", "ServiceUnavailable"]
                            .iter()
                            .any(|code| xml.contains(&format!("<Code>{code}</Code>")))
                }
                // The connection, or the reply cut in its middle; any other error would come back the same.
                Err(e) => e.starts_with("err.http.connection") || e.starts_with("S3 read failed"),
            };
            let Some(wait) = again.then(|| waits.next()).flatten() else {
                return reply;
            };
            tokio::time::sleep(*wait).await;
        }
    }

    /// PUTs a byte range of the file, again after a dropped connection, a 429/5xx reply or a `RequestTimeout` (the body
    /// came too slowly, a 400): only this range starts over. Any reply but a success is an error.
    #[allow(clippy::too_many_arguments)]
    async fn send_stream<R: tauri::Runtime>(
        &self,
        bucket: &str,
        key: &str,
        query: &[(&str, &str)],
        headers: &[(&str, &str)],
        upload: &UploadFile<'_, R>,
        offset: u64,
        length: u64,
    ) -> CmdResult<reqwest::Response> {
        let mut waits = upload_retries().into_iter();
        loop {
            let mut file = upload.open().await?;
            file.seek(std::io::SeekFrom::Start(offset))
                .await
                .map_err(crate::sftp::io_err)?;
            let dog = Watchdog::new();
            let part = Arc::new(AtomicU64::new(0));
            let body = progress_range(
                upload.app,
                upload.id,
                upload.name,
                file.take(length),
                upload.size,
                (upload.sent.clone(), part.clone()),
                &dog,
            );
            let request = self
                .signed_request(
                    Method::PUT,
                    Some(bucket),
                    key,
                    query,
                    headers,
                    UNSIGNED_PAYLOAD,
                )?
                .header(CONTENT_LENGTH, length)
                .body(body);
            let result = match dog.watch(request.send()).await {
                Ok(response) => response.map_err(net_err),
                Err(stalled) => Err(stalled),
            };
            let undo = || upload.sent.undo(&part);
            if let Ok(response) = &result
                && self.learn_region(Some(bucket), response)
            {
                undo();
                continue;
            }
            let (again, error) = match result {
                Ok(response) if response.status().is_success() => return Ok(response),
                Ok(response) => {
                    let status = response.status();
                    let body = read_listing(response, "S3").await.unwrap_or_default();
                    let again = status == StatusCode::TOO_MANY_REQUESTS
                        || (status.is_server_error() && status != StatusCode::NOT_IMPLEMENTED)
                        || extract_s3_error_message(&body)
                            .is_some_and(|m| s3_error_code(&m) == "RequestTimeout");
                    (again, format_http_error(status, &body))
                }
                Err(e) => (true, e),
            };
            let Some(wait) = again.then(|| waits.next()).flatten() else {
                return Err(error);
            };
            undo();
            tokio::time::sleep(wait).await;
        }
    }

    /// Metadata for an upload: an existing object keeps its own (type, caching, x-amz-meta-*), which a plain PUT would
    /// drop; a new one gets its type from the name. `new`: the folder was just listed without it, so nobody is asked.
    async fn upload_metadata(
        &self,
        bucket: &str,
        key: &str,
        local: &Path,
        new: bool,
    ) -> CmdResult<Vec<(String, String)>> {
        let mut metadata: Vec<(String, String)> = Vec::new();
        let head = match new {
            true => None,
            false => Some(
                self.send_bytes(Method::HEAD, Some(bucket), key, &[], &[], vec![])
                    .await?,
            ),
        };
        // 404: a new object; S3 answers 403 for it without the permission to list. After any other failure the upload
        // would replace the object without its metadata.
        let head =
            head.filter(|r| !matches!(r.status(), StatusCode::NOT_FOUND | StatusCode::FORBIDDEN));
        if let Some(head) = head {
            if !head.status().is_success() {
                return Err(format_http_error(head.status(), ""));
            }
            metadata = self.kept_metadata(bucket, key, head.headers()).await?;
            // Only gzip can be recognised: any other encoding would describe the old content, not this file.
            let mut magic = [0u8; 2];
            let gzip = match tokio::fs::File::open(local).await {
                Ok(mut file) => file.read_exact(&mut magic).await.is_ok() && magic == [0x1f, 0x8b],
                Err(_) => false,
            };
            metadata.retain(|(name, value)| match name.as_str() {
                "content-encoding" => gzip && value == "gzip",
                name => !OF_CONTENT.contains(&name),
            });
        }
        guess_type(&mut metadata, key);
        Ok(metadata)
    }

    /// How many bytes the object of this GET reply has. Without a length in it, the end of the connection looks like the
    /// end of the object, also when the server broke off: then HEAD has to say it. 0: only the reply's end mark tells.
    async fn object_size(
        &self,
        bucket: &str,
        key: &str,
        reply: &reqwest::Response,
    ) -> CmdResult<u64> {
        if let Some(length) = reply.content_length() {
            return Ok(length);
        }
        let (status, head, _) = self
            .send_again(Method::HEAD, bucket, key, &[], &[], vec![], &[])
            .await?;
        if !status.is_success() {
            return Err(format_http_error(status, ""));
        }
        let length = head.get(reqwest::header::CONTENT_LENGTH);
        match length.and_then(|v| v.to_str().ok()?.parse().ok()) {
            Some(length) => Ok(length),
            None if reply.headers().contains_key("transfer-encoding") => Ok(0),
            None => Err(cut_short()),
        }
    }

    /// A small object for the editor and the previews.
    async fn read_object(&self, bucket: &str, key: &str) -> CmdResult<Vec<u8>> {
        let resp = self
            .send_bytes(Method::GET, Some(bucket), key, &[], &[], Vec::new())
            .await?;
        let status = resp.status();
        if !status.is_success() {
            let text = read_listing(resp, "S3").await.unwrap_or_default();
            return Err(format_http_error(status, &text));
        }
        let size = self.object_size(bucket, key, &resp).await?;
        let buf = read_capped_bytes(resp, "S3").await?;
        if (buf.len() as u64) < size {
            return Err(cut_short());
        }
        Ok(buf)
    }

    /// All that a new PUT of an existing object must send to keep it: metadata, storage class and tags.
    async fn kept_metadata(
        &self,
        bucket: &str,
        key: &str,
        head: &HeaderMap,
    ) -> CmdResult<Vec<(String, String)>> {
        // New content in an archive class could not be read back without a restore.
        let class = storage_class(head).filter(|c| !matches!(c.1, "GLACIER" | "DEEP_ARCHIVE"));
        let kept = object_metadata(head).into_iter().chain(class);
        let mut kept: Vec<_> = kept.map(|(k, v)| (k.to_string(), v.to_string())).collect();
        kept.extend(self.tagging(bucket, key, head).await?);
        Ok(kept)
    }

    /// The object's tags as a header. HEAD only counts them, and only for a key that may read them.
    async fn tagging(
        &self,
        bucket: &str,
        key: &str,
        head: &HeaderMap,
    ) -> CmdResult<Option<(String, String)>> {
        let Some(count) = head
            .get("x-amz-tagging-count")
            .filter(|c| c.as_bytes() != b"0")
        else {
            return Ok(None);
        };
        let (status, _, xml) = self
            .send_again(
                Method::GET,
                bucket,
                key,
                &[("tagging", "")],
                &[],
                vec![],
                &[],
            )
            .await?;
        let (tags, found) = tag_header(&xml);
        if !status.is_success() || count.to_str().ok() != Some(found.to_string().as_str()) {
            let error = format_http_error(status, &xml);
            if status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS {
                return Err(error);
            }
            return Err(crate::err!("err.s3.tags", error = error));
        }
        Ok(Some(("x-amz-tagging".into(), tags)))
    }

    async fn multipart<R: tauri::Runtime>(
        self: &Arc<Self>,
        bucket: &str,
        key: &str,
        total: u64,
        source: PartSource<'_, R>,
    ) -> CmdResult<()> {
        let size = match &source {
            PartSource::File { .. } => FILE_PART,
            PartSource::Copy { .. } => COPY_PART,
        }
        .max(total.div_ceil(10_000));
        if size > 5 * 1024 * 1024 * 1024 || total == 0 {
            return Err("err.fs.tooBig".into());
        }
        let metadata = match &source {
            PartSource::File { metadata, .. } | PartSource::Copy { metadata, .. } => *metadata,
        };
        let start = self
            .send_bytes(
                Method::POST,
                Some(bucket),
                key,
                &[("uploads", "")],
                metadata,
                vec![],
            )
            .await?;
        let xml = s3_xml(start, "InitiateMultipartUploadResult")
            .await
            .map_err(|e| tags_refused(metadata, e))?;
        let mut pending = PendingUpload {
            conn: self.clone(),
            upload: StartedUpload {
                endpoint: self.cfg.endpoint.to_string(),
                bucket: bucket.into(),
                key: key.into(),
                id: result_field(&xml, "UploadId")?,
            },
            completed: false,
        };
        self.uploads.started(&pending.upload);
        let upload_id = pending.upload.id.clone();
        let mut parts = Vec::new();
        for index in 0..total.div_ceil(size) {
            let offset = index * size;
            let len = size.min(total - offset);
            parts.push(self.put_part(bucket, key, &upload_id, &source, index + 1, offset, len));
        }
        let tags: Vec<String> = futures_util::TryStreamExt::try_collect(
            futures_util::stream::iter(parts).buffered(PARALLEL_PARTS),
        )
        .await?;
        let mut manifest = String::from("<CompleteMultipartUpload>");
        for (index, tag) in tags.iter().enumerate() {
            manifest.push_str(&format!(
                "<Part><PartNumber>{}</PartNumber><ETag>{}</ETag></Part>",
                index + 1,
                quick_xml::escape::escape(tag)
            ));
        }
        manifest.push_str("</CompleteMultipartUpload>");
        // All parts are stored: giving up now would send the whole file again.
        let (status, _, xml) = self
            .send_again(
                Method::POST,
                bucket,
                key,
                &[("uploadId", &upload_id)],
                &[("content-type", "application/xml")],
                manifest.into_bytes(),
                &upload_retries(),
            )
            .await?;
        if let Err(e) = check_s3_result(status, &xml, "CompleteMultipartUploadResult") {
            // A try whose reply was lost may have completed it: then the object is made of exactly these parts.
            let done = xml.contains("<Code>NoSuchUpload</Code>")
                && match multipart_etag(&tags) {
                    Some(etag) => self.has_etag(bucket, key, &etag).await,
                    None => false,
                };
            if !done {
                return Err(e);
            }
        }
        pending.completed = true;
        Ok(())
    }

    async fn has_etag(&self, bucket: &str, key: &str, etag: &str) -> bool {
        let head = self
            .send_bytes(Method::HEAD, Some(bucket), key, &[], &[], vec![])
            .await;
        head.is_ok_and(|r| {
            let tag = r.headers().get(reqwest::header::ETAG);
            r.status().is_success()
                && tag.is_some_and(|t| t.to_str().is_ok_and(|t| t.trim_matches('"') == etag))
        })
    }

    /// Uploads (or copies on the server) one part and returns its ETag.
    #[allow(clippy::too_many_arguments)]
    async fn put_part<R: tauri::Runtime>(
        &self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        source: &PartSource<'_, R>,
        number: u64,
        offset: u64,
        len: u64,
    ) -> CmdResult<String> {
        let number = number.to_string();
        let query = [("partNumber", number.as_str()), ("uploadId", upload_id)];
        match source {
            PartSource::File { upload, .. } => {
                let resp = self
                    .send_stream(bucket, key, &query, &[], upload, offset, len)
                    .await?;
                let tag = resp.headers().get(reqwest::header::ETAG);
                let tag = tag.and_then(|v| v.to_str().ok()).filter(|s| !s.is_empty());
                Ok(tag.ok_or("err.fs.invalidPath")?.to_owned())
            }
            PartSource::Copy { source, etag, .. } => {
                let range = format!("bytes={offset}-{}", offset + len - 1);
                let headers = [
                    ("x-amz-copy-source", *source),
                    ("x-amz-copy-source-if-match", *etag),
                    ("x-amz-copy-source-range", &range),
                ];
                let (status, _, xml) = self
                    .send_again(
                        Method::PUT,
                        bucket,
                        key,
                        &query,
                        &headers,
                        vec![],
                        &upload_retries(),
                    )
                    .await?;
                check_s3_result(status, &xml, "CopyPartResult")?;
                result_field(&xml, "ETag")
            }
        }
    }

    /// Deletes all it can; the objects left are counted, with the first ones named and the first reason.
    async fn delete_many(&self, bucket: &str, keys: &[String], op: &Op) -> CmdResult<()> {
        // XML 1.0 cannot carry most control characters: one such key would make the server refuse its whole batch.
        let (batched, mut singles): (Vec<&String>, Vec<&String>) =
            keys.iter().partition(|key| key.chars().all(in_xml10));
        let mut failed = Vec::new();
        let mut groups = batched.chunks(1000);
        if let Some(first) = groups.next() {
            if let Some(left) = self.delete_batch(bucket, first, op).await? {
                failed = left;
                let batches: Vec<_> = groups
                    .map(|group| async move {
                        let left = self.delete_batch(bucket, group, op).await?;
                        left.ok_or_else(|| format_http_error(StatusCode::NOT_IMPLEMENTED, ""))
                    })
                    .collect();
                let left: Vec<Vec<_>> = futures_util::TryStreamExt::try_collect(
                    futures_util::stream::iter(batches).buffer_unordered(PARALLEL_DELETES),
                )
                .await?;
                failed.extend(left.into_iter().flatten());
            } else {
                // This server has no batch delete.
                singles = keys.iter().collect();
            }
        }
        let singles: Vec<_> = singles
            .into_iter()
            .map(|key| async move {
                match self.delete_object(bucket, key).await {
                    Ok(()) => {
                        op.add(1);
                        Ok(None)
                    }
                    // Anything else (connection, busy server, expired keys) would hit the other objects too.
                    Err(e) if e.starts_with("err.ftp.denied") || e.starts_with("S3 error") => {
                        Ok(Some((key.clone(), e)))
                    }
                    Err(e) => Err(e),
                }
            })
            .collect();
        let left: Vec<Option<_>> = futures_util::TryStreamExt::try_collect(
            futures_util::stream::iter(singles).buffer_unordered(PARALLEL_COPIES),
        )
        .await?;
        failed.extend(left.into_iter().flatten());
        for (key, _) in &mut failed {
            // A folder's own object is named like the folder.
            key.truncate(key.trim_end_matches('/').len());
        }
        crate::ops::partial("err.fs.removePartial", &failed, "")
    }

    /// Deletes up to 1000 objects in one request and returns those it could not; None if the server does not know it.
    async fn delete_batch(
        &self,
        bucket: &str,
        keys: &[&String],
        op: &Op,
    ) -> CmdResult<Option<Vec<(String, String)>>> {
        let mut xml = String::from("<Delete xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\">");
        for key in keys {
            xml.push_str("<Object><Key>");
            xml.push_str(&quick_xml::escape::escape(key.as_str()).replace('\r', "&#13;"));
            xml.push_str("</Key></Object>");
        }
        xml.push_str("<Quiet>true</Quiet></Delete>");
        use md5::Digest as _;
        let digest = STANDARD.encode(md5::Md5::digest(xml.as_bytes()));
        let response = self
            .send_bytes(
                Method::POST,
                Some(bucket),
                "",
                &[("delete", "")],
                &[
                    ("content-md5", &digest),
                    ("content-type", "application/xml"),
                ],
                xml.into_bytes(),
            )
            .await?;
        let status = response.status();
        if matches!(status.as_u16(), 405 | 501) {
            return Ok(None);
        }
        let left = delete_failures(status, &read_listing(response, "S3").await?)?;
        op.add(keys.len().saturating_sub(left.len()));
        Ok(Some(left))
    }

    async fn list_all(&self, bucket: &str, prefix: &str) -> CmdResult<Vec<ListedObject>> {
        Ok(self.list_objects(bucket, prefix, false).await?.objects)
    }

    async fn has_objects(&self, bucket: &str, prefix: &str) -> CmdResult<bool> {
        let query = [("list-type", "2"), ("max-keys", "1"), ("prefix", prefix)];
        let resp = self
            .send_bytes(Method::GET, Some(bucket), "", &query, &[], Vec::new())
            .await?;
        let status = resp.status();
        let text = read_listing(resp, "S3").await?;
        if !status.is_success() {
            return Err(format_http_error(status, &text));
        }
        let page = parse_list_objects_v2_xml(&text, bucket, prefix)?;
        Ok(!page.objects.is_empty() || page.is_truncated)
    }

    /// Pages through ListObjectsV2. Past `MAX_LIST_PAGES` it fails instead of returning part of the folder, so
    /// a listing never looks complete and a folder delete or move never runs on a partial key list.
    async fn list_objects(
        &self,
        bucket: &str,
        prefix: &str,
        delimiter: bool,
    ) -> CmdResult<ListObjectsPage> {
        let mut all = ListObjectsPage::default();
        let mut token: Option<String> = None;
        for _ in 0..MAX_LIST_PAGES {
            let mut query: Vec<(&str, &str)> = vec![("list-type", "2")];
            if delimiter {
                query.push(("delimiter", "/"));
            }
            if !prefix.is_empty() {
                query.push(("prefix", prefix));
            }
            if let Some(ref t) = token {
                query.push(("continuation-token", t.as_str()));
            }
            let resp = self
                .send_bytes(Method::GET, Some(bucket), "", &query, &[], Vec::new())
                .await?;
            let status = resp.status();
            let text = read_listing(resp, "S3").await?;
            if !status.is_success() {
                return Err(format_http_error(status, &text));
            }
            let page = parse_list_objects_v2_xml(&text, bucket, prefix)?;
            if page.objects.iter().any(|o| !o.key.starts_with(prefix))
                || (page.is_truncated && page.next_continuation_token.is_none())
            {
                return Err("err.fs.invalidPath".into());
            }
            // A folder view needs the entries, a delete or move the objects.
            if delimiter {
                all.entries.extend(page.entries);
            } else {
                all.objects.extend(page.objects);
            }
            match page.next_continuation_token {
                Some(t) if page.is_truncated => token = Some(t),
                _ => return Ok(all),
            }
        }
        Err(crate::sftp::too_many())
    }

    /// The copy stays in the storage class of its source, also in an archive one.
    /// shortcut: its ACL is the bucket's default, read and set it too if per-object ACLs turn out to be in use.
    ///
    /// `listed`: one of a folder's objects, whose size, ETag and class spare a request each. Those are also tried again
    /// after an error, since it would undo all copies made so far.
    async fn copy_object(
        self: &Arc<Self>,
        src_bucket: &str,
        src_key: &str,
        dst_bucket: &str,
        dst_key: &str,
        listed: Option<&ListedObject>,
    ) -> CmdResult<()> {
        let copy_source = format!(
            "/{}/{}",
            aws_uri_encode(src_bucket, true),
            aws_uri_encode(src_key, false)
        );
        let waits: &[Duration] = match listed {
            Some(_) => &upload_retries(),
            None => &[],
        };
        // Larger ones are copied in parts, which need the metadata.
        const SINGLE: u64 = 5_000_000_000;
        if let Some(object) = listed
            && object.size <= SINGLE
            && object.etag.starts_with('"')
        {
            let mut headers = vec![
                ("x-amz-copy-source", copy_source.as_str()),
                ("x-amz-copy-source-if-match", object.etag.as_str()),
            ];
            if !matches!(object.class.as_str(), "" | "STANDARD") {
                headers.push(("x-amz-storage-class", &object.class));
            }
            let (status, _, xml) = self
                .send_again(
                    Method::PUT,
                    dst_bucket,
                    dst_key,
                    &[],
                    &headers,
                    vec![],
                    waits,
                )
                .await?;
            // 412: changed since the listing.
            if status != StatusCode::PRECONDITION_FAILED {
                return check_s3_result(status, &xml, "CopyObjectResult");
            }
        }
        let (status, head, _) = self
            .send_again(Method::HEAD, src_bucket, src_key, &[], &[], vec![], waits)
            .await?;
        if !status.is_success() {
            return Err(format_http_error(status, ""));
        }
        let length = head
            .get(CONTENT_LENGTH)
            .and_then(|h| h.to_str().ok())
            .and_then(|h| h.parse::<u64>().ok())
            .ok_or("err.fs.invalidPath")?;
        let etag = head
            .get(reqwest::header::ETAG)
            .and_then(|h| h.to_str().ok())
            .ok_or("err.fs.invalidPath")?;
        let class = storage_class(&head);
        if length > SINGLE {
            // CopyObject takes metadata and tags along, parts do not.
            let tags = self.tagging(src_bucket, src_key, &head).await?;
            let mut metadata = object_metadata(&head);
            metadata.extend(class);
            metadata.extend(tags.iter().map(|(k, v)| (k.as_str(), v.as_str())));
            return self
                .multipart(
                    dst_bucket,
                    dst_key,
                    length,
                    PartSource::<tauri::Wry>::Copy {
                        source: &copy_source,
                        etag,
                        metadata: &metadata,
                    },
                )
                .await;
        }
        let mut headers = vec![
            ("x-amz-copy-source", copy_source.as_str()),
            ("x-amz-copy-source-if-match", etag),
        ];
        headers.extend(class);
        let (status, _, xml) = self
            .send_again(
                Method::PUT,
                dst_bucket,
                dst_key,
                &[],
                &headers,
                vec![],
                waits,
            )
            .await?;
        check_s3_result(status, &xml, "CopyObjectResult")
    }

    /// `is_dir` comes from the listing: a file `a` and a folder `a/` can both exist, so the
    /// presence of keys under `a/` does not tell which one the user picked.
    async fn rename(
        self: &Arc<Self>,
        from: &str,
        to: &str,
        is_dir: bool,
        op: &Op,
    ) -> CmdResult<()> {
        let (src_bucket, src_key) = require_bucket_path(from)?;
        let (dst_bucket, dst_key) = require_bucket_path(to)?;
        if src_key.is_empty() || dst_key.is_empty() {
            return Err("err.fs.invalidPath".into());
        }
        if src_bucket == dst_bucket && src_key == dst_key {
            return Ok(());
        }

        if is_dir {
            let src_prefix = format!("{}/", src_key.trim_end_matches('/'));
            let dst_prefix = format!("{}/", dst_key.trim_end_matches('/'));
            if src_bucket == dst_bucket
                && (dst_prefix.starts_with(&src_prefix) || src_prefix.starts_with(&dst_prefix))
            {
                return Err("err.fs.invalidPath".into());
            }
            let objects = self.list_all(&src_bucket, &src_prefix).await?;
            // Nothing is replaced, so on an error everything under the new name is a copy that can go again.
            if self.has_objects(&dst_bucket, &dst_prefix).await? {
                return Err("err.fs.exists".into());
            }
            let started = StdMutex::new(Vec::new());
            let failed = StdMutex::new(None);
            let cancel = op.cancel_signal();
            let mut jobs = Vec::new();
            for from in &objects {
                let suffix = from.key.strip_prefix(&src_prefix).unwrap_or("");
                let to = format!("{dst_prefix}{suffix}");
                let (started, failed) = (&started, &failed);
                let (src_bucket, dst_bucket) = (&src_bucket, &dst_bucket);
                jobs.push(async move {
                    if *cancel.borrow() || failed.lock().unwrap().is_some() {
                        return;
                    }
                    started.lock().unwrap().push(to.clone());
                    match self
                        .copy_object(src_bucket, &from.key, dst_bucket, &to, Some(from))
                        .await
                    {
                        Ok(()) => op.add(1),
                        Err(e) => {
                            failed.lock().unwrap().get_or_insert(e);
                        }
                    }
                });
            }
            // The server finishes a copy whose request is dropped, so the running ones are waited for: a copy must not
            // appear after the clean-up.
            let copying = futures_util::stream::iter(jobs)
                .buffer_unordered(PARALLEL_COPIES)
                .collect::<()>();
            let mut cancelled = cancel.subscribe();
            tokio::select! {
                () = copying => {}
                () = async {
                    let _ = cancelled.wait_for(|c| *c).await;
                    tokio::time::sleep(CANCEL_WAIT).await;
                } => {}
            }
            let failed = failed.into_inner().unwrap();
            let failed = failed.or_else(|| cancel.borrow().then(|| crate::ops::CANCELLED.into()));
            if let Some(e) = failed {
                let started = started.into_inner().unwrap();
                return match self.delete_many(&dst_bucket, &started, &Op::silent()).await {
                    Ok(()) => Err(e),
                    // The copies left there would make the next try say "already exists".
                    Err(_) => Err(crate::err!("err.s3.copiesLeft", path = to, error = e)),
                };
            }
            let keys: Vec<String> = objects.into_iter().map(|o| o.key).collect();
            return self.delete_many(&src_bucket, &keys, &Op::silent()).await;
        }

        self.copy_object(&src_bucket, &src_key, &dst_bucket, &dst_key, None)
            .await?;
        self.delete_object(&src_bucket, &src_key).await
    }

    async fn delete_object(&self, bucket: &str, key: &str) -> CmdResult<()> {
        let resp = self
            .send_bytes(Method::DELETE, Some(bucket), key, &[], &[], Vec::new())
            .await?;
        let status = resp.status();
        if !status.is_success() && status != StatusCode::NOT_FOUND {
            let text = read_listing(resp, "S3").await.unwrap_or_default();
            return Err(format_http_error(status, &text));
        }
        Ok(())
    }
}

/// The type browsers need to show a file served from the bucket; unknown names are left to the server's default.
fn content_type(key: &str) -> Option<&'static str> {
    let name = key.rsplit('/').next().unwrap_or(key);
    let (_, ext) = name.rsplit_once('.')?;
    Some(match ext.to_ascii_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" | "map" => "application/json",
        "webmanifest" => "application/manifest+json",
        "xml" => "application/xml",
        "txt" | "log" => "text/plain; charset=utf-8",
        "md" => "text/markdown; charset=utf-8",
        "csv" => "text/csv; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "wasm" => "application/wasm",
        "pdf" => "application/pdf",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "zip" => "application/zip",
        "gz" | "tgz" => "application/gzip",
        "tar" => "application/x-tar",
        _ => return None,
    })
}

/// Checksum and time that rclone, s3fs and s3cmd store with an object: false once its content is replaced.
const OF_CONTENT: [&str; 3] = [
    "x-amz-meta-md5chksum",
    "x-amz-meta-mtime",
    "x-amz-meta-s3cmd-attrs",
];

/// The headers of a HEAD reply that are the object's own metadata: a new PUT must send them again or they are gone.
fn object_metadata(headers: &HeaderMap) -> Vec<(&str, &str)> {
    headers
        .iter()
        .filter(|(name, _)| {
            matches!(
                name.as_str(),
                "content-type"
                    | "cache-control"
                    | "content-disposition"
                    | "content-encoding"
                    | "content-language"
                    | "expires"
            ) || name.as_str().starts_with("x-amz-meta-")
        })
        .filter_map(|(name, value)| Some((name.as_str(), value.to_str().ok()?)))
        .collect()
}

fn cut_short() -> String {
    crate::err!("err.http.connection", error = "the file was cut short")
}

/// The storage class as a header; without one an object gets the standard class.
fn storage_class(headers: &HeaderMap) -> Option<(&str, &str)> {
    let class = headers.get("x-amz-storage-class")?.to_str().ok()?;
    (class != "STANDARD").then_some(("x-amz-storage-class", class))
}

/// Gives an object without a type of its own the one its name says.
fn guess_type(metadata: &mut Vec<(String, String)>, key: &str) {
    let known = metadata.iter().any(|(name, value)| {
        name == "content-type"
            && !matches!(
                value.as_str(),
                "binary/octet-stream" | "application/octet-stream"
            )
    });
    if !known && let Some(guess) = content_type(key) {
        metadata.retain(|(name, _)| name != "content-type");
        metadata.push(("content-type".into(), guess.into()));
    }
}

fn check_s3_result(status: StatusCode, xml: &str, root: &str) -> CmdResult<()> {
    let mut reader = Reader::from_str(xml);
    let mut found = false;
    let mut depth = 0;
    loop {
        match reader.read_event() {
            Ok(Event::Start(ref e) | Event::Empty(ref e)) if e.local_name().as_ref() == "Error" => {
                break;
            }
            Ok(Event::Start(e)) => {
                if depth == 0 {
                    if found || e.local_name().as_ref() != root {
                        break;
                    }
                    found = true;
                }
                depth += 1;
            }
            Ok(Event::Empty(e)) if depth == 0 => {
                if found || e.local_name().as_ref() != root {
                    break;
                }
                found = true;
            }
            Ok(Event::End(_)) => depth -= 1,
            Ok(Event::Eof) if found && depth == 0 && status.is_success() => {
                if matches!(root, "CopyObjectResult" | "CompleteMultipartUploadResult") {
                    result_field(xml, "ETag")?;
                }
                return Ok(());
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    Err(format_http_error(status, xml))
}

/// The objects a batch delete could not delete, each with its error. `Quiet`: the reply names no others.
fn delete_failures(status: StatusCode, xml: &str) -> CmdResult<Vec<(String, String)>> {
    let mut reader = Reader::from_str(xml);
    let mut failed = Vec::new();
    let mut path: Vec<String> = Vec::new();
    let (mut key, mut code, mut message) = (String::new(), String::new(), String::new());
    let mut found = false;
    loop {
        let (text, entity) = match reader.read_event() {
            Ok(Event::Start(e)) => {
                path.push(e.local_name().as_ref().to_string());
                if path[0] != "DeleteResult" {
                    break;
                }
                found = true;
                continue;
            }
            Ok(Event::Empty(e)) => {
                found |= path.is_empty() && e.local_name().as_ref() == "DeleteResult";
                continue;
            }
            Ok(Event::End(_)) => {
                if path.pop().as_deref() == Some("Error") {
                    let status = match code.as_str() {
                        "AccessDenied" => StatusCode::FORBIDDEN,
                        "SlowDown" | "ServiceUnavailable" => StatusCode::SERVICE_UNAVAILABLE,
                        "InternalError" => StatusCode::INTERNAL_SERVER_ERROR,
                        _ => status,
                    };
                    let error = reply_error(status, Some(format!("{code}: {message}")));
                    failed.push((std::mem::take(&mut key), error));
                    code.clear();
                    message.clear();
                }
                continue;
            }
            Ok(Event::Text(e)) => (Some(e), None),
            Ok(Event::GeneralRef(e)) => (None, Some(e)),
            Ok(Event::Eof) if found && path.is_empty() && status.is_success() => return Ok(failed),
            Ok(Event::Eof) | Err(_) => break,
            _ => continue,
        };
        let field = match path.last().map(String::as_str) {
            Some("Key") => &mut key,
            Some("Code") => &mut code,
            Some("Message") => &mut message,
            _ => continue,
        };
        if let Some(text) = text {
            field.push_str(&text.xml10_content());
        }
        if let Some(entity) = entity {
            push_xml_ref(field, &entity);
        }
    }
    Err(format_http_error(status, xml))
}

/// The tags of a GetObjectTagging reply in the form of the `x-amz-tagging` header, and how many they are.
fn tag_header(xml: &str) -> (String, usize) {
    let mut reader = Reader::from_str(xml);
    let mut tags: Vec<String> = Vec::new();
    let (mut key, mut value, mut field) = (String::new(), String::new(), String::new());
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => field = e.local_name().as_ref().to_string(),
            Ok(Event::End(e)) => {
                if e.local_name().as_ref() == "Tag" {
                    let (k, v) = (aws_uri_encode(&key, true), aws_uri_encode(&value, true));
                    tags.push(format!("{k}={v}"));
                    key.clear();
                    value.clear();
                }
                field.clear();
            }
            Ok(Event::Text(e)) => match field.as_str() {
                "Key" => key.push_str(&e.xml10_content()),
                "Value" => value.push_str(&e.xml10_content()),
                _ => {}
            },
            Ok(Event::GeneralRef(e)) => match field.as_str() {
                "Key" => push_xml_ref(&mut key, &e),
                "Value" => push_xml_ref(&mut value, &e),
                _ => {}
            },
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    (tags.join("&"), tags.len())
}

/// A refusal of a request that carries the old object's tags: said as such, as the object is as it was.
fn tags_refused(metadata: &[(&str, &str)], e: String) -> String {
    let refused = e.starts_with("err.ftp.denied") || e.contains("NotImplemented");
    if refused && metadata.iter().any(|(name, _)| *name == "x-amz-tagging") {
        return crate::err!("err.s3.tags", error = e);
    }
    e
}

/// The `<Code>` of an S3 error reply
fn s3_error_code(message: &str) -> &str {
    message.split(':').next().unwrap_or(message).trim()
}

/// Refusals a new secret key cannot fix, under their own keys
fn s3_access_err(code: &str) -> Option<String> {
    Some(match code {
        "RequestTimeTooSkewed" => "err.s3.clock".into(),
        "ExpiredToken" | "ExpiredTokenException" | "InvalidToken" | "TokenRefreshRequired" => {
            "err.s3.sessionExpired".into()
        }
        _ => return None,
    })
}

fn format_http_error(status: StatusCode, body: &str) -> String {
    reply_error(status, extract_s3_error_message(body))
}

fn reply_error(status: StatusCode, msg: Option<String>) -> String {
    if let Some(e) = msg.as_deref().and_then(|m| s3_access_err(s3_error_code(m))) {
        return e;
    }
    status_err(status, msg.as_deref()).unwrap_or_else(|| match msg {
        Some(msg) => format!("S3 error ({}): {msg}", status.as_u16()),
        None => format!("S3 error: HTTP {}", status.as_u16()),
    })
}

/// HTTP statuses under the keys FTP/SFTP transfers use, so the transfer list can name and retry them; the reply
/// keeps the status and the server's message. Other statuses: None.
pub(crate) fn status_err(status: StatusCode, msg: Option<&str>) -> Option<String> {
    let code = status.as_u16();
    let reply = match msg.or(status.canonical_reason()) {
        Some(msg) => format!("{code} {msg}"),
        None => code.to_string(),
    };
    Some(match code {
        401 | 403 => crate::err!("err.ftp.denied", reply = reply),
        404 | 410 => crate::err!("err.ftp.unavailable", reply = reply),
        423 => crate::err!("err.fs.locked", error = reply),
        429 | 503 => crate::err!("err.ftp.busy", reply = reply),
        507 => crate::err!("err.ftp.noSpace", reply = reply),
        500..=599 => crate::err!("err.ftp.serverError", reply = reply),
        _ => return None,
    })
}

/// A transport failure (connect, timeout, reset) as a connection error, with the causes reqwest's message omits.
pub(crate) fn net_err(e: reqwest::Error) -> String {
    if e.is_builder() {
        return e.to_string();
    }
    conn_err(&e.without_url())
}

fn conn_err(e: &dyn std::error::Error) -> String {
    let mut msg = e.to_string();
    let mut cause = e.source();
    while let Some(c) = cause {
        msg = format!("{msg}: {c}");
        cause = c.source();
    }
    crate::err!("err.http.connection", error = msg)
}

/// A server or proxy that stops answering would hold a transfer slot forever. Not the client's read_timeout:
/// reqwest counts that from the request start to the response headers, which would cut off long uploads.
const IDLE_TIMEOUT: Duration = Duration::from_secs(60);

/// After an upload's last byte: the server may store or move the whole file before it answers (a proxy buffering the
/// body, a large WebDAV PUT), so the stall guard waits this long for the response.
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(600);

#[cfg(test)]
static REAL_TIMEOUTS: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg(test)]
thread_local! {
    /// Production timeouts for one test (its runtime has one thread): a slow machine must not look like a silent server.
    static PATIENT: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Unit tests use short timeouts to exercise stalls quickly; the E2E app (same test binary, `--ignored`)
/// opts back into production timeouts so real 64 MiB uploads are not cut off after 300 ms.
#[cfg(all(test, not(target_os = "macos")))]
pub(crate) fn use_production_timeouts() {
    REAL_TIMEOUTS.store(true, std::sync::atomic::Ordering::Release);
}

fn timeouts() -> (Duration, Duration) {
    #[cfg(test)]
    if !REAL_TIMEOUTS.load(std::sync::atomic::Ordering::Acquire) && !PATIENT.get() {
        return (Duration::from_millis(300), Duration::from_secs(1));
    }
    (IDLE_TIMEOUT, RESPONSE_TIMEOUT)
}

pub(crate) async fn idle_timeout<T>(fut: impl Future<Output = T>) -> CmdResult<T> {
    let (idle, _) = timeouts();
    tokio::time::timeout(idle, fut)
        .await
        .map_err(|_| crate::err!("err.http.connection", error = "timed out"))
}

/// In-memory request bodies up to this size count as small (metadata, PROPFIND, delete lists).
pub(crate) const SMALL_BODY: usize = 64 * 1024;

/// Sends a request whose body is in memory (or empty). The client only bounds connecting, so a server that accepts and
/// never answers would hang a listing forever: the reply must come within IDLE_TIMEOUT, or RESPONSE_TIMEOUT with `slow`
/// (a large body on a slow link, or a server that assembles/stores a whole file before it answers).
pub(crate) async fn send_timed(
    request: reqwest::RequestBuilder,
    slow: bool,
) -> CmdResult<reqwest::Response> {
    let (idle, response) = timeouts();
    let limit = if slow { response } else { idle };
    tokio::time::timeout(limit, request.send())
        .await
        .map_err(|_| crate::err!("err.http.connection", error = "timed out"))?
        .map_err(net_err)
}

/// Upload stall guard: the body stamps the clock on every chunk the connection takes; `watch` fails the request
/// once neither a chunk nor the response came for IDLE_TIMEOUT (the server stopped reading), or no response came
/// RESPONSE_TIMEOUT after the body ended (it never answers).
#[derive(Clone)]
pub(crate) struct Watchdog(Arc<StdMutex<Instant>>);

impl Watchdog {
    pub(crate) fn new() -> Self {
        Self(Arc::new(StdMutex::new(Instant::now())))
    }

    pub(crate) fn body<S>(&self, stream: S) -> Body
    where
        S: futures_util::TryStream<Ok = Vec<u8>, Error = std::io::Error> + Send + 'static,
    {
        let (clock, end) = (self.0.clone(), self.0.clone());
        let stamp =
            |clock: &StdMutex<Instant>, at| *clock.lock().unwrap_or_else(|e| e.into_inner()) = at;
        let chunks = futures_util::TryStreamExt::into_stream(
            futures_util::TryStreamExt::inspect_ok(stream, move |_| stamp(&clock, Instant::now())),
        );
        let (idle, response) = timeouts();
        let after_body = response.saturating_sub(idle);
        let sent = futures_util::stream::poll_fn(move |_| {
            stamp(&end, Instant::now() + after_body);
            std::task::Poll::Ready(None)
        });
        Body::wrap_stream(futures_util::StreamExt::chain(chunks, sent))
    }

    pub(crate) async fn watch<T>(&self, fut: impl Future<Output = T>) -> CmdResult<T> {
        tokio::pin!(fut);
        let (idle, _) = timeouts();
        loop {
            let last = *self.0.lock().unwrap_or_else(|e| e.into_inner());
            let deadline = tokio::time::Instant::from_std(last + idle);
            if let Ok(out) = tokio::time::timeout_at(deadline, &mut fut).await {
                return Ok(out);
            }
            if *self.0.lock().unwrap_or_else(|e| e.into_inner()) == last {
                return Err(crate::err!("err.http.connection", error = "timed out"));
            }
        }
    }
}

// ---------- Tauri Commands ----------

#[tauri::command]
pub async fn s3_connect(
    app: AppHandle,
    state: State<'_, S3Manager>,
    req: S3ConnectRequest,
) -> CmdResult<S3ConnectResult> {
    install_rustls_provider();

    let endpoint_str = req.endpoint.trim().trim_end_matches('/');
    let endpoint = Url::parse(endpoint_str).map_err(|_| "err.profile.host")?;
    if !matches!(endpoint.scheme(), "http" | "https") || endpoint.host_str().is_none() {
        return Err("err.profile.host".into());
    }

    let region = {
        let r = req.region.trim();
        if r.is_empty() {
            "us-east-1".to_string()
        } else {
            r.to_string()
        }
    };
    let mut access_key = req.access_key.trim().to_string();
    let bucket = req
        .bucket
        .as_deref()
        .map(str::trim)
        .filter(|b| !b.is_empty())
        .map(String::from);

    let mut session_token = None;
    let secret_key = if let Some(name) = req.credentials_profile.clone() {
        if endpoint.scheme() != "https" || name.is_empty() {
            return Err("err.s3.credentials".into());
        }
        let id = req.profile_id.clone().ok_or("err.s3.credentials")?;
        let endpoint = endpoint_str.to_owned();
        let app = app.clone();
        let mut credentials = tokio::task::spawn_blocking(move || {
            let profile = crate::profiles::get(&id)?;
            let cfg = profile.s3.ok_or("err.s3.credentials")?;
            if profile.protocol != Protocol::S3
                || cfg.endpoint != endpoint
                || cfg.credentials_profile.as_ref() != Some(&name)
            {
                return Err(crate::err!("err.s3.credentials"));
            }
            let path = app
                .path()
                .home_dir()
                .map_err(|_| "err.s3.credentials")?
                .join(".aws/credentials");
            let bytes = Zeroizing::new(
                crate::types::read_capped(&path, 1024 * 1024).map_err(|_| "err.s3.credentials")?,
            );
            parse_credentials(
                std::str::from_utf8(&bytes).map_err(|_| "err.s3.credentials")?,
                &name,
            )
        })
        .await
        .map_err(|_| "err.s3.credentials")??;
        access_key = std::mem::take(&mut credentials.access);
        if !credentials.token.is_empty() {
            session_token = Some(Zeroizing::new(std::mem::take(&mut credentials.token)));
        }
        Zeroizing::new(std::mem::take(&mut credentials.secret))
    } else if let Some(ref s) = req.secret
        && !s.is_empty()
    {
        Zeroizing::new(s.clone())
    } else if req.profile_id.is_some() {
        match stored_s3_secret(&req.profile_id, endpoint_str, &access_key).await {
            Some(s) if !s.is_empty() => s,
            _ => return Ok(S3ConnectResult::NeedSecret),
        }
    } else {
        return Ok(S3ConnectResult::NeedSecret);
    };

    let trust = crate::tls::HttpTrust::load(&endpoint).await;
    let client = trust
        .client_builder()?
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(CONNECT_TIMEOUT)
        .build()
        .map_err(|e| format!("Failed to initialize HTTP client: {e}"))?;
    if let Ok(cache) = app.path().app_cache_dir() {
        state.uploads.open(cache.join("s3-uploads.json"));
    }

    let conn = Arc::new(S3Connection {
        client,
        regions: StdMutex::default(),
        uploads: state.uploads.clone(),
        cfg: S3ConfigInternal {
            endpoint,
            region,
            access_key,
            secret_key,
            session_token,
            bucket: bucket.clone(),
            path_style: req.path_style,
        },
    });

    // Verify credentials with ListObjectsV2 (if fixed bucket) or ListBuckets.
    let resp = match bucket.as_deref() {
        Some(b) => {
            conn.send_bytes(
                Method::GET,
                Some(b),
                "",
                &[("list-type", "2"), ("max-keys", "1")],
                &[],
                Vec::new(),
            )
            .await
        }
        None => {
            conn.send_bytes(Method::GET, None, "", &[], &[], Vec::new())
                .await
        }
    };
    let resp = match resp {
        Ok(resp) => resp,
        Err(e) => return Err(trust.explain(e).await),
    };

    let status = resp.status();
    if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
        let body = read_listing(resp, "S3").await.unwrap_or_default();
        let message = extract_s3_error_message(&body)
            .unwrap_or_else(|| format!("Authentication failed (HTTP {})", status.as_u16()));
        // The key itself was accepted (or never checked): asking for it again would go round in circles.
        let code = s3_error_code(&message);
        if let Some(e) = s3_access_err(code) {
            return Err(e);
        }
        if code == "AccessDenied" {
            return Err(if bucket.is_none() {
                crate::err!("err.s3.bucketNeeded")
            } else {
                crate::err!("err.s3.accessDenied", error = message)
            });
        }
        return Ok(S3ConnectResult::AuthFailed { message });
    }
    if !status.is_success() {
        let body = read_listing(resp, "S3").await.unwrap_or_default();
        return Err(format_http_error(status, &body));
    }

    if req.save_secret
        && req.credentials_profile.is_none()
        && let (Some(id), Some(secret)) = (req.profile_id.clone(), req.secret.clone())
        && !secret.is_empty()
    {
        crate::ssh::save_secret(Some(id), Some(Zeroizing::new(secret))).await;
    }

    // Uploads an earlier run could not abort
    let abandoned = state.uploads.abandoned(conn.cfg.endpoint.as_str());
    if !abandoned.is_empty() {
        let conn = conn.clone();
        tokio::spawn(async move {
            for upload in abandoned {
                if conn.abort_upload(&upload).await {
                    conn.uploads.ended(&upload, true);
                }
            }
        });
    }

    let conn_id = Uuid::new_v4().to_string();
    state.sessions.lock().unwrap().insert(conn_id.clone(), conn);
    Ok(S3ConnectResult::Connected { conn_id })
}

#[tauri::command]
pub async fn s3_disconnect(
    app: AppHandle,
    state: State<'_, S3Manager>,
    conn_id: String,
) -> CmdResult<()> {
    state.sessions.lock().unwrap().remove(&conn_id);
    crate::external_edit::drop_conn(&app, &app.state(), &conn_id);
    Ok(())
}

#[tauri::command]
pub async fn s3_home(state: State<'_, S3Manager>, conn_id: String) -> CmdResult<String> {
    let conn = state.get(&conn_id)?;
    Ok(match &conn.cfg.bucket {
        Some(b) => format!("/{b}"),
        None => "/".to_string(),
    })
}

#[tauri::command]
pub async fn s3_list(
    state: State<'_, S3Manager>,
    conn_id: String,
    path: String,
) -> CmdResult<Vec<FileEntry>> {
    let conn = state.get(&conn_id)?;
    let (bucket, key) = split_s3_path(&path)?;

    let Some(bucket) = bucket else {
        if let Some(ref fixed) = conn.cfg.bucket {
            return Ok(vec![FileEntry {
                name: fixed.clone(),
                path: format!("/{fixed}"),
                kind: EntryKind::Dir,
                size: 0,
                mtime: None,
                perms: None,
                uid: None,
                gid: None,
                target: None,
            }]);
        }
        let resp = conn
            .send_bytes(Method::GET, None, "", &[], &[], Vec::new())
            .await?;
        let status = resp.status();
        let text = read_listing(resp, "S3").await?;
        if !status.is_success() {
            return Err(format_http_error(status, &text));
        }
        return parse_list_buckets_xml(&text);
    };

    let prefix = if key.is_empty() {
        String::new()
    } else {
        format!("{}/", key.trim_end_matches('/'))
    };

    let mut entries = conn.list_objects(&bucket, &prefix, true).await?.entries;
    // A file `a` and a folder `a/` can both exist; the file manager needs one path per entry.
    let files: HashSet<String> = entries
        .iter()
        .filter(|e| e.kind == EntryKind::File)
        .map(|e| e.path.clone())
        .collect();
    for e in &mut entries {
        if e.kind == EntryKind::Dir && files.contains(&e.path) {
            e.path.push('/');
        }
    }
    sort_entries(&mut entries);
    Ok(entries)
}

#[tauri::command]
pub async fn s3_mkdir(state: State<'_, S3Manager>, conn_id: String, path: String) -> CmdResult<()> {
    let conn = state.get(&conn_id)?;
    let (bucket, key) = require_bucket_path(&path)?;
    if let Some(fixed) = conn.cfg.bucket.as_ref().filter(|_| key.is_empty()) {
        // `/` lists only the session's own bucket: a new one would never be seen.
        return Err(crate::err!("err.s3.oneBucket", bucket = fixed));
    }
    // An empty key creates the bucket: outside us-east-1 S3 needs the region in the request body.
    let (target_key, headers, body) = if key.is_empty() {
        if conn.cfg.region.eq_ignore_ascii_case("us-east-1") {
            (String::new(), Vec::new(), Vec::new())
        } else {
            let xml = format!(
                "<CreateBucketConfiguration xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\">\
                 <LocationConstraint>{}</LocationConstraint></CreateBucketConfiguration>",
                quick_xml::escape::escape(&conn.cfg.region)
            );
            (
                String::new(),
                vec![("content-type", "application/xml")],
                xml.into_bytes(),
            )
        }
    } else {
        (
            format!("{}/", key.trim_end_matches('/')),
            Vec::new(),
            Vec::new(),
        )
    };
    let resp = conn
        .send_bytes(Method::PUT, Some(&bucket), &target_key, &[], &headers, body)
        .await?;
    let status = resp.status();
    if !status.is_success() {
        let text = read_listing(resp, "S3").await.unwrap_or_default();
        return Err(format_http_error(status, &text));
    }
    Ok(())
}

#[tauri::command]
pub async fn s3_delete(
    app: AppHandle,
    state: State<'_, S3Manager>,
    conn_id: String,
    path: String,
    is_dir: bool,
    op_id: Option<String>,
) -> CmdResult<()> {
    let conn = state.get(&conn_id)?;
    let op = Op::begin(&app, op_id);
    let (bucket, key) = require_bucket_path(&path)?;

    if key.is_empty() {
        let resp = conn
            .send_bytes(Method::DELETE, Some(&bucket), "", &[], &[], Vec::new())
            .await?;
        let status = resp.status();
        if !status.is_success() {
            let text = read_listing(resp, "S3").await.unwrap_or_default();
            return Err(format_http_error(status, &text));
        }
        return Ok(());
    }

    if !is_dir {
        return conn.delete_object(&bucket, &key).await;
    }

    let prefix = format!("{}/", key.trim_end_matches('/'));
    op.until_cancelled(async {
        let objects = conn.list_all(&bucket, &prefix).await?.into_iter();
        let mut keys: Vec<String> = objects.map(|o| o.key).collect();
        if !keys.iter().any(|k| k == &prefix) {
            keys.push(prefix);
        }
        conn.delete_many(&bucket, &keys, &op).await
    })
    .await
}

#[tauri::command]
pub async fn s3_rename(
    app: AppHandle,
    state: State<'_, S3Manager>,
    conn_id: String,
    from: String,
    to: String,
    is_dir: bool,
    op_id: Option<String>,
) -> CmdResult<()> {
    let op = Op::begin(&app, op_id);
    let conn = state.get(&conn_id)?;
    conn.rename(&from, &to, is_dir, &op).await
}

#[tauri::command]
pub async fn s3_read_text(
    state: State<'_, S3Manager>,
    conn_id: String,
    path: String,
) -> CmdResult<String> {
    let conn = state.get(&conn_id)?;
    let (bucket, key) = require_bucket_path(&path)?;
    if key.is_empty() {
        return Err("err.fs.invalidPath".into());
    }

    let buf = conn.read_object(&bucket, &key).await?;
    String::from_utf8(buf).map_err(|_| "err.sftp.notText".into())
}

/// Image/binary preview: the object as base64, capped like `sftp_read_bytes`/`ftp_read_bytes`.
#[tauri::command]
pub async fn s3_read_bytes(
    state: State<'_, S3Manager>,
    conn_id: String,
    path: String,
) -> CmdResult<String> {
    let conn = state.get(&conn_id)?;
    let (bucket, key) = require_bucket_path(&path)?;
    if key.is_empty() {
        return Err("err.fs.invalidPath".into());
    }

    Ok(STANDARD.encode(conn.read_object(&bucket, &key).await?))
}

#[tauri::command]
pub async fn s3_write_text(
    state: State<'_, S3Manager>,
    conn_id: String,
    path: String,
    content: String,
) -> CmdResult<()> {
    let conn = state.get(&conn_id)?;
    let (bucket, key) = require_bucket_path(&path)?;
    if key.is_empty() {
        return Err("err.fs.invalidPath".into());
    }

    let head = conn
        .send_bytes(Method::HEAD, Some(&bucket), &key, &[], &[], Vec::new())
        .await?;
    // A new object; S3 answers 403 for it without the permission to list.
    let new = matches!(head.status(), StatusCode::NOT_FOUND | StatusCode::FORBIDDEN);
    if !new && !head.status().is_success() {
        return Err(format_http_error(head.status(), ""));
    }
    let mut metadata = if new {
        Vec::new()
    } else {
        conn.kept_metadata(&bucket, &key, head.headers()).await?
    };
    // The text is sent as is, not in the encoding the old object was stored in.
    metadata.retain(|(name, _)| name != "content-encoding" && !OF_CONTENT.contains(&name.as_str()));
    guess_type(&mut metadata, &key);
    let metadata: Vec<(&str, &str)> = metadata
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();

    let resp = conn
        .send_bytes(
            Method::PUT,
            Some(&bucket),
            &key,
            &[],
            &metadata,
            content.into_bytes(),
        )
        .await?;
    let status = resp.status();
    if !status.is_success() {
        let text = read_listing(resp, "S3").await.unwrap_or_default();
        return Err(tags_refused(&metadata, format_http_error(status, &text)));
    }
    Ok(())
}

/// Opens a local file to upload. S3/WebDAV transfers move single files: a folder gets a clear error.
pub(crate) async fn open_upload_file(
    local: &std::path::Path,
) -> CmdResult<(tokio::fs::File, std::fs::Metadata)> {
    if tokio::fs::metadata(local).await.is_ok_and(|m| m.is_dir()) {
        return Err("err.fs.folderTransfer".into());
    }
    let file = tokio::fs::File::open(local)
        .await
        .map_err(crate::sftp::io_err)?;
    let meta = file.metadata().await.map_err(crate::sftp::io_err)?;
    if !meta.is_file() {
        return Err("err.fs.invalidPath".into());
    }
    Ok((file, meta))
}

/// Reads a text response body of at most `TEXT_LIMIT` bytes, with the same error keys as SFTP/FTP text reads.
pub(crate) async fn read_capped_text(resp: reqwest::Response, proto: &str) -> CmdResult<String> {
    let buf = read_capped(resp, proto, TEXT_LIMIT).await?;
    String::from_utf8(buf).map_err(|_| "err.sftp.notText".into())
}

/// Reads a binary response body of at most `TEXT_LIMIT` bytes, capped like SFTP/FTP byte reads.
pub(crate) async fn read_capped_bytes(resp: reqwest::Response, proto: &str) -> CmdResult<Vec<u8>> {
    read_capped(resp, proto, TEXT_LIMIT).await
}

/// Most bytes read from a listing (S3 XML page, WebDAV PROPFIND) or an error reply: far above a real answer
/// (1000 S3 keys are ~0.5 MiB), and a hostile server cannot fill memory.
#[cfg(not(test))]
pub(crate) const LISTING_LIMIT: u64 = 64 * 1024 * 1024;
#[cfg(test)]
pub(crate) const LISTING_LIMIT: u64 = 64 * 1024;

/// A listing or error body as text (invalid UTF-8 replaced, like `Response::text`), at most LISTING_LIMIT bytes, also
/// after unpacking one that the request allowed to be gzipped.
pub(crate) async fn read_listing(resp: reqwest::Response, proto: &str) -> CmdResult<String> {
    let encoding = resp.headers().get(reqwest::header::CONTENT_ENCODING);
    let gzip = encoding.is_some_and(|v| v == "gzip");
    let mut buf = read_capped(resp, proto, LISTING_LIMIT).await?;
    if gzip {
        use std::io::Read as _;
        let mut text = Vec::new();
        flate2::read::MultiGzDecoder::new(&buf[..])
            .take(LISTING_LIMIT + 1)
            .read_to_end(&mut text)
            .map_err(|e| format!("{proto} read failed: {e}"))?;
        if text.len() as u64 > LISTING_LIMIT {
            return Err("err.sftp.tooBig".into());
        }
        buf = text;
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

/// The body, at most `limit` bytes (`err.sftp.tooBig` above). A server that stops sending mid-body fails after
/// IDLE_TIMEOUT instead of hanging.
async fn read_capped(resp: reqwest::Response, proto: &str, limit: u64) -> CmdResult<Vec<u8>> {
    if resp.content_length().is_some_and(|len| len > limit) {
        return Err("err.sftp.tooBig".into());
    }
    let mut buf = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = idle_timeout(stream.next()).await? {
        let chunk = chunk.map_err(|e| format!("{proto} read failed: {e}"))?;
        if buf.len().saturating_add(chunk.len()) as u64 > limit {
            return Err("err.sftp.tooBig".into());
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

/// The server's modification time of the body it sends
pub(crate) fn last_modified(resp: &reqwest::Response) -> Option<i64> {
    let value = resp.headers().get(reqwest::header::LAST_MODIFIED)?;
    crate::webdav::parse_http_date(value.to_str().ok()?)
}

/// Writes a download body into a part file next to `local` and renames it over `local` when complete: a failed
/// transfer leaves an existing file untouched and removes the part. `mtime` is given to the file, as SFTP and FTP do:
/// otherwise a comparison by date sees every downloaded file as changed. Reports `(done, total)` progress at most every
/// `PROGRESS_INTERVAL`.
pub(crate) async fn download_to_file<B: AsRef<[u8]>, E: Into<Box<dyn std::error::Error>>>(
    mut body: impl futures_util::Stream<Item = Result<B, E>> + Unpin,
    total: u64,
    mtime: Option<i64>,
    local: &Path,
    limit: &Limiter,
    progress: impl Fn(u64, u64),
) -> CmdResult<()> {
    // Windows drops a trailing dot or space (`a.txt.` would replace `a.txt`) and takes `a:b` for a stream of `a`.
    if cfg!(windows)
        && local
            .file_name()
            .is_some_and(|n| crate::sftp::is_windows_unsafe_name(&n.to_string_lossy()))
    {
        return Err(crate::err!("err.fs.unsafeName", name = local.display()));
    }
    if let Some(parent) = local.parent()
        && !parent.as_os_str().is_empty()
    {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(crate::sftp::io_err)?;
    }

    // A fixed-length name: appending to a long file name could exceed the file system's name limit.
    let part = local.with_file_name(format!(".xaxa-{}.part", Uuid::new_v4()));
    crate::drag_out::writing(local, &part);
    let _cleanup = RemovePart(&part);
    let result = async {
        let file = tokio::fs::File::create_new(&part)
            .await
            .map_err(crate::sftp::io_err)?;
        // The network gives small pieces; each write would be a job of its own for the disk threads.
        let mut file = tokio::io::BufWriter::with_capacity(TRANSFER_CHUNK, file);
        progress(0, total);
        let mut done: u64 = 0;
        let mut last_emit = Instant::now();
        while let Some(chunk) = idle_timeout(body.next()).await? {
            let chunk = chunk.map_err(|e| {
                let e = e.into();
                let text = e.to_string();
                if text.starts_with("err.") {
                    text
                } else {
                    conn_err(&*e)
                }
            })?;
            let chunk = chunk.as_ref();
            file.write_all(chunk).await.map_err(crate::sftp::io_err)?;
            // The global speed limit is shared with SFTP/FTP; cancel comes through the dropped future.
            limit.take(chunk.len(), &AtomicU8::new(RUN)).await?;
            done += chunk.len() as u64;
            if last_emit.elapsed() >= PROGRESS_INTERVAL {
                progress(done, total.max(done));
                last_emit = Instant::now();
            }
        }
        file.flush().await.map_err(crate::sftp::io_err)?;
        let mut file = file.into_inner();
        if let Some(secs) = mtime.and_then(|m| u64::try_from(m).ok()) {
            let std = file.into_std().await;
            let _ = std.set_modified(UNIX_EPOCH + Duration::from_secs(secs));
            file = tokio::fs::File::from_std(std);
        }
        // On disk before the rename makes it the real file: a crash must not leave a renamed, empty file.
        file.sync_all().await.map_err(crate::sftp::io_err)?;
        // Closed first: Windows cannot rename an open file.
        drop(file);
        tokio::fs::rename(&part, local)
            .await
            .map_err(crate::sftp::io_err)?;
        Ok::<_, String>(done)
    }
    .await;
    let done = result?;
    progress(done, total.max(done));
    Ok(())
}

/// A large download is read over this many connections. Windows keeps the receive window of a connection near 256 KiB
/// (about 10 MiB/s at 20 ms), reqwest has no setting for it, and many servers limit each connection.
const RANGE_CONNECTIONS: u64 = 8;
/// Bytes asked for at once; what is waiting for an earlier range stays in memory (at most all connections' ranges).
const RANGE_SIZE: u64 = 4 * 1024 * 1024;
const RANGED_FROM: u64 = 4 * RANGE_SIZE;

/// The ETag that ranges of this reply can be tied to; None if the file is small or must be read in one go.
pub(crate) fn range_tag(resp: &reqwest::Response) -> Option<String> {
    let header = |name| resp.headers().get(name)?.to_str().ok();
    let whole = resp.status() == StatusCode::OK
        && resp.content_length()? >= RANGED_FROM
        && header(reqwest::header::ACCEPT_RANGES)?.eq_ignore_ascii_case("bytes");
    // Ranges of two versions must never be joined: a weak tag does not promise equal bytes.
    let tag = header(reqwest::header::ETAG).filter(|tag| tag.starts_with('"'))?;
    whole.then(|| tag.to_owned())
}

/// The body of `first` (a reply to a plain GET that has a `range_tag`) read over several connections. The bytes come
/// in order: a file being dragged out is read while it is written. `get` builds the GET for the given Range header.
/// A dropped connection or a busy server costs the rest of one range, not the whole download. The plain GET goes on
/// past its range for as long as no other connection got the next one, and after a refusal only one connection is used:
/// a server that allows few, or ignores Range, still gives the whole file and has room for a second download.
/// Below 10 MB/s the speed limit is what counts, and reading ahead would exceed it: then the plain GET is read as fast
/// as the bytes are taken, and a dropped connection still costs nothing already written.
pub(crate) fn ranged_body(
    first: reqwest::Response,
    limit: &Limiter,
    get: impl Fn(&str) -> CmdResult<reqwest::RequestBuilder> + Send + Sync + 'static,
) -> impl futures_util::Stream<Item = Result<impl AsRef<[u8]>, String>> + Send {
    const CHANGED: &str = "err.fs.sourceChanged";
    let total = first.content_length().unwrap_or(0);
    let tag = first.headers().get(reqwest::header::ETAG).cloned();
    // The plain GET between two ranges: its position, and what it already read from there.
    let plain = Arc::new(StdMutex::new(Some((0, first, None))));
    // The start of the range that is written now, and how many ranges from there may be read.
    // shortcut: one refusal leaves one connection until the end, raise it again if long downloads turn out slow.
    let (connections, ahead) = match limit.slow() {
        true => (1, 1),
        false => (RANGE_CONNECTIONS, tokio::sync::Semaphore::MAX_PERMITS),
    };
    let queue = Arc::new(tokio::sync::watch::channel((0, connections)).0);
    let (source, shared, get) = (plain.clone(), queue.clone(), Arc::new(get));
    let read_range = Arc::new(
        move |start: u64, end: u64, tx: tokio::sync::mpsc::Sender<_>| {
            let (plain, queue, get, tag) =
                (source.clone(), shared.clone(), get.clone(), tag.clone());
            async move {
                let (mut turn, mut fewer) = (queue.subscribe(), queue.subscribe());
                let mut waits = upload_retries().into_iter();
                let mut from = start;
                loop {
                    let mut refused = false;
                    let read = async {
                        let take_over = async {
                            let _ = turn.wait_for(|q| q.0 == start).await;
                            let plain = plain.lock().unwrap().take_if(|p| p.0 == start);
                            match plain {
                                Some(plain) => plain,
                                None => std::future::pending().await,
                            }
                        };
                        let ask = async {
                            let range = format!("bytes={from}-{}", end - 1);
                            let resp = send_timed(get(&range)?, false).await?;
                            let header = |name| resp.headers().get(name);
                            let partial = resp.status() == StatusCode::PARTIAL_CONTENT;
                            // Some servers ignore If-Match: the reply must name the same version too.
                            let other = header(reqwest::header::ETAG)
                                .is_some_and(|t| Some(t) != tag.as_ref());
                            if resp.status() == StatusCode::PRECONDITION_FAILED || partial && other
                            {
                                return Err(CHANGED.to_string());
                            }
                            let wanted = format!("bytes {from}-");
                            if !partial
                                || !header(reqwest::header::CONTENT_RANGE)
                                    .is_some_and(|r| r.as_bytes().starts_with(wanted.as_bytes()))
                            {
                                return Err(format!("range refused: {}", resp.status()));
                            }
                            Ok((from, resp, None))
                        };
                        let (mut pos, mut resp, mut unread) = tokio::select! {
                            biased;
                            plain = take_over => plain,
                            reply = ask => {
                                refused = reply.is_err();
                                reply?
                            }
                        };
                        let within = |len: usize, max: u64| {
                            usize::try_from(max).map_or(len, |max| len.min(max))
                        };
                        loop {
                            let mut chunk = match unread.take() {
                                Some(chunk) => chunk,
                                None => idle_timeout(resp.chunk())
                                    .await?
                                    .map_err(|e| e.to_string())?
                                    .ok_or("range cut short")?,
                            };
                            // The plain GET may repeat what this range already got from a connection of its own.
                            let known = chunk.split_to(within(chunk.len(), from - pos));
                            let rest = chunk.split_off(within(chunk.len(), end - from));
                            from += chunk.len() as u64;
                            pos += (known.len() + chunk.len()) as u64;
                            if !chunk.is_empty() && tx.send(Ok(chunk)).await.is_err() {
                                return Ok(());
                            }
                            if from == end {
                                if resp.status() == StatusCode::OK {
                                    *plain.lock().unwrap() = Some((end, resp, Some(rest)));
                                }
                                return Ok(());
                            }
                        }
                    };
                    let result = tokio::select! {
                        result = read => result,
                        _ = fewer.wait_for(|q| start >= q.0 + q.1 * RANGE_SIZE) => Err(String::new()),
                    };
                    let Err(e) = result else { return };
                    if refused && e != CHANGED {
                        queue.send_modify(|q| q.1 = 1);
                    }
                    let first = turn.borrow().0 == start;
                    if e != CHANGED && !first {
                        // Its connection may be what the first range needs, and the retries are for its own turn.
                        let _ = turn.wait_for(|q| q.0 == start).await;
                    } else if let Some(wait) = waits.next().filter(|_| e != CHANGED) {
                        tokio::time::sleep(wait).await;
                    } else {
                        let _ = tx.send(Err(e)).await;
                        return;
                    }
                }
            }
        },
    );
    let state = (
        // Dropped with the stream: a cancel ends the requests.
        tokio::task::JoinSet::new(),
        std::collections::VecDeque::new(),
        0,
    );
    futures_util::stream::try_unfold(state, move |(mut tasks, mut ranges, mut next)| {
        let (plain, queue, read_range) = (plain.clone(), queue.clone(), read_range.clone());
        async move {
            loop {
                while tasks.try_join_next().is_some() {}
                let front = ranges.front().map_or(next, |(start, _)| *start);
                queue.send_if_modified(|q| std::mem::replace(&mut q.0, front) != front);
                while next < total && (ranges.len() as u64) < queue.borrow().1 {
                    let (tx, rx) = tokio::sync::mpsc::channel(ahead);
                    let end = total.min(next + RANGE_SIZE);
                    tasks.spawn(read_range(next, end, tx));
                    ranges.push_back((next, rx));
                    next = end;
                }
                let Some((_, range)) = ranges.front_mut() else {
                    return Ok(None);
                };
                if let Some(chunk) = range.recv().await {
                    return chunk.map(|chunk| Some((chunk, (tasks, ranges, next))));
                }
                ranges.pop_front();
                // This range had a connection of its own: the plain GET is not needed any more.
                plain.lock().unwrap().take_if(|p| p.0 == front);
            }
        }
    })
}

/// Removes the download part on every exit, including a dropped future (app exit); after the rename it is gone.
struct RemovePart<'a>(&'a Path);

impl Drop for RemovePart<'_> {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(self.0);
    }
}

/// What all requests of one upload have sent, and when the UI last heard about it
pub(crate) struct Sent {
    bytes: AtomicU64,
    told: StdMutex<Instant>,
}

impl Default for Sent {
    fn default() -> Self {
        Self {
            bytes: AtomicU64::default(),
            told: StdMutex::new(Instant::now()),
        }
    }
}

impl Sent {
    /// Takes back the bytes of a request that is sent again.
    pub(crate) fn undo(&self, part: &AtomicU64) {
        self.bytes
            .fetch_sub(part.load(Ordering::Relaxed), Ordering::Relaxed);
    }
}

/// Upload body streamed from `file` with progress events.
pub(crate) fn progress_body(
    app: &AppHandle,
    transfer_id: &str,
    current: &str,
    file: tokio::fs::File,
    total: u64,
    dog: &Watchdog,
) -> Body {
    let counters = Default::default();
    progress_range(app, transfer_id, current, file, total, counters, dog)
}

/// `sent` counts the whole transfer's bytes (its parts share it), `part` this body's.
pub(crate) fn progress_range<R: tauri::Runtime>(
    app: &AppHandle<R>,
    transfer_id: &str,
    current: &str,
    file: impl tokio::io::AsyncRead + Unpin + Send + 'static,
    total: u64,
    (sent, part): (Arc<Sent>, Arc<AtomicU64>),
    dog: &Watchdog,
) -> Body {
    let app_clone = app.clone();
    let tid = transfer_id.to_string();
    let cur = current.to_string();
    let stream = futures_util::stream::try_unfold(file, move |mut f| {
        let (sent, part) = (sent.clone(), part.clone());
        let app_c = app_clone.clone();
        let tid_c = tid.clone();
        let cur_c = cur.clone();
        async move {
            let limit = &app_c.state::<SftpState>().up_limit;
            let mut buf = vec![0u8; TRANSFER_CHUNK.min(limit.chunk())];
            let n = f.read(&mut buf).await?;
            if n == 0 {
                return Ok::<_, std::io::Error>(None);
            }
            // The global speed limit is shared with SFTP/FTP; cancel drops the request and this body.
            limit
                .take(n, &AtomicU8::new(RUN))
                .await
                .map_err(std::io::Error::other)?;
            buf.truncate(n);
            part.fetch_add(n as u64, Ordering::Relaxed);
            let done = sent.bytes.fetch_add(n as u64, Ordering::Relaxed) + n as u64;
            // The end is always told: a lost answer to a body sent in full may mean that the file is stored
            let tell = {
                let mut told = sent.told.lock().unwrap();
                let tell = done >= total || told.elapsed() >= PROGRESS_INTERVAL;
                if tell {
                    *told = Instant::now();
                }
                tell
            };
            if tell {
                emit_progress(&app_c, &tid_c, done, total, &cur_c);
            }
            Ok(Some((buf, f)))
        }
    });
    dog.body(stream)
}

#[tauri::command]
pub async fn s3_download<R: tauri::Runtime>(
    app: AppHandle<R>,
    state: State<'_, S3Manager>,
    transfers: State<'_, SftpState>,
    conn_id: String,
    remote_path: String,
    local_path: String,
    transfer_id: String,
) -> CmdResult<()> {
    let local = require_absolute(&local_path)?;
    let conn = state.get(&conn_id)?;
    let (bucket, key) = require_bucket_path(&remote_path)?;
    if key.is_empty() {
        return Err("err.fs.invalidPath".into());
    }

    run_cancellable(&transfers, &transfer_id, async {
        let resp = conn
            .send_bytes(Method::GET, Some(&bucket), &key, &[], &[], Vec::new())
            .await?;
        let status = resp.status();
        if !status.is_success() {
            let text = read_listing(resp, "S3").await.unwrap_or_default();
            return Err(format_http_error(status, &text));
        }

        let total = conn.object_size(&bucket, &key, &resp).await?;
        let mtime = last_modified(&resp);
        let current = key.rsplit('/').next().unwrap_or(&key);
        let limit = &transfers.down_limit;
        let progress = |done, total| emit_progress(&app, &transfer_id, done, total, current);
        let Some(tag) = range_tag(&resp) else {
            let done = AtomicU64::new(0);
            let end = futures_util::stream::once(async {
                match done.load(Ordering::Relaxed) < total {
                    true => Err(cut_short()),
                    false => Ok(Default::default()),
                }
            });
            let body = resp.bytes_stream().map(|chunk| {
                chunk
                    .map_err(|e| conn_err(&e))
                    .inspect(|c| _ = done.fetch_add(c.len() as u64, Ordering::Relaxed))
            });
            let body = Box::pin(body.chain(end));
            return download_to_file(body, total, mtime, &local, limit, progress).await;
        };
        let (hash, object) = (sha256_hex(b""), key.clone());
        let body = ranged_body(resp, limit, move |range| {
            let headers = [("range", range), ("if-match", tag.as_str())];
            conn.signed_request(Method::GET, Some(&bucket), &object, &[], &headers, &hash)
        });
        download_to_file(Box::pin(body), total, mtime, &local, limit, progress).await
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn s3_upload(
    app: AppHandle,
    state: State<'_, S3Manager>,
    transfers: State<'_, SftpState>,
    conn_id: String,
    local_path: String,
    remote_path: String,
    transfer_id: String,
    // The folder's listing did not have it (see `upload_metadata`)
    is_new: Option<bool>,
) -> CmdResult<()> {
    let local = require_absolute(&local_path)?;
    let conn = state.get(&conn_id)?;
    let (bucket, key) = require_bucket_path(&remote_path)?;
    if key.is_empty() {
        return Err("err.fs.invalidPath".into());
    }

    run_cancellable(&transfers, &transfer_id, async {
        let (_, meta) = open_upload_file(&local).await?;
        let total = meta.len();
        let current = local
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&key)
            .to_string();

        emit_progress(&app, &transfer_id, 0, total, &current);

        let metadata = conn
            .upload_metadata(&bucket, &key, &local, is_new == Some(true))
            .await?;
        let metadata: Vec<(&str, &str)> = metadata
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        let upload = UploadFile {
            path: &local,
            size: total,
            modified: meta.modified().ok(),
            app: &app,
            id: &transfer_id,
            name: &current,
            sent: Arc::default(),
        };
        if total > FILE_PART {
            let source = PartSource::File {
                upload,
                metadata: &metadata,
            };
            conn.multipart(&bucket, &key, total, source).await?;
        } else {
            conn.send_stream(&bucket, &key, &[], &metadata, &upload, 0, total)
                .await
                .map_err(|e| tags_refused(&metadata, e))?;
        }
        emit_progress(&app, &transfer_id, total, total, &current);
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn uploads_refuse_a_local_folder() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            open_upload_file(dir.path()).await.err().as_deref(),
            Some("err.fs.folderTransfer")
        );
        let file = dir.path().join("a.txt");
        std::fs::write(&file, "x").unwrap();
        assert_eq!(open_upload_file(&file).await.unwrap().1.len(), 1);
    }

    #[test]
    fn aws_credentials_do_not_mix_profiles() {
        let txt = "[a]\naws_access_key_id=first\n[b]\naws_access_key_id=second\naws_secret_access_key=test\naws_session_token=temp==\n[c]\naws_session_token=other";
        assert!(parse_credentials(txt, "a").is_err());
        assert!(parse_credentials(txt, "unknown").is_err());
        let credentials = parse_credentials(txt, "b").unwrap();
        assert_eq!(credentials.access, "second");
        assert_eq!(credentials.token, "temp==");
    }

    #[test]
    fn s3_success_status_does_not_hide_embedded_errors() {
        assert!(
            check_s3_result(
                StatusCode::OK,
                "<DeleteResult><Error><Code>Denied</Code></Error></DeleteResult>",
                "DeleteResult"
            )
            .is_err()
        );
        assert!(check_s3_result(StatusCode::OK, "<CopyObjectResult>", "CopyObjectResult").is_err());
        for root in ["CopyObjectResult", "CompleteMultipartUploadResult"] {
            for body in [
                "",
                "<ETag></ETag>başka",
                "<Other><ETag>ok</ETag></Other>",
                "<ETag>ok</ETag><ETag>iki</ETag>",
            ] {
                assert!(
                    check_s3_result(StatusCode::OK, &format!("<{root}>{body}</{root}>"), root)
                        .is_err(),
                    "{body}"
                );
            }
            assert!(check_s3_result(StatusCode::OK, &format!("<{root}/>"), root).is_err());
            assert!(
                check_s3_result(
                    StatusCode::OK,
                    &format!("<{root}><ETag>ok</ETag></{root}>"),
                    root
                )
                .is_ok()
            );
        }
        assert!(check_s3_result(StatusCode::OK, "<DeleteResult/>", "DeleteResult").is_ok());
    }

    #[tokio::test]
    async fn s3_throttle_and_delete_batches() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let hits = Arc::new(AtomicUsize::new(0));
        let count = hits.clone();
        let url = crate::net::http_stub(move |request| {
            assert!(request.starts_with("POST "));
            assert!(request.contains("content-md5:"));
            assert!(request.contains("x-amz-security-token: temporary"));
            let attempt = count.fetch_add(1, Ordering::SeqCst);
            let (_, body) = request.split_once("\r\n\r\n").unwrap();
            assert!(body.ends_with("</Delete>"));
            assert_eq!(
                body.matches("<Object>").count(),
                if attempt < 3 { 1000 } else { 1 }
            );
            assert!(body.contains(if attempt < 3 {
                "a&amp;999"
            } else {
                "a&amp;1000"
            }));
            match attempt {
                0 => (429, String::new()),
                1 => (503, String::new()),
                _ => (200, "<DeleteResult/>".into()),
            }
        })
        .await;
        let mut conn = stub_connection(&url);
        conn.cfg.session_token = Some(Zeroizing::new("temporary".into()));
        conn.delete_many(
            "bucket",
            &(0..1001).map(|n| format!("a&{n}")).collect::<Vec<_>>(),
            &Op::silent(),
        )
        .await
        .unwrap();
        assert_eq!(hits.load(Ordering::SeqCst), 4);
    }

    #[test]
    fn sigv4_matches_aws_official_test_vector() {
        // AWS S3 Signature Version 4 official example: GET /test.txt
        // https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
        let payload_hash = sha256_hex(b"");
        assert_eq!(
            payload_hash,
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        let sig = sign_v4(&SigV4Request {
            method: "GET",
            canonical_uri: "/test.txt",
            query_params: &[],
            host_header: "examplebucket.s3.amazonaws.com",
            extra_headers: &[("range", "bytes=0-9")],
            payload_hash: &payload_hash,
            access_key: "AKIAIOSFODNN7EXAMPLE",
            secret_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            region: "us-east-1",
            amz_date: "20130524T000000Z",
            date_stamp: "20130524",
        });
        assert_eq!(
            sig.authorization,
            "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
        );
    }

    #[test]
    fn sigv4_list_bucket_query_vector() {
        // AWS S3 official example: GET Bucket (List Objects) with lifecycle/prefix query params
        let payload_hash = sha256_hex(b"");
        let sig = sign_v4(&SigV4Request {
            method: "GET",
            canonical_uri: "/",
            query_params: &[("max-keys", "2"), ("prefix", "J")],
            host_header: "examplebucket.s3.amazonaws.com",
            extra_headers: &[],
            payload_hash: &payload_hash,
            access_key: "AKIAIOSFODNN7EXAMPLE",
            secret_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            region: "us-east-1",
            amz_date: "20130524T000000Z",
            date_stamp: "20130524",
        });
        assert_eq!(
            sig.authorization,
            "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7"
        );
    }

    fn part_files(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".part"))
            .collect()
    }

    fn stub_connection(base: &str) -> S3Connection {
        install_rustls_provider();
        S3Connection {
            client: Client::new(),
            regions: StdMutex::default(),
            uploads: Arc::default(),
            cfg: S3ConfigInternal {
                endpoint: Url::parse(base).unwrap(),
                region: "us-east-1".into(),
                access_key: "AKIDEXAMPLE".into(),
                secret_key: Zeroizing::new("secret".into()),
                session_token: None,
                bucket: None,
                path_style: true,
            },
        }
    }

    fn list_page(key: &str, truncated: bool) -> String {
        format!(
            "<ListBucketResult><IsTruncated>{truncated}</IsTruncated><NextContinuationToken>t</NextContinuationToken>\
             <Contents><Key>{key}</Key><Size>1</Size></Contents></ListBucketResult>"
        )
    }

    #[tokio::test]
    async fn listing_fails_past_the_page_limit_instead_of_returning_part_of_it() {
        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = hits.clone();
        let base = crate::net::http_stub(move |_| {
            let n = counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            (200, list_page(&format!("dir/k{n}"), true))
        })
        .await;
        let conn = stub_connection(&base);
        let err = conn.list_all("b", "dir/").await.unwrap_err();
        assert!(err.contains("err.ftp.tooManyEntries"), "{err}");
        assert_eq!(
            hits.load(std::sync::atomic::Ordering::SeqCst),
            MAX_LIST_PAGES
        );
        let err = conn.list_objects("b", "dir/", true).await.unwrap_err();
        assert!(err.contains("err.ftp.tooManyEntries"), "{err}");
    }

    #[tokio::test]
    async fn listing_follows_continuation_tokens_to_the_last_page() {
        let base = crate::net::http_stub(|head| {
            let last = head.contains("continuation-token=t");
            (200, list_page(if last { "dir/b" } else { "dir/a" }, !last))
        })
        .await;
        let keys = stub_connection(&base).list_all("b", "dir/").await.unwrap();
        assert!(keys.iter().map(|o| &o.key).eq(["dir/a", "dir/b"]));
    }

    #[tokio::test]
    async fn download_replaces_the_target_only_when_complete() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("sub/file.txt");
        let chunks: Vec<Result<&[u8], String>> = vec![Ok(b"new "), Ok(b"content")];
        let last = std::sync::Mutex::new((0, 0));
        download_to_file(
            futures_util::stream::iter(chunks),
            11,
            Some(1_700_000_000),
            &local,
            &Limiter::default(),
            |done, total| *last.lock().unwrap() = (done, total),
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(&local).unwrap(), b"new content");
        assert_eq!(*last.lock().unwrap(), (11, 11));
        assert!(part_files(local.parent().unwrap()).is_empty());
    }

    #[tokio::test]
    async fn failed_download_keeps_the_existing_file() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("file.txt");
        std::fs::write(&local, b"old content").unwrap();
        let chunks: Vec<Result<&[u8], String>> = vec![Ok(b"partial"), Err("reset".into())];
        let err = download_to_file(
            futures_util::stream::iter(chunks),
            100,
            None,
            &local,
            &Limiter::default(),
            |_, _| {},
        )
        .await
        .unwrap_err();
        assert_eq!(err, crate::err!("err.http.connection", error = "reset"));
        assert_eq!(std::fs::read(&local).unwrap(), b"old content");
        assert!(part_files(dir.path()).is_empty());
    }

    #[tokio::test]
    async fn dropped_download_removes_its_part() {
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("file.txt");
        std::fs::write(&local, b"old content").unwrap();
        let first: Vec<Result<&[u8], String>> = vec![Ok(b"partial")];
        let body = futures_util::stream::iter(first).chain(futures_util::stream::pending());
        let limit = Limiter::default();
        let mut download = Box::pin(download_to_file(body, 100, None, &local, &limit, |_, _| {}));
        // Run the download until its part exists, then drop it mid-transfer.
        while part_files(dir.path()).is_empty() {
            tokio::select! {
                r = &mut download => panic!("download finished: {r:?}"),
                _ = tokio::time::sleep(Duration::from_millis(5)) => {}
            }
        }
        drop(download);
        assert_eq!(std::fs::read(&local).unwrap(), b"old content");
        assert!(part_files(dir.path()).is_empty());
    }

    #[test]
    fn http_statuses_get_the_transfer_error_keys() {
        let key = |code: u16, msg| {
            let e = status_err(StatusCode::from_u16(code).unwrap(), msg);
            e.map(|e| e.split('|').next().unwrap().to_string())
        };
        assert_eq!(key(401, None).as_deref(), Some("err.ftp.denied"));
        assert_eq!(
            key(403, Some("Access Denied")).as_deref(),
            Some("err.ftp.denied")
        );
        assert_eq!(key(404, None).as_deref(), Some("err.ftp.unavailable"));
        assert_eq!(key(423, None).as_deref(), Some("err.fs.locked"));
        assert_eq!(key(429, None).as_deref(), Some("err.ftp.busy"));
        assert_eq!(key(503, None).as_deref(), Some("err.ftp.busy"));
        assert_eq!(key(500, None).as_deref(), Some("err.ftp.serverError"));
        assert_eq!(key(507, None).as_deref(), Some("err.ftp.noSpace"));
        assert_eq!(key(400, None), None);
        assert_eq!(key(412, None), None);
        // The server's message, or the status's reason, stays in the reply
        assert_eq!(
            status_err(StatusCode::FORBIDDEN, Some("Access Denied")),
            Some(crate::err!("err.ftp.denied", reply = "403 Access Denied"))
        );
        assert_eq!(
            status_err(StatusCode::NOT_FOUND, None),
            Some(crate::err!("err.ftp.unavailable", reply = "404 Not Found"))
        );
        assert_eq!(
            format_http_error(StatusCode::BAD_REQUEST, ""),
            "S3 error: HTTP 400"
        );
    }

    #[tokio::test]
    async fn unreachable_server_is_a_connection_error() {
        install_rustls_provider();
        // A port nothing listens on: the connect fails at once
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let e = Client::new()
            .get(format!("http://127.0.0.1:{port}/"))
            .send()
            .await
            .unwrap_err();
        let msg = net_err(e);
        assert!(msg.starts_with("err.http.connection|"), "{msg}");
        assert!(!msg.contains("127.0.0.1"), "the URL is dropped: {msg}");
    }

    #[tokio::test]
    async fn small_requests_time_out_and_listing_reads_are_capped() {
        install_rustls_provider();
        let silent = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", silent.local_addr().unwrap());
        tokio::spawn(async move {
            let mut open = Vec::new();
            while let Ok((sock, _)) = silent.accept().await {
                open.push(sock);
            }
        });
        let client = Client::new();
        let result =
            tokio::time::timeout(Duration::from_secs(5), send_timed(client.get(&url), false))
                .await
                .expect("a request to a silent server must not hang");
        assert_eq!(
            result.map(|_| ()),
            Err(crate::err!("err.http.connection", error = "timed out"))
        );

        let limit = LISTING_LIMIT as usize;
        let base = crate::net::http_stub(move |head| {
            let size = if head.contains("/big") {
                limit + 1
            } else {
                limit
            };
            (200, "x".repeat(size))
        })
        .await;
        let read = |path: &str| {
            let request = client.get(format!("{base}{path}"));
            async move { read_listing(send_timed(request, false).await?, "S3").await }
        };
        assert_eq!(read("/fits").await.unwrap().len(), limit);
        assert_eq!(read("/big").await, Err("err.sftp.tooBig".into()));
    }

    #[tokio::test]
    async fn stalled_upload_is_a_connection_error() {
        use tokio::io::AsyncReadExt;
        use tokio::net::TcpListener;
        install_rustls_provider();
        let timed_out = Err(crate::err!("err.http.connection", error = "timed out"));
        // Accepts and never reads: the body stops once the socket buffers are full
        let deaf = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", deaf.local_addr().unwrap());
        tokio::spawn(async move {
            let (_sock, _) = deaf.accept().await.unwrap();
            std::future::pending::<()>().await;
        });
        let dog = Watchdog::new();
        let big = futures_util::stream::iter((0..256).map(|_| Ok(vec![0u8; 256 * 1024])));
        let request = Client::new().put(&url).body(dog.body(big));
        assert_eq!(dog.watch(request.send()).await.map(|_| ()), timed_out);

        // Reads the whole body and never answers
        let mute = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", mute.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut sock, _) = mute.accept().await.unwrap();
            let mut buf = vec![0; 64 * 1024];
            while sock.read(&mut buf).await.unwrap_or(0) > 0 {}
        });
        let dog = Watchdog::new();
        let small = futures_util::stream::iter([Ok(b"data".to_vec())]);
        let request = Client::new().put(&url).body(dog.body(small));
        assert_eq!(dog.watch(request.send()).await.map(|_| ()), timed_out);

        // A body slower than the timeout overall, but never idle that long, completes
        let slow = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", slow.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut sock, _) = slow.accept().await.unwrap();
            let mut seen = Vec::new();
            let mut buf = vec![0; 64 * 1024];
            while !seen.ends_with(b"0\r\n\r\n") {
                let n = sock.read(&mut buf).await.unwrap();
                assert!(n > 0);
                seen.extend_from_slice(&buf[..n]);
            }
            sock.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n")
                .await
                .unwrap();
        });
        let dog = Watchdog::new();
        let (idle, _) = timeouts();
        let trickle = futures_util::stream::unfold(0, move |i| async move {
            (i < 6).then_some(())?;
            tokio::time::sleep(idle / 3).await;
            Some((Ok(b"data".to_vec()), i + 1))
        });
        let request = Client::new().put(&url).body(dog.body(trickle));
        let resp = dog.watch(request.send()).await.unwrap().unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        // Takes longer than IDLE_TIMEOUT to store the whole body before it answers (within RESPONSE_TIMEOUT)
        let busy = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", busy.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut sock, _) = busy.accept().await.unwrap();
            let mut seen = Vec::new();
            let mut buf = vec![0; 64 * 1024];
            while !seen.ends_with(b"0\r\n\r\n") {
                let n = sock.read(&mut buf).await.unwrap();
                assert!(n > 0);
                seen.extend_from_slice(&buf[..n]);
            }
            tokio::time::sleep(timeouts().0 * 2).await;
            sock.write_all(b"HTTP/1.1 201 Created\r\ncontent-length: 0\r\n\r\n")
                .await
                .unwrap();
        });
        let dog = Watchdog::new();
        let small = futures_util::stream::iter([Ok(b"data".to_vec())]);
        let request = Client::new().put(&url).body(dog.body(small));
        let resp = dog.watch(request.send()).await.unwrap().unwrap();
        assert_eq!(resp.status(), StatusCode::CREATED);
    }

    #[test]
    fn amz_date_and_iso8601_roundtrip() {
        assert_eq!(
            unix_secs_to_amz_date(0),
            ("19700101T000000Z".into(), "19700101".into())
        );
        assert_eq!(
            unix_secs_to_amz_date(1_700_000_000),
            ("20231114T221320Z".into(), "20231114".into())
        );
        assert_eq!(
            parse_iso8601_mtime("2023-11-14T22:13:20.000Z"),
            Some(1_700_000_000)
        );
        assert_eq!(parse_iso8601_mtime("invalid"), None);
    }

    #[test]
    fn parse_list_buckets_response() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<ListAllMyBucketsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Buckets>
    <Bucket>
      <Name>zeta-logs</Name>
      <CreationDate>2023-11-14T22:13:20.000Z</CreationDate>
    </Bucket>
    <Bucket>
      <Name>alpha-assets</Name>
      <CreationDate>2024-01-01T00:00:00Z</CreationDate>
    </Bucket>
  </Buckets>
</ListAllMyBucketsResult>"#;

        let entries = parse_list_buckets_xml(xml).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].name, "alpha-assets");
        assert_eq!(entries[0].path, "/alpha-assets");
        assert_eq!(entries[0].kind, EntryKind::Dir);
        assert_eq!(entries[1].name, "zeta-logs");
        assert_eq!(entries[1].mtime, Some(1_700_000_000));
    }

    #[test]
    fn parse_list_objects_v2_response() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>my-bucket</Name>
  <Prefix>docs/</Prefix>
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>tok123</NextContinuationToken>
  <Contents>
    <Key>docs/</Key>
    <LastModified>2023-11-14T22:13:20.000Z</LastModified>
    <Size>0</Size>
  </Contents>
  <Contents>
    <Key>docs/readme.md</Key>
    <LastModified>2023-11-14T22:13:20.000Z</LastModified>
    <Size>4096</Size>
  </Contents>
  <CommonPrefixes>
    <Prefix>docs/images/</Prefix>
  </CommonPrefixes>
</ListBucketResult>"#;

        let page = parse_list_objects_v2_xml(xml, "my-bucket", "docs/").unwrap();
        assert!(page.is_truncated);
        assert_eq!(page.next_continuation_token.as_deref(), Some("tok123"));
        assert_eq!(page.entries.len(), 2);

        let file = page
            .entries
            .iter()
            .find(|e| e.kind == EntryKind::File)
            .unwrap();
        assert_eq!(file.name, "readme.md");
        assert_eq!(file.path, "/my-bucket/docs/readme.md");
        assert_eq!(file.size, 4096);
        assert_eq!(file.mtime, Some(1_700_000_000));

        let dir = page
            .entries
            .iter()
            .find(|e| e.kind == EntryKind::Dir)
            .unwrap();
        assert_eq!(dir.name, "images");
        assert_eq!(dir.path, "/my-bucket/docs/images");
    }

    #[tokio::test]
    async fn rename_file_never_moves_a_same_named_folder() {
        let requests = Arc::new(StdMutex::new(Vec::<String>::new()));
        let log = requests.clone();
        let base = crate::net::http_stub(move |request| {
            log.lock().unwrap().push(request.to_owned());
            if request.starts_with("GET /bucket?") {
                (200, list_page("a/inner.txt", false))
            } else {
                // No ETag on HEAD: the file copy stops after its first request.
                (200, String::new())
            }
        })
        .await;
        let conn = Arc::new(stub_connection(&base));
        assert!(
            conn.rename("/bucket/a", "/bucket/b", false, &Op::silent())
                .await
                .is_err()
        );
        let requests = requests.lock().unwrap();
        assert_eq!(requests.len(), 1, "{requests:?}");
        assert!(requests[0].starts_with("HEAD /bucket/a "), "{requests:?}");
    }

    /// The file manager keys rows and the selection by path.
    #[tokio::test]
    async fn a_file_and_a_folder_of_one_name_have_different_paths() {
        let base = crate::net::http_stub(|_| {
            (
                200,
                "<ListBucketResult><Contents><Key>a</Key></Contents><CommonPrefixes><Prefix>a/</Prefix>\
                 </CommonPrefixes><CommonPrefixes><Prefix>b/</Prefix></CommonPrefixes></ListBucketResult>"
                    .into(),
            )
        })
        .await;
        let root = tempfile::tempdir().unwrap();
        let app = crate::term::testing::mock_app_at(root.path());
        app.manage(S3Manager::default());
        let conn = Arc::new(stub_connection(&base));
        let manager = app.state::<S3Manager>();
        manager.sessions.lock().unwrap().insert("s".into(), conn);
        let entries = s3_list(manager, "s".into(), "/bucket".into())
            .await
            .unwrap();
        let paths: Vec<_> = entries.iter().map(|e| (e.kind, e.path.as_str())).collect();
        assert_eq!(
            paths,
            [
                (EntryKind::Dir, "/bucket/a/"),
                (EntryKind::Dir, "/bucket/b"),
                (EntryKind::File, "/bucket/a"),
            ]
        );
    }

    /// Answers HEAD with `head` and everything else with an empty 200; returns its address and the requests in lower case.
    async fn head_stub(head: &'static str) -> (String, Arc<StdMutex<Vec<String>>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(StdMutex::new(Vec::new()));
        let log = seen.clone();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = vec![0; 16 * 1024];
                let mut n = 0;
                while !buf[..n].windows(4).any(|w| w == b"\r\n\r\n") {
                    n += sock.read(&mut buf[n..]).await.unwrap();
                }
                let request = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                let reply = if request.starts_with("head ") {
                    head
                } else {
                    "HTTP/1.1 200 OK\r\nconnection: close\r\ncontent-length: 0\r\n\r\n"
                };
                log.lock().unwrap().push(request);
                let _ = sock.write_all(reply.as_bytes()).await;
            }
        });
        (base, seen)
    }

    #[tokio::test]
    async fn saving_text_keeps_the_object_metadata() {
        const FOUND: &str = "HTTP/1.1 200 OK\r\nconnection: close\r\ncontent-length: 5\r\netag: \"e\"\r\n\
            content-type: text/html; charset=utf-8\r\ncache-control: max-age=60\r\ncontent-encoding: gzip\r\n\
            x-amz-meta-owner: alice  example\r\nx-amz-request-id: 1\r\n\r\n";
        const MISSING: &str =
            "HTTP/1.1 404 Not Found\r\nconnection: close\r\ncontent-length: 0\r\n\r\n";
        const BROKEN: &str = "HTTP/1.1 500 X\r\nconnection: close\r\ncontent-length: 0\r\n\r\n";
        for (head, saved, kept) in [
            (FOUND, true, true),
            (MISSING, true, false),
            (BROKEN, false, false),
        ] {
            let (base, seen) = head_stub(head).await;
            let root = tempfile::tempdir().unwrap();
            let app = crate::term::testing::mock_app_at(root.path());
            app.manage(S3Manager::default());
            let manager = app.state::<S3Manager>();
            let conn = Arc::new(stub_connection(&base));
            manager.sessions.lock().unwrap().insert("s".into(), conn);
            let result = s3_write_text(
                manager,
                "s".into(),
                "/bucket/index.html".into(),
                "<p>".into(),
            )
            .await;
            assert_eq!(result.is_ok(), saved, "{result:?}");
            let seen = seen.lock().unwrap();
            let put = seen
                .iter()
                .find(|r| r.starts_with("put /bucket/index.html "));
            assert_eq!(put.is_some(), saved);
            let Some(put) = put else { continue };
            for line in [
                "content-type: text/html; charset=utf-8\r\n",
                "cache-control: max-age=60\r\n",
                "x-amz-meta-owner: alice  example\r\n",
                "signedheaders=cache-control;content-type;host;x-amz-content-sha256;x-amz-date;x-amz-meta-owner,",
            ] {
                // A new object gets the type of its name.
                let kept = kept || line.starts_with("content-type");
                assert_eq!(put.contains(line), kept, "{line}: {put}");
            }
            // The saved text is not compressed, and other reply headers are not metadata.
            assert!(
                !put.contains("content-encoding") && !put.contains("request-id"),
                "{put}"
            );
        }
    }

    /// A copy over the single-request limit is assembled from parts: the metadata must be sent along.
    #[tokio::test]
    async fn multipart_copy_keeps_the_object_metadata() {
        let (base, seen) = head_stub(
            "HTTP/1.1 200 OK\r\nconnection: close\r\ncontent-length: 6000000000\r\netag: \"e\"\r\n\
             content-type: video/mp4\r\ncontent-encoding: br\r\n\r\n",
        )
        .await;
        let conn = Arc::new(stub_connection(&base));
        // The stub gives no upload id: the copy ends after its first request.
        assert!(
            conn.copy_object("bucket", "a.mp4", "bucket", "b.mp4", None)
                .await
                .is_err()
        );
        let seen = seen.lock().unwrap();
        let start = seen
            .iter()
            .find(|r| r.starts_with("post /bucket/b.mp4?uploads="))
            .unwrap();
        assert!(start.contains("content-type: video/mp4\r\n"), "{start}");
        assert!(start.contains("content-encoding: br\r\n"), "{start}");
    }

    #[test]
    fn list_objects_empty_segment_prefix_never_aliases_parent() {
        let xml = r#"<ListBucketResult>
  <CommonPrefixes><Prefix>a//</Prefix></CommonPrefixes>
  <CommonPrefixes><Prefix>a/b/</Prefix></CommonPrefixes>
</ListBucketResult>"#;
        let page = parse_list_objects_v2_xml(xml, "my-bucket", "a/").unwrap();
        let paths: Vec<_> = page.entries.iter().map(|e| e.path.as_str()).collect();
        assert_eq!(paths, vec!["/my-bucket/a/b"]);

        let root = r#"<ListBucketResult>
  <CommonPrefixes><Prefix>//</Prefix></CommonPrefixes>
</ListBucketResult>"#;
        let page = parse_list_objects_v2_xml(root, "my-bucket", "").unwrap();
        assert!(page.entries.is_empty(), "{:?}", page.entries);
    }

    #[test]
    fn path_splitting() {
        assert_eq!(split_s3_path("/").unwrap(), (None, String::new()));
        assert_eq!(split_s3_path("").unwrap(), (None, String::new()));
        assert_eq!(
            split_s3_path("/my-bucket").unwrap(),
            (Some("my-bucket".into()), String::new())
        );
        assert_eq!(
            split_s3_path("/my-bucket/a/b/c.txt").unwrap(),
            (Some("my-bucket".into()), "a/b/c.txt".into())
        );
        for bad in [
            "/my-bucket/../etc/passwd",
            "/my-bucket/./file",
            "/my-bucket/dir/./file",
            "/my-bucket/.",
            "/my-bucket/..",
        ] {
            assert_eq!(
                split_s3_path(bad).unwrap_err(),
                "err.fs.invalidPath",
                "{bad}"
            );
        }
        assert!(split_s3_path("/my-bucket/bad\0key").is_err());
        let cfg = S3ConfigInternal {
            endpoint: Url::parse("http://127.0.0.1").unwrap(),
            region: "us-east-1".into(),
            access_key: "AKIDEXAMPLE".into(),
            secret_key: Zeroizing::new("secret".into()),
            session_token: None,
            bucket: None,
            path_style: true,
        };
        // Keys from listings/internal callers are refused too, never URL-normalized to another object.
        for bad in ["a/./b", "a/../b", "./a", "a/."] {
            assert_eq!(
                build_request_target(&cfg, Some("bucket"), bad, &[]).unwrap_err(),
                "err.fs.invalidPath",
                "{bad}"
            );
        }
    }

    #[test]
    fn wrong_root_xml_is_not_an_empty_listing() {
        let err = parse_list_objects_v2_xml(
            "<Error><Code>AccessDenied</Code><Message>login required</Message></Error>",
            "b",
            "",
        )
        .unwrap_err();
        assert!(err.contains("login required"), "{err}");
        assert!(parse_list_objects_v2_xml("<html/>", "b", "").is_err());
        assert!(parse_list_objects_v2_xml("", "b", "").is_err());
        assert!(
            parse_list_objects_v2_xml("<ListBucketResult/>", "b", "")
                .unwrap()
                .entries
                .is_empty()
        );

        let err = parse_list_buckets_xml(
            "<Error><Code>AccessDenied</Code><Message>login required</Message></Error>",
        )
        .unwrap_err();
        assert!(err.contains("login required"), "{err}");
        assert!(parse_list_buckets_xml("<html/>").is_err());
        assert!(parse_list_buckets_xml("").is_err());
        assert!(
            parse_list_buckets_xml("<ListAllMyBucketsResult/>")
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn creating_a_bucket_sends_the_region_outside_us_east_1() {
        for (region, expects_body) in [("us-east-1", false), ("eu-west-1", true)] {
            let requests = Arc::new(StdMutex::new(Vec::new()));
            let log = requests.clone();
            let base = crate::net::http_stub(move |request| {
                log.lock().unwrap().push(request.to_owned());
                (200, String::new())
            })
            .await;
            let root = tempfile::tempdir().unwrap();
            let app = crate::term::testing::mock_app_at(root.path());
            app.manage(S3Manager::default());
            let mut conn = stub_connection(&base);
            conn.cfg.region = region.into();
            app.state::<S3Manager>()
                .sessions
                .lock()
                .unwrap()
                .insert("s".into(), Arc::new(conn));
            s3_mkdir(app.state(), "s".into(), "/newbucket".into())
                .await
                .unwrap();
            let requests = requests.lock().unwrap();
            assert!(requests[0].starts_with("PUT /newbucket "), "{requests:?}");
            assert_eq!(
                requests[0].contains("<LocationConstraint>eu-west-1</LocationConstraint>"),
                expects_body,
                "{requests:?}"
            );
            assert_eq!(
                requests[0].contains("content-type: application/xml\r\n"),
                expects_body,
                "{requests:?}"
            );
        }
    }

    #[tokio::test]
    async fn a_key_starting_with_a_slash_keeps_its_leading_slash_in_the_request() {
        let requests = Arc::new(StdMutex::new(Vec::new()));
        let log = requests.clone();
        let base = crate::net::http_stub(move |request| {
            log.lock().unwrap().push(request.to_owned());
            (204, String::new())
        })
        .await;
        let conn = stub_connection(&base);
        assert_eq!(
            split_s3_path("/bucket//file").unwrap(),
            (Some("bucket".into()), "/file".into())
        );
        // The listing of a key named `/file` has the virtual path `/bucket//file`.
        conn.delete_object("bucket", "/file").await.unwrap();
        conn.delete_object("bucket", "file").await.unwrap();
        let requests = requests.lock().unwrap();
        assert!(
            requests[0].starts_with("DELETE /bucket//file "),
            "{requests:?}"
        );
        assert!(
            requests[1].starts_with("DELETE /bucket/file "),
            "{requests:?}"
        );
    }

    #[test]
    fn path_splitting_keeps_spaces_in_object_names() {
        assert_eq!(
            split_s3_path("/my-bucket/dir/report.txt ").unwrap(),
            (Some("my-bucket".into()), "dir/report.txt ".into())
        );
        assert_eq!(
            split_s3_path("/my-bucket/ logs ").unwrap(),
            (Some("my-bucket".into()), " logs ".into())
        );
        assert_eq!(clean_virtual_path("/ notes.txt/").unwrap(), " notes.txt");
    }

    #[tokio::test]
    async fn read_bytes_returns_base64_for_binary_and_honors_the_cap() {
        let base = crate::net::http_stub(|head| {
            if head.starts_with("GET /bucket/img.png ") {
                (
                    200,
                    String::from_utf8(vec![0, b'P', b'N', b'G', 127]).unwrap(),
                )
            } else {
                (200, "x".repeat(TEXT_LIMIT as usize + 1))
            }
        })
        .await;
        let root = tempfile::tempdir().unwrap();
        let app = crate::term::testing::mock_app_at(root.path());
        app.manage(S3Manager::default());
        app.state::<S3Manager>()
            .sessions
            .lock()
            .unwrap()
            .insert("s".into(), Arc::new(stub_connection(&base)));
        let bytes = s3_read_bytes(app.state(), "s".into(), "/bucket/img.png".into())
            .await
            .unwrap();
        assert_eq!(bytes, STANDARD.encode([0, b'P', b'N', b'G', 127]));
        assert_eq!(
            s3_read_bytes(app.state(), "s".into(), "/bucket/big.bin".into()).await,
            Err("err.sftp.tooBig".into())
        );
        assert_eq!(
            s3_read_bytes(app.state(), "s".into(), "/bucket/./img.png".into()).await,
            Err("err.fs.invalidPath".into())
        );
        assert_eq!(
            s3_read_bytes(app.state(), "s".into(), "/bucket".into()).await,
            Err("err.fs.invalidPath".into())
        );
    }

    #[test]
    fn connect_result_json_shape() {
        let ok = serde_json::to_value(S3ConnectResult::Connected {
            conn_id: "c1".into(),
        })
        .unwrap();
        assert_eq!(
            ok,
            serde_json::json!({ "status": "connected", "connId": "c1" })
        );

        let need = serde_json::to_value(S3ConnectResult::NeedSecret).unwrap();
        assert_eq!(need, serde_json::json!({ "status": "needSecret" }));

        let fail = serde_json::to_value(S3ConnectResult::AuthFailed {
            message: "bad key".into(),
        })
        .unwrap();
        assert_eq!(
            fail,
            serde_json::json!({ "status": "authFailed", "message": "bad key" })
        );
    }

    #[tokio::test]
    async fn multipart_copy_completes_or_aborts_on_embedded_error() {
        const PART: u64 = 64 * 1024 * 1024;
        for fail in [false, true] {
            let requests = Arc::new(StdMutex::new(Vec::new()));
            let log = requests.clone();
            let aborted = Arc::new(tokio::sync::Notify::new());
            let signal = aborted.clone();
            let base = crate::net::http_stub(move |request| {
                log.lock().unwrap().push(request.to_owned());
                let body = if request.starts_with("POST /bucket/key?uploads=") {
                    "<InitiateMultipartUploadResult><UploadId>a+b</UploadId></InitiateMultipartUploadResult>"
                } else if request.starts_with("PUT /bucket/key?partNumber=1&") {
                    "<CopyPartResult><ETag>\"one\"</ETag></CopyPartResult>"
                } else if request.starts_with("PUT /bucket/key?partNumber=2&") {
                    "<CopyPartResult><ETag>\"two\"</ETag></CopyPartResult>"
                } else if request.starts_with("POST /bucket/key?uploadId=") {
                    if fail {
                        "<Error><Code>InvalidPart</Code><Message>bad part</Message></Error>"
                    } else {
                        "<CompleteMultipartUploadResult><ETag>\"final\"</ETag></CompleteMultipartUploadResult>"
                    }
                } else if request.starts_with("DELETE /bucket/key?uploadId=") {
                    signal.notify_one();
                    return (204, String::new());
                } else {
                    return (400, String::new());
                };
                (200, body.into())
            })
            .await;
            let result = Arc::new(stub_connection(&base))
                .multipart(
                    "bucket",
                    "key",
                    PART + 1,
                    PartSource::<tauri::Wry>::Copy {
                        source: "/src/obj",
                        etag: "\"src\"",
                        metadata: &[],
                    },
                )
                .await;
            if fail {
                assert!(result.unwrap_err().contains("bad part"));
                tokio::time::timeout(Duration::from_secs(2), aborted.notified())
                    .await
                    .unwrap();
            } else {
                result.unwrap();
            }
            let mut requests = requests.lock().unwrap();
            assert_eq!(requests.len(), if fail { 5 } else { 4 });
            // The two parts are copied at the same time.
            requests[1..3].sort();
            assert!(requests[0].starts_with("POST /bucket/key?uploads= "));
            for (i, range) in [(1, "0-67108863"), (2, "67108864-67108864")] {
                let request = &requests[i];
                assert!(
                    request.starts_with(&format!("PUT /bucket/key?partNumber={i}&uploadId=a%2Bb "))
                );
                assert!(request.contains("x-amz-copy-source: /src/obj\r\n"));
                assert!(request.contains("x-amz-copy-source-if-match: \"src\"\r\n"));
                assert!(request.contains(&format!("x-amz-copy-source-range: bytes={range}\r\n")));
            }
            assert!(requests[3].starts_with("POST /bucket/key?uploadId=a%2Bb "));
            if fail {
                assert!(requests[4].starts_with("DELETE /bucket/key?uploadId=a%2Bb "));
            }
        }
    }

    #[test]
    fn aws_hosts_follow_the_bucket_region() {
        let host = |h: &str| aws_region_host(h, "us-east-1", "eu-central-1");
        let eu = Some("s3.eu-central-1.amazonaws.com".to_string());
        assert_eq!(host("s3.amazonaws.com"), eu);
        assert_eq!(host("s3.us-east-1.amazonaws.com"), eu);
        assert_eq!(
            host("s3.dualstack.us-east-1.amazonaws.com").as_deref(),
            Some("s3.dualstack.eu-central-1.amazonaws.com")
        );
        assert_eq!(host("minio.example.com"), None);
    }

    /// Answers requests with raw replies (headers included), one connection each.
    async fn raw_stub(
        reply: impl Fn(&str) -> String + Send + Sync + 'static,
    ) -> (String, Arc<StdMutex<Vec<String>>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (seen, reply) = (Arc::new(StdMutex::new(Vec::new())), Arc::new(reply));
        let log = seen.clone();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let (log, reply) = (log.clone(), reply.clone());
                tokio::spawn(async move {
                    let mut head = Vec::new();
                    while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                        let mut byte = [0u8];
                        if sock.read_exact(&mut byte).await.is_err() {
                            return;
                        }
                        head.push(byte[0]);
                    }
                    let head = String::from_utf8(head).unwrap();
                    let length = head.lines().find_map(|l| {
                        let (name, value) = l.split_once(": ")?;
                        name.eq_ignore_ascii_case("content-length")
                            .then(|| value.parse::<usize>().unwrap())
                    });
                    let mut body = vec![0; length.unwrap_or(0)];
                    sock.read_exact(&mut body).await.unwrap();
                    let request = format!("{head}{}", String::from_utf8_lossy(&body));
                    log.lock().unwrap().push(request.clone());
                    let _ = sock.write_all(reply(&request).as_bytes()).await;
                });
            }
        });
        (base, seen)
    }

    const OK: &str =
        "HTTP/1.1 200 OK\r\nETag: \"e\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

    #[tokio::test]
    async fn a_bucket_in_another_region_is_asked_again_there() {
        let (base, seen) = raw_stub(|request| {
            if request.contains("/eu-central-1/s3/") {
                OK.into()
            } else {
                "HTTP/1.1 400 Bad Request\r\nx-amz-bucket-region: eu-central-1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into()
            }
        })
        .await;
        let conn = stub_connection(&base);
        for requests in [2, 3] {
            let resp = conn
                .send_bytes(Method::HEAD, Some("bucket"), "a", &[], &[], vec![])
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            // The second time the region is known.
            assert_eq!(seen.lock().unwrap().len(), requests);
        }
    }

    #[tokio::test]
    async fn an_upload_part_is_sent_again_and_counted_once() {
        let tries = AtomicU64::new(0);
        let (base, seen) = raw_stub(move |request| {
            match (
                request.contains("hello"),
                tries.fetch_add(1, Ordering::Relaxed),
            ) {
                (true, 0) => {
                    "HTTP/1.1 500 X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into()
                }
                // The connection drops without a reply.
                (true, 1) => String::new(),
                _ => OK.into(),
            }
        })
        .await;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("f.html");
        std::fs::write(&path, "--hello--").unwrap();
        let app = crate::term::testing::mock_app_at(dir.path());
        app.manage(SftpState::default());
        let mut upload = UploadFile {
            path: &path,
            size: 9,
            modified: std::fs::metadata(&path).unwrap().modified().ok(),
            app: app.handle(),
            id: "t",
            name: "f.html",
            sent: Arc::default(),
        };
        let conn = stub_connection(&base);
        let headers = [("content-type", "text/html")];
        let resp = conn
            .send_stream("bucket", "f.html", &[], &headers, &upload, 2, 5)
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(upload.sent.bytes.load(Ordering::Relaxed), 5);
        {
            let seen = seen.lock().unwrap();
            assert_eq!(seen.len(), 3);
            assert!(
                seen.iter().all(|r| r.ends_with("\r\n\r\nhello")),
                "{seen:?}"
            );
            assert!(seen[2].contains("content-type: text/html\r\n"));
        }
        // Another file under the name: its parts do not mix with the ones sent before.
        upload.size = 8;
        let changed = conn
            .send_stream("bucket", "f.html", &[], &[], &upload, 0, 5)
            .await;
        assert_eq!(changed.err().as_deref(), Some("err.fs.sourceChanged"));
    }

    #[tokio::test]
    async fn uploads_keep_the_objects_metadata_or_guess_its_type() {
        let (base, _) = raw_stub(|request| {
            if request.starts_with("HEAD /bucket/old") {
                "HTTP/1.1 200 OK\r\nContent-Type: text/x-own\r\nCache-Control: no-store\r\nContent-Encoding: br\r\nx-amz-meta-a: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into()
            } else {
                "HTTP/1.1 404 X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into()
            }
        })
        .await;
        let conn = stub_connection(&base);
        let local = Path::new("/nonexistent");
        let mut kept = conn
            .upload_metadata("bucket", "old.html", local, false)
            .await
            .unwrap();
        kept.sort();
        let kept: Vec<_> = kept.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        assert_eq!(
            kept,
            [
                ("cache-control", "no-store"),
                ("content-type", "text/x-own"),
                ("x-amz-meta-a", "1")
            ]
        );
        let new = conn
            .upload_metadata("bucket", "a/new.HTML", local, false)
            .await;
        assert_eq!(
            new.unwrap(),
            [(
                "content-type".into(),
                "text/html; charset=utf-8".to_string()
            )]
        );
        assert_eq!(content_type("a.b/README"), None);
    }

    /// A folder rename that fails half-way deletes its copies and leaves the source alone.
    #[tokio::test]
    async fn a_failed_folder_rename_is_undone() {
        let (base, seen) = raw_stub(|request| {
            let xml = |status: &str, body: &str| {
                format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
            };
            if request.starts_with("GET /bucket?") && request.contains("prefix=a%2F") {
                xml("200 OK", "<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>a/1</Key></Contents><Contents><Key>a/2</Key></Contents></ListBucketResult>")
            } else if request.starts_with("GET /bucket?") {
                xml("200 OK", "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>")
            } else if request.starts_with("HEAD ") {
                "HTTP/1.1 200 OK\r\nETag: \"e\"\r\nContent-Length: 1\r\nConnection: close\r\n\r\n".into()
            } else if request.starts_with("PUT /bucket/b/1 ") {
                xml("200 OK", "<CopyObjectResult><ETag>x</ETag></CopyObjectResult>")
            } else if request.starts_with("PUT /bucket/b/2 ") {
                std::thread::sleep(Duration::from_millis(100));
                xml("403 X", "<Error><Code>AccessDenied</Code></Error>")
            } else {
                xml("200 OK", "<DeleteResult/>")
            }
        })
        .await;
        let conn = Arc::new(stub_connection(&base));
        let e = conn
            .rename("/bucket/a", "/bucket/b", true, &Op::silent())
            .await;
        assert!(e.unwrap_err().starts_with("err.ftp.denied|"));
        let seen = seen.lock().unwrap();
        let deletes: Vec<_> = seen.iter().filter(|r| r.starts_with("POST ")).collect();
        assert_eq!(deletes.len(), 1, "{seen:?}");
        assert!(deletes[0].contains("<Key>b/1</Key>") && !deletes[0].contains("<Key>a/"));
    }

    /// The listing already told size and ETag; a busy server costs a wait, not the whole rename.
    #[tokio::test]
    async fn a_folder_rename_copies_without_asking_and_tries_again() {
        let tries = AtomicU64::new(0);
        let (base, seen) = raw_stub(move |request| {
            let xml = |status: &str, body: &str| {
                format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
            };
            if request.starts_with("GET /bucket?") && request.contains("prefix=a%2F") {
                let entry = |key: &str| format!("<Contents><Key>{key}</Key><ETag>&quot;v1&quot;</ETag><Size>3</Size></Contents>");
                xml("200 OK", &format!("<ListBucketResult><IsTruncated>false</IsTruncated>{}{}</ListBucketResult>", entry("a/1"), entry("a/2")))
            } else if request.starts_with("GET /bucket?") {
                assert!(request.contains("max-keys=1&"));
                xml("200 OK", "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>")
            } else if request.starts_with("HEAD ") {
                "HTTP/1.1 200 OK\r\nETag: \"v2\"\r\nContent-Length: 4\r\nConnection: close\r\n\r\n".into()
            } else if request.starts_with("PUT /bucket/b/1 ") {
                match tries.fetch_add(1, Ordering::Relaxed) {
                    0 => xml("500 X", ""),
                    1 => xml("200 OK", "<Error><Code>InternalError</Code></Error>"),
                    2 => String::new(),
                    _ => xml("200 OK", "<CopyObjectResult><ETag>x</ETag></CopyObjectResult>"),
                }
            } else if request.starts_with("PUT /bucket/b/2 ") && request.contains("if-match: \"v1\"") {
                // Changed since the listing
                xml("412 X", "<Error><Code>PreconditionFailed</Code></Error>")
            } else if request.starts_with("PUT /bucket/b/2 ") {
                xml("200 OK", "<CopyObjectResult><ETag>x</ETag></CopyObjectResult>")
            } else {
                xml("200 OK", "<DeleteResult/>")
            }
        })
        .await;
        let conn = Arc::new(stub_connection(&base));
        conn.rename("/bucket/a", "/bucket/b", true, &Op::silent())
            .await
            .unwrap();
        let seen = seen.lock().unwrap();
        let count = |start: &str| seen.iter().filter(|r| r.starts_with(start)).count();
        assert_eq!(count("PUT /bucket/b/1 "), 4);
        assert_eq!((count("HEAD /bucket/a/2 "), count("HEAD ")), (1, 1));
        let last = seen.last().unwrap();
        assert!(last.contains("<Key>a/1</Key>") && last.contains("<Key>a/2</Key>"));
    }

    #[tokio::test]
    async fn a_server_without_batch_delete_gets_single_ones() {
        let (base, seen) = raw_stub(|request| {
            let status = if request.starts_with("POST ") {
                "501 X"
            } else {
                "204 X"
            };
            format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        })
        .await;
        let keys: Vec<_> = (0..1100).map(|i| format!("k{i}")).collect();
        stub_connection(&base)
            .delete_many("bucket", &keys, &Op::silent())
            .await
            .unwrap();
        let seen = seen.lock().unwrap();
        assert_eq!(seen.iter().filter(|r| r.starts_with("POST ")).count(), 1);
        assert_eq!(seen.len(), 1101);
    }

    /// The whole file is on the server when an upload is completed: a lost reply must not send it again.
    #[tokio::test]
    async fn completing_an_upload_survives_a_lost_reply() {
        let sum = |text: &str| {
            use md5::Digest as _;
            let hex = md5::Md5::digest(text.as_bytes());
            hex.iter().map(|b| format!("{b:02x}")).collect::<String>()
        };
        let part = format!("\"{}\"", sum("part"));
        let object = multipart_etag(std::slice::from_ref(&part)).unwrap();
        for (etag, stored) in [(object.as_str(), true), ("other-1", false)] {
            let (tag, etag) = (part.clone(), etag.to_owned());
            let tries = AtomicU64::new(0);
            let (base, seen) = raw_stub(move |request| {
                let reply = |status: &str, body: &str| {
                    format!("HTTP/1.1 {status}\r\nETag: \"{etag}\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
                };
                if request.starts_with("POST /bucket/key?uploads=") {
                    reply("200 OK", "<InitiateMultipartUploadResult><UploadId>u</UploadId></InitiateMultipartUploadResult>")
                } else if request.starts_with("PUT ") {
                    reply("200 OK", &format!("<CopyPartResult><ETag>{tag}</ETag></CopyPartResult>"))
                } else if request.starts_with("POST ") {
                    match tries.fetch_add(1, Ordering::Relaxed) {
                        0 => String::new(),
                        1 => reply("200 OK", "<Error><Code>InternalError</Code></Error>"),
                        _ => reply("404 X", "<Error><Code>NoSuchUpload</Code></Error>"),
                    }
                } else {
                    reply("200 OK", "")
                }
            })
            .await;
            let source = PartSource::<tauri::Wry>::Copy {
                source: "/src/obj",
                etag: "\"src\"",
                metadata: &[],
            };
            let result = Arc::new(stub_connection(&base))
                .multipart("bucket", "key", 5, source)
                .await;
            assert_eq!(result.is_ok(), stored, "{result:?}");
            let seen = seen.lock().unwrap();
            let completes = seen
                .iter()
                .filter(|r| r.starts_with("POST /bucket/key?uploadId="))
                .count();
            assert_eq!(completes, 3);
        }
    }

    #[tokio::test]
    async fn a_new_object_is_uploaded_without_asking_for_the_old_one() {
        let (base, seen) = raw_stub(|_| OK.into()).await;
        let metadata = stub_connection(&base)
            .upload_metadata("bucket", "a.txt", Path::new("/nonexistent"), true)
            .await
            .unwrap();
        assert_eq!(metadata[0].1, "text/plain; charset=utf-8");
        assert!(seen.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_gzipped_listing_is_unpacked_up_to_the_limit() {
        use std::io::Write as _;
        use tokio::io::AsyncWriteExt as _;
        for (size, fits) in [(1000, true), (LISTING_LIMIT as usize + 1, false)] {
            let mut packed =
                flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
            packed.write_all("a".repeat(size).as_bytes()).unwrap();
            let packed = packed.finish().unwrap();
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            tokio::spawn(async move {
                let (mut sock, _) = listener.accept().await.unwrap();
                let _ = sock.read(&mut [0; 4096]).await;
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\n\r\n",
                    packed.len()
                );
                sock.write_all(head.as_bytes()).await.unwrap();
                sock.write_all(&packed).await.unwrap();
            });
            let resp = stub_connection(&url).client.get(&url).send().await.unwrap();
            let text = read_listing(resp, "S3").await;
            assert_eq!(text.as_ref().map(String::len).ok(), fits.then_some(size));
            assert!(fits || text.unwrap_err() == "err.sftp.tooBig");
        }
    }

    /// Cancelled while the server copies: the copy it still finishes is deleted too, and no other one starts.
    #[tokio::test]
    async fn a_cancelled_folder_rename_leaves_no_copies() {
        let op = Arc::new(Op::silent());
        let cancel = op.cancel_signal().clone();
        let (base, seen) = raw_stub(move |request| {
            let xml = |body: &str| {
                format!("HTTP/1.1 200 OK\r\nETag: \"e\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
            };
            if request.starts_with("GET /bucket?") && request.contains("prefix=a%2F") {
                let keys: String = (10..60).map(|i| format!("<Contents><Key>a/{i}</Key></Contents>")).collect();
                xml(&format!("<ListBucketResult><IsTruncated>false</IsTruncated>{keys}</ListBucketResult>"))
            } else if request.starts_with("GET /bucket?") {
                xml("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>")
            } else if request.starts_with("HEAD ") {
                "HTTP/1.1 200 OK\r\nETag: \"e\"\r\nContent-Length: 1\r\nConnection: close\r\n\r\n".into()
            } else if request.starts_with("PUT ") {
                cancel.send_replace(true);
                xml("<CopyObjectResult><ETag>x</ETag></CopyObjectResult>")
            } else {
                xml("<DeleteResult/>")
            }
        })
        .await;
        let conn = Arc::new(stub_connection(&base));
        let e = conn.rename("/bucket/a", "/bucket/b", true, &op).await;
        assert_eq!(e.unwrap_err(), crate::ops::CANCELLED);
        let seen = seen.lock().unwrap();
        let copies = seen.iter().filter(|r| r.starts_with("PUT ")).count();
        assert!((1..=PARALLEL_COPIES).contains(&copies), "{copies}");
        let last = seen.last().unwrap();
        assert!(last.starts_with("POST ") && !last.contains("<Key>a/"));
        assert_eq!(last.matches("<Key>b/").count(), copies);
    }

    #[test]
    fn unfinished_uploads_are_remembered_until_aborted() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("s3-uploads.json");
        let upload = |id: &str| StartedUpload {
            endpoint: "https://s3.example.com/".into(),
            bucket: "b".into(),
            key: "k".into(),
            id: id.into(),
        };
        let log = UploadLog::default();
        log.open(file.clone());
        log.started(&upload("1"));
        log.started(&upload("2"));
        log.ended(&upload("1"), true);
        // Running uploads are nobody else's to abort.
        assert!(log.abandoned("https://s3.example.com/").is_empty());

        let next_run = UploadLog::default();
        next_run.open(file.clone());
        assert_eq!(next_run.abandoned("https://s3.example.com/"), [upload("2")]);
        assert!(next_run.abandoned("https://other.example.com/").is_empty());
        next_run.ended(&upload("2"), true);
        assert!(!file.exists());
    }

    #[test]
    fn an_ipv6_endpoint_gets_path_style_urls() {
        let mut conn = stub_connection("http://[::1]:9000");
        conn.cfg.path_style = false;
        let (url, host, _) = build_request_target(&conn.cfg, Some("bucket"), "a b", &[]).unwrap();
        assert_eq!(url.as_str(), "http://[::1]:9000/bucket/a%20b");
        assert_eq!(host, "[::1]:9000");
    }

    /// Without its metadata known, an upload would silently drop the type and caching of the object it replaces.
    #[tokio::test]
    async fn an_upload_stops_when_the_old_metadata_cannot_be_read() {
        let (base, _) =
            raw_stub(|_| "HTTP/1.1 500 X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into())
                .await;
        let conn = stub_connection(&base);
        let err = conn
            .upload_metadata("bucket", "old.html", Path::new("/nonexistent"), false)
            .await
            .unwrap_err();
        assert!(err.starts_with("err.ftp.serverError|"), "{err}");
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_download_never_replaces_the_file_windows_would_shorten_its_name_to() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "old").unwrap();
        for name in ["a.txt.", "a.txt ", "a.txt:b"] {
            let body = futures_util::stream::iter([Ok::<_, std::io::Error>(b"new".to_vec())]);
            let local = dir.path().join(name);
            let err = download_to_file(body, 3, None, &local, &Limiter::default(), |_, _| {})
                .await
                .unwrap_err();
            assert!(err.starts_with("err.fs.unsafeName|"), "{err}");
        }
        assert_eq!(std::fs::read(dir.path().join("a.txt")).unwrap(), b"old");
    }

    /// 20 MiB whose bytes tell their place. Built once: it takes long enough to stall another download of the same test.
    static LARGE_OBJECT: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
        (0..20 * 1024 * 1024 / 8)
            .map(|i| format!("{i:08}"))
            .collect()
    });

    /// At the end of a reply: the server sends no more, but the request keeps its slot until the client gives it up.
    const HANG: &str = "HANG";

    /// A slow server with `LARGE_OBJECT` that answers `refusal` to more than `connections` requests at a time; `range`
    /// may answer a range request itself (its last argument: how many other requests are being answered).
    async fn ranged_server(
        connections: usize,
        refusal: &'static str,
        range: impl Fn(u64, u64, usize) -> Option<String> + Send + Sync + 'static,
    ) -> (
        String,
        Arc<StdMutex<Vec<String>>>,
        Arc<tokio::sync::Semaphore>,
    ) {
        PATIENT.set(true);
        let object = LARGE_OBJECT.as_str();
        let reply = Arc::new(move |request: &str, others: usize| {
            let header = |name: &str| request.lines().find_map(|l| l.strip_prefix(name));
            let Some((from, to)) = header("range: bytes=").and_then(|r| r.split_once('-')) else {
                return format!(
                    "HTTP/1.1 200 OK\r\nETag: \"v1\"\r\nAccept-Ranges: bytes\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{object}",
                    object.len()
                );
            };
            assert_eq!(header("if-match: "), Some("\"v1\""));
            let (from, to): (u64, u64) = (from.parse().unwrap(), to.parse().unwrap());
            range(from, to, others).unwrap_or_else(|| {
                format!(
                    "HTTP/1.1 206 X\r\nContent-Range: bytes {from}-{to}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    object.len(),
                    to - from + 1,
                    &object[from as usize..=to as usize]
                )
            })
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(StdMutex::new(Vec::new()));
        let slots = Arc::new(tokio::sync::Semaphore::new(connections));
        let (log, places) = (seen.clone(), slots.clone());
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let (log, slots, reply) = (log.clone(), places.clone(), reply.clone());
                tokio::spawn(async move {
                    let mut head = Vec::new();
                    while !head.ends_with(b"\r\n\r\n") {
                        let Ok(byte) = sock.read_u8().await else {
                            return;
                        };
                        head.push(byte);
                    }
                    let head = String::from_utf8(head).unwrap();
                    log.lock().unwrap().push(head.clone());
                    let slot = slots.try_acquire();
                    let text = if slot.is_ok() {
                        reply(&head, connections - 1 - slots.available_permits())
                    } else {
                        format!(
                            "HTTP/1.1 {refusal}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        )
                    };
                    let sent = text.strip_suffix(HANG).unwrap_or(&text);
                    // One range takes longer than all retries of `upload_retries` in a test.
                    for (i, piece) in sent.as_bytes().chunks(64 * 1024).enumerate() {
                        // A short reply gives its slot back at once.
                        if i > 0 {
                            tokio::time::sleep(Duration::from_millis(3)).await;
                        }
                        if sock.write_all(piece).await.is_err() {
                            return;
                        }
                    }
                    if text.ends_with(HANG) {
                        let _ = sock.read_u8().await;
                    }
                });
            }
        });
        (base, seen, slots)
    }

    /// Accepts the range, but sends none of its bytes.
    fn hanging_range(from: u64, to: u64) -> String {
        format!(
            "HTTP/1.1 206 X\r\nContent-Range: bytes {from}-{to}/20971520\r\nContent-Length: {}\r\n\r\n{HANG}",
            to - from + 1
        )
    }

    /// Downloads the object of a `ranged_server`; also tells if the file is the whole object.
    async fn download_large(base: &str) -> (CmdResult<()>, bool) {
        download_limited(base, 0).await
    }

    async fn download_limited(base: &str, rate: u64) -> (CmdResult<()>, bool) {
        let dir = tempfile::tempdir().unwrap();
        let app = crate::term::testing::mock_app_at(dir.path());
        app.manage(S3Manager::default());
        app.manage(SftpState::default());
        app.state::<SftpState>().down_limit.set(rate);
        let conn = Arc::new(stub_connection(base));
        let manager = app.state::<S3Manager>();
        manager.sessions.lock().unwrap().insert("s".into(), conn);
        let local = dir.path().join("big");
        std::fs::write(&local, "old").unwrap();
        let result = s3_download(
            app.handle().clone(),
            app.state(),
            app.state(),
            "s".into(),
            "/bucket/big".into(),
            local.to_string_lossy().into_owned(),
            "t".into(),
        )
        .await;
        assert!(part_files(dir.path()).is_empty());
        let stored = std::fs::read(&local).unwrap();
        assert!(result.is_ok() || stored == b"old");
        (result, stored == LARGE_OBJECT.as_bytes())
    }

    async fn ranged_download(
        connections: usize,
        refusal: &'static str,
        range: impl Fn(u64, u64, usize) -> Option<String> + Send + Sync + 'static,
    ) -> (CmdResult<()>, bool, Vec<String>) {
        let (base, seen, _) = ranged_server(connections, refusal, range).await;
        let (result, whole) = download_large(&base).await;
        let range = |r: &String| {
            let line = r.lines().find_map(|l| l.strip_prefix("range: bytes="))?;
            Some(line.to_owned())
        };
        let ranges = seen.lock().unwrap().iter().filter_map(range).collect();
        (result, whole, ranges)
    }

    /// The third range is cut half-way the first time: only its rest is asked for again.
    #[tokio::test]
    async fn a_large_download_joins_ranges_and_repeats_the_rest_of_a_cut_one() {
        let cut = std::sync::atomic::AtomicBool::new(false);
        let (result, whole, mut ranges) = ranged_download(9, "", move |from, to, _| {
            let first = from == 2 * RANGE_SIZE && !cut.swap(true, Ordering::Relaxed);
            first.then(|| {
                let half: String = (from / 8..(from + RANGE_SIZE / 2) / 8)
                    .map(|i| format!("{i:08}"))
                    .collect();
                format!(
                    "HTTP/1.1 206 X\r\nContent-Range: bytes {from}-{to}/20971520\r\nContent-Length: {RANGE_SIZE}\r\nConnection: close\r\n\r\n{half}"
                )
            })
        })
        .await;
        result.unwrap();
        assert!(whole);
        ranges.sort();
        assert_eq!(
            ranges,
            [
                "10485760-12582911",
                "12582912-16777215",
                "16777216-20971519",
                "4194304-8388607",
                "8388608-12582911"
            ]
        );
    }

    /// With a speed limit one connection reads the file; after a cut only the rest is asked for.
    #[tokio::test]
    async fn a_limited_download_goes_on_after_a_cut() {
        const CUT: usize = 5 * 1024 * 1024;
        let object = LARGE_OBJECT.as_str();
        let (base, seen) = raw_stub(move |request| {
            let range = request.lines().find_map(|l| l.strip_prefix("range: bytes="));
            let Some((from, to)) = range.and_then(|r| r.split_once('-')) else {
                return format!(
                    "HTTP/1.1 200 OK\r\nETag: \"v1\"\r\nAccept-Ranges: bytes\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    object.len(),
                    &object[..CUT]
                );
            };
            let (from, to): (usize, usize) = (from.parse().unwrap(), to.parse().unwrap());
            format!(
                "HTTP/1.1 206 X\r\nContent-Range: bytes {from}-{to}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                object.len(),
                to - from + 1,
                &object[from..=to]
            )
        })
        .await;
        let (result, whole) = download_limited(&base, 9_900_000).await;
        result.unwrap();
        assert!(whole);
        let seen = seen.lock().unwrap();
        assert!(!seen[0].contains("range: "));
        assert!(
            seen[1].contains("range: bytes=5242880-8388607\r\n"),
            "{seen:?}"
        );
        // One after the other
        assert!(seen[2].contains("range: bytes=8388608-12582911\r\n"));
        assert_eq!(seen.len(), 5);
    }

    /// With a server that checks If-Match and with one that ignores it.
    #[tokio::test]
    async fn ranges_of_a_changed_object_are_never_joined() {
        for status in ["412 X", "206 X"] {
            let (result, _, ranges) = ranged_download(9, "", move |from, to, _| {
                (from == 2 * RANGE_SIZE).then(|| {
                    format!(
                        "HTTP/1.1 {status}\r\nETag: \"v2\"\r\nContent-Range: bytes {from}-{to}/20971520\r\nContent-Length: {RANGE_SIZE}\r\nConnection: close\r\n\r\n{}",
                        "x".repeat(RANGE_SIZE as usize)
                    )
                })
            })
            .await;
            assert_eq!(result.unwrap_err(), "err.fs.sourceChanged");
            let asked = ranges.iter().filter(|r| r.starts_with("8388608-"));
            assert_eq!(asked.count(), 1, "a refusal is final");
        }
    }

    /// What one connection can load must not fail because the server refuses the others.
    #[tokio::test]
    async fn a_server_that_refuses_more_connections_still_gives_the_whole_file() {
        for (connections, refusal) in [
            (2, "503 X"),
            (1, "503 X"),
            (2, "403 X"),
            (1, "403 X"),
            (3, "509 X"),
        ] {
            let (result, whole, _) = ranged_download(connections, refusal, |_, _, _| None).await;
            assert_eq!(result, Ok(()), "{connections} connections, {refusal}");
            assert!(whole, "{connections} connections, {refusal}");
        }
    }

    /// One download must not keep all the connections the server allows: the other one needs its own.
    #[tokio::test]
    async fn two_large_downloads_share_a_server_that_limits_connections() {
        let tick = || tokio::time::sleep(Duration::from_millis(1));
        let (base, _, slots) = ranged_server(2, "503 X", |_, _, _| None).await;
        let together = async || {
            let first = download_large(&base).await;
            if first.0.is_ok() {
                return first;
            }
            // The other one was trying its connections just then. The queue starts a refused download again after 2 s;
            // here as soon as the other one gave a connection back.
            while slots.available_permits() == 0 {
                tick().await;
            }
            download_large(&base).await
        };
        let (a, b) = tokio::join!(together(), together());
        assert_eq!((a, b), ((Ok(()), true), (Ok(()), true)));

        // One refused range is enough: the first one gives its other connections back, though none of them ends by
        // itself, and goes on with one. A later one needs no retry.
        let (base, seen, slots) = ranged_server(4, "503 X", |from, to, _| {
            Some(if from == 4 * RANGE_SIZE {
                "HTTP/1.1 503 X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into()
            } else {
                hanging_range(from, to)
            })
        })
        .await;
        let later = async {
            let refused = || {
                let seen = seen.lock().unwrap();
                seen.iter().any(|r| r.contains("bytes=16777216-"))
            };
            let given_back = async {
                while !refused() || slots.available_permits() < 3 {
                    tick().await;
                }
            };
            // Sooner than the idle timeout, which would end the hanging ranges too.
            tokio::time::timeout(IDLE_TIMEOUT / 2, given_back)
                .await
                .expect("connections kept");
            download_large(&base).await
        };
        let (a, b) = tokio::join!(download_large(&base), later);
        assert_eq!((a, b), ((Ok(()), true), (Ok(()), true)));
    }

    #[tokio::test]
    async fn a_proxy_that_ignores_ranges_still_gives_the_whole_file() {
        let object = LARGE_OBJECT.as_str();
        let whole_reply = format!(
            "HTTP/1.1 200 OK\r\nETag: \"v1\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{object}",
            object.len()
        );
        let (result, whole, _) =
            ranged_download(9, "", move |_, _, _| Some(whole_reply.clone())).await;
        assert_eq!(result, Ok(()));
        assert!(whole);
    }

    /// The server gets stricter during the download: the ranges ahead must give way to the one that is due.
    #[tokio::test]
    async fn a_range_that_is_due_gets_the_connection_of_a_later_one() {
        let (result, whole, _) = ranged_download(9, "", |from, to, others| {
            if from == 2 * RANGE_SIZE && others > 0 {
                Some("HTTP/1.1 503 X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into())
            } else {
                (from == 3 * RANGE_SIZE).then(|| hanging_range(from, to))
            }
        })
        .await;
        assert_eq!(result, Ok(()));
        assert!(whole);
    }

    /// A reply with a body and extra headers (each ending in a line break).
    fn reply(status: &str, headers: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    fn app_with(conn: S3Connection, dir: &Path) -> tauri::App<tauri::test::MockRuntime> {
        let app = crate::term::testing::mock_app_at(dir);
        app.manage(S3Manager::default());
        app.manage(SftpState::default());
        let sessions = &app.state::<S3Manager>().inner().sessions;
        sessions.lock().unwrap().insert("s".into(), Arc::new(conn));
        app
    }

    /// S3 answers a body that came too slowly with a 400: that part is sent again from its start, any other 400 is final.
    #[tokio::test]
    async fn an_upload_part_that_timed_out_on_the_server_is_sent_again() {
        for (code, times, requests) in [
            ("RequestTimeout", 1, 2),
            ("RequestTimeout", 99, 6),
            ("InvalidRequest", 1, 1),
        ] {
            let tries = AtomicU64::new(0);
            let (base, seen) = raw_stub(move |_| {
                if tries.fetch_add(1, Ordering::Relaxed) < times {
                    let xml =
                        format!("<Error><Code>{code}</Code><Message>too slow</Message></Error>");
                    reply("400 Bad Request", "", &xml)
                } else {
                    OK.into()
                }
            })
            .await;
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("f.bin");
            std::fs::write(&path, "--hello--").unwrap();
            let conn = stub_connection(&base);
            let app = app_with(stub_connection(&base), dir.path());
            let upload = UploadFile {
                path: &path,
                size: 9,
                modified: std::fs::metadata(&path).unwrap().modified().ok(),
                app: app.handle(),
                id: "t",
                name: "f.bin",
                sent: Arc::default(),
            };
            let result = conn
                .send_stream("bucket", "f.bin", &[], &[], &upload, 2, 5)
                .await;
            let seen = seen.lock().unwrap();
            assert_eq!(seen.len(), requests, "{code}");
            assert!(seen.iter().all(|r| r.ends_with("\r\n\r\nhello")));
            match requests {
                2 => {
                    assert!(result.unwrap().status().is_success());
                    assert_eq!(upload.sent.bytes.load(Ordering::Relaxed), 5);
                }
                _ => assert_eq!(
                    result.unwrap_err(),
                    format!("S3 error (400): {code}: too slow")
                ),
            }
        }
    }

    /// The delete goes on with the other batches and says how many objects are left, one of them and why.
    #[tokio::test]
    async fn a_partly_refused_delete_counts_and_names_what_is_left() {
        let (base, seen) = raw_stub(|request| {
            let refused: String = (0..2100)
                .step_by(7)
                .filter(|i| request.contains(&format!("<Key>d/{i:04}</Key>")))
                .map(|i| format!("<Error><Key>d/{i:04}</Key><Code>AccessDenied</Code><Message>Access &amp; Denied</Message></Error>"))
                .collect();
            reply("200 OK", "", &format!("<DeleteResult>{refused}</DeleteResult>"))
        })
        .await;
        let keys: Vec<_> = (0..2100).map(|i| format!("d/{i:04}")).collect();
        let e = stub_connection(&base)
            .delete_many("bucket", &keys, &Op::silent())
            .await
            .unwrap_err();
        let (key, params) = e.split_once('|').expect("a partial result");
        let params: serde_json::Value = serde_json::from_str(params).unwrap();
        assert_eq!(key, "err.fs.removePartial");
        assert_eq!(params["count"], "300");
        assert!(params["names"].as_str().unwrap().split(", ").count() <= 3);
        let error = params["error"].as_str().unwrap();
        assert!(error.starts_with("err.ftp.denied|"), "{error}");
        assert_eq!(error.matches("AccessDenied: Access & Denied").count(), 1);
        assert_eq!(seen.lock().unwrap().len(), 3);
        // An error of the whole request is still one, and a cut reply is no success.
        for body in [
            "<Error><Code>MalformedXML</Code><Message>bad</Message></Error>",
            "<DeleteResult>",
        ] {
            let (base, _) = raw_stub(move |_| reply("200 OK", "", body)).await;
            let e = stub_connection(&base)
                .delete_many("bucket", &keys[..1], &Op::silent())
                .await
                .unwrap_err();
            assert!(e.starts_with("S3 error"), "{e}");
        }
    }

    #[tokio::test]
    async fn keys_that_xml_cannot_carry_are_deleted_one_by_one() {
        let (base, seen) = raw_stub(|request| {
            if request.starts_with("POST ") {
                reply("200 OK", "", "<DeleteResult/>")
            } else if request.starts_with("DELETE /bucket/d/locked%02 ") {
                let xml = "<Error><Code>AccessDenied</Code><Message>no</Message></Error>";
                reply("403 X", "", xml)
            } else {
                reply("204 X", "", "")
            }
        })
        .await;
        let keys = [
            "d/a",
            "d/b\u{1}",
            "d/tab\tcr\rnl\n",
            "d/locked\u{2}",
            "d/ü😀",
        ];
        let e = stub_connection(&base)
            .delete_many("bucket", &keys.map(String::from), &Op::silent())
            .await
            .unwrap_err();
        assert!(e.starts_with("err.fs.removePartial|"), "{e}");
        assert!(e.contains(r#""count":"1""#), "{e}");
        let seen = seen.lock().unwrap();
        let batches: Vec<_> = seen.iter().filter(|r| r.starts_with("POST ")).collect();
        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0].matches("<Key>").count(), 3);
        assert!(!batches[0].contains(['\u{1}', '\u{2}']));
        assert_eq!(
            seen.iter()
                .filter(|r| r.starts_with("DELETE /bucket/d/b%01 "))
                .count(),
            1
        );
        assert_eq!(seen.len(), 3);
    }

    /// Only what may go better the next time is tried again.
    #[tokio::test]
    async fn an_error_that_cannot_change_is_not_retried() {
        let long = [Duration::from_secs(600)];
        let conn = stub_connection("http://127.0.0.1:9");
        let again = conn.send_again(Method::PUT, "b", "d/../x", &[], &[], vec![], &long);
        let e = tokio::time::timeout(Duration::from_secs(5), again).await;
        assert_eq!(e.expect("retried").unwrap_err(), "err.fs.invalidPath");

        // A reply cut in its middle and a refused connection are connection errors.
        let tries = AtomicU64::new(0);
        let (base, seen) = raw_stub(move |_| match tries.fetch_add(1, Ordering::Relaxed) {
            0 => "HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\n<a".into(),
            1 => String::new(),
            _ => reply("200 OK", "", "<a/>"),
        })
        .await;
        let (_, _, xml) = stub_connection(&base)
            .send_again(Method::GET, "b", "k", &[], &[], vec![], &upload_retries())
            .await
            .unwrap();
        assert_eq!((xml.as_str(), seen.lock().unwrap().len()), ("<a/>", 3));
    }

    #[tokio::test]
    async fn a_new_text_file_gets_the_type_of_its_name() {
        let dir = tempfile::tempdir().unwrap();
        let (base, seen) = raw_stub(|request| match request.starts_with("HEAD ") {
            true => reply("404 X", "", ""),
            false => OK.into(),
        })
        .await;
        let app = app_with(stub_connection(&base), dir.path());
        for name in ["a.html", "README"] {
            let path = format!("/bucket/{name}");
            s3_write_text(app.state(), "s".into(), path, String::new())
                .await
                .unwrap();
        }
        let seen = seen.lock().unwrap();
        let put = |name: &str| {
            seen.iter()
                .find(|r| r.starts_with(&format!("PUT /bucket/{name} ")))
                .unwrap()
        };
        assert!(put("a.html").contains("content-type: text/html; charset=utf-8\r\n"));
        assert!(!put("README").contains("content-type:"));
    }

    #[tokio::test]
    async fn a_session_with_one_bucket_creates_no_other_one() {
        let dir = tempfile::tempdir().unwrap();
        let (base, seen) = raw_stub(|_| OK.into()).await;
        let mut conn = stub_connection(&base);
        conn.cfg.bucket = Some("mine".into());
        let app = app_with(conn, dir.path());
        let e = s3_mkdir(app.state(), "s".into(), "/other".into()).await;
        assert!(e.unwrap_err().starts_with("err.s3.oneBucket|"));
        assert!(seen.lock().unwrap().is_empty());
        s3_mkdir(app.state(), "s".into(), "/mine/folder".into())
            .await
            .unwrap();
        assert!(seen.lock().unwrap()[0].starts_with("PUT /mine/folder/ "));
    }

    const TAGS: &str = "<Tagging><TagSet><Tag><Key>team</Key><Value>a&amp;b c</Value></Tag><Tag><Key>é</Key><Value></Value></Tag></TagSet></Tagging>";

    /// Class and tags live beside the object: a PUT without them would change its price and who may read it.
    #[tokio::test]
    async fn replacing_an_object_keeps_its_class_and_tags_or_does_nothing() {
        // (class, tag reply, PUT status) -> (error, class sent)
        for (class, tags, put, error, sent) in [
            ("STANDARD_IA", ("200 OK", TAGS), "200 OK", None, true),
            ("GLACIER_IR", ("200 OK", TAGS), "200 OK", None, true),
            ("GLACIER", ("200 OK", TAGS), "200 OK", None, false),
            ("DEEP_ARCHIVE", ("200 OK", TAGS), "200 OK", None, false),
            (
                "STANDARD_IA",
                ("403 X", "<Error><Code>AccessDenied</Code></Error>"),
                "200 OK",
                Some("err.s3.tags|"),
                false,
            ),
            // Fewer tags than HEAD counted
            (
                "STANDARD_IA",
                ("200 OK", "<Tagging><TagSet/></Tagging>"),
                "200 OK",
                Some("err.s3.tags|"),
                false,
            ),
            (
                "STANDARD_IA",
                ("200 OK", TAGS),
                "403 X",
                Some("err.s3.tags|"),
                true,
            ),
        ] {
            let (base, seen) = raw_stub(move |request| {
                if request.starts_with("HEAD ") {
                    reply("200 OK", &format!("ETag: \"e\"\r\nx-amz-storage-class: {class}\r\nx-amz-tagging-count: 2\r\n"), "")
                } else if request.starts_with("GET /bucket/a.txt?tagging= ") {
                    reply(tags.0, "", tags.1)
                } else {
                    reply(put, "ETag: \"n\"\r\n", "")
                }
            })
            .await;
            let dir = tempfile::tempdir().unwrap();
            let app = app_with(stub_connection(&base), dir.path());
            let result =
                s3_write_text(app.state(), "s".into(), "/bucket/a.txt".into(), "x".into()).await;
            match error {
                None => result.unwrap(),
                Some(error) => {
                    let e = result.unwrap_err();
                    assert!(e.starts_with(error), "{e}");
                }
            }
            let upload = stub_connection(&base)
                .upload_metadata("bucket", "a.txt", Path::new("/nonexistent"), false)
                .await;
            let seen = seen.lock().unwrap();
            let puts: Vec<_> = seen.iter().filter(|r| r.starts_with("PUT ")).collect();
            if tags != ("200 OK", TAGS) {
                assert!(puts.is_empty(), "{puts:?}");
                assert!(upload.unwrap_err().starts_with("err.s3.tags|"));
                continue;
            }
            let tagging = "team=a%26b%20c&%C3%A9=";
            assert!(
                puts[0].contains(&format!("x-amz-tagging: {tagging}\r\n")),
                "{puts:?}"
            );
            let class_line = format!("x-amz-storage-class: {class}\r\n");
            assert_eq!(puts[0].contains(&class_line), sent, "{puts:?}");
            let upload = upload.unwrap();
            assert!(upload.contains(&("x-amz-tagging".into(), tagging.into())));
            let kept = upload.contains(&("x-amz-storage-class".into(), class.into()));
            assert_eq!(kept, sent);
        }
    }

    #[tokio::test]
    async fn an_object_without_tags_costs_no_extra_request() {
        let (base, seen) = raw_stub(|_| OK.into()).await;
        stub_connection(&base)
            .upload_metadata("bucket", "a.txt", Path::new("/nonexistent"), false)
            .await
            .unwrap();
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    /// A large upload names class and tags when it starts: refused there, no part is sent and the object stays.
    #[tokio::test]
    async fn a_multipart_upload_that_may_not_write_tags_stops_at_its_start() {
        let (base, seen) =
            raw_stub(|_| reply("403 X", "", "<Error><Code>AccessDenied</Code></Error>")).await;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("f.bin");
        std::fs::write(&path, "hello").unwrap();
        let app = app_with(stub_connection(&base), dir.path());
        let conn = Arc::new(stub_connection(&base));
        let metadata = [
            ("x-amz-tagging", "a=b"),
            ("x-amz-storage-class", "STANDARD_IA"),
        ];
        let upload = UploadFile {
            path: &path,
            size: 5,
            modified: std::fs::metadata(&path).unwrap().modified().ok(),
            app: app.handle(),
            id: "t",
            name: "f.bin",
            sent: Arc::default(),
        };
        let source = PartSource::File {
            upload,
            metadata: &metadata,
        };
        let e = conn
            .multipart("bucket", "f.bin", 5, source)
            .await
            .unwrap_err();
        assert!(e.starts_with("err.s3.tags|"), "{e}");
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert!(seen[0].starts_with("POST /bucket/f.bin?uploads= "));
        assert!(seen[0].contains("x-amz-tagging: a=b\r\n"));
        assert!(seen[0].contains("x-amz-storage-class: STANDARD_IA\r\n"));
    }

    /// Without the header a copy goes to the standard class, also out of an archive one that nobody asked to leave.
    #[tokio::test]
    async fn copies_stay_in_the_storage_class_of_their_source() {
        let (base, seen) = raw_stub(|request| {
            if request.starts_with("GET /bucket?") && request.contains("prefix=a%2F") {
                let entry = |key: &str, class: &str, size: u64| format!("<Contents><Key>{key}</Key><ETag>&quot;v&quot;</ETag><Size>{size}</Size><StorageClass>{class}</StorageClass></Contents>");
                reply("200 OK", "", &format!(
                    "<ListBucketResult><IsTruncated>false</IsTruncated>{}{}{}</ListBucketResult>",
                    entry("a/ia", "STANDARD_IA", 3), entry("a/cold", "GLACIER", 3), entry("a/std", "STANDARD", 3)
                ))
            } else if request.starts_with("GET /bucket?") {
                reply("200 OK", "", "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>")
            } else if request.starts_with("HEAD /bucket/huge ") {
                "HTTP/1.1 200 OK\r\nETag: \"e\"\r\nx-amz-storage-class: STANDARD_IA\r\nx-amz-tagging-count: 2\r\nContent-Length: 6000000000\r\nConnection: close\r\n\r\n".into()
            } else if request.starts_with("HEAD ") {
                "HTTP/1.1 200 OK\r\nETag: \"e\"\r\nx-amz-storage-class: ONEZONE_IA\r\nContent-Length: 4\r\nConnection: close\r\n\r\n".into()
            } else if request.starts_with("GET /bucket/huge?tagging= ") {
                reply("200 OK", "", TAGS)
            } else if request.starts_with("PUT ") {
                reply("200 OK", "", "<CopyObjectResult><ETag>x</ETag></CopyObjectResult>")
            } else {
                reply("200 OK", "", "<DeleteResult/>")
            }
        })
        .await;
        let conn = Arc::new(stub_connection(&base));
        conn.rename("/bucket/a", "/bucket/b", true, &Op::silent())
            .await
            .unwrap();
        conn.rename("/bucket/one", "/bucket/two", false, &Op::silent())
            .await
            .unwrap();
        // The stub gives no upload id: the copy ends after its first request.
        let huge = conn
            .rename("/bucket/huge", "/bucket/huge2", false, &Op::silent())
            .await;
        assert!(huge.is_err());
        let seen = seen.lock().unwrap();
        for (request, class) in [
            ("PUT /bucket/b/ia ", Some("STANDARD_IA")),
            ("PUT /bucket/b/cold ", Some("GLACIER")),
            ("PUT /bucket/b/std ", None),
            ("PUT /bucket/two ", Some("ONEZONE_IA")),
            ("POST /bucket/huge2?uploads= ", Some("STANDARD_IA")),
        ] {
            let sent = seen.iter().find(|r| r.starts_with(request)).unwrap();
            let sent_class = sent
                .lines()
                .find_map(|l| l.strip_prefix("x-amz-storage-class: "));
            assert_eq!(sent_class, class, "{request}");
            assert_eq!(
                sent.contains("x-amz-tagging: team="),
                request.contains("huge")
            );
        }
    }

    /// Without a length, the end of the connection looks like the end of the object, also when the server broke off.
    #[tokio::test]
    async fn an_object_cut_short_is_never_taken_for_the_whole_one() {
        const PLAIN: &str = "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nhello";
        const CHUNKED: &str = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n0\r\n\r\n";
        const SHORT: &str =
            "HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\nhello";
        const WHOLE: &str =
            "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello";
        // (reply, size HEAD tells, whole, requests)
        for (body, size, whole, requests) in [
            (PLAIN, Some(9), false, 2),
            (PLAIN, Some(5), true, 2),
            (PLAIN, None, false, 2),
            (CHUNKED, Some(9), false, 2),
            (CHUNKED, Some(5), true, 2),
            // The end mark of a chunked body says that all of it came.
            (CHUNKED, None, true, 2),
            (SHORT, Some(9), false, 1),
            (WHOLE, Some(5), true, 1),
        ] {
            let (base, seen) =
                raw_stub(move |request| match (request.starts_with("HEAD "), size) {
                    (false, _) => body.into(),
                    (true, Some(size)) => format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {size}\r\nConnection: close\r\n\r\n"
                    ),
                    (true, None) => "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n".into(),
                })
                .await;
            let dir = tempfile::tempdir().unwrap();
            let app = app_with(stub_connection(&base), dir.path());
            let local = dir.path().join("a.txt");
            std::fs::write(&local, "old content").unwrap();
            let result = s3_download(
                app.handle().clone(),
                app.state(),
                app.state(),
                "s".into(),
                "/bucket/a.txt".into(),
                local.to_string_lossy().into_owned(),
                "t".into(),
            )
            .await;
            let case = format!("{body:?} {size:?}");
            assert_eq!(result.is_ok(), whole, "{case}: {result:?}");
            assert_eq!(seen.lock().unwrap().len(), requests, "{case}");
            let saved = std::fs::read_to_string(&local).unwrap();
            assert_eq!(saved, if whole { "hello" } else { "old content" }, "{case}");
            assert!(part_files(dir.path()).is_empty());
            // The editor would save a cut text over the whole object.
            let path = || "/bucket/a.txt".to_string();
            let text = s3_read_text(app.state(), "s".into(), path()).await;
            assert_eq!(text.is_ok(), whole, "{case}: {text:?}");
            let bytes = s3_read_bytes(app.state(), "s".into(), path()).await;
            assert_eq!(bytes.is_ok(), whole, "{case}: {bytes:?}");
        }
    }
}
