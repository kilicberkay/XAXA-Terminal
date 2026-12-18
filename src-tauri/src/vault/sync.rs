//! Sync of the vault file between devices (Syncthing, Nextcloud, iCloud...): last writer wins per entry.
//!
//! Every entry has a key: a profile with its secrets (`p:id`), an identity with its password (`i:id`), a snippet
//! (`s:id`), a group's defaults (`g:path`), a known_hosts line (`h:line`), a certificate pin (`c:key`) and a trash
//! entry (`t:id`). `SyncMeta` records when each was last changed (`modified`) or removed (`deleted`, a tombstone);
//! `Vault::update` stamps what its change touched. Merging the file another device wrote takes, per entry, the side
//! that changed it last, so edits, deletions and restores all propagate.
//!
//! - A missing stamp counts as 0: vaults from older versions, and files rewritten by an older version (it ignores
//!   and drops `sync`). An entry one side has and the other does not know is kept, so nothing is lost; any stamped
//!   change beats an unstamped one.
//! - Stamps are wall-clock milliseconds, raised past the entry's previous stamp: an edit always wins over the version
//!   it edited, even from a device whose clock is behind. Edits made on two devices before either saw the other's
//!   are decided by their clocks; a device whose clock runs ahead wins by its skew.
//! - Tombstones are kept for `TOMBSTONE_MAX_AGE_MS` (90 days): a device that has not synced for longer can bring a
//!   deleted entry back.
//! - Order (profiles, snippets) is this copy's; entries new from the file are appended. A reorder does not sync.
//! - Imports never use this: an export file carries no `sync`, and `merge` ignores one in a crafted file. Imported
//!   entries are stamped as this vault's own change.

use super::{Payload, merge};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use zeroize::{Zeroize, Zeroizing};

/// How long a deletion is remembered for devices that have not synced yet.
pub(crate) const TOMBSTONE_MAX_AGE_MS: u64 = 90 * 24 * 3600 * 1000;

/// Entry key → Unix time in milliseconds.
#[derive(Serialize, Deserialize, Clone, Default, Debug, PartialEq, Eq)]
#[serde(default)]
pub struct SyncMeta {
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub(super) modified: BTreeMap<String, u64>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub(super) deleted: BTreeMap<String, u64>,
}

impl SyncMeta {
    pub(super) fn is_empty(&self) -> bool {
        self.modified.is_empty() && self.deleted.is_empty()
    }
}

/// Entry key → its content (JSON; zeroized, it holds secrets).
type Entries = BTreeMap<String, Zeroizing<Vec<u8>>>;

pub(super) fn enc<T: Serialize>(v: &T) -> Zeroizing<Vec<u8>> {
    // Sized first like `Sealer::seal`: a growing buffer would leave copies of the secrets behind. Plain structs, maps
    // with string keys: serializing cannot fail.
    let mut size = super::Counter(0);
    let _ = serde_json::to_writer(&mut size, v);
    let mut buf = Zeroizing::new(Vec::with_capacity(size.0));
    let _ = serde_json::to_writer(&mut *buf, v);
    buf
}

pub(super) fn entries(d: &Payload) -> Entries {
    let mut out = Entries::new();
    let profiles: HashMap<&str, _> = d.profiles.iter().map(|p| (p.id.as_str(), p)).collect();
    let ids: BTreeSet<&str> = profiles
        .keys()
        .copied()
        .chain(d.secrets.keys().map(String::as_str))
        .chain(d.totp.keys().map(String::as_str))
        .chain(d.proxy_secrets.keys().map(String::as_str))
        .chain(d.ssh_keys.keys().map(String::as_str))
        .collect();
    for id in ids {
        let v = (
            profiles.get(id),
            d.secrets.get(id),
            d.totp.get(id),
            d.proxy_secrets.get(id),
            d.ssh_keys.get(id),
        );
        out.insert(format!("p:{id}"), enc(&v));
    }
    let identities: HashMap<&str, _> = d.identities.iter().map(|i| (i.id.as_str(), i)).collect();
    let ids: BTreeSet<&str> = identities
        .keys()
        .copied()
        .chain(d.identity_secrets.keys().map(String::as_str))
        .collect();
    for id in ids {
        let v = (identities.get(id), d.identity_secrets.get(id));
        out.insert(format!("i:{id}"), enc(&v));
    }
    for s in &d.snippets {
        out.insert(format!("s:{}", s.id), enc(s));
    }
    for (path, g) in &d.group_defaults {
        out.insert(format!("g:{path}"), enc(g));
    }
    for line in d
        .known_hosts
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
    {
        out.insert(format!("h:{line}"), Zeroizing::new(Vec::new()));
    }
    for (key, fingerprint) in &d.ftp_certs {
        out.insert(format!("c:{key}"), enc(fingerprint));
    }
    for t in &d.trash {
        out.insert(format!("t:{}", t.profile.id), enc(t));
    }
    out
}

fn last_stamp(m: &SyncMeta, key: &str) -> u64 {
    let (a, b) = (m.modified.get(key), m.deleted.get(key));
    a.max(b).copied().unwrap_or(0)
}

/// Stamps the entries `before` → `after` changed or removed with `now` (or just past their previous stamp), and drops
/// tombstones older than `TOMBSTONE_MAX_AGE_MS`.
pub(super) fn stamp_changes(before: &Payload, after: &mut Payload, now: u64) {
    let (old, new) = (entries(before), entries(after));
    let m = &mut after.sync;
    for (key, v) in &new {
        if old.get(key) != Some(v) {
            let t = now.max(last_stamp(m, key).saturating_add(1));
            m.deleted.remove(key);
            m.modified.insert(key.clone(), t);
        }
    }
    for key in old.keys().filter(|k| !new.contains_key(*k)) {
        let t = now.max(last_stamp(m, key).saturating_add(1));
        m.modified.remove(key);
        m.deleted.insert(key.clone(), t);
    }
    m.modified.retain(|k, _| new.contains_key(k));
    m.deleted
        .retain(|_, t| now.saturating_sub(*t) <= TOMBSTONE_MAX_AGE_MS);
}

/// One side's state of an entry: when, and its content (None: deleted). Compared as a whole so both devices pick the
/// same winner: the later stamp, then present over deleted, then the larger content.
type State<'a> = (u64, Option<&'a [u8]>);

fn state<'a>(e: &'a Entries, m: &SyncMeta, key: &str) -> Option<State<'a>> {
    match e.get(key) {
        Some(v) => Some((
            m.modified.get(key).copied().unwrap_or(0),
            Some(v.as_slice()),
        )),
        None => m.deleted.get(key).map(|t| (*t, None)),
    }
}

/// Merges the vault's own file written on another device (`ext`) into `d`: per entry, the later change wins.
/// Host keys new from the file are still checked against the vault and ~/.ssh/known_hosts like any merged line.
pub(super) fn sync_merge(d: &mut Payload, ext: &Payload, user_known_hosts: Option<&str>) {
    let (mine, theirs) = (entries(d), entries(ext));
    let keys: BTreeSet<String> = mine
        .keys()
        .chain(theirs.keys())
        .chain(d.sync.deleted.keys())
        .chain(ext.sync.deleted.keys())
        .cloned()
        .collect();
    let mut meta = SyncMeta::default();
    let mut new_hosts = String::new();
    let mut removed_hosts: std::collections::HashSet<&str> = std::collections::HashSet::new();

    // O(1) indexes over `ext` vectors and batched O(N) updates for `d` vectors (avoids O(N^2) scans).
    let ext_profiles: HashMap<&str, usize> = ext
        .profiles
        .iter()
        .enumerate()
        .map(|(i, p)| (p.id.as_str(), i))
        .collect();
    let ext_identities: HashMap<&str, usize> = ext
        .identities
        .iter()
        .enumerate()
        .map(|(i, x)| (x.id.as_str(), i))
        .collect();
    let ext_snippets: HashMap<&str, usize> = ext
        .snippets
        .iter()
        .enumerate()
        .map(|(i, s)| (s.id.as_str(), i))
        .collect();
    let ext_trash: HashMap<&str, usize> = ext
        .trash
        .iter()
        .enumerate()
        .map(|(i, t)| (t.profile.id.as_str(), i))
        .collect();

    let mut profile_ops: HashMap<&str, Option<usize>> = HashMap::new();
    let mut identity_ops: HashMap<&str, Option<usize>> = HashMap::new();
    let mut snippet_ops: HashMap<&str, Option<usize>> = HashMap::new();
    let mut trash_ops: HashMap<&str, Option<usize>> = HashMap::new();

    macro_rules! set_map {
        ($map:ident, $id:expr, $from:expr) => {
            match $from.and_then(|f: &Payload| f.$map.get($id)) {
                Some(v) => {
                    d.$map.insert($id.to_string(), v.clone());
                }
                None => {
                    d.$map.remove($id);
                }
            }
        };
    }

    for key in &keys {
        let a = state(&mine, &d.sync, key);
        let b = state(&theirs, &ext.sync, key);
        let won = match (a, b) {
            (Some(a), Some(b)) if b > a => b,
            (None, Some(b)) => b,
            (Some(a), _) => a,
            (None, None) => continue,
        };
        match won {
            (t, Some(_)) if t > 0 => {
                meta.modified.insert(key.clone(), t);
            }
            (_, Some(_)) => {}
            (t, None) => {
                meta.deleted.insert(key.clone(), t);
            }
        }
        if a == Some(won) || a.is_some_and(|a| a.1 == won.1) {
            continue;
        }
        let from = won.1.map(|_| ext);
        let Some((kind, id)) = key.split_once(':') else {
            continue;
        };
        match kind {
            "p" => {
                profile_ops.insert(id, from.and_then(|_| ext_profiles.get(id).copied()));
                set_map!(secrets, id, from);
                set_map!(totp, id, from);
                set_map!(proxy_secrets, id, from);
                set_map!(ssh_keys, id, from);
            }
            "i" => {
                identity_ops.insert(id, from.and_then(|_| ext_identities.get(id).copied()));
                set_map!(identity_secrets, id, from);
            }
            "s" => {
                snippet_ops.insert(id, from.and_then(|_| ext_snippets.get(id).copied()));
            }
            "g" => set_map!(group_defaults, id, from),
            "c" => set_map!(ftp_certs, id, from),
            "t" => {
                trash_ops.insert(id, from.and_then(|_| ext_trash.get(id).copied()));
            }
            "h" => {
                if from.is_some() {
                    new_hosts.push_str(id);
                    new_hosts.push('\n');
                } else {
                    removed_hosts.insert(id);
                }
            }
            _ => {}
        }
    }

    fn apply_vec_ops<T: Clone>(
        dst: &mut Vec<T>,
        src: &[T],
        ops: &mut HashMap<&str, Option<usize>>,
        id_of: impl Fn(&T) -> &str,
    ) {
        if ops.is_empty() {
            return;
        }
        dst.retain_mut(|item| match ops.remove(id_of(item)) {
            Some(Some(idx)) => {
                *item = src[idx].clone();
                true
            }
            Some(None) => false,
            None => true,
        });
        let mut additions: Vec<usize> = ops.values().filter_map(|v| *v).collect();
        additions.sort_unstable();
        for idx in additions {
            dst.push(src[idx].clone());
        }
    }

    apply_vec_ops(&mut d.profiles, &ext.profiles, &mut profile_ops, |p| &p.id);
    apply_vec_ops(&mut d.identities, &ext.identities, &mut identity_ops, |i| {
        &i.id
    });
    apply_vec_ops(&mut d.snippets, &ext.snippets, &mut snippet_ops, |s| &s.id);
    apply_vec_ops(&mut d.trash, &ext.trash, &mut trash_ops, |t| &t.profile.id);

    if !removed_hosts.is_empty() {
        let mut old = std::mem::take(&mut d.known_hosts);
        for l in old.lines().filter(|l| !removed_hosts.contains(l.trim())) {
            d.known_hosts.push_str(l);
            d.known_hosts.push('\n');
        }
        old.zeroize();
    }

    d.sync = meta;
    d.trash.sort_by_key(|t| t.deleted_at);
    if !new_hosts.is_empty() {
        let mut hosts = Payload::empty();
        hosts.known_hosts = new_hosts;
        merge(d, &hosts, false, user_known_hosts);
    }
}

/// Whether `merged` (this vault after `sync_merge` with `ext`) has changes the file lacks. A host key line of the file
/// that was refused here is not one: writing the file without it would make the device that accepted it put it back,
/// and both would rewrite the file for as long as they run.
/// shortcut: this vault's next real change still drops the refused line from the file until a device that accepted it
/// writes again; keep refused lines in the payload if that gets reported.
pub(super) fn needs_write(merged: &Payload, ext: &Payload) -> bool {
    let (ours, mut theirs) = (entries(merged), entries(ext));
    theirs.retain(|k, _| {
        !k.starts_with("h:") || ours.contains_key(k) || merged.sync.deleted.contains_key(k)
    });
    ours != theirs || merged.sync != ext.sync
}
