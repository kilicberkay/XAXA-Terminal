//! SSH key pair generation (Ed25519) and installing the public key on a remote server (`ssh-copy-id`).
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use chacha20poly1305::aead::common::getrandom;
use russh::ChannelMsg;
use russh::keys::ssh_key::{
    HashAlg, LineEnding, PrivateKey, PublicKey,
    private::Ed25519Keypair,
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

/// OS CSPRNG (`getrandom`). Errors are returned instead of panicking (release uses `panic = "abort"`).
struct OsRng;

impl TryRng for OsRng {
    type Error = getrandom::Error;

    fn try_next_u32(&mut self) -> Result<u32, Self::Error> {
        let mut bytes = [0u8; 4];
        getrandom::fill(&mut bytes)?;
        Ok(u32::from_le_bytes(bytes))
    }

    fn try_next_u64(&mut self) -> Result<u64, Self::Error> {
        let mut bytes = [0u8; 8];
        getrandom::fill(&mut bytes)?;
        Ok(u64::from_le_bytes(bytes))
    }

    fn try_fill_bytes(&mut self, dst: &mut [u8]) -> Result<(), Self::Error> {
        getrandom::fill(dst)
    }
}

impl TryCryptoRng for OsRng {}

/// Key file name validation: 1..=64 characters, only `[A-Za-z0-9._-]`, `..` and a leading `.` are forbidden.
pub(crate) fn valid_key_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && !name.starts_with('.')
        && !name.contains("..")
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Safe single-quote escaping for a POSIX shell: `'` → `'\''`.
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

/// If missing, creates it directly with 0700 (no window between a wide umask creation and narrowing it later).
/// Permissions of an existing directory are left alone: they may be the user's deliberate setting.
fn ensure_ssh_dir(dir: &Path) -> CmdResult<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder
        .create(dir)
        .map_err(|e| crate::err!("err.fs.error", error = e))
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
    // Do not leave it in memory on early returns either
    let passphrase = passphrase.map(Zeroizing::new);
    let name = name.trim().to_string();
    if !valid_key_name(&name) {
        return Err("err.keygen.invalidName".into());
    }
    let home = app
        .path()
        .home_dir()
        .map_err(|e| crate::err!("err.fs.home", error = e))?;
    let ssh_dir = home.join(".ssh");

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
    let mut seed = Zeroizing::new([0u8; 32]);
    rng.try_fill_bytes(&mut *seed)
        .map_err(|e| crate::err!("err.keygen.failed", error = e))?;
    let mut key = PrivateKey::from(Ed25519Keypair::from_seed(&seed));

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
    // Only a parseable OpenSSH public key is appended to the remote authorized_keys
    if line.contains(['\r', '\n', '\0']) || PublicKey::from_openssh(line).is_err() {
        return Err("err.keygen.invalidPubKey".into());
    }
    Ok(line.to_string())
}

/// Appends the key unless already present; a last line without a newline is terminated first so the key
/// does not get glued onto it.
fn copy_id_command(pub_line: &str) -> String {
    let quoted = shell_quote(pub_line);
    format!(
        "umask 077 && mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && (grep -qxF {quoted} ~/.ssh/authorized_keys || (tail -c 1 ~/.ssh/authorized_keys | od -An -tx1 | grep -qE '[1-9a-f][0-9a-f]|0[0-9b-f]' && echo >> ~/.ssh/authorized_keys; printf '%s\\n' {quoted} >> ~/.ssh/authorized_keys))"
    )
}

#[tauri::command]
pub async fn ssh_copy_id(
    ssh: State<'_, SshState>,
    conn_id: String,
    pub_key_path: String,
) -> CmdResult<()> {
    let trimmed = pub_key_path.trim();
    // A UNC path on Windows opens an outbound SMB connection (NTLM hash leak)
    if trimmed.is_empty() || crate::profiles::is_unc_path(trimmed) {
        return Err("err.fs.invalidPath".into());
    }
    let resolved = expand_tilde(trimmed);
    let pub_line = tokio::task::spawn_blocking(move || read_and_validate_pub_key(&resolved))
        .await
        .map_err(|e| crate::err!("err.fs.read", error = e))??;
    let cmd = copy_id_command(&pub_line);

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
                // On most servers exit-status arrives after EOF: read until the channel closes
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        Ok((exit_code, stderr))
    })
    .await;
    let _ = ch.close().await;

    let (exit_code, stderr) = status.map_err(|_| "err.keygen.timeout".to_string())??;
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
        assert_eq!(
            shell_quote("$(rm -rf /) `id` \"x\""),
            "'$(rm -rf /) `id` \"x\"'"
        );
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

        // Overwriting must be blocked.
        assert!(generate_ed25519_in(&ssh_dir, "test_key", None).is_err());

        // The encrypted private key must decrypt with the right passphrase.
        let pem = fs::read_to_string(&generated.private_path).unwrap();
        let loaded = PrivateKey::from_openssh(&pem).unwrap();
        assert!(loaded.is_encrypted());
        let decrypted = loaded.decrypt("s3cret-pass").unwrap();
        assert_eq!(
            decrypted.public_key().to_openssh().unwrap(),
            generated.public_key
        );

        // read_and_validate_pub_key: a valid .pub is accepted, a private key and a bad prefix are rejected
        let valid = read_and_validate_pub_key(Path::new(&generated.public_path)).unwrap();
        assert_eq!(valid, generated.public_key);
        assert!(read_and_validate_pub_key(Path::new(&generated.private_path)).is_err());

        let bad = dir.path().join("bad.pub");
        fs::write(&bad, "not-a-key AAAA\n").unwrap();
        assert!(read_and_validate_pub_key(&bad).is_err());
        // Prefix is correct but the key body is invalid
        fs::write(&bad, "ssh-ed25519 AAAA; touch /tmp/x\n").unwrap();
        assert!(read_and_validate_pub_key(&bad).is_err());

        let huge = dir.path().join("huge.pub");
        fs::write(&huge, vec![b'a'; (MAX_PUBKEY_BYTES + 10) as usize]).unwrap();
        assert!(read_and_validate_pub_key(&huge).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn copy_id_command_keeps_existing_lines_intact() {
        let key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleOnlyNotARealKey alice@example.com";
        let run = |existing: Option<&str>| {
            let home = tempfile::tempdir().unwrap();
            let file = home.path().join(".ssh/authorized_keys");
            if let Some(text) = existing {
                fs::create_dir_all(file.parent().unwrap()).unwrap();
                fs::write(&file, text).unwrap();
            }
            for _ in 0..2 {
                let ok = std::process::Command::new("sh")
                    .arg("-c")
                    .arg(copy_id_command(key))
                    .env("HOME", home.path())
                    .env("LC_ALL", "C.UTF-8")
                    .status()
                    .unwrap()
                    .success();
                assert!(ok);
            }
            fs::read_to_string(&file).unwrap()
        };
        assert_eq!(run(None), format!("{key}\n"));
        assert_eq!(run(Some("")), format!("{key}\n"));
        assert_eq!(
            run(Some("ssh-rsa AAAA old\n")),
            format!("ssh-rsa AAAA old\n{key}\n")
        );
        assert_eq!(
            run(Some("ssh-rsa AAAA old")),
            format!("ssh-rsa AAAA old\n{key}\n")
        );
        // A last line ending in a non-ASCII byte (a UTF-8 continuation byte) is terminated too
        assert_eq!(
            run(Some("ssh-rsa AAAA jos\u{e9}")),
            format!("ssh-rsa AAAA jos\u{e9}\n{key}\n")
        );
        assert_eq!(run(Some(&format!("{key}\n"))), format!("{key}\n"));
    }
}
