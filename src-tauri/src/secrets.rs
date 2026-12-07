//! Profile passwords/passphrases: stored in the main vault (see vault.rs), keyed by profile id.
//! Values are never returned to the frontend. While locked, every operation is Err("err.vault.locked").
use zeroize::Zeroizing;

use crate::types::CmdResult;
use crate::vault::{self, Payload, Secret};

pub fn get(profile_id: &str) -> CmdResult<Option<Zeroizing<String>>> {
    vault::read(|d| {
        Ok(d.secrets
            .get(profile_id)
            .map(|s| Zeroizing::new(s.0.clone())))
    })
}

pub fn set(profile_id: &str, secret: &str) -> CmdResult<()> {
    vault::update(|d| insert(d, profile_id, secret))
}

/// Only for an existing profile; overwrites the previous value.
fn insert(d: &mut Payload, profile_id: &str, secret: &str) -> CmdResult<()> {
    if !d.profiles.iter().any(|p| p.id == profile_id) {
        return Err("err.profile.notFound".into());
    }
    d.secrets
        .insert(profile_id.to_string(), Secret(secret.to_string()));
    Ok(())
}

pub fn clear(profile_id: &str) -> CmdResult<()> {
    vault::update(|d| {
        d.secrets.remove(profile_id);
        Ok(())
    })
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
}
