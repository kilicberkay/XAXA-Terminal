//! Profile passwords/passphrases and vault-embedded SSH private keys: stored in the main vault (see vault.rs),
//! keyed by profile id. Values are never returned to the frontend. While locked, every operation is
//! Err("err.vault.locked").
use std::path::Path;

use tauri::Manager;
use zeroize::Zeroizing;

use crate::types::{CmdResult, ReadCappedErr};
use crate::vault::{self, Payload, Secret};

/// Maximum size of a vault-embedded SSH private key (64 KiB).
pub const MAX_SSH_KEY_BYTES: usize = 64 * 1024;

/// The password a connection of the profile uses (its identity's, see profiles::secret_of).
pub fn get(profile_id: &str) -> CmdResult<Option<Zeroizing<String>>> {
    vault::read(|d| {
        Ok(crate::profiles::secret_of(d, profile_id).map(|s| Zeroizing::new(s.0.clone())))
    })
}

pub fn set(profile_id: &str, secret: &str) -> CmdResult<()> {
    vault::update(|d| insert(d, profile_id, secret))
}

/// Only for an existing profile; overwrites the previous value.
/// A profile that uses an identity saves the identity's password (all its profiles get it).
pub(crate) fn insert(d: &mut Payload, profile_id: &str, secret: &str) -> CmdResult<()> {
    let p = d
        .profiles
        .iter()
        .find(|p| p.id == profile_id)
        .ok_or("err.profile.notFound")?;
    if let Some(id) = crate::profiles::identity_of(d, p).map(|i| i.id.clone()) {
        d.identity_secrets
            .insert(id.clone(), Secret(secret.to_string()));
        crate::profiles::sync_identity(d, &id);
        return Ok(());
    }
    d.secrets
        .insert(profile_id.to_string(), Secret(secret.to_string()));
    Ok(())
}

pub fn clear(profile_id: &str) -> CmdResult<()> {
    vault::update(|d| {
        clear_secret(d, profile_id);
        Ok(())
    })
}

/// Mirrors `insert`: a profile that logs in with an identity clears the identity's password (shared by its
/// profiles) and the copies in every profile that resolves to it; otherwise it clears the profile's own.
fn clear_secret(d: &mut Payload, profile_id: &str) {
    let identity_id = d
        .profiles
        .iter()
        .find(|p| p.id == profile_id)
        .and_then(|p| crate::profiles::identity_of(d, p).map(|i| i.id.clone()));
    let Some(identity_id) = identity_id else {
        d.secrets.remove(profile_id);
        return;
    };
    if d.identity_secrets.remove(&identity_id).is_none() {
        // The identity has no shared password: profile passwords are independent, so only clear this profile's.
        d.secrets.remove(profile_id);
        return;
    }
    let profile_ids: Vec<String> = d
        .profiles
        .iter()
        .filter(|p| {
            p.identity_id.as_deref() == Some(identity_id.as_str())
                || crate::profiles::identity_of(d, p).is_some_and(|i| i.id == identity_id)
        })
        .map(|p| p.id.clone())
        .collect();
    for id in profile_ids {
        d.secrets.remove(&id);
    }
}

/// Validates that `pem` fits within `MAX_SSH_KEY_BYTES` and is a valid SSH private key
/// (unencrypted or passphrase-protected).
pub fn validate_ssh_key(pem: &str) -> CmdResult<()> {
    let trimmed = pem.trim();
    if trimmed.is_empty() {
        return Err("err.ssh.invalidKey".into());
    }
    if pem.len() > MAX_SSH_KEY_BYTES {
        return Err("err.ssh.keyTooBig".into());
    }
    match russh::keys::decode_secret_key(trimmed, None) {
        Ok(_) | Err(russh::keys::Error::KeyIsEncrypted) => Ok(()),
        Err(_) => {
            // Encrypted PuTTY PPK files may fail before passphrase decryption with a different error.
            let is_encrypted_ppk = trimmed.starts_with("PuTTY-User-Key-File-")
                && trimmed.contains("Encryption:")
                && !trimmed.contains("Encryption: none")
                && trimmed.contains("Private-Lines:")
                && trimmed.contains("Private-MAC:");
            if is_encrypted_ppk {
                Ok(())
            } else {
                Err("err.ssh.invalidKey".into())
            }
        }
    }
}

/// Internal only: returns the vault-embedded SSH private key for `profile_id`.
/// Never exposed as a Tauri command.
pub fn get_ssh_key(profile_id: &str) -> CmdResult<Option<Zeroizing<String>>> {
    vault::read(|d| {
        Ok(d.ssh_keys
            .get(profile_id)
            .map(|s| Zeroizing::new(s.0.clone())))
    })
}

pub fn set_ssh_key(profile_id: &str, key_pem: &str) -> CmdResult<()> {
    vault::update(|d| insert_ssh_key(d, profile_id, key_pem))
}

pub fn delete_ssh_key(profile_id: &str) -> CmdResult<()> {
    vault::update(|d| {
        d.ssh_keys.remove(profile_id);
        Ok(())
    })
}

/// Only for an existing profile; validates and overwrites any previous embedded key.
fn insert_ssh_key(d: &mut Payload, profile_id: &str, key_pem: &str) -> CmdResult<()> {
    validate_ssh_key(key_pem)?;
    if !d.profiles.iter().any(|p| p.id == profile_id) {
        return Err("err.profile.notFound".into());
    }
    d.ssh_keys
        .insert(profile_id.to_string(), Secret(key_pem.to_string()));
    Ok(())
}

fn read_ssh_key_file(path: &Path) -> CmdResult<Zeroizing<String>> {
    let raw = Zeroizing::new(
        crate::types::read_bytes_capped(path, MAX_SSH_KEY_BYTES as u64).map_err(|e| match e {
            ReadCappedErr::NotFile => "err.fs.invalidPath".to_string(),
            ReadCappedErr::TooBig => "err.ssh.keyTooBig".to_string(),
            ReadCappedErr::Io(io) => crate::err!("err.ssh.keyFileRead", error = io),
        })?,
    );
    // Validate the borrowed bytes: a FromUtf8Error would carry an unzeroed copy of the key.
    let pem = Zeroizing::new(
        std::str::from_utf8(&raw)
            .map_err(|e| crate::err!("err.ssh.keyFileRead", error = e))?
            .to_owned(),
    );
    validate_ssh_key(&pem)?;
    Ok(pem)
}

#[tauri::command(async)]
pub fn secret_import_ssh_key_file(
    app: tauri::AppHandle,
    profile_id: String,
    path: String,
) -> CmdResult<()> {
    let trimmed = path.trim();
    if trimmed.is_empty() || crate::profiles::is_unc_path(trimmed) {
        return Err("err.profile.keyPath".into());
    }
    let home = app.path().home_dir().ok();
    let resolved = crate::ssh::expand_tilde(trimmed, home.as_deref());
    let pem = read_ssh_key_file(&resolved)?;
    set_ssh_key(&profile_id, &pem)
}

#[tauri::command(async)]
pub fn secret_delete_ssh_key(profile_id: String) -> CmdResult<()> {
    delete_ssh_key(&profile_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn insert_requires_profile_and_overwrites() {
        let mut d = Payload::empty();
        let p: crate::profiles::ProfileInput = serde_json::from_value(serde_json::json!({
            "id": "6f1c5b0e-4a7d-4d1e-9a51-0c2b8f2c9a10", "name": "A", "group": null, "host": "h",
            "port": 22, "username": "u", "auth": "password", "keyPath": null
        }))
        .unwrap();
        assert_eq!(
            insert(&mut d, &p.id, "x").unwrap_err(),
            "err.profile.notFound"
        );
        assert!(d.secrets.is_empty());
        d.profiles.push(p.clone());
        insert(&mut d, &p.id, "one").unwrap();
        insert(&mut d, &p.id, "two").unwrap();
        assert_eq!(d.secrets.len(), 1);
        assert_eq!(d.secrets[&p.id].0, "two");
        assert!(insert(&mut d, "", "x").is_err());
    }

    #[test]
    fn insert_for_a_linked_profile_saves_the_identity_password() {
        let mut d = Payload::empty();
        d.identities.push(crate::profiles::Identity {
            id: "6f1c5b0e-4a7d-4d1e-9a51-0c2b8f2c9a11".into(),
            name: "ops".into(),
            username: "ops".into(),
            auth: crate::profiles::AuthMethod::Password,
            key_path: None,
            cert_path: None,
        });
        let linked: crate::profiles::ProfileInput = serde_json::from_value(serde_json::json!({
            "id": "6f1c5b0e-4a7d-4d1e-9a51-0c2b8f2c9a10", "name": "A", "group": null, "host": "h",
            "port": 22, "username": "ops", "auth": "password", "keyPath": null,
            "identityId": "6f1c5b0e-4a7d-4d1e-9a51-0c2b8f2c9a11"
        }))
        .unwrap();
        let mut other = linked.clone();
        other.id = "6f1c5b0e-4a7d-4d1e-9a51-0c2b8f2c9a12".into();
        d.profiles.extend([linked.clone(), other.clone()]);
        insert(&mut d, &linked.id, "new").unwrap();
        // Every profile linked to the identity uses (and carries a copy of) the new password
        assert_eq!(d.identity_secrets[&d.identities[0].id].0, "new");
        for id in [&linked.id, &other.id] {
            assert_eq!(crate::profiles::secret_of(&d, id).unwrap().0, "new");
            assert_eq!(d.secrets[id].0, "new");
        }

        // Clearing any profile that logs in with the identity clears its password and every copy.
        clear_secret(&mut d, &linked.id);
        assert!(d.identity_secrets.is_empty());
        for id in [&linked.id, &other.id] {
            assert!(crate::profiles::secret_of(&d, id).is_none());
            assert!(!d.secrets.contains_key(id));
        }

        // Clearing an unlinked profile removes only its own password.
        d.secrets.insert(other.id.clone(), Secret("own".into()));
        clear_secret(&mut d, &other.id);
        assert!(d.secrets.is_empty());
        assert!(d.identity_secrets.is_empty());
    }

    #[test]
    fn clear_secret_keeps_other_profiles_when_identity_has_no_password() {
        let mut d = Payload::empty();
        let ident_id = "6f1c5b0e-4a7d-4d1e-9a51-0c2b8f2c9a11";
        d.identities.push(crate::profiles::Identity {
            id: ident_id.into(),
            name: "ops".into(),
            username: "ops".into(),
            auth: crate::profiles::AuthMethod::Password,
            key_path: None,
            cert_path: None,
        });
        let profile = |id: &str| -> crate::profiles::ProfileInput {
            serde_json::from_value(serde_json::json!({
                "id": id, "name": "A", "group": null, "host": "h", "port": 22,
                "username": "ops", "auth": "password", "keyPath": null, "identityId": ident_id
            }))
            .unwrap()
        };
        let (a, b) = (
            profile("6f1c5b0e-4a7d-4d1e-9a51-0c2b8f2c9a10"),
            profile("6f1c5b0e-4a7d-4d1e-9a51-0c2b8f2c9a12"),
        );
        d.secrets.insert(a.id.clone(), Secret("own-a".into()));
        d.secrets.insert(b.id.clone(), Secret("own-b".into()));
        d.profiles.extend([a.clone(), b.clone()]);

        // No shared identity password: clearing A must not wipe B's own password.
        clear_secret(&mut d, &a.id);
        assert!(!d.secrets.contains_key(&a.id));
        assert_eq!(d.secrets[&b.id].0, "own-b");

        // With a shared identity password, clearing it removes derived copies in every linked profile.
        d.identity_secrets
            .insert(ident_id.into(), Secret("shared".into()));
        d.secrets.insert(a.id.clone(), Secret("shared".into()));
        clear_secret(&mut d, &b.id);
        assert!(d.identity_secrets.is_empty());
        assert!(d.secrets.is_empty());
    }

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

    #[test]
    fn validate_ssh_key_accepts_unencrypted_and_encrypted_and_rejects_bad() {
        let plain = ed25519_pem(1, None);
        let encrypted = ed25519_pem(2, Some("correct-horse-battery"));
        validate_ssh_key(&plain).unwrap();
        validate_ssh_key(&encrypted).unwrap();

        assert_eq!(validate_ssh_key("").unwrap_err(), "err.ssh.invalidKey");
        assert_eq!(
            validate_ssh_key("   \n\t ").unwrap_err(),
            "err.ssh.invalidKey"
        );
        assert_eq!(
            validate_ssh_key("not a private key").unwrap_err(),
            "err.ssh.invalidKey"
        );
        assert_eq!(
            validate_ssh_key("ENCRYPTED garbage").unwrap_err(),
            "err.ssh.invalidKey"
        );
        let oversized = "A".repeat(MAX_SSH_KEY_BYTES + 1);
        assert_eq!(
            validate_ssh_key(&oversized).unwrap_err(),
            "err.ssh.keyTooBig"
        );
    }

    #[test]
    fn insert_ssh_key_requires_profile_and_overwrites() {
        let mut d = Payload::empty();
        let p: crate::profiles::ProfileInput = serde_json::from_value(serde_json::json!({
            "id": "6f1c5b0e-4a7d-4d1e-9a51-0c2b8f2c9a10", "name": "A", "group": null, "host": "h",
            "port": 22, "username": "u", "auth": "key", "keyPath": null
        }))
        .unwrap();
        let k1 = ed25519_pem(3, None);
        let k2 = ed25519_pem(4, Some("passphrase"));

        assert_eq!(
            insert_ssh_key(&mut d, &p.id, &k1).unwrap_err(),
            "err.profile.notFound"
        );
        assert!(d.ssh_keys.is_empty());

        d.profiles.push(p.clone());
        assert_eq!(
            insert_ssh_key(&mut d, &p.id, "garbage").unwrap_err(),
            "err.ssh.invalidKey"
        );
        assert!(d.ssh_keys.is_empty());

        insert_ssh_key(&mut d, &p.id, &k1).unwrap();
        insert_ssh_key(&mut d, &p.id, &k2).unwrap();
        assert_eq!(d.ssh_keys.len(), 1);
        assert_eq!(d.ssh_keys[&p.id].0, k2);
    }

    #[test]
    fn read_ssh_key_file_validates_size_and_content() {
        let dir = std::env::temp_dir().join(format!("xaxa-ssh-key-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        let good_path = dir.join("id_ed25519");
        let pem = ed25519_pem(5, None);
        std::fs::write(&good_path, &pem).unwrap();
        assert_eq!(*read_ssh_key_file(&good_path).unwrap(), pem);

        let bad_path = dir.join("garbage");
        std::fs::write(&bad_path, "not a key").unwrap();
        assert_eq!(
            read_ssh_key_file(&bad_path).unwrap_err(),
            "err.ssh.invalidKey"
        );

        let big_path = dir.join("big");
        std::fs::write(&big_path, vec![b'A'; MAX_SSH_KEY_BYTES + 1]).unwrap();
        assert_eq!(
            read_ssh_key_file(&big_path).unwrap_err(),
            "err.ssh.keyTooBig"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
