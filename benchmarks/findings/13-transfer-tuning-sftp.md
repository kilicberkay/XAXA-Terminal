# 13 — SFTP transfer tuning

Baseline: 0.9.5 (dbe4b68). Scope: SFTP/SSH transfer settings only (FTP is covered separately). Measured code: the real
`sftp_upload` / `sftp_download` commands, driven from the e2e suite against the in-process russh server.

## Summary

| # | Finding | Action |
|---|---------|--------|
| 1 | Folder transfers of small files are round-trip bound (~4 RTT per file down, ~8 up); throughput scales almost linearly with `FOLDER_WORKERS` up to 16 | **`FOLDER_WORKERS` 6 → 12**: 1000 files at 20 ms RTT 26.3 → 13.3 s up, 15.2 → 7.7 s down |
| 2 | Upload at 20 ms RTT is capped by the **server's** 2 MiB channel window (~40 MiB/s here), not by the client | No client change helps; `max_concurrent_writes` stays 8 (see 3) |
| 3 | `max_concurrent_writes` 16 is +19 % (100 MiB up, 0 ms) on a server with TCP_NODELAY, but doubles delayed-ACK stalls on a server that sends small replies under Nagle (100 MiB up, 0 ms: median 341 → 141 MiB/s) | Not changed (matches the 04-2 conclusion) |
| 4 | 64 reads + 32 MiB window: +53 % on 100 MiB down at 20 ms (231 → 354 MiB/s), but +7–11 MiB peak RSS and −38 % on 1000 small files locally (extra EOF reads) | Not changed: 32 reads already saturate ~230 MiB/s at 20 ms (> 1 Gbit/s) |
| 5 | CHUNK, request sizes, client `maximum_packet_size`, `channel_buffer_size`: current values are best or tied | Not changed |
| 6 | 0 failures: every transfer (bench, sweeps, A/B) verified by SHA-256 | — |

Study 04 patches: **04-1 (merged SETSTAT) is already applied** (`set_part_attrs`, sftp.rs). **04-2 (16 writes) is not applied**,
and this study again does not recommend it (finding 3).

## 1. Method

- Harness: `src-tauri/tests/e2e/bench.rs` (`bench_sftp_transfer`, `#[ignore]`). It starts the in-process server
  (`tests/e2e/server.rs`) with a **2 MiB channel window** (russh/OpenSSH default; the e2e default of 64 KiB would cap uploads),
  generates the dataset, connects through the real `ssh_connect` path, and calls the Tauri commands directly. The SFTP session is
  opened before timing starts.
- Dataset (deterministic `pattern()` data, compression off): `rand-1M`, `rand-10M`, `rand-100M`; `small1000` (1000 files,
  1–64 KiB, 31.7 MiB); `tree` (3 levels, 7 dirs, 56 files 1–128 KiB + 2 × 2 MiB files that take the sequential path, 5.7 MiB).
- Latency: an in-process tokio delay proxy (same model as `benchmarks/transfer/delay_proxy.py`): every chunk is delayed by
  RTT/2 in each direction, order preserved, bandwidth unlimited, TCP_NODELAY on both legs. Cases: 0 ms (direct) and 20 ms RTT.
- Per transfer: wall time, MiB/s, process CPU, **SHA-256 of every file compared with the source**, transfer error, and peak
  RSS. Before each transfer `/proc/self/clear_refs` is set to `5` (resets VmHWM), and `VmHWM − VmRSS(before)` is recorded as
  `peak_delta_kib`.
- Server Nagle mode (`XAXA_BENCH_SERVER_NODELAY`): russh's server leaves Nagle on, and the russh-sftp server writes and flushes
  every reply separately. Small replies then wait for the client's delayed ACK (~40 ms on Linux): 1 MiB up took 44 ms
  instead of 2.3 ms, and 10 MiB up 100 ms instead of 12 ms. Study 04 measured 7 ms for 1 MiB up against OpenSSH, so
  **nodelay=1 is the primary (OpenSSH-like) mode** and Nagle mode is reported as a second server type. Note: russh applies
  `Config::nodelay` only in its own accept loop, so the test server sets it on the accepted socket.
- Sweeps: a temporary patch (not committed) turned the constants into env overrides with the current values as defaults; one
  knob was varied at a time, 3 reps, 0 and 20 ms. Final before/after: 5 reps, all cases, both server modes.
- Build: `cargo test --release --lib` with `CARGO_PROFILE_RELEASE_LTO=thin CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16` (faster
  builds than the shipped fat LTO; the same profile for every binary).

Run:

```
cd src-tauri
mkdir -p /dev/shm/xaxa-bench
TMPDIR=/dev/shm/xaxa-bench XAXA_BENCH_OUT=$PWD/out.jsonl XAXA_BENCH_SERVER_NODELAY=1 \
  cargo test --release --lib bench_sftp -- --ignored --nocapture --test-threads=1
python3 ../benchmarks/transfer/summarize_sftp.py out.jsonl
```

## 2. Environment and caveats

- Intel Core Ultra 7 265 (20 vCPU), 5.8 GiB RAM, WSL2 (Linux 6.18), rustc 1.100.1, russh 0.65.4, russh-sftp 4.0.0. WSLg
  provided the display for the windowless Tauri app (no xvfb). Data and targets on tmpfs (`/dev/shm`).
- **Client and server share one process and its CPU** (and tokio runtime); CPU and peak RSS include the server. The russh-sftp
  server handles requests strictly sequentially. Absolute 0 ms numbers are therefore lower bounds for the client.
- Not OpenSSH: no sshd on this machine. Window/Nagle behavior of real servers differs (see finding 3). The delay proxy is not
  a WAN (no loss, no bandwidth limit, ~1 ms timer granularity; effective RTT ≈ 30–35 ms under load).
- At 0 ms in Nagle mode results are bimodal per process (either stall-free or a 40 ms stall pattern), so medians there are
  noisy. Single-file rows below run **unchanged code**; their before/after deltas are run-to-run noise.
- Not measured: fat-LTO release build, 1 GiB files, real LAN/WAN, packet loss, cipher choice (russh default:
  chacha20-poly1305 first), `FOLDER_SMALL_MAX`, the resume path, the speed limiter, `transferParallel` > 1.

## 3. Inventory (values at dbe4b68)

| Setting | Where | Value | Notes |
|---|---|---|---|
| `CHUNK` (local read/write buffer, max write request per `write_all`) | sftp.rs:22 | 1 MiB | used by `pump` (1538), resume compare (2639–2640), limiter (147) |
| `FOLDER_SMALL_MAX` | sftp.rs:24 | 1 MiB | files ≤ this go to the parallel small-file workers |
| `FOLDER_WORKERS` | sftp.rs:25 | 6 | semaphore for small files, download 1764 / upload 2173 |
| small-file buffer | sftp.rs:1823, 2245 | clamp(size, 8 KiB, CHUNK) | |
| `max_packet_len` (SFTP read size, max incoming packet) | sftp.rs:276 | 262 144 | read request = 262 131 B; server/OpenSSH cap ~256 KiB |
| `max_write_packet_len` | sftp.rs:277 | 262 144 | write request ≈ 256 KiB minus header |
| `max_concurrent_reads` | sftp.rs:278 | 32 | first read probes the size, then 32 in flight (~8 MiB) |
| `max_concurrent_writes` | sftp.rs:279 | 8 | ~2 MiB in flight = one OpenSSH/russh server window |
| `request_timeout_secs` | sftp.rs:280 | 60 | per SFTP request |
| progress throttle | sftp.rs:1451, 1471, 1512 | 100 ms | |
| limiter chunk / wait slice | sftp.rs:147, 171 | rate/10 clamped 1 KiB..CHUNK / 200 ms | |
| client `window_size` | ssh.rs:1345 | 16 MiB | per channel; download in-flight cap |
| client `maximum_packet_size` | ssh.rs:1349–1353 | 32 KiB (256 KiB on jump hops) | |
| `channel_buffer_size` | ssh.rs (russh default) | 100 | not set explicitly |
| TCP_NODELAY (client) | ssh.rs:1356, 877, 886 | on | |
| `keepalive_interval` / `keepalive_max` | ssh.rs:37, 1355 | 30 s / 3 | |
| `CONNECT_TIMEOUT` / `PROBE_TIMEOUT` | ssh.rs:33, 42 | 15 s / 10 s | channel open uses `CONNECT_TIMEOUT` (2407) |
| cipher preference | ssh.rs:1317 (`Preferred` default) | chacha20-poly1305, aes256-gcm, aes-ctr | only kex is overridden |
| `transferParallel` (queue) | src/lib/settings.svelte.ts:226 | 2 (1–10) | all transfers share one SFTP channel |
| server window (bench only) | tests/e2e/server.rs | 64 KiB e2e / 2 MiB bench | new `Opts::window_size`, `Opts::nodelay` |

## 4. Sweeps (median MiB/s or seconds, 3 reps; raw data in `results/13/sweep-*.jsonl`)

Nodelay server unless noted. Format: 0 ms / 20 ms.

| Knob | Case | Values → result |
|---|---|---|
| `max_concurrent_writes` | 100M up MiB/s | 8: 794 / 40.2 · 12: 998 / 40.4 · 16: 983 / 40.5 · 32: 998 / 40.6 · 64: 1042 / 40.5 (peak +18 MiB) |
| | 10M up MiB/s | 8: 635 / 26.9 · 12: 803 / 27.1 · 16: 831 / 27.2 · 32: 808 / 27.2 · 64: 842 / 27.1 |
| | Nagle A/B, 100M up 0 ms, 3 × 10 reps alternating | 8: median 341 (per process: ~690 stall-free, else 180–350) · 16: median 141 (~690 stall-free, else 100–150) |
| `max_write_packet_len` | 100M up | 128 KiB: 858 / 36.3 · 256 KiB: 794 / 40.2 |
| `max_concurrent_reads` | 100M down | 16: 1126 / 139 · 32: 1124 / 231 · 64: 1121 / 246 · 64 + 32 MiB window: 1107 / **354** (peak +11 MiB) |
| | small1000 down s (12 workers) | 32: 0.180 / 7.73 · 64 + 32 MiB window: **0.291** / 7.74 (tree 0.022 → 0.029 s at 0 ms) |
| `max_packet_len` (Nagle) | 100M down 20 ms | 64 KiB: 72 · 128 KiB: 131 · 256 KiB: 210 |
| client `window_size` | 100M down 20 ms | Nagle: 2 MiB: 41 · 4 MiB: 76 · 8 MiB: 135 · 16 MiB: 210 · 32 MiB: 210; nodelay: 8 MiB: 142 · 32 MiB: 230 (16 MiB: 230) |
| client `maximum_packet_size` (Nagle) | 100M down 20 ms | 32 KiB: 210 · 64 KiB: 208 |
| `channel_buffer_size` (Nagle) | 100M down 20 ms | 32: 210 · 100: 210 · 1000: 209 |
| `CHUNK` | 100M up / down 20 ms | 256 KiB: 40.2 / 230 · 1 MiB: 40.1 / 230 · 2 MiB: 41.0 / 231 (Nagle: 256 KiB up 30.9 vs 39) |
| `FOLDER_WORKERS` | small1000 up s | 2: 0.340 / 78.6 · 4: 0.237 / 39.4 · 6: 0.193 / 26.4 · 8: 0.182 / 19.8 · **12: 0.157 / 13.3** · 16: 0.142 / 10.0 |
| | small1000 down s | 2: 0.347 / 45.3 · 4: 0.249 / 22.7 · 6: 0.219 / 15.3 · 8: 0.214 / 11.5 · **12: 0.189 / 7.7** · 16: 0.180 / 5.8 |
| | tree up / down s, 20 ms | 6: 2.11 / 1.93 · 8: 1.63 / 1.66 · **12: 1.31 / 1.48** · 16: 1.16 / 1.39 |

Peak RSS delta for workers stayed ≤ 10.5 MiB at every value.

Decisions:
- **`FOLDER_WORKERS` = 12.** The gain is linear because each small file costs ~4 (down) or ~8 (up) round trips. 16 would be
  another ~25 % on 1000 files, but it raises concurrent remote handles and requests per connection further (queue up to 10
  transfers × workers: 60 before, 120 now, 160 at 16). Server-side limits could not be measured here, so the middle value was
  chosen. Memory is unchanged.
- **`max_concurrent_writes` stays 8.** At 20 ms the upload is capped by the server window (in-flight ≤ 2 MiB, ~40 MiB/s at the
  proxy's effective RTT), so more writes do not help (+1 %). The local gain on a nodelay server is real, but on a Nagle server
  16 writes made the stall pattern clearly worse. Study 04 saw the same with OpenSSH (10 MiB up 39 → 81 ms). An upload
  speed-up at latency needs a larger server window, which the client cannot set.
- **Reads/window unchanged.** 32 × 256 KiB already gives ~230 MiB/s at 20 ms, more than a 1 Gbit/s link. 64 reads pay off only
  with a 32 MiB window and only on > 1 Gbit/s links with ≥ 20 ms RTT. They cost peak RSS and slow down small-file downloads,
  because russh-sftp sends a full pipeline of reads past EOF for every file (`max_concurrent_reads` wasted requests per file).
- CHUNK, packet sizes, client `maximum_packet_size`, `channel_buffer_size`: no better value found.

## 5. Before / after (5 reps, median MiB/s with min–max; `results/13/final-*.jsonl`)

Changed: `FOLDER_WORKERS` 6 → 12. Single-file rows run identical code (noise only). Failures = transfer error or SHA-256
mismatch.

### Nodelay server (primary)

| Case | Dir | RTT | Before | After | Change | Failures b/a | Peak RSS delta max MiB b/a |
|---|---|---|---|---|---|---|---|
| rand-1M | up | 0 ms | 402 (272-440) | 369 (291-411) | noise | 0/0 | 3.9/4.0 |
| rand-1M | down | 0 ms | 366 (309-432) | 355 (296-391) | noise | 0/0 | 1.4/1.3 |
| rand-10M | up | 0 ms | 724 (614-748) | 826 (780-830) | noise | 0/0 | 3.3/2.0 |
| rand-10M | down | 0 ms | 893 (790-941) | 874 (718-886) | noise | 0/0 | 3.4/6.6 |
| rand-100M | up | 0 ms | 837 (830-860) | 820 (788-833) | noise | 0/0 | 0.1/0.3 |
| rand-100M | down | 0 ms | 1124 (1117-1141) | 1081 (1053-1111) | noise | 0/0 | 1.0/0.8 |
| small1000 | up | 0 ms | 161 (152-161) | 166 (151-176) | +3% | 0/0 | 2.3/4.3 |
| small1000 | down | 0 ms | 141 (135-146) | 148 (142-150) | +5% | 0/0 | 1.2/3.2 |
| tree | up | 0 ms | 239 (218-262) | 260 (232-265) | +9% | 0/0 | 3.8/4.1 |
| tree | down | 0 ms | 224 (210-244) | 239 (216-244) | +7% | 0/0 | 0.3/0.2 |
| rand-1M | up | 20 ms | 6.2 (6.2-6.3) | 6.2 (6.2-6.3) | noise | 0/0 | 0.4/1.7 |
| rand-1M | down | 20 ms | 7.2 (7.2-7.3) | 7.2 (7.1-7.3) | noise | 0/0 | 1.0/0.2 |
| rand-10M | up | 20 ms | 27 (27-27) | 27 (27-27) | noise | 0/0 | 0.8/2.2 |
| rand-10M | down | 20 ms | 61 (60-61) | 61 (60-62) | noise | 0/0 | 7.1/5.8 |
| rand-100M | up | 20 ms | 40 (40-40) | 40 (39-40) | noise | 0/0 | 0.1/0.8 |
| rand-100M | down | 20 ms | 230 (228-231) | 230 (228-231) | noise | 0/0 | 4.3/2.6 |
| small1000 | up | 20 ms | 1.2 (1.2-1.2) | 2.4 (2.4-2.4) | **+97%** | 0/0 | 0.2/0.8 |
| small1000 | down | 20 ms | 2.1 (2.1-2.1) | 4.1 (4.1-4.1) | **+97%** | 0/0 | 0.1/0.1 |
| tree | up | 20 ms | 2.7 (2.7-2.7) | 4.4 (4.3-4.4) | **+59%** | 0/0 | 0.7/1.2 |
| tree | down | 20 ms | 3.0 (3.0-3.0) | 3.9 (3.9-3.9) | **+30%** | 0/0 | 0.0/0.9 |

### Nagle server (secondary; 0 ms single-file rows are bimodal)

| Case | Dir | RTT | Before | After | Change | Failures b/a | Peak RSS delta max MiB b/a |
|---|---|---|---|---|---|---|---|
| rand-1M | up | 0 ms | 11 (11-21) | 11 (10-20) | noise | 0/0 | 4.4/3.9 |
| rand-1M | down | 0 ms | 305 (238-359) | 353 (293-385) | noise | 0/0 | 1.4/2.0 |
| rand-10M | up | 0 ms | 99 (70-168) | 69 (54-103) | noise | 0/0 | 2.3/2.3 |
| rand-10M | down | 0 ms | 805 (180-896) | 854 (679-874) | noise | 0/0 | 4.8/5.3 |
| rand-100M | up | 0 ms | 232 (180-484) | 211 (195-323) | noise | 0/0 | 0.4/0.2 |
| rand-100M | down | 0 ms | 1051 (708-1145) | 1120 (1102-1130) | noise | 0/0 | 3.4/0.8 |
| small1000 | up | 0 ms | 39 (30-48) | 57 (52-64) | +46% | 0/0 | 1.6/4.4 |
| small1000 | down | 0 ms | 10 (9.2-12) | 34 (27-43) | +227% | 0/0 | 1.3/1.5 |
| tree | up | 0 ms | 23 (20-25) | 24 (15-30) | +3% | 0/0 | 2.6/3.9 |
| tree | down | 0 ms | 20 (17-23) | 38 (22-53) | +91% | 0/0 | 0.9/0.8 |
| rand-1M | up | 20 ms | 4.1 (4.1-5.0) | 4.1 (4.0-5.0) | noise | 0/0 | 0.8/0.8 |
| rand-1M | down | 20 ms | 5.0 (4.8-6.3) | 6.3 (5.0-6.3) | noise | 0/0 | 0.0/0.0 |
| rand-10M | up | 20 ms | 24 (22-25) | 22 (21-23) | noise | 0/0 | 0.8/1.6 |
| rand-10M | down | 20 ms | 49 (48-60) | 49 (48-61) | noise | 0/0 | 5.4/6.7 |
| rand-100M | up | 20 ms | 39 (39-39) | 38 (37-40) | noise | 0/0 | 0.0/0.9 |
| rand-100M | down | 20 ms | 210 (209-231) | 211 (208-231) | noise | 0/0 | 4.5/3.9 |
| small1000 | up | 20 ms | 0.9 (0.9-1.0) | 2.0 (1.9-2.0) | **+111%** | 0/0 | 0.0/0.0 |
| small1000 | down | 20 ms | 1.5 (1.5-1.6) | 3.3 (3.2-3.4) | **+116%** | 0/0 | 0.0/0.0 |
| tree | up | 20 ms | 1.9 (1.7-2.0) | 3.1 (2.8-3.2) | **+60%** | 0/0 | 0.1/0.1 |
| tree | down | 20 ms | 2.4 (2.2-2.4) | 3.1 (3.0-3.2) | **+30%** | 0/0 | 0.0/0.0 |

## 6. Not changed, and follow-ups

- Integrity: per-file `fsync` + `.part` + rename on download, `CREATE|EXCL` part + rename on upload: untouched.
- Timeouts (`request_timeout_secs` 60, `CONNECT_TIMEOUT`, keepalive): no evidence that they affect stability or speed here.
- Per-file round trips are the real limit for small files. Code changes that keep integrity could cut them (not tuning,
  so not done here): send `stat` and `lstat` concurrently before an upload, and in the small-file download stop reading at
  the known size instead of waiting for EOF. The second one needs a decision about files that grow during the transfer.
- russh-sftp issues `max_concurrent_reads` reads past EOF for every file after the probe read. This is harmless at 32 but is the
  reason more reads hurt small files.
- Delayed-ACK stalls against Nagle-on servers would need TCP_QUICKACK on the client socket. That needs `libc`/`socket2` as a
  direct dependency (not added), and Linux resets it after each delayed-ACK cycle.

## 7. Files

- Harness: `src-tauri/tests/e2e/bench.rs`; server options `window_size`, `nodelay` in `tests/e2e/server.rs`.
- Summary script: `benchmarks/transfer/summarize_sftp.py`.
- Raw data `benchmarks/results/13/` (each `.jsonl` has a `.csv` summary):
  - `final-nodelay`, `final-nagle`: before/after (labels `before`, `after`; `after-writes16` = the rejected 16-writes
    candidate).
  - `sweep-nodelay`, `sweep-nagle`: one-knob sweeps.
  - `sweep-nagle-repeat`: a sweep repeat that was meant to be nodelay but was effectively Nagle (see method).
  - `ab-writes-nagle`: the 8 vs 16 writes A/B.
  - `baseline-initial-nagle`: the first baseline run.
