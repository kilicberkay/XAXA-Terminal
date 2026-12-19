//! SSH key pair generation (Ed25519, RSA, ECDSA) and installing the public key on a remote server (`ssh-copy-id`).
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use chacha20poly1305::aead::common::getrandom;
use rand::{SeedableRng, rngs::StdRng};
use russh::ChannelMsg;
use russh::keys::ssh_key::{
    EcdsaCurve, HashAlg, LineEnding, PrivateKey, PublicKey,
    private::{EcdsaKeypair, Ed25519Keypair, RsaKeypair},
    rand_core::{TryCryptoRng, TryRng},
};
use serde::{Deserialize, Serialize};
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

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyType {
    #[serde(rename = "ed25519")]
    Ed25519,
    #[serde(rename = "ed25519-sk")]
    Ed25519Sk,
    #[serde(rename = "ecdsa-sk")]
    EcdsaSk,
    #[serde(rename = "rsa-3072")]
    Rsa3072,
    #[serde(rename = "rsa-4096")]
    Rsa4096,
    #[serde(rename = "ecdsa-p256")]
    EcdsaP256,
    #[serde(rename = "ecdsa-p384")]
    EcdsaP384,
    #[serde(rename = "ecdsa-p521")]
    EcdsaP521,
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
    write_created_file(path, unix_mode, |file| {
        file.write_all(content).and_then(|_| file.sync_all())
    })
}

/// Creates `path` exclusively and writes through `write`; a failed write removes the partial file it created.
fn write_created_file(
    path: &Path,
    unix_mode: u32,
    write: impl FnOnce(&mut fs::File) -> std::io::Result<()>,
) -> CmdResult<()> {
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
    let result = write(&mut file);
    drop(file);
    if let Err(e) = result {
        let _ = fs::remove_file(path);
        return Err(crate::err!("err.fs.error", error = e));
    }
    Ok(())
}

#[tauri::command]
pub async fn ssh_keygen(
    app: AppHandle,
    name: String,
    key_type: KeyType,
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

    // RSA generation takes seconds: keep it off the async runtime threads
    tokio::task::spawn_blocking(move || {
        generate_key_in(&ssh_dir, &name, key_type, passphrase.as_deref())
    })
    .await
    .map_err(|e| crate::err!("err.keygen.failed", error = e))?
}

fn hardware_key(algorithm: &str, expected: &str) -> CmdResult<PrivateKey> {
    use std::process::{Command, Stdio};
    let error = "err.keygen.fido";
    let dir = crate::types::TempDir::new().map_err(|_| error)?;
    let path = dir.0.join("key");
    #[cfg(windows)]
    let binary = PathBuf::from(std::env::var_os("SystemRoot").ok_or(error)?)
        .join("System32/OpenSSH/ssh-keygen.exe");
    #[cfg(not(windows))]
    let binary = "/usr/bin/ssh-keygen";
    let mut command = Command::new(binary);
    command
        .args(["-q", "-t", algorithm, "-N", "", "-C", "", "-f"])
        .arg(&path)
        .env_remove("SSH_SK_PROVIDER")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let mut child = command.spawn().map_err(|_| error)?;
    let start = std::time::Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => return Err(error.into()),
            Ok(None) if start.elapsed() < Duration::from_secs(90) => {
                std::thread::sleep(Duration::from_millis(50))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error.into());
            }
        }
    }
    let bytes = Zeroizing::new(crate::types::read_capped(&path, 65536).map_err(|_| error)?);
    let key = PrivateKey::from_openssh(&*bytes).map_err(|_| error)?;
    if key.algorithm().as_str() != expected {
        return Err(error.into());
    }
    Ok(key)
}

fn new_private_key(key_type: KeyType) -> CmdResult<PrivateKey> {
    let mut seed = Zeroizing::new([0u8; 32]);
    OsRng
        .try_fill_bytes(&mut *seed)
        .map_err(|e| crate::err!("err.keygen.failed", error = e))?;
    // RSA/ECDSA generation needs an infallible RNG: a ChaCha CSPRNG seeded from the OS
    let rng = || StdRng::from_seed(*seed);
    let key = match key_type {
        KeyType::Ed25519Sk => return hardware_key("ed25519-sk", "sk-ssh-ed25519@openssh.com"),
        KeyType::EcdsaSk => return hardware_key("ecdsa-sk", "sk-ecdsa-sha2-nistp256@openssh.com"),
        KeyType::Ed25519 => return Ok(Ed25519Keypair::from_seed(&seed).into()),
        KeyType::Rsa3072 => RsaKeypair::random(&mut rng(), 3072).map(PrivateKey::from),
        KeyType::Rsa4096 => RsaKeypair::random(&mut rng(), 4096).map(PrivateKey::from),
        KeyType::EcdsaP256 => {
            EcdsaKeypair::random(&mut rng(), EcdsaCurve::NistP256).map(PrivateKey::from)
        }
        KeyType::EcdsaP384 => {
            EcdsaKeypair::random(&mut rng(), EcdsaCurve::NistP384).map(PrivateKey::from)
        }
        KeyType::EcdsaP521 => {
            EcdsaKeypair::random(&mut rng(), EcdsaCurve::NistP521).map(PrivateKey::from)
        }
    };
    key.map_err(|e| crate::err!("err.keygen.failed", error = e))
}

fn generate_key_in(
    ssh_dir: &Path,
    name: &str,
    key_type: KeyType,
    passphrase: Option<&String>,
) -> CmdResult<GeneratedKey> {
    ensure_ssh_dir(ssh_dir)?;
    let private_path = ssh_dir.join(name);
    let public_path = ssh_dir.join(format!("{name}.pub"));
    if private_path.exists() || public_path.exists() {
        return Err("err.keygen.exists".into());
    }

    let mut key = new_private_key(key_type)?;

    let public_key = key
        .public_key()
        .to_openssh()
        .map_err(|e| crate::err!("err.keygen.failed", error = e))?;
    let fingerprint = key.fingerprint(HashAlg::Sha256).to_string();

    if let Some(pass) = passphrase
        && !pass.is_empty()
    {
        key = key
            .encrypt(&mut OsRng, pass.as_bytes())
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
/// does not get glued onto it. Runs inside `sh -c`: the login shell may be fish or csh, where `( … )` is not a
/// subshell (fish refuses the whole line).
fn copy_id_command(pub_line: &str) -> String {
    let quoted = shell_quote(pub_line);
    let script = format!(
        "umask 077 && mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && (grep -qxF {quoted} ~/.ssh/authorized_keys || (tail -c 1 ~/.ssh/authorized_keys | od -An -tx1 | grep -qE '[1-9a-f][0-9a-f]|0[0-9b-f]' && echo >> ~/.ssh/authorized_keys; printf '%s\\n' {quoted} >> ~/.ssh/authorized_keys))"
    );
    format!("sh -c {}", shell_quote(&script))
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
    // One deadline for opening, starting and waiting, so a stuck connection cannot hang the command.
    let deadline = tokio::time::Instant::now() + COPY_ID_TIMEOUT;
    let timed_out = || "err.keygen.timeout".to_string();
    let mut ch = tokio::time::timeout_at(deadline, handle.channel_open_session())
        .await
        .map_err(|_| timed_out())?
        .map_err(|e| crate::err!("err.ssh.channel", error = e))?;

    let status = tokio::time::timeout_at(deadline, async {
        ch.exec(true, cmd)
            .await
            .map_err(|e| crate::err!("err.keygen.copyFailed", error = e))?;
        let mut exit_code: Option<u32> = None;
        let mut stderr = Vec::new();
        while let Some(msg) = ch.wait().await {
            match msg {
                ChannelMsg::ExitStatus { exit_status } => exit_code = Some(exit_status),
                ChannelMsg::ExtendedData { data, .. } if stderr.len() < 4096 => {
                    stderr.extend_from_slice(&data);
                }
                ChannelMsg::Failure => {
                    return Err(crate::err!(
                        "err.keygen.copyFailed",
                        error = "the server refused to run the command"
                    ));
                }
                // On most servers exit-status arrives after EOF: read until the channel closes
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        Ok((exit_code, stderr))
    })
    .await;
    let _ = ch.close().await;

    let (exit_code, stderr) = status.map_err(|_| timed_out())??;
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
        None => Err(crate::err!(
            "err.keygen.copyFailed",
            error = "the command ended without an exit status"
        )),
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
    fn write_new_file_removes_partial_file_on_write_error() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("partial");
        let err = write_created_file(&path, 0o600, |file| {
            file.write_all(b"partial")?;
            Err(std::io::Error::other("injected"))
        })
        .unwrap_err();
        assert!(err.starts_with("err.fs.error"), "{err}");
        assert!(!path.exists(), "partial file left behind");

        // A successful write keeps the file (and its mode on Unix).
        let ok = dir.path().join("key");
        write_new_file(&ok, b"secret", 0o600).unwrap();
        assert_eq!(fs::read(&ok).unwrap(), b"secret");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&ok).unwrap().permissions().mode() & 0o777,
                0o600
            );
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

        let generated = generate_key_in(
            &ssh_dir,
            "test_key",
            KeyType::Ed25519,
            Some(&"s3cret-pass".to_string()),
        )
        .unwrap();
        assert!(generated.public_key.starts_with("ssh-ed25519 "));
        assert!(generated.fingerprint.starts_with("SHA256:"));
        assert!(Path::new(&generated.private_path).is_file());
        assert!(Path::new(&generated.public_path).is_file());

        // Overwriting must be blocked.
        assert!(generate_key_in(&ssh_dir, "test_key", KeyType::Ed25519, None).is_err());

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

    /// Generates `key_type` into a fresh ~/.ssh and checks the files parse back to the reported key.
    fn assert_key_round_trip(
        key_type: KeyType,
        pass: Option<&str>,
        prefix: &str,
        bits: Option<u32>,
    ) {
        let dir = tempfile::tempdir().unwrap();
        let generated =
            generate_key_in(dir.path(), "k", key_type, pass.map(str::to_string).as_ref()).unwrap();
        assert!(generated.public_key.starts_with(prefix), "{key_type:?}");
        assert_eq!(
            fs::read_to_string(&generated.public_path).unwrap(),
            format!("{}\n", generated.public_key)
        );
        assert_eq!(
            read_and_validate_pub_key(Path::new(&generated.public_path)).unwrap(),
            generated.public_key
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&generated.private_path)
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }

        let loaded =
            PrivateKey::from_openssh(fs::read_to_string(&generated.private_path).unwrap()).unwrap();
        assert_eq!(loaded.is_encrypted(), pass.is_some(), "{key_type:?}");
        let key = match pass {
            Some(p) => loaded.decrypt(p).unwrap(),
            None => loaded,
        };
        assert_eq!(key.public_key().to_openssh().unwrap(), generated.public_key);
        assert_eq!(
            key.fingerprint(HashAlg::Sha256).to_string(),
            generated.fingerprint
        );
        assert_eq!(key.key_data().rsa().map(|k| k.key_size()), bits);
    }

    #[test]
    fn generates_ecdsa_and_unencrypted_ed25519_keypairs() {
        assert_key_round_trip(KeyType::Ed25519, None, "ssh-ed25519 ", None);
        for (key_type, prefix) in [
            (KeyType::EcdsaP256, "ecdsa-sha2-nistp256 "),
            (KeyType::EcdsaP384, "ecdsa-sha2-nistp384 "),
            (KeyType::EcdsaP521, "ecdsa-sha2-nistp521 "),
        ] {
            assert_key_round_trip(key_type, None, prefix, None);
            assert_key_round_trip(key_type, Some("s3cret-pass"), prefix, None);
        }
    }

    // One 3072-bit key only: RSA generation takes seconds; the passphrase path is shared with the other types
    #[test]
    fn generates_encrypted_rsa_3072_keypair() {
        assert_key_round_trip(
            KeyType::Rsa3072,
            Some("s3cret-pass"),
            "ssh-rsa ",
            Some(3072),
        );
    }

    #[test]
    #[ignore = "slow: 4096-bit RSA generation"]
    fn generates_rsa_4096_keypair() {
        assert_key_round_trip(KeyType::Rsa4096, None, "ssh-rsa ", Some(4096));
    }

    #[test]
    fn key_type_uses_frontend_names() {
        for (json, key_type) in [
            ("\"ed25519\"", KeyType::Ed25519),
            ("\"ed25519-sk\"", KeyType::Ed25519Sk),
            ("\"ecdsa-sk\"", KeyType::EcdsaSk),
            ("\"rsa-3072\"", KeyType::Rsa3072),
            ("\"rsa-4096\"", KeyType::Rsa4096),
            ("\"ecdsa-p256\"", KeyType::EcdsaP256),
            ("\"ecdsa-p384\"", KeyType::EcdsaP384),
            ("\"ecdsa-p521\"", KeyType::EcdsaP521),
        ] {
            assert_eq!(serde_json::from_str::<KeyType>(json).unwrap(), key_type);
        }
        assert!(serde_json::from_str::<KeyType>("\"dsa\"").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn copy_id_command_keeps_existing_lines_intact() {
        let key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleOnlyNotARealKey alice@example.com";
        // The command goes to the user's login shell: fish (if installed here) must run it as well as sh.
        let shells: Vec<&str> = ["sh", "fish"]
            .into_iter()
            .filter(|shell| {
                std::process::Command::new(shell)
                    .args(["-c", "true"])
                    .status()
                    .is_ok_and(|s| s.success())
            })
            .collect();
        let run = |existing: Option<&str>| {
            let mut results = shells.iter().map(|shell| {
                let home = tempfile::tempdir().unwrap();
                let file = home.path().join(".ssh/authorized_keys");
                if let Some(text) = existing {
                    fs::create_dir_all(file.parent().unwrap()).unwrap();
                    fs::write(&file, text).unwrap();
                }
                for _ in 0..2 {
                    let ok = std::process::Command::new(shell)
                        .arg("-c")
                        .arg(copy_id_command(key))
                        .env("HOME", home.path())
                        .env("LC_ALL", "C.UTF-8")
                        .status()
                        .unwrap()
                        .success();
                    assert!(ok, "{shell}");
                }
                fs::read_to_string(&file).unwrap()
            });
            let first = results.next().unwrap();
            for other in results {
                assert_eq!(other, first);
            }
            first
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
