//! SCP fallback over an SSH exec channel (`scp -f` / `scp -t`) for servers without an SFTP subsystem
//! (e.g. OpenWrt, Dropbear, routers/switches, minimal containers).

use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicU8;
use std::time::Duration;

use russh::client::{self, Msg};
use russh::{Channel, ChannelMsg};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

use crate::sftp::Progress;
use crate::ssh::SshState;
use crate::types::CmdResult;

const CHUNK_SIZE: usize = 64 * 1024;
/// Like SFTP's request timeout: an answer can queue behind 2 MiB of data, which take minutes on a slow link. A dead
/// connection is noticed by the SSH keepalive before this.
const OP_TIMEOUT: Duration = Duration::from_secs(300);

/// POSIX single-quote escaping for a remote path. Rejects control characters and empty paths.
pub(crate) fn shell_quote_path(path: &str) -> CmdResult<String> {
    if path.is_empty() || path.chars().any(|c| c.is_control()) {
        return Err("err.fs.invalidPath".into());
    }
    Ok(format!("'{}'", path.replace('\'', "'\\''")))
}

/// Parses an SCP file header line: `C<octal_mode> <size_bytes> <filename>`.
pub(crate) fn parse_scp_header(line: &str) -> CmdResult<(u32, u64, String)> {
    let bad = || crate::err!("err.scp.error", error = "Invalid SCP header");
    let rest = line.strip_prefix('C').ok_or_else(bad)?;
    let mut parts = rest.splitn(3, ' ');
    let mode_str = parts.next().ok_or_else(bad)?;
    let size_str = parts.next().ok_or_else(bad)?;
    let name = parts.next().ok_or_else(bad)?;
    let mode = u32::from_str_radix(mode_str, 8).map_err(|_| bad())?;
    let size = size_str.parse::<u64>().map_err(|_| bad())?;
    if name.is_empty()
        || name.contains('/')
        || name.chars().any(char::is_control)
        || name == "."
        || name == ".."
    {
        return Err("err.fs.invalidPath".into());
    }
    Ok((mode, size, name.to_string()))
}

/// Permission bits the uploaded file gets: those of the local file. Windows has none, only a pasted image
/// (`fs_write_temp_image`) must stay private there.
fn upload_mode(local: &Path, meta: &std::fs::Metadata) -> u32 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = local;
        meta.permissions().mode() & 0o777
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        let pasted = local.file_name().is_some_and(|n| {
            n.to_string_lossy()
                .starts_with(crate::fs_local::PASTE_PREFIX)
        });
        if pasted { 0o600 } else { 0o644 }
    }
}

/// The header line `C<mode> <size> <name>\n` announcing a file to `scp -t`. A control character in the name (a newline
/// is legal in a Linux file name) would end the line early and desync the protocol, so it is refused.
fn file_header(mode: u32, size: u64, filename: &str) -> CmdResult<String> {
    if filename.is_empty() || filename.chars().any(char::is_control) {
        return Err("err.fs.invalidPath".into());
    }
    Ok(format!("C{mode:04o} {size} {filename}\n"))
}

/// Called with the bytes just moved: waits at the speed limit and reports the progress.
trait Meter {
    async fn moved(&mut self, bytes: usize) -> CmdResult<()>;
}

struct Transfer<'a>(Progress, &'a str);

impl Meter for Transfer<'_> {
    async fn moved(&mut self, bytes: usize) -> CmdResult<()> {
        let Self(prog, current) = self;
        prog.limit().take(bytes, prog.state()).await?;
        prog.add(bytes as u64, current)
    }
}

/// Resolves with the cancel or pause error once the transfer's state flag leaves RUN (polled like run_cancellable).
async fn stopped(state: &AtomicU8) -> String {
    loop {
        if let Err(e) = crate::sftp::check_state(state) {
            return e;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// Most of a command's stderr that an error message shows
const STDERR_MAX: usize = 8192;

/// Keeps the beginning of `data` until `buf` holds `max` bytes: russh may join many packets into one message.
pub(crate) fn append_up_to(buf: &mut Vec<u8>, data: &[u8], max: usize) {
    let room = max.saturating_sub(buf.len());
    buf.extend_from_slice(&data[..data.len().min(room)]);
}

struct ChanReader<'a> {
    ch: Channel<Msg>,
    state: &'a AtomicU8,
    buf: Vec<u8>,
    pos: usize,
    eof: bool,
    /// What the command printed to stderr (the beginning)
    stderr: Vec<u8>,
    exit: Option<u32>,
}

impl<'a> ChanReader<'a> {
    fn new(ch: Channel<Msg>, state: &'a AtomicU8) -> Self {
        Self {
            ch,
            state,
            buf: Vec::new(),
            pos: 0,
            eof: false,
            stderr: Vec::new(),
            exit: None,
        }
    }

    /// A plain russh `Channel` sends nothing when dropped: without EOF/Close the server keeps the session (and the
    /// remote scp) open, and OpenSSH's MaxSessions then refuses new channels on the connection.
    async fn close(self) {
        let _ = tokio::time::timeout(Duration::from_secs(5), async {
            let _ = self.ch.eof().await;
            let _ = self.ch.close().await;
        })
        .await;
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
            let msg = tokio::select! {
                biased;
                e = stopped(self.state) => return Err(e),
                msg = tokio::time::timeout(OP_TIMEOUT, self.ch.wait()) => msg.map_err(|_| "err.sftp.timeout")?,
            };
            match msg {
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
                    return Err(crate::err!("err.scp.error", error = "SCP channel failed"));
                }
                Some(ChannelMsg::ExtendedData { data, .. }) => {
                    append_up_to(&mut self.stderr, &data, STDERR_MAX);
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => self.exit = Some(exit_status),
                Some(_) => {}
            }
        }
    }

    /// Ends the input and waits for the command, which may still copy the file into place: no timeout.
    async fn finish(&mut self) -> CmdResult<()> {
        let _ = self.ch.eof().await;
        while self.exit.is_none() {
            let msg = tokio::select! {
                biased;
                e = stopped(self.state) => return Err(e),
                msg = self.ch.wait() => msg,
            };
            match msg {
                Some(ChannelMsg::ExtendedData { data, .. }) => {
                    append_up_to(&mut self.stderr, &data, STDERR_MAX);
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => self.exit = Some(exit_status),
                Some(ChannelMsg::Close) | None => break,
                Some(_) => {}
            }
        }
        match self.exit {
            Some(0) => Ok(()),
            _ => Err(self.ended()),
        }
    }

    /// The command ended too early or failed: what it said about it.
    fn ended(&self) -> String {
        let said = String::from_utf8_lossy(&self.stderr);
        let error = match said.trim() {
            "" => "Unexpected EOF",
            said => said,
        };
        crate::err!("err.scp.error", error = error)
    }

    async fn read_byte(&mut self) -> CmdResult<u8> {
        if !self.fill().await? {
            return Err(self.ended());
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
                return Err(crate::err!("err.scp.error", error = "SCP header too long"));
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
                Err(crate::err!("err.scp.error", error = msg.trim()))
            }
            code => Err(crate::err!(
                "err.scp.error",
                error = format!("Unexpected SCP response byte: {code}")
            )),
        }
    }

    /// Sends `bytes`; a cancel or pause stops it even while the remote window is full.
    async fn send(&mut self, bytes: &[u8]) -> CmdResult<()> {
        tokio::select! {
            biased;
            e = stopped(self.state) => Err(e),
            r = tokio::time::timeout(OP_TIMEOUT, self.ch.data(bytes)) => r
                .map_err(|_| "err.sftp.timeout")?
                .map_err(|e| crate::err!("err.scp.error", error = e)),
        }
    }

    async fn send_ack(&mut self) -> CmdResult<()> {
        self.send(&[0u8]).await
    }
}

/// Opens a session channel running `command`; the channel is closed again if the exec request fails.
async fn open_exec<H: client::Handler>(
    handle: &client::Handle<H>,
    command: String,
) -> CmdResult<Channel<Msg>> {
    let ch = tokio::time::timeout(OP_TIMEOUT, handle.channel_open_session())
        .await
        .map_err(|_| "err.sftp.timeout")?
        .map_err(|e| crate::err!("err.ssh.channel", error = e))?;
    if let Err(e) = ch.exec(true, command).await {
        let _ = ch.close().await;
        return Err(crate::err!("err.scp.error", error = e));
    }
    Ok(ch)
}

/// Receives the file as `part` and puts it in place once it is complete: `scp -t` writes over an existing target from
/// the first byte, so a cancel or a lost connection would leave it cut off. The content of an existing target is replaced,
/// not the file, so its owner, mode and links stay; if that fails (disk full) the part is kept, being the only whole copy.
/// Run by `sh` whatever the login shell is.
fn upload_command(part: &str, target: &str) -> CmdResult<String> {
    let (part, target) = (shell_quote_path(part)?, shell_quote_path(target)?);
    shell_quote_path(&format!(
        "scp -t -- {part} || {{ rm -f -- {part}; exit 1; }}; \
         if [ -f {target} ] && [ -w {target} ]; then \
         cat < {part} > {target} && rm -f -- {part} || {{ echo complete copy: {part} >&2; exit 1; }}; \
         elif [ -e {target} ]; then echo {target}: Permission denied >&2; rm -f -- {part}; exit 1; \
         else mv -f -- {part} {target} || {{ rm -f -- {part}; exit 1; }}; fi"
    ))
    .map(|script| format!("sh -c {script}"))
}

/// Plain `scp -t` into the target's folder, for accounts that may run nothing but `scp`. It writes over the target.
fn direct_command(target: &str) -> CmdResult<String> {
    let dir = match target.rfind('/') {
        Some(0) => "/",
        Some(i) => &target[..i],
        None => ".",
    };
    Ok(format!("scp -t -- {}", shell_quote_path(dir)?))
}

/// Starts `script`, or once `direct` if the server refuses `script` or ends it before scp's first answer (0, or 1 and 2
/// with a message), so before any data is sent. Also returns whether it is the script that runs.
async fn start_upload<'a, H: client::Handler>(
    handle: &client::Handle<H>,
    state: &'a AtomicU8,
    script: String,
    direct: String,
) -> CmdResult<(ChanReader<'a>, bool)> {
    let mut r = ChanReader::new(open_exec(handle, script).await?, state);
    let refused = match r.fill().await {
        Ok(true) => !matches!(r.buf[r.pos], 0..=2),
        Ok(false) => true,
        Err(e) if e.starts_with("err.scp.error|") => true,
        // Cancel, pause or timeout
        Err(e) => {
            r.close().await;
            return Err(e);
        }
    };
    if !refused {
        return Ok((r, true));
    }
    r.close().await;
    Ok((
        ChanReader::new(open_exec(handle, direct).await?, state),
        false,
    ))
}

/// Uploads a single local file to `remote_path` via `scp -t`.
pub async fn upload(
    ssh: &SshState,
    conn_id: &str,
    local_path: &Path,
    remote_path: &str,
    prog: &mut Progress,
) -> CmdResult<()> {
    let meta = tokio::fs::metadata(local_path)
        .await
        .map_err(|e| crate::err!("err.fs.read", error = e))?;
    if meta.is_dir() {
        return Err(crate::err!(
            "err.scp.error",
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
    let header = file_header(upload_mode(local_path, &meta), size, filename)?;
    let target = match remote_path.strip_suffix('/') {
        Some(_) => format!("{remote_path}{filename}"),
        None => remote_path.to_string(),
    };
    let part = crate::sftp::sibling(&target, ".xaxa-", &format!("{}.part", uuid::Uuid::new_v4()));
    let script = upload_command(&part, &target)?;
    let direct = direct_command(&target)?;
    let mut file = tokio::fs::File::open(local_path)
        .await
        .map_err(|e| crate::err!("err.fs.read", error = e))?;

    prog.total = size;
    let handle = ssh.handle(conn_id)?;
    let started = start_upload(&handle, prog.state(), script, direct).await?;
    let current = local_path.to_string_lossy();
    let meter = Transfer(prog.clone(), &current);
    send_file(started, &header, &mut file, size, meter).await?;
    prog.emit(&current);
    Ok(())
}

/// Sends exactly the `size` bytes the header announced: a file that grew meanwhile is cut at `size` (extra bytes
/// would be read as protocol), one that shrank is an error instead of a stalled transfer.
async fn send_file(
    (mut r, script): (ChanReader<'_>, bool),
    header: &str,
    file: &mut (impl AsyncRead + Unpin),
    size: u64,
    mut meter: impl Meter,
) -> CmdResult<()> {
    let result = async {
        r.read_ack().await?;
        r.send(header.as_bytes()).await?;
        r.read_ack().await?;
        let mut chunk = vec![0u8; CHUNK_SIZE];
        let mut sent: u64 = 0;
        while sent < size {
            let want = (size - sent).min(CHUNK_SIZE as u64) as usize;
            let n = file
                .read(&mut chunk[..want])
                .await
                .map_err(|e| crate::err!("err.fs.read", error = e))?;
            if n == 0 {
                return Err(crate::err!(
                    "err.scp.error",
                    error = "The local file got shorter during the upload"
                ));
            }
            r.send(&chunk[..n]).await?;
            sent += n as u64;
            meter.moved(n).await?;
        }
        r.send_ack().await?;
        r.read_ack().await?;
        // Plain scp has the file in place with its last answer; some devices send no exit status after it.
        if script { r.finish().await } else { Ok(()) }
    }
    .await;
    r.close().await;
    result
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
    prog: &mut Progress,
) -> CmdResult<()> {
    let quoted = shell_quote_path(remote_path)?;
    let tmp_path = part_path(local_path)?;
    let ch = open_exec(&*ssh.handle(conn_id)?, format!("scp -f -- {quoted}")).await?;
    let mut _wide = None;
    let meter = |size| {
        if size > crate::sftp::FOLDER_SMALL_MAX {
            _wide = ssh.wide_window(conn_id);
        }
        let mut prog = prog.clone();
        prog.total = size;
        Transfer(prog, remote_path)
    };
    prog.total = receive_file(ch, prog.state(), local_path, &tmp_path, meter).await?;
    prog.emit(remote_path);
    Ok(())
}

/// Receives one file into `tmp_path` (created once the header arrived) and renames it over `local_path`; on any
/// error the part file is removed. The channel is closed on every exit path. `started` gets the announced size,
/// which is also returned.
async fn receive_file<M: Meter>(
    ch: Channel<Msg>,
    state: &AtomicU8,
    local_path: &Path,
    tmp_path: &Path,
    started: impl FnOnce(u64) -> M,
) -> CmdResult<u64> {
    let mut r = ChanReader::new(ch, state);
    let result = async {
        r.send_ack().await?;

        // Skip optional T<mtime> lines until we reach the C<mode> <size> <name> header.
        let size = loop {
            let first = r.read_byte().await?;
            match first {
                1 | 2 => {
                    let msg = r.read_line().await.unwrap_or_default();
                    return Err(crate::err!("err.scp.error", error = msg.trim()));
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
                        "err.scp.error",
                        error = "Unexpected SCP header"
                    ));
                }
            }
        };

        r.send_ack().await?;

        crate::drag_out::writing(local_path, tmp_path);
        // create_new without an explicit mode: the final file keeps the umask default permissions as before.
        let mut file = tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(tmp_path)
            .await
            .map_err(|e| crate::err!("err.fs.write", error = e))?;

        let mut meter = started(size);
        let mut remaining = size;
        while remaining > 0 {
            if !r.fill().await? {
                return Err(crate::err!("err.scp.error", error = "Truncated SCP stream"));
            }
            let avail = r.buf.len() - r.pos;
            let take = (avail as u64).min(remaining) as usize;
            file.write_all(&r.buf[r.pos..r.pos + take])
                .await
                .map_err(|e| crate::err!("err.fs.write", error = e))?;
            r.pos += take;
            remaining -= take as u64;
            meter.moved(take).await?;
        }
        // Also flushes: the finished file must not be empty after a power loss.
        file.sync_all()
            .await
            .map_err(|e| crate::err!("err.fs.write", error = e))?;
        r.read_ack().await?;
        r.send_ack().await?;
        Ok(size)
    }
    .await;
    r.close().await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(tmp_path).await;
        return result;
    }
    tokio::fs::rename(tmp_path, local_path)
        .await
        .map_err(|e| crate::err!("err.fs.write", error = e))?;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh::ChannelId;
    use russh::keys::PublicKeyOrCertificate;
    use russh::keys::ssh_key::{PrivateKey, private::Ed25519Keypair};
    use russh::server::{self, Auth, ChannelOpenHandle, Session};
    use std::sync::atomic::Ordering;
    use std::sync::{Arc, Mutex};

    impl Meter for &mut u64 {
        async fn moved(&mut self, bytes: usize) -> CmdResult<()> {
            **self += bytes as u64;
            Ok(())
        }
    }

    #[test]
    fn append_stops_at_the_limit_inside_a_message() {
        let mut buf = b"ab".to_vec();
        append_up_to(&mut buf, b"cdef", 4);
        assert_eq!(buf, b"abcd");
        append_up_to(&mut buf, b"g", 4);
        assert_eq!(buf, b"abcd");
    }

    const RUN: u8 = 0;
    const CANCEL: u8 = 1;

    /// What the fake remote scp saw: every data byte and whether the channel was closed.
    #[derive(Default)]
    struct Seen {
        commands: Vec<String>,
        data: Vec<u8>,
        closed: bool,
    }

    /// What the fake server does with `sh -c ...`; plain `scp` always works.
    #[derive(Clone, Copy, PartialEq)]
    enum Sh {
        Works,
        /// The exec request itself is refused
        Rejected,
        /// Ends at once with this on stdout
        Ends(&'static [u8]),
        /// Takes the file, then fails to put it in place
        FailsAfterData,
    }

    /// Fake remote `scp`: answers the exec with `greeting` and each data packet with an ack (0).
    #[derive(Clone)]
    struct FakeScp {
        greeting: Vec<u8>,
        sh: Sh,
        seen: Arc<Mutex<Seen>>,
    }

    impl server::Handler for FakeScp {
        type Error = russh::Error;

        async fn auth_password(&mut self, _: &str, _: &str) -> Result<Auth, Self::Error> {
            Ok(Auth::Accept)
        }

        async fn channel_open_session(
            &mut self,
            _: Channel<server::Msg>,
            reply: ChannelOpenHandle,
            _: &mut Session,
        ) -> Result<(), Self::Error> {
            reply.accept().await;
            Ok(())
        }

        async fn exec_request(
            &mut self,
            channel: ChannelId,
            command: &[u8],
            session: &mut Session,
        ) -> Result<(), Self::Error> {
            let command = String::from_utf8_lossy(command).into_owned();
            let sh = command.starts_with("sh ");
            self.seen.lock().unwrap().commands.push(command);
            match self.sh {
                Sh::Rejected if sh => session.channel_failure(channel),
                Sh::Ends(said) if sh => {
                    session.channel_success(channel)?;
                    session.data(channel, said.to_vec())?;
                    session.exit_status_request(channel, 1)?;
                    session.eof(channel)?;
                    session.close(channel)
                }
                _ => {
                    session.channel_success(channel)?;
                    session.data(channel, self.greeting.clone())
                }
            }
        }

        async fn data(
            &mut self,
            channel: ChannelId,
            data: &[u8],
            session: &mut Session,
        ) -> Result<(), Self::Error> {
            self.seen.lock().unwrap().data.extend_from_slice(data);
            session.data(channel, vec![0u8])
        }

        async fn channel_eof(
            &mut self,
            channel: ChannelId,
            session: &mut Session,
        ) -> Result<(), Self::Error> {
            if self.sh == Sh::FailsAfterData {
                session.extended_data(channel, 1, b"a.txt: Permission denied\n".to_vec())?;
                return session.exit_status_request(channel, 1);
            }
            session.exit_status_request(channel, 0)
        }

        async fn channel_close(
            &mut self,
            _: ChannelId,
            _: &mut Session,
        ) -> Result<(), Self::Error> {
            self.seen.lock().unwrap().closed = true;
            Ok(())
        }
    }

    struct TrustAll;

    impl client::Handler for TrustAll {
        type Error = russh::Error;

        async fn check_server_key(
            &mut self,
            _: &PublicKeyOrCertificate,
        ) -> Result<bool, Self::Error> {
            Ok(true)
        }
    }

    /// An exec channel to an in-process SSH server running FakeScp.
    async fn fake_channel(
        greeting: &[u8],
    ) -> (client::Handle<TrustAll>, Channel<Msg>, Arc<Mutex<Seen>>) {
        let (handle, seen) = fake_server(greeting, Sh::Works).await;
        let ch = handle.channel_open_session().await.unwrap();
        ch.exec(true, "scp -t -- '/srv'").await.unwrap();
        (handle, ch, seen)
    }

    async fn fake_server(greeting: &[u8], sh: Sh) -> (client::Handle<TrustAll>, Arc<Mutex<Seen>>) {
        let seen = Arc::new(Mutex::new(Seen::default()));
        let handler = FakeScp {
            greeting: greeting.to_vec(),
            sh,
            seen: seen.clone(),
        };
        let mut config = server::Config::default();
        config.keys = vec![PrivateKey::from(Ed25519Keypair::from_seed(&[7; 32]))];
        let config = Arc::new(config);
        let (a, b) = tokio::io::duplex(1 << 20);
        tokio::spawn(async move {
            if let Ok(session) = server::run_stream(config, a, handler).await {
                let _ = session.await;
            }
        });
        let mut handle = client::connect_stream(Arc::new(client::Config::default()), b, TrustAll)
            .await
            .unwrap();
        assert!(
            handle
                .authenticate_password("deploy", "x")
                .await
                .unwrap()
                .success()
        );
        (handle, seen)
    }

    async fn wait_closed(seen: &Mutex<Seen>) {
        for _ in 0..100 {
            if seen.lock().unwrap().closed {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("the channel was never closed");
    }

    /// Exactly the announced size goes out: extra bytes of a file that grew are not sent, a file that shrank fails.
    #[tokio::test]
    async fn upload_sends_exactly_the_announced_size() {
        let state = AtomicU8::new(RUN);
        let (_handle, ch, seen) = fake_channel(&[0]).await;
        let mut grown: &[u8] = b"0123456789-extra";
        let mut moved = 0;
        send_file(
            (ChanReader::new(ch, &state), true),
            "C0644 10 a.txt\n",
            &mut grown,
            10,
            &mut moved,
        )
        .await
        .unwrap();
        assert_eq!(moved, 10);
        wait_closed(&seen).await;
        assert_eq!(seen.lock().unwrap().data, b"C0644 10 a.txt\n0123456789\0");

        let (_handle, ch, seen) = fake_channel(&[0]).await;
        let mut shrunk: &[u8] = b"01234";
        let e = send_file(
            (ChanReader::new(ch, &state), true),
            "C0644 10 a.txt\n",
            &mut shrunk,
            10,
            &mut 0,
        )
        .await
        .unwrap_err();
        assert!(e.starts_with("err.scp.error"), "{e}");
        wait_closed(&seen).await;
    }

    /// Plain scp is tried once, and only when the script ended before scp's first answer.
    #[tokio::test]
    async fn upload_falls_back_to_plain_scp_only_before_any_data() {
        const FILE: &[u8] = b"C0644 10 a.txt\n0123456789\0";
        let upload = async |greeting: &[u8], sh, state: u8| {
            let state = AtomicU8::new(state);
            let (handle, seen) = fake_server(greeting, sh).await;
            let script = upload_command("/srv/.xaxa-1.part", "/srv/a.txt").unwrap();
            let direct = direct_command("/srv/a.txt").unwrap();
            let mut file: &[u8] = b"0123456789";
            let result = match start_upload(&handle, &state, script, direct).await {
                Ok(started) => send_file(started, "C0644 10 a.txt\n", &mut file, 10, &mut 0).await,
                Err(e) => Err(e),
            };
            wait_closed(&seen).await;
            let seen = std::mem::take(&mut *seen.lock().unwrap());
            (result, seen.commands, seen.data)
        };

        let (result, commands, data) = upload(&[0], Sh::Works, RUN).await;
        assert_eq!((result, commands.len(), &data[..]), (Ok(()), 1, FILE));

        for sh in [
            Sh::Rejected,
            Sh::Ends(b""),
            Sh::Ends(b"This account is restricted\n"),
        ] {
            let (result, commands, data) = upload(&[0], sh, RUN).await;
            assert_eq!((result, &data[..]), (Ok(()), FILE));
            assert_eq!(commands.len(), 2);
            assert_eq!(commands[1], "scp -t -- '/srv'");
        }

        let (result, commands, data) = upload(&[0], Sh::FailsAfterData, RUN).await;
        assert!(result.unwrap_err().contains("Permission denied"));
        assert_eq!((commands.len(), &data[..]), (1, FILE));

        // scp itself said why it cannot start
        let (result, commands, data) = upload(b"\x01scp: no space\n", Sh::Works, RUN).await;
        assert!(result.unwrap_err().contains("no space"));
        assert_eq!((commands.len(), data.len()), (1, 0));

        let (result, commands, _) = upload(&[0], Sh::Rejected, CANCEL).await;
        assert_eq!(result.unwrap_err(), "err.sftp.cancelled");
        assert_eq!(commands.len(), 1);
    }

    #[test]
    fn direct_command_names_the_folder() {
        for (target, dir) in [
            ("/a.txt", "/"),
            ("/srv/it/a.txt", "/srv/it"),
            ("a.txt", "."),
        ] {
            assert_eq!(
                direct_command(target).unwrap(),
                format!("scp -t -- '{dir}'")
            );
        }
    }

    /// A cancel stops the upload before the next chunk, and the channel is closed on that exit path too.
    #[tokio::test]
    async fn cancelled_upload_stops_and_closes_the_channel() {
        let state = AtomicU8::new(RUN);
        let (_handle, ch, seen) = fake_channel(&[0]).await;
        state.store(CANCEL, Ordering::Relaxed);
        let mut file: &[u8] = b"0123456789";
        let e = send_file(
            (ChanReader::new(ch, &state), true),
            "C0644 10 a.txt\n",
            &mut file,
            10,
            &mut 0,
        )
        .await
        .unwrap_err();
        assert_eq!(e, "err.sftp.cancelled");
        wait_closed(&seen).await;
        assert!(!seen.lock().unwrap().data.ends_with(b"0123456789"));
    }

    /// A remote error (missing file) still closes the channel and leaves no part file.
    #[tokio::test]
    async fn failed_download_closes_the_channel() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("a.txt");
        let tmp = part_path(&target).unwrap();
        let state = AtomicU8::new(RUN);
        let (_handle, ch, seen) = fake_channel(b"\x01scp: /srv/a.txt: No such file\n").await;
        let mut moved = 0;
        let e = receive_file(ch, &state, &target, &tmp, |_| &mut moved)
            .await
            .unwrap_err();
        assert!(e.contains("No such file"), "{e}");
        wait_closed(&seen).await;
        assert!(!tmp.exists());
    }

    /// Only a complete file reaches the target, whose mode and links stay; nothing else is left in the folder.
    #[cfg(unix)]
    #[test]
    fn an_upload_replaces_the_target_only_when_it_is_complete() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let bin = d.path().join("bin");
        let dir = d.path().join("it's");
        std::fs::create_dir(&bin).unwrap();
        std::fs::create_dir(&dir).unwrap();
        // Stands in for `scp -t -- <part>`: stores what it reads, fails when that ends in "cut"
        std::fs::write(
            bin.join("scp"),
            "#!/bin/sh\ncat > \"$3\"\n! grep -q 'cut$' \"$3\"\n",
        )
        .unwrap();
        std::fs::set_permissions(bin.join("scp"), PermissionsExt::from_mode(0o755)).unwrap();
        let run = |target: &str, input: &str| {
            use std::io::Write;
            let path = |name: &str| dir.join(name).to_str().unwrap().to_owned();
            let command = upload_command(&path(".xaxa-1.part"), &path(target)).unwrap();
            let mut child = std::process::Command::new("sh")
                .args(["-c", &command])
                .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
                .stdin(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap();
            let mut stdin = child.stdin.take().unwrap();
            stdin.write_all(input.as_bytes()).unwrap();
            drop(stdin);
            child.wait().unwrap().success()
        };
        let read = |name: &str| std::fs::read_to_string(dir.join(name)).unwrap();
        let names = || std::fs::read_dir(&dir).unwrap().count();

        assert!(run("a.sh", "one"));
        assert_eq!((read("a.sh").as_str(), names()), ("one", 1));
        std::fs::set_permissions(dir.join("a.sh"), PermissionsExt::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink("a.sh", dir.join("link")).unwrap();
        assert!(!run("a.sh", "tw-cut"));
        assert_eq!((read("a.sh").as_str(), names()), ("one", 2));
        assert!(run("link", "two"));
        assert_eq!((read("a.sh").as_str(), names()), ("two", 2));
        assert!(dir.join("link").is_symlink());
        let mode = std::fs::metadata(dir.join("a.sh")).unwrap().permissions();
        assert_eq!(mode.mode() & 0o777, 0o755);
        std::fs::create_dir(dir.join("sub")).unwrap();
        assert!(!run("sub", "three"));
        assert_eq!(names(), 3);
    }

    #[cfg(unix)]
    #[test]
    fn upload_keeps_the_local_mode() {
        use std::os::unix::fs::PermissionsExt;
        let f = tempfile::NamedTempFile::new().unwrap();
        for mode in [0o600, 0o755] {
            let perms = std::fs::Permissions::from_mode(mode);
            std::fs::set_permissions(f.path(), perms).unwrap();
            let meta = std::fs::metadata(f.path()).unwrap();
            assert_eq!(upload_mode(f.path(), &meta), mode);
        }
    }

    #[test]
    fn file_header_rejects_control_characters() {
        assert_eq!(
            file_header(0o600, 3, "a b.txt").unwrap(),
            "C0600 3 a b.txt\n"
        );
        assert!(file_header(0o600, 3, "evil\nC0644 1 x").is_err());
        assert!(file_header(0o600, 3, "tab\there").is_err());
        assert!(file_header(0o600, 3, "").is_err());
    }

    #[test]
    fn random_inputs_scp_header() {
        for bytes in crate::tests::random_inputs(b"C0644 18446744073709551615 a b.txt") {
            let line = String::from_utf8_lossy(&bytes);
            if let Ok((_, _, name)) = parse_scp_header(&line) {
                assert!(line.ends_with(&name));
                assert!(!matches!(name.as_str(), "" | "." | ".."));
                assert!(!name.contains('/'));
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
        // A legal Linux name; the file is saved under the name the user asked for, never under this one
        assert_eq!(
            parse_scp_header("C0644 10 sub\\file"),
            Ok((0o644, 10, "sub\\file".into()))
        );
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
