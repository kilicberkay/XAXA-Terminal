//! Secret hygiene, zero-knowledge lock invariants, error/Debug redaction, and temp-file permission tests.
//!
//! All non-ignored tests run cross-platform without initializing the process-global Wry `vault::GLOBAL`
//! (which requires a display on Linux, the main thread on macOS, and would race with concurrent `rdp`/`vault`
//! unit tests). An explicit `#[ignore]` end-to-end test covers the live global vault lifecycle as well.

use std::collections::HashSet;
use std::fs;
use std::path::Path;

use argon2::{Algorithm, Argon2, Params, Version as ArgonVersion};
use chacha20poly1305::{AeadInOut, KeyInit, XChaCha20Poly1305, XNonce};
use serde_json::json;
use zeroize::Zeroizing;

use crate::profiles::{AuthMethod, Identity, ProfileInput, Protocol, ProxyConfig, ProxyKind};
use crate::vault::versions::{Eol, Version, VersionInput, VersionMeta};
use crate::vault::{ClipEntry, Payload, Secret, Snippet, TrashedProfile};
use crate::{external_edit, fs_local, profiles, secrets, session_log, totp, types, vault};

const SENTINEL_MASTER_PW: &str = "MASTER_SECRET_PASSWORD_7c4d9e";
const SENTINEL_PROFILE_PW: &str = "SUPER_SECRET_PASSWORD_9f8a7b";
const SENTINEL_PROXY_PW: &str = "PROXY_SECRET_PASSWORD_3e2a1c";
const SENTINEL_IDENTITY_PW: &str = "IDENTITY_SECRET_PASSWORD_5b6d8f";
const SENTINEL_PASSPHRASE: &str = "KEY_PASSPHRASE_SECRET_4a1e9d";
const SENTINEL_TOTP_B32: &str = "JBSWY3DPEHPK3PXP7777AAAA";
const SENTINEL_TOKEN: &str = "ghp_SentinelSecretToken9f8a7b6c5d4e3f2a1b";

fn ed25519_pem(seed: u8, passphrase: Option<&str>) -> String {
    use russh::keys::ssh_key::{LineEnding, PrivateKey, private::Ed25519Keypair};
    let kp = Ed25519Keypair::from_seed(&[seed; 32]);
    let mut key = PrivateKey::from(kp);
    if let Some(pass) = passphrase {
        let mut rng: rand::rngs::StdRng = rand::SeedableRng::from_seed([seed; 32]);
        key = key
            .encrypt(&mut rng, pass)
            .expect("encrypt test ed25519 key");
    }
    key.to_openssh(LineEnding::LF).unwrap().to_string()
}

fn sample_profile(id: &str, name: &str) -> ProfileInput {
    serde_json::from_value(json!({
        "id": id,
        "name": name,
        "group": "prod/eu",
        "host": "192.0.2.10",
        "port": 22,
        "username": "deploy",
        "auth": "password",
        "keyPath": null,
        "proxy": {
            "kind": "socks5",
            "host": "proxy.example.net",
            "port": 1080,
            "username": "proxyuser"
        }
    }))
    .unwrap()
}

fn assert_no_secrets_in(context: &str, text: &str, sentinels: &[&str]) {
    let lower = text.to_ascii_lowercase();
    for &s in sentinels {
        if s.is_empty() {
            continue;
        }
        assert!(
            !text.contains(s),
            "{context} leaked sentinel {s:?} in: {text:?}"
        );
        assert!(
            !lower.contains(&s.to_ascii_lowercase()),
            "{context} leaked case-folded sentinel {s:?} in: {text:?}"
        );
    }
}

fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && haystack.windows(needle.len()).any(|w| w == needle)
}

/// Extracts every Tauri command name registered inside `tauri::generate_handler![...]` in `lib.rs`.
fn registered_tauri_commands() -> Vec<String> {
    let src = include_str!("lib.rs");
    let start = src
        .find("tauri::generate_handler![")
        .expect("generate_handler! present in lib.rs");
    let rest = &src[start + "tauri::generate_handler![".len()..];
    let end = rest.find("])").expect("closing generate_handler! bracket");
    rest[..end]
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with("//"))
        .map(|l| l.trim_end_matches(',').trim())
        .filter(|l| !l.is_empty())
        .map(|l| l.rsplit("::").next().unwrap_or(l).to_string())
        .collect()
}

// ============================================================================
// 1. Zero-Knowledge Lock & IPC Surface Invariants
// ============================================================================

#[test]
fn locked_ipc_allowlist_forbids_all_secret_data_and_privileged_commands() {
    let registered: HashSet<String> = registered_tauri_commands().into_iter().collect();
    assert!(
        registered.len() > 100,
        "expected full registered command set, got {}",
        registered.len()
    );

    // Every allowlisted command must actually exist in generate_handler![] (no stale/typo entries).
    for &cmd in super::ALLOWED_WHILE_LOCKED {
        assert!(
            registered.contains(cmd),
            "ALLOWED_WHILE_LOCKED contains unregistered command: {cmd}"
        );
    }

    // No command in the entire Tauri surface may be a plaintext secret getter.
    for forbidden_getter in [
        "secret_get",
        "secret_get_ssh_key",
        "proxy_secret_get",
        "totp_get",
        "totp_secret_get",
        "identity_secret_get",
        "vault_key_get",
    ] {
        assert!(
            !registered.contains(forbidden_getter),
            "plaintext secret getter must never be registered as a Tauri command: {forbidden_getter}"
        );
    }

    // While locked, NO command that reads or mutates secrets, profiles, credentials, clipboard,
    // history, versions, snippets, files, shells, or starts connections may be allowlisted.
    let forbidden_prefixes_or_fragments = [
        "secret",
        "totp",
        "profile",
        "credential",
        "identity",
        "group_defaults",
        "clipboard",
        "history",
        "version",
        "snippet",
        "known_hosts",
        "scrollback",
        "vault_export",
        "vault_import",
        "vault_change_password",
        "vault_remember",
        "vault_location",
        "ssh_connect",
        "ssh_open",
        "ssh_keygen",
        "ssh_copy_id",
        "ssh_trust",
        "ssh_stats",
        "sftp_",
        "fs_",
        "folder_",
        "git_",
        "local_open",
        "local_stats",
        "term_write",
        "term_zmodem",
        "term_control",
        "ftp_connect",
        "ftp_list",
        "ftp_read",
        "ftp_write",
        "ftp_download",
        "ftp_upload",
        "s3_connect",
        "s3_read",
        "s3_write",
        "webdav_connect",
        "webdav_read",
        "webdav_write",
        "vnc_connect",
        "vnc_set_clipboard",
        "vnc_key",
        "rdp_connect",
        "rdp_type",
        "rdp_key",
        "rdp_clipboard",
        "rdp_sync_os_clipboard",
        "desktop_clipboard",
        "desktop_save",
        "external_edit_open",
        "external_edit_local",
        "external_edit_preview",
        "external_edit_save",
        "external_edit_overwrite",
        "import_",
        "open_external_url",
        "forward_start",
        "launch_take",
        "serial_open",
        "telnet_open",
    ];

    for cmd in &registered {
        if forbidden_prefixes_or_fragments
            .iter()
            .any(|pat| cmd.contains(pat))
        {
            assert!(
                !super::allowed_while_locked(cmd),
                "sensitive command `{cmd}` must NOT be allowed while vault is locked"
            );
        }
    }
}

#[tokio::test]
async fn vault_and_secret_apis_fail_closed_without_echoing_secrets_when_not_unlocked() {
    let pem = ed25519_pem(11, Some(SENTINEL_PASSPHRASE));
    let sentinels = [
        SENTINEL_MASTER_PW,
        SENTINEL_PROFILE_PW,
        SENTINEL_PROXY_PW,
        SENTINEL_IDENTITY_PW,
        SENTINEL_PASSPHRASE,
        SENTINEL_TOTP_B32,
        SENTINEL_TOKEN,
        "BEGIN OPENSSH PRIVATE KEY",
    ];

    let profile_id = "6f1c5b0e-4a7d-4d1e-9a51-0c2b8f2c9a10";
    let proxy = ProxyConfig {
        kind: ProxyKind::Socks5,
        host: "proxy.example.net".into(),
        port: 1080,
        username: Some("proxyuser".into()),
    };
    let ident = Identity {
        id: "6f1c5b0e-4a7d-4d1e-9a51-0c2b8f2c9a11".into(),
        name: "ops".into(),
        username: "ops".into(),
        auth: AuthMethod::Password,
        key_path: None,
        cert_path: None,
    };

    let sync_errors: Vec<(&str, String)> = vec![
        ("secrets::get", secrets::get(profile_id).unwrap_err()),
        (
            "secrets::set",
            secrets::set(profile_id, SENTINEL_PROFILE_PW).unwrap_err(),
        ),
        ("secrets::clear", secrets::clear(profile_id).unwrap_err()),
        (
            "secrets::get_ssh_key",
            secrets::get_ssh_key(profile_id).unwrap_err(),
        ),
        (
            "secrets::set_ssh_key",
            secrets::set_ssh_key(profile_id, &pem).unwrap_err(),
        ),
        (
            "secrets::has_ssh_key",
            secrets::has_ssh_key(profile_id).unwrap_err(),
        ),
        (
            "secrets::delete_ssh_key",
            secrets::delete_ssh_key(profile_id).unwrap_err(),
        ),
        (
            "profiles::profiles_list",
            profiles::profiles_list().err().unwrap(),
        ),
        (
            "profiles::credentials_list",
            profiles::credentials_list().err().unwrap(),
        ),
        ("profiles::get", profiles::get(profile_id).unwrap_err()),
        (
            "profiles::totp_set",
            profiles::totp_set(profile_id.into(), SENTINEL_TOTP_B32.into()).unwrap_err(),
        ),
        (
            "profiles::totp_code",
            profiles::totp_code(profile_id.into()).unwrap_err(),
        ),
        (
            "profiles::proxy_secret_set",
            profiles::proxy_secret_set(profile_id.into(), SENTINEL_PROXY_PW.into()).unwrap_err(),
        ),
        (
            "profiles::proxy_secret",
            profiles::proxy_secret(profile_id, &proxy).unwrap_err(),
        ),
        (
            "profiles::secret_set",
            profiles::secret_set(profile_id.into(), SENTINEL_PROFILE_PW.into()).unwrap_err(),
        ),
        (
            "profiles::identity_save",
            profiles::identity_save(ident, Some(SENTINEL_IDENTITY_PW.into()))
                .err()
                .unwrap(),
        ),
        (
            "profiles::profile_save",
            profiles::profile_save(sample_profile(profile_id, "Prod"), Some(pem.clone()))
                .err()
                .unwrap(),
        ),
        (
            "profiles::profile_trash_ids",
            profiles::profile_trash_ids().unwrap_err(),
        ),
        ("vault::read", vault::read(|_| Ok(())).unwrap_err()),
        ("vault::update", vault::update(|_| Ok(())).unwrap_err()),
        (
            "vault::known_hosts_get",
            vault::known_hosts_get().unwrap_err(),
        ),
        (
            "vault::known_hosts_update",
            vault::known_hosts_update(|_| Ok(None)).unwrap_err(),
        ),
    ];

    for (op, err) in sync_errors {
        assert!(
            err == "err.vault.locked" || err == "err.vault.notInit",
            "{op} returned unexpected error: {err}"
        );
        assert_no_secrets_in(op, &err, &sentinels);
    }

    let async_errors: Vec<(&str, String)> = vec![
        (
            "vault::vault_create",
            vault::vault_create(SENTINEL_MASTER_PW.into())
                .await
                .unwrap_err(),
        ),
        (
            "vault::vault_unlock",
            vault::vault_unlock(SENTINEL_MASTER_PW.into())
                .await
                .unwrap_err(),
        ),
        (
            "vault::vault_change_password",
            vault::vault_change_password(SENTINEL_MASTER_PW.into(), SENTINEL_PROFILE_PW.into())
                .await
                .unwrap_err(),
        ),
        (
            "vault::vault_export",
            vault::vault_export(
                std::env::temp_dir()
                    .join("xaxa-never-created.xaxa")
                    .display()
                    .to_string(),
                SENTINEL_MASTER_PW.into(),
                None,
            )
            .await
            .unwrap_err(),
        ),
        (
            "vault::vault_import",
            vault::vault_import(
                std::env::temp_dir()
                    .join("xaxa-never-created.xaxa")
                    .display()
                    .to_string(),
                SENTINEL_MASTER_PW.into(),
            )
            .await
            .unwrap_err(),
        ),
        (
            "vault::clipboard_get",
            vault::clipboard_get().await.unwrap_err(),
        ),
        (
            "vault::history_get",
            vault::history_get().await.unwrap_err(),
        ),
        (
            "vault::scrollback_read",
            vault::scrollback_read().await.unwrap_err(),
        ),
        (
            "vault::versions::versions_list",
            vault::versions::versions_list().await.unwrap_err(),
        ),
        (
            "vault::versions::versions_get",
            vault::versions::versions_get(profile_id.into())
                .await
                .unwrap_err(),
        ),
    ];

    for (op, err) in async_errors {
        assert_no_secrets_in(op, &err, &sentinels);
    }
}

// ============================================================================
// 2. Zero-Knowledge Vault Wire Format, Ciphertext Absence, Tamper & Truncation
// ============================================================================

const VAULT_MAGIC: &[u8; 8] = b"XAXAVLT\0";
const FORMAT_VERSION: u8 = 1;
const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 24;
const TAG_LEN: usize = 16;
const HEADER_LEN: usize = 8 + 1 + 12 + SALT_LEN + NONCE_LEN;

fn derive_vault_key(password: &str, salt: &[u8], m: u32, t: u32, p: u32) -> Zeroizing<[u8; 32]> {
    let params = Params::new(m, t, p, Some(32)).unwrap();
    let mut key = Zeroizing::new([0u8; 32]);
    Argon2::new(Algorithm::Argon2id, ArgonVersion::V0x13, params)
        .hash_password_into(password.as_bytes(), salt, &mut *key)
        .unwrap();
    key
}

fn seal_payload_wire(
    password: &str,
    salt: [u8; SALT_LEN],
    nonce: [u8; NONCE_LEN],
    payload: &Payload,
) -> Vec<u8> {
    let (m, t, p) = (8u32, 1u32, 1u32);
    let key = derive_vault_key(password, &salt, m, t, p);
    let mut out = Vec::with_capacity(HEADER_LEN + 256);
    out.extend_from_slice(VAULT_MAGIC);
    out.push(FORMAT_VERSION);
    for v in [m, t, p] {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out.extend_from_slice(&salt);
    out.extend_from_slice(&nonce);
    assert_eq!(out.len(), HEADER_LEN);

    let mut buf = Zeroizing::new(serde_json::to_vec(payload).unwrap());
    XChaCha20Poly1305::new_from_slice(&*key)
        .unwrap()
        .encrypt_in_place(&XNonce::from(nonce), &out, &mut *buf)
        .unwrap();
    out.extend_from_slice(&buf);
    out
}

fn unseal_payload_wire(bytes: &[u8], password: &str) -> Result<Payload, &'static str> {
    if bytes.len() < 9 || &bytes[..8] != VAULT_MAGIC || bytes[8] != FORMAT_VERSION {
        return Err("err.vault.unknownFormat");
    }
    if bytes.len() < HEADER_LEN + TAG_LEN {
        return Err("err.vault.unknownFormat");
    }
    let (header, ct) = bytes.split_at(HEADER_LEN);
    let u32_at = |i| u32::from_le_bytes([header[i], header[i + 1], header[i + 2], header[i + 3]]);
    let (m, t, p) = (u32_at(9), u32_at(13), u32_at(17));
    if !(8..=1 << 20).contains(&m) || !(1..=32).contains(&t) || !(1..=16).contains(&p) {
        return Err("err.vault.unknownFormat");
    }
    let salt = &header[21..21 + SALT_LEN];
    let mut nonce = [0u8; NONCE_LEN];
    nonce.copy_from_slice(&header[21 + SALT_LEN..]);
    let key = derive_vault_key(password, salt, m, t, p);
    let mut buf = Zeroizing::new(ct.to_vec());
    XChaCha20Poly1305::new_from_slice(&*key)
        .map_err(|_| "err.vault.invalidKey")?
        .decrypt_in_place(&XNonce::from(nonce), header, &mut *buf)
        .map_err(|_| "err.vault.wrongPassword")?;
    serde_json::from_slice(&buf).map_err(|_| "err.vault.payload")
}

fn build_secret_laden_payload() -> (Payload, String, String) {
    let plain_pem = ed25519_pem(41, None);
    let enc_pem = ed25519_pem(42, Some(SENTINEL_PASSPHRASE));
    let mut payload = Payload::empty();

    let p1 = sample_profile("11111111-1111-4111-8111-111111111111", "Prod-SSH");
    let p2 = sample_profile("22222222-2222-4222-8222-222222222222", "Staging-SSH");
    let deleted = sample_profile("33333333-3333-4333-8333-333333333333", "Deleted-SSH");

    payload.profiles.extend([p1.clone(), p2.clone()]);
    payload
        .secrets
        .insert(p1.id.clone(), Secret(SENTINEL_PROFILE_PW.into()));
    payload
        .totp
        .insert(p1.id.clone(), Secret(SENTINEL_TOTP_B32.into()));
    payload
        .proxy_secrets
        .insert(p1.id.clone(), Secret(SENTINEL_PROXY_PW.into()));
    payload
        .ssh_keys
        .insert(p1.id.clone(), Secret(plain_pem.clone()));
    payload
        .ssh_keys
        .insert(p2.id.clone(), Secret(enc_pem.clone()));

    let ident = Identity {
        id: "44444444-4444-4444-8444-444444444444".into(),
        name: "ProdOps".into(),
        username: "ops".into(),
        auth: AuthMethod::Password,
        key_path: None,
        cert_path: None,
    };
    payload.identities.push(ident.clone());
    payload
        .identity_secrets
        .insert(ident.id, Secret(SENTINEL_IDENTITY_PW.into()));

    payload.snippets.push(Snippet {
        id: "snip-1".into(),
        name: "Deploy".into(),
        command: format!("export TOKEN={SENTINEL_TOKEN}"),
        execute: false,
    });
    payload.known_hosts = "192.0.2.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestHostKey\n".into();
    payload.trash.push(TrashedProfile {
        profile: deleted,
        secret: Some(Secret("TRASHED_PASSWORD_1a2b3c".into())),
        totp: Some(Secret("MZXW6YTBOI555555".into())),
        proxy_secret: Some(Secret("TRASHED_PROXY_9z8y7x".into())),
        ssh_key: Some(Secret(plain_pem.clone())),
        deleted_at: vault::now_ms(),
    });

    (payload, plain_pem, enc_pem)
}

#[test]
fn sealed_vault_ciphertext_contains_zero_plaintext_secrets_and_is_nondeterministic() {
    let (payload, plain_pem, enc_pem) = build_secret_laden_payload();
    let salt = [0x17u8; SALT_LEN];
    let nonce_a = [0xA5u8; NONCE_LEN];
    let nonce_b = [0x5Au8; NONCE_LEN];

    let ct_a = seal_payload_wire(SENTINEL_MASTER_PW, salt, nonce_a, &payload);
    let ct_b = seal_payload_wire(SENTINEL_MASTER_PW, salt, nonce_b, &payload);

    // Distinct nonces must produce completely distinct ciphertext bodies (no deterministic leakage).
    assert_ne!(&ct_a[HEADER_LEN..], &ct_b[HEADER_LEN..]);

    // Extract middle base64 body lines from both PEM keys so even partial key leakage is caught.
    let plain_body_line = plain_pem.lines().nth(1).unwrap();
    let enc_body_line = enc_pem.lines().nth(1).unwrap();

    for (label, blob) in [("seal_a", &ct_a), ("seal_b", &ct_b)] {
        for needle in [
            SENTINEL_MASTER_PW.as_bytes(),
            SENTINEL_PROFILE_PW.as_bytes(),
            SENTINEL_PROXY_PW.as_bytes(),
            SENTINEL_IDENTITY_PW.as_bytes(),
            SENTINEL_PASSPHRASE.as_bytes(),
            SENTINEL_TOTP_B32.as_bytes(),
            SENTINEL_TOKEN.as_bytes(),
            b"TRASHED_PASSWORD_1a2b3c",
            b"TRASHED_PROXY_9z8y7x",
            b"MZXW6YTBOI555555",
            b"BEGIN OPENSSH PRIVATE KEY",
            plain_body_line.as_bytes(),
            enc_body_line.as_bytes(),
            b"Prod-SSH",
            b"192.0.2.10",
            b"ssh-ed25519",
        ] {
            assert!(
                !contains_subslice(blob, needle),
                "{label} ciphertext leaked plaintext bytes: {:?}",
                String::from_utf8_lossy(needle)
            );
        }
    }

    // Roundtrip with the right password succeeds and recovers every field intact.
    let recovered = unseal_payload_wire(&ct_a, SENTINEL_MASTER_PW).unwrap();
    assert_eq!(recovered.profiles.len(), 2);
    assert_eq!(
        recovered.secrets["11111111-1111-4111-8111-111111111111"].0,
        SENTINEL_PROFILE_PW
    );
    assert_eq!(
        recovered.ssh_keys["11111111-1111-4111-8111-111111111111"].0,
        plain_pem
    );
}

#[test]
fn vault_aead_rejects_wrong_passwords_header_nonce_tag_tampering_and_truncation() {
    let (payload, _, _) = build_secret_laden_payload();
    let good = seal_payload_wire(
        SENTINEL_MASTER_PW,
        [0x22; SALT_LEN],
        [0x33; NONCE_LEN],
        &payload,
    );

    // Wrong passwords (including off-by-one, empty, and sentinel wrong password) fail without echoing.
    for wrong in [
        "",
        "short",
        SENTINEL_PROFILE_PW,
        "MASTER_SECRET_PASSWORD_7c4d9f",
        "master_secret_password_7c4d9e",
    ] {
        let err = unseal_payload_wire(&good, wrong).err().unwrap();
        assert_eq!(err, "err.vault.wrongPassword");
        assert_no_secrets_in("wrong_password", err, &[SENTINEL_MASTER_PW, wrong]);
    }

    // Every single byte of the authenticated header (magic, version, KDF params, salt, nonce)
    // is bound via AAD: flipping any bit MUST fail decryption.
    for i in 0..HEADER_LEN {
        let mut tampered = good.clone();
        tampered[i] ^= 0x01;
        let err = unseal_payload_wire(&tampered, SENTINEL_MASTER_PW)
            .err()
            .unwrap_or_else(|| panic!("header tamper at byte {i} was accepted!"));
        assert!(
            err == "err.vault.unknownFormat" || err == "err.vault.wrongPassword",
            "unexpected error at header byte {i}: {err}"
        );
    }

    // Flipping bits in ciphertext start, middle, and every byte of the 16-byte Poly1305 tag fails.
    let body_mid = HEADER_LEN + (good.len() - HEADER_LEN - TAG_LEN) / 2;
    let tag_start = good.len() - TAG_LEN;
    let mut offsets = vec![HEADER_LEN, body_mid, tag_start - 1];
    offsets.extend(tag_start..good.len());
    for i in offsets {
        let mut tampered = good.clone();
        tampered[i] ^= 0x80;
        assert_eq!(
            unseal_payload_wire(&tampered, SENTINEL_MASTER_PW).err(),
            Some("err.vault.wrongPassword"),
            "ciphertext/tag tamper at byte {i} was accepted!"
        );
    }

    // Truncations at every boundary fail cleanly.
    for cut in [
        0,
        1,
        7,
        8,
        9,
        HEADER_LEN - 1,
        HEADER_LEN,
        HEADER_LEN + 1,
        HEADER_LEN + TAG_LEN - 1,
        good.len() - 1,
    ] {
        let err = unseal_payload_wire(&good[..cut], SENTINEL_MASTER_PW)
            .err()
            .unwrap_or_else(|| panic!("truncated vault ({cut} bytes) was accepted!"));
        assert!(
            err == "err.vault.unknownFormat" || err == "err.vault.wrongPassword",
            "unexpected truncation error at len {cut}: {err}"
        );
    }

    // Trailing appended byte fails authentication.
    let mut extended = good.clone();
    extended.push(0x00);
    assert_eq!(
        unseal_payload_wire(&extended, SENTINEL_MASTER_PW).err(),
        Some("err.vault.wrongPassword")
    );
}

#[test]
fn payload_trash_purge_evicts_expired_and_over_cap_secrets() {
    let mut payload = Payload::empty();
    let now = 10_000_000_000u64;
    let pem = ed25519_pem(7, None);

    // Add 3 expired entries carrying every secret type.
    for i in 0..3u64 {
        payload.trash.push(TrashedProfile {
            profile: sample_profile(&uuid::Uuid::new_v4().to_string(), &format!("Expired-{i}")),
            secret: Some(Secret(format!("EXPIRED_PW_{i}"))),
            totp: Some(Secret(SENTINEL_TOTP_B32.into())),
            proxy_secret: Some(Secret(SENTINEL_PROXY_PW.into())),
            ssh_key: Some(Secret(pem.clone())),
            deleted_at: now - vault::TRASH_MAX_AGE_MS - 1 - i,
        });
    }
    // Add TRASH_MAX + 12 fresh entries.
    for i in 0..(vault::TRASH_MAX + 12) {
        payload.trash.push(TrashedProfile {
            profile: sample_profile(&uuid::Uuid::new_v4().to_string(), &format!("Fresh-{i}")),
            secret: Some(Secret(format!("FRESH_PW_{i}"))),
            totp: None,
            proxy_secret: None,
            ssh_key: None,
            deleted_at: now - 1000 + i as u64,
        });
    }

    payload.purge_trash(now);
    assert_eq!(payload.trash.len(), vault::TRASH_MAX);
    // None of the expired entries or the 12 oldest fresh entries remain.
    for t in &payload.trash {
        assert!(!t.profile.name.starts_with("Expired-"));
        assert!(now.saturating_sub(t.deleted_at) <= vault::TRASH_MAX_AGE_MS);
    }
    assert_eq!(payload.trash[0].profile.name, "Fresh-12");
    assert_eq!(
        payload.trash.last().unwrap().profile.name,
        format!("Fresh-{}", vault::TRASH_MAX + 11)
    );
}

// ============================================================================
// 3. Error, Debug & Serialization Redaction Invariants
// ============================================================================

#[test]
fn debug_and_serialized_metadata_never_expose_secrets() {
    let pem = ed25519_pem(9, Some(SENTINEL_PASSPHRASE));
    let sentinels = [
        SENTINEL_PROFILE_PW,
        SENTINEL_PASSPHRASE,
        SENTINEL_TOTP_B32,
        SENTINEL_TOKEN,
        "BEGIN OPENSSH PRIVATE KEY",
        pem.lines().nth(1).unwrap(),
    ];

    // ClipEntry Debug must never print `text`.
    for secret_text in [SENTINEL_PROFILE_PW, &pem, SENTINEL_TOTP_B32, SENTINEL_TOKEN] {
        let entry: ClipEntry = serde_json::from_value(json!({
            "id": "clip-1",
            "text": secret_text,
            "at": 1_700_000_000_000u64,
            "source": "terminal",
            "target": "prod-1",
            "pinned": false
        }))
        .unwrap();
        let dbg = format!("{entry:?}");
        let dbg_pretty = format!("{entry:#?}");
        assert_no_secrets_in("ClipEntry::Debug", &dbg, &sentinels);
        assert_no_secrets_in("ClipEntry::Debug(#?)", &dbg_pretty, &sentinels);
    }

    // File Version Debug must never print `before` or `after` file contents.
    let ver = Version {
        meta: VersionMeta {
            id: uuid::Uuid::new_v4().to_string(),
            created_at: 1_700_000_000_000,
            updated_at: 1_700_000_001_000,
            session_id: "sess-1".into(),
            profile_id: Some("prof-1".into()),
            protocol: "sftp".into(),
            host: "deploy@192.0.2.10:22".into(),
            path: "/etc/app/.env".into(),
            before_bytes: 128,
            after_bytes: 256,
            added: 2,
            removed: 1,
            sudo: false,
            eol: Eol::Lf,
            bom: false,
        },
        before: format!("DB_PASSWORD={SENTINEL_PROFILE_PW}\nTOTP={SENTINEL_TOTP_B32}\n"),
        after: format!("TOKEN={SENTINEL_TOKEN}\n{pem}"),
    };
    let ver_dbg = format!("{ver:?}");
    let ver_dbg_pretty = format!("{ver:#?}");
    assert_no_secrets_in("Version::Debug", &ver_dbg, &sentinels);
    assert_no_secrets_in("Version::Debug(#?)", &ver_dbg_pretty, &sentinels);
    // Drop Version & VersionInput cleanly (triggers zeroize on before/after).
    drop(ver);
    let input: VersionInput = serde_json::from_value(json!({
        "sessionId": "sess-1",
        "protocol": "sftp",
        "host": "deploy@192.0.2.10:22",
        "path": "/etc/app/.env",
        "before": SENTINEL_PROFILE_PW,
        "after": SENTINEL_TOKEN,
        "eol": "lf"
    }))
    .unwrap();
    drop(input);

    // Frontend Profile & Identity TypeScript contracts must contain zero raw secret fields.
    let forbidden_fields = [
        "secret",
        "password",
        "passphrase",
        "totp",
        "totpSecret",
        "proxySecret",
        "sshKey",
        "privateKey",
        "keyPem",
    ];
    for iface in ["Profile", "Identity"] {
        let fields = types::api_ts::fields(iface);
        assert!(!fields.is_empty(), "{iface} missing from api.ts");
        for bad in forbidden_fields {
            assert!(
                !fields.iter().any(|f| f == bad),
                "api.ts interface `{iface}` exposes raw secret field `{bad}`"
            );
        }
    }
}

#[test]
fn totp_error_paths_never_echo_secrets_or_uris() {
    let pem = ed25519_pem(12, None);
    let sentinels = [
        SENTINEL_PROFILE_PW,
        SENTINEL_TOTP_B32,
        SENTINEL_TOKEN,
        "SECRET9F8A7BXYZ",
        "CorpSecretIssuer",
        "BEGIN OPENSSH PRIVATE KEY",
    ];

    let bad_inputs = [
        "".to_string(),
        "   \t\n ".to_string(),
        SENTINEL_PROFILE_PW.to_string(),
        SENTINEL_TOKEN.to_string(),
        pem.clone(),
        "SECRET9F8A7B".to_string(),        // too short (<16 chars)
        "SECRET9F8A7BXYZ0189".to_string(), // invalid base32 digits 0/1/8/9
        format!("otpauth://hotp/CorpSecretIssuer:root?secret={SENTINEL_TOTP_B32}&counter=1"),
        format!("otpauth://totp/CorpSecretIssuer:root?secret={SENTINEL_TOTP_B32}&algorithm=SHA256"),
        format!("otpauth://totp/CorpSecretIssuer:root?secret={SENTINEL_TOTP_B32}&digits=8"),
        format!("otpauth://totp/CorpSecretIssuer:root?secret={SENTINEL_TOTP_B32}&period=60"),
        format!("otpauth://totp/CorpSecretIssuer:root?secret={SENTINEL_TOTP_B32}%ZZ"),
        format!("otpauth://totp/CorpSecretIssuer:root?secret=%FF%FE{SENTINEL_TOTP_B32}"),
        "otpauth://totp/CorpSecretIssuer:root".to_string(), // missing query
        "otpauth://totp/CorpSecretIssuer:root?issuer=CorpSecretIssuer".to_string(), // missing secret
        format!("otpauth://totp/x?secret={SENTINEL_PROFILE_PW}"),
    ];

    for input in &bad_inputs {
        let err = totp::parse_secret(input).unwrap_err();
        assert!(
            err == "err.totp.invalidSecret" || err == "err.totp.unsupported",
            "unexpected totp::parse_secret error: {err}"
        );
        assert_no_secrets_in("totp::parse_secret", &err, &sentinels);
    }

    for bad_b32 in [
        "",
        SENTINEL_PROFILE_PW,
        SENTINEL_TOKEN,
        "INVALID!BASE32!SECRET9F8A7BXYZ",
        &pem,
    ] {
        let e1 = totp::generate_at(bad_b32, 1_700_000_000).unwrap_err();
        assert_eq!(e1, "err.totp.invalidSecret");
        assert_no_secrets_in("totp::generate_at", &e1, &sentinels);

        let e2 = totp::generate_now(bad_b32).unwrap_err();
        assert_eq!(e2, "err.totp.invalidSecret");
        assert_no_secrets_in("totp::generate_now", &e2, &sentinels);
    }

    // Valid TOTP output (Debug & JSON) exposes only the 6-digit code and remaining seconds.
    let parsed = totp::parse_secret(&format!(
        "otpauth://totp/Corp:root?secret={SENTINEL_TOTP_B32}&issuer=Corp"
    ))
    .unwrap();
    let code = totp::generate_at(&parsed, 1_700_000_000).unwrap();
    assert_eq!(code.code.len(), 6);
    assert!(code.code.bytes().all(|b| b.is_ascii_digit()));
    assert_no_secrets_in("TotpCode::Debug", &format!("{code:?}"), &sentinels);
    assert_no_secrets_in(
        "TotpCode::JSON",
        &serde_json::to_string(&code).unwrap(),
        &sentinels,
    );
}

#[test]
fn ssh_key_validation_errors_never_echo_key_material_or_passphrases() {
    let valid_plain = ed25519_pem(21, None);
    let valid_enc = ed25519_pem(22, Some(SENTINEL_PASSPHRASE));
    secrets::validate_ssh_key(&valid_plain).unwrap();
    secrets::validate_ssh_key(&valid_enc).unwrap();

    // Encrypted PuTTY PPK header is accepted by validate_ssh_key.
    let encrypted_ppk = "PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: aes256-cbc\nComment: test\nPublic-Lines: 2\nAAAA\nPrivate-Lines: 1\nBBBB\nPrivate-MAC: deadbeef\n";
    secrets::validate_ssh_key(encrypted_ppk).unwrap();

    let sentinels = [
        SENTINEL_PROFILE_PW,
        SENTINEL_PASSPHRASE,
        SENTINEL_TOKEN,
        "BEGIN OPENSSH PRIVATE KEY",
        valid_plain.lines().nth(1).unwrap(),
    ];

    let truncated_pem = &valid_plain[..valid_plain.len() / 2];
    let corrupted_pem = format!(
        "-----BEGIN OPENSSH PRIVATE KEY-----\n{SENTINEL_PROFILE_PW}\n{SENTINEL_PASSPHRASE}\n-----END OPENSSH PRIVATE KEY-----\n"
    );
    let unencrypted_bad_ppk = format!(
        "PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\nPrivate-Lines: 1\n{SENTINEL_PROFILE_PW}\nPrivate-MAC: 00\n"
    );
    let oversized = format!(
        "-----BEGIN OPENSSH PRIVATE KEY-----\n{}{}",
        SENTINEL_PROFILE_PW,
        "A".repeat(secrets::MAX_SSH_KEY_BYTES + 64)
    );

    let cases: [(&str, &str); 7] = [
        ("", "err.ssh.invalidKey"),
        ("  \r\n\t ", "err.ssh.invalidKey"),
        (SENTINEL_PROFILE_PW, "err.ssh.invalidKey"),
        (truncated_pem, "err.ssh.invalidKey"),
        (&corrupted_pem, "err.ssh.invalidKey"),
        (&unencrypted_bad_ppk, "err.ssh.invalidKey"),
        (&oversized, "err.ssh.keyTooBig"),
    ];

    for (input, expected) in cases {
        let err = secrets::validate_ssh_key(input).unwrap_err();
        assert_eq!(err, expected);
        assert_no_secrets_in("validate_ssh_key", &err, &sentinels);
    }
}

#[test]
fn profile_identity_and_url_validation_block_ntlm_unc_and_never_echo_secrets() {
    let sentinels = [
        SENTINEL_PROFILE_PW,
        SENTINEL_TOKEN,
        "attacker.invalid",
        "ntlm_trap_share",
    ];

    // Profile key_path and cert_path must reject UNC / forward-slash network paths (Windows NTLM leak).
    for unc in [
        format!(r"\\attacker.invalid\ntlm_trap_share\{SENTINEL_PROFILE_PW}"),
        format!("//attacker.invalid/ntlm_trap_share/{SENTINEL_TOKEN}"),
        r"\\?\C:\Windows\System32\key".into(),
    ] {
        let mut p = sample_profile("55555555-5555-4555-8555-555555555555", "UncKey");
        p.auth = AuthMethod::Key;
        p.key_path = Some(unc.clone());
        let err = profiles::validate(&mut p).unwrap_err();
        assert_eq!(err, "err.profile.keyPath");
        assert_no_secrets_in("profile.key_path", &err, &sentinels);

        let mut p2 = sample_profile("55555555-5555-4555-8555-555555555556", "UncCert");
        p2.cert_path = Some(unc.clone());
        let err2 = profiles::validate(&mut p2).unwrap_err();
        assert_eq!(err2, "err.profile.keyPath");
        assert_no_secrets_in("profile.cert_path", &err2, &sentinels);

        let mut ident = Identity {
            id: "55555555-5555-4555-8555-555555555557".into(),
            name: "UncIdent".into(),
            username: "ops".into(),
            auth: AuthMethod::Key,
            key_path: Some(unc),
            cert_path: None,
        };
        let err3 = profiles::validate_identity(&mut ident).unwrap_err();
        assert_eq!(err3, "err.profile.keyPath");
        assert_no_secrets_in("identity.key_path", &err3, &sentinels);
    }

    // External URL validator must reject non-http(s) and metacharacter URLs without echoing secrets.
    for bad_url in [
        format!("file:///etc/passwd?{SENTINEL_PROFILE_PW}"),
        format!("javascript:alert('{SENTINEL_TOKEN}')"),
        format!("ssh://root:{SENTINEL_PROFILE_PW}@attacker.invalid"),
        format!("https://example.com/?token={SENTINEL_TOKEN}\" & calc"),
        format!("https://example.com/{SENTINEL_PROFILE_PW}\r\nX-Injected: 1"),
    ] {
        let err = super::validate_external_url(&bad_url).unwrap_err();
        assert_eq!(err, "err.url.invalid");
        assert_no_secrets_in("validate_external_url", &err, &sentinels);
    }
}

#[test]
fn secret_resolution_isolates_identities_and_profiles() {
    let mut d = Payload::empty();
    let ident_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".to_string();
    d.identities.push(Identity {
        id: ident_id.clone(),
        name: "Ops".into(),
        username: "ops".into(),
        auth: AuthMethod::Password,
        key_path: None,
        cert_path: None,
    });
    d.identity_secrets
        .insert(ident_id.clone(), Secret(SENTINEL_IDENTITY_PW.into()));

    let mut linked = sample_profile("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "Linked");
    linked.identity_id = Some(ident_id.clone());
    let unlinked = sample_profile("cccccccc-cccc-4ccc-8ccc-cccccccccccc", "Unlinked");
    let mut serial = sample_profile("dddddddd-dddd-4ddd-8ddd-dddddddddddd", "Serial");
    serial.protocol = Protocol::Serial;
    serial.identity_id = Some(ident_id);

    d.profiles
        .extend([linked.clone(), unlinked.clone(), serial.clone()]);
    d.secrets
        .insert(unlinked.id.clone(), Secret(SENTINEL_PROFILE_PW.into()));

    assert_eq!(
        profiles::secret_of(&d, &linked.id).unwrap().0,
        SENTINEL_IDENTITY_PW
    );
    assert_eq!(
        profiles::secret_of(&d, &unlinked.id).unwrap().0,
        SENTINEL_PROFILE_PW
    );
    // Serial does not use login identities: identity secret must never bleed to it.
    assert!(profiles::secret_of(&d, &serial.id).is_none());
    // Unknown profile id returns None.
    assert!(profiles::secret_of(&d, "nonexistent-id").is_none());
}

// ============================================================================
// 4. Temp-File, Atomic-Save, External-Edit & Session Log Permissions & Cleanup
// ============================================================================

#[test]
fn temp_dir_enforces_owner_only_0700_and_cleans_up_on_drop_and_panic() {
    let path = {
        let dir = types::TempDir::new().unwrap();
        let p = dir.0.clone();
        assert!(p.is_dir());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o700, "TempDir must be 0700, got {mode:o}");
        }
        fs::write(p.join("secret.key"), SENTINEL_PROFILE_PW).unwrap();
        p
    };
    assert!(!path.exists(), "TempDir was not removed on drop");

    // Verify cleanup also runs during stack unwinding on panic.
    let panic_path = std::sync::Arc::new(std::sync::Mutex::new(None));
    let capture = panic_path.clone();
    let res = std::panic::catch_unwind(move || {
        let dir = types::TempDir::new().unwrap();
        fs::write(dir.0.join("secret.pem"), SENTINEL_PASSPHRASE).unwrap();
        *capture.lock().unwrap() = Some(dir.0.clone());
        panic!("intentional unwind test");
    });
    assert!(res.is_err());
    let unwound = panic_path.lock().unwrap().clone().unwrap();
    assert!(
        !unwound.exists(),
        "TempDir must be cleaned up even on panic unwind"
    );
}

#[test]
fn pasted_image_temp_files_are_0600_random_and_reject_non_images_cleanly() {
    let valid_samples: [(&str, &[u8]); 4] = [
        ("png", b"\x89PNG\r\n\x1a\npayload-png"),
        ("jpg", b"\xff\xd8\xff\xe0payload-jpg"),
        ("gif", b"GIF89apayload-gif"),
        ("webp", b"RIFF\x10\x00\x00\x00WEBPVP8 payload-webp"),
    ];

    let mut seen_paths = HashSet::new();
    for (ext, data) in valid_samples {
        let path_str = fs_local::fs_write_temp_image(data).unwrap();
        assert!(seen_paths.insert(path_str.clone()), "duplicate temp name");
        let p = Path::new(&path_str);
        assert!(
            p.file_name()
                .unwrap()
                .to_string_lossy()
                .ends_with(&format!(".{ext}"))
        );
        assert_eq!(fs::read(p).unwrap(), data);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "pasted temp image must be 0600, got {mode:o}");
        }
        fs::remove_file(p).unwrap();
    }

    // Non-image sentinel secrets must be rejected with err.fs.notImage without echoing.
    let pem = ed25519_pem(33, None);
    for bad in [
        b"".as_slice(),
        SENTINEL_PROFILE_PW.as_bytes(),
        SENTINEL_TOTP_B32.as_bytes(),
        pem.as_bytes(),
        b"RIFF\x00\x00\x00\x00AVI ",
    ] {
        let err = fs_local::fs_write_temp_image(bad).unwrap_err();
        assert_eq!(err, "err.fs.notImage");
        assert_no_secrets_in(
            "fs_write_temp_image",
            &err,
            &[SENTINEL_PROFILE_PW, SENTINEL_TOTP_B32, "BEGIN OPENSSH"],
        );
    }

    // Oversized image (> 64 MiB) is rejected cleanly without leaving a temp file.
    let mut big = vec![0u8; 64 * 1024 * 1024 + 1];
    big[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
    assert_eq!(
        fs_local::fs_write_temp_image(&big),
        Err("err.fs.tooBig".into())
    );
}

#[test]
fn fs_write_text_preserves_0600_and_leaves_no_temp_files() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("private.conf");
    fs::write(&target, "initial=1\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).unwrap();
    }

    fs_local::fs_write_text(target.display().to_string(), "updated=2\n".into()).unwrap();
    assert_eq!(fs::read_to_string(&target).unwrap(), "updated=2\n");

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&target).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "existing 0600 file must remain 0600");
    }

    // No leftover `.tmp` files in the directory.
    let entries: Vec<_> = fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(entries, vec!["private.conf"]);

    // Relative and parent-traversal paths are rejected.
    assert_eq!(
        fs_local::fs_write_text("relative.conf".into(), "x".into()),
        Err("err.fs.absolute".into())
    );
    assert_eq!(
        fs_local::fs_write_text(
            dir.path()
                .join("..")
                .join("escape.conf")
                .display()
                .to_string(),
            "x".into()
        ),
        Err("err.fs.invalidPath".into())
    );
}

#[test]
fn manual_session_log_enforces_0600_tightens_loose_files_blocks_symlinks_and_locks() {
    let dir = tempfile::tempdir().unwrap();
    let log_path = dir.path().join("manual.log");
    let term_id = format!("hygiene-manual-{}", uuid::Uuid::new_v4());

    // 1. Fresh log file gets strict 0600 permissions.
    session_log::start(term_id.clone(), &log_path.display().to_string(), true).unwrap();
    assert_eq!(
        session_log::session_log_path(term_id.clone()),
        Some(log_path.display().to_string())
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&log_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "new session log must be 0600, got {mode:o}");
    }

    // 2. Concurrent second writer on the same log file is rejected with err.log.inUse.
    let term_id2 = format!("hygiene-manual2-{}", uuid::Uuid::new_v4());
    assert_eq!(
        session_log::start(term_id2, &log_path.display().to_string(), true),
        Err("err.log.inUse".into())
    );

    session_log::tee(&term_id, b"\x1b[31mhello\x1b[0m\r\n");
    session_log::stop(&term_id).unwrap();
    assert_eq!(session_log::session_log_path(term_id.clone()), None);
    assert_eq!(fs::read_to_string(&log_path).unwrap(), "hello\n");

    // 3. Pre-existing world-readable (0644) file is tightened to 0600 and truncated cleanly.
    let loose_path = dir.path().join("loose.log");
    fs::write(&loose_path, "old-content").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&loose_path, fs::Permissions::from_mode(0o644)).unwrap();
    }
    let term_id3 = format!("hygiene-loose-{}", uuid::Uuid::new_v4());
    session_log::start(term_id3.clone(), &loose_path.display().to_string(), true).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&loose_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(
            mode, 0o600,
            "loose pre-existing log must be tightened to 0600"
        );
    }
    session_log::stop(&term_id3).unwrap();
    assert_eq!(fs::read_to_string(&loose_path).unwrap(), "");

    // 4. Relative paths are rejected.
    assert_eq!(
        session_log::start("rel-term".into(), "relative.log", true),
        Err("err.log.absolute".into())
    );

    // 5. Symlink target is rejected and untouched.
    #[cfg(unix)]
    {
        let victim = dir.path().join("victim.txt");
        fs::write(&victim, "DO_NOT_TRUNCATE").unwrap();
        let link = dir.path().join("link.log");
        std::os::unix::fs::symlink(&victim, &link).unwrap();
        assert_eq!(
            session_log::start("sym-term".into(), &link.display().to_string(), true),
            Err("err.log.symlink".into())
        );
        assert_eq!(fs::read_to_string(&victim).unwrap(), "DO_NOT_TRUNCATE");
    }
}

#[tokio::test]
async fn auto_session_log_creates_0700_dir_0600_file_and_sanitizes_traversal_names() {
    let root = tempfile::tempdir().unwrap();
    let app = crate::term::testing::mock_app_at(root.path());
    let log_dir = root.path().join("nested").join("session-logs");

    // Adversarial profile name with traversal, bidi override (U+202E), and control chars.
    let auto_cfg: session_log::AutoLog = serde_json::from_value(json!({
        "name": "../../etc/passwd\u{202E}gpj.sh\x00\n",
        "dir": log_dir.display().to_string(),
        "plain": true,
        "timestamps": true,
        "utcOffsetMin": 0
    }))
    .unwrap();

    let opened = session_log::open_auto(app.handle(), Some(auto_cfg))
        .await
        .unwrap()
        .expect("AutoLogFile");
    let term_id = format!("hygiene-auto-{}", uuid::Uuid::new_v4());
    opened.start(term_id.clone());

    let created_str = session_log::session_log_path(term_id.clone()).unwrap();
    let created = Path::new(&created_str);
    assert_eq!(
        created.parent().unwrap(),
        log_dir.as_path(),
        "sanitized log file must stay directly inside log_dir"
    );
    let fname = created.file_name().unwrap().to_string_lossy();
    assert!(!fname.contains(".."));
    assert!(!fname.contains('\u{202E}'));
    assert!(fname.ends_with(".log"));

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let dir_mode = fs::metadata(&log_dir).unwrap().permissions().mode() & 0o777;
        let file_mode = fs::metadata(created).unwrap().permissions().mode() & 0o777;
        assert_eq!(
            dir_mode, 0o700,
            "auto log dir must be 0700, got {dir_mode:o}"
        );
        assert_eq!(
            file_mode, 0o600,
            "auto log file must be 0600, got {file_mode:o}"
        );
    }

    session_log::tee(&term_id, b"line-1\r\n");
    session_log::stop(&term_id).unwrap();
    let content = fs::read_to_string(created).unwrap();
    assert!(content.ends_with("line-1\n"), "content={content:?}");
}

#[test]
fn external_edit_cleanup_purges_stale_secret_temp_copies_and_rejects_bad_editors() {
    use tauri::Manager;

    let root = tempfile::tempdir().unwrap();
    let app = crate::term::testing::mock_app_at(root.path());
    let cache = app.handle().path().app_cache_dir().unwrap();
    let stale_edit_dir = cache
        .join("edit")
        .join("11111111-2222-3333-4444-555555555555");
    fs::create_dir_all(&stale_edit_dir).unwrap();
    let stale_secret = stale_edit_dir.join("secrets.env");
    fs::write(&stale_secret, format!("PASSWORD={SENTINEL_PROFILE_PW}\n")).unwrap();
    let unrelated = cache.join("unrelated.dat");
    fs::write(&unrelated, "keep-me").unwrap();

    external_edit::cleanup(app.handle());
    assert!(
        !stale_secret.exists() && !cache.join("edit").exists(),
        "external_edit::cleanup must purge stale edit cache directory and secret files"
    );
    assert_eq!(fs::read_to_string(&unrelated).unwrap(), "keep-me");

    // external_edit_local must reject relative paths, folders, shell-injected editors, and non-executables.
    let file = root.path().join("notes.txt");
    fs::write(&file, "hello").unwrap();
    assert_eq!(
        external_edit::external_edit_local("notes.txt".into(), None),
        Err("err.fs.invalidPath".into())
    );
    assert_eq!(
        external_edit::external_edit_local(root.path().display().to_string(), Some("sh".into())),
        Err("err.editor.folder".into())
    );
    for bad_editor in [
        "sh -c id", "a/b", "a\\b", "\"vi\"", "'vi'", "vi:id", "vi\nid",
    ] {
        let err =
            external_edit::external_edit_local(file.display().to_string(), Some(bad_editor.into()))
                .unwrap_err();
        assert_eq!(err, "err.editor.invalidName", "editor={bad_editor:?}");
    }
    // Shell metacharacter without whitespace/slashes is treated as a literal program name in PATH (never via a shell).
    let semi_err =
        external_edit::external_edit_local(file.display().to_string(), Some("vi;id".into()))
            .unwrap_err();
    assert!(
        semi_err.starts_with("err.editor.notInPath|"),
        "expected notInPath, got {semi_err}"
    );
}

// ============================================================================
// 5. Live Global Vault Lifecycle E2E Hygiene Test (opt-in, needs display + --test-threads=1)
// ============================================================================

#[cfg(not(target_os = "macos"))]
#[test]
#[ignore = "live global vault e2e: needs a display (DISPLAY/WAYLAND_DISPLAY) and --test-threads=1"]
fn live_vault_lifecycle_zero_knowledge_lock_tamper_and_permissions() {
    use tauri::Manager;

    let work = tempfile::tempdir().unwrap();
    let work_path = work.path().to_path_buf();

    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut ctx = tauri::test::mock_context(tauri::test::noop_assets());
        ctx.config_mut().identifier = "com.xaxa.hygiene.test".into();
        ctx.config_mut().app.app_directories_override = Some(
            tauri::utils::config::AppDirectoriesOverride::Root(work_path),
        );
        let app = tauri::Builder::default()
            .any_thread()
            .manage(crate::term::Terminals::default())
            .manage(crate::ssh::SshState::default())
            .manage(crate::sftp::SftpState::default())
            .manage(crate::ftp::FtpState::default())
            .manage(crate::s3::S3Manager::default())
            .manage(crate::webdav::WebDavManager::default())
            .manage(crate::vnc::VncManager::default())
            .manage(crate::rdp::RdpManager::default())
            .manage(external_edit::EditState::default())
            .build(ctx)
            .expect("build headless Tauri app");
        vault::init(app.handle()).unwrap();
        tx.send(app.handle().clone()).unwrap();
        loop {
            std::thread::park();
        }
    });
    let app = rx.recv().unwrap();
    let config_dir = app.path().app_config_dir().unwrap();
    let vault_path = config_dir.join("vault.xaxa");
    let export_path = work.path().join("exported.xaxa");

    let pem = ed25519_pem(99, Some(SENTINEL_PASSPHRASE));
    let sentinels = [
        SENTINEL_MASTER_PW,
        SENTINEL_PROFILE_PW,
        SENTINEL_PROXY_PW,
        SENTINEL_IDENTITY_PW,
        SENTINEL_PASSPHRASE,
        SENTINEL_TOTP_B32,
        SENTINEL_TOKEN,
        "BEGIN OPENSSH PRIVATE KEY",
        pem.lines().nth(1).unwrap(),
    ];

    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        vault::vault_create(SENTINEL_MASTER_PW.into())
            .await
            .unwrap();
        assert!(vault::is_unlocked());

        let p = sample_profile("99999999-9999-4999-8999-999999999999", "LiveProd");
        profiles::profile_save(p.clone(), Some(pem.clone())).unwrap();
        profiles::secret_set(p.id.clone(), SENTINEL_PROFILE_PW.into()).unwrap();
        profiles::totp_set(p.id.clone(), SENTINEL_TOTP_B32.into()).unwrap();
        profiles::proxy_secret_set(p.id.clone(), SENTINEL_PROXY_PW.into()).unwrap();

        let ident = Identity {
            id: "88888888-8888-4888-8888-888888888888".into(),
            name: "LiveOps".into(),
            username: "ops".into(),
            auth: AuthMethod::Password,
            key_path: None,
            cert_path: None,
        };
        profiles::identity_save(ident, Some(SENTINEL_IDENTITY_PW.into())).unwrap();

        // Listed profiles and credentials JSON must never contain raw secret values.
        let profiles_json = serde_json::to_string(&profiles::profiles_list().unwrap()).unwrap();
        let creds_json = serde_json::to_string(&profiles::credentials_list().unwrap()).unwrap();
        assert_no_secrets_in("profiles_list", &profiles_json, &sentinels);
        assert_no_secrets_in("credentials_list", &creds_json, &sentinels);

        // On-disk vault.xaxa must contain ZERO plaintext secrets and enforce 0600 / 0700 perms.
        let disk_bytes = fs::read(&vault_path).unwrap();
        for s in sentinels {
            assert!(
                !contains_subslice(&disk_bytes, s.as_bytes()),
                "on-disk vault.xaxa leaked plaintext secret: {s:?}"
            );
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&config_dir).unwrap().permissions().mode() & 0o777,
                0o700
            );
            assert_eq!(
                fs::metadata(&vault_path).unwrap().permissions().mode() & 0o777,
                0o600
            );
            let bak = config_dir.join("vault.xaxa.bak");
            if bak.exists() {
                assert_eq!(
                    fs::metadata(&bak).unwrap().permissions().mode() & 0o777,
                    0o600
                );
            }
        }
        // No leftover `.tmp` files in config_dir.
        for e in fs::read_dir(&config_dir).unwrap() {
            let name = e.unwrap().file_name().to_string_lossy().into_owned();
            assert!(!name.ends_with(".tmp"), "leftover temp file: {name}");
        }

        // Export file must be 0600 and contain zero plaintext secrets.
        vault::vault_export(
            export_path.display().to_string(),
            "EXPORT_SECRET_PASSWORD_1234".into(),
            None,
        )
        .await
        .unwrap();
        let export_bytes = fs::read(&export_path).unwrap();
        for s in sentinels {
            assert!(
                !contains_subslice(&export_bytes, s.as_bytes()),
                "exported vault leaked plaintext secret: {s:?}"
            );
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&export_path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }

        // Lock vault: every secret retrieval must fail with err.vault.locked.
        vault::vault_lock().await.unwrap();
        assert!(!vault::is_unlocked());
        assert_eq!(secrets::get(&p.id).unwrap_err(), "err.vault.locked");
        assert_eq!(secrets::get_ssh_key(&p.id).unwrap_err(), "err.vault.locked");
        assert_eq!(
            profiles::totp_code(p.id.clone()).unwrap_err(),
            "err.vault.locked"
        );
        assert_eq!(
            profiles::proxy_secret(&p.id, p.proxy.as_ref().unwrap()).unwrap_err(),
            "err.vault.locked"
        );
        assert_eq!(profiles::profiles_list().err().unwrap(), "err.vault.locked");

        // Wrong password fails cleanly without echoing password.
        let wrong_err = vault::vault_unlock(SENTINEL_PROFILE_PW.into())
            .await
            .unwrap_err();
        assert_eq!(wrong_err, "err.vault.wrongPassword");
        assert_no_secrets_in("vault_unlock_wrong", &wrong_err, &sentinels);
        assert!(!vault::is_unlocked());

        // Tampered ciphertext/tag and truncated vault fail cleanly.
        let bak_path = config_dir.join("vault.xaxa.bak");
        let saved_bak = fs::read(&bak_path).ok();
        let _ = fs::remove_file(&bak_path);
        let mut tampered = disk_bytes.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 0x01;
        fs::write(&vault_path, &tampered).unwrap();
        assert_eq!(
            vault::vault_unlock(SENTINEL_MASTER_PW.into())
                .await
                .unwrap_err(),
            "err.vault.wrongPassword"
        );
        fs::write(&vault_path, &disk_bytes[..HEADER_LEN]).unwrap();
        assert_eq!(
            vault::vault_unlock(SENTINEL_MASTER_PW.into())
                .await
                .unwrap_err(),
            "err.vault.unknownFormat"
        );

        // Restore good vault, unlock, verify secrets survive, then change password and verify old password fails.
        fs::write(&vault_path, &disk_bytes).unwrap();
        if let Some(b) = saved_bak {
            fs::write(&bak_path, b).unwrap();
        }
        vault::vault_unlock(SENTINEL_MASTER_PW.into())
            .await
            .unwrap();
        assert_eq!(
            secrets::get(&p.id).unwrap().unwrap().as_str(),
            SENTINEL_PROFILE_PW
        );
        assert_eq!(secrets::get_ssh_key(&p.id).unwrap().unwrap().as_str(), pem);

        let new_master = "NEW_MASTER_SECRET_PASSWORD_999";
        vault::vault_change_password(SENTINEL_MASTER_PW.into(), new_master.into())
            .await
            .unwrap();
        vault::vault_lock().await.unwrap();
        assert_eq!(
            vault::vault_unlock(SENTINEL_MASTER_PW.into())
                .await
                .unwrap_err(),
            "err.vault.wrongPassword"
        );
        vault::vault_unlock(new_master.into()).await.unwrap();
        assert!(vault::is_unlocked());

        // Reset cleanly before exit (reset_and_close_sessions avoids failing on Linux hosts without org.freedesktop.secrets).
        vault::reset_and_close_sessions().unwrap();
        assert!(!vault::is_unlocked());
        assert!(!vault_path.exists());
    });
}
