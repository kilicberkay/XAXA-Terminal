//! Bağlantı profilleri: ana kasada saklanır (bkz. vault.rs). Eski sürümün `profiles.json` dosyası
//! yalnızca kasa oluşturulurken içeri alınmak için okunur.
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::types::CmdResult;
use crate::{secrets, vault};

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AuthMethod {
    Password,
    Key,
    Agent,
}

/// Diskte saklanan biçim ve `profile_save` girdisi (hasSecret yok).
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ProfileInput {
    pub id: String,
    pub name: String,
    pub group: Option<String>,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth: AuthMethod,
    pub key_path: Option<String>,
    /// ProxyJump: bu profile atlama sunucusu olarak başka bir profil üzerinden bağlanılır
    #[serde(default)]
    pub jump_profile_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    #[serde(flatten)]
    profile: ProfileInput,
    has_secret: bool,
}

/// Eski sürümün şifresiz profil dosyası (yoksa boş liste).
pub(crate) fn load_legacy(path: &Path) -> CmdResult<Vec<ProfileInput>> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|e| format!("Profil dosyası bozuk ({}): {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("Profil dosyası okunamadı: {e}")),
    }
}

pub(crate) fn validate(p: &mut ProfileInput) -> CmdResult<()> {
    let has_ctrl = |s: &str| s.chars().any(char::is_control);
    let len = |s: &str| s.chars().count();

    p.name = p.name.trim().to_string();
    p.group = p.group.as_deref().map(str::trim).filter(|g| !g.is_empty()).map(String::from);
    p.key_path = p.key_path.take().filter(|k| !k.trim().is_empty());
    p.jump_profile_id = p.jump_profile_id.take().filter(|j| !j.is_empty());

    if p.id.is_empty() {
        p.id = uuid::Uuid::new_v4().to_string();
    } else if uuid::Uuid::parse_str(&p.id).is_err() {
        return Err("Geçersiz profil kimliği".into());
    }
    if !(1..=100).contains(&len(&p.name)) || has_ctrl(&p.name) {
        return Err("Profil adı 1-100 karakter olmalı".into());
    }
    if !(1..=253).contains(&len(&p.host)) || p.host.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("Sunucu adresi 1-253 karakter olmalı ve boşluk içermemeli".into());
    }
    if p.port == 0 {
        return Err("Port 1-65535 arasında olmalı".into());
    }
    if !(1..=64).contains(&len(&p.username)) || has_ctrl(&p.username) {
        return Err("Kullanıcı adı 1-64 karakter olmalı".into());
    }
    if p.group.as_deref().is_some_and(|g| len(g) > 100 || has_ctrl(g)) {
        return Err("Grup adı en fazla 100 karakter olmalı".into());
    }
    if p.key_path.as_deref().is_some_and(has_ctrl) {
        return Err("Geçersiz anahtar dosyası yolu".into());
    }
    if p.auth == AuthMethod::Key && p.key_path.is_none() {
        return Err("Anahtar ile kimlik doğrulama için anahtar dosyası gerekli".into());
    }
    Ok(())
}

fn sort(profiles: &mut [ProfileInput]) {
    profiles.sort_by_cached_key(|p| {
        (
            p.group.as_deref().unwrap_or("").to_lowercase(),
            p.name.to_lowercase(),
        )
    });
}

/// `id`yi atlama sunucusu olarak kullanan başka bir profil.
fn jump_user<'a>(profiles: &'a [ProfileInput], id: &str) -> Option<&'a ProfileInput> {
    profiles.iter().find(|o| o.id != id && o.jump_profile_id.as_deref() == Some(id))
}

/// ProxyJump kuralları: atlama profili var olmalı, kendisi olamaz, tek seviye.
pub(crate) fn check_jump(profiles: &[ProfileInput], p: &ProfileInput) -> CmdResult<()> {
    let Some(jump_id) = p.jump_profile_id.as_deref() else {
        return Ok(());
    };
    if jump_id == p.id {
        return Err("Profil kendisini atlama sunucusu olarak kullanamaz".into());
    }
    let jump = profiles.iter().find(|o| o.id == jump_id).ok_or("Atlama sunucusu profili bulunamadı")?;
    if jump.jump_profile_id.is_some() {
        return Err(format!("'{}' kendisi atlama sunucusu kullandığı için atlama sunucusu olamaz", jump.name));
    }
    if let Some(user) = jump_user(profiles, &p.id) {
        return Err(format!(
            "Bu profil '{}' için atlama sunucusu olarak kullanılıyor; kendisi atlama sunucusu kullanamaz",
            user.name
        ));
    }
    Ok(())
}

fn listed(d: &vault::Payload, profile: ProfileInput) -> Profile {
    let has_secret = d.secrets.contains_key(&profile.id);
    Profile { profile, has_secret }
}

#[tauri::command(async)]
pub fn profiles_list() -> CmdResult<Vec<Profile>> {
    vault::read(|d| {
        let mut profiles = d.profiles.clone();
        sort(&mut profiles);
        Ok(profiles.into_iter().map(|p| listed(d, p)).collect())
    })
}

#[tauri::command(async)]
pub fn profile_save(mut profile: ProfileInput) -> CmdResult<Profile> {
    validate(&mut profile)?;
    vault::update(|d| {
        check_jump(&d.profiles, &profile)?;
        match d.profiles.iter_mut().find(|p| p.id == profile.id) {
            Some(existing) => *existing = profile.clone(),
            None => d.profiles.push(profile.clone()),
        }
        Ok(listed(d, profile))
    })
}

/// Profili ve kayıtlı parolasını siler.
#[tauri::command(async)]
pub fn profile_delete(id: String) -> CmdResult<()> {
    vault::update(|d| {
        if let Some(user) = jump_user(&d.profiles, &id) {
            return Err(format!("Bu profil '{}' için atlama sunucusu olarak kullanılıyor", user.name));
        }
        d.profiles.retain(|p| p.id != id);
        d.secrets.remove(&id);
        Ok(())
    })
}

#[tauri::command(async)]
pub fn secret_set(profile_id: String, secret: String) -> CmdResult<()> {
    let secret = Zeroizing::new(secret);
    secrets::set(&profile_id, &secret)
}

#[tauri::command(async)]
pub fn secret_clear(profile_id: String) -> CmdResult<()> {
    secrets::clear(&profile_id)
}

/// ssh.rs için: kasadaki profili kimliğiyle döndürür (atlama sunucusunu çözmek için).
pub fn get(id: &str) -> CmdResult<ProfileInput> {
    vault::read(|d| d.profiles.iter().find(|p| p.id == id).cloned().ok_or_else(|| "Profil bulunamadı".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input() -> ProfileInput {
        ProfileInput {
            id: String::new(),
            name: " Sunucu ".into(),
            group: Some("  ".into()),
            host: "example.com".into(),
            port: 22,
            username: "root".into(),
            auth: AuthMethod::Password,
            key_path: None,
            jump_profile_id: None,
        }
    }

    #[test]
    fn validate_accepts_and_normalizes() {
        let mut p = input();
        validate(&mut p).unwrap();
        assert!(uuid::Uuid::parse_str(&p.id).is_ok());
        assert_eq!(p.name, "Sunucu");
        assert_eq!(p.group, None);
    }

    #[test]
    fn validate_rejects_bad_input() {
        let cases: Vec<fn(&mut ProfileInput)> = vec![
            |p| p.name = "".into(),
            |p| p.name = "a".repeat(101),
            |p| p.host = "bad host".into(),
            |p| p.host = "a\nb".into(),
            |p| p.host = "a".repeat(254),
            |p| p.port = 0,
            |p| p.username = "".into(),
            |p| p.username = "a\u{0}".into(),
            |p| p.username = "a".repeat(65),
            |p| p.group = Some("g".repeat(101)),
            |p| p.auth = AuthMethod::Key,
            |p| p.id = "not-a-uuid".into(),
        ];
        for (i, mutate) in cases.into_iter().enumerate() {
            let mut p = input();
            mutate(&mut p);
            assert!(validate(&mut p).is_err(), "durum {i} reddedilmeliydi");
        }
    }

    #[test]
    fn load_legacy_missing_and_corrupt() {
        let dir = std::env::temp_dir().join(format!("xaxa-test-{}", uuid::Uuid::new_v4()));
        let path = dir.join("profiles.json");
        assert!(load_legacy(&path).unwrap().is_empty());
        fs::create_dir_all(&dir).unwrap();
        fs::write(&path, b"{not json").unwrap();
        assert!(load_legacy(&path).is_err());
        fs::remove_dir_all(&dir).unwrap();
    }

    fn valid(name: &str) -> ProfileInput {
        let mut p = input();
        p.name = name.into();
        validate(&mut p).unwrap();
        p
    }

    #[test]
    fn jump_rules() {
        let (jump, mut target) = (valid("Atlama"), valid("Hedef"));
        let mut list = vec![jump.clone()];

        target.jump_profile_id = Some(jump.id.clone());
        check_jump(&list, &target).unwrap();

        let mut own = jump.clone();
        own.jump_profile_id = Some(jump.id.clone());
        assert!(check_jump(&list, &own).unwrap_err().contains("kendisini"));

        target.jump_profile_id = Some(uuid::Uuid::new_v4().to_string());
        assert!(check_jump(&list, &target).unwrap_err().contains("bulunamadı"));

        // İç içe: atlama profilinin kendisi atlama kullanamaz.
        let other = valid("Diğer");
        let mut nested_jump = jump.clone();
        nested_jump.jump_profile_id = Some(other.id.clone());
        list = vec![nested_jump, other.clone()];
        target.jump_profile_id = Some(jump.id.clone());
        assert!(check_jump(&list, &target).is_err());

        // Başkasının atlama sunucusu olan profile atlama eklenemez.
        target.jump_profile_id = Some(jump.id.clone());
        list = vec![jump.clone(), target.clone(), other.clone()];
        let mut jump_with_jump = jump.clone();
        jump_with_jump.jump_profile_id = Some(other.id.clone());
        assert!(check_jump(&list, &jump_with_jump).unwrap_err().contains("'Hedef'"));

        // Silme engeli (profile_delete aynı kontrolü kullanır).
        assert_eq!(jump_user(&list, &jump.id).unwrap().name, "Hedef");
        assert!(jump_user(&list, &target.id).is_none());
    }

    #[test]
    fn validate_normalizes_empty_jump() {
        let mut p = input();
        p.jump_profile_id = Some(String::new());
        validate(&mut p).unwrap();
        assert_eq!(p.jump_profile_id, None);
    }

    #[test]
    fn json_shape_matches_api() {
        let mut p = input();
        validate(&mut p).unwrap();
        let v = serde_json::to_value(Profile { profile: p, has_secret: true }).unwrap();
        assert_eq!(v["auth"], "password");
        assert_eq!(v["hasSecret"], true);
        assert!(v.get("keyPath").is_some());
    }
}
