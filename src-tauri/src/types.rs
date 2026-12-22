//! Serializable types shared by several modules (mirrors src/lib/api.ts).
use serde::Serialize;

/// A new directory only the current user can read (fails instead of reusing an existing one); removed on drop,
/// so also on early returns and panics.
pub(crate) struct TempDir(pub(crate) std::path::PathBuf);

impl TempDir {
    pub(crate) fn new() -> std::io::Result<Self> {
        let mut rnd = [0u8; 8];
        chacha20poly1305::aead::common::getrandom::fill(&mut rnd).map_err(std::io::Error::other)?;
        let name: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
        let dir = std::env::temp_dir().join(format!("xaxa-{name}"));
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut std::fs::DirBuilder::new(), 0o700)
            .create(&dir)?;
        #[cfg(not(unix))]
        std::fs::create_dir(&dir)?;
        Ok(Self(dir))
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum EntryKind {
    File,
    Dir,
    Symlink,
    Other,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub kind: EntryKind,
    pub size: u64,
    /// unix seconds
    pub mtime: Option<i64>,
    /// unix permission bits
    pub perms: Option<u32>,
    /// numeric owner/group ids
    pub uid: Option<u32>,
    pub gid: Option<u32>,
    /// symlink target text (symlinks only)
    pub target: Option<String>,
}

/// Folders first, then case-insensitive by name; names differing only in case get a stable, deterministic order.
pub fn sort_entries(entries: &mut [FileEntry]) {
    entries.sort_by_cached_key(|e| {
        (
            e.kind != EntryKind::Dir,
            e.name.to_lowercase(),
            e.name.clone(),
        )
    });
}

/// Seconds since the epoch → [year, month, day, hour, minute, second] in UTC (H. Hinnant's civil_from_days).
pub(crate) fn civil(secs: i64) -> [i64; 6] {
    let (days, sod) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    let z = days + 719_468;
    let (era, doe) = (z.div_euclid(146_097), z.rem_euclid(146_097));
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    [year, month, day, sod / 3600, sod % 3600 / 60, sod % 60]
}

/// Days since the epoch of a proleptic Gregorian date (H. Hinnant's days_from_civil).
pub(crate) fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = m as u64;
    let d = d as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

/// Lossy `%XX` decoding: invalid escapes are kept as is, invalid UTF-8 becomes U+FFFD.
pub(crate) fn percent_decode(s: &str) -> String {
    String::from_utf8_lossy(&percent_decode_bytes(s)).into_owned()
}

pub(crate) fn percent_decode_bytes(s: &str) -> Vec<u8> {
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
    out
}

pub(crate) fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Command error: short user-facing message; an `err!` key translated by the UI, or plain text.
pub type CmdResult<T> = Result<T, String>;

/// Bounded file read error (opened first to avoid TOCTOU; `fstat` and `.take()` are applied to the fd).
pub enum ReadCappedErr {
    NotFile,
    TooBig,
    Io(std::io::Error),
}

/// Checks before opening that it is a regular file (so FIFOs/device files don't block)
/// and after opening, via `fstat` on the fd without TOCTOU, that it does not exceed `limit` bytes.
pub fn read_bytes_capped(path: &std::path::Path, limit: u64) -> Result<Vec<u8>, ReadCappedErr> {
    use std::io::Read;
    let pre = std::fs::metadata(path).map_err(ReadCappedErr::Io)?;
    if !pre.is_file() {
        return Err(ReadCappedErr::NotFile);
    }
    let file = std::fs::File::open(path).map_err(ReadCappedErr::Io)?;
    let meta = file.metadata().map_err(ReadCappedErr::Io)?;
    if !meta.is_file() {
        return Err(ReadCappedErr::NotFile);
    }
    if meta.len() > limit {
        return Err(ReadCappedErr::TooBig);
    }
    let mut buf = Vec::with_capacity(usize::try_from(meta.len().min(limit)).unwrap_or(0));
    file.take(limit.saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(ReadCappedErr::Io)?;
    if buf.len() as u64 > limit {
        return Err(ReadCappedErr::TooBig);
    }
    Ok(buf)
}

/// [`read_bytes_capped`] with the usual file-read errors (`invalidPath`, `sftp.tooBig`, `fs.read`).
pub fn read_capped(path: &std::path::Path, limit: u64) -> CmdResult<Vec<u8>> {
    read_bytes_capped(path, limit).map_err(|e| match e {
        ReadCappedErr::NotFile => "err.fs.invalidPath".to_string(),
        ReadCappedErr::TooBig => "err.sftp.tooBig".to_string(),
        ReadCappedErr::Io(io) => crate::err!("err.fs.read", error = io),
    })
}

/// Error text translated by the UI: `err.<key>` or `err.<key>|{"name":"value"}`
/// (src/lib/i18n.svelte.ts translateError; dictionary src/locales/*/err.json).
pub fn tr_err(key: &str, params: &[(&str, &dyn std::fmt::Display)]) -> String {
    if params.is_empty() {
        return key.into();
    }
    let map: serde_json::Map<String, serde_json::Value> = params
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string().into()))
        .collect();
    format!("{key}|{}", serde_json::Value::Object(map))
}

/// `err!("err.fs.notFound")`, `err!("err.fs.read", error = e)` → [`tr_err`]
#[macro_export]
macro_rules! err {
    ($key:literal) => {
        String::from($key)
    };
    ($key:literal, $($name:ident = $val:expr),+ $(,)?) => {
        $crate::types::tr_err($key, &[$((stringify!($name), &$val as &dyn std::fmt::Display)),+])
    };
}

/// Helpers for contract checks against src/lib/api.ts (tests only).
#[cfg(test)]
pub(crate) mod api_ts {
    const API_TS: &str = include_str!("../../src/lib/api.ts");

    /// Field names in the `export interface <name> { ... }` body (in declaration order).
    pub fn fields(name: &str) -> Vec<String> {
        let start = format!("export interface {name} {{");
        API_TS
            .lines()
            .skip_while(|l| l.trim() != start)
            .skip(1)
            .take_while(|l| l.trim() != "}")
            .filter_map(|l| {
                let (key, _) = l.trim().split_once(':')?;
                let key = key.trim_end_matches('?');
                key.chars()
                    .all(|c| c.is_ascii_alphanumeric())
                    .then(|| key.to_string())
            })
            .collect()
    }

    /// String values of the `export type <name> = "a" | "b";` union.
    pub fn union(name: &str) -> Vec<String> {
        let start = format!("export type {name} = ");
        let line = API_TS
            .lines()
            .find_map(|l| l.strip_prefix(&start))
            .unwrap_or_default();
        line.split('"')
            .skip(1)
            .step_by(2)
            .map(String::from)
            .collect()
    }

    /// Are the JSON object's keys exactly the TS interface's fields?
    pub fn assert_matches(name: &str, json: &serde_json::Value) {
        let mut keys: Vec<String> = json.as_object().unwrap().keys().cloned().collect();
        let mut ts = fields(name);
        assert!(!ts.is_empty(), "{name} not found in api.ts");
        keys.sort();
        ts.sort();
        assert_eq!(keys, ts, "{name}: Rust JSON fields do not match api.ts");
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn sort_entries_dirs_first_then_name_with_case_tiebreak() {
        let entry = |name: &str, kind| FileEntry {
            name: name.into(),
            path: format!("/{name}"),
            kind,
            size: 0,
            mtime: None,
            perms: None,
            uid: None,
            gid: None,
            target: None,
        };
        let names = |v: &[FileEntry]| v.iter().map(|e| e.name.clone()).collect::<Vec<_>>();
        let mut a = vec![
            entry("b", EntryKind::File),
            entry("Zdir", EntryKind::Dir),
            entry("B", EntryKind::File),
            entry("a", EntryKind::File),
        ];
        let mut b: Vec<FileEntry> = a.iter().rev().cloned().collect();
        sort_entries(&mut a);
        sort_entries(&mut b);
        // "B" and "b" compare equal case-insensitively; the exact-name tiebreak fixes their order.
        assert_eq!(names(&a), ["Zdir", "a", "B", "b"]);
        assert_eq!(names(&a), names(&b));
    }

    #[test]
    fn err_keys() {
        assert_eq!(crate::err!("err.a.b"), "err.a.b");
        let e = crate::err!("err.a.b", error = "x \"y\"", n = 5);
        assert_eq!(e, r#"err.a.b|{"error":"x \"y\"","n":"5"}"#);
        let (key, json) = e.split_once('|').unwrap();
        assert_eq!(key, "err.a.b");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(json).unwrap(),
            json!({"error": "x \"y\"", "n": "5"})
        );
    }

    #[test]
    fn entry_kind_json() {
        let all = [
            EntryKind::File,
            EntryKind::Dir,
            EntryKind::Symlink,
            EntryKind::Other,
        ];
        let got: Vec<_> = all
            .iter()
            .map(|k| serde_json::to_value(k).unwrap())
            .collect();
        assert_eq!(
            got,
            [
                json!("file"),
                json!("dir"),
                json!("symlink"),
                json!("other")
            ]
        );
        assert_eq!(
            got,
            api_ts::union("EntryKind")
                .iter()
                .map(|s| json!(s))
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn file_entry_json() {
        let e = FileEntry {
            name: "a b.txt".into(),
            path: "/home/u/a b.txt".into(),
            kind: EntryKind::Symlink,
            size: u64::from(u32::MAX) + 1,
            mtime: Some(1_700_000_000),
            perms: Some(0o4755),
            uid: Some(1000),
            gid: Some(100),
            target: Some("../b".into()),
        };
        let v = serde_json::to_value(&e).unwrap();
        assert_eq!(
            v,
            json!({"name": "a b.txt", "path": "/home/u/a b.txt", "kind": "symlink", "size": 4_294_967_296u64,
                   "mtime": 1_700_000_000, "perms": 2541, "uid": 1000, "gid": 100, "target": "../b"})
        );
        api_ts::assert_matches("FileEntry", &v);

        // Unknown fields are sent as null (not skipped): TS type `number | null`.
        let e = FileEntry {
            mtime: None,
            perms: None,
            uid: None,
            gid: None,
            target: None,
            ..e
        };
        let v = serde_json::to_value(e).unwrap();
        for k in ["mtime", "perms", "uid", "gid", "target"] {
            assert_eq!(v[k], json!(null), "{k}");
        }
    }

    #[test]
    fn api_ts_parser() {
        assert_eq!(api_ts::fields("ShellInfo"), ["id", "name", "path", "args"]);
        assert!(api_ts::fields("NoSuchType").is_empty());
        assert_eq!(
            api_ts::union("EntryKind"),
            ["file", "dir", "symlink", "other"]
        );
    }
}
