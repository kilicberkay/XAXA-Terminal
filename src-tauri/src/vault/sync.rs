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

fn entries(d: &Payload) -> Entries {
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
            let t = now.max(last_stamp(m, key) + 1);
            m.deleted.remove(key);
            m.modified.insert(key.clone(), t);
        }
    }
    for key in old.keys().filter(|k| !new.contains_key(*k)) {
        let t = now.max(last_stamp(m, key) + 1);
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
        match (won.1, key.strip_prefix("h:")) {
            (Some(_), Some(line)) => {
                new_hosts.push_str(line);
                new_hosts.push('\n');
            }
            (Some(_), None) => take(d, key, Some(ext)),
            (None, _) => take(d, key, None),
        }
    }
    d.sync = meta;
    d.trash.sort_by_key(|t| t.deleted_at);
    if !new_hosts.is_empty() {
        let mut hosts = Payload::empty();
        hosts.known_hosts = new_hosts;
        merge(d, &hosts, false, user_known_hosts);
    }
}

/// Sets entry `key` in `d` to its content in `from`, or removes it (`None`).
fn take(d: &mut Payload, key: &str, from: Option<&Payload>) {
    fn set_vec<T: Clone>(v: &mut Vec<T>, same: impl Fn(&T) -> bool, new: Option<&T>) {
        match (v.iter().position(same), new) {
            (Some(i), Some(n)) => v[i] = n.clone(),
            (Some(i), None) => {
                v.remove(i);
            }
            (None, Some(n)) => v.push(n.clone()),
            (None, None) => {}
        }
    }
    macro_rules! set_map {
        ($map:ident, $id:expr) => {
            match from.and_then(|f| f.$map.get($id)) {
                Some(v) => {
                    d.$map.insert($id.to_string(), v.clone());
                }
                None => {
                    d.$map.remove($id);
                }
            }
        };
    }
    let Some((kind, id)) = key.split_once(':') else {
        return;
    };
    match kind {
        "p" => {
            let p = from.and_then(|f| f.profiles.iter().find(|p| p.id == id));
            set_vec(&mut d.profiles, |p| p.id == id, p);
            set_map!(secrets, id);
            set_map!(totp, id);
            set_map!(proxy_secrets, id);
            set_map!(ssh_keys, id);
        }
        "i" => {
            let i = from.and_then(|f| f.identities.iter().find(|i| i.id == id));
            set_vec(&mut d.identities, |i| i.id == id, i);
            set_map!(identity_secrets, id);
        }
        "s" => {
            let s = from.and_then(|f| f.snippets.iter().find(|s| s.id == id));
            set_vec(&mut d.snippets, |s| s.id == id, s);
        }
        "g" => set_map!(group_defaults, id),
        "c" => set_map!(ftp_certs, id),
        "t" => {
            let t = from.and_then(|f| f.trash.iter().find(|t| t.profile.id == id));
            set_vec(&mut d.trash, |t| t.profile.id == id, t);
        }
        // Host lines are only removed here; new ones go through `merge`.
        "h" => {
            let mut old = std::mem::take(&mut d.known_hosts);
            for l in old.lines().filter(|l| l.trim() != id) {
                d.known_hosts.push_str(l);
                d.known_hosts.push('\n');
            }
            old.zeroize();
        }
        _ => {}
    }
}
