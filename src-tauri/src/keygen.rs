//! SSH anahtar çifti üretimi (Ed25519) ve uzak sunucuya açık anahtar kurulumu (`ssh-copy-id`).
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use chacha20poly1305::aead::Generate;
use russh::ChannelMsg;
use russh::keys::ssh_key::{
    Algorithm, HashAlg, LineEnding, PrivateKey,
    rand_core::{TryCryptoRng, TryRng},
};
use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use zeroize::Zeroizing;

use crate::ssh::SshState;
use crate::types::CmdResult;

const MAX_PUBKEY_BYTES: u64 = 16 * 1024;
const COPY_ID_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedKey {
    pub private_path: String,
    pub public_path: String,
    pub public_key: String,
    pub fingerprint: String,
}

/// İşletim sistemi CSPRNG'si (`chacha20poly1305::aead::Generate` üzerinden `getrandom`).
/// `TryRng<Error = Infallible> + TryCryptoRng` olduğu için `rand_core::CryptoRng`'yi otomatik gerçekler.
struct OsRng;

impl TryRng for OsRng {
    type Error = std::convert::Infallible;

    fn try_next_u32(&mut self) -> Result<u32, Self::Error> {
        let bytes: [u8; 4] = <[u8; 4]>::generate();
        Ok(u32::from_le_bytes(bytes))
    }

    fn try_next_u64(&mut self) -> Result<u64, Self::Error> {
        let bytes: [u8; 8] = <[u8; 8]>::generate();
        Ok(u64::from_le_bytes(bytes))
    }

    fn try_fill_bytes(&mut self, dst: &mut [u8]) -> Result<(), Self::Error> {
        for chunk in dst.chunks_mut(32) {
            let bytes: [u8; 32] = <[u8; 32]>::generate();
            chunk.copy_from_slice(&bytes[..chunk.len()]);
        }
        Ok(())
    }
}

impl TryCryptoRng for OsRng {}

/// Anahtar dosya adı doğrulaması: 1..=64 karakter, yalnızca `[A-Za-z0-9._-]`, `..` ve baştaki `.` yasak.
pub(crate) fn valid_key_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && !name.starts_with('.')
        && !name.contains("..")
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// POSIX kabuğu için güvenli tek tırnak kaçışı: `'` → `'\''`.
pub(crate) fn shell_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for ch in s.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

fn expand_tilde(path: &str) -> PathBuf {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from);
    if path == "~" {
        return home.unwrap_or_else(|| PathBuf::from(path));
    }
    if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\"))
        && let Some(h) = home
    {
        return h.join(rest);
    }
    PathBuf::from(path)
}

fn ensure_ssh_dir(dir: &Path) -> CmdResult<()> {
    if !dir.exists() {
        fs::create_dir_all(dir).map_err(|e| crate::err!("err.fs.error", error = e))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
        }
    }
    Ok(())
}

fn write_new_file(path: &Path, content: &[u8], unix_mode: u32) -> CmdResult<()> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(unix_mode);
    }
    #[cfg(not(unix))]
    let _ = unix_mode;

    let mut file = opts
        .open(path)
        .map_err(|e| crate::err!("err.fs.error", error = e))?;
    file.write_all(content)
        .and_then(|_| file.sync_all())
        .map_err(|e| crate::err!("err.fs.error", error = e))
}

#[tauri::command]
pub async fn ssh_keygen(
    app: AppHandle,
    name: String,
    passphrase: Option<String>,
) -> CmdResult<GeneratedKey> {
    let name = name.trim().to_string();
    if !valid_key_name(&name) {
        return Err("err.keygen.invalidName".into());
    }
    let home = app
        .path()
        .home_dir()
        .map_err(|e| crate::err!("err.fs.home", error = e))?;
    let ssh_dir = home.join(".ssh");
    let passphrase = passphrase.map(Zeroizing::new);

    tokio::task::spawn_blocking(move || generate_ed25519_in(&ssh_dir, &name, passphrase.as_deref()))
        .await
        .map_err(|e| crate::err!("err.keygen.failed", error = e))?
}

fn generate_ed25519_in(
    ssh_dir: &Path,
    name: &str,
    passphrase: Option<&String>,
) -> CmdResult<GeneratedKey> {
    ensure_ssh_dir(ssh_dir)?;
    let private_path = ssh_dir.join(name);
    let public_path = ssh_dir.join(format!("{name}.pub"));
    if private_path.exists() || public_path.exists() {
        return Err("err.keygen.exists".into());
    }

    let mut rng = OsRng;
    let mut key = PrivateKey::random(&mut rng, Algorithm::Ed25519)
        .map_err(|e| crate::err!("err.keygen.failed", error = e))?;

    let public_key = key
        .public_key()
        .to_openssh()
        .map_err(|e| crate::err!("err.keygen.failed", error = e))?;
    let fingerprint = key.fingerprint(HashAlg::Sha256).to_string();

    if let Some(pass) = passphrase
        && !pass.is_empty()
    {
        key = key
            .encrypt(&mut rng, pass.as_bytes())
            .map_err(|e| crate::err!("err.keygen.failed", error = e))?;
    }

    let private_pem = key
        .to_openssh(LineEnding::LF)
        .map_err(|e| crate::err!("err.keygen.failed", error = e))?;

    write_new_file(&private_path, private_pem.as_bytes(), 0o600)?;
    let pub_content = format!("{public_key}\n");
    if let Err(e) = write_new_file(&public_path, pub_content.as_bytes(), 0o644) {
        let _ = fs::remove_file(&private_path);
        return Err(e);
    }

    Ok(GeneratedKey {
        private_path: private_path.display().to_string(),
        public_path: public_path.display().to_string(),
        public_key,
        fingerprint,
    })
}

fn read_and_validate_pub_key(path: &Path) -> CmdResult<String> {
    let meta = fs::metadata(path).map_err(|e| crate::err!("err.fs.read", error = e))?;
    if !meta.is_file() {
        return Err("err.fs.invalidPath".into());
    }
    if meta.len() > MAX_PUBKEY_BYTES {
        return Err("err.sftp.tooBig".into());
    }
    let file = fs::File::open(path).map_err(|e| crate::err!("err.fs.read", error = e))?;
    let mut buf = Vec::new();
    file.take(MAX_PUBKEY_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|e| crate::err!("err.fs.read", error = e))?;
    if buf.len() as u64 > MAX_PUBKEY_BYTES {
        return Err("err.sftp.tooBig".into());
    }
    let text = String::from_utf8(buf).map_err(|_| "err.keygen.invalidPubKey".to_string())?;
    let line = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .ok_or_else(|| "err.keygen.invalidPubKey".to_string())?;
    let valid_prefix =
        line.starts_with("ssh-") || line.starts_with("ecdsa-") || line.starts_with("sk-");
    if !valid_prefix || line.contains(['\r', '\n', '\0']) {
        return Err("err.keygen.invalidPubKey".into());
    }
    Ok(line.to_string())
}

#[tauri::command]
pub async fn ssh_copy_id(
    ssh: State<'_, SshState>,
    conn_id: String,
    pub_key_path: String,
) -> CmdResult<()> {
    let trimmed = pub_key_path.trim();
    if trimmed.is_empty() {
        return Err("err.fs.invalidPath".into());
    }
    let resolved = expand_tilde(trimmed);
    let pub_line = read_and_validate_pub_key(&resolved)?;
    let quoted = shell_quote(&pub_line);

    let cmd = format!(
        "umask 077 && mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && (grep -qxF {quoted} ~/.ssh/authorized_keys || printf '%s\\n' {quoted} >> ~/.ssh/authorized_keys)"
    );

    let handle = ssh.handle(&conn_id)?;
    let mut ch = handle
        .channel_open_session()
        .await
        .map_err(|e| crate::err!("err.ssh.channel", error = e))?;
    ch.exec(true, cmd)
        .await
        .map_err(|e| crate::err!("err.keygen.copyFailed", error = e))?;

    let status = tokio::time::timeout(COPY_ID_TIMEOUT, async {
        let mut exit_code: Option<u32> = None;
        let mut stderr = Vec::new();
        while let Some(msg) = ch.wait().await {
            match msg {
                ChannelMsg::ExitStatus { exit_status } => exit_code = Some(exit_status),
                ChannelMsg::ExtendedData { data, .. } if stderr.len() < 4096 => {
                    stderr.extend_from_slice(&data);
                }
                ChannelMsg::Failure => return Err("err.keygen.copyFailed".to_string()),
                // exit-status çoğu sunucuda EOF'tan sonra gelir: kanal kapanana kadar okunur
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        Ok((exit_code, stderr))
    })
    .await;
    let _ = ch.close().await;

    let (exit_code, stderr) = status
        .map_err(|_| "err.keygen.timeout".to_string())??;
    match exit_code {
        Some(0) => Ok(()),
        Some(code) => {
            let detail = String::from_utf8_lossy(&stderr).trim().to_string();
            let err = if detail.is_empty() {
                format!("exit {code}")
            } else {
                detail
            };
            Err(crate::err!("err.keygen.copyFailed", error = err))
        }
        None => Err("err.keygen.copyFailed".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_name_validation() {
        for ok in ["id_ed25519", "prod-web.key", "a", "A_0-9.test"] {
            assert!(valid_key_name(ok), "{ok:?}");
        }
        assert!(valid_key_name(&"a".repeat(64)));
        assert!(!valid_key_name(&"a".repeat(65)));
        for bad in [
            "",
            ".hidden",
            "..",
            "a..b",
            "dir/key",
            "dir\\key",
            "key name",
            "key;rm",
            "key\0null",
        ] {
            assert!(!valid_key_name(bad), "{bad:?}");
        }
    }

    #[test]
    fn shell_quoting_escapes_single_quotes_and_metachars() {
        assert_eq!(shell_quote("simple"), "'simple'");
        assert_eq!(shell_quote("a'b"), "'a'\\''b'");
        assert_eq!(shell_quote("$(rm -rf /) `id` \"x\""), "'$(rm -rf /) `id` \"x\"'");
        assert_eq!(shell_quote("'''"), "''\\'''\\'''\\'''");
    }

    #[test]
    fn generates_and_encrypts_ed25519_keypair() {
        let dir = tempfile::tempdir().unwrap();
        let ssh_dir = dir.path().join(".ssh");

        let generated =
            generate_ed25519_in(&ssh_dir, "test_key", Some(&"s3cret-pass".to_string())).unwrap();
        assert!(generated.public_key.starts_with("ssh-ed25519 "));
        assert!(generated.fingerprint.starts_with("SHA256:"));
        assert!(Path::new(&generated.private_path).is_file());
        assert!(Path::new(&generated.public_path).is_file());

        // Üzerine yazma engellenmeli.
        assert!(generate_ed25519_in(&ssh_dir, "test_key", None).is_err());

        // Şifreli özel anahtar doğru parolayla çözülmeli.
        let pem = fs::read_to_string(&generated.private_path).unwrap();
        let loaded = PrivateKey::from_openssh(&pem).unwrap();
        assert!(loaded.is_encrypted());
        let decrypted = loaded.decrypt("s3cret-pass").unwrap();
        assert_eq!(decrypted.public_key().to_openssh().unwrap(), generated.public_key);

        // read_and_validate_pub_key: geçerli .pub kabul edilir, özel anahtar ve bozuk önek reddedilir
        let valid = read_and_validate_pub_key(Path::new(&generated.public_path)).unwrap();
        assert_eq!(valid, generated.public_key);
        assert!(read_and_validate_pub_key(Path::new(&generated.private_path)).is_err());

        let bad = dir.path().join("bad.pub");
        fs::write(&bad, "not-a-key AAAA\n").unwrap();
        assert!(read_and_validate_pub_key(&bad).is_err());

        let huge = dir.path().join("huge.pub");
        fs::write(&huge, vec![b'a'; (MAX_PUBKEY_BYTES + 10) as usize]).unwrap();
        assert!(read_and_validate_pub_key(&huge).is_err());
    }
}
