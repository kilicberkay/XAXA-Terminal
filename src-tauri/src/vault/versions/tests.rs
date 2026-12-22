use super::super::{
    Kdf, Sealer, VAULT_MAGIC, Vault, WRONG_PASSWORD, portable_data_dir_for, unseal,
};
use super::*;

const PW: &str = "test-password-123";
const PW2: &str = "new-password-123";
const TINY: Kdf = Kdf { m: 8, t: 1, p: 1 };
const DAY: u64 = 24 * 3600 * 1000;
const NOW: u64 = 1_800_000_000_000;

struct TempDir(PathBuf);
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn temp() -> TempDir {
    TempDir(std::env::temp_dir().join(format!("xaxa-versions-{}", uuid::Uuid::new_v4())))
}

fn vault_in(t: &TempDir) -> Vault {
    Vault::new(t.0.join("config"), t.0.join("data"), TINY)
}

fn created(t: &TempDir) -> Vault {
    let mut v = vault_in(t);
    v.create(PW).unwrap();
    v
}

fn input(session: &str, path: &str, before: &str, after: &str) -> VersionInput {
    VersionInput {
        session_id: session.into(),
        profile_id: Some("profile-1".into()),
        protocol: "sftp".into(),
        host: "user@192.0.2.10:22".into(),
        path: path.into(),
        before: before.into(),
        after: after.into(),
        sudo: false,
        eol: Eol::Lf,
        bom: false,
    }
}

fn with(mut i: VersionInput, f: impl FnOnce(&mut VersionInput)) -> VersionInput {
    f(&mut i);
    i
}

fn sealer(v: &Vault) -> &Sealer {
    &v.open.as_ref().unwrap().sealer
}

fn ids(v: &Vault, now: u64) -> Vec<String> {
    v.versions_list(now)
        .unwrap()
        .into_iter()
        .map(|m| m.id)
        .collect()
}

fn texts(v: &Vault, id: &str, now: u64) -> (String, String) {
    let got = v.versions_get(id, now).unwrap();
    (got.before.clone(), got.after.clone())
}

fn meta(id: &str, updated_at: u64, path: &str, bytes: u64) -> VersionMeta {
    VersionMeta {
        id: id.into(),
        created_at: updated_at,
        updated_at,
        session_id: id.into(),
        profile_id: None,
        protocol: "sftp".into(),
        host: "user@192.0.2.10:22".into(),
        path: path.into(),
        before_bytes: bytes,
        after_bytes: 0,
        added: 0,
        removed: 0,
        sudo: false,
        eol: Eol::Lf,
        bom: false,
    }
}

fn meta_ids(index: &[VersionMeta]) -> Vec<&str> {
    index.iter().map(|m| m.id.as_str()).collect()
}

#[cfg(unix)]
fn mode(p: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    fs::metadata(p).unwrap().permissions().mode() & 0o777
}

#[test]
fn put_get_list_delete_clear_roundtrip() {
    let t = temp();
    let v = created(&t);
    assert!(v.versions_list(NOW).unwrap().is_empty());
    assert!(
        !v.versions_dir().exists(),
        "listing an empty store creates nothing"
    );

    let a = v
        .versions_put(input("s1", "/etc/app.conf", "port=1\n", "port=2\n"), NOW)
        .unwrap();
    assert!(valid_id(&a.id));
    assert_eq!((a.created_at, a.updated_at), (NOW, NOW));
    assert_eq!((a.before_bytes, a.after_bytes), (7, 7));
    assert_eq!((a.added, a.removed), (1, 1));
    assert_eq!(a.host, "user@192.0.2.10:22");
    let b = v
        .versions_put(input("s2", "/srv/b.txt", "", "hello\n"), NOW + 1)
        .unwrap();
    assert_eq!(ids(&v, NOW + 1), [a.id.clone(), b.id.clone()]);
    assert_eq!(
        texts(&v, &a.id, NOW + 1),
        ("port=1\n".into(), "port=2\n".into())
    );
    let full = v.versions_get(&b.id, NOW + 1).unwrap();
    assert_eq!(full.meta, b);

    // Sealed with their own magics: no plaintext on disk, and neither opens as a vault file.
    let dir = v.versions_dir();
    let index = fs::read(dir.join(INDEX)).unwrap();
    let blob = fs::read(blob_path(&dir, &a.id)).unwrap();
    assert_eq!(&index[..8], INDEX_MAGIC);
    assert_eq!(&blob[..8], BLOB_MAGIC);
    for bytes in [&index, &blob] {
        assert!(!bytes.windows(6).any(|w| w == b"port=1"));
        assert!(!bytes.windows(8).any(|w| w == b"app.conf"));
        assert!(unseal(VAULT_MAGIC, bytes, PW, WRONG_PASSWORD).is_err());
    }
    // The index holds metadata only, never file content.
    let (_, plain) = decrypt(
        INDEX_MAGIC,
        &index,
        |_, _| Ok(sealer(&v).key.clone()),
        UNKNOWN_FORMAT,
    )
    .unwrap();
    let plain = String::from_utf8(plain.to_vec()).unwrap();
    assert!(
        plain.contains("app.conf") && !plain.contains("port=1") && !plain.contains("\"before\"")
    );
    #[cfg(unix)]
    {
        assert_eq!(mode(&dir), 0o700);
        assert_eq!(mode(&dir.join(INDEX)), 0o600);
        assert_eq!(mode(&blob_path(&dir, &a.id)), 0o600);
    }

    // Another instance with the same password reads the same store.
    let mut fresh = vault_in(&t);
    fresh.unlock(PW).unwrap();
    assert_eq!(ids(&fresh, NOW + 1), [a.id.clone(), b.id.clone()]);

    v.versions_clear().unwrap();
    assert!(!dir.exists());
    assert!(v.versions_list(NOW + 1).unwrap().is_empty());
    v.versions_clear().unwrap();
}

#[test]
fn locked_vault_returns_locked() {
    let t = temp();
    let mut v = vault_in(&t);
    let id = uuid::Uuid::new_v4().to_string();
    let check = |v: &Vault| {
        assert_eq!(
            v.versions_put(input("s1", "/a", "", "x"), NOW).unwrap_err(),
            LOCKED
        );
        assert_eq!(v.versions_get(&id, NOW).unwrap_err(), LOCKED);
        assert_eq!(v.versions_list(NOW).unwrap_err(), LOCKED);
        assert_eq!(v.versions_clear().unwrap_err(), LOCKED);
    };
    check(&v);
    v.create(PW).unwrap();
    v.versions_put(input("s1", "/a", "", "x"), NOW).unwrap();
    v.lock();
    check(&v);
    // Locked operations leave the store alone.
    v.unlock(PW).unwrap();
    assert_eq!(v.versions_list(NOW).unwrap().len(), 1);
}

#[test]
fn same_session_updates_its_version_and_keeps_the_first_before() {
    let t = temp();
    let v = created(&t);
    let mut first = input("s1", "/etc/hosts", "a\nb\nc\n", "a\nB\nc\n");
    first.eol = Eol::Crlf;
    first.bom = true;
    let one = v.versions_put(first, NOW).unwrap();
    assert_eq!((one.added, one.removed), (1, 1));

    let mut second = input("s1", "/etc/hosts", "a\nB\nc\n", "a\nB\nc\nd\ne\n");
    second.sudo = true;
    let two = v.versions_put(second, NOW + 10).unwrap();
    assert_eq!(two.id, one.id, "history entries point to a stable id");
    assert_eq!((two.created_at, two.updated_at), (NOW, NOW + 10));
    // Stats compare the session's first before with the latest after.
    assert_eq!((two.added, two.removed), (3, 1));
    assert_eq!((two.before_bytes, two.after_bytes), (6, 10));
    // eol/bom describe the first before; sudo sticks once any save used it.
    assert_eq!((two.eol, two.bom, two.sudo), (Eol::Crlf, true, true));
    let three = v
        .versions_put(input("s1", "/etc/hosts", "x", "a\nb\nc\n"), NOW + 20)
        .unwrap();
    assert!(three.sudo);
    assert_eq!((three.added, three.removed), (0, 0));
    assert_eq!(ids(&v, NOW + 20), std::slice::from_ref(&one.id));
    assert_eq!(
        texts(&v, &one.id, NOW + 20),
        ("a\nb\nc\n".into(), "a\nb\nc\n".into())
    );

    // Another session on the same file is its own version.
    let other = v
        .versions_put(input("s2", "/etc/hosts", "a\nb\nc\n", "z\n"), NOW + 30)
        .unwrap();
    assert_ne!(other.id, one.id);
    assert_eq!(v.versions_list(NOW + 30).unwrap().len(), 2);

    // A session id is bound to its file: it cannot overwrite another file's version.
    for bad in [
        input("s1", "/etc/passwd", "", "x"),
        with(input("s1", "/etc/hosts", "", "x"), |i| {
            i.host = "user@198.51.100.7:22".into();
        }),
        with(input("s1", "/etc/hosts", "", "x"), |i| {
            i.profile_id = None;
        }),
    ] {
        assert_eq!(v.versions_put(bad, NOW + 40).unwrap_err(), BAD);
    }
    assert_eq!(
        texts(&v, &one.id, NOW + 40),
        ("a\nb\nc\n".into(), "a\nb\nc\n".into())
    );
}

#[test]
fn a_lost_blob_keeps_its_id_and_starts_over() {
    let t = temp();
    let v = created(&t);
    let one = v
        .versions_put(input("s1", "/a", "old", "mid"), NOW)
        .unwrap();
    fs::write(blob_path(&v.versions_dir(), &one.id), b"corrupt").unwrap();
    assert_eq!(v.versions_get(&one.id, NOW).unwrap_err(), NOT_FOUND);
    let two = v
        .versions_put(input("s1", "/a", "mid", "new"), NOW + 1)
        .unwrap();
    assert_eq!((two.id.as_str(), two.created_at), (one.id.as_str(), NOW));
    assert_eq!(texts(&v, &one.id, NOW + 1), ("mid".into(), "new".into()));
}

#[test]
fn line_stats_cases() {
    assert_eq!(line_stats("", ""), (0, 0));
    assert_eq!(line_stats("a\nb\n", "a\nb\n"), (0, 0));
    assert_eq!(line_stats("", "a\nb\n"), (2, 0));
    assert_eq!(line_stats("a\nb\n", ""), (0, 2));
    assert_eq!(line_stats("a\nb\nc\n", "a\nx\nc\n"), (1, 1));
    // CRLF and LF are the same lines
    assert_eq!(line_stats("a\r\nb\r\n", "a\nb\n"), (0, 0));
    // Two separate edits count only the changed lines, not the middle between them
    let mid: String = (0..100).map(|i| format!("line {i}\n")).collect();
    let before = format!("top\n{mid}bottom\n");
    let after = format!("TOP\n{mid}BOTTOM\nextra\n");
    assert_eq!(line_stats(&before, &after), (3, 2));
    // Moved block: delete + insert
    assert_eq!(line_stats("a\nb\nc\n", "c\na\nb\n"), (1, 1));
    // Past the bound, the whole changed middle counts
    let many_a: String = (0..3000).map(|i| format!("a{i}\n")).collect();
    let many_b: String = (0..2500).map(|i| format!("b{i}\n")).collect();
    assert_eq!(
        line_stats(&format!("h\n{many_a}t\n"), &format!("h\n{many_b}t\n")),
        (2500, 3000)
    );
    assert_eq!(edit_distance(&["x"; 0], &["y"; 0]), Some(0));
}

#[test]
fn per_file_cap_drops_the_oldest_of_that_file_only() {
    let t = temp();
    let v = created(&t);
    let mut same = Vec::new();
    for i in 0..VERSIONS_MAX_PER_FILE as u64 + 2 {
        same.push(
            v.versions_put(input(&format!("s{i}"), "/same", "b", "a"), NOW + i)
                .unwrap()
                .id,
        );
        if i == 0 {
            // Another file on the same host, and the same path on another server without a profile
            v.versions_put(input("other", "/other", "b", "a"), NOW)
                .unwrap();
            let host_only = with(input("host", "/same", "b", "a"), |i| {
                i.profile_id = None;
            });
            v.versions_put(host_only, NOW).unwrap();
        }
    }
    let list = v.versions_list(NOW + 30).unwrap();
    let kept: Vec<&str> = list
        .iter()
        .filter(|m| m.path == "/same" && m.profile_id.is_some())
        .map(|m| m.id.as_str())
        .collect();
    let expected: Vec<&str> = same[2..].iter().map(String::as_str).collect();
    assert_eq!(kept, expected);
    assert_eq!(list.len(), VERSIONS_MAX_PER_FILE + 2);
    // Evicted blobs are removed from disk
    for id in &same[..2] {
        assert!(!blob_path(&v.versions_dir(), id).exists());
        assert_eq!(v.versions_get(id, NOW + 30).unwrap_err(), NOT_FOUND);
    }
}

#[test]
fn versions_expire_after_30_days() {
    let t = temp();
    let v = created(&t);
    let old = v.versions_put(input("s1", "/a", "1", "2"), NOW).unwrap();
    let newer = v
        .versions_put(input("s2", "/b", "1", "2"), NOW + 2 * DAY)
        .unwrap();
    assert_eq!(
        ids(&v, NOW + VERSIONS_MAX_AGE_MS),
        [old.id.clone(), newer.id.clone()]
    );
    // Updated sessions count from their last save
    assert_eq!(
        ids(&v, NOW + VERSIONS_MAX_AGE_MS + 1),
        std::slice::from_ref(&newer.id)
    );
    assert!(!blob_path(&v.versions_dir(), &old.id).exists());
    assert_eq!(
        v.versions_get(&old.id, NOW + VERSIONS_MAX_AGE_MS + 1)
            .unwrap_err(),
        NOT_FOUND
    );
    // A clock set back does not drop newer entries
    assert_eq!(ids(&v, NOW), std::slice::from_ref(&newer.id));
}

#[test]
fn prune_caps_total_bytes_and_count_oldest_first() {
    const MIB: u64 = 1 << 20;
    // Total: 6 versions of 10 MiB = 60 MiB; the two oldest go (newest 5 = 50 MiB fit exactly).
    let mut index: Vec<VersionMeta> = (0..6)
        .map(|i| meta(&format!("v{i}"), NOW - 10 + i, &format!("/f{i}"), 10 * MIB))
        .rev()
        .collect();
    let gone = prune(&mut index, NOW);
    assert_eq!(meta_ids(&gone), ["v0"]);
    assert_eq!(meta_ids(&index), ["v1", "v2", "v3", "v4", "v5"]);
    // One byte over: the next oldest goes too, even if a smaller older one would fit behind it.
    index.push(meta("v6", NOW, "/f6", 1));
    let gone = prune(&mut index, NOW);
    assert_eq!(meta_ids(&gone), ["v1"]);
    let total: u64 = index.iter().map(|m| m.before_bytes + m.after_bytes).sum();
    assert!(total <= VERSIONS_MAX_TOTAL_BYTES);

    // Count cap
    let mut many: Vec<VersionMeta> = (0..VERSIONS_MAX_COUNT as u64 + 3)
        .map(|i| meta(&format!("c{i}"), NOW - 5000 + i, &format!("/c{i}"), 0))
        .collect();
    let gone = prune(&mut many, NOW);
    assert_eq!(meta_ids(&gone), ["c0", "c1", "c2"]);
    assert_eq!(many.len(), VERSIONS_MAX_COUNT);

    // Expired and per-file drops do not count toward the total
    let mut mixed = vec![
        meta("old", NOW - VERSIONS_MAX_AGE_MS - 1, "/x", 40 * MIB),
        meta("keep", NOW - 1, "/y", 40 * MIB),
        meta("new", NOW, "/z", 10 * MIB),
    ];
    let gone = prune(&mut mixed, NOW);
    assert_eq!(meta_ids(&gone), ["old"]);
    assert_eq!(meta_ids(&mixed), ["keep", "new"]);
}

#[test]
fn total_cap_evicts_oldest_blobs_on_put() {
    let t = temp();
    let v = created(&t);
    let side = "x".repeat(VERSIONS_MAX_SIDE_BYTES);
    let mut all = Vec::new();
    for i in 0..6u64 {
        // 10 MiB each (before + after), on different files
        let m = v
            .versions_put(
                input(&format!("s{i}"), &format!("/f{i}"), &side, &side),
                NOW + i,
            )
            .unwrap();
        all.push(m.id);
    }
    assert_eq!(ids(&v, NOW + 6), all[1..]);
    assert!(!blob_path(&v.versions_dir(), &all[0]).exists());
}

#[test]
fn oversized_content_is_rejected() {
    let t = temp();
    let v = created(&t);
    let max = "x".repeat(VERSIONS_MAX_SIDE_BYTES);
    let over = "x".repeat(VERSIONS_MAX_SIDE_BYTES + 1);
    assert_eq!(
        v.versions_put(input("s1", "/a", &over, ""), NOW)
            .unwrap_err(),
        TOO_BIG
    );
    assert_eq!(
        v.versions_put(input("s1", "/a", "", &over), NOW)
            .unwrap_err(),
        TOO_BIG
    );
    // Multi-byte text counts in bytes, not characters
    let wide = "ü".repeat(VERSIONS_MAX_SIDE_BYTES / 2 + 1);
    assert_eq!(
        v.versions_put(input("s1", "/a", "", &wide), NOW)
            .unwrap_err(),
        TOO_BIG
    );
    assert!(!v.versions_dir().exists());
    let m = v.versions_put(input("s1", "/a", &max, &max), NOW).unwrap();
    assert_eq!(m.before_bytes, VERSIONS_MAX_SIDE_BYTES as u64);
}

#[test]
fn invalid_input_and_ids_are_rejected() {
    let t = temp();
    let v = created(&t);
    let ok = || input("s-1_A", "/a", "", "x");
    let long_path = format!("/{}", "a".repeat(MAX_PATH_BYTES));
    let bad: Vec<VersionInput> = vec![
        with(ok(), |i| {
            i.session_id = String::new();
        }),
        with(ok(), |i| {
            i.session_id = "../s".into();
        }),
        with(ok(), |i| {
            i.session_id = "s".repeat(MAX_TOKEN_CHARS + 1);
        }),
        with(ok(), |i| {
            i.profile_id = Some("p/1".into());
        }),
        with(ok(), |i| {
            i.profile_id = Some(String::new());
        }),
        with(ok(), |i| {
            i.protocol = String::new();
        }),
        with(ok(), |i| {
            i.protocol = "SFTP".into();
        }),
        with(ok(), |i| {
            i.protocol = "s".repeat(17);
        }),
        with(ok(), |i| {
            i.host = String::new();
        }),
        with(ok(), |i| {
            i.host = "user@192.0.2.10\n:22".into();
        }),
        with(ok(), |i| {
            i.host = "h".repeat(MAX_HOST_CHARS + 1);
        }),
        with(ok(), |i| {
            i.path = String::new();
        }),
        with(ok(), |i| {
            i.path = "/a\0b".into();
        }),
        with(ok(), |i| {
            i.path = long_path;
        }),
    ];
    for b in bad {
        assert_eq!(v.versions_put(b, NOW).unwrap_err(), BAD);
    }
    assert!(!v.versions_dir().exists());
    // Unusual but valid: unicode and newlines in a remote path, no profile, the longest fields
    let m = v
        .versions_put(
            with(ok(), |i| {
                i.profile_id = None;
                i.path = "/srv/ünïcode dir/a\nb.txt".into();
                i.session_id = "s".repeat(MAX_TOKEN_CHARS);
                i.host = "h".repeat(MAX_HOST_CHARS);
            }),
            NOW,
        )
        .unwrap();

    // Ids never reach a file path unless they are our own UUIDs.
    fs::write(v.versions_dir().join("secret.xaxa"), b"x").unwrap();
    for id in [
        "",
        "../index",
        "..",
        "index",
        "secret",
        "/etc/passwd",
        "..\\..\\x",
        "not-a-uuid",
        &m.id.to_uppercase(),
        &m.id.replace('-', ""),
        &format!("{}/../{}", m.id, m.id),
        &format!("{{{}}}", m.id),
    ] {
        assert_eq!(v.versions_get(id, NOW).unwrap_err(), BAD, "{id}");
    }
    assert!(v.versions_dir().join("secret.xaxa").exists());
    assert_eq!(
        v.versions_get(&uuid::Uuid::new_v4().to_string(), NOW)
            .unwrap_err(),
        NOT_FOUND
    );
    // Unknown fields from the frontend are refused at deserialization
    let json = serde_json::json!({
        "sessionId": "s", "protocol": "sftp", "host": "h", "path": "/a", "before": "", "after": "",
        "eol": "lf", "extra": 1
    });
    assert!(serde_json::from_value::<VersionInput>(json).is_err());
    let json = serde_json::json!({
        "sessionId": "s", "protocol": "sftp", "host": "h", "path": "/a", "before": "", "after": "", "eol": "cr"
    });
    assert!(serde_json::from_value::<VersionInput>(json).is_err());
}

#[test]
fn corrupt_index_is_rebuilt_from_blobs_and_kept_aside() {
    let t = temp();
    let v = created(&t);
    let a = v.versions_put(input("s1", "/a", "1", "2"), NOW).unwrap();
    let b = v
        .versions_put(input("s2", "/b", "1", "2"), NOW + 1)
        .unwrap();
    let dir = v.versions_dir();
    let good = fs::read(dir.join(INDEX)).unwrap();

    fs::write(dir.join(INDEX), b"garbage").unwrap();
    assert_eq!(ids(&v, NOW + 2), [a.id.clone(), b.id.clone()]);
    assert_eq!(fs::read(dir.join(INDEX_BAK)).unwrap(), b"garbage");
    // The rebuilt index was written: it opens again without the blobs
    assert!(
        open::<Vec<VersionMeta>>(INDEX_MAGIC, &fs::read(dir.join(INDEX)).unwrap(), sealer(&v))
            .is_some()
    );
    // A later corrupt index does not replace the first one kept aside
    let mut flipped = good.clone();
    *flipped.last_mut().unwrap() ^= 1;
    fs::write(dir.join(INDEX), &flipped).unwrap();
    assert_eq!(ids(&v, NOW + 2), [a.id.clone(), b.id.clone()]);
    assert_eq!(fs::read(dir.join(INDEX_BAK)).unwrap(), b"garbage");

    // A missing index is rebuilt too; a corrupt blob and stray files are skipped, not deleted
    fs::remove_file(dir.join(INDEX)).unwrap();
    fs::write(blob_path(&dir, &a.id), b"corrupt").unwrap();
    fs::write(dir.join("notes.txt"), b"x").unwrap();
    assert_eq!(ids(&v, NOW + 2), std::slice::from_ref(&b.id));
    assert!(blob_path(&dir, &a.id).exists());
    assert!(dir.join("notes.txt").exists());
    // A new put after a rebuild works and keeps the rest
    let c = v
        .versions_put(input("s3", "/c", "1", "2"), NOW + 3)
        .unwrap();
    assert_eq!(ids(&v, NOW + 3), [b.id.clone(), c.id.clone()]);
}

#[test]
fn another_vault_key_sees_an_empty_store_and_deletes_nothing() {
    let ta = temp();
    let a = created(&ta);
    let m = a.versions_put(input("s1", "/a", "1", "2"), NOW).unwrap();
    // Vault B (another key) on the same config folder: the versions of A do not open
    let dir = a.versions_dir();
    let mut other = vault_in(&ta);
    other.open = Some(super::super::Unlocked {
        sealer: Sealer::new("other-password-1", TINY).unwrap(),
        data: super::super::Payload::empty(),
    });
    assert!(other.versions_list(NOW).unwrap().is_empty());
    assert_eq!(other.versions_get(&m.id, NOW).unwrap_err(), NOT_FOUND);
    assert!(blob_path(&dir, &m.id).exists());
    // The unreadable index was kept aside, so vault A can still rebuild from its blobs
    assert!(dir.join(INDEX_BAK).exists());
    assert_eq!(ids(&a, NOW), std::slice::from_ref(&m.id));
}

#[test]
fn versions_of_another_key_go_once_they_are_past_the_retention() {
    let ta = temp();
    let a = created(&ta);
    let old = a.versions_put(input("s1", "/a", "1", "2"), NOW).unwrap();
    let dir = a.versions_dir();
    let mut other = vault_in(&ta);
    other.open = Some(super::super::Unlocked {
        sealer: Sealer::new("other-password-1", TINY).unwrap(),
        data: super::super::Payload::empty(),
    });
    let now = now_ms(); // the age comes from the file's own time
    other
        .versions_put(input("s2", "/b", "1", "2"), now)
        .unwrap();
    assert!(blob_path(&dir, &old.id).exists());
    let later = now + VERSIONS_MAX_AGE_MS + 60_000;
    let kept = other
        .versions_put(input("s3", "/c", "1", "2"), later)
        .unwrap();
    assert!(!blob_path(&dir, &old.id).exists());
    assert!(blob_path(&dir, &kept.id).exists());
}

#[test]
fn a_read_error_fails_without_overwriting() {
    let t = temp();
    let v = created(&t);
    let m = v.versions_put(input("s1", "/a", "1", "2"), NOW).unwrap();
    let dir = v.versions_dir();
    let index = fs::read(dir.join(INDEX)).unwrap();
    // The index is not a regular file: every operation fails, nothing is replaced
    fs::remove_file(dir.join(INDEX)).unwrap();
    fs::create_dir(dir.join(INDEX)).unwrap();
    let err = v.versions_put(input("s2", "/b", "", "x"), NOW).unwrap_err();
    assert!(err.starts_with("err.fs.read|"), "{err}");
    assert!(
        v.versions_list(NOW)
            .unwrap_err()
            .starts_with("err.fs.read|")
    );
    assert!(dir.join(INDEX).is_dir());
    fs::remove_dir(dir.join(INDEX)).unwrap();
    fs::write(dir.join(INDEX), &index).unwrap();
    assert_eq!(ids(&v, NOW), std::slice::from_ref(&m.id));

    // An unreadable blob of the same session fails the update instead of replacing it
    let blob = fs::read(blob_path(&dir, &m.id)).unwrap();
    fs::remove_file(blob_path(&dir, &m.id)).unwrap();
    fs::create_dir(blob_path(&dir, &m.id)).unwrap();
    let err = v
        .versions_put(input("s1", "/a", "2", "3"), NOW)
        .unwrap_err();
    assert!(err.starts_with("err.fs.read|"), "{err}");
    fs::remove_dir(blob_path(&dir, &m.id)).unwrap();
    fs::write(blob_path(&dir, &m.id), &blob).unwrap();
    assert_eq!(texts(&v, &m.id, NOW), ("1".into(), "2".into()));
}

/// Lets `n` more atomic writes succeed on this thread, then fails the next ones.
fn fail_writes_after(n: Option<usize>) {
    super::super::WRITES_LEFT.set(n);
}

fn tmp_files(dir: &Path) -> usize {
    fs::read_dir(dir)
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
        .count()
}

#[test]
fn a_failed_write_leaves_the_old_version_intact() {
    let t = temp();
    let v = created(&t);
    let m = v.versions_put(input("s1", "/a", "1", "2"), NOW).unwrap();
    let dir = v.versions_dir();
    let files = || {
        let mut names: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    };
    let before = files();

    // Update: the blob write fails
    fail_writes_after(Some(0));
    assert!(
        v.versions_put(input("s1", "/a", "2", "3"), NOW + 1)
            .is_err()
    );
    // New version: the blob is written, the index write fails; the new blob is taken back
    fail_writes_after(Some(1));
    assert!(v.versions_put(input("s2", "/b", "", "x"), NOW + 1).is_err());
    fail_writes_after(None);

    assert_eq!(files(), before);
    assert_eq!(tmp_files(&dir), 0);
    assert_eq!(ids(&v, NOW + 1), std::slice::from_ref(&m.id));
    let got = v.versions_get(&m.id, NOW + 1).unwrap();
    assert_eq!(
        (got.before.as_str(), got.after.as_str(), got.meta.updated_at),
        ("1", "2", NOW)
    );
}

fn seed(v: &Vault) -> (String, String) {
    let a = v
        .versions_put(input("s1", "/a", "one", "two"), NOW)
        .unwrap();
    let b = v
        .versions_put(input("s2", "/b", "three", "four"), NOW + 1)
        .unwrap();
    (a.id, b.id)
}

fn assert_seeded(v: &Vault, (a, b): &(String, String)) {
    assert_eq!(ids(v, NOW + 2), [a.clone(), b.clone()]);
    assert_eq!(texts(v, a, NOW + 2), ("one".into(), "two".into()));
    assert_eq!(texts(v, b, NOW + 2), ("three".into(), "four".into()));
    assert!(!v.versions_next_dir().exists());
    assert!(!v.versions_old_dir().exists());
}

fn opens_with(path: &Path, magic: &[u8; 8], s: &Sealer) -> bool {
    decrypt(
        magic,
        &fs::read(path).unwrap(),
        |_, _| Ok(s.key.clone()),
        UNKNOWN_FORMAT,
    )
    .is_ok()
}

#[test]
fn password_change_reseals_every_version() {
    let t = temp();
    let mut v = created(&t);
    let seeded = seed(&v);
    let dir = v.versions_dir();
    fs::write(dir.join(INDEX_BAK), b"old-key backup").unwrap();
    let old_key = sealer(&v).key.clone();
    let old = Sealer {
        key: old_key,
        kdf: TINY,
        salt: [0; 16],
    };
    v.change_password(PW, PW2).unwrap();
    assert_seeded(&v, &seeded);
    // Nothing opens with the old key any more, and the old-key backup is gone
    assert!(!opens_with(&dir.join(INDEX), INDEX_MAGIC, &old));
    assert!(!opens_with(&blob_path(&dir, &seeded.0), BLOB_MAGIC, &old));
    assert!(opens_with(
        &blob_path(&dir, &seeded.1),
        BLOB_MAGIC,
        sealer(&v)
    ));
    assert!(!dir.join(INDEX_BAK).exists());

    let mut fresh = vault_in(&t);
    fresh.unlock(PW2).unwrap();
    assert_seeded(&fresh, &seeded);

    // Without versions, a change creates no folder
    let t2 = temp();
    let mut empty = created(&t2);
    empty.change_password(PW, PW2).unwrap();
    assert!(!empty.versions_dir().exists() && !empty.versions_next_dir().exists());
}

/// Crash points of a password change, replayed by hand: the store is always whole for the key on disk.
#[test]
fn interrupted_password_change_leaves_a_whole_store() {
    for crash in ["staged", "vault-written", "mid-swap", "mid-swap-old-key"] {
        let t = temp();
        let mut v = created(&t);
        let seeded = seed(&v);
        let next = Sealer::new(PW2, TINY).unwrap();
        v.versions_stage_reseal(sealer(&v), &next).unwrap();
        assert!(v.versions_next_dir().join(INDEX).exists());
        if crash.starts_with("mid-swap") {
            fs::rename(v.versions_dir(), v.versions_old_dir()).unwrap();
        }
        if crash == "vault-written" || crash == "mid-swap" {
            // The vault file now has the new key: the next start opens with it
            v.open.as_mut().unwrap().sealer = next;
        }
        assert_seeded(&v, &seeded);
        let dir = v.versions_dir();
        assert!(
            opens_with(&dir.join(INDEX), INDEX_MAGIC, sealer(&v)),
            "{crash}"
        );
    }
}

#[test]
fn a_failed_reseal_changes_nothing() {
    let t = temp();
    let mut v = created(&t);
    let seeded = seed(&v);
    let vault_before = fs::read(v.path()).unwrap();
    // A blob that cannot be read: the change fails before the vault file is written
    let blob = blob_path(&v.versions_dir(), &seeded.0);
    let bytes = fs::read(&blob).unwrap();
    fs::remove_file(&blob).unwrap();
    fs::create_dir(&blob).unwrap();
    let err = v.change_password(PW, PW2).unwrap_err();
    assert!(err.starts_with("err.fs.read|"), "{err}");
    assert_eq!(fs::read(v.path()).unwrap(), vault_before);
    assert!(!v.versions_next_dir().exists());
    fs::remove_dir(&blob).unwrap();
    fs::write(&blob, bytes).unwrap();
    v.lock();
    v.unlock(PW).unwrap();
    assert_seeded(&v, &seeded);

    // A version that no longer opens is dropped by the change, the rest carried over
    fs::write(&blob, b"corrupt").unwrap();
    v.change_password(PW, PW2).unwrap();
    assert_eq!(ids(&v, NOW + 2), std::slice::from_ref(&seeded.1));
    assert!(!blob.exists());
}

#[test]
fn a_failed_vault_write_after_staging_keeps_the_old_password_and_versions() {
    let t = temp();
    let mut v = created(&t);
    let seeded = seed(&v);
    let vault_before = fs::read(v.path()).unwrap();
    // Two blobs and the index are staged, then the vault write fails
    fail_writes_after(Some(3));
    let err = v.change_password(PW, PW2).unwrap_err();
    fail_writes_after(None);
    assert!(err.starts_with("err.fs.writePath|"), "{err}");
    assert_eq!(fs::read(v.path()).unwrap(), vault_before);
    assert_seeded(&v, &seeded);
    let mut fresh = vault_in(&t);
    fresh.unlock(PW).unwrap();
    assert_seeded(&fresh, &seeded);

    // Staging itself fails halfway: nothing is left behind either
    fail_writes_after(Some(1));
    assert!(v.change_password(PW, PW2).is_err());
    fail_writes_after(None);
    assert_eq!(fs::read(v.path()).unwrap(), vault_before);
    assert_seeded(&v, &seeded);
}

#[test]
fn discarded_reseal_and_stale_staging_are_removed() {
    let t = temp();
    let v = created(&t);
    let seeded = seed(&v);
    let next = Sealer::new(PW2, TINY).unwrap();
    v.versions_stage_reseal(sealer(&v), &next).unwrap();
    v.versions_discard_reseal();
    assert_seeded(&v, &seeded);
    // A staging folder with a partial copy (no index yet) is stale too
    fs::create_dir_all(v.versions_next_dir()).unwrap();
    fs::write(v.versions_next_dir().join("x.xaxa"), b"partial").unwrap();
    assert_seeded(&v, &seeded);
}

#[test]
fn history_clear_and_vault_reset_remove_versions() {
    let t = temp();
    let mut v = created(&t);
    seed(&v);
    v.history_append(vec![
        serde_json::json!({ "id": "e", "type": "file.edit", "at": NOW }),
    ])
    .unwrap();
    v.history_clear().unwrap();
    assert!(!v.versions_dir().exists());
    assert!(v.versions_list(NOW).unwrap().is_empty());

    seed(&v);
    // Leftovers of an interrupted re-seal go too
    fs::create_dir_all(v.versions_next_dir()).unwrap();
    fs::create_dir_all(v.versions_old_dir()).unwrap();
    v.lock();
    // Works on the lock screen
    v.reset().unwrap();
    for dir in [
        v.versions_dir(),
        v.versions_next_dir(),
        v.versions_old_dir(),
    ] {
        assert!(!dir.exists(), "{}", dir.display());
    }
    v.create(PW).unwrap();
    assert!(v.versions_list(NOW).unwrap().is_empty());
}

#[test]
fn portable_mode_keeps_versions_in_the_data_folder() {
    let t = temp();
    fs::create_dir_all(&t.0).unwrap();
    fs::write(t.0.join("portable"), b"").unwrap();
    let data = portable_data_dir_for(&t.0.join("xaxa-terminal.exe")).unwrap();
    let mut v = Vault::new(data.clone(), data.clone(), TINY);
    v.create(PW).unwrap();
    seed(&v);
    assert_eq!(v.versions_dir(), t.0.join("data").join("versions"));
    assert!(t.0.join("data/versions").join(INDEX).exists());
}

#[test]
fn eviction_counts_a_session_from_its_last_save() {
    let t = temp();
    let v = created(&t);
    // VERSIONS_MAX_PER_FILE sessions on one file; the first one is saved again last
    let mut all = Vec::new();
    for i in 0..VERSIONS_MAX_PER_FILE as u64 {
        all.push(
            v.versions_put(input(&format!("s{i}"), "/same", "b", "a"), NOW + i)
                .unwrap()
                .id,
        );
    }
    v.versions_put(input("s0", "/same", "a", "c"), NOW + 100)
        .unwrap();
    // One more session: the oldest by last save (s1) goes, not s0
    let extra = v
        .versions_put(input("new", "/same", "c", "d"), NOW + 101)
        .unwrap();
    let kept = ids(&v, NOW + 101);
    assert_eq!(kept.len(), VERSIONS_MAX_PER_FILE);
    assert!(kept.contains(&all[0]));
    assert!(!kept.contains(&all[1]));
    assert_eq!(kept.last(), Some(&extra.id));
    assert_eq!(texts(&v, &all[0], NOW + 101), ("b".into(), "c".into()));
}

#[test]
fn debug_output_never_shows_file_contents() {
    let t = temp();
    let v = created(&t);
    let m = v
        .versions_put(
            input(
                "s1",
                "/etc/app.env",
                "API_KEY=fake-before\n",
                "API_KEY=fake-after\n",
            ),
            NOW,
        )
        .unwrap();
    let got = v.versions_get(&m.id, NOW).unwrap();
    let shown = format!("{got:?} {got:#?}");
    assert!(shown.contains("/etc/app.env"), "{shown}");
    assert!(
        !shown.contains("fake-before") && !shown.contains("fake-after"),
        "{shown}"
    );
    // Neither the index nor a blob holds the texts in the clear
    for entry in fs::read_dir(v.versions_dir()).unwrap().flatten() {
        let bytes = fs::read(entry.path()).unwrap();
        assert!(!bytes.windows(11).any(|w| w == b"fake-before"));
        assert!(!bytes.windows(10).any(|w| w == b"fake-after"));
    }
}
