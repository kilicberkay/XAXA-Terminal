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

/// Komut hatası: kullanıcıya gösterilecek kısa mesaj.
pub type CmdResult<T> = Result<T, String>;
