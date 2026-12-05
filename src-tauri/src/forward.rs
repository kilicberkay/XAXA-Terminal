//! Port yönlendirme: yerel (-L) ve dinamik SOCKS5 (-D), SSH direct-tcpip kanalları üzerinden.
use std::collections::HashMap;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::{JoinHandle, JoinSet};

use crate::ssh::{self, SshHandle, SshState};
use crate::types::CmdResult;

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum ForwardKind {
    Local,
    Dynamic,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ForwardSpec {
    kind: ForwardKind,
    bind_host: String,
    bind_port: u32,
    dest_host: Option<String>,
    dest_port: Option<u32>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ActiveForward {
    id: String,
    conn_id: String,
    spec: ForwardSpec,
}

struct Entry {
    info: ActiveForward,
    task: JoinHandle<()>,
}

#[derive(Default)]
pub struct ForwardState {
    inner: Mutex<HashMap<String, Entry>>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ForwardClosed<'a> {
    forward_id: &'a str,
    error: Option<String>,
}

/// ssh.rs bağlantı kapandığında çağırır: bu bağlantının tüm yönlendirmelerini durdurur.
pub fn drop_conn(app: &AppHandle, state: &ForwardState, conn_id: &str) {
    let mut map = state.inner.lock().unwrap();
    let ids: Vec<String> = map
        .iter()
        .filter(|(_, e)| e.info.conn_id == conn_id)
        .map(|(id, _)| id.clone())
        .collect();
    for id in ids {
        if let Some(e) = map.remove(&id) {
            e.task.abort();
            // Olay, dinleyici (port) gerçekten kapandıktan sonra yayılır.
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = e.task.await;
                let error = Some("err.ssh.closed".into());
                let _ = app.emit("forward-closed", ForwardClosed { forward_id: &id, error });
            });
        }
    }
}

fn port(p: Option<u32>) -> CmdResult<u16> {
    p.and_then(|p| u16::try_from(p).ok())
        .filter(|p| *p > 0)
        .ok_or_else(|| "err.common.port".into())
}

#[tauri::command]
pub async fn forward_start(
    app: AppHandle,
    ssh_state: State<'_, SshState>,
    fwd_state: State<'_, ForwardState>,
    conn_id: String,
    mut spec: ForwardSpec,
) -> CmdResult<String> {
    let bind_port = port(Some(spec.bind_port))?;
    let bind_ip: IpAddr = match spec.bind_host.trim() {
        "" | "localhost" => IpAddr::V4(Ipv4Addr::LOCALHOST),
        h => h
            .parse()
            .map_err(|_| "err.forward.bindHost")?,
    };
    spec.bind_host = bind_ip.to_string();
    let dest = match spec.kind {
        ForwardKind::Local => {
            let host = spec.dest_host.clone().unwrap_or_default();
            if !ssh::valid_host(&host) {
                return Err("err.forward.target".into());
            }
            Some((host, port(spec.dest_port)?))
        }
        ForwardKind::Dynamic => None,
    };
    let handle = ssh_state.handle(&conn_id)?;

    let listener = TcpListener::bind((bind_ip, bind_port))
        .await
        .map_err(|e| match e.kind() {
            io::ErrorKind::AddrInUse => crate::err!("err.forward.inUse", addr = format!("{bind_ip}:{bind_port}")),
            io::ErrorKind::PermissionDenied => crate::err!("err.forward.permission", port = bind_port),
            _ => crate::err!("err.forward.listen", addr = format!("{bind_ip}:{bind_port}"), error = e),
        })?;

    let id = uuid::Uuid::new_v4().to_string();
    let handle_check = handle.clone();
    {
        let mut map = fwd_state.inner.lock().unwrap();
        let task = {
            let (app, id) = (app.clone(), id.clone());
            tokio::spawn(async move {
                let error = run_listener(listener, handle, dest).await;
                // Kayıt hâlâ varsa (durdurulmadıysa) kapandığını bildir.
                if app.state::<ForwardState>().inner.lock().unwrap().remove(&id).is_some() {
                    let _ = app.emit(
                        "forward-closed",
                        ForwardClosed {
                            forward_id: &id,
                            error: Some(error),
                        },
                    );
                }
            })
        };
        map.insert(
            id.clone(),
            Entry {
                info: ActiveForward {
                    id: id.clone(),
                    conn_id: conn_id.clone(),
                    spec,
                },
                task,
            },
        );
    }
    // bind sırasında SSH bağlantısı kapandıysa yönlendirmeyi temizle.
    if ssh_state.handle(&conn_id).is_err() || handle_check.is_closed() {
        let entry = fwd_state.inner.lock().unwrap().remove(&id);
        if let Some(e) = entry {
            e.task.abort();
            let _ = e.task.await;
        }
        return Err("err.ssh.notFound".into());
    }
    Ok(id)
}

/// Görev iptal edildiğinde JoinSet düşer ve tüm bağlantı görevleri de iptal olur.
async fn run_listener(listener: TcpListener, handle: Arc<SshHandle>, dest: Option<(String, u16)>) -> String {
    let mut conns = JoinSet::new();
    loop {
        tokio::select! {
            r = listener.accept() => match r {
                Ok((sock, peer)) => {
                    let (handle, dest) = (handle.clone(), dest.clone());
                    conns.spawn(async move {
                        let _ = match dest {
                            Some((host, port)) => serve_local(sock, peer, &handle, host, port).await,
                            None => serve_socks(sock, peer, &handle).await,
                        };
                    });
                }
                Err(e) if matches!(e.kind(), io::ErrorKind::ConnectionAborted | io::ErrorKind::ConnectionReset) => {}
                Err(e) => return crate::err!("err.forward.listener", error = e),
            },
            Some(_) = conns.join_next() => {}
        }
    }
}

async fn open_direct(
    handle: &SshHandle,
    host: String,
    port: u16,
    peer: SocketAddr,
) -> io::Result<russh::ChannelStream<russh::client::Msg>> {
    handle
        .channel_open_direct_tcpip(host, port.into(), peer.ip().to_string(), peer.port().into())
        .await
        .map(|ch| ch.into_stream())
        .map_err(io::Error::other)
}

async fn serve_local(
    mut sock: TcpStream,
    peer: SocketAddr,
    handle: &SshHandle,
    host: String,
    port: u16,
) -> io::Result<()> {
    let mut ch = open_direct(handle, host, port, peer).await?;
    tokio::io::copy_bidirectional(&mut sock, &mut ch).await.map(|_| ())
}

// ---------- SOCKS5 (RFC 1928): yalnızca kimlik doğrulamasız CONNECT ----------

const SOCKS_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
const REP_GENERAL_FAILURE: u8 = 1;
const REP_CMD_NOT_SUPPORTED: u8 = 7;
const REP_ATYP_NOT_SUPPORTED: u8 = 8;

async fn socks_reply<S: AsyncWrite + Unpin>(s: &mut S, rep: u8) -> io::Result<()> {
    s.write_all(&[5, rep, 0, 1, 0, 0, 0, 0, 0, 0]).await
}

/// Selamlaşma ve CONNECT isteğini okur. Ok(Err(kod)) = istemciye hata yanıtı gönderildi.
async fn socks_handshake<S: AsyncRead + AsyncWrite + Unpin>(s: &mut S) -> io::Result<Result<(String, u16), u8>> {
    let bad = || io::Error::new(io::ErrorKind::InvalidData, "SOCKS5 değil");
    let mut hdr = [0u8; 2];
    s.read_exact(&mut hdr).await?;
    if hdr[0] != 5 {
        return Err(bad());
    }
    let mut methods = vec![0u8; hdr[1].into()];
    s.read_exact(&mut methods).await?;
    if !methods.contains(&0) {
        s.write_all(&[5, 0xFF]).await?;
        return Ok(Err(0xFF));
    }
    s.write_all(&[5, 0]).await?;

    let mut req = [0u8; 4];
    s.read_exact(&mut req).await?;
    if req[0] != 5 {
        return Err(bad());
    }
    let host = match req[3] {
        1 => {
            let mut a = [0u8; 4];
            s.read_exact(&mut a).await?;
            Ipv4Addr::from(a).to_string()
        }
        4 => {
            let mut a = [0u8; 16];
            s.read_exact(&mut a).await?;
            Ipv6Addr::from(a).to_string()
        }
        3 => {
            let mut len = [0u8; 1];
            s.read_exact(&mut len).await?;
            let mut name = vec![0u8; len[0].into()];
            s.read_exact(&mut name).await?;
            // Geçersiz ad da port okunduktan sonra reddedilir: okunmamış veriyle kapanan soket Windows'ta RST
            // gönderir ve istemci hata yanıtını alamaz.
            String::from_utf8(name).ok().filter(|n| ssh::valid_host(n)).unwrap_or_default()
        }
        _ => {
            socks_reply(s, REP_ATYP_NOT_SUPPORTED).await?;
            return Ok(Err(REP_ATYP_NOT_SUPPORTED));
        }
    };
    let mut port = [0u8; 2];
    s.read_exact(&mut port).await?;
    if host.is_empty() {
        socks_reply(s, REP_GENERAL_FAILURE).await?;
        return Ok(Err(REP_GENERAL_FAILURE));
    }
    if req[1] != 1 {
        socks_reply(s, REP_CMD_NOT_SUPPORTED).await?;
        return Ok(Err(REP_CMD_NOT_SUPPORTED));
    }
    Ok(Ok((host, u16::from_be_bytes(port))))
}

async fn socks_handshake_timed<S: AsyncRead + AsyncWrite + Unpin>(
    s: &mut S,
) -> io::Result<Result<(String, u16), u8>> {
    tokio::time::timeout(SOCKS_HANDSHAKE_TIMEOUT, socks_handshake(s))
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "SOCKS5 handshake timeout"))?
}

async fn serve_socks(mut sock: TcpStream, peer: SocketAddr, handle: &SshHandle) -> io::Result<()> {
    let Ok((host, port)) = socks_handshake_timed(&mut sock).await? else {
        return Ok(());
    };
    match open_direct(handle, host, port, peer).await {
        Ok(mut ch) => {
            socks_reply(&mut sock, 0).await?;
            tokio::io::copy_bidirectional(&mut sock, &mut ch).await.map(|_| ())
        }
        Err(_) => socks_reply(&mut sock, REP_GENERAL_FAILURE).await,
    }
}

#[tauri::command]
pub async fn forward_stop(fwd_state: State<'_, ForwardState>, forward_id: String) -> CmdResult<()> {
    let entry = fwd_state.inner.lock().unwrap().remove(&forward_id);
    if let Some(e) = entry {
        e.task.abort();
        // abort eşzamansızdır; dinleyici görevle düşer. Beklenmezse aynı port hemen yeniden açılamaz.
        let _ = e.task.await;
    }
    Ok(())
}

#[tauri::command]
pub fn forward_list(fwd_state: State<'_, ForwardState>) -> CmdResult<Vec<ActiveForward>> {
    Ok(fwd_state
        .inner
        .lock()
        .unwrap()
        .values()
        .map(|e| e.info.clone())
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn run(input: &[u8]) -> (io::Result<Result<(String, u16), u8>>, Vec<u8>) {
        let (mut client, mut server) = tokio::io::duplex(1024);
        client.write_all(input).await.unwrap();
        let r = socks_handshake(&mut server).await;
        drop(server);
        let mut out = Vec::new();
        client.read_to_end(&mut out).await.unwrap();
        (r, out)
    }

    #[tokio::test]
    async fn socks5_parsing() {
        let (r, out) = run(&[5, 1, 0, 5, 1, 0, 1, 127, 0, 0, 1, 0x1f, 0x90]).await;
        assert_eq!(r.unwrap(), Ok(("127.0.0.1".into(), 8080)));
        assert_eq!(out, [5, 0]);

        let mut v6 = vec![5, 1, 0, 5, 1, 0, 4];
        v6.extend_from_slice(&Ipv6Addr::LOCALHOST.octets());
        v6.extend_from_slice(&[0, 22]);
        assert_eq!(run(&v6).await.0.unwrap(), Ok(("::1".into(), 22)));

        let mut dom = vec![5, 1, 0, 5, 1, 0, 3, 11];
        dom.extend_from_slice(b"example.com");
        dom.extend_from_slice(&[1, 187]);
        assert_eq!(run(&dom).await.0.unwrap(), Ok(("example.com".into(), 443)));

        // Yalnızca kullanıcı/parola yöntemi: reddedilir.
        let (r, out) = run(&[5, 1, 2]).await;
        assert_eq!(r.unwrap(), Err(0xFF));
        assert_eq!(out, [5, 0xFF]);

        // BIND komutu desteklenmez.
        let (r, out) = run(&[5, 1, 0, 5, 2, 0, 1, 1, 2, 3, 4, 0, 80]).await;
        assert_eq!(r.unwrap(), Err(REP_CMD_NOT_SUPPORTED));
        assert_eq!(out[2..4], [5, REP_CMD_NOT_SUPPORTED]);

        // Bilinmeyen adres türü.
        let (r, _) = run(&[5, 1, 0, 5, 1, 0, 9]).await;
        assert_eq!(r.unwrap(), Err(REP_ATYP_NOT_SUPPORTED));

        // SOCKS4 reddedilir.
        assert!(run(&[4, 1]).await.0.is_err());
    }

    /// Geçersiz alan adında port da okunur: okunmamış veri kalırsa Windows kapanışta RST gönderir, yanıt kaybolur.
    #[tokio::test]
    async fn socks5_invalid_domain_consumes_request() {
        let (mut client, mut server) = tokio::io::duplex(1024);
        client.write_all(&[5, 1, 0, 5, 1, 0, 3, 3, b'a', b' ', b'b', 0, 80]).await.unwrap();
        assert_eq!(socks_handshake(&mut server).await.unwrap(), Err(REP_GENERAL_FAILURE));
        let mut rest = [0u8; 1];
        let left = tokio::time::timeout(std::time::Duration::from_millis(50), server.read(&mut rest)).await;
        assert!(left.is_err(), "istekte okunmamış bayt kaldı");
    }

    #[tokio::test(start_paused = true)]
    async fn socks5_handshake_times_out() {
        let (_client, mut server) = tokio::io::duplex(64);
        let err = socks_handshake_timed(&mut server).await.unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::TimedOut);
    }
}
