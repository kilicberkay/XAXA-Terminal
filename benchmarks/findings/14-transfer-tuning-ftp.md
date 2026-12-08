# 14 — FTP / FTPES / FTPS transfer tuning

Baseline: 0.9.5 (dbe4b68). Measured code: the real `ftp_upload` / `ftp_download` Tauri commands (ftp.rs), on a windowless
Tauri app inside the `cargo test --release` binary, against an in-process mock FTP server. Harness:
`src-tauri/src/ftp/bench.rs` (`#[ignore]`). Raw data: `benchmarks/results/14/`.

## Summary

| # | Finding | Impact | Action |
|---|---------|--------|--------|
| 1 | `TRANSFER_CHUNK` 64 KiB: every chunk is one `tokio::fs` blocking-pool hop plus one `ftp_step` (timer + cancel watch) per side | bulk on a fast link (loopback): ~1.0–1.3 GiB/s | **Changed to 256 KiB**: ~2x bulk at 0 ms RTT, ~25 % less CPU per GiB, no change at 20 ms RTT, no stability or measurable memory cost |
| 2 | Single-file download costs 8 round trips (NOOP, PWD, CWD, SIZE, MDTM, PASV, RETR, 226); upload 4 | 1 MiB at 20 ms RTT: 161 ms down / 92 ms up; 6.2 / 10.8 MiB/s | Not changed (protocol semantics, server compatibility). See §5 |
| 3 | Folder transfers are ~2–3 round trips per file (PASV, RETR/STOR, 226) + a TLS handshake per data connection for FTPS/FTPES | 1000 small files (30.9 MiB) at 20 ms RTT: 46 s down / 68 s up (FTP), 92 s (TLS) | Inherent to FTP; one transfer connection per FTP connection. See §5 |
| 4 | `TCP_NODELAY` on control and data sockets | no consistent effect (±20 % noise at 0 ms, ±1 % at 20 ms) | Not changed |
| 5 | Every data connection leaves a socket in TIME_WAIT for 60 s | the bench hit ephemeral-port exhaustion on loopback (30 k sockets) | Bench gated on it; informational for very fast LANs |
| 6 | Finding 6 of 04-transfer.md is outdated | — | Transfers now run on a second, dedicated connection (browsing is not blocked); cancel, pause, resume and folders exist |

## 1. Environment and method

- Machine: Intel Core Ultra 7 265 (20 threads), 5 GiB RAM, WSL2 (Linux 6.18), rustc 1.100.1. Data on tmpfs (`/dev/shm`).
- Build: `cargo test --release` with `CARGO_PROFILE_RELEASE_LTO=false CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16` (faster
  rebuilds; opt-level "s" and the per-crate opt-level 3 overrides as in the release profile).
- Client: the real Tauri commands; `ftp_connect` once per (protocol, RTT), a warm-up upload opens the transfer connection,
  then 5 repetitions per case and direction. Wall time is from the command call to its return. Every repetition is verified
  by SHA-256 of the result (file, or sorted relative paths + contents for folders) and deleted afterwards.
- Server: `bench.rs` mock (tokio, its own 4-thread runtime): USER/PASS, FEAT (MLST, UTF8), TYPE, PWD, CWD, SIZE, MDTM, MKD,
  DELE, REST, PASV/EPSV, RETR/STOR/APPE/MLSD, AUTH TLS, PBSZ/PROT, NOOP, QUIT. FTPES and implicit FTPS use rustls (ring)
  with a throwaway self-signed P-256 certificate made by the `openssl` CLI (client: `accept_invalid_certs`); data
  connections are TLS after `PROT P`, with session resumption (rustls defaults on both sides). Files are read and written
  with 256 KiB blocking I/O on the server side.
- Latency: an in-process delay proxy in front of the control port and of every PASV data port (the server advertises the
  proxy port), each direction delayed by RTT/2. At most 4 MiB per direction is in flight (roughly a default Linux TCP
  window), so bulk throughput is capped at ~400 MiB/s at 20 ms RTT.
- Cases: 1 MiB, 10 MiB, 100 MiB single files (random data), and `small1000` = 1000 files of 1–64 KiB in 10 folders
  (30.9 MiB). Upload and download. RTT 0 ms (direct loopback) and 20 ms.
- Metrics: MiB/s (median, min–max over successful repetitions), failures (command error or SHA-256 mismatch), peak RSS
  (VmHWM, reset via `/proc/self/clear_refs` before each repetition; the maximum over repetitions), process CPU.
- TIME_WAIT gating: each data connection leaves a TIME_WAIT socket on both sides of the loopback (60 s). The first baseline
  run exhausted the ephemeral port range (~30 k TIME_WAIT sockets): 0 ms small-file and TLS numbers were skewed and a later
  run failed with `AddrInUse`. The harness now waits before each repetition until fewer than 5000 sockets are in TIME_WAIT.
  The first run is kept as `before-run1-port-pressure.*`; its 20 ms small-file rows (taken after the ports had recovered)
  are reused in `before.jsonl`, everything else was re-measured.

Run:

```sh
cd src-tauri
FTP_BENCH_OUT=../benchmarks/results/14/after.jsonl FTP_BENCH_LABEL=after \
  cargo test --release --lib ftp::bench -- --ignored --nocapture
# optional: FTP_BENCH_REPS, FTP_BENCH_RTTS=0,20, FTP_BENCH_PROTOS=ftp,ftpes,ftps,
#           FTP_BENCH_CASES=1M,10M,100M,small1000, FTP_BENCH_DIRS=up,down, FTP_BENCH_TMP
```

### Caveats

- The mock server, the proxy and the client share one process and CPU; at 0 ms RTT the numbers are loopback/CPU bound
  and say nothing about real servers. Real links are slower than any 0 ms number here: the 0 ms cases only measure
  client overhead per byte.
- 0 ms results are noisy run to run (±20–30 % for 1 MiB / 10 MiB, see the nodelay sweep where both arms are the same
  code path for plain downloads); another agent was building/benchmarking SFTP on the same machine at times (load average
  is logged in the CSV files). 20 ms results are stable to ±1 %.
- The proxy adds latency but no loss, no bandwidth limit (except the 4 MiB window) and does not delay the TCP handshake
  to the data port: real connections pay one more RTT per data connection.
- Peak RSS is the whole process (18–90 MiB, mostly the Tauri/GTK app and test data); transfer buffers are below its
  resolution. It grows slowly over a run (allocator), not per case.
- Sweeps used temporary environment overrides of the constants in a scratch build (removed before commit).

## 2. Inventory (ftp.rs at dbe4b68)

| Setting | Location | Value | Notes |
|---|---|---|---|
| `CONNECT_TIMEOUT` | ftp.rs:35 | 15 s | login incl. TLS; not changed |
| `OP_TIMEOUT` | ftp.rs:36 | 30 s | per `ftp_step`: every command and every chunk read/write of a transfer; not changed |
| `QUIT_TIMEOUT` / `CLOSE_TIMEOUT` | ftp.rs:37 / :39 | 5 s / 5 s | not changed |
| `KEEPALIVE` | ftp.rs:42 (:44 tests) | 60 s (2 s) | NOOP on the idle browsing session only |
| `TEXT_LIMIT` | ftp.rs:104 | 5 MiB | editor reads |
| `TRANSFER_CHUNK` | ftp.rs:105 (used :1390, :1665, :1795) | 64 KiB → **256 KiB** | buffer for socket reads (download), file reads (upload) and text reads |
| `MAX_RECURSIVE_ENTRIES` | ftp.rs:106 | 100 000 | folder plan limit |
| Progress events | ftp.rs:1491 | every 100 ms + start/end of each file | not a cost here |
| Close polling | ftp.rs:226 | 20 ms | waits for cancelled transfers on disconnect |
| Sessions | ftp.rs:168, :174 | browsing session + one dedicated transfer session per connection, each an `AsyncMutex` | transfers of one connection run one after another; the frontend queue also runs one FTP transfer per connection (`src/lib/transfers.svelte.ts:1`); browsing is not blocked |
| Transfer-session liveness | ftp.rs:472 | NOOP before every transfer | 1 RTT per transfer; reopens a dropped session |
| Per-file round trips | ftp.rs:1852–1854, 1614–1628, 1759–1772 | download single file: PWD, CWD, SIZE, MDTM, PASV, RETR, 226; folder file: PASV, RETR/STOR, 226 | REST/APPE+SIZE only when resuming |
| Passive mode | ftp.rs:2146, :2184/:2212/:2247 | PASV (EPSV on IPv6), NAT workaround, active fallback (:88) | one new TCP (+TLS) data connection per file/listing |
| Socket options | — | none (no TCP_NODELAY, default buffers) | suppaftp's default passive connector |
| Stream buffering | suppaftp | control: 8 KiB `BufReader`, one write + flush per command; data: unbuffered | local files via `tokio::fs::File` (one blocking op in flight, ≤2 MiB) |
| Download durability | ftp.rs:1661, :1681, :1699 | `create_new` uuid part file, flush, rename; no fsync | unlike SFTP; not changed |
| TLS | ftp.rs:723–748 | rustls + ring, TLS 1.2/1.3 safe defaults, one `ClientConfig` per session (its resumption cache is shared by that session's data connections); implicit FTPS sends PBSZ 0 / PROT P (:2234) | not changed |

## 3. Sweeps (one variable at a time)

### TRANSFER_CHUNK (FTP and implicit FTPS, 5 reps, median MiB/s; `sweep-chunk.*`)

| proto | RTT ms | case | dir | 16 KiB | 64 KiB (old) | 128 KiB | **256 KiB** | 1 MiB |
|---|---|---|---|---|---|---|---|---|
| ftp | 0 | 1M | up | 371 | 876 | 816 | 1315 | 1081 |
| ftp | 0 | 1M | down | 414 | 749 | 648 | 1017 | 822 |
| ftp | 0 | 10M | up | 434 | 1036 | 1398 | 2219 | 2325 |
| ftp | 0 | 10M | down | 425 | 1208 | 1414 | 1942 | 1772 |
| ftp | 0 | 100M | up | 358 | 1059 | 1863 | 2196 | 2623 |
| ftp | 0 | 100M | down | 361 | 1262 | 1497 | 1962 | 2478 |
| ftps | 0 | 1M | up | 261 | 363 | 388 | 443 | 387 |
| ftps | 0 | 1M | down | 267 | 407 | 424 | 424 | 360 |
| ftps | 0 | 10M | up | 415 | 913 | 1231 | 1386 | 1523 |
| ftps | 0 | 10M | down | 294 | 849 | 1579 | 1438 | 1574 |
| ftps | 0 | 100M | up | 339 | 925 | 1424 | 1640 | 2006 |
| ftps | 0 | 100M | down | 459 | 1194 | 1660 | 1852 | 2540 |
| ftp | 20 | 1M | up | 10.8 | 10.8 | 11.0 | 10.9 | 10.9 |
| ftp | 20 | 1M | down | 6.2 | 6.3 | 6.3 | 6.3 | 6.3 |
| ftp | 20 | 10M | up | 84.4 | 86.2 | 86.3 | 86.0 | 87.3 |
| ftp | 20 | 10M | down | 54.3 | 54.7 | 54.9 | 54.6 | 54.8 |
| ftp | 20 | 100M | up | 243.9 | 269.1 | 268.9 | 264.7 | 268.5 |
| ftp | 20 | 100M | down | 222.4 | 227.2 | 228.1 | 225.8 | 227.9 |
| ftps | 20 | 1M | up | 8.5 | 8.6 | 8.7 | 8.7 | 8.7 |
| ftps | 20 | 1M | down | 4.8 | 4.9 | 4.9 | 4.9 | 4.9 |
| ftps | 20 | 10M | up | 70.8 | 70.9 | 71.6 | 72.2 | 71.6 |
| ftps | 20 | 10M | down | 43.1 | 43.4 | 43.8 | 43.7 | 43.8 |
| ftps | 20 | 100M | up | 249.6 | 252.5 | 252.0 | 251.1 | 250.5 |
| ftps | 20 | 100M | down | 205.9 | 204.5 | 205.1 | 203.7 | 204.4 |

No failures in any arm. Process CPU per GiB at 0 ms / 100 MiB (10 ms tick resolution): 16 KiB 1.8–2.4 s, 64 KiB 0.9–1.3 s,
256 KiB 0.7–1.0 s, 1 MiB 0.7–1.0 s.

Choice: **256 KiB**. 1 MiB is a little faster only on 100 MiB at 0 ms and slower on 1 MiB files, for 4x the buffer.
Small files (`sweep-small.*`, FTP, 0 ms, 3 interleaved rounds × 5 reps): median 0.497 s (64 KiB) vs 0.521 s (256 KiB)
upload and 0.435 s vs 0.428 s download, interquartile ranges overlapping (0.44–0.58 vs 0.50–0.58 s) — no measurable
regression. A variant that sized the buffer to the file (`min(size, chunk)`) did not change small files either (0.524 s)
and was dropped. Memory: one 256 KiB buffer plus tokio's internal file buffer of the same size per running transfer (one
per connection), +384 KiB over 64 KiB; not visible in peak RSS.

### TCP_NODELAY (control socket + passive data sockets via `passive_stream_builder`, 256 KiB chunk; `sweep-nodelay.*`)

No consistent effect: at 0 ms the differences go both ways (−22 % to +27 %, the noise level of these cases); at 20 ms
all cases are within ±1.4 %. Commands are written in one write + flush and bulk writes exceed the MSS, so Nagle has
nothing to delay. Not applied.

### Not swept

- Socket buffer sizes (SO_SNDBUF/SO_RCVBUF): setting them disables Linux autotuning and the loopback proxy cannot model a
  real bandwidth-delay product, so nothing measurable here.
- Timeouts: no stability problem seen (0 failures in all runs); left as is.

## 4. Before / after (full run, 5 reps; `before.*`, `after.*`)

Median MiB/s (min–max over 5 repetitions), change of the median, failures before/after, peak RSS MiB before/after.
Before = 64 KiB (dbe4b68), after = 256 KiB. No failures and no SHA-256 mismatch in 480 transfers.

| proto | case | dir | RTT ms | before | after | Δ median | failures | peak RSS |
|---|---|---|---|---|---|---|---|---|
| ftp | 1M | up | 0 | 552 (499–619) | 1005 (821–1106) | +82.0% | 0/0 | 66/66 |
| ftp | 1M | down | 0 | 512 (385–583) | 835 (476–873) | +63.0% | 0/0 | 66/66 |
| ftp | 10M | up | 0 | 835 (780–916) | 2341 (2019–2621) | +180.1% | 0/0 | 67/67 |
| ftp | 10M | down | 0 | 1221 (885–1368) | 2172 (1976–2390) | +77.9% | 0/0 | 67/67 |
| ftp | 100M | up | 0 | 1298 (844–1321) | 2414 (1910–2852) | +86.0% | 0/0 | 67/67 |
| ftp | 100M | down | 0 | 1119 (919–1404) | 2531 (1630–2592) | +126.1% | 0/0 | 67/67 |
| ftp | small1000 | up | 0 | 73.3 (57.2–73.5) | 71.4 (53.1–73.2) | -2.5% | 0/0 | 67/67 |
| ftp | small1000 | down | 0 | 95.1 (76.6–98.5) | 89.1 (72.1–89.6) | -6.3% | 0/0 | 68/68 |
| ftpes | 1M | up | 0 | 368 (241–401) | 445 (328–479) | +20.8% | 0/0 | 68/69 |
| ftpes | 1M | down | 0 | 314 (237–326) | 414 (350–451) | +31.7% | 0/0 | 68/69 |
| ftpes | 10M | up | 0 | 618 (595–725) | 1351 (1173–1518) | +118.5% | 0/0 | 69/69 |
| ftpes | 10M | down | 0 | 797 (787–933) | 1382 (1268–1642) | +73.5% | 0/0 | 69/69 |
| ftpes | 100M | up | 0 | 912 (843–1056) | 1591 (1285–2017) | +74.4% | 0/0 | 69/69 |
| ftpes | 100M | down | 0 | 1146 (1072–1261) | 2036 (1826–2332) | +77.6% | 0/0 | 69/69 |
| ftpes | small1000 | up | 0 | 20.0 (20.0–20.1) | 20.3 (20.2–20.7) | +1.5% | 0/0 | 69/69 |
| ftpes | small1000 | down | 0 | 20.8 (20.1–21.0) | 20.9 (19.9–21.0) | +0.7% | 0/0 | 69/69 |
| ftps | 1M | up | 0 | 382 (374–410) | 452 (419–476) | +18.1% | 0/0 | 69/69 |
| ftps | 1M | down | 0 | 400 (305–405) | 439 (381–442) | +9.7% | 0/0 | 69/69 |
| ftps | 10M | up | 0 | 856 (809–911) | 1489 (1374–1575) | +73.9% | 0/0 | 69/70 |
| ftps | 10M | down | 0 | 944 (871–1023) | 1580 (1200–1732) | +67.3% | 0/0 | 69/70 |
| ftps | 100M | up | 0 | 985 (788–1019) | 1736 (1647–1919) | +76.3% | 0/0 | 69/70 |
| ftps | 100M | down | 0 | 1175 (1057–1323) | 2188 (1629–2486) | +86.3% | 0/0 | 69/70 |
| ftps | small1000 | up | 0 | 19.8 (18.9–20.2) | 20.5 (20.3–20.7) | +3.2% | 0/0 | 69/70 |
| ftps | small1000 | down | 0 | 20.8 (20.1–20.9) | 21.0 (20.7–21.3) | +1.2% | 0/0 | 69/70 |
| ftp | 1M | up | 20 | 10.8 (10.8–10.9) | 11.0 (10.8–11.1) | +1.4% | 0/0 | 68/71 |
| ftp | 1M | down | 20 | 6.23 (6.19–6.26) | 6.29 (6.27–6.33) | +1.0% | 0/0 | 69/72 |
| ftp | 10M | up | 20 | 85.8 (85.0–86.7) | 86.0 (84.9–87.1) | +0.2% | 0/0 | 81/80 |
| ftp | 10M | down | 20 | 54.2 (53.5–54.3) | 54.5 (54.2–55.0) | +0.5% | 0/0 | 81/82 |
| ftp | 100M | up | 20 | 265 (261–268) | 267 (267–268) | +0.8% | 0/0 | 81/87 |
| ftp | 100M | down | 20 | 226 (224–227) | 225 (224–227) | -0.2% | 0/0 | 81/87 |
| ftp | small1000 | up | 20 | 0.45 (0.43–0.45) | 0.45 (0.40–0.45) | -0.6% | 0/0 | 86/87 |
| ftp | small1000 | down | 20 | 0.67 (0.67–0.67) | 0.67 (0.67–0.67) | -0.4% | 0/0 | 86/18 |
| ftpes | 1M | up | 20 | 8.61 (8.55–8.75) | 8.14 (7.81–8.70) | -5.5% | 0/0 | 81/21 |
| ftpes | 1M | down | 20 | 4.86 (4.83–4.89) | 4.87 (4.81–4.89) | +0.2% | 0/0 | 81/21 |
| ftpes | 10M | up | 20 | 70.9 (70.5–72.0) | 71.3 (58.1–72.3) | +0.5% | 0/0 | 81/39 |
| ftpes | 10M | down | 20 | 43.6 (43.5–43.7) | 43.8 (43.5–43.9) | +0.5% | 0/0 | 82/39 |
| ftpes | 100M | up | 20 | 252 (251–254) | 249 (246–252) | -1.1% | 0/0 | 82/40 |
| ftpes | 100M | down | 20 | 205 (204–206) | 205 (204–205) | -0.2% | 0/0 | 82/40 |
| ftpes | small1000 | up | 20 | 0.34 (0.33–0.34) | 0.33 (0.33–0.34) | -0.1% | 0/0 | 87/39 |
| ftpes | small1000 | down | 20 | 0.33 (0.33–0.33) | 0.33 (0.33–0.33) | -0.4% | 0/0 | 76/38 |
| ftps | 1M | up | 20 | 8.63 (8.59–8.79) | 8.68 (8.12–8.72) | +0.7% | 0/0 | 82/39 |
| ftps | 1M | down | 20 | 4.87 (4.85–4.89) | 4.90 (4.89–4.90) | +0.5% | 0/0 | 82/39 |
| ftps | 10M | up | 20 | 71.3 (70.3–72.3) | 71.9 (68.8–72.0) | +0.8% | 0/0 | 86/43 |
| ftps | 10M | down | 20 | 43.8 (43.5–44.1) | 43.6 (43.5–44.0) | -0.6% | 0/0 | 86/43 |
| ftps | 100M | up | 20 | 251 (247–253) | 252 (235–255) | +0.5% | 0/0 | 86/43 |
| ftps | 100M | down | 20 | 205 (202–205) | 205 (199–206) | +0.3% | 0/0 | 86/43 |
| ftps | small1000 | up | 20 | 0.34 (0.34–0.34) | 0.33 (0.33–0.33) | -0.4% | 0/0 | 73/42 |
| ftps | small1000 | down | 20 | 0.33 (0.33–0.33) | 0.33 (0.33–0.33) | -0.2% | 0/0 | 73/31 |

Reading the table:

- **0 ms, single files:** +63 % to +180 % for FTP, +10 % to +119 % for FTPES/FTPS (1 MiB TLS transfers are dominated by
  the handshake and round trips). The 0 ms columns are noisy (see caveats); the controlled sweep in §3 (same binary,
  only the chunk size changed) shows the same ~2x.
- **0 ms, small files:** unchanged within noise (FTP download −6 % median with overlapping ranges; the interleaved A/B in
  §3 shows no difference; TLS +1 to +3 %). Per file the cost is the data connection, not the buffer.
- **20 ms:** unchanged (±1 %; the −5.5 % on FTPES 1 MiB upload is one slow repetition while clippy was compiling on the
  same machine). At 20 ms RTT a 1 MiB download is 8 round trips (161 ms), a folder file ~2.3 RTT down / ~3.4 RTT up for
  FTP and ~4.6 RTT with TLS (46 / 68 / 92 ms per file).
- **Peak RSS:** includes the whole test process; the drop to 18–43 MiB in the second half of the after run is the kernel
  reclaiming idle pages of the test process under memory pressure from parallel builds (WSL2, 5 GiB), not an effect of the
  change. The extra 384 KiB of buffers per running transfer is below the resolution of this measurement.

## 5. Not changed, and why

- **Round trips per single-file download (8).** PWD+CWD (`remote_is_dir`) and SIZE+MDTM before PASV/RETR cost 4 RTT
  (80 ms at 20 ms RTT, half of a 1 MiB download). An `MLST <path>` (type, size and modify in one reply) when FEAT lists
  MLST would save 3 RTT, but needs a fallback path and per-server testing; trying SIZE first to detect files would break
  on servers that answer SIZE for folders. Not a constant change: left as a recommendation.
- **NOOP before every transfer** (1 RTT): it detects a transfer session the server dropped while idle and reopens it;
  skipping it on recently used sessions would need retry logic. Kept for stability.
- **One transfer at a time per connection.** A second transfer session per connection (FileZilla-style parallel
  transfers) would help folder transfers at high RTT most (they are 3 RTT per file), but it is a design change with
  server connection-limit implications, not a tunable.
- **TLS handshake per data connection** (FTPS/FTPES small files: 1.35–2.0x slower than FTP at 20 ms, 3.6–4.6x at 0 ms): required
  by RFC 4217 / PROT P; session resumption is already in effect.
- **No fsync after a download** (SFTP does fsync): a durability decision, not a speed tuning; unchanged.
