//! Süreç içi test SSH sunucusu (russh server + russh-sftp server): parola, açık anahtar,
//! keyboard-interactive (parola + doğrulama kodu turları), publickey→kod kısmi başarı, sahte kabuk,
//! gerçek dosya sistemi üzerinde SFTP ve direct-tcpip (yerel/SOCKS yönlendirme, ProxyJump).
use std::borrow::Cow;
use std::collections::HashMap;
use std::fs;
use std::net::SocketAddr;
use std::os::unix::fs::{FileExt, PermissionsExt};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use russh::keys::{Algorithm, PrivateKey, PublicKey};
use russh::server::{self, Auth, ChannelOpenHandle, Msg, Response, Session, VerifiedPublicKey};
use russh::{Channel, ChannelId, ChannelMsg, ChannelOpenFailure, Disconnect, MethodKind, MethodSet};
use russh_sftp::protocol::{
    Attrs, Data, File, FileAttributes, Handle, Name, OpenFlags, SftpHandle, SftpString, Status, StatusCode, Version,
};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;

pub const OTP: &str = "123456";
pub const PASSWORD_PROMPT: &str = "Password: ";
pub const CODE_PROMPT: &str = "Verification code: ";

#[derive(Clone, Default)]
pub struct Opts {
    pub user: String,
    pub password: String,
    pub user_key: Option<PublicKey>,
    /// Parola yöntemi kapalı; keyboard-interactive iki tur: parola, ardından doğrulama kodu.
    pub otp: bool,
    /// Anahtar kabul edilince ek olarak keyboard-interactive ile kod istenir (kısmi başarı).
    pub key_then_otp: bool,
}

pub struct TestServer {
    pub addr: SocketAddr,
    pub host_key: PublicKey,
    pub root: PathBuf,
    sessions: Arc<Mutex<Vec<server::Handle>>>,
    task: JoinHandle<()>,
}

impl TestServer {
    pub async fn start(opts: Opts) -> TestServer {
        let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
        let host_key = key.public_key().clone();
        let root = std::env::temp_dir().join(format!("xaxa-e2e-sftp-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&root).unwrap();
        let mut methods = MethodSet::empty();
        for m in [MethodKind::Password, MethodKind::PublicKey, MethodKind::KeyboardInteractive] {
            methods.push(m);
        }
        let config = Arc::new(server::Config {
            keys: vec![key],
            methods,
            auth_rejection_time: std::time::Duration::ZERO,
            auth_rejection_time_initial: Some(std::time::Duration::ZERO),
            ..Default::default()
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let sessions = Arc::new(Mutex::new(Vec::new()));
        let task = {
            let (sessions, root) = (sessions.clone(), root.clone());
            tokio::spawn(async move {
                while let Ok((tcp, _)) = listener.accept().await {
                    let handler = Conn {
                        opts: opts.clone(),
                        root: root.clone(),
                        channels: HashMap::new(),
                        ki_step: 0,
                        key_ok: false,
                    };
                    if let Ok(s) = server::run_stream(config.clone(), tcp, handler).await {
                        sessions.lock().unwrap().push(s.handle());
                        tokio::spawn(s);
                    }
                }
            })
        };
        TestServer {
            addr,
            host_key,
            root,
            sessions,
            task,
        }
    }

    /// Sunucu tarafı tüm oturumları kapatır (istemcide `ssh-closed` beklenir).
    pub async fn kick(&self) {
        let handles: Vec<_> = self.sessions.lock().unwrap().drain(..).collect();
        for h in handles {
            let _ = h
                .disconnect(Disconnect::ByApplication, "test sunucusu kapandı".into(), "en".into())
                .await;
        }
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.task.abort();
        let _ = fs::remove_dir_all(&self.root);
    }
}

struct Conn {
    opts: Opts,
    root: PathBuf,
    channels: HashMap<ChannelId, Channel<Msg>>,
    /// 0: başlamadı, 1: parola soruldu, 2: kod soruldu
    ki_step: u8,
    key_ok: bool,
}

fn partial(prompt: &'static str) -> Auth {
    Auth::Partial {
        name: "XAXA 2FA".into(),
        instructions: "Kimlik doğrulama uygulamanızdaki kodu girin.".into(),
        prompts: Cow::Owned(vec![(prompt.into(), false)]),
    }
}

impl server::Handler for Conn {
    type Error = russh::Error;

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        let ok = !self.opts.otp && user == self.opts.user && password == self.opts.password;
        Ok(if ok { Auth::Accept } else { Auth::reject() })
    }

    async fn auth_publickey(&mut self, user: &str, key: VerifiedPublicKey<'_>) -> Result<Auth, Self::Error> {
        let ok = user == self.opts.user
            && self.opts.user_key.as_ref().is_some_and(|k| k.key_data() == key.public_key.key_data());
        if !ok {
            return Ok(Auth::reject());
        }
        if !self.opts.key_then_otp {
            return Ok(Auth::Accept);
        }
        self.key_ok = true;
        let mut rest = MethodSet::empty();
        rest.push(MethodKind::KeyboardInteractive);
        Ok(Auth::Reject {
            proceed_with_methods: Some(rest),
            partial_success: true,
        })
    }

    async fn auth_keyboard_interactive<'a>(
        &'a mut self,
        user: &str,
        _submethods: &str,
        response: Option<Response<'a>>,
    ) -> Result<Auth, Self::Error> {
        if user != self.opts.user {
            return Ok(Auth::reject());
        }
        let answer = response.and_then(|mut r| r.next()).map(|b| b.to_vec());
        let (step, auth) = match (self.ki_step, answer) {
            (0, None) if self.key_ok => (2, partial(CODE_PROMPT)),
            (0, None) if self.opts.otp => (1, partial(PASSWORD_PROMPT)),
            (1, Some(a)) if a == self.opts.password.as_bytes() => (2, partial(CODE_PROMPT)),
            (2, Some(a)) if a == OTP.as_bytes() => (0, Auth::Accept),
            _ => (0, Auth::reject()),
        };
        self.ki_step = step;
        Ok(auth)
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.channels.insert(channel.id(), channel);
        reply.accept().await;
        Ok(())
    }

    async fn pty_request(
        &mut self,
        channel: ChannelId,
        _term: &str,
        _cols: u32,
        _rows: u32,
        _pw: u32,
        _ph: u32,
        _modes: &[(russh::Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel)
    }

    async fn shell_request(&mut self, channel: ChannelId, session: &mut Session) -> Result<(), Self::Error> {
        let Some(ch) = self.channels.remove(&channel) else {
            return session.channel_failure(channel);
        };
        session.channel_success(channel)?;
        tokio::spawn(fake_shell(ch));
        Ok(())
    }

    async fn subsystem_request(
        &mut self,
        channel: ChannelId,
        name: &str,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        match self.channels.remove(&channel) {
            Some(ch) if name == "sftp" => {
                session.channel_success(channel)?;
                let fs = SftpFs {
                    root: self.root.clone(),
                    ..Default::default()
                };
                russh_sftp::server::run(ch.into_stream(), fs).await;
                Ok(())
            }
            _ => session.channel_failure(channel),
        }
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<Msg>,
        host: &str,
        port: u32,
        _orig_addr: &str,
        _orig_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        let Ok(port) = u16::try_from(port) else {
            reply.reject(ChannelOpenFailure::ConnectFailed).await;
            return Ok(());
        };
        match TcpStream::connect((host, port)).await {
            Ok(mut tcp) => {
                reply.accept().await;
                tokio::spawn(async move {
                    let mut stream = channel.into_stream();
                    let _ = tokio::io::copy_bidirectional(&mut stream, &mut tcp).await;
                });
            }
            Err(_) => reply.reject(ChannelOpenFailure::ConnectFailed).await,
        }
        Ok(())
    }
}

/// Girdiyi yansıtır; `echo X` satırına X, `exit N` satırına N çıkış koduyla kapanır.
async fn fake_shell(mut ch: Channel<Msg>) {
    let _ = ch.data_bytes(&b"xaxa-test$ "[..]).await;
    let mut line = Vec::new();
    while let Some(msg) = ch.wait().await {
        let ChannelMsg::Data { data } = msg else { continue };
        let _ = ch.data_bytes(data.to_vec()).await;
        line.extend_from_slice(&data);
        while let Some(pos) = line.iter().position(|b| *b == b'\n' || *b == b'\r') {
            let text: Vec<u8> = line.drain(..=pos).collect();
            let text = String::from_utf8_lossy(&text);
            let text = text.trim();
            if let Some(rest) = text.strip_prefix("echo ") {
                let _ = ch.data_bytes(format!("\r\n{rest}\r\n").into_bytes()).await;
            } else if let Some(code) = text.strip_prefix("exit") {
                let _ = ch.exit_status(code.trim().parse().unwrap_or(0)).await;
                let _ = ch.eof().await;
                let _ = ch.close().await;
                return;
            }
        }
    }
}

/// Gerçek dosya sistemi üzerinde SFTP; göreli yollar `root` altına çözülür (test amaçlı, kök hapsi yok).
#[derive(Default)]
struct SftpFs {
    root: PathBuf,
    files: HashMap<String, fs::File>,
    dirs: HashMap<String, Option<Vec<File>>>,
    next: u64,
}

fn io(e: std::io::Error) -> StatusCode {
    match e.kind() {
        std::io::ErrorKind::NotFound => StatusCode::NoSuchFile,
        std::io::ErrorKind::PermissionDenied => StatusCode::PermissionDenied,
        _ => StatusCode::Failure,
    }
}

fn ok(id: u32) -> Status {
    Status {
        id,
        status_code: StatusCode::Ok,
        error_message: "Ok".into(),
        language_tag: "en-US".into(),
    }
}

fn key(h: &SftpHandle) -> String {
    String::from_utf8_lossy(h.as_bytes()).into_owned()
}

impl SftpFs {
    fn path(&self, p: &SftpString) -> PathBuf {
        self.root.join(p)
    }

    fn handle(&mut self) -> String {
        self.next += 1;
        self.next.to_string()
    }
}

impl russh_sftp::server::Handler for SftpFs {
    type Error = StatusCode;

    fn unimplemented(&self) -> Self::Error {
        StatusCode::OpUnsupported
    }

    async fn init(&mut self, _version: u32, _ext: HashMap<String, String>) -> Result<Version, Self::Error> {
        Ok(Version::new())
    }

    async fn realpath(&mut self, id: u32, path: SftpString) -> Result<Name, Self::Error> {
        let p = fs::canonicalize(self.path(&path)).map_err(io)?;
        Ok(Name {
            id,
            files: vec![File::dummy(p.to_string_lossy().into_owned())],
        })
    }

    async fn open(
        &mut self,
        id: u32,
        filename: SftpString,
        pflags: OpenFlags,
        attrs: FileAttributes,
    ) -> Result<Handle, Self::Error> {
        let file = fs::OpenOptions::from(pflags).open(self.path(&filename)).map_err(io)?;
        if let Some(mode) = attrs.permissions {
            file.set_permissions(fs::Permissions::from_mode(mode & 0o7777)).map_err(io)?;
        }
        let h = self.handle();
        self.files.insert(h.clone(), file);
        Ok(Handle { id, handle: h.into() })
    }

    async fn close(&mut self, id: u32, handle: SftpHandle) -> Result<Status, Self::Error> {
        let k = key(&handle);
        self.files.remove(&k);
        self.dirs.remove(&k);
        Ok(ok(id))
    }

    async fn read(&mut self, id: u32, handle: SftpHandle, offset: u64, len: u32) -> Result<Data, Self::Error> {
        let file = self.files.get(&key(&handle)).ok_or(StatusCode::Failure)?;
        let mut buf = vec![0; len.min(256 * 1024) as usize];
        let n = file.read_at(&mut buf, offset).map_err(io)?;
        if n == 0 {
            return Err(StatusCode::Eof);
        }
        buf.truncate(n);
        Ok(Data { id, data: buf })
    }

    async fn write(&mut self, id: u32, handle: SftpHandle, offset: u64, data: Vec<u8>) -> Result<Status, Self::Error> {
        let file = self.files.get(&key(&handle)).ok_or(StatusCode::Failure)?;
        file.write_all_at(&data, offset).map_err(io)?;
        Ok(ok(id))
    }

    async fn stat(&mut self, id: u32, path: SftpString) -> Result<Attrs, Self::Error> {
        let m = fs::metadata(self.path(&path)).map_err(io)?;
        Ok(Attrs { id, attrs: (&m).into() })
    }

    async fn lstat(&mut self, id: u32, path: SftpString) -> Result<Attrs, Self::Error> {
        let m = fs::symlink_metadata(self.path(&path)).map_err(io)?;
        Ok(Attrs { id, attrs: (&m).into() })
    }

    async fn fstat(&mut self, id: u32, handle: SftpHandle) -> Result<Attrs, Self::Error> {
        let file = self.files.get(&key(&handle)).ok_or(StatusCode::Failure)?;
        let m = file.metadata().map_err(io)?;
        Ok(Attrs { id, attrs: (&m).into() })
    }

    async fn setstat(&mut self, id: u32, path: SftpString, attrs: FileAttributes) -> Result<Status, Self::Error> {
        if let Some(mode) = attrs.permissions {
            fs::set_permissions(self.path(&path), fs::Permissions::from_mode(mode & 0o7777)).map_err(io)?;
        }
        Ok(ok(id))
    }

    async fn opendir(&mut self, id: u32, path: SftpString) -> Result<Handle, Self::Error> {
        let mut files = Vec::new();
        for e in fs::read_dir(self.path(&path)).map_err(io)? {
            let e = e.map_err(io)?;
            let m = e.path().symlink_metadata().map_err(io)?;
            files.push(File::new(e.file_name().to_string_lossy().into_owned(), (&m).into()));
        }
        let h = self.handle();
        self.dirs.insert(h.clone(), Some(files));
        Ok(Handle { id, handle: h.into() })
    }

    async fn readdir(&mut self, id: u32, handle: SftpHandle) -> Result<Name, Self::Error> {
        match self.dirs.get_mut(&key(&handle)).and_then(Option::take) {
            Some(files) => Ok(Name { id, files }),
            None => Err(StatusCode::Eof),
        }
    }

    async fn mkdir(&mut self, id: u32, path: SftpString, _attrs: FileAttributes) -> Result<Status, Self::Error> {
        fs::create_dir(self.path(&path)).map_err(io)?;
        Ok(ok(id))
    }

    async fn rmdir(&mut self, id: u32, path: SftpString) -> Result<Status, Self::Error> {
        fs::remove_dir(self.path(&path)).map_err(io)?;
        Ok(ok(id))
    }

    async fn remove(&mut self, id: u32, filename: SftpString) -> Result<Status, Self::Error> {
        fs::remove_file(self.path(&filename)).map_err(io)?;
        Ok(ok(id))
    }

    async fn rename(&mut self, id: u32, from: SftpString, to: SftpString) -> Result<Status, Self::Error> {
        fs::rename(self.path(&from), self.path(&to)).map_err(io)?;
        Ok(ok(id))
    }
}
