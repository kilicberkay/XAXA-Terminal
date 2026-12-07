//! Benchmark of the XAXA russh client path. It copies the Hop::connect configuration in ssh.rs (window_size 16 MiB, nodelay,
//! keepalive, default maximum_packet_size/channel_buffer_size) and the shell_reader buffering (64 KiB / 8 ms)
//! verbatim; ssh.rs cannot be called directly because it needs an AppHandle.
//! The host key is strictly verified against the known_hosts line; encryption is not weakened.
//!
//! Usage:
//!   russh-bench run <host> <port> <user> <key> <known_hosts> <cipher> <kex> <pty:0|1> <jump:0|1> <iters> <cmd>
//!   russh-bench keyload <key> <passphrase> <iters>
//! Environment: WINDOW, MAXPKT, CHANBUF (override Config), JUMP_MAXPKT (outer jump session only), SINK=raw|ipc (default ipc: shell_reader copy).
use std::sync::Arc;
use std::time::{Duration, Instant};

use russh::client::{self, Handle};
use russh::keys::{PrivateKeyWithHashAlg, PublicKey};
use russh::{ChannelMsg, Preferred, cipher, kex};
use tokio::net::TcpStream;
use tokio::sync::mpsc;

struct H {
    expected: PublicKey,
}

impl client::Handler for H {
    type Error = russh::Error;
    async fn check_server_key(
        &mut self,
        key: &russh::keys::PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        Ok(key.public_key().key_data() == self.expected.key_data())
    }
}

fn env_u32(name: &str) -> Option<u32> {
    std::env::var(name).ok().and_then(|v| v.parse().ok())
}

fn config(cipher_name: &str, kex_name: &str, maxpkt: Option<u32>) -> Arc<client::Config> {
    let mut preferred = Preferred::default();
    let c = match cipher_name {
        "chacha20-poly1305@openssh.com" => cipher::CHACHA20_POLY1305,
        "aes256-gcm@openssh.com" => cipher::AES_256_GCM,
        "aes256-ctr" => cipher::AES_256_CTR,
        "default" => cipher::NONE,
        o => panic!("unknown cipher {o}"),
    };
    if c != cipher::NONE {
        preferred.cipher = std::borrow::Cow::Owned(vec![c]);
    }
    let k = match kex_name {
        "curve25519-sha256" => Some(kex::CURVE25519),
        "mlkem768x25519-sha256" => Some(kex::MLKEM768X25519_SHA256),
        "default" => None,
        o => panic!("bilinmeyen kex {o}"),
    };
    if let Some(k) = k {
        // strict-kex/ext-info extensions are kept (Terrapin protection).
        preferred.kex = std::borrow::Cow::Owned(vec![
            k,
            kex::EXTENSION_SUPPORT_AS_CLIENT,
            kex::EXTENSION_OPENSSH_STRICT_KEX_AS_CLIENT,
        ]);
    }
    let d = client::Config::default();
    Arc::new(client::Config {
        // same as ssh.rs Hop::connect:
        window_size: env_u32("WINDOW").unwrap_or(16 * 1024 * 1024),
        keepalive_interval: Some(Duration::from_secs(30)),
        keepalive_max: 3,
        nodelay: true,
        maximum_packet_size: maxpkt.or(env_u32("MAXPKT")).unwrap_or(d.maximum_packet_size),
        channel_buffer_size: env_u32("CHANBUF").map(|v| v as usize).unwrap_or(d.channel_buffer_size),
        preferred,
        ..d
    })
}

async fn auth(h: &mut Handle<H>, user: &str, key: &Arc<russh::keys::PrivateKey>) {
    let r = h
        .authenticate_publickey(user, PrivateKeyWithHashAlg::new(key.clone(), None))
        .await
        .expect("auth");
    assert!(r.success(), "anahtar reddedildi");
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

fn cpu_secs() -> f64 {
    // /proc/self/stat: utime (14) + stime (15), clock tick = 100 Hz (Linux default)
    let s = std::fs::read_to_string("/proc/self/stat").unwrap();
    let rest = &s[s.rfind(')').unwrap() + 2..];
    let f: Vec<&str> = rest.split(' ').collect();
    (f[11].parse::<f64>().unwrap() + f[12].parse::<f64>().unwrap()) / 100.0
}

#[allow(clippy::too_many_arguments)]
async fn run_once(
    host: &str,
    port: u16,
    user: &str,
    key: &Arc<russh::keys::PrivateKey>,
    expected: &PublicKey,
    cfg: &Arc<client::Config>,
    outer_cfg: &Arc<client::Config>,
    pty: bool,
    jump: bool,
    cmd: &str,
) -> String {
    let t0 = Instant::now();
    let cpu0 = cpu_secs();
    let stream = TcpStream::connect((host, port)).await.expect("tcp");
    let _ = stream.set_nodelay(true);
    let t_tcp = t0.elapsed();
    // JUMP_MAXPKT: maximum_packet_size of the outer (jump) session only (same as patch 03-2).
    let outer_cfg = if jump { outer_cfg.clone() } else { cfg.clone() };
    let mut outer = client::connect_stream(outer_cfg, stream, H { expected: expected.clone() })
        .await
        .expect("handshake");
    let t_kex = t0.elapsed();
    auth(&mut outer, user, key).await;
    let mut jump_handle = None;
    let h = if jump {
        // ProxyJump: same as ssh.rs, a second session to the target through a direct-tcpip channel.
        let ch = outer
            .channel_open_direct_tcpip(host, port.into(), "127.0.0.1", 0)
            .await
            .expect("direct-tcpip");
        let mut inner =
            client::connect_stream(cfg.clone(), ch.into_stream(), H { expected: expected.clone() })
                .await
                .expect("inner handshake");
        auth(&mut inner, user, key).await;
        jump_handle = Some(outer);
        inner
    } else {
        outer
    };
    let t_auth = t0.elapsed();
    let channel = h.channel_open_session().await.expect("session");
    let t_chan = t0.elapsed();
    if pty {
        channel
            .request_pty(true, "xterm-256color", 120, 40, 0, 0, &[(russh::Pty::IUTF8, 1)])
            .await
            .expect("pty");
    }
    channel.exec(true, cmd).await.expect("exec");
    let (mut r, _w) = channel.split();

    let sink_raw = std::env::var("SINK").as_deref() == Ok("raw");
    // shell_reader copy: flush every 64 KiB or 8 ms; the chunk goes to the IPC channel (an mpsc here).
    const FLUSH_INTERVAL: Duration = Duration::from_millis(8);
    const FLUSH_MAX_BYTES: usize = 64 * 1024;
    // LEADING=1: proposed patch (when idle the first chunk is sent immediately, later ones coalesce over 8 ms).
    let leading = std::env::var("LEADING").as_deref() == Ok("1");
    // The chunk carries the arrival time of its first byte; the consumer measures the delay (arrival -> IPC).
    let (tx, mut rx) = mpsc::unbounded_channel::<(Vec<u8>, Instant)>();
    let consumer = tokio::spawn(async move {
        let (mut n, mut chunks, mut delays) = (0usize, 0usize, Vec::new());
        while let Some((c, at)) = rx.recv().await {
            delays.push(at.elapsed().as_secs_f64() * 1000.0);
            n += c.len();
            chunks += 1;
        }
        (n, chunks, delays)
    });
    let mut batch_at = Instant::now();
    let mut last_flush = Instant::now() - FLUSH_INTERVAL;
    let mut buf: Vec<u8> = Vec::with_capacity(FLUSH_MAX_BYTES);
    let mut timer: Option<std::pin::Pin<Box<tokio::time::Sleep>>> = None;
    let mut first: Option<Duration> = None;
    let mut raw_bytes = 0usize;
    let mut msgs = 0usize;
    let mut code = None;
    let flush = |buf: &mut Vec<u8>, at: Instant, last: &mut Instant| {
        if !buf.is_empty() {
            let chunk = std::mem::replace(buf, Vec::with_capacity(FLUSH_MAX_BYTES));
            let _ = tx.send((chunk, at));
            *last = Instant::now();
        }
    };
    loop {
        tokio::select! {
            biased;
            msg = r.wait() => match msg {
                Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
                    if first.is_none() { first = Some(t0.elapsed()); }
                    raw_bytes += data.len();
                    msgs += 1;
                    if sink_raw { continue; }
                    if buf.is_empty() { batch_at = Instant::now(); }
                    buf.extend_from_slice(&data);
                    if buf.len() >= FLUSH_MAX_BYTES {
                        timer = None;
                        flush(&mut buf, batch_at, &mut last_flush);
                    } else if timer.is_none() {
                        if leading && last_flush.elapsed() >= FLUSH_INTERVAL {
                            flush(&mut buf, batch_at, &mut last_flush);
                        } else {
                            timer = Some(Box::pin(tokio::time::sleep(FLUSH_INTERVAL)));
                        }
                    }
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => code = Some(exit_status),
                Some(ChannelMsg::Close) | None => break,
                Some(_) => {}
            },
            _ = async { match timer.as_mut() { Some(t) => t.await, None => std::future::pending().await } } => {
                timer = None;
                flush(&mut buf, batch_at, &mut last_flush);
            }
        }
    }
    flush(&mut buf, batch_at, &mut last_flush);
    drop(tx);
    let t_done = t0.elapsed();
    let (sunk, chunks, mut delays) = consumer.await.unwrap();
    delays.sort_by(f64::total_cmp);
    let dmed = delays.get(delays.len() / 2).copied().unwrap_or(0.0);
    let dmax = delays.last().copied().unwrap_or(0.0);
    let cpu = cpu_secs() - cpu0;
    let _ = h.disconnect(russh::Disconnect::ByApplication, "", "en").await;
    if let Some(j) = jump_handle {
        let _ = j.disconnect(russh::Disconnect::ByApplication, "", "en").await;
    }
    let first = first.unwrap_or_default();
    let xfer = (t_done - first).as_secs_f64();
    format!(
        "{{\"tcp_ms\":{:.3},\"kex_ms\":{:.3},\"auth_ms\":{:.3},\"chan_ms\":{:.3},\"first_byte_ms\":{:.3},\"total_ms\":{:.3},\"bytes\":{},\"sunk\":{},\"chunks\":{},\"msgs\":{},\"delay_med_ms\":{:.3},\"delay_max_ms\":{:.3},\"exit\":{},\"mb_s\":{:.2},\"cpu_s\":{:.2}}}",
        ms(t_tcp), ms(t_kex), ms(t_auth), ms(t_chan), ms(first), ms(t_done),
        raw_bytes, sunk, chunks, msgs, dmed, dmax, code.map(|c| c as i64).unwrap_or(-1),
        if xfer > 0.0 { raw_bytes as f64 / 1e6 / xfer } else { 0.0 }, cpu
    )
}

fn main() {
    let a: Vec<String> = std::env::args().collect();
    match a.get(1).map(String::as_str) {
        Some("keyload") => {
            let text = std::fs::read_to_string(&a[2]).unwrap();
            let pass = (!a[3].is_empty()).then_some(a[3].as_str());
            let iters: usize = a[4].parse().unwrap();
            for _ in 0..iters {
                let t = Instant::now();
                russh::keys::decode_secret_key(&text, pass).expect("anahtar");
                println!("{{\"keyload_ms\":{:.3}}}", ms(t.elapsed()));
            }
        }
        Some("run") => {
            let (host, port, user) = (a[2].clone(), a[3].parse::<u16>().unwrap(), a[4].clone());
            let key = Arc::new(russh::keys::load_secret_key(&a[5], None).expect("anahtar"));
            // known_hosts: "[host]:port <alg> <b64> ..." line's key
            let kh = std::fs::read_to_string(&a[6]).unwrap();
            let b64 = kh.split_whitespace().nth(2).expect("known_hosts");
            let expected = russh::keys::parse_public_key_base64(b64).expect("host key");
            let cfg = config(&a[7], &a[8], None);
            let outer_cfg = config(&a[7], &a[8], env_u32("JUMP_MAXPKT"));
            let (pty, jump) = (a[9] == "1", a[10] == "1");
            let iters: usize = a[11].parse().unwrap();
            let cmd = a[12].clone();
            let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
            rt.block_on(async {
                for _ in 0..iters {
                    println!(
                        "{}",
                        run_once(&host, port, &user, &key, &expected, &cfg, &outer_cfg, pty, jump, &cmd).await
                    );
                }
            });
        }
        _ => eprintln!("usage: see the top of the source"),
    }
}
