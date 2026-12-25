//! File versions: what a remote text file looked like before and after an editor session, so the edit can be undone.
//! Device-local like history.xaxa: never synced, never exported.
//!
//! `<config_dir>/versions/` (portable: `<exe_dir>/data/versions/`) holds one sealed blob per version (`<id>.xaxa`,
//! the full record) and a sealed index (`index.xaxa`, metadata only). Same format and key as history.xaxa (vault key,
//! XChaCha20-Poly1305), own magics. Blobs carry their metadata, so an unreadable index is rebuilt from them (the first
//! unreadable index is kept as `index.xaxa.bak`, like history). Every file is written atomically (temp + rename).
//!
//! Line stats (+added −removed) are computed here from the stored texts, so they always describe the session's first
//! `before` against its latest `after`. eol/bom come from the editor, which decoded the file.
//!
//! Password change: the vault key changes, so the store is re-sealed into `versions.next/` before the vault file is
//! written, and swapped in after. Every access first settles leftovers: a `versions.next/` whose index opens with the
//! current key is swapped in, any other is stale and removed. A crash at any point leaves one whole store that opens
//! with the key of the vault on disk, never a mix of keys.
use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use zeroize::Zeroize;

use super::{
    LOCKED, Sealer, UNKNOWN_FORMAT, Vault, decrypt, ensure_private_dir, now_ms, read_vault_file,
    vault, write_atomic,
};
use crate::types::CmdResult;

const INDEX_MAGIC: &[u8; 8] = b"XAXAVIX\0";
const BLOB_MAGIC: &[u8; 8] = b"XAXAVER\0";
const INDEX: &str = "index.xaxa";
const INDEX_BAK: &str = "index.xaxa.bak";
/// Per side (before / after), UTF-8 bytes.
pub(crate) const VERSIONS_MAX_SIDE_BYTES: usize = 5 << 20;
/// Sum of before + after over all versions.
pub(crate) const VERSIONS_MAX_TOTAL_BYTES: u64 = 50 << 20;
pub(crate) const VERSIONS_MAX_AGE_MS: u64 = 30 * 24 * 3600 * 1000;
/// Per (profile, or host label without a profile; path).
pub(crate) const VERSIONS_MAX_PER_FILE: usize = 20;
/// Keeps the index bounded when the files are tiny (the byte cap would allow any number of empty files).
const VERSIONS_MAX_COUNT: usize = 1000;
const MAX_PATH_BYTES: usize = 4096;
const MAX_HOST_CHARS: usize = 300;
const MAX_TOKEN_CHARS: usize = 64;
/// Edit distance past which the line stats count the whole changed middle (bounds the work under the vault lock).
const MAX_DIFF_D: usize = 1000;
const BAD: &str = "err.versions.invalid";
const TOO_BIG: &str = "err.versions.tooBig";
const NOT_FOUND: &str = "err.versions.notFound";

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Eol {
    Lf,
    Crlf,
    Mixed,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VersionMeta {
    pub id: String,
    /// Unix time in milliseconds
    pub created_at: u64,
    pub updated_at: u64,
    pub session_id: String,
    pub profile_id: Option<String>,
    pub protocol: String,
    /// `user@host:port`
    pub host: String,
    pub path: String,
    pub before_bytes: u64,
    pub after_bytes: u64,
    pub added: u32,
    pub removed: u32,
    pub sudo: bool,
    /// Of `before` (what a restore writes back)
    pub eol: Eol,
    pub bom: bool,
}

/// A whole version (one blob). File contents may hold secrets: zeroized when released.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    #[serde(flatten)]
    pub meta: VersionMeta,
    pub before: String,
    pub after: String,
}

/// Metadata only: file content never goes into logs.
impl std::fmt::Debug for Version {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.meta.fmt(f)
    }
}

impl Drop for Version {
    fn drop(&mut self) {
        self.before.zeroize();
        self.after.zeroize();
    }
}

/// One editor save. A later save of the same session updates its version (the first `before` stays).
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VersionInput {
    pub session_id: String,
    #[serde(default)]
    pub profile_id: Option<String>,
    pub protocol: String,
    pub host: String,
    pub path: String,
    pub before: String,
    pub after: String,
    #[serde(default)]
    pub sudo: bool,
    pub eol: Eol,
    #[serde(default)]
    pub bom: bool,
}

impl Drop for VersionInput {
    fn drop(&mut self) {
        self.before.zeroize();
        self.after.zeroize();
    }
}

// ---------- validation ----------

/// Session and profile ids from the frontend: short ASCII tokens.
fn valid_token(s: &str) -> bool {
    (1..=MAX_TOKEN_CHARS).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Version ids are ours (UUID v4, lowercase hyphenated); anything else, e.g. `../x`, never reaches a file path.
fn valid_id(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok_and(|u| u.hyphenated().to_string() == id)
}

fn validate(v: &VersionInput) -> CmdResult<()> {
    let host_chars = v.host.chars().count();
    let ok = valid_token(&v.session_id)
        && v.profile_id.as_deref().is_none_or(valid_token)
        && (1..=16).contains(&v.protocol.len())
        && v.protocol
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && (1..=MAX_HOST_CHARS).contains(&host_chars)
        && !v.host.chars().any(char::is_control)
        && (1..=MAX_PATH_BYTES).contains(&v.path.len())
        && !v.path.contains('\0');
    if !ok {
        return Err(BAD.into());
    }
    if v.before.len() > VERSIONS_MAX_SIDE_BYTES || v.after.len() > VERSIONS_MAX_SIDE_BYTES {
        return Err(TOO_BIG.into());
    }
    Ok(())
}

// ---------- line stats ----------

/// Lines added and removed from `before` to `after` (CRLF counts as LF). The common head and tail are skipped, then
/// Myers' forward pass finds the edit distance D of the middle; added − removed is fixed by the line counts. Past
/// `MAX_DIFF_D` the whole middle counts as changed.
fn line_stats(before: &str, after: &str) -> (u32, u32) {
    let (a, b): (Vec<&str>, Vec<&str>) = (before.lines().collect(), after.lines().collect());
    let head = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let (a, b) = (&a[head..], &b[head..]);
    let tail = a
        .iter()
        .rev()
        .zip(b.iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    let (a, b) = (&a[..a.len() - tail], &b[..b.len() - tail]);
    let d = edit_distance(a, b).unwrap_or(a.len() + b.len());
    // d = added + removed and b.len() − a.len() = added − removed (Myers' d has the right parity and bound)
    let added = ((d + b.len()).saturating_sub(a.len())) / 2;
    let removed = d - added;
    let clamp = |n: usize| u32::try_from(n).unwrap_or(u32::MAX);
    (clamp(added), clamp(removed))
}

/// Myers' O(ND) greedy forward pass; None past `MAX_DIFF_D`.
fn edit_distance(a: &[&str], b: &[&str]) -> Option<usize> {
    let (n, m) = (a.len() as isize, b.len() as isize);
    let max = MAX_DIFF_D.min(a.len() + b.len()) as isize;
    let off = max + 1;
    let mut v = vec![0isize; 2 * max as usize + 3];
    for d in 0..=max {
        for k in (-d..=d).step_by(2) {
            let at = |k: isize| (k + off) as usize;
            let mut x = if k == -d || (k != d && v[at(k - 1)] < v[at(k + 1)]) {
                v[at(k + 1)]
            } else {
                v[at(k - 1)] + 1
            };
            let mut y = x - k;
            while x < n && y < m && a[x as usize] == b[y as usize] {
                x += 1;
                y += 1;
            }
            v[at(k)] = x;
            if x >= n && y >= m {
                return Some(d as usize);
            }
        }
    }
    None
}

// ---------- store (one folder, one key) ----------

fn blob_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.xaxa"))
}

fn open<T: DeserializeOwned>(magic: &[u8; 8], bytes: &[u8], sealer: &Sealer) -> Option<T> {
    let (_, buf) = decrypt(magic, bytes, |_, _| Ok(sealer.key.clone()), UNKNOWN_FORMAT).ok()?;
    serde_json::from_slice(&buf).ok()
}

/// None if missing or not openable with this key (corrupt, another vault); other read errors are returned.
fn read_blob(dir: &Path, sealer: &Sealer, id: &str) -> CmdResult<Option<Version>> {
    match read_vault_file(&blob_path(dir, id)) {
        Ok(bytes) => Ok(open::<Version>(BLOB_MAGIC, &bytes, sealer).filter(|v| v.meta.id == id)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(crate::err!("err.fs.read", error = e)),
    }
}

fn write_blob(dir: &Path, sealer: &Sealer, v: &Version) -> CmdResult<()> {
    ensure_private_dir(dir)?;
    write_atomic(&blob_path(dir, &v.meta.id), &sealer.seal(BLOB_MAGIC, v)?)
}

fn write_index(dir: &Path, sealer: &Sealer, index: &[VersionMeta]) -> CmdResult<()> {
    ensure_private_dir(dir)?;
    write_atomic(&dir.join(INDEX), &sealer.seal(INDEX_MAGIC, &index)?)
}

/// Metadata of every blob this key opens (index lost or unreadable), oldest first.
fn rebuild(dir: &Path, sealer: &Sealer) -> CmdResult<Vec<VersionMeta>> {
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(crate::err!("err.fs.read", error = e)),
    };
    let mut index = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(id) = name.to_str().and_then(|n| n.strip_suffix(".xaxa")) else {
            continue;
        };
        if !valid_id(id) {
            continue;
        }
        // A blob that cannot be read now is left alone (not indexed, not deleted).
        if let Ok(Some(v)) = read_blob(dir, sealer, id) {
            index.push(v.meta.clone());
        }
    }
    index.sort_by_key(|m| m.updated_at);
    Ok(index)
}

/// The index, and whether it was rebuilt (so it should be written). A read error other than "missing" is returned:
/// a put must never replace an index it could not read.
fn read_index(dir: &Path, sealer: &Sealer) -> CmdResult<(Vec<VersionMeta>, bool)> {
    let path = dir.join(INDEX);
    let bytes = match read_vault_file(&path) {
        Ok(b) => b,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            let index = rebuild(dir, sealer)?;
            let rebuilt = !index.is_empty();
            return Ok((index, rebuilt));
        }
        Err(e) => return Err(crate::err!("err.fs.read", error = e)),
    };
    if let Some(index) = open::<Vec<VersionMeta>>(INDEX_MAGIC, &bytes, sealer) {
        return Ok((index, false));
    }
    let bak = dir.join(INDEX_BAK);
    if !bak.exists()
        && let Err(e) = write_atomic(&bak, &bytes)
    {
        eprintln!("Could not keep the unreadable version index: {e}");
    }
    Ok((rebuild(dir, sealer)?, true))
}

/// Grouping key of the per-file cap.
fn file_key(m: &VersionMeta) -> (bool, &str, &str) {
    match &m.profile_id {
        Some(p) => (true, p, &m.path),
        None => (false, &m.host, &m.path),
    }
}

/// Removes blobs no index lists (sealed with a key of before a password change or of another vault) once they are past
/// the retention: they cannot be opened, so only the file's age tells.
fn remove_orphans(dir: &Path, index: &[VersionMeta], now: u64) {
    let listed: std::collections::HashSet<&str> = index.iter().map(|m| m.id.as_str()).collect();
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = entry.file_name();
        let Some(id) = name.to_str().and_then(|n| n.strip_suffix(".xaxa")) else {
            continue;
        };
        if !valid_id(id) || listed.contains(id) {
            continue;
        }
        let modified = entry.metadata().ok().and_then(|m| m.modified().ok());
        let old = modified
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .is_some_and(|t| now.saturating_sub(t.as_millis() as u64) > VERSIONS_MAX_AGE_MS);
        if old && let Err(e) = super::remove_if_exists(&entry.path()) {
            eprintln!("Could not remove an old file version: {e}");
        }
    }
}

/// Applies retention and every cap, oldest first; returns what was dropped. Sorts the index oldest first.
fn prune(index: &mut Vec<VersionMeta>, now: u64) -> Vec<VersionMeta> {
    index.sort_by_key(|m| m.updated_at);
    let mut keep = vec![true; index.len()];
    let mut per_file: HashMap<(bool, &str, &str), usize> = HashMap::new();
    let (mut total, mut count) = (0u64, 0usize);
    // Newest first: whatever no longer fits is older than everything kept.
    for (i, m) in index.iter().enumerate().rev() {
        let n = per_file.entry(file_key(m)).or_default();
        *n += 1;
        if *n > VERSIONS_MAX_PER_FILE || now.saturating_sub(m.updated_at) > VERSIONS_MAX_AGE_MS {
            keep[i] = false;
            continue;
        }
        total += m.before_bytes + m.after_bytes;
        count += 1;
        if total > VERSIONS_MAX_TOTAL_BYTES || count > VERSIONS_MAX_COUNT {
            keep[i] = false;
        }
    }
    let mut kept = Vec::with_capacity(index.len());
    let mut gone = Vec::new();
    for (m, k) in index.drain(..).zip(keep) {
        if k { kept.push(m) } else { gone.push(m) }
    }
    *index = kept;
    gone
}

/// Removing a dropped blob is best effort: the index no longer lists it, so it is never served.
fn remove_blobs(dir: &Path, gone: &[VersionMeta]) {
    for m in gone {
        if let Err(e) = super::remove_if_exists(&blob_path(dir, &m.id)) {
            eprintln!("Could not remove an old file version: {e}");
        }
    }
}

/// The index after retention; writes it when something changed.
fn load(dir: &Path, sealer: &Sealer, now: u64) -> CmdResult<Vec<VersionMeta>> {
    let (mut index, rebuilt) = read_index(dir, sealer)?;
    let gone = prune(&mut index, now);
    if rebuilt || !gone.is_empty() {
        write_index(dir, sealer, &index)?;
        remove_blobs(dir, &gone);
    }
    Ok(index)
}

fn put(dir: &Path, sealer: &Sealer, mut input: VersionInput, now: u64) -> CmdResult<VersionMeta> {
    validate(&input)?;
    let mut index = load(dir, sealer, now)?;
    let prev = match index.iter().position(|m| m.session_id == input.session_id) {
        Some(i) => {
            let m = index.remove(i);
            // A session edits one file: its id must not overwrite another file's version.
            if m.path != input.path || m.host != input.host || m.profile_id != input.profile_id {
                return Err(BAD.into());
            }
            // A lost or unreadable blob keeps its id (history entries point to it) and starts over from this save.
            Some((m.id.clone(), read_blob(dir, sealer, &m.id)?.ok_or(m)))
        }
        None => None,
    };
    let is_new = prev.is_none();
    let (id, before, created_at, sudo, eol, bom) = match prev {
        Some((id, Ok(mut v))) => (
            id,
            std::mem::take(&mut v.before),
            v.meta.created_at,
            v.meta.sudo || input.sudo,
            v.meta.eol,
            v.meta.bom,
        ),
        Some((id, Err(m))) => (
            id,
            std::mem::take(&mut input.before),
            m.created_at,
            input.sudo,
            input.eol,
            input.bom,
        ),
        None => (
            uuid::Uuid::new_v4().to_string(),
            std::mem::take(&mut input.before),
            now,
            input.sudo,
            input.eol,
            input.bom,
        ),
    };
    let after = std::mem::take(&mut input.after);
    let (added, removed) = line_stats(&before, &after);
    let version = Version {
        meta: VersionMeta {
            id,
            created_at,
            updated_at: now,
            session_id: std::mem::take(&mut input.session_id),
            profile_id: input.profile_id.take(),
            protocol: std::mem::take(&mut input.protocol),
            host: std::mem::take(&mut input.host),
            path: std::mem::take(&mut input.path),
            before_bytes: before.len() as u64,
            after_bytes: after.len() as u64,
            added,
            removed,
            sudo,
            eol,
            bom,
        },
        before,
        after,
    };
    // The blob first: an index never lists a blob that is not on disk. An update replaces the blob atomically.
    write_blob(dir, sealer, &version)?;
    index.push(version.meta.clone());
    let gone = prune(&mut index, now);
    if let Err(e) = write_index(dir, sealer, &index) {
        if is_new {
            let _ = super::remove_if_exists(&blob_path(dir, &version.meta.id));
        }
        return Err(e);
    }
    remove_blobs(dir, &gone);
    if is_new {
        remove_orphans(dir, &index, now);
    }
    Ok(version.meta.clone())
}

fn get(dir: &Path, sealer: &Sealer, id: &str, now: u64) -> CmdResult<Version> {
    if !valid_id(id) {
        return Err(BAD.into());
    }
    if !load(dir, sealer, now)?.iter().any(|m| m.id == id) {
        return Err(NOT_FOUND.into());
    }
    read_blob(dir, sealer, id)?.ok_or_else(|| NOT_FOUND.into())
}

// ---------- folders: current, staged re-seal, set aside ----------

fn remove_dir(dir: &Path) -> CmdResult<()> {
    match fs::remove_dir_all(dir) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(crate::err!(
            "err.fs.deletePath",
            path = dir.display(),
            error = e
        )),
        _ => Ok(()),
    }
}

fn rename(from: &Path, to: &Path) -> CmdResult<()> {
    fs::rename(from, to)
        .map_err(|e| crate::err!("err.fs.writePath", path = to.display(), error = e))
}

impl Vault {
    pub(super) fn versions_dir(&self) -> PathBuf {
        self.config_dir.join("versions")
    }
    fn versions_next_dir(&self) -> PathBuf {
        self.config_dir.join("versions.next")
    }
    fn versions_old_dir(&self) -> PathBuf {
        self.config_dir.join("versions.old")
    }

    /// Finishes or rolls back an interrupted re-seal (see the module comment).
    fn versions_settle(&self, sealer: &Sealer) -> CmdResult<()> {
        let (cur, next, old) = (
            self.versions_dir(),
            self.versions_next_dir(),
            self.versions_old_dir(),
        );
        if next.exists() {
            let staged = read_vault_file(&next.join(INDEX))
                .ok()
                .and_then(|b| open::<Vec<VersionMeta>>(INDEX_MAGIC, &b, sealer));
            if staged.is_some() {
                remove_dir(&old)?;
                if cur.exists() {
                    rename(&cur, &old)?;
                }
                rename(&next, &cur)?;
                #[cfg(unix)]
                if let Err(e) = fs::File::open(&self.config_dir).and_then(|d| d.sync_all()) {
                    eprintln!("could not sync folder ({}): {e}", self.config_dir.display());
                }
            } else {
                remove_dir(&next)?;
            }
        }
        if old.exists() {
            if cur.exists() {
                remove_dir(&old)?;
            } else {
                // Set aside for a swap whose new copy was not for this key: the old one is the valid store.
                rename(&old, &cur)?;
            }
        }
        Ok(())
    }

    /// The open key, with leftovers of an interrupted re-seal settled.
    fn versions_sealer(&self) -> CmdResult<&Sealer> {
        let sealer = &self.open.as_ref().ok_or(LOCKED)?.sealer;
        self.versions_settle(sealer)?;
        Ok(sealer)
    }

    pub(super) fn versions_put(&self, input: VersionInput, now: u64) -> CmdResult<VersionMeta> {
        let sealer = self.versions_sealer()?;
        put(&self.versions_dir(), sealer, input, now)
    }

    pub(super) fn versions_get(&self, id: &str, now: u64) -> CmdResult<Version> {
        let sealer = self.versions_sealer()?;
        get(&self.versions_dir(), sealer, id, now)
    }

    pub(super) fn versions_list(&self, now: u64) -> CmdResult<Vec<VersionMeta>> {
        let sealer = self.versions_sealer()?;
        load(&self.versions_dir(), sealer, now)
    }

    pub(super) fn versions_clear(&self) -> CmdResult<()> {
        self.open.as_ref().ok_or(LOCKED)?;
        self.versions_remove_all()
    }

    /// Every version folder, current or left over (history clear, vault reset; works while locked).
    pub(super) fn versions_remove_all(&self) -> CmdResult<()> {
        for dir in [
            self.versions_next_dir(),
            self.versions_dir(),
            self.versions_old_dir(),
        ] {
            remove_dir(&dir)?;
        }
        Ok(())
    }

    /// Password change, before the vault file is written: copies every readable version, sealed with `next`, into
    /// `versions.next/` (index last). Nothing current changes; on error the staged copy is removed.
    pub(super) fn versions_stage_reseal(&self, current: &Sealer, next: &Sealer) -> CmdResult<()> {
        self.versions_settle(current)?;
        let (cur, staged) = (self.versions_dir(), self.versions_next_dir());
        if !cur.exists() {
            return Ok(());
        }
        let index = load(&cur, current, now_ms())?;
        let result = (|| {
            let mut kept = Vec::with_capacity(index.len());
            for m in index {
                // An unreadable blob is not carried over; a read error fails the change instead.
                let Some(v) = read_blob(&cur, current, &m.id)? else {
                    continue;
                };
                ensure_private_dir(&staged)?;
                super::replace_file(&blob_path(&staged, &m.id), &next.seal(BLOB_MAGIC, &v)?)?;
                kept.push(m);
            }
            if !kept.is_empty() {
                super::sync_folder(&staged);
            }
            write_index(&staged, next, &kept)
        })();
        if result.is_err()
            && let Err(e) = remove_dir(&staged)
        {
            eprintln!("Could not remove the staged file versions: {e}");
        }
        result
    }

    /// Password change, after the vault file was written with `next`: swaps the staged copy in. A failure here is
    /// finished by the next access (the staged index opens with the vault's key).
    pub(super) fn versions_commit_reseal(&self, next: &Sealer) {
        if let Err(e) = self.versions_settle(next) {
            eprintln!("Could not switch to the re-sealed file versions: {e}");
        }
    }

    /// Password change failed after staging: the staged copy (sealed with a key no vault uses) is dropped.
    pub(super) fn versions_discard_reseal(&self) {
        if let Err(e) = remove_dir(&self.versions_next_dir()) {
            eprintln!("Could not remove the staged file versions: {e}");
        }
    }
}

// ---------- commands ----------

#[tauri::command]
pub async fn versions_put(version: VersionInput) -> CmdResult<VersionMeta> {
    tokio::task::spawn_blocking(move || vault()?.versions_put(version, now_ms()))
        .await
        .map_err(|e| crate::err!("err.vault.write", error = e))?
}

#[tauri::command]
pub async fn versions_get(id: String) -> CmdResult<Version> {
    tokio::task::spawn_blocking(move || vault()?.versions_get(&id, now_ms()))
        .await
        .map_err(|e| crate::err!("err.vault.read", error = e))?
}

#[tauri::command]
pub async fn versions_list() -> CmdResult<Vec<VersionMeta>> {
    tokio::task::spawn_blocking(|| vault()?.versions_list(now_ms()))
        .await
        .map_err(|e| crate::err!("err.vault.read", error = e))?
}

#[tauri::command]
pub async fn versions_clear() -> CmdResult<()> {
    tokio::task::spawn_blocking(|| vault()?.versions_clear())
        .await
        .map_err(|e| crate::err!("err.vault.write", error = e))?
}

#[cfg(test)]
mod tests;
