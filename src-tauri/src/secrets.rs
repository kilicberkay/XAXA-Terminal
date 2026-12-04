//! Profil parolaları/passphrase'leri: ana kasada (bkz. vault.rs), profil kimliğine göre.
//! Değerler hiçbir zaman frontend'e dönmez. Kilitliyken her işlem Err("Kasa kilitli").
use zeroize::Zeroizing;

use crate::types::CmdResult;
use crate::vault::{self, Secret};

pub fn get(profile_id: &str) -> CmdResult<Option<Zeroizing<String>>> {
    vault::read(|d| Ok(d.secrets.get(profile_id).map(|s| Zeroizing::new(s.0.clone()))))
}

pub fn set(profile_id: &str, secret: &str) -> CmdResult<()> {
    vault::update(|d| {
        if !d.profiles.iter().any(|p| p.id == profile_id) {
            return Err("Profil bulunamadı".into());
        }
        d.secrets.insert(profile_id.to_string(), Secret(secret.to_string()));
        Ok(())
    })
}

pub fn clear(profile_id: &str) -> CmdResult<()> {
    vault::update(|d| {
        d.secrets.remove(profile_id);
        Ok(())
    })
}
