# 03: SSH connection path performance (src-tauri/src/ssh.rs, russh 0.65.4)

## Method
- Server: user-mode OpenSSH 10.6p2 sshd (`benchmarks/ssh/sshd-up.sh`, 127.0.0.1, temporary host key, fake ed25519
  client key, `UsePAM no`, `StrictModes no`). Remote shell is fish (`cmd` → `fish -c`), the same for both clients.
- Client A: `/usr/bin/ssh` (OpenSSH 10.6p2). Client B: `benchmarks/ssh/russh-bench`, a copy of the XAXA path.
  `ssh.rs` could not be called directly because it needs an AppHandle. Copied parts: the `Hop::connect` Config
  (window 16 MiB, nodelay, keepalive 30 s/3, default maximum_packet_size 32 KiB and channel_buffer_size 100),
  ProxyJump (`channel_open_direct_tcpip` + `into_stream`), the `ssh_open_shell` PTY request and the `shell_reader`
  buffering (64 KiB / 8 ms). In addition, the same Cargo.lock and the same release profile (opt "s", LTO, crypto crates at opt 3) were used.
- Algorithms were forced on both sides: kex `curve25519-sha256` (strict-kex/ext-info kept), host key `ssh-ed25519`,
  ciphers `chacha20-poly1305@openssh.com` and `aes256-gcm@openssh.com`. The host key is strictly verified against known_hosts.
  It was also verified that a connection with a wrong key is rejected.
- Load: a 202.6 MB base64(urandom) file, via `cat`. Each scenario ran 5 times, in interleaved order (ABAB), each run
  under bench.lock. The main numbers come from `results/03/ssh-vs-russh-run2.*` (load ~1). The first run
  (`ssh-vs-russh.*`) was done under load 40 and is very noisy; it is kept for the archive only.
- The disk filling up (/tmp "No space") only broke the unit test build. That build was redone on disk. No measurement was affected by it.

## Measurement summary (median, run2)
| Scenario | OpenSSH | russh (XAXA path) |
|---|---|---|
| connect + `true`, chacha (process wall clock) | 126 ms | 38.9 ms |
| connect + `true`, aes256-gcm | 84.8 ms | 38.5 ms |
| connect + `true`, ProxyJump | 157 ms | 62.2 ms |
| bulk, no PTY, chacha | 593 MB/s | 682 MB/s |
| bulk, no PTY, aes256-gcm | 1333 MB/s | 2090 MB/s |
| bulk, PTY, chacha | 106 MB/s | 125 MB/s |
| bulk, PTY, aes256-gcm | 124 MB/s | 126 MB/s |
| bulk, ProxyJump, chacha | **572 MB/s** | **386 MB/s** |

russh phases (local): TCP <1 ms, kex done at 8 ms, auth done at 24 ms, channel at 24.5 ms. About 14 ms pass from exec to the first byte;
most of that is fish startup.
At 50 ms RTT (user-mode `delay_proxy.py`, `results/03/rtt-50ms.json`): OpenSSH 492 ms, russh 435 ms. russh breakdown:
kex 156 ms (about 3 RTT including the proxy connection), auth +162 ms (about 3 RTT), channel +51 ms (1 RTT), exec reply +66 ms.
In russh the PTY request and the shell/exec request are sent back to back without waiting for a reply; they add no extra RTT.

## Findings (by severity)

### 1. A fixed 8 ms delay is added to interactive output (key echo). Patch: patches/03-1.diff
- Where: `src-tauri/src/ssh.rs:2031-2061` (`shell_reader`).
- Problem: Even the first data chunk that arrives while idle is not sent immediately; an 8 ms timer is set first. So every key echo and
  every prompt reaches xterm at least 8 ms late.
- Root cause: The coalescing window is triggered only from behind (trailing-edge).
- Suggestion: Leading-edge triggering. If 8 ms have passed since the last flush and no timer is set, the chunk is sent
  immediately. Later chunks are coalesced within 8 ms as before; the 64 KiB limit stays the same. The check lives in a pure `flush_due`
  helper and is tested by the `flush_due_leading_edge` unit test (paused tokio clock).
- Measured (`results/03/flush-ab.json`, PTY, 40 lines at 50 ms intervals, 5×ABAB). Latency is the time from data arrival to
  handing it to IPC:
  - Current code: median 9.1 ms, max 9.2 ms.
  - Patched: median 0.01 ms, max 0.11 ms.
  - Bulk PTY (200 MB) is not affected: 117 → 120 MB/s, same chunk count (3041), CPU 0.89 → 0.87 s.
- Risk: low. The one-chunk-plus-coalescing behavior is preserved. Testing: on the patched tree `cargo test --lib ssh::tests`
  13/13, e2e `ssh::e2e::conn` 13/13 (xvfb-run), no clippy warnings for ssh.rs.
- Note: the IPC and xterm-side cost is not included in this measurement; an mpsc was used as the consumer.

### 2. ProxyJump transfer is at about 67% of OpenSSH. Patch: patches/03-2.diff
- Where: `src-tauri/src/ssh.rs:1295-1302` (`Hop::connect` Config, `maximum_packet_size` default 32 KiB).
- Problem: The inner session's SSH packets of about 32 KiB do not fit into the hop session's 32 KiB channel packets. Every packet is split
  in two, doubling the packet and message count.
- Suggestion: `maximum_packet_size: 256 KiB` only on the hop (HOP_JUMP) session. Direct connections are unchanged.
- Measured (`results/03/cfg-ab-jump.*`, `patch03-2-ab.*`, 7×ABAB):

  | Variant | Median | min–max |
  |---|---|---|
  | current | 363–417 MB/s | — |
  | patch 03-2 (outer session only, 256 KiB) | **569 MB/s (+36%)** | 499–631 |
  | 256 KiB on both sessions | 648 MB/s | — |
  | 64 KiB only | 474 MB/s | — |

  Byte counts are exact in every run (202 631 579). On a direct connection 256 KiB has no effect (679 and 693 MB/s, within noise).
- Risk: low. Per RFC 4254, the receiver announces the largest packet it accepts. It was measured to work with an OpenSSH server.
  Memory per packet rises to 256 KiB. Not tested with other SSH server software.
- **Three-value re-measurement** (coordinator's request; `results/03/jump-maxpkt-3way.*`): outer session only, ProxyJump, 200 MB,
  5×ABAB under the lock, load ~0.5. Byte counts are exact for all three variants (202 631 579).

  | Value | Median | min–max |
  |---|---|---|
  | 32 KiB (baseline) | 393 MB/s | 321–453 |
  | 65535 | 336 MB/s | 293–488 |
  | 256 KiB | 608 MB/s (+55%) | 485–643 |

  65535 is not different from the baseline; the ranges overlap and its median is lower. In the earlier run, 64 KiB on both sessions gave 474 MB/s; that run also changed the inner
  session, so it is not comparable with this one.
- Why 65535 is not enough (not verified): the inner session's packets of about 32 KiB plus headers may still be split at the 64 KiB boundary
  by sshd's direct-tcpip read chunks.
- Warning message: the 65535 check at russh `client/mod.rs:1232` only writes an `error!` log and does not change behavior.
  At 256 KiB the transfer completed correctly in all runs.
- Suggestion: if the gain is wanted, 256 KiB, for HOP_JUMP only. If log noise is unwanted, stay at 32 KiB.
  65535 has no measured benefit.

### 3. 16 MiB window is slower than 2 MiB on ProxyJump (info, no patch)
- Measured: on the hop session, russh's default 2 MiB window gives 534 MB/s, XAXA's 16 MiB gives 363 MB/s. No difference on a direct connection
  (677 and 693 MB/s).
- Measured locally (RTT about 0). A 16 MiB window helps on high-latency links (BDP); I could not measure this because there is no root/tc
  and the Python proxy is too slow for bulk transfer.
- Suggestion: do not change after 03-2 is applied. Using a 256 KiB packet together with a 2 MiB window (532 MB/s) is worse than 256 KiB alone (648 MB/s).
  Low priority.

### 4. channel_buffer_size, nodelay, Nagle: no bottleneck
- `nodelay: true` and `TcpStream::set_nodelay` are already on (`ssh.rs:893,902,1299`).
- `CHANBUF=1024` was measured: direct 679 MB/s, hop 366 MB/s; neither changed.
- No suggestion.

### 5. The PTY transfer limit is on the server side (info)
- With a PTY, sshd reads small chunks from the pty: 111k–150k messages for 200 MB, about 1.4 KB per message. Without a PTY there are 6184 messages
  (32 KiB). The OpenSSH client hits the same ceiling (106–124 MB/s). russh CPU is 0.84 s with PTY, 0.25 s without.
- Cannot be fixed from the client. `shell_reader`'s 64 KiB coalescing already brings the IPC chunk count down to 3041.

### 6. Encrypted key decryption (bcrypt-pbkdf): no problem
- `bcrypt-pbkdf` and `blowfish` are not in the opt-level 3 list. A/B result (`results/03/keyload.json`): opt "s" 166.8 ms,
  opt 3 171.4 ms, `ssh-keygen -y` 156 ms. No gain, patch not recommended.
- Decryption is already inside `spawn_blocking` (`ssh.rs:1183,1208`).

### 7. Connection setup: no problem
- russh is faster than OpenSSH: 39 and 85–126 ms locally (OpenSSH includes process startup); 435 and 492 ms at 50 ms RTT.
- Jump hosts are connected in sequence; this is unavoidable.
- Compression is optional and off by default (`ProfileDialog.svelte:353`). Not measured; low priority.
- Closing (`Conn::disconnect`) only sends a message and does not wait.

## Not measured
- The real XAXA binary and the webview IPC plus xterm cost: imitated with a consumer mpsc.
- Bulk transfer and window effect at high RTT.
- Compression.
- Agent and password authentication latency.

## Files
- Scripts: `benchmarks/ssh/`:
  - `sshd-up.sh`: temporary sshd.
  - `bench.py`: ssh vs russh comparison.
  - `flush_ab.py`: patch 03-1 A/B.
  - `cfg_ab.py`: Config A/B; `VARIANTS` selects a subset.
  - `rtt.py` and `delay_proxy.py`: delayed-link measurement.
  - `keyload.py`: encrypted key decryption time.
  - `russh-bench/`: environment variables `WINDOW`, `MAXPKT`, `CHANBUF`, `JUMP_MAXPKT`, `LEADING`, `SINK`.
- Raw results: `benchmarks/results/03/`.
- Patches: `benchmarks/findings/patches/03-1.diff` (shell_reader + test), `03-2.diff` (hop maxpkt). Both can be applied with `git apply`
  individually and together.
