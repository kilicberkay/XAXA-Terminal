//! SCP fallback over an SSH exec channel (`scp -f` / `scp -t`) for servers without an SFTP subsystem
//! (e.g. OpenWrt, Dropbear, routers/switches, minimal containers).

use std::path::{Path, PathBuf};
use std::time::Duration;

use russh::{Channel, ChannelMsg, client::Msg};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::ssh::SshState;
use crate::types::CmdResult;

const CHUNK_SIZE: usize = 64 * 1024;
const OP_TIMEOUT: Duration = Duration::from_secs(60);

/// POSIX single-quote escaping for a remote path. Rejects control characters and empty paths.
pub(crate) fn shell_quote_path(path: &str) -> CmdResult<String> {
    if path.is_empty() || path.chars().any(|c| c.is_control()) {
        return Err("err.fs.invalidPath".into());
    }
    Ok(format!("'{}'", path.replace('\'', "'\\''")))
}

/// Parses an SCP file header line: `C<octal_mode> <size_bytes> <filename>`.
pub(crate) fn parse_scp_header(line: &str) -> CmdResult<(u32, u64, String)> {
    let rest = line
        .strip_prefix('C')
        .ok_or_else(|| "err.sftp.error".to_string())?;
    let mut parts = rest.splitn(3, ' ');
    let mode_str = parts.next().ok_or("err.sftp.error")?;
    let size_str = parts.next().ok_or("err.sftp.error")?;
    let name = parts.next().ok_or("err.sftp.error")?;
    let mode = u32::from_str_radix(mode_str, 8).map_err(|_| "err.sftp.error")?;
    let size = size_str.parse::<u64>().map_err(|_| "err.sftp.error")?;
    if name.is_empty()
        || name.contains('/')
        || name.contains('\\')
        || name.chars().any(char::is_control)
        || name == "."
        || name == ".."
    {
        return Err("err.fs.invalidPath".into());
    }
    Ok((mode, size, name.to_string()))
}

struct ChanReader {
    ch: Channel<Msg>,
    buf: Vec<u8>,
    pos: usize,
    eof: bool,
}

impl ChanReader {
    fn new(ch: Channel<Msg>) -> Self {
        Self {
            ch,
            buf: Vec::new(),
            pos: 0,
            eof: false,
        }
    }

    async fn fill(&mut self) -> CmdResult<bool> {
        if self.pos < self.buf.len() {
            return Ok(true);
        }
        if self.eof {
            return Ok(false);
        }
        self.buf.clear();
        self.pos = 0;
        loop {
            match tokio::time::timeout(OP_TIMEOUT, self.ch.wait())
                .await
                .map_err(|_| "err.sftp.timeout")?
            {
                Some(ChannelMsg::Data { data }) => {
                    if !data.is_empty() {
                        self.buf.extend_from_slice(&data);
                        return Ok(true);
                    }
                }
                Some(ChannelMsg::Eof | ChannelMsg::Close) | None => {
                    self.eof = true;
                    return Ok(false);
                }
                Some(ChannelMsg::Failure) => {
                    return Err(crate::err!("err.sftp.error", error = "SCP channel failed"));
                }
                Some(_) => {}
            }
        }
    }

    async fn read_byte(&mut self) -> CmdResult<u8> {
        if !self.fill().await? {
            return Err(crate::err!("err.sftp.error", error = "Unexpected EOF"));
        }
        let b = self.buf[self.pos];
        self.pos += 1;
        Ok(b)
    }

    async fn read_line(&mut self) -> CmdResult<String> {
        let mut line = Vec::new();
        loop {
            let b = self.read_byte().await?;
            if b == b'\n' {
                break;
            }
            if line.len() > 8192 {
                return Err(crate::err!("err.sftp.error", error = "SCP header too long"));
            }
            line.push(b);
        }
        Ok(String::from_utf8_lossy(&line).into_owned())
    }

    async fn read_ack(&mut self) -> CmdResult<()> {
        match self.read_byte().await? {
            0 => Ok(()),
            1 | 2 => {
                let msg = self.read_line().await.unwrap_or_default();
                Err(crate::err!("err.sftp.error", error = msg.trim()))
            }
            code => Err(crate::err!(
                "err.sftp.error",
                error = format!("Unexpected SCP response byte: {code}")
            )),
        }
    }

    async fn send_ack(&mut self) -> CmdResult<()> {
        self.ch
            .data(&[0u8][..])
            .await
            .map_err(|e| crate::err!("err.sftp.error", error = e))
    }
}

/// Uploads a single local file to `remote_path` via `scp -t`.
pub async fn upload(
    ssh: &SshState,
    conn_id: &str,
    local_path: &Path,
    remote_path: &str,
) -> CmdResult<()> {
    let meta = tokio::fs::metadata(local_path)
        .await
        .map_err(|e| crate::err!("err.fs.read", error = e))?;
    if meta.is_dir() {
        return Err(crate::err!(
            "err.sftp.error",
            error = "SCP fallback supports single files only"
        ));
    }
    let size = meta.len();
    let filename = remote_path
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .or_else(|| local_path.file_name().and_then(|n| n.to_str()))
        .ok_or("err.fs.invalidPath")?;
    let remote_dir = match remote_path.rfind('/') {
        Some(0) => "/",
        Some(idx) => &remote_path[..idx],
        None => ".",
    };
    let quoted_dir = shell_quote_path(remote_dir)?;

    let handle = ssh.handle(conn_id)?;
    let ch = tokio::time::timeout(OP_TIMEOUT, handle.channel_open_session())
        .await
        .map_err(|_| "err.sftp.timeout")?
        .map_err(|e| crate::err!("err.ssh.channel", error = e))?;
    ch.exec(true, format!("scp -t -- {quoted_dir}"))
        .await
        .map_err(|e| crate::err!("err.sftp.error", error = e))?;

    let mut r = ChanReader::new(ch);
    r.read_ack().await?;

    let header = format!("C0644 {size} {filename}\n");
    r.ch.data(header.as_bytes())
        .await
        .map_err(|e| crate::err!("err.sftp.error", error = e))?;
    r.read_ack().await?;

    let mut file = tokio::fs::File::open(local_path)
        .await
        .map_err(|e| crate::err!("err.fs.read", error = e))?;
    let mut chunk = vec![0u8; CHUNK_SIZE];
    let mut sent: u64 = 0;
    while sent < size {
        let n = file
            .read(&mut chunk)
            .await
            .map_err(|e| crate::err!("err.fs.read", error = e))?;
        if n == 0 {
            break;
        }
        r.ch.data(&chunk[..n])
            .await
            .map_err(|e| crate::err!("err.sftp.error", error = e))?;
        sent += n as u64;
    }
    r.send_ack().await?;
    r.read_ack().await?;
    let _ = r.ch.eof().await;
    let _ = r.ch.close().await;
    Ok(())
}

/// Fixed-length temp name in the target's folder: a long target name cannot push it past NAME_MAX (255 bytes).
fn part_path(local_path: &Path) -> CmdResult<PathBuf> {
    let parent = local_path.parent().ok_or("err.fs.invalidPath")?;
    Ok(parent.join(format!(".xaxa-{}.part", uuid::Uuid::new_v4())))
}

/// Downloads a single remote file at `remote_path` to `local_path` via `scp -f`.
pub async fn download(
    ssh: &SshState,
    conn_id: &str,
    remote_path: &str,
    local_path: &Path,
) -> CmdResult<()> {
    let quoted = shell_quote_path(remote_path)?;
    let handle = ssh.handle(conn_id)?;
    let ch = tokio::time::timeout(OP_TIMEOUT, handle.channel_open_session())
        .await
        .map_err(|_| "err.sftp.timeout")?
        .map_err(|e| crate::err!("err.ssh.channel", error = e))?;
    ch.exec(true, format!("scp -f -- {quoted}"))
        .await
        .map_err(|e| crate::err!("err.sftp.error", error = e))?;

    let mut r = ChanReader::new(ch);
    r.send_ack().await?;

    // Skip optional T<mtime> lines until we reach the C<mode> <size> <name> header.
    let size = loop {
        let first = r.read_byte().await?;
        match first {
            1 | 2 => {
                let msg = r.read_line().await.unwrap_or_default();
                return Err(crate::err!("err.sftp.error", error = msg.trim()));
            }
            b'T' => {
                let _ = r.read_line().await?;
                r.send_ack().await?;
            }
            b'C' => {
                let rest = r.read_line().await?;
                let (_, sz, _) = parse_scp_header(&format!("C{rest}"))?;
                break sz;
            }
            _ => {
                return Err(crate::err!(
                    "err.sftp.error",
                    error = "Unexpected SCP header"
                ));
            }
        }
    };

    r.send_ack().await?;

    let tmp_path = part_path(local_path)?;
    // create_new without an explicit mode: the final file keeps the umask default permissions as before.
    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp_path)
        .await
        .map_err(|e| crate::err!("err.fs.write", error = e))?;

    let write_res: CmdResult<()> = async {
        let mut remaining = size;
        while remaining > 0 {
            if !r.fill().await? {
                return Err(crate::err!(
                    "err.sftp.error",
                    error = "Truncated SCP stream"
                ));
            }
            let avail = r.buf.len() - r.pos;
            let take = (avail as u64).min(remaining) as usize;
            file.write_all(&r.buf[r.pos..r.pos + take])
                .await
                .map_err(|e| crate::err!("err.fs.write", error = e))?;
            r.pos += take;
            remaining -= take as u64;
        }
        file.flush()
            .await
            .map_err(|e| crate::err!("err.fs.write", error = e))?;
        r.read_ack().await?;
        r.send_ack().await?;
        Ok(())
    }
    .await;

    drop(file);
    let _ = r.ch.close().await;
    if let Err(e) = write_res {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err(e);
    }
    tokio::fs::rename(&tmp_path, local_path)
        .await
        .map_err(|e| crate::err!("err.fs.write", error = e))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn random_inputs_scp_header() {
        for bytes in crate::tests::random_inputs(b"C0644 18446744073709551615 a b.txt") {
            let line = String::from_utf8_lossy(&bytes);
            if let Ok((_, _, name)) = parse_scp_header(&line) {
                assert!(line.ends_with(&name));
                assert!(!matches!(name.as_str(), "" | "." | ".."));
                assert!(!name.contains(['/', '\\']));
                assert!(!name.chars().any(char::is_control));
            }
        }
    }

    #[test]
    fn shell_quote_escapes_single_quotes_and_rejects_control_chars() {
        assert_eq!(
            shell_quote_path("/var/www/my file.txt").unwrap(),
            "'/var/www/my file.txt'"
        );
        assert_eq!(
            shell_quote_path("/tmp/it's.conf").unwrap(),
            "'/tmp/it'\\''s.conf'"
        );
        assert!(shell_quote_path("").is_err());
        assert!(shell_quote_path("/tmp/a\nb").is_err());
        assert!(shell_quote_path("/tmp/a\0b").is_err());
    }

    #[test]
    fn part_path_stays_within_name_max() {
        let long = PathBuf::from(format!("/d/{}", "ç".repeat(127)));
        let part = part_path(&long).unwrap();
        assert_eq!(part.parent().unwrap(), Path::new("/d"));
        let file = part.file_name().unwrap().to_str().unwrap();
        assert!(file.len() <= 255, "{}", file.len());
        assert!(file.starts_with(".xaxa-") && file.ends_with(".part"));
    }

    #[test]
    fn parses_valid_and_rejects_unsafe_scp_headers() {
        assert_eq!(
            parse_scp_header("C0644 1024 nginx.conf").unwrap(),
            (0o644, 1024, "nginx.conf".into())
        );
        assert!(parse_scp_header("C0644 10 ../escape").is_err());
        assert!(parse_scp_header("C0644 10 sub/file").is_err());
        assert!(parse_scp_header("C0644 10 sub\\file").is_err());
        assert!(parse_scp_header("C0644 10 bad\0name").is_err());
        assert!(parse_scp_header("C0644 -5 neg").is_err());
        assert!(parse_scp_header("C0644 99999999999999999999999999 huge").is_err());
        assert!(parse_scp_header("D0755 0 dir").is_err());
        // Shell metacharacters stay inert inside single quotes
        assert_eq!(
            shell_quote_path("/tmp/$(rm -rf /);`id`|cat").unwrap(),
            "'/tmp/$(rm -rf /);`id`|cat'"
        );
    }
}
