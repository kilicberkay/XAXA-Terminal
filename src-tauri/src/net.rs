//! TCP connect with Happy Eyeballs (RFC 8305). `TcpStream::connect((host, port))` tries the resolved addresses one
//! after another, so a host whose first address (usually IPv6) is silently dropped waits for the OS connect timeout
//! and the working address is never reached. Here the address families alternate and the next attempt starts
//! ATTEMPT_DELAY after the previous one (or as soon as it fails); the first connection wins.

use std::collections::VecDeque;
use std::io;
use std::net::SocketAddr;
use std::time::Duration;

use tokio::net::TcpStream;
use tokio::task::JoinSet;

/// RFC 8305 recommends 250 ms: long enough for a healthy connect, short next to a lost SYN (1-3 s).
const ATTEMPT_DELAY: Duration = Duration::from_millis(250);
/// Default limit for establishing a connection to a server.
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Sent data without any acknowledgement for this long means the link is dead.
#[cfg(any(target_os = "linux", target_os = "macos"))]
const DEAD_LINK: Duration = Duration::from_secs(60);

pub async fn connect(host: &str, port: u16) -> io::Result<TcpStream> {
    let addrs = tokio::net::lookup_host((host, port)).await?.collect();
    let stream = connect_addrs(interleave(addrs)).await?;
    notice_dead_link(&stream);
    Ok(stream)
}

/// A link that died silently (Wi-Fi gone, laptop slept, NAT entry dropped) is reported as an error after about a
/// minute. The system defaults leave the session frozen for 15 minutes on Linux, and for good when nothing is sent.
fn notice_dead_link(stream: &TcpStream) {
    let sock = socket2::SockRef::from(stream);
    let keepalive = socket2::TcpKeepalive::new()
        .with_time(Duration::from_secs(30))
        .with_interval(Duration::from_secs(10))
        .with_retries(3);
    let _ = sock.set_tcp_keepalive(&keepalive);
    // Keepalive probes are not sent while data waits for an acknowledgement; this limits that wait.
    #[cfg(target_os = "linux")]
    let _ = sock.set_tcp_user_timeout(Some(DEAD_LINK));
    #[cfg(target_os = "macos")]
    {
        use std::os::fd::AsRawFd;
        unsafe extern "C" {
            fn setsockopt(fd: i32, level: i32, name: i32, value: *const i32, len: u32) -> i32;
        }
        const IPPROTO_TCP: i32 = 6;
        const TCP_RXT_CONNDROPTIME: i32 = 0x80; // seconds, netinet/tcp.h
        let secs = DEAD_LINK.as_secs() as i32;
        // SAFETY: the descriptor is open for the call and `value` points to an i32 of the given length.
        unsafe {
            setsockopt(
                stream.as_raw_fd(),
                IPPROTO_TCP,
                TCP_RXT_CONNDROPTIME,
                &secs,
                4,
            )
        };
    }
    // Windows gives up on its own after about 20 s of retransmits.
}

/// Lets a bulk download fill a fast link with a round trip of a few ms or more. No-op except on Windows, whose window
/// stayed at 256 KiB: 100 MB over 20 ms and 1 Gbit/s took 9 s at 11 MiB/s, and 1.2 s at 83 MiB/s with this (also what
/// FileZilla sets). Elsewhere a fixed size would only turn off autotuning.
#[allow(dead_code)] // Remove with the first caller.
pub(crate) fn widen_receive_window(stream: &TcpStream) {
    #[cfg(windows)]
    let _ = socket2::SockRef::from(stream).set_recv_buffer_size(4 * 1024 * 1024);
    #[cfg(not(windows))]
    let _ = stream;
}

/// Alternates address families, starting with the resolver's first choice.
fn interleave(addrs: Vec<SocketAddr>) -> Vec<SocketAddr> {
    let Some(first_v6) = addrs.first().map(SocketAddr::is_ipv6) else {
        return addrs;
    };
    let (mut first, mut other): (VecDeque<_>, VecDeque<_>) =
        addrs.into_iter().partition(|a| a.is_ipv6() == first_v6);
    let mut out = Vec::with_capacity(first.len() + other.len());
    while !first.is_empty() || !other.is_empty() {
        out.extend(first.pop_front());
        out.extend(other.pop_front());
    }
    out
}

async fn connect_addrs(addrs: Vec<SocketAddr>) -> io::Result<TcpStream> {
    let mut pending = addrs.into_iter().peekable();
    // Dropping the set aborts the attempts that lost.
    let mut attempts = JoinSet::new();
    let mut last_err = None;
    loop {
        if let Some(addr) = pending.next() {
            attempts.spawn(TcpStream::connect(addr));
        }
        if attempts.is_empty() {
            return Err(last_err.unwrap_or_else(|| {
                io::Error::new(io::ErrorKind::NotFound, "no address resolved")
            }));
        }
        let more = pending.peek().is_some();
        tokio::select! {
            Some(result) = attempts.join_next() => match result {
                Ok(Ok(stream)) => return Ok(stream),
                Ok(Err(e)) => last_err = Some(e),
                Err(e) => last_err = Some(io::Error::other(e)),
            },
            _ = tokio::time::sleep(ATTEMPT_DELAY), if more => {}
        }
    }
}

/// S3 and WebDAV test server: one request per connection. The Content-Length body is read before replying, as
/// unread data would reset the connection.
#[cfg(test)]
pub(crate) async fn http_stub<F>(respond: F) -> String
where
    F: Fn(&str) -> (u16, String) + Send + Sync + 'static,
{
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let respond = std::sync::Arc::new(respond);
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let respond = respond.clone();
            tokio::spawn(async move {
                let mut head = Vec::new();
                let mut buf = [0u8; 4096];
                let start = loop {
                    if let Some(end) = head.windows(4).position(|w| w == b"\r\n\r\n") {
                        break end + 4;
                    }
                    if head.len() >= 64 * 1024 {
                        return;
                    }
                    match sock.read(&mut buf).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => head.extend_from_slice(&buf[..n]),
                    }
                };
                let length = String::from_utf8_lossy(&head[..start])
                    .lines()
                    .filter_map(|line| line.split_once(':'))
                    .find(|(key, _)| key.eq_ignore_ascii_case("content-length"))
                    .map_or(0, |(_, value)| value.trim().parse::<usize>().unwrap());
                if length > 16 * 1024 * 1024 {
                    return;
                }
                let read = head.len();
                if read < start + length {
                    head.resize(start + length, 0);
                    if sock.read_exact(&mut head[read..]).await.is_err() {
                        return;
                    }
                }
                let (status, body) = respond(&String::from_utf8_lossy(&head));
                let reply = format!(
                    "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(reply.as_bytes()).await;
            });
        }
    });
    base
}

#[cfg(test)]
mod tests {
    use super::*;

    fn addr(s: &str) -> SocketAddr {
        s.parse().unwrap()
    }

    #[tokio::test]
    async fn connections_notice_a_dead_link() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let stream = connect("127.0.0.1", port).await.unwrap();
        let sock = socket2::SockRef::from(&stream);
        assert!(sock.keepalive().unwrap());
        #[cfg(target_os = "linux")]
        {
            assert_eq!(sock.tcp_user_timeout().unwrap(), Some(DEAD_LINK));
            assert_eq!(sock.tcp_keepalive_time().unwrap(), Duration::from_secs(30));
        }
    }

    #[tokio::test]
    async fn receive_window_is_widened_on_windows_only() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let stream = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let size = || socket2::SockRef::from(&stream).recv_buffer_size().unwrap();
        let before = size();
        widen_receive_window(&stream);
        let expected = if cfg!(windows) {
            4 * 1024 * 1024
        } else {
            before
        };
        assert_eq!(size(), expected);
    }

    #[test]
    fn families_alternate_from_the_first_choice() {
        let v6a = addr("[2001:db8::1]:22");
        let v6b = addr("[2001:db8::2]:22");
        let v4a = addr("192.0.2.1:22");
        let v4b = addr("192.0.2.2:22");
        assert_eq!(
            interleave(vec![v6a, v6b, v4a, v4b]),
            vec![v6a, v4a, v6b, v4b]
        );
        assert_eq!(interleave(vec![v4a, v6a, v6b]), vec![v4a, v6a, v6b]);
        assert_eq!(interleave(vec![]), vec![]);
    }

    #[tokio::test]
    async fn all_refused_returns_the_last_error() {
        // Bound without listening: a connection is refused, and the port stays taken. A dropped listener's port is
        // free again, and a test running in parallel can listen on it before the connections below are made.
        // macOS answers a bound but not listening port with no reply (the connect times out), so it keeps the
        // dropped listener there.
        #[cfg(not(target_os = "macos"))]
        let (closed, _socket) = {
            let socket = tokio::net::TcpSocket::new_v4().unwrap();
            socket.bind(addr("127.0.0.1:0")).unwrap();
            (socket.local_addr().unwrap(), socket)
        };
        #[cfg(target_os = "macos")]
        let closed = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap();
        let e = connect_addrs(vec![closed, closed]).await.unwrap_err();
        assert_eq!(e.kind(), io::ErrorKind::ConnectionRefused);
        assert_eq!(
            connect_addrs(vec![]).await.unwrap_err().kind(),
            io::ErrorKind::NotFound
        );
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_silent_first_address_does_not_block_the_next() {
        use std::time::Instant;
        // Linux drops SYNs to a listener whose accept queue is full, like a firewall dropping the first address.
        let socket = tokio::net::TcpSocket::new_v4().unwrap();
        socket.bind(addr("127.0.0.1:0")).unwrap();
        let full = socket.listen(0).unwrap();
        let silent = full.local_addr().unwrap();
        let mut queued = Vec::new();
        while let Ok(Ok(s)) =
            tokio::time::timeout(Duration::from_millis(300), TcpStream::connect(silent)).await
        {
            queued.push(s);
        }
        let open = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = open.local_addr().unwrap();

        let started = Instant::now();
        let stream = connect_addrs(vec![silent, target]).await.unwrap();
        assert_eq!(stream.peer_addr().unwrap(), target);
        assert!(started.elapsed() < Duration::from_secs(1));
    }
}
