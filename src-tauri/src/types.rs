//! Birden fazla modülün paylaştığı serileştirilebilir tipler (src/lib/api.ts ile aynı).
use serde::Serialize;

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
    /// unix saniye
    pub mtime: Option<i64>,
    /// unix izin bitleri
    pub perms: Option<u32>,
}

/// Komut hatası: kullanıcıya gösterilecek kısa mesaj; arayüzde çevrilen `err!` anahtarı ya da düz metin.
pub type CmdResult<T> = Result<T, String>;

/// Sınırlı dosya okuma hatası (TOCTOU önlemek için önce açılır, fd üzerinde `fstat` ve `.take()` uygulanır).
pub enum ReadCappedErr {
    NotFile,
    TooBig,
    Io(std::io::Error),
}

/// Dosyayı açmadan önce normal dosya olduğunu (FIFO/aygıt dosyalarında bloklanmamak için)
/// ve açtıktan sonra fd üzerinde `fstat` ile TOCTOU olmadan `limit` baytı aşmadığını doğrular.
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

/// Arayüzde çevrilen hata metni: `err.<anahtar>` ya da `err.<anahtar>|{"ad":"değer"}`
/// (src/lib/i18n.svelte.ts translateError; sözlük src/locales/*/err.json).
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

/// src/lib/api.ts ile sözleşme denetimi için yardımcılar (yalnızca testler).
#[cfg(test)]
pub(crate) mod api_ts {
    const API_TS: &str = include_str!("../../src/lib/api.ts");

    /// `export interface <name> { ... }` gövdesindeki alan adları (tanım sırasıyla).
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

    /// `export type <name> = "a" | "b";` birleşimindeki dize değerleri.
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

    /// JSON nesnesinin anahtarları TS arayüzünün alanlarıyla birebir aynı mı?
    pub fn assert_matches(name: &str, json: &serde_json::Value) {
        let mut keys: Vec<String> = json.as_object().unwrap().keys().cloned().collect();
        let mut ts = fields(name);
        assert!(!ts.is_empty(), "api.ts içinde {name} bulunamadı");
        keys.sort();
        ts.sort();
        assert_eq!(keys, ts, "{name}: Rust JSON alanları api.ts ile uyuşmuyor");
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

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
        };
        let v = serde_json::to_value(&e).unwrap();
        assert_eq!(
            v,
            json!({"name": "a b.txt", "path": "/home/u/a b.txt", "kind": "symlink", "size": 4_294_967_296u64,
                   "mtime": 1_700_000_000, "perms": 2541})
        );
        api_ts::assert_matches("FileEntry", &v);

        // Bilinmeyen alanlar null olarak gönderilir (atlanmaz): TS tipi `number | null`.
        let e = FileEntry {
            mtime: None,
            perms: None,
            ..e
        };
        let v = serde_json::to_value(e).unwrap();
        assert_eq!((&v["mtime"], &v["perms"]), (&json!(null), &json!(null)));
    }

    #[test]
    fn api_ts_parser() {
        assert_eq!(api_ts::fields("ShellInfo"), ["id", "name", "path", "args"]);
        assert!(api_ts::fields("YokBoyleBirTip").is_empty());
        assert_eq!(
            api_ts::union("EntryKind"),
            ["file", "dir", "symlink", "other"]
        );
    }
}
